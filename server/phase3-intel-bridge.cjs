'use strict';

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { resolveStateDirNoCreate } = require('./app-paths.cjs');
const {
  isDbWriteLocked,
  hasSecurityLookupSnapshotReadOnly,
  lookupSecurityInSnapshotReadOnly,
  searchSecurityInSnapshotReadOnly,
  recordSecurityLookupEntriesInMemory,
} = require('./duckdb-lock-manager.cjs');

const engine = path.resolve(__dirname, '..', 'quant_engine');
function intelStateDir(options = {}) {
  const configured = pathSetting(options?.stateDir) || pathSetting(options?.workspace?.stateDir);
  return configured ? path.resolve(configured) : (resolveStateDirNoCreate() || path.dirname(engine));
}

function pathSetting(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function loadSavedQuantConfigReadOnly(options = {}) {
  const configPath = path.join(intelStateDir(options), 'quant-config.local.json');
  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return {dataDir: pathSetting(config?.dataDir), pythonPath: pathSetting(config?.pythonPath)};
    } catch {
      // An unreadable config has the same defaults as a missing one.
    }
  }
  return {dataDir: '', pythonPath: ''};
}

function resolveIntelDataDirReadOnly(options = {}, config = loadSavedQuantConfigReadOnly(options)) {
  return path.resolve(pathSetting(options?.dataDir) || pathSetting(config?.dataDir) || pathSetting(process.env.SRW_QUANT_DATA_DIR) ||
    path.join(intelStateDir(options), 'quant_data'));
}

function resolveIntelPythonBinReadOnly(options = {}, config = loadSavedQuantConfigReadOnly(options)) {
  const configured = pathSetting(options.pythonBin) || config.pythonPath ||
    pathSetting(process.env.SRW_TEST_QUANT_PYTHON) || pathSetting(process.env.SRW_PYTHON_BIN);
  if (configured) return configured;
  const executable = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  const managed = path.join(intelStateDir(options), 'quant-runtime', 'venv', executable);
  const local = path.join(engine, '.venv', executable);
  return [managed, local].find(bin => fs.existsSync(bin)) || 'python';
}

function normalizeCnIntelSymbol(raw) {
  const match = /^(?:(SH|SZ|BJ)|([01])\.)?(\d{6})(?:\.(SH|SZ|BJ))?$/.exec(String(raw || '').trim().toUpperCase());
  if (!match) return null;
  const [, prefix, secid, code, suffix] = match;
  const market = /^6/.test(code) ? 'SH' : /^(00|30)/.test(code) ? 'SZ' : /^(4|8|92)/.test(code) ? 'BJ' : null;
  if (!market || (prefix && prefix !== market) || (suffix && suffix !== market) ||
      (secid && secid !== (market === 'SH' ? '1' : '0'))) return null;
  return code + '.' + market;
}

const { parseIntelCutoff, resolvePacketReplayCutoff, resolveReplayDates, visibleByCutoff } = require('./replay-time.cjs');

function emptyIntel(operation, symbol, options, reason) {
  const base = {ok: true, available: false, reason, symbol, asOfDate: options.asOfDate || null,
    replayActive: options.replayActive === true};
  if (operation === 'qa') return {...base, cutoffIso: null, excludedRebuiltCount: 0, items: []};
  return {...base, tradeDate: null, source: null, tickCount: 0, totalVolume: 0, totalAmount: 0, buyAmount: 0,
    sellAmount: 0, neutralAmount: 0, largeOrderThresholdYuan: Number(options.largeOrderThresholdYuan ?? 200000),
    largeOrderCount: 0, largeBuyAmount: 0, largeSellAmount: 0, largeOrderNetFlow: 0, sessionBuckets: [],
    completeness: {status: 'insufficient_coverage', tickAmount: 0, dailyBarAmount: null, deviationPct: null}};
}

function isDbBusy(result) {
  return result?.busy === true || result?.code === 'DB_BUSY' || result?.reason === 'db_busy';
}

const lockErrorMessage = /DuckDBLockTimeoutError|DB_BUSY|cannot access the file|being used by another process|file is already open in|另一个程序正在使用此文件|conflicting lock|could not set lock|database is locked|\bbusy\b|lock.{0,30}time(?:d\s*out|out)|time(?:d\s*out|out).{0,30}lock/i;

function dbBusyResult(error) {
  return {ok: false, found: false, busy: true, code: 'DB_BUSY', statusCode: 503, reason: 'db_busy',
    error: error || '本地证券数据库正被占用，请稍后重试'};
}

const { trySendWarmRequest } = require('./quant-worker-client.cjs');

