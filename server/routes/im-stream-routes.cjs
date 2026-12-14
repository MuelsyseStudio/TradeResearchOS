'use strict';

/**
 * 飞书 Stream 个人投研桥接器 HTTP 路由模块（Phase 3 Lane A-2 · D3 / P0-6d）
 *
 * 挂载路径：
 * - GET  /api/im-stream/status
 * - GET  /api/im-stream/config            （严格脱敏，永不返回明文 appSecret）
 * - POST /api/im-stream/config            （AES-256-GCM 静态加密，返回严格脱敏视图）
 * - POST /api/im-stream/recover           （手动触发 pending 投递崩溃恢复）
 * - POST /api/im-stream/preview-card      （渲染投研卡片长图 SVG / PNG 预览）
 * - GET  /api/im-stream/proposals         （只读查看待审草稿提案队列）
 * - POST /api/im-stream/approve | /commit | /proposals/:id/approve（硬拒绝 403 IM_WRITE_APPROVE_FORBIDDEN）
 *
 * 导出双适配接口，兼容 `server/index.cjs`（原生 `node:http`）与 Express 风格路由器：
 * - `handleImStreamRoutes(req, res, ctx)`
 * - `registerImStreamRoutes(app, deps)`
 */

const { checkFeatureEntitlement } = require('../entitlement-guard.cjs');
const { assertRestoreRecoveryClean } = require('../backup-zip-service.cjs');
const { getSharedImStreamBridge, bridgeError } = require('../im-stream-bridge.cjs');
const { renderResearchCard } = require('../card-image-renderer.cjs');

const PREFIX = '/api/im-stream';
const IM_STREAM_FEATURE_KEY = 'im_stream_bot';
const MAX_IM_BODY_BYTES = 512 * 1024;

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

async function defaultReadJsonBody(req, maxBytes = MAX_IM_BODY_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || MAX_IM_BODY_BYTES);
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
  if (exceeded) {
    throw bridgeError(413, 'PAYLOAD_TOO_LARGE', 'IM Stream 请求体超过大小限制');
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object');
    }
    return parsed;
  } catch {
    throw bridgeError(400, 'INVALID_JSON', '请求体须为合法 JSON 对象');
  }
}

