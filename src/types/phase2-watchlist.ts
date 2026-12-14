/**
 * Phase 2 Lane A standalone TypeScript contracts:
 * - Watchlist row-level quote provenance (4 honest timing categories; never fakes quoteTime with fetchedAt)
 * - Cross-market pair timing warning badges
 * - Batch local warehouse coverage & capability-gated symbol repair
 * - Investment committee packet quality gate (A-F), heterogeneous roleProviders, & fail-closed LLM error codes
 * - Dual-metric judgment tracker benchmark statistics (4 core ratios + independent small-sample guardrail + MAE)
 */

import type {
  AiProvider,
  BackgroundJobSummary,
  CrossMarketPairLive,
  JudgmentTrackerResponse,
  StockResearchPacket,
  TrackedJudgmentItem,
  WatchlistQuoteItem,
} from '../types';

/* ============================================================================
   1. Watchlist Row-Level Quote Provenance & Cross-Pair Timing Warning
   ============================================================================ */

export type QuoteTimeKind =
  | 'direct_quote'   // 直接报价：主源/补充源返回明确逐股行情时间戳且属于当前/活跃交易时段
  | 'intraday_last'  // 分时末点：直接报价缺价，价格回退自当日/最近分时曲线最后一个有效点
  | 'prev_close'     // 上次收盘：休市/停牌/盘前无新成交，报价对应上一确认收盘或盘后定盘日
  | 'time_unknown';  // 时点未知：价格可得，但上游接口未提供可靠报价时间戳（严禁用 fetchedAt 冒充）

export type QuoteTimeKindLabel = '直接报价' | '分时末点' | '上次收盘' | '时点未知';

export interface WatchlistQuoteProvenance {
  timeKind: QuoteTimeKind;
  timeKindLabel: QuoteTimeKindLabel | string;
  quoteTime: string | null;          // ISO 带时区（仅来源真实提供时填入；未知严格为 null）
  quoteDate: string | null;          // YYYY-MM-DD（仅可核验交易日时填入；未知严格为 null）
  quoteTimezone: string | null;      // 如 Asia/Shanghai / America/New_York / UTC
  priceSource: string;               // 如 eastmoney_direct / tencent_intraday / xueqiu_supplement / custom_provider
  priceSourceLabel: string;          // 面向用户的中文来源说明
  fallbackChain: string[];           // 若发生回退，记录链路如 ['eastmoney_direct:empty', 'tencent_intraday:ok']
  isMarketClosed: boolean | null;    // 结合交易日历与市场交易时段判定
  note: string | null;               // 额外说明（如美股盘前/盘后、休市收盘）
}

export interface CrossPairTimingWarning {
  level: 'none' | 'info' | 'warn';
  reason: string | null;
  usDates: string[];
  cnDates: string[];
  hasUnknownLeg: boolean;
  hasFallbackLeg: boolean;
}

export interface WatchlistQuoteItemPhase2 extends WatchlistQuoteItem {
  barDate?: string | null;
  quoteProvenance?: WatchlistQuoteProvenance | null;
}

export interface CrossMarketPairLivePhase2 extends CrossMarketPairLive {
  timingWarning?: CrossPairTimingWarning | null;
}

/* ============================================================================
   2. Local Warehouse Coverage & Capability-Gated Symbol Repair
   ============================================================================ */

export type LocalCoverageStatus =
  | 'complete'
  | 'gap'
  | 'calendar_uncertain'
  | 'repairing'
  | 'not_synced';

export type RepairFreq = 'day' | '60m' | '30m' | '15m' | '5m' | '1m';

export interface RepairCapability {
  supported: boolean;
  channel: string | null;
  channels?: string[];
  providerLabel?: string | null;
  reason: string | null;
  blockedReason?: string | null;
  earliestSupportedDate?: string | null;
  maxWindowDays?: number | null;
  calendarUncertain?: boolean;
  freq?: string;
}

