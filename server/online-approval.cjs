'use strict';
const path = require('node:path');

const APPROVAL_STATES = Object.freeze([
  'approved',
  'unauthenticated',
  'pending',
  'revoked',
  'service_unavailable',
]);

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
  return path.join(resolveApprovalStateDir(opts), 'online-approval-grants.local.json');
}

function extractBearerTokenFromReq(req) {
  const raw = req?.headers?.authorization || req?.headers?.Authorization || '';
  const auth = Array.isArray(raw) ? String(raw[0] || '') : String(raw || '');
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

module.exports = {
  onlineEdition: false,
  bakedUrl: '',
  bakedProject: '',
  APPROVAL_STATES,
  resolveApprovalStateDir,
  resolveApprovalStorePath,
  getApprovalStoreMutationSeq: () => 0,
  createOnlineApprovalGate: () => null,
  issueApprovalGrant: () => {
    throw Object.assign(new Error('Online approval is disabled in TradeResearchOS open-source edition'), {
      statusCode: 403,
      code: 'ONLINE_APPROVAL_DISABLED',
    });
  },
  listApprovalGrants: () => ({ ok: true, grants: [] }),
  revokeApprovalGrant: () => ({
    ok: false,
    code: 'ONLINE_APPROVAL_DISABLED',
    error: 'Online approval is disabled in TradeResearchOS open-source edition',
  }),
  verifyApprovalGrant: () => ({
    ok: false,
    state: 'unauthenticated',
    reason: 'online_approval_disabled',
  }),
  extractBearerTokenFromReq,
};
