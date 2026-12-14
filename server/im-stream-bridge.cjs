'use strict';

/**
 * 飞书 Stream 个人投研桥接器（Phase 3 Lane A-2 · D3 / P0-6d）
 *
 * 安全红线与架构契约：
 * 1. 绝不复用 MiniQMT 的 `readOnlyConfirmLock`（完全不依赖 `execution-slot.cjs`）；
 * 2. 独立凭据命名空间 `im_stream.feishu`（落盘于 `im-stream-config.local.json`，敏感字段 AES-256-GCM 静态加密），
 *    与 `283e090` 群播报脚本/凭据及 `scheduler-config.local.json` 彻底物理隔离；
 * 3. 四维强制鉴权白名单（Fail-Closed）：`tenant_key` + `app_id` + `allowedOpenIds[]` + `allowedChatTypes`（默认严格仅 `['p2p']`）；
 * 4. 专属能力白名单：仅允许只读命令（`/status`、`/quote`、`/kb`、`/temp`、`/review`、`/help`）与提交待审草稿提案（`/propose`）；
 *    任何企图批准/提交写库/回滚/交易动作一律硬拒绝 `IM_WRITE_APPROVE_FORBIDDEN` 并记入安全审计日志；
 * 5. 发送与落回执间中断恢复闭环（对齐 `feishu-market-review.py:104`）：
 *    - 收到事件先持久化 `event_id` 幂等去重并 3 秒内 ACK；
 *    - 外发回复前先原子落盘 `status: 'pending'` + 确定性 `replyUuid = uuid5(...)` + `startedAtMs`；
 *    - 远端发送成功后原子更新回执为 `status: 'sent'` + `remoteMessageId`；
 *    - 进程崩溃后调用 `recoverPendingDeliveries`：可确认窗口内先查证或同 `replyUuid` 幂等重发（远端零重复），
 *      超过 `confirmWindowMs` 立即停发并标记 `status: 'unknown_delivery_state'`。
 * 6. 模块导入与所有只读查询严格零建目录、零建文件副作用。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveStateDirNoCreate } = require('./app-paths.cjs');
const { LruTtlCache } = require('./lru-cache.cjs');
const { encryptSecret, decryptSecret } = require('./secret-vault.cjs');
const { safeAppendAuditLog } = require('./audit-trail.cjs');
const { assertRestoreRecoveryClean } = require('./backup-zip-service.cjs');
const {
  DEFAULT_API_BASE_URL,
  DEFAULT_ACK_DEADLINE_MS,
  buildReplyUuid,
  normalizeFeishuEventEnvelope,
  createFeishuApiClient,
  FeishuStreamClient,
} = require('./im-adapters/feishu-stream.cjs');

const IM_STREAM_NAMESPACE = 'im_stream.feishu';
const IM_STREAM_CONFIG_FILENAME = 'im-stream-config.local.json';
const IM_STREAM_SUBDIR = 'im_stream';
const DEFAULT_ALLOWED_CHAT_TYPES = Object.freeze(['p2p']);
const DEFAULT_CONFIRM_WINDOW_MS = 35 * 60 * 1000; // 35 分钟，对齐 283e090 安全确认窗口
const MAX_PROPOSALS_STORED = 500;
const MAX_LOCAL_AUDIT_ENTRIES = 1000;
const MAX_EVENTS_STORED = 1000;
const MAX_DELIVERIES_STORED = 1000;
const MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 天滚动保留期
const ACTIVE_EVENT_STATUSES = new Set(['accepted', 'pending_delivery']);
const ACTIVE_DELIVERY_STATUSES = new Set(['pending']);
const SUMMARY_INDEX_CACHE = new LruTtlCache({ maxEntries: 32, defaultTtlMs: 24 * 60 * 60 * 1000 });
const summaryCacheStats = { diskHydrations: 0, memoryHits: 0 };

const SECURITY_BOUNDARY_ISOLATION = Object.freeze({
  namespace: IM_STREAM_NAMESPACE,
  reusesMiniQmtReadOnlyConfirmLock: false,
  touchesLegacyGroupBroadcastBot: false,
  directLibraryWriteAllowed: false,
  writeApproveAllowed: false,
});

const ALLOWED_IM_COMMANDS = Object.freeze([
  '/status',
  '/quote',
  '/kb',
  '/temp',
  '/review',
  '/propose',
  '/help',
]);

const ALLOWED_COMMAND_SET = new Set(ALLOWED_IM_COMMANDS);

const FORBIDDEN_WRITE_APPROVE_COMMANDS = new Set([
  '/approve',
  '/commit',
  '/apply',
  '/write',
  '/mutate',
  '/rollback',
  '/restore',
  '/delete',
  '/exec',
  '/trade',
  '/order',
  '/buy',
  '/sell',
  '/auto-approve',
  '/approve-mutation',
  '/approve-bot',
  '/commit-mutation',
]);

const FORBIDDEN_ACTION_NAMES = new Set([
  'approve',
  'approvemutation',
  'approvebotaction',
  'approve_mutation',
  'approve_bot_action',
  'commit',
  'commitmutation',
  'commitmutationplan',
  'commit_mutation_plan',
  'apply',
  'applymutation',
  'apply_mutation',
  'writelibrary',
  'write_library',
  'directwrite',
  'direct_write',
  'rollback',
  'restorebackup',
  'restore_backup',
  'executeorder',
  'placeorder',
  'slime_bot_approve',
]);

const FORBIDDEN_INLINE_ACTION_RE = /\b(approveMutation|approveBotAction|commitMutationPlan|applyMutation|restoreBackup|slime_bot_approve)\b|--(?:approve|commit|apply|direct-write|auto-approve)\b/i;

function bridgeError(statusCode, code, message, extra = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  err.publicError = true;
  if (extra && typeof extra === 'object') {
    Object.assign(err, extra);
  }
  return err;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex');
}

function maskSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '******';
  return `${s.slice(0, 2)}${'*'.repeat(Math.min(12, Math.max(4, s.length - 4)))}${s.slice(-2)}`;
}

function maskIdentifier(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 4)}***${s.slice(-3)}`;
}

function isMaskedPlaceholder(raw) {
  const s = String(raw || '').trim();
  return /^\*{4,}$/.test(s) || /^.{2}\*{4,}.{2}$/.test(s);
}

function getDirMtimeMsReadOnly(dirPath) {
  try {
    return fs.statSync(dirPath).mtimeMs;
  } catch {
    return -1;
  }
}

function extractRecordTimestampMs(obj, fallbackMs = 0) {
  if (!obj || typeof obj !== 'object') return fallbackMs;
  const candidates = [
    Number(obj.updatedAtMs),
    Date.parse(obj.updatedAt || ''),
    Number(obj.startedAtMs),
    Number(obj.receivedAtMs),
    Date.parse(obj.sentAt || ''),
    Date.parse(obj.receivedAt || ''),
  ];
  for (const ts of candidates) {
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return fallbackMs;
}

function computeSummaryCountsFromMaps(eventsMap, deliveriesMap) {
  let pending = 0;
  let sent = 0;
  let unknownDeliveryState = 0;
  const deliveryByUuid = new Set();
  for (const d of deliveriesMap.values()) {
    if (d.replyUuid) deliveryByUuid.add(d.replyUuid);
    if (d.status === 'pending') pending += 1;
    else if (d.status === 'sent') sent += 1;
    else if (d.status === 'unknown_delivery_state') unknownDeliveryState += 1;
  }
  let acceptedUnqueued = 0;
  for (const ev of eventsMap.values()) {
    if (
      ev.status === 'accepted' ||
      (ev.status === 'pending_delivery' && (!ev.replyUuid || !deliveryByUuid.has(ev.replyUuid)))
    ) {
      acceptedUnqueued += 1;
    }
  }
  return {
    total: deliveriesMap.size,
    pending,
    acceptedUnqueued,
    sent,
    unknownDeliveryState,
  };
}

function getSummaryIndexKey(imRoot) {
  return path.resolve(String(imRoot || '')).toLowerCase();
}

function syncSummaryIndexOnWrite(targetPath, obj) {
  if (!targetPath || !obj || typeof obj !== 'object') return;
  const dirPath = path.dirname(targetPath);
  const bucket = path.basename(dirPath);
  if (bucket !== 'events' && bucket !== 'deliveries') return;
  const imRoot = path.dirname(dirPath);
  const cacheKey = getSummaryIndexKey(imRoot);
  const entry = SUMMARY_INDEX_CACHE.get(cacheKey);
  if (!entry) return;
  const fileName = path.basename(targetPath);
  const tsMs = extractRecordTimestampMs(obj, Date.now());
  if (bucket === 'events') {
    entry.events.set(fileName, {
      status: String(obj.status || ''),
      replyUuid: String(obj.replyUuid || ''),
      tsMs,
    });
    entry.eventsDirMtimeMs = getDirMtimeMsReadOnly(dirPath);
  } else {
    entry.deliveries.set(fileName, {
      status: String(obj.status || ''),
      replyUuid: String(obj.replyUuid || ''),
      tsMs,
    });
    entry.deliveriesDirMtimeMs = getDirMtimeMsReadOnly(dirPath);
  }
  entry.counts = computeSummaryCountsFromMaps(entry.events, entry.deliveries);
  SUMMARY_INDEX_CACHE.set(cacheKey, entry);
}

/**
 * 强一致原子写盘（tmp -> fsync -> rename，Windows EPERM/EBUSY 短重试）
 */
function atomicWriteJsonSync(targetPath, obj) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const content = JSON.stringify(obj, null, 2) + '\n';
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = `${targetPath}.${suffix}`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      syncSummaryIndexOnWrite(targetPath, obj);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 3) {
        const end = Date.now() + 15 * (attempt + 1);
        while (Date.now() < end) {
          // brief spin for Windows handle release
        }
        continue;
      }
      break;
    }
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

