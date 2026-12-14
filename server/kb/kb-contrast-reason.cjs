'use strict';

// This layer diagnoses invalid *operations*, not which card is true. Rule
// Inputs come from the two current primary spans. A neighbouring passage
// can restore scope, never replace the subject or independently confirm a fact.
const { amounts, disputed } = require('./kb-contrast-focus.cjs');

function evidence(records) {
  const rows=records.map((r,i)=>({...r,ref:'['+(i+1)+']',text:r.quote.replace(/[*_]/g,'')}));
  return rows.slice(0,2).map((r,i)=>({
    ...r,
    adjacent:rows.slice(2).filter(s=>s.role==='context' && s.id===r.id && s.line===r.line &&
      s.section===r.section && s.revision===r.revision && !disputed.test(s.text)),
    other:rows[1-i],
  }));
}

// A signal is always paired with the reference containing those exact words.
function signal(r,pattern) {
  const found=r.quote.match(pattern);
  return found ? r.ref+'“'+found[0]+'”' : null;
}

const money = /[$￥¥]\s*\d[\d,.]*|[\d,.]+\s*[万亿]?(?:美元|人民币|元)/;
const count = /\d+(?:\.\d+)?\s*[万亿]?(?:颗|件|台|套|片|只|人|户|张|组|吨|辆|部)/;
const rate = /([-+]?\d+(?:\.\d+)?)\s*[%％]/g;

// Compare only the printed rates on two directly adjacent currency transitions.
// Never divide remote amounts, guess a currency, or take a growth rate from a title.
function moneyChange(row) {
  const hits=[...row.quote.matchAll(/([$¥￥])\s*[\d,.]+\s*(?:→|至)\s*\1\s*[\d,.]+\s*[(（]([+-]\d{1,4}(?:\.\d{1,2})?)%[)）]/g)];
  if (hits.length!==1) return null;
  return {currency:hits[0][1],rate:Number(hits[0][2]),literal:hits[0][0]};
}

function unitCheck(q,x,y) {
  if (!/用量|数量|增幅|百分点|增长|金额|涨幅/.test(q)) return null;
  if (!money.test(x.text) || count.test(x.text) || !count.test(y.text) || money.test(y.text)) return null;
  const given = new Set(amounts(q));
  const printed = s=>[...s.matchAll(rate)].filter(m=>given.has(m[1].replace(/^[+-]/,'')+'%'));
  const a=printed(x.text), b=printed(y.text);
  if (a.length!==1 || b.length!==1) return null;
  const before = (row,m) => row.text.slice(0,m.index).split(/[；。，]/).at(-1);
  if (!money.test(before(x,a[0])) || !count.test(before(y,b[0]))) return null;
  const base=x.ref+' 的 '+a[0][0]+' 前是金额，'+y.ref+' 的 '+b[0][0]+' 前是实物数量。'+
    '不能把金额增幅当作用量增幅。数量变化还需排除价格和产品组合变化。';
  const first=moneyChange(x), matches=y.adjacent.filter(r=>/^[*]*(?:单.{1,3})?(?:金额|价值量|总价|收入)/.test(r.text) &&
    Number(r.spanId?.split(':').at(-1))===Number(y.spanId?.split(':').at(-1))+y.quote.length && moneyChange(r));
  if (!first || first.rate!==Number(a[0][1]) || matches.length!==1) return base;
  const other=moneyChange(matches[0]);
  if (other.currency!==first.currency) return base;
  const diff=Math.abs(Math.round(first.rate*100)-Math.round(other.rate*100))/100;
  return base+'若配置、期间和计价一致，仅按卡面金额变化做算术对照，'+
    x.ref+'“'+first.literal+'”与同一行补充的 '+matches[0].ref+'“'+other.literal+'”相差约 '+diff+' 个百分点。';
}

function duplicate(q,x,y) {
  if (!/重复|翻倍|计入|加总|合计|[一二三四五六七八九十多\d]笔|相加/.test(q)) return null;
  const names=t=>new Set(t.match(/\b[A-Z][A-Za-z.-]{2,}\b/g)||[]);
  const shared=[...names(x.text)].filter(n=>names(y.text).has(n));
  const nums=s=>new Set(s.match(/(?<![.\d])\d+(?:\.\d+)?\s*(?:亿|万)(?![%亿])/g)?.map(t=>t.trim())||[]);
  const common=[...nums(x.text)].filter(n=>nums(y.text).has(n));
  if (!shared.length || !common.length) return null;
  return x.ref+' 与 '+y.ref+' 同时出现 '+shared.slice(0,4).join('、')+' 和相同数量级的数字。'+
    '可能是对同一交易的不同叙述。需先核对供货方、购买或使用方、币种和合同编号，区分订单归属与购买承诺。未证明新增交易前不能翻倍计入。';
}

