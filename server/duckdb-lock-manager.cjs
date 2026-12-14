'use strict';

/**
 * 跨状态根物理 DuckDB 唯一锁与子进程所有权移交管理器（Cross-Language Protocol B · Node 侧）
 *
 * 与 Python `quant_engine/quant_engine/storage/db_lock.py` 共享完全一致的规范路径算法与锁根布局：
 * - 锁根目录独立于实例 `SRW_STATE_DIR`：
 *   1. `overrideLockRoot` 或 `process.env.SRW_DB_LOCK_ROOT`（非空时）
 *   2. Windows (`win32`)：`%LOCALAPPDATA%\SRW\locks\duckdb`
 *   3. 其他平台：`~/.srw/locks/duckdb`
 * - 规范路径算法（与 Python 逐字节一致）：
 *   1. `path.resolve(dbPath)`
 *   2. 向上回溯至最近存在祖先目录，调用 `fs.realpathSync.native` 解析符号链接/联接/8.3 短路径
 *   3. 以正斜杠 `/` 重新拼接不存在的尾部相对段，去掉末尾 `/`（根路径除外），Windows 整体转小写
 *   4. `lockHash = sha256_hex(utf8(canonicalPath))`
 *   5. 锁文件 `<lockRoot>/<lockHash>.lock`，元数据 `<lockRoot>/<lockHash>.meta.json`
 * - 多库操作严格按 `canonicalPath` 字典序去重排序后依次取锁，防止死锁。
 * - 子进程移交协议（Handoff）：
 *   Node 在进程内队列层完成串行/读写协调后，生成一次性 `SRW_DB_HANDOFF_TOKEN` 并向 Python 子进程注入
 *   `SRW_DB_HANDOFF_TOKEN`、`SRW_DB_LOCK_MODE`、`SRW_DB_TARGET_PATHS`（及显式配置的 `SRW_DB_LOCK_ROOT`）。
 *   由真正打开 DuckDB 的 Python 子进程在开库前直接持有 OS 级 `LockFileEx` 句柄，直至关库与 WAL 彻底释放，
 *   即便父 Node 进程被强杀（SIGKILL / taskkill /F），OS 内核仍将锁保持到子进程退出为止。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function resolveDbLockRoot(overrideLockRoot = '') {
  const explicitOverride = String(overrideLockRoot || '').trim();
  if (explicitOverride) return path.resolve(explicitOverride);
  const envRoot = String(process.env.SRW_DB_LOCK_ROOT || '').trim();
  if (envRoot) return path.resolve(envRoot);
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'SRW', 'locks', 'duckdb');
  }
  return path.join(os.homedir(), '.srw', 'locks', 'duckdb');
}

function stripWindowsExtendedPrefix(p) {
  const raw = String(p || '');
  if (raw.startsWith('\\\\?\\UNC\\') || raw.startsWith('//?/UNC/')) {
    return '//' + raw.slice(8).replace(/\\/g, '/');
  }
  if (raw.startsWith('\\\\?\\') || raw.startsWith('//?/')) {
    return raw.slice(4);
  }
  return raw;
}

function resolveRealPathNative(targetPath) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(targetPath)
      : fs.realpathSync(targetPath);
  } catch {
    try {
      return fs.realpathSync(targetPath);
    } catch {
      return targetPath;
    }
  }
}

/**
 * 规范化物理 DB 路径（纯函数，无任何磁盘创建副作用，与 Python db_lock.py 逐字节一致）
 */
