'use strict';
const path = require('node:path');
const { execFile, spawn, spawnSync } = require('node:child_process');

const iterationLedger = require('./strategy-iteration-ledger.cjs');
const {getActiveProjectRootReadOnly, resolveStateDirNoCreate} = require('./app-paths.cjs');

const IS_WIN = process.platform === 'win32';
const activePhase2Children = new Map();

function killPhase2ChildTree(pid, { onExit = false } = {}) {
  if (!pid || !Number.isFinite(pid)) return;
  const fallbackKill = () => {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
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
      killer.once('close', (code) => { if (code !== 0) fallbackKill(); });
      killer.unref?.();
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        fallbackKill();
      }
    }
  } catch {
    fallbackKill();
  }
}

function registerPhase2Child(child) {
  if (!child || !child.pid) return () => {};
  activePhase2Children.set(child, { pid: child.pid });
  const unregister = () => {
    activePhase2Children.delete(child);
  };
  child.once('exit', unregister);
  child.once('close', unregister);
  child.once('error', unregister);
  return unregister;
}

process.on('exit', () => {
  for (const [child, entry] of activePhase2Children.entries()) {
    if (!entry?.pid || child.exitCode !== null) continue;
    killPhase2ChildTree(entry.pid, { onExit: true });
  }
  activePhase2Children.clear();
});

function invokeResearch(command, request, options = {}, dispatch = (body, opts) => invoke(command, null, body, opts)) {
  const body = {...request.screener, ...request.portfolio, ...request};
  function reject(code, message, statusCode = 400) {
    throw Object.assign(new Error(message), {code, statusCode});
  }
  if (body.isFinalHoldoutUnseal === true)
    reject('HOLDOUT_UNSEAL_BACKTEST_ONLY', '仅正式终审回测可使用留出集');
  if (!body.strategyFamilyId) return dispatch(body, options);
  const stateDir = options.stateDir || resolveStateDirNoCreate();
  const workspaceRoot = path.resolve(options.workspaceRoot || getActiveProjectRootReadOnly());
  const family = iterationLedger.getFamily(body.strategyFamilyId, {stateDir, workspaceRoot});
  if (family.unsealHistory || family.status === 'unsealed') reject('HOLDOUT_ALREADY_UNSEALED', '该家族已完成终审', 409);
  if (family.unsealReservation || family.status === 'unseal_reserved') reject('HOLDOUT_ALREADY_RESERVED', '该家族已占用终审名额', 409);
  if (family.stopRecommended || family.status === 'stopped') reject('ITERATION_STOPPED', '策略家族已停止开发', 409);
  const scope = command === 'factor-pilot'
    ? {market:'CN', universeId:'hs300'}
    : iterationLedger.extractSpecFamilyScope({...body, market:body.market || 'CN',
        universeId:body.universeId || body.universe, universeMode:'panel_quant'});
  iterationLedger.assertRunMatchesFamilyScope(family, scope);
  if (scope.universeId === 'all') scope.universeId = 'duckdb_all';
  if (body.evaluateHoldout === true) reject('HOLDOUT_UNSEAL_BACKTEST_ONLY', '因子研究仅可使用家族开发窗');
  const end = body.devEndDate || body.endDate;
  for (const date of new Set([end, ...[body.endDate, body.asOfDate].filter(Boolean)]))
    iterationLedger.validateDevWindow(body.startDate, date, family.holdoutStartDate);
  return dispatch({...body, ...scope, holdoutStartDate:family.holdoutStartDate},
    {...options, stateDir, workspaceRoot});
}

const { trySendWarmRequest } = require('./quant-worker-client.cjs');

async function invoke(command, operation, body, options = {}) {
  // Lazy resolution also permits the legacy bridge to re-export these functions.
  const {resolvePythonExecutable, getDataDirReadOnly} = require('./quant-bridge.cjs');
  const executable = resolvePythonExecutable(process.env.SRW_PYTHON_BIN || null);
  if (!executable.found) throw new Error(executable.reason);
  const dataDir = getDataDirReadOnly(options.dataDir);
  const stateDir = options.stateDir || process.env.SRW_STATE_DIR || dataDir;
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    ...(options.workspaceRoot && { SRW_FAMILY_WORKSPACE_ROOT: options.workspaceRoot }),
  };

  // Route through unified multi-slot warm daemon first (falls back cleanly if unavailable)
  const warmPayload = {
    dataDir,
    stateDir,
    ...(operation ? { operation } : {}),
    body,
    ...(options.workspaceRoot ? { env: { SRW_FAMILY_WORKSPACE_ROOT: options.workspaceRoot } } : {}),
  };
  const warmFrame = await trySendWarmRequest(command, warmPayload, {
    executable: executable.executable,
    cwd: path.resolve(__dirname, '../quant_engine'),
    env,
    timeoutMs: options.timeoutMs || 300000,
  });
  if (warmFrame && warmFrame.data !== undefined) {
    const result = warmFrame.data;
    if (result && result.ok) return result;
    if (result && result.ok === false) {
      const message = result.error || result.msg || '量化进程未返回结果';
      const unknownCalendar = message === 'LIVE_FREEZE_UNKNOWN_CALENDAR';
      const detail = unknownCalendar ? '该市场当年的交易日历尚未核验，仅可使用事后重建（rebuilt）。' : message;
      throw Object.assign(new Error(detail), {
        code: unknownCalendar ? message : result.code,
        statusCode: result.statusCode || (message.includes('IMMUTABLE') ? 409 : 400),
      });
    }
  }

  const args = ['-m','quant_engine',command,...(operation ? [operation] : []),
    '--data-dir',dataDir,'--state-dir',stateDir];
  const input = JSON.stringify(body);
  return new Promise((resolve,reject) => {
    const child = execFile(executable.executable,args,{
      cwd:path.resolve(__dirname,'../quant_engine'),windowsHide:true,timeout:options.timeoutMs || 300000,
      encoding:'utf8',maxBuffer:64*1024*1024,env,
    },(error,stdout,stderr) => {
      if (error?.killed && child.pid) {
        killPhase2ChildTree(child.pid);
      }
      let result;
      try { result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1)); } catch { /* Process startup errors use stderr. */ }
      if (error || !result?.ok) {
        const message = result?.error || result?.msg || stderr.trim() || error?.message || '量化进程未返回结果';
        const unknownCalendar = message === 'LIVE_FREEZE_UNKNOWN_CALENDAR';
        const detail = unknownCalendar ? '该市场当年的交易日历尚未核验，仅可使用事后重建（rebuilt）。' : message;
        reject(Object.assign(new Error(detail), {
          code:unknownCalendar ? message : result?.code,
          statusCode:result?.statusCode || (message.includes('IMMUTABLE') ? 409 : 400),
        }));
      } else resolve(result);
    });
    registerPhase2Child(child);
    child.stdin.on('error',error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input);
  });
}
const ledger = op => (body,options) => invoke('frozen-ledger',op,body,options);
module.exports = {
  runFactorOrthogonality:(body,options,dispatch) => invokeResearch('factor-orthogonality',body,options,dispatch),
  runMom20Breakout20Pilot:(body,options,dispatch) => invokeResearch('factor-pilot',body,options,dispatch),
  freezeRankingLedger:ledger('freeze'),listFrozenRankingBatches:ledger('list'),
  getFrozenRankingBatch:ledger('get'),backfillFrozenRankingMaturity:ledger('backfill'),
  getFrozenRankingAnomalies:ledger('anomalies'),
};
