'use strict';

/**
 * 派生 SQLite FTS5 个人记忆检索引擎（基于 Node >= 22.13 原生 node:sqlite，零外部依赖）
 *
 * 铁律：
 * 1. 纯读路径（queryMemoryIndex）绝不在磁盘创建或修改 .sqlite 文件；索引缺失时直接退回纯 JS BM25 内存检索引擎；
 * 2. 写入口（syncMemorySqliteIndex）使用短生命周期连接并在 finally 显式关闭，杜绝 Windows 文件锁冲突；
 * 3. 复用 server/kb/kb-taxonomy.cjs 的中文 2-gram + 金融同义词分词器，并叠加 OpenClaw 指数时间衰减打分。
 */

const fs = require('node:fs');
const path = require('node:path');
const { tokenizeForFts, expandQuerySynonyms } = require('../kb/kb-taxonomy.cjs');
const { computeDecayFactor } = require('./memory-schema.cjs');

let _sqliteChecked = false;
let _sqliteMod = null;
let _sqliteError = null;

function getNativeSqlite() {
  if (_sqliteChecked) return _sqliteMod;
  _sqliteChecked = true;
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      _sqliteMod = mod;
    } else {
      _sqliteError = '本地记忆全文索引内核不可用';
    }
  } catch (err) {
    _sqliteError = err?.message || String(err);
  }
  return _sqliteMod;
}

function getMemorySqliteProbe() {
  const mod = getNativeSqlite();
  return {
    available: Boolean(mod),
    nodeVersion: process.version,
    error: mod ? null : _sqliteError || '本地记忆全文索引引擎需要 Node >= 22.13',
  };
}

const MEMORY_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS memory_entries (
  id             TEXT PRIMARY KEY,
  category       TEXT NOT NULL,
  status         TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  confidence     REAL NOT NULL DEFAULT 0.8,
  source         TEXT NOT NULL DEFAULT 'manual_ui',
  content        TEXT NOT NULL,
  tags_json      TEXT NOT NULL DEFAULT '[]',
  valid_from     TEXT,
  updated_at     TEXT,
  superseded_at  TEXT,
  superseded_by  TEXT
);

CREATE INDEX IF NOT EXISTS idx_mem_status_cat ON memory_entries(status, category);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  entry_id UNINDEXED,
  category UNINDEXED,
  status UNINDEXED,
  content_tokens,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// A personal focus tagged CPO can inform an optical-module query. Keep this
// directional memory hint separate from the KB's exact alias channel.
function memoryPeers(query) {
  const { expandedPeers } = expandQuerySynonyms(query);
  return String(query).includes('光模块') ? [...expandedPeers, 'cpo'] : expandedPeers;
}

