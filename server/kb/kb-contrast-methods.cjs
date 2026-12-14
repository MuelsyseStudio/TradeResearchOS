'use strict';

// Read only already-visible spans, never a second copy of the card or a new
// search. Notes can explain a local rule but cannot corroborate a claim.
const clean = t => t.normalize('NFKC').toLowerCase().replace(/[\s*_]/g,'');
const {applyQuantities}=require('./kb-contrast-quantities.cjs');
const {infer,excerpt,candidates}=require('./kb-contrast-inference.cjs');
const note = /^附注与补充字段/;
const allowed = /^(?:核心论断|核心命题|核心观点|逻辑链|因果|机制|适用|失效|反例|证伪|增订|校准|冲突双方|冲突点|折中思路|判别变量)/;
const rejected = /历史版本|旧稿|历史留档|更新日志|原文关联|废弃|修订历史|参考链接|引用目录/;
const warning = /更正|修正|纠偏|撤回|误引|勘误|未证|尚未核|不能裁定|本版本未|已推翻|原文未|不证明/;
const stop = /^(?:能否|是否|所以|怎样|如何|支持|以及|或者|直接|可能|一个|属于|两个|同时|结论|解释|现象|只有|目前|问题|这里|分别|为什么|什么|说明|确认|还是|需要|可以|不能|对比|成立|假设|时候|那么|遇到|市场|应该|必须|出现|没有|依据|规则|判断|证据|条件|公司|情况|已经|这些|原文|两者|冲突|矛盾)$/;
// Synonyms contribute to retrieval only. None supplies an answer or a number.
const families = [
  /派息|连息|股息|分红/, /原著|原书|原典|作者|原版/, /适配|改法|本地|校准|重标定|迁移|改造/,
  /例外|失效|解除|取消|恢复|修复|破坏|证伪/, /因果|导致|驱动|原因|为什么|解释|机制/,
  /保证|必然|一定|充分|足以|肯定|无条件|能否|必须|非做不可/, /反弹|回升|复苏|修复/,
  /造假|舞弊|排雷|定罪|定性|误伤/, /核查|排查|核验|交叉|验证|排除|辨别/,
  /连续调仓|动态复制|连续交易|动态对冲/, /趋势|顺势|单边/, /回复|回归|反转/,
  /股价收益比|市盈率|\bpe\b/i, /倍数|估值|定价/, /增速|增长率|同比/, /份额|市占率/,
  /优先|先看|先用|先后|次序|顺序/, /进场|入场|进攻|买入|开仓/, /离场|退出|平仓|止损/,
  /分歧|争议|争论|分化/, /期限|持有期|时间窗|周期|阶段/, /波动性|波动率/,
  /否决|否定|推翻|反驳|推断|推出/, /退潮|情绪|梯队/, /杠杆|负债|借款|融资/,
  /不可|禁止|严禁|不宜|不能|不适用|不得|不应/, /逆转|反例|反之|相反|反过来|反向/
];

function termsOf(text) {
  const t=clean(text.replace(/(?:CF|M|C)\s*[:：_-]\s*\d+/gi,' '));
  const terms=new Set();
  for (const m of t.matchAll(/[一-鿿]+|[a-z][a-z0-9+]*|\d+(?:\.\d+)?%?/g)) {
    const w=m[0];
    if (/^[一-鿿]/.test(w)) {
      for (let i=0;i<w.length-1;i++) {
        const pair=w.slice(i,i+2);
        if (!stop.test(pair)) terms.add(pair);
      }
    } else if (w.length>=2 && !/^20\d\d$/.test(w)) terms.add(w);
  }
  return [...terms];
}

