'use strict';

/**
 * 机构级 ETF 盘中实时资金流向与官方申购申赎监控引擎（server/etf-flow-engine.cjs）
 *
 * 严格遵循三轨口径隔离、纯读查询无副作用与零第三方私有依赖原则：
 * 1) 盘中分钟观测与节奏对比（20 只代表性宽基 ETF 独立取数 + 分钟成交额合计 + 上证综指分时 + 同篮子20日均量/放量日节奏线 + 12 主题定权合成基期1000分时）
 * 2) 盘中二级市场估算（主力净额供应商口径 + 原始4位精度 IOPV 折溢价 bp + 校验态盘口价差 + 套利申赎倾向分级 + 跨指数族宽基疑似承接共振雷达）
 * 3) 盘后官方份额推导与清算确认（严格隔离：GET 看板绝不向官方历史库写入盘中快照；仅经验证的盘后官方导入入库，区分享额推导 vs 清算确认 vs 区间变化 vs 不可比）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  APP_ROOT,
  getStateDir,
  hasThreeLibraries,
  getActiveProjectRootReadOnly,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { fetchIntradayWithVolume, fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');
const {
  isEmClistInCooldown,
  markEmClistFailed,
  fetchActiveEtfSecidsFallback,
} = require('./cn-clist-fallback.cjs');
const { fetchEastmoneyJson, isEastmoneyUrl } = require('./eastmoney-rate-limiter.cjs');
const { evaluateMarketSession } = require('./equity-session-calendar.cjs');

const DISCLOSURE_BANNER =
  '主动交易净额为二级市场估算。折溢价用于观察套利条件和申赎倾向。一级市场净申赎以清算确认或注明口径的盘后份额推导为准。';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
  Accept: 'application/json,text/plain,*/*',
  Connection: 'close',
};

const CORE_20_BROAD_ETFS = [
  { code: '510300', secid: '1.510300', name: '沪深300ETF', manager: '华泰柏瑞', indexGroup: '沪深300', anchor: true },
  { code: '510500', secid: '1.510500', name: '中证500ETF', manager: '南方', indexGroup: '中证500', anchor: true },
  { code: '512100', secid: '1.512100', name: '中证1000ETF', manager: '南方', indexGroup: '中证1000', anchor: true },
  { code: '159915', secid: '0.159915', name: '创业板ETF', manager: '易方达', indexGroup: '创业板指', anchor: true },
  { code: '588000', secid: '1.588000', name: '科创50ETF', manager: '华夏', indexGroup: '科创50', anchor: true },
  { code: '510050', secid: '1.510050', name: '上证50ETF', manager: '华夏', indexGroup: '上证50', anchor: true },
  { code: '512050', secid: '1.512050', name: '中证A500ETF', manager: '华夏', indexGroup: '中证A500', anchor: true },
  { code: '510310', secid: '1.510310', name: '沪深300ETF易方达', manager: '易方达', indexGroup: '沪深300', anchor: false },
  { code: '510330', secid: '1.510330', name: '沪深300ETF华夏', manager: '华夏', indexGroup: '沪深300', anchor: false },
  { code: '159919', secid: '0.159919', name: '沪深300ETF嘉实', manager: '嘉实', indexGroup: '沪深300', anchor: false },
  { code: '159845', secid: '0.159845', name: '中证1000ETF华夏', manager: '华夏', indexGroup: '中证1000', anchor: false },
  { code: '560010', secid: '1.560010', name: '中证1000ETF广发', manager: '广发', indexGroup: '中证1000', anchor: false },
  { code: '588080', secid: '1.588080', name: '科创板50ETF易方达', manager: '易方达', indexGroup: '科创50', anchor: false },
  { code: '159949', secid: '0.159949', name: '创业板50ETF', manager: '华安', indexGroup: '创业板50', anchor: false },
  { code: '588300', secid: '1.588300', name: '双创50ETF南方', manager: '南方', indexGroup: '双创50', anchor: false },
  { code: '563300', secid: '1.563300', name: '中证2000ETF', manager: '华泰柏瑞', indexGroup: '中证2000', anchor: false },
  { code: '159628', secid: '0.159628', name: '国证2000ETF', manager: '万家', indexGroup: '国证2000', anchor: false },
  { code: '159338', secid: '0.159338', name: '中证A500ETF国泰', manager: '国泰', indexGroup: '中证A500', anchor: false },
  { code: '512500', secid: '1.512500', name: '中证500ETF华夏', manager: '华夏', indexGroup: '中证500', anchor: false },
  { code: '510880', secid: '1.510880', name: '红利ETF', manager: '华泰柏瑞', indexGroup: '其他宽基', anchor: false },
];

const CORE_20_BY_CODE = new Map(CORE_20_BROAD_ETFS.map((e) => [e.code, e]));

const BROAD_HEATMAP_GROUPS = [
  '沪深300',
  '中证1000',
  '中证500',
  '科创50',
  '中证A500',
  '创业板指',
  '上证50',
  '创业板50',
  '双创50',
  '中证2000',
  '国证2000',
  '其他宽基',
];

const THEME_ETF_BASKETS = [
  { id: 'chip', name: '芯片/半导体', secids: ['1.512480', '0.159995', '1.588200', '0.159813', '1.512760'] },
  { id: 'semi_equip', name: '半导体设备', secids: ['1.562590', '0.159516', '1.560780', '0.159558'] },
  { id: 'optical_ai', name: '光模块/AI算力', secids: ['1.515880', '0.159819', '1.515070', '0.159509', '1.588760'] },
  { id: 'robot', name: '机器人/自动化', secids: ['1.562500', '0.159770', '1.562360', '0.159559'] },
  { id: 'aerospace', name: '军工/商业航天', secids: ['1.512660', '1.512710', '1.512670', '0.159206'] },
  { id: 'pharma', name: '创新药/医药', secids: ['0.159992', '1.512010', '1.512170', '1.513120'] },
  { id: 'dividend', name: '高股息红利', secids: ['1.510880', '1.512890', '1.515180', '0.159545'] },
  { id: 'broker', name: '券商/非银金融', secids: ['1.512880', '1.512000', '1.512800', '0.159842'] },
  { id: 'liquor', name: '白酒/消费', secids: ['1.512690', '0.159928', '1.515650'] },
  { id: 'gold_metal', name: '黄金/有色金属', secids: ['1.518880', '0.159934', '1.512400', '1.517520'] },
  { id: 'energy_coal', name: '油气/煤炭能源', secids: ['1.515220', '0.159697', '1.561360', '1.516160'] },
  { id: 'hk_tech', name: '恒生科技(跨境)', secids: ['1.513180', '1.513130', '1.513050', '0.159740'] },
];

// 工作空间与代数隔离：防止旧空间在途请求污染新空间缓存或落盘
let workspaceGeneration = 1;
const cache = new Map();

function getReadOnlyWorkspaceKey() {
  return path.join(getActiveProjectRootReadOnly(), '现行三库');
}