function sendRouteError(res, sendJson, req, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const code = err?.code || (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR');
  const message =
    err?.publicError || err?.backupError || status === 413 || status === 403 || status === 400 || status === 503
      ? err.message
      : '处理 IM Stream 请求失败';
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

function createImStreamRouteHandlers(deps = {}) {
  function resolveGuards(ctx = {}) {
    const entitlementFn =
      typeof ctx.checkFeatureEntitlement === 'function'
        ? ctx.checkFeatureEntitlement
        : (typeof deps.checkFeatureEntitlement === 'function' ? deps.checkFeatureEntitlement : checkFeatureEntitlement);
    const restoreFn =
      typeof ctx.assertRestoreRecoveryClean === 'function'
        ? ctx.assertRestoreRecoveryClean
        : (typeof deps.assertRestoreRecoveryClean === 'function'
            ? deps.assertRestoreRecoveryClean
            : assertRestoreRecoveryClean);
    const featureKey = String(ctx.featureKey || deps.featureKey || IM_STREAM_FEATURE_KEY);
    return { entitlementFn, restoreFn, featureKey };
  }

  function resolveHelpers(ctx = {}) {
    const corsFn =
      typeof ctx.buildCorsHeaders === 'function'
        ? ctx.buildCorsHeaders
        : (typeof deps.buildCorsHeaders === 'function' ? deps.buildCorsHeaders : defaultBuildCorsHeaders);
    const sendJson =
      typeof ctx.sendJson === 'function'
        ? (r, status, payload, request) => ctx.sendJson(r, status, payload, request)
        : (typeof deps.sendJson === 'function'
            ? (r, status, payload, request) => deps.sendJson(r, status, payload, request)
            : (r, status, payload, request) => defaultSendJson(r, status, payload, request, corsFn));
    const readBody =
      typeof ctx.readJsonBody === 'function'
        ? async (r, maxBytes) => {
            try {
              const b = await ctx.readJsonBody(r, maxBytes);
              if (b == null) return {};
              if (typeof b !== 'object' || Array.isArray(b)) {
                throw bridgeError(400, 'INVALID_JSON', '请求体须为合法 JSON 对象');
              }
              return b;
            } catch (err) {
              if (err?.code === 'WORKSPACE_RECOVERY_REQUIRED' || err?.statusCode === 503) throw err;
              if (err?.statusCode === 413 || /超过.*限制|too large/i.test(String(err?.message || ''))) {
                throw bridgeError(413, 'PAYLOAD_TOO_LARGE', err.message || '请求体超过大小限制');
              }
              if (err?.statusCode) throw err;
              throw bridgeError(400, 'INVALID_JSON', err?.message || '无效的 JSON 请求体');
            }
          }
        : defaultReadJsonBody;
    return { corsFn, sendJson, readBody };
  }

  function resolveBridge(ctx = {}, restoreFn) {
    if (ctx.bridge) return ctx.bridge;
    if (deps.bridge) return deps.bridge;
    return getSharedImStreamBridge({
      stateDir: ctx.stateDir || deps.stateDir || null,
      feishuClient: ctx.feishuClient || deps.feishuClient || null,
      transportFactory: ctx.transportFactory || deps.transportFactory || null,
      fetchImpl: ctx.fetchImpl || deps.fetchImpl || null,
      nowFn: ctx.nowFn || deps.nowFn || null,
      commandHandlers: ctx.commandHandlers || deps.commandHandlers || null,
      services: ctx.services || deps.services || null,
      auditLogger: ctx.auditLogger || deps.auditLogger || null,
      assertRestoreRecoveryClean: restoreFn,
    });
  }

  function enforceRequestGuards(res, req, sendJson, ctx, operationLabel) {
    const { entitlementFn, restoreFn, featureKey } = resolveGuards(ctx);
    const denied = entitlementFn(featureKey);
    if (denied) {
      const status = denied.code === 'UNKNOWN_ENTITLEMENT_KEY' ? 403 : 402;
      sendJson(res, status, denied, req);
      return { ok: false, restoreFn };
    }
    restoreFn(operationLabel);
    return { ok: true, restoreFn };
  }

  async function handleStatus(req, res, ctx = {}) {
    const { sendJson } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.status');
      if (!guard.ok) return;
      const bridge = resolveBridge(ctx, guard.restoreFn);
      sendJson(res, 200, bridge.getStatus(), req);
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handleGetConfig(req, res, ctx = {}) {
    const { sendJson } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.config.get');
      if (!guard.ok) return;
      const bridge = resolveBridge(ctx, guard.restoreFn);
      sendJson(res, 200, { ok: true, ...bridge.getConfig() }, req);
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handleSaveConfig(req, res, ctx = {}) {
    const { sendJson, readBody } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.config.save');
      if (!guard.ok) return;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body
          : await readBody(req, MAX_IM_BODY_BYTES);
      guard.restoreFn('im-stream.config.save.commit');
      const bridge = resolveBridge(ctx, guard.restoreFn);
      const saved = bridge.saveConfig(body);
      const lifecycle = await bridge.syncStreamLifecycle({
        autoReconnect: ctx.autoReconnect ?? deps.autoReconnect ?? true,
        wsUrl: ctx.wsUrl || deps.wsUrl || '',
        transportFactory: ctx.transportFactory || deps.transportFactory || undefined,
        feishuClient: ctx.feishuClient || deps.feishuClient || undefined,
      });
      sendJson(res, 200, { ok: true, ...saved, stream: bridge.getStatus().stream, lifecycle }, req);
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handleRecover(req, res, ctx = {}) {
    const { sendJson, readBody } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.recover');
      if (!guard.ok) return;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body
          : await readBody(req, MAX_IM_BODY_BYTES);
      guard.restoreFn('im-stream.recover.commit');
      const bridge = resolveBridge(ctx, guard.restoreFn);
      const recoverOpts = {};
      // P1-8 安全红线：HTTP 参数仅允许收紧确认窗口，绝不可延长首次投递持久化的 confirmDeadlineMs
      if (Number.isFinite(Number(body?.confirmWindowMs)) && Number(body.confirmWindowMs) > 0) {
        recoverOpts.confirmWindowMs = Math.round(Number(body.confirmWindowMs));
      }
      if (Number.isFinite(Number(ctx.nowMs))) {
        recoverOpts.nowMs = Number(ctx.nowMs);
      }
      if (ctx.feishuClient || deps.feishuClient) {
        recoverOpts.feishuClient = ctx.feishuClient || deps.feishuClient;
      }
      const result = await bridge.recoverPendingDeliveries(recoverOpts);
      sendJson(res, 200, result, req);
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handlePreviewCard(req, res, ctx = {}) {
    const { sendJson, readBody } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.preview-card');
      if (!guard.ok) return;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body
          : await readBody(req, MAX_IM_BODY_BYTES);
      const format = String(body?.format || 'svg').trim().toLowerCase() === 'png' ? 'png' : 'svg';
      const rendered = await renderResearchCard(body, {
        format,
        theme: body?.theme === 'dark' ? 'dark' : 'light',
        width: body?.width,
        allowSvgFallback: body?.allowSvgFallback !== false,
        svgToPng: ctx.svgToPng || deps.svgToPng,
      });
      sendJson(
        res,
        200,
        {
          ok: true,
          format: rendered.format,
          renderer: rendered.renderer || (rendered.format === 'svg' ? 'svg_vector' : 'unknown'),
          fontFamily: rendered.fontFamily || null,
          textLegible: rendered.textLegible !== false,
          ...(rendered.degradedFromPng
            ? {
                degradedFromPng: true,
                degradeReason: rendered.degradeReason || 'SYSTEM_FONT_RASTERIZER_UNAVAILABLE',
              }
            : {}),
          width: rendered.width,
          height: rendered.height,
          sha256: rendered.sha256,
          metrics: rendered.metrics,
          svg: rendered.svg,
          ...(rendered.pngBuffer
            ? {
                pngBase64: rendered.pngBuffer.toString('base64'),
                byteLength: rendered.byteLength,
              }
            : {}),
        },
        req
      );
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handleListProposals(req, res, ctx = {}) {
    const { sendJson } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.proposals.list');
      if (!guard.ok) return;
      const bridge = resolveBridge(ctx, guard.restoreFn);
      const items = bridge.listProposals();
      sendJson(res, 200, { ok: true, total: items.length, items }, req);
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handleForbiddenApprove(req, res, ctx = {}) {
    const { sendJson } = resolveHelpers(ctx);
    try {
      const guard = enforceRequestGuards(res, req, sendJson, ctx, 'im-stream.approve.forbidden');
      if (!guard.ok) return;
      sendJson(
        res,
        403,
        {
          ok: false,
          code: 'IM_WRITE_APPROVE_FORBIDDEN',
          error: '飞书 IM Stream 严禁触发写库批准或提交操作，请在工作台本地 UI 人工核验后执行',
        },
        req
      );
    } catch (err) {
      sendRouteError(res, sendJson, req, err);
    }
  }

  async function handleImStreamRoutes(req, res, ctx = {}) {
    const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = ctx.pathname || parsedUrl.pathname;
    if (pathname !== PREFIX && !pathname.startsWith(PREFIX + '/')) return false;

    const method = String(req.method || 'GET').toUpperCase();
    const subPath = pathname.slice(PREFIX.length);
    const mergedCtx = { ...ctx, parsedUrl, pathname };

    if (method === 'GET' && subPath === '/status') {
      await handleStatus(req, res, mergedCtx);
      return true;
    }
    if (method === 'GET' && subPath === '/config') {
      await handleGetConfig(req, res, mergedCtx);
      return true;
    }
    if (method === 'POST' && subPath === '/config') {
      await handleSaveConfig(req, res, mergedCtx);
      return true;
    }
    if (method === 'POST' && subPath === '/recover') {
      await handleRecover(req, res, mergedCtx);
      return true;
    }
    if (method === 'POST' && subPath === '/preview-card') {
      await handlePreviewCard(req, res, mergedCtx);
      return true;
    }
    if (method === 'GET' && subPath === '/proposals') {
      await handleListProposals(req, res, mergedCtx);
      return true;
    }
    if (
      method === 'POST' &&
      (subPath === '/approve' ||
        subPath === '/commit' ||
        /^\/proposals\/[^/]+\/(?:approve|commit)$/.test(subPath))
    ) {
      await handleForbiddenApprove(req, res, mergedCtx);
      return true;
    }

    return false;
  }

  return {
    handleStatus,
    handleGetConfig,
    handleSaveConfig,
    handleRecover,
    handlePreviewCard,
    handleListProposals,
    handleForbiddenApprove,
    handleImStreamRoutes,
  };
}

/**
 * 注册 IM Stream 路由：
 * - 若传入 Express 风格 `app`（具备 `.get` / `.post`），直接挂载全部端点；
 * - 始终返回原生 `node:http` 处理器 `handleImStreamRoutes(req, res, ctx)` 供 `server/index.cjs` 调用。
 */
function registerImStreamRoutes(app, deps = {}) {
  const handlers = createImStreamRouteHandlers(deps);
  if (app && typeof app.get === 'function' && typeof app.post === 'function') {
    app.get(`${PREFIX}/status`, (req, res) => handlers.handleStatus(req, res, deps));
    app.get(`${PREFIX}/config`, (req, res) => handlers.handleGetConfig(req, res, deps));
    app.post(`${PREFIX}/config`, (req, res) => handlers.handleSaveConfig(req, res, deps));
    app.post(`${PREFIX}/recover`, (req, res) => handlers.handleRecover(req, res, deps));
    app.post(`${PREFIX}/preview-card`, (req, res) => handlers.handlePreviewCard(req, res, deps));
    app.get(`${PREFIX}/proposals`, (req, res) => handlers.handleListProposals(req, res, deps));
    app.post(`${PREFIX}/approve`, (req, res) => handlers.handleForbiddenApprove(req, res, deps));
    app.post(`${PREFIX}/commit`, (req, res) => handlers.handleForbiddenApprove(req, res, deps));
    app.post(`${PREFIX}/proposals/:id/approve`, (req, res) => handlers.handleForbiddenApprove(req, res, deps));
    app.post(`${PREFIX}/proposals/:id/commit`, (req, res) => handlers.handleForbiddenApprove(req, res, deps));
  }
  return handlers.handleImStreamRoutes;
}

const defaultHandlers = createImStreamRouteHandlers();

module.exports = {
  PREFIX,
  IM_STREAM_FEATURE_KEY,
  MAX_IM_BODY_BYTES,
  createImStreamRouteHandlers,
  registerImStreamRoutes,
  handleImStreamRoutes: defaultHandlers.handleImStreamRoutes,
};
