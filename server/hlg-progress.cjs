'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { workspaceStateFile } = require('./app-paths.cjs');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function requireDatabaseSync() {
  try {
    const mod = require('node:sqlite');
    if (typeof mod?.DatabaseSync === 'function') return mod.DatabaseSync;
  } catch {
    // fall through
  }
  throw new Error('当前 Node.js 版本不支持内置 node:sqlite（需 Node >= 22.13.0）。');
}

// Persist only completed, parseable model replies. Never save prompts or provider credentials.
// A new invocation after successful delivery intentionally starts a fresh review.
function beginProgress(scope, acquiredAt) {
  const DatabaseSync = requireDatabaseSync();
  const key = digest(['ingest-v2', scope]);
  const db = new DatabaseSync(workspaceStateFile('ingestion-progress.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS progress (
        job TEXT PRIMARY KEY, run TEXT UNIQUE, acquired TEXT, touched INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS parts (
        run TEXT, part TEXT, result TEXT NOT NULL, PRIMARY KEY(run,part)
      );
      BEGIN IMMEDIATE;`);
    // Expire abandoned, potentially sensitive drafts. Cleanup is scoped to this workspace.
    db.prepare('DELETE FROM progress WHERE touched < ?').run(Date.now() - 30 * 86400000);
    db.exec('DELETE FROM parts WHERE run NOT IN (SELECT run FROM progress)');
    db.prepare('INSERT OR IGNORE INTO progress VALUES(?,?,?,?)')
      .run(key, randomUUID(), acquiredAt, Date.now());
    const job = db.prepare('SELECT * FROM progress WHERE job=?').get(key);
    db.prepare('UPDATE progress SET touched=? WHERE job=?').run(Date.now(), key);
    db.exec('COMMIT');
    return {
      run: job.run, acquiredAt: job.acquired,
      read(id) {
        const row = db.prepare('SELECT result FROM parts WHERE run=? AND part=?').get(job.run, id);
        return row ? JSON.parse(row.result) : null;
      },
      save(id, value) {
        // Even overlapping invocations can only commit one local reply per range.
        db.prepare('INSERT OR IGNORE INTO parts SELECT run,?,? FROM progress WHERE run=?')
          .run(id, JSON.stringify(value), job.run);
        const stored = this.read(id);
        if (!stored) throw new Error('此材料已有一轮处理完成，请检查已提交的结果。');
        return stored;
      },
      finish() {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('DELETE FROM parts WHERE run=?').run(job.run);
        db.prepare('DELETE FROM progress WHERE run=?').run(job.run);
        db.exec('COMMIT');
      },
      close() { db.close(); },
    };
  } catch (err) {
    db.close();
    throw err;
  }
}

module.exports = { beginProgress, digest };
