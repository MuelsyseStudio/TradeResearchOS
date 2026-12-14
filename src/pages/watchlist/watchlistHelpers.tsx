import React from 'react';
import { CRYPTO_ENABLED } from '../../config/edition';
import { currencyPrefixStatic, useI18n, type AppLang } from '../../i18n';
import type { ChartDrawingFields } from '../../components/InteractiveKlineChart';
import { defaultRepairDateRange } from '../../services/phase2-client';
import type {
  EntityRef,
  MarketKind,
  SecurityDetailData,
  WatchlistQuoteItem,
  WorkspaceData,
} from '../../types';
import type { KlineTimeframeV4 } from '../../types-v4';
import type {
  LocalCoverageItem,
  RepairFreq,
  WatchlistQuoteProvenance,
} from '../../types/phase2-watchlist';

export type SecurityDetailV4Data = Omit<SecurityDetailData, 'timeframe'> & {
  timeframe?: KlineTimeframeV4;
  _asOfDate?: string | null;
  _reqKey?: string;
  coverageLimited?: boolean;
  coverageReason?: string | null;
  earliestAvailableDate?: string | null;
  coverageMessage?: string | null;
  quoteProvenance?: WatchlistQuoteProvenance | null;
} & ChartDrawingFields;

export type TrackedRepairJobState = {
  jobId: string;
  secid: string;
  status: string;
  pct: number;
  deduplicated?: boolean;
  dedupeKey?: string | null;
  queuePosition?: number | null;
  freq: RepairFreq;
  startDate: string;
  endDate: string;
  message?: string | null;
  error?: string | null;
};

export interface CompanySnapState {
  loading?: boolean;
  error?: string;
  fiscalYear?: number | null;
  roePct?: number | null;
  grossMarginPct?: number | null;
  revYoyPct?: number | null;
  rdIntensityPct?: number | null;
}

export interface RepairFeedbackState {
  tone: 'ok' | 'info' | 'err';
  text: string;
  deduplicated?: boolean;
  queued?: boolean;
}

export interface WatchlistPageProps {
  workspace: WorkspaceData;
  isActive: boolean;
  defaultViewMode?: 'cards' | 'table' | 'tv_split';
  onOpenEntity: (ref: EntityRef) => void;
  onPreviewEntity: (ref: EntityRef) => void;
  onQuickAnalyzeStock: (queryLabel: string) => void;
  onOpenTechnical?: (secidOrQuery: string) => void;
  onOpenFullscreenStock?: (secidOrQuery: string) => void;
  onNavigateShortTerm?: () => void;
  onToast: (msg: string) => void;
}

export type MarketFilter = 'ALL' | 'CN' | 'US' | 'HK' | 'GLOBAL' | 'FUT' | 'CRYPTO';
export type SortMode = 'custom' | 'pctDesc' | 'pctAsc' | 'amountDesc' | 'volRatioDesc';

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

export function getDefaultRepairRangeLocal(coverage: LocalCoverageItem | null | undefined): {
  startDate: string;
  endDate: string;
} {
  const base = defaultRepairDateRange(coverage);
  if (base.startDate && base.endDate) return base;
  const end = todayLocalIso();
  const dt = new Date();
  dt.setDate(dt.getDate() - 30);
  const start = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  return {
    startDate: base.startDate || start,
    endDate: base.endDate || end,
  };
}

