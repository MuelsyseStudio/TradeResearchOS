'use strict';

// Inference here is constrained to the cited passages. Question text can
// request an operation, but cannot provide either premise of the operation.
const exception=/只在|仅在|必须同时|除非|即使|不必然|明确排除|不适用|除外|例外|不宜|不能照搬|必须改|改用|改盯|但若|一票否决|不允许|严禁|禁止|不得|除非|仅限|不成立|误伤|失效|反例|假突破|不默认/;
const invalid=/原误|已撤回|原卡误|史料不足|未找到|不再适用|未经核准|作废/;
const formula=/公式|计算|折算|测算|反推|换算|分子|分母|必须取得|前提是|必要条件|单位|等于|[×÷=]/;
const consequence=/→|导致|从而|意味着|才是|须|因而|一旦|转为|取决于|才可|除非|否则|使得|如果|若|必须|不宜|仍可|只能/;
const scope=/只要|必要|充分|只凭|能否|可以|能不能|一定|必然|总是|必[涨跌砸买卖]|分情况|一概|只看|仅凭|就能|还能|怎么判断|例外|反例|前提/;
const joint=/同时|共同|一起|兼容|并存|共存|同一时|两种|都可能/;
const transition=/前后|之前|之后|先后|变成|过后|阶段|转折|还能|切换|刚刚|换成|后来/;
const numeric=/分母|比例|占比|百分比|上限|下限|阈值|仓位|基数|倍数|百分点/;
const precision=/算出|推算|算准|确数|精确|准确|具体数|倒推|估算|缺什么|要补|需要什么|能确认/;
const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[\s*_]/g,'');
const ref=r=>'['+r.n+']';

// Select a contiguous subclause, never stitch together words from separate
// contexts. Keep the complete passage at the cited location, including any
// competing branches. Reject ambiguous introductions and solitary numbers.
function excerpt(r,bonus) {
  const full=r.s.text;
  const chunks=full.split(/(?<=[。；！？])|(?=[①②③④⑤⑥⑦⑧⑨])/u)
    .map(t=>t.trim()).filter(t=>t.length>=7);
  const score=t=>r.hits.filter(h=>normalize(t).includes(h)).length*4+
    Number(bonus?.test(t))*7+Number(consequence.test(t))*3-Math.min(5,t.length/75);
  const part=chunks.filter(t=>t.length<=236).sort((a,b)=>score(b)-score(a))[0];
  if (!part || part.length<10 || part.length<24 && full.length>100) return null;
  return '「'+part+'」'+ref(r);
}

function candidates(rows) {
  const all=[...rows].sort((a,b)=>b.score-a.score);
  const pick=(re,gate=()=>true)=>all.find(r=>re.test(r.s.text) && gate(r));
  const disqualifier=pick(exception,r=>r.hits.length>0 &&
    /明确排除|不适用|例外|反例|改盯|除非|不得照搬|一票否决|不默认/.test(r.s.text));
  const necessary=pick(/前提是|必须取得|取决于|依赖|才能|所需|要求|需要|必须满足|必须同时|必备/,
    r=>(r.kind==='前提'||r.hits.length) && !/不需要|不要求|不再|不依赖|无须|无需|不取决|不必|并非|不是/.test(r.s.text));
  const special=pick(/为例|举例|假定|示例|例如|校准|因人而异|自身|按.*调整/,r=>r.hits.length>0);
  return {disqualifier,necessary,special};
}

