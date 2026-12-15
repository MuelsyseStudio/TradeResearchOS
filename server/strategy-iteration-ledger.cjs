'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const LOCK_STALE_MS = 30_000;
const LOCK_DEFAULT_TIMEOUT_MS = 30_000;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
let warnedSqliteLockFallback = false;

function getDatabaseSync() {
  try {
    const mod = require('node:sqlite');
    return typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Math.min(250, Math.trunc(Number(ms) || 10)));
  try {
    Atomics.wait(SLEEP_ARR, 0, 0, waitMs);
  } catch {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      // spin fallback
    }
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function tryClearStaleLock(lockPath) {
  try {
    const st = fs.statSync(lockPath);
    const ageMs = Date.now() - st.mtimeMs;
    let ownerPid = null;
    try {
      const content = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      ownerPid = content?.pid;
    } catch {
      // unparseable lock file: wait until LOCK_STALE_MS before reclaiming
    }
    if (ownerPid != null) {
      if (isPidAlive(ownerPid)) return false;
      if (ageMs < 50) return false;
    } else if (ageMs < LOCK_STALE_MS) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function renameSyncWithRetry(src, dest) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 4) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function withFileLockFallback(target, opts, work) {
  if (!warnedSqliteLockFallback) {
    warnedSqliteLockFallback = true;
    console.warn(
      '[SRW strategy-iteration-ledger] 当前环境未启用内置 node:sqlite，已降级为原子文件锁（.lock）保障跨进程互斥。'
    );
  }
  const lockPath = target + '.lock';
  const timeoutMs = Math.max(50, Number(opts?.lockTimeoutMs) || LOCK_DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        tryClearStaleLock(lockPath);
        if (Date.now() >= deadline) {
          fail('LEDGER_LOCK_TIMEOUT', '策略迭代台账文件锁获取超时', 503);
        }
        sleepSyncMs(12);
        continue;
      }
      throw err;
    }
  }
  try {
    return work();
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch {
      // ignore close errors
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore unlock errors
    }
  }
}
const universeAliases = new Map(Object.entries(require('./routes/universe-scope-aliases.json')));
const { getActiveProjectRootReadOnly, resolveStateSubDirNoCreate } = require('./app-paths.cjs');