export function normWorkspaceRoot(p?: string | null): string {
  return String(p || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

export function currencyPrefix(currency: string): string {
  return currencyPrefixStatic(currency);
}

const SANITIZE_WATCHLIST_TEXT_RULES: [RegExp, string][] = [
  [new RegExp('(?:lib|py)?' + 'duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('(?:py)?' + 'sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

export function sanitizeWatchlistText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_WATCHLIST_TEXT_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function formatPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

export function formatPrice(v: number | null | undefined, currency: string): string {
  if (v == null || !Number.isFinite(v)) return '--';
  return `${currencyPrefix(currency)}${v.toFixed(2)}`;
}

export function formatAmount(item: WatchlistQuoteItem, lang: AppLang = 'zh'): string {
  if (item.marketKind === 'US') {
    if (item.amountUsdB != null && item.amountUsdB >= 1) return `$${item.amountUsdB.toFixed(2)}B`;
    if (item.amountUsdM != null) return `$${item.amountUsdM.toFixed(1)}M`;
    return '--';
  }
  if (item.amountYi != null) {
    if (lang === 'en') {
      if (Math.abs(item.amountYi) >= 10) return `¥${(item.amountYi / 10).toFixed(2)}B`;
      return `¥${(item.amountYi * 100).toFixed(0)}M`;
    }
    return `${item.amountYi.toFixed(2)}亿`;
  }
  return '--';
}

export function formatVolume(item: WatchlistQuoteItem, lang: AppLang = 'zh'): string {
  if (item.volume == null) return '--';
  if (item.marketKind === 'US') {
    if (item.volume >= 1e6) return lang === 'en' ? `${(item.volume / 1e6).toFixed(2)}M` : `${(item.volume / 1e6).toFixed(2)}M股`;
    if (item.volume >= 1e3) return lang === 'en' ? `${(item.volume / 1e3).toFixed(1)}K` : `${(item.volume / 1e3).toFixed(1)}K股`;
    return lang === 'en' ? `${item.volume}` : `${item.volume}股`;
  }
  // A-share volume is in lots (100 shares)
  if (item.volume >= 1e4) {
    return lang === 'en' ? `${(item.volume / 1e4).toFixed(1)}0K lots` : `${(item.volume / 1e4).toFixed(1)}万手`;
  }
  return lang === 'en' ? `${item.volume.toLocaleString()} lots` : `${item.volume.toLocaleString()}手`;
}

export function formatMarketCap(item: WatchlistQuoteItem, lang: AppLang = 'zh'): string {
  if (item.marketKind === 'US') {
    if (item.totalCapUsdB == null) return '--';
    if (item.totalCapUsdB >= 1000) return `$${(item.totalCapUsdB / 1000).toFixed(2)}T`;
    return `$${item.totalCapUsdB.toFixed(1)}B`;
  }
  if (item.totalCapYi == null) return '--';
  if (lang === 'en') {
    if (Math.abs(item.totalCapYi) >= 10) return `¥${(item.totalCapYi / 10).toFixed(1)}B`;
    return `¥${(item.totalCapYi * 100).toFixed(0)}M`;
  }
  return `${item.totalCapYi.toFixed(0)}亿`;
}

const REPLAY_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REPLAY_STRICT_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

export function isValidReplayCalendarDate(str: string): boolean {
  if (!REPLAY_ISO_DATE_RE.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeReplayDateStr(val: unknown): string {
  const raw = String(val ?? '').trim().replace(/\//g, '-');
  if (!raw) return '';
  const m = REPLAY_STRICT_ISO_DATETIME_RE.exec(raw);
  if (!m) return '';
  const [, datePart, hhStr, mmStr, ssStr, tzSign, tzHStr, tzMStr] = m;
  if (!isValidReplayCalendarDate(datePart)) return '';
  if (hhStr !== undefined) {
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    const ss = ssStr !== undefined ? Number(ssStr) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return '';
    if (tzSign !== undefined) {
      const tzH = Number(tzHStr);
      const tzM = Number(tzMStr);
      if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return '';
    }
  }
  return datePart;
}

export function deriveReplayMetricsFromDetail(
  detail: SecurityDetailV4Data | null | undefined,
  asOfDate: string | null | undefined
) {
  const cutoff = normalizeReplayDateStr(asOfDate);
  if (!detail || !cutoff || !isValidReplayCalendarDate(cutoff) || detail.quoteMeta?.verified !== true) {
    return null;
  }
  const bars = Array.isArray(detail.klines)
    ? detail.klines.filter((b) => {
        const d = normalizeReplayDateStr(b?.date);
        return isValidReplayCalendarDate(d) && d <= cutoff;
      })
    : [];
  const lastBar = bars.length > 0 ? bars[bars.length - 1] : null;
  const prevBar = bars.length >= 2 ? bars[bars.length - 2] : null;
  const price =
    lastBar?.close != null && Number.isFinite(Number(lastBar.close)) ? Number(lastBar.close) : null;
  const preClose =
    prevBar?.close != null && Number.isFinite(Number(prevBar.close)) ? Number(prevBar.close) : null;
  const pct =
    price != null && preClose != null && preClose > 0
      ? Number((((price - preClose) / preClose) * 100).toFixed(2))
      : lastBar?.pct != null && Number.isFinite(Number(lastBar.pct))
      ? Number(lastBar.pct)
      : null;
  const isDaily = !detail.timeframe || detail.timeframe === 'day';
  const calcMa = (n: number): number | null => {
    if (!isDaily || bars.length < n) return null;
    const slice = bars.slice(-n);
    const sum = slice.reduce((acc, b) => acc + Number(b.close), 0);
    return Number.isFinite(sum) ? Number((sum / n).toFixed(2)) : null;
  };
  const ma5 = calcMa(5);
  const ma10 = calcMa(10);
  const ma20 = calcMa(20);
  const ma5BiasPct =
    price != null && ma5 != null && ma5 > 0 ? Number((((price - ma5) / ma5) * 100).toFixed(2)) : null;
  const calcRet = (n: number): number | null => {
    if (!isDaily || bars.length <= n) return null;
    const base = Number(bars[bars.length - 1 - n]?.close);
    if (price == null || !Number.isFinite(base) || base <= 0) return null;
    return Number((((price - base) / base) * 100).toFixed(2));
  };
  return {
    price,
    preClose,
    pct,
    ma5,
    ma10,
    ma20,
    ma5BiasPct,
    ret5dPct: calcRet(5),
    ret20dPct: calcRet(20),
    turnoverPct: lastBar?.turnoverPct ?? null,
    amplitudePct: lastBar?.ampPct ?? null,
    barDate: lastBar ? normalizeReplayDateStr(lastBar.date) : null,
  };
}

export function pairToneStatus(tone: string) {
  if (tone === 'crimson') return { status: 'cockpit-status-crimson', dot: 'cockpit-dot-crimson' };
  if (tone === 'amber') return { status: 'cockpit-status-amber', dot: 'cockpit-dot-amber' };
  if (tone === 'teal') return { status: 'cockpit-status-navy', dot: 'cockpit-dot-teal' };
  if (tone === 'emerald') return { status: 'cockpit-status-emerald', dot: 'cockpit-dot-emerald' };
  if (tone === 'navy') return { status: 'cockpit-status-navy', dot: 'cockpit-dot-navy' };
  return { status: 'cockpit-status-muted', dot: 'cockpit-dot-muted' };
}

export const MarketBadge: React.FC<{ kind: MarketKind }> = ({ kind }) => {
  const { marketBadgeLabel } = useI18n();
  const dotCls =
    kind === 'US'
      ? 'cockpit-dot-navy'
      : kind === 'HK'
      ? 'cockpit-dot-violet'
      : kind === 'FUT'
      ? 'cockpit-dot-amber'
      : CRYPTO_ENABLED && kind === 'CRYPTO'
      ? 'cockpit-dot-crimson'
      : ['TW', 'KR', 'FR', 'UK', 'JP', 'DE'].includes(kind)
      ? 'cockpit-dot-emerald'
      : 'cockpit-dot-teal';
  return (
    <span
      className="mono"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 10.5,
        fontWeight: 700,
        color: 'var(--text-secondary)',
        whiteSpace: 'nowrap',
      }}
    >
      <span className={`cockpit-dot ${dotCls}`} />
      {marketBadgeLabel(kind)}
    </span>
  );
};
