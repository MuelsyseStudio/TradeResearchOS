'use strict';
// Only an explicit score context can authorize a legacy score observation.
// The observed number does not establish that the research is independently valid.
function parseReviewVerdict(text) {
  const s = String(text || '').normalize('NFKC').replace(/\*\*/g,'');
  const score = '(0(?:\\.\\d+)?|1(?:\\.0+)?)';
  const boundary = '(?![\\d.]|\\s*(?:[%‰万亿点倍板元个百股手基厘]|[a-zA-Z]))';
  const cue = '(?:可信度|置信度|评分|分数|调分|验证为真|验证通过|证伪回撤|验证为假|证伪|论据降级|可信度上调|可信度下调)';
  const start = cue + '\\s*[:(]?\\s*';
  const transition = score + '\\s*(?:→|->|至)\\s*' + score + boundary;
  const arrow = s.match(new RegExp(start + transition)) ||
    s.match(new RegExp('(?:兑现|验证|闭环[^()。]{0,8}完成)\\s*\\(' + transition + '\\)\\s*——')) ||
    s.match(new RegExp('。' + transition + ',达上限区,封存'));
  const change = s.match(new RegExp(start + '([+\\-])\\s*' + score + boundary + '(?:\\s*至\\s*' + score + boundary + ')?'));
  const hold = s.match(new RegExp('(?:维持现值|维持|现值|仍为|不动)\\s*[:(]?\\s*' + score + boundary +
    '|(?<![\\d.])' + score + '\\s*(?:高位暂停|封存)?(?:维持|不动|不上调|不调整|暂停上调)'));
  const verified = s.match(/验证\(\+([01]\.\d+)至(0\.\d+|1)\)——/);
  let delta = 0;
  let after = hold ? Number(hold[1] || hold[2]) : null;
  if (arrow) {
    after = Number(arrow[2]);
    delta = Number((after - Number(arrow[1])).toFixed(6));
  } else if (verified && !hold) {
    delta = Number(verified[1]);
    after = Number(verified[2]);
  } else if (change && !hold) {
    delta = Number(change[1] + change[2]);
    after = change[3] === undefined ? null : Number(change[3]);
  }
  if (hold && delta && after !== Number(hold[1] || hold[2])) {
    return { verdict:'note_only', legacy_delta:0, legacy_score_after:null, review_required:'contradictory_score' };
  }
  let verdict = 'hold_boundary';
  if (/历史回溯|回填|事后补录/.test(s)) verdict = 'note_only';
  else if (/证伪回撤|验证为假|验证证伪/.test(s) && delta < 0) verdict = 'falsified';
  else if (/验证为真|验证通过/.test(s) && delta > 0) verdict = 'confirmed';
  else if (/不适用|不计验证|自滤|无场景/.test(s)) verdict = 'regime_na';
  else if (/缺口|数据不足/.test(s)) verdict = 'data_gap';
  return { verdict, legacy_delta: delta, legacy_score_after: after };
}

function projectReviewEvent(ev) {
  const migrated = /^EC-(?:\d{4}-\d\d-DAILY|UNDATED)$/.test(ev.evidence_chain_id || '') && ev.evidence_verified !== true;
  const note = String(ev.raw_label || '') + ' ' + String(ev.note || ev.raw_line || '');
  const historical = /历史回溯|回填|事后补录/.test(note);
  const observed = migrated && ev.verdict !== 'note_only' ? parseReviewVerdict(note) : {};
  return { ...ev, ...observed, ...(migrated ? { evidence_verified: false, evidence_chain_id: '',
    original: { delta: ev.legacy_delta, score: ev.legacy_score_after, verdict: ev.verdict, chain: ev.evidence_chain_id } } : {}),
    recorded_at: ev.recorded_at || ev.created_at || null,
    purpose: ev.purpose || (historical ? 'backfill' : /纠错|勘误|更正/.test(note) ? 'correction' :
      ev.verdict === 'note_only' ? 'observation' : ev.evidence_verified === true ? 'validation' :
        (observed.legacy_delta ?? ev.legacy_delta) ? 'adjustment' : 'observation') };
}
module.exports = { parseReviewVerdict, projectReviewEvent };
