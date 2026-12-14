'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { evidenceForText, hash } = require('./kb-evidence.cjs');
const { parseFrontmatter } = require('./kb-yaml.cjs');
const { history } = require('./kb-versions.cjs');
const { projectReviewEvent } = require('./kb-review.cjs');
const sourceCheck = require('./kb-source-check.cjs');

const read = p => fs.readFileSync(p,'utf8');
const rows = (dir,key) => {
  const p = path.join(dir,'events',key+'.jsonl');
  return fs.existsSync(p) ? read(p).split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s)) : [];
};
const conflict = message => Object.assign(new Error(message),{statusCode:409});
function load(dir,id) {
  if (!/^(?:[MC]:\d{3}|CF:\d{2})$/.test(id)) throw conflict('需要完整、含库别的卡号');
  const group = { M:'methodology', C:'cognition', CF:'conflicts' }[id.split(':')[0]];
  const file = path.join(dir,'cards',group,id.replace(':','-')+'.md');
  if (!fs.existsSync(file)) throw Object.assign(new Error('未找到卡片 '+id),{statusCode:404});
  const content=read(file);
  const fm=parseFrontmatter(content).frontmatter;
  if (fm.id!==id) throw conflict('卡片与文件身份不符');
  return {content,file,fm};
}

function summarizeImport(input, workspace={}) {
  const summary={added:[],corrections:[],counters:[],duplicates:[],impact:[],gaps:[]};
  const norm=s=>String(s||'').normalize('NFKC').replace(/[\p{P}\s]/gu,'').toLowerCase();
  const existing=[...(workspace?.methodology?.cards||[]),...(workspace?.cognition?.cards||[])];
  const seen=new Map();
  for (const r of [...existing,...(input.newCards||[])]) {
    const title=String(r.title||r.statement||'未命名');
    const text=r.facts||r.coreThesis||r.statement||'';
    const family=r.sourceSha256||r.v2Meta?.sourceSha256||'';
    const keys=[norm(r.title),norm(text)].filter(v=>v.length>=4).map(v=>'content:'+hash(v));
    if (family) keys.push('source:'+family);
    const matched=keys.find(k=>seen.has(k));
    if (!existing.includes(r)) {
      if (matched) summary.duplicates.push(title+' · '+(matched.startsWith('source:')?'同一原件':'同题或重复文字')+' · '+seen.get(matched));
      else summary.added.push(title);
      if (!family || !r.publishDate || !r.claims?.length || !r.coverage || r.coverage.complete===false) summary.gaps.push(title+' · 核对版本、日期、支持句与覆盖率');
      if (/反证|推翻|证伪|相反/.test(text)) summary.counters.push(title);
      summary.impact.push(...(r.topics||[]),...(r.chainNodes||[]));
    }
    for (const k of keys) if (!seen.has(k)) seen.set(k,title);
  }
  for (const r of input.amendments||[]) {
    summary.corrections.push([r.cardId,r.content].join(' · '));
    if (/反证|推翻|证伪|相反/.test(r.content)) summary.counters.push(String(r.content));
    if(r.valid===false) summary.gaps.push('目标无效 '+r.cardId);
    if(r.cardId) summary.impact.push(r.cardId);
  }
  for (const r of input.conflicts||[]) summary.counters.push(String(r.title||r.conflictPoint||r.description||'冲突待裁决'));
  for (const r of input.discarded||[]) summary.gaps.push(String(r.reason||r.title||r));
  summary.gaps.push(...sourceCheck.importWarnings(input));
  for (const key of Object.keys(summary)) summary[key]=[...new Set(summary[key])];
  return summary;
}

