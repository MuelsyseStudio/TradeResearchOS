'use strict';

// A record's business date and each known update must be visible. A future
// deadline in the body is not the same thing as a future publication time.
function dayOf(value) {
  const s=String(value??'').trim();
  if(!/^\d{4}-\d{2}-\d{2}(?:$|[ T]\d\d?:\d\d)/.test(s))return null;
  const stamp=Date.parse(s.slice(0,10));
  if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==s.slice(0,10))return null;
  if(s.length===10)return s;
  const parsed=Date.parse(s);
  if(!Number.isFinite(parsed))return null;
  return /(?:z|[+-]\d{2}:?\d{2})$/i.test(s)?new Date(parsed+8*36e5).toISOString().slice(0,10):s.slice(0,10);
}
const stamps=['date','publishDate','publishedAt','availableAt','createdAt','created_at','updatedAt','updated_at','ingestedAt',
  'noticeDate','collectedAt','firstCollectedAt','published_at','notice_date','collected_at','first_collected_at'];
function ledgerVisible(record,day){
  if(!record?.date||!dayOf(day))return false;
  return stamps.every(k=>{
    if(record[k]==null||record[k]==='')return true;
    const d=dayOf(record[k]);return d!=null&&d<=day;
  });
}
function liveWorkspace(ws,day) {
  if(!ws.ledger)return ws;
  const keep=rows=>(rows||[]).filter(row=>ledgerVisible(row,day));
  const dailyReviews=keep(ws.ledger.dailyReviews),judgments=keep(ws.ledger.judgments);
  return {...ws,ledger:{...ws.ledger,dailyReviews,judgments,
    stats:{...ws.ledger.stats,judgmentCount:judgments.length,dailyReviewCount:dailyReviews.length,
      latestDailyDate:dailyReviews.map(r=>r.date).sort().at(-1)}}};
}

// Never concatenate across removed fields. Each returned run is an actual
// substring of the serialized value. Do not include request echoes, headings,
// action/service metadata, or failed/blocked payloads in the citation set.
const skip=/^(?:__proto__|constructor|prototype|q|kw|queries|query.*|keyword.*|.*(?:query|keywords?|args|params|url|uri|path|link|warning|warnings|note|notes|error|errors|title|prompt|message|messages|source|sources|status|reason|debug|hint|hints|comment|comments)|options?|filters?|criteria|request|input|search|instructions?|arguments|logs?|ok|blocked|found|success|provider|label|origin|rawMarkdown|action|help|method|service|tool|meta|tips?|notice|target|scoreExplanation)$/i;
const metadata=/^(?:date|.*(?:Date|At|Time)|time|id|code|secid|ticker|symbol|name|org|unit|currency|version|limit|countdown|dataType|totalCount|offset|type|kind|category|tag|tags|industry|sector|company)$/i;
const textField=/^(?:text|summary|content|excerpt|snippet|description|marketState|thesis|observation|analysis|conclusion|messageText|paragraph|indicator|trend|state|signal|headlineText)$/i;
const fieldsForContext=['target','company','companyName','name','secid','secuCode','symbol','ticker','code','market','marketKind',
  'dataScope','currency','reportingCurrency','unit','amountUnit','period','reportPeriod','fiscalYear',
  'date','publishedAt','tradeDate','asOfDate','noticeDate','reportDate','collectedAt','firstCollectedAt','endDate'];
function withContext(parent,node) {
  const info={...parent};
  for(const input of [node.target,node]){
    if(!input||typeof input!=='object'||Array.isArray(input))continue;
    for(const k of fieldsForContext){
      const v=input[k];
      if((typeof v==='string'||Number.isFinite(v))&&String(v).length<=100&&!/[\n\r]|https?:\/\//.test(String(v)))info[k]=v;
    }
  }
  return info;
}
function projectTool(data,day) {
  let removed=0;
  const lines=[],limits=new Set();
  function visit(node,key,field,depth,ancestors){
    if(node==null||depth>14)return;
    if(Array.isArray(node)){
      for(const [i,x]of node.entries())visit(x,key,field+'['+i+']',depth+1,ancestors);
      return;
    }
    if(typeof node!=='object'){
      if((Number.isFinite(node)||typeof node==='string'&&textField.test(key))&&key)
        lines.push({text:JSON.stringify(node),field,context:ancestors});
      return;
    }
    if(node.blocked||node.error||node.ok===false||node.found===false||node.success===false||
      [...stamps,'tradeDate','asOfDate'].some(k=>{
        if(node[k]==null||node[k]===''||!day)return false;
        const when=dayOf(node[k]);
        return !when||when>day;
      })){removed++;return;}
    const context=withContext(ancestors,node);
    for(const key of ['alignmentWarnings','periodNote','fiscalEndGapWarning','coverageNote','warnings']){
      for(const v of [].concat(node[key]||[])){
        if(typeof v==='string'&&v.trim()&&v!==node.query&&limits.size<10)limits.add(v.slice(0,250));
      }
    }
    let run=[],useful=false;
    const flush=()=>{
      if(useful)lines.push({field:field+'.'+run[0][0],context,text:run.map(([k,v])=>JSON.stringify(k)+':'+JSON.stringify(v)).join(',')});
      run=[];useful=false;
    };
    for(const [k,v]of Object.entries(node)){
      if(v==null||skip.test(k)||typeof v==='boolean'){flush();continue;}
      if(typeof v==='object'){flush();visit(v,k,field+'.'+k,depth+1,context);continue;}
      if(typeof v==='string'&&(!v.trim()||v===node.title||v===node.query||
        /^(?:https?:\/\/|暂无|数据尚未取得|未获取|数据不可用|读取失败|检索失败|请求失败)/.test(v))){flush();removed++;continue;}
      const meta=metadata.test(k);
      if(!meta&&!textField.test(k)&&!Number.isFinite(v)&&
        !(typeof v==='string'&&/^[+\-]?\d[\d,]*(?:\.\d+)?(?:%|万|亿|元|万股|亿元|bp)?$/.test(v))){
        flush();continue;
      }
      run.push([k,v]);if(!meta)useful=true;
    }
    flush();
  }
  visit(data,'','$',0,{});
  return {lines,removed,limits:[...limits]};
}
module.exports={dayOf,ledgerVisible,liveWorkspace,projectTool};