function classify(s,head) {
  if (/^冲突双方/.test(s.section)) return '分歧';
  if (/^冲突点/.test(s.section)) return '争点';
  if (/^折中思路|^判别变量/.test(s.section)) return '判据';
  if (s.amendment || /更正|纠偏|勘误|撤回|不能裁定/.test(s.text)) return '修订';
  if (/^失效|^证伪|^反例/.test(s.section) || /HLG证伪/.test(head)) return '反例';
  if (/^适用/.test(s.section) || /HLG前提/.test(head)) return '前提';
  if (/^逻辑|^因果|^机制/.test(s.section) || /HLG机理/.test(head)) return '机制';
  if (note.test(s.section)) return /适配|本地/.test(head)?'本地':'补注';
  return '主张';
}

function poolFor(card, day) {
  const headers=new Map(), rows=[];
  for (const s of card.passages) {
    if (s.revision!==card.revision || s.card!==card.id || rejected.test(s.section)) continue;
    if (!headers.has(s.line)) headers.set(s.line,s.text);
    const head=headers.get(s.line);
    if (note.test(s.section)) {
      if (!/^\s*[-* ]*(?:附注-HLG(?:前提|机理|证伪)|参数字典|A股适配|本地适配)/.test(head)) continue;
    } else if (!allowed.test(s.section)) continue;
    if (s.text.length<5 || s.text.length>1500 || /^(?:[-* ]*)?(?:关联|参考链接|仅更新|滚动续期)/.test(s.text)) continue;
    if (s.amendment?.date>day || (note.test(s.section) &&
        (head+' '+s.text).match(/\d{4}-\d{2}-\d{2}/g)?.some(date=>date>day))) continue;
    rows.push({s,kind:classify(s,head),text:clean(s.text)});
  }
  return rows;
}

function rank(rows, query) {
  const terms=termsOf(query);
  const groups=families.filter(re=>re.test(query));
  const freq=new Map(terms.map(w=>[w,rows.filter(r=>r.text.includes(w)).length]));
  for (const r of rows) {
    const hits=terms.filter(w=>r.text.includes(w));
    const lexical=hits.reduce((a,w)=>a+Math.min(4,w.length)*Math.log2(2+rows.length/(1+freq.get(w))),0);
    const matches=groups.filter(re=>re.test(r.text)).length;
    r.hits=hits;
    r.score=(lexical+3*matches+(/主张|机制/.test(r.kind)?4:0)+
      (warning.test(r.s.text)?4:0))/(1+r.text.length/370);
  }
  return rows.sort((a,b)=>b.score-a.score || a.s.start-b.s.start);
}

// A contrast has several subquestions. Do not spend every slot repeating
// the most salient keyword while losing the exception or the local variant.
function choose(rows,q) {
  const picks=[];
  const add=r=>{
    if (!r || picks.includes(r) || picks.some(p=>p.text===r.text)) return;
    picks.push(r);
  };
  const best=(re,predicate=()=>true)=>rows.find(r=>re.test(r.kind)&&predicate(r));
  add(best(/主张|分歧/));
  add(best(/机制|判据/));
  add(best(/前提/));
  add(best(/反例/));
  add(best(/修订/,r=>warning.test(r.s.text) || r.hits.length));
  if (/原|校准|标准|本地|A股|参数|适配|区分|门槛|倍|阈值/i.test(q)) add(best(/本地/));
  add(best(/补注/,r=>r.hits.length>=2));
  // Select previous or following clauses only if they are themselves visible.
  for (const part of q.split(/[？?！；]/).filter(x=>x.trim().length>=6).slice(-3)) {
    const rq=termsOf(part);
    const gain=r=>rq.filter(w=>r.hits.includes(w)).length;
    const win=rows.filter(r=>gain(r)>=2).sort((a,b)=>gain(b)-gain(a))[0];
    add(win);
  }
  const {necessary,disqualifier,special}=candidates(rows);
  if (/例外|排除|失效|直接|反例|换成|规则|冲突/.test(q)) add(disqualifier);
  if (/前提|要求|缺|补|输入|推算|准确|精确|算出|必要|凭|证明/.test(q)) add(necessary);
  if (/分母|例子|示例|阈值|上限|比例|风控|仓位/.test(q)) add(special);
  const covered=new Set(picks.flatMap(r=>r.hits));
  for (const r of rows) {
    if (picks.length>=9) break;
    if (!picks.includes(r) && r.hits.some(w=>!covered.has(w))) {
      add(r);
      r.hits.forEach(w=>covered.add(w));
    }
  }
  return picks;
}