function resolveWorkspaceShareHistoryFile(workspaceId, readOnly = false) {
  const rawWs = workspaceId ? String(workspaceId).trim() : '';
  if (!rawWs) {
    return readOnly ? workspaceStateFileReadOnly('etf-shares-history.local.json') : workspaceStateFile('etf-shares-history.local.json');
  }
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
    return path.join(stateDir, 'etf-shares-history.local.json');
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portablePath = path.join(stateDir, `ws-sub-${portableHash}-etf-shares-history.local.json`);
    if (fs.existsSync(portablePath)) return portablePath;
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyPath = path.join(stateDir, `ws-${legacyHash}-etf-shares-history.local.json`);
    if (fs.existsSync(legacyPath)) {
      if (readOnly) return legacyPath;
      try {
        fs.copyFileSync(legacyPath, portablePath);
      } catch {
        return legacyPath;
      }
    }
    return portablePath;
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-etf-shares-history.local.json`);
}

function getWorkspaceGuard(options = {}) {
  if (options?.workspaceId) {
    const pinnedWs = path.resolve(String(options.workspaceId).trim());
    return {
      workspaceKey: path.join(pinnedWs, '现行三库'),
      generation: workspaceGeneration,
      readOnlyHistoryPath: options?.shareHistoryReadPath || resolveWorkspaceShareHistoryFile(pinnedWs, true),
      isPinned: true,
    };
  }
  return {
    workspaceKey: getReadOnlyWorkspaceKey(),
    generation: workspaceGeneration,
    readOnlyHistoryPath: workspaceStateFileReadOnly('etf-shares-history.local.json'),
    isPinned: false,
  };
}

function isGuardActive(guard) {
  if (!guard || guard.isPinned) return true;
  return guard.generation === workspaceGeneration && guard.workspaceKey === getReadOnlyWorkspaceKey();
}

function assertGuardActive(guard, msg = '工作空间在请求期间已切换，已中止返回以防跨空间串库') {
  if (!isGuardActive(guard)) {
    const err = new Error(msg);
    err.statusCode = 409;
    err.code = 'WORKSPACE_SWITCHED';
    throw err;
  }
}

function scopedCacheKey(key, guard) {
  return `${guard.workspaceKey}::g${guard.generation}::${key}`;
}

function getCached(key, ttlMs, guard = getWorkspaceGuard()) {
  const hit = cache.get(scopedCacheKey(key, guard));
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data;
  return null;
}

function setCached(key, data, guard = getWorkspaceGuard()) {
  // 若请求在途期间工作空间已切换，丢弃旧请求结果不回填缓存
  if (!guard.isPinned && (guard.generation !== workspaceGeneration || guard.workspaceKey !== getReadOnlyWorkspaceKey())) {
    return data;
  }
  cache.set(scopedCacheKey(key, guard), { ts: Date.now(), data });
  return data;
}

function clearEtfCaches() {
  workspaceGeneration += 1;
  cache.clear();
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function round4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null;
}

function toYi(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number((n / 1e8).toFixed(2)) : null;
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function todayISO() {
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
    // fallback
  }
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 严格格里高利历日期校验（拦截 2026-13-01、2026-02-30 等非法日期，绝不触发 RangeError）
 */
function parseStrictCalendarDate(raw) {
  const s = String(raw || '').trim().slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, day));
  if (Number.isNaN(dt.getTime())) return null;
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== day) return null;
  return { iso: s, date: dt, dow: dt.getUTCDay() };
}

function cnTradingMinuteSlot(hhmm) {
  const m = String(hhmm || '').match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  // 上午 09:30..11:30 -> 0..120；下午 13:01..15:00 -> 121..240
  if (mins >= 570 && mins <= 690) return mins - 570;
  if (mins >= 780 && mins <= 900) return 120 + (mins - 780);
  return null;
}

/**
 * 严格中国内地 A 股连续竞价时段判定（使用法定交易日历，Asia/Shanghai 09:30–11:30 & 13:00–15:00）
 * 剔除周末、法定节假日、盘前、午休、盘后与 unknown_calendar，防止在非交易时段误标 live 或出具实时 IOPV 套利倾向
 */
function isCnTradingWindow(d = new Date()) {
  const res = evaluateMarketSession({
    market: 'CN',
    now: d,
    taskCategory: 'trading_session',
    slotOrRuleId: 'etf_flow',
  });
  return res.allowed;
}

function weekdaysBetween(dateA, dateB) {
  const pa = parseStrictCalendarDate(dateA);
  const pb = parseStrictCalendarDate(dateB);
  if (!pa || !pb) return null;
  const start = pa.date;
  const end = pb.date;
  if (end <= start) return 0;
  let count = 0;
  const cur = new Date(start.getTime() + 86400000);
  while (cur <= end && count < 365) {
    const day = cur.getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return count;
}

function lastNWeekdays(endDateStr, n = 22) {
  const parsed = parseStrictCalendarDate(endDateStr) || parseStrictCalendarDate(todayISO());
  const base = parsed ? parsed.date : new Date();
  const out = [];
  const cur = new Date(base.getTime());
  while (out.length < n) {
    const day = cur.getUTCDay();
    if (day !== 0 && day !== 6) {
      out.push(cur.toISOString().slice(0, 10));
    }
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  return out; // newest first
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

async function fetchJson(url, timeoutMs = 8500, signal = null) {
  throwIfAborted(signal);
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs, signal });
  }
  const resp = await fetch(url, { headers: HEADERS, signal: combineAbortSignal(signal, timeoutMs) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return await resp.json();
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      try {
        out[i] = await fn(items[i], i);
      } catch {
        out[i] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

// ============================================================================
// 0. 统一分钟与日线适配归一化层（兼容 watchlist-service {t,p,a,v}/{amt} 与 trends2 原始口径）
// ============================================================================

function normalizeIntradayTrend(raw) {
  if (!raw || !Array.isArray(raw.points) || raw.points.length === 0) {
    return { available: false, tradeDate: null, preClose: null, amountSource: 'missing', points: [] };
  }
  const preClose = Number(raw.preClose);
  const topDate = parseStrictCalendarDate(raw.tradeDate)?.iso || null;
  let hasRawAmount = false;
  let hasEstimatedAmount = false;
  let hasMissingAmount = false;
  const points = [];

  for (const pt of raw.points) {
    if (!pt || typeof pt !== 'object') continue;
    const rawTime = String(pt.time ?? pt.t ?? '').trim();
    if (!rawTime) continue;
    const dateFromTime = parseStrictCalendarDate(rawTime.slice(0, 10))?.iso || null;
    const hhmmMatch = rawTime.match(/(\d{2}:\d{2})/);
    const time = hhmmMatch ? hhmmMatch[1] : rawTime.slice(-5);
    if (!/^\d{2}:\d{2}$/.test(time)) continue;
    // 剔除 09:30 前虚拟试盘噪音
    if (time < '09:30') continue;

    const price = Number(pt.price ?? pt.p);
    if (!Number.isFinite(price) || price <= 0) continue;

    const rawAmt = pt.amount ?? pt.amt;
    let amount = null;
    let pointAmtSource = 'missing';
    if (rawAmt != null && rawAmt !== '' && Number.isFinite(Number(rawAmt)) && Number(rawAmt) >= 0) {
      amount = Number(rawAmt);
      hasRawAmount = true;
      pointAmtSource = 'exchange_raw';
    } else if (pt.v != null && pt.v !== '' && Number.isFinite(Number(pt.v)) && Number(pt.v) >= 0) {
      // watchlist-service 腾讯分时仅返回成交量(手)，无原始成交额时按 价格×手数×100 做显式估算并打标
      amount = Number(pt.v) * price * 100;
      hasEstimatedAmount = true;
      pointAmtSource = 'estimated_vol_x_price';
    } else {
      hasMissingAmount = true;
    }

    points.push({
      tradeDate: dateFromTime || topDate || null,
      time,
      price: round4(price),
      avgPrice: Number.isFinite(Number(pt.avg ?? pt.a)) ? round4(Number(pt.avg ?? pt.a)) : null,
      amount: amount != null ? Number(amount.toFixed(2)) : null,
      amountSource: pointAmtSource,
      volume: Number.isFinite(Number(pt.volume ?? pt.v)) ? Number(pt.volume ?? pt.v) : null,
    });
  }

  const inferredDate = topDate || points[points.length - 1]?.tradeDate || null;
  const amountSource =
    hasRawAmount && hasEstimatedAmount
      ? 'mixed_with_estimated'
      : hasRawAmount
      ? 'exchange_raw'
      : hasEstimatedAmount
      ? 'estimated_vol_x_price'
      : 'missing';
  return {
    available: points.length > 0,
    tradeDate: inferredDate,
    preClose: Number.isFinite(preClose) && preClose > 0 ? round4(preClose) : null,
    amountSource,
    hasMissingAmount,
    points,
  };
}

function extractDailyBarAmountYuan(k) {
  if (!k || typeof k !== 'object') return null;
  const raw = k.amount ?? k.amt;
  if (raw != null && Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
  // 若仅有成交量(手)与收盘价且无原始成交额，不静默填 0，返回 null（由调用方标缺失）
  return null;
}

async function fetchDirectEastmoneyIntraday(secid, signal = null) {
  if (signal?.aborted) return null;
  const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=1`;
  const json = await fetchJson(url, 7000, signal);
  const d = json?.data;
  if (!d || !Array.isArray(d.trends) || d.trends.length === 0) return null;
  const preClose = Number(d.preClose);
  const rawPoints = [];
  let tradeDate = null;
  for (const row of d.trends) {
    const parts = String(row).split(',');
    const dtStr = parts[0] || '';
    const [datePart] = dtStr.split(' ');
    if (datePart && parseStrictCalendarDate(datePart)) tradeDate = datePart;
    const parseOptNum = (raw) => {
      if (raw == null) return null;
      const s = String(raw).trim();
      if (!s || s === '-') return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    rawPoints.push({
      time: dtStr,
      price: parseOptNum(parts[2]),
      volume: parseOptNum(parts[5]),
      amount: parseOptNum(parts[6]),
      avg: parseOptNum(parts[7]),
    });
  }
  return normalizeIntradayTrend({
    available: true,
    tradeDate,
    preClose,
    points: rawPoints,
  });
}

function secidToTencentSym(secid) {
  const s = String(secid || '').trim();
  const m = s.match(/^([01])\.(\d{6})$/);
  if (!m) return '';
  return `${m[1] === '1' ? 'sh' : 'sz'}${m[2]}`;
}

async function fetchDirectTencentIntraday(secid, signal = null) {
  const sym = secidToTencentSym(secid);
  if (!sym || signal?.aborted) return null;
  const urls = [
    `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(sym)}`,
    `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/minute/query?code=${encodeURIComponent(sym)}`,
  ];
  for (const u of urls) {
    if (signal?.aborted) return null;
    try {
      const resp = await fetch(u, {
        headers: {
          'User-Agent': HEADERS['User-Agent'],
          Referer: 'https://gu.qq.com/',
          Connection: 'close',
        },
        signal: combineAbortSignal(signal, 6000),
      });
      if (!resp.ok) continue;
      const json = await resp.json();
      const node = json?.data?.[sym];
      const rows = node?.data?.data;
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const rawDate = String(node?.data?.date || '').trim();
      const tradeDate = /^\d{8}$/.test(rawDate)
        ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
        : null;
      const preClose = Number(node?.qt?.[sym]?.[4]);
      let prevCumVol = 0;
      let prevCumAmt = 0;
      const rawPoints = [];
      for (const row of rows) {
        const parts = String(row || '').trim().split(/\s+/);
        if (parts.length < 3) continue;
        const hhmmRaw = parts[0];
        if (!/^\d{4}$/.test(hhmmRaw)) continue;
        const time = `${hhmmRaw.slice(0, 2)}:${hhmmRaw.slice(2, 4)}`;
        const price = Number(parts[1]);
        const cumVol = Number(parts[2]);
        const cumAmt = parts.length >= 4 ? Number(parts[3]) : NaN;
        if (!Number.isFinite(price) || price <= 0) continue;
        const volDelta = Number.isFinite(cumVol) ? Math.max(0, cumVol - prevCumVol) : null;
        const amtDelta = Number.isFinite(cumAmt) ? Math.max(0, cumAmt - prevCumAmt) : null;
        if (Number.isFinite(cumVol)) prevCumVol = cumVol;
        if (Number.isFinite(cumAmt)) prevCumAmt = cumAmt;
        rawPoints.push({
          time: tradeDate ? `${tradeDate} ${time}` : time,
          price,
          volume: volDelta,
          amount: amtDelta,
        });
      }
      const norm = normalizeIntradayTrend({
        available: true,
        tradeDate,
        preClose,
        points: rawPoints,
      });
      if (norm.available) return norm;
    } catch {
      // try next mirror
    }
  }
  return null;
}

async function fetchEtfIntradayNormalized(secid, signal = null) {
  if (signal?.aborted) return normalizeIntradayTrend(null);
  try {
    const direct = await fetchDirectEastmoneyIntraday(secid, signal);
    if (direct && direct.available) return direct;
  } catch {
    // fallback to Tencent direct minute API
  }
  if (signal?.aborted) return normalizeIntradayTrend(null);
  const tencentDirect = await fetchDirectTencentIntraday(secid, signal).catch(() => null);
  if (tencentDirect && tencentDirect.available) return tencentDirect;
  if (signal?.aborted) return normalizeIntradayTrend(null);
  const fallback = await fetchIntradayWithVolume(secid, 'CN', 245).catch(() => null);
  return normalizeIntradayTrend(fallback);
}

async function fetchDirectTencentDailyKlines(secid, limit = 25, signal = null) {
  const sym = secidToTencentSym(secid);
  if (!sym || signal?.aborted) return [];
  const urls = [
    `https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=${encodeURIComponent(sym)},day,,,${limit},qfq`,
    `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${encodeURIComponent(sym)},day,,,${limit},qfq`,
  ];
  for (const u of urls) {
    if (signal?.aborted) return [];
    try {
      const resp = await fetch(u, {
        headers: {
          'User-Agent': HEADERS['User-Agent'],
          Referer: 'https://gu.qq.com/',
          Connection: 'close',
        },
        signal: combineAbortSignal(signal, 6000),
      });
      if (!resp.ok) continue;
      const json = await resp.json();
      const node = json?.data?.[sym];
      const rows = node?.qfqday || node?.day;
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const parsed = [];
      for (const r of rows) {
        if (!Array.isArray(r) || r.length < 6) continue;
        const date = String(r[0] || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        // 腾讯 newfqkline：r[5]=成交量(手)，r[8]=交易所原始成交额(万元) -> * 1e4 得精确人民币元
        const amtWan = r.length >= 9 ? Number(r[8]) : NaN;
        const amtYuan = Number.isFinite(amtWan) && amtWan > 0 ? amtWan * 1e4 : null;
        parsed.push({
          date,
          open: round4(r[1]),
          close: round4(r[2]),
          high: round4(r[3]),
          low: round4(r[4]),
          vol: Number(r[5]) || 0,
          amt: amtYuan,
          amount: amtYuan,
        });
      }
      if (parsed.length > 0) return parsed;
    } catch {
      // try next mirror
    }
  }
  return [];
}

async function fetchDirectEastmoneyDailyKlines(secid, limit = 25, signal = null) {
  if (signal?.aborted) return [];
  try {
    const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=1&end=20500101&lmt=${limit}`;
    const json = await fetchJson(url, 7000, signal);
    const rows = json?.data?.klines || [];
    if (rows.length > 0) {
      return rows.map((row) => {
        const p = String(row).split(',');
        return {
          date: p[0],
          open: round4(p[1]),
          close: round4(p[2]),
          high: round4(p[3]),
          low: round4(p[4]),
          vol: Number(p[5]) || 0,
          amt: Number(p[6]) || 0,
          amount: Number(p[6]) || 0,
        };
      });
    }
  } catch {
    // fallback to Tencent newfqkline
  }
  if (signal?.aborted) return [];
  const tencentRows = await fetchDirectTencentDailyKlines(secid, limit, signal).catch(() => []);
  if (tencentRows.length > 0) return tencentRows;
  if (signal?.aborted) return [];
  const fallback = await fetchMultiTimeframeKlines(secid, 'CN', 'day', limit).catch(() => []);
  return Array.isArray(fallback) ? fallback : [];
}

// ============================================================================
// 1. 确定性分类与盘中套利申赎倾向评估（纯函数，可 100% 离线单测）
// ============================================================================

function classifyEtf(code, name) {
  const c = String(code || '').trim();
  const n = String(name || '').trim();
  const core = CORE_20_BY_CODE.get(c);
  if (core) {
    return { category: 'broad', indexGroup: core.indexGroup, isCore20: true, isAnchor7: core.anchor, underlyingMarket: 'CN' };
  }
  // 跨境优先于商品判定！防止“美国原油ETF / 标普油气 / 德国 / 全球黄金QDII”绕过跨境降级门禁
  if (/纳斯达克|纳指|标普|道琼斯|日经|德国|法国|沙特|印度|东南亚|中概|恒生|港股|香港|H股|海外|全球|美国|亚太|欧洲|QDII/i.test(n) || c.startsWith('513') || c.startsWith('15950')) {
    const mkt = /纳指|纳斯达克|标普|道琼斯|美国/.test(n) ? 'US' : /恒生|港股|中概|香港|H股/.test(n) ? 'HK' : 'GLOBAL';
    return { category: 'cross_border', indexGroup: mkt === 'US' ? '美股跨境' : mkt === 'HK' ? '港股跨境' : '亚太/全球跨境', isCore20: false, isAnchor7: false, underlyingMarket: mkt };
  }
  if (/国债|城投债|政金债|短融|信用债|可转债|十年债|30年|债ETF|债券/i.test(n) || c.startsWith('511')) {
    return { category: 'bond', indexGroup: /转债/.test(n) ? '可转债' : /国债|政金|30年|十年/.test(n) ? '利率债' : '信用/短融债', isCore20: false, isAnchor7: false, underlyingMarket: 'CN' };
  }
  if (/黄金|白银|豆粕|有色期货|能源化工|商品|原油/i.test(n) && !/黄金股|有色金属|稀土/.test(n)) {
    return { category: 'commodity', indexGroup: /黄金/.test(n) ? '黄金现货' : '商品期货', isCore20: false, isAnchor7: false, underlyingMarket: 'CN' };
  }
  if (/沪深300|中证500|中证1000|中证2000|国证2000|中证A500|中证A50|上证50|上证180|上证指数|科创50|科创100|科创200|创业板|双创50|深证100|MSCI中国A50/i.test(n)) {
    let grp = '其他宽基';
    if (/沪深300/.test(n)) grp = '沪深300';
    else if (/中证A500/.test(n)) grp = '中证A500';
    else if (/中证1000/.test(n)) grp = '中证1000';
    else if (/中证500/.test(n)) grp = '中证500';
    else if (/科创50|科创板50/.test(n)) grp = '科创50';
    else if (/创业板50/.test(n)) grp = '创业板50';
    else if (/创业板/.test(n)) grp = '创业板指';
    else if (/双创50|科创创业/.test(n)) grp = '双创50';
    else if (/上证50/.test(n)) grp = '上证50';
    else if (/中证2000/.test(n)) grp = '中证2000';
    else if (/国证2000/.test(n)) grp = '国证2000';
    return { category: 'broad', indexGroup: grp, isCore20: false, isAnchor7: false, underlyingMarket: 'CN' };
  }
  return { category: 'sector', indexGroup: '行业主题', isCore20: false, isAnchor7: false, underlyingMarket: 'CN' };
}

/**
 * 盘中套利申赎倾向（保留 4 位原始价格精度；倒挂/缺盘口/非交易时段/跨境强制降级为证据不足）
 */
function computeIopvArbitrageTendency({
  price,
  iopv,
  bid1,
  ask1,
  volRatio,
  mainNetYi,
  category,
  underlyingMarket,
  isLiveSession = true,
}) {
  const p = Number(price);
  const nav = Number(iopv);
  const iopvPremiumBp = Number.isFinite(p) && p > 0 && Number.isFinite(nav) && nav > 0
    ? round2(((p - nav) / nav) * 10000)
    : null;
  const hasBid = bid1 != null && bid1 !== '' && Number.isFinite(Number(bid1)) && Number(bid1) > 0;
  const hasAsk = ask1 != null && ask1 !== '' && Number.isFinite(Number(ask1)) && Number(ask1) > 0;
  const b1 = hasBid ? Number(bid1) : null;
  const a1 = hasAsk ? Number(ask1) : null;
  const quoteInverted = b1 != null && a1 != null && a1 < b1;
  const mid = b1 != null && a1 != null && !quoteInverted ? (b1 + a1) / 2 : null;
  const bidAskSpreadBp =
    b1 != null && a1 != null && !quoteInverted && mid > 0
      ? round2(((a1 - b1) / mid) * 10000)
      : null;

  if (category === 'cross_border') {
    return {
      iopvPremiumBp,
      bidAskSpreadBp,
      tendency: '证据不足',
      tendencyCode: 'insufficient',
      reason: `跨境底层市场（${underlyingMarket || '海外'}）存在交易时段差/汇率与申赎限额，折溢价不可直接外推为实时申赎`,
    };
  }
  if (!isLiveSession) {
    return {
      iopvPremiumBp,
      bidAskSpreadBp,
      tendency: '证据不足',
      tendencyCode: 'insufficient',
      reason: '当前非内地 A 股连续竞价时段，实时 IOPV 与盘口停滞，暂不做盘中套利倾向判定',
    };
  }
  if (iopvPremiumBp == null) {
    return {
      iopvPremiumBp: null,
      bidAskSpreadBp,
      tendency: '证据不足',
      tendencyCode: 'insufficient',
      reason: '实时 IOPV 缺失，无法评估二级市场折溢价套利条件',
    };
  }
  if (quoteInverted) {
    return {
      iopvPremiumBp,
      bidAskSpreadBp: null,
      tendency: '证据不足',
      tendencyCode: 'insufficient',
      reason: `盘口买卖一价异常倒挂（买一 ${b1} > 卖一 ${a1}），拒绝做套利倾向判定`,
    };
  }
  if (bidAskSpreadBp == null) {
    return {
      iopvPremiumBp,
      bidAskSpreadBp: null,
      tendency: '证据不足',
      tendencyCode: 'insufficient',
      reason: '缺少经核验的实时 L1 买一/卖一盘口，无法核算真实冲击摩擦成本带，仅展示折溢价参考值',
    };
  }
  if (bidAskSpreadBp > 35) {
    return {
      iopvPremiumBp,
      bidAskSpreadBp,
      tendency: '证据不足',
      tendencyCode: 'insufficient',
      reason: `盘口买卖价差过宽（${bidAskSpreadBp} bp > 35 bp），套利摩擦成本过高`,
    };
  }
  const costBandBp = Math.max(12, bidAskSpreadBp + 8);
  const vr = Number.isFinite(Number(volRatio)) ? Number(volRatio) : null;
  const mn = mainNetYi != null && Number.isFinite(Number(mainNetYi)) ? Number(mainNetYi) : null;

  if (iopvPremiumBp >= costBandBp && vr != null && vr >= 1.15 && (mn == null || mn > 0)) {
    return {
      iopvPremiumBp,
      bidAskSpreadBp,
      tendency: '申购倾向',
      tendencyCode: 'create_bias',
      reason: `当前快照溢价 +${iopvPremiumBp} bp（高于估算摩擦成本带 ${round2(costBandBp)} bp，价差 ${bidAskSpreadBp} bp）且量比 ${vr}x，具备一级申购套利倾向（单时点观察）`,
    };
  }
  if (iopvPremiumBp <= -costBandBp && vr != null && vr >= 1.15 && (mn == null || mn < 0)) {
    return {
      iopvPremiumBp,
      bidAskSpreadBp,
      tendency: '赎回倾向',
      tendencyCode: 'redeem_bias',
      reason: `当前快照折价 ${iopvPremiumBp} bp（低于估算摩擦成本带 -${round2(costBandBp)} bp，价差 ${bidAskSpreadBp} bp）且量比 ${vr}x，存在赎回套利倾向（单时点观察）`,
    };
  }
  return {
    iopvPremiumBp,
    bidAskSpreadBp,
    tendency: '证据不足',
    tendencyCode: 'insufficient',
    reason: `折溢价 ${iopvPremiumBp >= 0 ? '+' : ''}${iopvPremiumBp} bp 未突破估算套利成本带（±${round2(costBandBp)} bp）或量能未共振`,
  };
}

/**
 * 盘后官方份额推导：Δ份额 × 同日正式单位净值 = 净申赎折算额
 * 严格区分：待披露 / 份额推导 / 已确认 / 区间变化(跨缺口) / 不可比(疑似拆分合并)
 */
function computeOfficialShareFlow(historyRows, opts = {}) {
  const emptyResult = {
    officialAsOfDate: null,
    officialStatus: '待披露',
    officialBasis: null,
    totalSharesWan: null,
    netShareChangeWan: null,
    netShareChangePct: null,
    officialNetFlowYi: null,
    intervalFlowYi: null,
    intervalGapWeekdays: null,
    flow5dYi: null,
    flow20dYi: null,
    window5dCoverage: 0,
    window20dCoverage: 0,
    consecutiveFlowDays: 0,
    excludedLegacyRows: 0,
    invalidDateRows: 0,
    futureDateRows: 0,
    contrarianStats: { downDayNetCreateCount: 0, upDayNetRedeemCount: 0, sampleDays: 0, indexReturnAvailable: false },
    series: [],
  };
  if (!Array.isArray(historyRows) || historyRows.length === 0) return emptyResult;

  const maxValidDate = parseStrictCalendarDate(opts.todayDate)?.iso || todayISO();
  let excludedLegacyRows = 0;
  let invalidDateRows = 0;
  let futureDateRows = 0;
  const sorted = [];
  for (const r of historyRows) {
    if (!r || typeof r !== 'object') continue;
    // 严格隔离旧版盘中 public_snapshot 快照，绝不混入盘后一级市场份额推导
    if (r.sourceKind === 'public_snapshot') {
      excludedLegacyRows += 1;
      continue;
    }
    const parsedDt = parseStrictCalendarDate(r.date);
    if (!parsedDt || parsedDt.dow === 0 || parsedDt.dow === 6) {
      invalidDateRows += 1;
      continue;
    }
    // 读旧库同样执行未来日期上限校验，防止历史脏数据中的 2099 年记录污染最新披露日与流量
    if (parsedDt.iso > maxValidDate) {
      futureDateRows += 1;
      invalidDateRows += 1;
      continue;
    }
    const shares = Number(r.totalSharesWan);
    if (!Number.isFinite(shares) || shares <= 0) continue;
    sorted.push({ ...r, _isoDate: parsedDt.iso });
  }
  sorted.sort((a, b) => a._isoDate.localeCompare(b._isoDate));

  if (sorted.length === 0) {
    return { ...emptyResult, excludedLegacyRows, invalidDateRows, futureDateRows };
  }

  const derived = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = i > 0 ? sorted[i - 1] : null;
    const curDate = cur._isoDate;
    const prevDate = prev ? prev._isoDate : null;
    const shares = Number(cur.totalSharesWan);
    const nav = Number.isFinite(Number(cur.nav)) && Number(cur.nav) > 0 ? Number(cur.nav) : null;
    const wdGap = prevDate ? weekdaysBetween(prevDate, curDate) : null;
    // 严格工作日连续性：相邻交易日差 1 个工作日（周一相对上周五为 1，周二相对周一为 1）；凡 wdGap > 1（如周一→周三缺周二）一律归为区间变化
    const isMultiDayGap = wdGap != null && wdGap > 1;

    const hasExplicitDelta =
      cur.netShareChangeWan != null &&
      cur.netShareChangeWan !== '' &&
      Number.isFinite(Number(cur.netShareChangeWan));
    // 仅当具备明确清算确认凭据（clearingConfirmed 或 sourceRef）且提供显式净变动时才认定为「已确认」，旧版无凭据 exchange_confirmed 自动降级为「份额推导」
    const isVerifiedClearing = Boolean(
      cur.sourceKind === 'exchange_confirmed' &&
        hasExplicitDelta &&
        (cur.clearingConfirmed === true || Boolean(String(cur.sourceRef || '').trim()))
    );
    const effectiveSourceKind = isVerifiedClearing ? 'exchange_confirmed' : 'official_share_derived';

    // 拆分/合并/不可比检验 MUST 先于一切净变动计算；未核验显式净变动超 35% 亦拦，已核验清算按既有总份额+公司行动规则判定
    const explicitDeltaVal = hasExplicitDelta ? Number(cur.netShareChangeWan) : null;
    const isSplitOrIncomparable = Boolean(
      cur.incomparable ||
        (prev &&
          (Math.abs(shares / Number(prev.totalSharesWan) - 1) > 0.35 ||
            (!isVerifiedClearing && explicitDeltaVal != null && Math.abs(explicitDeltaVal) / Number(prev.totalSharesWan) > 0.35)) &&
          !(isVerifiedClearing && cur.corporateActionVerified === true))
    );

    let deltaWan = null;
    let deltaPct = null;
    let flowYi = null;
    let intervalFlowYi = null;
    let status = isVerifiedClearing ? '已确认' : '份额推导';

    if (isSplitOrIncomparable) {
      status = '不可比';
    } else if (hasExplicitDelta && isVerifiedClearing) {
      deltaWan = round2(explicitDeltaVal);
      deltaPct = prev && Number(prev.totalSharesWan) > 0 ? round2((deltaWan / Number(prev.totalSharesWan)) * 100) : null;
      flowYi = nav != null ? round2((deltaWan * 1e4 * nav) / 1e8) : null;
    } else if (hasExplicitDelta && !isVerifiedClearing) {
      // 无清算凭据时，若与前后两日总份额之差冲突，拒绝采信未核验显式净变动并标「待核(净变动冲突)」
      const derivedFromTotals = prev ? shares - Number(prev.totalSharesWan) : null;
      const conflictsWithTotals =
        derivedFromTotals != null &&
        Math.abs(explicitDeltaVal - derivedFromTotals) > Math.max(1, Math.abs(derivedFromTotals) * 0.05);
      if (conflictsWithTotals) {
        status = '待核(净变动冲突)';
        deltaWan = round2(derivedFromTotals);
        deltaPct = prev && Number(prev.totalSharesWan) > 0 ? round2((deltaWan / Number(prev.totalSharesWan)) * 100) : null;
        flowYi = null;
      } else if (!prev) {
        status = '待披露';
      } else if (isMultiDayGap) {
        status = '区间变化';
        deltaWan = round2(derivedFromTotals);
        deltaPct = round2((deltaWan / Number(prev.totalSharesWan)) * 100);
        intervalFlowYi = nav != null ? round2((deltaWan * 1e4 * nav) / 1e8) : null;
      } else {
        deltaWan = round2(derivedFromTotals);
        deltaPct = round2((deltaWan / Number(prev.totalSharesWan)) * 100);
        flowYi = nav != null ? round2((deltaWan * 1e4 * nav) / 1e8) : null;
      }
    } else if (!prev) {
      status = '待披露';
    } else if (isMultiDayGap) {
      // 跨缺口（含周一→周三缺周二等）仅记为区间变化，严禁冒充单日净申赎或污染 5D/20D 连续窗口！
      status = '区间变化';
      deltaWan = round2(shares - Number(prev.totalSharesWan));
      deltaPct = round2((deltaWan / Number(prev.totalSharesWan)) * 100);
      intervalFlowYi = nav != null ? round2((deltaWan * 1e4 * nav) / 1e8) : null;
    } else {
      deltaWan = round2(shares - Number(prev.totalSharesWan));
      deltaPct = round2((deltaWan / Number(prev.totalSharesWan)) * 100);
      flowYi = nav != null ? round2((deltaWan * 1e4 * nav) / 1e8) : null;
    }

    // 仅采纳显式提供的跟踪指数真实涨跌幅，绝不用 ETF 二级市场涨跌幅冒充跟踪指数收益
    const indexRetPct =
      cur.indexRetPct != null && Number.isFinite(Number(cur.indexRetPct))
        ? round2(Number(cur.indexRetPct))
        : null;

    derived.push({
      date: curDate,
      totalSharesWan: round2(shares),
      nav: nav != null ? round4(nav) : null,
      netShareChangeWan: deltaWan,
      netShareChangePct: deltaPct,
      officialNetFlowYi: flowYi,
      intervalFlowYi,
      weekdayGap: wdGap,
      indexRetPct,
      sourceKind: effectiveSourceKind,
      status,
    });
  }

  const latest = derived[derived.length - 1];
  const latestDate = latest.date;
  const win5Dates = new Set(lastNWeekdays(latestDate, 5));
  const win20Dates = new Set(lastNWeekdays(latestDate, 20));

  const validSingleDay = derived.filter((d) => d.officialNetFlowYi != null && d.status !== '不可比' && d.status !== '区间变化');
  const in5 = validSingleDay.filter((d) => win5Dates.has(d.date));
  const in20 = validSingleDay.filter((d) => win20Dates.has(d.date));

  let consecutiveFlowDays = 0;
  if (latest.officialNetFlowYi != null && latest.officialNetFlowYi !== 0 && latest.status !== '区间变化' && latest.status !== '不可比') {
    const dir = latest.officialNetFlowYi > 0 ? 1 : -1;
    let prevIncludedDate = null;
    for (let i = derived.length - 1; i >= 0; i--) {
      const row = derived[i];
      const f = row.officialNetFlowYi;
      if (f == null || f === 0 || row.status === '区间变化' || row.status === '不可比' || (f > 0 ? 1 : -1) !== dir) break;
      // 遇到中间缺失工作日必须断开连续申赎计数
      if (prevIncludedDate && weekdaysBetween(row.date, prevIncludedDate) > 1) break;
      consecutiveFlowDays += dir;
      prevIncludedDate = row.date;
    }
  }

  const contrarianRows = in20.filter((r) => r.indexRetPct != null);
  let downDayNetCreateCount = 0;
  let upDayNetRedeemCount = 0;
  for (const r of contrarianRows) {
    if (r.indexRetPct < -0.2 && r.officialNetFlowYi > 0.05) downDayNetCreateCount += 1;
    if (r.indexRetPct > 0.2 && r.officialNetFlowYi < -0.05) upDayNetRedeemCount += 1;
  }

  return {
    officialAsOfDate: latest.date,
    officialStatus: latest.status,
    officialBasis: latest.sourceKind,
    totalSharesWan: latest.totalSharesWan,
    netShareChangeWan: latest.netShareChangeWan,
    netShareChangePct: latest.netShareChangePct,
    officialNetFlowYi: latest.officialNetFlowYi,
    intervalFlowYi: latest.intervalFlowYi,
    intervalGapWeekdays: latest.status === '区间变化' ? latest.weekdayGap : null,
    flow5dYi: in5.length > 0 ? round2(in5.reduce((acc, x) => acc + x.officialNetFlowYi, 0)) : null,
    flow20dYi: in20.length > 0 ? round2(in20.reduce((acc, x) => acc + x.officialNetFlowYi, 0)) : null,
    window5dCoverage: in5.length,
    window20dCoverage: in20.length,
    consecutiveFlowDays,
    excludedLegacyRows,
    invalidDateRows,
    futureDateRows,
    contrarianStats: {
      downDayNetCreateCount,
      upDayNetRedeemCount,
      sampleDays: contrarianRows.length,
      indexReturnAvailable: contrarianRows.length > 0,
    },
    series: derived.slice(-25),
  };
}

/**
 * 盘中「宽基疑似承接」共振雷达（强制跨指数族共振，防止 4 只同为沪深300 ETF 单独触发，且覆盖不足时挂起）
 */
function computeBroadSupportSignal({ shIndexPct, pacingRatioVs20d, core20Items, coveredCount = null }) {
  const items = Array.isArray(core20Items) ? core20Items : [];
  const validItems = items.filter((e) => e && e.amountYi != null);
  const effCovered = coveredCount != null ? coveredCount : validItems.length;
  if (effCovered < 8) {
    return {
      level: 'suspended',
      label: `样本覆盖不足（${effCovered}/${CORE_20_BROAD_ETFS.length}），共振雷达挂起`,
      pacingRatioVs20d,
      surgingCount: 0,
      surgingFamilyCount: 0,
      resonanceCodes: [],
      triggers: [],
      alternativeExplanations: [
        '当前宽基篮子覆盖率不足，暂不输出共振结论',
        '盘后须以交易所清算确认净增份额验证一级市场是否真实扩张',
      ],
    };
  }

  const surgingEtfs = validItems.filter((e) => (e.volRatio ?? 0) >= 1.35);
  const surgingFamilies = new Set(surgingEtfs.map((e) => e.indexGroup || '其他宽基'));
  const createBiasEtfs = validItems.filter((e) => e.tendencyCode === 'create_bias' || ((e.mainNetYi ?? 0) > 0.3 && (e.volRatio ?? 0) >= 1.25));
  const idxDrop = shIndexPct != null && Number.isFinite(Number(shIndexPct)) && Number(shIndexPct) <= -0.25;
  const pacingHigh = pacingRatioVs20d != null && pacingRatioVs20d >= 1.35;

  let level = 'normal';
  let label = '常规成交节奏';
  const triggers = [];
  if (pacingHigh) triggers.push(`20只核心宽基累计成交额达同篮子20日均量基准 ${pacingRatioVs20d}x`);
  if (surgingEtfs.length >= 4) {
    triggers.push(`${surgingEtfs.length} 只核心宽基同步放量（量比≥1.35x，覆盖 ${surgingFamilies.size} 个指数族）`);
  }
  if (createBiasEtfs.length >= 3) triggers.push(`${createBiasEtfs.length} 只核心宽基呈溢价/主动买入共振`);

  if (idxDrop && pacingHigh && surgingEtfs.length >= 4 && surgingFamilies.size >= 2) {
    level = 'support_suspect';
    label = '宽基疑似承接（跨指数族多只共振放量）';
  } else if (pacingHigh && surgingEtfs.length >= 5 && surgingFamilies.size >= 2) {
    level = 'volume_surge';
    label = '宽基显著成交异动（无大盘回撤共振）';
  } else if (surgingEtfs.length >= 3) {
    level = 'watch';
    label = '局部宽基放量观察';
  }

  return {
    level,
    label,
    pacingRatioVs20d,
    surgingCount: surgingEtfs.length,
    surgingFamilyCount: surgingFamilies.size,
    surgingFamilies: [...surgingFamilies],
    resonanceCodes: surgingEtfs.slice(0, 6).map((e) => `${e.name}(${e.code})`),
    triggers,
    alternativeExplanations: [
      '指数成分定期调仓或股指期货/期权到期交收',
      '做市商库存对冲与跨市场 ETF 套利盘',
      '盘后须以交易所清算确认净增份额验证一级市场是否真实扩张',
    ],
  };
}

/**
 * 主题 ETF 固定等权合成指数（基期 1000）+ 分钟成交额加总
 * 锁定同一最新交易日 + 固定成员权重 + 有界前值填充（最多 2 分钟），杜绝成员缺单分钟引起的指数假跳变！
 */
function buildEqualWeightThemeIndex(memberIntradaySeries) {
  const normalized = (memberIntradaySeries || [])
    .map((m) => {
      const norm = normalizeIntradayTrend(m);
      return norm.available && norm.preClose ? { secid: m.secid || '', ...norm } : null;
    })
    .filter(Boolean);

  if (normalized.length === 0) {
    return { available: false, tradeDate: null, memberCount: 0, amountSource: 'missing', points: [] };
  }

  // 锁定主导交易日（最新日期），严禁把不同交易日的分钟点拼在一起
  const dateCounts = new Map();
  for (const m of normalized) {
    if (m.tradeDate) dateCounts.set(m.tradeDate, (dateCounts.get(m.tradeDate) || 0) + 1);
  }
  const lockedTradeDate = dateCounts.size > 0 ? [...dateCounts.keys()].sort().slice(-1)[0] : null;
  const members = lockedTradeDate
    ? normalized.filter((m) => !m.tradeDate || m.tradeDate === lockedTradeDate)
    : normalized;

  if (members.length === 0) {
    return { available: false, tradeDate: lockedTradeDate, memberCount: 0, amountSource: 'missing', points: [] };
  }

  const allTimeSet = new Set();
  const memberMaps = members.map((m) => {
    const mp = new Map();
    for (const pt of m.points) {
      if (lockedTradeDate && pt.tradeDate && pt.tradeDate !== lockedTradeDate) continue;
      mp.set(pt.time, pt);
      allTimeSet.add(pt.time);
    }
    return { preClose: m.preClose, map: mp, amountSource: m.amountSource };
  });

  const times = [...allTimeSet].sort();
  const lastKnownRel = new Array(memberMaps.length).fill(null);
  const lastKnownSlot = new Array(memberMaps.length).fill(null);
  let cumAmt = 0;
  const anyEstimated = memberMaps.some((m) => m.amountSource === 'estimated_vol_x_price' || m.amountSource === 'mixed_with_estimated');
  const anyRaw = memberMaps.some((m) => m.amountSource === 'exchange_raw' || m.amountSource === 'mixed_with_estimated');

  const formatSlotHHMM = (slot) => {
    const mins = slot <= 120 ? 570 + slot : 780 + (slot - 120);
    return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  };

  const points = [];
  let prevSlot = null;
  for (const tm of times) {
    const curSlot = cnTradingMinuteSlot(tm);
    // 全组停报缺槽检测（如 09:31 -> 09:46 间超过 2 个交易分钟槽无任何成员回报）：插入显式断点使 SVG 断线并反映真实覆盖
    if (prevSlot != null && curSlot != null && curSlot - prevSlot > 2) {
      points.push({
        time: formatSlotHHMM(prevSlot + 3),
        minuteAmtYi: null,
        cumAmtYi: cumAmt > 0 ? round2(cumAmt / 1e8) : null,
        synthIndex: null,
        synthPct: null,
        isGap: true,
        directCount: 0,
        filledCount: 0,
        totalMembers: memberMaps.length,
        coveragePct: 0,
        memberCoverage: `0/${memberMaps.length}`,
      });
    }
    prevSlot = curSlot;
    let amtSum = 0;
    let hasAnyAmt = false;
    let relSum = 0;
    let directCnt = 0;
    let filledCnt = 0;
    let expiredOrMissingCnt = 0;

    for (let i = 0; i < memberMaps.length; i++) {
      const mm = memberMaps[i];
      const pt = mm.map.get(tm);
      if (pt && Number.isFinite(pt.price) && pt.price > 0) {
        const rel = (pt.price / mm.preClose) * 1000;
        lastKnownRel[i] = rel;
        lastKnownSlot[i] = curSlot;
        relSum += rel;
        directCnt += 1;
        if (pt.amount != null && pt.amount >= 0) {
          amtSum += pt.amount;
          hasAnyAmt = true;
        }
      } else if (
        lastKnownRel[i] != null &&
        curSlot != null &&
        lastKnownSlot[i] != null &&
        curSlot - lastKnownSlot[i] > 0 &&
        curSlot - lastKnownSlot[i] <= 2
      ) {
        // 按真实交易分钟槽差 <= 2 有界前值填充，绝不跨 15 分钟全组断流（09:31->09:46）填入旧值
        relSum += lastKnownRel[i];
        filledCnt += 1;
      } else {
        expiredOrMissingCnt += 1;
      }
    }

    const coveredForIndex = directCnt + filledCnt;
    // 严格固定权重（1/N）：前值填充超限后绝不重分剩余成员权重（防止 1050 假跳至 1000），改为诚实留断点 (synthIndex: null)
    const isCompleteFixedWeight = expiredOrMissingCnt === 0 && coveredForIndex === memberMaps.length;
    if (hasAnyAmt) cumAmt += amtSum;
    const synthIndex = isCompleteFixedWeight ? round2(relSum / memberMaps.length) : null;
    const synthPct = synthIndex != null ? round2(((synthIndex - 1000) / 1000) * 100) : null;
    points.push({
      time: tm,
      minuteAmtYi: hasAnyAmt ? round2(amtSum / 1e8) : null,
      cumAmtYi: hasAnyAmt || cumAmt > 0 ? round2(cumAmt / 1e8) : null,
      synthIndex,
      synthPct,
      isGap: !isCompleteFixedWeight,
      directCount: directCnt,
      filledCount: filledCnt,
      totalMembers: memberMaps.length,
      coveragePct: Math.round((directCnt / memberMaps.length) * 100),
      memberCoverage: `${directCnt}/${memberMaps.length}`,
    });
  }

  const minDirectCount = points.length > 0 ? Math.min(...points.map((p) => p.directCount)) : 0;
  const filledPointCount = points.filter((p) => p.filledCount > 0 && !p.isGap).length;
  const gapPointCount = points.filter((p) => p.isGap).length;
  const validPointCount = points.filter((p) => p.synthIndex != null).length;

  return {
    available: validPointCount > 0,
    tradeDate: lockedTradeDate,
    memberCount: members.length,
    minDirectCount,
    minDirectCoverage: `${minDirectCount}/${members.length}`,
    filledPointCount,
    gapPointCount,
    validPointCount,
    totalPointCount: points.length,
    amountSource: anyRaw && !anyEstimated ? 'exchange_raw' : anyRaw && anyEstimated ? 'mixed_with_estimated' : anyEstimated ? 'estimated_vol_x_price' : 'missing',
    points,
  };
}

/**
 * 近 22 个连续工作日宽基分类日度官方净申赎热力矩阵（绝不跳过空日，每格披露样本覆盖数）
 */
function buildBroadCategoryHeatmap(shareHistoryStore, endDateStr = null) {
  const byDateGroup = new Map(); // date -> Map<group, { flowYi, count }>
  const expectedByGroup = new Map();
  for (const grp of BROAD_HEATMAP_GROUPS) expectedByGroup.set(grp, 0);

  let latestObsDate = null;
  for (const [code, rows] of Object.entries(shareHistoryStore?.byCode || {})) {
    const meta = classifyEtf(code, shareHistoryStore?.metaByCode?.[code]?.name || '');
    if (meta.category !== 'broad') continue;
    const grp = BROAD_HEATMAP_GROUPS.includes(meta.indexGroup) ? meta.indexGroup : '其他宽基';
    expectedByGroup.set(grp, (expectedByGroup.get(grp) || 0) + 1);
    const computed = computeOfficialShareFlow(rows);
    for (const pt of computed.series) {
      if (pt.officialNetFlowYi == null || pt.status === '不可比' || pt.status === '区间变化') continue;
      if (!latestObsDate || pt.date > latestObsDate) latestObsDate = pt.date;
      if (!byDateGroup.has(pt.date)) byDateGroup.set(pt.date, new Map());
      const m = byDateGroup.get(pt.date);
      const prev = m.get(grp) || { flowYi: 0, count: 0 };
      prev.flowYi = round2(prev.flowYi + pt.officialNetFlowYi);
      prev.count += 1;
      m.set(grp, prev);
    }
  }

  const hasData = byDateGroup.size > 0;
  const calendarDates = lastNWeekdays(endDateStr || latestObsDate || todayISO(), 22);
  const rows = calendarDates.map((dt) => {
    const m = byDateGroup.get(dt) || new Map();
    const cells = {};
    const cellMeta = {};
    let total = 0;
    let totalSamples = 0;
    let hasAny = false;
    for (const grp of BROAD_HEATMAP_GROUPS) {
      const entry = m.get(grp);
      const exp = expectedByGroup.get(grp) || 0;
      const val = entry ? round2(entry.flowYi) : null;
      const cnt = entry ? entry.count : 0;
      cells[grp] = val;
      cellMeta[grp] = {
        sampleCount: cnt,
        expectedCount: exp,
        coveragePct: exp > 0 ? Math.round((cnt / exp) * 100) : 0,
      };
      if (val != null) {
        total += val;
        totalSamples += cnt;
        hasAny = true;
      }
    }
    return {
      date: dt,
      total: hasAny ? round2(total) : null,
      sampleCount: totalSamples,
      cells,
      cellMeta,
    };
  });

  return {
    hasData,
    calendarType: 'weekdays',
    denominatorBasis: 'tracked_broad_etfs_in_history',
    groups: BROAD_HEATMAP_GROUPS,
    expectedByGroup: Object.fromEntries(expectedByGroup),
    rows,
  };
}

// ============================================================================
// 2. 本地官方份额历史缓存与机构级导入（仅由显式盘后导入写入，GET 看板严格纯读）
// ============================================================================

function getShareHistoryFileWrite() {
  return workspaceStateFile('etf-shares-history.local.json');
}

function getShareHistoryFileReadOnly() {
  return workspaceStateFileReadOnly('etf-shares-history.local.json');
}

function loadShareHistoryStore(explicitReadOnlyPath = null) {
  try {
    const p = explicitReadOnlyPath || getShareHistoryFileReadOnly();
    if (p && fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          updatedAt: parsed.updatedAt || null,
          metaByCode: parsed.metaByCode || {},
          byCode: parsed.byCode || {},
        };
      }
    }
  } catch {
    // fallback
  }
  return { updatedAt: null, metaByCode: {}, byCode: {} };
}

function saveShareHistoryStore(store, explicitWritePath = null) {
  const next = {
    updatedAt: nowOffsetISO(),
    metaByCode: store.metaByCode || {},
    byCode: store.byCode || {},
  };
  atomicWriteFileSync(explicitWritePath || getShareHistoryFileWrite(), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function upsertShareSnapshot(store, code, name, snapshotRow, opts = {}) {
  const c = String(code || '').replace(/^\d+\./, '').trim();
  if (!/^\d{6}$/.test(c)) return { ok: false, reason: 'invalid_code' };
  const parsedDt = parseStrictCalendarDate(snapshotRow?.date);
  if (!parsedDt) return { ok: false, reason: 'invalid_calendar_date' };
  if (parsedDt.dow === 0 || parsedDt.dow === 6) return { ok: false, reason: 'weekend_non_trading_day' };
  const maxDate = parseStrictCalendarDate(opts.todayDate)?.iso || todayISO();
  if (parsedDt.iso > maxDate) return { ok: false, reason: 'future_date_not_disclosed' };
  const dt = parsedDt.iso;
  const shares = Number(snapshotRow?.totalSharesWan);
  if (!Number.isFinite(shares) || shares <= 0) return { ok: false, reason: 'invalid_totalSharesWan' };

  if (!store.byCode[c]) store.byCode[c] = [];
  if (name) store.metaByCode[c] = { ...(store.metaByCode[c] || {}), name: String(name).trim() };

  const existingIdx = store.byCode[c].findIndex((r) => String(r.date).slice(0, 10) === dt);
  const hasExplicitDelta =
    snapshotRow.netShareChangeWan != null &&
    snapshotRow.netShareChangeWan !== '' &&
    Number.isFinite(Number(snapshotRow.netShareChangeWan));
  const isClearingConfirmed = Boolean(
    snapshotRow.sourceKind === 'exchange_confirmed' &&
      hasExplicitDelta &&
      (snapshotRow.clearingConfirmed === true || Boolean(String(snapshotRow.sourceRef || '').trim()))
  );

  const record = {
    date: dt,
    totalSharesWan: round2(shares),
    nav: Number.isFinite(Number(snapshotRow.nav)) && Number(snapshotRow.nav) > 0 ? round4(Number(snapshotRow.nav)) : null,
    netShareChangeWan: hasExplicitDelta ? round2(Number(snapshotRow.netShareChangeWan)) : null,
    indexRetPct:
      snapshotRow.indexRetPct != null && snapshotRow.indexRetPct !== '' && Number.isFinite(Number(snapshotRow.indexRetPct))
        ? round2(Number(snapshotRow.indexRetPct))
        : null,
    sourceKind: isClearingConfirmed ? 'exchange_confirmed' : 'official_share_derived',
    clearingConfirmed: isClearingConfirmed,
    corporateActionVerified: Boolean(snapshotRow.corporateActionVerified),
    sourceRef: String(snapshotRow.sourceRef || '').trim() || null,
    confirmedLargeFlow: Boolean(snapshotRow.confirmedLargeFlow),
    incomparable: Boolean(snapshotRow.incomparable),
    ingestedAt: nowOffsetISO(),
  };

  let overwritten = false;
  if (existingIdx >= 0) {
    const existingVerified = Boolean(
      store.byCode[c][existingIdx].sourceKind === 'exchange_confirmed' &&
        (store.byCode[c][existingIdx].clearingConfirmed === true || Boolean(String(store.byCode[c][existingIdx].sourceRef || '').trim()))
    );
    if (existingVerified && record.sourceKind !== 'exchange_confirmed') {
      return { ok: false, reason: 'cannot_downgrade_confirmed' };
    }
    store.byCode[c][existingIdx] = { ...store.byCode[c][existingIdx], ...record };
    overwritten = true;
  } else {
    store.byCode[c].push(record);
    store.byCode[c].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (store.byCode[c].length > 90) store.byCode[c] = store.byCode[c].slice(-90);
  }
  return { ok: true, overwritten, sourceKind: record.sourceKind };
}

function prepareOfficialShareImport(records, opts = {}) {
  const isCancelled = () => Boolean(opts?.signal?.aborted || (typeof opts?.isCancelled === 'function' && opts.isCancelled()));
  if (isCancelled()) {
    const err = new Error('滞后回填任务已取消');
    err.statusCode = 499;
    err.cancelled = true;
    throw err;
  }
  // 工作空间身份与代数门禁：若请求体读取期间发生工作空间切换，返回 409 拒绝跨空间写入
  if (opts.expectedWorkspaceKey && opts.expectedWorkspaceKey !== getReadOnlyWorkspaceKey()) {
    const err = new Error('工作空间在导入期间已切换，已中止写入以防跨空间污染，请刷新后重试');
    err.statusCode = 409;
    throw err;
  }
  if (opts.expectedGeneration != null && opts.expectedGeneration !== workspaceGeneration) {
    const err = new Error('工作空间状态代际已变化，请刷新页面后重试导入');
    err.statusCode = 409;
    throw err;
  }

  const list = Array.isArray(records) ? records : [];
  if (!list.length) throw new Error('请提供至少一条包含 code / date / totalSharesWan 的官方份额记录');

  const pinnedWs = opts?.workspaceId ? path.resolve(String(opts.workspaceId).trim()) : null;
  const readPath =
    opts?.shareHistoryReadPath ||
    (pinnedWs ? resolveWorkspaceShareHistoryFile(pinnedWs, true) : getShareHistoryFileReadOnly());
  const writePath =
    opts?.shareHistoryWritePath ||
    (pinnedWs ? resolveWorkspaceShareHistoryFile(pinnedWs, false) : getShareHistoryFileWrite());
  const store = loadShareHistoryStore(readPath);
  let imported = 0;
  let confirmedImported = 0;
  let derivedImported = 0;
  let overwritten = 0;
  let skipped = 0;
  const errors = [];
  const seenKeys = new Set();
  const maxDate = parseStrictCalendarDate(opts.todayDate)?.iso || todayISO();

  for (let i = 0; i < list.length; i++) {
    const r = list[i] || {};
    const normCode = String(r.code || '').replace(/^\d+\./, '').trim();
    const rawDate = String(r.date || '').trim().slice(0, 10);
    const parsedDt = parseStrictCalendarDate(rawDate);
    if (!parsedDt) {
      skipped += 1;
      errors.push({ row: i + 1, code: normCode, date: rawDate, reason: 'invalid_calendar_date' });
      continue;
    }
    if (parsedDt.dow === 0 || parsedDt.dow === 6) {
      skipped += 1;
      errors.push({ row: i + 1, code: normCode, date: parsedDt.iso, reason: 'weekend_non_trading_day' });
      continue;
    }
    if (parsedDt.iso > maxDate) {
      skipped += 1;
      errors.push({ row: i + 1, code: normCode, date: parsedDt.iso, reason: 'future_date_not_disclosed' });
      continue;
    }

    const dupKey = `${normCode}::${parsedDt.iso}`;
    if (seenKeys.has(dupKey)) {
      skipped += 1;
      errors.push({ row: i + 1, code: normCode, date: parsedDt.iso, reason: 'duplicate_key_in_batch' });
      continue;
    }
    seenKeys.add(dupKey);

    const res = upsertShareSnapshot(
      store,
      normCode,
      r.name || '',
      {
        date: parsedDt.iso,
        totalSharesWan: r.totalSharesWan,
        nav: r.nav,
        netShareChangeWan: r.netShareChangeWan,
        indexRetPct: r.indexRetPct,
        sourceKind: r.clearingConfirmed === true ? 'exchange_confirmed' : 'official_share_derived',
        clearingConfirmed: Boolean(r.clearingConfirmed),
        corporateActionVerified: Boolean(r.corporateActionVerified),
        sourceRef: r.sourceRef || '',
        confirmedLargeFlow: Boolean(r.confirmedLargeFlow),
        incomparable: Boolean(r.incomparable),
      },
      { todayDate: maxDate }
    );
    if (res.ok) {
      imported += 1;
      if (res.sourceKind === 'exchange_confirmed') confirmedImported += 1;
      else derivedImported += 1;
      if (res.overwritten) overwritten += 1;
    } else {
      skipped += 1;
      errors.push({ row: i + 1, code: normCode, date: parsedDt.iso, reason: res.reason });
    }
  }

  if (imported === 0 && errors.length > 0) {
    throw new Error(`未导入任何有效记录（跳过 ${skipped} 条：${errors.slice(0, 3).map((e) => `第${e.row}行 ${e.reason}`).join('；')}）`);
  }

  if (isCancelled()) {
    const err = new Error('滞后回填任务已取消');
    err.statusCode = 499;
    err.cancelled = true;
    throw err;
  }
  // 二次核验工作空间身份后再原子落盘
  if (opts.expectedWorkspaceKey && opts.expectedWorkspaceKey !== getReadOnlyWorkspaceKey()) {
    const err = new Error('工作空间在提交落盘前已切换，写入已取消');
    err.statusCode = 409;
    throw err;
  }
  if (opts.expectedGeneration != null && opts.expectedGeneration !== workspaceGeneration) {
    const err = new Error('工作空间状态代际已变化，写入已取消');
    err.statusCode = 409;
    throw err;
  }

  return {
    store,
    writePath,
    readPath,
    imported,
    confirmedImported,
    derivedImported,
    overwritten,
    skipped,
    errors: errors.slice(0, 20),
    totalTrackedEtfs: Object.keys(store.byCode).length,
  };
}

function importOfficialShares(records, opts = {}) {
  const prepared = prepareOfficialShareImport(records, opts);
  saveShareHistoryStore(prepared.store, prepared.writePath);
  clearEtfCaches();
  return {
    ok: true,
    writePath: prepared.writePath,
    imported: prepared.imported,
    confirmedImported: prepared.confirmedImported,
    derivedImported: prepared.derivedImported,
    overwritten: prepared.overwritten,
    skipped: prepared.skipped,
    errors: prepared.errors,
    totalTrackedEtfs: prepared.totalTrackedEtfs,
  };
}

// ============================================================================
// 3. 实时全市场 ETF 列表（含独立 Core-20 兜底抓取）+ 宽基分钟节奏 + 单只详情 + 主题分时
// ============================================================================

function mapEastmoneyEtfRow(r, isLiveSession) {
  const code = String(r.f12 || '').trim();
  const mkt = r.f13 != null ? String(r.f13) : code.startsWith('5') ? '1' : '0';
  const name = String(r.f14 || code).trim();
  const meta = classifyEtf(code, name);
  // 保留 4 位原始价格精度（绝不在折溢价 bp 核算前四舍五入至 2 位！）
  const price = r.f2 !== '-' && r.f2 != null && Number(r.f2) > 0 ? round4(r.f2) : null;
  const iopv = r.f441 !== '-' && r.f441 != null && Number(r.f441) > 0 ? round4(r.f441) : null;
  const totalSharesWan = r.f38 !== '-' && r.f38 != null && Number(r.f38) > 0 ? round2(Number(r.f38) / 1e4) : null;
  // 注意：东财 clist/ulist 中 f20 为总市值而非卖一价，绝不可将 f20 误当 ask1！
  // 仅当显式获得独立 L1 盘口时才传入 bid1/ask1；否则传 null，由 computeIopvArbitrageTendency 诚实降级为证据不足
  const bid1 = null;
  const ask1 = null;
  const volRatio = r.f10 !== '-' && r.f10 != null ? round2(r.f10) : null;
  const mainNetYi = r.f62 !== '-' && r.f62 != null ? toYi(r.f62) : null;
  const arb = computeIopvArbitrageTendency({
    price,
    iopv,
    bid1,
    ask1,
    volRatio,
    mainNetYi,
    category: meta.category,
    underlyingMarket: meta.underlyingMarket,
    isLiveSession,
  });
  return {
    secid: `${mkt}.${code}`,
    code,
    name,
    category: meta.category,
    indexGroup: meta.indexGroup,
    isCore20: meta.isCore20,
    isAnchor7: meta.isAnchor7,
    underlyingMarket: meta.underlyingMarket,
    price,
    pct: r.f3 !== '-' && r.f3 != null ? round2(r.f3) : null,
    amountYi: r.f6 !== '-' && r.f6 != null ? toYi(r.f6) : null,
    amplitudePct: r.f7 !== '-' && r.f7 != null ? round2(r.f7) : null,
    turnoverPct: r.f8 !== '-' && r.f8 != null ? round2(r.f8) : null,
    volRatio,
    mainNetYi,
    mainNetPct: r.f184 !== '-' && r.f184 != null ? round2(r.f184) : null,
    iopv,
    iopvPremiumBp: arb.iopvPremiumBp,
    bidAskSpreadBp: arb.bidAskSpreadBp,
    tendency: arb.tendency,
    tendencyCode: arb.tendencyCode,
    tendencyReason: arb.reason,
    totalSharesWan,
    aumYi: totalSharesWan != null && price != null ? round2((totalSharesWan * 1e4 * price) / 1e8) : null,
  };
}

const FALLBACK_EXTRA_ETF_SECIDS = [
  // 跨境代表
  '1.513100', '1.513500', '1.513330', '1.513090', '1.513060', '1.513120', '0.159920', '0.159941',
  // 黄金/商品代表
  '1.518880', '1.518800', '0.159937', '0.159934', '0.159985', '0.159980',
  // 债券代表
  '1.511090', '1.511260', '1.511360', '1.511380', '1.511010', '1.511880', '1.511220', '1.511030',
  // 热门行业/宽基补充
  '1.512000', '1.512880', '1.512690', '1.512480', '1.515880', '1.588200', '0.159995', '1.512010',
  '1.512660', '1.512170', '1.510880', '1.512890', '0.159819', '1.515070', '1.516160', '1.515790',
];

function buildFallbackCuratedSecids() {
  const seen = new Set();
  const out = [];
  const push = (s) => {
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  for (const e of CORE_20_BROAD_ETFS) push(e.secid);
  for (const tb of THEME_ETF_BASKETS) {
    for (const s of tb.secids || []) push(s);
  }
  for (const s of FALLBACK_EXTRA_ETF_SECIDS) push(s);
  return out;
}

function mapTencentEtfFields(sym, f, isLiveSession) {
  if (!Array.isArray(f) || f.length < 40) return null;
  const code = String(f[2] || sym.slice(2) || '').trim();
  if (!/^\d{6}$/.test(code)) return null;
  const mkt = sym.startsWith('sh') ? '1' : '0';
  const name = String(f[1] || code).trim();
  const meta = classifyEtf(code, name);

  const parsePos = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const parseNum = (v) => {
    if (v == null || v === '' || v === '-') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const price = parsePos(f[3]) != null ? round4(f[3]) : parsePos(f[4]) != null ? round4(f[4]) : null;
  const iopv = parsePos(f[78]) != null ? round4(f[78]) : parsePos(f[81]) != null ? round4(f[81]) : null;
  const rawBid1 = parsePos(f[9]);
  const rawAsk1 = parsePos(f[19]);
  // 仅在连续竞价且买一/卖一正常排序时纳入 L1 盘口价差（集合竞价期间 bid1===ask1 或为 0 时传 null）
  const bid1 = isLiveSession && rawBid1 != null && rawAsk1 != null && rawAsk1 > rawBid1 ? round4(rawBid1) : null;
  const ask1 = isLiveSession && rawBid1 != null && rawAsk1 != null && rawAsk1 > rawBid1 ? round4(rawAsk1) : null;
  const pct = parseNum(f[32]) != null ? round2(f[32]) : null;
  const amtWan = parseNum(f[37]);
  const amountYi = amtWan != null && amtWan >= 0 ? round2(amtWan / 10000) : null;
  const turnoverPct = parseNum(f[38]) != null ? round2(f[38]) : null;
  const amplitudePct = parseNum(f[43]) != null ? round2(f[43]) : null;
  const volRatio = parsePos(f[49]) != null ? round2(f[49]) : null;
  const rawShares = parsePos(f[72]) || parsePos(f[73]) || parsePos(f[76]);
  const totalSharesWan = rawShares != null ? round2(rawShares / 1e4) : null;
  const aumYi =
    parsePos(f[45]) != null
      ? round2(f[45])
      : totalSharesWan != null && price != null
      ? round2((totalSharesWan * 1e4 * price) / 1e8)
      : null;

  // 腾讯行情不含东财口径主力资金净额，诚实留空（严禁编造）
  const mainNetYi = null;
  const arb = computeIopvArbitrageTendency({
    price,
    iopv,
    bid1,
    ask1,
    volRatio,
    mainNetYi,
    category: meta.category,
    underlyingMarket: meta.underlyingMarket,
    isLiveSession,
  });

  return {
    secid: `${mkt}.${code}`,
    code,
    name,
    category: meta.category,
    indexGroup: meta.indexGroup,
    isCore20: meta.isCore20,
    isAnchor7: meta.isAnchor7,
    underlyingMarket: meta.underlyingMarket,
    price,
    pct,
    amountYi,
    amplitudePct,
    turnoverPct,
    volRatio,
    mainNetYi,
    mainNetPct: null,
    iopv,
    iopvPremiumBp: arb.iopvPremiumBp,
    bidAskSpreadBp: arb.bidAskSpreadBp,
    tendency: arb.tendency,
    tendencyCode: arb.tendencyCode,
    tendencyReason: arb.reason,
    totalSharesWan,
    aumYi,
    quoteSource: 'tencent_fallback',
  };
}

async function fetchTencentEtfSnapshots(secids, isLiveSession, signal = null) {
  const syms = secids.map(secidToTencentSym).filter(Boolean);
  if (!syms.length || signal?.aborted) return [];
  const results = [];
  const chunkSize = 40;
  for (let i = 0; i < syms.length; i += chunkSize) {
    if (signal?.aborted) break;
    const chunk = syms.slice(i, i + chunkSize);
    const url = `https://qt.gtimg.cn/q=${chunk.join(',')}`;
    try {
      const resp = await fetch(url, {
        headers: {
          'User-Agent': HEADERS['User-Agent'],
          Referer: 'https://gu.qq.com/',
          Connection: 'close',
        },
        signal: combineAbortSignal(signal, 6500),
      });
      if (!resp.ok) continue;
      const buf = Buffer.from(await resp.arrayBuffer());
      const text = new TextDecoder('gb18030').decode(buf);
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/v_((?:sh|sz)\d{6})="([^"]+)"/);
        if (!m) continue;
        const mapped = mapTencentEtfFields(m[1], m[2].split('~'), isLiveSession);
        if (mapped) results.push(mapped);
      }
    } catch {
      // continue next chunk
    }
  }
  return results;
}

