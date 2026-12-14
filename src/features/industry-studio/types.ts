// Industry Studio canonical types & UI helpers
// Strictly matches Phase 1 Shared Contract (`phase1_contract.md`).

export type EvidenceGrade = 'A' | 'B' | 'C' | 'D' | '';
export type EditSource = 'ai' | 'user';
export type StudioStatus = 'cold_start' | 'active_draft' | 'synced';
export type StudioTabKey = 'chain' | 'sheet' | 'catalysts';
export type IngestMode = 'supply_demand' | 'catalyst' | 'both';
export type SourceKind =
  | 'prospectus'
  | 'annual_report'
  | 'sellside_report'
  | 'news_filing'
  | 'primary_intel'
  | 'notes';
export type MergeDecision = 'keep_manual' | 'apply' | 'append_note' | 'skip';

export interface EvidenceItem {
  id: string;
  text: string;
  source: string;
  date: string; // YYYY-MM-DD or ''
  grade: EvidenceGrade;
  editedBy: EditSource;
  manualLocked: boolean;
}

export interface ForecastItem {
  id: string;
  text: string;
  source: string;
  date: string;
  physicalDeviationNote: string; // e.g. "卖方隐含产能超物理底稿2.5x"
  editedBy: EditSource;
  manualLocked: boolean;
}

export interface ChainImageAsset {
  id: string;
  fileName: string;
  relativePath: string;
  imageUrl: string; // `/api/industry-studio/${studioId}/images/${id}`
  mimeType: string;
  sourceFile: string;
  pageNumber: number | null;
  imageType: string;
  title: string;
  sourceCitation: string; // 6-item metadata: source + scope + unit
  cutoffDate: string; // YYYY-MM-DD or ''
  extractedMarkdown: string;
  userNotes: string;
  sortOrder: number | null;
  editedBy: EditSource;
  manualLocked: boolean;
}

export interface TickerFundamentalsSnapshot {
  tickerCode?: string | null;
  fiscalYear: number | null;
  grossMarginPct: number | null;
  roePct: number | null;
  ocf: number | null;
  netProfitParent: number | null;
  ocfToNetProfit: number | null;
  rdIntensityPct: number | null;
  debtRatioPct: number | null;
  receivableTurnover: number | null;
  fixedIntangibleTurnover: number | null;
  netWorkingCapitalRatio: number | null;
  sourceRef: string | null;
  unavailableReason: string | null;
  fetchedAt: string;
}

export interface ChainNodeTicker {
  code: string;
  name: string;
  role: string;
  fundamentalsSnapshot?: TickerFundamentalsSnapshot | null;
}

export interface ChainNode {
  id: string;
  stage: 'upstream' | 'midstream' | 'downstream' | 'enabler';
  segmentName: string;
  bottleneckRigidity: 'high' | 'medium' | 'low';
  expansionCycleMonths: string;
  costCurveDirection: 'counter_clockwise' | 'flat_involution' | 'negative_second_deriv' | 'unknown';
  profitCaptureRank: number | null;
  bomShareAndPricingPower: string;
  tickers: ChainNodeTicker[];
  linkedImageIds: string[];
  notes: string;
  editedBy: EditSource;
  manualLocked: boolean;
}

export interface PrimarySignalItem {
  id: string;
  kind: 'cvc_jv' | 'ipo_prospectus' | 'institute_standard' | 'primary_valuation';
  summary: string;
  source: string;
  date: string;
  antiBubbleChecked: boolean;
  editedBy: EditSource;
  manualLocked: boolean;
}

export interface SupplyDemandSheet {
  demand: {
    realPayerAndDedupFormula: string;
    penetrationStage: '0_to_1' | '1_to_10' | 'replacement_cycle' | 'unknown';
    facts: EvidenceItem[];
    forecasts: ForecastItem[];
  };
  supply: {
    physicalCapacityCheck: string;
    antiInvolutionStage: 'none' | 'verbal_invalid' | 'stage1_hard_cap' | 'stage2_plateau' | 'stage3_dividend';
    facts: EvidenceItem[];
    forecasts: ForecastItem[];
  };
  impliedPricing: {
    representativeTicker: string;
    axisPosition: 'axis_1_2_value' | 'axis_2_3_trading' | 'unassessed';
    impliedTerminalNote: string;
    earningsBeatZone: 'zone1_blacklist' | 'zone2_low' | 'zone3_mild' | 'zone4_high_trap' | 'unknown';
  };
  bayesianRisk: {
    logicChainHops: number | null;
    vetoNodeX: string;
    vetoNodeY: string;
    wrongCaseDrawdownPct: number | null;
    nextCheckDate: string;
  };
  primarySignals: PrimarySignalItem[];
  editedBy: EditSource;
  manualLocked: boolean;
}

