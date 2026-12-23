import type {
  CrossPairTimingWarning,
  DualMetricJudgmentStats,
  WatchlistQuoteProvenance,
} from './types/phase2-watchlist';

export interface HeaderMeta {
  version: string;
  syncDate: string;
  latestReviewDate: string;
  companionLine: string;
  revisionSummaries: string[];
  htmlComment: string;
}

export interface CrossReferences {
  methodIds: string[];
  cognitionIds: string[];
  conflictIds: string[];
}

export interface AmendmentItem {
  label: string;
  content: string;
  line: number;
}

export interface ReviewLogItem {
  label: string;
  date: string;
  content: string;
  line: number;
}

export interface MethodologyCard {
  id: string;
  num: number;
  rawHeading: string;
  title: string;
  system: string;
  topic: string;
  batchTag: string;
  sectionTitle: string;
  sectionIndex: number;
  anchorId: string;
  startLine: number;
  endLine: number;
  coreThesis: string;
  logicChain: string;
  applicableConditions: string;
  invalidationSignals: string;
  historicalCases: string;
  credibilityRaw: string;
  credibilityScore: number | null;
  source: string;
  otherFields: { label: string; content: string }[];
  isRevoked: boolean;
  isArchived: boolean;
  isHighPaused: boolean;
  isPendingVerify: boolean;
  isPendingRetire: boolean;
  amendments: AmendmentItem[];
  reviewLogs: ReviewLogItem[];
  references: CrossReferences;
  rawMarkdown: string;
  v2Meta?: MethodologyV2Meta;
  detailOmitted?: boolean;
  rawMarkdownOmitted?: boolean;
  rawMarkdownLength?: number;
  reviewCount?: number;
  reviewHistoryTotal?: number;
  amendmentCount?: number;
}

export interface ConflictItem {
  id: number;
  anchorId: string;
  rawHeading: string;
  title: string;
  versionTag: string;
  sides: string;
  conflictPoint: string;
  resolution: string;
  relatedMethodIds: string[];
  relatedCognitionIds: string[];
  startLine: number;
  endLine: number;
  rawMarkdown: string;
  detailOmitted?: boolean;
  rawMarkdownOmitted?: boolean;
  rawMarkdownLength?: number;
}

export interface MethodologyData {
  meta: HeaderMeta;
  fileSize: number;
  lineCount: number;
  sha256: string;
  stats: {
    totalTitles: number;
    activeCount: number;
    revokedCount: number;
    declaredMissing: string[];
    conflictCount: number;
    sectionCount: number;
    nextCardId: string;
    nextConflictId: number;
    highCredCount: number;
    withReviewsCount: number;
    pendingVerifyCount: number;
    pendingRetireCount: number;
  };
  sections: { title: string; anchor: string; index: number; startLine: number }[];
  cards: MethodologyCard[];
  conflicts: ConflictItem[];
  ingestionLogs: { title: string; anchor: string; startLine: number; content: string }[];
}

export interface ResearchArchiveLink {
  date: string;
  title: string;
  relativePath: string;
  exists: boolean;
  summary: string;
}

export interface CognitionCard {
  id: string;
  num: number;
  rawHeading: string;
  title: string;
  ingestedDate: string;
  categoryTag: string;
  batchTitle: string;
  anchorId: string;
  startLine: number;
  endLine: number;
  facts: string;
  source: string;
  evidenceLevelRaw: string;
  evidenceGrades: string[];
  primaryGrade: string;
  industryImplications: string;
  aShareMapping: string;
  confidence: string;
  invalidationConditions: string;
  updateLog: string;
  relatedRaw: string;
  otherFields: { label: string; content: string }[];
  isArchived: boolean;
  isPartiallyFalsified: boolean;
  updatedToId: string | null;
  amendments: AmendmentItem[];
  references: CrossReferences;
  rawMarkdown: string;
  v2Meta?: CognitionV2Meta;
  detailOmitted?: boolean;
  rawMarkdownOmitted?: boolean;
  rawMarkdownLength?: number;
  amendmentCount?: number;
}

export interface CognitionData {
  meta: HeaderMeta;
  fileSize: number;
  lineCount: number;
  sha256: string;
  stats: {
    totalCount: number;
    nextCardId: string;
    gradeACount: number;
    gradeBCount: number;
    gradeCCount: number;
    archivedCount: number;
    falsifiedCount: number;
    withAmendmentsCount: number;
    batchCount: number;
  };
  researchArchives: ResearchArchiveLink[];
  batches: { title: string; anchor: string; startLine: number }[];
  cards: CognitionCard[];
  updateLogs: { title: string; content: string; startLine: number }[];
}

export interface LedgerSubsection {
  title: string;
  content: string;
}

export interface JudgmentEntry {
  id: string;
  type: 'judgment';
  recordKey: string;
  title: string;
  suffix: string;
  target: string;
  stockCode?: string;
  stockName?: string;
  targetKey?: string;
  targetDisplayName?: string;
  sameTargetCount?: number;
  relatedJudgmentIds?: string[];
  evidenceSnapshotId?: string | null;
  date: string;
  score: number | null;
  conclusion: string;
  hypotheses: { id: string; content: string }[];
  isLegacyRef: boolean;
  anchor: string;
  subsections: LedgerSubsection[];
  references: CrossReferences;
  startLine: number;
  endLine: number;
  rawMarkdown: string;
  detailOmitted?: boolean;
  rawContentOmitted?: boolean;
  hypothesesCount?: number;
  subsectionsCount?: number;
}

export interface TargetJudgmentGroup {
  targetKey: string;
  stockCode: string;
  stockName: string;
  displayName: string;
  judgmentIds: string[];
  backfillIds: string[];
  dailyMentions: { id: string; date: string; score: number | null; title: string }[];
  scoreSeries: { id: string; recordKey: string; date: string; score: number }[];
  count: number;
  latestDate: string;
  latestScore: number | null;
}

export interface BackfillEntry {
  id: string;
  type: 'backfill';
  recordKey: string;
  title: string;
  date: string;
  isPostHoc: boolean;
  isLegacyRef: boolean;
  anchor: string;
  subsections: LedgerSubsection[];
  references: CrossReferences;
  startLine: number;
  endLine: number;
  rawMarkdown: string;
  detailOmitted?: boolean;
  rawContentOmitted?: boolean;
  subsectionsCount?: number;
}

export interface DailyWindowRule {
  anchor: string;
  source: string;
  startDate: string;
  endDate: string;
  metric: 'turnover' | 'indexClose' | 'indexChangePct';
  scope: string;
  unit: string;
  operator: '>' | '>=' | '<' | '<=';
  threshold: number | null;
  consecutiveDays: number | null;
}

export interface DailyReviewEntry {
  id: string;
  type: 'daily';
  date: string;
  title: string;
  fullTitle: string;
  anchor: string;
  score: number | null;
  marketState: string;
  nextAnchors: string[];
  gaps: string[];
  pendingOptNote: string;
  windowRules?: DailyWindowRule[];
  anchorChecks: { anchor: string; preset: string; evidence: string; verdict: string; windowEvidence?: string }[];
  credibilityEntries: { cardId: string; statusText: string; detail: string }[];
  subsections: LedgerSubsection[];
  references: CrossReferences;
  startLine: number;
  endLine: number;
  rawMarkdown: string;
  detailOmitted?: boolean;
  rawContentOmitted?: boolean;
  subsectionsCount?: number;
  anchorChecksCount?: number;
  credibilityEntriesCount?: number;
  structuredSidecar?: DailyReviewStructuredSidecar | null;
}

export interface PendingSuggestion {
  num: string;
  name: string;
  targetCard: string;
  proposedDate: string;
  summary: string;
  evidenceMentions: number;
  status: string;
}

export interface LedgerData {
  meta: HeaderMeta;
  fileSize: number;
  lineCount: number;
  sha256: string;
  frameworkAmendments: { index: string; text: string }[];
  stats: {
    judgmentCount: number;
    backfillCount: number;
    dailyReviewCount: number;
    latestDailyDate: string;
    latestDailyScore: number | null;
    nextJudgmentKey: string;
    openGapCount: number;
    pendingSuggestionCount: number;
  };
  judgments: JudgmentEntry[];
  backfills: BackfillEntry[];
  targetGroups?: TargetJudgmentGroup[];
  dailyReviews: DailyReviewEntry[];
  scoreTimeline: { date: string; score: number; title: string }[];
  pendingSuggestions: PendingSuggestion[];
  latestDailySummary: {
    date: string;
    title: string;
    score: number | null;
    marketState: string;
    nextAnchors: string[];
    gaps: string[];
    pendingOptNote: string;
  } | null;
}

export interface BacklinkItem {
  type: 'methodology' | 'cognition' | 'conflict' | 'judgment' | 'daily';
  id: string;
  label: string;
}

export interface HighFreqCard {
  id: string;
  title: string;
  system: string;
  credibilityScore: number | null;
  credibilityRaw: string;
  reviewCount: number;
  latestReviewDate: string;
  latestReviewContent: string;
  isArchived: boolean;
  isHighPaused: boolean;
  isPendingRetire: boolean;
}

export interface EvidenceFileMeta {
  name: string;
  review_date?: string;
  mode?: string;
  factCount?: number;
}

export type WorkspaceLoadMode = 'full' | 'lite' | 'index';

export type WorkspaceHydratableKind =
  | 'methodology'
  | 'cognition'
  | 'conflict'
  | 'judgment'
  | 'dailyReview'
  | 'backfill';

export interface WorkspaceCardDetailResponse<T = any> {
  editSource?: { rawMarkdown: string; sha256: string };
  ok: boolean;
  kind: string;
  id: string;
  workspaceEpoch?: number;
  rawMarkdown: string;
  rawContent?: string;
  item?: T;
  backlinks?: BacklinkItem[];
}

export interface WorkspaceData {
  loadedAt: string;
  mode?: WorkspaceLoadMode;
  lite?: boolean;
  workspaceEpoch?: number;
  paths: {
    projectRoot: string;
    methodology: string;
    cognition: string;
    ledger: string;
  };
  methodology: MethodologyData;
  cognition: CognitionData;
  ledger: LedgerData;
  backlinks: {
    methodBacklinks: Record<string, BacklinkItem[]>;
    cognitionBacklinks: Record<string, BacklinkItem[]>;
  };
  highFreqCards: HighFreqCard[];
  evidenceFiles: EvidenceFileMeta[];
  kbMode?: 'v1' | 'v2';
  kbSummary?: KbSummary;
  topics?: KbTopicView[];
  staleReport?: KbStaleReport;
}

export interface AuditIssue {
  id: string;
  severity: 'error' | 'warning' | 'info';
  category: string;
  target: string;
  title: string;
  detail: string;
  suggestion: string;
  fixAction: string | null;
}

export interface AuditReport {
  summary: {
    checkedAt: string;
    errorCount: number;
    warningCount: number;
    infoCount: number;
    passedChecks: string[];
    versions: { methodology: string; cognition: string; ledger: string };
  };
  issues: AuditIssue[];
}

export interface DiffLine {
  type: 'eq' | 'add' | 'del';
  oldLine: number;
  newLine: number;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
  truncated: number;
}

export interface MutationPreview {
  ok: boolean;
  action: string;
  date: string;
  workspaceRoot?: string;
  previewToken?: string;
  targetKeys?: string[];
  baseHashes?: Record<string, string>;
  fourDimPrecheckRequired?: boolean;
  fourDimGatedOpIndices?: number[];
  fourDimPrecheck?: Record<string, any> | null;
  precheckTicket?: Record<string, any> | null;
  fourDimPrecheckByOpIndex?: Record<string, any>;
  precheckTicketsByOpIndex?: Record<string, any>;
  precheckTickets?: any[];
  validationErrors: string[];
  summaryBullets: string[];
  diffs: {
    key: string;
    label: string;
    versionBefore: string;
    versionAfter: string;
    diff: {
      fileName: string;
      added: number;
      removed: number;
      hunks: DiffHunk[];
    };
  }[];
}

export interface BackupManifest {
  backupId: string;
  createdAt: string;
  action: string;
  summary: string[];
  files: {
    key: string;
    label: string;
    sha256Before: string;
    sha256After: string;
    versionBefore: string;
    versionAfter: string;
  }[];
}

export interface EvidenceFact {
  id: string;
  metric: string;
  date: string;
  kind?: 'same_day' | 'prior';
  state: 'observed' | 'archived' | 'missing' | 'conflict' | 'not_applicable';
  value: number | null;
  unit?: string;
  scope?: string;
  source?: string;
  chain?: string;
  available_at?: string | null;
  reason?: string;
  subtract_pp?: [string, string];
}

export interface EvidenceRecord {
  review_date: string;
  mode: 'daily' | 'archive_replay';
  cutoff: string | null;
  facts: EvidenceFact[];
}

export interface EvidenceCheckResult {
  ok: boolean;
  status: string;
  errors: string[];
  items: { id: string; metric: string; status: string }[];
  calculations: { id: string; recomputed: number; unit: string }[];
  chains: string[];
}

export type MarketKind = 'CN' | 'US' | 'HK' | 'TW' | 'KR' | 'FR' | 'UK' | 'JP' | 'DE' | 'FUT' | 'CRYPTO';
export type CurrencyCode = 'CNY' | 'USD' | 'HKD' | 'TWD' | 'KRW' | 'EUR' | 'GBP' | 'GBp' | 'JPY' | 'PTS' | 'USDT';
export type WorkbenchMode = 'research' | 'short_term';

export type ActiveTab =
  | 'dashboard'
  | 'market_temp'
  | 'etf_flow'
  | 'watchlist'
  | 'technical'
  | 'trades'
  | 'backtest'
  | 'intel'
  | 'methodology'
  | 'cognition'
  | 'ledger'
  | 'maintenance'
  | 'st_watch'
  | 'st_ladder'
  | 'st_clouds'
  | 'st_anomaly'
  | 'st_themes'
  | 'st_lhb';

export interface EntityRef {
  kind: 'methodology' | 'cognition' | 'conflict' | 'judgment' | 'daily';
  id: string;
}

export interface IntradayPoint {
  t: string;
  p: number;
  a: number;
  c: number;
}

export interface IntradayAnalysis {
  available: boolean;
  barCount: number;
  openPct?: number;
  closePct?: number;
  amplitudePct?: number;
  closePosPct?: number;
  firstMinAmtYi?: number | null;
  dayHigh?: { price: number; time: string; pct: number | null };
  dayLow?: { price: number; time: string; pct: number | null };
  amSession?: {
    high: { price: number; time: string };
    low: { price: number; time: string };
    close: number;
    closePct: number;
  } | null;
  pmEarlyHigh?: { price: number; time: string; pct: number } | null;
  maxUp10m?: { deltaPct: number; deltaPts: number; fromTime: string; toTime: string } | null;
  maxDown10m?: { deltaPct: number; deltaPts: number; fromTime: string; toTime: string } | null;
  aboveAvgRatioPct?: number;
  tail30mPct?: number;
  tailDirection?: string;
  sparkline?: IntradayPoint[];
}

export interface DailyAuthBar {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  preClose: number | null;
  pct: number | null;
  amountYi: number | null;
  prevAmountYi?: number | null;
  turnoverPct?: number | null;
}

export interface IndexPacketItem {
  code: string;
  secid: string;
  name: string;
  dailyAuth: DailyAuthBar;
  intradayDate: string;
  intradaySource: string;
  dailySource: string;
  intraday: IntradayAnalysis;
}

export interface WatchStockPacketItem {
  code: string;
  fullCode: string;
  name: string;
  role: string;
  dailyAuth: DailyAuthBar;
  intradayDate: string;
  intradaySource: string;
  intraday: IntradayAnalysis;
}

export interface MarketPacket {
  isDemoPacket?: boolean;
  fetchedAt: string;
  requestedDate: string;
  actualTradeDate: string;
  dateMismatchWarning: string | null;
  totalIntradayBars: number;
  marketSummary: {
    twoMarketAmtYi: number | null;
    prevTwoMarketAmtYi: number | null;
    volDeltaYi: number | null;
    volDeltaPct: number | null;
    breadth: {
      ok: boolean;
      source?: string;
      up?: number | null;
      down?: number | null;
      flat?: number | null;
      total?: number | null;
      fromArchive?: boolean;
      archiveFetchedAt?: string;
      redRatePct?: number | null;
      shAmtYi?: number | null;
      szAmtYi?: number | null;
      bjAmtYi?: number | null;
      error?: string;
    };
  };
  indices: IndexPacketItem[];
  limitPools: {
    ok: boolean;
    source: string;
    actualDate?: string;
    ztCount: number | null;
    dtCount: number | null;
    zbCount: number | null;
    sealRatePct: number | null;
    burstRatePct: number | null;
    maxBoard: number;
    lianbanCount: number;
    boardLadder: {
      board: number;
      count: number;
      stocks: {
        code: string;
        name: string;
        stat: string;
        industry: string;
        boardStyle: string;
        firstSealTime: string;
        turnoverPct: number | null;
        amountYi: number | null;
      }[];
    }[];
    clustersGe3: {
      industry: string;
      count: number;
      maxBoard: number;
      lianbanStocks: string[];
      sampleStocks: string[];
    }[];
    dtStocks: { code: string; name: string; industry: string; days: number; sealFundYi: number | null }[];
    zbSample: { code: string; name: string; industry: string; pct: number | null; openCount: number }[];
    error?: string;
  };
  watchStocks: WatchStockPacketItem[];
  dynamicCoreStocks?: WatchStockPacketItem[];
  catalystPoolSummary?: CatalystPoolSummary | null;
  reviewRoleSummary?: Record<string, any> | null;
  usOvernight: {
    ok: boolean;
    source: string;
    items: { code: string; name: string; close: number; pct: number; tradeTimeET: string }[];
  };
  evidenceRecord: EvidenceRecord;
  evidenceCheck: EvidenceCheckResult;
}

export type AiProvider =
  | 'codex_cli'
  | 'agy_cli'
  | 'gemini_cli'
  | 'deepseek'
  | 'qwen'
  | 'moonshot'
  | 'zhipu'
  | 'anthropic'
  | 'gemini'
  | 'openai'
  | 'custom';

export interface LocalCliStatus {
  command: string;
  model: string;
  reasoningEffort?: string;
  installed: boolean;
  version: string;
  loggedIn: boolean;
  authStatus: string;
}

export interface SafeApiProviderConfig {
  label?: string;
  hasApiKey: boolean;
  maskedKey: string;
  baseUrl: string;
  model: string;
  enableGoogleSearch?: boolean;
}

export interface AiSafeConfig {
  cliProbePending?: boolean;
  hasSavedConfig?: boolean;
  watchStocksConfigured?: boolean;
  watchStocksSource?: 'user' | 'legacy_unconfirmed' | 'unset';
  watchStocksLegacyPendingConfirm?: boolean;
  legacyWatchStocks?: string[];
  provider: AiProvider;
  temperature: number;
  watchStocks: string[];
  codex_cli: LocalCliStatus;
  agy_cli?: LocalCliStatus;
  gemini_cli: LocalCliStatus;
  deepseek: SafeApiProviderConfig;
  qwen: SafeApiProviderConfig;
  moonshot: SafeApiProviderConfig;
  zhipu: SafeApiProviderConfig;
  anthropic: SafeApiProviderConfig;
  gemini: SafeApiProviderConfig & { enableGoogleSearch: boolean };
  openai: SafeApiProviderConfig;
  custom: SafeApiProviderConfig & { label: string };
}

export interface QuickDraftNotePayload {
  noteId: string;
  target: 'cognition' | 'method' | 'judgment';
  symbol: string;
  symbolName: string;
  tag: string;
  text: string;
  createdAt: string;
  nonce: number;
}

export interface BenchmarkIndexItem {
  secid: string;
  code: string;
  name: string;
  nameEn?: string;
  marketKind: MarketKind;
  price: number | null;
  pct: number | null;
  chg: number | null;
  high: number | null;
  low: number | null;
  preClose: number | null;
  amplitudePct: number | null;
  amountYi: number | null;
  tradeTime?: string;
}

