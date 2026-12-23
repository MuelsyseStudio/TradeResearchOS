import type React from 'react';
import { useEffect, useState } from 'react';
import type { AppLang } from '../../i18n';
import type {
  IndexAnalysisDayPoint,
  IndexAnalysisPositionDetail,
  MarketTempBasis,
  MarketTempIndexAnalysisResponse,
  MarketTempMarket,
  MarketTempPositionTier,
  MarketTempRegimeId,
  MarketTempRegimeOverride,
  MarketTempSubView,
} from '../../types';

export type SubView = MarketTempSubView;
export type TempDaysWindow = 60 | 120 | 250;
export type SectorSortKey = 'amountYi' | 'temperature' | 'pct';
export type StyleWindow = '20d' | '60d';
export type AnalysisTf = 'day' | 'week';
export type SubChartMode = 'three_lines' | 'temp_position';
export type BarZoomWindow = 60 | 120 | 0;
export type TranslateFn = (zh: string, en: string) => string;

export interface DrawdownTier {
  id: string;
  label: string;
  pct: number;
  factorLabel: string;
  factorLabelEn: string;
  note: string;
  noteEn: string;
}

export interface PositionTierMeta extends MarketTempPositionTier {
  labelEn: string;
  rangeLabel: string;
  shortLabel: string;
  shortLabelEn: string;
}

export interface RegimeZoneMeta {
  /** Backend `regimeZone` matching key — do NOT localize this field. */
  key: string;
  /** Backend substring matching key — do NOT localize this field. */
  short: string;
  labelEn: string;
  shortEn: string;
  gaugeZh: string;
  gaugeEn: string;
  color: string;
  range: [number, number];
}

export interface HoverDateBus {
  get: () => string | null;
  set: (next: string | null) => void;
  subscribe: (cb: () => void) => () => void;
}

export const MARKET_OPTIONS: {
  id: MarketTempMarket;
  label: string;
  labelEn: string;
  shortLabel: string;
  shortLabelEn: string;
}[] = [
  { id: 'CN', label: 'A股', labelEn: 'CN A-Shares', shortLabel: 'A股', shortLabelEn: 'CN' },
  { id: 'US', label: '美股', labelEn: 'US', shortLabel: '美股', shortLabelEn: 'US' },
  { id: 'HK', label: '港股', labelEn: 'HK', shortLabel: '港股', shortLabelEn: 'HK' },
];

export const DAYS_OPTIONS: { value: TempDaysWindow; label: string; labelEn: string }[] = [
  { value: 60, label: '60日', labelEn: '60D' },
  { value: 120, label: '120日', labelEn: '120D' },
  { value: 250, label: '250日', labelEn: '250D' },
];

export const INTRADAY_CN_POOL_IDS = new Set(['cn_all', 'sh', 'hs300', 'cyb', 'kc50', 'zz500', 'zz1000']);

export const FALLBACK_AVAILABLE_INDICES: {
  id: string;
  name: string;
  nameEn: string;
  market: MarketTempMarket;
  code: string;
}[] = [
  { id: 'cn_all', name: '全A(国证A指)', nameEn: 'CN All-A', market: 'CN', code: '399317' },
  { id: 'sh', name: '上证指数', nameEn: 'SSE Composite', market: 'CN', code: '000001' },
  { id: 'hs300', name: '沪深300', nameEn: 'CSI 300', market: 'CN', code: '000300' },
  { id: 'cyb', name: '创业板指', nameEn: 'ChiNext', market: 'CN', code: '399006' },
  { id: 'kc50', name: '科创50', nameEn: 'STAR 50', market: 'CN', code: '000688' },
  { id: 'zz500', name: '中证500', nameEn: 'CSI 500', market: 'CN', code: '000905' },
  { id: 'zz1000', name: '中证1000', nameEn: 'CSI 1000', market: 'CN', code: '000852' },
  { id: 'spx', name: '标普500', nameEn: 'S&P 500', market: 'US', code: 'SPX' },
  { id: 'ndx', name: '纳指100', nameEn: 'Nasdaq 100', market: 'US', code: 'NDX' },
  { id: 'dji', name: '道琼斯', nameEn: 'Dow Jones', market: 'US', code: 'DJIA' },
  { id: 'iwm', name: '罗素2000 ETF（IWM）', nameEn: 'Russell 2000 ETF (IWM)', market: 'US', code: 'IWM' },
  { id: 'sox', name: '费城半导体', nameEn: 'PHLX Semi', market: 'US', code: 'SOX' },
  { id: 'hsi', name: '恒生指数', nameEn: 'Hang Seng', market: 'HK', code: 'HSI' },
  { id: 'hstech', name: '恒生科技', nameEn: 'HS Tech', market: 'HK', code: 'HSTECH' },
  { id: 'hscei', name: '国企指数', nameEn: 'HSCEI', market: 'HK', code: 'HSCEI' },
];

