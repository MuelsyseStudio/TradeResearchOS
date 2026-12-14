import { ALLOW_COMMUNITY_SCRAPERS, APP_EDITION } from '../../config/edition';
import type {
  AiSafeConfig,
  BackgroundJobSummary,
  CatalystValuationModelType,
  EveningBoardResponse,
  IntelBatchRecord,
  IntelRoute,
} from '../../types';
import type { DailyReviewIntelRef } from '../../utils/dailyReviewIntelStore';

export interface IntelHubPageProps {
  aiConfig: AiSafeConfig | null;
  recentIntelJob: BackgroundJobSummary | null;
  eveningBoardNav?: { date: string; nonce: number } | null;
  onConsumeEveningBoardNav?: () => void;
  onJumpToDailyReview?: (date: string) => void;
  onJobStarted: (job: BackgroundJobSummary) => void;
  onJobFinished: () => void;
  onOpenAiSettings: () => void;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: (commitRes?: any) => void) => void;
  onImportToDailyReview?: (ref: DailyReviewIntelRef) => void;
  onPendingCountChange?: (count: number) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

export type IntelSubTab = 'inbox' | 'evening_board' | 'sources' | 'xueqiu' | 'vault' | 'schedule';
export type ExtractMode = 'fast_ai' | 'hlg_deep' | 'hlg_handoff';
export type EveningDirectionFilter = 'all' | '利好' | '利空' | '关注' | 'tier_b';

/**
 * S5-15: Local companion collector bridge is strictly gated to the personal edition.
 * Commercial & open-source editions expose only compliant public feeds, RSS/Atom, and local folder ingestion.
 */
export const IS_PERSONAL_COMPANION_ENABLED = APP_EDITION === 'personal' && ALLOW_COMMUNITY_SCRAPERS;

/**
 * S5-08: 4-theme compatible semantic CSS token map for the Evening Pricing Board
 * and Catalyst Valuation Calculator (Editorial Light, Dark, TV Dark, TV Light).
 */
export const EVENING_THEME = {
  bg: 'var(--bg)',
  card: 'var(--bg-card)',
  cardAlt: 'var(--bg-soft)',
  surfaceInset: 'var(--bg-code)',
  border: 'var(--border)',
  borderStrong: 'var(--border-strong)',
  gold: 'var(--amber)',
  goldSoft: 'var(--amber-soft)',
  goldBorder: 'color-mix(in srgb, var(--amber) 45%, transparent)',
  goldFill: 'var(--accent-fill-amber)',
  goldInk: 'var(--accent-ink-on-amber)',
  navy: 'var(--navy)',
  navySoft: 'var(--navy-soft)',
  teal: 'var(--teal)',
  tealSoft: 'var(--teal-soft)',
  emerald: 'var(--emerald)',
  emeraldSoft: 'var(--emerald-soft)',
  emeraldBorder: 'color-mix(in srgb, var(--emerald) 42%, transparent)',
  crimson: 'var(--crimson)',
  crimsonSoft: 'var(--crimson-soft)',
  crimsonBorder: 'color-mix(in srgb, var(--crimson) 45%, transparent)',
  up: 'var(--up-color)',
  upSoft: 'color-mix(in srgb, var(--up-color) 14%, transparent)',
  down: 'var(--down-color)',
  downSoft: 'color-mix(in srgb, var(--down-color) 14%, transparent)',
  text: 'var(--text)',
  sub: 'var(--text-secondary)',
  muted: 'var(--text-muted)',
} as const;

export interface ValuationModelMetaDef {
  labelZh: string;
  labelEn: string;
  formulaZh: string;
  formulaEn: string;
  guardrailZh: string;
  guardrailEn: string;
  defaultParams: Record<string, number>;
  defaultBaseCapYi: number;
  defaultFactsZh: string[];
  defaultFactsEn: string[];
}

