'use strict';

/**
 * 分级 Open API / Stdio MCP 统一鉴权、工作区隔离、回测配额与待审草稿边界
 *
 * 核心约束：
 * - 严格五级 Scope：read:kb / read:market / read:research / run:backtest / propose:draft（默认关）；
 * - 跨进程审批与实时撤销委托 server/online-approval.cjs 原子存储，逐次调用强复核、零正向缓存；
 * - 权益校验统一走 server/entitlement-guard.cjs（Fail-Closed），run:backtest 额外校验 quant_backtest；
 * - 所有只读路径严格零建目录、零建文件；所有写路径强制检查 assertRestoreRecoveryClean；
 * - 回测归档严格按 workspaceId 归属隔离（禁止跨工作区枚举/按 ID 读取，未归属旧共享归档默认 Fail-Closed）；
 * - propose:draft 仅提交待审草稿收件箱，绝不修改正式三库 Markdown 或卡片库。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { getActiveProjectRootReadOnly, resolveStateSubDirNoCreate } = require('./app-paths.cjs');
const { getWorkspaceHashReadOnly } = require('./evidence-snapshot-store.cjs');
const { assertRestoreRecoveryClean } = require('./backup-zip-service.cjs');
const { evaluateFeatureEntitlement } = require('./entitlement-guard.cjs');
const { getLicenseStatus } = require('./license-service.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const {
  onlineEdition,
  APPROVAL_STATES,
  resolveApprovalStateDir,
  resolveApprovalStorePath,
  getApprovalStoreMutationSeq,
  issueApprovalGrant,
  listApprovalGrants,
  revokeApprovalGrant,
  verifyApprovalGrant,
  extractBearerTokenFromReq: extractBearerTokenFromReqBase,
} = require('./online-approval.cjs');

function readSingleTokenHeader(raw) {
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  return String(raw || '').trim();
}

function extractBearerTokenFromReq(req) {
  const apiToken = readSingleTokenHeader(req?.headers?.['x-srw-api-token']);
  const openApiToken = readSingleTokenHeader(req?.headers?.['x-srw-open-api-token']);
  if (apiToken && openApiToken && apiToken !== openApiToken) {
    throw openApiError(
      400,
      'CONFLICTING_API_TOKEN_HEADERS',
      '请求同时提供了不一致的 X-SRW-Api-Token 与 X-SRW-Open-Api-Token 请求头'
    );
  }
  const base = extractBearerTokenFromReqBase(req);
  if (base) return base;
  return openApiToken || apiToken || '';
}

const DEFAULT_APPROVAL_CACHE_TTL_MS = 30 * 1000;
const approvedGrantCache = new Map();

function clearApprovedGrantCache() {
  approvedGrantCache.clear();
}

function statStoreSignatureReadOnly(opts = {}) {
  try {
    const p = resolveApprovalStorePath(opts);
    const seq = getApprovalStoreMutationSeq();
    if (!fs.existsSync(p)) return `missing:${seq}`;
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}:${seq}`;
  } catch {
    return 'unreadable';
  }
}

function validateCachedOrVerifiedGrant(grant, { workspaceId, requiredScope, nowMs }) {
  if (!grant || typeof grant !== 'object') return null;
  if (grant.revokedAt || (grant.approvalState && grant.approvalState !== 'approved')) return null;
  const expMs = Date.parse(grant.expiresAt || '');
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return {
      ok: false,
      allowed: false,
      statusCode: 401,
      code: 'APPROVAL_TOKEN_EXPIRED',
      approvalState: 'unauthenticated',
      error: '访问令牌已过期，请重新签发',
      tokenId: grant.tokenId,
      emailPrincipal: grant.emailPrincipal,
      workspaceId: grant.workspaceId,
      expiresAt: grant.expiresAt || null,
    };
  }
  if (workspaceId && grant.workspaceId !== String(workspaceId).trim()) {
    return {
      ok: false,
      allowed: false,
      statusCode: 403,
      code: 'WORKSPACE_MISMATCH',
      approvalState: 'approved',
      error: '访问令牌绑定工作空间与目标工作空间不匹配，已拒绝跨工作区访问',
      tokenId: grant.tokenId,
      emailPrincipal: grant.emailPrincipal,
      workspaceId: grant.workspaceId,
      expectedWorkspaceId: String(workspaceId).trim(),
      grantWorkspaceId: grant.workspaceId,
    };
  }
  if (requiredScope) {
    const grantedScopes = Array.isArray(grant.scopes) ? grant.scopes : [];
    if (!grantedScopes.includes(requiredScope)) {
      return {
        ok: false,
        allowed: false,
        statusCode: 403,
        code: 'INSUFFICIENT_SCOPE',
        approvalState: 'approved',
        error: `访问令牌缺少所需权限范围: ${requiredScope}`,
        tokenId: grant.tokenId,
        emailPrincipal: grant.emailPrincipal,
        workspaceId: grant.workspaceId,
        requiredScope,
        grantedScopes: [...grantedScopes],
      };
    }
  }
  return {
    ok: true,
    allowed: true,
    statusCode: 200,
    code: 'OK',
    approvalState: 'approved',
    grant,
  };
}

const OPEN_API_SCOPES = Object.freeze([
  'read:kb',
  'read:market',
  'read:research',
  'run:backtest',
  'propose:draft',
]);
const OPEN_API_SCOPE_SET = new Set(OPEN_API_SCOPES);
const BASE_SCOPES = Object.freeze([
  'read:kb',
  'read:market',
  'read:research',
  'run:backtest',
]);

const SCOPE_METADATA = Object.freeze({
  'read:kb': Object.freeze({
    readOnly: true,
    requiresDraftEnabled: false,
    extraEntitlement: null,
    description: '只读检索三库卡片、观察锚与日度复盘台账',
  }),
  'read:market': Object.freeze({
    readOnly: true,
    requiresDraftEnabled: false,
    extraEntitlement: null,
    description: '只读获取标的 K 线行情与市场温度',
  }),
  'read:research': Object.freeze({
    readOnly: true,
    requiresDraftEnabled: false,
    extraEntitlement: null,
    description: '只读获取公司财务研究摘要与版本化互动问答',
  }),
  'run:backtest': Object.freeze({
    readOnly: false,
    requiresDraftEnabled: false,
    extraEntitlement: 'quant_backtest',
    description: '在当前工作空间配额与隔离边界内列表、发起与查询回测证据',
  }),
  'propose:draft': Object.freeze({
    readOnly: false,
    requiresDraftEnabled: true,
    extraEntitlement: null,
    description: '提交待审草稿提案（默认关闭，绝不直接写入正式三库）',
  }),
});

const DEFAULT_BACKTEST_QUOTA = Object.freeze({
  maxConcurrentRuns: 2,
  maxDateRangeDays: 1825,
  maxSymbols: 100,
  maxRunsPerHour: 20,
  maxSpecBytes: 256 * 1024,
  maxDiskArchiveCount: 200,
});

const ALLOWED_DRAFT_PROPOSAL_TYPES = new Set([
  'methodology_card',
  'cognition_card',
  'judgment_note',
  'daily_review_note',
  'anchor_proposal',
]);
const DATA_URL_BASE64_RE = /data:image\/[a-z0-9.+-]+;base64,/i;
const VALID_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function openApiError(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), {
    statusCode,
    code,
    publicError: true,
    openApiError: true,
    ...extra,
  });
}

function assertRestoreRecoveryCleanForStateDir(operationLabel = '', stateDir = null) {
  assertRestoreRecoveryClean(operationLabel);
  if (!stateDir || typeof stateDir !== 'string' || !stateDir.trim()) return;
  const journalPath = path.join(path.resolve(stateDir.trim()), 'backups', '.restore-tx-journal.json');
  if (!fs.existsSync(journalPath)) return;
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  } catch (err) {
    throw openApiError(
      503,
      'WORKSPACE_RECOVERY_REQUIRED',
      `还原事务日志损坏，禁止执行操作 (${operationLabel}): ${err?.message || 'invalid json'}`,
      { recovery: { degraded: true, state: 'journal_corrupt', rollbackStatus: 'failed' } }
    );
  }
  if (!journal || typeof journal !== 'object' || Array.isArray(journal) || journal.state !== 'committed') {
    const state = journal && typeof journal === 'object' ? journal.state || 'journal_corrupt' : 'journal_corrupt';
    throw openApiError(
      503,
      'WORKSPACE_RECOVERY_REQUIRED',
      journal?.rollbackError || `工作区处于恢复保护锁定状态 (${state})，禁止执行操作 (${operationLabel})`,
      {
        recovery: {
          degraded: true,
          state,
          txId: journal?.txId || null,
          preRestoreBackupId: journal?.preRestoreBackupId || null,
          rollbackStatus: state === 'committing' ? 'in_progress' : 'failed',
        },
      }
    );
  }
}

function isTruthyFlag(val) {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    return /^(1|true|yes|on)$/i.test(val.trim());
  }
  return false;
}

function isDraftProposalEnabled(opts = {}) {
  if (typeof opts.allowDraft === 'boolean') return opts.allowDraft;
  if (typeof opts.enableDraft === 'boolean') return opts.enableDraft;
  return (
    isTruthyFlag(process.env.SRW_OPEN_API_ENABLE_DRAFT) ||
    isTruthyFlag(process.env.SRW_MCP_ENABLE_DRAFT)
  );
}

function parseAndValidateScopes(rawScopes, { allowDraft = false } = {}) {
  const list = Array.isArray(rawScopes)
    ? rawScopes
    : typeof rawScopes === 'string'
    ? rawScopes.split(/[\s,]+/)
    : [];
  const cleaned = [...new Set(list.map((s) => String(s || '').trim()).filter(Boolean))];
  if (cleaned.length === 0) {
    throw openApiError(400, 'INVALID_SCOPES', '至少需要指定 1 个有效权限范围 (scopes)');
  }
  for (const scope of cleaned) {
    if (!OPEN_API_SCOPE_SET.has(scope)) {
      throw openApiError(400, 'INVALID_SCOPE', `未知的权限范围: ${scope}`, { scope });
    }
    if (scope === 'propose:draft' && !allowDraft) {
      throw openApiError(
        403,
        'DRAFT_PROPOSALS_DISABLED',
        '草稿提案能力 (propose:draft) 默认关闭，需显式开启后方可签发或调用',
        { scope }
      );
    }
  }
  return cleaned;
}

/**
 * 100% 纯读解析工作空间身份（零目录创建、零文件写入）。
 * 权威 workspaceId 严格以实际 workspaceRoot 推导为准；若显式传入的 workspaceId 与推导值冲突则立即拒绝（Fail-Closed）。
 */