function getCanonicalDbPath(dbPath) {
  const raw = String(dbPath ?? '').trim();
  if (!raw) {
    throw new Error('DuckDB lock path must be a non-empty string');
  }

  let cur = path.resolve(raw);
  const tailSegments = [];

  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    const base = path.basename(cur);
    if (base) tailSegments.unshift(base);
    cur = parent;
  }

  const realExisting = fs.existsSync(cur) ? resolveRealPathNative(cur) : cur;
  let normalizedBase = stripWindowsExtendedPrefix(realExisting).replace(/\\/g, '/');

  // Preserve leading UNC `//` while removing trailing slashes except bare root `/` or `x:/`
  const isUnc = normalizedBase.startsWith('//');
  const stripTrailing = (s) => {
    if (s === '/' || /^[a-zA-Z]:\/$/.test(s)) return s;
    return s.replace(/\/+$/, '');
  };
  normalizedBase = stripTrailing(normalizedBase);

  let combined = normalizedBase;
  if (tailSegments.length > 0) {
    const tailJoined = tailSegments.map((seg) => seg.replace(/\\/g, '/')).join('/');
    combined = combined.endsWith('/') ? `${combined}${tailJoined}` : `${combined}/${tailJoined}`;
  }

  // Collapse duplicate slashes (preserving UNC prefix)
  if (isUnc) {
    combined = '//' + combined.slice(2).replace(/\/{2,}/g, '/');
  } else {
    combined = combined.replace(/\/{2,}/g, '/');
  }

  combined = stripTrailing(combined);
  if (process.platform === 'win32') {
    combined = combined.toLowerCase();
  }
  return combined;
}

function computeDbLockHash(dbPath) {
  const canonical = getCanonicalDbPath(dbPath);
  return crypto.createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
}

function getDbLockFilePath(dbPath, lockRoot = '') {
  const hash = computeDbLockHash(dbPath);
  return path.join(resolveDbLockRoot(lockRoot), `${hash}.lock`);
}

function getDbLockMetaPath(dbPath, lockRoot = '') {
  const hash = computeDbLockHash(dbPath);
  return path.join(resolveDbLockRoot(lockRoot), `${hash}.meta.json`);
}

/**
 * 将单个或多个目标 DB 路径规范化、去重并按 canonicalPath 字典序排列（防多库死锁）
 */
function normalizeTargetDbPaths(dbPaths) {
  const list = Array.isArray(dbPaths) ? dbPaths : dbPaths ? [dbPaths] : [];
  const seen = new Set();
  const canonicals = [];
  for (const p of list) {
    if (!p || !String(p).trim()) continue;
    const canon = getCanonicalDbPath(p);
    if (!seen.has(canon)) {
      seen.add(canon);
      canonicals.push(canon);
    }
  }
  canonicals.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return canonicals;
}

function buildDbHandoffEnv(dbPaths, { mode = 'read', lockRoot = '', handoffToken = '' } = {}) {
  const normalizedMode = mode === 'write' ? 'write' : 'read';
  const sortedCanonicalPaths = normalizeTargetDbPaths(dbPaths);
  const token = String(handoffToken || '').trim() || crypto.randomUUID();
  const explicitRoot = String(lockRoot || '').trim() || String(process.env.SRW_DB_LOCK_ROOT || '').trim();

  const env = {
    SRW_DB_HANDOFF_TOKEN: token,
    SRW_DB_LOCK_MODE: normalizedMode,
    SRW_DB_TARGET_PATHS: JSON.stringify(sortedCanonicalPaths),
  };
  if (explicitRoot) {
    env.SRW_DB_LOCK_ROOT = path.resolve(explicitRoot);
  }
  return {
    handoffToken: token,
    mode: normalizedMode,
    targetPaths: sortedCanonicalPaths,
    lockHashes: sortedCanonicalPaths.map((canon) =>
      crypto.createHash('sha256').update(Buffer.from(canon, 'utf8')).digest('hex')
    ),
    lockRoot: resolveDbLockRoot(explicitRoot),
    env,
  };
}

// -------------------- In-Process Fair RW Queue (Keyed by Physical Lock Hash) --------------------

const keyStates = new Map();

function getOrCreateKeyState(hash, canonicalPath) {
  let state = keyStates.get(hash);
  if (!state) {
    state = {
      hash,
      canonicalPath,
      activeReaders: 0,
      activeWriter: null, // { token, owner, acquiredAt }
      waiters: [],
    };
    keyStates.set(hash, state);
  }
  return state;
}