export const VALUATION_MODEL_META: Record<CatalystValuationModelType, ValuationModelMetaDef> = {
  order_capacity: {
    labelZh: '订单 / 产能扩张型',
    labelEn: 'Order / Capacity Expansion',
    formulaZh: '增量营收(亿) × 净利率 × 权益比例 × 目标PE × (1 - 不确定性折减)',
    formulaEn: 'Incremental Rev (100M) × Net Margin × Equity % × Target PE × (1 - Uncertainty Haircut)',
    guardrailZh: '不确定性折减系数默认必扣 20%–50%，防止把远期框架协议误算作确定利润。',
    guardrailEn: 'Applies a mandatory 20%–50% uncertainty haircut to prevent treating long-term framework MOUs as locked-in earnings.',
    defaultParams: {
      incrementalRevenueYi: 10,
      netMargin: 0.15,
      equityRatio: 1.0,
      targetPE: 25,
      uncertaintyDiscount: 0.35,
    },
    defaultBaseCapYi: 120,
    defaultFactsZh: ['公告披露中标/扩产框架金额 10 亿元（示意，可带入事件卡替换）'],
    defaultFactsEn: ['Filing discloses CNY 1.0B order/expansion framework (sample; replace via any event card)'],
  },
  cash_ma: {
    labelZh: '现金并购净值型',
    labelEn: 'Cash M&A Net Accretion',
    formulaZh: '标的净利润(亿) × 目标PE × 收购比例 − 现金收购对价(亿)',
    formulaEn: 'Target Net Profit (100M) × Target PE × Stake % − Cash Consideration (100M)',
    guardrailZh: '强制扣除现金收购对价，直接暴露平价或高溢价收购下的零套利/负增量。',
    guardrailEn: 'Deducts cash consideration outright to expose zero-arbitrage or value-dilutive high-premium deals.',
    defaultParams: {
      targetNetProfitYi: 1.2,
      acquireRatio: 0.6,
      targetPE: 20,
      cashConsiderationYi: 12,
    },
    defaultBaseCapYi: 90,
    defaultFactsZh: ['公告拟以现金 12 亿元收购标的 60% 股权，标的承诺年净利 1.2 亿元（示意）'],
    defaultFactsEn: ['Proposed CNY 1.2B cash buyout for 60% stake; target commits CNY 120M annual net profit (sample)'],
  },
  one_off_gain: {
    labelZh: '一次性处置 / 非经常损益型',
    labelEn: 'One-Off Disposal / Non-Recurring Gain',
    formulaZh: '一次性税后净收益(亿) × 1.0 × (1 - 兑现折减)',
    formulaEn: 'One-Off After-Tax Gain (100M) × 1.0 × (1 - Realization Haircut)',
    guardrailZh: '硬编码锁定 1.0× 倍率，严禁对一次性资产处置或政府补助乘以持续经营 PE！',
    guardrailEn: 'Multiple is hard-locked at 1.0×; never apply a recurring PE multiple to one-off disposals or subsidies.',
    defaultParams: {
      oneOffNetProfitYi: 2.0,
      realizationDiscount: 0.15,
    },
    defaultBaseCapYi: 150,
    defaultFactsZh: ['公告处置子公司/股权预计产生一次性税后净收益 2.0 亿元（非经常性损益）'],
    defaultFactsEn: ['Subsidiary/equity disposal expected to book CNY 200M one-off after-tax gain (non-recurring)'],
  },
  valuation_stress: {
    labelZh: '高估值透支压力测试',
    labelEn: 'Overvaluation Stress Test',
    formulaZh: '压力情景净利润(亿) × 保守PE − 基准收盘总市值(亿)',
    formulaEn: 'Stressed Net Profit (100M) × Conservative PE − Base Market Cap (100M)',
    guardrailZh: '允许输出大额负值（如 -42.7%），用于测算题材透支后回归保守估值的下限风险。',
    guardrailEn: 'Allows large negative outputs (e.g. -42.7%) to stress-test downside reversion after thematic over-extension.',
    defaultParams: {
      stressedProfitYi: 1.0,
      conservativePE: 20,
    },
    defaultBaseCapYi: 35,
    defaultFactsZh: ['当前基准总市值 35 亿元，按压力情景年化净利 1.0 亿元测算估值回归下限'],
    defaultFactsEn: ['Current base market cap CNY 3.5B; stressed reversion floor using CNY 100M annualized profit'],
  },
};

export function todayLocalIso(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback to browser local date
  }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function shiftIsoDate(iso: string, deltaDays: number): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return todayLocalIso();
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const da = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

