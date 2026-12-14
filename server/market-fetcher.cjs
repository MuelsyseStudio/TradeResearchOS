'use strict';

/**
 * 二级投研 · 真实日K + 1分钟级行情与情绪数据采集引擎
 *
 * 严格遵守《执行规则补充》数据口径：
 * 1. 指数与个股的 开/高/低/收 一律以日 K / 官方收盘快照为权威源；
 * 2. 1 分钟全量分时序列（240/241条，含均价线）用于刻画竞价/早盘/午盘/尾盘四段结构与精确到分钟的转折点；
 * 3. 分时归一化基准一律用昨收价（preClose），绝不用分钟首点；
 * 4. 无法独立获取的指标（DR001/央行逆回购/两融/龙虎榜明细等）严格标为 missing (null)，绝不编造或填 0。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B,
  readMarketBreadth,
  selectPacketBreadth,
} = require('./daily-market-breadth.cjs');
const { classifyLimitUpBoardStyle } = require('./cn-board-rules.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const { checkEvidenceRecord } = require('./evidence-checker.cjs');
const { normalizeCnSymbolStrict, normalizeVolume } = require('./cn-volume-unit-contract.cjs');
const { verifyAndNormalizeCapYi, normalizeSingleCapYi } = require('./cn-market-cap-contract.cjs');
const {
  fetchEastmoneyJson,
  fetchEastmoneyText,
  isEastmoneyUrl,
  isNoRetryEastmoneyError,
} = require('./eastmoney-rate-limiter.cjs');
const {
  isMarketTradingDay,
  getPreviousTradingDay,
  getLocalClockParts,
} = require('./equity-session-calendar.cjs');
const {
  fetchDR001,
  fetchPbcOmo,
  fetchStrictUSPriorClose,
  fetchMacroCalendar,
  fetchIndustryFlowsAndUpstream,
  fetchLhbSeatSummary,
  fetchMarketMargin,
  fetchStockMargins,
  fetchPrevPoolContinuation,
} = require('./market-supplement-fetcher.cjs');
const {
  filterCleanConcepts,
  selectDynamicCoreStockCandidates,
  computePriceInMetricsFromKlines,
  analyzeMarketReviewRoles,
  applyAlignedThemesToLimitPools,
} = require('./review-role-engine.cjs');

const {
  APP_ROOT,
  getStateDir,
  hasThreeLibraries,
  getActiveProjectRootReadOnly,
  stateSubDir,
} = require('./app-paths.cjs');
const PACKETS_DIR = stateSubDir('market_packets');

function resolveWorkspacePacketsDir(workspaceId = null) {
  const rawWs = workspaceId ? String(workspaceId).trim() : '';
  if (!rawWs) return PACKETS_DIR;
  const targetResolved = path.resolve(rawWs);
  const stateDir = getStateDir();
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(APP_ROOT, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
    ? defParent
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return PACKETS_DIR;
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    return path.join(stateDir, `ws-sub-${portableHash}-market_packets`);
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-market_packets`);
}
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

const DEFAULT_INDICES = [
  { code: 'sh000001', secid: '1.000001', name: '上证指数' },
  { code: 'sz399001', secid: '0.399001', name: '深证成指' },
  { code: 'sz399006', secid: '0.399006', name: '创业板指' },
  { code: 'sh000688', secid: '1.000688', name: '科创50' },
  { code: 'sh000300', secid: '1.000300', name: '沪深300' },
  { code: 'sh000016', secid: '1.000016', name: '上证50' },
  { code: 'bj899050', secid: '0.899050', name: '北证50' },
];

const DEFAULT_WATCH_STOCKS = typeof __SRW_BAKED_ONLINE_APPROVAL__ !== 'undefined' && __SRW_BAKED_ONLINE_APPROVAL__ ? [] : [
  '300308', // 中际旭创
  '002384', // 东山精密
  '300502', // 新易盛
  '300394', // 天孚通信
  '601398', // 工商银行
  '600519', // 贵州茅台
];

const US_SYMBOLS = [
  { q: 'usDJI', code: 'DJI', name: '道琼斯' },
  { q: 'usIXIC', code: 'IXIC', name: '纳斯达克' },
  { q: 'usINX', code: 'SPX', name: '标普500' },
  { q: 'usSOX', code: 'SOX', name: '费城半导体' },
  { q: 'usNVDA', code: 'NVDA', name: '英伟达' },
  { q: 'usTSM', code: 'TSM', name: '台积电' },
  { q: 'usAMD', code: 'AMD', name: 'AMD' },
];

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = pad(Math.floor(abs / 60));
  const mm = pad(abs % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
}

function round2(v) {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : null;
}

/**
 * 将股票代码标准化为 腾讯 code (sh/sz/bj) 与 东财 secid (1./0.)，严格保留显式交易所前后缀
 * 并识别科创板 688* / 689*（STAR）
 */
function normalizeStockCode(raw) {
  const parsed = normalizeCnSymbolStrict(raw);
  if (!parsed || parsed.market !== 'CN') return null;
  return {
    num: parsed.code,
    code: parsed.tencent,
    secid: parsed.secid,
    market: parsed.exchange,
    board: parsed.board,
    canonical: parsed.canonical,
    isStar: parsed.isStar,
  };
}

function codeToSecid(code) {
  const raw = String(code || '').trim();
  if (/^[01]\.\d{6}$/.test(raw)) return raw;
  const parsed = normalizeCnSymbolStrict(raw);
  if (!parsed || parsed.market !== 'CN') return '';
  return parsed.secid;
}

function toTencentSymbol(secidOrCode) {
  const raw = String(secidOrCode || '').trim();
  if (!raw) return '';
  const parsed = normalizeCnSymbolStrict(raw);
  if (!parsed || parsed.market !== 'CN') return '';
  return parsed.tencent;
}

function formatYYYYMMDD(dateObj) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${dateObj.getFullYear()}${pad(dateObj.getMonth() + 1)}${pad(dateObj.getDate())}`;
}

function prevWeekdayYYYYMMDD(baseDateStr) {
  let isoBase;
  if (typeof baseDateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr.trim())) {
    isoBase = baseDateStr.trim();
  } else if (typeof baseDateStr === 'string' && /^\d{8}$/.test(baseDateStr.trim())) {
    const s = baseDateStr.trim();
    isoBase = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  } else {
    isoBase = getLocalClockParts(new Date(), 'CN').dateStr;
  }
  const prev = getPreviousTradingDay({ market: 'CN', date: isoBase });
  if (prev.ok && prev.date) {
    return prev.date.replace(/-/g, '');
  }
  return null;
}

function wrapJsonFetcherForEastmoney(customFetcher, timeoutMs = 9000) {
  if (!customFetcher || customFetcher._routesEastmoneyThroughLimiter) {
    return (url, perCallTimeout = timeoutMs) =>
      fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs: perCallTimeout });
  }
  return (url, perCallTimeout = timeoutMs) =>
    fetchEastmoneyJson(url, {
      headers: HEADERS,
      timeoutMs: perCallTimeout,
      retries: 0,
      fetchFn: async (targetUrl) => {
        const data = await customFetcher(targetUrl, perCallTimeout);
        return { ok: true, status: 200, json: async () => data };
      },
    });
}

async function fetchText(url, timeoutMs = 9000) {
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyText(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function fetchJson(url, timeoutMs = 9000) {
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}
fetchJson._routesEastmoneyThroughLimiter = true;

/**
 * 腾讯 qt.gtimg.cn 批量实时行情（GB18030 解码，零 ulist.np socket 故障）
 * @returns {Promise<Map<string, object>>} key 为 6 位股票代码
 */
async function fetchCnBatchQuotes(secidsOrCodes, options = {}) {
  const out = new Map();
  const list = Array.isArray(secidsOrCodes) ? secidsOrCodes : [];
  if (!list.length) return out;

  const symbols = [];
  const seenSym = new Set();
  for (const item of list) {
    const sym = toTencentSymbol(item);
    if (!sym || seenSym.has(sym)) continue;
    seenSym.add(sym);
    symbols.push(sym);
  }
  if (!symbols.length) return out;

  const batchSize = Math.max(10, Math.min(80, Number(options.batchSize) || 70));
  const concurrency = Math.max(1, Math.min(6, Number(options.concurrency) || 4));
  const timeoutMs = Number(options.timeoutMs) || 7000;
  const chunks = [];
  for (let i = 0; i < symbols.length; i += batchSize) {
    chunks.push(symbols.slice(i, i + batchSize));
  }

  const parseChunkText = (text) => {
    const receivedAt = new Date().toISOString();
    const lines = String(text || '').split('\n');
    for (const rawLine of lines) {
      const m = rawLine.match(/v_([a-z]{2}\d{6})="([^"]+)"/i);
      if (!m) continue;
      const sym = m[1].toLowerCase();
      const parts = m[2].split('~');
      if (parts.length < 38) continue;
      const code = String(parts[2] || sym.slice(2)).trim();
      const name = String(parts[1] || code).trim();
      const numOrNull = (v) => {
        if (v === undefined || v === null || v === '' || v === '-') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const price = numOrNull(parts[3]);
      const preClose = numOrNull(parts[4]);
      const open = numOrNull(parts[5]);
      const high = numOrNull(parts[33]);
      const low = numOrNull(parts[34]);
      const rawPct = numOrNull(parts[32]);
      const amtWan = numOrNull(parts[37]);
      const turnoverPct = numOrNull(parts[38]);
      const amplitudePct = numOrNull(parts[43]);
      const floatCapYi = numOrNull(parts[44]);
      const totalCapYi = numOrNull(parts[45]);
      const volumeRatio = numOrNull(parts[49]);
      const quoteTime = String(parts[30] || '').trim();
      const qdate = /^\d{8}/.test(quoteTime) ? quoteTime.slice(0, 8) : '';

      const isIndex = sym === 'sh000001' || sym === 'sz399001' || sym === 'sz399006' || sym === 'sh000688' || sym === 'sh000300' || sym === 'sh000016' || sym === 'bj899050';
      const suspended = !isIndex && (price == null || price <= 0 || open == null || open <= 0);
      const secid = sym.startsWith('sh') ? `1.${code}` : `0.${code}`;
      const pct = !suspended && preClose && preClose > 0 ? (rawPct != null ? round2(rawPct) : round2(((price - preClose) / preClose) * 100)) : null;
      const openPct = !suspended && preClose && preClose > 0 && open != null && open > 0 ? round2(((open - preClose) / preClose) * 100) : null;
      const highPct = !suspended && preClose && preClose > 0 && high != null && high > 0 ? round2(((high - preClose) / preClose) * 100) : null;
      const lowPct = !suspended && preClose && preClose > 0 && low != null && low > 0 ? round2(((low - preClose) / preClose) * 100) : null;
      const fromOpenPct = !suspended && open != null && open > 0 && price != null && price > 0 ? round2(((price - open) / open) * 100) : null;
      const reboundFromLowPct = !suspended && low != null && low > 0 && price != null && price > 0 ? round2(((price - low) / low) * 100) : null;
      const closePosInRange =
        !suspended && high != null && low != null && price != null && high > low
          ? round2((price - low) / (high - low))
          : !suspended && high != null && low != null && high === low && price > 0
          ? 1
          : null;

      out.set(code, {
        secid,
        tencentSymbol: sym,
        code,
        name,
        price: price != null ? round2(price) : null,
        preClose: preClose != null ? round2(preClose) : null,
        open: open != null ? round2(open) : null,
        high: high != null ? round2(high) : null,
        low: low != null ? round2(low) : null,
        pct,
        openPct,
        highPct,
        lowPct,
        fromOpenPct,
        reboundFromLowPct,
        closePosInRange,
        amountYi: amtWan != null ? round2(amtWan / 1e4) : null,
        amountYuan: amtWan != null ? amtWan * 1e4 : null,
        turnoverPct: turnoverPct != null ? round2(turnoverPct) : null,
        amplitudePct: amplitudePct != null ? round2(amplitudePct) : null,
        floatCapYi: floatCapYi != null ? round2(floatCapYi) : null,
        totalCapYi: totalCapYi != null ? round2(totalCapYi) : null,
        volumeRatio: volumeRatio != null ? round2(volumeRatio) : null,
        quoteTime,
        receivedAt,
        qdate,
        suspended,
      });
    }
  };

  let idx = 0;
  const decoder = new TextDecoder('gb18030');
  const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
    while (idx < chunks.length) {
      options.signal?.throwIfAborted();
      const batch = chunks[idx++];
      try {
        const url = `https://qt.gtimg.cn/q=${batch.join(',')}`;
        if (typeof options.fetchTextOverride === 'function') {
          const text = await options.fetchTextOverride(url, batch);
          parseChunkText(text);
          continue;
        }
        const res = await fetch(url, {
          headers: {
            'User-Agent': HEADERS['User-Agent'],
            Referer: 'https://gu.qq.com/',
          },
          signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        parseChunkText(decoder.decode(buf));
      } catch {
        options.signal?.throwIfAborted();
        // non-fatal per batch
      }
    }
  });
  await Promise.all(workers);
  if (out.size > 0) {
    const entries = [...out.values()];
    const { rows: calibrated, capUnitAudit } = verifyAndNormalizeCapYi(entries, 'tencent-gtimg-batch', {
      sourceHint: 'tencent_yi',
    });
    for (const row of calibrated) {
      if (row && row.code && out.has(row.code)) {
        out.set(row.code, row);
      }
    }
    out.capUnitAudit = capUnitAudit;
  }
  return out;
}

/**
 * 东财 push2ex 话题池全量分页抓取（突破单页 300 截断，完整对齐 data.tc）
 */
