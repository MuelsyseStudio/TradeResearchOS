import { createCombinedTimeoutSignal, getClientWorkspaceRoot, getWorkspaceHeaders } from './api';
import { getClientReplayState, setClientReplayState } from './services/phase1-client';
import { sanitizeDisplayText } from './utils/sanitizeDisplayText';
import type { BacktestRunSummary, KlineTimeframe } from './types';
import type {
  AlertTriggerRecord,
  CatalystAiCheckResponse,
  ForwardReturnItem,
  ForwardReturnsRequest,
  ForwardReturnsResponse,
  HunterAutoTaskItem,
  HunterCycleMatrixResponse,
  HunterEntityTrendResponse,
  HunterMarket,
  HunterPoolStockRow,
  HunterScreenPoolResponse,
  KlineTimeframeV4,
  ObservabilityJobItem,
  ObservabilityPipelineSnapshot,
  PortfolioQuotaMode,
  PortfolioQuotaResponse,
  ReplayDatesResponse,
  SecurityChartV4KlinePoint,
  SecurityChartV4Quote,
  SecurityChartV4QuoteMeta,
  SecurityChartV4Response,
  SecurityChartV4TimeframeMeta,
  SignalBarMode,
  SignalCombineMode,
  SignalMatrixSelection,
  SignalMonitorTaskItem,
  SignalReplayRequest,
  SignalReplayResponse,
  SignalStreamResponse,
  ThreeChannelScanResponse,
  WatchlistGroup,
  WhiteBoxSignalCatalogItem,
} from './types-v4';

export function sanitizeDisplayTextV4(raw: string | null | undefined): string {
  return sanitizeDisplayText(raw);
}

export function formatDataSourceLabelV4(source: string | null | undefined): string {
  const key = String(source || '').trim().toLowerCase();
  if (key === 'hot_cache') return '日线热缓存';
  if (key === 'live_fallback') return '实时补拉';
  if (key === 'local_warehouse' || key === 'warehouse' || key === ('duck' + 'db')) return '本地行情仓';
  return source ? sanitizeDisplayTextV4(source) : '本地行情仓';
}

function getWorkspaceHeadersV4(): Record<string, string> | undefined {
  const hdrs = getWorkspaceHeaders();
  return Object.keys(hdrs).length > 0 ? hdrs : undefined;
}

function normalizeHunterCycleMatrixResponse(raw: any): HunterCycleMatrixResponse {
  const dates: string[] = Array.isArray(raw?.dates) ? raw.dates : [];
  const rawEntities: any[] = Array.isArray(raw?.entities) ? raw.entities : [];
  const entities = rawEntities.map((e) => {
    const firstLeader = Array.isArray(e?.leaders) ? e.leaders[0] : null;
    return {
      key: String(e?.key || ''),
      label: String(e?.label || e?.key || ''),
      tickerCode: e?.tickerCode || e?.code || undefined,
      totalCount: Number(e?.totalCount || 0),
      activeDays: Number(e?.activeDays || 0),
      leaderName: e?.leaderName ?? firstLeader?.name ?? null,
      leaderSecid: e?.leaderSecid ?? firstLeader?.secid ?? null,
      leaderRole: e?.leaderRole ?? firstLeader?.badge ?? null,
      chainStatus: e?.chainStatus ?? null,
      chainNote: e?.chainNote ?? null,
      sectorPct: e?.sectorPct != null && Number.isFinite(Number(e.sectorPct)) ? Number(e.sectorPct) : null,
      redRatio: e?.redRatio != null && Number.isFinite(Number(e.redRatio)) ? Number(e.redRatio) : null,
    };
  });

  // Backend returns matrix as Record<entityKey, Record<dateIso, cellObj>>; also support array format
  let matrix: HunterCycleMatrixResponse['matrix'] = [];
  if (Array.isArray(raw?.matrix)) {
    matrix = raw.matrix;
  } else if (raw?.matrix && typeof raw.matrix === 'object') {
    const matrixObj = raw.matrix as Record<string, Record<string, any>>;
    matrix = dates.map((d) => {
      const cells: HunterCycleMatrixResponse['matrix'][number]['cells'] = [];
      let totalCount = 0;
      for (const ent of entities) {
        const cellObj = matrixObj[ent.key]?.[d];
        if (!cellObj) continue;
        const cnt = Number(cellObj.count || 0);
        totalCount += cnt;
        const firstLeader = Array.isArray(cellObj.leaders) ? cellObj.leaders[0] : null;
        cells.push({
          key: ent.key,
          label: ent.label,
          tickerCode: ent.tickerCode,
          count: cnt,
          coveragePct: cellObj.coveragePct ?? null,
          leaderName: cellObj.leaderName ?? firstLeader?.name ?? null,
          leaderSecid: cellObj.leaderSecid ?? firstLeader?.secid ?? null,
          leaderRole: cellObj.leaderRole ?? firstLeader?.badge ?? null,
        });
      }
      return { date: d, totalCount, cells };
    });
  }

  const rawArchive = raw?.archiveStatus;
  const archiveStatus = rawArchive
    ? {
        coveredDays: Number(rawArchive.coveredDays ?? rawArchive.totalArchivedDays ?? 0),
        backfilled: Boolean(rawArchive.backfilled ?? Number(rawArchive.backfilledCount || 0) > 0),
      }
    : undefined;

  return {
    ...raw,
    dates,
    entities,
    matrix,
    globalTrend: Array.isArray(raw?.globalTrend) ? raw.globalTrend : [],
    archiveStatus,
    ...(raw?.error ? { error: sanitizeDisplayTextV4(raw.error) } : {}),
  };
}

function normalizeHunterPoolRow(row: any, fallbackMarket: HunterMarket): HunterPoolStockRow {
  const themes = Array.isArray(row?.themes)
    ? row.themes
    : row?.theme
    ? [String(row.theme)]
    : [];
  const rawSignals = Array.isArray(row?.signals)
    ? row.signals
    : Array.isArray(row?.matchedSignals)
    ? row.matchedSignals
    : [];
  const signals = rawSignals.map((s: any) => ({
    signalId: String(s?.signalId || ''),
    label: sanitizeDisplayTextV4(s?.label || s?.signalLabel || s?.signalId || ''),
    methodCardIds: Array.isArray(s?.methodCardIds) ? s.methodCardIds : [],
    tone: s?.tone,
  }));
  return {
    secid: String(row?.secid || ''),
    code: String(row?.code || ''),
    name: String(row?.name || ''),
    market: (row?.market || fallbackMarket) as HunterMarket,
    industry: row?.industry ?? null,
    themes,
    hitDays: Number(row?.hitDays ?? row?.appearCount ?? 1),
    latestHitDate: String(row?.latestHitDate ?? row?.appearDate ?? ''),
    leaderBadge: row?.leaderBadge ?? null,
    chainStatus: row?.chainStatus ?? null,
    chainNote: row?.chainNote ?? null,
    sectorPct: row?.sectorPct != null && Number.isFinite(Number(row.sectorPct)) ? Number(row.sectorPct) : null,
    price: row?.price != null && Number.isFinite(Number(row.price)) ? Number(row.price) : null,
    pct: row?.pct != null && Number.isFinite(Number(row.pct)) ? Number(row.pct) : null,
    amountYi: row?.amountYi != null && Number.isFinite(Number(row.amountYi)) ? Number(row.amountYi) : null,
    turnoverPct: row?.turnoverPct != null && Number.isFinite(Number(row.turnoverPct)) ? Number(row.turnoverPct) : null,
    signals,
    forwardReturn: row?.forwardReturn ? sanitizeForwardReturnItem(row.forwardReturn) : row?.forwardReturn ?? null,
  };
}

function pickHunterTaskCriteria(...candidates: unknown[]): Record<string, unknown> {
  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      Object.keys(candidate).length > 0
    ) {
      return candidate as Record<string, unknown>;
    }
  }
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  return {};
}

function sanitizeForwardReturnItem(item: ForwardReturnItem): ForwardReturnItem {
  if (!item || typeof item !== 'object') return item;
  return {
    ...item,
    statusReason: item.statusReason ? sanitizeDisplayTextV4(item.statusReason) : item.statusReason ?? null,
  };
}

export function normalizePoolScopeV4(
  scope: string | null | undefined
): 'watchlist' | 'hunter' | 'watchlist_and_hunter' | 'custom' {
  const s = String(scope || '').trim();
  if (s === 'watchlist_and_hunter') return 'watchlist_and_hunter';
  if (s === 'hunter_active' || s === 'hunter') return 'hunter';
  if (s === 'custom') return 'custom';
  return 'watchlist';
}

