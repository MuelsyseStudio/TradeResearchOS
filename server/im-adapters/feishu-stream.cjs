'use strict';

/**
 * 飞书 Stream 长连接洁净室适配器（零外部 npm 依赖）
 *
 * 工程选型见：phase3_feishu_stream_trial.md
 * - 原生实现飞书长连接 `pbbp2.Frame` Protobuf 线协议编解码（支持 64-bit SeqID/LogID、Header 键值表、多片重组与 3s 内 ACK）；
 * - 原生实现 RFC 4122 UUIDv5（用于与 `feishu-market-review.py` 同口径的回复幂等键 `replyUuid`）；
 * - 使用 Node 原生 `globalThis.WebSocket` 与 `globalThis.fetch`（并支持可插拔 `transportFactory` / `fetchImpl` 以便离线全真测试）；
 * - 严禁读取或触碰 `scripts/feishu-market-review.py`（`283e090` 群播报）及 `execution-slot.cjs`（MiniQMT）。
 */

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const NAMESPACE_DNS = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const NAMESPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

const FRAME_METHOD = Object.freeze({
  CONTROL: 0,
  DATA: 1,
});

const HEADER_KEYS = Object.freeze({
  TYPE: 'type',
  MESSAGE_ID: 'message_id',
  SUM: 'sum',
  SEQ: 'seq',
  TRACE_ID: 'trace_id',
  BIZ_RT: 'biz_rt',
  HANDSHAKE_STATUS: 'handshake-status',
  HANDSHAKE_MSG: 'handshake-msg',
});

const DEFAULT_API_BASE_URL = 'https://open.feishu.cn';
const DEFAULT_ACK_DEADLINE_MS = 3000;
const DEFAULT_PING_INTERVAL_MS = 120000;
const DEFAULT_STABLE_CONNECT_MS = 15000;
const MAX_FRAGMENT_CACHE_SIZE = 500;
const FRAGMENT_TTL_MS = 30000;

// ---------------------------------------------------------------------------
// RFC 4122 UUIDv5 (SHA-1)
// ---------------------------------------------------------------------------

function parseUuidToBytes(uuidStr) {
  const clean = String(uuidStr || '').trim().toLowerCase().replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(clean)) {
    throw new Error(`Invalid UUID namespace: ${uuidStr}`);
  }
  return Buffer.from(clean, 'hex');
}

function formatBytesToUuid(buf) {
  const hex = buf.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * 确定性 RFC 4122 UUIDv5（与 Python `uuid.uuid5(NAMESPACE_URL, name)` 逐字节一致）
 */
function uuid5(name, namespace = NAMESPACE_URL) {
  const nsBytes = parseUuidToBytes(namespace);
  const nameBytes = Buffer.from(String(name ?? ''), 'utf8');
  const hash = crypto.createHash('sha1').update(nsBytes).update(nameBytes).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC 4122 variant 10xx
  return formatBytesToUuid(hash);
}

/**
 * 为一次飞书回复构造确定性幂等键 UUIDv5
 */
function buildReplyUuid({ tenantKey = '', appId = '', chatId = '', eventId = '' } = {}) {
  const t = String(tenantKey || '').trim();
  const a = String(appId || '').trim();
  const c = String(chatId || '').trim();
  const e = String(eventId || '').trim();
  if (!e) {
    throw new Error('buildReplyUuid requires non-empty eventId');
  }
  return uuid5(`srw-im-feishu-reply:${t}:${a}:${c}:${e}`, NAMESPACE_URL);
}

// ---------------------------------------------------------------------------
// Protobuf Wire Codec for Feishu `pbbp2.Frame`
// ---------------------------------------------------------------------------

function encodeVarint(rawValue) {
  let v = typeof rawValue === 'bigint' ? rawValue : BigInt(Math.trunc(Number(rawValue) || 0));
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v & 0x7fn));
  return Buffer.from(out);
}

function decodeVarint(buf, startOffset) {
  let offset = startOffset;
  let shift = 0n;
  let value = 0n;
  for (let i = 0; i < 10; i += 1) {
    if (offset >= buf.length) {
      throw new Error('Truncated protobuf varint');
    }
    const byte = buf[offset];
    offset += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: offset };
    }
    shift += 7n;
  }
  throw new Error('Malformed protobuf varint (>10 bytes)');
}