export function extractIsoDatePrefix(raw: unknown): string | null {
  const s = String(raw ?? '').trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

export function isDateAfterCutoff(raw: unknown, cutoff: string | null | undefined): boolean {
  if (!cutoff) return false;
  const d = extractIsoDatePrefix(raw);
  if (!d) return false;
  return d > cutoff;
}

export function filterOverviewBatchesForReplay(
  batches: IntelBatchRecord[],
  isReplaying: boolean,
  asOfDate: string | null
): IntelBatchRecord[] {
  if (!isReplaying || !asOfDate) return batches;
  return batches
    .filter((b) => {
      const batchDate = extractIsoDatePrefix(b.date) || extractIsoDatePrefix(b.createdAt);
      return Boolean(batchDate && batchDate <= asOfDate);
    })
    .map((b) => ({
      ...b,
      rawItems: (b.rawItems || []).filter((it) => {
        const pub = extractIsoDatePrefix(it.publishedAt);
        const col = extractIsoDatePrefix(it.firstCollectedAt || it.collectedAt);
        if (pub && pub > asOfDate) return false;
        if (col && col > asOfDate) return false;
        return true;
      }),
    }));
}

export function filterEveningBoardForReplay(
  board: EveningBoardResponse | null,
  isReplaying: boolean,
  asOfDate: string | null
): EveningBoardResponse | null {
  if (!board || !isReplaying || !asOfDate) return board;
  const boardDate = extractIsoDatePrefix(board.date);
  if (boardDate && boardDate > asOfDate) return null;
  const safeCards = Array.isArray(board.eventCards)
    ? board.eventCards.filter((c) => !isDateAfterCutoff(c.availableAt, asOfDate))
    : [];
  const safeRisks = Array.isArray(board.riskHedgeFeed)
    ? board.riskHedgeFeed.filter((r) => !isDateAfterCutoff(r.availableAt || r.publishedAt, asOfDate))
    : undefined;
  const safeRiskAlerts = Array.isArray(board.riskHedgeAlerts)
    ? board.riskHedgeAlerts.filter((r) => !isDateAfterCutoff(r.availableAt || r.publishedAt, asOfDate))
    : undefined;
  return {
    ...board,
    eventCards: safeCards,
    ...(safeRisks ? { riskHedgeFeed: safeRisks } : {}),
    ...(safeRiskAlerts ? { riskHedgeAlerts: safeRiskAlerts } : {}),
  };
}

export function getExtractModeOptions(t: (zh: string, en: string) => string): { id: ExtractMode; label: string; title: string }[] {
  return [
    {
      id: 'fast_ai',
      label: t('轻量快速', 'Fast AI'),
      title: t('单次 AI 快速提纯，适合高频快讯与日常情报', 'Single-pass fast AI distillation for news flashes & daily intel'),
    },
    {
      id: 'hlg_deep',
      label: t('深度拆解', 'Deep Parse'),
      title: t('多阶段全文解析、机理与证伪条件提取及全库冲突核验', 'Multi-stage full-text parsing, mechanism/invalidation extraction & conflict check'),
    },
    {
      id: 'hlg_handoff',
      label: t('离线分析包', 'Offline Pack'),
      title: t('导出离线分析包，供外部工具协作处理后回导', 'Export offline analysis packet for external workflow processing & re-import'),
    },
  ];
}

export function getRouteLabel(route: IntelRoute | string, t: (zh: string, en: string) => string): string {
  switch (route) {
    case 'cognition':
      return t('行业认知库', 'Industry Cognition');
    case 'methodology':
      return t('方法论库', 'Methodology');
    case 'both':
      return t('双轨（认知+方法论）', 'Dual-Track (Cognition + Method)');
    case 'sentiment':
      return t('日度情绪参考', 'Daily Sentiment');
    default:
      return String(route || '');
  }
}

export function getChannelLabel(channel: string, t: (zh: string, en: string) => string): string {
  switch (channel) {
    case 'zsxq':
      return t('知识星球', 'ZSXQ');
    case 'wechat':
      return t('本地配套归档', 'Local Companion');
    case 'xueqiu':
      return t('雪球社区', 'Xueqiu');
    case 'local_folder':
      return t('本地日报/研报', 'Local Reports');
    case 'public_feed':
      return t('7×24公开电报', '24/7 Public Wire');
    case 'rss':
      return t('自定义RSS', 'Custom RSS');
    case 'manual_url':
      return t('单篇快采', 'Quick URL');
    default:
      return channel;
  }
}

export function extractCommittedKbIdsFromReceipt(commitRes: any): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: unknown) => {
    const s = String(v || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  const pushFromFilePath = (fp: unknown) => {
    const m = String(fp || '').match(/\b(M|C|CF)-(\d+)\.md$/i);
    if (m) push(`${m[1].toUpperCase()}:${m[2]}`);
  };
  if (commitRes && typeof commitRes === 'object') {
    if (Array.isArray(commitRes.committedKbIds)) {
      for (const id of commitRes.committedKbIds) push(id);
    }
    if (Array.isArray(commitRes.createdIds)) {
      for (const id of commitRes.createdIds) push(id);
    }
    for (const key of ['cardId', 'kbId', 'allocatedId', 'id']) {
      if (typeof commitRes[key] === 'string' && /^(M|C|CF):/i.test(commitRes[key])) {
        push(commitRes[key]);
      }
    }
    if (Array.isArray(commitRes.results)) {
      for (const r of commitRes.results) {
        if (r && typeof r === 'object') {
          for (const key of ['cardId', 'kbId', 'allocatedId', 'id']) {
            if (typeof r[key] === 'string' && /^(M|C|CF):/i.test(r[key])) push(r[key]);
          }
          if (Array.isArray(r.files)) r.files.forEach(pushFromFilePath);
        }
      }
    }
    if (Array.isArray(commitRes.files)) {
      commitRes.files.forEach(pushFromFilePath);
    }
    if (out.length === 0 && typeof commitRes.backupId === 'string' && commitRes.backupId.trim()) {
      push(commitRes.backupId.trim());
    }
  }
  return out;
}
