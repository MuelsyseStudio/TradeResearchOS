import { createCombinedTimeoutSignal, getWorkspaceHeaders, parseSafeJsonResponse } from '../api';
import type { FactorFamily, FrozenBatch, FrozenDetail, FrozenMaturity, PilotResult, SourceLayer } from '../types/phase2-quant';

const PHASE2_QUANT_TIMEOUT_MS = 180_000;

async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const combined = createCombinedTimeoutSignal(PHASE2_QUANT_TIMEOUT_MS, signal);
  try {
    const response = await fetch('/api/quant/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'X-SRW-Client': 'workbench',
        ...getWorkspaceHeaders(),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: combined.signal,
    });
    return await parseSafeJsonResponse<T>(response, '量化请求失败');
  } catch (err: any) {
    if (combined.didTimeout()) {
      throw new Error(`量化请求超时（>${Math.round(PHASE2_QUANT_TIMEOUT_MS / 1000)}s），请检查本地量化引擎状态`);
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

const root = 'frozen-rankings';
export const phase2Quant = {
  family: (spec: object) => request<FactorFamily>('factor-orthogonality', spec),
  pilot: (spec: object) => request<PilotResult>('factor-pilot/mom20-breakout20', spec),
  freeze: (spec: object) => request<{ frozenBatch: FrozenBatch }>(root + '/freeze', spec),
  list: (layer: SourceLayer) => request<{ batches: FrozenBatch[] }>(`${root}?sourceLayer=${encodeURIComponent(layer)}`),
  get: (batch: FrozenBatch) =>
    request<FrozenDetail>(
      `${root}/${encodeURIComponent(batch.freezeBatchId)}?sourceLayer=${encodeURIComponent(batch.sourceLayer)}`
    ),
  backfill: (batch: FrozenBatch, horizonDays: number) =>
    request<FrozenMaturity>(`${root}/${encodeURIComponent(batch.freezeBatchId)}/backfill`, {
      sourceLayer: batch.sourceLayer,
      signalDate: batch.signalDate,
      ruleVersion: batch.ruleVersion,
      horizonDays,
    }),
};
