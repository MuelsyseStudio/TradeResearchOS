'use strict';

// A disagreement about a measured fact is much narrower than two different
// opinions about a topic. Require the *entire* frame, not a shared keyword.
const { disputed } = require('./kb-contrast-focus.cjs');
const date = /(?:19|20)\d{2}(?:年(?:第?[一二三四1-4]季度|\d{1,2}月(?:\d{1,2}日)?)?|Q[1-4]|-\d{2}(?:-\d{2})?)/i;
const measured=/^(?<frame>[^，,。；：:]{4,72}?(?:销售额|营业收入|收入|营收|净利润|销量|出货量|产量|价格|单价|库存|产能|订单量|市占率|利用率|毛利率|增速|利率|成本|用户数)(?:同比|环比)?)(?<verb>为|是|达到|增长|上升|下降|下滑|减少|增加|上涨|下跌|持平|[：:=])(?<value>[+-]?\d+(?:\.\d+)?)(?<unit>万亿元|亿元|万元|美元|元|万吨|吨|亿件|万件|件|万辆|辆|万台|台|万户|户|GW|MW|个百分点|%|％)$/u;
const polarity=/^(?<frame>[^，,。；：:]{4,72}?)(?<state>已经|已|尚未|仍未|未)(?<action>通过验收|完成验收|达标|开工|完工|获批|投产|交付|上市|生效|施行|启动|批准|量产|完成注册)$/u;
const guarded=/如若|若|如果|当[^\s]*时|除非|假设|或|有望|预|可能|应当|争取|计划|将|拟|约|超过|至少|至多|不低于|不超过|目标|估计|测算|据称|声称|传言|否认|未核|未经|尚待|存疑|暂定|区间|附带|更正|撤|曾|此前|旧值|原值|原定|改为|调整|不含|调整后|前值|截至目前|不再/;

function observation(r,day) {
  if (r.claimType!=='fact' || !/事实|披露|公告/.test(r.section) || r.status!=='active') return null;
  const text=r.quote.replace(/\*{2}/g,'').trim().replace(/[。.]$/u,'');
  if (guarded.test(text) || disputed.test(text) || !date.test(text)) return null;
  const data=text.match(measured)?.groups || text.match(polarity)?.groups;
  if (!data || /达到|大于|不到|少于|至今|以来|单月|当月|累计到|昨日|当日/.test(text)) return null;
  const period=date.exec(text)[0];
  if (date.test(text.replace(period,''))) return null;
  const fullDate=period.replace(/年|月/g,'-').replace(/日$/,'').split('-');
  const exact=fullDate.length===3 && fullDate[2] && fullDate.map(s=>s.padStart(2,'0')).join('-');
  if (exact && (exact>day || !Number.isFinite(Date.parse(exact)) ||
    new Date(exact).toISOString().slice(0,10)!==exact)) return null;
  // States and stock measures can change within a period. Require an
  // explicit cut-off, not an undifferentiated year or quarter.
  if ((data.action || /价格|单价|库存|产能|利率|用户数/.test(data.frame)) &&
      (!exact || !/截至|截止到|日终/.test(data.frame))) return null;
  if (!exact && Number(period.slice(0,4))>=Number(day.slice(0,4))) return null;
  const entity=data.frame.replace(date,'').replace(/(?:同比|环比)$/,'')
    .replace(/销售额|营业收入|收入|营收|净利润|销量|出货量|产量|价格|单价|库存|产能|订单量|市占率|利用率|毛利率|增速|利率|成本|用户数/gu,'').trim();
  // A pronoun can refer to different entities on different cards.
  const name=entity.replace(/截至|截止到|日终/g,'');
  if (name.length<2 || /^(?:其|本|该|此|某|各|同|公司|集团|行业|上月|昨日|本月|今年|项目|总计|合计|全年|季度|国内|海外|春季|夏季|秋季|冬季)/.test(name) ||
      /未|非|否|除|不|前后|变化|分别|等|类似|[\s\/]/.test(name)) return null;
  if (data.action) return {...data,value:/未/.test(data.state)?'否':'是'};
  const verb=data.verb, kind=/增长|上升|下降|下滑|减少|增加|上涨|下跌/.test(verb)?'variation':'level';
  if (verb==='持平' || (kind==='variation' && (/^[+-]/.test(data.value) || !/同比|环比/.test(data.frame)))) return null;
  const value=(/下降|下滑|减少|下跌/.test(verb)?-1:1)*Number(data.value);
  if (!Number.isFinite(value) || Math.abs(value)>Number.MAX_SAFE_INTEGER) return null;
  return {frame:data.frame,kind,value,unit:data.unit};
}

function opposed(records,day) {
  if (records.some(r=>r.role==='update' || r.role==='context')) return null;
  const [a,b]=records.slice(0,2).map(r=>observation(r,day));
  if (!a || !b || a.frame!==b.frame || a.kind!==b.kind || a.action!==b.action || a.unit!==b.unit ||
      a.value===b.value) return null;
  return {
    conflict:true,title:'原句互斥，暂不判定哪一方正确。',
    reason:'[1] 与 [2] 在“'+a.frame+'”'+(a.action?'是否已'+a.action:'的同一指标和单位')+'上给出不同结果。按字面相同的条件，两项不能同时为真。',
    test:'请核对同日原始披露、统计范围和更正记录。如果两边实际对应不同批次、时点或版本，互斥判断就不成立。'
  };
}