function publication(q,x,y) {
  if (!/同一|同个|同一份|同一项|全部|所有|适用|独立|来源|重复/.test(q)) return null;
  const titles=r=>[...r.quote.matchAll(/《[^《》\n]{3,80}》/g)].map(m=>m[0]);
  const a=titles(x),b=titles(y);
  if (a.length!==1 || b.length!==1) return null;
  const shared=a[0]===b[0];
  const scope=/部分|重点|特定|试点|列明|限于|仅限|规模以上/;
  const limit=signal(x,scope)||signal(y,scope);
  return x.ref+a[0]+' 与 '+y.ref+b[0]+(shared?
    ' 的题名相同，需按原件和版本去重，不能算两份独立验证。':
    ' 的题名不同。主题、用词或规划期接近不能证明同一文件，须分别核发文机关和文号。')+
    (limit?'尤其要保留 '+limit+' 的范围限制，目标值不能外推为所有对象的现状。':'');
}

// Show the actual clause, including its sign, qualifiers and denominator.
// Never reconstruct a number or attach it to another clause's subject.
function numericScope(q,row) {
  const requested=new Set(amounts(q));
  if (!requested.size) return '';
  const fragments=row.quote.split(/，|；|。/u).filter(piece=>
    piece.length>=6 && piece.length<=100 && amounts(piece).some(t=>requested.has(t)));
  return fragments.length===1 ? row.ref+'“'+fragments[0]+'”' : '';
}

