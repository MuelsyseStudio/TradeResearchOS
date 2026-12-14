import { getClientWorkspaceRoot } from '../api';
import type {
  CrossPairTimingWarning,
  DualMetricJudgmentStats,
  JudgmentDraftEvidenceBundle,
  JudgmentEvidenceRef,
  JudgmentTrackerResponsePhase2,
  LocalCoverageItem,
  LocalCoverageStatus,
  PacketQualityGateResult,
  PacketQualityGrade,
  Phase2AiJudgmentStartPayload,
  Phase2AiJudgmentStartResponse,
  Phase2LlmErrorAlert,
  QuoteTimeKind,
  QuoteTimeKindLabel,
  RepairFreq,
  RatingMonotonicityResult,
  RepairCapability,
  SymbolRepairPayload,
  SymbolRepairResponse,
  WatchlistLocalCoverageResponse,
  WatchlistQuoteProvenance,
} from '../types/phase2-watchlist';
import type { StockResearchPacket } from '../types';

const WORKBENCH_HEADERS: Record<string, string> = {
  'X-SRW-Client': 'workbench',
};

function encodeWorkspaceHeader(ws: string): string {
  try {
    return encodeURIComponent(ws);
  } catch {
    return ws;
  }
}

function buildWorkspaceHeaders(workspaceRoot?: string): Record<string, string> {
  const ws = String(workspaceRoot || getClientWorkspaceRoot() || '').trim();
  return ws
    ? { ...WORKBENCH_HEADERS, 'X-SRW-Workspace': encodeWorkspaceHeader(ws) }
    : { ...WORKBENCH_HEADERS };
}

export const PIPELINE_CHANGED_EVENT = 'srw-pipeline-changed';

export function emitPipelineChanged(detail?: unknown) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PIPELINE_CHANGED_EVENT, { detail }));
  }
}

/* ============================================================================
   1. Watchlist Quote Provenance Normalization (Honest Timing — Never fetchedAt)
   ============================================================================ */

export const QUOTE_TIME_KIND_LABELS: Record<QuoteTimeKind, QuoteTimeKindLabel> = {
  direct_quote: '直接报价',
  intraday_last: '分时末点',
  prev_close: '上次收盘',
  time_unknown: '时点未知',
};

function normalizeTimeKind(raw: unknown): QuoteTimeKind {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'direct_quote' || s === 'intraday_last' || s === 'prev_close' || s === 'time_unknown') {
    return s;
  }
  return 'time_unknown';
}

/**
 * Normalizes row-level quote provenance strictly without fabricating quoteTime from fetchedAt.
 */
export function normalizeQuoteProvenance(raw: unknown): WatchlistQuoteProvenance {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, any>) : null;
  if (!p) {
    return {
      timeKind: 'time_unknown',
      timeKindLabel: '时点未知',
      quoteTime: null,
      quoteDate: null,
      quoteTimezone: null,
      priceSource: 'unknown',
      priceSourceLabel: '未标注来源',
      fallbackChain: [],
      isMarketClosed: null,
      note: null,
    };
  }
  const timeKind = normalizeTimeKind(p.timeKind);
  const quoteTime = typeof p.quoteTime === 'string' && p.quoteTime.trim() ? p.quoteTime.trim() : null;
  const quoteDate = typeof p.quoteDate === 'string' && p.quoteDate.trim() ? p.quoteDate.trim() : null;
  const effectiveKind: QuoteTimeKind =
    !quoteTime && !quoteDate && timeKind !== 'prev_close' ? 'time_unknown' : timeKind;
  return {
    timeKind: effectiveKind,
    timeKindLabel:
      typeof p.timeKindLabel === 'string' && p.timeKindLabel.trim()
        ? p.timeKindLabel.trim()
        : QUOTE_TIME_KIND_LABELS[effectiveKind],
    quoteTime: effectiveKind === 'time_unknown' ? null : quoteTime,
    quoteDate: effectiveKind === 'time_unknown' ? quoteDate : quoteDate,
    quoteTimezone: typeof p.quoteTimezone === 'string' && p.quoteTimezone.trim() ? p.quoteTimezone.trim() : null,
    priceSource: typeof p.priceSource === 'string' && p.priceSource.trim() ? p.priceSource.trim() : 'unknown',
    priceSourceLabel:
      typeof p.priceSourceLabel === 'string' && p.priceSourceLabel.trim()
        ? p.priceSourceLabel.trim()
        : typeof p.priceSource === 'string' && p.priceSource.trim()
        ? p.priceSource.trim()
        : '行情通道',
    fallbackChain: Array.isArray(p.fallbackChain)
      ? p.fallbackChain.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [],
    isMarketClosed: typeof p.isMarketClosed === 'boolean' ? p.isMarketClosed : null,
    note: typeof p.note === 'string' && p.note.trim() ? p.note.trim() : null,
  };
}

/**
 * Formats ONLY authentic quoteTime / quoteDate. Strictly returns '时点未知' when absent.
 */
export function formatAuthenticQuoteTime(
  provenance: WatchlistQuoteProvenance | null | undefined,
  options?: { compact?: boolean }
): string {
  if (!provenance || provenance.timeKind === 'time_unknown') {
    return '时点未知';
  }
  const rawTime = provenance.quoteTime;
  if (rawTime) {
    // Match ISO datetime YYYY-MM-DDTHH:mm:ss... or YYYY-MM-DD HH:mm:ss
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(rawTime);
    if (m) {
      const [, , mo, dd, hh, mi, ss] = m;
      if (options?.compact) {
        return `${mo}-${dd} ${hh}:${mi}`;
      }
      return ss ? `${mo}-${dd} ${hh}:${mi}:${ss}` : `${mo}-${dd} ${hh}:${mi}`;
    }
    return rawTime.length > 19 ? rawTime.slice(0, 19) : rawTime;
  }
  if (provenance.quoteDate) {
    return provenance.quoteDate;
  }
  return '时点未知';
}

export function formatCrossPairTimingBadgeText(warning: CrossPairTimingWarning | null | undefined): string | null {
  if (!warning || warning.level === 'none') return null;
  if (warning.reason && warning.reason.trim()) return warning.reason.trim();
  if (warning.hasUnknownLeg && warning.hasFallbackLeg) return '含时点未知腿 / 分时回退';
  if (warning.hasUnknownLeg) return '含时点未知腿';
  if (warning.hasFallbackLeg) return '含分时回退 / 跨日口径';
  return '跨日口径提示';
}