function encodeTag(fieldNumber, wireType) {
  return encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

function encodeLengthDelimited(fieldNumber, dataBuf) {
  const bytes = Buffer.isBuffer(dataBuf) ? dataBuf : Buffer.from(String(dataBuf ?? ''), 'utf8');
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(bytes.length), bytes]);
}

function encodeHeader(header) {
  const parts = [];
  const key = String(header?.key ?? '');
  const value = String(header?.value ?? '');
  if (key.length > 0) parts.push(encodeLengthDelimited(1, Buffer.from(key, 'utf8')));
  if (value.length > 0) parts.push(encodeLengthDelimited(2, Buffer.from(value, 'utf8')));
  return Buffer.concat(parts);
}

function decodeHeader(buf) {
  let offset = 0;
  let key = '';
  let value = '';
  while (offset < buf.length) {
    const tagRes = decodeVarint(buf, offset);
    offset = tagRes.nextOffset;
    const fieldNumber = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 0x7n);
    if (wireType === 2) {
      const lenRes = decodeVarint(buf, offset);
      offset = lenRes.nextOffset;
      const len = Number(lenRes.value);
      if (offset + len > buf.length) throw new Error('Truncated protobuf header field');
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      if (fieldNumber === 1) key = slice.toString('utf8');
      else if (fieldNumber === 2) value = slice.toString('utf8');
    } else if (wireType === 0) {
      offset = decodeVarint(buf, offset).nextOffset;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType} in Header`);
    }
  }
  return { key, value };
}

/**
 * 编码飞书长连接 `pbbp2.Frame`
 */
function encodeFrame(frame = {}) {
  const parts = [];
  const seqId = frame.SeqID ?? frame.seqId ?? 0n;
  const logId = frame.LogID ?? frame.logId ?? 0n;
  const service = Number(frame.service ?? 0);
  const method = Number(frame.method ?? 0);
  const headers = Array.isArray(frame.headers) ? frame.headers : [];
  const payloadEncoding = String(frame.payloadEncoding ?? frame.payload_encoding ?? '');
  const payloadType = String(frame.payloadType ?? frame.payload_type ?? '');
  const payload = frame.payload != null
    ? (Buffer.isBuffer(frame.payload) ? frame.payload : Buffer.from(String(frame.payload), 'utf8'))
    : null;
  const logIdNew = String(frame.LogIDNew ?? frame.logIdNew ?? '');

  if (BigInt(seqId) !== 0n) parts.push(encodeTag(1, 0), encodeVarint(seqId));
  if (BigInt(logId) !== 0n) parts.push(encodeTag(2, 0), encodeVarint(logId));
  if (service !== 0) parts.push(encodeTag(3, 0), encodeVarint(service));
  if (method !== 0) parts.push(encodeTag(4, 0), encodeVarint(method));
  for (const h of headers) {
    if (h && typeof h === 'object') {
      parts.push(encodeLengthDelimited(5, encodeHeader(h)));
    }
  }
  if (payloadEncoding) parts.push(encodeLengthDelimited(6, Buffer.from(payloadEncoding, 'utf8')));
  if (payloadType) parts.push(encodeLengthDelimited(7, Buffer.from(payloadType, 'utf8')));
  if (payload && payload.length > 0) parts.push(encodeLengthDelimited(8, payload));
  if (logIdNew) parts.push(encodeLengthDelimited(9, Buffer.from(logIdNew, 'utf8')));
  return Buffer.concat(parts);
}

/**
 * 解码飞书长连接 `pbbp2.Frame`
 */
function decodeFrame(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf)
    ? rawBuf
    : rawBuf instanceof ArrayBuffer
      ? Buffer.from(new Uint8Array(rawBuf))
      : ArrayBuffer.isView(rawBuf)
        ? Buffer.from(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength)
        : Buffer.from(rawBuf);

  const frame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: '',
    payloadType: '',
    payload: Buffer.alloc(0),
    LogIDNew: '',
  };

  let offset = 0;
  while (offset < buf.length) {
    const tagRes = decodeVarint(buf, offset);
    offset = tagRes.nextOffset;
    const fieldNumber = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 0x7n);

    if (wireType === 0) {
      const valRes = decodeVarint(buf, offset);
      offset = valRes.nextOffset;
      if (fieldNumber === 1) frame.SeqID = valRes.value;
      else if (fieldNumber === 2) frame.LogID = valRes.value;
      else if (fieldNumber === 3) frame.service = Number(BigInt.asIntN(32, valRes.value));
      else if (fieldNumber === 4) frame.method = Number(BigInt.asIntN(32, valRes.value));
    } else if (wireType === 2) {
      const lenRes = decodeVarint(buf, offset);
      offset = lenRes.nextOffset;
      const len = Number(lenRes.value);
      if (offset + len > buf.length) throw new Error('Truncated protobuf Frame field');
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      if (fieldNumber === 5) frame.headers.push(decodeHeader(slice));
      else if (fieldNumber === 6) frame.payloadEncoding = slice.toString('utf8');
      else if (fieldNumber === 7) frame.payloadType = slice.toString('utf8');
      else if (fieldNumber === 8) frame.payload = Buffer.from(slice);
      else if (fieldNumber === 9) frame.LogIDNew = slice.toString('utf8');
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) throw new Error('Truncated 64-bit field');
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) throw new Error('Truncated 32-bit field');
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType} in Frame`);
    }
  }
  return frame;
}