function fail(code, message, statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000') ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)
    fail('INVALID_DATE_WINDOW', '日期必须为有效日历日');
  return value;
}
function validateDevWindow(startDate, endDate, holdoutStartDate) {
  [startDate, endDate, holdoutStartDate].forEach(date);
  if (startDate > endDate) fail('INVALID_DATE_WINDOW', '开发窗起日超过止日');
  if (endDate >= holdoutStartDate) fail('HOLDOUT_WINDOW_OVERLAP', '开发窗止日必须早于留出集起日');
  return { ok: true, startDate, endDate, holdoutStartDate };
}
function stripHoldoutCrossingLabels(rows, holdoutStartDate, forwardDays, { dateCol = 'trade_date', calendarDates } = {}) {
  date(holdoutStartDate);
  if (!Number.isSafeInteger(forwardDays) || forwardDays < 1) fail('INVALID_HORIZON', 'forwardDays 必须为正整数');
  const calendar = calendarDates ? [...new Set(calendarDates.map(date))].sort() : null;
  const index = new Map(calendar?.map((v, i) => [v, i]));
  const signal = row => date(typeof row === 'string' ? row : row[dateCol]);
  const filtered = rows.filter(row => {
    const day = signal(row);
    if (day >= holdoutStartDate) return false;
    if (calendar) {
      const end = calendar[index.get(day) + forwardDays];
      return Boolean(end && end < holdoutStartDate);
    }
    const end = new Date(day);
    let remaining = forwardDays;
    while (remaining > 0 && end.toISOString().slice(0, 10) < holdoutStartDate) {
      end.setUTCDate(end.getUTCDate() + 1);
      if (![0, 6].includes(end.getUTCDay())) remaining--;
    }
    return end.toISOString().slice(0, 10) < holdoutStartDate;
  });
  return { filtered, metadata: { originalCount: rows.length, keptCount: filtered.length, strippedCount: rows.length - filtered.length,
    lastAllowedSignalDate: filtered.map(signal).sort().at(-1) || null } };
}
const uuid = prefix => prefix + randomUUID().replaceAll('-', '');
function required(p, keys) {
  for (const k of keys.split(' ')) if (typeof p[k] !== 'string' || !p[k].trim()) fail('INVALID_RECORD', '缺少 ' + k);
}
const pick = (p, keys) => Object.fromEntries(keys.split(' ').filter(k => k in p).map(k => [k, p[k]]));
function file(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const wsCtx =
    (options.workspaceContext && typeof options.workspaceContext === 'object' ? options.workspaceContext : null) ||
    (options.workspace && typeof options.workspace === 'object' ? options.workspace : null);
  const stateDir = options.stateDir || wsCtx?.stateDir;
  const dir = stateDir ? path.join(stateDir, 'quant_iteration_ledger') : resolveStateSubDirNoCreate('quant_iteration_ledger');
  const rawRoot = options.workspaceRoot || wsCtx?.workspaceRoot || getActiveProjectRootReadOnly() || process.cwd();
  const key = path.resolve(rawRoot);
  return path.join(dir, createHash('sha256').update(key).digest('hex') + '.json');
}
function listFamilies(opts) {
  try { return JSON.parse(fs.readFileSync(file(opts), 'utf8')).families; }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
}
function getFamily(id, opts) {
  return listFamilies(opts).find(f => f.strategyFamilyId === id) || fail('FAMILY_NOT_FOUND', '策略家族不存在', 404);
}
function mutate(opts, fn) {
  const target = file(opts);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const runWrite = () => {
    const tmp = target + '.' + randomUUID() + '.tmp';
    try {
      const families = listFamilies(opts);
      const value = fn(families);
      fs.writeFileSync(tmp, JSON.stringify({ families }), { flag: 'wx', flush: true });
      renameSyncWithRetry(tmp, target);
      return value;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) {
    return withFileLockFallback(target, opts, runWrite);
  }
  const db = new DatabaseSync(target + '.gate');
  try {
    db.exec('PRAGMA busy_timeout=30000; BEGIN IMMEDIATE');
    const value = runWrite();
    db.exec('COMMIT');
    return value;
  } finally {
    db.close();
  }
}
function canonicalUniverseScopeId(id) {
  const key = String(id ?? '').trim().toLowerCase();
  return universeAliases.get(key) ?? key;
}

function normalizeFamilyScope({market, universeId, universeMode}) {
  const mode = String(universeMode ?? '').trim().toLowerCase();
  return {market: String(market ?? '').trim().toUpperCase(),
    universeId: String(universeId ?? '').trim().toLowerCase() || (mode === 'panel_quant' ? 'duckdb_all' : mode)};
}

function extractSpecFamilyScope(spec) {
  const mode = String(spec.universeMode || '').trim().toLowerCase();
  const named = [spec.universeId, ...(mode === 'explicit' ? [] : [spec.portfolio?.universeId, spec.screener?.universeId])]
    .find(value => typeof value === 'string' && value.trim());
  return normalizeFamilyScope({market:spec.market, universeId:named,
    universeMode:mode || (spec.strategyMode === 'quant_multi_factor' ? 'panel_quant' : 'explicit')});
}

function assertRunMatchesFamilyScope(family, candidate) {
  const expected = normalizeFamilyScope(family);
  const actual = normalizeFamilyScope({market:candidate.market, universeId:candidate.universeId});
  if (!actual.market || !actual.universeId || expected.market !== actual.market ||
      canonicalUniverseScopeId(expected.universeId) !== canonicalUniverseScopeId(actual.universeId))
    fail('FAMILY_SCOPE_MISMATCH', '回测市场或股票池与策略家族登记范围不一致', 409);
  return actual;
}

function symbolsDigest(symbols) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify([...new Set(symbols)].sort())).digest('hex');
}

function verifiedSymbolScope(record, universeId) {
  const {actualSymbols, actualSymbolsDigest, universeResolutionMode} = record;
  const named = !['custom','explicit','duckdb_all','cn_all','all','screener'].includes(universeId);
  const historical = ['historical_intervals','historical_snapshots','static_members','subset_override'];
  if (!Array.isArray(actualSymbols) || !actualSymbols.length || actualSymbols.some(s => typeof s !== 'string' || !s.trim()) ||
      !isDeepStrictEqual([...new Set(actualSymbols)].sort(), actualSymbols) ||
      actualSymbolsDigest !== symbolsDigest(actualSymbols) ||
      !(universeId === 'cn_all' ? [...historical, 'explicit', 'duckdb_all'] :
        named ? historical : ['explicit','duckdb_all']).includes(universeResolutionMode))
    fail('FAMILY_SCOPE_MISMATCH', '实际标的集合、指纹或成分来源与登记范围不符', 409);
  return {actualSymbols, actualSymbolsDigest, universeResolutionMode};
}

