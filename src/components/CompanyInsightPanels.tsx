import React, { useEffect, useMemo, useState } from 'react';

type Nullable = number | null;

export interface FinancialHighlight {
  id: string;
  title: string;
  status: 'watch' | 'info' | 'ok' | 'missing';
  summary: string;
  formula: string;
  period: string | null;
  series: { year: number; value: number }[];
  unit: string | null;
  cards: string[];
  note: string | null;
  table: {
    year: number;
    netMarginPct: number;
    assetTurnover: number;
    equityMultiplier: number;
    roeCalcPct: number;
    roeReportedPct: Nullable;
  }[] | null;
}

export interface BalanceSheetRow {
  fiscal_year: number;
  currency: string;
  unit_scale: number;
  balance_source_ref?: string | null;
  total_assets?: Nullable;
}

interface ValuationWindow {
  years: number;
  start: string;
  end: string;
  count: number;
  coveredYears: number;
  short: boolean;
  percentile: Nullable;
  min: number;
  p20: number;
  median: number;
  p80: number;
  max: number;
}

interface ValuationMetric {
  metric: 'pe_ttm' | 'pb_mrq' | 'ps_ttm';
  label: string;
  role: 'primary' | 'secondary' | 'not_applicable';
  note: string;
  cards: string[];
  current: Nullable;
  windows: ValuationWindow[];
}

interface ValuationPayload {
  ok: true;
  symbol: string;
  unavailableReason: string | null;
  warnings: string[];
  stale?: boolean;
  refreshError?: string;
  bands: {
    category: string;
    categoryLabel: string;
    industry: string | null;
    classificationSource: string;
    asOf: string;
    sourceName: string | null;
    observations: number;
    metrics: ValuationMetric[];
    series: ({ date: string } & Record<'pe_ttm' | 'pb_mrq' | 'ps_ttm', Nullable>)[];
  } | null;
}

const styles = `
.ci-summary { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 6px 0 2px; }
.ci-list { list-style: none; margin: 8px 0 0; padding: 0; border-top: 1px solid var(--border); }
.ci-item { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 4px 12px; padding: 8px 0; border-bottom: 1px solid var(--border); }
.ci-item p { margin: 0; overflow-wrap: anywhere; }
.ci-item details { margin-top: 2px !important; }
.ci-item summary { min-height: 24px !important; padding-top: 0 !important; font-size: 12px; }
.ci-badge { align-self: start; justify-self: start; padding: 1px 7px; border-radius: 4px; font-size: 12px; font-weight: 700; white-space: nowrap; border: 1px solid var(--border); }
.ci-badge[data-status=watch] { color: var(--crimson); border-color: color-mix(in srgb, var(--crimson) 45%, var(--border)); background: color-mix(in srgb, var(--crimson) 8%, transparent); }
.ci-badge[data-status=ok] { color: var(--emerald); border-color: color-mix(in srgb, var(--emerald) 45%, var(--border)); }
.ci-badge[data-status=info] { color: var(--navy); }
.ci-badge[data-status=missing] { color: var(--text-muted); }
.ci-title { font-weight: 700; margin-right: 8px; }
.ci-chips { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-left: 6px; vertical-align: baseline; }
.ci-chip { border: 1px solid var(--border); background: transparent; color: var(--navy); border-radius: 4px; padding: 0 6px; font: inherit; font-size: 11.5px; cursor: pointer; min-height: 20px; }
.ci-chip:hover { background: var(--bg-hover); }
.ci-series { font-variant-numeric: tabular-nums; color: var(--text-secondary); }
.ci-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 0 18px; border-top: 1px solid var(--border); margin-top: 8px; }
.ci-metric { padding: 8px 0; border-bottom: 1px solid var(--border); min-width: 0; }
.ci-metric[data-role=not_applicable] { color: var(--text-muted); }
.ci-metric-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ci-value { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
.ci-pct { font-variant-numeric: tabular-nums; }
.ci-bar { position: relative; height: 8px; margin: 6px 0 2px; background: linear-gradient(90deg, color-mix(in srgb, var(--emerald) 30%, transparent), var(--bg-soft) 50%, color-mix(in srgb, var(--crimson) 30%, transparent)); }
.ci-bar span { position: absolute; top: -3px; width: 3px; height: 14px; background: var(--text); translate: -50% 0; }
.ci-chart { width: 100%; height: 150px; display: block; background: var(--bg); border-top: 1px solid var(--border); }
.ci-chart-wrap { position: relative; margin-top: 6px; }
.ci-guide { position: absolute; right: 6px; translate: 0 -100%; font-size: 11px; line-height: 1.2; padding: 0 3px; background: color-mix(in srgb, var(--bg) 85%, transparent); pointer-events: none; font-variant-numeric: tabular-nums; }
.ci-axis { display: flex; justify-content: space-between; font-variant-numeric: tabular-nums; }
.ci-chip[data-kind=conflict] { color: var(--amber); }
.ci-tabs { display: inline-flex; gap: 2px; }
.ci-dupont { margin-top: 6px; }
@media (max-width: 640px) { .ci-item { grid-template-columns: minmax(0, 1fr); } }
`;

