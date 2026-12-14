import type { AlertTriggerRecord } from '../types-v4';
import type {
  AttachAlertAutoPayload,
  AttachAlertResponse,
  AttachAlertToHypothesisPayload,
  AttachedAlertEvidence,
  BackupVolumeExportSession,
  BackupVolumeUploadResult,
  ChartDraftEvidenceContext,
  EvidencePriceLevels,
  EvidenceQuoteSnapshot,
  EvidenceSnapshotCreatePayload,
  EvidenceSnapshotCreateResponse,
  EvidenceSnapshotGetResponse,
  EvidenceSnapshotListResponse,
  EvidenceSnapshotRecord,
  MultiVolumeRestoreCommitResult,
  MultiVolumeRestorePreview,
} from '../types/phase1-evidence';

export interface CombinedTimeoutSignal {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
}

let clientReplayState: { isReplaying: boolean; asOfDate: string | null } = {
  isReplaying: false,
  asOfDate: null,
};

export function setClientReplayState(
  next: { isReplaying?: boolean; asOfDate?: string | null } | null | undefined
): void {
  const asOfDate = next?.asOfDate != null && String(next.asOfDate).trim() ? String(next.asOfDate).trim() : null;
  const isReplaying = Boolean(next?.isReplaying ?? asOfDate);
  clientReplayState = {
    isReplaying,
    asOfDate: isReplaying ? asOfDate : null,
  };
}

export function getClientReplayState(): { isReplaying: boolean; asOfDate: string | null } {
  return { ...clientReplayState };
}

export function getReplayRequestHeaders(): Record<string, string> {
  if (!clientReplayState.isReplaying) return {};
  return { 'X-SRW-Replaying': 'true', ...(clientReplayState.asOfDate ? { 'X-SRW-AsOf-Date': clientReplayState.asOfDate } : {}) };
}

let activeWorkspaceHeaderRoot = '';

export function setClientWorkspaceHeaderRoot(root: string | null | undefined): void {
  activeWorkspaceHeaderRoot = String(root || '').trim();
}

export function getWorkspaceHeaders(workspaceRoot?: string): Record<string, string> {
  const ws = String(workspaceRoot || activeWorkspaceHeaderRoot || '').trim();
  return ws ? { 'X-SRW-Workspace': encodeURIComponent(ws) } : {};
}