function readJsonReadOnly(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function resolvePaths(options = {}) {
  const stateDir = options.stateDir
    ? path.resolve(String(options.stateDir))
    : resolveStateDirNoCreate();
  const imRoot = path.join(stateDir, IM_STREAM_SUBDIR);
  return {
    stateDir,
    isIsolatedStateDir: Boolean(options.stateDir),
    configPath: path.join(stateDir, IM_STREAM_CONFIG_FILENAME),
    imRoot,
    eventsDir: path.join(imRoot, 'events'),
    deliveriesDir: path.join(imRoot, 'deliveries'),
    proposalsPath: path.join(imRoot, 'proposals.json'),
    localAuditPath: path.join(imRoot, 'security-audit.jsonl'),
  };
}

function createDefaultFeishuConfig() {
  return {
    enabled: false,
    tenantKey: '',
    appId: '',
    appSecret: '',
    verificationToken: '',
    allowedOpenIds: [],
    allowedChatTypes: [...DEFAULT_ALLOWED_CHAT_TYPES],
    confirmWindowMs: DEFAULT_CONFIRM_WINDOW_MS,
    ackTimeoutMs: DEFAULT_ACK_DEADLINE_MS,
    apiBaseUrl: DEFAULT_API_BASE_URL,
    allowDraftProposals: true,
    replyInThread: false,
  };
}

function normalizeStringList(raw, { lowercase = false } = {}) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    let val = String(item || '').trim();
    if (!val) continue;
    if (lowercase) val = val.toLowerCase();
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

/**
 * 纯读加载 `im_stream.feishu` 配置（零建目录、零建文件副作用）
 */
function loadImStreamConfigReadOnly(options = {}) {
  const paths = resolvePaths(options);
  const def = createDefaultFeishuConfig();
  const raw = readJsonReadOnly(paths.configPath, null);
  const section = raw?.im_stream?.feishu && typeof raw.im_stream.feishu === 'object'
    ? raw.im_stream.feishu
    : {};

  const allowedChatTypes = normalizeStringList(section.allowedChatTypes, { lowercase: true });
  return {
    version: 1,
    namespace: IM_STREAM_NAMESPACE,
    updatedAt: raw?.updatedAt || null,
    feishu: {
      enabled: Boolean(section.enabled),
      tenantKey: String(section.tenantKey || '').trim(),
      appId: String(section.appId || '').trim(),
      appSecret: decryptSecret(section.appSecret),
      verificationToken: decryptSecret(section.verificationToken),
      allowedOpenIds: normalizeStringList(section.allowedOpenIds),
      allowedChatTypes: allowedChatTypes.length > 0 ? allowedChatTypes : [...DEFAULT_ALLOWED_CHAT_TYPES],
      confirmWindowMs: Math.max(
        1000,
        Number.isFinite(Number(section.confirmWindowMs)) && Number(section.confirmWindowMs) > 0
          ? Math.round(Number(section.confirmWindowMs))
          : DEFAULT_CONFIRM_WINDOW_MS
      ),
      ackTimeoutMs: Math.max(
        200,
        Math.min(
          3000,
          Number.isFinite(Number(section.ackTimeoutMs)) && Number(section.ackTimeoutMs) > 0
            ? Math.round(Number(section.ackTimeoutMs))
            : DEFAULT_ACK_DEADLINE_MS
        )
      ),
      apiBaseUrl: String(section.apiBaseUrl || DEFAULT_API_BASE_URL).trim() || DEFAULT_API_BASE_URL,
      allowDraftProposals: section.allowDraftProposals !== false,
      replyInThread: Boolean(section.replyInThread),
    },
  };
}

/**
 * 返回严格脱敏后的配置视图（永不暴露明文 appSecret / verificationToken）
 */
function sanitizeImStreamConfig(loaded) {
  const f = loaded?.feishu || createDefaultFeishuConfig();
  return {
    version: 1,
    namespace: IM_STREAM_NAMESPACE,
    updatedAt: loaded?.updatedAt || null,
    securityBoundary: { ...SECURITY_BOUNDARY_ISOLATION },
    im_stream: {
      feishu: {
        enabled: Boolean(f.enabled),
        tenantKey: f.tenantKey,
        appId: f.appId,
        hasAppSecret: Boolean(f.appSecret),
        maskedAppSecret: maskSecret(f.appSecret),
        hasVerificationToken: Boolean(f.verificationToken),
        maskedVerificationToken: maskSecret(f.verificationToken),
        allowedOpenIds: [...f.allowedOpenIds],
        allowedChatTypes: [...f.allowedChatTypes],
        confirmWindowMs: f.confirmWindowMs,
        ackTimeoutMs: f.ackTimeoutMs,
        apiBaseUrl: f.apiBaseUrl,
        allowDraftProposals: f.allowDraftProposals,
        replyInThread: f.replyInThread,
      },
    },
  };
}

function getSafeImStreamConfig(options = {}) {
  return sanitizeImStreamConfig(loadImStreamConfigReadOnly(options));
}

function saveImStreamConfig(patch = {}, options = {}) {
  const restoreGuard = typeof options.assertRestoreRecoveryClean === 'function'
    ? options.assertRestoreRecoveryClean
    : assertRestoreRecoveryClean;
  restoreGuard('im-stream.config.save');

  const input = patch?.im_stream?.feishu && typeof patch.im_stream.feishu === 'object'
    ? patch.im_stream.feishu
    : (patch?.feishu && typeof patch.feishu === 'object' ? patch.feishu : patch);

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw bridgeError(400, 'INVALID_CONFIG_PAYLOAD', 'IM Stream 配置须为合法 JSON 对象');
  }

  // 红线拦截：严禁试图打开写库批准、直接写库或注入 283e090 群播报/MiniQMT 开关
  if (
    input.allowWriteApprove === true ||
    input.allowDirectLibraryWrite === true ||
    input.enableApproveCommand === true
  ) {
    throw bridgeError(
      403,
      'IM_WRITE_APPROVE_FORBIDDEN',
      '飞书 IM Stream 永久禁止开启批准或直接写库能力（仅允许只读查询与待审草稿提案）'
    );
  }

  const paths = resolvePaths(options);
  const existing = loadImStreamConfigReadOnly(options);
  const prev = existing.feishu;

  let nextAppSecret = prev.appSecret;
  if (input.clearAppSecret === true) {
    nextAppSecret = '';
  } else if (typeof input.appSecret === 'string') {
    const trimmed = input.appSecret.trim();
    if (trimmed && !isMaskedPlaceholder(trimmed)) {
      nextAppSecret = trimmed;
    }
  }

  let nextVerificationToken = prev.verificationToken;
  if (input.clearVerificationToken === true) {
    nextVerificationToken = '';
  } else if (typeof input.verificationToken === 'string') {
    const trimmed = input.verificationToken.trim();
    if (trimmed && !isMaskedPlaceholder(trimmed)) {
      nextVerificationToken = trimmed;
    }
  }

  const nextAllowedOpenIds = input.allowedOpenIds !== undefined
    ? normalizeStringList(input.allowedOpenIds)
    : prev.allowedOpenIds;

  let nextAllowedChatTypes = prev.allowedChatTypes;
  if (input.allowedChatTypes !== undefined) {
    const normalized = normalizeStringList(input.allowedChatTypes, { lowercase: true });
    if (normalized.length === 0) {
      nextAllowedChatTypes = [...DEFAULT_ALLOWED_CHAT_TYPES];
    } else {
      const invalidTypes = normalized.filter((t) => t !== 'p2p' && t !== 'group');
      if (invalidTypes.length > 0) {
        throw bridgeError(400, 'INVALID_CHAT_TYPE', `不支持的会话类型: ${invalidTypes.join(', ')}`);
      }
      if (normalized.includes('group') && input.explicitAcknowledgeGroupRisk !== true) {
        throw bridgeError(
          403,
          'CHAT_TYPE_NOT_ALLOWED',
          '飞书 IM Stream 默认严格仅允许私聊 p2p，禁止未经显式风控声明放行群聊 group'
        );
      }
      nextAllowedChatTypes = normalized;
    }
  }

  const nextConfirmWindowMs = input.confirmWindowMs !== undefined
    ? Math.max(1000, Math.round(Number(input.confirmWindowMs) || DEFAULT_CONFIRM_WINDOW_MS))
    : prev.confirmWindowMs;

  const nextAckTimeoutMs = input.ackTimeoutMs !== undefined
    ? Math.max(200, Math.min(3000, Math.round(Number(input.ackTimeoutMs) || DEFAULT_ACK_DEADLINE_MS)))
    : prev.ackTimeoutMs;

  const nowIso = new Date((typeof options.nowFn === 'function' ? options.nowFn() : Date.now())).toISOString();
  const persisted = {
    version: 1,
    namespace: IM_STREAM_NAMESPACE,
    updatedAt: nowIso,
    im_stream: {
      feishu: {
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
        tenantKey: input.tenantKey !== undefined ? String(input.tenantKey || '').trim() : prev.tenantKey,
        appId: input.appId !== undefined ? String(input.appId || '').trim() : prev.appId,
        appSecret: nextAppSecret ? encryptSecret(nextAppSecret) : '',
        verificationToken: nextVerificationToken ? encryptSecret(nextVerificationToken) : '',
        allowedOpenIds: nextAllowedOpenIds,
        allowedChatTypes: nextAllowedChatTypes,
        confirmWindowMs: nextConfirmWindowMs,
        ackTimeoutMs: nextAckTimeoutMs,
        apiBaseUrl: input.apiBaseUrl !== undefined
          ? (String(input.apiBaseUrl || '').trim() || DEFAULT_API_BASE_URL)
          : prev.apiBaseUrl,
        allowDraftProposals: input.allowDraftProposals !== undefined
          ? Boolean(input.allowDraftProposals)
          : prev.allowDraftProposals,
        replyInThread: input.replyInThread !== undefined ? Boolean(input.replyInThread) : prev.replyInThread,
      },
    },
  };

  atomicWriteJsonSync(paths.configPath, persisted);
  return sanitizeImStreamConfig(loadImStreamConfigReadOnly(options));
}

// ---------------------------------------------------------------------------
// Four-Dimensional Mandatory Allowlist (Fail-Closed)
// ---------------------------------------------------------------------------

/**
 * 四维强制鉴权白名单：`tenant_key` + `app_id` + `allowedOpenIds[]` + `allowedChatTypes`（默认仅 `['p2p']`）
 */
function evaluateFourDimAuth(envelope, feishuConfig, evalOpts = {}) {
  const cfg = feishuConfig || createDefaultFeishuConfig();
  const cfgTenant = String(cfg.tenantKey || '').trim();
  const cfgAppId = String(cfg.appId || '').trim();
  const allowedOpenIds = normalizeStringList(cfg.allowedOpenIds);
  const allowedChatTypes = normalizeStringList(cfg.allowedChatTypes, { lowercase: true });
  const effectiveChatTypes = allowedChatTypes.length > 0 ? allowedChatTypes : [...DEFAULT_ALLOWED_CHAT_TYPES];

  if (!cfgTenant || !cfgAppId || allowedOpenIds.length === 0) {
    return {
      allowed: false,
      code: 'AUTH_NOT_CONFIGURED',
      failedDimension: 'config',
      reason: '飞书 Stream 四维白名单未配置完整（须同时配置 tenant_key、app_id 与 allowedOpenIds），已按 Fail-Closed 拦截',
    };
  }

  const evTenant = String(envelope?.tenantKey || '').trim();
  const evAppId = String(envelope?.appId || '').trim();
  const evOpenId = String(envelope?.openId || '').trim();
  const evChatType = String(envelope?.chatType || '').trim().toLowerCase();

  if (!evTenant || evTenant !== cfgTenant) {
    return {
      allowed: false,
      code: 'TENANT_MISMATCH',
      failedDimension: 'tenant_key',
      reason: '事件 tenant_key 与配置白名单不匹配',
    };
  }

  if (!evAppId || evAppId !== cfgAppId) {
    return {
      allowed: false,
      code: 'APP_ID_NOT_ALLOWED',
      failedDimension: 'app_id',
      reason: '事件 app_id 与配置白名单不匹配',
    };
  }

  if (!evOpenId || !allowedOpenIds.includes(evOpenId)) {
    return {
      allowed: false,
      code: 'OPEN_ID_NOT_ALLOWED',
      failedDimension: 'allowedOpenIds',
      reason: '发送者 open_id 不在个人白名单中',
    };
  }

  if (!evChatType || !effectiveChatTypes.includes(evChatType)) {
    return {
      allowed: false,
      code: 'CHAT_TYPE_NOT_ALLOWED',
      failedDimension: 'allowedChatTypes',
      reason: `会话类型「${evChatType || 'unknown'}」未获白名单授权（默认严格仅允许 p2p 私聊）`,
    };
  }

  const cfgVerifyToken = String(cfg.verificationToken || '').trim();
  if (!evalOpts.skipVerificationToken && cfgVerifyToken && String(envelope?.token || '').trim() !== cfgVerifyToken) {
    return {
      allowed: false,
      code: 'VERIFICATION_TOKEN_MISMATCH',
      failedDimension: 'verificationToken',
      reason: '事件 verificationToken 与本地隔离配置不匹配',
    };
  }

  return {
    allowed: true,
    code: 'OK',
    failedDimension: null,
    reason: '四维白名单鉴权通过',
  };
}

// ---------------------------------------------------------------------------
// Command Parser & Capability Allowlist (`P0-6d`)
// ---------------------------------------------------------------------------

function extractStructuredActionNames(actionObj) {
  const names = [];
  if (!actionObj || typeof actionObj !== 'object') return names;
  const candidates = [
    actionObj.action,
    actionObj.name,
    actionObj.type,
    actionObj.command,
    actionObj.value && typeof actionObj.value === 'object' ? actionObj.value.action : actionObj.value,
    actionObj.value && typeof actionObj.value === 'object' ? actionObj.value.command : null,
    actionObj.value && typeof actionObj.value === 'object' ? actionObj.value.type : null,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      names.push(c.trim());
    }
  }
  return names;
}

function normalizeActionToken(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^\//, '').replace(/[\s-]+/g, '_');
}

function parseAndAuthorizeCommand(envelope) {
  // 1. 先检查结构化交互卡片/动作回调（防范绕过斜杠命令直接触发 approveMutation）
  const structuredActions = extractStructuredActionNames(envelope?.action);
  for (const act of structuredActions) {
    const lower = act.toLowerCase();
    const compact = lower.replace(/[^a-z0-9]/g, '');
    if (
      FORBIDDEN_ACTION_NAMES.has(lower) ||
      FORBIDDEN_ACTION_NAMES.has(normalizeActionToken(act)) ||
      FORBIDDEN_ACTION_NAMES.has(compact) ||
      FORBIDDEN_WRITE_APPROVE_COMMANDS.has(`/${lower.replace(/^\//, '')}`)
    ) {
      return {
        allowed: false,
        code: 'IM_WRITE_APPROVE_FORBIDDEN',
        command: act,
        argsText: '',
        reason: `飞书 Stream 严禁触发写库/批准动作（检测到受禁动作: ${act}）`,
      };
    }
  }

  const text = String(envelope?.text || '').trim();
  if (!text) {
    return {
      allowed: false,
      code: 'IM_COMMAND_EMPTY',
      command: '',
      argsText: '',
      reason: '消息内容为空，请使用只读命令（/status /quote /kb /temp /review /propose /help）',
    };
  }

  const firstSpaceIdx = text.search(/\s/);
  const headRaw = firstSpaceIdx === -1 ? text : text.slice(0, firstSpaceIdx);
  const argsText = firstSpaceIdx === -1 ? '' : text.slice(firstSpaceIdx).trim();
  const headLower = headRaw.toLowerCase();
  const headActionCompact = headLower.replace(/^\//, '').replace(/[^a-z0-9]/g, '');

  // 2. 硬拒绝任何写库/批准/回滚/下单命令或内联动作标识（P0-6d）
  if (
    FORBIDDEN_WRITE_APPROVE_COMMANDS.has(headLower) ||
    FORBIDDEN_ACTION_NAMES.has(headLower) ||
    FORBIDDEN_ACTION_NAMES.has(normalizeActionToken(headRaw)) ||
    FORBIDDEN_ACTION_NAMES.has(headActionCompact) ||
    FORBIDDEN_INLINE_ACTION_RE.test(text)
  ) {
    return {
      allowed: false,
      code: 'IM_WRITE_APPROVE_FORBIDDEN',
      command: headRaw,
      argsText,
      reason: `飞书 Stream 严禁触发写库批准或提交操作（已硬拒绝: ${headRaw}）`,
    };
  }

  // 3. 严格命令白名单（不放行未登记命令）
  if (!ALLOWED_COMMAND_SET.has(headLower)) {
    return {
      allowed: false,
      code: 'IM_COMMAND_NOT_ALLOWED',
      command: headRaw,
      argsText,
      reason: `命令「${headRaw}」不在飞书 Stream 能力白名单中，仅支持：${ALLOWED_IM_COMMANDS.join(' ')}`,
    };
  }

  return {
    allowed: true,
    code: 'OK',
    command: headLower,
    argsText,
    reason: '命令白名单放行',
  };
}

// ---------------------------------------------------------------------------
// Read-Only Inspections (Zero Side Effects)
// ---------------------------------------------------------------------------

function listPendingProposalsReadOnly(options = {}) {
  const paths = resolvePaths(options);
  const store = readJsonReadOnly(paths.proposalsPath, { version: 1, items: [] });
  const items = Array.isArray(store?.items) ? store.items : [];
  return items.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function listDeliveriesReadOnly(options = {}) {
  const paths = resolvePaths(options);
  if (!fs.existsSync(paths.deliveriesDir)) return [];
  const entries = fs.readdirSync(paths.deliveriesDir, { withFileTypes: true });
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const obj = readJsonReadOnly(path.join(paths.deliveriesDir, entry.name), null);
    if (obj && typeof obj === 'object') {
      records.push(obj);
    }
  }
  records.sort((a, b) => (Number(b.startedAtMs) || 0) - (Number(a.startedAtMs) || 0));
  return records;
}

function listEventsReadOnly(options = {}) {
  const paths = resolvePaths(options);
  if (!fs.existsSync(paths.eventsDir)) return [];
  const entries = fs.readdirSync(paths.eventsDir, { withFileTypes: true });
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const obj = readJsonReadOnly(path.join(paths.eventsDir, entry.name), null);
    if (obj && typeof obj === 'object') {
      records.push(obj);
    }
  }
  records.sort((a, b) => (Number(a.receivedAtMs) || 0) - (Number(b.receivedAtMs) || 0));
  return records;
}