function selectMethodEvidence(cards, q, day, citations, record) {
  if (!cards.every(c=>(c.id.startsWith('M:') && c.status==='active') ||
      (c.id.startsWith('CF:') && c.status==='open'))) return null;
  const occupied=new Map(citations.map((r,i)=>[r.spanId,i+1]));
  const data=cards.map(card=>rank(poolFor(card,day),q));
  const sets=data.map(rows=>choose(rows,q));
  let available=10800-citations.reduce((a,r)=>a+r.quote.length+115,0);
  for (let j=0;j<Math.max(...sets.map(s=>s.length));j++) {
    for (const [i,card] of cards.entries()) {
      const r=sets[i][j];
      if (!r || occupied.has(r.s.id) || r.s.text.length+115>available) continue;
      const role=note.test(r.s.section)?'localNote':
        ({前提:'premise',反例:'boundary',机制:'mechanism',判据:'criterion',修订:'update',分歧:'sides'})[r.kind] || 'context';
      citations.push(record(card,r.s,role));
      occupied.set(r.s.id,citations.length);
      available-=r.s.text.length+115;
    }
  }
  return data.map(rows=>rows.filter(r=>occupied.has(r.s.id)).map(r=>({...r,n:occupied.get(r.s.id)})));
}

const ref = r => '['+r.n+']';
function quoted(r) {
  return ref(r)+'「'+r.s.text+'」';
}

