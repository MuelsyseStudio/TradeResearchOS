'use strict';

/**
 * 自选标的本地 DuckDB 覆盖诊断、数据源能力门控与定点补数服务（Phase 2 Lane A-1）
 *
 * 核心职责：
 * 1. 只读批量查询 DuckDB `sync_log`（严格复用契约 2 跨进程物理读锁 + 零建目录/零建库铁律，
 *    兼容 `SRW_PYTHON_BIN` 与隔离副本库 `dataDir`）；
 * 2. 60 秒内存缓存 + 写入完成自动精准失效（订阅 `duck-write-queue.cjs`）；
 * 3. 结合 `equity-session-calendar.cjs` 计算每只标的的本地覆盖态：
 *    `complete` / `gap (missingStart, missingEnd, gapDays)` / `calendar_uncertain` / `repairing` / `not_synced`；
 * 4. 数据源能力矩阵 `evaluateRepairCapability`：超历史窗或 `calendar_uncertain` 硬阻断盲补并给中文原因；
 * 5. 规范化去重键 `repair:${workspaceHash}:${symbol}:${freq}:${startDate}:${endDate}` + FIFO 写队列定点补数。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const {
  APP_ROOT,
  PATHS,
  getActiveProjectRootReadOnly,
  resolveStateSubDirNoCreate,
} = require('./app-paths.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { getMarketExtension } = require('./extensions/index.cjs');
const { loadRawDataSourceConfig } = require('./data-source-config.cjs');
const {
  evaluateMarketSession,
  isMarketTradingDay,
  getPreviousTradingDay,
  getLocalClockParts,
  getPublishedCalendarYears,
  MARKET_SESSIONS,
} = require('./equity-session-calendar.cjs');
const {
  getCanonicalDbPath,
  withDbHandoffLock,
} = require('./duckdb-lock-manager.cjs');
const {
  enqueueQueuedWriteJob,
  getDuckWriteQueueStatus,
  onDuckWriteComplete,
} = require('./duck-write-queue.cjs');
const { listJobs, findActiveJobByDedupeKey } = require('./job-runner.cjs');

const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');
const IS_WIN = process.platform === 'win32';
const activeCoverageChildren = new Map();

function killCoverageChildTree(pid, { grouped = false, onExit = false } = {}) {
  if (!pid || !Number.isFinite(pid)) return;
  const fallbackKill = () => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  };
  try {
    if (IS_WIN) {
      if (onExit) {
        const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 3000,
          stdio: 'ignore',
        });
        if (res.error || res.status !== 0) fallbackKill();
        return;
      }
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', fallbackKill);
      killer.once('close', (code) => {
        if (code !== 0) fallbackKill();
      });
      killer.unref?.();
    } else {
      try {
        process.kill(grouped ? -pid : pid, 'SIGKILL');
      } catch {
        fallbackKill();
      }
    }
  } catch {
    fallbackKill();
  }
}

function registerCoverageChild(child, { grouped = false } = {}) {
  if (!child || !child.pid) return () => {};
  activeCoverageChildren.set(child, { pid: child.pid, grouped: Boolean(grouped) });
  const unregister = () => {
    activeCoverageChildren.delete(child);
  };
  child.once('exit', unregister);
  child.once('close', unregister);
  child.once('error', unregister);
  return unregister;
}

process.on('exit', () => {
  for (const [child, entry] of activeCoverageChildren.entries()) {
    if (!entry?.pid || child.exitCode !== null) continue;
    killCoverageChildTree(entry.pid, { grouped: entry.grouped, onExit: true });
  }
  activeCoverageChildren.clear();
});
const COVERAGE_CACHE_TTL_MS = 60 * 1000;
const VALID_REPAIR_FREQS = new Set(['1d', '60m', '30m', '15m', '5m', '1m']);
const PUBLISHED_CALENDAR_MARKETS = new Set(['CN', 'HK', 'US']);

function normalizeRepairFreq(raw) {
  const s = String(raw || '1d').trim().toLowerCase();
  if (s === 'day' || s === 'daily' || s === 'd' || s === '1d') return '1d';
  return s;
}

// Map<`${canonicalDbPath}|${symbol}|${freq}`, { row: object|null, dbExists: boolean, cachedAtMs: number }>
const coverageCache = new Map();

const CHANNEL_LABELS = {
  baostock: 'BaoStock（A股日线 / 5m–60m）',
  eastmoney: '东方财富（日线）',
  tushare: 'Tushare Pro（A股日线）',
  yfinance: 'Yahoo Finance（港美日线 / 近期分钟）',
  custom_rest: '自定义历史 REST 源',
  crypto: '加密现货历史通道',
};

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function shiftIsoDate(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function diffCalendarDays(startDate, endDate) {
  const a = Date.parse(`${startDate}T00:00:00Z`);
  const b = Date.parse(`${endDate}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

function computeWorkspaceHash(workspaceRoot = '') {
  const raw = String(workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot || '').trim();
  const resolved = raw ? path.resolve(raw).toLowerCase() : 'default';
  return crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12);
}

/**
 * 将工作台 secid / 代码标准化为 quant_engine DuckDB `sync_log` 规范 `(symbol, market)`，
 * 与 `quant_engine/quant_engine/protocol.py::normalize_symbol` 保持一致。
 * 加密交易对规范化逻辑由 `server/extensions/` 下的可选扩展按版本特性动态提供，
 * CN/Partner/OSS 商业与开源合规包在构建期物理剥离该扩展文件。
 */
function normalizeCryptoPair(raw, marketHint = '') {
  const helper = getMarketExtension('crypto', 'coverage');
  if (!helper || typeof helper.normalizeCryptoPair !== 'function') return null;
  return helper.normalizeCryptoPair(raw, marketHint);
}

function expandSyncLogSymbolAliases(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!sym) return [];
  const helper = getMarketExtension('crypto', 'coverage');
  if (helper && typeof helper.expandCryptoSyncLogAliases === 'function') {
    const expanded = helper.expandCryptoSyncLogAliases(sym);
    if (Array.isArray(expanded) && expanded.length > 0) return expanded;
  }
  return [sym];
}

function normalizeWatchlistSymbol(raw, marketHint = '') {
  const s = String(raw || '').trim();
  if (!s) return { symbol: '', market: '', secid: '' };
  const mktHint = String(marketHint || '').trim().toUpperCase();

  // Optional asset-pair normalization (physically stripped when features.crypto === false)
  const cryptoNorm = normalizeCryptoPair(s, mktHint);
  if (cryptoNorm) return cryptoNorm;

  // EastMoney secid: <mktNum>.<code>
  const em = s.match(/^(\d+)\.([A-Za-z0-9._-]+)$/);
  if (em) {
    const mktNum = em[1];
    const code = em[2].toUpperCase();
    if (mktNum === '1' && /^\d{6}$/.test(code)) {
      return { symbol: `${code}.SH`, market: 'CN', secid: s };
    }
    if (mktNum === '0' && /^\d{6}$/.test(code)) {
      const suffix = code.startsWith('4') || code.startsWith('8') || code.startsWith('92') ? 'BJ' : 'SZ';
      return { symbol: `${code}.${suffix}`, market: 'CN', secid: s };
    }
    if (['105', '106', '107', '153', '100'].includes(mktNum) && !/^\d+$/.test(code)) {
      return { symbol: `${code}.US`, market: 'US', secid: s };
    }
    if (mktNum === '116' || mktNum === '128') {
      return { symbol: `${code.padStart(5, '0')}.HK`, market: 'HK', secid: s };
    }
    if (mktNum === '178') return { symbol: `${code}.TW`, market: 'TW', secid: s };
    if (mktNum === '177') return { symbol: `${code}.KS`, market: 'KR', secid: s };
    if (mktNum === '176') return { symbol: `${code}.JP`, market: 'JP', secid: s };
    if (mktNum === '186') return { symbol: `${code}.FR`, market: 'FR', secid: s };
    if (mktNum === '155' || mktNum === '156') return { symbol: `${code}.UK`, market: 'UK', secid: s };
    if (mktNum === '185') return { symbol: `${code}.DE`, market: 'DE', secid: s };
    if (['101', '102', '103', '104', '108', '109', '112', '113', '114', '115', '118', '142', '220', '225', '167', '171'].includes(mktNum)) {
      return { symbol: `${mktNum}_${code}.FUT`, market: 'FUT', secid: s };
    }
  }

  // BaoStock / Tencent prefix
  const bs = s.match(/^(sh|sz|bj)\.(\d{6})$/i);
  if (bs) {
    const ex = bs[1].toUpperCase();
    return { symbol: `${bs[2]}.${ex}`, market: 'CN', secid: `${ex === 'SH' ? '1' : '0'}.${bs[2]}` };
  }
  const tx = s.match(/^(sh|sz|bj)(\d{6})$/i);
  if (tx) {
    const ex = tx[1].toUpperCase();
    return { symbol: `${tx[2]}.${ex}`, market: 'CN', secid: `${ex === 'SH' ? '1' : '0'}.${tx[2]}` };
  }

  const up = s.toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(up)) {
    const [code, ex] = up.split('.');
    return { symbol: up, market: 'CN', secid: `${ex === 'SH' ? '1' : '0'}.${code}` };
  }
  if (/^\d{1,5}\.HK$/.test(up)) {
    const code = up.slice(0, -3).padStart(5, '0');
    return { symbol: `${code}.HK`, market: 'HK', secid: `116.${code}` };
  }
  if (/^[A-Z][A-Z0-9.-]*\.US$/.test(up)) {
    const code = up.slice(0, -3);
    return { symbol: up, market: 'US', secid: `105.${code}` };
  }
  if (up.endsWith('.TW')) return { symbol: up, market: 'TW', secid: `178.${up.slice(0, -3)}` };
  if (up.endsWith('.KS') || up.endsWith('.KR')) return { symbol: `${up.slice(0, -3)}.KS`, market: 'KR', secid: `177.${up.slice(0, -3)}` };
  if (up.endsWith('.JP') || up.endsWith('.T')) {
    const base = up.endsWith('.JP') ? up.slice(0, -3) : up.slice(0, -2);
    return { symbol: `${base}.JP`, market: 'JP', secid: `176.${base}` };
  }
  if (up.endsWith('.FR') || up.endsWith('.PA')) {
    const base = up.slice(0, -3);
    return { symbol: `${base}.FR`, market: 'FR', secid: `186.${base}` };
  }
  if (up.endsWith('.UK') || up.endsWith('.L')) {
    const base = up.endsWith('.UK') ? up.slice(0, -3) : up.slice(0, -2);
    return { symbol: `${base}.UK`, market: 'UK', secid: `155.${base}` };
  }
  if (up.endsWith('.DE')) return { symbol: up, market: 'DE', secid: `185.${up.slice(0, -3)}` };
  if (up.endsWith('.FUT')) return { symbol: up, market: 'FUT', secid: s };

  // Bare 6-digit CN
  if (/^\d{6}$/.test(up)) {
    const ex = up.startsWith('6') || up.startsWith('9') || up.startsWith('5') ? 'SH' : up.startsWith('4') || up.startsWith('8') ? 'BJ' : 'SZ';
    return { symbol: `${up}.${ex}`, market: 'CN', secid: `${ex === 'SH' ? '1' : '0'}.${up}` };
  }
  // Bare 5-digit HK
  if (/^\d{5}$/.test(up) && (!mktHint || mktHint === 'HK')) {
    return { symbol: `${up}.HK`, market: 'HK', secid: `116.${up}` };
  }
  // Bare US ticker
  if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(up) && (!mktHint || mktHint === 'US')) {
    return { symbol: `${up}.US`, market: 'US', secid: `105.${up}` };
  }
  return { symbol: up, market: mktHint || 'CN', secid: s };
}

