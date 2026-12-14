'use strict';

/**
 * Wave 2 F10 · 可插拔多市场猎手引擎（server/market-hunter-engine.cjs）
 *
 * 架构：
 * - MarketHunterAdapter 注册表：
 *   1. CnThemeHunterAdapter（A 股题材/连板猎手）：基于 theme-cycle-archive.local.json 蓄水池 + 15-20 日自动回补，
 *      严格遵守 asOfDate 截断防未来函数，支持 ST 过滤、龙头/龙二/龙三标记、20 日单题材柱图、二段筛选 + 回验列拼装。
 *   2. UsHotHunterAdapter（美股强势热点猎手）：优先读取本地行情仓（只读），缺失/稀疏时回退日线热缓存与并发补拉，
 *      支持 3%/5%/8%/自定义涨幅阈值，所有行业/ETF 标签强制带代码消歧（如 XBI · 生物科技(等权) vs IBB · 生物科技(大盘)）。
 *   3. ConvertibleBondHunterAdapter（可转债预留占位适配器）。
 *
 * 跨泳道导出：
 * - archiveDailyThemeCycle(opts) -> 供 scheduler-service.cjs 盘后自动归档调用
 * - getActiveHunterPool({ market, days, limit }) -> 供 signal-matrix-engine.cjs 限定分钟级活跃池
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const {
  APP_ROOT,
  getActiveProjectRootReadOnly,
  getStateDir,
  hasThreeLibraries,
  resolveStateDirNoCreate,
  resolveStateFileNoCreate,
  resolveStateSubDirNoCreate,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { getEditionInfo } = require('./edition.cjs');
const entitlementGuard = require('./entitlement-guard.cjs');
const { withDbHandoffLock } = require('./duckdb-lock-manager.cjs');

const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');
const IS_WIN = process.platform === 'win32';
const VENV_PYTHON = IS_WIN
  ? path.join(ENGINE_ROOT, '.venv', 'Scripts', 'python.exe')
  : path.join(ENGINE_ROOT, '.venv', 'bin', 'python');

const CN_ARCHIVE_FILE = 'theme-cycle-archive.local.json';
const HUNTER_TASKS_FILE = 'hunter-tasks.local.json';
const FORWARD_CACHE_FILE = 'forward-daily-cache.local.json';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ============================================================================
// 美股板块/主题/ETF 权威消歧目录（所有标签必带代码前缀，彻底杜绝同名混淆）
// ============================================================================
const US_ENTITY_CATALOG = [
  {
    key: 'SMH',
    code: 'SMH',
    label: 'SMH · 半导体',
    category: 'ETF/主题',
    tickers: ['NVDA', 'TSM', 'AVGO', 'ASML', 'AMD', 'AMAT', 'LRCX', 'KLAC', 'MRVL', 'MU'],
  },
  {
    key: 'SOXX',
    code: 'SOXX',
    label: 'SOXX · 费城半导体',
    category: 'ETF/指数',
    tickers: ['NVDA', 'AVGO', 'AMD', 'QCOM', 'TXN', 'INTC', 'ADI', 'NXPI', 'MCHP', 'ON'],
  },
  {
    key: 'XLK',
    code: 'XLK',
    label: 'XLK · 科技精选',
    category: 'GICS/信息技术',
    tickers: ['AAPL', 'MSFT', 'NVDA', 'AVGO', 'ORCL', 'CRM', 'ADBE', 'PLTR', 'CRWD', 'PANW', 'ANET', 'SMCI'],
  },
  {
    key: 'XBI',
    code: 'XBI',
    label: 'XBI · 生物科技(等权)',
    category: 'ETF/生物科技',
    tickers: ['MRNA', 'ALNY', 'EXEL', 'SRPT', 'IONS', 'NTRA', 'NBIX'],
  },
  {
    key: 'IBB',
    code: 'IBB',
    label: 'IBB · 生物科技(大盘)',
    category: 'ETF/生物科技',
    tickers: ['AMGN', 'GILD', 'VRTX', 'REGN', 'BIIB', 'ILMN', 'INCY'],
  },
  {
    key: 'XLV',
    code: 'XLV',
    label: 'XLV · 医疗健康',
    category: 'GICS/医疗',
    tickers: ['LLY', 'UNH', 'JNJ', 'ABBV', 'MRK', 'TMO', 'ISRG', 'DXCM'],
  },
  {
    key: 'XLC',
    code: 'XLC',
    label: 'XLC · 通信服务',
    category: 'GICS/通信',
    tickers: ['META', 'GOOGL', 'GOOG', 'NFLX', 'APP', 'TMUS', 'DIS', 'TTWO', 'RDDT'],
  },
  {
    key: 'XLY',
    code: 'XLY',
    label: 'XLY · 可选消费',
    category: 'GICS/消费',
    tickers: ['AMZN', 'TSLA', 'HD', 'MCD', 'BKNG', 'DASH', 'CVNA', 'PDD', 'MELI'],
  },
  {
    key: 'XLF',
    code: 'XLF',
    label: 'XLF · 金融精选',
    category: 'GICS/金融',
    tickers: ['JPM', 'GS', 'MS', 'BAC', 'BLK', 'KKR', 'APO', 'COIN', 'HOOD', 'IBKR'],
  },
  {
    key: 'XLI',
    code: 'XLI',
    label: 'XLI · 工业精选',
    category: 'GICS/工业',
    tickers: ['GE', 'GEV', 'CAT', 'RTX', 'LMT', 'AXON', 'VRT', 'RKLB', 'UBER', 'BA'],
  },
  {
    key: 'XLE',
    code: 'XLE',
    label: 'XLE · 能源精选',
    category: 'GICS/能源',
    tickers: ['XOM', 'CVX', 'COP', 'SLB', 'OXY', 'FANG', 'EOG', 'MPC'],
  },
  {
    key: 'XLU',
    code: 'XLU',
    label: 'XLU · 公用事业',
    category: 'GICS/公用事业',
    tickers: ['CEG', 'VST', 'NEE', 'SO', 'DUK', 'AEP'],
  },
  {
    key: 'XLP',
    code: 'XLP',
    label: 'XLP · 必选消费',
    category: 'GICS/必选消费',
    tickers: ['WMT', 'COST', 'PG', 'KO', 'PEP', 'MNST'],
  },
  {
    key: 'XLB',
    code: 'XLB',
    label: 'XLB · 原材料',
    category: 'GICS/材料',
    tickers: ['LIN', 'FCX', 'NEM', 'APD', 'CRH', 'STLD'],
  },
  {
    key: 'XLRE',
    code: 'XLRE',
    label: 'XLRE · 房地产',
    category: 'GICS/地产',
    tickers: ['PLD', 'AMT', 'EQIX', 'DLR', 'WELL', 'O'],
  },
  {
    key: 'ARKK',
    code: 'ARKK',
    label: 'ARKK · 颠覆创新',
    category: 'ETF/主题',
    tickers: ['TSLA', 'COIN', 'RKLB', 'PLTR', 'CRWD', 'SHOP'],
  },
  {
    key: 'SPY',
    code: 'SPY',
    label: 'SPY · 标普500',
    category: 'ETF/宽基',
    tickers: ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'JPM', 'LLY'],
  },
  {
    key: 'QQQ',
    code: 'QQQ',
    label: 'QQQ · 纳指100',
    category: 'ETF/宽基',
    tickers: ['NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'AVGO', 'TSLA', 'ASML', 'AMD', 'PLTR'],
  },
  {
    key: 'IWM',
    code: 'IWM',
    label: 'IWM · 罗素2000',
    category: 'ETF/宽基',
    tickers: ['RKLB', 'NBIS', 'ALAB', 'CVNA'],
  },
  {
    key: 'GLD',
    code: 'GLD',
    label: 'GLD · 黄金ETF',
    category: 'ETF/商品',
    tickers: ['NEM', 'FCX'],
  },
  {
    key: 'TLT',
    code: 'TLT',
    label: 'TLT · 20年+美债',
    category: 'ETF/固收',
    tickers: [],
  },
];

const US_ETF_SECID_PREFIX = new Map([
  ['SPY', '107'],
  ['QQQ', '107'],
  ['DIA', '107'],
  ['IWM', '107'],
  ['VTI', '107'],
  ['VOO', '107'],
  ['XLK', '107'],
  ['SMH', '107'],
  ['SOXX', '107'],
  ['XBI', '107'],
  ['IBB', '107'],
  ['XLF', '107'],
  ['XLE', '107'],
  ['XLV', '107'],
  ['XLI', '107'],
  ['XLY', '107'],
  ['XLP', '107'],
  ['XLU', '107'],
  ['XLB', '107'],
  ['XLRE', '107'],
  ['XLC', '107'],
  ['GLD', '107'],
  ['TLT', '107'],
  ['HYG', '107'],
  ['ARKK', '107'],
]);

const US_TICKER_NAME_ZH = {
  NVDA: '英伟达',
  AAPL: '苹果',
  MSFT: '微软',
  GOOGL: '谷歌A',
  GOOG: '谷歌C',
  META: 'Meta',
  AMZN: '亚马逊',
  TSLA: '特斯拉',
  AMD: 'AMD',
  AVGO: '博通',
  TSM: '台积电',
  ASML: '阿斯麦',
  AMAT: '应用材料',
  LRCX: '泛林集团',
  KLAC: '科磊',
  MRVL: '迈威尔',
  MU: '美光科技',
  QCOM: '高通',
  INTC: '英特尔',
  PLTR: 'Palantir',
  CRWD: 'CrowdStrike',
  PANW: 'Palo Alto',
  SMCI: '超微电脑',
  ANET: 'Arista',
  LLY: '礼来',
  UNH: '联合健康',
  MRNA: '莫德纳',
  AMGN: '安进',
  GILD: '吉利德',
  VRTX: '福泰制药',
  REGN: '再生元',
  BIIB: '渤健',
  JPM: '摩根大通',
  GS: '高盛',
  COIN: 'Coinbase',
  HOOD: 'Robinhood',
  CEG: 'Constellation',
  VST: 'Vistra',
  VRT: 'Vertiv',
  RKLB: 'Rocket Lab',
  GEV: 'GE Vernova',
  APP: 'AppLovin',
  NFLX: '奈飞',
  XOM: '埃克森美孚',
  CVX: '雪佛龙',
  XBI: 'XBI · 生物科技(等权)',
  IBB: 'IBB · 生物科技(大盘)',
  SMH: 'SMH · 半导体',
  SOXX: 'SOXX · 费城半导体',
  XLK: 'XLK · 科技精选',
  SPY: 'SPY · 标普500',
  QQQ: 'QQQ · 纳指100',
  IWM: 'IWM · 罗素2000',
  GLD: 'GLD · 黄金ETF',
  TLT: 'TLT · 20年+美债',
  ARKK: 'ARKK · 颠覆创新',
};

function round2(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

async function mapWithConcurrency(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: cap }, () => worker()));
  return results;
}

function nowOffsetISO() {
  const d = new Date();
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const absMin = Math.abs(tzMin);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`
  );
}

function todayLocalIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function todayInMarketTz(market, now = new Date()) {
  const timeZone = { US: 'America/New_York', HK: 'Asia/Hong_Kong' }[market] || 'Asia/Shanghai';
  const instant = typeof now === 'function' ? now() : now;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(instant));
}

function normalizeIsoDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim().replace(/\//g, '-');
  if (ISO_DATE_RE.test(s)) return s;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return null;
}

function isoToYmd(iso) {
  return String(iso || '').replace(/-/g, '').slice(0, 8);
}

function isIsoWeekday(iso) {
  if (!ISO_DATE_RE.test(String(iso || ''))) return false;
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  const day = d.getUTCDay();
  return day !== 0 && day !== 6;
}

function calendarDaysDiff(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T12:00:00Z`);
  const b = Date.parse(`${toIso}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

function listRecentWeekdaysDesc(endIso, count) {
  const out = [];
  let cur = new Date(`${endIso}T12:00:00Z`);
  if (Number.isNaN(cur.getTime())) cur = new Date();
  while (out.length < count) {
    const day = cur.getUTCDay();
    if (day !== 0 && day !== 6) {
      out.push(cur.toISOString().slice(0, 10));
    }
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  return out;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore corrupted file
  }
  return fallback;
}

function writeJsonSafe(filePath, data) {
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function isStStockName(name) {
  const s = String(name || '').trim().toUpperCase();
  return s.includes('ST') && /^(?:\*?S?ST|S\*?ST)/.test(s);
}

function fmtSealTime(val) {
  const s = String(val || '').trim();
  if (!s) return '15:00';
  if (/^\d{2}:\d{2}/.test(s)) return s.slice(0, 5);
  const padded = s.replace(/\D/g, '').padStart(6, '0');
  return `${padded.slice(0, 2)}:${padded.slice(2, 4)}`;
}

function normalizeCnCodeToSecid(code) {
  const c = String(code || '').trim().replace(/\.(SH|SZ|BJ)$/i, '');
  if (!/^\d{6}$/.test(c)) return '';
  return c.startsWith('6') || c.startsWith('9') || c.startsWith('5') ? `1.${c}` : `0.${c}`;
}

function sortThemeStocksForLeaders(stocks) {
  return [...stocks].sort((a, b) => {
    const lbcDiff = Number(b.lbc || 1) - Number(a.lbc || 1);
    if (lbcDiff !== 0) return lbcDiff;
    const tA = String(a.firstSealTime || '15:00');
    const tB = String(b.firstSealTime || '15:00');
    if (tA !== tB) return tA.localeCompare(tB);
    const fundDiff = Number(b.sealFundYi || 0) - Number(a.sealFundYi || 0);
    if (fundDiff !== 0) return fundDiff;
    return Number(b.amountYi || 0) - Number(a.amountYi || 0);
  });
}

function assignLeaderBadges(stocks) {
  const sorted = sortThemeStocksForLeaders(stocks);
  const badgeNames = ['龙头', '龙二', '龙三'];
  return sorted.map((s, idx) => ({
    ...s,
    leaderRank: idx < 3 ? idx + 1 : null,
    leaderBadge: idx < 3 ? badgeNames[idx] : null,
  }));
}

function buildDayArchiveRecord(dateIso, pool = []) {
  const themeGroups = new Map();
  const normalizedStocks = [];

  for (const raw of pool) {
    const code = String(raw?.c || raw?.code || '').trim();
    if (!code) continue;
    const secid = raw?.secid || normalizeCnCodeToSecid(code) || code;
    const name = String(raw?.n || raw?.name || code).trim();
    const theme = String(raw?.hybk || raw?.theme || '其他').trim() || '其他';
    const lbc = Math.max(1, Number(raw?.lbc || 1));
    const price =
      raw?.price != null
        ? round2(raw.price)
        : raw?.p != null
        ? round2(Number(raw.p) / 1000)
        : null;
    const pct = round2(raw?.zdp ?? raw?.pct ?? 10);
    const amountYi =
      raw?.amountYi != null
        ? round2(raw.amountYi)
        : raw?.amount != null
        ? round2(Number(raw.amount) / 1e8)
        : null;
    const sealFundYi =
      raw?.sealFundYi != null
        ? round2(raw.sealFundYi)
        : raw?.fund != null
        ? round2(Number(raw.fund) / 1e8)
        : null;
    const turnoverPct = round2(raw?.hs ?? raw?.turnoverPct ?? null);
    const firstSealTime = fmtSealTime(raw?.fbt ?? raw?.firstSealTime);
    const lastSealTime = fmtSealTime(raw?.lbt ?? raw?.lastSealTime);
    const openCount = Number(raw?.zbc ?? raw?.openCount ?? 0) || 0;
    const stat = raw?.stat || (raw?.zttj ? `${raw.zttj.days}天${raw.zttj.ct}板` : `${lbc}板`);

    const item = {
      secid,
      code,
      name,
      market: 'CN',
      date: dateIso,
      theme,
      isSt: isStStockName(name),
      price,
      pct,
      amountYi,
      sealFundYi,
      turnoverPct,
      lbc,
      stat,
      firstSealTime,
      lastSealTime,
      openCount,
      leaderRank: null,
      leaderBadge: null,
    };
    normalizedStocks.push(item);
    if (!themeGroups.has(theme)) themeGroups.set(theme, []);
    themeGroups.get(theme).push(item);
  }

  const themes = [];
  const enrichedStocks = [];
  for (const [themeName, list] of themeGroups.entries()) {
    const withBadges = assignLeaderBadges(list);
    enrichedStocks.push(...withBadges);
    themes.push({
      key: themeName,
      label: themeName,
      ztCount: withBadges.length,
      lianbanCount: withBadges.filter((x) => x.lbc >= 2).length,
      maxLbc: withBadges.reduce((m, x) => Math.max(m, x.lbc), 0),
      leaders: withBadges.slice(0, 3).map((x) => ({
        secid: x.secid,
        code: x.code,
        name: x.name,
        lbc: x.lbc,
        badge: x.leaderBadge,
        pct: x.pct,
        firstSealTime: x.firstSealTime,
      })),
    });
  }

  themes.sort((a, b) => b.ztCount - a.ztCount || b.maxLbc - a.maxLbc);

  return {
    date: dateIso,
    ztCount: enrichedStocks.length,
    themes,
    stocks: enrichedStocks,
  };
}

function resolveHunterStateFile(fileName, workspaceId, readOnly = false) {
  const activeFile = readOnly ? workspaceStateFileReadOnly : workspaceStateFile;
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    return activeFile(fileName);
  }
  const targetResolved = path.resolve(workspaceId.trim());
  const currentActive = path.resolve(getActiveProjectRootReadOnly());
  if (targetResolved.toLowerCase() === currentActive.toLowerCase()) {
    return activeFile(fileName);
  }
  const baseDir = readOnly ? resolveStateDirNoCreate() : getStateDir();
  const defRoot = process.env.SRW_DATA_DIR
    ? path.resolve(process.env.SRW_DATA_DIR)
    : hasThreeLibraries(path.resolve(APP_ROOT, '..'))
    ? path.resolve(APP_ROOT, '..')
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return path.join(baseDir, fileName);
  }
  const subWsRoot = path.resolve(baseDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    return path.join(baseDir, `ws-sub-${portableHash}-${fileName}`);
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(baseDir, `ws-${hash}-${fileName}`);
}

function getCnArchivePath(deps = {}, readOnly = false) {
  if (deps.archiveFilePath) return path.resolve(String(deps.archiveFilePath));
  return resolveHunterStateFile(CN_ARCHIVE_FILE, deps.workspaceId, readOnly);
}

function loadCnArchive(deps = {}, readOnly = true) {
  const filePath = getCnArchivePath(deps, readOnly);
  const raw = readJsonSafe(filePath, { version: 1, updatedAt: null, days: {} });
  const days = raw && typeof raw.days === 'object' && raw.days && !Array.isArray(raw.days) ? raw.days : {};
  return { filePath, version: 1, updatedAt: raw.updatedAt || null, days };
}

function saveCnArchive(archive) {
  const allDates = Object.keys(archive.days)
    .filter((d) => ISO_DATE_RE.test(d))
    .sort((a, b) => a.localeCompare(b));
  const keepDates = allDates.slice(-60);
  const trimmedDays = {};
  for (const d of keepDates) {
    trimmedDays[d] = archive.days[d];
  }
  const payload = {
    version: 1,
    updatedAt: nowOffsetISO(),
    days: trimmedDays,
  };
  writeJsonSafe(archive.filePath, payload);
  return payload;
}

/**
 * 盘后归档与 15-20 日历史题材涨停池自动蓄水回补（供调度器与猎手首屏调用）
 */