// Explain the logical step only when the two premises can actually be
// pointed to. The question may route a test, never satisfy its preconditions.
function bridge(q, sides) {
  const all=sides.flat();
  const find=(re,rows=all)=>rows.find(r=>re.test(r.s.text) &&
    !/误引|旧版误|撤回|已废弃|原误|未找到|并不存在|已作废|不支持|不能支持|不适用|禁止使用|不采用|否认|无法支持|未能证明|不考虑/.test(r.s.text));
  function between(a,b) {
    for (const i of [0,1]) {
      const left=find(a,sides[i]),right=find(b,sides[1-i]);
      if (left && right) return ref(left)+ref(right);
    }
    return '';
  }
  const notes=[];
  const add=(refs,text)=>{ if(refs) notes.push(text+' '+refs); };
  const directory=find(/目录.{0,20}(?:不能|不足|仅|只)|章节.{0,10}不能/);
  if (directory && /目录|章节|原书|原文|作者/.test(q)) {
    add(ref(directory),'目录只能证明有对应章节。是否强制使用某种方法、是否排除替代方案，还缺作者论证该要求的正文。');
  }
  if (/差价|价差|配对|均值|趋势|方向/.test(q)) {
    add(between(/期货.{0,10}趋势|趋势.{0,12}期货|单边趋势/,/价差.{0,18}回归|均值回复|配对交易/),
      '可以并存。趋势研究单个价格的方向，配对研究相对价差。两个价格一起走出趋势时，价差仍可能回归。还须检验维持价差的经济联系是否断裂。');
  }
  if (/复制|对冲|平价|调仓/.test(q) && find(/跳空|流动性枯竭/)) {
    add(between(/欧式.{0,12}平价|put.call parity/i,/动态对冲|连续交易|动态复制/),
      '静态平价约束同条件合约的到期支付，不能保证途中每次都能成交。跳空或缺流动性会破坏连续调仓，复制失败本身也无法推翻静态支付关系。');
  }
  if (/定性|造假|舞弊|定罪|认定/.test(q) && find(/周转|回款|囤货/)) {
    add(between(/存货|制造费用|毛利率|现金流/,/舞弊|定罪|误伤|疑罪/),
      '这些迹象可以触发买前风险否决，仅凭它们不能认定舞弊。排查时先找能产生同一现象的正常经营原因，再用后续周转和回款检验。');
  }
  if (/估值|盈利|倍数|PEG|低估/i.test(q) && find(/增速|增长/)) {
    add(between(/周期.{0,22}PEG|PEG.{0,30}周期/i,/周期对周期|跨周期|标准化盈利/),
      '回升期低基数放大当期增速，低 PEG 不能单独证明便宜。先用完整周期的正常化盈利作分母，再核对倍数对应的跨周期增速。若经营结构永久改变，历史均值需要重估。');
  }
  if (/原书|原著|本地|校准|参数|适配|改法|阈值|标准/.test(q)) {
    const local=all.filter(r=>r.kind==='本地' && r.hits.length).sort((a,b)=>b.score-a.score)[0];
    const original=local && all.find(r=>r.s.card===local.s.card && r.kind==='主张' && r.hits.length);
    if (original) add(ref(original)+ref(local),'区分卡片转述的原标准和本地适配。后者的门槛不能归给原作者，也不能用另一指标的年限或分母替代。');
    const equity=find(/ERP|权益风险溢价|股权风险溢价/,all.filter(r=>/伪平价|机械套用|股权风险溢价|权益风险溢价/.test(r.s.text)));
    if (equity && /债息|收益率|利率/.test(q)) {
      add(ref(equity),'债息倒数没有计入要求的权益风险补偿，不能直接作为股票估值上限。');
    }
  }
  if (/优先|冲突|必须|一定|非做不可|强制|否决|放弃|降级/.test(q)) {
    add(between(/降级|可去可不去|可放弃|一票否决|暂停参与/,/优先|信号|竞价|确认买点|入场/),
      '局部信号只在其前提下用于排序。另一侧的降级或否决条件若仍成立，不能据此推出必须参与。恢复还要另验解除条件。');
  }
  const cost=find(/固定制造费用.{0,20}存货|存货.{0,20}固定制造费用/);
  if (cost && /存货|库存|产销率|毛利/.test(q)) {
    add(ref(cost),'若增产后有产品未销售，本期部分固定制造费用会随存货留在账上。当期分摊的单位固定成本可能降低，结转成本相对减少，去库时影响可能反转。');
  }
  if (/信号|指标|策略|网格|下沿|越界|预案|一路|可以|撤销|解除/.test(q)) {
    const limits=between(/窗口.{0,15}不稳|滞后.{0,8}不稳定|估计.{0,10}误差/,/下破|上破|触发止损|击穿|边界纪律/);
    add(limits,'指标提供状态线索，边界规则约束失效后的风险。即使指标偏向原状态，短窗口估计也可能不稳，不能用它取消已经触发的退出或停止条件。');
  }
  return notes.slice(0,3);
}

