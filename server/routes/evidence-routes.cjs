'use strict';

/**
 * 证据快照不可变仓库 HTTP 路由模块
 *
 * 挂载路径：
 * - POST /api/evidence-snapshots
 * - GET  /api/evidence-snapshots?symbol=&month=&limit=
 * - GET  /api/evidence-snapshots/blobs/:sha256
 * - GET  /api/evidence-snapshots/:id
 */

const {
  evidenceError,
  assertExpectedWorkspace,
  getWorkspaceHashReadOnly,
  createEvidenceSnapshot,
  listEvidenceSnapshots,
  getEvidenceSnapshotById,
  getEvidenceBlobBySha256,
} = require('../evidence-snapshot-store.cjs');
const { assertRestoreRecoveryClean } = require('../backup-zip-service.cjs');

const PREFIX = '/api/evidence-snapshots';
const MAX_EVIDENCE_BODY_BYTES = 16 * 1024 * 1024;

function defaultBuildCorsHeaders() {
  return {};
}

function defaultSendJson(res, status, data, req = null, corsFn = defaultBuildCorsHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsFn(req),
  });
  res.end(body);
}

async function defaultReadJsonBody(req, maxBytes = MAX_EVIDENCE_BODY_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || MAX_EVIDENCE_BODY_BYTES);
  const declared = Number(req.headers?.['content-length']);
  let exceeded = Number.isFinite(declared) && declared > limit;
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    if (!exceeded) chunks.push(buf);
  }
  assertRestoreRecoveryClean('evidence.body');
  if (exceeded) {
    throw evidenceError(413, 'PAYLOAD_TOO_LARGE', `证据快照请求体超过 ${(limit / (1024 * 1024)).toFixed(0)} MiB 限制`);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw evidenceError(400, 'INVALID_JSON', '请求体须为合法 JSON 对象');
  }
}

