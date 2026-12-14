'use strict';

/**
 * 轻量级 DuckDB FIFO 串行写队列（Phase 2 Lane A-1）
 *
 * 与契约 2 跨状态根物理 DuckDB 锁 (`server/duckdb-lock-manager.cjs`) 协同：
 * - 按规范物理路径 (`canonicalPath` / `sha256`) 分桶维护严格 FIFO 写队列，多库任务按字典序依次入槽防死锁；
 * - 彻底消除旧 `duckWriteLocked` / `failFastIfBusy: true` 直接抛 409 冲突的问题：
 *   后到写入任务真实进入 `queued` 状态（「等待前序本地仓写入任务完成…」），前序释放后自动拉起执行；
 * - 支持在排队期被 `cancelJob` 立即移出队列并刷新后续任务排队位次，无需苦等前序任务结束；
 * - 获取槽位后统一经 `withDbHandoffLock(..., { mode: 'write', failFastIfBusy: false })` 移交一次性
 *   `SRW_DB_HANDOFF_TOKEN` 给 Python 子进程，保持 OS 级跨进程物理写锁语义与父死安全移交；
 * - 写入结束后自动触发 `onInvalidateCache` 及全局订阅者（如 `watchlist-coverage-service.cjs` 60s 覆盖缓存失效）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const {
  normalizeTargetDbPaths,
  withDbHandoffLock,
  isDbWriteLocked,
  getDbWriteLockOwner,
  writeSecurityLookupSnapshot,
} = require('./duckdb-lock-manager.cjs');
const { startJob } = require('./job-runner.cjs');

function refreshSecurityLookupSnapshotAsync(dataDir, symbols = []) {
  const dir = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (!dir || !fs.existsSync(dir)) return;
  try {
    if (Array.isArray(symbols) && symbols.length > 0) {
      const seedEntries = symbols
        .map((s) => (typeof s === 'string' ? { symbol: s } : s))
        .filter((x) => x && x.symbol);
      if (seedEntries.length > 0) {
        writeSecurityLookupSnapshot(dir, seedEntries, { mergeExisting: true });
      }
    }
    const marketDb = path.join(dir, 'duckdb', 'market.duckdb');
    if (!fs.existsSync(marketDb) || isDbWriteLocked(marketDb)) return;
    const engineDir = path.resolve(__dirname, '..', 'quant_engine');
    const localVenvPy = path.join(engineDir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const pyBin = process.env.SRW_PYTHON_BIN || (fs.existsSync(localVenvPy) ? localVenvPy : null);
    if (!pyBin) return;
    const { trySendWarmRequest } = require('./quant-worker-client.cjs');
    const env = { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: engineDir };
    trySendWarmRequest(
      'phase3-intel',
      { dataDir: dir, operation: 'search-symbols', body: { query: '', limit: 10000 } },
      { executable: pyBin, cwd: engineDir, env, timeoutMs: 8000 }
    )
      .then((warmFrame) => {
        const parsed = warmFrame?.data;
        if (parsed?.ok && Array.isArray(parsed.items) && parsed.items.length > 0) {
          writeSecurityLookupSnapshot(dir, parsed.items, { mergeExisting: true });
          return;
        }
        const child = execFile(
          pyBin,
          ['-B', '-m', 'quant_engine', 'phase3-intel', 'search-symbols', '--data-dir', dir],
          { cwd: engineDir, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024, env },
          (err, stdout) => {
            if (err || !stdout) return;
            try {
              const fallbackParsed = JSON.parse(stdout);
              if (fallbackParsed?.ok && Array.isArray(fallbackParsed.items) && fallbackParsed.items.length > 0) {
                writeSecurityLookupSnapshot(dir, fallbackParsed.items, { mergeExisting: true });
              }
            } catch {
              // ignore snapshot background refresh parse error
            }
          }
        );
        child.stdin?.on('error', () => {});
        child.stdin?.end(JSON.stringify({ query: '', limit: 10000 }));
        child.unref?.();
      })
      .catch(() => {});
  } catch {
    // non-fatal background snapshot update
  }
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(Buffer.from(String(str), 'utf8')).digest('hex');
}

function createDuckWriteQueue(options = {}) {
  const lockFn = typeof options.withDbHandoffLock === 'function' ? options.withDbHandoffLock : withDbHandoffLock;
  const isLockedFn = typeof options.isDbWriteLocked === 'function' ? options.isDbWriteLocked : isDbWriteLocked;
  const getOwnerFn = typeof options.getDbWriteLockOwner === 'function' ? options.getDbWriteLockOwner : getDbWriteLockOwner;
  const startJobFn = typeof options.startJob === 'function' ? options.startJob : startJob;

  // Map<lockHash, { lockHash, canonicalPath, active: Entry | null, waiting: Entry[] }>
  const lanes = new Map();
  const pendingReservations = new Map(); // lockHash -> count of jobs scheduled in current tick before runner microtask
  const completionListeners = new Set();

  function getPendingCount(lockHash) {
    return pendingReservations.get(lockHash) || 0;
  }

  function addPendingReservation(lockHashes) {
    for (const h of lockHashes) {
      pendingReservations.set(h, (pendingReservations.get(h) || 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const h of lockHashes) {
        const next = (pendingReservations.get(h) || 0) - 1;
        if (next <= 0) pendingReservations.delete(h);
        else pendingReservations.set(h, next);
      }
    };
  }

  function getOrCreateLane(canonicalPath) {
    const lockHash = sha256Hex(canonicalPath);
    let lane = lanes.get(lockHash);
    if (!lane) {
      lane = {
        lockHash,
        canonicalPath,
        active: null,
        waiting: [],
      };
      lanes.set(lockHash, lane);
    }
    return lane;
  }

  function cleanupLaneIfIdle(lockHash) {
    const lane = lanes.get(lockHash);
    if (lane && !lane.active && lane.waiting.length === 0) {
      lanes.delete(lockHash);
    }
  }

  function refreshWaitingPositions(lane) {
    for (let i = 0; i < lane.waiting.length; i++) {
      const w = lane.waiting[i];
      const pos = i + 1;
      w.position = pos;
      if (w.ctx && typeof w.ctx.update === 'function' && w.ctx.getStatus?.() === 'queued') {
        w.ctx.update({
          stage: `排队中（前方还有 ${pos} 个本地仓写入任务）…`,
          meta: { queuePosition: pos, queuedAhead: pos },
        });
      }
    }
  }

  function acquireLaneSlot(canonicalPath, entryInfo) {
    const lane = getOrCreateLane(canonicalPath);
    if (!lane.active && lane.waiting.length === 0) {
      lane.active = {
        ...entryInfo,
        startedAt: new Date().toISOString(),
      };
      return { acquiredSync: true, promise: null, lockHash: lane.lockHash, position: 0 };
    }

    let cancelRemoved = false;
    let resolveWait = null;
    let rejectWait = null;
    const waiter = {
      ...entryInfo,
      enqueuedAt: new Date().toISOString(),
      position: lane.waiting.length + 1,
      resolve: null,
      reject: null,
    };
    const promise = new Promise((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    lane.waiting.push(waiter);

    const pos = waiter.position;
    if (entryInfo.ctx && typeof entryInfo.ctx.markQueued === 'function') {
      entryInfo.ctx.markQueued({
        stage: `排队中（前方还有 ${pos} 个本地仓写入任务）…`,
        meta: { queuePosition: pos, queuedAhead: pos },
        log: { level: 'info', msg: `本地仓写队列繁忙，已入队排队（位次 #${pos}）` },
      });
    }
    if (typeof entryInfo.onQueued === 'function') {
      try {
        entryInfo.onQueued({ canonicalPath, lockHash: lane.lockHash, position: pos });
      } catch {
        // non-fatal
      }
    }

    if (entryInfo.ctx && typeof entryInfo.ctx.onCancel === 'function') {
      entryInfo.ctx.onCancel(() => {
        if (cancelRemoved) return;
        const idx = lane.waiting.indexOf(waiter);
        if (idx !== -1) {
          cancelRemoved = true;
          lane.waiting.splice(idx, 1);
          refreshWaitingPositions(lane);
          cleanupLaneIfIdle(lane.lockHash);
          const cancelErr = Object.assign(new Error('排队中的本地仓写入任务已取消'), {
            code: 'QUEUE_CANCELLED',
            cancelled: true,
          });
          rejectWait(cancelErr);
        }
      });
    }

    return { acquiredSync: false, promise, lockHash: lane.lockHash, position: pos };
  }

  function releaseLaneSlot(lockHash, ticketId) {
    const lane = lanes.get(lockHash);
    if (!lane) return;
    if (lane.active && lane.active.ticketId === ticketId) {
      lane.active = null;
    }
    while (!lane.active && lane.waiting.length > 0) {
      const next = lane.waiting.shift();
      if (next.ctx?.isCancelled?.()) {
        const cancelErr = Object.assign(new Error('排队中的本地仓写入任务已取消'), {
          code: 'QUEUE_CANCELLED',
          cancelled: true,
        });
        next.reject(cancelErr);
        continue;
      }
      lane.active = {
        ...next,
        startedAt: new Date().toISOString(),
      };
      refreshWaitingPositions(lane);
      next.resolve();
      return;
    }
    refreshWaitingPositions(lane);
    cleanupLaneIfIdle(lockHash);
  }

  function isWriteBusy(dbPaths) {
    const canonicals = normalizeTargetDbPaths(dbPaths);
    if (canonicals.length === 0) {
      for (const lane of lanes.values()) {
        if (lane.active || lane.waiting.length > 0) return true;
      }
      if (pendingReservations.size > 0) return true;
      return Boolean(isLockedFn());
    }
    for (const canon of canonicals) {
      const h = sha256Hex(canon);
      const lane = lanes.get(h);
      if (lane && (lane.active || lane.waiting.length > 0)) return true;
      if (getPendingCount(h) > 0) return true;
    }
    return Boolean(isLockedFn(canonicals));
  }

  function getPendingAheadForPaths(dbPaths) {
    const canonicals = normalizeTargetDbPaths(dbPaths);
    let maxAhead = 0;
    for (const canon of canonicals) {
      const h = sha256Hex(canon);
      const lane = lanes.get(h);
      const inLane = (lane?.active ? 1 : 0) + (lane?.waiting.length || 0);
      const pending = getPendingCount(h);
      maxAhead = Math.max(maxAhead, inLane + pending);
    }
    return maxAhead;
  }

  function getStatus(dbPaths = null) {
    const filterCanonicals = dbPaths ? new Set(normalizeTargetDbPaths(dbPaths)) : null;
    const queues = [];
    let activeCount = 0;
    let queuedCount = 0;

    for (const lane of lanes.values()) {
      if (filterCanonicals && !filterCanonicals.has(lane.canonicalPath)) continue;
      if (lane.active) activeCount += 1;
      queuedCount += lane.waiting.length;
      queues.push({
        lockHash: lane.lockHash,
        canonicalPath: lane.canonicalPath,
        active: lane.active
          ? {
              jobId: lane.active.jobId || null,
              owner: lane.active.owner || '',
              dedupeKey: lane.active.dedupeKey || null,
              startedAt: lane.active.startedAt,
            }
          : null,
        queued: lane.waiting.map((w, idx) => ({
          jobId: w.jobId || null,
          owner: w.owner || '',
          dedupeKey: w.dedupeKey || null,
          position: idx + 1,
          enqueuedAt: w.enqueuedAt,
        })),
      });
    }

    const externalOwner = dbPaths ? getOwnerFn(dbPaths) : '';
    return {
      busy: activeCount > 0 || queuedCount > 0 || Boolean(externalOwner),
      activeCount,
      queuedCount,
      externalLockOwner: externalOwner || null,
      queues,
    };
  }

  function onComplete(listener) {
    if (typeof listener !== 'function') return () => {};
    completionListeners.add(listener);
    return () => completionListeners.delete(listener);
  }

  function clearListeners() {
    completionListeners.clear();
  }

  function notifyComplete(event, perTaskCallback) {
    if (typeof perTaskCallback === 'function') {
      try {
        perTaskCallback(event);
      } catch {
        // non-fatal
      }
    }
    for (const fn of completionListeners) {
      try {
        fn(event);
      } catch {
        // non-fatal
      }
    }
  }

  /**
   * 将本地 DuckDB 写入操作排入 FIFO 队列，并协同跨进程物理锁 (`withDbHandoffLock`) 执行。
   */
  async function enqueueWrite({
    dbPaths,
    owner = '',
    jobId = null,
    dedupeKey = null,
    symbols = [],
    freq = null,
    market = null,
    dataDir = null,
    lockRoot = '',
    timeoutMs = 0,
    ctx = null,
    onQueued = null,
    onDequeued = null,
    onInvalidateCache = null,
    run,
  } = {}) {
    if (typeof run !== 'function') {
      throw new Error('enqueueWrite requires a run(handoff) function');
    }
    const targetPaths = normalizeTargetDbPaths(dbPaths);
    const ticketId = crypto.randomUUID();
    const effectiveJobId = jobId || ctx?.jobId || null;
    const effectiveOwner = String(owner || effectiveJobId || 'duck_write').trim();

    if (ctx?.isCancelled?.()) {
      return undefined;
    }

    const acquiredHashes = [];
    let waitedInQueue = false;
    let outcomeOk = false;
    let outcomeResult = null;
    let outcomeError = null;

    try {
      // Strict lexicographic order of canonicalPath prevents multi-DB deadlocks
      for (const canon of targetPaths) {
        const slot = acquireLaneSlot(canon, {
          ticketId,
          jobId: effectiveJobId,
          owner: effectiveOwner,
          dedupeKey: dedupeKey || ctx?.dedupeKey || null,
          ctx,
          onQueued,
        });
        if (!slot.acquiredSync && slot.promise) {
          waitedInQueue = true;
          await slot.promise;
        }
        acquiredHashes.push(slot.lockHash);
      }

      if (ctx?.isCancelled?.()) {
        return undefined;
      }

      if (ctx && typeof ctx.markRunning === 'function') {
        ctx.markRunning({
          stage: waitedInQueue ? '前序写入已完成，开始执行本地仓写入…' : '已获取本地仓写锁，开始执行…',
          meta: { queuePosition: 0, queuedAhead: 0 },
          ...(waitedInQueue ? { log: { level: 'info', msg: '已轮到本任务执行，正在获取跨进程物理写锁' } } : {}),
        });
      }
      if (typeof onDequeued === 'function') {
        try {
          onDequeued({ targetPaths, waitedInQueue, jobId: effectiveJobId });
        } catch {
          // non-fatal
        }
      }

      const result = await lockFn(
        targetPaths,
        {
          mode: 'write',
          owner: effectiveOwner,
          timeoutMs,
          lockRoot,
          failFastIfBusy: false,
        },
        async (handoff) => {
          if (ctx?.isCancelled?.()) return undefined;
          return await run(handoff);
        }
      );

      outcomeOk = !(result && typeof result === 'object' && result.ok === false);
      outcomeResult = result;
      return result;
    } catch (err) {
      if (err && err.code === 'QUEUE_CANCELLED' && ctx?.isCancelled?.()) {
        return undefined;
      }
      outcomeError = err;
      throw err;
    } finally {
      for (let i = acquiredHashes.length - 1; i >= 0; i--) {
        releaseLaneSlot(acquiredHashes[i], ticketId);
      }
      if (outcomeOk && dataDir) {
        refreshSecurityLookupSnapshotAsync(dataDir, symbols);
      }
      notifyComplete(
        {
          ok: outcomeOk,
          dbPaths: targetPaths,
          canonicalPaths: targetPaths,
          jobId: effectiveJobId,
          owner: effectiveOwner,
          dedupeKey: dedupeKey || ctx?.dedupeKey || null,
          symbols: Array.isArray(symbols) ? symbols : [],
          freq,
          market,
          dataDir,
          result: outcomeResult,
          error: outcomeError ? outcomeError.message || String(outcomeError) : null,
        },
        onInvalidateCache
      );
    }
  }

  /**
   * 组合 `job-runner.cjs` (`dedupeKey` + `queued/running`) 与 FIFO 写队列的一站式辅助函数，
   * 供 `quant-bridge.cjs` 与 `watchlist-coverage-service.cjs` 复用。
   */
  function enqueueQueuedWriteJob({
    kind = 'quant_sync',
    title = '本地特征库写入任务',
    dedupeKey = '',
    meta = {},
    retryPayload,
    retryHandler,
    retryable,
    dbPaths,
    owner = '',
    symbols = [],
    freq = null,
    market = null,
    dataDir = null,
    lockRoot = '',
    timeoutMs = 0,
    onInvalidateCache = null,
    runner,
  } = {}) {
    if (typeof runner !== 'function') {
      throw new Error('enqueueQueuedWriteJob requires a runner(ctx, handoff) function');
    }
    const targetPaths = normalizeTargetDbPaths(dbPaths);
    const lockHashes = targetPaths.map((c) => sha256Hex(c));
    const busyNow = isWriteBusy(targetPaths);
    const aheadCount = busyNow ? Math.max(1, getPendingAheadForPaths(targetPaths)) : 0;
    let releaseReservation = () => {};
    const job = startJobFn({
      kind,
      title,
      dedupeKey,
      initialStatus: busyNow ? 'queued' : 'running',
      initialStage: busyNow ? `排队中（前方还有 ${aheadCount} 个本地仓写入任务）…` : '准备写入本地仓…',
      meta: {
        ...meta,
        queuePosition: aheadCount,
        queuedAhead: aheadCount,
      },
      retryPayload,
      retryHandler,
      retryable,
      runner: (ctx) => {
        const p = enqueueWrite({
          dbPaths: targetPaths,
          owner: owner || `${title} (${ctx.jobId})`,
          jobId: ctx.jobId,
          dedupeKey: dedupeKey || ctx.dedupeKey || null,
          symbols,
          freq,
          market,
          dataDir,
          lockRoot,
          timeoutMs,
          ctx,
          onInvalidateCache,
          run: (handoff) => runner(ctx, handoff),
        });
        releaseReservation();
        return p;
      },
    });
    if (job && !job.deduplicated && lockHashes.length > 0) {
      releaseReservation = addPendingReservation(lockHashes);
      // Safety net if job is cancelled synchronously before runner microtask executes
      Promise.resolve().then(() => releaseReservation());
    }
    return job;
  }

  return {
    enqueueWrite,
    enqueueQueuedWriteJob,
    isWriteBusy,
    getStatus,
    onComplete,
    clearListeners,
  };
}

const defaultQueue = createDuckWriteQueue();

module.exports = {
  createDuckWriteQueue,
  enqueueDuckWrite: defaultQueue.enqueueWrite,
  enqueueQueuedWriteJob: defaultQueue.enqueueQueuedWriteJob,
  isDuckWriteBusy: defaultQueue.isWriteBusy,
  getDuckWriteQueueStatus: defaultQueue.getStatus,
  onDuckWriteComplete: defaultQueue.onComplete,
  clearDuckWriteListeners: defaultQueue.clearListeners,
};
