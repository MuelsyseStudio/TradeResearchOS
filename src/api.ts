import type { ShadowObservationResponse } from './types/marketShadow';
import type { HlgSource, HlgGraph, HlgEvidence } from './types/hlgGraph';
import type { RoleProvidersConfig } from './types/phase2-watchlist';
import type {
  AiIngestionResult,
  AiProvider,
  AiSafeConfig,
  AppProfileResponse,
  AuditReport,
  AutoReviewResult,
  BackgroundJobDetail,
  BackgroundJobSummary,
  BacktestResultFull,
  BacktestRunSummary,
  BackupManifest,
  BotNotificationItem,
  BotWatchFullState,
  BottomDiagnosticsResponse,
  BrandProfile,
  BrandStateResponse,
  CatalystPoolResponse,
  CatalystValuationEstimateRequest,
  CatalystValuationEstimateResult,
  ChartDrawing,
  ContradictionAuditResponse,
  CrossMarketPairConfig,
  DailyKlinePoint,
  DailyReviewStructuredSidecar,
  DataSourceChannelId,
  DataSourceConfigResponse,
  EntitlementsSnapshot,
  EveningBoardResponse,
  EveningEventCard,
  EvidenceCheckResult,
  EvidenceRecord,
  ExecutionSlotStateResponse,
  ExportBriefHtmlRequest,
  ExportBriefHtmlResponse,
  ExtractedDoc,
  PdfVisionPageResult,
  VisionCapabilityInfo,
  GlobalMarketsOverviewResponse,
  IntelHubConfig,
  IntelHubOverviewResponse,
  IntelRawItem,
  IntelRoute,
  IntelZsxqGroupConfig,
  JudgmentTrackerResponse,
  KbCardTimelineResponse,
  KbSearchResponse,
  KbStaleReport,
  KbTopicView,
  KlineTimeframe,
  LicenseStatusInfo,
  MarketPacket,
  MarketTempIndexAnalysisResponse,
  MarketTempConfirmedCard,
  MarketTempSectorHeatItem,
  MarketTempMarket,
  MarketTempOverviewResponse,
  IntradayTemperatureSnapshot,
  MarketTempRegimeOverride,
  MarketTempSummaryResponse,
  MiniQmtProbeResult,
  MutationPreview,
  PeriodicAiReport,
  PeriodicSummary,
  PreflightReport,
  QuantDataSummary,
  QuantUniverseDayCoverage,
  QuantFactorDef,
  QuantFactorIcResponse,
  QuantPanelRequest,
  QuantPrivateFundTemplate,
  QuantScreenerRequest,
  QuantScreenerResponse,
  QuantUniverseSyncRequest,
  QuantWalkForwardResult,
  QuantAccelMode,
  QuantBenchmarkResult,
  QuantEnvStatus,
  QuantHardwareCapabilities,
  QuantWorkerStatus,
  QuantStrategyItem,
  ReconcileItem,
  ReconcileReport,
  RegulatoryWatchItem,
  RuleCardDriftAudit,
  SchedulerConfig,
  SchedulerStatusResponse,
  SecurityDetailData,
  SecuritySearchItem,
  SentimentNodeEntry,
  SlimeBotConfig,
  SlimeBotMessage,
  SlimeBotStateResponse,
  SlimeMiniTickerData,
  StockOrderBookResponse,
  StockResearchPacket,
  StockSnapshot,
  SymbolTradeMarkers,
  TechnicalAlertRule,
  TechnicalAnalysisResponse,
  TechnicalMetricOption,
  TechnicalRadarResponse,
  ThreeChannelVetoAuditResponse,
  TradeAnchorsResponse,
  TradeLedgerAnalytics,
  TradeRecord,
  VaultScanResponse,
  VetoLedgerItem,
  WatchlistItem,
  WatchlistLiveResponse,
  CitationVerificationRecord,
  CitationVerificationStatus,
  ExtractMode,
  SlimeBotPageContext,
  WechatBridgeStatus,
  WorkspaceCardDetailResponse,
  WorkspaceData,
  WorkspaceHydratableKind,
  WorkspaceLoadMode,
  WorkspaceProfileInfo,
} from './types';
import {
  createCombinedTimeoutSignal,
  getWorkspaceHeaders,
  getReplayRequestHeaders,
  parseSafeJsonResponse,
  setClientWorkspaceHeaderRoot,
  type CombinedTimeoutSignal,
} from './services/phase1-client';

export {
  createCombinedTimeoutSignal,
  getWorkspaceHeaders,
  parseSafeJsonResponse,
  type CombinedTimeoutSignal,
};