export const DRAWDOWN_TIERS: DrawdownTier[] = [
  {
    id: 'dd_0_5',
    label: '0–5%',
    pct: 2,
    factorLabel: '×1.00',
    factorLabelEn: '×1.00',
    note: '正常执行波动预算与体制参考上限',
    noteEn: 'Normal execution under volatility budget and regime cap',
  },
  {
    id: 'dd_5_10',
    label: '5–10%',
    pct: 7,
    factorLabel: '×0.75',
    factorLabelEn: '×0.75',
    note: '净值轻度回撤，理论仓位降档至 75%',
    noteEn: 'Mild NAV drawdown; theoretical allocation scaled to 75%',
  },
  {
    id: 'dd_10_15',
    label: '10–15%',
    pct: 12,
    factorLabel: '×0.50',
    factorLabelEn: '×0.50',
    note: '回撤警戒区，理论仓位减半防御',
    noteEn: 'Drawdown alert zone; theoretical allocation halved defensively',
  },
  {
    id: 'dd_15_plus',
    label: '≥15%',
    pct: 18,
    factorLabel: '停买·≤15%',
    factorLabelEn: 'Halt·≤15%',
    note: '深度回撤停买护栏（×0.00）：新增开仓归零，存量总上限硬锁 ≤15%',
    noteEn: 'Deep drawdown halt guardrail (×0.00): new entries locked at 0%, total holdings hard-capped at ≤15%',
  },
];

export const REGIME_ZONES: RegimeZoneMeta[] = [
  {
    key: '防守冰点区',
    short: '防守冰点',
    labelEn: 'Defense Freeze',
    shortEn: 'Defense',
    gaugeZh: '防守',
    gaugeEn: 'Defense',
    color: 'var(--teal)',
    range: [0, 45],
  },
  {
    key: '降温收缩区',
    short: '降温收缩',
    labelEn: 'Cooling & Reduce',
    shortEn: 'Cooling',
    gaugeZh: '降温',
    gaugeEn: 'Cooling',
    color: 'var(--amber)',
    range: [45, 90],
  },
  {
    key: '中线操作区',
    short: '中线操作',
    labelEn: 'Mid-Term Swing',
    shortEn: 'Swing',
    gaugeZh: '中线',
    gaugeEn: 'Swing',
    color: 'var(--navy)',
    range: [90, 135],
  },
  {
    key: '主升顺势区',
    short: '主升顺势',
    labelEn: 'Main Uptrend',
    shortEn: 'Uptrend',
    gaugeZh: '主升',
    gaugeEn: 'Uptrend',
    color: 'var(--crimson)',
    range: [135, 180],
  },
];

export const REGIME_OPTIONS: {
  id: MarketTempRegimeOverride;
  label: string;
  labelEn: string;
  sharesTag: string;
  sharesTagEn: string;
}[] = [
  { id: 'auto', label: '自动识别', labelEn: 'Auto Detect', sharesTag: '按量价结构判定', sharesTagEn: 'By Price-Volume Structure' },
  { id: 'bull_main_wave', label: '牛市主升', labelEn: 'Bull Main Wave', sharesTag: '55/25', sharesTagEn: '55/25' },
  { id: 'structural_rotation', label: '结构轮动', labelEn: 'Structural Rotation', sharesTag: '55/10', sharesTagEn: '55/10' },
  { id: 'weak_choppy', label: '弱市震荡', labelEn: 'Weak Choppy', sharesTag: '35/5', sharesTagEn: '35/5' },
  { id: 'bear_liquidity_crunch', label: '熊市枯竭', labelEn: 'Bear Crunch', sharesTag: '20/5', sharesTagEn: '20/5' },
];

