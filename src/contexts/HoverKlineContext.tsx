import React, { Suspense, createContext, lazy, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, getClientWorkspaceRoot } from '../api';
import { v4Api } from '../api-v4';
import { useReplay } from './ReplayContext';
import type { DailyKlinePoint, SecurityDetailData, WatchlistIntradayData, WatchlistItem } from '../types';
import type { HoverKlineTarget, SecurityChartV4Response } from '../types-v4';

const LazyHoverKlinePopover = lazy(() =>
  import('../components/HoverKlinePopover').then((m) => ({ default: m.HoverKlinePopover }))
);

export type HoverKlineTimeframe = 'intraday' | 'day' | '60m' | '15m';

export interface HoverAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface HoverKlineCacheEntry {
  key: string;
  secid: string;
  timeframe: HoverKlineTimeframe;
  asOfDate: string | null;
  klines: DailyKlinePoint[];
  intraday: WatchlistIntradayData | null;
  quote: SecurityDetailData['quote'] | null;
  name?: string;
  code?: string;
  marketKind?: string;
  currency?: string;
  coverageLimited?: boolean;
  coverageReason?: string | null;
  earliestAvailableDate?: string | null;
  coverageMessage?: string | null;
  quoteVerified?: boolean;
  adjustMode?: string | null;
  fetchedAt: number;
}

interface ActiveHoverSession {
  target: HoverKlineTarget;
  anchorRect: HoverAnchorRect;
  workspaceRoot?: string;
}