async function archiveDailyThemeCycle(opts = {}, deps = {}) {
  const fetchTopicPoolFn =
    typeof deps.fetchTopicPoolAll === 'function'
      ? deps.fetchTopicPoolAll
      : require('./market-fetcher.cjs').fetchTopicPoolAll;
  const resolveCalFn =
    typeof deps.resolveTradeCalendarDates === 'function'
      ? deps.resolveTradeCalendarDates
      : require('./market-fetcher.cjs').resolveTradeCalendarDates;

  const explicitCutoff = normalizeIsoDate(opts.asOfDate);
  const explicitDate = normalizeIsoDate(opts.date);
  const cutoffIso = explicitCutoff || explicitDate || todayLocalIso();

  const archive = loadCnArchive(deps, false);
  const existingBeforeCutoff = Object.keys(archive.days).filter((d) => d <= cutoffIso);
  const targetBackfillDays = opts.backfillDays != null
    ? Math.max(1, Math.min(30, Number(opts.backfillDays) || 18))
    : existingBeforeCutoff.length < 15
    ? 18
    : 1;

  let candidateDates = [];
  const confirmedCalSet = new Set();
  if (explicitDate && !opts.backfill && targetBackfillDays === 1) {
    candidateDates = [explicitDate];
  } else {
    const calDates = [];
    if (typeof resolveCalFn === 'function') {
      try {
        const cal = await resolveCalFn();
        for (const d of cal?.confirmedDates || cal?.recentDates || []) {
          const iso = normalizeIsoDate(d);
          if (iso) confirmedCalSet.add(iso);
          if (iso && iso <= cutoffIso) calDates.push(iso);
        }
        const todayCal = normalizeIsoDate(cal?.todayIso);
        if (todayCal) confirmedCalSet.add(todayCal);
        if (todayCal && todayCal <= cutoffIso) calDates.push(todayCal);
      } catch {
        // fallback below
      }
    }
    const weekdayFill = listRecentWeekdaysDesc(cutoffIso, Math.max(targetBackfillDays + 6, 24));
    const merged = [...new Set([...calDates, ...weekdayFill])]
      .filter((d) => d <= cutoffIso)
      .sort((a, b) => b.localeCompare(a));
    candidateDates = merged.slice(0, targetBackfillDays);
    if (explicitDate && explicitDate <= cutoffIso && !candidateDates.includes(explicitDate)) {
      candidateDates.unshift(explicitDate);
    }
  }

  const datesToFetch = candidateDates.filter((d) => {
    if (d > cutoffIso) return false;
    if (opts.forceRefresh) return true;
    const existing = archive.days[d];
    return !existing || !Array.isArray(existing.stocks) || existing.stocks.length === 0;
  });

  const poolSignature = (pool) =>
    `${pool.length}:${pool
      .slice(0, 6)
      .map((s) => `${String(s?.c || '')}:${Number(s?.lbc || 1)}`)
      .join(',')}`;

  let backfilledCount = 0;
  const fetchedDates = [];
  if (datesToFetch.length > 0 && typeof fetchTopicPoolFn === 'function') {
    const rawResults = new Map();
    await mapWithConcurrency(datesToFetch, 4, async (targetIso) => {
      const ymd = isoToYmd(targetIso);
      const res = await fetchTopicPoolFn('getTopicZTPool', ymd, 'lbc:desc', 500, { timeoutMs: 8000 }).catch(
        () => null
      );
      if (res && !res.failed) rawResults.set(targetIso, res);
    });

    // Record exact-date pool signatures so historical queries whose EastMoney push2ex qdate
    // echoes the latest market date can verify the returned pool is genuinely distinct.
    const exactSignaturesByDate = new Map();
    for (const [targetIso, res] of rawResults.entries()) {
      const qIso = normalizeIsoDate(res.qdate);
      const pool = Array.isArray(res.pool) ? res.pool : [];
      if (qIso === targetIso && pool.length > 0) {
        exactSignaturesByDate.set(qIso, poolSignature(pool));
      }
    }

    for (const [targetIso, res] of rawResults.entries()) {
      const pool = Array.isArray(res.pool) ? res.pool : [];
      const qIso = normalizeIsoDate(res.qdate);
      let actualIso = qIso || targetIso;
      if (qIso && qIso > targetIso) {
        // EastMoney push2ex frequently reports the server's latest trade date in `qdate`
        // even when serving distinct historical pools for `date=YYYYMMDD`. Accept `targetIso`
        // only when it is a confirmed trading day with a non-empty pool that does not duplicate
        // the `qdate` day's snapshot (protecting against holiday/future leakage).
        const latestSig = exactSignaturesByDate.get(qIso);
        const curSig = pool.length > 0 ? poolSignature(pool) : '';
        if (confirmedCalSet.has(targetIso) && pool.length > 0 && (!latestSig || curSig !== latestSig)) {
          actualIso = targetIso;
        } else {
          continue;
        }
      }
      // Strict anti-future-leakage guard: never persist a date newer than cutoffIso
      if (!actualIso || actualIso > cutoffIso) continue;
      if (pool.length === 0 && archive.days[actualIso]?.stocks?.length > 0) continue;
      if (pool.length === 0) continue;
      archive.days[actualIso] = buildDayArchiveRecord(actualIso, pool);
      backfilledCount += 1;
      fetchedDates.push(actualIso);
    }
  }

  const saved = backfilledCount > 0 ? saveCnArchive(archive) : archive;
  const datesAfter = Object.keys(saved.days)
    .filter((d) => d <= cutoffIso)
    .sort((a, b) => a.localeCompare(b));

  return {
    ok: true,
    cutoffDate: cutoffIso,
    backfilledCount,
    fetchedDates: fetchedDates.sort((a, b) => a.localeCompare(b)),
    totalArchivedDays: datesAfter.length,
    latestArchivedDate: datesAfter.length > 0 ? datesAfter[datesAfter.length - 1] : null,
  };
}

