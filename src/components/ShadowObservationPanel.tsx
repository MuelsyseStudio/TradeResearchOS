import { useEffect, useState, type ReactNode } from 'react';
import { ExternalLink, FlaskConical } from 'lucide-react';
import { api } from '../api';
import type { ShadowAccount, ShadowBooks, ShadowEpisode, ShadowObservation, ShadowObservationResponse, ShadowRecord, ShadowTransition } from '../types/marketShadow';
import { ModuleHelp } from './ModuleHelp';
import '../styles/shadow-observation.css';

const books = [
  { key: 'wait_B_U5', label: '等确认再建仓' },
  { key: 'probe_B_U5', label: '次开先试仓，确认后再加' },
] as const;

const labels: Record<string, string> = {
  guidance: '政策表态', decision: '决策出台', implementation: '落地实施',
  policy_response: '政策响应', nonpolicy_or_unknown_response: '市场响应，直接政策证据待核',
  direct_no_response: '直接政策，市场响应未达标', context_no_response: '背景政策，市场响应未达标',
  direct_response_unknown: '直接政策，市场响应待核', context_response_unknown: '背景政策，市场响应待核',
  direct_policy_and_market_response: '直接政策与市场响应均已核对', market_response_no_verified_direct_event: '缺少已核实的直接政策',
  deduplicated_within_20_sessions: '20 个交易日内重复，沿用原候选', deduplicated: '沿用原候选',
  market_response_threshold_not_met: '市场响应未达门槛', market_response_inputs_unavailable: '市场响应数据缺失',
  policy_watch: '新增政策反转候选', policy_confirm_A: '政策确认 A', policy_confirm_B: '政策确认 B',
  policy_end_A: '政策候选结束（A）', policy_end_B: '政策候选结束（B）',
  awaiting_confirmation: '政策反转候选等待确认', awaiting_exit: '政策候选等待退出额外战术仓', eligible: '政策反转候选已确认',
  no_confirmation_within_5: '5 个交易日内未确认，到期', unconfirmed_t0_plus_5: '5 个交易日内未确认，到期',
  t0_plus_20_close: '第 20 个交易日到期', etf_close_below_event_preclose: 'ETF 收盘跌破事件前收盘，候选失效',
  policy_below_stop: '政策候选跌破失效价', low_below_stop: '低温试仓跌破失效价',
  policy_probe: '政策首笔试仓', policy_confirm: '政策确认 B 后补仓',
  low_watch: '低温观察', low_probe: '低温试仓', low_add: '低温加仓', low_stop: '低温失效，退出对应额外战术仓',
  high_watch: '高温观察', high_reduce: '减半额外战术仓', high_clear: '退出剩余额外战术仓',
  high_buyback: '买回已减额外战术仓', high_buyback_restore: '买回已减额外战术仓',
  low_blocked: '低温信号受阻', high_blocked: '高温信号受阻', reset: '观察重新起算', none: '收盘观察',
  low_watch_end: '低温观察结束', high_watch_end: '高温观察结束',
  buy: '买入额外战术仓', sell: '卖出额外战术仓', transfer_to_base: '转入基准仓', absorb: '转入基准仓',
  base_increase: '基准参考上调', base_gate_or_risk_inputs: '基准许可或风险输入未满足', missing_policy_stop: '缺少政策候选失效价',
  hard_risk_gate: '硬风控拦截', exit_or_reduction: '优先处理退出或减仓',
  opening_hard_cap: '开盘硬上限', opening_hard_cap_if_needed: '必要时按开盘硬上限裁剪',
  unfilled_exit_or_reduction: '先前退出或减仓尚未完成', shared_risk_consumed_at_open: '开盘时共享风险预算已耗尽',
  no_capacity_or_risk_budget: '可用仓位或风险预算不足', missing_price_or_risk_inputs: '价格或风险输入缺失',
  signal_close_at_or_below_stop: '信号日收盘已触及失效价', buy_open_blocked_or_missing: '开盘买入被挡或开盘价缺失',
  open_cash_or_cap_exhausted: '开盘可用资金或仓位上限已耗尽', policy_then_low_then_restoration: '依次处理政策、低温、买回',
  exit_or_defense_before_buy: '退出或防御指令优先于买入', buy_blocked: '模拟买入受阻', sell_blocked: '模拟卖出受阻',
  buy_cancelled: '待买已取消', buy_not_queued: '买入未入队', defense_no_overlay: '无额外战术仓可减',
  conflict: '同日指令裁剪', exit_trigger: '额外战术仓触发退出',
  checked: '政策来源已核对', partial: '政策来源仅部分核对', unavailable: '政策来源待补',
};