// Economic dimensions, independent of named entities, products and card IDs.
// Match the query operation first, then require signals in both cited passages.
const tests=[
  [/适用|税率|征收|执行|生效/,/关税|进口税|附加税/,/拟对|计划征收|酝酿征收|提议征收|拟征/,
    '不能移用前一税率。已列明的税目、豁免和附条件的未来税率要分开，拟征税的表态本身没有确定适用对象和生效日。另查后者的正式税目、税率和生效条款。'],
  [/推翻|冲突|矛盾|并存|反驳/,/基准情景|假设情景|基准假设|悲观情景/,/跑赢|跑输|当年表现|当期表现|区间回报/,
    '条件预测与区间表现可以并存。预测要按其终点和情景假设核验，已有的相对表现只能说明对应观察期，不能验证或推翻另一期间的假设。'],
  [/建成|完成|已经|投产|落地|实现/,/发布.{0,22}(?:架构|技术|系统|产品)|推出.{0,20}(?:系统|架构|产品)/,/建设.{0,10}方案|规划目标|示范试点|试点建设/,
    '发布技术或产品不等于完成基础设施建设。建设方案里的目标和试点也不能当作全面完成，须查对应范围的实际部署与验收记录。'],
  [/取代|替代|消失|量产|不再需要/,/上行风险|下行风险|风险情景|潜在风险/,/量产后|量产改用|开始量产|已量产/,
    '风险清单只列出可能的技术变化或限制。量产描述能定位到具体环节，不能凭局部设计变化推断另一部件已被替代。需核对同一型号和批次的物料清单及工艺记录。'],
  [/同一|同批|同个|差距|相同/,/在建|开工建设|建设中/,/估计.{1,32}目标|目标.{1,32}估计/,
    '在建规模、估计和目标分属不同口径，不能按数字接近认作同一批。先查两边项目主体和覆盖范围，再比较投用时间、实现率及估计假设。没有估算明细不能猜测差额原因。'],
  [/订单|新增|归因|贡献|受益/,/在手订单|订单(?:增长|同比|强劲|总额|总量|额|规模)|累计订单/,/供货|上市销售|开始销售|发货|出货|投放市场/,
    '订单指标和产品供应进度可以分别成立。不能由后者倒推前者中有多少新增订单来自这款产品。还要对上客户、供应商、产品和下单日期，核对合同或分项披露，并扣除原有订单。'],
  [/监管|政策|治理|同时成立|能否并存/,/监管框架|监管政策|政策主张|立法提议|政策交换/,/独董|独立董事|董事会|内部审计|公司治理/,
    '一边谈公共政策立场，另一边谈企业内部治理，两者可以并存。公司内部措施不能证明主管机关采纳了某项提议，还要查正式决定及其适用范围。'],
  [/列明|受控|归类|管制|许可/,/部署|规划层|运行频率|远程计算|本地计算|卸载|技术架构/,/列明|管制清单|许可目录|受控物项/,
    '前者描述系统怎样运行，后者列出适用范围。单一技术特征不足以判定归类。需要把具体型号、功能和参数逐项对应生效文本及附件，缺项留空。'],
  [/涨价|价格|单价|相减|减去|量价/,/销售额?|营收|收入/,/供给|供货|产能/,
    '不能相减求价格。销售金额取决于实际销量和成交均价，供给量不等于销量。先统一期间、品类和计量单位，再用同期销售额除以销量比较均价。'],
  [/产能|利用|稼动|负荷/,/满载|满产|开工率|稼动率|利用率/,/等效.{0,15}产能|总产能|设计产能|额定产能/,
    '前者衡量产能使用程度，后者衡量产能规模。规模收缩时也可满载，二者可同向提示供给偏紧。规模同比变化不能当作利用率变动，仍须核地域和产品范围。'],
  [/同时|紧张|冲突|矛盾|成立|短缺|不足/,/供给不足|交付.{0,4}不足|供货紧张|短缺/,/开工率|稼动率|利用率/,
    '某个环节的交付不足与另一范围的设备利用率可以同时出现。需区分当时的供应瓶颈和未来需求能否填满产能，核对地区、工序、统计对象和时点。'],
  [/提价|现货|合同价|涨价|定价/,/客户提价|合同价|长协价|协议价|逐客户/,/现货价|市场报价/,
    '按客户或合同调价与现货相对基期的价格倍数可以并存。核实上下游产品、交付批次和合同重定价日，不能把现货涨幅直接套给客户。'],
  [/比例|占比|%|全部|几乎|均为/,/采用率|使用率|使用人数/,/产出|完成量|由[^，。；]{1,12}?(?:制作|生产|生成|完成|编写)/i,
    '使用者占比以人或采用单位为分母，产出占比以工作成果为分母。即使所有人都采用工具，也不能推出全部成果都由工具生成。'],
  [/贡献|份额|订单|归属|获单/,/增量.{0,8}%|贡献.{0,8}%/,/合作|协议|洽谈|供应商|签单/,
    '增量贡献的分母是新增部分，不能换成另一企业的订单总额。模型估计或合作消息都不能确认订单份额，需同一客户的分项合同与实际分配。'],
  [/评级|授信|获批|批准|担保/,/获.{0,10}(?:即|后)终止|争取.{0,8}评级|附条件|附带条件/,/信贷|兜底|担保|授信|支持协议/,
    '终止条件或争取中的资格不等于审批结果。另一主体的融资安排不能证明申请人已获评级或批准，须查点名主体并列出生效日期的正式决定。'],
  [/见顶|一致|都|预测|预言|拐点/,/预计|预测|展望|预期/,/市场.{0,5}定价|隐含预期|市场隐含/,
    '研究者的预测和对市场定价的转述不能算两份一致预测。先确认各自谈的是价格、销量、盈利还是估值，期限接近也不能据此确认同一拐点。'],
  [/份额|采购|占比|相除|除以/,/总投资|投资额|投资.{0,12}(?:年|亿)|累计投资/,/市场空间|规模市场|潜在市场|市场规模|可触达|应用场景|示范项目/,
    '潜在市场可能覆盖多种应用，不能充当某一年单一渠道的已实现采购额。跨期投资总量也不是该年的采购分母。还需同期实际采购总额和同范围分项。'],
  [/归因|归到|贡献|拉动|带动|导致|解释|驱动/,/假设|预计|指引|收入|利润/,/下载|排名|榜首|访问量|热度|活跃度|点击率/,
    '关注度不能证明收入贡献。先分清经营假设和已实现收入，再核对使用、转化、收费与入账的逐步证据，并排除原有业务的影响。'],
  [/放行|批准|确认|订单|落地|实施/,/无正式|尚未发布|未公布|待生效|拟由/,/订单|合作|交付|出货/,
    '规则未明确不等于已正式批准。个别订单只能核对列明的供需双方与品种，不能据此确认其他主体获批或同类产品已批量交付。'],
  [/量产|取消|停产|交付|延后|矛盾|冲突/,/启动|首批|已量产|开始交付/,/路标|路线图|移除|推迟|搁置/,
    '已有批次启动与某一型号在另一期间调整计划可以并存。计划变更只适用于点名的型号和期限，不能扩大为全系列停产或永久取消。'],
  [/收入|销售|过渡|路径|演进|替代/,/路径|过渡|演进|分阶段|逐步替代/,/送样|试样|验证|实质收入/,
    '技术路线与单家企业的业务收入不是同一层次。送样不等于确认收入，合计目标还可能包含其他产品，须按产品和财年拆分，不能直接推翻原路径。'],
  [/供货|供应商|名单|第一|主供|排名/,/第一供应商|主供|排名第|份额最大|主力供应/,/供应商|配套|零件|部件|主供|标配/,
    '排名只覆盖相应产品和供应环节。不同环节可以有不同名单，不能据此认定前者已进入后者的供应链。未列名也不证明永久排除。'],
  [/市场|估算|推翻|总量|预测/,/全球.{0,18}(?:市场|材料|收入|销售)|行业总量|全行业/,/首批|试产|量产时间|投产计划/,
    '单条路线的节点和行业总量预测可以并存。缺该项目在总量模型中的权重、爬坡和替代假设，不能由单个节点推翻总量，也不能断言它毫无影响。'],
  [/紧缺|短缺|方向|缺口|不足/,/全面紧缺|供应紧张|短缺|供不应求/,/供需缺口|供应缺口|短缺率|缺口率/,
    '若缺口代表供不应求，方向相容。缺口率只适用于引文列出的产品和对应年份，不能把该幅度外推到其他品种或全部市场。'],
  [/国产|替代|自给|量产|验证/,/测试|试验|试产|验证/,/国产化|替代率|验证意愿|低渗透/,
    '不同投入环节的进度可以并存。单台设备测试不证明量产自给，配套材料的验证意愿也不等于实际替代。需分环节查量产供应商及交付占比。'],
  [/推翻|相反|矛盾|方向|冲突|同时/,/同比|环比|增长率|增速/,/增量|净增|净减|净流出|净流入/,
    '增速是相对基期的变化率，净增减是一定期间的流量。不同指标和统计窗口下两者可以同时成立，不能直接互相证伪。'],
];