export const REGIME_NAME_MAP: Record<MarketTempRegimeId, { zh: string; en: string }> = {
  bull_main_wave: { zh: '牛市主升 (55/25)', en: 'Bull Main Wave (55/25)' },
  structural_rotation: { zh: '结构轮动 (55/10)', en: 'Structural Rotation (55/10)' },
  weak_choppy: { zh: '弱市震荡 (35/5)', en: 'Weak Choppy (35/5)' },
  bear_liquidity_crunch: { zh: '熊市枯竭 (20/5)', en: 'Bear Crunch (20/5)' },
};

export const TARGET_VOL_OPTIONS: number[] = [8, 10, 12, 15];

export const POSITION_TIER_LEGEND: PositionTierMeta[] = [
  {
    tier: 1,
    key: 'defense',
    label: '极轻防守 / 熔断区',
    labelEn: 'Ultra-Light Defense / Halt',
    shortLabel: '极轻防守',
    shortLabelEn: 'Ultra-Light',
    rangeLabel: '0–20%',
    color: '#64748b',
  },
  {
    tier: 2,
    key: 'cautious',
    label: '低仓试错 / 熊隔离',
    labelEn: 'Low Probe / Bear Isolation',
    shortLabel: '低仓试错',
    shortLabelEn: 'Low Probe',
    rangeLabel: '20–35%',
    color: 'var(--teal)',
  },
  {
    tier: 3,
    key: 'balanced',
    label: '中线均衡配置区',
    labelEn: 'Balanced Swing Zone',
    shortLabel: '中线均衡',
    shortLabelEn: 'Balanced',
    rangeLabel: '35–55%',
    color: 'var(--navy)',
  },
  {
    tier: 4,
    key: 'offensive',
    label: '偏多顺势持股区',
    labelEn: 'Trend-Following Hold',
    shortLabel: '偏多顺势',
    shortLabelEn: 'Trend Hold',
    rangeLabel: '55–70%',
    color: 'var(--amber)',
  },
  {
    tier: 5,
    key: 'full',
    label: '主升满额进攻区',
    labelEn: 'Full Offensive Uptrend',
    shortLabel: '主升满额',
    shortLabelEn: 'Full Offense',
    rangeLabel: '>70%',
    color: 'var(--crimson)',
  },
];

/**
 * Return current Shanghai (Asia/Shanghai) calendar date as YYYY-MM-DD,
 * falling back to local calendar year/month/day if Intl timeZone is unavailable.
 */
export function getShanghaiCalendarDate(now: Date = new Date()): string {
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) {
      return formatted;
    }
  } catch {
    // Fallback to local calendar date below
  }
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getMarketLabel(mk: MarketTempMarket, t: TranslateFn): string {
  const found = MARKET_OPTIONS.find((m) => m.id === mk);
  return found ? t(found.shortLabel, found.shortLabelEn) : mk;
}

export function getIndexDisplayName(
  id: string | undefined,
  rawName: string | undefined,
  lang: AppLang
): string {
  if (lang === 'en' && id) {
    const known = FALLBACK_AVAILABLE_INDICES.find((item) => item.id === id);
    if (known) return known.nameEn;
  }
  if (rawName) return rawName;
  if (id) {
    const known = FALLBACK_AVAILABLE_INDICES.find((item) => item.id === id);
    if (known) return lang === 'en' ? known.nameEn : known.name;
    return id;
  }
  return '';
}

export function translateRegimeZone(
  zone: string | null | undefined,
  t: TranslateFn,
  lang: AppLang
): string {
  const safe = String(zone || '').trim();
  if (!safe) return t('中线操作区', 'Mid-Term Swing');
  if (lang !== 'en') return safe;
  const hit = REGIME_ZONES.find((z) => safe === z.key || safe.includes(z.short));
  return hit ? hit.labelEn : safe;
}

export function translateRegimeName(
  regimeId: MarketTempRegimeId | undefined,
  rawName: string | undefined,
  lang: AppLang
): string {
  if (regimeId && REGIME_NAME_MAP[regimeId]) {
    return lang === 'en' ? REGIME_NAME_MAP[regimeId].en : rawName || REGIME_NAME_MAP[regimeId].zh;
  }
  return rawName || '';
}

export function translateBreadthBinLabel(label: string, lang: AppLang): string {
  if (lang !== 'en') return label;
  const map: Record<string, string> = {
    '涨停': 'Limit+',
    '跌停': 'Limit-',
    '平': 'Flat',
    '平盘': 'Flat',
  };
  return map[label] || label;
}

