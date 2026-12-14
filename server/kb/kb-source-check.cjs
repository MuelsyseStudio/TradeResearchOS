'use strict';

// Candidate locations only. The text being reviewed is never its own source.
// Restrict the comparison to one import segment or that draft's HLG ranges.
const {hash}=require('./kb-evidence.cjs');
const {history}=require('./kb-versions.cjs');
const path=require('node:path');

const values=s=>[...new Set([...s.normalize('NFKC').matchAll(/(?<![\d.])\d+(?:\.\d+)?\s*(?:%|百分点|万亿元|亿美元|亿元|万元|万股|万台|万吨|万户|GW|MW|[个颗台套]月?|年|月|日|次|天|季(?:度)?)/gu)]
  .map(x=>x[0].replace(/\s/g,'')))];
const units=s=>[...s.matchAll(/[^。！？；\n]+[。！？；]?/gu)];
const uncertain=/预计|预期|预测|可能|估算|或将|或降|或升|拟于|有望|计划|若|假设|展望|待定/;
const realized=/已经|已实现|已完成|已兑现|确定达到|实绩|必然|保证|官方确认/;
const ratioScope=/新车|存量|新增|全部|总量|活跃用户|注册用户|付费用户|出货量|装机量|智能车|新能源汽车|全体|样本内|样本外/g;
const months=/((?:19|20)\d{2})年\s*(1[0-2]|[1-9])月[^。；\n]{0,26}?(解释了?|导致|带动|促成|推动了?|贡献了?)\s*(?:同年|当年|((?:19|20)\d{2})年)?\s*(?:第([一二三四1234])季度|Q([1-4]))/iu;

function caution(s){
  const found=s.match(months);
  if (!found || /不能|无法|不可|未能|并未|并非|不可能|不应|次年|上年|财年|财季|[?？]/.test(s))return null;
  const quarter=found[5]||found[6];
  const q=Number(quarter)||' 一二三四'.indexOf(quarter);
  if (Number(found[1])*12+Number(found[2])>Number(found[4]||found[1])*12+q*3)
    return '所述原因晚于结果期末，请核对年份、财季与事件先后';
  return null;
}

function ranges(item){
  const raw=item.claims;
  if(!Array.isArray(raw) || !/^[a-f0-9]{64}$/.test(item.sourceSha256||''))return [];
  const out=[];
  for(const c of raw){
    if(!c?.id || c.ambiguous || c.method==='unresolved' || !/^[a-f0-9]{64}$/.test(c.chunkHash||'') || !Array.isArray(c.ranges))continue;
    for(const r of c.ranges){
      if(typeof r?.text!=='string'||!Number.isSafeInteger(r.sourceStart)||r.sourceStart<0||r.sourceEnd!==r.sourceStart+r.text.length)continue;
      out.push({text:r.text,start:r.sourceStart,anchor:typeof r.anchor==='string'?r.anchor:''});
    }
  }
  return out;
}

function index(parts){
  const keys=new Map(),seen=new Set();
  for(const part of parts){
    for(const match of units(part.text)){
      const text=match[0].trim();
      const start=part.start+match.index+match[0].indexOf(text);
      if(!text || seen.has(start+':'+text))continue;
      seen.add(start+':'+text);
      const row={start,text,anchor:part.anchor||''};
      for(const value of values(text)){
        if(!keys.has(value))keys.set(value,[]);
        keys.get(value).push(row);
      }
    }
  }
  return {keys,hasText:seen.size>0};
}