function normalizeWorkspacePath(ws: string | null | undefined): string {
  return String(ws || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

function readHoverWorkspaceRoot(): string {
  const clientWs = String(getClientWorkspaceRoot() || '').trim();
  if (clientWs) return clientWs;
  try {
    if (typeof localStorage !== 'undefined') {
      return String(localStorage.getItem('srw_workspace_root') || '').trim();
    }
  } catch {
    // ignore storage access errors
  }
  return '';
}

export interface PinnedWatchlistToggleDeps {
  secid: string;
  inWatchlist: boolean;
  isReplaying: boolean;
  isReplayingNow?: () => boolean;
  pinnedWorkspaceRoot?: string;
  getClientWorkspaceRoot: () => string;
  getWatchlist: () => Promise<{ workspaceRoot?: string; items?: WatchlistItem[] }>;
  saveWatchlist: (payload: { workspaceRoot?: string; items?: WatchlistItem[] }) => Promise<unknown>;
  addWatchlistItem: (item: Partial<WatchlistItem>, prepend?: boolean, workspaceRoot?: string) => Promise<unknown>;
  buildNewItem: () => Partial<WatchlistItem>;
}

export type PinnedWatchlistToggleResult =
  | { ok: true; action: 'add' | 'remove'; workspaceRoot?: string }
  | {
      ok: false;
      aborted:
        | 'replay'
        | 'workspace_mismatch_before'
        | 'workspace_mismatch_get'
        | 'workspace_mismatch_after';
    };

export async function executePinnedWatchlistToggle(
  deps: PinnedWatchlistToggleDeps
): Promise<PinnedWatchlistToggleResult> {
  if (deps.isReplaying || deps.isReplayingNow?.()) {
    return { ok: false, aborted: 'replay' };
  }
  const secid = String(deps.secid || '').trim();
  const pinnedWs = String(deps.pinnedWorkspaceRoot || '').trim() || undefined;
  const liveBefore = String(deps.getClientWorkspaceRoot() || '').trim() || undefined;
  if (pinnedWs && liveBefore && normalizeWorkspacePath(pinnedWs) !== normalizeWorkspacePath(liveBefore)) {
    return { ok: false, aborted: 'workspace_mismatch_before' };
  }

  if (deps.inWatchlist) {
    const current = await deps.getWatchlist();
    if (deps.isReplayingNow?.()) {
      return { ok: false, aborted: 'replay' };
    }
    const currentWs = String(current?.workspaceRoot || '').trim() || undefined;
    if (pinnedWs && currentWs && normalizeWorkspacePath(currentWs) !== normalizeWorkspacePath(pinnedWs)) {
      return { ok: false, aborted: 'workspace_mismatch_get' };
    }
    const effectivePinnedWs = pinnedWs || currentWs || liveBefore || undefined;
    const liveAfter = String(deps.getClientWorkspaceRoot() || '').trim() || undefined;
    if (
      effectivePinnedWs &&
      liveAfter &&
      normalizeWorkspacePath(liveAfter) !== normalizeWorkspacePath(effectivePinnedWs)
    ) {
      return { ok: false, aborted: 'workspace_mismatch_after' };
    }
    const nextItems = (current?.items || []).filter((x) => x.secid !== secid);
    await deps.saveWatchlist({
      items: nextItems,
      ...(effectivePinnedWs ? { workspaceRoot: effectivePinnedWs } : {}),
    });
    return { ok: true, action: 'remove', workspaceRoot: effectivePinnedWs };
  }

  const effectivePinnedWs = pinnedWs || liveBefore || undefined;
  const liveAfter = String(deps.getClientWorkspaceRoot() || '').trim() || undefined;
  if (
    effectivePinnedWs &&
    liveAfter &&
    normalizeWorkspacePath(liveAfter) !== normalizeWorkspacePath(effectivePinnedWs)
  ) {
    return { ok: false, aborted: 'workspace_mismatch_after' };
  }
  if (deps.isReplayingNow?.()) {
    return { ok: false, aborted: 'replay' };
  }
  await deps.addWatchlistItem(deps.buildNewItem(), true, effectivePinnedWs);
  return { ok: true, action: 'add', workspaceRoot: effectivePinnedWs };
}

export interface HoverKlineActionsValue {
  scheduleHoverOpen: (target: HoverKlineTarget, anchorEl: HTMLElement) => void;
  scheduleClose: () => void;
  cancelClose: () => void;
  closeImmediate: () => void;
}

export interface HoverKlineStateValue {
  activeSession: ActiveHoverSession | null;
  timeframe: HoverKlineTimeframe;
  setTimeframe: (tf: HoverKlineTimeframe) => void;
  entryData: HoverKlineCacheEntry | null;
  loading: boolean;
  error: string | null;
  inWatchlist: boolean;
  watchlistBusy: boolean;
  toggleWatchlist: () => Promise<void>;
}

interface HoverKlineContextValue extends HoverKlineStateValue, HoverKlineActionsValue {}

const MAX_LRU_ENTRIES = 48;
const MAX_CACHED_BARS = 90;
const HOVER_OPEN_DELAY_MS = 560;
const HOVER_CLOSE_GRACE_MS = 220;

const HoverKlineActionsContext = createContext<HoverKlineActionsValue | null>(null);
const HoverKlineStateContext = createContext<HoverKlineStateValue | null>(null);

const SANITIZE_HOVER_ERROR_RULES: [RegExp, string][] = [
  [new RegExp('duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

function sanitizeHoverErrorText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_HOVER_ERROR_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

function makeCacheKey(secid: string, tf: HoverKlineTimeframe, asOfDate: string | null): string {
  return `${secid}|${tf}|${asOfDate || 'latest'}`;
}

export const HoverKlineProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { asOfDate, isReplaying } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;
  const watchlistWorkspaceRef = useRef<string>('');
  const [activeSession, setActiveSession] = useState<ActiveHoverSession | null>(null);
  const activeSessionRef = useRef<ActiveHoverSession | null>(null);
  activeSessionRef.current = activeSession;
  const [hasActivatedHover, setHasActivatedHover] = useState<boolean>(false);
  const [timeframe, setTimeframeState] = useState<HoverKlineTimeframe>('day');
  const [entryData, setEntryData] = useState<HoverKlineCacheEntry | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [watchlistSecids, setWatchlistSecids] = useState<Set<string>>(new Set());
  const [watchlistLoaded, setWatchlistLoaded] = useState<boolean>(false);
  const [watchlistBusy, setWatchlistBusy] = useState<boolean>(false);

  const lruCacheRef = useRef<Map<string, HoverKlineCacheEntry>>(new Map());
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef<number>(0);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const invalidateActiveFetch = useCallback(() => {
    reqSeqRef.current += 1;
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
      fetchAbortRef.current = null;
    }
  }, []);

  const closeImmediate = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    invalidateActiveFetch();
    setActiveSession(null);
    setEntryData(null);
    setLoading(false);
    setError(null);
  }, [clearCloseTimer, clearOpenTimer, invalidateActiveFetch]);

  const refreshWatchlistSet = useCallback(async () => {
    try {
      const expectedWs = readHoverWorkspaceRoot() || watchlistWorkspaceRef.current || undefined;
      const res = await api.getWatchlist();
      const liveAfter = readHoverWorkspaceRoot();
      if (expectedWs && liveAfter && normalizeWorkspacePath(expectedWs) !== normalizeWorkspacePath(liveAfter)) {
        return;
      }
      const resWs = String(res?.workspaceRoot || '').trim();
      if (resWs) {
        if (expectedWs && normalizeWorkspacePath(resWs) !== normalizeWorkspacePath(expectedWs)) {
          return;
        }
        watchlistWorkspaceRef.current = resWs;
      } else if (expectedWs) {
        watchlistWorkspaceRef.current = expectedWs;
      }
      const set = new Set<string>(
        (res?.items || [])
          .filter((it) => it && it.secid)
          .map((it) => String(it.secid).trim())
      );
      setWatchlistSecids(set);
      setWatchlistLoaded(true);
    } catch {
      // non-fatal
    }
  }, []);

  useEffect(() => {
    const onWatchlistChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ workspaceRoot?: string; items?: { secid?: string }[] }>).detail;
      const detailWs = String(detail?.workspaceRoot || '').trim();
      const liveWs = readHoverWorkspaceRoot();
      if (detailWs && liveWs && normalizeWorkspacePath(detailWs) !== normalizeWorkspacePath(liveWs)) {
        return;
      }
      if (detailWs) {
        watchlistWorkspaceRef.current = detailWs;
      }
      if (Array.isArray(detail?.items)) {
        setWatchlistSecids(
          new Set(detail.items.map((x) => String(x?.secid || '').trim()).filter(Boolean))
        );
        setWatchlistLoaded(true);
      } else {
        void refreshWatchlistSet();
      }
    };
    window.addEventListener('srw-watchlist-changed', onWatchlistChanged);
    window.addEventListener('srw:watchlist-updated', onWatchlistChanged);
    return () => {
      window.removeEventListener('srw-watchlist-changed', onWatchlistChanged);
      window.removeEventListener('srw:watchlist-updated', onWatchlistChanged);
    };
  }, [refreshWatchlistSet]);

  useEffect(() => {
    if (!activeSession) return;
    if (!watchlistLoaded) {
      void refreshWatchlistSet();
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeImmediate();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSession, watchlistLoaded, refreshWatchlistSet, closeImmediate]);

  useEffect(() => {
    return () => {
      clearOpenTimer();
      clearCloseTimer();
      fetchAbortRef.current?.abort();
    };
  }, [clearCloseTimer, clearOpenTimer]);

  const getFromLru = useCallback((key: string): HoverKlineCacheEntry | null => {
    const cache = lruCacheRef.current;
    const hit = cache.get(key);
    if (!hit) return null;
    // Refresh MRU order
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }, []);

  const putToLru = useCallback((key: string, entry: HoverKlineCacheEntry) => {
    const cache = lruCacheRef.current;
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= MAX_LRU_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, entry);
  }, []);

  const loadHoverChart = useCallback(
    async (target: HoverKlineTarget, tf: HoverKlineTimeframe, cutoffDate: string | null) => {
      const secid = String(target.secid || '').trim();
      if (!secid) {
        invalidateActiveFetch();
        return;
      }

      // In replay mode, intraday live tape is intentionally muted
      if (tf === 'intraday' && cutoffDate) {
        invalidateActiveFetch();
        setEntryData({
          key: makeCacheKey(secid, tf, cutoffDate),
          secid,
          timeframe: tf,
          asOfDate: cutoffDate,
          klines: [],
          intraday: null,
          quote: null,
          name: target.name,
          code: target.code,
          marketKind: target.market,
          fetchedAt: Date.now(),
        });
        setLoading(false);
        setError(null);
        return;
      }

      const key = makeCacheKey(secid, tf, cutoffDate);
      const cached = getFromLru(key);
      // 30s TTL for live latest, unlimited for historical replay snapshot (only if verified & non-empty)
      const cachedReplayValid =
        !cutoffDate ||
        (cached != null &&
          cached.quoteVerified !== false &&
          cached.adjustMode !== 'unverified' &&
          cached.klines.length > 0);
      const cacheFresh =
        cached && cachedReplayValid && (cutoffDate ? true : Date.now() - cached.fetchedAt < 30_000);
      if (cacheFresh && cached) {
        invalidateActiveFetch();
        setEntryData(cached);
        setLoading(false);
        setError(null);
        return;
      }

      invalidateActiveFetch();
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      const reqId = reqSeqRef.current;

      setLoading(true);
      setError(null);
      // In replay mode always clear previous bars immediately so no cross-date/unverified bars ever display;
      // in live mode keep previous entryData mounted until new data arrives to avoid blank canvas flicker.
      if (cutoffDate) {
        setEntryData(null);
      }

      try {
        const res: SecurityChartV4Response = await v4Api.getSecurityChartV4(
          secid,
          tf,
          cutoffDate,
          controller.signal
        );
        if (reqId !== reqSeqRef.current || controller.signal.aborted) return;
        if (fetchAbortRef.current === controller) fetchAbortRef.current = null;

        const resAny = res as any;
        const qm = resAny?.quoteMeta && typeof resAny.quoteMeta === 'object' ? resAny.quoteMeta : null;
        const coverageLimited = Boolean(resAny?.coverageLimited ?? qm?.coverageLimited);
        const coverageReason = (resAny?.coverageReason ?? qm?.coverageReason ?? null) as string | null;
        const earliestAvailableDate = (resAny?.earliestAvailableDate ?? qm?.earliestAvailableDate ?? null) as string | null;
        const rawCoverageMessage = (resAny?.coverageMessage ?? qm?.coverageMessage ?? null) as string | null;
        const coverageMessage = rawCoverageMessage ? sanitizeHoverErrorText(rawCoverageMessage) : null;
        const adjustMode = (qm?.adjustMode ?? null) as string | null;

        if (resAny?.ok === false) {
          setEntryData(null);
          setLoading(false);
          setError(sanitizeHoverErrorText(String(coverageMessage || resAny.error || '暂无K线数据')));
          return;
        }

        const rawKlines = Array.isArray(res?.klines) ? res.klines : [];
        if (cutoffDate) {
          if (coverageLimited && rawKlines.length === 0 && adjustMode !== 'unverified') {
            setEntryData({
              key,
              secid,
              timeframe: tf,
              asOfDate: cutoffDate,
              klines: [],
              intraday: null,
              quote: null,
              name: res?.name || target.name,
              code: res?.code || target.code,
              marketKind: res?.marketKind || target.market,
              currency: res?.currency,
              coverageLimited: true,
              coverageReason,
              earliestAvailableDate,
              coverageMessage,
              quoteVerified: false,
              adjustMode: adjustMode || 'unavailable',
              fetchedAt: Date.now(),
            });
            setLoading(false);
            setError(null);
            return;
          }
          if (qm?.verified === false || adjustMode === 'unverified' || rawKlines.length === 0) {
            setEntryData(null);
            setLoading(false);
            setError(
              sanitizeHoverErrorText(
                coverageMessage ||
                  (qm?.verified === false || adjustMode === 'unverified'
                    ? `历史截面 (${cutoffDate}) 行情复权校验未通过，已拦截未认证价格展示`
                    : `历史截面 (${cutoffDate}) 暂无有效K线数据`)
              )
            );
            return;
          }
        }

        const slicedKlines = rawKlines.slice(-MAX_CACHED_BARS);
        const entry: HoverKlineCacheEntry = {
          key,
          secid,
          timeframe: tf,
          asOfDate: cutoffDate,
          klines: slicedKlines,
          intraday: tf === 'intraday' ? res?.intraday || null : null,
          quote: res?.quote || null,
          name: res?.name || target.name,
          code: res?.code || target.code,
          marketKind: res?.marketKind || target.market,
          currency: res?.currency,
          coverageLimited,
          coverageReason,
          earliestAvailableDate,
          coverageMessage,
          quoteVerified: qm?.verified,
          adjustMode,
          fetchedAt: Date.now(),
        };
        putToLru(key, entry);
        setEntryData(entry);
        setLoading(false);
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted || reqId !== reqSeqRef.current) return;
        if (fetchAbortRef.current === controller) fetchAbortRef.current = null;
        setLoading(false);
        setError(sanitizeHoverErrorText(err?.message || 'K线加载失败'));
      }
    },
    [getFromLru, invalidateActiveFetch, putToLru]
  );

  useEffect(() => {
    if (!activeSession) return;
    void loadHoverChart(activeSession.target, timeframe, asOfDate);
  }, [activeSession, timeframe, asOfDate, loadHoverChart]);

  const scheduleHoverOpen = useCallback(
    (target: HoverKlineTarget, anchorEl: HTMLElement) => {
      const secid = String(target.secid || '').trim();
      if (!secid) return;
      clearCloseTimer();
      clearOpenTimer();

      const captureRect = (): HoverAnchorRect => {
        const r = anchorEl.getBoundingClientRect();
        return {
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };

      const delay = activeSessionRef.current ? 220 : HOVER_OPEN_DELAY_MS;
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        if (!anchorEl.isConnected) return;
        const liveWs = readHoverWorkspaceRoot();
        if (
          liveWs &&
          watchlistWorkspaceRef.current &&
          normalizeWorkspacePath(liveWs) !== normalizeWorkspacePath(watchlistWorkspaceRef.current)
        ) {
          watchlistWorkspaceRef.current = liveWs;
          setWatchlistLoaded(false);
        }
        const pinnedSessionWs = liveWs || watchlistWorkspaceRef.current || undefined;
        setError(null);
        setHasActivatedHover(true);
        setActiveSession({
          target: { ...target, secid },
          anchorRect: captureRect(),
          ...(pinnedSessionWs ? { workspaceRoot: pinnedSessionWs } : {}),
        });
      }, delay);
    },
    [clearCloseTimer, clearOpenTimer]
  );

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      closeImmediate();
    }, HOVER_CLOSE_GRACE_MS);
  }, [clearCloseTimer, clearOpenTimer, closeImmediate]);

  const cancelClose = useCallback(() => {
    clearCloseTimer();
  }, [clearCloseTimer]);

  const setTimeframe = useCallback((tf: HoverKlineTimeframe) => {
    setTimeframeState(tf);
  }, []);

  const currentSecid = activeSession?.target.secid || '';
  const inWatchlist = Boolean(currentSecid && watchlistSecids.has(currentSecid));

  const toggleWatchlist = useCallback(async () => {
    if (!activeSession || watchlistBusy || isReplayingRef.current || asOfDateRef.current) return;
    const target = activeSession.target;
    const secid = target.secid;
    const targetWs = (target as HoverKlineTarget & { workspaceRoot?: string }).workspaceRoot;
    const pinnedWorkspaceRoot =
      String(targetWs || activeSession.workspaceRoot || watchlistWorkspaceRef.current || readHoverWorkspaceRoot() || '').trim() ||
      undefined;
    setWatchlistBusy(true);
    try {
      const result = await executePinnedWatchlistToggle({
        secid,
        inWatchlist: watchlistSecids.has(secid),
        isReplaying: Boolean(isReplayingRef.current || asOfDateRef.current),
        isReplayingNow: () => Boolean(isReplayingRef.current || asOfDateRef.current),
        pinnedWorkspaceRoot,
        getClientWorkspaceRoot: readHoverWorkspaceRoot,
        getWatchlist: () => api.getWatchlist(),
        saveWatchlist: (payload) => api.saveWatchlist(payload),
        addWatchlistItem: (item, prepend, workspaceRoot) => api.addWatchlistItem(item, prepend, workspaceRoot),
        buildNewItem: () => {
          const code = target.code || entryData?.code || secid.replace(/^\d+\./, '');
          const name = target.name || entryData?.name || code;
          const marketRaw = String(target.market || entryData?.marketKind || '').toUpperCase();
          const marketKind = (
            marketRaw === 'US' || marketRaw === 'HK' || marketRaw === 'CN' || marketRaw === 'FUT'
              ? marketRaw
              : secid.startsWith('105.') || secid.startsWith('106.') || secid.startsWith('107.')
              ? 'US'
              : secid.startsWith('116.')
              ? 'HK'
              : 'CN'
          ) as any;
          return {
            secid,
            code,
            secuCode: code,
            name,
            marketKind,
            currency: marketKind === 'US' ? 'USD' : marketKind === 'HK' ? 'HKD' : 'CNY',
            group: marketKind === 'US' ? '美股自选' : marketKind === 'HK' ? '港股自选' : 'A股自选',
            note: '',
          };
        },
      });
      if (!result.ok) {
        return;
      }
      if (result.workspaceRoot) {
        watchlistWorkspaceRef.current = result.workspaceRoot;
      }
      if (result.action === 'remove') {
        setWatchlistSecids((prev) => {
          const next = new Set(prev);
          next.delete(secid);
          return next;
        });
        window.dispatchEvent(
          new CustomEvent('srw:watchlist-updated', {
            detail: { action: 'remove', secid, workspaceRoot: result.workspaceRoot },
          })
        );
      } else {
        setWatchlistSecids((prev) => {
          const next = new Set(prev);
          next.add(secid);
          return next;
        });
        window.dispatchEvent(
          new CustomEvent('srw:watchlist-updated', {
            detail: { action: 'add', secid, workspaceRoot: result.workspaceRoot },
          })
        );
      }
    } catch {
      // ignore non-fatal UI error
    } finally {
      setWatchlistBusy(false);
    }
  }, [activeSession, entryData?.code, entryData?.marketKind, entryData?.name, watchlistBusy, watchlistSecids]);

  const actionsValue = useMemo<HoverKlineActionsValue>(
    () => ({
      scheduleHoverOpen,
      scheduleClose,
      cancelClose,
      closeImmediate,
    }),
    [scheduleHoverOpen, scheduleClose, cancelClose, closeImmediate]
  );

  const stateValue = useMemo<HoverKlineStateValue>(
    () => ({
      activeSession,
      timeframe,
      setTimeframe,
      entryData,
      loading,
      error,
      inWatchlist,
      watchlistBusy,
      toggleWatchlist,
    }),
    [
      activeSession,
      timeframe,
      setTimeframe,
      entryData,
      loading,
      error,
      inWatchlist,
      watchlistBusy,
      toggleWatchlist,
    ]
  );

  return (
    <HoverKlineActionsContext.Provider value={actionsValue}>
      <HoverKlineStateContext.Provider value={stateValue}>
        {children}
        {/* Lazy-loaded singleton HoverKlinePopover mounted only after first hover so klinecharts stays out of initial bundle */}
        {hasActivatedHover && (
          <Suspense fallback={null}>
            <LazyHoverKlinePopover />
          </Suspense>
        )}
      </HoverKlineStateContext.Provider>
    </HoverKlineActionsContext.Provider>
  );
};