export function translateMarkerLabel(
  marker: 'warm_confirm' | 'cool_confirm' | null | undefined,
  rawLabel: string | null | undefined,
  t: TranslateFn,
  lang: AppLang
): string {
  if (lang === 'en') {
    if (marker === 'warm_confirm') return 'Warming';
    if (marker === 'cool_confirm') return 'Cooling';
  }
  if (rawLabel) return rawLabel;
  return marker === 'warm_confirm' ? t('升温确认', 'Warming') : t('降温确认', 'Cooling');
}

export function getPositionTierMeta(
  posPct: number | null | undefined,
  serverTier?: MarketTempPositionTier | null,
  lang: AppLang = 'zh'
): PositionTierMeta {
  const v = posPct != null && Number.isFinite(posPct) ? posPct : 0;
  let base: PositionTierMeta;
  if (v <= 20) base = POSITION_TIER_LEGEND[0];
  else if (v <= 35) base = POSITION_TIER_LEGEND[1];
  else if (v <= 55) base = POSITION_TIER_LEGEND[2];
  else if (v <= 70) base = POSITION_TIER_LEGEND[3];
  else base = POSITION_TIER_LEGEND[4];

  if (serverTier) {
    const matched = POSITION_TIER_LEGEND.find((item) => item.tier === serverTier.tier) || base;
    return {
      ...matched,
      label: lang === 'en' ? matched.labelEn : serverTier.label || matched.label,
      shortLabel: lang === 'en' ? matched.shortLabelEn : matched.shortLabel,
      color: serverTier.color || matched.color,
    };
  }
  return lang === 'en'
    ? { ...base, label: base.labelEn, shortLabel: base.shortLabelEn }
    : base;
}

export function fmtPosPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '--';
  const r0 = Math.round(v);
  if (Math.abs(v - r0) < 0.005) return `${r0}%`;
  const r1 = Math.round(v * 10) / 10;
  if (getPositionTierMeta(r1).tier !== getPositionTierMeta(v).tier) {
    return `${v.toFixed(2)}%`;
  }
  return `${r1.toFixed(1)}%`;
}

export function fmtSignedPosDelta(delta: number): string {
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.005) return '0%';
  const abs = Math.abs(delta);
  const numStr =
    abs < 0.1
      ? abs.toFixed(2)
      : Math.abs(abs - Math.round(abs)) < 0.05
      ? String(Math.round(abs))
      : abs.toFixed(1);
  return `${delta > 0 ? '+' : '-'}${numStr}%`;
}

export function formatUserFriendlyError(
  err: unknown,
  fallback: string,
  t: TranslateFn = (zh) => zh
): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (/超时|timeout|abort/i.test(trimmed)) {
    return t(
      '行情数据加载超时，请检查本地服务或网络后重试',
      'Market data request timed out. Please check local service or network and retry.'
    );
  }
  if (/无法连接|网络|failed to fetch/i.test(trimmed)) {
    return t(
      '暂时无法连接本地数据服务，请确认服务已启动后重试',
      'Cannot connect to local data service. Please verify the service is running and retry.'
    );
  }
  if (/[A-Za-z]{2,}|[<>{}\[\]\\]|:\d{2,5}/.test(trimmed) || trimmed.length > 80) {
    return fallback;
  }
  return trimmed;
}

export function getExecutedPosPct(pos?: IndexAnalysisPositionDetail | null): number {
  if (!pos) return 0;
  const raw = pos.executedPosPct ?? pos.finalPosPct;
  return Number.isFinite(raw) ? raw : 0;
}

