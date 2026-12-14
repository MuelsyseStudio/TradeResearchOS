'use strict';

/**
 * 全量工作空间数据备份 ZIP 导出与安全还原服务（零外部依赖，纯 Node zlib PKZIP）
 *
 * 导出内容：
 * - 现行三库/*.md（方法论卡片库、行业前沿认知库、研判与复盘台账等）
 * - 个人研究状态数据（自选列表、画线、规则、交易账本、否决池、情绪链、闪念速记、短线复盘与审计日志）
 * - 默认排除 API Key 与授权私钥，避免备份文件外传时泄露凭证（可按需勾选仅恢复个人数据）
 *
 * 还原安全护栏：
 * - 严格禁止目录穿越（..）、绝对路径、未知后缀与未授权文件；
 * - 还原前自动在 backups/ 下留存当前现行三库的完整只读快照，100% 可逆。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const {
  APP_ROOT,
  PATHS,
  hasThreeLibraries,
  getStateDir,
  getStateDirReadOnly,
  getActiveProjectRootReadOnly,
  detectKbMode,
  stateSubDir,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('./app-paths.cjs');
const {
  canonicalStringify,
  computeEvidenceContentSha256,
  migrateEvidenceSnapshotOwnership,
  getWorkspaceHashReadOnly,
  getEvidenceRootDirReadOnly,
  getEvidenceRootDirForWrite,
  listWorkspaceEvidenceFilesReadOnly,
  isValidEvidenceRelativePath,
  SHA256_HEX_RE,
} = require('./evidence-snapshot-store.cjs');

const MULTIVOLUME_MANIFEST_SCHEMA = 'srw-workspace-backup-multivolume-v1';
const MULTIVOLUME_MANIFEST_FILENAME = 'backup-volume-manifest.json';
const RESTORE_TX_JOURNAL_FILENAME = '.restore-tx-journal.json';
const DEFAULT_MAX_VOLUME_MANIFEST_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_VOLUME_BYTES = 16 * 1024 * 1024;
const MIN_MAX_VOLUME_BYTES = 64 * 1024;
const DEFAULT_MAX_UPLOAD_VOLUME_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_BATCH_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_BATCH_ENTRIES = 50000;
const MIN_CONFIGURABLE_BATCH_ENTRIES = 10;
const MIN_CONFIGURABLE_UNCOMPRESSED_BYTES = 16 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;

function resolveBatchCapacityLimits(options = {}) {
  const rawMaxEntries = Number(options.maxEntries);
  const rawMaxEntryBytes = Number(options.maxEntryUncompressedBytes);
  const rawMaxTotalBytes = Number(options.maxTotalUncompressedBytes);
  const maxEntries =
    Number.isFinite(rawMaxEntries) && rawMaxEntries > 0
      ? Math.max(MIN_CONFIGURABLE_BATCH_ENTRIES, Math.floor(rawMaxEntries))
      : DEFAULT_MAX_BATCH_ENTRIES;
  const maxTotalUncompressedBytes =
    Number.isFinite(rawMaxTotalBytes) && rawMaxTotalBytes > 0
      ? Math.max(MIN_CONFIGURABLE_UNCOMPRESSED_BYTES, Math.floor(rawMaxTotalBytes))
      : DEFAULT_MAX_BATCH_UNCOMPRESSED_BYTES;
  const maxEntryUncompressedBytes = Math.min(
    maxTotalUncompressedBytes,
    Number.isFinite(rawMaxEntryBytes) && rawMaxEntryBytes > 0
      ? Math.max(MIN_CONFIGURABLE_UNCOMPRESSED_BYTES, Math.floor(rawMaxEntryBytes))
      : DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES
  );
  const rawManifestBytes = Number(options.maxVolumeManifestBytes);
  const maxVolumeManifestBytes = Math.min(maxEntryUncompressedBytes,
    Number.isFinite(rawManifestBytes) && rawManifestBytes > 0
      ? Math.max(1, Math.floor(rawManifestBytes)) : DEFAULT_MAX_VOLUME_MANIFEST_BYTES);
  return {
    maxEntries,
    maxEntryUncompressedBytes,
    maxVolumeManifestBytes,
    maxTotalUncompressedBytes,
  };
}

function backupError(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), {
    statusCode,
    code,
    publicError: true,
    backupError: true,
    ...extra,
  });
}

// 按工作空间隔离的便携状态文件：空白空间缺失该文件时，导出清单需显式记录 absentStateFiles，还原时同步清空目标旧数据
const WORKSPACE_SCOPED_STATE_FILES = new Set([
  'watchlist.local.json',
  'observation-anchors.local.json',
  'anchor-review-proposals.local.json',
  'anchor-approvals.local.json',
  'citation-verifications.local.json',
  'delayed-backfill-proposals.local.json',
  'custom-themes.local.json',
  'published-strategies.local.json',
  'trade-ledger.local.json',
  'veto-ledger.local.json',
  'quick-notes.local.json',
  'bot-watch-alerts.local.json',
  'bot-schedules.local.json',
  'bot-notifications.local.json',
  'slime-bot.local.json',
  'etf-shares-history.local.json',
  'trend-highboard-config.local.json',
  'agent-memory-core.md',
  'agent-memory-episodes.jsonl',
  'bot-learning.local.json',
  'agent-memory-before-upgrade.local.jsonl',
  'agent-memory-config.local.json',
  'session-tracker.local.json',
]);

function resolvePortableStatePath(stateDir, name) {
  if (WORKSPACE_SCOPED_STATE_FILES.has(name)) {
    return workspaceStateFile(name);
  }
  return path.join(stateDir, name);
}

// 按实际持久化文件名生成完整迁移清单（默认排除 API Key、授权私钥与实时审计日志覆盖）
const PORTABLE_STATE_ALLOWLIST = new Set([
  'watchlist.local.json',
  'observation-anchors.local.json',
  'anchor-review-proposals.local.json',
  'anchor-approvals.local.json',
  'citation-verifications.local.json',
  'delayed-backfill-proposals.local.json',
  'custom-themes.local.json',
  'published-strategies.local.json',
  'technical-alerts.local.json',
  'regulatory-watchlist.local.json',
  'chart-drawings.local.json',
  'sentiment-chain.local.json',
  'trade-ledger.local.json',
  'veto-ledger.local.json',
  'quick-notes.local.json',
  'short-term-cycle.local.json',
  'theme-rotation-history.local.json',
  'review-training.local.json',
  'brand-profile.local.json',
  'bot-watch-alerts.local.json',
  'bot-schedules.local.json',
  'bot-notifications.local.json',
  'slime-bot.local.json',
  'scheduler-config.local.json',
  'intel-hub-inbox.local.json',
  'intel-hub-watermarks.local.json',
  'etf-shares-history.local.json',
  'trend-highboard-config.local.json',
  'agent-memory-core.md',
  'agent-memory-episodes.jsonl',
  'bot-learning.local.json',
  'agent-memory-before-upgrade.local.jsonl',
  'agent-memory-config.local.json',
  'session-tracker.local.json',
]);

const REVIEW_SIDECAR_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})_review_structured\.json$/;
const STREAM_CHUNK_BYTES = 256 * 1024;

function isValidSidecarDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseReviewSidecarEntryName(norm) {
  const m = String(norm || '').match(/^market_packets\/(\d{4}-\d{2}-\d{2}_review_structured\.json)$/);
  if (!m) return null;
  const fileName = m[1];
  const tradeDate = fileName.slice(0, 10);
  if (!isValidSidecarDate(tradeDate)) return null;
  return { fileName, tradeDate };
}

function resolveWorkspaceMarketPacketsDirReadOnly(workspaceRoot = null) {
  const stateDir = getStateDirReadOnly();
  const defaultPacketsDir = path.join(stateDir, 'market_packets');
  const rawWs = workspaceRoot ? String(workspaceRoot).trim() : String(getActiveProjectRootReadOnly() || '').trim();
  if (!rawWs) return defaultPacketsDir;

  const targetResolved = path.resolve(rawWs);
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(APP_ROOT, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
    ? defParent
    : path.join(APP_ROOT, 'data');

  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return defaultPacketsDir;
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    return path.join(stateDir, `ws-sub-${portableHash}-market_packets`);
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-market_packets`);
}

function assertNoSymlinkChain(rootDir, targetPath, label = '') {
  const base = path.resolve(String(rootDir || ''));
  const dest = path.resolve(String(targetPath || ''));
  if (!base || !dest) {
    throw backupError(422, 'ILLEGAL_PATH', `无效的目标路径: ${label || targetPath}`);
  }
  const rel = path.relative(base, dest);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw backupError(422, 'ILLEGAL_PATH', `目标路径越界: ${label || targetPath}`);
  }
  const rootStat = fs.lstatSync(base, { throwIfNoEntry: false });
  if (rootStat && rootStat.isSymbolicLink()) {
    throw backupError(422, 'SYMLINK_FORBIDDEN', `禁止通过符号链接根目录操作: ${label || base}`);
  }
  if (!rel) return dest;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = base;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) {
      throw backupError(422, 'SYMLINK_FORBIDDEN', `检测到符号链接路径，已禁止覆写或读取: ${label || cur}`);
    }
  }
  return dest;
}

function listWorkspaceReviewSidecarsReadOnly(workspaceRoot = null) {
  const stateDir = getStateDirReadOnly();
  const packetsDir = resolveWorkspaceMarketPacketsDirReadOnly(workspaceRoot);
  if (!fs.existsSync(packetsDir)) return [];
  assertNoSymlinkChain(stateDir, packetsDir, 'market_packets');
  const out = [];
  for (const ent of fs.readdirSync(packetsDir, { withFileTypes: true })) {
    const m = REVIEW_SIDECAR_FILENAME_RE.exec(ent.name);
    if (!m || !isValidSidecarDate(m[1])) continue;
    const fullPath = path.join(packetsDir, ent.name);
    assertNoSymlinkChain(stateDir, fullPath, `market_packets/${ent.name}`);
    const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    out.push({
      fileName: ent.name,
      tradeDate: m[1],
      fullPath,
      relPath: `market_packets/${ent.name}`,
    });
  }
  return out.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

// 导出时可附带只读审计档案，还原时绝不覆盖当前存活的 audit-trail.local.jsonl
const AUDIT_TRAIL_FILENAME = 'audit-trail.local.jsonl';

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function inferMdKey(baseName) {
  if (baseName === '方法论卡片库.md') return 'methodology';
  if (baseName === '行业前沿认知库.md') return 'cognition';
  if (baseName === '研判与复盘台账.md') return 'ledger';
  return `md_${baseName.replace(/[^a-zA-Z0-9_\u4e00-\u9fa5]/g, '_')}`;
}

// Standard IEEE 802.3 CRC32
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crcState, buf, len = buf.length) {
  let c = crcState >>> 0;
  for (let i = 0; i < len; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function crc32(buf) {
  return (crc32Update(0xffffffff, buf, buf.length) ^ 0xffffffff) >>> 0;
}

function statAndSha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let bytes = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
      bytes += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, sha256: hash.digest('hex') };
}

function hashFileIfExists(filePath, containmentRoot = null, label = '') {
  if (containmentRoot) {
    assertNoSymlinkChain(containmentRoot, filePath, label);
  }
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw backupError(422, 'SYMLINK_FORBIDDEN', `检测到符号链接目标文件: ${label || filePath}`);
  }
  if (!st.isFile()) return null;
  return statAndSha256File(filePath);
}

/**
 * 纯 Node 解析标准 PKZIP 缓冲区（支持 Store=0 与 Deflate=8）
 */
function parseZipBuffer(buf, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('无效的 ZIP 备份文件（文件过小或损坏）');
  }
  const MAX_ENTRIES = Math.max(100, Number(options.maxEntries) || 10000);
  const MAX_UNCOMPRESSED_BYTES = Math.max(1024 * 1024, Number(options.maxUncompressedBytes) || 50 * 1024 * 1024);
  const maxMbLabel = `${Math.round(MAX_UNCOMPRESSED_BYTES / (1024 * 1024))}MB`;

  // Locate End of Central Directory (0x06054b50) from end
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('未检测到有效的 ZIP 文件尾签名（请确认上传的是标准 .zip 备份包）');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ENTRIES || cdOffset + cdSize > buf.length) {
    throw new Error(`ZIP 目录索引越界或文件数量超过安全上限（${MAX_ENTRIES}）`);
  }

  const entries = [];
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 中央目录结构损坏');
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const lfhOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue; // skip directory entry
    if (uncompSize > MAX_UNCOMPRESSED_BYTES || totalUncompressed + uncompSize > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 解压后总体积超过 ${maxMbLabel} 安全限制`);
    }

    if (lfhOffset + 30 > buf.length || buf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: ${name}`);
    }
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new Error(`ZIP 压缩数据区间越界: ${name}`);
    }
    const compSlice = buf.subarray(dataStart, dataStart + compSize);
    const remainingBudget = MAX_UNCOMPRESSED_BYTES - totalUncompressed;

    let raw;
    if (method === 0) {
      if (compSlice.length > remainingBudget) {
        throw new Error(`ZIP 实际解压体积超过 ${maxMbLabel} 安全限制`);
      }
      raw = Buffer.from(compSlice);
    } else if (method === 8) {
      try {
        raw = zlib.inflateRawSync(compSlice, { maxOutputLength: remainingBudget });
      } catch (err) {
        if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|Cannot create a Buffer/i.test(String(err.message)))) {
          throw new Error(`ZIP 实际解压体积超过 ${maxMbLabel} 安全限制（已拦截解压炸弹）`);
        }
        throw new Error(`ZIP 解压失败 (${name}): ${err.message}`);
      }
    } else {
      throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${name}`);
    }

    totalUncompressed += raw.length;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 实际解压总体积超过 ${maxMbLabel} 安全限制`);
    }
    if (raw.length !== uncompSize) {
      throw new Error(`ZIP 文件解压长度与声明不一致: ${name}（声明 ${uncompSize}，实际 ${raw.length}）`);
    }

    if (crc32(raw) !== expectedCrc) {
      throw new Error(`ZIP 文件 CRC32 校验失败（文件可能损坏）: ${name}`);
    }

    entries.push({ name, content: raw });
  }

  return entries;
}

// Strict typed allowlist projection for scheduler-config.local.json:
// Aligned 1:1 with scheduler-service.cjs bounds (integer interval 5-60, hour 15-23, minute 0-59) & NEVER copies webhooks/secrets.
const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const SCHEDULER_PORTABLE_SCHEMA = {
  enabled: { type: 'boolean' },
  intradayScanEnabled: { type: 'boolean' },
  intradayIntervalMin: { type: 'integer', min: 5, max: 60 },
  postMarketSnapshotEnabled: { type: 'boolean' },
  postMarketHour: { type: 'integer', min: 15, max: 23 },
  postMarketMinute: { type: 'integer', min: 0, max: 59 },
  onlyHighSeverityPush: { type: 'boolean' },
  timezone: { type: 'string', maxLen: 64, pattern: /^[A-Za-z0-9_/+:-]{1,64}$/ },
  checkIntervalMin: { type: 'integer', min: 5, max: 60 },
  marketOpenCheck: { type: 'boolean' },
  marketCloseCheck: { type: 'boolean' },
  morningTime: { type: 'string', maxLen: 8, pattern: HHMM_PATTERN },
  closeTime: { type: 'string', maxLen: 8, pattern: HHMM_PATTERN },
  eveningTime: { type: 'string', maxLen: 8, pattern: HHMM_PATTERN },
  quietHoursEnabled: { type: 'boolean' },
  quietStart: { type: 'string', maxLen: 8, pattern: HHMM_PATTERN },
  quietEnd: { type: 'string', maxLen: 8, pattern: HHMM_PATTERN },
  dailyDigestEnabled: { type: 'boolean' },
  anomalyAlertEnabled: { type: 'boolean' },
  stopLossAlertEnabled: { type: 'boolean' },
  staleCardAlertEnabled: { type: 'boolean' },
  minAlertSeverity: { type: 'enum', values: ['high', 'medium', 'info'] },
};

function isSafeScalarValue(v) {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function matchesTypedSpec(val, spec) {
  if (!spec) return false;
  if (spec.type === 'boolean') return typeof val === 'boolean';
  if (spec.type === 'integer' || spec.type === 'number') {
    if (typeof val !== 'number' || !Number.isFinite(val)) return false;
    if (spec.type === 'integer' && !Number.isInteger(val)) return false;
    if (spec.min != null && val < spec.min) return false;
    if (spec.max != null && val > spec.max) return false;
    return true;
  }
  if (spec.type === 'enum') {
    return typeof val === 'string' && Array.isArray(spec.values) && spec.values.includes(val);
  }
  if (spec.type === 'string') {
    if (typeof val !== 'string' || val.length > (spec.maxLen || 128)) return false;
    if (spec.pattern && !spec.pattern.test(val)) return false;
    return true;
  }
  return false;
}

function projectPortableSchedulerConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const clean = {};
  for (const [key, spec] of Object.entries(SCHEDULER_PORTABLE_SCHEMA)) {
    if (Object.prototype.hasOwnProperty.call(parsed, key) && matchesTypedSpec(parsed[key], spec)) {
      clean[key] = parsed[key];
    }
  }
  // Safe shallow schedules array projection (only id/name/cron/time/enabled/type scalar metadata)
  if (Array.isArray(parsed.jobs)) {
    clean.jobs = parsed.jobs
      .filter((j) => j && typeof j === 'object' && !Array.isArray(j))
      .map((j) => {
        const out = {};
        for (const jk of ['id', 'name', 'type', 'time', 'cron', 'enabled', 'intervalMin']) {
          if (Object.prototype.hasOwnProperty.call(j, jk) && isSafeScalarValue(j[jk])) {
            out[jk] = j[jk];
          }
        }
        return out;
      });
  }
  // Never export webhook URLs, secrets, signing tokens, custom headers, or enabled flags.
  if (parsed.webhooks && typeof parsed.webhooks === 'object' && !Array.isArray(parsed.webhooks)) {
    const nextHooks = {};
    for (const [hk, ch] of Object.entries(parsed.webhooks)) {
      if (!ch || typeof ch !== 'object' || Array.isArray(ch)) continue;
      nextHooks[hk] = {
        name: typeof ch.name === 'string' ? ch.name : hk,
        type: typeof ch.type === 'string' ? ch.type : hk,
        url: '',
        enabled: false,
        redactedOnExport: true,
      };
    }
    clean.webhooks = nextHooks;
  }
  if (Array.isArray(parsed.channels)) {
    clean.channels = parsed.channels
      .filter((ch) => ch && typeof ch === 'object' && !Array.isArray(ch))
      .map((ch) => ({
        id: typeof ch.id === 'string' ? ch.id : '',
        name: typeof ch.name === 'string' ? ch.name : '',
        type: typeof ch.type === 'string' ? ch.type : '',
        url: '',
        enabled: false,
        redactedOnExport: true,
      }));
  }
  clean._schemaVersion = 'portable-scheduler-v2';
  return clean;
}

function projectPortableMemoryConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const clean = { version: 1 };
  if (parsed.providerId === 'local_markdown_sqlite' || parsed.providerId === 'external_http_mem0') {
    clean.providerId = parsed.providerId;
  }
  for (const bk of ['autoDistillEnabled', 'preCompactionFlushEnabled', 'injectIntoDailyReview', 'injectIntoJudgment']) {
    if (typeof parsed[bk] === 'boolean') clean[bk] = parsed[bk];
  }
  if (typeof parsed.focusHalfLifeDays === 'number' && Number.isInteger(parsed.focusHalfLifeDays) && parsed.focusHalfLifeDays >= 3 && parsed.focusHalfLifeDays <= 365) {
    clean.focusHalfLifeDays = parsed.focusHalfLifeDays;
  }
  // Never export external MemoryProvider API key or active external push state
  if (parsed.externalHttp && typeof parsed.externalHttp === 'object' && !Array.isArray(parsed.externalHttp)) {
    clean.externalHttp = {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      userId: typeof parsed.externalHttp.userId === 'string' ? parsed.externalHttp.userId.slice(0, 64) : 'default-trader',
      timeoutMs:
        typeof parsed.externalHttp.timeoutMs === 'number' && Number.isInteger(parsed.externalHttp.timeoutMs) && parsed.externalHttp.timeoutMs >= 1000 && parsed.externalHttp.timeoutMs <= 15000
          ? parsed.externalHttp.timeoutMs
          : 4500,
      dualWriteLocal: typeof parsed.externalHttp.dualWriteLocal === 'boolean' ? parsed.externalHttp.dualWriteLocal : true,
      redactedOnExport: true,
    };
  }
  clean._schemaVersion = 'portable-agent-memory-v1';
  return clean;
}

function mergePreservedLocalMemoryConfig(targetPath, incomingBuf) {
  try {
    const incomingRaw = JSON.parse(incomingBuf.toString('utf8'));
    const portable = projectPortableMemoryConfig(incomingRaw);
    if (!portable) {
      if (fs.existsSync(targetPath)) return fs.readFileSync(targetPath);
      return Buffer.from(JSON.stringify({ version: 1, providerId: 'local_markdown_sqlite' }, null, 2) + '\n', 'utf8');
    }
    let localCfg = null;
    if (fs.existsSync(targetPath)) {
      try {
        const parsedLocal = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
        if (parsedLocal && typeof parsedLocal === 'object' && !Array.isArray(parsedLocal)) localCfg = parsedLocal;
      } catch {
        localCfg = null;
      }
    }
    const merged = { ...(localCfg || {}), ...portable };
    if (localCfg?.externalHttp && typeof localCfg.externalHttp === 'object' && !Array.isArray(localCfg.externalHttp)) {
      merged.externalHttp = localCfg.externalHttp;
    } else {
      merged.externalHttp = { enabled: false, baseUrl: '', apiKey: '', userId: 'default-trader', timeoutMs: 4500, dualWriteLocal: true };
    }
    return Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8');
  } catch {
    if (fs.existsSync(targetPath)) return fs.readFileSync(targetPath);
    return Buffer.from(JSON.stringify({ version: 1, providerId: 'local_markdown_sqlite' }, null, 2) + '\n', 'utf8');
  }
}