async function run(operation, symbol, dir, pythonBin, options) {
  const {asOfDate, replayActive, tradeDate, limit, includeRebuilt, largeOrderThresholdYuan} = options;
  const resolving = operation === 'resolve-symbol' || operation === 'search-symbols';
  const env = {...process.env, ...options.env, ...options.handoffEnv,
    PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: engine};
  // Ticks can also read daily bars. Budget both sequential locks for ticks and name lookups.
  const lockWaitMs = 1000 * Math.max(0, Number(env.SRW_DB_LOCK_TIMEOUT_SEC ?? 30));
  const lockCount = resolving || operation === 'ticks' ? 2 : 1;
  const timeoutMs = options.timeoutMs ?? (30000 + lockCount * lockWaitMs);
  const bodyObj = resolving ? {query: symbol, limit} :
    {symbol, asOfDate, replayActive, tradeDate, limit, includeRebuilt, largeOrderThresholdYuan};

  // Route through unified warm daemon unless caller forced Python CLI, injected custom pythonBin,
  // or passed per-request env / lock handoffEnv that the shared daemon process does not inherit.
  const hasCustomEnv = Boolean(
    (options.handoffEnv && Object.keys(options.handoffEnv).length > 0) ||
    (options.env && Object.keys(options.env).length > 0)
  );
  if (!options.forcePythonCli && !options.pythonBin && !hasCustomEnv) {
    const warmFrame = await trySendWarmRequest('phase3-intel', { dataDir: dir, operation, body: bodyObj }, {
      executable: pythonBin,
      cwd: engine,
      env,
      timeoutMs,
    });
    if (warmFrame && warmFrame.data !== undefined) {
      const result = warmFrame.data;
      if (isDbBusy(result)) return result;
      if (result?.ok && typeof result[resolving ? 'found' : 'available'] === 'boolean') {
        return result;
      }
    }
  }

  const input = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(pythonBin, ['-B', '-m', 'quant_engine', 'phase3-intel', operation, '--data-dir', dir], {
      cwd: engine, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env,
    }, (err, stdout, stderr) => {
      if (err) {
        if (stderr) err.stderr = stderr;
        return reject(err);
      }
      try {
        const result = JSON.parse(stdout);
        if (isDbBusy(result)) return resolve(result);
        if (!result?.ok || typeof result[resolving ? 'found' : 'available'] !== 'boolean') {
          throw new Error('无效的本地查询响应');
        }
        resolve(result);
      } catch (e) { reject(e); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

async function queryLocalSymbols(operation, rawQuery, options = {}) {
  try {
    const config = loadSavedQuantConfigReadOnly(options);
    const dir = resolveIntelDataDirReadOnly(options, config);

    // 1) 若磁盘存在完整 security_lookup.json 快照，优先无锁直接命中（完全脱离 DuckDB 锁与 Python 子进程，零创建副作用）
    // 注意：仅靠单次查询累积的零散内存缓存不是完整字典，不可在无磁盘快照时截断 search-symbols 或掩盖 bad pythonBin / DuckDB 元数据。
    const hasSnapshot = hasSecurityLookupSnapshotReadOnly(dir);
    if (hasSnapshot) {
      if (operation === 'resolve-symbol') {
        const snapHit = lookupSecurityInSnapshotReadOnly(rawQuery, { dataDir: dir });
        if (snapHit?.found) return snapHit;
        return { ok: true, found: false, reason: 'not_in_snapshot' };
      } else if (operation === 'search-symbols') {
        const snapItems = searchSecurityInSnapshotReadOnly(rawQuery, { dataDir: dir, limit: options.limit });
        if (snapItems.length > 0) {
          return { ok: true, found: true, items: snapItems, source: 'security_lookup_snapshot' };
        }
        if (String(rawQuery || '').trim()) {
          return { ok: true, found: false, items: [], reason: 'not_in_snapshot' };
        }
      }
    }

    const existingDbs = ['market.duckdb', 'fundamentals.duckdb']
      .map((file) => path.join(dir, 'duckdb', file))
      .filter((p) => fs.existsSync(p));
    if (existingDbs.length === 0) {
      return operation === 'search-symbols'
        ? { ok: true, found: false, items: [], reason: 'missing' }
        : { ok: true, found: false, reason: 'missing' };
    }

    // 2) 若同进程后台正在对 DuckDB 执行写入，先查内存兜底缓存，未命中则无锁降级返回 write_busy_skipped（绝不阻塞或误报 503）
    if (isDbWriteLocked(existingDbs)) {
      if (operation === 'resolve-symbol') {
        const memHit = lookupSecurityInSnapshotReadOnly(rawQuery, { dataDir: dir });
        if (memHit?.found) return memHit;
      } else if (operation === 'search-symbols') {
        const memItems = searchSecurityInSnapshotReadOnly(rawQuery, { dataDir: dir, limit: options.limit });
        if (memItems.length > 0) {
          return { ok: true, found: true, items: memItems, source: 'security_lookup_snapshot' };
        }
      }
      return operation === 'search-symbols'
        ? { ok: true, found: false, items: [], reason: 'write_busy_skipped' }
        : { ok: true, found: false, reason: 'write_busy_skipped' };
    }

    const result = await run(operation, rawQuery, dir, resolveIntelPythonBinReadOnly(options, config), options);
    if (isDbBusy(result)) {
      return dbBusyResult(result.error);
    }
    if (result?.ok) {
      if (operation === 'resolve-symbol' && result.found && result.symbol) {
        recordSecurityLookupEntriesInMemory(dir, [result]);
      } else if (operation === 'search-symbols' && Array.isArray(result.items) && result.items.length > 0) {
        recordSecurityLookupEntriesInMemory(dir, result.items);
      }
    }
    return result;
  } catch (err) {
    const message = String(err?.stderr || err?.message || err || '').trim();
    if (isDbBusy(err) || (!['ENOENT', 'EACCES', 'EPERM'].includes(err?.code) && lockErrorMessage.test(message))) {
      return dbBusyResult(message);
    }
    return operation === 'search-symbols'
      ? { ok: true, found: false, items: [], reason: 'unavailable' }
      : { ok: true, found: false, reason: 'unavailable' };
  }
}

const resolveLocalSymbolReadOnly = (raw, options = {}) => queryLocalSymbols('resolve-symbol', raw, options);
const searchLocalSymbolsReadOnly = (raw, options = {}) => queryLocalSymbols('search-symbols', raw, options);

async function query(operation, raw, options = {}) {
  const symbol = normalizeCnIntelSymbol(raw);
  const empty = reason => emptyIntel(operation, symbol, options, reason);
  if (!symbol) return empty('non_cn_market');
  if (options.replayActive && !options.asOfDate && !(operation === 'ticks' && options.tradeDate)) {
    return empty('replay_missing_as_of_date');
  }
  try {
    const config = loadSavedQuantConfigReadOnly(options);
    const dir = resolveIntelDataDirReadOnly(options, config);
    const file = operation === 'qa' ? 'corporate_intel.duckdb' : 'ticks.duckdb';
    if (!options.forcePythonCli && !fs.existsSync(path.join(dir, 'duckdb', file)) &&
        !(operation === 'ticks' && fs.existsSync(path.join(dir, 'ticks')))) {
      const cutoff = parseIntelCutoff(options.asOfDate);
      if (options.asOfDate && !cutoff) return empty(options.replayActive ? 'replay_missing_as_of_date' : 'invalid_as_of_date');
      if (operation === 'ticks' && options.tradeDate) {
        if (options.tradeDate.length !== 10 || !parseIntelCutoff(options.tradeDate)) return empty('invalid_trade_date');
        if (cutoff && options.tradeDate > cutoff.day) return empty('trade_date_after_as_of');
      }
      return empty('missing');
    }
    const result = await run(operation, symbol, dir, resolveIntelPythonBinReadOnly(options, config), options);
    return isDbBusy(result) ? {...empty('db_busy'), ...result, ok:false, code:'DB_BUSY', statusCode:503, retryable:true} : result;
  } catch (err) {
    const error = String(err.stderr || err.message || err);
    if (isDbBusy(err) || (!['ENOENT', 'EACCES', 'EPERM'].includes(err.code) && lockErrorMessage.test(error))) {
      return {...empty('db_busy'), ...dbBusyResult(error), retryable:true};
    }
    return {...empty('unavailable'), error};
  }
}

const queryInvestorQaVersions = (symbol, options) => query('qa', symbol, options);
const queryTickSummary = (symbol, options) => query('ticks', symbol, options);
async function queryCompanyLocalIntel(raw, options = {}) {
  const symbol = normalizeCnIntelSymbol(raw);
  const [investorQaVersions, tickSummary] = await Promise.all([
    queryInvestorQaVersions(symbol, options), queryTickSummary(symbol, options),
  ]);
  const busy = [investorQaVersions, tickSummary].find(isDbBusy);
  return {ok: !busy, ...(busy && {code:'DB_BUSY', statusCode:503, retryable:true, error:busy.error}),
    symbol, asOfDate: options.asOfDate || null, replayActive: options.replayActive === true,
    investorQaVersions, tickSummary};
}
module.exports = {loadSavedQuantConfigReadOnly, resolveIntelDataDirReadOnly, resolveIntelPythonBinReadOnly,
  normalizeCnIntelSymbol, resolveLocalSymbolReadOnly, searchLocalSymbolsReadOnly, queryInvestorQaVersions, queryTickSummary,
  queryCompanyLocalIntel, emptyIntel, parseIntelCutoff, resolvePacketReplayCutoff, resolveReplayDates, visibleByCutoff, isDbBusy, dbBusyResult};
