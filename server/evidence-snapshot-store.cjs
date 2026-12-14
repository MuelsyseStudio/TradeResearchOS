'use strict';

/**
 * 证据快照不可变仓库（按工作空间隔离 + 内容寻址去重 + 外部二进制 Blob）
 *
 * 目录结构：
 * - SRW_STATE_DIR/evidence_snapshots/<workspaceHash>/YYYY-MM/EVID-YYYYMMDD-<10hex>.json
 * - SRW_STATE_DIR/evidence_snapshots/<workspaceHash>/blobs/<sha256[:2]>/<sha256>.png
 *
 * 安全与不可变约束：
 * - 所有只读查询严禁创建任何目录或文件（零副作用）；
 * - 严禁在快照 JSON 中写入 base64 图片原文，图片仅在写入入口解码为二进制 Blob 落盘；
 * - 全量 64 位 contentSha256 持久化在快照中，10 位短 ID 撞车自动扩展至 16 位（必要时 64 位）；
 * - 同内容重复写入返回 deduplicated: true 且不改写已有不可变快照。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  getActiveProjectRootReadOnly,
  getStateDirReadOnly,
  getStateDir,
} = require('./app-paths.cjs');

const EVIDENCE_SCHEMA_VERSION = 1;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const EVIDENCE_ID_RE = /^EVID-(\d{4})(\d{2})(\d{2})-([a-f0-9]{10}|[a-f0-9]{16}|[a-f0-9]{64})$/;
const MONTH_DIR_RE = /^\d{4}-\d{2}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DATA_URL_IMAGE_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const VALID_CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function evidenceError(statusCode, code, message) {
  return Object.assign(new Error(message), {
    statusCode,
    code,
    publicError: true,
    evidenceError: true,
  });
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function toShanghaiOffsetISO(dateObj = new Date()) {
  const dt = dateObj instanceof Date ? dateObj : new Date(dateObj);
  const ms = Number.isFinite(dt.getTime()) ? dt.getTime() : Date.now();
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+08:00';
}

function isValidYmd(ymd) {
  if (typeof ymd !== 'string' || !VALID_CALENDAR_DATE_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 确定性推导当前（或指定）工作空间的 workspaceHash（严格只读，零目录/文件创建）
 * 与 server/app-paths.cjs 的工作空间隔离口径保持一致：
 * - 托管子工作空间（<stateDir>/workspaces/<name>）使用便携哈希 sub-<12hex>；
 * - 默认或外部路径工作空间使用规范路径哈希 ws-<12hex>。
 */
function getWorkspaceHashReadOnly(workspaceRoot = null, opts = {}) {
  const activeRoot = path.resolve(
    typeof workspaceRoot === 'string' && workspaceRoot.trim()
      ? workspaceRoot.trim()
      : getActiveProjectRootReadOnly()
  );
  const stateDir = path.resolve(opts.stateDir || getStateDirReadOnly());
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, activeRoot);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const hash = sha256Hex(`sub:${relSub.toLowerCase()}`).slice(0, 12);
    return `sub-${hash}`;
  }
  const hash = sha256Hex(activeRoot.toLowerCase()).slice(0, 12);
  return `ws-${hash}`;
}

function getEvidenceRootDirReadOnly(opts = {}) {
  const stateDir = path.resolve(opts.stateDir || getStateDirReadOnly());
  const workspaceHash = opts.workspaceHash || getWorkspaceHashReadOnly(opts.workspaceRoot || null, { stateDir });
  return path.join(stateDir, 'evidence_snapshots', workspaceHash);
}

function assertExpectedWorkspace(opts) {
  const activeRoot = path.resolve(getActiveProjectRootReadOnly());
  const activeHash = getWorkspaceHashReadOnly(activeRoot, opts);
  if ((opts.expectedWorkspaceRoot && path.relative(activeRoot, path.resolve(opts.expectedWorkspaceRoot)) !== '') ||
      (opts.expectedWorkspaceHash && activeHash !== opts.expectedWorkspaceHash)) {
    throw evidenceError(409, 'WORKSPACE_MISMATCH', '工作空间已切换，请刷新后重新上传证据');
  }
  return { expectedWorkspaceRoot: activeRoot, expectedWorkspaceHash: activeHash };
}