async function fetchTopicPoolAll(endpoint, dateYYYYMMDD, sort = 'lbc:desc', pageSize = 500, options = {}) {
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchJson;
  const timeoutMs = Number(options.timeoutMs) || 8000;
  const maxPages = Math.max(1, Math.min(10, Number(options.maxPages) || 6));
  const retryDelayMs =
    Number.isFinite(Number(options.retryDelayMs)) && Number(options.retryDelayMs) >= 0
      ? Number(options.retryDelayMs)
      : 180;
  const pool = [];
  const seen = new Set();
  let qdate = '';
  let tc = null;
  let failedPages = 0;
  let firstPageFailed = false;
  let pageQdateMismatch = false;
  let missingQdate = false;
  let missingTc = false;

  const emFetcher = wrapJsonFetcherForEastmoney(fetcher, timeoutMs);
  const fetchOnePage = async (url) => {
    try {
      const first = await emFetcher(url, timeoutMs);
      if (first && first.data) return first;
    } catch (err) {
      if (isNoRetryEastmoneyError(err)) return null;
    }
    if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
    return emFetcher(url, timeoutMs).catch(() => null);
  };

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const url = `https://push2ex.eastmoney.com/${endpoint}?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=${pageIndex}&pagesize=${pageSize}&sort=${encodeURIComponent(sort)}&date=${dateYYYYMMDD}`;
    let json = await fetchOnePage(url);
    let data = json?.data;
    if (!data) {
      failedPages += 1;
      if (pageIndex === 0) firstPageFailed = true;
      break;
    }
    // 东财 push2ex 边缘节点偶发同页重复行导致 uniq < tc（重试一次即可命中健康节点，若仍截断则照常标 partial）
    if (pageIndex === 0) {
      const initRows = Array.isArray(data.pool) ? data.pool : [];
      const initRawTc = data.tc;
      const initTc =
        initRawTc !== null && initRawTc !== undefined && initRawTc !== '' && Number.isFinite(Number(initRawTc))
          ? Number(initRawTc)
          : null;
      const initUniq = new Set(initRows.map((x) => String(x?.c || '').trim()).filter(Boolean)).size;
      const looksGlitched =
        initTc != null &&
        initTc > 0 &&
        initUniq < initTc &&
        (initUniq < initRows.length || initRows.length < pageSize);
      if (looksGlitched) {
        if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
        const retryJson = await emFetcher(url, timeoutMs).catch(() => null);
        const retryData = retryJson?.data;
        if (retryData && Array.isArray(retryData.pool)) {
          const retryUniq = new Set(retryData.pool.map((x) => String(x?.c || '').trim()).filter(Boolean)).size;
          if (retryUniq > initUniq) {
            json = retryJson;
            data = retryData;
          }
        }
      }
    }
    const pageQdate = data.qdate != null ? String(data.qdate).replace(/-/g, '').trim() : '';
    const hasValidPageQdate = /^\d{8}$/.test(pageQdate);
    if (pageIndex === 0) {
      if (hasValidPageQdate) qdate = pageQdate;
      else missingQdate = true;
    } else {
      if (!hasValidPageQdate) {
        missingQdate = true;
        break;
      }
      if (qdate && pageQdate !== qdate) {
        pageQdateMismatch = true;
        break;
      }
    }
    const rawTc = data.tc;
    const parsedTc =
      rawTc !== null && rawTc !== undefined && rawTc !== '' && Number.isFinite(Number(rawTc))
        ? Number(rawTc)
        : null;
    if (tc == null && parsedTc != null && parsedTc >= 0) tc = parsedTc;
    if (pageIndex === 0 && tc == null) missingTc = true;

    const rows = Array.isArray(data.pool) ? data.pool : [];
    if (!rows.length) break;
    let addedOnPage = 0;
    for (const s of rows) {
      const code = String(s?.c || '').trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      pool.push(s);
      addedOnPage += 1;
    }
    if (addedOnPage === 0) break;
    if (tc != null && tc > 0) {
      if (pool.length >= tc) break;
    } else if (rows.length < pageSize) {
      break;
    }
  }

  const truncated = tc != null && tc > 0 && pool.length < tc;
  const invalidMeta = missingQdate || missingTc || pageQdateMismatch;
  const qdateMismatch = Boolean((qdate && dateYYYYMMDD && qdate !== String(dateYYYYMMDD)) || pageQdateMismatch);
  const partial = firstPageFailed || failedPages > 0 || truncated || invalidMeta;

  return {
    requestedDate: String(dateYYYYMMDD || ''),
    qdate,
    qdateMismatch,
    pageQdateMismatch,
    missingQdate,
    missingTc,
    tc: tc != null ? tc : pool.length,
    pool,
    failed: firstPageFailed,
    partial,
    failedPages,
  };
}

/**
 * 判断两个话题池快照是否为同一交易日的重复回源（防止节假日/盘前请求 T-1 时东财静默返回当日 T 池）
 */
function isSameTopicPoolSnapshot(resA, resB) {
  const a = resA?.pool;
  const b = resB?.pool;
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return false;
  if (a.length !== b.length) return false;
  if (resA?.tc != null && resB?.tc != null && Number(resA.tc) !== Number(resB.tc)) return false;
  const firstA = a[0] || {};
  const firstB = b[0] || {};
  const lastA = a[a.length - 1] || {};
  const lastB = b[b.length - 1] || {};
  return (
    String(firstA.c || '') === String(firstB.c || '') &&
    String(lastA.c || '') === String(lastB.c || '') &&
    String(firstA.fbt || '') === String(firstB.fbt || '') &&
    Number(firstA.amount || 0) === Number(firstB.amount || 0)
  );
}

/**
 * 纯函数：根据上证指数日 K 线序列与最新 qdate/qtDate 推算严格递减的 A 股交易日链
 */
function deriveTradeDatesFromSignals({ klineDates = [], qdate = '', qtDate = '', now = new Date() } = {}) {
  const refNow = now instanceof Date ? now : new Date();
  const localTodayYmd = formatYYYYMMDD(refNow);
  const isValidIsoCal = (iso) => {
    if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  };
  const isWeekdayIso = (iso) => {
    if (!isValidIsoCal(iso)) return false;
    const [y, m, d] = iso.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return dow !== 0 && dow !== 6;
  };
  const toIso = (ymd) => (ymd && ymd.length === 8 ? `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}` : null);
  const normYmd = (raw) => {
    const s = String(raw || '').replace(/-/g, '').trim();
    if (!/^\d{8}$/.test(s)) return '';
    const iso = toIso(s);
    if (!isWeekdayIso(iso)) return '';
    if (s > localTodayYmd) return '';
    return s;
  };

  const daySet = new Set();
  let validKlineCount = 0;
  for (const raw of klineDates || []) {
    const ymd = normYmd(raw);
    if (ymd) {
      daySet.add(ymd);
      validKlineCount++;
    }
  }
  const qd = normYmd(qdate);
  const qtd = normYmd(qtDate);
  if (qd) daySet.add(qd);
  if (qtd) daySet.add(qtd);

  const sorted = [...daySet].sort();
  let todayYMD = sorted[sorted.length - 1] || '';
  let calendarSource = validKlineCount > 0 ? 'sh000001_kline+qdate' : qd || qtd ? 'qdate_only' : 'weekday_fallback';

  let calendarStatus = 'published';
  if (!todayYMD) {
    const shToday = getLocalClockParts(now, 'CN').dateStr;
    const todayInfo = isMarketTradingDay({ market: 'CN', date: shToday });
    if (todayInfo.status === 'unknown_calendar') {
      calendarStatus = 'unknown_calendar';
      calendarSource = 'unknown_calendar';
    } else if (todayInfo.isTradingDay) {
      todayYMD = shToday.replace(/-/g, '');
      calendarSource = 'weekday_fallback';
    } else {
      const prev = getPreviousTradingDay({ market: 'CN', date: shToday });
      if (prev.ok && prev.date) {
        todayYMD = prev.date.replace(/-/g, '');
        calendarSource = 'weekday_fallback';
      } else {
        calendarStatus = 'unknown_calendar';
        calendarSource = 'unknown_calendar';
      }
    }
  }

  const earlier = todayYMD ? sorted.filter((d) => d < todayYMD) : [];
  const inferredPrevDate = earlier.length === 0;
  const prevYMD = earlier.length >= 1 ? earlier[earlier.length - 1] : (todayYMD ? (prevWeekdayYYYYMMDD(todayYMD) || '') : '');
  const d2YMD = earlier.length >= 2 ? earlier[earlier.length - 2] : (prevYMD ? (prevWeekdayYYYYMMDD(prevYMD) || '') : '');
  const d3YMD = earlier.length >= 3 ? earlier[earlier.length - 3] : (d2YMD ? (prevWeekdayYYYYMMDD(d2YMD) || '') : '');
  if (todayYMD && !prevYMD) {
    calendarStatus = 'unknown_calendar';
  }

  const todayIso = toIso(todayYMD);
  const prevIso = toIso(prevYMD);
  const recentDates = sorted.map((ymd) => toIso(ymd)).filter((iso) => isValidIsoCal(iso));

  return {
    todayYMD,
    prevYMD,
    d2YMD,
    d3YMD,
    todayIso,
    prevIso,
    recentDates,
    confirmedDates: recentDates,
    confirmedCalendarAvailable: recentDates.length > 0,
    inferredPrevDate,
    isWeekdayFallback: calendarSource === 'weekday_fallback',
    calendarStatus,
    calendarSource,
  };
}

let tradeCalendarCache = { ts: 0, value: null };
async function resolveTradeCalendarDates(options = {}) {
  const nowMs = Date.now();
  const hasExplicitSignal = Boolean(options.qdate || options.klineFetcher || options.forceRefresh);
  if (!hasExplicitSignal && tradeCalendarCache.value && nowMs - tradeCalendarCache.ts < 60000) {
    return tradeCalendarCache.value;
  }

  const kRes = options.klineFetcher
    ? await options.klineFetcher().catch(() => ({ klines: [], snapshot: null }))
    : await fetchDailyKlines('sh000001', 15).catch(() => ({ klines: [], snapshot: null }));
  const klineDates = (kRes?.klines || []).map((k) => k.date).filter(Boolean);
  const qtTime = String(kRes?.snapshot?.quoteTime || '').trim();
  const qtDate = /^\d{8}/.test(qtTime) ? qtTime.slice(0, 8) : '';

  let qdate = String(options.qdate || '').replace(/-/g, '').trim();
  if (!/^\d{8}$/.test(qdate) && !qtDate) {
    const probeDate = formatYYYYMMDD(options.now instanceof Date ? options.now : new Date());
    const ztProbe = await fetchEastmoneyJson(
      `https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=1&sort=lbc:desc&date=${probeDate}`,
      { headers: HEADERS, timeoutMs: 5000 }
    ).catch(() => null);
    if (ztProbe?.data?.qdate) qdate = String(ztProbe.data.qdate).replace(/-/g, '').trim();
  }

  const derived = deriveTradeDatesFromSignals({
    klineDates,
    qdate,
    qtDate,
    now: options.now instanceof Date ? options.now : new Date(),
  });
  if (!options.klineFetcher && derived.calendarSource !== 'weekday_fallback' && derived.calendarSource !== 'qdate_only') {
    tradeCalendarCache = { ts: nowMs, value: derived };
  }
  return derived;
}

function clearTradeCalendarCache() {
  tradeCalendarCache = { ts: 0, value: null };
}

/**
 * 抓取东财 1 分钟分时（trends2，含精确昨收、开/收/高/低、量、额、均价）
 * 失败时自动回退腾讯 1 分钟分时（minute/query）
 */