function resolveWorkspaceContextReadOnly(opts = {}) {
  const stateDir = resolveApprovalStateDir(opts);
  const rawRoot =
    (typeof opts.workspaceRoot === 'string' && opts.workspaceRoot.trim()) ||
    (typeof process.env.SRW_MCP_WORKSPACE === 'string' && process.env.SRW_MCP_WORKSPACE.trim()) ||
    getActiveProjectRootReadOnly();
  const workspaceRoot = path.resolve(rawRoot);
  const derivedId = getWorkspaceHashReadOnly(workspaceRoot, { stateDir });
  const explicitId = typeof opts.workspaceId === 'string' ? opts.workspaceId.trim() : '';
  if (explicitId && explicitId !== derivedId) {
    throw openApiError(
      403,
      'WORKSPACE_MISMATCH',
      '显式指定的工作空间 ID 与实际工作空间目录推导 ID 不一致，已拒绝访问',
      {
        explicitWorkspaceId: explicitId,
        derivedWorkspaceId: derivedId,
        workspaceRoot,
      }
    );
  }
  return {
    stateDir,
    workspaceRoot,
    workspaceId: derivedId,
    derivedWorkspaceId: derivedId,
  };
}

function normalizeWorkspaceIdOrRoot(input, stateDir) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  if (/^(ws|sub)-[a-f0-9]{12}$/.test(raw)) {
    return { workspaceId: raw, workspaceRoot: null };
  }
  const abs = path.resolve(raw);
  return {
    workspaceId: getWorkspaceHashReadOnly(abs, { stateDir }),
    workspaceRoot: abs,
  };
}

function assertWorkspaceHeaderOrTargetMatches(expectedRaw, activeCtx) {
  if (!expectedRaw || !String(expectedRaw).trim()) return activeCtx;
  const parsed = normalizeWorkspaceIdOrRoot(expectedRaw, activeCtx.stateDir);
  if (!parsed || parsed.workspaceId !== activeCtx.workspaceId) {
    throw openApiError(
      403,
      'WORKSPACE_MISMATCH',
      '请求指定的工作空间与当前激活工作空间不一致，已拒绝跨工作区操作',
      {
        expectedWorkspaceId: parsed?.workspaceId || String(expectedRaw),
        activeWorkspaceId: activeCtx.workspaceId,
      }
    );
  }
  return activeCtx;
}

// ============================================================================
// 回测归档工作区隔离契约（供 Open API / MCP 以及 quant-bridge.cjs:3524,3576 复用）
// ============================================================================

function readJsonFileSafeReadOnly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    if (!fs.lstatSync(filePath).isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 纯读提取回测归档目录或结果对象的工作空间归属信息。
 * 未标记 workspaceId/workspaceRoot 的旧共享归档显式标记 legacyUntagged: true。
 */
function extractBacktestArchiveOwnership(archiveDirOrObj, opts = {}) {
  const stateDir = resolveApprovalStateDir(opts);
  let rawWorkspaceId = '';
  let rawWorkspaceRoot = '';

  const inspectRecord = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    const candidates = [obj, obj.meta, obj.scope];
    for (const c of candidates) {
      if (!c || typeof c !== 'object') continue;
      if (!rawWorkspaceId && typeof c.workspaceHash === 'string' && c.workspaceHash.trim()) {
        rawWorkspaceId = c.workspaceHash.trim();
      }
      if (!rawWorkspaceId && typeof c.workspaceId === 'string' && c.workspaceId.trim()) {
        const val = c.workspaceId.trim();
        if (/^(ws|sub)-[a-f0-9]{12}$/.test(val)) {
          rawWorkspaceId = val;
        } else if (!rawWorkspaceRoot) {
          rawWorkspaceRoot = val;
        }
      }
      if (!rawWorkspaceRoot && typeof c.workspaceRoot === 'string' && c.workspaceRoot.trim()) {
        rawWorkspaceRoot = c.workspaceRoot.trim();
      }
    }
  };

  if (typeof archiveDirOrObj === 'string' && archiveDirOrObj.trim()) {
    const dir = path.resolve(archiveDirOrObj.trim());
    inspectRecord(readJsonFileSafeReadOnly(path.join(dir, 'workspace-owner.json')));
    inspectRecord(readJsonFileSafeReadOnly(path.join(dir, 'spec.json')));
    inspectRecord(readJsonFileSafeReadOnly(path.join(dir, 'result.json')));
  } else if (archiveDirOrObj && typeof archiveDirOrObj === 'object') {
    if (typeof archiveDirOrObj.directory === 'string' && archiveDirOrObj.directory.trim()) {
      const dir = path.resolve(archiveDirOrObj.directory.trim());
      inspectRecord(readJsonFileSafeReadOnly(path.join(dir, 'workspace-owner.json')));
      inspectRecord(readJsonFileSafeReadOnly(path.join(dir, 'spec.json')));
    }
    inspectRecord(archiveDirOrObj.result || archiveDirOrObj);
  }

  let workspaceId = rawWorkspaceId || null;
  const workspaceRoot = rawWorkspaceRoot ? path.resolve(rawWorkspaceRoot) : null;
  if (!workspaceId && workspaceRoot) {
    workspaceId = getWorkspaceHashReadOnly(workspaceRoot, { stateDir });
  }
  return {
    workspaceId,
    workspaceRoot,
    legacyUntagged: !workspaceId && !workspaceRoot,
  };
}