export interface LocalCoverageItem {
  secid: string;
  symbol?: string;
  code?: string;
  market?: string;
  freq?: string;
  status: LocalCoverageStatus;
  integrityVerified?: boolean;
  statusLabel?: string;
  minDate: string | null;
  maxDate: string | null;
  rowCount: number;
  missingStart: string | null;
  missingEnd: string | null;
  gapDays: number;
  calendarUncertain?: boolean;
  calendarReason?: string | null;
  activeJobId?: string | null;
  activeJobStatus?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string | null;
  dedupeKey?: string | null;
  deduplicated?: boolean;
  queuePosition?: number | null;
  capability?: RepairCapability | null;
  capabilitiesByFreq?: Record<string, RepairCapability>;
  checkedAt?: string | null;
}

export interface WatchlistLocalCoverageResponse {
  ok: boolean;
  cached?: boolean;
  checkedAt?: string | null;
  items: Record<string, LocalCoverageItem>;
  list: LocalCoverageItem[];
  error?: string;
}

export interface SymbolRepairPayload {
  secid: string;
  symbol?: string;
  code?: string;
  market?: string;
  freq: RepairFreq;
  startDate: string;
  endDate: string;
  workspaceRoot?: string;
  isReplaying?: boolean;
  asOfDate?: string | null;
}

export interface RepairJobSummary {
  id: string;
  kind?: string;
  title?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | string;
  stage?: string | null;
  pct?: number;
  deduplicated?: boolean;
  dedupeKey?: string | null;
  queuePosition?: number | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  meta?: Record<string, any>;
}

export interface SymbolRepairResponse {
  ok: boolean;
  deduplicated?: boolean;
  queued?: boolean;
  queuePosition?: number | null;
  dedupeKey?: string | null;
  job?: RepairJobSummary | null;
  capability?: RepairCapability | null;
  message?: string | null;
  error?: string;
  code?: string;
}

/* ============================================================================
   3. Investment Committee Packet Quality Gate, Role Providers & LLM Errors
   ============================================================================ */

export type PacketQualityGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export interface PacketQualityGateCheckItem {
  id: string;
  domain?: string;
  label?: string;
  passed: boolean;
  severity?: 'blocking' | 'warning' | 'info' | string;
  detail?: string;
}

export interface PacketQualityGateResult {
  grade: PacketQualityGrade;
  score: number;
  blocked: boolean;
  degradedDraft: boolean;
  llmCallCount?: number;
  reasons: string[];
  missingDomains: string[];
  warningBanner: string | null;
  checks?: PacketQualityGateCheckItem[];
}

export type CommitteeRoleKey = 'bull' | 'bear' | 'chief';

export interface RoleProviderOverride {
  provider: AiProvider;
  model?: string;
}

export interface RoleProvidersConfig {
  bull?: RoleProviderOverride | null;
  bear?: RoleProviderOverride | null;
  chief?: RoleProviderOverride | null;
}

export type Phase2LlmErrorCode =
  | 'LLM_OUTPUT_TRUNCATED'
  | 'CLI_AUTH_EXPIRED'
  | 'PACKET_QUALITY_GATE_BLOCKED'
  | 'PACKET_QUALITY_BLOCKED'
  | string;

export interface Phase2LlmErrorAlert {
  code: 'LLM_OUTPUT_TRUNCATED' | 'CLI_AUTH_EXPIRED';
  tone: 'crimson' | 'amber';
  title: string;
  detail: string;
  remediationSteps: string[];
  provider?: string | null;
  model?: string | null;
  finishReason?: string | null;
}

export interface Phase2AiJudgmentStartPayload {
  sourceText: string;
  meta: {
    targetHint?: string;
    stockCode?: string;
    sourceName?: string;
    hint?: string;
    analysisDimension?: string;
    depthTier?: 'quick' | 'tear_sheet' | 'deep_pack';
  };
  provider?: AiProvider;
  researchPacket?: StockResearchPacket | null;
  enableWebResearch?: boolean;
  debateMode?: boolean;
  roleProviders?: RoleProvidersConfig | null;
  allowDegradedDraft?: boolean;
}

export interface Phase2AiJudgmentStartResponse {
  ok: boolean;
  blocked?: boolean;
  qualityGate?: PacketQualityGateResult | null;
  job?: BackgroundJobSummary | null;
  error?: string;
  code?: Phase2LlmErrorCode;
}

/**
 * Server-resolvable evidence reference preserved across AI generation -> user edit ->
 * four-dim precheck -> ledger diff preview -> formal commit (fixes Codex #10).
 */