// Open-vocabulary fallback. Classify each side separately, then choose the
// burden of proof for the requested operation. A type is only a scope hint.
const scopes=[
  [/未明确|未公布|未定案|待明确|征求意见|讨论中|拟议|拟对|考虑|拟采用/, '待定方案'],
  [/试点|送样|小批量|试产|验证中|技术测试|样品/, '试验或初期交付'],
  [/预期|预计|目标|预测|展望|估算|计划|指引|有望|假设/, '前瞻或估算'],
  [/签约|在手订单|下单|订购|订单/, '合同或订单'],
  [/在建|已建成|已投运|开工|已交付|已投产|量产/, '项目进度'],
  [/提议|主张|需求|希望|表态|需要|拟建/, '需求或意向'],
  [/净流量|净流出|净流入|持仓|交易额/, '资金或交易'],
  [/供应链|库存|营收|销售额|产量|利润|销量/, '经营指标'],
  [/产品发布|发布新品|研发|架构|规格|性能|带宽|功耗/, '技术或产品说明'],
];
const operations=[
  [/归因|解释|导致|引发|原因|卖的|买的/, '两种观察不能直接确定因果或交易对象。还缺事件顺序、逐笔明细和排除其他原因的对照。'],
  [/适用|沿用|生效|套用|外推|当作|替代/, '只能按列明的对象和适用期理解各自参数，不能把一方的数值或方案直接移到另一方。需查另一方生效文件或实际记录。'],
  [/同一|同批|相加|重复|总共|合计/, '名称或规模接近也不能认定两条记录属于同一批次。要核对主体、项目编号、期间和统计范围，再查估算依据。'],
  [/实现|已获|已经|提前|完成|实际|批量|证明|证实|落地/, '方案、订单或阶段进展不能直接证明所问结果。需同一主体、产品和期间的最终披露、交付或验收记录。'],
  [/冲突|相反|同时|推翻|矛盾|互斥/, '两类记录可以并存。只有主体、期间和指标一致且结论互斥，才能用一方反驳另一方。'],
];
const regulatory=/施行|执法|监管|法令|行政处罚|管制|政策文件|条例|立法|法规|修订办法/;
function scopeCheck(q,records) {
  const sides=evidence(records);
  if (sides.length!==2 || sides.some(r=>r.status!=='active' || disputed.test(r.text))) return null;
  if (sides.some(r=>regulatory.test(r.text))) return null;
  const rule=operations.find(([re])=>re.test(q));
  const tags=sides.map(r=>scopes.find(([re])=>re.test(r.quote)));
  if (!rule || !tags[0] || !tags[1] || tags[0]===tags[1]) return null;
  const notes=sides.map((r,i)=>signal(r,tags[i][0])+' 涉及'+tags[i][1]);
  return notes.join('，')+'。'+rule[1];
}

