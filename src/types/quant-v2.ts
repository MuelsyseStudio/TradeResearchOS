export interface DataStatus {
  status: 'legacy_no_manifest' | 'input_consistent' | 'input_changed';
  addedSymbols?: string[]; removedSymbols?: string[];
  hasManifest: boolean; dataDigest?: string; changedSymbols: string[]; changedTables: string[];
}
export interface QualityFlag { code: string; severity: string; message: string; source: string }
export interface Verification {
  status: 'clean_sampled' | 'lookahead_detected' | 'uncovered_dependency' | 'non_deterministic_uncertain';
  cutoffs: string[]; dataQualityFlags: QualityFlag[];
  results: {cutoff_dt: string; divergentFields: string[]; maxAbsDiff: number; maxRelDiff: number}[];
  dependency?: {table: string; symbol?: string; freq?: string; detail: string};
}
export interface FieldChange {
  symbol?: string; date?: string; table: string; field?: string; oldValue?: unknown; newValue?: unknown; deltaPct?: number | null;
  row?: Record<string, unknown>; changeType?: "added" | "removed";
}
export interface EquityPoint { date: string; original: number | null; current: number | null; delta: number | null }
export interface ComparedTrade { date: string; symbol: string; side: string; shares: number; price: number; fee?: number }
export interface Comparison {
  comparisonId: string; mode: 'replay_original' | 'compare_current'; createdAt: string; exactMatch: boolean;
  firstDivergentDate: string | null; equityDiff: EquityPoint[];
  dataDiff: {totalChanges: number; preview: FieldChange[]; fieldChanges?: FieldChange[]; addedDates?: FieldChange[]; removedDates?: FieldChange[]};
  tradeDiff: {onlyInOriginal: ComparedTrade[]; onlyInCurrent: ComparedTrade[]; modified: {original: ComparedTrade; current: ComparedTrade}[]};
  metricsDiff: Record<string, {original: unknown; current: unknown; delta: number | null}>;
}
export interface PoolStats {blobCount: number; totalBytes: number; orphanCount: number; orphanBytes: number; deletedCount: number}
export type Verdict = 'improved' | 'flat' | 'regressed' | 'rejected_invalid';
export interface LedgerRound {roundId: string; roundNo: number; runId: string; verdict: Verdict; hypothesis: string; variableChanged: string; failureCategory?: string; notes?: string}
export interface StrategyFamily {
  strategyFamilyId: string; name: string; hypothesis: string; universeId: string; market: string; holdoutStartDate: string;
  status: 'active' | 'stopped' | 'unseal_reserved' | 'unsealed' | 'archived'; rounds: LedgerRound[]; stopRecommended: boolean;
  unsealReservation?: {runId: string; status: 'reserved' | 'completed' | 'failed'; error: string | null} | null;
  stopReasons: string[]; negativeKnowledge: LedgerRound[]; totalRounds: number; unsealHistory: {runId: string; passed: boolean} | null;
}
export interface CostSensitivityScenario {
  feeMultiplier: number;
  slippageBps: number;
  isBaselineMatch: boolean;
  effectiveCommissionRate: number;
  effectiveSellStampDuty: number;
  totalReturnPct: number | null;
  annualizedReturnPct: number | null;
  sharpeRatio: number | null;
  maxDrawdownPct: number | null;
  winRatePct: number | null;
  calmarRatio: number | null;
  tradeCount: number;
  totalFees: number;
  feeDragPct: number;
  returnDeltaPct: number | null;
}
export interface CostSensitivityResult {
  ok: boolean;
  runId: string;
  engineType: string;
  dataDigest: string;
  createdAt: string;
  baseline: {
    commissionRate: number;
    minCommission: number;
    buyStampDuty: number;
    sellStampDuty: number;
    slippageBps: number;
    totalReturnPct: number | null;
    annualizedReturnPct: number | null;
    sharpeRatio: number | null;
    maxDrawdownPct: number | null;
    tradeCount: number;
    totalFees: number;
    feeDragPct: number;
  };
  feeMultipliers: number[];
  slippageBpsList: number[];
  scenarioCount: number;
  scenarios: CostSensitivityScenario[];
  breakevenReturn: { status: string; label: string; brackets?: unknown[]; threshold?: { feeMultiplier: number; slippageBps: number } };
  breakevenSharpe: { status: string; label: string; brackets?: unknown[]; threshold?: { feeMultiplier: number; slippageBps: number } };
  robustness: { verdict: 'robust' | 'cost_sensitive' | 'fragile'; label: string; detail: string };
}
export interface KronosModelInfo {
  name: string;
  repoId: string;
  tokenizerRepoId: string;
  params: string;
  maxContext: number;
  approxMb: number;
  desc: string;
  cached: boolean;
  cacheDir: string;
}
export interface KronosStatus {
  ok: boolean;
  torchInstalled: boolean;
  torchVersion: string | null;
  cudaAvailable: boolean;
  device: string | null;
  gpuName: string | null;
  vramGb: number | null;
  pretrainCutoff: string;
  models: KronosModelInfo[];
}
export interface KronosForecastItem {
  symbol: string;
  name: string;
  asOfDate: string;
  lookbackUsed: number;
  lastClose: number;
  predictedEndClose: number;
  predictedReturnPct: number;
  predictedMeanReturnPct: number;
  forecastSeries: { date: string; open: number; high: number; low: number; close: number }[];
}
export interface KronosPredictResult {
  ok: boolean;
  modelName: string;
  device: string;
  predLen: number;
  lookback: number;
  deterministic: boolean;
  elapsedMs: number;
  generatedAt: string;
  pretrainCutoff: string;
  dataQualityFlags: QualityFlag[];
  items: KronosForecastItem[];
  skipped: { symbol: string; reason: string }[];
}