export type CatalystType =
  | 'type1_calendar'
  | 'type2_shock'
  | 'type3_policy_supply'
  | 'type4_order_filing'
  | 'type5_slow_variable';

export interface CatalystCard {
  id: string;
  title: string;
  eventSummary: string;
  sourceUrlOrRef: string;
  evidenceGrade: EvidenceGrade;
  catalystType: CatalystType;
  recommendedTrack: 'S1_trend' | 'S4_catalyst' | 'observe_only';
  frontRunAssessment: {
    pre20dReturnPct: number | null;
    sellSideCrowding: 'low' | 'medium' | 'high';
    priceAxis: 'axis_1_2' | 'axis_2_3' | 'unknown';
    seeLightDieRisk: 'low' | 'medium' | 'high';
  };
  beneficiaryRanking: string;
  mainThesis: string;
  alternativeExplanation: string;
  vetoTrigger: string;
  expiryWindow: string;
  status: 'draft' | 'active_watch' | 'promoted_to_ledger' | 'resolved';
  linkedLedgerId: string | null;
  editedBy: EditSource;
  manualLocked: boolean;
}

export interface MergeProposalItem {
  itemId: string;
  section:
    | 'chainNodes'
    | 'demandFacts'
    | 'demandForecasts'
    | 'supplyFacts'
    | 'supplyForecasts'
    | 'primarySignals'
    | 'catalysts'
    | 'sheetField';
  action: 'add' | 'update';
  targetId: string | null;
  fieldPath?: string;
  conflictWithManualLock: boolean;
  currentValue: unknown;
  proposedValue: unknown;
  summary: string;
}

export interface MergeProposal {
  id: string;
  createdAt: string;
  sourceName: string;
  mode: 'supply_demand' | 'catalyst' | 'both';
  summary: string;
  items: MergeProposalItem[];
  status: 'pending' | 'applied' | 'dismissed';
}

export interface AuditIssue {
  id: string;
  severity: 'red' | 'yellow';
  code:
    | 'FACT_MISSING_SOURCE'
    | 'FORECAST_CONTAMINATION'
    | 'LOGIC_HOPS_EXCEEDED'
    | 'VETO_NODE_MISSING'
    | 'MISSING_ALTERNATIVE_EXPLANATION'
    | 'CATALYST_FRONT_RUN_DANGER'
    | 'TRACK_MISMATCH_GUARD'
    | 'IMAGE_METADATA_INCOMPLETE'
    | 'NO_PRIMARY_BASE';
  title: string;
  detail: string;
  targetTab: 'chain' | 'sheet' | 'catalysts';
  targetId?: string;
}

export interface StudioAuditReport {
  computedAt: string;
  redCount: number;
  yellowCount: number;
  passedRules: number;
  totalRules: number;
  scoreLabel: 'pass' | 'warning' | 'blocked';
  issues: AuditIssue[];
}

export interface IndustryStudioProject {
  id: string;
  linkedTopicId: string | null;
  slug: string;
  title: string;
  chainPrefix: string;
  status: StudioStatus;
  createdAt: string;
  updatedAt: string;
  chainImages: ChainImageAsset[];
  chainNodes: ChainNode[];
  supplyDemandSheet: SupplyDemandSheet;
  catalysts: CatalystCard[];
  pendingMergeProposals: MergeProposal[];
  auditReport: StudioAuditReport;
}

export interface IndustryStudioSummary {
  id: string;
  linkedTopicId: string | null;
  slug: string;
  title: string;
  status: StudioStatus;
  updatedAt: string;
  imageCount: number;
  nodeCount: number;
  catalystCount: number;
  pendingMergeCount: number;
  redCount: number;
  yellowCount: number;
  scoreLabel: 'pass' | 'warning' | 'blocked';
}

export interface IndustryStudioViewProps {
  isActive?: boolean;
  initialStudioId?: string | null;
  initialLinkedTopic?: { id: string; title: string; chainPrefix?: string; consensusSummary?: string } | null;
  aiProviders?: Array<{ id: string; label: string; ready: boolean }>;
  defaultProvider?: string;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenEntity?: (ref: { kind: 'method' | 'cognition' | 'conflict' | 'ledger' | 'stock'; id: string; label?: string }) => void;
  onComparePeers?: (peers: string[], segmentLabel?: string) => void;
  onPromoteFactsToCognition?: (candidates: Array<Record<string, unknown>>) => void;
  onTopicsChanged?: () => void;
  onToast: (msg: string) => void;
}

