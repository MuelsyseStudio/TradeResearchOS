'use strict';

/**
 * 自选本地覆盖查询 & 单标定点补数 HTTP 路由模块（Phase 2 Lane A-1）
 *
 * 挂载路径：
 * - GET  /api/watchlist/local-coverage?secids=...&freq=1d&refresh=0
 * - POST /api/quant/repair-symbol
 *
 * 导出双适配接口，兼容 `server/index.cjs`（原生 `node:http`）与 Express 风格路由器：
 * - `registerWatchlistCoverageRoutes(app, deps)`
 * - `handleWatchlistCoverageRoutes(req, res, ctx)`
 */

const { loadWatchlistConfig } = require('../watchlist-service.cjs');
const {
  getWatchlistLocalCoverage,
  startRepairSymbolJob,
  resolveReadOnlyDataDir,
  assertWorkspaceDataDirMatch,
  isRepairReplayBlocked,
} = require('../watchlist-coverage-service.cjs');

function parseOptionalBoolFlag(val) {
  if (val === true || val === 1) return true;
  if (val === false || val === 0) return false;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
  }
  return undefined;
}

/**
 * 对齐路由层与服务层的回放判定（Codex P2-1）：
 * 1. HTTP 回放请求头 (`x-srw-replaying` / `x-srw-replay-active` / `x-srw-replay` / `x-srw-asof-date` / `x-srw-asof`)
 *    一律视为回放态，绝不允许被请求体 `isReplaying: false` 绕过；
 * 2. 查询串与请求体遵循与 `isRepairReplayBlocked` 一致的收窄语义：
 *    显式布尔 `true`、`replayAsOfDate`、或无显式 `isReplaying: false` 的历史 `asOfDate < today` 判为回放；
 *    显式 `isReplaying: false` 搭配普通截至日 `asOfDate`（或当日 `asOfDate`）放行。
 */
function resolveHttpReplayState(req, parsedUrl, body, now = new Date()) {
  const hdrs = req?.headers || {};
  const hdrAsOf = String(hdrs['x-srw-asof-date'] || hdrs['x-srw-asof'] || '').trim();
  const hdrReplaying =
    parseOptionalBoolFlag(hdrs['x-srw-replaying']) === true ||
    parseOptionalBoolFlag(hdrs['x-srw-replay-active']) === true ||
    parseOptionalBoolFlag(hdrs['x-srw-replay']) === true;

  if (hdrReplaying || hdrAsOf) {
    return {
      replayActive: true,
      asOfDate: hdrAsOf || null,
      source: 'header',
    };
  }

  const sp = parsedUrl?.searchParams;
  const queryAsOf = String(sp?.get('asOfDate') || '').trim();
  const queryReplayAsOf = String(sp?.get('replayAsOfDate') || '').trim();
  const queryIsReplaying = parseOptionalBoolFlag(sp?.get('isReplaying'));
  const queryReplayActive = parseOptionalBoolFlag(sp?.get('replayActive'));
  const queryReplay = parseOptionalBoolFlag(sp?.get('replay'));

  const b = body && typeof body === 'object' ? body : {};
  const merged = {
    isReplaying: b.isReplaying !== undefined ? b.isReplaying : queryIsReplaying,
    replayActive: b.replayActive !== undefined ? b.replayActive : queryReplayActive,
    replay: b.replay !== undefined ? b.replay : queryReplay,
    replayAsOfDate:
      typeof b.replayAsOfDate === 'string' && b.replayAsOfDate.trim()
        ? b.replayAsOfDate.trim()
        : queryReplayAsOf || undefined,
    asOfDate:
      typeof b.asOfDate === 'string' && b.asOfDate.trim()
        ? b.asOfDate.trim()
        : queryAsOf || undefined,
  };

  const replayActive = isRepairReplayBlocked(merged, now);
  return {
    replayActive,
    asOfDate: merged.replayAsOfDate || merged.asOfDate || null,
    source: replayActive ? 'params' : 'none',
  };
}

const MAX_REPAIR_BODY_BYTES = 256 * 1024;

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