async function fetchIntradaySeries(secid, tencentCode, options = {}) {
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchJson;
  const emFetcher = wrapJsonFetcherForEastmoney(fetcher, Number(options.timeoutMs) || 9000);
  const symbolRef = tencentCode || secid;
  // 1. 优先尝试东财 trends2（ndays=2 同时拿今日1m分时与前一日总成交额用于放缩量精确计算）
  try {
    const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=2`;
    const json = await emFetcher(url, Number(options.timeoutMs) || 9000);
    const d = json?.data;
    if (d && Array.isArray(d.trends) && d.trends.length > 0) {
      const preClose = Number(d.preClose);
      // 按日期分组，区分今日与昨日
      const byDate = new Map();
      for (const row of d.trends) {
        const parts = row.split(',');
        const dt = parts[0] || '';
        const [datePart, timePart] = dt.split(' ');
        if (!datePart) continue;
        if (!byDate.has(datePart)) byDate.set(datePart, []);
        const closeVal = Number(parts[2]);
        const amountVal = Number(parts[6]);
        const normVol = normalizeVolume({
          symbol: symbolRef,
          provider: 'eastmoney',
          endpoint: 'trends2_get',
          freq: '1m',
          rawVolume: parts[5],
          targetUnit: 'lot',
          amount: amountVal,
          close: closeVal,
        });
        byDate.get(datePart).push({
          time: timePart || dt,
          open: Number(parts[1]),
          close: closeVal,
          high: Number(parts[3]),
          low: Number(parts[4]),
          volume: normVol.volume ?? 0,
          volumeUnit: normVol.volumeUnit,
          amount: amountVal,
          avg: Number(parts[7]),
        });
      }
      const dates = [...byDate.keys()].sort();
      const tradeDate = dates[dates.length - 1] || '';
      const prevDate = dates.length >= 2 ? dates[dates.length - 2] : '';
      const todayRaw = byDate.get(tradeDate) || [];
      const prevRaw = prevDate ? byDate.get(prevDate) || [] : [];

      // 严格过滤 09:30 及之后的正式交易分钟序列（剔除 09:15-09:29 虚拟竞价试盘噪音）
      const auctionBars = todayRaw.filter((b) => b.time < '09:30');
      const regularBars = todayRaw
        .filter((b) => b.time >= '09:30')
        .map((b) => ({
          ...b,
          pct: preClose > 0 ? round2(((b.close - preClose) / preClose) * 100) : 0,
          avgPct: preClose > 0 && b.avg > 0 ? round2(((b.avg - preClose) / preClose) * 100) : 0,
        }));

      const prevRegular = prevRaw.filter((b) => b.time >= '09:30');
      const prevDayAmtYi =
        prevRegular.length > 0
          ? round2(prevRegular.reduce((acc, b) => acc + (Number.isFinite(b.amount) ? b.amount : 0), 0) / 1e8)
          : null;
      const todayAmtYiFromMin =
        regularBars.length > 0
          ? round2(regularBars.reduce((acc, b) => acc + (Number.isFinite(b.amount) ? b.amount : 0), 0) / 1e8)
          : null;

      return {
        source: 'EastMoney trends2 (1m正式交易241条)',
        name: d.name || tencentCode,
        tradeDate,
        prevDate,
        preClose,
        prevDayAmtYi,
        todayAmtYiFromMin,
        auctionBarCount: auctionBars.length,
        volumeUnit: 'lot',
        bars: regularBars,
      };
    }
  } catch {
    // fallback to Tencent
  }

  // 2. 兜底腾讯 1 分钟分时（已实盘校准：688*/689* 科创板 cumVol 为股，主板/创业板/北交/指数为手）
  try {
    const tcSym = toTencentSymbol(tencentCode || secid) || String(tencentCode || '').trim();
    const url = `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(tcSym)}`;
    const json = await fetcher(url, Number(options.timeoutMs) || 9000);
    const node = json?.data?.[tcSym] || json?.data?.[tencentCode];
    const qt = node?.qt?.[tcSym] || node?.qt?.[tencentCode];
    const preClose = qt ? Number(qt[4]) : 0;
    const rawDate = node?.data?.date || '';
    const tradeDate = rawDate.length === 8 ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : '';
    const rawList = node?.data?.data || [];
    let prevVol = 0;
    let prevAmt = 0;
    const bars = rawList.map((row) => {
      const [hhmm, pStr, cumVolStr, cumAmtStr] = String(row).trim().split(/\s+/);
      const time = `${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`;
      const close = Number(pStr);
      const cumVol = Number(cumVolStr || 0);
      const cumAmt = Number(cumAmtStr || 0);
      const rawBarVol = Math.max(0, cumVol - prevVol);
      const amount = Math.max(0, cumAmt - prevAmt);
      prevVol = cumVol;
      prevAmt = cumAmt;
      const normBar = normalizeVolume({
        symbol: tcSym || secid,
        provider: 'tencent',
        endpoint: 'minute_query',
        freq: '1m',
        rawVolume: rawBarVol,
        targetUnit: 'lot',
        amount,
        close,
      });
      const cumSharesNorm = normalizeVolume({
        symbol: tcSym || secid,
        provider: 'tencent',
        endpoint: 'minute_query',
        freq: '1m',
        rawVolume: cumVol,
        targetUnit: 'share',
        amount: cumAmt,
        close,
      });
      let avg = close;
      if (Number.isFinite(cumAmt) && cumAmt > 0 && cumSharesNorm.volume > 0) {
        const calcAvg = cumAmt / cumSharesNorm.volume;
        if (Number.isFinite(calcAvg) && calcAvg > close * 0.5 && calcAvg < close * 1.5) {
          avg = round2(calcAvg) ?? close;
        }
      }
      const pct = preClose > 0 ? round2(((close - preClose) / preClose) * 100) : 0;
      const avgPct = preClose > 0 && avg > 0 ? round2(((avg - preClose) / preClose) * 100) : pct;
      return {
        time,
        open: close,
        close,
        high: close,
        low: close,
        volume: normBar.volume ?? 0,
        volumeUnit: normBar.volumeUnit,
        amount,
        avg,
        pct,
        avgPct,
      };
    });
    return {
      source: 'Tencent minute/query (1m)',
      name: qt ? qt[1] : tencentCode,
      tradeDate,
      preClose,
      volumeUnit: 'lot',
      bars,
    };
  } catch (err) {
    return { source: 'failed', name: tencentCode, tradeDate: '', preClose: 0, volumeUnit: 'lot', bars: [], error: err.message };
  }
}

const SUPPORTED_KLINE_TIMEFRAMES = ['day', 'week', 'month', '60m', '30m', '15m', '5m', '1m'];

function resolveKlineKlt(timeframe = 'day') {
  const raw = String(timeframe || 'day').trim();
  const tf = SUPPORTED_KLINE_TIMEFRAMES.includes(raw) ? raw : 'day';
  switch (tf) {
    case 'week':
      return { tf, klt: 102, isMinute: false, minuteScale: null, tencentPeriod: 'week' };
    case 'month':
      return { tf, klt: 103, isMinute: false, minuteScale: null, tencentPeriod: 'month' };
    case '60m':
      return { tf, klt: 60, isMinute: true, minuteScale: 60, tencentPeriod: 'm60' };
    case '30m':
      return { tf, klt: 30, isMinute: true, minuteScale: 30, tencentPeriod: 'm30' };
    case '15m':
      return { tf, klt: 15, isMinute: true, minuteScale: 15, tencentPeriod: 'm15' };
    case '5m':
      return { tf, klt: 5, isMinute: true, minuteScale: 5, tencentPeriod: 'm5' };
    case '1m':
      return { tf, klt: 1, isMinute: true, minuteScale: 1, tencentPeriod: 'm1' };
    case 'day':
    default:
      return { tf: 'day', klt: 101, isMinute: false, minuteScale: null, tencentPeriod: 'day' };
  }
}

/**
 * 通用多周期前复权 K 线抓取（支持 day / week / month / 60m / 30m / 15m / 5m / 1m）
 */
async function fetchKlinesByTimeframe(secidOrCode, timeframe = 'day', count = 120, options = {}) {
  const spec = resolveKlineKlt(timeframe);
  if (!spec.isMinute && spec.tf === 'day') {
    return fetchDailyKlines(secidOrCode, count, options);
  }
  const sym = toTencentSymbol(secidOrCode) || String(secidOrCode || '').trim();
  const secid = codeToSecid(secidOrCode) || codeToSecid(sym) || (String(secidOrCode).includes('.') ? String(secidOrCode).trim() : null);
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchJson;
  const emFetcher = wrapJsonFetcherForEastmoney(fetcher, Number(options.timeoutMs) || 7500);
  const timeoutMs = Number(options.timeoutMs) || 7500;
  const limit = Math.max(2, Math.min(800, Number(count) || (spec.tf === 'month' ? 120 : 240)));
  const asOfDate = options?.asOfDate ? String(options.asOfDate).trim().replace(/\//g, '-').slice(0, 10) : null;
  const isReplay = Boolean(asOfDate || options?.replayOnly);
  const emEnd = asOfDate ? asOfDate.replace(/-/g, '') : '20500101';
  const emFqt = isReplay ? 0 : 1;
  const hasBarsAtOrBeforeAsOf = (list) => !asOfDate || list.some((b) => String(b?.date || '').slice(0, 10) <= asOfDate);
  let earliestSeenDate = null;
  const noteSeenCoverage = (list) => {
    if (!isReplay || !asOfDate || !Array.isArray(list) || list.length === 0) return;
    for (const b of list) {
      const dt = String(b?.date || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dt) && (!earliestSeenDate || dt < earliestSeenDate)) {
        earliestSeenDate = dt;
      }
    }
  };

  if (!spec.isMinute) {
    // week / month: 实时态腾讯前复权优先，回放态腾讯未复权带截止日，东财 klt=102/103 兜底
    const tcEnd = isReplay && asOfDate ? asOfDate : '';
    const tcAdjSuffix = isReplay ? '' : ',qfq';
    const tencentEndpoints = [
      `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${encodeURIComponent(sym)},${spec.tencentPeriod},,${encodeURIComponent(tcEnd)},${limit}${tcAdjSuffix}`,
      `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},${spec.tencentPeriod},,${encodeURIComponent(tcEnd)},${Math.min(limit, 320)}${tcAdjSuffix}`,
      `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},${spec.tencentPeriod},,${encodeURIComponent(tcEnd)},${limit}${tcAdjSuffix}`,
    ];
    for (const url of tencentEndpoints) {
      try {
        const json = await fetcher(url, timeoutMs);
        const node = json?.data?.[sym] || json?.data?.[secidOrCode];
        const rows = isReplay
          ? Array.isArray(node?.[spec.tencentPeriod])
            ? node[spec.tencentPeriod]
            : []
          : node?.[`qfq${spec.tencentPeriod}`] || node?.[spec.tencentPeriod] || [];
        if (Array.isArray(rows) && rows.length > 0) {
          const klines = rows.map((r) => {
            const closeVal = Number(r[2]);
            const amountWan = r[8] !== undefined ? Number(r[8]) : null;
            const norm = normalizeVolume({
              symbol: sym || secidOrCode,
              provider: 'tencent',
              endpoint: 'fqkline',
              freq: spec.tf,
              rawVolume: r[5],
              targetUnit: 'lot',
              amount: Number.isFinite(amountWan) ? amountWan * 10000 : null,
              close: closeVal,
            });
            return {
              date: String(r[0]),
              open: Number(r[1]),
              close: closeVal,
              high: Number(r[3]),
              low: Number(r[4]),
              volume: norm.volume ?? 0,
              volumeUnit: norm.volumeUnit,
              amountWan,
            };
          });
          return { klines, snapshot: null, source: `Tencent fqkline (${spec.tf})`, timeframe: spec.tf, volumeUnit: 'lot' };
        }
      } catch {
        // try next endpoint
      }
    }
  } else {
    // minute: 60m / 30m / 15m / 5m / 1m -> 腾讯 mkline 优先
    try {
      const url = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${encodeURIComponent(sym)},${spec.tencentPeriod},,${limit}`;
      const json = await fetcher(url, timeoutMs);
      const rows = json?.data?.[sym]?.[spec.tencentPeriod];
      if (Array.isArray(rows) && rows.length > 0) {
        const klines = rows.map((r) => {
          const rawT = String(r[0] || '').trim();
          const dt = /^\d{12}$/.test(rawT)
            ? `${rawT.slice(0, 4)}-${rawT.slice(4, 6)}-${rawT.slice(6, 8)} ${rawT.slice(8, 10)}:${rawT.slice(10, 12)}`
            : rawT;
          const closeVal = Number(r[2]);
          const norm = normalizeVolume({
            symbol: sym || secidOrCode,
            provider: 'tencent',
            endpoint: 'mkline',
            freq: spec.tf,
            rawVolume: r[5],
            targetUnit: 'lot',
            close: closeVal,
          });
          return {
            date: dt,
            open: Number(r[1]),
            close: closeVal,
            high: Number(r[3]),
            low: Number(r[4]),
            volume: norm.volume ?? 0,
            volumeUnit: norm.volumeUnit,
            amountWan: r[7] !== undefined && Number.isFinite(Number(r[7])) ? Number(r[7]) / 10000 : null,
          };
        });
        if (hasBarsAtOrBeforeAsOf(klines)) {
          return { klines, snapshot: null, source: `Tencent mkline (${spec.tf})`, timeframe: spec.tf, volumeUnit: 'lot' };
        }
        noteSeenCoverage(klines);
      }
    } catch {
      // fallback to Sina / EastMoney
    }

    if (spec.minuteScale && [60, 30, 15, 5].includes(spec.minuteScale) && /^(sh|sz|bj)/i.test(sym)) {
      try {
        const sinaUrl = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${encodeURIComponent(sym)}&scale=${spec.minuteScale}&ma=no&datalen=${limit}`;
        const rows = await fetcher(sinaUrl, timeoutMs);
        if (Array.isArray(rows) && rows.length > 0) {
          const klines = rows.map((r) => {
            const closeVal = Number(r.close);
            const norm = normalizeVolume({
              symbol: sym || secidOrCode,
              provider: 'sina',
              endpoint: 'cn_market_data',
              freq: spec.tf,
              rawVolume: r.volume,
              targetUnit: 'lot',
              close: closeVal,
            });
            return {
              date: String(r.day || '').slice(0, 16),
              open: Number(r.open),
              close: closeVal,
              high: Number(r.high),
              low: Number(r.low),
              volume: norm.volume ?? 0,
              volumeUnit: norm.volumeUnit,
              amountWan: null,
            };
          });
          if (hasBarsAtOrBeforeAsOf(klines)) {
            return { klines, snapshot: null, source: `Sina CN_MarketData (${spec.tf})`, timeframe: spec.tf, volumeUnit: 'lot' };
          }
          noteSeenCoverage(klines);
        }
      } catch {
        // fallback to EastMoney
      }
    }
  }

  if (secid) {
    try {
      const emUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${spec.klt}&fqt=${emFqt}&end=${emEnd}&lmt=${limit}`;
      const json = await emFetcher(emUrl, timeoutMs);
      const raw = json?.data?.klines || [];
      if (Array.isArray(raw) && raw.length > 0) {
        const klines = raw
          .map((line) => {
            const p = String(line).split(',');
            if (p.length < 7) return null;
            const closeVal = Number(p[2]);
            const amountYuan = Number.isFinite(Number(p[6])) ? Number(p[6]) : null;
            const norm = normalizeVolume({
              symbol: secid || sym,
              provider: 'eastmoney',
              endpoint: 'kline_get',
              freq: spec.tf,
              rawVolume: p[5],
              targetUnit: 'lot',
              amount: amountYuan,
              close: closeVal,
            });
            return {
              date: p[0],
              open: Number(p[1]),
              close: closeVal,
              high: Number(p[3]),
              low: Number(p[4]),
              volume: norm.volume ?? 0,
              volumeUnit: norm.volumeUnit,
              amountWan: amountYuan != null ? amountYuan / 10000 : null,
            };
          })
          .filter(Boolean);
        if (klines.length > 0) {
          if (hasBarsAtOrBeforeAsOf(klines)) {
            return { klines, snapshot: null, source: `EastMoney push2his (${spec.tf})`, timeframe: spec.tf, volumeUnit: 'lot' };
          }
          noteSeenCoverage(klines);
        }
      }
    } catch {
      // empty
    }
  }

  if (isReplay && asOfDate && spec.isMinute && earliestSeenDate) {
    return {
      klines: [],
      snapshot: null,
      source: 'coverage_limited',
      timeframe: spec.tf,
      coverageLimited: true,
      coverageReason: 'historical_minute_window_exceeded',
      earliestAvailableDate: earliestSeenDate,
      coverageMessage: `历史分钟K线回溯超出上游窗口覆盖（最早可用 ${earliestSeenDate}，目标截面 ${asOfDate}）`,
    };
  }
  if (isReplay && asOfDate && spec.isMinute) {
    return {
      klines: [],
      snapshot: null,
      source: 'failed',
      timeframe: spec.tf,
      coverageLimited: false,
      coverageReason: 'upstream_empty_or_unavailable',
    };
  }

  return { klines: [], snapshot: null, source: 'failed', timeframe: spec.tf };
}

/**
 * 抓取腾讯最近 N 日权威日 K（多节点容灾 + 东财 push2his 兜底，用于交易日历解析与标的快照）
 */
