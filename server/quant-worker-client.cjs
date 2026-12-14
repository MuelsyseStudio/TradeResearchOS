'use strict';

/**
 * Persistent Multi-Slot Warm Python Worker Client (`python -m quant_engine worker-daemon`).
 *
 * Protocol v2 (default):
 * - Spawns 1 persistent warm Python daemon (`worker_daemon.py`), keeping Python + Numba JIT +
 *   PyTorch CUDA + in-RAM columnar `MarketFabric` warm across requests.
 * - Daemon binds an ephemeral loopback HTTP/1.1 keep-alive server with per-process auth token
 *   and prints `{ type: "ready", pid, protocolVersion: 2, httpUrl, httpPort, authToken, readSlots, ... }`.
 * - Supports **concurrent read requests** (`activeRequests` Map, no single-flight `workerBusy`
 *   cold-spawn degradation!), streaming NDJSON progress/log frames (`stream: true`), and
 *   **cooperative cancellation** (`POST /cancel` without `killTree(pid)`!).
 * - Falls back seamlessly to concurrent NDJSON over stdin/stdout when `SRW_WORKER_HTTP=0` or
 *   when connecting to a v1 daemon without `httpUrl`.
 * - Cleans up cleanly on process exit and never keeps Node's event loop alive when idle (`unref()`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const IS_WIN = process.platform === 'win32';
const ENGINE_ROOT = path.resolve(__dirname, '..', 'quant_engine');
const DEFAULT_VENV_PY = path.join(ENGINE_ROOT, '.venv', IS_WIN ? 'Scripts/python.exe' : 'bin/python');
const IDLE_SHUTDOWN_MS = 20 * 60 * 1000;
const PER_REQUEST_VOLATILE_ENV_KEYS = Object.freeze([
  'SRW_FAMILY_WORKSPACE_ROOT',
  'SRW_DB_HANDOFF_TOKEN',
  'SRW_DB_LOCK_MODE',
  'SRW_DB_TARGET_PATHS',
]);

const daemonHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 16,
  maxFreeSockets: 8,
});

let workerProc = null;
let workerExe = '';
let workerReady = false;
let workerProtocolVersion = 1;
let workerHttpUrl = null;
let workerHttpPort = null;
let workerAuthToken = null;
let workerReadSlots = 4;
let workerStartingPromise = null;
let lastHardware = null;
let lastCacheStats = { entries: 0, maxEntries: 3, hits: 0, misses: 0 };
let lastFabricStats = null;
let idleTimer = null;

// Concurrent in-flight request registry: reqId -> { reqId, op, resolve, reject, onFrame, timer, abortFn }
const activeRequests = new Map();

function killTree(pid, { onExit = false } = {}) {
  if (!pid || !Number.isFinite(pid)) return;
  const fallbackKill = () => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  try {
    if (IS_WIN) {
      if (onExit) {
        // Process is already exiting (event loop stopped): synchronous tree kill prevents orphaning grandchildren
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
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    fallbackKill();
  }
}

function stripVolatileEnvForDaemonSpawn(rawEnv) {
  const clean = { ...(rawEnv && typeof rawEnv === 'object' ? rawEnv : process.env) };
  for (const key of PER_REQUEST_VOLATILE_ENV_KEYS) {
    delete clean[key];
  }
  return clean;
}

function buildWarmRequestEnvelope({ reqId, op, envPatch, payload, stream }) {
  const { env: payloadEnv, ...restPayload } = payload && typeof payload === 'object' ? payload : {};
  const mergedEnv = {
    ...(envPatch && typeof envPatch === 'object' ? envPatch : {}),
    ...(payloadEnv && typeof payloadEnv === 'object' ? payloadEnv : {}),
  };
  if (!Object.prototype.hasOwnProperty.call(mergedEnv, 'SRW_FAMILY_WORKSPACE_ROOT')) {
    mergedEnv.SRW_FAMILY_WORKSPACE_ROOT = null;
  }
  const envelope = {
    ...restPayload,
    reqId,
    op,
    env: mergedEnv,
  };
  if (stream !== undefined) {
    envelope.stream = Boolean(stream);
  }
  return envelope;
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function setChildRef(proc, active) {
  if (!proc) return;
  const fn = active ? 'ref' : 'unref';
  try {
    proc[fn]?.();
    proc.stdin?.[fn]?.();
    proc.stdout?.[fn]?.();
    proc.stderr?.[fn]?.();
  } catch {
    // ignore on platforms/streams without ref/unref
  }
}

function scheduleIdleShutdown() {
  clearIdleTimer();
  if (!workerProc || activeRequests.size > 0) return;
  // Unref idle worker & pipes so scripts/tests exit naturally while HTTP server stays warm
  setChildRef(workerProc, false);
  idleTimer = setTimeout(() => {
    if (activeRequests.size === 0 && workerProc) {
      shutdownWarmWorker();
    }
  }, IDLE_SHUTDOWN_MS);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

function resetWorkerState(errReason = null) {
  clearIdleTimer();
  const pendingList = [...activeRequests.values()];
  activeRequests.clear();
  workerProc = null;
  workerExe = '';
  workerReady = false;
  workerProtocolVersion = 1;
  workerHttpUrl = null;
  workerHttpPort = null;
  workerAuthToken = null;
  workerReadSlots = 4;
  workerStartingPromise = null;
  try { daemonHttpAgent.destroy(); } catch { /* ignore */ }
  for (const pending of pendingList) {
    if (pending.timer) clearTimeout(pending.timer);
    try {
      pending.abortFn?.();
    } catch {
      // ignore
    }
    pending.reject(new Error(errReason || '常驻量化计算内核已断开'));
  }
}

