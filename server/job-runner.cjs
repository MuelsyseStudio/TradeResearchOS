'use strict';

/**
 * 轻量级持久化后台异步任务管理器
 * - AI 复盘、文献转化、以及 Stage 4 Python 量化同步/回测/环境初始化全部在服务端后台异步执行；
 * - 支持实时进度百分比 (pct)、结构化日志环缓冲 (logs)、以及取消正在运行的任务 (cancelJob / ctx.onCancel)；
 * - 任务元数据持久化至 jobs_cache/，刷新页面也可随时恢复进度与结果。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { PATHS, getActiveProjectRootReadOnly, resolveStateSubDirNoCreate } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const JOBS_DIR = resolveStateSubDirNoCreate('jobs_cache');
const MAX_ACTIVE_JOBS = 12;
const MAX_MEM_JOBS = 50;
const MAX_DISK_JOBS = 80;
const VALID_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const SENSITIVE_PAYLOAD_KEY_RE = /^(?:apikey|api_key|token|secret|password|authorization|cookie)$/i;
const jobs = new Map();
const cancelHandlers = new Map();
const retryHandlers = new Map();
const perJobRetryHandlers = new Map();
const activeRetrySourceIds = new Map();
const cancelSettlePromises = new Map();
const inFlightRunners = new Map();
const activeDedupeKeys = new Map(); // dedupeKey -> jobId

function isActiveJobStatus(status) {
  return status === 'running' || status === 'queued';
}

function normalizeDedupeKey(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function releaseDedupeKeyForJob(job) {
  if (!job || !job.dedupeKey) return;
  if (activeDedupeKeys.get(job.dedupeKey) === job.id) {
    activeDedupeKeys.delete(job.dedupeKey);
  }
}

function findActiveJobByDedupeKeyRaw(dedupeKey) {
  const key = normalizeDedupeKey(dedupeKey);
  if (!key) return null;
  const indexedId = activeDedupeKeys.get(key);
  if (indexedId) {
    const existing = jobs.get(indexedId);
    if (existing && isActiveJobStatus(existing.status)) {
      return existing;
    }
    activeDedupeKeys.delete(key);
  }
  for (const job of jobs.values()) {
    if (job.dedupeKey === key && isActiveJobStatus(job.status)) {
      activeDedupeKeys.set(key, job.id);
      return job;
    }
  }
  return null;
}

function findActiveJobByDedupeKey(dedupeKey) {
  const existing = findActiveJobByDedupeKeyRaw(dedupeKey);
  return existing ? summarizeJob(existing) : null;
}

function getActiveJobCount() {
  const activeIds = new Set();
  for (const j of jobs.values()) {
    if (isActiveJobStatus(j.status)) activeIds.add(j.id);
  }
  for (const id of inFlightRunners.keys()) {
    activeIds.add(id);
  }
  for (const id of cancelSettlePromises.keys()) {
    activeIds.add(id);
  }
  return activeIds.size;
}

function isValidJobId(id) {
  return typeof id === 'string' && VALID_JOB_ID_RE.test(id);
}

function cloneJsonSafe(val) {
  if (val === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(val));
  } catch {
    return null;
  }
}

function sanitizeRetryPayload(val) {
  const cloned = cloneJsonSafe(val);
  if (cloned === undefined || cloned === null) return cloned;
  const scrub = (node) => {
    if (Array.isArray(node)) return node.map(scrub);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (SENSITIVE_PAYLOAD_KEY_RE.test(k)) continue;
        out[k] = scrub(v);
      }
      return out;
    }
    return node;
  };
  return scrub(cloned);
}

function ensureDir() {
  fs.mkdirSync(JOBS_DIR, { recursive: true });
}

function pruneJobCaches() {
  try {
    // 1. 限制内存 Map 上限（严格保护 running / queued / 取消结算中 在途任务，优先淘汰最早已结束记录）
    if (jobs.size > MAX_MEM_JOBS) {
      const sorted = [...jobs.values()].sort((a, b) => (a.startedAt || '').localeCompare(b.startedAt || ''));
      for (const old of sorted) {
        if (jobs.size <= MAX_MEM_JOBS) break;
        if (!isActiveJobStatus(old.status) && !inFlightRunners.has(old.id) && !cancelSettlePromises.has(old.id)) {
          jobs.delete(old.id);
          perJobRetryHandlers.delete(old.id);
        }
      }
    }
    const finished = [...jobs.values()]
      .filter((j) => !isActiveJobStatus(j.status) && !inFlightRunners.has(j.id) && !cancelSettlePromises.has(j.id) && j.result)
      .sort((a, b) => (b.finishedAt || b.startedAt || '').localeCompare(a.finishedAt || a.startedAt || ''));
    for (const old of finished.slice(5)) {
      old._resultOffloaded = true;
      old.result = null;
    }

    // 2. 限制磁盘 jobs_cache/ 滚动保留最新 MAX_DISK_JOBS 份，严格保护在途任务文件不被删除
    if (fs.existsSync(JOBS_DIR)) {
      const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith('.json'));
      if (files.length > MAX_DISK_JOBS) {
        const activeIds = new Set([
          ...[...jobs.values()].filter((j) => isActiveJobStatus(j.status)).map((j) => j.id),
          ...inFlightRunners.keys(),
          ...cancelSettlePromises.keys(),
        ]);
        const evictable = [];
        for (const f of files) {
          const idFromFile = f.slice(0, -5);
          if (activeIds.has(idFromFile)) continue;
          const fullPath = path.join(JOBS_DIR, f);
          const mem = jobs.get(idFromFile);
          let sortTs = mem ? String(mem.finishedAt || mem.startedAt || '') : '';
          let isDiskActive = false;
          if (!mem) {
            try {
              const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
              if (raw && isActiveJobStatus(raw.status)) {
                isDiskActive = true;
              } else if (raw) {
                sortTs = String(raw.finishedAt || raw.startedAt || '');
              }
            } catch {
              // corrupted file can be evicted
            }
          }
          if (isDiskActive) continue;
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
          } catch {
            mtimeMs = 0;
          }
          evictable.push({ f, fullPath, sortTs, mtimeMs });
        }
        evictable.sort((a, b) => {
          if (a.sortTs && b.sortTs && a.sortTs !== b.sortTs) return a.sortTs.localeCompare(b.sortTs);
          if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
          return a.f.localeCompare(b.f);
        });
        let remaining = files.length;
        for (const item of evictable) {
          if (remaining <= MAX_DISK_JOBS) break;
          try {
            fs.unlinkSync(item.fullPath);
            remaining--;
          } catch {
            // ignore
          }
        }
      }
    }
  } catch {
    // non-fatal
  }
}

function persistJob(job) {
  try {
    ensureDir();
    atomicWriteFileSync(path.join(JOBS_DIR, `${job.id}.json`), JSON.stringify(job, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

// 启动时先扫描全量磁盘记录清理因服务重启中断的运行中/排队中任务，再恢复最近 50 条至内存并执行容量清理
function loadPersistedJobs() {
  if (!fs.existsSync(JOBS_DIR)) return;
  const allFiles = fs
    .readdirSync(JOBS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const parsedByFile = new Map();
  for (const f of allFiles) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), 'utf8'));
      if (data && data.id) {
        if (isActiveJobStatus(data.status)) {
          data.status = 'failed';
          data.error = '本地服务已重启，该后台任务已中断，请重新发起。';
          data.finishedAt = new Date().toISOString();
          persistJob(data);
        }
        if (typeof data.pct !== 'number') data.pct = data.status === 'completed' ? 100 : 0;
        if (!Array.isArray(data.logs)) data.logs = [];
        parsedByFile.set(f, data);
      }
    } catch {
      // ignore corrupted
    }
  }
  for (const f of allFiles.slice(-MAX_MEM_JOBS)) {
    const data = parsedByFile.get(f);
    if (data) jobs.set(data.id, data);
  }
  pruneJobCaches();
}

loadPersistedJobs();

function registerRetryHandler(kind, fn) {
  const key = String(kind || '').trim();
  if (!key || typeof fn !== 'function') return false;
  retryHandlers.set(key, fn);
  return true;
}

function isJobRetryable(job) {
  if (!job || job.retryable === false) return false;
  return Boolean(perJobRetryHandlers.has(job.id) || retryHandlers.has(job.kind));
}

/**
 * 启动一个后台异步任务，立即返回 job 摘要对象
 * - 支持可选 `dedupeKey`：若存在相同 `dedupeKey` 且状态为 `running` 或 `queued` 的活跃任务，
 *   直接幂等复用并返回该任务（标记 `deduplicated: true`），不重复建任务。
 * - 支持可选 `initialStatus: 'queued' | 'running'` 与 `ctx.markQueued` / `ctx.markRunning` / `ctx.setStatus`。
 */
