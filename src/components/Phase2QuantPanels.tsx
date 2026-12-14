import React, {useState} from 'react';
import {phase2Quant} from '../services/phase2-quant-client';
import type {FactorFamily, FrozenBatch, FrozenDetail, FrozenMaturity, SourceLayer, WalkColumns} from '../types/phase2-quant';

const fmt = (n:number|null|undefined,digits=3) => n == null ? '—' : n.toLocaleString('zh-CN',{maximumFractionDigits:digits});
const controls:React.CSSProperties = {display:'flex',marginBlock:8,gap:8,flexWrap:'wrap',alignItems:'center'};
const anomalyNames:Record<string,string> = {missing_data:'缺数',stale_data:'数据过期',constant_output:'常量输出',persistent_decay:'持续走弱'};

export function WalkComparison({columns}:{columns?:WalkColumns}) {
  if (!columns) return null;
  return <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%, 220px),1fr))',gap:12,marginBottom:12}}>
    {[columns.inFoldSelected,columns.fixedBaseline,columns.exPostCrossFold].map((col,i)=>
      <div key={col.label} style={{border:'1px solid var(--border)',borderTop:'2px solid '+(col.warning?'var(--amber)':'var(--navy)'),borderRadius:'var(--radius-xs)',padding:'8px 10px',background:'var(--bg-elev)'}}>
        <strong className={col.warning?'badge badge-amber':''}>{col.label}{i===0?' OOS':''}</strong>
        <div>净收益 {fmt(col.metrics?.totalReturnPct)}% · 夏普 {fmt(col.metrics?.sharpeRatio)}</div>
        <small>{col.warningText || col.disclosure}</small>{col.status?.startsWith('incomplete') && <div>补评未完成</div>}
      </div>)}
  </div>;
}

export function FactorFamilyTable({family}:{family:FactorFamily}) {
  return <div style={{overflowX:'auto',minWidth:0}}>
    <p>预登记家族 <code>{family.familyId}</code> · α {family.alpha} · {family.familyMembers.length} 项检验</p>
    <table className="data-table"><thead><tr>{['候选 / 持有期','原始 IC','残差 IC','Top-K 交集','有效日','HAC 滞后','原始 p','BH q','判定 / 原因','跨界剔除','增量净收益'].map(h=><th key={h}>{h}</th>)}</tr></thead>
    <tbody>{family.familyMembers.map(m=><tr key={m.memberId}><td>{m.candidateFactor} / {m.forwardDays}日</td>
      <td>{fmt(m.rawRankIcMean)}</td><td>{fmt(m.residualRankIcMean)}</td><td>{fmt(m.topKOverlap,1)}（{fmt(m.topKOverlapRatio==null?null:100*m.topKOverlapRatio,1)}%）</td>
      <td>{m.validDates}</td><td>{m.hacLags}</td><td>{m.rawPValue?.toPrecision(3) ?? '—'}</td><td>{m.adjustedQValue?.toPrecision(3) ?? '—'}</td>
      <td>{m.status==='insufficient_coverage'?'覆盖不足':m.rejected?'通过':'落选'} {m.dropReason}</td><td>{m.purgedBoundarySampleCount}</td>
      <td>{fmt(m.portfolioComparison?.incrementalNetReturnPct)}%</td></tr>)}</tbody></table>
  </div>;
}