// ============================================================================
// REST API Request / Response Types
// ============================================================================

export interface StudioPdfVisualCandidate {
  page: number;
  score: number;
  category: 'industry_chain' | 'scanned_page' | 'vector_diagram' | 'diagram_chart' | string;
  reasons: string[];
  titleHint: string;
  imageCount: number;
  imageAreaPct: number;
  drawingCount: number;
  filledShapeCount?: number;
  textChars: number;
  isScanned: boolean;
  hasChainKeyword?: boolean;
}

export interface StudioPdfVisualScan {
  ok: boolean;
  totalPages: number;
  scannedPages: number;
  candidateCount: number;
  chainPages: number[];
  scannedImagePages: number[];
  recommendedPages: number[];
  candidates: StudioPdfVisualCandidate[];
}

export interface StudioVisionCapability {
  available: boolean;
  provider: string | null;
  model: string | null;
  fallbackFrom: string | null;
  reason: string;
  pdfRendererAvailable: boolean;
  maxVisionPagesCap?: number;
  defaultVisionPagesLimit?: number;
}

export interface ListStudiosResponse {
  ok: true;
  projects: IndustryStudioSummary[];
}

export interface GetStudioResponse {
  ok: true;
  project: IndustryStudioProject;
}

export interface CreateStudioRequest {
  title: string;
  slug?: string;
  chainPrefix?: string;
  linkedTopicId?: string | null;
  initialMarkdown?: string;
}

export interface UpdateStudioRequest {
  project: Partial<IndustryStudioProject>;
  markEditedByUser?: boolean;
}

export interface DeleteStudioResponse {
  ok: true;
  deletedId: string;
}

export interface ScanPdfRequest {
  fileName: string;
  base64: string;
  maxScanPages?: number;
}

export interface ScanPdfExtracted {
  fileName: string;
  text: string;
  extractedChars: number;
  pageCount: number | null;
  pdfToken?: string | null;
  visualScan?: StudioPdfVisualScan | null;
  visionCapability?: StudioVisionCapability | null;
}

export interface ScanPdfResponse {
  ok: true;
  extracted: ScanPdfExtracted;
}

export interface IngestExtractRequest {
  mode: IngestMode;
  sourceName: string;
  sourceKind?: SourceKind;
  sourceText: string;
  pdfToken?: string;
  pdfBase64?: string;
  visionPages?: number[];
  disableVision?: boolean;
  hint?: string;
  provider?: string;
}

export interface IngestExtractResponse {
  ok: true;
  project: IndustryStudioProject;
  addedImages: ChainImageAsset[];
  proposal: MergeProposal | null;
  provider?: string;
  model?: string;
  warnings: string[];
}

export interface MergeApplyRequest {
  proposalId: string;
  decisions: Record<string, MergeDecision>;
  expectedProjectUpdatedAt?: string;
  confirmedConflictIds?: string[];
}

export interface MergeApplyResponse {
  ok: true;
  project: IndustryStudioProject;
  appliedCount: number;
}

export interface MergeDismissResponse {
  ok: true;
  project: IndustryStudioProject;
}

export interface EnrichFundamentalsResponse {
  ok: true;
  project: IndustryStudioProject;
  enrichedCount: number;
  errors: Array<{ query: string; error: string }>;
}

export interface UploadChainImageRequest {
  fileName: string;
  base64: string;
  mimeType?: string;
  title?: string;
  sourceCitation?: string;
  cutoffDate?: string;
  runVision?: boolean;
  hint?: string;
  provider?: string;
}

export interface UploadChainImageResponse {
  ok: true;
  project: IndustryStudioProject;
  image: ChainImageAsset;
  warnings: string[];
}

export interface PromotePreviewRequest {
  target: 'topic' | 'cognition_drafts';
  selectedFactIds?: string[];
}

export interface PromotePreviewResponse {
  ok: true;
  target: string;
  targetPath: string;
  exists: boolean;
  compiledMarkdown: string;
  diffPreview: string;
  cognitionCandidates?: Array<Record<string, unknown>>;
  auditReport: StudioAuditReport;
  expectedProjectUpdatedAt?: string;
  expectedTargetSha256?: string | null;
}