async function fetchActiveEtfList(limit = 160, isLiveSession = isCnTradingWindow(), signal = null) {
  throwIfAborted(signal);
  const fields = 'f12,f13,f14,f2,f3,f6,f7,f8,f10,f15,f16,f17,f18,f38,f62,f184,f441';
  const clistUrl = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=b:MK0021,b:MK0022,b:MK0023,b:MK0024&fields=${fields}`;
  const coreSecids = CORE_20_BROAD_ETFS.map((e) => e.secid).join(',');
  const coreUrl = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=${fields}&secids=${encodeURIComponent(coreSecids)}`;

  // 独立拉取 20 只核心宽基 + 全市场前 160 活跃 ETF，防止核心宽基被成交额 Top160 截断遗漏
  const [clistRes, coreRes] = await Promise.allSettled([
    isEmClistInCooldown() ? Promise.reject(new Error('em_clist_cooldown')) : fetchJson(clistUrl, 7500, signal),
    fetchJson(coreUrl, 6500, signal),
  ]);
  throwIfAborted(signal);
  const byCode = new Map();
  if (clistRes.status === 'fulfilled') {
    for (const r of clistRes.value?.data?.diff || []) {
      const item = mapEastmoneyEtfRow(r, isLiveSession);
      if (item.code) byCode.set(item.code, item);
    }
  } else if (clistRes.reason?.message !== 'em_clist_cooldown') {
    markEmClistFailed();
  }
  if (coreRes.status === 'fulfilled') {
    for (const r of coreRes.value?.data?.diff || []) {
      const item = mapEastmoneyEtfRow(r, isLiveSession);
      if (item.code) byCode.set(item.code, item);
    }
  }

  // 当东财 push2 clist 断连导致非核心活跃池缺失（行业/跨境/商品/债券 4 层落空）时，
  // 切换新浪全市场活跃 ETF 榜单 + 腾讯财经实时快照（含 4 位精度 IOPV 与总份额/规模）补齐
  const missingCore = CORE_20_BROAD_ETFS.filter((e) => !byCode.has(e.code));
  if (byCode.size <= CORE_20_BROAD_ETFS.length || missingCore.length > 0) {
    throwIfAborted(signal);
    const sinaSecids =
      byCode.size <= CORE_20_BROAD_ETFS.length ? await fetchActiveEtfSecidsFallback(limit).catch(() => []) : [];
    throwIfAborted(signal);
    const secidSet = new Set([...sinaSecids, ...buildFallbackCuratedSecids(), ...missingCore.map((e) => e.secid)]);
    const needSecids = [...secidSet].filter((s) => {
      const c = String(s).replace(/^\d+\./, '');
      return c && !byCode.has(c);
    });
    if (needSecids.length > 0) {
      const tencentRows = await fetchTencentEtfSnapshots(needSecids, isLiveSession, signal).catch(() => []);
      throwIfAborted(signal);
      for (const item of tencentRows) {
        if (item.code && !byCode.has(item.code)) byCode.set(item.code, item);
      }
    }
  }

  if (byCode.size === 0) {
    const err = clistRes.status === 'rejected' ? clistRes.reason : coreRes.status === 'rejected' ? coreRes.reason : new Error('ETF 行情为空');
    throw err;
  }
  return [...byCode.values()].sort((a, b) => (b.amountYi ?? -1) - (a.amountYi ?? -1));
}

