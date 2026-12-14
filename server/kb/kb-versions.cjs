'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const { parseIntelCutoff } = require('../replay-time.cjs');
const sha = v => createHash('sha256').update(v).digest('hex');
const fileOf = dir => path.join(dir, 'events', 'versions.jsonl');

function instant(value) {
  if (!value) return NaN;
  if (value instanceof Date) return +value;
  if (typeof value === 'number') return value;
  let s = String(value).trim();
  if (/^\d{4}-\d\d-\d\d$/.test(s)) s += 'T23:59:59.999+08:00';
  if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s)) s += '+08:00';
  return Date.parse(s);
}

function history(dir, raw) {
  const f = fileOf(dir);
  const rows = (raw ?? (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')).split(/\r?\n/).filter(Boolean);
  const prev = new Map();
  return rows.map(line => {
    const row = JSON.parse(line);
    const old = prev.get(row.id);
    if (!row.id || row.revision !== (old?.revision || 0) + 1 ||
        row.previous !== (old?.sha256 || null) || row.sha256 !== sha(row.content ?? '') ||
        (row.deleted ? row.content !== null : parseFrontmatter(row.content).frontmatter.id !== row.id)) {
      throw new Error('版本链校验失败 ' + row.id);
    }
    prev.set(row.id, row);
    return row;
  });
}

// Archived observations belong to a separate read-only stream. Their identifiers
// and time bounds come from the archived members, never from today's registry.
const reject = () => { throw new Error('历史归档清单或版本校验失败，拒绝回放'); };
function historicalVersions(dir) {
  const events = path.join(dir,'events');
  const manifestFile = path.join(events,'historical-versions.manifest.json');
  const versionsFile = path.join(events,'historical-versions.jsonl');
  if (!fs.existsSync(manifestFile) && !fs.existsSync(versionsFile)) return [];
  if (!fs.existsSync(manifestFile) || !fs.existsSync(versionsFile)) reject();
  return validateHistoricalArchive(fs.readFileSync(versionsFile,'utf8'),fs.readFileSync(manifestFile,'utf8'));
}

function validateHistoricalArchive(raw, manifestText) {
  if (typeof raw !== 'string' || typeof manifestText !== 'string') reject();
  const manifest = JSON.parse(manifestText);
  const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
  if (manifest.schema !== 1 || manifest.sha256 !== sha(raw) ||
      !Array.isArray(manifest.sources) || !manifest.sources.length) reject();
  const members = new Map();
  const known = new Set();
  for (const src of manifest.sources) {
    const at = parseIntelCutoff(src.completedAt);
    if (!at || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(src.completedAt) ||
        !digest(src.manifestSha256) || !digest(src.archiveSha256) ||
        !Array.isArray(src.members) || !src.members.length) reject();
    for (const m of src.members) {
      const typed = /^(M|C|CF):(\d{2,3})$/.exec(m.id);
      if (!typed || !Number(typed[2]) || (typed[1] !== 'CF' && typed[2].length !== 3) || !digest(m.sha256)) reject();
      const [,prefix,num] = typed;
      const kind = { M:'methodology', C:'cognition', CF:'conflicts' }[prefix];
      const key = src.manifestSha256 + '/' + m.id;
      const observation = m.id + '/' + at.instant;
      if (members.has(key) || known.has(observation) ||
          m.path !== 'kb/cards/' + kind + '/' + prefix + '-' + num + '.md') reject();
      members.set(key,{src,m,at});
      known.add(observation);
    }
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const { id, content, manifestSha256 } = JSON.parse(line);
    const key = manifestSha256 + '/' + id;
    const item = members.get(key);
    if (!item || typeof content !== 'string') reject();
    const { src, m, at } = item;
    const fm = parseFrontmatter(content).frontmatter;
    if (fm.id !== id || sha(content) !== m.sha256 || Buffer.byteLength(content) !== m.bytes) reject();
    members.delete(key);
    rows.push({ id, content, sha256:m.sha256, deleted:false, knownFrom:src.completedAt,
      validFrom:fm.valid_from || fm.event_date || null, validUntil:fm.valid_until || null,
      precision:'archived', manifestSha256, archiveSha256:src.archiveSha256, member:m.path, at });
  }
  if (members.size) reject();
  return rows.sort((a,b) => a.at.instant < b.at.instant ? -1 : a.at.instant > b.at.instant ? 1 : 0);
}

function readVersionsAt(dir, cutoff) {
  const at = parseIntelCutoff(cutoff instanceof Date || typeof cutoff === 'number'
    ? new Date(cutoff).toISOString() : cutoff);
  if (!at) throw new Error('无效回放时点');
  const result = new Map();
  const archived = new Set();
  for (const {at:seen,...row} of historicalVersions(dir)) {
    archived.add(row.id);
    if (!result.has(row.id)) result.set(row.id,{id:row.id,content:null});
    if (seen.instant > at.instant) continue;
    // A snapshot can establish the text on that day. It does not establish
    // that the card remained unchanged on a later unobserved day.
    const valid = !row.validFrom || parseIntelCutoff(row.validFrom)?.instant <= at.instant;
    result.set(row.id, seen.day === at.day && valid ? row : {id:row.id,content:null});
  }
  for (const row of history(dir)) {
    if (!result.has(row.id)) result.set(row.id, { id: row.id, content: null });
    // A captured legacy update day cannot supersede authenticated history.
    if (archived.has(row.id) && row.precision === 'legacy-declared') continue;
    if (parseIntelCutoff(row.knownFrom)?.instant <= at.instant &&
        (!row.validFrom || parseIntelCutoff(row.validFrom)?.instant <= at.instant)) result.set(row.id, row);
  }
  return result;
}

// Add the exact preimage and postimage to the same atomic file set as the card.
function appendRevisionPlan(plan, dir, now = new Date().toISOString()) {
  if (!dir || !plan?.files || plan.files.kb_versions) return;
  require('./kb-governance.cjs').journalRecords(plan,dir,now);
  if (plan.action === 'kb.reviewClaims') {
    const { id, revision } = plan.reviewTarget || {};
    const record = require('./kb-governance.cjs').inspect(dir, 'claims', id);
    if (record.revision !== revision) throw Object.assign(new Error('复核时卡片已变化'), { statusCode: 409 });
  }
  const targets = Object.values(plan.files).filter(f => f?.path &&
    /^(?:cards[\\/](?:methodology|cognition|conflicts)[\\/]|topics[\\/]T-)[^\\/]+\.md$/i.test(path.relative(dir, f.path)) &&
    (f.before !== f.after || f.deleteAfter));
  if (!targets.length) return;
  const file = fileOf(dir);
  const existedBefore = fs.existsSync(file);
  const before = existedBefore ? fs.readFileSync(file, 'utf8') : '';
  const previous = new Map(history(dir, before).map(row => [row.id, row]));
  const extra = [];
  for (const f of targets) {
    const pre = parseFrontmatter(f.before || '').frontmatter;
    const post = parseFrontmatter(f.after || '').frontmatter;
    const id = pre.id || post.id;
    if (!id || (!f.deleteAfter && post.id !== id)) throw new Error('禁止修改版本身份 ' + id);
    const push = (content, fm, legacy) => {
      const old = previous.get(id);
      const known = [fm.ingested_at, fm.publish_date, fm.updated_at, fm.created_at].filter(Boolean);
      const recorded = known.map(instant);
      const knownFrom = legacy ? (known.length && recorded.every(Number.isFinite)
        ? new Date(Math.max(...recorded)).toISOString() : null) : now;
      const row = { schema: 1, kind: 'CardRevision', id, revision: (old?.revision || 0) + 1,
        sha256: sha(content ?? ''), previous: old?.sha256 || null, content, deleted: content === null,
        knownFrom, recordedAt: now, validFrom: fm.event_date || fm.valid_from || null,
        validUntil: fm.valid_until || null, precision: legacy ? 'legacy-declared' : 'committed',
        reason: legacy ? 'capture' : plan.action, operationId: plan.operationId || null };
      extra.push(JSON.stringify(row));
      previous.set(id, row);
    };
    const prev = previous.get(id);
    const manual = s => String(s).replace(/^<!-- AUTO-GENERATED:START -->[\s\S]*?^<!-- AUTO-GENERATED:END -->/m, '')
      .replace(/^(status|last_card_event_at|member_count_snapshot|member_version_hash|dirty_since):[^\n]*\n/gm, '').replace(/\r\n/g, '\n');
    const derived = /^T[:-]/.test(id) && prev && manual(prev.content) === manual(f.before);
    const restoring = String(plan.action).startsWith('restore_') && !f.before;
    if (prev && (prev.deleted ? !restoring : prev.sha256 !== sha(f.before || '') && !derived)) {
      throw new Error('原件偏离版本链或编号已注销 ' + id);
    }
    if (!prev && f.before) push(f.before, pre, true);
    push(f.deleteAfter ? null : f.after, f.deleteAfter ? {} : post, false);
  }
  const after = before + (before && !before.endsWith('\n') ? '\n' : '') + extra.join('\n') + '\n';
  plan.files.kb_versions = { path: file, label: 'kb/events/versions.jsonl', backupFileName: 'kb__events__versions.jsonl',
    existedBefore, before, after, versionBefore: sha(before), versionAfter: sha(after) };
}
module.exports = { history, historicalVersions, validateHistoricalArchive, readVersionsAt, appendRevisionPlan, instant };
