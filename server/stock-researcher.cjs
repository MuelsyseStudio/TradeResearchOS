'use strict';

/**
 * 二级投研 · 跨市场标的联网实时资料搜集引擎（支持 A 股 / 美股 / 港股 + 跨市场联动基准）
 *
 * 自动并发从权威公开金融源实时抓取并按《三库格式契约》标定证据等级：
 * - [A股] 腾讯前复权 22 日 K 线 + MA5/MA10/MA20 乖离 + 东财 F10 公司概况/财报/主营拆分/股东筹码与解禁/交易所公告/券商研报/实时新闻
 * - [美股] 东财美股 22 日前复权 K 线 + 实时美元行情/市值/PE/PB/MA5乖离 + 东财美股 F10(GAAP) 近6期季报财报 + 美股公司概况 + 中文实时财经新闻
 * - [港股] 东财港股 22 日前复权 K 线 + 实时港元行情/市值/PE/PB + 实时财经新闻
 * - [跨市场联动] 同步采集 A 股主要指数（上证/创业板/科创50）与美股核心基准（纳指100/标普500/道指/费城半导体 SOX/恒生指数）
 */

const fs = require('node:fs');
const path = require('node:path');
const marketFetcher = require('./market-fetcher.cjs');
const {
  CURATED_GLOBAL_STOCKS, CURATED_GLOBAL_FUTURES, FUTURES_EXCHANGE_BY_MKT,
  searchCuratedGlobalCatalog,
} = require('./global-markets.cjs');
const eastmoney = require('./eastmoney-rate-limiter.cjs');
const { stateSubDir, resolveStateSubDirNoCreate } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { normalizeSingleCapYi } = require('./cn-market-cap-contract.cjs');
const { normalizeCnSymbolStrict } = require('./cn-volume-unit-contract.cjs');

const localIntel = require('./phase3-intel-bridge.cjs');
const {resolvePacketReplayCutoff} = localIntel;

// ============================================================================
// Quarterly F10 Local-First Cache (RAM LRU + Disk TTL 24h + fundamentals.duckdb)
// ============================================================================
const F10_CACHE_DEFAULT_TTL_MS = 24 * 3600_000;
const F10_MEM_CACHE_MAX = 256;
const f10MemCache = new Map(); // code -> { cachedAtMs, cachedAt, source, data: { survey, conc, fin, biz, sh } }
const f10CacheStats = { memHits: 0, diskHits: 0, duckdbHits: 0, misses: 0 };

function resolveF10TtlMs(options = {}) {
  const fromOpt = Number(options.f10TtlMs);
  if (Number.isFinite(fromOpt) && fromOpt >= 0) return fromOpt;
  const fromEnv = Number(process.env.SRW_F10_CACHE_TTL_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 0) return fromEnv;
  return F10_CACHE_DEFAULT_TTL_MS;
}

function getF10CacheFilePath(code, createDir = false, options = {}) {
  const safeCode = String(code || '').replace(/[^0-9A-Za-z._-]/g, '');
  if (!safeCode) return null;
  const dir = options.f10CacheDir
    ? path.resolve(options.f10CacheDir)
    : createDir
    ? stateSubDir('f10_cache')
    : resolveStateSubDirNoCreate('f10_cache');
  if (createDir && dir) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  }
  return dir ? path.join(dir, `${safeCode}.json`) : null;
}

function setF10MemCache(code, entry) {
  if (!code || !entry) return;
  if (f10MemCache.has(code)) f10MemCache.delete(code);
  f10MemCache.set(code, entry);
  if (f10MemCache.size > F10_MEM_CACHE_MAX) {
    const oldestKey = f10MemCache.keys().next().value;
    if (oldestKey) f10MemCache.delete(oldestKey);
  }
}

function readLocalF10Bundle(code, options = {}) {
  if (options.forceRefreshF10 === true || options.forceRefresh === true) return null;
  const ttlMs = resolveF10TtlMs(options);
  const now = Date.now();

  // 1. Bounded in-memory LRU cache
  const mem = f10MemCache.get(code);
  if (mem && now - mem.cachedAtMs <= ttlMs) {
    f10CacheStats.memHits += 1;
    // refresh LRU position
    f10MemCache.delete(code);
    f10MemCache.set(code, mem);
    return { ...mem, hitSource: 'memory' };
  }

  // 2. Persistent disk cache (f10_cache/<code>.json)
  const diskPath = getF10CacheFilePath(code, false, options);
  if (diskPath && fs.existsSync(diskPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
      const cachedAtMs = Number(parsed?.cachedAtMs || 0);
      if (parsed?.data && cachedAtMs > 0 && now - cachedAtMs <= ttlMs) {
        const entry = {
          cachedAtMs,
          cachedAt: parsed.cachedAt || new Date(cachedAtMs).toISOString(),
          source: parsed.source || 'disk',
          data: parsed.data,
        };
        setF10MemCache(code, entry);
        f10CacheStats.diskHits += 1;
        return { ...entry, hitSource: 'disk' };
      }
    } catch {
      // ignore corrupted cache entry
    }
  }
  return null;
}

function writeLocalF10Bundle(code, data, source = 'eastmoney', options = {}) {
  if (!code || !data) return;
  const cachedAtMs = Date.now();
  const cachedAt = new Date(cachedAtMs).toISOString();
  const entry = { cachedAtMs, cachedAt, source, data };
  setF10MemCache(code, entry);
  const diskPath = getF10CacheFilePath(code, true, options);
  if (diskPath) {
    try {
      atomicWriteFileSync(diskPath, JSON.stringify(entry), 'utf8');
    } catch {
      // non-fatal disk cache write error
    }
  }
}

async function tryReadLocalFundamentalsDuckDb(code, options = {}) {
  if (options.skipLocalDuckDb === true) return null;
  try {
    const config = localIntel.loadSavedQuantConfigReadOnly(options);
    const dataDir = localIntel.resolveIntelDataDirReadOnly(options, config);
    const fundDbPath = path.join(dataDir, 'duckdb', 'fundamentals.duckdb');
    if (!fs.existsSync(fundDbPath)) return null;
    const { isDbWriteLocked } = require('./duckdb-lock-manager.cjs');
    if (isDbWriteLocked(fundDbPath)) return null;

    const suffix = /^6/.test(code) ? 'SH' : /^(4|8|92)/.test(code) ? 'BJ' : 'SZ';
    const symbol = `${code}.${suffix}`;
    const pyBin = localIntel.resolveIntelPythonBinReadOnly(options, config);
    const quantRoot = path.resolve(__dirname, '..', 'quant_engine');
    const { execFile } = require('node:child_process');
    const payload = await new Promise((resolve) => {
      execFile(
        pyBin,
        ['-B', '-m', 'quant_engine.company_cli', 'annual', '--symbol', symbol, '--data-dir', dataDir, '--read-only'],
        {
          cwd: quantRoot,
          windowsHide: true,
          encoding: 'utf8',
          timeout: Math.min(8000, Number(options.localDuckDbTimeoutMs) || 3500),
          maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
        },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          try {
            resolve(JSON.parse(stdout));
          } catch {
            resolve(null);
          }
        }
      );
    });
    if (!payload || !payload.ok) return null;
    const quarterly = Array.isArray(payload.quarterly) ? payload.quarterly : [];
    const annual = Array.isArray(payload.annual) ? payload.annual : [];
    const segments = Array.isArray(payload.segments) ? payload.segments : [];
    if (quarterly.length === 0 && annual.length === 0 && segments.length === 0) return null;

    // Map fundamentals.duckdb rows into NewFinanceAnalysis & BusinessAnalysis shapes
    const finData = (quarterly.length > 0 ? quarterly.slice(-5).reverse() : annual.slice(-5).reverse()).map((r) => ({
      REPORT_DATE_NAME: r.period_type || (r.fiscal_year ? `${r.fiscal_year}年报` : String(r.report_date || '').slice(0, 10)),
      REPORT_DATE: r.report_date || (r.fiscal_year_end ? String(r.fiscal_year_end) : ''),
      NOTICE_DATE: r.notice_date || '',
      CURRENCY: r.currency || 'CNY',
      TOTALOPERATEREVE: r.revenue ?? null,
      TOTALOPERATEREVETZ: r.revenue_yoy_pct ?? null,
      PARENTNETPROFIT: r.net_profit_parent ?? null,
      PARENTNETPROFITTZ: r.net_profit_yoy_pct ?? null,
      KCFJCXSYJLR: r.net_profit_deduct ?? null,
      KCFJCXSYJLRTZ: null,
      XSMLL: r.gross_margin_pct ?? null,
      XSJLL: r.net_margin_pct ?? null,
      ROEJQ: r.roe_pct ?? null,
      ZCFZL: r.debt_ratio_pct ?? null,
      EPSJB: r.eps_basic ?? null,
      MGJYXJJE: null,
    }));
    const latestYear = segments.length > 0 ? Math.max(...segments.map((s) => Number(s.fiscal_year || 0))) : 0;
    const bizRows = segments
      .filter((s) => Number(s.fiscal_year || 0) === latestYear)
      .map((s) => ({
        REPORT_DATE: `${s.fiscal_year}-12-31`,
        CURRENCY: s.currency || 'CNY',
        MAINOP_TYPE: '2',
        ITEM_NAME: s.segment_name_zh || s.segment_name || '',
        MAIN_BUSINESS_INCOME: s.revenue ?? null,
        MBI_RATIO: s.revenue_share_pct != null ? Number(s.revenue_share_pct) / 100 : null,
        GROSS_RPOFIT_RATIO: s.gross_margin_pct != null ? Number(s.gross_margin_pct) / 100 : null,
      }));
    f10CacheStats.duckdbHits += 1;
    return {
      fin: finData.length > 0 ? { data: finData } : null,
      biz: bizRows.length > 0 ? { zygcfx: bizRows } : null,
    };
  } catch {
    return null;
  }
}

function clearF10LocalCache() {
  f10MemCache.clear();
}

function getF10CacheStats() {
  return { ...f10CacheStats, memEntries: f10MemCache.size };
}

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