const statusLabels: Record<FinancialHighlight['status'], string> = {
  watch: '需要复核', info: '参考', ok: '正常', missing: '缺数',
};
const statusOrder: Record<FinancialHighlight['status'], number> = { watch: 0, info: 1, ok: 2, missing: 3 };
const roleLabels: Record<ValuationMetric['role'], string> = { primary: '默认', secondary: '参考', not_applicable: '不适用' };
const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const fmt = (value: Nullable | undefined, suffix = '') =>
  value == null || !Number.isFinite(value) ? '—' : decimal.format(value) + suffix;

function openCard(card: string) {
  const [prefix, raw] = card.split(':');
  if (!raw) return;
  const detail = prefix === 'CF' ? { kind: 'conflict', id: String(Number(raw)) } : { kind: 'methodology', id: raw };
  window.dispatchEvent(new CustomEvent('srw:open-entity', { detail }));
}

function CardChips({ cards }: { cards: string[] }) {
  if (!cards.length) return null;
  return (
    <span className="ci-chips">
      {cards.map((card) => (
        <button key={card} type="button" className="ci-chip" data-kind={card.startsWith('CF:') ? 'conflict' : 'card'}
          onClick={() => openCard(card)} title="打开对应卡片">
          {card.startsWith('CF:') ? '冲突 ' + Number(card.slice(3)) : '卡片 ' + card.slice(2)}
        </button>
      ))}
    </span>
  );
}

const balanceFields: [string, string][] = [
  ['accounts_receivable', '应收账款'], ['notes_receivable', '应收票据'], ['inventory', '存货'],
  ['contract_liab', '合同负债'], ['advance_receipts', '预收款项'], ['monetary_funds', '货币资金'],
  ['short_loan', '短期借款'], ['noncurrent_liab_1y', '一年内到期非流动负债'], ['long_loan', '长期借款'],
  ['bonds_payable', '应付债券'], ['current_assets', '流动资产'], ['current_liab', '流动负债'],
  ['total_assets', '总资产'], ['total_liab', '总负债'], ['parent_equity', '归母权益'], ['operating_cost', '营业成本'],
  ['sale_expense', '销售费用'], ['manage_expense', '管理费用'], ['finance_expense', '财务费用'],
];

