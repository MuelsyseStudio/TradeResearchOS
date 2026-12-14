'use strict';

/**
 * 零登录免费美股盘前 / 盘后行情通道（CNBC 批量主源 + 新浪极速兜底 + Nasdaq 官方详情）
 *
 * 特点：
 *   - 零登录、零 API Key、永不掉 Cookie；纯公开市场行情数据，个人版与商业版均可安全使用
 *   - 批量通道（Watchlist / GlobalMarkets）：CNBC 单次批量拉取（含 ExtendedMktQuote），缺失或超时自动回退新浪美股批量
 *   - 单标详情通道（全屏研股 / 详情弹窗）：CNBC + Nasdaq 官方 API 并发补充盘前/盘后成交量、高低点与实时买卖一档 (NBBO)
 *   - 与雪球补充源协作：保留雪球夜盘（24h overnight）优势；常规盘前/盘后由免登录源稳定提供
 */

const { LruTtlCache } = require('./lru-cache.cjs');

const batchCache = new LruTtlCache({ maxEntries: 300, defaultTtlMs: 18 * 1000 });
const detailCache = new LruTtlCache({ maxEntries: 120, defaultTtlMs: 22 * 1000 });

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function parseNum(v) {
  if (v === null || v === undefined || v === '' || v === '-' || v === 'N/A') return null;
  const cleaned = String(v).replace(/[$,%+\s,]/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function roundNum(v, digits = 2) {
  const n = typeof v === 'number' ? v : parseNum(v);
  return n !== null && Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
}

function normalizeTicker(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  if (s.includes('.')) {
    const parts = s.split('.');
    // 105.NVDA / 106.BRK.B -> NVDA / BRK.B
    if (/^\d+$/.test(parts[0])) return parts.slice(1).join('.');
    if (parts[parts.length - 1] === 'US') return parts.slice(0, -1).join('.');
  }
  return s;
}

function mapCnbcStatus(curStatus) {
  const s = String(curStatus || '').toUpperCase();
  if (s === 'PRE_MKT') return '盘前交易';
  if (s === 'REG_MKT') return '美股盘中';
  if (s === 'POST_MKT' || s === 'AFTER_HOURS') return '盘后交易';
  if (s === 'CLOSED') return '美股休市';
  return s || '美股';
}

function mapCnbcExtSession(extType) {
  const t = String(extType || '').toUpperCase();
  if (t.includes('PRE')) return { session: 'pre', label: '盘前' };
  if (t.includes('POST') || t.includes('AFTER')) return { session: 'post', label: '盘后' };
  return { session: 'post', label: '盘前/盘后' };
}

function normalizeCnbcIsoTime(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // Normalize offsets like -0500 / +0800 -> -05:00 / +08:00
  const normalized = s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  // Strip fractional seconds if present to keep canonical YYYY-MM-DDTHH:MM:SS±HH:MM
  const match = normalized.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
  return match ? `${match[1]}${match[2]}` : normalized;
}

function parseCnbcQuoteObj(q) {
  if (!q || typeof q !== 'object') return null;
  const ticker = String(q.symbol || '').trim().toUpperCase();
  if (!ticker) return null;

  const price = roundNum(q.last, 3);
  const preClose = roundNum(q.previous_day_closing, 3);
  const chg = roundNum(q.change, 3);
  const pct = roundNum(q.change_pct, 2);
  const rawMarketStatus = String(q.curmktstatus || '').trim() || null;
  const marketStatus = mapCnbcStatus(q.curmktstatus);
  const quoteTime = normalizeCnbcIsoTime(q.last_time);
  const quoteDate = quoteTime ? quoteTime.slice(0, 10) : null;
  const quoteTimezone = quoteTime ? 'America/New_York' : null;

  let extendedQuote = null;
  const ext = q.ExtendedMktQuote;
  if (ext && typeof ext === 'object') {
    const extPrice = roundNum(ext.last, 3);
    if (extPrice != null && extPrice > 0) {
      const extPct = roundNum(ext.change_pct, 2);
      const extChg = roundNum(ext.change, 3);
      const { session, label } = mapCnbcExtSession(ext.type);
      const vol = parseNum(ext.volume);
      const extQuoteTime = normalizeCnbcIsoTime(ext.last_time);
      extendedQuote = {
        session,
        label,
        price: extPrice,
        pct: extPct,
        chg: extChg,
        volume: vol,
        volumeView: String(ext.volume_alt || '').trim() || undefined,
        time: String(ext.last_timedate || '').trim(),
        quoteTime: extQuoteTime,
        quoteDate: extQuoteTime ? extQuoteTime.slice(0, 10) : null,
        quoteTimezone: extQuoteTime ? 'America/New_York' : null,
        rawType: String(ext.type || '').trim() || null,
        marketStatus,
        delayDesc: 'CNBC 公开实时',
        source: 'cnbc',
      };
    }
  }

  return {
    ticker,
    name: String(q.shortName || q.name || ticker).trim(),
    price,
    preClose,
    open: roundNum(q.open, 3),
    high: roundNum(q.high, 3),
    low: roundNum(q.low, 3),
    chg,
    pct,
    volume: parseNum(q.volume),
    peTtm: roundNum(q.pe, 2),
    dividendYield: roundNum(q.dividendyield, 2),
    high52w: roundNum(q.yrhiprice, 3),
    low52w: roundNum(q.yrloprice, 3),
    rawMarketStatus,
    marketStatus,
    quoteTime,
    quoteDate,
    quoteTimezone,
    lastTimedate: String(q.last_timedate || '').trim() || null,
    extendedQuote,
    source: 'cnbc',
  };
}

/**
 * 1. CNBC 批量获取美股常规 + 盘前/盘后报价（单次最多 25 只，零登录）
 */
async function fetchCnbcUsBatch(tickers, timeoutMs = 4500) {
  const out = new Map();
  const clean = Array.from(new Set((tickers || []).map(normalizeTicker).filter(Boolean)));
  if (clean.length === 0) return out;

  const chunks = [];
  for (let i = 0; i < Math.min(clean.length, 50); i += 25) {
    chunks.push(clean.slice(i, i + 25));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      try {
        // CNBC uses '.' for share classes like BRK.B
        const symParam = chunk.join('|');
        const url = `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${encodeURIComponent(
          symParam
        )}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
        const res = await fetch(url, {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return;
        const json = await res.json();
        const rawList = json?.FormattedQuoteResult?.FormattedQuote;
        const rows = Array.isArray(rawList) ? rawList : rawList ? [rawList] : [];
        for (const row of rows) {
          const parsed = parseCnbcQuoteObj(row);
          if (parsed) out.set(parsed.ticker, parsed);
        }
      } catch {
        // fallback handled by caller
      }
    })
  );

  return out;
}

/**
 * 根据美东时间文本推断盘前 / 盘后（如 "Nov 27 08:15AM EST" -> pre, "Nov 27 04:30PM EST" -> post）
 */
function inferUsSessionFromTimeText(timeText) {
  const s = String(timeText || '');
  const m = s.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return { session: 'post', label: '盘前/盘后' };
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3].toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  const totalMin = h * 60 + min;
  // 04:00 - 09:30 ET = 盘前; >= 13:00 ET (含半日市) = 盘后
  if (totalMin >= 240 && totalMin <= 575) return { session: 'pre', label: '盘前' };
  return { session: 'post', label: '盘后' };
}

/**
 * 2. 新浪财经美股批量极速兜底（26–53ms，国内直连零登录）
 */
async function fetchSinaUsBatch(tickers, timeoutMs = 3200) {
  const out = new Map();
  const clean = Array.from(new Set((tickers || []).map(normalizeTicker).filter(Boolean)));
  if (clean.length === 0) return out;

  // 新浪美股代码：小写，点号变 $（如 BRK.B -> gb_brk$b）
  const codeToSina = new Map();
  for (const t of clean.slice(0, 40)) {
    const sc = `gb_${t.toLowerCase().replace(/\./g, '$')}`;
    codeToSina.set(sc, t);
  }

  try {
    const url = `https://hq.sinajs.cn/list=${Array.from(codeToSina.keys()).join(',')}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: 'https://finance.sina.com.cn/',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return out;
    const text = await res.text();
    const lines = text.split('\n');
    for (const line of lines) {
      const m = line.match(/hq_str_([^=]+)="([^"]*)"/);
      if (!m) continue;
      const sinaKey = m[1].trim();
      const ticker = codeToSina.get(sinaKey);
      if (!ticker || !m[2]) continue;
      const f = m[2].split(',');
      if (f.length < 27) continue;

      const price = roundNum(f[1], 3);
      const pct = roundNum(f[2], 2);
      const chg = roundNum(f[4], 3);
      const open = roundNum(f[5], 3);
      const high = roundNum(f[6], 3);
      const low = roundNum(f[7], 3);
      const high52w = roundNum(f[8], 3);
      const low52w = roundNum(f[9], 3);
      const volume = parseNum(f[10]);
      const peTtm = roundNum(f[14], 2);
      const preClose = roundNum(f[26], 3);

      // 新浪字段 21=盘前/盘后价, 22=盘前/盘后涨跌幅, 23=盘前/盘后涨跌额, 24=美东盘前盘后时间
      const extPrice = roundNum(f[21], 3);
      const extPct = roundNum(f[22], 2);
      const extChg = roundNum(f[23], 3);
      const extTime = String(f[24] || '').trim();
      let extendedQuote = null;
      if (extPrice != null && extPrice > 0) {
        const { session, label } = inferUsSessionFromTimeText(extTime);
        extendedQuote = {
          session,
          label,
          price: extPrice,
          pct: extPct,
          chg: extChg,
          time: extTime,
          marketStatus: label === '盘前' ? '盘前交易' : '盘后交易',
          delayDesc: '新浪公开实时',
          source: 'sina',
        };
      }

      out.set(ticker, {
        ticker,
        price,
        preClose,
        open,
        high,
        low,
        chg,
        pct,
        volume,
        peTtm,
        high52w,
        low52w,
        rawMarketStatus: null,
        marketStatus: extendedQuote ? extendedQuote.marketStatus : '美股',
        quoteTime: null,
        quoteDate: null,
        quoteTimezone: 'America/New_York',
        extendedQuote,
        source: 'sina',
      });
    }
  } catch {
    // ignore fallback error
  }

  return out;
}

/**
 * 批量获取美股免登录盘前/盘后与常规补充报价（按 secid 索引）
 */
async function fetchUsExtendedQuotesBatch(items, options = {}) {
  const result = new Map();
  const usItems = (Array.isArray(items) ? items : []).filter((it) => {
    if (!it || !it.secid) return false;
    if (it.marketKind === 'US') return true;
    const mkt = String(it.secid).split('.')[0];
    return ['105', '106', '107', '153'].includes(mkt);
  });
  if (usItems.length === 0) return result;

  const ttlMs = options.ttlMs ?? 18 * 1000;
  const missing = [];
  for (const it of usItems) {
    const ticker = normalizeTicker(it.code || it.secid);
    if (!ticker) continue;
    const cached = batchCache.get(ticker, ttlMs);
    if (cached) {
      result.set(it.secid, { ...cached, secid: it.secid });
    } else {
      missing.push({ secid: it.secid, ticker });
    }
  }

  if (missing.length === 0) return result;

  const missingTickers = missing.map((x) => x.ticker);
  const cnbcMap = await fetchCnbcUsBatch(missingTickers, options.timeoutMs ?? 4500);

  // 对 CNBC 缺失或未返回盘前盘后的标的，用新浪 30ms 批量极速补位
  const needSina = missingTickers.filter((t) => {
    const hit = cnbcMap.get(t);
    return !hit || !hit.extendedQuote;
  });
  const sinaMap = needSina.length > 0 ? await fetchSinaUsBatch(needSina, 2800) : new Map();

  for (const pair of missing) {
    const c = cnbcMap.get(pair.ticker) || null;
    const s = sinaMap.get(pair.ticker) || null;
    if (!c && !s) continue;

    const merged = c
      ? {
          ...c,
          extendedQuote: c.extendedQuote || s?.extendedQuote || null,
        }
      : s;

    batchCache.set(pair.ticker, merged);
    result.set(pair.secid, { ...merged, secid: pair.secid });
  }

  return result;
}

// ============================================================================
// 3. Nasdaq 官方公开接口（单标深度详情：盘前/盘后高低点、成交量与 NBBO 买卖一档）
// ============================================================================

function parseNasdaqConsolidated(str) {
  // "$151.63 +2.33 (+1.56%)" -> { price, chg, pct }
  const s = String(str || '').trim();
  if (!s) return { price: null, chg: null, pct: null };
  const m = s.match(/\$?([\d,.]+)\s+([+-]?[\d,.]+)\s*\(([+-]?[\d,.]+)%\)/);
  if (!m) return { price: parseNum(s), chg: null, pct: null };
  return {
    price: roundNum(m[1], 3),
    chg: roundNum(m[2], 3),
    pct: roundNum(m[3], 2),
  };
}

function parseNasdaqPriceWithTime(str) {
  // "$156.99 (04:02:11 AM)" -> { price: 156.99, time: "04:02:11 AM" }
  const s = String(str || '').trim();
  if (!s) return { price: null, time: '' };
  const m = s.match(/\$?([\d,.]+)(?:\s*\(([^)]+)\))?/);
  if (!m) return { price: null, time: '' };
  return { price: roundNum(m[1], 3), time: String(m[2] || '').trim() };
}

function parseNasdaqExtendedSession(json) {
  const row = json?.data?.infoTable?.rows?.[0];
  if (!row) return null;
  const cons = parseNasdaqConsolidated(row.consolidated);
  if (cons.price == null) return null;
  const hi = parseNasdaqPriceWithTime(row.highPrice);
  const lo = parseNasdaqPriceWithTime(row.lowPrice);
  const updatedAt = Array.isArray(json?.data?.lastUpdateInfo) ? String(json.data.lastUpdateInfo[0] || '') : '';
  return {
    lastPrice: cons.price,
    chg: cons.chg,
    pct: cons.pct,
    volume: parseNum(row.volume),
    volumeView: String(row.volume || '').trim(),
    high: hi.price,
    highTime: hi.time,
    low: lo.price,
    lowTime: lo.time,
    updatedAt,
  };
}

async function fetchNasdaqSingleDetail(ticker, timeoutMs = 4500) {
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/plain, */*',
    Origin: 'https://www.nasdaq.com',
    Referer: 'https://www.nasdaq.com/',
  };

  const getJson = async (url) => {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return r.json();
  };

  const enc = encodeURIComponent(ticker);
  const [infoRes, preRes, postRes] = await Promise.allSettled([
    getJson(`https://api.nasdaq.com/api/quote/${enc}/info?assetclass=stocks`),
    getJson(`https://api.nasdaq.com/api/quote/${enc}/extended-trading?assetclass=stocks&markettype=pre`),
    getJson(`https://api.nasdaq.com/api/quote/${enc}/extended-trading?assetclass=stocks&markettype=post`),
  ]);

  const info = infoRes.status === 'fulfilled' ? infoRes.value?.data : null;
  const preMarket = preRes.status === 'fulfilled' ? parseNasdaqExtendedSession(preRes.value) : null;
  const postMarket = postRes.status === 'fulfilled' ? parseNasdaqExtendedSession(postRes.value) : null;

  if (!info && !preMarket && !postMarket) return null;

  const pData = info?.primaryData || null;
  const sData = info?.secondaryData || null;
  const rawStatus = String(info?.marketStatus || '').trim();
  const marketStatus = /pre/i.test(rawStatus)
    ? '盘前交易'
    : /after|post/i.test(rawStatus)
    ? '盘后交易'
    : /open/i.test(rawStatus)
    ? '美股盘中'
    : /closed/i.test(rawStatus)
    ? '美股休市'
    : rawStatus || '美股';

  let extendedQuote = null;
  if (sData && parseNum(sData.lastSalePrice) != null) {
    const isPre = /pre/i.test(rawStatus) || /pre/i.test(String(sData.lastTradeTimestamp || ''));
    extendedQuote = {
      session: isPre ? 'pre' : 'post',
      label: isPre ? '盘前' : '盘后',
      price: roundNum(sData.lastSalePrice, 3),
      chg: roundNum(sData.netChange, 3),
      pct: roundNum(sData.percentageChange, 2),
      time: String(sData.lastTradeTimestamp || '').trim(),
      marketStatus,
      delayDesc: 'Nasdaq 官方公开',
      source: 'nasdaq',
    };
  } else if (postMarket && /after|post|closed/i.test(rawStatus)) {
    extendedQuote = {
      session: 'post',
      label: '盘后',
      price: postMarket.lastPrice,
      chg: postMarket.chg,
      pct: postMarket.pct,
      volume: postMarket.volume,
      volumeView: postMarket.volumeView,
      time: postMarket.updatedAt,
      marketStatus,
      delayDesc: 'Nasdaq 官方盘后',
      source: 'nasdaq',
    };
  } else if (preMarket) {
    extendedQuote = {
      session: 'pre',
      label: '盘前',
      price: preMarket.lastPrice,
      chg: preMarket.chg,
      pct: preMarket.pct,
      volume: preMarket.volume,
      volumeView: preMarket.volumeView,
      time: preMarket.updatedAt,
      marketStatus,
      delayDesc: 'Nasdaq 官方盘前',
      source: 'nasdaq',
    };
  }

  const bidPrice = roundNum(pData?.bidPrice, 3);
  const askPrice = roundNum(pData?.askPrice, 3);
  const nbbo =
    bidPrice != null || askPrice != null
      ? {
          bidPrice,
          askPrice,
          bidSize: parseNum(pData?.bidSize),
          askSize: parseNum(pData?.askSize),
        }
      : null;

  return {
    ticker,
    marketStatus,
    extendedQuote,
    preMarket,
    postMarket,
    nbbo,
    source: 'nasdaq',
  };
}

/**
 * 单只美股完整免登录盘前/盘后详情（全屏研股 & 详情弹窗使用）
 */
async function fetchUsExtendedQuoteDetail(secidOrTicker, options = {}) {
  const ticker = normalizeTicker(secidOrTicker);
  if (!ticker || !/^[A-Z][A-Z0-9.-]{0,9}$/.test(ticker)) return null;

  const hit = detailCache.get(ticker, options.ttlMs ?? 22 * 1000);
  if (hit && !options.force) return hit;

  const [cnbcMap, nasdaq] = await Promise.all([
    fetchCnbcUsBatch([ticker], 4000).catch(() => new Map()),
    fetchNasdaqSingleDetail(ticker, 4200).catch(() => null),
  ]);

  const cnbc = cnbcMap.get(ticker) || null;
  let sina = null;
  if (!cnbc?.extendedQuote && !nasdaq?.extendedQuote) {
    const sm = await fetchSinaUsBatch([ticker], 2500).catch(() => new Map());
    sina = sm.get(ticker) || null;
  }

  const extendedQuote = cnbc?.extendedQuote || nasdaq?.extendedQuote || sina?.extendedQuote || null;
  if (!extendedQuote && !nasdaq?.preMarket && !nasdaq?.postMarket && !nasdaq?.nbbo) {
    return null;
  }

  const out = {
    ticker,
    marketStatus: cnbc?.marketStatus || nasdaq?.marketStatus || sina?.marketStatus || '美股',
    extendedQuote,
    preMarket: nasdaq?.preMarket || null,
    postMarket: nasdaq?.postMarket || null,
    nbbo: nasdaq?.nbbo || null,
    source: extendedQuote?.source || nasdaq?.source || 'cnbc',
  };
  detailCache.set(ticker, out);
  return out;
}

/**
 * 合并免登录盘前/盘后源与雪球补充源：
 * - 若雪球提供了美股「夜盘 (overnight)」报价，优先展示雪球（CNBC/Nasdaq 不覆盖 24h 夜盘）
 * - 常规盘前 / 盘后优先采用零登录公开源（CNBC / Nasdaq / 新浪），无需 Cookie 且永不过期
 * - 若免登录源为空则自动回退雪球
 */
function pickBestExtendedQuote(freeExtQuote, xqExtQuote) {
  if (xqExtQuote && xqExtQuote.price != null && xqExtQuote.session === 'overnight') {
    return xqExtQuote;
  }
  if (freeExtQuote && freeExtQuote.price != null) {
    return freeExtQuote;
  }
  if (xqExtQuote && xqExtQuote.price != null) {
    return xqExtQuote;
  }
  return freeExtQuote || xqExtQuote || null;
}

function clearUsExtendedCaches() {
  batchCache.clear();
  detailCache.clear();
}

module.exports = {
  normalizeTicker,
  normalizeCnbcIsoTime,
  parseCnbcQuoteObj,
  inferUsSessionFromTimeText,
  parseNasdaqExtendedSession,
  fetchCnbcUsBatch,
  fetchSinaUsBatch,
  fetchUsExtendedQuotesBatch,
  fetchUsExtendedQuoteDetail,
  pickBestExtendedQuote,
  clearUsExtendedCaches,
};