function sendHttpFireAndForget(pathname, bodyObj = {}) {
  if (!workerHttpPort) return;
  try {
    const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: workerHttpPort,
        path: pathname,
        method: 'POST',
        agent: daemonHttpAgent,
        timeout: 2000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          ...(workerAuthToken ? { Authorization: `Bearer ${workerAuthToken}` } : {}),
        },
      },
      (res) => {
        res.resume();
      }
    );
    req.on('error', () => {});
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
    });
    req.end(payload);
  } catch {
    // ignore
  }
}

function shutdownWarmWorker() {
  clearIdleTimer();
  const proc = workerProc;
  const hadHttpPort = workerHttpPort;
  const hadToken = workerAuthToken;
  const pendingList = [...activeRequests.values()];
  activeRequests.clear();
  workerProc = null;
  workerExe = '';
  workerReady = false;
  workerProtocolVersion = 1;
  workerHttpUrl = null;
  workerHttpPort = null;
  workerAuthToken = null;
  workerReadSlots = 4;
  workerStartingPromise = null;

  for (const pending of pendingList) {
    if (pending.timer) clearTimeout(pending.timer);
    try { pending.abortFn?.(); } catch { /* ignore */ }
    pending.reject(new Error('常驻量化计算内核已关闭'));
  }

  if (!proc) return;

  if (hadHttpPort) {
    try {
      const payload = Buffer.from('{}', 'utf8');
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: hadHttpPort,
          path: '/shutdown',
          method: 'POST',
          agent: false,
          timeout: 1000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
            Connection: 'close',
            ...(hadToken ? { Authorization: `Bearer ${hadToken}` } : {}),
          },
        },
        (res) => {
          res.resume();
          res.once('end', () => {
            try { res.destroy(); } catch { /* ignore */ }
          });
        }
      );
      req.on('socket', (sock) => {
        try { sock.unref(); } catch { /* ignore */ }
      });
      req.on('error', () => {});
      req.on('timeout', () => {
        try { req.destroy(); } catch { /* ignore */ }
      });
      req.end(payload);
    } catch {
      // ignore
    }
  }
  try { daemonHttpAgent.destroy(); } catch { /* ignore */ }

  try {
    proc.stdin?.write(JSON.stringify({ reqId: 'shutdown', op: 'shutdown' }) + '\n');
    proc.stdin?.end();
  } catch {
    // ignore
  }
  try {
    proc.stdout?.resume();
    proc.stderr?.resume();
  } catch {
    // ignore
  }
  setChildRef(proc, false);
  const pid = proc.pid;
  const forceKill = setTimeout(() => {
    if (pid && proc.exitCode === null) killTree(pid);
  }, 1500);
  if (typeof forceKill.unref === 'function') forceKill.unref();
  proc.once('exit', () => clearTimeout(forceKill));
}

