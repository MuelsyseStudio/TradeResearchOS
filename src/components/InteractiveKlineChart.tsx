import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  dispose,
  init,
  type Chart,
  type Crosshair,
  type Overlay,
  type OverlayMode,
  type Period,
  type TooltipLegend,
  type TooltipShowType,
} from 'klinecharts';
import {
  AlertTriangle,
  ArrowUpRight,
  BellPlus,
  BookmarkPlus,
  Check,
  Clock,
  Crosshair as CrosshairIcon,
  Eye,
  EyeOff,
  FastForward,
  FolderPlus,
  GitCommitHorizontal,
  Layers,
  Loader2,
  Magnet,
  Maximize2,
  Minimize2,
  Minus,
  Pause,
  Play,
  RotateCcw,
  Ruler,
  Settings2,
  SkipForward,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api, getClientWorkspaceRoot } from '../api';
import { v4Api } from '../api-v4';

function normalizeWorkspacePath(ws: string | null | undefined): string {
  return String(ws || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

function readStoredWorkspaceRoot(): string {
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
import { useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import { requireClientFeature } from '../config/entitlements';
import { getActiveChartPalette, type ChartSurfacePalette } from '../config/uiCustomization';
import type {
  ChartDrawing,
  ChartDrawingAlert,
  DailyKlinePoint,
  EntityRef,
  KlineTimeframe,
  SupportResistanceLevel,
  SymbolTradeMarkers,
  TrendlineAnalysis,
  VolumeProfileBin,
} from '../types';
import type { KlineTimeframeV4, WatchlistGroup } from '../types-v4';
import {
  BUILTIN_CHART_TEMPLATES,
  DEFAULT_INDICATOR_PARAMS,
  KLINE_PREFS_UPDATED_EVENT,
  METHODOLOGY_CARDS_UPDATED_EVENT,
  computeCandleCountdown,
  doesParamsDivergeFromTemplate,
  ensureKlineExtensionsRegistered,
  getAvailableMethodologyCardIds,
  loadStoredChartPrefs,
  resolveTemplateDescription,
  resolveTemplateMainIndicators,
  resolveTemplateVisibleCards,
  saveStoredChartPrefs,
  toKLineDataList,
  type ChartTemplateConfig,
  type ExtendedKLineData,
  type IndicatorParamsMap,
  type KlinePrefsUpdatedDetail,
  type MainIndicatorKey,
  type SubIndicatorKey,
  type YAxisScaleKey,
} from './klineExtensions';

const EMPTY_DRAWINGS: ChartDrawing[] = [];
const EMPTY_ALERTS: ChartDrawingAlert[] = Object.freeze([]) as unknown as ChartDrawingAlert[];
const EMPTY_BOT_ALERTS: { id: string; price: number; condition: 'price_above' | 'price_below'; note?: string }[] =
  Object.freeze([]) as unknown as { id: string; price: number; condition: 'price_above' | 'price_below'; note?: string }[];
const EMPTY_SR_LEVELS: SupportResistanceLevel[] = Object.freeze([]) as unknown as SupportResistanceLevel[];
const EMPTY_VP_BINS: VolumeProfileBin[] = Object.freeze([]) as unknown as VolumeProfileBin[];

const CandleCountdownBadge: React.FC<{
  timeframe: KlineTimeframeV4;
  isActive: boolean;
  hidden: boolean;
}> = React.memo(({ timeframe, isActive, hidden }) => {
  const [text, setText] = useState<string | null>(() =>
    hidden || !isActive ? null : computeV4CandleCountdown(timeframe)
  );
  useEffect(() => {
    if (!isActive || hidden) {
      setText(null);
      return;
    }
    const update = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setText(computeV4CandleCountdown(timeframe));
    };
    update();
    if (
      timeframe !== '1m' &&
      timeframe !== '5m' &&
      timeframe !== '15m' &&
      timeframe !== '30m' &&
      timeframe !== '60m'
    ) {
      return;
    }
    const id = window.setInterval(update, 1000);
    const onVis = () => {
      if (!document.hidden) update();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [isActive, hidden, timeframe]);

  if (!text || hidden) return null;
  return (
    <span className="badge badge-amber mono" style={{ fontSize: 10.5, padding: '1px 6px' }} title="当前分钟级别 K 线收线倒计时">
      ⏱ {text}
    </span>
  );
});
const MANAGED_DRAWINGS = 'srw_managed_drawings';
const MANAGED_FREEHAND = 'srw_managed_free';
const TEMP_FREEHAND = 'user_free';
const TEMP_STRUCTURED = 'user_temp_persist';
const DRAWINGS_EVENT = 'srw-chart-drawings-changed';
const drawingWriteQueues = new Map<string, Promise<void>>();
const latestDrawingSnapshots = new Map<string, ChartDrawingsSnapshot>();

const FREEHAND_DRAW_TYPES = new Set([
  'rayLine',
  'straightLine',
  'segment',
  'parallelStraightLine',
  'priceChannelLine',
  'fibonacciLine',
  'measure',
  'priceLine',
  'rect',
  'text',
]);

const OVERLAY_TOOL_TO_TYPE: Record<string, string> = {
  rayLine: 'rayLine',
  parallelStraightLine: 'parallelStraightLine',
  fibonacciLine: 'fibonacciLine',
  measure: 'measure',
  measureRuler: 'measure',
  straightLine: 'straightLine',
  priceChannelLine: 'priceChannelLine',
  horizontalStraightLine: 'hline',
  segment: 'segment',
  priceLine: 'priceLine',
  rect: 'rect',
  text: 'text',
};

type ExtendedChartDrawing = ChartDrawing & {
  kind?: string;
  points?: { timestamp: number; value: number; dataIndex?: number }[];
  rawOverlayName?: string;
  styles?: Record<string, unknown>;
  updatedAt?: string;
};

export interface ChartDrawingFields {
  drawings?: ChartDrawing[];
  drawingAlerts?: ChartDrawingAlert[];
  drawingsVersion?: number;
}

interface ChartDrawingsSnapshot {
  secid: string;
  timeframe: KlineTimeframeV4;
  version: number;
  drawings: ChartDrawing[];
  alerts?: ChartDrawingAlert[];
}

function isDrawingVersion(version: unknown): version is number {
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 0;
}

function drawingScopeKey(secid: string, timeframe: KlineTimeframeV4) {
  return JSON.stringify([secid, timeframe]);
}

function rememberDrawingSnapshot(snapshot: ChartDrawingsSnapshot): ChartDrawingsSnapshot {
  if (!snapshot.secid) return snapshot;
  const key = drawingScopeKey(snapshot.secid, snapshot.timeframe);
  const latest = latestDrawingSnapshots.get(key);
  if (latest && (latest.version > snapshot.version || (latest.version === snapshot.version && !snapshot.alerts))) return latest;
  latestDrawingSnapshots.set(key, snapshot);
  return snapshot;
}

export function filterDrawingAlerts(alerts: ChartDrawingAlert[], drawings: ChartDrawing[]): ChartDrawingAlert[] {
  const ruleIds = new Set(drawings.map((drawing) => `drawing-${drawing.id}`));
  return alerts.filter((alert) => ruleIds.has(alert.ruleId));
}

function readDrawingEvent(event: Event, secid: string | null | undefined, timeframe: KlineTimeframeV4) {
  const detail = (event as CustomEvent<ChartDrawingsSnapshot>).detail;
  if (!secid || detail?.secid !== secid || detail.timeframe !== timeframe ||
      !isDrawingVersion(detail.version) || !Array.isArray(detail.drawings)) return null;
  const latest = latestDrawingSnapshots.get(drawingScopeKey(secid, timeframe));
  return latest && detail.version < latest.version ? null : detail;
}

export function applyChartDrawingsEvent<T extends ChartDrawingFields>(
  current: T, event: Event, secid: string | null | undefined, timeframe: KlineTimeframeV4
): T {
  const detail = readDrawingEvent(event, secid, timeframe);
  if (!detail || detail.version <= (current.drawingsVersion ?? -1)) return current;
  rememberDrawingSnapshot(detail);
  return {
    ...current,
    drawings: detail.drawings,
    drawingsVersion: detail.version,
    drawingAlerts: filterDrawingAlerts(detail.alerts ?? current.drawingAlerts ?? [], detail.drawings),
  };
}

export function preserveNewerChartDrawings<T extends ChartDrawingFields>(
  incoming: T, current: T | null, secid: string, timeframe: KlineTimeframeV4
): T {
  const latest = latestDrawingSnapshots.get(drawingScopeKey(secid, timeframe));
  const previous = latest && latest.version > (current?.drawingsVersion ?? -1)
    ? { drawings: latest.drawings, drawingsVersion: latest.version, drawingAlerts: latest.alerts }
    : current;
  if (previous?.drawingsVersion === undefined || (incoming.drawingsVersion ?? -1) >= previous.drawingsVersion) return incoming;
  const drawings = previous.drawings ?? [];
  const alerts = incoming.drawingsVersion === undefined
    ? incoming.drawingAlerts ?? previous.drawingAlerts
    : previous.drawingAlerts;
  return {
    ...incoming,
    drawings,
    drawingsVersion: previous.drawingsVersion,
    drawingAlerts: filterDrawingAlerts(alerts ?? [], drawings),
  };
}

function confirmedSnapshot(
  secid: string, timeframe: KlineTimeframeV4,
  response: { ok: boolean; secid: string; timeframe: string; drawings: ChartDrawing[]; version?: number }
): ChartDrawingsSnapshot {
  if (response.ok !== true || response.secid !== secid || response.timeframe !== timeframe ||
      !isDrawingVersion(response.version) || !Array.isArray(response.drawings)) {
    throw new Error('服务端未确认当前标的及周期的画线版本');
  }
  return { secid, timeframe, version: response.version, drawings: response.drawings };
}

function drawingOverlayId(id: string) {
  return `srw_free_${id}`;
}

function newDrawingId() {
  return `dl-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`}`;
}

const TIMEFRAME_STEP_MS: Record<KlineTimeframeV4, number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '60m': 60 * 60_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
};

function inferBarStepMs(bars: { timestamp: number }[], timeframe?: KlineTimeframeV4): number {
  const deltas: number[] = [];
  const start = Math.max(1, bars.length - 24);
  for (let i = start; i < bars.length; i += 1) {
    const d = bars[i].timestamp - bars[i - 1].timestamp;
    if (Number.isFinite(d) && d > 0) deltas.push(d);
  }
  if (deltas.length > 0) {
    deltas.sort((a, b) => a - b);
    return deltas[Math.floor(deltas.length / 2)];
  }
  return (timeframe && TIMEFRAME_STEP_MS[timeframe]) || 86_400_000;
}

function formatExtrapolatedBarDate(timestamp: number, timeframe?: KlineTimeframeV4): string {
  const dt = new Date(timestamp + 8 * 3_600_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  if (timeframe === '1m' || timeframe === '5m' || timeframe === '15m' || timeframe === '30m' || timeframe === '60m') {
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const mm = String(dt.getUTCMinutes()).padStart(2, '0');
    return `${y}-${m}-${d} ${hh}:${mm}`;
  }
  return `${y}-${m}-${d}`;
}

export function restoreDrawingPoints(
  points: NonNullable<ExtendedChartDrawing['points']>,
  indexByTimestamp: Map<number, number>,
  bars: { timestamp: number }[],
  timeframe?: KlineTimeframeV4
) {
  if (!bars.length) return [];
  const lastIdx = bars.length - 1;
  const firstTs = bars[0].timestamp;
  const lastTs = bars[lastIdx].timestamp;
  const stepMs = inferBarStepMs(bars, timeframe);
  return points
    .filter((point) => Number.isFinite(point?.timestamp) && Number.isFinite(point?.value))
    .map(({ timestamp, value }) => {
      const exactIdx = indexByTimestamp.get(timestamp);
      if (exactIdx !== undefined) {
        return { timestamp, value, dataIndex: exactIdx };
      }
      if (timestamp > lastTs) {
        const offsetBars = Math.max(1, Math.round((timestamp - lastTs) / stepMs));
        return { timestamp, value, dataIndex: lastIdx + offsetBars };
      }
      if (timestamp < firstTs) {
        const offsetBars = Math.max(1, Math.round((firstTs - timestamp) / stepMs));
        return { timestamp, value, dataIndex: -offsetBars };
      }
      const dataIndex = bars.reduce(
        (nearest, bar, index) =>
          Math.abs(bar.timestamp - timestamp) < Math.abs(bars[nearest].timestamp - timestamp) ? index : nearest,
        0
      );
      return { timestamp, value, dataIndex };
    });
}

export function reconcileFreehandOverlays(
  chart: Chart,
  drawings: ChartDrawing[],
  bars: { timestamp: number }[],
  magnetMode: OverlayMode,
  locked: boolean,
  onChange: (overlay: Overlay, id: string) => void,
  onDelete: (id: string) => void,
  timeframe?: KlineTimeframeV4,
) {
  chart.removeOverlay({ groupId: MANAGED_FREEHAND });
  if (!bars.length) return;
  const indexByTimestamp = new Map(bars.map((bar, index) => [bar.timestamp, index]));
  for (const drawing of drawings) {
    if (!FREEHAND_DRAW_TYPES.has(drawing.type)) continue;
    const points = restoreDrawingPoints(drawing.points ?? [], indexByTimestamp, bars, timeframe);
    if (!points.length) continue;
    chart.createOverlay({
      id: drawingOverlayId(drawing.id),
      name: drawing.rawOverlayName || (drawing.type === 'measure' ? 'measureRuler' : drawing.type),
      groupId: MANAGED_FREEHAND,
      paneId: 'candle_pane',
      lock: locked,
      mode: magnetMode,
      points,
      onPressedMoveEnd: ({ overlay }) => onChange(overlay, drawing.id),
      onRightClick: ({ preventDefault }) => {
        preventDefault?.();
        onDelete(drawing.id);
      },
    });
  }
}

export const TIMEFRAME_OPTIONS: { key: KlineTimeframeV4; label: string; short: string }[] = [
  { key: 'month', label: '月K', short: '月K' },
  { key: 'week', label: '周K', short: '周K' },
  { key: 'day', label: '日K (500日)', short: '日K' },
  { key: '60m', label: '60分钟', short: '60分' },
  { key: '30m', label: '30分钟', short: '30分' },
  { key: '15m', label: '15分钟', short: '15分' },
  { key: '5m', label: '5分钟', short: '5分' },
  { key: '1m', label: '1分钟', short: '1分' },
];

type CrosshairDisplayMode = 'normal' | 'follow' | 'off';

type DrawToolId =
  | 'none'
  | 'trendline'
  | 'rayLine'
  | 'hline'
  | 'parallelStraightLine'
  | 'fibonacciLine'
  | 'measureRuler';

interface InteractiveKlineChartProps<TF extends KlineTimeframeV4 = KlineTimeframeV4> {
  secid?: string;
  title?: string;
  klines: DailyKlinePoint[];
  timeframe: TF;
  onChangeTimeframe?: (tf: TF) => void;
  asOfDate?: string | null;
  loadingTimeframe?: boolean;
  currencySymbol?: string;
  // 6流派支撑压力位与筹码峰叠加
  resistances?: SupportResistanceLevel[];
  supports?: SupportResistanceLevel[];
  poc?: number | null;
  volumeProfileBins?: VolumeProfileBin[];
  turtleStop2N?: number | null;
  // 三大趋势线流派叠加
  trendlines?: TrendlineAnalysis | null;
  // 实盘/模拟交易 B/S 买卖点标记与成本/止损线
  tradeMarkers?: SymbolTradeMarkers | null;
  // 持久化自定义画线与突破预警
  initialDrawings?: ChartDrawing[];
  initialDrawingAlerts?: ChartDrawingAlert[];
  initialDrawingsVersion?: number;
  drawingsDataReady?: boolean;
  // Bot 盯盘快捷价格预警线（悬停价格轴 + 一键添加，右键/点击移除）
  botPriceAlerts?: { id: string; price: number; condition: 'price_above' | 'price_below'; note?: string }[];
  onAddBotPriceAlert?: (price: number, condition: 'price_above' | 'price_below') => void;
  onDeleteBotPriceAlert?: (id: string) => void;
  onToast?: (msg: string) => void;
  defaultShowSR?: boolean;
  defaultShowVictor?: boolean;
  defaultShowDemark?: boolean;
  defaultShowRegression?: boolean;
  compact?: boolean;
  compactToolbar?: boolean;
  height?: number;
  fillHeight?: boolean;
  hideFullscreenBtn?: boolean;
  onRequestFullscreen?: () => void;
  isActive?: boolean;
  onDrawingsChange?: (drawings: ChartDrawing[]) => void;
  activeTemplateId?: string | null;
  onSelectTemplate?: (tpl: ChartTemplateConfig | null) => void;
  onOpenEntity?: (ref: EntityRef) => void;
}

const ACTIVE_LIVE_STRATEGY_STORAGE_KEY = 'srw_active_live_strategy_id_v1';

interface LiveStrategySignalPoint {
  date: string;
  barIndex: number;
  side: 'BUY' | 'SELL';
  price: number;
  reason: string;
  strategyId: string;
  strategyName: string;
}

interface PublishedStrategyOption {
  id: string;
  name: string;
  builtinPreset?: boolean;
  metricsSummary?: { totalReturnPct?: number; winRatePct?: number } | null;
}

let cachedPublishedStrategies: PublishedStrategyOption[] | null = null;
let publishedStrategiesInFlight: Promise<PublishedStrategyOption[]> | null = null;

async function fetchPublishedStrategyOptions(force = false): Promise<PublishedStrategyOption[]> {
  if (!force && cachedPublishedStrategies) return cachedPublishedStrategies;
  if (!force && publishedStrategiesInFlight) return publishedStrategiesInFlight;
  publishedStrategiesInFlight = api
    .listPublishedStrategies()
    .then((res) => {
      cachedPublishedStrategies = (res.allStrategies || []).map((s: any) => ({
        id: s.id,
        name: s.name,
        builtinPreset: Boolean(s.builtinPreset),
        metricsSummary: s.metricsSummary || null,
      }));
      return cachedPublishedStrategies;
    })
    .catch(() => cachedPublishedStrategies || [])
    .finally(() => {
      publishedStrategiesInFlight = null;
    });
  return publishedStrategiesInFlight;
}

function readStoredActiveStrategyId(): string {
  try {
    return localStorage.getItem(ACTIVE_LIVE_STRATEGY_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

interface ReplaySimTrade {
  barIdx: number;
  date: string;
  side: 'BUY' | 'SELL';
  price: number;
  pnlPct?: number;
}

const SUB_INDICATOR_OPTIONS: { key: SubIndicatorKey; label: string }[] = [
  { key: 'VOL', label: 'VOL' },
  { key: 'MACD', label: 'MACD' },
  { key: 'KDJ', label: 'KDJ' },
  { key: 'RSI', label: 'RSI' },
  { key: 'BIAS', label: '乖离' },
  { key: 'TURNOVER', label: '换手' },
];

function periodFromTimeframe(tf: KlineTimeframeV4): Period {
  if (tf === 'month') return { type: 'month', span: 1 };
  if (tf === 'week') return { type: 'week', span: 1 };
  if (tf === '60m') return { type: 'minute', span: 60 };
  if (tf === '30m') return { type: 'minute', span: 30 };
  if (tf === '15m') return { type: 'minute', span: 15 };
  if (tf === '5m') return { type: 'minute', span: 5 };
  if (tf === '1m') return { type: 'minute', span: 1 };
  return { type: 'day', span: 1 };
}

function computeV4CandleCountdown(tf: KlineTimeframeV4): string | null {
  if (tf === '1m' || tf === '15m' || tf === '60m') return computeCandleCountdown(tf);
  if (tf !== '5m' && tf !== '30m') return null;
  const now = new Date();
  const spanMin = tf === '5m' ? 5 : 30;
  const secOfHour = now.getMinutes() * 60 + now.getSeconds();
  const periodSec = spanMin * 60;
  const rem = periodSec - (secOfHour % periodSec);
  const mm = Math.floor(rem / 60);
  const ss = rem % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

interface KlineCanvasCoreProps {
  chartHeight: number;
  bars: ExtendedKLineData[];
  timeframe: KlineTimeframeV4;
  secid?: string;
  currencySymbol: string;
  upColor: string;
  downColor: string;
  mainIndicators: MainIndicatorKey[];
  subIndicators: SubIndicatorKey[];
  indicatorParams: IndicatorParamsMap;
  yAxisScale: YAxisScaleKey;
  magnetMode: OverlayMode;
  activeDrawTool: DrawToolId;
  onDrawToolConsumed: () => void;
  drawingsVisible: boolean;
  crosshairMode: CrosshairDisplayMode;
  showCurrentPriceLine: boolean;
  // Overlay data
  replayActive: boolean;
  effectiveReplayActive?: boolean;
  showSR: boolean;
  showVictor: boolean;
  showDemark: boolean;
  showRegression: boolean;
  showTradeMarkers: boolean;
  resistances: SupportResistanceLevel[];
  supports: SupportResistanceLevel[];
  poc: number | null;
  volumeProfileBins: VolumeProfileBin[];
  turtleStop2N: number | null;
  trendlines: TrendlineAnalysis | null;
  tradeMarkers: SymbolTradeMarkers | null;
  strategySignals: LiveStrategySignalPoint[];
  simTrades: ReplaySimTrade[];
  simPosPrice: number | null;
  persistedDrawings: ChartDrawing[];
  onDrawingCreated: (d: ChartDrawing) => void;
  botPriceAlerts: { id: string; price: number; condition: 'price_above' | 'price_below'; note?: string }[];
  onAddBotPriceAlert?: (price: number, condition: 'price_above' | 'price_below') => void;
  onDeleteBotPriceAlert?: (id: string) => void;
  tooltipShowType: TooltipShowType;
  isActive?: boolean;
  onActivateRuler?: () => void;
  onQuickHlineAtPrice?: (price: number) => void;
  onQuickTimeframe?: (tf: KlineTimeframeV4) => void;
  onCanvasContextMenu?: (pos: { clientX: number; clientY: number; price: number | null }) => void;
  onFreehandChanged: (overlay: Overlay, drawingId?: string) => void;
  onDrawingDeleted: (id: string) => void;
  drawingMutationsDisabled: boolean;
  chartApiRef: React.MutableRefObject<Chart | null>;
}

const KlineCanvasCore: React.FC<KlineCanvasCoreProps> = ({
  chartHeight,
  bars,
  timeframe,
  secid,
  currencySymbol,
  upColor,
  downColor,
  mainIndicators,
  subIndicators,
  indicatorParams,
  yAxisScale,
  magnetMode,
  activeDrawTool,
  onDrawToolConsumed,
  drawingsVisible,
  crosshairMode,
  showCurrentPriceLine,
  replayActive,
  effectiveReplayActive: effectiveReplayProp,
  showSR,
  showVictor,
  showDemark,
  showRegression,
  showTradeMarkers,
  resistances,
  supports,
  poc,
  volumeProfileBins,
  turtleStop2N,
  trendlines,
  tradeMarkers,
  strategySignals,
  simTrades,
  simPosPrice,
  persistedDrawings,
  onDrawingCreated,
  botPriceAlerts,
  onAddBotPriceAlert,
  onDeleteBotPriceAlert,
  tooltipShowType,
  isActive = true,
  onActivateRuler,
  onQuickHlineAtPrice,
  onQuickTimeframe,
  onCanvasContextMenu,
  onFreehandChanged,
  onDrawingDeleted,
  drawingMutationsDisabled,
  chartApiRef,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<Chart | null>(null);
  const barsRef = useRef<ExtendedKLineData[]>(bars);
  const subPaneIdsRef = useRef<Map<SubIndicatorKey, string>>(new Map());
  const onDeleteAlertRef = useRef(onDeleteBotPriceAlert);
  const onDrawingCreatedRef = useRef(onDrawingCreated);
  const onDrawToolConsumedRef = useRef(onDrawToolConsumed);
  const onFreehandChangedRef = useRef(onFreehandChanged);
  const onDrawingDeletedRef = useRef(onDrawingDeleted);
  const hoverAxisPriceRef = useRef<{ y: number; price: number } | null>(null);
  const isPointerInsideRef = useRef<boolean>(false);
  const lastOverlayRightClickAtRef = useRef<number>(0);

  const [hoverAxisPrice, setHoverAxisPrice] = useState<{ y: number; price: number } | null>(null);
  const [chartPalette, setChartPalette] = useState<ChartSurfacePalette>(() => getActiveChartPalette());

  barsRef.current = bars;
  hoverAxisPriceRef.current = hoverAxisPrice;
  onDeleteAlertRef.current = onDeleteBotPriceAlert;
  onDrawingCreatedRef.current = onDrawingCreated;
  onDrawToolConsumedRef.current = onDrawToolConsumed;
  onFreehandChangedRef.current = onFreehandChanged;
  onDrawingDeletedRef.current = onDrawingDeleted;
  const effectiveReplayActive = Boolean(effectiveReplayProp || replayActive);

  // 跟随工作台 4 套全局主题（TV Dark / TV Light / Paper / Midnight），100% 同步画布与网格色板
  useEffect(() => {
    const syncPalette = () => setChartPalette(getActiveChartPalette());
    syncPalette();
    const obs = new MutationObserver(syncPalette);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-ui-theme'] });
    return () => obs.disconnect();
  }, []);

  // TradingView 风格高频看盘快捷键（仅在光标位于图表内且不在输入框时生效：1-5切周期 / Alt+H画水平线）
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isPointerInsideRef.current) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable) {
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'h') {
        const px = hoverAxisPriceRef.current?.price;
        if (px && px > 0 && onQuickHlineAtPrice) {
          e.preventDefault();
          onQuickHlineAtPrice(px);
        }
        return;
      }
      if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && onQuickTimeframe) {
        const tfMap: Record<string, KlineTimeframeV4> = {
          '1': 'week',
          '2': 'day',
          '3': '60m',
          '4': '15m',
          '5': '1m',
          '6': 'month',
          '7': '30m',
          '8': '5m',
        };
        const nextTf = tfMap[e.key];
        if (nextTf) {
          e.preventDefault();
          onQuickTimeframe(nextTf);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, onQuickHlineAtPrice, onQuickTimeframe]);

  // 1. 初始化 klinecharts 实例
  useEffect(() => {
    ensureKlineExtensionsRegistered();
    const el = hostRef.current;
    if (!el) return;

    const chart = init(el, {
      locale: 'zh-CN',
      timezone: 'Asia/Shanghai',
      zoomAnchor: 'cursor',
    });
    if (!chart) return;
    chartRef.current = chart;
    chartApiRef.current = chart;

    // 预留主图顶部留白，避免高点 K 线柱与左上角 OHLC/MA 图例文字重叠
    try {
      chart.overrideYAxis({
        paneId: 'candle_pane',
        gap: { top: 0.24, bottom: 0.1 },
      });
    } catch {
      // ignore if older build
    }

    chart.setDataLoader({
      getBars: ({ type, callback }) => {
        if (type === 'init') {
          callback(barsRef.current, false);
        } else {
          callback([], false);
        }
      },
    });

    // 十字光标变化 -> rAF 节流驱动右侧价格轴快捷 + Bot 价格预警按钮（避免每像素触发 React 重渲染）
    let crossRafId = 0;
    let pendingCross: Crosshair | undefined;
    const flushCross = () => {
      crossRafId = 0;
      const cross = pendingCross;
      if (!cross || cross.y == null || (cross.paneId && cross.paneId !== 'candle_pane')) {
        setHoverAxisPrice((prev) => (prev === null ? prev : null));
        return;
      }
      const pt = chart.convertFromPixel([{ y: cross.y }], { paneId: 'candle_pane' });
      const first = Array.isArray(pt) ? pt[0] : pt;
      const val = Number(first?.value);
      if (Number.isFinite(val) && val > 0) {
        const nextY = Math.round(cross.y);
        const nextPrice = Number(val.toFixed(2));
        setHoverAxisPrice((prev) =>
          prev && Math.round(prev.y) === nextY && prev.price === nextPrice
            ? prev
            : { y: nextY, price: nextPrice }
        );
      } else {
        setHoverAxisPrice((prev) => (prev === null ? prev : null));
      }
    };
    const onCross = (data?: unknown) => {
      pendingCross = data as Crosshair | undefined;
      if (!crossRafId) {
        crossRafId = requestAnimationFrame(flushCross);
      }
    };
    chart.subscribeAction('onCrosshairChange', onCross);

    let rafId = 0;
    let timerId = 0;
    const flushResize = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
      if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
      chart.resize();
    };
    const scheduleResize = () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId) window.clearTimeout(timerId);
      rafId = requestAnimationFrame(flushResize);
      timerId = window.setTimeout(flushResize, 40);
    };

    const ro = new ResizeObserver(scheduleResize);
    ro.observe(el);
    window.addEventListener('resize', scheduleResize);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        scheduleResize();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            scheduleResize();
          }
        },
        { threshold: 0 }
      );
      io.observe(el);
    }

    return () => {
      if (crossRafId) cancelAnimationFrame(crossRafId);
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId) window.clearTimeout(timerId);
      ro.disconnect();
      window.removeEventListener('resize', scheduleResize);
      document.removeEventListener('visibilitychange', onVisibility);
      io?.disconnect();
      chart.unsubscribeAction('onCrosshairChange', onCross);
      chartRef.current = null;
      chartApiRef.current = null;
      subPaneIdsRef.current.clear();
      dispose(el);
    };
  }, [chartApiRef]);

  useEffect(() => {
    if (!isActive) return;
    const chart = chartRef.current;
    const el = hostRef.current;
    if (!chart || !el) return;
    let raf1 = 0;
    let raf2 = 0;
    let timerId = 0;
    const runResize = () => {
      if (raf1) {
        cancelAnimationFrame(raf1);
        raf1 = 0;
      }
      if (raf2) {
        cancelAnimationFrame(raf2);
        raf2 = 0;
      }
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        chart.resize();
      }
    };
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(runResize);
    });
    timerId = window.setTimeout(runResize, 60);
    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (timerId) window.clearTimeout(timerId);
    };
  }, [isActive, chartHeight]);

  // 2. 应用 4 套主题画布色板 + 涨跌色 + TradingView 单根 K 线悬停涨跌幅/涨跌额/振幅/换手图例
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const gridCol = chartPalette.gridColor;
    const textCol = chartPalette.axisText;
    const axisBorder = chartPalette.axisBorder;
    const crossCol = chartPalette.crosshairLine;
    const tooltipBg = chartPalette.tooltipBg;
    const tooltipBorder = chartPalette.tooltipBorder;
    const tooltipText = chartPalette.tooltipText;
    const tooltipMuted = chartPalette.tooltipMuted;

    const fmtCompactNum = (v: number | undefined | null) => {
      if (v == null || !Number.isFinite(v)) return '--';
      const abs = Math.abs(v);
      if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
      if (abs >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
      return v.toFixed(0);
    };

    const legendTemplate = (data: { prev?: ExtendedKLineData | null; current?: ExtendedKLineData | null }): TooltipLegend[] => {
      const cur = data?.current as ExtendedKLineData | null | undefined;
      if (!cur) return [];
      const prev = data?.prev as ExtendedKLineData | null | undefined;
      const prec = cur.close >= 1 ? 2 : 4;
      const refPrevClose = prev && Number.isFinite(prev.close) && prev.close > 0 ? prev.close : null;
      const chgAmt = refPrevClose != null ? cur.close - refPrevClose : cur.close - cur.open;
      const chgPct =
        cur.pct != null && Number.isFinite(cur.pct)
          ? cur.pct
          : refPrevClose != null
          ? ((cur.close - refPrevClose) / refPrevClose) * 100
          : cur.open > 0
          ? ((cur.close - cur.open) / cur.open) * 100
          : 0;
      const ampBase = refPrevClose ?? (cur.open > 0 ? cur.open : null);
      const ampPct = ampBase ? ((cur.high - cur.low) / ampBase) * 100 : null;
      const chgCol = chgPct > 0 ? upColor : chgPct < 0 ? downColor : tooltipMuted;
      const sign = chgPct > 0 ? '+' : '';
      const amtSign = chgAmt > 0 ? '+' : '';
      const timeLabel = cur.dateStr || new Date(cur.timestamp).toISOString().slice(0, 10);

      const items: TooltipLegend[] = [
        { title: '', value: { text: timeLabel, color: tooltipMuted } },
        { title: { text: '开 ', color: tooltipMuted }, value: { text: cur.open.toFixed(prec), color: tooltipText } },
        { title: { text: '高 ', color: tooltipMuted }, value: { text: cur.high.toFixed(prec), color: tooltipText } },
        { title: { text: '低 ', color: tooltipMuted }, value: { text: cur.low.toFixed(prec), color: tooltipText } },
        { title: { text: '收 ', color: tooltipMuted }, value: { text: cur.close.toFixed(prec), color: chgCol } },
        {
          title: { text: '涨跌 ', color: tooltipMuted },
          value: { text: `${sign}${chgPct.toFixed(2)}% (${amtSign}${chgAmt.toFixed(prec)})`, color: chgCol },
        },
      ];
      if (ampPct != null && Number.isFinite(ampPct)) {
        items.push({ title: { text: '振幅 ', color: tooltipMuted }, value: { text: `${ampPct.toFixed(2)}%`, color: tooltipText } });
      }
      if (cur.volume != null && Number.isFinite(cur.volume)) {
        items.push({ title: { text: '量 ', color: tooltipMuted }, value: { text: fmtCompactNum(cur.volume), color: tooltipMuted } });
      }
      if (cur.turnover != null && Number.isFinite(cur.turnover) && cur.turnover > 0) {
        items.push({ title: { text: '额 ', color: tooltipMuted }, value: { text: fmtCompactNum(cur.turnover), color: tooltipMuted } });
      }
      if (cur.turnoverRate != null && Number.isFinite(cur.turnoverRate)) {
        items.push({ title: { text: '换手 ', color: tooltipMuted }, value: { text: `${cur.turnoverRate.toFixed(2)}%`, color: tooltipMuted } });
      }
      return items;
    };

    chart.setStyles({
      grid: {
        show: true,
        horizontal: { show: true, size: 1, color: gridCol, style: 'dashed', dashedValue: [2, 3] },
        vertical: { show: true, size: 1, color: gridCol, style: 'dashed', dashedValue: [2, 3] },
      },
      candle: {
        type: 'candle_solid',
        bar: {
          compareRule: 'current_open',
          upColor,
          downColor,
          noChangeColor: '#94a3b8',
          upBorderColor: upColor,
          downBorderColor: downColor,
          noChangeBorderColor: '#94a3b8',
          upWickColor: upColor,
          downWickColor: downColor,
          noChangeWickColor: '#94a3b8',
        },
        priceMark: {
          show: true,
          high: { show: true, color: textCol, textSize: 10 },
          low: { show: true, color: textCol, textSize: 10 },
          last: {
            show: showCurrentPriceLine,
            upColor,
            downColor,
            noChangeColor: '#94a3b8',
            line: { show: showCurrentPriceLine, style: 'dashed', dashedValue: [4, 3], size: 1 },
            text: { show: showCurrentPriceLine, size: 11, color: '#ffffff', weight: '700' },
          },
        },
        tooltip: {
          showRule: crosshairMode === 'off' ? 'none' : 'always',
          showType: crosshairMode === 'follow' ? 'rect' : tooltipShowType,
          rect: {
            color: tooltipBg,
            borderColor: tooltipBorder,
            borderSize: 1,
            borderRadius: 6,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 6,
            paddingBottom: 6,
          },
          legend: {
            size: 11.5,
            color: tooltipText,
            family: 'ui-monospace, Consolas, monospace',
            template: legendTemplate as any,
          },
        },
      },
      indicator: {
        ohlc: { upColor, downColor, noChangeColor: '#94a3b8' },
        bars: [
          { style: 'fill', borderStyle: 'solid', borderSize: 1, borderDashedValue: [2, 2], upColor: `${upColor}b0`, downColor: `${downColor}b0`, noChangeColor: '#64748b' },
        ],
        lines: [
          { style: 'solid', smooth: false, size: 1.25, dashedValue: [2, 2], color: '#f59e0b' },
          { style: 'solid', smooth: false, size: 1.25, dashedValue: [2, 2], color: '#38bdf8' },
          { style: 'solid', smooth: false, size: 1.25, dashedValue: [2, 2], color: '#a78bfa' },
          { style: 'solid', smooth: false, size: 1.2, dashedValue: [2, 2], color: '#ec4899' },
        ],
        tooltip: {
          showRule: 'always',
          showType: 'standard',
          title: { show: true, showName: true, showParams: true, color: textCol, size: 10.5 },
          legend: { size: 10.5, color: textCol, family: 'ui-monospace, Consolas, monospace' },
        },
      },
      xAxis: {
        axisLine: { color: axisBorder },
        tickLine: { color: axisBorder },
        tickText: { color: textCol, size: 10.5, family: 'ui-monospace, Consolas, monospace' },
      },
      yAxis: {
        axisLine: { color: axisBorder },
        tickLine: { color: axisBorder },
        tickText: { color: textCol, size: 10.5, family: 'ui-monospace, Consolas, monospace' },
      },
      separator: { size: 1, color: chartPalette.separatorColor, fill: true, activeBackgroundColor: 'rgba(41, 98, 255, 0.25)' },
      crosshair: {
        show: crosshairMode !== 'off',
        horizontal: {
          show: crosshairMode !== 'off',
          line: { show: true, style: 'dashed', dashedValue: [3, 2], size: 1, color: crossCol },
          text: { show: true, size: 10.5, color: chartPalette.crosshairLabelText, backgroundColor: chartPalette.crosshairLabelBg, family: 'ui-monospace, Consolas, monospace' },
        },
        vertical: {
          show: crosshairMode !== 'off',
          line: { show: true, style: 'dashed', dashedValue: [3, 2], size: 1, color: crossCol },
          text: { show: true, size: 10.5, color: chartPalette.crosshairLabelText, backgroundColor: chartPalette.crosshairLabelBg, family: 'ui-monospace, Consolas, monospace' },
        },
      },
    });
  }, [chartPalette, upColor, downColor, tooltipShowType, crosshairMode, showCurrentPriceLine]);

  // 3. 同步数据、标的与周期（盲测回放时严格仅喂入 effectiveKlines，绝无未来函数）
  const dataSig = `${secid || ''}|${timeframe}|${bars.length}|${bars[0]?.timestamp || 0}|${bars[bars.length - 1]?.timestamp || 0}|${bars[bars.length - 1]?.close || 0}`;
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const samplePrice = bars[bars.length - 1]?.close ?? 10;
    const pricePrecision = samplePrice >= 1000 ? 2 : samplePrice >= 1 ? 2 : 4;
    chart.setSymbol({
      ticker: secid || 'SYMBOL',
      pricePrecision,
      volumePrecision: 0,
    });
    chart.setPeriod(periodFromTimeframe(timeframe));
    chart.resetData();
  }, [dataSig, secid, timeframe, bars]);

  // 4. 同步 Y 轴坐标模式（普通 / 对数 / 百分比）
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.overrideYAxis({ paneId: 'candle_pane', name: yAxisScale });
  }, [yAxisScale]);

  // 5. 同步主图指标（支持 MA / EMA / BOLL 多指标同显或 NONE 清空）
  const mainKeySig = mainIndicators.join(',');
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const name of ['MA', 'EMA', 'BOLL'] as const) {
      chart.removeIndicator({ paneId: 'candle_pane', name });
    }
    for (const name of mainIndicators) {
      if (name === 'NONE') continue;
      chart.createIndicator(
        {
          name,
          paneId: 'candle_pane',
          calcParams: indicatorParams[name] || DEFAULT_INDICATOR_PARAMS[name],
        },
        true
      );
    }
  }, [mainKeySig, indicatorParams]);

  // 6. 同步 1–3 个副图指标（VOL / MACD / KDJ / RSI / BIAS / TURNOVER）与高度
  const subKeySig = subIndicators.join(',');
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    // 移除不再开启的副图
    for (const [key, paneId] of Array.from(subPaneIdsRef.current.entries())) {
      if (!subIndicators.includes(key)) {
        chart.removeIndicator({ paneId, name: key });
        subPaneIdsRef.current.delete(key);
      }
    }
    // 新增或更新已开启的副图
    const subH = subIndicators.length >= 3 ? 72 : subIndicators.length === 2 ? 84 : 90;
    for (const key of subIndicators) {
      const params = indicatorParams[key] || DEFAULT_INDICATOR_PARAMS[key];
      const existingPaneId = subPaneIdsRef.current.get(key);
      if (existingPaneId) {
        chart.overrideIndicator({ name: key, paneId: existingPaneId, calcParams: params });
        chart.setPaneOptions({ id: existingPaneId, height: subH });
      } else {
        const paneId = chart.createIndicator({ name: key, calcParams: params }, false);
        if (paneId) {
          subPaneIdsRef.current.set(key, paneId);
          chart.setPaneOptions({ id: paneId, height: subH, minHeight: 54 });
        }
      }
    }
    chart.resize();
  }, [subKeySig, subIndicators, indicatorParams]);

  // 7. 高度变化时触发 resize
  useEffect(() => {
    chartRef.current?.resize();
  }, [chartHeight]);

  // 8. 同步所有业务叠加图层（6流派S/R、筹码峰、三大趋势线、交易账本B/S、盲测B/S、持久化画线、Bot价格预警线）
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || bars.length === 0) return;

    chart.removeOverlay({ groupId: 'srw_managed' });
    chart.removeOverlay({ groupId: MANAGED_DRAWINGS });

    const lastBar = bars[bars.length - 1];
    const dateToBar = new Map<string, ExtendedKLineData>();
    bars.forEach((b) => {
      dateToBar.set(b.dateStr, b);
      const d10 = b.dateStr.slice(0, 10);
      if (!dateToBar.has(d10)) dateToBar.set(d10, b);
    });
    const barByIdx = (idx: number) => bars[Math.max(0, Math.min(bars.length - 1, idx))];

    // 8A. 筹码分布直方图 + 6流派支撑/压力位 + POC + 海龟2N止损（盲测模式自动屏蔽防未来泄露）
    if (!replayActive && showSR) {
      if (volumeProfileBins.length > 0) {
        chart.createOverlay({
          name: 'volumeProfileOverlay',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          zLevel: -2,
          points: [{ timestamp: lastBar.timestamp, value: lastBar.close }],
          extendData: { bins: volumeProfileBins, poc },
        });
      }
      resistances.slice(0, 3).forEach((lv) => {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: lv.price }],
          extendData: {
            label: `${lv.code} ${currencySymbol}${lv.price.toFixed(2)} (${lv.distPct >= 0 ? '+' : ''}${lv.distPct}%)`,
            color: '#ef4444',
            bgColor: 'rgba(127, 29, 29, 0.85)',
            dashed: lv.strength !== '强共振',
            lineWidth: lv.strength === '强共振' ? 1.5 : 1.0,
          },
        });
      });
      supports.slice(0, 3).forEach((lv) => {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: lv.price }],
          extendData: {
            label: `${lv.code} ${currencySymbol}${lv.price.toFixed(2)} (${lv.distPct >= 0 ? '+' : ''}${lv.distPct}%)`,
            color: '#22c55e',
            bgColor: 'rgba(20, 83, 45, 0.85)',
            dashed: lv.strength !== '强共振',
            lineWidth: lv.strength === '强共振' ? 1.5 : 1.0,
          },
        });
      });
      if (poc != null) {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: poc }],
          extendData: {
            label: `POC筹码峰 ${currencySymbol}${poc.toFixed(2)}`,
            color: '#a78bfa',
            bgColor: 'rgba(76, 29, 149, 0.85)',
            dashed: true,
            lineWidth: 1.4,
          },
        });
      }
      if (turtleStop2N != null) {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: turtleStop2N }],
          extendData: {
            label: `2N止损 ${currencySymbol}${turtleStop2N.toFixed(2)}`,
            color: '#f59e0b',
            bgColor: 'rgba(120, 53, 15, 0.85)',
            dashed: true,
            lineWidth: 1.1,
            align: 'left',
          },
        });
      }
    }

    // 8B. 三大流派趋势线（Victor 1-2-3 / DeMark TD / Linear Regression ±2σ）
    if (!replayActive && trendlines) {
      const addSeg = (seg: any, color: string, dashed: boolean) => {
        if (!seg) return;
        const b1 = dateToBar.get(seg.date1) || barByIdx(seg.x1);
        const b2 = dateToBar.get(seg.date2) || barByIdx(seg.x2);
        if (!b1 || !b2 || b1.timestamp === b2.timestamp) return;
        chart.createOverlay({
          name: 'schoolTrendOverlay',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [
            { timestamp: b1.timestamp, value: seg.y1 },
            { timestamp: b2.timestamp, value: seg.y2 },
          ],
          extendData: { label: seg.label, color, dashed, extendRight: true, lineWidth: 1.8 },
        });
      };
      if (showVictor && trendlines.victor) {
        addSeg(trendlines.victor.downLine, '#f43f5e', false);
        addSeg(trendlines.victor.upLine, '#10b981', false);
      }
      if (showDemark && trendlines.demark) {
        addSeg(trendlines.demark.supplyLine, '#f59e0b', true);
        addSeg(trendlines.demark.demandLine, '#14b8a6', true);
        addSeg(trendlines.demark.lowerChannel, '#14b8a6', true);
      }
      if (showRegression && trendlines.regressionChannel) {
        const reg = trendlines.regressionChannel;
        const b1 = dateToBar.get(reg.startDate) || barByIdx(reg.startX);
        const b2 = dateToBar.get(reg.endDate) || barByIdx(reg.endX);
        if (b1 && b2 && b1.timestamp !== b2.timestamp) {
          chart.createOverlay({
            name: 'regressionChannelOverlay',
            groupId: 'srw_managed',
            paneId: 'candle_pane',
            lock: true,
            zLevel: -1,
            points: [
              { timestamp: b1.timestamp, value: reg.startMid },
              { timestamp: b2.timestamp, value: reg.endMid },
            ],
            extendData: {
              startUpper: reg.startUpper,
              endUpper: reg.endUpper,
              startMid: reg.startMid,
              endMid: reg.endMid,
              startLower: reg.startLower,
              endLower: reg.endLower,
              color: '#6366f1',
            },
          });
        }
      }
    }

    // 8C. 实盘交易账本 B/S 买卖点 + 成本线 + 预设硬止损线
    if (!replayActive && showTradeMarkers && tradeMarkers) {
      if (tradeMarkers.avgCostPrice != null) {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: tradeMarkers.avgCostPrice }],
          extendData: {
            label: `持仓成本 ${currencySymbol}${tradeMarkers.avgCostPrice.toLocaleString(undefined, { maximumFractionDigits: 6 })} (${tradeMarkers.holdingQty}股)`,
            color: '#14b8a6',
            bgColor: 'rgba(15, 118, 110, 0.88)',
            dashed: true,
            lineWidth: 1.4,
            align: 'left',
          },
        });
      }
      if (tradeMarkers.stopLossPrice != null) {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: tradeMarkers.stopLossPrice }],
          extendData: {
            label: `预设硬止损 ${currencySymbol}${tradeMarkers.stopLossPrice.toFixed(2)}`,
            color: '#fb7185',
            bgColor: 'rgba(136, 19, 55, 0.88)',
            dashed: true,
            lineWidth: 1.4,
            align: 'left',
          },
        });
      }
      for (const m of tradeMarkers.markers || []) {
        const b = dateToBar.get(m.date) || dateToBar.get(m.date.slice(0, 10));
        if (!b) continue;
        chart.createOverlay({
          name: 'tradeBsMarker',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: b.timestamp, value: m.side === 'BUY' ? b.low : b.high }],
          extendData: { side: m.side, isSim: m.accountType === 'sim', label: `${currencySymbol}${m.price}` },
        });
      }
    }

    // 8C-2. 量化策略实时提取 B/S 信号点（全市场任意标的/周期通用叠加）
    if (!replayActive && showTradeMarkers && strategySignals.length > 0) {
      for (const sig of strategySignals) {
        const b = dateToBar.get(sig.date) || dateToBar.get(sig.date.slice(0, 10)) || barByIdx(sig.barIndex);
        if (!b) continue;
        chart.createOverlay({
          name: 'strategyBsMarker',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: b.timestamp, value: sig.side === 'BUY' ? b.low : b.high }],
          extendData: { side: sig.side, reason: sig.reason },
        });
      }
    }

    // 8D. 盲测回放模拟持仓成本线与模拟 B/S 买卖点
    if (replayActive) {
      if (simPosPrice != null) {
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: simPosPrice }],
          extendData: {
            label: `模拟买入价 ${currencySymbol}${simPosPrice.toFixed(2)}`,
            color: '#ef4444',
            bgColor: 'rgba(127, 29, 29, 0.9)',
            dashed: true,
            lineWidth: 1.5,
            align: 'left',
          },
        });
      }
      for (const sm of simTrades) {
        const b = barByIdx(sm.barIdx);
        if (!b) continue;
        chart.createOverlay({
          name: 'tradeBsMarker',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: b.timestamp, value: sm.side === 'BUY' ? b.low : b.high }],
          extendData: { side: sm.side, isSim: true },
        });
      }
    }

    // 8E. 持久化用户自定义画线（hline + trendline）
    if (!effectiveReplayActive && drawingsVisible) {
      const indexByTimestamp = new Map(bars.map((bar, index) => [bar.timestamp, index]));
      for (const d of persistedDrawings) {
        if (d.type === 'hline' && d.price != null) {
          chart.createOverlay({
            id: drawingOverlayId(d.id),
            name: 'srLevelLine',
            groupId: MANAGED_DRAWINGS,
            paneId: 'candle_pane',
            lock: true,
            onRightClick: ({ preventDefault }) => {
              preventDefault?.();
              lastOverlayRightClickAtRef.current = Date.now();
              onDrawingDeletedRef.current(d.id);
            },
            points: [{ timestamp: lastBar.timestamp, value: d.price }],
            extendData: {
              label: `★ ${d.label || `预警线 ${d.price}`}`,
              color: d.color || '#f59e0b',
              bgColor: 'rgba(120, 53, 15, 0.88)',
              dashed: true,
              lineWidth: 1.8,
              align: 'left',
            },
          });
        } else if (d.type === 'trendline') {
          let trendPoints: { timestamp: number; value: number; dataIndex?: number }[] = [];
          if (Array.isArray(d.points) && d.points.length >= 2) {
            trendPoints = restoreDrawingPoints(d.points.slice(0, 2), indexByTimestamp, bars, timeframe);
          } else if (d.date1 && d.date2 && d.price1 != null && d.price2 != null) {
            const b1 = dateToBar.get(d.date1) || dateToBar.get(d.date1.slice(0, 10));
            const b2 = dateToBar.get(d.date2) || dateToBar.get(d.date2.slice(0, 10));
            if (b1 && b2 && b1.timestamp !== b2.timestamp) {
              trendPoints = [
                { timestamp: b1.timestamp, value: d.price1, dataIndex: indexByTimestamp.get(b1.timestamp) },
                { timestamp: b2.timestamp, value: d.price2, dataIndex: indexByTimestamp.get(b2.timestamp) },
              ];
            }
          }
          if (
            trendPoints.length < 2 ||
            (trendPoints[0].timestamp === trendPoints[1].timestamp && trendPoints[0].dataIndex === trendPoints[1].dataIndex)
          ) {
            continue;
          }
          chart.createOverlay({
            id: drawingOverlayId(d.id),
            name: 'schoolTrendOverlay',
            groupId: MANAGED_DRAWINGS,
            paneId: 'candle_pane',
            lock: true,
            onRightClick: ({ preventDefault }) => {
              preventDefault?.();
              lastOverlayRightClickAtRef.current = Date.now();
              onDrawingDeletedRef.current(d.id);
            },
            points: trendPoints,
            extendData: {
              label: `★ ${d.label || '手绘趋势线'}`,
              color: d.color || '#3b82f6',
              dashed: false,
              extendRight: d.extendRight !== false,
              lineWidth: 2.1,
            },
          });
        }
      }
    }

    // 8F. Bot 盯盘快捷价格预警线（支持右键删除）
    if (!effectiveReplayActive) {
      for (const al of botPriceAlerts) {
        const col = al.condition === 'price_above' ? '#f59e0b' : '#38bdf8';
        chart.createOverlay({
          name: 'srLevelLine',
          groupId: 'srw_managed',
          paneId: 'candle_pane',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: al.price }],
          extendData: {
            label: `🔔 Bot预警 ${al.condition === 'price_above' ? '≥' : '≤'}${al.price.toFixed(2)} (右键删)`,
            color: col,
            bgColor: 'rgba(11, 15, 23, 0.92)',
            dashed: true,
            lineWidth: 1.5,
            align: 'left',
            alertId: al.id,
          },
          onRightClick: () => {
            lastOverlayRightClickAtRef.current = Date.now();
            onDeleteAlertRef.current?.(al.id);
          },
        });
      }
    }
  }, [
    bars,
    timeframe,
    replayActive,
    effectiveReplayActive,
    showSR,
    showVictor,
    showDemark,
    showRegression,
    showTradeMarkers,
    resistances,
    supports,
    poc,
    volumeProfileBins,
    turtleStop2N,
    trendlines,
    tradeMarkers,
    strategySignals,
    simTrades,
    simPosPrice,
    persistedDrawings,
    drawingsVisible,
    botPriceAlerts,
    currencySymbol,
  ]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    reconcileFreehandOverlays(chart, drawingsVisible && !effectiveReplayActive ? persistedDrawings : EMPTY_DRAWINGS,
      bars, magnetMode, drawingMutationsDisabled,
      (overlay, id) => onFreehandChangedRef.current(overlay, id),
      (id) => {
        lastOverlayRightClickAtRef.current = Date.now();
        onDrawingDeletedRef.current(id);
      },
      timeframe);
  }, [bars, timeframe, drawingsVisible, effectiveReplayActive, persistedDrawings, magnetMode, drawingMutationsDisabled]);

  // 9. 响应左侧竖排专业画线工具栏激活（含持久化 trendline/hline 与原生射线/平行通道/斐波那契/测距尺）
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.removeOverlay({ groupId: TEMP_FREEHAND });
    chart.removeOverlay({ groupId: TEMP_STRUCTURED });
    if (activeDrawTool === 'none' || drawingMutationsDisabled) return;

    const resolveAnchorPoint = (pt: { dataIndex?: number; timestamp?: number; value?: number }) => {
      const list = barsRef.current;
      if (!list.length || pt.value == null || !Number.isFinite(Number(pt.value))) return null;
      const value = Number(Number(pt.value).toFixed(2));
      const lastIdx = list.length - 1;
      const lastBar = list[lastIdx];
      const firstBar = list[0];
      const stepMs = inferBarStepMs(list, timeframe);
      if (pt.dataIndex != null && Number.isInteger(pt.dataIndex) && pt.dataIndex >= 0 && pt.dataIndex < list.length) {
        const hit = list[pt.dataIndex];
        return { dateStr: hit.dateStr, timestamp: hit.timestamp, dataIndex: pt.dataIndex, value };
      }
      if (pt.timestamp != null && Number.isFinite(pt.timestamp)) {
        const hitIdx = list.findIndex((b) => b.timestamp === pt.timestamp);
        if (hitIdx >= 0) {
          return { dateStr: list[hitIdx].dateStr, timestamp: list[hitIdx].timestamp, dataIndex: hitIdx, value };
        }
        if (pt.timestamp > lastBar.timestamp) {
          const offset = Math.max(1, Math.round((pt.timestamp - lastBar.timestamp) / stepMs));
          const dataIndex =
            pt.dataIndex != null && Number.isFinite(pt.dataIndex) && pt.dataIndex > lastIdx
              ? Math.round(pt.dataIndex)
              : lastIdx + offset;
          return {
            dateStr: formatExtrapolatedBarDate(pt.timestamp, timeframe),
            timestamp: pt.timestamp,
            dataIndex,
            value,
          };
        }
        if (pt.timestamp < firstBar.timestamp) {
          const offset = Math.max(1, Math.round((firstBar.timestamp - pt.timestamp) / stepMs));
          const dataIndex =
            pt.dataIndex != null && Number.isFinite(pt.dataIndex) && pt.dataIndex < 0
              ? Math.round(pt.dataIndex)
              : -offset;
          return {
            dateStr: formatExtrapolatedBarDate(pt.timestamp, timeframe),
            timestamp: pt.timestamp,
            dataIndex,
            value,
          };
        }
      }
      if (pt.dataIndex != null && Number.isFinite(pt.dataIndex)) {
        const roundedIdx = Math.round(pt.dataIndex);
        if (roundedIdx > lastIdx) {
          const ts = lastBar.timestamp + (roundedIdx - lastIdx) * stepMs;
          return {
            dateStr: formatExtrapolatedBarDate(ts, timeframe),
            timestamp: ts,
            dataIndex: roundedIdx,
            value,
          };
        }
        if (roundedIdx < 0) {
          const ts = firstBar.timestamp + roundedIdx * stepMs;
          return {
            dateStr: formatExtrapolatedBarDate(ts, timeframe),
            timestamp: ts,
            dataIndex: roundedIdx,
            value,
          };
        }
      }
      return { dateStr: lastBar.dateStr, timestamp: lastBar.timestamp, dataIndex: lastIdx, value };
    };

    if (activeDrawTool === 'hline') {
      chart.createOverlay({
        name: 'horizontalStraightLine',
        groupId: TEMP_STRUCTURED,
        paneId: 'candle_pane',
        mode: magnetMode,
        onDrawEnd: (ev) => {
          const p = ev.overlay.points[0];
          if (p?.value != null) {
            const price = Number(Number(p.value).toFixed(2));
            chart.removeOverlay({ id: ev.overlay.id });
            onDrawingCreatedRef.current({
              id: newDrawingId(),
              type: 'hline',
              label: `预警线 ${price}`,
              color: '#f59e0b',
              price,
              alertEnabled: true,
              createdAt: new Date().toISOString(),
            });
          }
          onDrawToolConsumedRef.current();
        },
      });
      return;
    }

    if (activeDrawTool === 'trendline') {
      chart.createOverlay({
        name: 'rayLine',
        groupId: TEMP_STRUCTURED,
        paneId: 'candle_pane',
        mode: magnetMode,
        onDrawEnd: (ev) => {
          const pts = ev.overlay.points;
          if (pts.length >= 2) {
            const a1 = resolveAnchorPoint(pts[0]);
            const a2 = resolveAnchorPoint(pts[1]);
            chart.removeOverlay({ id: ev.overlay.id });
            const distinct =
              a1 &&
              a2 &&
              (a1.dataIndex !== a2.dataIndex || a1.timestamp !== a2.timestamp || a1.dateStr !== a2.dateStr);
            if (distinct && a1 && a2) {
              // Preserve original start -> end direction so right-to-left trend rays never flip 180°
              onDrawingCreatedRef.current({
                id: newDrawingId(),
                type: 'trendline',
                label: '手绘趋势线',
                color: '#3b82f6',
                date1: a1.dateStr,
                price1: a1.value,
                date2: a2.dateStr,
                price2: a2.value,
                points: [
                  { timestamp: a1.timestamp, value: a1.value, dataIndex: a1.dataIndex },
                  { timestamp: a2.timestamp, value: a2.value, dataIndex: a2.dataIndex },
                ],
                extendRight: true,
                alertEnabled: true,
                createdAt: new Date().toISOString(),
              });
            }
          }
          onDrawToolConsumedRef.current();
        },
      });
      return;
    }

    // 射线 / 平行通道 / 斐波那契回撤 / 测距尺（直接交由 klinecharts 原生交互与磁吸管理）
    chart.createOverlay({
      name: activeDrawTool,
      groupId: TEMP_FREEHAND,
      paneId: 'candle_pane',
      mode: magnetMode,
      onDrawEnd: ({ overlay }) => {
        chart.removeOverlay({ id: overlay.id });
        onDrawToolConsumedRef.current();
        onFreehandChangedRef.current(overlay);
      },
      onRightClick: () => onDrawToolConsumedRef.current(),
    });
  }, [activeDrawTool, magnetMode, drawingMutationsDisabled, timeframe]);

  // 10. 显隐用户自由画线（user_free）
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const freeOverlays = chart.getOverlays({ groupId: TEMP_FREEHAND });
    freeOverlays.forEach((ov) => {
      chart.overrideOverlay({ id: ov.id, visible: drawingsVisible });
    });
  }, [drawingsVisible]);

  const lastClose = bars[bars.length - 1]?.close ?? null;

  return (
    <div
      style={{ position: 'relative', flex: 1, minWidth: 0, height: chartHeight, overflow: 'hidden' }}
      onMouseEnter={() => {
        isPointerInsideRef.current = true;
      }}
      onMouseLeave={() => {
        isPointerInsideRef.current = false;
      }}
    >
      <div
        ref={hostRef}
        style={{
          width: '100%',
          height: '100%',
          background: chartPalette.canvasBg,
          borderRadius: 6,
          overflow: 'hidden',
        }}
        onMouseDown={(e) => {
          if (e.shiftKey && !replayActive && activeDrawTool === 'none' && onActivateRuler) {
            onActivateRuler();
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (Date.now() - lastOverlayRightClickAtRef.current < 200) return;
          const el = hostRef.current;
          const chart = chartRef.current;
          let clickPrice: number | null = hoverAxisPriceRef.current?.price ?? null;
          if (el && chart) {
            const rect = el.getBoundingClientRect();
            const pt = chart.convertFromPixel([{ y: e.clientY - rect.top }], { paneId: 'candle_pane' });
            const first = Array.isArray(pt) ? pt[0] : pt;
            const val = Number(first?.value);
            if (Number.isFinite(val) && val > 0) {
              clickPrice = Number(val.toFixed(2));
            }
          }
          onCanvasContextMenu?.({
            clientX: e.clientX,
            clientY: e.clientY,
            price: clickPrice,
          });
        }}
        onDoubleClick={() => {
          // 双击画布或价格轴：自动复位自适应缩放与最新 K 线
          try {
            chartRef.current?.overrideYAxis({ paneId: 'candle_pane', gap: { top: 0.24, bottom: 0.1 } });
          } catch {
            // ignore
          }
          chartRef.current?.scrollToRealTime(160);
        }}
      />

      {/* 悬停右侧价格轴快捷 + 创建 Bot 价格预警按钮 */}
      {!effectiveReplayActive && onAddBotPriceAlert && hoverAxisPrice && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (effectiveReplayActive) return;
            const cond = lastClose != null && hoverAxisPrice.price < lastClose ? 'price_below' : 'price_above';
            onAddBotPriceAlert(hoverAxisPrice.price, cond);
          }}
          title={`点击在 ${hoverAxisPrice.price.toFixed(2)} 添加 Bot 盯盘价格预警线`}
          className="mono"
          style={{
            position: 'absolute',
            right: 4,
            top: Math.max(8, Math.min(chartHeight - 36, hoverAxisPrice.y - 11)),
            zIndex: 12,
            border: '1px solid #f59e0b',
            background: '#f59e0b',
            color: '#0b0f17',
            borderRadius: 4,
            padding: '1px 6px',
            fontSize: 10.5,
            fontWeight: 800,
            cursor: 'pointer',
            boxShadow: '0 2px 8px rgba(0,0,0,0.4)',
          }}
        >
          + {hoverAxisPrice.price.toFixed(2)}
        </button>
      )}
    </div>
  );
};

export function InteractiveKlineChart<TF extends KlineTimeframeV4 = KlineTimeframeV4>({
  secid,
  title,
  klines,
  timeframe,
  onChangeTimeframe,
  asOfDate,
  loadingTimeframe = false,
  currencySymbol = '¥',
  resistances = EMPTY_SR_LEVELS,
  supports = EMPTY_SR_LEVELS,
  poc = null,
  volumeProfileBins = EMPTY_VP_BINS,
  turtleStop2N = null,
  trendlines = null,
  tradeMarkers = null,
  initialDrawings = EMPTY_DRAWINGS,
  initialDrawingAlerts = EMPTY_ALERTS,
  initialDrawingsVersion,
  drawingsDataReady,
  botPriceAlerts = EMPTY_BOT_ALERTS,
  onAddBotPriceAlert,
  onDeleteBotPriceAlert,
  onToast,
  defaultShowSR = true,
  defaultShowVictor = true,
  defaultShowDemark = true,
  defaultShowRegression = true,
  compact = false,
  compactToolbar = false,
  height = 360,
  fillHeight = false,
  hideFullscreenBtn = false,
  onRequestFullscreen,
  isActive = true,
  onDrawingsChange,
  activeTemplateId,
  onSelectTemplate,
  onOpenEntity,
}: InteractiveKlineChartProps<TF>) {
  const { upColor, downColor } = useI18n();
  const { asOfDate: replayContextAsOfDate, isReplaying: replayContextIsReplaying } = useReplay();
  const effectiveAsOfDate = asOfDate !== undefined ? asOfDate : replayContextAsOfDate;
  const rawCutoffDate = effectiveAsOfDate ? String(effectiveAsOfDate).trim().replace(/\//g, '-').slice(0, 10) : '';
  const replayCutoffDate = /^\d{4}-\d{2}-\d{2}$/.test(rawCutoffDate) ? rawCutoffDate : '';
  const isReplaying = Boolean(replayContextIsReplaying || replayCutoffDate);
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const replayCutoffDateRef = useRef(replayCutoffDate);
  replayCutoffDateRef.current = replayCutoffDate;
  const chartWorkspaceRef = useRef<string>(readStoredWorkspaceRoot());

  const chartApiRef = useRef<Chart | null>(null);
  const canvasRowRef = useRef<HTMLDivElement | null>(null);
  const fsCanvasRowRef = useRef<HTMLDivElement | null>(null);
  const [measuredH, setMeasuredH] = useState<number>(height);
  const [fsMeasuredH, setFsMeasuredH] = useState<number>(640);

  // 全局历史回溯截断：渲染与计算任何指标前严格过滤掉截面日之后的未来 K 线（非法或空日期一律剔除）
  const truncatedKlines = useMemo(() => {
    if (!replayCutoffDate) return klines;
    return klines.filter((k) => {
      const barDate = String(k?.date || (k as any)?.time || '')
        .trim()
        .replace(/\//g, '-')
        .slice(0, 10);
      return Boolean(barDate) && /^\d{4}-\d{2}-\d{2}$/.test(barDate) && barDate <= replayCutoffDate;
    });
  }, [klines, replayCutoffDate]);

  const effectiveTradeMarkers = useMemo(() => {
    if (!tradeMarkers || !replayCutoffDate) return tradeMarkers;
    return {
      ...tradeMarkers,
      markers: (tradeMarkers.markers || []).filter((m) => {
        const md = String(m?.date || '').trim().replace(/\//g, '-').slice(0, 10);
        return Boolean(md) && /^\d{4}-\d{2}-\d{2}$/.test(md) && md <= replayCutoffDate;
      }),
    };
  }, [tradeMarkers, replayCutoffDate]);

  // -------------------------------------------------------------------------
  // 盲测回放 Bar Replay（严格零未来函数）
  // -------------------------------------------------------------------------
  const [replayActive, setReplayActive] = useState(false);
  const [replayCutIdx, setReplayCutIdx] = useState<number>(0);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replaySpeedMs, setReplaySpeedMs] = useState<number>(650);
  const [simPosPrice, setSimPosPrice] = useState<number | null>(null);
  const [simTrades, setSimTrades] = useState<ReplaySimTrade[]>([]);
  const [simEquity, setSimEquity] = useState<number>(100);
  const [simPeakEquity, setSimPeakEquity] = useState<number>(100);
  const [simMaxDD, setSimMaxDD] = useState<number>(0);
  const [replayStartIdx, setReplayStartIdx] = useState<number>(0);
  const [replaySummary, setReplaySummary] = useState<{
    totalRetPct: number;
    buyHoldPct: number;
    maxDdPct: number;
    tradesCount: number;
    winRatePct: number | null;
  } | null>(null);

  const effectiveKlines = useMemo(() => {
    if (!replayActive) return truncatedKlines;
    const end = Math.max(15, Math.min(truncatedKlines.length - 1, replayCutIdx));
    return truncatedKlines.slice(0, end + 1);
  }, [truncatedKlines, replayActive, replayCutIdx]);

  const bars = useMemo(() => toKLineDataList(effectiveKlines), [effectiveKlines]);

  // -------------------------------------------------------------------------
  // 专业技术分析状态：主图/副图组合、参数记忆、模板预设、坐标、画线工具栏、磁吸
  // -------------------------------------------------------------------------
  const [storedPrefs, setStoredPrefs] = useState(() => loadStoredChartPrefs());
  const chartInstanceIdRef = useRef(`kline-${Math.random().toString(36).slice(2, 10)}`);
  const [availableMethodologyIds, setAvailableMethodologyIds] = useState<Set<string> | null>(
    () => getAvailableMethodologyCardIds()
  );
  const [tooltipShowType, setTooltipShowType] = useState<TooltipShowType>(
    () => (loadStoredChartPrefs().tooltipShowType === 'rect' ? 'rect' : 'standard')
  );
  const [crosshairMode, setCrosshairMode] = useState<CrosshairDisplayMode>('normal');
  const [showCurrentPriceLine, setShowCurrentPriceLine] = useState(true);
  const [mainIndicators, setMainIndicators] = useState<MainIndicatorKey[]>(['MA']);
  const [internalTemplateId, setInternalTemplateId] = useState<string | null>(activeTemplateId ?? null);
  const currentTemplateId = activeTemplateId !== undefined ? activeTemplateId : internalTemplateId;
  const currentTemplateIdRef = useRef<string | null>(currentTemplateId ?? null);
  currentTemplateIdRef.current = currentTemplateId ?? null;
  const onSelectTemplateRef = useRef(onSelectTemplate);
  onSelectTemplateRef.current = onSelectTemplate;
  const primaryMainIndicator: MainIndicatorKey = mainIndicators[0] || 'NONE';
  const mainIndicatorSummaryLabel = mainIndicators.length > 0 ? mainIndicators.join('+') : '裸K';
  const [subIndicators, setSubIndicators] = useState<SubIndicatorKey[]>(['VOL']);
  const [yAxisScale, setYAxisScale] = useState<YAxisScaleKey>('normal');
  const [magnetMode, setMagnetMode] = useState<OverlayMode>('weak_magnet');
  const [activeDrawTool, setActiveDrawTool] = useState<DrawToolId>('none');
  const [drawingsVisible, setDrawingsVisible] = useState(true);
  const [showParamEditor, setShowParamEditor] = useState(false);
  const [expandCompactBar, setExpandCompactBar] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [templateNameDraft, setTemplateNameDraft] = useState('');

  // 画布右键菜单状态（12项高频看盘操作）
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; clickPrice: number | null } | null>(null);
  const [ctxSubPanel, setCtxSubPanel] = useState<'none' | 'timeframe' | 'template' | 'group'>('none');
  const [watchlistGroups, setWatchlistGroups] = useState<WatchlistGroup[]>([]);
  const [loadingGroups, setLoadingGroups] = useState(false);
  const [ctxBusy, setCtxBusy] = useState(false);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!chartWorkspaceRef.current) {
      const stored = readStoredWorkspaceRoot();
      if (stored) chartWorkspaceRef.current = stored;
    }
    if (!secid || isReplaying) return;
    let alive = true;
    v4Api
      .getWatchlistGroups(chartWorkspaceRef.current || undefined)
      .then((res) => {
        if (!alive) return;
        if (!chartWorkspaceRef.current && res?.workspace) {
          chartWorkspaceRef.current = String(res.workspace).trim();
        }
        if (Array.isArray(res?.groups)) {
          setWatchlistGroups(res.groups);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [secid, isReplaying]);

  // 图层叠加开关
  const [showSR, setShowSR] = useState(defaultShowSR && (resistances.length > 0 || supports.length > 0));
  const [showVictor, setShowVictor] = useState(defaultShowVictor);
  const [showDemark, setShowDemark] = useState(defaultShowDemark);
  const [showRegression, setShowRegression] = useState(defaultShowRegression);
  const [showTradeMarkers, setShowTradeMarkers] = useState(true);

  const drawingSecid = secid ?? '';
  const drawingScope = drawingScopeKey(drawingSecid, timeframe);
  const drawingScopeReady = drawingsDataReady ?? !loadingTimeframe;
  const activeScopeRef = useRef('');
  activeScopeRef.current = drawingScopeReady ? drawingScope : '';
  const [drawingSnapshot, setDrawingSnapshot] = useState<ChartDrawingsSnapshot | null>(null);
  const drawingsRef = useRef<ChartDrawingsSnapshot | null>(null);
  const [savingDrawing, setSavingDrawing] = useState(false);
  const savingDrawingRef = useRef(false);
  const [drawingsError, setDrawingsError] = useState<{ scope: string; message: string } | null>(null);
  const currentDrawings = drawingScopeReady && drawingSnapshot?.secid === drawingSecid &&
    drawingSnapshot.timeframe === timeframe ? drawingSnapshot : null;
  const drawings = currentDrawings?.drawings ?? EMPTY_DRAWINGS;
  const parentsAlertsMatch = initialDrawingsVersion === undefined || initialDrawingsVersion === currentDrawings?.version;
  const drawingAlerts = filterDrawingAlerts(
    parentsAlertsMatch ? initialDrawingAlerts : currentDrawings?.alerts ?? EMPTY_ALERTS, drawings
  );
  const effectiveReplayActive = Boolean(replayActive || isReplaying || replayCutoffDate);
  const effectiveReplayActiveRef = useRef(effectiveReplayActive);
  effectiveReplayActiveRef.current = effectiveReplayActive;
  const drawingMutationsDisabled = !currentDrawings || savingDrawing || effectiveReplayActive;

  useEffect(function syncPersistedDrawings() {
    if (!drawingScopeReady) return;
    if (effectiveReplayActive) {
      drawingsRef.current = null;
      setDrawingSnapshot(null);
      setDrawingsError(null);
      setActiveDrawTool('none');
      return;
    }
    let alive = true;
    const apply = (snapshot: ChartDrawingsSnapshot) => {
      if (activeScopeRef.current !== drawingScope || !alive || effectiveReplayActiveRef.current) return;
      const next = rememberDrawingSnapshot(snapshot);
      const current = drawingsRef.current;
      if (current?.secid === next.secid && current.timeframe === next.timeframe && current.version >= next.version) return;
      drawingsRef.current = next;
      setDrawingSnapshot(next);
      setDrawingsError(null);
    };
    const onBus = (event: Event) => {
      if (effectiveReplayActiveRef.current) return;
      const next = readDrawingEvent(event, drawingSecid, timeframe);
      if (next) apply(next);
    };
    window.addEventListener(DRAWINGS_EVENT, onBus);

    if (!drawingSecid || isDrawingVersion(initialDrawingsVersion)) {
      apply({ secid: drawingSecid, timeframe, version: initialDrawingsVersion ?? 0, drawings: initialDrawings, alerts: initialDrawingAlerts });
    }
    if (drawingSecid) {
      void api.getChartDrawings(drawingSecid, timeframe as KlineTimeframe)
        .then((response) => apply(confirmedSnapshot(drawingSecid, timeframe, response)))
        .catch((error: Error) => {
          if (!alive || activeScopeRef.current !== drawingScope || effectiveReplayActiveRef.current) return;
          const current = drawingsRef.current;
          if (current?.secid === drawingSecid && current.timeframe === timeframe) return;
          setDrawingsError({ scope: drawingScope, message: `加载画线失败：${error.message}` });
        });
    }

    return () => {
      alive = false;
      window.removeEventListener(DRAWINGS_EVENT, onBus);
    };
  }, [drawingSecid, timeframe, drawingScope, drawingScopeReady, effectiveReplayActive, initialDrawings, initialDrawingsVersion, initialDrawingAlerts]);

  useEffect(() => {
    if (defaultShowSR && (resistances.length > 0 || supports.length > 0)) {
      setShowSR(true);
    }
  }, [defaultShowSR, resistances.length, supports.length]);

  const baseSeriesSig = `${secid || ''}|${timeframe}|${truncatedKlines.length}|${truncatedKlines[truncatedKlines.length - 1]?.date || ''}|${replayCutoffDate}`;
  useEffect(() => {
    setReplayActive(false);
    setReplayPlaying(false);
    setReplaySummary(null);
    setActiveDrawTool('none');
  }, [baseSeriesSig]);

  useEffect(() => {
    if (!isActive || !replayActive || !replayPlaying) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setReplayCutIdx((prev) => {
        if (prev >= truncatedKlines.length - 1) {
          setReplayPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, replaySpeedMs);
    return () => clearInterval(timer);
  }, [isActive, replayActive, replayPlaying, replaySpeedMs, truncatedKlines.length]);

  const persistDrawings = async (nextList: ChartDrawing[], msg?: string) => {
    if (effectiveReplayActive || effectiveReplayActiveRef.current) return;
    const before = drawingsRef.current;
    if (!before || before.secid !== drawingSecid || before.timeframe !== timeframe ||
        drawingMutationsDisabled || savingDrawingRef.current || activeScopeRef.current !== drawingScope) return;

    const optimistic = { ...before, drawings: nextList };
    drawingsRef.current = optimistic;
    setDrawingSnapshot(optimistic);
    if (!secid) {
      onDrawingsChange?.(nextList);
      if (msg) onToast?.(msg);
      return;
    }

    savingDrawingRef.current = true;
    setSavingDrawing(true);
    setDrawingsError(null);
    const beforeById = new Map(before.drawings.map((drawing) => [drawing.id, drawing]));
    const nextById = new Map(nextList.map((drawing) => [drawing.id, drawing]));
    const additions = nextList.filter((drawing) => !beforeById.has(drawing.id));

    // Serialize edits across charts. Rebase each edit on the latest stored list.
    const save = async () => {
      if (effectiveReplayActiveRef.current) return;
      const latest = confirmedSnapshot(secid, timeframe, await api.getChartDrawings(secid, timeframe as KlineTimeframe));
      if (effectiveReplayActiveRef.current) return;
      const list = latest.drawings.flatMap((drawing) => {
        if (!beforeById.has(drawing.id)) return [drawing];
        const edit = nextById.get(drawing.id);
        return edit ? [edit === beforeById.get(drawing.id) ? drawing : edit] : [];
      });
      const saved = confirmedSnapshot(secid, timeframe,
        await api.saveChartDrawings(secid, timeframe as KlineTimeframe, [...list, ...additions]));
      const alerts = filterDrawingAlerts(drawingAlerts, saved.drawings);
      rememberDrawingSnapshot({ ...saved, alerts });
      if (activeScopeRef.current === drawingScope) {
        onDrawingsChange?.(saved.drawings);
        if (msg) onToast?.(msg);
      }
      window.dispatchEvent(new CustomEvent(DRAWINGS_EVENT, { detail: { ...saved, alerts } }));
    };
    const pending = (drawingWriteQueues.get(drawingScope) ?? Promise.resolve()).then(async () => {
      if (navigator.locks) {
        await navigator.locks.request(`srw-chart-drawings:${drawingScope}`, save);
      } else {
        await save();
      }
    });
    const queueTail = pending.catch(() => {});
    drawingWriteQueues.set(drawingScope, queueTail);
    try {
      await pending;
    } catch (error) {
      if (activeScopeRef.current === drawingScope) {
        if (drawingsRef.current === optimistic) {
          drawingsRef.current = before;
          setDrawingSnapshot(before);
        }
        const message = `保存自定义画线失败：${error instanceof Error ? error.message : String(error)}`;
        setDrawingsError({ scope: drawingScope, message });
        onToast?.(message);
      }
    } finally {
      if (drawingWriteQueues.get(drawingScope) === queueTail) drawingWriteQueues.delete(drawingScope);
      savingDrawingRef.current = false;
      setSavingDrawing(false);
    }
  };

  const handleFreehandChanged = (overlay: Overlay, drawingId?: string) => {
    if (effectiveReplayActive || effectiveReplayActiveRef.current || drawingMutationsDisabled) return;
    const currentDrawings = drawingsRef.current?.drawings ?? EMPTY_DRAWINGS;
    const previous = drawingId ? currentDrawings.find((drawing) => drawing.id === drawingId) : undefined;
    const type = OVERLAY_TOOL_TO_TYPE[overlay.name] ?? overlay.name;
    if (!FREEHAND_DRAW_TYPES.has(type) || (drawingId && !previous)) return;
    const stepMs = inferBarStepMs(bars, timeframe);
    const lastIdx = bars.length - 1;
    const lastTs = lastIdx >= 0 ? bars[lastIdx].timestamp : null;
    const firstTs = bars.length > 0 ? bars[0].timestamp : null;
    const points = overlay.points.flatMap(({ timestamp, value, dataIndex }) => {
      if (value == null || !Number.isFinite(value)) return [];
      let resolvedTs = timestamp != null && Number.isFinite(timestamp) ? timestamp : null;
      if (resolvedTs == null && dataIndex != null && Number.isFinite(dataIndex)) {
        const roundedIdx = Math.round(dataIndex);
        if (roundedIdx >= 0 && roundedIdx < bars.length) {
          resolvedTs = bars[roundedIdx].timestamp;
        } else if (lastTs != null && roundedIdx > lastIdx) {
          resolvedTs = lastTs + (roundedIdx - lastIdx) * stepMs;
        } else if (firstTs != null && roundedIdx < 0) {
          resolvedTs = firstTs + roundedIdx * stepMs;
        }
      }
      if (resolvedTs == null || !Number.isFinite(resolvedTs)) return [];
      return [{ timestamp: resolvedTs, value, dataIndex }];
    });
    if (
      !points.length ||
      (previous?.points?.length === points.length &&
        points.every(
          (point, index) =>
            point.timestamp === previous.points?.[index]?.timestamp &&
            point.value === previous.points?.[index]?.value &&
            point.dataIndex === previous.points?.[index]?.dataIndex
        ))
    ) {
      return;
    }
    const now = new Date().toISOString();
    const drawing: ExtendedChartDrawing = {
      ...previous,
      id: previous?.id ?? newDrawingId(),
      type: type as ChartDrawing['type'],
      color: previous?.color ?? '#3b82f6',
      label: previous?.label ?? overlay.name,
      rawOverlayName: overlay.name,
      points,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    void persistDrawings(previous
      ? currentDrawings.map((item) => item.id === previous.id ? drawing : item)
      : [...currentDrawings, drawing]);
  };

  const handleDrawingCreated = (d: ChartDrawing) => {
    if (effectiveReplayActive || effectiveReplayActiveRef.current || drawingMutationsDisabled) return;
    void persistDrawings([...(drawingsRef.current?.drawings ?? []), d],
      `已保存${d.type === 'hline' ? '水平预警线' : '手绘趋势线'}并接入盘中突破检测！`);
  };

  const handleDrawingDeleted = (id: string) => {
    if (effectiveReplayActive || effectiveReplayActiveRef.current || drawingMutationsDisabled || savingDrawingRef.current || activeScopeRef.current !== drawingScope) return;
    const current = drawingsRef.current?.drawings ?? [];
    const deleted = current.find((drawing) => drawing.id === id);
    if (!deleted) return;
    chartApiRef.current?.removeOverlay({ id: drawingOverlayId(id) });
    void persistDrawings(current.filter((drawing) => drawing.id !== id), `已删除画线「${deleted.label}」`);
  };

  const handleToggleTooltipMode = () => {
    setTooltipShowType((prev) => {
      const next: TooltipShowType = prev === 'standard' ? 'rect' : 'standard';
      const nextPrefs = { ...storedPrefs, tooltipShowType: next };
      setStoredPrefs(nextPrefs);
      saveStoredChartPrefs(nextPrefs, { reason: 'prefs', sourceChartId: chartInstanceIdRef.current });
      onToast?.(next === 'rect' ? '已切换 K 线悬停：跟随光标浮窗（显示单根涨跌幅）' : '已切换 K 线悬停：TradingView 顶部常驻栏（显示单根涨跌幅）');
      return next;
    });
  };

  const handleQuickHlineAtPrice = (price: number) => {
    if (effectiveReplayActive || effectiveReplayActiveRef.current || drawingMutationsDisabled) return;
    const cleanPx = Number(price.toFixed(2));
    handleDrawingCreated({
      id: newDrawingId(),
      type: 'hline',
      label: `水平线 ${cleanPx}`,
      color: '#f59e0b',
      price: cleanPx,
      alertEnabled: true,
      createdAt: new Date().toISOString(),
    });
  };

  const handleClearAllDrawings = () => {
    if (effectiveReplayActive || effectiveReplayActiveRef.current || drawingMutationsDisabled || savingDrawingRef.current || activeScopeRef.current !== drawingScope) return;
    chartApiRef.current?.removeOverlay({ groupId: TEMP_FREEHAND });
    chartApiRef.current?.removeOverlay({ groupId: TEMP_STRUCTURED });
    chartApiRef.current?.removeOverlay({ groupId: MANAGED_FREEHAND });
    chartApiRef.current?.removeOverlay({ groupId: MANAGED_DRAWINGS });
    setActiveDrawTool('none');
    if (drawingsRef.current?.drawings.length) {
      void persistDrawings([], '已清空该标的当前周期的全部自定义画线');
    } else {
      onToast?.('已清空画布上的分析画线');
    }
  };

  const toggleSubIndicator = (key: SubIndicatorKey) => {
    const willChange = !subIndicators.includes(key) || subIndicators.length > 1;
    if (willChange) {
      clearActiveTemplateSelection();
    }
    setSubIndicators((prev) => {
      if (prev.includes(key)) {
        return prev.length <= 1 ? prev : prev.filter((x) => x !== key);
      }
      if (prev.length >= 3) {
        return [...prev.slice(1), key];
      }
      return [...prev, key];
    });
  };

  const updateIndicatorParam = (key: keyof IndicatorParamsMap, raw: string) => {
    const nums = raw
      .split(/[,，\s]+/)
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isFinite(n) && n > 0 && n <= 300);
    if (nums.length === 0) return;
    const prevVals = storedPrefs.params[key];
    const changed =
      !Array.isArray(prevVals) ||
      prevVals.length !== nums.length ||
      nums.some((v, idx) => v !== prevVals[idx]);
    if (!changed) return;
    clearActiveTemplateSelection();
    const nextPrefs = {
      ...storedPrefs,
      params: { ...storedPrefs.params, [key]: nums },
    };
    setStoredPrefs(nextPrefs);
    saveStoredChartPrefs(nextPrefs, {
      reason: 'params_change',
      sourceChartId: chartInstanceIdRef.current,
    });
  };

  // Full-market live strategy B/S overlay selector (synced across all charts)
  const [strategyOptions, setStrategyOptions] = useState<PublishedStrategyOption[]>(() => cachedPublishedStrategies || []);
  const [activeStrategyId, setActiveStrategyId] = useState<string>(() => readStoredActiveStrategyId());
  const [strategySignals, setStrategySignals] = useState<LiveStrategySignalPoint[]>([]);

  useEffect(() => {
    let alive = true;
    fetchPublishedStrategyOptions(false).then((list) => {
      if (alive) setStrategyOptions(list);
    });
    const onChanged = () => {
      cachedPublishedStrategies = null;
      fetchPublishedStrategyOptions(true).then((list) => {
        if (alive) setStrategyOptions(list);
      });
      setActiveStrategyId(readStoredActiveStrategyId());
    };
    window.addEventListener('srw-published-strategies-changed', onChanged);
    return () => {
      alive = false;
      window.removeEventListener('srw-published-strategies-changed', onChanged);
    };
  }, []);

  const klinesEvalSig = `${activeStrategyId}|${secid || ''}|${timeframe}|${truncatedKlines.length}|${truncatedKlines[truncatedKlines.length - 1]?.date || ''}|${truncatedKlines[truncatedKlines.length - 1]?.close || ''}`;
  useEffect(() => {
    if (!activeStrategyId || replayActive || truncatedKlines.length < 10) {
      setStrategySignals([]);
      return;
    }
    let cancelled = false;
    api
      .evaluateStrategySignals({
        strategyId: activeStrategyId,
        klines: truncatedKlines.slice(-260),
      })
      .then((res) => {
        if (!cancelled && res.ok) setStrategySignals(res.signals || []);
      })
      .catch(() => {
        if (!cancelled) setStrategySignals([]);
      });
    return () => {
      cancelled = true;
    };
  }, [klinesEvalSig, activeStrategyId, replayActive, truncatedKlines]);

  const handleChangeLiveStrategy = (nextId: string) => {
    setActiveStrategyId(nextId);
    try {
      if (nextId) localStorage.setItem(ACTIVE_LIVE_STRATEGY_STORAGE_KEY, nextId);
      else localStorage.removeItem(ACTIVE_LIVE_STRATEGY_STORAGE_KEY);
    } catch {
      // ignore
    }
    window.dispatchEvent(new Event('srw-published-strategies-changed'));
  };

  const lastAppliedExternalTplRef = useRef<string | null>(null);

  const clearActiveTemplateSelection = () => {
    setInternalTemplateId(null);
    lastAppliedExternalTplRef.current = null;
    onSelectTemplate?.(null);
  };

  useEffect(() => {
    const syncPrefs = (ev?: Event) => {
      const detail = (ev as CustomEvent<KlinePrefsUpdatedDetail> | undefined)?.detail;
      const nextPrefs = loadStoredChartPrefs();
      setStoredPrefs(nextPrefs);
      setTooltipShowType(nextPrefs.tooltipShowType === 'rect' ? 'rect' : 'standard');
      const curId = currentTemplateIdRef.current;
      if (!curId) return;
      const activeTpl =
        BUILTIN_CHART_TEMPLATES.find((t) => t.id === curId) ||
        nextPrefs.customTemplates.find((t) => t.id === curId) ||
        null;
      const isPeerOrStorage = !detail?.sourceChartId || detail.sourceChartId !== chartInstanceIdRef.current;
      const isParamsUpdate = !detail?.reason || detail.reason === 'params_change';
      if (
        !activeTpl ||
        (isPeerOrStorage && isParamsUpdate && doesParamsDivergeFromTemplate(activeTpl, nextPrefs.params))
      ) {
        setInternalTemplateId(null);
        lastAppliedExternalTplRef.current = null;
        onSelectTemplateRef.current?.(null);
      }
    };
    const syncCards = () => {
      const next = getAvailableMethodologyCardIds();
      setAvailableMethodologyIds(next ? new Set(next) : null);
    };
    syncCards();
    window.addEventListener(KLINE_PREFS_UPDATED_EVENT, syncPrefs);
    window.addEventListener('storage', syncPrefs);
    window.addEventListener(METHODOLOGY_CARDS_UPDATED_EVENT, syncCards);
    return () => {
      window.removeEventListener(KLINE_PREFS_UPDATED_EVENT, syncPrefs);
      window.removeEventListener('storage', syncPrefs);
      window.removeEventListener(METHODOLOGY_CARDS_UPDATED_EVENT, syncCards);
    };
  }, []);

  const toggleMainIndicator = (m: MainIndicatorKey) => {
    clearActiveTemplateSelection();
    if (m === 'NONE') {
      setMainIndicators([]);
      return;
    }
    setMainIndicators((prev) => (prev.includes(m) ? prev.filter((x) => x !== m) : [...prev, m]));
  };

  const applyTemplateInternal = (tpl: ChartTemplateConfig, notify: boolean) => {
    setMainIndicators(resolveTemplateMainIndicators(tpl));
    setSubIndicators(tpl.subIndicators.slice(0, 3));
    if (tpl.params) {
      const nextPrefs = {
        ...storedPrefs,
        params: { ...storedPrefs.params, ...tpl.params },
      };
      setStoredPrefs(nextPrefs);
      saveStoredChartPrefs(nextPrefs, {
        reason: 'params_change',
        sourceChartId: chartInstanceIdRef.current,
      });
    }
    setShowSR(tpl.showSR);
    setShowVictor(tpl.showVictor);
    setShowDemark(tpl.showDemark);
    setShowRegression(tpl.showRegression);
    setShowTradeMarkers(tpl.showTradeMarkers);
    setInternalTemplateId(tpl.id);
    lastAppliedExternalTplRef.current = tpl.id;
    if (notify) {
      onSelectTemplate?.(tpl);
      onToast?.(`已应用图表模板「${tpl.name}」`);
    }
  };

  const applyTemplate = (tpl: ChartTemplateConfig) => {
    applyTemplateInternal(tpl, true);
  };

  const openMethodologyCard = (cardId: string) => {
    const normalizedId = String(cardId || '').trim().replace(/^M:/i, '');
    if (!normalizedId) return;
    if (onOpenEntity) {
      onOpenEntity({ kind: 'methodology', id: normalizedId });
    } else {
      window.dispatchEvent(new CustomEvent('srw:open-entity', { detail: { kind: 'methodology', id: normalizedId } }));
    }
  };

  const handleSaveCustomTemplate = () => {
    setTemplateNameDraft(`自定义模板 ${storedPrefs.customTemplates.length + 1}`);
    setTemplateModalOpen(true);
  };

  const handleDeleteCustomTemplate = (tplId: string) => {
    const nextPrefs = {
      ...storedPrefs,
      customTemplates: storedPrefs.customTemplates.filter((x) => x.id !== tplId),
    };
    setStoredPrefs(nextPrefs);
    saveStoredChartPrefs(nextPrefs, {
      reason: 'template_delete',
      sourceChartId: chartInstanceIdRef.current,
    });
    if (currentTemplateId === tplId || internalTemplateId === tplId) {
      clearActiveTemplateSelection();
    }
    onToast?.('已删除自定义图表模板');
  };

  const handleConfirmSaveTemplate = () => {
    const cleanName = templateNameDraft.trim();
    if (!cleanName) {
      onToast?.('请输入有效的指标模板名称');
      return;
    }
    const tpl: ChartTemplateConfig = {
      id: `custom-${Date.now()}`,
      name: cleanName,
      mainIndicator: primaryMainIndicator,
      mainIndicators: [...mainIndicators],
      subIndicators,
      params: {
        MA: storedPrefs.params.MA,
        EMA: storedPrefs.params.EMA,
        BOLL: storedPrefs.params.BOLL,
        VOL: storedPrefs.params.VOL,
        MACD: storedPrefs.params.MACD,
        KDJ: storedPrefs.params.KDJ,
        RSI: storedPrefs.params.RSI,
        BIAS: storedPrefs.params.BIAS,
        TURNOVER: storedPrefs.params.TURNOVER,
      },
      showSR,
      showVictor,
      showDemark,
      showRegression,
      showTradeMarkers,
    };
    const nextPrefs = {
      ...storedPrefs,
      customTemplates: [...storedPrefs.customTemplates, tpl],
    };
    setStoredPrefs(nextPrefs);
    saveStoredChartPrefs(nextPrefs, {
      reason: 'template_save',
      sourceChartId: chartInstanceIdRef.current,
    });
    setInternalTemplateId(tpl.id);
    lastAppliedExternalTplRef.current = tpl.id;
    onSelectTemplate?.(tpl);
    setTemplateModalOpen(false);
    onToast?.(`已保存自定义指标模板「${tpl.name}」`);
  };

  // Blind Replay Actions
  const startBlindReplay = () => {
    if (!requireClientFeature('bar_replay_trainer')) return;
    if (truncatedKlines.length < 30) {
      onToast?.('当前 K 线根数少于 30 根，暂不适合盲测回放');
      return;
    }
    const startIdx = Math.max(20, truncatedKlines.length - Math.min(45, Math.floor(truncatedKlines.length * 0.4)));
    setReplayStartIdx(startIdx);
    setReplayCutIdx(startIdx);
    setReplayActive(true);
    setReplayPlaying(false);
    setSimPosPrice(null);
    setSimTrades([]);
    setSimEquity(100);
    setSimPeakEquity(100);
    setSimMaxDD(0);
    setReplaySummary(null);
    setActiveDrawTool('none');
    onToast?.(`已进入盲测回放：右侧 ${truncatedKlines.length - 1 - startIdx} 根未来 K 线已严格遮蔽！`);
  };

  const handleSimBuy = () => {
    if (!replayActive || simPosPrice != null) return;
    const cur = effectiveKlines[effectiveKlines.length - 1];
    if (!cur) return;
    setSimPosPrice(cur.close);
    setSimTrades((prev) => [...prev, { barIdx: effectiveKlines.length - 1, date: cur.date, side: 'BUY', price: cur.close }]);
  };

  const handleSimSell = () => {
    if (!replayActive || simPosPrice == null) return;
    const cur = effectiveKlines[effectiveKlines.length - 1];
    if (!cur) return;
    const pnlPct = ((cur.close - simPosPrice) / simPosPrice) * 100;
    const nextEq = simEquity * (1 + pnlPct / 100);
    const nextPeak = Math.max(simPeakEquity, nextEq);
    const dd = nextPeak > 0 ? ((nextPeak - nextEq) / nextPeak) * 100 : 0;
    setSimEquity(nextEq);
    setSimPeakEquity(nextPeak);
    setSimMaxDD((prev) => Math.max(prev, dd));
    setSimPosPrice(null);
    setSimTrades((prev) => [
      ...prev,
      { barIdx: effectiveKlines.length - 1, date: cur.date, side: 'SELL', price: cur.close, pnlPct: Number(pnlPct.toFixed(2)) },
    ]);
  };

  const finishBlindReplay = () => {
    const startPx = truncatedKlines[replayStartIdx]?.close || 1;
    const endPx = effectiveKlines[effectiveKlines.length - 1]?.close || startPx;
    let finalEq = simEquity;
    const trades = [...simTrades];
    if (simPosPrice != null) {
      const pnlPct = ((endPx - simPosPrice) / simPosPrice) * 100;
      finalEq = simEquity * (1 + pnlPct / 100);
      trades.push({ barIdx: effectiveKlines.length - 1, date: effectiveKlines[effectiveKlines.length - 1].date, side: 'SELL', price: endPx, pnlPct: Number(pnlPct.toFixed(2)) });
    }
    const sells = trades.filter((t) => t.side === 'SELL');
    const wins = sells.filter((t) => (t.pnlPct ?? 0) > 0).length;
    setReplaySummary({
      totalRetPct: Number((finalEq - 100).toFixed(2)),
      buyHoldPct: Number((((endPx - startPx) / startPx) * 100).toFixed(2)),
      maxDdPct: Number(simMaxDD.toFixed(2)),
      tradesCount: sells.length,
      winRatePct: sells.length > 0 ? Number(((wins / sells.length) * 100).toFixed(1)) : null,
    });
    setReplayActive(false);
    setReplayPlaying(false);
  };

  const cycleMagnet = () => {
    setMagnetMode((cur) => (cur === 'normal' ? 'weak_magnet' : cur === 'weak_magnet' ? 'strong_magnet' : 'normal'));
  };

  useEffect(() => {
    if (!fillHeight) return;
    const el = canvasRowRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const minFloor = compact ? 110 : 140;
    let raf1 = 0;
    let raf2 = 0;
    let rafId = 0;
    let timerId = 0;
    const syncH = () => {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 20) return;
      const h = Math.max(minFloor, Math.floor(rect.height));
      setMeasuredH((prev) => (Math.abs(prev - h) > 2 ? h : prev));
    };
    const scheduleSyncH = (delayMs = 40) => {
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId) window.clearTimeout(timerId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncH();
      });
      timerId = window.setTimeout(() => {
        timerId = 0;
        syncH();
      }, delayMs);
    };
    syncH();
    if (isActive) {
      raf1 = requestAnimationFrame(() => {
        raf1 = 0;
        raf2 = requestAnimationFrame(() => {
          raf2 = 0;
          syncH();
        });
      });
      timerId = window.setTimeout(() => {
        timerId = 0;
        syncH();
      }, 50);
    }
    const ro = new ResizeObserver(syncH);
    ro.observe(el);
    const onWinResize = () => {
      syncH();
      scheduleSyncH(40);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncH();
        scheduleSyncH(40);
      }
    };
    window.addEventListener('resize', onWinResize);
    document.addEventListener('visibilitychange', onVisibility);
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            scheduleSyncH(40);
          }
        },
        { threshold: 0 }
      );
      io.observe(el);
    }
    return () => {
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (rafId) cancelAnimationFrame(rafId);
      if (timerId) window.clearTimeout(timerId);
      ro.disconnect();
      window.removeEventListener('resize', onWinResize);
      document.removeEventListener('visibilitychange', onVisibility);
      io?.disconnect();
    };
  }, [fillHeight, isActive, compact]);

  useEffect(() => {
    if (!isActive || !isFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    const el = fsCanvasRowRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('keydown', onKey);
    }
    const syncFs = () => {
      const h = Math.max(360, Math.floor(el.getBoundingClientRect().height));
      setFsMeasuredH((prev) => (Math.abs(prev - h) > 2 ? h : prev));
    };
    syncFs();
    const ro = new ResizeObserver(syncFs);
    ro.observe(el);
    return () => {
      window.removeEventListener('keydown', onKey);
      ro.disconnect();
    };
  }, [isActive, isFullscreen]);

  useEffect(() => {
    if (!templateModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setTemplateModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [templateModalOpen]);

  const allTemplates = [...BUILTIN_CHART_TEMPLATES, ...storedPrefs.customTemplates];

  useEffect(() => {
    if (activeTemplateId === undefined || activeTemplateId === null || activeTemplateId === '') {
      lastAppliedExternalTplRef.current = null;
      return;
    }
    if (lastAppliedExternalTplRef.current === activeTemplateId) return;
    const hit = allTemplates.find((x) => x.id === activeTemplateId);
    if (hit) {
      applyTemplateInternal(hit, false);
    }
  }, [activeTemplateId, storedPrefs.customTemplates]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu(null);
        setCtxSubPanel('none');
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target as Node)) {
        setCtxMenu(null);
        setCtxSubPanel('none');
      }
    };
    const onBlur = () => {
      setCtxMenu(null);
      setCtxSubPanel('none');
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [ctxMenu]);

  const openCanvasContextMenu = (pos: { clientX: number; clientY: number; price: number | null }) => {
    setCtxSubPanel('none');
    setCtxMenu({ x: pos.clientX, y: pos.clientY, clickPrice: pos.price });
    if (secid && !loadingGroups && !isReplaying) {
      const expectedWs = chartWorkspaceRef.current || readStoredWorkspaceRoot();
      if (!chartWorkspaceRef.current && expectedWs) {
        chartWorkspaceRef.current = expectedWs;
      }
      setLoadingGroups(true);
      v4Api
        .getWatchlistGroups(expectedWs || undefined)
        .then((res) => {
          if (!chartWorkspaceRef.current && res?.workspace) {
            chartWorkspaceRef.current = String(res.workspace).trim();
          }
          if (Array.isArray(res?.groups)) setWatchlistGroups(res.groups);
        })
        .catch(() => {})
        .finally(() => setLoadingGroups(false));
    }
  };

  const closeCtxMenu = () => {
    setCtxMenu(null);
    setCtxSubPanel('none');
  };

  const handleCtxCycleCrosshair = () => {
    setCrosshairMode((prev) => {
      const next: CrosshairDisplayMode = prev === 'normal' ? 'follow' : prev === 'follow' ? 'off' : 'normal';
      onToast?.(
        next === 'normal'
          ? '十字光标：常规模式'
          : next === 'follow'
          ? '十字光标：跟随浮窗模式'
          : '十字光标：已关闭'
      );
      return next;
    });
    closeCtxMenu();
  };

  const handleCtxAddPriceAlert = () => {
    if (isReplaying) {
      onToast?.(`历史回溯态（${replayCutoffDate || '回溯中'}）下已静默价格预警创建，请退出回溯后再试`);
      closeCtxMenu();
      return;
    }
    const lastClose = bars[bars.length - 1]?.close ?? null;
    const rawPrice = ctxMenu?.clickPrice ?? lastClose;
    if (!rawPrice || !Number.isFinite(rawPrice) || rawPrice <= 0) {
      onToast?.('当前无可设置的参考价格');
      closeCtxMenu();
      return;
    }
    const targetPrice = Number(rawPrice.toFixed(2));
    const cond: 'price_above' | 'price_below' =
      lastClose != null && targetPrice < lastClose ? 'price_below' : 'price_above';
    if (onAddBotPriceAlert) {
      onAddBotPriceAlert(targetPrice, cond);
    } else if (secid) {
      window.dispatchEvent(
        new CustomEvent('srw:add-price-alert', {
          detail: { secid, name: title || secid, price: targetPrice, condition: cond },
        })
      );
      onToast?.(`已发送价格预警请求：${title || secid} ${cond === 'price_above' ? '≥' : '≤'} ${targetPrice.toFixed(2)}`);
    } else {
      onToast?.('当前图元未绑定标的代码，无法添加价格预警');
    }
    closeCtxMenu();
  };

  const handleCtxMoveToGroup = async (group: { id?: string; name: string }) => {
    if (!secid || ctxBusy) return;
    if (isReplayingRef.current) {
      onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默自选分组变更，请退出回溯后再试`);
      closeCtxMenu();
      return;
    }
    const expectedWs = chartWorkspaceRef.current || readStoredWorkspaceRoot();
    const currentClientWs = readStoredWorkspaceRoot();
    if (expectedWs && currentClientWs && normalizeWorkspacePath(expectedWs) !== normalizeWorkspacePath(currentClientWs)) {
      onToast?.('当前图表所属工作空间已切换，已阻止过期自选分组操作，请刷新页面后重试');
      closeCtxMenu();
      return;
    }
    const hasWorkspaceMismatch = (liveWs?: string) => {
      const curWs = readStoredWorkspaceRoot();
      if (expectedWs && curWs && normalizeWorkspacePath(expectedWs) !== normalizeWorkspacePath(curWs)) {
        onToast?.('当前图表所属工作空间已切换，已阻止过期自选分组操作，请刷新页面后重试');
        return true;
      }
      if (liveWs !== undefined) {
        const trimmedLive = String(liveWs || '').trim();
        if (expectedWs && trimmedLive && normalizeWorkspacePath(trimmedLive) !== normalizeWorkspacePath(expectedWs)) {
          onToast?.('当前图表所属工作空间与实时自选工作空间不一致，已阻止过期分组操作，请刷新页面后重试');
          return true;
        }
      }
      return false;
    };
    setCtxBusy(true);
    try {
      const live = await api.getWatchlistLive(false);
      if (isReplayingRef.current) {
        onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默自选分组变更，请退出回溯后再试`);
        return;
      }
      if (hasWorkspaceMismatch(live?.workspaceRoot)) return;
      const exists = (live.items || []).some((it) => it.secid === secid);
      if (!exists) {
        const search = await api.searchSecurities(secid);
        if (isReplayingRef.current) {
          onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默自选分组变更，请退出回溯后再试`);
          return;
        }
        if (hasWorkspaceMismatch()) return;
        const cand = (search.items || []).find((c) => c.secid === secid) || (search.items || [])[0];
        if (cand) {
          await api.addWatchlistItem(
            {
              secid: cand.secid,
              code: cand.code,
              secuCode: cand.secuCode,
              name: cand.name,
              marketKind: cand.marketKind,
              currency: cand.currency,
              group: group.name,
              note: cand.boardType,
            },
            true,
            expectedWs || undefined
          );
          if (isReplayingRef.current) {
            onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默自选分组变更，请退出回溯后再试`);
            return;
          }
          if (hasWorkspaceMismatch()) return;
        }
      }
      await v4Api.moveWatchlistItemsToGroup(
        {
          secids: [secid],
          ...(group.id ? { groupId: group.id } : {}),
          groupName: group.name,
        },
        expectedWs || undefined
      );
      if (isReplayingRef.current) {
        onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默自选分组变更，请退出回溯后再试`);
        return;
      }
      if (hasWorkspaceMismatch()) return;
      window.dispatchEvent(new CustomEvent('srw:watchlist-updated', { detail: { secid, groupId: group.id ?? null, action: 'group_move' } }));
      onToast?.(`已将 ${title || secid} 加入/移入分组「${group.name}」`);
    } catch (err: any) {
      if (isReplayingRef.current) {
        onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默自选分组变更，请退出回溯后再试`);
      } else {
        onToast?.(`自选分组操作失败：${err?.message || '未知错误'}`);
      }
    } finally {
      setCtxBusy(false);
      closeCtxMenu();
    }
  };

  const handleCtxRemoveFromWatchlist = async () => {
    if (!secid || ctxBusy) return;
    if (isReplayingRef.current) {
      onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默移出自选操作，请退出回溯后再试`);
      closeCtxMenu();
      return;
    }
    const expectedWs = chartWorkspaceRef.current || readStoredWorkspaceRoot();
    const currentClientWs = readStoredWorkspaceRoot();
    if (expectedWs && currentClientWs && normalizeWorkspacePath(expectedWs) !== normalizeWorkspacePath(currentClientWs)) {
      onToast?.('当前图表所属工作空间已切换，已阻止过期移出自选操作，请刷新页面后重试');
      closeCtxMenu();
      return;
    }
    const hasWorkspaceMismatch = (liveWs?: string) => {
      const curWs = readStoredWorkspaceRoot();
      if (expectedWs && curWs && normalizeWorkspacePath(expectedWs) !== normalizeWorkspacePath(curWs)) {
        onToast?.('当前图表所属工作空间已切换，已阻止过期移出自选操作，请刷新页面后重试');
        return true;
      }
      if (liveWs !== undefined) {
        const trimmedLive = String(liveWs || '').trim();
        if (expectedWs && trimmedLive && normalizeWorkspacePath(trimmedLive) !== normalizeWorkspacePath(expectedWs)) {
          onToast?.('当前图表所属工作空间与实时自选工作空间不一致，已阻止过期移出操作，请刷新页面后重试');
          return true;
        }
      }
      return false;
    };
    setCtxBusy(true);
    try {
      const live = await api.getWatchlistLive(false);
      if (isReplayingRef.current) {
        onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默移出自选操作，请退出回溯后再试`);
        return;
      }
      if (hasWorkspaceMismatch(live?.workspaceRoot)) return;
      const remaining = (live.items || [])
        .filter((x) => x.secid !== secid)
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
      await api.saveWatchlist({
        items: remaining,
        ...(expectedWs ? { workspaceRoot: expectedWs } : {}),
      });
      if (isReplayingRef.current) {
        onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默移出自选操作，请退出回溯后再试`);
        return;
      }
      if (hasWorkspaceMismatch()) return;
      window.dispatchEvent(new CustomEvent('srw:watchlist-updated', { detail: { secid, action: 'remove' } }));
      onToast?.(`已从自选移出：${title || secid}`);
    } catch (err: any) {
      if (isReplayingRef.current) {
        onToast?.(`历史回溯态（${replayCutoffDateRef.current || '回溯中'}）下已静默移出自选操作，请退出回溯后再试`);
      } else {
        onToast?.(`移出自选失败：${err?.message || '未知错误'}`);
      }
    } finally {
      setCtxBusy(false);
      closeCtxMenu();
    }
  };

  const handleCtxOpenFullscreen = () => {
    closeCtxMenu();
    if (onRequestFullscreen) {
      onRequestFullscreen();
    } else if (secid) {
      window.dispatchEvent(new CustomEvent('srw:open-fullscreen-stock', { detail: { secid } }));
    } else {
      setIsFullscreen(true);
    }
  };

  const handleCtxResetView = () => {
    setYAxisScale('normal');
    setMainIndicators(['MA']);
    setSubIndicators(['VOL']);
    clearActiveTemplateSelection();
    setCrosshairMode('normal');
    setShowCurrentPriceLine(true);
    setActiveDrawTool('none');
    try {
      chartApiRef.current?.overrideYAxis({ paneId: 'candle_pane', name: 'normal', gap: { top: 0.24, bottom: 0.1 } });
    } catch {
      // ignore
    }
    chartApiRef.current?.scrollToRealTime(160);
    onToast?.('已重置为默认看盘视图');
    closeCtxMenu();
  };

  const renderChartBody = (bodyH: number, isFs: boolean, useFill: boolean) => {
    const isUltraCompact = compact && !isFs;
    const useSingleRowBar = compactToolbar && !isFs && !expandCompactBar && !replayActive;
    const showSideToolbar = !isUltraCompact && (isFs || bodyH >= 200);
    const extraSubH = isUltraCompact ? 0 : Math.max(0, (subIndicators.length - 1) * 76);
    const effectiveH = useFill
      ? Math.max(isUltraCompact ? 110 : 140, isFs ? fsMeasuredH : measuredH)
      : Math.max(isUltraCompact ? 150 : 210, bodyH + (isFs ? 0 : Math.min(extraSubH, 150)));

    return (
      <div
        data-chart-blind-replay={replayActive || undefined}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: isUltraCompact || useSingleRowBar ? 3 : 5,
          minWidth: 0,
          width: '100%',
          maxWidth: '100%',
          ...(useFill ? { flex: 1, height: '100%', minHeight: 0, overflow: 'hidden' } : {}),
        }}
      >
        {/* Single-Row Slim Toolbar for Embedded Cockpit Panes (reclaims ~85px pure K-line height!) */}
        {!isUltraCompact && useSingleRowBar && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4, flexWrap: 'wrap', rowGap: 3 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap', minWidth: 0 }}>
              {onChangeTimeframe && (
                <div style={{ display: 'inline-flex', gap: 1, padding: 1, borderRadius: 5, background: 'var(--bg-soft)', border: '1px solid var(--border)' }}>
                  {TIMEFRAME_OPTIONS.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      className={`btn btn-sm ${timeframe === opt.key ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ padding: '1px 5px', fontSize: 10.5, height: 20 }}
                      disabled={loadingTimeframe}
                      onClick={() => onChangeTimeframe(opt.key as TF)}
                    >
                      {opt.short}
                    </button>
                  ))}
                </div>
              )}
              {replayCutoffDate && (
                <span className="badge badge-amber mono" style={{ fontSize: 10, padding: '0 5px' }} title="当前 K 线已严格截断至历史回溯截面日">
                  ◷ {replayCutoffDate}
                </span>
              )}
              {loadingTimeframe && <Loader2 size={12} className="spin" color="var(--navy)" />}
              <span style={{ width: 1, height: 12, background: 'var(--border)', margin: '0 2px' }} />
              {(['MA', 'BOLL'] as MainIndicatorKey[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`btn btn-sm ${mainIndicators.includes(m) ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                  onClick={() => toggleMainIndicator(m)}
                >
                  {m}
                </button>
              ))}
              {(['VOL', 'MACD', 'KDJ'] as SubIndicatorKey[]).map((k) => {
                const active = subIndicators.includes(k);
                return (
                  <button
                    key={k}
                    type="button"
                    className={`btn btn-sm ${active ? 'btn-teal' : 'btn-ghost'}`}
                    style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                    onClick={() => toggleSubIndicator(k)}
                  >
                    {k}
                  </button>
                );
              })}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', minWidth: 0 }}>
              <button
                type="button"
                className={`btn btn-sm ${tooltipShowType === 'rect' ? 'btn-primary' : 'btn-ghost'}`}
                style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                onClick={handleToggleTooltipMode}
                title="切换悬停单根涨跌幅显示方式：TradingView 顶部栏 / 跟随光标浮窗"
              >
                {tooltipShowType === 'rect' ? '浮窗' : '顶栏'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 20, padding: '0 4px', fontSize: 10 }}
                onClick={() => chartApiRef.current?.scrollToRealTime(160)}
                title="自动复位视图"
              >
                Auto
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                onClick={() => setExpandCompactBar(true)}
                title="展开完整指标模板、盲测回放与 6 流派叠加栏"
              >
                <Settings2 size={11} /> 更多
              </button>
              {!hideFullscreenBtn && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ height: 20, padding: '0 5px' }}
                  onClick={() => (onRequestFullscreen ? onRequestFullscreen() : setIsFullscreen(true))}
                  title={
                    onRequestFullscreen
                      ? '打开全屏研股工作台（K线 / 分时 / 公司投研 / 6流派点位 / AI识图）'
                      : '纯 K 线铺满全屏（ESC 退出）'
                  }
                >
                  <Maximize2 size={11} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Row 1: Timeframe + Countdown + Templates + Scale + Replay + Fullscreen */}
        {!isUltraCompact && !useSingleRowBar && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            {onChangeTimeframe && (
              <div style={{ display: 'inline-flex', gap: 2, padding: 2, borderRadius: 6, background: 'var(--bg-soft)', border: '1px solid var(--border)' }}>
                {TIMEFRAME_OPTIONS.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    className={`btn btn-sm ${timeframe === opt.key ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ padding: '2px 7px', fontSize: 11, height: 22 }}
                    disabled={loadingTimeframe}
                    onClick={() => onChangeTimeframe(opt.key as TF)}
                  >
                    {opt.short}
                  </button>
                ))}
              </div>
            )}
            {replayCutoffDate && (
              <span className="badge badge-amber mono" style={{ fontSize: 10.5, padding: '1px 6px' }} title="当前 K 线已严格截断至历史回溯截面日，杜绝未来函数">
                <Clock size={10} /> 截面 {replayCutoffDate}
              </span>
            )}
            {loadingTimeframe && <Loader2 size={13} className="spin" color="var(--navy)" />}
            <CandleCountdownBadge
              timeframe={timeframe}
              isActive={isActive}
              hidden={Boolean(replayActive || replayCutoffDate)}
            />
            {/* Template Preset Dropdown */}
            <select
              className="input"
              style={{ width: 'auto', height: 24, fontSize: 11, padding: '0 6px' }}
              value={currentTemplateId || ''}
              onChange={(e) => {
                const hit = allTemplates.find((x) => x.id === e.target.value);
                if (hit) applyTemplate(hit);
              }}
              title="一键套用方法论子体系预设或自定义指标模板"
            >
              <option value="" disabled>
                指标模板...
              </option>
              {allTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.builtin ? '★ ' : '● '}
                  {tpl.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 24, padding: '0 6px', fontSize: 11 }}
              onClick={handleSaveCustomTemplate}
              title="将当前主图/副图/流派开关与参数保存为自定义模板"
            >
              <BookmarkPlus size={12} />
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            {/* Scale Mode: Normal / Logarithm / Percentage */}
            <div style={{ display: 'inline-flex', gap: 1, padding: 1, borderRadius: 5, border: '1px solid var(--border)', background: 'var(--bg-soft)' }}>
              {[
                { k: 'normal', l: '普通' },
                { k: 'logarithm', l: '对数' },
                { k: 'percentage', l: '%' },
              ].map((sc) => (
                <button
                  key={sc.k}
                  type="button"
                  className={`btn btn-sm ${yAxisScale === sc.k ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 20, padding: '0 5px', fontSize: 10 }}
                  onClick={() => setYAxisScale(sc.k as YAxisScaleKey)}
                >
                  {sc.l}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 24, padding: '0 5px' }}
              onClick={() => chartApiRef.current?.zoomAtCoordinate(0.25, undefined, 120)}
              title="放大 K 线"
            >
              <ZoomIn size={12} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 24, padding: '0 5px' }}
              onClick={() => chartApiRef.current?.zoomAtCoordinate(-0.25, undefined, 120)}
              title="缩小 K 线"
            >
              <ZoomOut size={12} />
            </button>
            <button
              type="button"
              className={`btn btn-sm ${tooltipShowType === 'rect' ? 'btn-primary' : 'btn-ghost'}`}
              style={{ height: 24, padding: '0 6px', fontSize: 10.5 }}
              onClick={handleToggleTooltipMode}
              title="切换 K 线单根涨跌幅悬停样式：TradingView 顶部条 / 跟随光标浮窗"
            >
              {tooltipShowType === 'rect' ? '浮窗提示' : '顶栏提示'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 24, padding: '0 6px', fontSize: 10.5 }}
              onClick={() => chartApiRef.current?.scrollToRealTime(160)}
              title="自动复位视图（也可双击图表或价格轴复位）"
            >
              Auto
            </button>

            {!replayActive ? (
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                onClick={startBlindReplay}
                title="遮蔽右侧未来 K 线，逐根推进演练盘感与交易纪律"
              >
                <FastForward size={12} /> 盲测回放
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-amber btn-sm"
                style={{ height: 24, padding: '0 7px', fontSize: 11 }}
                onClick={finishBlindReplay}
              >
                结束盲测并结算
              </button>
            )}

            {compactToolbar && !isFs && expandCompactBar && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 24, padding: '0 6px', fontSize: 10.5 }}
                onClick={() => setExpandCompactBar(false)}
                title="收起为精简单行工具栏"
              >
                收起
              </button>
            )}

            {!isFs && !hideFullscreenBtn && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ height: 24, padding: '0 6px' }}
                onClick={() => (onRequestFullscreen ? onRequestFullscreen() : setIsFullscreen(true))}
                title={
                  onRequestFullscreen
                    ? '打开全屏研股工作台（K线 / 分时 / 公司投研 / 6流派点位 / AI识图）'
                    : '纯 K 线铺满全屏（ESC 退出）'
                }
              >
                <Maximize2 size={12} />
              </button>
            )}
          </div>
        </div>
        )}

        {/* Row 2: Main Indicator + Multi Sub-Panes (1-3) + Parameter Gear + 6-School & B/S Toggles */}
        {!isUltraCompact && !useSingleRowBar && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>主图:</span>
            {(['MA', 'EMA', 'BOLL', 'NONE'] as MainIndicatorKey[]).map((m) => {
              const active = m === 'NONE' ? mainIndicators.length === 0 : mainIndicators.includes(m);
              return (
                <button
                  key={m}
                  type="button"
                  className={`btn btn-sm ${active ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => toggleMainIndicator(m)}
                  title={m === 'NONE' ? '清空所有主图指标' : `点击叠加或取消 ${m}（支持与布林带/均线同显）`}
                >
                  {m === 'NONE' ? '无' : m}
                </button>
              );
            })}

            <span style={{ color: 'var(--text-muted)', fontSize: 10.5, marginLeft: 4 }}>副图(1-3):</span>
            {SUB_INDICATOR_OPTIONS.map((opt) => {
              const active = subIndicators.includes(opt.key);
              return (
                <button
                  key={opt.key}
                  type="button"
                  className={`btn btn-sm ${active ? 'btn-teal' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => toggleSubIndicator(opt.key)}
                >
                  {opt.label}
                </button>
              );
            })}
            <button
              type="button"
              className={`btn btn-sm ${showParamEditor ? 'btn-primary' : 'btn-ghost'}`}
              style={{ height: 21, padding: '0 5px' }}
              onClick={() => setShowParamEditor((v) => !v)}
              title="自定义主图与副图指标参数（自动记忆到本地）"
            >
              <Settings2 size={11} />
            </button>
          </div>

          {!replayActive && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap' }}>
              {(resistances.length > 0 || supports.length > 0 || poc != null || volumeProfileBins.length > 0) && (
                <button
                  type="button"
                  className={`btn btn-sm ${showSR ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    clearActiveTemplateSelection();
                    setShowSR((v) => !v);
                  }}
                >
                  <Layers size={10} /> 6流派/筹码
                </button>
              )}
              {trendlines?.victor && (
                <button
                  type="button"
                  className={`btn btn-sm ${showVictor ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    clearActiveTemplateSelection();
                    setShowVictor((v) => !v);
                  }}
                >
                  维克多
                </button>
              )}
              {trendlines?.demark && (
                <button
                  type="button"
                  className={`btn btn-sm ${showDemark ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    clearActiveTemplateSelection();
                    setShowDemark((v) => !v);
                  }}
                >
                  德马克
                </button>
              )}
              {trendlines?.regressionChannel && (
                <button
                  type="button"
                  className={`btn btn-sm ${showRegression ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    clearActiveTemplateSelection();
                    setShowRegression((v) => !v);
                  }}
                >
                  回归通道
                </button>
              )}
              {tradeMarkers && (tradeMarkers.markers.length > 0 || tradeMarkers.avgCostPrice != null) && (
                <button
                  type="button"
                  className={`btn btn-sm ${showTradeMarkers ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  onClick={() => {
                    clearActiveTemplateSelection();
                    setShowTradeMarkers((v) => !v);
                  }}
                >
                  B/S账本({tradeMarkers.markers.length})
                </button>
              )}
              {strategyOptions.length > 0 && (
                <select
                  className="input"
                  value={activeStrategyId}
                  onChange={(e) => handleChangeLiveStrategy(e.target.value)}
                  title="将量化回测提取的策略实时叠加到全市场任意标的 K 线上，显示「策B / 策S」买卖信号点"
                  style={{
                    height: 21,
                    padding: '0 6px',
                    fontSize: 10.5,
                    maxWidth: 158,
                    borderColor: activeStrategyId ? '#7c3aed' : 'var(--border)',
                    color: activeStrategyId ? '#7c3aed' : 'var(--text-secondary)',
                    fontWeight: activeStrategyId ? 700 : 500,
                  }}
                >
                  <option value="">策略B/S: 关闭</option>
                  {strategyOptions.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.builtinPreset ? '★ ' : '⚡ '}
                      {st.name}
                    </option>
                  ))}
                </select>
              )}
              {activeStrategyId && strategySignals.length > 0 && (
                <span
                  className="badge mono"
                  style={{ fontSize: 10, padding: '1px 5px', background: 'rgba(124, 58, 237, 0.14)', color: '#7c3aed' }}
                  title={strategySignals.slice(-3).map((s) => `${s.date} ${s.side === 'BUY' ? '策B' : '策S'} @${s.price}: ${s.reason}`).join('\n')}
                >
                  策B:{strategySignals.filter((s) => s.side === 'BUY').length}/策S:{strategySignals.filter((s) => s.side === 'SELL').length}
                </span>
              )}
            </div>
          )}
        </div>
        )}

        {/* Optional Inline Parameter Gear Panel */}
        {showParamEditor && (
          <div
            style={{
              padding: '7px 10px',
              borderRadius: 6,
              border: '1px solid var(--border-strong)',
              background: 'var(--bg-soft)',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
              gap: 8,
              fontSize: 11,
            }}
          >
            {(['MA', 'EMA', 'BOLL', 'MACD', 'KDJ', 'RSI', 'BIAS'] as (keyof IndicatorParamsMap)[]).map((k) => (
              <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <strong className="mono" style={{ minWidth: 36 }}>{k}</strong>
                <input
                  className="input mono"
                  style={{ height: 24, padding: '2px 6px', fontSize: 11 }}
                  defaultValue={(storedPrefs.params[k] || DEFAULT_INDICATOR_PARAMS[k]).join(',')}
                  onBlur={(e) => updateIndicatorParam(k, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') updateIndicatorParam(k, (e.target as HTMLInputElement).value);
                  }}
                />
              </label>
            ))}
          </div>
        )}

        {/* Blind Replay Control Strip */}
        {replayActive && (
          <div
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(245, 158, 11, 0.45)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
              fontSize: 11.5,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
              <strong style={{ color: '#f59e0b' }}>盲测回放中</strong>
              <span className="mono">
                {effectiveKlines[effectiveKlines.length - 1]?.date} ({replayCutIdx + 1}/{truncatedKlines.length})
              </span>
              <button type="button" className="btn btn-sm btn-primary" style={{ height: 24 }} onClick={() => setReplayPlaying((v) => !v)}>
                {replayPlaying ? <Pause size={12} /> : <Play size={12} />} {replayPlaying ? '暂停' : '播放'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                style={{ height: 24 }}
                disabled={replayCutIdx >= truncatedKlines.length - 1}
                onClick={() => setReplayCutIdx((prev) => Math.min(Math.max(0, truncatedKlines.length - 1), prev + 1))}
              >
                <SkipForward size={12} /> +1根
              </button>
              <select
                className="input"
                style={{ width: 72, height: 24, fontSize: 11, padding: '0 4px' }}
                value={replaySpeedMs}
                onChange={(e) => setReplaySpeedMs(Number(e.target.value))}
              >
                <option value={1200}>慢速</option>
                <option value={650}>标准</option>
                <option value={300}>极速</option>
              </select>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-danger btn-sm" style={{ height: 24 }} disabled={simPosPrice != null} onClick={handleSimBuy}>
                模拟买入
              </button>
              <button type="button" className="btn btn-teal btn-sm" style={{ height: 24 }} disabled={simPosPrice == null} onClick={handleSimSell}>
                模拟卖出
              </button>
              <span className="mono" style={{ fontWeight: 700 }}>
                净值 {simEquity.toFixed(1)} · 回撤 {simMaxDD.toFixed(1)}%
              </span>
            </div>
          </div>
        )}

        {/* Blind Replay Final Summary */}
        {replaySummary && !replayActive && (
          <div
            style={{
              padding: '6px 10px',
              borderRadius: 7,
              background: 'rgba(16, 185, 129, 0.12)',
              border: '1px solid rgba(16, 185, 129, 0.35)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: 11.5,
            }}
          >
            <span>
              <strong>盲测战绩：</strong> 模拟收益 <b className="mono">{replaySummary.totalRetPct >= 0 ? '+' : ''}{replaySummary.totalRetPct}%</b> vs 买入持有{' '}
              <b className="mono">{replaySummary.buyHoldPct >= 0 ? '+' : ''}{replaySummary.buyHoldPct}%</b> · 最大回撤{' '}
              <b className="mono">{replaySummary.maxDdPct}%</b> · 成交 {replaySummary.tradesCount} 笔
              {replaySummary.winRatePct != null ? ` · 胜率 ${replaySummary.winRatePct}%` : ''}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReplaySummary(null)}>
              <X size={12} />
            </button>
          </div>
        )}

        {/* Persistent Drawing Breakout Alerts */}
        {!effectiveReplayActive && drawingAlerts.length > 0 && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {drawingAlerts.map((al, i) => (
              <span key={al.id || i} className="badge badge-crimson" style={{ fontSize: 11 }} title={al.actionAdvice}>
                <AlertTriangle size={11} /> {al.ruleName}（现 {al.actualValue} / 线 {al.threshold}）
              </span>
            ))}
          </div>
        )}

        {/* Main Canvas Row: Left Vertical Professional Drawing Toolbar + klinecharts Canvas */}
        <div
          ref={isFs ? fsCanvasRowRef : canvasRowRef}
          style={{
            display: 'flex',
            gap: 5,
            alignItems: 'stretch',
            minWidth: 0,
            width: '100%',
            overflow: 'hidden',
            ...(useFill ? { flex: 1, minHeight: 0 } : {}),
          }}
        >
          {showSideToolbar && !effectiveReplayActive && (
            <div
              style={{
                width: 30,
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 3,
                padding: '4px 2px',
                borderRadius: 6,
                border: '1px solid var(--border)',
                background: 'var(--bg-soft)',
              }}
            >
              {[
                { id: 'none' as const, icon: <CrosshairIcon size={13} />, title: '十字光标 / 退出画线' },
                { id: 'trendline' as const, icon: <TrendingUp size={13} />, title: '趋势线（自动持久保存并参与盘中突破预警）' },
                { id: 'rayLine' as const, icon: <ArrowUpRight size={13} />, title: '射线（Ray Line）' },
                { id: 'hline' as const, icon: <Minus size={13} />, title: '水平支撑/压力预警线（自动持久保存）' },
                { id: 'parallelStraightLine' as const, icon: <SlidersHorizontal size={13} />, title: '平行通道（Parallel Channel）' },
                { id: 'fibonacciLine' as const, icon: <GitCommitHorizontal size={13} />, title: '斐波那契回撤（Fibonacci）' },
                { id: 'measureRuler' as const, icon: <Ruler size={13} />, title: '测距尺（自动计算涨跌幅/振幅/K线根数/累计成交额）' },
              ].map((tool) => (
                <button
                  key={tool.id}
                  type="button"
                  disabled={tool.id !== 'none' && drawingMutationsDisabled}
                  onClick={() => setActiveDrawTool(tool.id)}
                  title={tool.title}
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: 4,
                    border: 'none',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: activeDrawTool === tool.id ? 'var(--navy)' : 'transparent',
                    color: activeDrawTool === tool.id ? '#ffffff' : 'var(--text-secondary)',
                  }}
                >
                  {tool.icon}
                </button>
              ))}

              <div style={{ width: 18, height: 1, background: 'var(--border)', margin: '2px 0' }} />

              <button
                type="button"
                onClick={cycleMagnet}
                title={`磁吸模式：${magnetMode === 'strong_magnet' ? '强磁吸(紧贴K线OHLC)' : magnetMode === 'weak_magnet' ? '弱磁吸' : '关闭'}（点击切换）`}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 4,
                  border: 'none',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: magnetMode !== 'normal' ? 'rgba(245, 158, 11, 0.2)' : 'transparent',
                  color: magnetMode === 'strong_magnet' ? '#f59e0b' : magnetMode === 'weak_magnet' ? '#38bdf8' : 'var(--text-muted)',
                }}
              >
                <Magnet size={13} />
              </button>

              <button
                type="button"
                onClick={() => setDrawingsVisible((v) => !v)}
                title={drawingsVisible ? '一键隐藏画线' : '显示画线'}
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 4,
                  border: 'none',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'transparent',
                  color: drawingsVisible ? 'var(--text-secondary)' : '#f59e0b',
                }}
              >
                {drawingsVisible ? <Eye size={13} /> : <EyeOff size={13} />}
              </button>

              <button
                type="button"
                onClick={handleClearAllDrawings}
                disabled={drawingMutationsDisabled}
                title="清空画线"
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 4,
                  border: 'none',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'transparent',
                  color: 'var(--crimson)',
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          )}

          {bars.length === 0 ? (
            <div style={{ flex: 1, height: effectiveH, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 12, border: '1px solid var(--border)', borderRadius: 6 }}>
              暂无 K 线数据
            </div>
          ) : (
            <KlineCanvasCore
              key={drawingScope}
              chartHeight={effectiveH}
              bars={bars}
              timeframe={timeframe}
              secid={secid}
              currencySymbol={currencySymbol}
              upColor={upColor}
              downColor={downColor}
              mainIndicators={mainIndicators}
              subIndicators={subIndicators}
              indicatorParams={storedPrefs.params}
              yAxisScale={yAxisScale}
              magnetMode={magnetMode}
              activeDrawTool={activeDrawTool}
              onDrawToolConsumed={() => setActiveDrawTool('none')}
              drawingsVisible={drawingsVisible}
              crosshairMode={crosshairMode}
              showCurrentPriceLine={showCurrentPriceLine}
              replayActive={replayActive}
              effectiveReplayActive={effectiveReplayActive}
              showSR={showSR}
              showVictor={showVictor}
              showDemark={showDemark}
              showRegression={showRegression}
              showTradeMarkers={showTradeMarkers}
              resistances={resistances}
              supports={supports}
              poc={poc}
              volumeProfileBins={volumeProfileBins}
              turtleStop2N={turtleStop2N}
              trendlines={trendlines}
              tradeMarkers={effectiveTradeMarkers}
              strategySignals={strategySignals}
              simTrades={simTrades}
              simPosPrice={simPosPrice}
              persistedDrawings={drawings}
              onDrawingCreated={handleDrawingCreated}
              botPriceAlerts={effectiveReplayActive ? EMPTY_BOT_ALERTS : botPriceAlerts}
              onAddBotPriceAlert={effectiveReplayActive ? undefined : onAddBotPriceAlert}
              onDeleteBotPriceAlert={effectiveReplayActive ? undefined : onDeleteBotPriceAlert}
              tooltipShowType={tooltipShowType}
              isActive={isActive}
              onActivateRuler={drawingMutationsDisabled ? undefined : () => {
                setActiveDrawTool('measureRuler');
                onToast?.('已激活区间测距尺：点击 K 线起点与终点即可查看区间涨跌幅与 K 线根数');
              }}
              onQuickHlineAtPrice={drawingMutationsDisabled ? undefined : handleQuickHlineAtPrice}
              onQuickTimeframe={onChangeTimeframe ? (tf) => onChangeTimeframe(tf as TF) : undefined}
              onCanvasContextMenu={openCanvasContextMenu}
              onFreehandChanged={handleFreehandChanged}
              onDrawingDeleted={handleDrawingDeleted}
              drawingMutationsDisabled={drawingMutationsDisabled}
              chartApiRef={chartApiRef}
            />
          )}
        </div>

        {/* 26px Compact Methodology Preset Strip (S1-S5 + Naked K + Card Jumps + Manage Templates) */}
        {!isUltraCompact && (() => {
          const activeTpl = allTemplates.find((x) => x.id === currentTemplateId) || null;
          const activeCards = resolveTemplateVisibleCards(activeTpl, availableMethodologyIds);
          return (
            <div className="kline-preset-bar no-print">
              <div className="kline-preset-pills">
                <span style={{ fontSize: 10, color: 'var(--text-muted)', whiteSpace: 'nowrap', marginRight: 2 }}>
                  方法论预设:
                </span>
                {BUILTIN_CHART_TEMPLATES.map((tpl) => {
                  const isSel = currentTemplateId === tpl.id;
                  const visibleCards = resolveTemplateVisibleCards(tpl, availableMethodologyIds);
                  const cardHint = visibleCards.length ? ` [${visibleCards.join(' / ')}]` : '';
                  const tfHint = tpl.recommendedTimeframes?.length ? ` · 推荐周期: ${tpl.recommendedTimeframes.join('/')}` : '';
                  const descText = resolveTemplateDescription(tpl, availableMethodologyIds);
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      className={`kline-preset-btn ${isSel ? 'active' : ''}`}
                      onClick={() => applyTemplate(tpl)}
                      title={`${tpl.name}${cardHint}${tfHint}${descText ? `\n${descText}` : ''}`}
                    >
                      {tpl.shortLabel || tpl.name}
                    </button>
                  );
                })}
                {storedPrefs.customTemplates.slice(0, 3).map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className={`kline-preset-btn ${currentTemplateId === tpl.id ? 'active' : ''}`}
                    onClick={() => applyTemplate(tpl)}
                    title={`自定义模板：${tpl.name}`}
                  >
                    ● {tpl.name}
                  </button>
                ))}
                <button
                  type="button"
                  className="kline-preset-btn"
                  onClick={handleSaveCustomTemplate}
                  title="管理预设与保存自定义指标模板"
                >
                  <BookmarkPlus size={10} /> 管理模板
                </button>
              </div>
              {activeCards.length > 0 ? (
                <div className="kline-preset-cards">
                  {activeCards.map((cid) => (
                    <button
                      key={cid}
                      type="button"
                      className="kline-preset-card-chip mono"
                      onClick={() => openMethodologyCard(cid)}
                      title={`打开方法论原卡 ${cid}`}
                    >
                      {cid}
                    </button>
                  ))}
                </div>
              ) : (
                activeTpl &&
                activeTpl.subsystemTag &&
                activeTpl.subsystemTag !== '裸K' && (
                  <div className="kline-preset-cards">
                    <span
                      className="badge badge-muted mono"
                      style={{ fontSize: 10, padding: '0 6px' }}
                      title="当前工作区未收录该子体系关联卡片，已套用指标与图层组合"
                    >
                      {activeTpl.subsystemTag} 子体系
                    </span>
                  </div>
                )
              )}
            </div>
          );
        })()}

        {/* Active Persisted Drawings & Bot Alert Chips Bar (click × to remove effortlessly) */}
        {!effectiveReplayActive && (drawings.length > 0 || botPriceAlerts.length > 0) && (
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center', fontSize: 10.5 }}>
            {botPriceAlerts.map((al) => (
              <span
                key={`chip-al-${al.id}`}
                className="badge badge-amber mono"
                style={{ fontSize: 10, padding: '1px 6px', cursor: onDeleteBotPriceAlert ? 'pointer' : 'default' }}
                onClick={() => onDeleteBotPriceAlert?.(al.id)}
                title="点击移除该 Bot 价格预警线"
              >
                🔔 {al.condition === 'price_above' ? '≥' : '≤'}
                {al.price.toFixed(2)} ×
              </span>
            ))}
            {drawings.map((d) => (
              <span
                key={`chip-dr-${d.id}`}
                className="badge badge-navy mono"
                style={{ fontSize: 10, padding: '1px 6px', cursor: 'pointer' }}
                onClick={() => handleDrawingDeleted(d.id)}
                aria-disabled={drawingMutationsDisabled}
                title="点击删除该持久化预警画线"
              >
                ★ {d.label || (d.type === 'hline' ? `水平线 ${d.price}` : '趋势线')} ×
              </span>
            ))}
          </div>
        )}

        {drawingsError?.scope === drawingScope && <div role="alert">{drawingsError.message}</div>}
        {!effectiveReplayActive && !currentDrawings && drawingsError?.scope !== drawingScope && <div role="status">正在同步当前周期的画线…</div>}

        {activeDrawTool !== 'none' && !drawingMutationsDisabled && (
          <div style={{ fontSize: 11, color: '#f59e0b', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>
              画线模式已激活：请在 K 线图上点击定位锚点（当前磁吸：
              {magnetMode === 'strong_magnet' ? '强磁吸' : magnetMode === 'weak_magnet' ? '弱磁吸' : '关'}）
            </span>
            <button type="button" className="btn btn-ghost btn-sm" style={{ height: 20, fontSize: 10.5 }} onClick={() => setActiveDrawTool('none')}>
              <RotateCcw size={10} /> 取消
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {!isFullscreen && renderChartBody(height, false, fillHeight)}

      {isFullscreen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            width: '100vw',
            height: '100vh',
            zIndex: 'var(--z-fullscreen)' as unknown as number,
            background: 'var(--bg-elev)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              height: 40,
              flexShrink: 0,
              padding: '0 14px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--bg-sidebar)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <strong style={{ fontSize: 13.5, color: 'var(--text)' }}>
              {title || '专业 K 线引擎'} · 全屏 K 线视图（盲测回放 / 6流派点位 / 筹码峰 / 画线预警 / B/S 账本）
            </strong>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setIsFullscreen(false)}
              title="退出全屏 (ESC)"
            >
              <Minimize2 size={13} /> 退出全屏 (ESC)
            </button>
          </div>
          <div style={{ flex: 1, minHeight: 0, padding: '8px 12px', display: 'flex', flexDirection: 'column' }}>
            {renderChartBody(fsMeasuredH, true, true)}
          </div>
        </div>
      )}

      {templateModalOpen && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 'var(--z-modal)' as unknown as number }}
          onClick={() => setTemplateModalOpen(false)}
        >
          <div className="modal-box" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <strong style={{ fontSize: 14 }}>图表方法论预设与模板管理</strong>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTemplateModalOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  保存当前组合为自定义模板（主图: {mainIndicatorSummaryLabel} · 副图: {subIndicators.join('/') || '无'}）
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="input"
                    autoFocus
                    placeholder="模板名称（例如：龙头低吸模板）"
                    value={templateNameDraft}
                    onChange={(e) => setTemplateNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleConfirmSaveTemplate();
                    }}
                  />
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleConfirmSaveTemplate}>
                    保存模板
                  </button>
                </div>
              </div>

              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 6 }}>
                  五大方法论子体系预设（点击套用，点击卡号直达原卡）
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 220, overflowY: 'auto' }}>
                  {BUILTIN_CHART_TEMPLATES.map((tpl) => {
                    const visibleCards = resolveTemplateVisibleCards(tpl, availableMethodologyIds);
                    const descText = resolveTemplateDescription(tpl, availableMethodologyIds);
                    return (
                    <div
                      key={tpl.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '6px 8px',
                        borderRadius: 6,
                        border: `1px solid ${currentTemplateId === tpl.id ? 'var(--navy)' : 'var(--border)'}`,
                        background: currentTemplateId === tpl.id ? 'color-mix(in srgb, var(--navy) 6%, var(--bg-elev))' : 'var(--bg-soft)',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>{tpl.name}</div>
                        <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{descText}</div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        {visibleCards.length > 0 ? (
                          visibleCards.slice(0, 3).map((cid) => (
                            <button
                              key={cid}
                              type="button"
                              className="kline-preset-card-chip mono"
                              onClick={() => openMethodologyCard(cid)}
                            >
                              {cid}
                            </button>
                          ))
                        ) : (
                          tpl.subsystemTag &&
                          tpl.subsystemTag !== '裸K' && (
                            <span className="badge badge-muted mono" style={{ fontSize: 10 }}>
                              {tpl.subsystemTag}
                            </span>
                          )
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ height: 22, fontSize: 11 }}
                          onClick={() => {
                            applyTemplate(tpl);
                            setTemplateModalOpen(false);
                          }}
                        >
                          套用
                        </button>
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>

              {storedPrefs.customTemplates.length > 0 && (
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 6 }}>
                    我的自定义模板 ({storedPrefs.customTemplates.length})
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 130, overflowY: 'auto' }}>
                    {storedPrefs.customTemplates.map((tpl) => (
                      <div
                        key={tpl.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          padding: '5px 8px',
                          borderRadius: 5,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-elev)',
                        }}
                      >
                        <span style={{ fontSize: 12, fontWeight: 600 }}>
                          {tpl.name}{' '}
                          <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                            ({resolveTemplateMainIndicators(tpl).join('+') || '裸K'})
                          </span>
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ height: 22, fontSize: 11 }}
                            onClick={() => {
                              applyTemplate(tpl);
                              setTemplateModalOpen(false);
                            }}
                          >
                            套用
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ height: 22, fontSize: 11, color: 'var(--crimson)' }}
                            onClick={() => handleDeleteCustomTemplate(tpl.id)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-sm" onClick={() => setTemplateModalOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {ctxMenu && (() => {
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
        const menuW = 264;
        const menuH = 440;
        const left = Math.max(8, Math.min(ctxMenu.x, vw - menuW - 8));
        const top = Math.max(8, Math.min(ctxMenu.y, vh - menuH - 8));
        const itemBtnStyle: React.CSSProperties = {
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '6px 10px',
          border: 'none',
          background: 'transparent',
          color: 'var(--text)',
          fontSize: 12,
          textAlign: 'left',
          cursor: 'pointer',
          borderRadius: 5,
        };
        const quickTfs: { key: KlineTimeframeV4; label: string }[] = [
          { key: '5m', label: '5分' },
          { key: '15m', label: '15分' },
          { key: '30m', label: '30分' },
          { key: '60m', label: '60分' },
          { key: 'day', label: '日K' },
          { key: 'week', label: '周K' },
          { key: 'month', label: '月K' },
        ];
        return (
          <div
            ref={ctxMenuRef}
            className="no-print"
            role="menu"
            aria-label="K线画布快捷菜单"
            style={{
              position: 'fixed',
              left,
              top,
              width: menuW,
              maxHeight: vh - 16,
              overflowY: 'auto',
              zIndex: 'var(--z-confirm)' as unknown as number,
              background: 'var(--bg-elev)',
              border: '1px solid var(--border-strong)',
              borderRadius: 8,
              boxShadow: 'var(--shadow-lg)',
              padding: 5,
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {/* 1. 切换周期 */}
            <div style={{ padding: '4px 6px' }}>
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                <Clock size={11} /> 1. 切换周期
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                {quickTfs.map((tfItem) => (
                  <button
                    key={tfItem.key}
                    type="button"
                    disabled={!onChangeTimeframe}
                    onClick={() => {
                      onChangeTimeframe?.(tfItem.key as TF);
                      closeCtxMenu();
                    }}
                    className={`btn btn-sm ${timeframe === tfItem.key ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ height: 21, padding: '0 6px', fontSize: 10.5 }}
                  >
                    {tfItem.label}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ height: 1, background: 'var(--border)', margin: '2px 4px' }} />

            {/* 2. 应用指标组 / 模板 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={() => setCtxSubPanel((p) => (p === 'template' ? 'none' : 'template'))}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Layers size={13} color="var(--navy)" /> 2. 应用指标组 / 模板
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {mainIndicatorSummaryLabel} {ctxSubPanel === 'template' ? '▾' : '▸'}
              </span>
            </button>
            {ctxSubPanel === 'template' && (
              <div style={{ padding: '4px 8px 6px', background: 'var(--bg-soft)', borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 3 }}>
                {allTemplates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ justifyContent: 'flex-start', height: 24, fontSize: 11.5 }}
                    onClick={() => {
                      applyTemplate(tpl);
                      closeCtxMenu();
                    }}
                  >
                    {tpl.builtin ? '★ ' : '● '}
                    {tpl.name}
                  </button>
                ))}
              </div>
            )}

            {/* 3. 切换十字线模式 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={handleCtxCycleCrosshair}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <CrosshairIcon size={13} /> 3. 十字线模式
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--navy)', fontWeight: 700 }}>
                {crosshairMode === 'normal' ? '常规' : crosshairMode === 'follow' ? '跟随' : '关闭'}
              </span>
            </button>

            {/* 4. 显隐现价线 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={() => {
                setShowCurrentPriceLine((v) => !v);
                closeCtxMenu();
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Minus size={13} /> 4. 显隐现价线
              </span>
              <span style={{ fontSize: 11, color: showCurrentPriceLine ? 'var(--emerald)' : 'var(--text-muted)' }}>
                {showCurrentPriceLine ? '已显示' : '已隐藏'}
              </span>
            </button>

            {/* 5. 显隐筹码峰 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={() => {
                const next = !showSR;
                clearActiveTemplateSelection();
                setShowSR(next);
                if (next && volumeProfileBins.length === 0 && poc == null && resistances.length === 0 && supports.length === 0) {
                  onToast?.('已开启筹码峰/支撑压力图层（当前视图暂无筹码分布数据，可打开全屏深研查看）');
                }
                closeCtxMenu();
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {showSR ? <Eye size={13} /> : <EyeOff size={13} />} 5. 显隐筹码峰 / 支撑压力
              </span>
              <span style={{ fontSize: 11, color: showSR ? 'var(--emerald)' : 'var(--text-muted)' }}>
                {showSR ? '已开启' : '已关闭'}
              </span>
            </button>

            {/* 6. 显隐买卖点 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={() => {
                clearActiveTemplateSelection();
                setShowTradeMarkers((v) => !v);
                closeCtxMenu();
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Check size={13} /> 6. 显隐 B/S 买卖点
              </span>
              <span style={{ fontSize: 11, color: showTradeMarkers ? 'var(--emerald)' : 'var(--text-muted)' }}>
                {showTradeMarkers ? '已开启' : '已关闭'}
              </span>
            </button>

            <div style={{ height: 1, background: 'var(--border)', margin: '2px 4px' }} />

            {/* 7. 开启画线工具（趋势线/水平线） */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '4px 10px', gap: 6 }}>
              <span style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <TrendingUp size={13} /> 7. 画线工具
              </span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  disabled={drawingMutationsDisabled}
                  title={effectiveReplayActive ? `历史回溯态（${replayCutoffDate || '回溯中'}）下画线工具已禁用` : undefined}
                  className={`btn btn-sm ${activeDrawTool === 'trendline' ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                  onClick={() => {
                    if (drawingMutationsDisabled) return;
                    setActiveDrawTool('trendline');
                    closeCtxMenu();
                  }}
                >
                  趋势线
                </button>
                <button
                  type="button"
                  disabled={drawingMutationsDisabled}
                  title={effectiveReplayActive ? `历史回溯态（${replayCutoffDate || '回溯中'}）下画线工具已禁用` : undefined}
                  className={`btn btn-sm ${activeDrawTool === 'hline' ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ height: 22, padding: '0 6px', fontSize: 11 }}
                  onClick={() => {
                    if (drawingMutationsDisabled) return;
                    setActiveDrawTool('hline');
                    closeCtxMenu();
                  }}
                >
                  水平线
                </button>
              </div>
            </div>

            {/* 8. 添加价格预警 */}
            <button
              type="button"
              disabled={isReplaying}
              title={
                isReplaying
                  ? `历史回溯态（${replayCutoffDate || '回溯中'}）下已静默价格预警创建`
                  : undefined
              }
              style={{
                ...itemBtnStyle,
                opacity: isReplaying ? 0.45 : 1,
                cursor: isReplaying ? 'not-allowed' : 'pointer',
              }}
              onClick={handleCtxAddPriceAlert}
              onMouseEnter={(e) => !isReplaying && (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <BellPlus size={13} color="var(--amber)" /> 8. 添加价格预警
              </span>
              <span
                className="mono"
                style={{
                  fontSize: 11,
                  color: isReplaying ? 'var(--text-muted)' : 'var(--amber)',
                  fontWeight: isReplaying ? 400 : 700,
                }}
              >
                {isReplaying
                  ? '回溯禁用'
                  : ctxMenu.clickPrice != null
                  ? ctxMenu.clickPrice.toFixed(2)
                  : bars[bars.length - 1]?.close?.toFixed(2) ?? '--'}
              </span>
            </button>

            {/* 9. 加入 / 移动自选分组 */}
            <button
              type="button"
              disabled={!secid || ctxBusy || isReplaying}
              title={
                isReplaying
                  ? `历史回溯态（${replayCutoffDate || '回溯中'}）下已静默自选分组变更`
                  : undefined
              }
              style={{
                ...itemBtnStyle,
                opacity: !secid || isReplaying ? 0.45 : 1,
                cursor: !secid || isReplaying ? 'not-allowed' : 'pointer',
              }}
              onClick={() => {
                if (isReplaying) return;
                setCtxSubPanel((p) => (p === 'group' ? 'none' : 'group'));
              }}
              onMouseEnter={(e) => secid && !isReplaying && (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <FolderPlus size={13} color="var(--teal)" /> 9. 加入 / 移动自选分组
              </span>
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {isReplaying ? '回溯禁用' : ctxSubPanel === 'group' ? '▾' : '▸'}
              </span>
            </button>
            {ctxSubPanel === 'group' && secid && !isReplaying && (
              <div style={{ padding: '4px 8px 6px', background: 'var(--bg-soft)', borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 3 }}>
                {loadingGroups ? (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', padding: '2px 4px' }}>读取分组中…</span>
                ) : watchlistGroups.length === 0 ? (
                  <button
                    type="button"
                    disabled={ctxBusy || isReplaying}
                    className="btn btn-ghost btn-sm"
                    style={{ justifyContent: 'flex-start', height: 24, fontSize: 11.5 }}
                    onClick={() => handleCtxMoveToGroup({ name: '默认自选' })}
                  >
                    默认自选
                  </button>
                ) : (
                  watchlistGroups.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={ctxBusy || isReplaying}
                      className="btn btn-ghost btn-sm"
                      style={{ justifyContent: 'space-between', height: 24, fontSize: 11.5 }}
                      onClick={() => handleCtxMoveToGroup(g)}
                    >
                      <span>{g.name}</span>
                      {g.count != null && <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>{g.count}</span>}
                    </button>
                  ))
                )}
              </div>
            )}

            {/* 10. 移出自选 */}
            <button
              type="button"
              disabled={!secid || ctxBusy || isReplaying}
              title={
                isReplaying
                  ? `历史回溯态（${replayCutoffDate || '回溯中'}）下已静默移出自选操作`
                  : undefined
              }
              style={{
                ...itemBtnStyle,
                color: 'var(--crimson)',
                opacity: !secid || isReplaying ? 0.45 : 1,
                cursor: !secid || isReplaying ? 'not-allowed' : 'pointer',
              }}
              onClick={handleCtxRemoveFromWatchlist}
              onMouseEnter={(e) => secid && !isReplaying && (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Trash2 size={13} /> 10. 移出自选
              </span>
              {isReplaying && <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>回溯禁用</span>}
            </button>

            <div style={{ height: 1, background: 'var(--border)', margin: '2px 4px' }} />

            {/* 11. 打开全屏深研 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={handleCtxOpenFullscreen}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Maximize2 size={13} color="var(--navy)" /> 11. 打开全屏深研
              </span>
            </button>

            {/* 12. 重置默认视图 */}
            <button
              type="button"
              style={itemBtnStyle}
              onClick={handleCtxResetView}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <RotateCcw size={13} /> 12. 重置默认视图
              </span>
            </button>
          </div>
        );
      })()}
    </>
  );
}