function infer(q,sides) {
  const good=sides.map(rows=>rows.filter(r=>!invalid.test(r.s.text) && r.kind!=='争点'));
  const rows=good.flat().sort((a,b)=>b.score-a.score);
  const one=(re,pool=rows)=>pool.find(r=>re.test(r.s.text));
  const cross=(a,b)=>{
    for (const i of [0,1]) {
      const left=one(a,good[i]),right=one(b,good[1-i]);
      if (left && right) return [left,right];
    }
    return [];
  };
  const notes=[],used=new Set();
  // Quoted policy is contextual evidence. Do not turn a reported opinion
  // or model parameter into an unconditional action.
  const conditional=good.map(group=>group.find(r=>r.hits.length &&
    /只在|必须同时|只有|前提是|仅适用|须先|当且仅当|一旦|只有在|仅在/.test(r.s.text)));
  const contrasts=good.map(group=>group.find(r=>r.hits.length &&
    /而非|反之|反过来|相反|不等于|而是|不能|仅代表|并非|才是|区别|分别/.test(r.s.text)));
  function add(text, ...premises) {
    if (!premises.length || !premises.every(Boolean)) return;
    notes.push(text+' '+[...new Set(premises.map(ref))].join(''));
    premises.forEach(r=>used.add(r));
  }
  const {disqualifier,necessary,special}=candidates(rows);
  const asked=(re)=>re.test(q);
  const dual=good.map(group=>group.find(r=>r.kind==='机制' && consequence.test(r.s.text)) ||
      group.find(r=>r.kind==='判据' || r.kind==='主张' && consequence.test(r.s.text)));
  const branches=rows.filter(r=>r.kind==='判据' && r.hits.length);
  if (asked(numeric)) {
    const [budget,loss]=cross(/家庭总资产|个人.{0,6}总资产|可投资金|入市比例|可支配资产/,/账户回撤|净值回撤|账户净值/);
    if (budget && loss) {
      add('要拆开两个基准。资金配置比例约束可投入的资产，账户回撤衡量净值相对前期高点的损失。一个比例不能直接当另一个比例的触发线。',budget,loss);
    } else if (good.every(group=>one(/%|分母|占比|比例/,group))) {
      const both=good.map(group=>one(/%|分母|占比|比例/,group));
      add('两个比例不能仅凭数字比较。先核分母、时间窗和分别约束的量。',...both);
    }
    if (special && /示例|为例|自身|策略/.test(special.s.text) && /波动|风险基准/.test(special.s.text)) {
      add('示例值只对原设定有意义。换了波动或风险基准，应按新基准校准，不能等到同一个示例值才判断。',special);
    }
  }
  if (asked(precision)) {
    const inputs=one(formula,rows.filter(r=>r.kind==='机制')) || one(formula,rows.filter(r=>r.hits.length));
    if (necessary && inputs && inputs!==necessary && /没有|没给|缺|仅凭|不知|只凭|仅靠|只有|准确|确数|精确/.test(q)) {
      add('缺少对象自身的必要输入就算不出确数。即使方向判断正确，也不能借另一对象的结果填入公式。',necessary,inputs);
    }
  }
  if (asked(/方向|同步|传导|时间差|滞后|领先|拐点|先后|一致/)) {
    const lag=one(/错位|可滞后|先行|不同步|不代表同步|分化|滞后于|时滞/);
    if (lag) add('领先侧有变化时，另一侧仍可能处在更早阶段。不能把前者的拐点日期直接平移给后者。',lag);
  }
  if (asked(transition)) {
    const [prior,later]=cross(/之前|此前|尚未|前期|前高|企稳|蓄势|进行中|出清期|底部|未完成/,/完成后|突破后|突破瞬间|已完成|落地后|兑现后|出清后|后期/);
    if (prior && later) add('两条判断对应不同阶段。先确认转换条件是否已经发生，再使用后一阶段的标准。前段信号不自动延续。',prior,later);
  }
  if (asked(joint) && dual.every(Boolean) && !branches.length) {
    const failures=good.map(group=>group.find(r=>r.kind==='反例') || one(/失效|失灵|风险|例外/,group));
    if (failures.every(Boolean) && /失效|失灵|风险|不管用|失败|回撤|亏损|不奏效/.test(q) &&
        !good.flat().some(r=>/只有|仅当|互斥|相反方向|无法同时|不能同时/.test(r.s.text))) {
      add('两种风险不必相互排斥。若两条传导路径的前提同时具备，就要同时检查两种失效，不能假定其中一种一定能对冲另一种。还须分清发生时点与随后反转。',...dual);
    }
  }
  if (branches.length) {
    const premise=branches.find(r=>/判别|按|变量|前提|动机|分流|如果|一票否决|只有|条件/.test(r.s.text));
    if (premise) {
      const rule=premise.s.text;
      // Explicitly named branches are more useful than the long paragraph
      // that embeds them. Keep the complete cited line for audit.
      const parts=rule.split(/[。；]|(?=[①②③④⑤⑥⑦⑧⑨])|(?<=：)(?=\d+\. )/u).filter(t=>t.length>=12 && t.length<190);
      const labels=parts.map(t=>({t,n:premise.hits.filter(w=>normalize(t).includes(w) && /[一-鿿]/.test(w)).length}))
        .filter(x=>x.n>=2 && /：|→|则|若|降|失效|条件|保持|仍|不要|不得|不宜|应当/.test(x.t)).sort((a,b)=>b.n-a.n).slice(0,2);
      if (labels.length===2 && /如何|怎么|各自|区别|不同|分档|区分|划分|哪些/.test(q)) {
        add('卡内分两种情况判断。'+labels.map(x=>'「'+x.t+'」').join('。')+'。',premise);
      }
      const veto=one(/一票否决|严禁|不可突破|绝对禁止|红线/,branches);
      const split=one(/动机|独立交易|独立操作|另起|新信号/,branches);
      if (veto && split && veto!==split && /交易制度|涨跌停|T\+1/.test(veto.s.text) && /摊薄|补仓|摊平/.test(split.s.text)) {
        add('先检查制度上能否执行，再区分行为目的。预先写计划不能绕过否决条件。退出后按独立信号重评，与为了旧仓降成本继续承担风险，是两次不同的判断。',veto,split);
      } else {
        const axes=[...rule.matchAll(/(?:[①-⑨]|变量[:：])\s*\**(?:先)?(?:看|按)?([一-鿿A-Za-z][^，,。；：:→*①-⑨]{2,25})(?=\*|[：:])/g)].map(m=>m[1]);
        if (axes.length) add('先分清'+axes.slice(0,3).map(t=>'「'+t+'」').join('和')+'。条件不同可以得到不同结果，不能直接把一个情境的结论推广到另一个。',premise);
      }
    }
  }
  if (disqualifier && asked(/例外|排除|例子|适用|换成|反例|能否|转为|哪些|如果/)) {
    const exceptionQuote=excerpt(disqualifier,exception);
    if (exceptionQuote) {
      notes.push('先核例外，命中后不能照搬一般规则。'+exceptionQuote);
      used.add(disqualifier);
    }
  }
  if (!notes.length && asked(scope) && conditional.some(Boolean)) {
    const gate=conditional.find(Boolean);
    const check=one(/证伪|推翻|失效|修复|相反|不再|打破|突破|重新|例外|转强|不符|反向|逆转|失去/,rows.filter(r=>r.kind==='反例'));
    const clause=excerpt(gate,/只在|必须同时|只有|前提是|仅适用|须先|当且仅当|仅在/);
    if (clause) {
      notes.push('不能把局部结论推广到所有情境。限制就写在这句里，'+clause);
      used.add(gate);
      const reverse=check && excerpt(check,exception);
      if (reverse) {
        notes.push('若观察到以下反例，应重新评估原判断。'+reverse);
        used.add(check);
      }
    }
  }
  if (!notes.length && asked(scope)) {
    const limit=one(exception,rows.filter(r=>r.kind==='反例'||r.kind==='前提'||r.kind==='判据'));
    if (limit && dual.every(Boolean)) add('不能一概而论。前提改变时要重新判断，尤其要检查与原方向相反的观察。',...dual,limit);
  }
  if (!notes.length && good.every(group=>group.some(r=>r.hits.length))) {
    const best=good.map((group,i)=>contrasts[i] || conditional[i] || dual[i] || group[0]);
    const pair=best.map(r=>r && excerpt(r,consequence));
    if (pair.every(Boolean) && best[0].s.text!==best[1].s.text) {
      const answer=asked(/凭|是否|是不是|就能|一定|必然|足够|直接|足以|算不算|该不该|只要|还要/)?
        '不能只用第一条替代第二条的判断条件。':asked(/为什么|原因|过程|怎么|怎样|机制|逻辑|传导/)?
        '先把两条路径分开看。':'分别核对两侧条文。';
      notes.push(answer+best[0].s.card+' 限定为'+pair[0]+'，'+best[1].s.card+' 则写作'+pair[1]+'。');
      best.forEach(r=>used.add(r));
    }
  }
  return {notes:notes.slice(0,3),used};
}

module.exports={infer,excerpt,candidates};