function reviewPlan(dir,payload,{todayISO,buildUnifiedDiff}) {
  const {id,revision,decision,claimIds,reason}=payload;
  const {content}=load(dir,id);
  const ev=evidenceForText(content);
  if (revision!==ev.revision) throw conflict('卡片已发生修订，请重新取证');
  if (!['needs_source','disputed','located','rejected'].includes(decision) ||
      !Array.isArray(claimIds) || !claimIds.length || claimIds.length>100 || new Set(claimIds).size!==claimIds.length ||
      typeof reason!=='string' || !reason.trim() || reason.length>2000) throw conflict('需要 1–100 条不同主张及复核理由');
  const p=path.join(dir,'events','governance.jsonl');
  const exists=fs.existsSync(p);
  const before=exists?read(p):'';
  const previous=rows(dir,'governance');
  const date=todayISO();
  const events=claimIds.map(claimId=>{
    const claim=ev.claims.find(c=>c.id===claimId);
    if(!claim) throw conflict('主张不属于本卡本版本');
    const span=ev.spans.find(s=>s.id===claim.spanId);
    const prior=previous.findLast(x=>x.id===id && x.revision===revision && x.claimId===claimId);
    if(prior?.decision===decision && prior.reason===reason.trim()) throw conflict('不能重复登记同一结论');
    return {schema:1,kind:'ClaimReview',id,revision,claimId,spanId:span.id,sourceVersionId:ev.sourceVersion.id,
      previous:prior?.eventId||null,eventId:hash(JSON.stringify([hash(before),id,revision,claimId,decision,reason])),
      decision,reason:reason.trim(),reviewer:'local_user',date,scope:'card_text_only',truth:'unverified'};
  });
  const after=before+(before&&!before.endsWith('\n')?'\n':'')+events.map(e=>JSON.stringify(e)).join('\n')+'\n';
  const label='kb/events/governance.jsonl';
  const item={path:p,label,existedBefore:exists,backupFileName:'kb__events__governance.jsonl',
    before,after,versionBefore:hash(before),versionAfter:hash(after)};
  const summaryBullets=[id+' · 登记 '+events.length+' 条卡面复核，不改原卡、评级和交易规则',reason.trim()];
  return {action:'kb.reviewClaims',reviewTarget:{id,revision},ok:true,kbMode:'v2',date,files:{kb_governance:item},targetIds:[id],
    validationErrors:[],summaryBullets,diffs:[{key:'kb_governance',label,versionBefore:item.versionBefore,
    versionAfter:item.versionAfter,diff:buildUnifiedDiff(before,after,label)}]};
}

function health(dir) {
  const {openKbDatabaseReadOnly,openReadyKbDatabaseReadOnly}=require('./kb-sqlite.cjs');
  const ready=openReadyKbDatabaseReadOnly(dir);
  const {db}=ready.db?ready:openKbDatabaseReadOnly(dir);
  let index=null;
  try {
    if(db) {
      const data=db.prepare('SELECT id,file_path,file_sha256 FROM cards').all();
      const drift=data.filter(c=>{
        const p=path.resolve(dir,c.file_path);
        return !p.startsWith(path.resolve(dir)+path.sep)||!fs.existsSync(p)||hash(read(p))!==c.file_sha256;
      }).map(c=>c.id);
      const meta=Object.fromEntries(db.prepare('SELECT key,value FROM sync_meta').all().filter(r=>/version|generation/.test(r.key)).map(r=>[r.key,r.value]));
      index={cards:data.length,drift,meta,ready:ready.ready,reason:ready.reason||null,
        claims:ready.ready?db.prepare('SELECT count(*) AS n FROM claim_versions').get().n:null};
    }
  } finally {db?.close();}
  const parity=require('./kb-ssot-guard.cjs').checkKbSsotParity({primaryDir:dir});
  const recovery=require('./kb-transaction.cjs').inspect();
  const logs=rows(dir,'review-log');
  const unverifiedDeltas=logs.filter(x=>Number(x.legacy_delta||0)!==Number(projectReviewEvent(x).legacy_delta||0)).length;
  const pdf=require('../report-vision-extractor.cjs');
  const renderer=pdf.findPdfVisionPython();
  return {mode:'v2',index,revisions:history(dir).length,recovery:recovery?.state||null,reviewCount:logs.length,
    unverifiedDeltas,mirror:parity.mirrorActive===false?'disabled':parity.inSync?'synced':'check',
    pdfRenderer:Boolean(renderer),pdfExtractor:pdf.hasPdfRenderer(renderer,true),
    hlg:Boolean(require('../hlg-root.cjs').HLG_ROOT && fs.existsSync(path.join(require('../hlg-root.cjs').HLG_ROOT,'src','pipeline.cjs')))};
}
function citations(record) {
  const keys=new Set();
  for(const [prefix,raw] of [['M',record.referenced?.method],['C',record.referenced?.cognition]]) {
    for(const x of String(raw||'').split(/[,，、;；\s/|]+/)) {
      const n=x.match(/^(?:([CM]):)?(\d{1,3})$/);
      if(n && (!n[1]||n[1]===prefix)) keys.add(prefix+':'+n[2].padStart(3,'0'));
    }
  }
  const unique=new Map();
  for(const r of record.evidence||[]) {
    if(keys.has(r.id)&&r.role==='claim'&&r.support&&r.revision&&r.spanId) unique.set(r.id+'/'+r.spanId,r);
  }
  return [...unique.values()];
}

