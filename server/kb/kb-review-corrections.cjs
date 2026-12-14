'use strict';

// Corrections are a separate, dated annotation on an existing event. The
// score ledger, independent evidence counts and original event stay immutable.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sha = text => createHash('sha256').update(text).digest('hex');
const score = n => Number.isFinite(n) && n >= 0 && n <= 1;
const validHash = s => /^[a-f0-9]{64}$/.test(s || '');

function correctedHistory(events, log, annotations, asOf = Date.now()) {
  const at = typeof asOf === 'string' ? Date.parse(asOf) : Number(asOf);
  if (!Number.isFinite(at)) throw new TypeError('历史更正需提供有效截止时刻');
  const originals = new Map(), updates = new Map(), ids = new Set();
  for (const text of log.split(/\r?\n/)) {
    if (!text.trim()) continue;
    const row = JSON.parse(text);
    originals.set(row.event_id, originals.has(row.event_id) ? null : { row, hash: sha(text) });
  }
  for (const text of annotations.split(/\r?\n/)) {
    if (!text.trim()) continue;
    const c = JSON.parse(text);
    const when = Date.parse(c.recorded_at);
    if (!Number.isFinite(when) || !/(?:Z|[+-]\d\d:\d\d)$/.test(c.recorded_at)) throw new Error('更正登记时间无效');
    if (when > at) continue;
    const key = c.target_event_id;
    const orig = originals.get(key);
    if (c.schema !== 1 || c.kind !== 'historical_score_correction' || !c.correction_id ||
        ids.has(c.correction_id) || updates.has(key) || !orig || !key ||
        orig.hash !== c.target_sha256 || orig.row.card_id !== c.card_id || orig.row.date !== c.date ||
        orig.row.legacy_score_after != null || orig.row.legacy_delta !== 0 ||
        !score(c.before) || !score(c.after) || !Number.isFinite(c.delta) ||
        Math.abs(c.after - c.before - c.delta) > 1e-8 || c.current_delta !== 0 ||
        c.evidence_verified !== false || c.purpose !== 'correction' || c.approved !== true ||
        !Array.isArray(c.sources) || c.sources.length < 2 || new Set(c.sources.map(s=>s?.path)).size < 2 || c.sources.some(s =>
          !s?.path || !Number.isSafeInteger(s.line) || s.line <= 0 || !validHash(s.sha256) || !validHash(s.line_sha256))) {
      throw new Error('历史更正重复、缺少审核依据或原事件不匹配');
    }
    ids.add(c.correction_id);
    updates.set(key,c);
  }
  return events.map(e => {
    const c = updates.get(e.event_id);
    if (!c) return e;
    if (e.card_id !== c.card_id || e.date !== c.date) throw new Error('更正目标与原记录不一致');
    return { ...e, historicalCorrection: {
      id:c.correction_id, recordedAt:c.recorded_at, before:c.before, after:c.after, delta:c.delta,
      currentDelta:0, evidenceVerified:false, sources:c.sources
    } };
  });
}

function annotateHistory(kbDir, events, asOf) {
  const file = path.join(kbDir,'events','review-corrections.jsonl');
  events = events.map(({ historicalCorrection, ...event }) => event);
  if (!fs.existsSync(file)) return events;
  return correctedHistory(events,fs.readFileSync(path.join(kbDir,'events','review-log.jsonl'),'utf8'),
    fs.readFileSync(file,'utf8'),asOf);
}
module.exports = { correctedHistory, annotateHistory };