/**
 * 纯函数聚合 Core-20 同日同成员分钟成交额与同篮子历史均量节奏对比（可独立单元测试）
 * 严格约束：
 * 1) 锁定同一目标交易日，仅将具备当日真实/明确标注估算分钟成交额的成员计入 coveredCodes；
 * 2) 日线基准仅在当日已覆盖成员的精确交集（matchedBenchmarkCodes）上计算，分子与分母成员集合 100% 同构；
 * 3) 按真实 A 股交易分钟槽 (09:30..15:00 = 240槽) 计算进度，绝不按数组下标失真加权；
 * 4) 有效覆盖 < 8 只或有效历史天数 < 5 天时挂起 pacingRatioVs20d。
 */
function aggregateCore20IntradayPacing({ shIntraday, memberTrends, memberDaily }) {
  const candidateDates = [];
  if (parseStrictCalendarDate(shIntraday?.tradeDate)) candidateDates.push(shIntraday.tradeDate);
  for (const item of memberTrends || []) {
    if (item?.trend?.available && parseStrictCalendarDate(item.trend.tradeDate)) {
      candidateDates.push(item.trend.tradeDate);
    }
  }
  const dominantTradeDate = candidateDates.length > 0 ? [...new Set(candidateDates)].sort().slice(-1)[0] : null;

  const byMinuteAll = new Map();
  const byMinuteByCode = new Map(); // code -> Map<time, amtYuan>
  const sparkByCode = {};
  const coveredCodes = new Set();
  let rawMemberCount = 0;
  let estimatedMemberCount = 0;

  for (const item of memberTrends || []) {
    if (!item || !item.trend?.available || !Array.isArray(item.trend.points) || !item.trend.points.length) continue;
    const code = item.etf?.code;
    if (!code) continue;
    // 日期对齐：仅纳入与主导交易日一致的点位（防止 19 只昨日分时混入 1 只今日分时被标为 coveredCount=20）
    const sameDayPts = item.trend.points.filter((pt) => {
      if (!pt || !pt.time || cnTradingMinuteSlot(pt.time) == null) return false;
      const ptDate = pt.tradeDate || item.trend.tradeDate || null;
      if (dominantTradeDate && ptDate && ptDate !== dominantTradeDate) return false;
      if (dominantTradeDate && !ptDate) return false;
      return pt.amount != null && Number.isFinite(Number(pt.amount)) && Number(pt.amount) >= 0;
    });
    if (sameDayPts.length === 0) continue;

    coveredCodes.add(code);
    if (item.trend.amountSource === 'exchange_raw') rawMemberCount += 1;
    else if (item.trend.amountSource === 'estimated_vol_x_price' || item.trend.amountSource === 'mixed_with_estimated') {
      estimatedMemberCount += 1;
    }

    const step = Math.max(1, Math.floor(sameDayPts.length / 24));
    const spark = [];
    for (let i = 0; i < sameDayPts.length; i += step) {
      const slice = sameDayPts.slice(i, i + step);
      const sumA = slice.reduce((acc, p) => acc + Number(p.amount), 0);
      spark.push(round2(sumA / 1e8) || 0);
    }
    sparkByCode[code] = spark.slice(0, 24);

    const codeMinMap = new Map();
    for (const pt of sameDayPts) {
      const amt = Number(pt.amount);
      codeMinMap.set(pt.time, (codeMinMap.get(pt.time) || 0) + amt);
      byMinuteAll.set(pt.time, (byMinuteAll.get(pt.time) || 0) + amt);
    }
    byMinuteByCode.set(code, codeMinMap);
  }

  const shByMin = new Map();
  for (const pt of shIntraday?.points || []) {
    const ptDate = pt.tradeDate || shIntraday?.tradeDate || null;
    if (dominantTradeDate && ptDate && ptDate !== dominantTradeDate) continue;
    if (pt.time && Number.isFinite(Number(pt.price))) shByMin.set(pt.time, Number(pt.price));
  }
  const shPreClose = Number(shIntraday?.preClose) > 0 ? Number(shIntraday.preClose) : null;

  // 严格在当日已覆盖成员（coveredCodes）上求历史日均成交额，且记录实际有效历史天数（绝不把 3 天伪装成 20D）
  const matchedBenchmarkCodes = new Set();
  let matchedAvgDailyYi = 0;
  const validDayCounts = [];
  for (const d of memberDaily || []) {
    if (!d || !coveredCodes.has(d.code) || !Array.isArray(d.klines) || d.klines.length === 0) continue;
    // 排除当日未收盘日线，取此前最多 20 个有效历史日
    const histBars = d.klines.filter((k) => !dominantTradeDate || String(k.date || '').slice(0, 10) < dominantTradeDate).slice(-20);
    const validAmts = histBars.map(extractDailyBarAmountYuan).filter((v) => v != null && v > 0);
    if (validAmts.length >= 5) {
      const meanAmt = validAmts.reduce((acc, v) => acc + v, 0) / validAmts.length;
      matchedAvgDailyYi += meanAmt / 1e8;
      matchedBenchmarkCodes.add(d.code);
      validDayCounts.push(validAmts.length);
    }
  }
  validDayCounts.sort((a, b) => a - b);
  const benchmarkMinDays = validDayCounts.length > 0 ? validDayCounts[0] : 0;
  const midIdx = Math.floor(validDayCounts.length / 2);
  const benchmarkMedianDays =
    validDayCounts.length === 0
      ? 0
      : validDayCounts.length % 2 === 1
      ? validDayCounts[midIdx]
      : (validDayCounts[midIdx - 1] + validDayCounts[midIdx]) / 2;
  const times = [...byMinuteAll.keys()].sort();
  // 必须同时具备明确主导交易日、足够当日成员与历史基准成员及有效分钟覆盖，缺日期或缺分钟覆盖时暂停量比
  const benchmarkEligible = Boolean(
    dominantTradeDate &&
      times.length > 0 &&
      coveredCodes.size >= 8 &&
      matchedBenchmarkCodes.size >= 8 &&
      benchmarkMinDays >= 5
  );
  const benchmarkFullDayNormalYi = benchmarkEligible ? round2(matchedAvgDailyYi) : null;
  const benchmarkFullDaySurgeYi = benchmarkFullDayNormalYi != null ? round2(benchmarkFullDayNormalYi * 1.5) : null;

  let cumAmtAll = 0;
  let cumAmtMatched = 0;
  let matchedLatestSlot = null;
  const minuteSeries = times.map((tm) => {
    const rawAmtAll = byMinuteAll.get(tm) || 0;
    cumAmtAll += rawAmtAll;
    let rawAmtMatched = 0;
    let matchedReportingNow = 0;
    for (const c of matchedBenchmarkCodes) {
      const mVal = byMinuteByCode.get(c)?.get(tm);
      if (mVal != null) {
        rawAmtMatched += mVal;
        matchedReportingNow += 1;
      }
    }
    cumAmtMatched += rawAmtMatched;
    const slot = cnTradingMinuteSlot(tm);
    if (matchedReportingNow > 0 && slot != null) {
      matchedLatestSlot = slot;
    }
    const progress = slot != null ? Math.min(1, Math.max(1 / 240, (slot + 1) / 240)) : null;
    const uWeight = progress != null ? Math.min(1, progress * 0.85 + 0.15 * Math.pow(progress, 0.55)) : null;
    const shPrice = shByMin.get(tm) ?? null;
    const shPct = shPrice != null && shPreClose ? round2(((shPrice - shPreClose) / shPreClose) * 100) : null;
    return {
      time: tm,
      minuteAmtYi: round2(rawAmtAll / 1e8),
      cumAmtYi: round2(cumAmtAll / 1e8),
      matchedCumAmtYi: matchedBenchmarkCodes.size > 0 ? round2(cumAmtMatched / 1e8) : null,
      // 节奏对比图累计曲线与同刻量比严格复用同一交集成员累计额（防止图上 5.80 亿 vs 量比口径 0.80 亿割裂）
      pacingCumAmtYi: benchmarkEligible ? round2(cumAmtMatched / 1e8) : null,
      normalAvgCumYi: benchmarkFullDayNormalYi != null && uWeight != null ? round2(benchmarkFullDayNormalYi * uWeight) : null,
      surgeAvgCumYi: benchmarkFullDaySurgeYi != null && uWeight != null ? round2(benchmarkFullDaySurgeYi * uWeight) : null,
      shPrice: shPrice != null ? round2(shPrice) : null,
      shPct,
    };
  });

  const lastPt = minuteSeries[minuteSeries.length - 1] || null;
  const globalLatestSlot = lastPt ? cnTradingMinuteSlot(lastPt.time) : null;
  // 若交集基准成员已停报超过 5 分钟槽而未匹配成员继续延伸（如 09:31 vs 14:55），暂停量比以防虚假 0.01x
  const matchedCoverageFresh =
    matchedLatestSlot != null && globalLatestSlot != null && globalLatestSlot - matchedLatestSlot <= 5;
  const pacingRatioVs20d =
    benchmarkEligible &&
    matchedCoverageFresh &&
    lastPt &&
    lastPt.normalAvgCumYi &&
    lastPt.normalAvgCumYi > 0 &&
    lastPt.matchedCumAmtYi != null
      ? round2(lastPt.matchedCumAmtYi / lastPt.normalAvgCumYi)
      : null;

  const amountSource =
    coveredCodes.size === 0
      ? 'missing'
      : estimatedMemberCount === 0
      ? 'exchange_raw'
      : rawMemberCount === 0
      ? 'estimated_vol_x_price'
      : 'mixed_with_estimated';

  return {
    available: minuteSeries.length > 0 && coveredCodes.size > 0,
    tradeDate: dominantTradeDate,
    coveredCount: coveredCodes.size,
    dailyBenchmarkCoveredCount: matchedBenchmarkCodes.size,
    benchmarkMinDays,
    benchmarkDays: benchmarkMedianDays,
    benchmarkType: benchmarkEligible ? 'daily_avg_model_curve' : 'insufficient',
    totalBasketSize: CORE_20_BROAD_ETFS.length,
    amountSource,
    shPreClose,
    latestShPrice: lastPt?.shPrice ?? null,
    latestShPct: lastPt?.shPct ?? null,
    latestCumAmtYi: lastPt?.cumAmtYi ?? null,
    benchmarkFullDayNormalYi,
    benchmarkFullDaySurgeYi,
    pacingRatioVs20d,
    minuteSeries,
    sparkByCode,
  };
}