function sanitizeStateBufferForExport(name, rawBuf) {
  if (name === 'agent-memory-config.local.json') {
    try {
      const parsed = JSON.parse(rawBuf.toString('utf8'));
      const projected = projectPortableMemoryConfig(parsed);
      if (!projected) return { ok: false, reason: 'invalid_agent_memory_config_structure' };
      return { ok: true, content: Buffer.from(JSON.stringify(projected, null, 2) + '\n', 'utf8') };
    } catch {
      return { ok: false, reason: 'malformed_agent_memory_config_redacted' };
    }
  }
  if (name !== 'scheduler-config.local.json') return { ok: true, content: rawBuf };
  try {
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    const projected = projectPortableSchedulerConfig(parsed);
    if (!projected) {
      return { ok: false, reason: 'invalid_scheduler_config_structure' };
    }
    return { ok: true, content: Buffer.from(JSON.stringify(projected, null, 2) + '\n', 'utf8') };
  } catch {
    // Fail-closed: malformed scheduler config could contain plaintext webhook tokens; skip rather than leaking raw bytes
    return { ok: false, reason: 'malformed_scheduler_config_redacted' };
  }
}

function mergePreservedLocalWebhooks(targetPath, incomingBuf) {
  try {
    const incomingRaw = JSON.parse(incomingBuf.toString('utf8'));
    const portable = projectPortableSchedulerConfig(incomingRaw);
    if (!portable) {
      // Fail-closed: refuse malformed incoming scheduler config; preserve existing local file if any
      if (fs.existsSync(targetPath)) return fs.readFileSync(targetPath);
      return Buffer.from(JSON.stringify({ enabled: false, webhooks: {} }, null, 2) + '\n', 'utf8');
    }
    let localCfg = null;
    if (fs.existsSync(targetPath)) {
      try {
        const parsedLocal = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
        if (parsedLocal && typeof parsedLocal === 'object' && !Array.isArray(parsedLocal)) {
          localCfg = parsedLocal;
        }
      } catch {
        localCfg = null;
      }
    }
    // Always preserve local machine webhooks/channels (URL, secret, enabled); NEVER accept inbound webhook destinations from a ZIP!
    const merged = {
      ...(localCfg || {}),
      ...portable,
    };
    if (localCfg && localCfg.webhooks && typeof localCfg.webhooks === 'object' && !Array.isArray(localCfg.webhooks)) {
      merged.webhooks = localCfg.webhooks;
    } else {
      merged.webhooks = {};
    }
    if (localCfg && Array.isArray(localCfg.channels)) {
      merged.channels = localCfg.channels;
    } else {
      delete merged.channels;
    }
    return Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8');
  } catch {
    if (fs.existsSync(targetPath)) return fs.readFileSync(targetPath);
    return Buffer.from(JSON.stringify({ enabled: false, webhooks: {} }, null, 2) + '\n', 'utf8');
  }
}

const KB_SOURCE = /^(?:kb\.manifest\.yaml|cards\/(?:methodology|cognition|conflicts)\/[^/]+\.md|topics\/[^/]+\.md|events\/historical-versions\.manifest\.json|events\/[^/]+\.jsonl|meta\/[^/]+\.(?:yaml|json|md))$/u;

function kbTarget(relative) {
  const root = path.join(getActiveProjectRootReadOnly(), 'kb');
  if (!KB_SOURCE.test(relative) || /[<>:"\\|?*\x00-\x1f]/.test(relative) ||
      relative.split('/').some((p) => p.startsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) {
    throw new Error('知识库文件名无效：' + relative);
  }
  let current = root;
  for (const part of ['', ...relative.split('/')]) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('知识库路径含目录或文件链接：' + relative);
    }
  }
  return current;
}

const ARCHIVE_PAIR = ['events/historical-versions.jsonl','events/historical-versions.manifest.json'];
function validateArchivePair(files) {
  if (!ARCHIVE_PAIR.some(k=>files.has(k))) return;
  if (!ARCHIVE_PAIR.every(k=>files.has(k))) throw new Error('历史知识版本与来源清单必须成对备份。');
  const [jsonl,manifest]=ARCHIVE_PAIR.map(k=>{
    const entry=files.get(k);
    if(Buffer.isBuffer(entry)) return entry.toString('utf8');
    const bytes=fs.readFileSync(entry.stagedPath);
    if(entry.sha256 && sha256Buf(bytes)!==entry.sha256) throw new Error('历史版本暂存文件已变动。');
    return bytes.toString('utf8');
  });
  require('./kb/kb-versions.cjs').validateHistoricalArchive(jsonl,manifest);
}
function listKbSources() {
  const names = [];
  const dirs = ['cards/methodology', 'cards/cognition', 'cards/conflicts', 'topics', 'events', 'meta'];
  if (!fs.existsSync(kbTarget('kb.manifest.yaml'))) return names;
  names.push('kb.manifest.yaml');
  for (const dir of dirs) {
    const folder = path.join(getActiveProjectRootReadOnly(), 'kb', dir);
    if (!fs.existsSync(folder)) continue;
    for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
      const rel = dir + '/' + file.name;
      if (KB_SOURCE.test(rel)) {
        kbTarget(rel);
        if (file.isFile()) names.push(rel);
      }
    }
  }
  return names.sort();
}

// Run only after the original archive and preview token have been validated.
// A restore is a new revision in an existing workspace. Never concatenate
// histories from unrelated workspaces or reopen an already allocated number.
function retainKbHistory(validKb, touched, stagingDir = null) {
  const dir = path.join(getActiveProjectRootReadOnly(),'kb');
  const { knownWater, mergeWater } = require('./kb/kb-identities.cjs');
  const { history, appendRevisionPlan } = require('./kb/kb-versions.cjs');
  const readIncoming = name => {
    const value = validKb.get(name);
    if (!value) return null;
    if (!stagingDir) return value.toString('utf8');
    const bytes = fs.readFileSync(value.stagedPath);
    if (sha256Buf(bytes) !== value.sha256) throw new Error('还原暂存区内容已改变。');
    return bytes.toString('utf8');
  };
  const put = (name, raw) => {
    if (!touched.includes(name)) touched.push(name);
    const content = Buffer.from(raw,'utf8');
    if (!stagingDir) return validKb.set(name,content);
    const target = path.join(stagingDir,'retained-' + crypto.randomBytes(10).toString('hex'));
    fs.writeFileSync(target,content,{flag:'wx',flush:true});
    validKb.set(name,{name:'kb/' + name,relPath:name,stagedPath:target,bytes:content.length,sha256:sha256Buf(content)});
  };
  validateArchivePair(validKb);
  const v = 'events/versions.jsonl';
  const w = 'meta/identities.json';
  const incomingLog = readIncoming(v);
  if (incomingLog != null) history(dir,incomingLog);
  const incomingWater = readIncoming(w);
  const floor = knownWater(dir);
  const allocated = incomingWater == null ? {schemaVersion:1,highWater:{M:0,C:0,CF:0}} : JSON.parse(incomingWater);
  if (allocated?.schemaVersion !== 1 || !['M','C','CF'].every(k=>Number.isSafeInteger(allocated.highWater?.[k]) &&
        allocated.highWater[k] >= 0)) throw new Error('备份中的卡号登记不完整。');
  const oldWater = JSON.stringify(allocated.highWater);
  for (const name of validKb.keys()) {
    const m = /^cards\/[^/]+\/(M|C|CF)-(\d+)\.md$/i.exec(name);
    if (!m) continue;
    const key = m[1].toUpperCase();
    allocated.highWater[key] = Math.max(allocated.highWater[key],Number(m[2]));
  }
  const hasLocal = fs.existsSync(kbTarget('kb.manifest.yaml'));
  const incomingMax = JSON.stringify(allocated.highWater);
  mergeWater(allocated,floor);
  if (hasLocal && (fs.existsSync(kbTarget(w)) || incomingMax !== JSON.stringify(allocated.highWater) ||
      (incomingWater != null && oldWater !== incomingMax))) {
    put(w,JSON.stringify(allocated,null,2) + '\n');
  }
  if (!hasLocal) return;
  const records = 'events/records.jsonl';
  if (fs.existsSync(kbTarget(records))) put(records,fs.readFileSync(kbTarget(records),'utf8'));
  const plan = { action:'restore_archive', operationId:'restore_' + crypto.randomUUID(), files:{} };
  for (const name of touched) {
    if (!/^(?:cards\/[^/]+|topics)\/[^/]+\.md$/i.test(name)) continue;
    const target = kbTarget(name);
    const before = fs.existsSync(target) ? fs.readFileSync(target,'utf8') : '';
    const after = readIncoming(name);
    if (before !== after) plan.files[name] = {path:target,before,after:after ?? '',deleteAfter:after == null};
  }
  appendRevisionPlan(plan,dir);
  if (plan.files.kb_versions) put(v,plan.files.kb_versions.after);
  else if (fs.existsSync(kbTarget(v))) put(v,fs.readFileSync(kbTarget(v),'utf8'));
  else if (incomingLog != null) {
    // No local revisions and no changes. Keep the current root independent.
    validKb.delete(v);
    const pos = touched.indexOf(v);
    if (pos >= 0) touched.splice(pos,1);
  }
}

function exportFullBackupZip() {
  assertWorkspaceNotRecoveryLocked();
  recoverIncompleteRestoreTransactions();
  const entries = [];
  const markdownFiles = [];
  const stateFiles = [];
  const sidecarFiles = [];
  let auditArchived = false;
  const workspaceRoot = path.resolve(getActiveProjectRootReadOnly());

  // 1. Collect all Markdown files in active 现行三库
  if (fs.existsSync(PATHS.currentDir)) {
    assertNoSymlinkChain(workspaceRoot, PATHS.currentDir, '现行三库');
    for (const ent of fs.readdirSync(PATHS.currentDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const full = path.join(PATHS.currentDir, ent.name);
      assertNoSymlinkChain(workspaceRoot, full, `现行三库/${ent.name}`);
      entries.push({
        name: `现行三库/${ent.name}`,
        content: fs.readFileSync(full),
      });
      markdownFiles.push(ent.name);
    }
  }

  // 2. Collect all portable non-secret research state files from active state dir
  const stateDir = getStateDir();
  const absentStateFiles = [];
  const skippedRedactedFiles = [];
  if (fs.existsSync(stateDir)) {
    for (const name of PORTABLE_STATE_ALLOWLIST) {
      const full = resolvePortableStatePath(stateDir, name);
      if (fs.existsSync(full)) {
        assertNoSymlinkChain(stateDir, full, `state/${name}`);
      }
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const sanitized = sanitizeStateBufferForExport(name, fs.readFileSync(full));
        if (!sanitized.ok) {
          skippedRedactedFiles.push({ name, reason: sanitized.reason || 'redacted' });
          continue;
        }
        entries.push({
          name: `state/${name}`,
          content: sanitized.content,
        });
        stateFiles.push(name);
      } else if (WORKSPACE_SCOPED_STATE_FILES.has(name)) {
        absentStateFiles.push(name);
      }
    }
    const auditPath = path.join(stateDir, AUDIT_TRAIL_FILENAME);
    if (fs.existsSync(auditPath) && fs.statSync(auditPath).isFile()) {
      assertNoSymlinkChain(stateDir, auditPath, `audit-archive/${AUDIT_TRAIL_FILENAME}`);
      entries.push({
        name: `audit-archive/${AUDIT_TRAIL_FILENAME}`,
        content: fs.readFileSync(auditPath),
      });
      auditArchived = true;
    }
  } else {
    for (const name of WORKSPACE_SCOPED_STATE_FILES) {
      absentStateFiles.push(name);
    }
  }

  // 2b. Collect structured daily review sidecars (market_packets/*_review_structured.json)
  for (const sc of listWorkspaceReviewSidecarsReadOnly(workspaceRoot)) {
    entries.push({
      name: sc.relPath,
      content: fs.readFileSync(sc.fullPath),
    });
    sidecarFiles.push(sc.fileName);
  }

  const kbFiles = listKbSources();
  validateArchivePair(new Map(kbFiles.filter(k=>ARCHIVE_PAIR.includes(k)).map(k=>[k,{stagedPath:kbTarget(k)}])));
  for (const name of kbFiles) {
    entries.push({ name: 'kb/' + name, content: fs.readFileSync(kbTarget(name)) });
  }
  const manifest = {
    kbFiles,
    kbMode: kbFiles.length ? 'v2' : 'v1',
    schema: kbFiles.length ? 'srw-workspace-backup-v4' : 'srw-workspace-backup-v3',
    createdAt: new Date().toISOString(),
    markdownFiles,
    stateFiles,
    sidecarFiles,
    absentStateFiles,
    skippedRedactedFiles,
    auditArchived,
    note: '本备份包含现行三库 Markdown、完整研究状态数据、结构化复盘 Sidecar 与只读审计归档（含空白空间的未配置自选状态），默认排除 AI API Key、数据源密钥、Webhook 凭据与授权私钥。还原时不会覆盖当前审计历史，并保留本机已有 Webhook 配置。',
  };
  entries.push({
    name: 'backup-manifest.json',
    content: JSON.stringify(manifest, null, 2) + '\n',
  });

  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  if (entries.length > 10000 || entries.reduce((total, e) => total + Buffer.byteLength(e.content), 0) > 50 * 1024 * 1024) {
    throw new Error('本次备份超过可还原容量（10,000 份文件或 50 MiB 原文）。');
  }
  const { buildZipBuffer } = require('./diagnostic-service.cjs');
  const buffer = buildZipBuffer(entries);
  if (buffer.length > 24 * 1024 * 1024) throw new Error('备份超过 24 MiB 单包还原上限，请使用工作区文件迁移。');
  return {
    fileName: `research-workbench-backup-${stamp}.zip`,
    buffer,
    manifest,
  };
}

