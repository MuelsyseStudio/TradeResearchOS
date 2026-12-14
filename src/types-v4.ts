import type React from 'react';
import type {
  DailyKlinePoint,
  KlineTimeframe,
  SecurityDetailData,
  WatchlistIntradayData,
} from './types';

export type KlineTimeframeV4 = KlineTimeframe | 'month' | '30m' | '5m';

export type ReplayModuleSupport = 'full_snapshot' | 'archived_packet' | 'live_only_muted';

export interface ReplayState {
  asOfDate: string | null;
  isReplaying: boolean;
  availableDates: string[];
  archivedPacketDates: string[];
  loadingDates: boolean;
  calendarUnavailable?: boolean;
  partialCalendar?: boolean;
  setReplayDate: (date: string | null) => void;
  stepTradingDay: (delta: -1 | 1) => void;
  exitReplay: () => void;
}

export interface WatchlistGroup {
  id: string;
  name: string;
  color?: string;
  order?: number;
  count?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ObservabilityJobItem {
  id: string;
  type: string;
  module: 'quant' | 'kb' | 'scheduler' | 'backfill' | 'other' | string;
  label: string;
  status: 'running' | 'queued' | 'completed' | 'failed' | 'cancelled' | string;
  progressPct: number;
  message?: string | null;
  error?: string | null;
  retryable?: boolean;
  cancellable?: boolean;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface ObservabilityChannelStat {
  channelId: string;
  label: string;
  requests: number;
  successes: number;
  failures: number;
  successRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  lastErrorCode: string | null;
  status: 'healthy' | 'degraded' | 'down' | 'idle' | string;
}

export interface ObservabilityBackfillSlot {
  key: 'dr001' | 'pbcOmo' | 'lhb' | 'marginMarket' | 'marginStocks' | 'etfOfficialShares' | string;
  label: string;
  missingCount: number;
  latestDate: string | null;
  status: 'ok' | 'gap' | 'error' | string;
}

export interface ObservabilityCheckpoint {
  id: string;
  market: string;
  status: 'done' | 'running' | 'paused' | 'error' | string;
  completed: number;
  total: number;
  updatedAt?: string | null;
}

export interface ObservabilityPipelineSnapshot {
  ok: boolean;
  generatedAt: string;
  summary: {
    runningJobs: number;
    failedJobs: number;
    pendingGapCount: number;
    degradedChannels: number;
    degradedMode: boolean;
  };
  jobs: ObservabilityJobItem[];
  scheduler: {
    enabled: boolean;
    paused: boolean;
    inTradingWindow: boolean;
    nextRunAt: string | null;
    lastRuns: Record<string, any>;
    logs: any[];
  };
  backfill: {
    slots: ObservabilityBackfillSlot[];
    pendingDates: string[];
    pendingProposalCount: number;
  };
  quantSync: {
    available: boolean;
    checkpoints: ObservabilityCheckpoint[];
  };
  channels: {
    degradedMode: boolean;
    windowMinutes: number;
    items: ObservabilityChannelStat[];
  };
}

export interface ReplayDatesResponse {
  ok: boolean;
  latestDate: string | null;
  availableDates: string[];
  archivedPacketDates: string[];
  confirmedCalendarDates?: string[];
  confirmedCalendarAvailable?: boolean;
  unconfirmedArchivedPacketDates?: string[];
  degraded?: boolean;
  partialCalendar?: boolean;
  errorCode?: string;
  code?: string;
  error?: string;
  source?: string;
}

export interface SecurityChartV4TimeframeMeta {
  timeframe?: KlineTimeframeV4 | 'intraday' | string;
  tf?: string;
  interval?: string;
  [key: string]: unknown;
}

export interface SecurityChartV4KlinePoint extends DailyKlinePoint {
  time?: string;
  preClose?: number | null;
  turnoverRate?: number | null;
  volume?: number | null;
  amount?: number | null;
  periodEndDate?: string | null;
  endDate?: string | null;
  isPartial?: boolean;
  aggregatedFromDaily?: boolean;
  timeframe?: KlineTimeframeV4 | 'intraday' | string;
  tf?: string;
  interval?: string;
  meta?: SecurityChartV4TimeframeMeta | null;
}

export type SecurityChartV4Quote = SecurityDetailData['quote'] & {
  secid?: string;
  code?: string;
  name?: string;
  market?: SecurityDetailData['marketKind'] | string;
  close?: number | null;
  changePct?: number | null;
  change?: number | null;
  vol?: number | null;
  amount?: number | null;
  amt?: number | null;
  turnoverRate?: number | null;
  pe?: number | null;
  marketCap?: number | null;
  liveQuote?: null;
  date?: string;
  barDate?: string;
  tradeDate?: string;
  quoteNote?: string;
};

export interface SecurityChartV4QuoteMeta {
  verified: boolean;
  isFallbackKline: boolean;
  source: string;
  observedAt: string;
  tradeDate: string | null;
  adjustMode?: string;
  replayAnchor?: string | null;
  asOfDate?: string | null;
  coverageLimited?: boolean;
  coverageReason?: string | null;
  coverageMessage?: string | null;
  earliestAvailableDate?: string | null;
  verifiedUnadjusted?: boolean;
}

export interface SecurityChartV4Response
  extends Omit<SecurityDetailData, 'timeframe' | 'quote' | 'quoteMeta' | 'intraday' | 'klines'> {
  timeframe?: KlineTimeframeV4 | 'intraday';
  tf?: string;
  interval?: string;
  meta?: SecurityChartV4TimeframeMeta | null;
  asOfDate?: string | null;
  klines: SecurityChartV4KlinePoint[];
  quote: SecurityChartV4Quote | null;
  quoteMeta?: SecurityChartV4QuoteMeta | null;
  intraday: (WatchlistIntradayData & { mutedByReplay?: boolean; reason?: string }) | null;
  truncatedByAsOfDate?: boolean;
  asOfClose?: number | null;
  wsUrl?: string | null;
  realtimeWsUrl?: string | null;
  coverageLimited?: boolean;
  coverageReason?: string | null;
  coverageMessage?: string | null;
  earliestAvailableDate?: string | null;
  unsupportedFallback?: boolean;
  warning?: string | null;
  error?: string | null;
}

export interface QuoteColumnDef<T = Record<string, any>> {
  key: string;
  label: string;
  category: 'quote' | 'flow' | 'valuation' | 'signal' | 'forward_return' | 'custom';
  align?: 'left' | 'right' | 'center';
  width?: number;
  minWidth?: number;
  defaultVisible?: boolean;
  sortable?: boolean;
  sortValue?: (row: T) => number | string | null | undefined;
  render: (row: T) => React.ReactNode;
  tooltip?: string;
}

export interface QuoteTableTemplate {
  id: string;
  name: string;
  columns: string[];
  columnWidths?: Record<string, number>;
  fontSize?: number;
  sortKey?: string | null;
  sortDir?: 'asc' | 'desc' | null;
  updatedAt?: string;
}

export interface HoverKlineTarget {
  secid: string;
  code?: string;
  name?: string;
  market?: string;
  price?: number | null;
  changePct?: number | null;
}

export interface OpenFullscreenStockEventDetail {
  secid: string;
  name?: string;
}

export interface AskSlimeBotStockEventDetail {
  secid: string;
  code?: string;
  name?: string;
  prompt?: string;
}

export interface AddPriceAlertEventDetail {
  secid: string;
  name?: string;
  price?: number;
  condition?: 'price_above' | 'price_below';
}

export interface WatchlistUpdatedEventDetail {
  action?: 'add' | 'remove' | 'move' | 'refresh';
  secid?: string;
}

// --- Wave 2: Forward Return Engine (F8) ---
export type ForwardReturnStatus =
  | 'ok'
  | 'partial_horizon'
  | 'suspended_base_day'
  | 'suspended_next_day'
  | 'no_data';

export interface ForwardReturnItem {
  secid: string;
  asOfDate: string;
  asOfClose: number | null;
  next1ClosePct: number | null;
  next1HighPct: number | null;
  next3ClosePct?: number | null;
  next3HighPct?: number | null;
  next5ClosePct: number | null;
  next5HighPct: number | null;
  next10ClosePct?: number | null;
  next10HighPct?: number | null;
  actualTradingDays: number;
  dataSource: 'duckdb' | 'hot_cache' | 'live_fallback' | string;
  status: ForwardReturnStatus;
  statusReason: string | null;
}

export interface ForwardReturnsRequest {
  asOfDate: string;
  horizons?: number[];
  items: Array<{ secid: string; market?: string; baseClose?: number | null }>;
}

export interface ForwardReturnsResponse {
  ok: boolean;
  asOfDate: string;
  results: Record<string, ForwardReturnItem>;
  error?: string;
}

// --- Wave 2: Pluggable Market Hunter (F10) ---
export type HunterMarket = 'CN' | 'US' | 'CB';

export interface HunterMatrixCell {
  key: string;
  label: string;
  tickerCode?: string;
  count: number;
  coveragePct?: number | null;
  leaderName?: string | null;
  leaderSecid?: string | null;
  leaderRole?: '龙一' | '龙二' | '龙三' | string | null;
}

export interface HunterMatrixDayRow {
  date: string;
  totalCount: number;
  cells: HunterMatrixCell[];
}

export type ChainDivergenceStatus =
  | 'mainline'
  | 'divergent_demoted'
  | 'collapsed_excluded'
  | 'neutral'
  | string;

export interface HunterCycleMatrixResponse {
  ok: boolean;
  market: HunterMarket;
  asOfDate: string | null;
  days: number;
  thresholdPct?: number;
  excludeSt?: boolean;
  dates: string[];
  entities: Array<{
    key: string;
    label: string;
    tickerCode?: string;
    totalCount: number;
    activeDays: number;
    leaderName?: string | null;
    leaderSecid?: string | null;
    leaderRole?: '龙一' | '龙二' | '龙三' | string | null;
    chainStatus?: ChainDivergenceStatus | null;
    chainNote?: string | null;
    sectorPct?: number | null;
    redRatio?: number | null;
  }>;
  matrix: HunterMatrixDayRow[];
  globalTrend: Array<{ date: string; count: number; isAsOf?: boolean }>;
  archiveStatus?: { coveredDays: number; backfilled?: boolean };
  chainSummary?: Record<string, any> | null;
  error?: string;
}

export interface HunterEntityTrendResponse {
  ok: boolean;
  market: HunterMarket;
  key: string;
  label: string;
  series: Array<{ date: string; count: number; avgPct?: number | null }>;
  error?: string;
}

export interface HunterPoolStockRow {
  secid: string;
  code: string;
  name: string;
  market: HunterMarket;
  industry?: string | null;
  themes: string[];
  hitDays: number;
  latestHitDate: string;
  leaderBadge?: '龙一' | '龙二' | '龙三' | string | null;
  chainStatus?: ChainDivergenceStatus | null;
  chainNote?: string | null;
  sectorPct?: number | null;
  price: number | null;
  pct: number | null;
  amountYi: number | null;
  turnoverPct: number | null;
  signals: Array<{ signalId: string; label: string; methodCardIds: string[]; tone?: string }>;
  forwardReturn?: ForwardReturnItem | null;
}

export interface HunterScreenPoolResponse {
  ok: boolean;
  market: HunterMarket;
  asOfDate: string | null;
  windowDays: number;
  totalCandidates: number;
  items: HunterPoolStockRow[];
  forwardReturnsAttached?: boolean;
  error?: string;
}

export interface HunterAutoTaskItem {
  id: string;
  name: string;
  market: HunterMarket;
  criteria: Record<string, unknown>;
  filter?: Record<string, unknown>;
  createdAt?: string;
  updatedAt?: string;
  lastRunAt?: string | null;
}

// --- Wave 2: White-Box Signal Matrix, Alert Stream & Replay (F11) ---
export type SignalTimeframe = '15m' | '60m' | 'day' | 'week';
export type SignalBarMode = 'close' | 'realtime';
export type SignalCombineMode = 'AND' | 'OR';

export interface WhiteBoxSignalCatalogItem {
  signalId: string;
  label: string;
  category: 'methodology' | 'technical' | 'strategy' | string;
  school?: string;
  methodCardIds: string[];
  logicHint: string;
  supportedTimeframes: SignalTimeframe[];
}

export interface SignalMatrixSelection {
  signalId: string;
  timeframe: SignalTimeframe;
}

export interface AlertTriggerRecord {
  id: string;
  triggeredAt: string;
  barTime: string;
  market: 'CN' | 'US' | 'HK' | string;
  secid: string;
  code: string;
  name: string;
  signalId: string;
  signalLabel: string;
  timeframe: SignalTimeframe | string;
  barMode: SignalBarMode;
  triggerPrice: number | null;
  triggerPct: number | null;
  ruleCondition?: string | null;
  threshold?: number | string | null;
  methodCardIds: string[];
  read: boolean;
  source: 'live' | 'post_close' | 'replay' | 'price_alert' | string;
  taskId?: string;
  taskName?: string;
}

export interface SignalStreamResponse {
  ok: boolean;
  items: AlertTriggerRecord[];
  total: number;
  unreadCount: number;
  hasMore: boolean;
  error?: string;
}

export interface SignalMonitorTaskItem {
  id: string;
  name: string;
  schedule: 'realtime' | 'post_close' | string;
  selections: SignalMatrixSelection[];
  combineMode: SignalCombineMode;
  barMode: SignalBarMode;
  poolScope: 'watchlist' | 'hunter_active' | 'watchlist_and_hunter' | 'custom' | string;
  secids?: string[];
  enabled?: boolean;
  createdAt?: string;
  lastRunAt?: string | null;
}

export interface SignalReplayRequest {
  selections: SignalMatrixSelection[];
  combineMode: SignalCombineMode;
  barMode: SignalBarMode;
  poolScope: 'watchlist' | 'hunter_active' | 'watchlist_and_hunter' | 'custom';
  secids?: string[];
  startDate: string;
  endDate: string;
}

export interface SignalReplayHitRow extends AlertTriggerRecord {
  forwardReturn?: ForwardReturnItem | null;
  sameDayHighPct?: number | null;
}

export interface SignalReplayResponse {
  ok: boolean;
  scannedCount: number;
  cappedPool?: boolean;
  items: SignalReplayHitRow[];
  summary?: { totalHits: number; win1dPct: number | null; win5dPct: number | null };
  error?: string;
}

// --- 三通道选股扫描引擎 + 组合配额与挤出顺位 + 市值单位校验 ---

export type ThreeChannelKey = 'launch' | 'ambush' | 'independent';
export type ThreeChannelTier =
  | 'core'
  | 'independent'
  | 'independent_watch'
  | 'ambush'
  | 'watch'
  | 'eliminated'
  | 'reject'
  | string;

export type CatalystStatus = 'confirmed' | 'rumor_pending' | 'manual_override' | 'none' | string;

export interface CapUnitAuditMeta {
  unitStatus: 'verified_yi' | 'scaled_from_wan' | 'scaled_from_yuan' | 'degraded_unverified' | string;
  scaleApplied?: number | null;
  sampleCount?: number;
  medianRatio?: number | null;
  sampleChecks?: Array<{
    code: string;
    close?: number | null;
    capYi?: number | null;
    impliedSharesYi?: number | null;
  }>;
  sourceTag?: string;
  warning?: string | null;
}

export interface ThreeChannelChainEvaluationItem {
  key?: string;
  label?: string;
  theme?: string;
  status?: ChainDivergenceStatus;
  chainStatus?: ChainDivergenceStatus;
  chainBadge?: string | null;
  chainNote?: string | null;
  ztCount: number;
  lianbanCount?: number;
  dtCount?: number;
  sectorPct: number | null;
  subBranchAvgPct?: number | null;
  redRatio?: number | null;
  note?: string | null;
}

export interface CatalystEvidenceItem {
  title: string;
  date?: string | null;
  category?: string | null;
  url?: string | null;
  source?: string | null;
  note?: string | null;
  isManualOverride?: boolean;
}

export interface ThreeChannelCandidate {
  secid: string;
  code: string;
  name: string;
  channel: ThreeChannelKey;
  tier: ThreeChannelTier;
  executable?: boolean;
  theme?: string | null;
  industry?: string | null;
  role?: string | null;
  chainStatus?: ChainDivergenceStatus | null;
  chainNote?: string | null;
  price?: number | null;
  close?: number | null;
  pct?: number | null;
  amountYi?: number | null;
  floatCapYi?: number | null;
  turnoverPct?: number | null;
  volRatio?: number | null;
  gain5dPct?: number | null;
  maConvergencePct?: number | null;
  ma20BiasPct?: number | null;
  scoreA?: number | null;
  scoreB?: number | null;
  scoreC?: number | null;
  compositeScore?: number | null;
  score?: number | null;
  kbCardIds?: string[];
  kbGrade?: string | null;
  ma60Exemption?: boolean;
  ma60ExemptionNote?: string | null;
  triggerCondition?: string | null;
  catalystStatus?: CatalystStatus | null;
  catalystEvidence?: CatalystEvidenceItem | null;
  catalystMatches?: CatalystEvidenceItem[];
  catalystOverride?: {
    date: string;
    code: string;
    url: string;
    title?: string;
    note?: string;
    savedAt?: string;
  } | null;
  independentGates?: {
    noVeto?: boolean;
    scoreAOk?: boolean;
    breakoutValid?: boolean;
    catalystConfirmed?: boolean;
    totalScoreOk?: boolean;
  } | null;
  vetoReasons?: string[];
  vetoDetails?: Array<{ code: string; label?: string; detail?: string }>;
  anchors?: any;
  historicalDist?: {
    sampleN?: number;
    insufficientSample?: boolean;
    message?: string;
    t5MedianPct?: number | null;
    t5P20Pct?: number | null;
    t5P80Pct?: number | null;
    t20MedianPct?: number | null;
  } | null;
  [key: string]: any;
}

export interface ThreeChannelFunnelRow {
  channel: ThreeChannelKey;
  label: string;
  stages: Array<{ key: string; label: string; count: number }>;
  rawCount?: number;
  filteredCount?: number;
  qualifiedCount?: number;
  selectedCount?: number;
  watchCount?: number;
  rejectedCount?: number;
}

export type PortfolioQuotaMode = 'incremental_real' | 'standalone_sim';

export interface PortfolioAllocationItem {
  secid?: string;
  code: string;
  name: string;
  channel: ThreeChannelKey | string;
  channelLabel?: string;
  tier?: string;
  theme?: string | null;
  compositeScore?: number | null;
  existingPct: number;
  plannedNewPct?: number;
  plannedPct?: number;
  allocatedPct?: number;
  combinedPct?: number;
  combinedStockPct?: number;
  status?: 'pass' | 'at_cap' | 'capped' | 'zero_untriggered' | string;
  capStatus?: 'ok' | 'near_cap' | string;
  statusNote?: string | null;
  capNote?: string | null;
}

export interface PortfolioSqueezeOutItem {
  secid?: string;
  code: string;
  name: string;
  channel: ThreeChannelKey | string;
  channelLabel?: string;
  tier?: string;
  theme?: string | null;
  compositeScore?: number | null;
  score?: number | null;
  reason?: string;
  squeezeReason?: string;
  reasonCode?:
    | 'theme_quota_full'
    | 'core_slots_full'
    | 'total_cap_reached'
    | 'already_held'
    | 'chase_guard'
    | 'ambush_untriggered'
    | 'catalyst_pending'
    | string;
  reasonLabel?: string;
  squeezeReasonLabel?: string;
  detail?: string;
}

export interface PortfolioAvoidItem {
  secid?: string;
  code: string;
  name: string;
  channel: ThreeChannelKey | string;
  channelLabel?: string;
  compositeScore?: number | null;
  score?: number | null;
  vetoReasons: string[];
  vetoLabels?: string[];
  vetoReasonLabels?: string[];
  detail?: string;
  note?: string;
}

export interface PortfolioThemeExposure {
  theme: string;
  existingPct: number;
  plannedNewPct: number;
  combinedPct: number;
  capPct?: number;
  maxThemePct?: number;
  status?: string;
  atCap?: boolean;
  nearCap?: boolean;
  exceedsCap?: boolean;
}

export interface PortfolioQuotaResponse {
  ok: boolean;
  mode: PortfolioQuotaMode;
  totalPositionCapPct: number;
  existingExposurePct: number;
  plannedNewPct: number;
  combinedExposurePct: number;
  independentExposurePct?: number;
  ambushExposurePct?: number;
  allocations: PortfolioAllocationItem[];
  squeezeOutList: PortfolioSqueezeOutItem[];
  avoidList: PortfolioAvoidItem[];
  themeExposure: PortfolioThemeExposure[];
  caps?: {
    maxSinglePct?: number;
    maxCoreCount?: number;
    maxThemePct?: number;
    maxIndepSinglePct?: number;
    maxIndepTotalPct?: number;
  };
  warnings?: string[];
  error?: string;
}

export interface ThreeChannelScanResponse {
  ok: boolean;
  asOfDate?: string | null;
  tradeDate?: string | null;
  scannedAt?: string;
  generatedAt?: string;
  portfolioMode?: PortfolioQuotaMode;
  totalPositionCapPct?: number | null;
  capSource?: string | null;
  marketContext?: {
    temperatureT?: number | null;
    temperatureZone?: string | null;
    formalPositionCapPct?: number | null;
    effectivePositionCapPct?: number | null;
    positionCapOverridden?: boolean;
    shortTermSentiment?: number | null;
  } | null;
  funnel: {
    launch: ThreeChannelFunnelRow | Record<string, any>;
    ambush: ThreeChannelFunnelRow | Record<string, any>;
    independent: ThreeChannelFunnelRow | Record<string, any>;
    mergedProhibitedNote?: string;
  };
  chainDivergence?: {
    mainline?: ThreeChannelChainEvaluationItem[];
    mainlineThemes?: ThreeChannelChainEvaluationItem[];
    divergentDemoted?: ThreeChannelChainEvaluationItem[];
    divergentThemes?: ThreeChannelChainEvaluationItem[];
    collapsedExcluded?: ThreeChannelChainEvaluationItem[];
    collapsedThemes?: ThreeChannelChainEvaluationItem[];
    items?: ThreeChannelChainEvaluationItem[];
    byTheme?: Record<string, ThreeChannelChainEvaluationItem>;
    summary?: string | Record<string, any>;
  } | null;
  channels: {
    launch: ThreeChannelCandidate[] | { core?: ThreeChannelCandidate[]; watch?: ThreeChannelCandidate[]; reject?: ThreeChannelCandidate[]; all?: ThreeChannelCandidate[] };
    ambush: ThreeChannelCandidate[] | { candidates?: ThreeChannelCandidate[]; reject?: ThreeChannelCandidate[]; all?: ThreeChannelCandidate[] };
    independent: ThreeChannelCandidate[] | { confirmed?: ThreeChannelCandidate[]; watch?: ThreeChannelCandidate[]; reject?: ThreeChannelCandidate[]; all?: ThreeChannelCandidate[] };
  };
  rejected?: ThreeChannelCandidate[];
  avoidList?: ThreeChannelCandidate[];
  allEvaluated?: ThreeChannelCandidate[];
  historicalStats?: Record<string, any> | null;
  portfolioQuota?: PortfolioQuotaResponse | null;
  contradictions?: {
    count?: number;
    items?: any[];
    summary?: string;
  } | null;
  capUnitAudit?: CapUnitAuditMeta | null;
  catalystOverrides?: Record<string, any> | any[];
  warnings?: string[];
  meta?: Record<string, any>;
  error?: string;
}

export interface CatalystAiCheckResponse {
  ok: boolean;
  code: string;
  secid?: string;
  name?: string;
  date?: string;
  autoBypassed?: boolean;
  whitelistMatch?: any;
  aiAssessment?: {
    verdict?: string;
    confidence?: string;
    summary?: string;
    citedEvidence?: Array<{ title: string; date?: string; url?: string; reason?: string }>;
    recommendation?: string;
  } | null;
  verdict?: 'confirmed_candidate' | 'unconfirmed' | 'rumor_only' | 'rumor_or_weak' | 'unclear' | 'error' | string;
  verdictLabel?: string;
  summary?: string;
  matchedCategory?: string | null;
  suggestedUrl?: string | null;
  suggestedTitle?: string | null;
  announcements?: CatalystEvidenceItem[];
  provider?: string;
  model?: string;
  disclaimer?: string;
  error?: string;
}