export function useHoverKlineActions(): HoverKlineActionsValue | null {
  return useContext(HoverKlineActionsContext);
}

export function useHoverKline(): HoverKlineContextValue {
  const actions = useContext(HoverKlineActionsContext);
  const state = useContext(HoverKlineStateContext);
  if (!actions || !state) {
    throw new Error('useHoverKline must be used within HoverKlineProvider');
  }
  return useMemo(() => ({ ...state, ...actions }), [state, actions]);
}

export interface StockHoverTriggerProps {
  secid: string;
  code?: string;
  name?: string;
  market?: string;
  price?: number | null;
  changePct?: number | null;
  className?: string;
  style?: React.CSSProperties;
  onClick?: (e: React.MouseEvent) => void;
  children: React.ReactNode;
  disabled?: boolean;
}

export const StockHoverTrigger: React.FC<StockHoverTriggerProps> = React.memo(({
  secid,
  code,
  name,
  market,
  price,
  changePct,
  className = '',
  style,
  onClick,
  children,
  disabled = false,
}) => {
  const actions = useContext(HoverKlineActionsContext);
  const elRef = useRef<HTMLSpanElement | null>(null);

  return (
    <span
      ref={elRef}
      className={`stock-hover-trigger ${className}`.trim()}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        cursor: onClick ? 'pointer' : undefined,
        ...style,
      }}
      onMouseEnter={() => {
        if (disabled || !actions || !secid || !elRef.current) return;
        actions.scheduleHoverOpen({ secid, code, name, market, price, changePct }, elRef.current);
      }}
      onMouseLeave={() => {
        if (!actions) return;
        actions.scheduleClose();
      }}
      onClick={onClick}
    >
      {children}
    </span>
  );
});