function createPreRestoreSnapshot(kbTouched = [], newMd = [], extraOpts = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupId = `pre-zip-restore-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = path.join(stateSubDir('backups'), backupId);
  const stateSnapDir = path.join(dir, 'state');
  const evidenceSnapDir = path.join(dir, 'evidence_snapshots');
  const sidecarsSnapDir = path.join(dir, 'sidecars');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateSnapDir, { recursive: true });

  const workspaceRoot = path.resolve(PATHS.projectRoot);
  const files = [];
  if (fs.existsSync(PATHS.currentDir)) {
    assertNoSymlinkChain(workspaceRoot, PATHS.currentDir, '现行三库');
    for (const ent of fs.readdirSync(PATHS.currentDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const src = path.join(PATHS.currentDir, ent.name);
      assertNoSymlinkChain(workspaceRoot, src, `现行三库/${ent.name}`);
      const copied = copyFileDurableAndHash(src, path.join(dir, ent.name));
      files.push({
        key: inferMdKey(ent.name),
        label: ent.name,
        fileName: ent.name,
        targetPath: src,
        sha256Before: copied.sha256,
        versionBefore: 'pre-zip',
        versionAfter: 'restored',
      });
    }
  }

  const stateFiles = [];
  const stateDir = getStateDir();
  for (const name of PORTABLE_STATE_ALLOWLIST) {
    const src = resolvePortableStatePath(stateDir, name);
    assertNoSymlinkChain(stateDir, src, `state/${name}`);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      const copied = copyFileDurableAndHash(src, path.join(stateSnapDir, name));
      stateFiles.push({
        label: name,
        targetPath: src,
        sha256Before: copied.sha256,
        existed: true,
      });
    } else {
      // 记录状态文件的原始缺失状态，便于手工恢复此快照时一并清理后续导入产生的自选文件
      stateFiles.push({
        label: name,
        targetPath: src,
        sha256Before: null,
        existed: false,
      });
    }
  }

  for (const baseName of newMd) {
    const target = path.join(PATHS.currentDir, baseName);
    assertNoSymlinkChain(workspaceRoot, target, `现行三库/${baseName}`);
    files.push({ label: baseName, fileName: baseName, existedBefore: false, targetPath: target });
  }
  for (const name of kbTouched) {
    const target = kbTarget(name);
    const existedBefore = fs.existsSync(target);
    const backupFileName = 'kb-' + sha256Buf(name) + '.bak';
    if (existedBefore) copyFileDurableAndHash(target, path.join(dir, backupFileName));
    files.push({ key: 'kb_' + sha256Buf(name), relToProject: 'kb/' + name, label: 'kb/' + name,
      backupFileName, existedBefore, targetPath: target });
  }

  const evidenceFiles = [];
  const managesEvidence = Boolean(extraOpts && extraOpts.includeEvidence);
  if (managesEvidence) {
    const existingEv = listWorkspaceEvidenceFilesReadOnly();
    const touchedSet = new Set(Array.isArray(extraOpts.evidenceTouchedRelPaths) ? extraOpts.evidenceTouchedRelPaths : []);
    for (const ev of existingEv) {
      touchedSet.add(ev.relPath);
    }
    const evRoot = getEvidenceRootDirReadOnly();
    const evContainmentRoot = isInsidePath(stateDir, evRoot) ? stateDir : evRoot;
    for (const relPath of [...touchedSet].sort()) {
      if (!isValidEvidenceRelativePath(relPath)) continue;
      const target = path.join(evRoot, ...relPath.split('/'));
      assertNoSymlinkChain(evContainmentRoot, target, `evidence_snapshots/${relPath}`);
      const existedBefore = fs.existsSync(target) && fs.statSync(target).isFile();
      const snapDest = path.join(evidenceSnapDir, ...relPath.split('/'));
      let sha256Before = null;
      if (existedBefore) {
        const copied = copyFileDurableAndHash(target, snapDest);
        sha256Before = copied.sha256;
      }
      evidenceFiles.push({
        relPath,
        targetPath: target,
        existedBefore,
        sha256Before,
      });
    }
  }

  const sidecars = [];
  const existingSidecars = listWorkspaceReviewSidecarsReadOnly(workspaceRoot);
  const touchedSidecars = new Set(
    Array.isArray(extraOpts?.sidecarTouchedFileNames) ? extraOpts.sidecarTouchedFileNames : []
  );
  for (const sc of existingSidecars) touchedSidecars.add(sc.fileName);
  const managesSidecars = Boolean(extraOpts?.includeSidecars) || touchedSidecars.size > 0;
  if (managesSidecars) {
    const packetsDir = resolveWorkspaceMarketPacketsDirReadOnly(workspaceRoot);
    for (const fileName of [...touchedSidecars].sort()) {
      const m = REVIEW_SIDECAR_FILENAME_RE.exec(fileName);
      if (!m || !isValidSidecarDate(m[1])) continue;
      const tradeDate = m[1];
      const target = path.join(packetsDir, fileName);
      assertNoSymlinkChain(stateDir, target, `market_packets/${fileName}`);
      const existedBefore = fs.existsSync(target) && fs.statSync(target).isFile();
      let sha256Before = null;
      let bytes = 0;
      if (existedBefore) {
        const copied = copyFileDurableAndHash(target, path.join(sidecarsSnapDir, fileName));
        sha256Before = copied.sha256;
        bytes = copied.bytes;
      }
      sidecars.push({
        tradeDate,
        fileName,
        targetPath: target,
        existedBefore,
        sha256Before,
        bytes,
      });
    }
  }

  const existingStateCount = stateFiles.filter((s) => s.existed !== false).length;
  const existingEvidenceCount = evidenceFiles.filter((e) => e.existedBefore).length;
  const existingSidecarCount = sidecars.filter((s) => s.existedBefore).length;
  const manifest = {
    backupId,
    workspaceRoot: PATHS.projectRoot,
    workspaceHash: getWorkspaceHashReadOnly(),
    createdAt: new Date().toISOString(),
    action: 'backup.zip_import_pre_snapshot',
    summary: [
      `ZIP 全量备份还原前自动留存快照（${files.length} 份三库 Markdown + ${existingStateCount} 份研究状态文件${
        existingSidecarCount > 0 ? ` + ${existingSidecarCount} 份结构化 Sidecar` : ''
      }${
        existingEvidenceCount > 0 ? ` + ${existingEvidenceCount} 份证据快照/图片` : ''
      }）`,
    ],
    files,
    stateFiles,
    ...(sidecars.length > 0 ? { sidecars } : {}),
    ...(managesEvidence ? { managesEvidence: true, evidenceFiles } : evidenceFiles.length > 0 ? { evidenceFiles } : {}),
  };
  atomicWriteBufferDurable(path.join(dir, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));
  return { backupId, dir, stateSnapDir, evidenceSnapDir, sidecarsSnapDir, manifest };
}

const { renameSyncWithRetry } = require('./atomic-rename.cjs');

function atomicWriteBuffer(targetPath, buf) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.srw-zip.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buf);
    renameSyncWithRetry(tmpPath, targetPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // preserve original error
    }
  }
}

function atomicWriteBufferDurable(targetPath, buf) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.srw-tx.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w');
    fs.writeSync(fd, buf, 0, buf.length);
    try { fs.fsyncSync(fd); } catch { /* ignore fsync unsupported on virtual fs */ }
    fs.closeSync(fd);
    fd = null;
    renameSyncWithRetry(tmpPath, targetPath);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function atomicCopyFileStream(srcPath, targetPath, { expectedSha256 = null, durable = false } = {}) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tag = durable ? 'srw-tx' : 'srw-zip';
  const tmpPath = `${targetPath}.${tag}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let srcFd = null;
  let dstFd = null;
  let bytes = 0;
  try {
    srcFd = fs.openSync(srcPath, 'r');
    dstFd = fs.openSync(tmpPath, 'w');
    for (;;) {
      const n = fs.readSync(srcFd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      const view = n === chunk.length ? chunk : chunk.subarray(0, n);
      hash.update(view);
      fs.writeSync(dstFd, view, 0, n);
      bytes += n;
    }
    if (durable) {
      try { fs.fsyncSync(dstFd); } catch { /* ignore fsync unsupported on virtual fs */ }
    }
    fs.closeSync(dstFd);
    dstFd = null;
    fs.closeSync(srcFd);
    srcFd = null;
    const digest = hash.digest('hex');
    if (expectedSha256 && digest !== expectedSha256) {
      throw backupError(409, 'STAGING_TAMPERED', `流式写入校验失败，文件摘要不一致: ${path.basename(targetPath)}`);
    }
    renameSyncWithRetry(tmpPath, targetPath);
    return { bytes, sha256: digest };
  } finally {
    if (dstFd !== null) {
      try { fs.closeSync(dstFd); } catch {}
    }
    if (srcFd !== null) {
      try { fs.closeSync(srcFd); } catch {}
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function copyFileDurableAndHash(srcPath, destPath) {
  return atomicCopyFileStream(srcPath, destPath, { durable: true });
}

function restoredStateContent(item, target) {
  if (item.baseName === 'scheduler-config.local.json') return mergePreservedLocalWebhooks(target, item.content);
  if (item.baseName === 'agent-memory-config.local.json') return mergePreservedLocalMemoryConfig(target, item.content);
  return item.content;
}

function importFullBackupZip(zipInput, options = {}) {
  assertWorkspaceNotRecoveryLocked();
  recoverIncompleteRestoreTransactions();
  const buf = Buffer.isBuffer(zipInput)
    ? zipInput
    : Buffer.from(String(zipInput || '').replace(/^data:[^;]+;base64,/, ''), 'base64');

  const entries = parseZipBuffer(buf);
  const validMd = [];
  const validState = [];
  const validSidecars = [];
  const skipped = [];
  const validKb = new Map();
  const seen = new Set();
  let archivedImportedAudit = null;
  let parsedManifest = null;

  for (const entry of entries) {
    const norm = String(entry.name || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || norm.includes('..') || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
      throw new Error(`检测到非法路径条目，已中止还原: ${entry.name}`);
    }
    const id = norm.toLowerCase();
    if (seen.has(id)) throw new Error('备份文件名重复：' + norm);
    seen.add(id);
    if (norm.startsWith('kb/')) {
      const name = norm.slice(3);
      kbTarget(name);
      validKb.set(name, entry.content);
      continue;
    }
    if (norm === 'backup-manifest.json') {
      try {
        parsedManifest = JSON.parse(entry.content.toString('utf8'));
      } catch {
        parsedManifest = null;
      }
      continue;
    }

    // 0. market_packets/<YYYY-MM-DD>_review_structured.json (v2.0 复盘结构化 Sidecar)
    const sidecarMeta = parseReviewSidecarEntryName(norm);
    if (sidecarMeta) {
      const parsedSc = JSON.parse(entry.content.toString('utf8'));
      if (!parsedSc || typeof parsedSc !== 'object' || Array.isArray(parsedSc)) {
        throw new Error(`复盘结构化 Sidecar JSON 结构无效: ${norm}`);
      }
      validSidecars.push({ ...sidecarMeta, content: entry.content });
      continue;
    }

    // 1. 现行三库/*.md (also allow top-level 3-library *.md; exclude state/* and portable state md files)
    const mdMatch = !norm.startsWith('state/') ? norm.match(/^(?:现行三库\/)?([^/]+\.md)$/i) : null;
    if (mdMatch && !PORTABLE_STATE_ALLOWLIST.has(mdMatch[1])) {
      const baseName = mdMatch[1];
      if (!/^[\u4e00-\u9fa5A-Za-z0-9._\-（）() ]+\.md$/.test(baseName)) {
        skipped.push(norm);
        continue;
      }
      validMd.push({ baseName, content: entry.content });
      continue;
    }

    // 2. 审计历史绝不覆盖现行 audit-trail.local.jsonl，改为归档留存
    const auditMatch = norm.match(/^(?:state\/|audit-archive\/)?([^/]+)$/);
    if (auditMatch && auditMatch[1] === AUDIT_TRAIL_FILENAME) {
      archivedImportedAudit = entry.content;
      continue;
    }

    // 3. state/<allowed-state-file>
    const stateMatch = norm.match(/^(?:state\/)?([^/]+)$/);
    if (stateMatch && PORTABLE_STATE_ALLOWLIST.has(stateMatch[1])) {
      const text = entry.content.toString('utf8');
      if (stateMatch[1].endsWith('.json')) {
        JSON.parse(text);
      }
      validState.push({ baseName: stateMatch[1], content: entry.content });
      continue;
    }

    skipped.push(norm);
  }

  const presentStateNames = new Set(validState.map((x) => x.baseName));
  // 仅当新版备份清单显式声明 absentStateFiles 时，还原期才清理目标工作空间对应旧状态文件（保留旧格式 v2 缺项兼容行为）
  const explicitAbsentState = Array.isArray(parsedManifest?.absentStateFiles)
    ? parsedManifest.absentStateFiles.filter(
        (name) =>
          typeof name === 'string' &&
          PORTABLE_STATE_ALLOWLIST.has(name) &&
          WORKSPACE_SCOPED_STATE_FILES.has(name) &&
          !presentStateNames.has(name)
      )
    : [];

  const hasKb = parsedManifest?.schema === 'srw-workspace-backup-v4';
  if (hasKb) validateArchivePair(validKb);
  if (hasKb || validKb.size) {
    const declared = parsedManifest?.kbFiles;
    if (!hasKb || !Array.isArray(declared) || !validKb.has('kb.manifest.yaml') ||
        JSON.stringify([...validKb.keys()].sort()) !== JSON.stringify([...declared].sort())) {
      throw new Error('v2 知识库清单与文件不一致，请重新导出完整备份。');
    }
  }
  if (!hasKb && validMd.length === 0 && validState.length === 0 && explicitAbsentState.length === 0 && validSidecars.length === 0) {
    throw new Error('备份包中未检测到任何有效的三库 Markdown 或受支持的状态文件');
  }

  // Always snapshot current 3-library files + state files before overwriting!
  const stateDir = getStateDirReadOnly();
  const workspace = getActiveProjectRootReadOnly();
  const currentDir = path.join(workspace, '现行三库');
  const packetsDir = resolveWorkspaceMarketPacketsDirReadOnly(workspace);
  const stateTarget = name => WORKSPACE_SCOPED_STATE_FILES.has(name) ? workspaceStateFileReadOnly(name) : path.join(stateDir, name);
  const includedKbKeys = new Set([...validKb.keys()].map(name => process.platform === 'win32' ? name.toLowerCase() : name));
  const removedKb = hasKb ? listKbSources().filter(name => !includedKbKeys.has(process.platform === 'win32' ? name.toLowerCase() : name)) : [];
  const kbTouched = [...validKb.keys(), ...removedKb];

  const managesSidecars = Array.isArray(parsedManifest?.sidecarFiles) || validSidecars.length > 0;
  const incomingSidecarMap = new Map(validSidecars.map((sc) => [sc.fileName, sc]));
  const existingSidecars = managesSidecars ? listWorkspaceReviewSidecarsReadOnly(workspace) : [];
  const removedSidecars = managesSidecars
    ? existingSidecars.map((sc) => sc.fileName).filter((fn) => !incomingSidecarMap.has(fn))
    : [];
  const sidecarsTouched = [...new Set([...incomingSidecarMap.keys(), ...removedSidecars])].sort();

  const changes = { add: [], replace: [], clear: [], same: [] };
  const stamp = crypto.createHash('sha256').update(buf).update(workspace);
  function inspect(label, target, next, containmentRoot) {
    if (containmentRoot) assertNoSymlinkChain(containmentRoot, target, label);
    const oldInfo = hashFileIfExists(target, containmentRoot, label);
    const action = next == null
      ? (oldInfo ? 'clear' : 'same')
      : !oldInfo
      ? 'add'
      : (oldInfo.bytes === next.length && oldInfo.sha256 === sha256Buf(next))
      ? 'same'
      : 'replace';
    stamp.update(JSON.stringify([label, oldInfo && oldInfo.sha256, action]));
    changes[action].push(label);
  }
  for (const it of validMd) inspect('现行三库/' + it.baseName, path.join(currentDir, it.baseName), it.content, workspace);
  for (const it of validState) {
    const target = stateTarget(it.baseName);
    inspect('state/' + it.baseName, target, restoredStateContent(it, target), stateDir);
  }
  for (const name of explicitAbsentState) inspect('state/' + name, stateTarget(name), null, stateDir);
  for (const fileName of sidecarsTouched) {
    const sc = incomingSidecarMap.get(fileName);
    inspect('market_packets/' + fileName, path.join(packetsDir, fileName), sc ? sc.content : null, stateDir);
  }
  for (const name of kbTouched) inspect('kb/' + name, kbTarget(name), validKb.get(name), workspace);
  const preview = { workspace, createdAt: parsedManifest?.createdAt || null,
    kbMode: hasKb ? 'v2' : 'v1', targetKbMode: detectKbMode(workspace), changes, token: stamp.digest('hex') };
  if (options.preview) return preview;
  if (options.expectedToken != null && options.expectedToken !== preview.token) {
    throw Object.assign(new Error('工作区或文件已变化，请重新选择备份并核对预览。'), { statusCode: 409 });
  }
  if (hasKb) retainKbHistory(validKb,kbTouched);
  const snap = createPreRestoreSnapshot(
    kbTouched,
    validMd.filter(it => !fs.existsSync(path.join(PATHS.currentDir, it.baseName))).map(it => it.baseName),
    { includeSidecars: managesSidecars, sidecarTouchedFileNames: sidecarsTouched }
  );

  const activeWorkspaceRoot = path.resolve(PATHS.projectRoot);
  const activeStateDir = getStateDir();
  assertNoSymlinkChain(activeWorkspaceRoot, PATHS.currentDir, '现行三库');
  fs.mkdirSync(PATHS.currentDir, { recursive: true });
  fs.mkdirSync(activeStateDir, { recursive: true });

  // Track every touched target so any mid-restore failure rolls back cleanly without mixed state
  const rollbackLog = [];
  const writerFn = typeof options._writeFileFn === 'function' ? options._writeFileFn : atomicWriteBuffer;
  const clearedState = [];
  const restoredSidecars = [];
  const clearedSidecars = [];

  try {
    for (const item of validMd) {
      const target = path.join(PATHS.currentDir, item.baseName);
      assertNoSymlinkChain(activeWorkspaceRoot, target, '现行三库/' + item.baseName);
      const existed = fs.existsSync(target);
      const snapCopy = path.join(snap.dir, item.baseName);
      rollbackLog.push({ target, existed, snapCopy, containmentRoot: activeWorkspaceRoot });
      writerFn(target, item.content, item.baseName);
    }
    for (const item of validState) {
      const target = resolvePortableStatePath(activeStateDir, item.baseName);
      assertNoSymlinkChain(activeStateDir, target, 'state/' + item.baseName);
      const existed = fs.existsSync(target);
      const snapCopy = path.join(snap.stateSnapDir, item.baseName);
      rollbackLog.push({ target, existed, snapCopy, containmentRoot: activeStateDir });
      writerFn(target, restoredStateContent(item, target), item.baseName);
    }
    for (const absentName of explicitAbsentState) {
      const target = resolvePortableStatePath(activeStateDir, absentName);
      assertNoSymlinkChain(activeStateDir, target, 'state/' + absentName);
      const existed = fs.existsSync(target);
      const snapCopy = path.join(snap.stateSnapDir, absentName);
      if (existed) {
        rollbackLog.push({ target, existed: true, snapCopy, containmentRoot: activeStateDir });
        if (typeof options._unlinkFileFn === 'function') {
          options._unlinkFileFn(target, absentName);
        } else {
          fs.unlinkSync(target);
        }
        clearedState.push(absentName);
      }
    }
    if (managesSidecars) {
      const activePacketsDir = resolveWorkspaceMarketPacketsDirReadOnly(activeWorkspaceRoot);
      for (const fileName of sidecarsTouched) {
        const target = path.join(activePacketsDir, fileName);
        assertNoSymlinkChain(activeStateDir, target, 'market_packets/' + fileName);
        const existed = fs.existsSync(target);
        const snapCopy = path.join(snap.sidecarsSnapDir, fileName);
        const incoming = incomingSidecarMap.get(fileName);
        if (incoming) {
          rollbackLog.push({ target, existed, snapCopy, containmentRoot: activeStateDir });
          fs.mkdirSync(path.dirname(target), { recursive: true });
          writerFn(target, incoming.content, 'market_packets/' + fileName);
          restoredSidecars.push(fileName);
        } else if (existed) {
          rollbackLog.push({ target, existed: true, snapCopy, containmentRoot: activeStateDir });
          if (typeof options._unlinkFileFn === 'function') {
            options._unlinkFileFn(target, 'market_packets/' + fileName);
          } else {
            fs.unlinkSync(target);
          }
          clearedSidecars.push(fileName);
        }
      }
    }
    if (hasKb) {
      // Empty knowledge bases also need the cards directory for mode detection.
      assertNoSymlinkChain(activeWorkspaceRoot, path.join(PATHS.kbDir, 'cards'), 'kb/cards');
      fs.mkdirSync(path.join(PATHS.kbDir, 'cards'), { recursive: true });
      for (const name of kbTouched) {
        const target = kbTarget(name);
        assertNoSymlinkChain(activeWorkspaceRoot, target, 'kb/' + name);
        rollbackLog.push({ target, existed: fs.existsSync(target), snapCopy: path.join(snap.dir, 'kb-' + sha256Buf(name) + '.bak'), containmentRoot: activeWorkspaceRoot });
        if (validKb.has(name)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          writerFn(target, validKb.get(name), 'kb/' + name);
        } else {
          fs.unlinkSync(target);
        }
      }
      require('./kb/kb-sqlite.cjs').syncKbToSqlite(PATHS.kbDir, { forceRebuild: true, refreshTopics: false });
    }
    if (archivedImportedAudit) {
      const archiveStamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archiveFile = path.join(activeStateDir, `audit-trail.imported-${archiveStamp}.jsonl`);
      assertNoSymlinkChain(activeStateDir, archiveFile, path.basename(archiveFile));
      atomicWriteBuffer(archiveFile, archivedImportedAudit);
    }
  } catch (err) {
    // Atomic rollback in reverse order
    for (let i = rollbackLog.length - 1; i >= 0; i--) {
      const rec = rollbackLog[i];
      try {
        if (rec.containmentRoot) assertNoSymlinkChain(rec.containmentRoot, rec.target, rec.target);
        if (rec.existed && fs.existsSync(rec.snapCopy)) {
          atomicCopyFileStream(rec.snapCopy, rec.target);
        } else if (!rec.existed && fs.existsSync(rec.target)) {
          fs.unlinkSync(rec.target);
        }
      } catch {
        // best effort rollback
      }
    }
    if (hasKb && PATHS.kbMode === 'v2') {
      try { require('./kb/kb-sqlite.cjs').syncKbToSqlite(PATHS.kbDir, { forceRebuild: true, refreshTopics: false }); } catch {}
    }
    throw new Error(`备份还原中途失败，已自动回滚至还原前状态（快照 ${snap.backupId}）：${err.message}`);
  }

  try {
    const { onMemoryWorkspaceRestored } = require('./memory/index.cjs');
    onMemoryWorkspaceRestored();
  } catch {
    // non-fatal
  }

  return {
    ok: true,
    preRestoreBackupId: snap.backupId,
    restoredKb: [...validKb.keys()],
    restoredMarkdown: validMd.map((x) => x.baseName),
    restoredState: validState.map((x) => x.baseName),
    clearedState,
    ...(restoredSidecars.length > 0 ? { restoredSidecars } : {}),
    ...(clearedSidecars.length > 0 ? { clearedSidecars } : {}),
    auditTrailPreserved: true,
    skippedCount: skipped.length,
  };
}

// ============================================================================
// Phase 1 · 多卷流式导出与分卷核验还原（突破 24 MiB 单包 / 50 MiB 原文 / zipBase64 天花板）
// ============================================================================

function getExportSessionsRoot() {
  const dir = path.join(stateSubDir('backups'), '.export-sessions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getExportSessionsRootReadOnly() {
  return path.join(getStateDirReadOnly(), 'backups', '.export-sessions');
}

function getRestoreStagingRoot() {
  const dir = path.join(stateSubDir('backups'), '.restore-staging');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getRestoreStagingRootReadOnly() {
  return path.join(getStateDirReadOnly(), 'backups', '.restore-staging');
}

function getRestoreTxJournalPathReadOnly() {
  return path.join(getStateDirReadOnly(), 'backups', RESTORE_TX_JOURNAL_FILENAME);
}

function getRestoreTxJournalPath() {
  return path.join(stateSubDir('backups'), RESTORE_TX_JOURNAL_FILENAME);
}

function isInsidePath(baseDir, candidatePath) {
  if (!baseDir || !candidatePath) return false;
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidatePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 依据磁盘持久化事务日志与 preRestoreBackupId 快照执行幂等回滚（覆盖跨进程强杀/异常中断恢复）
 */
function rollbackTransactionJournal(journal) {
  if (!journal || typeof journal !== 'object') {
    throw backupError(500, 'INVALID_RESTORE_JOURNAL', '还原事务日志格式损坏');
  }
  const backupDir = path.resolve(String(journal.backupDir || ''));
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw backupError(500, 'RESTORE_SNAPSHOT_MISSING', `无法定位还原前快照目录: ${journal.preRestoreBackupId || 'unknown'}`);
  }

  const currentDir = path.resolve(String(journal.currentDir || ''));
  const stateDir = path.resolve(String(journal.stateDir || ''));
  const kbDir = path.resolve(String(journal.kbDir || ''));
  const evidenceRoot = path.resolve(String(journal.evidenceRoot || ''));
  const packetsDir = journal.packetsDir ? path.resolve(String(journal.packetsDir)) : null;
  const workspaceRoot = journal.workspaceRoot ? path.resolve(String(journal.workspaceRoot)) : path.dirname(currentDir);

  const restoredFiles = [];
  const removedFiles = [];

  const cleanupStrayTmpForTarget = (target) => {
    const dir = path.dirname(target);
    const base = path.basename(target);
    const legacyTmp = `${target}.srw-zip.tmp`;
    try { if (fs.existsSync(legacyTmp)) fs.unlinkSync(legacyTmp); } catch {}
    try {
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith(`${base}.srw-zip.`) && name.endsWith('.tmp')) {
            try { fs.unlinkSync(path.join(dir, name)); } catch {}
          }
        }
      }
    } catch {}
  };

  const restoreTargetList = (list, expectedRoot, pruneRoot, symlinkRoot = expectedRoot) => {
    for (let i = (Array.isArray(list) ? list.length : 0) - 1; i >= 0; i--) {
      const rec = list[i];
      if (!rec || !rec.target) continue;
      const target = path.resolve(String(rec.target));
      if (!isInsidePath(expectedRoot, target)) {
        throw backupError(500, 'INVALID_RESTORE_JOURNAL', `事务日志目标路径越界: ${rec.target}`);
      }
      assertNoSymlinkChain(symlinkRoot, target, rec.label || rec.target);
      cleanupStrayTmpForTarget(target);

      if (rec.existedBefore) {
        const snapCopy = path.resolve(String(rec.snapCopy || ''));
        if (!isInsidePath(backupDir, snapCopy) || !fs.existsSync(snapCopy)) {
          throw backupError(500, 'RESTORE_SNAPSHOT_FILE_MISSING', `还原前快照文件缺失，无法安全恢复: ${rec.label || rec.target}`);
        }
        const snapStat = statAndSha256File(snapCopy);
        if (rec.sha256Before && snapStat.sha256 !== rec.sha256Before) {
          throw backupError(500, 'RESTORE_SNAPSHOT_CORRUPTED', `还原前快照文件摘要校验失败: ${rec.label || rec.target}`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        atomicCopyFileStream(snapCopy, target, { expectedSha256: rec.sha256Before || null, durable: true });
        if (rec.sha256Before && statAndSha256File(target).sha256 !== rec.sha256Before) {
          throw backupError(500, 'RESTORE_VERIFY_FAILED', `回滚后文件摘要复核失败: ${rec.label || rec.target}`);
        }
        restoredFiles.push(rec.label || target);
      } else {
        if (fs.existsSync(target)) {
          fs.unlinkSync(target);
          removedFiles.push(rec.label || target);
        }
        if (pruneRoot) pruneEmptyParentDirs(path.dirname(target), pruneRoot);
      }
    }
  };

  // 按逆序恢复：证据快照/Blob -> 复盘结构化 Sidecar -> KB v2 -> 状态文件 -> 现行三库 Markdown
  const evSymlinkRoot = isInsidePath(stateDir, evidenceRoot) ? stateDir : evidenceRoot;
  restoreTargetList(journal.evidenceTargets, evidenceRoot, evidenceRoot, evSymlinkRoot);
  if (Array.isArray(journal.sidecarTargets) && journal.sidecarTargets.length > 0) {
    const scExpectedRoot = packetsDir || stateDir;
    const scSymlinkRoot = isInsidePath(stateDir, scExpectedRoot) ? stateDir : scExpectedRoot;
    restoreTargetList(journal.sidecarTargets, scExpectedRoot, null, scSymlinkRoot);
  }
  restoreTargetList(journal.kbTargets, kbDir, kbDir, workspaceRoot);
  restoreTargetList(journal.stateTargets, stateDir, null, stateDir);
  restoreTargetList(journal.mdTargets, currentDir, null, workspaceRoot);

  if (journal.hasKb && journal.workspaceRoot && detectKbMode(journal.workspaceRoot) === 'v2') {
    try {
      require('./kb/kb-sqlite.cjs').syncKbToSqlite(kbDir, { forceRebuild: true, refreshTopics: false });
    } catch {
      // best effort FTS5 rebuild
    }
  }

  try {
    const { onMemoryWorkspaceRestored } = require('./memory/index.cjs');
    onMemoryWorkspaceRestored();
  } catch {
    // non-fatal
  }

  return {
    ok: true,
    recovered: true,
    txId: journal.txId,
    preRestoreBackupId: journal.preRestoreBackupId,
    workspaceHash: journal.workspaceHash || null,
    restoredFiles,
    removedFiles,
  };
}

/**
 * 严格只读查询当前工作区恢复状态（无事务日志时 0 目录/文件创建）
 */
function getRestoreRecoveryStateReadOnly() {
  const activeWriter = require('./kb/kb-transaction.cjs').inspect();
  if (activeWriter) return activeWriter;
  const journalPath = getRestoreTxJournalPathReadOnly();
  if (!fs.existsSync(journalPath)) {
    return { degraded: false, state: 'clean' };
  }

  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  } catch (err) {
    return {
      degraded: true,
      state: 'journal_corrupt',
      txId: null,
      preRestoreBackupId: null,
      workspaceHash: null,
      workspaceRoot: null,
      rollbackStatus: 'failed',
      error: `还原事务日志损坏，无法解析: ${err?.message || 'invalid json'}`,
      failedAt: null,
    };
  }

  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
    return {
      degraded: true,
      state: 'journal_corrupt',
      txId: null,
      preRestoreBackupId: null,
      workspaceHash: null,
      workspaceRoot: null,
      rollbackStatus: 'failed',
      error: '还原事务日志结构非法（非 JSON 对象）',
      failedAt: null,
    };
  }

  if (journal.state === 'committed') {
    return {
      degraded: false,
      state: 'committed',
      txId: journal.txId || null,
      preRestoreBackupId: journal.preRestoreBackupId || null,
      workspaceHash: journal.workspaceHash || null,
      workspaceRoot: journal.workspaceRoot || null,
    };
  }

  if (journal.state === 'committing' || journal.state === 'rollback_failed') {
    const activeWsHash = getWorkspaceHashReadOnly();
    const affectsActiveWorkspace = !journal.workspaceHash || journal.workspaceHash === activeWsHash;
    return {
      degraded: affectsActiveWorkspace,
      hasPendingJournal: true,
      affectsActiveWorkspace,
      state: journal.state,
      txId: journal.txId || null,
      preRestoreBackupId: journal.preRestoreBackupId || null,
      workspaceHash: journal.workspaceHash || null,
      workspaceRoot: journal.workspaceRoot || null,
      rollbackStatus: journal.state === 'rollback_failed' ? 'failed' : 'in_progress',
      error:
        journal.rollbackError ||
        (journal.state === 'rollback_failed'
          ? '分卷还原自动回滚失败，工作区已进入只读保护模式，请点击一键重试回滚恢复'
          : '检测到未完成的分卷还原提交事务，工作区处于恢复保护状态'),
      failedAt: journal.failedAt || journal.createdAt || null,
    };
  }

  return {
    degraded: true,
    state: 'journal_corrupt',
    txId: journal.txId || null,
    preRestoreBackupId: journal.preRestoreBackupId || null,
    workspaceHash: journal.workspaceHash || null,
    workspaceRoot: journal.workspaceRoot || null,
    rollbackStatus: 'failed',
    error: `未知的还原事务状态: ${String(journal.state)}`,
    failedAt: journal.failedAt || null,
  };
}

/**
 * 同步 Fail-Closed 保护锁断言（正常态 0 目录/文件创建；任意 degraded 态：committing / rollback_failed / journal_corrupt 均抛出 503 WORKSPACE_RECOVERY_REQUIRED）
 */
function assertRestoreRecoveryClean(operationLabel = '') {
  const recovery = getRestoreRecoveryStateReadOnly();
  if (recovery.degraded) {
    const rollbackStatus =
      recovery.rollbackStatus || (recovery.state === 'committing' ? 'in_progress' : 'failed');
    const suffix = operationLabel ? `（操作: ${operationLabel}）` : '';
    throw backupError(
      503,
      'WORKSPACE_RECOVERY_REQUIRED',
      `${recovery.error || '工作区处于恢复锁定状态，禁止执行正常读写操作'}${suffix}`,
      {
        rollbackStatus,
        txId: recovery.txId || null,
        preRestoreBackupId: recovery.preRestoreBackupId || null,
        recovery,
      }
    );
  }
  return recovery;
}

function assertWorkspaceNotRecoveryLocked(operationLabel = '') {
  return assertRestoreRecoveryClean(operationLabel);
}

function persistRollbackFailedJournal(journalPath, journal, rbErr, commitErr = null) {
  const failedAt = new Date().toISOString();
  const rollbackError = String(rbErr?.message || rbErr || '回滚失败');
  const nextJournal = {
    ...(journal && typeof journal === 'object' && !Array.isArray(journal) ? journal : {}),
    state: 'rollback_failed',
    rollbackStatus: 'failed',
    rollbackError,
    ...(commitErr ? { commitError: String(commitErr?.message || commitErr) } : {}),
    failedAt,
  };
  try {
    atomicWriteBufferDurable(journalPath, Buffer.from(JSON.stringify(nextJournal, null, 2) + '\n', 'utf8'));
  } catch {
    // 若磁盘更新日志失败，保留原日志在盘确保后续仍 fail-closed
  }
  return { failedAt, rollbackError, nextJournal };
}

/**
 * 启动/入口自动事务恢复（严格只读快路径：无残留事务日志时 0 目录/文件创建；有未完成事务时幂等回滚并核验全部文件摘要；
 * 若已处于 rollback_failed 或 journal_corrupt 则 fail-closed 抛出 503 RESTORE_ROLLBACK_FAILED）
 */
function recoverIncompleteRestoreTransactions(options = {}) {
  let writerRecovery;
  try {
    writerRecovery = require('./kb/kb-transaction.cjs').recover();
    if (writerRecovery?.recovered) require('./knowledge-store.cjs').invalidateWorkspaceCache('writer_recovery');
  } catch (error) {
    throw backupError(503, 'WORKSPACE_RECOVERY_REQUIRED', error.message,
      { rollbackStatus:'failed', recovery:getRestoreRecoveryStateReadOnly() });
  }
  const journalPath = getRestoreTxJournalPathReadOnly();
  if (!fs.existsSync(journalPath)) {
    return writerRecovery || { ok: true, recovered: false, reason: 'no_journal' };
  }

  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  } catch (err) {
    const recovery = getRestoreRecoveryStateReadOnly();
    throw backupError(
      503,
      'RESTORE_ROLLBACK_FAILED',
      `还原事务日志损坏，无法解析，已进入恢复锁定状态: ${err.message}`,
      {
        rollbackStatus: 'failed',
        txId: null,
        preRestoreBackupId: null,
        recovery,
      }
    );
  }

  if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
    const recovery = getRestoreRecoveryStateReadOnly();
    throw backupError(
      503,
      'RESTORE_ROLLBACK_FAILED',
      '还原事务日志结构非法，已进入恢复锁定状态',
      {
        rollbackStatus: 'failed',
        txId: null,
        preRestoreBackupId: null,
        recovery,
      }
    );
  }

  if (journal.state === 'committed') {
    try { fs.unlinkSync(journalPath); } catch {}
    return { ok: true, recovered: false, reason: 'cleaned_committed_journal', txId: journal.txId || null };
  }

  if (journal.state === 'rollback_failed' && options.retryFailed !== true) {
    const recovery = getRestoreRecoveryStateReadOnly();
    throw backupError(
      503,
      'RESTORE_ROLLBACK_FAILED',
      `上次分卷还原自动回滚失败（事务 ${journal.txId || 'unknown'}，快照 ${journal.preRestoreBackupId || 'unknown'}）：${journal.rollbackError || '未知错误'}；已阻止启动与正常读写`,
      {
        rollbackStatus: 'failed',
        txId: journal.txId || null,
        preRestoreBackupId: journal.preRestoreBackupId || null,
        rollbackError: journal.rollbackError || null,
        recovery,
      }
    );
  }

  if (journal.state !== 'committing' && !(journal.state === 'rollback_failed' && options.retryFailed === true)) {
    const recovery = getRestoreRecoveryStateReadOnly();
    throw backupError(
      503,
      'RESTORE_ROLLBACK_FAILED',
      `未知的还原事务状态: ${String(journal.state)}`,
      {
        rollbackStatus: 'failed',
        txId: journal.txId || null,
        preRestoreBackupId: journal.preRestoreBackupId || null,
        recovery,
      }
    );
  }

  try {
    const res = rollbackTransactionJournal(journal);
    // 全部文件恢复并核验通过后，最后删除事务日志（若此前再次中断，下次重启可完全幂等重试）
    if (fs.existsSync(journalPath)) {
      fs.unlinkSync(journalPath);
    }
    return res;
  } catch (rbErr) {
    const { rollbackError } = persistRollbackFailedJournal(journalPath, journal, rbErr);
    const recovery = getRestoreRecoveryStateReadOnly();
    throw backupError(
      503,
      'RESTORE_ROLLBACK_FAILED',
      `未完成分卷事务自动回滚失败（事务 ${journal.txId || 'unknown'}，快照 ${journal.preRestoreBackupId || 'unknown'}）：${rollbackError}`,
      {
        rollbackStatus: 'failed',
        txId: journal.txId || null,
        preRestoreBackupId: journal.preRestoreBackupId || null,
        rollbackError,
        recovery,
      }
    );
  }
}

function retryFailedRestoreRecovery(options = {}) {
  const mode = options?.mode === 'restore_pre_backup' ? 'restore_pre_backup' : 'retry_rollback';
  const rec = recoverIncompleteRestoreTransactions({ retryFailed: true });
  return {
    ...rec,
    mode,
    recovery: getRestoreRecoveryStateReadOnly(),
  };
}

function assertSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId.trim())) {
    throw backupError(400, 'INVALID_SESSION_ID', '会话编号格式无效');
  }
  return sessionId.trim();
}