function getFilteredStocksForDay(dayRecord, excludeSt) {
  const raw = Array.isArray(dayRecord?.stocks) ? dayRecord.stocks : [];
  if (!excludeSt) return raw;
  return raw.filter((s) => !s.isSt && !isStStockName(s.name));
}

async function fetchIntradayCnDay(date, deps) {
  const fetchPool = deps.fetchTopicPoolAll || require('./market-fetcher.cjs').fetchTopicPoolAll;
  const result = await fetchPool('getTopicZTPool', isoToYmd(date), 'lbc:desc', 500, { timeoutMs: 8000 });
  if (!result || result.failed || result.partial || result.qdateMismatch ||
      normalizeIsoDate(result.qdate) !== date || !Array.isArray(result.pool)) {
    throw new Error('当日盘中涨停池尚未取得完整数据');
  }
  return buildDayArchiveRecord(date, result.pool);
}

function recomputeThemeSummaryForFilteredStocks(stocks) {
  const byTheme = new Map();
  for (const s of stocks) {
    const key = s.theme || '其他';
    if (!byTheme.has(key)) byTheme.set(key, []);
    byTheme.get(key).push(s);
  }
  const result = new Map();
  for (const [key, list] of byTheme.entries()) {
    const badged = assignLeaderBadges(list);
    result.set(key, {
      key,
      label: key,
      count: badged.length,
      lianbanCount: badged.filter((x) => Number(x.lbc || 1) >= 2).length,
      maxLbc: badged.reduce((m, x) => Math.max(m, Number(x.lbc || 1)), 0),
      leaders: badged.slice(0, 3).map((x) => ({
        secid: x.secid,
        code: x.code,
        name: x.name,
        lbc: x.lbc,
        badge: x.leaderBadge,
        pct: x.pct,
        firstSealTime: x.firstSealTime,
      })),
      stocks: badged,
    });
  }
  return result;
}

async function resolveCnSectorQuoteMapForDivergence(isHistorical, deps = {}) {
  if (deps.sectorQuoteMap) return deps.sectorQuoteMap;
  if (isHistorical || deps.skipBackfill || deps.skipSectorDivergenceFetch) return null;
  try {
    const { fetchFullThemeCatalog } = require('./short-term-engine.cjs');
    const catalog = await fetchFullThemeCatalog(false).catch(() => null);
    if (!catalog) return null;
    const m = new Map();
    for (const b of [...(catalog.industries || []), ...(catalog.concepts || [])]) {
      if (b?.name && b.pct != null) {
        m.set(b.name, { pct: b.pct, code: b.code, kind: b.kind });
      }
    }
    return m.size > 0 ? m : null;
  } catch {
    return null;
  }
}

function evaluateCnChainDivergenceSafe(themeGroups, sectorQuoteMap) {
  const empty = {
    items: [],
    byTheme: {},
    mainlineThemes: [],
    divergentThemes: [],
    collapsedThemes: [],
    summary: { total: 0, mainlineCount: 0, divergentCount: 0, collapsedCount: 0 },
  };
  if (!Array.isArray(themeGroups) || themeGroups.length === 0) return empty;
  try {
    const { evaluateThemeChainDivergence } = require('./three-channel-scanner.cjs');
    return evaluateThemeChainDivergence(themeGroups, sectorQuoteMap);
  } catch {
    return empty;
  }
}

// ============================================================================
// CnThemeHunterAdapter
// ============================================================================
class CnThemeHunterAdapter {
  constructor() {
    this.market = 'CN';
    this.label = 'A股题材/连板猎手';
  }

  async _ensureDays(asOfDate, minDays, deps = {}) {
    const cutoffIso = normalizeIsoDate(asOfDate) || deps.intradayDay?.date || todayLocalIso();
    let archive = loadCnArchive(deps);
    let eligibleDates = Object.keys(archive.days)
      .filter((d) => d <= cutoffIso)
      .sort((a, b) => a.localeCompare(b));

    let backfilledCount = 0;
    if (!deps.skipBackfill && eligibleDates.length < Math.max(minDays, 15)) {
      // 盘中快照只参与本次筛选。历史回补和日终归档不得混入盘中数据。
      const historyEnd = deps.intradayDay
        ? new Date(Date.parse(cutoffIso) - 86400000).toISOString().slice(0, 10) : cutoffIso;
      const bf = await archiveDailyThemeCycle(
        { asOfDate: historyEnd, backfillDays: Math.max(minDays, 18) },
        deps
      );
      backfilledCount = bf.backfilledCount || 0;
      archive = loadCnArchive(deps);
      eligibleDates = Object.keys(archive.days)
        .filter((d) => d <= cutoffIso)
        .sort((a, b) => a.localeCompare(b));
    }
    if (deps.intradayDay) {
      archive.days[cutoffIso] = deps.intradayDay;
      if (!eligibleDates.includes(cutoffIso)) eligibleDates.push(cutoffIso);
    }
    return { cutoffIso, archive, eligibleDates, backfilledCount };
  }

  async getCycleMatrix(params = {}, deps = {}) {
    const effDeps = params.workspaceId && !deps.workspaceId ? { ...deps, workspaceId: params.workspaceId } : deps;
    const days = Math.max(1, Math.min(30, Number(params.days) || 10));
    const excludeSt = params.excludeSt !== false && params.excludeSt !== '0' && params.excludeSt !== 0 && params.excludeSt !== 'false';
    const { cutoffIso, archive, eligibleDates, backfilledCount } = await this._ensureDays(params.asOfDate, days, effDeps);
    const selectedDates = eligibleDates.slice(-days);

    const entityAgg = new Map();
    const matrix = {};
    const globalTrend = [];

    for (const dateIso of selectedDates) {
      const filtered = getFilteredStocksForDay(archive.days[dateIso], excludeSt);
      const themeMap = recomputeThemeSummaryForFilteredStocks(filtered);
      let topTheme = null;
      let topThemeCount = 0;

      for (const [themeKey, info] of themeMap.entries()) {
        if (info.count > topThemeCount) {
          topThemeCount = info.count;
          topTheme = themeKey;
        }
        if (!matrix[themeKey]) matrix[themeKey] = {};
        matrix[themeKey][dateIso] = {
          count: info.count,
          lianbanCount: info.lianbanCount,
          maxLbc: info.maxLbc,
          leaders: info.leaders,
        };
        if (!entityAgg.has(themeKey)) {
          entityAgg.set(themeKey, {
            key: themeKey,
            label: themeKey,
            totalCount: 0,
            activeDays: 0,
            maxSingleDayCount: 0,
            latestCount: 0,
            maxLbc: 0,
            latestLeaders: [],
          });
        }
        const agg = entityAgg.get(themeKey);
        agg.totalCount += info.count;
        agg.activeDays += 1;
        agg.maxSingleDayCount = Math.max(agg.maxSingleDayCount, info.count);
        agg.maxLbc = Math.max(agg.maxLbc, info.maxLbc);
        agg.latestCount = info.count;
        agg.latestLeaders = info.leaders;
      }

      globalTrend.push({
        date: dateIso,
        count: filtered.length,
        lianbanCount: filtered.filter((x) => Number(x.lbc || 1) >= 2).length,
        topTheme,
      });
    }

    const latestSelectedDate = selectedDates.length > 0 ? selectedDates[selectedDates.length - 1] : null;
    const isHistorical = Boolean(normalizeIsoDate(params.asOfDate) && normalizeIsoDate(params.asOfDate) < todayLocalIso());
    const sectorQuoteMap = await resolveCnSectorQuoteMapForDivergence(isHistorical, effDeps);

    const baseEntities = [...entityAgg.values()]
      .sort((a, b) => {
        if (b.latestCount !== a.latestCount) return b.latestCount - a.latestCount;
        if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
        return b.activeDays - a.activeDays;
      })
      .slice(0, 30);

    const divergence = evaluateCnChainDivergenceSafe(
      baseEntities.map((e) => {
        const latestCell = latestSelectedDate ? matrix[e.key]?.[latestSelectedDate] : null;
        return {
          key: e.key,
          label: e.label,
          ztCount: latestCell ? latestCell.count : 0,
          lianbanCount: latestCell ? latestCell.lianbanCount : 0,
        };
      }),
      sectorQuoteMap
    );

    const entities = baseEntities.map((e) => {
      const ch = divergence.byTheme[e.key] || null;
      return {
        key: e.key,
        label: e.label,
        totalCount: e.totalCount,
        activeDays: e.activeDays,
        maxSingleDayCount: e.maxSingleDayCount,
        latestCount: e.latestCount,
        maxLbc: e.maxLbc,
        leaders: e.latestLeaders,
        chainStatus: ch?.chainStatus || 'non_mainline',
        chainBadge: ch?.chainBadge || '非主线',
        chainNote: ch?.chainNote || '',
        sectorPct: ch?.sectorPct ?? null,
      };
    });

    const keptKeys = new Set(entities.map((e) => e.key));
    const filteredMatrix = {};
    for (const k of keptKeys) {
      filteredMatrix[k] = matrix[k] || {};
    }

    return {
      ok: true,
      supported: true,
      market: 'CN',
      asOfDate: cutoffIso,
      days: selectedDates.length,
      thresholdPct: null,
      excludeSt,
      dates: selectedDates,
      entities,
      matrix: filteredMatrix,
      globalTrend,
      chainDivergenceSummary: divergence.summary,
      archiveStatus: {
        totalArchivedDays: eligibleDates.length,
        latestArchivedDate: eligibleDates.length > 0 ? eligibleDates[eligibleDates.length - 1] : null,
        backfilledCount,
      },
    };
  }

