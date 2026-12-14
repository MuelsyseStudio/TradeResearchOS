import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Globe, Loader2, Search, Sparkles, Zap } from 'lucide-react';
import { api, getClientWorkspaceRoot } from '../api';
import { v4Api } from '../api-v4';
import { CustomizableQuoteTable } from '../components/CustomizableQuoteTable';
import { applyChartDrawingsEvent, preserveNewerChartDrawings } from '../components/InteractiveKlineChart';
import { CRYPTO_ENABLED } from '../config/edition';
import { useEventStreamStatus, useSseEvent } from '../contexts/EventStreamContext';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import { fetchWatchlistLocalCoverage, requestSymbolRepair } from '../services/phase2-client';
import type {
  GlobalMarketsOverviewResponse,
  JudgmentEntry,
  KlineTimeframe,
  SecuritySearchItem,
  WatchlistItem,
  WatchlistLiveResponse,
  WatchlistQuoteItem,
} from '../types';
import type { KlineTimeframeV4, WatchlistGroup } from '../types-v4';
import type { LocalCoverageItem, RepairFreq } from '../types/phase2-watchlist';
import { WatchlistDetailModal, WatchlistGroupModal } from './watchlist/WatchlistModals';
import {
  GlobalMarketsExplorerGrid,
  useWatchlistQuoteColumns,
  useWatchlistQuoteTemplates,
  WatchlistControlToolbar,
  WatchlistMacroAnchorsBand,
} from './watchlist/WatchlistTablePanel';
import {
  getDefaultRepairRangeLocal,
  isValidReplayCalendarDate,
  normalizeReplayDateStr,
  normWorkspaceRoot,
  sanitizeWatchlistText,
  type CompanySnapState,
  type MarketFilter,
  type RepairFeedbackState,
  type SecurityDetailV4Data,
  type SortMode,
  type TrackedRepairJobState,
  type WatchlistPageProps,
} from './watchlist/watchlistHelpers';
import { WatchlistCardsGridView, WatchlistTvSplitView } from './watchlist/WatchlistMultiGridPanel';

export type { WatchlistPageProps };