function createFamily(p, opts) {
  required(p, 'name hypothesis universeId market');
  date(p.holdoutStartDate);
  const stamp = new Date().toISOString();
  const family = { ...pick(p, 'name hypothesis holdoutStartDate'), ...normalizeFamilyScope(p), strategyFamilyId: uuid('fam_'),
    createdAt: stamp, updatedAt: stamp, status: 'active', rounds: [], unsealReservation: null, unsealHistory: null, negativeKnowledge: [],
    stopRecommended: false, stopReasons: [], consecutiveNonImprovingRounds: 0, totalRounds: 0 };
  if (['custom','explicit'].includes(family.universeId) && (p.symbols != null || p.symbolsDigest != null)) {
    if (p.symbols != null) {
      if (!Array.isArray(p.symbols) || !p.symbols.length) fail('INVALID_RECORD', '登记标的列表不能为空');
      const proof = require('./quant-bridge.cjs').normalizeFamilySymbols(family.market, p.symbols);
      family.symbols = proof.actualSymbols;
      family.symbolsDigest = proof.actualSymbolsDigest;
    }
    if (p.symbolsDigest != null) {
      if (!/^sha256:[0-9a-f]{64}$/.test(p.symbolsDigest) || (family.symbolsDigest && family.symbolsDigest !== p.symbolsDigest))
        fail('INVALID_RECORD', '登记标的列表与指纹不符');
      family.symbolsDigest = p.symbolsDigest;
    }
  }
  return mutate(opts, families => { families.push(family); return family; });
}
function update(id, opts, fn) {
  return mutate(opts, families => {
    const f = families.find(f => f.strategyFamilyId === id);
    if (!f) fail('FAMILY_NOT_FOUND', '策略家族不存在', 404);
    if (f.unsealHistory) fail('HOLDOUT_ALREADY_UNSEALED', '该策略家族已终审解封', 409);
    const stamp = new Date().toISOString();
    fn(f, stamp);
    f.updatedAt = stamp;
    return f;
  });
}
function appendRound(id, p, opts) {
  return update(id, opts, (f, stamp) => {
    assertSlotAvailable(f);
    if (f.status !== 'active') fail('ITERATION_STOPPED', '该家族已停止开发', 409);
    if ('market' in p || 'universeId' in p) assertRunMatchesFamilyScope(f, p);
    if (f.symbolsDigest && p.actualSymbolsDigest !== f.symbolsDigest)
      fail('FAMILY_SCOPE_MISMATCH', '开发轮次标的与家族登记不符', 409);
    validateDevWindow(p.devStartDate, p.devEndDate, f.holdoutStartDate);
    required(p, 'runId hypothesis variableChanged strategyDigest paramsDigest dataDigest');
    if (!['improved','flat','regressed','rejected_invalid'].includes(p.verdict) ||
        !p.metrics || typeof p.metrics !== 'object' || Array.isArray(p.metrics)) fail('INVALID_RECORD', '需要有效的判定与指标');
    const row = { ...pick(p, 'runId hypothesis variableChanged devStartDate devEndDate strategyDigest paramsDigest dataDigest metrics verdict failureCategory excludedParamRange falsifiedHypothesis notes'),
      roundNo: f.rounds.length + 1, roundId: uuid('rnd_'), parentRoundId: f.rounds.at(-1)?.roundId || null, createdAt: stamp };
    f.rounds.push(row);
    f.totalRounds = f.rounds.length;
    const lastImproved = f.rounds.findLastIndex(r => r.verdict === 'improved');
    f.consecutiveNonImprovingRounds = f.totalRounds - 1 - lastImproved;
    if (p.verdict !== 'improved') f.negativeKnowledge.push(row);
    f.stopReasons = [];
    if (f.consecutiveNonImprovingRounds >= 2) f.stopReasons.push('consecutive_non_improving_2');
    if (f.totalRounds >= 8) f.stopReasons.push('max_rounds_8');
    f.stopRecommended = f.stopReasons.length > 0;
    if (f.stopRecommended) f.status = 'stopped';
  });
}
function assertSlotAvailable(family) {
  if (family.unsealReservation) fail('HOLDOUT_ALREADY_RESERVED', '该策略家族的唯一终审名额已占用', 409);
}

function validateFinalWindow(start, end, holdout) {
  if (date(start) < date(holdout) || date(end) < start)
    fail('INVALID_DATE_WINDOW', '终审日期必须在锁定的留出期内');
}

