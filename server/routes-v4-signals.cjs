'use strict';

/**
 * 三库工作台 v4 · 白盒信号矩阵与永久预警流路由模块 (Wave 2 F11)
 *
 * 挂载路径：
 * - GET  /api/signals/catalog
 * - POST /api/signals/scan
 * - GET  /api/signals/tasks
 * - POST /api/signals/tasks
 * - GET  /api/signals/stream
 * - POST /api/signals/mark-read
 * - POST /api/signals/replay
 */

const path = require('node:path');
const { PATHS } = require('./app-paths.cjs');
const defaultWatchlistService = require('./watchlist-service.cjs');
const defaultSignalEngine = require('./signal-matrix-engine.cjs');

function loadEntitlementGuard() {
  try {
    return require('./entitlement-guard.cjs');
  } catch {
    return null;
  }
}

function loadThreeChannelScanner() {
  try {
    return require('./three-channel-scanner.cjs');
  } catch {
    return null;
  }
}

function loadPortfolioQuotaEngine() {
  try {
    return require('./portfolio-quota-engine.cjs');
  } catch {
    return null;
  }
}

function loadContradictionAuditEngine() {
  try {
    return require('./contradiction-audit-engine.cjs');
  } catch {
    return null;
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

function resolveRequestWorkspace(req, parsedUrl, watchlistService) {
  const headerWs = decodeHeaderWorkspace(req?.headers?.['x-srw-workspace']);
  const queryWs = String(
    parsedUrl?.searchParams?.get('workspace') || parsedUrl?.searchParams?.get('workspaceRoot') || ''
  ).trim();
  const explicitWs = headerWs || queryWs;
  const activeWs =
    typeof watchlistService?.getActiveWorkspaceRoot === 'function'
      ? String(watchlistService.getActiveWorkspaceRoot() || '').trim()
      : path.resolve(PATHS.projectRoot);
  if (headerWs && activeWs && path.resolve(headerWs).toLowerCase() !== path.resolve(activeWs).toLowerCase()) {
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期信号操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
  if (queryWs && activeWs && path.resolve(queryWs).toLowerCase() !== path.resolve(activeWs).toLowerCase()) {
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期信号操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
  return explicitWs ? path.resolve(explicitWs) : path.resolve(activeWs);
}

function verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body) {
  const postWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
  if (path.resolve(postWorkspaceId).toLowerCase() !== path.resolve(initialWorkspaceId).toLowerCase()) {
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
  if (body?.workspaceRoot !== undefined && body?.workspaceRoot !== null && String(body.workspaceRoot).trim() !== '') {
    if (typeof body.workspaceRoot !== 'string') {
      throw Object.assign(new Error('workspaceRoot 必须为字符串'), { statusCode: 400 });
    }
    const bodyWs = path.resolve(body.workspaceRoot.trim());
    if (bodyWs.toLowerCase() !== path.resolve(postWorkspaceId).toLowerCase()) {
      throw Object.assign(new Error('请求体工作空间与请求上下文不匹配，已阻止写入'), {
        statusCode: 409,
        code: 'WORKSPACE_MISMATCH',
      });
    }
  }
  return postWorkspaceId;
}

const ISO_DATE_PARAM_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateExplicitDateParam(raw, paramName = 'asOfDate') {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error(`无效的 ${paramName} 参数类型，须为合法的 YYYY-MM-DD 日期字符串`), {
      statusCode: 400,
      code: 'INVALID_AS_OF_DATE',
    });
  }
  const s = raw.trim();
  if (!s) return undefined;
  const normalized = s.replace(/\//g, '-');
  let iso = null;
  if (ISO_DATE_PARAM_RE.test(normalized)) {
    iso = normalized;
  } else if (/^\d{8}$/.test(s)) {
    iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (!iso) {
    throw Object.assign(new Error(`无效的 ${paramName} 日期格式 "${s}"，须为合法的 YYYY-MM-DD 日期`), {
      statusCode: 400,
      code: 'INVALID_AS_OF_DATE',
    });
  }
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1990 || y > 2100 || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw Object.assign(new Error(`无效的 ${paramName} 日历日期 "${s}"，须为真实存在的 YYYY-MM-DD 日期`), {
      statusCode: 400,
      code: 'INVALID_AS_OF_DATE',
    });
  }
  return iso;
}

function isTruthyFlag(val) {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes';
  }
  return false;
}

function isTruthyHeader(val) {
  const raw = Array.isArray(val) ? val[0] : val;
  return isTruthyFlag(raw);
}

function assertNotReplayWrite(req, parsedUrl, body, blockedMessage = '历史回溯模式下禁止执行实时信号操作') {
  if (body?.asOfDate !== undefined && body?.asOfDate !== null && typeof body.asOfDate !== 'string') {
    throw Object.assign(new Error('asOfDate 必须为字符串'), { statusCode: 400 });
  }
  if (body?.replayAsOfDate !== undefined && body?.replayAsOfDate !== null && typeof body.replayAsOfDate !== 'string') {
    throw Object.assign(new Error('replayAsOfDate 必须为字符串'), { statusCode: 400 });
  }
  const sp = parsedUrl?.searchParams;
  const hdrs = req?.headers || {};
  const replayActive = Boolean(
    isTruthyFlag(body?.isReplaying) ||
      isTruthyFlag(body?.replayActive) ||
      isTruthyFlag(sp?.get('isReplaying')) ||
      isTruthyFlag(sp?.get('replayActive')) ||
      isTruthyHeader(hdrs['x-srw-replaying']) ||
      isTruthyHeader(hdrs['x-srw-replay-active']) ||
      (typeof body?.asOfDate === 'string' && body.asOfDate.trim()) ||
      (typeof body?.replayAsOfDate === 'string' && body.replayAsOfDate.trim()) ||
      String(sp?.get('asOfDate') || '').trim() ||
      String(sp?.get('replayAsOfDate') || '').trim() ||
      String(hdrs['x-srw-asof-date'] || hdrs['x-srw-asof'] || '').trim()
  );
  if (replayActive) {
    throw Object.assign(new Error(blockedMessage), {
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
    });
  }
}

function readTrackedBodyByteLength(err, req) {
  if (err && typeof err.byteLength === 'number') return err.byteLength;
  if (req && typeof req === 'object') {
    for (const sym of Object.getOwnPropertySymbols(req)) {
      if (sym.description === 'srw.parsedJsonBody') {
        const entry = req[sym];
        if (entry && typeof entry.byteLength === 'number') return entry.byteLength;
      }
    }
  }
  return null;
}

function shouldPassthroughBodyError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.statusCode === 413 || err.code === 'PAYLOAD_TOO_LARGE') return true;
  if (err.statusCode === 503 || err.code === 'WORKSPACE_RECOVERY_REQUIRED') return true;
  if (Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600 && err.statusCode !== 400) {
    return true;
  }
  return false;
}