export function FactorResearchPanel({spec,holdoutStart}:{spec:()=>object;holdoutStart?:string}) {
  const [base,setBase]=useState('mom_20d'),[candidate,setCandidate]=useState('breakout_20d');
  const [hold,setHold]=useState(holdoutStart || ''),[until,setUntil]=useState(''),[enable,setEnable]=useState(false);
  const [dev,setDev]=useState<FactorFamily>(),[held,setHeld]=useState<FactorFamily|null>(),[note,setNote]=useState('');
  const [busy,setBusy]=useState(false);
  async function run(pilot:boolean) {
    setBusy(true);setDev(undefined);setHeld(null);setNote('');
    try {
      const params=spec() as {startDate:string;endDate:string;strategyFamilyId?:string};
      if (pilot) {
        const result=await phase2Quant.pilot({strategyFamilyId:params.strategyFamilyId, startDate:params.startDate,devEndDate:params.endDate,
          holdoutStartDate:holdoutStart || hold,holdoutEndDate:until,evaluateHoldout:enable && !holdoutStart});
        setDev(result.development);setHeld(result.holdout);setNote(result.conclusion==='keep_as_observation_only'?'保留观察':'可进入冻结前瞻对照');
      } else setDev(await phase2Quant.family({...params,baselineFactors:base.split(',').map(s=>s.trim()),
        candidateFactors:candidate.split(',').map(s=>s.trim()),forwardDays:[5,10,20]}));
    } catch(e) {setNote(String(e));} finally {setBusy(false);}
  }
  return <section className="cockpit-sheet panel-pad"><h3 className="cockpit-sheet-title">因子正交残差与 BH-FDR 检验</h3>
    <div style={controls}><label>基准因子 <input value={base} onChange={e=>setBase(e.target.value)}/></label>
    <label>候选因子 <input value={candidate} onChange={e=>setCandidate(e.target.value)}/></label>
    <button className="btn btn-primary btn-sm" disabled={busy} onClick={()=>run(false)}>运行 HAC 家族检验</button></div>
    <p>固定试点使用 PIT 沪深 300、Top-30、5 / 10 / 20 日持有期。开发期沿用上方回测区间。</p>
    <div style={controls}><label>留出开始 <input type="date" value={holdoutStart || hold} disabled={!!holdoutStart} onChange={e=>setHold(e.target.value)}/></label>
    {!holdoutStart && <label><input type="checkbox" checked={enable} onChange={e=>setEnable(e.target.checked)}/>评估留出期</label>}
    {enable && <label>留出结束 <input type="date" value={until} onChange={e=>setUntil(e.target.value)}/></label>}
    <button className="btn btn-sm" disabled={busy || !(holdoutStart || hold) || (enable && !until)} onClick={()=>run(true)}>运行 20 日动量与突破试点</button></div>
    {(busy || note) && <p role="status">{busy?'计算中…':note}</p>}{dev && <FactorFamilyTable family={dev}/>}
    {held && <details><summary>留出期检验</summary><FactorFamilyTable family={held}/></details>}
  </section>;
}

const tradeReasons:Record<string,string> = {
  t_plus_1_locked:'T+1 锁定不可当日卖出', limit_down:'跌停封死', limit_up:'涨停封死',
  suspended:'停牌', missing_exit_price:'到期缺价', execution_unavailable:'仅复权价不可撮合',
  insufficient_lot_capital:'资金不足一手', missing_next_open:'缺次日开盘价', delisted:'已退市',
};
const percentage = (value:number|null|undefined) => value == null ? '—' : fmt(value)+'%';

function TradableMaturity({basis}:{basis:FrozenMaturity['nextOpenTradableBasis']}) {
  const blocked = basis.trades?.filter(t => t.reason || t.exitBlockedReason) || [];
  return <>
    <div>次开 Top-30 · 账面收益（期末估值） {percentage(basis.markToMarketTop30ReturnPct)}
      {' · '}可执行退出收益 {percentage(basis.executableExitTop30ReturnPct)}</div>
    {basis.executableExitTop30ReturnPct === undefined && basis.top30TradableNetReturnPct != null &&
      <div>旧回执 Top-30 净收益 {percentage(basis.top30TradableNetReturnPct)}</div>}
    <div>全池 Rank IC {fmt(basis.fullPoolRankIc)} · 超额 {percentage(basis.top30ExcessReturnPct)}
      {' · '}买入未成交 {basis.unfillableCount} · 退出阻塞 {fmt(basis.exitBlockedCount)}（T+1 锁定 {fmt(basis.tPlus1LockedCount)}）</div>
    {blocked.length > 0 && <details><summary>查看未成交与退出阻塞原因（{blocked.length}）</summary>
      <ul>{blocked.map(t => {
        const reason = t.exitBlockedReason || t.reason || '';
        return <li key={t.symbol}>{t.symbol} · {t.filled ? '退出阻塞' : '买入未成交'} · {tradeReasons[reason] || reason}</li>;
      })}</ul>
    </details>}
  </>;
}

