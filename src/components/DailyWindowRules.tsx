import type { DailyWindowRule } from '../types';

const indices = [
  ['000001.SH', '上证指数'], ['399001.SZ', '深证成指'], ['399006.SZ', '创业板指'],
  ['000688.SH', '科创50'], ['000300.SH', '沪深300'], ['000016.SH', '上证50'], ['899050.BJ', '北证50'],
];

export function DailyWindowRules({ rules, onChange }: {
  rules: DailyWindowRule[];
  onChange: (next: DailyWindowRule[]) => void;
}) {
  function update(index: number, fields: Partial<DailyWindowRule>) {
    onChange(rules.map((rule, i) => i === index ? { ...rule, ...fields } : rule));
  }
  return <div className="field-group">
    <label className="field-label">事前量化观察窗口</label>
    {rules.map((rule, i) => <fieldset key={i} style={{ border: '1px solid var(--border)', padding: 12, minWidth: 0 }}>
      <legend>观察 {i + 1}</legend>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))', gap: 8 }}>
        <label>观察锚<input className="input" value={rule.anchor} onChange={e => update(i, { anchor: e.target.value })} /></label>
        <label>预设出处<input className="input" placeholder="文件、页码或预案条目" value={rule.source} onChange={e => update(i, { source: e.target.value })} /></label>
        <label>起始日期<input className="input" type="date" value={rule.startDate} onChange={e => update(i, { startDate: e.target.value })} /></label>
        <label>截止日期<input className="input" type="date" min={rule.startDate} value={rule.endDate} onChange={e => update(i, { endDate: e.target.value })} /></label>
        <label>指标<select className="select" value={rule.metric} onChange={e => {
          const metric = e.target.value as DailyWindowRule['metric'];
          const unit = metric === 'turnover' ? '亿元' : metric === 'indexClose' ? '点' : '%';
          update(i, {
            metric, unit,
            threshold: unit === rule.unit ? rule.threshold : null,
            scope: metric === 'turnover' ? '沪深两市' : rule.metric === 'turnover' ? indices[0][0] : rule.scope,
          });
        }}>
          <option value="turnover">沪深成交额</option><option value="indexClose">指数收盘点位</option>
          <option value="indexChangePct">指数日涨跌幅</option>
        </select></label>
        {rule.metric !== 'turnover' && <label>指数<select className="select" value={rule.scope} onChange={e => update(i, { scope: e.target.value })}>
          {indices.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select></label>}
        <label>比较符<select className="select" value={rule.operator} onChange={e => update(i, { operator: e.target.value as DailyWindowRule['operator'] })}>
          {['>', '>=', '<', '<='].map(op => <option key={op}>{op}</option>)}
        </select></label>
        <label>阈值（{rule.unit}）<input className="input" type="number" step="any" value={rule.threshold ?? ''}
          onChange={e => update(i, { threshold: Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : null })} /></label>
        <label>至少连续交易日数<input className="input" type="number" min={1} step={1} value={rule.consecutiveDays ?? ''}
          onChange={e => update(i, { consecutiveDays: Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : null })} /></label>
      </div>
      <button className="btn btn-sm" type="button" onClick={() => onChange(rules.filter((_, j) => j !== i))}>移除此窗口</button>
    </fieldset>)}
    <div><button type="button" className="btn btn-sm" onClick={() => onChange([...rules, {
      anchor: '', source: '', startDate: '', endDate: '', metric: 'turnover', scope: '沪深两市',
      unit: '亿元', operator: '>', threshold: null, consecutiveDays: 1,
    }])}>添加量化窗口</button></div>
    <small>开窗前随本次复盘登记。后续复盘的研报预览和入库预览会按交易日列出原窗口结果及缺口。</small>
  </div>;
}