function getHeaderValue(headers, key) {
  if (!Array.isArray(headers)) return '';
  const target = String(key || '').toLowerCase();
  for (const h of headers) {
    if (String(h?.key || '').toLowerCase() === target) {
      return String(h?.value ?? '');
    }
  }
  return '';
}

function buildPingFrame({ service = 0, seqId = 1n } = {}) {
  return {
    SeqID: BigInt(seqId),
    LogID: 0n,
    service: Number(service) || 0,
    method: FRAME_METHOD.CONTROL,
    headers: [{ key: HEADER_KEYS.TYPE, value: 'ping' }],
    payload: Buffer.alloc(0),
  };
}

function buildPongFrame(pingFrame) {
  const headers = (Array.isArray(pingFrame?.headers) ? pingFrame.headers : [])
    .filter((h) => String(h?.key || '').toLowerCase() !== HEADER_KEYS.TYPE)
    .map((h) => ({ key: String(h.key), value: String(h.value ?? '') }));
  headers.push({ key: HEADER_KEYS.TYPE, value: 'pong' });
  return {
    SeqID: BigInt(pingFrame?.SeqID ?? 0n),
    LogID: BigInt(pingFrame?.LogID ?? 0n),
    service: Number(pingFrame?.service ?? 0),
    method: FRAME_METHOD.CONTROL,
    headers,
    payload: Buffer.isBuffer(pingFrame?.payload) ? pingFrame.payload : Buffer.alloc(0),
    LogIDNew: String(pingFrame?.LogIDNew || ''),
  };
}

function buildAckFrame(dataFrame, { code = 200, data = null, bizRtMs = 0 } = {}) {
  const headers = (Array.isArray(dataFrame?.headers) ? dataFrame.headers : [])
    .filter((h) => String(h?.key || '').toLowerCase() !== HEADER_KEYS.BIZ_RT)
    .map((h) => ({ key: String(h.key), value: String(h.value ?? '') }));
  headers.push({ key: HEADER_KEYS.BIZ_RT, value: String(Math.max(0, Math.round(Number(bizRtMs) || 0))) });
  const respObj = { code: Number(code) || 200 };
  if (data != null) {
    respObj.data = Buffer.isBuffer(data)
      ? data.toString('base64')
      : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8').toString('base64');
  }
  return {
    SeqID: BigInt(dataFrame?.SeqID ?? 0n),
    LogID: BigInt(dataFrame?.LogID ?? 0n),
    service: Number(dataFrame?.service ?? 0),
    method: FRAME_METHOD.DATA,
    headers,
    payload: Buffer.from(JSON.stringify(respObj), 'utf8'),
    LogIDNew: String(dataFrame?.LogIDNew || ''),
  };
}

/**
 * 多分片帧重组缓存（有界 + TTL 清理）
 */
class FrameAssembler {
  constructor({ maxEntries = MAX_FRAGMENT_CACHE_SIZE, ttlMs = FRAGMENT_TTL_MS } = {}) {
    this.maxEntries = Math.max(16, Number(maxEntries) || MAX_FRAGMENT_CACHE_SIZE);
    this.ttlMs = Math.max(1000, Number(ttlMs) || FRAGMENT_TTL_MS);
    this._cache = new Map();
  }