process.once('exit', () => {
  if (workerProc && workerProc.pid) {
    killTree(workerProc.pid, { onExit: true });
  }
});

function resolveDefaultRuntime({ executable, cwd, env } = {}) {
  let exe = executable || workerExe || process.env.SRW_TEST_QUANT_PYTHON || process.env.SRW_PYTHON_BIN || '';
  if (!exe && fs.existsSync(DEFAULT_VENV_PY)) {
    exe = DEFAULT_VENV_PY;
  }
  if (!exe) {
    try {
      const qb = require('./quant-bridge.cjs');
      const probed = qb.resolvePythonExecutable?.();
      if (probed?.found && probed.executable) exe = probed.executable;
    } catch {
      // ignore
    }
  }
  const resolvedCwd = cwd || ENGINE_ROOT;
  const resolvedEnv = env || {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}` : ENGINE_ROOT,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  return { executable: exe, cwd: resolvedCwd, env: resolvedEnv };
}

function updateStatsFromFrame(frame) {
  if (!frame || typeof frame !== 'object') return;
  if (frame.cache) lastCacheStats = frame.cache;
  if (frame.fabric) lastFabricStats = frame.fabric;
  if (frame.hardware) lastHardware = frame.hardware;
  if (frame.data && typeof frame.data === 'object') {
    if (frame.data.cache) lastCacheStats = frame.data.cache;
    if (frame.data.fabric) lastFabricStats = frame.data.fabric;
    if (frame.data.hardware) lastHardware = frame.data.hardware;
  }
}

function ensureWarmWorker(opts = {}) {
  const { executable, cwd, env } = resolveDefaultRuntime(opts);
  if (!executable) {
    return Promise.reject(new Error('Python 量化环境不可用，无法启动常驻量化计算内核'));
  }
  if (workerProc && workerReady && workerExe === executable) {
    return Promise.resolve(workerProc);
  }
  if (workerProc && workerExe !== executable) {
    shutdownWarmWorker();
  }
  if (workerStartingPromise) {
    return workerStartingPromise;
  }

  workerStartingPromise = new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    let stderrTail = '';

    const daemonArgs = ['-B', '-m', 'quant_engine', 'worker-daemon'];
    const daemonSpawnEnv = stripVolatileEnvForDaemonSpawn(env);
    const child = spawn(executable, daemonArgs, {
      cwd,
      env: daemonSpawnEnv,
      windowsHide: true,
      detached: !IS_WIN,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    workerProc = child;
    workerExe = executable;
    workerReady = false;

    const startTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        killTree(child.pid);
        if (workerProc === child) {
          resetWorkerState('常驻量化计算内核启动超时');
        }
        reject(new Error('常驻量化计算内核启动超时'));
      }
    }, 20000);
    if (typeof startTimer.unref === 'function') startTimer.unref();

    const handleLine = (line) => {
      if (workerProc !== child) return;
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let frame;
      try {
        frame = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (frame.type === 'ready' && !workerReady) {
        clearTimeout(startTimer);
        workerReady = true;
        workerStartingPromise = null;
        workerProtocolVersion = Number(frame.protocolVersion) || (frame.httpUrl ? 2 : 1);
        workerHttpUrl = typeof frame.httpUrl === 'string' && frame.httpUrl.trim() ? frame.httpUrl.trim() : null;
        workerHttpPort = Number.isInteger(frame.httpPort)
          ? frame.httpPort
          : workerHttpUrl
          ? Number(new URL(workerHttpUrl).port) || null
          : null;
        workerAuthToken = typeof frame.authToken === 'string' && frame.authToken ? frame.authToken : null;
        workerReadSlots = Number.isInteger(frame.readSlots) && frame.readSlots > 0 ? frame.readSlots : 4;
        updateStatsFromFrame(frame);
        if (!settled) {
          settled = true;
          scheduleIdleShutdown();
          resolve(child);
        }
        return;
      }

      // NDJSON response routing (protocol v1 or when SRW_WORKER_HTTP=0)
      updateStatsFromFrame(frame);
      const reqId = frame.reqId;
      let target = reqId ? activeRequests.get(reqId) : null;
      if (!target && !reqId && activeRequests.size === 1) {
        target = activeRequests.values().next().value;
      }
      if (!target) return;

      if (frame.type === 'done') {
        activeRequests.delete(target.reqId);
        if (target.timer) clearTimeout(target.timer);
        if (activeRequests.size === 0) scheduleIdleShutdown();
        target.resolve(frame);
      } else if (frame.type === 'error') {
        activeRequests.delete(target.reqId);
        if (target.timer) clearTimeout(target.timer);
        if (activeRequests.size === 0) scheduleIdleShutdown();
        const detail = frame.detail ? `\n${frame.detail}` : '';
        const err = new Error(String(frame.error || '常驻内核执行错误') + detail);
        if (frame.code) err.code = frame.code;
        if (frame.statusCode) err.statusCode = frame.statusCode;
        target.reject(err);
      } else {
        target.onFrame?.(frame);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      clearTimeout(startTimer);
      if (workerProc === child) {
        resetWorkerState(err.message);
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(startTimer);
      const msg = stderrTail.trim().slice(-400) || `常驻量化内核已退出 (code=${code})`;
      if (workerProc === child) {
        resetWorkerState(msg);
      }
      if (!settled) {
        settled = true;
        reject(new Error(msg));
      }
    });
  });

  return workerStartingPromise;
}

function getMaxConcurrentSlots() {
  if (!workerReady) return 1;
  return workerHttpPort || workerProtocolVersion >= 2 ? Math.max(4, workerReadSlots * 2) : 1;
}

function isWarmWorkerBusy() {
  if (workerStartingPromise && !workerReady) return false;
  if (!workerReady) return false;
  return activeRequests.size >= getMaxConcurrentSlots();
}

function getWarmWorkerStatus() {
  return {
    running: Boolean(workerProc && workerReady),
    busy: isWarmWorkerBusy(),
    activeRequests: activeRequests.size,
    protocolVersion: workerProtocolVersion,
    transport: workerHttpPort ? 'http' : 'ndjson',
    readSlots: workerReadSlots,
    pid: workerProc?.pid || null,
    cache: lastCacheStats,
    fabric: lastFabricStats,
    hardware: lastHardware,
  };
}

/**
 * Cooperative cancellation: signals the daemon to cancel `reqId` via threading.Event
 * WITHOUT killing the daemon or discarding MarketFabric / Numba JIT / CUDA contexts.
 */
async function cancelWarmRequest(reqId) {
  const id = String(reqId || '').trim();
  if (!id || !workerProc || !workerReady) {
    return { ok: false, reqId: id, cancelled: false };
  }
  if (workerHttpPort) {
    return new Promise((resolve) => {
      try {
        const payload = Buffer.from(JSON.stringify({ reqId: id }), 'utf8');
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: workerHttpPort,
            path: '/cancel',
            method: 'POST',
            agent: daemonHttpAgent,
            timeout: 3000,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': payload.length,
              ...(workerAuthToken ? { Authorization: `Bearer ${workerAuthToken}` } : {}),
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
              } catch {
                resolve({ ok: res.statusCode === 200, reqId: id, cancelled: res.statusCode === 200 });
              }
            });
          }
        );
        req.on('error', () => resolve({ ok: false, reqId: id, cancelled: false }));
        req.on('timeout', () => {
          try { req.destroy(); } catch { /* ignore */ }
          resolve({ ok: false, reqId: id, cancelled: false });
        });
        req.end(payload);
      } catch {
        resolve({ ok: false, reqId: id, cancelled: false });
      }
    });
  }
  if (workerProtocolVersion >= 2 && workerProc?.stdin?.writable) {
    try {
      workerProc.stdin.write(JSON.stringify({ reqId: `cancel_${id}`, op: 'cancel', targetReqId: id }) + '\n');
      return { ok: true, reqId: id, cancelled: true };
    } catch {
      return { ok: false, reqId: id, cancelled: false };
    }
  }
  return { ok: false, reqId: id, cancelled: false };
}

function sendViaHttpRpc({ reqId, op, envPatch, payload, timeoutMs, onFrame, signal, ctx }) {
  const wantStream = typeof onFrame === 'function';
  const bodyBuf = Buffer.from(
    JSON.stringify(
      buildWarmRequestEnvelope({
        reqId,
        op,
        envPatch,
        payload,
        stream: wantStream,
      })
    ),
    'utf8'
  );
  const socketTimeoutMs = Math.max(5000, (Number(timeoutMs) || 120000) + 5000);

  return new Promise((resolve, reject) => {
    let settled = false;
    let httpReq = null;
    let retriedKeepAliveReset = false;
    let onCancelDelegate = null;
    let offCtxCancel = null;
    let cancelWrapper = null;

    const cleanup = () => {
      activeRequests.delete(reqId);
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abortHandler);
      onCancelDelegate = null;
      if (typeof offCtxCancel === 'function') {
        try { offCtxCancel(); } catch { /* ignore */ }
        offCtxCancel = null;
      } else if (cancelWrapper && ctx && typeof ctx.offCancel === 'function') {
        try { ctx.offCancel(cancelWrapper); } catch { /* ignore */ }
      }
      cancelWrapper = null;
      if (activeRequests.size === 0) scheduleIdleShutdown();
    };

    const finishResolve = (frame) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(frame);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const abortHandler = () => {
      if (settled) return;
      // Cooperative cancel first — keep warm daemon alive!
      sendHttpFireAndForget('/cancel', { reqId });
      try {
        httpReq?.destroy();
      } catch {
        // ignore
      }
      const err = new Error('任务已取消');
      err.code = 'CANCELLED';
      finishReject(err);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      sendHttpFireAndForget('/cancel', { reqId });
      try {
        httpReq?.destroy();
      } catch {
        // ignore
      }
      const err = new Error(`常驻量化任务超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
      err.code = 'TIMEOUT';
      finishReject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    if (signal) {
      if (signal.aborted) {
        return finishReject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    if (ctx?.isCancelled?.()) {
      return finishReject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
    }
    if (ctx && typeof ctx.onCancel === 'function') {
      onCancelDelegate = () => abortHandler();
      cancelWrapper = (...args) => onCancelDelegate?.(...args);
      offCtxCancel = ctx.onCancel(cancelWrapper);
      if (settled) return;
    }

    activeRequests.set(reqId, {
      reqId,
      op,
      resolve: finishResolve,
      reject: finishReject,
      onFrame,
      timer,
      abortFn: () => {
        try { httpReq?.destroy(); } catch { /* ignore */ }
      },
    });

    const issueHttpRequest = (allowKeepAlive = true) => {
      if (settled) return;
      let responseReceived = false;
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: workerHttpPort,
          path: '/rpc',
          method: 'POST',
          agent: allowKeepAlive ? daemonHttpAgent : false,
          timeout: socketTimeoutMs,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': bodyBuf.length,
            ...(!allowKeepAlive ? { Connection: 'close' } : {}),
            ...(workerAuthToken ? { Authorization: `Bearer ${workerAuthToken}` } : {}),
          },
        },
        (res) => {
          responseReceived = true;
          const contentType = String(res.headers['content-type'] || '').toLowerCase();
          const isNdjson = wantStream || contentType.includes('ndjson');

          if (isNdjson) {
            let lineBuf = '';
            let terminalSeen = false;
            res.setEncoding('utf8');
            const processLine = (line) => {
              const trimmed = String(line || '').trim();
              if (!trimmed) return;
              let frame;
              try {
                frame = JSON.parse(trimmed);
              } catch {
                return;
              }
              updateStatsFromFrame(frame);
              if (frame.type === 'done') {
                terminalSeen = true;
                finishResolve(frame);
              } else if (frame.type === 'error') {
                terminalSeen = true;
                const detail = frame.detail ? `\n${frame.detail}` : '';
                const err = new Error(String(frame.error || '常驻内核执行错误') + detail);
                if (frame.code) err.code = frame.code;
                if (frame.statusCode) err.statusCode = frame.statusCode;
                finishReject(err);
              } else {
                onFrame?.(frame);
              }
            };
            res.on('data', (chunk) => {
              lineBuf += chunk;
              let idx;
              while ((idx = lineBuf.indexOf('\n')) !== -1) {
                const line = lineBuf.slice(0, idx);
                lineBuf = lineBuf.slice(idx + 1);
                processLine(line);
              }
            });
            res.on('end', () => {
              if (lineBuf.trim()) processLine(lineBuf);
              if (!terminalSeen && !settled) {
                finishReject(new Error(`常驻量化 HTTP 流提前结束 (HTTP ${res.statusCode || 0})`));
              }
            });
            res.on('error', (err) => finishReject(err));
            return;
          }

          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            let frame;
            try {
              frame = JSON.parse(raw);
            } catch {
              return finishReject(new Error(`常驻量化响应解析失败 (HTTP ${res.statusCode || 0}): ${raw.slice(0, 200)}`));
            }
            updateStatsFromFrame(frame);
            if (frame.type === 'error' || (res.statusCode >= 400 && frame.ok === false)) {
              const detail = frame.detail ? `\n${frame.detail}` : '';
              const err = new Error(String(frame.error || `常驻内核 HTTP ${res.statusCode}`) + detail);
              if (frame.code) err.code = frame.code;
              if (frame.statusCode) err.statusCode = frame.statusCode;
              return finishReject(err);
            }
            finishResolve(frame);
          });
          res.on('error', (err) => finishReject(err));
        }
      );

      httpReq = req;
      req.on('timeout', () => {
        if (settled) return;
        sendHttpFireAndForget('/cancel', { reqId });
        const sockErr = Object.assign(
          new Error(`常驻量化 HTTP 套接字超时（超过 ${Math.round(socketTimeoutMs / 1000)} 秒）`),
          { code: 'TIMEOUT' }
        );
        try { req.destroy(sockErr); } catch { /* ignore */ }
        finishReject(sockErr);
      });
      req.on('error', (err) => {
        if (settled) return;
        if (
          err &&
          err.code === 'ECONNRESET' &&
          req.reusedSocket &&
          !responseReceived &&
          !retriedKeepAliveReset &&
          !signal?.aborted &&
          !ctx?.isCancelled?.() &&
          workerHttpPort
        ) {
          retriedKeepAliveReset = true;
          issueHttpRequest(false);
          return;
        }
        finishReject(err);
      });
      req.end(bodyBuf);
    };

    issueHttpRequest(true);
  });
}