export function getBasisBadgeMeta(
  basis?: MarketTempBasis | null,
  basisLabel?: string | null,
  t: TranslateFn = (zh) => zh,
  lang: AppLang = 'zh'
): {
  label: string;
  shortLabel: string;
  color: string;
  bg: string;
  isFullBreadth: boolean;
  isProxy: boolean;
  isPartial?: boolean;
} {
  if (basis === 'historical_constituents') {
    const label = lang === 'en' ? 'Historical Constituents' : basisLabel || t('历史成分广度', 'Historical Constituents');
    return {
      label,
      shortLabel: t('历史成分广度', 'Hist. Breadth'),
      color: 'var(--teal)',
      bg: 'color-mix(in srgb, var(--teal) 13%, transparent)',
      isFullBreadth: true,
      isProxy: false,
    };
  }
  if (basis === 'current_roster_breadth' || basis === 'constituent_breadth') {
    const label = lang === 'en' ? 'Current Roster Breadth' : basisLabel || t('现行名册广度', 'Current Roster Breadth');
    return {
      label,
      shortLabel: t('现行名册广度', 'Roster Breadth'),
      color: 'var(--navy)',
      bg: 'color-mix(in srgb, var(--navy) 12%, transparent)',
      isFullBreadth: true,
      isProxy: false,
    };
  }
  if (basis === 'intraday_live') {
    const label = lang === 'en' ? 'Intraday 3-Factor' : basisLabel || t('盘中实时三因子', 'Intraday 3-Factor');
    return {
      label,
      shortLabel: t('盘中三因子', 'Intraday 3F'),
      color: 'var(--teal)',
      bg: 'color-mix(in srgb, var(--teal) 13%, transparent)',
      isFullBreadth: true,
      isProxy: false,
    };
  }
  if (basis === 'partial_breadth') {
    const label = lang === 'en' ? 'Partial Factors (P+B, F Pending)' : basisLabel || t('部分因子（P+B，F 待补）', 'Partial (P+B)');
    return {
      label,
      shortLabel: t('部分因子 P+B', 'Partial P+B'),
      color: 'var(--teal)',
      bg: 'color-mix(in srgb, var(--teal) 10%, var(--bg-soft))',
      isFullBreadth: false,
      isProxy: false,
      isPartial: true,
    };
  }
  if (basis === 'partial_flow') {
    const label = lang === 'en' ? 'Partial Factors (P+F, B Pending)' : basisLabel || t('部分因子（P+F，B 待补）', 'Partial (P+F)');
    return {
      label,
      shortLabel: t('部分因子 P+F', 'Partial P+F'),
      color: 'var(--amber)',
      bg: 'color-mix(in srgb, var(--amber) 11%, var(--bg-soft))',
      isFullBreadth: false,
      isProxy: false,
      isPartial: true,
    };
  }
  const label = lang === 'en' ? 'Price Proxy · B/F Pending' : basisLabel || t('价格代理 · B/F 待补', 'Price Proxy · B/F Pending');
  return {
    label,
    shortLabel: t('价格代理 · B/F 待补', 'Price Proxy · B/F N/A'),
    color: 'var(--amber)',
    bg: 'color-mix(in srgb, var(--amber) 11%, var(--bg-soft))',
    isFullBreadth: false,
    isProxy: true,
  };
}

export function getTempZoneMeta(
  temp: number | null | undefined,
  tempZone?: 'hot' | 'cold' | 'neutral',
  tempZoneLabel?: string,
  t: TranslateFn = (zh) => zh,
  lang: AppLang = 'zh'
): { label: string; color: string; bg: string; kind: 'high' | 'low' | 'mid' } | null {
  if (temp == null || !Number.isFinite(temp)) return null;
  if (tempZone === 'hot' || temp >= 70) {
    return {
      label: lang === 'en' ? 'Hot Zone (T≥70)' : tempZoneLabel || t('高温区 (T≥70)', 'Hot Zone (T≥70)'),
      color: 'var(--crimson)',
      bg: 'color-mix(in srgb, var(--crimson) 12%, transparent)',
      kind: 'high',
    };
  }
  if (tempZone === 'cold' || temp < 30) {
    return {
      label: lang === 'en' ? 'Cold Zone (T<30)' : tempZoneLabel || t('低温区 (T<30)', 'Cold Zone (T<30)'),
      color: 'var(--teal)',
      bg: 'color-mix(in srgb, var(--teal) 13%, transparent)',
      kind: 'low',
    };
  }
  return {
    label: lang === 'en' ? 'Neutral Zone' : tempZoneLabel || t('中性区', 'Neutral Zone'),
    color: 'var(--navy)',
    bg: 'color-mix(in srgb, var(--navy) 10%, transparent)',
    kind: 'mid',
  };
}

/**
 * Read-only sensitivity band for missing temperature inputs (price_proxy or pending B/F).
 * Strictly preserves official temperature T = 0.45P + 0.35B + 0.20F and position formulas.
 */
