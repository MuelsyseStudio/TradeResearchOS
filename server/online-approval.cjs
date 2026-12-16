'use strict';
/**
 * Local-only scoped token store for TradeResearchOS Open API / Stdio MCP / srw CLI.
 * Zero cloud auth, zero telemetry, zero directory creation on read paths.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('./lru-cache.cjs');

const APPROVAL_STATES = Object.freeze([
  'approved',
  'unauthenticated',
  'pending',
  'revoked',
  'service_unavailable',
]);
const STORE_FILENAME = 'online-approval-grants.local.json';
const TOKEN_PREFIX = 'srw_oa_';
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
const MAX_TTL_SECONDS = 90 * 24 * 60 * 60;

let storeMutationSeq = 0;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length || a.length % 2 !== 0) {
    return false;
  }
  try {
    const ba = Buffer.from(a, 'hex');
    const bb = Buffer.from(b, 'hex');
    return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function resolveApprovalStateDir(opts = {}) {
  if (opts && typeof opts.stateDir === 'string' && opts.stateDir.trim()) {
    return path.resolve(opts.stateDir.trim());
  }
  if (process.env.SRW_STATE_DIR && process.env.SRW_STATE_DIR.trim()) {
    return path.resolve(process.env.SRW_STATE_DIR.trim());
  }
  if (process.env.SRW_DATA_DIR && process.env.SRW_DATA_DIR.trim()) {
    return path.resolve(process.env.SRW_DATA_DIR.trim());
  }
  return require('./app-paths.cjs').resolveStateDirNoCreate();
}

function resolveApprovalStorePath(opts = {}) {
  if (opts && typeof opts.storePath === 'string' && opts.storePath.trim()) {
    return path.resolve(opts.storePath.trim());
  }
  return path.join(resolveApprovalStateDir(opts), STORE_FILENAME);
}

function extractBearerTokenFromReq(req) {
  const raw = req?.headers?.authorization || req?.headers?.Authorization || '';
  const auth = Array.isArray(raw) ? String(raw[0] || '') : String(raw || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function readStoreReadOnly(opts = {}) {
  const storePath = resolveApprovalStorePath(opts);
  if (!fs.existsSync(storePath)) {
    return { version: 1, grants: [], corrupted: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.grants)) {
      return { version: 1, grants: [], corrupted: true };
    }
    return { ...parsed, corrupted: false };
  } catch {
    return { version: 1, grants: [], corrupted: true };
  }
}

function toSafeGrantView(g, nowMs = Date.now()) {
  const expMs = Date.parse(g.expiresAt || '');
  return {
    tokenId: g.tokenId,
    tokenPrefix: g.tokenPrefix,
    emailPrincipal: g.emailPrincipal || 'local@workbench.local',
    workspaceId: g.workspaceId,
    workspaceRoot: g.workspaceRoot || null,
    scopes: Array.isArray(g.scopes) ? [...g.scopes] : [],
    label: g.label || '',
    issuedAt: g.issuedAt,
    expiresAt: g.expiresAt,
    revokedAt: g.revokedAt || null,
    revokedReason: g.revokedReason || null,
    approvalState: g.revokedAt ? 'revoked' : g.approvalState || 'approved',
    requiresOnlineApproval: false,
    expired: Number.isFinite(expMs) ? expMs <= nowMs : true,
  };
}

function buildDenial(statusCode, code, approvalState, error, extra = {}) {
  return { ok: false, allowed: false, statusCode, code, approvalState, error, ...extra };
}

function issueApprovalGrant(params = {}, opts = {}) {
  const workspaceId = String(params.workspaceId || '').trim();
  if (!workspaceId) {
    throw Object.assign(new Error('签发访问令牌必须绑定 workspaceId'), { statusCode: 400, code: 'INVALID_WORKSPACE_ID' });
  }
  const scopes = Array.isArray(params.scopes)
    ? [...new Set(params.scopes.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];
  if (scopes.length === 0) {
    throw Object.assign(new Error('至少需要 1 个有效权限范围 (scopes)'), { statusCode: 400, code: 'INVALID_SCOPES' });
  }
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const ttlSec = Math.max(10, Math.min(MAX_TTL_SECONDS, Number(params.ttlSeconds) || DEFAULT_TTL_SECONDS));
  const issuedAt = new Date(nowMs).toISOString();
  let expiresAtMs = nowMs + ttlSec * 1000;
  if (params.expiresAt !== undefined && params.expiresAt !== null && params.expiresAt !== '') {
    const parsed = Date.parse(String(params.expiresAt));
    if (!Number.isFinite(parsed) || parsed <= nowMs) {
      throw Object.assign(new Error('expiresAt 必须是晚于当前时间的有效日期'), {
        statusCode: 400,
        code: 'INVALID_EXPIRES_AT',
      });
    }
    expiresAtMs = Math.min(parsed, nowMs + MAX_TTL_SECONDS * 1000);
  }
  const expiresAt = new Date(expiresAtMs).toISOString();

  const rawToken = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const tokenId = 'oat_' + crypto.randomBytes(12).toString('hex');
  const record = {
    tokenId,
    tokenPrefix: rawToken.slice(0, 14),
    tokenHash: sha256Hex(rawToken),
    emailPrincipal: String(params.emailPrincipal || 'local@workbench.local').trim() || 'local@workbench.local',
    workspaceId,
    workspaceRoot: params.workspaceRoot ? path.resolve(String(params.workspaceRoot)) : null,
    scopes,
    label: String(params.label || '').trim().slice(0, 120),
    issuedAt,
    expiresAt,
    revokedAt: null,
    revokedReason: null,
    approvalState: 'approved',
    requiresOnlineApproval: false,
  };

  const storePath = resolveApprovalStorePath(opts);
  const existing = readStoreReadOnly(opts);
  const grants = Array.isArray(existing.grants) ? [...existing.grants, record].slice(-512) : [record];
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  atomicWriteFileSync(
    storePath,
    JSON.stringify({ version: 1, updatedAt: issuedAt, grants }, null, 2) + '\n',
    'utf8',
    { mode: 0o600 }
  );
  storeMutationSeq += 1;

  return { ok: true, token: rawToken, grant: toSafeGrantView(record, nowMs) };
}

function listApprovalGrants(filter = {}, opts = {}) {
  const store = readStoreReadOnly(opts);
  if (store.corrupted) {
    throw Object.assign(new Error('本机令牌存储读取异常'), { statusCode: 503, code: 'APPROVAL_SERVICE_UNAVAILABLE' });
  }
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const wsFilter = filter?.workspaceId ? String(filter.workspaceId).trim() : '';
  const includeRevoked = filter?.includeRevoked !== false;
  const grants = store.grants
    .filter((g) => {
      if (!g || typeof g !== 'object') return false;
      if (wsFilter && g.workspaceId !== wsFilter) return false;
      if (!includeRevoked && (g.revokedAt || g.approvalState === 'revoked')) return false;
      return true;
    })
    .map((g) => toSafeGrantView(g, nowMs));
  return { ok: true, grants };
}

function revokeApprovalGrant(tokenIdOrToken, reason = 'revoked_by_user', opts = {}) {
  const key = String(tokenIdOrToken || '').trim();
  const storePath = resolveApprovalStorePath(opts);
  const store = readStoreReadOnly(opts);
  if (store.corrupted) {
    throw Object.assign(new Error('本机令牌存储读取异常'), { statusCode: 503, code: 'APPROVAL_SERVICE_UNAVAILABLE' });
  }
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const keyHash = key ? sha256Hex(key) : '';
  const idx = store.grants.findIndex(
    (g) => g && (g.tokenId === key || (keyHash && timingSafeHexEqual(g.tokenHash, keyHash)))
  );
  if (idx === -1) {
    throw Object.assign(new Error('未找到目标令牌'), { statusCode: 404, code: 'TOKEN_NOT_FOUND' });
  }
  const target = store.grants[idx];
  if (opts.expectedWorkspaceId && target.workspaceId !== String(opts.expectedWorkspaceId).trim()) {
    throw Object.assign(new Error('禁止跨工作区撤销令牌'), { statusCode: 403, code: 'WORKSPACE_MISMATCH' });
  }
  const nowIso = new Date(nowMs).toISOString();
  target.revokedAt = target.revokedAt || nowIso;
  target.revokedReason = String(reason || 'revoked_by_user');
  target.approvalState = 'revoked';
  atomicWriteFileSync(
    storePath,
    JSON.stringify({ version: 1, updatedAt: nowIso, grants: store.grants }, null, 2) + '\n',
    'utf8',
    { mode: 0o600 }
  );
  storeMutationSeq += 1;
  return { ok: true, grant: toSafeGrantView(target, nowMs) };
}

function verifyApprovalGrantSync(rawToken, opts = {}) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token) {
    return buildDenial(401, 'APPROVAL_UNAUTHENTICATED', 'unauthenticated', '缺少有效的访问令牌');
  }
  const store = readStoreReadOnly(opts);
  if (store.corrupted) {
    return buildDenial(503, 'APPROVAL_SERVICE_UNAVAILABLE', 'service_unavailable', '本机令牌存储读取异常');
  }
  const hash = sha256Hex(token);
  const matched = store.grants.find((g) => g && typeof g.tokenHash === 'string' && timingSafeHexEqual(g.tokenHash, hash));
  if (!matched) {
    return buildDenial(401, 'APPROVAL_UNAUTHENTICATED', 'unauthenticated', '访问令牌无效或未签发');
  }
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const baseMeta = { tokenId: matched.tokenId, emailPrincipal: matched.emailPrincipal, workspaceId: matched.workspaceId };
  if (matched.revokedAt || matched.approvalState === 'revoked') {
    return buildDenial(403, 'APPROVAL_REVOKED', 'revoked', '访问令牌已撤销', baseMeta);
  }
  const expMs = Date.parse(matched.expiresAt || '');
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return buildDenial(401, 'APPROVAL_TOKEN_EXPIRED', 'unauthenticated', '访问令牌已过期，请重新签发', baseMeta);
  }
  if (opts.workspaceId && matched.workspaceId !== String(opts.workspaceId).trim()) {
    return buildDenial(403, 'WORKSPACE_MISMATCH', 'approved', '访问令牌绑定工作空间与目标工作空间不匹配', baseMeta);
  }
  if (opts.requiredScope) {
    const scopes = Array.isArray(matched.scopes) ? matched.scopes : [];
    if (!scopes.includes(opts.requiredScope)) {
      return buildDenial(403, 'INSUFFICIENT_SCOPE', 'approved', '访问令牌缺少所需权限范围: ' + opts.requiredScope, baseMeta);
    }
  }
  return {
    ok: true,
    allowed: true,
    statusCode: 200,
    code: 'OK',
    approvalState: 'approved',
    grant: toSafeGrantView(matched, nowMs),
  };
}

async function verifyApprovalGrant(rawToken, opts = {}) {
  return verifyApprovalGrantSync(rawToken, opts);
}

module.exports = {
  onlineEdition: false,
  bakedUrl: '',
  bakedProject: '',
  APPROVAL_STATES,
  resolveApprovalStateDir,
  resolveApprovalStorePath,
  getApprovalStoreMutationSeq: () => storeMutationSeq,
  createOnlineApprovalGate: () => null,
  issueApprovalGrant,
  listApprovalGrants,
  revokeApprovalGrant,
  verifyApprovalGrantSync,
  verifyApprovalGrant,
  extractBearerTokenFromReq,
};