/* ============================================================================
   2. Local Coverage & Capability-Gated Symbol Repair API
   ============================================================================ */

function normalizeCoverageStatus(raw: unknown): LocalCoverageStatus {
  const s = String(raw || '').trim().toLowerCase();
  if (
    s === 'complete' ||
    s === 'gap' ||
    s === 'calendar_uncertain' ||
    s === 'repairing' ||
    s === 'not_synced'
  ) {
    return s;
  }
  if (s === 'ok' || s === 'synced') return 'complete';
  if (s === 'missing' || s === 'none' || s === 'empty') return 'not_synced';
  return 'not_synced';
}

function normalizeCapability(raw: unknown): RepairCapability | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, any>;
  const channels = Array.isArray(c.channels)
    ? c.channels.map((x: unknown) => String(x || '').trim()).filter(Boolean)
    : [];
  const channel =
    typeof c.channel === 'string' && c.channel.trim()
      ? c.channel.trim()
      : typeof c.providerLabel === 'string' && c.providerLabel.trim()
      ? c.providerLabel.trim()
      : channels.length > 0
      ? channels.join(' / ')
      : null;
  const reason =
    typeof c.reason === 'string' && c.reason.trim()
      ? c.reason.trim()
      : typeof c.blockedReason === 'string' && c.blockedReason.trim()
      ? c.blockedReason.trim()
      : null;
  const calendarUncertain = Boolean(c.calendarUncertain);
  const supported = Boolean(c.supported) && !calendarUncertain;
  return {
    supported,
    channel,
    channels,
    providerLabel: typeof c.providerLabel === 'string' ? c.providerLabel : channel,
    reason,
    blockedReason: reason,
    earliestSupportedDate:
      typeof c.earliestSupportedDate === 'string' && c.earliestSupportedDate.trim()
        ? c.earliestSupportedDate.trim()
        : null,
    maxWindowDays: Number.isFinite(Number(c.maxWindowDays)) ? Number(c.maxWindowDays) : null,
    calendarUncertain,
    freq: typeof c.freq === 'string' ? c.freq : undefined,
  };
}

export function defaultRepairDateRange(coverage?: LocalCoverageItem | null): { startDate: string; endDate: string } {
  const today = new Date();
  const fmt = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  return {
    startDate: coverage?.missingStart || fmt(new Date(today.getTime() - 30 * 86400 * 1000)),
    endDate: coverage?.missingEnd || fmt(today),
  };
}

function normalizeCoverageItem(raw: any, fallbackSecid = ''): LocalCoverageItem {
  const secid = String(raw?.secid || fallbackSecid || '').trim();
  const status = normalizeCoverageStatus(raw?.status);
  const calendarUncertain = Boolean(raw?.calendarUncertain || status === 'calendar_uncertain');
  const rawGap = raw?.gapDays ?? raw?.missingDays ?? 0;
  const gapDays = Number.isFinite(Number(rawGap)) ? Math.max(0, Math.round(Number(rawGap))) : 0;

  let capabilitiesByFreq: Record<string, RepairCapability> | undefined;
  const rawByFreq = raw?.capabilitiesByFreq || raw?.capabilities;
  if (rawByFreq && typeof rawByFreq === 'object' && !Array.isArray(rawByFreq)) {
    const out: Record<string, RepairCapability> = {};
    for (const [k, v] of Object.entries(rawByFreq)) {
      const cap = normalizeCapability(v);
      if (cap) out[k] = cap;
    }
    if (Object.keys(out).length > 0) capabilitiesByFreq = out;
  }

  const baseCapability = normalizeCapability(raw?.capability) || capabilitiesByFreq?.day || null;

  return {
    secid,
    symbol: typeof raw?.symbol === 'string' ? raw.symbol : undefined,
    code: typeof raw?.code === 'string' ? raw.code : undefined,
    market: typeof raw?.market === 'string' ? raw.market : undefined,
    freq: typeof raw?.freq === 'string' ? raw.freq : 'day',
    status,
    statusLabel: typeof raw?.statusLabel === 'string' ? raw.statusLabel : undefined,
    integrityVerified: raw?.integrityVerified === true,
    minDate: typeof raw?.minDate === 'string' && raw.minDate.trim() ? raw.minDate.trim() : null,
    maxDate: typeof raw?.maxDate === 'string' && raw.maxDate.trim() ? raw.maxDate.trim() : null,
    rowCount: Number.isFinite(Number(raw?.rowCount)) ? Number(raw.rowCount) : 0,
    missingStart: typeof raw?.missingStart === 'string' && raw.missingStart.trim() ? raw.missingStart.trim() : null,
    missingEnd: typeof raw?.missingEnd === 'string' && raw.missingEnd.trim() ? raw.missingEnd.trim() : null,
    gapDays,
    calendarUncertain,
    calendarReason:
      typeof raw?.calendarReason === 'string' && raw.calendarReason.trim() ? raw.calendarReason.trim() : null,
    activeJobId: typeof raw?.activeJobId === 'string' && raw.activeJobId.trim() ? raw.activeJobId.trim() : null,
    activeJobStatus:
      typeof raw?.activeJobStatus === 'string' && raw.activeJobStatus.trim() ? raw.activeJobStatus.trim() : null,
    dedupeKey: typeof raw?.dedupeKey === 'string' && raw.dedupeKey.trim() ? raw.dedupeKey.trim() : null,
    deduplicated: Boolean(raw?.deduplicated),
    queuePosition: Number.isFinite(Number(raw?.queuePosition)) ? Number(raw.queuePosition) : null,
    capability: baseCapability,
    capabilitiesByFreq,
    checkedAt: typeof raw?.checkedAt === 'string' ? raw.checkedAt : null,
  };
}

/**
 * Fetches lightweight batch local warehouse coverage for watchlist secids.
 * Strictly short-circuits in historical replay mode to avoid any live leakage.
 */
