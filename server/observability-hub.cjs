'use strict';

/**
 * 全局行情与数据可观测聚合中心（server/observability-hub.cjs）
 *
 * 聚合 5 大管道数据源为单一 JSON 契约：
 * 1. job-runner.cjs：后台异步任务（内存 50 / 磁盘 80 + retry/cancel）
 * 2. scheduler-service.cjs：定时巡检与盘后采集状态、nextRunAt 与近期日志
 * 3. delayed-backfill-service.cjs：滞后 6 槽位回填状态与一键补采触发
 * 4. quant-bridge.cjs / DuckDB sync_checkpoints：本地行情仓断点进度（只读非阻塞）
 * 5. data-source-router.cjs：通道健康近 15 分钟滑动窗口统计与降级判定
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { APP_ROOT, PATHS, getActiveProjectRootReadOnly } = require('./app-paths.cjs');
const defaultJobRunner = require('./job-runner.cjs');
const defaultSchedulerService = require('./scheduler-service.cjs');
const defaultDelayedBackfillService = require('./delayed-backfill-service.cjs');
const defaultQuantBridge = require('./quant-bridge.cjs');
const defaultDataSourceRouter = require('./data-source-router.cjs');
const defaultAiUsageLedger = require('./ai-usage-ledger.cjs');
const { withDbHandoffLock } = require('./duckdb-lock-manager.cjs');
const {
  getLocalClockParts,
  isMarketTradingDay,
  getNextTradingDay,
} = require('./equity-session-calendar.cjs');

const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');

const BACKFILL_SLOT_KEYS = [
  'dr001',
  'pbcOmo',
  'lhb',
  'marginMarket',
  'marginStocks',
  'etfOfficialShares',
];

const VALID_JOB_MODULES = new Set(['quant', 'kb', 'scheduler', 'backfill', 'other']);

function isValidCalendarDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function classifyJobModule(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (!k) return 'other';
  if (k.startsWith('quant_')) return 'quant';
  if (
    k === 'daily_review' ||
    k === 'ingest_methodology' ||
    k === 'ingest_cognition' ||
    k === 'judgment_draft' ||
    k === 'intel_digest' ||
    k.startsWith('kb_') ||
    k.startsWith('ingest_')
  ) {
    return 'kb';
  }
  if (k.startsWith('scheduler_') || k.startsWith('anchor_')) return 'scheduler';
  if (k.startsWith('backfill_') || k === 'delayed_backfill') return 'backfill';
  return 'other';
}

function normalizeJobStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'running' || s === 'queued' || s === 'completed' || s === 'failed' || s === 'cancelled') {
    return s;
  }
  if (s === 'done' || s === 'success') return 'completed';
  if (s === 'error') return 'failed';
  return 'running';
}

function normalizeCheckpointStatus(status, failedCount = 0) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'done' || s === 'completed') return 'done';
  if (s === 'running') return 'running';
  if (s === 'paused') return 'paused';
  if (s === 'partial') return failedCount > 0 ? 'error' : 'paused';
  return 'error';
}

function resolvePythonExecutableQuick(quantBridge) {
  try {
    const cfg = typeof quantBridge?.loadQuantConfig === 'function' ? quantBridge.loadQuantConfig() : {};
    if (cfg?.pythonPath && fs.existsSync(cfg.pythonPath)) return cfg.pythonPath;
  } catch {
    // ignore
  }
  const envPy = String(process.env.SRW_PYTHON_BIN || '').trim();
  if (envPy && fs.existsSync(envPy)) return envPy;
  const winVenv = path.join(APP_ROOT, 'quant_engine', '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(winVenv)) return winVenv;
  const nixVenv = path.join(APP_ROOT, 'quant_engine', '.venv', 'bin', 'python');
  if (fs.existsSync(nixVenv)) return nixVenv;
  try {
    const resolved = typeof quantBridge?.resolvePythonExecutable === 'function'
      ? quantBridge.resolvePythonExecutable()
      : null;
    if (resolved && resolved.executable) return resolved.executable;
  } catch {
    // ignore
  }
  return null;
}

const PY_CHECKPOINT_QUERY = [
  'import json, sys',
  'from pathlib import Path',
  'from quant_engine.storage.duckdb_store import DuckDBStore',
  'db_path = Path(sys.argv[1]).expanduser().resolve()',
  'data_dir = db_path.parent.parent',
  'with DuckDBStore(data_dir, read_only=True) as store:',
  '    if store.missing or store.conn is None:',
  '        print(json.dumps({"ok": True, "checkpoints": []}, ensure_ascii=False))',
  '    else:',
  '        has_cp = store.conn.execute("SELECT count(*) FROM information_schema.tables WHERE table_name = \'sync_checkpoints\'").fetchone()[0]',
  '        rows = []',
  '        if has_cp:',
  '            rows = store.conn.execute("SELECT job_key, universe_id, market, total_symbols, completed_symbols, failed_symbols, last_symbol, status, updated_at FROM sync_checkpoints ORDER BY updated_at DESC LIMIT 30").fetchall()',
  '        out = [{"id": r[0], "universeId": r[1], "market": r[2], "total": int(r[3] or 0), "completed": int(r[4] or 0), "failed": int(r[5] or 0), "lastSymbol": r[6], "rawStatus": r[7], "updatedAt": r[8]} for r in rows]',
  '        print(json.dumps({"ok": True, "checkpoints": out}, ensure_ascii=False))',
].join('\n');

const PY_CALENDAR_QUERY = [
  'import json, sys',
  'from pathlib import Path',
  'from quant_engine.storage.duckdb_store import DuckDBStore',
  'db_path = Path(sys.argv[1]).expanduser().resolve()',
  'data_dir = db_path.parent.parent',
  'with DuckDBStore(data_dir, read_only=True) as store:',
  '    if store.missing or store.conn is None:',
  '        print(json.dumps({"ok": True, "dates": []}, ensure_ascii=False))',
  '    else:',
  '        has_cal = store.conn.execute("SELECT count(*) FROM information_schema.tables WHERE table_name = \'trade_calendar\'").fetchone()[0]',
  '        dates = []',
  '        if has_cal:',
  '            rows = store.conn.execute("SELECT DISTINCT CAST(trade_date AS VARCHAR) AS d FROM trade_calendar WHERE is_open = TRUE AND market = \'CN\' ORDER BY d ASC").fetchall()',
  '            dates = [str(r[0])[:10] for r in rows if r and r[0]]',
  '        print(json.dumps({"ok": True, "dates": dates}, ensure_ascii=False))',
].join('\n');

function sanitizeHubText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/duckdb_all/gi, '本地行情仓全库')
    .replace(/duckdb/gi, '本地行情仓')
    .replace(/sqlite[0-9]*/gi, '本地索引库')
    .replace(/fts5/gi, '全文索引')
    .replace(/kb[\s_-]*v2/gi, '知识索引')
    .replace(/(?<![A-Za-z])ssot/gi, '主库真源')
    .replace(/(?<![A-Za-z])hlg/gi, '深度解析');
}