const ref=r=>'['+r.n+']';
const find=(rows,re)=>rows.find(r=>re.test(r.quote));
const signal=(r,re)=>ref(r)+'“'+r.quote.match(re)[0]+'”';
const withdrawal=/本版本未找到|未见原文|无法核实|出处未明|疑似.{0,4}推演|未获证实|缺乏依据|未能查证|未找到原始证据/;
const proposal=/择机|落地时点待验证|预期阶段|宣布研究|征求意见|筹划|拟议/;
const forecast=/预计|预测|预期|目标|有望|或将|或[增降低升至]|拟于|力争|计划|基准情景/;
const actual=/正式启动|开始供货|已启动|宣布启动|已实现|已完成|已发生|已交付|实际交付|正式开工|已投产|正式推出|新增[^\n。；，]{0,22}\d+(?:个|项|家|份|台)|正式供货/;
const badTimeline=/未能|未曾|尚未|不代表|否认|无法确认|没有|如果|假设|拟定|计划|预计|拟于|或将/;
const relative=/当时|当日|当天|同日|原来|首次|后来|后续|已经|是否已|阶段|兑现|进度|时间表|目标时间/;

// Keep the subject with the matching verb. If it would take a paragraph
// to establish the scope, point to the full passage rather than truncating.
function scopedSignal(r,re) {
  if (r.quote.length<=145) return ref(r)+'“'+r.quote+'”';
  const scope=r.quote.match(/[（(][^()（）]{3,90}[)）]/g)?.filter(p=>re.test(p));
  if (scope?.length!==1) return signal(r,re);
  return ref(r)+'“'+scope[0].slice(1,-1)+'”';
}

function timing(q,main,body) {
  if (!relative.test(q)) return null;
  // Never upgrade a later confirmation or an observation condition to a
  // contemporaneous fact. Only explicitly asserted actions count here.
  const observed=main.filter(r=>actual.test(r.quote) && !badTimeline.test(r.quote) &&
    !forecast.test(r.quote) && !/目标|情景|或降至|或增至|一旦|条件|未启动|未完成|待确认|疑似|传闻|即将|可能|能否|将于|尚待/.test(r.quote));
  const estimate=main.filter(r=>forecast.test(r.quote) && !/超预期|上调预期|高于预期|低于预期|符合预期/.test(r.quote.replace(/此前预期/g,'')));
  if (observed.length!==1 || estimate.length!==1 || observed[0].id===estimate[0].id) return null;
  const a=observed[0],b=estimate[0], revision=body.find(x=>x.id===b.id && x.role==='update' && /确认|实现|兑现|实际/.test(x.quote));
  if (/在建|管线|交付率|估值/.test(q)) return null;
  return {
    title:'一项有进展记录，另一项只能按当时的目标或预测记录。',
    reason:scopedSignal(a,actual)+' 是卡内记载的进展。'+scopedSignal(b,forecast)+' 中的目标或预期，不能写成当时已启动或已兑现。'+
      (revision?ref(revision)+' 属后续材料，不能倒填先前的已知信息。':''),
    test:'若要改写后者的进度，需找到截至所问时点已公开、明确列出该事项实际进展的原始记录。'
  };
}

// Identify a rule's scope independently on each side. Evaluate questions
// about transferring a conclusion separately from questions about exclusion.
const methods=[
  [/样本外|过拟合|参数.{0,4}(?:最优|峰值)|滚动验证|walk-forward/i,'样本选择与验证',
    '筛选出的最好结果可能有选择偏差，需冻结参数再做独立样本或滚动验证。'],
  [/收益自相关|评估期|回测区间|胜率|年化收益|夏普比率|Sharpe/i,'绩效度量',
    '单个指标过线不等于经独立验证，还要核对评估期和收益序列。'],
  [/实际业绩|已定价预期|预期差|一致预期/,'预期基准',
    '判断是否超预期要核对事件前已定价的基准，超过另一份预测并不足够。'],
  [/风险溢价|指数反弹|产业现金流|行业相对|行业景气/,'市场与行业表现',
    '大盘变化不代表行业基本面同步变化，须另查行业相对表现及实际经营证据。'],
  [/技术走势|个股价格|价格反应|公告.{0,18}(?:涨跌|股价|走势|价格)/,'消息与个股反应',
    '价格反应只能检验市场如何解读信息，不能据此推翻正式披露的事实。'],
  [/落地日|事件落地|事件.{0,10}炒作|催化剂.{0,10}走势|反复炒作/,'事件前后的走势',
    '市场反应是有条件的经验规律，不能把某个日期直接当作趋势终点。'],
  [/领先.{0,10}\d|时滞|滞后期|提前.{0,6}(?:月|季度|天)|窗口期/,'时间窗口',
    '时滞只属于原文指定的起点和终点，不能直接移给另一对变量。'],
  [/产业链|上游|下游|供求传导|传导链/,'传导路径',
    '传导顺序不等于固定时长，推断瓶颈也不能确定它实际出现的日期。'],
  [/终值|估值构成|估值结构|现值占比/,'估值构成',
    '存量现金流可以有终值，某部分在估值中的占比不是新增投资创造的价值。'],
  [/资本成本|投入资本回报|ROIC|WACC/i,'资本回报',
    '增量价值取决于回报能否超过资本成本，回报刚好覆盖成本时没有超额贡献。'],
  [/容量内|超容量|资金规模|资金量|拥挤度|容纳资金/,'规模与绩效',
    '即使绩效对规模不敏感，也不能据此推断每笔交易都没有成本。'],
  [/冲击成本|交易成本|滑点|佣金|印花税/,'执行费用',
    '总成本和分项费用不能互换，比较前还需统一市场、样本和交易规模。'],
];

