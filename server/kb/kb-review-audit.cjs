'use strict';
const { createHash } = require('node:crypto');
const { projectReviewEvent } = require('./kb-review.cjs');
const digest = s => createHash('sha256').update(s).digest('hex');
const clean = s => typeof s === 'string' ? s.normalize('NFKC').trim().toLowerCase() : '';
const bucket = /^ec-(?:\d{4}-\d\d-daily|undated)$/;
const verdicts = new Set(['confirmed','falsified','verified_pass','verified_fail','partial']);
function instant(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v)) return NaN;
  const day = new Date(v.slice(0,10));
  return Number.isFinite(+day) && day.toISOString().startsWith(v.slice(0,10)) ? Date.parse(v) : NaN;
}

function interval(ev) {
  const w = ev.verification_window;
  const start = instant(w?.start), end = instant(w?.end);
  return start <= end ? { start, end, series: clean(w.series) } : null;
}

// Legacy frontmatter is a declaration. Expose an independent, recomputable
// count and never infer a forward observation from the event date alone.
function describe(ev, created) {
  const r = projectReviewEvent(ev);
  const note = r.note || r.raw_line || '';
  const inherited = note.match(/承旧库\s*(\d{1,3})/);
  const anchor = note.match(/台账\s*(#[\da-zA-Z]+)/);
  const beforeCard = !!(created && r.date && r.date < created.slice(0,10));
  const legacyRef = r.legacy_ref || (inherited ? {
    card:'旧库:'+inherited[1].padStart(3,'0'), ledger:anchor?.[1] || null,
    sourceLine:r.source_line || null, excerpt:r.raw_line || note
  } : null);
  return { ...r, beforeCard, legacy_ref:legacyRef, recorded_at:r.recorded_at || null,
    origin:r.origin || (legacyRef ? 'inherited' : beforeCard || r.purpose==='backfill' ? 'backfill' : 'legacy_unknown'),
    as_known_at:r.as_known_at || null, prospective_frozen:false, cluster:null };
}

function backdated(r) {
  return ['backfill','historical_correction','correction','replay','inherited'].includes(r.purpose) ||
    ['backfill','historical_correction','correction','replay','inherited'].includes(r.origin) ||
    Boolean(r.legacy_ref || r.legacyRef || r.replayCutoff || r.replay_cutoff) ||
    /历史回溯|历史回填|事后补录|追溯补记|纠错|勘误|更正原记录/.test([r.note,r.raw_label,r.reason].join(' '));
}
function keyFor(r) {
  if (backdated(r) || r.event_type!=='independent_verification' || !r.evidence_verified ||
      !verdicts.has(r.verdict) || !clean(r.ledger_ref) || !clean(r.evidence_chain_id) ||
      !clean(r.event_cluster_id) || !clean(r.source_family_id) || bucket.test(clean(r.evidence_chain_id)) ||
      bucket.test(clean(r.event_cluster_id)) || ['backfill','correction','observation','historical_correction'].includes(r.purpose)) return null;
  return { family: clean(r.original_source_family_id) || clean(r.source_family_id),
    fact:clean(r.event_cluster_id), announcement:clean(r.announcement_id),
    chain:clean(r.evidence_chain_id), anchor:clean(r.ledger_ref), window:interval(r) };
}
function same(a,b) {
  if (!a || !b) return false;
  if (a.fact===b.fact || a.chain===b.chain || (a.announcement && a.announcement===b.announcement)) return true;
  if (a.anchor===b.anchor && a.family===b.family) return true;
  const x=a.window,y=b.window;
  if (!x || !y || x.start>y.end || y.start>x.end) return false;
  return (x.series && y.series) ? x.series===y.series : a.family===b.family;
}

function freezeHash(record) {
  const { freezeHash:ignored, ...data } = record;
  return digest(JSON.stringify(data));
}
function boundDesign(h,cardId) {
  const design=h.validation;
  if (!design || design.card!==cardId || !/^M:\d{3}$/.test(cardId) ||
      !h.claim || !h.verifyMethod || !h.falsifier || !/^\d{4}-\d\d-\d\d$/.test(h.deadline)) return null;
  const w=interval({verification_window:design});
  const due=instant(h.deadline+'T23:59:59.999+08:00');
  if (!w?.series || !(w.end <= due && due-w.end < 86400000)) return null;
  return w;
}
function eligible(e,key,snapshots) {
  if (!key?.window || !key.window.series || e.beforeCard || e.legacy_ref || e.origin!=='workbench' ||
      !['confirmed','falsified','verified_pass','verified_fail'].includes(e.verdict)) return false;
  const d = snapshots.get(e.decision_id);
  if (!Number.isFinite(instant(e.date+'T00:00:00+08:00')) ||
      !d || d.replayCutoff || d.action!=='ledger.createJudgment' || d.scope!=='submitted_manifest' || d.kind!=='DecisionSnapshot' || !d.operationId || !d.recordId || d.freezeHash!==freezeHash(d)) return false;
  const frozen=instant(d.recordedAt), known=instant(e.as_known_at), saved=instant(e.recorded_at);
  if (!(frozen < key.window.start && key.window.end <= known && known <= saved)) return false;
  const h=d.hypotheses?.find(v=>digest(JSON.stringify(v))===e.hypothesis_hash);
  const design=h && boundDesign(h,e.card_id);
  if (!design || design.start!==key.window.start || design.end!==key.window.end ||
      design.series!==key.window.series || e.date<h.deadline ||
      e.date>new Date(known+28800000).toISOString().slice(0,10)) return false;
  return !!d.cited?.some(c=>c.id===e.card_id && c.revision===e.decision_revision && c.spanId &&
    /^[a-f0-9]{64}$/.test(c.revision) && d.evidence?.some(x=>x.id===c.id && x.spanId===c.spanId &&
      x.revision===c.revision && x.role==='claim' && x.support));
}

function auditReviews(raw,created,records=[]) {
  const events=raw.map(x=>describe(x,created));
  const keys=events.map(keyFor);
  const snapshots=new Map(records.filter(r=>r.kind==='DecisionSnapshot').map(r=>[r.recordId,r]));
  const parent=events.map((_,i)=>i);
  function root(i) {
    while (parent[i]!==i) {parent[i]=parent[parent[i]]; i=parent[i];}
    return i;
  }
  // Compute connected components, including transitive overlaps. A different
  // retelling date or market label never splits one underlying announcement.
  keys.forEach((k,i)=>{
    if(!k) return;
    for(let j=0;j<i;j++) if(events[i].card_id===events[j].card_id && same(k,keys[j])) parent[root(i)]=root(j);
  });
  const groups=new Map();
  events.forEach((r,i)=>{
    if(!keys[i]) {r.independence='unknown'; return;}
    const group=root(i);
    if (!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(i);
  });
  let verifiedIndependentCount=0,forwardCount=0,hits=0,conflicting=0;
  for(const members of groups.values()){
    const cluster=digest(JSON.stringify(members.map(i=>events[i].event_id).sort()));
    const outcomes=new Set(members.map(i=>['confirmed','verified_pass'].includes(events[i].verdict)?'pass':
      events[i].verdict==='partial'?'partial':'fail'));
    const disputed=outcomes.size!==1;
    if(disputed) conflicting++;
    // Missing windows remain declared chains for old clients, never audited samples.
    const complete=members.every(i=>keys[i].window?.series);
    if(complete && !disputed) verifiedIndependentCount++;
    for (const i of members) {
      const e=events[i];
      e.cluster=cluster;
      e.independence=disputed?'conflict':!complete?'unknown':members.length>1?'shared':'independent';
      e.prospective_frozen=complete && !disputed && eligible(e,keys[i],snapshots);
    }
    if (members.some(i=>events[i].prospective_frozen)) {
      forwardCount++;
      if(outcomes.has('pass')) hits++;
    }
  }
  const count=f=>events.filter(f).length;
  return { events, audit:{ declaredClusters:groups.size, verifiedIndependentCount, conflicting,
    unknown:count(e=>e.independence==='unknown'), beforeCard:count(e=>e.beforeCard),
    inherited:count(e=>e.legacy_ref), missingRecordedAt:count(e=>!Number.isFinite(instant(e.recorded_at))),
    missingKnownAt:count(e=>!Number.isFinite(instant(e.as_known_at))), forwardCount,hits,
    hitRate:forwardCount ? hits/forwardCount : null } };
}
module.exports={ backdated, boundDesign, auditReviews, freezeHash, keyFor, same, instant, interval };