export interface PromoteCommitRequest {
  target: 'topic';
  compiledMarkdown?: string;
  expectedProjectUpdatedAt?: string;
  expectedTargetSha256?: string | null;
}

export interface PromoteCommitResponse {
  ok: true;
  project: IndustryStudioProject;
  writtenPath: string;
  backupPath: string | null;
}

// ============================================================================
// Pure Factory & Formatting Helpers
// ============================================================================

export function canonicalTicker(raw: string | null | undefined): string {
  let s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  // Strip Eastmoney secid market prefix like 0.300308 / 1.600519 / 116.00700 / 105.NVDA
  s = s.replace(/^(?:0|1|105|106|107|116)\./, '');
  // CN A-share 6-digit code with optional SH/SZ/BJ prefix or .SH/.SZ/.BJ suffix
  const cnMatch = /^(?:SH|SZ|BJ)?(\d{6})(?:\.(?:SH|SZ|BJ))?$/.exec(s);
  if (cnMatch) return cnMatch[1];
  // HK stock code with HK prefix or .HK suffix
  const hkMatch = /^(?:HK)?0*(\d{1,5})\.HK$|^HK0*(\d{1,5})$/.exec(s);
  if (hkMatch) {
    const digits = hkMatch[1] || hkMatch[2] || '';
    return `${digits.padStart(5, '0')}.HK`;
  }
  // US stock code with common exchange suffix
  const usMatch = /^([A-Z][A-Z0-9.-]{0,11})\.(?:US|N|O|OQ|A|AMEX|NYSE|NASDAQ)$/.exec(s);
  if (usMatch) return usMatch[1];
  return s;
}

export function makeStudioLocalId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function createEmptyEvidenceItem(): EvidenceItem {
  return {
    id: makeStudioLocalId('fact'),
    text: '',
    source: '',
    date: todayIsoDate(),
    grade: '',
    editedBy: 'user',
    manualLocked: true,
  };
}

export function createEmptyForecastItem(): ForecastItem {
  return {
    id: makeStudioLocalId('fcst'),
    text: '',
    source: '',
    date: todayIsoDate(),
    physicalDeviationNote: '',
    editedBy: 'user',
    manualLocked: true,
  };
}

export function createEmptyChainNode(nextRank: number | null, defaultSegmentName = '新产业链环节'): ChainNode {
  return {
    id: makeStudioLocalId('node'),
    stage: 'midstream',
    segmentName: defaultSegmentName,
    bottleneckRigidity: 'medium',
    expansionCycleMonths: '',
    costCurveDirection: 'unknown',
    profitCaptureRank: typeof nextRank === 'number' && nextRank >= 1 ? nextRank : null,
    bomShareAndPricingPower: '',
    tickers: [],
    linkedImageIds: [],
    notes: '',
    editedBy: 'user',
    manualLocked: true,
  };
}

export function createEmptyPrimarySignal(): PrimarySignalItem {
  return {
    id: makeStudioLocalId('psig'),
    kind: 'cvc_jv',
    summary: '',
    source: '',
    date: todayIsoDate(),
    antiBubbleChecked: false,
    editedBy: 'user',
    manualLocked: true,
  };
}

export function createEmptyCatalystCard(defaultTitle = '新催化事件'): CatalystCard {
  return {
    id: makeStudioLocalId('cat'),
    title: defaultTitle,
    eventSummary: '',
    sourceUrlOrRef: '',
    evidenceGrade: '',
    catalystType: 'type1_calendar',
    recommendedTrack: 'S4_catalyst',
    frontRunAssessment: {
      pre20dReturnPct: null,
      sellSideCrowding: 'medium',
      priceAxis: 'unknown',
      seeLightDieRisk: 'medium',
    },
    beneficiaryRanking: '',
    mainThesis: '',
    alternativeExplanation: '',
    vetoTrigger: '',
    expiryWindow: '',
    status: 'draft',
    linkedLedgerId: null,
    editedBy: 'user',
    manualLocked: true,
  };
}

export function formatNullablePct(val: number | null | undefined, digits = 1, emptyLabel = '待补'): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return emptyLabel;
  return `${val.toFixed(digits)}%`;
}

export function formatNullableRatio(
  val: number | null | undefined,
  digits = 2,
  suffix = 'x',
  emptyLabel = '待补'
): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return emptyLabel;
  return `${val.toFixed(digits)}${suffix}`;
}

