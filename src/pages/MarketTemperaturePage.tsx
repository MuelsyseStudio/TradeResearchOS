import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, Gauge, HelpCircle, RefreshCw, Thermometer } from 'lucide-react';
import { api } from '../api';
import { BottomDiagnosticsPanel } from '../components/BottomDiagnosticsPanel';
import { IndexSummaryPanel } from '../components/IndexSummaryPanel';
import { poolReading, useIntradayTemperature } from '../components/IntradayTemperature';
import { QuoteClock } from '../components/QuoteFreshness';
import { ShadowObservationPanel } from '../components/ShadowObservationPanel';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import type {
  IndexAnalysisDayPoint,
  MarketTempIndexAnalysisResponse,
  MarketTempIndexCard,
  MarketTempConfirmedCard,
  MarketTempSectorHeatItem,
  MarketTempMarket,
  MarketTempOverviewResponse,
  MarketTempRegimeOverride,
  MarketTempSubView,
} from '../types';
import { formatQuoteTime } from '../utils/quoteFreshness';
import { IndexPositionSubView } from './market-temp/IndexPositionSubView';
import { MARKET_TEMP_STYLES } from './market-temp/marketTempStyles';
import {
  createHoverDateBus,
  DRAWDOWN_TIERS,
  formatUserFriendlyError,
  getIndexDisplayName,
  getShanghaiCalendarDate,
  INTRADAY_CN_POOL_IDS,
  triggerHtmlDownload,
  type AnalysisTf,
  type HoverDateBus,
  type SubView,
  type TempDaysWindow,
} from './market-temp/tempHelpers';
import { TemperatureSubView } from './market-temp/TemperatureSubView';

