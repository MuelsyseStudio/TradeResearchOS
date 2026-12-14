'use strict';

// Numeric hints are about the literal equation in the draft. It may be an
// intentionally wrong example. Never turn a computed discrepancy into a source.
function recalculate(draft,{assertionsOnly=false}={}){
  const s=String(draft||'').replace(/，/g,'；').normalize('NFKC').replace(/[−–]/g,'-');
  const number=String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?`;
  const re=new RegExp(String.raw`(?<![+\-/×÷*\d.,%])(`+number+String.raw`)\s*([+×*÷/\-])\s*(`+number+String.raw`)\s*([=≈])\s*([+\-]?`+number+String.raw`)(?![\d%\.]|,\d)`,'g');
  const value=raw=>Number(raw.replace(/[,%]/g,''))/(raw.endsWith('%')?100:1);
  const results=[];
  for(const match of s.slice(0,16000).matchAll(re)){
    const [expr,left,op,right,relation,literal]=match;
    if(/[+×*÷/\-]\s*$/.test(s.slice(0,match.index)) || /^\s*[+×*÷/=-]/.test(s.slice(match.index+expr.length)))continue;
    if(assertionsOnly){
      const prefix=s.slice(0,match.index).split(/[。！？；\n]/).at(-1).slice(-42);
      const tail=s.slice(match.index+expr.length).split(/[。！？；\n]/)[0].slice(0,24);
      // Reject only a positive claim with comparable units. A worked
      // counterexample can deliberately repeat an incorrect equality.
      if(/(?:误算|误写|错算|误以为|错误示例|反例中|题设(?:说|称)|有人(?:说|称))[^,]{0,15}$/.test(prefix)||
        /(?:不应|不等于|并非|不能|不可|不取|别用|不是|拒绝)(?:直接|写成|算成|说成|认为|用|按|将|作|说|采用|得到|认为是|使用|是|写作|说成是|得出|[“「『"'\x60*:\s]){0,6}$/.test(prefix)||
        /^(?:[)）”’」』\x60"'*。，,\s]|这|个|种|写法|算式|等式|算法|式子|计算|结果|结论|的|说法|显然|其实|也|都|并|是|为){0,15}(?:错|有误|不对|不成立|不能|不可能|不正确|不合理|不符|不等)/.test(tail))continue;
    }
    const a=value(left),b=value(right),given=value(literal);
    if(![a,b,given].every(x=>Number.isFinite(x)&&Math.abs(x)<1e12))continue;
    const product=op==='+'?a+b:op==='-'?a-b:/[÷/]/.test(op)?a/b:a*b;
    const suffix=s.slice(match.index+expr.length).replace(/^[\s`*_）)]+/,'');
    const pp=assertionsOnly&&/^(?:个?百分点|百分比点|pct\b|pp\b)/i.test(suffix);
    const bp=assertionsOnly&&/^(?:个?基点|bps?\b)/i.test(suffix);
    const scale=literal.endsWith('%')?100:1;
    // Unit annotations can indicate either unchanged units ("按万元算")
    // or conversion. A suffix alone never exempts a mismatched equality.
    const sameScale=pp&&Math.abs(product-given/100)<1e-10 ||
      bp&&Math.abs(product-given/10000)<1e-10;
    const multiplier=assertionsOnly&&/^(万亿|千亿|千万元|百万元|千万|百万|亿|万|千)/.exec(suffix)?.[1];
    const factor={'万亿':1e12,'千亿':1e11,'千万元':1e7,'百万元':1e6,'千万':1e7,'百万':1e6,'亿':1e8,'万':1e4,'千':1e3}[multiplier];
    const decimals=literal.match(/\.(\d+)/)?.[1].length||0;
    const tolerance=0.5*Math.pow(10,-decimals)/scale;
    // Treat a tie as half away from zero. Never call 10÷25=0 an
    // exact integer identity by using integer rounding tolerance.
    const epsilon=Math.max(1,Math.abs(product))*1e-12;
    const delta=Math.abs(product-given);
    const valid=Number.isFinite(product)&&(delta<epsilon||sameScale||
      (factor&&Math.abs(product/factor-given)<Math.max(epsilon/factor,tolerance-1e-12))||
      (assertionsOnly&&relation==='≈'&&delta<=Math.abs(product)*0.05)||
      ((decimals>0||scale===100||relation==='≈')&&
        (delta<tolerance-epsilon || (Math.abs(delta-tolerance)<=epsilon && Math.abs(given)>Math.abs(product)))));
    results.push({expr,value:Number.isFinite(product)?String(Number((scale*product).toPrecision(10)))+(scale===100?'%':''):'分母为零',rounded:valid,approximate:relation==='≈'});
    if(!assertionsOnly&&results.length>=10)break;
  }
  return results;
}
const modes=['替代解释','反例','相反证据','适用边界','逆算','时点','口径'];
function connectChallenges(blocks,tests,bad){
  if(!Array.isArray(tests)||!tests.length||tests.length>10)bad('请逐项绑定要挑战的关键判断与反证段。');
  const used=new Set(),challenged=new Set(),out=[];
  for(const {claim,against,mode,pivot}of tests.map(x=>x||{})){
    const src=blocks[claim-1],contrast=blocks[against-1];
    if(!Number.isSafeInteger(claim)||!Number.isSafeInteger(against)||!src||!contrast||
        !['结论','推断','计算','依据'].includes(src.kind)||contrast.kind!=='反证'||!modes.includes(mode))
      bad('核对编号须从 1 起算，claim 指向结论、依据、计算或推断，against 指向反证。');
    if(typeof pivot!=='string'||pivot.trim().length<4||pivot.length>100||!contrast.text.includes(pivot)||
        !/[\p{Letter}\p{Number}]/u.test(pivot)||/^(?:反证|暂时|目前|缺少|暂无|无法|数据|材料|信息|证据|不足|待核|尚需|确认|复核|核实|检验|补充|判断|成立|明确|不确定|难以|结论|进一步|还需要|更多|[\s*。！])+$/.test(pivot.trim()))
      bad('pivot 必须逐字引用反证段里具体的区分条件、相反观察或逆算，不可只说待核。');
    if(used.has(claim+':'+against))bad('同一判断与反证段请勿重复登记。');
    const value=s=>s.replace(/[\p{P}\p{S}\s]/gu,'').replace(/^(?:反证|反例|逆算|相反证据|因此|这说明)/,'')
      .replace(/(?:可见无疑|并无疑问|完全正确|毫无疑问|显然成立|无疑|确凿|可见|得证|成立|没错|结论不变)+$/,'');
    if(contrast.text.trim().length<10||value(contrast.text)===value(src.text))
      bad('请提出有具体内容的反证，不要改标点复述结论。');
    if(out.some(t=>t.claim!==claim&&value(t.pivot)===value(pivot)))
      bad('不同结论请分别引用能区分它们的具体检验，不能重复使用同一个 pivot。');
    used.add(claim+':'+against);challenged.add(against);out.push({claim,against,mode,pivot});
  }
  if(blocks.some((b,i)=>(b.kind==='结论'&&!out.some(x=>x.claim===i+1))||
      (b.kind==='反证'&&!challenged.has(i+1))))
    bad('请对第1段和每个结论分别作挑战，每个反证段须列入 tests。');
  return out;
}
const entities=ctx=>[ctx?.symbol,ctx?.ticker,ctx?.secuCode,ctx?.code,ctx?.companyName,ctx?.company,ctx?.target,ctx?.name]
  .filter(s=>typeof s==='string'&&s.length>=2&&!/^[\d.]{1,4}$/.test(s));
