import scopeAliases from '../../../server/routes/universe-scope-aliases.json';
import { CRYPTO_ENABLED } from '../../config/edition';
import type { AppLang } from '../../i18n';
import type {
  AiSafeConfig,
  BackgroundJobSummary,
  EntityRef,
  QuantFactorDef,
  QuantFactorIcResponse,
  QuantHardFilter as HardFilterRule,
  QuantMarket,
  QuantPrivateFundTemplate as PrivateFundTemplateDef,
  QuantWalkForwardResult,
  VisualRuleConfig,
  WorkspaceData,
} from '../../types';

export interface BacktestLabPageProps {
  workspace: WorkspaceData;
  aiConfig: AiSafeConfig | null;
  onJobStarted?: (job: BackgroundJobSummary) => void;
  onOpenEntity?: (ref: EntityRef) => void;
  onOpenFullscreenStock?: (secidOrQuery: string) => void;
  onToast: (msg: string) => void;
}

export type SubTab = 'workspace' | 'sweep' | 'screener' | 'report' | 'compare' | 'data';

/**
 * Local calendar YYYY-MM-DD (avoids UTC shift before 08:00 Beijing time).
 */
export function getLocalTodayIso(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export interface CoreUniversePreset {
  id: string;
  label: string;
  labelEn: string;
  symbols: string[];
}

export const CN_CORE_UNIVERSE_PRESETS: CoreUniversePreset[] = [
  {
    id: 'tech_leaders',
    label: 'A股科技成长核心(10只)',
    labelEn: 'CN Tech Growth Core (10)',
    symbols: [
      '300308.SZ',
      '300502.SZ',
      '002384.SZ',
      '688256.SH',
      '601138.SH',
      '002371.SZ',
      '688981.SH',
      '300750.SZ',
      '002594.SZ',
      '688041.SH',
    ],
  },
  {
    id: 'hs300_core',
    label: '沪深300权重精选(10只)',
    labelEn: 'CSI 300 Core Weights (10)',
    symbols: [
      '600519.SH',
      '601318.SH',
      '600036.SH',
      '601398.SH',
      '000333.SZ',
      '601899.SH',
      '600900.SH',
      '601088.SH',
      '000858.SZ',
      '600030.SH',
    ],
  },
];

export interface MarketPresetDef {
  label: string;
  labelEn: string;
  badge: string;
  badgeEn: string;
  defaultCash: number;
  benchmark: string;
  defaultSymbols: string[];
  rulesHint: string;
  rulesHintEn: string;
}

export const MARKET_PRESETS: Partial<Record<QuantMarket, MarketPresetDef>> = {
  CN: {
    label: 'A股 (CN)',
    labelEn: 'China A (CN)',
    badge: 'T+1 · 涨跌停 · 分板块申报 · 印花税',
    badgeEn: 'T+1 · Price Limits · Board Lot Rules · Stamp Duty',
    defaultCash: 1_000_000,
    benchmark: '000300.SH',
    defaultSymbols: ['300308.SZ', '002384.SZ'],
    rulesHint: '沪深普通股按 T+1 撮合。主板、创业板买入按 100 股整手，科创板单笔至少 200 股、按 1 股递增；不足 200 股的余额可一次卖清。默认卖出印花税 0.05%，最低佣金 5 元。',
    rulesHintEn: 'Shanghai and Shenzhen stocks settle T+1. Main board and ChiNext buys use 100-share lots. STAR orders start at 200 shares with one-share increments. A smaller balance can be sold in full. Default sell stamp duty is 0.05%, with a ¥5 minimum commission.',
  },
  US: {
    label: '美股 (US)',
    labelEn: 'US Equities (US)',
    badge: 'T+0 · 无涨跌停 · 1股 · USD',
    badgeEn: 'T+0 · No Price Limit · 1-sh · USD',
    defaultCash: 100_000,
    benchmark: 'SPY.US',
    defaultSymbols: ['NVDA.US'],
    rulesHint: 'T+0 当日可买可卖、无涨跌幅限制、1股起买、支持做空、无印花税',
    rulesHintEn: 'T+0 intraday trading, no daily price limits, 1-share min lot, short selling supported, no stamp duty',
  },
  HK: {
    label: '港股 (HK)',
    labelEn: 'Hong Kong (HK)',
    badge: 'T+0 · 每手lot · 双边0.1%印花税',
    badgeEn: 'T+0 · Board Lot · 0.1% Both-Way Stamp',
    defaultCash: 500_000,
    benchmark: '02800.HK',
    defaultSymbols: ['00700.HK'],
    rulesHint: 'T+0 回转、按标的每手股数 (lot_size) 撮合、双边 0.1% 印花税',
    rulesHintEn: 'T+0 trading, per-symbol board lot (lot_size) matching, 0.1% two-way stamp duty',
  },
  ...(CRYPTO_ENABLED
    ? {
        CRYPTO: {
          label: '加密 (CRYPTO)',
          labelEn: 'Crypto (CRYPTO)',
          badge: '24×7 · 小数仓位 · USDT',
          badgeEn: '24×7 · Fractional · USDT',
          defaultCash: 50_000,
          benchmark: 'BTC_USDT.CRYPTO',
          defaultSymbols: ['BTC_USDT.CRYPTO'],
          rulesHint: '7×24 含周末全年连续 K 线、支持 0.0001 小数仓位与双向交易、0.1% 手续费',
          rulesHintEn: '24×7 continuous bars incl. weekends, 0.0001 fractional sizing & long/short, 0.1% fee',
        },
      }
    : {}),
  FUT: {
    label: '期货 (FUT)',
    labelEn: 'Futures (FUT)',
    badge: 'T+0 · 多空双向 · 合约手数',
    badgeEn: 'T+0 · Long/Short · Contracts',
    defaultCash: 500_000,
    benchmark: '',
    defaultSymbols: [],
    rulesHint: 'T+0 双向合约撮合、按合约乘数与 0.01% 手续费结算',
    rulesHintEn: 'T+0 two-way contract matching, settled by contract multiplier and 0.01% fee',
  },
};

export const DEFAULT_VISUAL_RULE: VisualRuleConfig = {
  name: '可视化双均线 + 不追高乖离策略',
  positionWeight: 0.45,
  entryLogic: 'AND',
  exitLogic: 'OR',
  entryConditions: [
    { indicator: 'MA', period: 5, op: 'cross_above', rhsType: 'indicator', rhsIndicator: 'MA', rhsPeriod: 20 },
    { indicator: 'BIAS', period: 5, op: '<=', rhsType: 'value', value: 8 },
  ],
  exitConditions: [
    { indicator: 'MA', period: 5, op: 'cross_below', rhsType: 'indicator', rhsIndicator: 'MA', rhsPeriod: 20 },
  ],
};

export const COMPARE_COLORS = ['var(--crimson)', 'var(--navy)', 'var(--emerald)', 'var(--amber)'];

export interface PanelQuantConfig {
  risk?: Record<string, unknown>;
  universeId: string;
  factorWeights: Record<string, number>;
  filters: HardFilterRule[];
  neutralizeIndustry: boolean;
  neutralizeSize: boolean;
  minFactorCoverage: number;
  rebalanceSchedule: 'interval' | 'weekly' | 'monthly' | 'daily';
  rebalanceDays: number;
  buyTopN: number;
  holdTopM: number;
  shortTopN: number;
  shortHoldTopM: number;
  driftBandPct: number;
  allocator: 'equal_weight' | 'score_weighted' | 'inverse_volatility' | 'vol_target' | 'risk_parity' | 'fractional_kelly';
  volLookback: number;
  targetAnnualVolPct: number;
  kellyFraction: number;
  maxPositionPct: number;
  maxSectorPct: number;
  maxGrossExposurePct: number;
  portfolioMode: 'long_only' | 'long_short';
  longGross: number;
  shortGross: number;
  shortBorrowAnnualRatePct: number;
  regimeMaWindow: number;
  regimeVolCapPct: number;
  defensiveExposurePct: number;
  defensiveSymbol: string;
  ddReduceTriggerPct: number;
  ddReduceFactor: number;
  ddRecoverPct: number | '';
  maxAdvParticipationPct: number;
  impactCoeffBps: number;
  retryTtlDays: number;
  excludeSt: boolean;
  minListDays: number;
  minPrice: number;
  maxPrice: number;
  minAmountWan: number;
  includeWalkForward: boolean;
}

export const WF_ARCHIVE_KEY = 'srw_quant_wf_archive_v1';
export type WalkForwardTarget = { wfId: string; jobId?: string };

export function readWalkForwardTarget(): WalkForwardTarget | null {
  try {
    const urlId = new URLSearchParams(window.location.search).get('wfId');
    if (urlId) return { wfId: urlId };
    const cached: WalkForwardTarget | null = JSON.parse(localStorage.getItem(WF_ARCHIVE_KEY) || 'null');
    return typeof cached?.wfId === 'string' ? cached : null;
  } catch {
    return null;
  }
}

export function saveWalkForwardTarget(target: WalkForwardTarget | null) {
  try {
    if (target) localStorage.setItem(WF_ARCHIVE_KEY, JSON.stringify(target));
    else localStorage.removeItem(WF_ARCHIVE_KEY);
  } catch {
    // The result stays accessible by its archive ID.
  }
}

const universeScopeAliases = new Map(Object.entries(scopeAliases));
export function canonicalUniverseScopeId(id: string) {
  const key = id.trim().toLowerCase();
  return universeScopeAliases.get(key) ?? key;
}

export const FACTOR_CATEGORY_LABELS: Record<string, { zh: string; en: string }> = {
  momentum: { zh: '动量与趋势', en: 'Momentum & Trend' },
  reversal: { zh: '反转与超跌', en: 'Reversal & Mean Reversion' },
  risk_liquidity: { zh: '波动与流动性', en: 'Risk & Liquidity' },
  valuation: { zh: '估值', en: 'Valuation' },
  fundamentals: { zh: 'PIT 财报基本面', en: 'PIT Fundamentals' },
};

export function getFactorCategoryLabel(cat: string, lang: AppLang): string {
  const entry = FACTOR_CATEGORY_LABELS[cat];
  if (!entry) return cat;
  return lang === 'en' ? entry.en : entry.zh;
}

export const HARD_FILTER_FIELDS: { value: string; label: string; labelEn: string }[] = [
  { value: 'pe_ttm', label: 'PE (TTM)', labelEn: 'PE (TTM)' },
  { value: 'pb_mrq', label: 'PB (MRQ)', labelEn: 'PB (MRQ)' },
  { value: 'ps_ttm', label: 'PS (TTM)', labelEn: 'PS (TTM)' },
  { value: 'roe_pit', label: 'PIT ROE (%)', labelEn: 'PIT ROE (%)' },
  { value: 'gross_margin_pit', label: 'PIT 毛利率 (%)', labelEn: 'PIT Gross Margin (%)' },
  { value: 'rev_yoy_pit', label: 'PIT 营收增速 (%)', labelEn: 'PIT Rev YoY (%)' },
  { value: 'profit_yoy_pit', label: 'PIT 净利增速 (%)', labelEn: 'PIT Net Profit YoY (%)' },
  { value: 'rd_intensity_pit', label: 'PIT 研发强度 (%)', labelEn: 'PIT R&D Intensity (%)' },
  { value: 'mom_60d', label: '60日动量 (%)', labelEn: '60D Momentum (%)' },
  { value: 'mom_20d', label: '20日动量 (%)', labelEn: '20D Momentum (%)' },
  { value: 'ma_bull_score', label: '均线多头得分 (0-1)', labelEn: 'MA Bull Score (0-1)' },
  { value: 'turnover_20d', label: '20日换手率 (%)', labelEn: '20D Turnover (%)' },
  { value: 'rsi_14', label: '14日 RSI', labelEn: '14D RSI' },
  { value: 'vol_20d', label: '20日年化波动 (%)', labelEn: '20D Ann. Volatility (%)' },
];

export const UNIVERSE_OPTIONS_BY_MARKET: Record<string, { id: string; label: string; labelEn: string }[]> = {
  CN: [
    { id: 'cn_hs300', label: '沪深300 (cn_hs300)', labelEn: 'CSI 300 (cn_hs300)' },
    { id: 'cn_zz500', label: '中证500 (cn_zz500)', labelEn: 'CSI 500 (cn_zz500)' },
    { id: 'cn_zz1000', label: '中证1000 (cn_zz1000)', labelEn: 'CSI 1000 (cn_zz1000)' },
    { id: 'cn_sh', label: '上证指数 (cn_sh)', labelEn: 'SSE Composite (cn_sh)' },
    { id: 'cn_cyb', label: '创业板指 (cn_cyb)', labelEn: 'ChiNext Index (cn_cyb)' },
    { id: 'cn_kc50', label: '科创50 (cn_kc50)', labelEn: 'STAR 50 (cn_kc50)' },
    { id: 'cn_tech', label: '双创科技 (cn_tech)', labelEn: 'ChiNext & STAR Tech (cn_tech)' },
    { id: 'cn_etf', label: 'A股核心ETF (cn_etf)', labelEn: 'CN Core ETFs (cn_etf)' },
    { id: 'cn_all', label: '沪深全 A 股 (cn_all)', labelEn: 'All China A-Shares (cn_all)' },
    { id: 'duckdb_all', label: '本地行情仓全库', labelEn: 'All Local Market Store' },
  ],
  US: [
    { id: 'us_sp500', label: '标普500 (us_sp500)', labelEn: 'S&P 500 (us_sp500)' },
    { id: 'us_ndx100', label: '纳指100 (us_ndx100)', labelEn: 'Nasdaq 100 (us_ndx100)' },
    { id: 'us_dji', label: '道琼斯 (us_dji)', labelEn: 'Dow Jones (us_dji)' },
    { id: 'us_sox', label: '费城半导体 (us_sox)', labelEn: 'PHLX Semiconductor (us_sox)' },
    { id: 'us_iwm', label: '罗素2000 (us_iwm)', labelEn: 'Russell 2000 (us_iwm)' },
    { id: 'us_etf', label: '美股行业/防御ETF (us_etf)', labelEn: 'US Sector/Defensive ETFs (us_etf)' },
    { id: 'us_core', label: '美股核心池 (us_core)', labelEn: 'US Core Pool (us_core)' },
    { id: 'duckdb_all', label: '本地行情仓全库', labelEn: 'All Local Market Store' },
  ],
  HK: [
    { id: 'hk_hsi', label: '恒生指数 (hk_hsi)', labelEn: 'Hang Seng Index (hk_hsi)' },
    { id: 'hk_hstech', label: '恒生科技 (hk_hstech)', labelEn: 'Hang Seng Tech (hk_hstech)' },
    { id: 'hk_hscei', label: '国企指数 (hk_hscei)', labelEn: 'HSCEI (hk_hscei)' },
    { id: 'hk_core', label: '港股核心池 (hk_core)', labelEn: 'HK Core Pool (hk_core)' },
    { id: 'duckdb_all', label: '本地行情仓全库', labelEn: 'All Local Market Store' },
  ],
};

const FACTOR_EN_MAP: Record<string, { name: string; description: string }> = {
  mom_5d: { name: '5D Momentum', description: '5-day cumulative return (%)' },
  mom_20d: { name: '20D Momentum', description: '20-day cumulative return (%)' },
  mom_60d: { name: '60D Momentum', description: '60-day cumulative return (%)' },
  mom_120d: { name: '120D Momentum', description: '120-day cumulative return (%)' },
  mom_12_1: { name: '12-1M Momentum', description: 'Return from t-252 to t-21 (%)' },
  ma_bull_score: { name: 'MA Bullish Score', description: '5/20/60 MA bullish alignment ratio' },
  breakout_20d: { name: '20D Breakout', description: 'Deviation from 20-day high (%)' },
  breakout_60d: { name: '60D Breakout', description: 'Deviation from 60-day high (%)' },
  bias_5d: { name: '5D MA Bias', description: 'Close vs 5-day MA deviation (%)' },
  bias_20d: { name: '20D MA Bias', description: 'Close vs 20-day MA deviation (%)' },
  rev_5d: { name: '5D Reversal', description: 'Negated 5-day return (%)' },
  rsi_14: { name: '14D RSI', description: 'Wilder 14-day RSI' },
  bollinger_z_20d: { name: 'Bollinger Z-Score', description: '20-day Bollinger Z-score' },
  vol_20d: { name: '20D Volatility', description: '20-day annualized volatility (%)' },
  vol_60d: { name: '60D Volatility', description: '60-day annualized volatility (%)' },
  atr_pct_14: { name: '14D ATR%', description: '14-day ATR as % of price' },
  turnover_20d: { name: '20D Turnover', description: '20-day average turnover rate (%)' },
  log_amount_20d: { name: '20D Log Amount', description: 'Log of 20-day avg dollar volume' },
  volume_ratio_20d: { name: '20D Vol Ratio', description: 'Current volume / 20-day avg volume' },
  amihud_illiq_20d: { name: 'Amihud Illiquidity', description: '20-day Amihud illiquidity ratio' },
  ep_ttm: { name: 'Earnings Yield', description: '1 / PE_TTM' },
  bp_mrq: { name: 'Book-to-Price', description: '1 / PB_MRQ' },
  sp_ttm: { name: 'Sales-to-Price', description: '1 / PS_TTM' },
  cfp_ttm: { name: 'Cashflow-to-Price', description: '1 / PCF_TTM' },
  log_mktcap: { name: 'Log Market Cap', description: 'Log of total market cap' },
  roe_pit: { name: 'PIT ROE', description: 'Point-in-time disclosed ROE (%)' },
  gross_margin_pit: { name: 'PIT Gross Margin', description: 'Point-in-time gross margin (%)' },
  rev_yoy_pit: { name: 'PIT Rev YoY', description: 'Point-in-time revenue YoY (%)' },
  profit_yoy_pit: { name: 'PIT Profit YoY', description: 'Point-in-time net profit YoY (%)' },
  ocf_to_profit_pit: { name: 'OCF / Profit', description: 'Operating cash flow / net profit' },
  rd_intensity_pit: { name: 'PIT R&D Intensity', description: 'R&D expense / revenue (%)' },
  kronos_pred_5d: { name: 'Kronos 5D Pred', description: 'Kronos 5-day return forecast' },
};

const TEMPLATE_EN_MAP: Record<string, { name: string; description: string }> = {
  pf_multifactor_index_enh: {
    name: 'Multi-Factor Index Enhancement',
    description: 'Composite momentum, value, PIT quality & low-vol ranking with industry/size neutralization and 15/25 buffer.',
  },
  pf_momentum_regime: {
    name: 'Trend Momentum + Regime Timing',
    description: '60D/20D momentum & breakout with benchmark trend/vol de-risking and inverse-volatility weighting.',
  },
  pf_garp_quality: {
    name: 'GARP Quality Growth Rotation',
    description: 'PIT ROE, growth, R&D intensity & earnings yield, rebalanced monthly by composite score.',
  },
  pf_short_reversal: {
    name: 'Short-Term Reversal / Stat Arb',
    description: '5D reversal & low RSI, rebalanced every 3 trading days; supports US dollar-neutral long/short.',
  },
  pf_etf_risk_parity: {
    name: 'Sector / Asset ETF Risk Parity',
    description: 'Positive-trend sector/macro ETFs weighted by ERC risk parity with a 10% annualized vol target.',
  },
  main_wave_trailing_hold: {
    name: 'Main-Wave Trailing Hold',
    description: 'Momentum breakout leader rotation with trailing trend hold and drawdown protection.',
  },
};

export function getFactorName(meta: QuantFactorDef | undefined, fid: string, lang: AppLang): string {
  if (lang === 'en') return FACTOR_EN_MAP[fid]?.name || meta?.name || fid;
  return meta?.name || fid;
}

export function getFactorDesc(meta: QuantFactorDef | undefined, fid: string, lang: AppLang): string {
  if (lang === 'en') return FACTOR_EN_MAP[fid]?.description || meta?.description || '';
  return meta?.description || '';
}

export function getTemplateName(tpl: PrivateFundTemplateDef, lang: AppLang): string {
  if (lang === 'en') return TEMPLATE_EN_MAP[tpl.id]?.name || tpl.name;
  return tpl.name;
}

export function getTemplateDesc(tpl: PrivateFundTemplateDef, lang: AppLang): string {
  if (lang === 'en') return TEMPLATE_EN_MAP[tpl.id]?.description || tpl.description;
  return tpl.description;
}

export const LOCAL_FALLBACK_FACTORS: QuantFactorDef[] = [
  { id: 'mom_5d', name: '5日动量', category: 'momentum', direction: 1, description: '5日累计收益率(%)' },
  { id: 'mom_20d', name: '20日动量', category: 'momentum', direction: 1, description: '20日累计收益率(%)' },
  { id: 'mom_60d', name: '60日动量', category: 'momentum', direction: 1, description: '60日累计收益率(%)' },
  { id: 'mom_120d', name: '120日动量', category: 'momentum', direction: 1, description: '120日累计收益率(%)' },
  { id: 'mom_12_1', name: '12减1月动量', category: 'momentum', direction: 1, description: '252日至21日前动量(%)' },
  { id: 'ma_bull_score', name: '均线多头', category: 'momentum', direction: 1, description: '5/20/60均线逐级多头比例' },
  { id: 'breakout_20d', name: '20日突破', category: 'momentum', direction: 1, description: '相对20日高点偏离(%)' },
  { id: 'breakout_60d', name: '60日突破', category: 'momentum', direction: 1, description: '相对60日高点偏离(%)' },
  { id: 'bias_5d', name: '5日乖离', category: 'momentum', direction: 1, description: '收盘价相对5日均线偏离(%)' },
  { id: 'bias_20d', name: '20日乖离', category: 'momentum', direction: 1, description: '收盘价相对20日均线偏离(%)' },
  { id: 'rev_5d', name: '5日反转', category: 'reversal', direction: 1, description: '5日收益取负(%)' },
  { id: 'rsi_14', name: '14日RSI', category: 'reversal', direction: -1, description: 'Wilder 14日RSI' },
  { id: 'bollinger_z_20d', name: '布林标准分', category: 'reversal', direction: -1, description: '20日布林Z分' },
  { id: 'vol_20d', name: '20日波动率', category: 'risk_liquidity', direction: -1, description: '20日年化波动率(%)' },
  { id: 'vol_60d', name: '60日波动率', category: 'risk_liquidity', direction: -1, description: '60日年化波动率(%)' },
  { id: 'atr_pct_14', name: '14日ATR', category: 'risk_liquidity', direction: -1, description: '14日ATR占比(%)' },
  { id: 'turnover_20d', name: '20日换手率', category: 'risk_liquidity', direction: 1, description: '20日均换手率(%)' },
  { id: 'log_amount_20d', name: '20日成交额', category: 'risk_liquidity', direction: 1, description: '20日均成交额对数' },
  { id: 'volume_ratio_20d', name: '20日量比', category: 'risk_liquidity', direction: 1, description: '当日量/20日均量' },
  { id: 'amihud_illiq_20d', name: 'Amihud非流动性', category: 'risk_liquidity', direction: -1, description: 'Amihud非流动性' },
  { id: 'ep_ttm', name: '盈利收益率', category: 'valuation', direction: 1, description: '1/PE_TTM' },
  { id: 'bp_mrq', name: '账面市值比', category: 'valuation', direction: 1, description: '1/PB_MRQ' },
  { id: 'sp_ttm', name: '销售市值比', category: 'valuation', direction: 1, description: '1/PS_TTM' },
  { id: 'cfp_ttm', name: '现金流市值比', category: 'valuation', direction: 1, description: '1/PCF_TTM' },
  { id: 'log_mktcap', name: '对数总市值', category: 'valuation', direction: 1, description: '总市值对数' },
  { id: 'roe_pit', name: '披露ROE', category: 'fundamentals', direction: 1, description: 'PIT已披露ROE(%)' },
  { id: 'gross_margin_pit', name: '披露毛利率', category: 'fundamentals', direction: 1, description: 'PIT已披露毛利率(%)' },
  { id: 'rev_yoy_pit', name: '披露营收增速', category: 'fundamentals', direction: 1, description: 'PIT营收同比(%)' },
  { id: 'profit_yoy_pit', name: '披露净利增速', category: 'fundamentals', direction: 1, description: 'PIT归母净利同比(%)' },
  { id: 'ocf_to_profit_pit', name: '经营现金流/净利', category: 'fundamentals', direction: 1, description: 'OCF/归母净利' },
  { id: 'rd_intensity_pit', name: '披露研发强度', category: 'fundamentals', direction: 1, description: '研发费用/营收(%)' },
];

export const LOCAL_FALLBACK_TEMPLATES: PrivateFundTemplateDef[] = [
  {
    id: 'pf_multifactor_index_enh',
    name: '多因子指数增强轮动',
    description: '动量、估值、已披露质量和低波动综合排序，行业与规模中性化，15/25 名排位缓冲。',
    defaults: {
      CN: {
        universeId: 'cn_hs300',
        factorWeights: { mom_60d: 0.25, mom_20d: 0.15, ep_ttm: 0.15, bp_mrq: 0.1, roe_pit: 0.15, gross_margin_pit: 0.1, vol_20d: 0.1 },
        neutralizeIndustry: true,
        neutralizeSize: true,
        rebalanceDays: 10,
        buyTopN: 15,
        holdTopM: 25,
        maxSectorPct: 0.25,
        allocator: 'equal_weight',
        minAmountWan: 1000,
      },
      US: {
        universeId: 'us_sp500',
        factorWeights: { mom_60d: 0.25, mom_20d: 0.15, ep_ttm: 0.15, bp_mrq: 0.1, roe_pit: 0.15, gross_margin_pit: 0.1, vol_20d: 0.1 },
        neutralizeIndustry: true,
        neutralizeSize: true,
        rebalanceDays: 10,
        buyTopN: 15,
        holdTopM: 25,
        maxSectorPct: 0.25,
        allocator: 'equal_weight',
        minAmountWan: 250,
      },
    },
  },
  {
    id: 'pf_momentum_regime',
    name: '趋势动量 + 大盘择时轮动',
    description: '60/20日动量与突破，基准趋势或波动恶化时降仓，采用反波动率加权。',
    defaults: {
      CN: {
        universeId: 'cn_hs300',
        factorWeights: { mom_60d: 0.45, mom_20d: 0.3, breakout_20d: 0.25 },
        allocator: 'inverse_volatility',
        volLookback: 20,
        regimeMaWindow: 120,
        regimeVolCap: 0.35,
        defensiveExposure: 0.3,
        ddReduceTriggerPct: 0.15,
        ddReduceFactor: 0.5,
        ddRecoverPct: 0.08,
        rebalanceSchedule: 'weekly',
        buyTopN: 12,
        holdTopM: 20,
        minAmountWan: 1000,
      },
      US: {
        universeId: 'us_sp500',
        factorWeights: { mom_60d: 0.45, mom_20d: 0.3, breakout_20d: 0.25 },
        allocator: 'inverse_volatility',
        volLookback: 20,
        regimeMaWindow: 120,
        regimeVolCap: 0.35,
        defensiveExposure: 0.3,
        defensiveSymbol: 'SHY.US',
        ddReduceTriggerPct: 0.15,
        ddReduceFactor: 0.5,
        ddRecoverPct: 0.08,
        rebalanceSchedule: 'weekly',
        buyTopN: 12,
        holdTopM: 20,
        minAmountWan: 250,
      },
    },
  },
  {
    id: 'pf_garp_quality',
    name: 'GARP 基本面质量成长轮动',
    description: '按披露时点纳入 ROE、增速、研发强度与盈利收益率，月度按分数调仓。',
    defaults: {
      CN: {
        universeId: 'cn_hs300',
        factorWeights: { roe_pit: 0.25, rev_yoy_pit: 0.2, profit_yoy_pit: 0.2, ep_ttm: 0.25, rd_intensity_pit: 0.1 },
        filters: [{ field: 'roe_pit', op: '>=', value: 8 }],
        allocator: 'score_weighted',
        rebalanceSchedule: 'monthly',
        buyTopN: 15,
        holdTopM: 25,
        maxSectorPct: 0.3,
        minAmountWan: 1000,
      },
      US: {
        universeId: 'us_sp500',
        factorWeights: { roe_pit: 0.25, rev_yoy_pit: 0.2, profit_yoy_pit: 0.2, ep_ttm: 0.25, rd_intensity_pit: 0.1 },
        filters: [{ field: 'roe_pit', op: '>=', value: 8 }],
        allocator: 'score_weighted',
        rebalanceSchedule: 'monthly',
        buyTopN: 15,
        holdTopM: 25,
        maxSectorPct: 0.3,
        minAmountWan: 250,
      },
    },
  },
  {
    id: 'pf_short_reversal',
    name: '短期反转 / 统计套利',
    description: '5日反转与低 RSI，每 3 个交易日调仓，美股支持等量多空。',
    defaults: {
      CN: {
        universeId: 'cn_hs300',
        factorWeights: { rev_5d: 0.65, rsi_14: 0.35 },
        filters: [{ field: 'turnover_20d', op: '>=', value: 0.5 }],
        allocator: 'equal_weight',
        rebalanceDays: 3,
        buyTopN: 12,
        holdTopM: 18,
        minPrice: 3,
        minAmountWan: 3000,
      },
      US: {
        universeId: 'us_sp500',
        factorWeights: { rev_5d: 0.65, rsi_14: 0.35 },
        allocator: 'equal_weight',
        rebalanceDays: 3,
        buyTopN: 12,
        holdTopM: 18,
        minPrice: 3,
        minAmountWan: 500,
      },
    },
    variants: {
      usLongShort: {
        market: 'US',
        portfolioMode: 'long_short',
        longGross: 1,
        shortGross: 1,
        maxGrossExposure: 2,
        shortTopN: 12,
        shortHoldTopM: 18,
      },
    },
  },
  {
    id: 'pf_etf_risk_parity',
    name: '行业 / 大类 ETF 风险平价轮动',
    description: '筛选趋势向上的行业或大类 ETF，以 ERC 配置并设 10% 年化波动率目标。',
    defaults: {
      CN: {
        universeId: 'cn_etf',
        factorWeights: { mom_60d: 0.7, mom_20d: 0.3 },
        filters: [{ field: 'mom_60d', op: '>', value: 0 }],
        allocator: 'risk_parity',
        targetAnnualVol: 0.1,
        volLookback: 60,
        rebalanceSchedule: 'monthly',
        buyTopN: 8,
        holdTopM: 12,
        maxPositionPct: 0.3,
        maxSectorPct: 0.45,
        minAmountWan: 100,
      },
      US: {
        universeId: 'us_etf',
        factorWeights: { mom_60d: 0.7, mom_20d: 0.3 },
        filters: [{ field: 'mom_60d', op: '>', value: 0 }],
        allocator: 'risk_parity',
        targetAnnualVol: 0.1,
        volLookback: 60,
        rebalanceSchedule: 'monthly',
        buyTopN: 8,
        holdTopM: 12,
        maxPositionPct: 0.3,
        maxSectorPct: 0.45,
        minAmountWan: 100,
      },
    },
  },
];

export const DEFAULT_PANEL_QUANT: PanelQuantConfig = {
  universeId: 'cn_hs300',
  factorWeights: { mom_60d: 0.25, mom_20d: 0.15, ep_ttm: 0.15, bp_mrq: 0.1, roe_pit: 0.15, gross_margin_pit: 0.1, vol_20d: 0.1 },
  filters: [],
  neutralizeIndustry: true,
  neutralizeSize: true,
  minFactorCoverage: 0.5,
  rebalanceSchedule: 'interval',
  rebalanceDays: 10,
  buyTopN: 15,
  holdTopM: 25,
  shortTopN: 12,
  shortHoldTopM: 18,
  driftBandPct: 2,
  allocator: 'equal_weight',
  volLookback: 20,
  targetAnnualVolPct: 12,
  kellyFraction: 0.25,
  maxPositionPct: 15,
  maxSectorPct: 25,
  maxGrossExposurePct: 95,
  portfolioMode: 'long_only',
  longGross: 1.0,
  shortGross: 1.0,
  shortBorrowAnnualRatePct: 3,
  regimeMaWindow: 0,
  regimeVolCapPct: 35,
  defensiveExposurePct: 30,
  defensiveSymbol: '',
  ddReduceTriggerPct: 0,
  ddReduceFactor: 0.5,
  ddRecoverPct: '',
  maxAdvParticipationPct: 10,
  impactCoeffBps: 12,
  retryTtlDays: 3,
  excludeSt: true,
  minListDays: 60,
  minPrice: 0,
  maxPrice: 0,
  minAmountWan: 1000,
  includeWalkForward: false,
};

export function panelConfigFromPresetDefaults(d: Record<string, any>, fallbackMkt: string): PanelQuantConfig {
  const isUs = String(d.market || fallbackMkt).toUpperCase() === 'US';
  return {
    ...(d.risk && typeof d.risk === 'object' ? { risk: { ...d.risk } } : {}),
    universeId: String(d.universeId || (isUs ? 'us_sp500' : 'cn_hs300')),
    factorWeights: d.factorWeights && Object.keys(d.factorWeights).length ? { ...d.factorWeights } : { mom_20d: 1 },
    filters: Array.isArray(d.filters)
      ? d.filters.map((f: any) => ({ field: String(f.field || 'roe_pit'), op: (f.op || '>=') as any, value: Number(f.value ?? 0) }))
      : [],
    neutralizeIndustry: Boolean(d.neutralizeIndustry),
    neutralizeSize: Boolean(d.neutralizeSize),
    minFactorCoverage: d.minFactorCoverage != null ? Number(d.minFactorCoverage) : 0.5,
    rebalanceSchedule: (d.rebalanceSchedule || 'interval') as any,
    rebalanceDays: Number(d.rebalanceDays || 10),
    buyTopN: Number(d.buyTopN || 15),
    holdTopM: Number(d.holdTopM || 25),
    shortTopN: Number(d.shortTopN || 12),
    shortHoldTopM: Number(d.shortHoldTopM || 18),
    driftBandPct: Number(((d.driftBandPct ?? 0.02) * 100).toFixed(1)),
    allocator: (d.allocator || 'equal_weight') as any,
    volLookback: Number(d.volLookback || 20),
    targetAnnualVolPct: Number(((d.targetAnnualVol ?? 0.12) * 100).toFixed(1)),
    kellyFraction: Number(d.kellyFraction ?? 0.25),
    maxPositionPct: Number(((d.maxPositionPct ?? 0.15) * 100).toFixed(1)),
    maxSectorPct: Number(((d.maxSectorPct ?? 0.3) * 100).toFixed(1)),
    maxGrossExposurePct: Number(((d.maxGrossExposure ?? 0.95) * 100).toFixed(1)),
    portfolioMode: d.portfolioMode === 'long_short' && isUs ? 'long_short' : 'long_only',
    longGross: Number(d.longGross ?? 1.0),
    shortGross: Number(d.shortGross ?? 1.0),
    shortBorrowAnnualRatePct: Number(((d.shortBorrowAnnualRate ?? 0.03) * 100).toFixed(2)),
    regimeMaWindow: Number(d.regimeMaWindow || 0),
    regimeVolCapPct: Number(((d.regimeVolCap ?? 0.35) * 100).toFixed(1)),
    defensiveExposurePct: Number(((d.defensiveExposure ?? 0.3) * 100).toFixed(1)),
    defensiveSymbol: String(d.defensiveSymbol || ''),
    ddReduceTriggerPct: Number(((d.ddReduceTriggerPct ?? 0) * 100).toFixed(1)),
    ddReduceFactor: Number(d.ddReduceFactor ?? 0.5),
    ddRecoverPct: d.ddRecoverPct == null ? '' : Number((Number(d.ddRecoverPct) * 100).toFixed(1)),
    maxAdvParticipationPct: Number(((d.maxAdvParticipation ?? 0.1) * 100).toFixed(1)),
    impactCoeffBps: Number(d.impactCoeffBps ?? 12),
    retryTtlDays: Number(d.retryTtlDays ?? 3),
    excludeSt: d.excludeSt !== false,
    minListDays: Number(d.minListDays ?? 60),
    minPrice: Number(d.minPrice ?? 0),
    maxPrice: Number(d.maxPrice ?? 0),
    minAmountWan: Number(d.minAmountWan ?? (isUs ? 250 : 1000)),
    includeWalkForward: false,
  };
}

export function isScreenerResponseStale(params: {
  reqId: number;
  currentReqId: number;
  startedReplaying: boolean;
  currentReplaying: boolean;
  startedAsOfDate: string | null | undefined;
  currentAsOfDate: string | null | undefined;
}): boolean {
  if (params.reqId !== params.currentReqId) return true;
  if (params.currentReplaying !== params.startedReplaying) return true;
  if (params.startedReplaying && (params.startedAsOfDate || null) !== (params.currentAsOfDate || null)) {
    return true;
  }
  return false;
}

const BACKTEST_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BACKTEST_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

export function normalizeBacktestPitDate(val: unknown): string {
  const raw = String(val ?? '').trim().replace(/\//g, '-');
  if (!raw) return '';
  const m = BACKTEST_ISO_DATETIME_RE.exec(raw);
  if (!m) return '';
  const [, datePart, hhStr, mmStr, ssStr, tzSign, tzHStr, tzMStr] = m;
  if (!BACKTEST_ISO_DATE_RE.test(datePart)) return '';
  const [yStr, mStr, dStr] = datePart.split('-');
  const y = Number(yStr);
  const mon = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(mon) || !Number.isInteger(d)) return '';
  if (mon < 1 || mon > 12 || d < 1 || d > 31) return '';
  const dt = new Date(Date.UTC(y, mon - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mon - 1 || dt.getUTCDate() !== d) return '';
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

export function isIcResultAtOrBeforeCutoff(
  res: QuantFactorIcResponse | null | undefined,
  cutoff: string
): boolean {
  if (!res || !cutoff) return false;
  const resAny = res as any;
  const actualAsOf = normalizeBacktestPitDate(resAny.asOfDate);
  if (!actualAsOf || actualAsOf > cutoff) return false;
  if (resAny._pitCutoff != null && String(resAny._pitCutoff).trim() !== '') {
    const taggedCutoff = normalizeBacktestPitDate(resAny._pitCutoff);
    if (!taggedCutoff || taggedCutoff > cutoff) return false;
  }
  if (Array.isArray(res.icSeries)) {
    for (const pt of res.icSeries) {
      const d = normalizeBacktestPitDate(pt?.date);
      if (!d || d > cutoff) return false;
      if (pt?.forwardDate != null && String(pt.forwardDate).trim() !== '') {
        const fd = normalizeBacktestPitDate(pt.forwardDate);
        if (!fd || fd > cutoff) return false;
      }
    }
  }
  if (Array.isArray(res.quantileNav)) {
    for (const pt of res.quantileNav) {
      const d = normalizeBacktestPitDate(pt?.date);
      if (!d || d > cutoff) return false;
    }
  }
  if (res.byFactor && typeof res.byFactor === 'object') {
    for (const sub of Object.values(res.byFactor)) {
      if (Array.isArray(sub?.icSeries)) {
        for (const pt of sub.icSeries) {
          const d = normalizeBacktestPitDate(pt?.date);
          if (!d || d > cutoff) return false;
          if (pt?.forwardDate != null && String(pt.forwardDate).trim() !== '') {
            const fd = normalizeBacktestPitDate(pt.forwardDate);
            if (!fd || fd > cutoff) return false;
          }
        }
      }
      if (Array.isArray(sub?.quantileNav)) {
        for (const pt of sub.quantileNav) {
          const d = normalizeBacktestPitDate(pt?.date);
          if (!d || d > cutoff) return false;
        }
      }
    }
  }
  return true;
}

export function isWfResultAtOrBeforeCutoff(
  res: QuantWalkForwardResult | null | undefined,
  cutoff: string
): boolean {
  if (!res || !cutoff) return false;
  const taggedCutoff = normalizeBacktestPitDate((res as any)._pitCutoff ?? (res as any).asOfDate);
  if (!taggedCutoff || taggedCutoff > cutoff) return false;
  if (Array.isArray(res.folds)) {
    for (const f of res.folds) {
      const trEnd = normalizeBacktestPitDate(f?.trainEnd);
      const teEnd = normalizeBacktestPitDate(f?.testEnd);
      if (!trEnd || trEnd > cutoff || !teEnd || teEnd > cutoff) return false;
    }
  }
  return true;
}

export interface BacktestRunCutoffCandidate {
  asOfDate?: unknown;
  createdAt?: unknown;
  meta?: { endDate?: unknown } | null;
  equityCurve?: Array<{ date?: unknown; tradeDate?: unknown }> | null;
  trades?: Array<{
    date?: unknown;
    entryDate?: unknown;
    exitDate?: unknown;
    tradeDate?: unknown;
  }> | null;
}

export function isBacktestRunAtOrBeforeCutoff(
  runLike: BacktestRunCutoffCandidate | null | undefined,
  effectiveCutoff: string
): boolean {
  if (!effectiveCutoff) return false;
  if (!runLike || typeof runLike !== 'object') return false;
  const candidate = (runLike as any)?.asOfDate || runLike?.createdAt;
  const d = normalizeBacktestPitDate(candidate);
  if (!d || d > effectiveCutoff) return false;
  const rawEndDate = runLike?.meta?.endDate;
  if (rawEndDate != null && String(rawEndDate).trim() !== '') {
    const endDateVal = normalizeBacktestPitDate(rawEndDate);
    if (!endDateVal || endDateVal > effectiveCutoff) return false;
  }
  const verifiedAsOf = normalizeBacktestPitDate((runLike as any)?._pitVerifiedAsOfDate);
  const isV4PitVerified =
    (runLike as any)?._pitVerifiedByV4 === true && Boolean(verifiedAsOf && verifiedAsOf === effectiveCutoff);
  const hasFullSeries =
    Array.isArray(runLike?.equityCurve) &&
    (Array.isArray(runLike?.trades) || Number((runLike as any)?.tradeCount || 0) === 0);
  if (!isV4PitVerified && !hasFullSeries) {
    return false;
  }
  if (Array.isArray(runLike?.equityCurve)) {
    for (const pt of runLike.equityCurve) {
      if (!pt || typeof pt !== 'object') continue;
      for (const field of ['date', 'tradeDate'] as const) {
        const raw = pt[field];
        if (raw != null && String(raw).trim() !== '') {
          const ptDate = normalizeBacktestPitDate(raw);
          if (!ptDate || ptDate > effectiveCutoff) return false;
        }
      }
    }
  }
  if (Array.isArray(runLike?.trades)) {
    for (const tr of runLike.trades) {
      if (!tr || typeof tr !== 'object') continue;
      for (const field of ['date', 'entryDate', 'exitDate', 'tradeDate'] as const) {
        const raw = tr[field];
        if (raw != null && String(raw).trim() !== '') {
          const trDate = normalizeBacktestPitDate(raw);
          if (!trDate || trDate > effectiveCutoff) return false;
        }
      }
    }
  }
  return true;
}

export function extractWatchlistSymbolsByMarket(
  items: Array<{ marketKind?: unknown; code?: unknown; secid?: unknown }> | undefined
): { cn: string[]; us: string[]; hk: string[]; crypto: string[] } {
  const cn: string[] = [];
  const us: string[] = [];
  const hk: string[] = [];
  const crypto: string[] = [];
  for (const it of items || []) {
    const m = String(it.marketKind || 'CN').toUpperCase();
    const code = String(it.code || '').trim();
    const secid = String(it.secid || '').trim();
    if (!code) continue;
    if (m === 'CN') {
      if (secid.startsWith('1.') || code.startsWith('6')) cn.push(`${code}.SH`);
      else if (code.startsWith('8') || code.startsWith('4')) cn.push(`${code}.BJ`);
      else cn.push(`${code}.SZ`);
    } else if (m === 'US') {
      us.push(`${code.toUpperCase()}.US`);
    } else if (m === 'HK') {
      hk.push(`${code.padStart(5, '0')}.HK`);
    } else if (CRYPTO_ENABLED && m === 'CRYPTO') {
      crypto.push(code.includes('_') ? `${code.toUpperCase()}.CRYPTO` : `${code.toUpperCase()}_USDT.CRYPTO`);
    }
  }
  return { cn, us, hk, crypto };
}

export function applySweepParamsToPanelQuant(prev: PanelQuantConfig, params: Record<string, any>): PanelQuantConfig {
  const next = { ...prev };
  if (params.buyTopN != null && Number.isFinite(Number(params.buyTopN))) {
    next.buyTopN = Math.max(1, Math.trunc(Number(params.buyTopN)));
    next.holdTopM = Math.max(next.buyTopN, next.holdTopM);
  }
  if (params.topN != null && Number.isFinite(Number(params.topN))) {
    next.buyTopN = Math.max(1, Math.trunc(Number(params.topN)));
    next.holdTopM = Math.max(next.buyTopN, next.holdTopM);
  }
  if (params.holdTopM != null && Number.isFinite(Number(params.holdTopM))) {
    next.holdTopM = Math.max(next.buyTopN, Math.trunc(Number(params.holdTopM)));
  }
  if (params.rebalanceDays != null && Number.isFinite(Number(params.rebalanceDays))) {
    next.rebalanceDays = Math.max(1, Math.trunc(Number(params.rebalanceDays)));
  }
  if (params.driftBandPct != null && Number.isFinite(Number(params.driftBandPct))) {
    const v = Number(params.driftBandPct);
    next.driftBandPct = v <= 1 ? Number((v * 100).toFixed(2)) : v;
  }
  if (params.maxPositionPct != null && Number.isFinite(Number(params.maxPositionPct))) {
    const v = Number(params.maxPositionPct);
    next.maxPositionPct = v <= 1 ? Number((v * 100).toFixed(2)) : v;
  }
  if (params.minAmountWan != null && Number.isFinite(Number(params.minAmountWan))) {
    next.minAmountWan = Math.max(0, Number(params.minAmountWan));
  }
  if (params.targetAnnualVol != null && Number.isFinite(Number(params.targetAnnualVol))) {
    const v = Number(params.targetAnnualVol);
    next.targetAnnualVolPct = v <= 1 ? Number((v * 100).toFixed(2)) : v;
  }
  if (params.ddReduceTriggerPct != null && Number.isFinite(Number(params.ddReduceTriggerPct))) {
    const v = Number(params.ddReduceTriggerPct);
    next.ddReduceTriggerPct = v <= 1 ? Number((v * 100).toFixed(2)) : v;
  }
  return next;
}