export interface StockResearchPacket {
  ok: boolean;
  collectedAt: string;
  target: {
    resolved: boolean;
    rawQuery: string;
    marketKind?: 'CN' | 'US' | 'HK';
    currency?: 'CNY' | 'USD' | 'HKD';
    secid?: string;
    code: string;
    market: string;
    secuCode: string;
    f10Code: string;
    usF10Code?: string;
    name: string;
    boardType: string;
  };
  snapshot: StockSnapshot | null;
  profile: {
    orgName: string;
    secType: string;
    emIndustry: string;
    csrcIndustry: string;
    hShareCode: string | null;
    chairman: string;
    mainBusiness: string;
    grade: string;
  } | null;
  concepts: string[];
  coreHighlights: { keyword: string; detail: string }[];
  financials: {
    period: string;
    noticeDate: string;
    currency?: string;
    revenueYi: number | null;
    revenueUsdB?: number | null;
    revenueYoyPct: number | null;
    parentNetProfitYi: number | null;
    parentNetProfitUsdB?: number | null;
    parentNetProfitYoyPct: number | null;
    deductNetProfitYi: number | null;
    deductNetProfitYoyPct: number | null;
    grossMarginPct: number | null;
    netMarginPct: number | null;
    roePct: number | null;
    debtRatioPct: number | null;
    eps: number | null;
    ocfPerShare: number | null;
    currentRatio?: number | null;
    inventoryDays?: number | null;
    grade: string;
  }[];
  businessBreakdown: {
    reportDate: string;
    dimension: string;
    item: string;
    revenueYi: number | null;
    revenueSharePct: number | null;
    grossMarginPct: number | null;
    grade: string;
  }[];
  shareholders: {
    gdrs: {
      endDate: string;
      noticeDate?: string;
      disclosedAt?: string;
      firstVisibleAt?: string;
      holderCount: number | null;
      holderChangePct: number | null;
      concentration: string;
      avgHoldAmtWan: number | null;
    }[];
    lockups: {
      unlockDate: string;
      sharesWan: number | null;
      ratioOfTotalPct: number | null;
      type: string;
    }[];
    topHolders: { name: string; ratioPct: number | null; change: string }[];
    grade: string;
  } | null;
  announcements: { date: string; category: string; title: string; url: string; grade: string }[];
  brokerReports: {
    date: string;
    org: string;
    title: string;
    rating: string;
    epsThisYear: number | null;
    peThisYear: number | null;
    epsNextYear: number | null;
    peNextYear: number | null;
    epsNextTwoYear: number | null;
    url: string;
    grade: string;
  }[];
  news: { date: string; title: string; media: string; summary: string; url: string; grade: string }[];
  crossMarketBenchmarks?: BenchmarkIndexItem[];
  counts: {
    financialPeriods: number;
    announcements: number;
    brokerReports: number;
    news: number;
  };
  errors: string[];
}