function inspect(dir,view,id,from,to) {
  if (view==='health') return health(dir);
  let current;
  try {current=load(dir,id);}
  catch(err){
    if(view!=='versions'||err.statusCode!==404||!history(dir).filter(v=>v.id===id).at(-1)?.deleted) throw err;
  }
  const {content='',fm={}}=current||{};
  const ev=evidenceForText(content);
  const reviews=rows(dir,'governance').filter(x=>x.id===id && x.revision===ev.revision);
  if (view==='review') return {id,revision:ev.revision,reviews};
  if (view==='validation') {
    const records=rows(dir,'records');
    const {events,audit}=require('./kb-review-audit.cjs').auditReviews(
      rows(dir,'review-log').filter(x=>x.card_id===id),fm.created_at,records);
    events.sort((a,b)=>String(b.date).localeCompare(String(a.date))||String(b.recorded_at||'').localeCompare(String(a.recorded_at||'')));
    const studies=rows(dir,'validation').filter(e=>e.id===id && e.revision===ev.revision);
    const decisions=records.filter(e=>e.kind==='DecisionSnapshot'&&citations(e).some(r=>r.id===id))
      .map(e=>({id:e.recordId,at:e.recordedAt,freezeHash:e.freezeHash||null,
        hypotheses:e.hypotheses?.map(h=>({...h,hash:hash(JSON.stringify(h))})),cutoff:e.cutoff,action:e.action,target:e.target,conclusion:e.conclusion,
        cited:citations(e).filter(r=>r.id===id).map(r=>({id:r.id,spanId:r.spanId,revision:r.revision,current:r.revision===ev.revision}))}));
    return {id,revision:ev.revision,events,studies,decisions,audit};
  }
  if (view==='versions') {
    const versions=history(dir).filter(x=>x.id===id);
    if(current && versions.at(-1)?.sha256!==ev.revision) versions.push({revision:0,content,sha256:ev.revision,precision:'current_only'});
    const get = (n,fallback) => {
      const selected = n==null||n===''?fallback:versions.find(x=>x.revision===Number(n));
      if(!selected) throw conflict('版本不存在');
      return selected;
    };
    const a=get(from,versions.at(-2)||versions[0]),b=get(to,versions.at(-1));
    const left=(a.content||'').split(/\r?\n/),right=(b.content||'').split(/\r?\n/);
    const differences=(items,base)=>{
      const counts=new Map();
      for(const line of base) counts.set(line,(counts.get(line)||0)+1);
      return items.filter(line=>{
        const n=counts.get(line)||0;
        if(n)counts.set(line,n-1);
        return !n;
      });
    };
    const removed=differences(left,right),added=differences(right,left);
    return {id,versions:versions.map(({content,...fields})=>fields),from:a.revision,to:b.revision,
      removed,added,reordered:a.sha256!==b.sha256 && !removed.length && !added.length};
  }
  const marks=new Map(reviews.map(r=>[r.claimId,r]));
  const claims=ev.claims.map(c=>({...c,review:marks.get(c.id)||null}));
  if(view==='claims') return {id,revision:ev.revision,claims};
  if(view!=='evidence') throw conflict('未知核验视图');
  const sourceWarnings=sourceCheck.review(ev,fm);
  const corrections=sourceCheck.corrections(dir,ev,rows(dir,'research-decisions'));
  return {...ev,claims,sourceWarnings,corrections,rationale:require('./kb-field-evidence.cjs').fieldEvidence(fm,ev),sourceCoverage:fm.source_coverage||null,sourceClaims:fm.claims||[],declaredGrade:fm.primary_grade||null};
}
// Collect only inputs needed to bind a frozen decision or extraction to the
// actual transaction. No chat transcript, attachments or provider credentials.
function attachRecords(plan,payload) {
  const ops=plan.action==='batch.commitOperations'?payload.operations:[{action:plan.action,payload}];
  const records=[];
  for (const {action,payload:p} of ops||[]) {
    if(!p)continue;
    if (action==='ledger.createJudgment'||action==='ledger.createDailyReview') {
      const manifest=p.kbEvidenceManifest;
      records.push({kind:'DecisionSnapshot',action,recordKey:p.recordKey||null,
        date:p.date||p.tradeDate||plan.date,cutoff:p.dataCutoff||p.evidenceCutoff||null,
        target:p.target||null,conclusion:p.conclusion||p.summary||null,
        hypotheses:(p.hypotheses||[]).map(h=>({claim:h.claim,verifyMethod:h.verifyMethod,deadline:h.verifyDate??h.deadline,falsifier:h.falsifyCond??h.falsifier,verifyDate:h.verifyDate,falsifyCond:h.falsifyCond,validation:h.validation})),
        evidence:manifest?.entries||[],scope:manifest?'submitted_manifest':'no_manifest',replayCutoff:manifest?.replayCutoff||null,
        ruleVersion:plan.fourDimRuleVersion||null,referenced:{method:p.methodIds||[],cognition:p.cognitionIds||[]}});
    } else if (/^(?:methodology|cognition)\./.test(action) && (p.sourceSha256 || p.sourceName || p.hlgSourceId)) {
      records.push({kind:'SourceVersion',action,sourceName:p.sourceName||null,sha256:p.sourceSha256||null,
        family:p.sourceFamily||null,sourceVersion:p.sourceVersion||null,publishedAt:p.publishedAt||p.publishDate||null,
        acquiredAt:p.acquiredAt||null,coverage:p.coverage||null,hlgSourceId:p.hlgSourceId||null,
        staging:p.hlgStagingId||null,claimIds:(Array.isArray(p.claims)?p.claims:[]).map(c=>c.id),
        title:p.title||null,target:p.cardId||null});
    }
  }
  for (const r of records) if(r.kind==='DecisionSnapshot') {
    r.cited=citations(r);
    for (const h of r.hypotheses) {
      if(!h.validation)continue;
      const key=h.validation.card;
      const w=require('./kb-review-audit.cjs').boundDesign(h,key);
      if (r.action!=='ledger.createJudgment' || r.replayCutoff || !w || w.start<=Date.now() || !r.cited.some(c=>c.id===key))
        throw conflict('前瞻登记须指定有送模证据的方法卡、序列、未来窗口，以及与结束日一致的验证日期。');
    }
  }
  if(records.length) plan.recordInputs=structuredClone(records);
}

