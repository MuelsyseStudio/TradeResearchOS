/**
 * Phase 1 (Contract 3) standalone TypeScript contracts:
 * - Workspace-isolated immutable chart evidence snapshots (zero base64 persistence)
 * - Multi-volume backup export & streaming binary restore
 * - Alert-to-SessionTracker structured evidence & 4-timestamp replay
 */

export interface EvidencePriceLevelItem {
  code?: string;
  primaryLabel?: string;
  price: number;
  distPct?: number | null;
}

export interface EvidencePriceLevels {
  resistances?: EvidencePriceLevelItem[];
  supports?: EvidencePriceLevelItem[];
  poc?: number | null;
  turtleStop2N?: number | null;
  rewardRiskRatio?: number | null;
}

export interface EvidenceQuoteSnapshot {
  price?: number | null;
  pct?: number | null;
  currency?: string | null;
  ma5?: number | null;
  ma20?: number | null;
  ma5BiasPct?: number | null;
  rsi6?: number | null;
  rsi14?: number | null;
  macdHist?: number | null;
  volRatio5d?: number | null;
  atrPct?: number | null;
  trendRegime?: string | null;
  verified?: boolean | null;
}

export interface EvidenceSnapshotRecord {
  id: string;
  workspaceHash: string;
  contentSha256: string;
  createdAt: string;
  symbol: string;
  code: string;
  secid: string;
  name: string;
  market: string;
  timeframe: string;
  capturedAt: string;
  marketAsOf: string | null;
  adjustMode: string | null;
  dataSource: string | null;
  selectedQuestion: string | null;
  selectedAnswer: string | null;
  priceLevels: EvidencePriceLevels | Record<string, unknown> | null;
  quoteSnapshot: EvidenceQuoteSnapshot | Record<string, unknown> | null;
  imageSha256: string | null;
  imageBytes: number | null;
  imageMimeType: string | null;
  extraMeta?: Record<string, unknown> | null;
}

/**
 * Ingress-only POST payload: imageDataUrl / imageBase64 are decoded and stored as
 * deduplicated binary PNG blobs on the server; NEVER persisted into JSON/Markdown/drafts.
 */
export interface EvidenceSnapshotCreatePayload {
  symbol: string;
  code?: string;
  secid?: string;
  name?: string;
  market?: string;
  timeframe: string;
  capturedAt?: string;
  marketAsOf?: string | null;
  adjustMode?: string | null;
  dataSource?: string | null;
  selectedQuestion?: string | null;
  selectedAnswer?: string | null;
  priceLevels?: EvidencePriceLevels | Record<string, unknown> | null;
  quoteSnapshot?: EvidenceQuoteSnapshot | Record<string, unknown> | null;
  imageDataUrl?: string | null;
  imageBase64?: string | null;
  imageMimeType?: string | null;
  extraMeta?: Record<string, unknown> | null;
}

export interface EvidenceSnapshotCreateResponse {
  ok: true;
  snapshot: EvidenceSnapshotRecord;
  deduplicated: boolean;
  blobUrl: string | null;
}

export interface EvidenceSnapshotListResponse {
  ok: true;
  items: EvidenceSnapshotRecord[];
}

export interface EvidenceSnapshotIntegrity {
  ok: boolean;
  contentSha256Match: boolean;
  blobExists: boolean;
  blobSha256Match: boolean;
}

export interface EvidenceSnapshotGetResponse {
  ok: true;
  snapshot: EvidenceSnapshotRecord;
  integrity: EvidenceSnapshotIntegrity;
}

/**
 * Draft handoff summary carried from StockFullscreenModal -> AiJudgmentPanel.
 * Strictly zero base64 — thumbnails always load via `/api/evidence-snapshots/blobs/${imageSha256}`.
 */
export interface ChartDraftEvidenceContext {
  evidenceSnapshotId: string;
  contentSha256?: string | null;
  workspaceHash?: string | null;
  symbol: string;
  code: string;
  secid: string;
  name: string;
  market: string;
  timeframe: string;
  capturedAt: string;
  marketAsOf: string | null;
  adjustMode: string | null;
  dataSource: string | null;
  selectedQuestion: string | null;
  selectedAnswer: string | null;
  priceLevels: EvidencePriceLevels | Record<string, unknown> | null;
  quoteSnapshot: EvidenceQuoteSnapshot | Record<string, unknown> | null;
  imageSha256: string | null;
  imageBytes?: number | null;
  blobUrl: string | null;
}