  async getEntityTrend(params = {}, deps = {}) {
    const effDeps = params.workspaceId && !deps.workspaceId ? { ...deps, workspaceId: params.workspaceId } : deps;
    const days = Math.max(1, Math.min(40, Number(params.days) || 20));
    const excludeSt = params.excludeSt !== false && params.excludeSt !== '0' && params.excludeSt !== 0 && params.excludeSt !== 'false';
    const key = String(params.key || '').trim();
    const { cutoffIso, archive, eligibleDates } = await this._ensureDays(params.asOfDate, days, effDeps);
    const selectedDates = eligibleDates.slice(-days);

    const series = selectedDates.map((dateIso) => {
      const filtered = getFilteredStocksForDay(archive.days[dateIso], excludeSt);
      if (!key || key === '__ALL__') {
        return {
          date: dateIso,
          count: filtered.length,
          lianbanCount: filtered.filter((x) => Number(x.lbc || 1) >= 2).length,
          maxLbc: filtered.reduce((m, x) => Math.max(m, Number(x.lbc || 1)), 0),
          leaders: assignLeaderBadges(filtered).slice(0, 3).map((x) => ({
            secid: x.secid,
            code: x.code,
            name: x.name,
            lbc: x.lbc,
            badge: x.leaderBadge,
          })),
        };
      }
      const themeMap = recomputeThemeSummaryForFilteredStocks(filtered);
      const info = themeMap.get(key);
      return {
        date: dateIso,
        count: info ? info.count : 0,
        lianbanCount: info ? info.lianbanCount : 0,
        maxLbc: info ? info.maxLbc : 0,
        leaders: info ? info.leaders : [],
      };
    });

    return {
      ok: true,
      supported: true,
      market: 'CN',
      asOfDate: cutoffIso,
      key: key || '__ALL__',
      label: !key || key === '__ALL__' ? '全市场涨停家数' : key,
      series,
    };
  }

  async screenPool(params = {}, deps = {}) {
    const effDeps = params.workspaceId && !deps.workspaceId ? { ...deps, workspaceId: params.workspaceId } : deps;
    const windowDays = Math.max(1, Math.min(60, Number(params.windowDays) || 10));
    const excludeSt = params.excludeSt !== false && params.excludeSt !== '0' && params.excludeSt !== 0 && params.excludeSt !== 'false';
    const dedupe = params.dedupe !== false;
    const targetTheme = String(params.themeKey || params.entityKey || '').trim();
    const onlyLeader = Boolean(params.onlyLeader);
    const minPct = params.minPct !== undefined && params.minPct !== null && params.minPct !== '' ? Number(params.minPct) : null;
    const maxPct = params.maxPct !== undefined && params.maxPct !== null && params.maxPct !== '' ? Number(params.maxPct) : null;
    const minAmountYi = params.minAmountYi !== undefined && params.minAmountYi !== null && params.minAmountYi !== '' ? Number(params.minAmountYi) : null;
    const minTurnoverPct = params.minTurnoverPct !== undefined && params.minTurnoverPct !== null && params.minTurnoverPct !== '' ? Number(params.minTurnoverPct) : null;
    const signalIds = Array.isArray(params.signalIds) ? params.signalIds.map((s) => String(s).trim()).filter(Boolean) : [];
    const limit = Math.max(1, Math.min(300, Number(params.limit) || 120));

    const { cutoffIso, archive, eligibleDates } = await this._ensureDays(params.asOfDate, windowDays, effDeps);
    const windowDates = eligibleDates.slice(-windowDays);

    const rawCandidates = [];
    for (const dateIso of windowDates) {
      const filtered = getFilteredStocksForDay(archive.days[dateIso], excludeSt);
      const themeMap = recomputeThemeSummaryForFilteredStocks(filtered);
      for (const [themeName, info] of themeMap.entries()) {
        if (targetTheme && targetTheme !== '__ALL__' && themeName !== targetTheme) continue;
        for (const s of info.stocks) {
          rawCandidates.push({
            ...s,
            theme: themeName,
            appearDate: dateIso,
          });
        }
      }
    }

    let items = [];
    if (dedupe) {
      const bySecid = new Map();
      // Iterate chronological so latest date is preserved, while accumulating appearDates & maxLbc
      for (const row of rawCandidates) {
        const existing = bySecid.get(row.secid);
        if (!existing) {
          bySecid.set(row.secid, {
            ...row,
            appearCount: 1,
            appearDates: [row.appearDate],
            themes: [row.theme],
            maxLbc: Number(row.lbc || 1),
          });
        } else {
          existing.appearCount += 1;
          if (!existing.appearDates.includes(row.appearDate)) existing.appearDates.push(row.appearDate);
          if (!existing.themes.includes(row.theme)) existing.themes.push(row.theme);
          const bestRank =
            existing.leaderRank && row.leaderRank
              ? Math.min(existing.leaderRank, row.leaderRank)
              : existing.leaderRank || row.leaderRank || null;
          const bestBadge = bestRank ? ['龙头', '龙二', '龙三'][bestRank - 1] : null;
          const mergedMaxLbc = Math.max(existing.maxLbc, Number(row.lbc || 1));
          // Keep latest date's price/pct/amount while preserving accumulated meta
          Object.assign(existing, {
            ...row,
            appearCount: existing.appearCount,
            appearDates: existing.appearDates,
            themes: existing.themes,
            maxLbc: mergedMaxLbc,
            leaderRank: bestRank,
            leaderBadge: bestBadge,
          });
        }
      }
      items = [...bySecid.values()];
    } else {
      items = rawCandidates.map((r) => ({
        ...r,
        appearCount: 1,
        appearDates: [r.appearDate],
        themes: [r.theme],
        maxLbc: Number(r.lbc || 1),
      }));
    }

    // Chain divergence enrichment (divergent_demoted / collapsed_excluded tags)
    const isHistoricalForDiv = Boolean(normalizeIsoDate(params.asOfDate) && normalizeIsoDate(params.asOfDate) < todayLocalIso());
    const sectorQuoteMap = await resolveCnSectorQuoteMapForDivergence(isHistoricalForDiv, effDeps);
    const latestWinDate = windowDates.length > 0 ? windowDates[windowDates.length - 1] : null;
    const latestThemeCounts = latestWinDate
      ? recomputeThemeSummaryForFilteredStocks(getFilteredStocksForDay(archive.days[latestWinDate], excludeSt))
      : new Map();
    const divGroupKeys = new Set([...latestThemeCounts.keys(), ...items.map((r) => r.theme).filter(Boolean)]);
    const poolDivergence = evaluateCnChainDivergenceSafe(
      [...divGroupKeys].map((k) => {
        const info = latestThemeCounts.get(k);
        return {
          key: k,
          label: k,
          ztCount: info ? info.count : 0,
          lianbanCount: info ? info.lianbanCount : 0,
        };
      }),
      sectorQuoteMap
    );

    const excludeCollapsed =
      params.excludeCollapsedChains === true ||
      params.excludeCollapsedChains === '1' ||
      params.excludeCollapsedChains === 'true';
    const excludeDivergent =
      params.excludeDivergentChains === true ||
      params.excludeDivergentChains === '1' ||
      params.excludeDivergentChains === 'true';

    items = items
      .map((row) => {
        const ch = poolDivergence.byTheme[row.theme] || null;
        return {
          ...row,
          chainStatus: ch?.chainStatus || 'non_mainline',
          chainBadge: ch?.chainBadge || '非主线',
          chainNote: ch?.chainNote || '',
          sectorPct: ch?.sectorPct ?? null,
        };
      })
      .filter((row) => {
        if (excludeCollapsed && row.chainStatus === 'collapsed_excluded') return false;
        if (excludeDivergent && (row.chainStatus === 'divergent_demoted' || row.chainStatus === 'collapsed_excluded')) return false;
        return true;
      });

    // Secondary filters
    items = items.filter((row) => {
      if (minPct !== null && Number.isFinite(minPct) && (row.pct == null || row.pct < minPct)) return false;
      if (maxPct !== null && Number.isFinite(maxPct) && (row.pct == null || row.pct > maxPct)) return false;
      if (minAmountYi !== null && Number.isFinite(minAmountYi) && (row.amountYi == null || row.amountYi < minAmountYi)) return false;
      if (minTurnoverPct !== null && Number.isFinite(minTurnoverPct) && (row.turnoverPct == null || row.turnoverPct < minTurnoverPct)) return false;
      if (onlyLeader && !row.leaderBadge) return false;
      return true;
    });

    // Optional white-box signal matching when signalIds requested
    let signalFilterApplied = signalIds.length === 0;
    let warning = null;
    if (signalIds.length > 0) {
      const matcher =
        'matchSignalIds' in effDeps
          ? typeof effDeps.matchSignalIds === 'function'
            ? effDeps.matchSignalIds
            : null
          : (() => {
              try {
                const sigMod = require('./signal-matrix-engine.cjs');
                return typeof sigMod?.matchPoolSignals === 'function' ? sigMod.matchPoolSignals : null;
              } catch {
                return null;
              }
            })();
      if (typeof matcher !== 'function') {
        signalFilterApplied = false;
        warning = '信号筛选模块暂不可用';
      } else if (items.length === 0) {
        signalFilterApplied = true;
      } else {
        try {
          const signalDeps = {
            ...(effDeps.signalDeps && typeof effDeps.signalDeps === 'object' ? effDeps.signalDeps : {}),
            ...(typeof effDeps.fetchMultiTimeframeKlines === 'function'
              ? { fetchMultiTimeframeKlines: effDeps.fetchMultiTimeframeKlines }
              : {}),
            ...(effDeps.technicalEngine ? { technicalEngine: effDeps.technicalEngine } : {}),
            ...(effDeps.strategyEngine ? { strategyEngine: effDeps.strategyEngine } : {}),
          };
          const matchRes = await matcher(
            {
              items,
              signalIds,
              asOfDate: cutoffIso,
              market: 'CN',
              isReplay: Boolean(normalizeIsoDate(params.asOfDate)),
            },
            signalDeps
          );
          if (Array.isArray(matchRes)) {
            items = matchRes;
            signalFilterApplied = true;
          } else {
            signalFilterApplied = false;
            warning = '信号筛选模块暂不可用';
          }
        } catch {
          signalFilterApplied = false;
          warning = '信号筛选模块暂不可用';
        }
      }
    }

    items.sort((a, b) => {
      const dateCmp = String(b.appearDate || '').localeCompare(String(a.appearDate || ''));
      if (dateCmp !== 0) return dateCmp;
      const lbcCmp = Number(b.maxLbc || 1) - Number(a.maxLbc || 1);
      if (lbcCmp !== 0) return lbcCmp;
      return Number(b.amountYi || 0) - Number(a.amountYi || 0);
    });

    const totalCandidates = items.length;
    deps.captureFullRanking?.(items);
    items = items.slice(0, limit);

    // Attach forwardReturn when asOfDate is explicitly supplied (historical replay) or requested
    let forwardReturnsAttached = false;
    const explicitAttachFlag =
      params.attachForwardReturns !== undefined
        ? params.attachForwardReturns
        : params.includeForwardReturns;
    const isHistoricalRequest = Boolean(normalizeIsoDate(params.asOfDate));
    const shouldAttach =
      items.length > 0 &&
      (explicitAttachFlag === true || (isHistoricalRequest && explicitAttachFlag !== false));

    if (shouldAttach) {
      const fwdEngine = effDeps.forwardReturnEngine || require('./forward-return-engine.cjs');
      if (typeof fwdEngine?.computeForwardReturns === 'function') {
        try {
          const fwdRes = await fwdEngine.computeForwardReturns(
            {
              asOfDate: cutoffIso,
              horizons: [1, 5],
              items: items.map((it) => ({ secid: it.secid, market: 'CN', baseClose: it.price })),
            },
            effDeps.forwardDeps || {}
          );
          if (fwdRes?.ok && fwdRes.results) {
            forwardReturnsAttached = true;
            items = items.map((it) => ({
              ...it,
              forwardReturn: fwdRes.results[it.secid] || null,
            }));
          }
        } catch {
          // non-fatal if forward return engine fails
        }
      }
    }

    return {
      ok: true,
      supported: true,
      market: 'CN',
      asOfDate: cutoffIso,
      windowDays,
      totalCandidates,
      forwardReturnsAttached,
      chainDivergenceSummary: poolDivergence.summary,
      ...(signalIds.length > 0 ? { signalFilterApplied } : {}),
      ...(warning ? { warning } : {}),
      items,
    };
  }
}

