'use strict';

const { fetchEastMoneyNews } = require('./stock-researcher.cjs');
const { fetchEastmoney } = require('./eastmoney-rate-limiter.cjs');
const dns = require('node:dns/promises');
const https = require('node:https');
const { isPublicAddress } = require('./public-web.cjs');

const metrics = [
  ['revenue','营业收入',/营收|营业收入|revenue/i], ['net_profit_parent','归母净利润',/归母|归属.*净利/],
  ['gross_margin_pct','毛利率',/毛利率|gross margin/i], ['net_margin_pct','净利率',/净利率|net margin/i],
  ['ocf','经营现金流',/经营.*现金流|经营现金流|\bOCF\b/i], ['fcf','自由现金流',/自由现金流|\bFCF\b/i],
  ['roe_pct','净资产收益率',/净资产收益率|\bROE\b/i], ['rd_intensity_pct','研发费用率',/研发.*(?:强度|占比|费用率)/],
  ['eps','每股收益',/每股收益|\bEPS\b/i], ['orders','订单',/订单|order backlog/i], ['shipments','出货量',/出货|shipments?/i],
  ['capacity','产能',/产能|开工率|利用率/], ['price','价格',/价格|收盘|均线|止损|涨跌幅|乖离|回撤|站上|站稳|破位|跌破|突破|\bMA\d+/i],
  ['cpi','CPI',/\bCPI\b|消费者价格|居民消费价格/i], ['rate','利率',/利率|降息|加息/],
  ['policy','政策',/监管|关税|政策|法案|禁令/], ['market','市场宽度',/涨停|跌停|涨跌家数|两市成交|成交额|红盘率/],
];
const officialHosts = ['sec.gov','federalreserve.gov','bls.gov','bea.gov','treasury.gov','ecb.europa.eu','bis.org','stats.gov.cn','pbc.gov.cn','gov.cn','cninfo.com.cn','sse.com.cn','szse.cn','hkexnews.hk','hkex.com.hk','investor.nvidia.com','investor.tsmc.com'];
const publicSubjects = [[/美联储|\bFOMC\b/i,'美联储'],[/中国|国家统计局/,'中国'],[/美国|\bU\.S\./i,'美国'],[/欧央行|欧洲央行/,'欧洲央行'],[/英伟达|\bNVDA\b|NVIDIA/i,'NVIDIA'],[/台积电|台積電|\bTSMC?\b/i,'台积电'],[/半导体|芯片/,'半导体'],[/钢铁/,'钢铁'],[/房地产/,'房地产']];
const plain = s => String(s || '').replace(/<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi,' ').replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/\s+/g,' ').trim();
const iso = value => String(value || '').match(/\b(20\d\d-[01]\d-[0-3]\d)(?!\d)/)?.[1] || null;
const checkDate = (value, cutoff) => {const t=Date.parse(value+'T00:00:00Z');return !!value && value<=cutoff && Number.isFinite(t) && new Date(t).toISOString().slice(0,10)===value;};
const uniq = arr => [...new Set(arr.filter(Boolean))];

