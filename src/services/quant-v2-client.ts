import { createCombinedTimeoutSignal, getWorkspaceHeaders, parseSafeJsonResponse } from '../api';
import type {Comparison, CostSensitivityResult, DataStatus, KronosPredictResult, KronosStatus, PoolStats, StrategyFamily, Verification} from '../types/quant-v2';

const QUANT_V2_TIMEOUT_MS = 180_000;

async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const combined = createCombinedTimeoutSignal(QUANT_V2_TIMEOUT_MS, signal);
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
      throw new Error(`量化请求超时（>${Math.round(QUANT_V2_TIMEOUT_MS / 1000)}s），请检查本地量化引擎状态`);
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}
const run = (id: string) => 'backtest/' + encodeURIComponent(id) + '/';
const families = 'iteration-ledger/families';
const family = (id: string) => families + '/' + encodeURIComponent(id);
export const quantV2 = {
  status: (id: string) => request<DataStatus>(run(id) + 'data-status'),
  replay: (id: string) => request<Comparison>(run(id) + 'replay', {}),
  compare: (id: string) => request<Comparison>(run(id) + 'compare-current', {}),
  comparisons: (id: string) => request<{comparisons: Comparison[]}>(run(id) + 'comparisons'),
  fullDiff: (id: string, cmp: string) => request<{dataDiff: Comparison['dataDiff']}>(run(id) + 'comparisons?comparisonId=' + encodeURIComponent(cmp)),
  promote: (id: string, cmp: string) => request<{newRunId: string}>(run(id) + 'comparisons/' + encodeURIComponent(cmp) + '/promote', {}),
  verify: (id: string) => request<Verification>(run(id) + 'verify-lookahead', {}),
  costSensitivity: (id: string, body?: { feeMultipliers?: number[]; slippageBps?: number[] }) =>
    request<CostSensitivityResult>(run(id) + 'cost-sensitivity', body || {}),
  kronosStatus: () => request<KronosStatus>('kronos/status'),
  kronosPredict: (body: { symbols: string[]; market?: string; modelName?: string; lookback?: number; predLen?: number; asOfDate?: string; autoDownload?: boolean }) =>
    request<KronosPredictResult>('kronos/predict', body),
  stats: () => request<PoolStats>('snapshots/stats'),
  gc: (dryRun: boolean) => request<PoolStats>('snapshots/gc', {dryRun}),
  families: () => request<{families: StrategyFamily[]}>(families),
  family: (id: string) => request<{family: StrategyFamily}>(family(id)),
  create: (body: Pick<StrategyFamily,'name'|'hypothesis'|'market'|'universeId'|'holdoutStartDate'>) => request<{family: StrategyFamily}>(families,body),
  round: (id: string, body: object) => request<{family: StrategyFamily}>(family(id) + '/rounds',body),
  unseal: (id: string, body: object) => request<{family: StrategyFamily}>(family(id) + '/unseal',body),
  validate: (startDate: string,endDate: string,holdoutStartDate: string) => request<{ok: boolean}>('iteration-ledger/validate-window',{startDate,endDate,holdoutStartDate}),
};
