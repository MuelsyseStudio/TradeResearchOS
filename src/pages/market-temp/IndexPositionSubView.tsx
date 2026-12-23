import React, { useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Calculator,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Compass,
  ExternalLink,
  Gauge,
  History,
  Info,
  Loader2,
  Lock,
  Minus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { ModuleHelp } from '../../components/ModuleHelp';
import { QuoteFreshness } from '../../components/QuoteFreshness';
import { TemperaturePathStatsPanel } from '../../components/TemperaturePathStatsPanel';
import { useI18n } from '../../i18n';
import type {
  IndexAnalysisDayPoint,
  MarketTempIndexAnalysisResponse,
  MarketTempMarket,
  MarketTempRegimeOverride,
} from '../../types';
import { classifyTrendSignals, type TrendSignalRole } from '../../utils/marketTrendSignals';
import {
  HoveredOhlcStrip,
  HoveredSubChartStrip,
  IndexChannelKlineChart,
  IndexSubTrendChart,
  PositionDonutRing,
  RegimeSemiGauge,
} from './IndexChannelCharts';
import {
  computeEffectiveChannelBounds,
  computeTemperatureSensitivityBand,
  computeTurnoverComparison,
  DRAWDOWN_TIERS,
  fmtIndexPoint,
  fmtNum,
  fmtPosPct,
  fmtSignedPosDelta,
  getBasisBadgeMeta,
  getExecutedPosPct,
  getIndexDisplayName,
  getMarketLabel,
  getPositionTierMeta,
  getStateMeta,
  getTempToneClass,
  getTempZoneMeta,
  groupAvailableIndices,
  REGIME_NAME_MAP,
  REGIME_OPTIONS,
  sliceVisibleAnalysisBars,
  TARGET_VOL_OPTIONS,
  translateRegimeName,
  type AnalysisTf,
  type BarZoomWindow,
  type DrawdownTier,
  type HoverDateBus,
  type SubChartMode,
} from './tempHelpers';

export interface IndexPositionSubViewProps {
  analysis: MarketTempIndexAnalysisResponse | null;
  analysisLoading: boolean;
  analysisError: string | null;
  analysisMarket: MarketTempMarket;
  analysisIndexId: string;
  tf: AnalysisTf;
  targetVolPct: number;
  targetVolDraft: string;
  regimeOverride: MarketTempRegimeOverride;
  drawdownGuardOn: boolean;
  drawdownTierId: string;
  activeDrawdownTier: DrawdownTier;
  effectiveDrawdownPct: number;
  lockedDate: string | null;
  hoverBus: HoverDateBus;
  allAnalysisBars: IndexAnalysisDayPoint[];
  latestPoint: IndexAnalysisDayPoint | null;
  lockedPoint: IndexAnalysisDayPoint | null;
  displayPoint: IndexAnalysisDayPoint | null;
  chartTriggerKey: string;
  onSelectIndex: (market: MarketTempMarket, indexId: string) => void;
  onSetTf: (tf: AnalysisTf) => void;
  onApplyTargetVol: (val: number) => void;
  onSetTargetVolDraft: (draft: string) => void;
  onSetRegimeOverride: (override: MarketTempRegimeOverride) => void;
  onSetDrawdownGuardOn: (on: boolean) => void;
  onSetDrawdownTierId: (tierId: string) => void;
  onSetLockedDate: (date: string | null) => void;
  onToggleLockDate: (date: string) => void;
  onStepLockedDate: (delta: -1 | 1) => void;
  onClearHoveredDate: () => void;
  onRetryLoadAnalysis: () => void;
  onOpenTechnical?: (secidOrQuery: string) => void;
}

export const IndexPositionSubView: React.FC<IndexPositionSubViewProps> = ({
  analysis,
  analysisLoading,
  analysisError,
  analysisMarket,
  analysisIndexId,
  tf,
  targetVolPct,
  targetVolDraft,
  regimeOverride,
  drawdownGuardOn,
  drawdownTierId,
  activeDrawdownTier,
  effectiveDrawdownPct,
  lockedDate,
  hoverBus,
  allAnalysisBars,
  latestPoint,
  lockedPoint,
  displayPoint: baseDisplayPoint,
  chartTriggerKey,
  onSelectIndex,
  onSetTf,
  onApplyTargetVol,
  onSetTargetVolDraft,
  onSetRegimeOverride,
  onSetDrawdownGuardOn,
  onSetDrawdownTierId,
  onSetLockedDate,
  onToggleLockDate,
  onStepLockedDate,
  onClearHoveredDate,
  onRetryLoadAnalysis,
  onOpenTechnical,
}) => {
  const { t, lang, pctColor, formatPct, upColor, downColor } = useI18n();

  const [barZoom, setBarZoom] = useState<BarZoomWindow>(120);
  const [subChartMode, setSubChartMode] = useState<SubChartMode>('temp_position');
  const [showLegacyV1, setShowLegacyV1] = useState<boolean>(false);
  const [showFixed50, setShowFixed50] = useState<boolean>(false);
  const [calcExpanded, setCalcExpanded] = useState<boolean>(false);
  const [heldTrendInput, setHeldTrendInput] = useState<string>('0');
  const [heldShortInput, setHeldShortInput] = useState<string>('0');
  const [formulaExpanded, setFormulaExpanded] = useState<boolean>(false);
  const fullChartTriggerKey = `${chartTriggerKey}-${barZoom}`;

  const hoveredDate = useSyncExternalStore(hoverBus.subscribe, hoverBus.get);
  const hoveredPoint = useMemo(
    () => (!lockedDate && hoveredDate ? allAnalysisBars.find((b) => b.date === hoveredDate) || null : null),
    [lockedDate, hoveredDate, allAnalysisBars]
  );
  const displayPoint = hoveredPoint || baseDisplayPoint;
  const isHoveringUnpinned = Boolean(!lockedDate && hoveredPoint);

  const trendSignalRoles = useMemo(() => classifyTrendSignals(allAnalysisBars), [allAnalysisBars]);
  const visibleAnalysisBars = useMemo(
    () => sliceVisibleAnalysisBars(allAnalysisBars, barZoom, lockedDate),
    [allAnalysisBars, barZoom, lockedDate]
  );
  const visibleDates = useMemo(() => visibleAnalysisBars.map((b) => b.date), [visibleAnalysisBars]);
  const { effectiveNearResistance, effectiveRangeFloor } = useMemo(
    () => computeEffectiveChannelBounds(lockedDate, allAnalysisBars, analysis?.nearResistance, analysis?.rangeFloor),
    [lockedDate, allAnalysisBars, analysis?.nearResistance, analysis?.rangeFloor]
  );
  const groupedAvailableIndices = useMemo(
    () => groupAvailableIndices(analysis?.availableIndices),
    [analysis?.availableIndices]
  );
  const turnoverComparison = useMemo(
    () => computeTurnoverComparison(visibleAnalysisBars, analysis?.series.length, analysis?.comparisonStats),
    [visibleAnalysisBars, analysis?.series.length, analysis?.comparisonStats]
  );
  const isViewingHistory = Boolean(displayPoint && latestPoint && displayPoint.date !== latestPoint.date);
  const isLockedHistory = Boolean(lockedDate);

  const confirmedView =
    analysisMarket === 'CN' && tf === 'day' && !isViewingHistory && Boolean(analysis?.confirmedPositionDate);
  const pos = confirmedView ? analysis?.confirmedPosition : displayPoint?.position;
  const signalRole = displayPoint ? trendSignalRoles.get(displayPoint.date) : undefined;
  const signalLabels: Record<TrendSignalRole, string> = {
    first: t('中期趋势首次确认', 'Mid-Term Trend First Confirm'),
    repeat: t('同向再次触发', 'Same-Direction Re-Trigger'),
    observation: tf === 'day' ? t('当日观察', 'Daily Observation') : t('当周观察', 'Weekly Observation'),
  };

  const execPosPct = getExecutedPosPct(pos);
  const theoreticalPosPct = pos?.theoreticalPosPct ?? execPosPct;
  const tierMeta = getPositionTierMeta(execPosPct, pos?.positionTier, lang);
  const prevPosPct = pos?.prevFinalPosPct ?? null;
  const prevTierMeta = prevPosPct != null ? getPositionTierMeta(prevPosPct, null, lang) : null;
  const posDelta = prevPosPct != null && Number.isFinite(prevPosPct) ? execPosPct - prevPosPct : null;
  const cashPct = pos ? Math.max(0, 100 - execPosPct) : 100;
  const shortApplicable = analysisMarket === 'CN' && tf !== 'week' && pos?.shortTermApplicable !== false;
  const relayGateClosed = shortApplicable && (pos?.relayGateOpen === false || Boolean(pos?.numbExhaustion));
  const safeRegimeZone = String(pos?.regimeZone || '');

  const analysisBasisMeta = getBasisBadgeMeta(
    displayPoint?.basis ?? analysis?.basis,
    displayPoint?.basisLabel ?? analysis?.basisLabel,
    t,
    lang
  );
  const factorCoverage = !isViewingHistory ? analysis?.factorCoverage : null;
  const week = tf === 'week' ? analysis?.weeklyContext : null;
  const isPartialWeek = Boolean(week && !week.complete && !isViewingHistory);
  const displayZoneMeta = getTempZoneMeta(
    displayPoint?.temperature,
    displayPoint?.tempZone,
    displayPoint?.tempZoneLabel,
    t,
    lang
  );
  const displaySensitivityBand = displayPoint
    ? computeTemperatureSensitivityBand(
        displayPoint.pScore ?? (analysisBasisMeta.isProxy ? displayPoint.temperature : null),
        displayPoint.bScore,
        displayPoint.fScore,
        displayPoint.basis ?? analysis?.basis,
        t
      )
    : null;

  const matchingSeries = analysis?.index?.id === analysisIndexId && analysis.tf === tf;
  const detectedRegimeId = pos?.detectedRegimeId ?? (pos?.regimeSource === 'auto' ? pos.regimeId : undefined);
  const detectedRegimeLabel = detectedRegimeId
    ? t(REGIME_NAME_MAP[detectedRegimeId].zh, REGIME_NAME_MAP[detectedRegimeId].en)
    : t('暂无识别结果', 'Not Detected');

  const analysisIndexDisplayName =
    getIndexDisplayName(analysis?.index?.id || analysisIndexId, analysis?.index?.name, lang) ||
    t('大盘指数', 'Benchmark Index');

  // Lightweight "Existing Holdings vs Addable Quota" real-time calculator
  // Follows hovered cursor when unlocked; freezes on lockedPoint when locked
  const calcPoint = displayPoint || lockedPoint || latestPoint;
  const calcPos = calcPoint?.position;
  const calcExecPosPct = getExecutedPosPct(calcPos);
  const calcTheoreticalPosPct = calcPos?.theoreticalPosPct ?? calcExecPosPct;
  const calcShortApplicable = analysisMarket === 'CN' && tf !== 'week' && calcPos?.shortTermApplicable !== false;
  const calcRelayGateClosed =
    calcShortApplicable && (calcPos?.relayGateOpen === false || Boolean(calcPos?.numbExhaustion));
  const rawHeldTrendNum = heldTrendInput.trim() === '' ? 0 : Number(heldTrendInput);
  const rawHeldShortNum = heldShortInput.trim() === '' ? 0 : Number(heldShortInput);
  const heldTrendOutOfRange = Number.isFinite(rawHeldTrendNum) && (rawHeldTrendNum < 0 || rawHeldTrendNum > 100);
  const heldShortOutOfRange =
    Number.isFinite(rawHeldShortNum) && (rawHeldShortNum < 0 || rawHeldShortNum > 100);
  const parsedHeldTrend = Number.isFinite(rawHeldTrendNum) ? Math.max(0, Math.min(100, rawHeldTrendNum)) : 0;
  const parsedHeldShort =
    Number.isFinite(rawHeldShortNum) ? Math.max(0, Math.min(100, rawHeldShortNum)) : 0;
  const totalHeldPct = parsedHeldTrend + parsedHeldShort;
  const trendCap = calcPos ? (calcPos.theoreticalTrendPosPct ?? calcPos.trendCorePosPct ?? 0) : 0;
  const shortCap =
    calcPos && calcShortApplicable && !calcRelayGateClosed
      ? (calcPos.theoreticalShortPosPct ?? calcPos.shortTermPosPct ?? 0)
      : 0;
  const rawHardCap = calcPos?.hardCapPct != null ? calcPos.hardCapPct : calcTheoreticalPosPct;
  const effectivePortfolioCap = Math.max(0, Math.min(100, rawHardCap, calcTheoreticalPosPct, calcExecPosPct));
  const cashLeftForCalc = Math.max(0, 100 - totalHeldPct);
  const isCalcStopBuyBlocked = Boolean(
    calcPos?.newOrderAllowed === false || (drawdownGuardOn && effectiveDrawdownPct >= 15)
  );
  const isDisplayStopBuyBlocked = Boolean(
    pos?.newOrderAllowed === false || (drawdownGuardOn && effectiveDrawdownPct >= 15)
  );

  const portfolioRemaining = isCalcStopBuyBlocked ? 0 : Math.max(0, effectivePortfolioCap - totalHeldPct);
  const trendAddable = isCalcStopBuyBlocked
    ? 0
    : Math.max(0, Math.min(trendCap - parsedHeldTrend, portfolioRemaining, cashLeftForCalc));
  const shortAddable =
    isCalcStopBuyBlocked || !calcShortApplicable || calcRelayGateClosed
      ? 0
      : Math.max(0, Math.min(shortCap - parsedHeldShort, portfolioRemaining, cashLeftForCalc));

  const calcReasons: { tone: 'crimson' | 'amber' | 'navy' | 'muted'; text: string }[] = [];
  if (isCalcStopBuyBlocked) {
    calcReasons.push({
      tone: 'crimson',
      text: t(
        '当期已触发停买条件，趋势和短线新增额度均为 0%。',
        'New orders are blocked for this period. Trend and short-term additions are both 0%.'
      ),
    });
  }
  if (totalHeldPct > effectivePortfolioCap + 0.05) {
    calcReasons.push({
      tone: 'crimson',
      text: t(
        `当前已有总持仓 (${fmtNum(totalHeldPct, 1)}%) 超出参考总上限 (${fmtNum(effectivePortfolioCap, 1)}%)，建议优先复核存量退出与减险。`,
        `Current total holdings (${fmtNum(totalHeldPct, 1)}%) exceed portfolio cap (${fmtNum(effectivePortfolioCap, 1)}%); prioritize reviewing exits and de-risking.`
      ),
    });
  }
  if (parsedHeldTrend > trendCap + 0.05) {
    calcReasons.push({
      tone: 'amber',
      text: t(
        `已有趋势持仓 (${fmtNum(parsedHeldTrend, 1)}%) 已超趋势参考上限 (${fmtNum(trendCap, 1)}%)，趋势线暂不新增。`,
        `Existing trend holdings (${fmtNum(parsedHeldTrend, 1)}%) exceed trend cap (${fmtNum(trendCap, 1)}%); no new trend additions.`
      ),
    });
  }
  if (!calcShortApplicable) {
    calcReasons.push({
      tone: 'muted',
      text:
        analysisMarket === 'CN' && tf === 'week'
          ? calcPos?.relayBlockReason || t('周K视角不叠加日度短线接力模型，短线额度固定为 0%。', 'Weekly view does not overlay daily short-term relay; short-term quota is fixed at 0%.')
          : calcPos?.relayBlockReason || t('当前为港/美股市场，短线接力额度不适用（固定 0%）。', 'Short-term relay quota is N/A for US/HK markets (fixed at 0%).'),
    });
  } else if (calcRelayGateClosed) {
    const calcBlockReason = calcPos?.relayBlockReason || t('亏钱拐点/无量阴跌拦截', 'loss-effect / low-vol drift block');
    calcReasons.push({
      tone: 'crimson',
      text: t(
        `短线接力已关闸（${calcBlockReason}）：新增接力归零，不影响趋势底仓余量。`,
        `Short-term relay gate closed (${calcBlockReason}): new relay quota set to 0% without affecting trend core headroom.`
      ),
    });
  } else if (parsedHeldShort > shortCap + 0.05) {
    calcReasons.push({
      tone: 'amber',
      text: t(
        `已有短线持仓 (${fmtNum(parsedHeldShort, 1)}%) 已超短线参考上限 (${fmtNum(shortCap, 1)}%)，短线暂不新增。`,
        `Existing short-term holdings (${fmtNum(parsedHeldShort, 1)}%) exceed short-term cap (${fmtNum(shortCap, 1)}%); no new short-term additions.`
      ),
    });
  }
  if (calcPos?.stressStatus === 'unverified') {
    calcReasons.push({
      tone: 'amber',
      text: t(
        '市场压力项部分待核实：当前仅按已核实约束测算，谨慎扩大风险上限。',
        'Market stress items partially unverified: computed on verified constraints only; avoid expanding risk caps aggressively.'
      ),
    });
  }
  if (calcPos?.bindingConstraint) {
    calcReasons.push({
      tone: 'navy',
      text: `${t('当前主导约束：', 'Binding constraint: ')}${calcPos.bindingConstraint}${calcPos.bindingConstraintDetail ? ` (${calcPos.bindingConstraintDetail})` : ''}`,
    });
  }

  return (
    <div className="mt-stack">
      {/* Cross-Market Quick Index Switcher + Timeframe & History Replay Controls */}
      <div className="cockpit-sheet mt-section" style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 9 }}>
        {/* Row 1: Cross-market index pills */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, overflowX: 'auto', paddingBottom: 2 }}>
          {(['CN', 'US', 'HK'] as MarketTempMarket[]).map((mk) => {
            const items = groupedAvailableIndices[mk];
            if (!items.length) return null;
            return (
              <div key={mk} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 700,
                    color: 'var(--text-muted)',
                    padding: '2px 5px',
                    background: 'var(--bg-soft)',
                    borderRadius: 3,
                  }}
                >
                  {getMarketLabel(mk, t)}
                </span>
                {items.map((idxItem) => {
                  const isActiveIdx = analysisIndexId === idxItem.id && analysisMarket === idxItem.market;
                  return (
                    <button
                      key={`${idxItem.market}-${idxItem.id}`}
                      type="button"
                      className={`mt-index-pill ${isActiveIdx ? 'active' : ''}`}
                      onClick={() => onSelectIndex(idxItem.market, idxItem.id)}
                    >
                      {getIndexDisplayName(idxItem.id, idxItem.name, lang)}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* Row 2: Timeframe, Zoom, Basis Badge, Date Replay Picker */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            paddingTop: 8,
            borderTop: '1px solid var(--border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="mt-capsule-group">
              <button type="button" className={`mt-capsule-btn ${tf === 'day' ? 'active' : ''}`} onClick={() => onSetTf('day')}>
                {t('日K', 'Daily')}
              </button>
              <button type="button" className={`mt-capsule-btn ${tf === 'week' ? 'active' : ''}`} onClick={() => onSetTf('week')}>
                {t('周K', 'Weekly')}
              </button>
            </div>

            <div className="mt-capsule-group">
              {(
                [
                  { v: 60, label: t('近60根', '60 Bars') },
                  { v: 120, label: t('近120根', '120 Bars') },
                  { v: 0, label: t('全部区间', 'All') },
                ] as { v: BarZoomWindow; label: string }[]
              ).map((z) => (
                <button
                  key={z.v}
                  type="button"
                  className={`mt-capsule-btn ${barZoom === z.v ? 'active' : ''}`}
                  onClick={() => setBarZoom(z.v)}
                >
                  {z.label}
                </button>
              ))}
            </div>

            <span
              className="badge"
              style={{ background: analysisBasisMeta.bg, color: analysisBasisMeta.color, fontWeight: 700 }}
              title={
                factorCoverage
                  ? t(
                      `当日因子覆盖 ${factorCoverage.covered}/${factorCoverage.expected} (${Math.round(factorCoverage.ratio * 100)}%)`,
                      `Daily factor coverage ${factorCoverage.covered}/${factorCoverage.expected} (${Math.round(factorCoverage.ratio * 100)}%)`
                    )
                  : isViewingHistory
                  ? `${t('回放日口径：', 'Replay basis: ')}${analysisBasisMeta.label}`
                  : analysisBasisMeta.label
              }
            >
              {t('口径：', 'Basis: ')}
              {analysisBasisMeta.label}
              {factorCoverage && ` (${factorCoverage.covered}/${factorCoverage.expected})`}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Calendar size={13} color="var(--text-muted)" />
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{t('历史日期回放', 'Historical Replay')}</span>
            <button
              type="button"
              className="btn btn-sm"
              style={{ padding: '3px 6px' }}
              disabled={!allAnalysisBars.length}
              onClick={() => onStepLockedDate(-1)}
              title={t('前一个交易周期', 'Previous period')}
            >
              <ChevronLeft size={13} />
            </button>
            <select
              className="select mono"
              value={lockedDate || latestPoint?.date || ''}
              onChange={(e) => {
                const v = e.target.value;
                onSetLockedDate(v === latestPoint?.date ? null : v);
              }}
              style={{ width: 126, padding: '3px 8px', fontSize: 12 }}
              aria-label={t('选择历史回放日期', 'Select historical replay date')}
            >
              {[...allAnalysisBars].reverse().map((b) => (
                <option key={b.date} value={b.date}>
                  {b.date}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              style={{ padding: '3px 6px' }}
              disabled={!allAnalysisBars.length}
              onClick={() => onStepLockedDate(1)}
              title={t('后一个交易周期', 'Next period')}
            >
              <ChevronRight size={13} />
            </button>

            {isLockedHistory && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  onSetLockedDate(null);
                  onClearHoveredDate();
                }}
              >
                <RotateCcw size={12} /> {t('解锁并回到最新', 'Unlock & Reset')}
              </button>
            )}

            {analysis?.index && onOpenTechnical && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => onOpenTechnical(analysis.index.secid || analysis.index.code)}
              >
                <ExternalLink size={12} /> {t('技术分析', 'Technical')}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Error banner */}
      {analysisError && (
        <div
          className="cockpit-sheet mt-section"
          style={{
            padding: '10px 14px',
            borderColor: 'color-mix(in srgb, var(--crimson) 40%, var(--border))',
            background: 'color-mix(in srgb, var(--crimson) 7%, var(--bg-elev))',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ fontSize: 12.5, color: 'var(--crimson)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={14} /> {analysisError}
          </span>
          <button type="button" className="btn btn-sm" onClick={onRetryLoadAnalysis}>
            {t('重试', 'Retry')}
          </button>
        </div>
      )}

      {confirmedView && (
        <small className="mt-section">
          {t('正式仓位依据：', 'Confirmed Position Basis: ')}
          {analysis?.confirmedPositionDate || t('等待已确认收盘日', 'Awaiting confirmed close date')}
        </small>
      )}

      {/* Main 2-Column Layout: Left K-line + Position Tier Ribbon + Subchart | Right Decision Dashboard */}
      {week && (
        <small className="mt-section">
          {t('周线结构试算', 'Weekly structure estimate')}
          {isPartialWeek && ` · ${t('本周暂值', 'Partial week')}${week.endDate ? ' · ' + t('本周末交易日', 'Last session this week') + ' ' + week.endDate : ''}`}
          {week.dailyPosition && ` · ${t('最近正式日线仓位', 'Last confirmed daily position')} ${fmtPosPct(week.dailyPosition.value)}（${week.dailyPosition.date}）`}
        </small>
      )}
      <div className="mt-pos-grid mt-section">
        {/* Left Charts Column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
          {/* Main K-line & Dynamic Channel + Bottom 5-Tier Position Ribbon Card */}
          <div className="cockpit-sheet">
            <div className="cockpit-sheet-head" style={{ padding: '9px 14px' }}>
              <div className="cockpit-sheet-title-group">
                <h3 className="cockpit-sheet-title">
                  <TrendingUp size={14} color="var(--navy)" />
                  {analysisIndexDisplayName} {tf === 'day' ? t('日K', 'Daily') : t('周K', 'Weekly')} ·{' '}
                  {t('动态通道与 5 档仓位热力色带', 'Dynamic Channel & 5-Tier Position Ribbon')}
                </h3>
                <HoveredOhlcStrip
                  bars={allAnalysisBars}
                  fallbackPoint={displayPoint}
                  lockedDate={lockedDate}
                  hoverBus={hoverBus}
                  pctColor={pctColor}
                  formatPct={formatPct}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {analysisLoading && <Loader2 size={13} className="spin" color="var(--text-muted)" />}
                {lockedDate ? (
                  <button
                    type="button"
                    className="badge badge-amber"
                    style={{ border: 'none', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                    onClick={() => {
                      onSetLockedDate(null);
                      onClearHoveredDate();
                    }}
                    title={t('已固定当前日期，移动光标不受影响；再次点击图表或此处即可解锁', 'Locked on this date; click chart or here to unlock')}
                  >
                    <Lock size={10} /> {t(`已固定 ${lockedDate} · 再次点击解锁`, `Locked ${lockedDate} · Click to unlock`)}
                  </button>
                ) : (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {t('光标移动同步全页数据 · 点击固定', 'Hover syncs all panels · Click to lock')}
                  </span>
                )}
              </div>
            </div>

            <div style={{ padding: '8px 12px 10px' }}>
              {/* Channel Legend */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                  fontSize: 11,
                  color: 'var(--text-muted)',
                  marginBottom: 4,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 11, flexWrap: 'wrap' }}>
                  <span style={{ color: 'var(--crimson)', fontWeight: 600 }}>{t('━ 上沿通道', '━ Upper Channel')}</span>
                  <span style={{ color: 'var(--teal)', fontWeight: 600 }}>{t('━ 下沿通道', '━ Lower Channel')}</span>
                  <span style={{ color: 'var(--amber)', fontWeight: 600 }}>{t('┄ 中轨/MA20', '┄ Mid / MA20')}</span>
                  {effectiveNearResistance != null && (
                    <span className="mono" style={{ color: 'var(--crimson)' }}>
                      ┄ {t('近端压力', 'Near Resist')} {fmtIndexPoint(effectiveNearResistance)}
                    </span>
                  )}
                  {effectiveRangeFloor != null && (
                    <span className="mono" style={{ color: 'var(--teal)' }}>
                      ┄ {t('区间下沿', 'Range Floor')} {fmtIndexPoint(effectiveRangeFloor)}
                    </span>
                  )}
                  <span
                    title={t(
                      '显示每次原始触发。选择 K 线可查看触发原因及中期趋势是否确认。',
                      'Shows each raw trigger. Click a bar to inspect trigger details and mid-term trend confirmation.'
                    )}
                  >
                    <strong style={{ color: upColor }}>B</strong>/<strong style={{ color: downColor }}>S</strong>{' '}
                    {t('顺趋势拐点', 'Trend Pivots')}
                  </span>
                </div>
              </div>

              {analysisLoading && !visibleAnalysisBars.length ? (
                <div style={{ height: 406, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--text-muted)', fontSize: 12.5 }}>
                  <Loader2 size={16} className="spin" />{' '}
                  {t('正在计算趋势通道与仓位模型 v2 逐日序列...', 'Computing trend channel and position model v2 series...')}
                </div>
              ) : (
                <IndexChannelKlineChart
                  bars={visibleAnalysisBars}
                  nearResistance={effectiveNearResistance}
                  rangeFloor={effectiveRangeFloor}
                  lockedDate={lockedDate}
                  hoverBus={hoverBus}
                  onLockDate={onToggleLockDate}
                  upColor={upColor}
                  downColor={downColor}
                  triggerKey={fullChartTriggerKey}
                />
              )}
            </div>
          </div>

          {/* Synchronized Sub-Chart Card (Sync Point 2: 5-Tier Colored Bars + Comparison Overlays + Three-Lines) */}
          <div className="cockpit-sheet">
            <div className="cockpit-sheet-head" style={{ padding: '8px 14px', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div className="mt-capsule-group" style={{ padding: 1 }}>
                  <button
                    type="button"
                    className={`mt-mini-sort-btn ${subChartMode === 'temp_position' ? 'active' : ''}`}
                    onClick={() => setSubChartMode('temp_position')}
                  >
                    {t('推荐仓位历史轨（5档彩柱）', 'Position History (5-Tier Bars)')}
                  </button>
                  <button
                    type="button"
                    className={`mt-mini-sort-btn ${subChartMode === 'three_lines' ? 'active' : ''}`}
                    onClick={() => setSubChartMode('three_lines')}
                  >
                    {t('三线趋势（短/中/长）', '3-Line Trend (S/M/L)')}
                  </button>
                </div>

                {subChartMode === 'temp_position' && (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 11.5 }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: 'var(--text-secondary)', userSelect: 'none' }}>
                      <input
                        type="checkbox"
                        checked={showLegacyV1}
                        onChange={(e) => setShowLegacyV1(e.target.checked)}
                        style={{ accentColor: 'var(--navy)' }}
                      />
                      {t('对比旧模型 v1', 'Compare Legacy v1')}
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: 'var(--text-secondary)', userSelect: 'none' }}>
                      <input
                        type="checkbox"
                        checked={showFixed50}
                        onChange={(e) => setShowFixed50(e.target.checked)}
                        style={{ accentColor: 'var(--text-secondary)' }}
                      />
                      {t('固定 50% 基准', 'Fixed 50% Baseline')}
                    </label>
                  </div>
                )}
              </div>

              <HoveredSubChartStrip
                bars={allAnalysisBars}
                fallbackPoint={displayPoint}
                lockedDate={lockedDate}
                hoverBus={hoverBus}
                subChartMode={subChartMode}
                showLegacyV1={showLegacyV1}
                confirmedPosition={analysis?.confirmedPosition}
                isConfirmedDefault={confirmedView}
              />
            </div>

            {subChartMode === 'temp_position' && showLegacyV1 && turnoverComparison && (
              <div
                style={{
                  padding: '6px 14px',
                  borderBottom: '1px solid var(--border)',
                  background: 'color-mix(in srgb, var(--navy) 4%, var(--bg-soft))',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                  fontSize: 11,
                }}
              >
                <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>
                  {t(
                    `当前区间换手对比（${visibleAnalysisBars.length}根 · 5% 缓冲带平滑效果）：`,
                    `Window Turnover Comparison (${visibleAnalysisBars.length} bars · 5% deadband smoothing):`
                  )}
                </span>
                <div className="mono num" style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span className="badge badge-teal" style={{ fontWeight: 700 }}>
                    {t(
                      `v2 累计换手 ${Math.round(turnoverComparison.v2TurnoverPct)}%（调仓 ${turnoverComparison.v2RebalanceDays} 日 · 均仓 ${fmtNum(turnoverComparison.v2AvgPosPct, 1)}%）`,
                      `v2 Turnover ${Math.round(turnoverComparison.v2TurnoverPct)}% (${turnoverComparison.v2RebalanceDays} rebal · avg ${fmtNum(turnoverComparison.v2AvgPosPct, 1)}%)`
                    )}
                  </span>
                  <span className="badge badge-muted" style={{ fontWeight: 600 }}>
                    {t(
                      `vs 旧模型 v1 累计换手 ${Math.round(turnoverComparison.v1TurnoverPct)}%（调仓 ${turnoverComparison.v1RebalanceDays} 日 · 均仓 ${fmtNum(turnoverComparison.v1AvgPosPct, 1)}%）`,
                      `vs Legacy v1 ${Math.round(turnoverComparison.v1TurnoverPct)}% (${turnoverComparison.v1RebalanceDays} rebal · avg ${fmtNum(turnoverComparison.v1AvgPosPct, 1)}%)`
                    )}
                  </span>
                </div>
              </div>
            )}

            <div style={{ padding: '6px 12px 8px' }}>
              <IndexSubTrendChart
                bars={visibleAnalysisBars}
                mode={subChartMode}
                showLegacyV1={showLegacyV1}
                showFixed50={showFixed50}
                lockedDate={lockedDate}
                hoverBus={hoverBus}
                onLockDate={onToggleLockDate}
                triggerKey={`${fullChartTriggerKey}-${subChartMode}-${showLegacyV1}-${showFixed50}`}
              />
            </div>
          </div>
        </div>

        {/* Right Column: Live Position Core + Market State Gauge (height-matched to K-line + subchart) */}
        <div className="mt-pos-sidebar">
          {/* 1. Unified Index Snapshot & Daily Recommended Position Core */}
          <div className="cockpit-sheet" style={{ padding: '11px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--text)' }}>
                  {analysisIndexDisplayName}
                </span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {analysis?.index?.code}
                </span>
              </div>

              {lockedDate ? (
                <button
                  type="button"
                  className="badge badge-amber"
                  style={{ border: 'none', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => {
                    onSetLockedDate(null);
                    onClearHoveredDate();
                  }}
                  title={t('点击解锁并恢复跟随光标', 'Click to unlock and resume hover tracking')}
                >
                  <Lock size={11} /> {t('已固定 · 点击解锁', 'Locked · Click to Unlock')}
                </button>
              ) : isHoveringUnpinned && isViewingHistory ? (
                <span
                  className="badge badge-navy"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                >
                  <History size={11} /> {t('跟随光标 · 点击图表固定', 'Following Cursor · Click to Lock')}
                </span>
              ) : (
                <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 11 }}>
                  <span className="cockpit-dot cockpit-dot-emerald" />{' '}
                  {isPartialWeek ? t('本周暂值', 'Partial week')
                    : tf === 'week' ? t('最新周线', 'Latest Week')
                      : confirmedView ? t('最近确认收盘', 'Latest Confirmed Close') : t('最新交易日', 'Latest Trading Day')}
                </span>
              )}
            </div>

            {displayPoint ? (
              <>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                    <span className="mono num" style={{ fontSize: 22, fontWeight: 800, color: 'var(--text)', lineHeight: 1.1 }}>
                      {fmtIndexPoint(displayPoint.close)}{analysis?.index.instrument?.priceUnit === 'currency' ? ' ' + analysis.index.instrument.currency : ''}
                    </span>
                    <span className="mono num" style={{ fontSize: 13, fontWeight: 700, color: pctColor(displayPoint.pct) }}>
                      {formatPct(displayPoint.pct)}
                    </span>
                  </div>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {displayPoint.date}
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 5, marginTop: 6, flexWrap: 'wrap' }}>
                  <span className={`badge ${getTempToneClass(displayPoint.temperature)} mono num`}>
                    {analysisBasisMeta.isProxy ? t('指数价格强度 P', 'Index Price Strength P') : t('市场温度 T', 'Market Temp T')}{' '}
                    {displayPoint.temperature != null ? `${fmtNum(displayPoint.temperature, 1)}°` : '--'}
                  </span>
                  {displayZoneMeta && (
                    <span className="badge" style={{ background: displayZoneMeta.bg, color: displayZoneMeta.color, fontWeight: 700 }}>
                      {displayZoneMeta.label}
                    </span>
                  )}
                  {displayPoint.tempState && (
                    <span
                      className="badge"
                      style={{
                        background: getStateMeta(displayPoint.tempState, t, lang).bg,
                        color: getStateMeta(displayPoint.tempState, t, lang).color,
                      }}
                    >
                      {getStateMeta(displayPoint.tempState, t, lang).label}
                    </span>
                  )}
                  {displayPoint.tempState && analysis && (
                    <QuoteFreshness
                      market={analysis.market}
                      date={displayPoint.date}
                      meta={analysis}
                      tf={analysis.tf}
                      historical={Boolean(analysis.latest && displayPoint.date < analysis.latest.date)}
                    />
                  )}
                </div>

                <div
                  className="mono num"
                  style={{
                    marginTop: 6,
                    padding: '4px 8px',
                    borderRadius: 'var(--radius-xs)',
                    background: 'var(--bg-soft)',
                    border: '1px solid var(--border)',
                    fontSize: 10.5,
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    P <strong style={{ color: 'var(--navy)' }}>{fmtNum(displayPoint.pScore ?? displayPoint.temperature, 1)}</strong>
                    {' · '}B{' '}
                    <strong style={{ color: displayPoint.bScore != null ? 'var(--teal)' : 'var(--text-muted)' }}>
                      {displayPoint.bScore != null ? fmtNum(displayPoint.bScore, 1) : t('待补', 'Pending')}
                    </strong>
                    {' · '}F{' '}
                    <strong style={{ color: displayPoint.fScore != null ? 'var(--amber)' : 'var(--text-muted)' }}>
                      {displayPoint.fScore != null ? fmtNum(displayPoint.fScore, 1) : t('待补', 'Pending')}
                    </strong>
                  </span>
                  <span style={{ color: analysisBasisMeta.color, fontWeight: 700 }}>
                    {analysisBasisMeta.shortLabel}
                  </span>
                </div>

                {displaySensitivityBand && (
                  <div
                    className="mono"
                    style={{
                      marginTop: 5,
                      padding: '4px 8px',
                      borderRadius: 'var(--radius-xs)',
                      fontSize: 10,
                      fontWeight: 700,
                      background: displaySensitivityBand.crossesTier
                        ? 'color-mix(in srgb, var(--amber) 12%, var(--bg-soft))'
                        : 'color-mix(in srgb, var(--teal) 9%, var(--bg-soft))',
                      color: displaySensitivityBand.crossesTier ? 'var(--amber)' : 'var(--teal)',
                      border: `1px solid ${
                        displaySensitivityBand.crossesTier
                          ? 'color-mix(in srgb, var(--amber) 30%, var(--border))'
                          : 'color-mix(in srgb, var(--teal) 26%, var(--border))'
                      }`,
                    }}
                    title={t(
                      '仅按缺失维度极端值 [10, 90] 估算敏感性区间，绝不改变原温度 T 与 V2 仓位模型计算',
                      'Estimates sensitivity band using [10, 90] extremes for missing inputs only; never alters official T or v2 position calculations.'
                    )}
                  >
                    {displaySensitivityBand.summary}
                  </div>
                )}

                {displayPoint.signal && (
                  <div
                    style={{
                      marginTop: 6,
                      padding: '5px 8px',
                      borderRadius: 'var(--radius-xs)',
                      fontSize: 11,
                      background:
                        displayPoint.signal === 'B'
                          ? `color-mix(in srgb, ${upColor} 10%, transparent)`
                          : `color-mix(in srgb, ${downColor} 10%, transparent)`,
                      color: displayPoint.signal === 'B' ? upColor : downColor,
                      fontWeight: 600,
                    }}
                  >
                    {signalLabels[signalRole ?? 'observation']}{' '}
                    {displayPoint.signal}
                    {displayPoint.signalNote && ` · ${displayPoint.signalNote}`}
                  </div>
                )}
              </>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>
                {t('等待行情加载...', 'Loading market data...')}
              </div>
            )}

            {/* Integrated Position Ring + Dual Split */}
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Gauge size={13} color={tierMeta.color} />
                  {tf === 'week' ? t('周线结构试算（价格代理）', 'Weekly structure estimate (price proxy)')
                    : analysisBasisMeta.isProxy ? t('价格代理仓位试算', 'Price-proxy position estimate') : t('每日参考仓位（模型 v2）', 'Daily Ref Position (v2)')}
                  <ModuleHelp topic="position" />
                </span>
                <span
                  className="badge"
                  style={{
                    background: `color-mix(in srgb, ${tierMeta.color} 14%, transparent)`,
                    color: tierMeta.color,
                    fontSize: 10,
                    fontWeight: 700,
                  }}
                >
                  {tierMeta.label}
                </span>
              </div>

              {pos ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <PositionDonutRing pct={execPosPct} color={tierMeta.color} tierShortLabel={tierMeta.shortLabel} size={96} />

                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          {tf === 'week' ? t('上周 → 本周试算', 'Previous → Current Week Estimate')
                            : analysisBasisMeta.isProxy ? t('前日 → 当日试算', 'Previous → Current Day Estimate') : t('昨日 → 今日执行', 'Prev → Executed')}
                        </span>
                        <span
                          className="badge badge-crimson"
                          style={{ fontSize: 9.5, fontWeight: 700 }}
                          title={pos.bindingConstraintDetail || t('当前限制组合总仓位上限的首要约束项', 'Primary constraint capping total portfolio allocation')}
                        >
                          {t('瓶颈：', 'Cap: ')}
                          {pos.bindingConstraint || t('温度上限', 'Temp Cap')}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          className="mono num"
                          style={{ fontSize: 12.5, fontWeight: 700, color: prevTierMeta?.color || 'var(--text-secondary)' }}
                        >
                          {prevPosPct != null ? fmtPosPct(prevPosPct) : '--'}
                        </span>
                        <ArrowRight size={12} color="var(--text-muted)" />
                        <span className="mono num" style={{ fontSize: 15.5, fontWeight: 800, color: tierMeta.color }}>
                          {fmtPosPct(execPosPct)}
                        </span>
                      </div>

                      {posDelta != null && (
                        <div
                          className="mono num"
                          style={{
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: Math.abs(posDelta) >= 0.005 ? tierMeta.color : 'var(--text-muted)',
                            background:
                              Math.abs(posDelta) >= 0.005
                                ? `color-mix(in srgb, ${tierMeta.color} 11%, transparent)`
                                : 'transparent',
                            padding: Math.abs(posDelta) >= 0.005 ? '1px 5px' : '0',
                            borderRadius: 4,
                            alignSelf: 'flex-start',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                          }}
                        >
                          {posDelta >= 0.005 ? (
                            <>
                              <ArrowUpRight size={12} /> {tf === 'week' ? t('较上周上调', 'Up vs Previous Week') : t('较昨日上调', 'Up vs Prev')} {fmtSignedPosDelta(posDelta)}
                            </>
                          ) : posDelta <= -0.005 ? (
                            <>
                              <ArrowDownRight size={12} /> {tf === 'week' ? t('较上周下调', 'Down vs Previous Week') : t('较昨日下调', 'Down vs Prev')} {fmtSignedPosDelta(posDelta)}
                            </>
                          ) : (
                            <>
                              <Minus size={11} /> {tf === 'week' ? t('较上周持平（缓冲带维持）', 'Unchanged vs Previous Week')
                                : t('较昨日持平（缓冲带维持）', 'Unchanged (Deadband Hold)')}
                            </>
                          )}
                        </div>
                      )}

                      <div className="mono num" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                        {t('理论', 'Theory')} <strong>{fmtNum(theoreticalPosPct, 1)}%</strong> · {t('硬上限', 'Hard Cap')}{' '}
                        <strong>{pos.hardCapPct != null ? `${fmtNum(pos.hardCapPct, 1)}%` : `${Math.round(theoreticalPosPct)}%`}</strong>
                      </div>
                    </div>
                  </div>

                  {/* Trend Core vs Short-Term Dual Split Bar */}
                  <div style={{ marginTop: 9, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11, marginBottom: 4, gap: 6 }}>
                      <span style={{ color: 'var(--navy)', fontWeight: 700 }}>
                        ■ {t('趋势底仓', 'Trend Core')} <span className="mono num">{fmtNum(pos.trendCorePosPct, 1)}%</span>
                      </span>
                      {shortApplicable ? (
                        <span style={{ color: relayGateClosed ? 'var(--crimson)' : 'var(--amber)', fontWeight: 700 }}>
                          ■ {t('短线博弈', 'Short-Term')}{' '}
                          <span className="mono num">
                            {relayGateClosed ? t('0% (关闸)', '0% (Closed)') : `${fmtNum(pos.shortTermPosPct, 1)}%`}
                          </span>
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>
                          {t('短线博弈：', 'Short-Term: ')}
                          <span className="badge badge-muted" style={{ fontSize: 9.5, padding: '0 4px' }}>
                            {t('不适用', 'N/A')}
                          </span>
                        </span>
                      )}
                    </div>
                    <div className="mt-split-bar" style={{ height: 7 }}>
                      <div
                        style={{
                          width: `${Math.max(0, Math.min(100, pos.trendCorePosPct))}%`,
                          background: 'var(--navy)',
                          transition: 'width 0.25s ease',
                        }}
                      />
                      {shortApplicable && !relayGateClosed && (
                        <div
                          style={{
                            width: `${Math.max(0, Math.min(100, pos.shortTermPosPct))}%`,
                            background: 'var(--amber)',
                            transition: 'width 0.25s ease',
                          }}
                        />
                      )}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--text-muted)', marginTop: 4 }}>
                      <span>{pos.denominatorLabel || t('统一证券账户净值口径', 'Unified Brokerage Account NAV Basis')}</span>
                      <span className="mono">
                        {t('现金留白', 'Cash Buffer')} {Math.round(cashPct)}%
                      </span>
                    </div>
                  </div>
                </>
              ) : (
                <div style={{ padding: '16px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  {t('暂无仓位测算结果', 'No position calculation available')}
                </div>
              )}
            </div>
          </div>

          {/* 2. Market Regime Semi-Circular Gauge & Cooling Triggers */}
          <div className="cockpit-sheet" style={{ padding: '11px 14px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2, gap: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Compass size={14} color="var(--navy)" />
                {t('大盘状态仪表盘', 'Market Regime Gauge')}
              </span>
              <span className="badge badge-muted" style={{ fontSize: 10, fontWeight: 700 }}>
                {translateRegimeName(pos?.regimeId, pos?.regimeName, lang) || t('四区顺势定位', '4-Zone Regime')}
                {regimeOverride === 'auto' ? t(' · 自动', ' · Auto') : t(' · 手动', ' · Manual')}
              </span>
            </div>

            {pos ? (
              <>
                <RegimeSemiGauge regimeZone={safeRegimeZone} temperature={displayPoint?.temperature ?? null} maxWidth={218} />
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.48, textAlign: 'center', marginTop: 2 }}>
                  {pos.regimeNote}
                </div>

                {/* Relay Gate / Numb Exhaustion Callout */}
                {relayGateClosed && (
                  <div
                    style={{
                      marginTop: 8,
                      padding: '7px 9px',
                      borderRadius: 'var(--radius-xs)',
                      border: '1px solid color-mix(in srgb, var(--crimson) 40%, transparent)',
                      background: 'color-mix(in srgb, var(--crimson) 10%, transparent)',
                      color: 'var(--crimson)',
                      fontSize: 11,
                      lineHeight: 1.45,
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 6,
                    }}
                  >
                    <ShieldAlert size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>
                      {(() => {
                        const gateReason = pos.relayBlockReason || t('亏钱拐点 / 无量阴跌拦截', 'loss-effect / low-vol drift block');
                        return t(
                          `短线接力已关闸（${gateReason}）：新增接力额度已独立归零，不改短线原分，也不自动清零趋势底仓。`,
                          `Short-term relay gate closed (${gateReason}): new relay quota independently set to 0% without altering raw S or clearing trend core.`
                        );
                      })()}
                    </span>
                  </div>
                )}

                {/* Cooling Triggers List */}
                {pos.coolingTriggers && pos.coolingTriggers.length > 0 ? (
                  <div
                    style={{
                      marginTop: 8,
                      padding: '7px 9px',
                      borderRadius: 'var(--radius-xs)',
                      background: 'color-mix(in srgb, var(--amber) 10%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--amber) 32%, transparent)',
                    }}
                  >
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--amber)', marginBottom: 3, display: 'flex', alignItems: 'center', gap: 5 }}>
                      <TrendingDown size={12} /> {t('当日客观降温与风险提示', 'Daily Objective Cooling & Risk Triggers')} ({pos.coolingTriggers.length})
                    </div>
                    <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                      {pos.coolingTriggers.map((trig, i) => (
                        <li key={i}>{trig}</li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  !relayGateClosed && (
                    <div
                      style={{
                        marginTop: 8,
                        padding: '6px 9px',
                        borderRadius: 'var(--radius-xs)',
                        background: 'var(--bg-soft)',
                        fontSize: 11,
                        color: 'var(--text-secondary)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <ShieldCheck size={13} color="var(--emerald)" style={{ flexShrink: 0 }} />
                      <span>
                        {safeRegimeZone.includes('主升') || safeRegimeZone.includes('中线')
                          ? t(
                              '当日未触发客观降温信号 · 顺趋势持有并由 5% 缓冲带平滑换手',
                              'No cooling trigger today · hold with trend under 5% deadband smoothing'
                            )
                          : t(
                              '当日未新增额外降温触发项 · 按当前波动预算与防御上限控仓',
                              'No additional cooling triggers · size positions per current volatility budget and defensive cap'
                            )}
                      </span>
                    </div>
                  )
                )}
              </>
            ) : (
              <div style={{ padding: '20px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                {t('暂无大盘状态测算', 'No market regime assessment available')}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Full-Width 3-Column Decision & Risk Control Deck */}
      <div className="mt-pos-deck mt-section">
        {/* Deck Col 1: v2 Constraints & Market Stress Transparency */}
        <div className="cockpit-sheet" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <ShieldCheck size={14} color="var(--navy)" />
              {t('v2 约束与市场压力留痕', 'v2 Constraints & Stress Audit')}
            </span>
            {pos && (
              <span
                className="badge badge-crimson"
                style={{ fontSize: 10.5, fontWeight: 700 }}
                title={pos.bindingConstraintDetail || t('当前限制组合总仓位上限的首要约束项', 'Primary constraint capping total portfolio allocation')}
              >
                {t('主导瓶颈：', 'Binding: ')}
                {pos.bindingConstraint || t('温度上限', 'Temp Cap')}
              </span>
            )}
          </div>

          {pos ? (
            <>
              {pos.bindingConstraintDetail && (
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                  {pos.bindingConstraintDetail}
                </div>
              )}

              <div className="mt-v2-metrics-grid">
                {/* 1. Vol Budget */}
                <div className="mt-v2-metric-box">
                  <div className="mt-v2-metric-label">{t('波动上限 σ*/σ', 'Vol Cap σ*/σ')}</div>
                  <div className="mt-v2-metric-val mono num">
                    {pos.volCapPct != null ? `${fmtNum(pos.volCapPct, 1)}%` : t('未触发', 'Not Triggered')}
                  </div>
                  <div className="mt-v2-metric-sub mono">
                    {t('目标', 'Target')} {pos.targetVolPct ?? targetVolPct}% / {t('实现', 'Realized')}{' '}
                    {pos.sigmaPct != null ? `${fmtNum(pos.sigmaPct, 1)}%` : '--'}
                  </div>
                </div>

                {/* 2. Market Stress Discount q */}
                <div className="mt-v2-metric-box">
                  <div className="mt-v2-metric-label">{t('市场压力折扣 q', 'Stress Discount q')}</div>
                  <div
                    className="mt-v2-metric-val mono num"
                    style={{
                      color:
                        pos.stressStatus === 'confirmed'
                          ? 'var(--crimson)'
                          : pos.stressStatus === 'unverified'
                          ? 'var(--amber)'
                          : 'var(--emerald)',
                    }}
                  >
                    q = {(pos.stressDiscountQ ?? 1).toFixed(1)}
                  </div>
                  <div className="mt-v2-metric-sub">
                    {pos.stressStatus === 'confirmed'
                      ? t('压力连续2日确认 (×0.5)', '2D Stress Confirmed (×0.5)')
                      : pos.stressStatus === 'unverified'
                      ? t('保护项待核实 (保守维持)', 'Guard Unverified (Conservative)')
                      : t('已核实正常 (×1.0)', 'Verified Normal (×1.0)')}
                  </div>
                </div>

                {/* 3. 5% Rebalance Deadband */}
                <div className="mt-v2-metric-box">
                  <div className="mt-v2-metric-label">{t('5% 缓冲带状态', '5% Deadband State')}</div>
                  <div
                    className="mt-v2-metric-val"
                    style={{ color: pos.rebalanceTriggered ? 'var(--amber)' : 'var(--teal)', fontSize: 12.5 }}
                  >
                    {pos.rebalanceTriggered ? t('触发调仓', 'Rebalance Triggered') : t('维持原仓位', 'Hold Position')}
                  </div>
                  <div className="mt-v2-metric-sub">
                    {pos.rebalanceReason ||
                      (pos.rebalanceTriggered
                        ? t('偏离≥5%或触硬帽', 'Drift ≥5% or hit hard cap')
                        : t('偏离<5%降低换手', 'Drift <5%, lowers turnover'))}
                  </div>
                </div>

                {/* 4. Hard Cap C & Scale k */}
                <div className="mt-v2-metric-box">
                  <div className="mt-v2-metric-label">{t('组合硬上限 C / 缩放 k', 'Hard Cap C / Scale k')}</div>
                  <div className="mt-v2-metric-val mono num">
                    {pos.hardCapPct != null ? `${fmtNum(pos.hardCapPct, 1)}%` : `${Math.round(theoreticalPosPct)}%`}
                  </div>
                  <div className="mt-v2-metric-sub mono">
                    {t('缩放', 'Scale')} k = {pos.scaleK != null ? pos.scaleK.toFixed(2) : '1.00'}
                  </div>
                </div>
              </div>

              {/* Market Stress Evidences List */}
              {pos.stressEvidences && pos.stressEvidences.length > 0 && (
                <div
                  style={{
                    padding: '7px 9px',
                    borderRadius: 'var(--radius-xs)',
                    background: 'var(--bg-soft)',
                    border: '1px solid var(--border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                  }}
                >
                  <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                    {t(
                      '市场压力三项留痕（(1或2) 且 3 连续两日成立触发 q=0.5）',
                      '3 Stress Checks (((1 or 2) & 3) for 2 consecutive days triggers q=0.5)'
                    )}
                  </div>
                  {pos.stressEvidences.map((ev) => (
                    <div
                      key={ev.id}
                      style={{
                        display: 'flex',
                        alignItems: 'baseline',
                        justifyContent: 'space-between',
                        gap: 10,
                        fontSize: 10.5,
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          color: 'var(--text-secondary)',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                      >
                        <span
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: '50%',
                            background: !ev.available
                              ? 'var(--text-muted)'
                              : ev.triggered
                              ? 'var(--crimson)'
                              : 'var(--emerald)',
                            flexShrink: 0,
                          }}
                        />
                        {ev.label}
                      </span>
                      <span
                        className="mono"
                        style={{
                          color: ev.triggered ? 'var(--crimson)' : 'var(--text-muted)',
                          fontSize: 10,
                          textAlign: 'right',
                          lineHeight: 1.4,
                        }}
                      >
                        {ev.available ? `${ev.value} (${t('阈值', 'Thr')} ${ev.threshold})` : t('暂缺/待核', 'Pending')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div style={{ padding: '20px 0', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
              {t('暂无约束测算明细', 'No constraint breakdown available')}
            </div>
          )}
        </div>

        {/* Deck Col 2: Regime Override & Target Annualized Volatility σ* Controls */}
        <div className="cockpit-sheet" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Regime Selector */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <SlidersHorizontal size={13} color="var(--navy)" />
                {t('市场体制设定（趋势/接力份额）', 'Regime Setting (Trend/Relay Share)')}
              </span>
              <span className="badge badge-navy" style={{ fontSize: 9.5 }}>
                {regimeOverride === 'auto' ? t('自动模式', 'Auto') : t('手动覆写', 'Override')}
              </span>
            </div>

            <button
              type="button"
              className={`mt-regime-auto-btn ${regimeOverride === 'auto' ? 'active' : ''}`}
              onClick={() => onSetRegimeOverride('auto')}
            >
              <span>{t('自动识别体制', 'Auto-Detect Regime')}</span>
              <span className="mono" style={{ fontSize: 10.5, opacity: 0.9 }}>
                {matchingSeries && displayPoint ? `${displayPoint.date} · ${detectedRegimeLabel}` : t('等待读取', 'Loading...')}
              </span>
            </button>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 5, marginTop: 6 }}>
              {REGIME_OPTIONS.filter((r) => r.id !== 'auto').map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`mt-dd-tier-btn ${regimeOverride === opt.id ? 'active-navy' : ''}`}
                  onClick={() => onSetRegimeOverride(opt.id)}
                >
                  <div style={{ fontSize: 11, fontWeight: 700 }}>{t(opt.label, opt.labelEn)}</div>
                  <div className="mono" style={{ fontSize: 9.5, opacity: 0.8 }}>
                    {t(opt.sharesTag, opt.sharesTagEn)}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Target Volatility σ* Quick Selector */}
          <div style={{ paddingTop: 9, borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>
                {t('目标年化波动 σ*', 'Target Annualized Vol σ*')}
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {t(`当前 ${targetVolPct}%（默认 10%）`, `Active ${targetVolPct}% (Default 10%)`)}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 5 }}>
              {TARGET_VOL_OPTIONS.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={`mt-dd-tier-btn mono ${targetVolPct === v ? 'active-navy' : ''}`}
                  onClick={() => onApplyTargetVol(v)}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 700 }}>{v}%</div>
                </button>
              ))}
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (event.currentTarget.reportValidity()) onApplyTargetVol(Number(targetVolDraft));
              }}
              style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 8 }}
            >
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
                {t('自定义目标（4%–30%）', 'Custom Target (4%–30%)')}
                <input
                  type="number"
                  min={4}
                  max={30}
                  step={0.01}
                  required
                  className="input mono"
                  value={targetVolDraft}
                  onChange={(event) => onSetTargetVolDraft(event.target.value)}
                  style={{ width: 78, padding: '4px 6px' }}
                />
              </label>
              <button type="submit" className="mt-dd-tier-btn" style={{ paddingInline: 10 }}>
                {t('应用', 'Apply')}
              </button>
            </form>
          </div>
        </div>

        {/* Deck Col 3: Practical Tools Stack (Drawdown Guardrail + Holdings Calculator + Formula Breakdown) */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
          {/* Personal Drawdown Guardrail Toggle (M:214 / M:300) */}
          <div className="cockpit-sheet" style={{ padding: '11px 14px' }}>
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ShieldCheck size={14} color={drawdownGuardOn ? 'var(--amber)' : 'var(--text-muted)'} />
                {t('个人账户回撤护栏（M:214/M:300）', 'Personal Drawdown Guardrail (M:214/M:300)')}
              </span>
              <input
                type="checkbox"
                checked={drawdownGuardOn}
                onChange={(e) => onSetDrawdownGuardOn(e.target.checked)}
                style={{ accentColor: 'var(--navy)', width: 15, height: 15 }}
              />
            </label>

            {drawdownGuardOn ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 5 }}>
                  {DRAWDOWN_TIERS.map((tier) => (
                    <button
                      key={tier.id}
                      type="button"
                      className={`mt-dd-tier-btn ${drawdownTierId === tier.id ? 'active' : ''}`}
                      onClick={() => onSetDrawdownTierId(tier.id)}
                    >
                      <div className="mono" style={{ fontSize: 11, fontWeight: 700 }}>
                        {tier.label}
                      </div>
                      <div className="mono" style={{ fontSize: 9.5, opacity: 0.85 }}>
                        {t(tier.factorLabel, tier.factorLabelEn)}
                      </div>
                    </button>
                  ))}
                </div>

                <div
                  style={{
                    padding: '7px 9px',
                    borderRadius: 'var(--radius-xs)',
                    background: 'color-mix(in srgb, var(--amber) 9%, var(--bg-soft))',
                    border: '1px solid color-mix(in srgb, var(--amber) 28%, var(--border))',
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                    lineHeight: 1.5,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span>{t('当前降档系数', 'Active Step-Down Factor')}</span>
                    <strong className="mono" style={{ color: isDisplayStopBuyBlocked ? 'var(--crimson)' : 'var(--amber)' }}>
                      {pos && Number.isFinite(pos.drawdownFactor)
                        ? `×${pos.drawdownFactor.toFixed(2)}`
                        : t(activeDrawdownTier.factorLabel, activeDrawdownTier.factorLabelEn)}
                    </strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
                    <span>{t('叠加护栏后执行参考仓位', 'Executed Position w/ Guardrail')}</span>
                    <strong className="mono" style={{ color: tierMeta.color, fontSize: 13 }}>
                      {pos ? fmtPosPct(execPosPct) : '--'}
                    </strong>
                  </div>
                  <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 3 }}>
                    {t(activeDrawdownTier.note, activeDrawdownTier.noteEn)}
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 5, lineHeight: 1.45 }}>
                {t(
                  '勾选后可按账户近期净值回撤档位（0–5% / 5–10% / 10–15% / ≥15%）叠加阶梯降档与停买护栏。',
                  'Enable to apply tiered step-down and stop-buy guardrails by recent account NAV drawdown (0–5% / 5–10% / 10–15% / ≥15%).'
                )}
              </div>
            )}
          </div>

          {/* Collapsible Lightweight "Existing Holdings vs Addable Quota" Calculator */}
          <div className="cockpit-sheet" style={{ overflow: 'hidden' }}>
            <button
              type="button"
              className="mt-accordion-btn"
              onClick={() => setCalcExpanded((v) => !v)}
              aria-expanded={calcExpanded}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Calculator size={13} color="var(--teal)" />
                {t('已有持仓 vs 可新增额度试算', 'Holdings vs Addable Quota Calculator')}
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {!calcExpanded && calcPos && (
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    {t('余量', 'Left')} {fmtNum(portfolioRemaining, 1)}%
                  </span>
                )}
                {calcExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </span>
            </button>

            {calcExpanded && (
              <div style={{ padding: '10px 14px 12px', borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 9 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    fontSize: 10.5,
                    color: 'var(--text-muted)',
                    background: 'var(--bg-soft)',
                    padding: '4px 8px',
                    borderRadius: 'var(--radius-xs)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <span>{t('测算基准日（不受图表悬停影响）', 'Reference Date (unaffected by hover)')}</span>
                  <strong className="mono" style={{ color: lockedPoint ? 'var(--amber)' : 'var(--navy)' }}>
                    {calcPoint?.date || '--'}
                    {lockedPoint ? t(' · 锁定回放', ' · Locked') : t(' · 最新日', ' · Latest')}
                  </strong>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-secondary)' }}>
                    <span style={{ fontWeight: 600 }}>{t('已有趋势仓位 (%)', 'Held Trend (%)')}</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step="any"
                      className="input mono"
                      value={heldTrendInput}
                      onChange={(e) => setHeldTrendInput(e.target.value)}
                      placeholder="0"
                      style={{ padding: '5px 8px', fontSize: 12 }}
                    />
                    {heldTrendOutOfRange && (
                      <span style={{ fontSize: 10, color: 'var(--amber)', lineHeight: 1.35 }}>
                        {t(`已按 0–100% 边界折算为 ${parsedHeldTrend}%`, `Clamped to 0–100% range: ${parsedHeldTrend}%`)}
                      </span>
                    )}
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: 'var(--text-secondary)' }}>
                    <span style={{ fontWeight: 600 }}>
                      {t('已有短线仓位 (%)', 'Held Short-Term (%)')}
                      {!calcShortApplicable && (
                        <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> · {t('仅计入已有持仓', 'Existing holdings only')}</span>
                      )}
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step="any"
                      className="input mono"
                      value={heldShortInput}
                      onChange={(e) => setHeldShortInput(e.target.value)}
                      placeholder="0"
                      style={{ padding: '5px 8px', fontSize: 12 }}
                    />
                    {heldShortOutOfRange && (
                      <span style={{ fontSize: 10, color: 'var(--amber)', lineHeight: 1.35 }}>
                        {t(`已按 0–100% 边界折算为 ${parsedHeldShort}%`, `Clamped to 0–100% range: ${parsedHeldShort}%`)}
                      </span>
                    )}
                  </label>
                </div>

                {/* 3-Column Live Quota Outputs */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
                  <div className="mt-calc-result-box">
                    <div className="mt-v2-metric-label">{t('趋势可新增', 'Trend Addable')}</div>
                    <div
                      className="mono num"
                      style={{
                        fontSize: 15,
                        fontWeight: 800,
                        color: trendAddable > 0 ? 'var(--navy)' : 'var(--text-muted)',
                      }}
                    >
                      {fmtNum(trendAddable, 1)}%
                    </div>
                    <div className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>
                      {t('上限', 'Cap')} {fmtNum(trendCap, 1)}%
                    </div>
                  </div>

                  <div className="mt-calc-result-box">
                    <div className="mt-v2-metric-label">{t('短线可新增', 'Short Addable')}</div>
                    <div
                      className="mono num"
                      style={{
                        fontSize: calcShortApplicable ? 15 : 12.5,
                        fontWeight: 800,
                        color: calcShortApplicable && shortAddable > 0 ? 'var(--amber)' : 'var(--text-muted)',
                      }}
                    >
                      {calcShortApplicable ? `${fmtNum(shortAddable, 1)}%` : t('不适用', 'N/A')}
                    </div>
                    <div className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>
                      {calcShortApplicable
                        ? calcRelayGateClosed
                          ? t('已关闸', 'Closed')
                          : `${t('上限', 'Cap')} ${fmtNum(shortCap, 1)}%`
                        : analysisMarket === 'CN' && tf === 'week'
                        ? t('周K视角不适用', 'N/A on Weekly')
                        : t('仅A股', 'CN Only')}
                    </div>
                  </div>

                  <div className="mt-calc-result-box">
                    <div className="mt-v2-metric-label">{t('组合共享剩余额度', 'Shared Portfolio Quota')}</div>
                    <div
                      className="mono num"
                      style={{
                        fontSize: 15,
                        fontWeight: 800,
                        color: portfolioRemaining > 0 ? 'var(--teal)' : 'var(--crimson)',
                      }}
                    >
                      {fmtNum(portfolioRemaining, 1)}%
                    </div>
                    <div className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)' }}>
                      {t('总限', 'Total Cap')} {fmtNum(effectivePortfolioCap, 1)}%
                    </div>
                  </div>
                </div>

                {/* Blocker / Dominant Constraint Explanations */}
                {calcReasons.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {calcReasons.map((r, idx) => (
                      <div
                        key={idx}
                        style={{
                          padding: '5px 8px',
                          borderRadius: 'var(--radius-xs)',
                          fontSize: 10.5,
                          lineHeight: 1.45,
                          background:
                            r.tone === 'crimson'
                              ? 'color-mix(in srgb, var(--crimson) 9%, transparent)'
                              : r.tone === 'amber'
                              ? 'color-mix(in srgb, var(--amber) 10%, transparent)'
                              : 'var(--bg-soft)',
                          color:
                            r.tone === 'crimson'
                              ? 'var(--crimson)'
                              : r.tone === 'amber'
                              ? 'var(--amber)'
                              : r.tone === 'navy'
                              ? 'var(--navy)'
                              : 'var(--text-muted)',
                          fontWeight: r.tone === 'crimson' ? 600 : 500,
                        }}
                      >
                        {r.text}
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ fontSize: 10, color: 'var(--text-muted)', lineHeight: 1.45 }}>
                  {t(
                    '注：已有仓、可新开与实际下单相互独立；单笔开仓仍需结合个股止损距离与流动性复核。本试算仅为客观研究与纪律辅助参考，不构成任何投资建议或买卖承诺。',
                    'Note: Held exposure, addable quota, and live order execution are independent; verify single-stock stop-loss distance and liquidity before entry. For objective research and risk discipline only, not investment advice.'
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Collapsible Formula Breakdown & Compliance Disclaimer */}
          <div className="cockpit-sheet" style={{ overflow: 'hidden' }}>
            <button
              type="button"
              className="mt-accordion-btn"
              onClick={() => setFormulaExpanded((v) => !v)}
              aria-expanded={formulaExpanded}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Info size={13} color="var(--navy)" />
                {t('查看仓位测算依据与公式拆解', 'Position Formula & Calculation Basis')}
              </span>
              {formulaExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {formulaExpanded && (
              <div style={{ padding: '10px 14px 12px', borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                {pos?.formulaSteps?.length ? (
                  <ol style={{ margin: 0, paddingLeft: 16, fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.65 }}>
                    {pos.formulaSteps.map((step, i) => (
                      <li key={i} style={{ marginBottom: 3 }}>
                        {step}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {t(
                      '趋势候选 u = A·a·(0.40+0.60·T/100) · 短线候选 s = A·b·(S/100) · 组合硬上限 C = min(A·q, σ*/σ) · 5% 缓冲带平滑调仓。',
                      'Trend raw u = A·a·(0.40+0.60·T/100) · Short-term raw s = A·b·(S/100) · Portfolio hard cap C = min(A·q, σ*/σ) · 5% deadband smoothing.'
                    )}
                  </div>
                )}

                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 'var(--radius-xs)',
                    border: '1px dashed var(--border-strong)',
                    background: 'var(--bg-soft)',
                    fontSize: 11,
                    color: 'var(--text-muted)',
                    lineHeight: 1.55,
                  }}
                >
                  {analysis?.disclaimer ||
                    t(
                      '声明：以上温度读数、趋势通道与仓位区间均基于公开市场历史量价数据与既定研究框架客观测算，仅作客观研究与纪律辅助参考，不构成任何投资建议或买卖承诺。',
                      'Disclaimer: Temperature readings, trend channels, and position bands are objectively computed from historical market price-volume data for research and risk discipline reference only, not investment advice.'
                    )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="mt-section">
        <TemperaturePathStatsPanel
          market={analysisMarket}
          indexId={analysisIndexId}
          indexName={
            getIndexDisplayName(
              analysis?.index?.id || analysisIndexId,
              analysis?.index?.name ||
                groupedAvailableIndices[analysisMarket]?.find((item) => item.id === analysisIndexId)?.name,
              lang
            ) || analysisIndexId
          }
          visibleDates={visibleDates}
          onJumpReplayDate={(d) => onSetLockedDate(d)}
        />
      </div>
    </div>
  );
};