const label = (value?: string) => value ? labels[value] || value : '未登记';
const parts = (value?: string) => (value || '').split('|').map(s => s.trim()).filter(Boolean);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const number = (v: unknown, digits = 2) => finite(v) ? v.toFixed(digits) : '—';
const percent = (v: unknown) => finite(v) ? v.toFixed(2) + '%' : '—';
const points = (v: unknown) => finite(v) ? Number(v.toFixed(4)) + ' 个净值百分点' : '额度未登记';
const flags = (v: unknown) => v === true ? '已确认' : v === false ? '未确认' : '待核';

function sourceLink(raw: string) {
  try {
    const u = new URL(raw);
    return ['https:', 'http:'].includes(u.protocol) ? u : null;
  } catch { return null; }
}

function activePolicies(accounts: ShadowBooks) {
  const rows = new Map<string, { episode: ShadowEpisode; accounts: string[] }>();
  for (const book of books) {
    for (const episode of accounts[book.key]?.active_episodes || []) {
      if (episode.source !== 'policy') continue;
      const key = [episode.episode_id, episode.phase, episode.confirmation_observed].join('|');
      const row = rows.get(key);
      if (row) row.accounts.push(book.label);
      else rows.set(key, { episode, accounts: [book.label] });
    }
  }
  return [...rows.values()];
}

function transitionText(item: ShadowTransition) {
  return [label(item.kind), item.episode, item.reason && label(item.reason)].filter(Boolean).join(' · ');
}

function PolicyView({ data }: { data: ShadowObservation }) {
  const active = activePolicies(data.combined);
  return <div className="shadow-pane">
    <h3>政策反转候选</h3>
    {data.policy_scan_status && <p className="shadow-meta">{label(data.policy_scan_status)}</p>}
    {!data.policy_at_close.length && <p>当日无新增政策记录</p>}
    {data.policy_at_close.map((event, i) => {
      // The producer sorts titles and URLs independently. Keep their lists independent.
      const urls = parts(event.source_urls).map(sourceLink).filter(url => url !== null);
      return <div className="shadow-event" key={i}>
        <strong>{parts(event.titles).join(' / ') || label(event.kind)}</strong>
        <p className="shadow-meta">{[label(event.kind), ...parts(event.evidence_stages).map(label)].join(' · ')}
          {urls.map(url => <a key={url.href} href={url.href} target="_blank" rel="noopener noreferrer" title={url.href}>原文 · {url.hostname} <ExternalLink size={11} aria-hidden="true" /></a>)}
        </p>
        <p>前一日温度 <b>{number(event.prior_t)}</b> · 指数涨幅 <b>{percent(event.index_return_pct)}</b> · 红盘率 <b>{percent(event.advance_pct)}</b></p>
        {event.reason && <p className="shadow-meta">{label(event.reason)}</p>}
      </div>;
    })}
    {data.policy_transitions.map((item, i) => <p key={i} className="shadow-meta">{transitionText(item)}</p>)}
    {active.map(({ episode, accounts }) => <p key={episode.episode_id + episode.phase + episode.confirmation_observed}>
      <strong>{label(episode.phase)}</strong> · {episode.origin} · {accounts.length === 2 ? '两套账' : accounts[0]}
      {episode.confirmation_observed && <> · 确认日 {episode.confirmation_observed}</>}
    </p>)}
    {active.some(x => x.episode.phase === 'awaiting_confirmation') && <p className="shadow-meta">等待确认 B：候选后 5 个交易日内，连续两日指数收盘守住事件涨幅中点，且冻结池外广度不低于候选日。</p>}
    {Boolean(data.late_policy_ids?.length) && <p>迟到政策记录 · {data.late_policy_ids!.join('、')}</p>}
  </div>;
}

function TemperatureView({ data }: { data: ShadowObservation }) {
  const entries = data.temperature_at_close;
  const current = entries.at(-1);
  return <div className="shadow-pane">
    <h3>连续高低温提醒</h3>
    {current ? <>
      <p><strong>{current.low_watched ? '低温观察中' : '低温'}</strong> · 连续 {number(current.low_run, 0)} 个交易日
        <span className="shadow-divider">/</span><strong>{current.high_watched ? '高温观察中' : '高温'}</strong> · 连续 {number(current.high_run, 0)} 个交易日</p>
      <p>升温确认 <b>{current.source_valid ? flags(current.warm) : '待核'}</b> · 降温确认 <b>{current.source_valid ? flags(current.cool) : '待核'}</b></p>
      {entries.map((s, i) => <p key={i}>{label(s.kind)} · {s.reason || '原因未登记'}</p>)}
      {data.transitions?.filter(s => s.kind === 'low_watch_end' || s.kind === 'high_watch_end').map((s, i) => <p key={i}>{transitionText(s)}</p>)}
    </> : <p>当日温度观察字段缺失</p>}
  </div>;
}