export interface PdfVisualCandidate {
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

export interface PdfVisualScan {
  ok: boolean;
  totalPages: number;
  scannedPages: number;
  candidateCount: number;
  chainPages: number[];
  scannedImagePages: number[];
  recommendedPages: number[];
  candidates: PdfVisualCandidate[];
}

export interface VisionCapabilityInfo {
  available: boolean;
  provider: string | null;
  model: string | null;
  fallbackFrom: string | null;
  reason: string;
  pdfRendererAvailable: boolean;
  maxVisionPagesCap?: number;
  defaultVisionPagesLimit?: number;
}

export interface PdfVisionPageResult {
  page: number;
  status: 'ok' | 'skipped' | 'error';
  imageType: string;
  titleHint?: string;
  markdown: string;
  provider?: string;
  model?: string;
  latencyMs?: number;
  width?: number;
  height?: number;
  error?: string;
}

export interface VisionExtractInfo {
  usedVision: boolean;
  imageType?: string;
  skippedDecorative?: boolean;
  provider?: string;
  model?: string;
  fallbackFrom?: string | null;
  latencyMs?: number;
  pagesAnalyzed?: number[];
  supplementsByPage?: Record<string, string>;
  results?: PdfVisionPageResult[];
}

export interface ExtractedDoc {
  fileName: string;
  ext: string;
  sourceKind?: 'document' | 'image';
  sizeBytes: number;
  pageCount: number | null;
  originalChars: number;
  extractedChars: number;
  truncated: boolean;
  warnings: string[];
  text: string;
  pdfToken?: string;
  visualScan?: PdfVisualScan | null;
  visionInfo?: VisionExtractInfo | null;
  visionCapability?: VisionCapabilityInfo | null;
}

export type ExtractMode = 'fast_ai' | 'hlg_deep' | 'hlg_handoff';

export interface AiIngestionResult {
  summary: string;
  newCards: Record<string, any>[];
  amendments: {
    cardId: string;
    cardTitle: string;
    batchNote: string;
    content: string;
    valid: boolean;
  }[];
  conflicts: {
    title: string;
    sides: string;
    conflictPoint: string;
    resolution: string;
  }[];
  discarded: { item: string; reason: string }[];
  warnings: string[];
  hlgMeta?: Record<string, any>;
}

export interface StockSnapshot {
  ok: boolean;
  fetchedAt?: string;
  source?: string;
  marketKind?: MarketKind;
  currency?: CurrencyCode;
  secid?: string;
  code: string;
  name?: string;
  tradeDate?: string;
  close?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  preClose?: number | null;
  pct?: number | null;
  amountYi?: number | null;
  amountUsdM?: number | null;
  amountUsdB?: number | null;
  volume?: number | null;
  turnoverPct?: number | null;
  volumeRatio?: number | null;
  amplitudePct?: number | null;
  totalCapYi?: number | null;
  totalCapUsdB?: number | null;
  floatCapYi?: number | null;
  peTtm?: number | null;
  pb?: number | null;
  ma5?: number | null;
  ma10?: number | null;
  ma20?: number | null;
  aboveMa5?: boolean | null;
  ma5BiasPct?: number | null;
  ret5dPct?: number | null;
  ret20dPct?: number | null;
  high20d?: number | null;
  low20d?: number | null;
  error?: string;
}

export interface SecuritySearchItem {
  resolved: boolean;
  marketKind: MarketKind;
  currency: CurrencyCode;
  mktNum: string;
  secid: string;
  code: string;
  market: string;
  secuCode: string;
  name: string;
  nameEn?: string;
  boardType: string;
  classify: string;
}

export interface WatchlistItem {
  secid: string;
  code: string;
  secuCode: string;
  name: string;
  marketKind: MarketKind;
  currency: CurrencyCode;
  exchange?: string;
  group: string;
  note: string;
}

export interface WatchlistIntradayPoint {
  t: string;
  p: number;
  a: number | null;
  v: number | null;
  up: boolean;
}

export interface WatchlistIntradayData {
  available: boolean;
  barCount: number;
  preClose: number | null;
  tradeDate: string;
  firstTime?: string;
  lastTime?: string;
  aboveAvgRatioPct?: number | null;
  points: WatchlistIntradayPoint[];
}

export interface ExtendedQuoteInfo {
  session: 'pre' | 'post' | 'overnight' | 'regular' | 'closed' | string;
  label: string;
  price: number | null;
  pct: number | null;
  chg: number | null;
  volume?: number | null;
  volumeView?: string;
  time: string;
  marketStatus: string;
  delayDesc: string;
  source: string;
}

export interface UsExtendedSessionDetail {
  lastPrice: number | null;
  chg: number | null;
  pct: number | null;
  volume: number | null;
  volumeView?: string;
  high: number | null;
  highTime?: string;
  low: number | null;
  lowTime?: string;
  updatedAt?: string;
}

export interface UsExtendedQuoteDetail {
  ticker: string;
  marketStatus: string;
  extendedQuote: ExtendedQuoteInfo | null;
  preMarket: UsExtendedSessionDetail | null;
  postMarket: UsExtendedSessionDetail | null;
  nbbo: {
    bidPrice: number | null;
    askPrice: number | null;
    bidSize: number | null;
    askSize: number | null;
  } | null;
  source: string;
}

export interface XueqiuLoginWindowStatus {
  ok: boolean;
  active: boolean;
  sessionId?: string;
  status: 'idle' | 'launching' | 'waiting_login' | 'verifying' | 'captured' | 'cancelled' | 'error' | 'timeout' | 'disabled';
  browserAvailable: boolean;
  browserName?: string;
  startedAt?: string;
  completedAt?: string | null;
  detectedCookiesCount?: number;
  hasToken?: boolean;
  userId?: string;
  screenName?: string;
  verifyOk?: boolean | null;
  message?: string;
  error?: string;
  config?: XueqiuSafeConfig;
}

export interface WatchlistQuoteItem extends WatchlistItem {
  price: number | null;
  preClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  pct: number | null;
  chg: number | null;
  volume: number | null;
  amount: number | null;
  amountYi: number | null;
  amountUsdM: number | null;
  amountUsdB: number | null;
  amplitudePct: number | null;
  turnoverPct: number | null;
  peTtm: number | null;
  volumeRatio: number | null;
  pb: number | null;
  totalCapYi: number | null;
  totalCapUsdB: number | null;
  closePosPct: number | null;
  sourceTier?: string;
  quoteNote?: string | null;
  extendedQuote?: ExtendedQuoteInfo | null;
  xueqiuFollowers?: number | null;
  dividendYield?: number | null;
  barDate?: string | null;
  quoteProvenance?: WatchlistQuoteProvenance | null;
  intraday: WatchlistIntradayData | null;
}

export interface CrossMarketPairConfig {
  id: string;
  title: string;
  usSecids: string[];
  cnSecids: string[];
  methodCards: string[];
  note: string;
}

export interface CrossMarketPairLive extends CrossMarketPairConfig {
  usLegs: { secid: string; code: string; name: string; price: number | null; pct: number | null }[];
  cnLegs: { secid: string; code: string; name: string; price: number | null; pct: number | null }[];
  usAvgPct: number | null;
  cnAvgPct: number | null;
  spreadPct: number | null;
  signal: string;
  signalTone: string;
  timingWarning?: CrossPairTimingWarning | null;
}

export interface WatchlistLiveResponse {
  ok: boolean;
  workspaceRoot?: string;
  fetchedAt: string;
  benchmarks: BenchmarkIndexItem[];
  items: WatchlistQuoteItem[];
  crossPairs: CrossMarketPairLive[];
  summary: {
    total: number;
    cnCount: number;
    usCount: number;
    hkCount: number;
    globalCount?: number;
    futCount?: number;
    cryptoCount?: number;
    upCount: number;
    downCount: number;
  };
}

export interface DailyKlinePoint {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  vol: number | null;
  amt: number | null;
  ampPct: number | null;
  pct: number | null;
  chg: number | null;
  turnoverPct: number | null;
}

export type KlineTimeframe = 'day' | 'week' | '60m' | '15m' | '1m';

export interface TrendlineSegment {
  school: 'victor' | 'demark';
  kind: 'resistance' | 'support';
  label: string;
  cardId: string;
  x1: number;
  y1: number;
  date1: string;
  x2: number;
  y2: number;
  date2: string;
  endX: number;
  currentPrice: number | null;
  distPct: number | null;
  targetPrice?: number | null;
  slopePerBar: number | null;
  status: string;
  broken: boolean;
}

export interface RegressionChannel {
  school: 'regression';
  cardId: string;
  startX: number;
  endX: number;
  startDate: string;
  endDate: string;
  startMid: number;
  endMid: number;
  startUpper: number;
  endUpper: number;
  startLower: number;
  endLower: number;
  sigma: number;
  rSquared: number;
  slopePctTotal: number;
  posPct: number;
  direction: string;
  zoneLabel: string;
}

export interface TrendlineAnalysis {
  windowStartIdx: number;
  victor: {
    downLine: TrendlineSegment | null;
    upLine: TrendlineSegment | null;
  };
  demark: {
    supplyLine: TrendlineSegment | null;
    demandLine: TrendlineSegment | null;
    lowerChannel?: TrendlineSegment | null;
  };
  regressionChannel: RegressionChannel | null;
  patternLabel: string;
  signals: {
    vicUpBreakdown: number;
    vicDownBreakout: number;
    tdDemandBreakdown: number;
    tdSupplyBreakout: number;
    regChannelPosPct: number | null;
  };
}

export interface SecurityDetailData {
  ok: boolean;
  fetchedAt: string;
  timeframe?: KlineTimeframe;
  secid: string;
  code: string;
  secuCode: string;
  marketKind: MarketKind;
  currency: CurrencyCode;
  name: string;
  quoteMeta?: {
    verified: boolean;
    isFallbackKline: boolean;
    source: string;
    observedAt: string;
    tradeDate: string | null;
  };
  quote: {
    price: number | null;
    preClose: number | null;
    open: number | null;
    high: number | null;
    low: number | null;
    pct: number | null;
    chg: number | null;
    volume: number | null;
    amountYi: number | null;
    amountUsdM: number | null;
    amplitudePct: number | null;
    turnoverPct: number | null;
    volumeRatio: number | null;
    peTtm: number | null;
    pb: number | null;
    totalCapYi: number | null;
    totalCapUsdB: number | null;
    ma5: number | null;
    ma10: number | null;
    ma20: number | null;
    ma5BiasPct: number | null;
    ret5dPct: number | null;
    ret20dPct: number | null;
    extendedQuote?: ExtendedQuoteInfo | null;
    usExtendedDetail?: UsExtendedQuoteDetail | null;
    xueqiuFollowers?: number | null;
    dividendYield?: number | null;
    high52w?: number | null;
    low52w?: number | null;
  };
  intraday: WatchlistIntradayData;
  klines: DailyKlinePoint[];
  trendlines?: TrendlineAnalysis | null;
  tradeMarkers?: SymbolTradeMarkers | null;
  drawings?: ChartDrawing[];
  drawingAlerts?: ChartDrawingAlert[];
}

export interface TechnicalMetricOption {
  key: string;
  label: string;
  scope: 'market_sentiment' | 'stock_peak';
  unit: string;
  desc: string;
}

export type TechnicalSignalRole = 'overheat_no_chase' | 'exit_defense' | 'opportunity';
export type SentimentHoldAction = 'hold_trend' | 'trim_weak' | 'defend' | 'trial_left';
export type SentimentEntryAction = 'attack_ok' | 'no_chase_wait_pullback' | 'trial_only' | 'forbidden_new';

export interface TechnicalAlertRule {
  id: string;
  name: string;
  scope: 'market_sentiment' | 'stock_peak';
  metric: string;
  operator: '>=' | '<=' | '>' | '<' | '==';
  threshold: number;
  severity: 'high' | 'medium' | 'info';
  signalRole?: TechnicalSignalRole;
  enabled: boolean;
  sourceCardId: string;
  sourceCardTitle: string;
  actionAdvice: string;
}

export interface TriggeredTechnicalAlert {
  ruleId: string;
  ruleName: string;
  scope?: 'market_sentiment' | 'stock_peak';
  metric: string;
  actualValue: number;
  operator: string;
  threshold: number;
  severity: 'high' | 'medium' | 'info';
  signalRole?: TechnicalSignalRole;
  sourceCardId: string;
  sourceCardTitle: string;
  actionAdvice: string;
  secid?: string;
  secuCode?: string;
  stockName?: string;
  marketKind?: MarketKind;
  currency?: CurrencyCode;
  price?: number | null;
  pct?: number | null;
}

export interface MarketSentimentSnapshot {
  fetchedAt: string;
  up: number | null;
  down: number | null;
  flat: number | null;
  redRatePct: number | null;
  twoMarketAmtYi: number | null;
  ztCount: number | null;
  dtCount: number | null;
  zbCount: number | null;
  sealRatePct: number | null;
  burstRatePct: number | null;
  maxBoard: number;
  lianbanCount: number;
  topLeaders: { code: string; name: string; board: number; industry: string }[];
  sentimentScore: number;
  stage: string;
}

export interface TechnicalIndicators {
  price: number;
  preClose: number | null;
  pct: number | null;
  turnoverPct: number | null;
  ma5: number | null;
  ma10: number | null;
  ma20: number | null;
  ma60: number | null;
  ma5BiasPct: number | null;
  ma20BiasPct: number | null;
  ma60BiasPct: number | null;
  macdDif: number | null;
  macdDea: number | null;
  macdHist: number | null;
  macdTopDivergence: number;
  rsi6: number | null;
  rsi14: number | null;
  bollUpper: number | null;
  bollMid: number | null;
  bollLower: number | null;
  bollPosPct: number | null;
  atr14: number | null;
  atrPct: number | null;
  volRatio5d: number | null;
  upperShadowPct: number;
  lowerShadowPct: number;
  is2BTopSignal: number;
  isHighVolStall: number;
  vicUpBreakdown?: number;
  vicDownBreakout?: number;
  tdDemandBreakdown?: number;
  tdSupplyBreakout?: number;
  regChannelPosPct?: number | null;
  ret5dPct: number | null;
  ret20dPct: number | null;
  consecutiveUpDays: number;
  high20d: number | null;
  low20d: number | null;
  high60d: number | null;
  low60d: number | null;
  trendRegime: string;
}

export interface SupportResistanceLevel {
  code: string;
  price: number;
  distPct: number;
  kind: 'resistance' | 'support' | 'pivot';
  strength: '强共振' | '中级' | '参考';
  resonanceCount: number;
  score: number;
  schools: string[];
  cardIds: string[];
  labels: string[];
  primaryLabel: string;
}

export interface VolumeProfileBin {
  priceLow: number;
  priceHigh: number;
  priceMid: number;
  volume: number;
  pctOfMax: number;
}

export interface TechnicalAnalysisResponse {
  ok: boolean;
  analyzedAt: string;
  timeframe: KlineTimeframe;
  totalBars: number;
  target: {
    secid: string;
    code: string;
    secuCode: string;
    name: string;
    marketKind: MarketKind;
    currency: CurrencyCode;
    exchange?: string;
  };
  quoteMeta?: {
    verified: boolean;
    isFallbackKline: boolean;
    livePrice: number | null;
    source: string;
    tradeDate?: string | null;
    quoteTime?: string | null;
    supplementalTicker?: {
      price: number;
      quoteTime: string;
      timeBasis: string;
    };
    observedAt: string;
  };
  indicators: TechnicalIndicators;
  levels: {
    resistances: SupportResistanceLevel[];
    pivots: SupportResistanceLevel[];
    supports: SupportResistanceLevel[];
    volumeProfile: {
      bins: VolumeProfileBin[];
      poc: number | null;
      vah: number | null;
      val: number | null;
    };
    turtleStop2N: number | null;
    rewardRiskRatio: number | null;
    markdownSummary: string;
  };
  trendlines?: TrendlineAnalysis | null;
  tradeMarkers?: SymbolTradeMarkers | null;
  drawings?: ChartDrawing[];
  drawingAlerts?: ChartDrawingAlert[];
  triggeredAlerts: TriggeredTechnicalAlert[];
  klines: DailyKlinePoint[];
}

export interface StockRadarScanItem {
  secid: string;
  code: string;
  secuCode: string;
  name: string;
  marketKind: MarketKind;
  currency: CurrencyCode;
  price: number | null;
  pct: number | null;
  ma5BiasPct: number | null;
  ma20BiasPct: number | null;
  rsi6: number | null;
  volRatio5d: number | null;
  ret5dPct: number | null;
  macdTopDivergence: number;
  is2BTopSignal: number;
  isHighVolStall: number;
  trendRegime: string;
  alerts: TriggeredTechnicalAlert[];
}

export interface TechnicalRadarResponse {
  ok: boolean;
  fetchedAt: string;
  sentiment: MarketSentimentSnapshot;
  sentimentChain?: {
    current: SentimentNodeEntry;
    history: SentimentNodeEntry[];
    updatedAt: string | null;
  };
  driftAudit?: RuleCardDriftAudit;
  marketAlerts: TriggeredTechnicalAlert[];
  stockAlerts: TriggeredTechnicalAlert[];
  stockScans: StockRadarScanItem[];
  summary: {
    totalAlerts: number;
    highSeverityCount: number;
    alertedStockCount: number;
    scannedStockCount: number;
  };
}

export interface BackgroundJobSummary {
  id: string;
  kind:
    | 'daily_review'
    | 'ingest_methodology'
    | 'ingest_cognition'
    | 'judgment_draft'
    | 'intel_digest'
    | 'quant_sync'
    | 'quant_universe_sync'
    | 'quant_fundamentals_sync'
    | 'quant_backtest'
    | 'quant_walk_forward'
    | 'quant_setup';
  title: string;
  stage?: string;
  pct?: number;
  logs?: { time: string; level: string; msg: string }[];
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  queuedAt?: string | null;
  runningStartedAt?: string | null;
  finishedAt: string | null;
  meta: Record<string, any>;
  dedupeKey?: string | null;
  deduplicated?: boolean;
  error: string | null;
  errorCode?: string | null;
  errorMeta?: Record<string, any> | null;
  hasResult: boolean;
}

export interface BackgroundJobDetail extends BackgroundJobSummary {
  result: any;
}

export interface AutoReviewResult {
  ok: boolean;
  form: Record<string, any>;
  structuredSidecar?: DailyReviewStructuredSidecar | null;
  reconcile?: ReconcileReport | null;
  auditTrail: {
    provider: string;
    model: string;
    latencyMs: number;
    tradeDate: string;
    intradayBarsGrounded: number;
    fetchedAt: string;
    usage?: Record<string, any> | null;
    groundingSources?: { title: string; uri: string }[];
    warnings: string[];
  };
}

// ============================================================================
// P0 / P1 / P2 全量演进类型定义
// ============================================================================

export interface ReconcileItem {
  id: string;
  field: string;
  fieldLabel: string;
  metricLabel: string;
  aiValue: string;
  authValue: string;
  diffText: string;
  status: 'pass' | 'drift' | 'info';
  severity: 'ok' | 'low' | 'medium' | 'high';
  snippet: string;
  replacement: string;
  autoFixable: boolean;
}

export interface ReconcileReport {
  checkedCount: number;
  driftCount: number;
  passCount: number;
  items: ReconcileItem[];
  fullTagCrossCheck?: {
    tags: string[];
    draggingSignals: string[];
    regulatory: { hit: boolean; hits: RegulatoryWatchItem[]; summary: string };
    overseasDivergence: { usAvgPct: number; cnAvgPct: number; stockPct: number; spreadVsUs: number } | null;
  };
}

export interface RegulatoryWatchItem {
  id: string;
  code: string;
  name: string;
  reason: string;
  level: 'ban' | 'monitor' | 'warning';
  startDate: string;
  endDate: string;
  active: boolean;
}

export interface SentimentNodeEntry {
  date: string;
  recordedAt: string;
  sentimentScore: number;
  redRatePct: number | null;
  ztCount: number | null;
  dtCount: number | null;
  burstRatePct: number | null;
  maxBoard: number;
  twoMarketAmtYi: number | null;
  node: string;
  prevNode: string | null;
  scoreDelta: number;
  channel: 'attack_ok' | 'hold_no_chase' | 'trial_only' | 'realize_only' | 'forbidden_new';
  channelLabel: string;
  holdAction?: SentimentHoldAction;
  holdLabel?: string;
  entryAction?: SentimentEntryAction;
  entryLabel?: string;
  coolingTriggers?: string[];
  coolingTriggered?: boolean;
  maxPositionPct: number;
  colorTone: string;
  boundCards: string[];
  actionNote: string;
}

export interface RuleCardDriftAudit {
  ok: boolean;
  trackedCount: number;
  totalCardLinked: number;
  driftedCount: number;
  cardVersion: string;
  driftedRules: {
    ruleId: string;
    ruleName: string;
    sourceCardId: string;
    sourceCardTitle: string;
    savedHash: string;
    currentHash: string;
    credibilityScore: number | null;
  }[];
}

export interface PreflightInboxItem {
  id: string;
  severity: 'high' | 'medium' | 'info';
  category: string;
  title: string;
  detail: string;
  actionTab: ActiveTab;
  actionEntity: EntityRef | null;
}

export interface StopLossCoverage {
  withMarketData: boolean;
  openHoldingsCount: number;
  trackedStopCount: number;
  verifiedCount: number;
  unverifiedCount: number;
  triggeredCount: number;
  quoteAsOf: string | null;
  status: 'no_stop_holdings' | 'verified_ok' | 'triggered' | 'unverified';
  error: string | null;
}

export interface PreflightReport {
  ok: boolean;
  checkedAt: string;
  today: string;
  latestSentimentNode: SentimentNodeEntry | null;
  stopLossCoverage?: StopLossCoverage;
  summary: {
    totalItems: number;
    highCount: number;
    mediumCount: number;
    dueHypCount: number;
    soonHypCount: number;
    driftedRuleCount: number;
    regulatoryCount: number;
    vetoCount: number;
    unverifiedStopCount?: number;
    triggeredStopCount?: number;
  };
  items: PreflightInboxItem[];
  latestNextDaySop?: DailyReviewNextDaySopSummary | null;
}

export interface ForwardPerf {
  matched: boolean;
  entryDate?: string | null;
  entryPrice?: number | null;
  latestDate?: string | null;
  latestPrice?: number | null;
  tradingDaysElapsed?: number;
  retT1Pct?: number | null;
  retT5Pct?: number | null;
  retT20Pct?: number | null;
  retT60Pct?: number | null;
  retSincePct?: number | null;
  maxGainPct?: number | null;
  maxDrawdownPct?: number | null;
  maxAdverseFromEntryPct?: number | null;
}

export interface TrackedJudgmentItem {
  id: string;
  recordKey: string;
  target: string;
  stockCode: string;
  stockName: string;
  secid: string;
  marketKind: 'CN' | 'US' | 'HK';
  currency: 'CNY' | 'USD' | 'HKD';
  date: string;
  score: number | null;
  conclusion: string;
  methodIds: string[];
  perf: ForwardPerf;
  hypothesisAlerts: {
    id: string;
    content: string;
    dueDate: string | null;
    daysLeft: number | null;
    status: 'due' | 'soon' | 'upcoming' | 'unscheduled';
    calendarPending?: boolean;
  }[];
  dueCount: number;
  soonCount: number;
}

export interface VetoLedgerItem {
  id: string;
  date: string;
  code: string;
  name: string;
  resolvedName?: string;
  secid?: string;
  marketKind: 'CN' | 'US' | 'HK';
  vetoType: 'veto' | 'watch_pass' | 'missed';
  priceAtVeto: number | null;
  reason: string;
  cardIds: string[];
  direction: string;
  createdAt: string;
  perf?: ForwardPerf;
  qualityLabel?: string;
}

export interface DecisionWindowGroup {
  total: number;
  mature: number;
  meanReturnPct: number | null;
  winRatePct: number | null;
  benchmarkCount: number;
  benchmarkReturnPct: number | null;
  excessReturnPct: number | null;
}

export interface JudgmentTrackerResponse {
  ok: boolean;
  updatedAt: string;
  judgments: TrackedJudgmentItem[];
  calibrationBuckets: {
    key: string;
    label: string;
    count: number;
    winRatePct: number | null;
    avgRetT5Pct: number | null;
    avgRetT20Pct: number | null;
    avgRetSincePct: number | null;
  }[];
  vetos: VetoLedgerItem[];
  buyVsVetoAudit: {
    windows: { days: number; buy: DecisionWindowGroup; veto: DecisionWindowGroup; spreadPp: number | null }[];
    bullishCount: number;
    vetoCount: number;
    avgBullishRetPct: number | null;
    avgVetoRetPct: number | null;
    alphaSpreadPct: number | null;
    dodgeCrashCount: number;
    missedBigWinCount: number;
    overTighteningWarning: boolean;
    verdict: string;
  };
  dualMetricStats?: DualMetricJudgmentStats | null;
}

export interface TradeRecord {
  id: string;
  csvImportKey?: string;
  importStatus?: 'new' | 'suspect' | 'duplicate';
  confirmSeparateFill?: boolean;
  accountType: 'real' | 'sim';
  date: string;
  time: string;
  code: string;
  name: string;
  marketKind: 'CN' | 'US' | 'HK';
  currency: 'CNY' | 'USD' | 'HKD';
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  fee: number;
  stopLossPrice: number | null;
  targetPrice: number | null;
  cardIds: string[];
  themes: string[];
  emotionTag: string;
  planScore: number;
  note: string;
  isDayT?: boolean;
  isSameDayTwoWay?: boolean;
  sameDayMatchedQty?: number;
  sameDayRealizedPnl?: number | null;
  matchedQty?: number;
  unmatchedQty?: number;
  reconciliationStatus?: 'open_lot' | 'matched' | 'partial_unmatched' | 'unmatched';
  realizedPnl?: number | null;
  returnPct?: number | null;
  rMultiple?: number | null;
  riskCoveragePct?: number | null;
  coveredRMultiple?: number | null;
  excursionBasis?: 'fills' | 'daily' | 'minute' | null;
  observedMfePct?: number | null;
  observedMaePct?: number | null;
  holdingDays?: number | null;
  mfePct?: number | null;
  maePct?: number | null;
  exitAudit?: {
    afterT1Pct: number | null;
    afterT5Pct: number | null;
    afterT20Pct: number | null;
    verdict: string;
  } | null;
}

export interface TradeHolding {
  positionKey?: string;
  accountType?: 'real' | 'sim';
  code: string;
  secid: string;
  name: string;
  marketKind: 'CN' | 'US' | 'HK';
  currency: 'CNY' | 'USD' | 'HKD';
  quantity: number;
  avgCost: number;
  currentPrice: number | null;
  costBasisValue?: number;
  valuationBasis?: 'live_quote' | 'unverified_cost_only';
  quoteVerified?: boolean;
  quoteStale?: boolean;
  quoteDate?: string | null;
  marketValue: number | null;
  weightPct: number | null;
  weightStatus?: 'ok' | 'unverified_fx';
  unrealizedPnl: number | null;
  unrealizedPct: number | null;
  stopLossPrice: number | null;
  lotStopCount?: number;
  stopDistPct: number | null;
  hitStop: boolean;
  stopCheckStatus?: 'no_stop' | 'verified_ok' | 'triggered' | 'unverified';
  exceedsSingleCap: boolean;
  themes: string[];
  cardIds: string[];
  firstEntryDate: string;
}

export interface CurrencyExposureBucket {
  currency: 'CNY' | 'USD' | 'HKD' | string;
  marketValue: number | null;
  knownMarketValue?: number;
  costBasisValue?: number;
  unrealizedPnl: number | null;
  knownUnrealizedPnl?: number;
  realizedPnl?: number;
  holdingsCount: number;
  valuedHoldingsCount?: number;
  closedCount?: number;
}

export interface TradeLedgerAnalytics {
  ok: boolean;
  accountFilter?: 'real' | 'sim' | 'all';
  baseCurrency?: string;
  singleCurrency?: string | null;
  updatedAt: string | null;
  settings: {
    accountCapital: number;
    baseCurrency?: string;
    commissionRate: number;
    maxSinglePct: number;
    maxThemePct: number;
  };
  emotionTagOptions: string[];
  kpi: {
    totalTrades: number;
    closedCount: number;
    unmatchedSellsCount?: number;
    openHoldingsCount: number;
    valuedHoldingsCount?: number;
    totalRealizedPnl: number | null;
    totalUnrealizedPnl: number | null;
    knownUnrealizedPnl?: number | null;
    totalPnl: number | null;
    totalMarketValue: number | null;
    positionRatioPct: number | null;
    winRatePct: number | null;
    profitFactor: number | null;
    avgR: number | null;
    avgWin: number | null;
    avgLoss: number | null;
    avgPlanScore: number;
    edgeScore: number;
    dayTCount: number;
    dayTPnl: number | null;
    totalMistakeCost: number | null;
    mixedCurrencyWarning?: boolean;
  };
  holdings: TradeHolding[];
  holdingStopAlerts: { code: string; accountType?: 'real' | 'sim'; name: string; currentPrice?: number; stopLossPrice?: number; quoteDate?: string | null; detail: string }[];
  holdingStopUnverified?: { code: string; accountType?: 'real' | 'sim'; name: string; avgCost?: number; stopLossPrice?: number; quoteDate?: string | null; detail: string }[];
  unmatchedSells?: { id: string; date: string; code: string; name: string; accountType: 'real' | 'sim'; matchedQty: number; unmatchedQty: number; reconciliationStatus: string }[];
  stopLossCoverage?: {
    withMarketData: boolean;
    openHoldingsCount: number;
    valuedHoldingsCount?: number;
    trackedStopCount: number;
    verifiedCount: number;
    unverifiedCount: number;
    triggeredCount: number;
    quoteAsOf: string | null;
    status: string;
    error: string | null;
  };
  themeExposure: { theme: string; marketValue: number | null; byCurrency?: Record<string, number>; currencies?: string[]; weightPct: number | null; weightStatus?: 'ok' | 'unverified_fx'; exceedsThemeCap: boolean }[];
  themeExposureOverlapping?: boolean;
  currencyExposure?: CurrencyExposureBucket[];
  hasMixedCurrencies?: boolean;
  trades: TradeRecord[];
  pnlCalendar: { date: string; pnl: number | null; currency?: string | null; mixedCurrency?: boolean; byCurrency?: Record<string, number>; count: number; wins: number; losses: number; dayTCount: number }[];
  cardAttribution: { cardId: string; cardTitle: string; count: number; winRatePct: number; avgR: number | null; totalPnl: number | null; currency?: string | null; mixedCurrency?: boolean; byCurrency?: Record<string, number> }[];
  mistakeAttribution: { tag: string; count: number; winRatePct: number; totalPnl: number | null; lossCost: number | null; currency?: string | null; mixedCurrency?: boolean; byCurrency?: Record<string, number>; lossByCurrency?: Record<string, number>; isDiscipline: boolean }[];
}

export interface SymbolTradeMarkers {
  code?: string;
  accountType?: 'real' | 'sim' | 'all';
  multiAccountConflict?: boolean;
  accounts?: {
    real: { holdingQty: number; avgCostPrice: number | null; stopLossPrice: number | null };
    sim: { holdingQty: number; avgCostPrice: number | null; stopLossPrice: number | null };
  };
  markers: {
    id: string;
    date: string;
    time: string;
    side: 'BUY' | 'SELL';
    accountType?: 'real' | 'sim';
    price: number;
    quantity: number;
    emotionTag: string;
    cardIds: string[];
    note: string;
  }[];
  holdingQty: number;
  avgCostPrice: number | null;
  stopLossPrice: number | null;
}

export type ChartDrawingType =
  | 'trendline'
  | 'hline'
  | 'note'
  | 'rayLine'
  | 'straightLine'
  | 'segment'
  | 'parallelStraightLine'
  | 'priceChannelLine'
  | 'fibonacciLine'
  | 'measure'
  | 'priceLine'
  | 'rect'
  | 'text';

export interface ChartDrawingPoint {
  timestamp: number;
  value: number;
  dataIndex?: number;
}

export interface ChartDrawing {
  id: string;
  type: ChartDrawingType;
  kind?: string;
  rawOverlayName?: string;
  color: string;
  label?: string;
  alertEnabled?: boolean;
  alertDirection?: 'above' | 'below' | 'both';
  extendRight?: boolean;
  date1?: string;
  price1?: number;
  date2?: string;
  price2?: number;
  date?: string;
  price?: number;
  text?: string;
  points?: ChartDrawingPoint[];
  styles?: Record<string, any>;
  createdAt?: string;
  updatedAt?: string;
}

export type CitationVerificationStatus = 'CandidateIndexed' | 'HumanVerified' | 'Disputed';

export interface CitationVerificationRecord {
  status: CitationVerificationStatus;
  note?: string;
  verifiedAt: string;
  updatedBy?: string;
}

export interface ChartDrawingAlert {
  id: string;
  ruleId: string;
  secid: string;
  stockName: string;
  ruleName: string;
  actualValue: number;
  threshold: number;
  severity: 'high' | 'medium' | 'info';
  actionAdvice: string;
}

export interface SchedulerConfig {
  enabled: boolean;
  intradayScanEnabled: boolean;
  intradayIntervalMin: number;
  postMarketSnapshotEnabled: boolean;
  postMarketHour: number;
  postMarketMinute: number;
  globalMarketSyncEnabled?: boolean;
  lastHkSyncDate?: string | null;
  lastUsSyncDate?: string | null;
  onlyHighSeverityPush: boolean;
  webhooks: {
    feishu: { enabled: boolean; url: string };
    wecom: { enabled: boolean; url: string };
    dingtalk: { enabled: boolean; url: string };
    bark: { enabled: boolean; url: string };
    custom: { enabled: boolean; url: string };
  };
  lastIntradayScanAt: string | null;
  lastPostMarketDate: string | null;
  updatedAt: string | null;
}

export interface SchedulerStatusResponse {
  ok: boolean;
  config: SchedulerConfig;
  inTradingWindow: boolean;
  logs: { id: string; time: string; type: string; source: string; status: string; summary: string; pushResults?: any[] }[];
  recentBrowserNotifs: { id: string; time: string; title: string; body: string; count: number }[];
}

export interface PeriodicSummary {
  ok: boolean;
  periodType: 'week' | 'month';
  periodLabel: string;
  startDate: string;
  endDate: string;
  stats: {
    dailyReviewCount: number;
    avgDailyScore: number | null;
    minDailyScore: number | null;
    maxDailyScore: number | null;
    anchorTotal: number;
    anchorHit: number;
    anchorFail: number;
    anchorPartial: number;
    anchorVerified: number;
    anchorPending: number;
    anchorHitRatePct: number | null;
    judgmentCount: number;
    vetoCount: number;
    tradeCount: number;
    closedTradeCount: number;
    accountPerformance: { accountType: 'real' | 'sim'; byCurrency: Record<string, number>; closedCount: number; winRatePct: number | null }[];
    periodRealizedPnl: number | null;
    periodWinRate: number | null;
    openGapCount: number;
  };
  dailySeries: { id: string; date: string; title: string; score: number | null; marketState: string; gapCount: number }[];
  judgments: { id: string; recordKey: string; date: string; target: string; score: number | null; conclusion: string }[];
  vetos: VetoLedgerItem[];
  sentimentHistory: SentimentNodeEntry[];
  topCards: { id: string; title: string; count: number }[];
  gaps: string[];
}

export interface PeriodicAiReport {
  headline: string;
  marketRegimeReview: string;
  researchAndExecutionReview: string;
  topLessons: string[];
  cardEvolutionProposals: { cardId: string; action: string; reason: string }[];
  nextPeriodFocus: string[];
}

export interface DebateTranscript {
  enabled: boolean;
  totalLatencyMs: number;
  bullBrief: { thesis?: string; catalysts?: string[]; keyNumbers?: string[]; cardRefs?: string[]; upsideScenario?: string };
  bearBrief: { thesis?: string; killSwitches?: string[]; crowdingRisks?: string[]; cardRefs?: string[]; downsideScenario?: string };
  chiefArbitration: string;
}

export interface WorkspaceEntryItem {
  path: string;
  label: string;
  exists: boolean;
  isActive: boolean;
  isDefault: boolean;
  kbMode?: 'v1' | 'v2';
}

export interface WorkspaceProfileInfo {
  buildInfo?: { version: string | null; channel: string; revision: string | null; builtAt: string | null };
  ok: boolean;
  appVersion: string;
  isPortableMode: boolean;
  activeProjectRoot: string;
  activeCurrentDir: string;
  stateDir: string;
  kbMode?: 'v1' | 'v2';
  workspaces: WorkspaceEntryItem[];
}

export interface LicenseStatusInfo {
  ok: boolean;
  activated: boolean;
  valid: boolean;
  schemaVersion?: number;
  tier:
    | 'developer'
    | 'friend_trial'
    | 'pro_lifetime'
    | 'pro_annual'
    | 'max_lifetime'
    | 'max_annual'
    | 'partner'
    | 'free'
    | string;
  tierLabel: string;
  holder: string;
  licenseId: string;
  issuedAt: string;
  expiresAt: string | null;
  updatesUntil?: string | null;
  perpetualFallback?: boolean;
  perpetualFallbackActive?: boolean;
  fallbackMajor?: number;
  maxDevices?: number;
  boundDevicesCount?: number;
  machineCode?: string;
  buildDate?: string;
  daysRemaining: number | null;
  note: string;
  activatedAt: string | null;
  keyPreview: string;
  enforcementMode: 'permissive' | 'enforced' | string;
  edition: string;
  features?: string[];
  proUnlocked: boolean;
  maxUnlocked?: boolean;
  partnerUnlocked?: boolean;
  proFeatures: string[];
  maxFeatures?: string[];
  partnerFeatures?: string[];
}

export interface EntitlementDomainMeta {
  key: string;
  label: string;
  labelEn: string;
  order: number;
}

export interface FreeCoreFeatureMeta {
  key: string;
  category: string;
  label: string;
  labelEn: string;
  desc: string;
  descEn: string;
}

export interface EntitlementFeatureMatrixRow {
  key: string;
  category: string;
  requiredTier: 'free' | 'pro' | 'max' | 'partner';
  label: string;
  labelEn: string;
  desc: string;
  descEn: string;
  tiers: { free: boolean; pro: boolean; max: boolean; partner: boolean };
  unlocked: boolean;
}

export interface EntitlementsSnapshot {
  enforced: boolean;
  tier: string;
  normalizedTier?: 'free' | 'pro' | 'max' | 'partner';
  unlockedTiers: string[];
  features: Record<string, boolean>;
  featureMeta?: Record<
    string,
    {
      requiredTier: string;
      label: string;
      desc: string;
      category?: string;
      labelEn?: string;
      descEn?: string;
    }
  >;
  domains?: EntitlementDomainMeta[];
  freeFeatures?: FreeCoreFeatureMeta[];
  featureMatrix?: EntitlementFeatureMatrixRow[];
  partnerManifest?: Record<string, any> | null;
}

export interface UpgradeRequiredEventDetail {
  ok: false;
  code: 'UPGRADE_REQUIRED';
  feature: string;
  requiredTier: 'pro' | 'max' | 'partner' | string;
  featureLabel?: string;
  machineCode?: string;
  message: string;
}

export interface EulaStatusInfo {
  required: boolean;
  accepted: boolean;
  rawAccepted?: boolean;
  version: string;
  acceptedAt: string | null;
  edition: string;
  title: string;
  clauses: { title: string; body: string }[];
  disclaimerText: string;
  executionBoundaryText: string;
}

export interface AppProfileResponse {
  ok: boolean;
  edition?: 'personal' | 'cn_commercial' | 'global_commercial' | 'partner' | string;
  editionLabel?: string;
  buildDate?: string;
  features?: {
    crypto: boolean;
    liveCryptoExecution: boolean;
    allowCommunityScrapers?: boolean;
    showDisclaimerBanner: boolean;
    lockBrandDisclaimer?: boolean;
  };
  disclaimerText?: string;
  executionBoundaryText?: string;
  eula?: EulaStatusInfo;
  workspaceProfile: WorkspaceProfileInfo;
  license: LicenseStatusInfo;
  entitlements?: EntitlementsSnapshot;
}

export type IntelRoute = 'cognition' | 'methodology' | 'both' | 'sentiment';

export interface IntelZsxqGroupConfig {
  groupId: string;
  name: string;
  type?: string;
  memberCount?: number;
  readable?: boolean;
  latestDate?: string;
  accessError?: string;
  enabled: boolean;
  route: IntelRoute;
}

export interface IntelLocalFolderConfig {
  id: string;
  name: string;
  dirPath: string;
  route: IntelRoute;
  extensions?: string[];
  nameIncludes?: string;
  maxAgeDays?: number;
  enabled: boolean;
}

export interface IntelPublicFeedConfig {
  id: string;
  name: string;
  route: IntelRoute;
  enabled: boolean;
  symbols?: string[];
}

export interface IntelRssFeedConfig {
  id: string;
  name: string;
  url: string;
  route: IntelRoute;
  enabled: boolean;
}

export interface IntelHubConfig {
  version: string;
  schedule: {
    enabled: boolean;
    dailyHour: number;
    dailyMinute: number;
    autoAiDistill: boolean;
    autoWechatSync: boolean;
    pushWebhookSummary: boolean;
    lookbackDays: number;
    lastRunDate: string | null;
    lastRunAt: string | null;
  };
  zsxq: {
    enabled: boolean;
    groups: IntelZsxqGroupConfig[];
    maxTopicsPerGroup: number;
    minChars: number;
  };
  wechat: {
    enabled: boolean;
    toolDir: string;
    webPort: number;
    minChars: number;
    accountRoutes: Record<string, { enabled: boolean; route: IntelRoute }>;
  };
  localFolders: IntelLocalFolderConfig[];
  publicFeeds: IntelPublicFeedConfig[];
  rssFeeds: IntelRssFeedConfig[];
  updatedAt: string | null;
}

export interface WechatBridgeAccount {
  id: string;
  bookId: string;
  name: string;
  category: string;
  sourceEnabled: boolean;
  enabled: boolean;
  route: IntelRoute;
  lastArticleDate: string;
  lastArticleTitle: string;
  totalSynced: number;
  recent7dCount: number;
  lastStatus: string;
  lastError: string;
}

export interface WechatBridgeStatus {
  ok: boolean;
  connected: boolean;
  toolDir: string;
  archiveDir?: string;
  webUiUrl: string;
  webUiRunning: boolean;
  totalArchived: number;
  latestArchivedDate?: string;
  accounts: WechatBridgeAccount[];
  lastGlobalCheckAt?: string;
  message?: string;
}

export interface IntelCandidateItem {
  cid: string;
  targetLibrary: 'cognition' | 'methodology';
  kind: 'new_card' | 'amendment' | 'conflict';
  action: string;
  title: string;
  subtitle: string;
  status: 'pending' | 'committed' | 'dismissed';
  sourceTag: string;
  payload: Record<string, any>;
}

export interface IntelRawItem {
  itemKey: string;
  channel: 'zsxq' | 'wechat' | 'xueqiu' | 'local_folder' | 'public_feed' | 'rss' | 'manual_url';
  sourceName: string;
  sourceId: string;
  route: IntelRoute;
  title: string;
  author: string;
  publishedAt: string;
  collectedAt?: string;
  firstCollectedAt?: string;
  legacyDate?: string;
  date: string;
  url: string;
  tags: string[];
  wordCount: number;
  excerpt?: string;
  content: string;
}

export interface IntelBatchRecord {
  id: string;
  createdAt: string;
  date: string;
  sinceDate: string;
  trigger: string;
  runAi: boolean;
  stats: {
    totalFetched: number;
    freshCount: number;
    byChannel: Record<string, number>;
    candidateCount: number;
    cognitionCandidateCount: number;
    methodologyCandidateCount: number;
    discardedCount: number;
  };
  aiSummaries: { cognition: string; methodology: string };
  aiMeta?: {
    provider?: string;
    extractMode?: ExtractMode;
    cognitionLatencyMs?: number;
    methodologyLatencyMs?: number;
    handoffTasks?: any[];
  };
  sentimentDigest: {
    itemCount: number;
    sourceHighlights: { sourceName: string; count: number; latestTitle: string; latestDate: string; excerpt: string; url: string }[];
    hotThemes: { kw: string; hits: number }[];
  } | null;
  candidates: IntelCandidateItem[];
  discarded: { targetLibrary: string; item: string; reason: string }[];
  rawItems: IntelRawItem[];
  errors: string[];
}

export interface IntelHubOverviewResponse {
  ok: boolean;
  isPortableMode: boolean;
  config: IntelHubConfig;
  publicFeedCatalog: { id: string; name: string; kind: string; route: IntelRoute; desc: string }[];
  rssPresetCatalog: { id: string; name: string; url: string; route: IntelRoute; category: string; desc: string }[];
  batches: IntelBatchRecord[];
  pendingCandidatesCount: number;
  watermarkCount: number;
  wechatBridge: WechatBridgeStatus;
  xueqiu?: XueqiuSafeConfig;
}

export interface XueqiuFollowedUser {
  uid: string;
  name: string;
  note?: string;
  enabled: boolean;
  route: IntelRoute;
}

export interface XueqiuTrackedCube {
  symbol: string;
  name: string;
  enabled: boolean;
  route: IntelRoute;
}

export interface XueqiuSafeConfig {
  allowed: boolean;
  enabled: boolean;
  hasCookie: boolean;
  hasToken: boolean;
  tokenMasked: string;
  userId: string;
  screenName: string;
  lastVerifiedAt: string | null;
  lastVerifyOk: boolean | null;
  lastVerifyMessage: string;
  supplementQuotes: boolean;
  intelEnabled: boolean;
  intelRoute: IntelRoute;
  includeHomeTimeline: boolean;
  includeHotRank: boolean;
  includeFlashNews: boolean;
  minPostChars: number;
  followedUsers: XueqiuFollowedUser[];
  trackedCubes: XueqiuTrackedCube[];
  trackedStockSymbols: string[];
  clipStats: {
    postsCount: number;
    watchlistCount: number;
    cubesCount: number;
    quotesCount: number;
    lastClipAt: string | null;
  };
  updatedAt: string | null;
}

export interface XueqiuBookmarkletInfo {
  bookmarkletUrl: string;
  workbenchImportUrl: string;
  usageSteps: string[];
}

export interface XueqiuHotStockItem {
  rank: number;
  xueqiuSymbol: string;
  secid: string | null;
  marketKind: MarketKind;
  name: string;
  price: number | null;
  pct: number | null;
  heatValue: number | null;
  increment: number | null;
  tag: string;
  url: string;
}

export interface XueqiuPostItem {
  id: string;
  userId: string;
  author: string;
  sourceName: string;
  title: string;
  content: string;
  excerpt: string;
  wordCount: number;
  publishedAt: string;
  date: string;
  likeCount: number;
  replyCount: number;
  retweetCount: number;
  viewCount: number;
  url: string;
}

export interface XueqiuFlashItem {
  id: string;
  title: string;
  content: string;
  publishedAt: string;
  date: string;
  mark: number;
  url: string;
}

export interface XueqiuCubeData {
  ok: boolean;
  fromClip?: boolean;
  symbol: string;
  name: string;
  netValue: number | null;
  dailyGain: number | null;
  monthlyGain: number | null;
  totalGain: number | null;
  annualizedGainRate?: number | null;
  followerCount: number | null;
  market?: string;
  updatedAt: string;
  url: string;
  holdings: {
    stockSymbol: string;
    secid: string | null;
    stockName: string;
    weight: number | null;
    prevWeight?: number | null;
    price: number | null;
    segmentName?: string;
  }[];
  rebalancings: {
    id: string;
    status: string;
    createdAt: string;
    updatedAt?: string;
    comment: string;
    changes: {
      stockSymbol: string;
      stockName: string;
      prevWeight: number | null;
      targetWeight: number | null;
      deltaWeight?: number | null;
      price: number | null;
    }[];
  }[];
}

export interface XueqiuWatchlistItem {
  secid: string;
  code: string;
  secuCode: string;
  name: string;
  marketKind: MarketKind;
  currency: CurrencyCode;
  exchange: string;
  group: string;
  xueqiuSymbol: string;
  note: string;
}

export interface XueqiuWatchlistResponse {
  ok: boolean;
  fromClip?: boolean;
  fetchedAt: string;
  groups: string[];
  items: XueqiuWatchlistItem[];
}

export interface XueqiuStockQuoteFull {
  xueqiuSymbol: string;
  secid: string | null;
  name: string;
  exchange: string;
  currency: string;
  price: number | null;
  preClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  pct: number | null;
  chg: number | null;
  volume: number | null;
  amount: number | null;
  turnoverPct: number | null;
  amplitudePct: number | null;
  volumeRatio: number | null;
  peTtm: number | null;
  peLyr: number | null;
  pb: number | null;
  ps: number | null;
  dividendYield: number | null;
  marketCap: number | null;
  floatMarketCap: number | null;
  high52w: number | null;
  low52w: number | null;
  eps: number | null;
  navps: number | null;
  followers: number | null;
  extendedPrice: number | null;
  extendedPct: number | null;
  extendedChg: number | null;
  extendedTime: string;
  extendedSession: string;
  extendedLabel: string;
  marketStatus: string;
  delayTag: number | null;
  delayDesc: string;
  updatedAt: string;
}

export interface XueqiuFinancialRow {
  reportName: string;
  revenue: number | null;
  revenueYoyPct: number | null;
  netProfit: number | null;
  netProfitYoyPct: number | null;
  roePct: number | null;
  grossMarginPct: number | null;
  netMarginPct: number | null;
  debtRatioPct: number | null;
  eps: number | null;
}

export interface XueqiuStockProfileResponse {
  ok: boolean;
  configured: boolean;
  xueqiuSymbol: string;
  xueqiuUrl: string;
  fetchedAt?: string;
  notice?: string;
  quote: XueqiuStockQuoteFull | null;
  financials: XueqiuFinancialRow[];
  discussions: XueqiuPostItem[];
  announcements: { id: string; title: string; date: string; url: string }[];
}

export interface VaultScanFileItem {
  relPath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  modifiedAt: string;
  suggestedTrack: IntelRoute;
}

export interface VaultScanResponse {
  ok: boolean;
  rootDir: string;
  totalFiles: number;
  truncated: boolean;
  skippedDirs: number;
  byExt: Record<string, number>;
  totalSizeKb: number;
  files: VaultScanFileItem[];
}

export interface SlimeBotPageContext {
  activeTab?: string;
  activeStockSecid?: string;
  activeStockName?: string;
  activeCardId?: string;
  activeLibrary?: string;
  asOfDate?: string | null;
  isReplaying?: boolean;
}

export interface SlimeBotAlertFeedItem {
  id: string;
  createdAt: string;
  content: string;
  mood: string;
  source: string;
  read: boolean;
  title?: string;
  url?: string;
  sourceName?: string;
  publishedAt?: string;
  matchedKeywords?: string[];
}

export interface SlimeBotConfig {
  permissionLevel: 0 | 1 | 2 | 3;
  personaId: string;
  avatarId: string;
  customAvatarDataUrl: string;
  botName: string;
  customPrompt: string;
  language?: 'auto' | 'zh' | 'en';
  slimeColor: 'sky' | 'ice' | 'cobalt' | 'mint';
  autoMoodSync: boolean;
  proactiveTips: boolean;
  requireApprovalForLibraryMutations?: boolean;
}

export interface SlimeMascotItem {
  id: string;
  name: string;
  tag: string;
  imageUrl: string;
  defaultBotName: string;
  recommendedPersona: string;
  desc: string;
}

export interface SlimeBotActionCard {
  id: string;
  kind: 'library_mutation' | 'watchlist_add' | 'watchlist_remove' | 'rollback_backup';
  action?: string;
  label: string;
  payload: Record<string, any>;
  status: 'pending' | 'applied';
  mode?: 'APPROVAL_LOCK_REQUIRED' | 'L2_PENDING_USER_APPROVAL';
  summary?: string;
  backupId?: string | null;
  resultSummary?: string;
}

export interface SlimeBotMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  mood?: string;
  uiAction?: 'none' | 'show_ticker' | 'show_slime';
  createdAt: string;
  toolsUsed?: string[];
  preloadedSources?: string[];
  codexRuntime?: { version: string; model: string; reasoningEffort?: string | null };
  answerReview?: {
    draftModel?: { model?: string; codexRuntime?: SlimeBotMessage['codexRuntime']; callId?: string };
    status: 'checked' | 'unavailable';
    version: number;
    elapsedMs: number;
    additions: { count: number; queryHash: string; payloadHash: string; origin?: 'independent' | 'reviewer'; delivered?: number }[];
    opposition?: {
      status: 'ready' | 'invalid' | 'provider' | 'deadline';
      count: number;
      filtered?: number;
      elapsedMs: number;
      codexRuntime?: SlimeBotMessage['codexRuntime'];
      coverage: { probe: number; test: number; yes: string; no: string; anchor: string }[];
    };
    tests?: { claim: number; against: number; mode: string; pivot: string }[];
    sourceOverlap?: {kind: string; ids: string[]}[];
    extracts?: { digest: string; count: number };
    crosscheck?: {
      status: 'matched' | 'empty';
      inspected: number;
      requests: number;
      delivered: number;
      unresolved: number;
      elapsedMs: number;
    };
    rounds: { outcome: string; evidenceCount: number; inputHash: string; model?: string;
      codexRuntime?: SlimeBotMessage['codexRuntime']; callId?: string }[];
    checks: {
      kind: '结论' | '依据' | '反证' | '推断' | '计算' | '待核';
      textHash: string;
      refs: {
        from: 'question' | 'preload' | 'tool' | 'review' | 'extract';
        source?: { owner: string; cardLine?: number; sourceSha: string; assetSha: string; role: 'challenge' | 'context'; cardAnchor: string };
        family?: number;
        historyOnly?: boolean;
        context?: Record<string, string | number>;
        index?: number;
        quote: string;
        label: string;
        start: number;
        textHash: string;
        revision?: string;
        id?: string;
      }[];
    }[];
  };
  cardAnswer?: {
    status: string;
    mode?: string;
    graph?: {
      relation: string;
      source: string;
      day: string;
      nodes: { id: string; revision: string; updatedAt?: string | null; status: string }[];
    };
  };
  learnedMemories?: Pick<AgentMemoryEntry, 'id' | 'revision' | 'category' | 'content' | 'taskScope' | 'status'>[];
  learningLessonId?: string;
  learningExcluded?: boolean;
  basisUnavailable?: boolean;
  providerUsed?: string;
  modelUsed?: string;
  proposedActions?: SlimeBotActionCard[];
  appliedActions?: SlimeBotActionCard[];
  isReplaying?: boolean;
  replayActive?: boolean;
  asOfDate?: string | null;
  replayMeta?: {
    isReplaying?: boolean;
    asOfDate?: string | null;
  } | null;
}