function round2(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function scaleRound2(v, mult = 1, div = 1) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number(((n * mult) / div).toFixed(2)) : null;
}

function toNumberOrNull(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toYi(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number((n / 1e8).toFixed(2)) : null;
}

function toBillion(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number((n / 1e9).toFixed(3)) : null;
}

function toMillion(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Number((n / 1e6).toFixed(2)) : null;
}

function avg(arr) {
  if (!arr.length) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

async function fetchJson(url, timeoutMs = 9000) {
  if (eastmoney.isEastmoneyUrl(url)) {
    return eastmoney.fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchText(url, timeoutMs = 9000) {
  if (eastmoney.isEastmoneyUrl(url)) {
    return eastmoney.fetchEastmoneyText(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function inferMarketFromCode(num) {
  if (num.startsWith('4') || num.startsWith('8') || num.startsWith('92')) return 'BJ';
  if (/^(?:5[01268]|[69])/.test(num)) return 'SH';
  return 'SZ';
}

function normalizeSuggestItem(item) {
  if (!item || !item.Code) return null;
  const code = String(item.Code).trim();
  const mktNum = String(item.MktNum ?? '').trim();
  const classify = String(item.Classify || '').trim();
  const secType = String(item.SecurityTypeName || '').trim();
  const jys = String(item.JYS || '').trim();
  const name = String(item.Name || code).trim();

  // A 股（沪深京 6 位代码）
  if (['1', '0'].includes(mktNum) && /^\d{6}$/.test(code) && (classify === 'AStock' || /A股|科创|创业|主板|北交所|沪A|深A|ETF|基金/i.test(secType))) {
    const market = mktNum === '1' ? 'SH' : inferMarketFromCode(code);
    return {
      resolved: true,
      marketKind: 'CN',
      currency: 'CNY',
      mktNum,
      secid: `${mktNum}.${code}`,
      code,
      market,
      secuCode: `${code}.${market}`,
      f10Code: `${market}${code}`,
      usF10Code: '',
      name,
      boardType: secType || (market === 'SH' ? '沪A' : market === 'BJ' ? '北交所' : '深A'),
      classify,
    };
  }

  // 美股（NASDAQ=105, NYSE=106, AMEX=107）
  if (['105', '106', '107'].includes(mktNum) && (classify === 'UsStock' || /美股|粉单|NASDAQ|NYSE|AMEX/i.test(`${secType} ${jys}`))) {
    const suffix = mktNum === '105' ? 'O' : mktNum === '106' ? 'N' : 'A';
    const exchange = jys || (mktNum === '105' ? 'NASDAQ' : mktNum === '106' ? 'NYSE' : 'AMEX');
    return {
      resolved: true,
      marketKind: 'US',
      currency: 'USD',
      mktNum,
      secid: `${mktNum}.${code}`,
      code,
      market: exchange,
      secuCode: `${code}.US`,
      f10Code: '',
      usF10Code: `${code}.${suffix}`,
      name,
      boardType: `美股 · ${exchange}`,
      classify,
    };
  }

  // 港股（MktNum=116）
  if (mktNum === '116' && /^\d{5}$/.test(code)) {
    return {
      resolved: true,
      marketKind: 'HK',
      currency: 'HKD',
      mktNum,
      secid: `116.${code}`,
      code,
      market: 'HK',
      secuCode: `${code}.HK`,
      f10Code: '',
      usF10Code: '',
      name,
      boardType: secType || '港股',
      classify,
    };
  }

  // 台湾证交所 TWSE (178) / 韩国 KRX (177) / 法国泛欧 XPAR (186) / 英国 LSE (155,156) / 日本 JPX (176) / 德国 XETR (185)
  const intlMap = {
    '178': { marketKind: 'TW', currency: 'TWD', suffix: '.TW', ex: 'TWSE', label: '台股 · TWSE' },
    '177': { marketKind: 'KR', currency: 'KRW', suffix: '.KS', ex: 'KRX', label: '韩股 · KRX' },
    '186': { marketKind: 'FR', currency: 'EUR', suffix: '.PA', ex: 'Euronext Paris', label: '法股 · 泛欧巴黎' },
    '155': { marketKind: 'UK', currency: 'GBp', suffix: '.L', ex: 'LSE', label: '英股 · 伦敦LSE' },
    '156': { marketKind: 'UK', currency: 'GBp', suffix: '.L', ex: 'LSE-IOB', label: '英股 · 伦敦国际板' },
    '176': { marketKind: 'JP', currency: 'JPY', suffix: '.T', ex: 'JPX', label: '日股 · 东京JPX' },
    '185': { marketKind: 'DE', currency: 'EUR', suffix: '.DE', ex: 'XETR', label: '德股 · 法兰克福' },
  };
  if (intlMap[mktNum]) {
    const im = intlMap[mktNum];
    return {
      resolved: true,
      marketKind: im.marketKind,
      currency: im.currency,
      mktNum,
      secid: `${mktNum}.${code}`,
      code,
      market: im.ex,
      secuCode: `${code}${im.suffix}`,
      f10Code: '',
      usF10Code: '',
      name,
      boardType: im.label,
      classify: classify || im.ex,
    };
  }

  // 全球期货交易所 (COMEX / NYMEX / CBOT / SGX / ICE / LME / SHFE / DCE / CZCE / INE / GFEX / CFFEX)
  if (FUTURES_EXCHANGE_BY_MKT[mktNum]) {
    const fm = FUTURES_EXCHANGE_BY_MKT[mktNum];
    return {
      resolved: true,
      marketKind: 'FUT',
      currency: fm.currency,
      mktNum,
      secid: `${mktNum}.${code}`,
      code,
      market: fm.exchange,
      secuCode: `${fm.exchange}.${code}`,
      f10Code: '',
      usF10Code: '',
      name,
      boardType: `期货 · ${fm.labelZh}`,
      classify: 'FUT',
    };
  }

  return null;
}

/**
 * 统一全球跨市场证券与期货搜索（支持 A股 / 美股 / 港股 / 台股 / 韩股 / 法股 / 英股 / 日股 / 德股 / 世界期货）
 */
const curatedAliases = new Map([...CURATED_GLOBAL_STOCKS, ...CURATED_GLOBAL_FUTURES]
  .map(item => [item.secid, item.aliases || []]));

function explicitStockTarget(q, offlineOnly = false) {
  const cn = q.match(/\b(?:(SH|SZ|BJ)\.?|([01])\.)?(\d{6})\b(?:\.(SH|SZ|BJ)\b)?/i);
  if (cn) {
    const code = cn[3];
    const market = (cn[4] || cn[1] || (cn[2] === '1' ? 'SH' : inferMarketFromCode(code))).toUpperCase();
    const mktNum = market === 'SH' ? '1' : '0';
    return {resolved: true, code, name: code, market, marketKind: 'CN', currency: 'CNY', mktNum,
      secid: mktNum + '.' + code, secuCode: code + '.' + market, f10Code: market + code, usF10Code: '',
      boardType: '', classify: 'AStock'};
  }
  const hk = q.match(/\b(\d{1,5})\.HK\b/i) || q.match(/^(?:116\.)?(\d{5})$/);
  if (hk) return normalizeSuggestItem({Code: hk[1].padStart(5, '0'), MktNum: '116'});
  const ticker = q.toUpperCase();
  const secid = ticker.match(/^(10[567])\.([A-Z][A-Z0-9-]{0,9}(?:\.[A-Z])?)$/);
  if (secid) return normalizeSuggestItem({Code: secid[2], MktNum: secid[1], Classify: 'UsStock'});
  const us = ticker.match(/\b([A-Z][A-Z0-9-]{0,9}(?:\.[A-Z])?)\.(US|NASDAQ|NYSE|AMEX|O|N|A)\b/) ||
    (offlineOnly && /^[A-Z][a-z]+$/.test(q) ? null : ticker.match(/^([A-Z]{1,6}(?:[.-][A-Z])?)$/)) ||
    ticker.match(/[（(]\s*([A-Z]{1,6})\s*[）)]/);
  if (!us) return null;
  const code = us[1];
  const mktNum = {NASDAQ: '105', O: '105', NYSE: '106', N: '106', AMEX: '107', A: '107'}[us[2]];
  if (mktNum) return normalizeSuggestItem({Code: code, MktNum: mktNum, Classify: 'UsStock'});
  // A bare US ticker identifies the company but does not identify its quote exchange.
  return {resolved: true, code, name: code, market: 'US', marketKind: 'US', currency: 'USD', mktNum: '',
    secid: '', secuCode: code + '.US', f10Code: '', usF10Code: '', boardType: '', classify: 'UsStock'};
}

async function lookupStockIdentity(q, options) {
  const exact = searchCuratedGlobalCatalog(q).find(item =>
    [item.secid, item.code, item.secuCode, item.name, item.nameEn, ...(curatedAliases.get(item.secid) || [])]
      .some(value => value && value.toLowerCase() === q.toLowerCase()));
  if (exact) return exact;
  const lookup = options.localResolver || localIntel.resolveLocalSymbolReadOnly;
  let hit;
  try {
    hit = await lookup(q, options);
  } catch (err) {
    hit = err;
  }
  if (localIntel.isDbBusy(hit) && (options.offlineOnly || options.readOnly || options.propagateDbBusy)) {
    return {...localIntel.dbBusyResult(hit.error || hit.message), resolved: false, rawQuery: q};
  }
  if (hit?.found) {
    const target = explicitStockTarget(hit.symbol);
    if (target && target.marketKind === hit.marketKind) return {...target, name: hit.name || target.name};
  }
  return null;
}

async function searchSecurities(rawQuery, count = 14, options = {}) {
  if (count && typeof count === 'object') { options = count; count = options.limit ?? 14; }
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  const limit = Math.max(0, Math.trunc(Number(count) || 0));
  if (!limit) return [];
  const offline = options.offlineOnly === true || options.readOnly === true;
  const [local, catalog] = await Promise.all([
    localIntel.searchLocalSymbolsReadOnly(q, {...options, limit}),
    offline ? searchCuratedGlobalCatalog(q) : searchRemoteSecurities(q, limit),
  ]);
  const candidates = new Map();
  for (const row of local.items || []) {
    const target = explicitStockTarget(row.symbol);
    if (target && target.marketKind === row.marketKind) {
      candidates.set(target.secuCode, {...target, name: row.name || target.name});
    }
  }
  for (const target of catalog) {
    const key = target.secuCode || target.secid;
    if (!candidates.has(key) || !candidates.get(key).secid) candidates.set(key, target);
  }
  if (!offline && /^(?:(?:SH|SZ|BJ)\.?|[01]\.)?\d{6}(?:\.(?:SH|SZ|BJ))?$/i.test(q)) {
    const target = explicitStockTarget(q);
    if (target && !candidates.has(target.secuCode) &&
        ![...candidates.values()].some(item => item.secid === target.secid)) {
      const quotes = await marketFetcher.fetchCnBatchQuotes([target.secid], { timeoutMs: 3500 }).catch(() => null);
      const quote = quotes?.get(target.code);
      if (quote?.secid === target.secid && quote.code === target.code &&
          quote.name && quote.name !== target.code && (quote.price > 0 || quote.preClose > 0)) {
        candidates.set(target.secuCode, { ...target, name: quote.name });
      }
    }
  }
  if (!candidates.size && offline) {
    if (localIntel.isDbBusy(local)) return [{...local, resolved:false, rawQuery:q}];
    const target = explicitStockTarget(q, true);
    if (target) candidates.set(target.secuCode, target);
  }
  return [...candidates.values()].slice(0, limit);
}

async function searchRemoteSecurities(q, count) {
  const seen = new Set();
  const results = [];
  // 1) 优先合并精选全球龙头 & 世界各地期货目录（支持中文别名/英文名/Ticker，如 LVMH/TSMC/Samsung/Shell/Gold/WTI/A50）
  for (const hit of searchCuratedGlobalCatalog(q)) {
    if (seen.has(hit.secid)) continue;
    seen.add(hit.secid);
    results.push(hit);
  }

  // 2) 东财全市场 Suggest API（支持全球 10+ 交易所 + 期货合约实时搜索）
  try {
    const cleanQ = q.replace(/\.(TW|KS|PA|L|T|DE|US|HK|SH|SZ|BJ)$/i, '');
    const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(cleanQ)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=${Math.min(Math.max(count, 6), 24)}`;
    const json = await fetchJson(url, 6000);
    const rawList = json?.QuotationCodeTable?.Data || [];
    for (const item of rawList) {
      const norm = normalizeSuggestItem(item);
      if (!norm || seen.has(norm.secid)) continue;
      seen.add(norm.secid);
      results.push(norm);
    }
  } catch {
    // keep curated hits even if suggest times out
  }

  return results.slice(0, Math.max(count, 14));
}

/**
 * 将用户输入解析为标准 A 股 / 美股 / 港股标的身份
 * 支持：
 * - A股：「强一股份」「688809」「东山精密（002384.SZ）」「中际旭创 300308」
 * - 美股：「NVDA」「英伟达」「台积电（TSM.US）」「AVGO」「COHR」「AAPL」「美光」
 * - 港股：「00700」「腾讯控股」「00700.HK」
 */
async function resolveStockQuery(rawQuery, options = {}) {
  const q = String(rawQuery || '').trim();
  if (!q) return {resolved: false, rawQuery: '', marketKind: 'CN', currency: 'CNY'};
  const local = await lookupStockIdentity(q, options);
  const identity = local || explicitStockTarget(q, options.offlineOnly === true || options.readOnly === true);
  if (identity) {
    if (options.requireQuoteSecid && identity.resolved && !identity.secid && !options.offlineOnly && !options.readOnly) {
      const hits = await searchRemoteSecurities(identity.secuCode || identity.code, 12);
      const exact = hits.filter(hit => hit.secid && hit.code.toUpperCase() === identity.code.toUpperCase()
        && hit.marketKind === identity.marketKind);
      if (exact.length === 1) return {...exact[0], rawQuery: q};
    }
    return {...identity, rawQuery: q};
  }
  const cleanedName = q.replace(/[（(][^）)]*[）)]/g, ' ').trim() || q;
  if (options.offlineOnly !== true && options.readOnly !== true) {
    const hits = await searchRemoteSecurities(cleanedName, 12);
    const picked = hits.find(c => c.name === cleanedName && ['CN', 'HK', 'US'].includes(c.marketKind)) ||
      hits.find(c => c.code.toUpperCase() === cleanedName.toUpperCase()) ||
      hits.find(c => c.classify === 'AStock') || hits.find(c => c.classify === 'UsStock') || hits[0];
    if (picked) return {...picked, rawQuery: q};
  }
  return {
    resolved: false,
    rawQuery: q,
    marketKind: 'CN',
    currency: 'CNY',
    mktNum: '',
    secid: '',
    code: '',
    market: '',
    secuCode: '',
    f10Code: '',
    usF10Code: '',
    name: cleanedName || q,
    boardType: '',
  };
}

function resolveStockQueryLocalOnly(rawQuery, options = {}) {
  return resolveStockQuery(rawQuery, {...options, offlineOnly: true, readOnly: true});
}

/**
 * 抓取美股/港股（及通用东财 secid）22日 K 线 + 实时估值快照
 */
async function fetchEastMoneyStockSnapshot(target) {
  const secid = target.secid;
  if (!secid) return { ok: false, error: '缺少 secid' };

  const quoteFields = 'f2,f3,f4,f5,f6,f7,f8,f9,f10,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23';
  const tencentSym =
    target.marketKind === 'US'
      ? `us${target.code}.${target.mktNum === '106' ? 'N' : target.mktNum === '107' ? 'A' : 'OQ'}`
      : `hk${target.code}`;
  const tencentKlineUrl =
    target.marketKind === 'US'
      ? `https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(tencentSym)},day,,,22,qfq`
      : `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(tencentSym)},day,,,22,qfq`;

  const [tRes, qRes] = await Promise.allSettled([
    fetchJson(tencentKlineUrl, 8000),
    fetchJson(
      `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=${quoteFields}&secids=${encodeURIComponent(secid)}`,
      8000
    ),
  ]);

  let klines = [];
  if (tRes.status === 'fulfilled') {
    const node = tRes.value?.data?.[tencentSym];
    const arr = node?.qfqday || node?.day || [];
    klines = arr
      .map((row, idx) => {
        const close = Number(row[2]);
        const prevClose = idx > 0 ? Number(arr[idx - 1][2]) : Number(row[1]);
        return {
          date: String(row[0]),
          open: Number(row[1]),
          close,
          high: Number(row[3]),
          low: Number(row[4]),
          vol: Number(row[5]) || 0,
          amt: 0,
          ampPct: prevClose ? round2(((Number(row[3]) - Number(row[4])) / prevClose) * 100) : null,
          pct: prevClose ? round2(((close - prevClose) / prevClose) * 100) : null,
          chg: prevClose ? round2(close - prevClose) : null,
          turnoverPct: null,
        };
      })
      .filter((k) => Number.isFinite(k.close));
  }

  // 若腾讯日K空，再兜底东财日K
  if (klines.length === 0) {
    try {
      const kJson = await fetchJson(
        `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=101&fqt=1&end=20500101&lmt=22`,
        7000
      );
      klines = (kJson?.data?.klines || [])
        .map((line) => {
          const p = String(line).split(',');
          if (p.length < 11) return null;
          return {
            date: p[0],
            open: Number(p[1]),
            close: Number(p[2]),
            high: Number(p[3]),
            low: Number(p[4]),
            vol: Number(p[5]),
            amt: Number(p[6]),
            ampPct: Number(p[7]),
            pct: Number(p[8]),
            chg: Number(p[9]),
            turnoverPct: Number(p[10]),
          };
        })
        .filter(Boolean);
    } catch {
      // keep empty
    }
  }

  const qItem = qRes.status === 'fulfilled' ? qRes.value?.data?.diff?.[0] : null;
  const kData = null;

  if (!klines.length && !qItem) {
    return {
      ok: false,
      code: target.code,
      name: target.name,
      currency: target.currency,
      marketKind: target.marketKind,
      error: '东财行情与日K暂不可达',
    };
  }

  const latestK = klines[klines.length - 1] || null;
  const closes = klines.map((k) => k.close);
  const livePrice = qItem && qItem.f2 !== '-' && Number.isFinite(Number(qItem.f2)) ? Number(qItem.f2) : latestK?.close ?? null;
  const livePct = qItem && qItem.f3 !== '-' && Number.isFinite(Number(qItem.f3)) ? Number(qItem.f3) : latestK?.pct ?? null;

  const ma5 = closes.length >= 5 ? round2(avg(closes.slice(-5))) : null;
  const ma10 = closes.length >= 10 ? round2(avg(closes.slice(-10))) : null;
  const ma20 = closes.length >= 20 ? round2(avg(closes.slice(-20))) : null;
  const ret5dPct =
    closes.length >= 6 && closes[closes.length - 6] > 0 && livePrice != null
      ? round2(((livePrice - closes[closes.length - 6]) / closes[closes.length - 6]) * 100)
      : null;
  const ret20dPct =
    closes.length >= 20 && closes[0] > 0 && livePrice != null
      ? round2(((livePrice - closes[0]) / closes[0]) * 100)
      : null;

  const rawCap = qItem && qItem.f20 !== '-' ? Number(qItem.f20) : null;
  const rawFloatCap = qItem && qItem.f21 !== '-' ? Number(qItem.f21) : null;
  const rawAmt = qItem && qItem.f6 !== '-' ? Number(qItem.f6) : latestK?.amt ?? null;
  const isUS = target.marketKind === 'US';
  const isCN = target.marketKind === 'CN';
  const cnTotalCapCheck = isCN && rawCap != null ? normalizeSingleCapYi(rawCap, livePrice, secid || target.code, 'eastmoney_yuan') : null;
  const cnFloatCapCheck = isCN && rawFloatCap != null
    ? normalizeSingleCapYi(rawFloatCap, livePrice, secid || target.code, 'eastmoney_yuan', {
        isFloat: true,
        refTotalCapYi: cnTotalCapCheck?.capYi ?? null,
      })
    : null;
  const capUnitAudit =
    isCN && (cnTotalCapCheck || cnFloatCapCheck)
      ? {
          unitStatus: cnTotalCapCheck?.unitStatus || cnFloatCapCheck?.unitStatus || 'degraded_unverified',
          scaleApplied: cnTotalCapCheck?.scaleApplied ?? cnFloatCapCheck?.scaleApplied ?? null,
          sampleCount: 1,
          medianRatio: cnTotalCapCheck?.anchorRatio ?? cnFloatCapCheck?.anchorRatio ?? null,
          sampleChecks: [
            {
              code: target.code,
              close: round2(livePrice),
              capYi: cnTotalCapCheck?.capYi ?? cnFloatCapCheck?.capYi ?? null,
              impliedSharesYi: cnTotalCapCheck?.impliedSharesYi ?? cnFloatCapCheck?.impliedSharesYi ?? null,
            },
          ],
          sourceTag: 'eastmoney-ulist-snapshot',
          degradedReason: cnTotalCapCheck?.degradedReason || cnFloatCapCheck?.degradedReason || null,
        }
      : null;

  return {
    ok: true,
    fetchedAt: nowOffsetISO(),
    source: isUS ? '东方财富美股实时行情 + 前复权22日K' : isCN ? '东方财富A股实时行情 + 前复权22日K' : '东方财富港股实时行情 + 前复权22日K',
    marketKind: target.marketKind,
    currency: target.currency,
    secid,
    code: target.code,
    name: qItem?.f14 || kData?.name || target.name,
    tradeDate: latestK?.date || nowOffsetISO().slice(0, 10),
    close: round2(livePrice),
    open: round2(qItem && qItem.f17 !== '-' ? qItem.f17 : latestK?.open),
    high: round2(qItem && qItem.f15 !== '-' ? qItem.f15 : latestK?.high),
    low: round2(qItem && qItem.f16 !== '-' ? qItem.f16 : latestK?.low),
    preClose: round2(qItem && qItem.f18 !== '-' ? qItem.f18 : null),
    pct: round2(livePct),
    amountYi: isUS ? null : toYi(rawAmt),
    amountUsdM: isUS ? toMillion(rawAmt) : null,
    amountUsdB: isUS ? toBillion(rawAmt) : null,
    volume: qItem && qItem.f5 !== '-' ? Number(qItem.f5) : latestK?.vol ?? null,
    turnoverPct: round2(qItem && qItem.f8 !== '-' ? qItem.f8 : latestK?.turnoverPct),
    volumeRatio: round2(qItem && qItem.f10 !== '-' ? qItem.f10 : null),
    amplitudePct: round2(qItem && qItem.f7 !== '-' ? qItem.f7 : latestK?.ampPct),
    totalCapYi: isUS ? null : isCN ? (cnTotalCapCheck ? cnTotalCapCheck.capYi : null) : toYi(rawCap),
    totalCapUsdB: isUS ? toBillion(rawCap) : null,
    floatCapYi: isCN ? (cnFloatCapCheck ? cnFloatCapCheck.capYi : null) : null,
    ...(capUnitAudit ? { capUnitAudit } : {}),
    peTtm: round2(qItem && qItem.f9 !== '-' ? qItem.f9 : null),
    pb: round2(qItem && qItem.f23 !== '-' ? qItem.f23 : null),
    ma5,
    ma10,
    ma20,
    aboveMa5: livePrice != null && ma5 != null ? livePrice >= ma5 : null,
    ma5BiasPct: livePrice != null && ma5 ? round2(((livePrice - ma5) / ma5) * 100) : null,
    ret5dPct,
    ret20dPct,
    high20d: klines.length ? round2(Math.max(...klines.map((k) => k.high))) : null,
    low20d: klines.length ? round2(Math.min(...klines.map((k) => k.low))) : null,
  };
}

/**
 * 抓取跨市场核心基准指数快照（A股 + 美股 + SOX + 恒生），用于单标研判中的跨市场联动分析
 */
async function fetchCrossMarketBenchmarks() {
  const benchmarkDefs = [
    { secid: '1.000001', code: '000001.SH', name: '上证指数', nameEn: 'SSE Comp', marketKind: 'CN' },
    { secid: '0.399001', code: '399001.SZ', name: '深证成指', nameEn: 'SZSE Comp', marketKind: 'CN' },
    { secid: '0.399006', code: '399006.SZ', name: '创业板指', nameEn: 'ChiNext', marketKind: 'CN' },
    { secid: '1.000688', code: '000688.SH', name: '科创50', nameEn: 'STAR 50', marketKind: 'CN' },
    { secid: '0.899050', code: '899050.BJ', name: '北证50', nameEn: 'BSE 50', marketKind: 'CN' },
    { secid: '1.000300', code: '000300.SH', name: '沪深300', nameEn: 'CSI 300', marketKind: 'CN' },
    { secid: '100.NDX', code: 'NDX', name: '纳斯达克100', nameEn: 'NASDAQ 100', marketKind: 'US' },
    { secid: '100.SPX', code: 'SPX', name: '标普500', nameEn: 'S&P 500', marketKind: 'US' },
    { secid: '251.SOX', code: 'SOX', name: '费城半导体', nameEn: 'PHLX Semi', marketKind: 'US' },
    { secid: '100.HSI', code: 'HSI', name: '恒生指数', nameEn: 'Hang Seng', marketKind: 'HK' },
    { secid: '100.TWII', code: 'TWII', name: '台湾加权', nameEn: 'TAIEX', marketKind: 'TW' },
    { secid: '100.KS11', code: 'KS11', name: '韩国综合', nameEn: 'KOSPI', marketKind: 'KR' },
    { secid: '100.FCHI', code: 'FCHI', name: '法国CAC40', nameEn: 'CAC 40', marketKind: 'FR' },
    { secid: '100.FTSE', code: 'FTSE', name: '英国富时100', nameEn: 'FTSE 100', marketKind: 'UK' },
    { secid: '100.N225', code: 'N225', name: '日经225', nameEn: 'Nikkei 225', marketKind: 'JP' },
    { secid: '100.GDAXI', code: 'GDAXI', name: '德国DAX', nameEn: 'DAX 40', marketKind: 'DE' },
    { secid: '101.GC00Y', code: 'GC00Y', name: 'COMEX黄金', nameEn: 'COMEX Gold', marketKind: 'FUT' },
    { secid: '102.CL00Y', code: 'CL00Y', name: 'WTI原油', nameEn: 'WTI Crude', marketKind: 'FUT' },
    { secid: '104.CN00Y', code: 'CN00Y', name: '富时A50期指', nameEn: 'SGX A50', marketKind: 'FUT' },
  ];

  const secidsStr = benchmarkDefs.map((b) => b.secid).join(',');
  const emData = await fetchJson(
    `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f2,f3,f4,f6,f7,f12,f13,f14,f15,f16,f18&secids=${encodeURIComponent(secidsStr)}`,
    7000
  );

  const bySecid = new Map();
  if (Array.isArray(emData?.data?.diff)) {
    for (const row of emData.data.diff) {
      bySecid.set(`${row.f13}.${row.f12}`, row);
    }
  }

  const items = [];
  for (const def of benchmarkDefs) {
    const row = bySecid.get(def.secid);
    if (!row || row.f2 === '-') continue;
    items.push({
      secid: def.secid,
      code: def.code,
      name: def.name,
      nameEn: def.nameEn || def.name,
      marketKind: def.marketKind,
      price: round2(row.f2),
      pct: round2(row.f3),
      chg: round2(row.f4),
      high: round2(row.f15),
      low: round2(row.f16),
      preClose: round2(row.f18),
      amplitudePct: round2(row.f7),
      amountYi: def.marketKind === 'CN' ? toYi(row.f6) : null,
    });
  }

  return items;
}

async function fetchEastMoneyNews(keyword, pageSize = 10) {
  const param = {
    uid: '',
    keyword,
    type: ['cmsArticleWebOld'],
    client: 'web',
    clientType: 'web',
    clientVersion: 'curr',
    param: {
      cmsArticleWebOld: {
        searchScope: 'default',
        sort: 'default',
        pageIndex: 1,
        pageSize,
        preTag: '',
        postTag: '',
      },
    },
  };
  const url = `https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param=${encodeURIComponent(JSON.stringify(param))}`;
  const raw = await fetchText(url, 9000);
  const m = raw.match(/^cb\(([\s\S]*)\)\s*;?$/);
  if (!m) throw new Error('新闻接口返回格式异常');
  const json = JSON.parse(m[1]);
  const rows = json?.result?.cmsArticleWebOld || [];
  return rows.map((r) => ({
    date: String(r.date || '').slice(0, 16),
    title: String(r.title || '').replace(/<[^>]+>/g, '').trim(),
    media: String(r.mediaName || '东方财富网').trim(),
    summary: String(r.content || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 260),
    url: r.url || '',
    grade: 'B/C',
  }));
}

/**
 * 联网并发搜集单只标的（A股 / 美股 / 港股）的全维事实资料包 + 跨市场基准
 */
const replayLiveSections = ['snapshot', 'profile', 'concepts', 'coreHighlights', 'financials', 'businessBreakdown',
  'shareholders', 'announcements', 'brokerReports', 'news', 'crossMarketBenchmarks'];
const fiscalPeriodEndFields = ['fiscalYearEnd', 'fiscal_year_end', 'periodEnd', 'period_end'];
const {periodCutoffViolation} = require('./financial-period.cjs');
const packetDateFields = [...fiscalPeriodEndFields, 'tradeDate', 'date', 'noticeDate', 'endDate', 'unlockDate', 'reportDate',
  'firstVisibleAt', 'first_visible_at', 'answerTimeIso', 'answer_time_iso', 'answerTime',
  'questionTimeIso', 'question_time_iso', 'questionTime', 'publishedAt', 'publishTime', 'publishDate',
  'displayTime', 'capturedAt', 'updatedAt', 'createdAt', 'timestamp', 'time', 'datetime',
  'filingDate', 'announceDate', 'disclosedAt', 'collectedAt', 'fetchedAt', 'dataUpdatedAt', 'latestKnownFilingDate',
  'announce_date', 'disclosed_at', 'collected_at', 'fetched_at', 'captured_at',
  'notice_date', 'publish_date', 'report_date', 'filing_date', 'trade_date', 'end_date', 'unlock_date', 'updated_at', 'created_at'];
const qaNullableTimes = new Set(['firstVisibleAt', 'first_visible_at', 'answerTimeIso', 'answer_time_iso', 'answerTime',
  'questionTimeIso', 'question_time_iso', 'questionTime']);
const freshnessNullableTimes = new Set(['dataUpdatedAt', 'latestKnownFilingDate', 'updatedAt', 'updated_at']);

function financialPeriodVisible(row, cutoff) {
  return periodCutoffViolation(row, cutoff) === null;
}

function truncatePacketValue(value, cutoff, optionalTimes, financialSection) {
  if (Array.isArray(value)) return value.map(item => truncatePacketValue(item, cutoff, optionalTimes, financialSection)).filter(item => item !== undefined);
  if (!value || typeof value !== 'object') return value;
  for (const key of packetDateFields) {
    if (!Object.hasOwn(value, key)) continue;
    if (optionalTimes?.has(key) && (value[key] == null || value[key] === '')) continue;
    const parsed = localIntel.parseIntelCutoff(value[key]);
    if (!parsed || parsed.instant > cutoff.instant) return undefined;
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (key === 'freshness' && entry && typeof entry === 'object') return [key, visibleSection(entry, cutoff, 'freshness')];
    const childSection = financialSections.has(key) ? key : financialSection;
    if (childSection && entry && typeof entry === 'object') return [key, visibleSection(entry, cutoff, childSection)];
    return [key, truncatePacketValue(entry, cutoff) ?? null];
  }));
}

// Fiscal period ends describe the accounts, not the date the figures became available.
const periodFields = new Set([...fiscalPeriodEndFields, 'endDate', 'reportDate', 'tradeDate', 'unlockDate',
  'end_date', 'report_date', 'trade_date', 'unlock_date']);
const disclosureFields = packetDateFields.filter(key => !periodFields.has(key));
const financialSections = new Set(['financials', 'businessBreakdown', 'annual5Y', 'quarterlyRecent', 'latestSegments', 'rows']);
const rowDisclosureFields = ['noticeDate', 'notice_date', 'disclosedAt', 'disclosed_at',
  'firstVisibleAt', 'first_visible_at', 'announceDate', 'announce_date', 'publishedAt', 'publishDate', 'publish_date',
  'filingDate', 'filing_date', 'publishTime'];

function visibleSection(value, cutoff, section) {
  if (Array.isArray(value)) {
    return value.map(item => visibleSection(item, cutoff, section)).filter(item => item != null);
  }
  if (!value || typeof value !== 'object') return null;
  if (financialSections.has(section) && !financialPeriodVisible(value, cutoff)) return null;
  if (section === 'freshness') {
    const hasNonEmptyTimestamp = packetDateFields.some(
      (key) => Object.hasOwn(value, key) && value[key] != null && String(value[key]).trim() !== ''
    );
    if (!hasNonEmptyTimestamp) return null;
    if (value.latestFiscalPeriodEnd != null && String(value.latestFiscalPeriodEnd).trim() !== '') {
      const fpe = localIntel.parseIntelCutoff(String(value.latestFiscalPeriodEnd));
      if (!fpe || fpe.day > cutoff.day) return null;
    }
    const observed = localIntel.parseIntelCutoff(value.dataUpdatedAt || value.updatedAt || value.updated_at);
    if (observed && observed.instant > cutoff.instant) return null;
    if (!observed) {
      // Filing time proves publication of the report, not observation of cache health.
      const {latestKnownFilingDate, latestFiscalPeriodEnd} = value;
      return latestKnownFilingDate && localIntel.visibleByCutoff(cutoff, latestKnownFilingDate)
        ? {latestKnownFilingDate, ...(latestFiscalPeriodEnd && {latestFiscalPeriodEnd})} : null;
    }
    const {refreshError, refreshErrorAt, stale, staleObservedAt, cacheStatus, ...facts} = value;
    const errorVisible = localIntel.visibleByCutoff(cutoff, refreshErrorAt);
    const staleVisible = (!refreshError || errorVisible) && localIntel.visibleByCutoff(cutoff, staleObservedAt || refreshErrorAt);
    if (refreshError && errorVisible) Object.assign(facts, {refreshError, refreshErrorAt});
    if (stale && staleVisible) Object.assign(facts, {stale, staleObservedAt:staleObservedAt || refreshErrorAt});
    if (cacheStatus && (staleVisible || !['stale', 'backoff'].includes(cacheStatus))) facts.cacheStatus = cacheStatus;
    return truncatePacketValue(facts, cutoff, freshnessNullableTimes, null) ?? null;
  }
  const holderGroup = section === 'shareholders' && (Object.hasOwn(value, 'gdrs') || Object.values(value).some(Array.isArray));
  if ((section === 'gdrs' || section === 'holderTrend' || (section === 'shareholders' && !holderGroup)) &&
      !rowDisclosureFields.some(key => Object.hasOwn(value, key))) return null;
  if (section === 'profile' && !disclosureFields.some(key => Object.hasOwn(value, key))) return null;
  const financial = financialSections.has(section);
  const financialWrapper = financial && !rowDisclosureFields.some(key => Object.hasOwn(value, key));
  if (packetDateFields.some(key => Object.hasOwn(value, key))) {
    if (!holderGroup && !financialWrapper) return truncatePacketValue(value, cutoff, null, financial ? section : null) ?? null;
    // Wrapper timestamps constrain every child, but cannot establish a row's disclosure date.
    if (packetDateFields.some(key => Object.hasOwn(value, key) && !localIntel.visibleByCutoff(cutoff, value[key]))) return null;
  }
  const children = Object.entries(value).map(([key, child]) => [key, visibleSection(child, cutoff, financialWrapper ? section : key)])
    .filter(([, child]) => child != null && (!Array.isArray(child) || child.length));
  return children.length ? Object.fromEntries(children) : null;
}

function replayQaVersions(part, asOfDate, cutoff) {
  const {items: versions, ...metadata} = part;
  const latest = new Map();
  const previous = part.replayActive === true && localIntel.parseIntelCutoff(part.asOfDate);
  let excludedRebuiltCount = previous && previous.instant === cutoff.instant && Number.isSafeInteger(part.excludedRebuiltCount)
    ? Math.max(0, part.excludedRebuiltCount) : 0;
  for (const row of Array.isArray(versions) ? versions : []) {
    const seen = localIntel.parseIntelCutoff(row?.firstVisibleAt ?? row?.first_visible_at);
    if (!seen || seen.instant > cutoff.instant) continue;
    const item = truncatePacketValue(row, cutoff, qaNullableTimes);
    if (!item) continue;
    if (row?.provenanceLayer === 'rebuilt' || row?.provenance_layer === 'rebuilt') {
      excludedRebuiltCount++;
      continue;
    }
    const id = row.qaId ?? row.qa_id ?? row;
    const version = Number(row.versionNo ?? row.version_no ?? 0);
    const prior = latest.get(id);
    if (!prior || seen.instant > prior.instant || (seen.instant === prior.instant && version > prior.version)) {
      latest.set(id, {item, instant: seen.instant, version});
    }
  }
  const items = [...latest.values()].map(entry => entry.item);
  return {...truncatePacketValue(metadata, cutoff), cutoffIso: asOfDate, replayActive: true, asOfDate, available: items.length > 0,
    reason: items.length ? null : 'no_visible_records', excludedRebuiltCount, items};
}

function replayTickSummary(part, symbol, asOfDate, cutoff) {
  const flags = {asOfDate, replayActive: true};
  const empty = reason => localIntel.emptyIntel('ticks', symbol, flags, reason);
  if (part.available !== true) return empty(part.reason || 'unavailable_in_replay');
  const {tradeDate, ...metadata} = part;
  const tradeDay = localIntel.parseIntelCutoff(tradeDate);
  const proof = localIntel.parseIntelCutoff(part.asOfDate);
  if (!tradeDay || tradeDate !== tradeDay.day || tradeDate > cutoff.day ||
      (part.asOfDate != null && (!proof || proof.instant > cutoff.instant || proof.day < tradeDate))) {
    return empty('unavailable_in_replay');
  }
  if (tradeDate === cutoff.day) {
    const intraday = cutoff.instant < localIntel.parseIntelCutoff(cutoff.day).instant;
    const beforeClose = intraday && cutoff.instant < localIntel.parseIntelCutoff(cutoff.day + 'T15:00:00+08:00').instant;
    if (!proof || (beforeClose && part.replayActive !== true)) {
      return empty('unavailable_in_replay');
    }
  }
  const safe = truncatePacketValue(metadata, cutoff);
  return safe ? {...safe, tradeDate, ...flags} : empty('unavailable_in_replay');
}

function updateReplayCounts(packet) {
  const counts = {...packet.counts};
  for (const [count, section] of Object.entries({financialPeriods: 'financials', announcements: 'announcements',
    brokerReports: 'brokerReports', news: 'news'})) {
    counts[count] = Array.isArray(packet[section]) ? packet[section].length : 0;
  }
  counts.investorQaVersions = packet.investorQaVersions?.items?.length || 0;
  counts.tickCount = packet.tickSummary?.tickCount || 0;
  packet.counts = counts;
  if (packet.sectionStatus) {
    for (const [key, part] of Object.entries(packet.sectionStatus)) {
      if (Array.isArray(packet[key])) {
        const available = packet[key].length > 0;
        packet.sectionStatus[key] = {...part, available, reason: available ? null : part?.reason || 'no_visible_records'};
      }
    }
    for (const key of ['investorQaVersions', 'tickSummary']) {
      if (packet[key]) packet.sectionStatus[key] = {available: packet[key].available, reason: packet[key].reason ?? null};
    }
  }
  return packet;
}

function filterResearchPacketAsOf(packet, asOfDate) {
  const cutoff = localIntel.parseIntelCutoff(asOfDate);
  if (!cutoff) throw new RangeError('无效的回放截点');
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return null;
  const {investorQaVersions, tickSummary, collectedAt, ...rest} = packet;
  const sections = [...replayLiveSections, 'companyAnnualUnified'];
  const metadata = Object.fromEntries(Object.entries(rest).filter(([key]) => !sections.includes(key)));
  const filtered = truncatePacketValue(metadata, cutoff);
  if (!filtered) return null;
  filtered.sectionStatus = {};
  const collected = localIntel.parseIntelCutoff(collectedAt);
  if (collectedAt !== undefined) filtered.collectedAt = collected && collected.instant <= cutoff.instant ? collectedAt : null;
  if (!filtered.collectedAt && filtered.errors) filtered.errors = [];
  const unavailable = new Set(Array.isArray(packet.unavailableInReplay) ? packet.unavailableInReplay : []);
  for (const key of sections) {
    if (!Object.hasOwn(rest, key)) continue;
    const visible = visibleSection(rest[key], cutoff, key);
    filtered[key] = visible ?? (Array.isArray(rest[key]) ? [] : null);
    const available = visible != null && (!Array.isArray(visible) || visible.length > 0);
    filtered.sectionStatus[key] = {available, reason:available ? null : 'unavailable_in_replay'};
    if (available) unavailable.delete(key);
    else unavailable.add(key);
  }
  if (Object.hasOwn(rest.shareholders || {}, 'gdrs') || packet.sectionStatus?.['shareholders.gdrs']) {
    const available = Boolean(filtered.shareholders?.gdrs?.length);
    filtered.sectionStatus['shareholders.gdrs'] = {available, reason:available ? null : 'unavailable_in_replay'};
  }
  filtered.unavailableInReplay = [...unavailable];
  if (investorQaVersions) filtered.investorQaVersions = replayQaVersions(investorQaVersions, asOfDate, cutoff);
  if (tickSummary) filtered.tickSummary = replayTickSummary(tickSummary, tickSummary.symbol || packet.target?.secuCode, asOfDate, cutoff);
  return updateReplayCounts({...filtered, replayActive: true, asOfDate, replayCutoffDate: cutoff.day, replayTruncated: true});
}

async function filterResearchPacketAsOfAsync(packet, asOfDate, options = {}) {
  const filtered = filterResearchPacketAsOf(packet, asOfDate);
  const symbol = localIntel.normalizeCnIntelSymbol(packet?.target?.secuCode || packet?.tickSummary?.symbol ||
    packet?.investorQaVersions?.symbol || options.symbol);
  if (!filtered || !symbol || (!packet.tickSummary && !packet.investorQaVersions && options.requeryLocalIntel === false)) return filtered;
  const bridge = options.intelBridge || localIntel;
  let result;
  try {
    result = await bridge.queryCompanyLocalIntel(symbol, {...options, asOfDate, replayActive: true, includeRebuilt: false});
  } catch {
    return filtered;
  }
  if (result?.tickSummary?.available === true) filtered.tickSummary = result.tickSummary;
  const qa = result?.investorQaVersions;
  if (qa?.available === true || (!filtered.counts.investorQaVersions && qa?.reason === 'no_visible_records')) {
    filtered.investorQaVersions = qa;
  }
  return updateReplayCounts(filtered);
}

function replayPacket(target, collectedAt, options, cutoff, intel) {
  const missing = 'replay_missing_as_of_date';
  const sectionStatus = Object.fromEntries(replayLiveSections.map(key =>
    [key, {available: false, reason: 'unavailable_in_replay'}]));
  for (const [key, part] of Object.entries(intel)) {
    sectionStatus[key] = {available: part.available, reason: part.reason ?? null};
  }
  return {ok: Boolean(cutoff && target.resolved), ...(!cutoff && {reason: missing}), collectedAt, target,
    replayActive: true, asOfDate: cutoff ? options.asOfDate : null, replayCutoffDate: cutoff?.day ?? null,
    replayTruncated: true, unavailableInReplay: cutoff ? [...replayLiveSections] : Object.keys(sectionStatus),
    sectionStatus, snapshot: null, profile: null, concepts: [], coreHighlights: [], financials: [],
    businessBreakdown: [], shareholders: null, announcements: [], brokerReports: [], news: [], crossMarketBenchmarks: [],
    ...intel, counts: {financialPeriods: 0, announcements: 0, brokerReports: 0, news: 0,
      investorQaVersions: intel.investorQaVersions.items?.length || 0, tickCount: intel.tickSummary.tickCount || 0}, errors: []};
}

async function collectStockResearchPacket(rawQuery, options = {}) {
  const collectedAt = nowOffsetISO();
  const {replay, asOfDate, cutoff} = resolvePacketReplayCutoff(options);
  if (replay) options = {...options, asOfDate, replayActive: true, offlineOnly: true, includeRebuilt: false};
  if (replay && !cutoff) {
    const target = {resolved: false, rawQuery};
    const empty = op => localIntel.emptyIntel(op, null, {...options, asOfDate: null}, 'replay_missing_as_of_date');
    return replayPacket(target, collectedAt, options, null, {investorQaVersions: empty('qa'), tickSummary: empty('ticks')});
  }
  let target = await resolveStockQuery(rawQuery, options);
  // Live news uses the company name, and US quotes/F10 need the listing exchange.
  if (!replay && target.resolved && (target.name === target.code || !target.secid)) {
    const hits = await searchRemoteSecurities(target.code, 12);
    // An unqualified search word can also be an English company name (e.g. "Apple").
    const bareUsQuery = target.marketKind === 'US' && /^[a-z]{1,6}$/i.test(target.rawQuery);
    const listing = hits.find(hit => hit.secuCode === target.secuCode) ||
      (bareUsQuery && hits.find(hit => hit.marketKind === 'US'));
    if (listing) target = {...listing, rawQuery: target.rawQuery};
  }
  const symbol = target.secuCode || null;
  const reason = !target.resolved ? 'unresolved' : target.marketKind === 'CN' ? 'unavailable' : 'non_cn_market';
  const defaults = {
    investorQaVersions: localIntel.emptyIntel('qa', symbol, options, reason),
    tickSummary: localIntel.emptyIntel('ticks', symbol, options, reason),
  };
  const bridge = options.intelBridge || localIntel;
  const intel = target.resolved && target.marketKind === 'CN'
    ? Promise.resolve().then(() => bridge.queryCompanyLocalIntel(symbol, {...options, limit: options.intelLimit}))
      .catch(() => defaults)
    : defaults;
  const [packet, result] = await Promise.all([replay ? null : collectResolvedPacket(rawQuery, target, collectedAt, options), intel]);
  const investorQaVersions = result?.investorQaVersions || defaults.investorQaVersions;
  const tickSummary = result?.tickSummary || defaults.tickSummary;
  if (replay) return replayPacket(target, collectedAt, options, cutoff, {investorQaVersions, tickSummary});
  return {...packet, investorQaVersions, tickSummary, counts: {...packet.counts,
    investorQaVersions: investorQaVersions.items?.length || 0, tickCount: tickSummary.tickCount || 0}};
}

async function collectResolvedPacket(rawQuery, target, collectedAt, options = {}) {
  const errors = [];

  if (!target.resolved) {
    const [newsRes, benchRes] = await Promise.allSettled([
      fetchEastMoneyNews(target.name || rawQuery, 12),
      fetchCrossMarketBenchmarks(),
    ]);
    const news = newsRes.status === 'fulfilled' ? newsRes.value : [];
    if (newsRes.status === 'rejected') errors.push(`财经新闻搜索失败：${newsRes.reason?.message}`);
    const crossMarketBenchmarks = benchRes.status === 'fulfilled' ? benchRes.value : [];
    return {
      ok: news.length > 0,
      collectedAt,
      target,
      snapshot: null,
      profile: null,
      concepts: [],
      coreHighlights: [],
      financials: [],
      businessBreakdown: [],
      shareholders: null,
      announcements: [],
      brokerReports: [],
      news,
      crossMarketBenchmarks,
      counts: {
        financialPeriods: 0,
        announcements: 0,
        brokerReports: 0,
        news: news.length,
      },
      errors,
    };
  }

  // ---------------------------------------------------------------------------
  // 美股（NASDAQ / NYSE / AMEX）权威数据采集管道
  // ---------------------------------------------------------------------------
  if (target.marketKind === 'US') {
    const usF10Code = target.usF10Code || `${target.code}.O`;
    const filterEncoded = encodeURIComponent(`(SECUCODE="${usF10Code}")`);
    const newsKeyword = target.name && /[\u4e00-\u9fa5]/.test(target.name) ? target.name : target.code;

    const [snapRes, profRes, finRes, newsPrimaryRes, newsTickerRes, benchRes] = await Promise.allSettled([
      fetchEastMoneyStockSnapshot(target),
      fetchJson(
        `https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_USF10_INFO_ORGPROFILE&columns=ALL&filter=${filterEncoded}&pageNumber=1&pageSize=1`
      ),
      fetchJson(
        `https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_USF10_FN_GMAININDICATOR&columns=ALL&filter=${filterEncoded}&pageNumber=1&pageSize=6&sortTypes=-1&sortColumns=REPORT_DATE`
      ),
      fetchEastMoneyNews(newsKeyword, 10),
      newsKeyword !== target.code ? fetchEastMoneyNews(target.code, 6) : Promise.resolve([]),
      fetchCrossMarketBenchmarks(),
    ]);

    const snapshot = snapRes.status === 'fulfilled' ? snapRes.value : null;
    if (snapRes.status === 'rejected') errors.push(`美股实时日K行情：${snapRes.reason?.message}`);

    let profile = null;
    if (profRes.status === 'fulfilled' && profRes.value?.result?.data?.[0]) {
      const p = profRes.value.result.data[0];
      profile = {
        orgName: p.ORG_NAME || p.ORG_EN_ABBR || target.name,
        secType: `美股 · ${p.BELONG_MARKET || target.market}`,
        emIndustry: p.BELONG_INDUSTRY || '',
        csrcIndustry: p.BELONG_MARKET || target.market,
        hShareCode: null,
        chairman: p.CHAIRMAN || '',
        mainBusiness: String(p.ORG_PROFILE || p.MAIN_BUSINESS || p.BUSINESS_SCOPE || `${p.ORG_NAME || target.name} (${target.code}) · ${p.BELONG_INDUSTRY || '美股上市企业'}`).slice(0, 380),
        grade: 'A',
      };
    } else if (profRes.status === 'rejected') {
      errors.push(`美股公司概况F10：${profRes.reason?.message}`);
    }

    let financials = [];
    if (finRes.status === 'fulfilled' && Array.isArray(finRes.value?.result?.data)) {
      financials = finRes.value.result.data.slice(0, 6).map((f) => {
        const curr = f.CURRENCY || f.CURRENCY_CODE || null;
        return {
          period: f.REPORT_TYPE || String(f.REPORT_DATE || '').slice(0, 10),
          noticeDate: f.NOTICE_DATE ? String(f.NOTICE_DATE).slice(0, 10) : '',
          currency: curr,
          revenueYi: null,
          revenueUsdB: toBillion(f.OPERATE_INCOME),
          revenueYoyPct: round2(f.OPERATE_INCOME_YOY),
          parentNetProfitYi: null,
          parentNetProfitUsdB: toBillion(f.PARENT_HOLDER_NETPROFIT),
          parentNetProfitYoyPct: round2(f.PARENT_HOLDER_NETPROFIT_YOY),
          deductNetProfitYi: null,
          deductNetProfitYoyPct: null,
          grossMarginPct: round2(f.GROSS_PROFIT_RATIO),
          netMarginPct: round2(f.NET_PROFIT_RATIO),
          roePct: round2(f.ROE_AVG),
          debtRatioPct: round2(f.DEBT_ASSET_RATIO),
          eps: round2(f.BASIC_EPS),
          ocfPerShare: null,
          currentRatio: round2(f.CURRENT_RATIO),
          inventoryDays: round2(f.INVENTORY_TDAYS),
          grade: 'A',
        };
      });
    } else if (finRes.status === 'rejected') {
      errors.push(`美股GAAP核心财报F10：${finRes.reason?.message}`);
    }

    const newsSeen = new Set();
    const news = [];
    for (const r of [newsPrimaryRes, newsTickerRes]) {
      if (r.status === 'fulfilled' && Array.isArray(r.value)) {
        for (const item of r.value) {
          if (!item.title || newsSeen.has(item.title)) continue;
          newsSeen.add(item.title);
          news.push(item);
        }
      }
    }
    const crossMarketBenchmarks = benchRes.status === 'fulfilled' ? benchRes.value : [];

    return {
      ok: Boolean(snapshot?.ok || financials.length > 0 || news.length > 0),
      collectedAt,
      target,
      snapshot,
      profile,
      concepts: [target.boardType, profile?.emIndustry].filter(Boolean),
      coreHighlights: [],
      financials,
      businessBreakdown: [],
      shareholders: null,
      announcements: [],
      brokerReports: [],
      news: news.slice(0, 14),
      crossMarketBenchmarks,
      counts: {
        financialPeriods: financials.length,
        announcements: 0,
        brokerReports: 0,
        news: Math.min(news.length, 14),
      },
      errors,
    };
  }

  // ---------------------------------------------------------------------------
  // 港股采集管道
  // ---------------------------------------------------------------------------
  if (target.marketKind === 'HK') {
    const [snapRes, newsRes, benchRes] = await Promise.allSettled([
      fetchEastMoneyStockSnapshot(target),
      fetchEastMoneyNews(target.name || target.code, 12),
      fetchCrossMarketBenchmarks(),
    ]);
    const snapshot = snapRes.status === 'fulfilled' ? snapRes.value : null;
    const news = newsRes.status === 'fulfilled' ? newsRes.value : [];
    const crossMarketBenchmarks = benchRes.status === 'fulfilled' ? benchRes.value : [];
    return {
      ok: Boolean(snapshot?.ok || news.length > 0),
      collectedAt,
      target,
      snapshot,
      profile: {
        orgName: target.name,
        secType: target.boardType,
        emIndustry: '',
        csrcIndustry: '香港交易所',
        hShareCode: target.code,
        chairman: '',
        mainBusiness: `${target.name}（${target.secuCode}）港股上市标的`,
        grade: 'A',
      },
      concepts: [target.boardType].filter(Boolean),
      coreHighlights: [],
      financials: [],
      businessBreakdown: [],
      shareholders: null,
      announcements: [],
      brokerReports: [],
      news,
      crossMarketBenchmarks,
      counts: {
        financialPeriods: 0,
        announcements: 0,
        brokerReports: 0,
        news: news.length,
      },
      errors,
    };
  }

  // ---------------------------------------------------------------------------
  // A 股权威全维资料采集管道（F10 低频基本面本地优先缓存 + 实时增量抓取 + 跨市场联动基准）
  // ---------------------------------------------------------------------------
  const { code, f10Code, name } = target;
  const nowYear = new Date().getFullYear();
  const beginDate = `${nowYear - 1}-01-01`;
  const endDate = `${nowYear + 1}-12-31`;

  const cachedF10 = readLocalF10Bundle(code, options);
  const localDuckF10 = !cachedF10 ? await tryReadLocalFundamentalsDuckDb(code, options) : null;
  const f10ForceRefresh = options.forceRefreshF10 === true || options.forceRefresh === true;
  const f10LocalOnly = options.localOnly === true;

  const resolveF10Slot = (slotKey, url) => {
    if (cachedF10?.data?.[slotKey]) {
      return Promise.resolve(cachedF10.data[slotKey]);
    }
    if (localDuckF10?.[slotKey]) {
      return Promise.resolve(localDuckF10[slotKey]);
    }
    if (f10LocalOnly) {
      return Promise.resolve(null);
    }
    return fetchJson(url);
  };

  if (!cachedF10 && !localDuckF10) {
    f10CacheStats.misses += 1;
  }

  const [snapRes, surveyRes, concRes, finRes, bizRes, shRes, annRes, rptRes, newsRes, benchRes] = await Promise.allSettled([
    marketFetcher.fetchStockSnapshotForJudgment(code),
    resolveF10Slot('survey', `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=${f10Code}`),
    resolveF10Slot('conc', `https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=${f10Code}`),
    resolveF10Slot('fin', `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${f10Code}`),
    resolveF10Slot('biz', `https://emweb.securities.eastmoney.com/PC_HSF10/BusinessAnalysis/PageAjax?code=${f10Code}`),
    resolveF10Slot('sh', `https://emweb.securities.eastmoney.com/PC_HSF10/ShareholderResearch/PageAjax?code=${f10Code}`),
    f10LocalOnly
      ? Promise.resolve({ data: { list: [] } })
      : fetchJson(`https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=12&page_index=1&ann_type=A&stock_list=${code}&f_node=0&s_node=0`),
    f10LocalOnly
      ? Promise.resolve({ data: [] })
      : fetchJson(`https://reportapi.eastmoney.com/report/list?industryCode=*&pageSize=8&industry=*&rating=&ratingChange=&beginTime=${beginDate}&endTime=${endDate}&pageNo=1&fields=&qType=0&orgCode=&code=${code}&rcode=`),
    f10LocalOnly ? Promise.resolve([]) : fetchEastMoneyNews(name, 10),
    f10LocalOnly ? Promise.resolve([]) : fetchCrossMarketBenchmarks(),
  ]);

  // Persist freshly fetched quarterly F10 bundle into RAM + disk cache (24h TTL)
  if (!cachedF10 || f10ForceRefresh) {
    const freshBundle = {
      survey: surveyRes.status === 'fulfilled' ? surveyRes.value : null,
      conc: concRes.status === 'fulfilled' ? concRes.value : null,
      fin: finRes.status === 'fulfilled' ? finRes.value : null,
      biz: bizRes.status === 'fulfilled' ? bizRes.value : null,
      sh: shRes.status === 'fulfilled' ? shRes.value : null,
    };
    if (freshBundle.survey || freshBundle.conc || freshBundle.fin || freshBundle.biz || freshBundle.sh) {
      const bundleSrc = localDuckF10 ? 'fundamentals_duckdb+eastmoney' : 'eastmoney';
      writeLocalF10Bundle(code, freshBundle, bundleSrc, options);
    }
  }
  const f10CacheMeta = cachedF10
    ? { hit: true, source: cachedF10.hitSource, origin: cachedF10.source, cachedAt: cachedF10.cachedAt }
    : localDuckF10
    ? { hit: true, source: 'fundamentals_duckdb', cachedAt: collectedAt }
    : { hit: false, source: f10LocalOnly ? 'local_only_miss' : 'eastmoney', cachedAt: collectedAt };

  const snapshot = snapRes.status === 'fulfilled'
    ? { ...snapRes.value, marketKind: 'CN', currency: 'CNY' }
    : null;
  if (snapRes.status === 'rejected') errors.push(`实时日K行情：${snapRes.reason?.message}`);
  if (snapshot?.ok && snapshot.name && target.name === code) {
    target.name = snapshot.name;
  }

  let profile = null;
  if (surveyRes.status === 'fulfilled' && surveyRes.value?.jbzl?.[0]) {
    const jb = surveyRes.value.jbzl[0];
    profile = {
      orgName: jb.ORG_NAME || '',
      secType: jb.SECURITY_TYPE || target.boardType,
      emIndustry: jb.EM2016 || '',
      csrcIndustry: jb.INDUSTRYCSRC1 || '',
      hShareCode: jb.STR_CODEH || null,
      chairman: jb.CHAIRMAN || '',
      mainBusiness: String(jb.MAIN_BUSINESS || jb.BUSINESS_SCOPE || '').slice(0, 320),
      grade: 'A',
    };
  } else if (surveyRes.status === 'rejected') {
    errors.push(`公司概况F10：${surveyRes.reason?.message}`);
  }

  let concepts = [];
  let coreHighlights = [];
  if (concRes.status === 'fulfilled' && concRes.value) {
    concepts = (concRes.value.ssbk || []).slice(0, 12).map((x) => x.BOARD_NAME).filter(Boolean);
    coreHighlights = (concRes.value.hxtc || [])
      .filter((x) => x.KEYWORD && x.KEYWORD !== '经营范围')
      .slice(0, 5)
      .map((x) => ({
        keyword: x.KEYWORD,
        detail: String(x.MAINPOINT_CONTENT || '').replace(/\s+/g, ' ').trim().slice(0, 220),
      }));
  }

  let financials = [];
  if (finRes.status === 'fulfilled' && Array.isArray(finRes.value?.data)) {
    financials = finRes.value.data.slice(0, 5).map((f) => ({
      period: f.REPORT_DATE_NAME || String(f.REPORT_DATE || '').slice(0, 10),
      noticeDate: f.NOTICE_DATE ? String(f.NOTICE_DATE).slice(0, 10) : '',
      currency: f.CURRENCY || f.CURRENCY_CODE || null,
      revenueYi: toYi(f.TOTALOPERATEREVE),
      revenueUsdB: null,
      revenueYoyPct: round2(f.TOTALOPERATEREVETZ),
      parentNetProfitYi: toYi(f.PARENTNETPROFIT),
      parentNetProfitUsdB: null,
      parentNetProfitYoyPct: round2(f.PARENTNETPROFITTZ),
      deductNetProfitYi: toYi(f.KCFJCXSYJLR),
      deductNetProfitYoyPct: round2(f.KCFJCXSYJLRTZ),
      grossMarginPct: round2(f.XSMLL),
      netMarginPct: round2(f.XSJLL),
      roePct: round2(f.ROEJQ),
      debtRatioPct: round2(f.ZCFZL),
      eps: round2(f.EPSJB),
      ocfPerShare: round2(f.MGJYXJJE),
      grade: 'A',
    }));
  } else if (finRes.status === 'rejected') {
    errors.push(`核心财报F10：${finRes.reason?.message}`);
  }

  let businessBreakdown = [];
  if (bizRes.status === 'fulfilled' && Array.isArray(bizRes.value?.zygcfx) && bizRes.value.zygcfx.length > 0) {
    const latestDate = bizRes.value.zygcfx[0].REPORT_DATE;
    businessBreakdown = bizRes.value.zygcfx
      .filter((x) => x.REPORT_DATE === latestDate && x.ITEM_NAME && x.ITEM_NAME !== '分部间抵销')
      .slice(0, 10)
      .map((x) => ({
        reportDate: String(x.REPORT_DATE || '').slice(0, 10),
        ...(x.NOTICE_DATE && {noticeDate: String(x.NOTICE_DATE).slice(0, 10)}),
        currency: x.CURRENCY || x.CURRENCY_CODE || null,
        dimension: x.MAINOP_TYPE === '3' ? '按地区' : x.MAINOP_TYPE === '1' ? '按行业' : '按产品',
        item: x.ITEM_NAME,
        revenueYi: toYi(x.MAIN_BUSINESS_INCOME),
        revenueSharePct: scaleRound2(x.MBI_RATIO, 100),
        grossMarginPct: scaleRound2(x.GROSS_RPOFIT_RATIO, 100),
        grade: 'A',
      }));
  }

  let shareholders = null;
  if (shRes.status === 'fulfilled' && shRes.value) {
    const gdrs = (shRes.value.gdrs || []).slice(0, 3).map(g => {
      const noticeDate = g.NOTICE_DATE || g.HOLD_NOTICE_DATE;
      return {
        endDate: String(g.END_DATE || '').slice(0, 10),
        ...(noticeDate && {noticeDate}),
        ...(g.DISCLOSED_AT && {disclosedAt:g.DISCLOSED_AT}),
        ...(g.FIRST_VISIBLE_AT && {firstVisibleAt:g.FIRST_VISIBLE_AT}),
        holderCount: toNumberOrNull(g.HOLDER_TOTAL_NUM),
        holderChangePct: round2(g.TOTAL_NUM_RATIO),
        concentration: g.HOLD_FOCUS || '',
        avgHoldAmtWan: scaleRound2(g.AVG_HOLD_AMT, 1, 10000),
      };
    });
    const lockups = (shRes.value.xsjj || []).slice(0, 4).map((l) => ({
      unlockDate: String(l.FREE_DATE || '').slice(0, 10),
      sharesWan: scaleRound2(l.FREE_SHARES, 1, 10000),
      ratioOfTotalPct: scaleRound2(l.TOTAL_RATIO, 100),
      type: l.SHARES_TYPE || '',
    }));
    const topHolders = (shRes.value.sdltgd || []).slice(0, 5).map((h) => ({
      name: h.HOLDER_NAME || '',
      ratioPct: round2(h.FREE_HOLDNUM_RATIO),
      change: h.HOLDNUM_CHANGE_NAME || '',
    }));
    shareholders = { gdrs, lockups, topHolders, grade: 'A' };
  }

  let announcements = [];
  if (annRes.status === 'fulfilled' && Array.isArray(annRes.value?.data?.list)) {
    announcements = annRes.value.data.list.slice(0, 12).map((a) => ({
      date: String(a.notice_date || a.display_time || '').slice(0, 10),
      category: a.columns?.[0]?.column_name || '公司公告',
      title: String(a.title || '').trim(),
      url: a.art_code ? `https://data.eastmoney.com/notices/detail/${code}/${a.art_code}.html` : '',
      grade: 'A',
    }));
  } else if (annRes.status === 'rejected') {
    errors.push(`交易所公告：${annRes.reason?.message}`);
  }

  let brokerReports = [];
  if (rptRes.status === 'fulfilled' && Array.isArray(rptRes.value?.data)) {
    brokerReports = rptRes.value.data.slice(0, 8).map((r) => ({
      date: String(r.publishDate || '').slice(0, 10),
      org: r.orgSName || r.orgName || '',
      title: String(r.title || '').trim(),
      rating: r.emRatingName || '',
      epsThisYear: r.predictThisYearEps !== '' && r.predictThisYearEps != null ? round2(r.predictThisYearEps) : null,
      peThisYear: r.predictThisYearPe !== '' && r.predictThisYearPe != null ? round2(r.predictThisYearPe) : null,
      epsNextYear: r.predictNextYearEps !== '' && r.predictNextYearEps != null ? round2(r.predictNextYearEps) : null,
      peNextYear: r.predictNextYearPe !== '' && r.predictNextYearPe != null ? round2(r.predictNextYearPe) : null,
      epsNextTwoYear: r.predictNextTwoYearEps !== '' && r.predictNextTwoYearEps != null ? round2(r.predictNextTwoYearEps) : null,
      url: r.infoCode ? `https://data.eastmoney.com/report/zw_stock.jshtml?infocode=${r.infoCode}` : '',
      grade: 'B',
    }));
  } else if (rptRes.status === 'rejected') {
    errors.push(`券商研报列表：${rptRes.reason?.message}`);
  }

  let news = [];
  if (newsRes.status === 'fulfilled') {
    news = newsRes.value;
  } else if (newsRes.status === 'rejected') {
    errors.push(`财经新闻检索：${newsRes.reason?.message}`);
  }

  const crossMarketBenchmarks = benchRes.status === 'fulfilled' ? benchRes.value : [];

  return {
    ok: Boolean(snapshot?.ok || financials.length > 0 || announcements.length > 0 || news.length > 0),
    collectedAt,
    target,
    snapshot,
    profile,
    concepts,
    coreHighlights,
    financials,
    businessBreakdown,
    shareholders,
    announcements,
    brokerReports,
    news,
    crossMarketBenchmarks,
    counts: {
      financialPeriods: financials.length,
      announcements: announcements.length,
      brokerReports: brokerReports.length,
      news: news.length,
    },
    f10CacheMeta,
    errors,
  };
}

/**
 * 轻量级 A 股交易所公告抓取（复用东财 np-anotice-stock 接口，供三通道通道③白名单催化闸门调用）
 * @param {string} rawCode - 任意 A 股代码格式（600519 / sh600519 / 1.600519 / 600519.SH）
 * @param {number} [limit=15] - 拉取条数（1..50）
 * @param {object} [options={}] - 可选 { timeoutMs, fetcher, throwOnError }
 * @returns {Promise<Array<{date:string, category:string, title:string, url:string, artCode:string, grade:string}>>}
 */
async function fetchStockAnnouncementsQuick(rawCode, limit = 15, options = {}) {
  const parsed = normalizeCnSymbolStrict(rawCode);
  const cleanCode = parsed && parsed.market === 'CN' ? parsed.code : String(rawCode || '').replace(/[^\d]/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(cleanCode)) return [];
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 15)));
  const timeoutMs = Number(options.timeoutMs) || 7500;
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchJson;
  const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${safeLimit}&page_index=1&ann_type=A&stock_list=${cleanCode}&f_node=0&s_node=0`;
  try {
    const json = await fetcher(url, timeoutMs);
    const list = Array.isArray(json?.data?.list) ? json.data.list : [];
    return list.slice(0, safeLimit).map((a) => ({
      date: String(a.notice_date || a.display_time || '').slice(0, 10),
      category: a.columns?.[0]?.column_name || '公司公告',
      title: String(a.title || '').trim(),
      url: a.art_code ? `https://data.eastmoney.com/notices/detail/${cleanCode}/${a.art_code}.html` : '',
      artCode: String(a.art_code || '').trim(),
      grade: 'A',
    }));
  } catch (err) {
    if (options.throwOnError) throw err;
    return [];
  }
}

module.exports = {
  round2, scaleRound2, toYi, toMillion, toBillion,
  searchSecurities,
  fetchEastMoneyNews,
  fetchStockAnnouncementsQuick,
  resolveStockQuery,
  resolveStockQueryLocalOnly,
  fetchEastMoneyStockSnapshot,
  fetchCrossMarketBenchmarks,
  collectStockResearchPacket,
  resolvePacketReplayCutoff,
  filterResearchPacketAsOf,
  filterResearchPacketAsOfAsync,
  readLocalF10Bundle,
  writeLocalF10Bundle,
  clearF10LocalCache,
  getF10CacheStats,
};