// ============================================================================
// UsHotHunterAdapter
// ============================================================================
function toUsFetchSecid(ticker) {
  const clean = String(ticker || '').trim().replace(/\.US$/i, '').toUpperCase();
  const prefix = US_ETF_SECID_PREFIX.get(clean) || '105';
  return `${prefix}.${clean}`;
}

function resolveQuantDataDir(deps = {}) {
  if (deps.quantDataDir) return path.resolve(String(deps.quantDataDir));
  const cfgPath = resolveStateFileNoCreate('quant-config.local.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed?.dataDir && String(parsed.dataDir).trim()) {
        return path.resolve(String(parsed.dataDir).trim());
      }
    }
  } catch {
    // ignore
  }
  return resolveStateSubDirNoCreate('quant_data');
}

function buildPythonEnv() {
  const existing = process.env.PYTHONPATH || '';
  const pyPath = existing ? `${ENGINE_ROOT}${path.delimiter}${existing}` : ENGINE_ROOT;
  let edition = 'personal';
  try {
    edition = getEditionInfo().edition || 'personal';
  } catch {
    // ignore
  }
  return {
    ...process.env,
    PYTHONPATH: pyPath,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    SRW_EDITION: edition,
  };
}

async function readUsDuckDbBarsReadOnly(dataDir, cutoffIso, deps = {}) {
  if (typeof deps.readUsDuckDbBars === 'function') {
    return deps.readUsDuckDbBars({ dataDir, asOfDate: cutoffIso });
  }
  const dbPath = path.join(dataDir, 'duckdb', 'market.duckdb');
  if (!fs.existsSync(dbPath)) return {};
  const envPy = String(process.env.SRW_PYTHON_BIN || '').trim();
  const pyExe =
    deps.pythonExecutable ||
    (envPy && fs.existsSync(envPy) ? envPy : null) ||
    (fs.existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python');
  const timeoutMs = Math.max(2000, Number(deps.duckDbTimeoutMs) || 12000);
  const script = [
    'import json, sys',
    'from quant_engine.storage.duckdb_store import DuckDBStore',
    'data_dir, cutoff = sys.argv[1], sys.argv[2]',
    'with DuckDBStore(data_dir, read_only=True) as store:',
    '  if store.missing or store.conn is None:',
    '    print(json.dumps({}))',
    '  else:',
    '    rows = store.conn.execute("SELECT symbol, CAST(trade_date AS VARCHAR) AS td, open, high, low, close, pre_close, volume, amount, turnover_pct FROM bars_daily WHERE upper(market)=\'US\' AND trade_date <= CAST(? AS DATE) ORDER BY symbol, trade_date ASC", [cutoff]).fetchall()',
    '    out = {}',
    '    for sym, td, o, h, l, c, pc, v, amt, tr in rows:',
    '      tk = sym[:-3] if sym.endswith(".US") else sym',
    '      out.setdefault(tk, []).append({"date": str(td)[:10], "open": o, "high": h, "low": l, "close": c, "preClose": pc, "vol": v, "amt": amt, "turnoverPct": tr})',
    '    print(json.dumps(out))',
  ].join('\n');

  try {
    return await withDbHandoffLock(
      dbPath,
      { mode: 'read', owner: 'market-hunter-us-read', timeoutMs },
      async ({ handoffEnv }) => {
        const mergedEnv = {
          ...buildPythonEnv(),
          SRW_DB_LOCK_TIMEOUT_SEC:
            process.env.SRW_DB_LOCK_TIMEOUT_SEC || String(Math.max(2, Math.floor(timeoutMs / 1000) - 1)),
          ...handoffEnv,
        };
        // Route through unified warm daemon `us-bars` op first (eliminating cold spawn + full stdout dump)
        if (!deps.pythonExecutable) {
          try {
            const { trySendWarmRequest } = require('./quant-worker-client.cjs');
            const warmFrame = await trySendWarmRequest(
              'us-bars',
              {
                dataDir,
                cutoff: cutoffIso,
                ...(deps.lookbackDays ? { lookbackDays: Number(deps.lookbackDays) } : {}),
                ...(handoffEnv && Object.keys(handoffEnv).length > 0 ? { env: handoffEnv } : {}),
              },
              { executable: pyExe, cwd: ENGINE_ROOT, env: mergedEnv, timeoutMs }
            );
            if (warmFrame?.data && typeof warmFrame.data === 'object') {
              return warmFrame.data;
            }
          } catch {
            // fall through to one-shot Python
          }
        }
        return new Promise((resolve) => {
          const child = spawn(pyExe, ['-B', '-c', script, dataDir, cutoffIso], {
            cwd: ENGINE_ROOT,
            env: mergedEnv,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          const stdout = [];
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve({});
          }, timeoutMs);
          child.stdout.on('data', (c) => stdout.push(c));
          child.once('error', () => {
            clearTimeout(timer);
            resolve({});
          });
          child.once('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return resolve({});
            try {
              const line = Buffer.concat(stdout).toString('utf8').trim().split(/\r?\n/).at(-1) || '{}';
              const parsed = JSON.parse(line);
              resolve(parsed && typeof parsed === 'object' ? parsed : {});
            } catch {
              resolve({});
            }
          });
        });
      }
    );
  } catch {
    return {};
  }
}

class UsHotHunterAdapter {
  constructor() {
    this.market = 'US';
    this.label = '美股强势热点猎手';
  }

  async _loadUsBarsMap(cutoffIso, lookbackDays, deps = {}) {
    if (deps.usBarsBySymbol && typeof deps.usBarsBySymbol === 'object') {
      const out = {};
      for (const [rawSym, rawBars] of Object.entries(deps.usBarsBySymbol)) {
        const tk = rawSym.replace(/\.US$/i, '').replace(/^(?:105|106|107|100)\./, '').toUpperCase();
        out[tk] = (Array.isArray(rawBars) ? rawBars : [])
          .map((b) => ({
            date: String(b.date || '').slice(0, 10),
            open: Number(b.open),
            high: Number(b.high),
            low: Number(b.low),
            close: Number(b.close),
            preClose: b.preClose != null ? Number(b.preClose) : null,
            vol: b.vol != null ? Number(b.vol) : b.volume != null ? Number(b.volume) : null,
            amt: b.amt != null ? Number(b.amt) : b.amount != null ? Number(b.amount) : null,
            turnoverPct: b.turnoverPct != null ? Number(b.turnoverPct) : null,
          }))
          .filter((b) => ISO_DATE_RE.test(b.date) && b.date <= cutoffIso && Number.isFinite(b.close) && b.close > 0)
          .sort((a, b) => a.date.localeCompare(b.date));
      }
      return out;
    }

    const dataDir = resolveQuantDataDir(deps);
    const duckBars = await readUsDuckDbBarsReadOnly(dataDir, cutoffIso, deps);
    const barsByTicker = {};
    for (const [tk, list] of Object.entries(duckBars || {})) {
      const filtered = (Array.isArray(list) ? list : [])
        .filter((b) => ISO_DATE_RE.test(String(b.date || '').slice(0, 10)) && String(b.date).slice(0, 10) <= cutoffIso)
        .sort((a, b) => a.date.localeCompare(b.date));
      if (filtered.length >= 2) {
        barsByTicker[tk.toUpperCase()] = filtered;
      }
    }

    // Collect universe tickers from US_ENTITY_CATALOG
    const allTickers = [];
    const seenTk = new Set();
    for (const ent of US_ENTITY_CATALOG) {
      for (const tk of [ent.code, ...ent.tickers]) {
        const up = tk.toUpperCase();
        if (!seenTk.has(up)) {
          seenTk.add(up);
          allTickers.push(up);
        }
      }
    }

    // Supplement missing or stale-trailing tickers from forward-daily-cache.local.json + live/historical fetch (concurrency <= 6)
    const cacheWorkspace = deps.workspaceId || getActiveProjectRootReadOnly();
    const cachePath = resolveHunterStateFile(FORWARD_CACHE_FILE, cacheWorkspace, true);
    const diskCache = readJsonSafe(cachePath, { version: 1, entries: {} });
    const entries = diskCache.entries && typeof diskCache.entries === 'object' ? diskCache.entries : {};
    const nowMs = Date.now();
    const minDepth = Math.max(2, Math.min(lookbackDays, 15));
    const checkTrailing = isIsoWeekday(cutoffIso);
    const hasTrailingCoverage = (bars) => {
      if (!Array.isArray(bars) || bars.length === 0) return false;
      if (!checkTrailing) return true;
      const latest = bars[bars.length - 1]?.date;
      return Boolean(latest && calendarDaysDiff(latest, cutoffIso) <= 7);
    };
    const missing = [];

    for (const tk of allTickers) {
      const duckBarsForTk = barsByTicker[tk];
      if (duckBarsForTk && duckBarsForTk.length >= minDepth && hasTrailingCoverage(duckBarsForTk)) continue;
      const fetchSecid = toUsFetchSecid(tk);
      const cached = entries[fetchSecid] || entries[`${tk}.US`];
      if (cached && nowMs - Number(cached.updatedAtMs || 0) < 24 * 60 * 60 * 1000 && Array.isArray(cached.bars)) {
        const filtered = cached.bars
          .filter((b) => ISO_DATE_RE.test(b.date) && b.date <= cutoffIso && Number(b.close) > 0)
          .sort((a, b) => a.date.localeCompare(b.date));
        if (filtered.length >= minDepth && hasTrailingCoverage(filtered)) {
          barsByTicker[tk] = filtered;
          continue;
        }
      }
      missing.push({ tk, fetchSecid });
    }

    if (missing.length > 0 && !deps.skipLiveFallback) {
      const fetchKlinesFn = typeof deps.fetchMultiTimeframeKlines === 'function'
        ? deps.fetchMultiTimeframeKlines : require('./watchlist-service.cjs').fetchMultiTimeframeKlines;
      let dirty = false;
      const isHistorical = Boolean(deps.isHistorical) || cutoffIso < todayInMarketTz('US', deps.now);
      const fetchLimit = Math.max(lookbackDays, 240);
      const fetchOptions = isHistorical && cutoffIso ? { asOfDate: cutoffIso, replayOnly: true } : {};
      const maxFetch = Math.min(missing.length, Number(deps.maxUsLiveFetch) || 48);
      await mapWithConcurrency(missing.slice(0, maxFetch), 6, async ({ tk, fetchSecid }) => {
        try {
          const raw = await fetchKlinesFn(fetchSecid, 'US', 'day', fetchLimit, fetchOptions);
          if (Array.isArray(raw) && raw.length >= 2) {
            const clean = raw
              .map((b) => ({
                date: String(b.date || '').slice(0, 10),
                open: Number(b.open),
                high: Number(b.high),
                low: Number(b.low),
                close: Number(b.close),
                vol: b.vol != null ? Number(b.vol) : null,
                amt: b.amt != null ? Number(b.amt) : null,
                turnoverPct: b.turnoverPct != null ? Number(b.turnoverPct) : null,
              }))
              .filter((b) => ISO_DATE_RE.test(b.date) && Number.isFinite(b.close) && b.close > 0)
              .sort((a, b) => a.date.localeCompare(b.date));
            if (clean.length >= 2) {
              if (!isHistorical) {
                entries[fetchSecid] = { updatedAtMs: Date.now(), market: 'US', bars: clean };
                dirty = true;
              }
              const clipped = clean.filter((b) => b.date <= cutoffIso);
              const existing = barsByTicker[tk];
              const existingLatest = existing && existing.length > 0 ? existing[existing.length - 1].date : '';
              const clippedLatest = clipped.length > 0 ? clipped[clipped.length - 1].date : '';
              if (
                clipped.length >= 2 &&
                (!existing || clippedLatest > existingLatest || (clippedLatest === existingLatest && clipped.length > existing.length))
              ) {
                barsByTicker[tk] = clipped;
              }
            }
          }
        } catch {
          // ignore upstream failure for individual US ticker
        }
      });
      if (dirty) {
        try {
          writeJsonSafe(resolveHunterStateFile(FORWARD_CACHE_FILE, cacheWorkspace),
            { version: 1, updatedAt: new Date().toISOString(), entries });
        } catch {
          // non-fatal
        }
      }
    }

    return barsByTicker;
  }

