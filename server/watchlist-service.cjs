'use strict';

/**
 * 二级投研 · 跨市场实时盯盘看板服务（A股 + 美股 + 港股）
 * - 本地持久化自选股列表与中美联动观察组（watchlist.local.json，不改动三库 md）
 * - 单次批量拉取全部自选股与全球核心指数实时报价（价格、涨跌幅、成交额、成交量、换手率、量比、振幅、市值、PE）
 * - 并发抓取盘中 1 分钟分时走势 + 均价线(VWAP) + 分钟成交量柱（A股/美股/港股全支持）
 * - 提供单标详细弹窗的完整分时 + 22日K线数据
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fetchCrossMarketBenchmarks } = require('./stock-researcher.cjs');
const { getEditionInfo } = require('./edition.cjs');
const {
  getValidMarketKinds,
  getValidCurrencies,
  isUnsupportedAssetSecid,
  isCryptoSecid,
  cryptoPairFromSecid,
  fetchCryptoTickers,
  fetchCryptoKlines,
  inferMarketMetaFromSecid,
  getQuoteTimezoneForMarket,
  parseEastmoneyDateField,
  makeProvenance,
  buildWatchlistRowProvenance,
  buildCrossPairTimingWarning,
} = require('./global-markets.cjs');
const {
  routeCnQuotesBatch,
  routeCnIntraday,
  routeCnKlines,
  routeGlobalEquityQuotes,
} = require('./data-source-router.cjs');
const { fetchXueqiuSupplementQuotes, fetchXueqiuWatchlist } = require('./xueqiu-service.cjs');
const {
  fetchUsExtendedQuotesBatch,
  fetchUsExtendedQuoteDetail,
  pickBestExtendedQuote,
} = require('./us-extended-quote.cjs');

const { APP_ROOT, PATHS, getStateDir, hasThreeLibraries, workspaceStateFile } = require('./app-paths.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const { normalizeVolume } = require('./cn-volume-unit-contract.cjs');
const { fetchEastmoneyJson, fetchEastmoneyText, isEastmoneyUrl } = require('./eastmoney-rate-limiter.cjs');
const { getTradingPeriodEndDate } = require('./equity-session-calendar.cjs');
function getStorePath(options = {}) {
  const rawWs = options?.workspaceId ? String(options.workspaceId).trim() : '';
  if (!rawWs) {
    return workspaceStateFile('watchlist.local.json');
  }
  const targetResolved = path.resolve(rawWs);
  const activeResolved = path.resolve(PATHS.projectRoot);
  if (targetResolved.toLowerCase() === activeResolved.toLowerCase()) {
    return workspaceStateFile('watchlist.local.json');
  }
  const stateDir = getStateDir();
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(APP_ROOT, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
    ? defParent
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return path.join(stateDir, 'watchlist.local.json');
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portablePath = path.join(stateDir, `ws-sub-${portableHash}-watchlist.local.json`);
    if (fs.existsSync(portablePath)) return portablePath;
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyPath = path.join(stateDir, `ws-${legacyHash}-watchlist.local.json`);
    if (fs.existsSync(legacyPath)) return legacyPath;
    return portablePath;
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-watchlist.local.json`);
}
function getActiveWorkspaceRoot() {
  return path.resolve(PATHS.projectRoot);
}
const intradayCache = new LruTtlCache({ maxEntries: 200, defaultTtlMs: 30000 });

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

const DEFAULT_WATCHLIST = typeof __SRW_BAKED_ONLINE_APPROVAL__ !== 'undefined' && __SRW_BAKED_ONLINE_APPROVAL__ ? [] : [
  { secid: '0.300308', code: '300308', secuCode: '300308.SZ', name: '中际旭创', marketKind: 'CN', currency: 'CNY', group: 'AI算力/光模块', note: 'NVDA光模块核心映射' },
  { secid: '0.300502', code: '300502', secuCode: '300502.SZ', name: '新易盛', marketKind: 'CN', currency: 'CNY', group: 'AI算力/光模块', note: '1.6T光模块弹性标的' },
  { secid: '0.002384', code: '002384', secuCode: '002384.SZ', name: '东山精密', marketKind: 'CN', currency: 'CNY', group: 'PCB/AI硬件', note: 'PCB与AI硬件核心标的' },
  { secid: '0.300394', code: '300394', secuCode: '300394.SZ', name: '天孚通信', marketKind: 'CN', currency: 'CNY', group: 'AI算力/光模块', note: '光引擎核心上游' },
  { secid: '1.688809', code: '688809', secuCode: '688809.SH', name: '强一股份', marketKind: 'CN', currency: 'CNY', group: '半导体/测试', note: '探针卡与半导体测试设备' },
  { secid: '1.688256', code: '688256', secuCode: '688256.SH', name: '寒武纪', marketKind: 'CN', currency: 'CNY', group: '国产算力', note: '国产AI芯片趋势龙头' },
  { secid: '105.NVDA', code: 'NVDA', secuCode: 'NVDA.US', name: '英伟达', marketKind: 'US', currency: 'USD', group: '美股算力核心', note: '全球AI算力定价总锚' },
  { secid: '106.TSM', code: 'TSM', secuCode: 'TSM.US', name: '台积电', marketKind: 'US', currency: 'USD', group: '美股半导体', note: '先进制程与CoWoS风向标' },
  { secid: '105.AVGO', code: 'AVGO', secuCode: 'AVGO.US', name: '博通', marketKind: 'US', currency: 'USD', group: '美股算力核心', note: 'ASIC与高速网络龙头' },
  { secid: '106.COHR', code: 'COHR', secuCode: 'COHR.US', name: 'Coherent', marketKind: 'US', currency: 'USD', group: '美股光通信', note: '海外光器件直连映射' },
  { secid: '105.AMD', code: 'AMD', secuCode: 'AMD.US', name: 'AMD', marketKind: 'US', currency: 'USD', group: '美股算力核心', note: '数据中心GPU次龙头' },
  { secid: '105.MU', code: 'MU', secuCode: 'MU.US', name: '美光科技', marketKind: 'US', currency: 'USD', group: '美股存储/HBM', note: 'HBM与存储景气风向标' },
];

const DEFAULT_CROSS_PAIRS = typeof __SRW_BAKED_ONLINE_APPROVAL__ !== 'undefined' && __SRW_BAKED_ONLINE_APPROVAL__ ? [] : [
  {
    id: 'pair-ai-optical',
    title: 'AI 算力 & 光通信中美映射',
    usSecids: ['105.NVDA', '106.COHR'],
    cnSecids: ['0.300308', '0.300502', '0.300394', '0.002384'],
    methodCards: ['159', '192'],
    note: '观察美股算力/光模块龙头对A股光模块与PCB链条的开盘溢价兑现与剪刀差背离',
  },
  {
    id: 'pair-semi-foundry',
    title: '先进制程 & 芯片产业链映射',
    usSecids: ['106.TSM', '105.AVGO'],
    cnSecids: ['1.688809', '1.688256'],
    methodCards: ['159', '192'],
    note: '观察台积电/博通景气传导与国产算力/半导体测试设备的强弱分化',
  },
  {
    id: 'pair-hbm-compute',
    title: '存储 HBM & 二线算力联动',
    usSecids: ['105.MU', '105.AMD'],
    cnSecids: ['0.002384', '1.688256'],
    methodCards: ['159', '192'],
    note: '跟踪美股存储与二线GPU动量对A股硬件与算力板块的风险偏好传导',
  },
];

function toStrictNum(v) {
  if (v === null || v === undefined || v === '' || v === '-' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  const n = toStrictNum(v);
  return n != null ? Number(n.toFixed(2)) : null;
}

function toYi(v) {
  const n = toStrictNum(v);
  return n != null ? Number((n / 1e8).toFixed(2)) : null;
}

function toBillion(v) {
  const n = toStrictNum(v);
  return n != null ? Number((n / 1e9).toFixed(2)) : null;
}

function toMillion(v) {
  const n = toStrictNum(v);
  return n != null ? Number((n / 1e6).toFixed(2)) : null;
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

async function fetchJson(url, timeoutMs = 8000) {
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchText(url, timeoutMs = 8000) {
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyText(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function toTencentSymbol(secid) {
  const [mktNum, ...rest] = String(secid || '').split('.');
  const code = rest.join('.');
  if (mktNum === '1') return `sh${code}`;
  if (mktNum === '0') {
    const prefix = code.startsWith('4') || code.startsWith('8') || code.startsWith('92') ? 'bj' : 'sz';
    return `${prefix}${code}`;
  }
  if (mktNum === '116') return `hk${code}`;
  if (mktNum === '105') return `us${code}.OQ`;
  if (mktNum === '106') return `us${code}.N`;
  if (mktNum === '107') return `us${code}.A`;
  return `us${code}`;
}

function roundBarVol(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  if (Math.abs(n - Math.round(n)) < 1e-9) return Math.round(n);
  return Number(n.toFixed(2));
}

function resolveReplayGuard(options = {}) {
  if (!options || typeof options !== 'object') {
    return { replayActive: false, asOfDate: null };
  }
  const rawDate = options.replayAsOfDate ?? options.asOfDate ?? null;
  const dateStr = rawDate !== null && rawDate !== undefined ? String(rawDate).trim().replace(/\//g, '-').slice(0, 10) : '';
  const asOfDate = dateStr && isValidCalendarDate(dateStr) ? dateStr : dateStr || null;
  const flag =
    options.replayOnly === true ||
    options.replayOnly === 'true' ||
    options.isReplaying === true ||
    options.isReplaying === 'true' ||
    options.replayActive === true ||
    options.replayActive === 'true' ||
    options.replay === true ||
    options.replay === 'true';
  return {
    replayActive: Boolean(flag || asOfDate),
    asOfDate,
  };
}

function downsampleBars(parsed, preClose, maxBuckets, volumeUnit = null, extraMeta = null) {
  const aboveAvgBars = parsed.filter((b) => b.p >= b.a).length;
  let points;
  if (parsed.length <= maxBuckets) {
    points = parsed.map((b, i) => ({
      t: b.t,
      p: round2(b.p),
      a: round2(b.a),
      v: roundBarVol(b.v),
      ...(volumeUnit ? { volumeUnit } : {}),
      up: i === 0 ? (preClose ? b.p >= preClose : b.p >= (b.o || b.p)) : b.p >= parsed[i - 1].p,
    }));
  } else {
    points = [];
    const bucketSize = parsed.length / maxBuckets;
    let prevPrice = preClose || parsed[0].o || parsed[0].p;
    for (let i = 0; i < maxBuckets; i++) {
      const start = Math.floor(i * bucketSize);
      const end = Math.min(parsed.length, Math.floor((i + 1) * bucketSize));
      const slice = parsed.slice(start, Math.max(end, start + 1));
      const last = slice[slice.length - 1];
      const volSum = slice.reduce((acc, x) => acc + x.v, 0);
      points.push({
        t: last.t,
        p: round2(last.p),
        a: round2(last.a),
        v: roundBarVol(volSum),
        ...(volumeUnit ? { volumeUnit } : {}),
        up: last.p >= prevPrice,
      });
      prevPrice = last.p;
    }
  }
  const rawLastDate = String(parsed[parsed.length - 1].dt || '').slice(0, 10);
  const derivedTradeDate = isValidCalendarDate(rawLastDate) ? rawLastDate : '';
  const tradeDateVerified =
    extraMeta && typeof extraMeta.tradeDateVerified === 'boolean'
      ? extraMeta.tradeDateVerified && Boolean(derivedTradeDate)
      : Boolean(derivedTradeDate);
  return {
    available: true,
    barCount: parsed.length,
    preClose: round2(preClose),
    tradeDate: tradeDateVerified ? derivedTradeDate : '',
    tradeDateVerified,
    firstTime: parsed[0].t,
    lastTime: parsed[parsed.length - 1].t,
    aboveAvgRatioPct: round2((aboveAvgBars / parsed.length) * 100),
    ...(volumeUnit ? { volumeUnit } : {}),
    ...(extraMeta?.source ? { source: extraMeta.source } : {}),
    ...(extraMeta?.qtTimestampRaw ? { qtTimestampRaw: extraMeta.qtTimestampRaw } : {}),
    points,
  };
}

/**
 * 腾讯 1 分钟分时 + 成交量 + VWAP（A股/港股主源，零限频稳定）
 * 实盘取样校准（2026-12-03）：
 *   - 科创板 688* (如 sh688981) 与 689* (如 sh689009)：cumVol 原始单位为**股 (share)**；
 *   - 沪深主板/创业板/北交所/指数 (如 sh600519/sz000001/sz300750/bj920002/sh000001)：cumVol 原始单位为**手 (lot)**；
 *   - 港股：cumVol 原始单位为**股 (share)**。
 * 统一经 cn-volume-unit-contract 归一：A 股分时柱对外统一输出手 (`volumeUnit: 'lot'`)，VWAP 按股精确计算。
 */