// Compare deontic polarity only for the *same* action and a stated
// premise on both sides. Different premises may overlap; never infer they
// are disjoint just from different wording.
function compareConditionalRules(sides) {
  const rule=/^(?:若|如果|当|仅当)?(?<when>[^，,。；：:！？]{2,46})[，,]\s*(?:则)?(?<verb>不得|禁止|严禁|不允许|必须|应当|允许|可以)(?<action>[^，,。；：:！？]{2,36})[。；]?$/;
  const groups=sides.map(rows=>rows.flatMap(r=>{
    if (r.kind!=='主张' || !r.hits.length || warning.test(r.s.text) ||
        /仅当|只有|才可|除非|仅限|方可|只在/.test(r.s.text)) return [];
    const m=r.s.text.match(rule);
    if (!m || /否则|或|除非|建议|不一定|并非|未必|可能|而非|例外|不应|不得|取消|停止|不再|无需/.test(m.groups.action)) return [];
    return [{r,...m.groups,deny:/不得|禁止|严禁|不允许/.test(m.groups.verb)}];
  }));
  for (const x of groups[0]) for (const y of groups[1]) {
    if (x.deny===y.deny || x.action!==y.action) continue;
    const both=ref(x.r)+ref(y.r);
    const scopes=sides.map(rows=>rows.filter(r=>r.kind==='前提').map(r=>r.s.text).sort());
    if (JSON.stringify(scopes[0])!==JSON.stringify(scopes[1])) {
      return '先核适用范围。即使触发词相同，两个适用范围能否重叠仍待确认，不能直接判为互斥。'+both;
    }
    if (/例外|除外|除非|仅限|撤回|取消|纠偏|更正|失效/.test(sides.flat().filter(r=>r.kind==='修订').map(r=>r.s.text).join(' '))) return null;
    if (x.when===y.when) {
      return '按所引条文，在「'+x.when+'」这一前提下，对「'+x.action+'」分别写作「'+x.verb+'」和「'+y.verb+'」，要求相反。'+both+' 须再核适用对象、例外与生效版本，暂不裁决。';
    }
    return '两边对「'+x.action+'」的要求相反，但触发条件分别是「'+x.when+'」和「'+y.when+'」。'+both+
      ' 若两个条件同时满足，才需要解决这项冲突。若只满足一侧，另一条不能据此触发。';
  }
  return null;
}