  _computeDailyTickerChanges(barsByTicker, cutoffIso) {
    // ticker -> Map<dateIso, { secid, code, name, date, price, pct, amountYi, turnoverPct }>
    const byTickerDate = new Map();
    const allDates = new Set();

    for (const [tk, bars] of Object.entries(barsByTicker)) {
      const m = new Map();
      for (let i = 0; i < bars.length; i++) {
        const cur = bars[i];
        if (!cur || cur.date > cutoffIso) continue;
        const prevClose = cur.preClose && cur.preClose > 0 ? cur.preClose : i > 0 ? bars[i - 1].close : null;
        if (!prevClose || prevClose <= 0 || !cur.close || cur.close <= 0) continue;
        const pct = round2(((cur.close - prevClose) / prevClose) * 100);
        const rawAmt = cur.amt != null && Number.isFinite(cur.amt) ? cur.amt : cur.vol ? cur.vol * cur.close : null;
        const amountYi = rawAmt != null ? round2(rawAmt / 1e8) : null;
        const zh = US_TICKER_NAME_ZH[tk];
        m.set(cur.date, {
          secid: toUsFetchSecid(tk),
          symbol: `${tk}.US`,
          code: tk,
          name: zh && !zh.includes(tk) ? `${tk} · ${zh}` : tk,
          market: 'US',
          date: cur.date,
          price: round2(cur.close),
          pct,
          amountYi,
          turnoverPct: round2(cur.turnoverPct),
        });
        allDates.add(cur.date);
      }
      if (m.size > 0) byTickerDate.set(tk, m);
    }

    return {
      byTickerDate,
      sortedDates: [...allDates].filter((d) => d <= cutoffIso).sort((a, b) => a.localeCompare(b)),
    };
  }

  async getCycleMatrix(params = {}, deps = {}) {
    const cutoffIso = normalizeIsoDate(params.asOfDate) || todayInMarketTz('US', deps.now);
    const effDeps = {
      ...deps,
      ...(params.workspaceId && !deps.workspaceId ? { workspaceId: params.workspaceId } : {}),
      isHistorical: Boolean(normalizeIsoDate(params.asOfDate)),
    };
    const days = Math.max(1, Math.min(30, Number(params.days) || 10));
    const thresholdPct =
      params.thresholdPct !== undefined && params.thresholdPct !== null && params.thresholdPct !== ''
        ? Math.max(0.1, Math.min(200, Number(params.thresholdPct) || 5))
        : 5;

    const barsByTicker = await this._loadUsBarsMap(cutoffIso, days + 5, effDeps);
    const { byTickerDate, sortedDates } = this._computeDailyTickerChanges(barsByTicker, cutoffIso);
    const selectedDates = sortedDates.slice(-days);

    const matrix = {};
    const entityAgg = new Map();
    const globalTrend = [];

    for (const dateIso of selectedDates) {
      const globalHits = new Map();
      let topEntityLabel = null;
      let topEntityCount = 0;

      for (const ent of US_ENTITY_CATALOG) {
        const hits = [];
        for (const tk of ent.tickers) {
          const rec = byTickerDate.get(tk)?.get(dateIso);
          if (rec && rec.pct != null && rec.pct >= thresholdPct) {
            hits.push(rec);
            globalHits.set(tk, rec);
          }
        }
        if (hits.length > 0) {
          hits.sort((a, b) => Number(b.pct || 0) - Number(a.pct || 0));
          const leaders = hits.slice(0, 3).map((x, idx) => ({
            secid: x.secid,
            code: x.code,
            name: x.name,
            pct: x.pct,
            badge: ['龙头', '龙二', '龙三'][idx],
          }));
          if (!matrix[ent.key]) matrix[ent.key] = {};
          matrix[ent.key][dateIso] = {
            count: hits.length,
            lianbanCount: 0,
            maxLbc: 0,
            maxPct: hits[0].pct,
            leaders,
          };
          if (hits.length > topEntityCount) {
            topEntityCount = hits.length;
            topEntityLabel = ent.label;
          }
          if (!entityAgg.has(ent.key)) {
            entityAgg.set(ent.key, {
              key: ent.key,
              code: ent.code,
              label: ent.label, // Mandatory code disambiguation (e.g. XBI · 生物科技(等权))
              category: ent.category,
              totalCount: 0,
              activeDays: 0,
              maxSingleDayCount: 0,
              latestCount: 0,
              latestLeaders: [],
            });
          }
          const agg = entityAgg.get(ent.key);
          agg.totalCount += hits.length;
          agg.activeDays += 1;
          agg.maxSingleDayCount = Math.max(agg.maxSingleDayCount, hits.length);
          agg.latestCount = hits.length;
          agg.latestLeaders = leaders;
        }
      }

      globalTrend.push({
        date: dateIso,
        count: globalHits.size,
        lianbanCount: 0,
        topTheme: topEntityLabel,
      });
    }

    // Always include core disambiguated entities if active, sorted by activity
    const entities = [...entityAgg.values()]
      .sort((a, b) => {
        if (b.latestCount !== a.latestCount) return b.latestCount - a.latestCount;
        if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
        return b.activeDays - a.activeDays;
      })
      .map((e) => ({
        key: e.key,
        code: e.code,
        label: e.label,
        category: e.category,
        totalCount: e.totalCount,
        activeDays: e.activeDays,
        maxSingleDayCount: e.maxSingleDayCount,
        latestCount: e.latestCount,
        maxLbc: 0,
        leaders: e.latestLeaders,
      }));

    return {
      ok: true,
      supported: true,
      market: 'US',
      asOfDate: cutoffIso,
      days: selectedDates.length,
      thresholdPct,
      excludeSt: false,
      dates: selectedDates,
      entities,
      matrix,
      globalTrend,
      archiveStatus: {
        totalArchivedDays: sortedDates.length,
        latestArchivedDate: sortedDates.length > 0 ? sortedDates[sortedDates.length - 1] : null,
        backfilledCount: 0,
      },
    };
  }

  async getEntityTrend(params = {}, deps = {}) {
    const cutoffIso = normalizeIsoDate(params.asOfDate) || todayInMarketTz('US', deps.now);
    const effDeps = {
      ...deps,
      ...(params.workspaceId && !deps.workspaceId ? { workspaceId: params.workspaceId } : {}),
      isHistorical: Boolean(normalizeIsoDate(params.asOfDate)),
    };
    const days = Math.max(1, Math.min(40, Number(params.days) || 20));
    const thresholdPct =
      params.thresholdPct !== undefined && params.thresholdPct !== null && params.thresholdPct !== ''
        ? Math.max(0.1, Math.min(200, Number(params.thresholdPct) || 5))
        : 5;
    const key = String(params.key || '').trim().toUpperCase();
    const entity = US_ENTITY_CATALOG.find((e) => e.key === key || e.code === key) || null;

    const barsByTicker = await this._loadUsBarsMap(cutoffIso, days + 5, effDeps);
    const { byTickerDate, sortedDates } = this._computeDailyTickerChanges(barsByTicker, cutoffIso);
    const selectedDates = sortedDates.slice(-days);

    const targetTickers = entity
      ? entity.tickers
      : [...new Set(US_ENTITY_CATALOG.flatMap((e) => e.tickers))];

    const series = selectedDates.map((dateIso) => {
      const hits = [];
      for (const tk of targetTickers) {
        const rec = byTickerDate.get(tk)?.get(dateIso);
        if (rec && rec.pct != null && rec.pct >= thresholdPct) {
          hits.push(rec);
        }
      }
      hits.sort((a, b) => Number(b.pct || 0) - Number(a.pct || 0));
      return {
        date: dateIso,
        count: hits.length,
        lianbanCount: 0,
        maxLbc: 0,
        leaders: hits.slice(0, 3).map((x, idx) => ({
          secid: x.secid,
          code: x.code,
          name: x.name,
          pct: x.pct,
          badge: ['龙头', '龙二', '龙三'][idx],
        })),
      };
    });

    return {
      ok: true,
      supported: true,
      market: 'US',
      asOfDate: cutoffIso,
      key: entity ? entity.key : '__ALL__',
      label: entity ? entity.label : `全美核心池 (≥${thresholdPct}%)`,
      thresholdPct,
      series,
    };
  }

