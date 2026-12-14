'use strict';

/**
 * 派生 SQLite 索引层（基于 Node >= 22.13 原生 node:sqlite，零外部原生二进制依赖）
 *
 * 核心能力：
 * 1. 运行时探针 isNativeSqliteAvailable()：在 Node < 22.13 环境优雅降级，不崩溃；
 * 2. 自动创建完整关系表 + FTS5 全文检索表 + 向量缓存表；
 * 3. 基于文件 mtime + SHA-256 的增量对账（未改动文件零重解析，支持全量重建）；
 * 4. 自动刷新 topics/T-*.md 中 <!-- AUTO-GENERATED:START/END --> 区块并维护 dirty 状态；
 * 5. 提供 saveTopicConsensusSummary()、listTopics()、getCardTimeline()、checkStaleCognition()。
 */

const fs = require('node:fs');
const { renameSyncWithRetry } = require('../atomic-rename.cjs');
const edits = require('./kb-edits.cjs');
const { projectReviewEvent } = require('./kb-review.cjs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const { tokenizeForFts } = require('./kb-taxonomy.cjs');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { getLocalClockParts } = require('../equity-session-calendar.cjs');

function todayCnDate(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr;
}

function resolveAsOfCnDate(asOfDate, now = new Date()) {
  if (typeof asOfDate === 'string' && asOfDate.trim()) return asOfDate.trim();
  if (asOfDate instanceof Date || typeof asOfDate === 'number') return todayCnDate(asOfDate);
  return todayCnDate(now);
}

let _sqliteChecked = false;
let _sqliteMod = null;
let _sqliteProbeError = null;

function getNativeSqliteModule() {
  if (_sqliteChecked) return _sqliteMod;
  _sqliteChecked = true;
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      _sqliteMod = mod;
    } else {
      _sqliteProbeError = '本地全文索引内核不可用';
    }
  } catch (err) {
    _sqliteProbeError = err?.message || String(err);
  }
  return _sqliteMod;
}

function isNativeSqliteAvailable() {
  return Boolean(getNativeSqliteModule());
}

