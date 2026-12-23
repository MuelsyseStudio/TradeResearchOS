'use strict';

/**
 * 市场温度与大盘仓位中心 · 全栈计算与采集引擎（v2 正交温度 × 波动率预算 × 5% 缓冲带）
 *
 * 核心架构（严格对齐研究实证口径 00 & 05）：
 * 1. 双温度计彻底拆治（100% 纯因果，零未来函数）：
 *    - 整体市场温度 T ∈ [0, 100]：覆盖 CN(7) / US(5) / HK(3) 共 15 只宽基指数；
 *      * 正交三维公式：T = 0.45*P + 0.35*B + 0.20*F，并给出相对 50 分的可加贡献拆解；
 *      * 沪深 300 优先加载历史成分广度档案（historical_constituents），并对档案截止日后按现行成分名册续接（current_roster_breadth），绝不混接口径、绝不拿现行名册回填历史；
 *      * 其余缺 B/F 的宽基或覆盖率不足 85% 的日期诚实降级为价格代理（price_proxy：T = P, bScore = null, fScore = null）；
 *      * 纯因果 EMA5 确认（仅保留 warm_confirm / cool_confirm 与实时高温/低温区标签），彻底移除事后局部极值气泡，跨口径切换日重置单日温差与连续确认段。
 *    - A 股短线情绪温度 S ∈ [0, 100]（与接力硬开关解耦；港美股标不适用）：
 *      S = 0.35*Q(昨板溢价) + 0.25*Q(晋级反馈) + 0.20*Q(涨停占比) + 0.20*(100 - Q(跌停占比))；
 *      触发 M:294 亏钱拐点或无量阴跌时独立关闭接力开关（新增接力置 0），保留 S 原分且不清零趋势底仓。
 * 2. 全 A 涨跌分布直方图（11 档）+ 精确中位数涨幅、行业板块热度榜、30 日两市量能趋势、大小盘风格剪刀差。
 * 3. 大盘仓位模型 v2（computePositionV2）+ 旧模型 v1 / 固定 50% 同屏对比：
 *    - 统一分母：u = A*a*(0.40 + 0.60*T/100)，s = A*b*(S/100)；
 *    - 风险硬上限：C = min(A*q, σ* / σ)，其中 σ = max(std20, std60)*√annualizeFactor，q ∈ {1.0, 0.5} 经 2 日因果确认/解除；
 *    - 个人回撤护栏（M:214/M:300）：0-5% ×1.0 / 5-10% ×0.75 / 10-15% ×0.5 / ≥15% 系数 0（新增归零、存量上限锁 ≤15%）；
 *    - 5 个百分点调仓缓冲带（Deadband）：偏离 <5% 且未突破硬上限时维持原仓位以降低换手损耗；
 *    - 5 档多色语义色阶 classifyPositionTier(posPct)。
 * 4. 本地每日自动蓄水存储：market-temperature-history.local.json（原子写盘）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const { APP_ROOT, getActiveProjectRootReadOnly, stateFile, stateSubDir } = require('./app-paths.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const { fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');
const { fetchCnBatchQuotes } = require('./market-fetcher.cjs');
const {
  fetchMarketSentimentSnapshot,
  loadSentimentChain,
  deriveMarketNodeState,
} = require('./technical-engine.cjs');
const { fetchBoardLadderAndCycle, readCycleHistorySnapshot } = require('./short-term-engine.cjs');
const { loadQuantConfig } = require('./quant-bridge.cjs');
const {
  isEmClistInCooldown,
  markEmClistFailed,
  fetchClistFallback,
  fetchAllABreadthRowsFallback,
} = require('./cn-clist-fallback.cjs');
const {
  classifyCnCode,
  getCnBoardPriceLimitPct,
  isCnNoPriceLimitNewStock,
} = require('./cn-board-rules.cjs');
const { evaluateMarketSession, getLocalClockParts, isMarketTradingDay, getPreviousTradingDay,
  getTradingPeriodEndDate } = require('./equity-session-calendar.cjs');
const { withDbHandoffLock } = require('./duckdb-lock-manager.cjs');

const IS_WIN = process.platform === 'win32';
const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');
const VENV_PYTHON = IS_WIN
  ? path.join(ENGINE_ROOT, '.venv', 'Scripts', 'python.exe')
  : path.join(ENGINE_ROOT, '.venv', 'bin', 'python');

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
  Accept: '*/*',
  Connection: 'close',
};

const { fetchEastmoneyJson, isEastmoneyUrl, isNoRetryEastmoneyError } = require('./eastmoney-rate-limiter.cjs');

// Canonical single host (no mirror-domain rotation on 403/rate-limit; transport layer handles transient non-403 retries)
const EM_CLIST_MIRRORS = [
  'https://push2.eastmoney.com',
];

const RESEARCH_DISCLAIMER =
  '本模块展示的市场温度、短线情绪、趋势通道与参考仓位均基于公开行情数据与既定量化模型自动测算，仅作客观研究与交易纪律辅助参考，不构成任何证券投资建议或买卖承诺。';

// ----------------------------------------------------------------------------
// 1. 跨市场宽基指数目录（字段 id / code / secid / name / market / syncPoolId 严格对齐前后端契约）
// ----------------------------------------------------------------------------

const INDEX_CATALOG = {
  CN: [
    {
      id: 'cn_all',
      code: '399317',
      secid: '0.399317',
      name: '全A(国证A指)',
      market: 'CN',
      syncPoolId: 'cn_all',
      emSecids: ['0.399317'],
      qqSymbols: ['sz399317'],
    },
    {
      id: 'sh',
      code: '000001',
      secid: '1.000001',
      name: '上证指数',
      market: 'CN',
      syncPoolId: 'sh',
      emSecids: ['1.000001'],
      qqSymbols: ['sh000001'],
    },
    {
      id: 'hs300',
      code: '000300',
      secid: '1.000300',
      name: '沪深300',
      market: 'CN',
      syncPoolId: 'hs300',
      emSecids: ['1.000300'],
      qqSymbols: ['sh000300'],
    },
    {
      id: 'cyb',
      code: '399006',
      secid: '0.399006',
      name: '创业板指',
      market: 'CN',
      syncPoolId: 'cyb',
      emSecids: ['0.399006'],
      qqSymbols: ['sz399006'],
    },
    {
      id: 'kc50',
      code: '000688',
      secid: '1.000688',
      name: '科创50',
      market: 'CN',
      syncPoolId: 'kc50',
      emSecids: ['1.000688'],
      qqSymbols: ['sh000688'],
    },
    {
      id: 'zz500',
      code: '000905',
      secid: '1.000905',
      name: '中证500',
      market: 'CN',
      syncPoolId: 'zz500',
      emSecids: ['1.000905'],
      qqSymbols: ['sh000905'],
    },
    {
      id: 'zz1000',
      code: '000852',
      secid: '1.000852',
      name: '中证1000',
      market: 'CN',
      syncPoolId: 'zz1000',
      emSecids: ['1.000852'],
      qqSymbols: ['sh000852'],
    },
  ],
  US: [
    {
      id: 'spx',
      code: 'SPX',
      secid: '100.SPX',
      name: '标普500',
      market: 'US',
      syncPoolId: 'sp500',
      emSecids: ['100.SPX'],
      qqSymbols: ['us.INX'],
    },
    {
      id: 'ndx',
      code: 'NDX',
      secid: '100.NDX',
      name: '纳指100',
      market: 'US',
      syncPoolId: 'ndx100',
      emSecids: ['100.NDX'],
      qqSymbols: ['us.NDX'],
    },
    {
      id: 'dji',
      code: 'DJIA',
      secid: '100.DJIA',
      name: '道琼斯',
      market: 'US',
      syncPoolId: 'dji',
      emSecids: ['100.DJIA'],
      qqSymbols: ['us.DJI'],
    },
    {
      id: 'iwm',
      code: 'IWM',
      secid: '105.IWM',
      name: '罗素2000 ETF（IWM）',
      market: 'US',
      assetType: 'etf',
      syncPoolId: 'iwm',
      emSecids: ['107.IWM', '105.IWM'],
      qqSymbols: ['usIWM.AM', 'usIWM.OQ'],
    },
    {
      id: 'sox',
      code: 'SOX',
      secid: '251.SOX',
      name: '费城半导体',
      market: 'US',
      syncPoolId: 'sox',
      emSecids: ['251.SOX', '100.SOX'],
      yahooSymbol: '^SOX',
      qqSymbols: [],
    },
  ],
  HK: [
    {
      id: 'hsi',
      code: 'HSI',
      secid: '100.HSI',
      name: '恒生指数',
      market: 'HK',
      syncPoolId: 'hsi',
      emSecids: ['100.HSI'],
      qqSymbols: ['hkHSI'],
    },
    {
      id: 'hstech',
      code: 'HSTECH',
      secid: '124.HSTECH',
      name: '恒生科技',
      market: 'HK',
      syncPoolId: 'hstech',
      emSecids: ['124.HSTECH'],
      qqSymbols: ['hkHSTECH'],
    },
    {
      id: 'hscei',
      code: 'HSCEI',
      secid: '100.HSCEI',
      name: '国企指数',
      market: 'HK',
      syncPoolId: 'hscei',
      emSecids: ['100.HSCEI'],
      qqSymbols: ['hkHSCEI'],
    },
  ],
};

const ALL_INDICES = [...INDEX_CATALOG.CN, ...INDEX_CATALOG.US, ...INDEX_CATALOG.HK];

function temperatureInstrument(def) {
  const assetType = def.assetType || 'index';
  return {
    symbol: def.code,
    assetType,
    currency: { CN: 'CNY', HK: 'HKD', US: 'USD' }[def.market],
    priceUnit: assetType === 'etf' ? 'currency' : 'points',
  };
}

function indexChoice(def) {
  return { id: def.id, code: def.code, secid: def.secid, name: def.name, market: def.market, instrument: temperatureInstrument(def) };
}
const INDEX_BY_ID = new Map(ALL_INDICES.map((x) => [x.id, x]));

// ----------------------------------------------------------------------------
// 2. 缓存与基础数学工具
// ----------------------------------------------------------------------------

const klineCache = new LruTtlCache({ maxEntries: 120, defaultTtlMs: 90 * 1000 });
const soxIndexCache = new LruTtlCache({ maxEntries: 1, defaultTtlMs: 90 * 1000 });
const klineInflight = new Map();
const klineCommittedSeq = new LruTtlCache({maxEntries:klineCache.maxEntries});
let nextKlineRequestSeq = 0;
const closeQuoteCache = new LruTtlCache({ maxEntries: 2, defaultTtlMs: 90 * 1000 });
const verifiedCloseCache = new LruTtlCache({ maxEntries: 120, defaultTtlMs: 3 * 86_400_000 });
const breadthDistCache = new LruTtlCache({ maxEntries: 8, defaultTtlMs: 60 * 1000 });
const sectorCache = new LruTtlCache({ maxEntries: 16, defaultTtlMs: 90 * 1000 });
const sectorKlineCache = new LruTtlCache({ maxEntries: 80, defaultTtlMs: 5 * 60 * 1000 });
const pythonBreadthCache = new LruTtlCache({ maxEntries: 32, defaultTtlMs: 5 * 60 * 1000 });
const marketStressCache = new LruTtlCache({ maxEntries: 12, defaultTtlMs: 10 * 60 * 1000 });
const historicalBreadthCache = new Map();
const shortTermCache = new LruTtlCache({ maxEntries: 8, defaultTtlMs: 45 * 1000 });
const volumeTrendCache = new LruTtlCache({ maxEntries: 16, defaultTtlMs: 90 * 1000 });
const summaryCache = new LruTtlCache({ maxEntries: 16, defaultTtlMs: 90 * 1000 });
let nextSummaryRequestSeq = 0;
const summaryCommittedSeq = new LruTtlCache({maxEntries:summaryCache.maxEntries});
let cacheEpoch = 0;

function normalizeOptAsOfDate(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s && isValidSummaryIsoDate(s) ? s : null;
}

const DEFAULT_HISTORICAL_BREADTH_CSVS = {
  hs300: path.resolve(APP_ROOT, '..', '行情温度与仓位研究_2026-11-28', '历史成分广度.csv'),
  zz500: path.resolve(APP_ROOT, '..', '行情温度与仓位研究_2026-11-28', '中证500历史成分广度.csv'),
};
const DEFAULT_HS300_HISTORICAL_BREADTH_CSV = DEFAULT_HISTORICAL_BREADTH_CSVS.hs300;
const HISTORICAL_CUTOFF_DATE = '2026-11-20';
const HS300_HISTORICAL_CUTOFF_DATE = HISTORICAL_CUTOFF_DATE;
const MIN_BREADTH_COVERAGE = 0.85;

const POOL_ID_ALIASES = {
  hs300: 'hs300',
  cn_hs300: 'hs300',
  csi300: 'hs300',
  zz500: 'zz500',
  cn_zz500: 'zz500',
  csi500: 'zz500',
  zz1000: 'zz1000',
  cn_zz1000: 'zz1000',
  csi1000: 'zz1000',
  sh: 'sh',
  cn_sh: 'sh',
  sh000001: 'sh',
  '000001': 'sh',
  cyb: 'cyb',
  cn_cyb: 'cyb',
  sz399006: 'cyb',
  '399006': 'cyb',
  kc50: 'kc50',
  cn_kc50: 'kc50',
  sh000688: 'kc50',
  '000688': 'kc50',
  cn_all: 'cn_all',
  sp500: 'sp500',
  us_sp500: 'sp500',
  spx: 'sp500',
  ndx: 'ndx100',
  ndx100: 'ndx100',
  us_ndx100: 'ndx100',
  nasdaq100: 'ndx100',
  dji: 'dji',
  djia: 'dji',
  us_dji: 'dji',
  dow30: 'dji',
  sox: 'sox',
  us_sox: 'sox',
  iwm: 'iwm',
  us_iwm: 'iwm',
  rut: 'iwm',
  russell2000: 'iwm',
  hsi: 'hsi',
  hk_hsi: 'hsi',
  hstech: 'hstech',
  hk_hstech: 'hstech',
  hscei: 'hscei',
  hk_hscei: 'hscei',
};

function canonicalizePoolId(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  return POOL_ID_ALIASES[clean] || clean;
}

function clearMarketTempCaches() {
  cacheEpoch += 1;
  klineCache.clear();
  soxIndexCache.clear();
  klineInflight.clear();
  klineCommittedSeq.clear();
  closeQuoteCache.clear();
  breadthDistCache.clear();
  sectorCache.clear();
  sectorKlineCache.clear();
  pythonBreadthCache.clear();
  marketStressCache.clear();
  historicalBreadthCache.clear();
  shortTermCache.clear();
  volumeTrendCache.clear();
  summaryCache.clear();
  summaryCommittedSeq.clear();
}

function invalidateDerivedSummaryCaches(fullCacheKey) {
  for (const key of summaryCache.keys()) {
    if (key.startsWith(fullCacheKey + '::idx=')) summaryCache.delete(key);
  }
}

function cnReferenceAligned(referenceDate, items) {
  return Boolean(referenceDate && items.every(item => item.market !== 'CN' || item.date <= referenceDate));
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function floor2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number((Math.floor(n * 100 + 1e-9) / 100).toFixed(2)) : 0;
}

function round2OrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function round4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0;
}

function mean(arr) {
  if (!Array.isArray(arr) || !arr.length) return 0;
  let sum = 0;
  let cnt = 0;
  for (const x of arr) {
    if (Number.isFinite(x)) {
      sum += x;
      cnt += 1;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function medianOf(arr) {
  const clean = (arr || []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!clean.length) return 0;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function normalizeMarket(raw) {
  const m = String(raw || 'CN').trim().toUpperCase();
  return m === 'US' || m === 'HK' ? m : 'CN';
}

function resolveIndexDef(market, indexId) {
  const mkt = normalizeMarket(market);
  const cleanId = String(indexId || '').trim().toLowerCase();
  if (cleanId && INDEX_BY_ID.has(cleanId)) {
    return INDEX_BY_ID.get(cleanId);
  }
  return INDEX_CATALOG[mkt][0];
}

function computeEMA(values, period) {
  if (!Array.isArray(values) || !values.length) return [];
  const k = 2 / (period + 1);
  const out = [Number.isFinite(values[0]) ? values[0] : 50];
  for (let i = 1; i < values.length; i++) {
    const v = Number.isFinite(values[i]) ? values[i] : out[i - 1];
    out.push(v * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeMacdSeries(closesInput, fast = 12, slow = 26, signal = 9, datesInput = []) {
  const arr = Array.isArray(closesInput) ? closesInput : [];
  if (!arr.length) {
    return {
      dif: 0,
      dea: 0,
      hist: 0,
      signal: 'neutral',
      lastGoldenCrossDate: null,
      lastGoldenCrossBarsAgo: null,
      lastDeathCrossDate: null,
      lastDeathCrossBarsAgo: null,
    };
  }
  const closes = [];
  const dates = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item && typeof item === 'object') {
      const c = Number(item.close);
      if (Number.isFinite(c)) {
        closes.push(c);
        dates.push(item.date ? String(item.date).slice(0, 10) : datesInput[i] ? String(datesInput[i]).slice(0, 10) : null);
      }
    } else {
      const c = Number(item);
      if (Number.isFinite(c)) {
        closes.push(c);
        dates.push(datesInput[i] ? String(datesInput[i]).slice(0, 10) : null);
      }
    }
  }
  if (!closes.length) {
    return {
      dif: 0,
      dea: 0,
      hist: 0,
      signal: 'neutral',
      lastGoldenCrossDate: null,
      lastGoldenCrossBarsAgo: null,
      lastDeathCrossDate: null,
      lastDeathCrossBarsAgo: null,
    };
  }

  const emaFast = computeEMA(closes, fast);
  const emaSlow = computeEMA(closes, slow);
  const difSeries = emaFast.map((v, i) => v - emaSlow[i]);
  const deaSeries = computeEMA(difSeries, signal);
  const histSeries = difSeries.map((v, i) => 2 * (v - deaSeries[i]));

  const difs = difSeries.map((v) => round2(v));
  const deas = deaSeries.map((v) => round2(v));
  const hists = histSeries.map((v) => round2(v));
  const states = difs.map((d, i) => (d > deas[i] && hists[i] > 0 ? 1 : d < deas[i] && hists[i] < 0 ? -1 : 0));

  let lastGoldenIdx = -1;
  let lastDeathIdx = -1;
  for (let i = 1; i < states.length; i++) {
    if (states[i - 1] <= 0 && states[i] === 1) {
      lastGoldenIdx = i;
    } else if (states[i - 1] >= 0 && states[i] === -1) {
      lastDeathIdx = i;
    }
  }

  const n = difs.length;
  const latestDif = difs[n - 1];
  const latestDea = deas[n - 1];
  const latestHist = hists[n - 1];
  const macdSignal = states[n - 1] === 1 ? 'bullish' : states[n - 1] === -1 ? 'bearish' : 'neutral';

  return {
    dif: latestDif,
    dea: latestDea,
    hist: latestHist,
    signal: macdSignal,
    lastGoldenCrossDate: lastGoldenIdx >= 0 ? dates[lastGoldenIdx] || null : null,
    lastGoldenCrossBarsAgo: lastGoldenIdx >= 0 ? n - 1 - lastGoldenIdx : null,
    lastDeathCrossDate: lastDeathIdx >= 0 ? dates[lastDeathIdx] || null : null,
    lastDeathCrossBarsAgo: lastDeathIdx >= 0 ? n - 1 - lastDeathIdx : null,
  };
}

function computeRollingSMA(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    const win = Math.min(i + 1, period);
    out[i] = sum / win;
  }
  return out;
}

function computeRollingRSI(closes, period = 6) {
  const out = new Array(closes.length).fill(50);
  if (closes.length <= 1) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i <= period) {
      avgGain += gain / period;
      avgLoss += loss / period;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    if (i >= Math.min(period, 2)) {
      if (avgLoss === 0) out[i] = avgGain > 0 ? 100 : 50;
      else out[i] = 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

function computeRollingATR(bars, period = 14) {
  const out = new Array(bars.length).fill(0);
  if (!bars.length) return out;
  const trs = new Array(bars.length).fill(0);
  trs[0] = Math.max(0, bars[0].high - bars[0].low);
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    trs[i] = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  }
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    sum += trs[i];
    if (i >= period) sum -= trs[i - period];
    out[i] = sum / Math.min(i + 1, period);
  }
  return out;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      try {
        results[cur] = await worker(items[cur], cur);
      } catch (err) {
        results[cur] = { __error: err?.message || String(err) };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

function combineAbortSignal(signal, timeoutMs) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const err = new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : '上游请求已中止');
  err.name = 'AbortError';
  err.cancelled = true;
  throw err;
}

async function fetchJsonDirect(url, timeoutMs = 6500, signal = null) {
  throwIfAborted(signal);
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs, signal });
  }
  const res = await fetch(url, { headers: HEADERS, signal: combineAbortSignal(signal, timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchClistMirrorJson(pathAndQuery, timeoutMs = 5500, signalOrOpts = null) {
  const signal =
    signalOrOpts && typeof signalOrOpts.aborted === 'boolean'
      ? signalOrOpts
      : signalOrOpts && typeof signalOrOpts === 'object'
      ? signalOrOpts.signal || null
      : null;
  throwIfAborted(signal);
  const json = await fetchEastmoneyJson(`${EM_CLIST_MIRRORS[0]}${pathAndQuery}`, {
    headers: HEADERS,
    timeoutMs,
    signal,
  });
  if (json && json.data) return json;
  throw new Error('市场数据请求失败');
}

// ----------------------------------------------------------------------------
// 3. 本地历史每日蓄水存储（market-temperature-history.local.json）
// ----------------------------------------------------------------------------

function getHistoryStorePath() {
  return stateFile('market-temperature-history.local.json');
}

function loadHistoryStore(strict = false) {
  const filePath = getHistoryStorePath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(raw?.history)) {
        return { updatedAt: raw.updatedAt || null, history: raw.history };
      }
      if (strict) throw new Error('温度历史记录格式异常');
    }
  } catch (err) {
    if (strict) throw err;
  }
  return { updatedAt: null, history: [] };
}

function getTemperatureCloseProgress(day, entry = loadHistoryStore().history.find(row => row.date === day)) {
  const pools = INDEX_CATALOG.CN.map(def => {
    const close = entry?.confirmedCloses?.[def.id];
    const values = close?.values;
    const confirmed = values?.basis && values.basis !== 'price_proxy' &&
      [values.temperature, values.bScore, values.fScore].every(Number.isFinite);
    return { id: def.id, name: def.name, confirmed: Boolean(confirmed),
      quoteAt: confirmed ? close.quoteAt : null, reason: confirmed ? null : entry?.closeAttempts?.[def.id]?.reason || 'awaiting_archive' };
  });
  return { day, total: pools.length, confirmedCount: pools.filter(pool => pool.confirmed).length, pools };
}

function getMarketTempConfirmedCards(market) {
  if (market !== 'CN') return [];
  const history = loadHistoryStore().history;
  return INDEX_CATALOG.CN.flatMap(def => {
    const row = history.findLast(entry => entry.confirmedCloses?.[def.id]?.values?.temperature != null);
    const close = row?.confirmedCloses?.[def.id];
    if (!close) return [];
    return [{ ...indexChoice(def), date: row.date, quoteAt: close.quoteAt, ...close.values }];
  });
}

function getTemperatureReplayArchive(day, defs) {
  const entry = loadHistoryStore().history.find(row => row.date === day);
  return defs.filter(def => def.market === 'CN').map(def => {
    const stored = entry?.confirmedCloses?.[def.id];
    const original = stored?.revisions?.[0] || stored || entry?.reconstructedCloses?.[def.id];
    const recordedAt = original?.capturedAt || original?.observedAt || null;
    const recordDate = recordedAt && Number.isFinite(Date.parse(recordedAt))
      ? getLocalClockParts(new Date(recordedAt), 'CN').dateStr : null;
    return { ...indexChoice(def), date: day, recordedAt, quoteAt: original?.quoteAt ?? null,
      kind: !original ? 'missing' : recordDate === day && original === (stored?.revisions?.[0] || stored) ? 'same_day' : 'reconstructed',
      revisionCount: stored?.revisions?.length || 0, values: original?.values ?? null, position: original?.position ?? null };
  });
}

function upsertHistorySnapshot(entry) {
  if (!entry || !entry.date || !/^\d{4}-\d{2}-\d{2}$/.test(String(entry.date))) return null;
  const store = loadHistoryStore(true);
  const history = Array.isArray(store.history) ? [...store.history] : [];
  const idx = history.findIndex((h) => h && h.date === entry.date);
  const previous = history[idx];
  const { confirmedCloses, ...fields } = entry;
  const merged = { ...previous, ...fields, recordedAt: nowOffsetISO() };
  if (confirmedCloses && Object.keys(confirmedCloses).length) {
    merged.confirmedCloses = { ...previous?.confirmedCloses };
    for (const [id, incoming] of Object.entries(confirmedCloses)) {
      const prior = merged.confirmedCloses[id];
      if (prior && prior.observedAt > incoming.observedAt) continue;
      const { revisions = [], ...priorVersion } = prior || {};
      const revised = prior && (
        JSON.stringify(prior.values) !== JSON.stringify(incoming.values) ||
        (prior.barEvidence && incoming.barEvidence && !sameCloseEvidence(prior.barEvidence, incoming.barEvidence))
      );
      merged.confirmedCloses[id] = revised
        ? { ...incoming, revisions: [...revisions, priorVersion] }
        : { ...incoming, ...priorVersion, barEvidence: incoming.barEvidence || prior?.barEvidence,
            position: prior?.position ?? incoming.position, revisions };
    }
  }
  const allClose = merged.confirmedCloses?.cn_all;
  if (allClose) {
    merged.cnMarketTemp = allClose.values.temperature;
    merged.cnMarketState = allClose.values.state;
    merged.cnBasis = allClose.values.basis;
  }
  if (idx >= 0) history[idx] = merged;
  else history.push(merged);
  history.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
  const trimmed = history.slice(-400);
  const payload = { updatedAt: nowOffsetISO(), history: trimmed };
  atomicWriteFileSync(getHistoryStorePath(), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return merged;
}

// ----------------------------------------------------------------------------
// 4. K 线采集（复用 watchlist-service.cjs + 东财/腾讯美港股日/周K兜底）
// ----------------------------------------------------------------------------

function normalizeBars(rawList) {
  const byDate = new Map();
  for (const r of rawList || []) {
    if (!r || !r.date) continue;
    const date = String(r.date).slice(0, 10);
    const close = Number(r.close);
    if (!isValidSummaryIsoDate(date) || !Number.isFinite(close) || close <= 0) continue;
    const open = Number.isFinite(Number(r.open)) && Number(r.open) > 0 ? Number(r.open) : close;
    const high = Number.isFinite(Number(r.high)) && Number(r.high) > 0 ? Math.max(Number(r.high), open, close) : Math.max(open, close);
    const low = Number.isFinite(Number(r.low)) && Number(r.low) > 0 ? Math.min(Number(r.low), open, close) : Math.min(open, close);
    byDate.set(date, {
      date,
      open: round2(open),
      high: round2(high),
      low: round2(low),
      close: round2(close),
      vol: Number.isFinite(Number(r.vol)) ? Math.max(0, Number(r.vol)) : 0,
      amt: Number.isFinite(Number(r.amt)) ? Math.max(0, Number(r.amt)) : 0,
      pct: Number.isFinite(Number(r.pct)) ? round2(r.pct) : null,
    });
  }
  const list = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 0; i < list.length; i++) {
    const prevClose = i > 0 ? list[i - 1].close : list[i].open;
    if (list[i].pct == null) {
      list[i].pct = prevClose > 0 ? round2(((list[i].close - prevClose) / prevClose) * 100) : 0;
    }
  }
  return list;
}

async function fetchEastMoneyKlines(secid, tf = 'day', limit = 600, expectedCode, signal = null) {
  throwIfAborted(signal);
  const klt = tf === 'week' ? 102 : 101;
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${klt}&fqt=1&end=20500101&lmt=${limit}`;
  const json = await fetchJsonDirect(url, limit >= 500 ? 8500 : 6500, signal);
  if (expectedCode && String(json?.data?.code || '').toUpperCase() !== expectedCode) return [];
  const klines = json?.data?.klines;
  if (!Array.isArray(klines) || klines.length < 2) return [];
  const raw = [];
  for (const line of klines) {
    const p = String(line).split(',');
    if (p.length < 7) continue;
    raw.push({
      date: p[0],
      open: Number(p[1]),
      close: Number(p[2]),
      high: Number(p[3]),
      low: Number(p[4]),
      vol: Number(p[5]) || 0,
      amt: Number(p[6]) || 0,
      pct: p.length >= 9 && p[8] !== '-' ? Number(p[8]) : null,
    });
  }
  return normalizeBars(raw);
}

function parseSoxIndexChart(payload) {
  const row = payload?.chart?.result?.[0];
  if (row?.meta?.symbol !== '^SOX' || row.meta.instrumentType !== 'INDEX' ||
      row.meta.exchangeTimezoneName !== 'America/New_York') return [];
  const quote = row.indicators?.quote?.[0];
  if (!quote || !Array.isArray(row.timestamp)) return [];
  return normalizeBars(row.timestamp.flatMap((stamp, i) => {
    const [open, high, low, close] = ['open', 'high', 'low', 'close'].map(field => quote[field]?.[i]);
    if (!Number.isFinite(stamp) || ![open, high, low, close].every(v => Number.isFinite(v) && v > 0)) return [];
    return [{ date: getLocalClockParts(new Date(stamp * 1000), 'US').dateStr, open, high, low, close, vol: quote.volume?.[i] }];
  }));
}

function readSoxWithYfinance(timeout) {
  const python = resolvePythonBin();
  if (!python) return Promise.resolve(null);
  const source = 'import json, sys\nfrom quant_engine.storage.importers.yfinance_sync import read_sox_chart\nprint(json.dumps(read_sox_chart(sys.argv[1])))';
  return new Promise(resolve => {
    execFile(python, ['-B', '-c', source, stateSubDir('sox-yfinance-cache')], {
      cwd: ENGINE_ROOT, windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    }, (error, stdout) => {
      if (error) return resolve(null);
      try { return resolve(JSON.parse(stdout.trim())); }
      catch { return resolve(null); }
    });
  });
}

async function fetchSoxIndexKlines(tf, limit, { fetchFn, fallbackChartProvider, timeoutMs = 15_000, signal = null } = {}) {
  if (signal?.aborted) return [];
  const load = async () => {
    if (signal?.aborted) return null;
    const end = Date.now() + timeoutMs;
    try {
      const response = await (fetchFn || fetch)(
        'https://query1.finance.yahoo.com/v8/finance/chart/%5ESOX?range=10y&interval=1d',
        { headers: { 'User-Agent': HEADERS['User-Agent'] }, signal: combineAbortSignal(signal, Math.min(timeoutMs, 2500)) }
      );
      const direct = parseSoxIndexChart(response.ok ? await response.json() : null);
      if (direct.length) return direct;
    } catch { /* Use the existing yfinance client if available. */ }
    if (signal?.aborted) return null;
    const remaining = end - Date.now();
    const fallback = fallbackChartProvider ?? (fetchFn ? null : readSoxWithYfinance);
    const bars = fallback && remaining > 250 ? parseSoxIndexChart(await fallback(remaining)) : [];
    return bars.length ? bars : null;
  };
  const daily = (fetchFn || fallbackChartProvider
    ? await load()
    : await soxIndexCache.singleflight('daily', 90_000, load)) || [];
  if (tf !== 'week') return daily.slice(-limit);
  const weeks = new Map();
  for (const bar of daily) {
    const day = new Date(bar.date + 'T00:00:00Z');
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
    const key = day.toISOString().slice(0, 10);
    const prior = weeks.get(key);
    weeks.set(key, prior ? { ...bar, open: prior.open, high: Math.max(prior.high, bar.high),
      low: Math.min(prior.low, bar.low), vol: prior.vol + bar.vol, pct: undefined } : { ...bar, pct: undefined });
  }
  return normalizeBars([...weeks.values()]).slice(-limit);
}

function parseTencentKlineAmount(rawVal, { qqSymbol = '', market = 'CN', isNewFq = false } = {}) {
  const rawAmt = Number(rawVal);
  if (!Number.isFinite(rawAmt) || rawAmt <= 0) return 0;
  // 美股点位指数（us.INX / us.NDX / us.DJI）的腾讯 row[8] 为 close*vol 并非真实美元成交额，必须诚实归零
  if (market === 'US' && String(qqSymbol).startsWith('us.')) {
    return 0;
  }
  // 腾讯 newfqkline 对 A 股(万元)与港股(万港元)均需乘以 1e4 换算为元/港元
  if (isNewFq && (market === 'CN' || market === 'HK')) {
    return rawAmt * 1e4;
  }
  return rawAmt;
}

async function fetchTencentIndexKlines(qqSymbol, market, tf = 'day', limit = 600, signal = null) {
  if (signal?.aborted) return [];
  const periodKey = tf === 'week' ? 'week' : 'day';
  const endpoints =
    market === 'US'
      ? [
          `https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(qqSymbol)},${periodKey},,,${limit},qfq`,
          `https://ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(qqSymbol)},${periodKey},,,${limit},qfq`,
        ]
      : [
          `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${encodeURIComponent(qqSymbol)},${periodKey},,,${limit},qfq`,
          `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(qqSymbol)},${periodKey},,,${limit},qfq`,
          `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(qqSymbol)},${periodKey},,,${Math.min(limit, 320)},qfq`,
        ];

  const reqTimeout = limit >= 500 ? 8500 : 6500;
  for (const url of endpoints) {
    if (signal?.aborted) return [];
    try {
      const json = await fetchJsonDirect(url, reqTimeout, signal);
      const node = json?.data?.[qqSymbol];
      const arr = node?.[`qfq${periodKey}`] || node?.[periodKey] || [];
      if (Array.isArray(arr) && arr.length >= 5) {
        const isNewFq = url.includes('newfqkline');
        const raw = arr.map((row) => ({
          date: String(row[0]),
          open: Number(row[1]),
          close: Number(row[2]),
          high: Number(row[3]),
          low: Number(row[4]),
          vol: Number(row[5]) || 0,
          amt: parseTencentKlineAmount(row[8], { qqSymbol, market, isNewFq }),
        }));
        return normalizeBars(raw);
      }
    } catch {
      // try next mirror
    }
  }
  return [];
}

async function fetchIndexKlines(def, tf = 'day', limit = 600, opts = {}) {
  throwIfAborted(opts.signal);
  const cleanTf = tf === 'week' ? 'week' : 'day';
  const key = `idx_kline::${def.id}::${cleanTf}::${limit}`;
  if (opts.cacheOnly || (!opts.force && !opts.retryMissingBars)) {
    const cached = klineCache.get(key, opts.cacheOnly ? 5 * 60_000 : undefined);
    if (cached?.bars?.length && (!opts.asOfDate || cached.bars[0].date <= opts.asOfDate)) return cached;
  }
  if (opts.cacheOnly) return null;
  if (!opts.force) {
    const pending = klineInflight.get(key);
    if (pending) return pending;
  }

  const epoch = cacheEpoch;
  const reqSeq = ++nextKlineRequestSeq;
  if (klineCommittedSeq.get(key, Infinity) === null) klineCommittedSeq.set(key, reqSeq - 1);
  const request = loadIndexKlines(def, cleanTf, limit, opts).then(snapshot => {
    const lastSeq = klineCommittedSeq.get(key, Infinity);
    if (!opts.signal?.aborted && epoch === cacheEpoch && lastSeq !== null && reqSeq > lastSeq) {
      klineCommittedSeq.set(key, reqSeq);
      if (snapshot.bars.length) klineCache.set(key, snapshot);
      else klineCache.delete(key);
    }
    return snapshot;
  }).finally(() => {
    if (klineInflight.get(key) === request) klineInflight.delete(key);
  });
  klineInflight.set(key, request);
  return request;
}

async function loadIndexKlines(def, cleanTf, limit, opts) {
  const signal = opts?.signal || null;
  const barFetchedAt = new Date().toISOString();
  const sourceSecid = def.secid;
  let quoteSource = null;
  if (signal?.aborted) {
    return { bars: [], barFetchedAt, sourceSecid: null, quoteSource };
  }
  if (typeof opts.fetchKlinesImpl === 'function') {
    const injected = await opts.fetchKlinesImpl(def, cleanTf, limit);
    return { bars: normalizeBars(injected || []), barFetchedAt, sourceSecid, quoteSource };
  }

  let bars = [];
  if (def.yahooSymbol === '^SOX') {
    if (signal?.aborted) return { bars: [], barFetchedAt, sourceSecid: null, quoteSource };
    try {
      bars = await fetchSoxIndexKlines(cleanTf, limit, { fallbackChartProvider: opts.soxChartProvider, signal });
      if (bars.length) quoteSource = 'Yahoo Finance · ^SOX';
    } catch { /* Same-index Eastmoney fallback below. */ }
  }
  // 1) 首选复用 watchlist-service.cjs 的 fetchMultiTimeframeKlines
  if (!def.yahooSymbol && !signal?.aborted) {
    try {
      const primarySecid = def.emSecids?.[0] || def.secid;
      const primary = await fetchMultiTimeframeKlines(primarySecid, def.market, cleanTf, limit);
      if (Array.isArray(primary) && primary.length >= 15) {
        bars = normalizeBars(primary);
        quoteSource = primarySecid;
      }
    } catch {
      // fall through to fallback channels
    }
  }
  if (signal?.aborted) return { bars: [], barFetchedAt, sourceSecid: null, quoteSource };

  // 2) 若主通道数据不足（或请求 >=500 根日线但主通道仅返回 <400 根），尝试东财与腾讯通道补齐
  const needMoreBars = bars.length < 15 || (cleanTf === 'day' && limit >= 500 && bars.length < 400);
  if (needMoreBars) {
    for (const emSecid of def.emSecids || [def.secid]) {
      if (signal?.aborted) return { bars: [], barFetchedAt, sourceSecid: null, quoteSource };
      try {
        const emBars = await fetchEastMoneyKlines(emSecid, cleanTf, limit, def.yahooSymbol ? def.code : null, signal);
        if (emBars.length > bars.length && emBars.length >= 15) {
          bars = emBars;
          quoteSource = 'Eastmoney · ' + emSecid;
          if (bars.length >= Math.min(limit, 400)) break;
        }
      } catch {
        // continue
      }
    }
  }

  if (!signal?.aborted && (bars.length < 15 || (cleanTf === 'day' && limit >= 500 && bars.length < 400))) {
    for (const qqSym of def.qqSymbols || []) {
      if (signal?.aborted) return { bars: [], barFetchedAt, sourceSecid: null, quoteSource };
      try {
        const qqBars = await fetchTencentIndexKlines(qqSym, def.market, cleanTf, limit, signal);
        if (qqBars.length > bars.length && qqBars.length >= 15) {
          bars = qqBars;
          quoteSource = 'Tencent · ' + qqSym;
          if (bars.length >= Math.min(limit, 400)) break;
        }
      } catch {
        // continue
      }
    }
  }

  // 3) 若 A 股/港股从 watchlist-service 拿到的日K缺成交额，优先用腾讯 newfqkline(零限频) 补全成交额
  const recentHasAmt = bars.slice(-5).some((b) => b.amt > 0);
  if (!signal?.aborted && bars.length >= 15 && !recentHasAmt && (def.market === 'CN' || def.market === 'HK') && def.qqSymbols?.[0]) {
    try {
      const qqAmtBars = await fetchTencentIndexKlines(def.qqSymbols[0], def.market, cleanTf, limit, signal);
      if (qqAmtBars.length >= 15) {
        const amtByDate = new Map(qqAmtBars.map((b) => [b.date, b.amt]));
        for (const b of bars) {
          const a = amtByDate.get(b.date);
          if (a != null && a > 0) b.amt = a;
        }
      }
    } catch {
      // keep original bars with vol fallback
    }
  }

  return { bars, barFetchedAt, sourceSecid: bars.length ? sourceSecid : null, quoteSource };
}

// ----------------------------------------------------------------------------
// A daily bar has no source tick time. Compare it with a separately timestamped
// quote for the same index; a read performed after close alone is insufficient.
async function fetchHkCloseQuotes(signal = null) {
  if (signal?.aborted) return new Map();
  const response = await fetch('https://qt.gtimg.cn/q=' + INDEX_CATALOG.HK.map(def => def.qqSymbols[0]).join(','),
    { signal: combineAbortSignal(signal, 2200) });
  if (!response.ok) return new Map();
  const text = new TextDecoder('gb18030').decode(await response.arrayBuffer());
  const rows = text.split(';');
  const quotes = new Map();
  for (const def of INDEX_CATALOG.HK) {
    const tencentSymbol = def.qqSymbols[0];
    const line = rows.find(value => value.trimStart().startsWith('v_' + tencentSymbol + '="'));
    const fields = line?.split('"')[1]?.split('~');
    if (fields?.[2] !== def.code) continue;
    quotes.set(def.code, { secid: def.secid, tencentSymbol, quoteTime: fields[30]?.replace(/[\s/:]/g, ''),
      price: Number(fields[3]), open: Number(fields[5]), high: Number(fields[33]), low: Number(fields[34]),
      amountYi: Number(fields[37]) / 10_000 });
  }
  return quotes;
}

function closeEvidence(def, bar) {
  return { secid: def.secid, date: bar.date, ohlc: [bar.open, bar.high, bar.low, bar.close], amount: bar.amt };
}

function sameClosePrices(a, b) {
  return a && b && a.secid === b.secid && a.date === b.date &&
    Array.isArray(a.ohlc) && a.ohlc.length === 4 && Array.isArray(b.ohlc) && b.ohlc.length === 4 &&
    a.ohlc.every((value, i) => value === b.ohlc[i]);
}

function sameCloseEvidence(a, b) {
  return sameClosePrices(a, b) && a.amount === b.amount;
}

async function getBarFreshness(def, tf, snapshot, opts) {
  const signal = opts?.signal || null;
  const bar = snapshot?.bars?.at(-1);
  const barFetchedAt = bar ? snapshot.barFetchedAt : null;
  const indexSourceMatched = Boolean(bar && snapshot.sourceSecid === def.secid);
  const pending = { barFetchedAt, indexSourceMatched, quoteSource: snapshot?.quoteSource ?? null,
    barCloseVerified: false, barVerifiedQuoteAt: null, verificationReason: bar ? 'unverified' : 'index_bars_unavailable' };
  if (signal?.aborted || !indexSourceMatched || tf !== 'day' || def.market === 'US') return pending;
  const hk = def.market === 'HK';
  const calendar = hk ? evaluateMarketSession({ market: 'HK', now: new Date(bar.date + 'T17:00:00+08:00') }) : null;
  if (hk && !calendar.isTradingDay) return { ...pending, verificationReason: 'market_calendar_unavailable' };
  const closeMs = Date.parse(bar.date + (hk ? (calendar.isHalfDay ? 'T12:10:00+08:00' : 'T16:10:00+08:00') : 'T15:00:00+08:00'));
  const earliestQuote = hk ? closeMs - 120_000 : closeMs;
  if (!Number.isFinite(closeMs) || Date.parse(barFetchedAt) < closeMs) return { ...pending, verificationReason: 'before_market_close' };

  const evidence = closeEvidence(def, bar);
  const evidenceKey = def.id + ':' + bar.date;
  const missing = (reason) => ({ ...pending, verificationReason: reason });
  const tencentSymbol = def.qqSymbols?.[0];
  const confirmed = (verifiedBar, quoteAt, verificationSource) => ({
    ...pending, barCloseVerified: true, barVerifiedQuoteAt: quoteAt, verificationSource,
    verificationReason: null, barEvidence: closeEvidence(def, verifiedBar),
    ...(verifiedBar === bar ? {} : { verifiedLastBar: verifiedBar, quoteSource: 'Tencent · ' + tencentSymbol }),
  });
  const getAlternateBar = async () => {
    if (hk || !tencentSymbol || signal?.aborted) return null;
    try {
      const rows = opts.cnCloseBarsProvider ? await opts.cnCloseBarsProvider(def)
        : opts.fetchKlinesImpl ? []
          : await closeQuoteCache.singleflight('daily:' + evidenceKey, 90_000,
            async () => {
              if (signal?.aborted) return null;
              const out = await fetchTencentIndexKlines(tencentSymbol, 'CN', 'day', 30, signal);
              return signal?.aborted ? null : out;
            });
      const alternate = rows?.findLast(item => item.date === bar.date);
      return alternate && alternate.amt > 0 && sameClosePrices(evidence, closeEvidence(def, alternate))
        ? { ...bar, amt: alternate.amt, vol: alternate.vol } : null;
    } catch {
      return null;
    }
  };
  const useSaved = async () => {
    if (signal?.aborted) return pending;
    const recent = !opts.fetchKlinesImpl && verifiedCloseCache.get(evidenceKey);
    const stored = !hk && loadHistoryStore().history.find(row => row.date === bar.date)?.confirmedCloses?.[def.id];
    const candidates = [[recent, 'verified_quote_cache'], [stored, 'verified_close_archive']]
      .filter(([record]) => record?.quoteAt && sameClosePrices(record.barEvidence, evidence));
    const matches = candidateBar => candidates.find(([record]) => sameCloseEvidence(record.barEvidence, closeEvidence(def, candidateBar)));
    const direct = matches(bar);
    if (direct) return confirmed(bar, direct[0].quoteAt, direct[1]);
    const alternate = candidates.length ? await getAlternateBar() : null;
    const matched = alternate && matches(alternate);
    return matched ? confirmed(alternate, matched[0].quoteAt, matched[1]) : missing('same_day_quote_unavailable');
  };

  try {
    let quotes;
    const quoteProvider = hk ? opts.hkCloseQuotesProvider : opts.closeQuotesProvider;
    if (typeof quoteProvider === 'function') quotes = await quoteProvider();
    else if (opts.fetchKlinesImpl) return pending;
    else quotes = await closeQuoteCache.singleflight(def.market, 90_000, async () => {
      if (signal?.aborted) return null;
      const q = hk
        ? await fetchHkCloseQuotes(signal)
        : await fetchCnBatchQuotes(INDEX_CATALOG.CN.map(index => index.secid), { timeoutMs: 1800, signal });
      return signal?.aborted ? null : q;
    });
    if (signal?.aborted) return pending;
    const quote = quotes?.get(def.code);
    if (!quote) return useSaved();
    if (quote.secid !== def.secid || quote.tencentSymbol !== tencentSymbol) return missing('quote_identity_mismatch');
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(quote.quoteTime);
    if (!m || `${m[1]}-${m[2]}-${m[3]}` !== bar.date) return useSaved();
    const quoteAt = `${bar.date}T${m[4]}:${m[5]}:${m[6]}+08:00`;
    const quoteMs = Date.parse(quoteAt);
    if (!Number.isFinite(quoteMs) || quoteMs < earliestQuote || quoteMs > Date.now()) return useSaved();
    if (bar.close !== quote.price || bar.open !== quote.open || bar.high !== quote.high || bar.low !== quote.low) return missing('quote_ohlc_mismatch');
    // The quote adapter reports turnover rounded to 0.01 亿元.
    if (!(quote.amountYi > 0)) return missing('quote_turnover_mismatch');
    const amountMatches = row => row?.amt > 0 && Math.abs(row.amt / 1e8 - quote.amountYi) <= 0.00501;
    const verifiedBar = amountMatches(bar) ? bar : await getAlternateBar();
    if (!amountMatches(verifiedBar)) return missing('quote_turnover_mismatch');
    const verified = confirmed(verifiedBar, quoteAt, 'timestamped_quote');
    if (!opts.fetchKlinesImpl) verifiedCloseCache.set(evidenceKey, { quoteAt, barEvidence: verified.barEvidence });
    return verified;
  } catch {
    return useSaved();
  }
}

async function getVerifiedIndexSnapshot(def, tf, snapshot, opts) {
  const { verifiedLastBar, ...freshness } = await getBarFreshness(def, tf, snapshot, opts);
  const bars = snapshot?.bars || [];
  return { bars: verifiedLastBar ? [...bars.slice(0, -1), verifiedLastBar] : bars, freshness };
}

// 5. 沪深 300 历史成分广度档案加载 + 本地成分广度引擎按需桥接（8 秒超时 + 缓存 + 零混接）
// ----------------------------------------------------------------------------

function parseStrictFinite(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function resolveHistoricalBreadthCsvPath(indexId = 'hs300', opts = {}) {
  const key = String(indexId || 'hs300').trim().toLowerCase();
  if (opts.historicalBreadthCsvPaths && Object.prototype.hasOwnProperty.call(opts.historicalBreadthCsvPaths, key)) {
    const custom = opts.historicalBreadthCsvPaths[key];
    if (custom === null || custom === false) return null;
    if (typeof custom === 'string') {
      const trimmed = custom.trim();
      return trimmed ? path.resolve(trimmed) : null;
    }
  }
  if (opts.historicalBreadthCsvPath === null || opts.historicalBreadthCsvPath === false) return null;
  if (typeof opts.historicalBreadthCsvPath === 'string') {
    const trimmed = opts.historicalBreadthCsvPath.trim();
    return trimmed ? path.resolve(trimmed) : null;
  }
  const defaultPath = DEFAULT_HISTORICAL_BREADTH_CSVS[key];
  if (!defaultPath) return null;
  const workspacePath = path.join(getActiveProjectRootReadOnly(), '行情温度与仓位研究_2026-11-28', path.basename(defaultPath));
  return fs.existsSync(workspacePath) ? workspacePath : defaultPath;
}

function resolveHistoricalHs300CsvPath(opts = {}) {
  return resolveHistoricalBreadthCsvPath('hs300', opts);
}

/**
 * 只读加载并缓存宽基指数的历史成分广度档案（支持 hs300 历史成分广度.csv 与 zz500 中证500历史成分广度.csv）
 * 严格校验：B、F 有限、coverage >= 0.85、flow_coverage >= 0.85、membership_timing_warning === 0 && flow_timing_warning === 0
 * 不达标或存在时间对齐警告的日期不进入有效 byDate 映射（当日诚实降级为 price_proxy，绝不拿现行名册回填历史）
 */
function loadHistoricalIndexBreadth(indexId = 'hs300', opts = {}) {
  const resolvedPath = resolveHistoricalBreadthCsvPath(indexId, opts);
  const defaultMembers = String(indexId).toLowerCase() === 'zz500' ? 500 : 300;
  if (!resolvedPath) {
    return {
      available: false,
      path: null,
      minDate: null,
      maxDate: null,
      totalRows: 0,
      validRows: 0,
      byDate: new Map(),
      allByDate: new Map(),
    };
  }

  if (!opts.force && historicalBreadthCache.has(resolvedPath)) {
    return historicalBreadthCache.get(resolvedPath);
  }

  const empty = {
    available: false,
    path: resolvedPath,
    minDate: null,
    maxDate: null,
    totalRows: 0,
    validRows: 0,
    byDate: new Map(),
    allByDate: new Map(),
  };

  try {
    if (!fs.existsSync(resolvedPath)) {
      historicalBreadthCache.set(resolvedPath, empty);
      return empty;
    }
    const text = fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      historicalBreadthCache.set(resolvedPath, empty);
      return empty;
    }

    const headers = lines[0].split(',').map((h) => h.trim());
    const idx = (name) => headers.indexOf(name);
    const iDate = idx('d');
    const iB = idx('B');
    const iF = idx('F');
    const iCov = idx('coverage');
    const iFRaw = idx('F_raw');
    const iFCov = idx('flow_coverage');
    const iNMembers = idx('n_members');
    const iNBreadth = idx('n_breadth');
    const iNFlow = idx('n_flow');
    const iMtw = idx('membership_timing_warning');
    const iFtw = idx('flow_timing_warning');

    if (iDate < 0 || iB < 0 || iF < 0 || iCov < 0 || iFCov < 0 || iMtw < 0 || iFtw < 0) {
      historicalBreadthCache.set(resolvedPath, empty);
      return empty;
    }

    const byDate = new Map();
    const allByDate = new Map();
    let minDate = null;
    let maxDate = null;
    let totalRows = 0;

    for (let li = 1; li < lines.length; li++) {
      const cols = lines[li].split(',');
      const date = String(cols[iDate] || '').trim().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      totalRows += 1;
      if (!minDate || date < minDate) minDate = date;
      if (!maxDate || date > maxDate) maxDate = date;

      const b = parseStrictFinite(cols[iB]);
      const f = parseStrictFinite(cols[iF]);
      const coverageRatio = parseStrictFinite(cols[iCov]);
      const fRaw = iFRaw >= 0 ? parseStrictFinite(cols[iFRaw]) : null;
      const flowCoverageRatio = parseStrictFinite(cols[iFCov]);
      const nMembers = iNMembers >= 0 ? parseStrictFinite(cols[iNMembers]) : defaultMembers;
      const nBreadth = iNBreadth >= 0 ? parseStrictFinite(cols[iNBreadth]) : null;
      const nFlow = iNFlow >= 0 ? parseStrictFinite(cols[iNFlow]) : null;
      const membershipTimingWarning = parseStrictFinite(cols[iMtw]);
      const flowTimingWarning = parseStrictFinite(cols[iFtw]);

      const valid =
        b !== null &&
        f !== null &&
        coverageRatio !== null &&
        coverageRatio >= MIN_BREADTH_COVERAGE &&
        flowCoverageRatio !== null &&
        flowCoverageRatio >= MIN_BREADTH_COVERAGE &&
        membershipTimingWarning === 0 &&
        flowTimingWarning === 0;

      const record = {
        date,
        b: b !== null ? round2(clamp(b, 0, 100)) : null,
        f: f !== null ? round2(clamp(f, 0, 100)) : null,
        fRaw: fRaw !== null ? round2(clamp(fRaw, 0, 100)) : null,
        coverageRatio: coverageRatio !== null ? round4(coverageRatio) : 0,
        flowCoverageRatio: flowCoverageRatio !== null ? round4(flowCoverageRatio) : 0,
        nMembers: nMembers !== null ? Math.round(nMembers) : defaultMembers,
        nBreadth: nBreadth !== null ? Math.round(nBreadth) : null,
        nFlow: nFlow !== null ? Math.round(nFlow) : null,
        membershipTimingWarning: membershipTimingWarning ?? 1,
        flowTimingWarning: flowTimingWarning ?? 1,
        valid,
      };

      allByDate.set(date, record);
      if (valid) {
        byDate.set(date, record);
      } else {
        byDate.delete(date);
      }
    }

    const result = {
      available: totalRows > 0 && maxDate !== null,
      path: resolvedPath,
      minDate,
      maxDate,
      totalRows,
      validRows: byDate.size,
      byDate,
      allByDate,
    };
    historicalBreadthCache.set(resolvedPath, result);
    return result;
  } catch {
    historicalBreadthCache.set(resolvedPath, empty);
    return empty;
  }
}

function loadHistoricalHs300Breadth(opts = {}) {
  return loadHistoricalIndexBreadth('hs300', opts);
}

function resolvePythonBin() {
  try {
    const cfg = loadQuantConfig();
    if (cfg?.pythonPath && fs.existsSync(cfg.pythonPath)) return cfg.pythonPath;
  } catch {
    // ignore
  }
  const envPy = String(process.env.SRW_PYTHON_BIN || '').trim();
  if (envPy && fs.existsSync(envPy)) return envPy;
  if (fs.existsSync(VENV_PYTHON)) return VENV_PYTHON;
  return null;
}

function getQuantDataDir() {
  try {
    const cfg = loadQuantConfig();
    if (cfg?.dataDir) return cfg.dataDir;
  } catch {
    // ignore
  }
  return stateSubDir('quant_data');
}

async function invokePythonBreadthTemperature(poolId, days = 260, timeoutMs = 8000, asOfDate = null) {
  const pyBin = resolvePythonBin();
  if (!pyBin) return null;
  const dataDir = getQuantDataDir();
  const env = {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}` : ENGINE_ROOT,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };

  // Route through unified multi-slot warm daemon (MarketFabric / hot DuckDB, <20ms vs 4.05s!)
  try {
    const { trySendWarmRequest } = require('./quant-worker-client.cjs');
    const warmFrame = await trySendWarmRequest(
      'breadth-temperature',
      { dataDir, pool: String(poolId), days: Number(days) || 260, ...(asOfDate ? { asOfDate } : {}) },
      { executable: pyBin, cwd: ENGINE_ROOT, env, timeoutMs }
    );
    if (warmFrame?.data && warmFrame.data.ok) {
      return warmFrame.data;
    }
  } catch (err) {
    if (/timeout|timed out|abort/i.test(String(err?.message || ''))) {
      // fall through to one-shot CLI with remaining budget
    }
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };

    const args = ['-B', '-m', 'quant_engine', 'breadth-temperature', '--pool', String(poolId), '--days', String(days), '--data-dir', dataDir];
    if (asOfDate) args.push('--as-of', asOfDate);

    let child;
    try {
      child = spawn(
        pyBin,
        args,
        { cwd: ENGINE_ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch {
      return finish({ ok: false, basis: 'insufficient', error: 'spawn_failed' });
    }

    const chunks = [];
    let bytes = 0;
    timer = setTimeout(() => {
      try {
        if (IS_WIN && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
      finish({ ok: false, basis: 'insufficient', timedOut: true, error: 'breadth_timeout' });
    }, timeoutMs);

    child.stdout?.on('data', (c) => {
      bytes += c.length;
      if (bytes <= 8 * 1024 * 1024) chunks.push(c);
    });
    child.on('error', () => finish({ ok: false, basis: 'insufficient', error: 'process_error' }));
    child.on('close', (code) => {
      if (code !== 0) return finish({ ok: false, basis: 'insufficient', error: `exit_${code}` });
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        const lastLine = text.split(/\r?\n/).filter(Boolean).at(-1) || '';
        const parsed = JSON.parse(lastLine);
        if (parsed && parsed.ok) return finish(parsed);
      } catch {
        // ignore parse failure
      }
      finish({ ok: false, basis: 'insufficient', error: 'parse_failed' });
    });
  });
}

async function invokePythonBreadthBatch(poolIds, days = 260, timeoutMs = 45000, asOfDate = null) {
  const uniquePools = [...new Set((poolIds || []).map((p) => canonicalizePoolId(p)).filter(Boolean))];
  if (!uniquePools.length) return null;
  const pyBin = resolvePythonBin();
  if (!pyBin) return null;
  const dataDir = getQuantDataDir();
  const env = {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}` : ENGINE_ROOT,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };

  try {
    const { trySendWarmRequest } = require('./quant-worker-client.cjs');
    const warmFrame = await trySendWarmRequest(
      'breadth-temperature-batch',
      { dataDir, pools: uniquePools, days: Number(days) || 260, ...(asOfDate ? { asOfDate } : {}) },
      { executable: pyBin, cwd: ENGINE_ROOT, env, timeoutMs }
    );
    if (warmFrame?.data && warmFrame.data.ok && warmFrame.data.results) {
      return warmFrame.data;
    }
  } catch {
    // fall through to single-process CLI batch
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };

    const args = ['-B', '-m', 'quant_engine', 'breadth-temperature', '--pools', uniquePools.join(','), '--days', String(days), '--data-dir', dataDir];
    if (asOfDate) args.push('--as-of', asOfDate);

    let child;
    try {
      child = spawn(pyBin, args, { cwd: ENGINE_ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return finish({ ok: false, error: 'spawn_failed' });
    }

    const chunks = [];
    let bytes = 0;
    timer = setTimeout(() => {
      try {
        if (IS_WIN && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
      finish({ ok: false, timedOut: true, error: 'breadth_batch_timeout' });
    }, timeoutMs);

    child.stdout?.on('data', (c) => {
      bytes += c.length;
      if (bytes <= 16 * 1024 * 1024) chunks.push(c);
    });
    child.on('error', () => finish({ ok: false, error: 'process_error' }));
    child.on('close', (code) => {
      if (code !== 0) return finish({ ok: false, error: `exit_${code}` });
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        const lastLine = text.split(/\r?\n/).filter(Boolean).at(-1) || '';
        const parsed = JSON.parse(lastLine);
        if (parsed && parsed.ok && parsed.results) return finish(parsed);
      } catch {
        // ignore
      }
      finish({ ok: false, error: 'parse_failed' });
    });
  });
}

async function prefetchMarketBreadthPools(itemsWithBars, opts = {}) {
  const prefetched = new Map();
  if (typeof opts.breadthProvider === 'function' || opts?.signal?.aborted) return prefetched;
  const asOfDate = normalizeOptAsOfDate(opts.asOfDate);
  const customCutoff =
    typeof opts.historicalCutoffDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.historicalCutoffDate.trim())
      ? opts.historicalCutoffDate.trim()
      : null;
  const cutoffDate = customCutoff || HISTORICAL_CUTOFF_DATE;
  const byMarket = new Map();

  for (const { def, bars } of itemsWithBars || []) {
    if (!def?.syncPoolId || !Array.isArray(bars) || !bars.length) continue;
    const cleanBars = normalizeBars(bars);
    if (!cleanBars.length) continue;
    const afterCutoffCount = cleanBars.filter((b) => b.date > cutoffDate).length;
    const reqDays =
      def.id === 'cn_all'
        ? Math.max(400, cleanBars.length)
        : afterCutoffCount > 0
        ? Math.max(60, afterCutoffCount + 25)
        : 0;
    if (reqDays <= 0) continue;
    const canonical = canonicalizePoolId(def.syncPoolId);
    const cacheKey = `py_breadth::${canonical}::${reqDays}::${asOfDate || 'latest'}`;
    if (!opts.force) {
      const hit = pythonBreadthCache.get(cacheKey, 5 * 60 * 1000);
      if (hit && hit.ok) {
        prefetched.set(canonical, hit);
        continue;
      }
    }
    const mkt = def.market || 'CN';
    if (!byMarket.has(mkt)) byMarket.set(mkt, { pools: [], reqDaysByPool: new Map(), maxDays: 60 });
    const entry = byMarket.get(mkt);
    if (!entry.reqDaysByPool.has(canonical)) {
      entry.pools.push(canonical);
      entry.reqDaysByPool.set(canonical, reqDays);
      if (reqDays > entry.maxDays) entry.maxDays = reqDays;
    }
  }

  await Promise.all(
    [...byMarket.entries()].map(async ([mkt, entry]) => {
      if (!entry.pools.length) return;
      const timeoutMs = mkt === 'CN' ? 60000 : 45000;
      const batch = await runWithPyBreadthSlot(() =>
        invokePythonBreadthBatch(entry.pools, entry.maxDays, timeoutMs, asOfDate)
      );
      if (batch?.ok && batch.results) {
        for (const [poolId, res] of Object.entries(batch.results)) {
          const canonical = canonicalizePoolId(poolId);
          const reqDays = entry.reqDaysByPool.get(canonical) || entry.maxDays;
          const cacheKey = `py_breadth::${canonical}::${reqDays}::${asOfDate || 'latest'}`;
          if (res && res.ok) {
            pythonBreadthCache.set(cacheKey, res, 5 * 60 * 1000);
          }
          prefetched.set(canonical, res || { ok: false, basis: 'insufficient' });
        }
      } else if (batch?.timedOut) {
        for (const canonical of entry.pools) {
          prefetched.set(canonical, { ok: false, basis: 'insufficient', timedOut: true, error: batch.error || 'breadth_batch_timeout' });
        }
      }
    })
  );
  return prefetched;
}

const MAX_PY_BREADTH_CONCURRENCY = 3;
let activePyBreadthCount = 0;
const pyBreadthQueue = [];

function runWithPyBreadthSlot(task) {
  return new Promise((resolve) => {
    const start = () => {
      activePyBreadthCount += 1;
      Promise.resolve()
        .then(task)
        .then(resolve, () => resolve(null))
        .finally(() => {
          activePyBreadthCount -= 1;
          const next = pyBreadthQueue.shift();
          if (next) next();
        });
    };
    if (activePyBreadthCount < MAX_PY_BREADTH_CONCURRENCY) {
      start();
    } else {
      pyBreadthQueue.push(start);
    }
  });
}

async function fetchPoolBreadthTemperature(poolId, days = 260, opts = {}) {
  if (!poolId || opts?.signal?.aborted) return null;
  const asOfDate = normalizeOptAsOfDate(opts.asOfDate);
  if (typeof opts.breadthProvider === 'function') {
    try {
      return await opts.breadthProvider(poolId, days, { ...opts, asOfDate });
    } catch {
      return null;
    }
  }
  const canonical = canonicalizePoolId(poolId);
  if (!asOfDate && opts._prefetchedBreadth instanceof Map && opts._prefetchedBreadth.has(canonical)) {
    return opts._prefetchedBreadth.get(canonical);
  }
  const key = `py_breadth::${canonical}::${days}::${asOfDate || 'latest'}`;
  const timeoutMs =
    canonical === 'cn_all' ? 60000 : canonical === 'sh' || canonical === 'iwm' ? 35000 : 20000;
  return pythonBreadthCache.singleflight(
    key,
    5 * 60 * 1000,
    async () => {
      const res = await runWithPyBreadthSlot(() => invokePythonBreadthTemperature(poolId, days, timeoutMs, asOfDate));
      return res || { ok: false, basis: 'insufficient' };
    },
    { force: Boolean(opts.force), negTtlMs: 30000 }
  );
}

async function invokePythonMarketStress(market = 'CN', days = 420, timeoutMs = 25000, asOfDate = null) {
  const pyBin = resolvePythonBin();
  if (!pyBin) return null;
  const dataDir = getQuantDataDir();
  const normMkt = normalizeMarket(market);
  const env = {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}` : ENGINE_ROOT,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };

  // Route through unified multi-slot warm daemon first
  try {
    const { trySendWarmRequest } = require('./quant-worker-client.cjs');
    const warmFrame = await trySendWarmRequest(
      'market-stress',
      { dataDir, market: normMkt, days: Number(days) || 420, ...(asOfDate ? { asOfDate } : {}) },
      { executable: pyBin, cwd: ENGINE_ROOT, env, timeoutMs }
    );
    if (warmFrame?.data && warmFrame.data.ok) {
      return warmFrame.data;
    }
  } catch {
    // fall through to one-shot CLI
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };

    const args = ['-B', '-m', 'quant_engine', 'market-stress', '--market', normMkt, '--days', String(days), '--data-dir', dataDir];
    if (asOfDate) args.push('--as-of', asOfDate);

    let child;
    try {
      child = spawn(
        pyBin,
        args,
        { cwd: ENGINE_ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    } catch {
      return finish(null);
    }

    const chunks = [];
    let bytes = 0;
    timer = setTimeout(() => {
      try {
        if (IS_WIN && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref?.();
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (c) => {
      bytes += c.length;
      if (bytes <= 8 * 1024 * 1024) chunks.push(c);
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) return finish(null);
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        const lastLine = text.split(/\r?\n/).filter(Boolean).at(-1) || '';
        const parsed = JSON.parse(lastLine);
        if (parsed && parsed.ok) return finish(parsed);
      } catch {
        // ignore parse failure
      }
      finish(null);
    });
  });
}

async function fetchMarketStressEvidences(market = 'CN', days = 420, opts = {}) {
  if (opts?.signal?.aborted) return new Map();
  const mkt = normalizeMarket(market);
  const asOfDate = normalizeOptAsOfDate(opts.asOfDate);
  if (typeof opts.stressEvidencesProvider === 'function') {
    try {
      const provided = await opts.stressEvidencesProvider(mkt, days, { ...opts, asOfDate });
      if (provided instanceof Map) return provided;
      if (provided && Array.isArray(provided.series)) {
        const m = new Map();
        if (provided.maxIvDate) m.maxIvDate = String(provided.maxIvDate).slice(0, 10);
        for (const item of provided.series) {
          if (item && item.date && Array.isArray(item.evidences)) {
            m.set(String(item.date).slice(0, 10), item.evidences);
          }
        }
        return m;
      }
      return new Map();
    } catch {
      return new Map();
    }
  }
  const key = `py_stress::${mkt}::${days}::${asOfDate || 'latest'}`;
  return marketStressCache.singleflight(
    key,
    10 * 60 * 1000,
    async () => {
      const res = await invokePythonMarketStress(mkt, days, mkt === 'CN' ? 28000 : 12000, asOfDate);
      const map = new Map();
      if (res && res.ok) {
        if (res.maxIvDate) map.maxIvDate = String(res.maxIvDate).slice(0, 10);
        if (Array.isArray(res.series)) {
          for (const item of res.series) {
            if (item && item.date && Array.isArray(item.evidences)) {
              map.set(String(item.date).slice(0, 10), item.evidences);
            }
          }
        }
      }
      return map;
    },
    { force: Boolean(opts.force), negTtlMs: 30000 }
  );
}

// ----------------------------------------------------------------------------
// 6. 整体市场温度核心公式 v2（正交三维 T = 0.45P + 0.35B + 0.20F + 纯因果确认）
// ----------------------------------------------------------------------------

const BASIS_LABELS = {
  historical_constituents: '历史成分广度',
  current_roster_breadth: '现行名册广度',
  partial_breadth: '部分因子（P+B，F 待补）',
  partial_flow: '部分因子（P+F，B 待补）',
  intraday_live: '盘中实时三因子',
  price_proxy: '价格代理（B/F 待补）',
  constituent_breadth: '成分股广度',
  index_structure: '指数结构',
};

function getBasisLabel(basis) {
  return BASIS_LABELS[basis] || '价格代理（B/F 待补）';
}

function sampleStd(arr, startIdx, endIdx) {
  let count = 0;
  let sum = 0;
  for (let k = startIdx; k <= endIdx; k++) {
    const v = arr[k];
    if (Number.isFinite(v)) {
      sum += v;
      count += 1;
    }
  }
  if (count < 2) return 0;
  const mu = sum / count;
  let sq = 0;
  for (let k = startIdx; k <= endIdx; k++) {
    const v = arr[k];
    if (Number.isFinite(v)) {
      const d = v - mu;
      sq += d * d;
    }
  }
  return Math.sqrt(sq / (count - 1));
}

function computeCausalVolumeRatios(cleanBars) {
  const n = cleanBars.length;
  const volRatios = new Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    const b = cleanBars[i];
    let vr = 1;
    if (b.amt > 0) {
      let sum = 0;
      let cnt = 0;
      for (let k = Math.max(0, i - 19); k <= i; k++) {
        if (cleanBars[k].amt > 0) {
          sum += cleanBars[k].amt;
          cnt += 1;
        }
      }
      if (cnt > 0 && sum > 0) vr = b.amt / (sum / cnt);
    } else if (b.vol > 0) {
      let sum = 0;
      let cnt = 0;
      for (let k = Math.max(0, i - 19); k <= i; k++) {
        if (cleanBars[k].vol > 0) {
          sum += cleanBars[k].vol;
          cnt += 1;
        }
      }
      if (cnt > 0 && sum > 0) vr = b.vol / (sum / cnt);
    }
    volRatios[i] = round2(vr);
  }
  return volRatios;
}

/**
 * 纯因果指数价格强度序列 P ∈ [0, 100]（严格对齐 temperature_replay.py）：
 * - r20[i] = ln(C[i] / C[i-20])
 * - std20[i] / std60[i] 为日对数收益样本标准差 (ddof=1)
 * - sigma[i] = max(std20[i], std60[i]) * sqrt(annualizeFactor)（日K=252 / 周K=52）
 * - z = ln(C[i] / MA60[i]) / (std60[i] * sqrt(20))；A_p = 50 + 50 * clamp(z, -1, 1)
 * - Q(r20[i]) 严格仅用 [max(20, i-252), i-1] 前序观测（严禁包含 i 及未来！）
 * - P[i] = round2(clamp((A_p + Q(r20)) / 2, 0, 100))
 */
function computePriceStrengthSeries(bars, opts = {}) {
  const cleanBars = normalizeBars(bars);
  const n = cleanBars.length;
  if (!n) return [];

  const annualizeFactor = opts.tf === 'week' ? 52 : 252;
  const sqrtAnn = Math.sqrt(annualizeFactor);
  const sqrt20 = Math.sqrt(20);
  const closes = cleanBars.map((b) => b.close);
  const ma20 = computeRollingSMA(closes, 20);
  const ma60 = computeRollingSMA(closes, 60);
  const volRatios = computeCausalVolumeRatios(cleanBars);

  const logRet = new Array(n).fill(null);
  const r20 = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i >= 1 && closes[i - 1] > 0 && closes[i] > 0) {
      logRet[i] = Math.log(closes[i] / closes[i - 1]);
    }
    if (i >= 20 && closes[i - 20] > 0 && closes[i] > 0) {
      r20[i] = Math.log(closes[i] / closes[i - 20]);
    }
  }

  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = closes[i];
    const hasWarmup = i >= 20;
    const std20 = hasWarmup ? sampleStd(logRet, Math.max(1, i - 19), i) : 0;
    const std60 = hasWarmup ? sampleStd(logRet, Math.max(1, i - 59), i) : 0;
    const rawSigma = hasWarmup ? Math.max(std20, std60) * sqrtAnn : null;
    const sigma = rawSigma !== null && Number.isFinite(rawSigma) ? rawSigma : null;

    const z = hasWarmup && std60 > 1e-12 && ma60[i] > 0 ? Math.log(c / ma60[i]) / (std60 * sqrt20) : 0;
    const aP = hasWarmup ? 50 + 50 * clamp(z, -1, 1) : 50;

    let qR20 = 50;
    if (i >= 21 && r20[i] !== null) {
      const qStart = Math.max(20, i - 252);
      const qEnd = i - 1;
      let less = 0;
      let equal = 0;
      let m = 0;
      const cur = r20[i];
      for (let k = qStart; k <= qEnd; k++) {
        const v = r20[k];
        if (v === null) continue;
        m += 1;
        if (v < cur) less += 1;
        else if (v === cur) equal += 1;
      }
      if (m > 0) {
        qR20 = (100 * (less + 0.5 * equal)) / m;
      }
    }

    const pScore = round2(clamp((aP + qR20) / 2, 0, 100));

    const c5 = closes[Math.max(0, i - 5)];
    const ret5d = c5 > 0 ? ((c - c5) / c5) * 100 : 0;
    const prevMa20_5 = ma20[Math.max(0, i - 5)];
    const slope20Pct = prevMa20_5 > 0 ? ((ma20[i] - prevMa20_5) / prevMa20_5) * 100 : 0;
    const avgVr3 = mean(volRatios.slice(Math.max(0, i - 2), i + 1));
    const volDryDowntrend = c < ma20[i] && slope20Pct <= 0 && avgVr3 < 0.82 && ret5d <= -1.5;

    out[i] = {
      date: cleanBars[i].date,
      close: c,
      pScore,
      aP: round2(aP),
      qR20: round2(qR20),
      r20: r20[i],
      std20,
      std60,
      sigma,
      sigmaPct: sigma !== null ? round2(sigma * 100) : null,
      ma20: ma20[i],
      ma60: ma60[i],
      volRatio20d: volRatios[i],
      volDryDowntrend,
    };
  }
  return out;
}

/**
 * 旧口径 A · 成分股广度单日温度公式（保留导出兼容既有单测）：
 * T_mkt^(A) = 0.30*B20 + 0.20*B60 + 0.20*M20_pct + 0.15*R_med + 0.15*V_breadth
 */
function computeConstituentBreadthTemperature({
  b20Pct,
  b60Pct,
  m20Pct,
  medianDailyRetPct = 0,
  volBreadthScore = 50,
}) {
  const b20 = clamp(Number(b20Pct), 0, 100);
  const b60 = clamp(Number(b60Pct), 0, 100);
  const m20 = clamp(Number(m20Pct), 0, 100);
  const rMed = clamp(50 + Number(medianDailyRetPct || 0) * 16, 0, 100);
  const vBreadth = clamp(Number(volBreadthScore), 0, 100);
  const raw = 0.3 * b20 + 0.2 * b60 + 0.2 * m20 + 0.15 * rMed + 0.15 * vBreadth;
  return round2(clamp(raw, 0, 100));
}

/**
 * 旧口径 B · 指数多维量价结构温度逐日序列（保留供旧模型 v1 对比与回归测试）：
 * T_mkt^(B) = 0.35*S_ma + 0.25*P_60/120 + 0.25*D_mom+med + 0.15*V_pulse
 */
function computeIndexStructureTemperatureSeries(bars, opts = {}) {
  const cleanBars = normalizeBars(bars);
  if (!cleanBars.length) return [];

  const n = cleanBars.length;
  const closes = cleanBars.map((b) => b.close);
  const ma5 = computeRollingSMA(closes, 5);
  const ma20 = computeRollingSMA(closes, 20);
  const ma60 = computeRollingSMA(closes, 60);
  const ma120 = computeRollingSMA(closes, 120);
  const volRatios = computeCausalVolumeRatios(cleanBars);

  // 预计算 10/20 日动量用于 250 日滚动分位
  const rawMom = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const c10 = closes[Math.max(0, i - 10)];
    const c20 = closes[Math.max(0, i - 20)];
    const r10 = c10 > 0 ? ((closes[i] - c10) / c10) * 100 : 0;
    const r20 = c20 > 0 ? ((closes[i] - c20) / c20) * 100 : 0;
    rawMom[i] = 0.45 * r10 + 0.55 * r20;
  }

  const dailyBreadthMap = opts.dailyBreadthMap instanceof Map ? opts.dailyBreadthMap : new Map();
  const temps = new Array(n).fill(50);
  const volDryFlags = new Array(n).fill(false);

  for (let i = 0; i < n; i++) {
    const b = cleanBars[i];
    const c = b.close;

    const s5 = ma5[i] > 0 ? clamp(50 + ((c - ma5[i]) / ma5[i]) * 100 * 12, 0, 100) : 50;
    const s20 = ma20[i] > 0 ? clamp(50 + ((c - ma20[i]) / ma20[i]) * 100 * 8, 0, 100) : 50;
    const s60 = ma60[i] > 0 ? clamp(50 + ((c - ma60[i]) / ma60[i]) * 100 * 5, 0, 100) : 50;
    const s120 = ma120[i] > 0 ? clamp(50 + ((c - ma120[i]) / ma120[i]) * 100 * 3.5, 0, 100) : 50;

    let alignCount = 0;
    if (ma5[i] >= ma20[i]) alignCount += 1;
    if (ma20[i] >= ma60[i]) alignCount += 1;
    if (ma60[i] >= ma120[i]) alignCount += 1;
    const alignScore = 15 + (alignCount / 3) * 70;

    const prevMa20 = ma20[Math.max(0, i - 5)];
    const slope20Pct = prevMa20 > 0 ? ((ma20[i] - prevMa20) / prevMa20) * 100 : 0;
    const slopeScore = clamp(50 + slope20Pct * 20, 0, 100);
    const sMa = 0.2 * s5 + 0.3 * s20 + 0.2 * s60 + 0.1 * s120 + 0.1 * alignScore + 0.1 * slopeScore;

    let hi60 = -Infinity;
    let lo60 = Infinity;
    for (let k = Math.max(0, i - 59); k <= i; k++) {
      if (cleanBars[k].high > hi60) hi60 = cleanBars[k].high;
      if (cleanBars[k].low < lo60) lo60 = cleanBars[k].low;
    }
    let hi120 = hi60;
    let lo120 = lo60;
    for (let k = Math.max(0, i - 119); k < Math.max(0, i - 59); k++) {
      if (cleanBars[k].high > hi120) hi120 = cleanBars[k].high;
      if (cleanBars[k].low < lo120) lo120 = cleanBars[k].low;
    }
    const pos60 = hi60 > lo60 ? clamp(((c - lo60) / (hi60 - lo60)) * 100, 0, 100) : 50;
    const pos120 = hi120 > lo120 ? clamp(((c - lo120) / (hi120 - lo120)) * 100, 0, 100) : 50;
    const p60120 = 0.6 * pos60 + 0.4 * pos120;

    const winStart = Math.max(0, i - 249);
    const winLen = i - winStart + 1;
    let momPctRank = 50;
    if (winLen >= 20) {
      let leCnt = 0;
      for (let k = winStart; k <= i; k++) {
        if (rawMom[k] <= rawMom[i]) leCnt += 1;
      }
      momPctRank = (leCnt / winLen) * 100;
    } else {
      momPctRank = clamp(50 + rawMom[i] * 4.5, 0, 100);
    }
    const momAbs = clamp(50 + rawMom[i] * 4.5, 0, 100);
    let dMomMed = 0.65 * momPctRank + 0.35 * momAbs;

    const breadthCalib = dailyBreadthMap.get(b.date);
    if (breadthCalib && Number.isFinite(Number(breadthCalib.medianPct))) {
      const rMed = clamp(50 + Number(breadthCalib.medianPct) * 16, 0, 100);
      const redPart = Number.isFinite(Number(breadthCalib.redRatePct))
        ? clamp(Number(breadthCalib.redRatePct), 0, 100)
        : null;
      const calibScore = redPart != null ? 0.65 * rMed + 0.35 * redPart : rMed;
      dMomMed = 0.5 * dMomMed + 0.5 * calibScore;
    }

    const vr = volRatios[i];
    const hasVol = b.amt > 0 || b.vol > 0;
    let vPulse = 50;
    if (hasVol) {
      if (b.pct > 0.15) {
        vPulse = clamp(50 + Math.min(35, (vr - 0.85) * 32) + Math.min(18, b.pct * 6), 0, 100);
      } else if (b.pct < -0.15) {
        if (vr < 0.85) {
          vPulse = clamp(42 - (0.9 - vr) * 35 + Math.max(-18, b.pct * 6), 0, 100);
        } else {
          vPulse = clamp(45 - Math.min(30, (vr - 0.85) * 28) + Math.max(-20, b.pct * 6), 0, 100);
        }
      } else {
        vPulse = clamp(50 + (vr - 1) * 18, 20, 80);
      }
    }

    const tempVal = clamp(0.35 * sMa + 0.25 * p60120 + 0.25 * dMomMed + 0.15 * vPulse, 0, 100);
    temps[i] = round2(tempVal);

    const c5 = closes[Math.max(0, i - 5)];
    const ret5d = c5 > 0 ? ((c - c5) / c5) * 100 : 0;
    const avgVr3 = mean(volRatios.slice(Math.max(0, i - 2), i + 1));
    volDryFlags[i] = c < ma20[i] && slope20Pct <= 0 && avgVr3 < 0.82 && ret5d <= -1.5;
  }

  return annotateTemperatureSeries(cleanBars, temps, {
    ma20,
    volRatios,
    volDryFlags,
    rowBasis: new Array(n).fill('index_structure'),
    externalCoolingByDate: opts.externalCoolingByDate,
  });
}

/**
 * 100% 纯因果温度序列标注（零未来函数、零数组总长度依赖、口径切换日自动重置）：
 * - 彻底删除 isLocalMin / isLocalMax 未来窗口及 ice / hot 事后极值气泡！
 * - 彻底删除依赖数组总长度的 i === n - 1 判定！
 * - 口径切换日：basisSwitched = true，tempDelta = null，EMA5 初值重置为当日 T，连续确认段起点 segStart = i；
 * - marker 仅允许 'warm_confirm' | 'cool_confirm' | null；
 * - 每行输出实时纯因果分区标签 tempZone ('hot' | 'cold' | 'neutral') 与 tempZoneLabel。
 */
function annotateTemperatureSeries(bars, rawTemps, opts = {}) {
  const n = bars.length;
  if (!n) return [];
  const temps = rawTemps.map((t) => round2(clamp(Number(t), 0, 100)));
  const closes = bars.map((b) => b.close);
  const ma20 = opts.ma20 || computeRollingSMA(closes, 20);
  const volDryFlags = opts.volDryFlags || new Array(n).fill(false);
  const volRatios = opts.volRatios || new Array(n).fill(1);
  const externalCoolingByDate = opts.externalCoolingByDate instanceof Map ? opts.externalCoolingByDate : new Map();

  const defaultBasis = opts.basis || 'price_proxy';
  const rowBasis = Array.isArray(opts.rowBasis) && opts.rowBasis.length === n ? opts.rowBasis : new Array(n).fill(defaultBasis);
  const rowBasisLabels =
    Array.isArray(opts.rowBasisLabels) && opts.rowBasisLabels.length === n
      ? opts.rowBasisLabels
      : rowBasis.map((b) => getBasisLabel(b));

  const pScores = Array.isArray(opts.pScores) ? opts.pScores : null;
  const bScores = Array.isArray(opts.bScores) ? opts.bScores : null;
  const fScores = Array.isArray(opts.fScores) ? opts.fScores : null;
  const contribPs = Array.isArray(opts.contribPs) ? opts.contribPs : null;
  const contribBs = Array.isArray(opts.contribBs) ? opts.contribBs : null;
  const contribFs = Array.isArray(opts.contribFs) ? opts.contribFs : null;
  const sigmas = Array.isArray(opts.sigmas) ? opts.sigmas : null;

  const ema5RawArr = new Array(n).fill(0);
  const ema5Arr = new Array(n).fill(0);
  const warmFlags = new Array(n).fill(false);
  const coolFlags = new Array(n).fill(false);
  const lastMarkerIdx = { warm_confirm: -99, cool_confirm: -99 };
  const alpha = 1 / 3;

  let segStart = 0;
  const out = new Array(n);

  for (let i = 0; i < n; i++) {
    const t = temps[i];
    const basis = rowBasis[i];
    const basisLabel = rowBasisLabels[i];
    const isSegStart = i === 0 || rowBasis[i] !== rowBasis[i - 1];
    const basisSwitched = i > 0 && rowBasis[i] !== rowBasis[i - 1];

    let tempDelta;
    if (isSegStart) {
      segStart = i;
      ema5RawArr[i] = t;
      tempDelta = i > 0 ? null : 0;
      lastMarkerIdx.warm_confirm = -99;
      lastMarkerIdx.cool_confirm = -99;
    } else {
      ema5RawArr[i] = t * alpha + ema5RawArr[i - 1] * (1 - alpha);
      tempDelta = round2(t - temps[i - 1]);
    }
    const e = round2(ema5RawArr[i]);
    ema5Arr[i] = e;

    const segLen = i - segStart + 1;

    let max5 = t;
    for (let k = Math.max(segStart, i - 5); k < i; k++) {
      if (temps[k] > max5) max5 = temps[k];
    }
    const dropFrom5dHigh = round2(max5 - t);

    const extCool = Boolean(externalCoolingByDate.get(bars[i].date));
    const brokeMa20 =
      segLen >= 2 &&
      ma20[i] > 0 &&
      bars[i].close < ma20[i] * 0.992 &&
      (bars[i - 1].close >= ma20[i - 1] * 0.992 || t - temps[i - 1] <= -4);

    const warmConfirm =
      segLen >= 4 &&
      t > e &&
      temps[i - 1] > ema5Arr[i - 1] &&
      t - temps[i - 3] >= 3.5 &&
      !volDryFlags[i];

    const coolConfirm = segLen >= 2 && t < e && (dropFrom5dHigh >= 8 || brokeMa20 || extCool);

    warmFlags[i] = warmConfirm;
    coolFlags[i] = coolConfirm;

    let marker = null;
    let markerLabel = null;
    const prevWarmSameSeg = !isSegStart && warmFlags[i - 1];
    const prevCoolSameSeg = !isSegStart && coolFlags[i - 1];
    if (warmConfirm && !prevWarmSameSeg && i - lastMarkerIdx.warm_confirm >= 5) {
      marker = 'warm_confirm';
      markerLabel = '升温确认';
      lastMarkerIdx.warm_confirm = i;
    } else if (coolConfirm && !prevCoolSameSeg && i - lastMarkerIdx.cool_confirm >= 5) {
      marker = 'cool_confirm';
      markerLabel = '降温确认';
      lastMarkerIdx.cool_confirm = i;
    }

    let state = '↑升温';
    if (warmConfirm) state = '↑升温确认';
    else if (coolConfirm) state = '↓降温确认';
    else if (t >= e) state = '↑升温';
    else state = '↓降温';

    const tempZone = t >= 70 ? 'hot' : t < 30 ? 'cold' : 'neutral';
    const tempZoneLabel = t >= 70 ? '高温区(≥70)' : t < 30 ? '低温区(<30)' : '中性区';

    const pScore = pScores ? pScores[i] : t;
    const bScore = bScores ? bScores[i] : null;
    const fScore = fScores ? fScores[i] : null;
    const contribP = contribPs ? contribPs[i] : round2(pScore - 50);
    const contribB = contribBs ? contribBs[i] : null;
    const contribF = contribFs ? contribFs[i] : null;
    const sigma = sigmas ? sigmas[i] : null;

    out[i] = {
      date: bars[i].date,
      open: bars[i].open,
      high: bars[i].high,
      low: bars[i].low,
      close: bars[i].close,
      vol: bars[i].vol,
      amt: bars[i].amt,
      pct: bars[i].pct,
      temperature: t,
      tempDelta,
      ema5: e,
      state,
      warmConfirm,
      coolConfirm,
      tempDrop5d: dropFrom5dHigh,
      volRatio20d: volRatios[i],
      volDryDowntrend: volDryFlags[i],
      marker,
      markerLabel,
      basis,
      basisLabel,
      basisSwitched,
      pScore,
      bScore,
      fScore,
      contribP,
      contribB,
      contribF,
      tempZone,
      tempZoneLabel,
      sigma,
      sigmaPct: sigma !== null && Number.isFinite(sigma) ? round2(sigma * 100) : null,
    };
  }
  return out;
}

function extractValidPythonBreadthMap(pyRes, expectedPoolId = null, asOfDate = null) {
  const map = new Map();
  if (!pyRes || !pyRes.ok) return map;
  const wantPool = expectedPoolId ? canonicalizePoolId(expectedPoolId) : null;
  const isPitCnAll = pyRes.basis === 'historical_constituents' && canonicalizePoolId(pyRes.poolId) === 'cn_all';
  if (pyRes.basis !== 'current_roster_breadth' && !isPitCnAll) return map;
  if (wantPool) {
    const actualPool = canonicalizePoolId(pyRes.poolId);
    if (!actualPool || actualPool !== wantPool) return map;
  }
  const cutoff = normalizeOptAsOfDate(asOfDate);
  const expectedCount = Number(pyRes.expectedCount || 0);
  const resolvedBasis = isPitCnAll ? 'historical_constituents' : 'current_roster_breadth';
  for (const row of pyRes.series || []) {
    if (!row || !row.date) continue;
    const date = String(row.date).slice(0, 10);
    if (cutoff && date > cutoff) continue;
    const b = parseStrictFinite(row.b);
    const f = parseStrictFinite(row.f);
    const cov = parseStrictFinite(row.coverageRatio);
    const fCov = parseStrictFinite(row.flowCoverageRatio);
    if (
      b === null ||
      f === null ||
      cov === null ||
      cov < MIN_BREADTH_COVERAGE ||
      fCov === null ||
      fCov < MIN_BREADTH_COVERAGE
    ) {
      continue;
    }
    const rowMembers = parseStrictFinite(row.nMembers);
    map.set(date, {
      date,
      basis: resolvedBasis,
      b: round2(clamp(b, 0, 100)),
      f: round2(clamp(f, 0, 100)),
      fRaw: parseStrictFinite(row.fRaw),
      b50Pct: parseStrictFinite(row.b50Pct),
      b200Pct: parseStrictFinite(row.b200Pct),
      nBreadth: parseStrictFinite(row.nBreadth),
      nFlow: parseStrictFinite(row.nFlow),
      nMembers: rowMembers !== null && rowMembers > 0 ? Math.round(rowMembers) : expectedCount > 0 ? Math.round(expectedCount) : null,
      coverageRatio: round4(cov),
      flowCoverageRatio: round4(fCov),
    });
  }
  return map;
}

function extractPartialPythonBreadthMap(pyRes, expectedPoolId = null, asOfDate = null) {
  const map = new Map();
  if (!pyRes || !pyRes.ok || !Array.isArray(pyRes.partialSeries) || !pyRes.partialSeries.length) return map;
  const wantPool = expectedPoolId ? canonicalizePoolId(expectedPoolId) : null;
  if (wantPool) {
    const actualPool = canonicalizePoolId(pyRes.poolId);
    if (!actualPool || actualPool !== wantPool) return map;
  }
  const cutoff = normalizeOptAsOfDate(asOfDate);
  const expectedCount = Number(pyRes.expectedCount || 0);
  const isPitCnAll = pyRes.basis === 'historical_constituents' && canonicalizePoolId(pyRes.poolId) === 'cn_all';
  for (const row of pyRes.partialSeries) {
    if (!row || !row.date) continue;
    const date = String(row.date).slice(0, 10);
    if (cutoff && date > cutoff) continue;
    const b = parseStrictFinite(row.b);
    const f = parseStrictFinite(row.f);
    const cov = parseStrictFinite(row.coverageRatio);
    const fCov = parseStrictFinite(row.flowCoverageRatio);
    const rowMembers = parseStrictFinite(row.nMembers);
    const partialType = row.partialFactor || (b !== null && f === null ? 'breadth_only' : f !== null && b === null ? 'flow_only' : null);
    if (partialType === 'breadth_only' && b !== null && cov !== null && cov >= MIN_BREADTH_COVERAGE) {
      map.set(date, {
        date,
        partialFactor: 'breadth_only',
        isPit: isPitCnAll,
        b: round2(clamp(b, 0, 100)),
        f: null,
        nBreadth: parseStrictFinite(row.nBreadth),
        nFlow: parseStrictFinite(row.nFlow),
        nMembers: rowMembers !== null && rowMembers > 0 ? Math.round(rowMembers) : expectedCount > 0 ? Math.round(expectedCount) : null,
        coverageRatio: round4(cov),
        flowCoverageRatio: fCov !== null ? round4(fCov) : 0,
      });
    } else if (partialType === 'flow_only' && f !== null && fCov !== null && fCov >= MIN_BREADTH_COVERAGE) {
      map.set(date, {
        date,
        partialFactor: 'flow_only',
        isPit: isPitCnAll,
        b: null,
        f: round2(clamp(f, 0, 100)),
        nBreadth: parseStrictFinite(row.nBreadth),
        nFlow: parseStrictFinite(row.nFlow),
        nMembers: rowMembers !== null && rowMembers > 0 ? Math.round(rowMembers) : expectedCount > 0 ? Math.round(expectedCount) : null,
        coverageRatio: cov !== null ? round4(cov) : 0,
        flowCoverageRatio: round4(fCov),
      });
    }
  }
  return map;
}

function lookupWeeklyCausalFactor(factorMap, weekDate, prevWeekDate) {
  if (!(factorMap instanceof Map) || !factorMap.size || !weekDate) return null;
  if (factorMap.has(weekDate)) return factorMap.get(weekDate);
  // Strictly causal: scan backwards at most 4 calendar days within the same weekly bar window
  const baseMs = Date.parse(`${weekDate}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return null;
  for (let delta = 1; delta <= 4; delta++) {
    const cand = new Date(baseMs - delta * 86400000).toISOString().slice(0, 10);
    if (prevWeekDate && cand <= prevWeekDate) break;
    if (factorMap.has(cand)) return factorMap.get(cand);
  }
  return null;
}

function withSoftTimeout(promise, ms, fallbackVal) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackVal), ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

function readCachedIntradaySnapshotSafe(opts = {}) {
  if (opts.intradaySnapshot && typeof opts.intradaySnapshot === 'object') {
    return opts.intradaySnapshot;
  }
  if (typeof opts.breadthProvider === 'function' || typeof opts.fetchKlinesImpl === 'function') {
    return null;
  }
  try {
    const { getIntradayTemperature } = require('./intraday-temperature.cjs');
    return getIntradayTemperature({ wait: false });
  } catch {
    return null;
  }
}

function extractIntradayFactorForPool(intradaySnap, poolId, barDate) {
  if (!intradaySnap || !poolId || !intradaySnap.pools) return null;
  const pool = intradaySnap.pools[poolId];
  if (!pool) return null;
  if (barDate && intradaySnap.day && intradaySnap.day !== barDate) return null;
  if (pool.p != null && pool.b != null && pool.f != null && pool.t != null) {
    return {
      day: intradaySnap.day,
      asOf: pool.asOf || pool.indexAt || intradaySnap.completedAt || null,
      status: pool.status,
      phase: intradaySnap.phase || null,
      temperature: round2(pool.t),
      pScore: round2(pool.p),
      bScore: round2(pool.b),
      fScore: round2(pool.f),
      nBreadth: pool.nBreadth ?? null,
      members: pool.members ?? null,
      amountCoverage: pool.amountCoverage ?? null,
      reason: pool.reason || '',
      stale: false,
    };
  }
  const lv = pool.lastValid;
  if (lv && lv.p != null && lv.b != null && lv.f != null && lv.t != null) {
    return {
      day: intradaySnap.day,
      asOf: lv.at || lv.sourceEnd || null,
      status: pool.status || 'delayed',
      phase: intradaySnap.phase || null,
      temperature: round2(lv.t),
      pScore: round2(lv.p),
      bScore: round2(lv.b),
      fScore: round2(lv.f),
      nBreadth: lv.nBreadth ?? null,
      members: lv.members ?? pool.members ?? null,
      amountCoverage: lv.amountCoverage ?? null,
      reason: pool.reason || '沿用当日最近一次有效盘中估算',
      stale: true,
    };
  }
  return null;
}

function buildDisplayReading({ latest, lastFullFactor, intradayFactor, breadthStatus, breadthError }) {
  if (latest && latest.bScore != null && latest.fScore != null && latest.basis !== 'price_proxy') {
    return {
      mode: 'daily_full',
      date: latest.date,
      temperature: round2(latest.temperature),
      pScore: round2(latest.pScore ?? latest.temperature),
      bScore: round2(latest.bScore),
      fScore: round2(latest.fScore),
      basis: latest.basis,
      basisLabel: latest.basisLabel || getBasisLabel(latest.basis),
      livePriceP: null,
      liveDate: null,
      stale: false,
      breadthStatus: breadthStatus || 'ok',
      breadthError: breadthError || null,
    };
  }
  if (intradayFactor && intradayFactor.pScore != null && intradayFactor.bScore != null && intradayFactor.fScore != null) {
    return {
      mode: 'intraday_live',
      date: intradayFactor.day || latest?.date || null,
      asOf: intradayFactor.asOf || null,
      temperature: intradayFactor.temperature,
      pScore: intradayFactor.pScore,
      bScore: intradayFactor.bScore,
      fScore: intradayFactor.fScore,
      basis: 'intraday_live',
      basisLabel: intradayFactor.stale ? '盘中三因子（缓存）' : '盘中实时三因子',
      livePriceP: latest ? round2(latest.pScore ?? latest.temperature) : null,
      liveDate: latest?.date || null,
      stale: Boolean(intradayFactor.stale),
      breadthStatus: breadthStatus || 'ok',
      breadthError: breadthError || null,
    };
  }
  if (lastFullFactor) {
    return {
      mode: 'last_confirmed_close',
      date: lastFullFactor.date,
      temperature: lastFullFactor.temperature,
      pScore: lastFullFactor.pScore,
      bScore: lastFullFactor.bScore,
      fScore: lastFullFactor.fScore,
      basis: lastFullFactor.basis,
      basisLabel: `最近三因子收盘 (${lastFullFactor.date})`,
      livePriceP: latest ? round2(latest.pScore ?? latest.temperature) : null,
      liveDate: latest?.date || null,
      stale: true,
      breadthStatus: breadthStatus || 'insufficient',
      breadthError: breadthError || null,
    };
  }
  if (latest && (latest.basis === 'partial_breadth' || latest.basis === 'partial_flow')) {
    return {
      mode: 'partial_factor',
      date: latest.date,
      temperature: round2(latest.temperature),
      pScore: round2(latest.pScore ?? latest.temperature),
      bScore: latest.bScore != null ? round2(latest.bScore) : null,
      fScore: latest.fScore != null ? round2(latest.fScore) : null,
      basis: latest.basis,
      basisLabel: latest.basisLabel || getBasisLabel(latest.basis),
      livePriceP: null,
      liveDate: null,
      stale: false,
      breadthStatus: breadthStatus || 'partial',
      breadthError: breadthError || null,
    };
  }
  return {
    mode: 'price_proxy',
    date: latest?.date || null,
    temperature: latest ? round2(latest.temperature) : null,
    pScore: latest ? round2(latest.pScore ?? latest.temperature) : null,
    bScore: null,
    fScore: null,
    basis: 'price_proxy',
    basisLabel: breadthStatus === 'timeout' ? '广度查询超时（暂以 P 代理）' : getBasisLabel('price_proxy'),
    livePriceP: null,
    liveDate: null,
    stale: false,
    breadthStatus: breadthStatus || 'insufficient',
    breadthError: breadthError || null,
  };
}

/**
 * 正交三维温度自适应引擎 v2（零混接、零未来函数、零幸存者偏差、诚实降级）：
 * - hs300 与 zz500（且非周K / !forceStructureBasis）加载各自历史成分广度档案，固化分界日 HISTORICAL_CUTOFF_DATE='2026-11-20'：
 *   * date <= cutoffDate：仅从历史成分广度档案读取（coverage >= 0.85 && flow_coverage >= 0.85 && 无时间警告），
 *     有效标 historical_constituents，缺档/截短/警告日一律诚实降级 price_proxy，绝不拿现行名册回填历史！
 *   * date > cutoffDate：调用本地成分广度模块续接，poolId 匹配且双覆盖 >= 0.85 时标 current_roster_breadth，否则 price_proxy。
 * - cn_all：当本地全 A 具备含退市股的逐日可交易生命周期（list_date/delist_date）时，Python 返回 historical_constituents（无幸存者偏差），全期有效；否则仅在 cutoffDate 之后按现行名册启用。
 * - zz1000 / spx 等暂无历史成分周档的宽基：严禁拿现行名册回填历史，仅 date > cutoffDate 启用 current_roster_breadth，此前一律诚实标 price_proxy。
 */
async function computeIndexTemperatureAdaptive(def, bars, opts = {}) {
  const cleanBars = normalizeBars(bars);
  if (!cleanBars.length) {
    return {
      basis: 'price_proxy',
      basisLabel: getBasisLabel('price_proxy'),
      coverage: null,
      annotated: [],
    };
  }

  const tf = opts.tf === 'week' ? 'week' : 'day';
  const usePriceProxyOnly = Boolean(opts.forceStructureBasis);
  const priceSeries = computePriceStrengthSeries(cleanBars, { tf });
  const n = cleanBars.length;

  const hasHistoricalCsvArchive = def.id === 'hs300' || def.id === 'zz500';
  const customCutoff =
    typeof opts.historicalCutoffDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.historicalCutoffDate.trim())
      ? opts.historicalCutoffDate.trim()
      : null;
  const cutoffDate = customCutoff || HISTORICAL_CUTOFF_DATE;

  const asOfDate = normalizeOptAsOfDate(opts.asOfDate);
  let histCsv = null;
  let pyRes = null;
  let pyMap = new Map();
  let partialMap = new Map();
  let poolCoverage = null;

  if (!usePriceProxyOnly) {
    if (hasHistoricalCsvArchive) histCsv = loadHistoricalIndexBreadth(def.id, opts);
    if (def.syncPoolId) {
      const afterCutoffCount = cleanBars.filter((b) => b.date > cutoffDate).length;
      const reqDays =
        tf === 'week'
          ? def.id === 'cn_all'
            ? Math.min(1500, Math.max(400, cleanBars.length * 5 + 30))
            : afterCutoffCount > 0
            ? Math.min(1500, Math.max(60, afterCutoffCount * 5 + 30))
            : !hasHistoricalCsvArchive && typeof opts.breadthProvider === 'function'
            ? Math.min(1500, Math.max(260, cleanBars.length * 5))
            : 0
          : def.id === 'cn_all'
          ? Math.max(400, cleanBars.length)
          : afterCutoffCount > 0
          ? Math.max(60, afterCutoffCount + 25)
          : !hasHistoricalCsvArchive && typeof opts.breadthProvider === 'function'
          ? Math.max(260, cleanBars.length)
          : 0;
      if (reqDays > 0) {
        pyRes = await fetchPoolBreadthTemperature(def.syncPoolId, reqDays, { ...opts, asOfDate });
        pyMap = extractValidPythonBreadthMap(pyRes, def.syncPoolId, asOfDate);
        partialMap = extractPartialPythonBreadthMap(pyRes, def.syncPoolId, asOfDate);
        const lastDate = cleanBars.at(-1).date;
        if (!asOfDate && tf === 'day' && def.market === 'CN' && opts.verifiedCloseDate === lastDate && !pyMap.has(lastDate)) {
          // A dated read bypasses the live in-memory panel, which can still be on the previous ingest.
          const dated = await fetchPoolBreadthTemperature(def.syncPoolId, reqDays, { ...opts, asOfDate: lastDate });
          const datedMap = extractValidPythonBreadthMap(dated, def.syncPoolId, lastDate);
          if (datedMap.has(lastDate)) {
            pyRes = dated;
            pyMap = datedMap;
            partialMap = extractPartialPythonBreadthMap(dated, def.syncPoolId, lastDate);
          }
        }
      }
    }
  }

  const pyPoolMatches =
    !def.syncPoolId || (pyRes?.poolId && canonicalizePoolId(pyRes.poolId) === canonicalizePoolId(def.syncPoolId));
  if (pyRes && pyRes.ok && pyPoolMatches && Number(pyRes.expectedCount) > 0) {
    const covered = Number(pyRes.coveredCount || 0);
    const expected = Number(pyRes.expectedCount || 0);
    const ratio = round4(Number(pyRes.coverageRatio ?? (expected > 0 ? covered / expected : 0)));
    poolCoverage = { covered, expected, ratio };
  }

  const temps = new Array(n);
  const rowBasis = new Array(n);
  const rowBasisLabels = new Array(n);
  const pScores = new Array(n);
  const bScores = new Array(n);
  const fScores = new Array(n);
  const contribPs = new Array(n);
  const contribBs = new Array(n);
  const contribFs = new Array(n);
  const sigmas = new Array(n);
  const rowCoverages = new Array(n).fill(null);

  for (let i = 0; i < n; i++) {
    const date = cleanBars[i].date;
    const p = priceSeries[i].pScore;
    pScores[i] = p;
    sigmas[i] = priceSeries[i].sigma;

    let hitBasis = 'price_proxy';
    let bVal = null;
    let fVal = null;
    let rowCov = null;

    if (!usePriceProxyOnly) {
      const prevBarDate = i > 0 ? cleanBars[i - 1].date : null;
      const getRow = (m) => (tf === 'week' ? lookupWeeklyCausalFactor(m, date, prevBarDate) : m.get(date));
      if (hasHistoricalCsvArchive) {
        if (date <= cutoffDate) {
          const hRow = histCsv?.available ? getRow(histCsv.byDate) : null;
          if (hRow) {
            hitBasis = 'historical_constituents';
            bVal = hRow.b;
            fVal = hRow.f;
            rowCov = {
              covered: hRow.nBreadth ?? Math.round(hRow.coverageRatio * hRow.nMembers),
              expected: hRow.nMembers,
              ratio: hRow.coverageRatio,
            };
          } else {
            const rawRow = histCsv?.available ? getRow(histCsv.allByDate) : null;
            if (rawRow && rawRow.nMembers > 0) {
              rowCov = {
                covered: rawRow.nBreadth ?? Math.round(rawRow.coverageRatio * rawRow.nMembers),
                expected: rawRow.nMembers,
                ratio: rawRow.coverageRatio,
              };
            }
          }
        } else {
          const pRow = getRow(pyMap);
          if (pRow) {
            hitBasis = 'current_roster_breadth';
            bVal = pRow.b;
            fVal = pRow.f;
            rowCov = {
              covered: pRow.nBreadth ?? poolCoverage?.covered ?? 0,
              expected: pRow.nMembers ?? poolCoverage?.expected ?? (def.id === 'zz500' ? 500 : 300),
              ratio: pRow.coverageRatio,
            };
          } else {
            const partRow = getRow(partialMap);
            if (partRow) {
              hitBasis = partRow.partialFactor === 'breadth_only' ? 'partial_breadth' : 'partial_flow';
              bVal = partRow.b;
              fVal = partRow.f;
              rowCov = {
                covered: (partRow.partialFactor === 'breadth_only' ? partRow.nBreadth : partRow.nFlow) ?? poolCoverage?.covered ?? 0,
                expected: partRow.nMembers ?? poolCoverage?.expected ?? (def.id === 'zz500' ? 500 : 300),
                ratio: partRow.partialFactor === 'breadth_only' ? partRow.coverageRatio : partRow.flowCoverageRatio,
              };
            }
          }
        }
      } else {
        const pRow = getRow(pyMap);
        // 无历史成分档案的现行名册严格仅用于 cutoffDate 之后，绝不回填历史引入幸存者偏差；
        // 仅全 A 无幸存者偏差逐日生命周期（historical_constituents）允许全历史区间直接生效。
        if (pRow && (pRow.basis === 'historical_constituents' || date > cutoffDate)) {
          hitBasis = pRow.basis || 'current_roster_breadth';
          bVal = pRow.b;
          fVal = pRow.f;
          rowCov = {
            covered: pRow.nBreadth ?? poolCoverage?.covered ?? 0,
            expected: pRow.nMembers ?? poolCoverage?.expected ?? 0,
            ratio: pRow.coverageRatio,
          };
        } else {
          const partRow = getRow(partialMap);
          if (partRow && (partRow.isPit || date > cutoffDate)) {
            hitBasis = partRow.partialFactor === 'breadth_only' ? 'partial_breadth' : 'partial_flow';
            bVal = partRow.b;
            fVal = partRow.f;
            rowCov = {
              covered: (partRow.partialFactor === 'breadth_only' ? partRow.nBreadth : partRow.nFlow) ?? poolCoverage?.covered ?? 0,
              expected: partRow.nMembers ?? poolCoverage?.expected ?? 0,
              ratio: partRow.partialFactor === 'breadth_only' ? partRow.coverageRatio : partRow.flowCoverageRatio,
            };
          }
        }
      }
    }

    rowBasis[i] = hitBasis;
    rowBasisLabels[i] = getBasisLabel(hitBasis);
    rowCoverages[i] = rowCov;

    if (bVal !== null && fVal !== null) {
      bScores[i] = bVal;
      fScores[i] = fVal;
      temps[i] = round2(clamp(0.45 * p + 0.35 * bVal + 0.2 * fVal, 0, 100));
      contribPs[i] = round2(0.45 * (p - 50));
      contribBs[i] = round2(0.35 * (bVal - 50));
      contribFs[i] = round2(0.2 * (fVal - 50));
    } else if (bVal !== null && hitBasis === 'partial_breadth') {
      bScores[i] = bVal;
      fScores[i] = null;
      temps[i] = round2(clamp((0.45 * p + 0.35 * bVal) / 0.8, 0, 100));
      contribPs[i] = round2((0.45 / 0.8) * (p - 50));
      contribBs[i] = round2((0.35 / 0.8) * (bVal - 50));
      contribFs[i] = null;
    } else if (fVal !== null && hitBasis === 'partial_flow') {
      bScores[i] = null;
      fScores[i] = fVal;
      temps[i] = round2(clamp((0.45 * p + 0.2 * fVal) / 0.65, 0, 100));
      contribPs[i] = round2((0.45 / 0.65) * (p - 50));
      contribBs[i] = null;
      contribFs[i] = round2((0.2 / 0.65) * (fVal - 50));
    } else {
      bScores[i] = null;
      fScores[i] = null;
      temps[i] = p;
      contribPs[i] = round2(p - 50);
      contribBs[i] = null;
      contribFs[i] = null;
    }
  }

  const annotated = annotateTemperatureSeries(cleanBars, temps, {
    ma20: priceSeries.map((x) => x.ma20),
    volRatios: priceSeries.map((x) => x.volRatio20d),
    volDryFlags: priceSeries.map((x) => x.volDryDowntrend),
    rowBasis,
    rowBasisLabels,
    pScores,
    bScores,
    fScores,
    contribPs,
    contribBs,
    contribFs,
    sigmas,
    externalCoolingByDate: opts.externalCoolingByDate,
  });

  const lastIdx = n - 1;
  const lastBasis = rowBasis[lastIdx];
  const lastBasisLabel = rowBasisLabels[lastIdx];
  const coverage = rowCoverages[lastIdx] || poolCoverage || null;
  const lastFullFactorIndex = rowBasis.findLastIndex(
    (basis, idx) =>
      basis !== 'price_proxy' &&
      basis !== 'partial_breadth' &&
      basis !== 'partial_flow' &&
      bScores[idx] !== null &&
      fScores[idx] !== null
  );
  const lastFullRow = lastFullFactorIndex >= 0 ? annotated[lastFullFactorIndex] : null;
  const lastFullFactor = lastFullRow
    ? {
        date: lastFullRow.date,
        temperature: round2(lastFullRow.temperature),
        pScore: round2(lastFullRow.pScore ?? lastFullRow.temperature),
        bScore: round2(lastFullRow.bScore),
        fScore: round2(lastFullRow.fScore),
        contribP: round2(lastFullRow.contribP ?? 0),
        contribB: round2(lastFullRow.contribB ?? 0),
        contribF: round2(lastFullRow.contribF ?? 0),
        basis: lastFullRow.basis,
        basisLabel: lastFullRow.basisLabel,
        tempZone: lastFullRow.tempZone,
        tempZoneLabel: lastFullRow.tempZoneLabel,
        state: lastFullRow.state,
        coverage: rowCoverages[lastFullFactorIndex] || null,
      }
    : null;
  const breadthStatus =
    lastBasis !== 'price_proxy' && lastBasis !== 'partial_breadth' && lastBasis !== 'partial_flow'
      ? 'ok'
      : lastBasis === 'partial_breadth' || lastBasis === 'partial_flow'
      ? 'partial'
      : pyRes?.timedOut
      ? 'timeout'
      : pyRes && pyRes.ok === false
      ? 'unavailable'
      : 'insufficient';
  const breadthError = pyRes?.timedOut ? '广度引擎计算超时' : pyRes && pyRes.ok === false ? pyRes.error || null : null;

  return {
    basis: lastBasis,
    basisLabel: lastBasisLabel,
    coverage,
    factorCoverage: rowCoverages[lastIdx],
    factorAsOfDate: cleanBars[lastFullFactorIndex]?.date ?? null,
    lastFullFactor,
    breadthStatus,
    breadthError,
    rosterCoverage: poolCoverage,
    annotated,
  };
}

// ----------------------------------------------------------------------------
// 7. A 股短线情绪温度 S（v2 四维经验分位 + 接力硬开关解耦）与二元生态背离诊断
// ----------------------------------------------------------------------------

function extractShortTermRawMetrics(row = {}) {
  const yestZt = round2OrNull(row.yestZtMedianPct ?? row.yestZtPremiumPct);
  const yestLb = round2OrNull(row.yestLianbanMedianPct ?? row.yestLianbanPremiumPct);
  const promo3Plus = round2OrNull(row.promo3PlusPct);
  const promo2to3 = round2OrNull(row.promo2to3Pct);
  const promoOverall = round2OrNull(row.promoOverallPct);
  const capRed = round2OrNull(row.capacityRedRatePct);
  const ztCount = round2OrNull(row.ztCount);
  const dtCount = round2OrNull(row.dtCount);
  const totalTradable = Number(row.totalTradableCount || row.coveredCount || row.totalCount || 5000);
  const denom = Number.isFinite(totalTradable) && totalTradable > 0 ? totalTradable : 5000;
  const ztRatioPct =
    round2OrNull(row.ztRatioPct) ?? (ztCount != null ? (Math.max(0, ztCount) / denom) * 100 : null);
  const dtRatioPct =
    round2OrNull(row.dtRatioPct) ?? (dtCount != null ? (Math.max(0, dtCount) / denom) * 100 : null);
  const redRatePct = round2OrNull(row.redRatePct);
  const maxBoard = round2OrNull(row.maxBoard);
  const lianbanCount = round2OrNull(row.lianbanCount);

  let rawPrem = null;
  if (yestZt != null && yestLb != null) rawPrem = 0.6 * yestZt + 0.4 * yestLb;
  else if (yestZt != null) rawPrem = yestZt;
  else if (yestLb != null) rawPrem = yestLb;

  let realPromo = null;
  if (promo3Plus != null) realPromo = promo3Plus;
  else if (promo2to3 != null && promoOverall != null) realPromo = 0.55 * promo2to3 + 0.45 * promoOverall;
  else if (promo2to3 != null) realPromo = promo2to3;
  else if (promoOverall != null) realPromo = promoOverall;
  const rawPromo = realPromo != null ? realPromo : capRed != null ? capRed * 0.6 : null;

  return {
    yestZt,
    yestLb,
    rawPrem,
    realPromo,
    rawPromo,
    ztCount,
    dtCount,
    ztRatioPct,
    dtRatioPct,
    redRatePct,
    maxBoard,
    lianbanCount,
  };
}

function computePriorEmpiricalPercentile(priorValues, currentValue) {
  if (!Number.isFinite(currentValue) || !Array.isArray(priorValues)) return null;
  const valid = [];
  for (let i = 0; i < priorValues.length; i++) {
    if (Number.isFinite(priorValues[i])) valid.push(priorValues[i]);
  }
  const win = valid.slice(-252);
  const m = win.length;
  if (m < 5) return null;
  let less = 0;
  let equal = 0;
  for (let i = 0; i < m; i++) {
    if (win[i] < currentValue) less += 1;
    else if (win[i] === currentValue) equal += 1;
  }
  return round2((100 * (less + 0.5 * equal)) / m);
}

/**
 * 纯函数计算 A 股短线温度 S ∈ [0, 100]（v2 正交公式，与接力硬开关彻底解耦）：
 * S = 0.35 * Q(昨板溢价) + 0.25 * Q(晋级反馈) + 0.20 * Q(涨停占比) + 0.20 * [100 - Q(跌停占比)]
 * - 若核心短线输入全空或 available === false，诚实返回 temperature: null, relayGateOpen: false（绝不捏造 56 分开闸）；
 * - 若传入 history（严格仅取合法 date < today 的前序样本，最多 252 日）且某维度有效样本 >= 5，使用严格前序经验分位 Q_prior；
 * - 否则使用单调校准映射，同时在 sampleSize / pendingNote 中诚实披露历史样本进度；
 * - M:294 亏钱拐点（lossInflection）与无量阴跌（numbExhaustion）独立控制 relayGateOpen = false 与 relayBlockReason，
 *   绝不从 S 原分中扣惩罚分，也不清零趋势底仓。
 */
function computeShortTermSentimentScore(input = {}) {
  const m = extractShortTermRawMetrics(input);
  const burstRatePct = round2OrNull(input.burstRatePct);
  const highBoardNuke = Boolean(input.highBoardNuke);
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  const rawDateStr = input.date ? String(input.date).slice(0, 10) : '';
  const todayDate = isoRe.test(rawDateStr) ? rawDateStr : null;

  // 严格过滤合法 date < today 的前序历史样本（最多 252 日；todayDate 存在时无日期条目一律剔除）
  const rawHistory = Array.isArray(input.history) ? input.history : [];
  const priorRows = rawHistory
    .filter((h) => {
      if (!h || typeof h !== 'object') return false;
      const hd = h.date ? String(h.date).slice(0, 10) : '';
      if (todayDate) {
        return isoRe.test(hd) && hd < todayDate;
      }
      return true;
    })
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
    .slice(-252);
  const sampleSize = priorRows.length;

  const directQPrem = round2OrNull(input.qPrem);
  const directQPromo = round2OrNull(input.qPromo);
  const directQZt = round2OrNull(input.qZt);
  const directQDt = round2OrNull(input.qDt);

  const hasAnyCoreInput =
    directQPrem != null ||
    directQPromo != null ||
    directQZt != null ||
    directQDt != null ||
    m.rawPrem != null ||
    m.realPromo != null ||
    m.ztRatioPct != null ||
    m.dtRatioPct != null ||
    m.lianbanCount != null ||
    m.maxBoard != null;

  if (input.available === false || !hasAnyCoreInput) {
    return {
      available: false,
      temperature: null,
      qPrem: null,
      qPromo: null,
      qZt: null,
      qDt: null,
      sampleSize,
      pendingNote: '短线接力核心数据暂缺，暂不输出短线温度并关闭新增接力',
      relayGateOpen: false,
      relayBlockReason: '短线接力核心数据缺失：新增接力关闸（不清零趋势底仓）',
      lossInflection: false,
      numbExhaustion: false,
      ePrem: null,
      ePromo: null,
      eZt: null,
      eLoss: null,
    };
  }

  const priorMetrics = priorRows.map((h) => extractShortTermRawMetrics(h));

  // 1) Q(昨板溢价)
  let qPrem = directQPrem;
  if (qPrem == null) {
    qPrem = computePriorEmpiricalPercentile(
      priorMetrics.map((x) => x.rawPrem),
      m.rawPrem
    );
  }
  if (qPrem == null) {
    if (m.rawPrem != null) qPrem = clamp(50 + (m.rawPrem - 0.8) * 14, 0, 100);
    else if (m.redRatePct != null) qPrem = clamp(m.redRatePct, 0, 100);
    else qPrem = 50;
  }

  // 2) Q(晋级反馈)
  let qPromo = directQPromo;
  if (qPromo == null) {
    qPromo = computePriorEmpiricalPercentile(
      priorMetrics.map((x) => x.rawPromo),
      m.rawPromo
    );
  }
  if (qPromo == null) {
    if (m.rawPromo != null) qPromo = clamp(50 + (m.rawPromo - 25) * 1.6, 0, 100);
    else if (m.lianbanCount != null) qPromo = clamp(50 + (m.lianbanCount - 12) * 3, 0, 100);
    else if (m.maxBoard != null) qPromo = clamp(50 + (m.maxBoard - 4) * 18, 0, 100);
    else if (m.redRatePct != null) qPromo = clamp(m.redRatePct, 0, 100);
    else qPromo = 50;
  }

  // 3) Q(涨停占比)
  let qZt = directQZt;
  if (qZt == null) {
    qZt = computePriorEmpiricalPercentile(
      priorMetrics.map((x) => x.ztRatioPct),
      m.ztRatioPct
    );
  }
  if (qZt == null) {
    if (m.ztRatioPct != null) qZt = clamp(50 + (m.ztRatioPct - 1.0) * 38, 0, 100);
    else qZt = 50;
  }

  // 4) Q(跌停占比)（进入公式的是 100 - Q(跌停占比)）
  let qDt = directQDt;
  if (qDt == null) {
    qDt = computePriorEmpiricalPercentile(
      priorMetrics.map((x) => x.dtRatioPct),
      m.dtRatioPct
    );
  }
  if (qDt == null) {
    if (m.dtRatioPct != null) qDt = clamp(m.dtRatioPct * 250, 0, 100);
    else qDt = 20;
  }

  qPrem = round2(clamp(qPrem, 0, 100));
  qPromo = round2(clamp(qPromo, 0, 100));
  qZt = round2(clamp(qZt, 0, 100));
  qDt = round2(clamp(qDt, 0, 100));

  const score = round2(clamp(0.35 * qPrem + 0.25 * qPromo + 0.2 * qZt + 0.2 * (100 - qDt), 0, 100));

  // M:294 亏钱拐点 & 无量阴跌独立开关判定（不扣 S 原分！）
  const lossInflection = Boolean(
    highBoardNuke ||
      (m.yestLb != null && m.yestLb <= -3.5) ||
      (m.dtCount != null && m.dtCount >= 20 && burstRatePct != null && burstRatePct >= 40) ||
      (m.yestZt != null && m.yestZt <= -2.0 && m.dtCount != null && m.dtCount >= 15)
  );

  const volRatio20d = round2OrNull(input.volRatio20d);
  const marketTemp = round2OrNull(input.marketTemp);
  const numbExhaustion = Boolean(
    (volRatio20d != null &&
      volRatio20d < 0.82 &&
      (marketTemp == null || marketTemp <= 38) &&
      score <= 42 &&
      (m.ztCount == null || m.ztCount <= 35) &&
      (m.maxBoard == null || m.maxBoard <= 3)) ||
      (volRatio20d != null && volRatio20d < 0.78 && marketTemp != null && marketTemp <= 32 && score <= 45)
  );

  const relayGateOpen = !lossInflection && !numbExhaustion;
  let relayBlockReason = null;
  if (lossInflection && numbExhaustion) {
    relayBlockReason = '亏钱效应拐点与无量阴跌共振：新增接力关闸（保留 S 原分，不清零趋势底仓）';
  } else if (lossInflection) {
    relayBlockReason = '触发亏钱效应负反馈拐点：新增接力关闸（保留 S 原分，不清零趋势底仓）';
  } else if (numbExhaustion) {
    relayBlockReason = '触发无量阴跌防守拦截：新增接力关闸（保留 S 原分，不清零趋势底仓）';
  }

  let pendingNote = null;
  if (sampleSize < 252) {
    pendingNote =
      sampleSize >= 5
        ? `短线历史样本 ${sampleSize}/252 日（采用前序经验分位试算）`
        : `短线历史样本 ${sampleSize}/252 日（不足 5 日，采用单调校准映射）`;
  }

  return {
    available: true,
    temperature: score,
    qPrem,
    qPromo,
    qZt,
    qDt,
    sampleSize,
    pendingNote,
    relayGateOpen,
    relayBlockReason,
    lossInflection,
    numbExhaustion,
    // 兼容旧诊断字段名
    ePrem: qPrem,
    ePromo: qPromo,
    eZt: qZt,
    eLoss: qDt,
  };
}

/**
 * 二元生态背离诊断（整体市场温度 T_mkt vs 短线情绪温度 T_st）
 */
function diagnoseDualDivergence({ marketTemp, shortTermTemp, numbExhaustion = false, volRatio20d = null }) {
  const m = Number.isFinite(Number(marketTemp)) ? Number(marketTemp) : 50;
  const sVal = round2OrNull(shortTermTemp);
  if (sVal == null) {
    return {
      dualDivergenceLabel: '短线数据待核',
      dualDivergenceNote:
        '短线接力核心数据暂缺，当前仅依据整体市场温度与波动率预算管理趋势仓位，新增接力暂关闭。',
    };
  }
  const s = sVal;
  const diff = m - s;

  if (numbExhaustion || (m <= 35 && s <= 35 && volRatio20d != null && volRatio20d < 0.82)) {
    return {
      dualDivergenceLabel: '双弱无量麻木阴跌',
      dualDivergenceNote:
        '整体市场与短线接力同步转冷且两市量能明显收缩，属于无量阴跌防守窗口，建议严控总仓位并等待放量冰点或主线拐点确认。',
    };
  }
  if (m >= 58 && s >= 58) {
    return {
      dualDivergenceLabel: '双强主升共振',
      dualDivergenceNote:
        '大盘结构温度与短线接力情绪共振走强，趋势与题材形成正向反馈；已有主线持仓顺势沿均线跟踪，新仓控乖离不盲目追高杂毛。',
    };
  }
  if (diff >= 15 || (m >= 54 && s <= 40)) {
    return {
      dualDivergenceLabel: '趋势抱团强·短线情绪冷',
      dualDivergenceNote:
        '宽基指数与中大盘趋势偏强，但连板接力溢价与短线赚钱效应偏冷，资金更倾向容量趋势核心，短线博弈仓宜收缩、以趋势底仓为主。',
    };
  }
  if (diff <= -15 || (s >= 58 && m <= 42)) {
    return {
      dualDivergenceLabel: '指数承压·短线局部活跃',
      dualDivergenceNote:
        '指数整体结构偏弱而短线连板情绪局部升温，属存量题材抱团特征，须警惕高标分歧回落拖累，控制总仓位并快进快出。',
    };
  }
  if (m <= 35 && s <= 35) {
    return {
      dualDivergenceLabel: '双冷冰点观察区',
      dualDivergenceNote:
        '整体市场温度与短线情绪同处低位冰点区间，杀跌动能趋于释放，保持防守耐心并重点观察先于大盘放量企稳的主线核心。',
    };
  }
  return {
    dualDivergenceLabel: '结构均衡震荡',
    dualDivergenceNote:
      '整体市场温度与短线情绪读数接近，市场处于结构分化震荡状态，按大盘趋势通道与个股量价节奏均衡配置仓位。',
  };
}

// ----------------------------------------------------------------------------
// 8. 全 A 涨跌分布直方图（11 档）与精确中位数涨幅
// ----------------------------------------------------------------------------

const BREADTH_BIN_DEFS = [
  { label: '≤-8%', tone: 'down', test: (p) => p <= -8 },
  { label: '-8~-6%', tone: 'down', test: (p) => p > -8 && p <= -6 },
  { label: '-6~-4%', tone: 'down', test: (p) => p > -6 && p <= -4 },
  { label: '-4~-2%', tone: 'down', test: (p) => p > -4 && p <= -2 },
  { label: '-2~0%', tone: 'down', test: (p) => p > -2 && p < 0 },
  { label: '平盘', tone: 'flat', test: (p) => Math.abs(p) < 1e-9 },
  { label: '0~2%', tone: 'up', test: (p) => p > 0 && p < 2 },
  { label: '2~4%', tone: 'up', test: (p) => p >= 2 && p < 4 },
  { label: '4~6%', tone: 'up', test: (p) => p >= 4 && p < 6 },
  { label: '6~8%', tone: 'up', test: (p) => p >= 6 && p < 8 },
  { label: '≥8%', tone: 'up', test: (p) => p >= 8 },
];

function isLimitUpApprox(code, pct, name = '', opts = null) {
  if (opts?.noPriceLimit === true || isCnNoPriceLimitNewStock({ code, name, listedTradingDays: opts?.listedTradingDays })) {
    return false;
  }
  const limitPct = getCnBoardPriceLimitPct(code, name);
  const tol = limitPct <= 5 ? 0.15 : 0.2;
  return pct >= limitPct - tol;
}

function isLimitDownApprox(code, pct, name = '', opts = null) {
  if (opts?.noPriceLimit === true || isCnNoPriceLimitNewStock({ code, name, listedTradingDays: opts?.listedTradingDays })) {
    return false;
  }
  const limitPct = getCnBoardPriceLimitPct(code, name);
  const tol = limitPct <= 5 ? 0.15 : 0.2;
  return pct <= -(limitPct - tol);
}

/**
 * 纯函数计算全 A 11 档涨跌分布直方图 + 精确中位数/平均涨幅
 * rows: [{ code, name?, price, pct, vol?, upLimit?, downLimit?, listedTradingDays?, noPriceLimit? }]（兼容东财原始字段 f12/f14/f2/f3/f5）
 */
function computeBreadthDistributionFromRows(rows, opts = {}) {
  const dedup = new Map();
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') continue;
    const rawCode = String(r.code ?? r.f12 ?? '').trim();
    const classified = rawCode ? classifyCnCode(rawCode) : null;
    const code = classified ? classified.code : rawCode;
    const name = String(r.name ?? r.f14 ?? '').trim();
    const rawPrice = r.price ?? r.f2;
    const rawPct = r.pct ?? r.f3;
    const rawVol = r.vol ?? r.f5;
    if (rawPrice === '-' || rawPct === '-') continue;
    const price = Number(rawPrice);
    const pct = Number(rawPct);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(pct)) continue;
    const vol = rawVol === undefined || rawVol === '-' || rawVol === null ? null : Number(rawVol);
    const listedTradingDays = parseStrictFinite(r.listedTradingDays);
    const noPriceLimit =
      r.noPriceLimit === true ||
      isCnNoPriceLimitNewStock({ code, name, listedTradingDays });
    const key = code || `row_${dedup.size}`;
    dedup.set(key, {
      code,
      name,
      price,
      pct,
      vol: Number.isFinite(vol) ? vol : null,
      upLimit: noPriceLimit ? null : parseStrictFinite(r.upLimit),
      downLimit: noPriceLimit ? null : parseStrictFinite(r.downLimit),
      listedTradingDays,
      noPriceLimit,
    });
  }

  let items = [...dedup.values()];
  // 若超过一半标的有成交量数据，剔除停牌（vol === 0）
  const withVol = items.filter((x) => x.vol != null);
  const nonZeroVol = withVol.filter((x) => x.vol > 0);
  if (withVol.length > 0 && nonZeroVol.length >= withVol.length * 0.5) {
    items = items.filter((x) => x.vol == null || x.vol > 0);
  }

  const bins = BREADTH_BIN_DEFS.map((b) => ({ label: b.label, count: 0, tone: b.tone }));
  const pcts = [];
  let upCount = 0;
  let downCount = 0;
  let flatCount = 0;
  let estZt = 0;
  let estDt = 0;
  let verifiedLimitRows = 0;
  let noPriceLimitRows = 0;

  for (const it of items) {
    const p = it.pct;
    pcts.push(p);
    if (p > 0) upCount += 1;
    else if (p < 0) downCount += 1;
    else flatCount += 1;

    if (it.noPriceLimit) {
      noPriceLimitRows += 1;
    } else {
      if (it.upLimit > 0 && it.downLimit > 0) verifiedLimitRows += 1;
      if (it.upLimit > 0 ? Math.abs(it.price - it.upLimit) < 0.005 : isLimitUpApprox(it.code, p, it.name, it)) estZt += 1;
      if (it.downLimit > 0 ? Math.abs(it.price - it.downLimit) < 0.005 : isLimitDownApprox(it.code, p, it.name, it)) estDt += 1;
    }

    for (let bi = 0; bi < BREADTH_BIN_DEFS.length; bi++) {
      if (BREADTH_BIN_DEFS[bi].test(p)) {
        bins[bi].count += 1;
        break;
      }
    }
  }

  const coveredCount = pcts.length;
  const totalCount = Math.max(coveredCount, Number(opts.totalCount) || coveredCount);
  const ztCount = opts.ztCountOverride != null && Number.isFinite(Number(opts.ztCountOverride)) ? Number(opts.ztCountOverride) : estZt;
  const dtCount = opts.dtCountOverride != null && Number.isFinite(Number(opts.dtCountOverride)) ? Number(opts.dtCountOverride) : estDt;

  return {
    available: coveredCount > 0,
    asOfDate: opts.asOfDate || nowOffsetISO().slice(0, 10),
    coveredCount,
    totalCount,
    totalTradableCount: coveredCount > 0 ? coveredCount : null,
    upCount,
    downCount,
    flatCount,
    ztCount,
    dtCount,
    limitCountBasis: opts.ztCountOverride != null && opts.dtCountOverride != null ? 'reported'
      : verifiedLimitRows > 0 && verifiedLimitRows + noPriceLimitRows === coveredCount ? 'price_limits'
      : verifiedLimitRows > 0 ? 'mixed' : 'estimated',
    medianPct: round2(medianOf(pcts)),
    avgPct: round2(mean(pcts)),
    bins,
    ...(opts.source ? { source: opts.source } : {}),
  };
}

async function fetchTencentSectorTicks(rows, signal = null) {
  if (signal?.aborted) return new Map();
  const codes = rows.map(row => String(row.f12)).filter(code => /^pt\d{8}$/.test(code));
  if (!codes.length) return new Map();
  const res = await fetch('https://qt.gtimg.cn/q=' + codes.join(','), { signal: combineAbortSignal(signal, 2500) });
  if (!res.ok) return new Map();
  const text = new TextDecoder('gb18030').decode(await res.arrayBuffer());
  const ticks = new Map();
  for (const line of text.split(';')) {
    const match = /^\s*v_(pt\d{8})="([^"]*)"/.exec(line);
    if (!match || !codes.includes(match[1])) continue;
    const fields = match[2].split('~');
    const stamp = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(fields[30]);
    if (!stamp || 'pt' + fields[2] !== match[1]) continue;
    const [, y, m, d, h, min, s] = stamp;
    const at = Date.parse([y,m,d].join('-') + 'T' + [h,min,s].join(':') + '+08:00');
    if (Number.isFinite(at) && at <= Date.now()) ticks.set(match[1], { at, close: Number(fields[3]),
      pct: Number(fields[32]), amountYi: Number(fields[37]) / 10_000 });
  }
  return ticks;
}

const LOCAL_DUCKDB_MIN_VALID_CN_ALL = 4800;
const LIVE_ALL_A_MIN_UNIQUE_ROWS = 4500;
const LIVE_ALL_A_MIN_COVERAGE_RATIO = 0.95;

const LOCAL_DUCKDB_BREADTH_PY = [
  'import json, sys',
  'from bisect import bisect_left',
  'from datetime import date, datetime',
  'from quant_engine.storage.duckdb_store import DuckDBStore',
  'from quant_engine.storage.cn_universes import cn_ordinary_equity_sql',
  'data_dir, target_date = sys.argv[1], sys.argv[2]',
  'target_date_obj = date.fromisoformat(str(target_date)[:10])',
  'BSE_PREFIXES = ("43", "83", "87", "92", "40", "42", "82", "88", "899")',
  'def to_date_obj(v):',
  '    if v is None:',
  '        return None',
  '    if isinstance(v, datetime):',
  '        return v.date()',
  '    if isinstance(v, date):',
  '        return v',
  '    s = str(v)[:10]',
  '    return date.fromisoformat(s) if len(s) == 10 else None',
  'with DuckDBStore(data_dir, read_only=True) as store:',
  '    if store.missing or store.conn is None:',
  '        print(json.dumps({"ok": False, "rows": []}))',
  '        sys.exit(0)',
  '    conn = store.conn',
  '    tables = {r[0].lower() for r in conn.execute("SELECT table_name FROM information_schema.tables WHERE table_catalog = current_database()").fetchall()}',
  '    if "bars_daily" not in tables:',
  '        print(json.dumps({"ok": False, "rows": []}))',
  '        sys.exit(0)',
  '    has_meta = "security_meta" in tables',
  '    has_adj = "adjust_factors" in tables',
  '    has_cal = "trade_calendar" in tables',
  '    meta_join = "LEFT JOIN security_meta sm ON sm.symbol = b.symbol AND upper(sm.market) = upper(b.market)" if has_meta else ""',
  '    meta_col = "COALESCE(sm.name, \'\')" if has_meta else "\'\'"',
  '    meta_cols = {row[0] for row in conn.execute("DESCRIBE security_meta").fetchall()} if has_meta else set()',
  '    list_date_col = "sm.list_date" if "list_date" in meta_cols else "NULL"',
  '    bar_cols = {row[0] for row in conn.execute("DESCRIBE bars_daily").fetchall()}',
  '    equity = cn_ordinary_equity_sql("b.symbol", "sm.board_type" if "board_type" in meta_cols else None)',
  '    lifecycle = "".join(f" AND (sm.{col} IS NULL OR b.trade_date {op} sm.{col})" for col, op in [("list_date", ">="), ("delist_date", "<=")] if col in meta_cols)',
  '    limit_cols = ", ".join(f"b.{col}" if col in bar_cols else "NULL" for col in ["up_limit", "down_limit"])',
  '    adj_t_join = "LEFT JOIN adjust_factors af_t ON af_t.symbol = b.symbol AND af_t.trade_date = b.trade_date" if has_adj else ""',
  '    adj_p_join = "LEFT JOIN adjust_factors af_p ON af_p.symbol = p.symbol AND af_p.trade_date = p.trade_date" if has_adj else ""',
  '    adj_cols = ", af_t.hfq_factor AS hfq_t, af_p.hfq_factor AS hfq_p" if has_adj else ", NULL AS hfq_t, NULL AS hfq_p"',
  '    open_dates = []',
  '    if has_cal:',
  '        cal_rows = conn.execute("SELECT DISTINCT trade_date FROM trade_calendar WHERE upper(market) = \'CN\' AND COALESCE(is_open, TRUE) = TRUE AND trade_date <= CAST(? AS DATE) ORDER BY trade_date", [target_date]).fetchall()',
  '        cal_dates = [d for d in (to_date_obj(r[0]) for r in cal_rows) if d is not None]',
  '        if cal_dates and cal_dates[-1] == target_date_obj:',
  '            open_dates = cal_dates',
  '    if not open_dates:',
  '        bar_dates = conn.execute("SELECT DISTINCT trade_date FROM bars_daily WHERE upper(market) = \'CN\' AND trade_date <= CAST(? AS DATE) ORDER BY trade_date", [target_date]).fetchall()',
  '        open_dates = [d for d in (to_date_obj(r[0]) for r in bar_dates) if d is not None]',
  '    sql = f"""',
  '        WITH prev_bars AS (',
  '            SELECT symbol, trade_date, close AS prev_close,',
  '                   ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY trade_date DESC) AS rn',
  '            FROM bars_daily',
  '            WHERE upper(market) = \'CN\'',
  '              AND trade_date < CAST(? AS DATE)',
  '              AND trade_date >= CAST(? AS DATE) - INTERVAL 35 DAY',
  '              AND close > 0',
  '              AND COALESCE(is_suspended, FALSE) = FALSE',
  '              AND (volume IS NULL OR volume > 0)',
  '        )',
  '        SELECT b.symbol, b.close, b.pre_close, p.prev_close, b.volume, {meta_col}{adj_cols}, {limit_cols}, {list_date_col}',
  '        FROM bars_daily b',
  '        {meta_join}',
  '        LEFT JOIN prev_bars p ON p.symbol = b.symbol AND p.rn = 1',
  '        {adj_t_join}',
  '        {adj_p_join}',
  '        WHERE upper(b.market) = \'CN\'',
  '          AND b.trade_date = CAST(? AS DATE)',
  '          AND b.close > 0',
  '          AND COALESCE(b.is_suspended, FALSE) = FALSE',
  '          AND (b.volume IS NULL OR b.volume > 0)',
  '          AND {equity}{lifecycle}',
  '    """',
  '    raw_rows = conn.execute(sql, [target_date, target_date, target_date]).fetchall()',
  '    out = []',
  '    for sym, close_v, pre_c, prev_c, vol_v, name_v, hfq_t, hfq_p, up, down, list_d in raw_rows:',
  '        c = float(close_v) if close_v is not None else 0.0',
  '        if not (c > 0):',
  '            continue',
  '        pct = None',
  '        if pre_c is not None and float(pre_c) > 0:',
  '            pct = (c - float(pre_c)) / float(pre_c) * 100.0',
  '        elif prev_c is not None and float(prev_c) > 0:',
  '            if hfq_t is not None and hfq_p is not None and float(hfq_t) > 0 and float(hfq_p) > 0:',
  '                pct = ((c * float(hfq_t)) / (float(prev_c) * float(hfq_p)) - 1.0) * 100.0',
  '            else:',
  '                pct = (c - float(prev_c)) / float(prev_c) * 100.0',
  '        if pct is None:',
  '            continue',
  '        sym_s = str(sym)',
  '        code6 = sym_s.split(".")[0]',
  '        is_bse = sym_s.upper().endswith(".BJ") or code6.startswith(BSE_PREFIXES)',
  '        no_limit_days = 1 if is_bse else 5',
  '        list_date_obj = to_date_obj(list_d)',
  '        listed_days = None',
  '        if list_date_obj is not None and list_date_obj <= target_date_obj:',
  '            if (target_date_obj - list_date_obj).days > 45:',
  '                listed_days = 999',
  '            elif open_dates and open_dates[0] <= list_date_obj:',
  '                listed_days = len(open_dates) - bisect_left(open_dates, list_date_obj)',
  '        no_price_limit = bool(listed_days is not None and 1 <= listed_days <= no_limit_days)',
  '        if no_price_limit:',
  '            up = None',
  '            down = None',
  '        out.append([sym_s, round(c, 4), round(pct, 4), float(vol_v) if vol_v is not None else None, str(name_v or ""), up, down, listed_days, no_price_limit])',
  '    print(json.dumps({"ok": True, "asOfDate": target_date, "count": len(out), "rows": out}, ensure_ascii=False))',
].join('\n');

function resolveLocalBreadthDataDir(opts = {}) {
  if (opts.dataDir) return path.resolve(String(opts.dataDir));
  if (opts.duckdbPath) {
    const resolvedDb = path.resolve(String(opts.duckdbPath));
    if (
      path.basename(resolvedDb).toLowerCase() === 'market.duckdb' &&
      path.basename(path.dirname(resolvedDb)).toLowerCase() === 'duckdb'
    ) {
      return path.dirname(path.dirname(resolvedDb));
    }
    return path.dirname(resolvedDb);
  }
  return getQuantDataDir();
}

async function queryLocalDuckDbBreadthRows(targetDate, opts = {}) {
  const isoDate = normalizeOptAsOfDate(targetDate);
  if (!isoDate) return null;
  const dataDir = resolveLocalBreadthDataDir(opts);
  const dbPath = path.join(dataDir, 'duckdb', 'market.duckdb');
  if (!fs.existsSync(dbPath)) return null;
  const pyBin = opts.pythonBin || resolvePythonBin();
  if (!pyBin || !fs.existsSync(pyBin)) return null;

  const timeoutMs = Math.max(1500, Math.min(20000, Number(opts.duckdbTimeoutMs) || 8000));

  try {
    return await withDbHandoffLock(
      dbPath,
      { mode: 'read', owner: 'market-temp-all-a-breadth-read', timeoutMs, lockRoot: opts.lockRoot || '' },
      async ({ handoffEnv }) => {
        const env = {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONDONTWRITEBYTECODE: '1',
          PYTHONPATH: process.env.PYTHONPATH
            ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}`
            : ENGINE_ROOT,
          SRW_DB_LOCK_TIMEOUT_SEC:
            process.env.SRW_DB_LOCK_TIMEOUT_SEC || String(Math.max(2, Math.floor(timeoutMs / 1000) - 1)),
          ...handoffEnv,
        };

        return await new Promise((resolve) => {
          let settled = false;
          let timer = null;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            resolve(val);
          };

          let child;
          try {
            child = spawn(pyBin, ['-B', '-c', LOCAL_DUCKDB_BREADTH_PY, dataDir, isoDate], {
              cwd: ENGINE_ROOT,
              env,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          } catch {
            return finish(null);
          }

          const chunks = [];
          let bytes = 0;
          timer = setTimeout(() => {
            try {
              if (IS_WIN && child.pid) {
                spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                  windowsHide: true,
                  stdio: 'ignore',
                }).unref?.();
              } else {
                child.kill('SIGKILL');
              }
            } catch {
              // ignore
            }
            finish(null);
          }, timeoutMs);

          child.stdout?.on('data', (c) => {
            bytes += c.length;
            if (bytes <= 16 * 1024 * 1024) chunks.push(c);
          });
          child.on('error', () => finish(null));
          child.on('close', (code) => {
            if (code !== 0) return finish(null);
            try {
              const text = Buffer.concat(chunks).toString('utf8').trim();
              const lastLine = text.split(/\r?\n/).filter(Boolean).at(-1) || '';
              const parsed = JSON.parse(lastLine);
              if (!parsed || !parsed.ok || !Array.isArray(parsed.rows)) return finish(null);
              const rows = parsed.rows.map((r) => ({
                code: r[0],
                price: r[1],
                pct: r[2],
                vol: r[3],
                name: r[4] || '',
                upLimit: r[5],
                downLimit: r[6],
                listedTradingDays: r[7] ?? null,
                noPriceLimit: Boolean(r[8]),
              }));
              return finish({ asOfDate: parsed.asOfDate || isoDate, rows });
            } catch {
              return finish(null);
            }
          });
        });
      }
    );
  } catch {
    return null;
  }
}

function sleepBrief(ms) {
  const wait = Math.max(0, Math.trunc(Number(ms) || 0));
  if (wait <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}

function buildUnavailableBreadthDistribution(asOfDate, opts = {}, meta = {}) {
  return {
    available: false,
    asOfDate,
    coveredCount: 0,
    totalCount: 0,
    totalTradableCount: null,
    upCount: 0,
    downCount: 0,
    flatCount: 0,
    ztCount: Number(opts.ztCountOverride || 0),
    dtCount: Number(opts.dtCountOverride || 0),
    medianPct: 0,
    avgPct: 0,
    bins: BREADTH_BIN_DEFS.map((b) => ({ label: b.label, count: 0, tone: b.tone })),
    ...meta,
  };
}

/**
 * 全 A 涨跌分布三级高可靠采集：
 * ① 盘后 / 历史 asOfDate 且本地 market.duckdb 有当日完整 cn_all（有效标的 >= 4800）时直读本地截面；
 * ② 实时主通道走强化版腾讯全 A 分页（fetchAllABreadthRowsFallback，并发 8，零东财配额）；
 * ③ 东财 clist 仅作实时备用。
 * 双网源均对失败页执行 1 次定向补拉，且汇总去重后必须满足
 * failedPages === 0 && uniqueRows >= expectedTotal * 0.95 && uniqueRows >= 4500
 * 才标记 available: true 并传出 totalTradableCount，严禁局部失败拿首页前 100 伪装全市场分布。
 */
async function fetchAllABreadthDistribution(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return null;
  const requestedAsOfDate = normalizeOptAsOfDate(opts.asOfDate);
  const nowClock = getLocalClockParts(opts.now || new Date(), 'CN');
  const todayIso = nowClock.dateStr;
  const isHistoricalAsOf = Boolean(requestedAsOfDate && requestedAsOfDate < todayIso);
  const todayInfo = isMarketTradingDay({ market: 'CN', date: todayIso });
  const isPostCloseOrClosed =
    todayInfo.isTradingDay === false || nowClock.minutesOfDay >= 15 * 60 || nowClock.minutesOfDay < 9 * 60 + 15;
  const prevTradeDay = getPreviousTradingDay({ market: 'CN', date: todayIso });
  const duckdbTargetDate = requestedAsOfDate
    ? requestedAsOfDate
    : todayInfo.isTradingDay && nowClock.minutesOfDay >= 15 * 60
    ? todayIso
    : prevTradeDay?.ok && prevTradeDay.date
    ? prevTradeDay.date
    : todayIso;
  const effectiveLiveDate = requestedAsOfDate || (isPostCloseOrClosed ? duckdbTargetDate : todayIso);

  const hasCustomProvider = Boolean(
    opts.localDuckDbBreadthProvider ||
      opts.tencentBreadthProvider ||
      opts.eastmoneyPageFetcher ||
      opts.now ||
      opts.dataDir ||
      opts.duckdbPath
  );
  const key = requestedAsOfDate ? `cn_all_a_breadth_dist::${requestedAsOfDate}` : 'cn_all_a_breadth_dist::live';

  const runTieredFetch = async () => {
    if (signal?.aborted) return null;
    // Tier 1: 盘后或历史 asOfDate 且本地 market.duckdb 有当日完整 cn_all（>= 4800 有效标的）时直读本地截面
    if (isHistoricalAsOf || isPostCloseOrClosed) {
      try {
        const localRes =
          typeof opts.localDuckDbBreadthProvider === 'function'
            ? await opts.localDuckDbBreadthProvider(duckdbTargetDate, opts)
            : await queryLocalDuckDbBreadthRows(duckdbTargetDate, opts);
        const localRows = Array.isArray(localRes) ? localRes : Array.isArray(localRes?.rows) ? localRes.rows : [];
        const localDate = normalizeOptAsOfDate(localRes?.asOfDate) || duckdbTargetDate;
        if (localRows.length >= LOCAL_DUCKDB_MIN_VALID_CN_ALL) {
          const dist = computeBreadthDistributionFromRows(localRows, {
            asOfDate: localDate,
            totalCount: localRows.length,
            ztCountOverride: opts.ztCountOverride,
            dtCountOverride: opts.dtCountOverride,
            source: 'local_duckdb',
          });
          if (dist.available && dist.coveredCount >= LOCAL_DUCKDB_MIN_VALID_CN_ALL) {
            return {
              ...dist,
              available: true,
              totalTradableCount: dist.coveredCount,
              source: 'local_duckdb',
              scope: 'sh_sz_ordinary',
            };
          }
        }
      } catch {
        // fall through cleanly
      }

      // 历史 asOfDate 绝不透传今日实时行情；仅允许精确匹配当日历史快照
      if (isHistoricalAsOf) {
        const hist = loadHistoryStore().history;
        for (let i = hist.length - 1; i >= 0; i--) {
          const h = hist[i];
          const cov = Number(h?.coveredCount || (h?.upCount || 0) + (h?.downCount || 0) + (h?.flatCount || 0));
          if (
            h &&
            h.date === requestedAsOfDate &&
            cov >= LIVE_ALL_A_MIN_UNIQUE_ROWS &&
            Array.isArray(h.bins) &&
            h.bins.length === 11 &&
            Number.isFinite(Number(h.medianPct))
          ) {
            return {
              available: true,
              asOfDate: h.date,
              coveredCount: cov,
              totalCount: Number(h.totalCount || cov),
              totalTradableCount: cov,
              upCount: Number(h.upCount || 0),
              downCount: Number(h.downCount || 0),
              flatCount: Number(h.flatCount || 0),
              ztCount: Number(h.ztCount || 0),
              dtCount: Number(h.dtCount || 0),
              medianPct: round2(h.medianPct),
              avgPct: round2(h.avgPct),
              bins: h.bins,
              limitCountBasis: h.limitCountBasis || 'unknown',
              scope: h.breadthScope || null,
              source: 'history_store',
            };
          }
        }
        return buildUnavailableBreadthDistribution(requestedAsOfDate, opts);
      }
    }

    // Tier 2: 实时主通道 —— 强化版腾讯全 A 分页（并发 8，零东财配额，1 次定向补拉 + 完整性硬闸门）
    if (signal?.aborted) return null;
    try {
      const fbOpts = {
        concurrency: 8,
        retryDelayMs: opts.retryDelayMs,
        ...(signal
          ? {
              fetchJsonImpl: async (url, headers, timeoutMs = 8000) => {
                throwIfAborted(signal);
                const res = await fetch(url, { headers, signal: combineAbortSignal(signal, timeoutMs) });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return res.json();
              },
            }
          : {}),
      };
      const fb =
        typeof opts.tencentBreadthProvider === 'function'
          ? await opts.tencentBreadthProvider({ concurrency: 8, retryDelayMs: opts.retryDelayMs })
          : await fetchAllABreadthRowsFallback(fbOpts);
      const txRows = Array.isArray(fb?.rows) ? fb.rows : [];
      const txExpected = Number(fb?.expectedTotal ?? fb?.total ?? 0);
      const txFailed = Number(fb?.failedPages ?? 0);
      const txUniqueSet = new Set();
      for (const r of txRows) {
        const rawCode = String(r?.code ?? r?.f12 ?? '').trim();
        const c = classifyCnCode(rawCode)?.code || rawCode;
        if (c) txUniqueSet.add(c);
      }
      const txUnique = txUniqueSet.size;
      const txComplete =
        fb?.available !== false &&
        txFailed === 0 &&
        txExpected > 0 &&
        txUnique >= txExpected * LIVE_ALL_A_MIN_COVERAGE_RATIO &&
        txUnique >= LIVE_ALL_A_MIN_UNIQUE_ROWS;

      if (txComplete) {
        const dist = computeBreadthDistributionFromRows(txRows, {
          asOfDate: effectiveLiveDate,
          totalCount: txExpected,
          ztCountOverride: opts.ztCountOverride,
          dtCountOverride: opts.dtCountOverride,
          source: 'tencent_qq',
        });
        if (dist.available && dist.coveredCount >= LIVE_ALL_A_MIN_UNIQUE_ROWS) {
          return {
            ...dist,
            available: true,
            totalTradableCount: dist.coveredCount,
            failedPages: 0,
            uniqueRows: txUnique,
            expectedTotal: txExpected,
            source: 'tencent_qq',
          };
        }
      }
    } catch {
      // fall through to EastMoney backup
    }

    // Tier 3: 东财 clist 仅作实时备用（1 次定向补拉 + 同等完整性硬闸门，严禁拿首页前 100 充数）
    if (signal?.aborted) return null;
    const emFetcher =
      typeof opts.eastmoneyPageFetcher === 'function'
        ? opts.eastmoneyPageFetcher
        : async (pn, buildPathFn) => fetchClistMirrorJson(buildPathFn(pn), 5500, signal);
    const retryDelayMs = Number.isFinite(Number(opts.retryDelayMs)) ? Math.max(0, Number(opts.retryDelayMs)) : 120;

    if (typeof opts.eastmoneyPageFetcher === 'function' || !isEmClistInCooldown()) {
      const fsExpr = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048';
      const fields = 'f12,f14,f2,f3,f5';
      const pz = 100;
      const buildPath = (pn) =>
        `/api/qt/clist/get?pn=${pn}&pz=${pz}&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f3&fs=${encodeURIComponent(fsExpr)}&fields=${fields}`;

      try {
        let first = null;
        let firstRows = [];
        let circuitAborted = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          if (signal?.aborted) return null;
          try {
            const json = await emFetcher(1, buildPath);
            const diff = Array.isArray(json?.data?.diff)
              ? json.data.diff
              : json?.data?.diff && typeof json.data.diff === 'object'
              ? Object.values(json.data.diff)
              : [];
            if (diff.length > 0) {
              first = json;
              firstRows = diff;
              break;
            }
          } catch (err) {
            if (signal?.aborted) return null;
            if (isNoRetryEastmoneyError(err)) {
              circuitAborted = true;
              break;
            }
          }
          if (attempt === 0 && !signal?.aborted) await sleepBrief(retryDelayMs);
        }

        if (signal?.aborted) return null;
        if (!firstRows.length || circuitAborted) {
          throw new Error('全A涨跌分布东财备用首页为空或熔断');
        }

        const expectedTotal = Number(first?.data?.total || 0);
        const pageSizeActual = Math.max(50, firstRows.length);
        const totalPages = expectedTotal > 0 ? Math.min(80, Math.ceil(expectedTotal / pageSizeActual)) : 1;
        const pageNums = [];
        for (let p = 2; p <= totalPages; p++) pageNums.push(p);

        const pageRows = new Array(pageNums.length);
        const failedFlags = new Array(pageNums.length).fill(false);

        const fetchEmPage = async (idx) => {
          const pn = pageNums[idx];
          const isLastPage = pn === totalPages;
          if (circuitAborted || signal?.aborted) {
            pageRows[idx] = [];
            failedFlags[idx] = true;
            return;
          }
          try {
            const json = await emFetcher(pn, buildPath);
            const rawDiff = json?.data?.diff;
            const diff = Array.isArray(rawDiff)
              ? rawDiff
              : rawDiff && typeof rawDiff === 'object'
              ? Object.values(rawDiff)
              : null;
            if (!diff) {
              pageRows[idx] = [];
              failedFlags[idx] = true;
              return;
            }
            const reportedTotal = Number(json?.data?.total);
            const isValidEmptyTail =
              isLastPage &&
              diff.length === 0 &&
              Number.isFinite(reportedTotal) &&
              reportedTotal > 0 &&
              reportedTotal <= (pn - 1) * pageSizeActual;
            if (diff.length > 0 || isValidEmptyTail) {
              pageRows[idx] = diff;
              failedFlags[idx] = false;
            } else {
              pageRows[idx] = [];
              failedFlags[idx] = true;
            }
          } catch (err) {
            if (isNoRetryEastmoneyError(err)) circuitAborted = true;
            pageRows[idx] = [];
            failedFlags[idx] = true;
          }
        };

        const emConcurrency = Math.max(1, Math.min(8, Number(opts.emConcurrency) || 4));
        if (pageNums.length > 0) {
          await mapWithConcurrency(pageNums, emConcurrency, async (_pn, idx) => {
            await fetchEmPage(idx);
          });

          // 失败页统一执行 1 次定向补拉
          const failedIndices = [];
          for (let i = 0; i < failedFlags.length; i++) {
            if (failedFlags[i]) failedIndices.push(i);
          }
          if (failedIndices.length > 0 && !circuitAborted && !signal?.aborted) {
            await sleepBrief(retryDelayMs);
            if (!signal?.aborted) {
              await mapWithConcurrency(failedIndices, Math.min(4, failedIndices.length), async (targetIdx) => {
                await fetchEmPage(targetIdx);
              });
            }
          }
        }
        if (signal?.aborted) return null;

        const failedPages = failedFlags.filter(Boolean).length;
        const dedupByCode = new Map();
        for (const r of [...firstRows, ...pageRows.flat()]) {
          if (!r || typeof r !== 'object') continue;
          const rawCode = String(r.code ?? r.f12 ?? '').trim();
          const c = classifyCnCode(rawCode)?.code || rawCode;
          if (!c || dedupByCode.has(c)) continue;
          dedupByCode.set(c, r);
        }
        const uniqueRows = dedupByCode.size;
        const emComplete =
          failedPages === 0 &&
          expectedTotal > 0 &&
          uniqueRows >= expectedTotal * LIVE_ALL_A_MIN_COVERAGE_RATIO &&
          uniqueRows >= LIVE_ALL_A_MIN_UNIQUE_ROWS;

        if (emComplete) {
          const dist = computeBreadthDistributionFromRows([...dedupByCode.values()], {
            asOfDate: effectiveLiveDate,
            totalCount: expectedTotal,
            ztCountOverride: opts.ztCountOverride,
            dtCountOverride: opts.dtCountOverride,
            source: 'eastmoney_clist',
          });
          if (dist.available && dist.coveredCount >= LIVE_ALL_A_MIN_UNIQUE_ROWS) {
            return {
              ...dist,
              available: true,
              totalTradableCount: dist.coveredCount,
              failedPages: 0,
              uniqueRows,
              expectedTotal,
              source: 'eastmoney_clist',
            };
          }
        } else if (!signal?.aborted && typeof opts.eastmoneyPageFetcher !== 'function' && failedPages > 0) {
          markEmClistFailed();
        }
      } catch (err) {
        if (!signal?.aborted && typeof opts.eastmoneyPageFetcher !== 'function' && err?.message !== 'em_clist_cooldown') {
          markEmClistFailed();
        }
      }
    }

    if (signal?.aborted) return null;

    // 仅允许复用同日完整落盘快照，绝不拿过期历史日或局部 100 条伪装当日分布
    const hist = loadHistoryStore().history;
    for (let i = hist.length - 1; i >= 0; i--) {
      const h = hist[i];
      const cov = Number(h?.coveredCount || (h?.upCount || 0) + (h?.downCount || 0) + (h?.flatCount || 0));
      if (
        h &&
        h.date === effectiveLiveDate &&
        cov >= LIVE_ALL_A_MIN_UNIQUE_ROWS &&
        Array.isArray(h.bins) &&
        h.bins.length === 11 &&
        Number.isFinite(Number(h.medianPct))
      ) {
        return {
          available: true,
          asOfDate: h.date,
          coveredCount: cov,
          totalCount: Number(h.totalCount || cov),
          totalTradableCount: cov,
          upCount: Number(h.upCount || 0),
          downCount: Number(h.downCount || 0),
          flatCount: Number(h.flatCount || 0),
          ztCount: Number(h.ztCount || 0),
          dtCount: Number(h.dtCount || 0),
          medianPct: round2(h.medianPct),
          avgPct: round2(h.avgPct),
          bins: h.bins,
          source: 'history_store',
        };
      }
    }

    return buildUnavailableBreadthDistribution(effectiveLiveDate, opts);
  };

  if (hasCustomProvider) {
    return runTieredFetch();
  }
  return breadthDistCache.singleflight(key, 60 * 1000, runTieredFetch, {
    force: Boolean(opts.force),
    negTtlMs: 15000,
  });
}

// ----------------------------------------------------------------------------
// 9. A 股行业板块热度榜（东财 m:90+t:2 + 近 20 日板块 K 线温度）
// ----------------------------------------------------------------------------

async function fetchCnSectorHeat(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];
  const key = 'cn_sector_heat';
  return sectorCache.singleflight(
    key,
    90 * 1000,
    async () => {
      if (signal?.aborted) return null;
      try {
        const quoteFetchedAt = new Date().toISOString();
        const pathQ = `/api/qt/clist/get?pn=1&pz=80&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=${encodeURIComponent('m:90+t:2+f:!50')}&fields=f12,f14,f3,f6,f24,f25,f104,f105,f109,f160,f124`;
        let rawRows = [];
        let quoteSource = 'Eastmoney';
        if (!isEmClistInCooldown()) {
          const json = await fetchClistMirrorJson(pathQ, 5500, signal).catch(() => {
            if (!signal?.aborted) markEmClistFailed();
            return null;
          });
          rawRows = Array.isArray(json?.data?.diff) ? json.data.diff : [];
        }
        if (signal?.aborted) return null;
        if (!rawRows.length) {
          const fb = await fetchClistFallback('m:90+t:2+f:!50', 'f6', 1, 80, 1).catch(() => null);
          rawRows = Array.isArray(fb?.rows) ? fb.rows : [];
          quoteSource = 'Tencent';
        }
        if (signal?.aborted) return null;
        if (!rawRows.length) return [];

        // 过滤申万二三级带罗马数字后缀的重复细分板块，保留核心一级/主流行业（最多 48 个）
        const seenNames = new Set();
        const rows = [];
        for (const r of rawRows) {
          const nm = String(r?.f14 || '').trim();
          if (!nm || /[ⅠⅡⅢⅣⅤ]$/.test(nm) || seenNames.has(nm)) continue;
          seenNames.add(nm);
          rows.push(r);
          if (rows.length >= 48) break;
        }

        // 仅对成交额前 8 个权重核心板块以低并发(2)抓取 K 线校准，避免触及东财 push2his 频控
        const tickRequest = quoteSource === 'Tencent' ? fetchTencentSectorTicks(rows, signal).catch(() => new Map()) : Promise.resolve(new Map());
        const topForKline = rows.slice(0, 8).filter(row => /^BK\d+$/i.test(row.f12));
        const klineTempMap = new Map();
        await mapWithConcurrency(topForKline, 2, async (row) => {
          if (signal?.aborted) return;
          const bkCode = String(row.f12 || '').trim();
          if (!bkCode) return;
          const kRes = await sectorKlineCache.singleflight(
            `bk_k::${bkCode}`,
            5 * 60 * 1000,
            async () => {
              if (signal?.aborted) return null;
              const barFetchedAt = new Date().toISOString();
              const bars = await fetchEastMoneyKlines(`90.${bkCode}`, 'day', 70, null, signal);
              if (signal?.aborted || bars.length < 15) return null;
              const ann = computeIndexStructureTemperatureSeries(bars);
              const last = ann[ann.length - 1];
              return last ? { temperature: last.temperature, state: last.state, signalDate: last.date, close: last.close, barFetchedAt } : null;
            },
            { force: Boolean(opts.force), negTtlMs: 30000 }
          ).catch(() => null);
          if (kRes) klineTempMap.set(bkCode, kRes);
        });
        if (signal?.aborted) return null;

        const ticks = await tickRequest;
        const list = [];
        for (const row of rows) {
          const code = String(row.f12 || '').trim();
          const name = String(row.f14 || '').trim();
          if (!code || !name) continue;
          const pct = parseStrictFinite(row.f3);
          const amount = parseStrictFinite(row.f6);
          const amountYi = amount === null ? null : round2(amount / 1e8);
          const upCnt = Number(row.f104) || 0;
          const downCnt = Number(row.f105) || 0;
          const redPct = upCnt + downCnt > 0 ? (upCnt / (upCnt + downCnt)) * 100 : 50;
          const ret5 = row.f109 !== '-' && Number.isFinite(Number(row.f109)) ? Number(row.f109) : pct;
          const ret10 = row.f160 !== '-' && Number.isFinite(Number(row.f160)) ? Number(row.f160) : ret5;
          const ret60 = row.f24 !== '-' && Number.isFinite(Number(row.f24)) ? Number(row.f24) : 0;

          const tick = ticks.get(code);
          const rankTickMatches = tick && pct !== null && amountYi !== null &&
            Math.abs(tick.pct - pct) <= 0.015 && Math.abs(tick.amountYi - amountYi) <= Math.max(0.02, amountYi * 0.0002);
          const tickMs = quoteSource === 'Tencent' ? (rankTickMatches ? tick.at : NaN) : Number(row.f124) * 1000;
          const hasTick = Number.isSafeInteger(tickMs) && tickMs >= Date.UTC(1990, 0, 1) && tickMs <= Date.now();
          const quoteDate = hasTick ? getLocalClockParts(new Date(tickMs), 'CN').dateStr : null;
          const kHit = klineTempMap.get(code);
          const closeMs = quoteDate ? Date.parse(quoteDate + 'T15:00:00+08:00') : NaN;
          const quoteClosed = hasTick && tickMs >= closeMs && Date.now() >= closeMs;
          const quoteClose = quoteSource === 'Tencent' ? tick?.close : parseStrictFinite(row.f2);
          const sameDayKline = kHit && quoteDate === kHit.signalDate;
          const verifiedSignal = sameDayKline && quoteClosed && Number.isFinite(quoteClose) &&
            Math.abs(kHit.close - quoteClose) <= 0.015;
          let temperature;
          let state;
          if (sameDayKline) {
            // 结合板块近 60 日量价结构温度 (75%) 与板块内成分股红盘率 (25%)
            temperature = round2(clamp(0.75 * kHit.temperature + 0.25 * redPct, 0, 100));
            state = verifiedSignal ? kHit.state : kHit.state.replace('确认', '');
          } else {
            const shortMom = clamp(50 + (0.6 * ret5 + 0.4 * ret10) * 3.8, 0, 100);
            const medMom = clamp(50 + ret60 * 1.4, 0, 100);
            const dayScore = clamp(50 + pct * 9, 0, 100);
            temperature = round2(clamp(0.35 * redPct + 0.3 * shortMom + 0.2 * medMom + 0.15 * dayScore, 0, 100));
            state = pct === null ? '—' : pct >= 0 || ret5 >= 1 ? '↑升温' : '↓降温';
          }

          list.push({
            code, name, temperature, state, pct, amountYi, signalDate: quoteDate,
            quoteSource, structureDate: kHit?.signalDate ?? null, calculationBasis: sameDayKline ? 'same_day_kline' : 'quote_estimate',
            barFetchedAt: quoteFetchedAt, barCloseVerified: quoteClosed,
            barVerifiedQuoteAt: quoteClosed ? new Date(tickMs).toISOString() : null,
          });
        }

        return list.sort((a, b) => b.temperature - a.temperature || b.amountYi - a.amountYi);
      } catch {
        return [];
      }
    },
    { force: Boolean(opts.force), negTtlMs: 20000 }
  );
}

// ----------------------------------------------------------------------------
// 10. 量能趋势（CN 两市合计成交额 30 日 / US & HK 选中指数 30 日量能）& 大小盘风格观察
// ----------------------------------------------------------------------------

function combineTwoMarketVolumeBars(shBars, szBars) {
  if (!Array.isArray(shBars) || !shBars.length || !Array.isArray(szBars) || !szBars.length) return [];
  const szMap = new Map(szBars.filter((b) => b && b.date).map((b) => [b.date, b]));
  const combined = [];
  for (const sh of shBars) {
    if (!sh || !sh.date) continue;
    const sz = szMap.get(sh.date);
    if (!sz || !(Number(sh.amt) > 0) || !(Number(sz.amt) > 0)) continue;
    const totalAmt = Number(sh.amt) + Number(sz.amt);
    combined.push({
      date: sh.date,
      amountYi: round2(totalAmt / 1e8),
      pct: sh.pct,
    });
  }
  return combined;
}

async function fetchCnTwoMarketVolumeTrend(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return null;
  const key = 'cn_two_market_vol_trend';
  return volumeTrendCache.singleflight(
    key,
    90 * 1000,
    async () => {
      if (signal?.aborted) return null;
      // 优先走腾讯 newfqkline（零限频、精准返回沪深成交额 万元），失败再回退东财 push2his
      let [shBars, szBars] = await Promise.all([
        fetchTencentIndexKlines('sh000001', 'CN', 'day', 65, signal).catch(() => []),
        fetchTencentIndexKlines('sz399001', 'CN', 'day', 65, signal).catch(() => []),
      ]);
      if (signal?.aborted) return null;
      const qqHasAmt = shBars.slice(-5).some((b) => b.amt > 0) && szBars.slice(-5).some((b) => b.amt > 0);
      if (!qqHasAmt) {
        const [emSh, emSz] = await Promise.all([
          fetchEastMoneyKlines('1.000001', 'day', 65, null, signal).catch(() => []),
          fetchEastMoneyKlines('0.399001', 'day', 65, null, signal).catch(() => []),
        ]);
        if (signal?.aborted) return null;
        if (emSh.length) shBars = emSh;
        if (emSz.length) szBars = emSz;
      }
      const combined = combineTwoMarketVolumeBars(shBars, szBars);
      if (!combined.length) return null;
      return buildVolumeTrendFromBars(combined);
    },
    { force: Boolean(opts.force), negTtlMs: 15000 }
  );
}

function buildVolumeTrendFromBars(dailyAmtBars) {
  if (!Array.isArray(dailyAmtBars) || !dailyAmtBars.length) return null;
  const recent30 = dailyAmtBars.slice(-30);
  const last = dailyAmtBars[dailyAmtBars.length - 1];
  const prev = dailyAmtBars.length >= 2 ? dailyAmtBars[dailyAmtBars.length - 2] : null;
  const ma20Slice = dailyAmtBars.slice(-20).map((b) => b.amountYi);
  const ma20AmtYi = round2(mean(ma20Slice));
  const volRatio20d = ma20AmtYi > 0 ? round2(last.amountYi / ma20AmtYi) : 1;
  const deltaVsPrevPct =
    prev && prev.amountYi > 0 ? round2(((last.amountYi - prev.amountYi) / prev.amountYi) * 100) : null;
  return {
    asOfDate: last.date,
    todayAmtYi: round2(last.amountYi),
    ma20AmtYi,
    volRatio20d,
    deltaVsPrevPct,
    bars: recent30.map((b) => ({
      date: b.date,
      amountYi: round2(b.amountYi),
      pct: round2(b.pct),
    })),
  };
}

function computeStyleSpread(largeBars, smallBars, labelLarge, labelSmall) {
  if (!Array.isArray(largeBars) || !Array.isArray(smallBars) || largeBars.length < 5 || smallBars.length < 5) {
    return null;
  }
  const smallByDate = new Map(smallBars.map((b) => [b.date, b.close]));
  const aligned = [];
  for (const lb of largeBars) {
    const sc = smallByDate.get(lb.date);
    if (sc != null && sc > 0 && lb.close > 0) {
      aligned.push({ date: lb.date, large: lb.close, small: sc });
    }
  }
  if (aligned.length < 5) return null;

  const buildWindow = (winDays) => {
    const slice = aligned.slice(-Math.min(winDays, aligned.length));
    const baseL = slice[0].large;
    const baseS = slice[0].small;
    const pts = slice.map((x) => ({
      date: x.date,
      largePct: round2(((x.large - baseL) / baseL) * 100),
      smallPct: round2(((x.small - baseS) / baseS) * 100),
    }));
    const last = pts[pts.length - 1];
    return { pts, retLarge: last.largePct, retSmall: last.smallPct };
  };

  const w20 = buildWindow(20);
  const w60 = buildWindow(60);
  const spread20 = round2(w20.retSmall - w20.retLarge);
  const spread60 = round2(w60.retSmall - w60.retLarge);

  let dominantNote;
  if (spread20 >= 2.0) {
    dominantNote = `近20日小盘成长占优（${labelSmall} 跑赢 ${labelLarge} +${spread20}%）`;
  } else if (spread20 <= -2.0) {
    dominantNote = `近20日大盘权重占优（${labelLarge} 跑赢 ${labelSmall} +${round2(-spread20)}%）`;
  } else if (spread60 >= 3.0) {
    dominantNote = `短期风格均衡，近60日仍以 ${labelSmall} 偏强（超额 +${spread60}%）`;
  } else if (spread60 <= -3.0) {
    dominantNote = `短期风格均衡，近60日仍以 ${labelLarge} 偏强（超额 +${round2(-spread60)}%）`;
  } else {
    dominantNote = `近20日与60日 ${labelLarge} 与 ${labelSmall} 风格剪刀差收敛，大小盘均衡轮动`;
  }

  return {
    labelLarge,
    labelSmall,
    ret20dLarge: w20.retLarge,
    ret20dSmall: w20.retSmall,
    ret60dLarge: w60.retLarge,
    ret60dSmall: w60.retSmall,
    dominantNote,
    series20d: w20.pts,
    series60d: w60.pts,
  };
}

// ----------------------------------------------------------------------------
// 11. 三层每日推荐仓位透明合成模型（硬锁 M:248 / 顺趋势不砍仓 / M:294 / M:214&M:300）
// ----------------------------------------------------------------------------

/**
 * 纯函数计算单日三层仓位模型（支持日K/周K 逐日回算与单元测试）
 */
function computeThreeLayerPosition(ctx) {
  const close = Number(ctx.close);
  const ma20 = Number(ctx.ma20 || close);
  const ma60 = Number(ctx.ma60 || ma20);
  const ma20SlopePct = Number(ctx.ma20SlopePct || 0);
  const midTrendPct = clamp(Number(ctx.midTrendPct ?? 50), 0, 100);
  const longTrendPct = clamp(Number(ctx.longTrendPct ?? 50), 0, 100);
  const shortTrendPct = clamp(Number(ctx.shortTrendPct ?? 50), 0, 100);
  const temperature = clamp(Number(ctx.temperature ?? 50), 0, 100);
  const ema5 = clamp(Number(ctx.ema5 ?? temperature), 0, 100);
  const prevTemperature = Number.isFinite(Number(ctx.prevTemperature)) ? Number(ctx.prevTemperature) : temperature;
  const tempState = String(ctx.tempState || (temperature >= ema5 ? '↑升温' : '↓降温'));
  const warmConfirm = Boolean(ctx.warmConfirm);
  const coolConfirm = Boolean(ctx.coolConfirm);
  const tempDrop5d = Number(ctx.tempDrop5d || 0);
  const pct = Number(ctx.pct || 0);
  const volRatio20d = Number.isFinite(Number(ctx.volRatio20d)) ? Number(ctx.volRatio20d) : 1.0;
  const lowerChannel = Number.isFinite(Number(ctx.lowerChannel)) ? Number(ctx.lowerChannel) : null;
  const prevClose = Number.isFinite(Number(ctx.prevClose)) ? Number(ctx.prevClose) : close;
  const prevMa20 = Number.isFinite(Number(ctx.prevMa20)) ? Number(ctx.prevMa20) : ma20;
  const shortTermTemp = round2OrNull(ctx.shortTermTemp);
  const market = normalizeMarket(ctx.market || 'CN');
  const drawdownPct = round2(clamp(Number(ctx.drawdownPct) || 0, 0, 100));
  const prevFinalPosPct = round2OrNull(ctx.prevFinalPosPct);

  // ---- Layer 1 · 大盘趋势通道基底（硬锁 M:248 牛顶 <= 80% / 熊隔离 <= 30%） ----
  const isBear =
    (close < ma60 && ma20 < ma60 && longTrendPct < 44) ||
    (close < ma20 && close < ma60 && ma20SlopePct <= -0.25 && longTrendPct < 48);
  const isBull =
    !isBear &&
    close >= ma20 * 0.992 &&
    ma20 >= ma60 * 0.995 &&
    longTrendPct >= 52 &&
    ma20SlopePct >= -0.15;

  const regimeCap = isBear ? 30 : 80;
  let basePosPct;
  let layer1RegimeName;
  if (isBear) {
    layer1RegimeName = '下行熊市防守通道';
    basePosPct = Math.round(clamp(20 + (midTrendPct / 50) * 10, 20, 30));
  } else if (isBull) {
    layer1RegimeName = '主升多头通道';
    basePosPct = Math.round(clamp(65 + ((midTrendPct - 50) / 40) * 15, 65, 80));
  } else {
    layer1RegimeName = '震荡中线通道';
    const avgML = (midTrendPct + longTrendPct) / 2;
    basePosPct = Math.round(clamp(40 + ((avgML - 35) / 35) * 20, 40, 60));
  }
  basePosPct = Math.min(regimeCap, basePosPct);

  // ---- 客观降温信号列表 ----
  const coolingTriggers = [];
  if (coolConfirm && tempDrop5d >= 8) {
    coolingTriggers.push(`整体温度较5日高点回落 ${round2(tempDrop5d)} 分且跌破5日平滑线`);
  } else if (coolConfirm) {
    coolingTriggers.push('触发客观降温确认信号');
  }
  if (ma20 > 0 && close < ma20 * 0.992 && prevClose >= prevMa20 * 0.992) {
    coolingTriggers.push('收盘有效跌破 MA20 波段生命线');
  } else if (lowerChannel != null && close < lowerChannel) {
    coolingTriggers.push('收盘跌破动态趋势通道下沿');
  }
  if (ctx.burstRatePct != null && Number(ctx.burstRatePct) >= 35) {
    coolingTriggers.push(`炸板率 ${round2(ctx.burstRatePct)}% ≥ 35%`);
  }
  if (ctx.dtCount != null && Number(ctx.dtCount) >= 15) {
    coolingTriggers.push(`跌停扩散 ${Number(ctx.dtCount)} 家 ≥ 15`);
  }
  if (ctx.yestZtMedianPct != null && Number(ctx.yestZtMedianPct) < -0.5) {
    coolingTriggers.push(`昨日涨停中位溢价转负 (${round2(ctx.yestZtMedianPct)}%)`);
  }
  if (ctx.yestLianbanMedianPct != null && Number(ctx.yestLianbanMedianPct) < -1.5) {
    coolingTriggers.push(`昨日连板中位溢价转负 (${round2(ctx.yestLianbanMedianPct)}%)`);
  }
  if (Array.isArray(ctx.extraCoolingTriggers)) {
    for (const t of ctx.extraCoolingTriggers) {
      if (t && !coolingTriggers.includes(t)) coolingTriggers.push(String(t));
    }
  }

  // ---- M:294 麻木无量阴跌 / 亏钱拐点熔断检测 ----
  const numbExhaustion = Boolean(
    ctx.numbExhaustion ||
      (ctx.volDryDowntrend && temperature <= 36 && (shortTermTemp == null || shortTermTemp <= 40)) ||
      (isBear && volRatio20d < 0.78 && temperature <= 32 && pct <= 0)
  );
  const lossInflection = Boolean(
    ctx.lossInflection ||
      (ctx.dtCount != null && Number(ctx.dtCount) >= 20 && ctx.burstRatePct != null && Number(ctx.burstRatePct) >= 40) ||
      (ctx.yestZtMedianPct != null &&
        Number(ctx.yestZtMedianPct) <= -2.0 &&
        ctx.yestLianbanMedianPct != null &&
        Number(ctx.yestLianbanMedianPct) <= -3.5)
  );

  // ---- Layer 2 · 双温度计与升/降温确认调节 ----
  let marketPosPct = basePosPct;
  let layer2Reason = '维持趋势通道基准仓位';
  const hasObjectiveCooling = coolConfirm || coolingTriggers.length > 0;
  const isIceRebound =
    !numbExhaustion &&
    !lossInflection &&
    prevTemperature <= 28 &&
    temperature - prevTemperature >= 4 &&
    pct >= 0.8 &&
    volRatio20d >= 1.1;

  if (numbExhaustion || lossInflection) {
    marketPosPct = Math.min(basePosPct, 20);
    layer2Reason = numbExhaustion
      ? '触发无量阴跌麻木熔断，仓位硬上限压至 ≤20%'
      : '触发亏钱效应拐点熔断，仓位硬上限压至 ≤20%';
    if (numbExhaustion && !coolingTriggers.some((x) => x.includes('无量阴跌'))) {
      coolingTriggers.push('无量阴跌与市场麻木熔断（仓位上限≤20%）');
    }
    if (lossInflection && !coolingTriggers.some((x) => x.includes('亏钱'))) {
      coolingTriggers.push('短线亏钱效应负反馈拐点熔断（仓位上限≤20%）');
    }
  } else if (hasObjectiveCooling) {
    const reduction = coolingTriggers.length >= 2 || tempDrop5d >= 14 ? 30 : coolConfirm ? 22 : 15;
    marketPosPct = Math.max(15, basePosPct - reduction);
    layer2Reason = `触发客观降温信号，顺势阶梯下调 ${reduction}% 控回撤`;
  } else if (isIceRebound) {
    const boost = 12;
    marketPosPct = Math.min(isBear ? 30 : 50, basePosPct + boost);
    layer2Reason = `冰点放量反攻确认，左侧试错加仓 +${Math.max(0, marketPosPct - basePosPct)}%`;
  } else if (temperature >= 68) {
    // 顺趋势原则核心：高潮/高温未触发客观降温时顺势持有不机械砍仓，仅提示新仓控追高！
    marketPosPct = Math.min(regimeCap, Math.max(basePosPct, isBull ? 75 : basePosPct));
    layer2Reason = '高温主升延续且未见客观降温信号：持仓顺势维持上限不砍仓，新仓严控追高';
  } else if (warmConfirm) {
    const boost = 5;
    marketPosPct = Math.min(regimeCap, basePosPct + boost);
    layer2Reason = `升温确认延续，顺势微调至 ${marketPosPct}%（上限锁定≤${regimeCap}%）`;
  }

  // 硬锁红线二次校验
  marketPosPct = Math.round(clamp(marketPosPct, 0, regimeCap));
  if (numbExhaustion || lossInflection) {
    marketPosPct = Math.min(marketPosPct, 20);
  }

  // ---- Layer 3 · 可选个人回撤护栏（M:214 / M:300，修正 >=15% 系数与实算一致性） ----
  let drawdownFactor = 1.0;
  let newOrderAllowed = true;
  let finalPosPct = marketPosPct;
  if (drawdownPct >= 15) {
    drawdownFactor = 0;
    newOrderAllowed = false;
    finalPosPct = Math.min(15, marketPosPct);
  } else if (drawdownPct >= 10) {
    drawdownFactor = 0.5;
    finalPosPct = Math.round(marketPosPct * 0.5);
  } else if (drawdownPct >= 5) {
    drawdownFactor = 0.75;
    finalPosPct = Math.round(marketPosPct * 0.75);
  }
  finalPosPct = Math.round(clamp(finalPosPct, 0, regimeCap));
  if (numbExhaustion || lossInflection) finalPosPct = Math.min(finalPosPct, 20);
  if (drawdownPct >= 15) finalPosPct = Math.min(finalPosPct, 15);

  // ---- 双线仓位拆分：趋势底仓 + 短线博弈仓 === finalPosPct ----
  let shortRatio;
  if (market === 'CN' && shortTermTemp != null) {
    if (numbExhaustion || lossInflection || shortTermTemp <= 22) {
      shortRatio = 0.05;
    } else if (shortTermTemp <= 32) {
      shortRatio = 0.1;
    } else if (shortTermTemp >= 65 && !hasObjectiveCooling) {
      shortRatio = 0.35;
    } else if (temperature - shortTermTemp >= 15) {
      shortRatio = 0.15;
    } else {
      shortRatio = clamp(0.15 + ((shortTermTemp - 30) / 50) * 0.2, 0.1, 0.35);
    }
  } else {
    shortRatio =
      numbExhaustion || hasObjectiveCooling
        ? 0.08
        : clamp(0.1 + (shortTrendPct / 100) * 0.15, 0.08, 0.25);
  }
  const shortTermPosPct = finalPosPct > 0 ? Math.min(finalPosPct, Math.round(finalPosPct * shortRatio)) : 0;
  const trendCorePosPct = Math.max(0, finalPosPct - shortTermPosPct);

  // ---- 大盘状态四区归类（严格 4 枚举） ----
  let regimeZone;
  let regimeNote;
  if (numbExhaustion || lossInflection || isBear || temperature <= 28 || marketPosPct <= 25) {
    regimeZone = '防守冰点区';
    regimeNote = numbExhaustion
      ? '无量阴跌触发防守熔断：以现金防守为主，耐心等待放量企稳或主线冰点反攻。'
      : lossInflection
      ? '亏钱效应外溢触发防守熔断：严控回撤、绝不逆势补仓亏损筹码。'
      : isBear
      ? '大盘位于下行熊市通道，严守熊市仓位隔离上限（≤30%），仅跟踪抗跌核心或轻仓观察。'
      : '整体温度进入低位冰点区间，优先控仓防守，留意先于指数放量企稳的试错信号。';
  } else if (hasObjectiveCooling) {
    regimeZone = '降温收缩区';
    regimeNote = '客观降温或趋势破位信号已触发：优先去弱留强并阶梯收缩仓位，新仓等待分歧出清。';
  } else if (isBull && temperature >= 52) {
    regimeZone = '主升顺势区';
    regimeNote =
      temperature >= 68
        ? '主升高温延续且未见客观降温信号：已有主线持仓顺势沿移动止盈线持有，新仓严控追高。'
        : '大盘处于多头主升通道且温度健康，顺势维持高配底仓并聚焦核心主线。';
  } else {
    regimeZone = '中线操作区';
    regimeNote = '指数处于震荡中线操作区，围绕中期支撑与主线结构均衡配置，严守单笔止损纪律。';
  }

  const stText = shortTermTemp != null ? `｜短线情绪 ${shortTermTemp} 分` : '';
  const ddText =
    drawdownPct >= 15
      ? `回撤 ${round2(drawdownPct)}%（≥15% 新增归零，存量总上限硬锁 ≤15%）`
      : drawdownPct >= 10
      ? `回撤 ${round2(drawdownPct)}%（10-15% 档系数 ×0.50）`
      : drawdownPct >= 5
      ? `回撤 ${round2(drawdownPct)}%（5-10% 档系数 ×0.75）`
      : `回撤 ${round2(drawdownPct)}%（0-5% 正常档系数 ×1.00）`;

  const formulaSteps = [
    `Layer 1 · 趋势通道基底：${layer1RegimeName} → 基底仓位 ${basePosPct}%（牛市封顶≤80% / 熊市隔离≤30%）`,
    `Layer 2 · 双温度计调节：整体温度 ${round2(temperature)}（${tempState}）${stText} → ${layer2Reason} → 市场仓位 ${marketPosPct}%`,
    `双线配比拆分：趋势底仓 ${trendCorePosPct}% + 短线博弈仓 ${shortTermPosPct}% = ${finalPosPct}%`,
    `Layer 3 · 个人回撤护栏：${ddText} → 最终参考仓位 ${finalPosPct}%`,
  ];

  return {
    basePosPct,
    marketPosPct,
    finalPosPct,
    prevFinalPosPct,
    trendCorePosPct,
    shortTermPosPct,
    regimeZone,
    regimeNote,
    coolingTriggers,
    numbExhaustion,
    drawdownFactor,
    newOrderAllowed,
    formulaSteps,
  };
}

// ----------------------------------------------------------------------------
// 11B. 仓位模型 v2（统一分母 × 波动率预算 σ*/σ × 市场压力折扣 q × 5% 调仓缓冲带 × 5 档色阶）
// ----------------------------------------------------------------------------

const REGIME_CONFIGS = {
  bull_main_wave: {
    id: 'bull_main_wave',
    name: '牛市主升',
    trendShareA: 0.55,
    relayShareB: 0.25,
  },
  structural_rotation: {
    id: 'structural_rotation',
    name: '结构轮动',
    trendShareA: 0.55,
    relayShareB: 0.1,
  },
  weak_choppy: {
    id: 'weak_choppy',
    name: '弱市震荡',
    trendShareA: 0.35,
    relayShareB: 0.05,
  },
  bear_liquidity_crunch: {
    id: 'bear_liquidity_crunch',
    name: '熊市枯竭',
    trendShareA: 0.2,
    relayShareB: 0.05,
  },
};

function normalizeRegimeOverride(raw) {
  const clean = String(raw || 'auto').trim().toLowerCase();
  if (clean && Object.prototype.hasOwnProperty.call(REGIME_CONFIGS, clean)) {
    return clean;
  }
  return 'auto';
}

/**
 * 5 档多色仓位语义色阶（前后端严格同步）
 */
function classifyPositionTier(posPct) {
  const p = Number.isFinite(Number(posPct)) ? Number(posPct) : 0;
  if (p <= 20) {
    return { tier: 1, key: 'defense', label: '极轻防守 / 熔断区', color: '#64748b' };
  }
  if (p <= 35) {
    return { tier: 2, key: 'cautious', label: '低仓试错 / 熊隔离', color: 'var(--teal)' };
  }
  if (p <= 55) {
    return { tier: 3, key: 'balanced', label: '中线均衡配置区', color: 'var(--navy)' };
  }
  if (p <= 70) {
    return { tier: 4, key: 'offensive', label: '偏多顺势持股区', color: 'var(--amber)' };
  }
  return { tier: 5, key: 'full', label: '主升满额进攻区', color: 'var(--crimson)' };
}

/**
 * 纯因果自动体制识别（仅使用 t 日及以前量价与温度特征）
 */
function detectMarketRegime(ctx = {}) {
  const close = Number(ctx.close);
  const ma20 = Number(ctx.ma20 || close);
  const ma60 = Number(ctx.ma60 || ma20);
  const ma20SlopePct = Number(ctx.ma20SlopePct || 0);
  const longTrendPct = clamp(Number(ctx.longTrendPct ?? 50), 0, 100);
  const temperature = clamp(Number(ctx.temperature ?? 50), 0, 100);
  const volDryDowntrend = Boolean(ctx.volDryDowntrend);

  const hasPrice = Number.isFinite(close) && Number.isFinite(ma20) && Number.isFinite(ma60) && ma20 > 0 && ma60 > 0;
  const isBear =
    hasPrice &&
    ((close < ma20 && close < ma60 && ma20 < ma60 && longTrendPct < 35 && temperature < 35) ||
      (close < ma20 && close < ma60 && ma20SlopePct <= -0.6 && longTrendPct < 40 && temperature < 30) ||
      (close < ma60 && volDryDowntrend && temperature < 35));

  if (isBear) return REGIME_CONFIGS.bear_liquidity_crunch;

  const isBullMain =
    Number.isFinite(close) &&
    close >= ma20 * 0.992 &&
    ma20 >= ma60 * 0.998 &&
    longTrendPct >= 58 &&
    ma20SlopePct >= 0.1 &&
    temperature >= 55;

  if (isBullMain) return REGIME_CONFIGS.bull_main_wave;

  const isStructural =
    Number.isFinite(close) &&
    ((close >= ma60 && longTrendPct >= 48) ||
      (close >= ma20 * 0.992 && ma20 >= ma60 * 0.992 && longTrendPct >= 46));

  if (isStructural) return REGIME_CONFIGS.structural_rotation;

  return REGIME_CONFIGS.weak_choppy;
}

function buildDefaultStressEvidences(market = 'CN', meta = null) {
  const mkt = normalizeMarket(market);
  const maxIvDate = meta && typeof meta.maxIvDate === 'string' && meta.maxIvDate ? meta.maxIvDate : null;
  const ivLabel = mkt === 'CN' ? '300ETF波动' : mkt === 'HK' ? '恒指波幅' : '标普VIX';
  const ivMissingValue = maxIvDate
    ? `本地${ivLabel}更新至 ${maxIvDate}，当日暂缺`
    : mkt === 'CN'
    ? '本地隐含波动未接入（绝不代入美股VIX）'
    : '本地隐含波动与信用利差待接入';
  return [
    {
      id: 'sell_impact',
      label: '卖出冲击',
      triggered: false,
      available: false,
      value: '待接入个股成交冲击序列',
      threshold: '分位≥90 且下跌家数≥65%',
    },
    {
      id: 'crowding_fade',
      label: '拥挤松动',
      triggered: false,
      available: false,
      value: '待接入前十成交集中度',
      threshold: '集中度分位≥90 且广度5日降≥10分',
    },
    {
      id: 'protection_credit',
      label: '保护/信用压力',
      triggered: false,
      available: false,
      value: ivMissingValue,
      threshold: '本地波动或信用分位≥90 且5日上行',
    },
  ];
}

function normalizeStressEvidences(rawEvidences, market = 'CN') {
  const defaults = buildDefaultStressEvidences(market);
  if (!rawEvidences) return defaults;

  if (Array.isArray(rawEvidences) && rawEvidences.length > 0) {
    const byId = new Map(rawEvidences.filter((e) => e && e.id).map((e) => [String(e.id), e]));
    return defaults.map((def) => {
      const hit = byId.get(def.id);
      if (!hit) return def;
      const available = hit.available === false ? false : typeof hit.triggered === 'boolean';
      const triggered = available ? hit.triggered : false;
      return {
        id: def.id,
        label: String(hit.label || def.label),
        triggered,
        available,
        value: String(hit.value ?? (available ? (triggered ? '已触发' : '正常') : def.value)),
        threshold: String(hit.threshold || def.threshold),
      };
    });
  }

  if (typeof rawEvidences === 'object') {
    const e1Avail = rawEvidences.sellImpactAvailable === false ? false : typeof rawEvidences.sellImpactTriggered === 'boolean';
    const e2Avail = rawEvidences.crowdingFadeAvailable === false ? false : typeof rawEvidences.crowdingFadeTriggered === 'boolean';
    const e3Avail = rawEvidences.protectionCreditAvailable === false ? false : typeof rawEvidences.protectionCreditTriggered === 'boolean';
    const e1Trig = e1Avail ? rawEvidences.sellImpactTriggered : false;
    const e2Trig = e2Avail ? rawEvidences.crowdingFadeTriggered : false;
    const e3Trig = e3Avail ? rawEvidences.protectionCreditTriggered : false;
    return [
      {
        ...defaults[0],
        available: e1Avail,
        triggered: e1Trig,
        value: String(rawEvidences.sellImpactValue ?? (e1Avail ? (e1Trig ? '高位触发' : '正常') : defaults[0].value)),
      },
      {
        ...defaults[1],
        available: e2Avail,
        triggered: e2Trig,
        value: String(rawEvidences.crowdingFadeValue ?? (e2Avail ? (e2Trig ? '高位触发' : '正常') : defaults[1].value)),
      },
      {
        ...defaults[2],
        available: e3Avail,
        triggered: e3Trig,
        value: String(rawEvidences.protectionCreditValue ?? (e3Avail ? (e3Trig ? '高位触发' : '正常') : defaults[2].value)),
      },
    ];
  }

  return defaults;
}

/**
 * 市场级压力 2 日因果确认 / 2 日因果解除状态机（严格三值逻辑 TRUE / FALSE / UNKNOWN）：
 * - 需 (证据1 卖出冲击 || 证据2 拥挤松动) && 证据3 本地保护/信用压力 连续 2 日明确为 TRUE -> confirmed (q = 0.5)
 * - 解除需连续 2 个可明确判为 FALSE 的交易日 -> normal (q = 1.0)
 * - 任一关键组合落入 UNKNOWN（含本地证据缺失、或 e1=FALSE & e2=UNKNOWN & e3=TRUE 等不可证伪场景）：
 *   诚实报 stressStatus = 'unverified'，清零 confirmStreak/releaseStreak（严禁跨缺失日拼接连击），
 *   但保留上次已确认的 confirmed 防守态（已确认时继续 q = 0.5，未确认时 q = 1.0）。
 */
function stepMarketStressState(prevState = null, rawEvidences = null, market = 'CN') {
  const prev = {
    confirmed: Boolean(prevState?.confirmed),
    confirmStreak: Math.max(0, Math.floor(Number(prevState?.confirmStreak) || 0)),
    releaseStreak: Math.max(0, Math.floor(Number(prevState?.releaseStreak) || 0)),
  };
  const evidences = normalizeStressEvidences(rawEvidences, market);
  const e1 = evidences[0];
  const e2 = evidences[1];
  const e3 = evidences[2];

  const toTri = (ev) => (!ev.available ? 'UNKNOWN' : ev.triggered ? 'TRUE' : 'FALSE');
  const or3 = (a, b) => (a === 'TRUE' || b === 'TRUE' ? 'TRUE' : a === 'FALSE' && b === 'FALSE' ? 'FALSE' : 'UNKNOWN');
  const and3 = (a, b) => (a === 'FALSE' || b === 'FALSE' ? 'FALSE' : a === 'TRUE' && b === 'TRUE' ? 'TRUE' : 'UNKNOWN');

  const v1 = toTri(e1);
  const v2 = toTri(e2);
  const v3 = toTri(e3);
  const jointTri = and3(or3(v1, v2), v3);

  if (jointTri === 'UNKNOWN') {
    return {
      stressDiscountQ: prev.confirmed ? 0.5 : 1.0,
      stressStatus: 'unverified',
      stressEvidences: evidences,
      nextState: {
        confirmed: prev.confirmed,
        confirmStreak: 0,
        releaseStreak: 0,
      },
    };
  }

  const jointToday = jointTri === 'TRUE';
  let confirmed = prev.confirmed;
  let confirmStreak = prev.confirmStreak;
  let releaseStreak = prev.releaseStreak;

  if (!confirmed) {
    if (jointToday) {
      confirmStreak += 1;
      releaseStreak = 0;
      if (confirmStreak >= 2) confirmed = true;
    } else {
      confirmStreak = 0;
      releaseStreak = 0;
    }
  } else if (!jointToday) {
    releaseStreak += 1;
    confirmStreak = 0;
    if (releaseStreak >= 2) confirmed = false;
  } else {
    releaseStreak = 0;
    confirmStreak = Math.max(2, confirmStreak);
  }

  return {
    stressDiscountQ: confirmed ? 0.5 : 1.0,
    stressStatus: confirmed ? 'confirmed' : 'normal',
    stressEvidences: evidences,
    nextState: { confirmed, confirmStreak, releaseStreak },
  };
}

/**
 * 仓位模型 v2 纯函数（严格对齐 00 文档与跨泳道契约）：
 * - u = A * a * (0.40 + 0.60 * T / 100)
 * - s = (market === 'CN' && relayGateOpen && S != null) ? A * b * (S / 100) : 0
 * - volCap = sigma > 0 ? (targetVolPct / 100) / sigma : A
 * - C = min(A * q, volCap)（保守向下截断至 2 位小数，严禁向上舍入放松硬帽）
 * - k = (u + s) > 0 ? min(1, C / (u + s)) : 1
 * - 个人回撤护栏：0-5% ×1.0 / 5-10% ×0.75 / 10-15% ×0.50 / ≥15% 系数 0（newOrderAllowed=false，存量上限硬锁 ≤15% 且严禁上调低仓）
 * - 5 个百分点调仓缓冲带（Deadband）：变动 <5% 且未超硬上限时维持前日执行仓位及双线拆分；接力关闸释放的短线仓位留存现金绝不转入趋势仓
 */
function computePositionV2(ctx = {}) {
  const market = normalizeMarket(ctx.market || 'CN');
  const accountShareA = clamp(Number(ctx.accountShareA ?? 1.0), 0, 1);
  const rawTv = Number(ctx.targetVolPct);
  const targetVolPct = Number.isFinite(rawTv) && rawTv > 0 ? round2(clamp(rawTv, 4, 30)) : 10;
  const regimeOverride = normalizeRegimeOverride(ctx.regimeOverride ?? ctx.regime ?? 'auto');

  const detectedRegime = detectMarketRegime(ctx);
  const activeRegime = regimeOverride !== 'auto' ? REGIME_CONFIGS[regimeOverride] : detectedRegime;
  const regimeSource = regimeOverride !== 'auto' ? 'manual' : 'auto';
  const trendShareA = activeRegime.trendShareA;
  const relayShareB = activeRegime.relayShareB;

  const temperature = clamp(Number(ctx.temperature ?? 50), 0, 100);
  const ema5 = clamp(Number(ctx.ema5 ?? temperature), 0, 100);
  const tempState = String(ctx.tempState || (temperature >= ema5 ? '↑升温' : '↓降温'));
  const coolConfirm = Boolean(ctx.coolConfirm);
  const tempDrop5d = Number(ctx.tempDrop5d || 0);
  const close = Number(ctx.close);
  const prevClose = Number.isFinite(Number(ctx.prevClose)) ? Number(ctx.prevClose) : close;
  const ma20 = Number(ctx.ma20 || close || 0);
  const prevMa20 = Number.isFinite(Number(ctx.prevMa20)) ? Number(ctx.prevMa20) : ma20;
  const lowerChannel = Number.isFinite(Number(ctx.lowerChannel)) ? Number(ctx.lowerChannel) : null;

  const tf = ctx.tf === 'week' ? 'week' : 'day';
  const shortTermApplicable = market === 'CN' && tf !== 'week';
  const shortTermTemp = shortTermApplicable ? round2OrNull(ctx.shortTermTemp) : null;
  const lossInflection = shortTermApplicable && Boolean(ctx.lossInflection);
  const numbExhaustion = shortTermApplicable && Boolean(ctx.numbExhaustion);

  const explicitRelayRiskBlock = Boolean(
    shortTermApplicable && (lossInflection || numbExhaustion || (shortTermTemp != null && ctx.relayGateOpen === false))
  );
  let relayGateOpen;
  let relayBlockReason = null;
  if (!shortTermApplicable) {
    relayGateOpen = false;
    relayBlockReason =
      tf === 'week' && market === 'CN'
        ? '周K视角不叠加日度短线接力模型'
        : '港美股不适用 A 股涨跌停短线接力模型';
  } else if (explicitRelayRiskBlock) {
    relayGateOpen = false;
    relayBlockReason =
      ctx.relayBlockReason ||
      (lossInflection && numbExhaustion
        ? '亏钱效应拐点与无量阴跌共振：新增接力关闸（不清零趋势底仓）'
        : lossInflection
        ? '触发亏钱效应拐点：新增接力关闸（不清零趋势底仓）'
        : numbExhaustion
        ? '触发无量阴跌防守拦截：新增接力关闸（不清零趋势底仓）'
        : '短线接力开关关闭：新增接力置 0');
  } else if (shortTermTemp == null) {
    // 缺当日短线接力读数时 fail-closed 置关闸，释放前日短线仓留现金
    relayGateOpen = false;
    relayBlockReason = ctx.relayBlockReason || '当日短线接力数据暂缺：新增接力置 0（不清零趋势底仓）';
  } else {
    relayGateOpen = true;
  }

  // 客观降温信号列表（透明呈现，不重复扣减温度公式）
  const coolingTriggers = [];
  if (coolConfirm && tempDrop5d >= 8) {
    coolingTriggers.push(`整体温度较5日高点回落 ${round2(tempDrop5d)} 分且跌破5日平滑线`);
  } else if (coolConfirm) {
    coolingTriggers.push('触发客观降温确认信号');
  }
  if (Number.isFinite(close) && ma20 > 0 && close < ma20 * 0.992 && prevClose >= prevMa20 * 0.992) {
    coolingTriggers.push('收盘有效跌破 MA20 波段生命线');
  } else if (Number.isFinite(close) && lowerChannel != null && close < lowerChannel) {
    coolingTriggers.push('收盘跌破动态趋势通道下沿');
  }
  if (shortTermApplicable && lossInflection) {
    coolingTriggers.push('短线亏钱效应拐点：新增接力关闸');
  }
  if (shortTermApplicable && numbExhaustion) {
    coolingTriggers.push('市场无量阴跌：新增接力关闸');
  }

  // 1) 候选上限 u 与 s（相对参考资本 V 的比例）
  const u = accountShareA * trendShareA * (0.4 + 0.6 * (temperature / 100));
  const s =
    shortTermApplicable && relayGateOpen && shortTermTemp != null
      ? accountShareA * relayShareB * (shortTermTemp / 100)
      : 0;

  // 2) 波动率预算 σ* / σ
  const rawSigma =
    ctx.sigma != null && Number.isFinite(Number(ctx.sigma))
      ? Number(ctx.sigma)
      : ctx.sigmaPct != null && Number.isFinite(Number(ctx.sigmaPct))
      ? Number(ctx.sigmaPct) / 100
      : null;
  const hasSigma = rawSigma !== null && Number.isFinite(rawSigma) && rawSigma > 1e-8;
  const sigmaPct = hasSigma ? round2(rawSigma * 100) : null;
  const volCap = hasSigma ? targetVolPct / 100 / rawSigma : accountShareA;
  const volCapPct = hasSigma ? round2(volCap * 100) : null;

  // 3) 市场压力折扣 q ∈ {1.0, 0.5}
  let stressDiscountQ;
  let stressStatus;
  let stressEvidences;
  let nextStressState;
  if (ctx.stressDiscountQ !== undefined && ctx.stressDiscountQ !== null && Number.isFinite(Number(ctx.stressDiscountQ))) {
    stressDiscountQ = Number(ctx.stressDiscountQ) <= 0.75 ? 0.5 : 1.0;
    stressEvidences = normalizeStressEvidences(ctx.stressEvidences, market);
    stressStatus =
      ctx.stressStatus ||
      (stressDiscountQ < 1 ? 'confirmed' : ctx.stressEvidences ? 'normal' : 'unverified');
    nextStressState = {
      confirmed: stressDiscountQ < 1,
      confirmStreak: stressDiscountQ < 1 ? 2 : 0,
      releaseStreak: 0,
    };
  } else {
    const stepped = stepMarketStressState(ctx.stressState, ctx.stressEvidences, market);
    stressDiscountQ = stepped.stressDiscountQ;
    stressStatus = stepped.stressStatus;
    stressEvidences = stepped.stressEvidences;
    nextStressState = stepped.nextState;
  }

  // 4) 组合风险上限 C（保守向下截断 floor2）与共同缩放因子 k
  const stressCap = accountShareA * stressDiscountQ;
  const C = Math.min(stressCap, volCap);
  const totalRaw = u + s;
  const scaleK = totalRaw > 0 ? Math.min(1, C / totalRaw) : 1;

  const theoreticalTrendPreDd = scaleK * u;
  const theoreticalShortPreDd = scaleK * s;
  const theoreticalPreDd = theoreticalTrendPreDd + theoreticalShortPreDd;

  const rawTrendCandidatePct = round2(u * 100);
  const rawShortCandidatePct = round2(s * 100);
  const hardCapPreDdPct = floor2(C * 100);
  const theoreticalPreDdPct = Math.min(hardCapPreDdPct, round2(theoreticalPreDd * 100));
  const theoreticalShortPreDdPct = Math.min(theoreticalPreDdPct, round2(theoreticalShortPreDd * 100));
  const theoreticalTrendPreDdPct = round2(Math.max(0, theoreticalPreDdPct - theoreticalShortPreDdPct));

  // 5) 个人净值回撤护栏（M:214 / M:300，入模前统一 round2 防止边界档位与展示不一致）
  const drawdownPct = round2(clamp(Number(ctx.drawdownPct) || 0, 0, 100));
  let drawdownFactor = 1.0;
  let newOrderAllowed = true;
  let hardCapPct = hardCapPreDdPct;
  let theoreticalPosPct = theoreticalPreDdPct;
  let theoreticalShortPosPct = theoreticalShortPreDdPct;
  let theoreticalTrendPosPct = theoreticalTrendPreDdPct;

  if (drawdownPct >= 15) {
    drawdownFactor = 0;
    newOrderAllowed = false;
    hardCapPct = floor2(Math.min(C * 100, 15));
    theoreticalPosPct = Math.min(hardCapPct, round2(Math.min(theoreticalPreDdPct, 15)));
    if (theoreticalPreDdPct > 0) {
      const ddScale = theoreticalPosPct / theoreticalPreDdPct;
      theoreticalShortPosPct = Math.min(theoreticalPosPct, round2(theoreticalShortPreDdPct * ddScale));
      theoreticalTrendPosPct = round2(Math.max(0, theoreticalPosPct - theoreticalShortPosPct));
    } else {
      theoreticalShortPosPct = 0;
      theoreticalTrendPosPct = 0;
    }
  } else if (drawdownPct >= 10) {
    drawdownFactor = 0.5;
    hardCapPct = floor2(C * 100 * 0.5);
    theoreticalPosPct = Math.min(hardCapPct, round2(theoreticalPreDdPct * 0.5));
    theoreticalShortPosPct = Math.min(theoreticalPosPct, round2(theoreticalShortPreDdPct * 0.5));
    theoreticalTrendPosPct = round2(Math.max(0, theoreticalPosPct - theoreticalShortPosPct));
  } else if (drawdownPct >= 5) {
    drawdownFactor = 0.75;
    hardCapPct = floor2(C * 100 * 0.75);
    theoreticalPosPct = Math.min(hardCapPct, round2(theoreticalPreDdPct * 0.75));
    theoreticalShortPosPct = Math.min(theoreticalPosPct, round2(theoreticalShortPreDdPct * 0.75));
    theoreticalTrendPosPct = round2(Math.max(0, theoreticalPosPct - theoreticalShortPosPct));
  }

  // 6) 逐日递推 5 个百分点调仓缓冲带（Deadband）+ 双线拆分保真 + 关闸留现金 + 回撤≥15% 严禁上调
  let prevExecutedPosPct = round2OrNull(ctx.prevExecutedPosPct ?? ctx.prevFinalPosPct);
  const rawPrevTrend = round2OrNull(ctx.prevTrendPosPct ?? ctx.prevTrendCorePosPct);
  const rawPrevShort = round2OrNull(ctx.prevShortPosPct ?? ctx.prevShortTermPosPct);
  if (prevExecutedPosPct == null && (rawPrevTrend != null || rawPrevShort != null)) {
    prevExecutedPosPct = round2(Math.max(0, rawPrevTrend ?? 0) + Math.max(0, rawPrevShort ?? 0));
  }
  const deadbandPct = Number.isFinite(Number(ctx.deadbandPct)) ? Math.max(0, Number(ctx.deadbandPct)) : 5;

  let prevTrend = null;
  let prevShort = null;
  if (prevExecutedPosPct != null) {
    if (rawPrevTrend != null && rawPrevShort != null) {
      prevShort = round2(clamp(rawPrevShort, 0, prevExecutedPosPct));
      prevTrend = round2(Math.max(0, prevExecutedPosPct - prevShort));
    } else if (rawPrevShort != null) {
      prevShort = round2(clamp(rawPrevShort, 0, prevExecutedPosPct));
      prevTrend = round2(Math.max(0, prevExecutedPosPct - prevShort));
    } else if (rawPrevTrend != null) {
      prevTrend = round2(clamp(rawPrevTrend, 0, prevExecutedPosPct));
      prevShort = round2(Math.max(0, prevExecutedPosPct - prevTrend));
    }
  }

  const preserveHoldSplit = (heldTotal) => {
    if (prevTrend != null && prevShort != null) {
      return { trend: prevTrend, short: prevShort };
    }
    if (!shortTermApplicable || !relayGateOpen || theoreticalShortPosPct <= 0 || theoreticalPosPct <= 0) {
      return { trend: heldTotal, short: 0 };
    }
    const st = round2(heldTotal * (theoreticalShortPosPct / theoreticalPosPct));
    return { trend: round2(Math.max(0, heldTotal - st)), short: st };
  };

  let executedPosPct;
  let trendCorePosPct;
  let shortTermPosPct;
  let rebalanceTriggered;
  let rebalanceReason;

  if (prevExecutedPosPct == null) {
    executedPosPct = theoreticalPosPct;
    trendCorePosPct = theoreticalTrendPosPct;
    shortTermPosPct = theoreticalShortPosPct;
    rebalanceTriggered = true;
    rebalanceReason = '首日初始化参考仓位';
  } else {
    const relayReleased = Boolean(prevShort != null && prevShort > 0 && (!shortTermApplicable || !relayGateOpen));
    const diff = round2(theoreticalPosPct - prevExecutedPosPct);
    const absDiff = Math.abs(diff);

    if (!newOrderAllowed) {
      // 回撤 >= 15%（停买护栏生效）：严禁单线或总仓净加仓（各线严格只减不增）
      const baseShort = prevShort ?? 0;
      const baseTrend = prevTrend ?? round2(Math.max(0, prevExecutedPosPct - baseShort));
      const availShort = !shortTermApplicable || !relayGateOpen ? 0 : baseShort;
      const availTrend = baseTrend;
      const availTotal = round2(availTrend + availShort);

      if (availTotal > hardCapPct + 1e-9) {
        const scale = availTotal > 0 ? hardCapPct / availTotal : 0;
        let nextShort = Math.min(availShort, round2(availShort * scale));
        let nextTrend = Math.min(availTrend, round2(hardCapPct - nextShort));
        if (nextTrend + nextShort > hardCapPct + 1e-9) {
          nextShort = round2(Math.max(0, hardCapPct - nextTrend));
        }
        shortTermPosPct = nextShort;
        trendCorePosPct = nextTrend;
        executedPosPct = round2(trendCorePosPct + shortTermPosPct);
        rebalanceTriggered = true;
        rebalanceReason = `账户回撤≥15%：前日仓位 ${prevExecutedPosPct}% 超出存量硬上限 ${hardCapPct}%，各线只减不增压降至 ${executedPosPct}%`;
      } else if (relayReleased) {
        shortTermPosPct = 0;
        if (theoreticalTrendPosPct < availTrend - 1e-9 && availTrend - theoreticalTrendPosPct >= deadbandPct - 1e-9) {
          trendCorePosPct = theoreticalTrendPosPct;
        } else {
          trendCorePosPct = availTrend;
        }
        executedPosPct = trendCorePosPct;
        rebalanceTriggered = true;
        rebalanceReason = `账户回撤≥15%且接力关闸：释放短线仓 ${prevShort}% 留存现金并禁止新增，参考仓位降至 ${executedPosPct}%`;
      } else if (theoreticalPosPct < availTotal - 1e-9 && availTotal - theoreticalPosPct >= deadbandPct - 1e-9) {
        let nextShort = Math.min(availShort, theoreticalShortPosPct);
        let nextTrend = Math.min(availTrend, theoreticalTrendPosPct);
        if (nextTrend + nextShort > theoreticalPosPct + 1e-9) {
          nextShort = round2(Math.max(0, theoreticalPosPct - nextTrend));
        }
        shortTermPosPct = nextShort;
        trendCorePosPct = nextTrend;
        executedPosPct = round2(trendCorePosPct + shortTermPosPct);
        rebalanceTriggered = true;
        rebalanceReason = `账户回撤≥15%：理论仓位降至 ${theoreticalPosPct}%（降幅≥${deadbandPct}% 缓冲带），各线只减不增调降至 ${executedPosPct}%`;
      } else {
        trendCorePosPct = availTrend;
        shortTermPosPct = availShort;
        executedPosPct = availTotal;
        rebalanceTriggered = false;
        rebalanceReason =
          theoreticalPosPct > prevExecutedPosPct + 1e-9
            ? `账户回撤≥15% 停买护栏生效（新增归零）：严禁将前日仓位 ${prevExecutedPosPct}% 上调至 ${theoreticalPosPct}%，维持原仓位`
            : `账户回撤≥15% 停买护栏生效：理论仓位 ${theoreticalPosPct}% 偏离前日 ${prevExecutedPosPct}% 仅 ${round2(absDiff)}%（<${deadbandPct}% 缓冲带），维持原仓位`;
      }
    } else if (prevExecutedPosPct > hardCapPct + 1e-9) {
      executedPosPct = theoreticalPosPct;
      trendCorePosPct = theoreticalTrendPosPct;
      shortTermPosPct = theoreticalShortPosPct;
      rebalanceTriggered = true;
      rebalanceReason = `前日仓位 ${prevExecutedPosPct}% 突破风险硬上限 ${hardCapPct}%，跳过缓冲带立即下调至 ${theoreticalPosPct}%`;
    } else if (relayReleased) {
      // 接力关闸时，前日短线仓释放留存现金，绝不静默转入趋势底仓！
      shortTermPosPct = 0;
      const trendDiff = Math.abs(theoreticalTrendPosPct - prevTrend);
      if (prevTrend > hardCapPct + 1e-9 || trendDiff >= deadbandPct - 1e-9) {
        trendCorePosPct = theoreticalTrendPosPct;
      } else {
        trendCorePosPct = prevTrend;
      }
      executedPosPct = trendCorePosPct;
      rebalanceTriggered = true;
      rebalanceReason = `接力关闸释放短线仓 ${prevShort}% 留存现金（不转入趋势仓），执行参考仓位降至 ${executedPosPct}%`;
    } else if (absDiff >= deadbandPct - 1e-9) {
      executedPosPct = theoreticalPosPct;
      trendCorePosPct = theoreticalTrendPosPct;
      shortTermPosPct = theoreticalShortPosPct;
      rebalanceTriggered = true;
      rebalanceReason = `理论仓位变动 ${diff >= 0 ? '+' : ''}${diff}%（≥${deadbandPct}% 缓冲带），触发调仓至 ${theoreticalPosPct}%`;
    } else {
      executedPosPct = prevExecutedPosPct;
      const kept = preserveHoldSplit(executedPosPct);
      trendCorePosPct = kept.trend;
      shortTermPosPct = kept.short;
      rebalanceTriggered = false;
      rebalanceReason = `理论仓位 ${theoreticalPosPct}% 偏离前日 ${prevExecutedPosPct}% 仅 ${round2(absDiff)}%（<${deadbandPct}% 缓冲带），维持原仓位控换手`;
    }
  }

  // 7) 主导约束瓶颈识别
  let bindingConstraint;
  let bindingConstraintDetail;
  if (drawdownPct >= 15) {
    bindingConstraint = '个人回撤护栏';
    bindingConstraintDetail = `账户回撤 ${round2(drawdownPct)}% ≥ 15%：新增买入归零，存量总上限硬锁 ≤15%`;
  } else if (drawdownPct >= 5) {
    bindingConstraint = '个人回撤护栏';
    bindingConstraintDetail = `账户回撤 ${round2(drawdownPct)}% 触发阶梯降档（×${drawdownFactor}），理论仓位由 ${theoreticalPreDdPct}% 降至 ${theoreticalPosPct}%`;
  } else if (scaleK < 1 - 1e-6) {
    if (stressDiscountQ < 1 && stressCap <= volCap + 1e-9) {
      bindingConstraint = '市场压力折扣';
      bindingConstraintDetail =
        stressStatus === 'unverified'
          ? `压力证据暂未完整核实，延续已确认防守约束（q=0.5），风险上限 C=${hardCapPreDdPct}% 将候选总仓 ${round2(totalRaw * 100)}% 同比缩放至 ${theoreticalPreDdPct}%`
          : `两日确认市场级压力（q=0.5），风险上限 C=${hardCapPreDdPct}% 将候选总仓 ${round2(totalRaw * 100)}% 同比缩放至 ${theoreticalPreDdPct}%`;
    } else if (hasSigma && volCap <= stressCap + 1e-9) {
      bindingConstraint = '波动率预算';
      bindingConstraintDetail = `目标波动 ${targetVolPct}% / 满仓波动 ${sigmaPct}% = 波动上限 ${volCapPct}%，约束候选总仓 ${round2(totalRaw * 100)}%`;
    } else {
      bindingConstraint = '体制上限';
      bindingConstraintDetail = `受可用资本上限 ${hardCapPreDdPct}% 约束（缩放系数 ${round2(scaleK)}）`;
    }
  } else if (explicitRelayRiskBlock) {
    bindingConstraint = '接力风控关闸';
    bindingConstraintDetail = `${relayBlockReason}；趋势仓仍按「${activeRegime.name}」与温度 ${round2(temperature)} 计算为 ${theoreticalTrendPosPct}%`;
  } else if (temperature >= 95) {
    bindingConstraint = '体制上限';
    bindingConstraintDetail = `当前体制「${activeRegime.name}」配额接近满额（趋势 ${Math.round(trendShareA * 100)}%${shortTermApplicable ? ` / 接力 ${Math.round(relayShareB * 100)}%` : ''}）`;
  } else {
    bindingConstraint = '温度上限';
    bindingConstraintDetail = `由市场温度 ${round2(temperature)} 与「${activeRegime.name}」共同决定候选仓位 ${theoreticalPreDdPct}%${volCapPct != null ? `（未触及波动上限 ${volCapPct}%）` : ''}`;
  }

  // 8) 兼容 4 枚举大盘状态区与自然中文说明（严格反映大盘自身温度/趋势/降温状态，与个人波动率预算及账户回撤护栏解耦）
  const isColdTemp = temperature < 30;
  const isBearFreeze =
    activeRegime.id === 'bear_liquidity_crunch' &&
    (temperature < 35 || numbExhaustion || Boolean(ctx.volDryDowntrend));
  const isNumbFreeze = shortTermApplicable && numbExhaustion && temperature < 40;
  const isBearWarming = activeRegime.id === 'bear_liquidity_crunch' && !isBearFreeze;
  const hasObjectiveCooling = coolConfirm || coolingTriggers.length > 0;

  let regimeZone;
  let regimeNote;
  if (isColdTemp || isBearFreeze || isNumbFreeze) {
    regimeZone = '防守冰点区';
    regimeNote = isBearFreeze
      ? '市场处于熊市枯竭且温度偏冷区间，严守低配趋势上限并保留现金缓冲，等待广度与承接改善。'
      : isNumbFreeze
      ? '市场触发无量阴跌防守状态：以现金防守为主，耐心等待放量承接或广度企稳。'
      : '整体温度处于低温防守区间，优先控险并观察放量承接与广度回升信号。';
  } else if (hasObjectiveCooling || isBearWarming) {
    regimeZone = '降温收缩区';
    regimeNote =
      isBearWarming && !hasObjectiveCooling
        ? '体制仍处熊市低配区间但温度已脱离冰点，先按低配上限防守并观察能否收复中期均线。'
        : '客观降温或风控信号已触发：新单控制追高，结合 5% 调仓缓冲带与风险上限复核持仓。';
  } else if (
    (activeRegime.id === 'bull_main_wave' && temperature >= 52) ||
    (activeRegime.id === 'structural_rotation' && temperature >= 60)
  ) {
    regimeZone = '主升顺势区';
    regimeNote =
      temperature >= 70
        ? '高温顺势延续：已有趋势仓沿失效位跟踪不机械砍仓，新单严控追高并关注广度是否发散。'
        : '大盘处于多头顺势区间且温度健康，按波动率预算与体制上限均衡持股。';
  } else {
    regimeZone = '中线操作区';
    regimeNote =
      activeRegime.id === 'weak_choppy'
        ? '市场处于弱市震荡修复区（温度已脱离冰点），按弱市低配上限与波动率预算轻仓应对、不盲目追高。'
        : '市场处于结构震荡中线区，按温度截距、波动率预算与 5% 缓冲带平稳管理仓位。';
  }
  if (drawdownPct >= 15) {
    regimeNote = `${regimeNote}（提示：个人账户回撤已触及 ≥15% 停买护栏，新增归零、存量上限硬锁 ≤15%。）`;
  }

  const denominatorLabel =
    ctx.denominatorLabel ||
    (accountShareA === 1
      ? '证券账户净值口径 (A=100%)'
      : `统一参考资本口径 (A=${round2(accountShareA * 100)}%)`);

  const positionTier = classifyPositionTier(executedPosPct);
  const basePosPct = round2(accountShareA * trendShareA * 100);

  const stressDesc =
    stressStatus === 'confirmed'
      ? `两日确认市场压力 (q=${stressDiscountQ.toFixed(1)})`
      : stressStatus === 'normal'
      ? `市场压力正常 (q=${stressDiscountQ.toFixed(1)})`
      : stressDiscountQ < 1
      ? `压力证据未完整核实，延续已确认防守约束 (q=${stressDiscountQ.toFixed(1)})`
      : `压力证据未完整核实 (暂按 q=${stressDiscountQ.toFixed(1)})`;

  const ddDesc =
    drawdownPct >= 15
      ? `回撤 ${round2(drawdownPct)}%（≥15% 新增归零，存量总上限硬锁 ≤15%）`
      : drawdownPct >= 10
      ? `回撤 ${round2(drawdownPct)}%（10-15% 档系数 ×0.50）`
      : drawdownPct >= 5
      ? `回撤 ${round2(drawdownPct)}%（5-10% 档系数 ×0.75）`
      : `回撤 ${round2(drawdownPct)}%（0-5% 正常档 ×1.00）`;

  const shortCandidateStepText = !shortTermApplicable
    ? tf === 'week' && market === 'CN'
      ? '；周K视角不叠加日度短线接力 → s=0%'
      : '；港美股接力不适用 → s=0%'
    : explicitRelayRiskBlock
    ? '；接力关闸 → s=0%'
    : shortTermTemp == null
    ? '；短线缺值 → 接力 s=0%'
    : `；短线 S=${shortTermTemp} → 接力候选 s=${rawShortCandidatePct}%`;

  const formulaSteps = [
    `体制与分母：${activeRegime.name}（${regimeSource === 'manual' ? '手动覆写' : '自动识别'}，趋势 a=${Math.round(trendShareA * 100)}%${shortTermApplicable ? ` / 接力 b=${Math.round(relayShareB * 100)}%` : ' / 接力不适用'}，${denominatorLabel}）`,
    `候选上限：温度 T=${round2(temperature)}（${tempState}）→ 趋势候选 u=${rawTrendCandidatePct}%${shortCandidateStepText}`,
    `波动与压力上限：${hasSigma ? `目标波动 ${targetVolPct}% / 满仓波动 ${sigmaPct}% = 波动上限 ${volCapPct}%` : '波动率预热中'}，${stressDesc} → 组合硬上限 C=${hardCapPreDdPct}%（缩放系数 k=${round4(scaleK)}）`,
    `回撤护栏与 5% 缓冲带：${ddDesc} → 理论仓位 ${theoreticalPosPct}%，${rebalanceReason} → 执行参考仓位 ${executedPosPct}%（趋势 ${trendCorePosPct}% + 短线 ${shortTermPosPct}%）`,
  ];

  const result = {
    modelVersion: 'v2',
    basePosPct,
    marketPosPct: theoreticalPreDdPct,
    finalPosPct: executedPosPct,
    prevFinalPosPct: prevExecutedPosPct,
    trendCorePosPct,
    shortTermPosPct,
    regimeZone,
    regimeNote,
    coolingTriggers,
    numbExhaustion,
    drawdownFactor,
    formulaSteps,
    regimeId: activeRegime.id,
    regimeName: activeRegime.name,
    regimeSource,
    detectedRegimeId: detectedRegime.id,
    trendShareA,
    relayShareB,
    accountShareA: round4(accountShareA),
    denominatorLabel,
    sigmaPct,
    targetVolPct,
    volCapPct,
    stressDiscountQ,
    stressStatus,
    stressEvidences,
    hardCapPct,
    rawTrendCandidatePct,
    rawShortCandidatePct,
    scaleK: round4(scaleK),
    theoreticalTrendPosPct,
    theoreticalShortPosPct,
    theoreticalPosPct,
    executedPosPct,
    rebalanceTriggered,
    rebalanceReason,
    legacyPosPct: executedPosPct,
    benchmarkFixed50Pct: 50,
    bindingConstraint,
    bindingConstraintDetail,
    shortTermApplicable,
    relayGateOpen,
    relayBlockReason,
    newOrderAllowed,
    positionTier,
  };

  Object.defineProperty(result, 'nextStressState', {
    value: nextStressState,
    enumerable: false,
  });

  return result;
}

function computeComparisonStats(windowSeries) {
  if (!Array.isArray(windowSeries) || !windowSeries.length) {
    return {
      v2AvgPosPct: 0,
      v1AvgPosPct: 0,
      v2TurnoverPct: 0,
      v1TurnoverPct: 0,
      v2RebalanceDays: 0,
      v1RebalanceDays: 0,
    };
  }
  let v2Sum = 0;
  let v1Sum = 0;
  let v2Turnover = 0;
  let v1Turnover = 0;
  let v2RebalanceDays = 0;
  let v1RebalanceDays = 0;

  for (let i = 0; i < windowSeries.length; i++) {
    const p = windowSeries[i].position || {};
    const v2 = Number(p.executedPosPct ?? p.finalPosPct ?? 0);
    const v1 = Number(p.legacyPosPct ?? v2);
    v2Sum += v2;
    v1Sum += v1;
    if (i > 0) {
      const prevP = windowSeries[i - 1].position || {};
      const prevV2 = Number(prevP.executedPosPct ?? prevP.finalPosPct ?? 0);
      const prevV1 = Number(prevP.legacyPosPct ?? prevV2);
      const d2 = Math.abs(v2 - prevV2);
      const d1 = Math.abs(v1 - prevV1);
      v2Turnover += d2;
      v1Turnover += d1;
      if (d2 >= 0.01 - 1e-9) v2RebalanceDays += 1;
      if (d1 >= 0.01 - 1e-9) v1RebalanceDays += 1;
    }
  }
  const len = windowSeries.length;
  return {
    v2AvgPosPct: round2(v2Sum / len),
    v1AvgPosPct: round2(v1Sum / len),
    v2TurnoverPct: round2(v2Turnover),
    v1TurnoverPct: round2(v1Turnover),
    v2RebalanceDays,
    v1RebalanceDays,
  };
}

// ----------------------------------------------------------------------------
// 12. 大盘三线趋势通道与逐日仓位回算引擎 v2（含旧模型 v1 / 固定 50% 对比，100% 纯因果）
// ----------------------------------------------------------------------------

function buildIndexAnalysisSeries(annotatedBars, opts = {}) {
  const n = annotatedBars.length;
  if (!n) {
    return {
      series: [],
      latest: null,
      nearResistance: null,
      rangeFloor: null,
      comparisonStats: computeComparisonStats([]),
    };
  }

  const tf = opts.tf === 'week' ? 'week' : 'day';
  const closes = annotatedBars.map((b) => b.close);
  const ma5 = computeRollingSMA(closes, 5);
  const ma20 = computeRollingSMA(closes, 20);
  const ma60 = computeRollingSMA(closes, 60);
  const ma120 = computeRollingSMA(closes, 120);
  const rsi6 = computeRollingRSI(closes, 6);
  const atr14 = computeRollingATR(annotatedBars, 14);

  // 确保即使外部传入的 annotatedBars 未携带 sigma/pScore，也能纯因果补算
  const needPriceFallback = annotatedBars.some((b) => b.sigma === undefined || b.pScore === undefined);
  const fallbackPriceSeries = needPriceFallback ? computePriceStrengthSeries(annotatedBars, { tf }) : null;

  // 同步计算旧模型 v1 基线温度序列供对比开关叠加（纯因果）
  const legacyTempSeries = computeIndexStructureTemperatureSeries(annotatedBars, {
    dailyBreadthMap: opts.dailyBreadthMap,
  });

  // 动态上下沿趋势通道（20 周期唐奇安 + 2×ATR 自适应，再经 3 周期 EMA 平滑）
  const rawUpper = new Array(n).fill(0);
  const rawLower = new Array(n).fill(0);
  const rawMid = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let hi20 = -Infinity;
    let lo20 = Infinity;
    for (let k = Math.max(0, i - 19); k <= i; k++) {
      if (annotatedBars[k].high > hi20) hi20 = annotatedBars[k].high;
      if (annotatedBars[k].low < lo20) lo20 = annotatedBars[k].low;
    }
    rawUpper[i] = Math.max(hi20, ma20[i] + 2 * atr14[i]);
    rawLower[i] = Math.max(0.01, Math.min(lo20, ma20[i] - 2 * atr14[i]));
    rawMid[i] = i >= 20 ? 0.65 * ma20[i] + 0.35 * ma60[i] : ma20[i];
  }
  const upperSmooth = computeEMA(rawUpper, 3);
  const lowerSmooth = computeEMA(rawLower, 3);

  const market = normalizeMarket(opts.market || 'CN');
  const drawdownPct = round2(clamp(Number(opts.drawdownPct) || 0, 0, 100));
  const rawTv = Number(opts.targetVolPct);
  const targetVolPct = Number.isFinite(rawTv) && rawTv > 0 ? round2(clamp(rawTv, 4, 30)) : 10;
  const regimeOverride = normalizeRegimeOverride(opts.regimeOverride ?? opts.regime ?? 'auto');
  const accountShareA = clamp(Number(opts.accountShareA ?? 1.0), 0, 1);
  const shortTermByDate = opts.shortTermByDate instanceof Map ? opts.shortTermByDate : new Map();
  const latestShortTermMeta = opts.latestShortTermMeta || null;
  const stressEvidencesByDate = opts.stressEvidencesByDate instanceof Map ? opts.stressEvidencesByDate : null;

  const series = [];
  let lastBuyIdx = -99;
  let lastSellIdx = -99;
  let prevExecutedPosPct = null;
  let prevTrendPosPct = null;
  let prevShortPosPct = null;
  let prevLegacyPosPct = null;
  let stressState = { confirmed: false, confirmStreak: 0, releaseStreak: 0 };

  for (let i = 0; i < n; i++) {
    const b = annotatedBars[i];
    const positionStateEligible = opts.positionStateEligible?.(b, i === n - 1) ?? true;
    const c = b.close;
    const prevB = i > 0 ? annotatedBars[i - 1] : b;
    const fb = fallbackPriceSeries ? fallbackPriceSeries[i] : null;
    const legB = legacyTempSeries[i] || b;
    const prevLegB = i > 0 ? legacyTempSeries[i - 1] || prevB : legB;

    const c5 = closes[Math.max(0, i - 5)];
    const c20 = closes[Math.max(0, i - 20)];
    const ret5d = c5 > 0 ? ((c - c5) / c5) * 100 : 0;
    const ret20d = c20 > 0 ? ((c - c20) / c20) * 100 : 0;
    const prevMa20_5 = ma20[Math.max(0, i - 5)];
    const ma20Slope5d = prevMa20_5 > 0 ? ((ma20[i] - prevMa20_5) / prevMa20_5) * 100 : 0;
    const prevMa60_10 = ma60[Math.max(0, i - 10)];
    const ma60Slope10d = prevMa60_10 > 0 ? ((ma60[i] - prevMa60_10) / prevMa60_10) * 100 : 0;

    // 副图三线趋势强度 (0–100)
    const shortTrendPct = round2(
      clamp(
        0.45 * clamp(50 + ((c - ma5[i]) / Math.max(0.01, ma5[i])) * 100 * 14, 0, 100) +
          0.3 * clamp(50 + ret5d * 9, 0, 100) +
          0.25 * rsi6[i],
        0,
        100
      )
    );
    const midTrendPct = round2(
      clamp(
        0.45 * clamp(50 + ((c - ma20[i]) / Math.max(0.01, ma20[i])) * 100 * 8, 0, 100) +
          0.3 * clamp(50 + ma20Slope5d * 18, 0, 100) +
          0.25 * clamp(50 + ret20d * 5, 0, 100),
        0,
        100
      )
    );
    const longTrendPct = round2(
      clamp(
        0.5 * clamp(50 + ((c - ma60[i]) / Math.max(0.01, ma60[i])) * 100 * 5.5, 0, 100) +
          0.25 * clamp(50 + ((c - ma120[i]) / Math.max(0.01, ma120[i])) * 100 * 4, 0, 100) +
          0.25 * clamp(50 + ma60Slope10d * 14, 0, 100),
        0,
        100
      )
    );

    const upperChannel = round2(upperSmooth[i]);
    const lowerChannel = round2(lowerSmooth[i]);
    const midChannel = round2(rawMid[i]);

    // 严格按日期匹配短线情绪（当日实时不可用关闸优先生效，彻底移除数组长度依赖）
    const stEntry =
      market === 'CN' && tf === 'day'
        ? latestShortTermMeta && latestShortTermMeta.date === b.date
          ? latestShortTermMeta
          : shortTermByDate.get(b.date) || null
        : null;

    // 同步计算旧模型 v1 仓位供同屏对比
    const legacyPos = computeThreeLayerPosition({
      market,
      close: c,
      prevClose: prevB.close,
      ma20: ma20[i],
      prevMa20: i > 0 ? ma20[i - 1] : ma20[i],
      ma60: ma60[i],
      ma20SlopePct: ma20Slope5d,
      shortTrendPct,
      midTrendPct,
      longTrendPct,
      temperature: legB.temperature,
      ema5: legB.ema5,
      prevTemperature: prevLegB.temperature,
      tempState: legB.state,
      warmConfirm: legB.warmConfirm,
      coolConfirm: legB.coolConfirm,
      tempDrop5d: legB.tempDrop5d,
      pct: b.pct,
      volRatio20d: b.volRatio20d,
      volDryDowntrend: b.volDryDowntrend,
      lowerChannel,
      shortTermTemp: stEntry?.temperature ?? null,
      burstRatePct: stEntry?.burstRatePct ?? null,
      dtCount: stEntry?.dtCount ?? null,
      yestZtMedianPct: stEntry?.yestZtMedianPct ?? null,
      yestLianbanMedianPct: stEntry?.yestLianbanMedianPct ?? null,
      numbExhaustion: Boolean(stEntry?.numbExhaustion),
      lossInflection: Boolean(stEntry?.lossInflection),
      drawdownPct,
      prevFinalPosPct: prevLegacyPosPct,
    });
    prevLegacyPosPct = legacyPos.finalPosPct;

    // 主模型：仓位模型 v2
    const sigma = b.sigma !== undefined ? b.sigma : fb ? fb.sigma : null;
    const position = computePositionV2({
      market,
      tf,
      accountShareA,
      targetVolPct,
      regimeOverride,
      close: c,
      prevClose: prevB.close,
      ma20: ma20[i],
      prevMa20: i > 0 ? ma20[i - 1] : ma20[i],
      ma60: ma60[i],
      ma20SlopePct: ma20Slope5d,
      shortTrendPct,
      midTrendPct,
      longTrendPct,
      temperature: b.temperature,
      ema5: b.ema5,
      tempState: b.state,
      warmConfirm: b.warmConfirm,
      coolConfirm: b.coolConfirm,
      tempDrop5d: b.tempDrop5d,
      volRatio20d: b.volRatio20d,
      volDryDowntrend: b.volDryDowntrend,
      lowerChannel,
      sigma,
      shortTermTemp: stEntry?.temperature ?? null,
      relayGateOpen: stEntry?.relayGateOpen,
      relayBlockReason: stEntry?.relayBlockReason ?? null,
      numbExhaustion: Boolean(stEntry?.numbExhaustion),
      lossInflection: Boolean(stEntry?.lossInflection),
      stressState,
      stressEvidences:
        stressEvidencesByDate
          ? stressEvidencesByDate.get(b.date) ||
            (stressEvidencesByDate.maxIvDate
              ? buildDefaultStressEvidences(market, { maxIvDate: stressEvidencesByDate.maxIvDate })
              : null)
          : null,
      drawdownPct,
      prevExecutedPosPct,
      prevTrendPosPct,
      prevShortPosPct,
    });

    position.legacyPosPct = legacyPos.finalPosPct;
    position.benchmarkFixed50Pct = 50;
    if (positionStateEligible) {
      prevExecutedPosPct = position.executedPosPct;
      prevTrendPosPct = position.trendCorePosPct;
      prevShortPosPct = position.shortTermPosPct;
    }
    stressState = position.nextStressState || stressState;

    // 顺趋势拐点标注 B / S（100% 纯因果；口径切换日重置拐点冷却；高温未降温绝不标 S）
    if (b.basisSwitched) {
      lastBuyIdx = -99;
      lastSellIdx = -99;
    }
    let signal = null;
    let signalNote = null;
    const isIceRebound =
      !position.numbExhaustion &&
      !b.basisSwitched &&
      prevB.temperature <= 28 &&
      b.temperature - prevB.temperature >= 4 &&
      b.pct >= 0.8 &&
      b.volRatio20d >= 1.1;

    if (positionStateEligible && ((b.warmConfirm && c >= ma20[i] * 0.995 && !prevB.warmConfirm) || isIceRebound)) {
      if (i - lastBuyIdx >= 6) {
        signal = 'B';
        signalNote = isIceRebound
          ? '冰点放量反攻拐点（可左侧小仓试错观察）'
          : '温度升温确认且站稳中期均线（顺势转强观察）';
        lastBuyIdx = i;
      }
    } else if (
      positionStateEligible &&
      (b.coolConfirm || position.coolingTriggers.length >= 2) &&
      (c < ma20[i] || position.coolingTriggers.length >= 1) &&
      i - lastSellIdx >= 6
    ) {
      signal = 'S';
      signalNote = position.coolingTriggers[0] || '触发客观降温确认，提示收缩仓位防守';
      lastSellIdx = i;
    }

    const rowBasis = b.basis || 'price_proxy';
    const rowP = b.pScore !== undefined ? b.pScore : fb ? fb.pScore : b.temperature;
    const rowB = b.bScore !== undefined ? b.bScore : null;
    const rowF = b.fScore !== undefined ? b.fScore : null;
    const rowContribP = b.contribP !== undefined ? b.contribP : round2(rowP - 50);
    const rowContribB = b.contribB !== undefined ? b.contribB : null;
    const rowContribF = b.contribF !== undefined ? b.contribF : null;
    const rowZone = b.tempZone || (b.temperature >= 70 ? 'hot' : b.temperature < 30 ? 'cold' : 'neutral');
    const rowZoneLabel =
      b.tempZoneLabel || (b.temperature >= 70 ? '高温区(≥70)' : b.temperature < 30 ? '低温区(<30)' : '中性区');

    series.push({
      date: b.date,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      vol: b.vol,
      amountYi: b.amt > 0 ? round2(b.amt / 1e8) : 0,
      pct: b.pct,
      upperChannel,
      lowerChannel,
      midChannel,
      ma20: round2(ma20[i]),
      ma60: round2(ma60[i]),
      shortTrendPct,
      midTrendPct,
      longTrendPct,
      temperature: b.temperature,
      tempState: b.state,
      basis: rowBasis,
      basisLabel: b.basisLabel || getBasisLabel(rowBasis),
      basisSwitched: Boolean(b.basisSwitched),
      pScore: rowP,
      bScore: rowB,
      fScore: rowF,
      contribP: rowContribP,
      contribB: rowContribB,
      contribF: rowContribF,
      tempZone: rowZone,
      tempZoneLabel: rowZoneLabel,
      signal,
      signalNote,
      position,
    });
  }

  const latest = series[series.length - 1] || null;
  const recent60 = series.slice(-60);
  const maxHigh60 = recent60.length ? Math.max(...recent60.map((x) => x.high)) : null;
  const minLow60 = recent60.length ? Math.min(...recent60.map((x) => x.low)) : null;
  const nearResistance = latest
    ? round2(Math.max(latest.upperChannel || latest.high, maxHigh60 || latest.high))
    : null;
  const rangeFloor = latest
    ? round2(Math.min(latest.lowerChannel || latest.low, minLow60 || latest.low))
    : null;

  return {
    series,
    latest,
    nearResistance,
    rangeFloor,
    comparisonStats: computeComparisonStats(series),
  };
}

// ----------------------------------------------------------------------------
// 13. A 股短线情绪实时与历史链整合（v2 前序经验分位 + 接力开关解耦）
// ----------------------------------------------------------------------------

function normalizeCnShortTermLiveBundle({ sentiment = null, ladder = null, capRows = [] } = {}) {
  const validCap = (Array.isArray(capRows) ? capRows : []).filter((r) => r && r.f3 !== '-' && Number.isFinite(Number(r.f3)));
  const capacityRedRatePct = validCap.length
    ? round2((validCap.filter((r) => Number(r.f3) > 0).length / validCap.length) * 100)
    : null;

  // 校验连板天梯是否携带有效非空观测（防止上游三池全空却返回 ok:true + 全 0 计数捏造 S 分）
  const levels = Array.isArray(ladder?.levels) ? ladder.levels : [];
  const ladderHasData = Boolean(
    ladder?.ok &&
      ((Number(ladder?.summary?.ztCount) || 0) > 0 ||
        (Number(ladder?.summary?.dtCount) || 0) > 0 ||
        (Number(ladder?.summary?.zbCount) || 0) > 0 ||
        (Number(ladder?.summary?.yestSampleCount) || 0) > 0 ||
        levels.length > 0 ||
        ladder?.summary?.sealRatePct != null ||
        ladder?.summary?.yestZtPremiumPct != null ||
        ladder?.summary?.yestLianbanPremiumPct != null)
  );

  // 从连板天梯提取 3板+ / 2进3 与总晋级率、以及高标核按钮
  const lvl3 = levels.find((l) => Number(l.board) === 3);
  const promo2to3Pct = lvl3?.promotionRatePct != null ? round2(lvl3.promotionRatePct) : null;
  const high3Plus = levels.filter((l) => Number(l.board) >= 4 && Number(l.prevCount) > 0);
  const prev3PlusDenom = high3Plus.reduce((s, l) => s + (Number(l.prevCount) || 0), 0);
  const promo3PlusPct =
    prev3PlusDenom >= 5
      ? round2((high3Plus.reduce((s, l) => s + (Number(l.count) || 0), 0) / prev3PlusDenom) * 100)
      : null;
  const highLevels = levels.filter((l) => Number(l.board) >= 2 && Number(l.prevCount) > 0);
  const promoOverallPct = highLevels.length
    ? round2(
        (highLevels.reduce((s, l) => s + (Number(l.count) || 0), 0) /
          Math.max(1, highLevels.reduce((s, l) => s + (Number(l.prevCount) || 0), 0))) *
          100
      )
    : null;

  const zbStocks = Array.isArray(ladder?.zbStocks) ? ladder.zbStocks : [];
  const highBoardNuke = zbStocks.some(
    (z) => Number(z.lbc || 1) >= 3 && (Number(z.drawdownFromLimitPct || 0) >= 8 || Number(z.pct || 0) <= -5)
  );

  const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
  const ladderDate =
    ladderHasData && ladder?.tradeDate && isoDateRe.test(String(ladder.tradeDate).slice(0, 10))
      ? String(ladder.tradeDate).slice(0, 10)
      : null;
  const sentDate =
    sentiment?.valid && sentiment?.sourceAsOf && isoDateRe.test(String(sentiment.sourceAsOf).slice(0, 10))
      ? String(sentiment.sourceAsOf).slice(0, 10)
      : null;
  const asOfDate =
    ladderDate && sentDate
      ? ladderDate >= sentDate
        ? ladderDate
        : sentDate
      : ladderDate || sentDate || nowOffsetISO().slice(0, 10);
  const hasAnySourceDate = Boolean(ladderDate || sentDate);
  const useLadder = Boolean(ladderHasData && (hasAnySourceDate ? ladderDate === asOfDate : true));
  const useSent = Boolean(sentiment?.valid && (hasAnySourceDate ? sentDate === asOfDate : true));

  const pickPoolCount = (lv, sv) => {
    const lNum = lv != null && Number.isFinite(Number(lv)) ? Number(lv) : null;
    const sNum = sv != null && Number.isFinite(Number(sv)) ? Number(sv) : null;
    if (lNum != null && lNum > 0) return lNum;
    if (sNum != null && sNum > 0) return sNum;
    // 同日 sentiment 明确区分真实 0 与池请求失败 null；双侧未见正数时优先尊重 sentiment 的 null/0 语义
    if (useSent) return sNum;
    return lNum ?? null;
  };
  const pickBoardCount = (lv, sv) => {
    const lNum = lv != null && Number.isFinite(Number(lv)) ? Number(lv) : null;
    const sNum = sv != null && Number.isFinite(Number(sv)) ? Number(sv) : null;
    if (lNum != null && lNum > 0) return lNum;
    if (sNum != null && sNum > 0) return sNum;
    if (useSent && sNum == null) return null;
    return lNum ?? sNum ?? null;
  };
  const ztCount = pickPoolCount(useLadder ? ladder?.summary?.ztCount : null, useSent ? sentiment?.ztCount : null);
  const dtCount = pickPoolCount(useLadder ? ladder?.summary?.dtCount : null, useSent ? sentiment?.dtCount : null);
  const zbCount = pickPoolCount(useLadder ? ladder?.summary?.zbCount : null, useSent ? sentiment?.zbCount : null);
  const burstRatePct =
    ztCount != null && zbCount != null && ztCount + zbCount > 0
      ? round2((zbCount / (ztCount + zbCount)) * 100)
      : (useSent ? sentiment?.burstRatePct : null) ?? null;
  const maxBoard = pickBoardCount(useLadder ? ladder?.summary?.maxBoard : null, useSent ? sentiment?.maxBoard : null);
  const lianbanCount = pickBoardCount(useLadder ? ladder?.summary?.lianbanCount : null, useSent ? sentiment?.lianbanCount : null);
  const yestZtMedianPct = useLadder ? round2OrNull(ladder?.summary?.yestZtPremiumPct) : null;
  const yestLianbanMedianPct = useLadder ? round2OrNull(ladder?.summary?.yestLianbanPremiumPct) : null;
  const redRatePct = useSent ? round2OrNull(sentiment?.redRatePct) : null;

  return {
    available: Boolean(useSent || useLadder),
    asOfDate,
    ztCount,
    dtCount,
    burstRatePct,
    maxBoard,
    lianbanCount,
    redRatePct,
    yestZtMedianPct,
    yestLianbanMedianPct,
    promo3PlusPct: useLadder ? promo3PlusPct : null,
    promo2to3Pct: useLadder ? promo2to3Pct : null,
    promoOverallPct: useLadder ? promoOverallPct : null,
    capacityRedRatePct,
    highBoardNuke: useLadder ? highBoardNuke : false,
    cycleHistory: Array.isArray(ladder?.cycleHistory) ? ladder.cycleHistory : [],
  };
}

async function fetchCnShortTermSentimentContext({
  marketTemp = 50,
  marketTempAsOfDate = null,
  volRatio20d = null,
  volRatioAsOfDate = null,
  totalTradableCount = null,
  totalTradableAsOfDate = null,
  asOfDate = null,
  readOnly = false,
  skipPersist = false,
  isReplaying = false,
  force = false,
  rawProvider = null,
  signal = null,
} = {}) {
  if (signal?.aborted) return null;
  const key = readOnly || skipPersist ? 'cn_short_term_ctx_ro' : 'cn_short_term_ctx';
  const cutoffDate = asOfDate ? String(asOfDate).trim().slice(0, 10) : null;
  const isReadOnlyHistorical = Boolean(cutoffDate || readOnly || skipPersist || isReplaying);
  const raw =
    typeof rawProvider === 'function'
      ? await rawProvider()
      : isReadOnlyHistorical
      ? (() => {
          const cycleHistory = readCycleHistorySnapshot(cutoffDate);
          const exactCycle = cutoffDate
            ? cycleHistory.find((c) => c && String(c.date).slice(0, 10) === cutoffDate)
            : null;
          if (
            exactCycle &&
            (exactCycle.ztCount != null ||
              exactCycle.dtCount != null ||
              exactCycle.maxBoard != null ||
              exactCycle.yestZtPremiumPct != null)
          ) {
            return {
              available: true,
              asOfDate: cutoffDate,
              ztCount: round2OrNull(exactCycle.ztCount),
              dtCount: round2OrNull(exactCycle.dtCount),
              burstRatePct:
                exactCycle.sealRatePct != null ? round2(100 - Number(exactCycle.sealRatePct)) : null,
              maxBoard: round2OrNull(exactCycle.maxBoard),
              lianbanCount: round2OrNull(exactCycle.lianbanCount),
              redRatePct: round2OrNull(exactCycle.redRatePct),
              yestZtMedianPct: round2OrNull(exactCycle.yestZtPremiumPct),
              yestLianbanMedianPct: round2OrNull(exactCycle.yestLianbanPremiumPct),
              cycleHistory,
            };
          }
          return { available: false, asOfDate: null, cycleHistory };
        })()
      : await shortTermCache.singleflight(
          key,
          45 * 1000,
          async () => {
            if (signal?.aborted) return null;
            const [sentRes, ladderRes, capRes] = await Promise.allSettled([
              fetchMarketSentimentSnapshot(),
              fetchBoardLadderAndCycle('', {
                readOnly: Boolean(readOnly),
                skipPersist: Boolean(skipPersist),
                isReplaying: Boolean(isReplaying),
              }),
              (async () => {
                if (signal?.aborted) return { data: { diff: [] } };
                if (!isEmClistInCooldown()) {
                  const emRes = await fetchClistMirrorJson(
                    `/api/qt/clist/get?pn=1&pz=20&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=${encodeURIComponent('m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23')}&fields=f12,f3,f6`,
                    5000,
                    signal
                  ).catch(() => {
                    if (!signal?.aborted) markEmClistFailed();
                    return null;
                  });
                  if (Array.isArray(emRes?.data?.diff) && emRes.data.diff.length > 0) return emRes;
                }
                if (signal?.aborted) return { data: { diff: [] } };
                const fb = await fetchClistFallback('m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23', 'f6', 1, 20, 1).catch(() => null);
                return fb?.rows?.length ? { data: { diff: fb.rows } } : { data: { diff: [] } };
              })(),
            ]);
            if (signal?.aborted) return null;

            const sentiment = sentRes.status === 'fulfilled' ? sentRes.value : null;
            const ladder = ladderRes.status === 'fulfilled' ? ladderRes.value : null;
            const capRows =
              capRes.status === 'fulfilled' && Array.isArray(capRes.value?.data?.diff) ? capRes.value.data.diff : [];

            return normalizeCnShortTermLiveBundle({ sentiment, ladder, capRows });
          },
          { force, negTtlMs: 15000 }
        );

  const safeRaw = raw && typeof raw === 'object' ? raw : { available: false, asOfDate: null, cycleHistory: [] };

  // 聚合原始历史记录（按日期去重，严格纯因果递推历史分位；杜绝 Number(null)===0 污染）
  const rawHistByDate = new Map();
  const chainHist = loadSentimentChain()?.history || [];
  for (const h of chainHist) {
    if (!h || !h.date) continue;
    if (cutoffDate && String(h.date).slice(0, 10) > cutoffDate) continue;
    rawHistByDate.set(h.date, {
      date: h.date,
      ztCount: round2OrNull(h.ztCount),
      dtCount: round2OrNull(h.dtCount),
      burstRatePct: round2OrNull(h.burstRatePct),
      maxBoard: round2OrNull(h.maxBoard),
      redRatePct: round2OrNull(h.redRatePct),
      node: h.node || '震荡',
      savedScore: round2OrNull(h.sentimentScore),
    });
  }
  for (const c of safeRaw.cycleHistory || []) {
    if (!c || !c.date) continue;
    if (cutoffDate && String(c.date).slice(0, 10) > cutoffDate) continue;
    const prev = rawHistByDate.get(c.date) || {};
    rawHistByDate.set(c.date, {
      ...prev,
      date: c.date,
      ztCount: round2OrNull(c.ztCount) ?? prev.ztCount ?? null,
      dtCount: round2OrNull(c.dtCount) ?? prev.dtCount ?? null,
      burstRatePct: c.sealRatePct != null ? round2(100 - Number(c.sealRatePct)) : prev.burstRatePct ?? null,
      maxBoard: round2OrNull(c.maxBoard) ?? prev.maxBoard ?? null,
      lianbanCount: round2OrNull(c.lianbanCount) ?? prev.lianbanCount ?? null,
      redRatePct: round2OrNull(c.redRatePct) ?? prev.redRatePct ?? null,
      yestZtMedianPct: round2OrNull(c.yestZtPremiumPct) ?? prev.yestZtMedianPct ?? null,
      yestLianbanMedianPct: round2OrNull(c.yestLianbanPremiumPct) ?? prev.yestLianbanMedianPct ?? null,
    });
  }
  const diskHist = loadHistoryStore().history;
  for (const d of diskHist) {
    if (!d || !d.date) continue;
    if (cutoffDate && String(d.date).slice(0, 10) > cutoffDate) continue;
    const prev = rawHistByDate.get(d.date) || {};
    rawHistByDate.set(d.date, {
      ...prev,
      date: d.date,
      ztCount: round2OrNull(d.ztCount) ?? prev.ztCount ?? null,
      dtCount: round2OrNull(d.dtCount) ?? prev.dtCount ?? null,
      burstRatePct: round2OrNull(d.burstRatePct) ?? prev.burstRatePct ?? null,
      maxBoard: round2OrNull(d.maxBoard) ?? prev.maxBoard ?? null,
      yestZtMedianPct: round2OrNull(d.yestZtMedianPct) ?? prev.yestZtMedianPct ?? null,
      yestLianbanMedianPct: round2OrNull(d.yestLianbanMedianPct) ?? prev.yestLianbanMedianPct ?? null,
      totalTradableCount: round2OrNull(d.coveredCount) ?? round2OrNull(d.totalCount) ?? prev.totalTradableCount ?? null,
      node: d.shortTermState || prev.node || '震荡',
      diskScore: round2OrNull(d.shortTermTemp),
    });
  }

  const sortedHistRows = [...rawHistByDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const seriesByDate = new Map();
  const rollingPrior = [];

  for (const row of sortedHistRows) {
    const calc = computeShortTermSentimentScore({
      ...row,
      date: row.date,
      history: rollingPrior,
    });
    // 有原始短线指标时优先采用 v2 现算分；仅无原始指标时才回退落盘分；二者皆空则绝不捏造 0 分
    const resolvedTemp = calc.temperature != null ? calc.temperature : row.diskScore ?? null;
    if (resolvedTemp != null) {
      seriesByDate.set(row.date, {
        date: row.date,
        temperature: resolvedTemp,
        node:
          row.node ||
          (resolvedTemp >= 72 ? '高潮' : resolvedTemp <= 30 ? '冰点' : resolvedTemp >= 52 ? '升温' : '降温'),
        burstRatePct: round2OrNull(row.burstRatePct),
        dtCount: round2OrNull(row.dtCount),
        yestZtMedianPct: round2OrNull(row.yestZtMedianPct),
        yestLianbanMedianPct: round2OrNull(row.yestLianbanMedianPct),
        numbExhaustion: calc.numbExhaustion,
        lossInflection: calc.lossInflection,
        relayGateOpen: calc.temperature != null ? calc.relayGateOpen : true,
        relayBlockReason: calc.temperature != null ? calc.relayBlockReason : null,
        qPrem: calc.qPrem,
        qPromo: calc.qPromo,
        qZt: calc.qZt,
        qDt: calc.qDt,
      });
    }
    if (calc.temperature != null) {
      rollingPrior.push(row);
      if (rollingPrior.length > 252) rollingPrior.shift();
    }
  }

  // 当日短线温度 S（严格仅用 date < safeRaw.asOfDate 的前序样本；rawDate 存在时强制外部源日期非空且精确同日才注入）
  const rawDate = safeRaw.asOfDate ? String(safeRaw.asOfDate).slice(0, 10) : null;
  const matchesRawDate = (asOf) => (rawDate ? Boolean(asOf) && String(asOf).slice(0, 10) === rawDate : true);
  const effMarketTemp = matchesRawDate(marketTempAsOfDate) ? marketTemp : null;
  const effVolRatio20d = matchesRawDate(volRatioAsOfDate) ? volRatio20d : null;
  const effTotalTradable = matchesRawDate(totalTradableAsOfDate) ? totalTradableCount : null;

  const priorBeforeToday = sortedHistRows
    .filter((r) => Boolean(r.date) && (!safeRaw.asOfDate || r.date < safeRaw.asOfDate))
    .slice(-252);
  const todayCalc = computeShortTermSentimentScore({
    ...safeRaw,
    available: Boolean(safeRaw.available),
    date: safeRaw.asOfDate,
    totalTradableCount:
      effTotalTradable != null && Number(effTotalTradable) > 0
        ? Number(effTotalTradable)
        : safeRaw.totalTradableCount ?? null,
    history: priorBeforeToday,
    marketTemp: effMarketTemp,
    volRatio20d: effVolRatio20d,
  });

  const sortedPrevDates = [...seriesByDate.keys()]
    .filter((d) => (!safeRaw.asOfDate || d < safeRaw.asOfDate) && seriesByDate.get(d)?.temperature != null)
    .sort();
  const prevEntry = sortedPrevDates.length ? seriesByDate.get(sortedPrevDates[sortedPrevDates.length - 1]) : null;

  const hasTodayScore = Boolean(safeRaw.available && todayCalc.available && todayCalc.temperature != null);
  const nodeDerived = hasTodayScore
    ? deriveMarketNodeState(
        {
          sentimentScore: todayCalc.temperature,
          redRatePct: safeRaw.redRatePct,
          burstRatePct: safeRaw.burstRatePct,
          dtCount: safeRaw.dtCount,
          yestZtMedianPct: safeRaw.yestZtMedianPct,
          yestLianbanMedianPct: safeRaw.yestLianbanMedianPct,
        },
        prevEntry ? { node: prevEntry.node, sentimentScore: prevEntry.temperature } : null
      )
    : { node: '数据待核' };

  if (hasTodayScore && safeRaw.asOfDate) {
    seriesByDate.set(safeRaw.asOfDate, {
      date: safeRaw.asOfDate,
      temperature: todayCalc.temperature,
      node: nodeDerived.node,
      burstRatePct: safeRaw.burstRatePct,
      dtCount: safeRaw.dtCount,
      yestZtMedianPct: safeRaw.yestZtMedianPct,
      yestLianbanMedianPct: safeRaw.yestLianbanMedianPct,
      numbExhaustion: todayCalc.numbExhaustion,
      lossInflection: todayCalc.lossInflection,
      relayGateOpen: todayCalc.relayGateOpen,
      relayBlockReason: todayCalc.relayBlockReason,
      qPrem: todayCalc.qPrem,
      qPromo: todayCalc.qPromo,
      qZt: todayCalc.qZt,
      qDt: todayCalc.qDt,
    });
  } else if (!hasTodayScore && safeRaw.asOfDate) {
    // 当日实时短线不可用时，清除同日旧落盘记录，防止反向覆盖关闸状态
    seriesByDate.delete(safeRaw.asOfDate);
  }

  const orderedSeries = [...seriesByDate.values()]
    .filter((x) => x && x.temperature != null)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-120);

  const delta = hasTodayScore && prevEntry && prevEntry.temperature != null ? round2(todayCalc.temperature - prevEntry.temperature) : null;
  const divergence = diagnoseDualDivergence({
    marketTemp: effMarketTemp ?? marketTemp,
    shortTermTemp: hasTodayScore ? todayCalc.temperature : null,
    numbExhaustion: hasTodayScore ? todayCalc.numbExhaustion : false,
    volRatio20d: effVolRatio20d,
  });

  // 与前端判别联合契约严格对齐：仅当当日 temperature 为有效数值时 available=true，否则 available=false 且 temperature=null
  const shortTermSentiment = {
    available: hasTodayScore,
    temperature: hasTodayScore ? todayCalc.temperature : null,
    delta,
    state: nodeDerived.node || (hasTodayScore ? '震荡' : '数据待核'),
    ztCount: safeRaw.ztCount ?? null,
    dtCount: safeRaw.dtCount ?? null,
    burstRatePct: safeRaw.burstRatePct ?? null,
    maxBoard: safeRaw.maxBoard ?? null,
    yestZtMedianPct: safeRaw.yestZtMedianPct ?? null,
    yestLianbanMedianPct: safeRaw.yestLianbanMedianPct ?? null,
    dualDivergenceLabel: divergence.dualDivergenceLabel,
    dualDivergenceNote: divergence.dualDivergenceNote,
    numbExhaustion: hasTodayScore ? todayCalc.numbExhaustion : false,
    lossInflection: hasTodayScore ? todayCalc.lossInflection : false,
    relayGateOpen: hasTodayScore ? todayCalc.relayGateOpen : false,
    relayBlockReason: hasTodayScore
      ? todayCalc.relayBlockReason
      : todayCalc.relayBlockReason || '短线接力核心数据缺失：新增接力关闸（不清零趋势底仓）',
    qPrem: hasTodayScore ? todayCalc.qPrem : null,
    qPromo: hasTodayScore ? todayCalc.qPromo : null,
    qZt: hasTodayScore ? todayCalc.qZt : null,
    qDt: hasTodayScore ? todayCalc.qDt : null,
    sampleSize: todayCalc.sampleSize,
    pendingNote: todayCalc.pendingNote,
    series: orderedSeries.map((x) => ({
      date: x.date,
      temperature: x.temperature,
      node: x.node,
    })),
  };

  return {
    shortTermSentiment,
    seriesByDate,
    latestMeta: {
      date: safeRaw.asOfDate || null,
      temperature: hasTodayScore ? todayCalc.temperature : null,
      burstRatePct: safeRaw.burstRatePct ?? null,
      dtCount: safeRaw.dtCount ?? null,
      yestZtMedianPct: safeRaw.yestZtMedianPct ?? null,
      yestLianbanMedianPct: safeRaw.yestLianbanMedianPct ?? null,
      numbExhaustion: hasTodayScore ? todayCalc.numbExhaustion : false,
      lossInflection: hasTodayScore ? todayCalc.lossInflection : false,
      relayGateOpen: hasTodayScore ? todayCalc.relayGateOpen : false,
      relayBlockReason: shortTermSentiment.relayBlockReason,
    },
  };
}

// ----------------------------------------------------------------------------
// 14. 对外主服务方法：getMarketTempOverview / getMarketTempIndexAnalysis / refreshMarketTemp
// ----------------------------------------------------------------------------

function buildDailyBreadthMap(liveDist) {
  const map = new Map();
  const disk = loadHistoryStore().history;
  for (const h of disk) {
    if (!h || !h.date) continue;
    const total = (Number(h.upCount) || 0) + (Number(h.downCount) || 0) + (Number(h.flatCount) || 0);
    map.set(h.date, {
      medianPct: round2OrNull(h.medianPct),
      redRatePct: total > 0 ? round2(((Number(h.upCount) || 0) / total) * 100) : null,
    });
  }
  if (liveDist?.available && liveDist.asOfDate) {
    const total = liveDist.upCount + liveDist.downCount + liveDist.flatCount;
    map.set(liveDist.asOfDate, {
      medianPct: liveDist.medianPct,
      redRatePct: total > 0 ? round2((liveDist.upCount / total) * 100) : null,
    });
  }
  return map;
}

function dailyFactorsReady(def, row) {
  return Boolean(row && Number.isFinite(row.temperature) && Number.isFinite(row.pScore) &&
    (!def.syncPoolId || (row.basis !== 'price_proxy' && row.basis !== 'partial_breadth' && row.basis !== 'partial_flow' &&
      Number.isFinite(row.bScore) && Number.isFinite(row.fScore))));
}

function livePositionStateGate(def, freshness) {
  // A price-only or unverified live reading can be inspected without becoming the next day's position base.
  return (row, latest) => Boolean(freshness?.indexSourceMatched && dailyFactorsReady(def, row) &&
    (!latest || freshness.barCloseVerified));
}

function lastConfirmedPositionPoint(def, series, freshness) {
  if (!def || !freshness?.indexSourceMatched || !series.length) return null;
  const latest = series.at(-1);
  if (freshness.barCloseVerified && dailyFactorsReady(def, latest)) return latest;
  // An earlier K line has both a subsequent trading bar in the same index series and a completed session.
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  return series.findLast(row => row.date < latest.date && row.date < today && dailyFactorsReady(def, row)) || null;
}

async function getMarketTempOverview(params = {}, opts = {}) {
  const signal = opts.signal || null;
  throwIfAborted(signal);
  const observedAt = new Date().toISOString();
  const market = normalizeMarket(params.market || 'CN');
  const days = Math.max(30, Math.min(500, Math.floor(Number(params.days) || 120)));
  const force = Boolean(params.force || opts.force);
  const catalog = INDEX_CATALOG[market];
  const requestedId = String(params.index || params.indexId || '').trim().toLowerCase();
  const selectedDef = catalog.find((x) => x.id === requestedId) || catalog[0];

  // 保证展示窗口内每日 Q(r20) 拥有完整 252 日前序观测
  const klineLimit = Math.max(600, days + 300);

  // 1) 并发采集：市场全部指数 K 线 + （若 CN）全 A 涨跌分布、行业板块热度、两市量能趋势
  const [indexKlinesList, breadthDist, sectorHeat, cnVolTrend] = await Promise.all([
    Promise.all(
      catalog.map(async (def) => {
        try {
          const snapshot = await fetchIndexKlines(def, 'day', klineLimit, { ...opts, force });
          return { def, ...await getVerifiedIndexSnapshot(def, 'day', snapshot, opts) };
        } catch {
          return { def, bars: [] };
        }
      })
    ),
    market === 'CN'
      ? (typeof opts.breadthDistProvider === 'function'
          ? opts.breadthDistProvider()
          : withSoftTimeout(fetchAllABreadthDistribution({ force, signal }).catch(() => null), 7000, null)
        ).catch(() => null)
      : Promise.resolve(null),
    market === 'CN' && !params.deferSector
      ? (typeof opts.sectorHeatProvider === 'function'
          ? opts.sectorHeatProvider()
          : withSoftTimeout(fetchCnSectorHeat({ force, signal }).catch(() => []), 5000, [])
        ).catch(() => [])
      : Promise.resolve([]),
    market === 'CN'
      ? (typeof opts.volumeTrendProvider === 'function'
          ? opts.volumeTrendProvider()
          : withSoftTimeout(fetchCnTwoMarketVolumeTrend({ force, signal }).catch(() => null), 6000, null)
        ).catch(() => null)
      : Promise.resolve(null),
  ]);
  throwIfAborted(signal);

  const dailyBreadthMap = market === 'CN' ? buildDailyBreadthMap(breadthDist) : new Map();
  const prefetchedBreadth = await prefetchMarketBreadthPools(indexKlinesList, { ...opts, force });
  const intradaySnap = market === 'CN' ? readCachedIntradaySnapshotSafe(opts) : null;

  // 2) 并发计算全部宽基正交温度 v2（单批共享 MarketFabric，零混接、零未来函数）
  const computedList = await Promise.all(
    indexKlinesList.map(async ({ def, bars, freshness }) => {
      if (!bars.length || signal?.aborted) return { def, bars: [], computed: null };
      const computed = await computeIndexTemperatureAdaptive(def, bars, {
        ...opts,
        _prefetchedBreadth: prefetchedBreadth,
        tf: 'day',
        force,
        verifiedCloseDate: freshness?.barCloseVerified ? freshness.barEvidence?.date : null,
        dailyBreadthMap: market === 'CN' ? dailyBreadthMap : new Map(),
      });
      return { def, bars, computed, freshness };
    })
  );
  throwIfAborted(signal);

  const byId = new Map(computedList.map((x) => [x.def.id, x]));
  const indices = [];
  for (const item of computedList) {
    const ann = item.computed?.annotated || [];
    if (!ann.length) continue;
    const last = ann[ann.length - 1];
    const intradayFactor =
      item.def.market === 'CN' ? extractIntradayFactorForPool(intradaySnap, item.def.id, last.date) : null;
    const lastFullFactor = item.computed.lastFullFactor || null;
    const displayReading = buildDisplayReading({
      latest: last,
      lastFullFactor,
      intradayFactor,
      breadthStatus: item.computed.breadthStatus,
      breadthError: item.computed.breadthError,
    });
    indices.push({
      ...item.freshness,
      date: last.date,
      closeConfirmed: Boolean(item.freshness?.barCloseVerified && dailyFactorsReady(item.def, last)),
      id: item.def.id,
      instrument: temperatureInstrument(item.def),
      code: item.def.code,
      secid: item.def.secid,
      name: item.def.name,
      market: item.def.market,
      close: last.close,
      pct: last.pct,
      temperature: last.temperature,
      tempDelta: last.tempDelta,
      state: last.state,
      basis: last.basis || item.computed.basis,
      basisLabel: last.basisLabel || item.computed.basisLabel,
      basisSwitched: Boolean(last.basisSwitched),
      pScore: last.pScore,
      bScore: last.bScore,
      fScore: last.fScore,
      contribP: last.contribP,
      contribB: last.contribB,
      contribF: last.contribF,
      tempZone: last.tempZone,
      tempZoneLabel: last.tempZoneLabel,
      coverage: item.computed.coverage,
      factorCoverage: item.computed.factorCoverage,
      factorAsOfDate: item.computed.factorAsOfDate,
      lastFullFactor,
      intradayFactor,
      displayReading,
      breadthStatus: item.computed.breadthStatus,
      breadthError: item.computed.breadthError,
      rosterCoverage: item.computed.rosterCoverage,
      syncPoolId: item.def.syncPoolId,
      sparkline: ann.slice(-30).map((p) => ({
        date: p.date,
        temp: p.temperature,
        close: p.close,
      })),
    });
  }

  const selectedItem = byId.get(selectedDef.id);
  const selectedIndexId = selectedDef.id;
  const selectedIndex = indices.find((x) => x.id === selectedIndexId) || null;
  const selectedAnnotated = selectedItem?.computed?.annotated || [];
  const asOfDate =
    selectedAnnotated[selectedAnnotated.length - 1]?.date ||
    breadthDist?.asOfDate ||
    nowOffsetISO().slice(0, 10);

  // 3) 量能趋势（CN 为两市合计，US/HK 为当前选中指数成交额/量）
  let volumeTrend = market === 'CN' ? cnVolTrend : null;
  if (volumeTrend) volumeTrend = { ...volumeTrend, currency: 'CNY', scopeLabel: '沪深两市' };
  if (!volumeTrend && selectedAnnotated.length >= 5) {
    const amtBars = selectedAnnotated
      .filter((b) => b.amt > 0)
      .map((b) => ({ date: b.date, amountYi: round2(b.amt / 1e8), pct: b.pct }));
    if (amtBars.length >= 5) {
      volumeTrend = { ...buildVolumeTrendFromBars(amtBars), currency: temperatureInstrument(selectedDef).currency,
        scopeLabel: selectedDef.name };
    }
  }

  // 4) A 股短线情绪温度 S（v2 解耦接力开关；港美股返回 null；透传真实可交易家数分母）
  let shortTermSentiment = null;
  let shortTermByDate = new Map();
  let latestShortTermMeta = null;
  if (market === 'CN') {
    const cnAllLast = byId.get('cn_all')?.computed?.annotated?.at(-1) || null;
    const cnRefTemp = cnAllLast?.temperature ?? selectedIndex?.temperature ?? 50;
    const cnRefTempDate = cnAllLast?.date ?? selectedAnnotated.at(-1)?.date ?? null;
    const totalTradableCount =
      breadthDist?.available && Number(breadthDist.totalTradableCount ?? breadthDist.coveredCount) > 0
        ? Number(breadthDist.totalTradableCount ?? breadthDist.coveredCount)
        : null;
    const totalTradableAsOfDate = breadthDist?.available ? breadthDist.asOfDate ?? null : null;
    const volRatioAsOfDate = volumeTrend?.asOfDate ?? null;
    const stCtx = await (typeof opts.shortTermContextProvider === 'function'
      ? opts.shortTermContextProvider({
          marketTemp: cnRefTemp,
          marketTempAsOfDate: cnRefTempDate,
          volRatio20d: volumeTrend?.volRatio20d ?? null,
          volRatioAsOfDate,
          totalTradableCount,
          totalTradableAsOfDate,
          force,
        })
      : fetchCnShortTermSentimentContext({
          marketTemp: cnRefTemp,
          marketTempAsOfDate: cnRefTempDate,
          volRatio20d: volumeTrend?.volRatio20d ?? null,
          volRatioAsOfDate,
          totalTradableCount,
          totalTradableAsOfDate,
          force,
          signal,
        })
    ).catch(() => null);
    throwIfAborted(signal);
    if (stCtx) {
      shortTermSentiment = stCtx.shortTermSentiment || null;
      shortTermByDate = stCtx.seriesByDate || new Map();
      latestShortTermMeta = stCtx.latestMeta || null;
      if (breadthDist && shortTermSentiment?.available && latestShortTermMeta?.date === breadthDist.asOfDate) {
        if (shortTermSentiment.ztCount != null) breadthDist.ztCount = shortTermSentiment.ztCount;
        if (shortTermSentiment.dtCount != null) breadthDist.dtCount = shortTermSentiment.dtCount;
        if (shortTermSentiment.ztCount != null && shortTermSentiment.dtCount != null) breadthDist.limitCountBasis = 'reported';
      }
    }
  }

  // 5) 主图温度序列（叠加 A 股短线情绪轨 + P/B/F 贡献与口径元数据）
  const series = selectedAnnotated.slice(-days).map((pt) => {
    const stHit = market === 'CN' ? shortTermByDate.get(pt.date) : null;
    return {
      date: pt.date,
      close: pt.close,
      pct: pt.pct,
      temperature: pt.temperature,
      ema5: pt.ema5,
      shortTermTemp: stHit && stHit.temperature != null ? round2(stHit.temperature) : null,
      marker: pt.marker,
      markerLabel: pt.markerLabel,
      basis: pt.basis,
      basisLabel: pt.basisLabel,
      basisSwitched: Boolean(pt.basisSwitched),
      pScore: pt.pScore,
      bScore: pt.bScore,
      fScore: pt.fScore,
      contribP: pt.contribP,
      contribB: pt.contribB,
      contribF: pt.contribF,
      tempZone: pt.tempZone,
      tempZoneLabel: pt.tempZoneLabel,
    };
  });

  // 6) 大小盘风格剪刀差（CN: 沪深300 vs 中证1000；US: 标普500 vs 罗素2000；HK: 恒生指数 vs 恒生科技）
  let styleSpread = null;
  if (market === 'CN') {
    styleSpread = computeStyleSpread(byId.get('hs300')?.bars, byId.get('zz1000')?.bars, '沪深300', '中证1000');
  } else if (market === 'US') {
    styleSpread = computeStyleSpread(byId.get('spx')?.bars, byId.get('iwm')?.bars, '标普500', '罗素2000 ETF（IWM）');
  } else if (market === 'HK') {
    styleSpread = computeStyleSpread(byId.get('hsi')?.bars, byId.get('hstech')?.bars, '恒生指数', '恒生科技');
  }

  // 7) 今日推荐仓位速览（与子页二 v2 引擎 100% 同源，接入本地三市场压力证据）
  let todayPositionSummary = null;
  const archivedPositions = new Map();
  const shouldArchive = opts.persistSnapshot && market === 'CN' && asOfDate &&
    (!opts.expectedDate || asOfDate === opts.expectedDate);
  if (selectedAnnotated.length >= 5 || shouldArchive) {
    const stressEvidencesByDate = await fetchMarketStressEvidences(
      market,
      Math.max(420, selectedAnnotated.length),
      { ...opts, force }
    ).catch(() => new Map());
    const modelDrawdownPct = 0;
    const analysisOptions = {
      market,
      tf: 'day',
      drawdownPct: modelDrawdownPct,
      targetVolPct: 10,
      regimeOverride: 'auto',
      shortTermByDate,
      latestShortTermMeta,
      stressEvidencesByDate,
      dailyBreadthMap,
    };
    const positionFor = (item) => {
      const annotated = item?.computed?.annotated;
      if (!annotated?.length) return null;
      const analysis = buildIndexAnalysisSeries(annotated, {
        ...analysisOptions,
        positionStateEligible: market === 'CN' ? livePositionStateGate(item.def, item.freshness) : undefined,
      });
      return market === 'CN' ? lastConfirmedPositionPoint(item.def, analysis.series, item.freshness) : analysis.latest;
    };
    const positionPoint = selectedAnnotated.length >= 5 ? positionFor(selectedItem) : null;
    if (shouldArchive) {
      for (const card of indices) {
        if (card.date !== asOfDate || !card.closeConfirmed) continue;
        const point = card.id === selectedIndexId ? positionPoint : positionFor(byId.get(card.id));
        if (point?.date === asOfDate) archivedPositions.set(card.id, summarizePosition(point));
      }
    }
    if (positionPoint?.position) {
      const p = positionPoint.position;
      todayPositionSummary = {
        asOfDate: positionPoint.date,
        confirmedPositionDate: market === 'CN' ? positionPoint.date : null,
        positionBasis: market === 'CN' ? 'confirmed_close' : selectedIndex?.basis === 'price_proxy' ? 'price_proxy' : 'model',
        modelDrawdownPct,
        totalPosPct: p.finalPosPct,
        prevTotalPosPct: p.prevFinalPosPct,
        trendCorePosPct: p.trendCorePosPct,
        shortTermPosPct: p.shortTermPosPct,
        regimeLabel: p.regimeZone,
        actionHint: p.regimeNote,
        theoreticalPosPct: p.theoreticalPosPct,
        executedPosPct: p.executedPosPct,
        rebalanceTriggered: p.rebalanceTriggered,
        bindingConstraint: p.bindingConstraint,
        regimeId: p.regimeId,
        regimeName: p.regimeName,
        targetVolPct: p.targetVolPct,
        sigmaPct: p.sigmaPct,
        volCapPct: p.volCapPct,
        stressDiscountQ: p.stressDiscountQ,
        stressStatus: p.stressStatus,
        shortTermApplicable: p.shortTermApplicable,
        relayGateOpen: p.relayGateOpen,
        positionTier: p.positionTier,
      };
    }
  }

  // 8) 若显式要求落盘（如 refresh / 盘后蓄水），严格按源日期 === asOfDate 持久化，错日一律写 null 防跨日污染
  throwIfAborted(signal);
  let archivedCnTemperature = null;
  let closeProgress = market === 'CN' ? getTemperatureCloseProgress(asOfDate) : null;
  if (shouldArchive) {
    const confirmedCloses = {};
    const closeAttempts = {};
    for (const item of computedList) {
      const card = indices.find(row => row.id === item.def.id);
      closeAttempts[item.def.id] = { observedAt, reason: !card || card.date !== asOfDate ? 'index_bars_unavailable'
        : card.closeConfirmed ? null : card.verificationReason || 'breadth_or_flow_pending' };
    }
    for (const card of indices) {
      if (card.date !== asOfDate || !card.closeConfirmed) continue;
      const { temperature, state, basis, pScore, bScore, fScore, close } = card;
      confirmedCloses[card.id] = {
        observedAt, capturedAt: nowOffsetISO(), quoteAt: card.barVerifiedQuoteAt, barEvidence: card.barEvidence,
        position: archivedPositions.get(card.id) ?? null,
        values: { temperature, state, basis, pScore, bScore, fScore, close },
      };
    }
    const stMatchesDate = Boolean(
      shortTermSentiment?.available &&
        shortTermSentiment.temperature != null &&
        latestShortTermMeta?.date === asOfDate
    );
    const distMatchesDate = Boolean(breadthDist?.available && breadthDist.asOfDate === asOfDate);
    const volMatchesDate = Boolean(cnVolTrend && cnVolTrend.asOfDate === asOfDate);

    const saved = upsertHistorySnapshot({
      date: asOfDate,
      confirmedCloses,
      closeAttempts,
      shortTermTemp: stMatchesDate ? shortTermSentiment.temperature : null,
      shortTermState: stMatchesDate ? shortTermSentiment.state ?? null : null,
      ztCount: stMatchesDate ? shortTermSentiment.ztCount ?? null : distMatchesDate ? breadthDist.ztCount ?? null : null,
      dtCount: stMatchesDate ? shortTermSentiment.dtCount ?? null : distMatchesDate ? breadthDist.dtCount ?? null : null,
      burstRatePct: stMatchesDate ? shortTermSentiment.burstRatePct ?? null : null,
      maxBoard: stMatchesDate ? shortTermSentiment.maxBoard ?? null : null,
      yestZtMedianPct: stMatchesDate ? shortTermSentiment.yestZtMedianPct ?? null : null,
      yestLianbanMedianPct: stMatchesDate ? shortTermSentiment.yestLianbanMedianPct ?? null : null,
      twoMarketAmtYi: volMatchesDate ? cnVolTrend.todayAmtYi ?? null : null,
      medianPct: distMatchesDate ? breadthDist.medianPct ?? null : null,
      avgPct: distMatchesDate ? breadthDist.avgPct ?? null : null,
      coveredCount: distMatchesDate ? breadthDist.coveredCount ?? null : null,
      totalCount: distMatchesDate ? breadthDist.totalCount ?? null : null,
      upCount: distMatchesDate ? breadthDist.upCount ?? null : null,
      downCount: distMatchesDate ? breadthDist.downCount ?? null : null,
      flatCount: distMatchesDate ? breadthDist.flatCount ?? null : null,
      bins: distMatchesDate ? breadthDist.bins ?? null : null,
      limitCountBasis: distMatchesDate ? breadthDist.limitCountBasis ?? null : null,
      breadthScope: distMatchesDate ? breadthDist.scope ?? null : null,
    });
    archivedCnTemperature = saved?.confirmedCloses?.cn_all?.values.temperature ?? null;
    closeProgress = getTemperatureCloseProgress(asOfDate, saved);
  }

  return {
    ok: true,
    market,
    asOfDate,
    fetchedAt: nowOffsetISO(),
    selectedIndexId,
    closeArchived: Number.isFinite(archivedCnTemperature),
    archivedCnTemperature,
    closeProgress,
    indices,
    unavailableIndices: catalog.filter(def => !indices.some(card => card.id === def.id)).map(indexChoice),
    selectedIndex,
    series,
    shortTermSentiment: market === 'CN' ? shortTermSentiment : null,
    sectorHeat: market === 'CN' ? sectorHeat : [],
    breadthDistribution: market === 'CN' ? breadthDist : null,
    volumeTrend,
    styleSpread,
    todayPositionSummary,
  };
}

async function getMarketTempIndexAnalysis(params = {}, opts = {}) {
  const signal = opts.signal || null;
  throwIfAborted(signal);
  const requestedId = String(params.index || params.indexId || '').trim().toLowerCase();
  const def = resolveIndexDef(params.market || 'CN', requestedId);
  const market = def.market;
  const tf = String(params.tf || 'day').toLowerCase() === 'week' ? 'week' : 'day';
  // 先 round2(clamp(...)) 再入模，确保如 14.999 的展示与档位判定 100% 一致
  const drawdownPct = round2(clamp(Number(params.drawdownPct) || 0, 0, 100));
  const rawTv = Number(params.targetVolPct);
  const targetVolPct = Number.isFinite(rawTv) && rawTv > 0 ? round2(clamp(rawTv, 4, 30)) : 10;
  const regimeOverride = normalizeRegimeOverride(params.regime ?? params.regimeOverride ?? 'auto');
  const force = Boolean(params.force || opts.force);
  const outDays = tf === 'week' ? 150 : 250;
  const limit = tf === 'week' ? 220 : Math.max(600, outDays + 300);
  const dailyReferenceRequest = tf === 'week' && market === 'CN'
    ? getMarketTempIndexAnalysis({ ...params, tf: 'day' }, opts).catch(() => null) : null;

  const [snapshot, breadthDist, cnVolTrend, stressEvidencesByDate] = await Promise.all([
    fetchIndexKlines(def, tf, limit, { ...opts, force }).catch(() => null),
    market === 'CN' && tf === 'day'
      ? (typeof opts.breadthDistProvider === 'function'
          ? opts.breadthDistProvider()
          : fetchAllABreadthDistribution({ force: false, signal })
        ).catch(() => null)
      : Promise.resolve(null),
    market === 'CN' && tf === 'day'
      ? (typeof opts.volumeTrendProvider === 'function'
          ? opts.volumeTrendProvider()
          : fetchCnTwoMarketVolumeTrend({ force: false, signal })
        ).catch(() => null)
      : Promise.resolve(null),
    tf === 'day'
      ? fetchMarketStressEvidences(market, Math.max(420, limit), { ...opts, force }).catch(() => new Map())
      : Promise.resolve(new Map()),
  ]);
  throwIfAborted(signal);

  const { bars, freshness } = await getVerifiedIndexSnapshot(def, tf, snapshot, opts);
  throwIfAborted(signal);
  const dailyBreadthMap = market === 'CN' && tf === 'day' ? buildDailyBreadthMap(breadthDist) : new Map();
  const computed = await computeIndexTemperatureAdaptive(def, bars, {
    ...opts,
    tf,
    force,
    verifiedCloseDate: freshness.barCloseVerified ? freshness.barEvidence?.date : null,
    forceStructureBasis: tf === 'week', // 周K 统一走价格代理口径
    dailyBreadthMap,
  });
  throwIfAborted(signal);

  const latestBar = computed.annotated.at(-1) || null;
  const latestMarketTemp = latestBar?.temperature ?? 50;
  const latestMarketTempDate = latestBar?.date ?? null;
  const cnVolRatio20d = cnVolTrend?.volRatio20d ?? null;
  const cnVolRatioDate = cnVolTrend?.asOfDate ?? null;
  const totalTradableCount =
    breadthDist?.available && Number(breadthDist.totalTradableCount ?? breadthDist.coveredCount) > 0
      ? Number(breadthDist.totalTradableCount ?? breadthDist.coveredCount)
      : null;
  const totalTradableDate = breadthDist?.available ? breadthDist.asOfDate ?? null : null;
  const stCtx =
    market === 'CN' && tf === 'day'
      ? await (typeof opts.shortTermContextProvider === 'function'
          ? opts.shortTermContextProvider({
              marketTemp: latestMarketTemp,
              marketTempAsOfDate: latestMarketTempDate,
              volRatio20d: cnVolRatio20d,
              volRatioAsOfDate: cnVolRatioDate,
              totalTradableCount,
              totalTradableAsOfDate: totalTradableDate,
              force: false,
            })
          : fetchCnShortTermSentimentContext({
              marketTemp: latestMarketTemp,
              marketTempAsOfDate: latestMarketTempDate,
              volRatio20d: cnVolRatio20d,
              volRatioAsOfDate: cnVolRatioDate,
              totalTradableCount,
              totalTradableAsOfDate: totalTradableDate,
              force: false,
              signal,
            })
        ).catch(() => null)
      : null;
  throwIfAborted(signal);

  const { series, latest, nearResistance, rangeFloor } = buildIndexAnalysisSeries(computed.annotated, {
    market,
    tf,
    drawdownPct,
    targetVolPct,
    regimeOverride,
    dailyBreadthMap,
    shortTermByDate: market === 'CN' && tf === 'day' && stCtx ? stCtx.seriesByDate : new Map(),
    latestShortTermMeta: market === 'CN' && tf === 'day' && stCtx ? stCtx.latestMeta : null,
    stressEvidencesByDate: tf === 'day' ? stressEvidencesByDate : null,
    positionStateEligible: market === 'CN' && tf === 'day' ? livePositionStateGate(def, freshness) : undefined,
  });

  // 日K 输出近 250 日（约 1 年高密度可点选回放），周K 输出近 150 周（约 3 年）
  const outSeries = series.slice(-outDays);
  const outLatest = outSeries[outSeries.length - 1] || latest || null;
  const confirmed = market === 'CN' && tf === 'day' ? lastConfirmedPositionPoint(def, series, freshness) : null;
  const comparisonStats = computeComparisonStats(outSeries);
  const detectedRegimeId = outLatest?.position?.detectedRegimeId || 'weak_choppy';
  const activeRegimeId = outLatest?.position?.regimeId || detectedRegimeId;
  const activeRegimeName = outLatest?.position?.regimeName || REGIME_CONFIGS[activeRegimeId]?.name || '弱市震荡';
  const dailyReference = await dailyReferenceRequest;
  const weekEnd = tf === 'week' && outLatest ? getTradingPeriodEndDate({ market, date: outLatest.date }) : null;
  const session = weekEnd?.ok && evaluateMarketSession({ market, taskCategory: 'trading_day_post_close' });
  const weeklyContext = tf === 'week' ? {
    endDate: weekEnd?.date ?? null,
    complete: Boolean(session && outLatest.date === weekEnd.date &&
      (session.localDate > weekEnd.date || (session.localDate === weekEnd.date && session.allowed))),
    dailyPosition: dailyReference?.confirmedPositionDate && dailyReference.confirmedPosition
      ? { date: dailyReference.confirmedPositionDate, value: dailyReference.confirmedPosition.executedPosPct } : null,
  } : null;

  return {
    ok: true,
    market,
    tf,
    drawdownPct,
    targetVolPct,
    regimeOverride,
    detectedRegimeId,
    ...freshness,
    confirmedPositionDate: confirmed?.date ?? null,
    confirmedPosition: confirmed?.position ?? null,
    activeRegimeId,
    activeRegimeName,
    index: indexChoice(def),
    availableIndices: ALL_INDICES.map(indexChoice),
    weeklyContext,
    nearResistance,
    rangeFloor,
    basis: computed.basis,
    basisLabel: computed.basisLabel,
    coverage: computed.coverage,
    factorCoverage: computed.factorCoverage,
    factorAsOfDate: computed.factorAsOfDate,
    rosterCoverage: computed.rosterCoverage,
    comparisonStats,
    series: outSeries,
    latest: outLatest,
    disclaimer: RESEARCH_DISCLAIMER,
  };
}

const _summaryProviderIds = new WeakMap();
let _summaryProviderSeq = 0;
function getSummaryProviderTag(opts = {}) {
  const fns = [
    opts.fetchKlinesImpl,
    opts.closeQuotesProvider,
    opts.breadthDistProvider,
    opts.volumeTrendProvider,
    opts.shortTermContextProvider,
    opts.stressEvidencesProvider,
    opts.breadthProvider,
  ];
  const parts = fns.map((fn) => {
    if (typeof fn !== 'function') return '0';
    let id = _summaryProviderIds.get(fn);
    if (!id) {
      id = ++_summaryProviderSeq;
      _summaryProviderIds.set(fn, id);
    }
    return String(id);
  });
  const csvSig = opts.historicalBreadthCsvPath || (opts.historicalBreadthCsvPaths ? JSON.stringify(opts.historicalBreadthCsvPaths) : '');
  if (parts.every((x) => x === '0') && !csvSig) return 'prod';
  return `${parts.join('.')}::${csvSig}`;
}

function isValidSummaryIsoDate(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const POSITION_TIER_RANGES = {
  1: '0–20%',
  2: '20–35%',
  3: '35–55%',
  4: '55–70%',
  5: '>70%',
};

function enrichSummaryPositionTier(posPct, rawTier) {
  const base = rawTier && rawTier.tier ? rawTier : classifyPositionTier(posPct);
  return {
    tier: base.tier,
    key: base.key,
    label: base.label,
    color: base.color,
    rangeLabel: POSITION_TIER_RANGES[base.tier] || '0–20%',
  };
}

function filterStressMapAsOf(rawMap, asOfDate) {
  if (!(rawMap instanceof Map)) return new Map();
  if (!asOfDate) return rawMap;
  const out = new Map();
  if (rawMap.maxIvDate && String(rawMap.maxIvDate).slice(0, 10) <= asOfDate) {
    out.maxIvDate = String(rawMap.maxIvDate).slice(0, 10);
  }
  for (const [k, v] of rawMap.entries()) {
    const rowDate = String(k).slice(0, 10);
    if (rowDate <= asOfDate) {
      const sanitizedList = Array.isArray(v)
        ? v.map((ev) => {
            if (!ev || typeof ev !== 'object') return ev;
            if (typeof ev.value === 'string') {
              const datesFound = ev.value.match(/\b(\d{4}-\d{2}-\d{2})\b/g) || [];
              if (datesFound.some((dt) => dt > rowDate || dt > asOfDate)) {
                if (ev.id === 'protection_credit' && !ev.available) {
                  return { ...ev, value: '本地隐含波动当日暂缺' };
                }
                const cleaned = ev.value.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (m) =>
                  m > rowDate || m > asOfDate ? rowDate : m
                );
                return { ...ev, value: cleaned };
              }
            }
            return ev;
          })
        : v;
      out.set(k, sanitizedList);
    }
  }
  return out;
}

function filterMapAsOf(rawMap, asOfDate) {
  if (!(rawMap instanceof Map)) return new Map();
  if (!asOfDate) return rawMap;
  const out = new Map();
  for (const [k, v] of rawMap.entries()) {
    if (String(k).slice(0, 10) <= asOfDate) {
      out.set(k, v);
    }
  }
  return out;
}

function summarizePosition(point) {
  const pos = point?.position;
  if (!pos) return null;
  const executedPosPct = round2(pos.executedPosPct ?? pos.finalPosPct ?? 0);
  const prevExecutedPosPct = pos.prevFinalPosPct != null ? round2(pos.prevFinalPosPct) : null;
  return {
    executedPosPct, prevExecutedPosPct,
    posDeltaPct: prevExecutedPosPct != null ? round2(executedPosPct - prevExecutedPosPct) : null,
    theoreticalPosPct: round2(pos.theoreticalPosPct ?? executedPosPct),
    trendCorePosPct: round2(pos.trendCorePosPct ?? 0),
    shortTermPosPct: round2(pos.shortTermPosPct ?? 0),
    regimeId: pos.regimeId || 'weak_choppy',
    regimeName: pos.regimeName || REGIME_CONFIGS[pos.regimeId]?.name || '弱市震荡',
    bindingConstraint: pos.bindingConstraint || null,
    positionTier: enrichSummaryPositionTier(executedPosPct, pos.positionTier),
  };
}

function buildSummaryItemText({
  name,
  temperature,
  tempZoneLabel,
  state,
  basisLabel,
  pScore,
  bScore,
  fScore,
  close,
  ma20,
  ma60,
  upperChannel,
  lowerChannel,
  macd,
  position,
  positionBasis,
  confirmedPositionDate,
}) {
  const factorStr =
    bScore != null && fScore != null
      ? `价格 P=${round2(pScore)} / 广度 B=${round2(bScore)} / 参与度 F=${round2(fScore)}`
      : `价格代理 P=${round2(pScore)}（广度/参与度待补）`;
  let channelStr = '';
  if (ma20 != null && ma60 != null) {
    const posDesc =
      close >= ma20 && ma20 >= ma60
        ? '位于 20/60 日均线上方且中期多头排列'
        : close >= ma20
        ? '站上 20 日均线'
        : close < ma60
        ? '运行于 20/60 日均线下方'
        : '处于 20 日均线下方震荡';
    channelStr = `${posDesc}（通道 ${lowerChannel ?? '--'}~${upperChannel ?? '--'}）`;
  }
  const crossStr =
    macd.signal === 'bullish'
      ? macd.lastGoldenCrossDate
        ? `MACD 多头柱体，最近金叉 ${macd.lastGoldenCrossDate}（${macd.lastGoldenCrossBarsAgo} 日前）`
        : 'MACD 维持多头格局'
      : macd.signal === 'bearish'
      ? macd.lastDeathCrossDate
        ? `MACD 空头柱体，最近死叉 ${macd.lastDeathCrossDate}（${macd.lastDeathCrossBarsAgo} 日前）`
        : 'MACD 维持空头格局'
      : 'MACD 动能走平中性';
  const constraintStr = position?.bindingConstraint ? `，主约束「${position.bindingConstraint}」` : '';
  const positionLabel = confirmedPositionDate ? confirmedPositionDate + ' 收盘参考仓位'
    : positionBasis === 'price_proxy' ? '价格代理仓位试算'
      : positionBasis === 'historical_recalculation' ? '历史重算仓位' : '模型仓位试算';
  const positionText = position
    ? `${positionLabel} ${round2(position.executedPosPct)}%（${position.positionTier.label} · ${position.regimeName}${constraintStr}）`
    : '正式仓位等待收盘确认';
  return `${name}温度 ${round2(temperature)}（${tempZoneLabel} · ${state} · ${basisLabel}），${factorStr}；${channelStr ? `${channelStr}；` : ''}${crossStr}；${positionText}。`;
}

async function getMarketTempSummary(params = {}, opts = {}) {
  const signal = opts.signal || null;
  throwIfAborted(signal);
  const tStart = Date.now();
  const rawAsOf = params.asOfDate ?? opts.asOfDate ?? null;
  let asOfDate = null;
  if (rawAsOf !== undefined && rawAsOf !== null && String(rawAsOf).trim() !== '') {
    const cleaned = String(rawAsOf).trim();
    if (!isValidSummaryIsoDate(cleaned)) {
      return {
        ok: false,
        errorCode: 'INVALID_ASOF_DATE',
        error: `无效的截面日期「${cleaned}」，请使用 YYYY-MM-DD 格式`,
        asOfDate: null,
        resolvedDate: null,
        groups: [],
        indices: [],
        disclaimer: RESEARCH_DISCLAIMER,
      };
    }
    asOfDate = cleaned;
  }

  const rawIndexCode = String(params.indexCode || opts.indexCode || '').trim();
  const normIndexTarget = rawIndexCode ? rawIndexCode.toUpperCase().replace(/\.(SH|SZ|BJ|HK|US)$/i, '') : '';
  const targetIndices = rawIndexCode
    ? ALL_INDICES.filter((def) => {
        const candidates = [def.id, def.code, def.secid, def.name]
          .filter(Boolean)
          .map((v) => String(v).trim().toUpperCase());
        const rawUpper = rawIndexCode.toUpperCase();
        return candidates.some((c) => c === rawUpper || c === normIndexTarget || c.replace(/^\d+\./, '') === normIndexTarget);
      })
    : ALL_INDICES;

  const force = Boolean(params.force || opts.force);
  const readOnlyFlag = Boolean(asOfDate || params.readOnly || opts.readOnly || params.isReplaying || opts.isReplaying);
  const skipPersistFlag = Boolean(readOnlyFlag || params.skipPersist || opts.skipPersist);
  const isReplayingFlag = Boolean(asOfDate || params.isReplaying || opts.isReplaying);
  const startEpoch = cacheEpoch;
  const providerTag = getSummaryProviderTag(opts);
  const canonicalTargetKey =
    rawIndexCode && targetIndices.length > 0
      ? targetIndices
          .map((def) => def.id)
          .sort()
          .join(',')
      : normIndexTarget;
  const fullCacheKey = `summary::${asOfDate || 'latest'}::${providerTag}${skipPersistFlag ? '::ro' : ''}`;
  const cacheKey = `${fullCacheKey}${canonicalTargetKey ? `::idx=${canonicalTargetKey}` : ''}`;
  const needsCnRef = !rawIndexCode || targetIndices.some((def) => def.market === 'CN');
  const targetsReference = targetIndices.some(def => def.id === 'cn_all' || def.id === 'sh');
  let fullIndexIds;
  if (!force) {
    const cached = summaryCache.get(cacheKey, 90 * 1000);
    if (cached && (rawIndexCode || cnReferenceAligned(cached.indices.find(i => i.id === 'cn_all')?.date, cached.indices))) {
      return {
        ...cached,
        cached: true,
        elapsedMs: Date.now() - tStart,
      };
    }
    if (rawIndexCode && targetIndices.length > 0) {
      const fullCached = summaryCache.get(fullCacheKey, 90 * 1000);
      if (fullCached && Array.isArray(fullCached.indices)) {
        const cachedTargetIds = new Set(targetIndices.map((def) => def.id));
        const filteredByMarket = { CN: [], HK: [], US: [] };
        for (const item of fullCached.indices) {
          if (item && cachedTargetIds.has(item.id) && filteredByMarket[item.market]) {
            filteredByMarket[item.market].push(item);
          }
        }
        const filteredIndices = [...filteredByMarket.CN, ...filteredByMarket.HK, ...filteredByMarket.US];
        fullIndexIds = new Set(fullCached.indices.map(item => item.id));
        const refDate = fullCached.indices.find(i => i.id === 'cn_all')?.date;
        const aligned = cnReferenceAligned(refDate, targetsReference ? fullCached.indices : filteredIndices);
        if (!aligned) fullIndexIds.delete('cn_all');
        if (filteredIndices.length === targetIndices.length && (!needsCnRef || aligned)) {
          let filteredResolvedDate = null;
          for (const item of filteredIndices) {
            if (!filteredResolvedDate || item.date > filteredResolvedDate) filteredResolvedDate = item.date;
          }
          return {
            ...fullCached,
            resolvedDate: filteredResolvedDate,
            cached: true,
            elapsedMs: Date.now() - tStart,
            groups: [
              { market: 'CN', label: `01 A 股 (${filteredByMarket.CN.length} 只)`, count: filteredByMarket.CN.length, items: filteredByMarket.CN },
              { market: 'HK', label: `02 港股 (${filteredByMarket.HK.length} 只)`, count: filteredByMarket.HK.length, items: filteredByMarket.HK },
              { market: 'US', label: `03 美股 (${filteredByMarket.US.length} 只)`, count: filteredByMarket.US.length, items: filteredByMarket.US },
            ],
            indices: filteredIndices,
            unavailableIndices: fullCached.unavailableIndices?.filter(i => targetIndices.some(def => def.id === i.id)),
            closeArchive: fullCached.closeArchive?.filter(i => targetIndices.some(def => def.id === i.id)),
          };
        }
      }
    }
  }
  if (rawIndexCode && targetIndices.length === 0) {
    return {
      ok: true,
      asOfDate,
      resolvedDate: null,
      cached: false,
      elapsedMs: Date.now() - tStart,
      groups: [],
      indices: [],
      disclaimer: RESEARCH_DISCLAIMER,
    };
  }

  // 计算阶段必须保留 CN 短线情绪上下文所依赖的参考指数（全A cn_all / 上证 sh），
  // 仅在最终输出装配阶段按 indexCode 筛选返回项，避免单查某 CN 指数时破坏参考温度与接力风控计算。
  const targetIdSet = rawIndexCode ? new Set(targetIndices.map((def) => def.id)) : null;
  const computeIndices = rawIndexCode
    ? ALL_INDICES.filter((def) => targetIdSet.has(def.id) || (needsCnRef && (def.id === 'cn_all' || def.id === 'sh')))
    : ALL_INDICES;

  const reqSeq = ++nextSummaryRequestSeq;
  // Full summaries and all their slices share one commit order. After LRU eviction,
  // start a new sequence floor so an older in-flight request cannot revive the entry.
  if (summaryCommittedSeq.get(fullCacheKey, Infinity) === null) {
    summaryCommittedSeq.set(fullCacheKey, reqSeq - 1);
  }
  const klineLimit = 600;
  const klineForce = Boolean(force || typeof opts.fetchKlinesImpl === 'function');

  // 1) 并发拉取目标指数及所需参考指数 600 日K线 + CN 辅助数据（每市场仅1次）+ 三市场压力证据（每市场仅1次）
  const [
    indexKlinesList,
    breadthDistRaw,
    cnVolTrendRaw,
    cnStressRaw,
    hkStressRaw,
    usStressRaw,
  ] = await Promise.all([
    Promise.all(
      computeIndices.map(async (def) => {
        try {
          const snapshot = await fetchIndexKlines(def, 'day', klineLimit, {
            ...opts, asOfDate, force:klineForce, retryMissingBars:fullIndexIds && !fullIndexIds.has(def.id),
          });
          if (!asOfDate) return { def, ...await getVerifiedIndexSnapshot(def, 'day', snapshot, opts) };
          return { def, bars: snapshot.bars, freshness: {
            historicalBarClosed: false, barFetchedAt: null, barCloseVerified: false, barVerifiedQuoteAt: null,
          } };
        } catch {
          return { def, bars: [] };
        }
      })
    ),
    (typeof opts.breadthDistProvider === 'function'
      ? opts.breadthDistProvider()
      : fetchAllABreadthDistribution({ force, asOfDate, signal })
    ).catch(() => null),
    (typeof opts.volumeTrendProvider === 'function'
      ? opts.volumeTrendProvider()
      : fetchCnTwoMarketVolumeTrend({ force, signal })
    ).catch(() => null),
    fetchMarketStressEvidences('CN', 600, { ...opts, asOfDate, force }).catch(() => new Map()),
    fetchMarketStressEvidences('HK', 600, { ...opts, asOfDate, force }).catch(() => new Map()),
    fetchMarketStressEvidences('US', 600, { ...opts, asOfDate, force }).catch(() => new Map()),
  ]);
  throwIfAborted(signal);

  // 严格因果截断：若指定 asOfDate，则过滤所有未来日数据
  const truncatedIndexList = indexKlinesList.map(({ def, bars, freshness }) => ({
    def,
    freshness,
    bars: asOfDate ? bars.filter((b) => b.date <= asOfDate) : bars,
  }));

  const breadthDistUsable =
    breadthDistRaw?.available && (!asOfDate || (breadthDistRaw.asOfDate && breadthDistRaw.asOfDate <= asOfDate))
      ? breadthDistRaw
      : null;
  const dailyBreadthMap = filterMapAsOf(buildDailyBreadthMap(breadthDistUsable), asOfDate);

  const cnVolTrendUsable =
    cnVolTrendRaw && (!asOfDate || (cnVolTrendRaw.asOfDate && cnVolTrendRaw.asOfDate <= asOfDate))
      ? cnVolTrendRaw
      : null;

  const stressByMarket = {
    CN: filterStressMapAsOf(cnStressRaw, asOfDate),
    HK: filterStressMapAsOf(hkStressRaw, asOfDate),
    US: filterStressMapAsOf(usStressRaw, asOfDate),
  };

  const prefetchedBreadth = await prefetchMarketBreadthPools(truncatedIndexList, { ...opts, asOfDate, force });
  const summaryIntradaySnap = !asOfDate ? readCachedIntradaySnapshotSafe(opts) : null;

  // 2) 并发计算 15 只指数的正交温度 v2（按市场批量复用 MarketFabric）
  const computedList = await Promise.all(
    truncatedIndexList.map(async ({ def, bars, freshness }) => {
      if (!bars.length || signal?.aborted) return { def, bars: [], computed: null };
      const computed = await computeIndexTemperatureAdaptive(def, bars, {
        ...opts,
        _prefetchedBreadth: prefetchedBreadth,
        asOfDate,
        tf: 'day',
        force,
        verifiedCloseDate: freshness?.barCloseVerified ? freshness.barEvidence?.date : null,
        dailyBreadthMap: def.market === 'CN' ? dailyBreadthMap : new Map(),
      });
      return { def, bars, computed, freshness };
    })
  );
  throwIfAborted(signal);

  // 3) CN 短线情绪上下文（仅 1 次，严格截断至 <= asOfDate）
  const cnAllItem = computedList.find((x) => x.def.id === 'cn_all' && x.computed?.annotated?.length);
  const shItem = computedList.find((x) => x.def.id === 'sh' && x.computed?.annotated?.length);
  const cnRefLast = cnAllItem?.computed?.annotated?.at(-1) || shItem?.computed?.annotated?.at(-1) || null;
  const totalTradableCount =
    breadthDistUsable?.available && Number(breadthDistUsable.totalTradableCount ?? breadthDistUsable.coveredCount) > 0
      ? Number(breadthDistUsable.totalTradableCount ?? breadthDistUsable.coveredCount)
      : null;
  const totalTradableAsOfDate = breadthDistUsable?.available ? breadthDistUsable.asOfDate ?? null : null;
  const stCtx = needsCnRef
    ? await (typeof opts.shortTermContextProvider === 'function'
        ? opts.shortTermContextProvider({
            marketTemp: cnRefLast?.temperature ?? 50,
            marketTempAsOfDate: cnRefLast?.date ?? null,
            volRatio20d: cnVolTrendUsable?.volRatio20d ?? null,
            volRatioAsOfDate: cnVolTrendUsable?.asOfDate ?? null,
            totalTradableCount,
            totalTradableAsOfDate,
            asOfDate,
            readOnly: readOnlyFlag,
            skipPersist: skipPersistFlag,
            isReplaying: isReplayingFlag,
            force,
          })
        : fetchCnShortTermSentimentContext({
            marketTemp: cnRefLast?.temperature ?? 50,
            marketTempAsOfDate: cnRefLast?.date ?? null,
            volRatio20d: cnVolTrendUsable?.volRatio20d ?? null,
            volRatioAsOfDate: cnVolTrendUsable?.asOfDate ?? null,
            totalTradableCount,
            totalTradableAsOfDate,
            asOfDate,
            readOnly: readOnlyFlag,
            skipPersist: skipPersistFlag,
            isReplaying: isReplayingFlag,
            force,
            signal,
          })
      ).catch(() => null)
    : null;
  throwIfAborted(signal);

  const cnShortTermByDate = filterMapAsOf(stCtx?.seriesByDate || new Map(), asOfDate);
  const cnLatestShortTermMeta =
    stCtx?.latestMeta && (!asOfDate || (stCtx.latestMeta.date && stCtx.latestMeta.date <= asOfDate))
      ? stCtx.latestMeta
      : null;

  // 4) 组装每只目标指数的通道、仓位 v2、MACD 与白盒结构摘要（最终输出阶段才按 indexCode 筛选）
  const itemsByMarket = { CN: [], HK: [], US: [] };
  for (const { def, bars, computed, freshness } of computedList) {
    if (targetIdSet && !targetIdSet.has(def.id)) continue;
    const ann = computed?.annotated || [];
    if (!ann.length) continue;

    const liveCn = !asOfDate && def.market === 'CN';
    const analysis = buildIndexAnalysisSeries(ann, {
      market: def.market,
      tf: 'day',
      drawdownPct: 0,
      targetVolPct: 10,
      regimeOverride: 'auto',
      dailyBreadthMap: def.market === 'CN' ? dailyBreadthMap : new Map(),
      shortTermByDate: def.market === 'CN' ? cnShortTermByDate : new Map(),
      latestShortTermMeta: def.market === 'CN' ? cnLatestShortTermMeta : null,
      stressEvidencesByDate: stressByMarket[def.market] || new Map(),
      positionStateEligible: liveCn ? livePositionStateGate(def, freshness) : undefined,
    });

    const latestAnn = ann[ann.length - 1];
    const latestPt = analysis.latest;
    if (!latestPt || !latestPt.position) continue;

    const macd = computeMacdSeries(bars, 12, 26, 9);
    const positionPoint = liveCn ? lastConfirmedPositionPoint(def, analysis.series, freshness) : latestPt;
    const confirmedPositionDate = liveCn ? positionPoint?.date ?? null : null;
    const posObj = summarizePosition(positionPoint);

    const tempZone = latestAnn.tempZone || (latestAnn.temperature >= 70 ? 'hot' : latestAnn.temperature < 30 ? 'cold' : 'neutral');
    const tempZoneLabel =
      latestAnn.tempZoneLabel || (latestAnn.temperature >= 70 ? '高温区(≥70)' : latestAnn.temperature < 30 ? '低温区(<30)' : '中性区');
    const basis = latestAnn.basis || computed.basis || 'price_proxy';
    const basisLabel = latestAnn.basisLabel || computed.basisLabel || getBasisLabel(basis);
    const positionBasis = confirmedPositionDate ? 'confirmed_close' : basis === 'price_proxy' ? 'price_proxy'
      : asOfDate ? 'historical_recalculation' : 'model';
    const intradayFactor =
      liveCn ? extractIntradayFactorForPool(summaryIntradaySnap, def.id, latestAnn.date) : null;
    const lastFullFactor = computed.lastFullFactor || null;
    const displayReading = buildDisplayReading({
      latest: latestAnn,
      lastFullFactor,
      intradayFactor,
      breadthStatus: computed.breadthStatus,
      breadthError: computed.breadthError,
    });

    const summaryItem = {
      ...freshness,
      id: def.id,
      code: def.code,
      secid: def.secid,
      name: def.name,
      market: def.market,
      date: latestAnn.date,
      instrument: temperatureInstrument(def),
      close: round2(latestAnn.close),
      pct: round2(latestAnn.pct),
      temperature: round2(latestAnn.temperature),
      tempDelta: latestAnn.tempDelta != null ? round2(latestAnn.tempDelta) : null,
      tempZone,
      tempZoneLabel,
      state: latestAnn.state || '中性震荡',
      basis,
      basisLabel,
      factorAsOfDate: computed.factorAsOfDate,
      factorCoverage: computed.factorCoverage,
      lastFullFactor,
      intradayFactor,
      displayReading,
      breadthStatus: computed.breadthStatus,
      breadthError: computed.breadthError,
      rosterCoverage: computed.rosterCoverage,
      pScore: round2(latestAnn.pScore ?? latestAnn.temperature),
      bScore: latestAnn.bScore != null ? round2(latestAnn.bScore) : null,
      fScore: latestAnn.fScore != null ? round2(latestAnn.fScore) : null,
      contribP: round2(latestAnn.contribP ?? (latestAnn.pScore ?? latestAnn.temperature) - 50),
      contribB: latestAnn.contribB != null ? round2(latestAnn.contribB) : null,
      contribF: latestAnn.contribF != null ? round2(latestAnn.contribF) : null,
      shortTrendPct: latestPt.shortTrendPct != null ? round2(latestPt.shortTrendPct) : null,
      midTrendPct: latestPt.midTrendPct != null ? round2(latestPt.midTrendPct) : null,
      longTrendPct: latestPt.longTrendPct != null ? round2(latestPt.longTrendPct) : null,
      upperChannel: latestPt.upperChannel != null ? round2(latestPt.upperChannel) : null,
      lowerChannel: latestPt.lowerChannel != null ? round2(latestPt.lowerChannel) : null,
      midChannel: latestPt.midChannel != null ? round2(latestPt.midChannel) : null,
      ma20: latestPt.ma20 != null ? round2(latestPt.ma20) : null,
      ma60: latestPt.ma60 != null ? round2(latestPt.ma60) : null,
      nearResistance: analysis.nearResistance != null ? round2(analysis.nearResistance) : null,
      rangeFloor: analysis.rangeFloor != null ? round2(analysis.rangeFloor) : null,
      macd,
      position: posObj,
      positionBasis,
      ...(liveCn ? { confirmedPositionDate } : {}),
      summaryText: buildSummaryItemText({
        name: def.name,
        temperature: latestAnn.temperature,
        tempZoneLabel,
        state: latestAnn.state || '中性震荡',
        basisLabel,
        pScore: latestAnn.pScore ?? latestAnn.temperature,
        bScore: latestAnn.bScore,
        fScore: latestAnn.fScore,
        close: latestAnn.close,
        ma20: latestPt.ma20,
        ma60: latestPt.ma60,
        upperChannel: latestPt.upperChannel,
        lowerChannel: latestPt.lowerChannel,
        macd,
        position: posObj,
        positionBasis,
        confirmedPositionDate,
      }),
    };
    itemsByMarket[def.market].push(summaryItem);
  }

  const groups = [
    { market: 'CN', label: `01 A 股 (${itemsByMarket.CN.length} 只)`, count: itemsByMarket.CN.length, items: itemsByMarket.CN },
    { market: 'HK', label: `02 港股 (${itemsByMarket.HK.length} 只)`, count: itemsByMarket.HK.length, items: itemsByMarket.HK },
    { market: 'US', label: `03 美股 (${itemsByMarket.US.length} 只)`, count: itemsByMarket.US.length, items: itemsByMarket.US },
  ];
  const indices = [...itemsByMarket.CN, ...itemsByMarket.HK, ...itemsByMarket.US];
  const cnRefAligned = cnReferenceAligned(cnAllItem?.computed.annotated.at(-1)?.date, indices);
  let resolvedDate = null;
  for (const item of indices) {
    if (!resolvedDate || item.date > resolvedDate) resolvedDate = item.date;
  }

  const result = {
    ok: true,
    asOfDate,
    resolvedDate,
    cached: false,
    elapsedMs: Date.now() - tStart,
    groups,
    indices,
    unavailableIndices: targetIndices.filter(def => !indices.some(item => item.id === def.id)).map(indexChoice),
    closeArchive: asOfDate ? getTemperatureReplayArchive(asOfDate, targetIndices) : undefined,
    disclaimer: RESEARCH_DISCLAIMER,
  };

  throwIfAborted(signal);
  const lastCommittedSeq = summaryCommittedSeq.get(fullCacheKey, Infinity);
  if (indices.length > 0 && startEpoch === cacheEpoch && lastCommittedSeq !== null && reqSeq > lastCommittedSeq) {
    summaryCommittedSeq.set(fullCacheKey, reqSeq);
    if (!rawIndexCode) {
      invalidateDerivedSummaryCaches(fullCacheKey);
    } else {
      const full = summaryCache.get(fullCacheKey, 90 * 1000);
      const advanced = full ? computedList.filter(({def, computed}) => {
        const day = computed?.annotated?.at(-1)?.date;
        return day && day > (full.indices.find(item => item.id === def.id)?.date || '');
      }) : [];
      if (targetsReference || force || advanced.length) {
        summaryCache.delete(fullCacheKey);
        if (targetsReference || advanced.some(({def}) => def.id === 'cn_all' || def.id === 'sh')) {
          invalidateDerivedSummaryCaches(fullCacheKey);
        }
      }
    }
    if (needsCnRef && !cnRefAligned) {
      // Ordinary retries must also bypass the precise stale K-line snapshot.
      // A newer concurrent upstream read may already have replaced it.
      const refKey = 'idx_kline::cn_all::day::' + klineLimit;
      const barsRead = indexKlinesList.find(i => i.def.id === 'cn_all')?.bars;
      if (barsRead && klineCache.get(refKey)?.bars === barsRead) klineCache.delete(refKey);
    }
    if (!rawIndexCode || !needsCnRef || cnRefAligned) summaryCache.set(cacheKey, { ...result });
    else summaryCache.delete(cacheKey);
  }
  return result;
}

async function refreshMarketTemp(params = {}) {
  const market = normalizeMarket(params.market || 'CN');
  clearMarketTempCaches();
  const overview = await getMarketTempOverview(
    { market, days: 120, force: true, deferSector: true },
    { force: true, persistSnapshot: true }
  );
  // 若当前刷新的是 US/HK，同时顺带刷新一次 CN 快照蓄水（不阻塞主返回失败）
  if (market !== 'CN') {
    await getMarketTempOverview({ market: 'CN', days: 60, force: true, deferSector: true }, { force: true, persistSnapshot: true }).catch(
      () => null
    );
  }
  return {
    ok: true,
    market,
    asOfDate: overview.asOfDate,
    fetchedAt: overview.fetchedAt,
    selectedIndexId: overview.selectedIndexId,
  };
}

async function captureDailyTemperatureSnapshot(opts = {}) {
  const overview = await getMarketTempOverview(
    { market: 'CN', days: 60, force: true, deferSector: true },
    { ...opts, force: true, persistSnapshot: true }
  );
  return {
    ok: overview.closeArchived,
    closeArchived: overview.closeArchived,
    asOfDate: overview.asOfDate,
    cnMarketTemp: overview.archivedCnTemperature,
    closeProgress: overview.closeProgress,
    shortTermTemp: overview.shortTermSentiment?.temperature ?? null,
    medianPct: overview.breadthDistribution?.medianPct ?? null,
  };
}

module.exports = {
  INDEX_CATALOG,
  ALL_INDICES,
  RESEARCH_DISCLAIMER,
  REGIME_CONFIGS,
  HISTORICAL_CUTOFF_DATE,
  HS300_HISTORICAL_CUTOFF_DATE,
  clearMarketTempCaches,
  loadHistoryStore,
  getTemperatureCloseProgress,
  getMarketTempConfirmedCards,
  getMarketTempSectorHeat: fetchCnSectorHeat,
  upsertHistorySnapshot,
  fetchIndexKlines,
  fetchSoxIndexKlines,
  getQuantDataDir,
  resolvePythonBin,
  loadHistoricalIndexBreadth,
  loadHistoricalHs300Breadth,
  fetchMarketStressEvidences,
  extractValidPythonBreadthMap,
  extractPartialPythonBreadthMap,
  prefetchMarketBreadthPools,
  buildDisplayReading,
  invalidateBreadthCaches: () => {
    pythonBreadthCache.clear();
    summaryCache.clear();
    cacheEpoch += 1;
  },
  parseTencentKlineAmount,
  computePriceStrengthSeries,
  computeConstituentBreadthTemperature,
  computeIndexStructureTemperatureSeries,
  annotateTemperatureSeries,
  computeIndexTemperatureAdaptive,
  computeShortTermSentimentScore,
  normalizeCnShortTermLiveBundle,
  fetchCnShortTermSentimentContext,
  diagnoseDualDivergence,
  isLimitUpApprox,
  isLimitDownApprox,
  computeBreadthDistributionFromRows,
  fetchAllABreadthDistribution,
  queryLocalDuckDbBreadthRows,
  combineTwoMarketVolumeBars,
  computeStyleSpread,
  computeThreeLayerPosition,
  detectMarketRegime,
  classifyPositionTier,
  stepMarketStressState,
  computePositionV2,
  computeComparisonStats,
  buildIndexAnalysisSeries,
  computeMacdSeries,
  getMarketTempOverview,
  getMarketTempIndexAnalysis,
  getMarketTempSummary,
  refreshMarketTemp,
  captureDailyTemperatureSnapshot,
};
