'use strict';

/**
 * Dual kb/ SSOT Parity Guard & Atomic Mirror Synchronizer
 *
 * Keeps primary KB (`PATHS.kbDir`, e.g. `<dataDir>/kb`)
 * as the Single Source of Truth and guards parity against the legacy prototype mirror
 * (`<projectRoot>\知识库v2原型_2026-11-25\kb`) whenever primary !== mirror and mirror exists.
 *
 * Guarantees:
 * - Custom/temp `primaryDir` NEVER silently falls back to the real prototype mirror;
 *   callers must pass an explicit `mirrorDir` (or `mirrorDir: null` for safe no-op skip).
 * - checkKbSsotParity() is STRICTLY READ-ONLY: opens SQLite with `file:...?immutable=1` + `{ readOnly: true }`,
 *   compares all non-index `.md`/`.jsonl`/`.json` files by SHA-256 plus stable SQLite business row digests
 *   (cards ID/hash digest, card_tags count/axis breakdown, edges count, topics count), reports `unknown`/`inSync: false`
 *   if either SQLite DB cannot be queried, and honestly reports `immutable=1` snapshot freshness when `-wal` is active.
 * - syncPrimaryKbToMirror() atomically copies changed/added files (skipping `.index/`), safely removes explicitly
 *   deleted cards (`deletedRelPaths`) or orphan mirror files (`pruneOrphans`) with realpath containment checks,
 *   and runs incremental transactional SQLite sync (`forceRebuild: false`) without unlinking live WAL/SHM files.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { PATHS } = require('../app-paths.cjs');
const { syncKbToSqlite, isNativeSqliteAvailable } = require('./kb-sqlite.cjs');

const TRACKED_EXTS = new Set(['.md', '.jsonl', '.json', '.yaml', '.yml']);
const SYNC_EXTS = new Set(['.md', '.jsonl', '.json', '.yaml', '.yml']);
const SKIP_DIR_NAMES = new Set(['.index', '.git', 'node_modules']);

function getDefaultMirrorKbDir() {
  const projectRoot = PATHS.projectRoot || path.resolve(__dirname, '..', '..', '..');
  return path.join(projectRoot, '知识库v2原型_2026-11-25', 'kb');
}

function isSameCanonicalDir(a, b) {
  if (!a || !b) return false;
  try {
    const ra = fs.existsSync(a) ? fs.realpathSync(a) : path.resolve(a);
    const rb = fs.existsSync(b) ? fs.realpathSync(b) : path.resolve(b);
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    const pa = path.resolve(a);
    const pb = path.resolve(b);
    return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
  }
}

function resolveKbSsotDirs({ primaryDir, mirrorDir } = {}) {
  const defaultPrimary = path.resolve(PATHS.kbDir);
  const resolvedPrimary = path.resolve(primaryDir || PATHS.kbDir);
  const isCustomPrimary = Boolean(primaryDir) && !isSameCanonicalDir(resolvedPrimary, defaultPrimary);

  let resolvedMirror = '';
  let skipReason = '';

  const defaultMirror = path.resolve(getDefaultMirrorKbDir());
  if (mirrorDir === null || mirrorDir === '') {
    resolvedMirror = '';
    skipReason = 'mirror_disabled';
  } else if (mirrorDir !== undefined) {
    const candidateMirror = path.resolve(mirrorDir);
    // P0-4 hard guard: even if caller explicitly passes mirrorDir, NEVER allow a custom/temp primaryDir to target the real prototype mirror!
    if (isCustomPrimary && isSameCanonicalDir(candidateMirror, defaultMirror)) {
      resolvedMirror = '';
      skipReason = 'custom_primary_cannot_target_default_mirror';
    } else {
      resolvedMirror = candidateMirror;
    }
  } else if (isCustomPrimary) {
    // P0-4 guard: NEVER fall back to the real prototype mirror when caller passes a custom/temp primaryDir!
    resolvedMirror = '';
    skipReason = 'custom_primary_requires_explicit_mirror';
  } else {
    resolvedMirror = defaultMirror;
  }

  const primaryExists = fs.existsSync(resolvedPrimary) && fs.statSync(resolvedPrimary).isDirectory();
  const mirrorExists = Boolean(
    resolvedMirror &&
      fs.existsSync(resolvedMirror) &&
      fs.statSync(resolvedMirror).isDirectory()
  );
  const sameDir = Boolean(resolvedMirror && isSameCanonicalDir(resolvedPrimary, resolvedMirror));
  const mirrorActive = Boolean(mirrorExists && !sameDir);

  if (!mirrorActive && !skipReason) {
    skipReason = sameDir ? 'primary_equals_mirror' : 'mirror_not_present';
  }

  return {
    primaryDir: resolvedPrimary,
    mirrorDir: resolvedMirror,
    isCustomPrimary,
    primaryExists,
    mirrorExists,
    sameDir,
    mirrorActive,
    skipReason,
  };
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buf(fs.readFileSync(filePath));
}

function collectTrackedFiles(rootDir, allowedExts = TRACKED_EXTS) {
  const map = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return map;

  function walk(curDir) {
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && (entry.isDirectory() || entry.name.endsWith('.lock') || entry.name.includes('.tmp-'))) {
        if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue;
        if (!entry.isDirectory()) continue;
      }
      const fullPath = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        map.set(relPath, {
          relPath,
          fullPath,
          sha256: sha256File(fullPath),
        });
      }
    }
  }

  walk(rootDir);
  return map;
}

// Hash every business column in canonical key order. SQLite page layout,
// embedding caches, checkpoint time and machine-local mtimes are not business data.
const BUSINESS_KEYS = {
  source_versions:['card_id'], claim_versions:['claim_id'],
  cards:['id'], card_tags:['card_id','axis','tag'], card_entities:['card_id','entity_type','entity_key'],
  edges:['source_id','edge_type','target_id'], review_events:['event_id'], topics:['id'],
  topic_members:['topic_id','card_id'], cards_fts:['card_id'], sync_meta:['key'],
};
function readBusinessRows(db) {
  const rows = new Map();
  for (const [table,keys] of Object.entries(BUSINESS_KEYS)) {
    if (['source_versions','claim_versions'].includes(table) && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    const where = table === 'sync_meta' ? " WHERE key IN ('source_generation','indexer_schema_version')" : '';
    const stmt = db.prepare('SELECT * FROM ' + table + where + ' ORDER BY ' + keys.join(','));
    for (const row of stmt.iterate()) {
      delete row.file_mtime_ms;
      const key = JSON.stringify([table,...keys.map(k=>row[k])]);
      if (rows.has(key)) throw new Error('派生索引存在重复键 ' + table);
      rows.set(key,sha256Buf(Buffer.from(JSON.stringify(row,Object.keys(row).sort()))));
    }
  }
  return rows;
}
function compareBusinessRows(a,b) {
  const changedByTable = {}, keys = [];
  for (const key of new Set([...a.keys(),...b.keys()])) {
    if (a.get(key) === b.get(key)) continue;
    const [table,...id] = JSON.parse(key);
    changedByTable[table] = (changedByTable[table] || 0) + 1;
    if (keys.length < 100) keys.push({table,id,change:!a.has(key) ? 'mirror_only' : !b.has(key) ? 'primary_only' : 'modified'});
  }
  return {changedByTable,keys};
}
function readSqliteSnapshotReadOnly(kbDir) {
  const sqlitePath = path.join(kbDir, '.index', 'knowledge.sqlite');
  const walPath = `${sqlitePath}-wal`;
  const walActive = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;

  if (!fs.existsSync(sqlitePath)) {
    return {
      exists: false,
      available: isNativeSqliteAvailable(),
      readable: false,
      total: null,
      byKind: {},
      cardsDigest: null,
      tagsCount: null,
      tagsByAxis: {},
      edgesCount: null,
      topicsCount: null,
      businessDigest: null,
      walActive,
      freshness: 'missing',
      error: null,
    };
  }
  if (!isNativeSqliteAvailable()) {
    return {
      exists: true,
      available: false,
      readable: false,
      total: null,
      byKind: {},
      cardsDigest: null,
      tagsCount: null,
      tagsByAxis: {},
      edgesCount: null,
      topicsCount: null,
      businessDigest: null,
      walActive,
      freshness: 'unavailable',
      error: '本地全文索引内核不可用',
    };
  }

  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const immutableUri = `${pathToFileURL(path.resolve(sqlitePath)).href}?immutable=1`;
    db = new DatabaseSync(immutableUri, { readOnly: true });

    const cardRows = db
      .prepare('SELECT id, kind, file_path, file_sha256, extra_json FROM cards ORDER BY id ASC')
      .all();
    const byKind = {};
    const canonicalCards = [];
    for (const r of cardRows) {
      const k = String(r.kind || '');
      byKind[k] = (byKind[k] || 0) + 1;
      canonicalCards.push(`${r.id}|${k}|${r.file_path}|${r.file_sha256}|${String(r.extra_json || '')}`);
    }
    const total = cardRows.length;
    const cardsDigest = sha256Buf(Buffer.from(canonicalCards.join('\n'), 'utf8'));

    const allTagRows = db
      .prepare('SELECT card_id, axis, tag FROM card_tags ORDER BY card_id ASC, axis ASC, tag ASC')
      .all();
    const tagsByAxis = {};
    const canonicalTags = [];
    for (const r of allTagRows) {
      const ax = String(r.axis || '');
      tagsByAxis[ax] = (tagsByAxis[ax] || 0) + 1;
      canonicalTags.push(`${r.card_id}|${ax}|${r.tag}`);
    }
    const tagsCount = allTagRows.length;
    const tagsDigest = sha256Buf(Buffer.from(canonicalTags.join('\n'), 'utf8'));

    const edgesCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM edges').get()?.cnt || 0);
    const topicsCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM topics').get()?.cnt || 0);

    const businessRows = readBusinessRows(db);
    const businessDigest = sha256Buf(
      Buffer.from(
        JSON.stringify({
          total,
          byKind,
          cardsDigest,
          tagsCount,
          tagsByAxis,
          tagsDigest,
          rows: [...businessRows],
          edgesCount,
          topicsCount,
        }),
        'utf8'
      )
    );

    return {
      exists: true,
      available: true,
      readable: true,
      total,
      byKind,
      cardsDigest,
      tagsCount,
      tagsByAxis,
      edgesCount,
      topicsCount,
      businessDigest,
      businessRows,
      walActive,
      freshness: walActive ? 'immutable_snapshot_excluding_uncheckpointed_wal' : 'immutable_snapshot_checkpointed',
      error: null,
    };
  } catch (err) {
    return {
      exists: true,
      available: true,
      readable: false,
      total: null,
      byKind: {},
      cardsDigest: null,
      tagsCount: null,
      tagsByAxis: {},
      edgesCount: null,
      topicsCount: null,
      businessDigest: null,
      walActive,
      freshness: 'unreadable',
      error: err?.message || String(err),
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Strictly read-only parity audit between primary `kb/` and mirror `kb/`.
 */