function getEvidenceRootDirForWrite(opts = {}) {
  const stateDir = path.resolve(opts.stateDir || getStateDir());
  const workspaceHash = opts.workspaceHash || getWorkspaceHashReadOnly(opts.workspaceRoot || null, { stateDir });
  return path.join(stateDir, 'evidence_snapshots', workspaceHash);
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const out = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    const v = value[key];
    if (v === undefined) continue;
    out[key] = canonicalizeValue(v);
  }
  return out;
}

function canonicalStringify(value) {
  return JSON.stringify(canonicalizeValue(value));
}

function stripBase64Deep(value, depth = 0) {
  if (depth > 12) return null;
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value.trim())) {
      return '[REDACTED_BASE64_IMAGE]';
    }
    return value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripBase64Deep(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'imageDataUrl' || k === 'imageBase64' || k === 'dataUrl' || k === 'base64Image') continue;
      if (v === undefined) continue;
      out[k] = stripBase64Deep(v, depth + 1);
    }
    return out;
  }
  return null;
}

function cleanStr(val, maxLen = 4000) {
  if (val === null || val === undefined) return '';
  return String(val).trim().slice(0, maxLen);
}

function cleanNullableStr(val, maxLen = 4000) {
  const s = cleanStr(val, maxLen);
  return s ? s : null;
}

function buildCanonicalPayload(fields) {
  // workspaceHash / migratedFromWorkspaceHash 属于工作空间归属信封元数据，不计入 contentSha256，
  // 以便跨工作区受控迁移归属时保留不可变内容摘要，同时读取与校验仍严格强校验 workspaceHash === activeWorkspaceHash。
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    symbol: cleanStr(fields.symbol, 64),
    code: cleanStr(fields.code, 64),
    secid: cleanStr(fields.secid, 64),
    name: cleanStr(fields.name, 128),
    market: cleanStr(fields.market, 32).toUpperCase(),
    timeframe: cleanStr(fields.timeframe, 32),
    capturedAt: cleanStr(fields.capturedAt, 64),
    marketAsOf: cleanNullableStr(fields.marketAsOf, 64),
    adjustMode: cleanNullableStr(fields.adjustMode, 32),
    dataSource: cleanNullableStr(fields.dataSource, 128),
    selectedQuestion: cleanNullableStr(fields.selectedQuestion, 2000),
    selectedAnswer: cleanNullableStr(fields.selectedAnswer, 12000),
    priceLevels: fields.priceLevels != null ? stripBase64Deep(fields.priceLevels) : null,
    quoteSnapshot: fields.quoteSnapshot != null ? stripBase64Deep(fields.quoteSnapshot) : null,
    imageSha256: fields.imageSha256 ? String(fields.imageSha256).toLowerCase() : null,
    imageBytes: Number.isInteger(fields.imageBytes) && fields.imageBytes > 0 ? fields.imageBytes : null,
    imageMimeType: fields.imageMimeType ? String(fields.imageMimeType).toLowerCase() : null,
    extraMeta: fields.extraMeta != null ? stripBase64Deep(fields.extraMeta) : null,
  };
}

function computeEvidenceContentSha256(snapshotLike) {
  const canonical = buildCanonicalPayload(snapshotLike);
  return sha256Hex(canonicalStringify(canonical));
}

/**
 * 校验快照 JSON 完整性并将工作空间归属信封迁移至 targetWorkspaceHash（供受控跨工作区恢复使用）
 * - 先校验 id 格式、JSON 结构与不可变 contentSha256（任何损坏/篡改在预览阶段即拒绝）
 * - 迁移时更新 workspaceHash 并保留 migratedFromWorkspaceHash 溯源字段，不改变 contentSha256 与 id
 */