async function fetchTencentIntradayCNHK(secid, marketKind, maxBuckets) {
  const sym = toTencentSymbol(secid);
  const hosts = [
    `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(sym)}`,
    `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(sym)}`,
  ];
  let json = null;
  for (const url of hosts) {
    try {
      const candidate = await fetchJson(url, 6500);
      if (candidate?.data?.[sym]?.data?.data?.length >= 2) {
        json = candidate;
        break;
      }
    } catch {
      // try next mirror
    }
  }
  const node = json?.data?.[sym];
  const rows = node?.data?.data;
  if (!Array.isArray(rows) || rows.length < 2) {
    throw new Error('腾讯分时数据为空');
  }
  const qt = node?.qt?.[sym] || [];
  const preClose = Number(qt[4] || 0) || null;
  const rawDate = String(node?.data?.date || '').trim();
  const qt30 = String(qt[30] || '').trim();
  let verifiedTradeDate = parseEastmoneyDateField(rawDate);
  if (!verifiedTradeDate && qt30) {
    const mCompact = qt30.match(/^(\d{4})(\d{2})(\d{2})/);
    const mSlash = qt30.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
    if (mCompact) {
      verifiedTradeDate = parseEastmoneyDateField(`${mCompact[1]}-${mCompact[2]}-${mCompact[3]}`);
    } else if (mSlash) {
      verifiedTradeDate = parseEastmoneyDateField(`${mSlash[1]}-${mSlash[2]}-${mSlash[3]}`);
    }
  }
  const tradeDate = verifiedTradeDate || '';
  const targetUnit = marketKind === 'CN' ? 'lot' : 'share';

  const parsed = [];
  let prevCumVol = 0;
  for (const line of rows) {
    const p = String(line).trim().split(/\s+/);
    if (p.length < 3) continue;
    const hhmmRaw = p[0];
    if (hhmmRaw.length !== 4) continue;
    const hhmm = `${hhmmRaw.slice(0, 2)}:${hhmmRaw.slice(2, 4)}`;
    if (marketKind === 'CN' && hhmm < '09:30') continue;
    const price = Number(p[1]);
    const cumVol = Number(p[2]);
    const cumAmt = p[3] != null ? Number(p[3]) : null;
    if (!Number.isFinite(price) || price <= 0) continue;
    const rawBarVol = Math.max(0, Number.isFinite(cumVol) ? cumVol - prevCumVol : 0);
    if (Number.isFinite(cumVol)) prevCumVol = cumVol;

    const barVolNorm = normalizeVolume({
      symbol: secid,
      provider: 'tencent',
      endpoint: 'minute_query',
      freq: '1m',
      rawVolume: rawBarVol,
      targetUnit,
      close: price,
    });
    const cumSharesNorm = normalizeVolume({
      symbol: secid,
      provider: 'tencent',
      endpoint: 'minute_query',
      freq: '1m',
      rawVolume: cumVol,
      targetUnit: 'share',
      amount: cumAmt,
      close: price,
    });

    let vwap = price;
    if (cumAmt != null && Number.isFinite(cumAmt) && cumAmt > 0 && cumSharesNorm.volume > 0) {
      const calc = cumAmt / cumSharesNorm.volume;
      if (Number.isFinite(calc) && calc > price * 0.5 && calc < price * 1.5) vwap = calc;
    }

    parsed.push({
      dt: tradeDate ? `${tradeDate} ${hhmm}` : hhmm,
      t: hhmm,
      o: price,
      p: price,
      v: barVolNorm.volume ?? 0,
      a: vwap,
    });
  }
  if (parsed.length < 2) throw new Error('腾讯分时有效点数不足');
  return downsampleBars(parsed, preClose, maxBuckets, targetUnit, {
    source: 'tencent_intraday',
    tradeDateVerified: Boolean(verifiedTradeDate),
    qtTimestampRaw: qt30 || null,
  });
}

/**
 * 新浪美股盘中分时 + 成交量 + VWAP（美股主源，零限频稳定，美东时间 09:30–16:00）
 */
async function fetchSinaIntradayUS(secid, preCloseHint, maxBuckets, intervalMin = 5) {
  const code = String(secid).split('.').slice(1).join('.');
  const url = `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/cb/US_MinKService.getMinK?symbol=${encodeURIComponent(code)}&type=${intervalMin}&___qn=3`;
  const text = await fetchText(url, 8000);
  const m = text.match(/cb\((\[[\s\S]*\])\)\s*;?\s*$/);
  if (!m) throw new Error('新浪美股分时返回格式异常');
  const rows = JSON.parse(m[1]);
  if (!Array.isArray(rows) || rows.length < 2) throw new Error('新浪美股分时为空');

  const latestDate = String(rows[rows.length - 1].d || '').slice(0, 10);
  const sameDay = rows.filter((r) => String(r.d || '').startsWith(latestDate));
  const useRows = sameDay.length >= 4 ? sameDay : rows.slice(-78);

  const parsed = [];
  let cumVol = 0;
  let cumAmt = 0;
  for (const r of useRows) {
    const dt = String(r.d || '');
    const hhmm = dt.slice(11, 16);
    const open = Number(r.o);
    const close = Number(r.c);
    const vol = Number(r.v) || 0;
    const amt = Number(r.a) || close * vol;
    if (!Number.isFinite(close) || close <= 0) continue;
    cumVol += vol;
    cumAmt += amt;
    const vwap = cumVol > 0 ? cumAmt / cumVol : close;
    parsed.push({
      dt,
      t: hhmm,
      o: Number.isFinite(open) ? open : close,
      p: close,
      v: vol,
      a: vwap,
    });
  }
  if (parsed.length < 2) throw new Error('新浪美股分时有效点不足');
  return downsampleBars(parsed, preCloseHint || parsed[0].o, maxBuckets, null, {
    source: 'sina_intraday',
    tradeDateVerified: isValidCalendarDate(latestDate),
  });
}

function inferMetaFromSecid(secid) {
  return inferMarketMetaFromSecid(secid);
}

function sanitizeWatchlistItem(raw) {
  if (!raw || !raw.secid) return null;
  const secid = String(raw.secid).trim();
  if (!/^(?:\d+|crypto)\.[A-Za-z0-9._-]+$/i.test(secid)) return null;
  const cryptoEnabled = getEditionInfo().features.crypto;
  if (!cryptoEnabled && (isUnsupportedAssetSecid(secid) || String(raw.marketKind || '').toUpperCase() === 'CRYPTO')) {
    return null;
  }
  const inferred = inferMetaFromSecid(secid);
  const validKinds = getValidMarketKinds();
  const validCurrencies = getValidCurrencies();
  const defaultGroupMap = {
    CN: 'A股自选',
    US: '美股自选',
    HK: '港股自选',
    TW: '台股 · TWSE',
    KR: '韩股 · KRX',
    FR: '法股 · 泛欧巴黎',
    UK: '英股 · 伦敦LSE',
    JP: '日股 · 东京JPX',
    DE: '德股 · 法兰克福',
    FUT: '全球期货',
    ...(cryptoEnabled ? { CRYPTO: '扩展资产 24/7' } : {}),
  };
  const mk = validKinds.includes(raw.marketKind) ? raw.marketKind : inferred.marketKind;
  if (!validKinds.includes(mk)) return null;
  return {
    secid,
    code: String(raw.code || inferred.code).trim(),
    secuCode: String(raw.secuCode || inferred.secuCode).trim(),
    name: String(raw.name || inferred.name || inferred.code).trim(),
    marketKind: mk,
    currency: validCurrencies.includes(raw.currency) ? raw.currency : inferred.currency,
    exchange: String(raw.exchange || inferred.exchange || mk).trim(),
    group: String(raw.group || defaultGroupMap[mk] || '全球自选').trim(),
    note: String(raw.note || '').trim(),
  };
}

const DEFAULT_GROUP_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4', '#f97316', '#6366f1'];

function normalizeWorkspaceKey(workspace = '') {
  const raw = String(workspace || '').trim();
  const resolved = raw ? path.resolve(raw) : getActiveWorkspaceRoot();
  return resolved.toLowerCase();
}

function makeDeterministicGroupId(name, workspace = '') {
  const wsKey = normalizeWorkspaceKey(workspace);
  return `grp_${crypto.createHash('sha1').update(`${wsKey}:${String(name || '')}`).digest('hex').slice(0, 8)}`;
}

function normalizeGroupEntry(raw, idx = 0, workspace = '') {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim();
  if (!name) return null;
  const id = String(raw.id || makeDeterministicGroupId(name, workspace)).trim();
  const color = typeof raw.color === 'string' && raw.color.trim()
    ? raw.color.trim()
    : DEFAULT_GROUP_COLORS[idx % DEFAULT_GROUP_COLORS.length];
  const order = Number.isFinite(Number(raw.order)) ? Math.trunc(Number(raw.order)) : idx;
  return {
    id,
    name,
    color,
    order,
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

function stripGroupCounts(groups) {
  return (Array.isArray(groups) ? groups : []).map((g, idx) => ({
    id: g.id,
    name: g.name,
    color: g.color || DEFAULT_GROUP_COLORS[idx % DEFAULT_GROUP_COLORS.length],
    order: Number.isFinite(Number(g.order)) ? Math.trunc(Number(g.order)) : idx,
    createdAt: g.createdAt || null,
    updatedAt: g.updatedAt || null,
  }));
}

function attachGroupCounts(groups, items) {
  const counts = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    const gName = String(it?.group || '').trim();
    if (!gName) continue;
    counts.set(gName, (counts.get(gName) || 0) + 1);
  }
  return [...(Array.isArray(groups) ? groups : [])]
    .sort((a, b) => (a.order ?? 9999) - (b.order ?? 9999) || String(a.name).localeCompare(String(b.name), 'zh-CN'))
    .map((g) => ({
      ...g,
      count: counts.get(g.name) || 0,
    }));
}

const RESERVED_GROUP_NAMES = new Set(['未分组', '默认自选']);
const VALID_SECID_RE = /^(?:\d+|crypto)\.[A-Za-z0-9._-]+$/i;

function buildEffectiveGroups(rawGroups, items, workspace = '') {
  const groups = [];
  const seenNames = new Set();
  const seenIds = new Set();
  if (Array.isArray(rawGroups)) {
    for (let i = 0; i < rawGroups.length; i++) {
      const g = normalizeGroupEntry(rawGroups[i], groups.length, workspace);
      if (!g || RESERVED_GROUP_NAMES.has(g.name) || seenNames.has(g.name) || seenIds.has(g.id)) continue;
      seenNames.add(g.name);
      seenIds.add(g.id);
      groups.push(g);
    }
  }
  for (const it of Array.isArray(items) ? items : []) {
    const name = String(it?.group || '').trim();
    if (!name || RESERVED_GROUP_NAMES.has(name) || seenNames.has(name)) continue;
    let id = makeDeterministicGroupId(name, workspace);
    if (seenIds.has(id)) {
      id = `${id}_${groups.length}`;
    }
    const seeded = normalizeGroupEntry({ id, name }, groups.length, workspace);
    if (seeded) {
      seenNames.add(seeded.name);
      seenIds.add(seeded.id);
      groups.push(seeded);
    }
  }
  return attachGroupCounts(groups, items);
}

function validateGroupName(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name) {
    throw Object.assign(new Error('分组名称不能为空'), { statusCode: 400 });
  }
  if (RESERVED_GROUP_NAMES.has(name)) {
    throw Object.assign(new Error(`${name} 为系统保留分组名称`), { statusCode: 400 });
  }
  if (name.length > 40) {
    throw Object.assign(new Error('分组名称不能超过 40 个字符'), { statusCode: 400 });
  }
  return name;
}

function normalizeWatchlistStoreOptions(options = {}) {
  if (typeof options === 'string') {
    const ws = options.trim();
    return ws ? { workspaceId: ws } : {};
  }
  if (options && typeof options === 'object') {
    const ws = String(options.workspaceId || options.workspaceRoot || '').trim();
    return ws ? { ...options, workspaceId: ws } : { ...options };
  }
  return {};
}