function buildHubPythonEnv(handoffEnv = {}, timeoutMs = 10000) {
  const existing = process.env.PYTHONPATH || '';
  const pyPath = existing ? `${ENGINE_ROOT}${path.delimiter}${existing}` : ENGINE_ROOT;
  return {
    ...process.env,
    PYTHONPATH: pyPath,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    SRW_DB_LOCK_TIMEOUT_SEC:
      process.env.SRW_DB_LOCK_TIMEOUT_SEC || String(Math.max(2, Math.floor(timeoutMs / 1000) - 1)),
    ...handoffEnv,
  };
}

async function execPythonQueryAsync(pyExe, script, dbPath, timeoutMs = 10000) {
  if (!pyExe || !dbPath || !fs.existsSync(dbPath)) {
    return { ok: false, error: '本地行情仓不可用' };
  }
  const effectiveTimeoutMs = Math.max(2000, Number(timeoutMs) || 10000);
  try {
    return await withDbHandoffLock(
      dbPath,
      { mode: 'read', owner: 'observability-hub-read', timeoutMs: effectiveTimeoutMs },
      async ({ handoffEnv }) =>
        new Promise((resolve) => {
          execFile(
            pyExe,
            ['-B', '-c', script, dbPath],
            {
              cwd: ENGINE_ROOT,
              timeout: effectiveTimeoutMs,
              windowsHide: true,
              maxBuffer: 4 * 1024 * 1024,
              env: buildHubPythonEnv(handoffEnv, effectiveTimeoutMs),
            },
            (err, stdout, stderr) => {
              if (err) {
                const errDetail = sanitizeHubText(
                  String(stderr || err.message || '本地行情仓查询失败')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 240)
                );
                resolve({ ok: false, error: errDetail || '本地行情仓查询失败' });
                return;
              }
              try {
                const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
                const parsed = JSON.parse(line);
                resolve(parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'invalid_json' });
              } catch {
                resolve({ ok: false, error: 'invalid_json' });
              }
            }
          );
        })
    );
  } catch (err) {
    return {
      ok: false,
      error: sanitizeHubText(String(err?.message || '本地行情仓查询失败').slice(0, 240)),
    };
  }
}