function migrateEvidenceSnapshotOwnership(rawJsonBufOrObj, targetWorkspaceHash, opts = {}) {
  const cleanTargetHash = typeof targetWorkspaceHash === 'string' ? targetWorkspaceHash.trim() : '';
  if (!cleanTargetHash || !/^[a-z0-9-]+$/.test(cleanTargetHash)) {
    throw evidenceError(400, 'INVALID_WORKSPACE_HASH', '目标工作空间哈希格式无效');
  }

  let parsed;
  let originalBuf = null;
  if (Buffer.isBuffer(rawJsonBufOrObj)) {
    originalBuf = rawJsonBufOrObj;
    try {
      parsed = JSON.parse(rawJsonBufOrObj.toString('utf8'));
    } catch {
      throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', '证据快照 JSON 损坏，无法解析');
    }
  } else if (typeof rawJsonBufOrObj === 'string') {
    originalBuf = Buffer.from(rawJsonBufOrObj, 'utf8');
    try {
      parsed = JSON.parse(rawJsonBufOrObj);
    } catch {
      throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', '证据快照 JSON 损坏，无法解析');
    }
  } else if (rawJsonBufOrObj && typeof rawJsonBufOrObj === 'object' && !Array.isArray(rawJsonBufOrObj)) {
    parsed = rawJsonBufOrObj;
  } else {
    throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', '证据快照内容不是有效的 JSON 对象');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', '证据快照内容不是有效的 JSON 对象');
  }
  const idMatch = typeof parsed.id === 'string' ? EVIDENCE_ID_RE.exec(parsed.id) : null;
  if (!idMatch) {
    throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据快照编号格式非法: ${parsed.id || ''}`);
  }
  if (opts.relPath) {
    const expectedRelPath = `${idMatch[1]}-${idMatch[2]}/${parsed.id}.json`;
    if (String(opts.relPath).replace(/\\/g, '/') !== expectedRelPath) {
      throw evidenceError(
        422,
        'EVIDENCE_INTEGRITY_FAILED',
        `证据快照文件路径（${opts.relPath}）与快照编号（${parsed.id}）不一致`
      );
    }
  }
  if (typeof parsed.contentSha256 !== 'string' || !SHA256_HEX_RE.test(parsed.contentSha256)) {
    throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据快照缺少合法 contentSha256: ${parsed.id}`);
  }
  const expectedContentSha = computeEvidenceContentSha256(parsed);
  if (parsed.contentSha256 !== expectedContentSha) {
    throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据快照 contentSha256 校验失败: ${parsed.id}`);
  }
  const sourceWorkspaceHash = typeof parsed.workspaceHash === 'string' ? parsed.workspaceHash.trim() : '';
  if (!sourceWorkspaceHash || !/^[a-z0-9-]+$/.test(sourceWorkspaceHash)) {
    throw evidenceError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据快照缺少合法 workspaceHash: ${parsed.id}`);
  }
  if (opts.expectedSourceWorkspaceHash && sourceWorkspaceHash !== opts.expectedSourceWorkspaceHash) {
    throw evidenceError(
      422,
      'EVIDENCE_INTEGRITY_FAILED',
      `证据快照工作空间哈希（${sourceWorkspaceHash}）与备份批次（${opts.expectedSourceWorkspaceHash}）不一致: ${parsed.id}`
    );
  }

  if (sourceWorkspaceHash === cleanTargetHash) {
    const outBuf = originalBuf || Buffer.from(JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    return {
      migrated: false,
      snapshot: parsed,
      buffer: outBuf,
      sourceWorkspaceHash,
      targetWorkspaceHash: cleanTargetHash,
    };
  }

  const migratedSnapshot = {
    ...parsed,
    workspaceHash: cleanTargetHash,
    ...(sourceWorkspaceHash ? { migratedFromWorkspaceHash: parsed.migratedFromWorkspaceHash || sourceWorkspaceHash } : {}),
  };
  if (computeEvidenceContentSha256(migratedSnapshot) !== migratedSnapshot.contentSha256) {
    throw evidenceError(500, 'EVIDENCE_MIGRATION_FAILED', `证据快照归属迁移后内容哈希不一致: ${parsed.id}`);
  }
  const migratedBuf = Buffer.from(JSON.stringify(migratedSnapshot, null, 2) + '\n', 'utf8');
  return {
    migrated: true,
    snapshot: migratedSnapshot,
    buffer: migratedBuf,
    sourceWorkspaceHash,
    targetWorkspaceHash: cleanTargetHash,
  };
}

function detectImageMimeFromMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function decodeIngressImage(payload) {
  const rawDataUrl = typeof payload.imageDataUrl === 'string' ? payload.imageDataUrl.trim() : '';
  const rawBase64 = typeof payload.imageBase64 === 'string' ? payload.imageBase64.trim() : '';
  if (!rawDataUrl && !rawBase64) return null;

  let declaredMime = cleanStr(payload.imageMimeType || 'image/png', 64).toLowerCase();
  let b64Body = '';

  if (rawDataUrl) {
    const m = DATA_URL_IMAGE_RE.exec(rawDataUrl);
    if (!m) {
      throw evidenceError(400, 'INVALID_IMAGE_DATA_URL', '图片 DataURL 格式无效，仅支持 PNG/JPEG/WEBP Base64');
    }
    declaredMime = m[1].toLowerCase();
    b64Body = m[2].replace(/\s+/g, '');
  } else {
    const m = DATA_URL_IMAGE_RE.exec(rawBase64);
    if (m) {
      declaredMime = m[1].toLowerCase();
      b64Body = m[2].replace(/\s+/g, '');
    } else {
      b64Body = rawBase64.replace(/\s+/g, '');
    }
  }

  if (!ALLOWED_IMAGE_MIMES.has(declaredMime)) {
    throw evidenceError(400, 'UNSUPPORTED_IMAGE_MIME', `不支持的图片类型：${declaredMime}`);
  }
  if (!b64Body || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64Body) || b64Body.length % 4 === 1) {
    throw evidenceError(400, 'INVALID_IMAGE_BASE64', '图片 Base64 编码无效');
  }

  const estimatedBytes = Math.floor((b64Body.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    throw evidenceError(413, 'IMAGE_TOO_LARGE', `图片解码体积超过 ${(MAX_IMAGE_BYTES / (1024 * 1024)).toFixed(0)} MiB 上限`);
  }

  const buffer = Buffer.from(b64Body, 'base64');
  if (buffer.length === 0) {
    throw evidenceError(400, 'EMPTY_IMAGE', '图片内容不能为空');
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw evidenceError(413, 'IMAGE_TOO_LARGE', `图片解码体积超过 ${(MAX_IMAGE_BYTES / (1024 * 1024)).toFixed(0)} MiB 上限`);
  }

  const detectedMime = detectImageMimeFromMagic(buffer);
  if (!detectedMime) {
    throw evidenceError(422, 'INVALID_IMAGE_BINARY', '图片二进制文件头校验失败，请提供合法的 PNG/JPEG/WEBP 图片');
  }

  return {
    buffer,
    mimeType: detectedMime,
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
  };
}