async function fetchCore20IntradayAndPacing(guard = getWorkspaceGuard(), signal = null) {
  if (signal?.aborted) return null;
  const hit = getCached('etf_core20_intraday', 30000, guard);
  if (hit) return hit;

  const [shIntraday, memberTrends, memberDaily] = await Promise.all([
    fetchEtfIntradayNormalized('1.000001', signal).catch(() => ({ available: false, points: [], preClose: null, tradeDate: null })),
    mapWithConcurrency(CORE_20_BROAD_ETFS, 6, async (etf) => {
      if (signal?.aborted) return { etf, trend: null };
      const tr = await fetchEtfIntradayNormalized(etf.secid, signal).catch(() => null);
      return { etf, trend: tr };
    }),
    // 全部 20 只核心宽基同口径抓取 25 日日线，拒绝仅抓前 10 只乘固定外推系数
    mapWithConcurrency(CORE_20_BROAD_ETFS, 6, async (etf) => {
      if (signal?.aborted) return { code: etf.code, klines: [] };
      const kl = await fetchDirectEastmoneyDailyKlines(etf.secid, 25, signal).catch(() => []);
      return { code: etf.code, klines: kl };
    }),
  ]);

  if (signal?.aborted) return null;
  const result = aggregateCore20IntradayPacing({ shIntraday, memberTrends, memberDaily });
  return setCached('etf_core20_intraday', result, guard);
}