export async function fetchWatchlistLocalCoverage(
  secids: string[],
  options?: {
    isReplaying?: boolean;
    asOfDate?: string | null;
    workspaceRoot?: string;
    forceRefresh?: boolean;
    freq?: RepairFreq;
    signal?: AbortSignal;
  }
): Promise<WatchlistLocalCoverageResponse> {
  if (options?.isReplaying) {
    return {
      ok: true,
      cached: false,
      checkedAt: null,
      items: {},
      list: [],
    };
  }
  const cleanSecids = Array.from(
    new Set(secids.map((s) => String(s || '').trim()).filter(Boolean))
  );
  if (cleanSecids.length === 0) {
    return {
      ok: true,
      cached: false,
      checkedAt: null,
      items: {},
      list: [],
    };
  }

  const qs = new URLSearchParams();
  qs.set('secids', cleanSecids.join(','));
  if (options?.freq) qs.set('freq', options.freq === 'day' ? '1d' : options.freq);
  if (options?.forceRefresh) qs.set('refresh', '1');
  const ws = String(options?.workspaceRoot || getClientWorkspaceRoot() || '').trim();
  if (ws) qs.set('workspace', ws);

  const resp = await fetch(`/api/watchlist/local-coverage?${qs.toString()}`, {
    method: 'GET',
    headers: buildWorkspaceHeaders(ws),
    signal: options?.signal,
  });

  const payload = await resp.json().catch(() => null);
  if (!resp.ok || (payload && payload.ok === false)) {
    const err = new Error(
      String(payload?.error || payload?.message || `查询本地覆盖状态失败 (HTTP ${resp.status})`)
    ) as Error & { status?: number; code?: string };
    err.status = resp.status;
    if (typeof payload?.code === 'string') err.code = payload.code;
    throw err;
  }

  const itemsMap: Record<string, LocalCoverageItem> = {};
  const list: LocalCoverageItem[] = [];
  const rawItems = payload?.items ?? payload?.coverage ?? payload?.data ?? {};

  if (Array.isArray(rawItems)) {
    for (const entry of rawItems) {
      const norm = normalizeCoverageItem(entry);
      if (norm.secid) {
        itemsMap[norm.secid] = norm;
        list.push(norm);
      }
    }
  } else if (rawItems && typeof rawItems === 'object') {
    for (const [k, entry] of Object.entries(rawItems as Record<string, any>)) {
      const norm = normalizeCoverageItem(entry, k);
      if (norm.secid) {
        itemsMap[norm.secid] = norm;
        list.push(norm);
      }
    }
  }

  return {
    ok: true,
    cached: Boolean(payload?.cached),
    checkedAt: typeof payload?.checkedAt === 'string' ? payload.checkedAt : null,
    items: itemsMap,
    list,
  };
}

/**
 * Submits a capability-gated targeted symbol repair task (`POST /api/quant/repair-symbol`).
 * Strictly rejects when historical replay mode is active (`isReplaying === true`).
 */