function boundaryNote(q,records,words) {
  const terms=words(q);
  const tests=records.filter(r=>r.role==='boundary' && /失效|证伪|例外|反例|不适用/.test(r.section));
  const scored=tests.map(r=>({r,matches:terms.filter(t=>t.length>=2 && r.quote.toLowerCase().includes(t))}))
    .sort((a,b)=>b.matches.length-a.matches.length);
  if (!scored.length) return null;
  const checks=scored.map(({r})=>{
    const detail=r.quote.length<=100 && !/买入|卖出|加仓|减仓|清仓|止损|建仓|埋伏/.test(r.quote)?
      '“'+r.quote+'”':'所列条件';
    return r.id+' '+ref(r)+detail;
  });
  return '以下是卡内限制或反例，未确认已发生。'+checks.join(' / ')+' 若相应条件得到验证，须重新评估该侧判断。';
}

function compareMethods(q,main,body,records,words) {
  const examples=body.filter(r=>r.role==='example' || /历史案例|历史样本/.test(r.section));
  const event=find(examples,proposal) || body.find(r=>r.role==='context' && /≠即时|非即时|不等于落地/.test(r.quote) && proposal.test(r.quote));
  if (event && relative.test(q) && /实施|生效|替换|切换|改用|启用|发布|落地|施行|执行|启动/.test(q)) return {
    title:'不能确认当时已经生效。',
    reason:signal(event,proposal)+' 指向的是尚待落实的阶段。发布研究意向和改变实际操作是两个步骤，前者不证明后者。同一出处的转述也不能重复计数。',
    test:'核对正式实施文件的生效日及第一笔符合新规则的实际记录。'
  };
  const facets=main.map(r=>methods.find(([re])=>re.test(r.quote)));
  const test=boundaryNote(q,records,words);
  const demands=/必然|一定|就是|就能|等于|说明|证明|按零|直接|背书|免除|足以|能确认|可以确认|能用|当成|套用|视为|支持/.test(q);
  if (facets.every(Boolean) && facets[0]!==facets[1] &&
      !main.some((r,i)=>facets[1-i][0].test(r.quote) && facets[i][0].test(main[1-i].quote))) {
    return {
      title:demands?'不能直接推出。两条方法可以在各自范围内成立。':'两者可以在各自范围内成立。',
      reason:main.map((r,i)=>signal(r,facets[i][0])+' 讨论'+facets[i][1]+'。'+facets[i][2]).join(''),
      test:test || '用同一批样本固定观察窗口和触发条件。若两种方法对同一结果给出相反预测，再用样本外表现检验。'
    };
  }
  if (!test) return null;
  return {
    genericMethod:true,
    title:'现有证据还不能认定两项方法互斥。',
    reason:'[1] 与 [2] 需要在同一对象、同一阶段和相同前提下给出相反结论才构成冲突。条件不同，不能把一侧的结果套给另一侧。',
    test
  };
}

function contrastClaims(q,citations,words,day) {
  const records=citations.map((c,i)=>({...c,n:i+1}));
  const main=records.slice(0,2);
  if (main.length!==2 || main.some(r=>r.status!=='active' || /映射/.test(r.section))) return null;
  const hard=opposed(records,day);
  if (hard) return hard;
  const body=records.filter(r=>['left','right','context','original','example','update'].includes(r.role));
  const uncertain=find(main,withdrawal);
  if (uncertain) return {
    title:'证据不足，不能当作已经核实，也不能据此判为相互矛盾。',
    reason:signal(uncertain,withdrawal)+' 限定了证据范围。未查到不等于证伪，另一段相关材料也不能替代对原说法的直接核实。',
    test:/合同|订单/.test(q)?'需补原始文本、适用范围和点名交易双方的合同或分项披露。':'需核查同一主体、日期、事件和原始记录，再判断能否合并。'
  };
  if (main.some(r=>disputed.test(r.quote))) return null;
  if (main.every(r=>r.id.startsWith('M:'))) return compareMethods(q,main,body,records,words);
  if (relative.test(q)) return timing(q,main,body);
  return null;
}

module.exports={contrastClaims};