function journalRecords(plan,dir,at) {
  const files=Object.values(plan.files||{});
  const extra=[...(plan.recordInputs||[])];
  const review=files.find(f=>f.path===path.join(dir,'events','review-log.jsonl'));
  if(review && review.after?.startsWith(review.before||'')) {
    for(const line of review.after.slice((review.before||'').length).split(/\r?\n/).filter(Boolean)) {
      const row=projectReviewEvent(JSON.parse(line));
      extra.push({kind:'ValidationEvent',id:row.card_id,eventId:row.event_id,date:row.date,
        purpose:row.purpose,verified:row.evidence_verified===true,verdict:row.verdict,reference:row.ledger_ref,
        independentChain:row.evidence_chain_id||null,recordHash:hash(line)});
    }
  }
  if(!extra.length)return;
  const p=path.join(dir,'events','records.jsonl');
  const exists=fs.existsSync(p),before=exists?read(p):'';
  const affected=files.filter(f=>f.before!==f.after).map(f=>({label:f.label,revision:hash(f.after||'')}));
  const lines=extra.map((r,i)=>{
    const item={...r,schema:1,operationId:plan.operationId||null,recordedAt:at,
    recordId:hash(JSON.stringify([plan.operationId,i,r])),ruleVersion:r.ruleVersion||plan.fourDimRuleVersion||null,
    targetIds:plan.targetIds||[],affected};
    if(item.kind==='DecisionSnapshot') {
      const audit=require('./kb-review-audit.cjs');
      for (const h of item.hypotheses||[]) if(h.validation && !(audit.instant(at)<audit.instant(h.validation.start)))
        throw conflict('已错过前瞻冻结时刻。');
      item.freezeHash=audit.freezeHash(item);
    }
    return JSON.stringify(item);
  });
  const after=before+(before&&!before.endsWith('\n')?'\n':'')+lines.join('\n')+'\n';
  plan.files.kb_records={path:p,label:'kb/events/records.jsonl',backupFileName:'kb__events__records.jsonl',
    before,after,existedBefore:exists,versionBefore:hash(before),versionAfter:hash(after)};
}
module.exports={inspect,reviewPlan,summarizeImport,attachRecords,journalRecords,citations};