export function computeTemperatureSensitivityBand(
  pScore: number | null | undefined,
  bScore: number | null | undefined,
  fScore: number | null | undefined,
  basis?: MarketTempBasis | null,
  t: TranslateFn = (zh) => zh
): {
  minScore: number;
  maxScore: number;
  missingDims: string[];
  crossesTier: boolean;
  summary: string;
} | null {
  const isProxy = basis === 'price_proxy';
  const pOk = pScore != null && Number.isFinite(pScore);
  const bOk = !isProxy && bScore != null && Number.isFinite(bScore);
  const fOk = !isProxy && fScore != null && Number.isFinite(fScore);
  if (!isProxy && pOk && bOk && fOk) return null;
  if (!pOk && !bOk && !fOk) return null;
  const missingDims: string[] = [];
  if (!pOk) missingDims.push('P');
  if (!bOk) missingDims.push('B');
  if (!fOk) missingDims.push('F');
  if (missingDims.length === 0) return null;
  const minScore = Number(
    (0.45 * (pOk ? Number(pScore) : 10) + 0.35 * (bOk ? Number(bScore) : 10) + 0.2 * (fOk ? Number(fScore) : 10)).toFixed(1)
  );
  const maxScore = Number(
    (0.45 * (pOk ? Number(pScore) : 90) + 0.35 * (bOk ? Number(bScore) : 90) + 0.2 * (fOk ? Number(fScore) : 90)).toFixed(1)
  );
  const zoneOf = (v: number) => (v < 30 ? 'cold' : v >= 70 ? 'hot' : 'neutral');
  const crossesTier = zoneOf(minScore) !== zoneOf(maxScore);
  const dimsJoined = missingDims.join('/');
  const summary = crossesTier
    ? t(
        `缺口敏感区间 ${minScore.toFixed(1)}° ~ ${maxScore.toFixed(1)}°（缺 ${dimsJoined} · 跨温区边界·决策从严）`,
        `Gap Band ${minScore.toFixed(1)}°–${maxScore.toFixed(1)}° (No ${dimsJoined} · Crosses Zone · Strict)`
      )
    : t(
        `缺口敏感区间 ${minScore.toFixed(1)}° ~ ${maxScore.toFixed(1)}°（缺 ${dimsJoined} · 不改变温区结论）`,
        `Gap Band ${minScore.toFixed(1)}°–${maxScore.toFixed(1)}° (No ${dimsJoined} · Same Zone)`
      );
  return { minScore, maxScore, missingDims, crossesTier, summary };
}

export function useContainerWidth(
  ref: React.RefObject<HTMLDivElement | null>,
  fallback = 640,
  triggerKey?: string | number | boolean
): number {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth <= 0) return;
      const next = Math.max(240, Math.round(el.clientWidth));
      setWidth(Math.min(2000, next));
    };
    measure();
    const raf = window.requestAnimationFrame(measure);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.cancelAnimationFrame(raf);
    }
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [ref, triggerKey]);
  return width;
}

export function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '--';
  return v.toFixed(digits);
}