async function defaultReadJsonBody(req, maxBytes = MAX_REPAIR_BODY_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || MAX_REPAIR_BODY_BYTES);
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
    throw Object.assign(new Error('请求体超过大小限制'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE' });
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object');
    }
    return parsed;
  } catch {
    throw Object.assign(new Error('请求体须为合法 JSON 对象'), { statusCode: 400, code: 'INVALID_JSON' });
  }
}

function parseSecidsParam(rawSecids, loadWatchlistFn) {
  const trimmed = String(rawSecids || '').trim();
  if (trimmed) {
    return trimmed
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 200);
  }
  try {
    const cfg = loadWatchlistFn();
    return Array.isArray(cfg?.items) ? cfg.items.map((x) => x.secid).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function createWatchlistCoverageHandlers(deps = {}) {
  const getCoverageFn =
    typeof deps.getWatchlistLocalCoverage === 'function' ? deps.getWatchlistLocalCoverage : getWatchlistLocalCoverage;
  const startRepairFn =
    typeof deps.startRepairSymbolJob === 'function' ? deps.startRepairSymbolJob : startRepairSymbolJob;
  const loadWatchlistFn =
    typeof deps.loadWatchlistConfig === 'function' ? deps.loadWatchlistConfig : loadWatchlistConfig;
  const replayResolverFn =
    typeof deps.resolveHttpReplayState === 'function' ? deps.resolveHttpReplayState : resolveHttpReplayState;
  const checkEntitlementFn = typeof deps.checkFeatureEntitlement === 'function' ? deps.checkFeatureEntitlement : null;

  async function handleGetLocalCoverage(req, res, ctx = {}) {
    const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
    const corsFn = typeof ctx.buildCorsHeaders === 'function' ? ctx.buildCorsHeaders : defaultBuildCorsHeaders;
    const sendJson =
      typeof ctx.sendJson === 'function'
        ? (r, status, payload, request) => ctx.sendJson(r, status, payload, request)
        : (r, status, payload, request) => defaultSendJson(r, status, payload, request, corsFn);

    try {
      const refNow = deps.now ? new Date(deps.now) : new Date();
      const replay = replayResolverFn(req, parsedUrl, null, refNow);
      const sp = parsedUrl.searchParams;
      const secids = parseSecidsParam(sp.get('secids') || sp.get('symbols') || '', loadWatchlistFn);
      const freq = sp.get('freq') || '1d';
      const forceRefresh = sp.get('refresh') === '1' || sp.get('refresh') === 'true';

      const rawHeaderWs = typeof req?.headers?.['x-srw-workspace'] === 'string' ? req.headers['x-srw-workspace'].trim() : '';
      let headerWs = rawHeaderWs;
      try {
        if (rawHeaderWs && rawHeaderWs.includes('%')) headerWs = decodeURIComponent(rawHeaderWs);
      } catch {
        headerWs = rawHeaderWs;
      }
      const queryWs = String(sp.get('workspaceRoot') || sp.get('workspaceId') || sp.get('workspace') || '').trim();

      const result = await getCoverageFn({
        secids,
        freq,
        forceRefresh,
        replayActive: Boolean(replay?.replayActive),
        asOfDate:
          replay?.asOfDate ||
          replay?.replayAsOfDate ||
          replay?.effectiveAsOfDate ||
          replay?.effectiveReplayAsOfDate ||
          null,
        dataDir: deps.dataDir || null,
        workspaceRoot: headerWs || queryWs || deps.workspaceRoot || '',
        pythonPath: deps.pythonPath || '',
        lockRoot: deps.lockRoot || '',
        configuredProviders: deps.configuredProviders || null,
        now: refNow,
        querySyncLogFn: deps.querySyncLogFn || null,
        activeJobsFn: deps.activeJobsFn || null,
      });
      sendJson(res, 200, result, req);
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(
        res,
        status,
        {
          ok: false,
          code: err?.code || 'LOCAL_COVERAGE_ERROR',
          error: err?.message || '查询自选本地覆盖失败',
        },
        req
      );
    }
  }

  async function handlePostRepairSymbol(req, res, ctx = {}) {
    const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
    const corsFn = typeof ctx.buildCorsHeaders === 'function' ? ctx.buildCorsHeaders : defaultBuildCorsHeaders;
    const sendJson =
      typeof ctx.sendJson === 'function'
        ? (r, status, payload, request) => ctx.sendJson(r, status, payload, request)
        : (r, status, payload, request) => defaultSendJson(r, status, payload, request, corsFn);
    const readBody =
      typeof ctx.readJsonBody === 'function'
        ? ctx.readJsonBody
        : defaultReadJsonBody;
    const checkEntitlement =
      typeof ctx.checkFeatureEntitlement === 'function' ? ctx.checkFeatureEntitlement : checkEntitlementFn;

    try {
      if (checkEntitlement) {
        const denied = checkEntitlement('quant_backtest');
        if (denied) {
          sendJson(res, 402, denied, req);
          return;
        }
      }
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? req.body
          : await readBody(req, MAX_REPAIR_BODY_BYTES);
      const refNow = deps.now ? new Date(deps.now) : new Date();
      const replay = replayResolverFn(req, parsedUrl, body, refNow);
      if (replay?.replayActive) {
        sendJson(
          res,
          403,
          {
            ok: false,
            code: 'REPLAY_ACTION_BLOCKED',
            blocked: true,
            replayMuted: true,
            error: '历史回溯模式下禁止发起定点补数任务',
          },
          req
        );
        return;
      }

      // Codex #1：完全由服务端依据当前工作区确定权威写入目录；若请求体携带不一致 dataDir，入队前硬拒绝
      const authoritativeDataDir = resolveReadOnlyDataDir(deps.dataDir || null);
      if (body && body.dataDir !== undefined && body.dataDir !== null && String(body.dataDir).trim() !== '') {
        assertWorkspaceDataDirMatch(body.dataDir, authoritativeDataDir);
      }

      const headerWs = typeof req?.headers?.['x-srw-workspace'] === 'string' ? req.headers['x-srw-workspace'].trim() : '';
      const out = startRepairFn(
        {
          ...(body || {}),
          ...(headerWs && !body?.workspaceRoot && !body?.workspaceId ? { workspaceRoot: headerWs } : {}),
          dataDir: authoritativeDataDir,
        },
        { ...deps, dataDir: authoritativeDataDir }
      );
      sendJson(res, 200, out, req);
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
      sendJson(
        res,
        status,
        {
          ok: false,
          code: err?.code || 'REPAIR_SYMBOL_REJECTED',
          blocked: Boolean(err?.blocked),
          ...(err?.replayMuted ? { replayMuted: true } : {}),
          ...(err?.capability ? { capability: err.capability } : {}),
          error: err?.message || '定点补数请求校验失败',
        },
        req
      );
    }
  }

  async function handleWatchlistCoverageRoutes(req, res, ctx = {}) {
    const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = ctx.pathname || parsedUrl.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    if (pathname === '/api/watchlist/local-coverage' && method === 'GET') {
      await handleGetLocalCoverage(req, res, { ...ctx, parsedUrl, pathname });
      return true;
    }
    if (pathname === '/api/quant/repair-symbol' && method === 'POST') {
      await handlePostRepairSymbol(req, res, { ...ctx, parsedUrl, pathname });
      return true;
    }
    return false;
  }

  return {
    handleGetLocalCoverage,
    handlePostRepairSymbol,
    handleWatchlistCoverageRoutes,
  };
}

/**
 * 注册自选本地覆盖与定点补数路由：
 * - 若传入 Express 风格 `app`（具备 `.get` / `.post`），直接挂载两条端点；
 * - 始终返回原生 `node:http` 处理器 `handleWatchlistCoverageRoutes(req, res, ctx)` 供 `server/index.cjs` 调用。
 */
function registerWatchlistCoverageRoutes(app, deps = {}) {
  const handlers = createWatchlistCoverageHandlers(deps);
  if (app && typeof app.get === 'function' && typeof app.post === 'function') {
    app.get('/api/watchlist/local-coverage', (req, res) => handlers.handleGetLocalCoverage(req, res, deps));
    app.post('/api/quant/repair-symbol', (req, res) => handlers.handlePostRepairSymbol(req, res, deps));
  }
  return handlers.handleWatchlistCoverageRoutes;
}

const defaultHandlers = createWatchlistCoverageHandlers();

module.exports = {
  registerWatchlistCoverageRoutes,
  handleWatchlistCoverageRoutes: defaultHandlers.handleWatchlistCoverageRoutes,
  createWatchlistCoverageHandlers,
  resolveHttpReplayState,
};