/**
 * 规范化定点补数幂等去重键：`repair:${workspaceHash}:${symbol}:${freq}:${startDate}:${endDate}`
 */
function buildRepairDedupeKey({ workspaceHash = '', workspaceRoot = '', symbol, freq = '1d', startDate, endDate } = {}) {
  const wsHash = String(workspaceHash || '').trim() || computeWorkspaceHash(workspaceRoot);
  const normSym = normalizeWatchlistSymbol(symbol).symbol || String(symbol || '').trim().toUpperCase();
  const normFreq = normalizeRepairFreq(freq);
  const sDate = String(startDate || '').trim().slice(0, 10);
  const eDate = String(endDate || '').trim().slice(0, 10);
  return `repair:${wsHash}:${normSym}:${normFreq}:${sDate}:${eDate}`;
}

function resolveConfiguredProviders(overrideProviders = null) {
  if (overrideProviders && typeof overrideProviders === 'object') {
    const ed = getEditionInfo();
    return {
      hasTushare: Boolean(overrideProviders.hasTushare || overrideProviders.tushare),
      hasCustomRestCn: Boolean(overrideProviders.hasCustomRestCn || overrideProviders.customRestCn || overrideProviders.customRest),
      hasCustomRestGlobal: Boolean(overrideProviders.hasCustomRestGlobal || overrideProviders.customRestGlobal || overrideProviders.customRest),
      cryptoAllowed:
        overrideProviders.cryptoAllowed !== undefined
          ? Boolean(overrideProviders.cryptoAllowed)
          : Boolean(ed.features.crypto),
    };
  }
  let dsCfg = {};
  try {
    dsCfg = loadRawDataSourceConfig() || {};
  } catch {
    dsCfg = {};
  }
  const ed = getEditionInfo();
  const cnQ = dsCfg.cn_quotes || {};
  const glQ = dsCfg.global_markets || {};
  return {
    hasTushare: cnQ.mode === 'custom' && cnQ.preset === 'tushare_pro' && Boolean(String(cnQ.apiKey || '').trim()),
    hasCustomRestCn:
      cnQ.mode === 'custom' &&
      cnQ.preset !== 'tushare_pro' &&
      cnQ.preset !== 'xueqiu_cookie' &&
      Boolean(String(cnQ.baseUrl || '').trim()) &&
      Boolean(String(cnQ.klinePath || '').trim()),
    hasCustomRestGlobal:
      glQ.mode === 'custom' &&
      glQ.preset === 'custom_global' &&
      Boolean(String(glQ.baseUrl || glQ.proxyUrl || '').trim()),
    cryptoAllowed: Boolean(ed.features.crypto),
  };
}

const VALID_REPAIR_SOURCES = new Set(['auto', 'baostock', 'eastmoney', 'tushare', 'yfinance', 'custom_rest', 'crypto']);

function evaluateSingleSourceCapability({
  source,
  market,
  freq,
  startDate,
  providers,
  todayLocal,
}) {
  const src = String(source || '').trim().toLowerCase();
  const mkt = String(market || '').trim().toUpperCase();
  const normFreq = normalizeRepairFreq(freq);

  if (!VALID_REPAIR_SOURCES.has(src)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_SOURCE',
      reason: `不支持的数据源 (${source})，允许值：auto / baostock / eastmoney / tushare / yfinance / custom_rest / crypto`,
    };
  }

  if (src === 'auto') {
    if (mkt === 'CRYPTO') {
      return evaluateSingleSourceCapability({ source: 'crypto', market: mkt, freq: normFreq, startDate, providers, todayLocal });
    }
    if (mkt === 'CN') {
      if (normFreq === '1d') {
        return { ok: true, channels: ['baostock', 'eastmoney'], maxLookbackDays: null };
      }
      if (['5m', '15m', '30m', '60m'].includes(normFreq)) {
        return evaluateSingleSourceCapability({ source: 'baostock', market: mkt, freq: normFreq, startDate, providers, todayLocal });
      }
      return {
        ok: false,
        code: 'UNSUPPORTED_SOURCE_FREQ',
        reason: `自动免费通道 (auto -> baostock/eastmoney) 不支持 ${mkt} ${normFreq} 周期同步，请改用已配置的 custom_rest 源`,
      };
    }
    if (mkt === 'US' || mkt === 'HK') {
      if (normFreq === '1d') {
        return { ok: true, channels: ['yfinance', 'eastmoney'], maxLookbackDays: null };
      }
      if (['5m', '15m', '30m', '60m'].includes(normFreq)) {
        return evaluateSingleSourceCapability({ source: 'yfinance', market: mkt, freq: normFreq, startDate, providers, todayLocal });
      }
      return {
        ok: false,
        code: 'UNSUPPORTED_SOURCE_FREQ',
        reason: `自动免费通道 (auto -> yfinance/eastmoney) 不支持 ${mkt} ${normFreq} 周期同步，请改用已配置的 custom_rest 源`,
      };
    }
    return {
      ok: false,
      code: 'UNSUPPORTED_SOURCE_FREQ',
      reason: `数据源 auto 不支持 ${mkt} ${normFreq}`,
    };
  }

  if (src === 'baostock') {
    if (mkt !== 'CN') {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `BaoStock 仅支持 A 股 (CN)，不支持 ${mkt} 市场` };
    }
    if (!['1d', '5m', '15m', '30m', '60m'].includes(normFreq)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_SOURCE_FREQ',
        reason: `BaoStock 不支持 ${normFreq} 周期（仅支持 1d / 5m / 15m / 30m / 60m，严禁 1m 静默降级为 15m）`,
      };
    }
    const maxLookbackDays = normFreq === '1d' ? null : normFreq === '5m' ? 180 : 365;
    const earliest = maxLookbackDays != null ? shiftIsoDate(todayLocal, -maxLookbackDays) : null;
    if (earliest && startDate && startDate < earliest) {
      return {
        ok: false,
        code: 'WINDOW_EXCEEDED',
        reason: `BaoStock ${normFreq} 历史区间最早仅覆盖至 ${earliest}（近 ${maxLookbackDays} 天）`,
        channels: ['baostock'],
        maxLookbackDays,
        earliestAllowedDate: earliest,
      };
    }
    return { ok: true, channels: ['baostock'], maxLookbackDays };
  }

  if (src === 'eastmoney') {
    if (!['CN', 'US', 'HK'].includes(mkt)) {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `东方财富历史同步不支持 ${mkt} 市场` };
    }
    if (normFreq !== '1d') {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `东方财富历史同步仅支持日线 (1d)，不支持 ${normFreq}` };
    }
    return { ok: true, channels: ['eastmoney'], maxLookbackDays: null };
  }

  if (src === 'tushare') {
    if (!providers.hasTushare) {
      return { ok: false, code: 'SOURCE_NOT_CONFIGURED', reason: '尚未配置有效的 Tushare Pro Token，无法使用 tushare 通道' };
    }
    if (mkt !== 'CN' || normFreq !== '1d') {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `Tushare 历史同步仅支持 A 股日线 (CN 1d)，不支持 ${mkt} ${normFreq}` };
    }
    return { ok: true, channels: ['tushare'], maxLookbackDays: null };
  }

  if (src === 'yfinance') {
    if (mkt !== 'US' && mkt !== 'HK') {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `yfinance 历史同步仅支持港美股 (US/HK)，不支持 ${mkt} 市场` };
    }
    if (!['1d', '5m', '15m', '30m', '60m'].includes(normFreq)) {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `yfinance 不支持 ${normFreq} 周期（仅支持 1d / 5m / 15m / 30m / 60m）` };
    }
    const maxLookbackDays = normFreq === '1d' ? null : normFreq === '60m' ? 730 : 60;
    const earliest = maxLookbackDays != null ? shiftIsoDate(todayLocal, -maxLookbackDays) : null;
    if (earliest && startDate && startDate < earliest) {
      return {
        ok: false,
        code: 'WINDOW_EXCEEDED',
        reason: `yfinance ${normFreq} 历史区间最早仅覆盖至 ${earliest}（近 ${maxLookbackDays} 天）`,
        channels: ['yfinance'],
        maxLookbackDays,
        earliestAllowedDate: earliest,
      };
    }
    return { ok: true, channels: ['yfinance'], maxLookbackDays };
  }

  if (src === 'custom_rest') {
    const hasCustom = mkt === 'CN' ? providers.hasCustomRestCn : providers.hasCustomRestGlobal;
    if (!hasCustom) {
      return { ok: false, code: 'SOURCE_NOT_CONFIGURED', reason: `尚未配置 ${mkt} 市场自定义历史 REST 数据源 (custom_rest)` };
    }
    if (!['CN', 'US', 'HK'].includes(mkt)) {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `自定义历史 REST 暂不支持 ${mkt} 市场` };
    }
    const maxLookbackDays = normFreq === '1d' ? null : normFreq === '1m' ? 365 : 3650;
    const earliest = maxLookbackDays != null ? shiftIsoDate(todayLocal, -maxLookbackDays) : null;
    if (earliest && startDate && startDate < earliest) {
      return {
        ok: false,
        code: 'WINDOW_EXCEEDED',
        reason: `自定义 REST 源 ${normFreq} 历史区间最早覆盖至 ${earliest}（近 ${maxLookbackDays} 天）`,
        channels: ['custom_rest'],
        maxLookbackDays,
        earliestAllowedDate: earliest,
      };
    }
    return { ok: true, channels: ['custom_rest'], maxLookbackDays };
  }

  if (src === 'crypto') {
    if (!providers.cryptoAllowed) {
      return { ok: false, code: 'EDITION_DISABLED', reason: '当前版本未启用加密资产历史同步能力' };
    }
    if (mkt !== 'CRYPTO') {
      return { ok: false, code: 'UNSUPPORTED_SOURCE_FREQ', reason: `加密历史通道仅支持 CRYPTO 市场，不支持 ${mkt}` };
    }
    const maxLookbackDays = normFreq === '1d' ? null : normFreq === '1m' ? 7 : 90;
    const earliest = maxLookbackDays != null ? shiftIsoDate(todayLocal, -maxLookbackDays) : null;
    if (earliest && startDate && startDate < earliest) {
      return {
        ok: false,
        code: 'WINDOW_EXCEEDED',
        reason: `加密历史通道 ${normFreq} 最早覆盖至 ${earliest}（近 ${maxLookbackDays} 天）`,
        channels: ['crypto'],
        maxLookbackDays,
        earliestAllowedDate: earliest,
      };
    }
    return { ok: true, channels: ['crypto'], maxLookbackDays };
  }

  return { ok: false, code: 'UNSUPPORTED_SOURCE', reason: `不支持的数据源 (${source})` };
}