function atomicWriteFileSync(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function blobPathForSha(rootDir, sha256) {
  return path.join(rootDir, 'blobs', sha256.slice(0, 2), `${sha256}.png`);
}

function buildBlobUrl(imageSha256) {
  return imageSha256 && SHA256_HEX_RE.test(imageSha256) ? `/api/evidence-snapshots/blobs/${imageSha256}` : null;
}

function writeDeduplicatedBlob(rootDir, img) {
  const dest = blobPathForSha(rootDir, img.sha256);
  const existed = fs.existsSync(dest);
  if (existed) {
    const existingBuf = fs.readFileSync(dest);
    if (sha256Hex(existingBuf) === img.sha256) {
      return { path: dest, deduplicated: true };
    }
  }
  atomicWriteFileSync(dest, img.buffer);
  return { path: dest, deduplicated: false, created: !existed };
}

function deriveDateSegment(capturedAt, createdAt) {
  const cand = typeof capturedAt === 'string' ? capturedAt.trim().slice(0, 10) : '';
  if (isValidYmd(cand)) return cand;
  const fallback = typeof createdAt === 'string' ? createdAt.trim().slice(0, 10) : '';
  if (isValidYmd(fallback)) return fallback;
  return toShanghaiOffsetISO(new Date()).slice(0, 10);
}

function assertRecoveryCleanForEvidenceWrite(operationLabel = 'evidence.create', opts = {}) {
  if (opts && opts._internalRecovery === true) return;
  const { assertRestoreRecoveryClean } = require('./backup-zip-service.cjs');
  assertRestoreRecoveryClean(operationLabel);
}

/**
 * 创建（或内容去重复用）一条不可变证据快照
 */
function createEvidenceSnapshot(payload = {}, opts = {}) {
  assertRecoveryCleanForEvidenceWrite('evidence.create', opts);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw evidenceError(400, 'INVALID_PAYLOAD', '证据快照请求体须为 JSON 对象');
  }

  const pinned = assertExpectedWorkspace(opts);
  const nowIso = toShanghaiOffsetISO(opts.now ? new Date(typeof opts.now === 'function' ? opts.now() : opts.now) : new Date());
  const stateDir = path.resolve(opts.stateDir || getStateDirReadOnly());
  const workspaceHash = opts.expectedWorkspaceRoot || opts.expectedWorkspaceHash ? pinned.expectedWorkspaceHash :
    opts.workspaceHash || getWorkspaceHashReadOnly(opts.workspaceRoot || null, { stateDir });
  const rootDir = getEvidenceRootDirReadOnly({ stateDir, workspaceHash });

  const img = decodeIngressImage(payload);
  let imageSha256 = null;
  let imageBytes = null;
  let imageMimeType = null;

  if (img) {
    imageSha256 = img.sha256;
    imageBytes = img.bytes;
    imageMimeType = img.mimeType;
  } else if (payload.imageSha256 != null && String(payload.imageSha256).trim() !== '') {
    const refSha = String(payload.imageSha256).trim().toLowerCase();
    if (!SHA256_HEX_RE.test(refSha)) {
      throw evidenceError(400, 'INVALID_IMAGE_SHA256', '引用的 imageSha256 格式无效');
    }
    const existingBlobPath = blobPathForSha(rootDir, refSha);
    if (!fs.existsSync(existingBlobPath)) {
      throw evidenceError(404, 'IMAGE_BLOB_NOT_FOUND', '引用的图片 Blob 在当前工作空间不存在');
    }
    const blobBuf = fs.readFileSync(existingBlobPath);
    if (sha256Hex(blobBuf) !== refSha) {
      throw evidenceError(500, 'BLOB_CORRUPTED', '引用的图片 Blob 完整性校验失败');
    }
    imageSha256 = refSha;
    imageBytes = blobBuf.length;
    imageMimeType = detectImageMimeFromMagic(blobBuf) || 'image/png';
  }

  const capturedAt = cleanStr(payload.capturedAt, 64) || nowIso;
  const canonicalPayload = buildCanonicalPayload({
    workspaceHash,
    symbol: payload.symbol || payload.code || payload.secid || '',
    code: payload.code || payload.symbol || '',
    secid: payload.secid || '',
    name: payload.name || '',
    market: payload.market || '',
    timeframe: payload.timeframe || '',
    capturedAt,
    marketAsOf: payload.marketAsOf ?? null,
    adjustMode: payload.adjustMode ?? null,
    dataSource: payload.dataSource ?? null,
    selectedQuestion: payload.selectedQuestion ?? null,
    selectedAnswer: payload.selectedAnswer ?? null,
    priceLevels: payload.priceLevels ?? null,
    quoteSnapshot: payload.quoteSnapshot ?? null,
    imageSha256,
    imageBytes,
    imageMimeType,
    extraMeta: payload.extraMeta ?? null,
  });

  if (!canonicalPayload.symbol && !canonicalPayload.secid && !canonicalPayload.selectedQuestion && !canonicalPayload.selectedAnswer && !imageSha256) {
    throw evidenceError(422, 'EMPTY_EVIDENCE', '证据快照至少需要包含标的标识、问答内容或图片之一');
  }

  const contentSha256 = sha256Hex(canonicalStringify(canonicalPayload));
  const datePart = deriveDateSegment(capturedAt, nowIso);
  const monthDir = datePart.slice(0, 7);
  const ymdCompact = datePart.replaceAll('-', '');

  const candidates = [
    `EVID-${ymdCompact}-${contentSha256.slice(0, 10)}`,
    `EVID-${ymdCompact}-${contentSha256.slice(0, 16)}`,
    `EVID-${ymdCompact}-${contentSha256}`,
  ];

  let chosenId = null;
  let chosenPath = null;

  for (const candId of candidates) {
    const candPath = path.join(rootDir, monthDir, `${candId}.json`);
    if (fs.existsSync(candPath)) {
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(candPath, 'utf8'));
      } catch {
        existing = null;
      }
      if (existing && existing.contentSha256 === contentSha256 && existing.workspaceHash === workspaceHash) {
        assertExpectedWorkspace(opts);
        if (img) writeDeduplicatedBlob(rootDir, img);
        return {
          ok: true,
          snapshot: existing,
          deduplicated: true,
          blobUrl: buildBlobUrl(existing.imageSha256),
        };
      }
      // 10-hex (or 16-hex) prefix collision with different contentSha256 -> expand ID length!
      continue;
    }
    chosenId = candId;
    chosenPath = candPath;
    break;
  }

  if (!chosenId || !chosenPath) {
    throw evidenceError(409, 'EVIDENCE_ID_CONFLICT', '证据快照编号冲突，无法写入');
  }

  const snapshot = {
    id: chosenId,
    workspaceHash,
    contentSha256,
    createdAt: nowIso,
    ...canonicalPayload,
  };

  assertExpectedWorkspace(opts);
  const blob = img && writeDeduplicatedBlob(rootDir, img);
  try {
    assertExpectedWorkspace(opts);
    atomicWriteFileSync(chosenPath, JSON.stringify(snapshot, null, 2) + '\n');
  } catch (err) {
    if (blob?.created) {
      // Another snapshot may already use this content-addressed file.
      const referenced = listWorkspaceEvidenceFilesReadOnly({ stateDir, workspaceHash }).some(file =>
        file.kind === 'snapshot' && JSON.parse(fs.readFileSync(file.fullPath, 'utf8')).imageSha256 === img.sha256);
      if (!referenced) fs.rmSync(blob.path, { force: true });
    }
    throw err;
  }

  return {
    ok: true,
    snapshot,
    deduplicated: false,
    blobUrl: buildBlobUrl(snapshot.imageSha256),
  };
}