function startJob({
  kind,
  title,
  meta = {},
  runner,
  retryHandler,
  retryPayload,
  retryable,
  dedupeKey,
  initialStatus,
  initialStage,
}) {
  const cleanDedupeKey = normalizeDedupeKey(dedupeKey);
  if (cleanDedupeKey) {
    const existing = findActiveJobByDedupeKeyRaw(cleanDedupeKey);
    if (existing) {
      return {
        ...summarizeJob(existing),
        deduplicated: true,
      };
    }
  }

  const activeCount = getActiveJobCount();
  if (activeCount >= MAX_ACTIVE_JOBS) {
    throw Object.assign(
      new Error(`当前活跃后台任务数已达上限 (${MAX_ACTIVE_JOBS})，请等待现有任务完成后再试`),
      { statusCode: 429 }
    );
  }

  const id = `job_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const hasPerJobRetry = typeof retryHandler === 'function';
  if (hasPerJobRetry) {
    perJobRetryHandlers.set(id, retryHandler);
  }
  const safeRetryPayload = retryPayload !== undefined ? sanitizeRetryPayload(retryPayload) : undefined;
  const hasExplicitWs = Boolean(
    (meta && (meta.workspaceId || meta.workspaceRoot)) ||
      (safeRetryPayload &&
        typeof safeRetryPayload === 'object' &&
        (safeRetryPayload.workspaceId || safeRetryPayload.workspaceRoot))
  );
  const normalizedMeta = meta && typeof meta === 'object' ? { ...meta } : {};
  if (!hasExplicitWs) {
    const fallbackWs = getActiveProjectRootReadOnly() || PATHS.projectRoot || '';
    if (String(fallbackWs).trim()) {
      normalizedMeta.workspaceId = path.resolve(String(fallbackWs).trim());
    }
  }
  const nowIso = new Date().toISOString();
  const startStatus = initialStatus === 'queued' ? 'queued' : 'running';
  const job = {
    id,
    kind, // 'daily_review' | 'ingest_methodology' | 'ingest_cognition' | 'judgment_draft' | 'intel_digest' | 'quant_sync' | 'quant_backtest' | 'quant_setup'
    title,
    stage: typeof initialStage === 'string' ? initialStage : '',
    pct: 0,
    logs: [],
    status: startStatus, // 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
    startedAt: nowIso,
    queuedAt: startStatus === 'queued' ? nowIso : null,
    runningStartedAt: startStatus === 'running' ? nowIso : null,
    finishedAt: null,
    meta: normalizedMeta,
    ...(cleanDedupeKey ? { dedupeKey: cleanDedupeKey } : {}),
    result: null,
    error: null,
    errorCode: null,
    errorMeta: null,
    ...(safeRetryPayload !== undefined ? { retryPayload: safeRetryPayload } : {}),
    retryable:
      retryable !== undefined
        ? Boolean(retryable)
        : Boolean(hasPerJobRetry || retryHandlers.has(kind)),
  };
  jobs.set(id, job);
  if (cleanDedupeKey) {
    activeDedupeKeys.set(cleanDedupeKey, id);
  }
  cancelHandlers.set(id, []);
  persistJob(job);
  pruneJobCaches();

  let lastPersistMs = Date.now();
  const maybePersist = (force = false) => {
    const now = Date.now();
    if (force || now - lastPersistMs >= 450) {
      lastPersistMs = now;
      persistJob(job);
    }
  };

  const applyPatch = (patch = {}, forcePersist = false) => {
    if (!isActiveJobStatus(job.status)) return;
    if (patch.status === 'queued' || patch.status === 'running') {
      const prevStatus = job.status;
      job.status = patch.status;
      if (patch.status === 'queued' && !job.queuedAt) {
        job.queuedAt = new Date().toISOString();
      }
      if (patch.status === 'running' && (prevStatus !== 'running' || !job.runningStartedAt)) {
        job.runningStartedAt = new Date().toISOString();
      }
      if (prevStatus !== patch.status) {
        forcePersist = true;
      }
    }
    if (typeof patch.stage === 'string') job.stage = patch.stage;
    if (typeof patch.pct === 'number' && Number.isFinite(patch.pct)) {
      job.pct = Math.max(0, Math.min(100, Math.round(patch.pct * 10) / 10));
    }
    if (patch.meta && typeof patch.meta === 'object') {
      job.meta = { ...job.meta, ...patch.meta };
    }
    if (patch.log) {
      const entry =
        typeof patch.log === 'string'
          ? { time: new Date().toISOString(), level: 'info', msg: patch.log }
          : {
              time: new Date().toISOString(),
              level: patch.log.level || 'info',
              msg: String(patch.log.msg || ''),
            };
      if (entry.msg) {
        job.logs.push(entry);
        if (job.logs.length > 60) job.logs = job.logs.slice(-60);
      }
    }
    maybePersist(forcePersist);
  };

  const ctx = {
    jobId: id,
    dedupeKey: cleanDedupeKey || null,
    retriedFromJobId: job.meta?.retriedFromJobId || null,
    isCancelled() {
      return job.status === 'cancelled';
    },
    getStatus() {
      return job.status;
    },
    onCancel(fn) {
      if (typeof fn !== 'function') return;
      if (job.status === 'cancelled') {
        try {
          fn();
        } catch {
          // ignore
        }
        return;
      }
      const list = cancelHandlers.get(id);
      if (list) list.push(fn);
    },
    setStatus(nextStatus, patch = {}) {
      if (!isActiveJobStatus(job.status)) return;
      if (nextStatus !== 'queued' && nextStatus !== 'running') return;
      const obj = typeof patch === 'string' ? { stage: patch } : patch && typeof patch === 'object' ? patch : {};
      applyPatch({ ...obj, status: nextStatus }, true);
    },
    markQueued(stageOrPatch = '排队等待前序任务完成…') {
      const obj =
        typeof stageOrPatch === 'string'
          ? { stage: stageOrPatch }
          : stageOrPatch && typeof stageOrPatch === 'object'
          ? stageOrPatch
          : {};
      applyPatch({ ...obj, status: 'queued' }, true);
    },
    markRunning(stageOrPatch = {}) {
      const obj =
        typeof stageOrPatch === 'string'
          ? { stage: stageOrPatch }
          : stageOrPatch && typeof stageOrPatch === 'object'
          ? stageOrPatch
          : {};
      applyPatch({ ...obj, status: 'running' }, true);
    },
    update(patch = {}) {
      applyPatch(patch, false);
    },
  };

  const runnerPromise = Promise.resolve()
    .then(() => {
      if (job.status === 'cancelled') {
        cancelHandlers.delete(id);
        releaseDedupeKeyForJob(job);
        return undefined;
      }
      return runner(ctx);
    })
    .then((result) => {
      cancelHandlers.delete(id);
      releaseDedupeKeyForJob(job);
      if (job.status === 'cancelled') return;
      if (result && typeof result === 'object' && result.ok === false) {
        job.status = 'failed';
        job.stage = '';
        job.finishedAt = new Date().toISOString();
        job.result = result;
        job.error = String(result.error || result.reason || result.skipped || '任务返回失败');
        job.errorCode = result.code || result.errorCode || null;
        job.errorMeta = extractJobErrorMeta(result);
        if (job.errorCode || job.errorMeta) {
          job.meta = {
            ...(job.meta && typeof job.meta === 'object' ? job.meta : {}),
            ...(job.errorMeta || {}),
            ...(job.errorCode ? { errorCode: job.errorCode } : {}),
          };
        }
        persistJob(job);
        pruneJobCaches();
        return;
      }
      job.status = 'completed';
      job.stage = '';
      job.pct = 100;
      job.finishedAt = new Date().toISOString();
      job.result = result;
      persistJob(job);
      pruneJobCaches();
    })
    .catch((err) => {
      cancelHandlers.delete(id);
      releaseDedupeKeyForJob(job);
      if (job.status === 'cancelled') return;
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = err?.message || String(err);
      job.errorCode = err?.code || err?.errorCode || null;
      job.errorMeta = extractJobErrorMeta(err);
      if (job.errorCode || job.errorMeta) {
        job.meta = {
          ...(job.meta && typeof job.meta === 'object' ? job.meta : {}),
          ...(job.errorMeta || {}),
          ...(job.errorCode ? { errorCode: job.errorCode } : {}),
        };
      }
      persistJob(job);
      pruneJobCaches();
    })
    .finally(() => {
      releaseDedupeKeyForJob(job);
      if (inFlightRunners.get(id) === runnerPromise) {
        inFlightRunners.delete(id);
      }
      const retrySrc = job.meta?.retriedFromJobId;
      if (retrySrc && activeRetrySourceIds.get(retrySrc) === id) {
        const pendingSettle = cancelSettlePromises.get(id);
        if (pendingSettle) {
          pendingSettle.finally(() => {
            if (activeRetrySourceIds.get(retrySrc) === id && !inFlightRunners.has(id) && !cancelSettlePromises.has(id)) {
              activeRetrySourceIds.delete(retrySrc);
            }
          });
        } else {
          activeRetrySourceIds.delete(retrySrc);
        }
      }
    });
  inFlightRunners.set(id, runnerPromise);

  return summarizeJob(job);
}

function getJobWorkspaceKey(job) {
  const raw =
    job?.meta?.workspaceId ||
    job?.meta?.workspaceRoot ||
    job?.retryPayload?.workspaceId ||
    job?.retryPayload?.workspaceRoot ||
    '';
  const trimmed = String(raw || '').trim();
  return trimmed ? path.resolve(trimmed).toLowerCase() : '';
}

function normalizeWorkspaceKey(ws) {
  const trimmed = String(ws || '').trim();
  return trimmed ? path.resolve(trimmed).toLowerCase() : '';
}

/**
 * 取消一个正在运行的后台任务（会触发所有已注册的 ctx.onCancel 清理钩子，如终止 Python 子进程）
 */
function cancelJob(id, reason = '用户已手动取消任务', options = {}) {
  const rs = options?.replaySignals && typeof options.replaySignals === 'object' ? options.replaySignals : options;
  const isReplayBlocked = Boolean(
    rs &&
      (rs.replayActive === true ||
        rs.replayActive === 'true' ||
        rs.isReplaying === true ||
        rs.isReplaying === 'true' ||
        rs.replay === true ||
        rs.replay === 'true' ||
        (rs.asOfDate !== undefined && rs.asOfDate !== null && String(rs.asOfDate).trim() !== '') ||
        (rs.replayAsOfDate !== undefined && rs.replayAsOfDate !== null && String(rs.replayAsOfDate).trim() !== ''))
  );
  if (isReplayBlocked) {
    return {
      ok: false,
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
      error: '历史回溯模式下禁止取消实时后台任务',
    };
  }
  const cleanId = String(id || '').trim();
  if (!isValidJobId(cleanId)) {
    return { ok: false, statusCode: 400, error: '无效的任务 ID 格式' };
  }
  const job = jobs.get(cleanId);
  if (!job) return { ok: false, statusCode: 404, error: '未找到指定任务' };
  const reqWs = normalizeWorkspaceKey(options?.workspaceId);
  const jobWs = getJobWorkspaceKey(job);
  if (reqWs && (!jobWs || jobWs !== reqWs)) {
    return {
      ok: false,
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
      error: '该任务属于其他工作空间，已禁止跨空间取消',
    };
  }
  if (!isActiveJobStatus(job.status)) {
    return { ok: true, alreadyFinished: true, job: summarizeJob(job) };
  }
  job.status = 'cancelled';
  job.stage = '已取消';
  job.error = reason;
  job.finishedAt = new Date().toISOString();
  releaseDedupeKeyForJob(job);
  job.logs.push({ time: job.finishedAt, level: 'warn', msg: reason });
  if (job.logs.length > 60) job.logs = job.logs.slice(-60);

  const handlers = cancelHandlers.get(cleanId) || [];
  cancelHandlers.delete(cleanId);
  const asyncHooks = [];
  for (const fn of handlers) {
    try {
      const res = fn();
      if (res && typeof res.then === 'function') {
        asyncHooks.push(res);
      }
    } catch {
      // non-fatal
    }
  }
  const waitList = [...asyncHooks];
  const inflight = inFlightRunners.get(cleanId);
  if (inflight) waitList.push(inflight);
  if (waitList.length > 0) {
    const settle = Promise.allSettled(waitList).finally(() => {
      if (cancelSettlePromises.get(cleanId) === settle) {
        cancelSettlePromises.delete(cleanId);
      }
      const retrySrc = job.meta?.retriedFromJobId;
      if (retrySrc && activeRetrySourceIds.get(retrySrc) === cleanId && !inFlightRunners.has(cleanId)) {
        activeRetrySourceIds.delete(retrySrc);
      }
      pruneJobCaches();
    });
    cancelSettlePromises.set(cleanId, settle);
  }
  persistJob(job);
  pruneJobCaches();
  return {
    ok: true,
    pendingExit: cancelSettlePromises.has(cleanId),
    job: summarizeJob(job),
  };
}

/**
 * 重试一个已结束/失败/取消的后台任务（通过每任务 retryHandler 或全局 registerRetryHandler 重放）
 */
function retryJob(id, options = {}) {
  const cleanId = String(id || '').trim();
  if (!isValidJobId(cleanId)) {
    return { ok: false, statusCode: 400, error: '无效的任务 ID 格式' };
  }
  const job = jobs.get(cleanId) || getJob(cleanId);
  if (!job) {
    return { ok: false, statusCode: 404, error: '未找到指定任务' };
  }
  const reqWs = normalizeWorkspaceKey(options?.workspaceId);
  const jobWs = getJobWorkspaceKey(job);
  if (reqWs && (!jobWs || jobWs !== reqWs)) {
    return {
      ok: false,
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
      error: '该任务属于其他工作空间，已禁止跨空间重试',
    };
  }
  if (isActiveJobStatus(job.status)) {
    return { ok: false, statusCode: 400, error: '任务正在运行中，请等待完成或先取消后再重试' };
  }
  if (cancelSettlePromises.has(job.id) || inFlightRunners.has(job.id)) {
    return { ok: false, statusCode: 409, error: '任务取消清理尚未完成，请稍后再试' };
  }
  const existingRetryId = activeRetrySourceIds.get(job.id);
  const existingRetryJob = existingRetryId ? jobs.get(existingRetryId) : null;
  if (
    existingRetryId &&
    ((existingRetryJob && isActiveJobStatus(existingRetryJob.status)) ||
      inFlightRunners.has(existingRetryId) ||
      cancelSettlePromises.has(existingRetryId))
  ) {
    return {
      ok: false,
      statusCode: 409,
      error: '该任务已有正在执行的重试任务，请勿重复提交',
      existingRetryJobId: existingRetryId,
    };
  }
  const perJobFn = perJobRetryHandlers.get(job.id);
  const kindFn = retryHandlers.get(job.kind);
  const fn = typeof perJobFn === 'function' ? perJobFn : typeof kindFn === 'function' ? kindFn : null;
  if (job.retryable === false || !fn) {
    return { ok: false, statusCode: 400, error: '该任务不支持重试（未注册重试处理器）' };
  }
  const inheritedWs =
    job?.meta?.workspaceId ||
    job?.meta?.workspaceRoot ||
    job?.retryPayload?.workspaceId ||
    job?.retryPayload?.workspaceRoot ||
    options?.workspaceId ||
    '';
  const resolvedInheritedWs = String(inheritedWs || '').trim() ? path.resolve(String(inheritedWs).trim()) : '';
  const nextMeta = {
    ...(job.meta || {}),
    retriedFromJobId: job.id,
    ...(resolvedInheritedWs && !job.meta?.workspaceId && !job.meta?.workspaceRoot ? { workspaceId: resolvedInheritedWs } : {}),
  };
  const payload =
    job.retryPayload !== undefined
      ? cloneJsonSafe(job.retryPayload)
      : cloneJsonSafe(nextMeta);
  try {
    const nextJob = startJob({
      kind: job.kind,
      title: job.title,
      meta: nextMeta,
      dedupeKey: job.dedupeKey || undefined,
      retryPayload: job.retryPayload,
      retryHandler: typeof perJobFn === 'function' ? perJobFn : undefined,
      retryable: true,
      runner: (ctx) => fn(payload, ctx, job),
    });
    activeRetrySourceIds.set(job.id, nextJob.id);
    return { ok: true, retriedFromJobId: job.id, job: nextJob };
  } catch (err) {
    return {
      ok: false,
      statusCode: Number.isInteger(err?.statusCode) ? err.statusCode : 429,
      error: err?.message || '任务重试启动失败',
    };
  }
}

function extractJobErrorMeta(src) {
  if (!src || typeof src !== 'object') return null;
  const meta = {};
  if (typeof src.remediation === 'string' && src.remediation.trim()) meta.remediation = src.remediation.trim();
  if (src.outputTruncated !== undefined) meta.outputTruncated = Boolean(src.outputTruncated);
  if (typeof src.finishReason === 'string' && src.finishReason.trim()) meta.finishReason = src.finishReason.trim();
  if (typeof src.stopReason === 'string' && src.stopReason.trim()) meta.stopReason = src.stopReason.trim();
  if (typeof src.provider === 'string' && src.provider.trim()) meta.provider = src.provider.trim();
  if (typeof src.model === 'string' && src.model.trim()) meta.model = src.model.trim();
  if (src.failClosed !== undefined) meta.failClosed = Boolean(src.failClosed);
  if (src.qualityGate && typeof src.qualityGate === 'object') meta.qualityGate = src.qualityGate;
  return Object.keys(meta).length > 0 ? meta : null;
}

function summarizeJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    title: job.title,
    stage: job.stage || '',
    pct: typeof job.pct === 'number' ? job.pct : job.status === 'completed' ? 100 : 0,
    logs: Array.isArray(job.logs) ? job.logs.slice(-15) : [],
    status: job.status,
    startedAt: job.startedAt,
    queuedAt: job.queuedAt || null,
    runningStartedAt: job.runningStartedAt || null,
    finishedAt: job.finishedAt,
    meta: job.meta,
    dedupeKey: job.dedupeKey || null,
    deduplicated: false,
    error: job.error,
    errorCode: job.errorCode || null,
    errorMeta: job.errorMeta || null,
    hasResult: Boolean(job.result || job._resultOffloaded),
    retryable: isJobRetryable(job),
    cancellable: isActiveJobStatus(job.status),
  };
}

function listJobs(limit = 50) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(200, Math.trunc(Number(limit))) : 50;
  return [...jobs.values()]
    .sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''))
    .slice(0, max)
    .map(summarizeJob);
}

function getJob(id) {
  const cleanId = String(id || '').trim();
  if (!isValidJobId(cleanId)) return null;
  const mem = jobs.get(cleanId);
  if (mem && !mem._resultOffloaded) return mem;
  const p = path.join(JOBS_DIR, `${cleanId}.json`);
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch {
    // fallback
  }
  return mem || null;
}

function cancelAllRunningJobs(reason = '服务端优雅关闭，正在中止后台任务') {
  for (const job of jobs.values()) {
    if (isActiveJobStatus(job.status)) {
      cancelJob(job.id, reason);
    }
  }
}

module.exports = {
  MAX_ACTIVE_JOBS,
  MAX_MEM_JOBS,
  MAX_DISK_JOBS,
  isValidJobId,
  getActiveJobCount,
  findActiveJobByDedupeKey,
  loadPersistedJobs,
  startJob,
  cancelJob,
  retryJob,
  registerRetryHandler,
  cancelAllRunningJobs,
  listJobs,
  getJob,
};