/**
 * 严格校验请求携带的 `dataDir` 与服务端当前工作区权威量化目录是否一致（防跨工作区写隔离缺口）
 */
function assertWorkspaceDataDirMatch(requestedDataDir, authoritativeDataDir) {
  const auth = path.resolve(String(authoritativeDataDir || resolveReadOnlyDataDir()).trim());
  if (requestedDataDir === undefined || requestedDataDir === null || String(requestedDataDir).trim() === '') {
    return auth;
  }
  const reqResolved = path.resolve(String(requestedDataDir).trim());
  const reqCanon = getCanonicalDbPath(reqResolved);
  const authCanon = getCanonicalDbPath(auth);
  if (reqCanon !== authCanon) {
    throw Object.assign(
      new Error('请求指定的写入目录 (dataDir) 与当前工作区量化数据目录不一致，已拒绝跨工作区写入'),
      {
        statusCode: 403,
        code: 'DATA_DIR_WORKSPACE_MISMATCH',
        blocked: true,
        expectedDataDir: auth,
        requestedDataDir: reqResolved,
      }
    );
  }
  return auth;
}

/**
 * 数据源能力门控矩阵：
 * - 当 `calendar_uncertain`（或目标日期落入未发布交易日历年份）时硬阻断盲补；
 * - 当请求周期/历史窗口超出当前已接数据源真实能力时硬阻断并给出明确中文原因；
 * - 若显式指定 `source`，对最终选定的 `(source, market, freq, startDate..endDate)` 联合硬校验；
 * - 明确列出将调用的数据通道（channel / channelLabels）。
 */
function evaluateRepairCapability({
  market = 'CN',
  freq = '1d',
  source = '',
  startDate = '',
  endDate = '',
  coverageStatus = null,
  configuredProviders = null,
  now = new Date(),
  replayActive = false,
} = {}) {
  const mkt = String(market || '').trim().toUpperCase() || 'CN';
  const normFreq = normalizeRepairFreq(freq);
  const providers = resolveConfiguredProviders(configuredProviders);
  const refNow = now instanceof Date ? now : new Date(now);
  const todayLocal =
    mkt === 'CRYPTO'
      ? refNow.toISOString().slice(0, 10)
      : getLocalClockParts(refNow, PUBLISHED_CALENDAR_MARKETS.has(mkt) ? mkt : 'Asia/Shanghai').dateStr;

  const deny = (code, reason, extra = {}) => ({
    supported: false,
    blocked: true,
    code,
    reason,
    blockedReason: reason,
    calendarUncertain: code === 'CALENDAR_UNCERTAIN',
    freq: normFreq,
    recommendedSource: null,
    channel: null,
    providerLabel: null,
    channels: [],
    channelLabels: [],
    maxLookbackDays: null,
    maxWindowDays: null,
    earliestAllowedDate: null,
    earliestSupportedDate: null,
    ...extra,
  });

  if (replayActive) {
    return deny('REPLAY_ACTION_BLOCKED', '历史回放模式下禁止发起定点补数任务');
  }

  if (!VALID_REPAIR_FREQS.has(normFreq)) {
    return deny('UNSUPPORTED_FREQ', `不支持的补数周期 (${freq})，允许值：1d / 60m / 30m / 15m / 5m / 1m`);
  }

  const sDate = startDate ? String(startDate).trim().slice(0, 10) : '';
  const eDate = endDate ? String(endDate).trim().slice(0, 10) : '';
  if (sDate && !isValidIsoDate(sDate)) {
    return deny('INVALID_DATE_RANGE', `开始日期格式无效 (${startDate})，应为 YYYY-MM-DD`);
  }
  if (eDate && !isValidIsoDate(eDate)) {
    return deny('INVALID_DATE_RANGE', `结束日期格式无效 (${endDate})，应为 YYYY-MM-DD`);
  }
  if (sDate && eDate && sDate > eDate) {
    return deny('INVALID_DATE_RANGE', `开始日期 (${sDate}) 晚于结束日期 (${eDate})`);
  }

  // 1. 交易日历不确定硬阻断（显式 calendar_uncertain / 无内置日历市场 / 超出已发布日历上限的未来年份）
  if (coverageStatus === 'calendar_uncertain') {
    return deny('CALENDAR_UNCERTAIN', '交易日历待核或尚未发布，暂不自动补数');
  }
  if (PUBLISHED_CALENDAR_MARKETS.has(mkt)) {
    const pubYears = getPublishedCalendarYears(mkt);
    const maxPubYear = pubYears.length > 0 ? pubYears[pubYears.length - 1] : 0;
    const nowSession = evaluateMarketSession({ market: mkt, now: refNow });
    if (nowSession.status === 'unknown_calendar') {
      return deny('CALENDAR_UNCERTAIN', `${mkt} 市场当前年份交易日历尚未发布（日历待核），暂不自动补数`);
    }
    for (const d of [sDate, eDate].filter(Boolean)) {
      const yr = Number(d.slice(0, 4));
      if (maxPubYear > 0 && yr > maxPubYear) {
        return deny(
          'CALENDAR_UNCERTAIN',
          `${mkt} 市场 ${yr} 年交易日历尚未发布（日历待核），暂不自动补数`
        );
      }
    }
  } else if (mkt !== 'CRYPTO') {
    // 非 CN/HK/US 且非 24/7 加密的市场尚无内置法定节假日日历
    return deny(
      'CALENDAR_UNCERTAIN',
      `${mkt} 市场交易日历待核（内置法定日历仅覆盖 CN / HK / US），暂不自动补数`
    );
  }

  // 2. 版本权益检查（CRYPTO）
  if (mkt === 'CRYPTO' && !providers.cryptoAllowed) {
    return deny('EDITION_DISABLED', '当前版本未启用加密资产历史同步能力');
  }

  // 3. 通道与历史窗口矩阵
  let channels = [];
  let recommendedSource = 'auto';
  let maxLookbackDays = null;

  if (mkt === 'CN') {
    if (normFreq === '1d') {
      channels = ['baostock', 'eastmoney'];
      if (providers.hasTushare) channels.push('tushare');
      if (providers.hasCustomRestCn) channels.push('custom_rest');
      recommendedSource = providers.hasTushare ? 'tushare' : 'auto';
      maxLookbackDays = null;
    } else if (normFreq === '1m') {
      if (providers.hasCustomRestCn) {
        channels = ['custom_rest'];
        recommendedSource = 'custom_rest';
        maxLookbackDays = 365;
      } else {
        return deny(
          'UNSUPPORTED_FREQ',
          '当前已接源不支持 A 股 1 分钟历史区间同步，请配置自定义历史 REST 源或离线导入 CSV/Parquet'
        );
      }
    } else if (normFreq === '5m') {
      channels = ['baostock'];
      if (providers.hasCustomRestCn) {
        channels.push('custom_rest');
        recommendedSource = 'custom_rest';
        maxLookbackDays = 3650;
      } else {
        recommendedSource = 'baostock';
        maxLookbackDays = 180;
      }
    } else {
      // 15m / 30m / 60m
      channels = ['baostock'];
      if (providers.hasCustomRestCn) {
        channels.push('custom_rest');
        recommendedSource = 'custom_rest';
        maxLookbackDays = 3650;
      } else {
        recommendedSource = 'baostock';
        maxLookbackDays = 365;
      }
    }
  } else if (mkt === 'US' || mkt === 'HK') {
    if (normFreq === '1d') {
      channels = ['yfinance', 'eastmoney'];
      if (providers.hasCustomRestGlobal) channels.push('custom_rest');
      recommendedSource = 'auto';
      maxLookbackDays = null;
    } else if (normFreq === '1m') {
      if (providers.hasCustomRestGlobal) {
        channels = ['custom_rest'];
        recommendedSource = 'custom_rest';
        maxLookbackDays = 365;
      } else {
        return deny(
          'UNSUPPORTED_FREQ',
          `当前已接源不支持 ${mkt} 市场 1 分钟历史区间同步，请配置自定义全球历史源或离线导入`
        );
      }
    } else if (normFreq === '60m') {
      channels = ['yfinance'];
      if (providers.hasCustomRestGlobal) {
        channels.push('custom_rest');
        recommendedSource = 'custom_rest';
        maxLookbackDays = 3650;
      } else {
        recommendedSource = 'yfinance';
        maxLookbackDays = 730;
      }
    } else {
      // 5m / 15m / 30m
      channels = ['yfinance'];
      if (providers.hasCustomRestGlobal) {
        channels.push('custom_rest');
        recommendedSource = 'custom_rest';
        maxLookbackDays = 3650;
      } else {
        recommendedSource = 'yfinance';
        maxLookbackDays = 60;
      }
    }
  } else if (mkt === 'CRYPTO') {
    channels = ['crypto'];
    recommendedSource = 'auto';
    if (normFreq === '1d') maxLookbackDays = null;
    else if (normFreq === '1m') maxLookbackDays = 7;
    else maxLookbackDays = 90;
  }

  const earliestAllowedDate =
    maxLookbackDays != null ? shiftIsoDate(todayLocal, -maxLookbackDays) : null;

  if (earliestAllowedDate && sDate && sDate < earliestAllowedDate) {
    const labels = channels.map((c) => CHANNEL_LABELS[c] || c);
    return deny(
      'WINDOW_EXCEEDED',
      `当前已接源不支持该历史分钟区间（${mkt} ${normFreq} 最早仅覆盖至 ${earliestAllowedDate}，即近 ${maxLookbackDays} 天）`,
      {
        channel: channels.join(' / ') || null,
        providerLabel: labels.join(' / ') || null,
        channels,
        channelLabels: labels,
        maxLookbackDays,
        maxWindowDays: maxLookbackDays,
        earliestAllowedDate,
        earliestSupportedDate: earliestAllowedDate,
      }
    );
  }

  // 4. 若指定了具体 source（或最终选定源），联合校验 (source, market, freq, window)
  const requestedSource = String(source || '').trim().toLowerCase();
  let effectiveChannels = channels;
  let effectiveRecommendedSource = recommendedSource;
  let effectiveMaxLookbackDays = maxLookbackDays;
  let effectiveEarliestAllowedDate = earliestAllowedDate;

  if (requestedSource) {
    const srcCheck = evaluateSingleSourceCapability({
      source: requestedSource,
      market: mkt,
      freq: normFreq,
      startDate: sDate,
      providers,
      todayLocal,
    });
    if (!srcCheck.ok) {
      const chList = Array.isArray(srcCheck.channels) ? srcCheck.channels : [];
      const chLabels = chList.map((c) => CHANNEL_LABELS[c] || c);
      return deny(srcCheck.code, srcCheck.reason, {
        channel: chList.join(' / ') || null,
        providerLabel: chLabels.join(' / ') || null,
        channels: chList,
        channelLabels: chLabels,
        maxLookbackDays: srcCheck.maxLookbackDays ?? null,
        maxWindowDays: srcCheck.maxLookbackDays ?? null,
        earliestAllowedDate: srcCheck.earliestAllowedDate ?? null,
        earliestSupportedDate: srcCheck.earliestAllowedDate ?? null,
      });
    }
    effectiveChannels = srcCheck.channels;
    effectiveRecommendedSource = requestedSource;
    effectiveMaxLookbackDays = srcCheck.maxLookbackDays ?? null;
    effectiveEarliestAllowedDate =
      effectiveMaxLookbackDays != null ? shiftIsoDate(todayLocal, -effectiveMaxLookbackDays) : null;
  }

  const labels = effectiveChannels.map((c) => CHANNEL_LABELS[c] || c);
  return {
    supported: true,
    blocked: false,
    code: null,
    reason: null,
    blockedReason: null,
    calendarUncertain: false,
    freq: normFreq,
    recommendedSource: effectiveRecommendedSource,
    channel: effectiveChannels.join(' / ') || null,
    providerLabel: labels.join(' / ') || null,
    channels: effectiveChannels,
    channelLabels: labels,
    maxLookbackDays: effectiveMaxLookbackDays,
    maxWindowDays: effectiveMaxLookbackDays,
    earliestAllowedDate: effectiveEarliestAllowedDate,
    earliestSupportedDate: effectiveEarliestAllowedDate,
  };
}