function getSqliteProbeInfo() {
  const available = isNativeSqliteAvailable();
  return {
    available,
    nodeVersion: process.version,
    error: available ? null : _sqliteProbeError || '本地全文索引引擎需要 Node >= 22.13',
  };
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS cards (
  id                   TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL,
  num                  INTEGER NOT NULL,
  sub_kind             TEXT NOT NULL,
  title                TEXT NOT NULL,
  status               TEXT NOT NULL,
  file_path            TEXT NOT NULL UNIQUE,
  file_sha256          TEXT NOT NULL,
  file_mtime_ms        INTEGER NOT NULL,
  event_date           TEXT,
  publish_date         TEXT,
  ingested_at          TEXT,
  updated_at           TEXT,
  valid_until          TEXT,
  next_check_date      TEXT,
  primary_grade        TEXT,
  evidence_grades_json TEXT,
  legacy_score         REAL,
  verification_tier    TEXT,
  independent_chains   INTEGER DEFAULT 0,
  enrichment_status    TEXT DEFAULT 'raw_migrated',
  core_summary         TEXT NOT NULL DEFAULT '',
  invalidation_text    TEXT NOT NULL DEFAULT '',
  extra_json           TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_cards_kind_status ON cards(kind, status);
CREATE INDEX IF NOT EXISTS idx_cards_valid_until ON cards(valid_until);
CREATE INDEX IF NOT EXISTS idx_cards_next_check ON cards(next_check_date);

CREATE TABLE IF NOT EXISTS card_tags (
  card_id  TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  axis     TEXT NOT NULL,
  tag      TEXT NOT NULL,
  PRIMARY KEY (card_id, axis, tag)
);
CREATE INDEX IF NOT EXISTS idx_card_tags_lookup ON card_tags(axis, tag);

CREATE TABLE IF NOT EXISTS card_entities (
  card_id      TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  entity_type  TEXT NOT NULL,
  entity_key   TEXT NOT NULL,
  entity_name  TEXT NOT NULL,
  role         TEXT DEFAULT 'mentioned',
  PRIMARY KEY (card_id, entity_type, entity_key)
);
CREATE INDEX IF NOT EXISTS idx_entities_key ON card_entities(entity_type, entity_key);

CREATE TABLE IF NOT EXISTS edges (
  source_id  TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  edge_type  TEXT NOT NULL,
  target_id  TEXT NOT NULL,
  note       TEXT DEFAULT '',
  PRIMARY KEY (source_id, edge_type, target_id)
);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id, edge_type);
CREATE INDEX IF NOT EXISTS idx_edges_type ON edges(edge_type);

CREATE TABLE IF NOT EXISTS review_events (
  event_id           TEXT PRIMARY KEY,
  date               TEXT NOT NULL,
  card_id            TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  ledger_ref         TEXT,
  evidence_chain_id  TEXT NOT NULL,
  regime             TEXT,
  verdict            TEXT NOT NULL,
  legacy_delta       REAL DEFAULT 0,
  legacy_score_after REAL,
  note               TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_review_card_date ON review_events(card_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_review_chain ON review_events(card_id, evidence_chain_id);

CREATE TABLE IF NOT EXISTS topics (
  id                   TEXT PRIMARY KEY,
  title                TEXT NOT NULL,
  chain_prefix         TEXT NOT NULL,
  status               TEXT NOT NULL,
  file_path            TEXT NOT NULL UNIQUE,
  file_sha256          TEXT NOT NULL,
  last_synthesized_at  TEXT,
  last_card_event_at   TEXT,
  consensus_summary    TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS topic_members (
  topic_id  TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  card_id   TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  PRIMARY KEY (topic_id, card_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  card_id UNINDEXED,
  title_tokens,
  body_tokens,
  entity_tokens,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS embeddings_cache (
  card_id      TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
  model_id     TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dims         INTEGER NOT NULL,
  vector_blob  BLOB NOT NULL,
  updated_at   TEXT NOT NULL
);

${require('./kb-projection.cjs').schema}
CREATE TABLE IF NOT EXISTS sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function pad3(n) {
  return String(Number(n)).padStart(3, '0');
}

function pad2(n) {
  return String(Number(n)).padStart(2, '0');
}

function toLegacyId(kbId, num) {
  const s = String(kbId || '');
  if (s.startsWith('CF:')) return String(Number(s.slice(3)) || num || 0);
  if (s.startsWith('M:') || s.startsWith('C:')) return pad3(Number(s.slice(2)) || num || 0);
  return num ? pad3(num) : s;
}

function normalizeKbCardId(rawId, fallbackKind = 'M') {
  const s = String(rawId || '').trim();
  if (!s) return '';
  const m = s.match(/^([MC])[-:](\d{1,3})$/i);
  if (m) return `${m[1].toUpperCase()}:${pad3(m[2])}`;
  const cf = s.match(/^CF[-:](\d{1,2})$/i);
  if (cf) return `CF:${pad2(cf[1])}`;
  if (/^\d{1,3}$/.test(s)) return `${fallbackKind}:${pad3(s)}`;
  return s;
}

const INDEXER_SCHEMA_VERSION = 'v2.5_claim_modality';
const WORKBENCH_ROOT_DIR = path.resolve(__dirname, '..', '..');

/**
 * Resolve authoritative kbDir so stray workbench-local `kb/` (without `kb.manifest.yaml`)
 * never silently creates/queries an empty `.index/knowledge.sqlite` when parent `../kb/` is authoritative.
 */
function resolveAuthoritativeKbDir(kbDir) {
  const resolved = path.resolve(String(kbDir || ''));
  if (!resolved) return resolved;
  if (fs.existsSync(path.join(resolved, 'kb.manifest.yaml'))) {
    return resolved;
  }
  const workbenchStrayKb = path.join(WORKBENCH_ROOT_DIR, 'kb');
  const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normStray = process.platform === 'win32' ? workbenchStrayKb.toLowerCase() : workbenchStrayKb;
  if (normResolved === normStray) {
    const parentKb = path.resolve(WORKBENCH_ROOT_DIR, '..', 'kb');
    if (fs.existsSync(path.join(parentKb, 'kb.manifest.yaml')) && fs.existsSync(path.join(parentKb, 'cards'))) {
      return parentKb;
    }
  }
  return resolved;
}

function openKbDatabaseAtPath(dbPath) {
  const sqliteMod = getNativeSqliteModule();
  if (!sqliteMod) {
    const err = new Error('当前运行环境不支持原生本地索引内核，已自动降级为内存检索模式。');
    err.code = 'SQLITE_UNAVAILABLE';
    throw err;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqliteMod.DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  return { db, dbPath };
}

function openKbDatabase(kbDir) {
  const resolvedKbDir = resolveAuthoritativeKbDir(kbDir);
  const indexDir = path.join(resolvedKbDir, '.index');
  fs.mkdirSync(indexDir, { recursive: true });
  const dbPath = path.join(indexDir, 'knowledge.sqlite');
  return openKbDatabaseAtPath(dbPath);
}

/**
 * Strictly read-only SQLite opener:
 * - Never creates `.index/` or an empty `knowledge.sqlite`;
 * - Never executes DDL (`SCHEMA_SQL`) or `PRAGMA journal_mode = WAL`;
 * - Returns `{ db: null, dbPath, exists: false }` when the index does not exist yet.
 */
function openKbDatabaseReadOnly(kbDir) {
  const resolvedKbDir = resolveAuthoritativeKbDir(kbDir);
  const dbPath = path.join(resolvedKbDir, '.index', 'knowledge.sqlite');
  const sqliteMod = getNativeSqliteModule();
  if (!sqliteMod) {
    return { db: null, dbPath, exists: false, sqliteAvailable: false };
  }
  try {
    if (!fs.existsSync(dbPath)) {
      return { db: null, dbPath, exists: false, sqliteAvailable: true };
    }
    const st = fs.statSync(dbPath);
    if (!st.isFile() || st.size === 0) {
      return { db: null, dbPath, exists: false, sqliteAvailable: true };
    }
    const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
    } catch {
      // ignore if read-only driver rejects pragma
    }
    return { db, dbPath, exists: true, sqliteAvailable: true };
  } catch {
    return { db: null, dbPath, exists: false, sqliteAvailable: true };
  }
}

// File contents, not system-specific mtimes, define the publication generation.
// Cache hashes only while inode, size, nanosecond ctime and mtime all agree.
const sourceHashes = new Map();
function sourceHash(file) {
  const st = fs.statSync(file,{bigint:true,throwIfNoEntry:false});
  if (!st) return 'missing';
  const key = [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join(':');
  const old = sourceHashes.get(file);
  if (old?.key === key) return old.hash;
  const hash = sha256(fs.readFileSync(file));
  if (sourceHashes.size > 10000) sourceHashes.clear();
  sourceHashes.set(file,{key,hash});
  return hash;
}
function sourceGeneration(kbDir) {
  const rows = [];
  for (const sub of ['cards/methodology','cards/cognition','cards/conflicts','topics']) {
    for (const file of listMdFiles(path.join(kbDir,sub))) {
      rows.push([sub + '/' + path.basename(file),sourceHash(file)]);
    }
  }
  rows.push(['events/review-log.jsonl',sourceHash(path.join(kbDir,'events','review-log.jsonl'))]);
  return sha256(JSON.stringify(rows.sort()));
}
function indexedGeneration(db) {
  const rows = db.prepare('SELECT file_path, file_sha256 FROM cards UNION ALL SELECT file_path, file_sha256 FROM topics')
    .all().map(r=>[r.file_path,r.file_sha256]);
  rows.push(['events/review-log.jsonl',db.prepare("SELECT value FROM sync_meta WHERE key='review_log_sha256'").get()?.value || 'missing']);
  return sha256(JSON.stringify(rows.sort()));
}
function publishGeneration(db,kbDir) {
  const generation = indexedGeneration(db);
  if (generation !== sourceGeneration(kbDir)) throw new Error('索引生成期间原件发生变化，请重新同步。');
  db.prepare("INSERT OR REPLACE INTO sync_meta (key,value) VALUES ('source_generation',?)").run(generation);
}
const verifiedIndexes = new Map();
function verifyIndexProjection(db, file, generation) {
  const signature = [file,file + '-wal'].map(name=>{
    const st = fs.statSync(name,{bigint:true,throwIfNoEntry:false});
    return st ? [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join(':') : '-';
  }).join('/') + '/' + generation;
  if (verifiedIndexes.get(file) === signature) return true;
  const valid = generation === indexedGeneration(db) && require('./kb-projection.cjs').complete(db) &&
    !db.prepare('SELECT id FROM cards EXCEPT SELECT card_id FROM cards_fts LIMIT 1').get() &&
    !db.prepare('SELECT card_id FROM cards_fts EXCEPT SELECT id FROM cards LIMIT 1').get();
  if (valid) {
    if (verifiedIndexes.size > 100) verifiedIndexes.clear();
    verifiedIndexes.set(file,signature);
  }
  return valid;
}
function openReadyKbDatabaseReadOnly(kbDir) {
  const dir = resolveAuthoritativeKbDir(kbDir);
  const ro = openKbDatabaseReadOnly(dir);
  if (!ro.db) return {...ro,ready:false,reason:'index_missing'};
  let reason = 'index_not_ready';
  try {
    const db = ro.db;
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM sync_meta').all().map(r=>[r.key,r.value]));
    if (meta.indexer_schema_version !== INDEXER_SCHEMA_VERSION) reason = 'index_schema_mismatch';
    else if (!meta.source_generation || meta.source_generation !== sourceGeneration(dir)) reason = 'index_stale';
    else if (!verifyIndexProjection(db,ro.dbPath,meta.source_generation)) reason = 'index_incomplete';
    else return {...ro,ready:true,generation:meta.source_generation};
  } catch { reason = 'index_unreadable'; }
  try { ro.db.close(); } catch {}
  return {...ro,db:null,ready:false,reason};
}

function computeFileMtimeSizeSig(filePath) {
  try {
    if (!fs.existsSync(filePath)) return 'missing';
    const st = fs.statSync(filePath);
    return [Math.floor(st.mtimeMs),st.size,sourceHash(filePath)].join(':');
  } catch {
    return 'missing';
  }
}

function computeTopicsDirSignature(kbDir) {
  const topicFiles = listMdFiles(path.join(kbDir, 'topics'));
  if (topicFiles.length === 0) return { topicFiles, sig: 'empty' };
  const parts = [];
  for (const tf of topicFiles) {
    try {
      const st = fs.statSync(tf);
      parts.push([path.basename(tf),Math.floor(st.mtimeMs),st.size,sourceHash(tf)].join(':'));
    } catch {
      parts.push(`${path.basename(tf)}:missing`);
    }
  }
  return { topicFiles, sig: parts.join('|') };
}

function extractBodySection(body, headingRegex) {
  const lines = String(body || '').split(/\r?\n/);
  let capture = false;
  const out = [];
  for (const line of lines) {
    if (/^## /.test(line)) {
      if (capture) break;
      if (headingRegex.test(line)) {
        capture = true;
        continue;
      }
    } else if (capture) {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}

function extractTopicConsensusText(body) {
  const raw = String(body || '');
  const markerIdx = raw.indexOf('<!-- AUTO-GENERATED:START -->');
  const above = (markerIdx >= 0 ? raw.slice(0, markerIdx) : raw).trim();
  const sec = extractBodySection(above, /^## 一、/);
  return sec || above;
}

function listMdFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(dir, f));
}

function readReviewLogJsonl(kbDir) {
  const reviewLogPath = path.join(kbDir, 'events', 'review-log.jsonl');
  if (!fs.existsSync(reviewLogPath)) return [];
  const raw = fs.readFileSync(reviewLogPath, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(projectReviewEvent(JSON.parse(t)));
    } catch {
      // skip malformed line
    }
  }
  return out;
}

/**
 * 增量对账同步（mtime + SHA-256，支持 forceRebuild；零变动时纯只读短路零写事务）
 */
function syncKbToSqlite(kbDirInput, { forceRebuild = false, refreshTopics = true, readOnly = false, now = new Date() } = {}) {
  const t0 = Date.now();
  const kbDir = resolveAuthoritativeKbDir(kbDirInput);
  if (!isNativeSqliteAvailable()) {
    const mFiles = listMdFiles(path.join(kbDir, 'cards', 'methodology'));
    const cFiles = listMdFiles(path.join(kbDir, 'cards', 'cognition'));
    const cfFiles = listMdFiles(path.join(kbDir, 'cards', 'conflicts'));
    const tFiles = listMdFiles(path.join(kbDir, 'topics'));
    const revEvents = readReviewLogJsonl(kbDir);
    return {
      ok: true,
      sqliteAvailable: false,
      fallbackMode: 'memory',
      elapsedMs: Date.now() - t0,
      dbPath: path.join(kbDir, '.index', 'knowledge.sqlite'),
      insertedOrUpdated: 0,
      skippedUnchanged: mFiles.length + cFiles.length + cfFiles.length,
      removedCount: 0,
      reviewEventsSynced: revEvents.length,
      totals: {
        byKind: {
          methodology: mFiles.length,
          cognition: cFiles.length,
          conflict: cfFiles.length,
        },
        edges: 0,
        tags: 0,
        entities: 0,
        reviewEvents: revEvents.length,
        topics: tFiles.length,
      },
    };
  }

  const dbPath = path.join(kbDir, '.index', 'knowledge.sqlite');

  // Guard: never create a stray empty knowledge.sqlite in a directory that is not a valid KB v2 root
  if (!forceRebuild && !fs.existsSync(dbPath) && !fs.existsSync(path.join(kbDir, 'kb.manifest.yaml')) && !fs.existsSync(path.join(kbDir, 'cards')) && !fs.existsSync(path.join(kbDir, 'topics'))) {
    return {
      ok: true,
      sqliteAvailable: false,
      skippedSync: true,
      wroteDb: false,
      reason: 'not_a_kb_root',
      elapsedMs: Date.now() - t0,
      dbPath,
      insertedOrUpdated: 0,
      skippedUnchanged: 0,
      removedCount: 0,
      reviewEventsSynced: 0,
      totals: { byKind: {}, edges: 0, tags: 0, entities: 0, reviewEvents: 0, topics: 0 },
    };
  }

  const cardSources = [
    { kind: 'methodology', dir: path.join(kbDir, 'cards', 'methodology') },
    { kind: 'cognition', dir: path.join(kbDir, 'cards', 'cognition') },
    { kind: 'conflict', dir: path.join(kbDir, 'cards', 'conflicts') },
  ];
  const reviewLogPath = path.join(kbDir, 'events', 'review-log.jsonl');
  const reviewLogMtimeSize = computeFileMtimeSizeSig(reviewLogPath);
  const { topicFiles, sig: topicsSig } = computeTopicsDirSignature(kbDir);

  let repairIncompleteFts = false;
  // Zero-write read-only fast-path check before touching SQLite write locks or WAL
  if (!forceRebuild && fs.existsSync(dbPath)) {
    const ro = openReadyKbDatabaseReadOnly(kbDir);
    repairIncompleteFts = ro.reason === 'index_incomplete';
    if (ro.db) {
      try {
        const schemaVerRow = ro.db.prepare("SELECT value FROM sync_meta WHERE key = 'indexer_schema_version'").get();
        const revSigRow = ro.db.prepare("SELECT value FROM sync_meta WHERE key = 'review_log_mtime_size'").get();
        const topicSigRow = ro.db.prepare("SELECT value FROM sync_meta WHERE key = 'topics_mtime_sig'").get();
        const schemaOk = Boolean(schemaVerRow && schemaVerRow.value === INDEXER_SCHEMA_VERSION);
        const reviewUnchanged = Boolean(revSigRow && revSigRow.value === reviewLogMtimeSize);
        const topicsUnchanged = Boolean(topicSigRow && topicSigRow.value === topicsSig);

        if (readOnly || (schemaOk && reviewUnchanged && topicsUnchanged)) {
          let cardsUnchanged = true;
          let cardCount = 0;
          if (!readOnly) {
            const existingRows = ro.db.prepare('SELECT file_path, file_mtime_ms FROM cards').all();
            const existingMap = new Map();
            for (const r of existingRows) existingMap.set(r.file_path, r.file_mtime_ms);
            for (const src of cardSources) {
              for (const absPath of listMdFiles(src.dir)) {
                cardCount++;
                const relPath = path.relative(kbDir, absPath).replace(/\\/g, '/');
                const prevMtime = existingMap.get(relPath);
                if (prevMtime === undefined) {
                  cardsUnchanged = false;
                  break;
                }
                const st = fs.statSync(absPath);
                if (Math.floor(st.mtimeMs) !== prevMtime) {
                  cardsUnchanged = false;
                  break;
                }
              }
              if (!cardsUnchanged) break;
            }
            if (cardsUnchanged && cardCount !== existingMap.size) {
              cardsUnchanged = false;
            }
          }

          if (readOnly || cardsUnchanged) {
            const totalCards = ro.db.prepare('SELECT kind, COUNT(*) AS cnt FROM cards GROUP BY kind').all();
            const totalEdges = ro.db.prepare('SELECT COUNT(*) AS cnt FROM edges').get().cnt;
            const totalTags = ro.db.prepare('SELECT COUNT(*) AS cnt FROM card_tags').get().cnt;
            const totalEntities = ro.db.prepare('SELECT COUNT(*) AS cnt FROM card_entities').get().cnt;
            const totalReviewEvents = ro.db.prepare('SELECT COUNT(*) AS cnt FROM review_events').get().cnt;
            const totalTopics = ro.db.prepare('SELECT COUNT(*) AS cnt FROM topics').get().cnt;
            return {
              ok: true,
              sqliteAvailable: true,
              skippedSync: true,
              readOnlyChecked: true,
              wroteDb: false,
              rebuildMode: 'incremental',
              elapsedMs: Date.now() - t0,
              dbPath,
              insertedOrUpdated: 0,
              skippedUnchanged: readOnly ? totalCards.reduce((acc, r) => acc + Number(r.cnt || 0), 0) : cardCount,
              removedCount: 0,
              reviewEventsSynced: 0,
              totals: {
                byKind: Object.fromEntries(totalCards.map((r) => [r.kind, r.cnt])),
                edges: totalEdges,
                tags: totalTags,
                entities: totalEntities,
                reviewEvents: totalReviewEvents,
                topics: totalTopics,
              },
            };
          }
        }
      } catch {
        if (readOnly) {
          return {
            ok: true,
            sqliteAvailable: false,
            skippedSync: true,
            readOnlyChecked: true,
            wroteDb: false,
            elapsedMs: Date.now() - t0,
            dbPath,
            insertedOrUpdated: 0,
            skippedUnchanged: 0,
            removedCount: 0,
            reviewEventsSynced: 0,
            totals: { byKind: {}, edges: 0, tags: 0, entities: 0, reviewEvents: 0, topics: 0 },
          };
        }
        // Fall through to full RW sync if schema/table missing or corrupt
      } finally {
        try { ro.db.close(); } catch { /* ignore */ }
      }
    }
  }

  if (readOnly) {
    return {
      ok: true,
      sqliteAvailable: false,
      skippedSync: true,
      readOnlyChecked: true,
      wroteDb: false,
      elapsedMs: Date.now() - t0,
      dbPath,
      insertedOrUpdated: 0,
      skippedUnchanged: 0,
      removedCount: 0,
      reviewEventsSynced: 0,
      totals: { byKind: {}, edges: 0, tags: 0, entities: 0, reviewEvents: 0, topics: 0 },
    };
  }

  const useStagingRebuild = Boolean(forceRebuild && fs.existsSync(dbPath));
  const stagingDbPath = useStagingRebuild
    ? path.join(kbDir, '.index', `.knowledge.sqlite.rebuild-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`)
    : dbPath;

  const cleanupStagingFiles = () => {
    if (!useStagingRebuild) return;
    for (const p of [stagingDbPath, `${stagingDbPath}-wal`, `${stagingDbPath}-shm`]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
  };

  const { db } = openKbDatabaseAtPath(stagingDbPath);

  const schemaVerRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'indexer_schema_version'").get();
  const needsSchemaBackfill = repairIncompleteFts || !schemaVerRow || schemaVerRow.value !== INDEXER_SCHEMA_VERSION;
  const prevReviewSigRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'review_log_mtime_size'").get();
  const prevTopicsSigRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'topics_mtime_sig'").get();

  const existingFiles = new Map();
  for (const row of db.prepare('SELECT id, file_path, file_sha256, file_mtime_ms FROM cards').all()) {
    existingFiles.set(row.file_path, row);
  }

  const seenPaths = new Set();
  let insertedOrUpdated = 0;
  let skippedUnchanged = 0;
  let removedCount = 0;

  const upsertCardStmt = db.prepare(`
    INSERT INTO cards (
      id, kind, num, sub_kind, title, status, file_path, file_sha256, file_mtime_ms,
      event_date, publish_date, ingested_at, updated_at, valid_until, next_check_date,
      primary_grade, evidence_grades_json, legacy_score, verification_tier,
      independent_chains, enrichment_status, core_summary, invalidation_text, extra_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      kind=excluded.kind, num=excluded.num, sub_kind=excluded.sub_kind, title=excluded.title,
      status=excluded.status, file_path=excluded.file_path, file_sha256=excluded.file_sha256,
      file_mtime_ms=excluded.file_mtime_ms, event_date=excluded.event_date, publish_date=excluded.publish_date,
      ingested_at=excluded.ingested_at, updated_at=excluded.updated_at, valid_until=excluded.valid_until,
      next_check_date=excluded.next_check_date, primary_grade=excluded.primary_grade,
      evidence_grades_json=excluded.evidence_grades_json, legacy_score=excluded.legacy_score,
      verification_tier=excluded.verification_tier, independent_chains=excluded.independent_chains,
      enrichment_status=excluded.enrichment_status, core_summary=excluded.core_summary,
      invalidation_text=excluded.invalidation_text, extra_json=excluded.extra_json
  `);

  const delTagsStmt = db.prepare('DELETE FROM card_tags WHERE card_id = ?');
  const insTagStmt = db.prepare('INSERT OR IGNORE INTO card_tags (card_id, axis, tag) VALUES (?, ?, ?)');
  const delEntitiesStmt = db.prepare('DELETE FROM card_entities WHERE card_id = ?');
  const insEntityStmt = db.prepare('INSERT OR IGNORE INTO card_entities (card_id, entity_type, entity_key, entity_name, role) VALUES (?, ?, ?, ?, ?)');
  const delEdgesStmt = db.prepare('DELETE FROM edges WHERE source_id = ?');
  const insEdgeStmt = db.prepare('INSERT OR IGNORE INTO edges (source_id, edge_type, target_id, note) VALUES (?, ?, ?, ?)');
  const delFtsStmt = db.prepare('DELETE FROM cards_fts WHERE card_id = ?');
  const insFtsStmt = db.prepare('INSERT INTO cards_fts (card_id, title_tokens, body_tokens, entity_tokens) VALUES (?, ?, ?, ?)');

  let inTx = false;
  try {
    db.exec('BEGIN');
    inTx = true;
    if (repairIncompleteFts) db.exec('DELETE FROM cards_fts');
    const claimProjection = require('./kb-projection.cjs').projection(db);
    if (needsSchemaBackfill) db.exec('DELETE FROM claim_versions; DELETE FROM source_versions');

    for (const src of cardSources) {
      for (const absPath of listMdFiles(src.dir)) {
        const relPath = path.relative(kbDir, absPath).replace(/\\/g, '/');
        seenPaths.add(relPath);
        const stat = fs.statSync(absPath);
        const mtimeMs = Math.floor(stat.mtimeMs);
        const prev = existingFiles.get(relPath);

        const buf = fs.readFileSync(absPath);
        const hash = sha256(buf);
        if (!needsSchemaBackfill && prev && prev.file_sha256 === hash) {
          if (mtimeMs !== prev.file_mtime_ms) db.prepare('UPDATE cards SET file_mtime_ms = ? WHERE id = ?').run(mtimeMs, prev.id);
          skippedUnchanged++;
          continue;
        }

        const { frontmatter: fm, body } = parseFrontmatter(buf.toString('utf8'));
        const id = String(fm.id || path.basename(absPath, '.md'));
        const num = Number(fm.num || 0);
        const subKind = String(fm.card_kind || fm.claim_type || src.kind);
        const title = String(fm.title || '');
        const status = String(fm.status || 'active');

        let coreSummary = '';
        let invalidationText = '';
        if (src.kind === 'methodology') {
          coreSummary = extractBodySection(body, /^## 核心论断/);
          invalidationText = extractBodySection(body, /^## 失效信号/);
        } else if (src.kind === 'cognition') {
          coreSummary = extractBodySection(body, /^## (?:事实与要点|客观事实)/);
          invalidationText = extractBodySection(body, /^## 失效与更新条件/);
        } else {
          coreSummary = extractBodySection(body, /^## 冲突点/);
          invalidationText = conflictDecision(body);
        }

        const primaryGrade = fm.primary_grade || null;
        const evidenceGradesJson = Array.isArray(fm.evidence_grades) ? JSON.stringify(fm.evidence_grades) : null;
        const legacyScore =
          fm.legacy_credibility && typeof fm.legacy_credibility.score === 'number'
            ? fm.legacy_credibility.score
            : null;
        const verificationTier = fm.epistemic?.verification_tier || null;
        const independentChains = Number(fm.epistemic?.independent_chains || 0);
        const enrichmentStatus = fm.legacy_meta?.enrichment_status || 'raw_migrated';

        const extraObj = {
          legacy_credibility: fm.legacy_credibility || null,
          epistemic: fm.epistemic || null,
          sources_raw: fm.sources_raw || null,
          confidence_raw: fm.confidence_raw || null,
          legacy_grade: fm.legacy_grade || null,
          topics: fm.topics || [],
          legacy_meta: fm.legacy_meta || {},
          parameters: fm.parameters || null,
          claims: fm.claims || null,
          subsystem: fm.subsystem || null,
          secondary_subsystems: Array.isArray(fm.secondary_subsystems) ? fm.secondary_subsystems : [],
          market_regime: fm.market_regime ?? null,
          timeframe: fm.timeframe || null,
          a_share_adaptation: fm.a_share_adaptation || null,
          playbook_refs: Array.isArray(fm.playbook_refs) ? fm.playbook_refs : [],
          hlg_rationale: fm.hlg_rationale || null,
          hlg_meta: fm.hlg_meta || null,
        };

        upsertCardStmt.run(
          id,
          src.kind,
          num,
          subKind,
          title,
          status,
          relPath,
          hash,
          mtimeMs,
          fm.event_date || fm.created_at || null,
          fm.publish_date || fm.created_at || null,
          fm.ingested_at || fm.created_at || null,
          fm.updated_at || fm.created_at || null,
          fm.valid_until || null,
          fm.next_check_date || null,
          primaryGrade,
          evidenceGradesJson,
          legacyScore,
          verificationTier,
          independentChains,
          enrichmentStatus,
          coreSummary,
          invalidationText,
          JSON.stringify(extraObj)
        );

        delTagsStmt.run(id);
        const tagAxes = [
          ['domain', fm.domains],
          ['regime', fm.regimes],
          ['horizon', fm.horizons],
          ['asset_class', fm.asset_classes],
          ['chain_node', fm.chain_nodes],
        ];
        for (const [axis, arr] of tagAxes) {
          if (!Array.isArray(arr)) continue;
          for (const tag of arr) insTagStmt.run(id, axis, String(tag));
        }
        if (fm.subsystem) {
          insTagStmt.run(id, 'subsystem', String(fm.subsystem));
        }
        if (Array.isArray(fm.secondary_subsystems)) {
          for (const secSub of fm.secondary_subsystems) {
            if (secSub) insTagStmt.run(id, 'secondary_subsystem', String(secSub));
          }
        }

        delEntitiesStmt.run(id);
        const entityTokensList = [];
        if (Array.isArray(fm.tickers)) {
          for (const tk of fm.tickers) {
            if (!tk || !tk.code) continue;
            insEntityStmt.run(id, 'ticker', String(tk.code).toUpperCase(), String(tk.name || tk.code), String(tk.role || 'mentioned'));
            entityTokensList.push(String(tk.code), String(tk.name || ''));
          }
        }

        delEdgesStmt.run(id);
        if (Array.isArray(fm.relations)) {
          for (const rel of fm.relations) {
            if (!rel || !rel.type || !rel.target) continue;
            insEdgeStmt.run(id, String(rel.type), String(rel.target), String(rel.note || ''));
          }
        }

        delFtsStmt.run(id);
        const idAlias = id.replace(/[:\-]/g, '');
        insFtsStmt.run(
          id,
          tokenizeForFts(`${id} ${idAlias} ${toLegacyId(id, num)} ${title}`),
          tokenizeForFts(body),
          tokenizeForFts(entityTokensList.join(' '))
        );

        claimProjection.replace(id,buf.toString('utf8'));
        insertedOrUpdated++;
      }
    }

    for (const [oldPath, row] of existingFiles.entries()) {
      if (!seenPaths.has(oldPath)) {
        delFtsStmt.run(row.id);
        claimProjection.remove(row.id);
        db.prepare('DELETE FROM cards WHERE id = ?').run(row.id);
        removedCount++;
      }
    }

    const validCardIds = new Set(db.prepare('SELECT id FROM cards').all().map((r) => r.id));

    // 同步 events/review-log.jsonl（mtime+size 短路，避免未改动时重复读取并哈希 1.47 MB 文件）
    let reviewEventsSynced = 0;
    const reviewNeedsCheck =
      needsSchemaBackfill ||
      forceRebuild ||
      !prevReviewSigRow ||
      prevReviewSigRow.value !== reviewLogMtimeSize;
    if (reviewNeedsCheck) {
      if (fs.existsSync(reviewLogPath)) {
        const rBuf = fs.readFileSync(reviewLogPath);
        const rHash = sha256(rBuf);
        const prevHashRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'review_log_sha256'").get();
        if (needsSchemaBackfill || forceRebuild || !prevHashRow || prevHashRow.value !== rHash) {
          db.exec('DELETE FROM review_events');
          const insEv = db.prepare(`
            INSERT OR REPLACE INTO review_events (
              event_id, date, card_id, ledger_ref, evidence_chain_id,
              regime, verdict, legacy_delta, legacy_score_after, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          const lines = rBuf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
          for (const line of lines) {
            let ev = null;
            try {
              ev = projectReviewEvent(JSON.parse(line));
            } catch {
              continue;
            }
            if (!ev || !ev.event_id || !validCardIds.has(ev.card_id)) continue;
            insEv.run(
              ev.event_id,
              ev.date || '',
              ev.card_id,
              ev.ledger_ref || '',
              ev.evidence_chain_id || '',
              ev.regime || '',
              ev.verdict || 'hold_boundary',
              Number(ev.legacy_delta || 0),
              ev.legacy_score_after ?? null,
              ev.note || ''
            );
            reviewEventsSynced++;
          }
          // S4-06: cards.independent_chains 严格以卡片 Frontmatter epistemic.independent_chains 为唯一真源，不再基于 review_events 覆写
          db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('review_log_sha256', ?)").run(rHash);
        }
      } else {
        db.exec('DELETE FROM review_events');
        db.prepare("DELETE FROM sync_meta WHERE key = 'review_log_sha256'").run();
      }
      db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('review_log_mtime_size', ?)").run(reviewLogMtimeSize);
    }

    // 同步 topics/T-*.md 与 topic_members（仅在 topics 或卡片有变化时更新，避免无条件 DELETE FROM topic_members）
    const topicsNeedSync =
      needsSchemaBackfill ||
      forceRebuild ||
      insertedOrUpdated > 0 ||
      removedCount > 0 ||
      !prevTopicsSigRow ||
      prevTopicsSigRow.value !== topicsSig;

    const topicInfoList = [];
    let topicCountFinal = topicFiles.length;
    if (topicsNeedSync) {
      db.exec('DELETE FROM topic_members');
      const upsertTopicStmt = db.prepare(`
        INSERT INTO topics (id, title, chain_prefix, status, file_path, file_sha256, last_synthesized_at, last_card_event_at, consensus_summary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, chain_prefix=excluded.chain_prefix, status=excluded.status,
          file_path=excluded.file_path, file_sha256=excluded.file_sha256,
          last_synthesized_at=excluded.last_synthesized_at, last_card_event_at=excluded.last_card_event_at,
          consensus_summary=excluded.consensus_summary
      `);
      const insMemberStmt = db.prepare('INSERT OR IGNORE INTO topic_members (topic_id, card_id) VALUES (?, ?)');

      const seenTopicIds = new Set();
      for (const tf of topicFiles) {
        const buf = fs.readFileSync(tf);
        const { frontmatter: fm, body } = parseFrontmatter(buf.toString('utf8'));
        const tid = String(fm.id || path.basename(tf, '.md'));
        const consensus = extractTopicConsensusText(body);
        seenTopicIds.add(tid);
        upsertTopicStmt.run(
          tid,
          String(fm.title || tid),
          String(fm.chain_prefix || ''),
          String(fm.status || 'dirty'),
          path.relative(kbDir, tf).replace(/\\/g, '/'),
          sha256(buf),
          fm.last_synthesized_at || null,
          fm.last_card_event_at || null,
          consensus
        );
        topicInfoList.push({ id: tid, absPath: tf, topicKind: String(fm.topic_kind || 'industry') });
      }
      for (const row of db.prepare('SELECT id FROM topics').all()) {
        if (!seenTopicIds.has(row.id)) {
          db.prepare('DELETE FROM topics WHERE id = ?').run(row.id);
        }
      }

      const cogCards = db.prepare("SELECT id, extra_json FROM cards WHERE kind = 'cognition'").all();
      for (const c of cogCards) {
        let parsedExtra = {};
        try {
          parsedExtra = JSON.parse(c.extra_json || '{}');
        } catch {
          // ignore
        }
        for (const tid of parsedExtra.topics || []) {
          if (seenTopicIds.has(tid)) insMemberStmt.run(tid, c.id);
        }
      }
      topicCountFinal = topicInfoList.length;
      db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('topics_mtime_sig', ?)").run(topicsSig);
    } else {
      topicCountFinal = db.prepare('SELECT COUNT(*) AS cnt FROM topics').get().cnt;
    }

    db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('indexer_schema_version', ?)").run(INDEXER_SCHEMA_VERSION);
    db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('last_sync_at', ?)").run(new Date().toISOString());
    publishGeneration(db,kbDir);
    db.exec('COMMIT');
    inTx = false;

    const shouldRefreshTopics =
      refreshTopics && topicInfoList.length > 0 && (insertedOrUpdated > 0 || removedCount > 0 || forceRebuild);

    // S4-06: T-*.md 写盘移出核心 SQLite 写事务，增量模式直接以独立原子写+短事务完成；staging 重建延后至切换成功后再写盘
    if (shouldRefreshTopics && !useStagingRebuild) {
      refreshTopicAutoSections(db, kbDir, topicInfoList, { markDirtyOnChange: !forceRebuild, now });
    }

    const totalCards = db.prepare('SELECT kind, COUNT(*) AS cnt FROM cards GROUP BY kind').all();
    const totalEdges = db.prepare('SELECT COUNT(*) AS cnt FROM edges').get().cnt;
    const totalTags = db.prepare('SELECT COUNT(*) AS cnt FROM card_tags').get().cnt;
    const totalEntities = db.prepare('SELECT COUNT(*) AS cnt FROM card_entities').get().cnt;
    const totalReviewEvents = db.prepare('SELECT COUNT(*) AS cnt FROM review_events').get().cnt;

    // Checkpoint cleanly after write so read-only readers see fresh state immediately
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // non-fatal if another reader holds snapshot
    }

    if (useStagingRebuild) {
      db.exec('PRAGMA journal_mode = DELETE');
    }
    db.close();

    if (useStagingRebuild) {
      // Acquire exclusive write lock on live DB and switch off WAL cleanly before atomic swap (fails closed if busy/locked)
      const sqliteMod = getNativeSqliteModule();
      let liveDb = null;
      let switchedLiveToDelete = false;
      let swappedOk = false;
      try {
        try {
          liveDb = new sqliteMod.DatabaseSync(dbPath);
          liveDb.exec('PRAGMA busy_timeout = 5000');
          liveDb.exec('BEGIN IMMEDIATE');
          liveDb.exec('COMMIT');
          liveDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          liveDb.exec('PRAGMA journal_mode = DELETE');
          switchedLiveToDelete = true;
          liveDb.close();
          liveDb = null;
        } catch (probeErr) {
          if (liveDb) {
            try { liveDb.close(); } catch {}
            liveDb = null;
          }
          const msg = String(probeErr?.message || '');
          const isCorrupt = /not a database|malformed/i.test(msg);
          if (!isCorrupt) throw probeErr;
          // Corrupted derived SQLite file cannot enter a transaction; clean sidecars before atomic swap
          for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
            if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
          }
        }
        // Only retry the atomic swap. A reopened live database can have new
        // journal contents even when the main file's timestamps are unchanged.
        renameSyncWithRetry(stagingDbPath, dbPath, () => {
          if (['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(dbPath + suffix))) {
            throw Object.assign(new Error('索引等待切换时出现 SQLite 日志，需重新检查当前索引。'),
              {code:'TARGET_CHANGED_DURING_RETRY', statusCode:409});
          }
        });
        swappedOk = true;
        // Re-enable WAL mode on swapped database cleanly
        const swapped = openKbDatabaseAtPath(dbPath);
        swapped.db.close();
      } catch (swapErr) {
        if (liveDb) {
          try { liveDb.close(); } catch {}
          liveDb = null;
        }
        // A different writer may now own the path. Do not reopen it to change journal mode.
        if (swapErr.code === 'TARGET_CHANGED_DURING_RETRY') throw swapErr;
        // If renameSync failed on Windows after switching liveDb to DELETE, restore WAL mode on liveDb
        if (switchedLiveToDelete && !swappedOk && fs.existsSync(dbPath)) {
          let restoreDb = null;
          try {
            restoreDb = new sqliteMod.DatabaseSync(dbPath);
            restoreDb.exec('PRAGMA busy_timeout = 5000');
            restoreDb.exec('PRAGMA journal_mode = WAL');
          } catch {
            // best-effort WAL restoration
          } finally {
            if (restoreDb) {
              try { restoreDb.close(); } catch {}
            }
          }
        }
        cleanupStagingFiles();
        throw new Error(`知识库临时索引重建切换已安全中止（现有索引未受影响）：${swapErr.message}`);
      } finally {
        cleanupStagingFiles();
      }

      if (shouldRefreshTopics) {
        const postSwap = openKbDatabaseAtPath(dbPath);
        try {
          refreshTopicAutoSections(postSwap.db, kbDir, topicInfoList, { markDirtyOnChange: !forceRebuild, now });
          try {
            postSwap.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          } catch {
            // non-fatal
          }
        } finally {
          postSwap.db.close();
        }
      }
    }

    return {
      ok: true,
      sqliteAvailable: true,
      skippedSync: false,
      wroteDb: true,
      rebuildMode: useStagingRebuild ? 'staging_swap' : 'incremental',
      elapsedMs: Date.now() - t0,
      dbPath,
      insertedOrUpdated,
      skippedUnchanged,
      removedCount,
      reviewEventsSynced,
      totals: {
        byKind: Object.fromEntries(totalCards.map((r) => [r.kind, r.cnt])),
        edges: totalEdges,
        tags: totalTags,
        entities: totalEntities,
        reviewEvents: totalReviewEvents,
        topics: topicCountFinal,
      },
    };
  } catch (err) {
    if (inTx) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
    try {
      db.close();
    } catch {
      // ignore
    }
    cleanupStagingFiles();
    throw err;
  }
}

/**
 * 刷新所有活视图 topics/T-*.md 中的 <!-- AUTO-GENERATED:START/END --> 区块
 * S4-06：严格分离三阶段（只读计算 -> 事务外原子落盘 -> 独立短事务更新 topics 与 sync_meta）
 */
function conflictDecision(body) {
  const amendments = extractBodySection(body, /^## 增订记录/);
  const original = extractBodySection(body, /^## 折中思路/);
  return amendments ? ['增订记录', amendments, '原折中思路与判别变量', original].join('\n') : original;
}

function topicDisputesStmt(db) {
  return db.prepare([
    'WITH related AS (SELECT card_id FROM topic_members WHERE topic_id = ?),',
    'opposite AS (SELECT e.target_id AS id FROM edges e JOIN related r ON r.card_id=e.source_id',
    " WHERE e.edge_type='conflicts_with' UNION SELECT e.source_id FROM edges e",
    " JOIN related r ON r.card_id=e.target_id WHERE e.edge_type='conflicts_with')",
    'SELECT c.id,c.id AS target_id,c.title,c.kind,c.num,c.invalidation_text AS currentDecision,c.file_sha256',
    'FROM opposite JOIN cards c ON c.id=opposite.id ORDER BY c.id',
  ].join(' '));
}

function refreshTopicAutoSections(db, kbDir, topicInfoList, { markDirtyOnChange = true, now = new Date() } = {}) {
  const getMembersStmt = db.prepare(`
    SELECT c.id, c.num, c.title, c.file_sha256, c.status, c.primary_grade, c.sub_kind, c.ingested_at, c.updated_at, c.valid_until
    FROM topic_members tm
    JOIN cards c ON c.id = tm.card_id
    WHERE tm.topic_id = ?
    ORDER BY c.updated_at DESC, c.num DESC
  `);
  const getLinkedMethodsStmt = db.prepare(`
    SELECT DISTINCT e.target_id, m.title, m.legacy_score, m.status
    FROM topic_members tm
    JOIN edges e ON e.source_id = tm.card_id AND e.edge_type = 'uses_method'
    LEFT JOIN cards m ON m.id = e.target_id
    WHERE tm.topic_id = ?
    ORDER BY e.target_id
  `);
  const getDisputes = topicDisputesStmt(db);

  const today = todayCnDate(now);
  const pendingWrites = [];

  for (const t of topicInfoList) {
    if (t.topicKind === 'meta_router') continue;
    const members = getMembersStmt.all(t.id);
    const active = members.filter((m) => m.status === 'active');
    const inactive = members.filter((m) => m.status !== 'active');
    const methods = getLinkedMethodsStmt.all(t.id);
    const disputes = getDisputes.all(t.id);
    const conflicts = disputes.filter(r => r.kind === 'conflict');
    const disagreements = disputes.filter(r => r.kind !== 'conflict');
    const memberVersion = sha256(JSON.stringify([...members,...disputes].map(m => [m.id,m.file_sha256]).sort()));

    const lines = [
      '<!-- AUTO-GENERATED:START -->',
      `## 二、活跃认知卡注册表（共 ${active.length} 张，自动同步）`,
      '',
      '| 卡号 | 更新日期 | 证据 | 类型 | 到期巡检 | 标题摘要 |',
      '| :--- | :--- | :---: | :---: | :--- | :--- |',
    ];
    for (const c of active) {
      const numStr = pad3(c.num);
      lines.push(
        `| [${c.id}](../cards/cognition/C-${numStr}.md) | ${c.updated_at || c.ingested_at || '-'} | ${c.primary_grade || '-'} | ${c.sub_kind} | ${c.valid_until || '-'} | ${c.title.replace(/\|/g, '\\|')} |`
      );
    }

    lines.push('', `## 三、已替代 / 部分证伪 / 归档卡（共 ${inactive.length} 张，自动同步）`, '');
    if (inactive.length === 0) {
      lines.push('- （当前无非活跃卡）');
    } else {
      for (const c of inactive) {
        const numStr = pad3(c.num);
        lines.push(`- [${c.id}](../cards/cognition/C-${numStr}.md) \`${c.status}\`：${c.title}`);
      }
    }

    lines.push('', '## 四、关联方法论与冲突矩阵（自动同步）', '');
    if (methods.length > 0) {
      lines.push(
        `- **关联方法论（${methods.length} 张）**：${methods
          .map((m) => `${m.target_id}（${(m.title || '').slice(0, 18)}）`)
          .join(' / ')}`
      );
    } else {
      lines.push('- **关联方法论**：（待关联）');
    }
    if (conflicts.length > 0) {
      lines.push(`- **关联冲突矩阵**：${conflicts.map((cf) => `${cf.target_id}（${cf.title || ''}）`).join(' / ')}`);
    }
    if (disagreements.length > 0) {
      lines.push('- **卡间分歧**：' + disagreements.map(c => c.id + '（' + c.title + '）').join(' / '));
    }
    lines.push('<!-- AUTO-GENERATED:END -->');

    const raw = fs.readFileSync(t.absPath, 'utf8');
    const autoBlock = lines.join(raw.includes('\r\n') ? '\r\n' : '\n');
    const starts = [...raw.matchAll(/^<!-- AUTO-GENERATED:START -->\r?$/gm)];
    const ends = [...raw.matchAll(/^<!-- AUTO-GENERATED:END -->\r?$/gm)];
    if (starts.length !== 1 || ends.length !== 1 || starts[0].index >= ends[0].index) continue;
    const replaced = raw.slice(0,starts[0].index) + autoBlock + raw.slice(ends[0].index + '<!-- AUTO-GENERATED:END -->'.length);
    const { frontmatter: fm } = parseFrontmatter(raw);
    const latest = members.map(m => m.updated_at || m.ingested_at || '').sort().at(-1)?.slice(0,10) || '';
    const changed = fm.member_version_hash ? fm.member_version_hash !== memberVersion :
      latest > String(fm.last_card_event_at || '') || (markDirtyOnChange && raw !== replaced);
    if (replaced !== raw || fm.member_version_hash !== memberVersion) {
      const fields = {member_count_snapshot:members.length,member_version_hash:memberVersion};
      if (changed) {
        const previous = fm.last_card_event_at || '';
        const date = !fm.member_version_hash && !markDirtyOnChange ? (latest || today) : today;
        fields.dirty_since = fm.status === 'dirty' ? fm.dirty_since || previous || date : date;
        fields.status = fm.status = 'dirty';
        fields.last_card_event_at = fm.last_card_event_at = previous > date ? previous : date;
      }
      const finalText = edits.patchScalars(replaced, fields);
      pendingWrites.push({
        id: t.id,
        absPath: t.absPath,
        beforeHash:sha256(raw),
        finalText,
        status: String(fm.status || 'dirty'),
        lastCardEventAt: fm.last_card_event_at || null,
        fileSha256: sha256(Buffer.from(finalText, 'utf8')),
      });
    }
  }

  if (pendingWrites.length === 0) {
    return { updatedCount: 0 };
  }

  // 在 SQLite 写事务之外原子落盘所有 T-*.md
  for (const item of pendingWrites) {
    if (sha256(fs.readFileSync(item.absPath)) !== item.beforeHash) throw edits.conflict('专题发生变化，请重新同步。');
    atomicWriteFileSync(item.absPath, item.finalText, 'utf8');
  }

  // 落盘完成后，以独立短事务同步写回 topics 元数据与 topics_mtime_sig
  const { sig: updatedTopicsSig } = computeTopicsDirSignature(kbDir);
  const updateTopicMetaStmt = db.prepare(
    'UPDATE topics SET status = ?, last_card_event_at = ?, file_sha256 = ? WHERE id = ?'
  );
  const updateTopicsSigStmt = db.prepare(
    "INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('topics_mtime_sig', ?)"
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of pendingWrites) {
      updateTopicMetaStmt.run(item.status, item.lastCardEventAt, item.fileSha256, item.id);
    }
    updateTopicsSigStmt.run(updatedTopicsSig);
    publishGeneration(db,kbDir);
    db.exec('COMMIT');
  } catch (txErr) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw txErr;
  }

  return { updatedCount: pendingWrites.length };
}

/**
 * 列出所有产业链活视图及其成员卡/关联方法论与冲突（支持 SQLite 与内存双模）
 */
function listTopics(kbDirInput) {
  const kbDir = resolveAuthoritativeKbDir(kbDirInput);
  const topicsDir = path.join(kbDir, 'topics');
  if (!fs.existsSync(topicsDir)) return [];

  const ro = openReadyKbDatabaseReadOnly(kbDir);
  if (ro.db) {
    const db = ro.db;
    try {
      const topicRows = db.prepare('SELECT * FROM topics ORDER BY id ASC').all();
      const getMembersStmt = db.prepare(`
        SELECT c.id, c.num, c.title, c.status, c.primary_grade, c.sub_kind, c.ingested_at, c.updated_at, c.valid_until, c.next_check_date
        FROM topic_members tm
        JOIN cards c ON c.id = tm.card_id
        WHERE tm.topic_id = ?
        ORDER BY c.updated_at DESC, c.num DESC
      `);
      const getLinkedMethodsStmt = db.prepare(`
        SELECT DISTINCT e.target_id AS id, m.num, m.title, m.legacy_score, m.status
        FROM topic_members tm
        JOIN edges e ON e.source_id = tm.card_id AND e.edge_type = 'uses_method'
        LEFT JOIN cards m ON m.id = e.target_id
        WHERE tm.topic_id = ?
        ORDER BY e.target_id
      `);
      const getDisputes = topicDisputesStmt(db);

      return topicRows.map((tr) => {
        const members = getMembersStmt.all(tr.id).map((m) => ({
          id: m.id,
          legacyId: toLegacyId(m.id, m.num),
          num: m.num,
          title: m.title,
          status: m.status,
          primaryGrade: m.primary_grade || 'U',
          subKind: m.sub_kind,
          ingestedAt: m.ingested_at || '',
          updatedAt: m.updated_at || '',
          validUntil: m.valid_until || null,
          nextCheckDate: m.next_check_date || null,
        }));
        const activeMembers = members.filter((m) => m.status === 'active');
        const inactiveMembers = members.filter((m) => m.status !== 'active');
        const linkedMethods = getLinkedMethodsStmt.all(tr.id).map((m) => ({
          id: m.id,
          legacyId: toLegacyId(m.id, m.num),
          title: m.title || '',
          legacyScore: m.legacy_score ?? null,
          status: m.status || 'active',
        }));
        const disputes = getDisputes.all(tr.id);
        const linkedDisagreements = disputes.filter(r=>r.kind !== 'conflict').map(({id,title})=>({id,title}));
        const linkedConflicts = disputes.filter(r=>r.kind === 'conflict').map((cf) => ({
          currentDecision:cf.currentDecision,
          id: cf.id,
          legacyId: toLegacyId(cf.id, cf.num),
          title: cf.title || '',
        }));
        const slug = path.basename(tr.file_path || tr.id, '.md').replace(/^T[-:]/, '');
        return {
          id: tr.id,
          slug,
          title: tr.title,
          chainPrefix: tr.chain_prefix || '',
          status: tr.status || 'dirty',
          filePath: tr.file_path,
          lastSynthesizedAt: tr.last_synthesized_at || null,
          lastCardEventAt: tr.last_card_event_at || null,
          consensusSummary: tr.consensus_summary || '',
          ...edits.topicDetails(fs.readFileSync(path.join(kbDir, tr.file_path), 'utf8')),
          memberCount: members.length,
          activeCount: activeMembers.length,
          inactiveCount: inactiveMembers.length,
          activeMembers,
          inactiveMembers,
          linkedMethods,
          linkedConflicts,
          linkedDisagreements,
        };
      });
    } finally {
      db.close();
    }
  }

  // 无原生 SQLite 时的内存降级实现
  const cogFiles = listMdFiles(path.join(kbDir, 'cards', 'cognition'));
  const cogCards = cogFiles.map((f) => parseFrontmatter(fs.readFileSync(f, 'utf8')).frontmatter);
  const cardInfo = new Map(cogCards.map(c=>[c.id,c]));
  for (const folder of ['methodology','conflicts']) {
    for (const file of listMdFiles(path.join(kbDir,'cards',folder))) {
      const {frontmatter:fm,body} = parseFrontmatter(fs.readFileSync(file,'utf8'));
      cardInfo.set(fm.id,{...fm,currentDecision:folder==='conflicts' ? conflictDecision(body) : undefined});
    }
  }
  return listMdFiles(topicsDir).map((tf) => {
    const { frontmatter: fm, body } = parseFrontmatter(fs.readFileSync(tf, 'utf8'));
    const tid = String(fm.id || path.basename(tf, '.md'));
    const members = cogCards
      .filter((c) => Array.isArray(c.topics) && c.topics.includes(tid))
      .map((c) => ({
        id: c.id,
        legacyId: toLegacyId(c.id, c.num),
        num: Number(c.num || 0),
        title: String(c.title || ''),
        status: String(c.status || 'active'),
        primaryGrade: c.primary_grade || 'U',
        subKind: c.claim_type || 'mixed_fact_forecast',
        ingestedAt: c.ingested_at || '',
        updatedAt: c.updated_at || '',
        validUntil: c.valid_until || null,
        nextCheckDate: c.next_check_date || null,
      }));
    const activeMembers = members.filter((m) => m.status === 'active');
    const inactiveMembers = members.filter((m) => m.status !== 'active');
    const ids = new Set(members.map(m=>m.id)), links = new Set(), methods = new Set();
    for (const c of cardInfo.values()) {
      for (const rel of c.relations || []) {
        if (rel?.type === 'uses_method' && ids.has(c.id)) methods.add(rel.target);
        if (rel?.type !== 'conflicts_with') continue;
        if (ids.has(c.id)) links.add(rel.target);
        if (ids.has(rel.target)) links.add(c.id);
      }
    }
    const toRows = set => [...set].filter(id=>cardInfo.has(id)).sort().map(id=>{
      const row = cardInfo.get(id);
      return {id,legacyId:toLegacyId(id,row.num),title:row.title || '',currentDecision:row.currentDecision};
    });
    const disputes = toRows(links);
    return {
      id: tid,
      slug: path.basename(tf, '.md').replace(/^T[-:]/, ''),
      title: String(fm.title || tid),
      chainPrefix: String(fm.chain_prefix || ''),
      status: String(fm.status || 'dirty'),
      filePath: path.relative(kbDir, tf).replace(/\\/g, '/'),
      lastSynthesizedAt: fm.last_synthesized_at || null,
      lastCardEventAt: fm.last_card_event_at || null,
      consensusSummary: extractTopicConsensusText(body),
      ...edits.topicDetails(fs.readFileSync(tf, 'utf8')),
      memberCount: members.length,
      activeCount: activeMembers.length,
      inactiveCount: inactiveMembers.length,
      activeMembers,
      inactiveMembers,
      linkedMethods: toRows(methods),
      linkedConflicts: disputes.filter(r=>r.id.startsWith('CF:')),
      linkedDisagreements: disputes.filter(r=>!r.id.startsWith('CF:')),
    };
  });
}

/**
 * 只修订共识段，沿用统一写入事务和快照。
 */
function saveTopicConsensusSummary(kbDir, topicId, summaryMarkdown, options = {}) {
  const topicsDir = path.join(kbDir, 'topics');
  if (!fs.existsSync(topicsDir)) {
    throw new Error('未找到活视图目录 kb/topics/');
  }
  const rawId = String(topicId || '').trim();
  if (!rawId) throw new Error('topicId 不能为空');
  const cleanSummary = String(summaryMarkdown || '').trim();
  if (!cleanSummary) throw new Error('共识摘要内容不能为空');

  const files = listMdFiles(topicsDir);
  let targetFile = null;
  let targetParsed = null;
  const normSlug = rawId.replace(/^T[-:]/i, '').toLowerCase();

  for (const tf of files) {
    const parsed = parseFrontmatter(fs.readFileSync(tf, 'utf8'));
    const fmId = String(parsed.frontmatter.id || '');
    const fileSlug = path.basename(tf, '.md').replace(/^T[-:]/i, '').toLowerCase();
    if (
      fmId === rawId ||
      fmId.replace(':', '-').toLowerCase() === rawId.toLowerCase() ||
      fileSlug === normSlug
    ) {
      targetFile = tf;
      targetParsed = parsed;
      break;
    }
  }
  if (!targetFile || !targetParsed) {
    throw new Error(`未找到活视图专题：${rawId}`);
  }

  const { PATHS } = require('../app-paths.cjs');
  if (path.relative(PATHS.kbDir, kbDir) !== '') throw edits.conflict('工作区已切换，请重新载入。');
  const before = fs.readFileSync(targetFile, 'utf8');
  const stamp = new Date().toISOString();
  const fm = parseFrontmatter(before).frontmatter;
  if (fm.id !== targetParsed.frontmatter.id || path.basename(targetFile).toLowerCase() === 't-regime-router.md') {
    throw edits.conflict('总控路由或已变动专题禁止摘要覆盖。');
  }
  const after = edits.editTopic(before, cleanSummary, options.expectedTargetSha256, stamp);
  const filePath = path.relative(kbDir, targetFile).replace(/\\/g, '/');
  const result = after === before ? { committed: false } : require('../writer.cjs').commitMutationPlan({
    ok: true, action: 'kb.topic.saveSummary', kbMode: 'v2', date: stamp.slice(0, 10),
    targetIds: [fm.id], summaryBullets: ['修订共识摘要 ' + fm.id],
    files: { kb_topic: { path: targetFile, label: 'kb/' + filePath, existedBefore: true, before, after,
      preserveBytes: true, versionBefore: fm.last_synthesized_at, versionAfter: stamp } }
  }, { expectedWorkspaceRoot: PATHS.projectRoot });
  let topic;
  try { topic = listTopics(kbDir).find(t => t.id === fm.id); } catch { /* projection pending */ }
  return { ok: true, ...result, topicId: fm.id, filePath,
    status: result.committed ? 'synced' : fm.status, lastSynthesizedAt: result.committed ? stamp : fm.last_synthesized_at,
    topic: { ...topic, id: fm.id, ...edits.topicDetails(after) } };
}

/**
 * 读取单卡的逐日复盘实证时间轴（events/review-log.jsonl）+ SQLite 入/出有向图谱边
 */
function getCardTimeline(kbDirInput, cardId, { asOf = Date.now() } = {}) {
  const kbDir = resolveAuthoritativeKbDir(kbDirInput);
  const rawInput = String(cardId || '').trim();
  if (!rawInput) {
    throw new Error('cardId 不能为空');
  }

  let normalizedId = normalizeKbCardId(rawInput, 'M');
  let cardRow = null;
  let outEdges = [];
  let inEdges = [];

  const ro = openReadyKbDatabaseReadOnly(kbDir);
  if (ro.db) {
    const db = ro.db;
    try {
      cardRow = db.prepare('SELECT * FROM cards WHERE id = ?').get(normalizedId);
      if (!cardRow && /^\d{1,3}$/.test(rawInput)) {
        const cogCand = `C:${pad3(rawInput)}`;
        const cogRow = db.prepare('SELECT * FROM cards WHERE id = ?').get(cogCand);
        if (cogRow) {
          normalizedId = cogCand;
          cardRow = cogRow;
        }
      }

      const rawOut = db
        .prepare(
          `SELECT e.source_id, e.edge_type, e.target_id, e.note, c.title AS target_title, c.status AS target_status, c.num AS target_num, c.kind AS target_kind
           FROM edges e
           LEFT JOIN cards c ON c.id = e.target_id
           WHERE e.source_id = ?
           ORDER BY e.edge_type, e.target_id`
        )
        .all(normalizedId);
      outEdges = rawOut.map((e) => ({
        direction: 'out',
        type: e.edge_type,
        edgeType: e.edge_type,
        source: e.source_id,
        sourceId: e.source_id,
        target: e.target_id,
        targetId: e.target_id,
        targetLegacyId: toLegacyId(e.target_id, e.target_num),
        targetKind: e.target_kind || (e.target_id.startsWith('C:') ? 'cognition' : e.target_id.startsWith('CF:') ? 'conflict' : 'methodology'),
        targetTitle: e.target_title || '',
        targetStatus: e.target_status || '',
        note: e.note || '',
      }));

      const rawIn = db
        .prepare(
          `SELECT e.source_id, e.edge_type, e.target_id, e.note, c.title AS source_title, c.status AS source_status, c.num AS source_num, c.kind AS source_kind
           FROM edges e
           LEFT JOIN cards c ON c.id = e.source_id
           WHERE e.target_id = ?
           ORDER BY e.edge_type, e.source_id`
        )
        .all(normalizedId);
      inEdges = rawIn.map((e) => ({
        direction: 'in',
        type: e.edge_type,
        edgeType: e.edge_type,
        source: e.source_id,
        sourceId: e.source_id,
        sourceLegacyId: toLegacyId(e.source_id, e.source_num),
        sourceKind: e.source_kind || (e.source_id.startsWith('C:') ? 'cognition' : e.source_id.startsWith('CF:') ? 'conflict' : 'methodology'),
        sourceTitle: e.source_title || '',
        sourceStatus: e.source_status || '',
        target: e.target_id,
        targetId: e.target_id,
        note: e.note || '',
      }));
    } finally {
      db.close();
    }
  } else {
    // 内存降级：直接扫描文件关系
    const allCardDirs = [
      { kind: 'methodology', dir: path.join(kbDir, 'cards', 'methodology') },
      { kind: 'cognition', dir: path.join(kbDir, 'cards', 'cognition') },
      { kind: 'conflict', dir: path.join(kbDir, 'cards', 'conflicts') },
    ];
    const cardMap = new Map();
    for (const src of allCardDirs) {
      for (const f of listMdFiles(src.dir)) {
        const { frontmatter: fm } = parseFrontmatter(fs.readFileSync(f, 'utf8'));
        if (fm.id) cardMap.set(String(fm.id), { kind: src.kind, fm });
      }
    }
    if (!cardMap.has(normalizedId) && /^\d{1,3}$/.test(rawInput) && cardMap.has(`C:${pad3(rawInput)}`)) {
      normalizedId = `C:${pad3(rawInput)}`;
    }
    const hit = cardMap.get(normalizedId);
    if (hit) {
      cardRow = {
        id: hit.fm.id,
        kind: hit.kind,
        num: Number(hit.fm.num || 0),
        title: String(hit.fm.title || ''),
        status: String(hit.fm.status || 'active'),
        legacy_score: hit.fm.legacy_credibility?.score ?? null,
        verification_tier: hit.fm.epistemic?.verification_tier || null,
        independent_chains: Number(hit.fm.epistemic?.independent_chains || 0),
        valid_until: hit.fm.valid_until || null,
        next_check_date: hit.fm.next_check_date || null,
      };
      for (const rel of hit.fm.relations || []) {
        const tgt = cardMap.get(rel.target);
        outEdges.push({
          direction: 'out',
          type: rel.type,
          edgeType: rel.type,
          source: normalizedId,
          sourceId: normalizedId,
          target: rel.target,
          targetId: rel.target,
          targetLegacyId: toLegacyId(rel.target, tgt?.fm?.num),
          targetKind:
            tgt?.kind ||
            (String(rel.target || '').startsWith('C:')
              ? 'cognition'
              : String(rel.target || '').startsWith('CF:')
              ? 'conflict'
              : 'methodology'),
          targetTitle: tgt?.fm?.title || '',
          targetStatus: tgt?.fm?.status || '',
          note: rel.note || '',
        });
      }
    }
    for (const [sid, info] of cardMap.entries()) {
      for (const rel of info.fm.relations || []) {
        if (rel.target === normalizedId) {
          inEdges.push({
            direction: 'in',
            type: rel.type,
            edgeType: rel.type,
            source: sid,
            sourceId: sid,
            sourceLegacyId: toLegacyId(sid, info.fm.num),
            sourceKind: info.kind,
            sourceTitle: info.fm.title || '',
            sourceStatus: info.fm.status || '',
            target: normalizedId,
            targetId: normalizedId,
            note: rel.note || '',
          });
        }
      }
    }
  }

  // 直接读取 events/review-log.jsonl 以保留完整原始字段（含 raw_label / raw_line）
  const allEvents = readReviewLogJsonl(kbDir)
    .filter((ev) => ev && ev.card_id === normalizedId)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.event_id || '').localeCompare(String(a.event_id || '')));

  const annotated = require('./kb-review-corrections.cjs').annotateHistory(kbDir, allEvents, asOf);
  const events = annotated.map((ev) => ({
    ...(ev.historicalCorrection ? { historicalCorrection:ev.historicalCorrection } : {}),
    eventId: ev.event_id || '',
    date: ev.date || '',
    cardId: ev.card_id,
    ledgerRef: ev.ledger_ref || '',
    evidenceChainId: ev.evidence_chain_id || '',
    regime: ev.regime || '',
    verdict: ev.verdict || 'hold_boundary',
    legacyDelta: ev.historicalCorrection?.delta ?? Number(ev.legacy_delta || 0),
    legacyScoreAfter: ev.historicalCorrection?.after ?? ev.legacy_score_after ?? null,
    rawLabel: ev.raw_label || '',
    note: (ev.historicalCorrection
      ? '【历史更正 · '+ev.historicalCorrection.recordedAt.slice(0,10)+' 登记】'+
        ev.historicalCorrection.before+' → '+ev.historicalCorrection.after+'。当前分数不变，不计新增验证。原记录　'
      : '')+(ev.note || ''),
  }));

  const chains = new Set(events.map((e) => e.evidenceChainId).filter(Boolean));
  const confirmedCount = events.filter((e) => e.verdict === 'confirmed').length;
  const falsifiedCount = events.filter((e) => e.verdict === 'falsified').length;
  const holdCount = events.filter((e) => e.verdict === 'hold_boundary').length;

  return {
    ok: true,
    cardId: normalizedId,
    legacyId: toLegacyId(normalizedId, cardRow?.num),
    card: cardRow
      ? {
          id: cardRow.id,
          legacyId: toLegacyId(cardRow.id, cardRow.num),
          kind: cardRow.kind,
          num: cardRow.num,
          title: cardRow.title,
          status: cardRow.status,
          legacyScore: cardRow.legacy_score ?? null,
          verificationTier: cardRow.verification_tier || null,
          independentChains: cardRow.independent_chains ?? chains.size,
          validUntil: cardRow.valid_until || null,
          nextCheckDate: cardRow.next_check_date || null,
        }
      : null,
    events,
    edges: {
      out: outEdges,
      in: inEdges,
    },
    summary: {
      eventCount: events.length,
      independentChains: cardRow?.independent_chains ?? chains.size,
      confirmedCount,
      falsifiedCount,
      holdCount,
    },
  };
}

/**
 * 主动时效巡检：列出已到期或到复核日期的活跃认知卡（支持 SQLite 与内存双模）
 */
function checkStaleCognition(kbDirInput, asOfDate = null, options = {}) {
  const kbDir = resolveAuthoritativeKbDir(kbDirInput);
  const today = resolveAsOfCnDate(asOfDate, options?.now);
  let rows = [];

  const ro = openReadyKbDatabaseReadOnly(kbDir);
  if (ro.db) {
    const db = ro.db;
    try {
      rows = db
        .prepare(
          `SELECT id, num, title, sub_kind, primary_grade, ingested_at, updated_at, valid_until, next_check_date, status
           FROM cards
           WHERE kind = 'cognition' AND status = 'active'
           ORDER BY valid_until ASC, num ASC`
        )
        .all();
    } finally {
      db.close();
    }
  } else {
    rows = listMdFiles(path.join(kbDir, 'cards', 'cognition'))
      .map((f) => parseFrontmatter(fs.readFileSync(f, 'utf8')).frontmatter)
      .filter((fm) => (fm.status || 'active') === 'active')
      .map((fm) => ({
        id: fm.id,
        num: Number(fm.num || 0),
        title: String(fm.title || ''),
        sub_kind: fm.claim_type || 'mixed_fact_forecast',
        primary_grade: fm.primary_grade || 'U',
        ingested_at: fm.ingested_at || '',
        updated_at: fm.updated_at || '',
        valid_until: fm.valid_until || null,
        next_check_date: fm.next_check_date || null,
        status: fm.status || 'active',
      }));
  }

  const normalizeRow = (r) => ({
    id: r.id,
    legacyId: toLegacyId(r.id, r.num),
    num: Number(r.num || 0),
    title: r.title,
    subKind: r.sub_kind,
    sub_kind: r.sub_kind,
    primaryGrade: r.primary_grade || 'U',
    primary_grade: r.primary_grade || 'U',
    ingestedAt: r.ingested_at || '',
    ingested_at: r.ingested_at || '',
    updatedAt: r.updated_at || '',
    updated_at: r.updated_at || '',
    validUntil: r.valid_until || null,
    valid_until: r.valid_until || null,
    nextCheckDate: r.next_check_date || null,
    next_check_date: r.next_check_date || null,
    status: r.status,
  });

  const expired = [];
  const checkDue = [];
  for (const r of rows) {
    if (r.valid_until && r.valid_until < today) expired.push(normalizeRow(r));
    else if (r.next_check_date && r.next_check_date <= today) checkDue.push(normalizeRow(r));
  }

  return {
    asOfDate: today,
    activeTotal: rows.length,
    expiredCount: expired.length,
    checkDueCount: checkDue.length,
    expired,
    checkDue,
  };
}

module.exports = {
  isNativeSqliteAvailable,
  getSqliteProbeInfo,
  resolveAuthoritativeKbDir,
  openKbDatabase,
  openKbDatabaseReadOnly,
  openReadyKbDatabaseReadOnly,
  conflictDecision,
  sourceHash,
  sourceGeneration,
  syncKbToSqlite,
  refreshTopicAutoSections,
  listTopics,
  saveTopicConsensusSummary,
  getCardTimeline,
  checkStaleCognition,
  extractBodySection,
  toLegacyId,
  normalizeKbCardId,
  todayCnDate,
};
