'use strict';

/**
 * Eastmoney Cross-State-Root Shared Rate Limiter & 403 Circuit Breaker (Lightweight SQLite Slot Protocol)
 *
 * Shared cross-language schema with Python `eastmoney_guard.py`:
 *   - Directory resolution: `overrideDir` > `process.env.SRW_EGRESS_LOCK_DIR` > `%LOCALAPPDATA%\SRW\locks` (win32) / `~/.srw/locks`
 *   - File: `<dir>/eastmoney-egress.sqlite`
 *   - Table (`id = 1`):
 *       CREATE TABLE IF NOT EXISTS egress_state (
 *         id INTEGER PRIMARY KEY,
 *         next_slot_ms INTEGER NOT NULL DEFAULT 0,
 *         circuit_until_ms INTEGER NOT NULL DEFAULT 0,
 *         circuit_reason TEXT NOT NULL DEFAULT '',
 *         window_json TEXT NOT NULL DEFAULT '[]'
 *       )
 *   - Zero Node main-thread busy-spin, zero `.lock` JSON / PID probing / `grantSeq` hacks.
 *   - Supports injectable `clock` (`() => number`) and `sleepFn` (`(ms, signal) => Promise<void>`) for deterministic tests.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

let _cachedDatabaseSync;
function getDatabaseSync() {
  if (_cachedDatabaseSync !== undefined) return _cachedDatabaseSync;
  try {
    const mod = require('node:sqlite');
    _cachedDatabaseSync = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    _cachedDatabaseSync = null;
  }
  return _cachedDatabaseSync;
}

const memoryEgressStates = new Map();
function getMemoryEgressRow(dbPath) {
  const key = path.resolve(String(dbPath || 'memory'));
  let row = memoryEgressStates.get(key);
  if (!row) {
    row = { next_slot_ms: 0, circuit_until_ms: 0, circuit_reason: '', window_json: '[]' };
    memoryEgressStates.set(key, row);
  }
  return row;
}

const SCHEMA_VERSION = 2;
const WINDOW_MS = 60_000;
const SQLITE_FILENAME = 'eastmoney-egress.sqlite';

const DEFAULT_MIN_INTERVAL_MS = 500;
const DEFAULT_JITTER_MS = 250;
const DEFAULT_MAX_PER_MIN = 120;
const DEFAULT_COOLDOWN_MS = 120_000;
const DEFAULT_TRANSIENT_RETRIES = 1;

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

const httpKeepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 16, maxFreeSockets: 8 });
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 15_000, maxSockets: 16, maxFreeSockets: 8 });

function getKeepAliveAgents() {
  return { httpAgent: httpKeepAliveAgent, httpsAgent: httpsKeepAliveAgent };
}

function parseEnvInt(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

function getRuntimeConfig(overrides = {}) {
  const pick = (val, envName, def, min) =>
    val !== undefined && Number.isFinite(Number(val)) ? Math.max(min, Math.trunc(Number(val))) : parseEnvInt(envName, def, min);
  return {
    minIntervalMs: pick(overrides.minIntervalMs, 'SRW_EASTMONEY_MIN_INTERVAL_MS', DEFAULT_MIN_INTERVAL_MS, 0),
    jitterMs: pick(overrides.jitterMs, 'SRW_EASTMONEY_JITTER_MS', DEFAULT_JITTER_MS, 0),
    maxPerMinute: pick(overrides.maxPerMinute, 'SRW_EASTMONEY_MAX_PER_MIN', DEFAULT_MAX_PER_MIN, 1),
    cooldownMs: pick(overrides.cooldownMs, 'SRW_EASTMONEY_403_COOLDOWN_MS', DEFAULT_COOLDOWN_MS, 100),
    retries: pick(overrides.retries, 'SRW_EASTMONEY_TRANSIENT_RETRIES', DEFAULT_TRANSIENT_RETRIES, 0),
  };
}

function resolveClock(options = {}) {
  if (typeof options.clock === 'function') return options.clock;
  if (typeof options.nowFn === 'function') return options.nowFn;
  return Date.now;
}

function resolveEgressLockDir(overrideDir = null) {
  const explicit = overrideDir ? String(overrideDir).trim() : '';
  if (explicit) return path.resolve(explicit);
  const envDir = process.env.SRW_EGRESS_LOCK_DIR ? String(process.env.SRW_EGRESS_LOCK_DIR).trim() : '';
  if (envDir) return path.resolve(envDir);
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
      ? String(process.env.LOCALAPPDATA).trim()
      : path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'SRW', 'locks');
  }
  return path.join(os.homedir(), '.srw', 'locks');
}

function resolveEgressDbPath(overrideDir = null) {
  return path.join(resolveEgressLockDir(overrideDir), SQLITE_FILENAME);
}

function isEastmoneyUrl(url) {
  return /^https?:\/\/(?:[a-z0-9-]+\.)*eastmoney\.com(?::\d+)?(?:\/|$)/i.test(String(url || '').trim());
}

function isNoRetryEastmoneyError(err) {
  return Boolean(
    err && (err.noRetry === true || err.code === 'EASTMONEY_HTTP_403' || err.code === 'EASTMONEY_CIRCUIT_OPEN')
  );
}

function makeCircuitOpenError(circuitUntilMs, reason = 'http_403') {
  const err = new Error(`Eastmoney circuit breaker open until ${new Date(circuitUntilMs).toISOString()} (${reason})`);
  err.code = 'EASTMONEY_CIRCUIT_OPEN';
  err.status = 503;
  err.noRetry = true;
  err.circuitOpenUntilMs = circuitUntilMs;
  err.circuitReason = reason;
  return err;
}

function makeHttp403Error(circuitUntilMs, cooldownMs) {
  const err = new Error(`Eastmoney HTTP 403 (cooldown ${cooldownMs}ms)`);
  err.code = 'EASTMONEY_HTTP_403';
  err.status = 403;
  err.noRetry = true;
  err.circuitOpenUntilMs = circuitUntilMs;
  return err;
}

function defaultAbortableSleep(ms, signal = null) {
  const wait = Math.max(0, Math.trunc(Number(ms) || 0));
  if (signal?.aborted) {
    return Promise.reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }
  if (wait <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, wait);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseWindowJson(raw, now) {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    const minTs = now - WINDOW_MS;
    const maxTs = now + WINDOW_MS;
    return arr
      .map((x) => Math.trunc(Number(x)))
      .filter((ts) => Number.isFinite(ts) && ts > minTs && ts <= maxTs)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

const IS_WIN = process.platform === 'win32';
const HANDLE_IDLE_CLOSE_MS = 5 * 60_000;
const cachedDbPool = new Map(); // resolvedDbPath -> { db, dbPath, ino, selectStmt, upsertStmt, idleTimer }
const schemaInitializedPaths = new Set();
const limiterDbStats = { opens: 0, reuses: 0, reopensOnError: 0, closes: 0 };

function isInsideOsTmpDir(targetPath) {
  try {
    const tmp = path.resolve(os.tmpdir());
    const resolved = path.resolve(targetPath);
    const rel = path.relative(tmp, resolved);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function shouldPersistDbHandle(dbPath, options = {}) {
  if (options.persistHandle === true || process.env.SRW_EGRESS_PERSIST_HANDLE === '1') return true;
  if (options.persistHandle === false || process.env.SRW_EGRESS_PERSIST_HANDLE === '0') return false;
  if (!IS_WIN) return true;
  // On Windows, temp dirs created by tests are synchronously rmSync'd right after await resolves;
  // persist handles everywhere outside os.tmpdir() (e.g. %LOCALAPPDATA%\SRW\locks or workspace dirs).
  return !isInsideOsTmpDir(dbPath);
}

function evictRateLimiterDb(dbPath) {
  const key = path.resolve(dbPath);
  const entry = cachedDbPool.get(key);
  if (!entry) return;
  cachedDbPool.delete(key);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  try {
    entry.db?.close();
    limiterDbStats.closes += 1;
  } catch {
    // ignore
  }
}

function closeEastmoneyLimiterHandles() {
  for (const key of [...cachedDbPool.keys()]) {
    evictRateLimiterDb(key);
  }
  schemaInitializedPaths.clear();
}

function getEastmoneyLimiterStats() {
  return {
    openHandles: cachedDbPool.size,
    opens: limiterDbStats.opens,
    reuses: limiterDbStats.reuses,
    reopensOnError: limiterDbStats.reopensOnError,
    closes: limiterDbStats.closes,
  };
}

process.once('exit', () => {
  closeEastmoneyLimiterHandles();
});

function touchIdleTimer(entry) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    evictRateLimiterDb(entry.dbPath);
  }, HANDLE_IDLE_CLOSE_MS);
  if (typeof entry.idleTimer.unref === 'function') entry.idleTimer.unref();
}

function openPreparedLimiterHandle(dbPath, { persist = true } = {}) {
  const key = path.resolve(dbPath);
  if (persist) {
    const existing = cachedDbPool.get(key);
    if (existing) {
      let stillSameFile = false;
      try {
        const st = fs.statSync(key);
        stillSameFile = existing.ino === 0 || st.ino === existing.ino;
      } catch {
        stillSameFile = false;
      }
      if (stillSameFile) {
        limiterDbStats.reuses += 1;
        touchIdleTimer(existing);
        return { entry: existing, transient: false };
      }
      evictRateLimiterDb(key);
    }
  }

  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync unavailable');
  }
  fs.mkdirSync(path.dirname(key), { recursive: true });
  const db = new DatabaseSync(key);
  limiterDbStats.opens += 1;
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  if (!schemaInitializedPaths.has(key) || !fs.existsSync(key)) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS egress_state (id INTEGER PRIMARY KEY, next_slot_ms INTEGER NOT NULL DEFAULT 0, circuit_until_ms INTEGER NOT NULL DEFAULT 0, circuit_reason TEXT NOT NULL DEFAULT '', window_json TEXT NOT NULL DEFAULT '[]');"
    );
    schemaInitializedPaths.add(key);
  }
  const selectStmt = db.prepare(
    'SELECT next_slot_ms, circuit_until_ms, circuit_reason, window_json FROM egress_state WHERE id = 1'
  );
  const upsertStmt = db.prepare(
    'INSERT INTO egress_state (id, next_slot_ms, circuit_until_ms, circuit_reason, window_json) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET next_slot_ms = excluded.next_slot_ms, circuit_until_ms = excluded.circuit_until_ms, circuit_reason = excluded.circuit_reason, window_json = excluded.window_json'
  );
  let ino = 0;
  try {
    ino = fs.statSync(key).ino || 0;
  } catch {
    ino = 0;
  }
  const entry = { db, dbPath: key, ino, selectStmt, upsertStmt, idleTimer: null };
  if (persist) {
    cachedDbPool.set(key, entry);
    touchIdleTimer(entry);
    return { entry, transient: false };
  }
  return { entry, transient: true };
}

async function runSqliteTx(dbPath, fn, sleepFn = defaultAbortableSleep, signal = null, options = {}) {
  if (!getDatabaseSync()) {
    const key = path.resolve(String(dbPath || 'memory'));
    const row = getMemoryEgressRow(key);
    return fn(row, (next) => {
      memoryEgressStates.set(key, {
        next_slot_ms: Math.trunc(Number(next.next_slot_ms) || 0),
        circuit_until_ms: Math.trunc(Number(next.circuit_until_ms) || 0),
        circuit_reason: String(next.circuit_reason || ''),
        window_json: String(next.window_json || '[]'),
      });
    });
  }
  const persist = shouldPersistDbHandle(dbPath, options);
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    let opened = null;
    try {
      opened = openPreparedLimiterHandle(dbPath, { persist });
      const { db, selectStmt, upsertStmt } = opened.entry;
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = selectStmt.get() || {
          next_slot_ms: 0,
          circuit_until_ms: 0,
          circuit_reason: '',
          window_json: '[]',
        };
        const out = fn(row, (next) => {
          upsertStmt.run(
            Math.trunc(Number(next.next_slot_ms) || 0),
            Math.trunc(Number(next.circuit_until_ms) || 0),
            String(next.circuit_reason || ''),
            String(next.window_json || '[]')
          );
        });
        db.exec('COMMIT');
        return out;
      } catch (innerErr) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw innerErr;
      }
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      if (persist && !/locked|busy/i.test(msg)) {
        // Reopen cleanly on closed/moved/corrupt handle error
        limiterDbStats.reopensOnError += 1;
        schemaInitializedPaths.delete(path.resolve(dbPath));
        evictRateLimiterDb(dbPath);
        if (attempt < 2) continue;
      }
      if (/locked|busy/i.test(msg) && attempt < 5) {
        await sleepFn(12 * (attempt + 1), signal);
        continue;
      }
      throw err;
    } finally {
      if (opened?.transient) {
        try {
          opened.entry.db?.close();
          limiterDbStats.closes += 1;
        } catch {
          // ignore
        }
      }
    }
  }
  throw lastErr;
}

function getEastmoneyCircuitState(options = {}) {
  const now = Math.trunc(resolveClock(options)());
  const dbPath = resolveEgressDbPath(options.lockDir);
  if (!fs.existsSync(dbPath)) {
    return {
      isOpen: false,
      circuitOpenUntilMs: 0,
      circuitReason: '',
      nextSlotMs: 0,
      lastRequestMs: 0,
      windowCount: 0,
    };
  }
  const key = path.resolve(dbPath);
  const cached = cachedDbPool.get(key);
  if (cached) {
    try {
      limiterDbStats.reuses += 1;
      touchIdleTimer(cached);
      const row = cached.selectStmt.get();
      if (!row) {
        return { isOpen: false, circuitOpenUntilMs: 0, circuitReason: '', nextSlotMs: 0, lastRequestMs: 0, windowCount: 0 };
      }
      const circuitUntil = Math.trunc(Number(row.circuit_until_ms) || 0);
      const nextSlot = Math.trunc(Number(row.next_slot_ms) || 0);
      const win = parseWindowJson(row.window_json, now);
      return {
        isOpen: circuitUntil > now,
        circuitOpenUntilMs: circuitUntil,
        circuitReason: String(row.circuit_reason || ''),
        nextSlotMs: nextSlot,
        lastRequestMs: nextSlot,
        windowCount: win.length,
      };
    } catch {
      evictRateLimiterDb(key);
    }
  }
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) {
    const row = getMemoryEgressRow(dbPath);
    const circuitUntil = Math.trunc(Number(row.circuit_until_ms) || 0);
    const nextSlot = Math.trunc(Number(row.next_slot_ms) || 0);
    const win = parseWindowJson(row.window_json, now);
    return {
      isOpen: circuitUntil > now,
      circuitOpenUntilMs: circuitUntil,
      circuitReason: String(row.circuit_reason || ''),
      nextSlotMs: nextSlot,
      lastRequestMs: nextSlot,
      windowCount: win.length,
    };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare('SELECT next_slot_ms, circuit_until_ms, circuit_reason, window_json FROM egress_state WHERE id = 1')
      .get();
    if (!row) {
      return { isOpen: false, circuitOpenUntilMs: 0, circuitReason: '', nextSlotMs: 0, lastRequestMs: 0, windowCount: 0 };
    }
    const circuitUntil = Math.trunc(Number(row.circuit_until_ms) || 0);
    const nextSlot = Math.trunc(Number(row.next_slot_ms) || 0);
    const win = parseWindowJson(row.window_json, now);
    return {
      isOpen: circuitUntil > now,
      circuitOpenUntilMs: circuitUntil,
      circuitReason: String(row.circuit_reason || ''),
      nextSlotMs: nextSlot,
      lastRequestMs: nextSlot,
      windowCount: win.length,
    };
  } catch {
    return { isOpen: false, circuitOpenUntilMs: 0, circuitReason: '', nextSlotMs: 0, lastRequestMs: 0, windowCount: 0 };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

async function recordEastmoney403(options = {}) {
  const cfg = getRuntimeConfig(options);
  const clock = resolveClock(options);
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : defaultAbortableSleep;
  const dbPath = resolveEgressDbPath(options.lockDir);
  const reason = String(options.reason || 'http_403');
  return runSqliteTx(
    dbPath,
    (row, save) => {
      const now = Math.trunc(clock());
      const prevUntil = Number(row.circuit_until_ms) || 0;
      const healedPrev = prevUntil > now + 24 * 3_600_000 ? 0 : prevUntil;
      const until = Math.max(healedPrev, now + cfg.cooldownMs);
      save({
        next_slot_ms: Number(row.next_slot_ms) || 0,
        circuit_until_ms: until,
        circuit_reason: reason,
        window_json: row.window_json || '[]',
      });
      return { isOpen: true, circuitOpenUntilMs: until, circuitReason: reason };
    },
    sleepFn,
    null,
    options
  );
}

async function resetEastmoneyCircuitState(options = {}) {
  const dbPath = resolveEgressDbPath(options.lockDir);
  if (!fs.existsSync(dbPath)) return { ok: true };
  return runSqliteTx(
    dbPath,
    (_row, save) => {
      save({ next_slot_ms: 0, circuit_until_ms: 0, circuit_reason: '', window_json: '[]' });
      return { ok: true };
    },
    defaultAbortableSleep,
    null,
    options
  );
}

async function acquireEgressSlot(options = {}, signal = null) {
  const cfg = getRuntimeConfig(options);
  const clock = resolveClock(options);
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : defaultAbortableSleep;
  const dbPath = resolveEgressDbPath(options.lockDir);

  for (;;) {
    if (signal?.aborted) {
      throw signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    const jitter = cfg.jitterMs > 0 ? crypto.randomInt(0, cfg.jitterMs + 1) : 0;
    const stepMs = cfg.minIntervalMs + jitter;

    const decision = await runSqliteTx(
      dbPath,
      (row, save) => {
        const now = Math.trunc(clock());
        let circuitUntil = Math.trunc(Number(row.circuit_until_ms) || 0);
        if (circuitUntil > now + 24 * 3_600_000) circuitUntil = 0;
        if (circuitUntil > now) {
          return { action: 'circuit_open', circuitUntilMs: circuitUntil, reason: String(row.circuit_reason || 'http_403') };
        }

        let nextSlot = Math.trunc(Number(row.next_slot_ms) || 0);
        // Heal backward wall-clock rollback (> 60s in the future) to at most one interval wait
        if (nextSlot > now + WINDOW_MS) {
          nextSlot = now + cfg.minIntervalMs;
        }
        const win = parseWindowJson(row.window_json, now);
        const candidateSlot = Math.max(now, nextSlot);
        const activeAtCandidate = win.filter((ts) => ts > candidateSlot - WINDOW_MS);

        if (activeAtCandidate.length >= cfg.maxPerMinute) {
          const oldestBlocking = activeAtCandidate[activeAtCandidate.length - cfg.maxPerMinute];
          const capWaitMs = Math.max(10, oldestBlocking + WINDOW_MS - now);
          save({
            next_slot_ms: nextSlot,
            circuit_until_ms: 0,
            circuit_reason: '',
            window_json: JSON.stringify(win),
          });
          return { action: 'wait_cap', waitMs: capWaitMs };
        }

        const updatedWin = [...activeAtCandidate, candidateSlot];
        save({
          next_slot_ms: candidateSlot + stepMs,
          circuit_until_ms: 0,
          circuit_reason: '',
          window_json: JSON.stringify(updatedWin),
        });
        return { action: 'reserved', waitMs: Math.max(0, candidateSlot - now), slotMs: candidateSlot };
      },
      sleepFn,
      signal,
      options
    );

    if (decision.action === 'circuit_open') {
      throw makeCircuitOpenError(decision.circuitUntilMs, decision.reason);
    }
    if (decision.action === 'wait_cap') {
      await sleepFn(Math.min(decision.waitMs, 5_000), signal);
      continue;
    }
    if (decision.waitMs > 0) {
      await sleepFn(decision.waitMs, signal);
      if (signal?.aborted) {
        throw signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      const afterSleep = getEastmoneyCircuitState(options);
      if (afterSleep.isOpen) {
        throw makeCircuitOpenError(afterSleep.circuitOpenUntilMs, afterSleep.circuitReason || 'http_403');
      }
    }
    return decision;
  }
}

function sanitizeHeadersForKeepAlive(headers = {}) {
  const merged = { ...DEFAULT_HEADERS };
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'connection' && String(v || '').trim().toLowerCase() === 'close') continue;
      if (v !== undefined && v !== null) merged[k] = v;
    }
  }
  return merged;
}

function buildCombinedSignal(userSignal, timeoutMs) {
  const signals = [];
  if (userSignal && typeof userSignal.aborted === 'boolean') signals.push(userSignal);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const ac = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      ac.abort(s.reason);
      return ac.signal;
    }
    s.addEventListener('abort', () => !ac.signal.aborted && ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}

function isTransientTransportError(err) {
  if (!err || isNoRetryEastmoneyError(err) || err.name === 'AbortError' || err.cancelled === true) return false;
  if (typeof err.status === 'number') return err.status >= 500 || err.status === 408 || err.status === 429;
  return true;
}

async function fetchEastmoney(url, options = {}) {
  const cfg = getRuntimeConfig(options);
  const method = String(options.method || 'GET').toUpperCase();
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 9000;
  const userSignal = options.signal || null;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : defaultAbortableSleep;
  const doFetch = typeof options.fetchFn === 'function' ? options.fetchFn : globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch implementation is unavailable');

  const maxRetries = method === 'GET' || method === 'HEAD' ? cfg.retries : 0;
  const fetchInitBase = {
    method,
    headers: sanitizeHeadersForKeepAlive(options.headers),
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.redirect ? { redirect: options.redirect } : {}),
  };

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (userSignal?.aborted) {
      throw userSignal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    const reqSignal = buildCombinedSignal(userSignal, timeoutMs);
    await acquireEgressSlot(options, reqSignal);

    let res;
    try {
      res = await doFetch(url, { ...fetchInitBase, ...(reqSignal ? { signal: reqSignal } : {}) });
    } catch (err) {
      if (userSignal?.aborted) {
        throw userSignal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      if (err && (err.status === 403 || /\bHTTP\s*403\b/i.test(String(err.message || '')))) {
        const updated = await recordEastmoney403({ ...options, reason: 'http_403' });
        throw makeHttp403Error(updated.circuitOpenUntilMs, cfg.cooldownMs);
      }
      lastErr = err;
      if (attempt < maxRetries && isTransientTransportError(err)) {
        await sleepFn(150 * (attempt + 1), userSignal);
        continue;
      }
      throw err;
    }

    if (res && res.status === 403) {
      const updated = await recordEastmoney403({ ...options, reason: 'http_403' });
      throw makeHttp403Error(updated.circuitOpenUntilMs, cfg.cooldownMs);
    }

    if (res && !res.ok && (res.status >= 500 || res.status === 408 || res.status === 429) && attempt < maxRetries) {
      const retryErr = new Error(`HTTP ${res.status}`);
      retryErr.status = res.status;
      lastErr = retryErr;
      await sleepFn(200 * (attempt + 1), userSignal);
      continue;
    }

    return res;
  }

  throw lastErr || new Error(`Eastmoney request failed for ${url}`);
}

async function fetchEastmoneyJson(url, options = {}) {
  const res = await fetchEastmoney(url, options);
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function fetchEastmoneyText(url, options = {}) {
  const res = await fetchEastmoney(url, options);
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.text();
}

fetchEastmoney._routesEastmoneyThroughLimiter = true;
fetchEastmoneyJson._routesEastmoneyThroughLimiter = true;
fetchEastmoneyText._routesEastmoneyThroughLimiter = true;

module.exports = {
  SCHEMA_VERSION,
  WINDOW_MS,
  SQLITE_FILENAME,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_MAX_PER_MIN,
  DEFAULT_COOLDOWN_MS,
  resolveEgressLockDir,
  resolveEgressDbPath,
  getKeepAliveAgents,
  isEastmoneyUrl,
  isNoRetryEastmoneyError,
  getEastmoneyCircuitState,
  getEastmoneyLimiterStats,
  closeEastmoneyLimiterHandles,
  recordEastmoney403,
  resetEastmoneyCircuitState,
  fetchEastmoney,
  fetchEastmoneyJson,
  fetchEastmoneyText,
};