function resolveReadOnlyDataDir(overrideDataDir = null) {
  if (overrideDataDir && String(overrideDataDir).trim()) {
    return path.resolve(String(overrideDataDir).trim());
  }
  try {
    const bridge = require('./quant-bridge.cjs');
    if (typeof bridge.getDataDirReadOnly === 'function') {
      return bridge.getDataDirReadOnly();
    }
  } catch {
    // fallback below
  }
  return resolveStateSubDirNoCreate('quant_data');
}

function resolveReadOnlyMarketDbPath(dataDir) {
  return path.join(path.resolve(dataDir), 'duckdb', 'market.duckdb');
}

function resolvePythonBinSafe(overridePythonPath = '') {
  const explicit = String(overridePythonPath || process.env.SRW_PYTHON_BIN || '').trim();
  if (explicit) return explicit;
  try {
    const bridge = require('./quant-bridge.cjs');
    if (typeof bridge.resolvePythonExecutable === 'function') {
      const res = bridge.resolvePythonExecutable();
      if (res && res.found && res.executable) return res.executable;
    }
  } catch {
    // fallback
  }
  const isWin = process.platform === 'win32';
  const legacyVenv = path.join(ENGINE_ROOT, '.venv', ...(isWin ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  if (fs.existsSync(legacyVenv)) return legacyVenv;
  return isWin ? 'python' : 'python3';
}

const PY_QUERY_SYNC_LOG = `
import json, sys
from quant_engine.storage.calendar import session_windows
from quant_engine.storage.download_coverage import VALID_DAILY_OHLC, minute_session_complete
from quant_engine.storage.duckdb_store import DuckDBStore

payload = json.loads(sys.stdin.read() or "{}")
data_dir = payload.get("dataDir") or ""
symbols = [str(s) for s in (payload.get("symbols") or []) if s]
freq = str(payload.get("freq") or "").strip()

with DuckDBStore(data_dir, read_only=True) as store:
    if store.missing or store.conn is None:
        print(json.dumps({"ok": True, "exists": False, "rows": []}, ensure_ascii=False))
        raise SystemExit(0)
    clauses = []
    params = []
    if symbols:
        ph = ",".join(["?"] * len(symbols))
        clauses.append(f"symbol IN ({ph})")
        params.extend(symbols)
    if freq:
        clauses.append("freq = ?")
        params.append(freq)
    where_sql = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    sql = f"SELECT symbol, freq, market, min_date, max_date, row_count, source, updated_at FROM sync_log{where_sql}"
    try:
        cur = store.conn.execute(sql, params)
        rows = [
            {
                "symbol": r[0],
                "freq": r[1],
                "market": r[2],
                "minDate": str(r[3])[:10] if r[3] is not None else None,
                "maxDate": str(r[4])[:10] if r[4] is not None else None,
                "rowCount": int(r[5] or 0),
                "source": r[6],
                "updatedAt": str(r[7]) if r[7] is not None else None,
            }
            for r in cur.fetchall()
        ]
        matched_syms = sorted({r["symbol"] for r in rows if r.get("symbol")})
        if matched_syms:
            ph2 = ",".join(["?"] * len(matched_syms))
            dates_by_sym = {}
            final_minutes = {}
            incomplete_days = {}
            if not freq or freq == "1d":
                bcur = store.conn.execute(
                    f"SELECT symbol, CAST(trade_date AS VARCHAR) AS d FROM bars_daily WHERE symbol IN ({ph2}) "
                    f"AND {VALID_DAILY_OHLC} ORDER BY symbol, trade_date",
                    matched_syms,
                )
                for sym_b, dt_b in bcur.fetchall():
                    dates_by_sym.setdefault(sym_b, []).append(str(dt_b)[:10])
            else:
                bcur = store.conn.execute(
                    f"""SELECT b.symbol, b.market, CAST(b.bar_time AS DATE) AS d, CAST(s.max_date AS DATE),
                               list(hour(b.bar_time)*60 + minute(b.bar_time))
                               FILTER (WHERE second(b.bar_time)=0)
                        FROM bars_minute b JOIN sync_log s USING(symbol, market, freq)
                        WHERE b.symbol IN ({ph2}) AND b.freq=? AND isfinite(b.open) AND isfinite(b.close)
                          AND CAST(b.bar_time AS DATE) BETWEEN CAST(s.max_date AS DATE)-400 AND CAST(s.max_date AS DATE)
                          AND isfinite(b.low) AND isfinite(b.high) AND b.low > 0
                          AND b.low <= least(b.open,b.close) AND b.high >= greatest(b.open,b.close)
                        GROUP BY ALL ORDER BY b.symbol, d""",
                    [*matched_syms, freq],
                )
                step = int(freq.removesuffix("m"))
                while batch := bcur.fetchmany(256):
                    for sym_b, market, day, last_day, minutes in batch:
                        d_str = day.isoformat()
                        dates_by_sym.setdefault(sym_b, []).append(d_str)
                        if day == last_day:
                            final_minutes[sym_b] = minutes or []
                        elif market in {"CN", "HK", "US", "CRYPTO"}:
                            periods = [(0, 1440)] if market == "CRYPTO" else session_windows(market, day)
                            if not minute_session_complete(minutes or [], periods, step):
                                incomplete_days.setdefault(sym_b, []).append(d_str)
            for row in rows:
                sym_r = row["symbol"]
                dlist = dates_by_sym.get(sym_r)
                row["barDates"] = (dlist or [])[-420:]
                if freq and freq != "1d" and row.get("maxDate"):
                    row["incompleteMinuteDates"] = incomplete_days.get(sym_r, [])
                    row["maxDateBarMinutes"] = final_minutes.get(sym_r, [])
                    row["maxDateBarCount"] = len(row["maxDateBarMinutes"])
    except Exception as exc:
        print(json.dumps({"ok": False, "exists": True, "error": str(exc), "rows": []}, ensure_ascii=False))
        raise SystemExit(1)

print(json.dumps({"ok": True, "exists": True, "rows": rows}, ensure_ascii=False))
`.trim();

/**
 * 单次只读批量查询 DuckDB `sync_log`（绝不建目录、绝不建库、走契约 2 跨进程读锁）
 */
async function querySyncLogBatchReadOnly({
  dataDir,
  symbols = [],
  freq = '1d',
  pythonPath = '',
  lockRoot = '',
  timeoutMs = 12000,
  closeGraceMs = 3000,
  spawnImpl = null,
} = {}) {
  const resolvedDir = resolveReadOnlyDataDir(dataDir);
  const dbPath = resolveReadOnlyMarketDbPath(resolvedDir);
  if (typeof spawnImpl !== 'function' && !fs.existsSync(dbPath)) {
    return { ok: true, exists: false, rows: [], dbPath, dataDir: resolvedDir };
  }

  const pythonExe = resolvePythonBinSafe(pythonPath);
  const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  const effCloseGraceMs = Math.max(200, Math.min(10000, Number(closeGraceMs) || 3000));
  const payloadStr = JSON.stringify({
    dataDir: resolvedDir,
    symbols: Array.isArray(symbols) ? symbols : [],
    freq: freq || '',
  });

  return withDbHandoffLock(
    [dbPath],
    { mode: 'read', owner: 'watchlist_local_coverage', timeoutMs, lockRoot },
    async ({ handoffEnv }) => {
      const ed = getEditionInfo();
      const env = {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONDONTWRITEBYTECODE: '1',
        SRW_EDITION: ed.edition,
        PYTHONPATH: process.env.PYTHONPATH
          ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}`
          : ENGINE_ROOT,
        ...handoffEnv,
      };
      // Route through unified multi-slot warm daemon `sync-log` op first
      if (!pythonPath && typeof spawnImpl !== 'function') {
        try {
          const { trySendWarmRequest } = require('./quant-worker-client.cjs');
          const warmFrame = await trySendWarmRequest(
            'sync-log',
            {
              dataDir: resolvedDir,
              symbols: Array.isArray(symbols) ? symbols : [],
              freq: freq || '',
              ...(handoffEnv && Object.keys(handoffEnv).length > 0 ? { env: handoffEnv } : {}),
            },
            { executable: pythonExe, cwd: ENGINE_ROOT, env, timeoutMs }
          );
          if (warmFrame?.data && warmFrame.data.ok !== false) {
            return {
              ok: true,
              exists: warmFrame.data.exists !== false,
              rows: Array.isArray(warmFrame.data.rows) ? warmFrame.data.rows : [],
              dbPath,
              dataDir: resolvedDir,
              error: warmFrame.data.error || null,
            };
          }
        } catch {
          // fall through to one-shot Python
        }
      }

      return new Promise((resolve) => {
        let settled = false;
        let closed = false;
        let timedOut = false;
        let timer = null;
        let closeGraceTimer = null;
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (closeGraceTimer) {
            clearTimeout(closeGraceTimer);
            closeGraceTimer = null;
          }
          resolve(val);
        };
        const timeoutPayload = {
          ok: false,
          exists: true,
          rows: [],
          dbPath,
          dataDir: resolvedDir,
          error: '查询本地覆盖超时',
        };
        try {
          const child = spawnFn(pythonExe, ['-B', '-c', PY_QUERY_SYNC_LOG], {
            cwd: ENGINE_ROOT,
            env,
            windowsHide: true,
            detached: !IS_WIN,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          registerCoverageChild(child, { grouped: !IS_WIN });
          let stdout = '';
          let stderr = '';
          timer = setTimeout(() => {
            timedOut = true;
            killCoverageChildTree(child.pid, { grouped: !IS_WIN });
            if (closed || child.exitCode !== null) {
              done(timeoutPayload);
              return;
            }
            // Wait for child.once('close') (with brief safety cap) so OS DuckDB handles release before unlocking
            closeGraceTimer = setTimeout(() => done(timeoutPayload), effCloseGraceMs);
            closeGraceTimer.unref?.();
          }, timeoutMs);
          timer.unref?.();

          child.stdout?.setEncoding?.('utf8');
          child.stderr?.setEncoding?.('utf8');
          child.stdout?.on('data', (d) => {
            stdout += typeof d === 'string' ? d : d.toString('utf8');
          });
          child.stderr?.on('data', (d) => {
            stderr = (stderr + (typeof d === 'string' ? d : d.toString('utf8'))).slice(-16384);
          });
          child.on('error', (err) => {
            closed = true;
            done(
              timedOut
                ? timeoutPayload
                : {
                    ok: false,
                    exists: true,
                    rows: [],
                    dbPath,
                    dataDir: resolvedDir,
                    error: err?.message || String(err),
                  }
            );
          });
          child.once('close', (code) => {
            closed = true;
            if (timedOut) {
              return done(timeoutPayload);
            }
            const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
            try {
              const parsed = JSON.parse(lastLine);
              done({
                ok: code === 0 && parsed.ok !== false,
                exists: parsed.exists !== false,
                rows: Array.isArray(parsed.rows) ? parsed.rows : [],
                dbPath,
                dataDir: resolvedDir,
                error: parsed.error || (code !== 0 ? stderr.trim() || `exit ${code}` : null),
              });
            } catch {
              done({
                ok: false,
                exists: true,
                rows: [],
                dbPath,
                dataDir: resolvedDir,
                error: (stderr || lastLine || `Python exit ${code}`).slice(0, 400),
              });
            }
          });
          child.stdin?.on('error', () => {
            // ignore EPIPE if child exits or is killed before stdin finishes flushing
          });
          child.stdin?.end(payloadStr, 'utf8');
        } catch (err) {
          done({
            ok: false,
            exists: true,
            rows: [],
            dbPath,
            dataDir: resolvedDir,
            error: err?.message || String(err),
          });
        }
      });
    }
  );
}

function makeCacheKey(canonicalDbPath, symbol, freq) {
  return `${canonicalDbPath}|${symbol}|${freq}`;
}

/**
 * 精准失效本地覆盖 60s 内存缓存
 */
function invalidateLocalCoverageCache({ symbols = null, dataDir = null, freq = null, all = false } = {}) {
  if (all || (!symbols && !dataDir && !freq)) {
    coverageCache.clear();
    return;
  }
  const dbFilter = dataDir ? getCanonicalDbPath(resolveReadOnlyMarketDbPath(dataDir)) : null;
  const symSet = Array.isArray(symbols) && symbols.length > 0
    ? new Set(symbols.map((s) => normalizeWatchlistSymbol(s).symbol || String(s).trim().toUpperCase()))
    : null;
  const freqFilter = freq ? String(freq).trim().toLowerCase() : null;

  for (const key of Array.from(coverageCache.keys())) {
    const [kDb, kSym, kFreq] = key.split('|');
    if (dbFilter && kDb !== dbFilter) continue;
    if (symSet && !symSet.has(kSym)) continue;
    if (freqFilter && kFreq !== freqFilter) continue;
    coverageCache.delete(key);
  }
}

// 自动订阅 DuckDB 写队列完成事件：补数或全量同步完成后立即精准失效受影响标的缓存
onDuckWriteComplete((evt) => {
  if (!evt) return;
  const dbPath = Array.isArray(evt.canonicalPaths) && evt.canonicalPaths.length > 0 ? evt.canonicalPaths[0] : null;
  const symbols = Array.isArray(evt.symbols) && evt.symbols.length > 0 ? evt.symbols : null;
  if (!dbPath && !symbols) {
    invalidateLocalCoverageCache({ all: true });
    return;
  }
  for (const key of Array.from(coverageCache.keys())) {
    const [kDb, kSym, kFreq] = key.split('|');
    if (dbPath && kDb !== dbPath) continue;
    if (symbols) {
      const symSet = new Set(symbols.map((s) => normalizeWatchlistSymbol(s).symbol || String(s).trim().toUpperCase()));
      if (!symSet.has(kSym)) continue;
    }
    if (evt.freq && kFreq !== String(evt.freq).toLowerCase()) continue;
    coverageCache.delete(key);
  }
});

function computeExpectedEndAndCalendar(market, now = new Date(), freq = '1d') {
  const mkt = String(market || '').trim().toUpperCase();
  if (mkt === 'CRYPTO') {
    const todayUtc = now.toISOString().slice(0, 10);
    return {
      calendarStatus: 'calendar_24x7',
      calendarReason: null,
      expectedEndDate: freq !== '1d' && now.getUTCHours()*60 + now.getUTCMinutes() >= parseInt(freq, 10)
        ? todayUtc : shiftIsoDate(todayUtc, -1),
      todayDate: todayUtc,
    };
  }
  if (!PUBLISHED_CALENDAR_MARKETS.has(mkt)) {
    return {
      calendarStatus: 'unknown_calendar',
      calendarReason: `${mkt} 市场内置法定交易日历缺失（日历待核）`,
      expectedEndDate: null,
      todayDate: getLocalClockParts(now, 'Asia/Shanghai').dateStr,
    };
  }
  const session = evaluateMarketSession({ market: mkt, now });
  if (session.status === 'unknown_calendar') {
    return {
      calendarStatus: 'unknown_calendar',
      calendarReason: `${mkt} 市场 ${session.localDate.slice(0, 4)} 年交易日历尚未发布（日历待核）`,
      expectedEndDate: null,
      todayDate: session.localDate,
    };
  }
  const hasClosedBar = freq !== '1d' && session.minutesOfDay >= MARKET_SESSIONS[mkt].openMin + parseInt(freq, 10);
  if (session.isTradingDay && (session.phase === 'after_close' || hasClosedBar)) {
    return {
      calendarStatus: 'published',
      calendarReason: null,
      expectedEndDate: session.localDate,
      todayDate: session.localDate,
    };
  }
  const prev = getPreviousTradingDay({ market: mkt, date: session.localDate });
  if (!prev.ok || prev.status === 'unknown_calendar' || !prev.date) {
    return {
      calendarStatus: 'unknown_calendar',
      calendarReason: `${mkt} 市场前序交易日历待核`,
      expectedEndDate: null,
      todayDate: session.localDate,
    };
  }
  return {
    calendarStatus: 'published',
    calendarReason: null,
    expectedEndDate: prev.date,
    todayDate: session.localDate,
  };
}

function collectMissingTradingDaysAfter(market, maxDate, expectedEndDate) {
  if (!isValidIsoDate(maxDate) || !isValidIsoDate(expectedEndDate) || maxDate >= expectedEndDate) {
    return { uncertain: false, days: [] };
  }
  const span = diffCalendarDays(maxDate, expectedEndDate);
  // Protect against pathological multi-decade scans (cap detailed scan at 400 days)
  const scanStart = span > 400 ? shiftIsoDate(expectedEndDate, -400) : shiftIsoDate(maxDate, 1);
  const days = [];
  let cursor = scanStart;
  while (cursor <= expectedEndDate) {
    if (market === 'CRYPTO') {
      days.push(cursor);
    } else {
      const info = isMarketTradingDay({ market, date: cursor });
      if (info.status === 'unknown_calendar') {
        return { uncertain: true, days: [] };
      }
      if (info.isTradingDay) {
        days.push(cursor);
      }
    }
    cursor = shiftIsoDate(cursor, 1);
  }
  return { uncertain: false, days };
}

function finalSessionIncomplete(market, freq, row, now) {
  const day = row.maxDate;
  const step = Number.parseInt(freq, 10);
  const clock = getLocalClockParts(now, market === 'CRYPTO' ? 'UTC' : market);
  const cutoff = day === clock.dateStr ? clock.minutesOfDay : day < clock.dateStr ? 1440 : 0;
  const sessions = market === 'CRYPTO' ? [[0, 1440]]
    : MARKET_SESSIONS[market][isMarketTradingDay({market, date:day}).isHalfDay ? 'half' : 'full'];
  const minutes = Array.isArray(row.maxDateBarMinutes) ? new Set(row.maxDateBarMinutes) : null;
  let completeByStart = true, completeByEnd = true, expected = 0;
  for (const [open, close] of sessions) {
    for (let start = open; start < close; start += step) {
      const end = Math.min(start + step, close);
      if (end > cutoff) break;
      expected++;
      if (minutes) {
        completeByStart &&= minutes.has(start);
        completeByEnd &&= minutes.has(end);
      }
    }
  }
  return Number(row.maxDateBarCount) < expected || (!completeByStart && !completeByEnd);
}

function collectInternalMissingTradingDays(market, minDate, maxDate, barDates, incompleteMinuteDates) {
  if (!Array.isArray(barDates)) {
    return { verified: false, uncertain: false, days: [] };
  }
  const cleanDates = barDates
    .map((d) => String(d || '').trim().slice(0, 10))
    .filter((d) => isValidIsoDate(d))
    .sort();
  if (!cleanDates.length && !(isValidIsoDate(minDate) && isValidIsoDate(maxDate))) {
    return { verified: false, uncertain: false, days: [] };
  }
  const effectiveMax = isValidIsoDate(maxDate) ? maxDate : cleanDates[cleanDates.length - 1];
  const rawMin = isValidIsoDate(minDate) ? minDate : cleanDates[0];
  const windowFloor = shiftIsoDate(effectiveMax, -400);
  const scanStart = rawMin < windowFloor ? windowFloor : rawMin;
  if (scanStart > effectiveMax) {
    return { verified: true, uncertain: false, days: [] };
  }
  const haveSet = new Set(cleanDates);
  for (const day of incompleteMinuteDates || []) haveSet.delete(day);
  const missing = [];
  let cursor = scanStart;
  while (cursor <= effectiveMax) {
    if (market === 'CRYPTO') {
      if (!haveSet.has(cursor)) missing.push(cursor);
    } else {
      const info = isMarketTradingDay({ market, date: cursor });
      if (info.status === 'unknown_calendar') {
        return { verified: false, uncertain: true, days: [] };
      }
      if (info.isTradingDay && !haveSet.has(cursor)) {
        missing.push(cursor);
      }
    }
    cursor = shiftIsoDate(cursor, 1);
  }
  return { verified: true, uncertain: false, days: missing };
}

function normalizeScopePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  let resolved = path.resolve(s);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync(resolved);
  } catch {
    // fallback to path.resolve
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function extractWorkspaceHashFromDedupeKey(dedupeKey) {
  const m = /^repair:([a-f0-9]{8,32}):/i.exec(String(dedupeKey || '').trim());
  return m ? m[1].toLowerCase() : '';
}

function findActiveRepairJobForSymbol(symbol, freq, activeJobsList, scope = null) {
  const targetSym = normalizeWatchlistSymbol(symbol).symbol || String(symbol || '').trim().toUpperCase();
  const targetFreq = String(freq || '1d').trim().toLowerCase();
  const scopeWsRoot = normalizeScopePath(scope?.workspaceRoot || '');
  const scopeDataDir = normalizeScopePath(scope?.dataDir || '');
  const scopeWsHash = String(scope?.workspaceHash || '').trim().toLowerCase();

  for (const job of activeJobsList) {
    if (!job || (job.status !== 'running' && job.status !== 'queued')) continue;
    if (job.kind !== 'quant_sync' && job.kind !== 'quant_repair') continue;
    const jobFreq = String(job.meta?.freq || '1d').trim().toLowerCase();
    if (jobFreq !== targetFreq) continue;

    // Codex P2-2: 强制按工作区 / 规范 dataDir / workspaceHash 隔离匹配在途任务
    const jobDataDir = normalizeScopePath(job.meta?.dataDir || job.retryPayload?.dataDir || '');
    const jobWsRoot = normalizeScopePath(
      job.meta?.workspaceRoot ||
        job.meta?.workspaceId ||
        job.retryPayload?.workspaceRoot ||
        job.retryPayload?.workspaceId ||
        ''
    );
    const jobWsHash = String(
      job.meta?.workspaceHash ||
        job.retryPayload?.workspaceHash ||
        extractWorkspaceHashFromDedupeKey(job.dedupeKey || job.meta?.dedupeKey) ||
        ''
    )
      .trim()
      .toLowerCase();

    if (scopeDataDir && jobDataDir && jobDataDir !== scopeDataDir) continue;
    if (scopeWsRoot && jobWsRoot && jobWsRoot !== scopeWsRoot) continue;
    if (scopeWsHash && jobWsHash && jobWsHash !== scopeWsHash) continue;
    if ((scopeDataDir || scopeWsRoot || scopeWsHash) && !jobDataDir && !jobWsRoot && !jobWsHash) continue;

    const jobSyms = Array.isArray(job.meta?.symbols)
      ? job.meta.symbols
      : job.meta?.symbol
      ? [job.meta.symbol]
      : [];
    const matched = jobSyms.some((s) => {
      const norm = normalizeWatchlistSymbol(s).symbol || String(s).trim().toUpperCase();
      return norm === targetSym;
    });
    if (matched) return job;
  }
  return null;
}

/**
 * 批量获取自选标的本地 DuckDB 覆盖状态与能力门控结果
 */
async function getWatchlistLocalCoverage({
  secids = [],
  freq = '1d',
  forceRefresh = false,
  dataDir = null,
  workspaceRoot = '',
  pythonPath = '',
  lockRoot = '',
  configuredProviders = null,
  replayActive = false,
  asOfDate = null,
  now = new Date(),
  querySyncLogFn = null,
  activeJobsFn = null,
} = {}) {
  const refNow = now instanceof Date ? now : new Date(now);
  const nowMs = refNow.getTime();
  const candFreq = normalizeRepairFreq(freq);
  const normFreq = VALID_REPAIR_FREQS.has(candFreq) ? candFreq : '1d';
  const resolvedDir = resolveReadOnlyDataDir(dataDir);
  const dbPath = resolveReadOnlyMarketDbPath(resolvedDir);
  const canonicalDb = getCanonicalDbPath(dbPath);

  const normalizedInputs = [];
  const seenSecid = new Set();
  for (const raw of Array.isArray(secids) ? secids : []) {
    const clean = String(raw || '').trim();
    if (!clean || seenSecid.has(clean)) continue;
    seenSecid.add(clean);
    const norm = normalizeWatchlistSymbol(clean);
    if (!norm.symbol) continue;
    normalizedInputs.push({ rawSecid: clean, ...norm });
  }

  // Codex P2-2：历史回放态严禁读取/泄露当前 DuckDB 未来 maxDate、行数或在途写队列任务状态
  const cutoffStr =
    typeof asOfDate === 'string' && asOfDate.trim() !== ''
      ? asOfDate.trim().replace(/\//g, '-').slice(0, 10)
      : null;
  if (replayActive === true) {
    const fetchedAtIso = new Date().toISOString();
    const mutedItems = [];
    const mutedBySecid = {};
    for (const entry of normalizedInputs) {
      const capability = evaluateRepairCapability({
        market: entry.market,
        freq: normFreq,
        configuredProviders,
        now: refNow,
        replayActive: true,
      });
      const capabilitiesByFreq = {};
      for (const fKey of ['1d', '60m', '30m', '15m', '5m', '1m']) {
        const cap = { ...capability, freq: fKey };
        capabilitiesByFreq[fKey] = cap;
        if (fKey === '1d') capabilitiesByFreq.day = cap;
      }
      const item = {
        secid: entry.rawSecid,
        symbol: entry.symbol,
        market: entry.market,
        freq: normFreq,
        status: 'not_synced',
        statusLabel: '回放态已静默',
        mutedByReplay: true,
        minDate: null,
        maxDate: null,
        rowCount: 0,
        source: null,
        updatedAt: null,
        expectedEndDate: null,
        missingStart: null,
        missingEnd: null,
        gapDays: null,
        calendarUncertain: false,
        calendarStatus: 'replay_muted',
        calendarReason: cutoffStr
          ? `历史回放态（截至 ${cutoffStr}）已静默当前本地仓覆盖与写队列状态`
          : '历史回放态已静默当前本地仓覆盖与写队列状态',
        activeJobId: null,
        activeJobStatus: null,
        dedupeKey: null,
        queuePosition: null,
        suggestedStart: null,
        suggestedEnd: null,
        capability,
        capabilitiesByFreq,
        checkedAt: fetchedAtIso,
      };
      mutedItems.push(item);
      mutedBySecid[entry.rawSecid] = item;
    }
    return {
      ok: true,
      fetchedAt: fetchedAtIso,
      checkedAt: fetchedAtIso,
      freq: normFreq,
      dbExists: false,
      cacheHit: false,
      cached: false,
      replayMode: true,
      replayMuted: true,
      asOfDate: cutoffStr,
      queueStatus: {
        busy: false,
        activeCount: 0,
        queuedCount: 0,
        externalLockOwner: null,
        queues: [],
        mutedByReplay: true,
      },
      items: mutedItems,
      list: mutedItems,
      bySecid: mutedBySecid,
    };
  }

  // Check 60s cache
  const uncachedSymbols = [];
  const cachedBySymbol = new Map();
  let allFromCache = normalizedInputs.length > 0 && !forceRefresh;
  let dbExists = null;

  for (const entry of normalizedInputs) {
    const key = makeCacheKey(canonicalDb, entry.symbol, normFreq);
    const hit = !forceRefresh ? coverageCache.get(key) : null;
    if (hit && nowMs - hit.cachedAtMs < COVERAGE_CACHE_TTL_MS) {
      cachedBySymbol.set(entry.symbol, hit.row);
      if (dbExists === null) dbExists = hit.dbExists;
    } else {
      allFromCache = false;
      uncachedSymbols.push(entry.symbol);
    }
  }

  let queryError = null;
  if (uncachedSymbols.length > 0) {
    const uniqueMissing = Array.from(new Set(uncachedSymbols));
    const expandedQuerySymbols = Array.from(
      new Set(uniqueMissing.flatMap((sym) => expandSyncLogSymbolAliases(sym)))
    );
    const queryFn = typeof querySyncLogFn === 'function' ? querySyncLogFn : querySyncLogBatchReadOnly;
    const res = await queryFn({
      dataDir: resolvedDir,
      symbols: expandedQuerySymbols,
      freq: normFreq,
      pythonPath,
      lockRoot,
    });
    dbExists = Boolean(res?.exists);
    if (res && res.ok === false && res.error) {
      queryError = res.error;
    }
    const fetchedBySymbol = new Map();
    for (const row of Array.isArray(res?.rows) ? res.rows : []) {
      const rawSym = String(row.symbol || '').trim().toUpperCase();
      if (!rawSym) continue;
      const canonicalSym = normalizeWatchlistSymbol(rawSym, row.market || '').symbol || rawSym;
      const isExactCanonical = rawSym === canonicalSym;
      const prev = fetchedBySymbol.get(canonicalSym);
      if (!prev || isExactCanonical || (!prev._exactCanonical && Number(row.rowCount || 0) > Number(prev.rowCount || 0))) {
        fetchedBySymbol.set(canonicalSym, { ...row, symbol: canonicalSym, _exactCanonical: isExactCanonical });
      }
    }
    // Only cache successful queries (or confirmed missing DB)
    if (res?.ok !== false) {
      for (const sym of uniqueMissing) {
        const hitRow = fetchedBySymbol.get(sym) || null;
        const cleanRow = hitRow ? (({ _exactCanonical, ...rest }) => rest)(hitRow) : null;
        cachedBySymbol.set(sym, cleanRow);
        coverageCache.set(makeCacheKey(canonicalDb, sym, normFreq), {
          row: cleanRow,
          dbExists,
          cachedAtMs: nowMs,
        });
      }
    } else {
      for (const sym of uniqueMissing) {
        const hitRow = fetchedBySymbol.get(sym) || null;
        cachedBySymbol.set(sym, hitRow ? (({ _exactCanonical, ...rest }) => rest)(hitRow) : null);
      }
    }
  }

  if (dbExists === null) {
    dbExists = fs.existsSync(dbPath);
  }

  const effectiveWsRoot = String(workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot || '').trim();
  const jobMatchScope = {
    workspaceRoot: effectiveWsRoot,
    workspaceHash: computeWorkspaceHash(effectiveWsRoot),
    dataDir: resolvedDir,
  };
  const activeJobsList = typeof activeJobsFn === 'function' ? activeJobsFn() : listJobs(60);
  const items = [];
  const bySecid = {};

  for (const entry of normalizedInputs) {
    const row = cachedBySymbol.get(entry.symbol) || null;
    const cal = computeExpectedEndAndCalendar(entry.market, refNow, normFreq);
    const activeJob = findActiveRepairJobForSymbol(entry.symbol, normFreq, activeJobsList, jobMatchScope);

    let status = 'not_synced';
    let statusLabel = '未入库';
    let missingStart = null;
    let missingEnd = null;
    let gapDays = null;
    let internalGapDays = 0;
    let incompleteFinalDay = false;
    let integrityVerified = false;
    let calendarStatus = cal.calendarStatus;
    let calendarReason = cal.calendarReason;

    if (activeJob) {
      status = 'repairing';
      statusLabel = activeJob.status === 'queued' ? '补数排队中' : '补数中';
    } else if (calendarStatus === 'unknown_calendar') {
      status = 'calendar_uncertain';
      statusLabel = '日历待核';
    } else if (!row || !row.maxDate || Number(row.rowCount || 0) <= 0) {
      status = 'not_synced';
      statusLabel = '未入库';
      missingEnd = cal.expectedEndDate;
      missingStart = cal.expectedEndDate ? shiftIsoDate(cal.expectedEndDate, normFreq === '1d' ? -365 : -30) : null;
    } else {
      const trailingScan =
        cal.expectedEndDate && row.maxDate < cal.expectedEndDate
          ? collectMissingTradingDaysAfter(entry.market, row.maxDate, cal.expectedEndDate)
          : { uncertain: false, days: [] };
      const internalScan = collectInternalMissingTradingDays(entry.market, row.minDate, row.maxDate,
        row.barDates, row.incompleteMinuteDates);
      const hasMinuteCount = row.maxDateBarCount != null && Number.isFinite(Number(row.maxDateBarCount));
      const minuteFinalIncomplete = normFreq !== '1d' && hasMinuteCount &&
        finalSessionIncomplete(entry.market, normFreq, row, refNow);

      if (trailingScan.uncertain || internalScan.uncertain) {
        status = 'calendar_uncertain';
        statusLabel = '日历待核';
        calendarStatus = 'unknown_calendar';
        calendarReason = `${entry.market} 市场校验区间含未发布交易日历年份（日历待核）`;
      } else {
        internalGapDays = internalScan.days.length;
        incompleteFinalDay = minuteFinalIncomplete;
        const allMissing = Array.from(new Set([...internalScan.days, ...trailingScan.days,
          ...(incompleteFinalDay ? [row.maxDate] : [])])).sort();
        if (allMissing.length > 0) {
          status = 'gap';
          gapDays = allMissing.length;
          missingStart = allMissing[0];
          missingEnd = allMissing[gapDays - 1];
          statusLabel =
            incompleteFinalDay && gapDays === 1
              ? '末日分钟不全'
              : internalGapDays === gapDays
              ? `内部缺口 ${gapDays} 天`
              : `缺口 ${gapDays} 天`;
        } else {
          status = 'complete';
          const historyChecked = row.minDate === row.maxDate || Array.isArray(row.incompleteMinuteDates);
          integrityVerified = internalScan.verified && (normFreq === '1d' || (hasMinuteCount && historyChecked));
          statusLabel = integrityVerified ? '本地齐备' : '末日已更新';
          gapDays = 0;
        }
      }
    }

    const suggestedStart = missingStart || (cal.expectedEndDate ? shiftIsoDate(cal.expectedEndDate, normFreq === '1d' ? -90 : -30) : null);
    const suggestedEnd = missingEnd || cal.expectedEndDate || null;

    const capability = evaluateRepairCapability({
      market: entry.market,
      freq: normFreq,
      startDate: suggestedStart || '',
      endDate: suggestedEnd || '',
      coverageStatus: status === 'calendar_uncertain' ? 'calendar_uncertain' : null,
      configuredProviders,
      now: refNow,
      replayActive,
    });

    const capabilitiesByFreq = {};
    for (const fKey of ['1d', '60m', '30m', '15m', '5m', '1m']) {
      const cap =
        fKey === normFreq
          ? capability
          : evaluateRepairCapability({
              market: entry.market,
              freq: fKey,
              startDate: fKey === '1d' ? suggestedStart || '' : '',
              endDate: fKey === '1d' ? suggestedEnd || '' : '',
              coverageStatus: status === 'calendar_uncertain' ? 'calendar_uncertain' : null,
              configuredProviders,
              now: refNow,
              replayActive,
            });
      capabilitiesByFreq[fKey] = cap;
      if (fKey === '1d') capabilitiesByFreq.day = cap;
    }

    const checkedAtIso = new Date().toISOString();
    const item = {
      secid: entry.rawSecid,
      symbol: entry.symbol,
      market: entry.market,
      freq: normFreq,
      status,
      statusLabel,
      minDate: row?.minDate || null,
      maxDate: row?.maxDate || null,
      rowCount: row ? Number(row.rowCount || 0) : 0,
      source: row?.source || null,
      updatedAt: row?.updatedAt || null,
      expectedEndDate: cal.expectedEndDate,
      missingStart,
      missingEnd,
      gapDays,
      internalGapDays,
      incompleteFinalDay,
      integrityVerified,
      calendarUncertain: status === 'calendar_uncertain' || calendarStatus === 'unknown_calendar',
      calendarStatus,
      calendarReason,
      activeJobId: activeJob?.id || null,
      activeJobStatus: activeJob?.status || null,
      dedupeKey: activeJob?.dedupeKey || null,
      queuePosition: activeJob?.meta?.queuePosition ?? null,
      suggestedStart,
      suggestedEnd,
      capability,
      capabilitiesByFreq,
      checkedAt: checkedAtIso,
    };
    items.push(item);
    bySecid[entry.rawSecid] = item;
  }

  const fetchedAtIso = new Date().toISOString();
  return {
    ok: true,
    fetchedAt: fetchedAtIso,
    checkedAt: fetchedAtIso,
    freq: normFreq,
    dbExists,
    cacheHit: allFromCache,
    cached: allFromCache,
    replayMode: Boolean(replayActive),
    asOfDate: asOfDate || null,
    ...(queryError ? { warning: queryError } : {}),
    queueStatus: getDuckWriteQueueStatus([dbPath]),
    items,
    list: items,
    bySecid,
  };
}

function inferUniformMarketFromSymbols(symbols) {
  if (!Array.isArray(symbols) || symbols.length === 0) return '';
  const markets = new Set();
  for (const s of symbols) {
    const norm = normalizeWatchlistSymbol(s);
    if (norm && norm.market) markets.add(norm.market);
  }
  return markets.size === 1 ? [...markets][0] : '';
}

/**
 * Codex #11：按目标市场精准解析付费/自定义 REST 同步配置（绝不把港美股发往国内 `cn_quotes` 网关）
 * - `CN` -> 仅读取 `cn_quotes`（排除 tushare_pro / xueqiu_cookie）
 * - 非 `CN`（`US` / `HK` 等）-> 仅读取 `global_markets`（`preset === 'custom_global'`，兼容 `proxyUrl || baseUrl`）
 */
function resolvePaidSourceConfigPayload(source, market = '', dsCfgOverride = null, symbols = []) {
  const src = String(source || '').trim().toLowerCase();
  if (src !== 'tushare' && src !== 'custom_rest') return null;
  let dsCfg = dsCfgOverride;
  if (!dsCfg || typeof dsCfg !== 'object') {
    try {
      dsCfg = loadRawDataSourceConfig();
    } catch {
      dsCfg = null;
    }
  }
  if (!dsCfg || typeof dsCfg !== 'object') return null;

  const mkt = String(market || '').trim().toUpperCase() || inferUniformMarketFromSymbols(symbols);
  const payload = {};
  if (src === 'tushare') {
    const ch = dsCfg?.cn_quotes || {};
    payload.tushareToken = ch.apiKey || '';
    payload.tushareBaseUrl = ch.baseUrl || 'https://api.tushare.pro';
    return payload;
  }

  // source === 'custom_rest'
  const cnQ = dsCfg?.cn_quotes || {};
  const glQ = dsCfg?.global_markets || {};
  const cnValid =
    cnQ.mode === 'custom' &&
    cnQ.preset !== 'tushare_pro' &&
    cnQ.preset !== 'xueqiu_cookie' &&
    Boolean(String(cnQ.baseUrl || '').trim());
  const glValid =
    glQ.mode === 'custom' &&
    glQ.preset === 'custom_global' &&
    Boolean(String(glQ.proxyUrl || glQ.baseUrl || '').trim());

  let ch = null;
  if (mkt === 'CN') {
    if (!cnValid) {
      throw Object.assign(new Error('尚未配置有效的 A 股自定义历史 REST 网关 (cn_quotes)'), {
        statusCode: 400,
        code: 'SOURCE_NOT_CONFIGURED',
      });
    }
    ch = cnQ;
  } else if (mkt) {
    if (!glValid) {
      throw Object.assign(new Error(`尚未配置有效的 ${mkt} 全球自定义历史 REST 网关 (global_markets)`), {
        statusCode: 400,
        code: 'SOURCE_NOT_CONFIGURED',
      });
    }
    ch = glQ;
  } else {
    ch = cnValid ? cnQ : glValid ? glQ : {};
  }

  const isGlobalChannel = ch === glQ;
  payload.baseUrl = String((isGlobalChannel ? ch.proxyUrl || ch.baseUrl : ch.baseUrl) || '').trim();
  payload.pathTemplate = ch.klinePath || '/api/history?symbol={symbol}&start={start}&end={end}&freq={freq}';
  payload.apiKey = ch.apiKey || '';
  payload.authHeaderName = ch.authHeaderName || 'Authorization';
  payload.authHeaderPrefix = ch.authHeaderPrefix || 'Bearer ';
  payload.market = mkt || '';
  return payload;
}

function buildPaidSourceTempConfigSafe(source, market = '', dsCfgOverride = null, symbols = []) {
  const payload = resolvePaidSourceConfigPayload(source, market, dsCfgOverride, symbols);
  if (!payload) return null;
  const tmpFile = path.join(os.tmpdir(), `srw-repair-src-${crypto.randomBytes(5).toString('hex')}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return tmpFile;
}

function isRepairReplayBlocked(params = {}, now = new Date()) {
  if (!params || typeof params !== 'object') return false;
  // 1. 严格布尔显式回放开关（绝不把字符串 "false" 误判为 true）
  if (params.replayActive === true || params.isReplaying === true || params.replay === true) {
    return true;
  }
  // 2. 明确带有 replayAsOfDate 语义的字段始终视为回放态（绝不允许被 isReplaying: false 绕过）
  if (typeof params.replayAsOfDate === 'string' && params.replayAsOfDate.trim() !== '') {
    return true;
  }
  // 3. 若调用方显式声明非回放模式（isReplaying === false / replayActive === false / replay === false），
  //    普通截至日字段 asOfDate 不再误判为历史回放（Cursor P2-2 收窄）
  const explicitNonReplay =
    params.replayActive === false || params.isReplaying === false || params.replay === false;
  if (explicitNonReplay) {
    return false;
  }
  // 4. 仅当 asOfDate 为早于当前本地自然日的有效历史日期时，才按历史回放截点拦截
  if (typeof params.asOfDate === 'string' && params.asOfDate.trim() !== '') {
    const clean = params.asOfDate.trim().replace(/\//g, '-').slice(0, 10);
    if (!isValidIsoDate(clean)) return true;
    const refNow = now instanceof Date ? now : new Date(now);
    const todayLocal = getLocalClockParts(refNow, 'Asia/Shanghai').dateStr;
    return clean < todayLocal;
  }
  return false;
}

/**
 * 发起单标定点补数任务（严格回放守卫 + 工作区目录隔离 + 日历/源+周期联合能力门控 + 规范化 `dedupeKey` 幂等复用 + FIFO 写队列）
 */
function startRepairSymbolJob(params = {}, deps = {}) {
  const refNow = deps.now ? new Date(deps.now) : new Date();
  if (isRepairReplayBlocked(params, refNow)) {
    throw Object.assign(new Error('历史回溯模式下禁止发起定点补数任务'), {
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
    });
  }

  // Codex #1：完全由服务端依据当前工作区（或 deps 注入的权威目录）确定写入目录；
  // 若请求携带与当前工作区不一致的 dataDir，在入队与任何目录创建之前硬拒绝
  const authoritativeDataDir = resolveReadOnlyDataDir(deps.dataDir || null);
  const dataDir = assertWorkspaceDataDirMatch(params.dataDir, authoritativeDataDir);

  const rawSecid = String(params.secid || '').trim();
  const rawSymInput = String(params.symbol || '').trim();
  const preferSecid = rawSecid && (/^\d+\./.test(rawSecid) || /^crypto\./i.test(rawSecid)) && (!rawSymInput || !rawSymInput.includes('.'));
  const rawSymbol = preferSecid ? rawSecid : rawSymInput || rawSecid;
  if (!rawSymbol) {
    throw Object.assign(new Error('请提供要补数的标的代码 (symbol 或 secid)'), {
      statusCode: 400,
      code: 'INVALID_SYMBOL',
    });
  }
  const norm = normalizeWatchlistSymbol(rawSymbol, params.market || '');
  if (!norm.symbol) {
    throw Object.assign(new Error(`无法识别标的代码 (${rawSymbol})`), {
      statusCode: 400,
      code: 'INVALID_SYMBOL',
    });
  }

  const freq = normalizeRepairFreq(params.freq || '1d');
  const startDate = String(params.startDate || params.start || '').trim().slice(0, 10);
  const endDate = String(params.endDate || params.end || '').trim().slice(0, 10);
  if (!startDate || !endDate) {
    throw Object.assign(new Error('定点补数必须提供合法的开始日期 (startDate) 与结束日期 (endDate)'), {
      statusCode: 400,
      code: 'INVALID_DATE_RANGE',
    });
  }

  // Codex #2：先对可选显式请求 source 做能力校验；再对最终落地的 (source, market, freq, window) 联合硬校验
  const requestedSource = typeof params.source === 'string' ? params.source.trim().toLowerCase() : '';
  const baseCapability = evaluateRepairCapability({
    market: norm.market,
    freq,
    source: requestedSource,
    startDate,
    endDate,
    coverageStatus: params.coverageStatus || null,
    configuredProviders: deps.configuredProviders || params.configuredProviders || null,
    now: refNow,
    replayActive: false,
  });
  if (!baseCapability.supported) {
    throw Object.assign(new Error(baseCapability.reason || '当前已接数据源不支持该定点补数区间'), {
      statusCode: 400,
      code: baseCapability.code || 'CAPABILITY_BLOCKED',
      blocked: true,
      capability: baseCapability,
    });
  }

  const source = requestedSource || String(baseCapability.recommendedSource || 'auto').trim().toLowerCase();
  const capability = evaluateRepairCapability({
    market: norm.market,
    freq,
    source,
    startDate,
    endDate,
    coverageStatus: params.coverageStatus || null,
    configuredProviders: deps.configuredProviders || params.configuredProviders || null,
    now: refNow,
    replayActive: false,
  });
  if (!capability.supported) {
    throw Object.assign(new Error(capability.reason || `数据源 ${source} 不支持 ${norm.market} ${freq}`), {
      statusCode: 400,
      code: capability.code || 'UNSUPPORTED_SOURCE_FREQ',
      blocked: true,
      capability,
    });
  }

  const workspaceRoot = params.workspaceRoot || params.workspaceId || getActiveProjectRootReadOnly() || PATHS.projectRoot || '';
  const workspaceHash = params.workspaceHash || computeWorkspaceHash(workspaceRoot);
  const dedupeKey = buildRepairDedupeKey({
    workspaceHash,
    workspaceRoot,
    symbol: norm.symbol,
    freq,
    startDate,
    endDate,
  });

  const marketDbPath = resolveReadOnlyMarketDbPath(dataDir);
  const force = Boolean(params.force);

  const enqueueFn = typeof deps.enqueueQueuedWriteJob === 'function' ? deps.enqueueQueuedWriteJob : enqueueQueuedWriteJob;
  const { enqueueDuckWrite } = require('./duck-write-queue.cjs');
  const enqueueWriteFn = typeof deps.enqueueDuckWrite === 'function' ? deps.enqueueDuckWrite : enqueueDuckWrite;
  const runSyncFn =
    typeof deps.executeRepair === 'function'
      ? deps.executeRepair
      : async (syncPayload, ctx, handoff) => {
          const bridge = require('./quant-bridge.cjs');
          let tmpCfg = null;
          try {
            fs.mkdirSync(syncPayload.dataDir, { recursive: true });
            tmpCfg = buildPaidSourceTempConfigSafe(
              syncPayload.source,
              syncPayload.market,
              deps.dataSourceConfig || null,
              syncPayload.symbols
            );
            const args = [
              'sync',
              '--repair',
              '--data-dir',
              syncPayload.dataDir,
              '--symbols',
              syncPayload.symbol,
              '--freq',
              syncPayload.freq,
              '--source',
              syncPayload.source,
              '--market',
              syncPayload.market,
              '--start',
              syncPayload.startDate,
              '--end',
              syncPayload.endDate,
            ];
            if (syncPayload.force) args.push('--force');
            if (tmpCfg) args.push('--config-json', tmpCfg);
            return await bridge.runPythonStreamCommand(args, ctx, 10 * 60 * 1000, true, {
              extraEnv: handoff?.handoffEnv || null,
            });
          } finally {
            if (tmpCfg) {
              try {
                fs.unlinkSync(tmpCfg);
              } catch {
                // ignore
              }
            }
          }
        };

  const resolvedWsRoot = workspaceRoot ? path.resolve(String(workspaceRoot)) : '';
  const syncPayload = {
    secid: norm.secid,
    symbol: norm.symbol,
    symbols: [norm.symbol],
    market: norm.market,
    freq,
    startDate,
    endDate,
    start: startDate,
    end: endDate,
    source,
    force,
    repairMode: true,
    dataDir: path.resolve(String(dataDir)),
    workspaceHash,
    ...(resolvedWsRoot ? { workspaceRoot: resolvedWsRoot, workspaceId: resolvedWsRoot } : {}),
  };

  const job = enqueueFn({
    kind: 'quant_sync',
    title: `定点补数 ${norm.symbol} (${freq} · ${startDate}..${endDate})`,
    dedupeKey,
    meta: {
      ...syncPayload,
      dedupeKey,
      channels: capability.channels,
    },
    retryPayload: syncPayload,
    // 绑定与首次执行完全一致的市场感知重试处理器（防止重试时选错网关或绕过 FIFO 队列）
    retryHandler: (retryP, retryCtx) => {
      const targetPayload = retryP && typeof retryP === 'object' ? retryP : syncPayload;
      const targetDb = resolveReadOnlyMarketDbPath(targetPayload.dataDir || dataDir);
      return enqueueWriteFn({
        dbPaths: [targetDb],
        owner: `定点补数重试 ${targetPayload.symbol || norm.symbol} (${targetPayload.freq || freq})`,
        jobId: retryCtx.jobId,
        dedupeKey: retryCtx.dedupeKey || dedupeKey,
        symbols: Array.isArray(targetPayload.symbols) ? targetPayload.symbols : [norm.symbol],
        freq: targetPayload.freq || freq,
        market: targetPayload.market || norm.market,
        dataDir: targetPayload.dataDir || dataDir,
        lockRoot: deps.lockRoot || '',
        ctx: retryCtx,
        onInvalidateCache: () => {
          invalidateLocalCoverageCache({
            symbols: Array.isArray(targetPayload.symbols) ? targetPayload.symbols : [norm.symbol],
            dataDir: targetPayload.dataDir || dataDir,
            freq: targetPayload.freq || freq,
          });
        },
        run: (handoff) => runSyncFn(targetPayload, retryCtx, handoff),
      });
    },
    dbPaths: [marketDbPath],
    owner: `定点补数 ${norm.symbol} (${freq})`,
    symbols: [norm.symbol],
    freq,
    market: norm.market,
    dataDir,
    lockRoot: deps.lockRoot || '',
    onInvalidateCache: () => {
      invalidateLocalCoverageCache({ symbols: [norm.symbol], dataDir, freq });
    },
    runner: (ctx, handoff) => runSyncFn(syncPayload, ctx, handoff),
  });

  return {
    ok: true,
    deduplicated: Boolean(job?.deduplicated),
    queued: job?.status === 'queued',
    queuePosition: job?.meta?.queuePosition ?? null,
    dedupeKey,
    capability,
    job,
    queueStatus: getDuckWriteQueueStatus([marketDbPath]),
  };
}

module.exports = {
  COVERAGE_CACHE_TTL_MS,
  VALID_REPAIR_FREQS,
  VALID_REPAIR_SOURCES,
  normalizeRepairFreq,
  computeWorkspaceHash,
  normalizeWatchlistSymbol,
  buildRepairDedupeKey,
  resolveConfiguredProviders,
  resolveReadOnlyDataDir,
  resolvePaidSourceConfigPayload,
  buildPaidSourceTempConfigSafe,
  assertWorkspaceDataDirMatch,
  isRepairReplayBlocked,
  evaluateSingleSourceCapability,
  evaluateRepairCapability,
  querySyncLogBatchReadOnly,
  invalidateLocalCoverageCache,
  getWatchlistLocalCoverage,
  startRepairSymbolJob,
  findActiveJobByDedupeKey,
};