export function createCombinedTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal | null
): CombinedTimeoutSignal {
  let timedOut = false;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    const reason =
      typeof DOMException !== 'undefined'
        ? new DOMException('Request timeout', 'TimeoutError')
        : Object.assign(new Error('Request timeout'), { name: 'TimeoutError' });
    timeoutController.abort(reason);
  }, timeoutMs);

  const clearTimer = () => clearTimeout(timer);

  if (!externalSignal) {
    return {
      signal: timeoutController.signal,
      didTimeout: () => timedOut,
      cleanup: clearTimer,
    };
  }

  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === 'function') {
    const combined = anyFn([externalSignal, timeoutController.signal]);
    const onExternalAbort = () => clearTimer();
    if (externalSignal.aborted) {
      clearTimer();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    return {
      signal: combined,
      didTimeout: () => timedOut && !externalSignal.aborted,
      cleanup: () => {
        clearTimer();
        externalSignal.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  const fallbackController = new AbortController();
  const abortFallback = (reason?: unknown) => {
    if (!fallbackController.signal.aborted) {
      fallbackController.abort(reason);
    }
  };
  const onExternalAbort = () => {
    clearTimer();
    abortFallback(externalSignal.reason);
  };
  const onTimeoutAbort = () => {
    abortFallback(timeoutController.signal.reason);
  };
  if (externalSignal.aborted) {
    clearTimer();
    abortFallback(externalSignal.reason);
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    timeoutController.signal.addEventListener('abort', onTimeoutAbort, { once: true });
  }
  return {
    signal: fallbackController.signal,
    didTimeout: () => timedOut && !externalSignal.aborted,
    cleanup: () => {
      clearTimer();
      externalSignal.removeEventListener('abort', onExternalAbort);
      timeoutController.signal.removeEventListener('abort', onTimeoutAbort);
    },
  };
}

export async function parseSafeJsonResponse<T>(
  resp: Response,
  fallbackMsg = '请求失败',
  options?: { allowOkFalse?: boolean }
): Promise<T> {
  const rawText = await resp.text();
  let payload: any = {};
  if (rawText) {
    try {
      payload = JSON.parse(rawText);
    } catch {
      if (!resp.ok) {
        throw Object.assign(new Error(`${fallbackMsg} (HTTP ${resp.status})`), { status: resp.status });
      }
      throw Object.assign(new Error('本地数据服务返回格式异常，请检查本地服务运行状态后重试'), {
        status: resp.status,
      });
    }
  }
  const hasOkFalse =
    !options?.allowOkFalse &&
    payload &&
    typeof payload === 'object' &&
    'ok' in payload &&
    payload.ok === false;
  if (!resp.ok || hasOkFalse) {
    const errText =
      (payload && typeof payload === 'object' && (payload.error || payload.message)) ||
      `${fallbackMsg} (HTTP ${resp.status})`;
    const err = new Error(String(errText)) as Error & {
      status?: number;
      code?: string;
      details?: unknown;
      data?: unknown;
    };
    err.status = resp.status;
    if (payload && typeof payload === 'object') {
      if (typeof payload.code === 'string') err.code = payload.code;
      if ('details' in payload) err.details = payload.details;
      err.data = payload;
    }
    throw err;
  }
  return payload as T;
}

const PHASE1_DEFAULT_TIMEOUT_MS = 30_000;
const PHASE1_LONG_TIMEOUT_MS = 180_000;

function buildPhase1Headers(extra?: Record<string, string>): Record<string, string> {
  return {
    'X-SRW-Client': 'workbench',
    ...getWorkspaceHeaders(),
    ...getReplayRequestHeaders(),
    ...(extra || {}),
  };
}

async function fetchPhase1Json<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number },
  fallbackMsg: string
): Promise<T> {
  const { timeoutMs = PHASE1_DEFAULT_TIMEOUT_MS, headers, signal, ...rest } = options;
  const combined = createCombinedTimeoutSignal(timeoutMs, signal);
  try {
    const resp = await fetch(url, {
      ...rest,
      headers: buildPhase1Headers((headers as Record<string, string>) || undefined),
      signal: combined.signal,
    });
    return await parseSafeJsonResponse<T>(resp, fallbackMsg);
  } catch (err: any) {
    if (combined.didTimeout()) {
      throw new Error(`${fallbackMsg}：请求超时（>${Math.round(timeoutMs / 1000)}s）`);
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

/* ============================================================================
   1. Immutable Evidence Snapshot API
   ============================================================================ */

export function evidenceBlobUrl(imageSha256: string | null | undefined): string | null {
  const clean = String(imageSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return null;
  return `/api/evidence-snapshots/blobs/${clean}`;
}

export async function createEvidenceSnapshot(
  payload: EvidenceSnapshotCreatePayload
): Promise<EvidenceSnapshotCreateResponse> {
  return fetchPhase1Json<EvidenceSnapshotCreateResponse>(
    '/api/evidence-snapshots',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: PHASE1_LONG_TIMEOUT_MS,
    },
    '保存不可变看图证据快照失败'
  );
}

export async function listEvidenceSnapshots(params?: {
  symbol?: string;
  month?: string;
  limit?: number;
}): Promise<EvidenceSnapshotListResponse> {
  const qs = new URLSearchParams();
  if (params?.symbol) qs.set('symbol', params.symbol);
  if (params?.month) qs.set('month', params.month);
  if (params?.limit != null && Number.isFinite(params.limit)) qs.set('limit', String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return fetchPhase1Json<EvidenceSnapshotListResponse>(
    `/api/evidence-snapshots${suffix}`,
    { method: 'GET' },
    '查询看图证据快照列表失败'
  );
}

export async function getEvidenceSnapshot(id: string): Promise<EvidenceSnapshotGetResponse> {
  return fetchPhase1Json<EvidenceSnapshotGetResponse>(
    `/api/evidence-snapshots/${encodeURIComponent(id)}`,
    { method: 'GET' },
    '读取不可变看图证据快照失败'
  );
}

export function snapshotRecordToDraftContext(
  snapshot: EvidenceSnapshotRecord,
  blobUrlOverride?: string | null
): ChartDraftEvidenceContext {
  const resolvedBlobUrl = blobUrlOverride || evidenceBlobUrl(snapshot.imageSha256);
  return {
    evidenceSnapshotId: snapshot.id,
    contentSha256: snapshot.contentSha256 || null,
    workspaceHash: snapshot.workspaceHash || null,
    symbol: snapshot.symbol || snapshot.code || snapshot.secid,
    code: snapshot.code || '',
    secid: snapshot.secid || '',
    name: snapshot.name || '',
    market: snapshot.market || 'CN',
    timeframe: snapshot.timeframe || 'day',
    capturedAt: snapshot.capturedAt || snapshot.createdAt,
    marketAsOf: snapshot.marketAsOf ?? null,
    adjustMode: snapshot.adjustMode ?? null,
    dataSource: snapshot.dataSource ?? null,
    selectedQuestion: snapshot.selectedQuestion ?? null,
    selectedAnswer: snapshot.selectedAnswer ?? null,
    priceLevels: snapshot.priceLevels ?? null,
    quoteSnapshot: snapshot.quoteSnapshot ?? null,
    imageSha256: snapshot.imageSha256 ?? null,
    imageBytes: snapshot.imageBytes ?? null,
    blobUrl: resolvedBlobUrl,
  };
}

export function formatAlertSourceLabel(source: string | null | undefined): string {
  const s = String(source || '').trim();
  if (s === 'live') return '信号矩阵·实时';
  if (s === 'post_close') return '信号矩阵·盘后';
  if (s === 'price_alert') return '价格画线预警';
  if (s === 'technical_rule') return '技术规则预警';
  if (s === 'anomaly_redline') return '异动红线预警';
  if (s === 'replay') return '历史回放预警';
  return s || '预警信号';
}

export function formatAlertConditionSummary(alert: {
  ruleCondition?: string | null;
  threshold?: number | string | null;
}): string {
  const cond = String(alert.ruleCondition || '').trim();
  const hasThr = alert.threshold !== null && alert.threshold !== undefined && String(alert.threshold).trim() !== '';
  if (cond && hasThr) {
    return cond.includes(String(alert.threshold)) ? cond : `${cond} (阈值 ${alert.threshold})`;
  }
  if (cond) return cond;
  if (hasThr) return `阈值 ${alert.threshold}`;
  return '';
}

/**
 * Formats attached immutable evidence and/or alert context into a concise plain-text
 * facts block (zero base64!) suitable for editable drafts and LLM prompt grounding.
 */
export function buildAttachedEvidenceFactsText(
  evidence: ChartDraftEvidenceContext | null | undefined,
  alert: AttachedAlertEvidence | null | undefined
): string {
  const blocks: string[] = [];

  if (evidence) {
    const lines: string[] = [
      `【不可变看图证据快照】`,
      `- 证据编号：${evidence.evidenceSnapshotId}`,
      `- 标的 / 周期：${evidence.name || evidence.symbol} (${evidence.symbol || evidence.code}) · ${evidence.timeframe}`,
      `- 截取时间：${evidence.capturedAt}${evidence.marketAsOf ? ` · 行情时点：${evidence.marketAsOf}` : ''}`,
      `- 口径 / 来源：复权=${evidence.adjustMode || '默认'} · 数据源=${evidence.dataSource || '未知'}${evidence.imageSha256 ? ` · 图象SHA256=${evidence.imageSha256.slice(0, 16)}` : ''}`,
    ];
    const q = evidence.quoteSnapshot as EvidenceQuoteSnapshot | null;
    if (q && typeof q === 'object' && (q.price != null || q.pct != null)) {
      const pctTxt = typeof q.pct === 'number' && Number.isFinite(q.pct) ? `${q.pct >= 0 ? '+' : ''}${q.pct.toFixed(2)}%` : '—';
      lines.push(
        `- 报价快照：价=${q.price ?? '—'} (${pctTxt})${q.trendRegime ? ` · 趋势=${q.trendRegime}` : ''}${q.ma5 != null || q.ma20 != null ? ` · MA5/20=${q.ma5 ?? '-'}/${q.ma20 ?? '-'}` : ''}`
      );
    }
    const lv = evidence.priceLevels as EvidencePriceLevels | null;
    if (lv && typeof lv === 'object') {
      const r1 = Array.isArray(lv.resistances) && lv.resistances[0] ? `R1=${lv.resistances[0].price}` : null;
      const s1 = Array.isArray(lv.supports) && lv.supports[0] ? `S1=${lv.supports[0].price}` : null;
      const poc = lv.poc != null ? `POC=${lv.poc}` : null;
      const stop2N = lv.turtleStop2N != null ? `2N止损=${lv.turtleStop2N}` : null;
      const levelParts = [r1, s1, poc, stop2N].filter(Boolean);
      if (levelParts.length) lines.push(`- 关键点位：${levelParts.join(' · ')}`);
    }
    if (evidence.selectedQuestion) {
      lines.push(`- 选定看图提问：${evidence.selectedQuestion.trim()}`);
    }
    if (evidence.selectedAnswer) {
      const trimmedAns = evidence.selectedAnswer.trim();
      const clipped = trimmedAns.length > 1200 ? `${trimmedAns.slice(0, 1200)}…` : trimmedAns;
      lines.push(`- 选定识图解读摘要：\n${clipped}`);
    }
    blocks.push(lines.join('\n'));
  }

  if (alert) {
    const condTxt = formatAlertConditionSummary(alert);
    const pctTxt =
      typeof alert.triggerPct === 'number' && Number.isFinite(alert.triggerPct)
        ? `${alert.triggerPct >= 0 ? '+' : ''}${alert.triggerPct.toFixed(2)}%`
        : '—';
    const lines: string[] = [
      `【带入的盘中预警事实】`,
      `- 预警编号：${alert.alertId} · 来源：${formatAlertSourceLabel(alert.source)}`,
      `- 标的 / 信号：${alert.name} (${alert.code || alert.secid}) · ${alert.signalLabel}`,
      ...(condTxt ? [`- 规则条件 / 阈值：${condTxt}`] : []),
      `- 触发价 / 涨幅：${alert.triggerPrice ?? '—'} (${pctTxt})`,
      `- 四时间戳：行情barTime=${alert.barTime || '—'} · 触发triggeredAt=${alert.triggeredAt || '—'}${alert.recordedAt || alert.attachedAt ? ` · 附入recordedAt=${alert.recordedAt || alert.attachedAt}` : ''}${alert.visibleAt ? ` · 可见visibleAt=${alert.visibleAt}` : ''}`,
      ...(alert.userJudgmentNote ? [`- 人工附注：${alert.userJudgmentNote}`] : []),
    ];
    blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n');
}

/* ============================================================================
   2. Multi-Volume Backup Export & Streaming Binary Restore API
   ============================================================================ */

export async function createBackupVolumeExportSession(): Promise<BackupVolumeExportSession> {
  return fetchPhase1Json<BackupVolumeExportSession>(
    '/api/backups/volumes/export-session',
    { method: 'POST', timeoutMs: PHASE1_LONG_TIMEOUT_MS },
    '创建分卷备份导出会话失败'
  );
}

export async function downloadBackupVolumeBlob(
  sessionId: string,
  volumeIndex: number
): Promise<{ blob: Blob; fileName: string | null }> {
  const combined = createCombinedTimeoutSignal(PHASE1_LONG_TIMEOUT_MS);
  try {
    const resp = await fetch(
      `/api/backups/volumes/export-session/${encodeURIComponent(sessionId)}/${encodeURIComponent(String(volumeIndex))}`,
      { headers: buildPhase1Headers(), signal: combined.signal }
    );
    if (!resp.ok) {
      await parseSafeJsonResponse(resp, `下载第 ${volumeIndex} 卷备份失败`);
    }
    const disp = resp.headers.get('content-disposition') || '';
    const match = disp.match(/filename\*?=(?:UTF-8''|")?([^";\r\n]+)"?/i);
    const fileName = match?.[1] ? decodeURIComponent(match[1].replace(/^"|"$/g, '')) : null;
    const blob = await resp.blob();
    return { blob, fileName };
  } catch (err: any) {
    if (combined.didTimeout()) {
      throw new Error(`下载第 ${volumeIndex} 卷备份失败：请求超时`);
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

export async function createBackupVolumeRestoreSession(): Promise<{ ok: true; sessionId: string }> {
  return fetchPhase1Json<{ ok: true; sessionId: string }>(
    '/api/backups/volumes/restore-session',
    { method: 'POST', timeoutMs: PHASE1_DEFAULT_TIMEOUT_MS },
    '创建分卷恢复会话失败'
  );
}

export async function uploadBackupVolumeFile(
  sessionId: string,
  file: File | Blob,
  fileName: string
): Promise<BackupVolumeUploadResult> {
  return fetchPhase1Json<BackupVolumeUploadResult>(
    `/api/backups/volumes/restore-session/${encodeURIComponent(sessionId)}/upload`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-SRW-File-Name': encodeURIComponent(fileName),
      },
      body: file,
      timeoutMs: PHASE1_LONG_TIMEOUT_MS,
    },
    `上传备份分卷 ${fileName} 失败`
  );
}

export async function previewBackupVolumeRestore(
  sessionId: string
): Promise<{ ok: true; preview: MultiVolumeRestorePreview }> {
  return fetchPhase1Json<{ ok: true; preview: MultiVolumeRestorePreview }>(
    `/api/backups/volumes/restore-session/${encodeURIComponent(sessionId)}/preview`,
    { method: 'POST', timeoutMs: PHASE1_LONG_TIMEOUT_MS },
    '分卷备份完整性预检失败'
  );
}

export async function commitBackupVolumeRestore(
  sessionId: string,
  expectedToken: string
): Promise<MultiVolumeRestoreCommitResult> {
  return fetchPhase1Json<MultiVolumeRestoreCommitResult>(
    `/api/backups/volumes/restore-session/${encodeURIComponent(sessionId)}/commit`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SRW-Local-Confirm': 'backup-zip-restore',
      },
      body: JSON.stringify({ expectedToken }),
      timeoutMs: PHASE1_LONG_TIMEOUT_MS,
    },
    '执行分卷安全恢复失败'
  );
}

export async function deleteBackupVolumeRestoreSession(sessionId: string): Promise<void> {
  const combined = createCombinedTimeoutSignal(15_000);
  try {
    await fetch(`/api/backups/volumes/restore-session/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: buildPhase1Headers(),
      signal: combined.signal,
    });
  } catch {
    // Best-effort cleanup of staging directory.
  } finally {
    combined.cleanup();
  }
}

export interface BackupRecoveryStatusPayload {
  ok: boolean;
  degraded: boolean;
  recovered?: boolean;
  txId?: string | null;
  preRestoreBackupId?: string | null;
  recovery?: {
    degraded: boolean;
    state: string;
    txId?: string | null;
    preRestoreBackupId?: string | null;
    rollbackStatus?: string | null;
    error?: string | null;
  };
}

export async function getBackupRecoveryStatus(): Promise<BackupRecoveryStatusPayload> {
  return fetchPhase1Json<BackupRecoveryStatusPayload>(
    '/api/backups/volumes/recovery-status',
    { method: 'GET' },
    '查询备份恢复保护状态失败'
  );
}

export async function retryBackupRecovery(
  mode: 'retry_rollback' | 'restore_pre_backup' = 'retry_rollback'
): Promise<BackupRecoveryStatusPayload> {
  return fetchPhase1Json<BackupRecoveryStatusPayload>(
    '/api/backups/volumes/recovery-retry',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SRW-Local-Confirm': 'backup-recovery-retry',
      },
      body: JSON.stringify({ mode }),
      timeoutMs: PHASE1_LONG_TIMEOUT_MS,
    },
    '执行备份回滚恢复重试失败'
  );
}

/* ============================================================================
   3. SessionTracker Alert Attachment API
   ============================================================================ */

export async function attachAlertToHypothesis(
  hypothesisId: string,
  payload: AttachAlertToHypothesisPayload
): Promise<AttachAlertResponse> {
  return fetchPhase1Json<AttachAlertResponse>(
    `/api/session-tracker/hypotheses/${encodeURIComponent(hypothesisId)}/attach-alert`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    '将预警附入指定预案失败'
  );
}

export async function attachAlertToSessionTracker(
  payload: AttachAlertAutoPayload
): Promise<AttachAlertResponse> {
  return fetchPhase1Json<AttachAlertResponse>(
    '/api/session-tracker/attach-alert',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    '将预警附入今日预案失败'
  );
}

export function alertTriggerRecordToEvidence(
  rec: AlertTriggerRecord & {
    ruleCondition?: string | null;
    threshold?: number | string | null;
    closePrice?: number | null;
    reason?: string | null;
    note?: string | null;
  }
): AttachedAlertEvidence {
  return {
    alertId: rec.id,
    source: rec.source || 'live',
    secid: rec.secid,
    code: rec.code,
    name: rec.name,
    market: rec.market,
    signalId: rec.signalId,
    signalLabel: rec.signalLabel,
    timeframe: rec.timeframe,
    barMode: rec.barMode,
    ruleCondition: rec.ruleCondition ?? rec.reason ?? rec.note ?? null,
    threshold: rec.threshold ?? null,
    triggerPrice: rec.triggerPrice ?? null,
    triggerPct: rec.triggerPct ?? null,
    closePrice: rec.closePrice ?? null,
    barTime: rec.barTime || null,
    triggeredAt: rec.triggeredAt || null,
    methodCardIds: Array.isArray(rec.methodCardIds) ? rec.methodCardIds : [],
    taskId: rec.taskId ?? null,
    taskName: rec.taskName ?? null,
  };
}