export const WatchlistPage: React.FC<WatchlistPageProps> = ({
  workspace,
  isActive,
  defaultViewMode = 'cards',
  onOpenEntity,
  onPreviewEntity,
  onQuickAnalyzeStock,
  onOpenTechnical,
  onOpenFullscreenStock,
  onNavigateShortTerm,
  onToast,
}) => {
  const { t } = useI18n();
  const { asOfDate, isReplaying } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;

  const [board, setBoard] = useState<WatchlistLiveResponse | null>(null);
  const [globalOverview, setGlobalOverview] = useState<GlobalMarketsOverviewResponse | null>(null);
  const [explorerTab, setExplorerTab] = useState<'watchlist' | 'global_stocks' | 'futures' | 'crypto'>('watchlist');
  const [showMacroAnchors, setShowMacroAnchors] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [refreshSec, setRefreshSec] = useState<number>(15);
  const [marketFilter, setMarketFilter] = useState<MarketFilter>('ALL');
  const [sortMode, setSortMode] = useState<SortMode>('custom');
  const [viewMode, setViewMode] = useState<'cards' | 'table' | 'tv_split'>(defaultViewMode);
  const [tvSelectedSecid, setTvSelectedSecid] = useState<string>('');
  const [tvTimeframe, setTvTimeframe] = useState<KlineTimeframeV4>('day');
  const [tvDetail, setTvDetail] = useState<SecurityDetailV4Data | null>(null);
  const [tvLoading, setTvLoading] = useState(false);
  const [tvError, setTvError] = useState<string | null>(null);
  const tvLoadSeqRef = useRef(0);
  const tvAbortRef = useRef<AbortController | null>(null);
  const [tvChartPane, setTvChartPane] = useState<'kline' | 'intraday' | 'both'>('kline');
  const [tvRailCollapsed, setTvRailCollapsed] = useState(false);

  // Custom watchlist groups CRUD & batch move
  const [groups, setGroups] = useState<WatchlistGroup[]>([]);
  const [groupsWorkspace, setGroupsWorkspace] = useState<string>('');
  const groupsWorkspaceRef = useRef<string>('');
  const [activeGroupId, setActiveGroupId] = useState<string>('ALL');
  const [selectedSecids, setSelectedSecids] = useState<Set<string>>(() => new Set());
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupColor, setNewGroupColor] = useState('#2563eb');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [batchTargetGroupId, setBatchTargetGroupId] = useState<string>('');
  const [groupBusy, setGroupBusy] = useState(false);

  const liveProjectRoot = String(workspace?.paths?.projectRoot || '').trim();
  const currentWorkspaceRoot = String(
    liveProjectRoot || groupsWorkspaceRef.current || board?.workspaceRoot || getClientWorkspaceRoot() || ''
  ).trim();
  const workspaceRootRef = useRef(currentWorkspaceRoot);
  workspaceRootRef.current = currentWorkspaceRoot;
  const workspaceGenRef = useRef(0);
  const prevProjectRootRef = useRef(normWorkspaceRoot(liveProjectRoot));

  useEffect(() => {
    setViewMode(defaultViewMode);
  }, [defaultViewMode]);

  // Cross-market search & add
  const [searchInput, setSearchInput] = useState('');
  const deferredSearchInput = useDeferredValue(searchInput);
  const [searchResults, setSearchResults] = useState<SecuritySearchItem[]>([]);
  const [searchUnresolved, setSearchUnresolved] = useState(false);
  const [searching, setSearching] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [savingList, setSavingList] = useState(false);
  const [syncingXueqiu, setSyncingXueqiu] = useState(false);
  const searchWrapRef = useRef<HTMLDivElement>(null);
  const searchSeqRef = useRef(0);

  // Detail modal state
  const [detailSecid, setDetailSecid] = useState<string | null>(null);
  const [detailTimeframe, setDetailTimeframe] = useState<KlineTimeframeV4>('day');
  const [detailData, setDetailData] = useState<SecurityDetailV4Data | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailLoadSeq = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Phase 2: Local warehouse coverage + targeted symbol repair jobs (preserving queued/running tracking)
  const [localCoverageMap, setLocalCoverageMap] = useState<Record<string, LocalCoverageItem>>({});
  const [loadingCoverage, setLoadingCoverage] = useState(false);
  const coverageSeqRef = useRef(0);
  const [repairJobsBySecid, setRepairJobsBySecid] = useState<Record<string, TrackedRepairJobState>>({});
  const [repairFreq, setRepairFreq] = useState<RepairFreq>('day');
  const [manualRepairRange, setManualRepairRange] = useState<{ startDate: string; endDate: string } | null>(null);
  const [minuteCoverage, setMinuteCoverage] = useState<LocalCoverageItem | null>(null);
  const [submittingRepair, setSubmittingRepair] = useState(false);
  const [repairFeedback, setRepairFeedback] = useState<RepairFeedbackState | null>(null);

  // Quant strategy B/S signal overlay
  const [liveStrategies, setLiveStrategies] = useState<any[]>([]);
  const [activeOverlayStrategyId, setActiveOverlayStrategyId] = useState<string>(() => {
    try {
      return localStorage.getItem('srw_active_live_strategy_id_v1') || '';
    } catch {
      return '';
    }
  });
  const [strategySignalMap, setStrategySignalMap] = useState<Record<string, any>>({});
  const [scanningSignals, setScanningSignals] = useState(false);

  // On-demand company annual financials snapshot
  const [companySnapMap, setCompanySnapMap] = useState<Record<string, CompanySnapState>>({});

  useEffect(() => {
    if (isReplaying) {
      setCompanySnapMap({});
      setLocalCoverageMap({});
      setRepairJobsBySecid({});
      setRepairFeedback(null);
      setTvChartPane('kline');
      setConfirmReset(false);
      setGroupModalOpen(false);
      setEditingGroupId(null);
      setEditingGroupName('');
      setSelectedSecids(new Set());
      setDropdownOpen(false);
    }
  }, [isReplaying]);

  const loadCompanySnap = useCallback(
    async (item: WatchlistQuoteItem) => {
      if (isReplayingRef.current) {
        setCompanySnapMap({});
        onToast(
          t(
            `历史回溯态（${asOfDate || '历史截面'}）下最新年报财务摘要已静默，防止未来数据泄露`,
            `Latest annual financials muted during replay (${asOfDate || 'snapshot'})`
          )
        );
        return;
      }
      const key = item.secid;
      const supported = item.marketKind === 'CN' || item.marketKind === 'US' || item.marketKind === 'HK';
      if (!supported) {
        onToast(t('当前标的暂不支持公司投研财务快照（仅支持 A股/港股/美股）', 'Financial snapshot is only supported for CN/HK/US stocks'));
        return;
      }
      setCompanySnapMap((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), loading: true, error: undefined } }));
      try {
        const res = await api.getCompanyAnnual(item.secuCode || item.secid, false);
        if (isReplayingRef.current) return;
        const rows = Array.isArray(res.annual) ? [...res.annual].sort((a, b) => a.fiscal_year - b.fiscal_year) : [];
        const latest = rows.at(-1) || null;
        const prevRow = rows.length >= 2 ? rows[rows.length - 2] : null;
        const revYoyPct =
          latest?.revenue != null && prevRow?.revenue != null && prevRow.revenue > 0 && latest.currency === prevRow.currency
            ? Number((((latest.revenue * latest.unit_scale - prevRow.revenue * prevRow.unit_scale) / (prevRow.revenue * prevRow.unit_scale)) * 100).toFixed(1))
            : null;
        setCompanySnapMap((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            fiscalYear: latest?.fiscal_year ?? null,
            roePct: latest?.roe_pct ?? null,
            grossMarginPct: latest?.gross_margin_pct ?? null,
            revYoyPct,
            rdIntensityPct: latest?.rd_intensity_pct ?? null,
            error: latest ? undefined : t('暂无年报', 'No annual filings'),
          },
        }));
      } catch (err: any) {
        if (isReplayingRef.current) return;
        setCompanySnapMap((prev) => ({
          ...prev,
          [key]: { loading: false, error: sanitizeWatchlistText(err?.message) || t('拉取失败', 'Fetch failed') },
        }));
      }
    },
    [asOfDate, onToast, t]
  );

  useEffect(() => {
    const loadStrats = () => {
      api
        .listPublishedStrategies()
        .then((r) => setLiveStrategies(r.allStrategies || []))
        .catch(() => {});
      try {
        setActiveOverlayStrategyId(localStorage.getItem('srw_active_live_strategy_id_v1') || '');
      } catch {
        // ignore
      }
    };
    loadStrats();
    window.addEventListener('srw-published-strategies-changed', loadStrats);
    return () => window.removeEventListener('srw-published-strategies-changed', loadStrats);
  }, []);

  const boardSecidsSig = (board?.items || []).map((x) => x.secid).join(',');
  useEffect(() => {
    if (isReplaying || !activeOverlayStrategyId || !board?.items?.length) {
      setStrategySignalMap({});
      return;
    }
    let cancelled = false;
    setScanningSignals(true);
    api
      .evaluateStrategyBatch({
        strategyId: activeOverlayStrategyId,
        secids: board.items.map((x) => x.secid),
        timeframe: 'day',
      })
      .then((res) => {
        if (!cancelled && res.ok) setStrategySignalMap(res.results || {});
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setScanningSignals(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeOverlayStrategyId, boardSecidsSig, isReplaying]);

  const buildReplayStaticBoard = useCallback((cfg: Awaited<ReturnType<typeof api.getWatchlist>>): WatchlistLiveResponse => {
    const rawItems = Array.isArray(cfg?.items) ? cfg.items : [];
    const items: WatchlistQuoteItem[] = rawItems.map((it) => ({
      ...it,
      price: null,
      preClose: null,
      open: null,
      high: null,
      low: null,
      pct: null,
      chg: null,
      volume: null,
      amount: null,
      amountYi: null,
      amountUsdM: null,
      amountUsdB: null,
      amplitudePct: null,
      turnoverPct: null,
      peTtm: null,
      volumeRatio: null,
      pb: null,
      totalCapYi: null,
      totalCapUsdB: null,
      closePosPct: null,
      sourceTier: 'replay_muted',
      quoteNote: null,
      extendedQuote: null,
      xueqiuFollowers: null,
      dividendYield: null,
      intraday: {
        available: false,
        barCount: 0,
        preClose: null,
        tradeDate: asOfDateRef.current || '',
        points: [],
      },
    }));
    const cnCount = items.filter((x) => x.marketKind === 'CN').length;
    const usCount = items.filter((x) => x.marketKind === 'US').length;
    const hkCount = items.filter((x) => x.marketKind === 'HK').length;
    const globalCount = items.filter((x) => ['TW', 'KR', 'FR', 'UK', 'JP', 'DE'].includes(x.marketKind)).length;
    const futCount = items.filter((x) => x.marketKind === 'FUT').length;
    const cryptoCount = items.filter((x) => x.marketKind === 'CRYPTO').length;
    return {
      ok: true,
      workspaceRoot: cfg?.workspaceRoot,
      fetchedAt: '',
      benchmarks: [],
      items,
      crossPairs: [],
      summary: {
        total: items.length,
        cnCount,
        usCount,
        hkCount,
        globalCount,
        futCount,
        cryptoCount,
        upCount: 0,
        downCount: 0,
      },
    };
  }, []);

  const fetchBoard = useCallback(
    async (isInitial = false) => {
      const reqGen = workspaceGenRef.current;
      const reqWsNorm = normWorkspaceRoot(workspaceRootRef.current);
      const isStaleWorkspace = () =>
        workspaceGenRef.current !== reqGen || normWorkspaceRoot(workspaceRootRef.current) !== reqWsNorm;
      if (isInitial) setLoading(true);
      else setRefreshing(true);
      setError(null);
      try {
        if (isReplayingRef.current) {
          const cfg = await api.getWatchlist();
          if (isStaleWorkspace()) return;
          const cfgWsNorm = normWorkspaceRoot(cfg?.workspaceRoot);
          if (reqWsNorm && cfgWsNorm && cfgWsNorm !== reqWsNorm) return;
          setBoard(buildReplayStaticBoard(cfg));
          return;
        }
        const data = await api.getWatchlistLive(true);
        if (isReplayingRef.current || isStaleWorkspace()) return;
        const dataWsNorm = normWorkspaceRoot(data?.workspaceRoot);
        if (reqWsNorm && dataWsNorm && dataWsNorm !== reqWsNorm) return;
        setBoard((prev) => {
          if (!prev) return data;
          const prevIntraBySecid = new Map(prev.items.map((x) => [x.secid, x.intraday]));
          return {
            ...data,
            items: data.items.map((item) => ({
              ...item,
              intraday: item.intraday?.available ? item.intraday : prevIntraBySecid.get(item.secid) || item.intraday,
            })),
          };
        });
      } catch (err: any) {
        if (!isStaleWorkspace()) {
          setError(sanitizeWatchlistText(err?.message) || t('实时行情拉取失败', 'Failed to load live quotes'));
        }
      } finally {
        if (!isStaleWorkspace()) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [buildReplayStaticBoard, t]
  );

  const fetchGroups = useCallback(async () => {
    const reqGen = workspaceGenRef.current;
    const reqWsNorm = normWorkspaceRoot(workspaceRootRef.current);
    const isStaleWorkspace = () =>
      workspaceGenRef.current !== reqGen || normWorkspaceRoot(workspaceRootRef.current) !== reqWsNorm;
    try {
      const res = await v4Api.getWatchlistGroups();
      if (isStaleWorkspace()) return;
      const resWsNorm = normWorkspaceRoot(res?.workspace);
      const curWsNorm = normWorkspaceRoot(workspaceRootRef.current);
      if (curWsNorm && resWsNorm && resWsNorm !== curWsNorm) return;
      if (res?.workspace) {
        groupsWorkspaceRef.current = res.workspace;
        setGroupsWorkspace(res.workspace);
      }
      if (Array.isArray(res?.groups)) {
        setGroups(res.groups);
        setBatchTargetGroupId((prev) => prev || res.groups[0]?.id || '');
      }
    } catch {
      // non-fatal
    }
  }, []);

  const resetAndReloadForWorkspaceSwitch = useCallback(() => {
    workspaceGenRef.current += 1;
    groupsWorkspaceRef.current = '';
    setGroupsWorkspace('');
    setGroups([]);
    setActiveGroupId('ALL');
    setBatchTargetGroupId('');
    setBoard(null);
    setSelectedSecids(new Set());
    setDropdownOpen(false);
    setSearchResults([]);
    setGroupModalOpen(false);
    setEditingGroupId(null);
    setEditingGroupName('');
    setConfirmReset(false);
    setSavingList(false);
    setSyncingXueqiu(false);
    setGroupBusy(false);
    setCompanySnapMap({});
    setLocalCoverageMap({});
    setRepairJobsBySecid({});
    setRepairFeedback(null);
    void fetchBoard(true);
    void fetchGroups();
  }, [fetchBoard, fetchGroups]);

  const handleSyncXueqiuWatchlist = async () => {
    if (isReplayingRef.current) {
      onToast(
        t(
          `历史回溯态（${asOfDateRef.current || ''}）下实时自选同步已静默`,
          `Live watchlist sync muted during replay (${asOfDateRef.current || ''})`
        )
      );
      return;
    }
    const startGen = workspaceGenRef.current;
    const startWsRoot = String(workspaceRootRef.current || getClientWorkspaceRoot() || '').trim();
    const startWsNorm = normWorkspaceRoot(startWsRoot);
    const isAborted = (resWs?: string) => {
      if (isReplayingRef.current) return true;
      if (workspaceGenRef.current !== startGen) return true;
      if (normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm) return true;
      const resNorm = normWorkspaceRoot(resWs);
      if (startWsNorm && resNorm && resNorm !== startWsNorm) return true;
      return false;
    };
    setSyncingXueqiu(true);
    try {
      if (isReplayingRef.current) return;
      const res = await v4Api.importXueqiuWatchlist({
        workspaceRoot: startWsRoot || undefined,
        isReplaying: false,
      });
      if (isAborted((res as any)?.workspaceRoot || (res as any)?.workspace)) return;
      onToast(
        res.addedCount > 0
          ? t(
              `已同步雪球自选：新增 ${res.addedCount} 只（跳过已存在 ${res.skippedCount} 只）`,
              `Synced Xueqiu watchlist: added ${res.addedCount} (skipped ${res.skippedCount} existing)`
            )
          : t(
              `雪球自选已同步，当前 ${res.totalAfter} 只标的均已在列表中`,
              `Xueqiu watchlist synced; all ${res.totalAfter} symbols already present`
            )
      );
      await fetchBoard(false);
    } catch (err: any) {
      if (isAborted()) return;
      onToast(t(`同步雪球自选：${sanitizeWatchlistText(err?.message)}`, `Xueqiu sync: ${sanitizeWatchlistText(err?.message)}`));
    } finally {
      if (workspaceGenRef.current === startGen && normWorkspaceRoot(workspaceRootRef.current) === startWsNorm) {
        setSyncingXueqiu(false);
      }
    }
  };

  const refreshLocalCoverage = useCallback(
    async (secidsInput?: string[], forceRefresh = false) => {
      if (isReplayingRef.current) {
        setLocalCoverageMap({});
        return;
      }
      const targetSecids = secidsInput ?? (board?.items || []).map((x) => x.secid);
      if (targetSecids.length === 0) {
        setLocalCoverageMap({});
        return;
      }
      const seq = ++coverageSeqRef.current;
      const reqGen = workspaceGenRef.current;
      const reqWsNorm = normWorkspaceRoot(workspaceRootRef.current);
      setLoadingCoverage(true);
      try {
        const res = await fetchWatchlistLocalCoverage(targetSecids, {
          isReplaying: isReplayingRef.current,
          asOfDate: asOfDateRef.current,
          workspaceRoot: workspaceRootRef.current || undefined,
          forceRefresh,
        });
        if (
          seq !== coverageSeqRef.current ||
          isReplayingRef.current ||
          workspaceGenRef.current !== reqGen ||
          normWorkspaceRoot(workspaceRootRef.current) !== reqWsNorm
        ) {
          return;
        }
        setLocalCoverageMap((prev) => (secidsInput ? { ...prev, ...res.items } : res.items));
      } catch {
        // Non-fatal
      } finally {
        if (seq === coverageSeqRef.current) setLoadingCoverage(false);
      }
    },
    [board?.items]
  );

  const coverageSecidsSig = useMemo(
    () => (board?.items || []).map((x) => x.secid).sort().join(','),
    [board?.items]
  );

  useEffect(() => {
    if (isReplaying) {
      setLocalCoverageMap({});
      return;
    }
    if (!coverageSecidsSig) {
      setLocalCoverageMap({});
      return;
    }
    void refreshLocalCoverage(coverageSecidsSig.split(','), false);
  }, [coverageSecidsSig, isReplaying, refreshLocalCoverage]);

  // Preserve queued | running repair job status tracking
  const getEffectiveLocalCoverage = useCallback(
    (secid: string): LocalCoverageItem | null => {
      const base = localCoverageMap[secid] || null;
      const activeJob = repairJobsBySecid[secid];
      if (activeJob && (activeJob.status === 'queued' || activeJob.status === 'running')) {
        if (!base) {
          return {
            secid,
            status: 'repairing',
            minDate: null,
            maxDate: null,
            rowCount: 0,
            missingStart: activeJob.startDate || null,
            missingEnd: activeJob.endDate || null,
            gapDays: 0,
            activeJobId: activeJob.jobId,
            activeJobStatus: activeJob.status,
            deduplicated: activeJob.deduplicated,
            queuePosition: activeJob.queuePosition ?? null,
          };
        }
        return {
          ...base,
          status: 'repairing',
          activeJobId: activeJob.jobId,
          activeJobStatus: activeJob.status,
          deduplicated: activeJob.deduplicated ?? base.deduplicated,
          queuePosition: activeJob.queuePosition ?? base.queuePosition ?? null,
        };
      }
      return base;
    },
    [localCoverageMap, repairJobsBySecid]
  );

  const hasActiveRepairJobs = useMemo(
    () => Object.values(repairJobsBySecid).some((j) => j.status === 'queued' || j.status === 'running'),
    [repairJobsBySecid]
  );

  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef(sseConnected);
  sseConnectedRef.current = sseConnected;

  // Real-time SSE tracking for targeted symbol repair jobs (queued | running -> completed/failed)
  useSseEvent(
    'job_update',
    (payload) => {
      if (isReplayingRef.current || !payload?.job?.id) return;
      const live = payload.job as any;
      const finishedSecids: string[] = [];
      setRepairJobsBySecid((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [secid, tracked] of Object.entries(prev)) {
          if (tracked.jobId !== live.id) continue;
          if (tracked.status !== 'queued' && tracked.status !== 'running') continue;
          const nextStatus = String(live.status || tracked.status);
          const nextPct = Number.isFinite(Number(live.pct ?? live.progressPct))
            ? Number(live.pct ?? live.progressPct)
            : tracked.pct;
          const nextMsg = live.stage || live.message ? sanitizeWatchlistText(live.stage || live.message) : tracked.message;
          const nextErr = live.error ? sanitizeWatchlistText(live.error) : null;
          const nextPos = Number.isFinite(Number(live.queuePosition ?? live.meta?.queuePosition))
            ? Number(live.queuePosition ?? live.meta?.queuePosition)
            : tracked.queuePosition;
          if (
            nextStatus !== tracked.status ||
            nextPct !== tracked.pct ||
            nextMsg !== tracked.message ||
            nextErr !== tracked.error ||
            nextPos !== tracked.queuePosition
          ) {
            changed = true;
            next[secid] = {
              ...tracked,
              status: nextStatus,
              pct: nextPct,
              message: nextMsg,
              error: nextErr,
              queuePosition: nextPos ?? null,
            };
            if (nextStatus === 'completed') {
              finishedSecids.push(secid);
            }
          }
        }
        return changed ? next : prev;
      });
      if (finishedSecids.length > 0) {
        void refreshLocalCoverage(finishedSecids, true);
        onToast(
          t(
            `定点补数完成（${finishedSecids.join('、')}），已自动刷新本地覆盖状态`,
            `Targeted repair completed (${finishedSecids.join(', ')}); local coverage refreshed`
          )
        );
      }
    },
    !isReplaying && hasActiveRepairJobs
  );

  // Fallback pipeline poll ONLY when SSE is down, tab is active, and document is visible
  useEffect(() => {
    if (isReplaying || !hasActiveRepairJobs || !isActive || sseConnected) return;
    let alive = true;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (sseConnectedRef.current) return;
      try {
        const snap = await v4Api.getObservabilityPipeline(workspaceRootRef.current || undefined);
        if (!alive || isReplayingRef.current) return;
        const jobById = new Map((snap?.jobs || []).map((j) => [j.id, j]));
        const finishedSecids: string[] = [];
        setRepairJobsBySecid((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [secid, tracked] of Object.entries(prev)) {
            if (tracked.status !== 'queued' && tracked.status !== 'running') continue;
            const live = jobById.get(tracked.jobId) as any;
            if (!live) continue;
            const nextStatus = String(live.status || tracked.status);
            const nextPct = Number.isFinite(Number(live.progressPct)) ? Number(live.progressPct) : tracked.pct;
            const nextMsg = live.message ? sanitizeWatchlistText(live.message) : tracked.message;
            const nextErr = live.error ? sanitizeWatchlistText(live.error) : null;
            const nextPos = Number.isFinite(Number(live.queuePosition ?? live.meta?.queuePosition))
              ? Number(live.queuePosition ?? live.meta?.queuePosition)
              : tracked.queuePosition;
            if (
              nextStatus !== tracked.status ||
              nextPct !== tracked.pct ||
              nextMsg !== tracked.message ||
              nextErr !== tracked.error ||
              nextPos !== tracked.queuePosition
            ) {
              changed = true;
              next[secid] = {
                ...tracked,
                status: nextStatus,
                pct: nextPct,
                message: nextMsg,
                error: nextErr,
                queuePosition: nextPos ?? null,
              };
              if (nextStatus === 'completed') {
                finishedSecids.push(secid);
              }
            }
          }
          return changed ? next : prev;
        });
        if (finishedSecids.length > 0) {
          void refreshLocalCoverage(finishedSecids, true);
          onToast(
            t(
              `定点补数完成（${finishedSecids.join('、')}），已自动刷新本地覆盖状态`,
              `Targeted repair completed (${finishedSecids.join(', ')}); local coverage refreshed`
            )
          );
        }
      } catch {
        // retry next tick
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [hasActiveRepairJobs, isReplaying, isActive, sseConnected, refreshLocalCoverage, onToast, t]);

  useEffect(() => {
    setRepairFreq('day');
    setManualRepairRange(null);
    setRepairFeedback(null);
  }, [detailSecid, isReplaying, currentWorkspaceRoot]);

  const dailyDetailCoverage = detailSecid ? localCoverageMap[detailSecid] : null;
  useEffect(() => {
    setMinuteCoverage(null);
    if (!detailSecid || isReplaying || repairFreq === 'day') return;
    const controller = new AbortController();
    fetchWatchlistLocalCoverage([detailSecid], {
      workspaceRoot: currentWorkspaceRoot,
      freq: repairFreq,
      forceRefresh: true,
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) setMinuteCoverage(result.items[detailSecid] || null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setRepairFeedback({
            tone: 'err',
            text: sanitizeWatchlistText(err?.message) || t('查询分钟线覆盖失败', 'Failed to query intraday coverage'),
          });
        }
      });
    return () => controller.abort();
  }, [detailSecid, repairFreq, currentWorkspaceRoot, isReplaying, dailyDetailCoverage?.checkedAt, t]);

  const selectedCoverage =
    repairFreq === 'day'
      ? dailyDetailCoverage
      : minuteCoverage?.freq === repairFreq && minuteCoverage.secid === detailSecid
      ? minuteCoverage
      : null;
  const { startDate: repairStartDate, endDate: repairEndDate } =
    manualRepairRange || getDefaultRepairRangeLocal(selectedCoverage);

  const handleSubmitSymbolRepair = useCallback(
    async (targetItem: { secid: string; code?: string; secuCode?: string; marketKind?: string; name?: string }) => {
      if (isReplayingRef.current) {
        onToast(
          t(
            `历史回溯态（${asOfDateRef.current || '回溯中'}）下已禁用定点补数入口`,
            `Targeted symbol repair is disabled during replay (${asOfDateRef.current || ''})`
          )
        );
        return;
      }
      if (!repairStartDate || !repairEndDate || repairStartDate > repairEndDate) {
        setRepairFeedback({
          tone: 'err',
          text: t('请选择有效的起始与结束日期（起始日不能晚于结束日）', 'Select a valid start and end date (start <= end)'),
        });
        return;
      }
      setSubmittingRepair(true);
      setRepairFeedback(null);
      try {
        const res = await requestSymbolRepair({
          secid: targetItem.secid,
          symbol: targetItem.secuCode || targetItem.code || targetItem.secid,
          code: targetItem.code,
          market: targetItem.marketKind,
          freq: repairFreq,
          startDate: repairStartDate,
          endDate: repairEndDate,
          workspaceRoot: workspaceRootRef.current || undefined,
          isReplaying: isReplayingRef.current,
          asOfDate: asOfDateRef.current,
        });
        const jobStatus = res.job?.status || (res.queued ? 'queued' : 'running');
        if (res.job?.id) {
          setRepairJobsBySecid((prev) => ({
            ...prev,
            [targetItem.secid]: {
              jobId: res.job!.id,
              secid: targetItem.secid,
              status: jobStatus,
              pct: res.job!.pct ?? 0,
              deduplicated: Boolean(res.deduplicated),
              dedupeKey: res.dedupeKey || res.job!.dedupeKey || null,
              queuePosition: res.queuePosition ?? res.job!.queuePosition ?? null,
              freq: repairFreq,
              startDate: repairStartDate,
              endDate: repairEndDate,
              message:
                res.job!.stage ||
                (jobStatus === 'queued'
                  ? t('等待前序本地仓写入任务完成…', 'Waiting for prior local store write…')
                  : t('定点补数任务执行中…', 'Running targeted symbol repair…')),
              error: res.job!.error || null,
            },
          }));
        }
        const feedbackText = res.deduplicated
          ? jobStatus === 'queued'
            ? t(
                '检测到相同缺口补数任务已在队列中，已自动复用该任务（排队等待前序写入完成）',
                'Matching repair job already queued; reused existing queued job'
              )
            : t(
                '检测到相同缺口补数任务已在执行中，已自动幂等复用该任务（未重复入队）',
                'Matching repair job already running; reused existing active job'
              )
          : jobStatus === 'queued'
          ? t(
              `定点补数任务已入队排队${res.queuePosition != null ? `（第 ${res.queuePosition} 位）` : ''}，前序写入释放后自动启动`,
              `Repair job queued${res.queuePosition != null ? ` (#${res.queuePosition})` : ''}; will start after prior write completes`
            )
          : t(
              `已启动 ${targetItem.name || targetItem.secid}（${repairFreq} · ${repairStartDate}~${repairEndDate}）定点补数`,
              `Started repair for ${targetItem.name || targetItem.secid} (${repairFreq} · ${repairStartDate}~${repairEndDate})`
            );
        setRepairFeedback({
          tone: res.deduplicated || jobStatus === 'queued' ? 'info' : 'ok',
          text: feedbackText,
          deduplicated: Boolean(res.deduplicated),
          queued: jobStatus === 'queued',
        });
        onToast(feedbackText);
        if (jobStatus === 'completed') {
          void refreshLocalCoverage([targetItem.secid], true);
        }
      } catch (err: any) {
        const msg = sanitizeWatchlistText(err?.message) || t('提交定点补数失败', 'Failed to submit symbol repair');
        setRepairFeedback({ tone: 'err', text: msg });
        onToast(t(`定点补数未执行：${msg}`, `Symbol repair failed: ${msg}`));
      } finally {
        setSubmittingRepair(false);
      }
    },
    [repairFreq, repairStartDate, repairEndDate, onToast, refreshLocalCoverage, t]
  );

  // Initial load
  useEffect(() => {
    void fetchBoard(true);
    void fetchGroups();
  }, [fetchBoard, fetchGroups]);

  // Workspace switch reset
  useEffect(() => {
    const nextNorm = normWorkspaceRoot(liveProjectRoot);
    if (nextNorm === prevProjectRootRef.current) return;
    prevProjectRootRef.current = nextNorm;
    resetAndReloadForWorkspaceSwitch();
  }, [liveProjectRoot, resetAndReloadForWorkspaceSwitch]);

  useEffect(() => {
    const onWorkspaceSwitched = () => {
      prevProjectRootRef.current = normWorkspaceRoot(workspaceRootRef.current);
      resetAndReloadForWorkspaceSwitch();
    };
    window.addEventListener('srw:workspace-switched', onWorkspaceSwitched);
    return () => window.removeEventListener('srw:workspace-switched', onWorkspaceSwitched);
  }, [resetAndReloadForWorkspaceSwitch]);

  // Sync global overview & replay state
  const replaySyncInitializedRef = useRef(false);
  useEffect(() => {
    const isInitialMount = !replaySyncInitializedRef.current;
    replaySyncInitializedRef.current = true;
    if (isReplaying) {
      setGlobalOverview(null);
      setSearchResults([]);
      setDropdownOpen(false);
      setSearching(false);
      if (!isInitialMount) {
        void fetchBoard(false);
      }
      return;
    }
    if (!isInitialMount) {
      void fetchBoard(false);
    }
    api.getGlobalMarketsOverview().then(setGlobalOverview).catch(() => {});
  }, [isReplaying, fetchBoard]);

  // Cross-component watchlist updated events
  useEffect(() => {
    const onWatchlistUpdated = () => {
      if (!isReplaying) {
        void fetchBoard(false);
      }
      void fetchGroups();
    };
    window.addEventListener('srw:watchlist-updated', onWatchlistUpdated);
    window.addEventListener('srw-watchlist-changed', onWatchlistUpdated);
    return () => {
      window.removeEventListener('srw:watchlist-updated', onWatchlistUpdated);
      window.removeEventListener('srw-watchlist-changed', onWatchlistUpdated);
    };
  }, [isReplaying, fetchBoard, fetchGroups]);

  // Active-tab auto-refresh timer
  useEffect(() => {
    if (!isActive || refreshSec <= 0 || isReplaying) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchBoard(false);
    }, refreshSec * 1000);
    return () => clearInterval(timer);
  }, [isActive, refreshSec, isReplaying, fetchBoard]);

  // Debounced cross-market search
  useEffect(() => {
    const q = deferredSearchInput.trim();
    const seq = ++searchSeqRef.current;
    if (!q) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    if (isReplayingRef.current) {
      setSearchResults([]);
      setDropdownOpen(false);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchUnresolved(false);
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled || seq !== searchSeqRef.current || isReplayingRef.current) {
        if (isReplayingRef.current) {
          setSearchResults([]);
          setDropdownOpen(false);
        }
        if (seq === searchSeqRef.current) setSearching(false);
        return;
      }
      try {
        const res = await api.searchSecurities(q);
        if (isReplayingRef.current) {
          setSearchResults([]);
          setDropdownOpen(false);
          return;
        }
        if (cancelled || seq !== searchSeqRef.current) return;
        setSearchResults(res.items || []);
        setSearchUnresolved(Boolean(res.unresolved));
        setDropdownOpen(true);
      } catch {
        if (!cancelled && seq === searchSeqRef.current && !isReplayingRef.current) {
          setSearchResults([]);
          setSearchUnresolved(true);
          setDropdownOpen(true);
        }
      } finally {
        if (!cancelled && seq === searchSeqRef.current) setSearching(false);
      }
    }, 260);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [deferredSearchInput]);

  // Click outside to close search dropdown
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const detailAsOfKey = asOfDate ? normalizeReplayDateStr(asOfDate) : '';
  const expectedDetailKey = detailSecid ? `${detailSecid}|${detailTimeframe}|${detailAsOfKey || 'latest'}` : '';

  const closeDetailModal = useCallback(() => {
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailLoadSeq.current += 1;
    setDetailSecid(null);
    setDetailData(null);
    setDetailError(null);
    setLoadingDetail(false);
  }, []);

  useEffect(() => {
    return () => {
      detailAbortRef.current?.abort();
      detailAbortRef.current = null;
      detailLoadSeq.current += 1;
    };
  }, []);

  const openDetailModal = useCallback(
    async (secid: string, tf: KlineTimeframeV4 = 'day', asOfOverride?: string | null) => {
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const seq = ++detailLoadSeq.current;
      const effectiveAsOf =
        asOfOverride !== undefined ? (asOfOverride ? normalizeReplayDateStr(asOfOverride) : '') : detailAsOfKey;
      const reqKey = `${secid}|${tf}|${effectiveAsOf || 'latest'}`;

      setDetailSecid(secid);
      setDetailTimeframe(tf);
      setDetailError(null);
      setDetailData(null);
      setLoadingDetail(true);
      try {
        const useV4 = tf === 'month' || tf === '30m' || tf === '5m' || Boolean(effectiveAsOf);
        const res: any = useV4
          ? await v4Api.getSecurityChartV4(secid, tf, effectiveAsOf || null, controller.signal)
          : await api.getSecurityDetail(secid, tf as KlineTimeframe);
        if (seq !== detailLoadSeq.current || controller.signal.aborted) return;
        if (detailAbortRef.current === controller) detailAbortRef.current = null;
        if (res?.secid && res.secid !== secid) return;
        if (res?.timeframe && res.timeframe !== tf) return;
        if (effectiveAsOf && res?.asOfDate && normalizeReplayDateStr(res.asOfDate) !== effectiveAsOf) return;

        const qm = res?.quoteMeta && typeof res.quoteMeta === 'object' ? res.quoteMeta : null;
        const coverageLimited = Boolean(res?.coverageLimited ?? qm?.coverageLimited);
        const coverageReason = (res?.coverageReason ?? qm?.coverageReason ?? null) as string | null;
        const earliestAvailableDate = (res?.earliestAvailableDate ?? qm?.earliestAvailableDate ?? null) as string | null;
        const rawCoverageMessage = (res?.coverageMessage ?? qm?.coverageMessage ?? null) as string | null;
        const coverageMessage =
          (rawCoverageMessage ? sanitizeWatchlistText(rawCoverageMessage) : null) ||
          (coverageLimited
            ? t(
                `历史分钟K线回溯超出上游窗口覆盖（${earliestAvailableDate ? `最早可用 ${earliestAvailableDate}，` : ''}${
                  effectiveAsOf ? `目标截面 ${effectiveAsOf}` : '超出可用窗口'
                }）`,
                `Intraday replay exceeds upstream coverage (${earliestAvailableDate ? `earliest ${earliestAvailableDate}, ` : ''}${
                  effectiveAsOf ? `as-of ${effectiveAsOf}` : 'out of window'
                })`
              )
            : null);

        const isReplayReq = Boolean(effectiveAsOf);
        if (!res || res.ok === false || !res.quote || (isReplayReq && qm?.verified !== true)) {
          const errMsg = sanitizeWatchlistText(
            coverageMessage ||
              res?.error ||
              (isReplayReq && qm?.verified !== true
                ? t(
                    `历史截面 (${effectiveAsOf}) 行情未通过复权校验，已拦截未认证报价与K线`,
                    `Unverified adjustment for snapshot (${effectiveAsOf}); blocked unauthenticated quote/K-line`
                  )
                : effectiveAsOf
                ? t(`历史截面 (${effectiveAsOf}) 暂无该标的 ${tf} 行情数据`, `No ${tf} data at snapshot (${effectiveAsOf})`)
                : t('当前环境暂不支持该周期或报价数据不可用', 'Timeframe or quote unavailable in current environment'))
          );
          setDetailData(null);
          setDetailError(errMsg);
          onToast(errMsg);
          return;
        }

        const resKlines = Array.isArray(res.klines) ? res.klines : [];
        if (resKlines.length === 0 && coverageLimited && coverageMessage) {
          setDetailError(sanitizeWatchlistText(coverageMessage));
        }

        setDetailData((prev) =>
          preserveNewerChartDrawings(
            {
              ...(prev?._reqKey === reqKey ? prev : {}),
              ...res,
              secid: res.secid || secid,
              timeframe: tf,
              _asOfDate: effectiveAsOf || null,
              _reqKey: reqKey,
              coverageLimited,
              coverageReason,
              earliestAvailableDate,
              coverageMessage,
            } as SecurityDetailV4Data,
            prev?._reqKey === reqKey ? prev : null,
            secid,
            tf
          )
        );
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted || seq !== detailLoadSeq.current) return;
        if (detailAbortRef.current === controller) detailAbortRef.current = null;
        const msg = sanitizeWatchlistText(err?.message) || t('未知错误', 'Unknown error');
        setDetailData(null);
        setDetailError(msg);
        onToast(t(`加载详情图表失败：${msg}`, `Failed to load chart detail: ${msg}`));
      } finally {
        if (seq === detailLoadSeq.current) setLoadingDetail(false);
      }
    },
    [detailAsOfKey, onToast, t]
  );

  const prevDetailAsOfRef = useRef<string>(detailAsOfKey);
  useEffect(() => {
    if (prevDetailAsOfRef.current === detailAsOfKey) return;
    prevDetailAsOfRef.current = detailAsOfKey;
    if (detailSecid) {
      void openDetailModal(detailSecid, detailTimeframe, detailAsOfKey || null);
    }
  }, [detailAsOfKey, detailSecid, detailTimeframe, openDetailModal]);

  // Index ledger judgments by stock code/name (strictly <= asOfDate in replay)
  const judgmentByStock = useMemo(() => {
    const map = new Map<string, JudgmentEntry[]>();
    const normalizedCutoff = isReplaying ? normalizeReplayDateStr(asOfDate) : '';
    if (isReplaying && !isValidReplayCalendarDate(normalizedCutoff)) {
      return map;
    }
    for (const j of workspace.ledger.judgments) {
      if (isReplaying) {
        const rawDate = j.date || (j as any).asOfDate || (j as any).createdAt || (j as any).updatedAt || '';
        const jDate = normalizeReplayDateStr(rawDate);
        if (!isValidReplayCalendarDate(jDate) || jDate > normalizedCutoff) continue;
      }
      if (j.stockCode) {
        const k = j.stockCode.toUpperCase();
        map.set(k, [...(map.get(k) || []), j]);
      }
      if (j.stockName) {
        map.set(j.stockName, [...(map.get(j.stockName) || []), j]);
      }
    }
    return map;
  }, [workspace.ledger.judgments, isReplaying, asOfDate]);

  const findLinkedJudgments = useCallback(
    (item: WatchlistQuoteItem): JudgmentEntry[] => {
      const byCode = judgmentByStock.get(item.code.toUpperCase()) || [];
      if (byCode.length > 0) return byCode;
      return judgmentByStock.get(item.name) || [];
    },
    [judgmentByStock]
  );

  const existingSecids = useMemo(() => new Set((board?.items || []).map((x) => x.secid)), [board?.items]);

  const handleAddSecurity = useCallback(
    async (cand: SecuritySearchItem) => {
      if (isReplayingRef.current) {
        setDropdownOpen(false);
        onToast(
          t(
            `历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止修改自选列表`,
            `Modifying watchlist is disabled during replay (${asOfDateRef.current || ''})`
          )
        );
        return;
      }
      if (existingSecids.has(cand.secid)) {
        onToast(t(`${cand.name} (${cand.secuCode}) 已在自选看板中`, `${cand.name} (${cand.secuCode}) is already in watchlist`));
        setDropdownOpen(false);
        return;
      }
      const startGen = workspaceGenRef.current;
      const targetWs = workspaceRootRef.current || undefined;
      const startWsNorm = normWorkspaceRoot(targetWs);
      const isStaleOrReplay = () =>
        isReplayingRef.current ||
        workspaceGenRef.current !== startGen ||
        normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm;
      setSavingList(true);
      try {
        const currentItems: WatchlistItem[] = (board?.items || []).map((x) => ({
          secid: x.secid,
          code: x.code,
          secuCode: x.secuCode,
          name: x.name,
          marketKind: x.marketKind,
          currency: x.currency,
          group: x.group,
          note: x.note,
        }));
        const selectedGroup = activeGroupId !== 'ALL' ? groups.find((g) => g.id === activeGroupId) : null;
        const newItem: WatchlistItem = {
          secid: cand.secid,
          code: cand.code,
          secuCode: cand.secuCode,
          name: cand.name,
          marketKind: cand.marketKind,
          currency: cand.currency,
          group: selectedGroup?.name || (cand.marketKind === 'US' ? '美股自选' : cand.marketKind === 'HK' ? '港股自选' : 'A股自选'),
          note: cand.boardType,
        };
        await api.saveWatchlist({ items: [newItem, ...currentItems], workspaceRoot: targetWs });
        if (isStaleOrReplay()) return;
        if (selectedGroup) {
          await v4Api
            .moveWatchlistItemsToGroup(
              { secids: [cand.secid], groupId: selectedGroup.id, groupName: selectedGroup.name },
              targetWs
            )
            .catch(() => {});
          if (isStaleOrReplay()) return;
        }
        window.dispatchEvent(new CustomEvent('srw:watchlist-updated', { detail: { action: 'add', secid: cand.secid } }));
        setSearchInput('');
        setSearchResults([]);
        setDropdownOpen(false);
        onToast(t(`已添加自选：${cand.name} (${cand.secuCode})`, `Added to watchlist: ${cand.name} (${cand.secuCode})`));
        await fetchBoard(false);
        await fetchGroups();
      } catch (err: any) {
        if (!isStaleOrReplay()) {
          onToast(t(`添加失败：${sanitizeWatchlistText(err?.message)}`, `Add failed: ${sanitizeWatchlistText(err?.message)}`));
        }
      } finally {
        if (workspaceGenRef.current === startGen) setSavingList(false);
      }
    },
    [activeGroupId, board?.items, existingSecids, fetchBoard, fetchGroups, groups, onToast, t]
  );

  const handleRemoveSecurity = useCallback(
    async (target: WatchlistQuoteItem) => {
      if (isReplayingRef.current) {
        onToast(
          t(
            `历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止移除自选标的`,
            `Removing symbols is disabled during replay (${asOfDateRef.current || ''})`
          )
        );
        return;
      }
      const startGen = workspaceGenRef.current;
      const targetWs = workspaceRootRef.current || undefined;
      const startWsNorm = normWorkspaceRoot(targetWs);
      const isStaleOrReplay = () =>
        isReplayingRef.current ||
        workspaceGenRef.current !== startGen ||
        normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm;
      setSavingList(true);
      try {
        const remaining: WatchlistItem[] = (board?.items || [])
          .filter((x) => x.secid !== target.secid)
          .map((x) => ({
            secid: x.secid,
            code: x.code,
            secuCode: x.secuCode,
            name: x.name,
            marketKind: x.marketKind,
            currency: x.currency,
            group: x.group,
            note: x.note,
          }));
        await api.saveWatchlist({ items: remaining, workspaceRoot: targetWs });
        if (isStaleOrReplay()) return;
        window.dispatchEvent(new CustomEvent('srw:watchlist-updated', { detail: { action: 'remove', secid: target.secid } }));
        setSelectedSecids((prev) => {
          if (!prev.has(target.secid)) return prev;
          const next = new Set(prev);
          next.delete(target.secid);
          return next;
        });
        onToast(t(`已从自选看板移除：${target.name}`, `Removed from watchlist: ${target.name}`));
        await fetchBoard(false);
        await fetchGroups();
      } catch (err: any) {
        if (!isStaleOrReplay()) {
          onToast(t(`移除失败：${sanitizeWatchlistText(err?.message)}`, `Remove failed: ${sanitizeWatchlistText(err?.message)}`));
        }
      } finally {
        if (workspaceGenRef.current === startGen) setSavingList(false);
      }
    },
    [board?.items, fetchBoard, fetchGroups, onToast, t]
  );

  const handleResetDefaults = async () => {
    if (isReplayingRef.current) {
      setConfirmReset(false);
      onToast(
        t(
          `历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止重置自选组合`,
          `Resetting watchlist is disabled during replay (${asOfDateRef.current || ''})`
        )
      );
      return;
    }
    const startGen = workspaceGenRef.current;
    const targetWs = workspaceRootRef.current || undefined;
    const startWsNorm = normWorkspaceRoot(targetWs);
    const isStaleOrReplay = () =>
      isReplayingRef.current ||
      workspaceGenRef.current !== startGen ||
      normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm;
    setConfirmReset(false);
    setSavingList(true);
    try {
      await api.saveWatchlist({ reset: true, workspaceRoot: targetWs });
      if (isStaleOrReplay()) return;
      onToast(t('已恢复默认示例自选组合', 'Restored default sample watchlist'));
      await fetchBoard(false);
    } catch (err: any) {
      if (!isStaleOrReplay()) {
        onToast(t(`恢复失败：${sanitizeWatchlistText(err?.message)}`, `Reset failed: ${sanitizeWatchlistText(err?.message)}`));
      }
    } finally {
      if (workspaceGenRef.current === startGen) setSavingList(false);
    }
  };

  const getGroupWorkspace = () =>
    workspaceRootRef.current || groupsWorkspaceRef.current || groupsWorkspace || board?.workspaceRoot || undefined;

  const handleGroupMutationError = (err: any, prefix: string) => {
    const isWorkspaceMismatch = err?.status === 409 || err?.data?.code === 'WORKSPACE_MISMATCH';
    const msg = sanitizeWatchlistText(err?.message) || t('未知错误', 'Unknown error');
    if (isWorkspaceMismatch) {
      onToast(t(`${msg}（正在刷新最新工作空间分组）`, `${msg} (refreshing workspace groups)`));
      void fetchGroups();
      void fetchBoard(false);
      return;
    }
    onToast(`${prefix}：${msg}`);
  };

  const handleCreateGroup = async () => {
    if (isReplayingRef.current) {
      onToast(t(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止新建自选分组`, `Creating groups disabled during replay`));
      return;
    }
    const clean = newGroupName.trim();
    if (!clean || groupBusy) return;
    if (clean === '未分组') {
      onToast(t('「未分组」为系统保留分组名称，请使用其他名称', '"未分组" is a reserved system group name'));
      return;
    }
    const startGen = workspaceGenRef.current;
    const ws = getGroupWorkspace();
    const startWsNorm = normWorkspaceRoot(ws);
    const isStaleMutation = (resWs?: string | null) =>
      isReplayingRef.current ||
      workspaceGenRef.current !== startGen ||
      normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm ||
      Boolean(startWsNorm && resWs && normWorkspaceRoot(resWs) !== startWsNorm);
    setGroupBusy(true);
    try {
      const res = await v4Api.createWatchlistGroup({ name: clean, color: newGroupColor }, ws);
      if (isStaleMutation(res?.workspace)) return;
      if (res.workspace) {
        groupsWorkspaceRef.current = res.workspace;
        setGroupsWorkspace(res.workspace);
      }
      if (Array.isArray(res.groups)) setGroups(res.groups);
      setNewGroupName('');
      onToast(t(`已创建自选分组「${clean}」`, `Created watchlist group "${clean}"`));
    } catch (err: any) {
      if (!isStaleMutation()) handleGroupMutationError(err, t('新建分组失败', 'Create group failed'));
    } finally {
      if (workspaceGenRef.current === startGen) setGroupBusy(false);
    }
  };

  const handleRenameGroup = async (id: string) => {
    if (isReplayingRef.current) {
      setEditingGroupId(null);
      setEditingGroupName('');
      onToast(t(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止重命名自选分组`, `Renaming groups disabled during replay`));
      return;
    }
    const clean = editingGroupName.trim();
    if (!clean || groupBusy) return;
    if (clean === '未分组') {
      onToast(t('「未分组」为系统保留分组名称，请使用其他名称', '"未分组" is a reserved system group name'));
      return;
    }
    const startGen = workspaceGenRef.current;
    const ws = getGroupWorkspace();
    const startWsNorm = normWorkspaceRoot(ws);
    const isStaleMutation = (resWs?: string | null) =>
      isReplayingRef.current ||
      workspaceGenRef.current !== startGen ||
      normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm ||
      Boolean(startWsNorm && resWs && normWorkspaceRoot(resWs) !== startWsNorm);
    setGroupBusy(true);
    try {
      const res = await v4Api.updateWatchlistGroup(id, { name: clean }, ws);
      if (isStaleMutation(res?.workspace)) return;
      if (res.workspace) {
        groupsWorkspaceRef.current = res.workspace;
        setGroupsWorkspace(res.workspace);
      }
      if (Array.isArray(res.groups)) setGroups(res.groups);
      setEditingGroupId(null);
      setEditingGroupName('');
      onToast(t(`已重命名分组为「${clean}」`, `Renamed group to "${clean}"`));
      await fetchBoard(false);
    } catch (err: any) {
      if (!isStaleMutation()) handleGroupMutationError(err, t('更新分组失败', 'Update group failed'));
    } finally {
      if (workspaceGenRef.current === startGen) setGroupBusy(false);
    }
  };

  const handleReorderGroup = async (idx: number, delta: -1 | 1) => {
    if (isReplayingRef.current) {
      onToast(t(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止调整自选分组顺序`, `Reordering groups disabled during replay`));
      return;
    }
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= groups.length || groupBusy) return;
    const target = groups[idx];
    const displaced = groups[targetIdx];
    const startGen = workspaceGenRef.current;
    const ws = getGroupWorkspace();
    const startWsNorm = normWorkspaceRoot(ws);
    const isStaleMutation = (resWs?: string | null) =>
      isReplayingRef.current ||
      workspaceGenRef.current !== startGen ||
      normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm ||
      Boolean(startWsNorm && resWs && normWorkspaceRoot(resWs) !== startWsNorm);
    setGroupBusy(true);
    try {
      const res = await v4Api.updateWatchlistGroup(target.id, { order: targetIdx }, ws);
      if (isStaleMutation(res?.workspace)) return;
      if (res.workspace) {
        groupsWorkspaceRef.current = res.workspace;
        setGroupsWorkspace(res.workspace);
      }
      if (Array.isArray(res.groups) && res.groups[targetIdx]?.id === target.id) {
        setGroups(res.groups);
      } else if (displaced && displaced.id !== target.id) {
        const res2 = await v4Api.updateWatchlistGroup(displaced.id, { order: idx }, ws);
        if (isStaleMutation(res2?.workspace)) return;
        if (Array.isArray(res2.groups)) setGroups(res2.groups);
        else if (Array.isArray(res.groups)) setGroups(res.groups);
      } else if (Array.isArray(res.groups)) {
        setGroups(res.groups);
      }
    } catch (err: any) {
      if (!isStaleMutation()) handleGroupMutationError(err, t('调整分组顺序失败', 'Reorder group failed'));
    } finally {
      if (workspaceGenRef.current === startGen) setGroupBusy(false);
    }
  };

  const handleDeleteGroup = async (g: WatchlistGroup) => {
    if (isReplayingRef.current) {
      onToast(t(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止删除自选分组`, `Deleting groups disabled during replay`));
      return;
    }
    if (groupBusy) return;
    const startGen = workspaceGenRef.current;
    const ws = getGroupWorkspace();
    const startWsNorm = normWorkspaceRoot(ws);
    const isStaleMutation = (resWs?: string | null) =>
      isReplayingRef.current ||
      workspaceGenRef.current !== startGen ||
      normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm ||
      Boolean(startWsNorm && resWs && normWorkspaceRoot(resWs) !== startWsNorm);
    setGroupBusy(true);
    try {
      const res = await v4Api.deleteWatchlistGroup(g.id, ws);
      if (isStaleMutation(res?.workspace)) return;
      if (res.workspace) {
        groupsWorkspaceRef.current = res.workspace;
        setGroupsWorkspace(res.workspace);
      }
      if (Array.isArray(res.groups)) setGroups(res.groups);
      if (activeGroupId === g.id) setActiveGroupId('ALL');
      onToast(t(`已删除分组「${g.name}」`, `Deleted group "${g.name}"`));
      await fetchBoard(false);
    } catch (err: any) {
      if (!isStaleMutation()) handleGroupMutationError(err, t('删除分组失败', 'Delete group failed'));
    } finally {
      if (workspaceGenRef.current === startGen) setGroupBusy(false);
    }
  };

  const handleBatchMoveToGroup = async () => {
    if (isReplayingRef.current) {
      onToast(t(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止批量移动自选分组`, `Batch move disabled during replay`));
      return;
    }
    if (selectedSecids.size === 0 || !batchTargetGroupId || groupBusy) return;
    const grp = groups.find((g) => g.id === batchTargetGroupId);
    if (!grp) return;
    const startGen = workspaceGenRef.current;
    const ws = getGroupWorkspace();
    const startWsNorm = normWorkspaceRoot(ws);
    const isStaleMutation = (resWs?: string | null) =>
      isReplayingRef.current ||
      workspaceGenRef.current !== startGen ||
      normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm ||
      Boolean(startWsNorm && resWs && normWorkspaceRoot(resWs) !== startWsNorm);
    setGroupBusy(true);
    try {
      const res = await v4Api.moveWatchlistItemsToGroup(
        { secids: Array.from(selectedSecids), groupId: grp.id, groupName: grp.name },
        ws
      );
      if (isStaleMutation(res?.workspace)) return;
      if (res.workspace) {
        groupsWorkspaceRef.current = res.workspace;
        setGroupsWorkspace(res.workspace);
      }
      if (Array.isArray(res.groups)) setGroups(res.groups);
      setSelectedSecids(new Set());
      onToast(
        t(
          `已将 ${res.movedCount ?? selectedSecids.size} 只标的移入「${grp.name}」`,
          `Moved ${res.movedCount ?? selectedSecids.size} symbols to "${grp.name}"`
        )
      );
      await fetchBoard(false);
    } catch (err: any) {
      if (!isStaleMutation()) handleGroupMutationError(err, t('批量移组失败', 'Batch move failed'));
    } finally {
      if (workspaceGenRef.current === startGen) setGroupBusy(false);
    }
  };

  const handleImportSampleStarters = async () => {
    if (isReplayingRef.current) {
      onToast(t(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止修改自选列表`, `Modifying watchlist disabled during replay`));
      return;
    }
    const startGen = workspaceGenRef.current;
    const startWsRoot = String(workspaceRootRef.current || board?.workspaceRoot || workspace?.paths?.projectRoot || '').trim();
    const startWsNorm = normWorkspaceRoot(startWsRoot);
    const starters = [
      { secid: '1.600519', code: '600519', secuCode: '600519.SH', name: '贵州茅台', marketKind: 'CN' as const, currency: 'CNY' as const, group: 'A股核心', note: '消费龙头示例' },
      { secid: '0.300750', code: '300750', secuCode: '300750.SZ', name: '宁德时代', marketKind: 'CN' as const, currency: 'CNY' as const, group: 'A股核心', note: '新能源龙头示例' },
      { secid: '1.601318', code: '601318', secuCode: '601318.SH', name: '中国平安', marketKind: 'CN' as const, currency: 'CNY' as const, group: 'A股核心', note: '大金融核心示例' },
      { secid: '0.300308', code: '300308', secuCode: '300308.SZ', name: '中际旭创', marketKind: 'CN' as const, currency: 'CNY' as const, group: 'AI算力', note: '科技成长示例' },
      { secid: '1.600036', code: '600036', secuCode: '600036.SH', name: '招商银行', marketKind: 'CN' as const, currency: 'CNY' as const, group: 'A股核心', note: '高股息银行示例' },
    ];
    setSavingList(true);
    try {
      for (const item of starters) {
        if (isReplayingRef.current) {
          onToast(t(`已切入历史回溯态（${asOfDateRef.current || '回溯中'}），已中止继续导入实时示例股`, `Entered replay mode; aborted starter import`));
          return;
        }
        if (workspaceGenRef.current !== startGen || normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm) {
          onToast(t('工作空间已切换，已中止继续导入示例股', 'Workspace switched; aborted starter import'));
          return;
        }
        const res = await api.addWatchlistItem(item, true, startWsRoot || undefined);
        if (isReplayingRef.current) {
          onToast(t(`已切入历史回溯态（${asOfDateRef.current || '回溯中'}），已中止后续示例股导入`, `Entered replay mode; aborted starter import`));
          return;
        }
        const resWsNorm = normWorkspaceRoot(res?.workspaceRoot);
        if (
          workspaceGenRef.current !== startGen ||
          normWorkspaceRoot(workspaceRootRef.current) !== startWsNorm ||
          (startWsNorm && resWsNorm && resWsNorm !== startWsNorm)
        ) {
          onToast(t('工作空间已切换，已中止继续导入示例股', 'Workspace switched; aborted starter import'));
          return;
        }
      }
      onToast(t('已一键导入 5 只 A 股核心示例标的，正在拉取实时盘口', 'Imported 5 core A-share starter symbols; fetching live quotes'));
      void fetchBoard(true);
    } catch (err: any) {
      if (
        !isReplayingRef.current &&
        workspaceGenRef.current === startGen &&
        normWorkspaceRoot(workspaceRootRef.current) === startWsNorm
      ) {
        onToast(t(`导入示例股失败：${sanitizeWatchlistText(err?.message)}`, `Import starters failed: ${sanitizeWatchlistText(err?.message)}`));
      }
    } finally {
      if (workspaceGenRef.current === startGen) setSavingList(false);
    }
  };

  const activeGroupObj = useMemo(
    () => (activeGroupId !== 'ALL' ? groups.find((g) => g.id === activeGroupId) || null : null),
    [activeGroupId, groups]
  );

  const filteredItems = useMemo(() => {
    const raw = (board?.items || []).filter((it) => {
      if (activeGroupObj) {
        const gid = (it as any).groupId;
        if (gid !== activeGroupObj.id && it.group !== activeGroupObj.name) return false;
      }
      if (marketFilter === 'ALL') return true;
      if (marketFilter === 'GLOBAL') return ['TW', 'KR', 'FR', 'UK', 'JP', 'DE'].includes(it.marketKind);
      return it.marketKind === marketFilter;
    });
    if (sortMode === 'custom' || isReplaying) return raw;
    const copy = [...raw];
    if (sortMode === 'pctDesc') copy.sort((a, b) => (b.pct ?? -999) - (a.pct ?? -999));
    else if (sortMode === 'pctAsc') copy.sort((a, b) => (a.pct ?? 999) - (b.pct ?? 999));
    else if (sortMode === 'amountDesc') copy.sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0));
    else if (sortMode === 'volRatioDesc') copy.sort((a, b) => (b.volumeRatio ?? -1) - (a.volumeRatio ?? -1));
    return copy;
  }, [board?.items, activeGroupObj, marketFilter, sortMode, isReplaying]);

  // TradingView split active symbol + K-line loader
  const activeTvSecid = useMemo(() => {
    if (tvSelectedSecid && filteredItems.some((x) => x.secid === tvSelectedSecid)) return tvSelectedSecid;
    return filteredItems[0]?.secid || '';
  }, [tvSelectedSecid, filteredItems]);

  const tvAsOfKey = asOfDate ? normalizeReplayDateStr(asOfDate) : '';
  const expectedTvKey = activeTvSecid ? `${activeTvSecid}|${tvTimeframe}|${tvAsOfKey || 'latest'}` : '';

  useEffect(() => {
    if (!isActive || explorerTab !== 'watchlist' || viewMode !== 'tv_split' || !activeTvSecid) {
      tvAbortRef.current?.abort();
      tvAbortRef.current = null;
      return;
    }
    let alive = true;
    tvAbortRef.current?.abort();
    const controller = new AbortController();
    tvAbortRef.current = controller;
    const seq = ++tvLoadSeqRef.current;

    setTvLoading(true);
    setTvDetail(null);
    setTvError(null);
    const useV4 = tvTimeframe === 'month' || tvTimeframe === '30m' || tvTimeframe === '5m' || Boolean(tvAsOfKey);
    const req = useV4
      ? v4Api.getSecurityChartV4(activeTvSecid, tvTimeframe, tvAsOfKey || null, controller.signal)
      : api.getSecurityDetail(activeTvSecid, tvTimeframe as KlineTimeframe);
    req
      .then((res: any) => {
        if (!alive || seq !== tvLoadSeqRef.current || controller.signal.aborted) return;
        if (tvAbortRef.current === controller) tvAbortRef.current = null;
        if (res?.secid && res.secid !== activeTvSecid) return;
        if (res?.timeframe && res.timeframe !== tvTimeframe) return;
        if (tvAsOfKey && res?.asOfDate && normalizeReplayDateStr(res.asOfDate) !== tvAsOfKey) return;
        const qm = res?.quoteMeta && typeof res.quoteMeta === 'object' ? res.quoteMeta : null;
        const coverageLimited = Boolean(res?.coverageLimited ?? qm?.coverageLimited);
        const coverageReason = (res?.coverageReason ?? qm?.coverageReason ?? null) as string | null;
        const earliestAvailableDate = (res?.earliestAvailableDate ?? qm?.earliestAvailableDate ?? null) as string | null;
        const rawCoverageMessage = (res?.coverageMessage ?? qm?.coverageMessage ?? null) as string | null;
        const coverageMessage =
          (rawCoverageMessage ? sanitizeWatchlistText(rawCoverageMessage) : null) ||
          (coverageLimited
            ? t(
                `历史分钟K线回溯超出上游窗口覆盖（${earliestAvailableDate ? `最早可用 ${earliestAvailableDate}，` : ''}${
                  tvAsOfKey ? `目标截面 ${tvAsOfKey}` : '超出可用窗口'
                }）`,
                `Intraday replay exceeds upstream coverage (${earliestAvailableDate ? `earliest ${earliestAvailableDate}, ` : ''}${
                  tvAsOfKey ? `as-of ${tvAsOfKey}` : 'out of window'
                })`
              )
            : null);

        const isReplayReq = Boolean(tvAsOfKey);
        if (!res || res.ok === false || !res.quote || (isReplayReq && qm?.verified !== true)) {
          setTvDetail(null);
          setTvError(
            sanitizeWatchlistText(
              coverageMessage ||
                res?.error ||
                (isReplayReq && qm?.verified !== true
                  ? t(
                      `历史截面 (${tvAsOfKey}) 行情未通过复权校验，已拦截未认证报价与K线`,
                      `Unverified adjustment at snapshot (${tvAsOfKey}); blocked unauthenticated K-line`
                    )
                  : tvAsOfKey
                  ? t(`历史截面 (${tvAsOfKey}) 暂无该标的 ${tvTimeframe} 行情数据`, `No ${tvTimeframe} data at snapshot (${tvAsOfKey})`)
                  : t('当前周期或历史截面数据暂不可用', 'Timeframe or snapshot data unavailable'))
            )
          );
          return;
        }
        const resKlines = Array.isArray(res.klines) ? res.klines : [];
        if (resKlines.length === 0 && coverageLimited && coverageMessage) {
          setTvError(sanitizeWatchlistText(coverageMessage));
        }
        setTvDetail((prev) =>
          preserveNewerChartDrawings(
            {
              ...(prev?._reqKey === expectedTvKey ? prev : {}),
              ...res,
              secid: res.secid || activeTvSecid,
              timeframe: tvTimeframe,
              _asOfDate: tvAsOfKey || null,
              _reqKey: expectedTvKey,
              coverageLimited,
              coverageReason,
              earliestAvailableDate,
              coverageMessage,
            } as SecurityDetailV4Data,
            prev?._reqKey === expectedTvKey ? prev : null,
            activeTvSecid,
            tvTimeframe
          )
        );
      })
      .catch((err: any) => {
        if (err?.name === 'AbortError' || controller.signal.aborted || !alive || seq !== tvLoadSeqRef.current) return;
        if (tvAbortRef.current === controller) tvAbortRef.current = null;
        setTvDetail(null);
        setTvError(sanitizeWatchlistText(err?.message) || t('K线加载失败', 'Failed to load K-line'));
      })
      .finally(() => {
        if (alive && seq === tvLoadSeqRef.current) setTvLoading(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [isActive, explorerTab, viewMode, activeTvSecid, tvTimeframe, tvAsOfKey, expectedTvKey, t]);

  // Sync chart drawings events
  useEffect(() => {
    const onDrawingsBus = (ev: Event) => {
      setTvDetail((prev) =>
        prev?._reqKey === expectedTvKey && prev?.secid === activeTvSecid && prev.timeframe === tvTimeframe
          ? applyChartDrawingsEvent(prev, ev, activeTvSecid, tvTimeframe)
          : prev
      );
      setDetailData((prev) =>
        prev?._reqKey === expectedDetailKey && prev?.secid === detailSecid && prev.timeframe === detailTimeframe
          ? applyChartDrawingsEvent(prev, ev, detailSecid, detailTimeframe)
          : prev
      );
    };
    window.addEventListener('srw-chart-drawings-changed', onDrawingsBus);
    return () => window.removeEventListener('srw-chart-drawings-changed', onDrawingsBus);
  }, [expectedTvKey, expectedDetailKey, activeTvSecid, tvTimeframe, detailSecid, detailTimeframe]);

  // Keyboard ↑↓ stock navigation in TV Split mode
  useEffect(() => {
    if (!isActive || explorerTab !== 'watchlist' || viewMode !== 'tv_split' || filteredItems.length <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const idx = Math.max(0, filteredItems.findIndex((x) => x.secid === activeTvSecid));
      const nextIdx = e.key === 'ArrowDown' ? (idx + 1) % filteredItems.length : (idx - 1 + filteredItems.length) % filteredItems.length;
      setTvSelectedSecid(filteredItems[nextIdx].secid);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, explorerTab, viewMode, filteredItems, activeTvSecid]);

  const watchlistQuoteColumns = useWatchlistQuoteColumns({
    isReplaying,
    asOfDate,
    companySnapMap,
    strategySignalMap,
    getEffectiveLocalCoverage,
    loadingCoverage,
    savingList,
    onOpenDetailModal: (secid) => void openDetailModal(secid),
    onLoadCompanySnap: (item) => void loadCompanySnap(item),
    onQuickAnalyzeStock,
    onRemoveSecurity: (item) => void handleRemoveSecurity(item),
  });

  const watchlistQuoteTemplates = useWatchlistQuoteTemplates();

  return (
    <div
      className="scroll-page"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        minWidth: 0,
        ...(explorerTab === 'watchlist' && viewMode === 'tv_split' ? { paddingBottom: 14 } : {}),
      }}
    >
      {/* 全球多市场顶层视图切换 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          gap: 10,
          flexWrap: 'wrap',
          borderBottom: '1px solid var(--border-strong)',
        }}
      >
        <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
          {[
            { id: 'watchlist', label: t('我的自选', 'My Watchlist') },
            { id: 'global_stocks', label: t('全球股市', 'Global Equities') },
            { id: 'futures', label: t('大宗期货', 'World Futures') },
            ...(CRYPTO_ENABLED ? [{ id: 'crypto', label: t('加密货币 24/7', 'Crypto 24/7') }] : []),
          ].map((tb) => (
            <button
              key={tb.id}
              type="button"
              className={`seg-tab ${explorerTab === tb.id ? 'active' : ''}`}
              onClick={() => setExplorerTab(tb.id as any)}
            >
              {tb.label}
            </button>
          ))}
        </div>
        <div className="cockpit-action-group" style={{ marginBottom: 6 }}>
          {explorerTab === 'watchlist' && board && (board.benchmarks.length > 0 || board.crossPairs.length > 0) && (
            <button
              type="button"
              className="cockpit-seg-btn"
              style={showMacroAnchors ? { color: 'var(--navy)', background: 'var(--bg-hover)' } : undefined}
              onClick={() => setShowMacroAnchors((v) => !v)}
            >
              <Globe size={12} />{' '}
              {showMacroAnchors
                ? t('收起跨市场指数与联动', 'Hide Benchmarks & Spreads')
                : t('展开跨市场指数与中美联动', 'Show Benchmarks & Spreads')}
            </button>
          )}
          {onNavigateShortTerm && (
            <button type="button" className="cockpit-seg-btn" onClick={onNavigateShortTerm}>
              <Zap size={12} color="var(--crimson)" /> {t('短线看盘', 'Short-Term')}
            </button>
          )}
        </div>
      </div>

      {/* 全球股市 / 世界期货 / 加密货币一键浏览 */}
      {explorerTab !== 'watchlist' && (
        <GlobalMarketsExplorerGrid
          explorerTab={explorerTab}
          globalOverview={globalOverview}
          existingSecids={existingSecids}
          savingList={savingList}
          isReplaying={isReplaying}
          asOfDate={asOfDate}
          onRefreshGlobal={() => api.getGlobalMarketsOverview().then(setGlobalOverview).catch(() => {})}
          onOpenFullscreenStock={onOpenFullscreenStock}
          onAddSecurity={(cand) => void handleAddSecurity(cand)}
        />
      )}

      {/* 顶部控制栏：搜索 + 策略叠加 + 刷新 + 筛选 + 分组 */}
      <WatchlistControlToolbar
        visible={explorerTab === 'watchlist'}
        board={board}
        searchWrapRef={searchWrapRef}
        searchInput={searchInput}
        onChangeSearchInput={setSearchInput}
        searchResults={searchResults}
        searchUnresolved={searchUnresolved}
        searching={searching}
        dropdownOpen={dropdownOpen}
        onSetDropdownOpen={setDropdownOpen}
        onClearSearch={() => {
          setSearchInput('');
          setSearchResults([]);
          setDropdownOpen(false);
        }}
        existingSecids={existingSecids}
        savingList={savingList}
        onAddSecurity={(cand) => void handleAddSecurity(cand)}
        liveStrategies={liveStrategies}
        activeOverlayStrategyId={activeOverlayStrategyId}
        onChangeOverlayStrategyId={(next) => {
          setActiveOverlayStrategyId(next);
          try {
            if (next) localStorage.setItem('srw_active_live_strategy_id_v1', next);
            else localStorage.removeItem('srw_active_live_strategy_id_v1');
          } catch {
            // ignore
          }
          window.dispatchEvent(new Event('srw-published-strategies-changed'));
        }}
        scanningSignals={scanningSignals}
        refreshSec={refreshSec}
        onChangeRefreshSec={setRefreshSec}
        refreshing={refreshing}
        onRefreshBoard={() => void fetchBoard(false)}
        syncingXueqiu={syncingXueqiu}
        onSyncXueqiu={() => void handleSyncXueqiuWatchlist()}
        confirmReset={confirmReset}
        onSetConfirmReset={setConfirmReset}
        onResetDefaults={() => void handleResetDefaults()}
        marketFilter={marketFilter}
        onChangeMarketFilter={setMarketFilter}
        sortMode={sortMode}
        onChangeSortMode={setSortMode}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        groups={groups}
        activeGroupId={activeGroupId}
        onChangeActiveGroupId={setActiveGroupId}
        onOpenGroupModal={() => setGroupModalOpen(true)}
        selectedSecids={selectedSecids}
        onClearSelectedSecids={() => setSelectedSecids(new Set())}
        batchTargetGroupId={batchTargetGroupId}
        onChangeBatchTargetGroupId={setBatchTargetGroupId}
        groupBusy={groupBusy}
        onBatchMoveToGroup={() => void handleBatchMoveToGroup()}
        isReplaying={isReplaying}
        asOfDate={asOfDate}
      />

      {explorerTab === 'watchlist' && (
        <>
          {isReplaying && (
            <ReplayMuteNotice
              moduleName={t('自选实时盘口与分时轮询', 'Watchlist Live Quotes & Intraday Polling')}
              supportLevel="live_only_muted"
              reason={t(
                `历史态已静默（截面日 ${asOfDate}）：实时报价、盘中分时轮询与最新年报财务摘要已自动暂停以防未来及当日数据串扰；切换至 K 线视图可查看严格截断至 ${asOfDate} 的历史走势。`,
                `Live quotes, intraday polling, and latest financials are muted during replay (${asOfDate}). Open K-line charts for historical bars strictly truncated to ${asOfDate}.`
              )}
            />
          )}

          {error && (
            <div
              className="cockpit-sheet"
              style={{ padding: '9px 14px', borderColor: 'var(--crimson)', display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--crimson)' }}
            >
              <span className="cockpit-dot cockpit-dot-crimson" />
              <span>
                {t('行情拉取异常：', 'Quote fetch error: ')}
                {sanitizeWatchlistText(error)}
              </span>
            </div>
          )}

          {/* 中美港核心基准指数条与中美跨市场联动观察 */}
          <WatchlistMacroAnchorsBand
            showMacroAnchors={showMacroAnchors}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
            board={board}
            workspace={workspace}
            onOpenEntity={onOpenEntity}
          />

          {/* 主体视图：加载 / 空态 / TV分栏 / 多图卡片网格 / 可定制行情表 */}
          {loading ? (
            <div className="panel panel-pad" style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
              <Loader2 size={20} className="spin" style={{ marginBottom: 8 }} />
              <div>{t('正在拉取 A股 & 美股实时盘中报价、分时走势与分钟成交量...', 'Loading CN & US live quotes, intraday curves, and volume...')}</div>
            </div>
          ) : filteredItems.length === 0 ? (
            <div
              className="panel panel-pad"
              style={{
                textAlign: 'center',
                padding: '36px 24px',
                color: 'var(--text-muted)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text)' }}>
                {board && board.items.length > 0
                  ? t('当前筛选条件下暂无匹配的自选标的', 'No matching watchlist symbols under current filters')
                  : t('你的全球自选监控台还是空的，10 秒导入示例股即可开启实时盯盘', 'Your global watchlist is empty. Import starter symbols to begin monitoring.')}
              </div>
              <div style={{ fontSize: 12.5, maxWidth: 480 }}>
                {t(
                  '支持 A 股、港美股与全球期货实时分时、K 线支撑压力与量化策略 B/S 信号叠加。',
                  'Supports CN, HK, US equities & global futures intraday curves, K-line S/R analysis, and quant strategy B/S overlays.'
                )}
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
                {(!board || board.items.length === 0) && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingList || isReplaying}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止导入实时示例自选`, `Importing starters disabled during replay`)
                        : undefined
                    }
                    onClick={() => void handleImportSampleStarters()}
                  >
                    <Sparkles size={13} /> {t('一键导入 5 只 A 股核心示例股', 'Import 5 Core A-Share Starters')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setMarketFilter('ALL');
                    const input = searchWrapRef.current?.querySelector('input');
                    input?.focus();
                  }}
                >
                  <Search size={13} /> {t('搜索添加自定义标的', 'Search & Add Symbol')}
                </button>
              </div>
            </div>
          ) : viewMode === 'tv_split' ? (
            <WatchlistTvSplitView
              filteredItems={filteredItems}
              tvSelectedSecid={tvSelectedSecid}
              onSelectTvSecid={setTvSelectedSecid}
              tvTimeframe={tvTimeframe}
              onChangeTvTimeframe={setTvTimeframe}
              tvDetail={tvDetail}
              expectedTvKey={expectedTvKey}
              tvLoading={tvLoading}
              tvError={tvError}
              tvChartPane={tvChartPane}
              onChangeTvChartPane={setTvChartPane}
              tvRailCollapsed={tvRailCollapsed}
              onToggleTvRailCollapsed={() => setTvRailCollapsed((v) => !v)}
              getEffectiveLocalCoverage={getEffectiveLocalCoverage}
              loadingCoverage={loadingCoverage}
              isReplaying={isReplaying}
              asOfDate={asOfDate}
              isActive={isActive}
              onOpenFullscreenStock={onOpenFullscreenStock}
              onQuickAnalyzeStock={onQuickAnalyzeStock}
              onToast={onToast}
            />
          ) : viewMode === 'cards' ? (
            <WatchlistCardsGridView
              filteredItems={filteredItems}
              findLinkedJudgments={findLinkedJudgments}
              strategySignalMap={strategySignalMap}
              companySnapMap={companySnapMap}
              getEffectiveLocalCoverage={getEffectiveLocalCoverage}
              loadingCoverage={loadingCoverage}
              savingList={savingList}
              isReplaying={isReplaying}
              asOfDate={asOfDate}
              onOpenDetailModal={(secid) => void openDetailModal(secid)}
              onLoadCompanySnap={(item) => void loadCompanySnap(item)}
              onRemoveSecurity={(item) => void handleRemoveSecurity(item)}
              onPreviewEntity={onPreviewEntity}
              onQuickAnalyzeStock={onQuickAnalyzeStock}
              onOpenTechnical={onOpenTechnical}
              onOpenFullscreenStock={onOpenFullscreenStock}
              onToast={onToast}
            />
          ) : (
            <CustomizableQuoteTable<WatchlistQuoteItem>
              tableId="watchlist_main"
              rows={filteredItems}
              rowKey={(item) => item.secid}
              columns={watchlistQuoteColumns}
              builtinTemplates={watchlistQuoteTemplates}
              defaultTemplateId="default"
              stickyColumnKey="name"
              selectable={!isReplaying}
              selectedKeys={selectedSecids}
              onToggleSelectKey={(secid) =>
                setSelectedSecids((prev) => {
                  const next = new Set(prev);
                  if (next.has(secid)) next.delete(secid);
                  else next.add(secid);
                  return next;
                })
              }
              onToggleSelectAll={(allKeys) =>
                setSelectedSecids((prev) => {
                  const allChecked = allKeys.length > 0 && allKeys.every((k) => prev.has(k));
                  return allChecked ? new Set() : new Set(allKeys);
                })
              }
              getHoverStock={(item) => ({
                secid: item.secid,
                code: item.code,
                name: item.name,
                market: item.marketKind,
                price: isReplaying ? null : item.price,
                changePct: isReplaying ? null : item.pct,
              })}
              onRowClick={(item) => void openDetailModal(item.secid)}
              emptyText={t('当前分组或市场筛选条件下暂无自选标的', 'No watchlist symbols match the selected group or market filter')}
            />
          )}
        </>
      )}

      {/* 个股深度卡片与补数/图表详情弹窗 */}
      <WatchlistDetailModal
        detailSecid={detailSecid}
        detailTimeframe={detailTimeframe}
        detailData={detailData}
        expectedDetailKey={expectedDetailKey}
        detailError={detailError}
        loadingDetail={loadingDetail}
        board={board}
        isReplaying={isReplaying}
        asOfDate={asOfDate}
        repairFreq={repairFreq}
        onChangeRepairFreq={setRepairFreq}
        repairStartDate={repairStartDate}
        repairEndDate={repairEndDate}
        onChangeManualRepairRange={setManualRepairRange}
        selectedCoverage={selectedCoverage}
        getEffectiveLocalCoverage={getEffectiveLocalCoverage}
        loadingCoverage={loadingCoverage}
        onRefreshCoverage={(secids, force) => void refreshLocalCoverage(secids, force)}
        repairJobsBySecid={repairJobsBySecid}
        submittingRepair={submittingRepair}
        repairFeedback={repairFeedback}
        onClearRepairFeedback={() => setRepairFeedback(null)}
        onSubmitSymbolRepair={(target) => void handleSubmitSymbolRepair(target)}
        onClose={closeDetailModal}
        onReloadDetail={(secid, tf) => void openDetailModal(secid, tf)}
        onQuickAnalyzeStock={onQuickAnalyzeStock}
        onOpenFullscreenStock={onOpenFullscreenStock}
        onToast={onToast}
      />

      {/* 自定义自选分组管理弹窗 */}
      <WatchlistGroupModal
        open={groupModalOpen}
        isReplaying={isReplaying}
        groups={groups}
        newGroupName={newGroupName}
        onChangeNewGroupName={setNewGroupName}
        newGroupColor={newGroupColor}
        onChangeNewGroupColor={setNewGroupColor}
        editingGroupId={editingGroupId}
        editingGroupName={editingGroupName}
        onStartEditGroup={(id, name) => {
          setEditingGroupId(id);
          setEditingGroupName(name);
        }}
        onCancelEditGroup={() => setEditingGroupId(null)}
        onChangeEditingGroupName={setEditingGroupName}
        groupBusy={groupBusy}
        onCreateGroup={() => void handleCreateGroup()}
        onRenameGroup={(id) => void handleRenameGroup(id)}
        onReorderGroup={(idx, delta) => void handleReorderGroup(idx, delta)}
        onDeleteGroup={(g) => void handleDeleteGroup(g)}
        onClose={() => setGroupModalOpen(false)}
      />
    </div>
  );
};