function checkKbSsotParity({ primaryDir, mirrorDir } = {}) {
  const dirs = resolveKbSsotDirs({ primaryDir, mirrorDir });
  if (!dirs.primaryExists) {
    return {
      ok: false,
      inSync: false,
      mirrorActive: false,
      sqliteStatus: 'unknown',
      readOnlyMode: true,
      immutableSnapshot: true,
      primaryDir: dirs.primaryDir,
      mirrorDir: dirs.mirrorDir,
      primaryCount: 0,
      mirrorCount: 0,
      primarySqliteCount: null,
      mirrorSqliteCount: null,
      diffs: [],
      error: `Primary KB directory not found: ${dirs.primaryDir}`,
    };
  }

  const primaryFiles = collectTrackedFiles(dirs.primaryDir, TRACKED_EXTS);
  const primarySqlite = readSqliteSnapshotReadOnly(dirs.primaryDir);

  if (!dirs.mirrorActive) {
    const primaryBroken = Boolean(primarySqlite.exists && (!primarySqlite.readable || primarySqlite.error));
    return {
      ok: true,
      inSync: !primaryBroken,
      mirrorActive: false,
      reason: dirs.skipReason || (dirs.sameDir ? 'primary_equals_mirror' : 'mirror_not_present'),
      sqliteStatus: primaryBroken ? 'unknown' : primarySqlite.exists ? 'in_sync' : 'missing',
      readOnlyMode: true,
      immutableSnapshot: true,
      primaryWalActive: primarySqlite.walActive,
      mirrorWalActive: dirs.sameDir ? primarySqlite.walActive : false,
      freshnessNote: primarySqlite.walActive
        ? '主库索引存在未合并事务日志，只读快照反映最近一次已落盘检查点状态。'
        : '主库索引已与最近一次落盘检查点对齐（只读校验）。',
      primaryDir: dirs.primaryDir,
      mirrorDir: dirs.mirrorDir,
      primaryCount: primaryFiles.size,
      mirrorCount: dirs.sameDir ? primaryFiles.size : 0,
      primarySqliteCount: primarySqlite.total,
      mirrorSqliteCount: dirs.sameDir ? primarySqlite.total : null,
      primaryByKind: primarySqlite.byKind,
      mirrorByKind: dirs.sameDir ? primarySqlite.byKind : {},
      primaryDigest: primarySqlite.businessDigest,
      mirrorDigest: dirs.sameDir ? primarySqlite.businessDigest : null,
      diffs: primaryBroken
        ? [
            {
              relPath: '.index/knowledge.sqlite',
              status: 'sqlite_unreadable',
              primaryError: primarySqlite.error,
              mirrorError: null,
            },
          ]
        : [],
    };
  }

  const mirrorFiles = collectTrackedFiles(dirs.mirrorDir, TRACKED_EXTS);
  const mirrorSqlite = readSqliteSnapshotReadOnly(dirs.mirrorDir);

  const allKeys = [...new Set([...primaryFiles.keys(), ...mirrorFiles.keys()])].sort();
  const diffs = [];

  for (const relPath of allKeys) {
    const p = primaryFiles.get(relPath);
    const m = mirrorFiles.get(relPath);
    if (p && !m) {
      diffs.push({
        relPath,
        status: 'only_in_primary',
        primarySha: p.sha256,
        mirrorSha: null,
      });
    } else if (!p && m) {
      diffs.push({
        relPath,
        status: 'only_in_mirror',
        primarySha: null,
        mirrorSha: m.sha256,
      });
    } else if (p && m && p.sha256 !== m.sha256) {
      diffs.push({
        relPath,
        status: 'sha_mismatch',
        primarySha: p.sha256,
        mirrorSha: m.sha256,
      });
    }
  }

  let sqliteStatus = 'in_sync';
  const primaryUnreadable = Boolean(primarySqlite.exists && (!primarySqlite.readable || primarySqlite.error));
  const mirrorUnreadable = Boolean(mirrorSqlite.exists && (!mirrorSqlite.readable || mirrorSqlite.error));

  if (primaryUnreadable || mirrorUnreadable) {
    sqliteStatus = 'unknown';
    diffs.push({
      relPath: '.index/knowledge.sqlite',
      status: 'sqlite_unreadable',
      primaryError: primarySqlite.error || null,
      mirrorError: mirrorSqlite.error || null,
    });
  } else if (primarySqlite.exists !== mirrorSqlite.exists) {
    sqliteStatus = 'mismatch';
    diffs.push({
      relPath: '.index/knowledge.sqlite',
      status: 'sqlite_presence_mismatch',
      primaryExists: primarySqlite.exists,
      mirrorExists: mirrorSqlite.exists,
      primaryCount: primarySqlite.total,
      mirrorCount: mirrorSqlite.total,
    });
  } else if (primarySqlite.exists && mirrorSqlite.exists) {
    const digestMatch =
      primarySqlite.businessDigest === mirrorSqlite.businessDigest &&
      primarySqlite.total === mirrorSqlite.total &&
      primarySqlite.tagsCount === mirrorSqlite.tagsCount &&
      primarySqlite.edgesCount === mirrorSqlite.edgesCount &&
      primarySqlite.topicsCount === mirrorSqlite.topicsCount;
    if (!digestMatch) {
      sqliteStatus = 'mismatch';
      diffs.push({
        relPath: '.index/knowledge.sqlite',
        status: 'sqlite_digest_mismatch',
        ...compareBusinessRows(primarySqlite.businessRows,mirrorSqlite.businessRows),
        primaryCount: primarySqlite.total,
        mirrorCount: mirrorSqlite.total,
        primaryDigest: primarySqlite.businessDigest,
        mirrorDigest: mirrorSqlite.businessDigest,
        primaryTagsCount: primarySqlite.tagsCount,
        mirrorTagsCount: mirrorSqlite.tagsCount,
        primaryEdgesCount: primarySqlite.edgesCount,
        mirrorEdgesCount: mirrorSqlite.edgesCount,
        primaryTopicsCount: primarySqlite.topicsCount,
        mirrorTopicsCount: mirrorSqlite.topicsCount,
      });
    }
  } else {
    sqliteStatus = 'missing';
  }

  const anyWalActive = Boolean(primarySqlite.walActive || mirrorSqlite.walActive);
  const freshnessNote = anyWalActive
    ? '检测到活跃事务日志，只读快照反映最近一次已落盘检查点状态。'
    : '主备索引均已基于已落盘检查点完成只读校验。';

  return {
    ok: true,
    inSync: sqliteStatus === 'in_sync' && !anyWalActive && diffs.length === 0,
    mirrorActive: true,
    sqliteStatus,
    readOnlyMode: true,
    immutableSnapshot: true,
    primaryWalActive: primarySqlite.walActive,
    mirrorWalActive: mirrorSqlite.walActive,
    freshnessNote,
    primaryDir: dirs.primaryDir,
    mirrorDir: dirs.mirrorDir,
    primaryCount: primaryFiles.size,
    mirrorCount: mirrorFiles.size,
    primarySqliteCount: primarySqlite.total,
    mirrorSqliteCount: mirrorSqlite.total,
    primaryByKind: primarySqlite.byKind,
    mirrorByKind: mirrorSqlite.byKind,
    primaryDigest: primarySqlite.businessDigest,
    mirrorDigest: mirrorSqlite.businessDigest,
    primaryTagsCount: primarySqlite.tagsCount,
    mirrorTagsCount: mirrorSqlite.tagsCount,
    primaryEdgesCount: primarySqlite.edgesCount,
    mirrorEdgesCount: mirrorSqlite.edgesCount,
    diffs,
  };
}