function normalizePassthroughBodyError(err) {
  if (err?.statusCode === 413 || err?.code === 'PAYLOAD_TOO_LARGE') {
    if (!err.statusCode) err.statusCode = 413;
    if (!err.code) err.code = 'PAYLOAD_TOO_LARGE';
    return err;
  }
  if (err?.statusCode === 503 || err?.code === 'WORKSPACE_RECOVERY_REQUIRED') {
    if (!err.statusCode) err.statusCode = 503;
    if (!err.code) err.code = 'WORKSPACE_RECOVERY_REQUIRED';
    return err;
  }
  return err;
}

function isEmptyBodyParseError(err, req) {
  const trackedLen = readTrackedBodyByteLength(err, req);
  if (trackedLen !== null) return trackedLen === 0;
  if (err?.emptyBody === true || err?.code === 'EMPTY_BODY') return true;
  const te = req?.headers?.['transfer-encoding'];
  const cl = req?.headers?.['content-length'];
  if (!te && cl !== undefined && String(cl).trim() !== '' && Number(cl) === 0) {
    return true;
  }
  return false;
}

async function readRequiredJsonBody(readJsonBody, req) {
  if (typeof readJsonBody !== 'function') return {};
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (shouldPassthroughBodyError(err)) {
      throw normalizePassthroughBodyError(err);
    }
    throw Object.assign(new Error(err?.message || '请求体 JSON 格式无效'), {
      statusCode: 400,
      code: 'INVALID_JSON',
    });
  }
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('JSON 请求体必须为对象'), {
      statusCode: 400,
      code: 'INVALID_JSON',
    });
  }
  return body;
}