export interface NativePetCapability {
  probed: boolean;
  canLaunchNative: boolean;
  isolatedDesktop: boolean;
  hasDesktopPet: boolean;
  reason?: string;
}

export interface SlimeBotCapabilityItem {
  id: string;
  title: string;
  minLevel: number;
  tools: string[];
  desc: string;
  examplePrompt: string;
}

export interface SlimeBotStateResponse {
  ok: boolean;
  localContrastAvailable?: boolean;
  localCardLookupConfigured?: boolean;
  config: SlimeBotConfig;
  messages: SlimeBotMessage[];
  alertFeed?: SlimeBotAlertFeedItem[];
  unreadAlertCount?: number;
  lastBackupId: string | null;
  permissionLevels: { level: number; code: string; label: string; desc: string }[];
  personaPresets: { id: string; name: string; badge: string; tagline: string; prompt: string; greeting: string }[];
  mascotCatalog?: SlimeMascotItem[];
  capabilities?: SlimeBotCapabilityItem[];
  hasDesktopPet: boolean;
  owner?: 'web' | 'native' | 'pip';
  ownerEpoch?: number;
  effectiveRevision?: number;
  desktopPetActive?: boolean;
  desktopPetRecalling?: boolean;
  desktopPetPid?: number | null;
  desktopPetIsolated?: boolean;
  pipActive?: boolean;
  pipTabId?: string | null;
  pipWindowId?: string | null;
  nativePetCapability?: NativePetCapability;
  memoryBadge?: AgentMemoryBadgeSummary;
}

export interface BrandProfile {
  title: string;
  subtitle: string;
  iconMode: 'preset' | 'monogram' | 'custom_image' | 'ai_svg';
  presetId: string;
  monogramText: string;
  monogramTone: 'navy' | 'crimson' | 'emerald' | 'amber' | 'sky';
  customImageDataUrl: string;
  customImageStyle: 'workbench_harmonize' | 'ink_seal' | 'clean_cutout' | 'original';
  aiSvgMarkup: string;
  updatedAt: string | null;
}

export interface BrandStateResponse {
  ok: boolean;
  profile: BrandProfile;
  presets: { id: string; name: string; tag: string; desc: string }[];
  monogramTones: { id: string; name: string; bg: string; fg: string; border: string }[];
}

export interface SlimeMiniTickerData {
  ok: boolean;
  updatedAt: string;
  mood: string;
  botName?: string;
  avatarId?: string;
  unreadAlerts?: number;
  latestAlert?: BotNotificationItem | null;
  owner?: 'web' | 'native' | 'pip';
  ownerEpoch?: number;
  effectiveRevision?: number;
  desktopPetActive?: boolean;
  desktopPetRecalling?: boolean;
  desktopPetPid?: number | null;
  desktopPetIsolated?: boolean;
  pipActive?: boolean;
  pipTabId?: string | null;
  pipWindowId?: string | null;
  nativePetCapability?: NativePetCapability;
  sentiment: {
    date: string;
    node: string;
    score: number;
    channel?: SentimentNodeEntry['channel'];
    channelLabel: string;
    colorTone?: string;
    maxPositionPct: number;
    holdAction?: SentimentHoldAction;
    holdLabel?: string;
    entryAction?: SentimentEntryAction;
    entryLabel?: string;
    coolingTriggers?: string[];
    coolingTriggered?: boolean;
  } | null;
  summary: { total: number; upCount: number; downCount: number };
  benchmarks: { name: string; code: string; price: number | null; pct: number | null; marketKind: string }[];
  stocks: {
    secid: string;
    code: string;
    name: string;
    marketKind: string;
    currency: string;
    price: number | null;
    pct: number | null;
    group: string;
  }[];
}

// ============================================================================
// v2.0 全球多市场（台/韩/法/英/期货/加密）+ 短线作战模式 + Bot 盯盘预警/定时任务
// ============================================================================

export interface GlobalMarketOverviewItem {
  secid: string;
  code: string;
  secuCode: string;
  name: string;
  nameEn?: string;
  marketKind: MarketKind;
  currency: CurrencyCode;
  exchange: string;
  category?: string;
  categoryZh?: string;
  categoryEn?: string;
  group?: string;
  price: number | null;
  pct: number | null;
  chg: number | null;
  high: number | null;
  low: number | null;
  open: number | null;
  preClose: number | null;
  volume: number | null;
  amountUsdM?: number | null;
  amplitudePct: number | null;
  extendedQuote?: ExtendedQuoteInfo | null;
  xueqiuFollowers?: number | null;
}

