'use strict';

const crypto = require('node:crypto');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const hash = raw => crypto.createHash('sha256').update(raw).digest('hex');
const lf = raw => raw.replace(/\r\n?/g, '\n');

function conflict(message) {
  return Object.assign(new Error(message), { statusCode: 409, code: 'CONFLICT_MODIFIED' });
}

function checkSource(before, expected) {
  if (!expected || hash(before) !== expected) throw conflict('原件版本缺失或已更新，请重新打开原件并核对差异。');
}

function documentParts(raw) {
  const match = /^\uFEFF?---[ \t]*(\r?\n)[\s\S]*?^---[ \t]*(?:\r?\n|$)/m.exec(raw);
  if (!match || match.index) throw conflict('无法安全定位原件头部。');
  return { head: match[0], eol: match[1], body: raw.slice(match[0].length) };
}

// Surgical scalar patches keep comments, block syntax, field order and unknown extensions intact.
function patchScalars(raw, fields) {
  let { head, eol, body } = documentParts(raw);
  for (const [key, value] of Object.entries(fields)) {
    const rows = [...head.matchAll(new RegExp('^' + key + '[ \\t]*:[^\\r\\n]*', 'gm'))];
    const line = key + ': ' + JSON.stringify(value);
    if (rows.length > 1) throw conflict('头部字段重复，须先核对 ' + key);
    if (rows.length === 0) head = head.slice(0, head.lastIndexOf('---')) + line + eol + head.slice(head.lastIndexOf('---'));
    else {
      const row = rows[0];
      const comment = row[0].match(/[ \t]+#.*$/)?.[0] || '';
      head = head.slice(0, row.index) + line + comment + head.slice(row.index + row[0].length);
    }
  }
  return head + body;
}

function sections(raw) {
  const marks = [...raw.matchAll(/^ {0,3}##[ \t]+([^\r\n]+)\r?$/gm)];
  return marks.map((m,i) => ({ title: m[1], start: m.index, end: marks[i + 1]?.index ?? raw.length }));
}

function editCard(before, payload, date, expectedId) {
  checkSource(before, payload.expectedTargetSha256);
  const incoming = String(payload.rawMarkdown ?? '');
  if (lf(before) === lf(incoming)) return before;
  const original = documentParts(before);
  const proposed = documentParts(incoming);
  const fm = parseFrontmatter(before).frontmatter;
  if (fm.id !== expectedId || lf(original.head) !== lf(proposed.head)) {
    throw conflict('只允许修订正文。卡号、评级、可信度和其他头部字段需走专门操作。');
  }
  if (fm.status === 'revoked' || fm.card_kind === 'tombstone') throw conflict('撤销记录只读。');
  const oldParts = sections(original.body);
  const newParts = sections(proposed.body);
  if (!oldParts.length || oldParts.length !== newParts.length ||
      lf(original.body.slice(0, oldParts[0].start)) !== lf(proposed.body.slice(0, newParts[0].start))) {
    throw conflict('请保留所有原始章节、顺序和前言。');
  }
  // Preserve bytes verbatim outside explicitly edited sections, including files with mixed line endings.
  let body = original.body;
  for (let i = oldParts.length - 1; i >= 0; i--) {
    const part = oldParts[i];
    const next = newParts[i];
    const incomingBlock = proposed.body.slice(next.start, next.end);
    if (part.title !== next.title) throw conflict('原始章节标题不可更改。');
    if (lf(original.body.slice(part.start, part.end)) === lf(incomingBlock)) continue;
    if (!/^(核心论断|逻辑链条|适用条件|失效信号|历史案例|来源|事实与要点|客观事实|产业含义|A股映射|失效与更新条件|附注与补充字段)(?:（[^）]+）)?$/.test(part.title)) {
      throw conflict('增订、留档及未知章节只读，请通过相应操作维护。');
    }
    if (!incomingBlock.slice(incomingBlock.indexOf('\n') + 1).trim() || !incomingBlock.includes('\n')) throw conflict('不能清空原有章节。');
    body = body.slice(0, part.start) + lf(incomingBlock).replace(/\n/g, original.eol) + body.slice(part.end);
  }
  return patchScalars(original.head + body, { updated_at: date });
}

function topicRegion(raw) {
  const { frontmatter: fm } = parseFrontmatter(raw);
  if (fm.topic_kind === 'meta_router' || /^T[:-]regime-router$/i.test(fm.id || '')) return null;
  const { head, body } = documentParts(raw);
  const autoStart = [...body.matchAll(/^<!-- AUTO-GENERATED:START -->\r?$/gm)];
  const autoEnd = [...body.matchAll(/^<!-- AUTO-GENERATED:END -->\r?$/gm)];
  if (autoStart.length !== 1 || autoEnd.length !== 1 || autoStart[0].index >= autoEnd[0].index) return null;
  const prefix = body.slice(0, autoStart[0].index);
  const titles = [...prefix.matchAll(/^## 一、[^\r\n]*\r?\n/gm)];
  if (titles.length !== 1) return null;
  const start = titles[0].index + titles[0][0].length;
  const tail = prefix.slice(start);
  const boundary = tail.search(/^ {0,3}(?:#{1,6}(?=[ \t\r\n]|$)|<!--)|<!--/m);
  // A boundary in the middle of a line or an alternate header syntax is
  // ambiguous. Keep the topic readable but require manual review before save.
  if ((boundary > 0 && tail[boundary - 1] !== '\n') ||
      /^ {0,3}(?:===+|---+)[ \t]*\r?$/m.test(boundary < 0 ? tail : tail.slice(0,boundary))) return null;
  const content = boundary < 0 ? tail : tail.slice(0, boundary);
  const leading = content.match(/^\s*/)[0].length;
  const trimmed = content.trim();
  return { start: head.length + start + leading, end: head.length + start + leading + trimmed.length, summary: trimmed };
}

function topicDetails(raw) {
  const { frontmatter: fm } = parseFrontmatter(raw);
  let region;
  try { region = topicRegion(raw); } catch { region = null; }
  return { memberVersionHash:fm.member_version_hash || '',dirtySince:fm.status === 'dirty' ? fm.dirty_since || null : null,
    expectedTargetSha256: hash(raw), editableSummary: Boolean(region), topicKind: fm.topic_kind || 'industry',
    ...(region ? { consensusSummary: region.summary } : {}) };
}

function editTopic(before, summary, expected, stamp) {
  const region = topicRegion(before);
  if (!region) throw conflict('总控路由或章节边界不明确，不能通过共识编辑覆盖。');
  checkSource(before, expected);
  const text = lf(String(summary || '')).trim().replace(/^## 一、[^\n]*\n/, '').trim();
  if (!text || /^ {0,3}#{1,6}(?:\s|$)|<!--|-->/m.test(text)) throw conflict('摘要须为非空正文，不能包含章节标题或区块标记。');
  if (text === lf(region.summary)) return before;
  const { eol } = documentParts(before);
  const after = before.slice(0, region.start) + text.replace(/\n/g, eol) +
    (region.start === region.end ? eol + eol : '') + before.slice(region.end);
  return patchScalars(after, { status: 'synced', last_synthesized_at: stamp, dirty_since:null });
}

module.exports = { hash, patchScalars, editCard, editTopic, topicDetails, checkSource, conflict };