function pruneExpiredDirs(parentDir, ttlMs = SESSION_TTL_MS) {
  try {
    if (!fs.existsSync(parentDir)) return;
    const now = Date.now();
    for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(parentDir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > ttlMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // ignore individual cleanup failure
      }
    }
  } catch {
    // non-fatal
  }
}

function readDescriptorRawBuffer(desc) {
  if (Buffer.isBuffer(desc.content)) return desc.content;
  if (typeof desc.content === 'string') return Buffer.from(desc.content, 'utf8');
  if (desc.sourcePath) return fs.readFileSync(desc.sourcePath);
  return Buffer.alloc(0);
}

/**
 * 将一组条目直接流式写入标准 PKZIP 文件（支持 STORE=0 与 DEFLATE=8），边写边算全文件 SHA-256
 * 每次仅在内存中保留单个条目，绝不整批缓冲！
 */
function writeZipFileFromDescriptors(outPath, descriptors) {
  if (descriptors.length > 65535) {
    throw backupError(422, 'TOO_MANY_VOLUME_ENTRIES', '单卷文件数量超过 PKZIP 65535 上限');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmpPath, 'w');
  const fileHash = crypto.createHash('sha256');
  let offset = 0;
  const centralParts = [];

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    (Math.floor(now.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const writeChunk = (buf) => {
    if (!buf.length) return;
    fs.writeSync(fd, buf, 0, buf.length);
    fileHash.update(buf);
    offset += buf.length;
  };

  try {
    for (const desc of descriptors) {
      const nameStr = String(desc.name).replace(/\\/g, '/');
      const nameBuf = Buffer.from(nameStr, 'utf8');
      const rawBuf = readDescriptorRawBuffer(desc);
      const useStore = Boolean(desc.store);
      const method = useStore ? 0 : 8;
      const compBuf = useStore ? rawBuf : zlib.deflateRawSync(rawBuf, { level: 6 });
      const crc = crc32(rawBuf);
      const localOffset = offset;

      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(0x0800, 6);
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt16LE(dosTime, 10);
      lfh.writeUInt16LE(dosDate, 12);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(compBuf.length, 18);
      lfh.writeUInt32LE(rawBuf.length, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);

      writeChunk(lfh);
      writeChunk(nameBuf);
      writeChunk(compBuf);

      const cdh = Buffer.alloc(46);
      cdh.writeUInt32LE(0x02014b50, 0);
      cdh.writeUInt16LE(20, 4);
      cdh.writeUInt16LE(20, 6);
      cdh.writeUInt16LE(0x0800, 8);
      cdh.writeUInt16LE(method, 10);
      cdh.writeUInt16LE(dosTime, 12);
      cdh.writeUInt16LE(dosDate, 14);
      cdh.writeUInt32LE(crc, 16);
      cdh.writeUInt32LE(compBuf.length, 20);
      cdh.writeUInt32LE(rawBuf.length, 24);
      cdh.writeUInt16LE(nameBuf.length, 28);
      cdh.writeUInt16LE(0, 30);
      cdh.writeUInt16LE(0, 32);
      cdh.writeUInt16LE(0, 34);
      cdh.writeUInt16LE(0, 36);
      cdh.writeUInt32LE(0, 38);
      cdh.writeUInt32LE(localOffset, 42);
      centralParts.push(cdh, nameBuf);
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;
    for (const part of centralParts) {
      writeChunk(part);
      centralDirSize += part.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(descriptors.length, 8);
    eocd.writeUInt16LE(descriptors.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20);
    writeChunk(eocd);

    fs.closeSync(fd);
    fs.renameSync(tmpPath, outPath);
    return {
      byteLength: offset,
      sha256: fileHash.digest('hex'),
    };
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function volumeManifestTooLarge(limits) {
  return backupError(422, 'VOLUME_MANIFEST_TOO_LARGE', `分卷清单超过 ${limits.maxVolumeManifestBytes} 字节上限`);
}

function assertVolumeManifestSize(bytes, limits) {
  if (bytes > limits.maxVolumeManifestBytes) throw volumeManifestTooLarge(limits);
}

function measureEntryZipContribution(desc) {
  const nameBytes = Buffer.byteLength(String(desc.name).replace(/\\/g, '/'), 'utf8');
  if (desc.store && desc.sourcePath && !Buffer.isBuffer(desc.content) && typeof desc.content !== 'string') {
    const info = statAndSha256File(desc.sourcePath);
    return {
      sha256: info.sha256,
      rawBytes: info.bytes,
      zipBytes: 30 + 46 + nameBytes * 2 + info.bytes,
    };
  }
  const rawBuf = readDescriptorRawBuffer(desc);
  const sha256 = sha256Buf(rawBuf);
  const rawBytes = rawBuf.length;
  const compLen = desc.store ? rawBytes : zlib.deflateRawSync(rawBuf, { level: 6 }).length;
  return {
    sha256,
    rawBytes,
    zipBytes: 30 + 46 + nameBytes * 2 + compLen,
  };
}

/**
 * 创建多卷全量导出会话（含现行三库、便携状态、KB v2 与当前工作空间证据快照+图片 Blob）
 */
function createMultiVolumeExportSession(options = {}) {
  assertWorkspaceNotRecoveryLocked('backups.exportSession');
  recoverIncompleteRestoreTransactions();
  const rawMaxVol = Number(options.maxVolumeBytes);
  const maxVolumeBytes = Number.isFinite(rawMaxVol) && rawMaxVol >= MIN_MAX_VOLUME_BYTES
    ? Math.floor(rawMaxVol)
    : DEFAULT_MAX_VOLUME_BYTES;
  const capacityLimits = resolveBatchCapacityLimits(options);

  const exportRoot = getExportSessionsRoot();
  pruneExpiredDirs(exportRoot);

  const nowIso = new Date().toISOString();
  const stamp = nowIso.replace(/[:T]/g, '-').slice(0, 16);
  const sessionId = `exp-${stamp}-${crypto.randomBytes(5).toString('hex')}`;
  const backupBatchId = `bkbatch-${stamp}-${crypto.randomBytes(6).toString('hex')}`;
  const workspaceRoot = path.resolve(getActiveProjectRootReadOnly());
  const workspaceHash = getWorkspaceHashReadOnly(workspaceRoot);
  const sessionDir = path.join(exportRoot, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });

  try {
  const descriptors = [];
  const markdownFiles = [];
  const stateFiles = [];
  const sidecarFiles = [];
  const absentStateFiles = [];
  const skippedRedactedFiles = [];
  const evidenceSnapshotFiles = [];
  const evidenceBlobFiles = [];
  let auditArchived = false;

  // 1. 现行三库/*.md
  if (fs.existsSync(PATHS.currentDir)) {
    assertNoSymlinkChain(workspaceRoot, PATHS.currentDir, '现行三库');
    for (const ent of fs.readdirSync(PATHS.currentDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const fullMd = path.join(PATHS.currentDir, ent.name);
      assertNoSymlinkChain(workspaceRoot, fullMd, `现行三库/${ent.name}`);
      descriptors.push({
        name: `现行三库/${ent.name}`,
        sourcePath: fullMd,
        store: false,
        category: 'markdown',
      });
      markdownFiles.push(ent.name);
    }
  }

  // 2. 便携状态文件（排除密钥）
  const stateDir = getStateDir();
  if (fs.existsSync(stateDir)) {
    for (const name of PORTABLE_STATE_ALLOWLIST) {
      const full = resolvePortableStatePath(stateDir, name);
      if (fs.existsSync(full)) {
        assertNoSymlinkChain(stateDir, full, `state/${name}`);
      }
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const sanitized = sanitizeStateBufferForExport(name, fs.readFileSync(full));
        if (!sanitized.ok) {
          skippedRedactedFiles.push({ name, reason: sanitized.reason || 'redacted' });
          continue;
        }
        descriptors.push({
          name: `state/${name}`,
          content: sanitized.content,
          store: false,
          category: 'state',
        });
        stateFiles.push(name);
      } else if (WORKSPACE_SCOPED_STATE_FILES.has(name)) {
        absentStateFiles.push(name);
      }
    }
    const auditPath = path.join(stateDir, AUDIT_TRAIL_FILENAME);
    if (fs.existsSync(auditPath) && fs.statSync(auditPath).isFile()) {
      assertNoSymlinkChain(stateDir, auditPath, `audit-archive/${AUDIT_TRAIL_FILENAME}`);
      descriptors.push({
        name: `audit-archive/${AUDIT_TRAIL_FILENAME}`,
        sourcePath: auditPath,
        store: false,
        category: 'audit',
      });
      auditArchived = true;
    }
  } else {
    for (const name of WORKSPACE_SCOPED_STATE_FILES) {
      absentStateFiles.push(name);
    }
  }

  // 2b. 复盘结构化 Sidecar（market_packets/*_review_structured.json）
  for (const sc of listWorkspaceReviewSidecarsReadOnly(workspaceRoot)) {
    descriptors.push({
      name: sc.relPath,
      sourcePath: sc.fullPath,
      store: false,
      category: 'sidecar',
    });
    sidecarFiles.push(sc.fileName);
  }

  // 3. KB v2 源文件
  const kbFiles = listKbSources();
  validateArchivePair(new Map(kbFiles.filter(k=>ARCHIVE_PAIR.includes(k)).map(k=>[k,{stagedPath:kbTarget(k)}])));
  for (const name of kbFiles) {
    descriptors.push({
      name: `kb/${name}`,
      sourcePath: kbTarget(name),
      store: false,
      category: 'kb',
    });
  }

  // 4. 当前工作空间的证据快照 JSON 与二进制 Blob
  const evFiles = listWorkspaceEvidenceFilesReadOnly();
  const evRootForExport = getEvidenceRootDirReadOnly({ workspaceRoot, workspaceHash });
  const evContainmentForExport = isInsidePath(stateDir, evRootForExport) ? stateDir : evRootForExport;
  for (const ev of evFiles) {
    assertNoSymlinkChain(evContainmentForExport, ev.fullPath, `evidence_snapshots/${ev.relPath}`);
    descriptors.push({
      name: `evidence_snapshots/${ev.relPath}`,
      sourcePath: ev.fullPath,
      store: ev.kind === 'blob', // PNG/JPEG/WEBP 已压缩，直接 STORE 零冗余开销
      category: ev.kind === 'blob' ? 'evidence_blob' : 'evidence_snapshot',
    });
    if (ev.kind === 'blob') evidenceBlobFiles.push(ev.relPath);
    else evidenceSnapshotFiles.push(ev.relPath);
  }

  // 5. 构建主备份清单（放入第 1 卷）
  const backupManifest = {
    kbFiles,
    kbMode: kbFiles.length ? 'v2' : 'v1',
    schema: kbFiles.length ? 'srw-workspace-backup-v4' : 'srw-workspace-backup-v3',
    multivolume: true,
    backupBatchId,
    workspaceHash,
    createdAt: nowIso,
    markdownFiles,
    stateFiles,
    sidecarFiles,
    absentStateFiles,
    skippedRedactedFiles,
    evidenceSnapshotFiles,
    evidenceBlobFiles,
    auditArchived,
    note: '本多卷全量备份包含现行三库 Markdown、完整研究状态、结构化复盘 Sidecar、KB 知识库、当前工作空间证据快照及图片 Blob 与只读审计归档，默认排除密钥与私钥。',
  };
  const backupManifestDesc = {
    name: 'backup-manifest.json',
    content: Buffer.from(JSON.stringify(backupManifest, null, 2) + '\n', 'utf8'),
    store: false,
    category: 'manifest',
  };

  // 6. 逐条计算原始 SHA-256 与压缩后体积并分卷打包（保证每卷 <= maxVolumeBytes，单条超限则单独成卷）
  const measuredManifest = measureEntryZipContribution(backupManifestDesc);
  const measuredData = descriptors.map((desc) => ({
    ...desc,
    ...measureEntryZipContribution(desc),
  }));

  const manifestZipHeaders = 22 + 30 + 46 + 2 * Buffer.byteLength(MULTIVOLUME_MANIFEST_FILENAME);
  const padVol = idx => String(idx).padStart(3, '0');
  const volumeName = (idx, total) => `research-workbench-backup-${stamp}-part${padVol(idx)}of${padVol(total)}.zip`;
  const entryRecord = item => ({ name: item.name, sha256: item.sha256, bytes: item.rawBytes });
  const placeholderHash = '0'.repeat(64);
  const manifestHeader = (volumeIndex, totalVolumes, kind, entryCount, inventoryHash) => ({
    schema: MULTIVOLUME_MANIFEST_SCHEMA, backupBatchId, workspaceHash, workspaceRoot, volumeIndex,
    totalVolumes, kind, createdAt: nowIso, batchInventorySha256: inventoryHash, entryCount,
  });
  const items = [{ ...backupManifestDesc, ...measuredManifest }, ...measuredData];
  const recordBytes = items.map(item => Buffer.byteLength(JSON.stringify(entryRecord(item))));

  // Count the same compact JSON records that will be written. Iterate if splitting
  // changes totalVolumes or expands the master's sibling inventory.
  let totalVolumes = 1;
  let siblingBytes = 0;
  let volumeBuckets;
  for (;;) {
    volumeBuckets = [];
    let bucket, headerBytes, entryBytes, zipBytes;
    function beginVolume() {
      bucket = [];
      volumeBuckets.push(bucket);
      const idx = volumeBuckets.length;
      const header = manifestHeader(idx, totalVolumes, idx === 1 ? 'master' : 'evidence', 0, placeholderHash);
      const empty = { ...header, entries: [], ...(idx === 1 ? { siblingVolumes: [] } : {}) };
      headerBytes = Buffer.byteLength(JSON.stringify(empty)) + (idx === 1 ? siblingBytes : 0);
      entryBytes = 0;
      zipBytes = manifestZipHeaders;
    }
    beginVolume();
    for (const [i, item] of items.entries()) {
      const count = bucket.length + 1;
      const manifestBytes = headerBytes + entryBytes + recordBytes[i] + (count > 1 ? 1 : 0) + String(count).length - 1;
      // zlib compressBound is an upper bound for the raw-deflate payload.
      const compressedBound = manifestBytes + Math.floor(manifestBytes / 4096) +
        Math.floor(manifestBytes / 16384) + Math.floor(manifestBytes / 33554432) + 13;
      if (bucket.length && (manifestBytes > capacityLimits.maxVolumeManifestBytes ||
          zipBytes + item.zipBytes + compressedBound > maxVolumeBytes)) beginVolume();
      entryBytes += recordBytes[i] + (bucket.length ? 1 : 0);
      bucket.push(item);
      zipBytes += item.zipBytes;
    }
    const total = volumeBuckets.length;
    const siblings = volumeBuckets.slice(1).map((entries, i) => ({
      volumeIndex: i + 2, fileName: volumeName(i + 2, total), kind: 'evidence',
      byteLength: 4294967295, sha256: placeholderHash, entryCount: entries.length,
    }));
    // ZIP32 offsets fit ten decimal digits. The final pass checks exact output bytes.
    const reserved = Buffer.byteLength(JSON.stringify(siblings)) - 2;
    if (total === totalVolumes && reserved <= siblingBytes) break;
    totalVolumes = total;
    siblingBytes = Math.max(reserved, siblingBytes);
  }

  // 7. 预计算全批次清单哈希（覆盖所有卷的全部数据条目 name + sha256 + bytes + volumeIndex），
  //    并按与恢复预览完全一致的共享容量上限提前核验（含每卷 backup-volume-manifest.json 计数）
  const inventoryItems = [];
  let dataUncompressedBytes = 0;
  for (let i = 0; i < totalVolumes; i++) {
    const volIndex = i + 1;
    for (const item of volumeBuckets[i]) {
      if (item.rawBytes > capacityLimits.maxEntryUncompressedBytes) {
        throw backupError(
          422,
          'ENTRY_UNCOMPRESSED_TOO_LARGE',
          `单文件未压缩体积超过可还原上限（${capacityLimits.maxEntryUncompressedBytes} 字节）: ${item.name}`,
          { entryName: item.name, entryBytes: item.rawBytes, maxEntryUncompressedBytes: capacityLimits.maxEntryUncompressedBytes }
        );
      }
      dataUncompressedBytes += item.rawBytes;
      inventoryItems.push({
        name: item.name,
        sha256: item.sha256,
        bytes: item.rawBytes,
        volumeIndex: volIndex,
      });
    }
  }
  const totalEntryCount = inventoryItems.length + totalVolumes; // 包含每卷的 backup-volume-manifest.json
  if (totalEntryCount > capacityLimits.maxEntries) {
    throw backupError(
      422,
      'TOO_MANY_ENTRIES',
      `导出备份条目总数（${totalEntryCount}，含分卷清单）超过可还原安全上限（${capacityLimits.maxEntries}）`,
      { totalEntries: totalEntryCount, maxEntries: capacityLimits.maxEntries }
    );
  }
  if (dataUncompressedBytes > capacityLimits.maxTotalUncompressedBytes) {
    throw backupError(
      422,
      'BATCH_UNCOMPRESSED_TOO_LARGE',
      `导出批次累计未压缩体积（${dataUncompressedBytes} 字节）超过可还原安全上限（${capacityLimits.maxTotalUncompressedBytes} 字节），已拒绝导出无法还原的备份`,
      { totalUncompressedBytes: dataUncompressedBytes, maxTotalUncompressedBytes: capacityLimits.maxTotalUncompressedBytes }
    );
  }
  inventoryItems.sort((a, b) => a.name.localeCompare(b.name));
  const batchInventorySha256 = sha256Buf(Buffer.from(canonicalStringify(inventoryItems), 'utf8'));

  const inferVolKind = (volIndex, bucket) => {
    if (volIndex === 1) return 'master';
    const allEv = bucket.every((it) => it.category === 'evidence_blob' || it.category === 'evidence_snapshot');
    return allEv ? 'evidence' : 'data';
  };

  // 8. 先写出第 2..N 卷，计算其精确的全文件 SHA-256，再将全部 siblingVolumes 写入第 1 卷主清单
  const siblingVolumes = [];
  const volumesMeta = [];
  let manifestUncompressedBytes = 0;

  for (let i = 1; i < totalVolumes; i++) {
    const volIndex = i + 1;
    const bucket = volumeBuckets[i];
    const kind = inferVolKind(volIndex, bucket);
    const fileName = volumeName(volIndex, totalVolumes);
    const diskName = `vol-${padVol(volIndex)}.zip`;
    const volManifest = {
      ...manifestHeader(volIndex, totalVolumes, kind, bucket.length, batchInventorySha256),
      entries: bucket.map(entryRecord),
    };
    const volManifestBuf = Buffer.from(JSON.stringify(volManifest));
    assertVolumeManifestSize(volManifestBuf.length, capacityLimits);
    manifestUncompressedBytes += volManifestBuf.length;
    if (dataUncompressedBytes + manifestUncompressedBytes > capacityLimits.maxTotalUncompressedBytes) {
      throw backupError(
        422,
        'BATCH_UNCOMPRESSED_TOO_LARGE',
        `导出批次累计解压总体积（含分卷清单，超过 ${capacityLimits.maxTotalUncompressedBytes} 字节）超过可还原安全上限，已拒绝导出`,
        {
          totalUncompressedBytes: dataUncompressedBytes + manifestUncompressedBytes,
          maxTotalUncompressedBytes: capacityLimits.maxTotalUncompressedBytes,
        }
      );
    }
    const volManifestDesc = {
      name: MULTIVOLUME_MANIFEST_FILENAME,
      content: volManifestBuf,
      store: false,
    };
    const written = writeZipFileFromDescriptors(path.join(sessionDir, diskName), [...bucket, volManifestDesc]);
    const rec = {
      volumeIndex: volIndex,
      fileName,
      diskName,
      kind,
      byteLength: written.byteLength,
      sha256: written.sha256,
      entryCount: bucket.length,
    };
    siblingVolumes.push({
      volumeIndex: volIndex,
      fileName,
      kind,
      byteLength: written.byteLength,
      sha256: written.sha256,
      entryCount: bucket.length,
    });
    volumesMeta.push(rec);
  }

  // 写出第 1 卷（Master 卷）
  const masterBucket = volumeBuckets[0];
  const masterFileName = volumeName(1, totalVolumes);
  const masterDiskName = `vol-${padVol(1)}.zip`;
  const masterVolManifest = {
    ...manifestHeader(1, totalVolumes, 'master', masterBucket.length, batchInventorySha256),
    entries: masterBucket.map(entryRecord), siblingVolumes,
  };
  const masterManifestBuf = Buffer.from(JSON.stringify(masterVolManifest));
  assertVolumeManifestSize(masterManifestBuf.length, capacityLimits);
  manifestUncompressedBytes += masterManifestBuf.length;
  const totalUncompressedBytes = dataUncompressedBytes + manifestUncompressedBytes;
  if (totalUncompressedBytes > capacityLimits.maxTotalUncompressedBytes) {
    throw backupError(
      422,
      'BATCH_UNCOMPRESSED_TOO_LARGE',
      `导出批次累计解压总体积（${totalUncompressedBytes} 字节，含分卷清单）超过可还原安全上限（${capacityLimits.maxTotalUncompressedBytes} 字节），已拒绝导出`,
      {
        totalUncompressedBytes,
        maxTotalUncompressedBytes: capacityLimits.maxTotalUncompressedBytes,
      }
    );
  }
  const masterManifestDesc = {
    name: MULTIVOLUME_MANIFEST_FILENAME,
    content: masterManifestBuf,
    store: false,
  };
  const masterWritten = writeZipFileFromDescriptors(path.join(sessionDir, masterDiskName), [
    ...masterBucket,
    masterManifestDesc,
  ]);
  volumesMeta.unshift({
    volumeIndex: 1,
    fileName: masterFileName,
    diskName: masterDiskName,
    kind: 'master',
    byteLength: masterWritten.byteLength,
    sha256: masterWritten.sha256,
    entryCount: masterBucket.length,
  });

  const totalBytes = volumesMeta.reduce((sum, v) => sum + v.byteLength, 0);

  const sessionRecord = {
    sessionId,
    backupBatchId,
    workspaceHash,
    workspaceRoot,
    createdAt: nowIso,
    totalVolumes,
    totalEntries: totalEntryCount,
    totalBytes,
    totalUncompressedBytes,
    dataUncompressedBytes,
    capacityLimits,
    batchInventorySha256,
    counts: {
      markdown: markdownFiles.length,
      state: stateFiles.length,
      sidecars: sidecarFiles.length,
      kb: kbFiles.length,
      evidenceSnapshots: evidenceSnapshotFiles.length,
      evidenceBlobs: evidenceBlobFiles.length,
    },
    volumes: volumesMeta,
  };
  atomicWriteBuffer(path.join(sessionDir, 'session.json'), Buffer.from(JSON.stringify(sessionRecord, null, 2) + '\n', 'utf8'));

  return {
    ok: true,
    sessionId,
    backupBatchId,
    workspaceHash,
    createdAt: nowIso,
    totalVolumes,
    totalEntries: totalEntryCount,
    totalBytes,
    totalUncompressedBytes,
    dataUncompressedBytes,
    capacityLimits,
    batchInventorySha256,
    counts: sessionRecord.counts,
    volumes: volumesMeta.map(({ diskName: _omit, ...pub }) => pub),
  };
  } catch (err) {
    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function getMultiVolumeExportFile(sessionId, volumeIndex) {
  assertWorkspaceNotRecoveryLocked();
  const safeId = assertSafeSessionId(sessionId);
  const idx = Math.trunc(Number(volumeIndex));
  if (!Number.isInteger(idx) || idx < 1) {
    throw backupError(400, 'INVALID_VOLUME_INDEX', '分卷序号无效');
  }
  const sessionDir = path.join(getExportSessionsRootReadOnly(), safeId);
  const metaPath = path.join(sessionDir, 'session.json');
  if (!fs.existsSync(metaPath)) {
    throw backupError(404, 'EXPORT_SESSION_NOT_FOUND', '导出会话不存在或已过期');
  }
  const session = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const vol = (session.volumes || []).find((v) => v.volumeIndex === idx);
  if (!vol) {
    throw backupError(404, 'VOLUME_NOT_FOUND', `未找到第 ${idx} 卷备份文件`);
  }
  const filePath = path.join(sessionDir, vol.diskName);
  if (!fs.existsSync(filePath)) {
    throw backupError(404, 'VOLUME_FILE_MISSING', `第 ${idx} 卷文件已丢失`);
  }
  return {
    sessionId: safeId,
    volumeIndex: idx,
    fileName: vol.fileName,
    byteLength: vol.byteLength,
    sha256: vol.sha256,
    kind: vol.kind,
    filePath,
  };
}

// ============================================================================
// 流式分卷还原会话（落盘暂存 -> 完整性/批次/工作空间预检 -> 原子切换/零半写回滚）
// ============================================================================

function readRestoreSessionRecord(sessionId, { readOnly = false } = {}) {
  const safeId = assertSafeSessionId(sessionId);
  const root = readOnly ? getRestoreStagingRootReadOnly() : getRestoreStagingRoot();
  const sessionDir = path.join(root, safeId);
  const metaPath = path.join(sessionDir, 'session.json');
  if (!fs.existsSync(metaPath)) {
    throw backupError(404, 'RESTORE_SESSION_NOT_FOUND', '还原会话不存在或已过期');
  }
  const session = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  return { sessionId: safeId, sessionDir, metaPath, session };
}

// All operations after BEGIN are synchronous. SQLite owns the lock across processes
// and releases it on process death. Removing session.json retires a session under
// the lock before closing the database and removing its directory on Windows.
function withRestoreSessionLock(sessionId, fn) {
  assertWorkspaceNotRecoveryLocked();
  const dir = path.join(getRestoreStagingRootReadOnly(), assertSafeSessionId(sessionId));
  const metaPath = path.join(dir, 'session.json');
  const notFound = () => backupError(404, 'RESTORE_SESSION_NOT_FOUND', '还原会话不存在或已过期');
  if (!fs.existsSync(metaPath)) throw notFound();
  const { DatabaseSync } = require('node:sqlite');
  let gate;
  try {
    gate = new DatabaseSync(path.join(dir, '.session.lock.sqlite'));
    gate.exec('PRAGMA busy_timeout=30000; BEGIN IMMEDIATE');
    assertWorkspaceNotRecoveryLocked();
    if (!fs.existsSync(metaPath)) throw notFound();
    return fn();
  } finally {
    gate?.close();
    if (!fs.existsSync(metaPath)) {
      // A waiting connection may still hold a file handle. Its finally retries.
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
}

function saveRestoreSessionRecord(metaPath, session) {
  atomicWriteBuffer(metaPath, Buffer.from(JSON.stringify(session, null, 2) + '\n', 'utf8'));
}

function createRestoreSession() {
  assertWorkspaceNotRecoveryLocked();
  recoverIncompleteRestoreTransactions();
  const root = getRestoreStagingRoot();
  pruneExpiredDirs(root);
  const nowIso = new Date().toISOString();
  const stamp = nowIso.replace(/[:T]/g, '-').slice(0, 16);
  const sessionId = `rst-${stamp}-${crypto.randomBytes(5).toString('hex')}`;
  const sessionDir = path.join(root, sessionId);
  fs.mkdirSync(path.join(sessionDir, 'uploads'), { recursive: true });
  const session = {
    sessionId,
    createdAt: nowIso,
    workspaceHashAtCreate: getWorkspaceHashReadOnly(),
    uploads: [],
    lastPreview: null,
  };
  saveRestoreSessionRecord(path.join(sessionDir, 'session.json'), session);
  return { ok: true, sessionId, createdAt: nowIso };
}

function sanitizeUploadFileName(rawName, fallbackIndex) {
  const base = path.basename(String(rawName || '').trim() || `volume-${fallbackIndex}.zip`);
  const cleaned = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 140);
  return cleaned || `volume-${fallbackIndex}.zip`;
}

function readExactFromFd(fd, length, position) {
  const out = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, out, offset, length - offset, position + offset);
    if (n <= 0) break;
    offset += n;
  }
  return offset === length ? out : out.subarray(0, offset);
}

function readZipCentralDirectoryFromFd(fd, fileSize, maxEntries) {
  if (fileSize < 22) {
    throw backupError(422, 'INVALID_ZIP', '上传的文件不是有效的 ZIP 压缩包');
  }
  const tailLen = Math.min(fileSize, 65557);
  const tailStart = fileSize - tailLen;
  const tail = readExactFromFd(fd, tailLen, tailStart);
  let eocdOffset = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw backupError(422, 'INVALID_ZIP', '未检测到有效的 ZIP 文件尾签名');
  }
  const totalEntries = tail.readUInt16LE(eocdOffset + 10);
  const cdSize = tail.readUInt32LE(eocdOffset + 12);
  const cdOffset = tail.readUInt32LE(eocdOffset + 16);
  if (totalEntries > maxEntries || cdOffset + cdSize > fileSize) {
    throw backupError(422, 'INVALID_ZIP', 'ZIP 目录索引越界或条目数超过安全上限');
  }
  const cdBuf = readExactFromFd(fd, cdSize, cdOffset);
  if (cdBuf.length !== cdSize) {
    throw backupError(422, 'INVALID_ZIP', 'ZIP 中央目录读取不完整');
  }
  const records = [];
  let pos = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw backupError(422, 'INVALID_ZIP', 'ZIP 中央目录结构损坏');
    }
    const method = cdBuf.readUInt16LE(pos + 10);
    const expectedCrc = cdBuf.readUInt32LE(pos + 16);
    const compSize = cdBuf.readUInt32LE(pos + 20);
    const uncompSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const lfhOffset = cdBuf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > cdBuf.length) {
      throw backupError(422, 'INVALID_ZIP', 'ZIP 中央目录文件名越界');
    }
    const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    records.push({ rawName, method, expectedCrc, compSize, uncompSize, lfhOffset });
  }
  return records;
}

/**
 * 轻量读取单卷 ZIP 中的 backup-volume-manifest.json（不将整卷读入内存，不解压整个卷）
 */
function peekVolumeManifestFromZipFile(zipPath, limits) {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const records = readZipCentralDirectoryFromFd(fd, fileSize, limits.maxEntries);
    for (const rec of records) {
      if (rec.rawName !== MULTIVOLUME_MANIFEST_FILENAME) continue;
      assertVolumeManifestSize(rec.uncompSize, limits);
      if (rec.lfhOffset + 30 > fileSize) {
        throw backupError(422, 'INVALID_ZIP', 'ZIP 分卷清单本地头损坏');
      }
      const lfh = readExactFromFd(fd, 30, rec.lfhOffset);
      if (lfh.length < 30 || lfh.readUInt32LE(0) !== 0x04034b50) {
        throw backupError(422, 'INVALID_ZIP', 'ZIP 分卷清单本地头损坏');
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = rec.lfhOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataStart + rec.compSize > fileSize) {
        throw backupError(422, 'INVALID_ZIP', 'ZIP 分卷清单数据越界');
      }
      const slice = readExactFromFd(fd, rec.compSize, dataStart);
      let raw;
      if (rec.method === 0) {
        assertVolumeManifestSize(slice.length, limits);
        raw = slice;
      } else if (rec.method === 8) {
        try {
          raw = zlib.inflateRawSync(slice, { maxOutputLength: limits.maxVolumeManifestBytes });
        } catch (err) {
          if (err.code === 'ERR_BUFFER_TOO_LARGE') throw volumeManifestTooLarge(limits);
          throw backupError(422, 'INVALID_VOLUME_MANIFEST', '分卷清单解压失败');
        }
      } else throw backupError(422, 'UNSUPPORTED_ZIP_METHOD', `不支持的 ZIP 压缩算法 (${rec.method})`);
      try {
        const parsed = JSON.parse(raw.toString('utf8'));
        return {
          isMultiVolume: true,
          schema: parsed?.schema || null,
          backupBatchId: parsed?.backupBatchId || null,
          workspaceHash: parsed?.workspaceHash || null,
          volumeIndex: Number.isInteger(parsed?.volumeIndex) ? parsed.volumeIndex : null,
          totalVolumes: Number.isInteger(parsed?.totalVolumes) ? parsed.totalVolumes : null,
          kind: parsed?.kind || null,
          entryCount: Number.isInteger(parsed?.entryCount) ? parsed.entryCount : null,
        };
      } catch {
        throw backupError(422, 'INVALID_VOLUME_MANIFEST', '分卷清单 JSON 无法解析');
      }
    }
    return { isMultiVolume: false, kind: 'legacy' };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 接收原始二进制分卷流直接写入暂存目录（零 base64、零整批内存缓冲）
 */
async function uploadRestoreVolumeStream(sessionId, readableStream, opts = {}) {
  assertWorkspaceNotRecoveryLocked();
  const dir = path.join(getRestoreStagingRootReadOnly(), assertSafeSessionId(sessionId));
  const uploads = path.join(dir, 'uploads');
  if (!fs.existsSync(uploads)) throw backupError(404, 'RESTORE_SESSION_NOT_FOUND', '还原会话不存在或已过期');
  const tempPath = path.join(uploads, `.upload-${crypto.randomUUID()}.tmp`);
  const limit = Math.max(64 * 1024, Number(opts.maxUploadVolumeBytes) || DEFAULT_MAX_UPLOAD_VOLUME_BYTES);
  const hash = crypto.createHash('sha256');
  let byteLength = 0;
  try {
    const fd = fs.openSync(tempPath, 'wx');
    try {
      const chunks = Buffer.isBuffer(readableStream) ? [readableStream] : readableStream;
      for await (const chunk of chunks) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        byteLength += buf.length;
        if (byteLength > limit) continue; // drain HTTP request before returning 413
        hash.update(buf);
        fs.writeFileSync(fd, buf);
      }
    } finally {
      fs.closeSync(fd);
    }
    if (byteLength > limit) throw backupError(413, 'VOLUME_TOO_LARGE', `单卷上传超过 ${limit} 字节限制`);
    if (byteLength < 22) throw backupError(422, 'INVALID_ZIP', '上传的分卷文件过小或为空');
    return withRestoreSessionLock(sessionId, () => {
      const { session, metaPath } = readRestoreSessionRecord(sessionId);
      const seq = session.uploads.length + 1;
      const fileName = sanitizeUploadFileName(opts.fileName, seq);
      const storedName = `${String(seq).padStart(3, '0')}-${crypto.randomBytes(4).toString('hex')}-${fileName}`;
      const dest = path.join(uploads, storedName);
      const volumeMeta = peekVolumeManifestFromZipFile(tempPath, resolveBatchCapacityLimits(opts));
      const sha256 = hash.digest('hex');
      assertRestoreRecoveryClean('backups.upload');
      fs.renameSync(tempPath, dest);
      try {
        session.uploads.push({ uploadId: storedName, storedName, fileName, byteLength, sha256, volumeMeta,
          uploadedAt: new Date().toISOString() });
        session.lastPreview = null;
        saveRestoreSessionRecord(metaPath, session);
      } catch (err) {
        fs.rmSync(dest, { force: true });
        throw err;
      }
      return { ok: true, sessionId, uploadedCount: seq, fileName, byteLength, sha256, volumeMeta };
    });
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/**
 * 将单卷 ZIP 直接流式解包至暂存提取目录（逐条校验 CRC32、路径安全与总解压上限；
 * 落盘并算完 SHA-256 后立即释放内存 Buffer，绝不在堆中驻留整批文件缓冲）
 */
function extractZipVolumeToStaging(zipPath, extractRoot, stateTracker) {
  const zipFd = fs.openSync(zipPath, 'r');
  try {
    const fileSize = fs.fstatSync(zipFd).size;
    const records = readZipCentralDirectoryFromFd(zipFd, fileSize, stateTracker.maxEntries);
    const resolvedExtractRoot = path.resolve(extractRoot);
    let volumeManifest = null;
    const extractedInVolume = [];

    for (const rec of records) {
      const { rawName, method, expectedCrc, compSize, uncompSize, lfhOffset } = rec;
      if (rawName.endsWith('/')) continue;

      stateTracker.entryCount += 1;
      if (stateTracker.entryCount > stateTracker.maxEntries) {
        throw backupError(422, 'TOO_MANY_ENTRIES', `备份条目总数超过安全上限（${stateTracker.maxEntries}）`);
      }
      const norm = String(rawName || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (norm === MULTIVOLUME_MANIFEST_FILENAME) assertVolumeManifestSize(uncompSize, stateTracker);
      if (uncompSize > stateTracker.maxEntryUncompressedBytes) {
        throw backupError(422, 'ENTRY_TOO_LARGE', `单文件解压体积超过安全限制: ${rawName}`);
      }
      if (stateTracker.totalUncompressed + uncompSize > stateTracker.maxTotalUncompressedBytes) {
        throw backupError(422, 'BATCH_UNCOMPRESSED_TOO_LARGE', '批次解压总体积超过安全上限（已拦截解压炸弹）');
      }

      if (!norm || norm.includes('..') || norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || /[\x00-\x1f]/.test(norm)) {
        throw backupError(422, 'ILLEGAL_PATH', `检测到非法路径条目，已中止还原: ${rawName}`);
      }

      if (lfhOffset + 30 > fileSize) {
        throw backupError(422, 'CORRUPT_ZIP', `ZIP 本地文件头损坏: ${rawName}`);
      }
      const lfh = readExactFromFd(zipFd, 30, lfhOffset);
      if (lfh.length < 30 || lfh.readUInt32LE(0) !== 0x04034b50) {
        throw backupError(422, 'CORRUPT_ZIP', `ZIP 本地文件头损坏: ${rawName}`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      const lfhExtraLen = lfh.readUInt16LE(28);
      const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
      if (dataStart + compSize > fileSize) {
        throw backupError(422, 'CORRUPT_ZIP', `ZIP 压缩数据区间越界: ${rawName}`);
      }

      const remainingBudget = Math.min(
        norm === MULTIVOLUME_MANIFEST_FILENAME ? stateTracker.maxVolumeManifestBytes : stateTracker.maxEntryUncompressedBytes,
        stateTracker.maxTotalUncompressedBytes - stateTracker.totalUncompressed
      );

      if (norm === MULTIVOLUME_MANIFEST_FILENAME) {
        const compSlice = readExactFromFd(zipFd, compSize, dataStart);
        let raw;
        if (method === 0) {
          if (compSlice.length > remainingBudget) {
            throw backupError(422, 'BATCH_UNCOMPRESSED_TOO_LARGE', 'ZIP 实际解压体积超过安全限制');
          }
          raw = compSlice;
        } else if (method === 8) {
          try {
            raw = zlib.inflateRawSync(compSlice, { maxOutputLength: remainingBudget });
          } catch (err) {
            if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|Cannot create a Buffer/i.test(String(err.message)))) {
              throw backupError(422, 'BATCH_UNCOMPRESSED_TOO_LARGE', 'ZIP 实际解压体积超过安全限制（已拦截解压炸弹）');
            }
            throw backupError(422, 'CORRUPT_ZIP', `ZIP 解压失败: ${rawName}`);
          }
        } else {
          throw backupError(422, 'UNSUPPORTED_ZIP_METHOD', `不支持的 ZIP 压缩算法 (${method}): ${rawName}`);
        }
        if (crc32(raw) !== expectedCrc || raw.length !== uncompSize) {
          throw backupError(422, 'SHA256_MISMATCH', `ZIP 文件 CRC/体积校验失败（文件可能损坏或被篡改）: ${rawName}`);
        }
        stateTracker.totalUncompressed += raw.length;
        try {
          volumeManifest = JSON.parse(raw.toString('utf8'));
        } catch {
          throw backupError(422, 'INVALID_VOLUME_MANIFEST', '分卷清单 JSON 解析失败');
        }
        continue;
      }

      const dedupeId = norm.toLowerCase();
      if (stateTracker.seenNames.has(dedupeId)) {
        throw backupError(422, 'DUPLICATE_ENTRY', `备份批次内存在重复路径条目: ${norm}`);
      }
      stateTracker.seenNames.add(dedupeId);

      const stagedPath = path.join(extractRoot, ...norm.split('/'));
      const resolvedStaged = path.resolve(stagedPath);
      if (!resolvedStaged.startsWith(resolvedExtractRoot + path.sep)) {
        throw backupError(422, 'ILLEGAL_PATH', `检测到越界路径条目: ${rawName}`);
      }
      assertNoSymlinkChain(resolvedExtractRoot, resolvedStaged, norm);
      fs.mkdirSync(path.dirname(resolvedStaged), { recursive: true });

      let actualBytes = 0;
      let actualSha256 = '';
      if (method === 0) {
        if (compSize > remainingBudget) {
          throw backupError(422, 'BATCH_UNCOMPRESSED_TOO_LARGE', 'ZIP 实际解压体积超过安全限制');
        }
        const entryHash = crypto.createHash('sha256');
        let crcState = 0xffffffff;
        const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, compSize)));
        const outFd = fs.openSync(resolvedStaged, 'w');
        try {
          let left = compSize;
          let readPos = dataStart;
          while (left > 0) {
            const toRead = Math.min(chunk.length, left);
            const n = fs.readSync(zipFd, chunk, 0, toRead, readPos);
            if (n <= 0) {
              throw backupError(422, 'CORRUPT_ZIP', `ZIP 压缩数据读取中断: ${rawName}`);
            }
            const view = n === chunk.length ? chunk : chunk.subarray(0, n);
            crcState = crc32Update(crcState, view, n);
            entryHash.update(view);
            fs.writeSync(outFd, view, 0, n);
            readPos += n;
            left -= n;
            actualBytes += n;
          }
        } catch (err) {
          try { fs.closeSync(outFd); } catch {}
          try { if (fs.existsSync(resolvedStaged)) fs.unlinkSync(resolvedStaged); } catch {}
          throw err;
        }
        fs.closeSync(outFd);
        const actualCrc = (crcState ^ 0xffffffff) >>> 0;
        if (actualCrc !== expectedCrc || actualBytes !== uncompSize) {
          try { if (fs.existsSync(resolvedStaged)) fs.unlinkSync(resolvedStaged); } catch {}
          throw backupError(422, 'SHA256_MISMATCH', `ZIP 文件 CRC/体积校验失败（文件可能损坏或被篡改）: ${rawName}`);
        }
        actualSha256 = entryHash.digest('hex');
      } else if (method === 8) {
        const compSlice = readExactFromFd(zipFd, compSize, dataStart);
        let raw;
        try {
          raw = zlib.inflateRawSync(compSlice, { maxOutputLength: remainingBudget });
        } catch (err) {
          if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|Cannot create a Buffer/i.test(String(err.message)))) {
            throw backupError(422, 'BATCH_UNCOMPRESSED_TOO_LARGE', 'ZIP 实际解压体积超过安全限制（已拦截解压炸弹）');
          }
          throw backupError(422, 'CORRUPT_ZIP', `ZIP 解压失败: ${rawName}`);
        }
        if (crc32(raw) !== expectedCrc || raw.length !== uncompSize) {
          throw backupError(422, 'SHA256_MISMATCH', `ZIP 文件 CRC/体积校验失败（文件可能损坏或被篡改）: ${rawName}`);
        }
        actualBytes = raw.length;
        actualSha256 = sha256Buf(raw);
        fs.writeFileSync(resolvedStaged, raw);
        // Immediately drop raw & compSlice references after persisting to staging disk
        raw = null;
      } else {
        throw backupError(422, 'UNSUPPORTED_ZIP_METHOD', `不支持的 ZIP 压缩算法 (${method}): ${rawName}`);
      }

      stateTracker.totalUncompressed += actualBytes;
      extractedInVolume.push({
        name: norm,
        stagedPath: resolvedStaged,
        bytes: actualBytes,
        sha256: actualSha256,
      });
    }

    return { volumeManifest, extractedInVolume };
  } finally {
    fs.closeSync(zipFd);
  }
}