function registerNotes(data: ShadowObservation) {
  const notes: string[] = [];
  const continuity = data.continuity;
  if (continuity?.unregistered_closes?.length) notes.push('漏登交易日 ' + continuity.unregistered_closes.join('、'));
  if (continuity?.old_exposure === 'unresolved') notes.push('前段持仓未决，新观察段起于 ' + continuity.segment_start);
  for (const interruption of data.interrupted_policy || []) notes.push('政策候选 ' + interruption.anchor + ' 因漏登中断 · ' + interruption.strict_missing_closes.join('、'));
  for (const item of data.transitions || []) {
    if (item.suppressed_by) notes.push(label(item.kind) + ' · ' + label(item.suppressed_by));
    if (item.kind === 'forward_gap_new_segment' && item.reason) notes.push(item.reason);
  }
  return [...new Set(notes)];
}

function lines(values: string[] | undefined, empty: string) {
  if (!values) return '未登记';
  if (!values.length) return <span className="shadow-meta">{empty}</span>;
  return <ul className="shadow-lines">{values.map((v, i) => <li key={i}>{v}</li>)}</ul>;
}

function diagnostics(account: ShadowAccount) {
  const notes: string[] = [];
  if (account.base_valid === false) notes.push('正式基准输入缺失');
  if (account.base_allow_add === false) notes.push('登记时基准禁止新增');
  for (const entry of account.day_records || []) {
    if (['buy_blocked', 'sell_blocked', 'buy_cancelled', 'buy_not_queued', 'defense_no_overlay', 'conflict', 'exit_trigger'].includes(entry.action)) {
      notes.push([label(entry.action), entry.reason && label(entry.reason), entry.signal && label(entry.signal), entry.sources,
        entry.missing_price && '缺开盘价格', entry.missing_limit_evidence && '缺实际价格带证据',
        entry.limit_evidence && '价格带证据 ' + entry.limit_evidence, entry.episode_id].filter(Boolean).join(' · '));
    }
    if (finite(entry.cash_or_cap_gap_pp) && entry.cash_or_cap_gap_pp > 0) notes.push('资金或上限裁剪 · ' + points(entry.cash_or_cap_gap_pp));
  }
  return notes;
}

function fillLine(fill: ShadowRecord) {
  return [label(fill.action), fill.reason && label(fill.reason), points(fill.notional_pp), finite(fill.price) && '模拟价 ' + number(fill.price, 4)].filter(Boolean).join(' · ');
}

function AccountTable({ accounts, ticker }: { accounts: ShadowBooks; ticker: string }) {
  function row(title: string, render: (a: ShadowAccount) => ReactNode) {
    return <tr><th scope="row">{title}</th>{books.map(b => <td key={b.key}>{accounts[b.key] ? render(accounts[b.key]!) : '该账未登记'}</td>)}</tr>;
  }
  return <table className="shadow-table" aria-label={ticker + ' 两套影子仓位'}>
    <thead><tr><th scope="col">账户项目</th>{books.map(b => <th scope="col" key={b.key}>{b.label}</th>)}</tr></thead>
    <tbody>
      {row('正式基准参考', a => percent(a.base_target_pct))}
      {row('已持影子额外仓', a => <b>{percent(a.overlay_pct)}</b>)}
      {row('下一开盘待执行单', a => lines(a.pending_orders?.filter(o => o.direction !== 'transfer_to_base').map(o => [label(o.direction), label(o.reason), points(o.planned_pp)].join(' · ')), '无待买卖单'))}
      {row('当日模拟成交', a => lines(a.day_fills?.filter(f => f.action !== 'absorb').map(fillLine), '无模拟成交'))}
      {row('转入基准仓', a => lines(a.pending_orders && a.day_fills ? [
        ...a.pending_orders.filter(o => o.direction === 'transfer_to_base').map(o => '下一开盘待转入 · ' + points(o.planned_pp)),
        ...a.day_fills.filter(f => f.action === 'absorb').map(f => '当日已转入 · ' + points(f.notional_pp)),
      ] : undefined, '无转入'))}
      {row('剩余风险预算', a => points(a.risk_remaining_pp))}
      {books.some(b => accounts[b.key] && diagnostics(accounts[b.key]!).length > 0) && row('登记中的约束与处置', a => lines(diagnostics(a), '无'))}
    </tbody>
  </table>;
}

