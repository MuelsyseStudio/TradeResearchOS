'use strict';
// Optional, locally pinned audit extracts. These never amend the card or
// become available through chat history, search results or an import payload.
const fs=require('node:fs'),path=require('node:path');
const {hash}=require('./kb-evidence.cjs');
const {terms,normalize}=require('./kb-chat-context.cjs');
const {parseIntelCutoff}=require('../phase3-intel-bridge.cjs');
const scalar=(x,min,max)=>typeof x==='string' && x.trim().length>=min && x.length<=max;
const sha=x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
const clean=s=>scalar(s,1,52)&&/^[\p{Letter}\d_\- :·.（）()、]+$/u.test(s);
const kinds=new Set(['课件画面转写','正文摘录','原表抄录','转录候选']);
const fileName='review-extracts.v1.json';
function allowExtracts(question){
  const prompt=question.normalize('NFKC').replace(/\s+/g,'');
  for(const clause of prompt.split(/[。;，,!?！？、\n]/)){
    if(/(?:不能|不可|不应|别|无需|不要|不能够)(?:仅|只)(?:依赖|靠|看|参考|凭|引用|按|使用|读|以|用)/.test(clause))continue;
    if(/(?:不|禁止|勿|别|无需|不用|不必|无须|不许|不能|不可|不得|避免|不要)(?:直接|再|另行|主动|额外|去|同时|继续|自动|对外|单独)?(?:查阅|核对|查看|查找|查询|查|核查|补|找|参考|调取|引入|调用|使用|引|引用|读|读取|访问|联网|用|补充|检索|搜索|搜|看|依据|打开)(?:本地|外部|其他|原始|相关|我的|已有|任何|其它|补充|定位|档案|的|额外|原文|课程|所附|整份|全部|现有){0,4}(?:附件|摘录|原文|原件|原始资料|课件|片段|转录|关联材料|额外材料|补充材料|其他来源|外部材料|外部来源)/.test(clause))return false;
    if(/(?:只|仅|严格限|限于)(?:以|限于?|依据|基于|根据|参照|参考|按|使用|用|看|读|查|引|围绕|凭|这些|现有|当前|所给|提供的?|直接|本次|上述|以下|允许|本地|的){0,7}(?:卡片|卡面|卡内|原卡|卡中|正文|卡文|现行卡|本卡|这张卡|知识卡)/.test(clause))return false;
  }
  return true;
}
function bindExtracts(root,day,expected){
  if (!root || !expected) return null;
  const file=path.join(root,fileName);
  const changed=()=>{throw Object.assign(new Error('答前核验摘录缺失、校验失败或已变化，请重建摘录后重试。'),{code:'REVIEW_SOURCE_CHANGED'});};
  function checked(){
    try{
      const fileInfo=fs.lstatSync(file);
      if(!fileInfo.isFile()||fileInfo.isSymbolicLink()||fileInfo.size>12*1024*1024)return changed();
      const raw=fs.readFileSync(file,'utf8');
      if(!sha(expected)||hash(raw)!==expected)return changed();
      return raw;
    } catch { return changed(); }
  }
  let pack;
  try{ pack=JSON.parse(checked()); }catch{return changed();}
  if(pack?.schema!==1 || !Array.isArray(pack.records) || pack.records.length>6000)return changed();
  const keys=new Set(),by=new Map();
  for(const r of pack.records){
    if(!r||!/^(?:[MC]:\d{3}|CF:\d{2,3})$/.test(r.owner)||!sha(r.revision)||
        !sha(r.sourceSha)||!sha(r.assetSha)||!sha(r.family)||!kinds.has(r.kind)||
        !clean(r.locator)||!clean(r.name)||!scalar(r.text,4,2000)||hash(r.text)!==r.textHash||
        !scalar(r.anchor,4,100)||!scalar(r.flag,4,80)||!r.text.includes(r.flag)||
        !['context','challenge'].includes(r.role)||
        !/^\d{4}-\d\d-\d\d$/.test(r.available)||parseIntelCutoff(r.available)?.day!==r.available||
        r.kind==='转录候选'&&r.role==='challenge')return changed();
    const key=hash(JSON.stringify([r.owner,r.revision,r.anchor,r.sourceSha,r.assetSha,r.textHash]));
    if(keys.has(key))return changed();
    keys.add(key);
    if(r.available>day)continue;
    if(!by.has(r.owner))by.set(r.owner,[]);
    by.get(r.owner).push({...r,key});
  }
  function collect(snapshot,question,resolveSource){
    if(!resolveSource||!allowExtracts(question))return [];
    const words=terms(question);
    const matches=[];
    const picked=new Set();
    for(const entry of snapshot.entries){
      if(!entry.id||!entry.revision||entry.historyOnly)continue;
      for (const r of by.get(entry.id)||[]){
        if(r.revision!==entry.revision||!entry.text.includes(r.anchor)||picked.has(r.key))continue;
        const hits=words.filter(w=>normalize(r.anchor+' '+r.text).includes(w)).length;
        if (hits<2 && !normalize(question).includes(normalize(r.anchor)))continue;
        const card=resolveSource({...entry,quote:r.anchor});
        if(!card || card.revision!==r.revision || !resolveSource.matchesOrigin?.(r))continue;
        if(require('./kb-dated-evidence.cjs').containsLaterResult(r.text,r.available)){
          if(r.role==='challenge')throw Object.assign(new Error('原件核对摘录存在晚于登记日期的实绩或无法确定的时点，暂缓使用。'),{code:'REVIEW_SOURCE_DATE'});
          continue;
        }
        picked.add(r.key);
        matches.push({r,hits,card});
      }
    }
    const candidates=matches.sort((x,y)=>Number(y.r.role==='challenge')-Number(x.r.role==='challenge')||y.hits-x.hits);
    const used=new Set(),out=[];
    let budget=5200;
    for(const {r,card}of candidates){
      const distinct=hash(JSON.stringify([r.owner,r.role,r.sourceSha,r.assetSha,r.flag,r.textHash]));
      if(used.has(distinct))continue;
      // Never silently drop a registered contrary observation.
      const cost=r.text.length+180;
      if(out.length>=6||cost>budget){
        if (r.role==='challenge')throw Object.assign(new Error('相关原件反例过多，请按问题拆开核对。'),{code:'REVIEW_SOURCE_LIMIT'});
        continue;
      }
      budget-=cost;used.add(distinct);
      const loc={name:r.name,locator:r.locator,kind:r.kind,role:r.role,sourceSha:r.sourceSha,
        assetSha:r.assetSha,family:r.family,owner:r.owner,cardLine:card.line,cardAnchor:r.anchor};
      out.push({from:'extract',payloadHash:expected,field:r.key,revision:r.revision,source:loc,
        date:r.available,text:r.text,textHash:r.textHash,flag:r.flag,
        label:r.name+' '+r.locator+' · '+r.kind});
    }
    return out;
  }
  return {collect,assertCurrent:()=>{checked();},digest:expected};
}
function attachExtracts(snapshot,bundle,question,resolveSource){
  if(!bundle)return [];
  const extra=bundle.collect(snapshot,question,resolveSource);
  let k=Math.max(0,...snapshot.entries.map(e=>e.key));
  const families=new Map();
  for(const e of extra){
    if(!families.has(e.source.family))families.set(e.source.family,families.size+1);
    snapshot.entries.push({...e,key:++k,probe:e.source.role==='challenge'?'原件反例候选':'原件上下文',
      family:families.get(e.source.family)});
  }
  return extra;
}
const instruction='带 extract 的材料是当前补核录入的定位摘录，日期是工作台补核日期。只据实际摘录复核，不能声称看过未送的原片、原件全文或当时已知。family 相同为同源，不能计成多次验证。原件表达与外部真实性分开。对每条 role=challenge，必须在依据或反证段引该摘录，引用需含标出的完整原文 flag，写清和旧说法有何差别。表格须同读列名、行名、策略、期间、单位。若反例不适用，具体说明边界。只有录音识别的数字不能代替财报或实盘。';
function checkExtracts(snapshot,checks,issue){
  for (const e of snapshot.entries){
    if(e.from!=='extract'||e.source.role!=='challenge')continue;
    if(!checks.some(c=>['依据','反证'].includes(c.kind) && c.refs.some(r=>
      r.key===e.key && r.quote.includes(e.flag))))
      issue('第'+e.key+'号是已定位的反例候选，请在依据或反证段直接引用其 flag 并说明是否适用。');
  }
}
module.exports={allowExtracts,bindExtracts,attachExtracts,checkExtracts,instruction,fileName};