  _prune(nowMs) {
    for (const [key, entry] of this._cache.entries()) {
      if (nowMs - entry.createdAtMs > this.ttlMs) {
        this._cache.delete(key);
      }
    }
    while (this._cache.size > this.maxEntries) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey === undefined) break;
      this._cache.delete(oldestKey);
    }
  }

  push(frame, nowMs = Date.now()) {
    const sum = Number(getHeaderValue(frame.headers, HEADER_KEYS.SUM)) || 1;
    const seq = Number(getHeaderValue(frame.headers, HEADER_KEYS.SEQ)) || 0;
    const messageId = getHeaderValue(frame.headers, HEADER_KEYS.MESSAGE_ID);
    const payloadBuf = Buffer.isBuffer(frame.payload) ? frame.payload : Buffer.alloc(0);

    if (sum <= 1 || !messageId) {
      return payloadBuf;
    }
    if (!Number.isInteger(seq) || seq < 0 || seq >= sum || sum > 64) {
      return null;
    }

    this._prune(nowMs);
    let entry = this._cache.get(messageId);
    if (!entry || entry.sum !== sum) {
      entry = {
        sum,
        parts: new Array(sum).fill(null),
        receivedCount: 0,
        createdAtMs: nowMs,
      };
      this._cache.set(messageId, entry);
    }
    if (entry.parts[seq] === null) {
      entry.parts[seq] = payloadBuf;
      entry.receivedCount += 1;
    }
    if (entry.receivedCount < sum) {
      return null;
    }
    this._cache.delete(messageId);
    return Buffer.concat(entry.parts);
  }
}

// ---------------------------------------------------------------------------
// Feishu Event Envelope Normalization
// ---------------------------------------------------------------------------

function extractTextFromMessageContent(rawContent, messageType = 'text') {
  if (typeof rawContent === 'object' && rawContent !== null) {
    return String(rawContent.text || rawContent.content || '').replace(/@_user_\d+/g, '').trim();
  }
  const str = String(rawContent || '').trim();
  if (!str) return '';
  if (messageType === 'text' || str.startsWith('{')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.text === 'string') {
          return parsed.text.replace(/@_user_\d+/g, '').trim();
        }
      }
    } catch {
      // fall through to raw string
    }
  }
  return str.replace(/@_user_\d+/g, '').trim();
}

/**
 * 归一化飞书事件报文（严格保留四维白名单所需字段）
 */