function loadWatchlistConfig(options = {}) {
  const storeOpts = normalizeWatchlistStoreOptions(options);
  const storePath = getStorePath(storeOpts);
  const workspaceRoot = storeOpts?.workspaceId
    ? path.resolve(String(storeOpts.workspaceId))
    : getActiveWorkspaceRoot();
  if (!fs.existsSync(storePath)) {
    return {
      workspaceRoot,
      items: [],
      groups: [],
      crossPairs: [],
      updatedAt: null,
      isDefault: true,
      configured: false,
      isDemo: false,
      demoSampleCount: DEFAULT_WATCHLIST.length,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const hasItems = Array.isArray(raw.items);
    const items = hasItems ? raw.items.map(sanitizeWatchlistItem).filter(Boolean) : [];
    const groups = buildEffectiveGroups(raw.groups, items, workspaceRoot);
    const crossPairs = Array.isArray(raw.crossPairs) ? raw.crossPairs : [];
    return {
      workspaceRoot,
      items,
      groups,
      crossPairs,
      updatedAt: raw.updatedAt || null,
      isDefault: false,
      configured: true,
      isDemo: Boolean(raw.isDemo),
      demoSampleCount: DEFAULT_WATCHLIST.length,
    };
  } catch (err) {
    if (storeOpts?.strict) {
      throw Object.assign(new Error(`自选配置文件读取或解析失败，已中止覆盖：${err?.message || err}`), {
        statusCode: 500,
      });
    }
    return {
      workspaceRoot,
      items: [],
      groups: [],
      crossPairs: [],
      updatedAt: null,
      isDefault: true,
      configured: false,
      isDemo: false,
      demoSampleCount: DEFAULT_WATCHLIST.length,
    };
  }
}

function writeWatchlistStore({ items, groups, crossPairs, isDemo }, options = {}) {
  const storedGroups = stripGroupCounts(groups);
  const saved = {
    items,
    groups: storedGroups,
    crossPairs,
    updatedAt: nowOffsetISO(),
    isDemo: Boolean(isDemo),
  };
  atomicWriteFileSync(getStorePath(options), JSON.stringify(saved, null, 2) + '\n', 'utf8');
  return {
    ...saved,
    groups: attachGroupCounts(storedGroups, items),
  };
}

function saveWatchlistConfig(patch = {}, options = {}) {
  const storeOpts = normalizeWatchlistStoreOptions(options);
  const scopedOpts = storeOpts.workspaceId ? { workspaceId: storeOpts.workspaceId } : {};
  const current = loadWatchlistConfig({ ...scopedOpts, strict: true });
  const workspaceRoot = current.workspaceRoot;
  let nextItems = current.items;
  if (Array.isArray(patch.items)) {
    const seen = new Set();
    nextItems = [];
    for (const raw of patch.items) {
      const item = sanitizeWatchlistItem(raw);
      if (!item || seen.has(item.secid)) continue;
      seen.add(item.secid);
      nextItems.push(item);
    }
  }
  const nextGroups = buildEffectiveGroups(Array.isArray(patch.groups) ? patch.groups : current.groups, nextItems, workspaceRoot);
  const nextPairs = Array.isArray(patch.crossPairs) ? patch.crossPairs : current.crossPairs;
  const saved = writeWatchlistStore(
    {
      items: nextItems,
      groups: nextGroups,
      crossPairs: nextPairs,
      isDemo: Boolean(patch.isDemo),
    },
    scopedOpts
  );
  return { workspaceRoot, ...saved, isDefault: false, configured: true, demoSampleCount: DEFAULT_WATCHLIST.length };
}

function addWatchlistItem(rawItem, opts = {}) {
  const item = sanitizeWatchlistItem(rawItem);
  if (!item) {
    throw new Error('无效的证券标的参数，无法加入自选');
  }
  const storeOpts = normalizeWatchlistStoreOptions(opts);
  const scopedOpts = storeOpts.workspaceId ? { workspaceId: storeOpts.workspaceId } : {};
  const current = loadWatchlistConfig({ ...scopedOpts, strict: true });
  const workspaceRoot = current.workspaceRoot;
  const existing = current.items.find((x) => x.secid === item.secid);
  if (existing) {
    return {
      workspaceRoot,
      ...current,
      added: false,
      alreadyExists: true,
      item: existing,
    };
  }
  const nextItems = storeOpts.prepend !== false ? [item, ...current.items] : [...current.items, item];
  const nextGroups = buildEffectiveGroups(current.groups, nextItems, workspaceRoot);
  const saved = writeWatchlistStore(
    {
      items: nextItems,
      groups: nextGroups,
      crossPairs: current.crossPairs,
      isDemo: false,
    },
    scopedOpts
  );
  return {
    workspaceRoot,
    ...saved,
    isDefault: false,
    configured: true,
    demoSampleCount: DEFAULT_WATCHLIST.length,
    added: true,
    alreadyExists: false,
    item,
  };
}

function resetWatchlistConfig(opts = {}) {
  const storeOpts = normalizeWatchlistStoreOptions(opts);
  const scopedOpts = storeOpts.workspaceId ? { workspaceId: storeOpts.workspaceId } : {};
  const loadDemo = storeOpts?.empty ? false : true;
  const workspaceRoot = scopedOpts.workspaceId
    ? path.resolve(String(scopedOpts.workspaceId))
    : getActiveWorkspaceRoot();
  const nextItems = loadDemo ? DEFAULT_WATCHLIST.map(sanitizeWatchlistItem).filter(Boolean) : [];
  const nextGroups = loadDemo ? buildEffectiveGroups([], nextItems, workspaceRoot) : [];
  const saved = writeWatchlistStore(
    {
      items: nextItems,
      groups: nextGroups,
      crossPairs: loadDemo ? DEFAULT_CROSS_PAIRS : [],
      isDemo: loadDemo,
    },
    scopedOpts
  );
  return { workspaceRoot, ...saved, isDefault: false, configured: true, demoSampleCount: DEFAULT_WATCHLIST.length };
}

function getWatchlistGroups(options = {}) {
  const current = loadWatchlistConfig(options);
  return {
    ok: true,
    workspace: current.workspaceRoot,
    groups: current.groups || [],
  };
}

function createWatchlistGroup(payload = {}, options = {}) {
  const name = validateGroupName(payload?.name);
  if (payload?.order !== undefined && (typeof payload.order !== 'number' || !Number.isInteger(payload.order))) {
    throw Object.assign(new Error('order 必须为整数'), { statusCode: 400 });
  }
  const storeOpts = options?.workspaceId ? { workspaceId: options.workspaceId } : options;
  const current = loadWatchlistConfig({ ...storeOpts, strict: true });
  const groups = stripGroupCounts(current.groups || []);
  if (groups.some((g) => g.name === name)) {
    throw Object.assign(new Error(`分组「${name}」已存在`), { statusCode: 409 });
  }
  const now = nowOffsetISO();
  let id = makeDeterministicGroupId(name, current.workspaceRoot);
  if (groups.some((g) => g.id === id)) {
    id = `${id}_${crypto.randomBytes(2).toString('hex')}`;
  }
  const color =
    typeof payload?.color === 'string' && payload.color.trim()
      ? payload.color.trim()
      : DEFAULT_GROUP_COLORS[groups.length % DEFAULT_GROUP_COLORS.length];
  const created = { id, name, color, order: groups.length, createdAt: now, updatedAt: now };
  if (payload?.order !== undefined) {
    const insertIdx = Math.max(0, Math.min(groups.length, payload.order));
    groups.splice(insertIdx, 0, created);
  } else {
    groups.push(created);
  }
  const normalizedGroups = groups.map((g, idx) => ({ ...g, order: idx }));
  const saved = writeWatchlistStore(
    {
      items: current.items,
      groups: normalizedGroups,
      crossPairs: current.crossPairs,
      isDemo: current.isDemo,
    },
    storeOpts
  );
  const groupWithCount = saved.groups.find((g) => g.id === created.id) || { ...created, count: 0 };
  return {
    ok: true,
    workspace: current.workspaceRoot,
    group: groupWithCount,
    groups: saved.groups,
  };
}

function updateWatchlistGroup(groupId, patch = {}, options = {}) {
  const cleanId = String(groupId || '').trim();
  if (!cleanId) {
    throw Object.assign(new Error('缺少分组 ID'), { statusCode: 400 });
  }
  if (patch.order !== undefined && (typeof patch.order !== 'number' || !Number.isInteger(patch.order))) {
    throw Object.assign(new Error('order 必须为整数'), { statusCode: 400 });
  }
  const storeOpts = options?.workspaceId ? { workspaceId: options.workspaceId } : options;
  const current = loadWatchlistConfig({ ...storeOpts, strict: true });
  const groups = stripGroupCounts(current.groups || []);
  const currentIdx = groups.findIndex((g) => g.id === cleanId);
  if (currentIdx < 0) {
    throw Object.assign(new Error(`未找到分组: ${cleanId}`), { statusCode: 404 });
  }
  const target = groups[currentIdx];
  const oldName = target.name;
  let nextItems = current.items;
  if (patch.name !== undefined) {
    if (RESERVED_GROUP_NAMES.has(oldName) && String(patch.name).trim() !== oldName) {
      throw Object.assign(new Error(`${oldName} 为系统保留分组，不可重命名`), { statusCode: 400 });
    }
    const nextName = validateGroupName(patch.name);
    if (groups.some((g) => g.id !== target.id && g.name === nextName)) {
      throw Object.assign(new Error(`分组「${nextName}」已存在`), { statusCode: 409 });
    }
    if (nextName !== oldName) {
      nextItems = current.items.map((it) => (it.group === oldName ? { ...it, group: nextName } : it));
      target.name = nextName;
    }
  }
  if (typeof patch.color === 'string' && patch.color.trim()) {
    target.color = patch.color.trim();
  }
  if (patch.order !== undefined) {
    const targetIdx = Math.max(0, Math.min(groups.length - 1, patch.order));
    const [moved] = groups.splice(currentIdx, 1);
    groups.splice(targetIdx, 0, moved);
  }
  target.updatedAt = nowOffsetISO();
  const normalizedGroups = groups.map((g, idx) => ({ ...g, order: idx }));
  const saved = writeWatchlistStore(
    {
      items: nextItems,
      groups: normalizedGroups,
      crossPairs: current.crossPairs,
      isDemo: current.isDemo,
    },
    storeOpts
  );
  const updatedGroup = saved.groups.find((g) => g.id === target.id) || target;
  return {
    ok: true,
    workspace: current.workspaceRoot,
    group: updatedGroup,
    groups: saved.groups,
  };
}

function deleteWatchlistGroup(groupId, options = {}) {
  const cleanId = String(groupId || '').trim();
  if (!cleanId) {
    throw Object.assign(new Error('缺少分组 ID'), { statusCode: 400 });
  }
  const storeOpts = options?.workspaceId ? { workspaceId: options.workspaceId } : options;
  const current = loadWatchlistConfig({ ...storeOpts, strict: true });
  const groups = stripGroupCounts(current.groups || []);
  const idx = groups.findIndex((g) => g.id === cleanId);
  if (idx < 0) {
    throw Object.assign(new Error(`未找到分组: ${cleanId}`), { statusCode: 404 });
  }
  if (RESERVED_GROUP_NAMES.has(groups[idx].name)) {
    throw Object.assign(new Error(`${groups[idx].name} 为系统保留分组，不可删除`), { statusCode: 400 });
  }
  const [removed] = groups.splice(idx, 1);
  const nextItems = current.items.map((it) => (it.group === removed.name ? { ...it, group: '未分组' } : it));
  const reordered = groups.map((g, i) => ({ ...g, order: i }));
  const saved = writeWatchlistStore(
    {
      items: nextItems,
      groups: reordered,
      crossPairs: current.crossPairs,
      isDemo: current.isDemo,
    },
    storeOpts
  );
  return {
    ok: true,
    workspace: current.workspaceRoot,
    deletedId: removed.id,
    groups: saved.groups,
  };
}

function moveWatchlistItemsToGroup({ secids, groupId, groupName, workspaceId } = {}, options = {}) {
  if (!Array.isArray(secids) || secids.length === 0) {
    throw Object.assign(new Error('请提供要移动的证券 secids 数组'), { statusCode: 400 });
  }
  const cleanSecids = secids.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  if (cleanSecids.length !== secids.length || cleanSecids.some((s) => !VALID_SECID_RE.test(s))) {
    throw Object.assign(new Error('secids 包含无效的证券代码格式'), { statusCode: 400 });
  }
  const secidSet = new Set(cleanSecids);
  if (secidSet.size === 0) {
    throw Object.assign(new Error('secids 不能为空'), { statusCode: 400 });
  }
  const effectiveWsId = options?.workspaceId || workspaceId;
  const storeOpts = effectiveWsId ? { workspaceId: effectiveWsId } : {};
  const current = loadWatchlistConfig({ ...storeOpts, strict: true });
  const groups = stripGroupCounts(current.groups || []);
  const matchedCount = current.items.reduce((acc, it) => acc + (secidSet.has(it.secid) ? 1 : 0), 0);
  let targetGroup = null;
  let targetName = '';

  const hasGroupId = groupId !== undefined && groupId !== null && String(groupId).trim() !== '';
  const hasGroupName = typeof groupName === 'string' && groupName.trim() !== '';

  if (hasGroupId) {
    targetGroup = groups.find((g) => g.id === String(groupId).trim()) || null;
    if (!targetGroup) {
      throw Object.assign(new Error(`未找到目标分组: ${groupId}`), { statusCode: 404 });
    }
    if (hasGroupName && targetGroup.name !== groupName.trim()) {
      throw Object.assign(new Error('groupId 与 groupName 指向不同分组，请只传其一或保持一致'), { statusCode: 400 });
    }
    targetName = targetGroup.name;
  } else if (hasGroupName) {
    const trimmedName = groupName.trim();
    if (trimmedName === '默认自选') {
      targetName = '默认自选';
      targetGroup = null;
    } else {
      const cleanName = validateGroupName(trimmedName);
      targetGroup = groups.find((g) => g.name === cleanName) || null;
      if (!targetGroup) {
        if (matchedCount === 0) {
          throw Object.assign(new Error('未找到匹配的自选标的，已取消创建新分组'), { statusCode: 400 });
        }
        const now = nowOffsetISO();
        let id = makeDeterministicGroupId(cleanName, current.workspaceRoot);
        if (groups.some((g) => g.id === id)) {
          id = `${id}_${crypto.randomBytes(2).toString('hex')}`;
        }
        targetGroup = {
          id,
          name: cleanName,
          color: DEFAULT_GROUP_COLORS[groups.length % DEFAULT_GROUP_COLORS.length],
          order: groups.length,
          createdAt: now,
          updatedAt: now,
        };
        groups.push(targetGroup);
      }
      targetName = targetGroup.name;
    }
  } else if (groupId === null || groupName === '') {
    targetName = '未分组';
  } else {
    throw Object.assign(new Error('请提供目标分组 groupId 或 groupName'), { statusCode: 400 });
  }

  let movedCount = 0;
  const nextItems = current.items.map((it) => {
    if (secidSet.has(it.secid)) {
      movedCount++;
      return { ...it, group: targetName };
    }
    return it;
  });

  const saved = writeWatchlistStore(
    {
      items: nextItems,
      groups,
      crossPairs: current.crossPairs,
      isDemo: current.isDemo,
    },
    storeOpts
  );
  const resolvedGroup = targetGroup ? saved.groups.find((g) => g.id === targetGroup.id) || targetGroup : null;
  return {
    ok: true,
    workspace: current.workspaceRoot,
    movedCount,
    group: resolvedGroup,
    groups: saved.groups,
  };
}

/**
 * 抓取单只标的盘中分时 + 均价(VWAP) + 成交量柱
 * - A股 / 港股：腾讯分时主源（零限频）→ 东财 trends2 兜底 → 内存缓存兜底
 * - 美股：新浪美股分时主源（零限频）→ 东财 trends2 兜底 → 内存缓存兜底
 */
async function fetchIntradayWithVolume(secid, marketKind, maxBuckets = 76, preCloseHint = null, usIntervalMin = 5, options = {}) {
  const replay = resolveReplayGuard(options);
  if (replay.replayActive) {
    return {
      available: false,
      barCount: 0,
      preClose: null,
      tradeDate: replay.asOfDate || '',
      tradeDateVerified: false,
      points: [],
      mutedByReplay: true,
      reason: '历史回放态已静默当日盘口分时',
    };
  }
  const intraCacheKey = `${secid}|${maxBuckets}|${usIntervalMin}`;
  // 0. 可选 24/7 扩展市场分时（仅在对应版本特性启用时执行）
  if (getEditionInfo().features.crypto && (marketKind === 'CRYPTO' || isCryptoSecid(secid))) {
    try {
      const ks = await fetchCryptoKlines(secid, '15m', 96);
      if (ks.length >= 2) {
        let cumV = 0;
        let cumA = 0;
        const parsed = ks.map((k) => {
          cumV += k.vol || 0;
          cumA += k.amt || k.close * (k.vol || 0);
          return {
            dt: k.date,
            t: k.date.slice(11, 16),
            o: k.open,
            p: k.close,
            v: k.vol || 0,
            a: cumV > 0 ? cumA / cumV : k.close,
          };
        });
        const res = downsampleBars(parsed, preCloseHint || parsed[0].o, maxBuckets, null, {
          source: 'crypto_intraday',
          tradeDateVerified: isValidCalendarDate(String(parsed[parsed.length - 1].dt || '').slice(0, 10)),
        });
        intradayCache.set(intraCacheKey, { data: res, cachedAt: Date.now() });
        return res;
      }
    } catch {
      // fall through
    }
  }

  // 1. A股/港股/美股优先使用高稳定性主源（彻底规避东财 push2his 并发限频导致的空白闪烁）
  if (marketKind === 'CN' || marketKind === 'HK' || marketKind === 'US') {
    try {
      const primary =
        marketKind === 'US'
          ? await fetchSinaIntradayUS(secid, preCloseHint, maxBuckets, usIntervalMin)
          : await fetchTencentIntradayCNHK(secid, marketKind, maxBuckets);
      if (primary && primary.available) {
        intradayCache.set(intraCacheKey, { data: primary, cachedAt: Date.now() });
        return primary;
      }
    } catch {
      // fall through to EastMoney fallback
    }
  }

  // 2. 东财 trends2 备源
  try {
    const targetUnit = marketKind === 'CN' ? 'lot' : 'share';
    const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=1`;
    const json = await fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs: 6000 });
    const data = json?.data;
    if (data && Array.isArray(data.trends) && data.trends.length >= 2) {
      const preClose = Number(data.preClose || 0) || preCloseHint || null;
      const parsed = [];
      for (const row of data.trends) {
        const p = String(row).split(',');
        if (p.length < 8) continue;
        const dt = p[0];
        const hhmm = dt.slice(11, 16);
        if (marketKind === 'CN' && hhmm < '09:30') continue;
        const open = Number(p[1]);
        const close = Number(p[2]);
        const amount = Number(p[6]);
        const vwap = Number(p[7]);
        if (!Number.isFinite(close) || close <= 0) continue;
        const normVol = normalizeVolume({
          symbol: secid,
          provider: 'eastmoney',
          endpoint: 'trends2_get',
          freq: '1m',
          rawVolume: p[5],
          targetUnit,
          amount: Number.isFinite(amount) ? amount : null,
          close,
        });
        parsed.push({
          dt,
          t: hhmm,
          o: open,
          p: close,
          v: normVol.volume ?? 0,
          a: Number.isFinite(vwap) && vwap > 0 ? vwap : close,
        });
      }
      if (parsed.length >= 2) {
        const result = downsampleBars(parsed, preClose, maxBuckets, targetUnit, {
          source: 'eastmoney_intraday',
          tradeDateVerified: isValidCalendarDate(String(parsed[parsed.length - 1].dt || '').slice(0, 10)),
        });
        intradayCache.set(intraCacheKey, { data: result, cachedAt: Date.now() });
        return result;
      }
    }
  } catch {
    // fall through to cache
  }

  const cached = intradayCache.get(intraCacheKey);
  if (cached?.data) return cached.data;
  return { available: false, barCount: 0, preClose: preCloseHint, tradeDate: '', points: [] };
}

function formatTencentMinTime(raw) {
  const s = String(raw || '').trim();
  if (/^\d{12}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
  }
  return s;
}

function normalizeKlineSortKey(rawDate) {
  const s = String(rawDate || '').trim().replace(/\//g, '-');
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s} 00:00:00`;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(s)) return `${s.replace('T', ' ')}:00`;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s)) return s.replace('T', ' ').slice(0, 19);
  return s;
}

function isValidCalendarDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function getCalendarPeriodEnd(dateStr, tf) {
  if (!isValidCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (tf === 'month') {
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  }
  if (tf === 'week') {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const day = dt.getUTCDay();
    const daysToSun = day === 0 ? 0 : 7 - day;
    dt.setUTCDate(dt.getUTCDate() + daysToSun);
    return dt.toISOString().slice(0, 10);
  }
  return dateStr;
}

function getCalendarTradingPeriodEnd(dateStr, tf, market = 'CN') {
  if (!isValidCalendarDate(dateStr)) return null;
  if (tf !== 'month' && tf !== 'week') return dateStr;
  const res = getTradingPeriodEndDate({ market, date: dateStr, tf });
  if (res.ok && res.date) return res.date;
  return null;
}

function validatePeriodEndDate(barDate, rawPeriodEnd, tf = null, opts = {}) {
  if (rawPeriodEnd === null || rawPeriodEnd === undefined) return null;
  const rawStr = String(rawPeriodEnd).trim().replace(/\//g, '-');
  if (!rawStr) return null;
  if (!/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(rawStr)) {
    return null;
  }
  const pe = rawStr.slice(0, 10);
  if (!isValidCalendarDate(pe) || !isValidCalendarDate(barDate)) return null;
  if (pe < barDate) return null;
  if (tf === 'day') {
    if (pe !== barDate) return null;
  } else if (tf === 'week' || tf === 'month') {
    const calEnd = getCalendarPeriodEnd(barDate, tf);
    if (!calEnd || pe > calEnd) return null;
    if (opts?.isPartial !== true && (opts?.aggregatedFromDaily !== true || opts?.isPartial === false)) {
      const minTradingEnd = getCalendarTradingPeriodEnd(barDate, tf);
      if (!minTradingEnd || pe < minTradingEnd) return null;
    }
  }
  return pe;
}

function finalizeKlineSeries(rawList, tf = null) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const normalized = [];
  for (let i = 0; i < rawList.length; i++) {
    const k = rawList[i];
    if (!k || !Number.isFinite(k.close) || k.close <= 0) continue;
    const date = String(k.date || '').trim().replace(/\//g, '-');
    if (!date) continue;
    const barDate = date.slice(0, 10);
    if (!isValidCalendarDate(barDate)) continue;
    normalized.push({
      ...k,
      idx: i,
      date,
      barDate,
      sortKey: normalizeKlineSortKey(date),
    });
  }
  let reordered = false;
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i - 1].sortKey.localeCompare(normalized[i].sortKey) > 0) {
      reordered = true;
      break;
    }
  }
  normalized.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.idx - b.idx);

  const out = [];
  for (let i = 0; i < normalized.length; i++) {
    const k = normalized[i];
    const prevClose =
      i > 0
        ? normalized[i - 1].close
        : Number.isFinite(Number(k.preClose)) && Number(k.preClose) > 0
        ? Number(k.preClose)
        : null;
    const chg = prevClose != null ? round2(k.close - prevClose) : !reordered ? (k.chg ?? null) : null;
    const pct =
      prevClose != null && prevClose > 0
        ? round2(((k.close - prevClose) / prevClose) * 100)
        : !reordered
        ? (k.pct ?? null)
        : null;
    const ampBase = prevClose != null && prevClose > 0 ? prevClose : k.open > 0 ? k.open : null;
    const ampPct =
      ampBase && Number.isFinite(k.high) && Number.isFinite(k.low)
        ? round2(((k.high - k.low) / ampBase) * 100)
        : (k.ampPct ?? null);
    const periodEndDate = validatePeriodEndDate(k.barDate, k.periodEndDate ?? k.endDate ?? null, tf, {
      isPartial: k.isPartial,
      aggregatedFromDaily: k.aggregatedFromDaily,
    });
    out.push({
      date: k.date,
      open: round2(k.open),
      close: round2(k.close),
      high: round2(k.high),
      low: round2(k.low),
      vol: toStrictNum(k.vol),
      ...(k.volumeUnit ? { volumeUnit: k.volumeUnit } : {}),
      amt: toStrictNum(k.amt),
      ampPct,
      pct,
      chg,
      turnoverPct: k.turnoverPct ?? null,
      ...(periodEndDate ? { periodEndDate } : {}),
      ...(typeof k.isPartial === 'boolean' ? { isPartial: k.isPartial } : {}),
      ...(typeof k.aggregatedFromDaily === 'boolean' ? { aggregatedFromDaily: k.aggregatedFromDaily } : {}),
    });
  }
  return out;
}

/**
 * 历史回放防前视硬裁剪（Codex #3）：
 * 无论上游接口（腾讯/新浪/东财/自定义源）是否遵守 end 参数或混入未来 bar，
 * 一律在返回前严格剔除所有 barDate > cutoffDate（及周/月线 periodEndDate > cutoffDate）的未来 K 线，
 * 同时保留非枚举元数据 `_klineMeta`。
 */