export interface GlobalMarketsOverviewResponse {
  ok: boolean;
  fetchedAt: string;
  futures: GlobalMarketOverviewItem[];
  globalStocks: GlobalMarketOverviewItem[];
  cryptos: GlobalMarketOverviewItem[];
  exchanges: { code: string; nameZh: string; nameEn: string; currency: string }[];
}

export interface BotWatchAlertItem {
  id: string;
  secid: string;
  code: string;
  secuCode: string;
  name: string;
  marketKind: MarketKind;
  currency: CurrencyCode;
  condition: 'price_above' | 'price_below' | 'pct_above' | 'pct_below' | 'vol_ratio_above' | 'ma_above' | 'ma_below';
  threshold: number;
  note: string;
  cooldownMinutes: number;
  notifyWebhook: boolean;
  enabled: boolean;
  createdAt: string;
  lastTriggeredAt: string | null;
  lastValue: number | null;
  triggerCount: number;
  logic?: 'AND' | 'OR';
  conditions?: Array<{ condition: string; threshold: number }>;
  scheduleMode?: 'market_hours' | 'all_day';
  maxTriggersPerDay?: number | null;
  expiresAt?: string | null;
  quietHours?: { start: string; end: string } | null;
  channels?: Array<'signal_stream' | 'feishu' | 'bark' | 'webhook'>;
  dailyTriggerDate?: string | null;
  dailyTriggerCount?: number;
}

export interface BotScheduleTaskItem {
  id: string;
  name: string;
  timeHHMM: string;
  weekdaysOnly: boolean;
  taskType: string;
  prompt: string;
  useAi: boolean;
  notifyWebhook: boolean;
  enabled: boolean;
  createdAt: string;
  lastRunAt: string | null;
  lastRunDate: string | null;
  lastSummary: string;
}

export interface BotNotificationItem {
  id: string;
  kind: 'watch_alert' | 'technical_rule' | 'anomaly_redline' | 'schedule_report' | 'news_stream';
  severity: 'high' | 'medium' | 'info';
  title: string;
  body: string;
  secid?: string;
  stockName?: string;
  url?: string;
  sourceName?: string;
  publishedAt?: string;
  matchedKeywords?: string[];
  read: boolean;
  createdAt: string;
}

export interface BotNewsSourceMeta {
  id: string;
  labelZh: string;
  labelEn: string;
  descZh: string;
  requiresCommunityScrapers?: boolean;
  available?: boolean;
}

export interface BotNewsStreamItem {
  id: string;
  sourceId: string;
  sourceName: string;
  title: string;
  summary: string;
  url?: string;
  publishedAt?: string;
  timestamp?: number;
  important?: boolean;
  matchedKeywords?: string[];
  pushed?: boolean;
}

export interface BotNewsStreamConfig {
  enabled: boolean;
  sources: string[];
  keywords: string[];
  matchWatchlist: boolean;
  importantOnly: boolean;
  pollIntervalSec: number;
  maxPushPerCycle: number;
  channels: Array<'signal_stream' | 'feishu' | 'bark' | 'webhook'>;
  quietHours: { start: string; end: string } | null;
  lastPolledAt: string | null;
  lastPushedAt: string | null;
  lastError: string | null;
  seenIds?: string[];
  recentItems: BotNewsStreamItem[];
}

export interface BotWatchFullState {
  ok?: boolean;
  alertsStore: {
    enabled: boolean;
    forwardTechnicalRules: boolean;
    forwardAnomalyRedline: boolean;
    pollIntervalSec: number;
    alerts: BotWatchAlertItem[];
    newsStream?: BotNewsStreamConfig;
    updatedAt: string | null;
  };
  schedulesStore: {
    tasks: BotScheduleTaskItem[];
    updatedAt: string | null;
  };
  notifications: {
    unreadCount: number;
    latestUnread: BotNotificationItem | null;
    recent: BotNotificationItem[];
  };
  conditionCatalog: { id: string; labelZh: string; labelEn: string; unit: string }[];
  scheduleTemplates: {
    id: string;
    name: string;
    nameEn: string;
    timeHHMM: string;
    weekdaysOnly: boolean;
    taskType: string;
    prompt: string;
  }[];
  newsSourceCatalog?: BotNewsSourceMeta[];
}

// ============================================================================
// 模块一：可插拔数据源架构与五档/L2 盘口类型
// ============================================================================

export type DataSourceChannelId = 'cn_quotes' | 'cn_short_term' | 'news_feeds' | 'global_markets';

export interface DataSourcePresetItem {
  id: string;
  label: string;
  mode: 'default' | 'custom';
  desc: string;
  baseUrl?: string;
  quotePath?: string;
  orderbookPath?: string;
  tickPath?: string;
  intradayPath?: string;
  klinePath?: string;
  spritePath?: string;
  auctionPath?: string;
  sealFlowPath?: string;
  lhbPath?: string;
  chipPath?: string;
  pollUrl?: string;
  communityUrl?: string;
  cryptoExchange?: string;
  authHeaderName?: string;
  authHeaderPrefix?: string;
}

export interface DataSourceConfigResponse {
  ok?: boolean;
  version: number;
  updatedAt: string | null;
  webhookUrl: string;
  ingestedCount?: number;
  presets: Record<DataSourceChannelId, DataSourcePresetItem[]>;
  capabilities: {
    customChannelCount: number;
    cnQuotesSource: string;
    orderbook5Level: { available: boolean; tier: string; label: string };
    l2Orderbook10: { available: boolean; tier: string; channel: DataSourceChannelId; label: string };
    l2TickByTick: { available: boolean; tier: string; channel: DataSourceChannelId; label: string };
    sealFlowIntraday: { available: boolean; tier: string; channel: DataSourceChannelId; label: string };
    communityDeepPost: {
      available: boolean;
      hasCommunityPull: boolean;
      hasWebhook: boolean;
      tier: string;
      channel: DataSourceChannelId;
      label: string;
    };
    globalPremium: { available: boolean; tier: string; channel: DataSourceChannelId; label: string };
  };
  lastChecks: Record<
    string,
    { checkedAt: string; ok: boolean; latencyMs: number | null; mode: string; message: string }
  >;
  channels: Record<DataSourceChannelId, Record<string, any>>;
  contracts?: { channel: DataSourceChannelId; title: string; curl: string; responseSample: string }[];
}

export interface OrderBookLevel {
  level: number;
  price: number | null;
  volume: number | null;
}

export interface OrderBookTick {
  time: string;
  price: number | null;
  volume: number | null;
  orders: number | null;
  side: 'buy' | 'sell' | 'neutral';
  amountWan: number | null;
  isBigOrder?: boolean;
}

export interface StockOrderBookResponse {
  ok: boolean;
  secid: string;
  fetchedAt: string;
  orderbook: {
    secid: string;
    code: string;
    name: string;
    last: number | null;
    preClose: number | null;
    open: number | null;
    high: number | null;
    low: number | null;
    chg: number | null;
    pct: number | null;
    avgPrice: number | null;
    volumeLots: number | null;
    amountYi: number | null;
    outVol: number | null;
    inVol: number | null;
    turnoverPct: number | null;
    peTtm: number | null;
    amplitudePct: number | null;
    circCapYi: number | null;
    totalCapYi: number | null;
    limitUp: number | null;
    limitDown: number | null;
    volumeRatio: number | null;
    weibi: number | null;
    weicha: number | null;
    orderbookDepth: number;
    bids: OrderBookLevel[];
    asks: OrderBookLevel[];
    bids6to10: OrderBookLevel[] | null;
    asks6to10: OrderBookLevel[] | null;
    sourceTier: string;
    sourceLabel: string;
  } | null;
  ticks: OrderBookTick[];
  tickSourceTier: string;
  tickSourceLabel: string;
  sealFlow: {
    available: boolean;
    series: { t: string; sealYi: number | null }[] | null;
    slot: { available: boolean; channel: DataSourceChannelId; label: string };
  };
  chips?: {
    available: boolean;
    sourceTier?: string;
    data: {
      profitRatioPct: number | null;
      avgCost: number | null;
      concentration90Pct: number | null;
      bins: any[] | null;
    } | null;
    slot: { available: boolean; channel: DataSourceChannelId; label: string };
  };
  wsUrl?: string | null;
  fallbackError?: string | null;
  slots: {
    l2Orderbook10: { available: boolean; channel: DataSourceChannelId; label: string };
    l2BigOrderTicks: { available: boolean; channel: DataSourceChannelId; label: string };
    sealFlowIntraday: { available: boolean; channel: DataSourceChannelId; label: string };
    chipsDistribution?: { available: boolean; channel: DataSourceChannelId; label: string };
  };
}

// ============================================================================
// Stage 4：Python + DuckDB 多市场策略回测实验室类型定义
// ============================================================================

export type QuantMarket = 'CN' | 'US' | 'HK' | 'CRYPTO' | 'FUT';

export type QuantAccelMode = 'auto' | 'cpu' | 'gpu' | 'off';

export interface QuantConfig {
  pythonPath: string;
  dataDir: string;
  defaultMarket: string;
  defaultInitialCash: number;
  accelMode?: QuantAccelMode;
  accelWorkers?: number;
  accelNumba?: boolean;
  accelWorkerCache?: boolean;
  accelGpuThreshold?: number;
  /** The user's own contact, sent to SEC EDGAR as its fair-access policy asks. Empty until they set it. */
  secContactName?: string;
  secContactEmail?: string;
  updatedAt: string | null;
}

export interface QuantHardwareCapabilities {
  cpuCount: number;
  cpuPhysicalCores?: number;
  cpuArch?: string;
  ramTotalGb?: number | null;
  recommendedWorkers?: number;
  numba?: { installed: boolean; version: string | null };
  gpu?: {
    available: boolean;
    backend: string;
    deviceName: string | null;
    vramGb: number | null;
    cudaVersion: string | null;
    torchVersion: string | null;
    computeCapability: string | null;
    smArch: string | null;
    error: string | null;
  };
  activeConfig?: {
    accelMode: QuantAccelMode;
    accelWorkers: number;
    resolvedWorkers: number;
    accelNumba: boolean;
    accelWorkerCache: boolean;
    accelGpuThreshold: number;
  };
  effectiveCpuNumba?: boolean;
  effectiveGpuReady?: boolean;
  autoRoutingSummary?: string;
}

export interface QuantWorkerStatus {
  running: boolean;
  busy: boolean;
  pid: number | null;
  cache?: { entries: number; maxEntries: number; hits: number; misses: number };
  hardware?: QuantHardwareCapabilities | null;
}

export interface QuantComputeTelemetry {
  mode: string;
  usedGpu: boolean;
  usedNumba: boolean;
  usedMultiprocess: boolean;
  workersUsed: number;
  gpuDevice?: string | null;
  gpuAvailable?: boolean;
  panelCacheHit?: boolean;
  totalMs?: number | null;
  stages?: { stage: string; backend: string; elapsedMs: number; shape?: number[]; workers?: number; reason?: string }[];
}

export interface QuantBenchmarkRow {
  id: string;
  label: string;
  recommended: string;
  baselineMs: number;
  cpuAccelMs: number | null;
  gpuAccelMs: number | null;
  speedup: number;
  maxAbsDiffCpu?: number | null;
  maxAbsDiffGpu?: number | null;
}

export interface QuantBenchmarkResult {
  ok: boolean;
  matrixShape: [number, number];
  indicatorBars: number;
  hardware: QuantHardwareCapabilities;
  benchmarks: QuantBenchmarkRow[];
  viaWarmWorker?: boolean;
  workerStatus?: QuantWorkerStatus;
}

export interface QuantEnvStatus {
  ok: boolean;
  available: boolean;
  pythonFound: boolean;
  pythonVersion?: string;
  pythonExecutable?: string;
  pythonSource?: string;
  isVenv?: boolean;
  canAutoSetup?: boolean;
  systemPython?: { executable: string; version: string } | null;
  venvPath?: string;
  venvExists?: boolean;
  engineVersion?: string;
  dataDir: string;
  dbPath?: string;
  dbExists?: boolean;
  diskFreeGb?: number;
  reason?: string;
  dependencies: Record<string, { installed: boolean; version: string | null }>;
  hardware?: QuantHardwareCapabilities | null;
  workerStatus?: QuantWorkerStatus;
  config: QuantConfig;
  engineRoot?: string;
}

export interface QuantSeriesItem {
  symbol: string;
  freq: string;
  market: string;
  minDate: string;
  maxDate: string;
  rowCount: number;
  source: string;
  updatedAt: string;
  name: string;
  currency: string;
  lotSize: number;
  boardType: string;
}

export interface QuantUniverseDayCoverage {
  universeId: string;
  market: string;
  date: string;
  expected: number;
  present: number;
  suspended: number;
  session: 'open' | 'closed' | 'unknown';
  basis: 'current' | 'interval' | 'snapshot' | 'lifecycle';
  snapshotDate: string | null;
}

export interface QuantDataSummary {
  ok: boolean;
  available?: boolean;
  error?: string;
  dataDir?: string;
  dbPath: string;
  dbSizeMb: number;
  totalSeries: number;
  marketsCount: Record<string, number>;
  benchmarksReady: Record<string, boolean>;
  fundamentalsSummary?: {
    quarterlySymbolsCount: number;
    annualSymbolsCount: number;
    latestReportDate: string | null;
  };
  calendars: Record<string, { openDays: number; minDate: string; maxDate: string }>;
  items: QuantSeriesItem[];
  universes?: QuantUniverseSummary[];
  writeLocked?: boolean;
  status?: string;
  staleWhileSyncing?: boolean;
}

export interface VisualRuleCondition {
  indicator: 'CLOSE' | 'MA' | 'EMA' | 'RSI' | 'MACD_HIST' | 'BIAS' | 'BOLL_UPPER' | 'BOLL_LOWER' | 'VOL_RATIO';
  period?: number;
  op: '>' | '>=' | '<' | '<=' | 'cross_above' | 'cross_below';
  rhsType: 'value' | 'indicator';
  value?: number;
  rhsIndicator?: 'MA' | 'EMA' | 'BOLL_UPPER' | 'BOLL_LOWER';
  rhsPeriod?: number;
}

export interface VisualRuleConfig {
  name: string;
  positionWeight: number;
  entryLogic: 'AND' | 'OR';
  exitLogic: 'AND' | 'OR';
  entryConditions: VisualRuleCondition[];
  exitConditions: VisualRuleCondition[];
}

export interface QuantStrategyItem {
  id: string;
  key?: string;
  name: string;
  description: string;
  mode: 'python' | 'visual';
  market: string;
  builtin: boolean;
  code: string;
  ruleConfig: VisualRuleConfig | null;
  cardRefs: string[];
  defaultParams: Record<string, any>;
  defaultRisk?: { maxPositionPct?: number };
  updatedAt: string | null;
}

export interface BacktestMetrics {
  totalReturnPct: number;
  annualizedReturnPct: number;
  benchmarkReturnPct: number | null;
  benchmarkCoverage?: {
    observed: number;
    total: number;
    first: string | null;
    last: string | null;
    comparableExcessPct?: number | null;
  };
  tradePnlBasis?: 'round_trip_net';
  excessReturnPct: number | null;
  sharpeRatio: number;
  sortinoRatio: number;
  riskFreeRate?: number;
  maxDrawdownPct: number;
  maxDrawdownStart: string;
  maxDrawdownEnd: string;
  calmarRatio: number;
  winRatePct: number;
  avgWin?: number;
  avgLoss?: number;
  avgWinPct?: number;
  avgLossPct?: number;
  profitLossRatio: number;
  tradeCount: number;
  closedTradeCount: number;
  turnoverRatio: number;
  totalFees: number;
  rejectCount: number;
  finalEquity: number;
}

export interface BacktestEquityPoint {
  date: string;
  equity: number;
  nav: number;
  benchmarkNav: number | null;
  drawdownPct: number;
  positionPct: number;
  cash: number;
}

export interface BacktestMonthlyReturn {
  year: number;
  months?: Record<string, number>;
  yearTotalPct?: number | null;
  month?: number;
  returnPct?: number;
}

export interface BacktestTradeItem {
  symbol: string;
  date: string;
  side: 'BUY' | 'SELL';
  price: number;
  shares: number;
  amount: number;
  fee: number;
  executionCost?: number;
  pnl: number | null;
  pnlPct: number | null;
  reason: string;
}

export interface BacktestRejectItem {
  symbol: string;
  date: string;
  side: string;
  requestedShares: number;
  reason: string;
}

export interface QuantSnapshotDisclosure {
  universeSnapshotMode?: 'point_in_time_snapshot_static' | 'historical_intervals' | 'dated_snapshots';
  survivorshipNote?: string;
}

export interface QuantUniverseSummary {
  universeId: string;
  market: string;
  memberCount: number;
  syncedCount: number;
  updatedAt?: string | null;
}

export interface QuantUniverseSyncRequest {
  universeId: string;
  start?: string;
  end?: string;
  batchSize?: number;
  resume?: boolean;
  force?: boolean;
  liveRefresh?: boolean;
  maxSymbols?: number;
}

export interface QuantUniverseSyncResult {
  summary: {
    universeId: string;
    market: string;
    status: 'done' | 'partial';
    totalSymbols: number;
    syncedCount: number;
    skippedCount: number;
    failedCount: number;
    failedSamples: { symbol: string; error: string }[];
  };
}

export interface QuantHardFilter {
  field: string;
  op: '>=' | '<=' | '>' | '<' | '==' | '!=';
  value: number;
}

export interface QuantScreenerRequest {
  market?: 'CN' | 'US';
  mode?: 'duckdb' | 'auto' | 'live';
  universeId?: string;
  asOfDate?: string;
  minPe?: number;
  maxPe?: number;
  maxPb?: number;
  minRoe?: number;
  minRevYoy?: number;
  minPrice?: number;
  maxPrice?: number;
  minAmountWan?: number;
  minAmountYi?: number;
  minListDays?: number;
  excludeSt?: boolean;
  requireMaBull?: boolean;
  factorWeights?: Record<string, number>;
  filters?: QuantHardFilter[];
  neutralizeIndustry?: boolean;
  neutralizeSize?: boolean;
  minFactorCoverage?: number;
  minRequired?: number;
  minPct?: number;
  maxPct?: number;
  minTurnover?: number;
  minVolRatio?: number;
  minCapYi?: number;
  maxCapYi?: number;
  minCapUsdB?: number;
  maxCapUsdB?: number;
  industry?: string;
  strategyId?: string;
  signalFilter?: 'any' | 'buy_recent' | 'in_position';
  sortBy?: string;
  maxPages?: number;
  limit?: number;
}

export interface QuantScreenerCoverage {
  universeId: string;
  market: string;
  memberCount: number;
  rankedCount: number;
  fundamentalsAttached: boolean;
  validPriceCount?: number;
  requiredFactorCoverage?: { count: number; ratio: number };
  dataCoverageStatus?: 'ready' | 'insufficient_bars' | 'insufficient_factor_data';
  missingRequiredFields?: string[];
}

export interface QuantScreenerItem {
  symbol: string;
  secid: string;
  code: string;
  name: string;
  market: string;
  price: number;
  close?: number;
  industry?: string | null;
  sector?: string | null;
  pct?: number | null;
  amount?: number | null;
  amountYi?: number | null;
  turnoverPct?: number | null;
  volumeRatio?: number | null;
  mainNetYi?: number | null;
  totalCapYi?: number | null;
  totalCapUsdB?: number | null;
  peTtm?: number | null;
  pb?: number | null;
  pbMrq?: number | null;
  roePct?: number | null;
  revYoyPct?: number | null;
  rank?: number;
  compositeScore?: number | null;
  factorScores?: Record<string, number | null>;
  reason?: string;
  latestSignal?: { date: string; side: 'BUY' | 'SELL'; price: number; reason: string; barsAgo: number } | null;
  inPosition?: boolean;
}

export interface QuantScreenerResponse {
  ok: boolean;
  error?: string;
  errorCode?: string;
  market?: string;
  dataSourceMode?: 'duckdb_pit' | 'live_paginated' | 'duckdb_required';
  items: QuantScreenerItem[];
  totalPoolScanned?: number;
  eligibleCount?: number;
  matchedCount?: number;
  scannedAt?: string;
  asOfDate?: string | null;
  requestedAsOfDate?: string | null;
  pitNote?: string;
  snapshotWarning?: string;
  meta?: QuantSnapshotDisclosure;
  fallbackReason?: string;
  unsupportedConstraints?: string[];
  appliedFilters?: Partial<QuantScreenerRequest>;
  universeStats?: QuantScreenerCoverage;
  coverageDiagnostics?: QuantScreenerCoverage;
  pagesFetched?: number;
  failedPages?: { page: number; status: number | null; error: string }[];
  providerTotal?: number | null;
  truncated?: boolean;
  strategyScannedCount?: number;
  strategyCandidateCount?: number;
  strategyTruncated?: boolean;
  strategyApplied?: { id: string; name: string } | null;
}