function cleanupKeyStateIfIdle(hash) {
  const state = keyStates.get(hash);
  if (state && state.activeReaders === 0 && !state.activeWriter && state.waiters.length === 0) {
    keyStates.delete(hash);
  }
}

function canAcquireKeyNow(state, mode) {
  if (mode === 'write') {
    return state.activeWriter === null && state.activeReaders === 0;
  }
  // Fair reader acquisition: yield if a writer is active or already queued ahead
  return state.activeWriter === null && !state.waiters.some((w) => w.mode === 'write');
}

function grantKeyImmediately(state, mode, token, owner) {
  if (mode === 'write') {
    state.activeWriter = { token, owner: owner || 'write', acquiredAt: new Date().toISOString() };
  } else {
    state.activeReaders += 1;
  }
}

function drainKeyWaiters(state) {
  while (state.waiters.length > 0) {
    const head = state.waiters[0];
    if (head.mode === 'write') {
      if (state.activeWriter !== null || state.activeReaders > 0) break;
      state.waiters.shift();
      if (head.timer) clearTimeout(head.timer);
      grantKeyImmediately(state, 'write', head.token, head.owner);
      head.resolve();
      break;
    } else {
      if (state.activeWriter !== null) break;
      state.waiters.shift();
      if (head.timer) clearTimeout(head.timer);
      grantKeyImmediately(state, 'read', head.token, head.owner);
      head.resolve();
    }
  }
}

function acquireSingleKey(hash, canonicalPath, { mode, token, owner, timeoutMs }) {
  const state = getOrCreateKeyState(hash, canonicalPath);
  if (canAcquireKeyNow(state, mode)) {
    grantKeyImmediately(state, mode, token, owner);
    return null; // acquired synchronously (no promise overhead needed)
  }

  return new Promise((resolve, reject) => {
    const waiter = { mode, token, owner, resolve, reject, timer: null };
    if (timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        const idx = state.waiters.indexOf(waiter);
        if (idx !== -1) state.waiters.splice(idx, 1);
        drainKeyWaiters(state);
        cleanupKeyStateIfIdle(hash);
        const err = new Error(`等待物理 DuckDB ${mode} 锁超时 (${timeoutMs}ms): ${canonicalPath}`);
        err.code = 'DB_LOCK_TIMEOUT';
        reject(err);
      }, timeoutMs);
      waiter.timer.unref?.();
    }
    state.waiters.push(waiter);
  });
}

function releaseSingleKey(hash, mode, token) {
  const state = keyStates.get(hash);
  if (!state) return;
  if (mode === 'write') {
    if (state.activeWriter && state.activeWriter.token === token) {
      state.activeWriter = null;
    }
  } else if (state.activeReaders > 0) {
    state.activeReaders -= 1;
  }
  drainKeyWaiters(state);
  cleanupKeyStateIfIdle(hash);
}

function getDbWriteLockOwner(dbPaths) {
  const canonicals = normalizeTargetDbPaths(dbPaths);
  for (const canon of canonicals) {
    const hash = crypto.createHash('sha256').update(Buffer.from(canon, 'utf8')).digest('hex');
    const state = keyStates.get(hash);
    if (state?.activeWriter) return state.activeWriter.owner || 'write';
    const queuedWriter = state?.waiters.find((w) => w.mode === 'write');
    if (queuedWriter) return queuedWriter.owner || 'write';
  }
  return '';
}

function isDbWriteLocked(dbPaths) {
  if (!dbPaths || (Array.isArray(dbPaths) && dbPaths.length === 0)) {
    return isAnyDbWriteLocked();
  }
  return Boolean(getDbWriteLockOwner(dbPaths));
}

function isAnyDbWriteLocked() {
  for (const state of keyStates.values()) {
    if (state.activeWriter) return true;
  }
  return false;
}

function getActiveDbLocks() {
  const out = [];
  for (const state of keyStates.values()) {
    out.push({
      hash: state.hash,
      canonicalPath: state.canonicalPath,
      activeReaders: state.activeReaders,
      activeWriter: state.activeWriter ? { ...state.activeWriter } : null,
      queuedCount: state.waiters.length,
    });
  }
  return out;
}