async function fetchDailyKlines(tencentCode, count = 6, options = {}) {
  const sym = toTencentSymbol(tencentCode) || String(tencentCode || '').trim();
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchJson;
  const emFetcher = wrapJsonFetcherForEastmoney(fetcher, Number(options.timeoutMs) || 7500);
  const timeoutMs = Number(options.timeoutMs) || 7500;
  const numOrNull = (v) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const asOfDate = options?.asOfDate ? String(options.asOfDate).trim().replace(/\//g, '-').slice(0, 10) : null;
  const isReplay = Boolean(asOfDate || options?.replayOnly);
  const tcEnd = isReplay && asOfDate ? asOfDate : '';
  const tcAdjSuffix = isReplay ? '' : ',qfq';
  const emEnd = asOfDate ? asOfDate.replace(/-/g, '') : '20500101';
  const emFqt = isReplay ? 0 : 1;

  const tencentEndpoints = [
    `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${encodeURIComponent(sym)},day,,${encodeURIComponent(tcEnd)},${count}${tcAdjSuffix}`,
    `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},day,,${encodeURIComponent(tcEnd)},${Math.min(count, 320)}${tcAdjSuffix}`,
    `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},day,,${encodeURIComponent(tcEnd)},${count}${tcAdjSuffix}`,
  ];

  let lastErr = null;
  for (const url of tencentEndpoints) {
    try {
      const json = await fetcher(url, timeoutMs);
      const node = json?.data?.[sym] || json?.data?.[tencentCode];
      const rows = isReplay
        ? Array.isArray(node?.day)
          ? node.day
          : []
        : node?.qfqday || node?.day || [];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const qt = node?.qt?.[sym] || node?.qt?.[tencentCode];
      const klines = rows.map((r) => {
        const closeVal = Number(r[2]);
        const amountWan = r[8] !== undefined ? Number(r[8]) : null;
        const norm = normalizeVolume({
          symbol: sym || tencentCode,
          provider: 'tencent',
          endpoint: 'fqkline',
          freq: 'day',
          rawVolume: r[5],
          targetUnit: 'lot',
          amount: Number.isFinite(amountWan) ? amountWan * 10000 : null,
          close: closeVal,
        });
        return {
          date: String(r[0]),
          open: Number(r[1]),
          close: closeVal,
          high: Number(r[3]),
          low: Number(r[4]),
          volume: norm.volume ?? 0,
          volumeUnit: norm.volumeUnit,
          amountWan,
        };
      });
      // 腾讯快照 qt 字段: [1]=name, [3]=close, [4]=preClose, [5]=open, [30]=datetime, [31]=chg, [32]=pct%, [33]=high, [34]=low, [37]=amount(万元), [38]=turnover%, [39]=pe_ttm, [44]=floatCap(亿), [45]=totalCap(亿), [46]=pb
      const snapshot = !isReplay && qt
        ? {
            name: qt[1],
            close: numOrNull(qt[3]),
            preClose: numOrNull(qt[4]),
            open: numOrNull(qt[5]),
            high: numOrNull(qt[33]),
            low: numOrNull(qt[34]),
            pct: numOrNull(qt[32]),
            amountYi: numOrNull(qt[37]) !== null ? round2(Number(qt[37]) / 10000) : null,
            turnover: numOrNull(qt[38]),
            peTtm: numOrNull(qt[39]),
            floatCapYi: numOrNull(qt[44]),
            totalCapYi: numOrNull(qt[45]),
            pb: numOrNull(qt[46]),
            quoteTime: qt[30] || '',
          }
        : null;
      return { klines, snapshot, source: 'Tencent fqkline/qt', volumeUnit: 'lot' };
    } catch (err) {
      lastErr = err;
    }
  }

  // 东财 push2his 日 K 兜底
  const secid = codeToSecid(sym) || codeToSecid(tencentCode);
  if (secid) {
    try {
      const emUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=101&fqt=${emFqt}&end=${emEnd}&lmt=${count}`;
      const json = await emFetcher(emUrl, timeoutMs);
      const raw = json?.data?.klines || [];
      if (Array.isArray(raw) && raw.length > 0) {
        const klines = raw
          .map((line) => {
            const p = String(line).split(',');
            if (p.length < 7) return null;
            const closeVal = Number(p[2]);
            const amountYuan = Number.isFinite(Number(p[6])) ? Number(p[6]) : null;
            const norm = normalizeVolume({
              symbol: secid || sym,
              provider: 'eastmoney',
              endpoint: 'kline_get',
              freq: 'day',
              rawVolume: p[5],
              targetUnit: 'lot',
              amount: amountYuan,
              close: closeVal,
            });
            return {
              date: p[0],
              open: Number(p[1]),
              close: closeVal,
              high: Number(p[3]),
              low: Number(p[4]),
              volume: norm.volume ?? 0,
              volumeUnit: norm.volumeUnit,
              amountWan: amountYuan != null ? amountYuan / 10000 : null,
            };
          })
          .filter(Boolean);
        if (klines.length > 0) {
          return { klines, snapshot: null, source: 'EastMoney push2his', volumeUnit: 'lot' };
        }
      }
    } catch (err) {
      lastErr = err;
    }
  }

  return { klines: [], snapshot: null, source: 'failed', volumeUnit: 'lot', error: lastErr?.message || 'empty klines' };
}

/**
 * 对 1 分钟序列执行确定性量化结构剖析（绝不由 AI 臆测时间点）
 */
function analyzeIntradayStructure(bars, dailyAuth) {
  if (!bars || bars.length === 0) {
    return { available: false, barCount: 0 };
  }

  const preClose = dailyAuth?.preClose || bars[0].open;
  const openPrice = dailyAuth?.open ?? bars[0].open;
  const closePrice = dailyAuth?.close ?? bars[bars.length - 1].close;
  const highPrice = dailyAuth?.high ?? Math.max(...bars.map((b) => b.high));
  const lowPrice = dailyAuth?.low ?? Math.min(...bars.map((b) => b.low));

  // 查找精确分钟高/低点
  let dayHighBar = bars[0];
  let dayLowBar = bars[0];
  let amBars = [];
  let pmEarlyBars = [];
  let tailBars = [];

  for (const b of bars) {
    if (b.high >= dayHighBar.high) dayHighBar = b;
    if (b.low <= dayLowBar.low) dayLowBar = b;
    if (b.time <= '11:30') amBars.push(b);
    else if (b.time >= '13:00' && b.time < '14:00') pmEarlyBars.push(b);
    else if (b.time >= '14:00') tailBars.push(b);
  }

  const amHigh = amBars.length ? amBars.reduce((a, b) => (b.high > a.high ? b : a), amBars[0]) : null;
  const amLow = amBars.length ? amBars.reduce((a, b) => (b.low < a.low ? b : a), amBars[0]) : null;
  const amClose = amBars.length ? amBars[amBars.length - 1] : null;
  const pmHigh = pmEarlyBars.length ? pmEarlyBars.reduce((a, b) => (b.high > a.high ? b : a), pmEarlyBars[0]) : null;

  // 滑动窗口计算最大 10 分钟拉升段 & 最大 10 分钟下跌段
  let maxUp10m = { deltaPct: -Infinity, deltaPts: 0, fromTime: '', toTime: '' };
  let maxDown10m = { deltaPct: Infinity, deltaPts: 0, fromTime: '', toTime: '' };
  for (let i = 0; i < bars.length; i++) {
    const j = Math.min(bars.length - 1, i + 10);
    if (j <= i) continue;
    // 跳过跨午休（11:30 -> 13:00）
    if (bars[i].time <= '11:30' && bars[j].time >= '13:00') continue;
    const pts = bars[j].close - bars[i].close;
    const dp = preClose > 0 ? (pts / preClose) * 100 : 0;
    if (dp > maxUp10m.deltaPct) {
      maxUp10m = { deltaPct: round2(dp), deltaPts: round2(pts), fromTime: bars[i].time, toTime: bars[j].time };
    }
    if (dp < maxDown10m.deltaPct) {
      maxDown10m = { deltaPct: round2(dp), deltaPts: round2(pts), fromTime: bars[i].time, toTime: bars[j].time };
    }
  }

  // 收盘在日内振幅位置 (收 - 低) / (高 - 低)
  const closePosPct = highPrice > lowPrice ? Math.round(((closePrice - lowPrice) / (highPrice - lowPrice)) * 100) : 50;

  // 相对均价线运行统计（高于均价线的分钟占比）
  const aboveAvgCount = bars.filter((b) => b.close >= b.avg).length;
  const aboveAvgRatioPct = Math.round((aboveAvgCount / bars.length) * 100);

  // 尾盘最后 30 分钟方向（14:30 -> 15:00）
  const bar1430 = bars.find((b) => b.time >= '14:30') || tailBars[0];
  const lastBar = bars[bars.length - 1];
  const tail30mPct = bar1430 && preClose > 0 ? round2(((lastBar.close - bar1430.close) / preClose) * 100) : 0;
  const tailDirection = tail30mPct > 0.25 ? '尾盘抢筹走强' : tail30mPct < -0.25 ? '尾盘回落走弱' : '尾盘横盘持平';

  const openPct = preClose > 0 ? round2(((openPrice - preClose) / preClose) * 100) : 0;
  const closePct = preClose > 0 ? round2(((closePrice - preClose) / preClose) * 100) : 0;
  const amplitudePct = preClose > 0 ? round2(((highPrice - lowPrice) / preClose) * 100) : 0;
  const firstMinAmtYi = bars[0].amount ? round2(bars[0].amount / 1e8) : null;

  // 日内四段均价与成交额统计（首30分钟 / 早盘中后段 / 午盘前1小时 / 尾盘1小时）
  const calcSegmentStats = (segBars) => {
    if (!segBars.length) return null;
    const totalAmt = segBars.reduce((s, b) => s + (Number.isFinite(b.amount) ? b.amount : 0), 0);
    const totalVol = segBars.reduce((s, b) => s + (Number.isFinite(b.volume) ? b.volume : 0), 0);
    const avgPrice =
      totalAmt > 0 && totalVol > 0
        ? round2(totalAmt / (totalVol * 100))
        : round2(segBars.reduce((s, b) => s + b.close, 0) / segBars.length);
    const startBar = segBars[0];
    const endBar = segBars[segBars.length - 1];
    return {
      barCount: segBars.length,
      startTime: startBar.time,
      endTime: endBar.time,
      avgPrice,
      amountYi: totalAmt > 0 ? round2(totalAmt / 1e8) : null,
      endPct: endBar.pct,
      deltaPct: preClose > 0 ? round2(((endBar.close - startBar.open) / preClose) * 100) : null,
    };
  };
  const segments = {
    open30m: calcSegmentStats(bars.filter((b) => b.time >= '09:30' && b.time <= '10:00')),
    amRest: calcSegmentStats(bars.filter((b) => b.time > '10:00' && b.time <= '11:30')),
    pmEarly: calcSegmentStats(pmEarlyBars),
    tail60m: calcSegmentStats(tailBars),
  };

  // 降采样 60 点给前端轻量绘制高保真分时 SVG（同时保留首尾与日高/日低极值点）
  const step = Math.max(1, Math.floor(bars.length / 80));
  const sparkline = [];
  for (let i = 0; i < bars.length; i += step) {
    sparkline.push({ t: bars[i].time, p: bars[i].pct, a: bars[i].avgPct, c: bars[i].close });
  }
  const tailPt = bars[bars.length - 1];
  if (sparkline[sparkline.length - 1]?.t !== tailPt.time) {
    sparkline.push({ t: tailPt.time, p: tailPt.pct, a: tailPt.avgPct, c: tailPt.close });
  }

  return {
    available: true,
    barCount: bars.length,
    openPct,
    closePct,
    amplitudePct,
    closePosPct,
    firstMinAmtYi,
    dayHigh: { price: dayHighBar.high, time: dayHighBar.time, pct: preClose > 0 ? round2(((dayHighBar.high - preClose) / preClose) * 100) : null },
    dayLow: { price: dayLowBar.low, time: dayLowBar.time, pct: preClose > 0 ? round2(((dayLowBar.low - preClose) / preClose) * 100) : null },
    amSession: amClose
      ? {
          high: { price: amHigh.high, time: amHigh.time },
          low: { price: amLow.low, time: amLow.time },
          close: amClose.close,
          closePct: amClose.pct,
        }
      : null,
    pmEarlyHigh: pmHigh ? { price: pmHigh.high, time: pmHigh.time, pct: pmHigh.pct } : null,
    maxUp10m: Number.isFinite(maxUp10m.deltaPct) ? maxUp10m : null,
    maxDown10m: Number.isFinite(maxDown10m.deltaPct) ? maxDown10m : null,
    aboveAvgRatioPct,
    tail30mPct,
    tailDirection,
    segments,
    sparkline,
  };
}

// 日包传入指数确定的交易日，独立查询使用上游最新交易日。
async function fetchMarketBreadth(targetDate = null) {
  return readMarketBreadth(targetDate, fetchJson, fetchCnBatchQuotes);
}

/**
 * 抓取东财当日涨停池 / 跌停池 / 炸板池，并执行框架增订③（≥3只集群穷举）与连板梯队统计
 */
async function fetchLimitPools(dateYYYYMMDD) {
  const formatHHMMSS = (val) => {
    const s = String(val || '').padStart(6, '0');
    return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
  };

  const result = {
    ok: false,
    queryDate: dateYYYYMMDD,
    source: 'EastMoney push2ex (涨停/跌停/炸板全量池)',
    ztCount: null,
    dtCount: null,
    zbCount: null,
    sealRatePct: null,
    burstRatePct: null,
    maxBoard: 0,
    lianbanCount: 0,
    boardLadder: [], // [{ board: 5, stocks: [...] }]
    clustersGe3: [], // 框架增订③：≥3只行业集群穷举
    topLeaders: [],  // 高连板核心股代码，供自动抓取分钟结构
    dtStocks: [],
    zbSample: [],
  };

  try {
    const [ztRes, dtRes, zbRes] = await Promise.all([
      fetchTopicPoolAll('getTopicZTPool', dateYYYYMMDD, 'lbc:desc', 500),
      fetchTopicPoolAll('getTopicDTPool', dateYYYYMMDD, 'fund:asc', 500),
      fetchTopicPoolAll('getTopicZBPool', dateYYYYMMDD, 'fbt:asc', 500),
    ]);

    const ztPool = ztRes?.pool || [];
    const dtPool = dtRes?.pool || [];
    const zbPool = zbRes?.pool || [];

    const actualQDate = String(ztRes?.qdate || dtRes?.qdate || dateYYYYMMDD);
    result.actualDate =
      actualQDate.length === 8 ? `${actualQDate.slice(0, 4)}-${actualQDate.slice(4, 6)}-${actualQDate.slice(6, 8)}` : dateYYYYMMDD;

    result.ztCount = ztRes?.tc ?? ztPool.length;
    result.dtCount = dtRes?.tc ?? dtPool.length;
    result.zbCount = zbRes?.tc ?? zbPool.length;

    const touchedTotal = result.ztCount + result.zbCount;
    if (touchedTotal > 0) {
      result.sealRatePct = round2((result.ztCount / touchedTotal) * 100);
      result.burstRatePct = round2((result.zbCount / touchedTotal) * 100);
    }

    // 解析涨停池并分类连板梯队 + 封板类型（一字/T字/换手）
    const byBoard = new Map();
    const byIndustry = new Map();

    const parsedZt = ztPool.map((s) => {
      const fbt = formatHHMMSS(s.fbt);
      const lbt = formatHHMMSS(s.lbt);
      const zbc = Number(s.zbc || 0);
      const hs = round2(Number(s.hs || 0));
      const lbc = Number(s.lbc || 1);
      const industry = s.hybk || '未分类';
      // 封板类型统一判定（有 OHLC 校验振幅；无 OHLC 时 09:25 且 0 次开板绝不判换手板）
      const boardStyle = classifyLimitUpBoardStyle({
        firstSealTime: fbt,
        openCount: zbc,
        turnoverPct: s.hs != null && s.hs !== '' && Number.isFinite(Number(s.hs)) ? hs : null,
        open: s.open,
        high: s.high,
        low: s.low,
        close: s.close,
        amplitudePct: s.amplitudePct,
        shortLabel: false,
      });

      const item = {
        code: s.c,
        name: s.n,
        price: round2(Number(s.p) / 1000),
        pct: round2(Number(s.zdp)),
        amountYi: round2(Number(s.amount) / 1e8),
        turnoverPct: hs,
        lbc,
        stat: s.zttj ? `${s.zttj.days}天${s.zttj.ct}板` : `${lbc}板`,
        firstSealTime: fbt,
        lastSealTime: lbt,
        openCount: zbc,
        boardStyle,
        industry,
        industryRaw: industry,
      };

      if (lbc >= 2) {
        if (!byBoard.has(lbc)) byBoard.set(lbc, []);
        byBoard.get(lbc).push(item);
      }
      if (!byIndustry.has(industry)) byIndustry.set(industry, []);
      byIndustry.get(industry).push(item);
      return item;
    });

    result.ztStocks = parsedZt;
    result.maxBoard = parsedZt.reduce((acc, s) => Math.max(acc, s.lbc), 0);
    result.lianbanCount = parsedZt.filter((s) => s.lbc >= 2).length;
    result.boardLadder = [...byBoard.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([board, stocks]) => ({
        board,
        count: stocks.length,
        stocks: stocks.slice(0, 15),
      }));

    // 框架增订③：穷举所有 >= 3 只的涨停板块集群
    result.clustersGe3 = [...byIndustry.entries()]
      .filter(([, arr]) => arr.length >= 3)
      .sort((a, b) => b[1].length - a[1].length)
      .map(([industry, arr]) => ({
        industry,
        count: arr.length,
        maxBoard: Math.max(...arr.map((x) => x.lbc)),
        lianbanStocks: arr.filter((x) => x.lbc >= 2).map((x) => `${x.name}(${x.lbc}板/${x.boardStyle})`),
        sampleStocks: arr.slice(0, 6).map((x) => `${x.name}(${x.lbc}板)`),
      }));

    // 提取最高连板前 3 龙头代码
    result.topLeaders = parsedZt
      .filter((s) => s.lbc >= 2)
      .slice(0, 3)
      .map((s) => ({ code: s.code, name: s.name, lbc: s.lbc, stat: s.stat, industry: s.industry }));

    result.dtStocks = dtPool.slice(0, 15).map((s) => ({
      code: s.c,
      name: s.n,
      pct: round2(Number(s.zdp)),
      amountYi: round2(Number(s.amount) / 1e8),
      sealFundYi: round2(Number(s.fund || 0) / 1e8),
      days: Number(s.lbc || 1),
      industry: s.hybk || '未分类',
      industryRaw: s.hybk || '未分类',
    }));

    result.zbSample = zbPool.slice(0, 12).map((s) => ({
      code: s.c,
      name: s.n,
      pct: round2(Number(s.zdp)),
      amountYi: round2(Number(s.amount) / 1e8),
      firstSealTime: formatHHMMSS(s.fbt),
      openCount: Number(s.zbc || 1),
      industry: s.hybk || '未分类',
      industryRaw: s.hybk || '未分类',
    }));

    // 附带全量三池个股当日成交额（亿元，不可枚举字段，供同日龙虎榜 1.05x 熔断核验且不膨胀归档 JSON）
    const poolAmountByCode = {};
    for (const s of [...ztPool, ...dtPool, ...zbPool]) {
      const code6 = String(s?.c || '').replace(/\D/g, '').slice(-6);
      const amt = Number(s?.amount);
      if (/^\d{6}$/.test(code6) && Number.isFinite(amt) && amt > 0) {
        poolAmountByCode[code6] = round2(amt / 1e8);
      }
    }
    Object.defineProperty(result, '_dailyAmountByCode', {
      value: poolAmountByCode,
      enumerable: false,
      configurable: true,
    });

    result.ok = true;
  } catch (err) {
    result.error = err.message;
  }
  return result;
}

function extractStrictCalendarDate(raw) {
  const m = String(raw || '')
    .trim()
    .match(/^(\d{4})[-/]?(\d{2})[-/]?(\d{2})(?:$|[T\s:])/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, day));
  if (Number.isNaN(dt.getTime()) || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * 抓取隔夜美股指数与算力核心个股（腾讯美股实时接口，传入 targetCnDate 时严格校验 < targetCnDate 否则 fail-closed 返回 null）
 */
async function fetchUSOvernight(targetCnDate = null) {
  const hasTargetDate = targetCnDate !== undefined && targetCnDate !== null && String(targetCnDate).trim() !== '';
  const normalizedTargetCnDate = hasTargetDate ? extractStrictCalendarDate(targetCnDate) : null;
  if (hasTargetDate && !normalizedTargetCnDate) {
    return null;
  }
  try {
    const qStr = US_SYMBOLS.map((s) => s.q).join(',');
    const raw = await fetchText(`https://qt.gtimg.cn/q=${qStr}`);
    const items = [];
    for (const sym of US_SYMBOLS) {
      const re = new RegExp(`v_${sym.q}="([^"]+)"`);
      const m = raw.match(re);
      if (!m) continue;
      const parts = m[1].split('~');
      const tradeTimeET = parts[30] || '';
      const quoteDate = extractStrictCalendarDate(tradeTimeET);
      if (normalizedTargetCnDate && (!quoteDate || quoteDate >= normalizedTargetCnDate)) {
        continue;
      }
      items.push({
        code: sym.code,
        name: sym.name,
        ...(quoteDate ? { tradeDateUS: quoteDate } : {}),
        close: Number(parts[3]),
        preClose: Number(parts[4]),
        open: Number(parts[5]),
        pct: Number(parts[32]),
        high: Number(parts[33]),
        low: Number(parts[34]),
        tradeTimeET,
      });
    }
    if (normalizedTargetCnDate) {
      if (items.length === 0) return null;
      const usTradeDate = items.map((x) => x.tradeDateUS).filter(Boolean).sort().slice(-1)[0] || null;
      return {
        ok: true,
        source: 'Tencent US Quote (美东最新收盘，严格筛选 < A股交易日)',
        targetCnDate: normalizedTargetCnDate,
        usTradeDate,
        items,
      };
    }
    return { ok: items.length > 0, source: 'Tencent US Quote (美东最新收盘)', items };
  } catch (err) {
    if (hasTargetDate) return null;
    return { ok: false, source: 'failed', items: [], error: err.message };
  }
}

// 历史图表只证明事后可查，不能证明原交易日复盘时已经公开。
function originalDr001Observation(result, date) {
  if (!result?.ok || (result.tradeDate === date && result.observationType !== 'historical')) return result;
  return {
    ok: false,
    pendingDisclosure: true,
    tradeDate: result.tradeDate,
    observedAt: result.observedAt,
    source: result.source,
    reason: '历史补查或跨日数据缺少复盘当时的披露凭据，待事后回填',
  };
}

// ============================================================================
// Wave 2 (P1-1)：东财细分概念日级缓存 + 有界动态核心池 1m 分时 + 催化池安全懒加载
// ============================================================================

const STOCK_CONCEPTS_CACHE_MAX_ENTRIES = 2000;
const STOCK_CONCEPTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const stockConceptsMemCache = new LruTtlCache({
  maxEntries: STOCK_CONCEPTS_CACHE_MAX_ENTRIES,
  defaultTtlMs: STOCK_CONCEPTS_CACHE_TTL_MS,
}); // `${tradeDate}|${code}` -> string[]

function loadDailyCatalystPoolModuleSafe() {
  try {
    return require('./daily-catalyst-pool.cjs');
  } catch {
    return null;
  }
}

function buildLightweightCatalystPoolSummary(catalystPool, tradeDate, errorReason = null) {
  if (!catalystPool || typeof catalystPool !== 'object') {
    return {
      available: false,
      tradeDate: tradeDate || null,
      stage: 'unavailable',
      zsxqTodayAvailable: false,
      zsxqTodayPending: true,
      totalItems: 0,
      evidenceCount: 0,
      clusterCount: 0,
      topThemes: [],
      pitCutoff: null,
      filteredFutureCount: 0,
      reason: errorReason || '当日催化池尚未落盘或暂不可用，已无损降级',
    };
  }
  const cpMod = loadDailyCatalystPoolModuleSafe();
  if (cpMod && typeof cpMod.buildCatalystPoolSummary === 'function' && catalystPool.schemaVersion) {
    try {
      const official = cpMod.buildCatalystPoolSummary(catalystPool);
      if (official && typeof official === 'object') {
        return {
          available: true,
          ...official,
          totalItems: official.totalVisibleItems ?? official.evidenceCount ?? 0,
        };
      }
    } catch {
      // fall through to built-in summary
    }
  }
  const clusters = Array.isArray(catalystPool.clusters)
    ? catalystPool.clusters
    : Array.isArray(catalystPool.topics)
    ? catalystPool.topics
    : [];
  const items = Array.isArray(catalystPool.items)
    ? catalystPool.items
    : Array.isArray(catalystPool.evidence)
    ? catalystPool.evidence
    : [];
  return {
    available: true,
    tradeDate: catalystPool.tradeDate || catalystPool.date || tradeDate || null,
    stage: catalystPool.stage || (catalystPool.zsxqTodayPending ? 'post_close_preliminary' : 'evening_complete'),
    stageLabel: catalystPool.stageLabel || null,
    zsxqTodayAvailable: Boolean(catalystPool.zsxqTodayAvailable ?? !catalystPool.zsxqTodayPending),
    zsxqTodayPending: Boolean(catalystPool.zsxqTodayPending),
    privateArchiveIsolated: Boolean(catalystPool.privateArchiveIsolated),
    totalItems: Number(catalystPool.pitAudit?.visibleCount ?? catalystPool.totalItems ?? catalystPool.itemCount ?? items.length) || 0,
    evidenceCount: items.length,
    clusterCount: Number(catalystPool.clusterCount ?? clusters.length) || 0,
    riskNoticeCount: Number(catalystPool.riskNoticeCount || 0),
    tierCounts: catalystPool.tierCounts || null,
    periodCounts: catalystPool.periodCounts || null,
    topThemes: clusters
      .slice(0, 10)
      .map((c) => ({
        clusterId: c.clusterId || null,
        theme: String(c.theme || c.canonicalConcept || c.topic || c.title || '').trim(),
        tier: c.tier || c.catalystTier || c.evidenceTier || 'B',
        tierLabel: c.tierLabel || null,
        mentionCount: Number(c.mentionCount ?? c.count ?? c.mentions ?? c.itemCount ?? 1) || 1,
        count: Number(c.mentionCount ?? c.count ?? c.mentions ?? c.itemCount ?? 1) || 1,
        matchedCardIds: Array.isArray(c.matchedCognitionCards) ? c.matchedCognitionCards.map((k) => k.id).filter(Boolean) : [],
        sourceIds: Array.isArray(c.itemIds) ? c.itemIds.slice(0, 5) : Array.isArray(c.evidenceRefs) ? c.evidenceRefs.slice(0, 5) : c.id ? [c.id] : [],
        evidenceRefs: Array.isArray(c.itemIds) ? c.itemIds.slice(0, 5) : Array.isArray(c.evidenceRefs) ? c.evidenceRefs.slice(0, 5) : c.id ? [c.id] : [],
      }))
      .filter((x) => x.theme),
    pitCutoff: catalystPool.pitAudit?.pitCutoff || catalystPool.pitCutoff || catalystPool.cutoff || null,
    filteredFutureCount: Number(catalystPool.pitAudit?.filteredFutureCount ?? catalystPool.filteredFutureCount ?? 0),
    generatedAt: catalystPool.generatedAt || catalystPool.updatedAt || null,
  };
}

async function loadOrBuildCatalystPoolSafe(tradeDate, options = {}) {
  if (options.catalystPool && typeof options.catalystPool === 'object') {
    return { pool: options.catalystPool, reason: null };
  }
  const packetsDir = options.packetsDir || PACKETS_DIR;
  let isResearchMode = Boolean(options.isResearchInstaller === true || process.env.SRW_RESEARCH_DISTRIBUTION === '1');
  if (!isResearchMode && options.isResearchInstaller !== false) {
    try {
      const ed = require('./edition.cjs');
      isResearchMode = Boolean(typeof ed.isResearchInstaller === 'function' ? ed.isResearchInstaller() : ed.isResearchInstaller);
    } catch {
      // ignore
    }
  }
  const cpMod = loadDailyCatalystPoolModuleSafe();
  if (cpMod && typeof cpMod.readCachedCatalystPool === 'function') {
    try {
      const cached = cpMod.readCachedCatalystPool(tradeDate, {
        packetsDir,
        isResearchInstaller: isResearchMode,
      });
      if (cached && typeof cached === 'object' && (!isResearchMode || cached.privateArchiveIsolated === true)) {
        return { pool: cached, reason: null };
      }
    } catch {
      // fall through
    }
  } else {
    const cachedPath = tradeDate ? path.join(packetsDir, `${tradeDate}_catalyst_pool.json`) : '';
    if (cachedPath && fs.existsSync(cachedPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cachedPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && (!isResearchMode || parsed.privateArchiveIsolated === true)) {
          return { pool: parsed, reason: null };
        }
      } catch {
        // fall through
      }
    }
  }
  if (!cpMod) {
    return { pool: null, reason: 'daily-catalyst-pool 模块未就绪，已无损降级' };
  }
  try {
    if (!options.skipCatalystBuild && typeof cpMod.getDailyCatalystPool === 'function') {
      const built = await Promise.race([
        Promise.resolve(
          cpMod.getDailyCatalystPool(tradeDate, {
            packetsDir,
            fetchLiveFeeds: !options.skipCatalystNetwork,
            persist: options.persistCatalyst !== false,
            isResearchInstaller: isResearchMode,
          })
        ),
        new Promise((resolve) => setTimeout(() => resolve(null), Number(options.catalystTimeoutMs) || 6000)),
      ]);
      if (built && typeof built === 'object' && built.ok !== false) {
        return { pool: built, reason: null };
      }
    }
  } catch (err) {
    return { pool: null, reason: `催化池加载降级：${err.message}` };
  }
  return { pool: null, reason: '当日催化池暂未生成，已无损降级' };
}

function toEastmoneyF10Code(rawCode) {
  const norm = normalizeStockCode(rawCode);
  if (!norm) return '';
  if (norm.market === 'SH') return `SH${norm.num}`;
  if (norm.market === 'SZ') return `SZ${norm.num}`;
  return '';
}

/**
 * 批量补充东财个股细分概念标签（带本地日级缓存，全程经 eastmoney-rate-limiter 限流护栏）
 */
async function fetchStockConceptsWithDailyCache(codes, options = {}) {
  const tradeDate = String(options.tradeDate || '').slice(0, 10) || getLocalClockParts(new Date(), 'CN').dateStr;
  const packetsDir = options.packetsDir || PACKETS_DIR;
  const cachePath = path.join(packetsDir, `${tradeDate}_stock_concepts_cache.json`);
  const maxFetch = Math.max(0, Math.min(40, Number(options.maxFetch) || 24));
  const concurrency = Math.max(1, Math.min(4, Number(options.concurrency) || 3));
  const timeoutMs = Number(options.timeoutMs) || 5000;
  const fetcher = typeof options.fetcher === 'function' ? options.fetcher : fetchJson;
  const emFetcher = wrapJsonFetcherForEastmoney(fetcher, timeoutMs);

  const diskCache = {};
  if (options.useDiskCache !== false && fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (parsed && parsed.byCode && typeof parsed.byCode === 'object') {
        Object.assign(diskCache, parsed.byCode);
      }
    } catch {
      // ignore corrupt cache
    }
  }

  const out = new Map();
  const toFetch = [];
  const seen = new Set();

  for (const raw of Array.isArray(codes) ? codes : []) {
    const norm = normalizeStockCode(raw);
    if (!norm || seen.has(norm.num)) continue;
    seen.add(norm.num);
    const memKey = `${tradeDate}|${norm.num}`;
    const cachedConcepts = stockConceptsMemCache.get(memKey);
    if (cachedConcepts !== null) {
      out.set(norm.num, cachedConcepts);
      continue;
    }
    if (Array.isArray(diskCache[norm.num])) {
      stockConceptsMemCache.set(memKey, diskCache[norm.num]);
      out.set(norm.num, diskCache[norm.num]);
      continue;
    }
    if (toFetch.length < maxFetch) {
      const f10 = toEastmoneyF10Code(norm.num);
      if (f10) toFetch.push({ code: norm.num, f10 });
    }
  }

  let fetchedNew = 0;
  let circuitAborted = false;
  if (toFetch.length > 0 && !options.skipNetwork) {
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, toFetch.length) }, async () => {
      while (idx < toFetch.length && !circuitAborted) {
        const cur = toFetch[idx++];
        try {
          const url = `https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=${encodeURIComponent(cur.f10)}`;
          const json = await emFetcher(url, timeoutMs);
          const rawNames = Array.isArray(json?.ssbk) ? json.ssbk.map((x) => x?.BOARD_NAME).filter(Boolean) : [];
          const clean = filterCleanConcepts(rawNames).slice(0, 10);
          if (clean.length > 0) {
            stockConceptsMemCache.set(`${tradeDate}|${cur.code}`, clean);
            diskCache[cur.code] = clean;
            out.set(cur.code, clean);
            fetchedNew += 1;
          }
        } catch (err) {
          if (isNoRetryEastmoneyError(err)) {
            circuitAborted = true;
            break;
          }
        }
      }
    });
    await Promise.all(workers);
  }

  if (fetchedNew > 0 && options.useDiskCache !== false) {
    try {
      atomicWriteFileSync(
        cachePath,
        JSON.stringify({ date: tradeDate, updatedAt: nowOffsetISO(), byCode: diskCache }, null, 2),
        'utf8'
      );
    } catch {
      // non-fatal
    }
  }

  return out;
}