function resolveTargetWorkspaceForOwnership(targetWorkspace, opts = {}) {
  if (targetWorkspace && typeof targetWorkspace === 'object' && targetWorkspace.workspaceId) {
    return targetWorkspace;
  }
  if (typeof targetWorkspace === 'string' && targetWorkspace.trim()) {
    const trimmed = targetWorkspace.trim();
    if (/^(ws|sub)-[a-f0-9]{12}$/.test(trimmed)) {
      return { workspaceId: trimmed, stateDir: resolveApprovalStateDir(opts) };
    }
    return resolveWorkspaceContextReadOnly({ workspaceRoot: trimmed, ...opts });
  }
  return resolveWorkspaceContextReadOnly(opts);
}

function isBacktestArchiveOwnedByWorkspace(archiveDirOrObj, targetWorkspace, opts = {}) {
  const target = resolveTargetWorkspaceForOwnership(targetWorkspace, opts);
  const ownership = extractBacktestArchiveOwnership(archiveDirOrObj, { stateDir: target.stateDir });
  if (ownership.legacyUntagged) {
    return opts.allowLegacyShared === true;
  }
  return ownership.workspaceId === target.workspaceId;
}

function assertBacktestArchiveWorkspaceOwnership(archiveDirOrObj, targetWorkspace, opts = {}) {
  const target = resolveTargetWorkspaceForOwnership(targetWorkspace, opts);
  const ownership = extractBacktestArchiveOwnership(archiveDirOrObj, { stateDir: target.stateDir });
  if (ownership.legacyUntagged) {
    if (opts.allowLegacyShared === true) return ownership;
    throw openApiError(
      403,
      'WORKSPACE_ISOLATION_DENIED',
      '该回测归档为未标记工作空间归属的历史共享归档，严格隔离模式下禁止跨空间访问',
      {
        reason: 'legacy_shared_archive_unassigned',
        activeWorkspaceId: target.workspaceId,
      }
    );
  }
  if (ownership.workspaceId !== target.workspaceId) {
    throw openApiError(
      403,
      'WORKSPACE_ISOLATION_DENIED',
      '该回测归档属于其他工作空间，已拒绝跨工作区读取',
      {
        reason: 'cross_workspace_archive_denied',
        activeWorkspaceId: target.workspaceId,
      }
    );
  }
  return ownership;
}

function bindBacktestSpecWorkspace(spec, targetWorkspace) {
  const target =
    targetWorkspace && typeof targetWorkspace === 'object' && targetWorkspace.workspaceId
      ? targetWorkspace
      : resolveWorkspaceContextReadOnly();
  const raw = spec && typeof spec === 'object' ? { ...spec } : {};
  if (raw.workspaceId) {
    assertWorkspaceHeaderOrTargetMatches(raw.workspaceId, target);
  }
  if (raw.workspaceRoot) {
    assertWorkspaceHeaderOrTargetMatches(raw.workspaceRoot, target);
  }
  return {
    ...raw,
    workspaceId: target.workspaceId,
    workspaceHash: target.workspaceId,
    workspaceRoot: target.workspaceRoot,
  };
}