function BalanceTable({ annual }: { annual: BalanceSheetRow[] }) {
  const rows = annual.filter((row) => typeof row.total_assets === 'number').slice(-6);
  if (!rows.length) return null;
  const currency = rows.at(-1)!.currency;
  return (
    <details>
      <summary>展开资产负债表与费用科目（年报，亿 {currency}）</summary>
      <div className="cr-scroll">
        <table className="cr-table">
          <thead>
            <tr><th>科目</th>{rows.map((row) => <th key={row.fiscal_year}>FY{row.fiscal_year}</th>)}</tr>
          </thead>
          <tbody>
            {balanceFields.map(([field, label]) => (
              <tr key={field}>
                <td>{label}</td>
                {rows.map((row) => {
                  const value = (row as unknown as Record<string, unknown>)[field];
                  return <td key={row.fiscal_year}>{typeof value === 'number' ? fmt(value * (row.unit_scale || 1) / 1e8) : '—'}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="cr-meta">来源：{[...new Set(rows.map((row) => String(row.balance_source_ref || '').split(' ')[0]).filter(Boolean))].join('、') || '东方财富 F10'}。未扣除受限资金，金融企业只有汇总科目。</p>
    </details>
  );
}

export function FinancialHighlights({
  highlights,
  annual,
  onRefresh,
  refreshing,
}: {
  highlights: FinancialHighlight[] | undefined;
  annual: BalanceSheetRow[];
  onRefresh: () => void;
  refreshing: boolean;
}) {
  if (!highlights?.length) return null;
  const ordered = [...highlights].sort((a, b) => statusOrder[a.status] - statusOrder[b.status]);
  const watch = highlights.filter((item) => item.status === 'watch').length;
  const needsRefresh = highlights.some((item) => item.id === 'balance_sheet' && item.summary.includes('刷新财务'));
  return (
    <section className="cr-section" aria-labelledby="ci-highlights">
      <style>{styles}</style>
      <div className="cr-section-head">
        <h3 id="ci-highlights">财报看点</h3>
        <span className="cr-meta">按已披露年报复算，只标出需要复核的地方，不打分</span>
      </div>
      <div className="ci-summary cr-meta" role="status">
        <span><strong>{watch}</strong> 项需要复核</span>
        <span>共 {highlights.length} 项</span>
        {needsRefresh && (
          <button className="btn btn-sm" type="button" disabled={refreshing} onClick={onRefresh}>
            {refreshing ? '读取财务中…' : '刷新财务，补齐资产负债表'}
          </button>
        )}
      </div>
      <ul className="ci-list">
        {ordered.map((item) => (
          <li className="ci-item" key={item.id}>
            <span className="ci-badge" data-status={item.status}>{statusLabels[item.status]}</span>
            <div>
              <p>
                <span className="ci-title">{item.title}</span>
                {item.summary}
                <CardChips cards={item.cards} />
              </p>
              <details>
                <summary>公式与口径{item.period ? ' · ' + item.period : ''}</summary>
                <p className="cr-meta">{item.formula}</p>
                {item.note && <p className="cr-meta">{item.note}</p>}
                {!!item.series.length && (
                  <p className="cr-meta ci-series">
                    {item.series.map((point) => `FY${point.year} ${fmt(point.value)}${item.unit && !item.unit.startsWith('亿') ? (item.unit === 'x' ? '' : item.unit) : ''}`).join(' · ')}
                    {item.unit?.startsWith('亿') ? `（${item.unit}）` : item.unit === 'x' ? '（倍）' : ''}
                  </p>
                )}
                {!!item.table?.length && (
                  <div className="cr-scroll ci-dupont">
                    <table className="cr-table">
                      <thead>
                        <tr><th>财年</th><th>净利率 (%)</th><th>总资产周转率</th><th>权益乘数</th><th>拆解 ROE (%)</th><th>报告 ROE (%)</th></tr>
                      </thead>
                      <tbody>
                        {item.table.map((row) => (
                          <tr key={row.year}>
                            <td>FY{row.year}</td><td>{fmt(row.netMarginPct)}</td><td>{fmt(row.assetTurnover)}</td>
                            <td>{fmt(row.equityMultiplier)}</td><td>{fmt(row.roeCalcPct)}</td><td>{fmt(row.roeReportedPct)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </details>
            </div>
          </li>
        ))}
      </ul>
      <BalanceTable annual={annual} />
    </section>
  );
}

const valuationReasons: Record<string, string> = {
  market_unsupported: '估值分位暂只覆盖沪深 A 股（BaoStock 日频估值），港股、美股和北交所暂不提供。',
  valuation_unavailable: '暂未取到估值序列，可稍后重试。',
};

function ValuationChart({ series, metric }: { series: NonNullable<ValuationPayload['bands']>['series']; metric: ValuationMetric }) {
  const range = metric.windows.at(-1);
  const points = series.map((row, index) => ({ index, value: row[metric.metric] }));
  const values = points.map((point) => point.value).filter((value): value is number => value != null);
  if (values.length < 2 || !range) return null;
  // Clip extreme early readings so the current band stays legible; the caption states the clipped maximum.
  const top = Math.max(range.p80 * 1.6, metric.current || 0, range.median * 1.2);
  const bottom = Math.max(0, Math.min(range.min, metric.current || range.min) * 0.9);
  const peak = Math.max(range.max, ...values);
  const clipped = peak > top;
  const x = (index: number) => (index / Math.max(1, series.length - 1)) * 600;
  const share = (value: number) => (Math.min(value, top) - bottom) / Math.max(1e-9, top - bottom);
  const y = (value: number) => 130 - share(value) * 120;
  const segments: string[] = [];
  let current: string[] = [];
  points.forEach((point) => {
    if (point.value == null) {
      if (current.length > 1) segments.push(current.join(' '));
      current = [];
      return;
    }
    current.push(`${x(point.index).toFixed(1)},${y(point.value).toFixed(1)}`);
  });
  if (current.length > 1) segments.push(current.join(' '));
  const guides: [number, string, string][] = [
    [range.p80, '80%', 'var(--crimson)'], [range.median, '中位', 'var(--text)'], [range.p20, '20%', 'var(--emerald)'],
  ];
  return (
    <>
      <div className="ci-chart-wrap">
        <svg className="ci-chart" viewBox="0 0 600 140" preserveAspectRatio="none" role="img"
          aria-label={`${metric.label} 近 ${range.years} 年走势与 20%、50%、80% 分位线`}>
          {clipped && <rect x="0" y="0" width="600" height="10" fill="var(--bg-soft)" />}
          {guides.map(([value, label, color]) => (
            <line key={label} x1="0" x2="600" y1={y(value)} y2={y(value)} stroke={color} strokeDasharray="4 3" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          ))}
          {segments.map((segment, index) => (
            <polyline key={index} points={segment} fill="none" stroke="var(--navy)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
        {guides.map(([value, label, color]) => (
          <span key={label} className="ci-guide" style={{ top: (y(value) / 140) * 100 + '%', color }}>{label} {fmt(value)}</span>
        ))}
      </div>
      <div className="ci-axis cr-meta"><span>{series[0].date}</span><span>{series.at(-1)!.date}</span></div>
      {clipped && <p className="cr-meta">图中上限为 {fmt(top)}，超出部分贴顶显示（窗口最高 {fmt(peak)}）；精确极值见上方区间。</p>}
    </>
  );
}

export function ValuationBands({ query }: { query: string }) {
  const [data, setData] = useState<ValuationPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<ValuationMetric['metric'] | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ query });
    if (retry) params.set('refresh', 'true');
    fetch('/api/company/valuation?' + params, { headers: { 'X-SRW-Client': 'workbench' }, signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || payload?.ok !== true) throw new Error(payload?.error || '估值接口暂不可用 (' + response.status + ')');
        setData(payload as ValuationPayload);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '请求失败，请重试。');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query, retry]);

  const bands = data?.bands || null;
  const applicable = useMemo(() => bands?.metrics.filter((metric) => metric.role !== 'not_applicable' && metric.windows.length) || [], [bands]);
  const chartMetric = applicable.find((metric) => metric.metric === selected) || applicable.find((metric) => metric.role === 'primary') || applicable[0];

  return (
    <section className="cr-section" aria-labelledby="ci-valuation">
      <style>{styles}</style>
      <div className="cr-section-head">
        <h3 id="ci-valuation">估值分位</h3>
        <span className="cr-meta" style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {bands && <span>截至 {bands.asOf} · {bands.observations} 个交易日</span>}
          <button className="btn btn-sm" type="button" disabled={loading} onClick={() => setRetry((value) => value + 1)}>
            {loading ? '读取估值中…' : '刷新估值'}
          </button>
        </span>
      </div>
      {error && <p className="cr-notice cr-error" role="alert">{error}</p>}
      {data?.stale && <p className="cr-notice">正在使用本地缓存{data.refreshError ? ' · ' + data.refreshError : ''}</p>}
      {data?.unavailableReason && <p className="cr-notice">{valuationReasons[data.unavailableReason] || data.unavailableReason}</p>}
      {loading && !data && <p className="cr-meta" role="status">正在读取近 10 年 PE、PB、PS…</p>}
      {bands && (
        <>
          <p className="cr-meta">
            按 <strong>{bands.categoryLabel}</strong> 选择默认指标 · 行业 {bands.industry || '未取到'}（{bands.classificationSource}）
          </p>
          <div className="ci-metrics">
            {bands.metrics.map((metric) => {
              const ten = metric.windows.find((item) => item.years === 10);
              const five = metric.windows.find((item) => item.years === 5);
              const percentile = ten?.percentile ?? five?.percentile ?? null;
              return (
                <div className="ci-metric" data-role={metric.role} key={metric.metric}>
                  <div className="ci-metric-head">
                    <span><strong>{metric.label}</strong> <span className="cr-meta">· {roleLabels[metric.role]}</span></span>
                    <span className="ci-value">{fmt(metric.current, '×')}</span>
                  </div>
                  {metric.role !== 'not_applicable' && percentile != null && (
                    <div className="ci-bar" aria-hidden="true"><span style={{ left: percentile + '%' }} /></div>
                  )}
                  {metric.windows.map((item) => (
                    <p className="cr-meta ci-pct" key={item.years}>
                      近 {item.years} 年分位 <strong>{fmt(item.percentile, '%')}</strong>
                      {item.short ? `（仅覆盖 ${item.coveredYears} 年）` : ''} · 区间 {fmt(item.min)}–{fmt(item.median)}–{fmt(item.max)}
                    </p>
                  ))}
                  <p className="cr-meta">{metric.note}<CardChips cards={metric.cards} /></p>
                </div>
              );
            })}
          </div>
          {chartMetric && (
            <>
              <div className="cr-plot-header">
                <span className="cr-meta">{chartMetric.label} 近 {chartMetric.windows.at(-1)?.coveredYears} 年走势（虚线为该窗口 20%、50%、80% 分位）</span>
                <span className="ci-tabs" role="tablist" aria-label="估值指标切换">
                  {applicable.map((metric) => (
                    <button key={metric.metric} type="button" role="tab" aria-selected={metric.metric === chartMetric.metric}
                      className={`btn btn-sm ${metric.metric === chartMetric.metric ? 'btn-primary' : ''}`}
                      style={{ padding: '1px 8px', fontSize: 12 }} onClick={() => setSelected(metric.metric)}>
                      {metric.label.split('（')[0]}
                    </button>
                  ))}
                </span>
              </div>
              <ValuationChart series={bands.series} metric={chartMetric} />
            </>
          )}
          <p className="cr-meta">
            来源：{bands.sourceName || 'BaoStock'}。色条标记取近 10 年分位（不足时取 5 年），左绿右红。PE 为滚动 12 个月、PB 为最新报告期；PE 为负的交易日不计入分位，分位只说明当前在自身历史中的位置，不代表合理估值。
          </p>
        </>
      )}
    </section>
  );
}