/**
 * 补采动态核心股（严格上限 16 只）的 22 日日 K + 1m 分时（走 eastmoney-rate-limiter 限流护栏）
 */
async function fetchDynamicCoreStocksBundle(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates.slice(0, 16) : [];
  if (!list.length) return { dynamicCoreStocks: [], klinesByCode: new Map() };

  const concurrency = Math.max(1, Math.min(4, Number(options.concurrency) || 3));
  const dailyFetcher = typeof options.fetchDailyKlinesImpl === 'function' ? options.fetchDailyKlinesImpl : fetchDailyKlines;
  const intraFetcher = typeof options.fetchIntradaySeriesImpl === 'function' ? options.fetchIntradaySeriesImpl : fetchIntradaySeries;

  const results = new Array(list.length);
  const klinesByCode = new Map();
  let idx = 0;

  const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (idx < list.length) {
      const curIdx = idx++;
      const cand = list[curIdx];
      const norm = normalizeStockCode(cand.code);
      if (!norm) continue;
      try {
        const [dailyRes, intraRes] = await Promise.all([
          dailyFetcher(norm.code, 22).catch(() => ({ klines: [], snapshot: null, source: 'failed' })),
          intraFetcher(norm.secid, norm.code).catch(() => ({
            source: 'failed',
            name: cand.name,
            tradeDate: '',
            preClose: 0,
            bars: [],
          })),
        ]);
        const ks = Array.isArray(dailyRes?.klines) ? dailyRes.klines : [];
        if (ks.length >= 2) klinesByCode.set(norm.num, ks);
        const latestK = ks[ks.length - 1] || null;
        const prevK = ks.length >= 2 ? ks[ks.length - 2] : null;
        const snap = dailyRes?.snapshot || null;
        const priceInM = ks.length >= 2 ? computePriceInMetricsFromKlines(ks) : null;

        const dailyAuth = {
          date: latestK?.date || intraRes.tradeDate || null,
          open: latestK?.open ?? snap?.open ?? null,
          high: latestK?.high ?? snap?.high ?? null,
          low: latestK?.low ?? snap?.low ?? null,
          close: latestK?.close ?? snap?.close ?? null,
          preClose: prevK?.close ?? snap?.preClose ?? intraRes.preClose ?? null,
          pct:
            latestK && prevK && prevK.close > 0
              ? round2(((latestK.close - prevK.close) / prevK.close) * 100)
              : snap?.pct ?? cand.pct ?? null,
          amountYi:
            snap?.amountYi ??
            (latestK?.amountWan ? round2(latestK.amountWan / 10000) : null) ??
            cand.amountYi ??
            null,
          turnoverPct: snap?.turnover ?? cand.turnoverPct ?? null,
        };
        const intraday = analyzeIntradayStructure(intraRes.bars, dailyAuth);
        results[curIdx] = {
          code: norm.num,
          fullCode: norm.code,
          name: snap?.name || cand.name || intraRes.name || norm.num,
          role: cand.roleReason || cand.bucketLabel || '动态核心股',
          bucket: cand.bucket,
          bucketLabel: cand.bucketLabel,
          lbc: cand.lbc || 0,
          prevBoard: cand.prevBoard || 0,
          boardStyle: cand.boardStyle || '',
          firstSealTime: cand.firstSealTime || '',
          lastSealTime: cand.lastSealTime || '',
          openCount: cand.openCount,
          industryRaw: cand.industryRaw || '未分类',
          isZt: Boolean(cand.isZt),
          isZb: Boolean(cand.isZb),
          isDt: Boolean(cand.isDt),
          ret5dPct: priceInM?.ret5dPct ?? null,
          ret6dPct: priceInM?.ret6dPct ?? null,
          ret10dPct: priceInM?.ret10dPct ?? null,
          ret20dPct: priceInM?.ret20dPct ?? null,
          turnoverPctile60d: priceInM?.turnoverPctile60d ?? null,
          dailyAuth,
          intradayDate: intraRes.tradeDate,
          intradaySource: intraRes.source,
          intraday,
        };
      } catch {
        // non-fatal per stock
      }
    }
  });
  await Promise.all(workers);

  return {
    dynamicCoreStocks: results.filter(Boolean),
    klinesByCode,
  };
}

