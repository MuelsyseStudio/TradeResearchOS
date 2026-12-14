'use strict';

// Apply an explicit card constraint to a hypothetical value. Never take a
// card ID, page number, date or a number from a different metric as input.
const cn = '零一二三四五六七八九';
function value(t) {
  if (t==='两') return 2;
  if (cn.includes(t)) return cn.indexOf(t);
  const [a,b]=t.split('十');
  if (b!==undefined) return (a?cn.indexOf(a):1)*10+(b?cn.indexOf(b):0);
  return Number(t);
}
const tidy=t=>t.normalize('NFKC').replace(/(?:CF|C|M)\s*[:_-]\s*\d+|\[p\.[^\]]+\]|[*\x60\s]/gi,'');
const number='(\\d+(?:\\.\\d+)?|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])';
const unique=list=>new Set(list).size===1 && list[0];
const valid=r=>!/(?:旧口径|误引|作废|未确认|并非|未证|撤回|不适用|仅举例|假设|旧版)/.test(r.s.text) &&
  ['主张','机制','前提','判据','本地','反例','补注'].includes(r.kind);
const ref=r=>' ['+r.n+']';

function annualCount(q,rows) {
  const year=/(?:过去|最近|近|每)(?:1|一)?年|(?:过去|最近|近)12个月/;
  if (!year.test(q) || /(?:每|近|过去|最近)(?:\d+|[一二三四五六七八九])?个?(?:季|周|天)|(?:本月|月均|每月)/.test(q)) return;
  const action=q.match(/穿越|穿过|突破|触发|跌破|违约|停牌|换手|换仓|交易/);
  if (!action) return;
  const counts=[...q.matchAll(new RegExp('(?<![0-9.零一二三四五六七八九十])'+number+'次','g'))];
  if (counts.length!==1 || !q.slice(Math.max(0,counts[0].index-10),counts[0].index).includes(action[0])) return;
  const v=value(counts[0][1]);
  const operator=/(≥|>=|>|≤|<=|<|至少|超过|不少于|不超过|低于)(\d+(?:\.\d+)?)次(?:\/年)?/g;
  const hits=[];
  for (const r of rows) {
    const t=tidy(r.s.text);
    for (const m of t.matchAll(operator)) {
      const before=t.slice(Math.max(0,m.index-40),m.index);
      if (!before.includes(action[0]) || !/次\/年/.test(m[0])&&!year.test(before)) continue;
      if (/不是|并非|未达|不再|不应|不能|无须|未经|并不/.test(before)) continue;
      const lines=s=>s.match(/\d+日线/g)||[];
      if (lines(before).some(w=>!lines(q).includes(w))) continue;
      hits.push({r,test:m[0],op:m[1],limit:Number(m[2])});
    }
  }
  const key=unique(hits.map(h=>h.test));
  if (!key || !Number.isSafeInteger(v) || v<0) return;
  const {r,op,limit}=hits[0];
  const yes=['≥','>=','至少','不少于'].includes(op)?v>=limit:['≤','<=','不超过'].includes(op)?v<=limit:
    ['>','超过'].includes(op)?v>limit:v<limit;
  return '按题设的一年窗口，'+action[0]+v+' 次，'+(yes?'达到':'没有达到')+'卡中「'+key+'」的频次门槛。这里只核对次数，其他触发条件仍须另验。'+ref(r);
}

function duration(q,rows) {
  const needed=/生活费|支出|退休|花销|生活开支|开销|现金缓冲|应急金/;
  if (!needed.test(q)) return;
  const spent=[...q.matchAll(new RegExp('(?:够花|能花|可用|能用|维持|可撑|够用|覆盖|能撑|够支撑)(半年|'+number+'个?月)','g'))];
  if (spent.length!==1) return;
  const months=spent[0][1]==='半年'?6:value(spent[0][2]);
  const ranges=[];
  for (const r of rows) {
    const text=tidy(r.s.text);
    for (const m of text.matchAll(/(\d{1,3})(?:到|至|~|-|–|—)(\d{1,3})个?月/g)) {
      const scope=text.slice(Math.max(0,m.index-18),m.index+m[0].length+18);
      if (!/生活|现金|支出|流动性|应急|缓冲/.test(scope) || /不必|无需|不建议|不需要/.test(scope)) continue;
      ranges.push({r,low:Number(m[1]),high:Number(m[2])});
    }
  }
  if (!unique(ranges.map(t=>t.low+'/'+t.high)) || !Number.isFinite(months)) return;
  const {r,low,high}=ranges[0];
  if (!low || high<low) return;
  return '按题设换算，能覆盖 '+months+' 个月支出，'+(months<low?'距下限还差 '+(low-months)+' 个月':months<=high?'在该区间内':'超过该区间上沿')+
    '（卡内区间 '+low+'–'+high+' 个月）。资产占比和支出覆盖期限须分开判断。'+ref(r);
}