function normalizeFeishuEventEnvelope(raw, meta = {}) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const header = obj.header && typeof obj.header === 'object' ? obj.header : {};
  const event = obj.event && typeof obj.event === 'object' ? obj.event : {};
  const sender = event.sender && typeof event.sender === 'object' ? event.sender : {};
  const senderId = sender.sender_id && typeof sender.sender_id === 'object' ? sender.sender_id : {};
  const operator = event.operator && typeof event.operator === 'object' ? event.operator : {};
  const context = event.context && typeof event.context === 'object' ? event.context : {};
  const message = event.message && typeof event.message === 'object' ? event.message : {};

  const messageType = String(message.message_type || obj.message_type || 'text').trim().toLowerCase();
  const rawContent = message.content !== undefined ? message.content : (obj.content ?? obj.text ?? '');
  const text = extractTextFromMessageContent(rawContent, messageType);

  const actionObj = event.action && typeof event.action === 'object'
    ? event.action
    : (obj.action && typeof obj.action === 'object' ? obj.action : null);

  return {
    schema: String(obj.schema || '2.0'),
    eventId: String(header.event_id || obj.event_id || meta.eventId || '').trim(),
    eventType: String(header.event_type || obj.event_type || 'im.message.receive_v1').trim(),
    tenantKey: String(header.tenant_key || event.tenant_key || obj.tenant_key || '').trim(),
    appId: String(header.app_id || event.app_id || obj.app_id || '').trim(),
    token: String(header.token || obj.token || '').trim(),
    createTime: String(header.create_time || message.create_time || '').trim(),
    openId: String(senderId.open_id || sender.open_id || operator.open_id || event.open_id || obj.open_id || '').trim(),
    unionId: String(senderId.union_id || sender.union_id || operator.union_id || '').trim(),
    senderType: String(sender.sender_type || '').trim(),
    chatId: String(message.chat_id || event.chat_id || context.open_chat_id || obj.chat_id || '').trim(),
    chatType: String(message.chat_type || event.chat_type || context.chat_type || obj.chat_type || '').trim().toLowerCase(),
    messageId: String(message.message_id || event.message_id || obj.message_id || '').trim(),
    messageType,
    text,
    action: actionObj,
    rawContent,
    receivedAtMs: Number.isFinite(meta.receivedAtMs) ? meta.receivedAtMs : Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Minimal Feishu OpenAPI Client (Isolated Namespace Only)
// ---------------------------------------------------------------------------

function normalizeBaseUrl(rawUrl) {
  const cleaned = String(rawUrl || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '');
  return cleaned || DEFAULT_API_BASE_URL;
}

function createFeishuApiClient(config = {}, deps = {}) {
  const apiBaseUrl = normalizeBaseUrl(config.apiBaseUrl);
  const appId = String(config.appId || '').trim();
  const appSecret = String(config.appSecret || '').trim();
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : globalThis.fetch;
  const nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : () => Date.now();
  const customQueryDelivery = typeof deps.queryDeliveryByUuid === 'function' ? deps.queryDeliveryByUuid : null;

  let cachedToken = '';
  let cachedTokenExpiresAtMs = 0;

  async function requestJson(url, opts = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('当前运行时缺少 fetch 实现');
    }
    const resp = await fetchImpl(url, opts);
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { rawText: text };
    }
    if (!resp.ok) {
      const err = new Error(`Feishu HTTP ${resp.status}: ${parsed?.msg || text.slice(0, 200)}`);
      err.statusCode = resp.status;
      err.responseBody = parsed;
      throw err;
    }
    if (parsed && typeof parsed.code === 'number' && parsed.code !== 0) {
      const err = new Error(`Feishu API error ${parsed.code}: ${parsed.msg || 'unknown'}`);
      err.feishuCode = parsed.code;
      err.responseBody = parsed;
      throw err;
    }
    return parsed || {};
  }

  async function getTenantAccessToken(forceRefresh = false) {
    const now = nowFn();
    if (!forceRefresh && cachedToken && now < cachedTokenExpiresAtMs) {
      return cachedToken;
    }
    if (!appId || !appSecret) {
      throw new Error('im_stream.feishu 缺少 appId 或 appSecret，无法获取 tenant_access_token');
    }
    const data = await requestJson(`${apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const token = String(data.tenant_access_token || '').trim();
    if (!token) {
      throw new Error('飞书未返回有效的 tenant_access_token');
    }
    const expireSec = Math.max(60, Number(data.expire) || 7200);
    cachedToken = token;
    cachedTokenExpiresAtMs = now + Math.max(30, expireSec - 120) * 1000;
    return token;
  }

  async function fetchWsEndpoint() {
    if (!appId || !appSecret) {
      throw new Error('im_stream.feishu 缺少 appId 或 appSecret，无法申请长连接端点');
    }
    const data = await requestJson(`${apiBaseUrl}/callback/ws/endpoint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        locale: 'zh',
      },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
    });
    const url = String(data?.data?.URL || data?.URL || '').trim();
    const clientConfig = data?.data?.ClientConfig || data?.ClientConfig || {};
    if (!url) {
      throw new Error('飞书未返回有效的 WebSocket 长连接地址');
    }
    return {
      url,
      pingIntervalMs: Math.max(10000, (Number(clientConfig.PingInterval) || 120) * 1000),
      reconnectCount: Number(clientConfig.ReconnectCount ?? -1),
      reconnectIntervalMs: Math.max(1000, (Number(clientConfig.ReconnectInterval) || 30) * 1000),
      clientConfig,
    };
  }

  async function sendReply({ chatId, replyToMessageId = '', msgType = 'text', content, uuid, replyInThread = false } = {}) {
    if (!chatId && !replyToMessageId) {
      throw new Error('sendReply requires chatId or replyToMessageId');
    }
    if (!uuid || typeof uuid !== 'string') {
      throw new Error('sendReply requires deterministic uuid for idempotent delivery');
    }
    const token = await getTenantAccessToken();
    const serializedContent = typeof content === 'string'
      ? content
      : JSON.stringify(content ?? { text: '' });

    let endpoint;
    let bodyObj;
    if (replyInThread && replyToMessageId) {
      endpoint = `${apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(replyToMessageId)}/reply`;
      bodyObj = {
        msg_type: msgType,
        content: serializedContent,
        uuid,
      };
    } else {
      endpoint = `${apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`;
      bodyObj = {
        receive_id: chatId,
        msg_type: msgType,
        content: serializedContent,
        uuid,
      };
    }

    const res = await requestJson(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(bodyObj),
    });
    const messageId = String(res?.data?.message_id || '').trim();
    if (!messageId) {
      throw new Error('飞书未返回可验证的消息回执 message_id');
    }
    return {
      ok: true,
      remoteMessageId: messageId,
      uuid,
      raw: res?.data || res,
    };
  }

  async function queryDeliveryByUuid(params = {}) {
    if (customQueryDelivery) {
      return await customQueryDelivery(params);
    }
    // 飞书开放平台标准 REST 暂不提供按 uuid 反查单条消息的接口；返回 unsupported 让恢复引擎按窗口决策
    return {
      supported: false,
      found: false,
      definitive: false,
      remoteMessageId: null,
    };
  }

  async function uploadImage({ imageBuffer, imageType = 'message', fileName = 'card.png' } = {}) {
    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
      throw new Error('uploadImage requires non-empty Buffer');
    }
    const token = await getTenantAccessToken();
    const boundary = `----SRWFeishuBoundary${crypto.randomBytes(8).toString('hex')}`;
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="image_type"\r\n\r\n${imageType}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="image"; filename="${String(fileName).replace(/"/g, '')}"\r\n` +
      `Content-Type: image/png\r\n\r\n`,
      'utf8'
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([preamble, imageBuffer, epilogue]);
    const res = await requestJson(`${apiBaseUrl}/open-apis/im/v1/images`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    const imageKey = String(res?.data?.image_key || '').trim();
    if (!imageKey) {
      throw new Error('飞书未返回有效的 image_key');
    }
    return { ok: true, imageKey };
  }

  return {
    apiBaseUrl,
    getTenantAccessToken,
    fetchWsEndpoint,
    sendReply,
    queryDeliveryByUuid,
    uploadImage,
  };
}