async function requestQuantWalkForwardArchive<T>(url: string, signal?: AbortSignal): Promise<T> {
  const combined = createCombinedTimeoutSignal(8000, signal);
  try {
    const response = await fetch(url, {
      headers: {
        'X-SRW-Client': 'workbench',
        ...getWorkspaceHeaders(),
      },
      signal: combined.signal,
    });
    return await parseSafeJsonResponse<T>(response, '请求失败');
  } catch (err: any) {
    if (combined.didTimeout()) {
      throw new Error('请求超时（>8s），请检查本地服务状态');
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

const LONG_TIMEOUT_URL_RE =
  /\/api\/(ai\/|anchors\/verify|company\/|quant\/|backups\/|ingest\/|audio\/|intel\/|bot\/chat|trades\/parse-ai|periodic-review\/ai|brand\/ai-stylize|technical\/extract-from-cards|reports\/|vault\/|kb\/(topics\/synthesize|migrate-from-v1|export-monolith))/;

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const mergedHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-SRW-Client': 'workbench',
    ...((options?.headers as Record<string, string>) || {}),
    ...(options?.method && options.method !== 'GET' ? getReplayRequestHeaders() : {}),
  };
  const timeoutMs =
    url === '/api/bot/chat'
      ? 900_000
      : LONG_TIMEOUT_URL_RE.test(url)
      ? 180000
      : url.startsWith('/api/market-temp/')
      ? 60000
      : 25000;
  const combined = createCombinedTimeoutSignal(timeoutMs, options?.signal);
  try {
    const resp = await fetch(url, {
      ...options,
      headers: mergedHeaders,
      signal: combined.signal,
    });
    const rawText = await resp.text();
    let data: any = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        if (!resp.ok) {
          throw new Error(`本地数据服务响应异常（状态码 ${resp.status}），请稍后重试`);
        }
        throw new Error('本地数据服务返回格式异常，请检查本地服务运行状态后重试');
      }
    }
    // Heartbeats commit the response headers. Treat a late chat failure the
    // same way as an early HTTP error. Never retry an action implicitly.
    const lateStatus = url === '/api/bot/chat' && resp.ok && data?.ok === false &&
      Number.isInteger(data.chatErrorStatus) && data.chatErrorStatus >= 400 && data.chatErrorStatus < 600
      ? Number(data.chatErrorStatus) : 0;
    const status = lateStatus || resp.status;
    if (!resp.ok || lateStatus) {
      if (status === 402 && data?.code === 'UPGRADE_REQUIRED' && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('srw-upgrade-required', { detail: data }));
      }
      if (
        status === 401 &&
        (data?.code === 'XUEQIU_NOT_CONFIGURED' || data?.code === 'XUEQIU_SESSION_EXPIRED') &&
        typeof window !== 'undefined'
      ) {
        window.dispatchEvent(
          new CustomEvent('srw-xueqiu-auth-required', {
            detail: {
              code: data.code,
              sessionExpired: Boolean(data.sessionExpired),
              message: data.error || data.message || '',
              url,
              autoLaunch: true,
            },
          })
        );
      }
      throw Object.assign(new Error(data.message || data.error || `请求失败 (${status})`), { status });
    }
    if (url === '/api/bot/chat' && (data?.ok !== true || !data.state || !data.message ||
        typeof data.message.content !== 'string' || !data.message.content.trim())) {
      throw new Error('本轮未收到完整答复，请先核对会话和操作记录。');
    }
    return data as T;
  } catch (err: any) {
    if (combined.didTimeout()) {
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s），请检查本地服务或上游网络状态`);
    }
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      if (options?.signal?.aborted) {
        throw err;
      }
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s），请检查本地服务或上游网络状态`);
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

let activeClientWorkspaceRoot = '';

const MARKET_TEMP_OVERVIEW_CACHE_TTL_MS = 20_000;
const marketTempOverviewCache = new Map<string, { expiresAt: number; data: MarketTempOverviewResponse }>();
const marketTempOverviewInflight = new Map<string, Promise<MarketTempOverviewResponse>>();

const sharedReadCache = new Map<string, { expiresAt: number; data: any }>();
const sharedReadInflight = new Map<string, Promise<any>>();

function requestSingleflightTtl<T>(
  cacheKey: string,
  ttlMs: number,
  fetcher: () => Promise<T>,
  force = false
): Promise<T> {
  const fullKey = `${activeClientWorkspaceRoot.toLowerCase()}|${cacheKey}`;
  const now = Date.now();
  if (!force) {
    const cached = sharedReadCache.get(fullKey);
    if (cached && cached.expiresAt > now) {
      return Promise.resolve(cached.data as T);
    }
    const pending = sharedReadInflight.get(fullKey);
    if (pending) return pending as Promise<T>;
  }
  const req = fetcher()
    .then((data) => {
      sharedReadCache.set(fullKey, { expiresAt: Date.now() + ttlMs, data });
      return data;
    })
    .finally(() => {
      if (sharedReadInflight.get(fullKey) === req) {
        sharedReadInflight.delete(fullKey);
      }
    });
  sharedReadInflight.set(fullKey, req);
  return req;
}

const WORKSPACE_DETAIL_CACHE_MAX = 1024;
const workspaceCardDetailCache = new Map<string, WorkspaceCardDetailResponse>();
const workspaceCardDetailInflight = new Map<string, Promise<WorkspaceCardDetailResponse>>();
let cachedDetailWorkspaceEpoch = -1;

export function clearWorkspaceDetailCache(nextEpoch?: number): void {
  if (typeof nextEpoch === 'number') {
    if (cachedDetailWorkspaceEpoch !== -1 && cachedDetailWorkspaceEpoch !== nextEpoch) {
      workspaceCardDetailCache.clear();
      workspaceCardDetailInflight.clear();
    }
    cachedDetailWorkspaceEpoch = nextEpoch;
    return;
  }
  workspaceCardDetailCache.clear();
  workspaceCardDetailInflight.clear();
  cachedDetailWorkspaceEpoch = -1;
}

export function clearSharedApiCaches(): void {
  sharedReadCache.clear();
  marketTempOverviewCache.clear();
  clearWorkspaceDetailCache();
}

export interface WorkspaceSearchHit {
  id: string;
  legacyId?: string;
  kind: 'methodology' | 'cognition' | 'conflict' | 'judgment' | 'dailyReview' | 'backfill' | string;
  title: string;
  snippet: string;
  score: number;
  matchSource?: string;
  status?: string;
  credibilityScore?: number | null;
  evidenceGrades?: string[];
  tickers?: string[];
  anchorId?: string;
}

export interface WorkspaceSearchResponse {
  ok: boolean;
  query: string;
  elapsedMs: number;
  workspaceEpoch?: number;
  kbMode?: string;
  results: WorkspaceSearchHit[];
}

export interface QuantParamSweepRow {
  comboId: number | string;
  params: Record<string, any>;
  sharpe?: number | null;
  sharpeRatio?: number | null;
  totalReturnPct?: number | null;
  annualizedReturnPct?: number | null;
  maxDrawdownPct?: number | null;
  calmar?: number | null;
  calmarRatio?: number | null;
  sortinoRatio?: number | null;
  winRatePct?: number | null;
  tradeCount?: number | null;
  annualTurnoverRatio?: number | null;
  finalEquity?: number | null;
  metrics?: Record<string, any>;
}

export interface QuantParamSweepRequest extends Record<string, any> {
  paramGrid: Record<string, any[]> | Array<Record<string, any>>;
  sortBy?: string;
  topN?: number;
  maxCombos?: number;
  minTrades?: number;
  maxDrawdownPct?: number;
}

export interface QuantParamSweepResponse {
  ok: boolean;
  elapsedMs: number;
  engine?: string;
  totalCombos: number;
  completedCombos: number;
  skippedByConstraint?: number;
  filteredOut?: number;
  sortBy?: string;
  axisKeys?: string[];
  bestParams?: Record<string, any> | null;
  bestMetrics?: Record<string, any> | null;
  rows: QuantParamSweepRow[];
  meta?: Record<string, any>;
  error?: string;
}

export function setClientWorkspaceRoot(root: string | null | undefined) {
  const next = String(root || '').trim();
  setClientWorkspaceHeaderRoot(next);
  if (next !== activeClientWorkspaceRoot) {
    activeClientWorkspaceRoot = next;
    clearSharedApiCaches();
  }
}

export function getClientWorkspaceRoot(): string {
  return activeClientWorkspaceRoot;
}

function normalizeHydratableKind(kind: WorkspaceHydratableKind | 'daily'): WorkspaceHydratableKind {
  return kind === 'daily' ? 'dailyReview' : kind;
}

function buildWorkspaceDetailKey(kind: WorkspaceHydratableKind, id: string, epoch: number): string {
  return `${activeClientWorkspaceRoot.toLowerCase()}|${epoch}|${kind}:${String(id || '').trim()}`;
}

function rememberWorkspaceDetail(key: string, value: WorkspaceCardDetailResponse): void {
  if (!workspaceCardDetailCache.has(key) && workspaceCardDetailCache.size >= WORKSPACE_DETAIL_CACHE_MAX) {
    const oldestKey = workspaceCardDetailCache.keys().next().value;
    if (oldestKey !== undefined) {
      workspaceCardDetailCache.delete(oldestKey);
    }
  }
  workspaceCardDetailCache.set(key, value);
}

export function hydrateWorkspaceCardDetail(
  kindInput: WorkspaceHydratableKind | 'daily',
  idInput: string,
  options?: { workspaceEpoch?: number; force?: boolean }
): Promise<WorkspaceCardDetailResponse> {
  const kind = normalizeHydratableKind(kindInput);
  const rawId = String(idInput || '').trim();
  if (!rawId) {
    return Promise.reject(new Error('Missing entity id for workspace detail hydration'));
  }
  if (typeof options?.workspaceEpoch === 'number') {
    clearWorkspaceDetailCache(options.workspaceEpoch);
  }
  const effectiveEpoch =
    typeof options?.workspaceEpoch === 'number' ? options.workspaceEpoch : cachedDetailWorkspaceEpoch;
  const cacheKey = buildWorkspaceDetailKey(kind, rawId, effectiveEpoch);

  if (!options?.force) {
    const hit = workspaceCardDetailCache.get(cacheKey);
    if (hit) return Promise.resolve(hit);
    const pending = workspaceCardDetailInflight.get(cacheKey);
    if (pending) return pending;
  }

  const req = api
    .getWorkspaceCard(kind, rawId)
    .then((detail) => {
      if (detail?.ok) {
        const respEpoch =
          typeof detail.workspaceEpoch === 'number' ? detail.workspaceEpoch : effectiveEpoch;
        if (typeof detail.workspaceEpoch === 'number') {
          clearWorkspaceDetailCache(detail.workspaceEpoch);
        }
        rememberWorkspaceDetail(buildWorkspaceDetailKey(kind, rawId, respEpoch), detail);
        if (detail.id && detail.id !== rawId) {
          rememberWorkspaceDetail(buildWorkspaceDetailKey(kind, String(detail.id), respEpoch), detail);
        }
      }
      return detail;
    })
    .finally(() => {
      if (workspaceCardDetailInflight.get(cacheKey) === req) {
        workspaceCardDetailInflight.delete(cacheKey);
      }
    });

  workspaceCardDetailInflight.set(cacheKey, req);
  return req;
}

export function mergeHydratedEntityIntoWorkspace(
  prev: WorkspaceData | null,
  detail: WorkspaceCardDetailResponse | null | undefined
): WorkspaceData | null {
  if (!prev || !detail || !detail.ok) return prev;
  if (
    typeof prev.workspaceEpoch === 'number' &&
    typeof detail.workspaceEpoch === 'number' &&
    detail.workspaceEpoch < prev.workspaceEpoch
  ) {
    return prev;
  }

  const kind = String(detail.kind || '').trim();
  const rawId = String(detail.id || '').trim();
  if (!kind || !rawId) return prev;

  const mergeEntry = <T extends Record<string, any>>(existing: T): T => {
    const itemPatch = detail.item && typeof detail.item === 'object' ? detail.item : null;
    const incomingSidecar =
      itemPatch && 'structuredSidecar' in itemPatch && itemPatch.structuredSidecar !== undefined
        ? itemPatch.structuredSidecar
        : (detail as any).structuredSidecar;
    const needsSidecarMerge =
      incomingSidecar !== undefined && existing.structuredSidecar !== incomingSidecar;
    if (
      !needsSidecarMerge &&
      !existing.detailOmitted &&
      !existing.rawMarkdownOmitted &&
      !existing.rawContentOmitted &&
      typeof existing.rawMarkdown === 'string' &&
      existing.rawMarkdown.length > 0
    ) {
      return existing;
    }
    const nextRawMarkdown =
      (itemPatch && typeof itemPatch.rawMarkdown === 'string' && itemPatch.rawMarkdown) ||
      detail.rawMarkdown ||
      detail.rawContent ||
      existing.rawMarkdown ||
      '';
    return {
      ...existing,
      ...(itemPatch || {}),
      ...(incomingSidecar !== undefined ? { structuredSidecar: incomingSidecar } : {}),
      rawMarkdown: nextRawMarkdown,
      detailOmitted: false,
      rawMarkdownOmitted: false,
      rawContentOmitted: false,
    };
  };

  if (kind === 'methodology') {
    const digits = rawId.replace(/^M[-:]/i, '');
    const padded = /^\d+$/.test(digits) ? digits.padStart(3, '0') : digits;
    const cards = prev.methodology?.cards || [];
    const idx = cards.findIndex(
      (c) => c.id === rawId || c.id === padded || c.v2Meta?.kbId === rawId || c.anchorId === rawId
    );
    if (idx < 0) return prev;
    const merged = mergeEntry(cards[idx]);
    const hasBacklinksPatch =
      Array.isArray(detail.backlinks) &&
      Boolean(prev.backlinks?.methodBacklinks) &&
      prev.backlinks.methodBacklinks[merged.id] !== detail.backlinks;
    if (merged === cards[idx] && !hasBacklinksPatch) return prev;
    const nextCards = merged === cards[idx] ? cards : cards.slice();
    if (merged !== cards[idx]) nextCards[idx] = merged;
    return {
      ...prev,
      methodology:
        merged === cards[idx]
          ? prev.methodology
          : {
              ...prev.methodology,
              cards: nextCards,
            },
      ...(hasBacklinksPatch
        ? {
            backlinks: {
              ...prev.backlinks,
              methodBacklinks: {
                ...prev.backlinks.methodBacklinks,
                [merged.id]: detail.backlinks!,
              },
            },
          }
        : {}),
    };
  }

  if (kind === 'cognition') {
    const digits = rawId.replace(/^C[-:]/i, '');
    const padded = /^\d+$/.test(digits) ? digits.padStart(3, '0') : digits;
    const cards = prev.cognition?.cards || [];
    const idx = cards.findIndex(
      (c) => c.id === rawId || c.id === padded || c.v2Meta?.kbId === rawId || c.anchorId === rawId
    );
    if (idx < 0) return prev;
    const merged = mergeEntry(cards[idx]);
    const hasBacklinksPatch =
      Array.isArray(detail.backlinks) &&
      Boolean(prev.backlinks?.cognitionBacklinks) &&
      prev.backlinks.cognitionBacklinks[merged.id] !== detail.backlinks;
    if (merged === cards[idx] && !hasBacklinksPatch) return prev;
    const nextCards = merged === cards[idx] ? cards : cards.slice();
    if (merged !== cards[idx]) nextCards[idx] = merged;
    return {
      ...prev,
      cognition:
        merged === cards[idx]
          ? prev.cognition
          : {
              ...prev.cognition,
              cards: nextCards,
            },
      ...(hasBacklinksPatch
        ? {
            backlinks: {
              ...prev.backlinks,
              cognitionBacklinks: {
                ...prev.backlinks.cognitionBacklinks,
                [merged.id]: detail.backlinks!,
              },
            },
          }
        : {}),
    };
  }

  if (kind === 'conflict') {
    const numStr = String(Number(rawId.replace(/^CF[-:]/i, '')) || rawId);
    const conflicts = prev.methodology?.conflicts || [];
    const idx = conflicts.findIndex(
      (cf) =>
        String(cf.id) === rawId ||
        String(cf.id) === numStr ||
        cf.anchorId === rawId ||
        (cf as any).v2Meta?.kbId === rawId
    );
    if (idx < 0) return prev;
    const merged = mergeEntry(conflicts[idx]);
    if (merged === conflicts[idx]) return prev;
    const nextConflicts = conflicts.slice();
    nextConflicts[idx] = merged;
    return {
      ...prev,
      methodology: {
        ...prev.methodology,
        conflicts: nextConflicts,
      },
    };
  }

  if (kind === 'judgment') {
    const judgments = prev.ledger?.judgments || [];
    const idx = judgments.findIndex(
      (j) => j.id === rawId || j.recordKey === rawId || j.anchor === rawId
    );
    if (idx < 0) return prev;
    const merged = mergeEntry(judgments[idx]);
    if (merged === judgments[idx]) return prev;
    const nextJudgments = judgments.slice();
    nextJudgments[idx] = merged;
    return {
      ...prev,
      ledger: {
        ...prev.ledger,
        judgments: nextJudgments,
      },
    };
  }

  if (kind === 'dailyReview' || kind === 'daily') {
    const strippedDate = rawId.replace(/^daily-/, '');
    const reviews = prev.ledger?.dailyReviews || [];
    const idx = reviews.findIndex(
      (d) =>
        d.id === rawId ||
        d.date === rawId ||
        d.date === strippedDate ||
        `daily-${d.date}` === rawId ||
        d.anchor === rawId
    );
    if (idx < 0) return prev;
    const merged = mergeEntry(reviews[idx]);
    if (merged === reviews[idx]) return prev;
    const nextReviews = reviews.slice();
    nextReviews[idx] = merged;
    return {
      ...prev,
      ledger: {
        ...prev.ledger,
        dailyReviews: nextReviews,
      },
    };
  }

  if (kind === 'backfill') {
    const backfills = prev.ledger?.backfills || [];
    const idx = backfills.findIndex(
      (b) => b.id === rawId || b.recordKey === rawId || b.date === rawId || b.anchor === rawId
    );
    if (idx < 0) return prev;
    const merged = mergeEntry(backfills[idx]);
    if (merged === backfills[idx]) return prev;
    const nextBackfills = backfills.slice();
    nextBackfills[idx] = merged;
    return {
      ...prev,
      ledger: {
        ...prev.ledger,
        backfills: nextBackfills,
      },
    };
  }

  return prev;
}

type AiConnectionResult = {
  ok: boolean;
  provider: string;
  model: string;
  latencyMs: number;
  codexRuntime?: { version: string; model: string; reasoningEffort: string | null };
};

export const api = {
  getWorkspace: (options?: { lite?: boolean; mode?: WorkspaceLoadMode }) => {
    const mode: WorkspaceLoadMode = options?.mode ?? (options?.lite ? 'lite' : 'full');
    const url =
      mode === 'index'
        ? '/api/workspace?mode=index'
        : mode === 'lite'
        ? '/api/workspace?lite=1'
        : '/api/workspace';
    return requestJson<WorkspaceData>(url);
  },
  getWorkspaceCard: (
    kind: WorkspaceHydratableKind,
    id: string
  ) =>
    requestJson<WorkspaceCardDetailResponse>(
      `/api/workspace/card/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`
    ),
  searchWorkspace: (q: string, options?: { limit?: number; kinds?: string[]; signal?: AbortSignal }) => {
    const qs = new URLSearchParams({ q: q.trim(), limit: String(options?.limit ?? 20) });
    if (options?.kinds?.length) qs.set('kinds', options.kinds.join(','));
    return requestJson<WorkspaceSearchResponse>(`/api/workspace/search?${qs.toString()}`, {
      signal: options?.signal,
    });
  },
  runAudit: () => requestJson<AuditReport>('/api/audit'),
  getArchiveDoc: (relativePath: string) =>
    requestJson<{ path: string; name: string; content: string }>(
      `/api/archive-doc?path=${encodeURIComponent(relativePath)}`
    ),
  getEvidenceFile: (name: string) =>
    requestJson<{ name: string; data: EvidenceRecord; check: EvidenceCheckResult }>(
      `/api/evidence/file?name=${encodeURIComponent(name)}`
    ),
  checkEvidence: (record: EvidenceRecord) =>
    requestJson<EvidenceCheckResult>('/api/evidence/check', {
      method: 'POST',
      body: JSON.stringify(record),
    }),
  saveEvidence: (fileName: string, record: EvidenceRecord) =>
    requestJson<{ ok: boolean; fileName: string; path: string; check: EvidenceCheckResult }>(
      '/api/evidence/save',
      {
        method: 'POST',
        body: JSON.stringify({ fileName, record }),
      }
    ),
  previewMutation: (action: string, payload: Record<string, unknown>) =>
    requestJson<MutationPreview>('/api/mutate/preview', {
      headers: getWorkspaceHeaders(),
      method: 'POST',
      body: JSON.stringify({ action, payload }),
    }),
  commitMutation: (
    action: string,
    payload: Record<string, unknown>,
    guard?: {
      previewToken?: string;
      expectedBaseHashes?: Record<string, string>;
      expectedTargetKeys?: string[];
      expectedWorkspaceRoot?: string;
      precheckTicket?: Record<string, any> | null;
      fourDimPrecheckTicket?: Record<string, any> | null;
      precheckTicketsByOpIndex?: Record<string, any> | null;
      fourDimPrecheckTicketsByOpIndex?: Record<string, any> | null;
      precheckTickets?: any[] | null;
      fourDimPrecheckTickets?: any[] | null;
      evidenceVersion?: string | null;
      researchPacket?: StockResearchPacket | Record<string, any> | null;
      evidencePacketId?: string | null;
      evidenceRef?: Record<string, any> | null;
      researchPacketRef?: Record<string, any> | string | null;
      sourceJobId?: string | null;
      analysisBrief?: Record<string, any> | null;
      depthTier?: string;
      today?: string;
    }
  ) =>
    requestJson<{
      ok: boolean;
      committed: boolean;
      backupId: string | null;
      auditRecorded?: boolean;
      auditError?: string;
      kbSyncError?: string;
      operationId?: string;
      commitState?: Record<'source' | 'index' | 'mirror' | 'audit', 'ready' | 'pending' | 'skipped'>;
      ssotSync?: { ok: boolean; inSync?: boolean; error?: string; syncedFiles?: number };
      fourDimPrecheck?: Record<string, any>[] | null;
    }>('/api/mutate/commit', {
      headers: getWorkspaceHeaders(),
      method: 'POST',
      body: JSON.stringify({
        action,
        payload,
        ...(guard?.previewToken ? {previewToken: guard.previewToken} : {}),
        ...(guard?.expectedBaseHashes ? { expectedBaseHashes: guard.expectedBaseHashes } : {}),
        ...(guard?.expectedTargetKeys ? { expectedTargetKeys: guard.expectedTargetKeys } : {}),
        ...(guard?.expectedWorkspaceRoot ? { expectedWorkspaceRoot: guard.expectedWorkspaceRoot } : {}),
        ...(guard?.precheckTicket ? { precheckTicket: guard.precheckTicket } : {}),
        ...(guard?.fourDimPrecheckTicket ? { fourDimPrecheckTicket: guard.fourDimPrecheckTicket } : {}),
        ...(guard?.precheckTicketsByOpIndex ? { precheckTicketsByOpIndex: guard.precheckTicketsByOpIndex } : {}),
        ...(guard?.fourDimPrecheckTicketsByOpIndex
          ? { fourDimPrecheckTicketsByOpIndex: guard.fourDimPrecheckTicketsByOpIndex }
          : {}),
        ...(guard?.precheckTickets ? { precheckTickets: guard.precheckTickets } : {}),
        ...(guard?.fourDimPrecheckTickets ? { fourDimPrecheckTickets: guard.fourDimPrecheckTickets } : {}),
        ...(guard?.evidenceVersion !== undefined ? { evidenceVersion: guard.evidenceVersion } : {}),
        ...(guard?.researchPacket !== undefined ? { researchPacket: guard.researchPacket } : {}),
        ...(guard?.evidencePacketId !== undefined ? { evidencePacketId: guard.evidencePacketId } : {}),
        ...(guard?.evidenceRef !== undefined ? { evidenceRef: guard.evidenceRef } : {}),
        ...(guard?.researchPacketRef !== undefined ? { researchPacketRef: guard.researchPacketRef } : {}),
        ...(guard?.sourceJobId !== undefined ? { sourceJobId: guard.sourceJobId } : {}),
        ...(guard?.analysisBrief !== undefined ? { analysisBrief: guard.analysisBrief } : {}),
        ...(guard?.depthTier ? { depthTier: guard.depthTier } : {}),
        ...(guard?.today ? { today: guard.today } : {}),
      }),
    }),
  listBackups: () => requestJson<{ backups: BackupManifest[] }>('/api/backups'),
  restoreBackup: (backupId: string) =>
    requestJson<{ ok: boolean; backupId: string; auditRecorded?: boolean; auditError?: string }>('/api/backups/restore', {
      method: 'POST',
      body: JSON.stringify({ backupId }),
    }),
  fetchDailyMarket: (date?: string, watchStocks?: string[]) =>
    requestJson<{ ok: boolean; packet: MarketPacket }>('/api/market/fetch-daily', {
      method: 'POST',
      body: JSON.stringify({ date, watchStocks }),
    }),
  getAiConfig: (refresh = false) =>
    requestJson<{ ok: boolean; config: AiSafeConfig }>(`/api/ai/config${refresh ? '?refresh=1' : ''}`),
  saveAiConfig: (patch: Record<string, unknown>) =>
    requestJson<{ ok: boolean; config: AiSafeConfig }>('/api/ai/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  testAndSaveAiConfig: (patch: Record<string, unknown>) =>
    requestJson<AiConnectionResult & { config: AiSafeConfig }>(
      '/api/ai/test-and-save', { method: 'POST', body: JSON.stringify(patch) }
    ),
  testAiConnection: (provider?: AiProvider) =>
    requestJson<AiConnectionResult & { sample: string }>(
      '/api/ai/test',
      {
        method: 'POST',
        body: JSON.stringify({ provider }),
      }
    ),
  buildReviewPrompt: (packet: MarketPacket, extraNotes: string, reviewMode?: 'replay' | 'retrospective') =>
    requestJson<{ ok: boolean; systemPrompt: string; userPrompt: string; combinedPrompt: string; promptContextId?: string }>(
      '/api/ai/daily-review/prompt',
      {
        method: 'POST',
        body: JSON.stringify({ packet, extraNotes, reviewMode }),
      }
    ),
  runAutoDailyReview: (packet: MarketPacket, extraNotes: string, provider?: AiProvider, reviewMode?: 'replay' | 'retrospective') =>
    requestJson<AutoReviewResult>('/api/ai/daily-review/run', {
      method: 'POST',
      body: JSON.stringify({ packet, extraNotes, provider, reviewMode }),
    }),
  parseManualReviewJson: (packet: MarketPacket, rawText: string, reviewMode?: 'replay' | 'retrospective', promptContextId?: string) =>
    requestJson<{ ok: boolean; form: Record<string, any>; warnings: string[]; reconcile?: ReconcileReport }>(
      '/api/ai/daily-review/parse-json',
      {
        method: 'POST',
        body: JSON.stringify({ packet, rawText, reviewMode, promptContextId }),
      }
    ),
  applyReconcileFixes: (payload: {
    kind: 'daily' | 'judgment';
    form: Record<string, any>;
    items: ReconcileItem[];
    packet?: MarketPacket | null;
    researchPacket?: StockResearchPacket | null;
  }) =>
    requestJson<{ ok: boolean; form: Record<string, any>; applied: number; reconcile: ReconcileReport | null }>(
      '/api/ai/reconcile/apply',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  extractDocument: (
    fileName: string,
    base64: string,
    options?: {
      provider?: AiProvider;
      hint?: string;
      scanPdfVisuals?: boolean;
      maxScanPages?: number;
      autoVisionPdf?: boolean;
      maxVisionPages?: number;
    }
  ) =>
    requestJson<{ ok: boolean; extracted: ExtractedDoc }>('/api/ingest/extract', {
      method: 'POST',
      body: JSON.stringify({ fileName, base64, ...(options || {}) }),
    }),
  getVisionStatus: (provider?: AiProvider) =>
    requestJson<{ ok: boolean } & VisionCapabilityInfo>(
      `/api/ingest/vision-status${provider ? `?provider=${encodeURIComponent(provider)}` : ''}`
    ),
  analyzePdfVisionPages: (
    payload: {
      pdfToken?: string;
      base64?: string;
      fileName?: string;
      pages?: number[];
      maxVisionPages?: number;
      maxScanPages?: number;
      hint?: string;
      provider?: AiProvider;
      concurrency?: number;
    },
    signal?: AbortSignal
  ) =>
    requestJson<{
      ok: boolean;
      fileName: string;
      provider: string;
      model: string;
      fallbackFrom?: string | null;
      pagesRequested: number[];
      results: PdfVisionPageResult[];
      supplementsByPage: Record<string, string>;
      analyzedCount: number;
      warnings: string[];
    }>('/api/ingest/pdf-vision/analyze', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),
  transcribeAudio: (fileName: string, mimeType: string, base64: string) =>
    requestJson<{ ok: boolean; text: string; engine: string; latencyMs: number }>('/api/audio/transcribe', {
      method: 'POST',
      body: JSON.stringify({ fileName, mimeType, base64 }),
    }),
  buildIngestionPrompt: (
    targetLibrary: 'methodology' | 'cognition',
    sourceText: string,
    meta: { sourceName?: string; batchNote?: string; hint?: string; isVoiceInput?: boolean }
  ) =>
    requestJson<{ ok: boolean; systemPrompt: string; userPrompt: string; combinedPrompt: string }>(
      '/api/ingest/prompt',
      {
        method: 'POST',
        body: JSON.stringify({ targetLibrary, sourceText, meta }),
      }
    ),
  runAiIngestion: (
    targetLibrary: 'methodology' | 'cognition',
    sourceText: string,
    meta: { sourceName?: string; batchNote?: string; hint?: string },
    provider?: AiProvider
  ) =>
    requestJson<{
      ok: boolean;
      targetLibrary: 'methodology' | 'cognition';
      result: AiIngestionResult;
      auditTrail: { provider: string; model: string; latencyMs: number; sourceChars: number };
    }>('/api/ingest/run', {
      method: 'POST',
      body: JSON.stringify({ targetLibrary, sourceText, meta, provider }),
    }),
  parseManualIngestionJson: (
    targetLibrary: 'methodology' | 'cognition',
    rawText: string,
    meta: { sourceName?: string; batchNote?: string }
  ) =>
    requestJson<{ ok: boolean; targetLibrary: 'methodology' | 'cognition'; result: AiIngestionResult }>(
      '/api/ingest/parse-json',
      {
        method: 'POST',
        body: JSON.stringify({ targetLibrary, rawText, meta }),
      }
    ),
  listJobs: (force = false) =>
    requestSingleflightTtl(
      'jobs:list',
      1500,
      () => requestJson<{ ok: boolean; jobs: BackgroundJobSummary[] }>('/api/jobs'),
      force
    ),
  getJob: (jobId: string) =>
    requestJson<{ ok: boolean; job: BackgroundJobDetail }>(`/api/jobs/${encodeURIComponent(jobId)}`),
  startAutoDailyReviewJob: (packet: MarketPacket, extraNotes: string, provider?: AiProvider, reviewMode?: 'replay' | 'retrospective') =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/ai/daily-review/start', {
      method: 'POST',
      body: JSON.stringify({ packet, extraNotes, provider, reviewMode }),
    }),
  startAiIngestionJob: (
    targetLibrary: 'methodology' | 'cognition',
    sourceText: string,
    meta: { sourceName?: string; batchNote?: string; hint?: string; isVoiceInput?: boolean },
    provider?: AiProvider
  ) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/ingest/start', {
      method: 'POST',
      body: JSON.stringify({ targetLibrary, sourceText, meta, provider }),
    }),
  fetchStockSnapshot: (code: string) =>
    requestJson<{ ok: boolean; snapshot: StockSnapshot }>('/api/market/stock-snapshot', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  collectStockResearch: (query: string) =>
    requestJson<{ ok: boolean; packet: StockResearchPacket }>('/api/market/stock-research', {
      method: 'POST',
      body: JSON.stringify({ query }),
    }),
  buildJudgmentPrompt: (
    sourceText: string,
    meta: { targetHint?: string; stockCode?: string; sourceName?: string; hint?: string; analysisDimension?: string; depthTier?: 'quick' | 'tear_sheet' | 'deep_pack' },
    researchPacket?: StockResearchPacket | null,
    enableWebResearch = true
  ) =>
    requestJson<{
      ok: boolean;
      systemPrompt: string;
      userPrompt: string;
      combinedPrompt: string;
      researchPacket: StockResearchPacket | null;
      promptContextId?: string;
      promptEvidenceVersion?: string;
    }>('/api/ai/judgment/prompt', {
      method: 'POST',
      body: JSON.stringify({ sourceText, meta, researchPacket, enableWebResearch }),
    }),
  parseManualJudgmentJson: (
    rawText: string,
    meta: { targetHint?: string; stockCode?: string; sourceName?: string; analysisDimension?: string; depthTier?: 'quick' | 'tear_sheet' | 'deep_pack' },
    researchPacket?: StockResearchPacket | null,
    sourceText?: string,
    promptContextId?: string | null
  ) =>
    requestJson<{
      ok: boolean;
      summary: string;
      form: Record<string, any>;
      depthTier?: 'quick' | 'tear_sheet' | 'deep_pack';
      analysisBrief?: Record<string, any> | null;
      structureAudit?: any;
      warnings: string[];
      gaps: string[];
    }>(
      '/api/ai/judgment/parse-json',
      {
        method: 'POST',
        body: JSON.stringify({
          rawText,
          meta,
          researchPacket,
          ...(sourceText ? { sourceText } : {}),
          ...(promptContextId ? { promptContextId } : {}),
        }),
      }
    ),
  validateJudgmentStructure: (payload: {
    form: Record<string, any>;
    depthTier?: 'quick' | 'tear_sheet' | 'deep_pack';
    analysisBrief?: Record<string, any> | null;
    researchPacket?: StockResearchPacket | Record<string, any> | null;
    evidenceVersion?: string | null;
    evidencePacketId?: string | null;
    evidenceRef?: Record<string, any> | null;
    researchPacketRef?: Record<string, any> | string | null;
    sourceJobId?: string | null;
    today?: string;
    marketContext?: Record<string, any> | null;
    etfContext?: Record<string, any> | null;
    reviewDate?: string;
    isEtfTarget?: boolean;
  }) =>
    requestJson<{ ok: boolean; structureAudit: any; fourDimPrecheck?: any; precheckTicket?: any }>('/api/ai/judgment/validate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  exportJudgmentTearSheet: (payload: {
    form: Record<string, any>;
    depthTier?: 'quick' | 'tear_sheet' | 'deep_pack';
    analysisBrief?: Record<string, any> | null;
    researchPacket?: StockResearchPacket | null;
  }) =>
    requestJson<{
      ok: boolean;
      depthTier: string;
      contentHash: string;
      structureAudit: any;
      filename: string;
      html: string;
    }>('/api/ai/judgment/tearsheet', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  startAiJudgmentJob: (
    sourceText: string,
    meta: { targetHint?: string; stockCode?: string; sourceName?: string; hint?: string; analysisDimension?: string; depthTier?: 'quick' | 'tear_sheet' | 'deep_pack' },
    provider?: AiProvider,
    options?: {
      researchPacket?: StockResearchPacket | null;
      enableWebResearch?: boolean;
      debateMode?: boolean;
      roleProviders?: RoleProvidersConfig | null;
      allowDegradedDraft?: boolean;
    }
  ) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/ai/judgment/start', {
      method: 'POST',
      body: JSON.stringify({
        sourceText,
        meta,
        provider,
        researchPacket: options?.researchPacket || null,
        enableWebResearch: options?.enableWebResearch !== false,
        debateMode: Boolean(options?.debateMode),
        ...(options?.roleProviders ? { roleProviders: options.roleProviders } : {}),
        ...(options?.allowDegradedDraft ? { allowDegradedDraft: true } : {}),
      }),
    }),
  renderDraftDailyHtml: (
    form: Record<string, any>,
    packet: MarketPacket | null,
    theme: 'light' | 'dark' = 'light',
    structuredSidecar?: DailyReviewStructuredSidecar | null
  ) =>
    requestJson<{ ok: boolean; html: string; fileName: string }>('/api/daily-review/html-draft', {
      method: 'POST',
      body: JSON.stringify({
        form,
        packet,
        embedded: false,
        theme,
        ...(structuredSidecar || form?.structuredSidecar
          ? { structuredSidecar: structuredSidecar || form?.structuredSidecar }
          : {}),
      }),
    }),
  saveDailyReviewHtml: (payload: {
    id?: string;
    date?: string;
    form?: Record<string, any>;
    packet?: MarketPacket | null;
    structuredSidecar?: DailyReviewStructuredSidecar | null;
    theme?: 'light' | 'dark';
  }) =>
    requestJson<{ ok: boolean; fileName: string; fullPath: string; dir: string; sizeBytes: number }>(
      '/api/daily-review/save-html',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  searchSecurities: (q: string) =>
    requestJson<{ ok: boolean; items: SecuritySearchItem[]; unresolved?: boolean }>(
      `/api/market/search?q=${encodeURIComponent(q)}`
    ),
  getWatchlist: () =>
    requestJson<{
      ok: boolean;
      workspaceRoot?: string;
      items: WatchlistItem[];
      crossPairs: CrossMarketPairConfig[];
      updatedAt: string | null;
      isDefault?: boolean;
      configured?: boolean;
      isDemo?: boolean;
      demoSampleCount?: number;
    }>('/api/watchlist'),
  saveWatchlist: async (payload: {
    workspaceRoot?: string;
    items?: WatchlistItem[];
    crossPairs?: CrossMarketPairConfig[];
    reset?: boolean;
    empty?: boolean;
    isDemo?: boolean;
  }) => {
    const targetWorkspaceRoot = (payload.workspaceRoot ?? activeClientWorkspaceRoot) || undefined;
    const res = await requestJson<{
      ok: boolean;
      workspaceRoot?: string;
      items: WatchlistItem[];
      crossPairs: CrossMarketPairConfig[];
      updatedAt: string | null;
      isDefault?: boolean;
      configured?: boolean;
      isDemo?: boolean;
      demoSampleCount?: number;
    }>('/api/watchlist', {
      method: 'POST',
      body: JSON.stringify({ ...payload, ...(targetWorkspaceRoot ? { workspaceRoot: targetWorkspaceRoot } : {}) }),
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('srw-watchlist-changed', { detail: res }));
    }
    return res;
  },
  addWatchlistItem: async (item: Partial<WatchlistItem>, prepend = true, workspaceRoot?: string) => {
    const targetWorkspaceRoot = (workspaceRoot ?? activeClientWorkspaceRoot) || undefined;
    const res = await requestJson<{
      ok: boolean;
      workspaceRoot?: string;
      added: boolean;
      alreadyExists: boolean;
      item: WatchlistItem;
      items: WatchlistItem[];
      crossPairs: CrossMarketPairConfig[];
      updatedAt: string | null;
      isDefault?: boolean;
      configured?: boolean;
      isDemo?: boolean;
      demoSampleCount?: number;
    }>('/api/watchlist/add', {
      method: 'POST',
      body: JSON.stringify({ item, prepend, ...(targetWorkspaceRoot ? { workspaceRoot: targetWorkspaceRoot } : {}) }),
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('srw-watchlist-changed', { detail: res }));
    }
    return res;
  },
  getWatchlistLive: (includeIntraday = true) =>
    requestJson<WatchlistLiveResponse>(`/api/watchlist/live?intraday=${includeIntraday ? '1' : '0'}`),
  getSecurityDetail: (secid: string, timeframe: KlineTimeframe = 'day') =>
    requestJson<SecurityDetailData>(
      `/api/watchlist/detail?secid=${encodeURIComponent(secid)}&tf=${encodeURIComponent(timeframe)}`
    ),
  getTechnicalRules: () =>
    requestJson<{
      ok: boolean;
      metricCatalog: TechnicalMetricOption[];
      rules: TechnicalAlertRule[];
      updatedAt: string | null;
      isDefault: boolean;
      driftAudit?: RuleCardDriftAudit;
    }>('/api/technical/rules'),
  saveTechnicalRules: (payload: { rules?: TechnicalAlertRule[]; reset?: boolean; syncHashes?: boolean }) =>
    requestJson<{
      ok: boolean;
      metricCatalog: TechnicalMetricOption[];
      rules: TechnicalAlertRule[];
      updatedAt: string | null;
      isDefault: boolean;
      driftAudit?: RuleCardDriftAudit;
    }>('/api/technical/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  batchUpdateTechnicalRules: (payload: {
    patches?: Array<Partial<TechnicalAlertRule> & { id: string }>;
    rules?: TechnicalAlertRule[];
    rescan?: boolean;
  }) =>
    requestJson<{
      ok: boolean;
      metricCatalog?: TechnicalMetricOption[];
      rules: TechnicalAlertRule[];
      updatedAt?: string | null;
      driftAudit?: RuleCardDriftAudit;
      radar?: TechnicalRadarResponse;
      updatedCount?: number;
      auditRecorded?: boolean;
    }>('/api/technical/rules/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getSentimentChain: () =>
    requestJson<{ ok: boolean; history: SentimentNodeEntry[]; updatedAt: string | null }>('/api/technical/sentiment-chain'),
  getTechnicalRadar: () => requestJson<TechnicalRadarResponse>('/api/technical/radar'),
  analyzeTechnical: (queryOrSecid: string, timeframe: KlineTimeframe = 'day', accountType: 'real' | 'sim' | 'all' = 'real') =>
    requestJson<TechnicalAnalysisResponse>(
      `/api/technical/analyze?q=${encodeURIComponent(queryOrSecid)}&tf=${encodeURIComponent(timeframe)}&accountType=${encodeURIComponent(accountType)}`
    ),
  extractTechnicalRulesFromCards: (cardIds: string[], useAi = false, provider?: AiProvider) =>
    requestJson<{
      ok: boolean;
      mode: 'deterministic' | 'ai';
      provider?: string;
      model?: string;
      latencyMs?: number;
      extractedRules: TechnicalAlertRule[];
      sourceCards: { id: string; title: string }[];
    }>('/api/technical/extract-from-cards', {
      method: 'POST',
      body: JSON.stringify({ cardIds, useAi, provider }),
    }),
  // P0-1 / P0-2：盘前预检、研判 T+N 追踪、否决观察池、监管红线名单
  getPreflight: () => requestJson<PreflightReport>('/api/preflight'),
  getPostCloseProgress: () => requestJson<import('./types').PostCloseProgress>('/api/market-temp/post-close-progress'),
  getJudgmentTracker: (refresh = false) =>
    requestJson<JudgmentTrackerResponse>(`/api/judgments/tracker${refresh ? '?refresh=1' : ''}`),
  addVetoEntry: (entry: Partial<VetoLedgerItem>) =>
    requestJson<{ ok: boolean; item: VetoLedgerItem }>('/api/veto-ledger', {
      method: 'POST',
      body: JSON.stringify(entry),
    }),
  deleteVetoEntry: (id: string) =>
    requestJson<{ ok: boolean; deleted: boolean; count: number }>('/api/veto-ledger', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete', id }),
    }),
  getRegulatoryWatchlist: () =>
    requestJson<{ ok: boolean; items: RegulatoryWatchItem[]; updatedAt: string | null }>('/api/regulatory-watchlist'),
  saveRegulatoryWatchlist: (items: RegulatoryWatchItem[]) =>
    requestJson<{ ok: boolean; items: RegulatoryWatchItem[]; updatedAt: string | null }>('/api/regulatory-watchlist', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  // P1-1：实盘/模拟交易账本与归因
  getTradeAnalytics: (refresh = false, accountType: 'real' | 'sim' | 'all' = 'all', excursionTradeId?: string, workspaceRoot?: string) =>
    requestJson<TradeLedgerAnalytics>(
      `/api/trades/analytics?refresh=${refresh ? '1' : '0'}&accountType=${encodeURIComponent(accountType)}` +
      (excursionTradeId ? '&excursionTradeId=' + encodeURIComponent(excursionTradeId) : ''),
      { headers: getWorkspaceHeaders(workspaceRoot) }
    ),
  getTradeMarkers: (codeOrSecid: string, accountType: 'real' | 'sim' | 'all' = 'real') =>
    requestJson<{ ok: boolean } & SymbolTradeMarkers>(
      `/api/trades/markers?secid=${encodeURIComponent(codeOrSecid)}&accountType=${encodeURIComponent(accountType)}`,
      { headers: getWorkspaceHeaders() }
    ),
  addTrades: (trades: Partial<TradeRecord>[], workspaceRoot?: string) =>
    requestJson<{ ok: boolean; added: TradeRecord[]; duplicates: number; unconfirmed: number; total: number; auditRecorded?: boolean; auditError?: string }>('/api/trades', {
      method: 'POST',
      headers: getWorkspaceHeaders(workspaceRoot),
      body: JSON.stringify({ trades }),
    }),
  deleteTrade: (id: string, workspaceRoot?: string) =>
    requestJson<{ ok: boolean; deleted: boolean; total: number; auditRecorded?: boolean; auditError?: string }>('/api/trades', {
      method: 'POST',
      headers: getWorkspaceHeaders(workspaceRoot),
      body: JSON.stringify({ action: 'delete', id }),
    }),
  updateTradeSettings: (settings: Partial<TradeLedgerAnalytics['settings']>, workspaceRoot?: string) =>
    requestJson<{ ok: boolean; settings: TradeLedgerAnalytics['settings']; auditRecorded?: boolean; auditError?: string }>('/api/trades', {
      method: 'POST',
      headers: getWorkspaceHeaders(workspaceRoot),
      body: JSON.stringify({ action: 'settings', settings }),
    }),
  parseBrokerCsv: (csvText: string, accountType: 'real' | 'sim' = 'real', brokerAccount = '', workspaceRoot?: string) =>
    requestJson<{ ok: boolean; trades: TradeRecord[]; errors: string[] }>('/api/trades/parse-csv', {
      method: 'POST',
      headers: getWorkspaceHeaders(workspaceRoot),
      body: JSON.stringify({ csvText, accountType, brokerAccount }),
    }),
  parseTradesWithAi: (payload: { text?: string; imageBase64?: string; imageMimeType?: string; provider?: AiProvider }, workspaceRoot?: string) =>
    requestJson<{ ok: boolean; provider: string; model: string; latencyMs: number; trades: TradeRecord[] }>(
      '/api/trades/parse-ai',
      {
        method: 'POST',
        headers: getWorkspaceHeaders(workspaceRoot),
        body: JSON.stringify(payload),
      }
    ),
  // P2-3：K 线自定义画线持久化
  getChartDrawings: (secid: string, timeframe: KlineTimeframe) =>
    requestJson<{ ok: boolean; secid: string; timeframe: string; drawings: ChartDrawing[]; version?: number; updatedAt: string | null }>(
      `/api/chart/drawings?secid=${encodeURIComponent(secid)}&tf=${encodeURIComponent(timeframe)}`
    ),
  saveChartDrawings: (secid: string, timeframe: KlineTimeframe, drawings: ChartDrawing[], baseVersion?: number) =>
    requestJson<{ ok: boolean; secid: string; timeframe: string; drawings: ChartDrawing[]; version?: number; updatedAt: string | null }>(
      '/api/chart/drawings',
      {
        method: 'POST',
        body: JSON.stringify({ secid, timeframe, drawings, ...(baseVersion !== undefined ? { baseVersion } : {}) }),
      }
    ),
  // P1-3：盘中定时巡检与多通道告警推送
  getSchedulerStatus: () => requestJson<SchedulerStatusResponse>('/api/scheduler/status'),
  saveSchedulerConfig: (patch: Partial<SchedulerConfig>) =>
    requestJson<{ ok: boolean; config: SchedulerConfig }>('/api/scheduler/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  testWebhook: (channel?: string) =>
    requestJson<{ ok: boolean; results: { channel: string; ok: boolean; error?: string }[] }>(
      '/api/scheduler/test-webhook',
      {
        method: 'POST',
        body: JSON.stringify({ channel }),
      }
    ),
  runSchedulerScanNow: () =>
    requestJson<{ ok: boolean; totalAlerts: number; freshCount: number; drawingAlertCount: number }>('/api/scheduler/run-scan', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  runPostMarketCaptureNow: () =>
    requestJson<{ ok: boolean; date: string; packetBars: number; failedLabels: string[] }>('/api/scheduler/run-postmarket', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  runGlobalMarketSyncNow: (market: 'HK' | 'US' | 'ALL' = 'ALL', lookbackDays = 14) =>
    requestJson<{ ok: boolean; job?: BackgroundJobSummary; market: string; lookbackDays: number }>('/api/scheduler/run-global-sync', {
      method: 'POST',
      body: JSON.stringify({ market, lookbackDays }),
    }),
  // P2-2：周报/月报聚合复盘与 HTML 导出
  getPeriodicSummary: (payload: { periodType: 'week' | 'month'; startDate?: string; endDate?: string }) =>
    requestJson<PeriodicSummary>('/api/periodic-review/summary', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runPeriodicAi: (payload: { summary: PeriodicSummary; provider?: AiProvider }) =>
    requestJson<{ ok: boolean; provider: string; model: string; latencyMs: number; report: PeriodicAiReport; summary: PeriodicSummary }>(
      '/api/periodic-review/ai',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  renderPeriodicHtml: (payload: { summary: PeriodicSummary; aiReport?: PeriodicAiReport | null; theme?: 'light' | 'dark'; saveToDisk?: boolean }) =>
    requestJson<{ ok: boolean; html: string; fileName: string; saved?: { fileName: string; fullPath: string } | null }>(
      '/api/periodic-review/html',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  // 方案 A：多工作空间管理 & 离线 Ed25519 授权管理 + EULA + 离线演示包
  getAppProfile: () => requestJson<AppProfileResponse>('/api/app/profile'),
  getEula: () => requestJson<{ ok: boolean; eula: any }>('/api/app/eula'),
  acceptEula: () =>
    requestJson<{ ok: boolean; eula: any }>('/api/app/eula/accept', {
      method: 'POST',
      body: JSON.stringify({ agreed: true }),
    }),
  getDemoMarketPacket: () => requestJson<{ ok: boolean; packet: MarketPacket }>('/api/demo/market-packet'),
  switchWorkspace: (payload: {
    targetDir: string;
    label?: string;
    initIfMissing?: boolean;
    template?: 'starter' | 'blank';
  }) =>
    requestJson<{ ok: boolean; workspaceProfile: WorkspaceProfileInfo; auditRecorded?: boolean; auditError?: string }>('/api/app/workspace/switch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  createWorkspace: (payload: { name: string; template?: 'starter' | 'blank' }) =>
    requestJson<{ ok: boolean; workspaceProfile: WorkspaceProfileInfo; auditRecorded?: boolean; auditError?: string }>('/api/app/workspace/create', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getAppLicense: () =>
    requestJson<{ ok: boolean; license: LicenseStatusInfo; entitlements?: EntitlementsSnapshot }>('/api/app/license'),
  activateLicense: (licenseKey: string) =>
    requestJson<{ ok: boolean; license: LicenseStatusInfo; entitlements?: EntitlementsSnapshot; auditRecorded?: boolean; auditError?: string }>('/api/app/license/activate', {
      method: 'POST',
      body: JSON.stringify({ licenseKey }),
    }),
  deactivateLicense: () =>
    requestJson<{ ok: boolean; license: LicenseStatusInfo; entitlements?: EntitlementsSnapshot; auditRecorded?: boolean; auditError?: string }>('/api/app/license/deactivate', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // 情报信源与定时进化中心（Intel Hub）
  getIntelOverview: () => requestJson<IntelHubOverviewResponse>('/api/intel/overview'),
  saveIntelConfig: (patch: Partial<IntelHubConfig>) =>
    requestJson<{ ok: boolean; config: IntelHubConfig; wechatBridge: WechatBridgeStatus }>('/api/intel/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  probeZsxqGroups: (testAccess = true) =>
    requestJson<{
      ok: boolean;
      installed: boolean;
      authenticated: boolean;
      totalCount?: number;
      readableCount?: number;
      groups: IntelZsxqGroupConfig[];
      config: IntelHubConfig;
      message?: string;
    }>('/api/intel/zsxq/probe', {
      method: 'POST',
      body: JSON.stringify({ testAccess }),
    }),
  syncWechatSubscriptions: (bookId = '') =>
    requestJson<{ ok: boolean; summary: any; bridgeStatus: WechatBridgeStatus }>('/api/intel/wechat/sync', {
      method: 'POST',
      body: JSON.stringify({ bookId }),
    }),
  launchWechatWebUi: () =>
    requestJson<{ ok: boolean; alreadyRunning?: boolean; started?: boolean; webUiUrl: string; note?: string }>(
      '/api/intel/wechat/launch-ui',
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  fetchSingleIntelUrl: (url: string, route: IntelRoute = 'cognition') =>
    requestJson<{ ok: boolean; item: IntelRawItem }>('/api/intel/url-fetch', {
      method: 'POST',
      body: JSON.stringify({ url, route }),
    }),
  startIntelRunJob: (payload: {
    runAi?: boolean;
    lookbackDays?: number;
    syncWechatFirst?: boolean;
    ignoreWatermarks?: boolean;
    channels?: string[];
    provider?: AiProvider;
    extractMode?: ExtractMode;
    extraItems?: IntelRawItem[];
    pushSummary?: boolean;
  }) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/intel/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateIntelCandidateStatus: (batchId: string, cid: string, status: 'pending' | 'committed' | 'dismissed') =>
    requestJson<{ ok: boolean; candidate: any }>('/api/intel/candidate/status', {
      method: 'POST',
      body: JSON.stringify({ batchId, cid, status }),
    }),
  batchUpdateIntelCandidateStatuses: (
    updates: Array<{ batchId?: string; cid: string; status: 'pending' | 'committed' | 'dismissed' }>
  ) =>
    requestJson<{
      ok: boolean;
      updatedCount: number;
      failedCount: number;
      candidates?: any[];
      errors?: any[];
    }>('/api/intel/candidates/batch-status', {
      method: 'POST',
      body: JSON.stringify({ updates }),
    }),
  resetIntelWatermarks: () =>
    requestJson<{ ok: boolean }>('/api/intel/watermarks/reset', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // 存量本地知识库一键扫描与批量导入
  scanLocalVault: (dirPath: string, maxFiles = 300) =>
    requestJson<VaultScanResponse>('/api/vault/scan', {
      method: 'POST',
      body: JSON.stringify({ dirPath, maxFiles }),
    }),
  startVaultImportJob: (payload: {
    dirPath: string;
    selectedRelPaths?: string[];
    mode?: 'auto' | 'cognition' | 'methodology' | 'both';
    extractMode?: ExtractMode;
    provider?: AiProvider;
  }) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/vault/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getHlgBridgeStatus: () => requestJson<Record<string, any>>('/api/ingest/hlg/status'),
  getHlgGraphSources: (signal: AbortSignal) =>
    requestJson<{ sources: HlgSource[] }>('/api/ingest/hlg/graph', { signal }),
  getHlgGraph: (sourceId: string, graphHash: string, signal: AbortSignal) =>
    requestJson<HlgGraph>('/api/ingest/hlg/graph?' + new URLSearchParams({ sourceId, graphHash }), { signal }),
  getHlgEdgeEvidence: (sourceId: string, edgeId: string, graphHash: string, signal: AbortSignal) =>
    requestJson<HlgEvidence>('/api/ingest/hlg/graph?' + new URLSearchParams({ sourceId, edgeId, graphHash }), { signal }),
  startHlgIngestion: (payload: Record<string, any>) =>
    requestJson<Record<string, any>>('/api/ingest/hlg/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  importHlgHandoff: (payload: Record<string, any>) =>
    requestJson<Record<string, any>>('/api/ingest/hlg/handoff-import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  markHlgStagingCommitted: (
    stagingIds: string[],
    committedKbIds?: string[] | Record<string, string>,
    extra?: { backupId?: string; receipt?: string }
  ) =>
    requestJson<Record<string, any>>('/api/ingest/hlg/mark-committed', {
      method: 'POST',
      body: JSON.stringify({ stagingIds, committedKbIds, ...(extra || {}) }),
    }),
  getKbSsotParity: () => requestJson<Record<string, any>>('/api/kb/ssot/parity'),
  syncKbSsotMirror: (rebuildMirrorSqlite = true) =>
    requestJson<Record<string, any>>('/api/kb/ssot/sync', {
      method: 'POST',
      body: JSON.stringify({ rebuildMirrorSqlite }),
    }),
  // 蓝色史莱姆团子 · 高权限可调悬浮 Bot
  getBotState: () => requestJson<SlimeBotStateResponse>('/api/bot/state'),
  saveBotConfig: (patch: Partial<SlimeBotConfig>) =>
    requestJson<SlimeBotStateResponse>('/api/bot/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  getBotTicker: (refresh = false) =>
    requestJson<SlimeMiniTickerData>(`/api/bot/ticker${refresh ? '?refresh=1' : ''}`),
  sendBotChat: (message: string, provider?: AiProvider, pageContext?: SlimeBotPageContext, requestId?: string) =>
    requestJson<{
      ok: boolean;
      message: SlimeBotMessage;
      libraryChanged?: boolean;
      state: SlimeBotStateResponse;
      ticker?: SlimeMiniTickerData | null;
    }>('/api/bot/chat', {
      method: 'POST',
      body: JSON.stringify({ message, provider, pageContext, requestId, transport: 'json-heartbeat-v1' }),
    }),
  markBotAlertFeedRead: () =>
    requestJson<SlimeBotStateResponse>('/api/bot/alert-feed/read', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  clearBotAlertFeed: () =>
    requestJson<SlimeBotStateResponse>('/api/bot/alert-feed/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getCitationVerifications: () =>
    requestJson<{ ok: boolean; version: number; updatedAt: string | null; records: Record<string, CitationVerificationRecord> }>(
      '/api/kb/citation-verifications'
    ),
  setCitationVerification: (key: string, status: CitationVerificationStatus, note?: string) =>
    requestJson<{ ok: boolean; records: Record<string, CitationVerificationRecord> }>('/api/kb/citation-verifications', {
      method: 'POST',
      body: JSON.stringify({ key, status, note }),
    }),
  mergeCitationVerifications: (records: Record<string, CitationVerificationRecord>) =>
    requestJson<{ ok: boolean; merged: number; records: Record<string, CitationVerificationRecord> }>(
      '/api/kb/citation-verifications/merge',
      {
        method: 'POST',
        body: JSON.stringify({ records }),
      }
    ),
  approveBotAction: (messageId: string, actionId: string) =>
    requestJson<{ ok: boolean; result?: any; libraryChanged?: boolean; state: SlimeBotStateResponse }>(
      '/api/bot/approve',
      {
        method: 'POST',
        body: JSON.stringify({ messageId, actionId }),
      }
    ),
  undoBotBackup: (backupId?: string, confirm = true) =>
    requestJson<{ ok: boolean; restoredFrom: string; state: SlimeBotStateResponse }>('/api/bot/undo', {
      method: 'POST',
      body: JSON.stringify({ backupId, confirm }),
    }),
  clearBotHistory: () =>
    requestJson<SlimeBotStateResponse>('/api/bot/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  launchDesktopSlimePet: (tabId?: string) =>
    requestJson<{
      ok: boolean;
      exe?: string;
      port?: number;
      launched?: boolean;
      owner?: 'web' | 'native' | 'pip';
      desktopPetActive?: boolean;
      recalling?: boolean;
      pipActive?: boolean;
      pipTabId?: string | null;
      pipWindowId?: string | null;
      isolatedDesktop?: boolean;
      wokenExisting?: boolean;
      pid?: number | null;
      instanceId?: string | null;
      ownerEpoch?: number;
      effectiveRevision?: number;
      desktop?: string;
      reason?: string;
      error?: string;
      nativePetCapability?: {
        probed: boolean;
        canLaunchNative: boolean;
        isolatedDesktop: boolean;
        hasDesktopPet: boolean;
        reason?: string;
      };
      message?: string;
    }>('/api/bot/launch-desktop-pet', {
      method: 'POST',
      body: JSON.stringify(tabId ? { tabId } : {}),
    }),
  getNativePetStatus: (probe = false, force = false) =>
    requestJson<{
      ok: boolean;
      owner: 'web' | 'native' | 'pip';
      ownerEpoch?: number;
      effectiveRevision?: number;
      active: boolean;
      nativeStage?: 'idle' | 'precheck' | 'shown';
      recalling: boolean;
      pid: number | null;
      instanceId: string | null;
      desktop: string;
      isolatedDesktop: boolean;
      hasDesktopPet: boolean;
      pipActive: boolean;
      pipStage?: 'idle' | 'pending_handoff' | 'active';
      pipTabId: string | null;
      pipWindowId?: string | null;
      nativePetCapability?: {
        probed: boolean;
        canLaunchNative: boolean;
        isolatedDesktop: boolean;
        hasDesktopPet: boolean;
        reason?: string;
      };
    }>(`/api/bot/native-pet/status${probe ? (force ? '?probe=1&force=1' : '?probe=1') : ''}`),
  reportWebPetVisibility: (params: {
    action: 'visible' | 'hidden';
    tabId: string;
    ownerEpoch?: number;
  }) =>
    requestJson<{
      ok: boolean;
      owner: 'web' | 'native' | 'pip';
      ownerEpoch?: number;
      active?: boolean;
      pipActive?: boolean;
      shouldHide?: boolean;
      pendingWebTabs?: number;
    }>('/api/bot/native-pet/status', {
      method: 'POST',
      body: JSON.stringify({ kind: 'web', ...params }),
    }),
  reportPipOwnership: (params: {
    action: 'acquire' | 'renew' | 'release';
    active: boolean;
    tabId: string;
    windowId: string;
    forceTakeover?: boolean;
  }) =>
    requestJson<{
      ok: boolean;
      owner: 'web' | 'native' | 'pip';
      ownerEpoch?: number;
      effectiveRevision?: number;
      recalling?: boolean;
      pipActive: boolean;
      pendingHandoff?: boolean;
      handoffReady?: boolean;
      pendingWebTabs?: number;
      pendingPip?: boolean;
      pipTabId?: string | null;
      pipWindowId?: string | null;
      leaseTtlMs?: number;
      leaseExpiresAtMs?: number;
      revoked?: boolean;
      supersededByNative?: boolean;
      supersededByPip?: boolean;
      desktopPetActive?: boolean;
    }>('/api/bot/native-pet/status', {
      method: 'POST',
      body: JSON.stringify({ kind: 'pip', ...params }),
    }),
  recallDesktopSlimePet: (opts?: { targetWindowId?: string }) =>
    requestJson<{
      ok: boolean;
      recalled: boolean;
      staleTarget?: boolean;
      recalling: boolean;
      targetPid: number | null;
      targetInstanceId?: string | null;
      desktopPetActive: boolean;
      pipActive?: boolean;
      pipTabId?: string | null;
      pipWindowId?: string | null;
      owner: 'web' | 'native' | 'pip';
      ownerEpoch?: number;
      effectiveRevision?: number;
      message?: string;
    }>('/api/bot/native-pet/recall', {
      method: 'POST',
      body: JSON.stringify(opts?.targetWindowId ? { targetWindowId: opts.targetWindowId } : {}),
    }),
  // 左上角工作台品牌图标与标题个性化
  getBrandState: () => requestJson<BrandStateResponse>('/api/brand'),
  saveBrandProfile: (patch: Partial<BrandProfile> & { reset?: boolean }) =>
    requestJson<BrandStateResponse>('/api/brand', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  stylizeBrandIconWithAi: (payload: {
    imageBase64?: string;
    imageMimeType?: string;
    promptHint?: string;
    title?: string;
    stylePreset?: string;
    provider?: AiProvider;
  }) =>
    requestJson<{ ok: boolean; svgMarkup: string; provider: string; model: string }>('/api/brand/ai-stylize', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  // v2.0 全球股票 / 期货 / 加密货币总览（单飞 + 8s TTL 去重，消除底栏/盯盘重复拉取）
  getGlobalMarketsOverview: (force = false) =>
    requestSingleflightTtl(
      'market:global-overview',
      8000,
      () => requestJson<GlobalMarketsOverviewResponse>('/api/market/global-overview'),
      force
    ),
  // v2.0 短线作战模式全引擎
  getShortTermDashboard: (force = false) =>
    requestJson<any>(`/api/short-term/dashboard${force ? '?force=1' : ''}`),
  getMarketTickerStrip: (force = false) =>
    requestSingleflightTtl(
      'market:ticker-strip',
      6000,
      () => requestJson<any>(`/api/market/ticker-strip${force ? '?force=1' : ''}`),
      force
    ),
  getShortTermLadder: (date = '') =>
    requestJson<any>(`/api/short-term/ladder${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  analyzeShortTermCycle: (payload: {
    cycleHistory?: any[];
    summary?: any;
    spaceHeight?: any;
    profitEffect?: any;
    providerOverride?: AiProvider;
    forceRefresh?: boolean;
  }) =>
    requestJson<{
      ok: boolean;
      mode: 'ai' | 'fallback';
      generatedAt: string;
      latestDate?: string | null;
      provider?: string;
      model?: string;
      latencyMs?: number;
      cached?: boolean;
      error?: string;
      analysis: string;
      kbRefs?: string[];
    }>('/api/short-term/cycle-ai-analysis', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  getShortTermAnomaly: (q = '') =>
    requestJson<any>(`/api/short-term/anomaly${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  getShortTermThemesRange: (params?: { indexSecid?: string; themeCode?: string; startDate?: string; endDate?: string }) => {
    const sp = new URLSearchParams();
    if (params?.indexSecid) sp.set('indexSecid', params.indexSecid);
    if (params?.themeCode) sp.set('themeCode', params.themeCode);
    if (params?.startDate) sp.set('startDate', params.startDate);
    if (params?.endDate) sp.set('endDate', params.endDate);
    const qs = sp.toString();
    return requestJson<any>(`/api/short-term/themes-range${qs ? `?${qs}` : ''}`);
  },
  searchShortTermThemes: (q = '', kind: 'all' | 'concept' | 'industry' | 'custom' = 'all', limit = 100) =>
    requestJson<{
      ok: boolean;
      fetchedAt: string;
      query: string;
      kind: string;
      totalCatalogCount: number;
      totalConcepts: number;
      totalIndustries: number;
      customCount: number;
      matchedTotal: number;
      pinnedCodes: string[];
      items: any[];
    }>(
      `/api/short-term/themes/search?q=${encodeURIComponent(q)}&kind=${encodeURIComponent(kind)}&limit=${limit}`
    ),
  saveCustomTheme: (payload: {
    id?: string;
    name: string;
    thesis?: string;
    stocks: { secid: string; code: string; name: string }[];
  }) =>
    requestJson<{ ok: boolean; theme: any; store: any }>('/api/short-term/themes/custom', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteCustomTheme: (id: string) =>
    requestJson<{ ok: boolean; deleted: boolean; store: any }>('/api/short-term/themes/custom/delete', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  togglePinTheme: (code: string) =>
    requestJson<{ ok: boolean; pinned: boolean; code: string; store: any }>('/api/short-term/themes/pin', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  getStockFullscreenDossier: (q: string, tf: KlineTimeframe = 'day') =>
    requestJson<any>(`/api/stock/dossier?q=${encodeURIComponent(q)}&tf=${encodeURIComponent(tf)}`),
  analyzeChartVision: (payload: {
    secid?: string;
    query?: string;
    timeframe?: KlineTimeframe;
    chartTab?: 'kline' | 'intraday';
    imageBase64?: string;
    imageMimeType?: string;
    userQuestion?: string;
    history?: { role: 'user' | 'assistant'; content: string }[];
    strategySignals?: any[];
    provider?: string;
  }) =>
    requestJson<{
      ok: boolean;
      analyzedAt: string;
      target: any;
      timeframe: string;
      chartTab: string;
      provider: string;
      providerLabel: string;
      model: string;
      visionMode: 'multimodal' | 'quant_grounded_text';
      visionNotice: string;
      answerMarkdown: string;
      latencyMs: number;
      keyTelemetry: {
        price: number | null;
        pct: number | null;
        trendRegime: string | null;
        r1: number | null;
        s1: number | null;
        poc: number | null;
        stop2N: number | null;
      };
      disclaimer: string;
    }>('/api/ai/chart-vision-analyze', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getShortTermSprite: (side = 'all', limit = 45) =>
    requestJson<any>(`/api/short-term/sprite?side=${encodeURIComponent(side)}&limit=${limit}`),
  getHotRankBoard: (limit = 25) =>
    requestJson<any>(`/api/short-term/hot-rank?limit=${limit}`),
  getShortTermNewsFeeds: () =>
    requestJson<any>('/api/short-term/news-feeds'),
  getCloudTreemaps: () =>
    requestJson<any>('/api/short-term/clouds'),
  getAuctionRadar: () =>
    requestJson<any>('/api/short-term/auction'),
  getDragonTigerList: () =>
    requestJson<any>('/api/short-term/dragon-tiger'),
  getSectorRotationQuadrant: () =>
    requestJson<any>('/api/short-term/rotation'),
  getReviewTraining: () =>
    requestJson<any>('/api/short-term/review-training'),
  saveReviewTraining: (entry: Record<string, any>) =>
    requestJson<any>('/api/short-term/review-training', {
      method: 'POST',
      body: JSON.stringify(entry),
    }),
  // 机构级 ETF 资金流向与申购申赎中心
  getEtfFlowDashboard: (category = 'all', refresh = false) =>
    requestJson<any>(`/api/etf/flow-dashboard?category=${encodeURIComponent(category)}&refresh=${refresh ? '1' : '0'}`),
  getEtfThemeIntraday: (themeId = 'chip') =>
    requestJson<any>(`/api/etf/theme-intraday?themeId=${encodeURIComponent(themeId)}`),
  getEtfDetail: (code: string) =>
    requestJson<any>(`/api/etf/detail?code=${encodeURIComponent(code)}`),
  importEtfOfficialShares: (records: Record<string, any>[]) =>
    requestJson<{
      ok: boolean;
      imported: number;
      confirmedImported?: number;
      derivedImported?: number;
      overwritten?: number;
      skipped?: number;
      errors?: { row: number; code: string; date: string; reason: string }[];
      totalTrackedEtfs: number;
      auditRecorded?: boolean;
    }>('/api/etf/import-shares', {
      method: 'POST',
      body: JSON.stringify({ records }),
    }),
  // 短线高标龙头核心引擎（非连板趋势高标三桶 + 四模式×题材赚钱效应归因）
  getTrendHighBoards: (refresh = false) =>
    requestJson<any>(`/api/short-term/trend-highboards?refresh=${refresh ? '1' : '0'}`),
  saveTrendHighBoardConfig: (patch: Record<string, any>) =>
    requestJson<{ ok: boolean; config: Record<string, any>; auditRecorded?: boolean }>('/api/short-term/trend-highboards/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  getProfitEffectMatrix: (refresh = false) =>
    requestJson<any>(`/api/short-term/profit-effect?refresh=${refresh ? '1' : '0'}`),
  // v2.0 Bot 盯盘预警与自定义定时任务
  getBotWatchState: () =>
    requestJson<BotWatchFullState>('/api/bot/watch/state'),
  saveBotWatchSettings: (patch: {
    enabled?: boolean;
    forwardTechnicalRules?: boolean;
    forwardAnomalyRedline?: boolean;
    pollIntervalSec?: number;
    newsStream?: {
      enabled?: boolean;
      sources?: string[];
      keywords?: string[] | string;
      matchWatchlist?: boolean;
      importantOnly?: boolean;
      pollIntervalSec?: number;
      maxPushPerCycle?: number;
      channels?: Array<'signal_stream' | 'feishu' | 'bark' | 'webhook'>;
      quietHours?: { start: string; end: string } | null;
      resetSeen?: boolean;
    };
  }) =>
    requestJson<BotWatchFullState>('/api/bot/watch/settings', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  mutateBotWatchAlert: (payload: Record<string, any>) =>
    requestJson<BotWatchFullState>('/api/bot/watch/alerts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  evaluateBotWatchAlertsNow: (ignoreCooldown = false, includeNews = false) =>
    requestJson<{
      ok: boolean;
      triggered: BotNotificationItem[];
      newsPushed?: BotNotificationItem[];
      newsFetchedCount?: number;
      watchState: BotWatchFullState;
    }>('/api/bot/watch/alerts/evaluate', {
      method: 'POST',
      body: JSON.stringify({ ignoreCooldown, includeNews }),
    }),
  pollBotWatchNewsNow: (opts?: { force?: boolean; ignoreSeen?: boolean }) =>
    requestJson<{
      ok: boolean;
      pushed: BotNotificationItem[];
      fetchedCount: number;
      matchedCount?: number;
      errors?: string[];
      checkedAt?: string;
      watchState: BotWatchFullState;
    }>('/api/bot/watch/news/poll', {
      method: 'POST',
      body: JSON.stringify(opts || { force: true }),
    }),
  mutateBotSchedule: (payload: Record<string, any>) =>
    requestJson<BotWatchFullState>('/api/bot/watch/schedules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runBotScheduleNow: (id: string) =>
    requestJson<{ ok: boolean; reportText: string; watchState: BotWatchFullState }>('/api/bot/watch/schedules/run', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  markBotNotificationsRead: (ids?: string[]) =>
    requestJson<BotWatchFullState>('/api/bot/watch/notifications/read', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
  // 模块一：可插拔数据源管理、Webhook 被动推流与五档/L2 盘口
  getDataSources: () => requestJson<DataSourceConfigResponse>('/api/data-sources'),
  saveDataSources: (patch: Record<string, any>) =>
    requestJson<DataSourceConfigResponse>('/api/data-sources', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  testDataSourceChannel: (channel: DataSourceChannelId, draft?: Record<string, any>) =>
    requestJson<{ ok: boolean; channel: string; mode: string; latencyMs: number; message: string }>(
      '/api/data-sources/test',
      {
        method: 'POST',
        body: JSON.stringify({ channel, draft }),
      }
    ),
  revealFeedWebhookToken: () =>
    requestJson<{ ok: boolean; webhookUrl: string; token: string }>('/api/data-sources/webhook-token', {
      method: 'POST',
      headers: { 'X-SRW-Local-Confirm': 'reveal-token' },
      body: JSON.stringify({}),
    }),
  sendTestWebhookFeed: () =>
    requestJson<{ ok: boolean; acceptedCount: number; totalStored: number }>('/api/feeds/ingest-test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getIngestedFeeds: (limit = 50) =>
    requestJson<{ ok: boolean; items: any[] }>(`/api/feeds/ingested?limit=${limit}`),
  clearIngestedFeeds: () =>
    requestJson<{ ok: boolean; totalStored: number }>('/api/feeds/ingested/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getStockOrderBook: (secid: string) =>
    requestJson<StockOrderBookResponse>(`/api/market/orderbook?secid=${encodeURIComponent(secid)}`),
  cancelJob: (jobId: string) =>
    requestJson<{ ok: boolean; job?: BackgroundJobSummary }>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  // Stage 4：Python + DuckDB 策略回测实验室
  getQuantEnv: () => requestJson<QuantEnvStatus>('/api/quant/env'),
  saveQuantConfig: (patch: {
    pythonPath?: string;
    dataDir?: string;
    defaultMarket?: string;
    defaultInitialCash?: number;
    accelMode?: QuantAccelMode;
    accelWorkers?: number;
    accelNumba?: boolean;
    accelWorkerCache?: boolean;
    accelGpuThreshold?: number;
    secContactName?: string;
    secContactEmail?: string;
  }) =>
    requestJson<QuantEnvStatus>('/api/quant/env/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  getQuantAccelStatus: () =>
    requestJson<{
      ok: boolean;
      available: boolean;
      config: QuantEnvStatus['config'];
      hardware: QuantHardwareCapabilities | null;
      workerStatus: QuantWorkerStatus;
    }>('/api/quant/accel/status'),
  runQuantHardwareBenchmark: (opts?: { days?: number; stocks?: number }) =>
    requestJson<QuantBenchmarkResult>('/api/quant/accel/benchmark', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),
  clearQuantWorkerCache: () =>
    requestJson<{ ok: boolean; cleared: number; workerStatus: QuantWorkerStatus }>('/api/quant/accel/cache/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  startQuantEnvSetup: () =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/quant/env/setup', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getQuantDataSummary: () => requestJson<QuantDataSummary>('/api/quant/data/summary'),
  getQuantUniverseDayCoverage: (day: string, signal?: AbortSignal) =>
    requestJson<{ ok: boolean; writeLocked?: boolean; pools: QuantUniverseDayCoverage[] }>(
      '/api/quant/data/universe-coverage' + (day ? '?date=' + encodeURIComponent(day) : ''), { signal }
    ),
  getQuantSymbolBars: (params: { symbol: string; market?: string; start?: string; end?: string; freq?: string }) => {
    const qs = new URLSearchParams();
    qs.set('symbol', params.symbol);
    if (params.market) qs.set('market', params.market);
    if (params.start) qs.set('start', params.start);
    if (params.end) qs.set('end', params.end);
    if (params.freq) qs.set('freq', params.freq);
    return requestJson<{
      ok: boolean;
      symbol: string;
      market: string;
      name: string;
      freq: string;
      bars: { time: string; open: number; high: number; low: number; close: number; volume: number; amount: number }[];
      error?: string;
    }>(`/api/quant/data/bars?${qs.toString()}`);
  },
  startQuantDataSync: (payload: {
    symbols: string[] | string;
    market?: string;
    start?: string;
    end?: string;
    freq?: string;
    source?: string;
    force?: boolean;
  }) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/quant/data/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  importQuantCsv: (payload: {
    symbol: string;
    market?: string;
    freq?: string;
    filePath?: string;
    csvText?: string;
    fileName?: string;
    volumeMultiplier?: number;
    name?: string;
    colMap?: Record<string, string>;
  }) =>
    requestJson<{ ok: boolean; result: any; summary: QuantDataSummary }>('/api/quant/data/import-csv', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  importQuantConstituents: (payload: { universeId: string; source: string; csvText: string }) =>
    requestJson<{ ok: boolean; universeId: string; intervalCount: number; source: string }>('/api/quant/data/import-csv', {
      method: 'POST',
      body: JSON.stringify({ ...payload, kind: 'constituents' }),
    }),
  listQuantStrategies: () => requestJson<{ ok: boolean; strategies: QuantStrategyItem[] }>('/api/quant/strategies'),
  saveQuantStrategy: (payload: Partial<QuantStrategyItem>) =>
    requestJson<{ ok: boolean; strategy: QuantStrategyItem }>('/api/quant/strategies', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deleteQuantStrategy: (id: string) =>
    requestJson<{ ok: boolean; deletedId: string }>(`/api/quant/strategies/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getQuantSkill: () =>
    requestJson<{
      ok: boolean;
      name: string;
      rootDir: string;
      ready: boolean;
      styles: { id: string; label: string; desc: string }[];
      files: { relPath: string; role: string; exists: boolean; bytes: number }[];
    }>('/api/quant/skill'),
  generateQuantStrategyFromCards: (payload: {
    cardIds: string[];
    market?: string;
    strategyStyle?: 'auto' | 'trend' | 'cross_section' | 'mean_reversion';
    extraRequirements?: string;
    provider?: AiProvider;
  }) =>
    requestJson<{
      ok: boolean;
      provider: string;
      model: string;
      latencyMs: number;
      skillContextMeta?: {
        skillName: string;
        requestedStyle: string;
        resolvedStyle: string;
        resolvedStyleLabel: string;
        loadedRefs: string[];
        charCount: number;
      };
      draft: { name: string; description: string; cardRefs: string[]; defaultParams: Record<string, any>; code: string };
    }>('/api/quant/strategies/from-cards', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  startQuantBacktest: (spec: Record<string, any>) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/quant/backtest/run', {
      method: 'POST',
      body: JSON.stringify(spec),
    }),
  cancelQuantBacktest: (jobId: string) =>
    requestJson<{ ok: boolean; job?: BackgroundJobSummary }>(`/api/quant/backtest/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  listQuantRuns: () => requestJson<{ ok: boolean; runs: BacktestRunSummary[] }>('/api/quant/runs'),
  getQuantRun: (runId: string) => requestJson<BacktestResultFull>(`/api/quant/runs/${encodeURIComponent(runId)}`),
  deleteQuantRun: (runId: string) =>
    requestJson<{ ok: boolean; deletedRunId: string }>(`/api/quant/runs/${encodeURIComponent(runId)}`, {
      method: 'DELETE',
    }),
  listPublishedStrategies: () =>
    requestJson<{
      ok: boolean;
      updatedAt: string | null;
      defaultActiveId: string;
      items: any[];
      presets: any[];
      allStrategies: any[];
    }>('/api/quant/published-strategies'),
  publishLiveStrategy: (payload: Record<string, any>) =>
    requestJson<{ ok: boolean; strategy: any; store: any }>('/api/quant/published-strategies', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deletePublishedStrategy: (id: string) =>
    requestJson<{ ok: boolean; deleted: boolean; store: any }>('/api/quant/published-strategies/delete', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  evaluateStrategySignals: (payload: { strategyId: string; secid?: string; timeframe?: string; klines?: DailyKlinePoint[] }) =>
    requestJson<{
      ok: boolean;
      strategy: { id: string; name: string; engineKind: string };
      signals: { date: string; barIndex: number; side: 'BUY' | 'SELL'; price: number; reason: string; strategyId: string; strategyName: string }[];
      latestSignal: { date: string; side: 'BUY' | 'SELL'; price: number; reason: string; barsAgo: number } | null;
      inPosition: boolean;
      buyCount: number;
      sellCount: number;
    }>('/api/quant/strategy-signals/evaluate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  evaluateStrategyBatch: (payload: { strategyId: string; secids: string[]; timeframe?: string }) =>
    requestJson<{
      ok: boolean;
      strategy: { id: string; name: string; engineKind: string };
      timeframe: string;
      results: Record<
        string,
        {
          secid: string;
          latestSignal: { date: string; side: 'BUY' | 'SELL'; price: number; reason: string; barsAgo: number } | null;
          inPosition: boolean;
          buyCount: number;
          sellCount: number;
        }
      >;
    }>('/api/quant/strategy-signals/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  screenLiveMarketStocks: (payload: QuantScreenerRequest) =>
    requestJson<QuantScreenerResponse>('/api/quant/screen-live', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  // A 股半自动交易计划卡 & 可选券商官方 MiniQMT 本地合规插件槽位
  getExecutionSlot: () => requestJson<ExecutionSlotStateResponse>('/api/execution/slot'),
  saveExecutionSlot: (payload: Record<string, any>) =>
    requestJson<ExecutionSlotStateResponse>('/api/execution/slot', {
      method: 'POST',
      headers: { 'X-SRW-Local-Confirm': 'execution-slot-write' },
      body: JSON.stringify(payload),
    }),
  probeExecutionSlot: (payload?: Record<string, any>) =>
    requestJson<MiniQmtProbeResult>('/api/execution/slot/probe', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  calcTradePlanCard: (payload: Record<string, any>) =>
    requestJson<Record<string, any>>('/api/execution/plan-card/calc', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  bootstrapTradePlanCard: (payload: Record<string, any>) =>
    requestJson<Record<string, any>>('/api/execution/plan-card/bootstrap', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  // Stage U2：原生目录选择、盘中闪念速记与全量备份 ZIP 还原
  getSidebarSummary: () =>
    requestJson<{
      ok: boolean;
      intelPendingCount: number;
      techAlertCount: number;
      techHighSeverityCount: number;
      enabledTechRules: number;
      unreadBotAlerts: number;
      updatedAt: string;
    }>('/api/workbench/sidebar-summary'),
  pickFolder: (title?: string) =>
    requestJson<{
      ok: boolean;
      cancelled: boolean;
      path: string;
      message?: string;
      error?: string;
      errorCode?: string;
      inProgress?: boolean;
    }>('/api/app/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  listQuickNotes: (workspaceRoot?: string) =>
    requestJson<{ ok: boolean; items: any[] }>('/api/quick-notes', { headers: getWorkspaceHeaders(workspaceRoot) }),
  addQuickNote: (payload: { text: string; symbol?: string; symbolName?: string; tag?: string }, workspaceRoot?: string) =>
    requestJson<{ ok: boolean; item: any; items: any[] }>('/api/quick-notes', {
      method: 'POST',
      headers: getWorkspaceHeaders(workspaceRoot),
      body: JSON.stringify(payload),
    }),
  deleteQuickNote: (id: string, workspaceRoot?: string) =>
    requestJson<{ ok: boolean; deleted: boolean; items: any[] }>(`/api/quick-notes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getWorkspaceHeaders(workspaceRoot),
    }),
  markQuickNoteConverted: (id: string, target: string) =>
    requestJson<{ ok: boolean; item: any; items: any[] }>('/api/quick-notes/convert', {
      method: 'POST',
      headers: getWorkspaceHeaders(),
      body: JSON.stringify({ id, target }),
    }),
  previewBackupZip: (zipBase64: string) =>
    requestJson<{ workspace: string; createdAt: string | null; kbMode: string; targetKbMode: string; token: string;
      changes: Record<'add' | 'replace' | 'clear' | 'same', string[]> }>('/api/backups/preview-zip', {
      method: 'POST', body: JSON.stringify({ zipBase64 }),
    }),
  importBackupZip: (zipBase64: string, expectedToken?: string) =>
    requestJson<{
      ok: boolean;
      preRestoreBackupId: string;
      restoredMarkdown: string[];
      restoredKb: string[];
      restoredState: string[];
      skippedCount: number;
      auditRecorded?: boolean;
      auditError?: string;
    }>('/api/backups/import-zip', {
      method: 'POST',
      headers: { 'X-SRW-Local-Confirm': 'backup-zip-restore' },
      body: JSON.stringify({ zipBase64, expectedToken }),
    }),
  // Stage U3：机构级操作审计日志
  getAuditTrail: (params?: { category?: string; q?: string; limit?: number }) => {
    const sp = new URLSearchParams();
    if (params?.category) sp.set('category', params.category);
    if (params?.q) sp.set('q', params.q);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return requestJson<{
      ok: boolean;
      total: number;
      filteredTotal: number;
      categoryCounts: Record<string, number>;
      items: {
        id: string;
        timestamp: string;
        category: string;
        action: string;
        summary: string;
        targetIds: string[];
        backupId: string | null;
        actor: string;
      }[];
    }>(`/api/maintenance/audit-trail${qs ? `?${qs}` : ''}`);
  },
  // Three Libraries v2 (kb-v2) 混合检索 / 活视图 / 时效巡检 / 单卡时间轴 / 双模迁移与导出
  kbSearch: (
    params: {
      q?: string;
      ticker?: string;
      regime?: string;
      domain?: string;
      chain?: string;
      kinds?: string | string[];
      limit?: number;
    },
    signal?: AbortSignal
  ) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.ticker) sp.set('ticker', params.ticker);
    if (params.regime) sp.set('regime', params.regime);
    if (params.domain) sp.set('domain', params.domain);
    if (params.chain) sp.set('chain', params.chain);
    if (params.kinds) sp.set('kinds', Array.isArray(params.kinds) ? params.kinds.join(',') : params.kinds);
    if (params.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return requestJson<KbSearchResponse>(`/api/kb/search${qs ? `?${qs}` : ''}`, signal ? { signal } : undefined);
  },
  kbTopics: () =>
    requestJson<{ ok: boolean; kbMode?: 'v1' | 'v2'; topics: KbTopicView[] }>('/api/kb/topics'),
  kbPlaybooks: () =>
    requestJson<{ ok: boolean; available: boolean; items: { file: string; title: string; bytes: number; updatedAt: string }[] }>('/api/kb/playbooks'),
  kbReadPlaybook: (file: string) =>
    requestJson<{ ok: boolean; file: string; bytes: number; updatedAt: string; content: string }>(
      `/api/kb/playbooks/read?file=${encodeURIComponent(file)}`
    ),
  kbHlgStatus: () =>
    requestJson<{ ok: boolean; online: boolean; portResponded?: boolean; status: number | null; url: string; latencyMs: number }>('/api/kb/hlg-status'),
  kbSynthesizeTopic: (topicId: string, provider?: AiProvider) =>
    requestJson<{
      ok: boolean;
      topicId: string;
      draftSummary: string;
      provider?: string;
      model?: string;
      latencyMs?: number;
    }>('/api/kb/topics/synthesize', {
      method: 'POST',
      body: JSON.stringify(provider ? { topicId, provider } : { topicId }),
    }),
  retryMutation: (operationId: string, expectedWorkspaceRoot: string) =>
    requestJson<{ ok: boolean; commitState: Record<string,string> }>('/api/mutate/retry', {
      headers: getWorkspaceHeaders(),
      method: 'POST', body: JSON.stringify({ operationId, expectedWorkspaceRoot }),
    }),
  kbGovernance: (view: string, id: string, signal: AbortSignal, from = '', to = '') =>
    requestJson<Record<string, any>>('/api/kb/governance/' + view + '?' + new URLSearchParams({ id, from, to }), { signal, headers: getWorkspaceHeaders() }),
  kbSaveTopicSummary: (topicId: string, summaryMarkdown: string, expectedTargetSha256: string) =>
    requestJson<{ ok: boolean; topic?: KbTopicView; filePath?: string; commitState?: Record<string, string>; committed?: boolean; operationId?: string }>('/api/kb/topics/save-summary', {
      headers: getWorkspaceHeaders(),
      method: 'POST',
      body: JSON.stringify({ topicId, summaryMarkdown, expectedTargetSha256 }),
    }),
  kbStale: (date?: string) =>
    requestJson<{ ok?: boolean } & KbStaleReport>(
      `/api/kb/stale${date ? `?date=${encodeURIComponent(date)}` : ''}`
    ),
  kbCardTimeline: (id: string) =>
    requestJson<KbCardTimelineResponse>(`/api/kb/card/timeline?id=${encodeURIComponent(id)}`),
  kbMigrateFromV1: (force = false) =>
    requestJson<{
      ok: boolean;
      kbDir?: string;
      kbMode?: 'v2';
      summary?: Record<string, any>;
      stats?: Record<string, any>;
      verified?: boolean;
      message?: string;
    }>('/api/kb/migrate-from-v1', {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  kbExportMonolith: () =>
    requestJson<{
      ok: boolean;
      methodologySnapshot?: { path: string; bytes: number; cardCount: number; conflictCount: number };
      cognitionSnapshot?: { path: string; bytes: number; cardCount: number };
      files?: string[];
      message?: string;
    }>('/api/kb/export-monolith', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // --- SRW Agent Memory System ---
  getBotAnswerBasis: (answerId: string) =>
    requestJson<import('./types').BotAnswerBasis>(`/api/bot/answers/${encodeURIComponent(answerId)}/basis`),
  correctBotAnswer: (answerId: string, payload: {
    operationId: string; kind: import('./types').BotCorrectionKind; detail: string; evidenceText?: string;
  }) =>
    requestJson<{ ok: boolean; correction: import('./types').BotCorrection; savedMemories?: number }>(
      `/api/bot/answers/${encodeURIComponent(answerId)}/corrections`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  updateBotLesson: (answerId: string, lessonId: string, action: 'not_applicable' | 'revoke') =>
    requestJson<{ ok: boolean; status: 'active' | 'revoked' }>(
      `/api/bot/answers/${encodeURIComponent(answerId)}/lesson`,
      { method: 'POST', body: JSON.stringify({ lessonId, action }) }
    ),
  getMemoryOverview: (forceRefreshProfile = false) =>
    requestJson<import('./types').AgentMemoryOverviewResponse>(
      `/api/memory/overview${forceRefreshProfile ? '?forceProfile=1' : ''}`
    ),
  searchMemories: (params: {
    q?: string;
    category?: string;
    includeSuperseded?: boolean;
    includePending?: boolean;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.category) qs.set('category', params.category);
    if (params.includeSuperseded) qs.set('includeSuperseded', '1');
    if (params.includePending) qs.set('includePending', '1');
    if (params.limit) qs.set('limit', String(params.limit));
    return requestJson<import('./types').AgentMemorySearchResponse>(`/api/memory/search?${qs.toString()}`);
  },
  getMemoryMarkdown: () =>
    requestJson<{ ok: boolean; markdown: string }>('/api/memory/markdown'),
  createMemoryEntry: (payload: {
    category: import('./types').AgentMemoryCategory;
    content: string;
    pinned?: boolean;
    taskScope?: import('./types').AgentMemoryTaskScope;
    operationId?: string;
    tags?: string[];
    source?: import('./types').AgentMemorySource;
    supersedeTargetId?: string | null;
    supersedeReason?: string | null;
  }) =>
    requestJson<{ ok: boolean; entry: import('./types').AgentMemoryEntry }>('/api/memory/entries', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMemoryEntry: (
    id: string,
    patch: {
      action?: 'approve' | 'reject';
      content?: string;
      category?: import('./types').AgentMemoryCategory;
      pinned?: boolean;
      taskScope?: import('./types').AgentMemoryTaskScope;
      expectedRevision?: number;
      operationId?: string;
      tags?: string[];
    }
  ) =>
    requestJson<{ ok: boolean; entry?: import('./types').AgentMemoryEntry; error?: string }>(
      `/api/memory/entries/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    ),
  deleteMemoryEntry: (id: string, hard = false) =>
    requestJson<{ ok: boolean; removed?: import('./types').AgentMemoryEntry | null; error?: string }>(
      `/api/memory/entries/${encodeURIComponent(id)}${hard ? '?hard=1' : ''}`,
      { method: 'DELETE' }
    ),
  consolidateMemories: (payload?: { provider?: AiProvider; forceLlm?: boolean; skipLlm?: boolean }) =>
    requestJson<{
      ok: boolean;
      usedLlm?: boolean;
      skipped?: boolean;
      reason?: string;
      committed?: { op: string; entry: import('./types').AgentMemoryEntry }[];
      pendingProposals?: import('./types').AgentMemoryEntry[];
    }>('/api/memory/consolidate', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  rebuildMemoryIndex: () =>
    requestJson<{ ok: boolean; indexedCount?: number; engine?: string; error?: string }>('/api/memory/rebuild-index', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getMemoryConfig: () =>
    requestJson<{ ok: boolean; config: import('./types').AgentMemorySafeConfig }>('/api/memory/config'),
  saveMemoryConfig: (patch: {
    providerId?: 'local_markdown_sqlite' | 'external_http_mem0';
    autoDistillEnabled?: boolean;
    preCompactionFlushEnabled?: boolean;
    injectIntoDailyReview?: boolean;
    injectIntoJudgment?: boolean;
    focusHalfLifeDays?: number;
    externalHttp?: {
      enabled?: boolean;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      userId?: string;
      timeoutMs?: number;
      dualWriteLocal?: boolean;
    };
  }) =>
    requestJson<{ ok: boolean; config: import('./types').AgentMemorySafeConfig }>('/api/memory/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  testMemoryProvider: () =>
    requestJson<{ ok: boolean; status?: number; latencyMs?: number; message?: string; error?: string }>(
      '/api/memory/provider/test',
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),

  // --- 雪球个人数据源连接器（个人本地版） ---
  getXueqiuConfig: () =>
    requestJson<{
      ok: boolean;
      config: import('./types').XueqiuSafeConfig;
      bookmarklet: import('./types').XueqiuBookmarkletInfo;
    }>('/api/xueqiu/config'),
  saveXueqiuConfig: (patch: Record<string, unknown>) =>
    requestJson<{
      ok: boolean;
      config: import('./types').XueqiuSafeConfig;
      bookmarklet: import('./types').XueqiuBookmarkletInfo;
    }>('/api/xueqiu/config', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  testXueqiuConnection: (cookie?: string) =>
    requestJson<{
      ok: boolean;
      sessionExpired?: boolean;
      latencyMs?: number;
      userId?: string;
      screenName?: string;
      watchlistGroupCount?: number;
      message: string;
      config: import('./types').XueqiuSafeConfig;
    }>('/api/xueqiu/test', {
      method: 'POST',
      body: JSON.stringify(cookie ? { cookie } : {}),
    }),
  getXueqiuHot: (market: 'all' | 'cn' | 'us' | 'hk' = 'all', size = 20) =>
    requestJson<{
      ok: boolean;
      market: string;
      fetchedAt: string;
      items: import('./types').XueqiuHotStockItem[];
    }>(`/api/xueqiu/hot?market=${encodeURIComponent(market)}&size=${size}`),
  getXueqiuFlash: (count = 20) =>
    requestJson<{
      ok: boolean;
      fetchedAt: string;
      items: import('./types').XueqiuFlashItem[];
    }>(`/api/xueqiu/flash?count=${count}`),
  getXueqiuDiscussions: (secidOrSymbol: string, sort: 'alpha' | 'time' = 'alpha', count = 12, force = false) =>
    requestJson<{
      ok: boolean;
      xueqiuSymbol: string;
      sort: string;
      fetchedAt: string;
      posts: import('./types').XueqiuPostItem[];
    }>(
      `/api/xueqiu/discussions?secid=${encodeURIComponent(secidOrSymbol)}&sort=${sort}&count=${count}${force ? '&force=1' : ''}`
    ),
  getXueqiuStockProfile: (secidOrSymbol: string, force = false) =>
    requestJson<import('./types').XueqiuStockProfileResponse>(
      `/api/xueqiu/profile?secid=${encodeURIComponent(secidOrSymbol)}${force ? '&force=1' : ''}`
    ),
  getXueqiuCube: (symbol: string, force = false) =>
    requestJson<import('./types').XueqiuCubeData>(
      `/api/xueqiu/cube?symbol=${encodeURIComponent(symbol)}${force ? '&force=1' : ''}`
    ),
  getXueqiuWatchlist: () =>
    requestJson<import('./types').XueqiuWatchlistResponse>('/api/xueqiu/watchlist'),
  importXueqiuWatchlist: (payload?: { items?: import('./types').XueqiuWatchlistItem[]; groupOverride?: string }) =>
    requestJson<{
      ok: boolean;
      addedCount: number;
      skippedCount: number;
      totalAfter: number;
    }>('/api/xueqiu/watchlist/import', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),
  importXueqiuClip: (payload: unknown, options?: { route?: import('./types').IntelRoute; autoImportWatchlist?: boolean }) =>
    requestJson<{
      ok: boolean;
      importedPosts: number;
      importedWatchlist: number;
      importedCubes: number;
      importedQuotes: number;
      watchlistAdded?: number;
      config: import('./types').XueqiuSafeConfig;
    }>('/api/xueqiu/clip/import', {
      method: 'POST',
      body: JSON.stringify({
        payload,
        route: options?.route || 'cognition',
        autoImportWatchlist: Boolean(options?.autoImportWatchlist),
      }),
    }),
  clearXueqiuClips: () =>
    requestJson<{ ok: boolean; config: import('./types').XueqiuSafeConfig }>('/api/xueqiu/clip/clear', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getXueqiuLoginWindowStatus: () =>
    requestJson<import('./types').XueqiuLoginWindowStatus>('/api/xueqiu/login-window/status'),
  startXueqiuLoginWindow: (options?: { fresh?: boolean }) =>
    requestJson<import('./types').XueqiuLoginWindowStatus>('/api/xueqiu/login-window/start', {
      method: 'POST',
      body: JSON.stringify({ fresh: Boolean(options?.fresh) }),
    }),
  captureXueqiuLoginWindowNow: () =>
    requestJson<import('./types').XueqiuLoginWindowStatus>('/api/xueqiu/login-window/capture', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  cancelXueqiuLoginWindow: () =>
    requestJson<import('./types').XueqiuLoginWindowStatus>('/api/xueqiu/login-window/cancel', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // --- 模块 D：统一公司投研底座（A 股 / 港股 / 美股） ---
  getCompanyAnnual: (query: string, refresh = false, signal?: AbortSignal) =>
    requestJson<import('./components/CompanyResearchTab').CompanyAnnualResearch>(
      `/api/company/annual?${new URLSearchParams({ query, refresh: String(refresh) }).toString()}`,
      signal ? { signal } : undefined
    ),
  getCompanyKeywords: (query: string, year: number, compareYear = year - 1, refresh = false, signal?: AbortSignal) =>
    requestJson<import('./components/CompanyResearchTab').CompanyKeywordsResearch>(
      `/api/company/keywords?${new URLSearchParams({
        query,
        year: String(year),
        compareYear: String(compareYear),
        ...(refresh ? { refresh: 'true' } : {}),
      }).toString()}`,
      signal ? { signal } : undefined
    ),
  compareCompanies: (queries: string[], signal?: AbortSignal) =>
    requestJson<{
      ok: boolean;
      companies: import('./components/CompanyResearchTab').CompanyAnnualResearch[];
      errors: { query: string; error: string }[];
    }>('/api/company/compare', {
      method: 'POST',
      body: JSON.stringify({ queries }),
      ...(signal ? { signal } : {}),
    }),
  importCompanyReport: (body: import('./components/CompanyResearchTab').CompanyReportImport, signal?: AbortSignal) =>
    requestJson<import('./components/CompanyResearchTab').CompanyReportImportResult>('/api/company/import-report', {
      method: 'POST',
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    }),
  downloadValuationModelXlsx: async (body: {
    query?: string;
    companyName?: string;
    symbol?: string;
    currency?: string;
    dataCutoff?: string;
    annual?: Record<string, any>[];
    peers?: Record<string, any>[];
    drivers?: Record<string, any>;
  }) => {
    const combined = createCombinedTimeoutSignal(60_000);
    let res: Response;
    try {
      res = await fetch('/api/company/valuation-model.xlsx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SRW-Client': 'workbench', ...getWorkspaceHeaders() },
        body: JSON.stringify(body),
        signal: combined.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const m = cd.match(/filename\*=UTF-8''([^;]+)/i);
      const filename = m ? decodeURIComponent(m[1]) : `${body.symbol || body.companyName || 'valuation'}_model.xlsx`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      return { ok: true, filename };
    } catch (err: any) {
      if (combined.didTimeout()) {
        throw new Error('导出估值模型超时（>60s），请稍后重试');
      }
      throw err;
    } finally {
      combined.cleanup();
    }
  },

  // --- 模块 E：统一四类观察锚核验与人工拍板收件箱 ---
  getAnchorsOverview: (asOfDate?: string) =>
    requestJson<any>(`/api/anchors/overview${asOfDate ? `?asOfDate=${encodeURIComponent(asOfDate)}` : ''}`),
  verifyAnchor: (anchorId: string, provider?: AiProvider, asOfDate?: string) =>
    requestJson<any>('/api/anchors/verify', {
      method: 'POST',
      body: JSON.stringify({ anchorId, provider, asOfDate }),
    }),
  verifyAnchorsBatch: (payload: { anchorIds?: string[]; maxCount?: number; provider?: AiProvider; asOfDate?: string }) =>
    requestJson<any>('/api/anchors/verify-batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  deferAnchor: (anchorId: string, deferredUntil: string, note?: string) =>
    requestJson<any>('/api/anchors/defer', {
      method: 'POST',
      body: JSON.stringify({ anchorId, deferredUntil, note }),
    }),
  reopenAnchor: (anchorId: string) =>
    requestJson<any>('/api/anchors/reopen', {
      method: 'POST',
      body: JSON.stringify({ anchorId }),
    }),
  buildAnchorProposalBatch: (payload: { proposalId: string; operations: any[]; verdict?: string; date?: string }) =>
    requestJson<any>('/api/anchors/proposals/build-batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  commitAnchorProposal: (payload: { proposalId: string; backupId?: string | null; verdict?: string; note?: string }) =>
    requestJson<any>('/api/anchors/proposals/commit', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  resolveAnchorProposal: (payload: { proposalId: string; action: 'reject' | 'defer'; deferredUntil?: string; note?: string }) =>
    requestJson<any>('/api/anchors/proposals/resolve', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  importPeriodicProposalsToAnchorInbox: (payload: { proposals: any[]; periodLabel?: string; startDate?: string; endDate?: string }) =>
    requestJson<any>('/api/anchors/proposals/import-periodic', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runPostMarketAnchorScan: (payload?: { maxPerDay?: number; provider?: AiProvider }) =>
    requestJson<any>('/api/scheduler/run-anchor-scan', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  // --- 模块 F：私募级量化引擎（全市场断点同步 / PIT多因子选股 / IC检验 / Walk-Forward） ---
  getQuantTemplates: () =>
    requestJson<{ ok: boolean; templates: QuantPrivateFundTemplate[]; factors: QuantFactorDef[]; factorCount: number }>('/api/quant/templates'),
  startQuantUniverseSync: (payload: QuantUniverseSyncRequest) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/quant/data/sync-universe', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  startQuantFundamentalsSync: (payload: {
    universeId?: string;
    resume?: boolean;
    force?: boolean;
    maxSymbols?: number | null;
  }) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/quant/data/sync-fundamentals', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  screenQuantFullMarket: (payload: QuantScreenerRequest) =>
    requestJson<QuantScreenerResponse>('/api/quant/screen', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runQuantFactorIc: (payload: QuantPanelRequest) =>
    requestJson<QuantFactorIcResponse>('/api/quant/factor-ic', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runQuantParamSweep: (payload: QuantParamSweepRequest, signal?: AbortSignal) =>
    requestJson<QuantParamSweepResponse>('/api/quant/param-sweep', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),
  releaseQuantFabric: (releaseGpu = true) =>
    requestJson<{ ok: boolean; released?: boolean; detail?: any }>('/api/quant/fabric/release', {
      method: 'POST',
      body: JSON.stringify({ releaseGpu }),
    }),
  startQuantWalkForward: (payload: QuantPanelRequest) =>
    requestJson<{ ok: boolean; job: BackgroundJobSummary }>('/api/quant/walk-forward', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getQuantWalkForwardJob: (jobId: string, signal?: AbortSignal) =>
    requestQuantWalkForwardArchive<{ ok: boolean; job: BackgroundJobDetail }>('/api/jobs/' + encodeURIComponent(jobId), signal),
  getQuantWalkForwardResult: (wfId: string, signal?: AbortSignal) =>
    requestQuantWalkForwardArchive<QuantWalkForwardResult>('/api/quant/walk-forward/' + encodeURIComponent(wfId), signal),

  // --- 市场温度与大盘仓位中心 ---
  getMarketShadowObservation: (asOfDate: string | null, signal?: AbortSignal) =>
    requestJson<ShadowObservationResponse>(
      '/api/market-temp/shadow-observation' + (asOfDate ? '?asOfDate=' + encodeURIComponent(asOfDate) : ''), { signal }
    ),
  getIntradayTemperature: (signal?: AbortSignal) =>
    requestJson<IntradayTemperatureSnapshot>('/api/market-temp/intraday', { cache: 'no-store', signal }),

  getMarketTempConfirmedCards: (signal?: AbortSignal) =>
    requestJson<{ cards: MarketTempConfirmedCard[] }>('/api/market-temp/confirmed-cards', { signal }),
  getMarketTempSectorHeat: (signal?: AbortSignal) =>
    requestJson<{ rows: MarketTempSectorHeatItem[] }>('/api/market-temp/sector-heat', { signal }),

  getMarketTempOverview: (market: MarketTempMarket = 'CN', indexId = '', days = 120, deferSector = false): Promise<MarketTempOverviewResponse> => {
    const key = `${market}|${indexId}|${days}|${deferSector}`;
    const now = Date.now();
    const cached = marketTempOverviewCache.get(key);
    if (cached && cached.expiresAt > now) {
      return Promise.resolve(cached.data);
    }
    const inflight = marketTempOverviewInflight.get(key);
    if (inflight) return inflight;
    const qs = new URLSearchParams({ market, days: String(days) });
    if (indexId) qs.set('index', indexId);
    if (deferSector) qs.set('deferSector', '1');
    const req = requestJson<MarketTempOverviewResponse>(`/api/market-temp/overview?${qs.toString()}`)
      .then((res) => {
        if (res?.ok) {
          marketTempOverviewCache.set(key, { expiresAt: Date.now() + MARKET_TEMP_OVERVIEW_CACHE_TTL_MS, data: res });
        }
        return res;
      })
      .finally(() => {
        marketTempOverviewInflight.delete(key);
      });
    marketTempOverviewInflight.set(key, req);
    return req;
  },
  getMarketTempIndexAnalysis: (
    market: MarketTempMarket = 'CN',
    indexId = '',
    tf: 'day' | 'week' = 'day',
    drawdownPct = 0,
    targetVolPct = 10,
    regime: MarketTempRegimeOverride = 'auto'
  ) => {
    const qs = new URLSearchParams({
      market,
      tf,
      drawdownPct: String(drawdownPct),
      targetVolPct: String(targetVolPct),
      regime,
    });
    if (indexId) qs.set('index', indexId);
    return requestJson<MarketTempIndexAnalysisResponse>(`/api/market-temp/index-analysis?${qs.toString()}`);
  },
  refreshMarketTemp: (market?: MarketTempMarket) => {
    marketTempOverviewCache.clear();
    return requestJson<{ ok: boolean; asOfDate?: string }>('/api/market-temp/refresh', {
      method: 'POST',
      body: JSON.stringify({ market: market || 'CN' }),
    });
  },
  getMarketTempSummary: (asOfDate?: string | null, force = false): Promise<MarketTempSummaryResponse> => {
    const qs = new URLSearchParams();
    if (asOfDate && String(asOfDate).trim()) qs.set('asOfDate', String(asOfDate).trim());
    if (force) qs.set('force', '1');
    const qStr = qs.toString();
    return requestJson<MarketTempSummaryResponse>(`/api/market-temp/summary${qStr ? `?${qStr}` : ''}`);
  },

  // --- 六向优化大版本（2026-12-08）接口 ---
  getBottomDiagnostics: (
    params?: { asOfDate?: string | null; forceRefresh?: boolean; market?: string },
    signal?: AbortSignal
  ): Promise<BottomDiagnosticsResponse> => {
    const qs = new URLSearchParams();
    if (params?.asOfDate && String(params.asOfDate).trim()) qs.set('asOfDate', String(params.asOfDate).trim());
    if (params?.forceRefresh) qs.set('forceRefresh', '1');
    if (params?.market) qs.set('market', params.market);
    const qStr = qs.toString();
    return requestJson<BottomDiagnosticsResponse>(`/api/market/bottom-diagnostics${qStr ? `?${qStr}` : ''}`, { signal });
  },

  getTradeAnchors: (secidOrCode: string, signal?: AbortSignal): Promise<TradeAnchorsResponse> => {
    const qs = new URLSearchParams({ secid: String(secidOrCode || '').trim() });
    return requestJson<TradeAnchorsResponse>(`/api/trade/anchors?${qs.toString()}`, { signal });
  },

  runContradictionAudit: (payload: {
    packet?: any;
    temperature?: any;
    bottomDiagnostics?: any;
    threeChannelScan?: any;
    frozenMaturities?: any;
    asOfDate?: string | null;
  }): Promise<ContradictionAuditResponse> =>
    requestJson<ContradictionAuditResponse>('/api/contradictions/audit', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  exportBriefHtml: (payload: ExportBriefHtmlRequest): Promise<ExportBriefHtmlResponse> =>
    requestJson<ExportBriefHtmlResponse>('/api/briefs/export-html', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  freezeThreeChannelSnapshot: (payload: Record<string, any>) =>
    requestJson<{ ok: boolean; freezeBatchId?: string; sha256?: string; memberCount?: number; [key: string]: any }>(
      '/api/quant/frozen-rankings/freeze-three-channel',
      {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      }
    ),

  getThreeChannelVetoAudit: (
    params?: { limitBatches?: number; sourceLayer?: string; universeId?: string; horizonDays?: number },
    signal?: AbortSignal
  ): Promise<ThreeChannelVetoAuditResponse> => {
    const qs = new URLSearchParams();
    if (params?.limitBatches != null) qs.set('limitBatches', String(params.limitBatches));
    if (params?.sourceLayer) qs.set('sourceLayer', params.sourceLayer);
    if (params?.universeId) qs.set('universeId', params.universeId);
    if (params?.horizonDays != null) qs.set('horizonDays', String(params.horizonDays));
    const qStr = qs.toString();
    return requestJson<ThreeChannelVetoAuditResponse>(
      `/api/quant/frozen-rankings/three-channel-veto-audit${qStr ? `?${qStr}` : ''}`,
      { signal }
    );
  },

  // --- 秋水藏锋复盘体系 Wave 1–3（催化池 & 黑底晚间调研定价看板） ---
  getCatalystPool: (
    date?: string,
    options?: { cutoff?: string },
    signal?: AbortSignal
  ): Promise<CatalystPoolResponse> => {
    const qs = new URLSearchParams();
    if (date) qs.set('date', date);
    if (options?.cutoff) qs.set('cutoff', options.cutoff);
    const qStr = qs.toString();
    return requestJson<CatalystPoolResponse>(`/api/intel/catalyst-pool${qStr ? `?${qStr}` : ''}`, { signal });
  },

  refreshCatalystPool: (payload?: {
    date?: string;
    force?: boolean;
    cutoff?: string;
  }): Promise<CatalystPoolResponse> =>
    requestJson<CatalystPoolResponse>('/api/intel/catalyst-pool/refresh', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  getEveningBoard: (
    date?: string,
    options?: { cutoff?: string },
    signal?: AbortSignal
  ): Promise<EveningBoardResponse> => {
    const qs = new URLSearchParams();
    if (date) qs.set('date', date);
    if (options?.cutoff) qs.set('cutoff', options.cutoff);
    const qStr = qs.toString();
    return requestJson<EveningBoardResponse>(`/api/intel/evening-board${qStr ? `?${qStr}` : ''}`, { signal });
  },

  generateEveningBoard: (payload?: {
    date?: string;
    provider?: AiProvider;
    forceRefreshCatalyst?: boolean;
    cutoff?: string;
  }): Promise<EveningBoardResponse> =>
    requestJson<EveningBoardResponse>('/api/intel/evening-board/generate', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  estimateCatalystValuation: (
    payload: CatalystValuationEstimateRequest,
    signal?: AbortSignal
  ): Promise<CatalystValuationEstimateResult> =>
    requestJson<CatalystValuationEstimateResult>('/api/intel/evening-board/estimate', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  stageEveningCardToCognition: (payload: {
    date?: string;
    cardId?: string;
    card?: EveningEventCard;
  }): Promise<{
    ok: boolean;
    staged?: boolean;
    batchId?: string;
    cid?: string;
    candidate?: any;
    message?: string;
    error?: string;
  }> =>
    requestJson('/api/intel/evening-board/stage-cognition', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Open API / Stdio MCP 令牌管理（仅本机工作台同源上下文）
  listOpenApiTokens: (includeRevoked = true) =>
    requestJson<{
      ok: boolean;
      workspaceId: string;
      grants: OpenApiTokenGrant[];
      workspaceRoot?: string;
      mcpEntry?: string;
      draftEnabled?: boolean;
    }>(`/api/open/v1/tokens?includeRevoked=${includeRevoked ? 'true' : 'false'}`, {
      headers: getWorkspaceHeaders(),
    }),

  issueOpenApiToken: (payload: { label?: string; scopes: string[]; ttlSeconds?: number }) =>
    requestJson<{
      ok: boolean;
      token: string;
      grant: OpenApiTokenGrant;
    }>('/api/open/v1/tokens', {
      method: 'POST',
      headers: getWorkspaceHeaders(),
      body: JSON.stringify(payload),
    }),

  revokeOpenApiToken: (tokenId: string, reason = 'revoked_from_workbench_ui') =>
    requestJson<{
      ok: boolean;
      grant?: OpenApiTokenGrant;
    }>(`/api/open/v1/tokens/${encodeURIComponent(tokenId)}/revoke`, {
      method: 'POST',
      headers: getWorkspaceHeaders(),
      body: JSON.stringify({ reason }),
    }),
};

export interface OpenApiTokenGrant {
  tokenId: string;
  tokenPrefix: string;
  emailPrincipal: string;
  workspaceId: string;
  workspaceRoot?: string | null;
  scopes: string[];
  label: string;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason?: string | null;
  approvalState?: string;
  expired?: boolean;
}

export * as phase1Client from './services/phase1-client';
export { quantV2 } from './services/quant-v2-client';