function breadth(q,rows) {
  const from=q.match(/从(\d+)只(?:扩到|扩大到|增至|加到|变成|提高到)(\d+)只/);
  if (!from || !/信息比率|\bIR\b/i.test(q) || !/预测能力不变|IC不变|预测能力保持不变/i.test(q)) return;
  const r=rows.find(a=>/独立.{0,16}平方根|IR\s*=\s*IC\s*[×*]\s*√/i.test(a.s.text));
  const n=Number(from[1]),m=Number(from[2]);
  if (!r || !n || !m || !Number.isSafeInteger(n)||!Number.isSafeInteger(m)) return;
  const fmt=v=>Number(v.toPrecision(5));
  return '题设的持股数是原来的 '+fmt(m/n)+' 倍。只有独立决策数也按此比例变化且预测能力不变，信息比率的理论倍数才是 √('+m+'/'+n+') ≈ '+fmt(Math.sqrt(m/n))+'。同一风险驱动下，多只股票可能只是同一笔风险，不能用持股数代替独立广度。'+ref(r);
}

// Only compare explicitly named, unambiguous metrics using identical units.
// No inferred annualisation, percentage-point conversion or unit substitution.
function sameMetric(q,rows) {
  const metric='([a-zA-Z]{2,10}|[一-鿿]{2,9})';
  const units='(%|倍|bp|个月|交易日|天|周|年|小时|亿元|万元|元|家|只|手|笔|个|次|日)';
  const test=new RegExp(metric+'(?:须|需|必须|要求|应)?(不低于|不高于|不得超过|不少于|大于|小于|至少|至多|超过|低于|高于|>=|<=|≥|≤|>|<)([0-9]+(?:[.][0-9]+)?)'+units,'gi');
  const results=new Map();
  for (const r of rows) {
    const s=tidy(r.s.text);
    if (/例子|举例|为例|示例|比如|并非|错误|不要求|不需要|无需|不代表|不意味着|不等于|不得据此/.test(s)) continue;
    for (const m of s.matchAll(test)) {
      let name=m[1].replace(/^(?:只有当|若|当|假如|如果|本期|要求|至少|需要|其中|规定)/,'').replace(/(?:必须|须|需|应|要求)$/,'');
      if (name.length<2 || /(?:时间|次数|指标|连续|不得|不再|未|无|不能|或者|应当|可达|假定|仅需)/.test(name)) continue;
      const pos=m.index+m[0].length;
      if (/^[~到至–—-]|^\/|^每/.test(s.slice(pos)) || /[+-]$/.test(s.slice(0,m.index))) continue;
      const pattern=new RegExp(name+'(?:仅有|为|达|只有|现在是|是|有|等于|达到|已达|刚好|目前为)?([0-9]+(?:[.][0-9]+)?)'+m[4]+'(?![a-zA-Z点天个/至~–—-])','gi');
      const values=[...q.matchAll(pattern)];
      if (values.length!==1 || /不是|并非|不到|估计|大约|约为|接近/.test(q) ||
          /企业|行业|板块|账户|家庭|个人|分母|不同|同比|环比/.test(name)===false &&
          /企业|行业|板块|账户|家庭|个人|分母|不同|同比|环比/.test(q)) continue;
      const before=q.slice(0,values[0].index);
      if (/[A-Za-z]$/.test(before)||/(?:不是|并非|上限|下限|负|合并|净|扣非|非|反向|日均|累计|年化|预测|总|预期|历史)$/.test(before)) continue;
      const x=Number(values[0][1]),y=Number(m[3]),op=m[2];
      if (!Number.isFinite(x+y)) continue;
      const pass=/^(?:>=|≥|不少于|不低于|至少)$/.test(op)?x>=y:
        /^(?:<=|≤|不得超过|不高于|至多)$/.test(op)?x<=y:
        /^(?:>|大于|高于|超过)$/.test(op)?x>y:x<y;
      const id=name.toLowerCase()+'/'+m[4];
      const bucket=results.get(id)||new Map();
      bucket.set(op+y,'按题设，'+name+'为 '+values[0][1]+m[4]+'，'+(pass?'满足':'未满足')+'「'+m[0]+'」这一项。其余前提仍须单独核对。'+ref(r));
      results.set(id,bucket);
    }
  }
  return [...results.values()].filter(bucket=>bucket.size===1).map(bucket=>[...bucket.values()][0]).slice(0,2);
}

function applyQuantities(question,records) {
  const q=tidy(question);
  const rows=records.filter(valid);
  const natural=[annualCount,duration,breadth].map(fn=>fn(q,rows)).filter(Boolean);
  return natural.length?natural:sameMetric(q,rows);
}
module.exports={applyQuantities};