// -------------------- Lightweight Security Lookup Snapshot Cache (Zero DB Lock) --------------------

const SECURITY_LOOKUP_FILENAME = 'security_lookup.json';
const securitySnapshotCache = new Map(); // canonicalDir -> { sig, diskItems, memoryMap: Map<symbol, entry> }

function inferMarketKindFromSymbol(symbol, rawMarket = '') {
  const m = String(rawMarket || '').trim().toUpperCase();
  if (['CN', 'HK', 'US'].includes(m)) return m;
  if (['SH', 'SZ', 'BJ'].includes(m)) return 'CN';
  const s = String(symbol || '').trim().toUpperCase();
  if (/\.(SH|SZ|BJ)$/.test(s)) return 'CN';
  if (/\.HK$/.test(s)) return 'HK';
  if (/\.(US|NASDAQ|NYSE|AMEX)$/.test(s)) return 'US';
  return 'CN';
}

function normalizeSecurityLookupEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const symbol = String(raw.symbol || raw.secuCode || '').trim().toUpperCase();
  const code = String(raw.code || symbol.replace(/\.[A-Z]+$/, '')).trim().toUpperCase();
  const name = String(raw.name || raw.security_name || raw.short_name || '').trim();
  if (!symbol) return null;
  const marketKind = inferMarketKindFromSymbol(symbol, raw.marketKind || raw.market);
  const nameEn = String(raw.nameEn || raw.english_name || '').trim();
  const aliases = Array.isArray(raw.aliases) ? raw.aliases.map((x) => String(x || '').trim()).filter(Boolean) : [];
  return {
    symbol,
    code,
    name: name || code,
    ...(nameEn ? { nameEn } : {}),
    ...(aliases.length ? { aliases } : {}),
    marketKind,
  };
}

function getSecurityLookupSnapshotPath(dataDir) {
  const raw = String(dataDir || '').trim();
  if (!raw) return '';
  return path.join(path.resolve(raw), SECURITY_LOOKUP_FILENAME);
}

function getOrLoadSecuritySnapshotBucketReadOnly(dataDir) {
  const raw = String(dataDir || '').trim();
  if (!raw) return null;
  let canonKey;
  try {
    canonKey = getCanonicalDbPath(raw);
  } catch {
    canonKey = path.resolve(raw).toLowerCase();
  }
  let bucket = securitySnapshotCache.get(canonKey);
  if (!bucket) {
    bucket = { sig: 'missing', diskItems: [], memoryMap: new Map() };
    securitySnapshotCache.set(canonKey, bucket);
  }

  const candidates = [
    path.join(path.resolve(raw), SECURITY_LOOKUP_FILENAME),
    path.join(path.resolve(raw), 'duckdb', SECURITY_LOOKUP_FILENAME),
  ];
  const foundPath = candidates.find((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });

  if (!foundPath) {
    bucket.sig = 'missing';
    bucket.diskItems = [];
    return bucket;
  }

  try {
    const st = fs.statSync(foundPath);
    const sig = `${foundPath}:${st.mtimeMs}:${st.size}`;
    if (bucket.sig !== sig) {
      const parsed = JSON.parse(fs.readFileSync(foundPath, 'utf8'));
      const rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.items)
        ? parsed.items
        : Array.isArray(parsed?.entries)
        ? parsed.entries
        : Array.isArray(parsed?.symbols)
        ? parsed.symbols
        : [];
      const normalized = [];
      for (const item of rawList) {
        const entry = normalizeSecurityLookupEntry(item);
        if (entry) normalized.push(entry);
      }
      bucket.sig = sig;
      bucket.diskItems = normalized;
    }
  } catch {
    bucket.sig = 'invalid';
    bucket.diskItems = [];
  }
  return bucket;
}

