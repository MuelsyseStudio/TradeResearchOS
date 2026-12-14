export type InvestorQaProvenanceLayer = 'rebuilt' | 'live_captured';

export interface InvestorQaVersionItem {
  qaId: string;
  versionNo: number;
  symbol: string;
  platform: string;
  question: string | null;
  answer: string | null;
  questionTimeIso: string | null;
  answerTimeIso: string | null;
  firstVisibleAt: string;
  contentSha256: string;
  provenanceLayer: InvestorQaProvenanceLayer;
}

interface LocalIntelStatus {
  available: boolean;
  reason: string | null;
  symbol: string | null;
  asOfDate: string | null;
  replayActive: boolean;
  error?: string;
}

export interface InvestorQaVersionsPayload extends LocalIntelStatus {
  cutoffIso: string | null;
  excludedRebuiltCount: number;
  items: InvestorQaVersionItem[];
}

export interface TickSessionBucket {
  bucket: 'open_call' | 'morning_open' | 'morning_late' | 'afternoon_early' | 'afternoon_close';
  label: string;
  tickCount: number;
  volume: number;
  amount: number;
  buyAmount: number;
  sellAmount: number;
  netFlow: number;
}

export interface TickCompletenessCheck {
  status: 'complete' | 'mismatch' | 'insufficient_coverage';
  tickAmount: number;
  dailyBarAmount: number | null;
  deviationPct: number | null;
}

export interface TickSummaryPayload extends LocalIntelStatus {
  tradeDate: string | null;
  source: 'ticks_duckdb' | 'ticks_parquet' | null;
  tickCount: number;
  totalVolume: number;
  totalAmount: number;
  buyAmount: number;
  sellAmount: number;
  neutralAmount: number;
  largeOrderThresholdYuan: number;
  largeOrderCount: number;
  largeBuyAmount: number;
  largeSellAmount: number;
  largeOrderNetFlow: number;
  sessionBuckets: TickSessionBucket[];
  completeness: TickCompletenessCheck;
}

export interface CompanyLocalIntelResponse {
  ok: boolean;
  symbol: string | null;
  asOfDate: string | null;
  replayActive: boolean;
  investorQaVersions: InvestorQaVersionsPayload;
  tickSummary: TickSummaryPayload;
}