function classifyAndValidateStagedEntries(allExtracted, extractRoot, mode, workspaceContext = {}) {
  const validMd = [];
  const validState = [];
  const validSidecars = [];
  const validKb = new Map();
  const validEvidenceSnapshots = [];
  const validEvidenceBlobs = new Map();
  const skipped = [];
  let archivedImportedAudit = null;
  let parsedManifest = null;

  const targetWorkspaceHash = workspaceContext.targetWorkspaceHash || getWorkspaceHashReadOnly();
  const allowCrossWorkspace = Boolean(workspaceContext.allowCrossWorkspace);

  for (const entry of allExtracted) {
    const norm = entry.name;

    if (!isInsidePath(extractRoot, entry.stagedPath) || !fs.existsSync(entry.stagedPath)) {
      throw backupError(409, 'STAGING_EXPIRED', '暂存解包文件已失效，请重新执行预览');
    }
    assertNoSymlinkChain(extractRoot, entry.stagedPath, norm);
    const st = fs.lstatSync(entry.stagedPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw backupError(409, 'STAGING_TAMPERED', `暂存解包条目不是普通文件（${norm}），已阻止还原`, { entryName: norm });
    }
    const { bytes: actualBytes, sha256: actualSha256 } = statAndSha256File(entry.stagedPath);

    if ((entry.sha256 != null && actualSha256 !== entry.sha256) || (entry.bytes != null && actualBytes !== entry.bytes)) {
      throw backupError(
        409,
        'STAGING_TAMPERED',
        `暂存解包文件内容与预览清单摘要不一致（${norm}），请重新执行预览后再提交还原`,
        { entryName: norm }
      );
    }

    if (norm === 'backup-manifest.json') {
      try {
        parsedManifest = JSON.parse(fs.readFileSync(entry.stagedPath, 'utf8'));
      } catch {
        throw backupError(422, 'INVALID_BACKUP_MANIFEST', 'backup-manifest.json 解析失败');
      }
      continue;
    }

    if (norm.startsWith('kb/')) {
      const rel = norm.slice(3);
      kbTarget(rel);
      validKb.set(rel, {
        name: norm,
        relPath: rel,
        stagedPath: entry.stagedPath,
        bytes: actualBytes,
        sha256: actualSha256,
      });
      continue;
    }

    if (norm.startsWith('evidence_snapshots/')) {
      const rel = norm.slice('evidence_snapshots/'.length);
      if (!isValidEvidenceRelativePath(rel)) {
        throw backupError(422, 'ILLEGAL_EVIDENCE_PATH', `非法的证据快照路径: ${norm}`);
      }
      if (rel.startsWith('blobs/')) {
        const expectedBlobSha = path.basename(rel, '.png');
        if (!SHA256_HEX_RE.test(expectedBlobSha) || actualSha256 !== expectedBlobSha) {
          throw backupError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据图片 Blob 哈希不匹配: ${rel}`);
        }
        validEvidenceBlobs.set(rel, {
          name: norm,
          relPath: rel,
          stagedPath: entry.stagedPath,
          blobSha256: expectedBlobSha,
          bytes: actualBytes,
          sha256: actualSha256,
          writeBytes: actualBytes,
          writeSha256: actualSha256,
        });
      } else {
        const rawBuf = fs.readFileSync(entry.stagedPath);
        const migrated = migrateEvidenceSnapshotOwnership(rawBuf, targetWorkspaceHash, {
          expectedSourceWorkspaceHash: workspaceContext.sourceWorkspaceHash || null,
          relPath: rel,
        });
        if (migrated.migrated && !allowCrossWorkspace) {
          throw backupError(
            409,
            'WORKSPACE_MISMATCH',
            `证据快照归属工作空间（${migrated.sourceWorkspaceHash}）与当前工作空间（${targetWorkspaceHash}）不匹配，已阻止还原`,
            { sourceWorkspaceHash: migrated.sourceWorkspaceHash, targetWorkspaceHash }
          );
        }
        validEvidenceSnapshots.push({
          name: norm,
          relPath: rel,
          stagedPath: entry.stagedPath,
          migrated: migrated.migrated,
          sourceWorkspaceHash: migrated.sourceWorkspaceHash,
          targetWorkspaceHash: migrated.targetWorkspaceHash,
          imageSha256: migrated.snapshot?.imageSha256 || null,
          imageBytes: Number.isInteger(migrated.snapshot?.imageBytes) ? migrated.snapshot.imageBytes : null,
          bytes: actualBytes,
          sha256: actualSha256,
          writeBytes: migrated.buffer.length,
          writeSha256: sha256Buf(migrated.buffer),
        });
      }
      continue;
    }

    const sidecarMeta = parseReviewSidecarEntryName(norm);
    if (sidecarMeta) {
      try {
        const parsedSc = JSON.parse(fs.readFileSync(entry.stagedPath, 'utf8'));
        if (!parsedSc || typeof parsedSc !== 'object' || Array.isArray(parsedSc)) {
          throw new Error('not object');
        }
      } catch {
        throw backupError(422, 'INVALID_SIDECAR_JSON', `复盘结构化 Sidecar JSON 格式损坏: ${norm}`);
      }
      validSidecars.push({
        fileName: sidecarMeta.fileName,
        tradeDate: sidecarMeta.tradeDate,
        stagedPath: entry.stagedPath,
        bytes: actualBytes,
        sha256: actualSha256,
      });
      continue;
    }

    const mdMatch = !norm.startsWith('state/') ? norm.match(/^(?:现行三库\/)?([^/]+\.md)$/i) : null;
    if (mdMatch && !PORTABLE_STATE_ALLOWLIST.has(mdMatch[1])) {
      const baseName = mdMatch[1];
      if (!/^[\u4e00-\u9fa5A-Za-z0-9._\-（）() ]+\.md$/.test(baseName)) {
        skipped.push(norm);
        continue;
      }
      validMd.push({
        baseName,
        stagedPath: entry.stagedPath,
        bytes: actualBytes,
        sha256: actualSha256,
      });
      continue;
    }

    const auditMatch = norm.match(/^(?:state\/|audit-archive\/)?([^/]+)$/);
    if (auditMatch && auditMatch[1] === AUDIT_TRAIL_FILENAME) {
      archivedImportedAudit = {
        stagedPath: entry.stagedPath,
        bytes: actualBytes,
        sha256: actualSha256,
      };
      continue;
    }

    const stateMatch = norm.match(/^(?:state\/)?([^/]+)$/);
    if (stateMatch && PORTABLE_STATE_ALLOWLIST.has(stateMatch[1])) {
      const baseName = stateMatch[1];
      if (baseName.endsWith('.json')) {
        try {
          JSON.parse(fs.readFileSync(entry.stagedPath, 'utf8'));
        } catch {
          throw backupError(422, 'INVALID_STATE_JSON', `状态文件 JSON 格式损坏: ${baseName}`);
        }
      }
      validState.push({
        baseName,
        stagedPath: entry.stagedPath,
        bytes: actualBytes,
        sha256: actualSha256,
      });
      continue;
    }

    skipped.push(norm);
  }

  if (
    !workspaceContext.sourceWorkspaceHash &&
    parsedManifest?.workspaceHash &&
    parsedManifest.workspaceHash !== targetWorkspaceHash &&
    !allowCrossWorkspace
  ) {
    throw backupError(
      409,
      'WORKSPACE_MISMATCH',
      `备份归属工作空间（${parsedManifest.workspaceHash}）与当前工作空间（${targetWorkspaceHash}）不匹配，已阻止还原`,
      { sourceWorkspaceHash: parsedManifest.workspaceHash, targetWorkspaceHash }
    );
  }

  for (const snap of validEvidenceSnapshots) {
    const imgSha = snap.imageSha256;
    if (imgSha) {
      const expectedRel = `blobs/${imgSha.slice(0, 2)}/${imgSha}.png`;
      const blobEntry = validEvidenceBlobs.get(expectedRel);
      if (!blobEntry) {
        throw backupError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据快照 ${snap.relPath} 引用的图片 Blob 缺失: ${expectedRel}`);
      }
      if (Number.isInteger(snap.imageBytes) && blobEntry.bytes !== snap.imageBytes) {
        throw backupError(422, 'EVIDENCE_INTEGRITY_FAILED', `证据快照 ${snap.relPath} 引用的图片 Blob 体积不一致: ${expectedRel}`);
      }
    }
  }

  const presentStateNames = new Set(validState.map((x) => x.baseName));
  const explicitAbsentState = Array.isArray(parsedManifest?.absentStateFiles)
    ? parsedManifest.absentStateFiles.filter(
        (name) =>
          typeof name === 'string' &&
          PORTABLE_STATE_ALLOWLIST.has(name) &&
          WORKSPACE_SCOPED_STATE_FILES.has(name) &&
          !presentStateNames.has(name)
      )
    : [];

  const hasKb = parsedManifest?.schema === 'srw-workspace-backup-v4';
  if (hasKb) validateArchivePair(validKb);
  if (hasKb || validKb.size) {
    const declared = parsedManifest?.kbFiles;
    if (
      !hasKb ||
      !Array.isArray(declared) ||
      !validKb.has('kb.manifest.yaml') ||
      JSON.stringify([...validKb.keys()].sort()) !== JSON.stringify([...declared].sort())
    ) {
      throw backupError(422, 'KB_MANIFEST_MISMATCH', 'v2 知识库清单与文件不一致，请重新导出完整备份。');
    }
  }

  if (
    !hasKb &&
    validMd.length === 0 &&
    validState.length === 0 &&
    explicitAbsentState.length === 0 &&
    validSidecars.length === 0 &&
    validEvidenceSnapshots.length === 0 &&
    validEvidenceBlobs.length === 0
  ) {
    throw backupError(422, 'EMPTY_BACKUP', '备份包中未检测到任何有效的三库 Markdown、状态文件或证据快照');
  }

  return {
    parsedManifest,
    hasKb,
    validMd,
    validState,
    validSidecars,
    explicitAbsentState,
    validKb,
    validEvidenceSnapshots,
    validEvidenceBlobs,
    archivedImportedAudit,
    archivedImportedAuditPath: archivedImportedAudit ? archivedImportedAudit.stagedPath : null,
    skipped,
  };
}