  async screenPool(params = {}, deps = {}) {
    const cutoffIso = normalizeIsoDate(params.asOfDate) || todayInMarketTz('US', deps.now);
    const effDeps = {
      ...deps,
      ...(params.workspaceId && !deps.workspaceId ? { workspaceId: params.workspaceId } : {}),
      isHistorical: Boolean(normalizeIsoDate(params.asOfDate)),
    };
    const windowDays = Math.max(1, Math.min(60, Number(params.windowDays) || 10));
    const thresholdPct =
      params.thresholdPct !== undefined && params.thresholdPct !== null && params.thresholdPct !== ''
        ? Math.max(0.1, Math.min(200, Number(params.thresholdPct) || 5))
        : 5;
    const dedupe = params.dedupe !== false;
    const rawKey = String(params.themeKey || params.entityKey || '').trim().toUpperCase();
    const targetEntity = rawKey && rawKey !== '__ALL__'
      ? US_ENTITY_CATALOG.find((e) => e.key === rawKey || e.code === rawKey) || null
      : null;

    const minPct = params.minPct !== undefined && params.minPct !== null && params.minPct !== '' ? Number(params.minPct) : thresholdPct;
    const maxPct = params.maxPct !== undefined && params.maxPct !== null && params.maxPct !== '' ? Number(params.maxPct) : null;
    const minAmountYi = params.minAmountYi !== undefined && params.minAmountYi !== null && params.minAmountYi !== '' ? Number(params.minAmountYi) : null;
    const minTurnoverPct = params.minTurnoverPct !== undefined && params.minTurnoverPct !== null && params.minTurnoverPct !== '' ? Number(params.minTurnoverPct) : null;
    const onlyLeader = Boolean(params.onlyLeader);
    const signalIds = Array.isArray(params.signalIds)
      ? params.signalIds.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const limit = Math.max(1, Math.min(300, Number(params.limit) || 120));

    const barsLookback = signalIds.length > 0 ? Math.max(windowDays + 5, 65) : windowDays + 5;
    const barsByTicker = await this._loadUsBarsMap(cutoffIso, barsLookback, effDeps);
    const { byTickerDate, sortedDates } = this._computeDailyTickerChanges(barsByTicker, cutoffIso);
    const windowDates = sortedDates.slice(-windowDays);

    const entitiesToScan = targetEntity ? [targetEntity] : US_ENTITY_CATALOG;
    const rawCandidates = [];
    for (const dateIso of windowDates) {
      for (const ent of entitiesToScan) {
        const dayHits = [];
        for (const tk of ent.tickers) {
          const rec = byTickerDate.get(tk)?.get(dateIso);
          if (rec && rec.pct != null && rec.pct >= thresholdPct) {
            dayHits.push(rec);
          }
        }
        dayHits.sort((a, b) => Number(b.pct || 0) - Number(a.pct || 0));
        dayHits.forEach((rec, idx) => {
          rawCandidates.push({
            ...rec,
            theme: ent.label,
            entityKey: ent.key,
            appearDate: dateIso,
            lbc: 0,
            stat: `单日 +${rec.pct}%`,
            leaderRank: idx < 3 ? idx + 1 : null,
            leaderBadge: idx < 3 ? ['龙头', '龙二', '龙三'][idx] : null,
          });
        });
      }
    }

    let items = [];
    if (dedupe) {
      const bySecid = new Map();
      for (const row of rawCandidates) {
        const existing = bySecid.get(row.secid);
        if (!existing) {
          bySecid.set(row.secid, {
            ...row,
            appearCount: 1,
            appearDates: [row.appearDate],
            themes: [row.theme],
          });
        } else {
          existing.appearCount += 1;
          if (!existing.appearDates.includes(row.appearDate)) existing.appearDates.push(row.appearDate);
          if (!existing.themes.includes(row.theme)) existing.themes.push(row.theme);
          const bestRank =
            existing.leaderRank && row.leaderRank
              ? Math.min(existing.leaderRank, row.leaderRank)
              : existing.leaderRank || row.leaderRank || null;
          Object.assign(existing, {
            ...row,
            appearCount: existing.appearCount,
            appearDates: existing.appearDates,
            themes: existing.themes,
            leaderRank: bestRank,
            leaderBadge: bestRank ? ['龙头', '龙二', '龙三'][bestRank - 1] : null,
          });
        }
      }
      items = [...bySecid.values()];
    } else {
      items = rawCandidates.map((r) => ({
        ...r,
        appearCount: 1,
        appearDates: [r.appearDate],
        themes: [r.theme],
      }));
    }

    items = items.filter((row) => {
      if (minPct !== null && Number.isFinite(minPct) && (row.pct == null || row.pct < minPct)) return false;
      if (maxPct !== null && Number.isFinite(maxPct) && (row.pct == null || row.pct > maxPct)) return false;
      if (minAmountYi !== null && Number.isFinite(minAmountYi) && (row.amountYi == null || row.amountYi < minAmountYi)) return false;
      if (minTurnoverPct !== null && Number.isFinite(minTurnoverPct) && (row.turnoverPct == null || row.turnoverPct < minTurnoverPct)) return false;
      if (onlyLeader && !row.leaderBadge) return false;
      return true;
    });

    let signalFilterApplied = signalIds.length === 0;
    let warning = null;
    if (signalIds.length > 0) {
      const matcher =
        'matchSignalIds' in effDeps
          ? typeof effDeps.matchSignalIds === 'function'
            ? effDeps.matchSignalIds
            : null
          : (() => {
              try {
                const sigMod = require('./signal-matrix-engine.cjs');
                return typeof sigMod?.matchPoolSignals === 'function' ? sigMod.matchPoolSignals : null;
              } catch {
                return null;
              }
            })();
      if (typeof matcher !== 'function') {
        signalFilterApplied = false;
        warning = '信号筛选模块暂不可用';
      } else if (items.length === 0) {
        signalFilterApplied = true;
      } else {
        try {
          const barsBySecid = {};
          for (const it of items) {
            const tk = String(it.code || '').replace(/\.US$/i, '').toUpperCase();
            if (Array.isArray(barsByTicker[tk]) && barsByTicker[tk].length > 0) {
              barsBySecid[it.secid] = barsByTicker[tk];
            }
          }
          const signalDeps = {
            ...(effDeps.signalDeps && typeof effDeps.signalDeps === 'object' ? effDeps.signalDeps : {}),
            ...(typeof effDeps.fetchMultiTimeframeKlines === 'function'
              ? { fetchMultiTimeframeKlines: effDeps.fetchMultiTimeframeKlines }
              : {}),
            ...(effDeps.technicalEngine ? { technicalEngine: effDeps.technicalEngine } : {}),
            ...(effDeps.strategyEngine ? { strategyEngine: effDeps.strategyEngine } : {}),
          };
          const matchRes = await matcher(
            {
              items,
              signalIds,
              asOfDate: cutoffIso,
              market: 'US',
              isReplay: Boolean(normalizeIsoDate(params.asOfDate)),
              barsBySecid,
            },
            signalDeps
          );
          if (Array.isArray(matchRes)) {
            items = matchRes;
            signalFilterApplied = true;
          } else {
            signalFilterApplied = false;
            warning = '信号筛选模块暂不可用';
          }
        } catch {
          signalFilterApplied = false;
          warning = '信号筛选模块暂不可用';
        }
      }
    }

    items.sort((a, b) => {
      const dateCmp = String(b.appearDate || '').localeCompare(String(a.appearDate || ''));
      if (dateCmp !== 0) return dateCmp;
      return Number(b.pct || 0) - Number(a.pct || 0);
    });

    const totalCandidates = items.length;
    deps.captureFullRanking?.(items);
    items = items.slice(0, limit);

    let forwardReturnsAttached = false;
    const explicitAttachFlag =
      params.attachForwardReturns !== undefined
        ? params.attachForwardReturns
        : params.includeForwardReturns;
    const isHistoricalRequest = Boolean(normalizeIsoDate(params.asOfDate));
    const shouldAttach =
      items.length > 0 &&
      (explicitAttachFlag === true || (isHistoricalRequest && explicitAttachFlag !== false));

    if (shouldAttach) {
      const fwdEngine = effDeps.forwardReturnEngine || require('./forward-return-engine.cjs');
      if (typeof fwdEngine?.computeForwardReturns === 'function') {
        try {
          const fwdRes = await fwdEngine.computeForwardReturns(
            {
              asOfDate: cutoffIso,
              horizons: [1, 5],
              items: items.map((it) => ({ secid: it.secid, market: 'US', baseClose: it.price })),
            },
            effDeps.forwardDeps || {}
          );
          if (fwdRes?.ok && fwdRes.results) {
            forwardReturnsAttached = true;
            items = items.map((it) => ({
              ...it,
              forwardReturn: fwdRes.results[it.secid] || null,
            }));
          }
        } catch {
          // non-fatal
        }
      }
    }

    return {
      ok: true,
      supported: true,
      market: 'US',
      asOfDate: cutoffIso,
      windowDays,
      thresholdPct,
      totalCandidates,
      forwardReturnsAttached,
      ...(signalIds.length > 0 ? { signalFilterApplied } : {}),
      ...(warning ? { warning } : {}),
      items,
    };
  }
}

// ============================================================================
// ConvertibleBondHunterAdapter (Clean Pluggable Stub)
// ============================================================================
class ConvertibleBondHunterAdapter {
  constructor() {
    this.market = 'CB';
    this.label = '可转债猎手（预留）';
  }

  _stubResponse(extra = {}) {
    return {
      ok: true,
      supported: false,
      market: 'CB',
      message: '可转债猎手接口已预留，敬请期待',
      dates: [],
      entities: [],
      matrix: {},
      globalTrend: [],
      series: [],
      items: [],
      ...extra,
    };
  }

  async getCycleMatrix(params = {}) {
    return this._stubResponse({ asOfDate: normalizeIsoDate(params.asOfDate) || todayLocalIso() });
  }

  async getEntityTrend(params = {}) {
    return this._stubResponse({
      asOfDate: normalizeIsoDate(params.asOfDate) || todayLocalIso(),
      key: String(params.key || ''),
      label: '可转债猎手（预留）',
    });
  }

  async screenPool(params = {}) {
    return this._stubResponse({
      asOfDate: normalizeIsoDate(params.asOfDate) || todayLocalIso(),
      totalCandidates: 0,
      forwardReturnsAttached: false,
    });
  }
}

// ============================================================================
// Pluggable Adapter Registry & Public API
// ============================================================================
const adapterRegistry = new Map([
  ['CN', new CnThemeHunterAdapter()],
  ['US', new UsHotHunterAdapter()],
  ['CB', new ConvertibleBondHunterAdapter()],
]);

function registerHunterAdapter(market, adapter) {
  const key = String(market || '').trim().toUpperCase();
  if (!key || !adapter) throw new Error('无效的市场猎手适配器注册参数');
  adapterRegistry.set(key, adapter);
}

function getHunterAdapter(market = 'CN') {
  const key = String(market || 'CN').trim().toUpperCase();
  const adapter = adapterRegistry.get(key);
  if (!adapter) {
    throw Object.assign(new Error('不支持的市场参数，仅支持 CN（A股）或 US（美股）'), { statusCode: 400 });
  }
  return adapter;
}

function listHunterAdapters() {
  return [...adapterRegistry.entries()].map(([market, adapter]) => ({
    market,
    label: adapter.label || market,
    supported: market !== 'CB',
  }));
}

async function getCycleMatrix(params = {}, deps = {}) {
  const adapter = getHunterAdapter(params.market || 'CN');
  return adapter.getCycleMatrix(params, deps);
}

