'use strict';

/**
 * 多卷全量备份导出与流式二进制分卷还原 HTTP 路由模块
 *
 * 挂载路径：
 * - POST   /api/backups/volumes/export-session
 * - GET    /api/backups/volumes/export-session/:sessionId/:volumeIndex
 * - POST   /api/backups/volumes/restore-session
 * - PUT    /api/backups/volumes/restore-session/:sessionId/upload
 * - POST   /api/backups/volumes/restore-session/:sessionId/preview
 * - POST   /api/backups/volumes/restore-session/:sessionId/commit
 * - DELETE /api/backups/volumes/restore-session/:sessionId
 */

const fs = require('node:fs');
const path = require('node:path');
const { getActiveProjectRootReadOnly } = require('../app-paths.cjs');
const { appendAuditLog } = require('../audit-trail.cjs');
const {
  createMultiVolumeExportSession,
  getMultiVolumeExportFile,
  createRestoreSession,
  uploadRestoreVolumeStream,
  previewRestoreSession,
  commitRestoreSession,
  deleteRestoreSession,
  getRestoreRecoveryStateReadOnly,
  assertRestoreRecoveryClean,
  retryFailedRestoreRecovery,
} = require('../backup-zip-service.cjs');

const PREFIX = '/api/backups/volumes';
const RECOVERY_ALT_PREFIX = '/api/backups/recovery';
const MAX_CONTROL_JSON_BYTES = 2 * 1024 * 1024;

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

async function defaultReadJsonBody(req, maxBytes = MAX_CONTROL_JSON_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || MAX_CONTROL_JSON_BYTES);
  let total = 0;
  let exceeded = false;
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
  if (exceeded) {
    throw Object.assign(new Error('请求体超过大小限制'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE', publicError: true });
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('请求体须为合法 JSON 对象'), { statusCode: 400, code: 'INVALID_JSON', publicError: true });
  }
}

function decodeHeaderValue(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

function assertWorkspaceHeaderMatchesActive(req) {
  const headerWs = decodeHeaderValue(req?.headers?.['x-srw-workspace']);
  if (!headerWs) return;
  const activeWs = path.resolve(getActiveProjectRootReadOnly());
  if (path.resolve(headerWs).toLowerCase() !== activeWs.toLowerCase()) {
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期备份操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
      publicError: true,
    });
  }
}

function fallbackSafeAppendAuditLog(payload) {
  try {
    appendAuditLog(payload);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || '审计记录写入失败' };
  }
}