/**
 * 汇总同日已有个股成交额映射（键为 6 位代码，值为亿元），供 fetchLhbSeatSummary 执行 1.05x 成交额熔断校验。
 */
function buildLhbDailyAmountByCode({
  actualTradeDate,
  limitPools = null,
  watchStocks = [],
  trendHbSnap = null,
  extraDailyAmountByCode = null,
} = {}) {
  const out = {};
  const put = (rawCode, rawAmountYi) => {
    const m = String(rawCode || '').trim().match(/(\d{6})/);
    const amt = Number(rawAmountYi);
    if (m && Number.isFinite(amt) && amt > 0) {
      out[m[1]] = round2(amt);
    }
  };

  if (limitPools && limitPools.ok && (!actualTradeDate || !limitPools.actualDate || limitPools.actualDate === actualTradeDate)) {
    if (limitPools._dailyAmountByCode && typeof limitPools._dailyAmountByCode === 'object') {
      for (const [k, v] of Object.entries(limitPools._dailyAmountByCode)) put(k, v);
    }
    for (const s of [...(limitPools.ztStocks || []), ...(limitPools.dtStocks || []), ...(limitPools.zbSample || [])]) {
      put(s?.code, s?.amountYi);
    }
  }

  if (trendHbSnap && trendHbSnap.ok && (!actualTradeDate || trendHbSnap.tradeDate === actualTradeDate) && trendHbSnap.buckets) {
    const bucketLists = [
      ...(trendHbSnap.buckets.bucketA_ma5Trend || []),
      ...(trendHbSnap.buckets.bucketB_breakRebound || []),
      ...(trendHbSnap.buckets.bucketC_capacityNewHigh || []),
    ];
    for (const item of bucketLists) {
      put(item?.code, item?.amountYi);
    }
  }

  for (const w of watchStocks || []) {
    if (!w || typeof w !== 'object') continue;
    const d = w.dailyAuth?.date;
    if (actualTradeDate && d && d !== actualTradeDate) continue;
    put(w.code || w.fullCode, w.dailyAuth?.amountYi);
  }

  if (extraDailyAmountByCode instanceof Map) {
    for (const [k, v] of extraDailyAmountByCode.entries()) put(k, v);
  } else if (extraDailyAmountByCode && typeof extraDailyAmountByCode === 'object') {
    for (const [k, v] of Object.entries(extraDailyAmountByCode)) put(k, v);
  }

  return out;
}

/**
 * 聚合完整的「日度真实分钟级行情 + 全市场情绪 + 观察池个股 + 隔夜美股」硬数据包
 */