function withSourceTimeout(fnOrPromise, timeoutMs = 3000, label = 'source') {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label}_timeout (${timeoutMs}ms)`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve().then(() => (typeof fnOrPromise === 'function' ? fnOrPromise() : fnOrPromise)),
    timeoutPromise,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function computeNextSchedulerRunAt(config, now = new Date()) {
  if (!config || typeof config !== 'object') return null;
  const backfillActive = config.delayedBackfillEnabled !== false;
  const anyActive = Boolean(config.enabled) || backfillActive;
  if (!anyActive) return null;

  const candidates = [];
  const cnClock = getLocalClockParts(now, 'CN');
  const hmNow = cnClock.minutesOfDay;
  const pad2 = (n) => String(n).padStart(2, '0');
  const todayIso = cnClock.dateStr;
  const todayInfo = isMarketTradingDay({ market: 'CN', date: todayIso });
  // On unpublished calendar years (`unknown_calendar`), block automated scheduling instead of guessing open days.
  if (todayInfo.status === 'unknown_calendar') return null;
  const isTradingDayNow = Boolean(todayInfo.isTradingDay);
  const pollIntervalMs = Math.max(5000, Number(config.pollIntervalMs) || 60 * 1000);
  const clampInt = (val, fallback, min, max) =>
    Number.isFinite(Number(val)) ? Math.max(min, Math.min(max, Math.trunc(Number(val)))) : fallback;

  const shanghaiDateAt = (isoDate, hour, minute) =>
    new Date(`${isoDate}T${pad2(hour)}:${pad2(minute)}:00+08:00`);

  const nextTradingDayAt = (hour, minute) => {
    const h = clampInt(hour, 15, 0, 23);
    const m = clampInt(minute, 0, 0, 59);
    if (isTradingDayNow && h * 60 + m > hmNow) {
      return shanghaiDateAt(todayIso, h, m);
    }
    const nextTd = getNextTradingDay({ market: 'CN', date: todayIso, inclusive: false });
    if (nextTd.ok && nextTd.date) {
      return shanghaiDateAt(nextTd.date, h, m);
    }
    return null;
  };

  const nextCnTradingWindowAt = (minTs) => {
    const start = new Date(minTs);
    const startClock = getLocalClockParts(start, 'CN');
    const startInfo = isMarketTradingDay({ market: 'CN', date: startClock.dateStr });
    if (startInfo.status === 'unknown_calendar') return null;
    if (startInfo.isTradingDay) {
      const hm = startClock.minutesOfDay;
      if ((hm >= 570 && hm <= 692) || (hm >= 780 && hm <= 902)) {
        return start;
      }
      if (hm < 570) {
        return shanghaiDateAt(startClock.dateStr, 9, 30);
      }
      if (hm > 692 && hm < 780) {
        return shanghaiDateAt(startClock.dateStr, 13, 0);
      }
    }
    const nextTd = getNextTradingDay({ market: 'CN', date: startClock.dateStr, inclusive: false });
    if (nextTd.ok && nextTd.date) {
      return shanghaiDateAt(nextTd.date, 9, 30);
    }
    return null;
  };

  if (config.enabled && config.intradayScanEnabled) {
    const intervalMs = Math.max(1, Number(config.intradayIntervalMin) || 15) * 60 * 1000;
    const lastTs = config.lastIntradayScanAt ? new Date(config.lastIntradayScanAt).getTime() : 0;
    const baseNext = Number.isFinite(lastTs) && lastTs > 0 ? Math.max(now.getTime() + 60000, lastTs + intervalMs) : now.getTime() + intervalMs;
    const nextIntraday = nextCnTradingWindowAt(baseNext);
    if (nextIntraday) candidates.push(nextIntraday);
  }
  if (config.enabled && (config.postMarketSnapshotEnabled || config.dailySnapshotEnabled)) {
    const targetH = clampInt(config.postMarketHour, 15, 0, 23);
    const targetM = clampInt(config.postMarketMinute, 12, 0, 59);
    const targetHm = targetH * 60 + targetM;
    const lastSnapshotDate = String(config.lastPostMarketDate ?? config.lastDailySnapshotDate ?? '')
      .trim()
      .slice(0, 10);
    if (isTradingDayNow && hmNow >= targetHm && lastSnapshotDate !== todayIso) {
      candidates.push(new Date(now.getTime() + pollIntervalMs));
    } else {
      const dt = nextTradingDayAt(targetH, targetM);
      if (dt) candidates.push(dt);
    }
  }
  if (backfillActive) {
    const morningH = clampInt(config.morningBackfillHour, 9, 0, 23);
    const morningM = clampInt(config.morningBackfillMinute, 20, 0, 59);
    const morningHm = morningH * 60 + morningM;
    const lastMorningDate = String(config.lastMorningBackfillDate ?? '').trim().slice(0, 10);
    if (isTradingDayNow && hmNow >= morningHm && lastMorningDate !== todayIso) {
      candidates.push(new Date(now.getTime() + pollIntervalMs));
    } else {
      const dtMorning = nextTradingDayAt(morningH, morningM);
      if (dtMorning) candidates.push(dtMorning);
    }

    const eveningH = clampInt(config.eveningBackfillHour, 17, 0, 23);
    const eveningM = clampInt(config.eveningBackfillMinute, 45, 0, 59);
    const eveningHm = eveningH * 60 + eveningM;
    const lastEveningDate = String(config.lastEveningBackfillDate ?? '').trim().slice(0, 10);
    if (isTradingDayNow && hmNow >= eveningHm && lastEveningDate !== todayIso) {
      candidates.push(new Date(now.getTime() + pollIntervalMs));
    } else {
      const dtEvening = nextTradingDayAt(eveningH, eveningM);
      if (dtEvening) candidates.push(dtEvening);
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates[0].toISOString();
}

function createObservabilityHub(deps = {}) {
  const jobRunner = deps.jobRunner || defaultJobRunner;
  const schedulerService = deps.schedulerService || defaultSchedulerService;
  const delayedBackfillService = deps.delayedBackfillService || defaultDelayedBackfillService;
  const quantBridge = deps.quantBridge || defaultQuantBridge;
  const dataSourceRouter = deps.dataSourceRouter || defaultDataSourceRouter;
  const aiUsageLedger = deps.aiUsageLedger || defaultAiUsageLedger;
  const customCheckpointReader = typeof deps.readSyncCheckpoints === 'function' ? deps.readSyncCheckpoints : null;
  const customCalendarReader = typeof deps.readTradeCalendarDates === 'function' ? deps.readTradeCalendarDates : null;
  const runPythonQuery = typeof deps.execPythonQuery === 'function' ? deps.execPythonQuery : execPythonQueryAsync;

  let checkpointCache = { ts: 0, dbPath: '', value: null };
  let calendarCache = { ts: 0, dbPath: '', value: null };
  const inflightDuckQueries = new Map();
  const sourceTimeoutMs = Math.max(200, Number(deps.sourceTimeoutMs) || 4500);

  function coalesceDuckQuery(dbPath, queryKey, loader) {
    const key = `${dbPath}::${queryKey}`;
    if (inflightDuckQueries.has(key)) {
      return inflightDuckQueries.get(key);
    }
    const p = Promise.resolve()
      .then(loader)
      .finally(() => {
        inflightDuckQueries.delete(key);
      });
    inflightDuckQueries.set(key, p);
    return p;
  }

  async function readSyncCheckpoints(options = {}) {
    if (customCheckpointReader) {
      try {
        const res = await customCheckpointReader(options);
        return {
          available: Boolean(res?.available ?? true),
          checkpoints: Array.isArray(res?.checkpoints)
            ? res.checkpoints.map((cp) => ({
                id: String(cp.id || cp.job_key || ''),
                market: String(cp.market || 'CN'),
                status: normalizeCheckpointStatus(cp.status || cp.rawStatus, Number(cp.failed || 0)),
                completed: Number(cp.completed ?? cp.completed_symbols ?? 0),
                total: Number(cp.total ?? cp.total_symbols ?? 0),
                updatedAt: cp.updatedAt || cp.updated_at || null,
              }))
            : [],
        };
      } catch (err) {
        return {
          available: false,
          checkpoints: [],
          status: 'error',
          error: sanitizeHubText(err?.message || 'checkpoint_reader_failed'),
        };
      }
    }

    if (typeof quantBridge?.getSyncCheckpoints === 'function') {
      try {
        const res = await quantBridge.getSyncCheckpoints(options);
        if (res && Array.isArray(res.checkpoints)) {
          return {
            available: res.available !== false,
            checkpoints: res.checkpoints.map((cp) => ({
              id: String(cp.id || cp.job_key || ''),
              market: String(cp.market || 'CN'),
              status: normalizeCheckpointStatus(cp.status || cp.rawStatus, Number(cp.failed || 0)),
              completed: Number(cp.completed ?? cp.completed_symbols ?? 0),
              total: Number(cp.total ?? cp.total_symbols ?? 0),
              updatedAt: cp.updatedAt || cp.updated_at || null,
            })),
          };
        }
      } catch {
        // fall through
      }
    }

    let dataDir = '';
    try {
      const cfg = typeof quantBridge?.loadQuantConfig === 'function' ? quantBridge.loadQuantConfig() : {};
      dataDir = cfg?.dataDir || '';
    } catch {
      dataDir = '';
    }
    const dbPath = dataDir ? path.join(dataDir, 'duckdb', 'market.duckdb') : '';
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { available: false, checkpoints: [] };
    }
    const nowMs = Date.now();
    if (!options.bypassCache && checkpointCache.value && checkpointCache.dbPath === dbPath && nowMs - checkpointCache.ts < 10000) {
      return checkpointCache.value;
    }

    return coalesceDuckQuery(dbPath, 'sync_checkpoints', async () => {
      const pyExe = resolvePythonExecutableQuick(quantBridge);
      const queryTimeoutMs = Math.max(4000, Number(options?.timeoutMs) || 10000);
      const res = await runPythonQuery(pyExe, PY_CHECKPOINT_QUERY, dbPath, queryTimeoutMs);
      if (!res.ok) {
        return {
          available: false,
          checkpoints: [],
          status: 'error',
          ...(res.error ? { error: sanitizeHubText(res.error) } : { error: '同步断点读取失败' }),
        };
      }
      const mapped = {
        available: true,
        checkpoints: (res.checkpoints || []).map((cp) => ({
          id: String(cp.id || ''),
          market: String(cp.market || 'CN'),
          status: normalizeCheckpointStatus(cp.rawStatus, cp.failed),
          completed: Number(cp.completed || 0),
          total: Number(cp.total || 0),
          updatedAt: cp.updatedAt || null,
        })),
      };
      checkpointCache = { ts: Date.now(), dbPath, value: mapped };
      return mapped;
    });
  }

  async function readDuckDbTradeCalendarDates(options = {}) {
    if (customCalendarReader) {
      try {
        const list = await customCalendarReader(options);
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    }
    let dataDir = '';
    try {
      const cfg = typeof quantBridge?.loadQuantConfig === 'function' ? quantBridge.loadQuantConfig() : {};
      dataDir = cfg?.dataDir || '';
    } catch {
      dataDir = '';
    }
    const dbPath = dataDir ? path.join(dataDir, 'duckdb', 'market.duckdb') : '';
    if (!dbPath || !fs.existsSync(dbPath)) return [];
    const nowMs = Date.now();
    if (!options.bypassCache && calendarCache.value && calendarCache.dbPath === dbPath && nowMs - calendarCache.ts < 60000) {
      return calendarCache.value;
    }
    return coalesceDuckQuery(dbPath, 'trade_calendar', async () => {
      const pyExe = resolvePythonExecutableQuick(quantBridge);
      const queryTimeoutMs = Math.max(4000, Number(options?.timeoutMs) || 10000);
      const res = await runPythonQuery(pyExe, PY_CALENDAR_QUERY, dbPath, queryTimeoutMs);
      if (!res.ok || !Array.isArray(res.dates)) return [];
      calendarCache = { ts: Date.now(), dbPath, value: res.dates };
      return res.dates;
    });
  }

  function buildErrorBackfillSummary(errMsg = 'backfill_unavailable') {
    const slotLabels = delayedBackfillService?.SLOT_LABELS || {};
    const cleanErr = sanitizeHubText(errMsg || 'backfill_unavailable');
    return {
      status: 'error',
      error: cleanErr,
      slots: BACKFILL_SLOT_KEYS.map((key) => ({
        key,
        label: slotLabels[key] || key,
        missingCount: null,
        latestDate: null,
        status: 'error',
        error: cleanErr,
      })),
      pendingDates: [],
      pendingProposalCount: 0,
    };
  }

  async function buildBackfillSummary(options = {}) {
    const slotLabels = delayedBackfillService?.SLOT_LABELS || {};
    const overview = await delayedBackfillService.getDelayedBackfillOverview(
      options?.workspaceId ? { workspaceId: options.workspaceId } : undefined
    );
    if (!overview || overview.ok === false || overview.scanError || !Array.isArray(overview.packetStatuses)) {
      throw new Error(overview?.scanError || overview?.error || 'delayed_backfill_overview_unavailable');
    }
    const packetStatuses = overview.packetStatuses;
    const readFailedDates = packetStatuses
      .filter((p) => p && p.error)
      .map((p) => p.tradeDate)
      .filter(Boolean);
    const readFailedCount = readFailedDates.length;
    const slots = BACKFILL_SLOT_KEYS.map((key) => {
      let missingCount = 0;
      let latestDate = null;
      let hasError = false;
      for (const pkt of packetStatuses) {
        if (pkt.error) {
          hasError = true;
          continue;
        }
        const pendingList = Array.isArray(pkt.pending) ? pkt.pending : [];
        if (pendingList.some((s) => s && (s.slot === key || s === key))) {
          missingCount++;
        }
        const fulfilledList = Array.isArray(pkt.fulfilled) ? pkt.fulfilled : [];
        if (!latestDate && fulfilledList.some((s) => s && (s.slot === key || s === key))) {
          latestDate = pkt.tradeDate || null;
        }
      }
      const status = hasError ? 'error' : missingCount > 0 ? 'gap' : 'ok';
      return {
        key,
        label: slotLabels[key] || key,
        missingCount: hasError && missingCount === 0 ? null : missingCount,
        latestDate,
        status,
        hasReadFailure: hasError,
        ...(hasError
          ? {
              error: 'packet_read_failed',
              readFailedCount,
              readFailedDates,
            }
          : {}),
      };
    });
    const pendingDates = packetStatuses
      .filter((p) => Number(p.pendingCount || 0) > 0 && p.tradeDate)
      .map((p) => p.tradeDate);
    const pendingProposalCount = Number(overview.pendingProposalCount || 0);
    const pendingManualInspection = Boolean(overview?.pendingManualInspection);
    const dualCommitJournalError = overview?.dualCommitJournalError
      ? sanitizeHubText(overview.dualCommitJournalError)
      : null;
    return {
      status: readFailedCount > 0 || pendingManualInspection ? 'degraded' : 'ok',
      hasReadFailure: readFailedCount > 0,
      readFailedCount,
      readFailedDates,
      pendingManualInspection,
      dualCommitJournalError,
      slots,
      pendingDates,
      pendingProposalCount,
    };
  }

  async function buildSchedulerSummary() {
    const statusObj = (await schedulerService.getSchedulerStatus()) || {};
    const cfg = statusObj.config || {};
    const enabled = Boolean(cfg.enabled);
    const paused = Boolean(cfg.paused);
    return {
      status: 'ok',
      enabled,
      paused,
      inTradingWindow: Boolean(statusObj.inTradingWindow),
      nextRunAt: computeNextSchedulerRunAt(cfg),
      lastRuns: {
        intradayScanAt: cfg.lastIntradayScanAt || null,
        postMarketDate: cfg.lastPostMarketDate || null,
        morningBackfillDate: cfg.lastMorningBackfillDate || null,
        eveningBackfillDate: cfg.lastEveningBackfillDate || null,
        anchorScanDate: cfg.lastAnchorScanDate || null,
      },
      logs: Array.isArray(statusObj.logs) ? statusObj.logs.slice(0, 20) : [],
    };
  }

  function normalizeWorkspaceKey(ws) {
    const trimmed = String(ws || '').trim();
    return trimmed ? path.resolve(trimmed).toLowerCase() : '';
  }

  function getJobWorkspaceKey(j) {
    const raw =
      j?.meta?.workspaceId ||
      j?.meta?.workspaceRoot ||
      j?.retryPayload?.workspaceId ||
      j?.retryPayload?.workspaceRoot ||
      '';
    return normalizeWorkspaceKey(raw);
  }

  function isJobVisibleToWorkspace(j, targetWsKey) {
    if (!targetWsKey) return true;
    const jobWs = getJobWorkspaceKey(j);
    if (!jobWs) return false;
    return jobWs === targetWsKey;
  }

  function mapJobItem(j) {
    const status = normalizeJobStatus(j.status);
    const lastLog = Array.isArray(j.logs) && j.logs.length > 0 ? j.logs[j.logs.length - 1] : null;
    const rawWs =
      j?.meta?.workspaceId ||
      j?.meta?.workspaceRoot ||
      j?.retryPayload?.workspaceId ||
      j?.retryPayload?.workspaceRoot ||
      null;
    return {
      id: String(j.id || ''),
      type: String(j.kind || j.type || 'other'),
      module: classifyJobModule(j.kind || j.type),
      label: String(j.title || j.label || j.kind || j.id || ''),
      status,
      progressPct: typeof j.pct === 'number' ? j.pct : status === 'completed' ? 100 : 0,
      message: String(j.stage || lastLog?.msg || ''),
      error: j.error || null,
      retryable: Boolean(j.retryable),
      cancellable: status === 'running' || status === 'queued',
      startedAt: j.startedAt || null,
      finishedAt: j.finishedAt || null,
      ...(rawWs ? { workspaceId: path.resolve(String(rawWs).trim()) } : {}),
    };
  }

  async function getPipelineSnapshot(options = {}) {
    const moduleFilter = String(options?.module || '').trim().toLowerCase();
    const windowMinutes = Math.max(1, Math.min(60, Number(options?.windowMinutes) || 15));
    const targetWsKey = normalizeWorkspaceKey(options?.workspaceId);

    const sourceErrors = {};

    const jobsLimit = Math.max(200, Number(jobRunner?.MAX_DISK_JOBS) || 200);
    const jobsPromise = withSourceTimeout(
      () => (typeof jobRunner.listJobs === 'function' ? jobRunner.listJobs(jobsLimit) : []),
      sourceTimeoutMs,
      'jobRunner'
    )
      .then((list) => ({ ok: true, items: Array.isArray(list) ? list : [] }))
      .catch((err) => {
        sourceErrors.jobs = sanitizeHubText(err?.message || 'job_runner_unavailable');
        return { ok: false, items: [], error: sourceErrors.jobs };
      });

    const schedulerPromise = withSourceTimeout(() => buildSchedulerSummary(), sourceTimeoutMs, 'schedulerService').catch(
      (err) => {
        sourceErrors.scheduler = sanitizeHubText(err?.message || 'scheduler_unavailable');
        return {
          status: 'error',
          error: sourceErrors.scheduler,
          enabled: false,
          paused: false,
          inTradingWindow: false,
          nextRunAt: null,
          lastRuns: {},
          logs: [],
        };
      }
    );

    const backfillPromise = withSourceTimeout(
      () => buildBackfillSummary(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
      sourceTimeoutMs,
      'delayedBackfillService'
    ).catch((err) => {
      sourceErrors.backfill = sanitizeHubText(err?.message || 'backfill_unavailable');
      return buildErrorBackfillSummary(sourceErrors.backfill);
    });

    const quantPromise = withSourceTimeout(
      () => readSyncCheckpoints({ bypassCache: Boolean(options?.bypassCache) }),
      sourceTimeoutMs,
      'quantSync'
    )
      .then((qRes) => {
        if (qRes?.status === 'error' || qRes?.error) {
          sourceErrors.quantSync = sanitizeHubText(qRes.error || 'quant_sync_unavailable');
          return { ...qRes, status: 'error', error: sourceErrors.quantSync };
        }
        return qRes;
      })
      .catch((err) => {
        sourceErrors.quantSync = sanitizeHubText(err?.message || 'quant_sync_unavailable');
        return { available: false, checkpoints: [], status: 'error', error: sourceErrors.quantSync };
      });

    const channelsPromise = withSourceTimeout(
      () =>
        typeof dataSourceRouter.getChannelHealthSnapshot === 'function'
          ? dataSourceRouter.getChannelHealthSnapshot({ windowMinutes })
          : { degradedMode: false, windowMinutes, items: [] },
      sourceTimeoutMs,
      'dataSourceRouter'
    ).catch((err) => {
      sourceErrors.channels = sanitizeHubText(err?.message || 'channel_health_unavailable');
      return { degradedMode: true, windowMinutes, items: [], status: 'error', error: sourceErrors.channels };
    });

    const [jobsRes, scheduler, backfill, quantSync, channels] = await Promise.all([
      jobsPromise,
      schedulerPromise,
      backfillPromise,
      quantPromise,
      channelsPromise,
    ]);

    const visibleRawJobs = targetWsKey
      ? jobsRes.items.filter((j) => isJobVisibleToWorkspace(j, targetWsKey))
      : jobsRes.items;
    const allJobs = visibleRawJobs.map(mapJobItem);
    const runningJobs = allJobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
    const failedJobs = allJobs.filter((j) => j.status === 'failed').length;
    const filteredJobs =
      moduleFilter && moduleFilter !== 'all' && VALID_JOB_MODULES.has(moduleFilter)
        ? allJobs.filter((j) => j.module === moduleFilter)
        : allJobs;
    const jobs = filteredJobs.slice(0, 50);
    const pendingGapCount = Array.isArray(backfill.slots)
      ? backfill.slots.reduce((acc, s) => acc + (Number(s.missingCount) || 0), 0)
      : 0;
    const channelItems = Array.isArray(channels?.items) ? channels.items : [];
    const degradedChannels = channelItems.filter((c) => c.status === 'degraded' || c.status === 'down').length;
    const sourceErrorEntries = Object.entries(sourceErrors);
    const sourceErrorCount = sourceErrorEntries.length;
    const hasSourceErrors = sourceErrorCount > 0;
    const channelsDegraded = Boolean(channels?.degradedMode || channels?.status === 'error');
    const backfillDegraded =
      backfill?.status === 'error' ||
      backfill?.status === 'degraded' ||
      Boolean(backfill?.pendingManualInspection);
    const degradedMode = Boolean(channelsDegraded || hasSourceErrors || backfillDegraded || quantSync?.status === 'error');
    const degradedReason = hasSourceErrors
      ? sourceErrorEntries.map(([src, msg]) => `${src}: ${msg}`).join('；')
      : channelsDegraded
      ? '部分行情通道处于降级或异常状态'
      : backfill?.pendingManualInspection
      ? '检测到待人工核查的份额双写事务日志'
      : backfill?.status === 'degraded'
      ? '部分历史归档数据包读取失败'
      : null;
    const sourceStatus = {
      jobs: jobsRes.ok ? 'ok' : 'error',
      scheduler: scheduler?.status === 'error' ? 'error' : 'ok',
      backfill: backfill?.status || 'ok',
      quantSync: quantSync?.status === 'error' || sourceErrors.quantSync ? 'error' : quantSync?.available === false ? 'unavailable' : 'ok',
      channels: channels?.status === 'error' || sourceErrors.channels ? 'error' : channels?.degradedMode ? 'degraded' : 'ok',
    };
    const sourceErrorList = sourceErrorEntries.map(([source, error]) => ({ source, error }));

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      sourceStatus,
      ...(hasSourceErrors ? { sourceErrors, sourceErrorList } : {}),
      ...(degradedReason ? { degradedReason } : {}),
      summary: {
        runningJobs,
        failedJobs,
        pendingGapCount,
        degradedChannels,
        sourceErrorCount,
        degradedMode,
        ...(degradedReason ? { degradedReason } : {}),
      },
      jobs,
      ...(jobsRes.ok ? {} : { jobsStatus: 'error', jobsError: jobsRes.error }),
      scheduler,
      backfill,
      quantSync,
      channels: {
        ...(channels?.status ? { status: channels.status } : {}),
        ...(channels?.error ? { error: channels.error } : {}),
        degradedMode: channelsDegraded,
        windowMinutes: channels?.windowMinutes || windowMinutes,
        items: channelItems,
      },
    };
  }

  function getPipelineJob(jobId) {
    const cleanId = String(jobId || '').trim();
    if (!cleanId) return null;
    let job = typeof jobRunner.getJob === 'function' ? jobRunner.getJob(cleanId) : null;
    if (!job && typeof jobRunner.listJobs === 'function') {
      const listed = jobRunner.listJobs(Math.max(200, Number(jobRunner?.MAX_DISK_JOBS) || 200));
      if (Array.isArray(listed)) {
        job = listed.find((j) => j && String(j.id || '') === cleanId) || null;
      }
    }
    return job;
  }

  function checkJobWorkspaceAccess(cleanId, options = {}) {
    const targetWsKey = normalizeWorkspaceKey(options?.workspaceId);
    if (!targetWsKey) return null;
    let job = typeof jobRunner.getJob === 'function' ? jobRunner.getJob(cleanId) : null;
    if (!job && typeof jobRunner.listJobs === 'function') {
      const listed = jobRunner.listJobs(Math.max(200, Number(jobRunner?.MAX_DISK_JOBS) || 200));
      if (Array.isArray(listed)) {
        job = listed.find((j) => j && String(j.id || '') === cleanId) || null;
      }
    }
    if (!job) return null;
    if (!isJobVisibleToWorkspace(job, targetWsKey)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'WORKSPACE_MISMATCH',
        error: '该任务属于其他工作空间，已禁止跨空间操作',
      };
    }
    return null;
  }

  async function retryPipelineJob(jobId, options = {}) {
    const cleanId = String(jobId || '').trim();
    if (!cleanId) {
      return { ok: false, statusCode: 400, error: '缺少任务 ID' };
    }
    const denied = checkJobWorkspaceAccess(cleanId, options);
    if (denied) return denied;
    if (typeof jobRunner.retryJob !== 'function') {
      return { ok: false, statusCode: 500, error: '任务引擎未实现重试接口' };
    }
    return jobRunner.retryJob(cleanId, options?.workspaceId ? { workspaceId: options.workspaceId } : undefined);
  }

  async function cancelPipelineJob(jobId, reason = '用户通过任务中心手动取消', options = {}) {
    const cleanId = String(jobId || '').trim();
    if (!cleanId) {
      return { ok: false, statusCode: 400, error: '缺少任务 ID' };
    }
    const denied = checkJobWorkspaceAccess(cleanId, options);
    if (denied) return denied;
    return jobRunner.cancelJob(
      cleanId,
      reason,
      options?.workspaceId ? { workspaceId: options.workspaceId } : undefined
    );
  }

  async function triggerPipelineBackfill(slotKeyOrOpts, date = null, options = {}) {
    const isObjInput = Boolean(slotKeyOrOpts && typeof slotKeyOrOpts === 'object');
    const rawSlotKey = isObjInput ? slotKeyOrOpts.slotKey : slotKeyOrOpts;
    const rawDate = isObjInput ? slotKeyOrOpts.date : date;
    const explicitWs = isObjInput ? slotKeyOrOpts.workspaceId : options?.workspaceId;
    const pinnedWorkspaceId = explicitWs
      ? path.resolve(String(explicitWs).trim())
      : path.resolve(getActiveProjectRootReadOnly() || PATHS.projectRoot);
    const pinnedCtx =
      typeof delayedBackfillService?.getPinnedWorkspaceContext === 'function'
        ? delayedBackfillService.getPinnedWorkspaceContext({
            workspaceId: pinnedWorkspaceId,
            packetsDir: isObjInput ? slotKeyOrOpts.packetsDir : options?.packetsDir,
            exportHtmlDir: isObjInput ? slotKeyOrOpts.exportHtmlDir : options?.exportHtmlDir,
            proposalsWritePath: isObjInput ? slotKeyOrOpts.proposalsWritePath : options?.proposalsWritePath,
            proposalsReadPath: isObjInput ? slotKeyOrOpts.proposalsReadPath : options?.proposalsReadPath,
            etfShareHistoryWritePath: isObjInput
              ? slotKeyOrOpts.etfShareHistoryWritePath
              : options?.etfShareHistoryWritePath,
            etfShareHistoryReadPath: isObjInput
              ? slotKeyOrOpts.etfShareHistoryReadPath
              : options?.etfShareHistoryReadPath,
            paths: isObjInput ? slotKeyOrOpts.paths : options?.paths,
          })
        : { workspaceId: pinnedWorkspaceId };

    const cleanSlot = String(rawSlotKey || '').trim();
    if (!cleanSlot || (cleanSlot !== 'all' && !BACKFILL_SLOT_KEYS.includes(cleanSlot))) {
      throw Object.assign(
        new Error(`无效的回填槽位 "${cleanSlot}"，允许值：${BACKFILL_SLOT_KEYS.join(', ')}, all`),
        { statusCode: 400 }
      );
    }
    const cleanDate = rawDate ? String(rawDate).trim() : null;
    if (cleanDate && !isValidCalendarDate(cleanDate)) {
      throw Object.assign(new Error('无效的日期格式，需为有效日历日期 YYYY-MM-DD'), { statusCode: 400 });
    }
    const callOpts = {
      stage: 'all',
      slotKey: cleanSlot,
      ...(cleanSlot !== 'all' ? { slots: [cleanSlot] } : {}),
      workspaceId: pinnedWorkspaceId,
      ...(pinnedCtx.packetsDir ? { packetsDir: pinnedCtx.packetsDir } : {}),
      ...(pinnedCtx.exportHtmlDir ? { exportHtmlDir: pinnedCtx.exportHtmlDir } : {}),
      ...(pinnedCtx.proposalsWritePath ? { proposalsWritePath: pinnedCtx.proposalsWritePath } : {}),
      ...(pinnedCtx.proposalsReadPath ? { proposalsReadPath: pinnedCtx.proposalsReadPath } : {}),
      ...(pinnedCtx.etfShareHistoryWritePath ? { etfShareHistoryWritePath: pinnedCtx.etfShareHistoryWritePath } : {}),
      ...(pinnedCtx.etfShareHistoryReadPath ? { etfShareHistoryReadPath: pinnedCtx.etfShareHistoryReadPath } : {}),
      ...(pinnedCtx.paths ? { paths: pinnedCtx.paths } : {}),
    };

    const runBackfill = async (cancelOpts = {}) => {
      const execOpts = { ...callOpts, ...cancelOpts };
      const res = cleanDate
        ? await delayedBackfillService.backfillPacketForDate(cleanDate, execOpts)
        : await delayedBackfillService.runDelayedBackfillBatch(execOpts);
      if (!res || res.ok === false || res.partialFailure) {
        const statusCode = Number.isInteger(res?.statusCode)
          ? res.statusCode
          : res?.cancelled
          ? 499
          : res?.skipped === 'packet_not_found'
          ? 404
          : 502;
        throw Object.assign(new Error(res?.error || res?.skipped || '滞后回填执行失败'), {
          statusCode,
          result: res ?? null,
        });
      }
      return res;
    };

    let jobInfo = null;
    let result = null;
    let execErr = null;
    if (typeof jobRunner?.startJob === 'function') {
      let resolveOutcome;
      const outcomePromise = new Promise((r) => {
        resolveOutcome = r;
      });
      const retryPayload = {
        stage: 'all',
        slotKey: cleanSlot,
        ...(cleanSlot !== 'all' ? { slots: [cleanSlot] } : {}),
        ...(cleanDate ? { date: cleanDate } : {}),
        workspaceId: pinnedWorkspaceId,
        ...(pinnedCtx.packetsDir ? { packetsDir: pinnedCtx.packetsDir } : {}),
        ...(pinnedCtx.exportHtmlDir ? { exportHtmlDir: pinnedCtx.exportHtmlDir } : {}),
        ...(pinnedCtx.proposalsWritePath ? { proposalsWritePath: pinnedCtx.proposalsWritePath } : {}),
        ...(pinnedCtx.proposalsReadPath ? { proposalsReadPath: pinnedCtx.proposalsReadPath } : {}),
        ...(pinnedCtx.etfShareHistoryWritePath ? { etfShareHistoryWritePath: pinnedCtx.etfShareHistoryWritePath } : {}),
        ...(pinnedCtx.etfShareHistoryReadPath ? { etfShareHistoryReadPath: pinnedCtx.etfShareHistoryReadPath } : {}),
        ...(pinnedCtx.paths ? { paths: pinnedCtx.paths } : {}),
      };
      const started = jobRunner.startJob({
        kind: 'delayed_backfill',
        title: `滞后数据回填 [${cleanSlot}]${cleanDate ? ` (${cleanDate})` : ''}`,
        meta: {
          slotKey: cleanSlot,
          date: cleanDate,
          workspaceId: pinnedWorkspaceId,
        },
        retryPayload,
        runner: async (ctx) => {
          const ac = new AbortController();
          const isCancelled = () => Boolean(ctx?.isCancelled?.() || ac.signal.aborted);
          ctx?.onCancel?.(() => {
            ac.abort();
            resolveOutcome({
              ok: false,
              error: Object.assign(new Error('滞后回填任务已取消'), { statusCode: 499, result: null }),
            });
          });
          try {
            const res = await runBackfill({ isCancelled, signal: ac.signal });
            resolveOutcome({ ok: true, result: res });
            return res;
          } catch (err) {
            resolveOutcome({ ok: false, error: err });
            throw err;
          }
        },
      });
      const outcome = await outcomePromise;
      for (let i = 0; i < 8; i++) {
        const cur = typeof jobRunner.getJob === 'function' ? jobRunner.getJob(started.id) : null;
        if (!cur || (cur.status !== 'running' && cur.status !== 'queued')) break;
        await Promise.resolve();
      }
      jobInfo = typeof jobRunner.getJob === 'function' ? jobRunner.getJob(started.id) || started : started;
      if (outcome.ok) {
        result = outcome.result;
      } else {
        execErr = outcome.error;
        result = outcome.error?.result ?? null;
      }
    } else {
      try {
        result = await runBackfill();
      } catch (err) {
        execErr = err;
        result = err?.result ?? null;
      }
    }

    if (execErr || !result || result.ok === false || result.partialFailure) {
      const statusCode = Number.isInteger(execErr?.statusCode)
        ? execErr.statusCode
        : Number.isInteger(result?.statusCode)
        ? result.statusCode
        : result?.skipped === 'packet_not_found'
        ? 404
        : 502;
      return {
        ok: false,
        statusCode,
        slotKey: cleanSlot,
        error: execErr?.message || result?.error || result?.skipped || '滞后回填执行失败',
        partialFailure: Boolean(result?.partialFailure),
        succeededSlots: Array.isArray(result?.succeededSlots) ? result.succeededSlots : [],
        failedSlots: Array.isArray(result?.failedSlots) ? result.failedSlots : [],
        pendingSlots: Array.isArray(result?.pendingSlots) ? result.pendingSlots : [],
        result: result ?? null,
        ...(jobInfo ? { job: jobInfo } : {}),
      };
    }
    return {
      ok: true,
      slotKey: cleanSlot,
      succeededSlots: Array.isArray(result?.succeededSlots) ? result.succeededSlots : [],
      failedSlots: [],
      pendingSlots: Array.isArray(result?.pendingSlots) ? result.pendingSlots : [],
      result,
      ...(jobInfo ? { job: jobInfo } : {}),
    };
  }

  function getAiUsageLedgerSummary(options = {}) {
    return aiUsageLedger.getAiUsageLedgerSummary(options);
  }

  function getTraceTimeline(traceId, options = {}) {
    return aiUsageLedger.getTraceTimeline(traceId, options);
  }

  return {
    getPipelineSnapshot,
    getPipelineJob,
    retryPipelineJob,
    cancelPipelineJob,
    triggerPipelineBackfill,
    readSyncCheckpoints,
    readDuckDbTradeCalendarDates,
    getAiUsageLedgerSummary,
    getTraceTimeline,
  };
}

const defaultHub = createObservabilityHub();

module.exports = {
  BACKFILL_SLOT_KEYS,
  classifyJobModule,
  computeNextSchedulerRunAt,
  isValidCalendarDate,
  createObservabilityHub,
  getPipelineSnapshot: defaultHub.getPipelineSnapshot,
  getPipelineJob: defaultHub.getPipelineJob,
  retryPipelineJob: defaultHub.retryPipelineJob,
  cancelPipelineJob: defaultHub.cancelPipelineJob,
  triggerPipelineBackfill: defaultHub.triggerPipelineBackfill,
  readSyncCheckpoints: defaultHub.readSyncCheckpoints,
  readDuckDbTradeCalendarDates: defaultHub.readDuckDbTradeCalendarDates,
  getAiUsageLedgerSummary: defaultHub.getAiUsageLedgerSummary,
  getTraceTimeline: defaultHub.getTraceTimeline,
};