// ---------------------------------------------------------------------------
// Pluggable Feishu WebSocket Stream Client
// ---------------------------------------------------------------------------

class FeishuStreamClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.apiClient = options.apiClient || null;
    this.transportFactory = typeof options.transportFactory === 'function' ? options.transportFactory : null;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this.ackDeadlineMs = Math.max(200, Number(options.ackDeadlineMs) || DEFAULT_ACK_DEADLINE_MS);
    this.pingIntervalMs = Math.max(5000, Number(options.pingIntervalMs) || DEFAULT_PING_INTERVAL_MS);
    this.nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
    this.autoReconnect = options.autoReconnect === true;
    this.reconnectBaseDelayMs = Math.max(10, Number(options.reconnectBaseDelayMs) || 2000);
    this.reconnectMaxDelayMs = Math.max(this.reconnectBaseDelayMs, Number(options.reconnectMaxDelayMs) || 60000);
    const rawStableMs = Number(options.stableConnectResetMs);
    this.stableConnectResetMs =
      options.stableConnectResetMs !== undefined && Number.isFinite(rawStableMs) && rawStableMs >= 0
        ? Math.round(rawStableMs)
        : DEFAULT_STABLE_CONNECT_MS;

    this._ws = null;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._stableTimer = null;
    this._assembler = new FrameAssembler();
    this._seqCounter = 1n;
    this._state = 'stopped';
    this._lastError = null;
    this._connectedAt = null;
    this._connectedAtMs = 0;
    this._serviceId = 0;
    this._reconnectAttempt = 0;
    this._lastExplicitWsUrl = '';
    this._startToken = 0;
    this._stats = {
      framesReceived: 0,
      eventsReceived: 0,
      acksSent: 0,
      pongsSent: 0,
      ackSlaBreaches: 0,
    };
  }

  getStatus() {
    return {
      state: this._state,
      connectedAt: this._connectedAt,
      lastError: this._lastError,
      reconnectAttempt: this._reconnectAttempt,
      stats: { ...this._stats },
    };
  }

  _emitErrorSafe(err) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    }
  }

  _scheduleReconnect() {
    if (!this.autoReconnect || this._state === 'stopped') return;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    const exp = Math.min(this._reconnectAttempt, 6);
    const delayMs = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * Math.pow(2, exp));
    this._reconnectAttempt += 1;
    this._state = 'reconnecting';
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._state === 'stopped') return;
      this.start(this._lastExplicitWsUrl).catch((err) => {
        this._emitErrorSafe(err);
      });
    }, delayMs);
    if (typeof this._reconnectTimer.unref === 'function') this._reconnectTimer.unref();
  }

  async start(explicitWsUrl = '') {
    if (this._state === 'connected' || this._state === 'connecting') {
      return this.getStatus();
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    const cleanExplicit = String(explicitWsUrl || '').trim();
    if (cleanExplicit) {
      this._lastExplicitWsUrl = cleanExplicit;
    }
    const myToken = ++this._startToken;
    this._state = 'connecting';
    this._lastError = null;

    try {
      let wsUrl = cleanExplicit;
      if (!wsUrl) {
        if (!this.apiClient) {
          throw new Error('FeishuStreamClient requires apiClient or explicit wsUrl');
        }
        const ep = await this.apiClient.fetchWsEndpoint();
        if (this._state === 'stopped' || myToken !== this._startToken) {
          return this.getStatus();
        }
        wsUrl = String(ep?.url || '').trim();
        if (!wsUrl) {
          throw new Error('飞书未返回有效的 WebSocket 长连接地址');
        }
        if (ep.pingIntervalMs) this.pingIntervalMs = ep.pingIntervalMs;
      }

      try {
        const parsed = new URL(wsUrl);
        const svc = Number(parsed.searchParams.get('service_id'));
        if (Number.isFinite(svc)) this._serviceId = svc;
      } catch {
        // ignore non-standard mock URL
      }

      const ws = this.transportFactory
        ? await this.transportFactory(wsUrl)
        : (() => {
            if (typeof globalThis.WebSocket !== 'function') {
              throw new Error('当前 Node 运行时不支持原生 WebSocket');
            }
            return new globalThis.WebSocket(wsUrl);
          })();

      if (this._state === 'stopped' || myToken !== this._startToken) {
        try {
          if (ws && typeof ws.close === 'function') ws.close();
        } catch {
          // ignore
        }
        return this.getStatus();
      }

      this._ws = ws;
      this._bindTransport(ws);
      return this.getStatus();
    } catch (err) {
      if (this._state === 'stopped' || myToken !== this._startToken) {
        return this.getStatus();
      }
      this._lastError = err?.message || String(err || 'Feishu stream connect failed');
      if (this.autoReconnect) {
        this._scheduleReconnect();
      } else {
        this._state = 'error';
      }
      throw err;
    }
  }

  _bindTransport(ws) {
    const onOpen = () => {
      if (this._ws !== ws || this._state === 'stopped') return;
      this._lastError = null;
      this._state = 'connected';
      const openedAtMs = this.nowFn();
      this._connectedAtMs = openedAtMs;
      this._connectedAt = new Date(openedAtMs).toISOString();
      this._startPingLoop();
      if (this.stableConnectResetMs === 0) {
        this._reconnectAttempt = 0;
      } else {
        this._stableTimer = setTimeout(() => {
          this._stableTimer = null;
          if (this._ws === ws && this._state === 'connected') {
            this._reconnectAttempt = 0;
          }
        }, this.stableConnectResetMs);
        if (typeof this._stableTimer.unref === 'function') this._stableTimer.unref();
      }
      this.emit('open');
    };

    const onMessage = (evt) => {
      const rawData = evt && typeof evt === 'object' && 'data' in evt ? evt.data : evt;
      Promise.resolve(this.handleRawFrame(rawData)).catch((err) => {
        this._lastError = err?.message || 'Frame handling error';
        this._emitErrorSafe(err);
      });
    };

    const onError = (err) => {
      this._lastError = err?.message || String(err || 'WebSocket error');
      this._emitErrorSafe(err);
    };

    const onClose = () => {
      if (this._connectedAtMs > 0 && this.nowFn() - this._connectedAtMs >= this.stableConnectResetMs) {
        this._reconnectAttempt = 0;
      }
      this._connectedAtMs = 0;
      this._clearTimers();
      const wasStopped = this._state === 'stopped';
      if (this._ws === ws) this._ws = null;
      if (!wasStopped) {
        this._state = 'disconnected';
        this.emit('close');
        if (this.autoReconnect) {
          this._scheduleReconnect();
        }
      }
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    } else if (typeof ws.on === 'function') {
      ws.on('open', onOpen);
      ws.on('message', onMessage);
      ws.on('error', onError);
      ws.on('close', onClose);
    }

    if (ws.readyState === 1) {
      onOpen();
    }
  }

  _startPingLoop() {
    this._clearTimers();
    this._pingTimer = setInterval(() => {
      if (this._ws && this._state === 'connected') {
        try {
          const ping = buildPingFrame({ service: this._serviceId, seqId: this._seqCounter++ });
          this._sendRaw(encodeFrame(ping));
        } catch (err) {
          this._lastError = err?.message || 'ping failed';
        }
      }
    }, this.pingIntervalMs);
    if (typeof this._pingTimer.unref === 'function') this._pingTimer.unref();
  }

  _clearTimers() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._stableTimer) {
      clearTimeout(this._stableTimer);
      this._stableTimer = null;
    }
  }

  _sendRaw(buf) {
    if (!this._ws || typeof this._ws.send !== 'function') return false;
    this._ws.send(buf);
    return true;
  }

  async handleRawFrame(rawData) {
    const receivedAtMs = this.nowFn();
    const buf = rawData instanceof Blob
      ? Buffer.from(await rawData.arrayBuffer())
      : Buffer.isBuffer(rawData)
        ? rawData
        : rawData instanceof ArrayBuffer
          ? Buffer.from(new Uint8Array(rawData))
          : ArrayBuffer.isView(rawData)
            ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength)
            : Buffer.from(String(rawData || ''), 'utf8');

    const frame = decodeFrame(buf);
    this._stats.framesReceived += 1;

    const frameType = getHeaderValue(frame.headers, HEADER_KEYS.TYPE).toLowerCase();

    if (frame.method === FRAME_METHOD.CONTROL) {
      if (frameType === 'ping') {
        this._sendRaw(encodeFrame(buildPongFrame(frame)));
        this._stats.pongsSent += 1;
      }
      return { kind: 'control', frameType };
    }

    if (frame.method === FRAME_METHOD.DATA) {
      const assembled = this._assembler.push(frame, receivedAtMs);
      if (!assembled) {
        return { kind: 'fragment_pending' };
      }

      let acked = false;
      const sendAck = ({ code = 200, data = null } = {}) => {
        if (acked) return null;
        acked = true;
        const bizRtMs = Math.max(0, this.nowFn() - receivedAtMs);
        if (bizRtMs > this.ackDeadlineMs) {
          this._stats.ackSlaBreaches += 1;
        }
        const ackFrame = buildAckFrame(frame, { code, data, bizRtMs });
        this._sendRaw(encodeFrame(ackFrame));
        this._stats.acksSent += 1;
        return { ackFrame, bizRtMs };
      };

      let parsedPayload = null;
      try {
        parsedPayload = assembled.length > 0 ? JSON.parse(assembled.toString('utf8')) : {};
      } catch {
        sendAck({ code: 400 });
        return { kind: 'invalid_json' };
      }

      this._stats.eventsReceived += 1;
      const envelope = normalizeFeishuEventEnvelope(parsedPayload, { receivedAtMs });
      if (this.onEvent) {
        const result = await this.onEvent(envelope, {
          ack: sendAck,
          frame,
          receivedAtMs,
          ackDeadlineMs: this.ackDeadlineMs,
        });
        if (!acked) {
          sendAck({ code: 200 });
        }
        return { kind: 'event', envelope, result };
      }
      sendAck({ code: 200 });
      return { kind: 'event', envelope, result: null };
    }

    return { kind: 'unknown' };
  }

  stop() {
    this._state = 'stopped';
    this._startToken += 1;
    this._reconnectAttempt = 0;
    this._connectedAtMs = 0;
    this._clearTimers();
    if (this._ws) {
      try {
        if (typeof this._ws.close === 'function') this._ws.close();
      } catch {
        // ignore close error
      }
      this._ws = null;
    }
    return this.getStatus();
  }
}

module.exports = {
  NAMESPACE_DNS,
  NAMESPACE_URL,
  FRAME_METHOD,
  HEADER_KEYS,
  DEFAULT_API_BASE_URL,
  DEFAULT_ACK_DEADLINE_MS,
  DEFAULT_STABLE_CONNECT_MS,
  uuid5,
  buildReplyUuid,
  encodeVarint,
  decodeVarint,
  encodeFrame,
  decodeFrame,
  getHeaderValue,
  buildPingFrame,
  buildPongFrame,
  buildAckFrame,
  FrameAssembler,
  normalizeFeishuEventEnvelope,
  createFeishuApiClient,
  FeishuStreamClient,
};