export interface QuantFactorDef {
  id: string;
  name: string;
  category: string;
  direction: number;
  description: string;
}

export interface QuantPrivateFundTemplate {
  id: string;
  name: string;
  description: string;
  defaults: Record<string, Record<string, unknown>>;
  variants?: Record<string, Record<string, unknown>>;
}

export type QuantWalkForwardObjective = 'sharpe' | 'icir' | 'rankIcir';

export interface QuantPanelRequest extends QuantScreenerRequest {
  [key: string]: unknown;
  startDate?: string;
  endDate?: string;
  forwardDays?: number;
  nQuantiles?: number;
  walkForward?: {
    enabled?: boolean;
    trainDays: number;
    testDays: number;
    stepDays: number;
    objective: QuantWalkForwardObjective;
    minTrades?: number;
    maxTrainDrawdownPct?: number;
    paramConstraints?: Record<string, any>[];
    foldTimeoutSec?: number;
    enableCheckpoint?: boolean;
  };
}

export interface QuantProMetrics {
  informationRatio: number | null;
  trackingErrorPct: number | null;
  alphaAnnualPct: number | null;
  beta: number | null;
  annualVolatilityPct: number;
  maxDrawdownRecoveryDays: number | null;
  avgHoldingsCount: number;
  annualTurnoverRatio: number;
  totalImpactCost: number;
  totalShortBorrowFee: number;
  retriedFillsCount: number;
  expiredRetryCount: number;
}

export interface QuantFactorIcPoint {
  date: string;
  forwardDate: string;
  count: number;
  ic: number | null;
  rankIc: number | null;
}

export interface QuantileNavPoint {
  date: string;
  longShort?: number | null;
  [qKey: `Q${number}`]: number | null | undefined;
}

export interface QuantFactorIcResponse {
  ok?: boolean;
  universeId?: string;
  market?: string;
  forwardDays: number;
  nQuantiles: number;
  icMean: number | null;
  icStd: number | null;
  icir: number | null;
  rankIcMean: number | null;
  rankIcStd: number | null;
  rankIcir: number | null;
  icPositiveRatePct: number | null;
  icSeries: QuantFactorIcPoint[];
  quantileNav: QuantileNavPoint[];
  monotonicityScore: number | null;
  byFactor?: Record<string, Omit<QuantFactorIcResponse, 'byFactor' | 'pitNote'>>;
  pitNote?: string;
}

export interface QuantHoldingsSnapshot {
  date: string;
  count: number;
  grossExposure: number;
  netExposure: number;
  sectorWeights: Record<string, number>;
  topHoldings: { symbol: string; weight: number; sector: string }[];
}

export interface QuantAttributionEntry {
  symbol?: string;
  sector: string;
  realizedPnl: number;
  unrealizedPnl: number;
  totalPnl: number;
}

export interface QuantAttribution {
  bySymbol: QuantAttributionEntry[];
  bySector: QuantAttributionEntry[];
}

export interface QuantWalkForwardFold {
  fold: number;
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
  selectedConfig: { buyTopN?: number; holdTopM?: number; [key: string]: unknown };
  trainSharpe: number;
  testMetrics: {
    totalReturnPct: number;
    sharpeRatio: number;
    maxDrawdownPct: number;
  };
}

export interface QuantWalkForwardResult {
  ok?: boolean;
  wfId?: string;
  meta?: QuantSnapshotDisclosure & { market?: string; symbols?: string[] };
  objective: string;
  folds: QuantWalkForwardFold[];
  oosEquityCurve: { date: string; nav: number; benchmarkNav?: number | null; drawdownPct?: number }[];
  oosMetrics: {
    totalReturnPct: number;
    annualizedReturnPct: number;
    sharpeRatio: number;
    maxDrawdownPct: number;
    calmarRatio?: number;
  };
  oosProMetrics?: Partial<QuantProMetrics>;
  inSampleAvgSharpe: number;
  overfitRatio: number | null;
  stitchMethod?: string;
  pitNote?: string;
}

export type BacktestAssetClass = 'stock' | 'etf' | 'other';

export interface BacktestGapWarning {
  symbol: string;
  missingDays: number;
  coveragePct: number;
  note?: string;
  assetClass?: BacktestAssetClass;
  expectedDays?: number;
  presentDays?: number;
}

export interface BacktestListingCoverage {
  version?: number;
  calendarDays: number;
  groups: Record<BacktestAssetClass, {
    poolSymbols: number; outsideDays: number; expectedDays: number; missingDays: number; missingSymbols: number;
  }>;
  unverified: { symbol: string; assetClass: BacktestAssetClass; uncertainDays: number; reason: string }[];
}

export interface BacktestRunMeta extends QuantSnapshotDisclosure {
  strategyId: string;
  strategyName: string;
  strategyMode: 'python' | 'visual' | 'quant_multi_factor';
  universeMode?: string;
  universeId?: string;
  pitNote?: string;
  market: string;
  currency: string;
  symbols: string[];
  symbolNames: Record<string, string>;
  startDate: string;
  endDate: string;
  freq: string;
  adjust: string;
  matchMode: 'next_open' | 'close';
  initialCash: number;
  benchmark: string;
  benchmarkFallbackReason?: string | null;
  riskFreeRate?: number;
  warmupPeriod?: number;
  warmupBarsPreloaded?: number;
  effectiveWarmupBarsSkipped?: number;
  sources: string[];
  gapWarnings: BacktestGapWarning[];
  listingCoverage?: BacktestListingCoverage;
  marketDataCoverage?: { poolSymbols: number; symbolsWithPrices: number };
  cardRefs: string[];
  profile: Record<string, any>;
  params: Record<string, any>;
  risk: Record<string, any>;
  computeTelemetry?: QuantComputeTelemetry | null;
}

export interface BacktestRunSummary {
  runId: string;
  createdAt: string | null;
  meta: BacktestRunMeta;
  metrics: BacktestMetrics;
  tradeCount: number;
  rejectCount: number;
}

export interface BacktestResultFull {
  ok: boolean;
  runId: string;
  createdAt: string;
  meta: BacktestRunMeta;
  metrics: BacktestMetrics;
  equityCurve: BacktestEquityPoint[];
  monthlyReturns: BacktestMonthlyReturn[];
  trades: BacktestTradeItem[];
  rejects: BacktestRejectItem[];
  proMetrics?: QuantProMetrics | null;
  factorAnalytics?: QuantFactorIcResponse | null;
  holdingsHistory?: QuantHoldingsSnapshot[];
  attribution?: QuantAttribution | null;
  walkForward?: QuantWalkForwardResult | null;
  retriedFillsCount?: number;
  expiredRetryCount?: number;
}

export interface ExecutionSlotStateResponse {
  ok: boolean;
  edition: string;
  executionBoundaryText: string;
  disclaimerText: string;
  updatedAt: string | null;
  slot: {
    miniqmt: {
      enabled: boolean;
      mode: 'plan_card_only' | 'miniqmt_local_slot';
      userdataMiniPath: string;
      hasAccountId: boolean;
      maskedAccountId: string;
      accountType: 'STOCK';
      readOnlyConfirmLock: boolean;
      notes: string;
    };
  };
  capabilities: {
    planCard: boolean;
    miniqmtSlotRegistered: boolean;
    miniqmtEnabled: boolean;
    autoClickForbidden: boolean;
    cryptoExecutionForbidden: boolean;
  };
}

export interface MiniQmtProbeResult {
  ok: boolean;
  ready: boolean;
  status: string;
  pathExists: boolean;
  xtquantInstalled: boolean;
  pythonReady?: boolean;
  pythonExecutable?: string | null;
  message: string;
}

// ============================================================================
// Three Libraries v2 (kb-v2) 架构类型定义
// ============================================================================

export interface KbRelationEdge {
  type?: string;
  edge_type?: string;
  target?: string;
  target_id?: string;
  source?: string;
  source_id?: string;
  note?: string;
  direction?: 'out' | 'in';
  targetTitle?: string;
  sourceTitle?: string;
}

export interface KbTickerRef {
  code: string;
  name?: string;
  role?: string;
}

export interface HlgRationaleMeta {
  mechanism: string | null;
  preconditions: string[];
  invalidationTrigger: string | null;
  evidenceRefs: string[];
  verifiedAt: string | null;
}

export interface MethodologyV2Meta {
  kbId: string;
  cardKind?: string;
  status?: string;
  domains?: string[];
  regimes?: string[];
  horizons?: string[];
  assetClasses?: string[];
  verificationTier?: string | null;
  independentChains?: number;
  reviewEventCount?: number;
  relations?: KbRelationEdge[];
  enrichmentStatus?: string;
  updatedAt?: string | null;
  subsystems?: string[];
  subsystemSource?: 'frontmatter' | 'derived_domain' | 'unmapped';
  hlgRationale?: HlgRationaleMeta | null;
  hlgMissingFields?: string[];
  playbookRefs?: string[];
  researchOnly?: boolean;
}

export interface CognitionV2Meta {
  kbId: string;
  claimType?: string;
  status?: string;
  validUntil?: string | null;
  nextCheckDate?: string | null;
  topics?: string[];
  chainNodes?: string[];
  tickers?: (KbTickerRef | string)[];
  relations?: KbRelationEdge[];
  refuters?: (string | { id: string; title?: string; primaryGrade?: string })[];
  isExpired?: boolean;
  isCheckDue?: boolean;
  updatedAt?: string | null;
  subsystems?: string[];
  subsystemSource?: 'frontmatter' | 'derived_domain' | 'unmapped';
  hlgRationale?: HlgRationaleMeta | null;
  hlgMissingFields?: string[];
  playbookRefs?: string[];
  researchOnly?: boolean;
}

export interface KbSummary {
  nodeCount: number;
  edgeCount: number;
  tagCount: number;
  entityCount: number;
  reviewEventCount: number;
  topicCount: number;
  sqliteAvailable: boolean;
  byKind?: Record<string, number>;
  lastSyncAt?: string | null;
  subsystemCounts?: Record<string, number>;
  withRationaleCount?: number;
  withPlaybookRefCount?: number;
}

export interface KbTopicMemberItem {
  id: string;
  cardId?: string;
  num?: number;
  title: string;
  status: string;
  primaryGrade?: string | null;
  primary_grade?: string | null;
  subKind?: string;
  sub_kind?: string;
  claimType?: string;
  ingestedAt?: string | null;
  ingested_at?: string | null;
  updatedAt?: string | null;
  updated_at?: string | null;
  validUntil?: string | null;
  valid_until?: string | null;
}

export interface KbTopicView {
  expectedTargetSha256?: string;
  editableSummary?: boolean;
  topicKind?: string;
  id: string;
  slug?: string;
  title: string;
  chainPrefix?: string;
  chain_prefix?: string;
  status: 'dirty' | 'synced' | string;
  filePath?: string;
  lastSynthesizedAt?: string | null;
  last_synthesized_at?: string | null;
  lastCardEventAt?: string | null;
  last_card_event_at?: string | null;
  consensusSummary?: string;
  consensus_summary?: string;
  memberCount: number;
  activeCount?: number;
  inactiveCount?: number;
  activeMembers?: KbTopicMemberItem[];
  inactiveMembers?: KbTopicMemberItem[];
  members?: KbTopicMemberItem[];
  linkedMethods?: { id?: string; target_id?: string; title?: string; legacyScore?: number | null; legacy_score?: number | null; status?: string }[];
  linkedConflicts?: { id?: string; target_id?: string; title?: string; currentDecision?: string }[];
  linkedDisagreements?: { id: string; title?: string }[];
  memberVersionHash?: string;
  dirtySince?: string | null;
}

export interface KbStaleItem {
  id: string;
  cardId?: string;
  num?: number;
  title: string;
  subKind?: string;
  sub_kind?: string;
  primaryGrade?: string | null;
  primary_grade?: string | null;
  ingestedAt?: string | null;
  ingested_at?: string | null;
  updatedAt?: string | null;
  updated_at?: string | null;
  validUntil?: string | null;
  valid_until?: string | null;
  nextCheckDate?: string | null;
  next_check_date?: string | null;
  status?: string;
}

export interface KbStaleReport {
  asOfDate: string;
  activeTotal: number;
  expiredCount: number;
  checkDueCount: number;
  expired: KbStaleItem[];
  checkDue: KbStaleItem[];
}

export interface KbSearchHit {
  id: string;
  kind: 'methodology' | 'cognition' | 'conflict' | string;
  subKind?: string;
  title: string;
  status: string;
  primaryGrade?: string | null;
  legacyScore?: number | null;
  verificationTier?: string | null;
  independentChains?: number;
  updatedAt?: string | null;
  validUntil?: string | null;
  score: number;
  reasons: string[];
  warnings: string[];
  coreSummary?: string;
  invalidationText?: string;
}

export interface KbSearchResponse {
  ok?: boolean;
  kbMode?: 'v1' | 'v2';
  elapsedMs: number;
  query: string;
  detectedEntities?: { code: string; name: string; role?: string }[];
  matchedSynonyms?: string[];
  vectorUsed?: boolean;
  redirectNotes?: string[];
  results: KbSearchHit[];
  attachedConflicts?: { id: string; title: string; conflictPoint?: string; resolution?: string }[];
  attachedTopics?: { id: string; title: string; status: string; memberCount: number }[];
  attachedRefuters?: { id: string; title: string; primaryGrade?: string | null; coreSummary?: string }[];
}

export interface KbReviewEvent {
  event_id?: string;
  eventId?: string;
  date: string;
  card_id?: string;
  cardId?: string;
  ledger_ref?: string;
  ledgerRef?: string;
  evidence_chain_id?: string;
  evidenceChainId?: string;
  regime?: string;
  verdict: string;
  legacy_delta?: number;
  legacyDelta?: number;
  legacy_score_after?: number | null;
  legacyScoreAfter?: number | null;
  note: string;
}

export interface KbCardTimelineResponse {
  ok?: boolean;
  cardId: string;
  events: KbReviewEvent[];
  reviewEvents?: KbReviewEvent[];
  edges?: {
    out: KbRelationEdge[];
    in: KbRelationEdge[];
  };
  outEdges?: KbRelationEdge[];
  inEdges?: KbRelationEdge[];
}

// ============================================================================
// SRW Agent Memory System (Local-First Apache-2.0 · FTS5 + Behavioral Profile)
// ============================================================================

export type AgentMemoryCategory =
  | 'trading_style'
  | 'risk_redline'
  | 'behavior_pattern'
  | 'focus_radar'
  | 'interaction_pref';

export type AgentMemoryStatus = 'active' | 'pending_approval' | 'superseded' | 'deleted';

export type AgentMemorySource =
  | 'explicit_user'
  | 'bot_tool'
  | 'auto_distill'
  | 'pre_compaction_flush'
  | 'manual_ui'
  | 'external_sync';

export interface AgentMemoryCategoryMeta {
  id: AgentMemoryCategory;
  label: string;
  shortLabel: string;
  evergreen: boolean;
  defaultHalfLifeDays: number | null;
  implicitRequiresApproval: boolean;
  description: string;
}

export interface AgentMemoryEntry {
  id: string;
  category: AgentMemoryCategory;
  content: string;
  normalizedKey: string;
  status: AgentMemoryStatus;
  pinned: boolean;
  confidence: number;
  source: AgentMemorySource;
  tags: string[];
  evidenceExcerpt?: string;
  taskScope?: AgentMemoryTaskScope;
  revision?: number;
  knownFrom?: string;
  replacementPreview?: { content: string; stale: boolean } | null;
  validFrom: string;
  updatedAt: string;
  lastRecalledAt: string | null;
  recallCount: number;
  supersededAt: string | null;
  supersededBy: string | null;
  supersedeReason: string | null;
  score?: number;
  decayFactor?: number;
  matchedBy?: string;
}

export type AgentMemoryTaskScope = 'all' | 'premarket_brief' | 'daily_review' | 'judgment';
export type BotCorrectionKind = 'fact' | 'process' | 'preference';

export interface BotCorrection {
  id: string;
  kind: BotCorrectionKind;
  status: 'verified' | 'pending';
  detail: string;
  reason?: string | null;
  repair?: string | null;
  lessonId?: string | null;
}

export interface BotAnswerBasis {
  ok: boolean;
  answer: {
    legacy?: boolean;
    provider?: string;
    model?: string;
    evidence?: { source: string; sourceKind?: string; tradeDate?: string; publishedAt?: string; cutoff?: string } | null;
    assessment?: { status: 'passed' | 'failed' | 'unverified'; used: boolean } | null;
    tools: { tool: string; status: 'ok' | 'error'; source?: string; tradeDate?: string }[];
    sources?: string[];
    memories: { id: string; revision: number; category: AgentMemoryCategory; taskScope?: AgentMemoryTaskScope;
      content?: string; evidenceExcerpt?: string; withdrawn?: boolean }[];
    markedInapplicable?: boolean;
  };
  corrections: BotCorrection[];
  lesson?: { id: string; title: string; instruction: string; exception: string; status: 'active' | 'revoked' } | null;
}

export interface AgentMemoryRecentLearnedItem {
  id: string;
  op: string;
  category: AgentMemoryCategory;
  content: string;
  status: 'active' | 'pending_approval';
  createdAt: string;
}

export interface AgentMemoryBadgeSummary {
  activeCount: number;
  pendingCount: number;
  supersededCount: number;
  recentLearned: AgentMemoryRecentLearnedItem[];
}

export interface BehavioralHardProfile {
  computedAt: string;
  workspaceKey: string;
  hasHardStats: boolean;
  promptSummary: string;
  tradeSummary: {
    available: boolean;
    accountFilter: string;
    totalTrades: number;
    closedCount: number;
    openHoldingsCount: number;
    trackedStopCount: number;
    stopCoveragePct: number | null;
    winRatePct: number | null;
    avgR: number | null;
    hasMixedCurrencies: boolean;
    topCards: {
      cardId: string;
      cardTitle?: string;
      count: number;
      winRatePct: number;
      avgR: number | null;
      totalPnl: number | null;
      currency: string | null;
      byCurrencyText: string;
    }[];
    topMistakes: {
      tag: string;
      count: number;
      winRatePct: number;
      lossCost: number | null;
      currency: string | null;
      lossByCurrencyText: string;
    }[];
  };
  watchlistFocus: {
    totalCount: number;
    topGroups: { name: string; count: number }[];
    topSymbols: string[];
  };
  reviewTrend: {
    dailyCount: number;
    recentAvgScore: number | null;
    latestDate: string | null;
    vetoCount: number;
    recentVetoReasons: string[];
  };
}

export interface AgentMemorySafeConfig {
  version: number;
  providerId: 'local_markdown_sqlite' | 'external_http_mem0';
  autoDistillEnabled: boolean;
  preCompactionFlushEnabled: boolean;
  injectIntoDailyReview: boolean;
  injectIntoJudgment: boolean;
  focusHalfLifeDays: number;
  externalHttp: {
    enabled: boolean;
    baseUrl: string;
    hasApiKey: boolean;
    maskedApiKey: string;
    userId: string;
    timeoutMs: number;
    dualWriteLocal: boolean;
  };
  updatedAt: string | null;
}

export interface AgentMemoryHealth {
  ok: boolean;
  providerId: string;
  label: string;
  sqliteAvailable: boolean;
  sqliteIndexed: boolean;
  hasCoreMarkdown: boolean;
  hasEpisodesFile: boolean;
  nodeVersion: string;
  fallbackMode: 'sqlite_fts5' | 'js_bm25';
}

export interface AgentMemoryOverviewResponse {
  ok: boolean;
  workspaceKey: string;
  categories: AgentMemoryCategoryMeta[];
  config: AgentMemorySafeConfig;
  health: AgentMemoryHealth;
  stats: {
    activeCount: number;
    pendingCount: number;
    supersededCount: number;
    byCategoryCounts: Record<AgentMemoryCategory, number>;
  };
  behavioralProfile: BehavioralHardProfile;
  activeEntries: AgentMemoryEntry[];
  pendingEntries: AgentMemoryEntry[];
  supersededEntries: AgentMemoryEntry[];
  recentLearned: AgentMemoryRecentLearnedItem[];
}

export interface AgentMemorySearchResponse {
  ok: boolean;
  engine: string;
  total: number;
  results: AgentMemoryEntry[];
}

// --- 市场温度与大盘仓位中心 ---

export type MarketTempMarket = 'CN' | 'US' | 'HK';
export type MarketTempSubView = 'temperature' | 'index_position' | 'index_summary';
export type MarketTempBasis =
  | 'historical_constituents'
  | 'current_roster_breadth'
  | 'partial_breadth'
  | 'partial_flow'
  | 'intraday_live'
  | 'price_proxy'
  | 'constituent_breadth'
  | 'index_structure';