function sendViaNdjsonStdio({ proc, reqId, op, envPatch, payload, timeoutMs, onFrame, signal, ctx }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let onCancelDelegate = null;
    let offCtxCancel = null;
    let cancelWrapper = null;

    const cleanup = () => {
      activeRequests.delete(reqId);
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abortHandler);
      onCancelDelegate = null;
      if (typeof offCtxCancel === 'function') {
        try { offCtxCancel(); } catch { /* ignore */ }
        offCtxCancel = null;
      } else if (cancelWrapper && ctx && typeof ctx.offCancel === 'function') {
        try { ctx.offCancel(cancelWrapper); } catch { /* ignore */ }
      }
      cancelWrapper = null;
      if (activeRequests.size === 0) scheduleIdleShutdown();
    };

    const finishResolve = (frame) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(frame);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      if (workerProtocolVersion >= 2) {
        cancelWarmRequest(reqId).catch(() => {});
        finishReject(Object.assign(new Error(`常驻量化任务超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`), { code: 'TIMEOUT' }));
      } else {
        const pid = proc.pid;
        resetWorkerState(`常驻量化任务超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
        killTree(pid);
      }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const abortHandler = () => {
      if (settled) return;
      if (workerProtocolVersion >= 2) {
        cancelWarmRequest(reqId).catch(() => {});
        finishReject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
      } else {
        const pid = proc.pid;
        resetWorkerState('任务已取消');
        killTree(pid);
      }
    };

    if (signal) {
      if (signal.aborted) {
        return finishReject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    if (ctx?.isCancelled?.()) {
      return finishReject(Object.assign(new Error('任务已取消'), { code: 'CANCELLED' }));
    }
    if (ctx && typeof ctx.onCancel === 'function') {
      onCancelDelegate = () => abortHandler();
      cancelWrapper = (...args) => onCancelDelegate?.(...args);
      offCtxCancel = ctx.onCancel(cancelWrapper);
      if (settled) return;
    }

    activeRequests.set(reqId, {
      reqId,
      op,
      resolve: finishResolve,
      reject: finishReject,
      onFrame,
      timer,
    });

    try {
      proc.stdin.write(JSON.stringify(buildWarmRequestEnvelope({ reqId, op, envPatch, payload })) + '\n');
    } catch (err) {
      const pid = proc.pid;
      resetWorkerState(err.message);
      killTree(pid);
    }
  });
}

async function sendWarmRequest(
  op,
  payload,
  { executable = null, cwd = null, env = null, timeoutMs = 120000, onFrame = null, signal = null, ctx = null, reqId: explicitReqId = null } = {}
) {
  if (signal?.aborted || ctx?.isCancelled?.()) {
    if (activeRequests.size === 0) scheduleIdleShutdown();
    throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
  }
  const runtime = resolveDefaultRuntime({ executable, cwd, env });
  const proc = await ensureWarmWorker(runtime);

  if (signal?.aborted || ctx?.isCancelled?.()) {
    if (activeRequests.size === 0) scheduleIdleShutdown();
    throw Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
  }

  if (activeRequests.size >= getMaxConcurrentSlots()) {
    const busyErr = new Error('WARM_WORKER_BUSY');
    busyErr.code = 'WARM_WORKER_BUSY';
    throw busyErr;
  }

  clearIdleTimer();
  setChildRef(proc, true);
  const reqId = explicitReqId || `w_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  // Pass only SRW_* env keys so runtime config changes take effect immediately without restart
  const envPatch = {};
  if (runtime.env && typeof runtime.env === 'object') {
    for (const [k, v] of Object.entries(runtime.env)) {
      if (k.startsWith('SRW_') && v !== undefined && v !== null) {
        envPatch[k] = String(v);
      }
    }
  }

  try {
    if (workerHttpPort) {
      return await sendViaHttpRpc({ reqId, op, envPatch, payload, timeoutMs, onFrame, signal, ctx });
    }
    return await sendViaNdjsonStdio({ proc, reqId, op, envPatch, payload, timeoutMs, onFrame, signal, ctx });
  } finally {
    if (activeRequests.size === 0) {
      scheduleIdleShutdown();
    }
  }
}

/**
 * Best-effort warm daemon helper for bridges: returns `frame` on success or `null` if warm daemon
 * is disabled/unavailable, letting callers transparently fall back to one-shot subprocess execution.
 */
async function trySendWarmRequest(op, payload, opts = {}) {
  if (process.env.SRW_ACCEL_WORKER_CACHE === '0' || process.env.SRW_DISABLE_WARM_DAEMON === '1') {
    return null;
  }
  try {
    return await sendWarmRequest(op, payload, opts);
  } catch (err) {
    if (err?.code === 'CANCELLED' || opts.signal?.aborted || opts.ctx?.isCancelled?.()) {
      throw err;
    }
    return null;
  }
}

module.exports = {
  ensureWarmWorker,
  sendWarmRequest,
  trySendWarmRequest,
  cancelWarmRequest,
  isWarmWorkerBusy,
  getWarmWorkerStatus,
  shutdownWarmWorker,
  buildWarmRequestEnvelope,
  stripVolatileEnvForDaemonSpawn,
  killTree,
};