function check(statement,{keys,hasText}){
  const reason=caution(statement);
  if(reason)return {reason};
  const numbers=values(statement).filter(x=>!/[年月日]$/.test(x));
  if(!numbers.length || !hasText)return null;
  const matched=numbers.map(n=>keys.get(n)).filter(Boolean).sort((a,b)=>a.length-b.length);
  if(!matched.length)return {reason:'所列数值与单位在当前片段未逐字命中，请核原表或换算依据'};
  // A number appearing twice is not licence to select the better-looking sentence.
  if(matched[0].length!==1)return {reason:'多句含相同数值，需先定位对象与期间'};
  const hit=matched[0][0],raw=hit.text;
  const result=reason=>({reason,excerpt:raw,start:hit.start,anchor:hit.anchor});
  const quoted=new Set(values(raw));
  if(!numbers.every(n=>quoted.has(n)))return result('数值分散或单位有变化，请逐项核对');
  if(uncertain.test(raw) && realized.test(statement) && !uncertain.test(statement) && !/未|并非|不能/.test(statement))
    return result('原句含条件或预测，候选写成确定结果');
  if(/%|％|百分点/.test(statement)){
    const a=raw.match(ratioScope)||[],b=statement.match(ratioScope)||[];
    if(a.length&&b.length&&a.some(k=>!b.includes(k))&&b.some(k=>!a.includes(k)))
      return result('比例相同但对象词不同，请核对分子和分母');
  }
  if(/可考虑|酌情|准备|警惕|注意|视情况/.test(raw)&&/必须|无条件|一律|立即|必然/.test(statement)&&!/不必|并非|不是/.test(statement))
    return result('处置强度可能提高，请分开作者原意和本地规则');
  return null;
}

function importWarnings(input,segment){
  const out=new Set();
  const shared=segment?index([segment]):null;
  for(const item of [...(input.newCards||[]),...(input.amendments||[])]){
    const label=item.title||item.topic||item.cardId||'未命名';
    const keys=shared||index(ranges(item));
    for(const field of ['facts','coreThesis','logicChain','industryImplications','content']){
      if(typeof item[field]!=='string')continue;
      for(const [s] of units(item[field])){
        const row=check(s,keys);
        if(!row)continue;
        const from=row.excerpt?' / 原句候选 '+(row.anchor||'字符 '+row.start)+'「'+row.excerpt+'」':'';
        out.add('逐句核对 · '+label+' · '+row.reason+' / 草稿「'+s.trim()+'」'+from);
      }
    }
  }
  return [...out];
}

// Display a recorded erratum only on the exact resulting version. Older
// decisions are not independent support or new justifications for later edits.
function corrections(dir,ev,decisions){
  const matched=decisions.filter(x=>x?.对象===ev.id && x.动作==='勘误' && x.行哈希);
  if(!matched.length)return [];
  const revisions=history(dir).filter(r=>r.id===ev.id);
  const post=revisions.at(-1),prev=revisions.at(-2);
  if(post?.sha256!==ev.revision || !prev?.content || post.previous!==prev.sha256)return [];
  const result=[];
  for(const rec of matched){
    if(rec.旧版!==prev.sha256 || rec.recorded_at!==post.recordedAt || !/^[1-9]\d*$/.test(rec.行))continue;
    const line=prev.content.split(/\r?\n/)[Number(rec.行)-1];
    if(!line || hash(line)!==rec.行哈希 || !Array.isArray(rec.原件))continue;
    // File names and recorded coordinates only. Never resolve user paths here.
    const anchors=rec.原件.filter(x=>typeof x?.file==='string' && /^[a-f0-9]{64}$/.test(x.sha) &&
      typeof x.unit==='string' && ['string','number'].includes(typeof x.page)).map(x=>({
      name:path.basename(x.file.replace(/\\/g,'/')),unit:x.unit,page:x.page,sha:x.sha,
    }));
    if(anchors.length&&typeof rec.说明==='string')result.push({line:rec.行,prior:line,reason:rec.说明,
      limit:typeof rec.范围==='string'?rec.范围:'',at:rec.recorded_at,anchors});
  }
  return result;
}

function review(ev,fm){
  const keys=index(ranges({claims:fm.claims,sourceSha256:fm.source_sha256}));
  const spans=new Map((ev.spans||[]).map(span=>[span.id,span]));
  const flags=[];
  for(const c of ev.claims){
    if(/历史版本|旧稿|原卡更新日志|原文关联|附注与补充字段|来源/.test(spans.get(c.spanId)?.section||''))continue;
    const result=check(c.statement,keys);
    if(result)flags.push({claimId:c.id,...result});
  }
  return flags;
}
module.exports={review,importWarnings,corrections};