function sendBackupRouteError(res, sendJson, req, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const code = err?.code || (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR');
  const message =
    err?.publicError || err?.backupError || status === 413
      ? err.message
      : '处理分卷备份请求失败';
  sendJson(
    res,
    status,
    {
      ok: false,
      code,
      error: message,
      ...(err?.rollbackStatus ? { rollbackStatus: err.rollbackStatus } : {}),
      ...(err?.txId ? { txId: err.txId } : {}),
      ...(err?.missingVolumes ? { missingVolumes: err.missingVolumes } : {}),
      ...(err?.preRestoreBackupId ? { preRestoreBackupId: err.preRestoreBackupId } : {}),
      ...(err?.recovery ? { recovery: err.recovery } : {}),
    },
    req
  );
}

/**
 * 处理 /api/backups/volumes/* 路由
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   pathname?: string,
 *   parsedUrl?: URL,
 *   readJsonBody?: Function,
 *   sendJson?: Function,
 *   buildCorsHeaders?: Function,
 *   safeAppendAuditLog?: Function,
 *   onWorkspaceRestored?: Function,
 *   maxVolumeBytes?: number,
 *   maxUploadVolumeBytes?: number,
 * }} ctx
 * @returns {Promise<boolean>}
 */
async function handleBackupVolumeRoutes(req, res, ctx = {}) {
  const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = ctx.pathname || parsedUrl.pathname;
  const isAltRecoveryPath = pathname === RECOVERY_ALT_PREFIX + '/status' || pathname === RECOVERY_ALT_PREFIX + '/retry';
  if (!isAltRecoveryPath && pathname !== PREFIX && !pathname.startsWith(PREFIX + '/')) return false;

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
              throw Object.assign(new Error(err.message || '请求体超过大小限制'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE', publicError: true });
            }
            throw Object.assign(new Error(err?.message || '无效的 JSON 请求体'), { statusCode: 400, code: 'INVALID_JSON', publicError: true });
          }
        }
      : defaultReadJsonBody;
  const auditFn = typeof ctx.safeAppendAuditLog === 'function' ? ctx.safeAppendAuditLog : fallbackSafeAppendAuditLog;

  const capacityLimits = {
    maxEntries: ctx.maxEntries,
    maxTotalUncompressedBytes: ctx.maxTotalUncompressedBytes,
    maxEntryUncompressedBytes: ctx.maxEntryUncompressedBytes,
    maxVolumeManifestBytes: ctx.maxVolumeManifestBytes,
  };
  const method = String(req.method || 'GET').toUpperCase();
  const subPath = isAltRecoveryPath
    ? pathname === RECOVERY_ALT_PREFIX + '/status'
      ? '/recovery-status'
      : '/recovery-retry'
    : pathname.slice(PREFIX.length);

  try {
    assertWorkspaceHeaderMatchesActive(req);

    // 0A. GET /api/backups/volumes/recovery-status (also /api/backups/recovery/status)
    if (method === 'GET' && subPath === '/recovery-status') {
      const recovery = getRestoreRecoveryStateReadOnly();
      sendJson(res, 200, { ok: true, degraded: Boolean(recovery.degraded), recovery }, req);
      return true;
    }

    // 0B. POST /api/backups/volumes/recovery-retry (also /api/backups/recovery/retry)
    if (method === 'POST' && subPath === '/recovery-retry') {
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      if (confirmHdr !== 'backup-recovery-retry') {
        sendJson(
          res,
          403,
          {
            ok: false,
            code: 'CONFIRM_HEADER_REQUIRED',
            error: '缺少本机备份恢复重试确认头 X-SRW-Local-Confirm: backup-recovery-retry',
          },
          req
        );
        return true;
      }
      const body = await readBody(req, MAX_CONTROL_JSON_BYTES);
      const out = retryFailedRestoreRecovery({
        mode: body?.mode || 'retry_rollback',
        backupId: body?.backupId || null,
      });
      if (out?.recovered && typeof ctx.onWorkspaceRestored === 'function') {
        try {
          ctx.onWorkspaceRestored(out);
        } catch {
          // non-fatal
        }
      }
      const aud = auditFn({
        category: 'backup_restore',
        action: 'backups.volumes.recovery_retry',
        summary: out?.recovered
          ? `恢复自救重试成功，已回滚未完成分卷事务 ${out.txId || ''}`
          : '执行恢复自救检查（当前无未完成分卷事务）',
        targetIds: out?.txId ? [out.txId] : [],
        backupId: out?.preRestoreBackupId || null,
      });
      sendJson(
        res,
        200,
        {
          ...out,
          degraded: Boolean(out?.recovery?.degraded),
          auditRecorded: Boolean(aud?.ok),
          ...(aud?.error ? { auditError: aud.error } : {}),
        },
        req
      );
      return true;
    }

    assertRestoreRecoveryClean('backups.volumes');

    // 1. POST /api/backups/volumes/export-session
    if (method === 'POST' && subPath === '/export-session') {
      const body = await readBody(req, MAX_CONTROL_JSON_BYTES);
      assertRestoreRecoveryClean('backups.volumes.exportSession');
      const out = createMultiVolumeExportSession({
        maxVolumeBytes: body?.maxVolumeBytes ?? ctx.maxVolumeBytes,
        ...capacityLimits,
      });
      sendJson(res, 200, out, req);
      return true;
    }

    // 2. GET /api/backups/volumes/export-session/:sessionId/:volumeIndex
    const exportGetMatch = /^\/export-session\/([^/]+)\/(\d+)$/.exec(subPath);
    if (method === 'GET' && exportGetMatch) {
      const sessionId = decodeURIComponent(exportGetMatch[1]);
      const volumeIndex = Number(exportGetMatch[2]);
      const vol = getMultiVolumeExportFile(sessionId, volumeIndex);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${vol.fileName}"`,
        'Content-Length': String(vol.byteLength),
        'X-SRW-Volume-Sha256': vol.sha256,
        'Cache-Control': 'no-store',
        ...corsFn(req),
      });
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(vol.filePath);
        rs.on('error', reject);
        res.on('close', resolve);
        res.on('finish', resolve);
        rs.pipe(res);
      });
      return true;
    }

    // 3. POST /api/backups/volumes/restore-session
    if (method === 'POST' && subPath === '/restore-session') {
      const out = createRestoreSession();
      sendJson(res, 200, out, req);
      return true;
    }

    // 4. PUT /api/backups/volumes/restore-session/:sessionId/upload (raw binary stream)
    const uploadMatch = /^\/restore-session\/([^/]+)\/upload$/.exec(subPath);
    if (method === 'PUT' && uploadMatch) {
      const sessionId = decodeURIComponent(uploadMatch[1]);
      const headerName = decodeHeaderValue(req.headers?.['x-srw-file-name']);
      const queryName = String(parsedUrl.searchParams.get('fileName') || '').trim();
      const fileName = headerName || queryName || 'volume.zip';
      const out = await uploadRestoreVolumeStream(sessionId, req, {
        fileName,
        maxUploadVolumeBytes: ctx.maxUploadVolumeBytes,
        ...capacityLimits,
      });
      assertRestoreRecoveryClean('backups.volumes.upload');
      sendJson(res, 200, out, req);
      return true;
    }

    // 5. POST /api/backups/volumes/restore-session/:sessionId/preview
    const previewMatch = /^\/restore-session\/([^/]+)\/preview$/.exec(subPath);
    if (method === 'POST' && previewMatch) {
      const sessionId = decodeURIComponent(previewMatch[1]);
      const body = await readBody(req, MAX_CONTROL_JSON_BYTES);
      assertRestoreRecoveryClean('backups.volumes.preview');
      const out = previewRestoreSession(sessionId, {
        allowCrossWorkspace: body?.allowCrossWorkspace === true,
        expectedVolumeChecksums: body?.expectedVolumeChecksums || null,
        ...capacityLimits,
      });
      sendJson(res, 200, out, req);
      return true;
    }

    // 6. POST /api/backups/volumes/restore-session/:sessionId/commit
    const commitMatch = /^\/restore-session\/([^/]+)\/commit$/.exec(subPath);
    if (method === 'POST' && commitMatch) {
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      if (confirmHdr !== 'backup-zip-restore') {
        sendJson(
          res,
          403,
          { ok: false, code: 'CONFIRM_HEADER_REQUIRED', error: '缺少本机备份还原确认头 X-SRW-Local-Confirm: backup-zip-restore' },
          req
        );
        return true;
      }
      const sessionId = decodeURIComponent(commitMatch[1]);
      const body = await readBody(req, MAX_CONTROL_JSON_BYTES);
      assertRestoreRecoveryClean('backups.volumes.commit');
      const out = commitRestoreSession(sessionId, {
        expectedToken: body?.expectedToken,
        allowCrossWorkspace: body?.allowCrossWorkspace === true,
      });
      if (typeof ctx.onWorkspaceRestored === 'function') {
        try {
          ctx.onWorkspaceRestored(out);
        } catch {
          // non-fatal
        }
      }
      const aud = auditFn({
        category: 'backup_restore',
        action: 'backups.volumes.commit',
        summary: `从多卷备份还原 ${out.restoredMarkdown.length} 份三库、${out.restoredState.length} 份状态与 ${out.restoredEvidenceSnapshots.length} 份证据快照（${out.restoredEvidenceBlobs.length} 份图片）`,
        targetIds: [
          ...out.restoredMarkdown,
          ...out.restoredState,
          ...out.restoredEvidenceSnapshots,
        ],
        backupId: out.preRestoreBackupId,
      });
      sendJson(
        res,
        200,
        {
          ...out,
          auditRecorded: Boolean(aud?.ok),
          ...(aud?.error ? { auditError: aud.error } : {}),
        },
        req
      );
      return true;
    }

    // 7. DELETE /api/backups/volumes/restore-session/:sessionId
    const deleteMatch = /^\/restore-session\/([^/]+)$/.exec(subPath);
    if (method === 'DELETE' && deleteMatch) {
      const sessionId = decodeURIComponent(deleteMatch[1]);
      const out = deleteRestoreSession(sessionId);
      sendJson(res, 200, out, req);
      return true;
    }

    return false;
  } catch (err) {
    sendBackupRouteError(res, sendJson, req, err);
    return true;
  }
}

module.exports = {
  handleBackupVolumeRoutes,
};