export function fmtSigned(v: number | null | undefined, digits = 1, suffix = ''): string {
  if (v == null || !Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

export function fmtIndexPoint(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '--';
  if (Math.abs(v) >= 1000) {
    return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return v.toFixed(2);
}

export function getTempColor(temp: number | null | undefined): string {
  if (temp == null || !Number.isFinite(temp)) return 'var(--text-muted)';
  if (temp >= 70) return 'var(--crimson)';
  if (temp >= 55) return 'var(--amber)';
  if (temp >= 30) return 'var(--navy)';
  return 'var(--teal)';
}

export function getTempToneClass(temp: number | null | undefined): string {
  if (temp == null || !Number.isFinite(temp)) return 'badge-muted';
  if (temp >= 70) return 'badge-crimson';
  if (temp >= 55) return 'badge-amber';
  if (temp >= 30) return 'badge-navy';
  return 'badge-teal';
}

function translateStateLabel(s: string, lang: AppLang): string {
  if (lang !== 'en') return s;
  if (s.includes('升温确认')) return 'Warming Confirmed';
  if (s.includes('降温确认')) return 'Cooling Confirmed';
  if (s.includes('高潮')) return 'Climax';
  if (s.includes('高温')) return 'Overheated';
  if (s.includes('升温')) return 'Warming';
  if (s.includes('偏暖')) return 'Mildly Warm';
  if (s.includes('修复')) return 'Rebounding';
  if (s.includes('熔断')) return 'Halted';
  if (s.includes('阴跌')) return 'Grinding Down';
  if (s.includes('低温') || s.includes('冰点')) return 'Cold / Freeze';
  if (s.includes('降温')) return 'Cooling';
  if (s.includes('回落')) return 'Pulling Back';
  if (s.includes('偏冷')) return 'Chilly';
  if (s.includes('收缩')) return 'Contracting';
  if (s.includes('震荡')) return 'Range-Bound';
  if (s.includes('分歧')) return 'Diverging';
  if (s.includes('中性')) return 'Neutral';
  return s;
}

export function getStateMeta(
  state?: string | null,
  t: TranslateFn = (zh) => zh,
  lang: AppLang = 'zh'
): { color: string; bg: string; label: string } {
  const s = String(state || '').trim();
  if (!s) return { color: 'var(--text-muted)', bg: 'var(--bg-soft)', label: t('震荡', 'Range-Bound') };
  const label = translateStateLabel(s, lang);
  if (s.includes('升温确认')) {
    return { color: 'var(--crimson)', bg: 'color-mix(in srgb, var(--crimson) 12%, transparent)', label };
  }
  if (s.includes('升温') || s.includes('偏暖') || s.includes('修复') || s.includes('高潮') || s.includes('高温')) {
    return { color: 'var(--amber)', bg: 'color-mix(in srgb, var(--amber) 13%, transparent)', label };
  }
  if (s.includes('降温确认') || s.includes('低温') || s.includes('熔断') || s.includes('阴跌')) {
    return { color: 'var(--teal)', bg: 'color-mix(in srgb, var(--teal) 13%, transparent)', label };
  }
  if (s.includes('降温') || s.includes('回落') || s.includes('偏冷') || s.includes('收缩')) {
    return { color: 'var(--emerald)', bg: 'color-mix(in srgb, var(--emerald) 12%, transparent)', label };
  }
  return { color: 'var(--text-secondary)', bg: 'var(--bg-soft)', label };
}

export function getRegimeColor(zone?: string | null): string {
  if (!zone) return 'var(--navy)';
  if (zone.includes('主升')) return 'var(--crimson)';
  if (zone.includes('中线') || zone.includes('轮动') || zone.includes('均衡')) return 'var(--navy)';
  if (zone.includes('降温') || zone.includes('震荡') || zone.includes('顺势')) return 'var(--amber)';
  if (zone.includes('防守') || zone.includes('熊') || zone.includes('枯竭')) return 'var(--teal)';
  return 'var(--navy)';
}

export function buildLinePath(points: { x: number; y: number | null }[]): string {
  const segs: string[] = [];
  let cur: string[] = [];
  for (const pt of points) {
    if (pt.y == null || !Number.isFinite(pt.y)) {
      if (cur.length >= 2) segs.push(cur.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c}`).join(' '));
      cur = [];
      continue;
    }
    cur.push(`${pt.x.toFixed(1)},${pt.y.toFixed(1)}`);
  }
  if (cur.length >= 2) segs.push(cur.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c}`).join(' '));
  return segs.join(' ');
}

export function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number): { x: number; y: number } {
  const rad = ((180 - angleDeg) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy - r * Math.sin(rad),
  };
}

export function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const start = polarToCartesian(cx, cy, r, startAngle);
  const end = polarToCartesian(cx, cy, r, endAngle);
  const largeArc = Math.abs(endAngle - startAngle) > 180 ? 1 : 0;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

export function createHoverDateBus(): HoverDateBus {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (next: string | null) => {
      if (current === next) return;
      current = next;
      listeners.forEach((cb) => cb());
    },
    subscribe: (cb: () => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

export interface TurnoverComparisonStats {
  v2AvgPosPct: number;
  v1AvgPosPct: number;
  v2TurnoverPct: number;
  v1TurnoverPct: number;
  v2RebalanceDays: number;
  v1RebalanceDays: number;
}

export function sliceVisibleAnalysisBars(
  allBars: IndexAnalysisDayPoint[],
  barZoom: BarZoomWindow,
  lockedDate: string | null
): IndexAnalysisDayPoint[] {
  if (!allBars.length) return [];
  if (barZoom === 0 || allBars.length <= barZoom) return allBars;
  if (lockedDate) {
    const idx = allBars.findIndex((b) => b.date === lockedDate);
    if (idx >= 0 && idx < allBars.length - barZoom) {
      const start = Math.max(0, idx - 12);
      return allBars.slice(start, Math.min(allBars.length, start + barZoom));
    }
  }
  return allBars.slice(-barZoom);
}

export function computeEffectiveChannelBounds(
  lockedDate: string | null,
  allBars: IndexAnalysisDayPoint[],
  nearResistance?: number | null,
  rangeFloor?: number | null
): { effectiveNearResistance: number | null; effectiveRangeFloor: number | null } {
  if (!lockedDate || !allBars.length) {
    return {
      effectiveNearResistance: nearResistance ?? null,
      effectiveRangeFloor: rangeFloor ?? null,
    };
  }
  const lockIdx = allBars.findIndex((b) => b.date === lockedDate);
  if (lockIdx < 0 || lockIdx === allBars.length - 1) {
    return {
      effectiveNearResistance: nearResistance ?? null,
      effectiveRangeFloor: rangeFloor ?? null,
    };
  }
  const start = Math.max(0, lockIdx - 59);
  const causalWindow = allBars.slice(start, lockIdx + 1);
  const highs = causalWindow.map((b) => b.high).filter((v) => Number.isFinite(v));
  const lows = causalWindow.map((b) => b.low).filter((v) => Number.isFinite(v));
  return {
    effectiveNearResistance: highs.length ? Math.max(...highs) : null,
    effectiveRangeFloor: lows.length ? Math.min(...lows) : null,
  };
}

export function groupAvailableIndices(
  availableIndices?: MarketTempIndexAnalysisResponse['availableIndices'] | null
): Record<MarketTempMarket, { id: string; name: string; market: MarketTempMarket; code: string }[]> {
  const src = availableIndices?.length ? availableIndices : FALLBACK_AVAILABLE_INDICES;
  const groups: Record<MarketTempMarket, { id: string; name: string; market: MarketTempMarket; code: string }[]> = {
    CN: [],
    US: [],
    HK: [],
  };
  for (const item of src) {
    const mk = (item.market === 'US' || item.market === 'HK' ? item.market : 'CN') as MarketTempMarket;
    groups[mk].push({ ...item, market: mk });
  }
  return groups;
}

export function computeTurnoverComparison(
  visibleBars: IndexAnalysisDayPoint[],
  fullSeriesLength: number | undefined,
  serverStats?: TurnoverComparisonStats | null
): TurnoverComparisonStats | null {
  const isFullWindow = visibleBars.length === fullSeriesLength;
  if (isFullWindow && serverStats) return serverStats;
  if (visibleBars.length < 2) return null;
  const round2 = (v: number) => (Number.isFinite(v) ? Number(v.toFixed(2)) : 0);
  let v2Turnover = 0;
  let v1Turnover = 0;
  let v2Days = 0;
  let v1Days = 0;
  let v2Sum = 0;
  let v1Sum = 0;
  for (let i = 0; i < visibleBars.length; i++) {
    const curV2 = getExecutedPosPct(visibleBars[i].position);
    const rawV1 = visibleBars[i].position?.legacyPosPct;
    const curV1 = rawV1 != null && Number.isFinite(rawV1) ? rawV1 : curV2;
    v2Sum += curV2;
    v1Sum += curV1;
    if (i > 0) {
      const prevV2 = getExecutedPosPct(visibleBars[i - 1].position);
      const rawPrevV1 = visibleBars[i - 1].position?.legacyPosPct;
      const prevV1 = rawPrevV1 != null && Number.isFinite(rawPrevV1) ? rawPrevV1 : prevV2;
      const dv2 = Math.abs(curV2 - prevV2);
      const dv1 = Math.abs(curV1 - prevV1);
      v2Turnover += dv2;
      v1Turnover += dv1;
      if (dv2 >= 0.01 - 1e-9) v2Days += 1;
      if (dv1 >= 0.01 - 1e-9) v1Days += 1;
    }
  }
  const len = visibleBars.length;
  return {
    v2AvgPosPct: round2(v2Sum / len),
    v1AvgPosPct: round2(v1Sum / len),
    v2TurnoverPct: round2(v2Turnover),
    v1TurnoverPct: round2(v1Turnover),
    v2RebalanceDays: v2Days,
    v1RebalanceDays: v1Days,
  };
}

export function triggerHtmlDownload(html: string, fileName: string): void {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}