// A filing date, an effective date and an observed enforcement case have
// different evidentiary requirements. Never infer the latter from the clock.
function effectiveDate(q,sides,day) {
  if (!/时间|日期|截至|日历|何时|落地|生效|施行|实施|执行|执法/.test(q) ||
      !/^\d{4}-\d\d-\d\d$/.test(day)) return null;
  const facts=[];
  for (const r of sides) {
    if (!regulatory.test(r.text)) continue;
    const dates=[...r.quote.matchAll(/(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?(?:\*{2})?(?:起|开始)?(?:正式)?(?:生效|施行|实施)/g)];
    if (dates.length!==1 || /拟|暂定|草案|征求意见|延期|延后|推迟|暂停|取消|预计|不再|有望|可能|若|尚未确定|并非|不是|假设|建议/.test(r.text)) continue;
    const [literal,y,m,d]=dates[0],date=y+'-'+m.padStart(2,'0')+'-'+d.padStart(2,'0');
    const time=Date.parse(date+'T00:00:00Z');
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,10)!==date) continue;
    facts.push(r.ref+'“'+literal+'”按卡载日期'+(date>day?'尚未到施行日，只列入日历':'已到所列日期，仍需核实文本是否变更'));
  }
  if (!facts.length) return null;
  const watch=sides.find(r=>/执法|首案|处罚/.test(r.quote) && /若|触发|观察|待核|一旦|预期|假设/.test(r.quote));
  if (watch) facts.push(watch.ref+' 中的观察条件本身不能确认个案发生，缺少直接记录时保留空项');
  return facts.join('。')+'。公布、施行与具体执行分开核验。执行结果须有对应机关的决定或个案记录。';
}

function operationCheck(q,records,day,mappingKey) {
  const sides=evidence(records);
  if (sides.length!==2 || sides.some(r=>disputed.test(r.text) || r.status!=='active')) return null;
  const [a,b]=sides;
  const mapped=sides.map(r=>/股映射|标的映射|产业链映射/.test(r.section||''));
  if (mapped.some(Boolean)) {
    if (!mapped.every(Boolean)) return '映射只反映分析推断，不能代替主体披露。';
    const parts=sides.map(r=>r.quote.split(/[。；\n]/).filter(t=>mappingKey && t.includes(mappingKey)));
    const near=/短期|近期|当季|本季/,far=/远期|中长期|长期/;
    const keys=parts.map((items,i)=>items.length===1 && near.test(items[0])!==far.test(items[0]) &&
      signal({...sides[i],quote:items[0]},near.test(items[0])?near:far));
    const horizon=keys.every(Boolean) && near.test(keys[0])!==near.test(keys[1]) ?
      keys.join(' 和 ')+' 的时间窗口不同，两种判断可以并存。' : '';
    return horizon+'[1] 和 [2] 均属标的映射，只是分析推断。先统一业务环节和观察期，再用同一公司的分项订单、交付或收入披露检验，不能据此确认订单、业绩或删去一方。';
  }
  const dates=effectiveDate(q,sides,day);
  if (dates) return dates;
  // A same-line clause may give the legal definition of the cost measure.
  // Cite the clause itself and keep mark-to-model estimates separate.
  if (/成本|底价|保底|价格底/.test(q)) {
    for (const x of sides) {
      const basis=[x,...x.adjacent].find(r=>/成本调查|核定成本|官方核算/.test(r.quote));
      const estimate=signal(x.other,/重置成本法|重置价值|资产估值|价值测算/);
      if (!basis || !estimate) continue;
      return signal(basis,/成本调查|核定成本|官方核算/)+(signal(basis,/一定下浮|允许下浮|允许调整/)||'')+
        ' 是调查核价的参考，须按适用范围和执法条件核对。'+estimate+' 属于估值测算。两者用途不同，都不能据此承诺官方保底价。需另查对应产品的最低价条款或明确担保。';
    }
  }
  const numeric=unitCheck(q,a,b) || unitCheck(q,b,a) || duplicate(q,a,b) || publication(q,a,b);
  if (numeric) return numeric;
  for (const [query,first,second,note] of tests) {
    if (!query.test(q)) continue;
    for (const x of sides) {
      const left=signal(x,first),right=signal(x.other,second);
      if (left && right) {
        const bounds=[numericScope(q,x),numericScope(q,x.other)].filter(Boolean);
        return left+' 与 '+right+'　'+note+(bounds.length?' 数字所在原句片段 '+bounds.join('、')+'。':'');
      }
    }
  }
  return null;
}

module.exports={operationCheck,scopeCheck};
