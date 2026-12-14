'use strict';

// The durable decision is COMMITTED. Every earlier step can be undone from
// PREPARED without consulting the derived SQLite index or a partial manifest.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getActiveProjectRootReadOnly, workspaceStateFileReadOnly, resolveStateDirNoCreate } = require('../app-paths.cjs');
const { getWorkspaceHashReadOnly } = require('../evidence-snapshot-store.cjs');

const digest = bytes => bytes == null ? null : crypto.createHash('sha256').update(bytes).digest('hex');
const journalPath = () => workspaceStateFileReadOnly('writer-transaction.json');
const lockPath = () => journalPath() + '.lock';
const read = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
const operationId = /^\d{8}-\d{9}_[a-f0-9]{4}_[a-zA-Z0-9_-]+$/;
const locked = message => Object.assign(new Error(message), { statusCode:503, code:'WORKSPACE_RECOVERY_REQUIRED' });

function writeDurable(file, data) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, data, { flag:'wx', flush:true, mode:0o600 });
    require('../atomic-rename.cjs').renameSyncWithRetry(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function assertTarget(file) {
  const roots = [getActiveProjectRootReadOnly(), resolveStateDirNoCreate()];
  for (const root of roots) {
    const rel = path.relative(root, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    let p = root;
    for (const segment of rel.split(path.sep)) {
      p = path.join(p,segment);
      if (fs.lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink()) throw locked('提交路径中含链接。');
    }
    return;
  }
  throw locked('提交目标不属于当前工作区。');
}

function isStaleLock(file) {
  let owner;
  try { owner = JSON.parse(read(file)); } catch { return false; }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid,0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

function exclusive(fn, recovering = false) {
  const file = lockPath();
  fs.mkdirSync(path.dirname(file),{recursive:true});
  if (recovering && fs.existsSync(file) && isStaleLock(file)) {
    // Only a recovery pass may evict a dead process. Claim its lock atomically.
    const claim = file + '.repair';
    try { fs.writeFileSync(claim,JSON.stringify({pid:process.pid}),{flag:'wx'}); }
    catch { throw locked('其他进程正在处理写入恢复。'); }
    try { if (isStaleLock(file)) fs.unlinkSync(file); }
    finally { fs.unlinkSync(claim); }
  }
  try { fs.writeFileSync(file, JSON.stringify({pid:process.pid}), {flag:'wx',flush:true}); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Object.assign(new Error('工作区正在提交，请稍后重试。'), {statusCode:409,code:'WRITER_BUSY'});
  }
  try {
    if (!recovering && fs.existsSync(journalPath())) throw locked('上次写入未完成，请先恢复。');
    return fn();
  } finally { try { fs.unlinkSync(file); } catch {} }
}

function prepare(id, files) {
  if (!operationId.test(id)) throw new Error('无效提交编号。');
  const keys = new Set();
  const changes = files.map(f => {
    const target = path.resolve(f.path);
    assertTarget(target);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (keys.has(key)) throw new Error('同一批次含重复写入目标，请合并后再试。');
    keys.add(key);
    const before = read(target);
    if ((f.existedBefore === false && before != null) ||
        (f.existedBefore !== false && typeof f.before === 'string' && digest(before) !== digest(f.before))) {
      throw Object.assign(new Error('写入前原件已变化。'),{statusCode:409,code:'CONFLICT_MODIFIED'});
    }
    return { target, before:before?.toString('base64') ?? null, sha256Before:digest(before),
      sha256After:f.deleteAfter ? null : digest(f.after) };
  });
  const journal = { schema:1, state:'PREPARED', id, pid:process.pid, workspaceRoot:getActiveProjectRootReadOnly(),
    workspaceHash:getWorkspaceHashReadOnly(), backup:'backups/' + id, changes };
  writeDurable(journalPath(),JSON.stringify(journal));
  return journal;
}

function finish(journal) {
  for (const item of journal.changes) {
    if (digest(read(item.target)) !== item.sha256After) throw locked('原件提交校验不一致，请恢复后再试。');
  }
  writeDurable(journalPath(),JSON.stringify({...journal,state:'COMMITTED'}));
  // A crash or a failed unlink here is safe. Recovery will keep the new sources.
  try { fs.unlinkSync(journalPath()); } catch {}
}

function inspect() {
  if (!fs.existsSync(journalPath())) return null;
  let journal;
  try { journal = JSON.parse(read(journalPath())); } catch {}
  return { degraded:true, state:'writer_' + (journal?.state || 'corrupt').toLowerCase(),
    txId:journal?.id || null, preRestoreBackupId:journal?.id || null,
    workspaceHash:getWorkspaceHashReadOnly(), rollbackStatus:'in_progress',
    error:'上次写入尚未完成，请在恢复入口重试。原件与日志不一致时需核对后再恢复。' };
}

function resolveJournal() {
  if (!fs.existsSync(journalPath())) return {ok:true,recovered:false,reason:'no_journal'};
  const tx = JSON.parse(read(journalPath()));
  if (tx.schema !== 1 || !operationId.test(tx.id) || tx.workspaceHash !== getWorkspaceHashReadOnly() ||
      path.relative(getActiveProjectRootReadOnly(),tx.workspaceRoot) !== '' ||
      !['PREPARED','COMMITTED'].includes(tx.state) || !Array.isArray(tx.changes) || !tx.changes.length) {
    throw locked('写入日志损坏或工作区不一致。');
  }
  const committed = tx.state === 'COMMITTED';
  const file = path.join(resolveStateDirNoCreate(),'backups',tx.id,'manifest.json');
  assertTarget(file);
  if (committed || fs.existsSync(file)) {
    const m = JSON.parse(read(file));
    if (m?.operationId !== tx.id || m?.workspaceHash !== tx.workspaceHash) throw locked('写入日志与快照不一致。');
  }
  for (const item of tx.changes) {
    assertTarget(item.target);
    const actual = digest(read(item.target));
    const original = item.before == null ? null : Buffer.from(item.before,'base64');
    if (digest(original) !== item.sha256Before ||
        (actual !== item.sha256After && (committed || actual !== item.sha256Before))) {
      throw locked('检测到日志之外的修改，已保留现场并停止自动覆盖。');
    }
  }
  if (!committed) {
    for (const item of tx.changes.reverse()) {
      const actual = digest(read(item.target));
      if (actual === item.sha256Before) continue;
      if (actual !== item.sha256After) throw locked('恢复期间原件发生变化。');
      if (item.before == null) fs.unlinkSync(item.target);
      else writeDurable(item.target,Buffer.from(item.before,'base64'));
      if (digest(read(item.target)) !== item.sha256Before) throw locked('原件回滚未能通过校验。');
    }
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.unlinkSync(journalPath());
  return {ok:true,recovered:true,committed,txId:tx.id,preRestoreBackupId:tx.id};
}

function recover() {
  if (!fs.existsSync(journalPath()) && !fs.existsSync(lockPath())) return null;
  return exclusive(resolveJournal,true);
}
module.exports = { exclusive, prepare, finish, inspect, resolveJournal, recover };