function needsLocalStateMerge(baseName) {
  return baseName === 'scheduler-config.local.json' || baseName === 'agent-memory-config.local.json';
}

function buildRestorePlanAndToken(session, staged, mode, batchMeta, options = {}) {
  const stateDir = getStateDirReadOnly();
  const workspace = path.resolve(getActiveProjectRootReadOnly());
  const targetWorkspaceHash = getWorkspaceHashReadOnly(workspace);
  const currentDir = path.join(workspace, '现行三库');
  const packetsDir = resolveWorkspaceMarketPacketsDirReadOnly(workspace);
  const evidenceRoot = getEvidenceRootDirReadOnly({ workspaceRoot: workspace, workspaceHash: targetWorkspaceHash });
  const evContainmentRoot = isInsidePath(stateDir, evidenceRoot) ? stateDir : evidenceRoot;

  const stateTarget = (name) =>
    WORKSPACE_SCOPED_STATE_FILES.has(name) ? workspaceStateFileReadOnly(name) : path.join(stateDir, name);

  const includedKbKeys = new Set(
    [...staged.validKb.keys()].map((name) => (process.platform === 'win32' ? name.toLowerCase() : name))
  );
  const removedKb = staged.hasKb
    ? listKbSources().filter((name) => !includedKbKeys.has(process.platform === 'win32' ? name.toLowerCase() : name))
    : [];
  const kbTouched = [...staged.validKb.keys(), ...removedKb];

  const managesSidecars =
    mode === 'multivolume' ||
    Array.isArray(staged.parsedManifest?.sidecarFiles) ||
    staged.validSidecars.length > 0;
  const incomingSidecarMap = new Map(staged.validSidecars.map((sc) => [sc.fileName, sc]));
  const existingSidecars = managesSidecars ? listWorkspaceReviewSidecarsReadOnly(workspace) : [];
  const removedSidecars = managesSidecars
    ? existingSidecars.map((sc) => sc.fileName).filter((fn) => !incomingSidecarMap.has(fn))
    : [];
  const sidecarsTouched = [...new Set([...incomingSidecarMap.keys(), ...removedSidecars])].sort();

  const managesEvidence =
    mode === 'multivolume' ||
    Array.isArray(staged.parsedManifest?.evidenceSnapshotFiles) ||
    staged.validEvidenceSnapshots.length > 0 ||
    staged.validEvidenceBlobs.size > 0;

  const incomingEvidenceMap = new Map();
  for (const snap of staged.validEvidenceSnapshots) incomingEvidenceMap.set(snap.relPath, snap);
  for (const [rel, blob] of staged.validEvidenceBlobs.entries()) incomingEvidenceMap.set(rel, blob);

  const existingEvidenceFiles = managesEvidence
    ? listWorkspaceEvidenceFilesReadOnly({ workspaceRoot: workspace, workspaceHash: targetWorkspaceHash })
    : [];
  const removedEvidence = managesEvidence
    ? existingEvidenceFiles.map((f) => f.relPath).filter((rel) => !incomingEvidenceMap.has(rel))
    : [];
  const evidenceTouched = [...incomingEvidenceMap.keys(), ...removedEvidence].sort();

  const changes = { add: [], replace: [], clear: [], same: [] };
  const stamp = crypto.createHash('sha256');
  stamp.update(workspace);
  stamp.update(targetWorkspaceHash);
  stamp.update(String(Boolean(options.allowCrossWorkspace)));
  for (const up of [...session.uploads].sort((a, b) => a.uploadId.localeCompare(b.uploadId))) {
    stamp.update(`${up.uploadId}:${up.sha256}:${up.byteLength}`);
  }

  // 仅流式读目标旧文件算哈希做比对，绝不将暂存文件或旧文件整批驻留内存
  const inspectFileByHash = (label, targetPath, nextInfo, stagedMeta = null, containmentRoot = null) => {
    const oldInfo = hashFileIfExists(targetPath, containmentRoot, label);
    const oldSha = oldInfo ? oldInfo.sha256 : null;
    let action;
    let nextSha = null;
    let nextBytes = 0;
    if (nextInfo == null) {
      action = oldInfo ? 'clear' : 'same';
    } else {
      nextSha = nextInfo.sha256;
      nextBytes = nextInfo.bytes;
      action = !oldInfo ? 'add' : oldInfo.bytes === nextBytes && oldSha === nextSha ? 'same' : 'replace';
    }
    const stagedSha = stagedMeta?.sha256 || null;
    const stagedBytes = Number.isInteger(stagedMeta?.bytes) ? stagedMeta.bytes : null;
    stamp.update(JSON.stringify([label, oldSha, action, nextSha, nextBytes, stagedSha, stagedBytes]));
    changes[action].push(label);
  };

  for (const it of staged.validMd) {
    inspectFileByHash(
      '现行三库/' + it.baseName,
      path.join(currentDir, it.baseName),
      { sha256: it.sha256, bytes: it.bytes },
      { sha256: it.sha256, bytes: it.bytes },
      workspace
    );
  }
  for (const it of staged.validState) {
    const target = stateTarget(it.baseName);
    let nextInfo;
    if (needsLocalStateMerge(it.baseName)) {
      const mergedBuf = restoredStateContent({ baseName: it.baseName, content: fs.readFileSync(it.stagedPath) }, target);
      nextInfo = { sha256: sha256Buf(mergedBuf), bytes: mergedBuf.length };
    } else {
      nextInfo = { sha256: it.sha256, bytes: it.bytes };
    }
    inspectFileByHash(
      'state/' + it.baseName,
      target,
      nextInfo,
      { sha256: it.sha256, bytes: it.bytes },
      stateDir
    );
  }
  for (const name of staged.explicitAbsentState) {
    inspectFileByHash('state/' + name, stateTarget(name), null, null, stateDir);
  }
  for (const fileName of sidecarsTouched) {
    const entry = incomingSidecarMap.get(fileName);
    inspectFileByHash(
      'market_packets/' + fileName,
      path.join(packetsDir, fileName),
      entry ? { sha256: entry.sha256, bytes: entry.bytes } : null,
      entry ? { sha256: entry.sha256, bytes: entry.bytes } : null,
      stateDir
    );
  }
  for (const name of kbTouched) {
    const entry = staged.validKb.get(name);
    inspectFileByHash(
      'kb/' + name,
      kbTarget(name),
      entry ? { sha256: entry.sha256, bytes: entry.bytes } : null,
      entry ? { sha256: entry.sha256, bytes: entry.bytes } : null,
      workspace
    );
  }
  for (const rel of evidenceTouched) {
    const entry = incomingEvidenceMap.get(rel);
    const target = path.join(evidenceRoot, ...rel.split('/'));
    inspectFileByHash(
      'evidence_snapshots/' + rel,
      target,
      entry ? { sha256: entry.writeSha256 || entry.sha256, bytes: entry.writeBytes ?? entry.bytes } : null,
      entry ? { sha256: entry.sha256, bytes: entry.bytes } : null,
      evContainmentRoot
    );
  }
  stamp.update(
    JSON.stringify([
      'audit-archive',
      staged.archivedImportedAudit?.sha256 || null,
      staged.archivedImportedAudit?.bytes ?? null,
    ])
  );

  const sourceWorkspaceHash = batchMeta.workspaceHash || staged.parsedManifest?.workspaceHash || null;
  const workspaceMatches = !sourceWorkspaceHash || sourceWorkspaceHash === targetWorkspaceHash;
  const migratedEvidenceSnapshots = staged.validEvidenceSnapshots.filter((s) => s.migrated).length;
  const volumePreviews = [...session.uploads]
    .map((up, i) => ({
      volumeIndex: Number.isInteger(up.volumeMeta?.volumeIndex) ? up.volumeMeta.volumeIndex : i + 1,
      fileName: up.fileName,
      byteLength: up.byteLength,
      sha256: up.sha256,
      sha256Verified: true,
      kind: up.volumeMeta?.kind || (mode === 'legacy' ? 'legacy' : 'data'),
    }))
    .sort((a, b) => a.volumeIndex - b.volumeIndex);

  const warnings = [];
  if (!workspaceMatches) {
    warnings.push(`备份归属工作空间（${sourceWorkspaceHash}）与当前工作空间（${targetWorkspaceHash}）不同。`);
  }
  if (migratedEvidenceSnapshots > 0) {
    warnings.push(
      `跨工作区还原将把 ${migratedEvidenceSnapshots} 份证据快照的归属迁移至当前工作空间（${targetWorkspaceHash}），原始内容摘要保持不变。`
    );
  }

  const preview = {
    sessionId: session.sessionId,
    mode,
    backupBatchId: batchMeta.backupBatchId || staged.parsedManifest?.backupBatchId || null,
    workspaceHash: sourceWorkspaceHash,
    sourceWorkspaceHash,
    targetWorkspaceHash,
    workspaceMatch: workspaceMatches,
    workspaceMatches,
    workspace,
    createdAt: batchMeta.createdAt || staged.parsedManifest?.createdAt || null,
    totalVolumes: batchMeta.totalVolumes,
    uploadedVolumes: session.uploads.length,
    volumes: volumePreviews,
    sha256Verified: true,
    kbMode: staged.hasKb ? 'v2' : 'v1',
    targetKbMode: detectKbMode(workspace),
    counts: {
      markdown: staged.validMd.length,
      state: staged.validState.length,
      clearedState: staged.explicitAbsentState.length,
      sidecars: staged.validSidecars.length,
      clearedSidecars: removedSidecars.length,
      kb: staged.validKb.size,
      evidenceSnapshots: staged.validEvidenceSnapshots.length,
      evidenceBlobs: staged.validEvidenceBlobs.size,
      clearedEvidence: removedEvidence.length,
      migratedEvidenceSnapshots,
    },
    evidenceSnapshotsCount: staged.validEvidenceSnapshots.length,
    evidenceBlobsCount: staged.validEvidenceBlobs.size,
    migratedEvidenceSnapshotsCount: migratedEvidenceSnapshots,
    warnings,
    changes,
    token: stamp.digest('hex'),
  };

  return {
    preview,
    kbTouched,
    removedKb,
    managesSidecars,
    incomingSidecarMap,
    removedSidecars,
    sidecarsTouched,
    managesEvidence,
    incomingEvidenceMap,
    removedEvidence,
    evidenceTouched,
    migratedEvidenceSnapshots,
  };
}

