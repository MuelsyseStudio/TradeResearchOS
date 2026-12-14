'use strict';

/**
 * 三库工作台 v4 终端独立路由枢纽（server/routes-v4-terminal.cjs）
 *
 * 导出：
 *   handleV4TerminalRoutes(req, res, pathname, parsedUrl, { sendJson, readJsonBody }) -> Promise<boolean>
 *   createV4TerminalRouter(deps) -> handleV4TerminalRoutes
 *
 * 覆盖 Wave 1 路由契约：
 * - GET  /api/observability/pipeline
 * - POST /api/observability/jobs/:id/retry
 * - POST /api/observability/jobs/:id/cancel
 * - POST /api/observability/backfill/trigger
 * - GET  /api/watchlist/groups
 * - POST /api/watchlist/groups
 * - PATCH /api/watchlist/groups/:id
 * - DELETE /api/watchlist/groups/:id
 * - POST /api/watchlist/groups/move
 * - POST /api/v4/watchlist/xueqiu-import
 * - GET  /api/v4/security/chart
 * - GET  /api/v4/replay/dates
 * - POST /api/v4/bot/approve
 * - POST /api/v4/bot/undo-backup
 * - POST /api/v4/bot/clear
 *
 * 覆盖 Wave 2 路由契约：
 * - POST /api/market/forward-returns
 * - GET  /api/hunter/cycle-matrix
 * - GET  /api/hunter/entity-trend
 * - POST /api/hunter/screen-pool
 * - GET  /api/hunter/tasks
 * - POST /api/hunter/tasks
 * - /api/signals/* (委托至 ./routes-v4-signals.cjs)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { APP_ROOT, PATHS, getStateDir, hasThreeLibraries, stateSubDir } = require('./app-paths.cjs');
const defaultObservabilityHub = require('./observability-hub.cjs');
const defaultJobRunner = require('./job-runner.cjs');
const defaultWatchlistService = require('./watchlist-service.cjs');
const defaultMarketFetcher = require('./market-fetcher.cjs');
const defaultForwardReturnEngine = require('./forward-return-engine.cjs');
const defaultMarketHunterEngine = require('./market-hunter-engine.cjs');
const { inspectCustomReplayAdjustment } = require('./data-source-router.cjs');

function safeRequireEntitlementGuard() {
  try {
    return require('./entitlement-guard.cjs');
  } catch {
    return null;
  }
}

function safeRequireSignalRouter() {
  try {
    const mod = require('./routes-v4-signals.cjs');
    if (typeof mod?.handleV4SignalRoutes === 'function') return mod.handleV4SignalRoutes;
    if (typeof mod === 'function') return mod;
    return null;
  } catch (err) {
    if (err?.code === 'MODULE_NOT_FOUND' && String(err?.message || '').includes('routes-v4-signals')) {
      return null;
    }
    throw err;
  }
}

const VALID_CHART_TIMEFRAMES = new Set(['day', 'week', 'month', '60m', '30m', '15m', '5m', '1m', 'intraday']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;
const VALID_SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const VALID_SECID_RE = /^(?:\d+|crypto)\.[A-Za-z0-9._-]+$/i;

function isValidCalendarDate(str) {
  if (typeof str !== 'string' || !ISO_DATE_RE.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeStrictIsoDate(val) {
  if (val === null || val === undefined) return null;
  const raw = String(val).trim().replace(/\//g, '-');
  if (!raw) return null;
  const m = STRICT_ISO_DATETIME_RE.exec(raw);
  if (!m) return null;
  const datePart = m[1];
  if (!isValidCalendarDate(datePart)) return null;
  if (m[2] !== undefined) {
    const hh = Number(m[2]);
    const mm = Number(m[3]);
    const ss = m[4] !== undefined ? Number(m[4]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    if (m[6] !== undefined) {
      const tzH = Number(m[6]);
      const tzM = Number(m[7]);
      if (tzH < 0 || tzH > 14 || tzM < 0 || tzM > 59 || (tzH === 14 && tzM > 0)) return null;
    }
  }
  return datePart;
}

function toFiniteNum(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  const n = toFiniteNum(v);
  return n === null ? null : Math.round(n * 100) / 100;
}

function avgSlice(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return round2(arr.reduce((sum, val) => sum + val, 0) / arr.length);
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(String(raw || ''));
  } catch {
    throw Object.assign(new Error('无效的 URL 路径参数'), { statusCode: 400 });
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
    throw Object.assign(new Error(err?.message || '无效的 JSON 请求体'), {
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
    throw Object.assign(new Error(err?.message || '无效的 JSON 请求体'), {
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

function decodeHeaderWorkspace(raw) {
  const trimmed = String(Array.isArray(raw) ? raw[0] || '' : raw || '').trim();
  if (!trimmed) return '';
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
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
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期自选操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
  if (queryWs && activeWs && path.resolve(queryWs).toLowerCase() !== path.resolve(activeWs).toLowerCase()) {
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期自选操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
  return explicitWs ? path.resolve(explicitWs) : path.resolve(activeWs);
}

function assertBodyWorkspaceMatches(body, pinnedWorkspaceId) {
  if (body?.workspaceRoot === undefined || body?.workspaceRoot === null || String(body.workspaceRoot).trim() === '') {
    return;
  }
  if (typeof body.workspaceRoot !== 'string') {
    throw Object.assign(new Error('workspaceRoot 必须为字符串'), { statusCode: 400 });
  }
  const bodyWs = path.resolve(body.workspaceRoot.trim());
  if (bodyWs.toLowerCase() !== path.resolve(pinnedWorkspaceId).toLowerCase()) {
    throw Object.assign(new Error('请求体工作空间与请求上下文不匹配，已阻止写入'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
}

function verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body) {
  const postWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
  if (path.resolve(postWorkspaceId).toLowerCase() !== path.resolve(initialWorkspaceId).toLowerCase()) {
    throw Object.assign(new Error('当前窗口所属工作空间已切换，已阻止过期操作，请刷新页面后重试'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
  assertBodyWorkspaceMatches(body, postWorkspaceId);
  return postWorkspaceId;
}

const { extractMergedReplaySignals } = require('./replay-signals.cjs');

function assertNotReplayWrite(req, parsedUrl, body, blockedMessage = '历史回溯模式下禁止执行实时写入操作') {
  if (body?.asOfDate !== undefined && body?.asOfDate !== null && typeof body.asOfDate !== 'string') {
    throw Object.assign(new Error('asOfDate 必须为字符串'), { statusCode: 400 });
  }
  if (body?.replayAsOfDate !== undefined && body?.replayAsOfDate !== null && typeof body.replayAsOfDate !== 'string') {
    throw Object.assign(new Error('replayAsOfDate 必须为字符串'), { statusCode: 400 });
  }
  const merged = extractMergedReplaySignals(req, parsedUrl, body);
  if (merged.replayActive) {
    throw Object.assign(new Error(blockedMessage), {
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
    });
  }
}

function normalizeBarTimestamp(bar) {
  const raw = String(bar?.date || bar?.time || '').trim().replace(/\//g, '-');
  if (!raw) return null;
  const m = STRICT_ISO_DATETIME_RE.exec(raw);
  if (!m) return null;
  const datePart = m[1];
  if (!isValidCalendarDate(datePart)) return null;
  if (m[2] !== undefined) {
    const hh = Number(m[2]);
    const mm = Number(m[3]);
    const ss = m[4] !== undefined ? Number(m[4]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    if (m[6] !== undefined) {
      const tzH = Number(m[6]);
      const tzM = Number(m[7]);
      if (tzH < 0 || tzH > 14 || tzM < 0 || tzM > 59 || (tzH === 14 && tzM > 0)) return null;
    }
  }
  const sortKey = m[2] !== undefined ? `${datePart} ${m[2]}:${m[3]}:${m[4] || '00'}` : `${datePart} 00:00:00`;
  return { raw, datePart, sortKey };
}

function isWeekdayCalendarDate(dateStr) {
  if (!isValidCalendarDate(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow !== 0 && dow !== 6;
}

function getCalendarPeriodEnd(dateStr, tf) {
  if (!isValidCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (tf === 'month') {
    const lastDay = new Date(Date.UTC(y, m, 0));
    return lastDay.toISOString().slice(0, 10);
  }
  if (tf === 'week') {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const day = dt.getUTCDay(); // 0=Sun, 1=Mon ... 6=Sat
    const daysToSun = day === 0 ? 0 : 7 - day;
    dt.setUTCDate(dt.getUTCDate() + daysToSun);
    return dt.toISOString().slice(0, 10);
  }
  return dateStr;
}

function getCalendarTradingPeriodEnd(dateStr, tf) {
  if (!isValidCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (tf === 'month') {
    const dt = new Date(Date.UTC(y, m, 0));
    while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
      dt.setUTCDate(dt.getUTCDate() - 1);
    }
    return dt.toISOString().slice(0, 10);
  }
  if (tf === 'week') {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const day = dt.getUTCDay();
    const deltaToFri = day === 0 ? -2 : 5 - day;
    dt.setUTCDate(dt.getUTCDate() + deltaToFri);
    return dt.toISOString().slice(0, 10);
  }
  return dateStr;
}

function validatePeriodEndDate(barDate, rawPeriodEnd, tf, opts = {}) {
  if (rawPeriodEnd === null || rawPeriodEnd === undefined) return null;
  const rawStr = String(rawPeriodEnd).trim().replace(/\//g, '-');
  if (!rawStr) return null;
  const pe = normalizeStrictIsoDate(rawStr);
  if (!pe || !isValidCalendarDate(barDate)) return null;
  if (pe < barDate) return null;
  if (tf === 'day') {
    if (pe !== barDate) return null;
  } else if (tf === 'week' || tf === 'month') {
    const calEnd = getCalendarPeriodEnd(barDate, tf);
    if (!calEnd || pe > calEnd) return null;
    if (opts?.isPartial !== true && (opts?.aggregatedFromDaily !== true || opts?.isPartial === false)) {
      const minTradingEnd = getCalendarTradingPeriodEnd(barDate, tf);
      if (!minTradingEnd || pe < minTradingEnd) return null;
    }
  }
  return pe;
}

function listArchivedPacketDates(packetsDirOverride = null) {
  const dir = packetsDirOverride || PATHS.packetsDir || stateSubDir('market_packets');
  try {
    if (!dir || !fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}_intraday_packet\.json$/.test(f))
      .map((f) => f.slice(0, 10))
      .filter((d) => isValidCalendarDate(d))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function truncateChartByAsOfDate(detail, tf, asOfDate) {
  const hasAsOfParam = asOfDate !== null && asOfDate !== undefined && String(asOfDate).trim() !== '';
  if (!hasAsOfParam) {
    return {
      ...(detail && typeof detail === 'object' ? detail : { ok: true }),
      timeframe: tf,
      asOfDate: null,
    };
  }

  const cutoff = normalizeStrictIsoDate(asOfDate);
  const validCutoff = Boolean(cutoff);
  const prevQuote = detail?.quote && typeof detail.quote === 'object' ? detail.quote : {};
  const secid = detail?.secid ?? prevQuote.secid ?? '';
  const code = detail?.code ?? prevQuote.code ?? null;
  const name = detail?.name ?? prevQuote.name ?? null;
  const marketKind = detail?.marketKind ?? prevQuote.market ?? detail?.market ?? null;
  const market = detail?.market ?? marketKind ?? null;
  const secuCode = detail?.secuCode ?? null;
  const currency = detail?.currency ?? null;

  const rawKlines = Array.isArray(detail?.klines) ? detail.klines : [];
  const candidates = [];
  let earliestRawDate = null;
  if (validCutoff) {
    for (let idx = 0; idx < rawKlines.length; idx++) {
      const bar = rawKlines[idx];
      if (!bar || typeof bar !== 'object') continue;
      const ts = normalizeBarTimestamp(bar);
      if (!ts) continue;
      if (!earliestRawDate || ts.datePart < earliestRawDate) earliestRawDate = ts.datePart;
      if (ts.datePart > cutoff) continue;
      const nonEmptyEnds = [bar.periodEndDate, bar.endDate, bar.periodEnd].filter(
        (v) => v != null && String(v).trim() !== ''
      );
      const rawPeProvided = nonEmptyEnds.length > 0;
      let provenPe = null;
      if (rawPeProvided) {
        const validatedEnds = [];
        let endInvalid = false;
        for (const cand of nonEmptyEnds) {
          const vEnd = validatePeriodEndDate(ts.datePart, cand, tf, {
            isPartial: bar.isPartial,
            aggregatedFromDaily: bar.aggregatedFromDaily,
          });
          if (!vEnd) {
            endInvalid = true;
            break;
          }
          validatedEnds.push(vEnd);
        }
        if (endInvalid || new Set(validatedEnds).size !== 1) continue;
        provenPe = validatedEnds[0];
      }
      if (provenPe && provenPe > cutoff) continue;
      if (tf === 'month' || tf === 'week') {
        if (bar.isPartial === true && bar.aggregatedFromDaily !== true) continue;
        if (bar.aggregatedFromDaily === true) {
          if (!provenPe || provenPe > cutoff) continue;
          if (bar.isPartial === false) {
            const minEnd = getCalendarTradingPeriodEnd(ts.datePart, tf);
            if (!minEnd || provenPe < minEnd || cutoff < minEnd) continue;
          }
        } else {
          if (rawPeProvided && !provenPe) continue;
          const calEnd = getCalendarPeriodEnd(ts.datePart, tf);
          const minEnd = getCalendarTradingPeriodEnd(ts.datePart, tf);
          if (!calEnd || !minEnd || cutoff < minEnd) continue;
          if (!provenPe && cutoff < calEnd) continue;
          if (provenPe && provenPe < minEnd) continue;
        }
      }
      const closeVal = toFiniteNum(bar.close);
      if (closeVal === null) continue;
      candidates.push({ idx, ts, bar, closeVal, provenPe });
    }
  }

  candidates.sort((a, b) => a.ts.sortKey.localeCompare(b.ts.sortKey) || a.idx - b.idx);

  const filteredKlines = candidates.map((item, i) => {
    const bar = item.bar;
    const close = item.closeVal;
    const open = toFiniteNum(bar.open);
    const high = toFiniteNum(bar.high);
    const low = toFiniteNum(bar.low);
    const preCloseBar = i > 0 ? candidates[i - 1].closeVal : toFiniteNum(bar.preClose);
    const validPre = preCloseBar !== null && preCloseBar > 0 ? preCloseBar : null;
    const chg = validPre !== null ? round2(close - validPre) : null;
    const pct = validPre !== null ? round2(((close - validPre) / validPre) * 100) : null;
    const ampBase = validPre !== null ? validPre : open !== null && open > 0 ? open : null;
    const ampPct =
      toFiniteNum(bar.ampPct) ??
      (ampBase !== null && high !== null && low !== null ? round2(((high - low) / ampBase) * 100) : null);

    return {
      date: item.ts.raw,
      open,
      close,
      high,
      low,
      vol: toFiniteNum(bar.vol ?? bar.volume),
      amt: toFiniteNum(bar.amt ?? bar.amount),
      ampPct,
      pct,
      chg,
      turnoverPct: toFiniteNum(bar.turnoverPct ?? bar.turnoverRate),
      ...(item.provenPe ? { periodEndDate: item.provenPe } : {}),
      ...(typeof bar.isPartial === 'boolean' ? { isPartial: bar.isPartial } : {}),
      ...(typeof bar.aggregatedFromDaily === 'boolean' ? { aggregatedFromDaily: bar.aggregatedFromDaily } : {}),
    };
  });

  let quote = null;
  let asOfClose = null;
  const rawMeta = detail?.quoteMeta && typeof detail.quoteMeta === 'object' ? detail.quoteMeta : null;
  const klineMeta = detail?.klines?._klineMeta && typeof detail.klines._klineMeta === 'object' ? detail.klines._klineMeta : null;
  const isMinuteTf = ['60m', '30m', '15m', '5m', '1m'].includes(tf);
  const adjCheck = inspectCustomReplayAdjustment(detail);
  const adjRejected = Boolean(adjCheck?.rejected);
  const adjRejectMsg = adjRejected
    ? '历史回溯行情存在复权口径冲突或未确认，已拦截展示以防未来函数失真'
    : null;
  let effectiveKlines = adjRejected ? [] : filteredKlines;
  const candidateAdjustMode =
    rawMeta?.adjustMode && rawMeta.adjustMode !== 'unavailable'
      ? rawMeta.adjustMode
      : klineMeta?.adjustMode || null;
  const resolvedAdjustMode = adjRejected
    ? 'unverified'
    : effectiveKlines.length === 0
    ? 'unavailable'
    : candidateAdjustMode === 'unadjusted_asof'
    ? 'unadjusted_asof'
    : candidateAdjustMode || 'unverified';
  const resolvedSource =
    effectiveKlines.length === 0
      ? (rawMeta?.source && rawMeta.source !== 'unavailable' ? rawMeta.source : klineMeta?.source || 'unavailable')
      : rawMeta?.source && rawMeta.source !== 'unavailable'
      ? rawMeta.source
      : klineMeta?.source || 'replay_kline_asof';
  const rawMetaExplicitFalse = rawMeta?.verified === false;
  const klineMetaExplicitFalse = klineMeta?.verifiedUnadjusted === false;
  const upstreamCoverageLimited = Boolean(detail?.coverageLimited || rawMeta?.coverageLimited || klineMeta?.coverageLimited);
  const allRawAfterCutoff = Boolean(validCutoff && effectiveKlines.length === 0 && earliestRawDate && earliestRawDate > cutoff);
  const coverageLimitedCandidate = Boolean(
    !adjRejected && effectiveKlines.length === 0 && (upstreamCoverageLimited || (isMinuteTf && allRawAfterCutoff))
  );
  const resolvedVerified = Boolean(
    validCutoff &&
      effectiveKlines.length > 0 &&
      !adjRejected &&
      !rawMetaExplicitFalse &&
      !klineMetaExplicitFalse &&
      (rawMeta?.verified === true || klineMeta?.verifiedUnadjusted === true) &&
      resolvedAdjustMode === 'unadjusted_asof'
  );
  const unverifiedRejected = Boolean(
    !adjRejected &&
      ((effectiveKlines.length > 0 && !resolvedVerified) ||
        (!coverageLimitedCandidate && (rawMetaExplicitFalse || klineMetaExplicitFalse)))
  );
  const unverifiedRejectMsg = unverifiedRejected
    ? '历史回溯行情未经未复权校验，已拦截展示以防未来函数失真'
    : null;
  if (unverifiedRejected) {
    effectiveKlines = [];
  }
  const failClosedRejected = adjRejected || unverifiedRejected;
  const failClosedMsg = adjRejected ? adjRejectMsg : unverifiedRejectMsg;
  const failClosedAdjustMode = adjRejected
    ? 'unverified'
    : unverifiedRejected
    ? resolvedAdjustMode === 'unadjusted_asof'
      ? 'unverified'
      : resolvedAdjustMode
    : resolvedAdjustMode;

  const coverageLimited = Boolean(!failClosedRejected && coverageLimitedCandidate);
  const earliestAvailableDate =
    detail?.earliestAvailableDate || rawMeta?.earliestAvailableDate || klineMeta?.earliestAvailableDate || (allRawAfterCutoff ? earliestRawDate : null);
  const coverageReason = adjRejected
    ? 'adjustment_conflict_rejected'
    : unverifiedRejected
    ? 'unverified_replay_adjustment'
    : effectiveKlines.length > 0
    ? null
    : coverageLimited
    ? detail?.coverageReason || rawMeta?.coverageReason || klineMeta?.coverageReason || 'historical_minute_window_exceeded'
    : detail?.coverageReason || rawMeta?.coverageReason || klineMeta?.coverageReason || (isMinuteTf ? 'upstream_empty_or_unavailable' : null);
  const coverageMessage = failClosedRejected
    ? failClosedMsg
    : effectiveKlines.length === 0 && coverageLimited
    ? detail?.coverageMessage ||
      rawMeta?.coverageMessage ||
      klineMeta?.coverageMessage ||
      `历史分钟K线回溯超出上游窗口覆盖（${earliestAvailableDate ? `最早可用 ${earliestAvailableDate}，` : ''}目标截面 ${cutoff}）`
    : effectiveKlines.length === 0
    ? detail?.coverageMessage || rawMeta?.coverageMessage || klineMeta?.coverageMessage || null
    : null;

  let quoteMeta = {
    verified: false,
    isFallbackKline: false,
    source: resolvedSource,
    adjustMode: failClosedAdjustMode,
    replayAnchor: validCutoff ? cutoff : null,
    observedAt: rawMeta?.observedAt || null,
    tradeDate: null,
    ...(effectiveKlines.length === 0 && coverageReason
      ? {
          coverageLimited,
          coverageReason,
          ...(coverageMessage ? { coverageMessage } : {}),
          ...(earliestAvailableDate ? { earliestAvailableDate } : {}),
        }
      : {}),
  };

  if (effectiveKlines.length > 0) {
    const lastBar = effectiveKlines[effectiveKlines.length - 1];
    const prevBar = effectiveKlines.length >= 2 ? effectiveKlines[effectiveKlines.length - 2] : null;
    const price = toFiniteNum(lastBar.close);
    const open = toFiniteNum(lastBar.open);
    const high = toFiniteNum(lastBar.high);
    const low = toFiniteNum(lastBar.low);
    const firstBarPreClose = toFiniteNum(candidates[0]?.bar?.preClose);
    const preClose = prevBar ? toFiniteNum(prevBar.close) : firstBarPreClose;
    const chg = price !== null && preClose !== null ? round2(price - preClose) : null;
    const pct =
      price !== null && preClose !== null && preClose > 0
        ? round2(((price - preClose) / preClose) * 100)
        : null;

    const isDaily = tf === 'day';
    const closes = effectiveKlines.map((k) => toFiniteNum(k.close)).filter((v) => v !== null);
    const ma5 = closes.length >= 5 ? avgSlice(closes.slice(-5)) : null;
    const ma10 = closes.length >= 10 ? avgSlice(closes.slice(-10)) : null;
    const ma20 = closes.length >= 20 ? avgSlice(closes.slice(-20)) : null;
    const ma5BiasPct = price !== null && ma5 ? round2(((price - ma5) / ma5) * 100) : null;
    const ret5dPct =
      isDaily && closes.length >= 6 && closes[closes.length - 6] > 0 && price !== null
        ? round2(((price - closes[closes.length - 6]) / closes[closes.length - 6]) * 100)
        : null;
    const ret20dPct =
      isDaily && closes.length >= 21 && closes[closes.length - 21] > 0 && price !== null
        ? round2(((price - closes[closes.length - 21]) / closes[closes.length - 21]) * 100)
        : null;

    const lastBarDate = String(lastBar.date || '').slice(0, 10) || cutoff;
    const turnoverVal = toFiniteNum(lastBar.turnoverPct);
    const volumeVal = toFiniteNum(lastBar.vol);
    const amountVal = toFiniteNum(lastBar.amt);
    const isUsdMarket = market === 'US' || market === 'CRYPTO' || currency === 'USD';
    const amountYi = !isUsdMarket && amountVal !== null ? round2(amountVal / 1e8) : null;
    const amountUsdM = isUsdMarket && amountVal !== null ? round2(amountVal / 1e6) : null;
    const ampVal =
      toFiniteNum(lastBar.ampPct) ??
      (high !== null && low !== null && preClose !== null && preClose > 0
        ? round2(((high - low) / preClose) * 100)
        : null);

    const identity = {};
    if (secid) identity.secid = secid;
    if (code) identity.code = code;
    if (name) identity.name = name;
    if (market) identity.market = market;

    quote = {
      ...identity,
      price,
      open,
      high,
      low,
      preClose,
      chg,
      pct,
      ma5,
      ma10,
      ma20,
      ma5BiasPct,
      ret5dPct,
      ret20dPct,
      volume: volumeVal,
      amount: amountVal,
      amountYi,
      amountUsdM,
      amplitudePct: ampVal,
      turnoverRate: turnoverVal,
      turnoverPct: turnoverVal,
      volumeRatio: null,
      pe: null,
      peTtm: null,
      pb: null,
      marketCap: null,
      totalCapYi: null,
      totalCapUsdB: null,
      extendedQuote: null,
      usExtendedDetail: null,
      liveQuote: null,
      xueqiuFollowers: null,
      dividendYield: null,
      high52w: null,
      low52w: null,
      date: lastBar.date || lastBarDate,
      barDate: lastBarDate,
      quoteNote: `历史截面 (${cutoff})`,
    };
    asOfClose = price;
    quoteMeta = {
      verified: resolvedVerified,
      isFallbackKline: true,
      source: resolvedSource,
      adjustMode: resolvedAdjustMode,
      replayAnchor: validCutoff ? cutoff : null,
      observedAt: rawMeta?.observedAt || null,
      tradeDate: lastBarDate,
    };
  }

  return {
    ok: failClosedRejected || !validCutoff ? false : detail?.ok !== false,
    secid,
    code,
    ...(secuCode ? { secuCode } : {}),
    name,
    market,
    ...(marketKind ? { marketKind } : {}),
    ...(currency ? { currency } : {}),
    timeframe: tf,
    asOfDate: validCutoff ? cutoff : null,
    truncatedByAsOfDate: true,
    asOfClose,
    ...(failClosedRejected ? { warning: failClosedMsg, error: failClosedMsg } : {}),
    ...(effectiveKlines.length === 0 && coverageReason
      ? {
          coverageLimited,
          coverageReason,
          ...(coverageMessage ? { coverageMessage } : {}),
          ...(earliestAvailableDate ? { earliestAvailableDate } : {}),
        }
      : {}),
    klines: effectiveKlines,
    quote,
    quoteMeta,
    intraday: {
      available: false,
      barCount: 0,
      preClose: null,
      tradeDate: validCutoff ? cutoff : null,
      points: [],
      mutedByReplay: true,
      reason: '历史回溯态已静默当日盘口分时',
    },
    wsUrl: null,
    realtimeWsUrl: null,
  };
}

function mapJobKindToFeature(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (!k) return null;
  if (k.startsWith('quant_')) return 'quant_backtest';
  if (k === 'daily_review') return 'ai_daily_review';
  if (k.startsWith('ingest_')) return 'ai_batch_ingest';
  return null;
}

function createV4TerminalRouter(deps = {}) {
  const observabilityHub = deps.observabilityHub || defaultObservabilityHub;
  const jobRunner = deps.jobRunner || defaultJobRunner;
  const watchlistService = deps.watchlistService || defaultWatchlistService;
  const marketFetcher = deps.marketFetcher || defaultMarketFetcher;
  const forwardReturnEngine = deps.forwardReturnEngine || defaultForwardReturnEngine;
  const marketHunterEngine = deps.marketHunterEngine || defaultMarketHunterEngine;
  const entitlementGuard =
    deps.entitlementGuard !== undefined ? deps.entitlementGuard : safeRequireEntitlementGuard();
  const checkRouteEntitlement = (featureKey) => {
    if (!featureKey || !entitlementGuard || typeof entitlementGuard.checkFeatureEntitlement !== 'function') {
      return null;
    }
    return entitlementGuard.checkFeatureEntitlement(featureKey);
  };
  const packetsDir = deps.packetsDir || null;
  const getSlimeBot = () => deps.slimeBot || require('./slime-bot.cjs');
  const getFetchXueqiuWatchlist = () =>
    typeof deps.fetchXueqiuWatchlist === 'function'
      ? deps.fetchXueqiuWatchlist
      : typeof watchlistService?.fetchXueqiuWatchlist === 'function'
      ? watchlistService.fetchXueqiuWatchlist
      : require('./xueqiu-service.cjs').fetchXueqiuWatchlist;
  const computePinnedBotStoragePath = (workspaceId) => {
    const rawWs = workspaceId ? String(workspaceId).trim() : '';
    if (!rawWs) return undefined;
    const slimeBot = getSlimeBot();
    if (typeof slimeBot?.botStoragePath === 'function') {
      const resolvedByBot = slimeBot.botStoragePath(rawWs);
      if (typeof resolvedByBot === 'string' && resolvedByBot.trim()) {
        return resolvedByBot.trim();
      }
    }
    const targetResolved = path.resolve(rawWs);
    const stateDir = getStateDir();
    const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
    const defParent = path.resolve(APP_ROOT, '..');
    const defRoot = envDataDir
      ? envDataDir
      : hasThreeLibraries(defParent)
        ? defParent
        : path.join(APP_ROOT, 'data');
    if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
      return path.join(stateDir, 'slime-bot.local.json');
    }
    const subWsRoot = path.resolve(stateDir, 'workspaces');
    const relSub = path.relative(subWsRoot, targetResolved);
    if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
      const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
      const portablePath = path.join(stateDir, `ws-sub-${portableHash}-slime-bot.local.json`);
      if (fs.existsSync(portablePath)) return portablePath;
      const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
      const legacyPath = path.join(stateDir, `ws-${legacyHash}-slime-bot.local.json`);
      if (fs.existsSync(legacyPath)) {
        try {
          fs.copyFileSync(legacyPath, portablePath);
        } catch {
          return legacyPath;
        }
      }
      return portablePath;
    }
    const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    return path.join(stateDir, `ws-${hash}-slime-bot.local.json`);
  };
  const resolveBotStoragePath = (workspaceId) =>
    typeof deps.botStoragePath === 'function'
      ? deps.botStoragePath(workspaceId)
      : typeof deps.botStoragePath === 'string' && deps.botStoragePath.trim()
      ? deps.botStoragePath.trim()
      : computePinnedBotStoragePath(workspaceId);

  return async function handleV4TerminalRoutes(req, res, pathname, parsedUrl, helpers = {}) {
    const { sendJson, readJsonBody } = helpers;
    const method = String(req?.method || 'GET').toUpperCase();

    try {
      // -------------------------------------------------------------------
      // 1. Observability Pipeline Hub
      // -------------------------------------------------------------------
      if (pathname === '/api/observability/pipeline' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const moduleFilter = parsedUrl?.searchParams?.get('module') || '';
        const windowMinutes = parsedUrl?.searchParams?.get('windowMinutes') || '15';
        const snap = await observabilityHub.getPipelineSnapshot({
          module: moduleFilter,
          windowMinutes: Number(windowMinutes) || 15,
          workspaceId,
        });
        sendJson(res, 200, snap, req);
        return true;
      }

      const retryMatch = pathname.match(/^\/api\/observability\/jobs\/([^/]+)\/retry$/);
      if (retryMatch && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const jobId = safeDecodeParam(retryMatch[1]).trim();
        if (!jobId || !VALID_SAFE_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: '无效的任务 ID 格式' }, req);
          return true;
        }
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止重试实时任务');
        let targetJob =
          (typeof observabilityHub.getPipelineJob === 'function' ? observabilityHub.getPipelineJob(jobId) : null) ||
          (typeof observabilityHub.getJob === 'function' ? observabilityHub.getJob(jobId) : null) ||
          (typeof jobRunner?.getJob === 'function' ? jobRunner.getJob(jobId) : null);
        if (!targetJob && typeof jobRunner?.listJobs === 'function') {
          const listed = jobRunner.listJobs(Math.max(200, Number(jobRunner?.MAX_DISK_JOBS) || 200));
          if (Array.isArray(listed)) {
            targetJob = listed.find((j) => j && String(j.id || '') === jobId) || null;
          }
        }
        const retryFeature = mapJobKindToFeature(targetJob?.kind);
        const denied = checkRouteEntitlement(retryFeature);
        if (denied) {
          sendJson(res, 402, denied, req);
          return true;
        }
        const out = await observabilityHub.retryPipelineJob(jobId, { workspaceId });
        if (!out?.ok) {
          sendJson(
            res,
            out?.statusCode || 400,
            { ok: false, ...(out?.code ? { code: out.code } : {}), error: out?.error || '任务重试失败' },
            req
          );
          return true;
        }
        sendJson(res, 200, { ok: true, job: out.job, retriedFromJobId: out.retriedFromJobId }, req);
        return true;
      }

      const cancelMatch = pathname.match(/^\/api\/observability\/jobs\/([^/]+)\/cancel$/);
      if (cancelMatch && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const jobId = safeDecodeParam(cancelMatch[1]).trim();
        if (!jobId || !VALID_SAFE_ID_RE.test(jobId)) {
          sendJson(res, 400, { ok: false, error: '无效的任务 ID 格式' }, req);
          return true;
        }
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止取消实时任务');
        if (body?.reason !== undefined && typeof body.reason !== 'string') {
          sendJson(res, 400, { ok: false, error: 'reason 必须为字符串' }, req);
          return true;
        }
        const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : undefined;
        const out = await observabilityHub.cancelPipelineJob(jobId, reason, { workspaceId });
        if (!out?.ok) {
          sendJson(
            res,
            out?.statusCode || 404,
            { ok: false, ...(out?.code ? { code: out.code } : {}), error: out?.error || '任务取消失败' },
            req
          );
          return true;
        }
        sendJson(
          res,
          200,
          { ok: true, job: out.job, ...(out.alreadyFinished ? { alreadyFinished: true } : {}) },
          req
        );
        return true;
      }

      if (pathname === '/api/observability/backfill/trigger' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const pinnedWatchlist =
          typeof watchlistService?.loadWatchlistConfig === 'function'
            ? watchlistService.loadWatchlistConfig({ workspaceId: initialWorkspaceId })
            : null;
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止触发实时数据补采');
        if (body?.slotKey !== undefined && typeof body.slotKey !== 'string') {
          sendJson(res, 400, { ok: false, error: 'slotKey 必须为字符串' }, req);
          return true;
        }
        const slotKey = String(body?.slotKey || '').trim();
        if (!slotKey) {
          sendJson(res, 400, { ok: false, error: '缺少回填槽位 slotKey 参数' }, req);
          return true;
        }
        let date = null;
        if (body?.date !== undefined && body?.date !== null) {
          if (typeof body.date !== 'string') {
            sendJson(res, 400, { ok: false, error: 'date 必须为 YYYY-MM-DD 字符串' }, req);
            return true;
          }
          const trimmedDate = body.date.trim();
          if (!trimmedDate || !isValidCalendarDate(trimmedDate)) {
            sendJson(res, 400, { ok: false, error: 'date 无效，需为有效日历日期 YYYY-MM-DD' }, req);
            return true;
          }
          date = trimmedDate;
        }
        const out = await observabilityHub.triggerPipelineBackfill(slotKey, date, {
          workspaceId,
          ...(pinnedWatchlist ? { pinnedWatchlist } : {}),
        });
        if (!out?.ok) {
          const status = Number.isInteger(out?.statusCode)
            ? out.statusCode
            : out?.result?.skipped === 'packet_not_found'
            ? 404
            : 502;
          sendJson(
            res,
            status,
            {
              ok: false,
              slotKey,
              error: out?.error || '滞后回填执行失败',
              partialFailure: Boolean(out?.partialFailure || out?.result?.partialFailure),
              succeededSlots: Array.isArray(out?.succeededSlots)
                ? out.succeededSlots
                : Array.isArray(out?.result?.succeededSlots)
                ? out.result.succeededSlots
                : [],
              failedSlots: Array.isArray(out?.failedSlots)
                ? out.failedSlots
                : Array.isArray(out?.result?.failedSlots)
                ? out.result.failedSlots
                : [],
              pendingSlots: Array.isArray(out?.pendingSlots)
                ? out.pendingSlots
                : Array.isArray(out?.result?.pendingSlots)
                ? out.result.pendingSlots
                : [],
              result: out?.result ?? null,
              ...(out?.job ? { job: out.job } : {}),
            },
            req
          );
          return true;
        }
        sendJson(res, 200, out, req);
        return true;
      }

      // -------------------------------------------------------------------
      // 2. Watchlist Groups CRUD + Batch Move
      // -------------------------------------------------------------------
      if (pathname === '/api/watchlist/groups' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const out = watchlistService.getWatchlistGroups({ workspaceId });
        sendJson(res, 200, { workspace: workspaceId, ...out }, req);
        return true;
      }

      if (pathname === '/api/watchlist/groups' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止创建自选分组');
        if (typeof body?.name !== 'string' || !body.name.trim()) {
          sendJson(res, 400, { ok: false, error: '分组名称 name 不能为空且必须为字符串' }, req);
          return true;
        }
        if (body.color !== undefined && typeof body.color !== 'string') {
          sendJson(res, 400, { ok: false, error: 'color 必须为字符串' }, req);
          return true;
        }
        if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isInteger(body.order))) {
          sendJson(res, 400, { ok: false, error: 'order 必须为整数' }, req);
          return true;
        }
        const out = watchlistService.createWatchlistGroup(body, { workspaceId });
        sendJson(res, 201, { workspace: workspaceId, ...out }, req);
        return true;
      }

      if (pathname === '/api/watchlist/groups/move' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止调整自选分组');
        if (!Array.isArray(body?.secids) || body.secids.length === 0) {
          sendJson(res, 400, { ok: false, error: '请提供非空 secids 数组' }, req);
          return true;
        }
        if (body.secids.some((s) => typeof s !== 'string' || !s.trim())) {
          sendJson(res, 400, { ok: false, error: 'secids 各项必须为非空字符串' }, req);
          return true;
        }
        if (body.groupId !== undefined && body.groupId !== null && typeof body.groupId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'groupId 必须为字符串或 null' }, req);
          return true;
        }
        if (body.groupName !== undefined && body.groupName !== null && typeof body.groupName !== 'string') {
          sendJson(res, 400, { ok: false, error: 'groupName 必须为字符串' }, req);
          return true;
        }
        const out = watchlistService.moveWatchlistItemsToGroup(body, { workspaceId });
        sendJson(res, 200, { workspace: workspaceId, ...out }, req);
        return true;
      }

      const groupItemMatch = pathname.match(/^\/api\/watchlist\/groups\/([^/]+)$/);
      if (groupItemMatch && method === 'PATCH') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const groupId = safeDecodeParam(groupItemMatch[1]).trim();
        if (!groupId || !VALID_SAFE_ID_RE.test(groupId)) {
          sendJson(res, 400, { ok: false, error: '无效的分组 ID 格式' }, req);
          return true;
        }
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止修改自选分组');
        if (body.name !== undefined && typeof body.name !== 'string') {
          sendJson(res, 400, { ok: false, error: 'name 必须为字符串' }, req);
          return true;
        }
        if (body.color !== undefined && typeof body.color !== 'string') {
          sendJson(res, 400, { ok: false, error: 'color 必须为字符串' }, req);
          return true;
        }
        if (body.order !== undefined && (typeof body.order !== 'number' || !Number.isInteger(body.order))) {
          sendJson(res, 400, { ok: false, error: 'order 必须为整数' }, req);
          return true;
        }
        const out = watchlistService.updateWatchlistGroup(groupId, body, { workspaceId });
        sendJson(res, 200, { workspace: workspaceId, ...out }, req);
        return true;
      }

      if (groupItemMatch && method === 'DELETE') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const groupId = safeDecodeParam(groupItemMatch[1]).trim();
        if (!groupId || !VALID_SAFE_ID_RE.test(groupId)) {
          sendJson(res, 400, { ok: false, error: '无效的分组 ID 格式' }, req);
          return true;
        }
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止删除自选分组');
        const out = watchlistService.deleteWatchlistGroup(groupId, { workspaceId });
        sendJson(res, 200, { workspace: workspaceId, ...out }, req);
        return true;
      }

      if (pathname === '/api/v4/watchlist/xueqiu-import' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止导入雪球自选到实时自选池');
        if (body?.items !== undefined && body?.items !== null && !Array.isArray(body.items)) {
          sendJson(res, 400, { ok: false, error: 'items 必须为数组' }, req);
          return true;
        }
        if (body?.groupOverride !== undefined && body?.groupOverride !== null && typeof body.groupOverride !== 'string') {
          sendJson(res, 400, { ok: false, error: 'groupOverride 必须为字符串' }, req);
          return true;
        }
        let sourceItems = Array.isArray(body?.items) ? body.items : null;
        if (!sourceItems) {
          const fetchXueqiuWatchlistFn = getFetchXueqiuWatchlist();
          const fetched = await fetchXueqiuWatchlistFn({ workspaceId });
          sourceItems = Array.isArray(fetched?.items) ? fetched.items : [];
        }
        verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        const current = watchlistService.loadWatchlistConfig({ workspaceId: initialWorkspaceId, strict: true });
        const existingSet = new Set((current.items || []).map((x) => x.secid));
        const toAdd = [];
        let skippedCount = 0;
        const groupOverride = typeof body?.groupOverride === 'string' && body.groupOverride.trim()
          ? body.groupOverride.trim()
          : '';
        for (const raw of sourceItems) {
          if (!raw?.secid || existingSet.has(raw.secid)) {
            skippedCount += 1;
            continue;
          }
          existingSet.add(raw.secid);
          toAdd.push({
            ...raw,
            group: groupOverride || raw.group || '雪球自选',
          });
        }
        const merged = [...toAdd, ...(current.items || [])];
        const saved = watchlistService.saveWatchlistConfig(
          { items: merged, isDemo: false },
          { workspaceId: initialWorkspaceId }
        );
        sendJson(
          res,
          200,
          {
            ok: true,
            workspace: workspaceId,
            workspaceRoot: workspaceId,
            addedCount: toAdd.length,
            skippedCount,
            totalAfter: Array.isArray(saved?.items) ? saved.items.length : merged.length,
          },
          req
        );
        return true;
      }

      // -------------------------------------------------------------------
      // 3. v4 Security Chart (5m/30m/month + asOfDate truncation)
      // -------------------------------------------------------------------
      if (pathname === '/api/v4/security/chart' && method === 'GET') {
        const sp = parsedUrl?.searchParams;
        const secid = String(sp?.get('secid') || '').trim();
        if (!secid || !VALID_SECID_RE.test(secid)) {
          sendJson(res, 400, { ok: false, error: '缺少或无效的 secid 参数' }, req);
          return true;
        }
        const rawTf = String(sp?.get('tf') || 'day').trim();
        if (!VALID_CHART_TIMEFRAMES.has(rawTf)) {
          sendJson(
            res,
            400,
            { ok: false, error: `不支持的周期 tf="${rawTf}"，允许值：${[...VALID_CHART_TIMEFRAMES].join(', ')}` },
            req
          );
          return true;
        }
        const rawAsOfDate = String(sp?.get('asOfDate') || '').trim();
        if (rawAsOfDate && !isValidCalendarDate(rawAsOfDate)) {
          sendJson(res, 400, { ok: false, error: '无效的 asOfDate 日期，需为有效日历日期 YYYY-MM-DD' }, req);
          return true;
        }
        if (rawAsOfDate) {
          const replayBlocked = checkRouteEntitlement('global_time_replay');
          if (replayBlocked) {
            sendJson(res, 402, replayBlocked, req);
            return true;
          }
        }
        const targetTf = rawTf === 'intraday' ? 'day' : rawTf;
        const hasCustomHistorical =
          typeof watchlistService?.fetchHistoricalSecurityChart === 'function' &&
          watchlistService.fetchHistoricalSecurityChart !== defaultWatchlistService.fetchHistoricalSecurityChart;
        const hasCustomDetail =
          typeof watchlistService?.fetchSecurityDetailChart === 'function' &&
          watchlistService.fetchSecurityDetailChart !== defaultWatchlistService.fetchSecurityDetailChart;
        const detail = rawAsOfDate
          ? typeof watchlistService?.fetchHistoricalSecurityChart === 'function' && (hasCustomHistorical || !hasCustomDetail)
            ? await watchlistService.fetchHistoricalSecurityChart(secid, targetTf, rawAsOfDate, {
                asOfDate: rawAsOfDate,
                replayOnly: true,
              })
            : await watchlistService.fetchSecurityDetailChart(secid, targetTf, {
                asOfDate: rawAsOfDate,
                replayOnly: true,
              })
          : await watchlistService.fetchSecurityDetailChart(secid, targetTf, {});
        const payload = truncateChartByAsOfDate(detail, rawTf, rawAsOfDate || null);
        sendJson(res, 200, payload, req);
        return true;
      }

      // -------------------------------------------------------------------
      // 4. v4 Replay Available Dates (trade_calendar + market_packets)
      // -------------------------------------------------------------------
      if (pathname === '/api/v4/replay/dates' && method === 'GET') {
        const pinnedWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const nowLocal = new Date();
        const pad2 = (n) => String(n).padStart(2, '0');
        const localTodayIso = `${nowLocal.getFullYear()}-${pad2(nowLocal.getMonth() + 1)}-${pad2(nowLocal.getDate())}`;

        let calTimer = null;
        let calFailed = false;
        let calTimedOut = false;
        let duckFailed = false;
        const calPromise =
          typeof marketFetcher.resolveTradeCalendarDates === 'function'
            ? Promise.race([
                Promise.resolve()
                  .then(() => marketFetcher.resolveTradeCalendarDates())
                  .catch(() => {
                    calFailed = true;
                    return { recentDates: [], calendarUnavailable: true };
                  }),
                new Promise((resolve) => {
                  calTimer = setTimeout(() => {
                    calTimedOut = true;
                    resolve({ recentDates: [], calendarTimedOut: true });
                  }, 2500);
                  if (typeof calTimer.unref === 'function') calTimer.unref();
                }),
              ]).finally(() => {
                if (calTimer) clearTimeout(calTimer);
              })
            : Promise.resolve({ recentDates: [] }).then((r) => {
                calFailed = true;
                return r;
              });

        const [duckDates, calRes] = await Promise.all([
          typeof observabilityHub.readDuckDbTradeCalendarDates === 'function'
            ? Promise.resolve()
                .then(() => observabilityHub.readDuckDbTradeCalendarDates({ workspaceId: pinnedWorkspaceId }))
                .catch(() => {
                  duckFailed = true;
                  return [];
                })
            : Promise.resolve([]),
          calPromise,
        ]);

        const { resolveWorkspacePacketsDir } = require('./delayed-backfill-service.cjs');
        const effectivePacketsDir = packetsDir || resolveWorkspacePacketsDir(pinnedWorkspaceId);
        const rawArchivedPacketDates = listArchivedPacketDates(effectivePacketsDir).filter(
          (d) => isValidCalendarDate(d) && isWeekdayCalendarDate(d) && d <= localTodayIso
        );
        const isFallbackCal = Boolean(
          calRes?.isWeekdayFallback || calRes?.calendarSource === 'weekday_fallback' || calRes?.confirmedCalendarAvailable === false
        );
        const confirmedRecent = Array.isArray(calRes?.confirmedDates)
          ? calRes.confirmedDates
          : !isFallbackCal && Array.isArray(calRes?.recentDates)
          ? calRes.recentDates
          : [];
        const recentCalDates = isFallbackCal
          ? confirmedRecent
          : [
              ...confirmedRecent,
              ...(calRes?.inferredPrevDate ? [] : [calRes?.prevIso]),
              calRes?.todayIso,
            ].filter(Boolean);
        const confirmedCalSet = new Set();
        for (const d of [...(Array.isArray(duckDates) ? duckDates : []), ...recentCalDates]) {
          const clean = normalizeStrictIsoDate(d);
          if (clean && isWeekdayCalendarDate(clean) && clean <= localTodayIso) {
            confirmedCalSet.add(clean);
          }
        }
        const confirmedCalendarDates = [...confirmedCalSet].sort((a, b) => a.localeCompare(b));
        const confirmedCalendarAvailable = confirmedCalendarDates.length > 0;
        const archivedPacketDates = rawArchivedPacketDates.filter((d) => confirmedCalSet.has(d));
        const unconfirmedArchivedPacketDates = rawArchivedPacketDates.filter((d) => !confirmedCalSet.has(d));
        const calendarFaulted = Boolean(
          calTimedOut ||
            calFailed ||
            duckFailed ||
            calRes?.calendarUnavailable ||
            calRes?.calendarTimedOut ||
            isFallbackCal
        );
        const calendarDegradedOutage = Boolean(!confirmedCalendarAvailable && calendarFaulted);
        if (calendarDegradedOutage) {
          sendJson(
            res,
            503,
            {
              ok: false,
              errorCode: 'CALENDAR_UNAVAILABLE',
              code: 'CALENDAR_UNAVAILABLE',
              degraded: true,
              partialCalendar: false,
              error: '交易日历来源暂不可用或超时，请稍后重试',
              latestDate: null,
              availableDates: [],
              confirmedCalendarDates: [],
              confirmedCalendarAvailable: false,
              archivedPacketDates: [],
              unconfirmedArchivedPacketDates,
              source: calTimedOut
                ? 'calendar_timeout'
                : calFailed || duckFailed
                ? 'calendar_error'
                : 'calendar_unavailable',
            },
            req
          );
          return true;
        }
        const availableDates = [...confirmedCalendarDates];
        const latestDate = availableDates.length > 0 ? availableDates[availableDates.length - 1] : null;
        if (calendarFaulted) {
          sendJson(
            res,
            200,
            {
              ok: true,
              degraded: true,
              partialCalendar: true,
              errorCode: 'CALENDAR_PARTIAL_DEGRADED',
              code: 'CALENDAR_PARTIAL_DEGRADED',
              latestDate,
              availableDates,
              confirmedCalendarDates,
              confirmedCalendarAvailable: true,
              archivedPacketDates,
              unconfirmedArchivedPacketDates,
              source: 'partial_calendar_degraded',
            },
            req
          );
          return true;
        }
        sendJson(
          res,
          200,
          {
            ok: true,
            latestDate,
            availableDates,
            confirmedCalendarDates,
            confirmedCalendarAvailable,
            archivedPacketDates,
            unconfirmedArchivedPacketDates,
            source: confirmedCalendarAvailable ? 'trade_calendar+market_packets' : 'empty',
          },
          req
        );
        return true;
      }

      // -------------------------------------------------------------------
      // 5. v4 SlimeBot Replay-Gated Actions (approve / undo-backup / clear)
      // -------------------------------------------------------------------
      if (pathname === '/api/v4/bot/approve' && method === 'POST') {
        const denied = checkRouteEntitlement('slime_bot_autonomous');
        if (denied) {
          sendJson(res, 402, denied, req);
          return true;
        }
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止审批提交三库变更');
        if (typeof body?.actionId !== 'string' || !body.actionId.trim()) {
          sendJson(res, 400, { ok: false, error: '缺少或无效的 actionId 参数' }, req);
          return true;
        }
        if (body.messageId !== undefined && body.messageId !== null && typeof body.messageId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'messageId 必须为字符串' }, req);
          return true;
        }
        const mergedReplay = extractMergedReplaySignals(req, parsedUrl, body);
        const slimeBot = getSlimeBot();
        const storagePath = resolveBotStoragePath(workspaceId);
        const out = await slimeBot.approveBotAction({
          messageId: body.messageId ? body.messageId.trim() : undefined,
          actionId: body.actionId.trim(),
          replayActive: mergedReplay.replayActive,
          isReplaying: mergedReplay.isReplaying,
          asOfDate: mergedReplay.asOfDate,
          replayAsOfDate: mergedReplay.replayAsOfDate,
          ...(storagePath ? { storagePath } : {}),
        });
        sendJson(res, 200, out, req);
        return true;
      }

      if (pathname === '/api/v4/bot/undo-backup' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止回滚三库快照');
        if (body?.backupId !== undefined && body.backupId !== null && typeof body.backupId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'backupId 必须为字符串' }, req);
          return true;
        }
        const backupId = typeof body?.backupId === 'string' && body.backupId.trim() ? body.backupId.trim() : null;
        if (
          backupId &&
          (/[\\/]/.test(backupId) || /\.json$/i.test(backupId) || backupId === '.' || backupId === '..')
        ) {
          sendJson(res, 400, { ok: false, error: '无效的 backupId 格式', code: 'INVALID_BACKUP_ID' }, req);
          return true;
        }
        const mergedReplay = extractMergedReplaySignals(req, parsedUrl, body);
        const slimeBot = getSlimeBot();
        const storagePath = resolveBotStoragePath(workspaceId);
        const out = await slimeBot.undoBotBackup(storagePath || null, backupId, {
          confirm: body?.confirm === true,
          replayActive: mergedReplay.replayActive,
          isReplaying: mergedReplay.isReplaying,
          asOfDate: mergedReplay.asOfDate,
          replayAsOfDate: mergedReplay.replayAsOfDate,
          ...(storagePath ? { storagePath } : {}),
        });
        sendJson(res, 200, out, req);
        return true;
      }

      if (pathname === '/api/v4/bot/clear' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readOptionalJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, null, '历史回溯模式下禁止清空会话历史');
        if (body?.asOfDate !== undefined && body.asOfDate !== null && typeof body.asOfDate !== 'string') {
          sendJson(res, 400, { ok: false, error: 'asOfDate 必须为字符串' }, req);
          return true;
        }
        if (body?.replayAsOfDate !== undefined && body.replayAsOfDate !== null && typeof body.replayAsOfDate !== 'string') {
          sendJson(res, 400, { ok: false, error: 'replayAsOfDate 必须为字符串' }, req);
          return true;
        }
        const mergedReplay = extractMergedReplaySignals(req, parsedUrl, body);
        const slimeBot = getSlimeBot();
        const storagePath = resolveBotStoragePath(workspaceId);
        const out = slimeBot.clearBotHistory({
          skipMemoryFlush: Boolean(body?.skipMemoryFlush),
          replayActive: mergedReplay.replayActive,
          isReplaying: mergedReplay.isReplaying,
          asOfDate: mergedReplay.asOfDate,
          replayAsOfDate: mergedReplay.replayAsOfDate,
          ...(storagePath ? { storagePath } : {}),
        });
        sendJson(res, 200, out, req);
        return true;
      }

      // -------------------------------------------------------------------
      // 6. Wave 2 Forward Return Engine (POST /api/market/forward-returns)
      // -------------------------------------------------------------------
      if (pathname === '/api/market/forward-returns' && method === 'POST') {
        const blocked = checkRouteEntitlement('forward_return_audit');
        if (blocked) {
          sendJson(res, 402, blocked, req);
          return true;
        }
        const body = await readRequiredJsonBody(readJsonBody, req);
        const asOfDate = normalizeStrictIsoDate(body.asOfDate);
        if (!asOfDate) {
          sendJson(res, 400, { ok: false, error: '请提供有效的基准日期 asOfDate (YYYY-MM-DD)' }, req);
          return true;
        }
        if (body.items !== undefined && !Array.isArray(body.items)) {
          sendJson(res, 400, { ok: false, error: 'items 必须为数组' }, req);
          return true;
        }
        if (body.horizons !== undefined && !Array.isArray(body.horizons)) {
          sendJson(res, 400, { ok: false, error: 'horizons 必须为整数数组' }, req);
          return true;
        }
        const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
        const out = await forwardReturnEngine.computeForwardReturns({
          asOfDate,
          horizons: body.horizons,
          items,
        });
        sendJson(res, 200, out, req);
        return true;
      }

      // -------------------------------------------------------------------
      // 7. Wave 2 Pluggable Market Hunter (/api/hunter/*)
      // -------------------------------------------------------------------
      if (pathname === '/api/hunter/cycle-matrix' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const sp = parsedUrl?.searchParams;
        const market = String(sp?.get('market') || 'CN').trim().toUpperCase();
        if (!['CN', 'US', 'CB'].includes(market)) {
          sendJson(res, 400, { ok: false, error: '不支持的市场参数，仅支持 CN（A股）或 US（美股）' }, req);
          return true;
        }
        if (market === 'US') {
          const blocked = checkRouteEntitlement('cross_market_hunter');
          if (blocked) {
            sendJson(res, 402, blocked, req);
            return true;
          }
        }
        const rawAsOf = String(sp?.get('asOfDate') || '').trim();
        if (rawAsOf && !isValidCalendarDate(rawAsOf)) {
          sendJson(res, 400, { ok: false, error: '无效的 asOfDate 日期，需为 YYYY-MM-DD' }, req);
          return true;
        }
        if (rawAsOf) {
          const replayBlocked = checkRouteEntitlement('global_time_replay');
          if (replayBlocked) {
            sendJson(res, 402, replayBlocked, req);
            return true;
          }
        }
        const daysRaw = sp?.get('days');
        const days = daysRaw ? Number(daysRaw) : 10;
        const excludeStRaw = sp?.get('excludeSt');
        const excludeSt =
          excludeStRaw === null || excludeStRaw === ''
            ? true
            : excludeStRaw !== '0' && excludeStRaw !== 'false';
        const thresholdRaw = sp?.get('thresholdPct');
        const thresholdPct = thresholdRaw !== null && thresholdRaw !== '' ? Number(thresholdRaw) : undefined;
        const out = await marketHunterEngine.getCycleMatrix({
          market,
          asOfDate: rawAsOf || null,
          days,
          excludeSt,
          thresholdPct,
          workspaceId,
        });
        sendJson(res, 200, out, req);
        return true;
      }

      if (pathname === '/api/hunter/entity-trend' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const sp = parsedUrl?.searchParams;
        const market = String(sp?.get('market') || 'CN').trim().toUpperCase();
        if (!['CN', 'US', 'CB'].includes(market)) {
          sendJson(res, 400, { ok: false, error: '不支持的市场参数，仅支持 CN（A股）或 US（美股）' }, req);
          return true;
        }
        if (market === 'US') {
          const blocked = checkRouteEntitlement('cross_market_hunter');
          if (blocked) {
            sendJson(res, 402, blocked, req);
            return true;
          }
        }
        const rawAsOf = String(sp?.get('asOfDate') || '').trim();
        if (rawAsOf && !isValidCalendarDate(rawAsOf)) {
          sendJson(res, 400, { ok: false, error: '无效的 asOfDate 日期，需为 YYYY-MM-DD' }, req);
          return true;
        }
        if (rawAsOf) {
          const replayBlocked = checkRouteEntitlement('global_time_replay');
          if (replayBlocked) {
            sendJson(res, 402, replayBlocked, req);
            return true;
          }
        }
        const key = String(sp?.get('key') || '').trim();
        const daysRaw = sp?.get('days');
        const days = daysRaw ? Number(daysRaw) : 20;
        const excludeStRaw = sp?.get('excludeSt');
        const excludeSt =
          excludeStRaw === null || excludeStRaw === ''
            ? true
            : excludeStRaw !== '0' && excludeStRaw !== 'false';
        const thresholdRaw = sp?.get('thresholdPct');
        const thresholdPct = thresholdRaw !== null && thresholdRaw !== '' ? Number(thresholdRaw) : undefined;
        const out = await marketHunterEngine.getEntityTrend({
          market,
          key,
          asOfDate: rawAsOf || null,
          days,
          excludeSt,
          thresholdPct,
          workspaceId,
        });
        sendJson(res, 200, out, req);
        return true;
      }

      if (pathname === '/api/hunter/screen-pool' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        const market = String(body.market || 'CN').trim().toUpperCase();
        if (!['CN', 'US', 'CB'].includes(market)) {
          sendJson(res, 400, { ok: false, error: '不支持的市场参数，仅支持 CN（A股）或 US（美股）' }, req);
          return true;
        }
        if (market === 'US') {
          const blocked = checkRouteEntitlement('cross_market_hunter');
          if (blocked) {
            sendJson(res, 402, blocked, req);
            return true;
          }
        }
        const rawAsOf = body.asOfDate ? String(body.asOfDate).trim() : '';
        if (rawAsOf && !isValidCalendarDate(rawAsOf)) {
          sendJson(res, 400, { ok: false, error: '无效的 asOfDate 日期，需为 YYYY-MM-DD' }, req);
          return true;
        }
        if (rawAsOf) {
          const replayBlocked = checkRouteEntitlement('global_time_replay');
          if (replayBlocked) {
            sendJson(res, 402, replayBlocked, req);
            return true;
          }
        }
        const out = await marketHunterEngine.screenPool({
          ...body,
          market,
          asOfDate: rawAsOf || null,
          workspaceId,
        });
        sendJson(res, 200, out, req);
        return true;
      }

      if (pathname === '/api/hunter/tasks' && method === 'GET') {
        const workspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const out = marketHunterEngine.listHunterTasks({ workspaceId });
        sendJson(res, 200, out, req);
        return true;
      }

      if (pathname === '/api/hunter/tasks' && method === 'POST') {
        const initialWorkspaceId = resolveRequestWorkspace(req, parsedUrl, watchlistService);
        const body = await readRequiredJsonBody(readJsonBody, req);
        const workspaceId = verifyRequestWorkspaceAfterBody(req, parsedUrl, watchlistService, initialWorkspaceId, body);
        assertNotReplayWrite(req, parsedUrl, body, '历史回溯模式下禁止保存猎手自动选股任务');
        const out = marketHunterEngine.saveHunterTask(body, { workspaceId });
        sendJson(res, 200, out, req);
        return true;
      }

      // -------------------------------------------------------------------
      // 8. Wave 2 Signal Matrix & Alert Stream Delegation (/api/signals/*)
      // -------------------------------------------------------------------
      if (pathname === '/api/signals' || pathname.startsWith('/api/signals/')) {
        const signalRouter =
          typeof deps.handleV4SignalRoutes === 'function'
            ? deps.handleV4SignalRoutes
            : safeRequireSignalRouter();
        if (typeof signalRouter === 'function') {
          const handled = await signalRouter(req, res, pathname, parsedUrl, helpers);
          if (handled) return true;
        }
        return false;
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
          error: err?.message || '请求处理失败',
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

const handleV4TerminalRoutes = createV4TerminalRouter();

module.exports = {
  handleV4TerminalRoutes,
  createV4TerminalRouter,
  extractMergedReplaySignals,
  listArchivedPacketDates,
  getCalendarPeriodEnd,
  truncateChartByAsOfDate,
  isValidCalendarDate,
};