export type MarketTempMarker = 'warm_confirm' | 'cool_confirm';
export type MarketTempRegimeZone = '主升顺势区' | '中线操作区' | '降温收缩区' | '防守冰点区';
export type MarketTempRegimeId =
  | 'bull_main_wave'
  | 'structural_rotation'
  | 'weak_choppy'
  | 'bear_liquidity_crunch';
export type MarketTempRegimeOverride = 'auto' | MarketTempRegimeId;

export interface MarketTempPositionTier {
  tier: 1 | 2 | 3 | 4 | 5;
  key: 'defense' | 'cautious' | 'balanced' | 'offensive' | 'full';
  label: string;
  color: string;
}

export interface MarketTempStressEvidence {
  id: string;
  label: string;
  triggered: boolean;
  available: boolean;
  value: string;
  threshold: string;
}

export interface MarketTempQuoteMeta {
  barFetchedAt?: string | null;
  barCloseVerified?: boolean;
  barVerifiedQuoteAt?: string | null;
  historicalBarClosed?: boolean;
  quoteSource?: string | null;
  verificationReason?: string | null;
}

export interface MarketTempInstrument {
  symbol: string;
  assetType: 'index' | 'etf';
  currency: 'CNY' | 'HKD' | 'USD';
  priceUnit: 'points' | 'currency';
}

export interface MarketTempIndexChoice {
  id: string;
  code: string;
  secid: string;
  name: string;
  market: MarketTempMarket;
  instrument?: MarketTempInstrument;
}

export interface MarketTempCoverage {
  covered: number;
  expected: number;
  ratio: number;
}

export interface MarketTempLastFullFactor {
  date: string;
  temperature: number;
  pScore: number;
  bScore: number;
  fScore: number;
  contribP: number;
  contribB: number;
  contribF: number;
  basis: MarketTempBasis;
  basisLabel: string;
  tempZone?: 'hot' | 'cold' | 'neutral';
  tempZoneLabel?: string;
  state?: string;
  coverage?: MarketTempCoverage | null;
}

export interface MarketTempIntradayFactor {
  day: string;
  asOf?: string | null;
  status: string;
  phase?: string | null;
  temperature: number;
  pScore: number;
  bScore: number;
  fScore: number;
  nBreadth?: number | null;
  members?: number | null;
  amountCoverage?: number | null;
  reason?: string;
  stale?: boolean;
}

export interface MarketTempDisplayReading {
  mode: 'daily_full' | 'intraday_live' | 'last_confirmed_close' | 'partial_factor' | 'price_proxy';
  date: string | null;
  asOf?: string | null;
  temperature: number | null;
  pScore: number | null;
  bScore: number | null;
  fScore: number | null;
  basis: MarketTempBasis;
  basisLabel: string;
  livePriceP: number | null;
  liveDate: string | null;
  stale?: boolean;
  breadthStatus?: 'ok' | 'partial' | 'timeout' | 'insufficient' | 'unavailable';
  breadthError?: string | null;
}

export interface MarketTempFactorMeta {
  factorAsOfDate?: string | null;
  factorCoverage?: MarketTempCoverage | null;
  rosterCoverage?: MarketTempCoverage | null;
  lastFullFactor?: MarketTempLastFullFactor | null;
  intradayFactor?: MarketTempIntradayFactor | null;
  displayReading?: MarketTempDisplayReading | null;
  breadthStatus?: 'ok' | 'partial' | 'timeout' | 'insufficient' | 'unavailable';
  breadthError?: string | null;
}

export interface MarketTempCloseValues {
  temperature: number;
  state: string;
  basis: MarketTempBasis;
  pScore: number;
  bScore: number | null;
  fScore: number | null;
  close: number;
}

export interface MarketTempConfirmedCard extends MarketTempIndexChoice, MarketTempCloseValues {
  date: string;
  quoteAt: string | null;
}

export interface MarketTempCloseProgress {
  day: string;
  total: number;
  confirmedCount: number;
  pools: Array<{ id: string; name: string; confirmed: boolean; quoteAt: string | null; reason: string | null }>;
}

export type MarketTempPositionBasis = 'confirmed_close' | 'price_proxy' | 'historical_recalculation' | 'model';

export interface IntradayTemperaturePool {
  status: 'live' | 'delayed' | 'partial' | 'lunch' | 'pending_close' | 'confirmed';
  p: number | null;
  b: number | null;
  f: number | null;
  t: number | null;
  price?: number | null;
  sourceStart: string | null;
  sourceEnd: string | null;
  indexAt: string | null;
  nBreadth: number;
  nFlow: number;
  members: number;
  amountCoverage: number | null;
  reason?: string;
  lastValid?: { t: number; at: string } | null;
  previous?: { date: string; t?: number | null; b?: number; f?: number } | null;
  setupRequired?: 'missing_python' | 'missing_database' | null;
}

export interface IntradayTemperatureSnapshot {
  ok: boolean;
  day: string | null;
  available?: boolean;
  phase: 'preopen' | 'trading' | 'lunch' | 'after_close' | 'closed' | 'unknown_calendar';
  batchId: string | null;
  completedAt: string | null;
  collecting: boolean;
  pools: Record<string, IntradayTemperaturePool | undefined>;
  reason?: string;
  setupRequired?: 'missing_python' | 'missing_database' | null;
  setupReason?: string | null;
}

export interface MarketTempIndexCard extends MarketTempQuoteMeta, MarketTempIndexChoice, MarketTempFactorMeta {
  date?: string;
  closeConfirmed?: boolean;
  id: string;
  code: string;
  secid: string;
  name: string;
  market: MarketTempMarket;
  close: number;
  pct: number;
  temperature: number;
  tempDelta: number | null;
  state: string;
  basis: MarketTempBasis;
  basisLabel: string;
  coverage: { covered: number; expected: number; ratio: number } | null;
  syncPoolId: string | null;
  sparkline: { date: string; temp: number; close: number }[];
  pScore?: number;
  bScore?: number | null;
  fScore?: number | null;
  contribP?: number;
  contribB?: number | null;
  contribF?: number | null;
  tempZone?: 'hot' | 'cold' | 'neutral';
  tempZoneLabel?: string;
  basisSwitched?: boolean;
}

export interface MarketTempSeriesPoint {
  date: string;
  close: number;
  pct: number;
  temperature: number;
  ema5: number;
  shortTermTemp: number | null;
  marker: MarketTempMarker | null;
  markerLabel: string | null;
  basis?: MarketTempBasis;
  basisLabel?: string;
  basisSwitched?: boolean;
  pScore?: number;
  bScore?: number | null;
  fScore?: number | null;
  contribP?: number;
  contribB?: number | null;
  contribF?: number | null;
  tempZone?: 'hot' | 'cold' | 'neutral';
  tempZoneLabel?: string;
}

export interface MarketTempShortTermSentimentBase {
  delta: number | null;
  state: string;
  ztCount: number | null;
  dtCount: number | null;
  burstRatePct: number | null;
  maxBoard: number | null;
  yestZtMedianPct: number | null;
  yestLianbanMedianPct: number | null;
  dualDivergenceLabel: string;
  dualDivergenceNote: string;
  numbExhaustion: boolean;
  series: { date: string; temperature: number; node: string }[];
  relayGateOpen?: boolean;
  relayBlockReason?: string | null;
  qPrem?: number | null;
  qPromo?: number | null;
  qZt?: number | null;
  qDt?: number | null;
  sampleSize?: number;
  pendingNote?: string | null;
}

export type MarketTempShortTermSentiment =
  | (MarketTempShortTermSentimentBase & { available: true; temperature: number })
  | (MarketTempShortTermSentimentBase & { available: false; temperature: number | null });

export interface MarketTempSectorHeatItem extends MarketTempQuoteMeta {
  signalDate?: string | null;
  structureDate?: string | null;
  calculationBasis?: 'same_day_kline' | 'quote_estimate';
  code: string;
  name: string;
  temperature: number;
  state: string;
  pct: number | null;
  amountYi: number | null;
}

export interface MarketTempBreadthBin {
  label: string;
  count: number;
  tone: 'up' | 'down' | 'flat';
}

export interface MarketTempBreadthDistribution {
  available: boolean;
  asOfDate: string;
  coveredCount: number;
  totalCount: number;
  upCount: number;
  downCount: number;
  flatCount: number;
  ztCount: number;
  dtCount: number;
  scope?: 'sh_sz_ordinary' | null;
  limitCountBasis?: 'price_limits' | 'mixed' | 'estimated' | 'reported' | 'unknown' | null;
  medianPct: number;
  avgPct: number;
  bins: MarketTempBreadthBin[];
}

export interface MarketTempVolumeTrend {
  asOfDate: string;
  currency?: 'CNY' | 'HKD' | 'USD';
  scopeLabel?: string;
  todayAmtYi: number;
  ma20AmtYi: number;
  volRatio20d: number;
  deltaVsPrevPct: number | null;
  bars: { date: string; amountYi: number; pct: number }[];
}

export interface MarketTempStyleSpreadPoint {
  date: string;
  largePct: number;
  smallPct: number;
}

export interface MarketTempStyleSpread {
  labelLarge: string;
  labelSmall: string;
  ret20dLarge: number;
  ret20dSmall: number;
  ret60dLarge: number;
  ret60dSmall: number;
  dominantNote: string;
  series20d: MarketTempStyleSpreadPoint[];
  series60d: MarketTempStyleSpreadPoint[];
}

export interface PostCloseProgress {
  workspaceId: string;
  connected: boolean;
  today: string;
  marketDay: string | null;
  registrationDay: string | null;
  registrationError: boolean;
  issueCode?: string | null;
  temperatureClose?: MarketTempCloseProgress;
  lastCheck: string | null;
  stage: string | null;
  issue: string | null;
  nextSlot: string | null;
}

export interface MarketTempTodayPositionSummary {
  confirmedPositionDate?: string | null;
  positionBasis?: MarketTempPositionBasis;
  asOfDate?: string;
  modelDrawdownPct?: number;
  totalPosPct: number;
  prevTotalPosPct: number | null;
  trendCorePosPct: number;
  shortTermPosPct: number;
  regimeLabel: string;
  actionHint: string;
  theoreticalPosPct?: number;
  executedPosPct?: number;
  rebalanceTriggered?: boolean;
  bindingConstraint?: string;
  regimeId?: MarketTempRegimeId;
  regimeName?: string;
  targetVolPct?: number;
  sigmaPct?: number | null;
  volCapPct?: number | null;
  stressDiscountQ?: number;
  stressStatus?: 'normal' | 'confirmed' | 'unverified';
  shortTermApplicable?: boolean;
  relayGateOpen?: boolean;
  positionTier?: MarketTempPositionTier;
}

export interface MarketTempOverviewResponse {
  ok: boolean;
  market: MarketTempMarket;
  asOfDate: string;
  fetchedAt: string;
  selectedIndexId: string;
  indices: MarketTempIndexCard[];
  unavailableIndices?: MarketTempIndexChoice[];
  closeProgress?: MarketTempCloseProgress | null;
  selectedIndex: MarketTempIndexCard | null;
  series: MarketTempSeriesPoint[];
  shortTermSentiment: MarketTempShortTermSentiment | null;
  sectorHeat: MarketTempSectorHeatItem[];
  breadthDistribution: MarketTempBreadthDistribution | null;
  volumeTrend: MarketTempVolumeTrend | null;
  styleSpread: MarketTempStyleSpread | null;
  todayPositionSummary: MarketTempTodayPositionSummary | null;
}

export interface IndexAnalysisPositionDetail {
  basePosPct: number;
  marketPosPct: number;
  finalPosPct: number;
  prevFinalPosPct: number | null;
  trendCorePosPct: number;
  shortTermPosPct: number;
  regimeZone: MarketTempRegimeZone;
  regimeNote: string;
  coolingTriggers: string[];
  numbExhaustion: boolean;
  drawdownFactor: number;
  formulaSteps: string[];
  modelVersion?: 'v2' | 'v1';
  regimeId?: MarketTempRegimeId;
  regimeName?: string;
  regimeSource?: 'auto' | 'manual';
  detectedRegimeId?: MarketTempRegimeId;
  trendShareA?: number;
  relayShareB?: number;
  accountShareA?: number;
  denominatorLabel?: string;
  sigmaPct?: number | null;
  targetVolPct?: number;
  volCapPct?: number | null;
  stressDiscountQ?: number;
  stressStatus?: 'normal' | 'confirmed' | 'unverified';
  stressEvidences?: MarketTempStressEvidence[];
  hardCapPct?: number;
  rawTrendCandidatePct?: number;
  rawShortCandidatePct?: number;
  scaleK?: number;
  theoreticalTrendPosPct?: number;
  theoreticalShortPosPct?: number;
  theoreticalPosPct?: number;
  executedPosPct?: number;
  rebalanceTriggered?: boolean;
  rebalanceReason?: string;
  legacyPosPct?: number;
  benchmarkFixed50Pct?: number;
  bindingConstraint?: string;
  bindingConstraintDetail?: string;
  shortTermApplicable?: boolean;
  relayGateOpen?: boolean;
  relayBlockReason?: string | null;
  newOrderAllowed?: boolean;
  positionTier?: MarketTempPositionTier;
}

export interface IndexAnalysisDayPoint {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
  amountYi: number;
  pct: number;
  upperChannel: number | null;
  lowerChannel: number | null;
  midChannel: number | null;
  ma20: number | null;
  ma60: number | null;
  shortTrendPct: number;
  midTrendPct: number;
  longTrendPct: number;
  temperature: number;
  tempState: string;
  signal: 'B' | 'S' | null;
  signalNote: string | null;
  position: IndexAnalysisPositionDetail;
  basis?: MarketTempBasis;
  basisLabel?: string;
  basisSwitched?: boolean;
  pScore?: number;
  bScore?: number | null;
  fScore?: number | null;
  contribP?: number;
  contribB?: number | null;
  contribF?: number | null;
  tempZone?: 'hot' | 'cold' | 'neutral';
  tempZoneLabel?: string;
}

export interface MarketTempIndexAnalysisResponse extends MarketTempQuoteMeta, MarketTempFactorMeta {
  confirmedPositionDate?: string | null;
  confirmedPosition?: IndexAnalysisPositionDetail | null;
  ok: boolean;
  market: MarketTempMarket;
  tf: 'day' | 'week';
  drawdownPct: number;
  index: MarketTempIndexChoice;
  availableIndices: {
    id: string;
    name: string;
    market: MarketTempMarket;
    code: string;
  }[];
  nearResistance: number | null;
  rangeFloor: number | null;
  basis: MarketTempBasis;
  basisLabel: string;
  series: IndexAnalysisDayPoint[];
  latest: IndexAnalysisDayPoint | null;
  disclaimer: string;
  targetVolPct?: number;
  regimeOverride?: MarketTempRegimeOverride;
  detectedRegimeId?: MarketTempRegimeId;
  activeRegimeId?: MarketTempRegimeId;
  activeRegimeName?: string;
  coverage?: { covered: number; expected: number; ratio: number } | null;
  comparisonStats?: {
    v2AvgPosPct: number;
    v1AvgPosPct: number;
    v2TurnoverPct: number;
    v1TurnoverPct: number;
    v2RebalanceDays: number;
    v1RebalanceDays: number;
  };
  weeklyContext?: { endDate: string | null; complete: boolean; dailyPosition: { date: string; value: number } | null } | null;
}

export interface MarketTempSummaryMacd {
  dif: number;
  dea: number;
  hist: number;
  signal: 'bullish' | 'bearish' | 'neutral';
  lastGoldenCrossDate: string | null;
  lastGoldenCrossBarsAgo: number | null;
  lastDeathCrossDate: string | null;
  lastDeathCrossBarsAgo: number | null;
}

export interface MarketTempSummaryPosition {
  executedPosPct: number;
  prevExecutedPosPct: number | null;
  posDeltaPct: number | null;
  theoreticalPosPct: number;
  trendCorePosPct: number;
  shortTermPosPct: number;
  regimeId: string;
  regimeName: string;
  bindingConstraint: string | null;
  positionTier: { tier: number; key: string; label: string; color: string; rangeLabel: string };
}

export interface MarketTempSummaryItem extends MarketTempQuoteMeta, MarketTempIndexChoice, MarketTempFactorMeta {
  id: string;
  code: string;
  secid: string;
  name: string;
  market: 'CN' | 'HK' | 'US';
  date: string;
  close: number;
  pct: number;
  temperature: number;
  tempDelta: number | null;
  tempZone: string;
  tempZoneLabel: string;
  state: string;
  basis: string;
  basisLabel: string;
  pScore: number;
  bScore: number | null;
  fScore: number | null;
  contribP: number;
  contribB: number | null;
  contribF: number | null;
  shortTrendPct: number | null;
  midTrendPct: number | null;
  longTrendPct: number | null;
  upperChannel: number | null;
  lowerChannel: number | null;
  midChannel: number | null;
  ma20: number | null;
  ma60: number | null;
  nearResistance: number | null;
  rangeFloor: number | null;
  macd: MarketTempSummaryMacd;
  position: MarketTempSummaryPosition | null;
  positionBasis?: MarketTempPositionBasis;
  confirmedPositionDate?: string | null;
  summaryText: string;
}

export interface MarketTempSummaryGroup {
  market: 'CN' | 'HK' | 'US';
  label: string;
  count: number;
  items: MarketTempSummaryItem[];
}

export interface MarketTempCloseArchiveItem extends MarketTempIndexChoice {
  date: string;
  recordedAt: string | null;
  quoteAt: string | null;
  kind: 'same_day' | 'reconstructed' | 'missing';
  revisionCount: number;
  values: MarketTempCloseValues | null;
  position: MarketTempSummaryPosition | null;
}

export interface MarketTempSummaryResponse {
  ok: boolean;
  asOfDate: string | null;
  resolvedDate: string | null;
  cached?: boolean;
  elapsedMs?: number;
  groups: MarketTempSummaryGroup[];
  indices: MarketTempSummaryItem[];
  unavailableIndices?: MarketTempIndexChoice[];
  closeArchive?: MarketTempCloseArchiveItem[];
  disclaimer: string;
  error?: string;
  errorCode?: string;
}

export * from './types/phase1-evidence';
export * from './types/quant-v2';
export * from './types/phase2-watchlist';
export * from './types/phase2-quant';
export * from './types/phase3-intel';

/* ============================================================================
   六向优化大版本（2026-12-08）核心强类型契约
   ============================================================================ */

export interface ScoreSensitivityBand {
  baseScore: number | null;
  minScore: number | null;
  maxScore: number | null;
  missingDims: string[];
  crossesTier: boolean;
  conclusionInvariant: boolean;
  summary?: string | null;
  lowTier?: string | null;
  highTier?: string | null;
}

export interface BottomDiagnosticDimension {
  key: string;
  label: string;
  weight: number;
  score: number | null;
  status: 'ok' | 'pending' | 'degraded' | 'missing' | string;
  pitLag?: string | null;
  summary?: string | null;
  metrics?: Record<string, any>;
}

export interface BottomTriggerCondition {
  id: string;
  label: string;
  passed: boolean;
  valueText?: string | null;
  thresholdText?: string | null;
  detail?: string | null;
  missing?: boolean;
}

export interface BottomHistory20dPoint {
  date: string;
  soilScore: number | null;
  ma5?: number | null;
  hl?: number | null;
  hl5?: number | null;
  triggerReady?: boolean;
  tier?: string | null;
}

export interface BottomDiagnosticsResponse {
  ok: boolean;
  asOfDate: string | null;
  market?: string;
  generatedAt?: string;
  soilScore: number | null;
  sensitivityBand?: ScoreSensitivityBand | null;
  tier: string;
  tierLabel: string;
  breadthDemoted?: boolean;
  breadthDemoteNote?: string | null;
  dimensions: BottomDiagnosticDimension[];
  triggerChecklist: BottomTriggerCondition[];
  triggerPassedCount: number;
  triggerTotalCount?: number;
  triggerReady: boolean;
  history20d: BottomHistory20dPoint[];
  limitations?: string[];
  pitDisclaimer?: string | null;
  degraded?: boolean;
  error?: string;
}

export interface TradeStopGuardrails {
  minAtrMultiple: number;
  minNoiseDistance: number | null;
  maxStopPct: number;
  boardType?: '10cm' | '20cm' | '30cm' | string;
  boardLabel?: string;
}