function decodeHeaderWorkspace(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

function assertWorkspaceHeaderMatchesActive(req) {
  const headerWs = decodeHeaderWorkspace(req?.headers?.['x-srw-workspace']);
  return assertExpectedWorkspace({ expectedWorkspaceRoot: headerWs });
}

function sendEvidenceError(res, sendJson, req, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const code = err?.code || (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR');
  const message =
    err?.publicError || err?.evidenceError || err?.backupError || status === 413
      ? err.message
      : '处理证据快照请求失败';
  sendJson(
    res,
    status,
    {
      ok: false,
      code,
      error: message,
      ...(err?.rollbackStatus ? { rollbackStatus: err.rollbackStatus } : {}),
      ...(err?.txId ? { txId: err.txId } : {}),
      ...(err?.preRestoreBackupId ? { preRestoreBackupId: err.preRestoreBackupId } : {}),
      ...(err?.recovery ? { recovery: err.recovery } : {}),
    },
    req
  );
}

/**
 * 处理 /api/evidence-snapshots/* 路由
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{ pathname?: string, parsedUrl?: URL, readJsonBody?: Function, sendJson?: Function, buildCorsHeaders?: Function }} ctx
 * @returns {Promise<boolean>}
 */
async function handleEvidenceRoutes(req, res, ctx = {}) {
  const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = ctx.pathname || parsedUrl.pathname;
  if (pathname !== PREFIX && !pathname.startsWith(PREFIX + '/')) return false;

  const corsFn = typeof ctx.buildCorsHeaders === 'function' ? ctx.buildCorsHeaders : defaultBuildCorsHeaders;
  const sendJson =
    typeof ctx.sendJson === 'function'
      ? (r, status, payload, request) => ctx.sendJson(r, status, payload, request)
      : (r, status, payload, request) => defaultSendJson(r, status, payload, request, corsFn);
  const readBody =
    typeof ctx.readJsonBody === 'function'
      ? async (r, maxBytes) => {
          try {
            return await ctx.readJsonBody(r, maxBytes);
          } catch (err) {
            if (err?.code === 'WORKSPACE_RECOVERY_REQUIRED' || err?.statusCode === 503) {
              throw err;
            }
            if (err?.statusCode === 413 || /超过.*限制|too large/i.test(String(err?.message || ''))) {
              throw evidenceError(413, 'PAYLOAD_TOO_LARGE', err.message || '请求体超过大小限制');
            }
            throw evidenceError(400, 'INVALID_JSON', err?.message || '无效的 JSON 请求体');
          }
        }
      : defaultReadJsonBody;

  const method = String(req.method || 'GET').toUpperCase();
  const subPath = pathname.slice(PREFIX.length);

  try {
    const pinned = assertWorkspaceHeaderMatchesActive(req);
    assertRestoreRecoveryClean('evidence.http');

    // 1. POST /api/evidence-snapshots
    if (method === 'POST' && (subPath === '' || subPath === '/')) {
      const body = await readBody(req, MAX_EVIDENCE_BODY_BYTES);
      assertExpectedWorkspace(pinned);
      assertRestoreRecoveryClean('evidence.create');
      const out = createEvidenceSnapshot(body, pinned);
      sendJson(res, 201, out, req);
      return true;
    }

    // 2. GET /api/evidence-snapshots?symbol=&month=&limit=
    if (method === 'GET' && (subPath === '' || subPath === '/')) {
      const symbol = parsedUrl.searchParams.get('symbol') || '';
      const month = parsedUrl.searchParams.get('month') || '';
      const limit = parsedUrl.searchParams.get('limit') || '';
      const items = listEvidenceSnapshots({ symbol, month, limit });
      const workspaceHash = getWorkspaceHashReadOnly();
      sendJson(res, 200, { ok: true, workspaceHash, items }, req);
      return true;
    }

    // 3. GET /api/evidence-snapshots/blobs/:sha256 (must match BEFORE /:id)
    const blobMatch = /^\/blobs\/([^/]+)$/.exec(subPath);
    if (method === 'GET' && blobMatch) {
      let shaParam;
      try {
        shaParam = decodeURIComponent(blobMatch[1]);
      } catch {
        throw evidenceError(400, 'INVALID_BLOB_SHA256', '图片哈希格式无效');
      }
      const blob = getEvidenceBlobBySha256(shaParam);
      if (!blob) {
        sendJson(res, 404, { ok: false, code: 'BLOB_NOT_FOUND', error: '当前工作空间未找到该证据图片' }, req);
        return true;
      }
      res.writeHead(200, {
        'Content-Type': blob.mimeType || 'image/png',
        'Content-Length': String(blob.byteLength),
        'Cache-Control': 'immutable, max-age=31536000',
        'X-Content-Type-Options': 'nosniff',
        ...corsFn(req),
      });
      res.end(blob.buffer);
      return true;
    }

    // 4. GET /api/evidence-snapshots/:id
    const idMatch = /^\/([^/]+)$/.exec(subPath);
    if (method === 'GET' && idMatch) {
      let snapId;
      try {
        snapId = decodeURIComponent(idMatch[1]);
      } catch {
        throw evidenceError(400, 'INVALID_EVIDENCE_ID', '证据快照编号格式无效');
      }
      const found = getEvidenceSnapshotById(snapId);
      if (!found) {
        sendJson(res, 404, { ok: false, code: 'SNAPSHOT_NOT_FOUND', error: '当前工作空间未找到该证据快照' }, req);
        return true;
      }
      sendJson(res, 200, { ok: true, snapshot: found.snapshot, integrity: found.integrity, blobUrl: found.blobUrl }, req);
      return true;
    }

    return false;
  } catch (err) {
    sendEvidenceError(res, sendJson, req, err);
    return true;
  }
}

module.exports = {
  handleEvidenceRoutes,
  MAX_EVIDENCE_BODY_BYTES,
};