export function FrozenRankingPanel({spec}:{spec:()=>object}) {
  const [layer,setLayer]=useState<SourceLayer>('live_frozen'),[day,setDay]=useState(''),[h,setH]=useState(5);
  const [batches,setBatches]=useState<FrozenBatch[]>(),[detail,setDetail]=useState<FrozenDetail>();
  const [message,setMessage]=useState(''),[busy,setBusy]=useState(false);
  async function action(fn:()=>Promise<void>) {
    setBusy(true);setMessage('');
    try {await fn();} catch(e){setMessage(String(e));} finally {setBusy(false);}
  }
  const list=async()=>setBatches((await phase2Quant.list(layer)).batches);
  return <section className="cockpit-sheet panel-pad"><h3 className="cockpit-sheet-title">盘后全成分冻结账本</h3><div style={controls}>
    <label>来源 <select value={layer} disabled={busy} onChange={e=>{setLayer(e.target.value as SourceLayer);setDetail(undefined);setBatches(undefined);}}>
      <option value="live_frozen">当日冻结 · live_frozen</option><option value="rebuilt">事后重建 · rebuilt</option></select></label>
    {layer==='rebuilt' && <label>信号日期 <input type="date" value={day} onChange={e=>setDay(e.target.value)}/></label>}
    <button className="btn btn-primary btn-sm" disabled={busy || (layer==='rebuilt'&&!day)} onClick={()=>action(async()=>{
      const {frozenBatch}=await phase2Quant.freeze({...spec(),sourceLayer:layer,signalDate:layer==='rebuilt'?day:undefined});
      await list();setDetail(await phase2Quant.get(frozenBatch));
    })}>{layer==='rebuilt'?'按当前规则重建':'冻结当前规则'}</button>
    <button className="btn btn-sm" disabled={busy} onClick={()=>action(list)}>查看历史批次</button></div>
    {batches && <p>{!batches.length?'该来源暂无批次':<label>选择批次 <select disabled={busy} value={detail?.freezeBatchId || ''}
      onChange={e=>{const b=batches.find(b=>b.freezeBatchId===e.target.value);if(b) void action(async()=>setDetail(await phase2Quant.get(b)));}}>
      <option value="">选择日期与规则</option>{batches.map(b=><option key={b.freezeBatchId} value={b.freezeBatchId}>{b.signalDate} · {b.universeId} · {b.ruleVersion}</option>)}</select></label>}</p>}
    {detail && <><p>{detail.signalDate} · {detail.sourceLayer} · 全池 {detail.totalUniverseCount} · 有价 {detail.validPriceCount} · 已排名 {detail.rankedCount}</p>
      {[...new Set([...detail.anomalies,...(detail.maturityAnomalies || [])].map(a=>a.code))].map(code=><span className="badge badge-amber" key={code}>{anomalyNames[code] || code}</span>)}
      <details><summary>全成分与排除原因</summary><div style={{maxHeight:240,overflow:'auto'}}>{detail.members.map(m=><div key={m.symbol}>{m.fullPoolRank ?? '—'}　{m.symbol}　{m.name}　{m.excludedReasons.join('、')}</div>)}</div></details>
      <div style={controls}><label>持有交易日 <input type="number" min={1} value={h} style={{width:64}} onChange={e=>setH(Number(e.target.value))}/></label>
      <button className="btn btn-sm" disabled={busy||h<1} onClick={()=>action(async()=>{await phase2Quant.backfill(detail,h);setDetail(await phase2Quant.get(detail));})}>到期回填</button></div>
      {detail.maturities.map(m=><div key={m.horizonDays}><strong>{m.horizonDays} 日 · 匹配 {m.actualMatchCount}/{m.expectedMatchCount}（{fmt(m.matchCoverageRatio==null?null:100*m.matchCoverageRatio,1)}%）</strong>
        <div>信号日收盘 · 全池 Rank IC {fmt(m.signalCloseBasis.fullPoolRankIc)} · Top-30 收益 {fmt(m.signalCloseBasis.top30EqualWeightReturnPct)}% · 超额 {fmt(m.signalCloseBasis.top30ExcessReturnPct)}%</div>
        <TradableMaturity basis={m.nextOpenTradableBasis}/></div>)}
    </>}<span role="status">{busy?'处理中…':message}</span></section>;
}