export interface TradeAnchorsResponse {
  ok: boolean;
  secid?: string;
  code: string;
  name?: string;
  tradeDate?: string | null;
  close: number | null;
  boardType: '10cm' | '20cm' | '30cm' | string;
  boardLabel?: string;
  anchors: {
    platformUpper: number | null;
    ma10: number | null;
    ma20: number | null;
    ma60: number | null;
    surgeDayLow: number | null;
    surgeDayDate?: string | null;
    vwapCostEst: number | null;
    high60: number | null;
  };
  atr14: number | null;
  atrPct: number | null;
  recommendedDefense: number | null;
  recommendedDefenseLabel?: string | null;
  recommendedPullbackEntry: number | null;
  recommendedPullbackReason?: string | null;
  stopGuardrails: TradeStopGuardrails;
  defaultAbortRule: string;
  barCount?: number;
  degraded?: boolean;
  error?: string;
}

export interface ContradictionAuditItem {
  id: string;
  type:
    | 'sector_strong_no_stock'
    | 'theme_zt_sector_down'
    | 'ambush_without_resonance'
    | 'height_breadth_split'
    | 'missing_input_tier_cross'
    | 'reject_outperforms_core'
    | string;
  severity: 'high' | 'medium' | 'low' | 'info' | string;
  title: string;
  evidence?: string;
  detail?: string;
  guidance?: string | null;
  suggestedAction?: string | null;
  metrics?: Record<string, any>;
  smallSampleGuard?: boolean;
  resultingNote?: string | null;
  resultingWarning?: string | null;
}

export interface ContradictionAuditResponse {
  ok: boolean;
  asOfDate?: string | null;
  generatedAt?: string;
  deterministic?: boolean;
  llmUsed?: boolean;
  totalCount?: number;
  count?: number;
  highCount?: number;
  mediumCount?: number;
  lowCount?: number;
  items: ContradictionAuditItem[];
  sensitivityBand?: ScoreSensitivityBand | null;
  sensitivityBands?: {
    temperature?: ScoreSensitivityBand | null;
    bottomDiagnostics?: ScoreSensitivityBand | null;
  } | null;
  resultingGuard?: Record<string, any> | null;
  summary?: string;
  error?: string;
}

export interface ExportBriefHtmlRequest {
  kind: 'three_channel' | 'bottom_diagnostics' | 'evening_sentiment';
  payload: Record<string, any>;
  saveToDisk?: boolean;
  fileName?: string;
  theme?: 'light' | 'dark';
}

export interface ExportBriefHtmlResponse {
  ok: boolean;
  kind: string;
  html: string;
  fileName?: string;
  fullPath?: string | null;
  filePath?: string | null;
  savedPath?: string | null;
  dir?: string | null;
  sizeBytes?: number;
  error?: string;
}

export interface ResultingGuardInfo {
  minSamplesPerTier: number;
  minTradeDays: number;
  smallSample: boolean;
  sampleCount?: number;
  tradeDays?: number;
  warning: string;
}

export interface ThreeChannelTierStat {
  tier: string;
  label?: string;
  n: number;
  winRatePct: number | null;
  meanReturnPct: number | null;
  medianReturnPct: number | null;
  p20Pct: number | null;
  p80Pct: number | null;
}

export interface ThreeChannelVetoRuleStat {
  rule: string;
  label?: string;
  n: number;
  winRatePct: number | null;
  meanReturnPct: number | null;
  medianReturnPct: number | null;
  p20Pct?: number | null;
  p80Pct?: number | null;
  rejectMinusCoreMedianPct: number | null;
  potentialMisKill?: boolean;
}

export interface ThreeChannelVetoRuleAuditBundle {
  returnBasis?: string;
  coreSampleCount?: number;
  coreMedianReturnPct?: number | null;
  rejectSampleCount?: number;
  rejectMedianReturnPct?: number | null;
  rejectMinusCoreMedianPct?: number | null;
  rejectOutperformsCore?: boolean;
  byRule?: Record<string, ThreeChannelVetoRuleStat>;
  rules?: ThreeChannelVetoRuleStat[];
}

export interface ThreeChannelVetoAuditHorizon {
  horizonDays: number;
  matureBatches?: number;
  maturedBatchCount?: number;
  totalMembers?: number;
  tradeDays?: number;
  observedTradeDays?: number;
  tierBreakdown: Record<string, ThreeChannelTierStat> | ThreeChannelTierStat[];
  vetoRuleAudit: ThreeChannelVetoRuleAuditBundle | Record<string, ThreeChannelVetoRuleStat> | ThreeChannelVetoRuleStat[];
  coreMedianReturnPct?: number | null;
  rejectMedianReturnPct?: number | null;
  rejectMinusCoreMedianPct?: number | null;
  resultingGuard: ResultingGuardInfo;
}

export interface ThreeChannelVetoAuditResponse {
  ok?: boolean;
  universeId?: string;
  sourceLayer?: string;
  batchCount?: number;
  matureBatchCount?: number;
  maturedBatchCount?: number;
  distinctSignalDays?: number;
  tradeDays?: number;
  primaryHorizon?: number;
  latestFreezeDate?: string | null;
  byHorizon?: Record<string, ThreeChannelVetoAuditHorizon>;
  horizons?: Record<string, ThreeChannelVetoAuditHorizon> | ThreeChannelVetoAuditHorizon[];
  tierBreakdown?: Record<string, ThreeChannelTierStat> | ThreeChannelTierStat[];
  vetoRuleAudit?: ThreeChannelVetoRuleAuditBundle | Record<string, ThreeChannelVetoRuleStat> | ThreeChannelVetoRuleStat[];
  resultingGuard?: ResultingGuardInfo | null;
  notes?: string[];
  error?: string;
}

/* ============================================================================
   秋水藏锋复盘体系 Wave 1–3（Baseline c951220）核心强类型契约
   ============================================================================ */

export type CatalystStage = 'post_close_preliminary' | 'evening_complete' | string;
export type CatalystWindowKey = 'pre_market' | 'intraday' | 'post_market' | string;
export type CatalystEvidenceTier = 'A' | 'B' | 'C' | string;

export interface CatalystPoolItem {
  id?: string;
  sourceId?: string;
  evidenceId?: string;
  title: string;
  summary?: string;
  content?: string;
  excerpt?: string;
  source?: string;
  sourceName?: string;
  channel?: string;
  window?: CatalystWindowKey;
  publishedAt?: string | null;
  availableAt?: string | null;
  tickers?: string[];
  stocks?: string[];
  themes?: string[];
  concepts?: string[];
  isRiskVeto?: boolean;
  riskTags?: string[];
  url?: string;
  [key: string]: any;
}

export interface CatalystCognitionMatch {
  id: string;
  cardId?: string;
  title?: string;
  score?: number | null;
  grade?: string;
  validUntil?: string | null;
  staleWarning?: string | null;
}

export interface CatalystCluster {
  id?: string;
  evidenceId: string;
  topic?: string;
  title?: string;
  summary?: string;
  themes?: string[];
  concepts?: string[];
  tickers?: string[];
  stocks?: Array<string | { code?: string; name?: string }>;
  count?: number;
  itemCount?: number;
  tier?: CatalystEvidenceTier;
  tierLabel?: string;
  cognitionCardIds?: string[];
  cognitionMatches?: CatalystCognitionMatch[];
  items?: CatalystPoolItem[];
  availableAt?: string | null;
  window?: CatalystWindowKey;
  sourceLabels?: string[];
  isRiskVeto?: boolean;
  riskTags?: string[];
  [key: string]: any;
}

export interface CatalystPoolSummary {
  tradeDate?: string;
  date?: string;
  stage?: CatalystStage;
  stageLabel?: string;
  zsxqTodayPending?: boolean;
  totalItems?: number;
  clusterCount?: number;
  byWindow?: {
    pre_market?: number;
    intraday?: number;
    post_market?: number;
    [key: string]: number | undefined;
  };
  pitCutoff?: string | null;
  filteredFutureCount?: number;
  generatedAt?: string | null;
  sourcesUsed?: string[];
  tierCounts?: { A?: number; B?: number; C?: number; [key: string]: number | undefined };
  topThemes?: Array<{
    theme: string;
    count: number;
    tier?: CatalystEvidenceTier;
    cognitionIds?: string[];
    evidenceIds?: string[];
  }>;
  [key: string]: any;
}

export interface CatalystPoolResponse {
  ok: boolean;
  tradeDate: string;
  date?: string;
  stage: CatalystStage;
  stageLabel?: string;
  zsxqTodayPending?: boolean;
  pitCutoff?: string | null;
  filteredFutureCount?: number;
  generatedAt?: string | null;
  sources?: string[];
  byWindow?: Record<string, any>;
  items?: CatalystPoolItem[];
  clusters?: CatalystCluster[];
  summary?: CatalystPoolSummary;
  themeEvidenceMap?: Record<string, any>;
  researchInstallerIsolated?: boolean;
  cached?: boolean;
  error?: string;
  [key: string]: any;
}

export type CatalystValuationModelType =
  | 'order_capacity'
  | 'cash_ma'
  | 'one_off_gain'
  | 'valuation_stress';

export interface ValuationFactOrAssumption {
  label?: string;
  value?: string | number | null;
  ref?: string | null;
  text?: string;
}

export interface ValuationScenarioResult {
  key?: 'pessimistic' | 'neutral' | 'optimistic' | string;
  label?: string;
  deltaCapYi: number | null;
  deltaCapPct: number | null;
  impliedTargetCapYi?: number | null;
  formulaText?: string;
  formulaDetail?: string;
  inputs?: Record<string, any>;
  paramsUsed?: Record<string, any>;
  [key: string]: any;
}

export interface CatalystValuationEstimateRequest {
  modelType: CatalystValuationModelType;
  stockCode?: string;
  stockName?: string;
  baseMarketCapYi?: number | null;
  marketCapInput?: Record<string, any>;
  disclosedFacts?: Array<string | ValuationFactOrAssumption>;
  params: Record<string, any>;
  scenarios?: Record<string, any>;
}

export interface CatalystValuationEstimateResult {
  ok?: boolean;
  deterministicOnly?: boolean;
  modelType: CatalystValuationModelType;
  modelLabel?: string;
  formulaText?: string;
  stockCode?: string | null;
  stockName?: string | null;
  baseMarketCapYi: number | null;
  capVerified?: boolean;
  capStatus?: 'verified_yi' | 'scaled_from_wan' | 'scaled_from_yuan' | 'verified' | 'degraded_unverified' | string;
  capAudit?: Record<string, any>;
  capWarning?: string | null;
  disclosedFacts?: Array<string | ValuationFactOrAssumption>;
  assumptions?: Array<string | ValuationFactOrAssumption | Record<string, any>>;
  guardrails?: string[];
  riskGuardrails?: string[];
  warnings?: string[];
  riskHedge?: Record<string, any>;
  scenarios: {
    pessimistic: ValuationScenarioResult;
    neutral: ValuationScenarioResult;
    optimistic: ValuationScenarioResult;
    [key: string]: ValuationScenarioResult;
  };
  formulaNote?: string;
  error?: string;
  [key: string]: any;
}

export interface LimitOrderTelemetry {
  code?: string;
  name?: string;
  firstSealTime?: string | null;
  openCount?: number | null;
  burstCount?: number | null;
  sealFundYi?: number | null;
  boardCount?: number | null;
  boardStyle?: string | null;
  pct?: number | null;
  turnoverPct?: number | null;
  amountYi?: number | null;
  [key: string]: any;
}

export interface EveningHeatDivergenceItem {
  rank?: number;
  clusterId?: string;
  theme: string;
  mentionCount?: number;
  mentions?: number;
  dedupedCount?: number;
  uniqueCount?: number;
  clusterCount?: number;
  heatScore?: number;
  heatPct?: number;
  representativeStocks?: Array<{
    code?: string;
    name: string;
    pct?: number | null;
    isZt?: boolean;
    boardCount?: number | null;
  }>;
  coreStocks?: Array<{
    code?: string;
    name: string;
    pct?: number | null;
    isZt?: boolean;
    boardCount?: number | null;
  }>;
  avgCorePct?: number | null;
  benchmarkDiffPct?: number | null;
  relativeToBenchmarkPct?: number | null;
  divergenceAlert?: boolean;
  divergenceBadge?: boolean | string;
  isDivergent?: boolean;
  divergenceDirection?: string | null;
  divergenceNote?: string | null;
  tier?: CatalystEvidenceTier;
  tierLabel?: string;
  matchedCardIds?: string[];
  cognitionIds?: string[];
  [key: string]: any;
}

export interface EveningRiskHedgeItem {
  id?: string;
  code?: string;
  name?: string;
  title: string;
  publishedAt?: string | null;
  availableAt?: string | null;
  source?: string;
  matchedKeywords?: string[];
  riskTags?: string[];
  riskType?: string;
  severity?: string;
  summary?: string;
  [key: string]: any;
}

export interface EveningEventCard {
  id: string;
  clusterId?: string;
  evidenceId?: string;
  evidenceIds?: string[];
  sourceIds?: string[];
  direction: '利好' | '利空' | '关注' | string;
  title: string;
  theme?: string;
  themes?: string[];
  concepts?: string[];
  evidenceTier?: CatalystEvidenceTier;
  tier?: CatalystEvidenceTier;
  tierLabel?: string;
  cognitionCardIds?: string[];
  matchedCognitionCards?: Array<string | Record<string, any>>;
  materialSummary: string;
  smartCommentary?: {
    marginalDelta?: string;
    industryTransmission?: string;
    expectationGapAndRisk?: string;
    chainTransmission?: string;
    expectationGapRisk?: string;
    raw?: string;
  };
  commentary?:
    | {
        marginalDelta?: string;
        industryTransmission?: string;
        chainTransmission?: string;
        expectationGapAndRisk?: string;
        expectationGapRisk?: string;
        raw?: string;
      }
    | string;
  marginalDelta?: string;
  chainTransmission?: string;
  expectationGapRisk?: string;
  relatedStocks?: Array<{
    code?: string;
    name: string;
    roleHint?: string;
    pct?: number | null;
    price?: number | null;
    marketCapYi?: number | null;
    telemetry?: LimitOrderTelemetry | null;
  }>;
  stocks?: Array<{
    code?: string;
    name: string;
    pct?: number | null;
    marketCapYi?: number | null;
    telemetry?: LimitOrderTelemetry | null;
  }>;
  telemetry?: LimitOrderTelemetry[];
  riskHedges?: EveningRiskHedgeItem[];
  valuationSeed?: {
    modelType: CatalystValuationModelType;
    stockCode?: string;
    stockName?: string;
    baseMarketCapYi?: number | null;
    disclosedFacts?: Array<string | ValuationFactOrAssumption>;
    params?: Record<string, any>;
    estimate?: CatalystValuationEstimateResult | null;
  } | null;
  valuationResult?: CatalystValuationEstimateResult | null;
  valuation?: CatalystValuationEstimateResult | null;
  canStageToCognition?: boolean;
  stagePayload?: Record<string, any> | null;
  isDeterministicPreview?: boolean;
  availableAt?: string | null;
  source?: string;
  stagedToInbox?: boolean;
  stagedBatchId?: string;
  [key: string]: any;
}

export interface EveningBoardResponse {
  ok: boolean;
  schemaVersion?: string;
  tradeDate: string;
  date?: string;
  boardHeadline?: string;
  stage?: CatalystStage;
  stageLabel?: string;
  zsxqTodayAvailable?: boolean;
  zsxqTodayPending?: boolean;
  privateArchiveIsolated?: boolean;
  llmDistilled?: boolean;
  llmGenerated?: boolean;
  generatedAt?: string | null;
  llmMeta?: {
    provider?: string;
    model?: string;
    latencyMs?: number;
    cardCount?: number;
    valuationCardCount?: number;
    [key: string]: any;
  } | null;
  pitAudit?: {
    pitCutoff?: string | null;
    visibleCount?: number;
    filteredFutureCount?: number;
    overflowNextDayCount?: number;
    zeroFutureLeakage?: boolean;
    [key: string]: any;
  } | null;
  periodCounts?: Record<string, number>;
  poolMeta?: Record<string, any>;
  heatDivergenceRadar: EveningHeatDivergenceItem[];
  divergenceAlertCount?: number;
  riskHedgeFeed?: EveningRiskHedgeItem[];
  riskHedgeAlerts?: EveningRiskHedgeItem[];
  riskHedgeSummary?: Record<string, any>;
  limitTelemetrySummary?: Record<string, any>;
  eventCards: EveningEventCard[];
  catalystSummary?: CatalystPoolSummary | null;
  modelCatalog?: Record<string, any>;
  stats?: Record<string, any>;
  researchInstallerIsolated?: boolean;
  disclaimer?: string;
  error?: string;
  [key: string]: any;
}

export interface DailyReviewDecisionCoords {
  tempDual?: {
    shortTermScore?: number | null;
    shortTermLabel?: string;
    marketTempT?: number | null;
    marketTempLabel?: string;
    bottomSoilScore?: number | null;
    bottomTriggerPassed?: number | null;
    bottomTriggerTotal?: number | null;
    bottomTierLabel?: string;
    showBottomSoilBadge?: boolean;
    note?: string;
  };
  nodeStage?: {
    node?: string;
    prevNode?: string | null;
    maxBoard?: number | null;
    prevMaxBoard?: number | null;
    maxBoardTransition?: string;
    yestZtPremiumPct?: number | null;
    sealRatePct?: number | null;
    note?: string;
  };
  structureConflict?: {
    threeChannelStatus?: string;
    mainlineThemes?: string[];
    divergentThemes?: string[];
    collapsedThemes?: string[];
    focusConflict?: string;
    summary?: string;
  };
  actionBoundary?: {
    exposureGridSummary?: string;
    existingPositionDefense?: string;
    newObservationGuard?: string;
    maxPositionPct?: number | null;
    note?: string;
  };
  [key: string]: any;
}

export interface DailyReviewNextDaySopSummary {
  date?: string;
  tradeDate?: string;
  headline?: string;
  timeline?: Array<{
    window?: string;
    timeWindow?: string;
    title?: string;
    check?: string;
    signal?: string;
    action?: string;
    detail?: string;
  }>;
  exposureGrid?: Array<{
    condition?: string;
    scenario?: string;
    band?: string;
    positionRange?: string;
    note?: string;
  }>;
  anchorOnlyStocks?: Array<{
    code?: string;
    name: string;
    reason?: string;
    seatIsolation?: string;
    riskTags?: string[];
  }>;
  watchCandidates?: Array<{
    code?: string;
    name: string;
    role?: string;
    theme?: string;
    resonanceLock?: string;
    observationZone?: string;
    defenseAnchor?: string;
    nextDayErrorAnchor?: string;
    negativeList?: string[] | string;
    atrGuard?: string;
    [key: string]: any;
  }>;
  negativeList?: string[];
  summary?: string;
}

export interface DailyReviewStructuredSidecar {
  schemaVersion?: string;
  tradeDate?: string;
  catalystStage?: CatalystStage;
  decisionCoords?: DailyReviewDecisionCoords;
  themeHeatmap?: {
    opinionTitle?: string;
    windows?: string[];
    rows?: any[];
  };
  initiativeBubbles?: {
    opinionTitle?: string;
    series?: any[];
  };
  roleSwimlane?: {
    opinionTitle?: string;
    lanes?: string[];
    nodes?: any[];
    relays?: any[];
  };
  focusDuels?: Array<{
    title?: string;
    left?: any;
    right?: any;
    verdict?: string;
    reevalTrigger?: string;
  }>;
  priceInMatrix?: Array<{
    theme: string;
    tier?: CatalystEvidenceTier;
    cognitionIds?: string[];
    evidenceIds?: string[];
    level?: string;
    gap?: string;
    ret5dPct?: number | null;
    ret10dPct?: number | null;
    ret20dPct?: number | null;
    turnoverPctile60d?: number | null;
  }>;
  intradaySamples?: {
    executable?: Array<{
      stock?: string;
      code?: string;
      name?: string;
      time?: string;
      visibleFacts?: string;
      triggerCondition?: string;
      observationZone?: string;
      invalidationLine?: string;
      dataSource?: string;
    }>;
    bestNoTrade?: {
      stock?: string;
      code?: string;
      name?: string;
      time?: string;
      trapReason?: string;
      tPlusOneConstraint?: string;
      lesson?: string;
    } | null;
  };
  nextDaySop?: DailyReviewNextDaySopSummary;
  citations?: Array<{
    ref: string;
    sourceId?: string;
    kind?: string;
    label?: string;
    availableAt?: string;
    excerpt?: string;
    url?: string;
  }>;
  contradictionResponses?: Array<{
    id?: string;
    source?: 'deterministic_rule' | 'self_audit' | string;
    title?: string;
    bullEvidence?: string;
    bearEvidence?: string;
    downgradeThreshold?: string;
    response?: string;
  }>;
  [key: string]: any;
}










