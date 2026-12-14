import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import './knowledge-review.css';

const tabs = {health:'系统健康', evidence:'证据与审核', versions:'版本对比', relations:'逻辑关系', validation:'实证与复盘', sources:'材料处理'};
type View = keyof typeof tabs;
const fieldLabels: Record<string,string> = {mechanism:'机制',preconditions:'前提',invalidation_trigger:'失效条件'};
const provenance: Record<string,string> = {source_candidate:'原件坐标待核',card:'卡面同句',derived:'由卡面提炼，原句待核',source_only:'仅列来源',unknown:'缺来源'};
const origins: Record<string,string> = {workbench:'工作台登记',backfill:'历史补录',inherited:'旧卡继承',correction:'更正',legacy_unknown:'旧记录来源待核'};
const independence: Record<string,string> = {unknown:'独立性未知',shared:'共享事件簇',conflict:'同簇结论冲突',independent:'独立事件簇'};
const purposes: Record<string,string> = {backfill:'回填',adjustment:'调权',manual_adjustment:'人工调权',observation:'观察',correction:'纠错',historical_correction:'历史纠错',validation:'验证',independent_verification:'验证登记'};
const statuses: Record<string,string> = {active:'有效',revoked:'已撤销',archived:'归档',dormant_archived:'休眠归档',partially_falsified:'部分证伪',open:'争议中',pending_retire:'待确认撤销'};
const types: Record<string,string> = {fact:'事实候选',forecast:'预测',opinion:'观点',rule:'规则',counterevidence:'反证',hypothesis:'假设'};
const marks: Record<string,string> = {located:'卡文已定位',needs_source:'缺原件',disputed:'有争议',rejected:'驳回候选'};
type Props = { request:(action:string,payload:Record<string,unknown>)=>Promise<void>; ingest:(method:boolean)=>void };
export function KnowledgeReview({request,ingest}:Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view,tab]=useState<View>('health');
  const [open,show]=useState(false);
  const [input,edit]=useState('');
  const [id,go]=useState('');
  const [pair,compare]=useState(['','']);
  const [epoch,reload]=useState(0);
  const key=JSON.stringify([open,view,id,epoch,pair]);
  const [response,set]=useState<{ key:string; value:Record<string,any> }|null>(null);
  const data=response?.key===key ? response.value : null;
  const [error,fail]=useState('');
  const [selected,select]=useState<string[]>([]);
  const [reason,explain]=useState('');
  const [decision,mark]=useState('needs_source');
  const [filter,search]=useState('');
  const [flaggedOnly,showFlagged]=useState(false);
  useEffect(()=>{
    if (!open) return;
    dialog.current?.showModal();
    return ()=>dialog.current?.close();
  },[open]);
  useEffect(()=>{
    const controller=new AbortController();
    set(null); fail(''); select([]); explain(''); search(''); showFlagged(false);
    if (!open || (!id && view!=='health')) return;
    const apiView=view==='relations'||view==='sources'?'evidence':view;
    api.kbGovernance(apiView,id,controller.signal,pair[0],pair[1])
      .then(r=>{ if (!controller.signal.aborted) set({key,value:r}); })
      .catch(e=>{ if (!controller.signal.aborted) fail(e.message); });
    return ()=>controller.abort();
  },[open,view,id,epoch,pair]);
  const lookup=(value:string)=>{
    const key=value.toUpperCase().replace('：',':').trim();
    edit(key); go(key); compare(['','']); tab('evidence');
  };
  const close=()=>{ dialog.current?.close(); show(false); };
  const needsLookup=input.toUpperCase().replace('：',':').trim()!==id;
  const send=()=>{
    if(!data || data.id!==id || needsLookup) return;
    if(hiddenCount) return;
    const payload={id,revision:data.revision,claimIds:selected,reason,decision};
    close();
    void request('kb.reviewClaims',payload);
  };
  const linked=data?.card?.relations || [];
  const changes=data?.versions || [];
  const flags = new Map<string,{reason:string;anchor?:string;start?:number;excerpt?:string}>(
    (data?.sourceWarnings || []).map((row:any)=>[row.claimId,row]));
  const claims=(data?.claims || []).filter((c:any)=>(!flaggedOnly||flags.has(c.id)) && c.statement.toLowerCase().includes(filter.toLowerCase()));
  const visibleIds=new Set<string>(claims.map((c:any)=>c.id));
  const hiddenCount=selected.filter(k=>!visibleIds.has(k)).length;
  return <>
    <button className="btn btn-sm" type="button" onClick={()=>show(true)} title="查看卡片依据与版本，检查数据一致性">知识核验</button>
    {open && createPortal(<dialog className="kb-review" ref={dialog} aria-label="知识核验" onCancel={close}>
      <div className="kb-review-head">
        <strong>知识核验</strong>
        <form onSubmit={e=>{e.preventDefault();lookup(input);}}>
          <input className="input" aria-label="完整卡号" placeholder="输入 M:、C: 或 CF: 卡号" value={input} onChange={e=>edit(e.target.value)} />
          <button className="btn btn-primary" disabled={!input.trim()}>查证</button>
        </form>
        <button className="btn btn-sm" onClick={()=>reload(n=>n+1)}>刷新</button>
        <button className="btn btn-sm" onClick={close}>关闭</button>
      </div>
      {needsLookup && id && <div role="status" style={{padding:'4px 22px'}}>卡号已更改，请重新查证。下方仍为 {id}。</div>}
      <nav>{(Object.keys(tabs) as View[]).map(v=><button key={v} aria-pressed={view===v} onClick={()=>{tab(v);compare(['','']);}}>{tabs[v]}</button>)}</nav>
      <section className="kb-review-body" key={view+id}>
        {view==='sources' && <div className="kb-row">
          <button className="btn" onClick={()=>{close();ingest(true);}}>导入方法论材料</button>
          <button className="btn" onClick={()=>{close();ingest(false);}}>导入认知材料</button>
          <p>在导入窗口检查分段、失败页与候选清单。已入库材料可按卡号查询覆盖记录。</p>
        </div>}
        {error ? <p role="alert">{error}</p> : data?.unavailable ? <p>{data.unavailable}</p> : !data ?
          <p>{view!=='health'&&!id?'请在上方输入完整卡号。':'正在核对原件与记录…'}</p> : <>
          {view==='health' && <>
            <h3>当前工作区</h3>
            {[
              ['原件与索引',data.index?data.index.cards+' 张已索引 · 原件不一致 '+data.index.drift.length+' 张':'缺少可读索引，请在维护页重建'],
              ['索引状态',data.index?.ready?'已就绪 · '+data.index.claims+' 条候选主张':'当前已降级，请检查索引版本与原件代次'],
              ['版本记录',data.revisions+' 条修订 · '+(data.index?.meta?.indexer_schema_version || '索引版本未知')],
              ['镜像',data.mirror==='disabled'?'未启用':data.mirror==='synced'?'一致':'需要检查'],
              ['历史复盘',data.reviewCount+' 条 · 新旧调分解析不同 '+data.unverifiedDeltas+' 条'],
              ['写入恢复',data.recovery||'无待恢复日志'],
              ['PDF 图表',data.pdfRenderer?'已检测到 PyMuPDF 渲染器':'渲染器不可用，检查 SRW_PDF_PYTHON 和 PyMuPDF'],
              ['PDF 正文与表格',data.pdfExtractor?'提取依赖可用':'缺少完整解析依赖，请核对 pdfplumber、PyMuPDF 和 pymupdf4llm'],
              ['深度解析',data.hlg?'已找到 HLG 内核，具体依赖见导入检查':'未找到内核，可查阅已入库材料'],
            ].map(([label,value])=><div className="kb-row" key={label}><b>{label}</b><span>{value}</span></div>)}
            {!!data.index?.drift.length && <p>{data.index.drift.join('、')}</p>}
          </>}
          {data.card && <><h3>{id}　{data.card.title}</h3>
            <p className="kb-note">卡片指纹 {data.revision.slice(0,16)} · 更新于 {data.card.updatedAt||'未知日期'} · {statuses[data.card.status]||data.card.status}</p></>}
          {view==='sources' && <><p>{data.source || '原件未登记'}</p>
            <p>来源指纹　{data.sourceVersion.sha256 || '缺失'}</p>
            <pre>{data.sourceCoverage?JSON.stringify(data.sourceCoverage,null,2):'尚无分页覆盖清单。'}</pre>
            {data.sourceClaims?.length>0 && <details><summary>解析命题与原文位置</summary><pre>{JSON.stringify(data.sourceClaims,null,2)}</pre></details>}</>}
          {view==='evidence' && <>
            {!!data.corrections?.length && <section className="kb-source-notes">
              <div><b>本版原件勘误 · {data.corrections.length} 处</b>
                <button className="btn btn-sm" onClick={()=>{compare(['','']);tab('versions');}}>对比修订前后</button>
              </div>
              {data.corrections.map((r:any,i:number)=><details key={i}>
                <summary>{r.reason}</summary>
                <small>旧版第 {r.line} 行</small><p>{r.prior}</p>
                <b>核对边界</b>　{r.limit}
                {r.anchors.map((a:any,j:number)=><small key={j}>{a.name} · {a.unit} {a.page} · {a.sha.slice(0,12)}</small>)}
              </details>)}
              <small>只列登记时的原件坐标。外部事实和实证结果另行核验。</small>
            </section>}
            <details><summary>卡面标注的来源 · {data.sourceVersion.publishedAt||'发布时间未知'}</summary><p>{data.source||'未提供来源'}</p></details>
            {!!data.rationale?.length && <details>
              <summary>机制、前提与失效条件 · {data.rationale.length} 句</summary>
              <p className="kb-note">卡面同句只表示可以回查。推导、作者标注和原件坐标都需要单独核实。</p>
              {data.rationale.map((r:any)=><div className="kb-row" key={r.id}><b>{fieldLabels[r.key]} {r.ordinal}</b>
                <span><small>{provenance[r.provenance]}</small>{r.sentence}
                {r.links.map((l:any,i:number)=><small key={i}>{l.kind==='mirror'?`字段回显第 ${l.line} 行，不作证据`:l.kind==='card'?`卡面第 ${l.line} 行`:`来源 ${l.sha256?.slice(0,12)} · ${typeof l.anchor==='string'?l.anchor:'解析文本'}`} · 字符 {l.start}–{l.end}</small>)}</span>
              </div>)}
            </details>}
            <p className="kb-note">分句和分类为候选。勾选后只登记卡面复核结果，事实真实性与实证结论分别核验。</p>
            <div className="kb-actions">
              <input className="input" aria-label="筛选原句" placeholder="筛选原句" value={filter} onChange={e=>search(e.target.value)} />
              <select className="input" aria-label="复核结论" value={decision} onChange={e=>mark(e.target.value)}>{Object.entries(marks).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
              <input className="input" value={reason} maxLength={2000} aria-label="复核依据" onChange={e=>explain(e.target.value)} placeholder="填写依据或缺口" />
              <button className="btn btn-primary" disabled={needsLookup||!selected.length||!reason.trim()||hiddenCount>0} onClick={send}>预览登记 · {selected.length}</button>
            </div>
            {flags.size>0 && <label className="kb-caution">
              <input type="checkbox" checked={flaggedOnly} onChange={e=>showFlagged(e.target.checked)} />
              只看需逐句核对的 {flags.size} 条　<small>提示只用于定位原句，不改变审核结论。</small>
            </label>}
            <p>{claims.length} 条 · 隐藏选中项 {hiddenCount} 条
              {hiddenCount>0 && <>
                <button className="btn btn-sm" onClick={()=>{search('');showFlagged(false);}}>显示全部</button>
                <button className="btn btn-sm" onClick={()=>select(old=>old.filter(k=>visibleIds.has(k)))}>仅保留可见选择</button>
              </>}
              <button className="btn btn-sm" onClick={()=>select([])}>清空选择</button></p>
            {claims.map((c:any)=>{
              const span=data.spans.find((s:any)=>s.id===c.spanId);
              const warning=flags.get(c.id);
              return <label className="kb-row" key={c.id}>
                <input type="checkbox" checked={selected.includes(c.id)} disabled={selected.length>=100&&!selected.includes(c.id)}
                  onChange={e=>select(old=>old.includes(c.id)?old.filter(x=>x!==c.id):[...old,c.id])}/>
                <span><small>{span?.section} · 第 {span?.line} 行 · {types[c.type]} · {marks[c.review?.decision] || '待核'}</small>
                  {c.statement}{warning && <span className="kb-caution">{warning.reason}
                    {warning.excerpt && <small>原文候选 · {warning.anchor || '字符 '+warning.start}　{warning.excerpt}</small>}
                  </span>}{c.review && <small>{c.review.date}　{c.review.reason}</small>}</span>
              </label>;
            })}
          </>}
          {view==='relations' && <>
            {!linked.length && <p>没有已登记的出边。</p>}
            {linked.map((r:any,i:number)=><div className="kb-row" key={i}><b>{id} → {r.type}</b>
              <button className="btn" onClick={()=>lookup(r.target)}>{r.target}</button>{r.note || '缺关系依据'}</div>)}
            {(data.spans||[]).filter((s:any)=>/条件|失效|冲突|反证|判别/.test(s.section)).map((s:any)=><p key={s.id}>{s.section}　{s.text}</p>)}
          </>}
          {view==='versions' && <>
            <h3>{id}　修订记录</h3>
            {changes.length<2?<p>仅有一个可用版本，不能从现行内容推定历史原文。</p>:<>
              {[0,1].map(i=><select className="input" aria-label={i?'修订后':'修订前'} key={i} value={pair[i]||String(i?data.to:data.from)}
                onChange={e=>compare(pair.map((x,k)=>i===k?e.target.value:x))}>{changes.map((v:any)=><option value={v.revision} key={v.revision}>版本 {v.revision} · {v.knownFrom||'时间未知'}</option>)}</select>)}
              {data.reordered && <p>内容顺序或重复次数发生变化。</p>}
              <h4>删除的行</h4><pre>{data.removed.join('\n')||'无'}</pre>
              <h4>新增的行</h4><pre>{data.added.join('\n')||'无'}</pre></>}
          </>}
          {view==='validation' && <>
            <h3>{id}　实证结论</h3>
            {data.studies.length?<pre>{JSON.stringify(data.studies,null,2)}</pre>:<p>本版本暂无已登记实验结论。复盘次数不能替代独立样本。</p>}
            {!!data.decisions?.length && <details><summary>引用本卡的研判快照 · {data.decisions.length}</summary>
              {data.decisions.map((v:any)=><p key={v.id}>{v.at} · {v.target} · {v.conclusion} · {v.cited.every((c:any)=>c.current)?'引用当前版本':'包含旧版引用'}</p>)}
            </details>}
            {data.audit && <div className="kb-note">
              <b>独立样本 {data.audit.verifiedIndependentCount}　独立性未知 {data.audit.unknown} 条　结论冲突 {data.audit.conflicting} 簇</b>
              <p>前瞻样本 {data.audit.forwardCount}　{data.audit.hitRate==null?'没有合格样本，无法计算命中率':`命中 ${data.audit.hits}，命中率 ${(100*data.audit.hitRate).toFixed(1)}%`}</p>
              早于入库 {data.audit.beforeCard} 条 · 缺录入时刻 {data.audit.missingRecordedAt} 条 · 缺可知时刻 {data.audit.missingKnownAt} 条
            </div>}
            {(data.decisions||[]).flatMap((v:any)=>v.hypotheses?.filter((h:any)=>h.validation?.card===id).map((h:any)=>
              <details key={v.id+h.hash}>
                <summary>已冻结假设 · {h.claim}</summary>
                <p>{h.verifyMethod} · 证伪条件 {h.falsifier}</p>
                <p>{h.validation.series}　{h.validation.start} 至 {h.validation.end}</p>
                {data.events.some((e:any)=>e.decision_id===v.id && e.hypothesis_hash===h.hash)?
                  <p>已有登记，见历史事件。</p>:Date.parse(h.validation.end)>Date.now()?<p>窗口尚未到期。</p>:
                  <form className="kb-actions" onSubmit={e=>{
                    e.preventDefault();
                    if(needsLookup)return;
                    const form=new FormData(e.currentTarget);
                    const ref=v.cited.find((c:any)=>c.id===id);
                    if(!ref)return;
                    const payload={cardId:id.slice(2),delta:0,reason:form.get('reason'),eventType:'independent_verification',
                      ledgerRef:form.get('ledger'),sourceFamilyId:form.get('family'),eventClusterId:form.get('event'),
                      announcementId:form.get('announcement'),marketRegime:form.get('regime'),evidenceChainId:'EV-'+v.id+'-'+h.hash,
                      idempotencyKey:v.id+'-'+h.hash,verdict:form.get('result'),verificationWindow:h.validation,
                      decisionId:v.id,decisionRevision:ref.revision,hypothesisHash:h.hash};
                    close();
                    void request('methodology.adjustCredibility',payload);
                  }}>
                    {Object.entries({ledger:'原始结果出处或台账锚点',family:'原始来源家族',event:'事件簇编号',announcement:'公告编号（如有）',
                      regime:'市场状态',reason:'实际结果和依据'}).map(([name,label])=>
                      <input key={name} className="input" name={name} required={name!=='announcement'} placeholder={label} aria-label={label}/>)}
                    <select name="result" className="input" aria-label="实证判定" required defaultValue="">
                      <option value="">选择结论</option><option value="confirmed">支持</option><option value="falsified">证伪</option>
                      <option value="partial">部分支持，不计命中</option>
                    </select>
                    <button type="submit" className="btn btn-primary" disabled={needsLookup}>预览登记 · 不调分</button>
                  </form>}
              </details>)||[])}
            <h3>历史事件 · {data.events.length}</h3>
            {data.events.map((e:any)=><div className="kb-row" key={e.event_id}><b>{e.date}</b>
              <span><small>{purposes[e.purpose]||e.purpose} · {origins[e.origin]||'来源待核'} · {independence[e.independence]||'待核'} · {e.prospective_frozen?'已核前瞻':'不计前瞻'}</small>
                <small>录入 {e.recorded_at||'未知'}　可知 {e.as_known_at||'未知'}　{e.legacy_ref?.card} {e.legacy_ref?.ledger}</small>{e.note}</span></div>)}
          </>}
        </>}
      </section>
    </dialog>,document.body)}
  </>;
}