/**
 * 100% 纯读看板查询（GET 绝不落盘修改 etf-shares-history.local.json，且严格按工作空间代数隔离缓存）
 */
async function fetchEtfFlowDashboard(options = {}) {
  const signal = options.signal || null;
  throwIfAborted(signal);
  const guard = getWorkspaceGuard(options);
  const force = Boolean(options.forceRefresh);
  const categoryFilter = String(options.category || 'all').trim();
  const cacheKey = 'etf_dashboard_full';
  let base = force ? null : getCached(cacheKey, 25000, guard);

  if (!base) {
    const cnSession = evaluateMarketSession({
      market: 'CN',
      now: new Date(),
      taskCategory: 'trading_session',
      slotOrRuleId: 'etf_dashboard',
    });
    const isLiveSession = cnSession.allowed;
    let etfs = [];
    let upstreamOk = false;
    let errorMsg = null;

    const [listRes, intradayRes] = await Promise.allSettled([
      fetchActiveEtfList(160, isLiveSession, signal),
      fetchCore20IntradayAndPacing(guard, signal),
    ]);
    throwIfAborted(signal);

    if (listRes.status === 'fulfilled' && Array.isArray(listRes.value) && listRes.value.length > 0) {
      etfs = listRes.value;
      upstreamOk = true;
    } else {
      errorMsg = listRes.status === 'rejected' ? listRes.reason?.message || 'ETF 实时行情拉取失败' : 'ETF 实时行情为空';
    }

    const intraday =
      intradayRes.status === 'fulfilled' && intradayRes.value
        ? intradayRes.value
        : { available: false, tradeDate: null, coveredCount: 0, dailyBenchmarkCoveredCount: 0, totalBasketSize: 20, minuteSeries: [], sparkByCode: {} };

    // 严格在返回和读历史库前复核工作空间身份与代数，并在入口已绑定的只读路径上读文件（绝不串读新空间）
    assertGuardActive(guard, '工作空间在 ETF 行情抓取期间已切换，已中止旧请求返回');
    const store = loadShareHistoryStore(guard.readOnlyHistoryPath);
    const tradeDate = intraday.tradeDate || null;

    const enriched = etfs.map((e) => {
      const official = computeOfficialShareFlow(store.byCode[e.code] || []);
      return {
        ...e,
        sparkBars: intraday.sparkByCode?.[e.code] || [],
        officialAsOfDate: official.officialAsOfDate,
        officialStatus: official.officialStatus,
        officialBasis: official.officialBasis,
        netShareChangeWan: official.netShareChangeWan,
        netShareChangePct: official.netShareChangePct,
        officialNetFlowYi: official.officialNetFlowYi,
        intervalFlowYi: official.intervalFlowYi,
        intervalGapWeekdays: official.intervalGapWeekdays,
        flow5dYi: official.flow5dYi,
        flow20dYi: official.flow20dYi,
        window5dCoverage: official.window5dCoverage,
        window20dCoverage: official.window20dCoverage,
        consecutiveFlowDays: official.consecutiveFlowDays,
        contrarianStats: official.contrarianStats,
      };
    });

    // 统一确定最近官方披露日期（用于同日对齐汇总，绝不混加不同日期的一级申赎与 5D 窗口）
    let latestOfficialDate = null;
    for (const x of enriched) {
      if (x.officialNetFlowYi != null && x.officialAsOfDate && (!latestOfficialDate || x.officialAsOfDate > latestOfficialDate)) {
        latestOfficialDate = x.officialAsOfDate;
      }
    }

    const categoryOrder = [
      { id: 'broad', label: '宽基 ETF' },
      { id: 'sector', label: '行业与主题 ETF' },
      { id: 'cross_border', label: '跨境 ETF' },
      { id: 'commodity', label: '黄金/商品 ETF' },
      { id: 'bond', label: '债券 ETF' },
    ];
    const categorySummary = categoryOrder.map((cat) => {
      const grp = enriched.filter((x) => x.category === cat.id);
      const validAmt = grp.filter((x) => x.amountYi != null);
      const amtSum = validAmt.length > 0 ? round2(validAmt.reduce((a, x) => a + x.amountYi, 0)) : null;
      const validMain = grp.filter((x) => x.mainNetYi != null);
      // 严禁在主力净额全部缺失时聚合出 0
      const mainNetSum = validMain.length > 0 ? round2(validMain.reduce((a, x) => a + x.mainNetYi, 0)) : null;

      // 严格按同一 latestOfficialDate 对齐官方申赎及 5D 截止日，并区分「清算确认」与「份额推导」
      const sameDateOfficial = latestOfficialDate
        ? grp.filter((x) => x.officialNetFlowYi != null && x.officialAsOfDate === latestOfficialDate && x.officialStatus !== '区间变化' && x.officialStatus !== '不可比')
        : [];
      const confirmedItems = sameDateOfficial.filter((x) => x.officialStatus === '已确认');
      const derivedItems = sameDateOfficial.filter((x) => x.officialStatus === '份额推导');
      const officialConfirmedYi = confirmedItems.length > 0 ? round2(confirmedItems.reduce((a, x) => a + x.officialNetFlowYi, 0)) : null;
      const officialDerivedYi = derivedItems.length > 0 ? round2(derivedItems.reduce((a, x) => a + x.officialNetFlowYi, 0)) : null;
      const officialSum = sameDateOfficial.length > 0 ? round2(sameDateOfficial.reduce((a, x) => a + x.officialNetFlowYi, 0)) : null;
      // 5D 窗口亦严格对齐同一 latestOfficialDate，防止把不同截止日的 5D 混加
      const official5dItems = latestOfficialDate
        ? grp.filter((x) => x.flow5dYi != null && x.officialAsOfDate === latestOfficialDate)
        : [];
      const official5dSum = official5dItems.length > 0 ? round2(official5dItems.reduce((a, x) => a + x.flow5dYi, 0)) : null;
      const official5dMaxDayCoverage = official5dItems.length > 0 ? Math.max(...official5dItems.map((x) => x.window5dCoverage || 0)) : 0;
      const official5dMinDayCoverage = official5dItems.length > 0 ? Math.min(...official5dItems.map((x) => x.window5dCoverage || 0)) : 0;
      const topLeaders = [...grp]
        .sort((a, b) => (b.amountYi ?? -1) - (a.amountYi ?? -1))
        .slice(0, 3)
        .map((x) => ({ code: x.code, name: x.name, pct: x.pct, amountYi: x.amountYi, mainNetYi: x.mainNetYi }));
      return {
        id: cat.id,
        label: cat.label,
        count: grp.length,
        amountYi: amtSum,
        mainNetYi: mainNetSum,
        mainNetCoverageCount: validMain.length,
        officialTradeDate: latestOfficialDate,
        officialNetFlowYi: officialSum,
        officialConfirmedYi,
        officialConfirmedCount: confirmedItems.length,
        officialDerivedYi,
        officialDerivedCount: derivedItems.length,
        official5dYi: official5dSum,
        official5dCoverageCount: official5dItems.length,
        official5dMaxDayCoverage,
        official5dMinDayCoverage,
        officialCoverageCount: sameDateOfficial.length,
        isPartialSubset: sameDateOfficial.length > 0 && sameDateOfficial.length < grp.length,
        createBiasCount: grp.filter((x) => x.tendencyCode === 'create_bias').length,
        redeemBiasCount: grp.filter((x) => x.tendencyCode === 'redeem_bias').length,
        topLeaders,
      };
    });

    const core20Items = CORE_20_BROAD_ETFS.map((def) => {
      const hitItem = enriched.find((x) => x.code === def.code);
      if (hitItem) return { ...hitItem, manager: def.manager, indexGroup: def.indexGroup };
      const official = computeOfficialShareFlow(store.byCode[def.code] || []);
      return {
        secid: def.secid,
        code: def.code,
        name: def.name,
        manager: def.manager,
        category: 'broad',
        indexGroup: def.indexGroup,
        isCore20: true,
        isAnchor7: def.anchor,
        price: null,
        pct: null,
        amountYi: null,
        volRatio: null,
        mainNetYi: null,
        iopv: null,
        iopvPremiumBp: null,
        bidAskSpreadBp: null,
        tendency: '证据不足',
        tendencyCode: 'insufficient',
        tendencyReason: '暂缺实时快照',
        officialAsOfDate: official.officialAsOfDate,
        officialStatus: official.officialStatus,
        officialBasis: official.officialBasis,
        officialNetFlowYi: official.officialNetFlowYi,
        intervalFlowYi: official.intervalFlowYi,
        intervalGapWeekdays: official.intervalGapWeekdays,
        flow5dYi: official.flow5dYi,
        flow20dYi: official.flow20dYi,
        window5dCoverage: official.window5dCoverage,
        window20dCoverage: official.window20dCoverage,
        sparkBars: intraday.sparkByCode?.[def.code] || [],
      };
    }).sort((a, b) => (b.amountYi ?? -1) - (a.amountYi ?? -1));

    const core20CoveredQuoteCount = core20Items.filter((x) => x.amountYi != null).length;
    const core20TotalAmtYi = core20CoveredQuoteCount > 0 ? round2(core20Items.reduce((acc, x) => acc + (x.amountYi || 0), 0)) : null;
    for (const item of core20Items) {
      // 仅当 20 只宽基全覆盖时计算总占比，否则标记为已覆盖子集占比
      item.shareOfCore20Pct =
        core20TotalAmtYi && core20TotalAmtYi > 0 && item.amountYi != null ? round2((item.amountYi / core20TotalAmtYi) * 100) : null;
      item.shareIsPartialSubset = core20CoveredQuoteCount < CORE_20_BROAD_ETFS.length;
    }

    const effectiveSupportCoverage = Math.min(core20CoveredQuoteCount, intraday.coveredCount || core20CoveredQuoteCount);
    const broadSupportSignal = computeBroadSupportSignal({
      shIndexPct: intraday.latestShPct,
      pacingRatioVs20d: intraday.pacingRatioVs20d,
      core20Items,
      coveredCount: effectiveSupportCoverage,
    });

    const broadHeatmap = buildBroadCategoryHeatmap(store, latestOfficialDate);
    const dataStatus = !upstreamOk ? 'degraded' : isLiveSession ? 'live' : 'delayed';

    // 返回前二次复核工作空间代数，杜绝在途切空间后返回旧空间结果
    assertGuardActive(guard, '工作空间已切换，已丢弃旧空间 ETF 看板响应');

    base = {
      ok: true,
      fetchedAt: nowOffsetISO(),
      tradeDate,
      officialLatestDate: latestOfficialDate,
      dataStatus,
      error: errorMsg,
      disclosureBanner: DISCLOSURE_BANNER,
      universeVersion: 'core20-v2+top160-active',
      core20CoveredCount: core20CoveredQuoteCount,
      intraday,
      broadSupportSignal,
      core20TotalAmtYi,
      core20Items,
      categorySummary,
      broadHeatmap,
      themeBaskets: THEME_ETF_BASKETS.map((b) => ({ id: b.id, name: b.name, count: b.secids.length })),
      allItems: enriched,
    };

    if (upstreamOk) setCached(cacheKey, base, guard);
  }

  assertGuardActive(guard, '工作空间已切换，已拒绝返回过期空间看板');

  const filteredItems =
    categoryFilter && categoryFilter !== 'all'
      ? (base.allItems || []).filter((x) => x.category === categoryFilter)
      : base.allItems || [];

  return {
    ...base,
    items: filteredItems,
  };
}