function listSecurityAuditReadOnly(options = {}) {
  const paths = resolvePaths(options);
  if (!fs.existsSync(paths.localAuditPath)) return [];
  try {
    const raw = fs.readFileSync(paths.localAuditPath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function pruneRecordDirectory(dirPath, { activeStatuses, maxStored, maxAgeMs, nowMs }) {
  if (!fs.existsSync(dirPath)) return { scanned: 0, pruned: 0, remaining: 0, removedFiles: [] };
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { scanned: 0, pruned: 0, remaining: 0, removedFiles: [] };
  }
  const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.json'));
  const totalCount = jsonFiles.length;
  const evictable = [];
  const expiredFiles = [];

  for (const entry of jsonFiles) {
    const fullPath = path.join(dirPath, entry.name);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
    } catch {
      continue;
    }
    const obj = readJsonReadOnly(fullPath, null);
    if (!obj || typeof obj !== 'object') {
      evictable.push({ name: entry.name, fullPath, tsMs: mtimeMs, corrupted: true });
      continue;
    }
    const status = String(obj.status || '');
    if (activeStatuses.has(status)) {
      continue;
    }
    const tsMs = extractRecordTimestampMs(obj, mtimeMs);
    const isExpired = tsMs > 0 && nowMs > tsMs && nowMs - tsMs > maxAgeMs;
    if (isExpired) {
      expiredFiles.push({ name: entry.name, fullPath, tsMs });
    } else {
      evictable.push({ name: entry.name, fullPath, tsMs });
    }
  }

  const removedFiles = [];
  const tryRemove = (item) => {
    try {
      fs.unlinkSync(item.fullPath);
      removedFiles.push(item.name);
      return true;
    } catch {
      return false;
    }
  };

  for (const item of expiredFiles) {
    tryRemove(item);
  }

  let remaining = totalCount - removedFiles.length;
  if (remaining > maxStored && evictable.length > 0) {
    evictable.sort((a, b) => a.tsMs - b.tsMs);
    for (const item of evictable) {
      if (remaining <= maxStored) break;
      if (tryRemove(item)) {
        remaining -= 1;
      }
    }
  }

  return {
    scanned: totalCount,
    pruned: removedFiles.length,
    remaining,
    removedFiles,
  };
}

/**
 * 对 `events/` 与 `deliveries/` 终态记录执行 7 天或 1000 条滚动裁剪（严禁删除 pending/accepted/pending_delivery 在途记录）
 */
function pruneImStreamRecords(options = {}) {
  const paths = resolvePaths(options);
  const nowMs =
    Number.isFinite(Number(options.nowMs)) && Number(options.nowMs) > 0
      ? Number(options.nowMs)
      : typeof options.nowFn === 'function'
        ? options.nowFn()
        : Date.now();
  const maxEventsStored = Math.max(1, Math.round(Number(options.maxEventsStored) || MAX_EVENTS_STORED));
  const maxDeliveriesStored = Math.max(1, Math.round(Number(options.maxDeliveriesStored) || MAX_DELIVERIES_STORED));
  const maxRecordAgeMs =
    options.maxRecordAgeMs !== undefined && Number.isFinite(Number(options.maxRecordAgeMs)) && Number(options.maxRecordAgeMs) > 0
      ? Number(options.maxRecordAgeMs)
      : MAX_RECORD_AGE_MS;

  const eventsRes = pruneRecordDirectory(paths.eventsDir, {
    activeStatuses: ACTIVE_EVENT_STATUSES,
    maxStored: maxEventsStored,
    maxAgeMs: maxRecordAgeMs,
    nowMs,
  });
  const deliveriesRes = pruneRecordDirectory(paths.deliveriesDir, {
    activeStatuses: ACTIVE_DELIVERY_STATUSES,
    maxStored: maxDeliveriesStored,
    maxAgeMs: maxRecordAgeMs,
    nowMs,
  });

  if (eventsRes.pruned > 0 || deliveriesRes.pruned > 0) {
    const cacheKey = getSummaryIndexKey(paths.imRoot);
    const cached = SUMMARY_INDEX_CACHE.get(cacheKey);
    if (cached) {
      for (const f of eventsRes.removedFiles) cached.events.delete(f);
      for (const f of deliveriesRes.removedFiles) cached.deliveries.delete(f);
      cached.eventsDirMtimeMs = getDirMtimeMsReadOnly(paths.eventsDir);
      cached.deliveriesDirMtimeMs = getDirMtimeMsReadOnly(paths.deliveriesDir);
      cached.counts = computeSummaryCountsFromMaps(cached.events, cached.deliveries);
      SUMMARY_INDEX_CACHE.set(cacheKey, cached);
    }
  }

  return {
    ok: true,
    eventsPruned: eventsRes.pruned,
    deliveriesPruned: deliveriesRes.pruned,
    eventsRemaining: eventsRes.remaining,
    deliveriesRemaining: deliveriesRes.remaining,
  };
}

function getDeliverySummaryCountsReadOnly(options = {}) {
  const paths = resolvePaths(options);
  const cacheKey = getSummaryIndexKey(paths.imRoot);
  const eventsDirMtimeMs = getDirMtimeMsReadOnly(paths.eventsDir);
  const deliveriesDirMtimeMs = getDirMtimeMsReadOnly(paths.deliveriesDir);

  if (eventsDirMtimeMs < 0 && deliveriesDirMtimeMs < 0) {
    return { total: 0, pending: 0, acceptedUnqueued: 0, sent: 0, unknownDeliveryState: 0 };
  }

  const cached = SUMMARY_INDEX_CACHE.get(cacheKey);
  if (
    cached &&
    cached.eventsDirMtimeMs === eventsDirMtimeMs &&
    cached.deliveriesDirMtimeMs === deliveriesDirMtimeMs
  ) {
    summaryCacheStats.memoryHits += 1;
    return { ...cached.counts };
  }

  summaryCacheStats.diskHydrations += 1;
  const eventsMap = new Map();
  if (eventsDirMtimeMs >= 0) {
    try {
      const entries = fs.readdirSync(paths.eventsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const obj = readJsonReadOnly(path.join(paths.eventsDir, entry.name), null);
        if (obj && typeof obj === 'object') {
          eventsMap.set(entry.name, {
            status: String(obj.status || ''),
            replyUuid: String(obj.replyUuid || ''),
            tsMs: extractRecordTimestampMs(obj, 0),
          });
        }
      }
    } catch {
      // ignore
    }
  }
  const deliveriesMap = new Map();
  if (deliveriesDirMtimeMs >= 0) {
    try {
      const entries = fs.readdirSync(paths.deliveriesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const obj = readJsonReadOnly(path.join(paths.deliveriesDir, entry.name), null);
        if (obj && typeof obj === 'object') {
          deliveriesMap.set(entry.name, {
            status: String(obj.status || ''),
            replyUuid: String(obj.replyUuid || ''),
            tsMs: extractRecordTimestampMs(obj, 0),
          });
        }
      }
    } catch {
      // ignore
    }
  }

  const counts = computeSummaryCountsFromMaps(eventsMap, deliveriesMap);
  SUMMARY_INDEX_CACHE.set(cacheKey, {
    events: eventsMap,
    deliveries: deliveriesMap,
    counts,
    eventsDirMtimeMs,
    deliveriesDirMtimeMs,
  });
  return { ...counts };
}

function getImStreamSummaryCacheStats() {
  return { ...summaryCacheStats };
}

function getImStreamStatus(options = {}) {
  const loaded = loadImStreamConfigReadOnly(options);
  const safeConfig = sanitizeImStreamConfig(loaded);
  const deliveryCounts = getDeliverySummaryCountsReadOnly(options);
  const proposals = listPendingProposalsReadOnly(options);
  const audits = listSecurityAuditReadOnly(options);

  return {
    ok: true,
    namespace: IM_STREAM_NAMESPACE,
    securityBoundary: { ...SECURITY_BOUNDARY_ISOLATION },
    allowedCommands: [...ALLOWED_IM_COMMANDS],
    config: safeConfig.im_stream.feishu,
    deliveries: deliveryCounts,
    proposals: {
      total: proposals.length,
      pendingHumanReview: proposals.filter((p) => p.status === 'pending_human_review').length,
    },
    recentSecurityAuditCount: audits.length,
    recentSecurityAudits: audits.slice(-10),
  };
}

// ---------------------------------------------------------------------------
// Default Real Workbench Read-Only Query Adapters (Lazy-Loaded, Zero Side Effects)
// ---------------------------------------------------------------------------

function resolveDefaultWorkbenchServices(overrides = {}) {
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  return {
    fetchStockSnapshot: typeof ov.fetchStockSnapshot === 'function'
      ? ov.fetchStockSnapshot
      : (symbol) => require('./market-fetcher.cjs').fetchStockSnapshotForJudgment(symbol),
    loadWorkspaceReadOnly: typeof ov.loadWorkspaceReadOnly === 'function'
      ? ov.loadWorkspaceReadOnly
      : () => require('./knowledge-store.cjs').loadWorkspace({ readOnly: true, skipSqliteSync: true }),
    searchKbV2: typeof ov.searchKbV2 === 'function'
      ? ov.searchKbV2
      : (opts) => require('./knowledge-store.cjs').getKbSearch(opts),
    getMarketTempSummary: typeof ov.getMarketTempSummary === 'function'
      ? ov.getMarketTempSummary
      : (params) => require('./market-temperature-engine.cjs').getMarketTempSummary(params),
    loadTempHistoryStore: typeof ov.loadTempHistoryStore === 'function'
      ? ov.loadTempHistoryStore
      : () => require('./market-temperature-engine.cjs').loadHistoryStore(false),
  };
}

function searchCardsInMemory(ws, query, limit = 5) {
  const qLower = String(query || '').trim().toLowerCase();
  const terms = qLower.split(/[\s,，;；/]+/).filter(Boolean);
  const candidates = [];
  const pushCard = (kind, card) => {
    const title = String(card?.title || '').trim();
    const id = String(card?.id || '').trim();
    const body = kind === 'methodology'
      ? [card?.coreThesis, card?.logicChain, card?.applicableConditions, card?.topic].filter(Boolean).join(' ')
      : [card?.facts, card?.industryImplications, card?.aShareMapping, card?.categoryTag].filter(Boolean).join(' ');
    const hay = `${id} ${title} ${body}`.toLowerCase();
    let score = 0;
    if (hay.includes(qLower)) score += 10;
    for (const term of terms) {
      if (title.toLowerCase().includes(term)) score += 5;
      else if (hay.includes(term)) score += 2;
    }
    if (score > 0) {
      candidates.push({
        kind,
        id: id || '--',
        title: title || '(未命名)',
        snippet: String(body || '').replace(/\s+/g, ' ').slice(0, 72),
        score,
      });
    }
  };
  for (const c of ws?.methodology?.cards || []) pushCard('methodology', c);
  for (const c of ws?.cognition?.cards || []) pushCard('cognition', c);
  candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return candidates.slice(0, limit);
}

// ---------------------------------------------------------------------------
// IM Stream Bridge Instance (Event Dedupe + Outbox + Crash Recovery)
// ---------------------------------------------------------------------------

function createImStreamBridge(options = {}) {
  const paths = resolvePaths(options);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const restoreGuard = typeof options.assertRestoreRecoveryClean === 'function'
    ? options.assertRestoreRecoveryClean
    : assertRestoreRecoveryClean;
  const customAuditLogger = typeof options.auditLogger === 'function' ? options.auditLogger : null;
  const commandHandlers = options.commandHandlers && typeof options.commandHandlers === 'object'
    ? options.commandHandlers
    : {};
  const wbServices = resolveDefaultWorkbenchServices(options.services);

  let injectedClient = options.feishuClient || null;
  let injectedTransportFactory = typeof options.transportFactory === 'function' ? options.transportFactory : null;
  const runtimeId = crypto.randomUUID();
  let assertRuntimeAuthorized = options.assertRuntimeAuthorized;
  let runtimeStopped = false;
  let runtimeGeneration = 0;
  let streamClient = null;

  function revokeImStreamRuntime() {
    runtimeStopped = true;
    runtimeGeneration++;
    return stopStream();
  }
  let activeCredentialFingerprint = '';

  function resolveClient() {
    if (injectedClient) return injectedClient;
    const loaded = loadImStreamConfigReadOnly(options);
    return createFeishuApiClient(loaded.feishu, {
      fetchImpl: options.fetchImpl,
      nowFn,
      queryDeliveryByUuid: options.queryDeliveryByUuid,
    });
  }

  function recordSecurityAudit({ action, code = '', summary = '', envelope = null, meta = null } = {}) {
    const nowIso = new Date(nowFn()).toISOString();
    const entry = {
      id: `imaud_${nowFn()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: nowIso,
      category: 'im_stream_security',
      namespace: IM_STREAM_NAMESPACE,
      action: String(action || 'im_stream_event'),
      code: String(code || ''),
      summary: String(summary || '').slice(0, 500),
      actor: envelope?.openId ? `feishu:${maskIdentifier(envelope.openId)}` : 'im_stream',
      eventId: envelope?.eventId || null,
      chatType: envelope?.chatType || null,
      ...(meta && typeof meta === 'object' ? { meta } : {}),
    };

    try {
      if (!fs.existsSync(paths.imRoot)) {
        fs.mkdirSync(paths.imRoot, { recursive: true });
      }
      fs.appendFileSync(paths.localAuditPath, JSON.stringify(entry) + '\n', 'utf8');
      // 控制本地审计文件条数上限，避免无限增长
      const allLines = fs.readFileSync(paths.localAuditPath, 'utf8').split(/\r?\n/).filter(Boolean);
      if (allLines.length > MAX_LOCAL_AUDIT_ENTRIES) {
        const trimmed = allLines.slice(-MAX_LOCAL_AUDIT_ENTRIES).join('\n') + '\n';
        fs.writeFileSync(paths.localAuditPath, trimmed, 'utf8');
      }
    } catch {
      // non-fatal local audit fallback
    }

    if (customAuditLogger) {
      try {
        customAuditLogger(entry);
      } catch {
        // non-fatal
      }
    } else if (!paths.isIsolatedStateDir) {
      safeAppendAuditLog({
        category: 'im_stream_security',
        action: entry.action,
        summary: entry.summary,
        targetIds: entry.eventId ? [entry.eventId] : [],
        actor: entry.actor,
        meta: {
          namespace: IM_STREAM_NAMESPACE,
          code: entry.code,
          chatType: entry.chatType,
          ...(meta && typeof meta === 'object' ? meta : {}),
        },
      });
    }
    return entry;
  }

  function getEventReceiptPath(eventId) {
    return path.join(paths.eventsDir, `${sha256Hex(eventId)}.json`);
  }

  function getDeliveryPath(replyUuid) {
    return path.join(paths.deliveriesDir, `${replyUuid}.json`);
  }

  let terminalWritesSincePrune = 0;
  function maybePruneRecordsOnTerminalWrite(currentNowMs) {
    terminalWritesSincePrune += 1;
    const maxEv = Math.max(1, Math.round(Number(options.maxEventsStored) || MAX_EVENTS_STORED));
    const maxDel = Math.max(1, Math.round(Number(options.maxDeliveriesStored) || MAX_DELIVERIES_STORED));
    const cached = SUMMARY_INDEX_CACHE.get(getSummaryIndexKey(paths.imRoot));
    const overLimit = cached && (cached.events.size > maxEv || cached.deliveries.size > maxDel);
    if (overLimit || terminalWritesSincePrune >= Math.min(25, Math.max(1, Math.min(maxEv, maxDel)))) {
      terminalWritesSincePrune = 0;
      try {
        pruneImStreamRecords({
          ...options,
          nowMs: currentNowMs,
          maxEventsStored: maxEv,
          maxDeliveriesStored: maxDel,
        });
      } catch {
        // non-fatal rolling prune
      }
    }
  }

  function upsertPendingProposal({ eventId, envelope, content }) {
    restoreGuard('im-stream.proposal.create');
    const proposalId = `improp_${sha256Hex(eventId).slice(0, 16)}`;
    const store = readJsonReadOnly(paths.proposalsPath, { version: 1, items: [] });
    const items = Array.isArray(store?.items) ? [...store.items] : [];
    const existing = items.find((item) => item.proposalId === proposalId || item.eventId === eventId);
    if (existing) {
      return { created: false, proposal: existing };
    }
    const nowIso = new Date(nowFn()).toISOString();
    const proposal = {
      proposalId,
      eventId,
      namespace: IM_STREAM_NAMESPACE,
      status: 'pending_human_review',
      directLibraryWrite: false,
      requiresHumanApprovalInWorkbenchUi: true,
      authorOpenId: envelope.openId,
      chatId: envelope.chatId,
      tenantKey: envelope.tenantKey,
      content: String(content || '').slice(0, 4000),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    items.unshift(proposal);
    if (items.length > MAX_PROPOSALS_STORED) {
      items.length = MAX_PROPOSALS_STORED;
    }
    atomicWriteJsonSync(paths.proposalsPath, { version: 1, updatedAt: nowIso, items });
    return { created: true, proposal };
  }

  async function executeAllowedCommand(authCmd, envelope, generation) {
    const cmd = authCmd.command;
    const argsText = authCmd.argsText;
    const ctx = {
      command: cmd,
      argsText,
      envelope,
      readOnly: cmd !== '/propose',
      directLibraryWrite: false,
    };

    if (cmd === '/help') {
      return {
        replyText: [
          '三库工作台 · 飞书 Stream 个人助手（只读与待审草稿模式）',
          `可用命令：${ALLOWED_IM_COMMANDS.join('  ')}`,
          '安全边界：本通道严禁批准或直接写入正式三库；/propose 仅落入待审队列，需在工作台 UI 人工核验后批准。',
        ].join('\n'),
        proposalId: null,
      };
    }

    if (cmd === '/status') {
      if (typeof commandHandlers.status === 'function') {
        const res = await commandHandlers.status(ctx);
        return { replyText: typeof res === 'string' ? res : String(res?.text || '状态正常'), proposalId: null };
      }
      const st = getImStreamStatus(options);
      const streamState = streamClient ? streamClient.getStatus().state : 'stopped';
      let kbNote = '';
      try {
        const ws = wbServices.loadWorkspaceReadOnly();
        const mCnt = ws?.methodology?.cards?.length || 0;
        const cCnt = ws?.cognition?.cards?.length || 0;
        const rCnt = ws?.ledger?.dailyReviews?.length || 0;
        kbNote = `｜三库 方法论${mCnt}/认知${cCnt}/复盘${rCnt}`;
      } catch {
        // read-only workspace optional
      }
      return {
        replyText: `工作台 IM Stream（${streamState}）｜命名空间 ${st.namespace}｜待审草稿 ${st.proposals.pendingHumanReview} 条｜待恢复投递 ${st.deliveries.pending + st.deliveries.acceptedUnqueued} 条${kbNote}`,
        proposalId: null,
      };
    }

    if (cmd === '/quote') {
      const symbol = argsText.split(/\s+/)[0] || '';
      if (!symbol) {
        return { replyText: '用法：/quote <标的代码>，例如 /quote 600519.SH', proposalId: null };
      }
      if (typeof commandHandlers.quote === 'function') {
        const res = await commandHandlers.quote({ ...ctx, symbol });
        return { replyText: typeof res === 'string' ? res : String(res?.text || ''), proposalId: null };
      }
      try {
        const snap = await wbServices.fetchStockSnapshot(symbol);
        if (!snap || snap.ok === false) {
          return {
            replyText: `[只读行情] 未查到标的 ${symbol} 的有效日K行情：${snap?.error || '无返回数据'}`,
            proposalId: null,
          };
        }
        const pctStr = snap.pct != null ? `${Number(snap.pct) >= 0 ? '+' : ''}${Number(snap.pct).toFixed(2)}%` : '--';
        const amtStr = snap.amountYi != null ? `${Number(snap.amountYi).toFixed(2)}亿` : '--';
        const maParts = [
          snap.ma5 != null ? `MA5 ${snap.ma5}` : null,
          snap.ma10 != null ? `MA10 ${snap.ma10}` : null,
          snap.ma20 != null ? `MA20 ${snap.ma20}` : null,
        ].filter(Boolean).join(' / ');
        return {
          replyText: `[只读行情] ${snap.name || symbol} (${snap.code || symbol})｜${snap.tradeDate || '--'}｜收盘 ${snap.close ?? '--'}（${pctStr}）｜成交额 ${amtStr}${maParts ? `｜${maParts}` : ''}｜来源 ${snap.source || 'market-fetcher'}`,
          proposalId: null,
        };
      } catch (err) {
        return {
          replyText: `[只读行情] 查询标的 ${symbol} 失败：${err?.message || '数据源暂不可用'}`,
          proposalId: null,
        };
      }
    }

    if (cmd === '/kb') {
      const query = argsText;
      if (!query) {
        return { replyText: '用法：/kb <检索关键词>，例如 /kb 止损', proposalId: null };
      }
      if (typeof commandHandlers.kb === 'function') {
        const res = await commandHandlers.kb({ ...ctx, query });
        return { replyText: typeof res === 'string' ? res : String(res?.text || ''), proposalId: null };
      }
      try {
        const ws = wbServices.loadWorkspaceReadOnly();
        let hits = [];
        if (ws?.kbMode === 'v2') {
          try {
            const v2 = wbServices.searchKbV2({ query, limit: 5 });
            if (v2?.ok && Array.isArray(v2.results) && v2.results.length > 0) {
              hits = v2.results.slice(0, 5).map((r) => ({
                id: r.id || r.cardId || '--',
                title: r.title || '(未命名)',
                snippet: String(r.snippet || r.summary || r.coreThesis || '').replace(/\s+/g, ' ').slice(0, 72),
              }));
            }
          } catch {
            // fallback to in-memory read-only scan
          }
        }
        if (hits.length === 0) {
          hits = searchCardsInMemory(ws, query, 5);
        }
        if (hits.length === 0) {
          const mCnt = ws?.methodology?.cards?.length || 0;
          const cCnt = ws?.cognition?.cards?.length || 0;
          return {
            replyText: `[只读三库检索] 关键词「${query}」在当前工作空间（方法论 ${mCnt} / 认知 ${cCnt}）未命中匹配卡片。`,
            proposalId: null,
          };
        }
        const lines = hits.map((h, i) => `${i + 1}. [${h.id}] ${h.title}${h.snippet ? `：${h.snippet}` : ''}`);
        return {
          replyText: `[只读三库检索] 关键词「${query}」命中 ${hits.length} 条（${ws?.kbMode || 'v1'}）：\n${lines.join('\n')}`,
          proposalId: null,
        };
      } catch (err) {
        return {
          replyText: `[只读三库检索] 关键词「${query}」读取工作空间失败：${err?.message || '未检测到三库目录'}`,
          proposalId: null,
        };
      }
    }

    if (cmd === '/temp') {
      if (typeof commandHandlers.temp === 'function') {
        const res = await commandHandlers.temp(ctx);
        return { replyText: typeof res === 'string' ? res : String(res?.text || ''), proposalId: null };
      }
      try {
        const asOf = argsText.split(/\s+/)[0] || '';
        const summary = await wbServices.getMarketTempSummary(asOf && /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? { asOfDate: asOf } : {});
        const indices = Array.isArray(summary?.indices) ? summary.indices.filter((x) => x && x.temperature != null) : [];
        if (indices.length > 0) {
          const lines = indices.slice(0, 5).map((idx) => {
            const delta = idx.tempDelta != null ? ` (${Number(idx.tempDelta) >= 0 ? '+' : ''}${idx.tempDelta})` : '';
            return `- ${idx.name || idx.id}：${idx.temperature}°${delta}｜${idx.state || idx.tempZoneLabel || '--'}`;
          });
          return {
            replyText: `[只读市场温度] 截面 ${summary.resolvedDate || asOf || '最新'}\n${lines.join('\n')}`,
            proposalId: null,
          };
        }
      } catch {
        // fall back to local history store
      }
      try {
        const store = wbServices.loadTempHistoryStore();
        const latest = Array.isArray(store?.history) && store.history.length > 0
          ? store.history[store.history.length - 1]
          : null;
        if (latest) {
          return {
            replyText: `[只读市场温度] 本地存档 ${latest.date || '--'}｜温度 ${latest.temperature ?? '--'}°｜状态 ${latest.state || latest.node || '--'}`,
            proposalId: null,
          };
        }
      } catch {
        // ignore
      }
      return { replyText: '[只读市场温度] 暂无可用宽基温度快照（行情接口与本地历史存档均为空）。', proposalId: null };
    }

    if (cmd === '/review') {
      const reviewDate = argsText.split(/\s+/)[0] || '';
      if (typeof commandHandlers.review === 'function') {
        const res = await commandHandlers.review({ ...ctx, date: reviewDate });
        return { replyText: typeof res === 'string' ? res : String(res?.text || ''), proposalId: null };
      }
      try {
        const ws = wbServices.loadWorkspaceReadOnly();
        const reviews = Array.isArray(ws?.ledger?.dailyReviews) ? [...ws.ledger.dailyReviews] : [];
        reviews.sort((a, b) => String(b?.date || '').localeCompare(String(a?.date || '')));
        const hit = reviewDate
          ? reviews.find((r) => String(r?.date || '').startsWith(reviewDate))
          : reviews[0];
        if (!hit) {
          return {
            replyText: `[只读复盘台账] 未找到 ${reviewDate || '近期'} 的日度复盘记录（当前台账共 ${reviews.length} 篇）。`,
            proposalId: null,
          };
        }
        const anchors = Array.isArray(hit.nextAnchors) && hit.nextAnchors.length > 0
          ? hit.nextAnchors.slice(0, 3).map((a) => (typeof a === 'string' ? a : (a?.text || a?.title || ''))).filter(Boolean).join('；')
          : '';
        return {
          replyText: `[只读复盘台账] ${hit.date || '--'}｜${hit.title || hit.fullTitle || '日度复盘'}｜评分 ${hit.score ?? '--'}｜状态 ${hit.marketState || '--'}${anchors ? `｜跟踪锚：${anchors}` : ''}`,
          proposalId: null,
        };
      } catch (err) {
        return {
          replyText: `[只读复盘台账] 读取复盘台账失败：${err?.message || '未检测到台账文件'}`,
          proposalId: null,
        };
      }
    }

    if (cmd === '/propose') {
      if (!argsText) {
        return { replyText: '用法：/propose <草稿内容>（仅写入待审提案队列，绝不直接修改正式三库）', proposalId: null };
      }
      assertAllowed(await checkDeliveryAccess(envelope, generation));
      const liveConfig = loadImStreamConfigReadOnly(options).feishu;
      assertAllowed(recoveryAuth(envelope, generation, liveConfig));
      if (liveConfig.allowDraftProposals !== true) {
        assertAllowed({allowed:false, code:'IM_DRAFT_PROPOSAL_DISABLED', failedDimension:'allowDraftProposals',
          reason:'当前配置已关闭飞书待审草稿提案功能'});
      }
      const { proposal } = upsertPendingProposal({
        eventId: envelope.eventId,
        envelope,
        content: argsText,
      });
      recordSecurityAudit({
        action: 'im_stream_draft_proposed',
        code: 'OK',
        summary: `飞书提交待审草稿提案 ${proposal.proposalId}（严禁直写正式三库）`,
        envelope,
        meta: { proposalId: proposal.proposalId, directLibraryWrite: false },
      });
      if (typeof commandHandlers.propose === 'function') {
        const res = await commandHandlers.propose({ ...ctx, proposal });
        if (typeof res === 'string' && res.trim()) {
          return { replyText: res, proposalId: proposal.proposalId };
        }
      }
      return {
        replyText: `已提交待审草稿提案 ${proposal.proposalId}（状态：pending_human_review，未写入正式三库，请在工作台 UI 人工核验）。`,
        proposalId: proposal.proposalId,
      };
    }

    throw bridgeError(403, 'IM_COMMAND_NOT_ALLOWED', `命令未授权: ${cmd}`);
  }

  /**
   * 处理一条入站飞书事件：
   * 1) 四维白名单强鉴权
   * 2) event_id 持久化去重 + 3 秒内立刻 ACK
   * 3) 能力白名单校验（P0-6d 硬拒写库/批准）
   * 4) 发前原子落盘 pending + uuid5 -> 远端发送 -> 原子更新 sent 回执
   */
  async function handleInboundEvent(rawEnvelope, callOptions = {}) {
    const generation = runtimeGeneration;
    const receivedAtMs = nowFn();
    const envelope = rawEnvelope && typeof rawEnvelope === 'object' && 'tenantKey' in rawEnvelope && 'chatType' in rawEnvelope
      ? rawEnvelope
      : normalizeFeishuEventEnvelope(rawEnvelope, { receivedAtMs });

    const ackFn = typeof callOptions.ack === 'function' ? callOptions.ack : () => {};
    let acked = false;
    let ackElapsedMs = 0;
    const emitAckOnce = (code = 200) => {
      if (acked) return;
      acked = true;
      ackElapsedMs = Math.max(0, nowFn() - receivedAtMs);
      ackFn({ code, eventId: envelope.eventId, ackElapsedMs });
    };

    const loaded = loadImStreamConfigReadOnly(options);
    const feishuCfg = loaded.feishu;

    // 1. 四维强制鉴权白名单
    const authRes = evaluateFourDimAuth(envelope, feishuCfg);
    if (!authRes.allowed) {
      recordSecurityAudit({
        action: 'im_stream_auth_rejected',
        code: authRes.code,
        summary: `四维白名单拦截（${authRes.failedDimension}）：${authRes.reason}`,
        envelope,
        meta: {
          failedDimension: authRes.failedDimension,
          tenantKeyMasked: maskIdentifier(envelope.tenantKey),
          appIdMasked: maskIdentifier(envelope.appId),
          chatType: envelope.chatType,
        },
      });
      emitAckOnce(200);
      return {
        ok: false,
        accepted: false,
        blocked: true,
        acked: true,
        ackElapsedMs,
        code: authRes.code,
        failedDimension: authRes.failedDimension,
        error: authRes.reason,
        replyDispatched: false,
      };
    }

    if (!envelope.eventId) {
      emitAckOnce(400);
      return {
        ok: false,
        accepted: false,
        blocked: true,
        acked: true,
        ackElapsedMs,
        code: 'MISSING_EVENT_ID',
        error: '缺少 event_id，无法执行幂等去重',
        replyDispatched: false,
      };
    }

    // 2. event_id 持久化幂等去重 + 立即 ACK（< 3s SLA，先于命令执行与外发）
    restoreGuard('im-stream.event.ingest');
    const eventPath = getEventReceiptPath(envelope.eventId);
    const existingEvent = readJsonReadOnly(eventPath, null);
    if (existingEvent) {
      emitAckOnce(200);
      return {
        ok: true,
        accepted: false,
        deduplicated: true,
        acked: true,
        ackElapsedMs,
        eventId: envelope.eventId,
        previousStatus: existingEvent.status,
        replyUuid: existingEvent.replyUuid || null,
        replyDispatched: false,
      };
    }

    const acceptedAtIso = new Date(nowFn()).toISOString();
    const replyUuid = buildReplyUuid({
      tenantKey: envelope.tenantKey,
      appId: envelope.appId,
      chatId: envelope.chatId,
      eventId: envelope.eventId,
    });
    const confirmWindowMs = Math.max(
      1000,
      Math.round(Number(callOptions.confirmWindowMs ?? feishuCfg.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS))
    );
    const confirmDeadlineMs = receivedAtMs + confirmWindowMs;
    // 关键原子写（P1-8）：ACK 前即持久化完整事件恢复上下文与不可延长截止时间 confirmDeadlineMs
    const eventReceipt = {
      runtimeId, generation,
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      tenantKey: envelope.tenantKey,
      appId: envelope.appId,
      openId: envelope.openId,
      chatId: envelope.chatId,
      chatType: envelope.chatType,
      messageId: envelope.messageId,
      messageType: envelope.messageType || 'text',
      text: String(envelope.text || ''),
      action: envelope.action || null,
      receivedAtMs,
      confirmWindowMs,
      confirmDeadlineMs,
      status: 'accepted',
      receivedAt: new Date(receivedAtMs).toISOString(),
      ackedAt: acceptedAtIso,
      replyUuid,
      proposalId: null,
      remoteMessageId: null,
    };
    atomicWriteJsonSync(eventPath, eventReceipt);
    emitAckOnce(200);

    // 测试/故障注入点：精确模拟“已写 accepted 并 ACK，但尚未执行命令或写 pending 投递记录”间崩溃
    if (typeof callOptions.onAfterAckBeforeDeliveryRecord === 'function') {
      await callOptions.onAfterAckBeforeDeliveryRecord({
        eventId: envelope.eventId,
        replyUuid,
        eventPath,
        eventReceipt,
      });
    }

    return processAcceptedEvent(envelope, eventReceipt, eventPath, feishuCfg, {
      ...callOptions,
      generation,
      ackElapsedMs,
      confirmWindowMs,
    });
  }

  function recoveryAuth(target, generation, cfg = loadImStreamConfigReadOnly(options).feishu) {
    if (runtimeStopped || generation !== runtimeGeneration) return runtimeDenied();
    return cfg.enabled ? evaluateFourDimAuth(target, cfg, {skipVerificationToken:true})
      : {allowed:false, code:'IM_STREAM_DISABLED', failedDimension:'enabled', reason:'飞书连接已停用'};
  }

  function runtimeDenied() {
    return {allowed:false, code:'IM_RUNTIME_ACCESS_REVOKED', failedDimension:'runtime', reason:'飞书服务已停止或在线审批已失效'};
  }

  async function checkDeliveryAccess(target, generation) {
    if (assertRuntimeAuthorized) {
      try {
        if (!await assertRuntimeAuthorized()) return runtimeDenied();
      } catch {
        return runtimeDenied();
      }
    }
    return recoveryAuth(target, generation);
  }

  function assertAllowed(auth) {
    if (!auth.allowed) throw Object.assign(new Error(auth.reason), {recoveryAuth:auth, code:auth.code});
  }

  function deliveryGuards(target, generation) {
    return {
      assertAuthorized: async () => assertAllowed(await checkDeliveryAccess(target, generation)),
      assertRuntimeCurrent: () => assertAllowed(recoveryAuth(target, generation)),
    };
  }

  // These two errors originate before the adapter dispatches the message request.
  function stopGuardedSend(record, err, clock, recoveryMode) {
    const auth = err.recoveryAuth;
    if (!auth && err.code !== 'CONFIRM_WINDOW_EXCEEDED') throw err;
    const now = clock();
    const stoppedAt = new Date(now).toISOString();
    const terminal = auth ? {status:'blocked', blockCode:auth.code, revokedDuringRecovery:recoveryMode}
      : {status:'unknown_delivery_state', unknownReason:'confirm_window_exceeded_before_send',
          elapsedMs:Math.max(0, now - record.startedAtMs)};
    const stamp = {...terminal, stoppedAt, updatedAt:stoppedAt};
    atomicWriteJsonSync(getDeliveryPath(record.replyUuid), {...record, ...stamp});
    if (record.eventId) {
      const eventPath = getEventReceiptPath(record.eventId);
      const event = readJsonReadOnly(eventPath, null);
      if (event) atomicWriteJsonSync(eventPath, {...event, ...stamp});
    }
    const rejectionAction = recoveryMode ? 'im_stream_recovery_auth_rejected' : 'im_stream_delivery_auth_rejected';
    recordSecurityAudit({action:auth ? rejectionAction : 'im_stream_delivery_unknown_state',
      code:err.code, summary:err.message, envelope:record, meta:{eventId:record.eventId, replyUuid:record.replyUuid}});
    return {ok:false, accepted:true, acked:true, eventId:record.eventId, replyUuid:record.replyUuid,
      deliveryStatus:terminal.status, blocked:Boolean(auth), revokedDuringRecovery:Boolean(auth && recoveryMode),
      code:err.code, elapsedMs:terminal.elapsedMs, replyDispatched:false};
  }

  async function processAcceptedEvent(envelope, eventReceipt, eventPath, feishuCfg, callOptions = {}) {
    const ackElapsedMs = Number(callOptions.ackElapsedMs || 0);
    const activeNowMs = () => (
      typeof callOptions.nowFn === 'function'
        ? callOptions.nowFn()
        : (Number.isFinite(callOptions.currentNowMs) ? Number(callOptions.currentNowMs) : nowFn())
    );

    // 3. 专属能力白名单与 P0-6d 写库/批准硬拒绝
    const cmdAuth = parseAndAuthorizeCommand(envelope);
    if (!cmdAuth.allowed) {
      recordSecurityAudit({
        action: cmdAuth.code === 'IM_WRITE_APPROVE_FORBIDDEN'
          ? 'im_stream_write_approve_forbidden'
          : 'im_stream_command_rejected',
        code: cmdAuth.code,
        summary: cmdAuth.reason,
        envelope,
        meta: { command: cmdAuth.command },
      });
      atomicWriteJsonSync(eventPath, {
        ...eventReceipt,
        status: 'blocked',
        blockCode: cmdAuth.code,
        updatedAt: new Date(activeNowMs()).toISOString(),
      });
      return {
        ok: false,
        accepted: true,
        blocked: true,
        acked: true,
        ackElapsedMs,
        eventId: envelope.eventId,
        code: cmdAuth.code,
        error: cmdAuth.reason,
        replyDispatched: false,
      };
    }

    const replyUuid = eventReceipt.replyUuid || buildReplyUuid({
      tenantKey: envelope.tenantKey,
      appId: envelope.appId,
      chatId: envelope.chatId,
      eventId: envelope.eventId,
    });
    const recoveryMode = Boolean(callOptions.recoveryMode);
    const blockEventBeforeDelivery = (authErr) => {
      const auth = authErr?.recoveryAuth || authErr;
      const nowIso = new Date(activeNowMs()).toISOString();
      atomicWriteJsonSync(eventPath, {
        ...eventReceipt,
        replyUuid,
        command: cmdAuth.command,
        proposalId: null,
        status: 'blocked',
        blockCode: auth.code,
        revokedDuringRecovery: recoveryMode,
        stoppedAt: nowIso,
        updatedAt: nowIso,
      });
      recordSecurityAudit({
        action: recoveryMode ? 'im_stream_recovery_auth_rejected' : 'im_stream_delivery_auth_rejected',
        code: auth.code,
        summary: `命令 ${cmdAuth.command} 执行前授权复核未通过（${auth.failedDimension || 'runtime'}）：${auth.reason || authErr?.message || '飞书服务已停止或在线审批已失效'}`,
        envelope,
        meta: {
          eventId: envelope.eventId,
          replyUuid,
          command: cmdAuth.command,
          failedDimension: auth.failedDimension || 'runtime',
          phase: 'pre_command_execution',
        },
      });
      return {
        ok: false,
        accepted: true,
        blocked: true,
        revokedDuringRecovery: recoveryMode,
        acked: true,
        ackElapsedMs,
        eventId: envelope.eventId,
        command: cmdAuth.command,
        proposalId: null,
        replyUuid,
        deliveryStatus: 'blocked',
        code: auth.code,
        error: auth.reason || authErr?.message || '飞书服务已停止或在线审批已失效',
        replyDispatched: false,
      };
    };

    // 3.5 执行任何命令（尤其 /propose 等持久化副作用命令）前，必须先复核在线授权 + 运行代次 + 实时四维白名单
    const preExecAuth = await checkDeliveryAccess(envelope, callOptions.generation);
    if (!preExecAuth.allowed) {
      return blockEventBeforeDelivery(preExecAuth);
    }

    // 4. 执行只读或待审草稿命令（/propose 持久化边界前再次执行在线授权复核 + 零 await 间隔同步代次/白名单复核）
    let execRes;
    try {
      execRes = await executeAllowedCommand(cmdAuth, envelope, callOptions.generation);
    } catch (err) {
      if (err?.recoveryAuth) {
        return blockEventBeforeDelivery(err);
      }
      throw err;
    }

    if (typeof callOptions.onAfterCommandBeforeDeliveryRecord === 'function') {
      await callOptions.onAfterCommandBeforeDeliveryRecord({
        eventId: envelope.eventId,
        proposalId: execRes.proposalId || null,
        eventPath,
      });
    }

    // 5. 发前原子落盘 pending + 确定性 uuid5 -> 远端发送 -> 原子更新 sent 回执
    const deliveryPath = getDeliveryPath(replyUuid);
    const existingDelivery = readJsonReadOnly(deliveryPath, null);
    if (existingDelivery && (existingDelivery.status === 'sent' || existingDelivery.status === 'unknown_delivery_state')) {
      return {
        ok: true,
        accepted: true,
        deduplicated: true,
        acked: true,
        ackElapsedMs,
        eventId: envelope.eventId,
        replyUuid,
        deliveryStatus: existingDelivery.status,
        remoteMessageId: existingDelivery.remoteMessageId || null,
        proposalId: execRes.proposalId || null,
        replyDispatched: false,
      };
    }

    const startedAtMs = activeNowMs();
    const startedAtIso = new Date(startedAtMs).toISOString();
    const rawWindowMs = Math.max(
      1000,
      Math.round(
        Number(callOptions.confirmWindowMs ?? eventReceipt.confirmWindowMs ?? feishuCfg.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS)
      )
    );
    const eventDeadlineMs = Number(eventReceipt.confirmDeadlineMs);
    const hasEventDeadline = Number.isFinite(eventDeadlineMs) && eventDeadlineMs > 0;
    // P1-4 红线：执行命令耗时若已跨过落盘截止点，外发前必须立刻停发并转入 unknown_delivery_state
    if (hasEventDeadline && startedAtMs > eventDeadlineMs) {
      const originStartMs = Number(eventReceipt.receivedAtMs || Date.parse(eventReceipt.receivedAt || '') || startedAtMs);
      const elapsedMs = Math.max(0, startedAtMs - originStartMs);
      atomicWriteJsonSync(eventPath, {
        ...eventReceipt,
        replyUuid,
        command: cmdAuth.command,
        proposalId: execRes.proposalId || null,
        status: 'unknown_delivery_state',
        unknownReason: 'confirm_window_exceeded_before_send',
        elapsedMs,
        stoppedAt: startedAtIso,
        updatedAt: startedAtIso,
      });
      recordSecurityAudit({
        action: 'im_stream_accepted_event_unknown_state',
        code: 'CONFIRM_WINDOW_EXCEEDED',
        summary: `事件 ${envelope.eventId} 执行命令后已跨过确认截止点（elapsed=${elapsedMs}ms），发送前已停发并标 unknown_delivery_state`,
        envelope,
        meta: { eventId: envelope.eventId, replyUuid, elapsedMs, confirmDeadlineMs: eventDeadlineMs },
      });
      return {
        ok: true,
        accepted: true,
        blocked: false,
        deduplicated: false,
        acked: true,
        ackElapsedMs,
        eventId: envelope.eventId,
        command: cmdAuth.command,
        proposalId: execRes.proposalId || null,
        replyUuid,
        deliveryStatus: 'unknown_delivery_state',
        elapsedMs,
        replyDispatched: false,
      };
    }

    const candidateDeadlineMs = startedAtMs + rawWindowMs;
    const confirmDeadlineMs = hasEventDeadline
      ? Math.min(eventDeadlineMs, candidateDeadlineMs)
      : candidateDeadlineMs;
    const confirmWindowMs = Math.max(1000, confirmDeadlineMs - startedAtMs);
    const msgType = execRes.msgType || 'text';
    const contentObj = execRes.content || { text: execRes.replyText || '' };

    const pendingRecord = {
      runtimeId, generation:callOptions.generation,
      replyUuid,
      eventId: envelope.eventId,
      tenantKey: envelope.tenantKey,
      appId: envelope.appId,
      openId: envelope.openId,
      chatId: envelope.chatId,
      chatType: envelope.chatType,
      replyToMessageId: envelope.messageId,
      command: cmdAuth.command,
      proposalId: execRes.proposalId || null,
      status: 'pending',
      startedAtMs,
      startedAt: startedAtIso,
      confirmWindowMs,
      confirmDeadlineMs,
      attempts: 1,
      payload: {
        msgType,
        content: contentObj,
      },
      remoteMessageId: null,
      sentAt: null,
      updatedAt: startedAtIso,
    };

    // 关键原子写：外发之前必须先将 pending + replyUuid 落盘 fsync
    atomicWriteJsonSync(deliveryPath, pendingRecord);
    atomicWriteJsonSync(eventPath, {
      ...eventReceipt,
      status: 'pending_delivery',
      command: cmdAuth.command,
      proposalId: execRes.proposalId || null,
      replyUuid,
      updatedAt: startedAtIso,
    });

    const client = callOptions.feishuClient || resolveClient();
    const guards = deliveryGuards(envelope, callOptions.generation);
    let sendRes;
    try {
      await guards.assertAuthorized();
      guards.assertRuntimeCurrent();
      if (confirmDeadlineMs != null && !(activeNowMs() <= confirmDeadlineMs)) {
        throw Object.assign(new Error('飞书消息超过确认窗口'), { code: 'CONFIRM_WINDOW_EXCEEDED' });
      }
      sendRes = await client.sendReply({
        chatId: envelope.chatId,
        replyToMessageId: envelope.messageId,
        msgType,
        content: contentObj,
        uuid: replyUuid,
        replyInThread: feishuCfg.replyInThread,
      });
    } catch (err) {
      return stopGuardedSend(pendingRecord, err, activeNowMs, Boolean(callOptions.recoveryMode));
    }

    // 测试/故障注入点：精确模拟“远端已受理发送，但本地尚未写 sent 回执”之间进程强中断
    if (typeof callOptions.onAfterRemoteSendBeforeReceipt === 'function') {
      await callOptions.onAfterRemoteSendBeforeReceipt({
        replyUuid,
        sendResult: sendRes,
        pendingRecord,
        deliveryPath,
      });
    }

    const remoteMessageId = String(sendRes?.remoteMessageId || '').trim();
    if (!remoteMessageId) {
      throw bridgeError(502, 'MISSING_REMOTE_MESSAGE_ID', '飞书发送接口未返回可验证的 remoteMessageId');
    }

    const sentAtIso = new Date(activeNowMs()).toISOString();
    const sentRecord = {
      ...pendingRecord,
      status: 'sent',
      remoteMessageId,
      ...(callOptions.recoveryMode ? { recoveredVia: 'accepted_event_replay', recoveredAt: sentAtIso } : {}),
      sentAt: sentAtIso,
      updatedAt: sentAtIso,
    };
    atomicWriteJsonSync(deliveryPath, sentRecord);
    atomicWriteJsonSync(eventPath, {
      ...eventReceipt,
      status: 'completed',
      command: cmdAuth.command,
      proposalId: execRes.proposalId || null,
      replyUuid,
      remoteMessageId,
      sentAt: sentAtIso,
      updatedAt: sentAtIso,
    });
    maybePruneRecordsOnTerminalWrite(activeNowMs());

    return {
      ok: true,
      accepted: true,
      blocked: false,
      deduplicated: false,
      acked: true,
      ackElapsedMs,
      eventId: envelope.eventId,
      command: cmdAuth.command,
      proposalId: execRes.proposalId || null,
      replyUuid,
      deliveryStatus: 'sent',
      remoteMessageId,
      replyDispatched: true,
    };
  }

  /**
   * 崩溃恢复逻辑：同时覆盖两个崩溃窗口：
   * (1) P1-8：已落盘 `events/<hash>.json`（`status === 'accepted'` 且已回 ACK）但尚未写投递记录即退出 ->
   *     窗口内以完整持久化上下文重放 `processAcceptedEvent`（草稿幂等、远端同 UUID 零重复）收敛 `sent`；超窗立即停发标 `unknown_delivery_state`；
   * (2) 已有 `deliveries/<uuid>.json`（`status === 'pending'`）：
   *     - 超过 `confirmWindowMs`：立即停发（0 次远端发送）并原子标记 `status: 'unknown_delivery_state'`；
   *     - 在 `confirmWindowMs` 内：优先远端按 `replyUuid` 查证；否则复用同一 `replyUuid` 幂等重发，原子收敛 `sent`。
   */
  async function recoverPendingDeliveries(recoverOpts = {}) {
    const recoveryGeneration = runtimeGeneration;
    restoreGuard('im-stream.recover');
    const deliveries = listDeliveriesReadOnly(options);
    const events = listEventsReadOnly(options);
    const deliveryByUuid = new Map();
    for (const d of deliveries) {
      if (d && d.replyUuid) deliveryByUuid.set(d.replyUuid, d);
    }
    const acceptedOrphans = events.filter((ev) => {
      if (!ev || !ev.eventId) return false;
      if (ev.status !== 'accepted' && ev.status !== 'pending_delivery') return false;
      const existingDel = ev.replyUuid ? deliveryByUuid.get(ev.replyUuid) : null;
      return !existingDel;
    });
    const pendingList = deliveries.filter((d) => d && d.status === 'pending');
    // P1-4 红线：恢复期间必须按实时时钟动态复核截止点，绝不将批首时间冻结复用至后续排队/查证后的发送
    const clockOffset = Number.isFinite(recoverOpts.nowMs) ? recoverOpts.nowMs - nowFn() : 0;
    const readClockMs = typeof recoverOpts.nowFn === 'function' ? recoverOpts.nowFn : () => nowFn() + clockOffset;
    const client = recoverOpts.feishuClient || resolveClient();

    const summary = {
      ok: true,
      scanned: acceptedOrphans.length + pendingList.length,
      scannedAcceptedEvents: acceptedOrphans.length,
      scannedPendingDeliveries: pendingList.length,
      recoveredSent: 0,
      recoveredAcceptedEvents: 0,
      recoveredBlocked: 0,
      blockedByAuth: 0,
      recoveredViaProbe: 0,
      recoveredViaUuidResend: 0,
      markedUnknown: 0,
      failed: 0,
      results: [],
    };

    const resolveEffectiveDeadline = (rec, startMs, cfg) => {
      const persistedWindowMs = Math.max(
        1000,
        Math.round(Number(rec.confirmWindowMs ?? cfg.confirmWindowMs ?? DEFAULT_CONFIRM_WINDOW_MS))
      );
      const explicitDeadline = Number(rec.confirmDeadlineMs);
      const persistedDeadlineMs = Number.isFinite(explicitDeadline) && explicitDeadline > 0
        ? explicitDeadline
        : startMs + persistedWindowMs;
      // P1-8 红线：首次投递落盘的截止时间为不可延长的严格上界；外部 confirmWindowMs 仅允许收紧、绝不可延长
      const rawCallerWin = Number(recoverOpts.confirmWindowMs);
      const callerDeadlineMs = Number.isFinite(rawCallerWin) && rawCallerWin > 0
        ? startMs + Math.max(1000, Math.round(rawCallerWin))
        : Number.POSITIVE_INFINITY;
      const effectiveDeadlineMs = Math.min(persistedDeadlineMs, callerDeadlineMs);
      return {
        persistedDeadlineMs,
        effectiveDeadlineMs,
        effectiveWindowMs: Math.max(1000, effectiveDeadlineMs - startMs),
      };
    };

    const markPendingDeliveryUnknown = (record, deliveryPath, rawStartedAtMs, hasValidStart, effectiveWindowMs, checkNowMs, reason) => {
      const elapsedMs = hasValidStart ? Math.max(0, checkNowMs - rawStartedAtMs) : Number.POSITIVE_INFINITY;
      const stopIso = new Date(checkNowMs).toISOString();
      const unknownRecord = {
        ...record,
        status: 'unknown_delivery_state',
        unknownReason: reason || (hasValidStart ? 'confirm_window_exceeded' : 'invalid_started_at'),
        elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
        stoppedAt: stopIso,
        updatedAt: stopIso,
      };
      atomicWriteJsonSync(deliveryPath, unknownRecord);
      const evPath = record.eventId ? getEventReceiptPath(record.eventId) : null;
      if (evPath && fs.existsSync(evPath)) {
        const evObj = readJsonReadOnly(evPath, null);
        if (evObj) {
          atomicWriteJsonSync(evPath, {
            ...evObj,
            status: 'unknown_delivery_state',
            updatedAt: stopIso,
          });
        }
      }
      recordSecurityAudit({
        action: 'im_stream_delivery_unknown_state',
        code: 'CONFIRM_WINDOW_EXCEEDED',
        summary: `回复 ${record.replyUuid} 超过可确认窗口（${elapsedMs}ms > ${effectiveWindowMs}ms，reason=${unknownRecord.unknownReason}），已停发并标 unknown_delivery_state`,
        meta: {
          replyUuid: record.replyUuid,
          eventId: record.eventId,
          elapsedMs,
          confirmWindowMs: effectiveWindowMs,
          reason: unknownRecord.unknownReason,
        },
      });
      summary.markedUnknown += 1;
      summary.results.push({
        replyUuid: record.replyUuid,
        eventId: record.eventId,
        status: 'unknown_delivery_state',
        action: 'halted_confirm_window_exceeded',
        unknownReason: unknownRecord.unknownReason,
        elapsedMs,
      });
    };

    const handledUuids = new Set();

    // 阶段 1（P1-7 / P1-8 / P1-4）：恢复已 ACK (`accepted`) 但尚未写入 `deliveries/<uuid>.json` 的事件
    for (const ev of acceptedOrphans) {
      const generation = ev.runtimeId === runtimeId ? ev.generation : recoveryGeneration;
      const eventPath = getEventReceiptPath(ev.eventId);
      const replyUuid = ev.replyUuid || buildReplyUuid({
        tenantKey: ev.tenantKey,
        appId: ev.appId,
        chatId: ev.chatId,
        eventId: ev.eventId,
      });
      handledUuids.add(replyUuid);
      const itemNowMs = readClockMs();
      const rawStartMs = Number(ev.receivedAtMs || Date.parse(ev.receivedAt || '') || 0);
      const hasValidStart = Number.isFinite(rawStartMs) && rawStartMs > 0;
      const elapsedMs = hasValidStart ? Math.max(0, itemNowMs - rawStartMs) : Number.POSITIVE_INFINITY;
      const cfg = loadImStreamConfigReadOnly(options).feishu;
      const { effectiveDeadlineMs, effectiveWindowMs } = hasValidStart
        ? resolveEffectiveDeadline(ev, rawStartMs, cfg)
        : { effectiveDeadlineMs: 0, effectiveWindowMs: DEFAULT_CONFIRM_WINDOW_MS };
      const nowIso = new Date(itemNowMs).toISOString();

      const envelope = {
        schema: '2.0',
        eventId: ev.eventId,
        eventType: ev.eventType || 'im.message.receive_v1',
        tenantKey: ev.tenantKey || '',
        appId: ev.appId || '',
        openId: ev.openId || '',
        chatId: ev.chatId || '',
        chatType: ev.chatType || '',
        messageId: ev.messageId || '',
        messageType: ev.messageType || 'text',
        text: String(ev.text || ''),
        action: ev.action || null,
        receivedAtMs: rawStartMs,
      };

      // P1-7 红线：重放前必须按当前最新四维白名单重验授权（宕机期间撤权/关群立即阻断）
      const reAuth = await checkDeliveryAccess(envelope, generation);
      if (!reAuth.allowed) {
        atomicWriteJsonSync(eventPath, {
          ...ev,
          replyUuid,
          status: 'blocked',
          blockCode: reAuth.code,
          revokedDuringRecovery: true,
          stoppedAt: nowIso,
          updatedAt: nowIso,
        });
        recordSecurityAudit({
          action: 'im_stream_recovery_auth_rejected',
          code: reAuth.code,
          summary: `恢复重放事件 ${ev.eventId} 未通过当前四维白名单复核（${reAuth.failedDimension}），已阻断执行与推送`,
          envelope,
          meta: { eventId: ev.eventId, replyUuid, failedDimension: reAuth.failedDimension },
        });
        summary.blockedByAuth += 1;
        summary.recoveredBlocked += 1;
        summary.results.push({
          replyUuid,
          eventId: ev.eventId,
          status: 'blocked',
          code: reAuth.code,
          failedDimension: reAuth.failedDimension,
          action: 'halted_auth_revoked',
        });
        continue;
      }

      if (!hasValidStart || itemNowMs > effectiveDeadlineMs) {
        atomicWriteJsonSync(eventPath, {
          ...ev,
          replyUuid,
          status: 'unknown_delivery_state',
          unknownReason: hasValidStart ? 'confirm_window_exceeded_before_delivery' : 'invalid_received_at',
          elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
          stoppedAt: nowIso,
          updatedAt: nowIso,
        });
        recordSecurityAudit({
          action: 'im_stream_accepted_event_unknown_state',
          code: 'CONFIRM_WINDOW_EXCEEDED',
          summary: `已确认事件 ${ev.eventId} 在投递落盘前中断且超确认窗（${elapsedMs}ms > ${effectiveWindowMs}ms），已停发标 unknown_delivery_state`,
          meta: { eventId: ev.eventId, replyUuid, elapsedMs, confirmWindowMs: effectiveWindowMs },
        });
        summary.markedUnknown += 1;
        summary.results.push({
          replyUuid,
          eventId: ev.eventId,
          status: 'unknown_delivery_state',
          action: 'halted_accepted_confirm_window_exceeded',
          elapsedMs,
        });
        continue;
      }

      try {
        const res = await processAcceptedEvent(envelope, { ...ev, replyUuid, confirmDeadlineMs: effectiveDeadlineMs }, eventPath, cfg, {
          feishuClient: client,
          confirmWindowMs: effectiveWindowMs,
          recoveryMode: true,
          generation,
          nowFn: readClockMs,
        });
        if (res.blocked) {
          if (res.revokedDuringRecovery) summary.blockedByAuth += 1;
          summary.recoveredBlocked += 1;
          summary.results.push({
            replyUuid,
            eventId: ev.eventId,
            status: 'blocked',
            code: res.code,
            recoveredVia: 'accepted_event_replay',
          });
        } else if (res.deliveryStatus === 'unknown_delivery_state') {
          summary.markedUnknown += 1;
          summary.results.push({
            replyUuid,
            eventId: ev.eventId,
            status: 'unknown_delivery_state',
            action: 'halted_accepted_confirm_window_exceeded_before_send',
            elapsedMs: res.elapsedMs,
          });
        } else if (res.deliveryStatus === 'sent') {
          recordSecurityAudit({
            action: 'im_stream_accepted_event_recovered',
            code: 'OK',
            summary: `已确认事件 ${ev.eventId} 在投递落盘前中断，已重放并收敛 sent（${res.remoteMessageId}）`,
            meta: { eventId: ev.eventId, replyUuid, remoteMessageId: res.remoteMessageId, proposalId: res.proposalId || null },
          });
          summary.recoveredSent += 1;
          summary.recoveredAcceptedEvents += 1;
          summary.results.push({
            replyUuid,
            eventId: ev.eventId,
            status: 'sent',
            remoteMessageId: res.remoteMessageId,
            proposalId: res.proposalId || null,
            recoveredVia: 'accepted_event_replay',
          });
        }
      } catch (err) {
        summary.failed += 1;
        summary.results.push({
          replyUuid,
          eventId: ev.eventId,
          status: 'accepted',
          error: err?.message || '恢复已确认事件失败',
        });
      }
    }

    // 阶段 2：恢复已有 `deliveries/<uuid>.json` 且 `status === 'pending'` 的投递记录
    for (const record of pendingList) {
      const generation = record.runtimeId === runtimeId ? record.generation : recoveryGeneration;
      if (handledUuids.has(record.replyUuid)) continue;
      const deliveryPath = getDeliveryPath(record.replyUuid);
      const itemNowMs = readClockMs();
      const rawStartedAtMs = Number(record.startedAtMs);
      const hasValidStart = Number.isFinite(rawStartedAtMs) && rawStartedAtMs > 0;
      const cfg = loadImStreamConfigReadOnly(options).feishu;
      const { effectiveDeadlineMs, effectiveWindowMs } = hasValidStart
        ? resolveEffectiveDeadline(record, rawStartedAtMs, cfg)
        : { effectiveDeadlineMs: 0, effectiveWindowMs: DEFAULT_CONFIRM_WINDOW_MS };
      const nowIso = new Date(itemNowMs).toISOString();

      // P1-7 红线：重发前必须按当前最新四维白名单复核收件人授权（兼容旧记录从 eventReceipt 回填 openId/chatType）
      const evPathForAuth = record.eventId ? getEventReceiptPath(record.eventId) : null;
      const evObjForAuth = evPathForAuth ? readJsonReadOnly(evPathForAuth, null) : null;
      const authTarget = {
        eventId: record.eventId || null,
        tenantKey: record.tenantKey || evObjForAuth?.tenantKey || '',
        appId: record.appId || evObjForAuth?.appId || '',
        openId: record.openId || evObjForAuth?.openId || '',
        chatType: record.chatType || evObjForAuth?.chatType || '',
      };
      const deliveryAuth = await checkDeliveryAccess(authTarget, generation);
      if (!deliveryAuth.allowed) {
        atomicWriteJsonSync(deliveryPath, {
          ...record,
          status: 'blocked',
          blockCode: deliveryAuth.code,
          revokedDuringRecovery: true,
          stoppedAt: nowIso,
          updatedAt: nowIso,
        });
        if (evPathForAuth && evObjForAuth) {
          atomicWriteJsonSync(evPathForAuth, {
            ...evObjForAuth,
            status: 'blocked',
            blockCode: deliveryAuth.code,
            revokedDuringRecovery: true,
            updatedAt: nowIso,
          });
        }
        recordSecurityAudit({
          action: 'im_stream_recovery_auth_rejected',
          code: deliveryAuth.code,
          summary: `待发回复 ${record.replyUuid} 未通过当前四维白名单复核（${deliveryAuth.failedDimension}），已永久停发`,
          envelope: authTarget,
          meta: { replyUuid: record.replyUuid, eventId: record.eventId, failedDimension: deliveryAuth.failedDimension },
        });
        summary.blockedByAuth += 1;
        summary.recoveredBlocked += 1;
        summary.results.push({
          replyUuid: record.replyUuid,
          eventId: record.eventId,
          status: 'blocked',
          code: deliveryAuth.code,
          failedDimension: deliveryAuth.failedDimension,
          action: 'halted_auth_revoked',
        });
        continue;
      }

      // P1-8 / P1-4 红线：超过首次落盘确认截止时间（或起始时间戳损坏）立即停发并标 unknown_delivery_state
      if (!hasValidStart || itemNowMs > effectiveDeadlineMs) {
        markPendingDeliveryUnknown(
          record,
          deliveryPath,
          rawStartedAtMs,
          hasValidStart,
          effectiveWindowMs,
          itemNowMs,
          hasValidStart ? 'confirm_window_exceeded' : 'invalid_started_at'
        );
        continue;
      }

      // 在可确认窗口内：优先远端按 uuid 查证
      try {
        if (typeof client.queryDeliveryByUuid === 'function') {
          const probe = await client.queryDeliveryByUuid({
            chatId: record.chatId,
            replyUuid: record.replyUuid,
            startedAtMs: rawStartedAtMs,
          });
          if (probe && probe.found === true && probe.remoteMessageId) {
            const probeDoneIso = new Date(readClockMs()).toISOString();
            const converged = {
              ...record,
              status: 'sent',
              remoteMessageId: String(probe.remoteMessageId),
              recoveredVia: 'remote_probe',
              sentAt: probe.sentAt || probeDoneIso,
              recoveredAt: probeDoneIso,
              updatedAt: probeDoneIso,
            };
            atomicWriteJsonSync(deliveryPath, converged);
            const evPath = record.eventId ? getEventReceiptPath(record.eventId) : null;
            if (evPath && fs.existsSync(evPath)) {
              const evObj = readJsonReadOnly(evPath, null);
              if (evObj) {
                atomicWriteJsonSync(evPath, {
                  ...evObj,
                  status: 'completed',
                  remoteMessageId: converged.remoteMessageId,
                  updatedAt: probeDoneIso,
                });
              }
            }
            recordSecurityAudit({
              action: 'im_stream_delivery_recovered_probe',
              code: 'OK',
              summary: `回复 ${record.replyUuid} 经远端查证确认已投递（${converged.remoteMessageId}），零重发收敛 sent`,
              meta: {
                replyUuid: record.replyUuid,
                remoteMessageId: converged.remoteMessageId,
                recoveredVia: 'remote_probe',
              },
            });
            summary.recoveredSent += 1;
            summary.recoveredViaProbe += 1;
            summary.results.push({
              replyUuid: record.replyUuid,
              eventId: record.eventId,
              status: 'sent',
              remoteMessageId: converged.remoteMessageId,
              recoveredVia: 'remote_probe',
            });
            continue;
          }
        }

        // P1-4 红线：实际外发重传前必须重新读实时时钟；若查证/排队耗时已跨过 confirmDeadlineMs 且远端结果未知，立即停发
        const preSendNowMs = readClockMs();
        if (preSendNowMs > effectiveDeadlineMs) {
          markPendingDeliveryUnknown(
            record,
            deliveryPath,
            rawStartedAtMs,
            hasValidStart,
            effectiveWindowMs,
            preSendNowMs,
            'confirm_window_exceeded_before_resend'
          );
          continue;
        }

        // 未支持查证或未查到终态且仍在确认窗内 -> 使用同一确定性 replyUuid 幂等重发
        const guards = deliveryGuards(authTarget, generation);
        await guards.assertAuthorized();
        guards.assertRuntimeCurrent();
        if (effectiveDeadlineMs != null && !(readClockMs() <= effectiveDeadlineMs)) {
          markPendingDeliveryUnknown(
            record,
            deliveryPath,
            rawStartedAtMs,
            hasValidStart,
            effectiveWindowMs,
            readClockMs(),
            'confirm_window_exceeded_before_resend'
          );
          continue;
        }
        const resendRes = await client.sendReply({
          chatId: record.chatId,
          replyToMessageId: record.replyToMessageId,
          msgType: record.payload?.msgType || 'text',
          content: record.payload?.content || { text: '' },
          uuid: record.replyUuid,
          replyInThread: cfg.replyInThread,
        });
        const remoteMessageId = String(resendRes?.remoteMessageId || '').trim();
        if (!remoteMessageId) {
          throw new Error('幂等重发未返回可验证的 remoteMessageId');
        }
        const resendDoneIso = new Date(readClockMs()).toISOString();
        const converged = {
          ...record,
          status: 'sent',
          remoteMessageId,
          attempts: (Number(record.attempts) || 1) + 1,
          recoveredVia: 'idempotent_uuid_resend',
          sentAt: resendDoneIso,
          recoveredAt: resendDoneIso,
          updatedAt: resendDoneIso,
        };
        atomicWriteJsonSync(deliveryPath, converged);
        const evPath = record.eventId ? getEventReceiptPath(record.eventId) : null;
        if (evPath && fs.existsSync(evPath)) {
          const evObj = readJsonReadOnly(evPath, null);
          if (evObj) {
            atomicWriteJsonSync(evPath, {
              ...evObj,
              status: 'completed',
              remoteMessageId,
              updatedAt: resendDoneIso,
            });
          }
        }
        recordSecurityAudit({
          action: 'im_stream_delivery_recovered_uuid_resend',
          code: 'OK',
          summary: `回复 ${record.replyUuid} 在确认窗内经同 UUID 幂等收敛 sent（${remoteMessageId}）`,
          meta: {
            replyUuid: record.replyUuid,
            remoteMessageId,
            recoveredVia: 'idempotent_uuid_resend',
          },
        });
        summary.recoveredSent += 1;
        summary.recoveredViaUuidResend += 1;
        summary.results.push({
          replyUuid: record.replyUuid,
          eventId: record.eventId,
          status: 'sent',
          remoteMessageId,
          recoveredVia: 'idempotent_uuid_resend',
        });
      } catch (err) {
        if (err.recoveryAuth || err.code === 'CONFIRM_WINDOW_EXCEEDED') {
          const stopped = stopGuardedSend(record, err, readClockMs, true);
          if (stopped.blocked) {
            summary.blockedByAuth += 1;
            summary.recoveredBlocked += 1;
          } else {
            summary.markedUnknown += 1;
          }
          summary.results.push({...stopped, status:stopped.deliveryStatus});
          continue;
        }
        summary.failed += 1;
        summary.results.push({
          replyUuid: record.replyUuid,
          eventId: record.eventId,
          status: 'pending',
          error: err?.message || '恢复投递失败',
        });
      }
    }

    if (summary.recoveredSent > 0 || summary.markedUnknown > 0 || summary.recoveredBlocked > 0) {
      try {
        pruneImStreamRecords({ ...options, nowMs: readClockMs() });
      } catch {
        // non-fatal rolling prune
      }
    }

    return summary;
  }

  function computeCredentialFingerprint(cfg) {
    return sha256Hex(`${cfg.tenantKey}|${cfg.appId}|${cfg.appSecret}|${cfg.apiBaseUrl}`);
  }

  async function startStream(startOpts = {}) {
    if (streamClient) {
      const curState = streamClient.getStatus().state;
      if (curState === 'connected' || curState === 'connecting') {
        if (!startOpts.forceRestart) {
          return streamClient.getStatus();
        }
      }
      try {
        streamClient.stop();
      } catch {
        // ignore previous stop error
      }
    }
    const loaded = loadImStreamConfigReadOnly(options);
    const client = startOpts.feishuClient || resolveClient();
    const nextTransportFactory = startOpts.transportFactory || injectedTransportFactory || undefined;
    streamClient = new FeishuStreamClient({
      apiClient: client,
      transportFactory: nextTransportFactory,
      ackDeadlineMs: loaded.feishu.ackTimeoutMs,
      reconnectBaseDelayMs: startOpts.reconnectBaseDelayMs ?? options.reconnectBaseDelayMs,
      reconnectMaxDelayMs: startOpts.reconnectMaxDelayMs ?? options.reconnectMaxDelayMs,
      stableConnectResetMs: startOpts.stableConnectResetMs ?? options.stableConnectResetMs,
      nowFn,
      autoReconnect: startOpts.autoReconnect === true,
      onEvent: (envelope, ackCtx) => handleInboundEvent(envelope, {
        ack: ackCtx.ack,
        feishuClient: client,
      }),
    });
    const status = await streamClient.start(startOpts.wsUrl || '');
    activeCredentialFingerprint = computeCredentialFingerprint(loaded.feishu);
    return status;
  }

  function stopStream() {
    activeCredentialFingerprint = '';
    if (!streamClient) return { state: 'stopped', connectedAt: null, lastError: null };
    return streamClient.stop();
  }

  async function syncStreamLifecycle(syncOpts = {}) {
    const generation = runtimeGeneration;
    const loaded = loadImStreamConfigReadOnly(options);
    const cfg = loaded.feishu;
    if (!cfg.enabled) {
      const st = stopStream();
      return { ok: true, action: 'stopped', stream: st };
    }
    const hasCustomTransport = Boolean(
      syncOpts.wsUrl || syncOpts.transportFactory || injectedTransportFactory || syncOpts.feishuClient || injectedClient
    );
    if (!cfg.tenantKey || !cfg.appId || cfg.allowedOpenIds.length === 0 || (!cfg.appSecret && !hasCustomTransport)) {
      const st = stopStream();
      return {
        ok: false,
        action: 'not_ready',
        reason: '配置缺少 tenantKey、appId、appSecret 或 allowedOpenIds，暂未启动长连接',
        stream: st,
      };
    }

    const nextFp = computeCredentialFingerprint(cfg);
    const curState = streamClient ? streamClient.getStatus().state : 'stopped';
    const isRunning = curState === 'connected' || curState === 'connecting';
    const credentialsChanged = Boolean(activeCredentialFingerprint && activeCredentialFingerprint !== nextFp);
    if (isRunning && !credentialsChanged && !syncOpts.forceRestart) {
      return { ok: true, action: 'already_running', stream: streamClient.getStatus() };
    }

    if (syncOpts.recoverOnStart !== false) {
      try {
        await recoverPendingDeliveries({ feishuClient: syncOpts.feishuClient || injectedClient || undefined });
      } catch {
        // non-fatal during lifecycle sync
      }
    }

    if (runtimeStopped || generation !== runtimeGeneration) return {ok:false, action:'stopped', reason:runtimeDenied().reason};
    try {
      const st = await startStream({
        ...syncOpts,
        autoReconnect: syncOpts.autoReconnect !== false,
        forceRestart: credentialsChanged || Boolean(syncOpts.forceRestart),
      });
      return {
        ok: true,
        action: isRunning ? 'restarted' : 'started',
        stream: st,
      };
    } catch (err) {
      return {
        ok: false,
        action: 'start_failed',
        error: err?.message || '启动飞书 Stream 长连接失败',
        stream: streamClient
          ? streamClient.getStatus()
          : { state: 'stopped', connectedAt: null, lastError: err?.message || '启动失败' },
      };
    }
  }

  function configureRuntimeDeps(deps = {}) {
    if (typeof deps.assertRuntimeAuthorized === 'function') assertRuntimeAuthorized = deps.assertRuntimeAuthorized;
    if (deps.feishuClient) injectedClient = deps.feishuClient;
    if (typeof deps.transportFactory === 'function') injectedTransportFactory = deps.transportFactory;
    if (deps.commandHandlers && typeof deps.commandHandlers === 'object') {
      Object.assign(commandHandlers, deps.commandHandlers);
    }
    if (deps.services && typeof deps.services === 'object') {
      Object.assign(wbServices, resolveDefaultWorkbenchServices(deps.services));
    }
  }

  function getStatus() {
    return {
      ...getImStreamStatus(options),
      stream: streamClient ? streamClient.getStatus() : { state: 'stopped', connectedAt: null, lastError: null },
    };
  }

  return {
    namespace: IM_STREAM_NAMESPACE,
    securityBoundary: SECURITY_BOUNDARY_ISOLATION,
    stateDir: paths.stateDir,
    getConfig: () => getSafeImStreamConfig(options),
    saveConfig: (patch) => saveImStreamConfig(patch, { ...options, nowFn, assertRestoreRecoveryClean: restoreGuard }),
    getStatus,
    listProposals: () => listPendingProposalsReadOnly(options),
    listDeliveries: () => listDeliveriesReadOnly(options),
    listEvents: () => listEventsReadOnly(options),
    pruneRecords: (pruneOpts = {}) => pruneImStreamRecords({ ...options, nowFn, ...pruneOpts }),
    listSecurityAudits: () => listSecurityAuditReadOnly(options),
    handleInboundEvent,
    recoverPendingDeliveries,
    startStream,
    stopStream,
    revokeImStreamRuntime,
    resumeImStreamRuntime: () => { runtimeStopped = false; },
    syncStreamLifecycle,
    configureRuntimeDeps,
    getStreamClient: () => streamClient,
    setFeishuClient: (client) => {
      injectedClient = client;
    },
  };
}

// ---------------------------------------------------------------------------
// Process-Level Singleton Bridge Registry (Keyed by stateDir)
// ---------------------------------------------------------------------------

const sharedBridgeRegistry = new Map();
let sharedRuntimeAuthorized = () => true;

function setImStreamRuntimeAuthorization(check) {
  sharedRuntimeAuthorized = check;
}

function getSharedImStreamBridge(options = {}) {
  const paths = resolvePaths(options);
  const key = paths.stateDir;
  let bridge = sharedBridgeRegistry.get(key);
  if (!bridge) {
    bridge = createImStreamBridge({ assertRuntimeAuthorized: () => sharedRuntimeAuthorized(), ...options, stateDir: options.stateDir || null });
    sharedBridgeRegistry.set(key, bridge);
  } else {
    bridge.configureRuntimeDeps(options);
  }
  return bridge;
}

function resetSharedImStreamBridge(stateDir = null) {
  if (stateDir) {
    const key = path.resolve(String(stateDir));
    SUMMARY_INDEX_CACHE.delete(getSummaryIndexKey(path.join(key, IM_STREAM_SUBDIR)));
    const existing = sharedBridgeRegistry.get(key);
    if (existing) {
      try { existing.revokeImStreamRuntime(); } catch { /* ignore */ }
      sharedBridgeRegistry.delete(key);
    }
    return;
  }
  SUMMARY_INDEX_CACHE.clear();
  for (const bridge of sharedBridgeRegistry.values()) {
    try { bridge.revokeImStreamRuntime(); } catch { /* ignore */ }
  }
  sharedBridgeRegistry.clear();
}

async function startImStreamServiceIfEnabled(options = {}) {
  const bridge = getSharedImStreamBridge(options);
  bridge.resumeImStreamRuntime();
  const loaded = loadImStreamConfigReadOnly(options);
  if (!loaded.feishu.enabled) {
    return { ok: true, started: false, action: 'disabled' };
  }
  const lifecycle = await bridge.syncStreamLifecycle({
    autoReconnect: options.autoReconnect !== false,
    wsUrl: options.wsUrl || '',
    transportFactory: options.transportFactory,
    feishuClient: options.feishuClient,
    recoverOnStart: options.recoverOnStart !== false,
  });
  return {
    ok: lifecycle.ok,
    started: lifecycle.action === 'started' || lifecycle.action === 'restarted' || lifecycle.action === 'already_running',
    action: lifecycle.action,
    stream: lifecycle.stream,
    ...(lifecycle.error ? { error: lifecycle.error } : {}),
    ...(lifecycle.reason ? { reason: lifecycle.reason } : {}),
  };
}

function stopImStreamService(options = {}) {
  if (options && options.stateDir) {
    const key = path.resolve(String(options.stateDir));
    const bridge = sharedBridgeRegistry.get(key);
    return bridge ? bridge.revokeImStreamRuntime() : { state: 'stopped' };
  }
  const results = [];
  for (const bridge of sharedBridgeRegistry.values()) {
    try {
      results.push(bridge.revokeImStreamRuntime());
    } catch {
      // ignore
    }
  }
  return { stoppedCount: results.length };
}

module.exports = {
  IM_STREAM_NAMESPACE,
  IM_STREAM_CONFIG_FILENAME,
  DEFAULT_ALLOWED_CHAT_TYPES,
  DEFAULT_CONFIRM_WINDOW_MS,
  MAX_EVENTS_STORED,
  MAX_DELIVERIES_STORED,
  MAX_RECORD_AGE_MS,
  SECURITY_BOUNDARY_ISOLATION,
  ALLOWED_IM_COMMANDS,
  FORBIDDEN_WRITE_APPROVE_COMMANDS,
  FORBIDDEN_ACTION_NAMES,
  bridgeError,
  maskSecret,
  atomicWriteJsonSync,
  loadImStreamConfigReadOnly,
  getSafeImStreamConfig,
  saveImStreamConfig,
  evaluateFourDimAuth,
  parseAndAuthorizeCommand,
  listPendingProposalsReadOnly,
  listDeliveriesReadOnly,
  listEventsReadOnly,
  listSecurityAuditReadOnly,
  pruneImStreamRecords,
  getImStreamSummaryCacheStats,
  getImStreamStatus,
  createImStreamBridge,
  getSharedImStreamBridge,
  resetSharedImStreamBridge,
  startImStreamServiceIfEnabled,
  setImStreamRuntimeAuthorization,
  stopImStreamService,
};
