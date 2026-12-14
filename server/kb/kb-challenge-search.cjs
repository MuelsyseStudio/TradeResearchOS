'use strict';

// Recovery pass for the independent reviewer. Start with what was actually read.
// No search string, summary, draft or edge label ever counts as an original passage.
const {searchCardPassages,searchArchivedFacts}=require('./kb-retriever.cjs');
const {visiblePassages}=require('./kb-contrast.cjs');
const {questionScope,terms,normalize,rank,usable,substantive,selectRows,sourceGroups}=require('./kb-chat-context.cjs');
const {hash}=require('./kb-evidence.cjs');
const {parseKbLookupId}=require('./kb-taxonomy.cjs');
const size=x=>JSON.stringify(x).length;
const uniq=xs=>[...new Set(xs)];
const cite=/(?<![a-z0-9])(?:CF|M|C)\s*[:#_-]\s*\d{1,3}(?![a-z0-9])/gi;
const identities=s=>uniq((s.normalize('NFKC').match(cite)||[]).map(parseKbLookupId).filter(Boolean));
const restricted=/(?:仅|只|严格限)(?:限|用|看|核|按|查|对照|比较|根据|基于|依据|引用|参考|讨论|在|定|这些|这[两三四几]?[张个]|上述|下列|所列|编号|卡片|卡号|原文|给定|的|\s|[：:]){0,8}(?:(?:CF|M|C)\s*[:#_-]\s*\d|(?:方法论|认知|冲突)(?:卡片|卡)?\s*\d)|(?:不|勿|别|禁止)(?:要|再|可|得)?(?:扩展|扩搜|另查|补查|补充检索|引入其他卡)/i;

function focusQueries(question,draft,known){
  const qWords=new Set(terms(question));
  const seen=normalize(known.map(e=>e.text).join('\n'));
  const chunks=(s,source)=>s.replace(cite,' ').replace(/https?:\/\/\S+/gi,' ')
    .split(/[。！？!?；;\n]|但(?:是|同时)?|然而|另一方面|与此同时|反过来|还是|却又/gu)
    .map(part=>part.trim().slice(0,150)).filter(part=>part.length>=6)
    .map(text=>{
      const words=terms(text);
      const original=words.filter(w=>qWords.has(w));
      const unseen=original.filter(w=>!seen.includes(w));
      return {text,words,original,unseen,source,score:unseen.length*3+Math.min(original.length,8)};
    }).filter(x=>x.original.length>=3);
  const sort=(a,b)=>b.score-a.score;
  const lead=chunks(question,'question').sort(sort)[0];
  // Draft is a source of search terms only. Require a meaningful overlap
  // with the actual question to stop drift into guessed examples.
  const options=chunks(draft.slice(0,1200),'draft').filter(x=>x.words.length>x.original.length).sort(sort);
  const second=options.find(x=>!lead||x.words.some(w=>!lead.words.includes(w)));
  return [lead,second].filter(Boolean);
}
// A long card can scatter common words across unrelated sections. Require
// the subject and an independent signal together in a real passage. A word
// invented in the draft cannot make a candidate pass this gate.
function relevance(question){
  const words=terms(question).filter(w=>!/^(?:研究|分析|观点|验证|程度|风险|明确|方法|本来|说明|得到|问题|出现|已经|继续|报告|资料|原话|背后|自己|影响|时候|读数|比较|情况|还是|主要|这个|办法|只有|一个|方向|如何|没有|能够|条件|应该|正常|理由|这一|就是|时候|会有|需要|那个|指标|原因|证明|这样|表示|存在|才能|为什么)$/.test(w));
  const phrases=[...new Set(Array.from(normalize(question).matchAll(/(?=([\u3400-\u9fff]{4}|[a-z][a-z0-9]{2,}))/gi),m=>m[1]))]
    .filter(w=>words.some(t=>w.includes(t)));
  return (card,line)=>{
    const title=normalize(card.title),body=normalize(line);
    const hits=words.filter(w=>body.includes(w));
    const named=hits.some(t=>title.includes(t));
    const phrase=phrases.some(p=>body.includes(p));
    if(!phrase&&!named&&hits.length<4)return 0;
    if(!phrase&&hits.length<2)return 0;
    return hits.length+Number(named)*2+Number(phrase)*4;
  };
}
const {periods,timeMatch,excludesPast,subjectMatch,containsLaterResult}=require('./kb-dated-evidence.cjs');
// An analyst may need the original denominator of a dated claim even
// after the underlying card expires. Never use a model's draft or query
// expansion to decide what period or entity the user is asking about.
function pastRecord(question,day,fetch,relevant,blocked){
  const months=periods(question);
  if(!months.length||excludesPast(question))return null;
  const choices=[];
  for (const c of fetch()){
    if(!c.historyOnly||c.status!=='archived'||!c.revision||blocked.has(c.id)||!c.id.startsWith('C:'))continue;
    const lines=new Map();
    for(const s of visiblePassages(c.passages,day)){
      if(!s.line||s.revision!==c.revision || s.amendment || !substantive(s))continue;
      if(!lines.has(s.line))lines.set(s.line,[]);
      lines.get(s.line).push(s);
    }
    for (const [line,spans]of lines){
      const text=spans.map(s=>s.text).join('');
      if(!subjectMatch(question,text)||containsLaterResult(text,c.updatedAt,false)||
          !timeMatch(months,text.replace(/(?:\d{4}年)?\d{1,2}月(?:\d{1,2}日)?(?=发布|公告|公布|刊发|成文|撰写|转发)/g,''))||!/\d/.test(text.replace(/(?:\d{4}年)?\d+月/g,''))||
          !/持有|流[入出]|同比|环比|增减|仓位|持仓|净额|规模|数量|总额|涨幅|跌幅|价格|金额|增长|下降|成交|占比|合计|比例|销售|出货|库存|分别|截至|公布|统计|数据|调查|样本/.test(text))continue;
      const score=relevant(c,text);
      if(score<7 || text.length>1050 || text.length<25)continue;
      choices.push({score,c,line,spans,text});
    }
  }
  const best=choices.sort((a,b)=>b.score-a.score)[0];
  if(!best || choices[1]&&choices[1].score===best.score&&choices[1].c.id!==best.c.id)return null;
  const {c,line,spans,text}=best;
  return {id:c.id,revision:c.revision,updatedAt:c.updatedAt,published:c.published,
    status:'archived',historyOnly:true,line,section:spans[0].section,text};
}
function findChallenges(root,{question='',draft='',snapshot,day,onFirstRead},search=searchCardPassages,
  archive=search===searchCardPassages?searchArchivedFacts:null){
  if(!root || !question || question.length>1500 || questionScope(question) ||
      restricted.test(question.normalize('NFKC')) || /旧号|原编号|原短线|OLD_SHORT_|LEGACY_/i.test(question))return null;
  const entries=snapshot.entries.filter(e=>e.id);
  const sent=new Map();
  for(const e of entries){
    if(!sent.has(e.id))sent.set(e.id,[]);
    sent.get(e.id).push(e);
  }
  const explicit=identities(question);
  if(explicit.length>6)return null;
  const cited=identities(draft).filter(id=>sent.has(id));
  const seeds=uniq([...explicit.filter(id=>sent.has(id)),...cited,...sent.keys()]).slice(0,5);
  const blocked=new Set(snapshot.excludedIds||[]);
  const pool=new Map(),operations=[],items=new Map(),gaps=[];
  const changed=()=>{throw Object.assign(new Error('交叉核对期间卡片版本或可见性变化，请重新提问。'),{code:'REVIEW_CONTEXT_CHANGED'});};
  const revisions=new Map();
  function collect(q,kind,exact=false){
    if(!operations.length)onFirstRead?.();
    operations.push({kind,hash:hash(q)});
    const batch=[];
    for(const c of search(root,q,day,{conflictLines:true}).results){
      if(!c?.id || blocked.has(c.id) || (exact&&c.id!==q))continue;
      const valid=usable(c,day);
      const state=JSON.stringify([c.revision,c.status,valid]);
      if(revisions.has(c.id)&&revisions.get(c.id)!==state)changed();
      revisions.set(c.id,state);
      if(!valid)continue;
      if(c.passages.some(s=>s.revision!==c.revision) || sent.get(c.id)?.some(e=>e.revision&&e.revision!==c.revision))changed();
      const passages=visiblePassages(c.passages,day,c.validUntil).filter(substantive);
      if(!passages.length)continue;
      const card={...c,passages};pool.set(c.id,card);batch.push(card);
    }
    return batch;
  }
  function mark(c,role){
    if(c&&!items.has(c.id))items.set(c.id,{card:c,role});
  }
  const relevant=relevance(question);
  const focus=explicit.length?[]:focusQueries(question,draft,entries);
  const ranked=focus.map(x=>{
    const batch=collect(x.text,x.source);
    return rank(batch,x.text).filter(c=>!sent.has(c.id)).map(card=>({
      card,score:card.passages.reduce((best,s)=>Math.max(best,relevant(card,s.text)),0),
    })).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).map(x=>x.card);
  });
  const exact=(id,role)=>pool.get(id)||collect(id,role,true)[0];
  const starts=seeds.map(id=>exact(id,'seed')).filter(Boolean);
  const edges=new Map();
  for(const c of starts)for(const [kind,list]of [['关联反证',c.requiredRefuterIds],['关联冲突',c.requiredConflictIds]]){
    for(const id of list||[])if(parseKbLookupId(id)===id && !blocked.has(id) && !edges.has(id))edges.set(id,kind);
  }
  for(const [i,[id,role]]of [...edges].entries()){
    const x=i<3?exact(id,'edge'):null;
    if(x)mark(x,role);
    else gaps.push({id,reason:i<3?'关联项不可用，不能据此裁决':'未展开的关联项'});
  }
  for(const c of starts)mark(c,'回查限定');
  for(const list of ranked)mark(list[0],'交叉检索');
  const cards=[];const spans=[];let left=4300,omitted=0;
  const seenByText=new Set(entries.map(e=>normalize(e.text)));
  const qSet=new Set(terms(question));
  for(const {card:c,role}of items.values()){
    const prior=sent.get(c.id)||[];
    const existing=prior.map(e=>normalize(e.text));
    const all=selectRows(c,day,question,90000);
    const take=[];const fresh=!prior.length;
    const connected=role==='关联反证'||role==='关联冲突';
    const choice=all.keep.filter(r=>{
      const body=normalize(r.spans.map(s=>s.text).join(''));
      if(!body||existing.some(s=>s.includes(body)))return false;
      if(!connected&&seenByText.has(body))return false;
      if(!fresh)return r.role==='修订'||r.role==='条件'||(r.role==='主张' && !prior.some(e=>e.line));
      if(connected)return true;
      return r.role==='修订'||r.role==='条件'||r.role==='主张'||terms(body).filter(w=>qSet.has(w)).length>=3;
    });
    if(!choice.length)continue;
    if(cards.length>=5||left<160){omitted+=choice.length;continue;}
    const hit=r=>role==='交叉检索'?relevant(c,r.spans.map(s=>s.text).join('')):0;
    const priority=r=>r.priority+Math.min(80,hit(r)*14);
    const order=choice.sort((a,b)=>priority(b)-priority(a) || a.ordinal-b.ordinal);
    const item={id:c.id,status:c.status,revision:c.revision,title:String(c.title||'').slice(0,120),
      updatedAt:c.updatedAt,validUntil:c.validUntil,reason:role,passages:[],warnings:(c.warnings||[]).slice(0,3)};
    const cap=Math.min(left,connected?1500:fresh?1180:800);
    let room=cap-size(item)-12;
    for(const r of order){
      if(take.length>=(fresh?4:2))break;
      const cost=size(r.line)+1;
      if(cost>room){
        // No earlier statement alone if a new revision would be lost.
        if(r.role==='修订'&&!take.some(z=>z.role==='修订')){take.length=0;break;}
        continue;
      }
      take.push(r);room-=cost;
    }
    omitted+=choice.length-take.length+all.omitted;
    if(!take.length || (fresh&&!connected&&!take.some(z=>z.role!=='条件')))continue;
    if(role==='交叉检索'&&!take.some(r=>hit(r)>0)){omitted+=take.length;continue;}
    item.passages=take.sort((a,b)=>a.ordinal-b.ordinal).map(z=>z.line);
    cards.push(item);left-=size(item)+1;
    for(const {spans:units}of take)for(const s of units){
      spans.push({id:c.id,revision:c.revision,line:s.line,spanId:s.id,textHash:hash(s.text)});
      seenByText.add(normalize(s.text));
    }
  }
  const block={cards,gaps:gaps.slice(0,8),day};
  if(archive && !explicit.length && !/(?:回放至|回到当时|当时可知|当时已知)/.test(question)){
    const q=question.slice(0,600);
    const observation=pastRecord(question,day,()=>{
      if(!operations.length)onFirstRead?.();
      operations.push({kind:'past',hash:hash(q)});
      return archive(root,q,day);
    },relevant,new Set([...blocked,...sent.keys(),...cards.map(c=>c.id)]));
    if(observation)block.pastObservation=observation;
  }
  if(omitted)block.omittedCounts={未送补查行:omitted};
  const chosen=uniq([...seeds,...cards.map(c=>c.id)]).map(id=>pool.get(id)).filter(Boolean);
  const overlap=sourceGroups(chosen,chosen);
  if(overlap.length)block.sourceOverlap=overlap;
  return {block,spans,receipt:{inspected:pool.size,requests:operations.length,queryHash:hash(JSON.stringify(operations)),
    ...(block.pastObservation&&{pastObservation:{id:block.pastObservation.id,line:block.pastObservation.line}}),
    returned:cards.length,lines:cards.reduce((n,c)=>n+c.passages.length,0),omitted,unresolved:gaps.length,
    roles:cards.map(c=>({id:c.id,reason:c.reason,lines:c.passages.length}))}};
}
module.exports={findChallenges,focusQueries};