export async function requestSymbolRepair(payload: SymbolRepairPayload): Promise<SymbolRepairResponse> {
  if (payload.isReplaying) {
    const err = new Error(
      `历史回溯态（${payload.asOfDate || '回溯中'}）下已禁用实时定点补数入口，防止未来数据渗入历史截面`
    ) as Error & { code?: string; status?: number };
    err.code = 'REPLAY_MUTED';
    err.status = 409;
    throw err;
  }

  const ws = String(payload.workspaceRoot || getClientWorkspaceRoot() || '').trim();
  const body = {
    secid: payload.secid,
    symbol: payload.symbol || payload.code || payload.secid,
    code: payload.code,
    market: payload.market,
    freq: payload.freq,
    startDate: payload.startDate,
    endDate: payload.endDate,
    ...(ws ? { workspaceRoot: ws } : {}),
  };

  const resp = await fetch('/api/quant/repair-symbol', {
    method: 'POST',
    headers: {
      ...buildWorkspaceHeaders(ws),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const data = await resp.json().catch(() => null);
  if (!resp.ok || (data && data.ok === false)) {
    const err = new Error(
      String(data?.error || data?.message || data?.capability?.reason || `提交定点补数失败 (HTTP ${resp.status})`)
    ) as Error & { status?: number; code?: string; capability?: RepairCapability | null };
    err.status = resp.status;
    if (typeof data?.code === 'string') err.code = data.code;
    err.capability = normalizeCapability(data?.capability);
    throw err;
  }

  const jobRaw = data?.job && typeof data.job === 'object' ? data.job : null;
  const deduplicated = Boolean(data?.deduplicated ?? jobRaw?.deduplicated ?? jobRaw?.meta?.deduplicated);
  const status = String(jobRaw?.status || (data?.queued ? 'queued' : 'running'));
  const queuePosition =
    Number.isFinite(Number(data?.queuePosition))
      ? Number(data.queuePosition)
      : Number.isFinite(Number(jobRaw?.queuePosition))
      ? Number(jobRaw.queuePosition)
      : Number.isFinite(Number(jobRaw?.meta?.queuePosition))
      ? Number(jobRaw.meta.queuePosition)
      : null;

  const result: SymbolRepairResponse = {
    ok: true,
    deduplicated,
    queued: Boolean(data?.queued || status === 'queued'),
    queuePosition,
    dedupeKey: typeof (data?.dedupeKey ?? jobRaw?.dedupeKey) === 'string' ? (data?.dedupeKey ?? jobRaw?.dedupeKey) : null,
    job: jobRaw
      ? {
          id: String(jobRaw.id || ''),
          kind: jobRaw.kind,
          title: jobRaw.title,
          status,
          stage: jobRaw.stage ?? null,
          pct: Number.isFinite(Number(jobRaw.pct)) ? Number(jobRaw.pct) : 0,
          deduplicated,
          dedupeKey: jobRaw.dedupeKey ?? data?.dedupeKey ?? null,
          queuePosition,
          startedAt: jobRaw.startedAt ?? null,
          finishedAt: jobRaw.finishedAt ?? null,
          error: jobRaw.error ?? null,
          meta: jobRaw.meta || {},
        }
      : null,
    capability: normalizeCapability(data?.capability),
    message: typeof data?.message === 'string' ? data.message : null,
  };

  emitPipelineChanged({ kind: 'repair_submitted', secid: payload.secid, result });
  return result;
}

/* ============================================================================
   3. Investment Committee Phase 2 Start / Quality Gate / Fail-Closed Error Parsing
   ============================================================================ */

export function normalizePacketQualityGate(raw: unknown): PacketQualityGateResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, any>;
  const rawGrade = String(q.grade || '').trim().toUpperCase();
  if (!['A', 'B', 'C', 'D', 'F'].includes(rawGrade)) return null;
  const grade = rawGrade as PacketQualityGrade;
  const reasons = Array.isArray(q.reasons)
    ? q.reasons.map((x: unknown) => String(x || '').trim()).filter(Boolean)
    : [];
  const missingDomains = Array.isArray(q.missingDomains)
    ? q.missingDomains.map((x: unknown) => String(x || '').trim()).filter(Boolean)
    : [];
  return {
    grade,
    score: Number.isFinite(Number(q.score)) ? Number(q.score) : 0,
    blocked: Boolean(q.blocked),
    degradedDraft: Boolean(q.degradedDraft),
    llmCallCount: Number.isFinite(Number(q.llmCallCount)) ? Number(q.llmCallCount) : q.blocked ? 0 : undefined,
    reasons,
    missingDomains,
    warningBanner: typeof q.warningBanner === 'string' && q.warningBanner.trim() ? q.warningBanner.trim() : null,
    checks: Array.isArray(q.checks) ? q.checks : undefined,
  };
}

/**
 * Starts an AI judgment job with Phase 2 options (`roleProviders`, `allowDegradedDraft`),
 * preserving structured `qualityGate` blocks and `LLM_OUTPUT_TRUNCATED` / `CLI_AUTH_EXPIRED` codes.
 */
export async function startPhase2AiJudgmentJob(
  payload: Phase2AiJudgmentStartPayload
): Promise<Phase2AiJudgmentStartResponse> {
  const cleanRoleProviders: Record<string, { provider: string; model?: string }> = {};
  if (payload.roleProviders && typeof payload.roleProviders === 'object') {
    for (const role of ['bull', 'bear', 'chief'] as const) {
      const cfg = payload.roleProviders[role];
      if (cfg && cfg.provider) {
        cleanRoleProviders[role] = {
          provider: cfg.provider,
          ...(cfg.model && cfg.model.trim() ? { model: cfg.model.trim() } : {}),
        };
      }
    }
  }

  const body: Record<string, unknown> = {
    sourceText: payload.sourceText,
    meta: payload.meta,
    provider: payload.provider,
    researchPacket: payload.researchPacket || null,
    enableWebResearch: payload.enableWebResearch !== false,
    debateMode: Boolean(payload.debateMode),
    ...(Object.keys(cleanRoleProviders).length > 0 ? { roleProviders: cleanRoleProviders } : {}),
    ...(payload.allowDegradedDraft ? { allowDegradedDraft: true } : {}),
  };

  const resp = await fetch('/api/ai/judgment/start', {
    method: 'POST',
    headers: {
      ...buildWorkspaceHeaders(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const data = await resp.json().catch(() => null);
  const qualityGate = normalizePacketQualityGate(data?.qualityGate ?? data?.details?.qualityGate);

  if (qualityGate?.blocked && !payload.allowDegradedDraft) {
    return {
      ok: false,
      blocked: true,
      qualityGate,
      job: null,
      error: data?.error || data?.message || qualityGate.warningBanner || '数据包前置质量门未通过（D/F级），已阻断并节省 0 Token',
      code: typeof data?.code === 'string' ? data.code : 'PACKET_QUALITY_GATE_BLOCKED',
    };
  }

  if (!resp.ok || (data && data.ok === false)) {
    const err = new Error(
      String(data?.error || data?.message || `启动标的研判分析失败 (HTTP ${resp.status})`)
    ) as Error & {
      status?: number;
      code?: string;
      qualityGate?: PacketQualityGateResult | null;
      provider?: string;
      model?: string;
      finishReason?: string;
      outputTruncated?: boolean;
    };
    err.status = resp.status;
    if (typeof data?.code === 'string') err.code = data.code;
    err.qualityGate = qualityGate;
    if (typeof data?.provider === 'string') err.provider = data.provider;
    if (typeof data?.model === 'string') err.model = data.model;
    if (typeof data?.finishReason === 'string') err.finishReason = data.finishReason;
    if (data?.outputTruncated) err.outputTruncated = true;
    throw err;
  }

  return {
    ok: true,
    blocked: false,
    qualityGate,
    job: data?.job || null,
  };
}

/**
 * Classifies `CLI_AUTH_EXPIRED` and `LLM_OUTPUT_TRUNCATED` errors/warnings from either
 * immediate HTTP errors, failed background jobs, or completed job metadata/warnings.
 */
export function detectPhase2LlmErrorAlert(input: {
  code?: string | null;
  message?: string | null;
  outputTruncated?: boolean;
  finishReason?: string | null;
  warnings?: string[];
  provider?: string | null;
  model?: string | null;
}): Phase2LlmErrorAlert | null {
  const code = String(input.code || '').trim().toUpperCase();
  const msg = String(input.message || '').trim();
  const warningsText = Array.isArray(input.warnings) ? input.warnings.join('；') : '';
  const combined = `${code} ${msg} ${warningsText}`;
  const finishReason = String(input.finishReason || '').trim().toLowerCase();

  const isCliAuthExpired =
    code === 'CLI_AUTH_EXPIRED' ||
    /CLI_AUTH_EXPIRED/i.test(combined) ||
    /(?:codex|gemini|claude)[\s_-]*cli.*(?:401|expired|login\s*required|unauthenticated|token\s*invalid|登录失效|授权过期|凭据失效)/i.test(
      combined
    ) ||
    /(?:本机订阅|CLI).*(?:登录失效|登录过期|重新登录|鉴权失败|未降级)/i.test(combined);

  if (isCliAuthExpired) {
    return {
      code: 'CLI_AUTH_EXPIRED',
      tone: 'crimson',
      title: '本机订阅 CLI 登录凭据已失效（CLI_AUTH_EXPIRED）· 已严格中止',
      detail:
        msg ||
        '检测到本机订阅 CLI 登录过期或 401 鉴权失效。系统已遵循 Fail-Closed 纪律直接中止本次调用，绝未静默降级至按量计费 API Key。',
      remediationSteps: [
        '在终端重新登录对应的本机 CLI（例如执行 codex login 或 gemini auth login），确认会话有效后重试。',
        '或点击右上角「AI 设置」，显式切换至您已配置 API Key 的大模型引擎后再发起研判。',
      ],
      provider: input.provider ?? null,
      model: input.model ?? null,
    };
  }

  const isTruncated =
    code === 'LLM_OUTPUT_TRUNCATED' ||
    Boolean(input.outputTruncated) ||
    finishReason === 'length' ||
    finishReason === 'max_tokens' ||
    /LLM_OUTPUT_TRUNCATED/i.test(combined) ||
    /(?:finish_reason\s*[=:]\s*['"]?length|stop_reason\s*[=:]\s*['"]?max_tokens|达到\s*max_tokens|输出被截断|JSON\s*截断)/i.test(
      combined
    );

  if (isTruncated) {
    return {
      code: 'LLM_OUTPUT_TRUNCATED',
      tone: 'amber',
      title: '模型输出达到上限被截断（LLM_OUTPUT_TRUNCATED）',
      detail:
        msg ||
        '大模型返回因触及最大输出长度（finish_reason=length / max_tokens）而被截断，草稿可能不完整，请勿直接落盘。',
      remediationSteps: [
        '优先切换为「快答速判」或「投资速览 (Tear Sheet)」档位，或精简上方粘贴的冗长补充材料。',
        '如需深度投委会长文，建议在「AI 设置」或下方「角色模型覆写」中选用支持更长输出上限的模型后重试。',
      ],
      provider: input.provider ?? null,
      model: input.model ?? null,
      finishReason: finishReason || 'length',
    };
  }

  return null;
}

/* ============================================================================
   3.5 Judgment Draft Evidence Preservation (Generation -> Edit -> Preview -> Commit)
   ============================================================================ */

export function buildJudgmentEvidenceRef(params: {
  researchPacket?: StockResearchPacket | Record<string, any> | null;
  sourceJobId?: string | null;
  evidenceSnapshotId?: string | null;
  evidencePacketId?: string | null;
  evidenceVersion?: string | null;
  existingRef?: JudgmentEvidenceRef | Record<string, any> | null;
}): JudgmentEvidenceRef | null {
  const pkt = params.researchPacket && typeof params.researchPacket === 'object'
    ? (params.researchPacket as Record<string, any>)
    : null;
  const prev = params.existingRef && typeof params.existingRef === 'object'
    ? (params.existingRef as Record<string, any>)
    : null;

  const sourceJobId =
    (typeof params.sourceJobId === 'string' && params.sourceJobId.trim()) ||
    (typeof prev?.sourceJobId === 'string' && prev.sourceJobId.trim()) ||
    (typeof prev?.jobId === 'string' && prev.jobId.trim()) ||
    null;
  const evidenceSnapshotId =
    (typeof params.evidenceSnapshotId === 'string' && params.evidenceSnapshotId.trim()) ||
    (typeof prev?.evidenceSnapshotId === 'string' && prev.evidenceSnapshotId.trim()) ||
    (typeof pkt?.snapshotId === 'string' && pkt.snapshotId.trim()) ||
    null;
  const evidencePacketId =
    (typeof params.evidencePacketId === 'string' && params.evidencePacketId.trim()) ||
    (typeof pkt?.evidencePacketId === 'string' && pkt.evidencePacketId.trim()) ||
    (typeof pkt?.packetId === 'string' && pkt.packetId.trim()) ||
    (typeof prev?.evidencePacketId === 'string' && prev.evidencePacketId.trim()) ||
    null;
  const evidenceVersion =
    (typeof params.evidenceVersion === 'string' && params.evidenceVersion.trim() && params.evidenceVersion !== 'none'
      ? params.evidenceVersion.trim()
      : null) ||
    (typeof pkt?.evidenceVersion === 'string' && pkt.evidenceVersion.trim() ? pkt.evidenceVersion.trim() : null) ||
    (typeof prev?.evidenceVersion === 'string' && prev.evidenceVersion.trim() ? prev.evidenceVersion.trim() : null) ||
    null;
  const collectedAt =
    (typeof pkt?.collectedAt === 'string' && pkt.collectedAt.trim()) ||
    (typeof prev?.collectedAt === 'string' && prev.collectedAt.trim()) ||
    null;
  const targetCode =
    (typeof pkt?.target?.code === 'string' && pkt.target.code.trim()) ||
    (typeof prev?.targetCode === 'string' && prev.targetCode.trim()) ||
    null;
  const secuCode =
    (typeof pkt?.target?.secuCode === 'string' && pkt.target.secuCode.trim()) ||
    (typeof prev?.secuCode === 'string' && prev.secuCode.trim()) ||
    null;
  const marketKind =
    (typeof pkt?.target?.marketKind === 'string' && pkt.target.marketKind.trim()) ||
    (typeof prev?.marketKind === 'string' && prev.marketKind.trim()) ||
    null;
  const tradeDate =
    (typeof pkt?.snapshot?.tradeDate === 'string' && pkt.snapshot.tradeDate.trim()) ||
    (typeof prev?.tradeDate === 'string' && prev.tradeDate.trim()) ||
    null;

  if (
    !sourceJobId &&
    !evidenceSnapshotId &&
    !evidencePacketId &&
    !evidenceVersion &&
    !collectedAt &&
    !targetCode &&
    !secuCode
  ) {
    return null;
  }

  return {
    ...(sourceJobId ? { jobId: sourceJobId, sourceJobId } : {}),
    ...(evidenceSnapshotId ? { evidenceSnapshotId } : {}),
    ...(evidencePacketId ? { evidencePacketId } : {}),
    ...(evidenceVersion ? { evidenceVersion } : {}),
    ...(collectedAt ? { collectedAt } : {}),
    ...(targetCode ? { targetCode } : {}),
    ...(secuCode ? { secuCode } : {}),
    ...(marketKind ? { marketKind } : {}),
    ...(tradeDate ? { tradeDate } : {}),
  };
}

export function buildJudgmentDraftEvidenceBundle(params: {
  researchPacket?: StockResearchPacket | null;
  sourceJobId?: string | null;
  evidenceSnapshotId?: string | null;
  evidencePacketId?: string | null;
  evidenceVersion?: string | null;
  existingRef?: JudgmentEvidenceRef | Record<string, any> | null;
  analysisBrief?: Record<string, any> | null;
  depthTier?: 'quick' | 'tear_sheet' | 'deep_pack';
  precheckTicket?: Record<string, any> | null;
  marketContext?: Record<string, any> | null;
}): JudgmentDraftEvidenceBundle {
  const researchPacket = params.researchPacket ?? null;
  const evidenceRef = buildJudgmentEvidenceRef({
    researchPacket,
    sourceJobId: params.sourceJobId,
    evidenceSnapshotId: params.evidenceSnapshotId,
    evidencePacketId: params.evidencePacketId,
    evidenceVersion: params.evidenceVersion,
    existingRef: params.existingRef,
  });
  const evidenceVersion =
    (typeof params.evidenceVersion === 'string' && params.evidenceVersion.trim() && params.evidenceVersion !== 'none'
      ? params.evidenceVersion.trim()
      : null) ||
    evidenceRef?.evidenceVersion ||
    null;

  return {
    researchPacket,
    evidenceRef,
    evidenceVersion,
    sourceJobId: evidenceRef?.sourceJobId || null,
    evidenceSnapshotId: evidenceRef?.evidenceSnapshotId || null,
    analysisBrief: params.analysisBrief ?? null,
    depthTier: params.depthTier || 'tear_sheet',
    ...(params.precheckTicket ? { precheckTicket: params.precheckTicket } : {}),
    ...(params.marketContext ? { marketContext: params.marketContext } : {}),
  };
}

/**
 * Merges original researchPacket + server-resolvable evidenceRef onto a judgment form/mutation
 * payload without overwriting user-edited text fields or dropping existing evidence.
 */
export function attachEvidenceToJudgmentPayload(
  form: Record<string, any>,
  bundle: JudgmentDraftEvidenceBundle | null | undefined
): Record<string, any> {
  const base = form && typeof form === 'object' ? { ...form } : {};
  if (!bundle) return base;
  const resolvedPacket = bundle.researchPacket ?? base.researchPacket ?? null;
  const resolvedRef =
    bundle.evidenceRef ??
    buildJudgmentEvidenceRef({
      researchPacket: resolvedPacket,
      sourceJobId: bundle.sourceJobId ?? base.sourceJobId ?? null,
      evidenceSnapshotId: bundle.evidenceSnapshotId ?? base.evidenceSnapshotId ?? null,
      evidenceVersion: bundle.evidenceVersion ?? base.evidenceVersion ?? null,
      existingRef: base.evidenceRef ?? null,
    });
  const resolvedVersion =
    (bundle.evidenceVersion && bundle.evidenceVersion !== 'none' ? bundle.evidenceVersion : null) ??
    (typeof base.evidenceVersion === 'string' && base.evidenceVersion !== 'none' ? base.evidenceVersion : null) ??
    resolvedRef?.evidenceVersion ??
    null;
  const resolvedBrief = bundle.analysisBrief !== undefined ? bundle.analysisBrief : base.analysisBrief ?? null;

  return {
    ...base,
    depthTier: bundle.depthTier || base.depthTier || 'tear_sheet',
    ...(resolvedPacket ? { researchPacket: resolvedPacket } : {}),
    ...(resolvedRef ? { evidenceRef: resolvedRef } : {}),
    ...(resolvedVersion ? { evidenceVersion: resolvedVersion } : {}),
    ...(resolvedRef?.sourceJobId ? { sourceJobId: resolvedRef.sourceJobId } : {}),
    ...(resolvedRef?.evidenceSnapshotId ? { evidenceSnapshotId: resolvedRef.evidenceSnapshotId } : {}),
    ...(resolvedBrief !== null && resolvedBrief !== undefined ? { analysisBrief: resolvedBrief } : {}),
    ...(bundle.marketContext ? { marketContext: bundle.marketContext } : {}),
    ...(bundle.precheckTicket ? { precheckTicket: bundle.precheckTicket } : {}),
  };
}

/** Bind a formal record to the chart shown in the draft, including an explicit removal. */
export function applySelectedChartEvidence(form: Record<string, any>, selectedId: string | null) {
  const next = { ...form };
  const updateRef = (ref: Record<string, any>) => {
    if (selectedId) ref.evidenceSnapshotId = selectedId;
    else if (String(ref.evidenceSnapshotId || '').startsWith('EVID-')) delete ref.evidenceSnapshotId;
  };
  updateRef(next);
  if (form.evidenceRef) {
    next.evidenceRef = { ...form.evidenceRef };
    updateRef(next.evidenceRef);
  }
  return next;
}

/**
 * Deterministic editable-field fingerprint for judgment draft staleness checks (excludes heavy
 * researchPacket/precheckTicket blobs so attaching evidence doesn't distort form comparison).
 */
export function extractJudgmentFormFingerprint(form: Record<string, any> | null | undefined): string {
  if (!form || typeof form !== 'object') return '';
  return JSON.stringify({
    depthTier: String(form.depthTier || '').trim(),
    target: String(form.target || '').trim(),
    dataCutoff: String(form.dataCutoff || '').trim(),
    score: String(form.score ?? '').trim(),
    analysisDimension: String(form.analysisDimension || '').trim(),
    direction: String(form.direction || '').trim(),
    degradedDraft: Boolean(form.degradedDraft),
    isSimulation: Boolean(form.isSimulation),
    marketState: String(form.marketState || '').trim(),
    conclusion: String(form.conclusion || '').trim(),
    industryPosition: String(form.industryPosition || '').trim(),
    bullArgs: String(form.bullArgs || '').trim(),
    bearArgs: String(form.bearArgs || '').trim(),
    tradingStructure: String(form.tradingStructure || '').trim(),
    behavioralCheck: String(form.behavioralCheck || '').trim(),
    methodIds: String(form.methodIds || '').trim(),
    cognitionIds: String(form.cognitionIds || '').trim(),
    hypotheses: Array.isArray(form.hypotheses)
      ? form.hypotheses.map((h: any) => ({
          claim: String(h?.claim || '').trim(),
          verifyMethod: String(h?.verifyMethod || '').trim(),
          verifyDate: String(h?.verifyDate || '').trim(),
          falsifyCond: String(h?.falsifyCond || '').trim(),
        }))
      : [],
  });
}

/**
 * Calls POST /api/ai/judgment/validate carrying the original researchPacket & server-resolvable
 * evidenceRef so four-dim precheck always reconciles against the exact generation evidence.
 */
export async function revalidateJudgmentFourDim(payload: {
  form: Record<string, any>;
  depthTier?: 'quick' | 'tear_sheet' | 'deep_pack';
  analysisBrief?: Record<string, any> | null;
  researchPacket?: StockResearchPacket | Record<string, any> | null;
  evidenceVersion?: string | null;
  evidenceRef?: JudgmentEvidenceRef | null;
  sourceJobId?: string | null;
  evidenceSnapshotId?: string | null;
  marketContext?: Record<string, any> | null;
}): Promise<{
  ok: boolean;
  structureAudit: any;
  fourDimPrecheck?: any;
  precheckTicket?: Record<string, any> | null;
}> {
  const resp = await fetch('/api/ai/judgment/validate', {
    method: 'POST',
    headers: {
      ...buildWorkspaceHeaders(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      form: payload.form,
      depthTier: payload.depthTier,
      analysisBrief: payload.analysisBrief ?? null,
      researchPacket: payload.researchPacket ?? null,
      ...(payload.evidenceVersion ? { evidenceVersion: payload.evidenceVersion } : {}),
      ...(payload.evidenceRef ? { evidenceRef: payload.evidenceRef } : {}),
      ...(payload.sourceJobId ? { sourceJobId: payload.sourceJobId } : {}),
      ...(payload.evidenceSnapshotId ? { evidenceSnapshotId: payload.evidenceSnapshotId } : {}),
      ...(payload.marketContext ? { marketContext: payload.marketContext } : {}),
    }),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok || (data && data.ok === false)) {
    const err = new Error(
      String(data?.error || data?.message || `四维结构预检失败 (HTTP ${resp.status})`)
    ) as Error & { status?: number; code?: string };
    err.status = resp.status;
    if (typeof data?.code === 'string') err.code = data.code;
    throw err;
  }
  return data;
}

/* ============================================================================
   4. Dual-Metric Judgment Tracker Stats Normalization
   ============================================================================ */

function toFiniteNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toSafeInt(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function normalizeMonotonicity(raw: unknown): RatingMonotonicityResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, any>;
  if (m.status === 'insufficient_buckets' || m.valid === false || m.hasEmptyBucket === true) {
    return null;
  }
  if (typeof m.monotonic !== 'boolean' && !m.summary) return null;
  const buckets = Array.isArray(m.buckets)
    ? m.buckets.map((b: any) => ({
        key: String(b?.key || ''),
        label: String(b?.label || b?.key || ''),
        count: toSafeInt(b?.count),
        avgAlphaPct: toFiniteNumberOrNull(b?.avgAlphaPct ?? b?.avgExcessPct),
        avgReturnPct: toFiniteNumberOrNull(b?.avgReturnPct),
      }))
    : undefined;
  if (buckets && buckets.some((b) => b.count === 0)) {
    return null;
  }
  return {
    monotonic: Boolean(m.monotonic),
    status: typeof m.status === 'string' ? m.status : m.monotonic ? 'monotonic' : 'non_monotonic',
    summary:
      typeof m.summary === 'string' && m.summary.trim()
        ? m.summary.trim()
        : m.monotonic
        ? '各评分区间平均超额收益（Alpha）满足严格单调递减'
        : '各评分区间平均超额收益（Alpha）未满足单调递减，建议复盘评分区分度',
    buckets,
    highMinusLowAlphaPp: toFiniteNumberOrNull(m.highMinusLowAlphaPp ?? m.spreadPp),
  };
}

/**
 * Extracts DualMetricJudgmentStats cleanly from JudgmentTrackerResponse (supporting both
 * backend Phase 2 `dualMetricStats` / `performanceStats` / `stats` shapes and client-side
 * defensive fallback from rows when backend hasn't attached the summary object yet).
 */
export function extractDualMetricJudgmentStats(
  data: JudgmentTrackerResponsePhase2 | null | undefined
): DualMetricJudgmentStats | null {
  if (!data) return null;
  const rawObj = (data.dualMetricStats ||
    data.performanceStats ||
    (data as any).dualMetrics ||
    data.stats) as Record<string, any> | null | undefined;

  if (rawObj && typeof rawObj === 'object') {
    const minSample = toSafeInt(rawObj.minMeaningfulSample ?? rawObj.minSampleSize, 20) || 20;

    // 1) Evidence pass rate
    const evObj = rawObj.evidencePass || rawObj.evidenceVerification || rawObj.evidence || {};
    const evNum = toSafeInt(evObj.numerator ?? evObj.passed ?? rawObj.evidencePassedCount ?? rawObj.evidencePassNumerator);
    const evDen = toSafeInt(evObj.denominator ?? evObj.verifiedTotal ?? evObj.total ?? rawObj.evidenceVerifiedCount ?? rawObj.evidencePassDenominator);
    const evPending = toSafeInt(
      rawObj.pendingEvidenceCount ?? evObj.pendingCount ?? evObj.pending ?? rawObj.evidencePendingCount
    );
    const evRate =
      toFiniteNumberOrNull(rawObj.evidencePassRatePct ?? evObj.ratePct) ??
      (evDen > 0 ? round1((evNum / evDen) * 100) : null);

    // 2) Absolute positive return rate
    const posObj = rawObj.positiveReturn || rawObj.absolutePositive || {};
    const posNum = toSafeInt(posObj.numerator ?? posObj.positive ?? rawObj.positiveReturnCount ?? rawObj.positiveReturnNumerator);
    const posDen = toSafeInt(posObj.denominator ?? posObj.total ?? rawObj.returnValidCount ?? rawObj.positiveReturnDenominator);
    const posRate =
      toFiniteNumberOrNull(rawObj.positiveReturnRatePct ?? posObj.ratePct) ??
      (posDen > 0 ? round1((posNum / posDen) * 100) : null);

    // 3) Relative benchmark outperform rate
    const outObj = rawObj.outperform || rawObj.relativeBenchmark || rawObj.outperformBenchmark || {};
    const outNum = toSafeInt(outObj.numerator ?? outObj.outperformed ?? rawObj.outperformCount ?? rawObj.outperformNumerator);
    const outDen = toSafeInt(outObj.denominator ?? outObj.total ?? rawObj.benchmarkComparableCount ?? rawObj.outperformDenominator);
    const outRate =
      toFiniteNumberOrNull(rawObj.outperformRatePct ?? outObj.ratePct) ??
      (outDen > 0 ? round1((outNum / outDen) * 100) : null);

    // 4) Alpha direction accuracy (independent small-sample guardrail!)
    const dirObj = rawObj.directionAccuracy || rawObj.alphaDirection || {};
    const dirNum = toSafeInt(dirObj.numerator ?? dirObj.correct ?? rawObj.directionCorrectCount ?? rawObj.directionAccuracyNumerator);
    const dirDen = toSafeInt(dirObj.denominator ?? dirObj.total ?? rawObj.directionComparableCount ?? rawObj.directionAccuracyDenominator);
    const dirRate =
      toFiniteNumberOrNull(rawObj.directionAccuracyPct ?? dirObj.ratePct) ??
      (dirDen > 0 ? round1((dirNum / dirDen) * 100) : null);
    const dirMin = toSafeInt(dirObj.minSampleSize ?? rawObj.minMeaningfulSample, minSample) || 20;
    const dirNoise =
      typeof dirObj.isNoiseWarning === 'boolean'
        ? dirObj.isNoiseWarning
        : typeof rawObj.directionIsNoiseWarning === 'boolean'
        ? rawObj.directionIsNoiseWarning
        : dirDen < dirMin;

    const totalFormalCount = toSafeInt(
      rawObj.totalFormalCount ?? rawObj.totalMatureCount ?? rawObj.totalSampleCount ?? Math.max(evDen + evPending, posDen)
    );
    const totalNoise =
      typeof rawObj.totalSampleNoiseWarning === 'boolean'
        ? rawObj.totalSampleNoiseWarning
        : totalFormalCount < minSample;

    return {
      minMeaningfulSample: minSample,
      totalFormalCount,
      totalSampleNoiseWarning: totalNoise,
      excludedSimulationCount: toSafeInt(rawObj.excludedSimulationCount ?? rawObj.simulationExcludedCount),
      excludedDegradedDraftCount: toSafeInt(rawObj.excludedDegradedDraftCount ?? rawObj.degradedDraftExcludedCount),
      pendingEvidenceCount: evPending,
      evidencePassRatePct: evRate,
      evidencePass: {
        ratePct: evRate,
        numerator: evNum,
        denominator: evDen,
        pendingCount: evPending,
      },
      positiveReturnRatePct: posRate,
      positiveReturn: {
        ratePct: posRate,
        numerator: posNum,
        denominator: posDen,
      },
      outperformRatePct: outRate,
      outperform: {
        ratePct: outRate,
        numerator: outNum,
        denominator: outDen,
      },
      directionAccuracyPct: dirRate,
      directionAccuracy: {
        ratePct: dirRate,
        numerator: dirNum,
        denominator: dirDen,
        isNoiseWarning: dirNoise,
        minSampleSize: dirMin,
      },
      ratingMonotonicity: normalizeMonotonicity(rawObj.ratingMonotonicity ?? (data as any).ratingMonotonicity),
      avgMaePct: toFiniteNumberOrNull(rawObj.avgMaePct ?? rawObj.maeSummary?.avgMaePct),
      avgBullishMaePct: toFiniteNumberOrNull(rawObj.avgBullishMaePct ?? rawObj.maeSummary?.bullishAvgMaePct),
      avgBearishMaePct: toFiniteNumberOrNull(rawObj.avgBearishMaePct ?? rawObj.maeSummary?.bearishAvgMaePct),
    };
  }

  // Defensive client-side calculation strictly following §6.4 formulas when backend summary is absent
  const allRows = Array.isArray(data.judgments) ? data.judgments : [];
  if (allRows.length === 0) return null;

  let excludedSimulationCount = 0;
  let excludedDegradedDraftCount = 0;
  const formalRows = allRows.filter((row) => {
    if (row.isSimulation) {
      excludedSimulationCount += 1;
      return false;
    }
    if (row.degradedDraft) {
      excludedDegradedDraftCount += 1;
      return false;
    }
    return true;
  });

  let evPassed = 0;
  let evVerified = 0;
  let evPending = 0;
  let posNum = 0;
  let posDen = 0;
  let outNum = 0;
  let outDen = 0;
  let dirNum = 0;
  let dirDen = 0;
  const maes: number[] = [];

  for (const r of formalRows) {
    const evSt = String(r.evidenceStatus || '').toLowerCase();
    if (evSt === 'passed' || evSt === 'verified') {
      evVerified += 1;
      evPassed += 1;
    } else if (evSt === 'failed') {
      evVerified += 1;
    } else if (evSt === 'pending') {
      evPending += 1;
    }

    const ret = toFiniteNumberOrNull(r.perf?.retT20Pct ?? r.perf?.retSincePct);
    const bench = toFiniteNumberOrNull(r.benchmarkRetPct);
    if (ret !== null) {
      posDen += 1;
      if (ret > 0) posNum += 1;
    }
    if (ret !== null && bench !== null) {
      outDen += 1;
      if (ret > bench) outNum += 1;

      const rawDir = String(r.direction || '').toLowerCase();
      const inferredDir =
        rawDir === 'bullish' || rawDir === 'long' || rawDir === '看多'
          ? 'bullish'
          : rawDir === 'bearish' || rawDir === 'short' || rawDir === '看空' || rawDir === '谨慎'
          ? 'bearish'
          : rawDir === 'neutral' || rawDir === '观望' || rawDir === '中性'
          ? 'neutral'
          : r.score != null && r.score >= 7
          ? 'bullish'
          : r.score != null && r.score < 6
          ? 'bearish'
          : 'neutral';
      if (inferredDir === 'bullish' || inferredDir === 'bearish') {
        dirDen += 1;
        const ok = inferredDir === 'bullish' ? ret > bench : ret < bench;
        if (ok) dirNum += 1;
      }
    }
    const mae = toFiniteNumberOrNull(r.maePct);
    if (mae !== null) maes.push(mae);
  }

  const minSample = 20;
  const evRate = evVerified > 0 ? round1((evPassed / evVerified) * 100) : null;
  const posRate = posDen > 0 ? round1((posNum / posDen) * 100) : null;
  const outRate = outDen > 0 ? round1((outNum / outDen) * 100) : null;
  const dirRate = dirDen > 0 ? round1((dirNum / dirDen) * 100) : null;

  return {
    minMeaningfulSample: minSample,
    totalFormalCount: formalRows.length,
    totalSampleNoiseWarning: formalRows.length < minSample,
    excludedSimulationCount,
    excludedDegradedDraftCount,
    pendingEvidenceCount: evPending,
    evidencePassRatePct: evRate,
    evidencePass: { ratePct: evRate, numerator: evPassed, denominator: evVerified, pendingCount: evPending },
    positiveReturnRatePct: posRate,
    positiveReturn: { ratePct: posRate, numerator: posNum, denominator: posDen },
    outperformRatePct: outRate,
    outperform: { ratePct: outRate, numerator: outNum, denominator: outDen },
    directionAccuracyPct: dirRate,
    directionAccuracy: {
      ratePct: dirRate,
      numerator: dirNum,
      denominator: dirDen,
      isNoiseWarning: dirDen < minSample,
      minSampleSize: minSample,
    },
    ratingMonotonicity: null,
    avgMaePct: maes.length > 0 ? round1(maes.reduce((a, b) => a + b, 0) / maes.length) : null,
  };
}
