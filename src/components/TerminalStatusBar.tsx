import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  ChevronLeft,
  ChevronRight,
  Clock,
  Database,
  Loader2,
  Pin,
  PinOff,
  RotateCcw,
  Settings,
  Sparkles,
} from 'lucide-react';
import { api, getClientWorkspaceRoot } from '../api';
import { v4Api } from '../api-v4';
import { requireClientFeature } from '../config/entitlements';
import { useI18n } from '../i18n';
import { useReplay } from '../contexts/ReplayContext';
import { useSlimeBotCore } from '../contexts/SlimeBotContext';
import { useEventStreamStatus, useSseEvent } from '../contexts/EventStreamContext';
import type { BackgroundJobSummary } from '../types';
import type { ObservabilityPipelineSnapshot } from '../types-v4';
import { DataPipelineDrawer } from './DataPipelineDrawer';

export interface TerminalStatusBarProps {
  jobs?: BackgroundJobSummary[];
  pinnedBottomBar: boolean;
  onTogglePinBottomBar: () => void;
  onOpenFullscreenStock: (secid: string, name?: string) => void;
  onOpenMarketTemp: () => void;
  onJumpToJob?: (job: BackgroundJobSummary) => void;
}

interface StatusBarPrefs {
  indices: string[];
  clickTarget: 'fullscreen' | 'market_temp';
}

interface IndexQuoteItem {
  secid: string;
  name: string;
  shortName: string;
  price: number | null;
  pct: number | null;
}

const PREFS_KEY = 'srw-terminal-statusbar-prefs-v1';
const DEFAULT_INDICES = ['1.000001', '0.399006', '1.000688', '100.NDX'];

const INDEX_CATALOG: { secid: string; name: string; shortName: string }[] = [
  { secid: '1.000001', name: '上证指数', shortName: '上证' },
  { secid: '0.399001', name: '深证成指', shortName: '深证' },
  { secid: '0.399006', name: '创业板指', shortName: '创业板' },
  { secid: '1.000688', name: '科创50', shortName: '科创50' },
  { secid: '0.899050', name: '北证50', shortName: '北证50' },
  { secid: '100.NDX', name: '纳斯达克100', shortName: '纳指' },
  { secid: '100.SPX', name: '标普500', shortName: '标普' },
  { secid: '116.HSI', name: '恒生指数', shortName: '恒指' },
];

function getLocalTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function countSnapshotSourceErrors(snap: ObservabilityPipelineSnapshot | null): number {
  if (!snap) return 0;
  const snapAny = snap as ObservabilityPipelineSnapshot & {
    sourceErrors?: unknown;
    jobsStatus?: string;
    summary?: ObservabilityPipelineSnapshot['summary'] & { sourceErrorCount?: number };
    scheduler?: ObservabilityPipelineSnapshot['scheduler'] & { status?: string };
    backfill?: ObservabilityPipelineSnapshot['backfill'] & { status?: string };
    quantSync?: ObservabilityPipelineSnapshot['quantSync'] & { status?: string };
    channels?: ObservabilityPipelineSnapshot['channels'] & { status?: string };
  };
  let rawCount = 0;
  if (Array.isArray(snapAny.sourceErrors)) {
    rawCount = snapAny.sourceErrors.length;
  } else if (snapAny.sourceErrors && typeof snapAny.sourceErrors === 'object') {
    rawCount = Object.keys(snapAny.sourceErrors).length;
  }
  const summaryCount = Number(snapAny.summary?.sourceErrorCount ?? 0);
  const subStatusCount = [
    snapAny.jobsStatus,
    snapAny.scheduler?.status,
    snapAny.backfill?.status,
    snapAny.quantSync?.status,
    snapAny.channels?.status,
  ].filter((st) => st === 'error').length;
  return Math.max(Number.isFinite(summaryCount) ? summaryCount : 0, rawCount, subStatusCount);
}