/**
 * 在独立暂存目录中执行多卷完整性、批次一致、SHA-256 与工作空间归属预检（绝不触碰现行目录）
 */
function previewRestoreSession(sessionId, options = {}) {
  return withRestoreSessionLock(sessionId, () => previewRestoreSessionLocked(sessionId, options));
}

function previewRestoreSessionLocked(sessionId, options) {
  recoverIncompleteRestoreTransactions();
  const { sessionDir, metaPath, session } = readRestoreSessionRecord(sessionId);
  if (!Array.isArray(session.uploads) || session.uploads.length === 0) {
    throw backupError(400, 'NO_VOLUMES_UPLOADED', '尚未上传任何备份分卷');
  }

  const uploadsDir = path.join(sessionDir, 'uploads');
  const extractRoot = path.join(sessionDir, 'extracted');
  fs.rmSync(extractRoot, { recursive: true, force: true });
  fs.mkdirSync(extractRoot, { recursive: true });

  const capacityLimits = resolveBatchCapacityLimits(options);
  const stateTracker = {
    entryCount: 0,
    totalUncompressed: 0,
    ...capacityLimits,
    seenNames: new Set(),
  };

  const expectedChecksums =
    options.expectedVolumeChecksums && typeof options.expectedVolumeChecksums === 'object'
      ? options.expectedVolumeChecksums
      : null;

  const isLegacySingle =
    session.uploads.length === 1 && session.uploads[0].volumeMeta && session.uploads[0].volumeMeta.isMultiVolume === false;

  const mode = isLegacySingle ? 'legacy' : 'multivolume';
  let batchMeta = {
    backupBatchId: null,
    workspaceHash: null,
    totalVolumes: 1,
    createdAt: null,
    batchInventorySha256: null,
  };
  const allExtracted = [];

  if (isLegacySingle) {
    const up = session.uploads[0];
    const zipPath = path.join(uploadsDir, up.storedName);
    if (expectedChecksums && expectedChecksums[1] && expectedChecksums[1] !== up.sha256) {
      throw backupError(422, 'SHA256_MISMATCH', '单卷 ZIP 的 SHA-256 校验不匹配');
    }
    const { extractedInVolume } = extractZipVolumeToStaging(zipPath, extractRoot, stateTracker);
    allExtracted.push(...extractedInVolume);
  } else {
    const byIndex = new Map();
    let expectedBatchId = null;
    let expectedTotal = null;
    let expectedWsHash = null;

    for (const up of session.uploads) {
      const vm = up.volumeMeta;
      if (!vm || !vm.isMultiVolume || vm.schema !== MULTIVOLUME_MANIFEST_SCHEMA) {
        throw backupError(422, 'BATCH_MISMATCH', `上传文件 ${up.fileName} 不是有效的多卷备份（或混入了旧版单包）`);
      }
      if (!vm.backupBatchId || !Number.isInteger(vm.volumeIndex) || !Number.isInteger(vm.totalVolumes) || vm.totalVolumes < 1) {
        throw backupError(422, 'INVALID_VOLUME_MANIFEST', `分卷 ${up.fileName} 缺少必要的批次/序号元数据`);
      }
      if (vm.volumeIndex < 1 || vm.volumeIndex > vm.totalVolumes) {
        throw backupError(422, 'INVALID_VOLUME_MANIFEST', `分卷序号越界: ${vm.volumeIndex}/${vm.totalVolumes}`);
      }
      if (expectedBatchId === null) {
        expectedBatchId = vm.backupBatchId;
        expectedTotal = vm.totalVolumes;
        expectedWsHash = vm.workspaceHash || null;
      } else {
        if (vm.backupBatchId !== expectedBatchId || vm.totalVolumes !== expectedTotal) {
          throw backupError(422, 'BATCH_MISMATCH', `检测到跨批次混卷（${up.fileName} 属于批次 ${vm.backupBatchId}，与 ${expectedBatchId} 不一致）`);
        }
        if ((vm.workspaceHash || null) !== expectedWsHash) {
          throw backupError(422, 'BATCH_MISMATCH', `检测到分卷工作空间哈希不一致: ${up.fileName}`);
        }
      }
      if (byIndex.has(vm.volumeIndex)) {
        throw backupError(422, 'DUPLICATE_VOLUME', `重复上传了第 ${vm.volumeIndex} 卷`);
      }
      byIndex.set(vm.volumeIndex, up);
    }

    const missingVolumes = [];
    for (let idx = 1; idx <= expectedTotal; idx++) {
      if (!byIndex.has(idx)) missingVolumes.push(idx);
    }
    if (missingVolumes.length > 0) {
      throw backupError(
        422,
        'MISSING_VOLUME',
        `备份分卷不完整，缺少第 ${missingVolumes.join('、')} 卷（共需 ${expectedTotal} 卷）`,
        { missingVolumes, totalVolumes: expectedTotal }
      );
    }

    const extractedManifests = new Map();
    const extractedInventory = [];

    for (let idx = 1; idx <= expectedTotal; idx++) {
      const up = byIndex.get(idx);
      const zipPath = path.join(uploadsDir, up.storedName);
      if (!fs.existsSync(zipPath)) {
        throw backupError(404, 'UPLOAD_FILE_MISSING', `暂存分卷文件缺失: ${up.fileName}`);
      }
      const actualFileSha = statAndSha256File(zipPath).sha256;
      if (actualFileSha !== up.sha256) {
        throw backupError(422, 'SHA256_MISMATCH', `第 ${idx} 卷文件 SHA-256 校验失败`);
      }
      if (expectedChecksums && expectedChecksums[idx] && expectedChecksums[idx] !== actualFileSha) {
        throw backupError(422, 'SHA256_MISMATCH', `第 ${idx} 卷与预期全卷 SHA-256 不匹配`);
      }

      const { volumeManifest, extractedInVolume } = extractZipVolumeToStaging(zipPath, extractRoot, stateTracker);
      if (!volumeManifest || volumeManifest.schema !== MULTIVOLUME_MANIFEST_SCHEMA) {
        throw backupError(422, 'INVALID_VOLUME_MANIFEST', `第 ${idx} 卷缺少合法的 backup-volume-manifest.json`);
      }
      if (
        volumeManifest.backupBatchId !== expectedBatchId ||
        volumeManifest.volumeIndex !== idx ||
        volumeManifest.totalVolumes !== expectedTotal ||
        (volumeManifest.workspaceHash || null) !== expectedWsHash
      ) {
        throw backupError(422, 'BATCH_MISMATCH', `第 ${idx} 卷内部清单与批次元数据不一致`);
      }

      const declaredEntries = Array.isArray(volumeManifest.entries) ? volumeManifest.entries : null;
      if (!declaredEntries || declaredEntries.length !== extractedInVolume.length) {
        throw backupError(422, 'SHA256_MISMATCH', `第 ${idx} 卷条目数量与分卷清单不一致`);
      }
      const declaredMap = new Map(declaredEntries.map((e) => [e.name, e]));
      for (const ext of extractedInVolume) {
        const decl = declaredMap.get(ext.name);
        if (!decl || decl.sha256 !== ext.sha256 || decl.bytes !== ext.bytes) {
          throw backupError(422, 'SHA256_MISMATCH', `第 ${idx} 卷条目 SHA-256 校验失败: ${ext.name}`);
        }
        extractedInventory.push({
          name: ext.name,
          sha256: ext.sha256,
          bytes: ext.bytes,
          volumeIndex: idx,
        });
      }

      extractedManifests.set(idx, volumeManifest);
      allExtracted.push(...extractedInVolume);
    }

    const masterManifest = extractedManifests.get(1);
    const siblings = Array.isArray(masterManifest.siblingVolumes) ? masterManifest.siblingVolumes : [];
    if (siblings.length !== expectedTotal - 1) {
      throw backupError(422, 'SHA256_MISMATCH', '主卷 siblingVolumes 清单数量与总卷数不一致');
    }
    for (const sib of siblings) {
      const up = byIndex.get(sib.volumeIndex);
      if (!up || up.sha256 !== sib.sha256 || up.byteLength !== sib.byteLength) {
        throw backupError(422, 'SHA256_MISMATCH', `第 ${sib.volumeIndex} 卷整包 SHA-256 与主卷绑定签名不匹配`);
      }
    }

    extractedInventory.sort((a, b) => a.name.localeCompare(b.name));
    const recomputedInventorySha = sha256Buf(Buffer.from(canonicalStringify(extractedInventory), 'utf8'));
    for (let idx = 1; idx <= expectedTotal; idx++) {
      const vm = extractedManifests.get(idx);
      if (!vm.batchInventorySha256 || vm.batchInventorySha256 !== recomputedInventorySha) {
        throw backupError(422, 'SHA256_MISMATCH', `第 ${idx} 卷全批次清单哈希（batchInventorySha256）校验失败`);
      }
    }

    batchMeta = {
      backupBatchId: expectedBatchId,
      workspaceHash: expectedWsHash,
      totalVolumes: expectedTotal,
      createdAt: masterManifest.createdAt || null,
      batchInventorySha256: recomputedInventorySha,
    };
  }

  const activeWorkspaceHash = getWorkspaceHashReadOnly();
  if (batchMeta.workspaceHash && batchMeta.workspaceHash !== activeWorkspaceHash && !options.allowCrossWorkspace) {
    throw backupError(
      409,
      'WORKSPACE_MISMATCH',
      `备份归属工作空间（${batchMeta.workspaceHash}）与当前工作空间（${activeWorkspaceHash}）不匹配，已阻止还原`,
      { sourceWorkspaceHash: batchMeta.workspaceHash, targetWorkspaceHash: activeWorkspaceHash }
    );
  }

  const staged = classifyAndValidateStagedEntries(
    allExtracted,
    extractRoot,
    mode,
    {
      sourceWorkspaceHash: batchMeta.workspaceHash,
      targetWorkspaceHash: activeWorkspaceHash,
      allowCrossWorkspace: Boolean(options.allowCrossWorkspace),
    }
  );

  const plan = buildRestorePlanAndToken(session, staged, mode, batchMeta, options);
  session.lastPreview = {
    previewedAt: new Date().toISOString(),
    mode,
    batchMeta,
    allowCrossWorkspace: Boolean(options.allowCrossWorkspace),
    token: plan.preview.token,
    allExtracted: allExtracted.map(({ name, stagedPath, bytes, sha256 }) => ({ name, stagedPath, bytes, sha256 })),
  };
  saveRestoreSessionRecord(metaPath, session);

  return { ok: true, preview: plan.preview };
}