export interface MarketTemperaturePageProps {
  isActive: boolean;
  initialSubView?: MarketTempSubView;
  onNavigateBacktestData?: (poolId?: string) => void;
  onOpenTechnical?: (secidOrQuery: string) => void;
  onMergeMacroToLedger?: (markdownText: string) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

interface MarketQuery<T> {
  key: string;
  result: T | null;
  loading: boolean;
  error: string | null;
}

const overviewKeyFor = (market: MarketTempMarket, indexId: string, days: TempDaysWindow) => [market, indexId, days].join('/');
const analysisKeyFor = (market: MarketTempMarket, indexId: string, tf: AnalysisTf, dd: number, vol: number, regime: MarketTempRegimeOverride) =>
  [market, indexId, tf, dd, vol, regime].join('/');

export const MarketTemperaturePage: React.FC<MarketTemperaturePageProps> = ({
  isActive,
  initialSubView,
  onNavigateBacktestData,
  onOpenTechnical,
  onMergeMacroToLedger,
  onToast,
}) => {
  const { t, lang } = useI18n();
  const { asOfDate: replayAsOfDate, isReplaying } = useReplay();

  const [subView, setSubView] = useState<SubView>(initialSubView || 'temperature');
  const [showMethodologyHelp, setShowMethodologyHelp] = useState(false);

  // SubView 1 state
  const [market, setMarket] = useState<MarketTempMarket>('CN');
  const [selectedIndexId, setSelectedIndexId] = useState<string>('');
  const [days, setDays] = useState<TempDaysWindow>(120);

  const [overviewRequest, setOverviewRequest] = useState<MarketQuery<MarketTempOverviewResponse> | null>(null);
  const overviewKey = overviewKeyFor(market, selectedIndexId, days);
  const currentOverview = overviewRequest?.key === overviewKey ? overviewRequest : null;
  const overview = currentOverview?.result ?? null;
  const overviewLoading = currentOverview?.loading ?? true;
  const overviewError = currentOverview?.error ?? null;
  const [confirmedCards, setConfirmedCards] = useState<MarketTempConfirmedCard[]>([]);
  const [sectors, setSectors] = useState<MarketTempSectorHeatItem[] | null>(null);
  const [sectorError, setSectorError] = useState(false);
  const [auxRevision, setAuxRevision] = useState(0);
  const liveEnabled = isActive && !isReplaying && market === 'CN' && subView === 'temperature';
  const live = useIntradayTemperature(liveEnabled);

  // SubView 2 state
  const [analysisMarket, setAnalysisMarket] = useState<MarketTempMarket>('CN');
  const [analysisIndexId, setAnalysisIndexId] = useState<string>('hs300');
  const [tf, setTf] = useState<AnalysisTf>('day');
  const [targetVolPct, setTargetVolPct] = useState<number>(10);
  const [targetVolDraft, setTargetVolDraft] = useState('10');
  const applyTargetVol = (value: number) => {
    setTargetVolPct(value);
    setTargetVolDraft(String(value));
  };
  const [regimeOverride, setRegimeOverride] = useState<MarketTempRegimeOverride>('auto');
  const [drawdownGuardOn, setDrawdownGuardOn] = useState<boolean>(false);
  const [drawdownTierId, setDrawdownTierId] = useState<string>('dd_5_10');
  const [lockedDate, setLockedDate] = useState<string | null>(null);
  const hoverBusRef = useRef<HoverDateBus | null>(null);
  if (!hoverBusRef.current) hoverBusRef.current = createHoverDateBus();
  const hoverBus = hoverBusRef.current;
  const clearHoveredDate = useCallback(() => hoverBus.set(null), [hoverBus]);
  const handleSetLockedDate = useCallback(
    (next: string | null) => {
      setLockedDate(next);
      hoverBus.set(next);
    },
    [hoverBus]
  );
  const handleToggleLockDate = useCallback(
    (d: string) => {
      if (lockedDate) {
        // 已固定状态下再次点击图表任意位置 → 解锁，并立即跟随当前光标日期
        setLockedDate(null);
        hoverBus.set(d);
      } else {
        // 未固定状态下点击 → 固定在当前光标日期
        setLockedDate(d);
        hoverBus.set(d);
      }
    },
    [lockedDate, hoverBus]
  );

  const [analysisRequest, setAnalysisRequest] = useState<MarketQuery<MarketTempIndexAnalysisResponse> | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const overviewSeqRef = useRef(0);
  const analysisSeqRef = useRef(0);

  const activeDrawdownTier = useMemo(
    () => DRAWDOWN_TIERS.find((tier) => tier.id === drawdownTierId) || DRAWDOWN_TIERS[1],
    [drawdownTierId]
  );
  const effectiveDrawdownPct = drawdownGuardOn ? activeDrawdownTier.pct : 0;
  const analysisKey = analysisKeyFor(analysisMarket, analysisIndexId, tf, effectiveDrawdownPct, targetVolPct, regimeOverride);
  const currentAnalysis = analysisRequest?.key === analysisKey ? analysisRequest : null;
  const analysis = currentAnalysis?.result ?? null;
  const analysisLoading = currentAnalysis?.loading ?? true;
  const analysisError = currentAnalysis?.error ?? null;

  useEffect(() => {
    if (initialSubView) setSubView(initialSubView);
  }, [initialSubView]);

  const loadOverview = useCallback(
    async (targetMarket: MarketTempMarket, targetIndexId: string, targetDays: TempDaysWindow) => {
      const seq = ++overviewSeqRef.current;
      const key = overviewKeyFor(targetMarket, targetIndexId, targetDays);
      setOverviewRequest(prev => ({ key, result: prev?.key === key ? prev.result : null, loading: true, error: null }));
      try {
        const res = await api.getMarketTempOverview(targetMarket, targetIndexId, targetDays, true);
        if (seq !== overviewSeqRef.current) return;
        if (res.market !== targetMarket || (targetIndexId && res.selectedIndexId !== targetIndexId)) {
          throw new Error(t('行情响应与当前选项不一致，请重试', 'Data did not match the selected market or index. Please retry.'));
        }
        setOverviewRequest({ key, result: res, loading: false, error: null });
      } catch (err: any) {
        if (seq !== overviewSeqRef.current) return;
        const msg = formatUserFriendlyError(
          err,
          t('获取市场温度数据失败，请稍后重试', 'Failed to fetch market temperature data. Please retry.'),
          t
        );
        setOverviewRequest(prev => ({ key, result: prev?.key === key ? prev.result : null, loading: false, error: msg }));
        onToast(msg, 'error');
      }
    },
    [onToast, t]
  );

  const loadAnalysis = useCallback(
    async (
      targetMarket: MarketTempMarket,
      targetIndexId: string,
      targetTf: AnalysisTf,
      targetDrawdownPct: number,
      targetVol: number,
      targetRegime: MarketTempRegimeOverride
    ) => {
      const seq = ++analysisSeqRef.current;
      const key = analysisKeyFor(targetMarket, targetIndexId, targetTf, targetDrawdownPct, targetVol, targetRegime);
      setAnalysisRequest(prev => ({ key, result: prev?.key === key ? prev.result : null, loading: true, error: null }));
      try {
        const res = await api.getMarketTempIndexAnalysis(
          targetMarket,
          targetIndexId,
          targetTf,
          targetDrawdownPct,
          targetVol,
          targetRegime
        );
        if (seq !== analysisSeqRef.current) return;
        if (res.market !== targetMarket || res.index.id !== targetIndexId || res.tf !== targetTf) {
          throw new Error(t('仓位响应与当前选项不一致，请重试', 'Position data did not match the current selection. Please retry.'));
        }
        setAnalysisRequest({ key, result: res, loading: false, error: null });
        setLockedDate((prev) => (prev && res.series?.some((p) => p.date === prev) ? prev : null));
      } catch (err: any) {
        if (seq !== analysisSeqRef.current) return;
        const msg = formatUserFriendlyError(
          err,
          t('获取大盘通道与仓位测算失败，请稍后重试', 'Failed to fetch index channel & position analysis. Please retry.'),
          t
        );
        setAnalysisRequest(prev => ({ key, result: prev?.key === key ? prev.result : null, loading: false, error: msg }));
        onToast(msg, 'error');
      }
    },
    [onToast, t]
  );

  useEffect(() => {
    if (!isActive || isReplaying || subView !== 'temperature') return;
    loadOverview(market, selectedIndexId, days);
  }, [isActive, isReplaying, subView, market, selectedIndexId, days, loadOverview]);

  useEffect(() => {
    if (!isActive || isReplaying || subView !== 'index_position') return;
    loadAnalysis(analysisMarket, analysisIndexId, tf, effectiveDrawdownPct, targetVolPct, regimeOverride);
  }, [isActive, isReplaying, subView, analysisMarket, analysisIndexId, tf, effectiveDrawdownPct, targetVolPct, regimeOverride, loadAnalysis]);

  useEffect(() => {
    if (!liveEnabled) return;
    const controller = new AbortController();
    setSectorError(false);
    setSectors(null);
    void api.getMarketTempConfirmedCards(controller.signal).then(res => {
      if (!controller.signal.aborted) setConfirmedCards(res.cards);
    }).catch(() => {});
    void api.getMarketTempSectorHeat(controller.signal).then(res => {
      if (!controller.signal.aborted) setSectors(res.rows);
    }).catch(() => { if (!controller.signal.aborted) setSectorError(true); });
    return () => controller.abort();
  }, [liveEnabled, auxRevision]);

  const latestQueryRef = useRef({
    subView,
    market,
    selectedIndexId,
    days,
    analysisMarket,
    analysisIndexId,
    tf,
    effectiveDrawdownPct,
    targetVolPct,
    regimeOverride,
  });
  latestQueryRef.current = {
    subView,
    market,
    selectedIndexId,
    days,
    analysisMarket,
    analysisIndexId,
    tf,
    effectiveDrawdownPct,
    targetVolPct,
    regimeOverride,
  };

  const handleMarketSwitch = (nextMarket: MarketTempMarket) => {
    if (nextMarket === market) return;
    setMarket(nextMarket);
    setSelectedIndexId('');
  };

  const handleJumpToPosition = (targetMarket?: MarketTempMarket, targetIndexId?: string) => {
    const m = targetMarket || market;
    const idxId = targetIndexId || (m === market ? selectedIndexId || overview?.selectedIndexId : '') ||
      (m === 'CN' ? 'cn_all' : m === 'US' ? 'spx' : 'hsi');
    setAnalysisMarket(m);
    setAnalysisIndexId(idxId);
    setLockedDate(null);
    clearHoveredDate();
    setSubView('index_position');
  };

  const handleManualRefresh = async () => {
    if (refreshing) return;
    if (isReplaying) {
      const replayLabel = replayAsOfDate || t('回溯中', 'active');
      onToast(
        t(
          `历史回溯态（${replayLabel}）下已静默实时数据刷新，可在「多指数横向总结」切换截面查看`,
          `Live refresh is muted during historical replay (${replayLabel}). Use "Cross-Index Summary" to inspect snapshots.`
        ),
        'warning'
      );
      return;
    }
    setRefreshing(true);
    if (liveEnabled) live.refresh();
    try {
      const startParams = latestQueryRef.current;
      const targetMkt = startParams.subView === 'temperature' ? startParams.market : startParams.analysisMarket;
      const res = await api.refreshMarketTemp(targetMkt);
      if (targetMkt === 'CN') setAuxRevision(v => v + 1);
      const cur = latestQueryRef.current;
      if (cur.subView === 'temperature') {
        await loadOverview(cur.market, cur.selectedIndexId, cur.days);
      } else {
        await loadAnalysis(
          cur.analysisMarket,
          cur.analysisIndexId,
          cur.tf,
          cur.effectiveDrawdownPct,
          cur.targetVolPct,
          cur.regimeOverride
        );
      }
      onToast(
        res?.asOfDate
          ? t(`已刷新市场温度与大盘数据（截至 ${res.asOfDate}）`, `Refreshed market temperature & index data (as of ${res.asOfDate})`)
          : t('已刷新市场温度与大盘数据', 'Refreshed market temperature & index data'),
        'success'
      );
    } catch (err: any) {
      onToast(
        formatUserFriendlyError(err, t('刷新行情数据失败，请稍后重试', 'Failed to refresh market data. Please retry.'), t),
        'error'
      );
    } finally {
      setRefreshing(false);
    }
  };

  // Derived SubView 1 data
  const activeCard: MarketTempIndexCard | null = overview?.selectedIndex ?? null;
  const liveDay = live.snapshot?.day || getShanghaiCalendarDate();
  const selectedLiveId = selectedIndexId || 'cn_all';
  const intradayPhase = live.snapshot?.phase;
  const showsIntraday = (id: string, card?: MarketTempIndexCard | null) =>
    liveEnabled &&
    INTRADAY_CN_POOL_IDS.has(id) &&
    !(card?.id === id && card.closeConfirmed &&
      (card.date === liveDay || !intradayPhase || intradayPhase === 'preopen' || intradayPhase === 'closed'));
  const currentReading = showsIntraday(selectedLiveId, activeCard)
    ? poolReading(live.snapshot, selectedLiveId, live.error)
    : null;
  const selectedName = getIndexDisplayName(selectedLiveId, undefined, lang) || selectedLiveId;
  const latestDaily =
    activeCard?.id === selectedLiveId
      ? overview?.series?.filter((p) => p.date < liveDay && p.bScore != null && p.fScore != null).at(-1)
      : null;

  useEffect(() => {
    if (!liveEnabled || live.snapshot?.phase !== 'after_close') return;
    if (activeCard?.closeConfirmed && activeCard.date === liveDay) return;
    const update = () => {
      if (!document.hidden) void loadOverview(market, selectedIndexId, days);
    };
    update();
    const timer = window.setInterval(update, 120_000);
    return () => window.clearInterval(timer);
  }, [liveEnabled, live.snapshot?.phase, activeCard?.closeConfirmed, activeCard?.date, liveDay, loadOverview, market, selectedIndexId, days]);

  // Derived SubView 2 anchor points (keep every daily position view on the same confirmed close)
  const allAnalysisBars = useMemo(() => {
    const bars = analysis?.series || [];
    if (analysis?.market !== 'CN' || analysis.tf !== 'day' || analysis.confirmedPositionDate === undefined) return bars;
    const confirmed = analysis.confirmedPositionDate;
    return confirmed ? bars.filter((point) => point.date <= confirmed) : [];
  }, [analysis]);
  const latestPoint: IndexAnalysisDayPoint | null = useMemo(
    () => (allAnalysisBars.length ? allAnalysisBars[allAnalysisBars.length - 1] : null),
    [allAnalysisBars]
  );
  const lockedPoint: IndexAnalysisDayPoint | null = useMemo(
    () => (lockedDate ? allAnalysisBars.find((b) => b.date === lockedDate) || null : null),
    [allAnalysisBars, lockedDate]
  );
  const displayPoint: IndexAnalysisDayPoint | null = lockedPoint || latestPoint;

  const stepLockedDate = (delta: -1 | 1) => {
    if (!allAnalysisBars.length) return;
    const curDate = lockedDate || latestPoint?.date;
    const curIdx = allAnalysisBars.findIndex((b) => b.date === curDate);
    if (curIdx < 0) return;
    const nextIdx = Math.max(0, Math.min(allAnalysisBars.length - 1, curIdx + delta));
    const nextDate = allAnalysisBars[nextIdx].date;
    handleSetLockedDate(nextDate === latestPoint?.date ? null : nextDate);
  };

  const chartTriggerKey = `${isActive}-${subView}-${market}-${days}-${analysisMarket}-${analysisIndexId}-${tf}-${targetVolPct}-${regimeOverride}`;

  const handleExportBottomDiagnosticsBrief = useCallback(
    async (diagData: any) => {
      try {
        const res = await api.exportBriefHtml({
          kind: 'bottom_diagnostics',
          payload: diagData || {},
          saveToDisk: true,
          theme: 'light',
        });
        if (!res?.ok || !res.html) {
          onToast(
            res?.error || t('导出低温底部诊断离线 HTML 简报失败', 'Failed to export bottom diagnostics offline HTML brief'),
            'error'
          );
          return;
        }
        const fname =
          res.fileName ||
          `${diagData?.asOfDate || 'today'}_${t('低温底部诊断简报', 'bottom_diagnostics_brief')}.html`;
        triggerHtmlDownload(res.html, fname);
        const savedLoc = res.fullPath || res.savedPath || res.filePath;
        onToast(
          savedLoc
            ? t(`已导出低温底部诊断离线简报并落盘：${savedLoc}`, `Exported bottom diagnostics brief and saved to: ${savedLoc}`)
            : t(`已导出低温底部诊断离线简报：${fname}`, `Exported bottom diagnostics brief: ${fname}`),
          'success'
        );
      } catch (err: any) {
        onToast(
          err?.message || t('导出低温底部诊断离线 HTML 简报失败', 'Failed to export bottom diagnostics offline HTML brief'),
          'error'
        );
      }
    },
    [onToast, t]
  );

  return (
    <QuoteClock active={isActive}>
      <div className="scroll-page mt-root">
        <style>{MARKET_TEMP_STYLES}</style>

        <div className="mt-canvas">
          {/* Top Flat Command Header + Triple SubView Switcher */}
          <header className="cockpit-header mt-section" style={{ paddingBottom: 0 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div className="cockpit-header-main">
                  <div className="cockpit-title-row">
                    <h1 className="cockpit-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <Thermometer size={19} color="var(--amber)" />
                      {t('市场温度与大盘', 'Market Temperature & Benchmarks')}
                    </h1>
                    <span className="cockpit-meta-item" style={{ cursor: 'default', color: 'var(--text-muted)' }}>
                      {t(
                        '正交三因子温度 · 波动率预算与 5% 缓冲带 · 5 档多色仓位匹配',
                        'Orthogonal 3-Factor Temp · Volatility Budget & 5% Deadband · 5-Tier Position Sync'
                      )}
                    </span>
                  </div>
                  <div className="cockpit-meta-strip">
                    <span className="mono">
                      {subView === 'index_summary' ? t('截面：', 'Snapshot: ') : t('行情日期：', 'Market Date: ')}
                      {subView === 'temperature'
                        ? activeCard?.sparkline.at(-1)?.date || '--'
                        : subView === 'index_position'
                        ? displayPoint?.date || '--'
                        : replayAsOfDate || t('跨市场最新', 'Cross-Market Latest')}
                    </span>
                    {subView !== 'index_summary' && (
                      <>
                        <span className="cockpit-meta-sep" />
                        <span className="mono">
                          {t('序列采集更新', 'Series Synced')}{' '}
                          {formatQuoteTime(subView === 'index_position' ? analysis?.barFetchedAt : activeCard?.barFetchedAt) ||
                            t('时间未提供', 'Time N/A')}
                          {t('（北京时间）', ' (CST)')}
                        </span>
                      </>
                    )}
                    <span className="cockpit-meta-sep" />
                    <span>
                      {t(
                        '客观研究与纪律辅助参考 · 不构成任何投资建议或买卖承诺',
                        'Objective research & discipline reference only · not investment advice'
                      )}
                    </span>
                  </div>
                </div>

                <div className="cockpit-action-group no-print">
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={showMethodologyHelp ? { color: 'var(--navy)', background: 'var(--navy-soft)' } : undefined}
                    onClick={() => setShowMethodologyHelp((v) => !v)}
                  >
                    <HelpCircle size={13} /> {t('口径说明', 'Methodology')}
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    onClick={handleManualRefresh}
                    disabled={refreshing || overviewLoading || analysisLoading || isReplaying}
                  >
                    <RefreshCw size={13} className={refreshing ? 'spin' : ''} /> {t('刷新数据', 'Refresh')}
                  </button>
                </div>
              </div>

              {/* Triple SubView Hairline Tabs */}
              <div className="no-print" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div className="seg-tabs" style={{ borderBottom: 'none' }}>
                  <button
                    type="button"
                    className={`seg-tab ${subView === 'temperature' ? 'active' : ''}`}
                    onClick={() => setSubView('temperature')}
                  >
                    <Thermometer size={14} /> {t('市场温度', 'Market Temperature')}
                  </button>
                  <button
                    type="button"
                    className={`seg-tab ${subView === 'index_position' ? 'active' : ''}`}
                    onClick={() => {
                      if (subView === 'temperature') handleJumpToPosition();
                      else setSubView('index_position');
                    }}
                  >
                    <Gauge size={14} /> {t('大盘与仓位', 'Index & Position')}
                  </button>
                  <button
                    type="button"
                    className={`seg-tab ${subView === 'index_summary' ? 'active' : ''}`}
                    onClick={() => setSubView('index_summary')}
                  >
                    <BarChart3 size={14} /> {t('多指数横向总结', 'Cross-Index Summary')}
                  </button>
                </div>
              </div>
            </div>
          </header>

          {/* Optional Collapsible Methodology Help Strip */}
          {showMethodologyHelp && (
            <div
              className="cockpit-sheet mt-section"
              style={{
                padding: '11px 15px',
                background: 'color-mix(in srgb, var(--navy) 4%, var(--bg-elev))',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                gap: 12,
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--text-secondary)',
              }}
            >
              <div>
                <strong style={{ color: 'var(--text)', display: 'block', marginBottom: 3 }}>
                  {t('1. 正交三因子温度 T = 0.45P + 0.35B + 0.20F', '1. Orthogonal 3-Factor Temp T = 0.45P + 0.35B + 0.20F')}
                </strong>
                {t(
                  '价格强度 P、个股广度 B 与成交参与 F 按三组正交合成，避免同类指标重复投票，并直接拆解三项相对 50 分的逐日贡献；图表全程纯因果，仅标 EMA5 升温/降温确认与当日高低温区。',
                  'Price strength P, constituent breadth B, and turnover participation F are combined orthogonally to avoid double-counting, with daily contributions vs 50 broken out directly. Charts are strictly causal, marking EMA5 warming/cooling confirmations and daily temperature zones only.'
                )}
              </div>
              <div>
                <strong style={{ color: 'var(--text)', display: 'block', marginBottom: 3 }}>
                  {t('2. 三类口径透明标注与 A 股接力解耦', '2. Transparent Basis Tagging & CN Relay Decoupling')}
                </strong>
                {t(
                  '清晰区分「历史成分广度档案」「现行成分名册」与「价格代理 · B/F 待补」，绝不静默混拼其他指数；口径切换日自动中断单日温差。A 股短线情绪 S 与接力开关解耦，港美股诚实标注不适用。',
                  'Explicitly distinguishes Historical Constituent Breadth, Current Roster Breadth, and Price Proxy (B/F Pending) without silent cross-index mixing; 1D delta pauses on basis shift days. CN short-term sentiment S is decoupled from the relay gate, while US/HK mark relay as N/A.'
                )}
              </div>
              <div>
                <strong style={{ color: 'var(--text)', display: 'block', marginBottom: 3 }}>
                  {t('3. 仓位模型 v2 与 5 档多色同步', '3. Position Model v2 & 5-Tier Color Sync')}
                </strong>
                {t(
                  '引入体制份额、波动率预算 σ*/σ、市场压力折扣 q 与 5% 调仓缓冲带，主图底部热力色带、副图分段彩柱与右侧圆环按 5 档色阶严格联动，并支持已有持仓与可新增额度实时试算。',
                  'Combines regime share, volatility budget σ*/σ, market stress discount q, and a 5% rebalance deadband. The K-line position ribbon, sub-chart bars, and side donut ring stay strictly synchronized across 5 tiers alongside a live holdings-vs-quota calculator.'
                )}
              </div>
            </div>
          )}

          {/* Active SubView Body */}
          {subView === 'index_summary' ? (
            <IndexSummaryPanel
              isActive={isActive && subView === 'index_summary'}
              asOfDate={isReplaying ? replayAsOfDate : null}
              isReplaying={isReplaying}
              onMergeToLedger={onMergeMacroToLedger}
              onOpenPositionDetail={(targetMkt, targetIdxId) => {
                setAnalysisMarket(targetMkt);
                setAnalysisIndexId(targetIdxId);
                setSubView('index_position');
              }}
              onToast={onToast}
            />
          ) : isReplaying ? (
            <div style={{ padding: '16px 4px' }}>
              <ReplayMuteNotice
                moduleName={
                  subView === 'temperature'
                    ? t('市场温度看板（实时广度与情绪）', 'Market Temperature Dashboard (Live Breadth & Sentiment)')
                    : t('大盘通道与仓位回算', 'Index Channel & Position Back-Calc')
                }
              />
              {isActive && subView === 'temperature' && market === 'CN' && replayAsOfDate && (
                <>
                  <ShadowObservationPanel replayDay={replayAsOfDate} />
                  <BottomDiagnosticsPanel
                    asOfDate={replayAsOfDate}
                    market={market}
                    temperatureT={null}
                    onExportBrief={handleExportBottomDiagnosticsBrief}
                    onToast={onToast}
                  />
                </>
              )}
            </div>
          ) : subView === 'temperature' ? (
            <TemperatureSubView
              isActive={isActive}
              market={market}
              selectedIndexId={selectedIndexId}
              selectedLiveId={selectedLiveId}
              selectedName={selectedName}
              days={days}
              overview={overview}
              overviewLoading={overviewLoading}
              overviewError={overviewError}
              confirmedCards={market === 'CN' ? confirmedCards : []}
              sectorRows={market === 'CN' ? sectors : null}
              sectorError={market === 'CN' && sectorError}
              onRetrySector={() => setAuxRevision(v => v + 1)}
              activeCard={activeCard}
              liveEnabled={liveEnabled}
              liveDay={liveDay}
              liveSnapshot={live.snapshot}
              liveError={live.error}
              showsIntraday={showsIntraday}
              currentReading={currentReading}
              latestDaily={latestDaily}
              chartTriggerKey={chartTriggerKey}
              onMarketSwitch={handleMarketSwitch}
              onSelectIndexId={setSelectedIndexId}
              onSetDays={setDays}
              onRetryLoadOverview={() => loadOverview(market, selectedIndexId, days)}
              onJumpToPosition={handleJumpToPosition}
              onNavigateBacktestData={onNavigateBacktestData}
              onOpenTechnical={onOpenTechnical}
              onExportBottomDiagnosticsBrief={handleExportBottomDiagnosticsBrief}
              onToast={onToast}
            />
          ) : (
            <IndexPositionSubView
              analysis={analysis}
              analysisLoading={analysisLoading}
              analysisError={analysisError}
              analysisMarket={analysisMarket}
              analysisIndexId={analysisIndexId}
              tf={tf}
              targetVolPct={targetVolPct}
              targetVolDraft={targetVolDraft}
              regimeOverride={regimeOverride}
              drawdownGuardOn={drawdownGuardOn}
              drawdownTierId={drawdownTierId}
              activeDrawdownTier={activeDrawdownTier}
              effectiveDrawdownPct={effectiveDrawdownPct}
              lockedDate={lockedDate}
              hoverBus={hoverBus}
              allAnalysisBars={allAnalysisBars}
              latestPoint={latestPoint}
              lockedPoint={lockedPoint}
              displayPoint={displayPoint}
              chartTriggerKey={chartTriggerKey}
              onSelectIndex={(nextMarket, nextIndexId) => {
                setAnalysisMarket(nextMarket);
                setAnalysisIndexId(nextIndexId);
                setLockedDate(null);
                clearHoveredDate();
              }}
              onSetTf={setTf}
              onApplyTargetVol={applyTargetVol}
              onSetTargetVolDraft={setTargetVolDraft}
              onSetRegimeOverride={setRegimeOverride}
              onSetDrawdownGuardOn={setDrawdownGuardOn}
              onSetDrawdownTierId={setDrawdownTierId}
              onSetLockedDate={handleSetLockedDate}
              onToggleLockDate={handleToggleLockDate}
              onStepLockedDate={stepLockedDate}
              onClearHoveredDate={clearHoveredDate}
              onRetryLoadAnalysis={() =>
                loadAnalysis(analysisMarket, analysisIndexId, tf, effectiveDrawdownPct, targetVolPct, regimeOverride)
              }
              onOpenTechnical={onOpenTechnical}
            />
          )}
        </div>
      </div>
    </QuoteClock>
  );
};

export default MarketTemperaturePage;