/**
 * 校验单条证据快照的内容哈希、工作空间归属与关联图片 Blob 完整性（严格只读）
 */
function verifyEvidenceSnapshotIntegrity(snapshot, opts = {}) {
  const rootDir = getEvidenceRootDirReadOnly(opts);
  const activeWorkspaceHash = opts.workspaceHash || getWorkspaceHashReadOnly(opts.workspaceRoot || null, { stateDir: opts.stateDir });

  if (!snapshot || typeof snapshot !== 'object') {
    return {
      ok: false,
      workspaceMatch: false,
      contentSha256Match: false,
      blobExists: false,
      blobSha256Match: false,
      expectedContentSha256: null,
    };
  }

  const workspaceMatch = snapshot.workspaceHash === activeWorkspaceHash;
  const expectedContentSha256 = computeEvidenceContentSha256(snapshot);
  const idDigestPrefix = EVIDENCE_ID_RE.exec(String(snapshot.id || ''))?.[4];
  const contentSha256Match =
    Boolean(idDigestPrefix && expectedContentSha256.startsWith(idDigestPrefix)) &&
    typeof snapshot.contentSha256 === 'string' &&
    SHA256_HEX_RE.test(snapshot.contentSha256) &&
    snapshot.contentSha256 === expectedContentSha256;

  let blobExists = false;
  let blobSha256Match = true;
  const hasImage = Boolean(snapshot.imageSha256);

  if (hasImage) {
    const refSha = String(snapshot.imageSha256).toLowerCase();
    if (!SHA256_HEX_RE.test(refSha)) {
      blobExists = false;
      blobSha256Match = false;
    } else {
      const bPath = blobPathForSha(rootDir, refSha);
      if (fs.existsSync(bPath)) {
        blobExists = true;
        try {
          const buf = fs.readFileSync(bPath);
          blobSha256Match = sha256Hex(buf) === refSha;
        } catch {
          blobSha256Match = false;
        }
      } else {
        blobExists = false;
        blobSha256Match = false;
      }
    }
  }

  const ok = Boolean(workspaceMatch && contentSha256Match && (!hasImage || (blobExists && blobSha256Match)));
  return {
    ok,
    workspaceMatch,
    contentSha256Match,
    blobExists,
    blobSha256Match,
    expectedContentSha256,
  };
}