function atomicCopyFile(srcPath, destPath) {
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });
  const buf = fs.readFileSync(srcPath);
  const tmpPath = path.join(
    destDir,
    `.${path.basename(destPath)}.ssot-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function normalizeMirrorRelPath(rawRel) {
  let s = String(rawRel || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (s.startsWith('./')) s = s.slice(2);
  if (s.startsWith('kb/')) s = s.slice(3);
  s = s.replace(/^\/+/, '');
  if (!s || s.includes('\0') || path.isAbsolute(s)) return '';
  const parts = s.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || SKIP_DIR_NAMES.has(p))) {
    return '';
  }
  return parts.join('/');
}

function safeUnlinkInsideMirror(mirrorRootDir, relPath) {
  const normalized = normalizeMirrorRelPath(relPath);
  if (!normalized) return { removed: false, reason: 'invalid_rel_path' };
  const ext = path.extname(normalized).toLowerCase();
  if (!SYNC_EXTS.has(ext)) return { removed: false, reason: 'disallowed_extension' };

  const realRoot = fs.realpathSync(mirrorRootDir);
  const candidate = path.resolve(realRoot, normalized);
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { removed: false, reason: 'path_escape_blocked' };
  }

  let lstat = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { removed: false, reason: 'not_found' };
    throw err;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { removed: false, reason: 'not_regular_file' };
  }

  const realCandidate = fs.realpathSync(candidate);
  const realRel = path.relative(realRoot, realCandidate);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { removed: false, reason: 'realpath_escape_blocked' };
  }

  fs.unlinkSync(realCandidate);
  return { removed: true, relPath: normalized };
}

/**
 * Copies changed/added non-index files atomically from primary KB to mirror KB,
 * safely deletes explicitly removed cards (`deletedRelPaths`) or orphan mirror files (`pruneOrphans`),
 * skipping `.index/` during copy, then runs incremental transactional SQLite sync via `kb-sqlite.cjs`
 * (NEVER unlinking live SQLite + WAL/SHM on ordinary sync!).
 */
function syncPrimaryKbToMirror({
  primaryDir,
  mirrorDir,
  rebuildMirrorSqlite = true,
  pruneOrphans = false,
  deletedRelPaths = [],
  forceRebuild = false,
} = {}) {
  const dirs = resolveKbSsotDirs({ primaryDir, mirrorDir });
  if (!dirs.primaryExists) {
    return {
      ok: false,
      skipped: true,
      error: `Primary KB directory not found: ${dirs.primaryDir}`,
      primaryDir: dirs.primaryDir,
      mirrorDir: dirs.mirrorDir,
    };
  }
  if (!dirs.mirrorActive) {
    return {
      ok: true,
      skipped: true,
      reason: dirs.skipReason || (dirs.sameDir ? 'primary_equals_mirror' : 'mirror_not_present'),
      primaryDir: dirs.primaryDir,
      mirrorDir: dirs.mirrorDir,
      copiedCount: 0,
      copiedFiles: [],
      skippedFiles: 0,
      prunedFiles: [],
      deletedFiles: [],
      sqliteSync: null,
    };
  }

  const primaryFiles = collectTrackedFiles(dirs.primaryDir, SYNC_EXTS);
  const mirrorFiles = collectTrackedFiles(dirs.mirrorDir, SYNC_EXTS);

  const copiedFiles = [];
  let skippedFiles = 0;

  for (const [relPath, pEntry] of primaryFiles.entries()) {
    const mEntry = mirrorFiles.get(relPath);
    if (mEntry && mEntry.sha256 === pEntry.sha256) {
      skippedFiles += 1;
      continue;
    }
    const destPath = path.join(dirs.mirrorDir, relPath);
    atomicCopyFile(pEntry.fullPath, destPath);
    copiedFiles.push(relPath);
  }

  const prunedFiles = [];
  const deletedFiles = [];
  const prunedSet = new Set();

  // P1-2: Explicit deletedRelPaths from hard-delete mutations (strict containment & only if absent from primary!)
  if (Array.isArray(deletedRelPaths) && deletedRelPaths.length > 0) {
    for (const rawRel of deletedRelPaths) {
      const norm = normalizeMirrorRelPath(rawRel);
      if (!norm || primaryFiles.has(norm) || prunedSet.has(norm)) continue;
      const res = safeUnlinkInsideMirror(dirs.mirrorDir, norm);
      if (res.removed) {
        prunedSet.add(norm);
        prunedFiles.push(norm);
        deletedFiles.push(norm);
      }
    }
  }

  // Optional full orphan pruning with path containment check
  if (pruneOrphans) {
    for (const [relPath] of mirrorFiles.entries()) {
      if (primaryFiles.has(relPath) || prunedSet.has(relPath)) continue;
      const res = safeUnlinkInsideMirror(dirs.mirrorDir, relPath);
      if (res.removed) {
        prunedSet.add(relPath);
        prunedFiles.push(relPath);
      }
    }
  }

  let sqliteSync = null;
  if (rebuildMirrorSqlite) {
    // P0-3: NEVER pass forceRebuild: true on ordinary sync (prevents unlinking live SQLite/WAL/SHM).
    // Incremental transactional sync cleanly updates/deletes cards and preserves subsystem/hlg_rationale!
    sqliteSync = syncKbToSqlite(dirs.mirrorDir, {
      forceRebuild: forceRebuild === true,
      refreshTopics: false,
    });
  }

  const parity = checkKbSsotParity({ primaryDir: dirs.primaryDir, mirrorDir: dirs.mirrorDir });

  return {
    ok: parity.inSync === true,
    skipped: false,
    primaryDir: dirs.primaryDir,
    mirrorDir: dirs.mirrorDir,
    copiedCount: copiedFiles.length,
    copiedFiles,
    skippedFiles,
    prunedFiles,
    deletedFiles,
    sqliteSync,
    inSync: parity.inSync,
    sqliteStatus: parity.sqliteStatus,
    remainingDiffs: parity.diffs.length,
  };
}

module.exports = {
  TRACKED_EXTS,
  getDefaultMirrorKbDir,
  resolveKbSsotDirs,
  checkKbSsotParity,
  syncPrimaryKbToMirror,
};