function recordSecurityLookupEntriesInMemory(dataDir, entries = []) {
  const bucket = getOrLoadSecuritySnapshotBucketReadOnly(dataDir);
  if (!bucket || !Array.isArray(entries)) return;
  for (const raw of entries) {
    const entry = normalizeSecurityLookupEntry(raw);
    if (entry) {
      bucket.memoryMap.set(entry.symbol, entry);
    }
  }
}

function writeSecurityLookupSnapshot(dataDir, entries = [], { mergeExisting = true } = {}) {
  const raw = String(dataDir || '').trim();
  if (!raw || !fs.existsSync(path.resolve(raw))) return null;
  const outPath = getSecurityLookupSnapshotPath(raw);
  const merged = new Map();
  if (mergeExisting) {
    const existingBucket = getOrLoadSecuritySnapshotBucketReadOnly(raw);
    if (existingBucket) {
      for (const item of existingBucket.diskItems) merged.set(item.symbol, item);
      for (const item of existingBucket.memoryMap.values()) merged.set(item.symbol, item);
    }
  }
  for (const item of Array.isArray(entries) ? entries : []) {
    const norm = normalizeSecurityLookupEntry(item);
    if (norm) merged.set(norm.symbol, norm);
  }
  const items = [...merged.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  const payload = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), count: items.length, items }, null, 2) + '\n';
  const tmpPath = `${outPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, outPath);
  recordSecurityLookupEntriesInMemory(raw, items);
  return { ok: true, filePath: outPath, count: items.length };
}

function collectCombinedSecurityEntriesReadOnly(dataDir) {
  const bucket = getOrLoadSecuritySnapshotBucketReadOnly(dataDir);
  if (!bucket) return [];
  if (bucket.memoryMap.size === 0) return bucket.diskItems;
  const merged = new Map();
  for (const item of bucket.diskItems) merged.set(item.symbol, item);
  for (const item of bucket.memoryMap.values()) merged.set(item.symbol, item);
  return [...merged.values()];
}

function hasSecurityLookupSnapshotReadOnly(dataDir) {
  const bucket = getOrLoadSecuritySnapshotBucketReadOnly(dataDir);
  return Boolean(bucket && bucket.sig !== 'missing' && bucket.sig !== 'invalid');
}

function lookupSecurityInSnapshotReadOnly(rawQuery, { dataDir = '' } = {}) {
  const q = String(rawQuery || '').trim();
  if (!q || !dataDir) return null;
  const qLower = q.toLowerCase();
  const items = collectCombinedSecurityEntriesReadOnly(dataDir);
  if (items.length === 0) return null;

  for (const item of items) {
    const keys = [item.symbol, item.code, item.name, item.nameEn, ...(item.aliases || [])];
    if (keys.some((k) => typeof k === 'string' && k.trim().toLowerCase() === qLower)) {
      return {
        ok: true,
        found: true,
        symbol: item.symbol,
        code: item.code,
        name: item.name,
        marketKind: item.marketKind,
        source: 'security_lookup_snapshot',
      };
    }
  }
  return null;
}

function searchSecurityInSnapshotReadOnly(rawQuery, { dataDir = '', limit = 14 } = {}) {
  const q = String(rawQuery || '').trim();
  const cap = Math.max(1, Math.trunc(Number(limit) || 14));
  if (!q || !dataDir) return [];
  const qLower = q.toLowerCase();
  const items = collectCombinedSecurityEntriesReadOnly(dataDir);
  if (items.length === 0) return [];

  const exact = [];
  const prefix = [];
  const contains = [];
  for (const item of items) {
    const keys = [item.symbol, item.code, item.name, item.nameEn, ...(item.aliases || [])].filter(Boolean);
    const lowerKeys = keys.map((k) => k.toLowerCase());
    if (lowerKeys.some((k) => k === qLower)) exact.push(item);
    else if (lowerKeys.some((k) => k.startsWith(qLower))) prefix.push(item);
    else if (lowerKeys.some((k) => k.includes(qLower))) contains.push(item);
  }
  return [...exact, ...prefix, ...contains].slice(0, cap);
}

/**
 * 在物理 DB 规范路径字典序队列保护下执行子进程或临界区，并生成子进程移交环境变量。
 *
 * @param {string|string[]} dbPaths 目标 DuckDB 文件路径（单个或数组）
 * @param {object} [options]
 * @param {'read'|'write'} [options.mode='read']
 * @param {number} [options.timeoutMs=0] 等待锁超时毫秒数（0 表示不限）
 * @param {string} [options.owner=''] 持有者描述（用于错误提示与监控）
 * @param {string} [options.lockRoot=''] 显式覆盖锁根目录
 * @param {boolean} [options.failFastIfBusy=false] 写锁已被同进程持有时立即抛错而不排队
 * @param {(handoff: { handoffToken: string, handoffEnv: Record<string, string>, mode: string, targetPaths: string[], lockHashes: string[], lockFiles: string[], lockRoot: string }) => Promise<any>|any} spawnWithEnvFn
 */
async function withDbHandoffLock(dbPaths, options = {}, spawnWithEnvFn) {
  let opts = options;
  let fn = spawnWithEnvFn;
  if (typeof options === 'function') {
    fn = options;
    opts = {};
  }
  if (typeof fn !== 'function') {
    throw new Error('withDbHandoffLock requires a callback function');
  }

  const mode = opts?.mode === 'write' ? 'write' : 'read';
  const timeoutMs = Number.isFinite(Number(opts?.timeoutMs)) && Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  const owner = String(opts?.owner || '').trim();
  const lockRootOverride = String(opts?.lockRoot || '').trim();
  const failFastIfBusy = Boolean(opts?.failFastIfBusy);

  const handoff = buildDbHandoffEnv(dbPaths, { mode, lockRoot: lockRootOverride });
  const { handoffToken, targetPaths, lockHashes, lockRoot, env: handoffEnv } = handoff;
  const lockFiles = lockHashes.map((h) => path.join(lockRoot, `${h}.lock`));

  if (targetPaths.length === 0) {
    return await fn({ handoffToken, handoffEnv, mode, targetPaths, lockHashes, lockFiles, lockRoot });
  }

  if (failFastIfBusy && mode === 'write') {
    const busyOwner = getDbWriteLockOwner(targetPaths);
    if (busyOwner) {
      const err = new Error(`本地量化特征库正在执行写入任务（${busyOwner}），请等待完成后重试`);
      err.code = 'DB_WRITE_LOCKED';
      throw err;
    }
  }

  const acquiredHashes = [];
  try {
    // Acquire in strict lexicographic order of canonicalPath (guaranteed deadlock-free)
    for (let i = 0; i < targetPaths.length; i++) {
      const canon = targetPaths[i];
      const hash = lockHashes[i];
      const pending = acquireSingleKey(hash, canon, { mode, token: handoffToken, owner, timeoutMs });
      if (pending) {
        await pending;
      }
      acquiredHashes.push(hash);
    }

    return await fn({
      handoffToken,
      handoffEnv,
      mode,
      targetPaths,
      lockHashes,
      lockFiles,
      lockRoot,
    });
  } finally {
    for (let i = acquiredHashes.length - 1; i >= 0; i--) {
      releaseSingleKey(acquiredHashes[i], mode, handoffToken);
    }
  }
}

module.exports = {
  resolveDbLockRoot,
  getCanonicalDbPath,
  computeDbLockHash,
  getDbLockFilePath,
  getDbLockMetaPath,
  normalizeTargetDbPaths,
  buildDbHandoffEnv,
  withDbHandoffLock,
  isDbWriteLocked,
  getDbWriteLockOwner,
  isAnyDbWriteLocked,
  getActiveDbLocks,
  SECURITY_LOOKUP_FILENAME,
  getSecurityLookupSnapshotPath,
  hasSecurityLookupSnapshotReadOnly,
  lookupSecurityInSnapshotReadOnly,
  searchSecurityInSnapshotReadOnly,
  recordSecurityLookupEntriesInMemory,
  writeSecurityLookupSnapshot,
};
