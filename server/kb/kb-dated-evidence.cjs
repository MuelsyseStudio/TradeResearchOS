'use strict';
// Date matching for closed monthly observations. A publication date is not
// itself an observation date. Keep an unspecified year unknown.
const {parseIntelCutoff}=require('../phase3-intel-bridge.cjs');
function periods(s){
  return Array.from(s.normalize('NFKC').matchAll(/(?<!\d)(?:((?:19|20)\d\d)\s*年\s*)?(1[0-2]|0?[1-9])月(?!度)|(?<!\d)((?:19|20)\d\d)[-.](1[0-2]|0?[1-9])(?:[-.]\d{1,2})?(?!\d)/g),
    m=>({year:m[1]||m[3]||null,month:Number(m[2]||m[4])}));
}
const compatible=(a,b)=>a.month===b.month && !(a.year&&b.year&&a.year!==b.year);
function timeMatch(asked,body){
  const stated=periods(body);
  return asked.some(a=>stated.some(b=>compatible(a,b) && (!a.year || b.year===a.year)));
}
function excludesPast(question){
  return /(?:不|无需|别|剔除|排除|禁止).{0,9}(?:归档|旧卡|过期|历史记录|历史卡|历史截面)|(?:只|仅|限|严格限于)(?:限于?|凭|采用|使用|依照|根据|按照|以|看|用|基于|参考|按|查|对照|引用|检索|读取|允许|[ 仅我])*?(?:最新|现行|有效|当期有效|当前有效|未过期)(?:的|且)?(?:有效|卡|版本|材料|依据|信息|知识|数据|来源|内容|原文|口径|研究)?/.test(question);
}
function pastAssertion(text,refs,entries){
  const relevant=entries.filter(e=>e.historyOnly&&refs.some(r=>r.key===e.key));
  if(!relevant.length)return true;
  const past=relevant.flatMap(e=>periods(e.text));
  // The date of a report is not the measurement period. If a number
  // occurs only in one period, require that observation's own clause.
  const numeric=/[+\-−]?\d+(?:\.\d+)?(?:%|pp(?:t)?|万份|万台|万吨|亿美元|万元|亿元|倍|元\/公斤|亿美元|万件|万辆)/ig;
  const token=x=>x.replace(/^\+/,'').replace(/−/g,'-').toLowerCase();
  const timeline=[];
  for(const e of relevant){
    for(const s of e.text.normalize('NFKC').split(/[;。\n]/)){
      const dates=periods(s.replace(/(?:\d{4}年)?\d{1,2}月(?:\d{1,2}日)?(?=发布|公告|公布|刊发|成文|撰写|转发)/g,''));
      if(!dates.length)continue;
      for(const n of s.matchAll(numeric)) timeline.push({n:token(n[0]),date:dates.at(-1)});
    }
    if(/^\d{4}-\d\d-\d\d$/.test(e.date)){
      const [y,m,d]=e.date.split('-').map(Number);
      text=text.replace(new RegExp(y+'年0?'+m+'月0?'+d+'日(?=的?(?:原|归档|记录|资料|材料|发布|报告|月报|公告))','g'),'');
    }
  }
  const dates=/当期|彼时|历史|原表|归档|当月|月报|截至|当时|原统计|旧卡|\d月/;
  if(!dates.test(text)&&!periods(text).length)return false;
  for(const sentence of text.normalize('NFKC').split(/[。;！!\n]/)){
    if(/[?？]\s*$/.test(sentence))continue;
    let period;
    for(const clause of sentence.split(/[,?？]/)){
      if(/待核|需另行|需补充|需复核|要核查|需核对|应再查|尚待|须核|还缺|待查|未核|须另|需更新|是否|有待|(?:还能|能够|可以|合适|应该|可否|能否).{0,15}(?:吗|么|否)$/.test(clause))continue;
      if(/(?:不能|无法|不得|不应|不可|不代表|未能|不足以|尚无|缺乏|不等于|并非|没有|不证明|未证明|待核|需另查|尚待|有待|若|假如|倘若|如果|除非|假设|举例|例如)/.test(clause) &&
         !/(?:却|但|因此|而|实际|反而|不过).{0,18}(?:当前|如今|已经|确认|目前|现已)/.test(clause))continue;
      if(/现在|这个月|本月|当下|当前|最新|如今|现已|今天|今年|下一[季年月周]|仍在|仍有|仍然|目前|现阶段|当今|至今|本季度|现时|(?<!暂)现为/.test(clause) ||
        /(?:应当|可以|继续|建议|应立即)(?:加仓|减仓|持有|买入|卖出|做空|开仓)/.test(clause.replace(/(?:基金|机构|投资人|公司|居民|央行|管理人|企业)可以/g,'')))return false;
      for(const date of periods(clause)){
        if(!past.some(x=>compatible(date,x)&&(!date.year||date.year===x.year)))return false;
        period=date;
      }
      if(period)for(const match of clause.matchAll(numeric)){
        const evidence=timeline.filter(f=>f.n===token(match[0]));
        if(evidence.length&&!evidence.some(f=>compatible(f.date,period)))return false;
      }
    }
  }
  return true;
}
function subjectMatch(question,body){
  const source=body.normalize('NFKC');
  const s=question.normalize('NFKC');
  const tickers=s.match(/(?<!\d)(?:[036]\d{5}|[1489]\d{5})(?!\d)/g)||[];
  if(tickers.length && !tickers.some(t=>source.includes(t)))return false;
  const names=Array.from(s.matchAll(/([\u3400-\u9fffA-Za-z0-9]{2,12})(?:股份有限公司|有限公司|公司|集团|股份|证券|银行|保险公司|制药|汽车公司)/g),
    m=>m[1].replace(/^(?:请|问|请问|同事说|研究|复核|核对|关于|根据|看|想知道|这家|判断|以下|比较|我想|核实|针对|说到|就|分析|怎么看|对于|帮我|如果|假设|和|与|的)+/,'')).filter(n=>n.length>=2);
  if(names.length && !names.some(n=>source.includes(n)))return false;
  for(const m of s.matchAll(/(?:^|[，,。！？\n])\s*([\u3400-\u9fffA-Za-z#0-9]{2,12})(?=\s*(?:19|20)\d\d年\d{1,2}月)/g)){
    const n=m[1].replace(/^(?:请问|据说|关于|从|请|复盘|根据|对照|确认|核实|帮我|回顾|比较|在|截至|对|分析|核对|想问|按|再看|就|查查|研究|假设|原表|数据|到了|预期|看)+/,'');
    if(n.length>=2 && !source.includes(n))return false;
  }
  return true;
}
function borrowedObservation(text,refs,entries){
  if(refs.some(r=>r.key!==0&&!r.historyOnly))return false;
  const old=entries.filter(e=>e.historyOnly).map(e=>e.text).join(' ');
  if(!old)return false;
  for(const part of text.normalize('NFKC').split(/[。;!?,\n]/)){
    if(!/(?:现在|这个月|本月|当下|当前|最新|如今|现已|今天|今年|仍然|目前|现阶段|至今|本季度)/.test(part)||
      /不能|无法|尚无|不足以|不等于|尚待|不代表|没有|不证明|假如|如果|若|假设/.test(part))continue;
    if((part.match(/[+\-−]?\d+(?:\.\d+)?(?:%|亿元|万份|万头|万家|万美元|倍|元|亿|套|件|台|pp|ppt)/g)||[])
      .some(n=>old.includes(n)&&!refs.some(r=>r.key===0&&r.quote.includes(n))))return true;
  }
  return false;
}
function containsLaterResult(text,day,strict=true){
  // An extract can span lines. Do not let a heading in the future govern
  // a column of supposedly completed results in the next row.
  const clean=text.normalize('NFKC');
  const facts=/实绩|实际|已(?:经|经由|被|有|公|发|实|披|完|观|确|转|达|取|交|落)|回填|最终结果|实现|录得|公布|核实|翻番|已披露|同比增长|环比下降|增至|降至/;
  const plan=/预测|预计|预告|假设|展望|计划|预期|目标|预定|拟于|将于|若|情景/;
  for(const m of clean.matchAll(/(?<!\d)((?:19|20)\d\d)\s*年?\s*(?:第?([1-4一二三四])季(?:度)?|[Qq]([1-4]))/g)){
    const q=m[3]||Number(m[2])||('一二三四'.indexOf(m[2])+1);
    const begin=m[1]+'-'+String(q*3-2).padStart(2,'0')+'-01';
    if(begin<=day)continue;
    const local=clean.slice(0,m.index).split(/[。;！？\n]/).at(-1)+clean.slice(m.index).split(/[。;！？\n]/)[0];
    if(facts.test(local)&&(!plan.test(local)||/实际|录得|已公布|已披露/.test(local))||strict&&!plan.test(local))return true;
  }
  for(const m of clean.matchAll(/(?<!\d)((?:19|20)\d\d)(?:年(?:\s*(\d{1,2})月(?:\s*(\d{1,2})日?)?)?|[-./](\d{1,2})(?:[-./](\d{1,2}))?)(?!\d)/g)){
    const year=m[1],month=m[2]||m[4],date=m[3]||m[5];
    const start=[year,month||'1',date||'1'].map(s=>s.padStart(2,'0')).join('-');
    if(!parseIntelCutoff(start)){
      if(!date&&!m[0].includes('月'))continue;
      return true;
    }
    if(start<=day)continue;
    const prefix=clean.slice(0,m.index).split(/[。;！？\n]/).at(-1);
    const rest=clean.slice(m.index+m[0].length).split(/[。;！？\n]/)[0];
    const complete=/实绩|实际|回填|已经|已公布|已披露|观察到|录得|核实|确已|最终结果|后来|事后|确认完成|正式披露|如期完成/;
    if(!strict){
      if(date && m[0].includes('日') || date && /[-./]/.test(m[0]))continue;
      if(complete.test(rest)||facts.test(prefix+rest)&&!plan.test(prefix+rest))return true;
      continue;
    }
    if(complete.test(prefix+rest)||!/(?:预测|预告|预计|展望|计划|假设|预期|目标|预定|拟于|到期日)/.test(prefix+rest))return true;
    if(complete.test(clean.slice(m.index+m[0].length).split(/[。;！？]/)[0]))return true;
  }
  return false;
}
module.exports={periods,timeMatch,subjectMatch,borrowedObservation,excludesPast,pastAssertion,containsLaterResult};