/**
 * 按 ID 读取当前工作空间的证据快照与完整性结果（严格只读，零目录/文件创建）
 */
function getEvidenceSnapshotById(id, opts = {}) {
  if (typeof id !== 'string') return null;
  const cleanId = id.trim();
  const match = EVIDENCE_ID_RE.exec(cleanId);
  if (!match) return null;

  const rootDir = getEvidenceRootDirReadOnly(opts);
  const monthDir = `${match[1]}-${match[2]}`;
  const targetPath = path.join(rootDir, monthDir, `${cleanId}.json`);
  if (!fs.existsSync(targetPath)) return null;

  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  } catch {
    throw evidenceError(500, 'SNAPSHOT_CORRUPTED', '证据快照文件损坏，无法解析');
  }

  const activeWorkspaceHash = opts.workspaceHash || getWorkspaceHashReadOnly(opts.workspaceRoot || null, { stateDir: opts.stateDir });
  if (snapshot?.workspaceHash !== activeWorkspaceHash || snapshot.id !== cleanId) {
    return null;
  }

  const integrity = verifyEvidenceSnapshotIntegrity(snapshot, { ...opts, workspaceHash: activeWorkspaceHash });
  return {
    snapshot,
    integrity,
    blobUrl: buildBlobUrl(snapshot.imageSha256),
  };
}

/**
 * 列表检索当前工作空间的证据快照（严格只读，零目录/文件创建）
 */
function listEvidenceSnapshots(filters = {}, opts = {}) {
  const rootDir = getEvidenceRootDirReadOnly(opts);
  if (!fs.existsSync(rootDir)) return [];

  const activeWorkspaceHash = opts.workspaceHash || getWorkspaceHashReadOnly(opts.workspaceRoot || null, { stateDir: opts.stateDir });
  const filterMonth = typeof filters.month === 'string' && MONTH_DIR_RE.test(filters.month.trim()) ? filters.month.trim() : '';
  const filterSymbol = typeof filters.symbol === 'string' ? filters.symbol.trim().toLowerCase() : '';
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(filters.limit) || 50)));

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const monthDirs = dirEntries
    .filter((ent) => ent.isDirectory() && MONTH_DIR_RE.test(ent.name))
    .map((ent) => ent.name)
    .filter((name) => !filterMonth || name === filterMonth)
    .sort()
    .reverse();

  const items = [];
  for (const month of monthDirs) {
    const folder = path.join(rootDir, month);
    let files;
    try {
      files = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const stem = file.name.slice(0, -5);
      if (!EVIDENCE_ID_RE.test(stem)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(folder, file.name), 'utf8'));
        if (!parsed || parsed.workspaceHash !== activeWorkspaceHash) continue;
        if (filterSymbol) {
          const haystack = [parsed.symbol, parsed.code, parsed.secid, parsed.name]
            .map((v) => String(v || '').toLowerCase())
            .filter(Boolean);
          if (!haystack.some((v) => v === filterSymbol || v.includes(filterSymbol))) continue;
        }
        items.push({
          ...parsed,
          blobUrl: buildBlobUrl(parsed.imageSha256),
        });
      } catch {
        // skip unreadable snapshot in listing
      }
    }
  }

  items.sort((a, b) => {
    const tDiff = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    if (tDiff !== 0) return tDiff;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });

  return items.slice(0, limit);
}

/**
 * 读取当前工作空间的图片 Blob（严格只读 + 64 位 SHA 校验 + 零目录创建）
 */