function reserveFinalHoldoutUnseal(p, opts) {
  const family = update(p.familyId, opts, (f, stamp) => {
    assertSlotAvailable(f);
    required(p, 'runId strategyDigest paramsDigest specDigest');
    validateFinalWindow(p.holdoutStartDate, p.holdoutEndDate, f.holdoutStartDate);
    if (p.holdoutStartDate !== f.holdoutStartDate) fail('INVALID_DATE_WINDOW', '留出期起日与家族记录不符');
    const scope = assertRunMatchesFamilyScope(f, {market:p.market, universeId:p.universeId});
    const proof = verifiedSymbolScope(p, scope.universeId);
    if (f.symbolsDigest && f.symbolsDigest !== proof.actualSymbolsDigest)
      fail('FAMILY_SCOPE_MISMATCH', '终审标的与家族登记不符', 409);
    f.unsealReservation = {
      ...scope, ...proof,
      ...pick(p, 'runId strategyDigest paramsDigest specDigest holdoutStartDate holdoutEndDate'),
      reservationToken: uuid('unseal_'), status: 'reserved', reservedAt: stamp, completedAt: null,
      sourceDataDir: p.sourceDataDir || null, inputVersion: p.inputVersion || null,
      requestedBy: p.requestedBy || null, error: null,
    };
    f.status = 'unseal_reserved';
  });
  return { family, reservation: family.unsealReservation };
}

function unverified() {
  fail('UNVERIFIED_HOLDOUT_RUN', '终审报告与运行前冻结的记录不符', 409);
}

function recordFinalHoldoutRunOutcome(p, opts) {
  return update(p.familyId, opts, (f, stamp) => {
    const r = f.unsealReservation;
    if (!r || r.status !== 'reserved' || p.reservationToken !== r.reservationToken || p.runId !== r.runId) unverified();
    if (!['completed', 'failed'].includes(p.status)) fail('INVALID_RECORD', '终审运行状态无效');
    if (p.status === 'completed') {
      required(p, 'dataDigest manifestStrategyDigest manifestParamsDigest');
      if (!p.metrics || typeof p.metrics !== 'object' || Array.isArray(p.metrics)) fail('INVALID_RECORD', '终审报告缺少指标');
    }
    Object.assign(r, pick(p, 'status dataDigest manifestStrategyDigest manifestParamsDigest manifestSpecDigest metrics'),
      { completedAt: p.completedAt || stamp, error: p.error || null });
  });
}

function finalizeFinalHoldoutUnseal(p, opts) {
  return update(p.familyId, opts, (f, stamp) => {
    const r = f.unsealReservation;
    const keys = ['reservationToken', 'runId', 'strategyDigest', 'paramsDigest', 'specDigest',
      'holdoutStartDate', 'holdoutEndDate', 'dataDigest'];
    if (!r || r.status !== 'completed' || keys.some(k => r[k] !== p[k]) ||
        p.codeDigest !== r.manifestStrategyDigest ||
        !isDeepStrictEqual(r.metrics, p.metrics)) unverified();
    assertRunMatchesFamilyScope(f, p);
    assertRunMatchesFamilyScope(r, p);
    if (!isDeepStrictEqual(verifiedSymbolScope(p, r.universeId), verifiedSymbolScope(r, r.universeId))) unverified();
    if (typeof p.passed !== 'boolean') fail('INVALID_RECORD', '终审需要通过判定');
    f.unsealHistory = { ...pick(r, 'runId reservationToken sourceDataDir inputVersion market universeId actualSymbols actualSymbolsDigest universeResolutionMode strategyDigest paramsDigest specDigest dataDigest manifestSpecDigest manifestStrategyDigest manifestParamsDigest metrics holdoutStartDate holdoutEndDate'),
      codeDigest: r.manifestStrategyDigest, passed: p.passed, notes: p.notes ?? '', unsealedAt: stamp };
    f.status = 'unsealed';
  });
}

function unsealHoldout(id, p, opts) {
  return finalizeFinalHoldoutUnseal({ ...p, familyId: id }, opts);
}

module.exports = { symbolsDigest, verifiedSymbolScope, normalizeFamilyScope, canonicalUniverseScopeId, extractSpecFamilyScope, assertRunMatchesFamilyScope, validateDevWindow, validateFinalWindow, stripHoldoutCrossingLabels, listFamilies, getFamily,
  createFamily, appendRound, unsealHoldout, reserveFinalHoldoutUnseal, recordFinalHoldoutRunOutcome, finalizeFinalHoldoutUnseal };