function loadStatusBarPrefs(): StatusBarPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { indices: DEFAULT_INDICES, clickTarget: 'fullscreen' };
    const parsed = JSON.parse(raw);
    const indices = Array.isArray(parsed?.indices)
      ? parsed.indices.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 5)
      : DEFAULT_INDICES;
    return {
      indices: indices.length >= 2 ? indices : DEFAULT_INDICES,
      clickTarget: parsed?.clickTarget === 'market_temp' ? 'market_temp' : 'fullscreen',
    };
  } catch {
    return { indices: DEFAULT_INDICES, clickTarget: 'fullscreen' };
  }
}

const EMPTY_JOBS: BackgroundJobSummary[] = [];

function normWsRoot(ws?: string | null): string {
  return String(ws || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

export const TerminalStatusBar: React.FC<TerminalStatusBarProps> = ({
  jobs = EMPTY_JOBS,
  pinnedBottomBar,
  onTogglePinBottomBar,
  onOpenFullscreenStock,
  onOpenMarketTemp,
  onJumpToJob,
}) => {
  const { pctColor, formatPct, formatYi, t } = useI18n();
  const {
    asOfDate,
    isReplaying,
    availableDates,
    archivedPacketDates,
    calendarUnavailable,
    partialCalendar,
    setReplayDate,
    stepTradingDay,
    exitReplay,
  } = useReplay();
  const calendarLocked = Boolean(calendarUnavailable || partialCalendar);
  const {
    botState,
    sending,
    dockDrawerOpen,
    setDockDrawerOpen,
  } = useSlimeBotCore();
  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef<boolean>(sseConnected);
  sseConnectedRef.current = sseConnected;

  const [prefs, setPrefs] = useState<StatusBarPrefs>(() => loadStatusBarPrefs());
  const [quoteMap, setQuoteMap] = useState<Record<string, IndexQuoteItem>>({});
  const [twoMarketAmtYi, setTwoMarketAmtYi] = useState<number | null>(null);
  const [pipelineSnap, setPipelineSnap] = useState<ObservabilityPipelineSnapshot | null>(null);
  const [pipelineError, setPipelineError] = useState<string | null>(null);
  const [pipelineLoading, setPipelineLoading] = useState<boolean>(false);
  const [pipelineOpen, setPipelineOpen] = useState<boolean>(false);
  const [replayPopoverOpen, setReplayPopoverOpen] = useState<boolean>(false);
  const [configPopoverOpen, setConfigPopoverOpen] = useState<boolean>(false);
  const [signalUnreadCount, setSignalUnreadCount] = useState<number>(0);
  const [signalDrawerOpen, setSignalDrawerOpen] = useState<boolean>(false);

  const barRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef<boolean>(true);
  const wsGenRef = useRef<number>(0);
  const pipelineReqSeqRef = useRef<number>(0);
  const marketReqSeqRef = useRef<number>(0);
  const marketInFlightRef = useRef<boolean>(false);
  const pipelineInFlightRef = useRef<boolean>(false);
  const isReplayingRef = useRef<boolean>(isReplaying);
  isReplayingRef.current = isReplaying;

  const updatePrefs = useCallback((next: StatusBarPrefs) => {
    setPrefs(next);
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }, []);

  // Poll index quotes for left micro-strip
  const loadIndices = useCallback(async () => {
    if (isReplayingRef.current) return;
    if (marketInFlightRef.current) return;
    const reqGen = wsGenRef.current;
    const reqSeq = ++marketReqSeqRef.current;
    const reqWs = normWsRoot(getClientWorkspaceRoot());
    marketInFlightRef.current = true;
    try {
      const [stripRes, globalRes] = await Promise.all([
        api.getMarketTickerStrip(false).catch(() => null),
        api.getGlobalMarketsOverview().catch(() => null),
      ]);
      if (
        !mountedRef.current ||
        isReplayingRef.current ||
        reqGen !== wsGenRef.current ||
        reqSeq !== marketReqSeqRef.current ||
        normWsRoot(getClientWorkspaceRoot()) !== reqWs
      ) {
        return;
      }
      const nextMap: Record<string, IndexQuoteItem> = {};
      const ingestList = (list: any[]) => {
        for (const item of list) {
          if (!item?.secid) continue;
          const cat = INDEX_CATALOG.find((c) => c.secid === item.secid);
          const rawName = String(item.name || cat?.name || item.secid);
          const shortName = cat?.shortName || rawName.replace('指数', '').replace('成指', '');
          nextMap[item.secid] = {
            secid: item.secid,
            name: rawName,
            shortName,
            price: item.price != null && Number.isFinite(Number(item.price)) ? Number(item.price) : null,
            pct: item.pct != null && Number.isFinite(Number(item.pct)) ? Number(item.pct) : null,
          };
        }
      };

      if (Array.isArray(stripRes?.benchmarks)) ingestList(stripRes.benchmarks);
      if (stripRes?.temperature?.twoMarketAmtYi != null) {
        setTwoMarketAmtYi(Number(stripRes.temperature.twoMarketAmtYi));
      }
      if (Array.isArray(globalRes?.globalStocks)) ingestList(globalRes.globalStocks);
      if (Array.isArray(globalRes?.futures)) ingestList(globalRes.futures);
      if (Object.keys(nextMap).length > 0) {
        setQuoteMap((prev) => ({ ...prev, ...nextMap }));
      }
    } finally {
      if (reqGen === wsGenRef.current && reqSeq === marketReqSeqRef.current) {
        marketInFlightRef.current = false;
      }
    }
  }, []);

  // Apply ticker_update pushed over SSE without extra HTTP polls
  useSseEvent(
    'ticker_update',
    (payload) => {
      if (isReplayingRef.current || !payload?.data) return;
      const stripRes = payload.data;
      const nextMap: Record<string, IndexQuoteItem> = {};
      if (Array.isArray(stripRes?.benchmarks)) {
        for (const item of stripRes.benchmarks) {
          if (!item?.secid) continue;
          const cat = INDEX_CATALOG.find((c) => c.secid === item.secid);
          const rawName = String(item.name || cat?.name || item.secid);
          const shortName = cat?.shortName || rawName.replace('指数', '').replace('成指', '');
          nextMap[item.secid] = {
            secid: item.secid,
            name: rawName,
            shortName,
            price: item.price != null && Number.isFinite(Number(item.price)) ? Number(item.price) : null,
            pct: item.pct != null && Number.isFinite(Number(item.pct)) ? Number(item.pct) : null,
          };
        }
      }
      if (stripRes?.temperature?.twoMarketAmtYi != null) {
        setTwoMarketAmtYi(Number(stripRes.temperature.twoMarketAmtYi));
      }
      if (Object.keys(nextMap).length > 0) {
        setQuoteMap((prev) => ({ ...prev, ...nextMap }));
      }
    },
    !isReplaying
  );

  useEffect(() => {
    if (isReplaying) return;
    void loadIndices();
    const intervalMs = sseConnected ? 60_000 : 30_000;
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        void loadIndices();
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [loadIndices, isReplaying, sseConnected]);

  // Poll observability pipeline (paused during historical replay; refreshes cleanly on exit)
  const loadPipeline = useCallback(async () => {
    if (isReplayingRef.current) return;
    if (pipelineInFlightRef.current) return;
    const reqGen = wsGenRef.current;
    const reqSeq = ++pipelineReqSeqRef.current;
    const reqWs = normWsRoot(getClientWorkspaceRoot());
    pipelineInFlightRef.current = true;
    setPipelineLoading(true);
    try {
      const snap = await v4Api.getObservabilityPipeline();
      if (
        !mountedRef.current ||
        isReplayingRef.current ||
        reqGen !== wsGenRef.current ||
        reqSeq !== pipelineReqSeqRef.current ||
        normWsRoot(getClientWorkspaceRoot()) !== reqWs
      ) {
        return;
      }
      if (snap?.ok) {
        setPipelineSnap(snap);
        setPipelineError(null);
      } else {
        setPipelineError((snap as any)?.error || '监控快照返回异常');
      }
    } catch (err: any) {
      if (
        !mountedRef.current ||
        isReplayingRef.current ||
        reqGen !== wsGenRef.current ||
        reqSeq !== pipelineReqSeqRef.current ||
        normWsRoot(getClientWorkspaceRoot()) !== reqWs
      ) {
        return;
      }
      setPipelineError(err?.message || '监控快照拉取失败');
    } finally {
      if (reqGen === wsGenRef.current && reqSeq === pipelineReqSeqRef.current) {
        pipelineInFlightRef.current = false;
        if (mountedRef.current) setPipelineLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onWorkspaceSwitched = () => {
      wsGenRef.current += 1;
      pipelineReqSeqRef.current += 1;
      marketReqSeqRef.current += 1;
      pipelineInFlightRef.current = false;
      marketInFlightRef.current = false;
      setPipelineSnap(null);
      setPipelineError(null);
      setPipelineLoading(false);
      setQuoteMap({});
      setTwoMarketAmtYi(null);
      if (!isReplayingRef.current) {
        void loadPipeline();
        void loadIndices();
      }
    };
    window.addEventListener('srw:workspace-switched', onWorkspaceSwitched);
    const onPipelineChanged = () => {
      if (!isReplayingRef.current) {
        void loadPipeline();
      }
    };
    window.addEventListener('srw-pipeline-changed', onPipelineChanged);
    return () => {
      mountedRef.current = false;
      wsGenRef.current += 1;
      pipelineReqSeqRef.current += 1;
      marketReqSeqRef.current += 1;
      window.removeEventListener('srw:workspace-switched', onWorkspaceSwitched);
      window.removeEventListener('srw-pipeline-changed', onPipelineChanged);
    };
  }, [loadPipeline, loadIndices]);

  const hasRunningBackgroundJob = jobs.some((j) => j.status === 'running' || j.status === 'queued');

  // Update pipeline counts directly from SSE pipeline_update; only poll when drawer open or SSE is down
  useSseEvent(
    'pipeline_update',
    (payload) => {
      if (isReplayingRef.current || !payload?.summary) return;
      if (typeof payload.summary.unreadAlertCount === 'number') {
        setSignalUnreadCount(Math.max(0, payload.summary.unreadAlertCount));
      }
      if (pipelineOpen) {
        void loadPipeline();
      }
    },
    !isReplaying
  );

  useSseEvent(
    'job_update',
    () => {
      if (isReplayingRef.current) return;
      if (pipelineOpen) {
        void loadPipeline();
      }
    },
    !isReplaying
  );

  useEffect(() => {
    if (isReplaying) {
      pipelineReqSeqRef.current += 1;
      pipelineInFlightRef.current = false;
      setPipelineSnap(null);
      setPipelineError(null);
      setPipelineLoading(false);
      return;
    }
    void loadPipeline();
    if (sseConnected && !pipelineOpen) return;
    const delayMs = pipelineOpen ? (sseConnected ? 12_000 : 5000) : hasRunningBackgroundJob ? 6000 : 25_000;
    const timer = window.setInterval(() => {
      if (isReplayingRef.current) return;
      if (sseConnectedRef.current && !pipelineOpen) return;
      if (typeof document === 'undefined' || !document.hidden) {
        void loadPipeline();
      }
    }, delayMs);
    return () => window.clearInterval(timer);
  }, [loadPipeline, pipelineOpen, hasRunningBackgroundJob, isReplaying, sseConnected]);

  // Listen to unread signal count & drawer open events from AlertStreamContext
  useEffect(() => {
    const onSignalUnread = (e: Event) => {
      const detail = (e as CustomEvent<{ unreadCount?: number }>).detail;
      if (typeof detail?.unreadCount === 'number') {
        setSignalUnreadCount(Math.max(0, detail.unreadCount));
      }
    };
    const onSignalDrawerState = (e: Event) => {
      const detail = (e as CustomEvent<{ open?: boolean }>).detail;
      if (typeof detail?.open === 'boolean') {
        setSignalDrawerOpen(detail.open);
      }
    };
    window.addEventListener('srw:signal-unread-updated', onSignalUnread);
    window.addEventListener('srw:signal-drawer-state', onSignalDrawerState);
    return () => {
      window.removeEventListener('srw:signal-unread-updated', onSignalUnread);
      window.removeEventListener('srw:signal-drawer-state', onSignalDrawerState);
    };
  }, []);

  // Outside click & Esc closes popovers
  useEffect(() => {
    if (!replayPopoverOpen && !configPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setReplayPopoverOpen(false);
        setConfigPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setReplayPopoverOpen(false);
        setConfigPopoverOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [replayPopoverOpen, configPopoverOpen]);

  const displayedIndices = useMemo(() => {
    return prefs.indices.map((secid) => {
      const live = quoteMap[secid];
      if (live) return live;
      const cat = INDEX_CATALOG.find((c) => c.secid === secid);
      return {
        secid,
        name: cat?.name || secid,
        shortName: cat?.shortName || secid.replace(/^\d+\./, ''),
        price: null,
        pct: null,
      };
    });
  }, [prefs.indices, quoteMap]);

  const runningJobsCount = isReplaying
    ? 0
    : pipelineSnap?.summary?.runningJobs ?? jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const failedJobsCount = isReplaying
    ? 0
    : pipelineSnap?.summary?.failedJobs ?? jobs.filter((j) => j.status === 'failed').length;
  const gapCount = isReplaying ? 0 : pipelineSnap?.summary?.pendingGapCount ?? 0;
  const sourceErrorCount = isReplaying ? 0 : countSnapshotSourceErrors(pipelineSnap);
  const degradedMode = isReplaying
    ? false
    : Boolean(
        pipelineSnap?.summary?.degradedMode ||
          pipelineSnap?.channels?.degradedMode ||
          sourceErrorCount > 0 ||
          Boolean(pipelineError)
      );

  const botName = botState?.config?.botName || 'SlimeBot';
  const botMsgCount = botState?.messages?.length || 0;
  const recentQuickDates = useMemo(() => availableDates.slice(-10).reverse(), [availableDates]);

  const handleToggleIndexPref = (secid: string) => {
    const exists = prefs.indices.includes(secid);
    if (exists) {
      if (prefs.indices.length <= 2) return;
      updatePrefs({ ...prefs, indices: prefs.indices.filter((x) => x !== secid) });
    } else {
      if (prefs.indices.length >= 5) return;
      updatePrefs({ ...prefs, indices: [...prefs.indices, secid] });
    }
  };

  return (
    <div ref={barRef} className="terminal-status-bar no-print" role="region" aria-label={t('全局终端状态栏', 'Global Terminal Status Bar')}>
      {/* Upward DataPipelineDrawer */}
      <DataPipelineDrawer
        open={pipelineOpen}
        snapshot={isReplaying ? null : pipelineSnap}
        snapshotError={isReplaying ? null : pipelineError}
        fallbackJobs={isReplaying ? EMPTY_JOBS : jobs}
        loading={isReplaying ? false : pipelineLoading}
        onRefresh={loadPipeline}
        onClose={() => setPipelineOpen(false)}
        onJumpToJob={onJumpToJob}
      />

      {/* Left: Global Index Micro-Strip */}
      <div className="tsb-left">
        {displayedIndices.map((idx, i) => (
          <button
            key={idx.secid}
            type="button"
            className={`tsb-index-chip ${i >= 2 ? 'status-bar-index-extra' : ''}`}
            onClick={() => {
              if (prefs.clickTarget === 'market_temp') {
                onOpenMarketTemp();
              } else {
                onOpenFullscreenStock(idx.secid, idx.name);
              }
            }}
            title={
              isReplaying
                ? t(
                    `${idx.name} · 历史回溯态（${asOfDate}）实时指数已暂停`,
                    `${idx.name} · Live tape paused in replay (${asOfDate})`
                  )
                : prefs.clickTarget === 'market_temp'
                ? t(`${idx.name} · 点击跳转市场温度`, `${idx.name} · Open Market Temperature`)
                : t(`${idx.name} · 点击打开全屏K线`, `${idx.name} · Open Fullscreen Chart`)
            }
          >
            <span className="tsb-index-name">{idx.shortName}</span>
            <span
              className="mono tsb-index-price"
              style={{ color: isReplaying ? 'var(--text-muted)' : pctColor(idx.pct) }}
            >
              {isReplaying ? '—' : idx.price != null ? idx.price.toFixed(2) : '—'}
            </span>
            <span
              className="mono tsb-index-pct"
              style={{ color: isReplaying ? 'var(--text-muted)' : pctColor(idx.pct) }}
            >
              {isReplaying ? '—' : idx.pct != null ? formatPct(idx.pct) : '—'}
            </span>
          </button>
        ))}

        <span
          className="tsb-turnover mono"
          title={
            isReplaying
              ? t(
                  `历史回溯态（${asOfDate}）两市实时成交额已暂停`,
                  `Two-market live turnover paused in replay (${asOfDate})`
                )
              : t('A股两市成交额', 'A-Share Two-Market Turnover')
          }
        >
          <span className="tsb-muted">{t('两市', 'Vol')}</span>{' '}
          <strong style={isReplaying ? { color: 'var(--text-muted)' } : undefined}>
            {isReplaying ? '—' : twoMarketAmtYi != null ? formatYi(twoMarketAmtYi) : '—'}
          </strong>
        </span>
      </div>

      {/* Center: Global Historical Replay Control */}
      <div className="tsb-center">
        <button
          type="button"
          className="tsb-step-btn"
          disabled={calendarLocked}
          onClick={() => {
            if (!requireClientFeature('global_time_replay')) return;
            stepTradingDay(-1);
          }}
          title={
            calendarLocked
              ? t('日历暂不可用，已锁定当前截面', 'Calendar unavailable; replay date locked')
              : t('回溯至前一交易日', 'Step back 1 trading day')
          }
        >
          <ChevronLeft size={12} />
        </button>

        <button
          type="button"
          className={`tsb-capsule tsb-replay-btn ${isReplaying ? 'is-replaying' : ''}`}
          onClick={() => {
            if (!isReplaying && !requireClientFeature('global_time_replay')) return;
            setConfigPopoverOpen(false);
            setReplayPopoverOpen((v) => !v);
          }}
          title={t('全局截面时间回溯（点击选择交易日）', 'Global As-Of Date Replay')}
        >
          <Clock size={12} />
          <span className="mono">
            {isReplaying && asOfDate ? (
              asOfDate
            ) : (
              <>
                <span className="tsb-capsule-label-mobile-hide">{t('回溯 · ', 'Replay · ')}</span>
                {t('最新', 'Live')}
              </>
            )}
          </span>
        </button>

        <button
          type="button"
          className="tsb-step-btn"
          onClick={() => {
            if (!requireClientFeature('global_time_replay')) return;
            stepTradingDay(1);
          }}
          disabled={!isReplaying || calendarLocked}
          title={
            calendarLocked
              ? t('日历暂不可用，已锁定当前截面', 'Calendar unavailable; replay date locked')
              : t('前进至下一交易日', 'Step forward 1 trading day')
          }
        >
          <ChevronRight size={12} />
        </button>

        {replayPopoverOpen && (
          <div className="tsb-popover tsb-replay-popover" role="dialog" aria-label={t('选择回溯交易日', 'Select Replay Date')}>
            <div className="tsb-popover-header">
              <strong>{t('◷ 全局截面时间回溯', 'Global Time Replay')}</strong>
              {isReplaying && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '1px 6px', fontSize: 11 }}
                  onClick={() => {
                    exitReplay();
                    setReplayPopoverOpen(false);
                  }}
                >
                  <RotateCcw size={11} /> {t('返回最新', 'Return Live')}
                </button>
              )}
            </div>

            <div className="tsb-replay-input-row">
              <input
                type="date"
                className="input mono"
                style={{ height: 28, fontSize: 12, padding: '0 8px' }}
                value={asOfDate || ''}
                max={getLocalTodayIso()}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val && !requireClientFeature('global_time_replay')) return;
                  setReplayDate(val || null);
                }}
              />
            </div>

            {recentQuickDates.length > 0 && (
              <>
                <div className="tsb-popover-sublabel">
                  {t('近 10 个交易日快捷切入', 'Last 10 Trading Days')}
                </div>
                <div className="tsb-date-grid">
                  {recentQuickDates.map((d) => {
                    const hasPacket = archivedPacketDates.includes(d);
                    const active = asOfDate === d;
                    return (
                      <button
                        key={d}
                        type="button"
                        className={`tsb-date-chip mono ${active ? 'active' : ''}`}
                        onClick={() => {
                          if (!requireClientFeature('global_time_replay')) return;
                          setReplayDate(d);
                          setReplayPopoverOpen(false);
                        }}
                        title={hasPacket ? t(`${d}（含归档盘后包）`, `${d} (Archived packet available)`) : d}
                      >
                        <span>{d.slice(5)}</span>
                        {hasPacket && <span className="tsb-packet-dot" />}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Right: Data Pipeline + Signal Stream + SlimeBot AI + Config */}
      <div className="tsb-right">
        <button
          type="button"
          className={`tsb-capsule ${pipelineOpen ? 'active' : ''} ${
            !isReplaying && (degradedMode || failedJobsCount > 0) ? 'is-warn' : ''
          }`}
          onClick={() => {
            setReplayPopoverOpen(false);
            setConfigPopoverOpen(false);
            setPipelineOpen((v) => !v);
          }}
          title={
            isReplaying
              ? t('历史回溯·后台静默（已暂停实时任务与缺口统计）', 'Historical replay · live pipeline muted')
              : t('打开行情与数据任务中心', 'Open Data & Pipeline Drawer')
          }
        >
          {runningJobsCount > 0 ? (
            <Loader2 size={12} className="spin" style={{ color: 'var(--navy)' }} />
          ) : (
            <Database size={12} />
          )}
          <span className="tsb-capsule-label-mobile-hide">{t('行情与数据', 'Data')}</span>
          {isReplaying ? (
            <span className="tsb-count-muted mono" title={t('历史回溯·后台静默', 'Replay · Muted')}>
              {t('历史回溯·后台静默', 'Muted')}
            </span>
          ) : runningJobsCount > 0 ? (
            <span className="tsb-dot-pill is-running mono">{t(`运行 ${runningJobsCount}`, `Run ${runningJobsCount}`)}</span>
          ) : degradedMode || sourceErrorCount > 0 || failedJobsCount > 0 ? (
            <span className="tsb-dot-pill is-err mono">
              {sourceErrorCount > 0
                ? t(`异常 ${sourceErrorCount}`, `Err ${sourceErrorCount}`)
                : pipelineError && !pipelineSnap
                ? t('离线', 'Off')
                : degradedMode
                ? t('降级', 'Degr')
                : `${failedJobsCount}`}
            </span>
          ) : gapCount > 0 ? (
            <span className="tsb-dot-pill is-warn mono">{t(`缺口 ${gapCount}`, `Gap ${gapCount}`)}</span>
          ) : !pipelineSnap ? (
            <span className="tsb-status-dot" style={{ background: 'var(--text-muted)' }} title={t('等待管道状态', 'Awaiting pipeline')} />
          ) : (
            <span className="tsb-status-dot is-ok" />
          )}
        </button>

        <button
          type="button"
          className={`tsb-capsule ${signalDrawerOpen ? 'active' : ''}`}
          onClick={() => {
            window.dispatchEvent(new CustomEvent('srw:toggle-signal-drawer'));
          }}
          title={t('展开/收起实时预警信号流抽屉', 'Toggle Signal Stream Drawer')}
        >
          <Bell size={12} />
          <span className="tsb-capsule-label-mobile-hide">{t('信号流', 'Signals')}</span>
          {signalUnreadCount > 0 && (
            <span className="tsb-dot-pill is-err mono">{signalUnreadCount > 99 ? '99+' : signalUnreadCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`tsb-capsule tsb-bot-capsule ${dockDrawerOpen ? 'active' : ''}`}
          onClick={() => setDockDrawerOpen((v) => !v)}
          title={t('向上展开 SlimeBot AI 对话抽屉', 'Toggle SlimeBot AI Drawer')}
        >
          {sending ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} color="var(--navy)" />}
          <span className="tsb-capsule-label-mobile-hide">{sending ? t('思考中', 'Thinking') : botName}</span>
          {botMsgCount > 0 && <span className="tsb-count-muted mono">{botMsgCount}</span>}
        </button>

        <button
          type="button"
          className={`tsb-icon-btn ${configPopoverOpen ? 'active' : ''}`}
          onClick={() => {
            setReplayPopoverOpen(false);
            setConfigPopoverOpen((v) => !v);
          }}
          title={t('配置底栏指数与 AI 栏固定状态', 'Configure Status Bar')}
          aria-label={t('配置底栏', 'Configure Status Bar')}
        >
          <Settings size={13} />
        </button>

        {configPopoverOpen && (
          <div className="tsb-popover tsb-config-popover" role="dialog" aria-label={t('底栏配置', 'Status Bar Settings')}>
            <div className="tsb-popover-header">
              <strong>{t('状态栏配置', 'Status Bar Settings')}</strong>
              <span className="tsb-muted mono" style={{ fontSize: 10.5 }}>
                {prefs.indices.length}/5
              </span>
            </div>

            <div className="tsb-popover-sublabel">{t('自选展示指数（2–5 只）', 'Displayed Indices (2–5)')}</div>
            <div className="tsb-config-index-list">
              {INDEX_CATALOG.map((item) => {
                const checked = prefs.indices.includes(item.secid);
                return (
                  <label key={item.secid} className="tsb-config-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handleToggleIndexPref(item.secid)}
                    />
                    <span>{item.name}</span>
                  </label>
                );
              })}
            </div>

            <div className="tsb-popover-sublabel" style={{ marginTop: 6 }}>
              {t('点击指数跳转目标', 'Index Click Action')}
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                type="button"
                className={`btn btn-sm ${prefs.clickTarget === 'fullscreen' ? 'btn-primary' : ''}`}
                style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
                onClick={() => updatePrefs({ ...prefs, clickTarget: 'fullscreen' })}
              >
                {t('全屏K线', 'Fullscreen')}
              </button>
              <button
                type="button"
                className={`btn btn-sm ${prefs.clickTarget === 'market_temp' ? 'btn-primary' : ''}`}
                style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
                onClick={() => updatePrefs({ ...prefs, clickTarget: 'market_temp' })}
              >
                <Activity size={11} /> {t('市场温度', 'Temp')}
              </button>
            </div>

            <div className="tsb-config-pin-row">
              <span>{t('固定底部 AI 输入条', 'Pin AI Input Bar')}</span>
              <button
                type="button"
                className={`btn btn-sm ${pinnedBottomBar ? 'btn-primary' : ''}`}
                style={{ fontSize: 11, padding: '2px 8px' }}
                onClick={onTogglePinBottomBar}
              >
                {pinnedBottomBar ? <PinOff size={11} /> : <Pin size={11} />}
                <span>{pinnedBottomBar ? t('已固定', 'Pinned') : t('已折叠', 'Collapsed')}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