function Observation({ result }: { result: Exclude<ShadowObservationResponse, { source: 'missing' | 'empty' }> }) {
  const data = result.observation;
  const main = data.combined.wait_B_U5 ?? data.combined.probe_B_U5;
  const notes = registerNotes(data);
  const provenance = result.source === 'weekend_plan' ? '11 月 27 日收盘预案，11 月 29 日冻结'
    : result.track === 'prospective' ? '真实前瞻登记'
      : result.track === 'reconstructed' ? '事后重建' : '登记属性待核';
  return <>
    <div className="shadow-provenance">
      <strong>{provenance}</strong>
      <span>数据日期 <time>{result.day}</time></span>
      {result.source === 'capture' ? <span>登记时间 <time>{result.recorded_at}</time></span> : <span>当前真实登记 0 条</span>}
    </div>
    <dl className="shadow-readings">
      <div><dt>收盘温度 T</dt><dd>{number(data.market.T)}</dd></div>
      <div><dt>正式基准参考</dt><dd>{percent(main?.base_target_pct)}</dd></div>
      <div><dt>硬上限</dt><dd>{percent(main?.hard_cap_pct)}</dd></div>
    </dl>
    <div className="shadow-signals"><PolicyView data={data} /><TemperatureView data={data} /></div>
    {notes.length > 0 && <div className="shadow-notes"><strong>登记提示</strong>{lines(notes, '')}</div>}
    <div className="shadow-accounts">
      <h3>两套影子仓位 <span>沪深 300 ETF · 510300</span></h3>
      <p className="shadow-meta">两账平行对照，各自采用确认 B，额外仓位上限均为 5 个净值百分点。待单按组合账的裁剪结果列示。</p>
      <AccountTable ticker="510300" accounts={data.combined} />
      <details className="shadow-comparison"><summary>中证 500 ETF · 510500 对照账</summary>
        {data['510500_current'] && data.comparison_510500 ? <AccountTable ticker="510500" accounts={data.comparison_510500} /> : <p>该日缺少 510500 可用对照记录。</p>}
      </details>
    </div>
  </>;
}

export function ShadowObservationPanel({ replayDay = null }: { replayDay?: string | null }) {
  const [selected, setSelected] = useState('');
  const [revision, setRevision] = useState(0);
  const date = replayDay || selected || null;
  const [state, setState] = useState<{ date: string | null; revision: number; result?: ShadowObservationResponse; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    api.getMarketShadowObservation(date, controller.signal)
      .then(result => { if (!controller.signal.aborted) setState({ date, revision, result }); })
      .catch((err: Error) => { if (!controller.signal.aborted) setState({ date, revision, error: err.message }); });
    return () => controller.abort();
  }, [date, revision]);
  const current = state?.date === date && state.revision === revision ? state : undefined;
  const result = current?.result;
  return <section className="cockpit-sheet mt-section shadow-observation" aria-label="影子盘观察">
    <header className="cockpit-sheet-head shadow-heading">
      <div className="cockpit-sheet-title-group"><h2 className="cockpit-sheet-title"><FlaskConical size={15} />影子盘观察</h2><ModuleHelp topic="shadowObservation" /></div>
      {replayDay ? <span className="shadow-meta">回溯交易日 {replayDay}</span> : <div className="shadow-controls">
        <label>查历史 <input aria-label="影子盘登记日期" type="date" value={selected} onChange={e => setSelected(e.target.value)} /></label>
        <button type="button" className="cockpit-util-btn" onClick={() => { setSelected(''); setRevision(r => r + 1); }}>读取最新登记</button>
      </div>}
    </header>
    {current?.error ? <p className="shadow-empty" role="alert">{current.error} <button type="button" className="cockpit-util-btn" onClick={() => setRevision(r => r + 1)}>重试读取</button></p>
      : !result ? <p className="shadow-empty" role="status">正在读取{date || '最新'}收盘登记…</p>
      : result.source === 'empty' ? <p className="shadow-empty" role="status">{result.message || '暂无影子盘记录'}</p>
      : result.source === 'missing' ? <p className="shadow-empty" role="status"><time>{result.day}</time> · 当日未登记</p>
      : <Observation result={result} />}
  </section>;
}