async function readOptionalJsonBody(readJsonBody, req) {
  if (typeof readJsonBody !== 'function') return {};
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (shouldPassthroughBodyError(err)) {
      throw normalizePassthroughBodyError(err);
    }
    if (isEmptyBodyParseError(err, req)) {
      return {};
    }
    throw Object.assign(new Error(err?.message || '请求体 JSON 格式无效'), {
      statusCode: 400,
      code: 'INVALID_JSON',
    });
  }
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('JSON 请求体必须为对象'), {
      statusCode: 400,
      code: 'INVALID_JSON',
    });
  }
  return body;
}

function createV4SignalRouter(deps = {}) {
  const signalEngine = deps.signalMatrixEngine || defaultSignalEngine;
  const watchlistService = deps.watchlistService || defaultWatchlistService;

  return async function handleV4SignalRoutes(req, res, pathname, parsedUrl, helpers = {}) {
    const { sendJson, readJsonBody } = helpers;
    const method = String(req?.method || 'GET').toUpperCase();

    const isSignalRoute = String(pathname || '').startsWith('/api/signals/');
    const isThreeChannelRoute = String(pathname || '').startsWith('/api/v4/three-channel/');
    if (!isSignalRoute && !isThreeChannelRoute) {
      return false;
    }

    try {
      // 1. GET /api/signals/catalog
      if (pathname === '/api/signals/catalog' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const items = signalEngine.getWhiteBoxSignalCatalog({
          workspaceId,
          strategyEngine: deps.strategyEngine,
          validCardIds: deps.validCardIds,
          methodologyCards: deps.methodologyCards,
        });
        const categories = [
          { id: 'methodology', label: '方法论核心信号' },
          { id: 'technical', label: '六流派技术信号' },
          { id: 'strategy', label: '量化策略信号' },
        ];
        sendJson(
          res,
          200,
          {
            ok: true,
            items,
            categories,
            timeframes: signalEngine.SUPPORTED_TIMEFRAMES || ['15m', '60m', 'day', 'week'],
            intradayPoolCap: signalEngine.INTRADAY_POOL_CAP || 120,
          },
          req
        );
        return true;
      }

      // 2. POST /api/signals/scan (replay-blocked)
      if (pathname === '/api/signals/scan' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止执行实时信号矩阵扫描');
        const out = await signalEngine.scanSignalMatrix(
          { ...body, workspaceId },
          {
            ...deps,
            workspaceId,
            watchlistService,
          }
        );
        sendJson(res, 200, out, req);
        return true;
      }

      // 3. GET /api/signals/tasks
      if (pathname === '/api/signals/tasks' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const out = signalEngine.listSignalTasks({ workspaceId, configPath: deps.configPath });
        sendJson(res, 200, out, req);
        return true;
      }

      // 4. POST /api/signals/tasks (replay-blocked)
      if (pathname === '/api/signals/tasks' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止保存或启用自动监控任务');
        const out = signalEngine.saveSignalTask(body, { workspaceId, configPath: deps.configPath });
        sendJson(res, 200, out, req);
        return true;
      }

      // 5. GET /api/signals/stream
      if (pathname === '/api/signals/stream' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const sp = parsedUrl?.searchParams;
        const out = signalEngine.queryAlertStream(
          {
            since: sp?.get('since') || '',
            date: sp?.get('date') || '',
            market: sp?.get('market') || '',
            timeframe: sp?.get('timeframe') || '',
            signalId: sp?.get('signalId') || '',
            source: sp?.get('source') || '',
            taskId: sp?.get('taskId') || '',
            unreadOnly: sp?.get('unreadOnly') || '',
            limit: sp?.get('limit') || 50,
            offset: sp?.get('offset') || 0,
          },
          {
            workspaceId,
            jsonlPath: deps.jsonlPath,
            sqlitePath: deps.sqlitePath,
          }
        );
        sendJson(res, 200, out, req);
        return true;
      }

      // 6. POST /api/signals/mark-read
      if (pathname === '/api/signals/mark-read' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        const out = signalEngine.markAlertStreamRead(body, {
          workspaceId,
          jsonlPath: deps.jsonlPath,
          sqlitePath: deps.sqlitePath,
        });
        sendJson(res, 200, out, req);
        return true;
      }

      // 7. POST /api/signals/replay (optional entitlement check)
      if (pathname === '/api/signals/replay' && method === 'POST') {
        const checkEntitlement =
          typeof deps.checkFeatureEntitlement === 'function'
            ? deps.checkFeatureEntitlement
            : loadEntitlementGuard()?.checkFeatureEntitlement;
        if (typeof checkEntitlement === 'function') {
          const denied = checkEntitlement('signal_matrix_replay');
          if (denied) {
            sendJson(res, 402, denied, req);
            return true;
          }
        }
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        const out = await signalEngine.replaySignalMatrix(
          { ...body, workspaceId },
          {
            ...deps,
            workspaceId,
            watchlistService,
          }
        );
        sendJson(res, 200, out, req);
        return true;
      }

      // -------------------------------------------------------------------
      // 8. 三通道选股扫描 + 催化实证两段式闸门 + 组合配额引擎 (/api/v4/three-channel/*)
      // -------------------------------------------------------------------
      if (isThreeChannelRoute) {
        const threeChannelScanner = deps.threeChannelScanner || loadThreeChannelScanner();
        const portfolioQuotaEngine = deps.portfolioQuotaEngine || loadPortfolioQuotaEngine();
        const contradictionEngine = deps.contradictionAuditEngine || loadContradictionAuditEngine();

        // 8.1 GET /api/v4/three-channel/scan
        if (pathname === '/api/v4/three-channel/scan' && method === 'GET') {
          if (!threeChannelScanner || typeof threeChannelScanner.scanThreeChannels !== 'function') {
            throw Object.assign(new Error('三通道扫描引擎模块未就绪'), { statusCode: 503, code: 'MODULE_UNAVAILABLE' });
          }
          const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
          const sp = parsedUrl?.searchParams;
          const rawCap = sp?.get('totalCapPctOverride');
          const parsedCap = rawCap != null && String(rawCap).trim() !== '' && Number.isFinite(Number(rawCap))
            ? Number(rawCap)
            : undefined;
          const asOfDate = validateExplicitDateParam(sp?.get('asOfDate'), 'asOfDate');
          const portfolioMode = String(sp?.get('portfolioMode') || 'incremental_real').trim() || 'incremental_real';
          const forceRefresh = isTruthyFlag(sp?.get('forceRefresh')) || isTruthyFlag(sp?.get('force'));

          const scanResult = await threeChannelScanner.scanThreeChannels(
            {
              asOfDate,
              totalCapPctOverride: parsedCap,
              portfolioMode,
              forceRefresh,
            },
            {
              ...deps,
              workspaceId,
              watchlistService,
            }
          );

          if (scanResult && typeof scanResult === 'object' && scanResult.ok !== false) {
            if (!scanResult.portfolioQuota && portfolioQuotaEngine && typeof portfolioQuotaEngine.buildPortfolioQuotaPlan === 'function') {
              try {
                scanResult.portfolioQuota = await portfolioQuotaEngine.buildPortfolioQuotaPlan(
                  {
                    scanResult,
                    mode: portfolioMode,
                    ...(parsedCap !== undefined ? { totalPositionCapPct: parsedCap } : {}),
                  },
                  { ...deps, workspaceId }
                );
              } catch (quotaErr) {
                scanResult.warnings = [...(Array.isArray(scanResult.warnings) ? scanResult.warnings : []), `组合配额测算降级：${quotaErr?.message || '未知错误'}`];
              }
            }
            if (!scanResult.contradictions && contradictionEngine && typeof contradictionEngine.runContradictionAudit === 'function') {
              try {
                scanResult.contradictions = await contradictionEngine.runContradictionAudit({
                  threeChannelScan: scanResult,
                  asOfDate: scanResult.asOfDate || scanResult.tradeDate || asOfDate || undefined,
                });
              } catch {
                // Non-fatal: deterministic contradictions optional attach
              }
            }
          }

          sendJson(res, 200, scanResult, req);
          return true;
        }

        // 8.2 POST /api/v4/three-channel/catalyst-override
        if (pathname === '/api/v4/three-channel/catalyst-override' && method === 'POST') {
          if (!threeChannelScanner || typeof threeChannelScanner.saveCatalystOverride !== 'function') {
            throw Object.assign(new Error('三通道催化确认模块未就绪'), { statusCode: 503, code: 'MODULE_UNAVAILABLE' });
          }
          const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
          const body = await readRequiredJsonBody(readJsonBody, req);
          const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
          assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止写入公告实证放行记录');
          const out = await threeChannelScanner.saveCatalystOverride(
            {
              date: body.date,
              code: body.code,
              url: body.url,
              note: body.note,
              title: body.title,
            },
            { ...deps, workspaceId }
          );
          sendJson(res, 200, out && typeof out === 'object' ? { ok: true, ...out } : { ok: true, result: out }, req);
          return true;
        }

        // 8.3 DELETE /api/v4/three-channel/catalyst-override
        if (pathname === '/api/v4/three-channel/catalyst-override' && method === 'DELETE') {
          if (!threeChannelScanner || typeof threeChannelScanner.removeCatalystOverride !== 'function') {
            throw Object.assign(new Error('三通道催化确认模块未就绪'), { statusCode: 503, code: 'MODULE_UNAVAILABLE' });
          }
          const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
          const body = await readOptionalJsonBody(readJsonBody, req);
          const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
          assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止删除公告实证放行记录');
          const sp = parsedUrl?.searchParams;
          const date = String(body?.date || sp?.get('date') || '').trim();
          const code = String(body?.code || sp?.get('code') || '').trim();
          const out = await threeChannelScanner.removeCatalystOverride({ date, code }, { ...deps, workspaceId });
          sendJson(res, 200, out && typeof out === 'object' ? { ok: true, ...out } : { ok: true, removed: Boolean(out) }, req);
          return true;
        }

        // 8.4 POST /api/v4/three-channel/catalyst-ai-check
        if (pathname === '/api/v4/three-channel/catalyst-ai-check' && method === 'POST') {
          if (!threeChannelScanner || typeof threeChannelScanner.runCatalystAiCheck !== 'function') {
            throw Object.assign(new Error('三通道催化 AI 核查模块未就绪'), { statusCode: 503, code: 'MODULE_UNAVAILABLE' });
          }
          const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
          const body = await readRequiredJsonBody(readJsonBody, req);
          const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
          const validDate = validateExplicitDateParam(body.date, 'date');
          const out = await threeChannelScanner.runCatalystAiCheck(
            {
              code: body.code,
              name: body.name,
              date: validDate,
              providerOverride: body.providerOverride || body.provider,
              forceRefresh: isTruthyFlag(body.forceRefresh) || isTruthyFlag(body.force),
            },
            { ...deps, workspaceId }
          );
          sendJson(res, 200, out, req);
          return true;
        }

        // 8.5 POST /api/v4/three-channel/quota
        if (pathname === '/api/v4/three-channel/quota' && method === 'POST') {
          if (!portfolioQuotaEngine || typeof portfolioQuotaEngine.buildPortfolioQuotaPlan !== 'function') {
            throw Object.assign(new Error('组合配额引擎模块未就绪'), { statusCode: 503, code: 'MODULE_UNAVAILABLE' });
          }
          const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
          const body = await readRequiredJsonBody(readJsonBody, req);
          const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
          const explicitQuotaCap =
            body.totalPositionCapPct !== undefined &&
            body.totalPositionCapPct !== null &&
            String(body.totalPositionCapPct).trim() !== '' &&
            Number.isFinite(Number(body.totalPositionCapPct))
              ? Number(body.totalPositionCapPct)
              : undefined;
          const out = await portfolioQuotaEngine.buildPortfolioQuotaPlan(
            {
              scanResult: body.scanResult,
              mode: body.mode || 'incremental_real',
              ...(explicitQuotaCap !== undefined ? { totalPositionCapPct: explicitQuotaCap } : {}),
              existingHoldings: body.existingHoldings,
              config: body.config || {},
            },
            { ...deps, workspaceId }
          );
          sendJson(res, 200, out, req);
          return true;
        }
      }

      return false;
    } catch (err) {
      const status =
        Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      sendJson(
        res,
        status,
        {
          ok: false,
          error: err?.message || '信号请求处理失败',
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.blocked ? { blocked: true } : {}),
          ...(err?.replayMuted ? { replayMuted: true } : {}),
          ...(err?.recovery ? { recovery: err.recovery } : {}),
        },
        req
      );
      return true;
    }
  };
}

const handleV4SignalRoutes = createV4SignalRouter();

module.exports = {
  createV4SignalRouter,
  handleV4SignalRoutes,
};