function writeBacktestWorkspaceOwnerMarker(runDir, targetWorkspace) {
  const target =
    targetWorkspace && typeof targetWorkspace === 'object' && targetWorkspace.workspaceId
      ? targetWorkspace
      : resolveWorkspaceContextReadOnly();
  const dir = path.resolve(String(runDir || ''));
  if (!dir || !fs.existsSync(dir)) return null;
  const markerPath = path.join(dir, 'workspace-owner.json');
  const payload = {
    schemaVersion: 1,
    workspaceId: target.workspaceId,
    workspaceHash: target.workspaceId,
    workspaceRoot: target.workspaceRoot,
    boundAt: new Date().toISOString(),
  };
  atomicWriteFileSync(markerPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

// ============================================================================
// run:backtest 计算 / 落盘 / 配额边界守卫
// ============================================================================

function isValidYmd(ymd) {
  if (typeof ymd !== 'string' || !VALID_YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function positiveIntOr(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

function resolveBacktestQuotaConfig(overrides = {}) {
  return {
    maxConcurrentRuns: positiveIntOr(
      overrides.maxConcurrentRuns ?? process.env.SRW_OPEN_API_BT_MAX_CONCURRENT,
      DEFAULT_BACKTEST_QUOTA.maxConcurrentRuns
    ),
    maxDateRangeDays: positiveIntOr(
      overrides.maxDateRangeDays ?? process.env.SRW_OPEN_API_BT_MAX_DAYS,
      DEFAULT_BACKTEST_QUOTA.maxDateRangeDays
    ),
    maxSymbols: positiveIntOr(
      overrides.maxSymbols ?? process.env.SRW_OPEN_API_BT_MAX_SYMBOLS,
      DEFAULT_BACKTEST_QUOTA.maxSymbols
    ),
    maxRunsPerHour: positiveIntOr(
      overrides.maxRunsPerHour ?? process.env.SRW_OPEN_API_BT_MAX_RUNS_PER_HOUR,
      DEFAULT_BACKTEST_QUOTA.maxRunsPerHour
    ),
    maxSpecBytes: positiveIntOr(
      overrides.maxSpecBytes ?? process.env.SRW_OPEN_API_BT_MAX_SPEC_BYTES,
      DEFAULT_BACKTEST_QUOTA.maxSpecBytes
    ),
    maxDiskArchiveCount: positiveIntOr(
      overrides.maxDiskArchiveCount ?? process.env.SRW_OPEN_API_BT_MAX_ARCHIVES,
      DEFAULT_BACKTEST_QUOTA.maxDiskArchiveCount
    ),
  };
}

function countOwnedBacktestArchivesReadOnly(runsDir, targetWorkspace) {
  if (!runsDir || !fs.existsSync(runsDir)) return 0;
  let count = 0;
  try {
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (isBacktestArchiveOwnedByWorkspace(path.join(runsDir, entry.name), targetWorkspace)) {
        count += 1;
      }
    }
  } catch {
    return 0;
  }
  return count;
}

const KNOWN_UNIVERSE_MIN_SYMBOL_COUNTS = Object.freeze({
  hs300: 300,
  csi300: 300,
  zz500: 500,
  csi500: 500,
  zz1000: 1000,
  csi1000: 1000,
  csi_a500: 500,
  a500: 500,
  csi_all: 1000,
  sp500: 500,
  nasdaq100: 100,
  cyb: 100,
  kc50: 50,
  hsi: 50,
  hscei: 50,
  hstech: 30,
});
const MARKET_WIDE_UNIVERSE_IDS = new Set(['duckdb_all', 'cn_all', 'all', 'screener']);
const QUOTA_LEASE_DEFAULT_TTL_MS = 30 * 60 * 1000;
const QUOTA_LOCK_STALE_MS = 15_000;
const LOCAL_QUOTA_MONITORS = new Map();

function isQuotaPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function resolveQuotaLedgerPathReadOnly(target) {
  const stateDir = path.resolve(target?.stateDir || resolveApprovalStateDir());
  const safeWs = String(target?.workspaceId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(stateDir, 'open-api-quotas', `${safeWs}.local.json`);
}

function readQuotaLedgerReadOnly(ledgerPath) {
  if (!ledgerPath || !fs.existsSync(ledgerPath)) {
    return { version: 1, activeLeases: [], recentRuns: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { version: 1, activeLeases: [], recentRuns: [] };
    }
    return {
      version: 1,
      activeLeases: Array.isArray(parsed.activeLeases) ? parsed.activeLeases : [],
      recentRuns: Array.isArray(parsed.recentRuns) ? parsed.recentRuns : [],
    };
  } catch {
    return { version: 1, activeLeases: [], recentRuns: [] };
  }
}

function withQuotaLedgerLock(ledgerPath, mutator) {
  const dir = path.dirname(ledgerPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${ledgerPath}.lock`;
  const deadline = Date.now() + 4000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          const st = fs.statSync(lockPath);
          let ownerPid = null;
          try {
            ownerPid = JSON.parse(fs.readFileSync(lockPath, 'utf8'))?.pid;
          } catch {
            // unparseable
          }
          if ((ownerPid && !isQuotaPidAlive(ownerPid)) || Date.now() - st.mtimeMs >= QUOTA_LOCK_STALE_MS) {
            if (!ownerPid || !isQuotaPidAlive(ownerPid)) {
              try { fs.unlinkSync(lockPath); } catch {}
            }
          }
        } catch {
          // ignore
        }
        if (Date.now() >= deadline) {
          throw openApiError(503, 'BACKTEST_QUOTA_LOCK_TIMEOUT', '跨进程回测配额账本锁超时');
        }
        try { Atomics.wait(SLEEP_ARR, 0, 0, 10); } catch {}
        continue;
      }
      throw err;
    }
  }
  try {
    const doc = readQuotaLedgerReadOnly(ledgerPath);
    const out = mutator(doc);
    doc.updatedAt = new Date().toISOString();
    atomicWriteFileSync(ledgerPath, JSON.stringify(doc, null, 2) + '\n', 'utf8', { mode: 0o600 });
    return out;
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
    try { if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath); } catch {}
  }
}

function readPersistedJobStatusReadOnly(jobId, stateDir = null) {
  if (!jobId) return null;
  const dirs = [];
  if (stateDir) dirs.push(path.join(path.resolve(stateDir), 'jobs_cache'));
  try {
    const defJobs = resolveStateSubDirNoCreate('jobs_cache');
    if (defJobs && !dirs.includes(defJobs)) dirs.push(defJobs);
  } catch {
    // ignore
  }
  for (const dir of dirs) {
    const persisted = readJsonFileSafeReadOnly(path.join(dir, `${jobId}.json`));
    if (persisted && typeof persisted.status === 'string' && persisted.status.trim()) {
      return persisted.status.trim().toLowerCase();
    }
  }
  return null;
}

function filterAliveQuotaLeases(leases, nowMs, stateDir = null) {
  const kept = [];
  for (const entry of Array.isArray(leases) ? leases : []) {
    if (!entry || typeof entry !== 'object' || !entry.leaseId) continue;

    // 1. 优先核对任务真实终态（无论是否已运行超过 30m，先看真实任务状态与进程存活！）
    const persistedStatus = entry.jobId ? readPersistedJobStatusReadOnly(entry.jobId, stateDir) : null;
    if (persistedStatus && persistedStatus !== 'queued' && persistedStatus !== 'running') {
      if (entry.pid === process.pid) {
        const localMon = LOCAL_QUOTA_MONITORS.get(entry.leaseId);
        if (localMon && typeof localMon.markDead === 'function') localMon.markDead();
      }
      continue;
    }

    if (entry.pid === process.pid) {
      const localMon = LOCAL_QUOTA_MONITORS.get(entry.leaseId);
      if (localMon) {
        if (typeof localMon.checkStatus === 'function') {
          try {
            const st = localMon.checkStatus();
            if (st !== 'queued' && st !== 'running') {
              if (typeof localMon.markDead === 'function') localMon.markDead();
              continue;
            }
          } catch {
            // keep active on transient probe error
          }
        }
        // 本进程仍持有受管在途租约，绝不因固定时钟超时提前丢弃
        kept.push(entry);
        continue;
      }
      // 无本机监控句柄（如单测注入或孤儿记录）：若磁盘任务仍在运行则保留，否则按到期兜底回收
      if (persistedStatus === 'queued' || persistedStatus === 'running') {
        kept.push(entry);
        continue;
      }
      if (Number.isFinite(entry.expiresAt) && entry.expiresAt <= nowMs) continue;
      kept.push(entry);
      continue;
    }

    // 2. 跨进程租约：先查属主进程是否存活（死进程立即回收）
    if (!isQuotaPidAlive(entry.pid)) {
      continue;
    }

    // 3. 属主进程存活：若对应持久化任务仍为 queued/running，即便运行超 30m 亦绝不提前释放！
    if (persistedStatus === 'queued' || persistedStatus === 'running') {
      kept.push(entry);
      continue;
    }

    // 4. 无持久化任务状态时的安全兜底：依续租后的 expiresAt 判定
    if (Number.isFinite(entry.expiresAt) && entry.expiresAt <= nowMs) continue;
    kept.push(entry);
  }
  return kept;
}

const SERVER_INJECTED_BACKTEST_SPEC_KEYS = new Set([
  'workspaceId',
  'workspaceHash',
  'workspaceRoot',
  'dataDir',
  'runsDir',
  'maxSymbolsQuota',
]);

function stripServerInjectedBacktestSpecFields(spec) {
  const out = {};
  for (const [k, v] of Object.entries(spec)) {
    if (!SERVER_INJECTED_BACKTEST_SPEC_KEYS.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

function createBacktestQuotaGuard(overrides = {}) {
  const quota = resolveBacktestQuotaConfig(overrides);
  const leaseTtlMs = positiveIntOr(overrides.leaseTtlMs, QUOTA_LEASE_DEFAULT_TTL_MS);

  function validateSpecBounds(spec, opts = {}) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw openApiError(400, 'INVALID_BACKTEST_SPEC', '回测规格必须为 JSON 对象');
    }
    const payloadSpec =
      opts.rawSpec && typeof opts.rawSpec === 'object' && !Array.isArray(opts.rawSpec)
        ? opts.rawSpec
        : opts.payloadSpec && typeof opts.payloadSpec === 'object' && !Array.isArray(opts.payloadSpec)
        ? opts.payloadSpec
        : stripServerInjectedBacktestSpecFields(spec);
    const serializedBytes = Buffer.byteLength(JSON.stringify(payloadSpec), 'utf8');
    if (serializedBytes > quota.maxSpecBytes) {
      throw openApiError(
        413,
        'BACKTEST_QUOTA_PAYLOAD_EXCEEDED',
        `回测请求规格 (${serializedBytes} B) 超过单次落盘上限 ${quota.maxSpecBytes} B`,
        { serializedBytes, maxSpecBytes: quota.maxSpecBytes }
      );
    }

    const startDate = String(spec.startDate || '').slice(0, 10);
    const endDate = String(spec.endDate || '').slice(0, 10);
    if (!isValidYmd(startDate) || !isValidYmd(endDate)) {
      throw openApiError(
        400,
        'INVALID_BACKTEST_WINDOW',
        '回测必须提供有效的 YYYY-MM-DD 格式 startDate 与 endDate'
      );
    }
    const startMs = Date.parse(`${startDate}T00:00:00Z`);
    const endMs = Date.parse(`${endDate}T00:00:00Z`);
    if (endMs < startMs) {
      throw openApiError(400, 'INVALID_BACKTEST_WINDOW', '回测 endDate 不能早于 startDate');
    }
    const spanDays = Math.round((endMs - startMs) / 86400000);
    if (spanDays > quota.maxDateRangeDays) {
      throw openApiError(
        422,
        'BACKTEST_QUOTA_WINDOW_EXCEEDED',
        `回测时间窗 ${spanDays} 天超过配额上限 ${quota.maxDateRangeDays} 天`,
        { spanDays, maxDateRangeDays: quota.maxDateRangeDays }
      );
    }

    // Payload bytes above measure only the client-submitted raw request (excluding server-injected host paths). Pool limits apply to the execution scope.
    const scope = opts.scopeSpec || spec;
    const symbols = Array.isArray(scope.symbols)
      ? scope.symbols.map((s) => String(s || '').trim()).filter(Boolean)
      : typeof scope.symbols === 'string'
      ? scope.symbols.split(/[\s,，;；]+/).filter(Boolean)
      : [];
    if (symbols.length > quota.maxSymbols) {
      throw openApiError(
        422,
        'BACKTEST_QUOTA_SYMBOLS_EXCEEDED',
        `回测标的数量 (${symbols.length}) 超过配额上限 ${quota.maxSymbols}`,
        { symbolCount: symbols.length, maxSymbols: quota.maxSymbols }
      );
    }

    const hasResolvedCount =
      opts.resolvedSymbolCount !== null &&
      opts.resolvedSymbolCount !== undefined &&
      opts.resolvedSymbolCount !== '' &&
      Number.isFinite(Number(opts.resolvedSymbolCount));
    const resolvedSymbolCount = hasResolvedCount ? Math.trunc(Number(opts.resolvedSymbolCount)) : null;
    if (resolvedSymbolCount !== null && resolvedSymbolCount > quota.maxSymbols) {
      throw openApiError(
        422,
        'BACKTEST_QUOTA_SYMBOLS_EXCEEDED',
        `实际解析股票池标的数量 (${resolvedSymbolCount}) 超过配额上限 ${quota.maxSymbols}`,
        { symbolCount: resolvedSymbolCount, maxSymbols: quota.maxSymbols }
      );
    }

    const universeId = String(scope.universeId || '').trim().toLowerCase();
    const universeMode = String(scope.universeMode || '').trim().toLowerCase();
    if (symbols.length === 0) {
      const knownMin = KNOWN_UNIVERSE_MIN_SYMBOL_COUNTS[universeId];
      if (knownMin && knownMin > quota.maxSymbols && (resolvedSymbolCount === null || resolvedSymbolCount > quota.maxSymbols)) {
        throw openApiError(
          422,
          'BACKTEST_QUOTA_SYMBOLS_EXCEEDED',
          `股票池 ${universeId} 标的数量下限 (${knownMin}) 超过配额上限 ${quota.maxSymbols}`,
          { symbolCount: knownMin, maxSymbols: quota.maxSymbols, universeId }
        );
      }
      const isMarketWide =
        MARKET_WIDE_UNIVERSE_IDS.has(universeId) ||
        universeMode === 'screener' ||
        (String(scope.strategyMode || '').trim().toLowerCase() === 'quant_multi_factor' && !knownMin);
      if (isMarketWide && resolvedSymbolCount === null && opts.allowUnverifiedMarketWide !== true) {
        throw openApiError(
          422,
          'BACKTEST_QUOTA_SYMBOLS_EXCEEDED',
          `动态股票池 (${universeId || universeMode || 'dynamic'}) 未能预校验标的数量不超过配额上限 (${quota.maxSymbols})，请显式指定标的或缩小股票池`,
          { maxSymbols: quota.maxSymbols, universeId: universeId || null, universeMode: universeMode || null, reason: 'dynamic_universe_unbounded' }
        );
      }
    }

    const effectiveCount = resolvedSymbolCount !== null ? Math.max(symbols.length, resolvedSymbolCount) : symbols.length;
    return {
      startDate,
      endDate,
      spanDays,
      symbolCount: effectiveCount,
      maxSymbolsQuota: quota.maxSymbols,
      serializedBytes,
    };
  }

  function reconcileActiveLeases() {
    for (const [leaseId, mon] of [...LOCAL_QUOTA_MONITORS.entries()]) {
      if (typeof mon?.checkStatus !== 'function') continue;
      try {
        const st = mon.checkStatus();
        if (st !== 'queued' && st !== 'running' && typeof mon.release === 'function') {
          mon.release();
        }
      } catch {
        // ignore transient probe errors
      }
    }
  }

  function acquire(spec, { workspace, runsDir = null, nowMs = Date.now(), scopeSpec, payloadSpec = null, rawSpec = null, resolvedSymbolCount = null, allowUnverifiedMarketWide = false } = {}) {
    const target = workspace || resolveWorkspaceContextReadOnly();
    const bounds = validateSpecBounds(spec, { scopeSpec, payloadSpec, rawSpec, resolvedSymbolCount, allowUnverifiedMarketWide });
    reconcileActiveLeases();

    if (runsDir) {
      const ownedCount = countOwnedBacktestArchivesReadOnly(runsDir, target);
      if (ownedCount >= quota.maxDiskArchiveCount) {
        throw openApiError(
          507,
          'BACKTEST_QUOTA_DISK_EXCEEDED',
          `当前工作空间回测归档数已达落盘上限 (${ownedCount}/${quota.maxDiskArchiveCount})`,
          { ownedArchiveCount: ownedCount, maxDiskArchiveCount: quota.maxDiskArchiveCount }
        );
      }
    }

    const ledgerPath = resolveQuotaLedgerPathReadOnly(target);
    const leaseId = 'btq_' + crypto.randomBytes(8).toString('hex');
    const cutoff = nowMs - 60 * 60 * 1000;

    withQuotaLedgerLock(ledgerPath, (doc) => {
      doc.activeLeases = filterAliveQuotaLeases(doc.activeLeases, nowMs, target.stateDir);
      doc.recentRuns = (Array.isArray(doc.recentRuns) ? doc.recentRuns : []).filter((ts) => Number(ts) >= cutoff);

      if (doc.activeLeases.length >= quota.maxConcurrentRuns) {
        throw openApiError(
          429,
          'BACKTEST_QUOTA_CONCURRENCY_EXCEEDED',
          `回测并发数已达上限 (${doc.activeLeases.length}/${quota.maxConcurrentRuns})，请等待在途回测完成`,
          { activeRuns: doc.activeLeases.length, maxConcurrentRuns: quota.maxConcurrentRuns }
        );
      }
      if (doc.recentRuns.length >= quota.maxRunsPerHour) {
        throw openApiError(
          429,
          'BACKTEST_QUOTA_RATE_EXCEEDED',
          `当前工作空间近 1 小时回测次数已达上限 (${doc.recentRuns.length}/${quota.maxRunsPerHour})`,
          { runsLastHour: doc.recentRuns.length, maxRunsPerHour: quota.maxRunsPerHour }
        );
      }
      doc.activeLeases.push({
        leaseId,
        workspaceId: target.workspaceId,
        pid: process.pid,
        jobId: null,
        acquiredAt: nowMs,
        updatedAt: nowMs,
        expiresAt: nowMs + leaseTtlMs,
      });
      doc.recentRuns.push(nowMs);
    });

    let released = false;
    let monitorTimer = null;
    let lastRenewedMs = nowMs;

    function renew(renewNowMs = Date.now()) {
      if (released) return false;
      const ts = Number.isFinite(Number(renewNowMs)) ? Number(renewNowMs) : Date.now();
      lastRenewedMs = ts;
      try {
        if (!fs.existsSync(ledgerPath)) return false;
        return withQuotaLedgerLock(ledgerPath, (doc) => {
          const found = (doc.activeLeases || []).find((item) => item && item.leaseId === leaseId);
          if (!found) return false;
          found.updatedAt = ts;
          found.expiresAt = ts + leaseTtlMs;
          return true;
        });
      } catch {
        return false;
      }
    }

    function release() {
      if (released) return;
      released = true;
      if (monitorTimer) {
        clearInterval(monitorTimer);
        monitorTimer = null;
      }
      LOCAL_QUOTA_MONITORS.delete(leaseId);
      try {
        if (fs.existsSync(ledgerPath)) {
          withQuotaLedgerLock(ledgerPath, (doc) => {
            doc.activeLeases = (Array.isArray(doc.activeLeases) ? doc.activeLeases : []).filter(
              (item) => item && item.leaseId !== leaseId
            );
          });
        }
      } catch {
        // non-fatal during process teardown
      }
    }

    const monRecord = {
      leaseId,
      checkStatus: null,
      release,
      renew,
      markDead() {
        if (monitorTimer) {
          clearInterval(monitorTimer);
          monitorTimer = null;
        }
        LOCAL_QUOTA_MONITORS.delete(leaseId);
        released = true;
      },
    };
    LOCAL_QUOTA_MONITORS.set(leaseId, monRecord);

    return {
      leaseId,
      bounds,
      quota,
      renew,
      release,
      attachJobMonitor({ jobId = null, checkStatus = null, donePromise = null, pollIntervalMs = 200, renewIntervalMs = null } = {}) {
        if (released) return;
        const effectiveRenewMs = positiveIntOr(
          renewIntervalMs,
          Math.max(25, Math.min(60_000, Math.floor(leaseTtlMs / 3)))
        );
        if (jobId) {
          try {
            const ts = Date.now();
            lastRenewedMs = ts;
            withQuotaLedgerLock(ledgerPath, (doc) => {
              const found = (doc.activeLeases || []).find((item) => item && item.leaseId === leaseId);
              if (found) {
                found.jobId = jobId;
                found.updatedAt = ts;
                found.expiresAt = ts + leaseTtlMs;
              }
            });
          } catch {
            // best effort
          }
        }
        if (typeof checkStatus === 'function') {
          monRecord.checkStatus = checkStatus;
          try {
            const st = checkStatus();
            if (st !== 'queued' && st !== 'running') {
              release();
              return;
            }
          } catch {
            // keep active
          }
          if (!monitorTimer) {
            const iv = Math.max(25, Math.min(2000, Number(pollIntervalMs) || 200));
            monitorTimer = setInterval(() => {
              if (released) {
                clearInterval(monitorTimer);
                monitorTimer = null;
                return;
              }
              try {
                const st = checkStatus();
                if (st !== 'queued' && st !== 'running') {
                  release();
                  return;
                }
                const cur = Date.now();
                if (cur - lastRenewedMs >= effectiveRenewMs) {
                  renew(cur);
                }
              } catch {
                // ignore transient probe errors
              }
            }, iv);
            if (typeof monitorTimer.unref === 'function') monitorTimer.unref();
          }
        }
        if (donePromise && typeof donePromise.finally === 'function') {
          donePromise.finally(() => release());
        }
      },
    };
  }

  function getStatus(workspaceOrId = '', opts = {}) {
    reconcileActiveLeases();
    const nowMs = Number.isFinite(Number(opts?.nowMs)) ? Number(opts.nowMs) : Date.now();
    const target =
      workspaceOrId && typeof workspaceOrId === 'object' && workspaceOrId.workspaceId
        ? workspaceOrId
        : {
            workspaceId: String(workspaceOrId || '').trim(),
            stateDir: opts?.stateDir || resolveApprovalStateDir(opts),
          };
    if (!target.workspaceId) {
      return { activeRuns: 0, runsLastHour: 0, quota };
    }
    const ledgerPath = resolveQuotaLedgerPathReadOnly(target);
    const doc = readQuotaLedgerReadOnly(ledgerPath);
    const cutoff = nowMs - 60 * 60 * 1000;
    const alive = filterAliveQuotaLeases(doc.activeLeases, nowMs, target.stateDir);
    const recent = (Array.isArray(doc.recentRuns) ? doc.recentRuns : []).filter((ts) => Number(ts) >= cutoff);
    return {
      activeRuns: alive.length,
      runsLastHour: recent.length,
      quota,
    };
  }

  return {
    quota,
    validateSpecBounds,
    reconcileActiveLeases,
    acquire,
    getStatus,
  };
}

// ============================================================================
// 统一权益 + 恢复锁 + 跨进程审批鉴权入口
// ============================================================================

function resolveReadOnlyLicenseStatus(opts = {}) {
  if (opts.licenseStatus && typeof opts.licenseStatus === 'object') {
    return opts.licenseStatus;
  }
  const stateDir = resolveApprovalStateDir(opts);
  return getLicenseStatus({ storagePath: path.join(stateDir, 'license.local.json') });
}

function checkScopedEntitlement({ channel = 'open_api', requiredScope = null, licenseStatus = null, stateDir = null } = {}) {
  const lic = resolveReadOnlyLicenseStatus({ licenseStatus, stateDir });
  const primaryFeature = channel === 'mcp_stdio' ? 'mcp_stdio' : 'open_api';
  const primaryEval = evaluateFeatureEntitlement(primaryFeature, lic);
  if (!primaryEval.allowed) {
    return {
      ok: false,
      allowed: false,
      statusCode: primaryEval.reason === 'unknown_entitlement_key' ? 403 : 402,
      code: primaryEval.payload?.code || 'UPGRADE_REQUIRED',
      feature: primaryFeature,
      requiredTier: primaryEval.requiredTier,
      error: primaryEval.payload?.message || `当前版本未解锁能力: ${primaryFeature}`,
      entitlement: primaryEval.payload,
    };
  }

  const scopeMeta = requiredScope ? SCOPE_METADATA[requiredScope] : null;
  if (scopeMeta && scopeMeta.extraEntitlement) {
    const extraEval = evaluateFeatureEntitlement(scopeMeta.extraEntitlement, lic);
    if (!extraEval.allowed) {
      return {
        ok: false,
        allowed: false,
        statusCode: extraEval.reason === 'unknown_entitlement_key' ? 403 : 402,
        code: extraEval.payload?.code || 'UPGRADE_REQUIRED',
        feature: scopeMeta.extraEntitlement,
        requiredTier: extraEval.requiredTier,
        error: extraEval.payload?.message || `当前版本未解锁能力: ${scopeMeta.extraEntitlement}`,
        entitlement: extraEval.payload,
      };
    }
  }

  return { ok: true, allowed: true, license: lic };
}

/**
 * 逐次调用统一强校验：恢复锁定 -> 草稿显式开关 -> 权益门控 -> 跨进程审批 & 实时撤销 & 工作区 & Scope。
 * 严格零目录创建、零正向缓存。
 */
async function authorizeScopedAccess(opts = {}) {
  const channel = opts.channel === 'mcp_stdio' ? 'mcp_stdio' : 'open_api';
  const requiredScope = opts.requiredScope ? String(opts.requiredScope).trim() : null;
  const allowDraft = isDraftProposalEnabled(opts);

  // 1. 解析工作空间身份（显式 ID 与实际根目录冲突立即拒绝）+ 恢复事务锁定门禁
  let workspace;
  try {
    workspace = resolveWorkspaceContextReadOnly(opts);
  } catch (err) {
    return {
      ok: false,
      allowed: false,
      statusCode: err?.statusCode || 403,
      code: err?.code || 'WORKSPACE_MISMATCH',
      approvalState: 'approved',
      error: err?.message || '工作空间 ID 与实际工作空间目录不一致',
      ...(err?.explicitWorkspaceId ? { explicitWorkspaceId: err.explicitWorkspaceId } : {}),
      ...(err?.derivedWorkspaceId ? { derivedWorkspaceId: err.derivedWorkspaceId } : {}),
    };
  }
  try {
    assertRestoreRecoveryCleanForStateDir(`${channel}.${requiredScope || 'access'}`, workspace.stateDir);
  } catch (err) {
    return {
      ok: false,
      allowed: false,
      statusCode: err?.statusCode || 503,
      code: err?.code || 'WORKSPACE_RECOVERY_REQUIRED',
      approvalState: 'service_unavailable',
      error: err?.message || '工作区处于恢复锁定状态，禁止执行操作',
      ...(err?.recovery ? { recovery: err.recovery } : {}),
    };
  }

  // 2. Scope 合法性与草稿默认关闭门禁
  if (requiredScope) {
    if (!OPEN_API_SCOPE_SET.has(requiredScope)) {
      return {
        ok: false,
        allowed: false,
        statusCode: 400,
        code: 'INVALID_SCOPE',
        approvalState: 'unauthenticated',
        error: `未知的权限范围: ${requiredScope}`,
      };
    }
    if (requiredScope === 'propose:draft' && !allowDraft) {
      return {
        ok: false,
        allowed: false,
        statusCode: 403,
        code: 'DRAFT_PROPOSALS_DISABLED',
        approvalState: 'unauthenticated',
        error: '草稿提案工具/接口 (propose:draft) 默认关闭，需显式开启后方可使用',
      };
    }
  }

  // 3. 权益门控（Fail-Closed）
  const ent = checkScopedEntitlement({
    channel,
    requiredScope,
    licenseStatus: opts.licenseStatus,
    stateDir: workspace.stateDir,
  });
  if (!ent.allowed) {
    return ent;
  }

  // 4. 同请求已由 onlineAccess.handle 验证挂载的 req.__srwVerifiedApprovalGrant 直接复用（零重复 RTT）
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const preVerifiedGrant = opts.verifiedGrant || opts.req?.__srwVerifiedApprovalGrant || null;
  if (preVerifiedGrant) {
    const checked = validateCachedOrVerifiedGrant(preVerifiedGrant, {
      workspaceId: workspace.workspaceId,
      requiredScope,
      nowMs,
    });
    if (checked) {
      if (!checked.allowed) return checked;
      return {
        ...checked,
        reusedRequestGrant: true,
        workspace,
        license: ent.license,
      };
    }
  }

  // 5. 30s 短期内存已批准令牌缓存（核对磁盘存储 mtime/size 且撤权时即时清空；
  // 只要存在 verifyPrincipalLive / liveVerifyUrl、requireOnlineApproval 或令牌 requiresOnlineApproval === true，一律强制 cacheTtlMs = 0，零正向缓存绕过实时撤权）
  const rawToken = typeof opts.token === 'string' ? opts.token.trim() : '';
  const requireOnline =
    typeof opts.requireOnlineApproval === 'boolean' ? opts.requireOnlineApproval : Boolean(onlineEdition);
  const hasLiveVerifier =
    typeof opts.verifyPrincipalLive === 'function' ||
    (typeof opts.liveVerifyUrl === 'string' && opts.liveVerifyUrl.trim().length > 0);
  const cacheTtlMs =
    requireOnline || hasLiveVerifier
      ? 0
      : Number.isFinite(Number(opts.approvalCacheTtlMs))
      ? Math.max(0, Number(opts.approvalCacheTtlMs))
      : DEFAULT_APPROVAL_CACHE_TTL_MS;
  const storeLookupOpts = { stateDir: workspace.stateDir, storePath: opts.storePath };
  let cacheKey = '';
  let storeSig = '';
  if (rawToken && cacheTtlMs > 0) {
    const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
    cacheKey = `${path.resolve(opts.storePath || workspace.stateDir)}|${tokenHash}`;
    storeSig = statStoreSignatureReadOnly(storeLookupOpts);
    const cached = approvedGrantCache.get(cacheKey);
    if (cached && cached.grant?.requiresOnlineApproval === true) {
      approvedGrantCache.delete(cacheKey);
    } else if (cached && cached.storeSig === storeSig && nowMs - cached.cachedAtMs >= 0 && nowMs - cached.cachedAtMs < cacheTtlMs) {
      const checked = validateCachedOrVerifiedGrant(cached.grant, {
        workspaceId: workspace.workspaceId,
        requiredScope,
        nowMs,
      });
      if (checked) {
        if (!checked.allowed) return checked;
        return {
          ...checked,
          fromCache: true,
          workspace,
          license: ent.license,
        };
      }
      approvedGrantCache.delete(cacheKey);
    }
  }

  // 6. 跨进程审批与实时撤销核验
  const verdict = await verifyApprovalGrant(opts.token, {
    stateDir: workspace.stateDir,
    storePath: opts.storePath,
    workspaceId: workspace.workspaceId,
    requiredScope,
    requireOnlineApproval: opts.requireOnlineApproval,
    verifyPrincipalLive: opts.verifyPrincipalLive,
    liveVerifyUrl: opts.liveVerifyUrl,
    verifySecret: opts.verifySecret,
    verifySecretPath: opts.verifySecretPath,
    fetchImpl: opts.fetchImpl,
    nowMs: opts.nowMs,
  });
  if (!verdict.allowed) {
    if (cacheKey) approvedGrantCache.delete(cacheKey);
    return verdict;
  }

  const grantRequiresOnline = verdict.grant?.requiresOnlineApproval === true;
  const effectiveCacheTtlMs = grantRequiresOnline ? 0 : cacheTtlMs;
  if (cacheKey && effectiveCacheTtlMs > 0) {
    if (approvedGrantCache.size >= 256) {
      const oldestKey = approvedGrantCache.keys().next().value;
      if (oldestKey) approvedGrantCache.delete(oldestKey);
    }
    approvedGrantCache.set(cacheKey, {
      grant: verdict.grant,
      cachedAtMs: nowMs,
      storeSig: storeSig || statStoreSignatureReadOnly(storeLookupOpts),
    });
  } else if (cacheKey) {
    approvedGrantCache.delete(cacheKey);
  }

  return {
    ok: true,
    allowed: true,
    statusCode: 200,
    code: 'OK',
    approvalState: 'approved',
    grant: verdict.grant,
    workspace,
    license: ent.license,
  };
}

// ============================================================================
// 待审草稿收件箱（propose:draft 专属，严格工作区隔离，绝不改正式三库）
// ============================================================================

function resolveDraftProposalsPathReadOnly(opts = {}) {
  const ws = opts.workspace || resolveWorkspaceContextReadOnly(opts);
  return {
    workspace: ws,
    filePath: path.join(ws.stateDir, 'open-api-draft-proposals', ws.workspaceId, 'proposals.local.json'),
  };
}

function listPendingDraftProposals(opts = {}) {
  const { workspace, filePath } = resolveDraftProposalsPathReadOnly(opts);
  if (!fs.existsSync(filePath)) {
    return {
      ok: true,
      workspaceId: workspace.workspaceId,
      writesToFormalLibraries: false,
      proposals: [],
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const items = Array.isArray(raw?.proposals) ? raw.proposals : [];
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    return {
      ok: true,
      workspaceId: workspace.workspaceId,
      writesToFormalLibraries: false,
      proposals: items.slice(0, limit),
    };
  } catch {
    return {
      ok: true,
      workspaceId: workspace.workspaceId,
      writesToFormalLibraries: false,
      proposals: [],
    };
  }
}

const DRAFT_LOCK_TIMEOUT_MS = 3000;
const DRAFT_LOCK_STALE_MS = 60_000;

function readDraftLockMeta(lockPath) {
  let ownerPid = null;
  let token = null;
  let acquiredAt = null;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (/^\d+$/.test(raw)) {
      ownerPid = Number(raw);
    } else if (raw) {
      const parsed = JSON.parse(raw);
      const parsedPid = Number(parsed?.pid);
      if (Number.isInteger(parsedPid) && parsedPid > 0) ownerPid = parsedPid;
      if (typeof parsed?.token === 'string') token = parsed.token;
      if (Number.isFinite(Number(parsed?.acquiredAt))) acquiredAt = Number(parsed.acquiredAt);
    }
  } catch {
    // unreadable or concurrently removed
  }
  return { ownerPid, token, acquiredAt };
}

function tryReclaimStaleDraftLock(lockPath, staleMs) {
  try {
    const st = fs.statSync(lockPath);
    const meta = readDraftLockMeta(lockPath);
    const now = Date.now();
    const ageMs = Math.max(0, now - st.mtimeMs);
    const ownerDead = meta.ownerPid !== null && !isQuotaPidAlive(meta.ownerPid);
    const hardStale = ageMs >= staleMs;
    if (!ownerDead && !hardStale) return false;

    const staleTmp = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(lockPath, staleTmp);
      try { fs.unlinkSync(staleTmp); } catch {}
      return true;
    } catch {
      try { fs.unlinkSync(staleTmp); } catch {}
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
  } catch {
    return false;
  }
}

async function withDraftLock(filePath, fn, opts = {}) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${filePath}.lock`;
  const timeoutMs = Math.max(50, Number(opts.timeoutMs) || DRAFT_LOCK_TIMEOUT_MS);
  const staleMs = Math.max(50, Number(opts.staleMs) || DRAFT_LOCK_STALE_MS);
  const lockToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token: lockToken, acquiredAt: Date.now() }) + '\n',
          'utf8'
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EACCES' || err.code === 'EPERM')) {
        if (tryReclaimStaleDraftLock(lockPath, staleMs)) {
          continue;
        }
        if (Date.now() >= deadline) {
          throw openApiError(503, 'DRAFT_STORE_LOCK_TIMEOUT', '待审草稿收件箱写入锁超时');
        }
        attempt += 1;
        const waitMs = Math.min(50, 10 + attempt * 5);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      throw err;
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const meta = readDraftLockMeta(lockPath);
      if (meta.token === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore if already removed or reclaimed
    }
  }
}

async function submitPendingDraftProposal(input = {}, ctx = {}) {
  const { workspace, filePath } = resolveDraftProposalsPathReadOnly(ctx);
  assertRestoreRecoveryCleanForStateDir('open-api.draft-proposal', workspace.stateDir);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw openApiError(400, 'INVALID_DRAFT_PROPOSAL', '草稿提案请求体须为 JSON 对象');
  }
  const proposalType = String(input.proposalType || input.type || 'cognition_card').trim();
  if (!ALLOWED_DRAFT_PROPOSAL_TYPES.has(proposalType)) {
    throw openApiError(
      400,
      'INVALID_DRAFT_PROPOSAL_TYPE',
      `不支持的草稿提案类型: ${proposalType}`
    );
  }
  const title = String(input.title || '').trim().slice(0, 200);
  const content = String(input.content || input.markdown || input.summary || '').trim();
  if (!title) {
    throw openApiError(400, 'MISSING_DRAFT_TITLE', '待审草稿提案缺少标题 (title)');
  }
  if (!content) {
    throw openApiError(400, 'MISSING_DRAFT_CONTENT', '待审草稿提案缺少正文内容 (content)');
  }
  if (content.length > 64 * 1024) {
    throw openApiError(413, 'DRAFT_CONTENT_TOO_LARGE', '待审草稿内容超过 64 KiB 上限');
  }
  if (DATA_URL_BASE64_RE.test(content) || DATA_URL_BASE64_RE.test(title)) {
    throw openApiError(400, 'BASE64_IMAGE_DISALLOWED', '草稿提案禁止内联 base64 图片，请改用不可变证据快照引用');
  }

  const nowIso = new Date().toISOString();
  const proposalId = `draft_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const proposal = {
    proposalId,
    status: 'pending_review',
    writesToFormalLibraries: false,
    requiresHumanApproval: true,
    proposalType,
    title,
    content,
    symbol: input.symbol ? String(input.symbol).trim().slice(0, 32) : null,
    rationale: input.rationale ? String(input.rationale).trim().slice(0, 2000) : null,
    cardRefs: Array.isArray(input.cardRefs)
      ? [...new Set(input.cardRefs.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 32)
      : [],
    evidenceRefs: Array.isArray(input.evidenceRefs)
      ? [...new Set(input.evidenceRefs.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 32)
      : [],
    workspaceId: workspace.workspaceId,
    submittedBy: {
      channel: ctx.channel || 'open_api',
      tokenId: ctx.grant?.tokenId || null,
      emailPrincipal: ctx.grant?.emailPrincipal || null,
    },
    createdAt: nowIso,
  };

  await withDraftLock(filePath, () => {
    let existing = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed?.proposals)) existing = parsed.proposals;
      } catch {
        existing = [];
      }
    }
    const next = [proposal, ...existing].slice(0, 500);
    atomicWriteFileSync(
      filePath,
      JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: workspace.workspaceId,
          updatedAt: nowIso,
          proposals: next,
        },
        null,
        2
      ) + '\n',
      'utf8',
      { mode: 0o600 }
    );
  });

  return {
    ok: true,
    proposal,
    writesToFormalLibraries: false,
    message: '草稿提案已提交至待审收件箱，不会直接修改正式三库；请于工作台确认门人工审阅。',
  };
}

// ============================================================================
// Token 管理封装（绑定工作空间与 Scope 校验）
// ============================================================================

function issueScopedToken(params = {}, opts = {}) {
  const workspace = resolveWorkspaceContextReadOnly(opts);
  assertRestoreRecoveryCleanForStateDir('open-api.tokens.issue', workspace.stateDir);
  if (params.workspaceId) {
    assertWorkspaceHeaderOrTargetMatches(params.workspaceId, workspace);
  }
  const allowDraft = isDraftProposalEnabled(opts);
  const scopes = parseAndValidateScopes(params.scopes, { allowDraft });

  const ent = checkScopedEntitlement({
    channel: opts.channel || 'open_api',
    requiredScope: scopes.includes('run:backtest') ? 'run:backtest' : null,
    licenseStatus: opts.licenseStatus,
    stateDir: workspace.stateDir,
  });
  if (!ent.allowed) {
    throw openApiError(ent.statusCode || 402, ent.code || 'UPGRADE_REQUIRED', ent.error, {
      feature: ent.feature,
      requiredTier: ent.requiredTier,
    });
  }

  return issueApprovalGrant(
    {
      emailPrincipal: params.emailPrincipal,
      workspaceId: workspace.workspaceId,
      workspaceRoot: workspace.workspaceRoot,
      scopes,
      label: params.label,
      ttlSeconds: params.ttlSeconds,
      expiresAt: params.expiresAt,
      approvalState: params.approvalState,
      requiresOnlineApproval:
        typeof params.requiresOnlineApproval === 'boolean'
          ? params.requiresOnlineApproval
          : Boolean(opts.requireOnlineApproval ?? onlineEdition),
      metadata: params.metadata,
    },
    {
      stateDir: workspace.stateDir,
      storePath: opts.storePath,
      nowMs: opts.nowMs,
    }
  );
}

function listScopedTokens(opts = {}) {
  const workspace = resolveWorkspaceContextReadOnly(opts);
  return listApprovalGrants(
    {
      workspaceId: workspace.workspaceId,
      emailPrincipal: opts.emailPrincipal,
      includeRevoked: opts.includeRevoked,
    },
    {
      stateDir: workspace.stateDir,
      storePath: opts.storePath,
      nowMs: opts.nowMs,
    }
  );
}

function revokeScopedToken(tokenIdOrToken, reason = 'revoked_by_user', opts = {}) {
  clearApprovedGrantCache();
  const workspace = resolveWorkspaceContextReadOnly(opts);
  assertRestoreRecoveryCleanForStateDir('open-api.tokens.revoke', workspace.stateDir);
  const res = revokeApprovalGrant(tokenIdOrToken, reason, {
    stateDir: workspace.stateDir,
    storePath: opts.storePath,
    expectedWorkspaceId: workspace.workspaceId,
    nowMs: opts.nowMs,
  });
  clearApprovedGrantCache();
  return res;
}

module.exports = {
  clearApprovedGrantCache,
  OPEN_API_SCOPES,
  BASE_SCOPES,
  SCOPE_METADATA,
  APPROVAL_STATES,
  DEFAULT_BACKTEST_QUOTA,
  KNOWN_UNIVERSE_MIN_SYMBOL_COUNTS,
  MARKET_WIDE_UNIVERSE_IDS,
  ALLOWED_DRAFT_PROPOSAL_TYPES,
  openApiError,
  resolveQuotaLedgerPathReadOnly,
  readQuotaLedgerReadOnly,
  assertRestoreRecoveryCleanForStateDir,
  isTruthyFlag,
  isDraftProposalEnabled,
  parseAndValidateScopes,
  resolveWorkspaceContextReadOnly,
  normalizeWorkspaceIdOrRoot,
  assertWorkspaceHeaderOrTargetMatches,
  extractBacktestArchiveOwnership,
  isBacktestArchiveOwnedByWorkspace,
  assertBacktestArchiveWorkspaceOwnership,
  bindBacktestSpecWorkspace,
  writeBacktestWorkspaceOwnerMarker,
  resolveBacktestQuotaConfig,
  createBacktestQuotaGuard,
  resolveReadOnlyLicenseStatus,
  checkScopedEntitlement,
  authorizeScopedAccess,
  listPendingDraftProposals,
  withDraftLock,
  submitPendingDraftProposal,
  issueScopedToken,
  listScopedTokens,
  revokeScopedToken,
  extractBearerTokenFromReq,
};