export interface JudgmentEvidenceRef {
  jobId?: string | null;
  sourceJobId?: string | null;
  evidenceSnapshotId?: string | null;
  evidencePacketId?: string | null;
  evidenceVersion?: string | null;
  collectedAt?: string | null;
  targetCode?: string | null;
  secuCode?: string | null;
  marketKind?: string | null;
  tradeDate?: string | null;
}

export interface JudgmentDraftEvidenceBundle {
  researchPacket: StockResearchPacket | null;
  evidenceRef: JudgmentEvidenceRef | null;
  evidenceVersion: string | null;
  sourceJobId: string | null;
  evidenceSnapshotId: string | null;
  analysisBrief: Record<string, any> | null;
  depthTier: 'quick' | 'tear_sheet' | 'deep_pack';
  precheckTicket?: Record<string, any> | null;
  marketContext?: Record<string, any> | null;
}

/* ============================================================================
   4. Dual-Metric Judgment Tracker Benchmark Statistics & Lifecycle/MAE
   ============================================================================ */

export interface DualMetricRatioStat {
  ratePct: number | null;
  numerator: number;
  denominator: number;
  isNoiseWarning?: boolean;
  minSampleSize?: number;
  pendingCount?: number;
  excludedMissingCount?: number;
  excludedNeutralCount?: number;
}

export interface RatingMonotonicityBucket {
  key: string;
  label: string;
  count: number;
  avgAlphaPct: number | null;
  avgReturnPct?: number | null;
}

export interface RatingMonotonicityResult {
  monotonic: boolean;
  status?: 'monotonic' | 'non_monotonic' | 'insufficient_buckets' | string;
  summary: string;
  buckets?: RatingMonotonicityBucket[];
  highMinusLowAlphaPp?: number | null;
}

export interface DualMetricJudgmentStats {
  minMeaningfulSample: number;
  totalFormalCount: number;
  totalSampleNoiseWarning: boolean;
  excludedSimulationCount: number;
  excludedDegradedDraftCount: number;
  pendingEvidenceCount: number;

  // 4 core parallel benchmark ratios with exact numerator / denominator
  evidencePassRatePct: number | null;
  evidencePass: DualMetricRatioStat;

  positiveReturnRatePct: number | null;
  positiveReturn: DualMetricRatioStat;

  outperformRatePct: number | null;
  outperform: DualMetricRatioStat;

  directionAccuracyPct: number | null;
  directionAccuracy: DualMetricRatioStat & {
    isNoiseWarning: boolean;
    minSampleSize: number;
  };

  // Strictly null when any rating bucket is empty
  ratingMonotonicity: RatingMonotonicityResult | null;

  // Optional directional MAE summary across mature judgments
  avgMaePct?: number | null;
  avgBullishMaePct?: number | null;
  avgBearishMaePct?: number | null;
}

export interface TrackedJudgmentItemPhase2 extends TrackedJudgmentItem {
  direction?: 'bullish' | 'bearish' | 'neutral' | string;
  directionLabel?: string;
  evidenceStatus?: 'verified' | 'passed' | 'failed' | 'pending' | string;
  isSimulation?: boolean;
  degradedDraft?: boolean;
  lifecycleStatus?: 'active' | 'invalidated' | 'expired' | 'closed' | string;
  versionNo?: number | null;
  invalidatedAt?: string | null;
  truncatedAt?: string | null;
  invalidatedById?: string | null;
  invalidationReason?: string | null;
  maePct?: number | null;
  observableWindowDays?: number | null;
  benchmarkRetPct?: number | null;
  alphaRetPct?: number | null;
  directionCorrect?: boolean | null;
  outperformedBenchmark?: boolean | null;
}

export interface JudgmentTrackerResponsePhase2 extends Omit<JudgmentTrackerResponse, 'judgments'> {
  judgments: TrackedJudgmentItemPhase2[];
  dualMetricStats?: DualMetricJudgmentStats | null;
  performanceStats?: DualMetricJudgmentStats | null;
  stats?: Partial<DualMetricJudgmentStats> | null;
}

export interface DualLedgerVetoComparisonMeta {
  manualVetoCount: number;
  manualDodgeCrashCount: number;
  manualMissedBigWinCount: number;
  autoRejectBatchCount: number;
  autoRejectSmallSample: boolean;
}