function publicLink(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !/^[a-z\d.-]+\.[a-z]{2,}$/i.test(u.hostname) || /(?:token|secret|auth|signature|password|key|session)/i.test(u.search)) return null;
    if (/\.(?:localhost|local|internal|test|invalid)$/i.test(u.hostname)) return null;
    return u.href;
  } catch { return null; }
}
const official = u => !!publicLink(u) && officialHosts.some(d => new URL(u).hostname === d || new URL(u).hostname.endsWith('.'+d));
const linksIn = str => uniq((String(str || '').match(/https:\/\/[^\s)）\]】>"'，。；]+/gi) || []).map(publicLink));

function periods(text) {
  const out = [];
  for (const m of text.matchAll(/(?:FY\s*)?(20\d{2})\s*(?:财年|年度|年)?\s*(Q[1-4]|[一二三四1234]季(?:度|报)?|上半年|下半年|中报|半年报|年报|全年|前三季(?:度)?|年度|财年)?/gi)) {
    if (!m[2] && !/^(?:财年|年度|年报|全年|年(?!\s*\d{1,2}月))/.test(text.slice(m.index+4)) && !/^FY/i.test(m[0])) continue;
    const p = m[2] || '全年';
    const q = /^Q([1-4])$/i.exec(p)?.[1] || (/[一二三四1234]/.test(p[0]) ? String('一二三四'.indexOf(p[0])+1 || Number(p[0])) : '');
    out.push({year:Number(m[1]), type:p === '前三季度' || p === '前三季' ? 'YTD3' : /上半年|中报|半年报/.test(p) ? 'H1' : p === '下半年' ? 'H2' : q ? 'Q'+q : 'FY'});
  }
  return [...new Map(out.map(p=>[p.year+p.type,p])).values()];
}

function researchScope(anchor, card, query, asOfDate, sourceUrl) {
  const specific = [anchor.title,anchor.passCriteria,anchor.failCriteria,anchor.description].filter(Boolean).join(' ');
  const text = metrics.some(([, , re])=>re.test(specific)) ? specific : specific+' '+String(card?.facts||card?.coreThesis||'').slice(0,950);
  const terms = metrics.filter(([, , re])=>re.test(text)).map(([id,label])=>({id,label}));
  const supplied = String(query || '').trim();
  if (supplied.length > 120 || /https?:\/\/|@|[\r\n]/.test(supplied)) throw Error('公开检索词请使用 120 字以内的公司、指标或报告期。');
  const tickers = uniq((anchor.tickers || []).map(t=>String(t).toUpperCase()).filter(t=>/^(?:\d{5,6}(?:\.(?:SH|SZ|BJ|HK))?|[A-Z]{1,6}(?:\.US)?|CSIALL)$/.test(t))).slice(0,4);
  const subjects = uniq([...tickers.map(t=>t.split('.')[0]), ...publicSubjects.filter(([rx])=>rx.test(text)).map(([,v])=>v),...supplied.split(/\s+/).filter(t=>t.length>=2 && !/[<>]/.test(t)).slice(0,4)]);
  const target = periods(specific); const reportPeriods = target.length ? target : periods(text);
  const exactText = [specific,card?.source].join(' ');
  const selectedSource = sourceUrl ? publicLink(sourceUrl) : null;
  if (sourceUrl && !selectedSource) throw Error('原文链接须为不含账户凭据的公开 HTTPS 页面。');
  const originalUrls = uniq([selectedSource,...linksIn(exactText)]).slice(0,4);
  const searchTerms = supplied || (subjects.length && terms.length ? [...subjects.slice(0,2),...terms.slice(0,3).map(t=>t.label),...reportPeriods.slice(0,2).map(p=>p.year+p.type)].join(' ') : '');
  if (!terms.length) {
    const localText=supplied || anchor.title || '';
    const stop=/^(?:方法论|观察|定时|到期|复核|已过期|认知|证伪|核验|触发|是否|继续|年度|同比|季度|报告|研究|成立|来自|核心|事实|相关)$/;
    const words=[...new Intl.Segmenter('zh-CN',{granularity:'word'}).segment(localText)].filter(w=>w.isWordLike).map(w=>w.segment);
    for (const label of uniq(words.filter(w=>w.length>=2 && !stop.test(w) && !/^\d+$/.test(w) && !tickers.includes(w))).slice(0,6)) terms.push({id:'text:'+label,label});
  }
  return {asOfDate,terms,tickers,subjects,periods:reportPeriods,searchTerms,originalUrls,selectedSource,quarterBasis:/单季|单季度/.test(text)?'single':/累计|前三季|上半年|半年报|中报/.test(text)?'cumulative':null,
    growth:/同比|year.over.year|\byoy\b/i.test(text)?'yoy':/环比|quarter.over.quarter|\bqoq\b/i.test(text)?'qoq':null,
    derived:/复合增长|占比|超额|相对强弱|分部|分业务/.test(text),
    periodUnspecified:!reportPeriods.length && /本季|上季|下季|季度|[一二三四]季报|Q[1-4]|半年报|年报/i.test(specific),
    sourceCriteria:{pass:String(anchor.passCriteria||'').slice(0,450),fail:String(anchor.failCriteria||'').slice(0,450)}};
}

function normalizeEvidence(scope, items) {
  const observed = items.filter(i=>i.status === 'observed');
  return {scope,items,observedCount:observed.length,missingCount:items.filter(i=>i.status==='missing').length,sources:uniq(items.map(i=>i.source)),
    coverage:observed.length ? 'review_required' : 'insufficient'};
}
const gap = (key,label,reason,source='卡片取证') => ({key,label,reason,source,status:'missing',value:null});

function matchesPeriod(row, p, single) {
  if (p.type === 'FY') return Number(row.fiscal_year) === p.year && !row.period_type;
  if (!row.report_date || +row.report_date.slice(0,4) !== p.year) return false;
  const wanted = {H1:'Q2',YTD3:'Q3'}[p.type] || p.type;
  const actual = String(row.period_type || '').toUpperCase();
  const normalized=({H1:'Q2','9M':'Q3',YTD3:'Q3',FY:'Q4'})[actual] || actual.replace(/^(?:SINGLE_|CUM_|YTD_)/,'').replace(/_SINGLE$/,'');
  if (wanted !== normalized) return false;
  const standalone = /^Q[1-4]$/.test(actual) || /SINGLE/.test(actual) || /单季度|累计差额/.test(row.source_name || '');
  return wanted==='Q1' || (p.type=== 'H1' || p.type === 'YTD3' || single === 'cumulative' ? !standalone : standalone);
}

function reportOrigin(row,ticker,index) {
  const version=String(row.report_version||'');
  const report=!row.period_type && index.find(r=>Number(r.fiscal_year)===Number(row.fiscal_year) && r.report_version &&
    (version===r.report_version || version.endsWith('/'+r.report_version)));
  const period=iso(row.report_date||row.fiscal_year_end);
  const date=iso(row.notice_date||row.filing_date||row.disclosure_date) || iso(version) || iso(String(row.source_ref||'').match(/\bfiled\s+(20\d\d-\d\d-\d\d)/i)?.[1]) || iso(report?.filing_date);
  let url=publicLink(row.source_url||report?.source_url) || linksIn(row.source_ref)[0];
  const cn=/^(\d{6})\.(SH|SZ|BJ)$/.exec(ticker);
  if (!url && cn && /^东方财富 F10/.test(row.source_name||'')) {
    if (/单季度/.test(row.source_name)) url=`https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?code=${cn[2]}${cn[1]}&type=2`;
    else {
      const data=new URL('https://datacenter.eastmoney.com/securities/api/data/v1/get');
      data.search=new URLSearchParams({reportName:'RPT_F10_FINANCE_MAINFINADATA',filter:`(SECUCODE="${ticker}")(REPORT_DATE='${period}')`,columns:'ALL',source:'HSF10',client:'PC',pageSize:'5',pageNumber:'1'}).toString();url=data.href;
    }
  }
  return {row,period,date,url};
}

async function financial(scope, deps) {
  const wanted = scope.terms.filter(t=>['revenue','net_profit_parent','gross_margin_pct','net_margin_pct','ocf','fcf','roe_pct','rd_intensity_pct','eps'].includes(t.id));
  if (!wanted.length || !scope.tickers.length) return [];
  const items = [];
  for (const ticker of scope.tickers.slice(0,2)) {
    let data;
    try { data = deps.collectCompanyResearch ? (await deps.collectCompanyResearch(ticker))?.data : await (deps.companyResearch || require('./company-research.cjs')).getCompanyAnnualResearch(ticker); } catch {}
    const symbol = data?.target?.secuCode || data?.symbol;
    if (!data || data.stale || data.refreshError || data.refreshFailed || (symbol && String(symbol).split('.')[0].toUpperCase() !== ticker.split('.')[0])) { items.push(gap('report:'+ticker,ticker+' 财报','来源不可用、缓存过期或返回标的不符。')); continue; }
    const rows = [...(data.annual || []),...(data.quarterly || [])];
    for (const p of scope.periods.length ? scope.periods : [null]) for (const m of wanted) {
      const key = ['report',ticker,p ? p.year+p.type:'latest',m.id].join(':');
      const label = `${ticker} ${p ? p.year+p.type : '最近已披露年度'} ${m.label}`;
      function candidates(target) { return rows.filter(r=>target ? matchesPeriod(r,target,scope.quarterBasis) : !r.period_type && r.fiscal_year).map(row=>reportOrigin(row,ticker,data.reports||[]))
        .filter(v=>checkDate(v.period,scope.asOfDate) && checkDate(v.date,scope.asOfDate) && v.url).sort((a,b)=>b.period.localeCompare(a.period)||b.date.localeCompare(a.date)); }
      const picked = candidates(p)[0]; const raw = picked?.row[m.id];
      if (!picked || raw==null || raw==='' || !Number.isFinite(Number(raw)) || scope.periodUnspecified) { items.push(gap(key,label,'未找到同时匹配报告期、披露日、来源链接和指标的记录。')); continue; }
      const unit = m.id.endsWith('_pct') ? '%' : [picked.row.currency,picked.row.unit_scale ? `×${picked.row.unit_scale}`:''].filter(Boolean).join(' ');
      if (!unit || scope.derived) { items.push(gap(key,label,'请核对原卡要求的分项、比较基准或单位；总额不能证明该条件。')); continue; }
      if (scope.growth) {
        const now=p||{year:Number(picked.row.fiscal_year),type:'FY'};
        const q=Number(now.type.match(/^Q([1-4])$/)?.[1]);
        const prior=scope.growth==='yoy' ? {...now,year:now.year-1} : q && scope.quarterBasis!=='cumulative' ? {year:now.year-(q===1?1:0),type:'Q'+(q===1?4:q-1)} : null;
        const prev=prior && candidates(prior)[0];
        const old=prev?.row[m.id];
        if (!prev || old==null || old==='' || !Number.isFinite(Number(old)) || Number(old)<=0 || prev.row.currency!==picked.row.currency || prev.row.unit_scale!==picked.row.unit_scale || prev.row.source_name!==picked.row.source_name || prev.row.accounting_basis!==picked.row.accounting_basis) {
          items.push(gap(key,label,'缺少同口径、同单位和同来源的正数比较基数，无法可靠计算增幅。'));continue;
        }
        const percent=m.id.endsWith('_pct');
        const result=percent ? Number(raw)-Number(old) : (Number(raw)/Number(old)-1)*100;
        const change=scope.growth==='yoy'?'同比':'环比';
        const formula=percent ? `${raw} − ${old}` : `(${raw} ÷ ${old} − 1) × 100`;
        items.push({key,label:label+change,status:'observed',value:+result.toFixed(4),source:picked.row.source_name,asOfDate:picked.date,period:picked.period,url:picked.url,
          excerpt:`本期 ${raw} ${unit}（${picked.period}）；基期 ${old} ${unit}（${prev.period}）。${formula} = ${+result.toFixed(4)} ${percent?'个百分点':'%'}`,
          comparison:{url:prev.url,period:prev.period,date:prev.date,base:Number(old),current:Number(raw),unit,formula}});
        continue;
      }
      items.push({key,label,status:'observed',value:Number(raw),source:picked.row.source_name||'公司财报',asOfDate:picked.date,url:picked.url,period:picked.period,excerpt:`${m.label} ${raw} ${unit}，报告期末 ${picked.period}`});
    }
  }
  return items;
}

// For a manually selected issuer URL, resolve once and pin the request to a public IPv4 address.
async function officialPage(url,selected=false) {
  if (!publicLink(url) || (!selected && !official(url))) return null;
  const host=new URL(url).hostname;
  const records=await dns.lookup(host,{all:true,family:4});
  if (!records.length || records.some(r=>r.family!==4||!isPublicAddress(r.address))) return null;
  const r=await new Promise((resolve,reject)=>{
    const request=https.get(url,{family:4,autoSelectFamily:false,agent:false,signal:AbortSignal.timeout(7500),
      lookup:(_host,_options,done)=>done(null,records[0].address,4),headers:{'Accept':'text/html','User-Agent':'ResearchWorkbench/1.0'}},resolve);
    request.once('error',reject);
  });
  if (r.statusCode!==200 || !/text\/html/i.test(r.headers['content-type'] || '')) {r.destroy();return null;}
  const parts=[];let length=0;
  for await (const part of r) { length+=part.length; if (length>1600000) return null; parts.push(part); }
  const html = Buffer.concat(parts).toString('utf8');
  const meta=(html.match(/<meta\b[^>]+>/gi)||[]).filter(t=>/(?:article:published_time|datePublished|pubdate|firstpublished|publishdate|发布日期)/i.test(t)).map(t=>iso(t)).find(Boolean);
  const date=meta || iso(html.match(/"datePublished"\s*:\s*"([^"]+)"/i)?.[1]);
  const title=plain(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  const paragraphs=[...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(x=>plain(x[1])).filter(x=>x.length>=12);
  return {url,title,date,paragraphs};
}

function fit(scope,title,excerpt,explicit) {
  const text = title+' '+excerpt;
  const subject = scope.subjects.some(s=>text.toLowerCase().includes(s.toLowerCase())) || scope.tickers.some(s=>text.includes(s.split('.')[0]));
  const keys = scope.terms.filter(t=>termMatches(t,text));
  const reportPeriods = periods(text);
  const periodOk = !scope.periodUnspecified && scope.periods.every(p=>reportPeriods.some(other=>other.year===p.year && other.type===p.type));
  const subjectOk=scope.subjects.length ? subject : explicit;
  const relevant=subjectOk && keys.length>0;
  return {relevant,direct:relevant && periodOk && keys.length>=(keys.every(k=>k.id.startsWith('text:'))?Math.min(2,scope.terms.length):1)};
}

function termMatches(t,text) {return t.id.startsWith('text:') ? text.toLowerCase().includes(t.label.toLowerCase()) : metrics.find(m=>m[0]===t.id)?.[2].test(text);}

async function searchSources(scope,deps) {
  const items=[];
  let news=[];
  if (scope.searchTerms) {
    try { news=await (deps.searchPublicMaterials||fetchEastMoneyNews)(scope.searchTerms,8); } catch { items.push(gap('web:search','公开检索','本次联网检索失败；可补充原始公告链接或稍后重试。')); }
  }
  const results = (news||[]).filter(n=>publicLink(n.url) && checkDate(iso(n.date),scope.asOfDate));
  const targets = uniq([scope.selectedSource,...scope.originalUrls.filter(official),...results.map(n=>n.url).filter(official)]).slice(0,4);
  await Promise.all(targets.map(async (url,index)=>{
    let page;try {page=await (deps.readOfficialPage||officialPage)(url,url===scope.selectedSource);} catch {}
    if (!page || !checkDate(page.date,scope.asOfDate)) {items.push(gap('web:page:'+index,'原始公开来源','无法核实页面或披露日期，未作为定案证据。',new URL(url).hostname));return;}
    const original = scope.originalUrls.includes(url);
    const excerpt=page.paragraphs?.find(p=>{const f=fit(scope,page.title,p,original); return f.relevant && f.direct;});
    if (!excerpt || !scope.terms.some(t=>termMatches(t,excerpt))) {items.push(gap('web:page:'+index,page.title||'原始公开来源','未找到直接讨论当前主体、指标和报告期的原文段落。',new URL(url).hostname));return;}
    items.push({key:'web:page:'+index,label:page.title||'原始公开材料',status:'observed',value:excerpt.slice(0,450),excerpt:excerpt.slice(0,450),url,source:new URL(url).hostname,asOfDate:page.date});
  }));
  const leads = results.filter(n=>!targets.includes(n.url) && fit(scope,n.title,n.summary,false).relevant).slice(0,4).map(n=>({title:n.title,url:publicLink(n.url),date:iso(n.date),source:n.media,excerpt:plain(n.summary).slice(0,240)}));
  if (!items.some(i=>i.status==='observed')) items.push(gap('web:primary','网页原文',scope.searchTerms ? '本次网页检索未取得可核对的原文段落；另列的结构化数据可独立核实。':'缺少可公开检索的主体与指标，请补充检索词或人工证据。'));
  return {items,leads};
}

async function publishedInflation(scope,deps) {
  if (!scope.terms.some(t=>t.id==='cpi') || !scope.periods.length || !/通胀率|通货膨胀率|年均|年度涨幅|年平均/.test([scope.sourceCriteria.pass,scope.sourceCriteria.fail,scope.searchTerms].join(' '))) return [];
  const countries=[['美国','USA'],['中国','CHN']].filter(([label])=>scope.subjects.includes(label));
  const items=[];
  for (const [label,code] of countries) for (const year of scope.periods.filter(p=>p.type==='FY').map(p=>p.year)) {
    const url=`https://api.worldbank.org/v2/country/${code}/indicator/FP.CPI.TOTL.ZG?date=${year}&format=json`;
    const key=`worldbank:${code}:cpi:${year}`;
    try {
      const response=await (deps.fetchPublicData||fetch)(url,{redirect:'error',signal:AbortSignal.timeout(8000)});
      if (!response.ok) throw Error();
      const [meta,rows]=await response.json();const row=rows?.find(r=>r.countryiso3code===code && r.date===String(year) && r.indicator?.id==='FP.CPI.TOTL.ZG');
      const vintage=iso(meta?.lastupdated);
      if (!row || typeof row.value!=='number' || !Number.isFinite(row.value) || !checkDate(vintage,scope.asOfDate)) throw Error();
      items.push({key,label:`${label} ${year} 年消费者价格通胀率`,status:'observed',value:row.value,source:'世界银行 WDI / IMF 国际金融统计',url,asOfDate:vintage,period:String(year),excerpt:`${row.indicator.value}，${row.country.value}，${year} 年，${row.value}%。采用当前公开数据版本 ${vintage}。`});
    } catch {items.push(gap(key,label+' 年均通胀率','未取得截至核验日可用的该年份公开数据版本。','世界银行 WDI'));}
  }
  return items;
}

async function limitPools(anchor,scope,deps) {
  const words=[anchor.title,anchor.description,anchor.passCriteria,anchor.failCriteria].join(' ');
  if (!/涨停|跌停|炸板/.test(words) || /美股|港股|美国|分行业|板块内/.test(words) || (anchor.tickers||[]).length) return [];
  const day=anchor.dueDate && anchor.dueDate<scope.asOfDate ? anchor.dueDate : scope.asOfDate;
  const date=day.replaceAll('-','');
  return Promise.all([['涨停','getTopicZTPool'],['跌停','getTopicDTPool'],['炸板','getTopicZBPool']].filter(([label])=>words.includes(label)).map(async ([label,route])=>{
    const key='breadth:'+route;
    const url=`https://push2ex.eastmoney.com/${route}?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=1&date=${date}`;
    try {
      const res=await fetchEastmoney(url,{redirect:'error',timeoutMs:8000,retries:0,fetchFn:deps.fetchPublicData});
      if (!res.ok) throw Error();
      const data=(await res.json())?.data;
      if (!data || String(data.qdate)!==date || !Number.isSafeInteger(data.tc) || data.tc<0) throw Error();
      return {key,label:'A股'+label+'家数',value:data.tc,status:'observed',source:'东方财富涨跌停池',url,asOfDate:day,period:day,excerpt:`${day} 该市场${label}池共 ${data.tc} 家。`};
    } catch {return gap(key,label+'家数','行情接口没有返回对应交易日期和完整总数。');}
  }));
}

module.exports = {researchScope,normalizeEvidence,financial,searchSources,publishedInflation,limitPools,publicLink,periods,gap};