export function parseNullableNumberInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  prospectus: '招股书',
  annual_report: '年报/定期报告',
  sellside_report: '卖方研报',
  news_filing: '公告/新闻',
  primary_intel: '一级战投/草根',
  notes: '个人研究笔记',
};

export const SOURCE_KIND_LABELS_EN: Record<SourceKind, string> = {
  prospectus: 'Prospectus',
  annual_report: 'Annual / Periodic Report',
  sellside_report: 'Sell-Side Research',
  news_filing: 'Filing / News',
  primary_intel: 'Primary / Channel Check',
  notes: 'Research Notes',
};

export function getSourceKindLabel(kind: SourceKind, lang: 'zh' | 'en'): string {
  return lang === 'en' ? SOURCE_KIND_LABELS_EN[kind] || kind : SOURCE_KIND_LABELS[kind] || kind;
}

export const STAGE_LABELS: Record<ChainNode['stage'], string> = {
  upstream: '上游资源/核心器件',
  midstream: '中游制造/集成',
  downstream: '下游整机/终端应用',
  enabler: '配套设备/材料/使能',
};

export const STAGE_LABELS_EN: Record<ChainNode['stage'], string> = {
  upstream: 'Upstream Materials / Core Components',
  midstream: 'Midstream Manufacturing / Integration',
  downstream: 'Downstream OEM / End Applications',
  enabler: 'Equipment / Materials / Enablers',
};

export function getStageLabel(stage: ChainNode['stage'], lang: 'zh' | 'en'): string {
  return lang === 'en' ? STAGE_LABELS_EN[stage] || stage : STAGE_LABELS[stage] || stage;
}

export const CATALYST_TYPE_META: Record<
  CatalystType,
  { short: string; shortEn: string; label: string; labelEn: string; toneClass: string }
> = {
  type1_calendar: {
    short: '一类·日历',
    shortEn: 'T1 · Calendar',
    label: '一类·确定性日历事件',
    labelEn: 'Type 1 · Scheduled Calendar Event',
    toneClass: 'istudio-cat-type1',
  },
  type2_shock: {
    short: '二类·冲击',
    shortEn: 'T2 · Shock',
    label: '二类·突发供需/价格冲击',
    labelEn: 'Type 2 · Supply/Demand or Price Shock',
    toneClass: 'istudio-cat-type2',
  },
  type3_policy_supply: {
    short: '三类·政策供给',
    shortEn: 'T3 · Policy/Cap',
    label: '三类·政策与供给硬约束',
    labelEn: 'Type 3 · Policy & Supply Hard Cap',
    toneClass: 'istudio-cat-type3',
  },
  type4_order_filing: {
    short: '四类·订单公告',
    shortEn: 'T4 · Orders',
    label: '四类·订单/招标/公告落地',
    labelEn: 'Type 4 · Orders / Tenders / Filings',
    toneClass: 'istudio-cat-type4',
  },
  type5_slow_variable: {
    short: '五类·慢变量',
    shortEn: 'T5 · Slow Inflection',
    label: '五类·慢变量拐点累积',
    labelEn: 'Type 5 · Slow-Variable Inflection',
    toneClass: 'istudio-cat-type5',
  },
};

export const MERGE_SECTION_LABELS: Record<MergeProposalItem['section'], string> = {
  chainNodes: '产业链环节',
  demandFacts: '需求 · Fact 硬事实',
  demandForecasts: '需求 · Forecast 预测',
  supplyFacts: '供给 · Fact 硬事实',
  supplyForecasts: '供给 · Forecast 预测',
  primarySignals: '一级前置雷达',
  catalysts: '五类催化卡',
  sheetField: '供需底稿字段',
};

export const MERGE_SECTION_LABELS_EN: Record<MergeProposalItem['section'], string> = {
  chainNodes: 'Value-Chain Nodes',
  demandFacts: 'Demand · Hard Facts',
  demandForecasts: 'Demand · Forecasts',
  supplyFacts: 'Supply · Hard Facts',
  supplyForecasts: 'Supply · Forecasts',
  primarySignals: 'Primary Pre-Market Radar',
  catalysts: '5-Type Catalyst Cards',
  sheetField: 'Supply-Demand Sheet Field',
};

export function getMergeSectionLabel(section: MergeProposalItem['section'], lang: 'zh' | 'en'): string {
  return lang === 'en' ? MERGE_SECTION_LABELS_EN[section] || section : MERGE_SECTION_LABELS[section] || section;
}