async function fetchDailyMarketPacket(options = {}) {
  const fetchedAt = nowOffsetISO();
  const pinnedWorkspaceId = options?.workspaceId
    ? path.resolve(String(options.workspaceId).trim())
    : path.resolve(getActiveProjectRootReadOnly());
  const pinnedPacketsDir = options?.packetsDir
    ? path.resolve(String(options.packetsDir).trim())
    : resolveWorkspacePacketsDir(pinnedWorkspaceId);
  const explicitArray = Array.isArray(options.watchStocks);
  const explicitEmpty = explicitArray && options.watchStocks.length === 0;
  // 严格区分：显式空数组跳过个股采集；未指定时仅当明确要求 demo 模式才使用示例池，绝不私自注入作者固定个股！
  const watchInput = explicitArray
    ? [...options.watchStocks]
    : options.useDemoDefaults
    ? [...DEFAULT_WATCH_STOCKS]
    : [];

  // 先按主指数分时和日线确定记录日期。
  const indexResults = await Promise.all(
    DEFAULT_INDICES.map(async (idx) => {
      const [dailyRes, intraRes] = await Promise.all([
        fetchDailyKlines(idx.code, 6),
        fetchIntradaySeries(idx.secid, idx.code),
      ]);
      const latestK = dailyRes.klines[dailyRes.klines.length - 1] || null;
      const prevK = dailyRes.klines.length >= 2 ? dailyRes.klines[dailyRes.klines.length - 2] : null;
      const snap = dailyRes.snapshot;

      // 严格遵守口径：开/高/低/收以日K/权威快照为准
      const dailyAuth = {
        date: latestK?.date || intraRes.tradeDate,
        prevDate: prevK?.date || null,
        open: latestK?.open ?? snap?.open ?? null,
        high: latestK?.high ?? snap?.high ?? null,
        low: latestK?.low ?? snap?.low ?? null,
        close: latestK?.close ?? snap?.close ?? null,
        preClose: prevK?.close ?? snap?.preClose ?? intraRes.preClose ?? null,
        pct:
          latestK && prevK && prevK.close > 0
            ? round2(((latestK.close - prevK.close) / prevK.close) * 100)
            : snap?.pct ?? null,
        amountYi: snap?.amountYi ?? intraRes.todayAmtYiFromMin ?? (latestK?.amountWan ? round2(latestK.amountWan / 10000) : null),
        prevAmountYi: intraRes.prevDayAmtYi ?? (prevK?.amountWan ? round2(prevK.amountWan / 10000) : null),
      };

      const intraday = analyzeIntradayStructure(intraRes.bars, dailyAuth);
      return {
        code: idx.code,
        secid: idx.secid,
        name: idx.name,
        dailyAuth,
        intradayDate: intraRes.tradeDate,
        intradaySource: intraRes.source,
        dailySource: dailyRes.source,
        intraday,
      };
    })
  );

  // 确定真实交易日与上一交易日（以主指数分时/日K权威日期为准，严防串日）
  const shIdx = indexResults.find((x) => x.code === 'sh000001');
  const szIdx = indexResults.find((x) => x.code === 'sz399001');
  const actualTradeDate = shIdx?.intradayDate || shIdx?.dailyAuth?.date || fetchedAt.slice(0, 10);
  const prevTradeDate = shIdx?.dailyAuth?.prevDate || null;
  const requestedDate = options.date || actualTradeDate;
  const dateMismatchWarning =
    requestedDate !== actualTradeDate
      ? `注意：公开 1 分钟实时分时接口仅提供最近已收盘交易日（${actualTradeDate}），与所选日期（${requestedDate}）不同；已按实际交易日 ${actualTradeDate} 标定，绝不混用不同日期数据。`
      : null;

  const queryYYYYMMDD = actualTradeDate.replaceAll('-', '');
  // 并发拉取：涨跌停三池 + 严格对齐隔夜美股(含费半) + ETF宽基 + 赚钱效应 + 趋势高标 + DR001 + 央行逆回购 + 宏观日历 + 行业连续资金流 + 全市场两融
  const [
    liveBreadth,
    limitPools,
    usStrict,
    etfDashSnap,
    profitEffectSnap,
    trendHbSnap,
    dr001Result,
    pbcOmoSummary,
    macroCalendar,
    industryFlows,
    marginSummary,
  ] = await Promise.all([
    fetchMarketBreadth(actualTradeDate),
    fetchLimitPools(queryYYYYMMDD),
    fetchStrictUSPriorClose(actualTradeDate).catch(() => null),
    (async () => {
      try {
        const { fetchEtfFlowDashboard } = require('./etf-flow-engine.cjs');
        return await fetchEtfFlowDashboard({ forceRefresh: false, workspaceId: pinnedWorkspaceId });
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const { fetchProfitEffectMatrix } = require('./profit-effect-engine.cjs');
        return await fetchProfitEffectMatrix({ forceRefresh: false });
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const { fetchTrendHighBoards } = require('./profit-effect-engine.cjs');
        return await fetchTrendHighBoards(null, { forceRefresh: false });
      } catch {
        return null;
      }
    })(),
    fetchDR001(actualTradeDate).catch((e) => ({ ok: false, reason: e.message })),
    fetchPbcOmo(actualTradeDate).catch((e) => ({ ok: false, reason: e.message })),
    fetchMacroCalendar(actualTradeDate).catch((e) => ({ ok: false, items: [], reason: e.message })),
    fetchIndustryFlowsAndUpstream(actualTradeDate).catch((e) => ({ ok: false, reason: e.message })),
    fetchMarketMargin(actualTradeDate).catch((e) => ({ ok: false, pendingDisclosure: true, reason: e.message })),
  ]);
  const usOvernight = usStrict && usStrict.ok ? usStrict : await fetchUSOvernight(actualTradeDate);

  // 2. 合并用户观察股 + 当日最高连板前 3 龙头（若调用方显式传空观察池，则跳过个股采集）
  const watchMap = new Map();
  if (!explicitEmpty) {
    for (const rawCode of watchInput) {
      const norm = normalizeStockCode(rawCode);
      if (norm) watchMap.set(norm.num, { ...norm, role: '观察池核心股' });
    }
    if (options.includeLimitLeaders !== false && watchInput.length > 0) {
      for (const leader of limitPools.topLeaders || []) {
        const norm = normalizeStockCode(leader.code);
        if (norm && !watchMap.has(norm.num)) {
          watchMap.set(norm.num, { ...norm, role: `当日连板龙头(${leader.stat}·${leader.industry})` });
        }
      }
    }
  }

  const stockList = [...watchMap.values()].slice(0, 12);
  const [watchStocks, stockMargins, prevPoolContinuation] = await Promise.all([
    Promise.all(
      stockList.map(async (st) => {
        const [dailyRes, intraRes] = await Promise.all([
          fetchDailyKlines(st.code, 5),
          fetchIntradaySeries(st.secid, st.code),
        ]);
        const latestK = dailyRes.klines[dailyRes.klines.length - 1] || null;
        const prevK = dailyRes.klines.length >= 2 ? dailyRes.klines[dailyRes.klines.length - 2] : null;
        const snap = dailyRes.snapshot;
        const dailyAuth = {
          date: latestK?.date || intraRes.tradeDate,
          open: latestK?.open ?? snap?.open ?? null,
          high: latestK?.high ?? snap?.high ?? null,
          low: latestK?.low ?? snap?.low ?? null,
          close: latestK?.close ?? snap?.close ?? null,
          preClose: prevK?.close ?? snap?.preClose ?? intraRes.preClose ?? null,
          pct:
            latestK && prevK && prevK.close > 0
              ? round2(((latestK.close - prevK.close) / prevK.close) * 100)
              : snap?.pct ?? null,
          amountYi: snap?.amountYi ?? (latestK?.amountWan ? round2(latestK.amountWan / 10000) : null),
          turnoverPct: snap?.turnover ?? null,
        };
        const intraday = analyzeIntradayStructure(intraRes.bars, dailyAuth);
        return {
          code: st.num,
          fullCode: st.code,
          name: snap?.name || intraRes.name || st.num,
          role: st.role,
          dailyAuth,
          intradayDate: intraRes.tradeDate,
          intradaySource: intraRes.source,
          intraday,
        };
      })
    ),
    stockList.length
      ? fetchStockMargins(actualTradeDate, stockList.map((s) => s.num)).catch((e) => ({
          ok: false,
          pendingDisclosure: true,
          items: [],
          reason: e.message,
        }))
      : Promise.resolve({ ok: false, pendingDisclosure: false, items: [], reason: '无观察股列表' }),
    prevTradeDate
      ? fetchPrevPoolContinuation(actualTradeDate, prevTradeDate, limitPools, {
          fetchTopicPoolAll,
          fetchCnBatchQuotes,
          packetsDir: pinnedPacketsDir,
          workspaceId: pinnedWorkspaceId,
        }).catch((e) => ({ ok: false, reason: e.message }))
      : Promise.resolve({ ok: false, reason: '未解析出上一交易日' }),
  ]);

  // 2.35 启动当日龙虎榜采集（携带同日三池/观察股/趋势高标个股成交额供 1.05x 熔断核验，并与后续动态核心池并发执行）
  const lhbDailyAmountByCode = buildLhbDailyAmountByCode({
    actualTradeDate,
    limitPools,
    watchStocks,
    trendHbSnap,
    extraDailyAmountByCode: options.dailyAmountByCode || null,
  });
  const fetchLhbImpl = typeof options.fetchLhbSeatSummary === 'function' ? options.fetchLhbSeatSummary : fetchLhbSeatSummary;
  const lhbSummaryPromise = Promise.resolve()
    .then(() => fetchLhbImpl(actualTradeDate, { dailyAmountByCode: lhbDailyAmountByCode }))
    .catch((e) => ({ ok: false, pendingDisclosure: true, reason: e.message }));

  // 2.4 先行校验并构造四模式赚钱效应与非连板趋势高标摘要（供动态核心池挑选与五级角色状态机零 TDZ 直接消费）
  const subSnapIngestedAt = nowOffsetISO();
  const subSnapIngestedMs = Date.parse(subSnapIngestedAt);
  const isStrictValidDate = (dStr) => {
    const m = String(dStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return false;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const day = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, day));
    return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === day;
  };
  // 严格校验子快照：必须具备合法格里高利历显式交易日且与复盘日一致，且 observedAt <= ingestedAt，绝不用复盘日补填缺日期/坏日期快照
  const isSnapTimeValid = (snap, maxIngestedMs = subSnapIngestedMs) => {
    const obsMs = snap?.fetchedAt ? Date.parse(snap.fetchedAt) : Number.NaN;
    if (!Number.isFinite(obsMs) || obsMs > maxIngestedMs) return false;
    if (!snap?.tradeDate || !isStrictValidDate(snap.tradeDate) || snap.tradeDate !== actualTradeDate) return false;
    return true;
  };

  const profitEffectSummary =
    profitEffectSnap && profitEffectSnap.ok && isSnapTimeValid(profitEffectSnap)
      ? {
          available: true,
          tradeDate: profitEffectSnap.tradeDate,
          observedAt: profitEffectSnap.fetchedAt,
          ingestedAt: subSnapIngestedAt,
          dataStatus: profitEffectSnap.dataStatus,
          beforeChampionUnlock: Boolean(profitEffectSnap.beforeChampionUnlock),
          championModeId: profitEffectSnap.championModeId || null,
          championLabel: profitEffectSnap.championLabel || '',
          verdictText: profitEffectSnap.verdictText || '',
          modes: (profitEffectSnap.modes || []).map((m) => ({
            id: m.id,
            label: m.label,
            n: m.n,
            medianPct: m.medianPct,
            winRatePct: m.winRatePct,
            sampleSufficient: m.sampleSufficient,
          })),
          championTopThemes: (profitEffectSnap.championTopThemes || []).slice(0, 5),
        }
      : { available: false, reason: '四模式赚钱效应快照缺失交易日、与复盘日不一致或时点未通过核验' };

  const trendHighBoardsSummary =
    trendHbSnap && trendHbSnap.ok && isSnapTimeValid(trendHbSnap)
      ? {
          available: true,
          tradeDate: trendHbSnap.tradeDate,
          observedAt: trendHbSnap.fetchedAt,
          ingestedAt: subSnapIngestedAt,
          dataStatus: trendHbSnap.dataStatus,
          spaceHeight: trendHbSnap.spaceHeight || null,
          counts: trendHbSnap.counts || {},
          bucketA: (trendHbSnap.buckets?.bucketA_ma5Trend || []).slice(0, 5).map((x) => `${x.name}(${x.code},20D+${x.gain20dPct}%,乖离${x.ma5BiasPct}%)`),
          bucketB: (trendHbSnap.buckets?.bucketB_breakRebound || []).slice(0, 5).map((x) => `${x.name}(${x.code},${x.prevZtStat || '断板反包'})`),
          bucketC: (trendHbSnap.buckets?.bucketC_capacityNewHigh || []).slice(0, 5).map((x) => `${x.name}(${x.code},额${x.amountYi}亿)`),
        }
      : { available: false, reason: '非连板趋势高标快照缺失交易日、与复盘日不一致或时点未通过核验' };

  // 2.5 Wave 2 (P1-1)：有界扩容动态核心池（上限 16 只补采 1m 分时）+ 东财细分概念日级缓存 + 催化池懒加载 + 五级角色状态机
  let dynamicCoreStocks = [];
  let dynamicCoreMeta = {
    count: 0,
    maxAllowed: 16,
    counts: { total: 0, highestBoard: 0, capacityLeader: 0, elastic20cm: 0, negativeFeedback: 0, maxAllowed: 16 },
  };
  let conceptMap = new Map();
  const dynamicKlinesByCode = new Map();

  if (options.includeDynamicCore !== false && limitPools?.ok) {
    const dynSelection = selectDynamicCoreStockCandidates({
      limitPools,
      prevPoolContinuation,
      watchStocks,
      trendHighBoardsSummary,
      excludeCodes: watchStocks.map((w) => w.code),
      maxCount: 16,
    });
    dynamicCoreMeta = {
      count: dynSelection.candidates.length,
      maxAllowed: 16,
      counts: dynSelection.counts,
    };

    const conceptCodesPriority = [
      ...dynSelection.candidates.map((c) => c.code),
      ...(limitPools.ztStocks || []).slice(0, 20).map((s) => s.code),
      ...(limitPools.zbSample || []).slice(0, 8).map((s) => s.code),
      ...(limitPools.dtStocks || []).slice(0, 8).map((s) => s.code),
      ...watchStocks.map((w) => w.code),
    ];

    const [dynBundle, fetchedConceptMap] = await Promise.all([
      options.skipDynamicCoreFetch
        ? Promise.resolve({ dynamicCoreStocks: [], klinesByCode: new Map() })
        : fetchDynamicCoreStocksBundle(dynSelection.candidates, { concurrency: 3 }),
      options.includeConceptEnrichment !== false
        ? fetchStockConceptsWithDailyCache(conceptCodesPriority, {
            tradeDate: actualTradeDate,
            packetsDir: pinnedPacketsDir,
            maxFetch: 24,
            concurrency: 3,
          }).catch(() => new Map())
        : Promise.resolve(new Map()),
    ]);

    dynamicCoreStocks = dynBundle.dynamicCoreStocks;
    dynamicCoreMeta.count = dynamicCoreStocks.length;
    for (const [k, v] of dynBundle.klinesByCode.entries()) dynamicKlinesByCode.set(k, v);
    conceptMap = fetchedConceptMap;
  }

  // 安全懒加载当日催化池（如尚未落盘或调用失败无损降级）
  const catalystRes =
    options.includeCatalystPool !== false
      ? await loadOrBuildCatalystPoolSafe(actualTradeDate, {
          catalystPool: options.catalystPool || null,
          packetsDir: pinnedPacketsDir,
          workspaceId: pinnedWorkspaceId,
          skipCatalystBuild: !limitPools?.ok,
          skipCatalystNetwork: !limitPools?.ok || Boolean(options.skipCatalystNetwork),
        })
      : { pool: null, reason: '已显式跳过催化池加载' };
  const catalystPoolSummary = buildLightweightCatalystPoolSummary(catalystRes.pool, actualTradeDate, catalystRes.reason);

  // 运行五级角色状态机 + 三源概念聚类 + 看A做B物理隔离 + 预期计入水位
  let reviewRoleSummary = null;
  try {
    const draftForRole = {
      actualTradeDate,
      requestedDate,
      marketSummary: { breadth: liveBreadth },
      indices: indexResults,
      limitPools,
      watchStocks,
      dynamicCoreStocks,
      industryFlows,
      prevPoolContinuation,
      trendHighBoardsSummary,
    };
    reviewRoleSummary = await analyzeMarketReviewRoles({
      packet: draftForRole,
      catalystPool: catalystRes.pool,
      conceptMap,
      klinesByCode: dynamicKlinesByCode,
      announcementsByCode: options.announcementsByCode || null,
      useSemanticEmbedding: options.useSemanticEmbedding !== false && Boolean(catalystRes.pool),
    });
    if (limitPools?.ok && reviewRoleSummary) {
      applyAlignedThemesToLimitPools(limitPools, reviewRoleSummary);
    }
    if (reviewRoleSummary?.stocksByCode) {
      const enrichCore = (item) => {
        const hit = item?.code ? reviewRoleSummary.stocksByCode[item.code] : null;
        if (!hit) return item;
        return {
          ...item,
          theme: hit.theme,
          industryRaw: hit.industryRaw,
          concepts: hit.concepts,
          currentRole: hit.currentRole,
          seatIsolation: hit.seatIsolation,
        };
      };
      dynamicCoreStocks = dynamicCoreStocks.map(enrichCore);
    }
  } catch {
    reviewRoleSummary = null;
  }

  // 所有并行采集结束后重读同日存档，直到原子写入之间不再让出事件循环。
  const savedPacket = loadArchivedMarketPacket(actualTradeDate, { packetsDir: pinnedPacketsDir });
  const breadth = selectPacketBreadth(liveBreadth, savedPacket, actualTradeDate);
  // 计算两市较前一日放缩量（权威日K成交额对照）
  const twoMarketAmtYi =
    breadth.totalTwoMarketYi ??
    (shIdx?.dailyAuth?.date === actualTradeDate && szIdx?.dailyAuth?.date === actualTradeDate &&
      shIdx.dailyAuth.amountYi != null && szIdx.dailyAuth.amountYi != null
      ? round2(shIdx.dailyAuth.amountYi + szIdx.dailyAuth.amountYi)
      : null);
  const prevTwoMarketAmtYi =
    shIdx?.dailyAuth?.prevAmountYi && szIdx?.dailyAuth?.prevAmountYi
      ? round2(shIdx.dailyAuth.prevAmountYi + szIdx.dailyAuth.prevAmountYi)
      : null;
  const volDeltaYi = twoMarketAmtYi !== null && prevTwoMarketAmtYi !== null ? round2(twoMarketAmtYi - prevTwoMarketAmtYi) : null;
  const volDeltaPct =
    volDeltaYi !== null && prevTwoMarketAmtYi > 0 ? round2((volDeltaYi / prevTwoMarketAmtYi) * 100) : null;

  // 3. 自动构造符合 核验复盘.cjs 规范的结构化 EvidenceRecord（缺项诚实标 missing: null）
  const chainId = `LIVE-${actualTradeDate.replaceAll('-', '')}`;
  const facts = [];
  let eSeq = 1;
  const addObserved = (metric, value, unit, scope, source, extra = {}) => {
    if (!Number.isFinite(value)) return null;
    const id = `E${String(eSeq++).padStart(2, '0')}`;
    facts.push({
      id,
      metric,
      date: actualTradeDate,
      kind: 'same_day',
      state: 'observed',
      value,
      unit,
      scope,
      source,
      chain: chainId,
      available_at: fetchedAt,
      ...extra,
    });
    return id;
  };
  const addMissing = (metric, reason, extra = {}) => {
    const id = `E${String(eSeq++).padStart(2, '0')}`;
    facts.push({
      id,
      metric,
      date: actualTradeDate,
      kind: 'same_day',
      state: 'missing',
      value: null,
      reason,
      ...extra,
    });
    return id;
  };

  const shPctId = addObserved('上证指数涨跌幅', shIdx?.dailyAuth?.pct, '%', '上证指数日K权威收盘', 'Tencent fqkline + EastMoney trends2');
  const cybIdx = indexResults.find((x) => x.code === 'sz399006');
  const cybPctId = addObserved('创业板指涨跌幅', cybIdx?.dailyAuth?.pct, '%', '创业板指日K权威收盘', 'Tencent fqkline + EastMoney trends2');
  const kcIdx = indexResults.find((x) => x.code === 'sh000688');
  addObserved('科创50涨跌幅', kcIdx?.dailyAuth?.pct, '%', '科创50日K权威收盘', 'Tencent fqkline + EastMoney trends2');
  const sz50Idx = indexResults.find((x) => x.code === 'sh000016');
  addObserved('上证50涨跌幅', sz50Idx?.dailyAuth?.pct, '%', '上证50日K权威收盘', 'Tencent fqkline + EastMoney trends2');

  if (cybPctId && shPctId && Number.isFinite(cybIdx?.dailyAuth?.pct) && Number.isFinite(shIdx?.dailyAuth?.pct)) {
    addObserved(
      '创业板相对上证超额点差',
      round2(cybIdx.dailyAuth.pct - shIdx.dailyAuth.pct),
      '百分点',
      '同日成长vs大盘强弱剪刀差',
      '由 E02 − E01 复算',
      { subtract_pp: [cybPctId, shPctId] }
    );
  }

  const turnoverBasis = breadth?.turnoverBasis || TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B;
  addObserved(
    '沪深两市总成交额',
    twoMarketAmtYi,
    '亿元',
    '沪深交易所指数口径（含B股，上证+深证全天成交）',
    'EastMoney push2 + Tencent 日K',
    { turnoverBasis }
  );
  if (breadth.ok) {
    addObserved('全市场红盘率', breadth.redRatePct, '%', `全市场${breadth.total}只（涨${breadth.up}/跌${breadth.down}）`, breadth.source,
      breadth.fromArchive ? { available_at: breadth.archiveFetchedAt || fetchedAt } : {});
  } else {
    addMissing('全市场红盘率', breadth.error);
  }
  if (limitPools.ok) {
    addObserved('非ST涨停家数', limitPools.ztCount, '家', '东财涨停池全量', limitPools.source);
    addObserved('跌停家数', limitPools.dtCount, '家', '东财跌停池全量', limitPools.source);
    addObserved('封板率', limitPools.sealRatePct, '%', `涨停${limitPools.ztCount}/(涨停+炸板${limitPools.zbCount})`, limitPools.source);
    addObserved('最高连板高度', limitPools.maxBoard, '板', '东财连板梯队最高高度', limitPools.source);
  }

  // 附加机构级 ETF 资金与短线四模式/趋势高标可追溯证据（真实观测/入库时间戳、严格交易日对齐、available_at<=cutoff 门禁）
  const etfIngestedAt = nowOffsetISO();
  const etfObservedAtRaw = etfDashSnap?.fetchedAt || null;
  const etfObservedMs = etfObservedAtRaw ? Date.parse(etfObservedAtRaw) : Number.NaN;
  const etfIngestedMs = Date.parse(etfIngestedAt);
  const etfTimeValid = Number.isFinite(etfObservedMs) && etfObservedMs <= etfIngestedMs;
  const etfHasExplicitTradeDate = Boolean(etfDashSnap?.tradeDate && /^\d{4}-\d{2}-\d{2}$/.test(String(etfDashSnap.tradeDate)));
  const etfTradeDateMatch = Boolean(
    etfDashSnap &&
      etfDashSnap.ok &&
      etfDashSnap.dataStatus !== 'degraded' &&
      (etfDashSnap.core20CoveredCount || 0) > 0 &&
      etfHasExplicitTradeDate &&
      etfDashSnap.tradeDate === actualTradeDate &&
      etfTimeValid
  );
  const etfInvalidReason = !etfDashSnap || !etfDashSnap.ok
    ? 'ETF 快照暂未就绪或上游异常'
    : etfDashSnap.dataStatus === 'degraded'
    ? 'ETF 上游行情处于降级状态，不纳入当日有效观测'
    : (etfDashSnap.core20CoveredCount || 0) === 0
    ? '20大核心宽基 ETF 实时覆盖为 0/20，暂缺有效观测'
    : !etfHasExplicitTradeDate
    ? 'ETF 快照缺少显式交易日（tradeDate），已拒收并登记缺口防串日'
    : etfDashSnap.tradeDate !== actualTradeDate
    ? `ETF 观测交易日（${etfDashSnap.tradeDate}）与复盘日（${actualTradeDate}）不一致，已拦截防串日`
    : !etfTimeValid
    ? `ETF 观测时间（${etfObservedAtRaw || '缺失'}）晚于数据包截止时间（${etfIngestedAt}），已拦截防未来证据`
    : null;

  const etfCompleteness =
    !etfTradeDateMatch
      ? 'missing'
      : (etfDashSnap.core20CoveredCount || 0) >= 20
      ? 'complete'
      : (etfDashSnap.core20CoveredCount || 0) >= 8
      ? 'partial'
      : 'insufficient';

  const etfFlowSummary = etfTradeDateMatch
    ? {
        available: true,
        tradeDate: etfDashSnap.tradeDate,
        observedAt: etfObservedAtRaw,
        ingestedAt: etfIngestedAt,
        dataStatus: etfDashSnap.dataStatus,
        universeVersion: etfDashSnap.universeVersion || 'core20-v2+top160-active',
        disclosureBanner: etfDashSnap.disclosureBanner,
        core20CoveredCount: etfDashSnap.core20CoveredCount ?? 0,
        core20TotalAmtYi: etfDashSnap.core20TotalAmtYi ?? null,
        pacingRatioVs20d: etfDashSnap.intraday?.pacingRatioVs20d ?? null,
        broadSupportSignal: etfDashSnap.broadSupportSignal || null,
        officialLatestDate: etfDashSnap.officialLatestDate || null,
        hasConfirmedPrimary: (etfDashSnap.categorySummary || []).some((c) => c && c.officialConfirmedYi != null),
        quality: {
          basis: 'secondary_market_estimate',
          freshness: etfDashSnap.dataStatus || 'delayed',
          completeness: etfCompleteness,
        },
        categorySummary: (etfDashSnap.categorySummary || []).map((c) => ({
          id: c.id,
          label: c.label,
          count: c.count,
          amountYi: c.amountYi,
          mainNetYi: c.mainNetYi,
          officialTradeDate: c.officialTradeDate,
          officialNetFlowYi: c.officialNetFlowYi,
          officialConfirmedYi: c.officialConfirmedYi,
          officialDerivedYi: c.officialDerivedYi,
          officialCoverageCount: c.officialCoverageCount,
          isPartialSubset: c.isPartialSubset,
        })),
      }
    : {
        available: false,
        status: 'degraded_or_mismatched',
        tradeDate: etfDashSnap?.tradeDate || null,
        observedAt: etfObservedAtRaw,
        ingestedAt: etfIngestedAt,
        hasConfirmedPrimary: false,
        reason: etfInvalidReason || 'ETF 快照暂未就绪或上游降级',
      };

  if (etfTradeDateMatch && etfFlowSummary.core20TotalAmtYi != null) {
    addObserved(
      '20大核心宽基ETF当日成交额',
      etfFlowSummary.core20TotalAmtYi,
      '亿元',
      `覆盖 ${etfFlowSummary.core20CoveredCount}/20 只核心宽基 ETF（二级市场成交，非一级申赎）`,
      'EastMoney ulist/trends2',
      {
        available_at: etfFlowSummary.observedAt,
        tradeDate: etfFlowSummary.tradeDate,
        observedAt: etfFlowSummary.observedAt,
        ingestedAt: etfFlowSummary.ingestedAt,
        universeVersion: etfFlowSummary.universeVersion,
        coverage: `${etfFlowSummary.core20CoveredCount}/20`,
        quality: etfFlowSummary.quality,
      }
    );
  } else {
    addMissing('20大核心宽基ETF当日成交额', etfInvalidReason || 'ETF 实时行情降级，未能采集 20 大核心宽基成交额');
  }

  // 按真实采集结果登记资金/龙虎榜/两融/ETF官方份额证据（已获取则 observed，未披露则标记 pendingDisclosure 待自动回填）
  const pendingBackfillSlots = [];
  const dr001Summary = originalDr001Observation(dr001Result, actualTradeDate);

  if (dr001Summary?.ok && Number.isFinite(dr001Summary?.dr001?.weightedRatePct)) {
    addObserved('DR001加权利率', dr001Summary.dr001.weightedRatePct, '%', '银行间存款类机构质押式回购1天加权利率', dr001Summary.source, {
      available_at: dr001Summary.observedAt || fetchedAt,
    });
  } else {
    addMissing('DR001加权利率', dr001Summary?.reason || '银行间 DR001 暂未披露，待盘后 17:45 自动回填', {
      pendingDisclosure: true,
      expectedWindow: 'T日 17:45',
    });
    pendingBackfillSlots.push('dr001');
  }

  if (pbcOmoSummary?.ok && Number.isFinite(pbcOmoSummary?.reverseRepoYi)) {
    addObserved('央行当日逆回购操作规模', pbcOmoSummary.reverseRepoYi, '亿元', `央行${pbcOmoSummary.tenorDays || 7}天期逆回购操作`, pbcOmoSummary.source, {
      available_at: pbcOmoSummary.observedAt || fetchedAt,
    });
    if (Number.isFinite(pbcOmoSummary?.netInjectionYi)) {
      addObserved(
        '央行当日逆回购净投放',
        pbcOmoSummary.netInjectionYi,
        '亿元',
        pbcOmoSummary.maturityDerivedFrom ? `投放减${pbcOmoSummary.maturityDerivedFrom}` : '央行公告当日净投放',
        pbcOmoSummary.source,
        { available_at: pbcOmoSummary.observedAt || fetchedAt }
      );
    }
  } else {
    addMissing('央行当日逆回购规模与净投放', pbcOmoSummary?.reason || '未能从央行官网取得当日公开市场业务公告', {
      pendingDisclosure: Boolean(pbcOmoSummary?.pendingDisclosure),
      expectedWindow: 'T日 17:45',
    });
    pendingBackfillSlots.push('pbcOmo');
  }

  const lhbSummary = await lhbSummaryPromise;
  if (lhbSummary?.ok && Number.isFinite(lhbSummary?.institution?.netTotalYi)) {
    addObserved('龙虎榜机构席位净买入总额', lhbSummary.institution.netTotalYi, '亿元', `龙虎榜机构覆盖${lhbSummary.institution.stockCount}只`, lhbSummary.source, {
      available_at: lhbSummary.observedAt || fetchedAt,
    });
  } else {
    addMissing('龙虎榜游资/机构席位净额明细', lhbSummary?.reason || '当日龙虎榜通常 16:30–17:30 披露，已加入盘后 17:45 自动回填队列', {
      pendingDisclosure: true,
      expectedWindow: 'T日 17:45',
    });
    pendingBackfillSlots.push('lhb');
  }

  if (marginSummary?.ok && Number.isFinite(marginSummary?.rzrqyeYi)) {
    addObserved('全市场两融余额', marginSummary.rzrqyeYi, '亿元', '沪深北全市场融资融券余额', marginSummary.source, {
      available_at: marginSummary.observedAt || fetchedAt,
    });
    if (Number.isFinite(marginSummary?.rzjmeYi)) {
      addObserved('全市场融资净买入', marginSummary.rzjmeYi, '亿元', '全市场当日融资买入减偿还', marginSummary.source, {
        available_at: marginSummary.observedAt || fetchedAt,
      });
    }
  } else {
    addMissing('全市场两融余额及融资净买入', marginSummary?.reason || '两融数据通常于次一交易日早间 08:30–09:15 披露，已加入次日白天自动回填队列', {
      pendingDisclosure: true,
      expectedWindow: 'T+1日 09:20',
    });
    pendingBackfillSlots.push('marginMarket');
  }

  if (stockList.length > 0 && (!stockMargins?.ok || !stockMargins.items?.length)) {
    pendingBackfillSlots.push('marginStocks');
  }

  if (!etfFlowSummary?.hasConfirmedPrimary && etfFlowSummary?.officialLatestDate !== actualTradeDate) {
    addMissing('宽基与科技ETF官方一级份额变动', '沪深交易所 ETF 官方份额通常晚间 20:00 至次早 09:00 披露，已加入次日白天自动回填队列', {
      pendingDisclosure: true,
      expectedWindow: 'T+1日 09:20',
    });
    pendingBackfillSlots.push('etfOfficialShares');
  }

  const existingLateBackfills = savedPacket?.lateBackfills;

  // cutoff 使用全部并发子源完成后的真实截止时间，保证每条事实 available_at <= cutoff
  const completedAt = nowOffsetISO();
  const evidenceRecord = {
    review_date: actualTradeDate,
    mode: 'daily',
    cutoff: completedAt,
    facts,
  };
  const evidenceCheck = checkEvidenceRecord(evidenceRecord);

  const packet = {
    workspaceId: pinnedWorkspaceId,
    fetchedAt: completedAt,
    startedAt: fetchedAt,
    requestedDate,
    actualTradeDate,
    prevTradeDate,
    dateMismatchWarning,
    totalIntradayBars:
      indexResults.reduce((s, x) => s + (x.intraday?.barCount || 0), 0) +
      watchStocks.reduce((s, x) => s + (x.intraday?.barCount || 0), 0) +
      dynamicCoreStocks.reduce((s, x) => s + (x.intraday?.barCount || 0), 0),
    marketSummary: {
      twoMarketAmtYi,
      prevTwoMarketAmtYi,
      volDeltaYi,
      volDeltaPct,
      turnoverBasis,
      breadth,
    },
    indices: indexResults,
    limitPools,
    watchStocks,
    dynamicCoreStocks,
    dynamicCoreMeta,
    catalystPoolSummary,
    reviewRoleSummary,
    usOvernight,
    etfFlowSummary,
    profitEffectSummary,
    trendHighBoardsSummary,
    dr001Summary,
    pbcOmoSummary,
    macroCalendar,
    industryFlows,
    lhbSummary,
    marginSummary,
    stockMargins,
    prevPoolContinuation,
    pendingBackfillSlots: [...new Set(pendingBackfillSlots)],
    lateBackfills: existingLateBackfills || {
      updatedAt: null,
      items: {},
      history: [],
    },
    evidenceRecord,
    evidenceCheck,
  };

  // 自动保存一份本地抓数存档，确保事后可100%复核（按入口固定工作区隔离保存）
  try {
    atomicWriteFileSync(
      path.join(pinnedPacketsDir, `${actualTradeDate}_intraday_packet.json`),
      JSON.stringify(packet, null, 2),
      'utf8'
    );
  } catch {
    // non-fatal
  }

  return packet;
}