export interface AttachedAlertEvidence {
  alertId: string;
  source: string;
  secid: string;
  code: string;
  name: string;
  market?: string | null;
  signalId?: string | null;
  signalLabel: string;
  timeframe?: string | null;
  barMode?: string | null;
  ruleCondition?: string | null;
  threshold?: number | string | null;
  triggerPrice?: number | null;
  triggerPct?: number | null;
  closePrice?: number | null;
  closeComparisonNote?: string | null;
  barTime: string | null;
  triggeredAt: string | null;
  recordedAt?: string | null;
  attachedAt?: string | null;
  visibleAt?: string | null;
  methodCardIds?: string[];
  userJudgmentNote?: string | null;
  taskId?: string | null;
  taskName?: string | null;
}

export interface QuickAnalyzeHandoffContext {
  evidenceSnapshotId?: string;
  evidenceSummary?: ChartDraftEvidenceContext | null;
  alertContext?: AttachedAlertEvidence | null;
}

export interface FullscreenStockOpenOptions {
  alertContext?: AttachedAlertEvidence | null;
}

export interface BackupVolumeItem {
  volumeIndex: number;
  fileName: string;
  byteLength: number;
  sha256: string;
  kind: string;
}

export interface BackupVolumeExportSession {
  ok: true;
  sessionId: string;
  backupBatchId: string;
  workspaceHash: string;
  totalVolumes: number;
  totalBytes: number;
  volumes: BackupVolumeItem[];
}

export interface BackupVolumeUploadResult {
  ok: true;
  uploadedCount: number;
  fileName: string;
  byteLength: number;
  sha256: string;
  volumeMeta?: Record<string, unknown> | null;
}

export interface MultiVolumeRestoreVolumePreview {
  volumeIndex: number;
  fileName: string;
  byteLength?: number;
  sha256?: string;
  sha256Verified?: boolean;
  kind?: string;
}

export interface MultiVolumeRestorePreview {
  token: string;
  workspace: string;
  workspaceHash?: string | null;
  targetWorkspaceHash?: string | null;
  workspaceMatch?: boolean;
  backupBatchId?: string | null;
  createdAt: string | null;
  kbMode: string;
  targetKbMode: string;
  totalVolumes?: number;
  uploadedVolumes?: number;
  volumes?: MultiVolumeRestoreVolumePreview[];
  sha256Verified?: boolean;
  counts?: {
    markdown?: number;
    kb?: number;
    state?: number;
    evidenceSnapshots?: number;
    evidenceBlobs?: number;
  };
  evidenceSnapshotsCount?: number;
  evidenceBlobsCount?: number;
  warnings?: string[];
  changes: Record<'add' | 'replace' | 'clear' | 'same', string[]>;
}

export interface MultiVolumeRestoreCommitResult {
  ok: boolean;
  preRestoreBackupId: string;
  restoredMarkdown: string[];
  restoredKb: string[];
  restoredState: string[];
  restoredEvidenceSnapshots?: string[] | number;
  restoredEvidenceBlobs?: string[] | number;
  skippedCount?: number;
  auditRecorded?: boolean;
  auditError?: string | null;
}

export interface AttachAlertToHypothesisPayload {
  date?: string;
  alertEvidence: AttachedAlertEvidence;
  userJudgmentNote?: string;
}

export interface AttachAlertAutoPayload {
  hypothesisId?: string;
  createNew?: boolean;
  date?: string;
  title?: string;
  fact?: string;
  source?: string;
  implication?: string;
  aShareTransmission?: string;
  compareBasket?: string[];
  benchmark?: string;
  falsifyCondition?: string;
  expiryNote?: string;
  alertEvidence: AttachedAlertEvidence;
  userJudgmentNote?: string;
}

export interface AttachAlertResponse {
  ok: true;
  hypothesis: Record<string, unknown>;
  hypothesisId?: string;
  created?: boolean;
  deduplicated?: boolean;
  update?: Record<string, unknown>;
}