function clipKlineSeriesToCutoff(series, cutoffDate, tf = 'day', marketKind = 'CN') {
  if (!Array.isArray(series)) return [];
  const rawCutoff = cutoffDate !== null && cutoffDate !== undefined ? String(cutoffDate).trim().replace(/\//g, '-').slice(0, 10) : '';
  if (!rawCutoff) return series;
  if (!isValidCalendarDate(rawCutoff)) return [];

  const normTf = normalizeKlineTimeframe(tf);
  const filtered = [];
  for (const bar of series) {
    if (!bar || typeof bar !== 'object') continue;
    const barDate = String(bar.date || '').trim().replace(/\//g, '-').slice(0, 10);
    if (!isValidCalendarDate(barDate) || barDate > rawCutoff) continue;

    const nonEmptyEnds = [bar.periodEndDate, bar.endDate, bar.periodEnd].filter(
      (v) => v !== null && v !== undefined && String(v).trim() !== ''
    );
    const rawPeProvided = nonEmptyEnds.length > 0;
    let provenPe = null;
    if (rawPeProvided) {
      const validatedEnds = [];
      let invalidEnd = false;
      for (const cand of nonEmptyEnds) {
        const vEnd = validatePeriodEndDate(barDate, cand, normTf, {
          isPartial: bar.isPartial,
          aggregatedFromDaily: bar.aggregatedFromDaily,
          market: marketKind,
        });
        if (!vEnd) {
          invalidEnd = true;
          break;
        }
        validatedEnds.push(vEnd);
      }
      if (invalidEnd || new Set(validatedEnds).size !== 1) continue;
      provenPe = validatedEnds[0];
    }
    if (provenPe && provenPe > rawCutoff) continue;

    if (normTf === 'week' || normTf === 'month') {
      if (bar.isPartial === true && bar.aggregatedFromDaily !== true) continue;
      if (bar.aggregatedFromDaily === true) {
        if (!provenPe || provenPe > rawCutoff) continue;
        if (bar.isPartial === false) {
          const minEnd = getCalendarTradingPeriodEnd(barDate, normTf, marketKind);
          if (!minEnd || provenPe < minEnd || rawCutoff < minEnd) continue;
        }
      } else {
        if (rawPeProvided && !provenPe) continue;
        const calEnd = getCalendarPeriodEnd(barDate, normTf);
        const minEnd = getCalendarTradingPeriodEnd(barDate, normTf, marketKind);
        if (!calEnd || !minEnd || rawCutoff < minEnd) continue;
        if (!provenPe && rawCutoff < calEnd) continue;
        if (provenPe && provenPe < minEnd) continue;
      }
    }
    filtered.push(bar);
  }

  if (series._klineMeta) {
    Object.defineProperty(filtered, '_klineMeta', {
      value: series._klineMeta,
      enumerable: false,
      configurable: true,
    });
  }
  return filtered;
}

const SUPPORTED_KLINE_TIMEFRAMES = ['day', 'week', 'month', '60m', '30m', '15m', '5m', '1m'];

function normalizeKlineTimeframe(timeframe = 'day') {
  const tf = String(timeframe || 'day').trim();
  return SUPPORTED_KLINE_TIMEFRAMES.includes(tf) ? tf : 'day';
}

/**
 * 统一多周期 K 线抓取引擎（支持 A股 / 美股 / 港股；实时态使用前复权 qfq，历史回放态强制未复权 fqt=0 并透传截止日 asOfDate）
 * timeframe: 'day' (最多500日≈2年) | 'week' (150周≈3年) | 'month' (120月≈10年) | '60m' | '30m' | '15m' | '5m' | '1m'
 */
async function fetchMultiTimeframeKlines(secid, marketKind, timeframe = 'day', limitOverride = null, options = {}) {
  const tf = normalizeKlineTimeframe(timeframe);
  const asOfDate = options?.asOfDate ? String(options.asOfDate).trim().replace(/\//g, '-').slice(0, 10) : null;
  const isReplay = Boolean(asOfDate || options?.replayOnly);
  const rawSeries =
    marketKind === 'CN'
      ? await routeCnKlines(
          secid,
          tf,
          () => fetchDefaultMultiTimeframeKlines(secid, marketKind, tf, limitOverride, options),
          options
        )
      : await fetchDefaultMultiTimeframeKlines(secid, marketKind, tf, limitOverride, options);
  if (isReplay && asOfDate) {
    return clipKlineSeriesToCutoff(rawSeries, asOfDate, tf, marketKind);
  }
  return rawSeries;
}

async function fetchDefaultMultiTimeframeKlines(secid, marketKind, timeframe = 'day', limitOverride = null, options = {}) {
  const tf = normalizeKlineTimeframe(timeframe);
  const asOfDate = options?.asOfDate ? String(options.asOfDate).trim().replace(/\//g, '-').slice(0, 10) : null;
  const isReplay = Boolean(asOfDate || options?.replayOnly);
  const emEnd = asOfDate ? asOfDate.replace(/-/g, '') : '20500101';
  // 实时态 fqt=1 (前复权)，历史回放态强制 fqt=0 (未复权) 以防止未来除权除息前视
  const emFqt = isReplay ? 0 : 1;

  if (isUnsupportedAssetSecid(secid) || (marketKind === 'CRYPTO' && !getEditionInfo().features.crypto)) {
    return [];
  }
  if (getEditionInfo().features.crypto && (marketKind === 'CRYPTO' || isCryptoSecid(secid))) {
    const cryptoBars = await fetchCryptoKlines(secid, tf, limitOverride || (tf === 'week' || tf === 'month' ? 120 : 240), options);
    return isReplay && asOfDate ? clipKlineSeriesToCutoff(cryptoBars, asOfDate, tf, 'CRYPTO') : cryptoBars;
  }
  const sym = toTencentSymbol(secid);
  const code = String(secid).split('.').slice(1).join('.');

  // 1. 日K / 周K / 月K（实时态优先腾讯前复权；历史回溯态优先东财 fqt=0 未复权认证，腾讯仅作无 qfq 兜底且不自证）
  if (tf === 'day' || tf === 'week' || tf === 'month') {
    const limit = limitOverride || (tf === 'month' ? 120 : tf === 'week' ? 150 : 500);
    const periodKey = tf === 'month' ? 'month' : tf === 'week' ? 'week' : 'day';
    let tencentReplayFallback = null;
    if (marketKind === 'CN' || marketKind === 'US' || marketKind === 'HK') {
      const tcEnd = isReplay && asOfDate ? asOfDate : '';
      const tcAdjSuffix = isReplay ? '' : ',qfq';
      const endpoints =
        marketKind === 'US'
          ? [
              `https://ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(sym)},${periodKey},,${encodeURIComponent(tcEnd)},${limit}${tcAdjSuffix}`,
              `https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(sym)},${periodKey},,${encodeURIComponent(tcEnd)},${limit}${tcAdjSuffix}`,
            ]
          : [
              `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${encodeURIComponent(sym)},${periodKey},,${encodeURIComponent(tcEnd)},${limit}${tcAdjSuffix}`,
              `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},${periodKey},,${encodeURIComponent(tcEnd)},${Math.min(limit, 320)}${tcAdjSuffix}`,
              `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},${periodKey},,${encodeURIComponent(tcEnd)},${limit}${tcAdjSuffix}`,
            ];

      for (const endpoint of endpoints) {
        try {
          const json = await fetchJson(endpoint, 7500);
          const node = json?.data?.[sym];
          const arr = isReplay
            ? Array.isArray(node?.[periodKey])
              ? node[periodKey]
              : []
            : node?.[`qfq${periodKey}`] || node?.[periodKey] || [];
          if (Array.isArray(arr) && arr.length >= 2) {
            const targetUnit = marketKind === 'CN' ? 'lot' : 'share';
            const raw = arr.map((row) => {
              const closeVal = Number(row[2]);
              const rawAmtWan = toStrictNum(row[8]);
              const amtYuan = marketKind === 'CN' && rawAmtWan != null ? Number((rawAmtWan * 10000).toFixed(2)) : null;
              const norm = normalizeVolume({
                symbol: secid,
                provider: 'tencent',
                endpoint: 'fqkline',
                freq: tf,
                rawVolume: row[5],
                targetUnit,
                amount: amtYuan,
                close: closeVal,
              });
              return {
                date: String(row[0]),
                open: Number(row[1]),
                close: closeVal,
                high: Number(row[3]),
                low: Number(row[4]),
                vol: norm.volume,
                volumeUnit: norm.volumeUnit,
                amt: amtYuan,
              };
            });
            const tcSeries = finalizeKlineSeries(raw, tf);
            if (!isReplay) {
              return tcSeries;
            }
            const clippedTc = asOfDate ? clipKlineSeriesToCutoff(tcSeries, asOfDate, tf, marketKind) : tcSeries;
            // 回放态不得用无未复权认证的腾讯结果截断后续东财 fqt=0 备源；仅暂存已裁剪 <= asOfDate 的兜底序列
            if (clippedTc.length > 0) {
              tencentReplayFallback = clippedTc;
            }
            break;
          }
        } catch {
          // try next endpoint mirror
        }
      }
    }

    // 东财日/周/月K备源（回放态携带 fqt=0 & end=YYYYMMDD，具备明确未复权认证）
    try {
      const klt = tf === 'month' ? 103 : tf === 'week' ? 102 : 101;
      const targetUnit = marketKind === 'CN' ? 'lot' : 'share';
      const json = await fetchEastmoneyJson(
        `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${klt}&fqt=${emFqt}&end=${emEnd}&lmt=${limit}`,
        { headers: HEADERS, timeoutMs: 8000 }
      );
      const kRaw = json?.data?.klines || [];
      const emSeriesRaw = finalizeKlineSeries(
        kRaw
          .map((line) => {
            const p = String(line).split(',');
            if (p.length < 11) return null;
            const closeVal = Number(p[2]);
            const amtVal = toStrictNum(p[6]);
            const norm = normalizeVolume({
              symbol: secid,
              provider: 'eastmoney',
              endpoint: 'kline_get',
              freq: tf,
              rawVolume: p[5],
              targetUnit,
              amount: amtVal,
              close: closeVal,
            });
            return {
              date: p[0],
              open: Number(p[1]),
              close: closeVal,
              high: Number(p[3]),
              low: Number(p[4]),
              vol: norm.volume,
              volumeUnit: norm.volumeUnit,
              amt: amtVal,
              ampPct: round2(p[7]),
              pct: round2(p[8]),
              chg: round2(p[9]),
              turnoverPct: round2(p[10]),
            };
          })
          .filter(Boolean),
        tf
      );
      const emSeries = isReplay && asOfDate ? clipKlineSeriesToCutoff(emSeriesRaw, asOfDate, tf, marketKind) : emSeriesRaw;
      if (isReplay && asOfDate && emFqt === 0 && emSeries.length > 0) {
        Object.defineProperty(emSeries, '_klineMeta', {
          value: {
            adjustMode: 'unadjusted_asof',
            verifiedUnadjusted: true,
            source: 'eastmoney_fqt0_asof',
          },
          enumerable: false,
          configurable: true,
        });
      }
      if (emSeries.length > 0) {
        return emSeries;
      }
      return tencentReplayFallback || emSeries;
    } catch {
      return tencentReplayFallback || [];
    }
  }

  // 2. 分钟级 K 线（60m / 30m / 15m / 5m / 1m）
  const minMap = { '60m': 60, '30m': 30, '15m': 15, '5m': 5, '1m': 1 };
  const minNum = minMap[tf] || 1;
  const limit = limitOverride || 320;
  // Codex #3：回放态必须严格剔除所有 > asOfDate 的未来分钟 bar，绝不因存在单根 <= cutoff 而原样返回整组
  const clipMinuteForReplay = (series) =>
    isReplay && asOfDate ? clipKlineSeriesToCutoff(series, asOfDate, tf, marketKind) : series;
  let earliestRecentBarDate = null;
  let minuteReplayFallback = null;
  const noteRecentCoverageWindow = (series) => {
    if (!isReplay || !asOfDate || !Array.isArray(series) || series.length === 0) return;
    const minDt = String(series[0]?.date || '').slice(0, 10);
    if (minDt && (!earliestRecentBarDate || minDt < earliestRecentBarDate)) {
      earliestRecentBarDate = minDt;
    }
  };

  // 美股：新浪美股分钟 K 线主源（零限频，支持 5/15/30/60 分钟）
  if (marketKind === 'US') {
    try {
      const url = `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/cb/US_MinKService.getMinK?symbol=${encodeURIComponent(code)}&type=${minNum}&___qn=3`;
      const text = await fetchText(url, 9000);
      const m = text.match(/cb\((\[[\s\S]*\])\)\s*;?\s*$/);
      if (m) {
        const rows = JSON.parse(m[1]);
        if (Array.isArray(rows) && rows.length >= 2) {
          const sliced = rows.slice(-limit);
          const mapped = finalizeKlineSeries(
            sliced.map((r) => ({
              date: String(r.d || '').slice(0, 16),
              open: Number(r.o),
              close: Number(r.c),
              high: Number(r.h),
              low: Number(r.l),
              vol: toStrictNum(r.v),
              amt: toStrictNum(r.a),
            })),
            tf
          );
          const clipped = clipMinuteForReplay(mapped);
          if (clipped.length > 0) {
            if (!isReplay) return clipped;
            if (!minuteReplayFallback) minuteReplayFallback = clipped;
          } else {
            noteRecentCoverageWindow(mapped);
          }
        }
      }
    } catch {
      // fallback below
    }
  }

  // A 股：腾讯 mkline 主源（m60/m30/m15/m5/m1 全部稳定 320 根；688*/689* 科创板原量为股，其余为手）
  if (marketKind === 'CN') {
    try {
      const mKey = `m${minNum}`;
      const json = await fetchJson(
        `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${encodeURIComponent(sym)},${mKey},,${limit}`,
        8000
      );
      const arr = json?.data?.[sym]?.[mKey];
      if (Array.isArray(arr) && arr.length >= 2) {
        const mapped = finalizeKlineSeries(
          arr.map((row) => {
            const closeVal = Number(row[2]);
            const norm = normalizeVolume({
              symbol: secid,
              provider: 'tencent',
              endpoint: 'mkline',
              freq: tf,
              rawVolume: row[5],
              targetUnit: 'lot',
              close: closeVal,
            });
            return {
              date: formatTencentMinTime(row[0]),
              open: Number(row[1]),
              close: closeVal,
              high: Number(row[3]),
              low: Number(row[4]),
              vol: norm.volume,
              volumeUnit: norm.volumeUnit,
              amt: toStrictNum(row[7]),
            };
          }),
          tf
        );
        const clipped = clipMinuteForReplay(mapped);
        if (clipped.length > 0) {
          if (!isReplay) return clipped;
          if (!minuteReplayFallback) minuteReplayFallback = clipped;
        } else {
          noteRecentCoverageWindow(mapped);
        }
      }
    } catch {
      // fallback to Sina CN below
    }

    // 新浪 A 股 60m / 30m / 15m / 5m 兜底（全 A 原量均为股，统一折算为手）
    if (minNum === 60 || minNum === 30 || minNum === 15 || minNum === 5) {
      try {
        const rows = await fetchJson(
          `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${encodeURIComponent(sym)}&scale=${minNum}&ma=no&datalen=${limit}`,
          8000
        );
        if (Array.isArray(rows) && rows.length >= 2) {
          const mapped = finalizeKlineSeries(
            rows.map((r) => {
              const closeVal = Number(r.close);
              const norm = normalizeVolume({
                symbol: secid,
                provider: 'sina',
                endpoint: 'cn_market_data',
                freq: tf,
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
                vol: norm.volume,
                volumeUnit: norm.volumeUnit,
                amt: null,
              };
            }),
            tf
          );
          const clipped = clipMinuteForReplay(mapped);
          if (clipped.length > 0) {
            if (!isReplay) return clipped;
            if (!minuteReplayFallback) minuteReplayFallback = clipped;
          } else {
            noteRecentCoverageWindow(mapped);
          }
        }
      } catch {
        // fallback to EastMoney below
      }
    }
  }

  // 港股或其他兜底：先试东财 klt=60/15/1（回放态带 fqt=0 & end=YYYYMMDD），再仅在非回放态由腾讯 1m 分时聚合
  try {
    const targetUnit = marketKind === 'CN' ? 'lot' : 'share';
    const json = await fetchEastmoneyJson(
      `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${minNum}&fqt=${emFqt}&end=${emEnd}&lmt=${limit}`,
      { headers: HEADERS, timeoutMs: 7000 }
    );
    const kRaw = json?.data?.klines || [];
    if (kRaw.length >= (isReplay ? 1 : 2)) {
      const mapped = finalizeKlineSeries(
        kRaw
          .map((line) => {
            const p = String(line).split(',');
            if (p.length < 7) return null;
            const closeVal = Number(p[2]);
            const amtVal = toStrictNum(p[6]);
            const norm = normalizeVolume({
              symbol: secid,
              provider: 'eastmoney',
              endpoint: 'kline_get',
              freq: tf,
              rawVolume: p[5],
              targetUnit,
              amount: amtVal,
              close: closeVal,
            });
            return {
              date: p[0],
              open: Number(p[1]),
              close: closeVal,
              high: Number(p[3]),
              low: Number(p[4]),
              vol: norm.volume,
              volumeUnit: norm.volumeUnit,
              amt: amtVal,
            };
          })
          .filter(Boolean),
        tf
      );
      const clipped = clipMinuteForReplay(mapped);
      if (clipped.length > 0) {
        if (isReplay && asOfDate && emFqt === 0) {
          Object.defineProperty(clipped, '_klineMeta', {
            value: {
              adjustMode: 'unadjusted_asof',
              verifiedUnadjusted: true,
              source: 'eastmoney_fqt0_asof',
            },
            enumerable: false,
            configurable: true,
          });
        }
        return clipped;
      }
      noteRecentCoverageWindow(mapped);
    }
  } catch {
    // final fallback for HK 1m (live mode only)
  }

  if (marketKind === 'HK' && !isReplay) {
    try {
      const intra = await fetchTencentIntradayCNHK(secid, 'HK', 240);
      if (intra.available && intra.points.length >= 2) {
        const grouped = [];
        for (let i = 0; i < intra.points.length; i += minNum) {
          const sl = intra.points.slice(i, i + minNum);
          grouped.push({
            date: `${intra.tradeDate} ${sl[sl.length - 1].t}`,
            open: sl[0].p,
            close: sl[sl.length - 1].p,
            high: Math.max(...sl.map((x) => x.p)),
            low: Math.min(...sl.map((x) => x.p)),
            vol: sl.reduce((s, x) => s + x.v, 0),
            amt: null,
          });
        }
        return finalizeKlineSeries(grouped, tf);
      }
    } catch {
      return [];
    }
  }

  if (isReplay && minuteReplayFallback && minuteReplayFallback.length > 0) {
    return clipMinuteForReplay(minuteReplayFallback);
  }

  const emptyOut = [];
  if (isReplay && asOfDate) {
    Object.defineProperty(emptyOut, '_klineMeta', {
      value: earliestRecentBarDate
        ? {
            adjustMode: 'unavailable',
            verifiedUnadjusted: false,
            source: 'coverage_limited',
            coverageLimited: true,
            coverageReason: 'historical_minute_window_exceeded',
            earliestAvailableDate: earliestRecentBarDate,
            coverageMessage: `历史分钟K线回溯超出上游窗口覆盖（最早可用 ${earliestRecentBarDate}，目标截面 ${asOfDate}）`,
          }
        : {
            adjustMode: 'unavailable',
            verifiedUnadjusted: false,
            source: 'replay_kline_asof',
            coverageLimited: false,
            coverageReason: 'upstream_empty_or_unavailable',
          },
      enumerable: false,
      configurable: true,
    });
  }
  return emptyOut;
}

/**
 * 抓取近期前复权日K（兼容旧调用方，直接委托给多周期引擎）
 */
async function fetchDailyKlinesRobust(secid, marketKind, limit = 25) {
  return fetchMultiTimeframeKlines(secid, marketKind, 'day', limit);
}

/**
 * 带并发上限的批量异步执行
 */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      try {
        results[current] = await fn(items[current], current);
      } catch (err) {
        results[current] = { error: err.message };
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * 获取完整跨市场实时盯盘看板数据（指数 + 全部自选实时行情 + 分时成交量曲线 + 中美联动剪刀差）
 */
async function fetchWatchlistLiveBoard(options = {}) {
  const fetchedAt = nowOffsetISO();
  const config = loadWatchlistConfig(options.workspaceId ? { workspaceId: options.workspaceId } : {});
  const items = Array.isArray(options.items) ? options.items.map(sanitizeWatchlistItem).filter(Boolean) : config.items;
  const crossPairsConfig = Array.isArray(options.crossPairs) ? options.crossPairs : config.crossPairs || DEFAULT_CROSS_PAIRS;

  // 历史回放态防前视铁律：严禁返回晚于 asOfDate 的任何实时报价、分时、雪球补充或美股盘前盘后
  const replay = resolveReplayGuard(options);
  if (replay.replayActive) {
    if (options.strictRejectOnReplay === true) {
      throw Object.assign(
        new Error(
          replay.asOfDate
            ? `历史回放态（截至 ${replay.asOfDate}）禁止拉取实时自选看板`
            : '历史回放态禁止拉取实时自选看板'
        ),
        { statusCode: 403, code: 'REPLAY_ACTION_BLOCKED', blocked: true, replayMuted: true }
      );
    }
    const cutoff = replay.asOfDate;
    const mutedItems = items.map((item) => ({
      ...item,
      sourceTier: 'replay_muted',
      barDate: null,
      quoteNote: cutoff ? `历史回放态（截至 ${cutoff}）已静默实时报价，请进入历史K线查看` : '历史回放态已静默实时报价',
      price: null,
      preClose: null,
      open: null,
      high: null,
      low: null,
      pct: null,
      chg: null,
      volume: null,
      amount: null,
      amountYi: null,
      amountUsdM: null,
      amountUsdB: null,
      amplitudePct: null,
      turnoverPct: null,
      peTtm: null,
      volumeRatio: null,
      pb: null,
      totalCapYi: null,
      totalCapUsdB: null,
      closePosPct: null,
      extendedQuote: null,
      xueqiuFollowers: null,
      dividendYield: null,
      intraday: {
        available: false,
        barCount: 0,
        preClose: null,
        tradeDate: cutoff || '',
        tradeDateVerified: false,
        points: [],
        mutedByReplay: true,
        reason: '历史回放态已静默当日盘口分时',
      },
      quoteProvenance: makeProvenance({
        timeKind: 'time_unknown',
        quoteTime: null,
        quoteDate: null,
        quoteTimezone: getQuoteTimezoneForMarket(item.marketKind, item.exchange || item.secid),
        priceSource: 'replay_muted',
        fallbackChain: [],
        isMarketClosed: null,
        note: cutoff ? `回放截点 ${cutoff}，严禁返回未来实时行情` : '回放态严禁返回实时行情',
      }),
    }));
    const mutedCrossPairs = crossPairsConfig.map((pair) => ({
      ...pair,
      usLegs: [],
      cnLegs: [],
      usAvgPct: null,
      cnAvgPct: null,
      spreadPct: null,
      signal: '历史回放态已静默实时剪刀差',
      signalTone: 'muted',
      timingWarning: {
        level: 'info',
        reason: cutoff ? `历史回放态（截至 ${cutoff}）已静默实时跨市场剪刀差` : '历史回放态已静默实时跨市场剪刀差',
        usDates: [],
        cnDates: [],
        hasUnknownLeg: false,
        hasFallbackLeg: false,
      },
    }));
    return {
      ok: true,
      workspaceRoot: config.workspaceRoot,
      fetchedAt,
      replayMode: true,
      replayBlocked: true,
      asOfDate: cutoff,
      replayNotice: cutoff
        ? `历史回放态（截至 ${cutoff}）：已阻断实时报价、盘中分时、雪球补充与定点补数`
        : '历史回放态：已阻断实时报价、盘中分时、雪球补充与定点补数',
      benchmarks: [],
      items: mutedItems,
      crossPairs: mutedCrossPairs,
      summary: {
        total: mutedItems.length,
        cnCount: mutedItems.filter((x) => x.marketKind === 'CN').length,
        usCount: mutedItems.filter((x) => x.marketKind === 'US').length,
        hkCount: mutedItems.filter((x) => x.marketKind === 'HK').length,
        globalCount: mutedItems.filter((x) => ['TW', 'KR', 'FR', 'UK', 'JP', 'DE'].includes(x.marketKind)).length,
        futCount: mutedItems.filter((x) => x.marketKind === 'FUT').length,
        cryptoCount: mutedItems.filter((x) => x.marketKind === 'CRYPTO').length,
        upCount: 0,
        downCount: 0,
      },
    };
  }

  const includeIntraday = options.includeIntraday !== false;
  const deps = options._deps && typeof options._deps === 'object' ? options._deps : {};
  const refNow = deps.now ? new Date(deps.now) : options.now ? new Date(options.now) : new Date();

  const quoteFields = 'f2,f3,f4,f5,f6,f7,f8,f9,f10,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23,f124,f148,f292,f297';
  const cnItems = items.filter((x) => x.marketKind === 'CN');
  const globalNonCryptoItems = items.filter((x) => !isCryptoSecid(x.secid) && x.marketKind !== 'CN');
  const cryptoItems = items.filter((x) => isCryptoSecid(x.secid));

  const fetchEmRawMap =
    typeof deps.fetchEmRawMap === 'function'
      ? deps.fetchEmRawMap
      : async (secidList) => {
          const m = new Map();
          if (!secidList || secidList.length === 0) return m;
          const qRes = await fetchEastmoneyJson(
            `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=${quoteFields}&secids=${encodeURIComponent(secidList.join(','))}`,
            { headers: HEADERS, timeoutMs: 8000 }
          ).catch(() => null);
          for (const row of qRes?.data?.diff || []) {
            m.set(`${row.f13}.${row.f12}`, row);
          }
          return m;
        };

  const fetchBenchmarksFn = typeof deps.fetchCrossMarketBenchmarks === 'function' ? deps.fetchCrossMarketBenchmarks : fetchCrossMarketBenchmarks;
  const routeCnQuotesFn = typeof deps.routeCnQuotesBatch === 'function' ? deps.routeCnQuotesBatch : routeCnQuotesBatch;
  const routeGlobalQuotesFn = typeof deps.routeGlobalEquityQuotes === 'function' ? deps.routeGlobalEquityQuotes : routeGlobalEquityQuotes;
  const fetchCryptoFn = typeof deps.fetchCryptoTickers === 'function' ? deps.fetchCryptoTickers : fetchCryptoTickers;
  const fetchXueqiuFn = typeof deps.fetchXueqiuSupplementQuotes === 'function' ? deps.fetchXueqiuSupplementQuotes : fetchXueqiuSupplementQuotes;
  const fetchUsExtendedFn = typeof deps.fetchUsExtendedQuotesBatch === 'function' ? deps.fetchUsExtendedQuotesBatch : fetchUsExtendedQuotesBatch;

  const [benchmarksRes, cnRouted, globalRoutedMap, cryptoMap, xueqiuSuppMap, usFreeExtMap] = await Promise.all([
    fetchBenchmarksFn().catch(() => []),
    cnItems.length > 0
      ? routeCnQuotesFn(
          cnItems.map((x) => x.secid),
          fetchEmRawMap
        ).catch(() => ({ map: new Map(), sourceTier: 'free' }))
      : Promise.resolve({ map: new Map(), sourceTier: 'free' }),
    globalNonCryptoItems.length > 0
      ? routeGlobalQuotesFn(globalNonCryptoItems, (subItems) =>
          fetchEmRawMap((subItems || []).map((x) => x.secid))
        ).catch(() => new Map())
      : Promise.resolve(new Map()),
    cryptoItems.length > 0
      ? fetchCryptoFn(cryptoItems.map((c) => cryptoPairFromSecid(c.secid))).catch(() => new Map())
      : Promise.resolve(new Map()),
    fetchXueqiuFn(
      items.filter((x) => !isCryptoSecid(x.secid)).map((x) => x.secid),
      { timeoutMs: 3600 }
    ).catch(() => new Map()),
    globalNonCryptoItems.some((x) => x.marketKind === 'US')
      ? fetchUsExtendedFn(globalNonCryptoItems, { timeoutMs: 4200 }).catch(() => new Map())
      : Promise.resolve(new Map()),
  ]);

  const quoteBySecid = new Map([...(cnRouted.map || new Map()).entries(), ...(globalRoutedMap || new Map()).entries()]);

  const intradayList =
    includeIntraday && items.length > 0
      ? await mapWithConcurrency(items, 6, async (it) => {
          if (typeof deps.fetchIntraday === 'function') {
            return deps.fetchIntraday(it);
          }
          const q = quoteBySecid.get(it.secid);
          const preCloseHint =
            q?.preClose ?? (q && q.f18 !== '-' && q.f18 !== undefined ? Number(q.f18) : cryptoMap.get(cryptoPairFromSecid(it.secid))?.preClose ?? null);
          if (it.marketKind === 'CN') {
            return routeCnIntraday(it.secid, () => fetchIntradayWithVolume(it.secid, it.marketKind, 72, preCloseHint, 5));
          }
          return fetchIntradayWithVolume(it.secid, it.marketKind, 72, preCloseHint, 5);
        })
      : items.map(() => null);

  const enrichedItems = items.map((item, idx) => {
    const intra = intradayList[idx] && !intradayList[idx].error ? intradayList[idx] : null;
    if (isCryptoSecid(item.secid)) {
      const cLive = cryptoMap.get(cryptoPairFromSecid(item.secid)) || {};
      const hasCryptoDirect = cLive.price != null;
      const intraLast = intra?.points?.length ? round2(intra.points[intra.points.length - 1]?.p) : null;
      const usedCryptoIntra = !hasCryptoDirect && intraLast != null;
      const cryptoPrice = hasCryptoDirect ? cLive.price : intraLast;
      const fallbackChain = usedCryptoIntra ? ['crypto_ticker:empty', `${intra?.source || 'crypto_intraday'}:ok`] : [];
      const quoteProvenance = buildWatchlistRowProvenance({
        item,
        price: cryptoPrice,
        cryptoLive: hasCryptoDirect ? cLive : null,
        intraday: usedCryptoIntra ? intra : null,
        selectedSource: hasCryptoDirect ? 'crypto' : usedCryptoIntra ? 'intraday_last' : 'none',
        fallbackChain,
        now: refNow,
      });
      return {
        ...item,
        sourceTier: cLive.sourceTier || 'free',
        barDate: quoteProvenance.quoteDate,
        quoteProvenance,
        price: cryptoPrice,
        preClose: cLive.preClose ?? null,
        open: cLive.open ?? null,
        high: cLive.high ?? null,
        low: cLive.low ?? null,
        pct: cLive.pct ?? null,
        chg: cLive.chg ?? null,
        volume: cLive.volume ?? null,
        amount: null,
        amountYi: null,
        amountUsdM: cLive.amountUsdM ?? null,
        amountUsdB: cLive.amountUsdB ?? null,
        amplitudePct: cLive.amplitudePct ?? null,
        turnoverPct: null,
        peTtm: null,
        volumeRatio: null,
        pb: null,
        totalCapYi: null,
        totalCapUsdB: null,
        closePosPct:
          cryptoPrice != null && cLive.high != null && cLive.low != null && cLive.high > cLive.low
            ? round2(((cryptoPrice - cLive.low) / (cLive.high - cLive.low)) * 100)
            : null,
        intraday: intra,
      };
    }
    const q = quoteBySecid.get(item.secid);
    const xq = xueqiuSuppMap.get(item.secid) || null;
    const usFree = usFreeExtMap.get(item.secid) || null;
    const isUS = item.marketKind === 'US';
    const isCustomNorm = Boolean(q && q.sourceTier === 'custom');

    const directCustomPrice = isCustomNorm ? q.price ?? null : null;
    const directEmPrice = !isCustomNorm && q && q.f2 !== '-' ? round2(q.f2) : null;
    const directPrice = isCustomNorm ? directCustomPrice : directEmPrice;
    const intraLastPrice = intra?.points?.length ? round2(intra.points[intra.points.length - 1]?.p) : null;

    const usedIntradayFallback = directPrice == null && intraLastPrice != null;
    const usedUsFreeFallback = directPrice == null && !usedIntradayFallback && usFree?.price != null;
    const usedXqFallback = directPrice == null && !usedIntradayFallback && !usedUsFreeFallback && xq?.price != null;

    const price =
      directPrice != null
        ? directPrice
        : usedIntradayFallback
        ? intraLastPrice
        : usedUsFreeFallback
        ? usFree.price
        : usedXqFallback
        ? xq.price
        : null;

    const basePreClose = isCustomNorm ? q.preClose ?? null : q && q.f18 !== '-' ? round2(q.f18) : intra?.preClose ?? null;
    const preClose = basePreClose != null ? basePreClose : usFree?.preClose ?? xq?.preClose ?? null;
    const pct = usedUsFreeFallback
      ? usFree?.pct ?? (price != null && preClose ? round2(((price - preClose) / preClose) * 100) : null)
      : usedXqFallback
      ? xq?.pct ?? (price != null && preClose ? round2(((price - preClose) / preClose) * 100) : null)
      : isCustomNorm
      ? q.pct ?? null
      : !usedIntradayFallback && q && q.f3 !== '-'
      ? round2(q.f3)
      : price != null && preClose
      ? round2(((price - preClose) / preClose) * 100)
      : null;
    const chg = usedUsFreeFallback
      ? usFree?.chg ?? (price != null && preClose != null ? round2(price - preClose) : null)
      : usedXqFallback
      ? xq?.chg ?? (price != null && preClose != null ? round2(price - preClose) : null)
      : isCustomNorm
      ? q.chg ?? null
      : !usedIntradayFallback && q && q.f4 !== '-'
      ? round2(q.f4)
      : price != null && preClose != null
      ? round2(price - preClose)
      : null;
    const high = (isCustomNorm ? q.high ?? null : q && q.f15 !== '-' ? round2(q.f15) : null) ?? usFree?.high ?? xq?.high ?? null;
    const low = (isCustomNorm ? q.low ?? null : q && q.f16 !== '-' ? round2(q.f16) : null) ?? usFree?.low ?? xq?.low ?? null;
    const open = (isCustomNorm ? q.open ?? null : q && q.f17 !== '-' ? round2(q.f17) : null) ?? usFree?.open ?? xq?.open ?? null;
    const rawVol = (isCustomNorm ? q.volume ?? null : q && q.f5 !== '-' ? Number(q.f5) : null) ?? usFree?.volume ?? xq?.volume ?? null;
    const rawAmt = (isCustomNorm ? q.amount ?? null : q && q.f6 !== '-' ? Number(q.f6) : null) ?? xq?.amount ?? null;
    const rawCap = (isCustomNorm ? q.totalCap ?? null : q && q.f20 !== '-' ? Number(q.f20) : null) ?? xq?.marketCap ?? null;

    const fallbackChain = [];
    let selectedSource = 'none';
    if (isCustomNorm && directCustomPrice != null) {
      selectedSource = 'custom';
    } else if (!isCustomNorm && directEmPrice != null) {
      selectedSource = 'eastmoney_direct';
    } else if (usedIntradayFallback) {
      const intraSrc = intra?.source || (isUS ? 'sina_intraday' : 'tencent_intraday');
      fallbackChain.push('eastmoney_direct:empty', `${intraSrc}:ok`);
      selectedSource = 'intraday_last';
    } else if (usedUsFreeFallback) {
      const usSrc = usFree.source === 'sina' ? 'sina_us_supplement' : 'cnbc_us_supplement';
      fallbackChain.push('eastmoney_direct:empty');
      if (includeIntraday) fallbackChain.push('intraday:empty');
      fallbackChain.push(`${usSrc}:ok`);
      selectedSource = 'us_free';
    } else if (usedXqFallback) {
      fallbackChain.push('eastmoney_direct:empty');
      if (includeIntraday) fallbackChain.push('intraday:empty');
      fallbackChain.push('xueqiu_supplement:ok');
      selectedSource = 'xueqiu';
    }

    const quoteProvenance = buildWatchlistRowProvenance({
      item,
      price,
      emRow: selectedSource === 'eastmoney_direct' ? q : null,
      customQuote: selectedSource === 'custom' ? q : null,
      intraday: selectedSource === 'intraday_last' ? intra : null,
      usFree: selectedSource === 'us_free' ? usFree : null,
      xueqiu: selectedSource === 'xueqiu' ? xq : null,
      selectedSource,
      fallbackChain,
      now: refNow,
    });

    const closePosPct =
      price != null && high != null && low != null && high > low
        ? round2(((price - low) / (high - low)) * 100)
        : null;

    const xqExtQuote =
      xq && (xq.extendedPrice != null || (isUS && xq.marketStatus))
        ? {
            session: xq.extendedSession,
            label: xq.extendedLabel || (xq.extendedPrice != null ? '盘前/盘后' : ''),
            price: xq.extendedPrice,
            pct: xq.extendedPct,
            chg: xq.extendedChg,
            time: xq.extendedTime || '',
            quoteTime: xq.extendedQuoteTime || null,
            marketStatus: xq.marketStatus || '',
            delayDesc: xq.delayDesc || '雪球补充',
            source: 'xueqiu',
          }
        : null;
    const extendedQuote = pickBestExtendedQuote(usFree?.extendedQuote || null, xqExtQuote);

    return {
      ...item,
      name: (isCustomNorm ? q.name : q?.f14) || xq?.name || item.name,
      sourceTier: isCustomNorm ? 'custom' : usedXqFallback ? 'xueqiu_supplement' : 'free',
      barDate: quoteProvenance.quoteDate,
      quoteProvenance,
      quoteNote: isCustomNorm
        ? q.quoteNote ?? null
        : usedIntradayFallback
        ? '直接报价缺失，已回退至分时末点'
        : usedUsFreeFallback
        ? `免登录公开补充行情 (${usFree?.source || 'cnbc'})`
        : usedXqFallback
        ? `雪球补充行情 (${xq.delayDesc || '个人版'})`
        : null,
      price,
      preClose,
      open,
      high,
      low,
      pct,
      chg,
      volume: Number.isFinite(rawVol) ? rawVol : null,
      amount: Number.isFinite(rawAmt) ? rawAmt : null,
      amountYi: isUS ? null : toYi(rawAmt),
      amountUsdM: isUS ? toMillion(rawAmt) : null,
      amountUsdB: isUS ? toBillion(rawAmt) : null,
      amplitudePct: (isCustomNorm ? q.amplitudePct : q && q.f7 !== '-' ? round2(q.f7) : null) ?? xq?.amplitudePct ?? null,
      turnoverPct: (isCustomNorm ? q.turnoverPct : q && q.f8 !== '-' ? round2(q.f8) : null) ?? xq?.turnoverPct ?? null,
      peTtm: (isCustomNorm ? q.peTtm : q && q.f9 !== '-' ? round2(q.f9) : null) ?? xq?.peTtm ?? null,
      volumeRatio: (isCustomNorm ? q.volumeRatio : q && q.f10 !== '-' ? round2(q.f10) : null) ?? xq?.volumeRatio ?? null,
      pb: (isCustomNorm ? q.pb : q && q.f23 !== '-' ? round2(q.f23) : null) ?? xq?.pb ?? null,
      totalCapYi: isUS ? null : toYi(rawCap),
      totalCapUsdB: isUS ? toBillion(rawCap) : null,
      closePosPct,
      extendedQuote,
      xueqiuFollowers: xq?.followers ?? null,
      dividendYield: xq?.dividendYield ?? null,
      intraday: intra,
    };
  });

  // 计算跨市场联动组实时剪刀差（美股龙头均值 vs A股映射均值）+ 时点一致性告警
  const bySecid = new Map(enrichedItems.map((x) => [x.secid, x]));
  const crossPairs = crossPairsConfig.map((pair) => {
    const usLegs = (pair.usSecids || []).map((s) => bySecid.get(s)).filter(Boolean);
    const cnLegs = (pair.cnSecids || []).map((s) => bySecid.get(s)).filter(Boolean);
    const usPcts = usLegs.map((x) => x.pct).filter((v) => v != null);
    const cnPcts = cnLegs.map((x) => x.pct).filter((v) => v != null);
    const usAvgPct = usPcts.length ? round2(avg(usPcts)) : null;
    const cnAvgPct = cnPcts.length ? round2(avg(cnPcts)) : null;
    const spreadPct = usAvgPct != null && cnAvgPct != null ? round2(cnAvgPct - usAvgPct) : null;
    const timingWarning = buildCrossPairTimingWarning(usLegs, cnLegs);

    let signal = '数据待同步';
    let signalTone = 'muted';
    if (usAvgPct != null && cnAvgPct != null) {
      if (usAvgPct >= 1.5 && cnAvgPct >= 1.5) {
        signal = '中美共振走强';
        signalTone = 'crimson';
      } else if (usAvgPct >= 1.5 && cnAvgPct < 0.3) {
        signal = '美强A弱 · 警惕159兑现/192背离';
        signalTone = 'amber';
      } else if (usAvgPct <= -1.2 && cnAvgPct >= 0.8) {
        signal = '美弱A强 · 独立韧性（观察192）';
        signalTone = 'teal';
      } else if (usAvgPct <= -1.5 && cnAvgPct <= -1.5) {
        signal = '中美共振回撤 · 严守止损线';
        signalTone = 'emerald';
      } else if (Math.abs(spreadPct || 0) >= 2.5) {
        signal = spreadPct > 0 ? 'A股超额走强' : 'A股明显滞涨';
        signalTone = 'navy';
      } else {
        signal = '联动平稳震荡';
        signalTone = 'muted';
      }
    }

    return {
      ...pair,
      usLegs: usLegs.map((x) => ({
        secid: x.secid,
        code: x.code,
        name: x.name,
        price: x.price,
        pct: x.pct,
        quoteDate: x.quoteProvenance?.quoteDate ?? null,
        timeKind: x.quoteProvenance?.timeKind ?? 'time_unknown',
      })),
      cnLegs: cnLegs.map((x) => ({
        secid: x.secid,
        code: x.code,
        name: x.name,
        price: x.price,
        pct: x.pct,
        quoteDate: x.quoteProvenance?.quoteDate ?? null,
        timeKind: x.quoteProvenance?.timeKind ?? 'time_unknown',
      })),
      usAvgPct,
      cnAvgPct,
      spreadPct,
      signal,
      signalTone,
      timingWarning,
    };
  });

  const cnCount = enrichedItems.filter((x) => x.marketKind === 'CN').length;
  const usCount = enrichedItems.filter((x) => x.marketKind === 'US').length;
  const hkCount = enrichedItems.filter((x) => x.marketKind === 'HK').length;
  const globalCount = enrichedItems.filter((x) => ['TW', 'KR', 'FR', 'UK', 'JP', 'DE'].includes(x.marketKind)).length;
  const futCount = enrichedItems.filter((x) => x.marketKind === 'FUT').length;
  const cryptoCount = enrichedItems.filter((x) => x.marketKind === 'CRYPTO').length;

  return {
    ok: true,
    workspaceRoot: config.workspaceRoot,
    fetchedAt,
    benchmarks: benchmarksRes || [],
    items: enrichedItems,
    crossPairs,
    summary: {
      total: enrichedItems.length,
      cnCount,
      usCount,
      hkCount,
      globalCount,
      futCount,
      cryptoCount,
      upCount: enrichedItems.filter((x) => (x.pct ?? 0) > 0).length,
      downCount: enrichedItems.filter((x) => (x.pct ?? 0) < 0).length,
    },
  };
}

/**
 * 专用历史回放 K 线读取入口：严禁触碰任何实时报价、实时分时、雪球或盘前盘后抓取
 */
async function fetchHistoricalSecurityChart(secid, timeframe = 'day', asOfDate, options = {}) {
  const cleanSecid = String(secid || '').trim();
  if (isUnsupportedAssetSecid(cleanSecid)) {
    throw Object.assign(new Error('当前版本不支持该资产类型'), { statusCode: 400 });
  }
  if (!VALID_SECID_RE.test(cleanSecid)) {
    throw Object.assign(new Error('无效的证券或资产代码 secid'), { statusCode: 400 });
  }
  const cutoff = asOfDate ? String(asOfDate).trim().replace(/\//g, '-').slice(0, 10) : '';
  if (!cutoff || !isValidCalendarDate(cutoff)) {
    throw Object.assign(new Error('历史回放接口缺少合法的 asOfDate 参数 (YYYY-MM-DD)'), { statusCode: 400 });
  }
  const tf = normalizeKlineTimeframe(timeframe);
  const meta = inferMetaFromSecid(cleanSecid);
  const fetchKlinesFn =
    typeof options?._deps?.fetchMultiTimeframeKlines === 'function'
      ? options._deps.fetchMultiTimeframeKlines
      : fetchMultiTimeframeKlines;
  const rawKlines = await fetchKlinesFn(cleanSecid, meta.marketKind, tf, options.limit || null, {
    asOfDate: cutoff,
    replayOnly: true,
  }).catch(() => []);
  const klines = clipKlineSeriesToCutoff(rawKlines, cutoff, tf, meta.marketKind);

  const klineMeta = klines?._klineMeta || rawKlines?._klineMeta || null;
  const hasVerifiedUnadjusted = klineMeta?.adjustMode === 'unadjusted_asof';
  const resolvedAdjustMode =
    klines.length === 0
      ? 'unavailable'
      : hasVerifiedUnadjusted
      ? 'unadjusted_asof'
      : klineMeta?.adjustMode || 'unverified';
  const resolvedVerified = Boolean(klineMeta?.verifiedUnadjusted && hasVerifiedUnadjusted);

  return {
    ok: true,
    fetchedAt: nowOffsetISO(),
    replayMode: true,
    timeframe: tf,
    asOfDate: cutoff,
    secid: cleanSecid,
    code: meta.code,
    secuCode: meta.secuCode,
    marketKind: meta.marketKind,
    currency: meta.currency,
    sourceTier: 'replay_history',
    wsUrl: null,
    realtimeWsUrl: null,
    name: meta.name || meta.code,
    ...(klineMeta?.coverageLimited
      ? {
          coverageLimited: true,
          coverageReason: klineMeta.coverageReason || 'historical_minute_window_exceeded',
          coverageMessage: klineMeta.coverageMessage || null,
          earliestAvailableDate: klineMeta.earliestAvailableDate || null,
        }
      : klines.length === 0 && klineMeta?.coverageReason
      ? {
          coverageLimited: false,
          coverageReason: klineMeta.coverageReason,
        }
      : {}),
    quoteMeta: {
      verified: resolvedVerified,
      isFallbackKline: klines.length > 0,
      source: klineMeta?.source || 'replay_kline_asof',
      adjustMode: resolvedAdjustMode,
      replayAnchor: cutoff,
      observedAt: nowOffsetISO(),
      tradeDate: klines.length > 0 ? String(klines[klines.length - 1].date || '').slice(0, 10) : null,
      ...(klineMeta?.coverageLimited
        ? {
            coverageLimited: true,
            coverageReason: klineMeta.coverageReason || 'historical_minute_window_exceeded',
            coverageMessage: klineMeta.coverageMessage || null,
            earliestAvailableDate: klineMeta.earliestAvailableDate || null,
          }
        : klines.length === 0 && klineMeta?.coverageReason
        ? {
            coverageLimited: false,
            coverageReason: klineMeta.coverageReason,
          }
        : {}),
    },
    quote: null,
    intraday: {
      available: false,
      barCount: 0,
      preClose: null,
      tradeDate: cutoff,
      points: [],
      mutedByReplay: true,
      reason: '历史回溯态已静默当日盘口分时',
    },
    klines,
  };
}

/**
 * 获取单只自选股完整弹窗详情：高清分时成交量 + 长周期多级别 K 线（月K/周K/500日K/60m/30m/15m/5m/1m）+ 均线技术面
 */
async function fetchSecurityDetailChart(secid, timeframe = 'day', options = {}) {
  const replay = resolveReplayGuard(options);
  if (replay.replayActive) {
    if (replay.asOfDate) {
      return fetchHistoricalSecurityChart(secid, timeframe, replay.asOfDate, options);
    }
    throw Object.assign(new Error('历史回放态缺少截点日期 asOfDate，已拒绝返回实时详情'), {
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
    });
  }
  const cleanSecid = String(secid || '').trim();
  if (isUnsupportedAssetSecid(cleanSecid)) {
    throw Object.assign(new Error('当前版本不支持该资产类型'), { statusCode: 400 });
  }
  if (!VALID_SECID_RE.test(cleanSecid)) {
    throw Object.assign(new Error('无效的证券或资产代码 secid'), { statusCode: 400 });
  }
  const tf = normalizeKlineTimeframe(timeframe);
  const meta = inferMetaFromSecid(cleanSecid);

  const quoteFields = 'f2,f3,f4,f5,f6,f7,f8,f9,f10,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23,f124,f148,f292,f297';

  let q = null;
  let cLive = null;
  let routedCustomQ = null;
  const fetchEmSingleMap = async (secidList) => {
    const m = new Map();
    if (!secidList || !secidList.length) return m;
    const qData = await fetchEastmoneyJson(
      `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=${quoteFields}&secids=${encodeURIComponent(secidList.join(','))}`,
      { headers: HEADERS, timeoutMs: 8000 }
    ).catch(() => null);
    const row = qData?.data?.diff?.[0];
    if (row) m.set(`${row.f13}.${row.f12}`, row);
    return m;
  };

  if (isCryptoSecid(cleanSecid)) {
    const cm = await fetchCryptoTickers([cryptoPairFromSecid(cleanSecid)]).catch(() => new Map());
    cLive = cm.get(cryptoPairFromSecid(cleanSecid)) || null;
  } else if (meta.marketKind === 'CN') {
    const routed = await routeCnQuotesBatch([cleanSecid], fetchEmSingleMap).catch(() => ({ map: new Map() }));
    const hit = routed.map.get(cleanSecid) || null;
    if (hit && hit.sourceTier === 'custom') routedCustomQ = hit;
    else q = hit;
  } else {
    const gMap = await routeGlobalEquityQuotes([{ secid: cleanSecid, code: meta.code, marketKind: meta.marketKind }], (sub) =>
      fetchEmSingleMap((sub || []).map((x) => x.secid))
    ).catch(() => new Map());
    const hit = gMap.get(cleanSecid) || null;
    if (hit && hit.sourceTier === 'custom') routedCustomQ = hit;
    else q = hit;
  }
  const preCloseHint = routedCustomQ?.preClose ?? cLive?.preClose ?? (q && q.f18 !== '-' ? Number(q.f18) : null);

  const [intraRes, klinesRes, xqSingleRes, usDetailRes] = await Promise.allSettled([
    meta.marketKind === 'CN'
      ? routeCnIntraday(cleanSecid, () => fetchIntradayWithVolume(cleanSecid, meta.marketKind, 130, preCloseHint, 1))
      : fetchIntradayWithVolume(cleanSecid, meta.marketKind, 130, preCloseHint, 1),
    fetchMultiTimeframeKlines(cleanSecid, meta.marketKind, tf),
    !isCryptoSecid(cleanSecid)
      ? fetchXueqiuSupplementQuotes([cleanSecid], { timeoutMs: 3200 }).catch(() => new Map())
      : Promise.resolve(new Map()),
    meta.marketKind === 'US'
      ? fetchUsExtendedQuoteDetail(cleanSecid).catch(() => null)
      : Promise.resolve(null),
  ]);

  const intraday = intraRes.status === 'fulfilled' ? intraRes.value : { available: false, barCount: 0, points: [] };
  const klines = klinesRes.status === 'fulfilled' ? klinesRes.value : [];
  const xqDetail = xqSingleRes.status === 'fulfilled' ? xqSingleRes.value.get(cleanSecid) || null : null;
  const usExtendedDetail = usDetailRes.status === 'fulfilled' ? usDetailRes.value : null;

  const closes = klines.map((k) => k.close);
  const useCustomGroup = Boolean(routedCustomQ);
  const hasLiveDirectQuote = Boolean(
    (useCustomGroup && routedCustomQ.price != null && Number.isFinite(Number(routedCustomQ.price))) ||
      (cLive && cLive.price != null && Number.isFinite(Number(cLive.price))) ||
      (q && q.f2 !== '-' && q.f2 != null && Number.isFinite(Number(q.f2)) && Number(q.f2) > 0)
  );
  const isFallbackKlineQuote = !hasLiveDirectQuote && closes.length > 0 && Number.isFinite(Number(closes[closes.length - 1]));
  const price = useCustomGroup
    ? routedCustomQ.price ?? null
    : cLive
    ? cLive.price ?? null
    : q && q.f2 !== '-'
    ? round2(q.f2)
    : closes[closes.length - 1] ?? null;
  const lastKlineDate = klines.length > 0 ? String(klines[klines.length - 1].date || '').slice(0, 10) : null;
  const detailFallbackChain = isFallbackKlineQuote ? ['eastmoney_direct:empty', 'kline_close_fallback:ok'] : [];
  const detailSelectedSource = useCustomGroup
    ? routedCustomQ.price != null
      ? 'custom'
      : isFallbackKlineQuote
      ? 'kline_close_fallback'
      : 'none'
    : cLive
    ? cLive.price != null
      ? 'crypto'
      : isFallbackKlineQuote
      ? 'kline_close_fallback'
      : 'none'
    : hasLiveDirectQuote
    ? 'eastmoney_direct'
    : isFallbackKlineQuote
    ? 'kline_close_fallback'
    : 'none';
  const quoteProvenance = buildWatchlistRowProvenance({
    item: { secid: cleanSecid, marketKind: meta.marketKind, exchange: meta.exchange },
    price,
    emRow: detailSelectedSource === 'eastmoney_direct' ? q : null,
    customQuote: detailSelectedSource === 'custom' ? routedCustomQ : null,
    cryptoLive: detailSelectedSource === 'crypto' ? cLive : null,
    klineFallbackDate: detailSelectedSource === 'kline_close_fallback' ? lastKlineDate : null,
    selectedSource: detailSelectedSource,
    fallbackChain: detailFallbackChain,
    now: options.now ? new Date(options.now) : new Date(),
  });
  const quoteMeta = {
    verified: hasLiveDirectQuote,
    isFallbackKline: isFallbackKlineQuote,
    source: useCustomGroup
      ? routedCustomQ.sourceTier || 'custom'
      : cLive
      ? cLive.sourceTier || 'crypto_live'
      : hasLiveDirectQuote
      ? 'live_quote'
      : isFallbackKlineQuote
      ? 'kline_close_fallback'
      : 'unavailable',
    observedAt: nowOffsetISO(),
    tradeDate: quoteProvenance.quoteDate || (useCustomGroup ? routedCustomQ.barDate ?? lastKlineDate : lastKlineDate),
  };
  const ma5 = closes.length >= 5 ? round2(avg(closes.slice(-5))) : null;
  const ma10 = closes.length >= 10 ? round2(avg(closes.slice(-10))) : null;
  const ma20 = closes.length >= 20 ? round2(avg(closes.slice(-20))) : null;
  const isUS = meta.marketKind === 'US' || meta.marketKind === 'CRYPTO';
  const isDaily = tf === 'day';

  return {
    ok: true,
    fetchedAt: nowOffsetISO(),
    timeframe: tf,
    secid: cleanSecid,
    code: meta.code,
    secuCode: meta.secuCode,
    marketKind: meta.marketKind,
    currency: meta.currency,
    sourceTier: routedCustomQ?.sourceTier || cLive?.sourceTier || intraday.sourceTier || 'free',
    wsUrl: intraday.wsUrl || null,
    name: routedCustomQ?.name || q?.f14 || meta.name || meta.code,
    quoteMeta,
    quoteProvenance,
    quote: {
      price,
      preClose: useCustomGroup
        ? routedCustomQ.preClose ?? null
        : cLive
        ? cLive.preClose ?? null
        : q && q.f18 !== '-'
        ? round2(q.f18)
        : intraday.preClose ?? null,
      open: useCustomGroup ? routedCustomQ.open ?? null : cLive ? cLive.open ?? null : q && q.f17 !== '-' ? round2(q.f17) : null,
      high: useCustomGroup ? routedCustomQ.high ?? null : cLive ? cLive.high ?? null : q && q.f15 !== '-' ? round2(q.f15) : null,
      low: useCustomGroup ? routedCustomQ.low ?? null : cLive ? cLive.low ?? null : q && q.f16 !== '-' ? round2(q.f16) : null,
      pct: useCustomGroup ? routedCustomQ.pct ?? null : cLive ? cLive.pct ?? null : q && q.f3 !== '-' ? round2(q.f3) : null,
      chg: useCustomGroup ? routedCustomQ.chg ?? null : cLive ? cLive.chg ?? null : q && q.f4 !== '-' ? round2(q.f4) : null,
      volume: useCustomGroup ? routedCustomQ.volume ?? null : cLive ? cLive.volume ?? null : q && q.f5 !== '-' ? Number(q.f5) : null,
      barDate: quoteProvenance.quoteDate,
      quoteProvenance,
      quoteNote: useCustomGroup ? routedCustomQ.quoteNote ?? null : quoteProvenance.note ?? null,
      amountYi: isUS ? null : toYi(useCustomGroup ? routedCustomQ.amount : q?.f6),
      amountUsdM: cLive?.amountUsdM ?? (isUS ? toMillion(useCustomGroup ? routedCustomQ.amount : q?.f6) : null),
      amplitudePct: useCustomGroup ? routedCustomQ.amplitudePct ?? null : cLive ? cLive.amplitudePct ?? null : q && q.f7 !== '-' ? round2(q.f7) : null,
      turnoverPct: useCustomGroup ? routedCustomQ.turnoverPct ?? null : q && q.f8 !== '-' ? round2(q.f8) : null,
      volumeRatio: useCustomGroup ? routedCustomQ.volumeRatio ?? null : q && q.f10 !== '-' ? round2(q.f10) : null,
      peTtm: useCustomGroup ? routedCustomQ.peTtm ?? null : q && q.f9 !== '-' ? round2(q.f9) : null,
      pb: useCustomGroup ? routedCustomQ.pb ?? null : q && q.f23 !== '-' ? round2(q.f23) : null,
      totalCapYi: isUS ? null : toYi(useCustomGroup ? routedCustomQ.totalCap : q?.f20),
      totalCapUsdB: isUS ? toBillion(useCustomGroup ? routedCustomQ.totalCap : q?.f20) : null,
      ma5,
      ma10,
      ma20,
      ma5BiasPct: price != null && ma5 ? round2(((price - ma5) / ma5) * 100) : null,
      ret5dPct:
        isDaily && closes.length >= 6 && closes[closes.length - 6] > 0 && price != null
          ? round2(((price - closes[closes.length - 6]) / closes[closes.length - 6]) * 100)
          : null,
      ret20dPct:
        isDaily && closes.length >= 21 && closes[closes.length - 21] > 0 && price != null
          ? round2(((price - closes[closes.length - 21]) / closes[closes.length - 21]) * 100)
          : null,
      extendedQuote: pickBestExtendedQuote(
        usExtendedDetail?.extendedQuote || null,
        xqDetail && (xqDetail.extendedPrice != null || (meta.marketKind === 'US' && xqDetail.marketStatus))
          ? {
              session: xqDetail.extendedSession,
              label: xqDetail.extendedLabel || (xqDetail.extendedPrice != null ? '盘前/盘后' : ''),
              price: xqDetail.extendedPrice,
              pct: xqDetail.extendedPct,
              chg: xqDetail.extendedChg,
              time: xqDetail.extendedTime || '',
              marketStatus: xqDetail.marketStatus || '',
              delayDesc: xqDetail.delayDesc || '雪球补充',
              source: 'xueqiu',
            }
          : null
      ),
      usExtendedDetail,
      xueqiuFollowers: xqDetail?.followers ?? null,
      dividendYield: xqDetail?.dividendYield ?? null,
      high52w: xqDetail?.high52w ?? null,
      low52w: xqDetail?.low52w ?? null,
    },
    intraday,
    klines,
  };
}

module.exports = {
  DEFAULT_WATCHLIST,
  DEFAULT_CROSS_PAIRS,
  SUPPORTED_KLINE_TIMEFRAMES,
  normalizeKlineTimeframe,
  getActiveWorkspaceRoot,
  loadWatchlistConfig,
  saveWatchlistConfig,
  addWatchlistItem,
  resetWatchlistConfig,
  makeDeterministicGroupId,
  getWatchlistGroups,
  createWatchlistGroup,
  updateWatchlistGroup,
  deleteWatchlistGroup,
  moveWatchlistItemsToGroup,
  fetchTencentIntradayCNHK,
  fetchIntradayWithVolume,
  fetchDailyKlinesRobust,
  fetchMultiTimeframeKlines,
  fetchWatchlistLiveBoard,
  fetchHistoricalSecurityChart,
  fetchSecurityDetailChart,
  fetchXueqiuWatchlist,
  resolveReplayGuard,
  clipKlineSeriesToCutoff,
  buildWatchlistRowProvenance,
  buildCrossPairTimingWarning,
};