async function getEntityTrend(params = {}, deps = {}) {
  const adapter = getHunterAdapter(params.market || 'CN');
  return adapter.getEntityTrend(params, deps);
}

async function screenPool(params = {}, deps = {}) {
  const adapter = getHunterAdapter(params.market || 'CN');
  return adapter.screenPool(params, deps);
}

// ============================================================================
// Hunter Auto-Tasks Persistence & Runner
// ============================================================================
function getTasksPath(deps = {}) {
  if (deps.tasksFilePath) return path.resolve(String(deps.tasksFilePath));
  return resolveHunterStateFile(HUNTER_TASKS_FILE, deps.workspaceId);
}

function normalizeTaskFilterObj(primary, secondary) {
  const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const p = isPlainObj(primary) ? primary : null;
  const s = isPlainObj(secondary) ? secondary : null;
  if (p && Object.keys(p).length > 0) return { ...p };
  if (s && Object.keys(s).length > 0) return { ...s };
  return p ? { ...p } : s ? { ...s } : {};
}

function listHunterTasks(deps = {}) {
  const filePath = getTasksPath(deps);
  const store = readJsonSafe(filePath, { version: 1, items: [] });
  const rawItems = Array.isArray(store.items) ? store.items : [];
  const items = rawItems.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const filterObj = normalizeTaskFilterObj(it.filter, it.criteria);
    return {
      ...it,
      filter: filterObj,
      criteria: filterObj,
    };
  });
  return { ok: true, items };
}

function saveHunterTask(payload = {}, deps = {}) {
  if (!payload || typeof payload !== 'object') {
    throw Object.assign(new Error('请求体必须为对象'), { statusCode: 400 });
  }
  const name = String(payload.name || '').trim();
  if (!name) {
    throw Object.assign(new Error('请提供猎手任务名称 name'), { statusCode: 400 });
  }
  const market = String(payload.market || 'CN').trim().toUpperCase();
  if (!adapterRegistry.has(market)) {
    throw Object.assign(new Error('不支持的市场参数，仅支持 CN（A股）或 US（美股）'), { statusCode: 400 });
  }
  const filePath = getTasksPath(deps);
  const store = readJsonSafe(filePath, { version: 1, items: [] });
  const items = Array.isArray(store.items) ? [...store.items] : [];
  const now = nowOffsetISO();
  const id = String(payload.id || `ht-${crypto.randomBytes(4).toString('hex')}`).trim();
  const existingIdx = items.findIndex((x) => x.id === id);
  const prevTask = existingIdx >= 0 ? items[existingIdx] : null;
  const filterObj = normalizeTaskFilterObj(payload.filter, payload.criteria);

  const task = {
    id,
    name: name.slice(0, 80),
    market,
    enabled: payload.enabled !== false,
    schedule: ['post_close', 'intraday', 'manual'].includes(payload.schedule) ? payload.schedule : 'post_close',
    filter: filterObj,
    criteria: filterObj,
    ...(prevTask?.lastRunAt ? { lastRunAt: prevTask.lastRunAt } : {}),
    ...(prevTask?.lastMatchedCount !== undefined ? { lastMatchedCount: prevTask.lastMatchedCount } : {}),
    createdAt: prevTask?.createdAt || now,
    updatedAt: now,
  };

  if (existingIdx >= 0) items[existingIdx] = task;
  else items.unshift(task);

  writeJsonSafe(filePath, { version: 1, updatedAt: now, items: items.slice(0, 100) });
  return { ok: true, task };
}

async function runSavedHunterTasks(scheduleType = 'post_close', opts = {}, deps = {}) {
  const targetSchedule = String(scheduleType || 'post_close').trim() || 'post_close';
  const workspaceId = opts?.workspaceId ?? deps?.workspaceId;
  const effectiveDeps = {
    ...deps,
    ...(workspaceId ? { workspaceId } : {}),
    ...(opts?.tasksFilePath && !deps?.tasksFilePath ? { tasksFilePath: opts.tasksFilePath } : {}),
  };
  const filePath = getTasksPath(effectiveDeps);
  const initialStore = readJsonSafe(filePath, { version: 1, items: [] });
  const initialItems = Array.isArray(initialStore.items) ? initialStore.items : [];

  const toRun = initialItems.filter((t) => {
    if (!t || typeof t !== 'object' || t.enabled === false) return false;
    if (opts?.taskId && t.id !== opts.taskId) return false;
    if (targetSchedule === 'all') return true;
    return (t.schedule || 'post_close') === targetSchedule;
  });

  if (toRun.length === 0) {
    return { ok: true, schedule: targetSchedule, executed: 0, results: [] };
  }

  const runScreenFn = typeof effectiveDeps.screenPool === 'function' ? effectiveDeps.screenPool : screenPool;
  const results = [];
  const updatesById = new Map();
  const intradayDate = todayLocalIso();
  let intradayCnDay;

  for (const task of toRun) {
    const filterObj = normalizeTaskFilterObj(task.filter, task.criteria);
    const screenParams = {
      ...filterObj,
      market: task.market || filterObj.market || 'CN',
      ...(opts?.asOfDate ? { asOfDate: opts.asOfDate } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    };
    const runAt = nowOffsetISO();
    try {
      const market = String(screenParams.market).trim().toUpperCase();
      if (market === 'US') {
        const denied = entitlementGuard.checkFeatureEntitlement('cross_market_hunter');
        if (denied) throw new Error(denied.message);
      }
      if (screenParams.asOfDate) {
        const denied = entitlementGuard.checkFeatureEntitlement('global_time_replay');
        if (denied) throw new Error(denied.message);
      }
      let screenDeps = effectiveDeps;
      if (task.schedule === 'intraday' && market === 'CN' && !screenParams.asOfDate) {
        intradayCnDay ??= fetchIntradayCnDay(intradayDate, effectiveDeps);
        screenDeps = { ...effectiveDeps, intradayDay: await intradayCnDay };
      }
      const res = await runScreenFn(screenParams, screenDeps);
      if (!Array.isArray(res?.items) || res.ok === false || res.supported === false || res.signalFilterApplied === false) {
        throw new Error(res?.error || res?.warning || res?.message || '选股条件未完整执行');
      }
      const matchedCount = res.items.length;
      const entry = {
        taskId: task.id,
        name: task.name,
        market: screenParams.market,
        ok: true,
        matchedCount,
        totalCandidates: res?.totalCandidates ?? matchedCount,
        runAt,
      };
      results.push(entry);
      updatesById.set(task.id, entry);
    } catch (err) {
      const entry = {
        taskId: task.id,
        name: task.name,
        market: screenParams.market,
        ok: false,
        error: err?.message || '猎手自动任务执行失败',
        runAt,
      };
      results.push(entry);
      updatesById.set(task.id, entry);
    }
  }

  // Re-read latest file before writing back so concurrent task saves are never clobbered
  const latestStore = readJsonSafe(filePath, { version: 1, items: [] });
  const latestItems = Array.isArray(latestStore.items) ? [...latestStore.items] : [];
  const updatedItems = latestItems.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const upd = updatesById.get(it.id);
    if (!upd) return it;
    return {
      ...it,
      lastRunAt: upd.runAt,
      ...(upd.ok ? { lastMatchedCount: upd.matchedCount, lastError: undefined } : { lastError: upd.error }),
    };
  });
  writeJsonSafe(filePath, { version: 1, updatedAt: nowOffsetISO(), items: updatedItems.slice(0, 100) });

  return {
    ok: true,
    schedule: targetSchedule,
    executed: results.length,
    results,
  };
}

/**
 * 供 Lane B（signal-matrix-engine.cjs / scheduler-service.cjs）读取最近活跃猎手股池
 */
async function getActiveHunterPool({ market = 'CN', days = 5, limit = 60, asOfDate = null } = {}, deps = {}) {
  const mkt = String(market || 'CN').trim().toUpperCase();
  const cap = Math.max(1, Math.min(200, Number(limit) || 60));
  const winDays = Math.max(1, Math.min(30, Number(days) || 5));
  const cutoffIso = normalizeIsoDate(asOfDate) || todayInMarketTz(mkt, deps.now);

  if (mkt === 'CN') {
    const archive = loadCnArchive(deps);
    const eligibleDates = Object.keys(archive.days)
      .filter((d) => d <= cutoffIso)
      .sort((a, b) => a.localeCompare(b))
      .slice(-winDays);

    const bySecid = new Map();
    for (const dateIso of [...eligibleDates].reverse()) {
      const stocks = getFilteredStocksForDay(archive.days[dateIso], true);
      for (const s of stocks) {
        const existing = bySecid.get(s.secid);
        if (existing) {
          if (!existing.hitDates.includes(dateIso)) {
            existing.hitDates.push(dateIso);
          }
          continue;
        }
        if (bySecid.size < cap) {
          bySecid.set(s.secid, {
            secid: s.secid,
            code: s.code,
            name: s.name,
            market: 'CN',
            theme: s.theme,
            lbc: s.lbc,
            badge: s.leaderBadge,
            date: dateIso,
            hitDates: [dateIso],
          });
        }
      }
    }
    return [...bySecid.values()].map((row) => ({
      ...row,
      hitDates: row.hitDates.sort((a, b) => a.localeCompare(b)),
    }));
  }

  if (mkt === 'US') {
    const res = await screenPool(
      { market: 'US', windowDays: winDays, asOfDate: cutoffIso, limit: cap, attachForwardReturns: false },
      deps
    );
    return (res.items || []).map((it) => {
      const rawDates = Array.isArray(it.appearDates) && it.appearDates.length > 0 ? it.appearDates : [it.appearDate];
      const hitDates = [...new Set(rawDates.filter((d) => d && d <= cutoffIso))].sort((a, b) => a.localeCompare(b));
      return {
        secid: it.secid,
        code: it.code,
        name: it.name,
        market: 'US',
        theme: it.theme,
        lbc: 0,
        badge: it.leaderBadge,
        date: it.appearDate,
        hitDates,
      };
    });
  }

  if (mkt === 'ALL') {
    const [cnRows, usRows] = await Promise.all([
      getActiveHunterPool({ market: 'CN', days: winDays, limit: cap, asOfDate: cutoffIso }, deps),
      getActiveHunterPool({ market: 'US', days: winDays, limit: cap, asOfDate }, deps).catch(() => []),
    ]);
    const merged = [];
    const seen = new Set();
    const maxLen = Math.max(cnRows.length, usRows.length);
    for (let i = 0; i < maxLen && merged.length < cap; i++) {
      for (const row of [cnRows[i], usRows[i]]) {
        if (!row || !row.secid || seen.has(row.secid)) continue;
        seen.add(row.secid);
        merged.push(row);
        if (merged.length >= cap) break;
      }
    }
    return merged;
  }

  return [];
}

module.exports = {
  todayInMarketTz,
  US_ENTITY_CATALOG,
  CnThemeHunterAdapter,
  UsHotHunterAdapter,
  ConvertibleBondHunterAdapter,
  registerHunterAdapter,
  getHunterAdapter,
  listHunterAdapters,
  archiveDailyThemeCycle,
  getCycleMatrix,
  getEntityTrend,
  screenPool,
  listHunterTasks,
  saveHunterTask,
  runSavedHunterTasks,
  getActiveHunterPool,
  readUsDuckDbBarsReadOnly,
};