function pruneEmptyParentDirs(startDir, stopRoot) {
  const stopResolved = path.resolve(stopRoot);
  let cur = path.resolve(startDir);
  while (cur.startsWith(stopResolved + path.sep)) {
    try {
      const items = fs.readdirSync(cur);
      if (items.length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * 提交已预检的还原会话：先留存 preRestoreBackupId 快照，再执行带故障回滚的原子切换（零半写）
 */
function commitRestoreSession(sessionId, options = {}) {
  return withRestoreSessionLock(sessionId, () => commitRestoreSessionLocked(sessionId, options));
}

function commitRestoreSessionLocked(sessionId, options) {
  recoverIncompleteRestoreTransactions();
  const { sessionDir, session } = readRestoreSessionRecord(sessionId);
  if (!session.lastPreview) {
    throw backupError(409, 'PREVIEW_REQUIRED', '提交还原前请先执行分卷完整性预览核验');
  }

  const { mode, batchMeta, allExtracted } = session.lastPreview;
  if (!Array.isArray(allExtracted)) {
    throw backupError(409, 'PREVIEW_REQUIRED', '预览清单不完整，请重新执行分卷完整性预览核验');
  }
  const allowCrossWorkspace = Boolean(options.allowCrossWorkspace ?? session.lastPreview.allowCrossWorkspace);

  const activeWorkspaceHash = getWorkspaceHashReadOnly();
  if (batchMeta.workspaceHash && batchMeta.workspaceHash !== activeWorkspaceHash && !allowCrossWorkspace) {
    throw backupError(
      409,
      'WORKSPACE_MISMATCH',
      `备份归属工作空间（${batchMeta.workspaceHash}）与当前工作空间（${activeWorkspaceHash}）不匹配，已阻止还原`
    );
  }

  const extractRoot = path.join(sessionDir, 'extracted');
  const staged = classifyAndValidateStagedEntries(
    allExtracted,
    extractRoot,
    mode,
    {
      sourceWorkspaceHash: batchMeta.workspaceHash,
      targetWorkspaceHash: activeWorkspaceHash,
      allowCrossWorkspace,
    }
  );
  const plan = buildRestorePlanAndToken(session, staged, mode, batchMeta, { allowCrossWorkspace });

  if (options.expectedToken == null || options.expectedToken !== plan.preview.token) {
    throw backupError(409, 'TOKEN_MISMATCH', '工作区或文件已变化，请重新核对分卷预览后再提交还原。');
  }

  if (staged.hasKb) retainKbHistory(staged.validKb,plan.kbTouched,extractRoot);
  const newMd = staged.validMd
    .filter((it) => !fs.existsSync(path.join(PATHS.currentDir, it.baseName)))
    .map((it) => it.baseName);

  const snap = createPreRestoreSnapshot(plan.kbTouched, newMd, {
    includeEvidence: plan.managesEvidence,
    evidenceTouchedRelPaths: plan.evidenceTouched,
    includeSidecars: plan.managesSidecars,
    sidecarTouchedFileNames: plan.sidecarsTouched,
  });

  const stateDir = getStateDir();
  const targetEvidenceRoot = getEvidenceRootDirForWrite();
  const workspaceRoot = path.resolve(PATHS.projectRoot);
  const packetsDir = resolveWorkspaceMarketPacketsDirReadOnly(workspaceRoot);
  const evContainmentRoot = isInsidePath(stateDir, targetEvidenceRoot) ? stateDir : targetEvidenceRoot;
  assertNoSymlinkChain(workspaceRoot, PATHS.currentDir, '现行三库');
  fs.mkdirSync(PATHS.currentDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // 在修改任何现行目标文件之前，将完整事务恢复日志原子落盘并 fsync，绑定已落盘的 preRestoreBackupId 快照
  const snapMdMap = new Map((snap.manifest.files || []).filter((f) => !String(f.relToProject || '').startsWith('kb/')).map((f) => [f.fileName || f.label, f]));
  const snapStateMap = new Map((snap.manifest.stateFiles || []).map((s) => [s.label, s]));
  const snapSidecarMap = new Map((snap.manifest.sidecars || []).map((s) => [s.fileName, s]));
  const snapEvidenceMap = new Map((snap.manifest.evidenceFiles || []).map((e) => [e.relPath, e]));

  const mdTargets = staged.validMd.map((item) => {
    const target = path.join(PATHS.currentDir, item.baseName);
    assertNoSymlinkChain(workspaceRoot, target, '现行三库/' + item.baseName);
    const existedBefore = fs.existsSync(target);
    const rec = snapMdMap.get(item.baseName);
    return {
      label: '现行三库/' + item.baseName,
      baseName: item.baseName,
      target,
      existedBefore,
      snapCopy: path.join(snap.dir, item.baseName),
      sha256Before: existedBefore ? (rec?.sha256Before || statAndSha256File(target).sha256) : null,
    };
  });

  const stateTargets = [];
  const seenStateNames = new Set();
  for (const item of staged.validState) {
    seenStateNames.add(item.baseName);
    const target = resolvePortableStatePath(stateDir, item.baseName);
    assertNoSymlinkChain(stateDir, target, 'state/' + item.baseName);
    const existedBefore = fs.existsSync(target);
    const rec = snapStateMap.get(item.baseName);
    stateTargets.push({
      label: 'state/' + item.baseName,
      baseName: item.baseName,
      target,
      existedBefore,
      snapCopy: path.join(snap.stateSnapDir, item.baseName),
      sha256Before: existedBefore ? (rec?.sha256Before || statAndSha256File(target).sha256) : null,
    });
  }
  for (const absentName of staged.explicitAbsentState) {
    if (seenStateNames.has(absentName)) continue;
    const target = resolvePortableStatePath(stateDir, absentName);
    assertNoSymlinkChain(stateDir, target, 'state/' + absentName);
    const existedBefore = fs.existsSync(target);
    if (!existedBefore) continue;
    const rec = snapStateMap.get(absentName);
    stateTargets.push({
      label: 'state/' + absentName,
      baseName: absentName,
      target,
      existedBefore: true,
      snapCopy: path.join(snap.stateSnapDir, absentName),
      sha256Before: rec?.sha256Before || statAndSha256File(target).sha256,
    });
  }

  const sidecarTargets = plan.managesSidecars
    ? plan.sidecarsTouched.map((fileName) => {
        const target = path.join(packetsDir, fileName);
        assertNoSymlinkChain(stateDir, target, 'market_packets/' + fileName);
        const existedBefore = fs.existsSync(target);
        const rec = snapSidecarMap.get(fileName);
        return {
          label: 'market_packets/' + fileName,
          fileName,
          tradeDate: fileName.slice(0, 10),
          target,
          existedBefore,
          snapCopy: path.join(snap.sidecarsSnapDir, fileName),
          sha256Before: existedBefore ? (rec?.sha256Before || statAndSha256File(target).sha256) : null,
        };
      })
    : [];

  const kbTargets = staged.hasKb
    ? plan.kbTouched.map((name) => {
        const target = kbTarget(name);
        assertNoSymlinkChain(workspaceRoot, target, 'kb/' + name);
        const existedBefore = fs.existsSync(target);
        const snapCopy = path.join(snap.dir, 'kb-' + sha256Buf(name) + '.bak');
        return {
          label: 'kb/' + name,
          relPath: name,
          target,
          existedBefore,
          snapCopy,
          sha256Before: existedBefore ? statAndSha256File(target).sha256 : null,
        };
      })
    : [];

  const evidenceTargets = plan.managesEvidence
    ? plan.evidenceTouched.map((rel) => {
        const target = path.join(targetEvidenceRoot, ...rel.split('/'));
        assertNoSymlinkChain(evContainmentRoot, target, 'evidence_snapshots/' + rel);
        const existedBefore = fs.existsSync(target);
        const snapCopy = path.join(snap.evidenceSnapDir, ...rel.split('/'));
        const rec = snapEvidenceMap.get(rel);
        return {
          label: 'evidence_snapshots/' + rel,
          relPath: rel,
          target,
          existedBefore,
          snapCopy,
          sha256Before: existedBefore ? (rec?.sha256Before || statAndSha256File(target).sha256) : null,
        };
      })
    : [];

  const journalPath = getRestoreTxJournalPath();
  const txId = `tx-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
  const importedAuditFile = staged.archivedImportedAudit ? `audit-trail.imported-${txId}.jsonl` : null;
  if (importedAuditFile) {
    stateTargets.push({ target: path.join(stateDir, importedAuditFile), label: importedAuditFile, existedBefore: false });
  }
  const txJournal = {
    version: 1,
    txId,
    importedAuditFile,
    state: 'committing',
    createdAt: new Date().toISOString(),
    sessionId,
    backupBatchId: batchMeta.backupBatchId || null,
    preRestoreBackupId: snap.backupId,
    backupDir: snap.dir,
    workspaceRoot,
    workspaceHash: activeWorkspaceHash,
    currentDir: path.resolve(PATHS.currentDir),
    stateDir: path.resolve(stateDir),
    packetsDir: path.resolve(packetsDir),
    kbDir: path.resolve(PATHS.kbDir),
    evidenceRoot: path.resolve(targetEvidenceRoot),
    hasKb: Boolean(staged.hasKb),
    managesSidecars: Boolean(plan.managesSidecars),
    managesEvidence: Boolean(plan.managesEvidence),
    mdTargets,
    stateTargets,
    sidecarTargets,
    kbTargets,
    evidenceTargets,
  };
  atomicWriteBufferDurable(journalPath, Buffer.from(JSON.stringify(txJournal, null, 2) + '\n', 'utf8'));

  const customWriterFn = typeof options._writeFileFn === 'function' ? options._writeFileFn : null;
  const writerFn = customWriterFn || atomicWriteBuffer;
  const unlinkFn = typeof options._unlinkFileFn === 'function' ? options._unlinkFileFn : (p) => fs.unlinkSync(p);
  const faultAfterStep = Number.isInteger(options.faultAfterStep) ? options.faultAfterStep : null;
  const envCrashStep =
    process.env.SRW_TEST_RESTORE_CRASH_AFTER_FIRST_WRITE === '1'
      ? 1
      : Number.isInteger(Number(process.env.SRW_TEST_RESTORE_CRASH_AFTER_STEP)) &&
        Number(process.env.SRW_TEST_RESTORE_CRASH_AFTER_STEP) >= 1
      ? Number(process.env.SRW_TEST_RESTORE_CRASH_AFTER_STEP)
      : null;

  let commitStepIndex = 0;
  let liveMutationCount = 0;

  const commitFromStagedFile = (stagedPath, targetPath, label, expectedSha256, containmentRoot) => {
    assertNoSymlinkChain(containmentRoot, targetPath, label);
    if (customWriterFn) {
      const singleBuf = fs.readFileSync(stagedPath);
      if (expectedSha256 && sha256Buf(singleBuf) !== expectedSha256) {
        throw backupError(409, 'STAGING_TAMPERED', `暂存文件摘要校验失败: ${label}`);
      }
      customWriterFn(targetPath, singleBuf, label);
      return;
    }
    atomicCopyFileStream(stagedPath, targetPath, { expectedSha256: expectedSha256 || null });
  };

  const maybeInjectFault = (targetPath, label) => {
    commitStepIndex += 1;
    if (typeof options.onBeforeCommitFile === 'function') {
      options.onBeforeCommitFile(commitStepIndex, targetPath, label);
    }
    if (faultAfterStep !== null && commitStepIndex > faultAfterStep) {
      throw new Error(`simulated mid-commit crash at step ${commitStepIndex} (${label})`);
    }
  };

  const notifyAfterLiveMutation = (targetPath, label) => {
    liveMutationCount += 1;
    if (liveMutationCount === 1 && typeof options.onAfterFirstLiveWrite === 'function') {
      options.onAfterFirstLiveWrite({ stepIndex: liveMutationCount, targetPath, label, journalPath, txId: txJournal.txId });
    }
    if (envCrashStep !== null && liveMutationCount >= envCrashStep) {
      // 真实操作系统级进程强杀钩子（供子进程硬终止恢复测试专用，绝不走 catch / finally！）
      try {
        process.kill(process.pid, 'SIGKILL');
      } catch {
        // fallback if signal unsupported
      }
      process.exit(137);
    }
  };

  const clearedState = [];
  const restoredSidecars = [];
  const clearedSidecars = [];
  const restoredEvidenceSnapshots = [];
  const restoredEvidenceBlobs = [];
  const clearedEvidenceFiles = [];

  try {
    for (const item of staged.validMd) {
      const target = path.join(PATHS.currentDir, item.baseName);
      const label = '现行三库/' + item.baseName;
      maybeInjectFault(target, label);
      commitFromStagedFile(item.stagedPath, target, label, item.sha256, workspaceRoot);
      notifyAfterLiveMutation(target, label);
    }

    for (const item of staged.validState) {
      const target = resolvePortableStatePath(stateDir, item.baseName);
      const label = 'state/' + item.baseName;
      maybeInjectFault(target, label);
      assertNoSymlinkChain(stateDir, target, label);
      if (needsLocalStateMerge(item.baseName)) {
        const nextContent = restoredStateContent({ baseName: item.baseName, content: fs.readFileSync(item.stagedPath) }, target);
        writerFn(target, nextContent, item.baseName);
      } else {
        commitFromStagedFile(item.stagedPath, target, item.baseName, item.sha256, stateDir);
      }
      notifyAfterLiveMutation(target, label);
    }

    for (const absentName of staged.explicitAbsentState) {
      const target = resolvePortableStatePath(stateDir, absentName);
      assertNoSymlinkChain(stateDir, target, 'state/' + absentName);
      const existed = fs.existsSync(target);
      if (existed) {
        const label = 'clear:state/' + absentName;
        maybeInjectFault(target, label);
        unlinkFn(target, absentName);
        clearedState.push(absentName);
        notifyAfterLiveMutation(target, label);
      }
    }

    if (plan.managesSidecars) {
      for (const fileName of plan.sidecarsTouched) {
        const target = path.join(packetsDir, fileName);
        assertNoSymlinkChain(stateDir, target, 'market_packets/' + fileName);
        const existed = fs.existsSync(target);
        const incoming = plan.incomingSidecarMap.get(fileName);
        const label = 'market_packets/' + fileName;
        maybeInjectFault(target, label);
        if (incoming) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          commitFromStagedFile(incoming.stagedPath, target, label, incoming.sha256, stateDir);
          restoredSidecars.push(fileName);
          notifyAfterLiveMutation(target, label);
        } else if (existed) {
          unlinkFn(target, label);
          clearedSidecars.push(fileName);
          notifyAfterLiveMutation(target, label);
        }
      }
    }

    if (staged.hasKb) {
      assertNoSymlinkChain(workspaceRoot, path.join(PATHS.kbDir, 'cards'), 'kb/cards');
      fs.mkdirSync(path.join(PATHS.kbDir, 'cards'), { recursive: true });
      for (const name of plan.kbTouched) {
        const target = kbTarget(name);
        assertNoSymlinkChain(workspaceRoot, target, 'kb/' + name);
        const existed = fs.existsSync(target);
        const label = 'kb/' + name;
        maybeInjectFault(target, label);
        if (staged.validKb.has(name)) {
          const kbItem = staged.validKb.get(name);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          commitFromStagedFile(kbItem.stagedPath, target, label, kbItem.sha256, workspaceRoot);
          notifyAfterLiveMutation(target, label);
        } else if (existed) {
          unlinkFn(target, label);
          notifyAfterLiveMutation(target, label);
        }
      }
      require('./kb/kb-sqlite.cjs').syncKbToSqlite(PATHS.kbDir, { forceRebuild: true, refreshTopics: false });
    }

    if (plan.managesEvidence) {
      for (const rel of plan.evidenceTouched) {
        const target = path.join(targetEvidenceRoot, ...rel.split('/'));
        assertNoSymlinkChain(evContainmentRoot, target, 'evidence_snapshots/' + rel);
        const existed = fs.existsSync(target);
        const incoming = plan.incomingEvidenceMap.get(rel);
        const label = 'evidence_snapshots/' + rel;
        maybeInjectFault(target, label);
        if (incoming) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          if (incoming.migrated) {
            const migrated = migrateEvidenceSnapshotOwnership(fs.readFileSync(incoming.stagedPath), activeWorkspaceHash, {
              expectedSourceWorkspaceHash: batchMeta.workspaceHash || null,
              relPath: rel,
            });
            writerFn(target, migrated.buffer, label);
          } else {
            commitFromStagedFile(incoming.stagedPath, target, label, incoming.sha256, evContainmentRoot);
          }
          if (rel.startsWith('blobs/')) restoredEvidenceBlobs.push(rel);
          else restoredEvidenceSnapshots.push(rel);
          notifyAfterLiveMutation(target, label);
        } else if (existed) {
          unlinkFn(target, label);
          pruneEmptyParentDirs(path.dirname(target), targetEvidenceRoot);
          clearedEvidenceFiles.push(rel);
          notifyAfterLiveMutation(target, label);
        }
      }
    }

    if (importedAuditFile) {
      const target = path.join(stateDir, importedAuditFile);
      maybeInjectFault(target, importedAuditFile);
      commitFromStagedFile(
        staged.archivedImportedAudit.stagedPath,
        target,
        importedAuditFile,
        staged.archivedImportedAudit.sha256,
        stateDir
      );
      notifyAfterLiveMutation(target, importedAuditFile);
    }

    // 全部现行目标切换完成后，再原子标记完成并清理事务日志
    atomicWriteBufferDurable(
      journalPath,
      Buffer.from(JSON.stringify({ ...txJournal, state: 'committed', committedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
    );
    try { fs.unlinkSync(journalPath); } catch {}
  } catch (err) {
    let rbErr = null;
    try {
      rollbackTransactionJournal(txJournal);
      if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
    } catch (e) {
      rbErr = e;
    }
    if (rbErr) {
      const { rollbackError } = persistRollbackFailedJournal(journalPath, txJournal, rbErr, err);
      const recovery = getRestoreRecoveryStateReadOnly();
      throw backupError(
        503,
        'RESTORE_ROLLBACK_FAILED',
        `分卷备份还原失败且自动回滚失败（事务 ${txJournal.txId}，快照 ${snap.backupId}）：${rollbackError}；工作区已进入恢复锁定状态`,
        {
          rollbackStatus: 'failed',
          txId: txJournal.txId,
          preRestoreBackupId: snap.backupId,
          rollbackError,
          commitError: String(err?.message || err || ''),
          recovery,
        }
      );
    }
    throw backupError(
      500,
      'RESTORE_COMMIT_ROLLED_BACK',
      `分卷备份还原中途失败，已自动回滚至还原前状态（快照 ${snap.backupId}）：${err.message}`,
      {
        rollbackStatus: 'rolled_back',
        txId: txJournal.txId,
        preRestoreBackupId: snap.backupId,
      }
    );
  }

  try {
    const { onMemoryWorkspaceRestored } = require('./memory/index.cjs');
    onMemoryWorkspaceRestored();
  } catch {
    // non-fatal
  }

  fs.unlinkSync(path.join(sessionDir, 'session.json'));

  return {
    ok: true,
    preRestoreBackupId: snap.backupId,
    backupBatchId: batchMeta.backupBatchId,
    restoredKb: [...staged.validKb.keys()],
    restoredMarkdown: staged.validMd.map((x) => x.baseName),
    restoredState: staged.validState.map((x) => x.baseName),
    clearedState,
    ...(restoredSidecars.length > 0 ? { restoredSidecars } : {}),
    ...(clearedSidecars.length > 0 ? { clearedSidecars } : {}),
    restoredEvidenceSnapshots,
    restoredEvidenceBlobs,
    clearedEvidenceFiles,
    migratedEvidenceSnapshots: plan.migratedEvidenceSnapshots,
    auditTrailPreserved: true,
    skippedCount: staged.skipped.length,
  };
}

function deleteRestoreSession(sessionId) {
  assertWorkspaceNotRecoveryLocked();
  const safeId = assertSafeSessionId(sessionId);
  const sessionDir = path.join(getRestoreStagingRootReadOnly(), safeId);
  try {
    return withRestoreSessionLock(safeId, () => {
      fs.unlinkSync(path.join(sessionDir, 'session.json'));
      return { ok: true, sessionId: safeId, deleted: true };
    });
  } catch (err) {
    if (err.code === 'RESTORE_SESSION_NOT_FOUND') return { ok: true, sessionId: safeId, deleted: false };
    throw err;
  }
}

module.exports = {
  WORKSPACE_SCOPED_STATE_FILES,
  PORTABLE_STATE_ALLOWLIST,
  MULTIVOLUME_MANIFEST_SCHEMA,
  MULTIVOLUME_MANIFEST_FILENAME,
  RESTORE_TX_JOURNAL_FILENAME,
  DEFAULT_MAX_VOLUME_BYTES,
  DEFAULT_MAX_VOLUME_MANIFEST_BYTES,
  DEFAULT_MAX_BATCH_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_BATCH_ENTRIES,
  resolveBatchCapacityLimits,
  resolveWorkspaceMarketPacketsDirReadOnly,
  assertNoSymlinkChain,
  atomicWriteBuffer,
  parseZipBuffer,
  exportFullBackupZip,
  createPreRestoreSnapshot,
  importFullBackupZip,
  createMultiVolumeExportSession,
  getMultiVolumeExportFile,
  createRestoreSession,
  uploadRestoreVolumeStream,
  previewRestoreSession,
  commitRestoreSession,
  deleteRestoreSession,
  getRestoreTxJournalPathReadOnly,
  getRestoreRecoveryStateReadOnly,
  assertRestoreRecoveryClean,
  recoverIncompleteRestoreTransactions,
  retryFailedRestoreRecovery,
};