let lastKnownGroupsWorkspace = '';
const groupWorkspaceById = new Map<string, string>();
export { getClientReplayState, setClientReplayState } from './services/phase1-client';

function createReplayBlockedError(message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), {
    status: 403,
    code: 'REPLAY_ACTION_BLOCKED',
  });
}

function hasPayloadReplayFlag(payload?: {
  isReplaying?: boolean;
  asOfDate?: string | null;
  replayAsOfDate?: string | null;
} | null): boolean {
  const trimmedAsOf = payload?.asOfDate != null ? String(payload.asOfDate).trim() : '';
  const trimmedReplayAsOf = payload?.replayAsOfDate != null ? String(payload.replayAsOfDate).trim() : '';
  return Boolean(payload?.isReplaying || trimmedAsOf || trimmedReplayAsOf);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('srw:workspace-switched', () => {
    lastKnownGroupsWorkspace = '';
    groupWorkspaceById.clear();
    setClientReplayState(null);
  });
}

function encodeWorkspaceHeader(ws: string): string {
  return encodeURIComponent(String(ws || '').trim());
}

function appendWorkspaceQuery(url: string, workspace?: string): string {
  const ws = String(workspace || '').trim();
  if (!ws) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}workspace=${encodeURIComponent(ws)}`;
}

function cacheGroupsWorkspace(groups: WatchlistGroup[] | undefined, workspace: string) {
  const ws = String(workspace || '').trim();
  if (!ws) return;
  lastKnownGroupsWorkspace = ws;
  if (Array.isArray(groups)) {
    for (const g of groups) {
      if (g?.id) groupWorkspaceById.set(g.id, ws);
    }
  }
}

type RequestJsonV4Options = RequestInit & { timeoutMs?: number };

async function requestJsonV4<T>(
  url: string,
  options?: RequestJsonV4Options
): Promise<{ status: number; data: T }> {
  const { timeoutMs: explicitTimeoutMs, ...fetchOptions } = options || {};
  const method = (fetchOptions.method || 'GET').toUpperCase();
  const mergedHeaders: Record<string, string> = {
    'X-SRW-Client': 'workbench',
    ...(method !== 'GET' && method !== 'HEAD' ? { 'Content-Type': 'application/json' } : {}),
    ...((fetchOptions.headers as Record<string, string>) || {}),
  };

  const timeoutMs =
    typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0
      ? explicitTimeoutMs
      : url.includes('/catalyst-ai-check')
      ? 180_000
      : 25_000;
  const combined = createCombinedTimeoutSignal(timeoutMs, fetchOptions.signal);
  try {
    const resp = await fetch(url, {
      ...fetchOptions,
      method,
      headers: mergedHeaders,
      signal: combined.signal,
    });
    const rawText = await resp.text();
    let data: any = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        if (!resp.ok) {
          throw Object.assign(
            new Error(`服务端响应异常 (${resp.status})：${rawText.slice(0, 140)}`),
            { status: resp.status }
          );
        }
        throw Object.assign(new Error('服务端返回了非 JSON 数据'), { status: resp.status });
      }
    }
    if (!resp.ok) {
      if (resp.status === 402 && data?.code === 'UPGRADE_REQUIRED' && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('srw-upgrade-required', { detail: data }));
      }
      const rawErr = data?.message || data?.error || `请求失败 (${resp.status})`;
      throw Object.assign(
        new Error(sanitizeDisplayTextV4(rawErr)),
        { status: resp.status, data }
      );
    }
    return { status: resp.status, data: data as T };
  } catch (err: any) {
    if (combined.didTimeout()) {
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s），请检查本地服务状态`);
    }
    if ((err?.name === 'AbortError' || err?.name === 'TimeoutError') && !fetchOptions.signal?.aborted) {
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s），请检查本地服务状态`);
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

function toLegacyTimeframe(tf: KlineTimeframeV4 | 'intraday'): KlineTimeframe | null {
  if (tf === 'month' || tf === '30m' || tf === '5m') return null;
  if (tf === 'intraday') return 'day';
  return tf;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

function isValidCalendarDate(str: unknown): boolean {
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

function normalizeIsoDatePart(val: unknown): string {
  const raw = String(val ?? '').trim().replace(/\//g, '-');
  if (!raw) return '';
  const m = STRICT_ISO_DATETIME_RE.exec(raw);
  if (!m) return '';
  const [, datePart, hhStr, mmStr, ssStr, tzSign, tzHStr, tzMStr] = m;
  if (!isValidCalendarDate(datePart)) return '';
  if (hhStr !== undefined) {
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    const ss = ssStr !== undefined ? Number(ssStr) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return '';
    if (tzSign !== undefined) {
      const tzH = Number(tzHStr);
      const tzM = Number(tzMStr);
      if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return '';
    }
  }
  return datePart;
}

function toFiniteNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function round2(val: unknown): number | null {
  const n = toFiniteNum(val);
  return n === null ? null : Math.round(n * 100) / 100;
}

function getCalendarPeriodEnd(dateStr: string, tf: KlineTimeframeV4 | 'intraday'): string | null {
  if (!isValidCalendarDate(dateStr)) return null;
  const [yStr, mStr, dStr] = dateStr.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (tf === 'month') {
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`;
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

function getCalendarTradingPeriodEnd(
  dateStr: string,
  tf: KlineTimeframeV4 | 'intraday'
): string | null {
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

function validatePeriodEndDate(
  barDate: string,
  rawPeriodEnd: unknown,
  tf: KlineTimeframeV4 | 'intraday',
  opts: { isPartial?: boolean; aggregatedFromDaily?: boolean } = {}
): string | null {
  if (rawPeriodEnd === null || rawPeriodEnd === undefined) return null;
  const rawStr = String(rawPeriodEnd).trim().replace(/\//g, '-');
  if (!rawStr) return null;
  if (!/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(rawStr)) {
    return null;
  }
  const pe = rawStr.slice(0, 10);
  if (!isValidCalendarDate(pe) || !isValidCalendarDate(barDate)) return null;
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

function normalizeTimeframeAlias(rawTf: unknown): string {
  const rawTrimmed = String(rawTf ?? '').trim();
  const s = rawTrimmed.toLowerCase();
  if (!s) return '';
  if (s === '1d' || s === 'day' || s === 'daily' || s === '101') return 'day';
  if (s === '1w' || s === 'week' || s === 'weekly' || s === '102' || s === '7d') return 'week';
  if (s === '1mo' || s === 'month' || s === 'monthly' || s === '103' || rawTrimmed === '1M') return 'month';
  if (s === '60m' || s === '60' || s === '1h') return '60m';
  if (s === '30m' || s === '30') return '30m';
  if (s === '15m' || s === '15') return '15m';
  if (s === '5m' || s === '5') return '5m';
  if (s === '1m' || s === '1') return '1m';
  return s;
}

function isTimeframeCompatible(
  candidateRaw: unknown,
  requestedTf: KlineTimeframeV4 | 'intraday'
): boolean {
  if (candidateRaw === undefined || candidateRaw === null || String(candidateRaw).trim() === '') {
    return true;
  }
  const normCand = normalizeTimeframeAlias(candidateRaw);
  if (!normCand) return true;
  if (requestedTf === 'intraday') {
    return normCand === 'intraday' || normCand === 'day';
  }
  const normReq = normalizeTimeframeAlias(requestedTf);
  return normCand === normReq;
}

type TimeframeTaggedPayload = {
  timeframe?: KlineTimeframeV4 | 'intraday' | string;
  tf?: string;
  interval?: string;
  meta?: SecurityChartV4TimeframeMeta | null;
};

function hasTopLevelTimeframeMismatch(
  data: TimeframeTaggedPayload | null | undefined,
  requestedTf: KlineTimeframeV4 | 'intraday'
): boolean {
  if (!data || typeof data !== 'object') return false;
  const tfCandidates = [
    data.timeframe,
    data.tf,
    data.interval,
    data.meta?.timeframe,
    data.meta?.tf,
    data.meta?.interval,
  ];
  return tfCandidates.some((cand) => !isTimeframeCompatible(cand, requestedTf));
}

function hasBarTimeframeMismatch(
  bar: TimeframeTaggedPayload | null | undefined,
  requestedTf: KlineTimeframeV4 | 'intraday'
): boolean {
  if (!bar || typeof bar !== 'object') return false;
  const barTfCandidates = [
    bar.timeframe,
    bar.tf,
    bar.interval,
    bar.meta?.timeframe,
    bar.meta?.tf,
    bar.meta?.interval,
  ];
  return barTfCandidates.some((cand) => !isTimeframeCompatible(cand, requestedTf));
}

function truncateBarsByAsOfDate<T extends SecurityChartV4KlinePoint>(
  bars: T[] | undefined,
  asOfDate?: string | null,
  timeframe: KlineTimeframeV4 | 'intraday' = 'day'
): T[] {
  if (!Array.isArray(bars)) return [];
  if (asOfDate == null || String(asOfDate).trim() === '') return bars;
  const cutoff = normalizeIsoDatePart(asOfDate);
  if (!isValidCalendarDate(cutoff)) return [];
  return bars.filter((b) => {
    if (!b || typeof b !== 'object') return false;
    const d = normalizeIsoDatePart(b.date || b.time || '');
    if (!isValidCalendarDate(d) || d > cutoff) return false;
    if (hasBarTimeframeMismatch(b, timeframe)) {
      return false;
    }
    const rawPeriodEnd = b.periodEndDate ?? b.endDate ?? null;
    const hasExplicitPeriodEnd = rawPeriodEnd !== null && rawPeriodEnd !== undefined && String(rawPeriodEnd).trim() !== '';
    const provenPe = validatePeriodEndDate(d, rawPeriodEnd, timeframe, {
      isPartial: b.isPartial,
      aggregatedFromDaily: b.aggregatedFromDaily,
    });
    if (hasExplicitPeriodEnd && !provenPe) return false;
    if (provenPe && provenPe > cutoff) return false;
    if (timeframe === 'week' || timeframe === 'month') {
      if (b.isPartial === true && b.aggregatedFromDaily !== true) return false;
      if (b.aggregatedFromDaily === true) {
        if (!provenPe || provenPe > cutoff) return false;
        if (b.isPartial === false) {
          const minEnd = getCalendarTradingPeriodEnd(d, timeframe);
          if (!minEnd || provenPe < minEnd || cutoff < minEnd) return false;
        }
      } else {
        if (hasExplicitPeriodEnd && !provenPe) return false;
        const calEnd = getCalendarPeriodEnd(d, timeframe);
        const minEnd = getCalendarTradingPeriodEnd(d, timeframe);
        if (!calEnd || !minEnd || cutoff < minEnd) return false;
        if (!provenPe && cutoff < calEnd) return false;
        if (provenPe && provenPe < minEnd) return false;
      }
    }
    return true;
  });
}

function sanitizeChartByAsOfDate(
  data: SecurityChartV4Response,
  timeframe: KlineTimeframeV4 | 'intraday',
  asOfDate?: string | null,
  options?: { preserveQuoteMeta?: boolean }
): SecurityChartV4Response {
  if (asOfDate == null || String(asOfDate).trim() === '') {
    return { ...data, klines: Array.isArray(data.klines) ? data.klines : [] };
  }
  const cutoff = normalizeIsoDatePart(asOfDate);
  const validCutoff = isValidCalendarDate(cutoff);
  const rawKlines = Array.isArray(data.klines) ? data.klines : [];
  const topLevelMismatch = hasTopLevelTimeframeMismatch(data, timeframe);
  const klines = validCutoff && !topLevelMismatch ? truncateBarsByAsOfDate(rawKlines, cutoff, timeframe) : [];
  const barsWereTrimmedClientSide = klines.length !== rawKlines.length;
  const preserveQuoteMeta = Boolean(options?.preserveQuoteMeta);

  const mutedIntraday = {
    available: false,
    barCount: 0,
    preClose: null,
    tradeDate: validCutoff ? cutoff : '',
    points: [],
    mutedByReplay: true,
  };

  if (data.ok === false || data.quoteMeta?.verified !== true) {
    const rawQm: Partial<SecurityChartV4QuoteMeta> | null =
      data?.quoteMeta && typeof data.quoteMeta === 'object' ? data.quoteMeta : null;
    const unverifiedMeta: SecurityChartV4QuoteMeta = {
      ...(rawQm || {}),
      verified: false,
      isFallbackKline: false,
      source: rawQm?.source || 'unavailable',
      adjustMode: rawQm?.adjustMode || 'unavailable',
      replayAnchor: rawQm?.replayAnchor ?? (validCutoff ? cutoff : null),
      observedAt: rawQm?.observedAt || '',
      tradeDate: null,
    };
    return {
      ...data,
      ok: false,
      timeframe,
      asOfDate: validCutoff ? cutoff : null,
      klines: [],
      truncatedByAsOfDate: true,
      asOfClose: null,
      intraday: mutedIntraday,
      quote: null,
      wsUrl: null,
      realtimeWsUrl: null,
      quoteMeta: unverifiedMeta,
      error:
        data.error ||
        data.warning ||
        rawQm?.coverageMessage ||
        '历史回溯行情未通过复权校验，已拦截未认证报价与K线',
    };
  }

  if (!validCutoff || klines.length === 0) {
    const emptyQuoteMeta: SecurityChartV4QuoteMeta | undefined =
      preserveQuoteMeta && data.quoteMeta && typeof data.quoteMeta === 'object'
        ? {
            ...data.quoteMeta,
            verified: false,
            isFallbackKline: false,
            source: 'unavailable',
            adjustMode: 'unavailable',
            tradeDate: null,
          }
        : data.quoteMeta && typeof data.quoteMeta === 'object'
        ? {
            ...data.quoteMeta,
            verified: false,
            isFallbackKline: false,
            source: 'unavailable',
            adjustMode: 'unavailable',
            observedAt: data.quoteMeta.observedAt || '',
            tradeDate: null,
          }
        : preserveQuoteMeta
        ? {
            verified: false,
            isFallbackKline: false,
            source: 'unavailable',
            adjustMode: 'unavailable',
            replayAnchor: validCutoff ? cutoff : null,
            observedAt: '',
            tradeDate: null,
          }
        : undefined;

    return {
      ...data,
      ok: false,
      timeframe,
      asOfDate: validCutoff ? cutoff : null,
      klines: [],
      truncatedByAsOfDate: true,
      asOfClose: null,
      intraday: mutedIntraday,
      quote: null,
      wsUrl: null,
      realtimeWsUrl: null,
      ...(emptyQuoteMeta ? { quoteMeta: emptyQuoteMeta } : {}),
    };
  }

  const lastBar = klines[klines.length - 1];
  const prevBar = klines.length >= 2 ? klines[klines.length - 2] : null;
  const price = toFiniteNum(lastBar?.close);
  const open = toFiniteNum(lastBar?.open);
  const high = toFiniteNum(lastBar?.high);
  const low = toFiniteNum(lastBar?.low);
  const preClose = toFiniteNum(prevBar?.close ?? lastBar?.preClose);
  const pct =
    toFiniteNum(lastBar?.pct) ??
    (price !== null && preClose !== null && preClose > 0
      ? round2(((price - preClose) / preClose) * 100)
      : null);
  const chg =
    toFiniteNum(lastBar?.chg) ??
    (price !== null && preClose !== null ? Number((price - preClose).toFixed(4)) : null);

  const isDaily = timeframe === 'day';
  const calcMa = (n: number): number | null => {
    if (!isDaily || klines.length < n) return null;
    const slice = klines.slice(-n);
    const sum = slice.reduce((acc, b) => acc + Number(b.close), 0);
    return Number.isFinite(sum) ? Number((sum / n).toFixed(2)) : null;
  };
  const ma5 = calcMa(5);
  const ma10 = calcMa(10);
  const ma20 = calcMa(20);
  const ma5BiasPct =
    price !== null && ma5 !== null && ma5 > 0
      ? Number((((price - ma5) / ma5) * 100).toFixed(2))
      : null;
  const calcRet = (n: number): number | null => {
    if (!isDaily || klines.length <= n) return null;
    const base = Number(klines[klines.length - 1 - n]?.close);
    if (price === null || !Number.isFinite(base) || base <= 0) return null;
    return Number((((price - base) / base) * 100).toFixed(2));
  };

  const prevQuote: Partial<SecurityChartV4Quote> =
    data.quote && typeof data.quote === 'object' ? data.quote : {};
  const lastBarDate = normalizeIsoDatePart(lastBar?.date || lastBar?.time || '') || cutoff;
  const turnoverVal = toFiniteNum(lastBar?.turnoverPct ?? lastBar?.turnoverRate);
  const volumeVal = toFiniteNum(lastBar?.volume ?? lastBar?.vol);
  const amountVal = toFiniteNum(lastBar?.amount ?? lastBar?.amt);
  const isUsdMarket =
    data.marketKind === 'US' || data.marketKind === 'CRYPTO' || data.currency === 'USD';
  const amountYi = !isUsdMarket && amountVal !== null ? round2(amountVal / 1e8) : null;
  const amountUsdM = isUsdMarket && amountVal !== null ? round2(amountVal / 1e6) : null;
  const ampVal =
    toFiniteNum(lastBar?.ampPct) ??
    (high !== null && low !== null && preClose !== null && preClose > 0
      ? round2(((high - low) / preClose) * 100)
      : null);

  const identity: Pick<SecurityChartV4Quote, 'secid' | 'code' | 'name' | 'market'> = {};
  if (prevQuote.secid ?? data.secid) identity.secid = prevQuote.secid ?? data.secid;
  if (prevQuote.code ?? data.code) identity.code = prevQuote.code ?? data.code;
  if (prevQuote.name ?? data.name) identity.name = prevQuote.name ?? data.name;
  if (prevQuote.market ?? data.marketKind) identity.market = prevQuote.market ?? data.marketKind;

  // Always sync quote fields strictly with lastBar/prevBar (matching asOfClose)
  // so a contradictory/future data.quote.price can never survive alongside asOfClose & verified: true.
  const preservedQuote: SecurityChartV4Quote = {
    ...identity,
    price,
    close: price,
    preClose,
    open,
    high,
    low,
    pct,
    changePct: pct,
    chg,
    change: chg,
    volume: volumeVal,
    vol: volumeVal,
    amount: amountVal,
    amt: amountVal,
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
    ma5,
    ma10,
    ma20,
    ma5BiasPct,
    ret5dPct: calcRet(5),
    ret20dPct: calcRet(20),
    extendedQuote: null,
    usExtendedDetail: null,
    liveQuote: null,
    xueqiuFollowers: null,
    dividendYield: null,
    high52w: null,
    low52w: null,
    date: lastBar?.date ?? lastBarDate,
    barDate: lastBarDate,
    tradeDate: lastBarDate,
    quoteNote: `历史截面 (${cutoff})`,
  };

  const preservedQuoteMeta =
    data.quoteMeta && typeof data.quoteMeta === 'object'
      ? preserveQuoteMeta
        ? {
            ...data.quoteMeta,
            tradeDate: lastBarDate,
          }
        : {
            ...data.quoteMeta,
            verified: false,
            isFallbackKline: true,
            source: data.quoteMeta.source || 'replay_kline_asof',
            observedAt: data.quoteMeta.observedAt || '',
            tradeDate: lastBarDate,
          }
      : undefined;

  return {
    ...data,
    timeframe,
    asOfDate: cutoff,
    klines,
    truncatedByAsOfDate: true,
    asOfClose: price,
    intraday: mutedIntraday,
    wsUrl: null,
    realtimeWsUrl: null,
    quote: preservedQuote,
    ...(preservedQuoteMeta ? { quoteMeta: preservedQuoteMeta } : {}),
  };
}

function sanitizeLiveChartTimeframe(
  data: SecurityChartV4Response,
  timeframe: KlineTimeframeV4 | 'intraday'
): SecurityChartV4Response {
  const rawKlines = Array.isArray(data.klines) ? data.klines : [];
  const buildUnavailableQuoteMeta = (): SecurityChartV4QuoteMeta => ({
    ...(data.quoteMeta && typeof data.quoteMeta === 'object' && !Array.isArray(data.quoteMeta)
      ? data.quoteMeta
      : { observedAt: '', tradeDate: null }),
    verified: false,
    isFallbackKline: false,
    source: 'unavailable',
    adjustMode: 'unavailable',
  });
  if (hasTopLevelTimeframeMismatch(data, timeframe)) {
    return {
      ...data,
      timeframe,
      klines: [],
      quoteMeta: buildUnavailableQuoteMeta(),
    };
  }
  const filtered = rawKlines.filter((bar) => !hasBarTimeframeMismatch(bar, timeframe));
  if (filtered.length === 0 && rawKlines.length > 0) {
    return {
      ...data,
      klines: [],
      quoteMeta: buildUnavailableQuoteMeta(),
    };
  }
  return {
    ...data,
    klines: filtered,
  };
}

const PIPELINE_CACHE_TTL_MS = 4000;
const pipelineCache = new Map<string, { expiresAt: number; data: ObservabilityPipelineSnapshot }>();
const pipelineInflight = new Map<string, Promise<ObservabilityPipelineSnapshot>>();

export function invalidateObservabilityPipelineCache(): void {
  pipelineCache.clear();
}

export const v4Api = {
  getObservabilityPipeline: async (
    workspace?: string,
    force = false
  ): Promise<ObservabilityPipelineSnapshot> => {
    const ws = String(workspace || getClientWorkspaceRoot() || '').trim();
    const cacheKey = ws.toLowerCase();
    const now = Date.now();
    if (!force) {
      const hit = pipelineCache.get(cacheKey);
      if (hit && hit.expiresAt > now) return hit.data;
      const pending = pipelineInflight.get(cacheKey);
      if (pending) return pending;
    }
    const promise = (async () => {
      const { data } = await requestJsonV4<ObservabilityPipelineSnapshot>(
        appendWorkspaceQuery('/api/observability/pipeline', ws),
        {
          ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
        }
      );
      pipelineCache.set(cacheKey, { expiresAt: Date.now() + PIPELINE_CACHE_TTL_MS, data });
      return data;
    })();
    pipelineInflight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (pipelineInflight.get(cacheKey) === promise) {
        pipelineInflight.delete(cacheKey);
      }
    }
  },

  retryObservabilityJob: async (
    jobId: string
  ): Promise<{ ok: boolean; job?: ObservabilityJobItem; error?: string }> => {
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止重试后台任务');
    }
    const ws = String(getClientWorkspaceRoot() || '').trim();
    const { data } = await requestJsonV4<{ ok: boolean; job?: ObservabilityJobItem; error?: string }>(
      `/api/observability/jobs/${encodeURIComponent(jobId)}/retry`,
      {
        method: 'POST',
        ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
        body: JSON.stringify(ws ? { workspaceRoot: ws } : {}),
      }
    );
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止重试后台任务');
    }
    return data;
  },

  cancelObservabilityJob: async (
    jobId: string
  ): Promise<{ ok: boolean; job?: ObservabilityJobItem; error?: string }> => {
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止取消后台任务');
    }
    const ws = String(getClientWorkspaceRoot() || '').trim();
    const { data } = await requestJsonV4<{ ok: boolean; job?: ObservabilityJobItem; error?: string }>(
      `/api/observability/jobs/${encodeURIComponent(jobId)}/cancel`,
      {
        method: 'POST',
        ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
        body: JSON.stringify(ws ? { workspaceRoot: ws } : {}),
      }
    );
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止取消后台任务');
    }
    return data;
  },

  triggerBackfillSlot: async (
    slotKey: string,
    date?: string
  ): Promise<{ ok: boolean; slotKey: string; result?: any; error?: string }> => {
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止触发实时数据补采');
    }
    const ws = String(getClientWorkspaceRoot() || '').trim();
    const { data } = await requestJsonV4<{ ok: boolean; slotKey: string; result?: any; error?: string }>(
      '/api/observability/backfill/trigger',
      {
        method: 'POST',
        ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
        body: JSON.stringify({
          slotKey,
          ...(date ? { date } : {}),
          ...(ws ? { workspaceRoot: ws } : {}),
        }),
      }
    );
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止触发实时数据补采');
    }
    return data;
  },

  getWatchlistGroups: async (
    workspace?: string
  ): Promise<{ ok: boolean; workspace?: string; groups: WatchlistGroup[] }> => {
    const ws = String(workspace || getClientWorkspaceRoot() || '').trim();
    const { data } = await requestJsonV4<{
      ok: boolean;
      workspace?: string;
      workspaceRoot?: string;
      groups: WatchlistGroup[];
    }>(appendWorkspaceQuery('/api/watchlist/groups', ws), {
      ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
    });
    const resolvedWs = String(data?.workspace || data?.workspaceRoot || ws || '').trim();
    if (resolvedWs) {
      cacheGroupsWorkspace(data?.groups, resolvedWs);
    }
    return {
      ok: Boolean(data?.ok),
      ...(resolvedWs ? { workspace: resolvedWs } : {}),
      groups: Array.isArray(data?.groups) ? data.groups : [],
    };
  },

  createWatchlistGroup: async (
    payload: { name: string; color?: string },
    workspace?: string
  ): Promise<{ ok: boolean; workspace?: string; group: WatchlistGroup; groups: WatchlistGroup[] }> => {
    const ws = String(workspace || lastKnownGroupsWorkspace || getClientWorkspaceRoot() || '').trim();
    const { data } = await requestJsonV4<{
      ok: boolean;
      workspace?: string;
      workspaceRoot?: string;
      group: WatchlistGroup;
      groups: WatchlistGroup[];
    }>(appendWorkspaceQuery('/api/watchlist/groups', ws), {
      method: 'POST',
      ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
      body: JSON.stringify(payload),
    });
    const resolvedWs = String(data?.workspace || data?.workspaceRoot || ws || '').trim();
    if (resolvedWs) {
      cacheGroupsWorkspace(data?.groups, resolvedWs);
    }
    return {
      ...data,
      ...(resolvedWs ? { workspace: resolvedWs } : {}),
    };
  },

  updateWatchlistGroup: async (
    id: string,
    payload: { name?: string; color?: string; order?: number },
    workspace?: string
  ): Promise<{ ok: boolean; workspace?: string; group: WatchlistGroup; groups: WatchlistGroup[] }> => {
    const ws = String(
      workspace || groupWorkspaceById.get(id) || lastKnownGroupsWorkspace || getClientWorkspaceRoot() || ''
    ).trim();
    const { data } = await requestJsonV4<{
      ok: boolean;
      workspace?: string;
      workspaceRoot?: string;
      group: WatchlistGroup;
      groups: WatchlistGroup[];
    }>(appendWorkspaceQuery(`/api/watchlist/groups/${encodeURIComponent(id)}`, ws), {
      method: 'PATCH',
      ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
      body: JSON.stringify(payload),
    });
    const resolvedWs = String(data?.workspace || data?.workspaceRoot || ws || '').trim();
    if (resolvedWs) {
      cacheGroupsWorkspace(data?.groups, resolvedWs);
    }
    return {
      ...data,
      ...(resolvedWs ? { workspace: resolvedWs } : {}),
    };
  },

  deleteWatchlistGroup: async (
    id: string,
    workspace?: string
  ): Promise<{ ok: boolean; workspace?: string; deletedId: string; groups: WatchlistGroup[] }> => {
    const ws = String(
      workspace || groupWorkspaceById.get(id) || lastKnownGroupsWorkspace || getClientWorkspaceRoot() || ''
    ).trim();
    const { data } = await requestJsonV4<{
      ok: boolean;
      workspace?: string;
      workspaceRoot?: string;
      deletedId: string;
      groups: WatchlistGroup[];
    }>(appendWorkspaceQuery(`/api/watchlist/groups/${encodeURIComponent(id)}`, ws), {
      method: 'DELETE',
      ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
    });
    const resolvedWs = String(data?.workspace || data?.workspaceRoot || ws || '').trim();
    if (resolvedWs) {
      cacheGroupsWorkspace(data?.groups, resolvedWs);
    }
    return {
      ...data,
      ...(resolvedWs ? { workspace: resolvedWs } : {}),
    };
  },

  moveWatchlistItemsToGroup: async (
    payload: { secids: string[]; groupId?: string | null; groupName?: string },
    workspace?: string
  ): Promise<{ ok: boolean; workspace?: string; movedCount: number; groups: WatchlistGroup[] }> => {
    const ws = String(
      workspace ||
        (payload.groupId ? groupWorkspaceById.get(payload.groupId) : '') ||
        lastKnownGroupsWorkspace ||
        getClientWorkspaceRoot() ||
        ''
    ).trim();
    const { data } = await requestJsonV4<{
      ok: boolean;
      workspace?: string;
      workspaceRoot?: string;
      movedCount: number;
      groups: WatchlistGroup[];
    }>(appendWorkspaceQuery('/api/watchlist/groups/move', ws), {
      method: 'POST',
      ...(ws ? { headers: { 'X-SRW-Workspace': encodeWorkspaceHeader(ws) } } : {}),
      body: JSON.stringify(payload),
    });
    const resolvedWs = String(data?.workspace || data?.workspaceRoot || ws || '').trim();
    if (resolvedWs) {
      cacheGroupsWorkspace(data?.groups, resolvedWs);
    }
    return {
      ...data,
      ...(resolvedWs ? { workspace: resolvedWs } : {}),
    };
  },

  getSecurityChartV4: async (
    secid: string,
    timeframe: KlineTimeframeV4 | 'intraday' = 'day',
    asOfDate?: string | null,
    signal?: AbortSignal
  ): Promise<SecurityChartV4Response> => {
    const trimmedAsOf = asOfDate != null ? String(asOfDate).trim() : '';
    const isReplaying = trimmedAsOf.length > 0;
    const sp = new URLSearchParams({ secid, tf: timeframe });
    if (trimmedAsOf) sp.set('asOfDate', trimmedAsOf);

    try {
      const { data } = await requestJsonV4<SecurityChartV4Response>(
        `/api/v4/security/chart?${sp.toString()}`,
        { signal }
      );
      if (isReplaying) {
        return sanitizeChartByAsOfDate(data, timeframe, trimmedAsOf, { preserveQuoteMeta: true });
      }
      return sanitizeLiveChartTimeframe(data, timeframe);
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }

    // Fail closed during historical replay if /api/v4/security/chart is 404:
    // legacy /api/security/chart ignores asOfDate and returns live-adjusted (qfq) bars.
    if (isReplaying) {
      const cutoff = normalizeIsoDatePart(trimmedAsOf);
      const validCutoff = Boolean(cutoff && isValidCalendarDate(cutoff));
      return {
        ok: false,
        fetchedAt: '',
        secid,
        code: secid.replace(/^\d+\./, ''),
        secuCode: secid.replace(/^\d+\./, ''),
        marketKind: 'CN',
        currency: 'CNY',
        name: '',
        timeframe,
        asOfDate: validCutoff ? cutoff : null,
        truncatedByAsOfDate: true,
        asOfClose: null,
        klines: [],
        quote: null,
        quoteMeta: {
          verified: false,
          isFallbackKline: false,
          source: 'unavailable',
          adjustMode: 'unavailable',
          replayAnchor: validCutoff ? cutoff : null,
          asOfDate: validCutoff ? cutoff : null,
          observedAt: '',
          tradeDate: null,
        },
        intraday: {
          available: false,
          barCount: 0,
          preClose: null,
          tradeDate: validCutoff ? cutoff : '',
          points: [],
          mutedByReplay: true,
        },
        wsUrl: null,
        realtimeWsUrl: null,
        unsupportedFallback: true,
        error: '当前环境尚未挂载历史回溯行情接口，已拦截实时口径数据',
      };
    }

    // Fail closed for v4-only timeframes (month/30m/5m) when /api/v4/security/chart is 404:
    // never silently substitute wrong-period legacy timeframes (week/60m/15m).
    const legacyTf = toLegacyTimeframe(timeframe);
    if (!legacyTf) {
      return {
        ok: false,
        fetchedAt: '',
        secid,
        code: secid.replace(/^\d+\./, ''),
        secuCode: secid.replace(/^\d+\./, ''),
        marketKind: 'CN',
        currency: 'CNY',
        name: '',
        timeframe,
        asOfDate: null,
        klines: [],
        quote: null,
        quoteMeta: {
          observedAt: '',
          tradeDate: null,
          verified: false,
          isFallbackKline: false,
          source: 'unavailable',
          adjustMode: 'unavailable',
        },
        intraday: {
          available: false,
          barCount: 0,
          preClose: null,
          tradeDate: '',
          points: [],
        },
        wsUrl: null,
        realtimeWsUrl: null,
        unsupportedFallback: true,
        error: '当前环境尚未挂载该周期接口',
      };
    }

    // Graceful 404 fallback to legacy endpoints for compatible timeframes in live mode only
    try {
      const { data } = await requestJsonV4<SecurityChartV4Response>(
        `/api/security/chart?secid=${encodeURIComponent(secid)}&tf=${encodeURIComponent(legacyTf)}`,
        { signal }
      );
      return sanitizeLiveChartTimeframe(data, timeframe);
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }

    const { data } = await requestJsonV4<SecurityChartV4Response>(
      `/api/watchlist/detail?secid=${encodeURIComponent(secid)}&tf=${encodeURIComponent(legacyTf)}`,
      { signal }
    );
    return sanitizeLiveChartTimeframe(data, timeframe);
  },

  getReplayDates: async (): Promise<ReplayDatesResponse> => {
    try {
      const { data } = await requestJsonV4<ReplayDatesResponse>('/api/v4/replay/dates');
      return data;
    } catch (err: any) {
      if (err?.status === 404) {
        return {
          ok: false,
          latestDate: null,
          availableDates: [],
          archivedPacketDates: [],
          confirmedCalendarAvailable: false,
          degraded: true,
          errorCode: 'CALENDAR_UNAVAILABLE',
          source: 'fallback_404',
        };
      }
      throw err;
    }
  },

  approveBotAction: async (payload: {
    messageId: string;
    actionId: string;
    isReplaying?: boolean;
    asOfDate?: string | null;
    workspaceRoot?: string;
  }): Promise<{ ok: boolean; result?: any; libraryChanged?: boolean; state: any }> => {
    const trimmedAsOf = payload.asOfDate != null ? String(payload.asOfDate).trim() : '';
    const isReplaying = Boolean(hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying);
    if (isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止执行 AI 写库审批操作');
    }
    const pinnedWs = String(payload?.workspaceRoot ?? getClientWorkspaceRoot() ?? '').trim();
    const wsHeaders = pinnedWs ? { 'X-SRW-Workspace': encodeWorkspaceHeader(pinnedWs) } : undefined;
    try {
      const { data } = await requestJsonV4<{ ok: boolean; result?: any; libraryChanged?: boolean; state: any }>(
        '/api/v4/bot/approve',
        {
          method: 'POST',
          ...(wsHeaders ? { headers: wsHeaders } : {}),
          body: JSON.stringify({
            messageId: payload.messageId,
            actionId: payload.actionId,
            isReplaying,
            ...(trimmedAsOf ? { asOfDate: trimmedAsOf } : {}),
            ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
          }),
        }
      );
      if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
        throw createReplayBlockedError('历史回溯态下禁止执行 AI 写库审批操作');
      }
      return data;
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }

    if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止调用 AI 写库审批接口');
    }

    // Fail closed on 404: never fall back to legacy /api/bot/approve which ignores workspace pinning.
    throw Object.assign(new Error('当前服务端未挂载工作区隔离 AI 写库审批接口，已拦截跨区写入'), {
      status: 404,
      code: 'WORKSPACE_PINNING_UNSUPPORTED',
    });
  },

  undoBotBackup: async (payload: {
    backupId?: string;
    confirm?: boolean;
    isReplaying?: boolean;
    asOfDate?: string | null;
    workspaceRoot?: string;
  }): Promise<{ ok: boolean; restoredFrom: string; state: any }> => {
    const trimmedAsOf = payload.asOfDate != null ? String(payload.asOfDate).trim() : '';
    const isReplaying = Boolean(hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying);
    if (isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止执行快照撤回操作');
    }
    const pinnedWs = String(payload?.workspaceRoot ?? getClientWorkspaceRoot() ?? '').trim();
    const wsHeaders = pinnedWs ? { 'X-SRW-Workspace': encodeWorkspaceHeader(pinnedWs) } : undefined;
    try {
      const { data } = await requestJsonV4<{ ok: boolean; restoredFrom: string; state: any }>(
        '/api/v4/bot/undo-backup',
        {
          method: 'POST',
          ...(wsHeaders ? { headers: wsHeaders } : {}),
          body: JSON.stringify({
            backupId: payload.backupId,
            confirm: payload.confirm ?? true,
            isReplaying,
            ...(trimmedAsOf ? { asOfDate: trimmedAsOf } : {}),
            ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
          }),
        }
      );
      if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
        throw createReplayBlockedError('历史回溯态下禁止执行快照撤回操作');
      }
      return data;
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }

    if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止调用快照撤回接口');
    }

    // Fail closed on 404: never fall back to legacy /api/bot/undo which ignores workspace pinning.
    throw Object.assign(new Error('当前服务端未挂载工作区隔离快照撤回接口，已拦截跨区写入'), {
      status: 404,
      code: 'WORKSPACE_PINNING_UNSUPPORTED',
    });
  },

  clearBotHistory: async (payload?: {
    isReplaying?: boolean;
    asOfDate?: string | null;
    replayAsOfDate?: string | null;
    skipMemoryFlush?: boolean;
    workspaceRoot?: string;
  }): Promise<any> => {
    const trimmedAsOf = payload?.asOfDate != null ? String(payload.asOfDate).trim() : '';
    const trimmedReplayAsOf = payload?.replayAsOfDate != null ? String(payload.replayAsOfDate).trim() : '';
    const isReplaying = Boolean(hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying);
    if (isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止执行清空会话历史操作');
    }
    const pinnedWs = String(payload?.workspaceRoot ?? getClientWorkspaceRoot() ?? '').trim();
    const wsHeaders = pinnedWs ? { 'X-SRW-Workspace': encodeWorkspaceHeader(pinnedWs) } : undefined;
    try {
      const { data } = await requestJsonV4<any>(
        '/api/v4/bot/clear',
        {
          method: 'POST',
          ...(wsHeaders ? { headers: wsHeaders } : {}),
          body: JSON.stringify({
            isReplaying,
            ...(trimmedAsOf ? { asOfDate: trimmedAsOf } : {}),
            ...(trimmedReplayAsOf ? { replayAsOfDate: trimmedReplayAsOf } : {}),
            ...(payload?.skipMemoryFlush !== undefined ? { skipMemoryFlush: Boolean(payload.skipMemoryFlush) } : {}),
            ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
          }),
        }
      );
      if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
        throw createReplayBlockedError('历史回溯态下禁止执行清空会话历史操作');
      }
      return data;
    } catch (err: any) {
      if (err?.status !== 404) throw err;
    }

    if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止调用清空会话接口');
    }

    // Fail closed on 404: never fall back to legacy /api/bot/clear which ignores workspace pinning.
    throw Object.assign(new Error('当前服务端未挂载工作区隔离清空会话接口，已拦截跨区写入'), {
      status: 404,
      code: 'WORKSPACE_PINNING_UNSUPPORTED',
    });
  },

  importXueqiuWatchlist: async (payload?: {
    workspaceRoot?: string;
    isReplaying?: boolean;
    asOfDate?: string | null;
    items?: any[];
    groupOverride?: string;
  }): Promise<{
    ok: boolean;
    addedCount: number;
    skippedCount: number;
    totalAfter: number;
    workspaceRoot?: string;
  }> => {
    const trimmedAsOf = payload?.asOfDate != null ? String(payload.asOfDate).trim() : '';
    const isReplaying = Boolean(hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying);
    if (isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止执行雪球自选导入操作');
    }
    const pinnedWs = String(payload?.workspaceRoot ?? getClientWorkspaceRoot() ?? '').trim();
    const wsHeaders = pinnedWs ? { 'X-SRW-Workspace': encodeWorkspaceHeader(pinnedWs) } : undefined;
    const emitXueqiuAuthIfNeeded = (err: any) => {
      if (getClientReplayState().isReplaying || isReplaying) {
        return;
      }
      if (
        err?.status === 401 &&
        (err?.data?.code === 'XUEQIU_NOT_CONFIGURED' || err?.data?.code === 'XUEQIU_SESSION_EXPIRED') &&
        typeof window !== 'undefined'
      ) {
        window.dispatchEvent(
          new CustomEvent('srw-xueqiu-auth-required', {
            detail: {
              code: err.data.code,
              sessionExpired: Boolean(err.data.sessionExpired),
              message: err.data.error || err.data.message || err.message || '',
              url: '/api/v4/watchlist/xueqiu-import',
              autoLaunch: true,
            },
          })
        );
      }
    };
    try {
      const { data } = await requestJsonV4<{
        ok: boolean;
        addedCount: number;
        skippedCount: number;
        totalAfter: number;
        workspaceRoot?: string;
        workspace?: string;
      }>(appendWorkspaceQuery('/api/v4/watchlist/xueqiu-import', pinnedWs), {
        method: 'POST',
        ...(wsHeaders ? { headers: wsHeaders } : {}),
        body: JSON.stringify({
          isReplaying,
          ...(trimmedAsOf ? { asOfDate: trimmedAsOf } : {}),
          ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
          ...(payload?.items !== undefined ? { items: payload.items } : {}),
          ...(payload?.groupOverride !== undefined ? { groupOverride: payload.groupOverride } : {}),
        }),
      });
      if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
        throw createReplayBlockedError('历史回溯态下禁止执行雪球自选导入操作');
      }
      const resolvedWs = String(data?.workspaceRoot || data?.workspace || '').trim();
      return {
        ...data,
        ...(resolvedWs ? { workspaceRoot: resolvedWs } : {}),
      };
    } catch (err: any) {
      if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying || isReplaying) {
        throw createReplayBlockedError('历史回溯态下禁止执行雪球自选导入操作');
      }
      if (err?.status !== 404) {
        emitXueqiuAuthIfNeeded(err);
        throw err;
      }
    }

    if (hasPayloadReplayFlag(payload) || getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止调用雪球自选导入接口');
    }

    // Fail closed on 404: never fall back to legacy /api/xueqiu/watchlist/import which ignores workspace pinning.
    throw Object.assign(new Error('当前服务端未挂载工作区隔离雪球自选导入接口，已拦截跨区写入'), {
      status: 404,
      code: 'WORKSPACE_PINNING_UNSUPPORTED',
    });
  },

  listQuantRunsV4: async (params?: {
    asOfDate?: string | null;
    limit?: number;
  }): Promise<{ ok: boolean; runs: BacktestRunSummary[] }> => {
    const qs = new URLSearchParams();
    const asOf = params?.asOfDate != null ? String(params.asOfDate).trim() : '';
    if (asOf) qs.set('asOfDate', asOf);
    if (params?.limit && Number.isFinite(params.limit) && params.limit > 0) {
      qs.set('limit', String(Math.trunc(params.limit)));
    }
    const query = qs.toString();
    const { data } = await requestJsonV4<{ ok: boolean; runs: BacktestRunSummary[] }>(
      `/api/quant/runs${query ? `?${query}` : ''}`
    );
    return data;
  },

  // --- Wave 2: Forward Return Engine (F8) ---
  getForwardReturns: async (
    payload: ForwardReturnsRequest,
    signal?: AbortSignal
  ): Promise<ForwardReturnsResponse> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<ForwardReturnsResponse>('/api/market/forward-returns', {
      method: 'POST',
      signal,
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify(payload),
    });
    const cleanResults: Record<string, ForwardReturnItem> = {};
    if (data?.results && typeof data.results === 'object') {
      for (const [k, v] of Object.entries(data.results)) {
        cleanResults[k] = sanitizeForwardReturnItem(v);
      }
    }
    return {
      ...data,
      results: cleanResults,
      ...(data?.error ? { error: sanitizeDisplayTextV4(data.error) } : {}),
    };
  },

  // --- Wave 2: Pluggable Market Hunter (F10) ---
  getHunterCycleMatrix: async (
    params: {
      market: HunterMarket;
      asOfDate?: string | null;
      days?: number;
      excludeSt?: boolean;
      thresholdPct?: number;
    },
    signal?: AbortSignal
  ): Promise<HunterCycleMatrixResponse> => {
    const qs = new URLSearchParams();
    qs.set('market', params.market);
    if (params.asOfDate) qs.set('asOfDate', params.asOfDate);
    if (params.days != null) qs.set('days', String(params.days));
    if (params.excludeSt !== undefined) qs.set('excludeSt', params.excludeSt ? '1' : '0');
    if (params.thresholdPct != null && Number.isFinite(params.thresholdPct)) {
      qs.set('thresholdPct', String(params.thresholdPct));
    }
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<any>(
      `/api/hunter/cycle-matrix?${qs.toString()}`,
      { signal, ...(wsHeaders ? { headers: wsHeaders } : {}) }
    );
    return normalizeHunterCycleMatrixResponse(data);
  },

  getHunterEntityTrend: async (
    params: {
      market: HunterMarket;
      key: string;
      asOfDate?: string | null;
      days?: number;
      thresholdPct?: number;
      excludeSt?: boolean;
    },
    signal?: AbortSignal
  ): Promise<HunterEntityTrendResponse> => {
    const qs = new URLSearchParams();
    qs.set('market', params.market);
    qs.set('key', params.key);
    if (params.asOfDate) qs.set('asOfDate', params.asOfDate);
    if (params.days != null) qs.set('days', String(params.days));
    if (params.thresholdPct != null && Number.isFinite(params.thresholdPct)) {
      qs.set('thresholdPct', String(params.thresholdPct));
    }
    if (params.excludeSt !== undefined) qs.set('excludeSt', params.excludeSt ? '1' : '0');
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<HunterEntityTrendResponse>(
      `/api/hunter/entity-trend?${qs.toString()}`,
      { signal, ...(wsHeaders ? { headers: wsHeaders } : {}) }
    );
    return {
      ...data,
      ...(data?.error ? { error: sanitizeDisplayTextV4(data.error) } : {}),
    };
  },

  screenHunterPool: async (
    payload: {
      market: HunterMarket;
      asOfDate?: string | null;
      windowDays: 5 | 10 | 20 | 30;
      entityKey?: string | null;
      excludeSt?: boolean;
      dedupe?: boolean;
      thresholdPct?: number;
      minPct?: number;
      maxPct?: number;
      minAmountYi?: number;
      minTurnoverPct?: number;
      signalIds?: string[];
      onlyLeader?: boolean;
      includeForwardReturns?: boolean;
      attachForwardReturns?: boolean;
    },
    signal?: AbortSignal
  ): Promise<HunterScreenPoolResponse> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const attachFwd = payload.attachForwardReturns ?? payload.includeForwardReturns ?? Boolean(payload.asOfDate);
    const { data } = await requestJsonV4<any>('/api/hunter/screen-pool', {
      method: 'POST',
      signal,
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify({
        ...payload,
        themeKey: payload.entityKey || undefined,
        attachForwardReturns: attachFwd,
        includeForwardReturns: attachFwd,
      }),
    });
    return {
      ...data,
      items: Array.isArray(data?.items)
        ? data.items.map((row: any) => normalizeHunterPoolRow(row, payload.market))
        : [],
      ...(data?.error ? { error: sanitizeDisplayTextV4(data.error) } : {}),
    };
  },

  getHunterTasks: async (): Promise<{ ok: boolean; items: HunterAutoTaskItem[] }> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; items?: HunterAutoTaskItem[]; tasks?: HunterAutoTaskItem[] }>(
      '/api/hunter/tasks',
      wsHeaders ? { headers: wsHeaders } : undefined
    );
    const rawItems = Array.isArray(data?.items) ? data.items : Array.isArray(data?.tasks) ? data.tasks : [];
    return {
      ok: Boolean(data?.ok),
      items: rawItems.map((it: any) => ({
        ...it,
        criteria: pickHunterTaskCriteria(it?.criteria, it?.filter),
      })),
    };
  },

  saveHunterAutoTask: async (payload: {
    name: string;
    market: HunterMarket;
    criteria?: Record<string, unknown>;
    filter?: Record<string, unknown>;
    schedule?: 'post_close' | 'intraday' | 'manual';
    enabled?: boolean;
    id?: string;
  }): Promise<{ ok: boolean; task: HunterAutoTaskItem }> => {
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止保存盘后自动选股任务');
    }
    const criteriaObj = pickHunterTaskCriteria(payload.criteria, payload.filter);
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; task: HunterAutoTaskItem }>('/api/hunter/tasks', {
      method: 'POST',
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify({
        ...payload,
        criteria: criteriaObj,
        filter: criteriaObj,
      }),
    });
    const rawTask = data?.task;
    return {
      ...data,
      ok: Boolean(data?.ok),
      task: rawTask
        ? {
            ...rawTask,
            criteria: pickHunterTaskCriteria(rawTask?.criteria, rawTask?.filter, criteriaObj),
          }
        : rawTask,
    };
  },

  // --- Wave 2: White-Box Signal Matrix, Stream & Replay (F11) ---
  getSignalCatalog: async (signal?: AbortSignal): Promise<{ ok: boolean; items: WhiteBoxSignalCatalogItem[] }> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; items: WhiteBoxSignalCatalogItem[] }>('/api/signals/catalog', {
      signal,
      ...(wsHeaders ? { headers: wsHeaders } : {}),
    });
    return {
      ...data,
      items: Array.isArray(data?.items)
        ? data.items.map((item) => ({
            ...item,
            label: sanitizeDisplayTextV4(item.label),
            school: item.school != null ? sanitizeDisplayTextV4(item.school) : item.school,
            logicHint: sanitizeDisplayTextV4(item.logicHint),
          }))
        : [],
    };
  },

  scanSignalMatrix: async (payload: {
    selections: SignalMatrixSelection[];
    combineMode: SignalCombineMode;
    barMode: SignalBarMode;
    poolScope: 'watchlist' | 'hunter_active' | 'hunter' | 'watchlist_and_hunter' | 'custom';
    secids?: string[];
  }): Promise<{ ok: boolean; scannedCount: number; cappedPool?: boolean; items: AlertTriggerRecord[] }> => {
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下已静默实时信号矩阵扫描，请切换至历史预警回放');
    }
    const wsHeaders = getWorkspaceHeadersV4();
    const normalizedScope = normalizePoolScopeV4(payload.poolScope);
    const { data } = await requestJsonV4<any>('/api/signals/scan', {
      method: 'POST',
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify({
        ...payload,
        poolScope: normalizedScope,
      }),
    });
    const rawItems: AlertTriggerRecord[] = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.triggers)
      ? data.triggers
      : [];
    return {
      ok: Boolean(data?.ok),
      scannedCount: Number(data?.scannedCount ?? data?.scannedPoolCount ?? 0),
      cappedPool: Boolean(data?.cappedPool),
      items: rawItems.map((item) => ({
        ...item,
        signalLabel: sanitizeDisplayTextV4(item.signalLabel),
      })),
    };
  },

  getSignalTasks: async (): Promise<{ ok: boolean; items: SignalMonitorTaskItem[] }> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; items?: SignalMonitorTaskItem[]; tasks?: SignalMonitorTaskItem[] }>(
      '/api/signals/tasks',
      wsHeaders ? { headers: wsHeaders } : undefined
    );
    return {
      ok: Boolean(data?.ok),
      items: Array.isArray(data?.items) ? data.items : Array.isArray(data?.tasks) ? data.tasks : [],
    };
  },

  saveSignalMonitorTask: async (payload: {
    name: string;
    schedule: 'realtime' | 'post_close';
    selections: SignalMatrixSelection[];
    combineMode: SignalCombineMode;
    barMode: SignalBarMode;
    poolScope: 'watchlist' | 'hunter_active' | 'hunter' | 'watchlist_and_hunter' | 'custom';
    secids?: string[];
  }): Promise<{ ok: boolean; task: SignalMonitorTaskItem }> => {
    if (getClientReplayState().isReplaying) {
      throw createReplayBlockedError('历史回溯态下禁止开启实时或盘后自动预警监控');
    }
    const wsHeaders = getWorkspaceHeadersV4();
    const normalizedScope = normalizePoolScopeV4(payload.poolScope);
    const { data } = await requestJsonV4<{ ok: boolean; task: SignalMonitorTaskItem }>('/api/signals/tasks', {
      method: 'POST',
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify({
        ...payload,
        poolScope: normalizedScope,
      }),
    });
    return data;
  },

  getSignalStream: async (params?: {
    since?: string;
    date?: string;
    market?: string;
    timeframe?: string;
    signalId?: string;
    source?: string;
    unreadOnly?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<SignalStreamResponse> => {
    const qs = new URLSearchParams();
    if (params?.since) qs.set('since', params.since);
    if (params?.date) qs.set('date', params.date);
    if (params?.market) qs.set('market', params.market);
    if (params?.timeframe) qs.set('timeframe', params.timeframe);
    if (params?.signalId) qs.set('signalId', params.signalId);
    if (params?.source) qs.set('source', params.source);
    if (params?.unreadOnly) qs.set('unreadOnly', '1');
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.offset != null) qs.set('offset', String(params.offset));
    const query = qs.toString();
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<SignalStreamResponse>(
      `/api/signals/stream${query ? `?${query}` : ''}`,
      wsHeaders ? { headers: wsHeaders } : undefined
    );
    const items = Array.isArray(data?.items)
      ? data.items.map((item) => ({
          ...item,
          signalLabel: sanitizeDisplayTextV4(item.signalLabel),
        }))
      : [];
    const total = typeof data?.total === 'number' && Number.isFinite(data.total) ? data.total : items.length;
    const offsetVal = typeof params?.offset === 'number' ? params.offset : Number((data as any)?.offset ?? 0);
    const hasMore = typeof data?.hasMore === 'boolean' ? data.hasMore : offsetVal + items.length < total;
    return {
      ...data,
      items,
      total,
      hasMore,
      ...(data?.error ? { error: sanitizeDisplayTextV4(data.error) } : {}),
    };
  },

  markSignalsRead: async (payload: {
    ids?: string[];
    all?: boolean;
  }): Promise<{ ok: boolean; unreadCount: number }> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; unreadCount: number }>('/api/signals/mark-read', {
      method: 'POST',
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify(payload),
    });
    return data;
  },

  replaySignals: async (
    payload: SignalReplayRequest,
    signal?: AbortSignal
  ): Promise<SignalReplayResponse> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const normalizedScope = normalizePoolScopeV4(payload.poolScope);
    const { data } = await requestJsonV4<any>('/api/signals/replay', {
      method: 'POST',
      signal,
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify({
        ...payload,
        poolScope: normalizedScope,
      }),
    });
    const items = Array.isArray(data?.items)
      ? data.items.map((item: any) => ({
          ...item,
          signalLabel: sanitizeDisplayTextV4(item.signalLabel),
          forwardReturn: item.forwardReturn ? sanitizeForwardReturnItem(item.forwardReturn) : item.forwardReturn ?? null,
        }))
      : [];
    const rawSummary = data?.summary;
    const summary = {
      totalHits: Number(rawSummary?.totalHits ?? data?.totalTriggers ?? items.length),
      win1dPct: rawSummary?.win1dPct ?? rawSummary?.winRateNext1Pct ?? null,
      win5dPct: rawSummary?.win5dPct ?? rawSummary?.winRateNext5Pct ?? null,
    };
    return {
      ...data,
      scannedCount: Number(data?.scannedCount ?? data?.scannedPoolCount ?? 0),
      cappedPool: Boolean(data?.cappedPool),
      items,
      summary,
      ...(data?.error ? { error: sanitizeDisplayTextV4(data.error) } : {}),
    };
  },

  // --- 三通道选股扫描引擎 + 催化实证两段式闸门 + 组合配额 ---
  scanThreeChannels: async (
    params?: {
      asOfDate?: string | null;
      totalCapPctOverride?: number | null;
      portfolioMode?: PortfolioQuotaMode;
      forceRefresh?: boolean;
    },
    signal?: AbortSignal
  ): Promise<ThreeChannelScanResponse> => {
    const qs = new URLSearchParams();
    if (params?.asOfDate && String(params.asOfDate).trim()) qs.set('asOfDate', String(params.asOfDate).trim());
    if (params?.totalCapPctOverride != null && Number.isFinite(Number(params.totalCapPctOverride))) {
      qs.set('totalCapPctOverride', String(params.totalCapPctOverride));
    }
    if (params?.portfolioMode) qs.set('portfolioMode', params.portfolioMode);
    if (params?.forceRefresh) qs.set('forceRefresh', '1');
    const query = qs.toString();
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<ThreeChannelScanResponse>(
      `/api/v4/three-channel/scan${query ? `?${query}` : ''}`,
      {
        signal,
        ...(wsHeaders ? { headers: wsHeaders } : {}),
      }
    );
    return data;
  },

  saveThreeChannelCatalystOverride: async (payload: {
    date: string;
    code: string;
    url: string;
    note?: string;
    title?: string;
  }): Promise<{ ok: boolean; override?: any; overrides?: any; error?: string }> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; override?: any; overrides?: any; error?: string }>(
      '/api/v4/three-channel/catalyst-override',
      {
        method: 'POST',
        ...(wsHeaders ? { headers: wsHeaders } : {}),
        body: JSON.stringify(payload),
      }
    );
    return data;
  },

  deleteThreeChannelCatalystOverride: async (payload: {
    date: string;
    code: string;
  }): Promise<{ ok: boolean; removed?: boolean; error?: string }> => {
    const qs = new URLSearchParams({ date: payload.date, code: payload.code });
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<{ ok: boolean; removed?: boolean; error?: string }>(
      `/api/v4/three-channel/catalyst-override?${qs.toString()}`,
      {
        method: 'DELETE',
        ...(wsHeaders ? { headers: wsHeaders } : {}),
        body: JSON.stringify(payload),
      }
    );
    return data;
  },

  runThreeChannelCatalystAiCheck: async (payload: {
    code: string;
    name?: string;
    date?: string;
    providerOverride?: string;
  }): Promise<CatalystAiCheckResponse> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<CatalystAiCheckResponse>(
      '/api/v4/three-channel/catalyst-ai-check',
      {
        method: 'POST',
        timeoutMs: 180_000,
        ...(wsHeaders ? { headers: wsHeaders } : {}),
        body: JSON.stringify(payload),
      }
    );
    return data;
  },

  computeThreeChannelQuota: async (payload: {
    scanResult: any;
    mode: PortfolioQuotaMode;
    totalPositionCapPct?: number | null;
    existingHoldings?: any[];
    config?: Record<string, any>;
  }): Promise<PortfolioQuotaResponse> => {
    const wsHeaders = getWorkspaceHeadersV4();
    const { data } = await requestJsonV4<PortfolioQuotaResponse>('/api/v4/three-channel/quota', {
      method: 'POST',
      ...(wsHeaders ? { headers: wsHeaders } : {}),
      body: JSON.stringify(payload),
    });
    return data;
  },
};