function buildFtsMatchQuery(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return '';
  const baseTokens = tokenizeForFts(q)
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const peerTokens = memoryPeers(q)
    .flatMap((p) => tokenizeForFts(p).split(/\s+/))
    .filter((t) => t.length >= 2);

  const unique = [...new Set([...baseTokens, ...peerTokens])].slice(0, 24);
  if (unique.length === 0) return '';
  return unique.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

/**
 * 写入口：全量同步 episodes 到派生 SQLite FTS5 索引（原子重建，短连接关闭）
 */
function syncMemorySqliteIndex(dbPath, entries = [], metaInfo = {}) {
  const sqlite = getNativeSqlite();
  if (!sqlite || !dbPath) {
    return { ok: false, sqliteUsed: false, count: 0, reason: _sqliteError || 'sqlite_unavailable' };
  }
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec(MEMORY_SCHEMA_SQL);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM memory_entries');
      db.exec('DELETE FROM memory_fts');
      const insEntry = db.prepare(`
        INSERT INTO memory_entries (id, category, status, pinned, confidence, source, content, tags_json, valid_from, updated_at, superseded_at, superseded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insFts = db.prepare(`
        INSERT INTO memory_fts (entry_id, category, status, content_tokens)
        VALUES (?, ?, ?, ?)
      `);

      let indexed = 0;
      for (const e of entries) {
        if (!e || e.status === 'deleted') continue;
        insEntry.run(
          e.id,
          e.category,
          e.status,
          e.pinned ? 1 : 0,
          Number(e.confidence || 0.8),
          String(e.source || 'manual_ui'),
          e.content,
          JSON.stringify(e.tags || []),
          e.validFrom || null,
          e.updatedAt || null,
          e.supersededAt || null,
          e.supersededBy || null
        );
        const tokenText = tokenizeForFts(`${e.content} ${(e.tags || []).join(' ')} ${e.evidenceExcerpt || ''}`);
        insFts.run(e.id, e.category, e.status, tokenText);
        indexed += 1;
      }

      const upsertMeta = db.prepare('INSERT OR REPLACE INTO memory_meta (key, value) VALUES (?, ?)');
      upsertMeta.run('rebuilt_at', new Date().toISOString());
      upsertMeta.run('entry_count', String(indexed));
      if (metaInfo.sourceSha) upsertMeta.run('source_sha', String(metaInfo.sourceSha));

      db.exec('COMMIT');
      return { ok: true, sqliteUsed: true, count: indexed, dbPath };
    } catch (innerErr) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw innerErr;
    }
  } catch (err) {
    return { ok: false, sqliteUsed: false, count: 0, reason: err?.message || String(err) };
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
 * 纯内存 JS BM25 + 同义词 + 指数衰减检索引擎（当 SQLite 未建索引或 Node < 22.13 时无缝兜底，100% 纯读）
 */
function searchEntriesInMemory(entries = [], opts = {}) {
  const query = String(opts.query || '').trim();
  const category = opts.category && opts.category !== 'all' ? String(opts.category) : null;
  const includeSuperseded = Boolean(opts.includeSuperseded);
  const includePending = Boolean(opts.includePending);
  const limit = Math.max(1, Math.min(100, Number(opts.limit || 20)));
  const nowMs = opts.nowMs != null ? Number(opts.nowMs) : Date.now();
  const focusHalfLifeDays = Number(opts.focusHalfLifeDays || 21);

  const allowedStatuses = new Set(['active']);
  if (includeSuperseded) allowedStatuses.add('superseded');
  if (includePending) allowedStatuses.add('pending_approval');

  const pool = entries.filter((e) => {
    if (!e || !allowedStatuses.has(e.status)) return false;
    if (category && e.category !== category) return false;
    return true;
  });

  if (!query) {
    return pool
      .map((e) => {
        const decay = computeDecayFactor(e, { nowMs, focusHalfLifeDays });
        const score = Number((((e.confidence || 0.8) * 0.6 + (e.pinned ? 0.45 : 0)) * decay).toFixed(4));
        return { ...e, decayFactor: decay, score, matchSource: 'rank_default' };
      })
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, limit);
  }

  const baseToks = [...new Set(tokenizeForFts(query).split(/\s+/).filter((t) => t.length >= 2))];
  const peerToks = [
    ...new Set(memoryPeers(query).flatMap((p) => tokenizeForFts(p).split(/\s+/)).filter((t) => t.length >= 2)),
  ];
  const qLower = query.toLowerCase();

  const scored = [];
  for (const e of pool) {
    const hayRaw = `${e.content} ${(e.tags || []).join(' ')} ${e.evidenceExcerpt || ''}`.toLowerCase();
    const hayToks = new Set(tokenizeForFts(hayRaw).split(/\s+/).filter(Boolean));
    let rawHit = 0;
    if (hayRaw.includes(qLower)) rawHit += 2.5;
    for (const t of baseToks) {
      if (hayToks.has(t)) rawHit += 1.0;
    }
    for (const t of peerToks) {
      if (hayToks.has(t)) rawHit += 0.65;
    }
    if (rawHit <= 0) continue;

    const bm25Norm = Math.min(1.0, rawHit / Math.max(2, baseToks.length + 1));
    const decay = computeDecayFactor(e, { nowMs, focusHalfLifeDays });
    const pinBonus = e.pinned ? 0.25 : 0;
    const score = Number(((bm25Norm * 0.65 + (e.confidence || 0.8) * 0.2 + pinBonus) * decay).toFixed(4));
    scored.push({ ...e, decayFactor: decay, score, matchSource: 'js_bm25_fallback' });
  }

  return scored.sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, limit);
}

/**
 * 纯读混合检索：若本地 SQLite 索引已存在则直接用 FTS5 BM25（只读打开不建文件），否则无缝降级纯 JS 检索
 */
function queryMemoryIndex(dbPath, entries = [], opts = {}) {
  const query = String(opts.query || '').trim();
  const sqlite = getNativeSqlite();
  if (!query || !sqlite || !dbPath || !fs.existsSync(dbPath)) {
    return {
      engine: 'js_bm25',
      results: searchEntriesInMemory(entries, opts),
    };
  }

  const ftsQuery = buildFtsMatchQuery(query);
  if (!ftsQuery) {
    return {
      engine: 'js_bm25',
      results: searchEntriesInMemory(entries, opts),
    };
  }

  const entryMap = new Map(entries.map((e) => [e.id, e]));
  const category = opts.category && opts.category !== 'all' ? String(opts.category) : null;
  const includeSuperseded = Boolean(opts.includeSuperseded);
  const includePending = Boolean(opts.includePending);
  const limit = Math.max(1, Math.min(100, Number(opts.limit || 20)));
  const nowMs = opts.nowMs != null ? Number(opts.nowMs) : Date.now();
  const focusHalfLifeDays = Number(opts.focusHalfLifeDays || 21);

  const allowedStatuses = new Set(['active']);
  if (includeSuperseded) allowedStatuses.add('superseded');
  if (includePending) allowedStatuses.add('pending_approval');

  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    if (opts.sourceSha && db.prepare("SELECT value FROM memory_meta WHERE key = 'source_sha'").get()?.value !== opts.sourceSha) {
      return { engine: 'js_bm25_fallback', results: searchEntriesInMemory(entries, opts) };
    }
    const rows = db
      .prepare(`
        SELECT entry_id, bm25(memory_fts) AS rank
        FROM memory_fts
        WHERE memory_fts MATCH ?
        ORDER BY rank
        LIMIT ?
      `)
      .all(ftsQuery, Math.max(limit * 3, 40));

    if (!rows || rows.length === 0) {
      return {
        engine: 'sqlite_fts5',
        results: searchEntriesInMemory(entries, opts),
      };
    }

    const out = [];
    for (const r of rows) {
      const e = entryMap.get(r.entry_id);
      if (!e || !allowedStatuses.has(e.status)) continue;
      if (category && e.category !== category) continue;
      // SQLite bm25() 越小（越负）越相关
      const rankAbs = Math.abs(Number(r.rank || 0));
      const bm25Norm = Math.min(1.0, 0.35 + rankAbs / (rankAbs + 3));
      const decay = computeDecayFactor(e, { nowMs, focusHalfLifeDays });
      const pinBonus = e.pinned ? 0.25 : 0;
      const score = Number(((bm25Norm * 0.65 + (e.confidence || 0.8) * 0.2 + pinBonus) * decay).toFixed(4));
      out.push({ ...e, decayFactor: decay, score, matchSource: 'sqlite_fts5' });
    }

    out.sort((a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return {
      engine: 'sqlite_fts5',
      results: out.slice(0, limit),
    };
  } catch {
    return {
      engine: 'js_bm25_fallback',
      results: searchEntriesInMemory(entries, opts),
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

module.exports = {
  getMemorySqliteProbe,
  buildFtsMatchQuery,
  syncMemorySqliteIndex,
  searchEntriesInMemory,
  queryMemoryIndex,
};