const pctMetrics=[
  [/营收|营业收入|收入(?:同比|增速|增长|下降)|销售收入/,/^(?:operating)?revenueYoyPct$/i],
  [/净利(?:润)?(?:同比|增长|下降|增速)|归母/,/^(?:parent)?netProfitYoyPct$/i],
  [/毛利率/,/^grossMarginPct$/i],
  [/净资产收益率|\bROE\b/i,/^roePct$/i],
];
// Only challenge direct reports of a measured business figure. Do not treat
// a conditional threshold, calculation or hypothetical example as a report.
function checkReportedFigures(text,refs,entries,part,bad){
  const material=entries.filter(e=>refs.some(r=>r.key===e.key));
  const quotes=refs.map(r=>r.quote.normalize('NFKC')).join('\n');
  // Exact denominator checks are deliberately narrow. Do not guess a base
  // from two unrelated numbers or from distinct reporting periods.
  const totals=[...quotes.matchAll(/(?:样本总量|样本总数|共计|共|总计|合计)\s*(\d+)\s*(笔|单|件|人|家|份|台)/g)];
  const rates=[...quotes.matchAll(/(签约|签单|成交|交付|转化|通过|完成|退货|违约|撤回)(?:量|数|了|为|共|已|有)?\s*(\d+)\s*(笔|单|件|人|家|份|台)/g)];
  const equations=recalculate(text,{assertionsOnly:true}).filter(x=>x.rounded)
    .map(x=>x.expr.split(/[=≈]/).at(-1).trim().replace(/,/g,''));
  const numeric=s=>Array.from(s.normalize('NFKC').replace(/(\d),(?=\d{3}(?:[^\d]|$))/g,'$1')
    .matchAll(/\d+(?:\.\d+)?/g),m=>Number(m[0]));
  const values=new Set(material.flatMap(e=>numeric(e.text)));
  for(const sentence of text.normalize('NFKC').split(/[。；;!！\n]/)){
    if(/[?？]/.test(sentence)||/假设|假如|若|举例|例如|设想|情景|如果|比如|假定|错算|误写|未必|不代表|不意味着|不等于|演示|虚构|不能断定|不应认定/.test(sentence))continue;
    const rx=/(?:率|比重|份额|占比|利润|收入|营收|出货量|销量|签约量|订单量|库存|净利|融资额|毛利|回款|现金流|费用|收益)(?:水平|同比|环比|已经|实际|累计|本季|已|约|合计|当前|为|达到|达|增至|降至|上升|上行|上升至|减少|下降|下滑|增长|增长至|提高|录得|报|至|是|[:\s]){1,8}[+\-−]?(\d+(?:\.\d+)?)\s*(%|亿(?:元|美元|港元|股|吨|件|台)|万(?:元|美元|港元|股|吨|件|台)|[个]?基点)/gu;
    for(const m of sentence.matchAll(rx)){
      const value=Number(m[1]);
      const left=sentence.slice(0,m.index).split(/[,，]/).at(-1);
      if(/(?:不能|不应|不可|未必|不是|并非|无法|不等于|误以为|不能说|没有证据|不支持|否认)[^,]{0,16}$/.test(left))continue;
      if(m[2]==='%'&&totals.length===1&&rates.length===1&&rates[0][3]===totals[0][2]&&
          Number(totals[0][1])>0&&left.endsWith(rates[0][1])&&m[0].startsWith('率')&&
          !/(?:按|剔除|调整|另外|其他|不同|假设|口径|除去|分母)/.test(left)){
        const precise=100*Number(rates[0][2])/Number(totals[0][1]);
        if(Math.abs(precise-value)>0.5*10**-(m[1].split('.')[1]?.length||0)+1e-9)
          bad(part+'给出的比例与引用的同单位笔数、总数不一致。请复算或说明采用了什么不同的分母。');
        continue;
      }
      if(equations.some(x=>x.replace(/^[+-]/,'')===m[1]+(m[2]==='%'?'%':'')))continue;
      // For unstructured prose, only gate claims with a reporting marker
      // or a specific numerical measure. A derived rate may be explained
      // by a separate calculation paragraph.
      if(!/(?:达到|已达|录得|报出|公布|披露|实际|报告|确为|证实|显示|公告|已经|新增|升至|增至|降至|本季|当季)/.test(left+m[0]))continue;
      if(values.has(value)||/(?:折算|算出|估算|倒算|推算|按题设计算|计算可得|即|换算|反推|推得|相当于|推导|意味着|推理|据此计算)/.test(sentence.slice(0,m.index)))continue;
      const scale=m[2]==='%'?100:/基点/.test(m[2])?10000:1;
      const tolerance=0.5*10**-(m[1].split('.')[1]?.length||0);
      const conversion=m[2].startsWith('亿')?1e8:m[2].startsWith('万')?1e4:1;
      if([...values].some(x=>Math.abs(x-value)<=tolerance+1e-10 ||
          Math.abs(x*scale-value)<=tolerance+1e-10 || Math.abs(x/conversion-value)<=tolerance+1e-10))continue;
      bad(part+'有直接报出的指标值未在所引材料中找到。请核对数字和量纲，若为算例或推算须说明前提与算法。');
    }
  }
}
function locatorNumber(s){
  if(/^\d+$/.test(s))return Number(s);
  const digits='零一二三四五六七八九';
  if(s.length===1 && digits.includes(s))return digits.indexOf(s);
  if(/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(s)){
    const [tens,units]=s.split('十');return (tens?digits.indexOf(tens):1)*10+digits.indexOf(units);
  }
  return null;
}
function checkSourceAssertions(text,refs,entries,overlap,part,bad){
  const cited=new Set(refs.filter(x=>x.id).map(x=>x.id));
  const extracts=refs.filter(r=>r.from==='extract'&&r.source);
  const shared=overlap?.some(g=>g.ids.filter(id=>cited.has(id)).length>1) ||
    extracts.some((a,i)=>cited.has(a.source.owner) || extracts.slice(0,i).some(b=>
      ['family','sourceSha','assetSha'].some(k=>a.source[k]&&a.source[k]===b.source[k])||a.textHash===b.textHash));
  const docs=entries.filter(e=>e.key!==0&&refs.some(r=>r.key===e.key));
  const figuresOnly=docs.length&&docs.every(e=>['compare_stocks','get_stock_fundamentals'].includes(e.tool));
  for(const sentence of text.normalize('NFKC').split(/[。；;!！\n]/)){
    if(/[?？]/.test(sentence)||/(?:假设|举例|如果|假如|若|只有|除非|一旦|须先|需要确认|仍需|有待)/.test(sentence))continue;
    for(const clause of sentence.split(/[,，、]/)){
      if(/(?:不能|没有|无法|尚未|未能|我未|不代表|需核对|需要|不表示|不是|不应|不宜|缺少|并未|不可|不能声称|并非)/.test(clause))continue;
      const complete=/(?:我|我们|本次|现已|已经|刚刚|直接|亲自|已|逐帧|逐页|仔细)(?:逐帧|逐页|直接|独立|重新|亲自|全部|完整|已){0,4}(?:核对|核实|复看|读过|看过|阅读|打开|查阅|查看|审阅|回放|播放|通读|检查)(?:过|了|整份|完整的?|全部|所附|这份|原始的?){0,4}(?:原始视频|原片|原图|原帧|全文|原件|原始录音|录音|音频|课件|录像|正式财报|财报原文)/;
      if(complete.test(clause)||
          /(?:当时|此前|彼时|当天|当日)(?:的)?(?:工作台|本库|系统|我们|我)(?:早已|就已|已|经|已经|就|当时|可)*(?:知(?:道|悉)?|掌握|可见|收录|看过)/.test(clause)||
          /(?:我|已|刚刚|逐条|本次).{0,5}(?:核对|查阅|读过|审阅|查看|回放|听完|读完|看完|通读).{0,14}(?:全文|全片|所有表格|整份原件|完整录像)/.test(clause)||/(?:原始报表|原片|录像|报告全文|原件|原始课件|原图).{0,12}(?:已|均已|已经|全部)(?:查验|查看|核实|核对|看过|审阅|通读|复核)/.test(clause)||
          /(?:查遍|搜遍|穷尽|已查完|已检索完)(?:过|了|整个|全部|全量|全|工作台的?)*(?:知识库|三库|所有资料|全部材料)/.test(clause)||
          /(?:工作台|本库|系统|我们|我)(?:当时|彼时|当日|在那时)(?:就|已|经|确认|就已|便|已经)*(?:知道|掌握|可见|知悉|可知|收录|看过)/.test(clause))
        bad(part+'仅核对了本轮实际送达的片段，不能声明已通读原文件、核遍全库或证明工作台当时已知。');
      if(/(?:财报|研报|报告|公告|合同|视频|录像|课件|说明书|论文|招股书|原始报表|审计原件)(?:原文|正文|原话|中的?|的第.{1,6}张表|的第.{1,6}[页表张]|明确|上|里){0,4}(?:写道|写明|写着|原话为|逐字|直接说|明确记载)/.test(clause)&&
         !/(?:卡片|卡内|卡载|摘录|转引|转述|据称|题设|题干|用户提供|所给)/.test(clause)&&
         !extracts.some(x=>x.source.kind==='正文摘录'&&clause.includes(x.source.name)))
        bad(part+'请按真正看到的卡片、摘录或题设转述，不要把间接引语说成直接读到的原始文献。');
      if(extracts.length)for(const z of clause.matchAll(/(?:第\s*([0-9零一二三四五六七八九十]+)\s*(?:张|幅|个)?(图|表|页)|(图|表)\s*([0-9零一二三四五六七八九十]+))(?=\s*(?:中|写|显|记|说|所|表|给|列|可|明|为|指出|披露|公布))/gu)){
        const pos=locatorNumber(z[1]||z[4]),type=z[2]||z[3];
        const confirmed=extracts.some(r=>{
          const label=r.source.locator;
          if(!label||pos==null)return false;
          if(label.includes(z[0]))return true;
          return new RegExp('(?:第\\s*'+pos+'\\s*[张幅个]?'+type+'|'+type+'\\s*'+pos+'(?!\\d))').test(label);
        });
        if(!confirmed)bad(part+'给出的图、表或页码未对应到实际送达的摘录位置，请删去虚构的定位。');
      }
      if(extracts.length)for(const m of clause.matchAll(/([\u3400-\u9fffA-Za-z0-9]{1,14}(?:公司|银行|集团|股份))(?:的|发布的|披露的)?(?:原表|原文|报表|财报|原件|公告|报告)(?:中|里|上|明确)?(?:写明|写道|提到|显示|指出|披露|确认)/g)){
        const owner=m[1].replace(/^(?:根据|据|查阅|从|按|如)/,'');
        if(!refs.some(r=>r.key&&entries.some(e=>e.key===r.key&&
          (e.text.includes(owner)||e.source?.name?.includes(owner)))))
          bad(part+'原件摘录没有说明该归属，请勿擅自指定企业。');
      }
    }
    if(shared){
      const claim=/(?:相互|互相|彼此|完全|两份|两个|两条|两项|两次|多份|多个|多条|视作|认作|看作|属于|构成|来源|确实|确认|证据|来源各自|为|是|算作|均为|证明了?)(?:相互|互相|彼此|完全|各自|两份|两个|一次|第二份|一份|的|均|已|互为|可|为|了|是|充分){0,5}独立(?:的?(?:来源|证据|证明|验证|样本|资料|数据|信息|交叉验证))?/g;
      for(const m of sentence.matchAll(claim)){
        const prefix=sentence.slice(0,m.index).split(',').at(-1).slice(-25);
        if(/(?:非|不|未|无|难|缺乏|尚缺|没有|绝非|否认|暂缓|疑问|可疑|怀疑|拒绝)/.test(prefix))continue;
        bad(part+'所引材料存在共源提示，不能直接断言相互独立。请指出出处关系与需要另验的条件。');
      }
    }
    if(figuresOnly){
      for(const m of sentence.matchAll(/(?:已|已经|正式|此前|宣布|确认|决定|实际|刚刚|完成了?)(?:经|正式|决定|宣布|确定|完成|全面){0,4}(取消|放弃|终止|撤回|撤销|收购|并购|出售|扩产|投产|开工|停产|停工|复产|复工|签约|违约|破产|退市|解约|清算|获批|交付|停牌|复牌|达成协议)/g)){
        const before=sentence.slice(0,m.index).split(',').at(-1).slice(-14);
        if(/未|不|没有|无法|不能|质疑|据称|传闻/.test(before))continue;
        if(!refs.some(r=>r.quote.includes(m[1])))bad(part+'所引财务数值不能证明伴随的经营事件，请另引公告原句或删除无依据事项。');
      }
    }
  }
}
function checkOwnership(text,refs,entries,part,bad){
  // Bind direct numeric claims when we can identify both the owner and metric.
  // This is deliberately not a generic entailment test for prose or forecasts.
  const data=entries.filter(e=>e.context&&entities(e.context).length);
  const bound=data.filter(x=>refs.some(r=>r.key===x.key));
  if(!bound.length||!data.some(x=>x.tool==='compare_stocks'||x.tool==='get_stock_fundamentals'||x.context.dataScope))return;
  const names=[...new Set(data.flatMap(x=>entities(x.context)))].sort((a,b)=>b.length-a.length);
  for(const sentence of text.normalize('NFKC').split(/[。；;!?！\n]/)){
    const mentioned=names.filter(n=>sentence.includes(n));
    if(!mentioned.length)continue;
    const nums=[...sentence.matchAll(/([+−-]?\d+(?:\.\d+)?)\s*%/gu)];
    for(const point of nums){
      const before=sentence.slice(0,point.index);
      const owner=mentioned.filter(x=>before.includes(x)).sort((a,b)=>before.lastIndexOf(b)-before.lastIndexOf(a)||b.length-a.length)[0];
      if(!owner)continue;
      // In a list of percentages keep the nearest issuer, but reset the
      // metric, period and sign as each new clause supplies them.
      const context=before.slice(before.lastIndexOf(owner));
      const clause=context.slice(context.lastIndexOf('%')+1);
      if(/(?:假设|举例|推算|估算|设想|如果|错算|并非|误写|可能|预计|假如|若|不应|不能|百分点|情景)/.test(clause)||
         /(?:如果|假如|假设|设想|若|举例|情景|比如|例如)[^,]{0,18}$/.test(before.slice(0,before.lastIndexOf(owner))))continue;
      const metric=pctMetrics.map(([name,match])=>({match,at:[...clause.matchAll(new RegExp(name.source,'gi'))].at(-1)?.index??-1}))
        .filter(x=>x.at>=0).sort((a,b)=>b.at-a.at)[0];
      if(!metric)continue;
      const match=metric.match;
      function values(e){
        let fields={};try{fields=JSON.parse('{'+e.text+'}');}catch{return [];}
        return Object.entries(fields).filter(([k,v])=>match.test(k)&&Number.isFinite(Number(v)));
      }
      let value=Number(point[1].replace('−','-'));
      if(/下滑|减少|下降|降低|下跌|回落|负增长|下行/.test(clause.slice(metric.at)))value=-Math.abs(value);
      const decimals=point[1].split('.')[1]?.length||0;
      const tol=0.5*10**-decimals;
      const quarter=[...context.matchAll(/(?:第?([一二三四1234])季(?:度)?|Q([1-4]))/ig)].at(-1);
      const q=quarter&&(quarter[2]||Number(quarter[1])||' 一二三四'.indexOf(quarter[1]));
      const year=[...context.matchAll(/(20\d\d)(?:年|Q\d)/ig)].at(-1)?.[1];
      const supported=bound.some(e=>{
        const period=String(e.context.period||e.context.reportPeriod||'');
        if(!entities(e.context).includes(owner)||
            (q&&/Q[1-4]/i.test(period)&&!period.toUpperCase().includes('Q'+q))||
            (year&&/20\d\d/.test(period)&&!period.includes(year)))return false;
        return values(e).some(([,v])=>Math.abs(Number(v)-value)<=tol+1e-9&&refs.some(r=>r.key===e.key&&r.quote.includes(String(v))));
      });
      if(!supported)bad(part+'所引数值与主体、指标、方向或报告期不匹配。请按同公司的原始字段和期间逐项核对，摘录准确数字。');
    }
  }
}
module.exports={recalculate,modes,connectChallenges,checkOwnership,checkReportedFigures,checkSourceAssertions};
