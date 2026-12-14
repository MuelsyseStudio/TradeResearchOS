'use strict';

// This is a projection of the bytes shown to the answering model. Never
// recover a missing clause from the larger in-memory result or a fresh file.
const { hash } = require('./kb-evidence.cjs');
const { parseKbLookupId } = require('./kb-taxonomy.cjs');
const { isUsableCard } = require('./kb-replay.cjs');
const { searchCardPassages, searchArchivedFacts } = require('./kb-retriever.cjs');
const { visiblePassages } = require('./kb-contrast.cjs');
const { namedCardIds, substantive, sourceGroups } = require('./kb-chat-context.cjs');
const {ledgerVisible,projectTool}=require('./kb-review-projection.cjs');

const previewKeys = {
  market:'大盘宽度', shortTermCycle:'情绪周期', marketNews:'要闻',
  stocks:'个股资料', observationAnchors:'观察锚', kbTopicView:'专题概览', watchlist:'自选看板', tradeStats:'交易账本统计',
};
const dataTools = {
  web_search_info:'公开资料摘要', get_market_breadth:'大盘宽度', get_short_term_cycle:'情绪周期', get_market_news:'要闻',
  get_stock_fundamentals:'财务数据', get_stock_technicals:'技术数据', compare_stocks:'财务对比',
  analyze_stock:'技术数据', get_market_board:'实时行情看板', get_trade_stats:'交易账本统计',
  get_kb_topic_view:'专题概览', query_observation_anchors:'观察锚', run_market_screener:'筛选结果',
};
const lists = {
  methodology:'M', cognition:'C', conflicts:'CF', refuters:'C',
  attachedConflicts:'CF', attachedRefuters:'C', judgments:'', dailyReviews:'',
};
const fields = ['coreThesis','facts','invalidationSignals','invalidationText','preconditions',
  'coreSummary','conflictPoint','resolution','conclusion','marketState','judgment','summary'];