/**
 * 抓取单只 A 股标的的真实行情快照（最近 22 日前复权日K + MA5/MA20 + 乖离率 + 市值/PE）
 * 专供“工作模式二：标的研判 AI 一键解析”提供客观行情锚点，杜绝模型臆造股价与位置。
 */
async function fetchStockSnapshotForJudgment(rawCode) {
  const norm = normalizeStockCode(rawCode);
  if (!norm) return null;
  const res = await fetchDailyKlines(norm.code, 22);
  if (!res.klines || res.klines.length === 0) {
    return { ok: false, code: `${norm.num}.${norm.market}`, error: res.error || '未查到日K行情' };
  }
  const ks = res.klines;
  const latest = ks[ks.length - 1];
  const prev = ks.length >= 2 ? ks[ks.length - 2] : null;
  const snap = res.snapshot;

  const avgClose = (n) => {
    if (ks.length < n) return null;
    const slice = ks.slice(-n);
    return round2(slice.reduce((s, x) => s + x.close, 0) / n);
  };
  const ma5 = avgClose(5);
  const ma10 = avgClose(10);
  const ma20 = avgClose(20);
  const close = latest.close;
  const ma5BiasPct = ma5 && ma5 > 0 ? round2(((close - ma5) / ma5) * 100) : null;
  const ret5dPct = ks.length >= 6 && ks[ks.length - 6].close > 0 ? round2(((close - ks[ks.length - 6].close) / ks[ks.length - 6].close) * 100) : null;
  const ret20dPct = ks.length >= 21 && ks[ks.length - 21].close > 0 ? round2(((close - ks[ks.length - 21].close) / ks[ks.length - 21].close) * 100) : null;
  const high20d = round2(Math.max(...ks.map((x) => x.high)));
  const low20d = round2(Math.min(...ks.map((x) => x.low)));

  const totalCapCheck =
    snap?.totalCapYi != null ? normalizeSingleCapYi(snap.totalCapYi, close, norm.secid, 'tencent_qt_yi') : null;
  const floatCapCheck =
    snap?.floatCapYi != null
      ? normalizeSingleCapYi(snap.floatCapYi, close, norm.secid, 'tencent_qt_yi', {
          isFloat: true,
          refTotalCapYi: totalCapCheck?.capYi ?? null,
        })
      : null;
  const capUnitAudit =
    totalCapCheck || floatCapCheck
      ? {
          unitStatus: totalCapCheck?.unitStatus || floatCapCheck?.unitStatus || 'degraded_unverified',
          scaleApplied: totalCapCheck?.scaleApplied ?? floatCapCheck?.scaleApplied ?? null,
          sampleCount: 1,
          medianRatio: totalCapCheck?.anchorRatio ?? floatCapCheck?.anchorRatio ?? null,
          sampleChecks: [
            {
              code: norm.num,
              close,
              capYi: totalCapCheck?.capYi ?? floatCapCheck?.capYi ?? null,
              impliedSharesYi: totalCapCheck?.impliedSharesYi ?? floatCapCheck?.impliedSharesYi ?? null,
            },
          ],
          sourceTag: 'tencent-qt-judgment-snapshot',
          degradedReason:
            (totalCapCheck && totalCapCheck.unitStatus === 'degraded_unverified' && totalCapCheck.degradedReason) ||
            (floatCapCheck && floatCapCheck.unitStatus === 'degraded_unverified' && floatCapCheck.degradedReason) ||
            null,
        }
      : null;

  return {
    ok: true,
    fetchedAt: nowOffsetISO(),
    source: res.source,
    code: `${norm.num}.${norm.market}`,
    name: snap?.name || norm.num,
    tradeDate: latest.date,
    close,
    open: latest.open,
    high: latest.high,
    low: latest.low,
    pct: prev && prev.close > 0 ? round2(((close - prev.close) / prev.close) * 100) : snap?.pct ?? null,
    amountYi: snap?.amountYi ?? (latest.amountWan != null ? round2(latest.amountWan / 10000) : null),
    turnoverPct: snap?.turnover ?? null,
    totalCapYi: totalCapCheck ? totalCapCheck.capYi : null,
    floatCapYi: floatCapCheck ? floatCapCheck.capYi : null,
    capUnitAudit,
    peTtm: snap?.peTtm ?? null,
    pb: snap?.pb ?? null,
    ma5,
    ma10,
    ma20,
    aboveMa5: ma5 !== null ? close >= ma5 : null,
    ma5BiasPct,
    ret5dPct,
    ret20dPct,
    high20d,
    low20d,
  };
}

/**
 * 读取本地已归档的真实分钟数据包（用于可视化 HTML 研报自动内嵌 1 分钟分时图）
 */
function loadArchivedMarketPacket(tradeDate, options = {}) {
  if (!tradeDate || !/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return null;
  const dir = options?.packetsDir
    ? path.resolve(String(options.packetsDir).trim())
    : resolveWorkspacePacketsDir(options?.workspaceId || getActiveProjectRootReadOnly());
  const p = path.join(dir, `${tradeDate}_intraday_packet.json`);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  DEFAULT_WATCH_STOCKS,
  resolveWorkspacePacketsDir,
  fetchMarketBreadth,
  originalDr001Observation,
  fetchLimitPools,
  buildLhbDailyAmountByCode,
  fetchUSOvernight,
  fetchDailyMarketPacket,
  fetchStockSnapshotForJudgment,
  loadArchivedMarketPacket,
  normalizeStockCode,
  normalizeCnSymbolStrict,
  codeToSecid,
  toTencentSymbol,
  formatYYYYMMDD,
  prevWeekdayYYYYMMDD,
  fetchCnBatchQuotes,
  fetchTopicPoolAll,
  isSameTopicPoolSnapshot,
  fetchIntradaySeries,
  fetchDailyKlines,
  fetchKlinesByTimeframe,
  resolveKlineKlt,
  SUPPORTED_KLINE_TIMEFRAMES,
  deriveTradeDatesFromSignals,
  resolveTradeCalendarDates,
  clearTradeCalendarCache,
  fetchStockConceptsWithDailyCache,
  fetchDynamicCoreStocksBundle,
  loadOrBuildCatalystPoolSafe,
  buildLightweightCatalystPoolSummary,
};