async function fetchThemeEtfIntraday(themeId = 'chip') {
  const guard = getWorkspaceGuard();
  const basket = THEME_ETF_BASKETS.find((b) => b.id === themeId) || THEME_ETF_BASKETS[0];
  const cacheKey = `etf_theme_intraday_${basket.id}`;
  const hit = getCached(cacheKey, 30000, guard);
  if (hit) return hit;

  const series = await mapWithConcurrency(basket.secids, 5, async (secid) => {
    const tr = await fetchEtfIntradayNormalized(secid).catch(() => null);
    return tr && tr.available ? { secid, ...tr } : null;
  });

  assertGuardActive(guard, '工作空间在主题分时拉取期间已切换');
  const synth = buildEqualWeightThemeIndex(series.filter(Boolean));
  return setCached(
    cacheKey,
    {
      ok: true,
      fetchedAt: nowOffsetISO(),
      themeId: basket.id,
      themeName: basket.name,
      configuredCount: basket.secids.length,
      ...synth,
    },
    guard
  );
}

async function fetchEtfDetail(code) {
  const guard = getWorkspaceGuard();
  const cleanCode = String(code || '').replace(/^\d+\./, '').trim();
  if (!cleanCode) throw new Error('缺少 ETF 代码');
  const store = loadShareHistoryStore(guard.readOnlyHistoryPath);
  const rows = store.byCode[cleanCode] || [];
  const official = computeOfficialShareFlow(rows);
  const secid = cleanCode.startsWith('5') ? `1.${cleanCode}` : `0.${cleanCode}`;
  const klines = await fetchDirectEastmoneyDailyKlines(secid, 30).catch(() => []);
  assertGuardActive(guard, '工作空间在 ETF 详情加载期间已切换');
  return {
    ok: true,
    code: cleanCode,
    secid,
    name: store.metaByCode?.[cleanCode]?.name || CORE_20_BY_CODE.get(cleanCode)?.name || cleanCode,
    disclosureBanner: DISCLOSURE_BANNER,
    official,
    klines: klines.slice(-25),
    fetchedAt: nowOffsetISO(),
  };
}

module.exports = {
  DISCLOSURE_BANNER,
  CORE_20_BROAD_ETFS,
  THEME_ETF_BASKETS,
  BROAD_HEATMAP_GROUPS,
  getWorkspaceGuard,
  parseStrictCalendarDate,
  isCnTradingWindow,
  cnTradingMinuteSlot,
  normalizeIntradayTrend,
  extractDailyBarAmountYuan,
  aggregateCore20IntradayPacing,
  classifyEtf,
  computeIopvArbitrageTendency,
  computeOfficialShareFlow,
  computeBroadSupportSignal,
  buildEqualWeightThemeIndex,
  buildBroadCategoryHeatmap,
  resolveWorkspaceShareHistoryFile,
  loadShareHistoryStore,
  prepareOfficialShareImport,
  importOfficialShares,
  fetchEtfFlowDashboard,
  fetchThemeEtfIntraday,
  fetchEtfDetail,
  clearEtfCaches,
};