function explainMethods(q,sides,base) {
  if (!sides || sides.some(rows=>!rows.length)) return null;
  const examples=sides.flat();
  const ordered=[...examples].sort((a,b)=>b.score-a.score);
  const rule=compareConditionalRules(sides);
  const logical=infer(q,sides);
  const routed=bridge(q,sides);
  const numeric=applyQuantities(q,ordered);
  const lead=rule?[rule]:[...numeric,...(routed.length?routed:logical.notes)].slice(0,4);
  const open=examples.some(r=>r.s.card.startsWith('CF:'));
  const anchors=ordered.filter(r=>r.hits.some(h=>! /^\d/.test(h)));
  if (!anchors.length && !open) return null;
  const selected=[];
  const take=r=>{
    if (!r || selected.includes(r) || r.s.text.length>395 && !excerpt(r) ||
        selected.some(p=>p.text.includes(r.text))) return;
    selected.push(r);
  };
  const best=(pool,pattern,predicate=()=>true)=>pool.find(r=>pattern.test(r.kind) && predicate(r) && (r.s.text.length<=395 || excerpt(r)));
  for (const rows of sides) {
    const action=best(rows,/主张|争点|分歧/,r=>r.hits.length);
    const direct=best(rows,/补注|前提|反例/,r=>r.hits.length>=3);
    take(direct && direct.score>1.6*(action?.score||0)?direct:action || best(rows,/主张|争点/) || rows[0]);
    const exception=best(rows,/反例|前提|机制|补注/,r=>r.hits.length>=2);
    if (exception && exception.score>(action?.score||0)) take(exception);
  }
  for (const r of logical.used) take(r);
  // Preserve the explicit qualification even if it scores below the premise.
  for (const rows of sides) {
    take(best(rows,/判据|修订/,r=>r.kind==='判据' || warning.test(r.s.text) && r.hits.length || r.hits.length>=3 && r.s.amendment));
  }
  if (/条件|场景|环境|前提|适用|能否|能不|什么时候|哪些|同时|直接|哪种|如果|假如|非做不可|可不可以/.test(q)) {
    for (const rows of sides) take(best(rows,/前提/,r=>r.hits.length || r.s.text.length<=105));
  }
  const asksLocal=/原典|原书|原文|校准|适配|改法|本地|标准|参数|门槛|数字|阈值|倍数/.test(q);
  if (asksLocal) {
    const local=best(ordered,/本地/,r=>r.hits.length);
    take(local);
    if(local) take(best(ordered,/本地/,r=>r.s.card===local.s.card && r!==local &&
      r.s.line===local.s.line && /门槛|校准|调整|变体|修订/.test(r.s.text)));
  }
  take(best(ordered,/补注/,r=>r.hits.length>=2));
  for (const rows of sides) {
    if (!lead.length || /机制|原理|怎么|为何|为什么|因果|推导/.test(q))
      take(best(rows,/机制/,r=>r.hits.length || r.s.text.length<=95));
    take(best(rows,/反例/,r=>r.hits.length>=2 || /失效|例外|推翻|反例|解除|恢复|证伪|取消|照搬/.test(q)));
  }
  // If one requested term occurs only in a different clause, include the
  // clause rather than a second near-duplicate of the highest-scoring one.
  const seen=new Set(selected.flatMap(r=>r.hits));
  for (const r of anchors) {
    if (selected.length>=7) break;
    if (r.hits.filter(h=>!seen.has(h)).length>=2) {
      take(r);
      if(selected.includes(r))r.hits.forEach(h=>seen.add(h));
    }
  }
  if (sides.some(rows=>!rows.some(r=>selected.includes(r)))) return null;
  for (const r of ordered) {
    if (lead.some(v=>v.includes(ref(r))) && r.kind==='主张' && r.hits.length>=2) take(r);
  }
  const caveat=ordered.find(r=>r.kind==='修订' && warning.test(r.s.text) && r.hits.length);
  if (caveat) {
    take(caveat);
    if (!selected.includes(caveat)) return null;
  }
  const relevant=sides.every(rows=>rows.some(r=>anchors.includes(r)));
  let conclusion='';
  if (open) conclusion='以下按冲突卡提出的判据分析，争议仍开放。';
  else if (!relevant && !lead.length) conclusion='一侧缺少与问题直接对应的子句，不能用另一侧补出结论。';
  else if (!lead.length && !base) {
    if (/互斥|冲突|矛盾|相反|推翻|并存|同时成立|打架/.test(q)) {
      conclusion='两侧的适用前提要先取交集。只在交集内对同一结果给出相反要求，才算直接冲突。';
    } else if (/只要|只凭|一定|保证|足以|必然|直接|就能|必须/.test(q)) {
      conclusion='不能直接当成充分条件。要逐项核对两侧的适用前提，并排除下面的失效情形。';
    } else {
      conclusion='先按两张卡的实际限定分别判断，缺失的前提保留待核。';
    }
  }
  const preview=selected.sort((a,b)=>a.n-b.n);
  const blocks=sides.map(rows=>{
    const parts=preview.filter(r=>rows.includes(r) && !lead.some(line=>line.includes('「'+r.s.text+'」'+ref(r))));
    const key=rows[0].s.card;
    const order=['争点','分歧','主张','修订','本地','补注','前提','机制','反例','判据'];
    parts.sort((a,b)=>order.indexOf(a.kind)-order.indexOf(b.kind));
    const label=r=>r.kind==='反例'?'失效或反例（未确认发生）':r.kind;
    if (!parts.length) return '';
    return key+'　'+parts.map(r=>{
      const short=r.s.text.length>245 && r.kind!=='修订' && (r.kind!=='判据'||r.s.text.length>395) && excerpt(r,/例外|若|规则|失效|判别|前提|→|必须|排除|一票否决/);
      return label(r)+(short?'节选 '+short:' '+quoted(r));
    }).join('\n');
  });
  const lines=[...lead,conclusion,...blocks].filter(Boolean);
  if (lines.join('\n').length>2450) {
    const essential=selected.filter(r=>logical.used.has(r)||r.kind==='修订'||r.kind==='判据');
    for (const side of sides) if (!essential.some(r=>side.includes(r))) essential.push(side.find(r=>selected.includes(r)));
    const short=[...lead,conclusion,...essential.map(r=>r.s.card+' '+r.kind+' '+quoted(r))].filter(Boolean).join('\n\n');
    return short.length<=2450?short:null;
  }
  return lines.join('\n\n');
}

module.exports={selectMethodEvidence,explainMethods};