function getEvidenceBlobBySha256(sha256, opts = {}) {
  if (typeof sha256 !== 'string') return null;
  const cleanSha = sha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(cleanSha)) return null;

  const rootDir = getEvidenceRootDirReadOnly(opts);
  const targetPath = blobPathForSha(rootDir, cleanSha);
  if (!fs.existsSync(targetPath)) return null;

  const buffer = fs.readFileSync(targetPath);
  if (sha256Hex(buffer) !== cleanSha) {
    throw evidenceError(500, 'BLOB_CORRUPTED', '图片 Blob 完整性校验失败');
  }

  const mimeType = detectImageMimeFromMagic(buffer) || 'image/png';
  return {
    sha256: cleanSha,
    buffer,
    byteLength: buffer.length,
    mimeType,
  };
}

/**
 * 枚举当前工作空间的所有证据快照 JSON 与 Blob 文件（供分卷备份使用，严格只读）
 */
function listWorkspaceEvidenceFilesReadOnly(opts = {}) {
  const rootDir = getEvidenceRootDirReadOnly(opts);
  if (!fs.existsSync(rootDir)) return [];

  const results = [];
  let topEntries;
  try {
    topEntries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of topEntries) {
    if (!ent.isDirectory()) continue;
    if (MONTH_DIR_RE.test(ent.name)) {
      const monthPath = path.join(rootDir, ent.name);
      for (const f of fs.readdirSync(monthPath, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        const stem = f.name.slice(0, -5);
        if (!EVIDENCE_ID_RE.test(stem)) continue;
        const fullPath = path.join(monthPath, f.name);
        const st = fs.statSync(fullPath);
        results.push({
          relPath: `${ent.name}/${f.name}`,
          fullPath,
          kind: 'snapshot',
          byteLength: st.size,
        });
      }
    } else if (ent.name === 'blobs') {
      const blobsRoot = path.join(rootDir, 'blobs');
      for (const bucket of fs.readdirSync(blobsRoot, { withFileTypes: true })) {
        if (!bucket.isDirectory() || !/^[a-f0-9]{2}$/.test(bucket.name)) continue;
        const bucketPath = path.join(blobsRoot, bucket.name);
        for (const f of fs.readdirSync(bucketPath, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.endsWith('.png')) continue;
          const stem = f.name.slice(0, -4);
          if (!SHA256_HEX_RE.test(stem) || stem.slice(0, 2) !== bucket.name) continue;
          const fullPath = path.join(bucketPath, f.name);
          const st = fs.statSync(fullPath);
          results.push({
            relPath: `blobs/${bucket.name}/${f.name}`,
            fullPath,
            kind: 'blob',
            byteLength: st.size,
          });
        }
      }
    }
  }

  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function isValidEvidenceRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const norm = relPath.replace(/\\/g, '/');
  if (norm.includes('..') || norm.startsWith('/')) return false;
  const snapMatch = /^(\d{4}-\d{2})\/(EVID-\d{8}-(?:[a-f0-9]{10}|[a-f0-9]{16}|[a-f0-9]{64}))\.json$/.exec(norm);
  if (snapMatch) return true;
  const blobMatch = /^blobs\/([a-f0-9]{2})\/([a-f0-9]{64})\.png$/.exec(norm);
  if (blobMatch && blobMatch[2].slice(0, 2) === blobMatch[1]) return true;
  return false;
}

module.exports = {
  assertExpectedWorkspace,
  EVIDENCE_SCHEMA_VERSION,
  MAX_IMAGE_BYTES,
  EVIDENCE_ID_RE,
  SHA256_HEX_RE,
  evidenceError,
  sha256Hex,
  canonicalStringify,
  getWorkspaceHashReadOnly,
  getEvidenceRootDirReadOnly,
  getEvidenceRootDirForWrite,
  computeEvidenceContentSha256,
  migrateEvidenceSnapshotOwnership,
  decodeIngressImage,
  detectImageMimeFromMagic,
  buildBlobUrl,
  createEvidenceSnapshot,
  verifyEvidenceSnapshotIntegrity,
  getEvidenceSnapshotById,
  listEvidenceSnapshots,
  getEvidenceBlobBySha256,
  listWorkspaceEvidenceFilesReadOnly,
  isValidEvidenceRelativePath,
};