const array = x => Array.isArray(x) ? x : [];
const present = x => typeof x === 'string' && x.trim().length > 0;
const parse = text => { try { return JSON.parse(text); } catch { return null; } };
function cardIdentity(row, prefix) {
  const raw = row.kbId || row.v2Meta?.kbId || row.id;
  const id = parseKbLookupId(raw) ||
    (prefix && /^\d{1,3}$/.test(String(raw)) ? parseKbLookupId(prefix + ':' + raw) : null);
  if (!id || (prefix && !id.startsWith(prefix + ':'))) return null;
  const localId = parseKbLookupId(row.id);
  if ((row.v2Meta?.kbId && parseKbLookupId(row.v2Meta.kbId) !== id) ||
      (localId && localId !== id) ||
      (/^\d{1,3}$/.test(String(row.id)) && Number(row.id) !== Number(id.split(':')[1]))) return null;
  return id;
}
// A legacy search snippet or rendered card may have lost its revision or line
// numbers. Check only the chosen quote against the visible V2 card. This
// reverse lookup never contributes unsent material to the answer.
function sourceGuard(root,day,fetch=searchCardPassages,archive=searchArchivedFacts) {
  const checked=new Map();
  function readCard(id){
    if(!checked.has(id)){
      const card=fetch(root,id,day,{conflictLines:true}).results.find(c=>c.id===id);
      const usable=card?.revision && card.passages?.length && !card.historicalReference &&
        !card.tombstone && !card.evidenceError && isUsableCard(card,day) &&
        card.status===(id.startsWith('CF:')?'open':'active');
      checked.set(id,usable?{
        id,revision:card.revision,sourceVersion:card.sourceVersion,
        spans:visiblePassages(card.passages,day,card.validUntil).filter(s=>s.line && s.revision===card.revision &&
          substantive(s)),
      }:null);
    }
    return checked.get(id);
  }
  const historic=new Map();
  function readPast(id){
    if(!historic.has(id)){
      const card=archive(root,id,day).find(c=>c.id===id&&c.status==='archived'&&c.historyOnly);
      historic.set(id,card&&{...card,spans:visiblePassages(card.passages,day).filter(s=>
        s.line && s.revision===card.revision && !s.amendment && substantive(s))});
    }
    return historic.get(id);
  }
  function resolve({id,line,revision,quote,historyOnly,textHash}){
    if(historyOnly && (!line||!revision||!textHash))return null;
    const hit=historyOnly ? readPast(id) : readCard(id);
    if(historyOnly && hit && hash(hit.spans.filter(s=>s.line===line).map(s=>s.text).join(''))!==textHash)return null;
    if(!hit || (revision && revision!==hit.revision))return null;
    const positions=[];
    for(const span of hit.spans){
      if(line && line!==span.line)continue;
      const at=span.text.indexOf(quote);
      if(at<0)continue;
      positions.push({line:span.line,spanId:span.id,sourceStart:span.start+at});
    }
    if(!positions.length)return null;
    const lines=[...new Set(positions.map(p=>p.line))];
    return {revision:hit.revision, ...(positions.length===1 ? positions[0] : {sourceLines:lines}),
      label:(historyOnly?'归档截面，仅作历史对照 · ':'')+id+' '+lines.slice(0,4).map(n=>'L'+n).join('/')+(lines.length>4?'等':'')};
  }
  // Keep one copy of each genuinely repeated card passage. A rendered
  // metadata line is not a citation even if the model saw it in a tool.
  // Do not change text offsets, pool distinct cards or join split lines.
  resolve.project=snapshot=>{
    const stored=new Set(),kept=[];
    let repeated=0,metadata=0;
    for(const e of snapshot.entries){
      if(!e.id||e.historyOnly){kept.push(e);continue;}
      if(/\.rawMarkdown$/.test(e.field||'')&&
         /^\s*(?:[-*•]\s*)?(?:来源|来源资料|引用来源|证据等级|置信度|参考资料|最近更新|建卡日期|维护记录|(?:原卡)?更新日志|修订历史|历史记录|原文关联)\s*[:：]/.test(e.text)){
        metadata++;continue;
      }
      const signature=hash(JSON.stringify([e.id,e.revision||'',e.line||null,e.section||'',e.text]));
      if(stored.has(signature)){repeated++;continue;}
      kept.push(e);stored.add(signature);
    }
    if(metadata||repeated){
      snapshot.entries=kept;
      snapshot.notes=[...snapshot.notes,'已排除 '+metadata+' 条渲染的元数据和 '+repeated+' 条同卡同版本同位置重复记录。'];
    }
    return {repeated,metadata};
  };
  resolve.matchesOrigin=record=>{
    const hit=readCard(record.owner);
    if(!hit || !record.revision || hit.revision!==record.revision)return false;
    const origin=hit.sourceVersion;
    if(origin?.sha256 && origin.sha256.toLowerCase()!==record.sourceSha)return false;
    if(origin?.family && origin.family!==record.family && hash(origin.family)!==record.family)return false;
    return true;
  };
  // Derive warnings only for the union of cards actually available in this
  // round. Do not send source names/digests, or grant additional citations.
  resolve.overlap=entries=>{
    const records=new Map();
    for(const {id,revision,historyOnly} of entries){
      if(!id||records.has(id))continue;
      const card=historyOnly?readPast(id):readCard(id);
      if(card&&(!revision||revision===card.revision))records.set(id,card);
    }
    const cards=[...records.values()];
    return sourceGroups(cards,cards);
  };
  return resolve;
}
function makeCatalog({question, day, preload, traces = [], scope = ''}) {
  const allowed=scope==='named'?new Set(namedCardIds(question)):null;
  const entries = [], notes = [], seen = new Set(), versions = new Map(), mixed = new Set();
  const put = (text, data, validUntil) => {
    if (!present(text)) return;
    if((data.id||data.label.startsWith('历史台账 '))&&day&&
       (!substantive({section:data.section||''})||
        !visiblePassages([{line:1,section:data.section||'',text}],day,validUntil).length))return;
    const textHash = hash(text);
    const key = [data.id, data.label, !data.id?data.field:'', textHash].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ ...data, text, textHash, key:entries.length });
  };
  put(question,{label:'本轮题设', from:'question', field:'message'});
  const note = msg => { if (!notes.includes(msg)) notes.push(msg); };
  function addRow(row, prefix, origin, field, detail = false) {
    if (!row || typeof row !== 'object') return;
    const ledger=['judgments','dailyReviews','judgment','daily'].includes(field.split('[')[0])||
      (field==='activeCard'&&['judgment','daily'].includes(row.library));
    const id=ledger?null:cardIdentity(row,prefix);
    if(allowed && !allowed.has(id))return;
    if (prefix && !id) { note('卡号或库别不一致，已排除一条材料。'); return; }
    if(!id&&!ledger)return;
    if(ledger&&!ledgerVisible(row,day)){note('台账日期缺失、无效或晚于本轮日期，已排除。');return;}
    const revision = row.revision || row.v2Meta?.revision || row.v2Meta?.fileSha256;
    const validUntil = row.validUntil || row.v2Meta?.validUntil;
    if (id && revision) {
      if (versions.has(id) && versions.get(id) !== revision) mixed.add(id);
      versions.set(id,revision);
    }
    if (id && (!isUsableCard(row,day) || row.tombstone || row.historicalReference)) {
      mixed.add(id);
      note(id+' 有状态或时效限制，不能按有效原文引用。');
      return;
    }
    const record=String(row.key||row.id||'').trim();
    const token=/^[a-z0-9_\-:.]{1,64}$/i.test(record)?record:hash(record||field).slice(0,12);
    const label = id || ('历史台账 '+row.date.slice(0,10)+' #'+token);
    const base = {...origin,id:id || undefined,revision, date:row.publishDate || row.date || row.updatedAt,
      title:row.title, field, label, ...(origin.from==='review' && origin.index===0 && {probe:row.reason})};
    if (array(row.warnings).length) note([label, ...row.warnings].join(' '));
    if (Array.isArray(row.passages)) {
      for (const [i, value] of row.passages.entries()) {
        const m = typeof value === 'string' && /^L([1-9]\d*) ([^｜\n]*)｜([\s\S]+)$/.exec(value);
        if (!m || !id || !revision) continue;
        put(m[3], {...base, line:Number(m[1]), label:id+' L'+m[1], section:m[2],
          field:field+'.passages['+i+']'},validUntil);
      }
    } else if (detail && present(row.rawMarkdown)) {
      // Neither a clipped leading clause nor a clipped trailing clause
      // grants permission to quote text on the other side of the cut.
      let body = row.rawMarkdown;
      let offset = Number(row.offset) || 0;
      if (offset > 0) {
        const start = body.indexOf('\n') + 1;
        body = start ? body.slice(start) : '';
        offset += start;
      }
      if (row.nextOffset != null) {
        body = body.slice(0,Math.max(0,body.lastIndexOf('\n')));
        note(label+' 有续页，未发送的部分未知。');
      }
      // A rendered heading supplies identity, never an evidentiary premise.
      const header = /^#{1,6}\s+[^\n]*(?:\n|$)/.exec(body);
      if(header&&/来源资料|引用来源|原文关联|历史版本|旧稿|历史留档/.test(header[0]))return;
      if (header) {
        body=body.slice(header[0].length);
        offset+=header[0].length;
      }
      let section=header?.[0]?.replace(/^#+\s*/,'').trim()||'';
      for(const line of body.split('\n')){
        if(/^#{1,6}\s/.test(line))section=line.replace(/^#+\s*/,'').trim();
        else put(line,{...base,offset,section,label:label+(origin.index?' · 详情'+origin.index:' · 预取详情'),field:field+'.rawMarkdown'},validUntil);
        offset+=line.length+1;
      }
    } else {
      for (const k of fields) put(row[k],{...base, field:field+'.'+k,
        label:label+' · '+(origin.index?'检索'+origin.index:'摘要')});
    }
  }
  function knowledge(data, origin) {
    if (!data || (scope && !allowed) || data.blocked || data.ok === false || data.error) return;
    if (allowed){
      for(const [i,row] of array(data.cards).entries())addRow(row,null,origin,'cards['+i+']',true);
      const gaps=array(data.gaps).filter(x=>allowed.has(x.id)).map(({id,reason})=>({id,reason}));
      if(gaps.length)note('gaps '+JSON.stringify(gaps));
      const overlap=array(data.sourceOverlap).map(({kind,ids})=>({kind,ids:array(ids).filter(id=>allowed.has(id))}))
        .filter(x=>x.ids.length>1);
      if(overlap.length)note('sourceOverlap '+JSON.stringify(overlap));
      return;
    }
    for (const k of ['gaps','warnings','sourceOverlap','linkedForReview','omittedCounts']) {
      if (data[k] && Object.keys(data[k]).length) note(k+' '+JSON.stringify(data[k]));
    }
    for (const [i, row] of array(data.cards).entries()) addRow(row,null,origin,'cards['+i+']');
    for (const [name,prefix] of Object.entries(lists)) {
      for (const [i, row] of array(data[name]).entries()) addRow(row,prefix,origin,name+'['+i+']');
    }
    if (data.activeCard) addRow(data.activeCard,null,origin,'activeCard',true);
  }
  const fromJson = (data,label,origin) => {
    if (!data || data.error || data.ok === false || data.blocked) return;
    const {lines,removed,limits}=projectTool(data,day);
    for(const v of limits)note(label+'（口径提示，非引文）'+v);
    if(removed||!lines.length)note(label+' 有缺失或仅提示性内容，不能用标题或检索词替代正文。');
    // Keep the exact field identity, including array position.
    for(const {text,field,context}of lines)put(text,{...origin,label,field,
       ...(context&&Object.keys(context).length?{context}:{})});
  };
  const pre = parse(preload);
  if (!pre) note('首轮材料不完整，未授予引用。');
  else if (scope !== 'provided') {
    const origin = {from:'preload', payloadHash:hash(preload)};
    knowledge(pre.knowledge,origin);
    for (const [key,label] of Object.entries(previewKeys)) {
      if (!scope || (scope==='noKb' && !['kbTopicView','observationAnchors','tradeStats'].includes(key))) fromJson(pre[key],label,origin);
    }
  }
  for (const item of traces) {
    if (scope === 'provided' || allowed) break;
    const {tool,index,wire} = item;
    const header = '[工具'+index+': '+tool+']\n';
    const data = wire.startsWith(header) ? parse(wire.slice(header.length)) : null;
    if (!data) { note('工具'+index+'内容不完整，未授予引用。'); continue; }
    if (data.blocked || data.ok === false || data.error || data.found === false) {
      note('工具'+index+'未取得可引用内容。'); continue;
    }
    const origin = {from:'tool',index,tool,payloadHash:hash(wire)};
    if (!scope && tool === 'search_knowledge') knowledge(data,origin);
    else if (!scope && tool === 'get_card_detail' && data.found === true) {
      const prefix = {methodology:'M',cognition:'C',conflict:'CF'}[data.library];
      addRow(data,prefix,origin,String(data.library),true);
    } else if (Object.hasOwn(dataTools,tool) &&
      !(scope && ['get_kb_topic_view','query_observation_anchors','get_trade_stats'].includes(tool))) {
      fromJson(data,dataTools[tool]+' · 工具'+index,origin);
    }
  }
  function supplement(block, index) {
    if(scope||!block)return;
    const origin={from:'review',index,payloadHash:hash(JSON.stringify(block))};
    knowledge(block,origin);
    // Only an independent server-side search has this capability. A
    // serialized preload, tool result or generated query cannot grant it.
    const h=block.pastObservation;
    if(index!==0||!h?.historyOnly||h.status!=='archived'||!/^C:\d{3}$/.test(h.id)||
       !/^[0-9a-f]{64}$/.test(h.revision)||!Number.isInteger(h.line)||h.line<1||
       !present(h.published)||!present(h.updatedAt)||h.updatedAt>day||h.published>day||
       !/^(?:事实与要点|客观事实)(?:[（(]|$)/.test(h.section)||
       mixed.has(h.id)||versions.has(h.id)||entries.some(e=>e.id===h.id))return;
    versions.set(h.id,h.revision);
    const {id,revision,line,section}=h;
    put(h.text,{...origin,id,revision,line,section,field:'pastObservation.text',historyOnly:true,
      date:h.published,probe:'历史对照',label:'仅归档截面 '+id+' L'+line});
    note(id+' 为归档卡，只能说明当期记录的口径。资料日期 '+h.published+'，版本更新 '+h.updatedAt+'。不得推为当前状态、已执行或当时工作台已知。');
  }
  function snapshot() {
    const available = entries.filter(e=>!mixed.has(e.id));
    for (const id of mixed) note(id+' 被排除，无法确认其版本或当前状态。');
    return {entries:available,notes:[...notes],excludedIds:[...mixed]};
  }
  return {supplement,snapshot};
}

module.exports = {makeCatalog,sourceGuard};
