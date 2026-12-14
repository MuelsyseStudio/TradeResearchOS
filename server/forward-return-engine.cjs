'use strict';

/**
 * Wave 2 F8 · 半离线混合事后回验引擎（server/forward-return-engine.cjs）
 *
 * 两级加速架构：
 * - L1：单次批量调用 Python `quant_engine.forward_returns_cli` 只读查询本地行情仓（统一前复权 qfq，校验交易日历停牌/不足N日）
 * - L2：本地日线热缓存（forward-daily-cache.local.json，TTL 24h）+ 并发补拉（fqt=1，并发度 <= 6）
 *
 * 硬性铁律：
 * - 基准日停牌、次日停牌、距今不足 N 个交易日时，对应收益字段严格返回 null 并附带 statusReason，绝不填 0%。
 * - 用户可见 statusReason / error 严禁出现内部技术黑话。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { APP_ROOT, stateFile, stateSubDir, workspaceStateFile } = require('./app-paths.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const { getEditionInfo } = require('./edition.cjs');
const defaultWatchlistService = require('./watchlist-service.cjs');

const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');
const IS_WIN = process.platform === 'win32';
const VENV_PYTHON = IS_WIN
  ? path.join(ENGINE_ROOT, '.venv', 'Scripts', 'python.exe')
  : path.join(ENGINE_ROOT, '.venv', 'bin', 'python');
const CACHE_FILE_NAME = 'forward-daily-cache.local.json';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DISK_CACHE_ENTRIES = 500;
const BENCHMARK_TTL_MS = 15 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const memoryDailyCache = new LruTtlCache({ maxEntries: 16, defaultTtlMs: CACHE_TTL_MS }); // cachePath -> { loadedAtMs, entries }
const memoryBenchmarkCache = new LruTtlCache({ maxEntries: 16, defaultTtlMs: BENCHMARK_TTL_MS }); // market -> { ts, dates }

function round2(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function posNum(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return false;
  const n = Number(val);
  return Number.isFinite(n) && n > 0;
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

function normalizeHorizons(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [1, 5];
  const out = [];
  for (const h of raw) {
    const n = Number(h);
    if (Number.isInteger(n) && n >= 1 && n <= 120) {
      out.push(n);
    }
  }
  const uniq = [...new Set(out)].sort((a, b) => a - b);
  return uniq.length > 0 ? uniq : [1, 5];
}

function inferMarketFromSecid(rawSecid, marketHint) {
  const hint = String(marketHint || '').trim().toUpperCase();
  if (hint === 'CN' || hint === 'US' || hint === 'HK') return hint;
  const s = String(rawSecid || '').trim();
  if (/^[01]\.\d{6}$/.test(s) || /\.(SH|SZ|BJ)$/i.test(s) || /^(sh|sz|bj)\d{6}$/i.test(s)) return 'CN';
  if (/^116\./.test(s) || /\.HK$/i.test(s)) return 'HK';
  if (/^(?:105|106|107|100)\./.test(s) || /\.US$/i.test(s) || /^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(s)) return 'US';
  return 'CN';
}

function normalizeToFetchSecid(rawSecid, marketHint) {
  const s = String(rawSecid || '').trim();
  const market = inferMarketFromSecid(s, marketHint);
  if (!s) return { fetchSecid: '', market, symbol: '' };

  // Already EastMoney secid
  if (/^(?:0|1)\.\d{6}$/.test(s)) {
    const code = s.slice(2);
    const suffix = s.startsWith('1.')
      ? 'SH'
      : code.startsWith('4') || code.startsWith('8') || code.startsWith('92')
      ? 'BJ'
      : 'SZ';
    return { fetchSecid: s, market: 'CN', symbol: `${code}.${suffix}` };
  }
  if (/^(?:105|106|107|100)\.[A-Za-z0-9._-]+$/.test(s)) {
    const ticker = s.split('.').slice(1).join('.').toUpperCase();
    return { fetchSecid: s, market: 'US', symbol: `${ticker}.US` };
  }
  if (/^116\.\d{1,5}$/.test(s)) {
    const code = s.split('.')[1].padStart(5, '0');
    return { fetchSecid: `116.${code}`, market: 'HK', symbol: `${code}.HK` };
  }

  // Canonical CN: 600519.SH / 000001.SZ / 832978.BJ
  const mCn = s.match(/^(\d{6})\.(SH|SZ|BJ)$/i);
  if (mCn) {
    const code = mCn[1];
    const ex = mCn[2].toUpperCase();
    return {
      fetchSecid: `${ex === 'SH' ? '1' : '0'}.${code}`,
      market: 'CN',
      symbol: `${code}.${ex}`,
    };
  }
  // Tencent CN: sh600519
  const mTx = s.match(/^(sh|sz|bj)(\d{6})$/i);
  if (mTx) {
    const ex = mTx[1].toUpperCase();
    const code = mTx[2];
    return {
      fetchSecid: `${ex === 'SH' ? '1' : '0'}.${code}`,
      market: 'CN',
      symbol: `${code}.${ex}`,
    };
  }
  // Plain 6-digit CN
  if (/^\d{6}$/.test(s) && market === 'CN') {
    const isSh = s.startsWith('6') || s.startsWith('9') || s.startsWith('5');
    const isBj = s.startsWith('4') || s.startsWith('8') || s.startsWith('92');
    const suffix = isSh ? 'SH' : isBj ? 'BJ' : 'SZ';
    return {
      fetchSecid: `${isSh ? '1' : '0'}.${s}`,
      market: 'CN',
      symbol: `${s}.${suffix}`,
    };
  }
  // US canonical: NVDA.US or bare NVDA
  if (/\.US$/i.test(s)) {
    const ticker = s.slice(0, -3).toUpperCase();
    const etfSet = new Set(['SPY', 'QQQ', 'DIA', 'IWM', 'TLT', 'GLD', 'SLV', 'XBI', 'IBB', 'SMH', 'SOXX', 'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP', 'XLU', 'XLB', 'XLRE', 'XLC', 'HYG', 'ARKK', 'VTI', 'VOO']);
    const prefix = etfSet.has(ticker) ? '107' : '105';
    return { fetchSecid: `${prefix}.${ticker}`, market: 'US', symbol: `${ticker}.US` };
  }
  if (market === 'US') {
    const ticker = s.toUpperCase();
    return { fetchSecid: `105.${ticker}`, market: 'US', symbol: `${ticker}.US` };
  }
  if (/\.HK$/i.test(s) || market === 'HK') {
    const code = s.replace(/\.HK$/i, '').padStart(5, '0');
    return { fetchSecid: `116.${code}`, market: 'HK', symbol: `${code}.HK` };
  }
  return { fetchSecid: s, market, symbol: s };
}

function buildEmptyForwardItem(secid, asOfDate, horizons, extra = {}) {
  const out = {
    secid,
    symbol: extra.symbol || null,
    market: extra.market || null,
    asOfDate,
    asOfClose: extra.asOfClose ?? null,
    actualTradingDays: extra.actualTradingDays ?? 0,
    dataSource: extra.dataSource || 'live_fallback',
    status: extra.status || 'no_data',
    statusReason: extra.statusReason !== undefined ? extra.statusReason : null,
  };
  for (const n of horizons) {
    out[`next${n}ClosePct`] = null;
    out[`next${n}HighPct`] = null;
  }
  return out;
}

function resolveQuantDataDir(deps = {}) {
  if (deps.quantDataDir) return path.resolve(String(deps.quantDataDir));
  const cfgPath = stateFile('quant-config.local.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed?.dataDir && String(parsed.dataDir).trim()) {
        return path.resolve(String(parsed.dataDir).trim());
      }
    }
  } catch {
    // ignore malformed config
  }
  return stateSubDir('quant_data');
}

function resolvePythonCandidates(deps = {}) {
  if (deps.pythonExecutable) return [[String(deps.pythonExecutable), []]];
  const cfgPath = stateFile('quant-config.local.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed?.pythonPath && String(parsed.pythonPath).trim()) {
        return [[String(parsed.pythonPath).trim(), []]];
      }
    }
  } catch {
    // ignore
  }
  const out = [];
  if (fs.existsSync(VENV_PYTHON)) out.push([VENV_PYTHON, []]);
  if (IS_WIN) {
    out.push(['py', ['-3']], ['python', []], ['python3', []]);
  } else {
    out.push(['python3', []], ['python', []]);
  }
  return out;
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

function spawnForwardReturnsCli(exe, preArgs, dataDir, payload, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      exe,
      [...preArgs, '-m', 'quant_engine.forward_returns_cli', '--data-dir', dataDir],
      {
        cwd: ENGINE_ROOT,
        env: buildPythonEnv(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error('本地行情仓批量回验超时'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (c) => stdout.push(c));
    child.stderr.on('data', (c) => stderr.push(c));
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outText = Buffer.concat(stdout).toString('utf8').trim();
      const errText = Buffer.concat(stderr).toString('utf8').trim();
      const lastLine = outText.split(/\r?\n/).filter(Boolean).at(-1) || '';
      if (!lastLine) {
        return reject(new Error(errText || `Python 退出码 ${code}`));
      }
      try {
        const parsed = JSON.parse(lastLine);
        resolve({ code, parsed });
      } catch (err) {
        reject(new Error(`回验结果解析失败: ${err.message}`));
      }
    });

    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

async function runL1DuckDbBatch(dataDir, payload, deps = {}) {
  if (typeof deps.runForwardReturnsCli === 'function') {
    return deps.runForwardReturnsCli({ dataDir, payload });
  }
  const dbPath = path.join(dataDir, 'duckdb', 'market.duckdb');
  if (!deps.forcePythonCli && !fs.existsSync(dbPath)) {
    return { ok: true, dbExists: false, results: {} };
  }
  const timeoutMs = Math.min(15000, Math.max(2000, Number(deps.pythonTimeoutMs) || 12000));
  // Route through unified multi-slot warm daemon first (falls back cleanly if unavailable)
  if (!deps.forcePythonCli) {
    try {
      const { trySendWarmRequest } = require('./quant-worker-client.cjs');
      const warmFrame = await trySendWarmRequest(
        'forward-returns',
        { dataDir, payload },
        { cwd: ENGINE_ROOT, env: buildPythonEnv(), timeoutMs }
      );
      if (warmFrame?.data && warmFrame.data.ok) {
        return warmFrame.data;
      }
    } catch {
      // fall through to one-shot CLI
    }
  }
  const candidates = resolvePythonCandidates(deps);
  for (const [exe, preArgs] of candidates) {
    try {
      const { code, parsed } = await spawnForwardReturnsCli(exe, preArgs, dataDir, payload, timeoutMs);
      if (code === 0 && parsed?.ok) {
        return parsed;
      }
    } catch {
      // try next interpreter or fall through to L2
    }
  }
  return { ok: false, dbExists: fs.existsSync(dbPath), results: {} };
}

function getCacheFilePath(deps = {}) {
  if (deps.cacheFilePath) return path.resolve(String(deps.cacheFilePath));
  return workspaceStateFile(CACHE_FILE_NAME);
}

function pruneDiskCacheEntries(rawEntries, nowMs = Date.now(), maxEntries = MAX_DISK_CACHE_ENTRIES) {
  if (!rawEntries || typeof rawEntries !== 'object') return {};
  const cap = Math.max(16, Number(maxEntries) || MAX_DISK_CACHE_ENTRIES);
  const valid = [];
  for (const [key, entry] of Object.entries(rawEntries)) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.bars) || entry.bars.length === 0) continue;
    const updatedAtMs = Number(entry.updatedAtMs || 0);
    const age = nowMs - updatedAtMs;
    if (!Number.isFinite(age) || age < 0 || age > CACHE_TTL_MS) continue;
    valid.push([key, entry, updatedAtMs]);
  }
  valid.sort((a, b) => b[2] - a[2]);
  const pruned = {};
  for (const [key, entry] of valid.slice(0, cap)) {
    pruned[key] = entry;
  }
  return pruned;
}

function loadDiskHotCache(cachePath) {
  const cachedMem = memoryDailyCache.get(cachePath);
  if (cachedMem) return cachedMem.entries;
  let entries = {};
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
        entries = pruneDiskCacheEntries(parsed.entries, Date.now());
      }
    }
  } catch {
    entries = {};
  }
  memoryDailyCache.set(cachePath, { loadedAtMs: Date.now(), entries });
  return entries;
}

function saveDiskHotCache(cachePath, entries) {
  const pruned = pruneDiskCacheEntries(entries, Date.now());
  memoryDailyCache.set(cachePath, { loadedAtMs: Date.now(), entries: pruned });
  try {
    atomicWriteFileSync(
      cachePath,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries: pruned }, null, 2) + '\n',
      'utf8'
    );
  } catch {
    // non-fatal disk cache failure
  }
}

function clearForwardReturnCache() {
  memoryDailyCache.clear();
  memoryBenchmarkCache.clear();
}

function sanitizeBars(rawBars) {
  if (!Array.isArray(rawBars)) return [];
  const byDate = new Map();
  for (const b of rawBars) {
    const dt = String(b?.date || b?.trade_date || '').trim().slice(0, 10);
    if (!ISO_DATE_RE.test(dt)) continue;
    const close = Number(b?.close);
    const high = Number(b?.high);
    const low = Number(b?.low);
    const open = Number(b?.open);
    const vol = b?.vol !== undefined ? Number(b.vol) : b?.volume !== undefined ? Number(b.volume) : null;
    const isSuspended = Boolean(b?.isSuspended || b?.is_suspended);
    byDate.set(dt, {
      date: dt,
      open: Number.isFinite(open) ? open : close,
      high: Number.isFinite(high) ? high : close,
      low: Number.isFinite(low) ? low : close,
      close: Number.isFinite(close) ? close : 0,
      vol: vol !== null && Number.isFinite(vol) ? vol : null,
      isSuspended,
    });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function isL2BarSuspended(bar) {
  if (!bar) return true;
  if (bar.isSuspended) return true;
  if (!posNum(bar.close)) return true;
  if (bar.vol === null || bar.vol === undefined || !posNum(bar.vol)) return true;
  return false;
}

function isCacheEntryUsable(entry, asOfDate, horizons, nowMs) {
  if (!entry || !Array.isArray(entry.bars) || entry.bars.length === 0) return false;
  const age = nowMs - Number(entry.updatedAtMs || 0);
  if (!Number.isFinite(age) || age < 0 || age > CACHE_TTL_MS) return false;
  const minD = entry.bars[0]?.date;
  const maxD = entry.bars[entry.bars.length - 1]?.date;
  if (!minD || !maxD) return false;
  if (asOfDate < minD) return false;
  const futureCount = entry.bars.filter((b) => b.date > asOfDate).length;
  const maxH = Math.max(...horizons);
  if (futureCount >= maxH) return true;
  // Also usable if fetched recently (within 30 min) even when fewer future days exist
  return age < 30 * 60 * 1000 && maxD >= asOfDate;
}

async function resolveL2MarketCalendarDates(market, asOfDate, _l2BarsBySecid, fetchKlinesFn, deps = {}) {
  const allDatesSet = new Set();
  if (deps.marketCalendarDates) {
    const rawList = Array.isArray(deps.marketCalendarDates)
      ? deps.marketCalendarDates
      : deps.marketCalendarDates[market];
    if (Array.isArray(rawList)) {
      for (const d of rawList) {
        const clean = String(d || '').slice(0, 10);
        if (ISO_DATE_RE.test(clean)) allDatesSet.add(clean);
      }
    }
  } else if (!deps.skipBenchmarkCalendar) {
    const nowMs = Date.now();
    const cachedBench = memoryBenchmarkCache.get(market);
    if (cachedBench && nowMs - cachedBench.ts < BENCHMARK_TTL_MS) {
      for (const d of cachedBench.dates) {
        allDatesSet.add(d);
      }
    } else if (typeof fetchKlinesFn === 'function') {
      const benchSecid = market === 'US' ? '107.SPY' : market === 'HK' ? '116.00700' : '1.000001';
      try {
        // Empty options -> fqt=1 qfq up to latest date; never merge candidate stock bars into calendar
        const benchBars = sanitizeBars(await fetchKlinesFn(benchSecid, market, 'day', 240, {}));
        const benchDates = benchBars.filter((b) => !isL2BarSuspended(b)).map((b) => b.date);
        if (benchDates.length > 0) {
          memoryBenchmarkCache.set(market, { ts: nowMs, dates: benchDates });
          for (const d of benchDates) {
            allDatesSet.add(d);
          }
        }
      } catch {
        // Do not fall back to candidate stock bars when benchmark calendar fails
      }
    }
  }

  const sortedAll = [...allDatesSet].sort((a, b) => a.localeCompare(b));
  const minDate = sortedAll.length > 0 ? sortedAll[0] : null;
  const maxDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1] : null;
  const dates = sortedAll.filter((d) => d >= asOfDate);
  return {
    dates,
    hasCalendar: sortedAll.length > 0,
    minDate,
    maxDate,
  };
}

function evaluateBarsForForwardReturn(secid, symbol, market, asOfDate, horizons, bars, marketCalendar, dataSource) {
  const calObj = Array.isArray(marketCalendar)
    ? {
        dates: marketCalendar,
        hasCalendar: marketCalendar.length > 0,
        minDate: marketCalendar[0] || null,
        maxDate: marketCalendar[marketCalendar.length - 1] || null,
      }
    : marketCalendar || { dates: [], hasCalendar: false, minDate: null, maxDate: null };
  const marketDates = Array.isArray(calObj.dates) ? calObj.dates : [];

  if (!Array.isArray(bars) || bars.length === 0) {
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      dataSource,
      status: 'no_data',
      statusReason: '日线热缓存与行情接口暂无该标的日线数据',
    });
  }

  const minBarDate = bars[0].date;
  const maxBarDate = bars[bars.length - 1].date;
  if (asOfDate < minBarDate) {
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      dataSource,
      status: 'no_data',
      statusReason: '基准日尚无该标的日线记录',
    });
  }

  if (
    !calObj.hasCalendar ||
    !calObj.minDate ||
    !calObj.maxDate ||
    asOfDate < calObj.minDate ||
    asOfDate > calObj.maxDate
  ) {
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      dataSource,
      status: 'no_data',
      statusReason: '缺少市场交易日历覆盖，无法核验停牌与回验窗口',
    });
  }

  const barMap = new Map(bars.map((b) => [b.date, b]));
  const baseBar = barMap.get(asOfDate);

  if (baseBar) {
    if (isL2BarSuspended(baseBar)) {
      return buildEmptyForwardItem(secid, asOfDate, horizons, {
        symbol,
        market,
        asOfClose: null,
        actualTradingDays: 0,
        dataSource,
        status: 'suspended_base_day',
        statusReason: '基准日停牌，暂无回验收益',
      });
    }
  } else {
    if (asOfDate <= maxBarDate && marketDates.includes(asOfDate)) {
      return buildEmptyForwardItem(secid, asOfDate, horizons, {
        symbol,
        market,
        asOfClose: null,
        actualTradingDays: 0,
        dataSource,
        status: 'suspended_base_day',
        statusReason: '基准日停牌，暂无回验收益',
      });
    }
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      dataSource,
      status: 'no_data',
      statusReason: '日线热缓存尚未覆盖至基准日',
    });
  }

  const basePx = Number(baseBar.close);
  const asOfClose = Math.round(basePx * 10000) / 10000;
  const futureOpenDates = marketDates.filter((d) => d > asOfDate);
  const calEndsBeforeBars = maxBarDate > calObj.maxDate;

  if (futureOpenDates.length === 0) {
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      asOfClose,
      actualTradingDays: 0,
      dataSource,
      status: 'partial_horizon',
      statusReason: calEndsBeforeBars
        ? '缺少市场交易日历覆盖，无法核验停牌与回验窗口'
        : `距今仅 0 个交易日，未满 ${horizons[0]} 日回验窗口`,
    });
  }

  const d1 = futureOpenDates[0];
  const barD1 = barMap.get(d1);
  if ((barD1 && isL2BarSuspended(barD1)) || (!barD1 && d1 <= maxBarDate)) {
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      asOfClose,
      actualTradingDays: 0,
      dataSource,
      status: 'suspended_next_day',
      statusReason: '次日停牌，无法成交验证',
    });
  }
  if (!barD1 && d1 > maxBarDate) {
    // Stock coverage lags market calendar -> partial_horizon (consistent with L1 lagging semantics, zero jargon)
    return buildEmptyForwardItem(secid, asOfDate, horizons, {
      symbol,
      market,
      asOfClose,
      actualTradingDays: 0,
      dataSource,
      status: 'partial_horizon',
      statusReason: '本地行情缓存仅覆盖至部分交易日，暂缺后续交易日',
    });
  }

  const maxHorizon = Math.max(...horizons);
  const actualDays = futureOpenDates.length;
  const out = buildEmptyForwardItem(secid, asOfDate, horizons, {
    symbol,
    market,
    asOfClose,
    actualTradingDays: Math.min(actualDays, maxHorizon),
    dataSource,
    status: 'ok',
    statusReason: null,
  });

  let missingHorizon = null;
  let suspendedHorizon = null;
  let suspendedDay = null;
  let laggingHorizon = null;
  for (const n of horizons) {
    if (actualDays < n) {
      if (missingHorizon === null) missingHorizon = n;
      continue;
    }
    const windowDates = futureOpenDates.slice(0, n);
    let windowBlocked = false;
    for (let idx = 0; idx < windowDates.length; idx++) {
      const d = windowDates[idx];
      const dayNum = idx + 1;
      const dayBar = barMap.get(d);
      if (!dayBar) {
        if (d <= maxBarDate) {
          if (suspendedHorizon === null) {
            suspendedHorizon = n;
            suspendedDay = dayNum;
          }
        } else if (laggingHorizon === null) {
          laggingHorizon = n;
        }
        windowBlocked = true;
        break;
      }
      if (isL2BarSuspended(dayBar)) {
        if (suspendedHorizon === null) {
          suspendedHorizon = n;
          suspendedDay = dayNum;
        }
        windowBlocked = true;
        break;
      }
    }
    if (windowBlocked) continue;

    const targetD = windowDates[windowDates.length - 1];
    const targetBar = barMap.get(targetD);
    out[`next${n}ClosePct`] = round2(((Number(targetBar.close) - basePx) / basePx) * 100);
    const validHighs = windowDates
      .map((d) => barMap.get(d))
      .filter((b) => b && posNum(b.high))
      .map((b) => Number(b.high));
    out[`next${n}HighPct`] = validHighs.length > 0 ? round2(((Math.max(...validHighs) - basePx) / basePx) * 100) : null;
  }

  if (suspendedHorizon !== null && (missingHorizon === null || suspendedHorizon <= missingHorizon)) {
    out.status = 'partial_horizon';
    out.statusReason = `第 ${suspendedDay} 个交易日停牌，次${suspendedHorizon}日回验窗口受限`;
  } else if (laggingHorizon !== null && (missingHorizon === null || laggingHorizon <= missingHorizon)) {
    out.status = 'partial_horizon';
    out.statusReason = `本地行情缓存仅覆盖至部分交易日，未满 ${laggingHorizon} 日回验窗口`;
  } else if (missingHorizon !== null) {
    out.status = 'partial_horizon';
    out.statusReason = calEndsBeforeBars
      ? '缺少市场交易日历覆盖，无法核验停牌与回验窗口'
      : `距今仅 ${actualDays} 个交易日，未满 ${missingHorizon} 日回验窗口`;
  }

  return out;
}

async function computeForwardReturns({ asOfDate, horizons = [1, 5], items = [] } = {}, deps = {}) {
  const cleanAsOfDate = String(asOfDate || '').trim().slice(0, 10);
  if (!ISO_DATE_RE.test(cleanAsOfDate)) {
    throw Object.assign(new Error('基准日期 asOfDate 无效，需为 YYYY-MM-DD 格式'), { statusCode: 400 });
  }
  const normHorizons = normalizeHorizons(horizons);
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: true, asOfDate: cleanAsOfDate, horizons: normHorizons, results: {} };
  }

  const normalizedList = [];
  const seenKeys = new Set();
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const key = String(raw.secid || raw.symbol || '').trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const { fetchSecid, market, symbol } = normalizeToFetchSecid(key, raw.market);
    normalizedList.push({
      key,
      fetchSecid: fetchSecid || key,
      market,
      symbol: symbol || key,
      baseClose: posNum(raw.baseClose) ? Number(raw.baseClose) : null,
    });
  }

  if (normalizedList.length === 0) {
    return { ok: true, asOfDate: cleanAsOfDate, horizons: normHorizons, results: {} };
  }

  const results = {};
  const maxHorizon = Math.max(...normHorizons);

  // L1: Batch DuckDB read-only CLI
  if (!deps.skipPythonCli) {
    const dataDir = resolveQuantDataDir(deps);
    const l1Res = await runL1DuckDbBatch(
      dataDir,
      {
        asOfDate: cleanAsOfDate,
        horizons: normHorizons,
        items: normalizedList.map((it) => ({ secid: it.key, market: it.market, baseClose: it.baseClose })),
      },
      deps
    );
    if (l1Res?.ok && l1Res.results && typeof l1Res.results === 'object') {
      for (const it of normalizedList) {
        if (l1Res.results[it.key]) {
          results[it.key] = l1Res.results[it.key];
        }
      }
    }
  }

  // Identify items needing L2 hot-cache / live fallback
  const needL2 = normalizedList.filter((it) => {
    const cur = results[it.key];
    if (!cur) return true;
    if (cur.status === 'no_data') return true;
    if (cur.status === 'partial_horizon' && Number(cur.actualTradingDays || 0) < maxHorizon && !deps.skipL2OnPartial) {
      return true;
    }
    return false;
  });

  if (needL2.length > 0) {
    const cachePath = getCacheFilePath(deps);
    const diskEntries = loadDiskHotCache(cachePath);
    const nowMs = Date.now();
    const fetchKlinesFn =
      typeof deps.fetchMultiTimeframeKlines === 'function'
        ? deps.fetchMultiTimeframeKlines
        : defaultWatchlistService.fetchMultiTimeframeKlines;
    const mapWithConcurrencyFn =
      typeof deps.mapWithConcurrency === 'function'
        ? deps.mapWithConcurrency
        : mapWithConcurrency;

    const l2BarsBySecid = new Map();
    const toFetch = [];

    for (const it of needL2) {
      const cached = diskEntries[it.fetchSecid] || diskEntries[it.key];
      if (isCacheEntryUsable(cached, cleanAsOfDate, normHorizons, nowMs)) {
        l2BarsBySecid.set(it.key, {
          market: it.market,
          bars: sanitizeBars(cached.bars),
          dataSource: 'hot_cache',
        });
      } else {
        toFetch.push(it);
      }
    }

    if (toFetch.length > 0 && typeof fetchKlinesFn === 'function') {
      const concurrency = Math.min(6, Math.max(1, Number(deps.concurrency) || 6));
      let cacheDirty = false;
      await mapWithConcurrencyFn(toFetch, concurrency, async (it) => {
        try {
          // Pass empty options {} so fetchMultiTimeframeKlines uses fqt=1 (qfq) up to latest bar
          const rawKlines = await fetchKlinesFn(it.fetchSecid, it.market, 'day', 240, {});
          const cleanBars = sanitizeBars(rawKlines);
          if (cleanBars.length > 0) {
            diskEntries[it.fetchSecid] = {
              updatedAtMs: Date.now(),
              market: it.market,
              bars: cleanBars.slice(-240),
            };
            cacheDirty = true;
          }
          l2BarsBySecid.set(it.key, {
            market: it.market,
            bars: cleanBars,
            dataSource: 'live_fallback',
          });
        } catch {
          l2BarsBySecid.set(it.key, {
            market: it.market,
            bars: [],
            dataSource: 'live_fallback',
          });
        }
      });
      if (cacheDirty) {
        saveDiskHotCache(cachePath, diskEntries);
      }
    }

    const marketsInL2 = [...new Set(needL2.map((it) => it.market))];
    const marketDatesMap = new Map();
    for (const mkt of marketsInL2) {
      marketDatesMap.set(
        mkt,
        await resolveL2MarketCalendarDates(mkt, cleanAsOfDate, l2BarsBySecid, fetchKlinesFn, deps)
      );
    }

    for (const it of needL2) {
      const l2Entry = l2BarsBySecid.get(it.key);
      if (!l2Entry) continue;
      const mktCal = marketDatesMap.get(it.market) || { dates: [], hasCalendar: false, minDate: null, maxDate: null };
      const evaluated = evaluateBarsForForwardReturn(
        it.key,
        it.symbol,
        it.market,
        cleanAsOfDate,
        normHorizons,
        l2Entry.bars,
        mktCal,
        l2Entry.dataSource
      );
      const prev = results[it.key];
      if (!prev || prev.status === 'no_data') {
        results[it.key] = evaluated;
      } else if (
        prev.status === 'partial_horizon' &&
        evaluated.status !== 'no_data' &&
        (evaluated.status === 'ok' ||
          Number(evaluated.actualTradingDays || 0) > Number(prev.actualTradingDays || 0) ||
          (Number(prev.actualTradingDays || 0) === 0 &&
            (evaluated.status === 'suspended_next_day' || evaluated.status === 'suspended_base_day')))
      ) {
        results[it.key] = evaluated;
      }
    }
  }

  for (const it of normalizedList) {
    if (!results[it.key]) {
      results[it.key] = buildEmptyForwardItem(it.key, cleanAsOfDate, normHorizons, {
        symbol: it.symbol,
        market: it.market,
        status: 'no_data',
        statusReason: '暂无可用日线行情数据',
      });
    }
  }

  return {
    ok: true,
    asOfDate: cleanAsOfDate,
    horizons: normHorizons,
    results,
  };
}

module.exports = {
  MAX_DISK_CACHE_ENTRIES,
  pruneDiskCacheEntries,
  computeForwardReturns,
  clearForwardReturnCache,
  normalizeToFetchSecid,
  inferMarketFromSecid,
};
