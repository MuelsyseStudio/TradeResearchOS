import React, { useEffect, useRef, useState } from 'react';
import { useReplay } from '../contexts/ReplayContext';
import type { CompanyLocalIntelResponse } from '../types/phase3-intel';
import { api } from '../api';
import { PeerComparisonPanel } from './PeerComparisonPanel';
import { ModuleHelp } from './ModuleHelp';
import { FinancialHighlights, ValuationBands, type FinancialHighlight } from './CompanyInsightPanels';

type Nullable = number | null;
export interface CompanyAnnualRow {
  fiscal_year: number;
  fiscal_year_end: string;
  currency: string;
  unit_scale: number;
  accounting_basis: string | null;
  restated_flag: boolean | null;
  report_version: string;
  source_name: string;
  source_ref: string;
  revenue: Nullable;
  net_profit_parent: Nullable;
  net_profit_deduct: Nullable;
  ocf: Nullable;
  capex: Nullable;
  fcf: Nullable;
  gross_margin_pct: Nullable;
  net_margin_pct: Nullable;
  roe_pct: Nullable;
  rd_expense: Nullable;
  rd_intensity_pct: Nullable;
  debt_ratio_pct: Nullable;
  eps_basic: Nullable;
  total_assets?: Nullable;
  balance_source_ref?: string | null;
}

interface Segment {
  fiscal_year: number;
  segment_name: string;
  segment_name_zh: string | null;
  revenue: Nullable;
  revenue_share_pct: Nullable;
  gross_margin_pct: Nullable;
  yoy_pct: Nullable;
  currency: string;
  change_event: 'rename' | 'split' | 'merge' | null;
  change_note: string | null;
  industry_metric_json: Partial<Record<'rd_intensity_pct' | 'datacenter_revenue' | 'wafer_capacity' | 'utilization_pct', number>> | null;
  source_name: string;
  source_ref: string;
}

interface Report {
  fiscal_year: number;
  report_title: string;
  report_version: string;
  source_url: string | null;
  availableLocally: boolean;
}

interface Excerpt {
  sentence: string;
  page: number | null;
  anchor: string | null;
  sourceUrl: string | null;
  reportTitle: string;
  localReportVersion?: string;
  fiscalYear?: number;
}

interface Keyword {
  term: string;
  term_zh: string;
  count_current: number;
  count_prev: number;
  per_10k_current: number;
  per_10k_prev: number;
  delta_per_10k: number;
  trend: 'heating' | 'cooling' | 'steady';
  excerpts_json: { current: Excerpt[]; previous: Excerpt[] };
}

export type JudgmentDimension = 'industry' | 'technical' | 'theme' | 'leader';

export interface CompanyQuarterlyRow {
  report_date: string;
  notice_date: string;
  period_type: 'Q1' | 'H1' | '9M' | 'Q2' | 'Q3' | 'Q4' | string;
  currency: string;
  revenue: Nullable;
  revenue_yoy_pct: Nullable;
  net_profit_parent: Nullable;
  net_profit_yoy_pct: Nullable;
  net_profit_deduct: Nullable;
  ocf: Nullable;
  gross_margin_pct: Nullable;
  net_margin_pct: Nullable;
  roe_pct: Nullable;
  debt_ratio_pct: Nullable;
  rd_expense: Nullable;
  eps_basic: Nullable;
  source_name: string;
  source_ref: string;
}

export interface CompanyAnnualResearch {
  ok: true;
  symbol: string;
  name: string;
  annual: CompanyAnnualRow[];
  quarterly?: CompanyQuarterlyRow[];
  segments: Segment[];
  reports: Report[];
  coverage: { coveredYears: number[]; missingYears: number[]; segmentYears: number[]; reportYears: number[] };
  coverageNote: string | null;
  highlights?: FinancialHighlight[];
  warnings: string[];
  stale?: boolean;
  refreshError?: string;
}

export interface CompanyKeywordsResearch {
  ok: true;
  symbol: string;
  year: number;
  compareYear: number;
  language: 'en' | 'zh' | null;
  keywords: Keyword[];
  unavailableReason: string | null;
  unavailableYears?: Record<string, string>;
  reports: Report[];
  stale?: boolean;
}

export interface CompanyReportImport {
  query: string;
  fiscalYear: number;
  fileName: string;
  base64: string;
  language?: 'en' | 'zh';
}

export interface CompanyReportImportResult {
  ok: true;
  report: Report;
  unavailableReason: string | null;
}

const styles = `
.cr-sheet { flex: 1; min-width: 0; min-height: 0; overflow: auto; background: var(--bg-elev); color: var(--text); font: 13px/1.5 var(--font-sans); }
.cr-content { max-width: 1480px; margin: auto; padding: 16px clamp(12px, 3vw, 40px) 32px; }
.cr-sheet *, .cr-sheet *::before, .cr-sheet *::after { box-sizing: border-box; }
.cr-sheet :focus-visible { outline: 2px solid var(--navy); outline-offset: 2px; }
.cr-sheet h2 { font-size: 18px; margin: 0; }
.cr-sheet h3 { font-size: 14px; margin: 0; }
.cr-sheet h4 { font-size: 12px; margin: 0; }
.cr-sheet p { margin: 5px 0; }
.cr-toolbar, .cr-section-head { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 6px 14px; }
.cr-meta { color: var(--text-secondary); font-size: 12px; }
.cr-meta strong { color: var(--text); }
.cr-notice { border-top: 1px solid var(--border-strong); padding: 8px 0; color: var(--text-secondary); }
.cr-error { color: var(--crimson); }
.cr-section { border-top: 1px solid var(--border-strong); padding: 15px 0; margin-top: 16px; }
.cr-scroll { overflow-x: auto; padding-bottom: 3px; }
.cr-axis-grid { display: grid; min-width: max(100%, calc(var(--cr-years) * 59px)); grid-template-columns: repeat(var(--cr-years), minmax(0, 1fr)); }
.cr-axis { position: relative; border-bottom: 1px solid var(--border-strong); margin: 8px 0 9px; }
.cr-axis button, .cr-flat { border: 0; color: var(--text); background: transparent; cursor: pointer; min-height: 32px; font: inherit; }
.cr-axis button { position: relative; font-variant-numeric: tabular-nums; }
.cr-axis button::after { content: ""; position: absolute; inset: auto 8px -1px; height: 1px; background: var(--border-strong); }
.cr-axis button[aria-pressed=true] { background: var(--navy-soft); color: var(--navy); font-weight: 700; }
.cr-axis button[aria-pressed=true]::after { height: 3px; background: var(--navy); }
.cr-axis button:hover, .cr-flat:hover { background: var(--bg-hover); }
.cr-flat { text-align: left; padding: 4px 8px; }
.cr-flat[aria-pressed=true] { box-shadow: inset 0 -2px var(--navy); }
.cr-plot-header { display: flex; gap: 8px; justify-content: space-between; align-items: center; margin: 8px 0 4px; }
.cr-plot { position: relative; height: 90px; overflow: hidden; background: var(--bg); border-top: 1px solid var(--border); }
.cr-plot[data-compact=true] { height: 61px; }
.cr-zero { z-index: 1; position: absolute; inset-inline: 0; height: 1px; background: var(--border-strong); pointer-events: none; }
.cr-plot-year { position: relative; border: 0; background: transparent; min-width: 0; padding: 0; cursor: pointer; }
.cr-plot-year[aria-current=true], .cr-plot-year:hover, .cr-plot-year:focus-visible { background: var(--navy-soft); }
.cr-plot-year:focus-visible { outline-offset: -2px; }
.cr-bar { position: absolute; translate: -50% 0; }
.cr-bar-missing { position: absolute; bottom: 4px; inset-inline: 0; color: var(--text-muted); }
.cr-dot { display: inline-block; width: 8px; height: 8px; margin-right: 5px; }
.cr-legend, .cr-ratios { display: flex; flex-wrap: wrap; gap: 2px 12px; }
.cr-readout { margin-top: 6px; padding: 5px 8px; background: var(--bg-soft); overflow-wrap: anywhere; }
.cr-ratios { margin-top: 8px; }
.cr-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.cr-table th, .cr-table td { padding: 5px 7px; border-bottom: 1px solid var(--border); text-align: right; white-space: nowrap; }
.cr-table th:first-child, .cr-table td:first-child { text-align: left; }
.cr-table th { color: var(--text-secondary); font-size: 12px; }
.cr-table tbody tr[data-selected=true] { background: var(--navy-soft); }
.cr-table td .cr-flat { padding: 1px 2px; }
.cr-sheet details { margin-top: 8px; }
.cr-sheet summary { cursor: pointer; min-height: 29px; padding-top: 4px; color: var(--navy); }
.cr-sheet a { color: var(--navy); text-decoration: underline; overflow-wrap: anywhere; }
.cr-stack { display: flex; gap: 1px; height: 24px; margin: 8px 0; background: var(--bg-soft); }
.cr-stack button { min-width: 0; border: 0; cursor: pointer; padding: 0; }
.cr-stack button[aria-pressed=true] { box-shadow: inset 0 0 0 2px var(--text); }
.cr-change { color: var(--amber); font-weight: 700; margin-right: 7px; }
.cr-replay-cutoff { border-inline-start: 3px solid var(--amber); background: color-mix(in srgb, var(--amber) 7%, transparent); padding: 6px 9px; }
.cr-intel-times { display: flex; flex-wrap: wrap; gap: 2px 14px; }
.cr-intel-answer { border-bottom: 1px solid var(--border); padding: 10px 0; overflow-wrap: anywhere; }
.cr-intel-answer p { margin: 5px 0; white-space: pre-line; }
.cr-intel-badge { display: inline-block; padding: 1px 6px; border: 1px solid currentColor; border-radius: 3px; font-size: 12px; }
.cr-intel-badge:is([data-layer="rebuilt"],[data-layer="mismatch"]) { color: var(--amber); }
.cr-intel-badge:is([data-layer="live_captured"],[data-layer="complete"]) { color: var(--teal); }
.cr-industry { display: flex; gap: 9px 18px; flex-wrap: wrap; padding: 7px 0; border-block: 1px solid var(--border); margin: 9px 0 5px; }
.cr-keyword-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(220px, 32%); border-block: 1px solid var(--border); margin-top: 6px; }
.cr-cloud { min-height: 128px; padding: 8px 10px; display: flex; align-items: center; align-content: center; justify-content: center; flex-wrap: wrap; gap: 0 8px; }
.cr-cloud button { line-height: 1.16; overflow-wrap: anywhere; max-width: 100%; }
.cr-keyword-grid > div + div { border-left: 1px solid var(--border); padding: 6px 8px; min-width: 0; max-height: 280px; overflow: auto; }
.cr-word { white-space: normal; }
.cr-heat { color: var(--crimson); }
.cr-cool { color: var(--navy); }
.cr-steady { color: var(--text-secondary); }
.cr-quotes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 20px; }
.cr-quote { border-top: 1px solid var(--border); padding: 6px 0; margin: 0; overflow-wrap: anywhere; }
.cr-quote p { margin: 0; }
.cr-upload { display: flex; gap: 6px 10px; flex-wrap: wrap; align-items: end; margin: 4px 0; }
.cr-upload label { display: grid; gap: 3px; max-width: 100%; }
.cr-upload input, .cr-upload select { min-height: 32px; max-width: 100%; }
.cr-upload input[type=number] { width: 6rem; }
@media (max-width: 640px) {
  .cr-keyword-grid, .cr-quotes { grid-template-columns: minmax(0, 1fr); }
  .cr-keyword-grid > div + div { border-left: 0; border-top: 1px solid var(--border); }
  .cr-cloud { min-height: 100px; justify-content: flex-start; }
  .cr-section { margin-top: 12px; }
  .cr-upload { align-items: start; }
}
`;

const unavailableLabels: Record<string, string> = {
  annual_report_missing: '缺少完整年报。可导入本地年报 PDF。',
  report_source_unavailable: '暂时无法读取年报来源。',
  scanned_or_image_only_pdf: 'PDF 主要为扫描图像。可导入带文字层的年报。',
  mda_section_missing: '未能定位管理层讨论与分析章节。',
  incomparable_language: '两个财年的年报语言不同。可导入同语言版本。',
  document_language_mismatch: '年报章节语言与所选语言不一致。',
  document_parse_failed: '年报解析失败，请检查 PDF 是否可读。',
  empty_mda_section: '管理层讨论与分析章节没有可统计的文字。',
  unsupported_document_type: '无法读取此年报格式。',
};

const decimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
function number(value: number | null | undefined, suffix = '') {
  return value == null || !Number.isFinite(value) ? '—' : decimal.format(value) + suffix;
}
function money(value: number | null | undefined, currency: string, scale = 1) {
  return number(value == null ? null : value * scale / 1e8, ' 亿 ' + currency);
}
function errorText(error: unknown) {
  return error instanceof Error && error.message ? error.message : '请求失败，请重试。';
}

async function requestCompany<T>(endpoint: string, params: Record<string, string>, signal: AbortSignal, body?: CompanyReportImport, headers?: Record<string, string>) {
  const query = new URLSearchParams(params).toString();
  const response = await fetch('/api/company/' + endpoint + (query ? '?' + query : ''), {
    method: body ? 'POST' : 'GET',
    headers: { 'X-SRW-Client': 'workbench', ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true) throw new Error(payload?.error || '公司投研接口暂不可用 (' + response.status + ')');
  return payload as T;
}

function sourceLink(value: string | null | undefined, page?: number | null, anchor?: string | null) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return undefined;
    if (page || anchor) url.hash = page ? 'page=' + page : encodeURIComponent(anchor!);
    return url.href;
  } catch {
    return undefined;
  }
}
function reportPdf(query: string, year: number, version: string, page?: number | null) {
  const params = new URLSearchParams({ query, year: String(year), version });
  return '/api/company/report-pdf?' + params + (page ? '#page=' + page : '');
}
function yearGrid(years: number[]) {
  return { '--cr-years': Math.max(1, years.length) } as React.CSSProperties;
}

type Series = { label: string; color: string; values: (number | null)[] };
interface AxisProps { years: number[]; year: number; onYear: (year: number) => void }
function Bars({ unit, years, year, series, compact, onYear, onHover }: AxisProps & {
  unit: string; series: Series[]; compact?: boolean; onHover?: (year: number | null) => void;
}) {
  const values = series.flatMap((entry) => entry.values).filter((value): value is number => value != null);
  const highest = Math.max(0, ...values);
  const lowest = Math.min(0, ...values);
  const span = highest - lowest || 1;
  const zero = highest === lowest ? 90 : 1 + highest / span * 98;
  return (
    <>
      <div className="cr-plot-header">
        <div className="cr-legend">{series.map(({ label, color }) => <span key={label}><i className="cr-dot" style={{ background: color }} />{label}</span>)}</div>
        <span className="cr-meta">{unit}</span>
      </div>
      <div className="cr-plot cr-axis-grid" data-compact={Boolean(compact)}>
        <div className="cr-zero" style={{ top: zero + '%' }} />
        {years.map((period, index) => {
          const label = period + ' 财年 ' + series.map((entry) => entry.label + ' ' + number(entry.values[index])).join('，') + ' ' + unit;
          return (
            <button type="button" className="cr-plot-year" key={period} title={label} aria-label={label}
              aria-current={period === year} onClick={() => onYear(period)}
              onPointerEnter={() => onHover?.(period)} onPointerLeave={() => onHover?.(null)}
              onFocus={() => onHover?.(period)} onBlur={() => onHover?.(null)}>
              {series.every((entry) => entry.values[index] == null) && <span className="cr-bar-missing">—</span>}
              {series.map((entry, s) => {
                const value = entry.values[index];
                if (value == null) return null;
                const height = Math.abs(value) / span * 98;
                const width = series.length === 1 ? 54 : 29;
                const left = 50 + (s - (series.length - 1) / 2) * (width + 3);
                return <span className="cr-bar" key={entry.label} aria-hidden="true" style={{
                  width: 'min(' + width + '%, 38px)', left: left + '%', height: value === 0 ? '1px' : height + '%',
                  top: (value < 0 ? zero : zero - height) + '%', background: entry.color,
                }} />;
              })}
            </button>
          );
        })}
      </div>
    </>
  );
}

const ratios = [
  ['gross_margin_pct', '毛利率'],
  ['net_margin_pct', '净利率'],
  ['roe_pct', 'ROE'],
  ['revenue_yoy_pct', '营收同比'],
  ['net_profit_yoy_pct', '归母同比'],
] as const;
type Ratio = (typeof ratios)[number][0];

type PeriodViewMode = 'annual' | 'single_quarter' | 'all_reports' | 'Q1' | 'H1' | '9M';
const PERIOD_MODES: readonly { id: PeriodViewMode; label: string }[] = [
  { id: 'annual', label: '按年报' },
  { id: 'single_quarter', label: '按单季' },
  { id: 'all_reports', label: '全部报告期' },
  { id: 'Q1', label: '一季报' },
  { id: 'H1', label: '中报' },
  { id: '9M', label: '三季报' },
];

interface NormalizedPeriodRow {
  key: string;
  label: string;
  shortLabel: string;
  fiscalYear: number;
  reportDate: string;
  noticeDate: string | null;
  currency: string;
  unitScale: number;
  accountingBasis: string | null;
  restatedFlag: boolean | null;
  revenue: Nullable;
  revenue_yoy_pct: Nullable;
  revenue_qoq_pct: Nullable;
  net_profit_parent: Nullable;
  net_profit_yoy_pct: Nullable;
  net_profit_qoq_pct: Nullable;
  net_profit_deduct: Nullable;
  ocf: Nullable;
  capex: Nullable;
  fcf: Nullable;
  rd_expense: Nullable;
  gross_margin_pct: Nullable;
  net_margin_pct: Nullable;
  roe_pct: Nullable;
  rd_intensity_pct: Nullable;
  debt_ratio_pct: Nullable;
  eps_basic: Nullable;
  source_name: string;
  source_ref: string;
}

function pctChange(cur: Nullable, prev: Nullable): Nullable {
  if (cur == null || prev == null || prev === 0) return null;
  return ((cur - prev) / Math.abs(prev)) * 100;
}

function fmtPctText(v: Nullable): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + decimal.format(v) + '%';
}

function dedupeQuarterly(rows: CompanyQuarterlyRow[]): CompanyQuarterlyRow[] {
  const best = new Map<string, CompanyQuarterlyRow>();
  const rank = (r: CompanyQuarterlyRow) => {
    const isDirect = r.source_name.includes('单季度') || r.source_name === '东方财富 F10' ? 2 : 1;
    return `${isDirect}:${r.notice_date || ''}`;
  };
  for (const r of rows) {
    const k = `${r.report_date}:${r.period_type}`;
    const prev = best.get(k);
    if (!prev || rank(r) > rank(prev)) best.set(k, r);
  }
  return [...best.values()].sort((a, b) => a.report_date.localeCompare(b.report_date) || a.period_type.localeCompare(b.period_type));
}

function periodShortName(reportDate: string, periodType: string): string {
  const y = reportDate.slice(2, 4);
  const map: Record<string, string> = { FY: '年报', Q1: 'Q1', H1: '中报', '9M': '三季', Q2: 'Q2', Q3: 'Q3', Q4: 'Q4' };
  return `${y}${map[periodType] || periodType}`;
}

function periodFullName(reportDate: string, periodType: string): string {
  const y = reportDate.slice(0, 4);
  const map: Record<string, string> = {
    FY: `${y} 年报`,
    Q1: `${y} 一季报`,
    H1: `${y} 中报`,
    '9M': `${y} 三季报`,
    Q2: `${y} 单二季(Q2)`,
    Q3: `${y} 单三季(Q3)`,
    Q4: `${y} 单四季(Q4)`,
  };
  return map[periodType] || `${y} ${periodType}`;
}

export function buildPeriodRows(mode: PeriodViewMode, annual: CompanyAnnualRow[], quarterly: CompanyQuarterlyRow[]): NormalizedPeriodRow[] {
  const qClean = dedupeQuarterly(quarterly || []);
  const daysApart = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / 86400000;
  function annualGrowth(r: CompanyAnnualRow, prev: CompanyAnnualRow | undefined, field: 'revenue' | 'net_profit_parent') {
    if (!prev || r.fiscal_year !== prev.fiscal_year + 1 || r.currency !== prev.currency ||
      !r.currency || !r.accounting_basis || r.accounting_basis !== prev.accounting_basis ||
      !(r.unit_scale > 0 && prev.unit_scale > 0)) return null;
    const span = daysApart(prev.fiscal_year_end, r.fiscal_year_end);
    if (!(span >= 350 && span <= 380) || r[field] == null || prev[field] == null) return null;
    return pctChange(r[field]! * r.unit_scale, prev[field]! * prev.unit_scale);
  }
  const annualToRow = (r: CompanyAnnualRow, prev?: CompanyAnnualRow): NormalizedPeriodRow => ({
    key: `FY:${r.fiscal_year}`,
    label: `${r.fiscal_year} 财年`,
    shortLabel: String(r.fiscal_year),
    fiscalYear: r.fiscal_year,
    reportDate: r.fiscal_year_end,
    noticeDate: null,
    currency: r.currency,
    unitScale: r.unit_scale,
    accountingBasis: r.accounting_basis,
    restatedFlag: r.restated_flag,
    revenue: r.revenue,
    revenue_yoy_pct: annualGrowth(r, prev, 'revenue'),
    revenue_qoq_pct: null,
    net_profit_parent: r.net_profit_parent,
    net_profit_yoy_pct: annualGrowth(r, prev, 'net_profit_parent'),
    net_profit_qoq_pct: null,
    net_profit_deduct: r.net_profit_deduct,
    ocf: r.ocf,
    capex: r.capex,
    fcf: r.fcf,
    rd_expense: r.rd_expense,
    gross_margin_pct: r.gross_margin_pct,
    net_margin_pct: r.net_margin_pct,
    roe_pct: r.roe_pct,
    rd_intensity_pct: r.rd_intensity_pct,
    debt_ratio_pct: r.debt_ratio_pct,
    eps_basic: r.eps_basic,
    source_name: r.source_name,
    source_ref: r.source_ref,
  });

  const qToRow = (q: CompanyQuarterlyRow, prevQoq?: CompanyQuarterlyRow): NormalizedPeriodRow => ({
    key: `${q.period_type}:${q.report_date}`,
    label: q.period_type === 'Q' ? `${q.report_date} 单季度（财季待核）`
      : q.source_name === 'SEC EDGAR' ? `截至 ${q.report_date} · ${q.period_type}` : periodFullName(q.report_date, q.period_type),
    shortLabel: q.period_type === 'Q' ? q.report_date
      : q.source_name === 'SEC EDGAR' ? `${q.report_date.slice(2, 7)} ${q.period_type}` : periodShortName(q.report_date, q.period_type),
    fiscalYear: Number(q.report_date.slice(0, 4)),
    reportDate: q.report_date,
    noticeDate: q.notice_date,
    currency: q.currency,
    unitScale: 1,
    accountingBasis: '合并报表',
    restatedFlag: null,
    revenue: q.revenue,
    revenue_yoy_pct: q.revenue_yoy_pct,
    revenue_qoq_pct: prevQoq && prevQoq.currency === q.currency ? pctChange(q.revenue, prevQoq.revenue) : null,
    net_profit_parent: q.net_profit_parent,
    net_profit_yoy_pct: q.net_profit_yoy_pct,
    net_profit_qoq_pct: prevQoq && prevQoq.currency === q.currency ? pctChange(q.net_profit_parent, prevQoq.net_profit_parent) : null,
    net_profit_deduct: q.net_profit_deduct,
    ocf: q.ocf,
    capex: null,
    fcf: null,
    rd_expense: q.rd_expense,
    gross_margin_pct: q.gross_margin_pct,
    net_margin_pct: q.net_margin_pct,
    roe_pct: q.roe_pct,
    rd_intensity_pct: q.rd_expense != null && q.revenue ? (q.rd_expense / q.revenue) * 100 : null,
    debt_ratio_pct: q.debt_ratio_pct,
    eps_basic: q.eps_basic,
    source_name: q.source_name,
    source_ref: q.source_ref,
  });

  if (mode === 'annual') {
    const sorted = [...annual].sort((a, b) => a.fiscal_year - b.fiscal_year);
    return sorted.map((r, i) => annualToRow(r, i > 0 ? sorted[i - 1] : undefined));
  }
  if (mode === 'single_quarter') {
    const known = new Set(qClean.filter((q) => /^Q[1-4]$/.test(q.period_type)).map((q) => q.report_date));
    const sq = qClean.filter((q) => /^Q[1-4]$/.test(q.period_type) || (q.period_type === 'Q' && !known.has(q.report_date)));
    return sq.map((q, i) => {
      const prev = sq[i - 1];
      const span = prev ? daysApart(prev.report_date, q.report_date) : NaN;
      const prevQuarter = Number(prev?.period_type.slice(1));
      const adjacent = prevQuarter >= 1 && prevQuarter <= 4 && q.period_type === 'Q' + (prevQuarter % 4 + 1) && span >= 75 && span <= 105;
      return qToRow(q, adjacent ? prev : undefined);
    }).slice(-16);
  }
  if (mode === 'all_reports') {
    const cumQ = qClean.filter((q) => ['Q1', 'H1', '9M'].includes(q.period_type)).map((q) => qToRow(q));
    const annSorted = [...annual].sort((a, b) => a.fiscal_year - b.fiscal_year);
    const annRows = annSorted
      .map((r, i) => ({
        ...annualToRow(r, i > 0 ? annSorted[i - 1] : undefined),
        shortLabel: periodShortName(r.fiscal_year_end, 'FY'),
        label: periodFullName(r.fiscal_year_end, 'FY'),
      }))
      .filter((r) => !cumQ.length || r.reportDate >= cumQ[0].reportDate.slice(0, 4) + '-01-01');
    return [...cumQ, ...annRows].sort((a, b) => a.reportDate.localeCompare(b.reportDate)).slice(-16);
  }
  // Q1 / H1 / 9M 历年纵向对比
  const filtered = qClean.filter((q) => q.period_type === mode).slice(-10);
  return filtered.map((q) => qToRow(q));
}

const tableFields = [
  ['revenue', '营收'], ['revenue_yoy_pct', '营收同比'], ['revenue_qoq_pct', '营收环比'],
  ['net_profit_parent', '归母净利'], ['net_profit_yoy_pct', '归母同比'], ['net_profit_qoq_pct', '归母环比'],
  ['net_profit_deduct', '扣非归母净利'], ['ocf', '经营现金流'], ['rd_expense', '研发费用'],
  ['gross_margin_pct', '毛利率'], ['net_margin_pct', '净利率'], ['roe_pct', 'ROE'],
  ['debt_ratio_pct', '资产负债率'], ['eps_basic', '基本 EPS'],
] as const;

function PeriodBars({ unit, periods, activeKey, series, compact, onSelect, onHover }: {
  unit: string;
  periods: NormalizedPeriodRow[];
  activeKey: string;
  series: Series[];
  compact?: boolean;
  onSelect: (row: NormalizedPeriodRow) => void;
  onHover?: (key: string | null) => void;
}) {
  const values = series.flatMap((entry) => entry.values).filter((value): value is number => value != null);
  const highest = Math.max(0, ...values);
  const lowest = Math.min(0, ...values);
  const span = highest - lowest || 1;
  const zero = highest === lowest ? 90 : 1 + highest / span * 98;
  return (
    <>
      <div className="cr-plot-header">
        <div className="cr-legend">{series.map(({ label, color }) => <span key={label}><i className="cr-dot" style={{ background: color }} />{label}</span>)}</div>
        <span className="cr-meta">{unit}</span>
      </div>
      <div className="cr-plot cr-axis-grid" data-compact={Boolean(compact)}>
        <div className="cr-zero" style={{ top: zero + '%' }} />
        {periods.map((row, index) => {
          const label = row.label + ' ' + series.map((entry) => entry.label + ' ' + number(entry.values[index])).join('，') + ' ' + unit;
          return (
            <button type="button" className="cr-plot-year" key={row.key} title={label} aria-label={label}
              aria-current={row.key === activeKey} onClick={() => onSelect(row)}
              onPointerEnter={() => onHover?.(row.key)} onPointerLeave={() => onHover?.(null)}
              onFocus={() => onHover?.(row.key)} onBlur={() => onHover?.(null)}>
              {series.every((entry) => entry.values[index] == null) && <span className="cr-bar-missing">—</span>}
              {series.map((entry, s) => {
                const value = entry.values[index];
                if (value == null) return null;
                const height = Math.abs(value) / span * 98;
                const width = series.length === 1 ? 54 : 29;
                const left = 50 + (s - (series.length - 1) / 2) * (width + 3);
                return <span className="cr-bar" key={entry.label} aria-hidden="true" style={{
                  width: 'min(' + width + '%, 38px)', left: left + '%', height: value === 0 ? '1px' : height + '%',
                  top: (value < 0 ? zero : zero - height) + '%', background: entry.color,
                }} />;
              })}
            </button>
          );
        })}
      </div>
    </>
  );
}

function Financials({ annual, quarterly = [], ...axis }: AxisProps & { annual: CompanyAnnualRow[]; quarterly?: CompanyQuarterlyRow[] }) {
  const { year, onYear } = axis;
  const hasQuarterly = quarterly.length > 0;
  const [periodMode, setPeriodMode] = useState<PeriodViewMode>('annual');
  const [ratio, setRatio] = useState<Ratio | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const chartScroll = useRef<HTMLDivElement | null>(null);

  const rows = buildPeriodRows(periodMode, annual, quarterly);
  const effectiveKey =
    (selectedKey && rows.some((r) => r.key === selectedKey) ? selectedKey : null) ||
    (periodMode === 'annual' ? `FY:${year}` : rows.at(-1)?.key || '');

  useEffect(() => {
    const scroller = chartScroll.current;
    const active = scroller?.querySelector<HTMLElement>('.cr-axis [aria-pressed="true"]');
    if (!scroller || !active) return;
    if (active.offsetLeft < scroller.scrollLeft || active.offsetLeft + active.offsetWidth > scroller.scrollLeft + scroller.clientWidth) {
      scroller.scrollLeft = active.offsetLeft - (scroller.clientWidth - active.offsetWidth) / 2;
    }
  }, [effectiveKey, rows.length, periodMode]);

  const activeRow = rows.find((r) => r.key === effectiveKey) || rows.at(-1) || null;
  const shown = (hoverKey ? rows.find((r) => r.key === hoverKey) : null) || activeRow;
  const currency = activeRow?.currency || rows.at(-1)?.currency || 'CNY';

  function amount(field: 'revenue' | 'net_profit_parent' | 'ocf') {
    return rows.map((row) => (row.currency === currency && row[field] != null ? (row[field]! * row.unitScale) / 1e8 : null));
  }

  const handleSelectRow = (row: NormalizedPeriodRow) => {
    setSelectedKey(row.key);
    if (Number.isFinite(row.fiscalYear)) onYear(row.fiscalYear);
  };

  const titleText =
    periodMode === 'annual'
      ? '十年业绩'
      : periodMode === 'single_quarter'
      ? '单季度业绩（Q1–Q4 拆算 · 含同比/环比）'
      : periodMode === 'all_reports'
      ? '全部报告期业绩（累计口径）'
      : `历年${PERIOD_MODES.find((m) => m.id === periodMode)?.label || ''}纵向对比`;

  return (
    <section className="cr-section" aria-labelledby="cr-financials">
      <div className="cr-section-head" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 id="cr-financials">{titleText}</h3>
          <div style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }} role="tablist" aria-label="报告期视角切换">
            {PERIOD_MODES.map((m) => {
              const disabled = m.id !== 'annual' && !hasQuarterly;
              const active = periodMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={disabled}
                  onClick={() => {
                    setPeriodMode(m.id);
                    setSelectedKey(null);
                    setHoverKey(null);
                  }}
                  style={{
                    padding: '3px 9px',
                    fontSize: 12,
                    borderRadius: 6,
                    border: active ? '1px solid var(--navy)' : '1px solid var(--border)',
                    background: active ? 'color-mix(in srgb, var(--navy) 18%, transparent)' : 'transparent',
                    color: disabled ? 'var(--text-muted)' : active ? 'var(--text)' : 'var(--text-secondary)',
                    fontWeight: active ? 700 : 500,
                    cursor: disabled ? 'not-allowed' : 'pointer',
                    opacity: disabled ? 0.45 : 1,
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>
        <span className="cr-meta">
          {rows.length
            ? `已覆盖 ${rows.length} 期${hasQuarterly ? `（含 ${quarterly.length} 条季报/单季记录）` : ''}`
            : '当前视角暂无披露数据'}
        </span>
      </div>

      {!!rows.length && (
        <div ref={chartScroll} className="cr-scroll" style={{ '--cr-years': Math.max(1, rows.length) } as React.CSSProperties}>
          <nav className="cr-axis cr-axis-grid" aria-label="公司投研报告期">
            {rows.map((row) => (
              <button
                type="button"
                key={row.key}
                aria-pressed={row.key === effectiveKey}
                onClick={() => handleSelectRow(row)}
                onPointerEnter={() => setHoverKey(row.key)}
                onPointerLeave={() => setHoverKey(null)}
                onFocus={() => setHoverKey(row.key)}
                onBlur={() => setHoverKey(null)}
              >
                {row.shortLabel}
              </button>
            ))}
          </nav>
          <PeriodBars
            periods={rows}
            activeKey={effectiveKey}
            onSelect={handleSelectRow}
            onHover={setHoverKey}
            unit={'亿 ' + currency}
            series={[{ label: '营业收入', color: 'var(--navy)', values: amount('revenue') }]}
          />
          <PeriodBars
            periods={rows}
            activeKey={effectiveKey}
            onSelect={handleSelectRow}
            onHover={setHoverKey}
            unit={'亿 ' + currency}
            series={[
              { label: '归母净利', color: 'var(--teal)', values: amount('net_profit_parent') },
              { label: '经营现金流', color: 'var(--violet)', values: amount('ocf') },
            ]}
          />
          {ratio && (
            <PeriodBars
              periods={rows}
              activeKey={effectiveKey}
              onSelect={handleSelectRow}
              onHover={setHoverKey}
              unit="%"
              compact
              series={[
                {
                  label: ratios.find(([field]) => field === ratio)![1],
                  color: 'var(--amber)',
                  values: rows.map((row) => row[ratio] ?? null),
                },
              ]}
            />
          )}
        </div>
      )}

      {!!rows.length && (
        <>
          <div className="cr-readout cr-meta" aria-live="polite">
            {shown ? (
              <>
                <div>
                  <strong>{shown.label}</strong> · 报告期 {shown.reportDate}
                  {shown.noticeDate ? ` · 公告日 ${shown.noticeDate}` : ''} · {shown.currency} · {shown.accountingBasis || '合并口径未标注'}
                  {shown.restatedFlag && <strong className="cr-change"> · 修订版</strong>}
                </div>
                <div>
                  营收 {money(shown.revenue, shown.currency, shown.unitScale)}
                  {shown.revenue_yoy_pct != null ? `（同比 ${fmtPctText(shown.revenue_yoy_pct)}）` : ''}
                  {shown.revenue_qoq_pct != null ? `（环比 ${fmtPctText(shown.revenue_qoq_pct)}）` : ''}
                  {' · '}归母净利 {money(shown.net_profit_parent, shown.currency, shown.unitScale)}
                  {shown.net_profit_yoy_pct != null ? `（同比 ${fmtPctText(shown.net_profit_yoy_pct)}）` : ''}
                  {shown.net_profit_qoq_pct != null ? `（环比 ${fmtPctText(shown.net_profit_qoq_pct)}）` : ''}
                  {' · '}经营现金流 {money(shown.ocf, shown.currency, shown.unitScale)}
                  {shown.gross_margin_pct != null ? ` · 毛利率 ${number(shown.gross_margin_pct, '%')}` : ''}
                </div>
                <div>{shown.source_name} · {shown.source_ref}</div>
              </>
            ) : (
              <span>暂无该报告期财务数据。</span>
            )}
          </div>
          {new Set(rows.map((row) => row.currency)).size > 1 && (
            <p className="cr-meta">金额图显示 {currency} 口径。其他报告币种可在下表查看。</p>
          )}
          <div className="cr-ratios" aria-label="比率与增速视图">
            {ratios.map(([field, label]) => (
              <button
                className="cr-flat"
                type="button"
                key={field}
                aria-pressed={ratio === field}
                onClick={() => setRatio(ratio === field ? null : field)}
              >
                {label}
              </button>
            ))}
          </div>
          <details>
            <summary>展开{periodMode === 'annual' ? '逐年' : '逐期'}财务明细表（雪球/同花顺口径）</summary>
            <div className="cr-scroll">
              <table className="cr-table">
                <thead>
                  <tr>
                    <th>报告期</th>
                    <th>截止日</th>
                    <th>公告日</th>
                    <th>币种</th>
                    {tableFields.map(([field, label]) => (
                      <th key={field}>
                        {label}
                        {field.endsWith('_pct') ? ' (%)' : field === 'eps_basic' ? ' (每股)' : ' (亿)'}
                      </th>
                    ))}
                    <th>来源</th>
                  </tr>
                </thead>
                <tbody>
                  {[...rows].reverse().map((row) => (
                    <tr key={row.key} data-selected={row.key === effectiveKey}>
                      <td>
                        <button className="cr-flat" type="button" onClick={() => handleSelectRow(row)}>
                          {row.label}
                        </button>
                      </td>
                      <td>{row.reportDate}</td>
                      <td>{row.noticeDate || '—'}</td>
                      <td>
                        {row.currency}
                        {row.restatedFlag && ' · 修订版'}
                      </td>
                      {tableFields.map(([field]) => {
                        const value = row[field];
                        const isPct = field.endsWith('_pct');
                        const isGrowth = field.endsWith('_yoy_pct') || field.endsWith('_qoq_pct');
                        const display = isGrowth
                          ? fmtPctText(value)
                          : number(value == null || isPct || field === 'eps_basic' ? value : (value * row.unitScale) / 1e8);
                        return <td key={field}>{display}</td>;
                      })}
                      <td title={row.source_ref}>{row.source_name}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}

const colors = ['var(--navy)', 'var(--teal)', 'var(--violet)', 'var(--amber)', 'var(--emerald)', 'var(--crimson)'];
const events = { rename: '更名', split: '拆分', merge: '合并' };
const segmentLabel = (row: Segment) => row.segment_name_zh || row.segment_name;
const segmentKey = (row: Segment) => row.source_name + ':' + row.segment_name;

function BusinessStructure({ annual, segments, ...axis }: AxisProps & { annual: CompanyAnnualRow[]; segments: Segment[] }) {
  const [picked, pick] = useState<Segment | null>(null);
  const rows = segments.filter((row) => row.fiscal_year === axis.year);
  const chosen = picked && rows.find((row) => segmentKey(row) === segmentKey(picked));
  const period = picked && new Map(segments.filter((row) => segmentKey(row) === segmentKey(picked) && row.currency === picked.currency)
    .map((row) => [row.fiscal_year, row]));
  const annualRow = annual.find((row) => row.fiscal_year === axis.year);
  const industry = rows.reduce((data, row) => ({ ...data, ...row.industry_metric_json }), {} as NonNullable<Segment['industry_metric_json']>);
  const rd = industry.rd_intensity_pct ?? annualRow?.rd_intensity_pct;
  const currency = rows[0]?.currency || annualRow?.currency || '';
  return (
    <section className="cr-section" aria-labelledby="cr-structure">
      <div className="cr-section-head"><h3 id="cr-structure">业务结构与行业指标</h3><span className="cr-meta">{axis.year} 财年</span></div>
      {rows.some((row) => (row.revenue_share_pct ?? 0) > 0) &&
        <div className="cr-stack" aria-label="业务分部收入占比">
          {rows.map((row, index) => row.revenue_share_pct != null && row.revenue_share_pct > 0 && (
            <button type="button" key={segmentKey(row)} aria-pressed={row === chosen}
              style={{ flexBasis: row.revenue_share_pct + '%', background: colors[index % colors.length] }}
              onClick={() => pick(row)} aria-label={segmentLabel(row) + ' ' + number(row.revenue_share_pct, '%')}
              title={segmentLabel(row) + ' ' + number(row.revenue_share_pct, '%') + ' · ' + row.source_ref} />
          ))}
        </div>}
      {rows.length ? <div className="cr-legend">
        {rows.map((row, index) => <button className="cr-flat" type="button" key={segmentKey(row)} aria-pressed={row === chosen}
          onClick={() => pick(row)} title={row.source_ref}>
          <i className="cr-dot" style={{ background: colors[index % colors.length] }} />{segmentLabel(row)} {number(row.revenue_share_pct, '%')}
        </button>)}
      </div> : <p className="cr-meta">该财年暂无可核对的分部数据。</p>}
      {rows.filter((row) => row.change_event).map((row) => <p key={segmentKey(row)} title={row.source_ref}>
        <span className="cr-change">{events[row.change_event!]}</span>{segmentLabel(row)}{row.change_note && ' · ' + row.change_note}
      </p>)}
      {(rd != null || industry.datacenter_revenue != null || industry.wafer_capacity != null || industry.utilization_pct != null) &&
        <div className="cr-industry cr-meta" aria-label="已披露行业指标">
          {rd != null && <span title={annualRow?.source_ref}>研发费用率 <strong>{number(rd, '%')}</strong></span>}
          {[
            ['datacenter_revenue', '数据中心收入', money(industry.datacenter_revenue, currency)],
            ['wafer_capacity', '晶圆月产能', number(industry.wafer_capacity, ' 片（折合 8 英寸）')],
            ['utilization_pct', '产能利用率', number(industry.utilization_pct, '%')],
          ].map(([key, label, value]) => {
            const metric = key as keyof typeof industry;
            const source = rows.find((row) => row.industry_metric_json?.[metric] != null);
            return source ? <span key={key} title={source.source_ref}>{label} <strong>{value}</strong></span> : null;
          })}
        </div>}
      {picked && period && <>
        <div className="cr-scroll" style={yearGrid(axis.years)}>
          <Bars {...axis} compact unit={'亿 ' + picked.currency} series={[{
            label: segmentLabel(picked), color: 'var(--teal)', values: axis.years.map((year) => {
              const value = period.get(year)?.revenue;
              return value == null ? null : value / 1e8;
            }),
          }]} />
        </div>
        {chosen && <p className="cr-meta">{money(chosen.revenue, chosen.currency)} · 毛利率 {number(chosen.gross_margin_pct, '%')} · 同比 {number(chosen.yoy_pct, '%')} · {chosen.source_ref}</p>}
      </>}
    </section>
  );
}


const trendLabels = { heating: '升温', cooling: '降温', steady: '持平' };
const trendClass = { heating: 'cr-heat', cooling: 'cr-cool', steady: 'cr-steady' };
function keywordLabel(word: Keyword, english: boolean) {
  return english && word.term !== word.term_zh ? word.term + ' / ' + word.term_zh : word.term;
}

function Excerpts({ query, year, entries }: { query: string; year: number; entries: Excerpt[] }) {
  return <div>
    <h4>{year} 财年</h4>
    {!entries.length && <p className="cr-meta">本财年无命中摘录。</p>}
    {entries.map((excerpt, index) => {
      const href = excerpt.localReportVersion && excerpt.fiscalYear
        ? reportPdf(query, excerpt.fiscalYear, excerpt.localReportVersion, excerpt.page)
        : sourceLink(excerpt.sourceUrl, excerpt.page, excerpt.anchor);
      const title = excerpt.reportTitle + (excerpt.page ? ' · PDF 第 ' + excerpt.page + ' 页' : excerpt.anchor ? ' · Item 7 / MD&A' : '');
      return <blockquote className="cr-quote" key={index}>
        <p>{excerpt.sentence}</p>
        <div className="cr-meta">{href ? <a href={href} target="_blank" rel="noreferrer">{title}</a> : title}</div>
      </blockquote>;
    })}
  </div>;
}

function KeywordCloud({ query, result }: { query: string; result: CompanyKeywordsResearch }) {
  const [picked, pick] = useState<string | null>(null);
  const english = result.language === 'en';
  const words = result.keywords;
  const largest = Math.max(1, ...words.map((word) => word.per_10k_current));
  const movers = [...words].sort((a, b) => Math.abs(b.delta_per_10k) - Math.abs(a.delta_per_10k));
  const active = words.find((word) => word.term === picked);
  return <>
    <div className="cr-keyword-grid">
      <div className="cr-cloud" aria-label="MD&A 关键词云">
        {[...words].sort((a, b) => b.per_10k_current - a.per_10k_current).map((word) => (
          <button key={word.term} className={'cr-flat ' + trendClass[word.trend]} aria-pressed={word.term === picked}
            type="button" onClick={() => pick(word.term)} title={trendLabels[word.trend] + ' · ' + number(word.per_10k_current, ' / 万')}
            style={{ fontSize: 13 + Math.sqrt(word.per_10k_current / largest) * 15, fontWeight: word.term === picked ? 750 : 600 }}>
            {keywordLabel(word, english)}
          </button>
        ))}
      </div>
      <div className="cr-scroll">
        <h4>频率变化</h4>
        <table className="cr-table">
          <thead><tr><th>关键词</th><th>本年/万</th><th>变动/万</th></tr></thead>
          <tbody>{movers.map((word) => (
            <tr key={word.term} data-selected={word.term === picked}>
              <td><button type="button" className="cr-flat cr-word" onClick={() => pick(word.term)}>{keywordLabel(word, english)}</button></td>
              <td>{number(word.per_10k_current)}</td>
              <td className={trendClass[word.trend]} title={trendLabels[word.trend]}>{word.delta_per_10k > 0 && '+'}{number(word.delta_per_10k)}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
    {active && <div className="cr-readout">
      <h4>{keywordLabel(active, english)} · {trendLabels[active.trend]}</h4>
      <p className="cr-meta" title={english ? '每万英文词' : '每万个单位，中文按字、拉丁文字按词'}>{result.year} 财年 {active.count_current} 次 / {number(active.per_10k_current)} 每万{english ? '词' : '文本单位'} · {result.compareYear} 财年 {active.count_prev} 次 / {number(active.per_10k_prev)} 每万{english ? '词' : '文本单位'}</p>
      <div className="cr-quotes">
        <Excerpts query={query} year={result.year} entries={active.excerpts_json.current} />
        <Excerpts query={query} year={result.compareYear} entries={active.excerpts_json.previous} />
      </div>
    </div>}
  </>;
}

function fileBase64(file: File, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener('abort', abort, { once: true });
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('无法读取所选 PDF。'));
    reader.onabort = () => reject(new DOMException('请求已取消', 'AbortError'));
    reader.onloadend = () => signal.removeEventListener('abort', abort);
    reader.readAsDataURL(file);
  });
}

const QUICK_DIMENSIONS: readonly { id: JudgmentDimension; label: string; title: string }[] = [
  { id: 'industry', label: '产业研判', title: '一键跳转「发起标的研判」：聚焦基本面、季报拐点、产业链卡位与估值' },
  { id: 'technical', label: '技术面研判', title: '一键跳转「发起标的研判」：聚焦价格行为、均线乖离、支撑阻力与量价结构' },
  { id: 'theme', label: '题材研判', title: '一键跳转「发起标的研判」：聚焦催化事件、叙事发酵阶段与板块共振' },
  { id: 'leader', label: '短线龙头研判', title: '一键跳转「发起标的研判」：聚焦连板身位、情绪周期、换手封单与淘汰规则' },
];

type IntelResult = CompanyLocalIntelResponse | { available: false; reason: 'unavailable' };

function intelStatus(reason: string | null | undefined, qa: boolean) {
  switch (reason) {
    case 'missing': return qa ? '本地尚无互动问答记录。' : '本地尚无逐笔成交记录。';
    case 'non_cn_market': return '当前本地数据仅覆盖 A 股。';
    case 'no_visible_records': return '截至查询时点，尚无可见问答。';
    case 'no_data_for_symbol': return '截至查询时点，尚无该标的逐笔记录。';
    case 'replay_missing_as_of_date': return '缺少有效回放截点，无法显示历史数据。';
    case 'trade_date_after_as_of': return '所选交易日晚于回放截点。';
    default: return '本地查询暂不可用。';
  }
}

function CompanyIntel({ result, asOf, replay }: { result?: IntelResult; asOf: string | null; replay: boolean }) {
  const data = result && 'investorQaVersions' in result ? result : undefined;
  const qa = data?.investorQaVersions;
  const ticks = data?.tickSummary;
  const check = ticks?.completeness;
  const yuan = (v: number) => number(v / 10000, ' 万元');
  const empty = (reason: string | null | undefined, isQa: boolean) => result
    ? intelStatus(reason, isQa) : '正在读取本地数据…';
  return <>
    <section className="cr-section" aria-labelledby="cr-intel-qa">
      <div className="cr-section-head"><h3 id="cr-intel-qa">互动问答（版本化双时点）</h3>
        {qa && <span className="cr-meta">{qa.items.length} 条 · {qa.available ? '已读取' : '暂无可见记录'}</span>}
      </div>
      {replay && asOf && <p className="cr-replay-cutoff">{qa?.cutoffIso
        ? `已按截至日 ${asOf} 截断防修订穿越` : `回放截至 ${asOf} · 仅显示截点前可见的问答`}
        {qa && qa.excludedRebuiltCount > 0 && ` · 已屏蔽 ${qa.excludedRebuiltCount} 条事后重建记录`}</p>}
      {qa?.items.length ? qa.items.map(item => <article key={item.qaId} className="cr-intel-answer">
        <div className="cr-meta"><span className="cr-intel-badge">v{item.versionNo}</span>{' '}
          <span className="cr-intel-badge" data-layer={item.provenanceLayer}>
            {item.provenanceLayer === 'rebuilt' ? '事后重建' : '实盘采集'}
          </span> {item.platform}</div>
        <p><strong>Q</strong>　{item.question || '未收录提问'}</p><p><strong>A</strong>　{item.answer || '尚无回复'}</p>
        <div className="cr-meta cr-intel-times"><span>回复时间 {item.answerTimeIso || '未披露'}</span>
          <span>首次可见 {item.firstVisibleAt}</span></div>
      </article>) : <p className="cr-meta">{empty(qa?.reason, true)}</p>}
    </section>
    <section className="cr-section" aria-labelledby="cr-intel-ticks">
      <div className="cr-section-head"><h3 id="cr-intel-ticks">当日/截点逐笔成交汇总</h3>
        <span className="cr-meta">{ticks?.tradeDate} {ticks?.source === 'ticks_duckdb' ? '逐笔成交库' :
          ticks?.source === 'ticks_parquet' ? '逐笔成交归档' : ''} {replay && asOf && ` · 回放 ≤ ${asOf}`}</span>
      </div>
      {ticks?.available ? <>
        <div className="cr-industry">
          <span>{number(ticks.tickCount)} 笔</span><span>总成交额 <strong>{yuan(ticks.totalAmount)}</strong></span>
          <span>大单净流 <strong>{yuan(ticks.largeOrderNetFlow)}</strong>（≥{yuan(ticks.largeOrderThresholdYuan)}，{ticks.largeOrderCount} 笔）</span>
          <span>主买 {yuan(ticks.buyAmount)}</span><span>主卖 {yuan(ticks.sellAmount)}</span>
          <span className="cr-intel-badge" data-layer={check?.status}>日线成交额{check?.status === 'complete' ? '已对齐' :
            check?.status === 'mismatch' ? '偏差 ' + number(check.deviationPct, '%') : '待对照'}</span>
        </div>
        <div className="cr-scroll"><table className="cr-table"><thead><tr>
          <th>交易时段</th><th>笔数</th><th>成交额（万元）</th><th>净流（万元）</th>
        </tr></thead><tbody>{ticks.sessionBuckets.map(row => <tr key={row.bucket}>
          <td>{row.label}</td><td>{number(row.tickCount)}</td><td>{number(row.amount / 10000)}</td><td>{number(row.netFlow / 10000)}</td>
        </tr>)}</tbody></table></div>
      </> : <p className="cr-meta">{empty(ticks?.reason, false)}</p>}
    </section>
  </>;
}

function LocalIntelPanel({query, replay, asOf}: {query: string; replay: boolean; asOf: string | null}) {
  const [result, setResult] = useState<IntelResult>();
  useEffect(() => {
    if (!query.trim() || (replay && !asOf)) return;
    const request = new AbortController();
    const params: Record<string, string> = {query};
    const headers: Record<string, string> = {};
    if (replay && asOf) {
      params.replayActive = headers['X-SRW-Replaying'] = 'true';
      params.asOfDate = headers['X-SRW-AsOf-Date'] = asOf;
    }
    requestCompany<CompanyLocalIntelResponse>('intel', params, request.signal, undefined, headers)
      .then(data => { if (!request.signal.aborted) setResult(data); })
      .catch(() => { if (!request.signal.aborted) setResult({available:false, reason:'unavailable'}); });
    return () => request.abort();
  }, [query, replay, asOf]);
  return <CompanyIntel result={result} replay={replay} asOf={asOf} />;
}

function ReplayCompanyResearch({query, asOf}: {query: string; asOf: string | null}) {
  const [input, setInput] = useState(query);
  const [symbol, setSymbol] = useState(query);
  return <div className="cr-sheet"><style>{styles}</style><div className="cr-content">
    <h2>公司情报</h2>
    <p className="cr-replay-cutoff" role="status">历史回放 · 只读 · {asOf || '缺少有效截点'}</p>
    <form className="cr-toolbar" onSubmit={event => { event.preventDefault(); setSymbol(input.trim()); }}>
      <label>A 股代码或名称 <input className="input" value={input} onChange={event => setInput(event.target.value)} /></label>
      <button className="btn btn-sm" disabled={!input.trim() || !asOf}>查询历史情报</button>
    </form>
    {symbol && asOf && <section aria-label={symbol + ' 历史情报'}><h3>{symbol}</h3>
      <LocalIntelPanel key={JSON.stringify([symbol, asOf])} query={symbol} replay asOf={asOf} />
    </section>}
  </div></div>;
}

type Channel = 'annual' | 'keywords' | 'upload';
function ResearchSheet({
  query,
  initialView = 'single',
  initialPeers,
  onQuickAnalyzeStock,
  onSelectQuery,
}: {
  query: string;
  initialView?: 'single' | 'peers';
  initialPeers?: string[];
  onQuickAnalyzeStock?: (queryLabel: string, dimension?: JudgmentDimension) => void;
  onSelectQuery?: (symbol: string) => void;
}) {
  const [viewMode, setViewMode] = useState<'single' | 'peers'>(initialView);
  const [data, setData] = useState<CompanyAnnualResearch | null>(null);
  const [keywords, setKeywords] = useState<CompanyKeywordsResearch | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const [annualError, setAnnualError] = useState<string | null>(null);
  const [keywordError, setKeywordError] = useState<string | null>(null);
  const [uploadMessage, setUploadMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(query.trim()));
  const [uploading, setUploading] = useState(false);
  const [annualRetry, setAnnualRetry] = useState(0);
  const [keywordRetry, setKeywordRetry] = useState(0);
  const [uploads, setUploads] = useState<Report[]>([]);
  const requestSeqRef = useRef(0);
  const requests = useRef<Partial<Record<Channel, { seq: number; controller: AbortController }>>>({});

  useEffect(() => {
    setViewMode(initialView);
  }, [initialView, initialPeers]);

  function begin(channel: Channel) {
    requests.current[channel]?.controller.abort();
    const controller = new AbortController();
    const seq = ++requestSeqRef.current;
    requests.current[channel] = { seq, controller };
    return {
      signal: controller.signal,
      current: () => requests.current[channel]?.seq === seq && !controller.signal.aborted,
      abort: () => controller.abort(),
    };
  }
  useEffect(() => () => {
    Object.values(requests.current).forEach((entry) => entry?.controller.abort());
  }, []);

  useEffect(() => {
    if (!query.trim()) {
      setLoading(false);
      return;
    }
    const request = begin('annual');
    setLoading(true);
    setAnnualError(null);
    const params: Record<string, string> = { query };
    if (annualRetry) params.refresh = 'true';
    requestCompany<CompanyAnnualResearch>('annual', params, request.signal)
      .then((value) => { if (request.current()) setData(value); })
      .catch((error: unknown) => { if (request.current()) setAnnualError(errorText(error)); })
      .finally(() => { if (request.current()) setLoading(false); });
    return request.abort;
  }, [query, annualRetry]);

  const years = [...new Set([
    ...(data?.annual || []).map((row) => row.fiscal_year),
    ...(data?.reports || []).map((row) => row.fiscal_year),
    ...uploads.map((row) => row.fiscal_year),
  ])].sort((a, b) => a - b);
  const selected = year ?? years.at(-1) ?? null;
  const comparison = selected == null ? null : selected - 1;

  useEffect(() => {
    if (selected == null || comparison == null) return;
    const request = begin('keywords');
    setKeywordError(null);
    setKeywords(null);
    const params: Record<string, string> = { query, year: String(selected), compareYear: String(comparison) };
    if (keywordRetry) params.refresh = 'true';
    requestCompany<CompanyKeywordsResearch>('keywords', params, request.signal)
      .then((value) => { if (request.current()) setKeywords(value); })
      .catch((error: unknown) => { if (request.current()) setKeywordError(errorText(error)); });
    return request.abort;
  }, [query, selected, comparison, keywordRetry]);

  async function handleUpload(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const file = formData.get('pdf');
    if (!(file instanceof File) || !file.name || file.size > 24 * 1024 * 1024 || !file.name.toLowerCase().endsWith('.pdf')) {
      setUploadMessage('请选择不超过 24 MiB 的 PDF。');
      return;
    }
    const fiscalYear = Number(formData.get('fiscalYear'));
    const lang = formData.get('language');
    const language = lang === 'en' || lang === 'zh' ? lang : undefined;
    const request = begin('upload');
    setUploading(true);
    setUploadMessage(null);
    try {
      const base64 = await fileBase64(file, request.signal);
      if (!request.current()) return;
      const value = await requestCompany<CompanyReportImportResult>('import-report', {}, request.signal,
        { query, fiscalYear, fileName: file.name, base64, language });
      if (!request.current()) return;
      setUploads((previous) => [...previous.filter((report) => report.report_version !== value.report.report_version ||
        report.fiscal_year !== value.report.fiscal_year), value.report]);
      setYear(fiscalYear);
      setKeywordRetry((seq) => seq + 1);
      setUploadMessage(value.unavailableReason
        ? '已导入。' + (unavailableLabels[value.unavailableReason] || value.unavailableReason)
        : '已导入并定位 MD&A 章节。');
      form.reset();
    } catch (error) {
      if (request.current()) setUploadMessage(errorText(error));
    } finally {
      if (request.current()) setUploading(false);
    }
  }

  const current = keywords?.year === selected && keywords?.compareYear === comparison ? keywords : null;
  const reason = current?.unavailableReason;
  const reports = [...uploads, ...(data?.reports || [])].filter((report, index, array) => report.fiscal_year === selected &&
    array.findIndex((item) => item.fiscal_year === selected && item.report_version === report.report_version) === index);
  const retryKeywords = () => setKeywordRetry((seq) => seq + 1);

  return <div className="cr-sheet">
    <style>{styles}</style>
    <div className="cr-content">
      <header className="cr-toolbar" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <div className="cockpit-sheet-title-group">
            <h2>{data?.name || query}</h2>
            <ModuleHelp topic="companyResearch" />
          </div>
          <div className="cr-meta">{[data?.name !== data?.symbol ? data?.symbol : null, data?.coverageNote].filter(Boolean).join(' · ')}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div
            role="tablist"
            aria-label="公司投研视图切换"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 2,
              padding: 2,
              borderRadius: 6,
              border: '1px solid var(--border)',
              background: 'var(--bg-soft)',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'single'}
              className={`btn btn-sm ${viewMode === 'single' ? 'btn-primary' : ''}`}
              style={{ padding: '2px 10px', fontSize: 12 }}
              onClick={() => setViewMode('single')}
            >
              单公司深度
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'peers'}
              className={`btn btn-sm ${viewMode === 'peers' ? 'btn-primary' : ''}`}
              style={{ padding: '2px 10px', fontSize: 12 }}
              onClick={() => setViewMode('peers')}
            >
              同行财报对照
            </button>
          </div>
          {viewMode === 'single' && onQuickAnalyzeStock && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '3px 6px',
                borderRadius: 8,
                border: '1px solid color-mix(in srgb, var(--amber) 40%, var(--border))',
                background: 'color-mix(in srgb, var(--amber) 8%, transparent)',
              }}
            >
              <span className="cr-meta" style={{ fontSize: 11.5, fontWeight: 700, paddingRight: 2 }}>一键标的研判:</span>
              {QUICK_DIMENSIONS.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className="btn btn-sm"
                  style={{ padding: '2px 8px', fontSize: 11.5 }}
                  title={d.title}
                  onClick={() => {
                    const label =
                      data?.name && data?.symbol && data.name !== data.symbol
                        ? `${data.name}（${data.symbol}）`
                        : data?.symbol || query;
                    onQuickAnalyzeStock(label, d.id);
                  }}
                >
                  {d.label}
                </button>
              ))}
            </div>
          )}
          {viewMode === 'single' && (
            <>
              <button
                className="btn btn-sm"
                type="button"
                disabled={loading || !data}
                title="导出 8 张工作表跨表真公式链接的 .xlsx 估值底稿（Raw Data → Operating Drivers → 三表 → DCF → 5×5 WACC×g 敏感性）"
                onClick={async () => {
                  try {
                    await api.downloadValuationModelXlsx({
                      query: data?.symbol || query,
                      companyName: data?.name || query,
                      symbol: data?.symbol || query,
                      currency: data?.annual?.[data.annual.length - 1]?.currency || 'CNY',
                      annual: data?.annual || [],
                    });
                  } catch {
                    // ignore download error toast handled silently
                  }
                }}
              >
                导出估值模型 (.xlsx)
              </button>
              <button className="btn btn-sm" type="button" disabled={loading} onClick={() => setAnnualRetry((value) => value + 1)}>
                {loading ? '读取财务中…' : '刷新财务'}
              </button>
            </>
          )}
        </div>
      </header>
      {viewMode === 'peers' ? (
        <PeerComparisonPanel
          primaryQuery={data?.symbol || query}
          initialQueries={initialPeers}
          onOpenSingleStock={(symbol) => {
            if (symbol && symbol !== query && onSelectQuery) {
              onSelectQuery(symbol);
            } else {
              setViewMode('single');
            }
          }}
        />
      ) : (
        <>
          {annualError && <p className="cr-notice cr-error" role="alert">{annualError}</p>}
          {data?.stale && <p className="cr-notice">正在使用本地缓存{data.refreshError && ' · ' + data.refreshError}</p>}
          {!!data?.warnings.length && <details className="cr-meta"><summary>数据源状态</summary>{data.warnings.map((warning, i) => <p key={i}>{warning}</p>)}</details>}
          {!!data?.coverage.missingYears.length && <p className="cr-meta">十年窗口缺少年度财务 {data.coverage.missingYears.join('、')}</p>}
          {selected != null && <>
            <Financials annual={data?.annual || []} quarterly={data?.quarterly || []} years={years} year={selected} onYear={setYear} />
            <FinancialHighlights highlights={data?.highlights} annual={data?.annual || []} refreshing={loading}
              onRefresh={() => setAnnualRetry((value) => value + 1)} />
            <ValuationBands query={data?.symbol || query} />
            <BusinessStructure years={years} year={selected} annual={data?.annual || []} segments={data?.segments || []} onYear={setYear} />
          </>}
          {!loading && selected == null && !annualError && <p className="cr-notice">当前标的暂无可核对的财务或年报索引。</p>}
          <LocalIntelPanel key={data?.symbol || query} query={data?.symbol || query} replay={false} asOf={null} />
          <section className="cr-section" aria-labelledby="cr-keywords">
            <div className="cr-section-head">
              <h3 id="cr-keywords">财报关键词云</h3>
              {selected != null && <span className="cr-meta">{selected} 财年 / {comparison} 财年</span>}
            </div>
            <details>
              <summary>导入本地年报 PDF</summary>
              <form className="cr-upload" onSubmit={handleUpload}>
                <label>财年<input key={selected} className="input" name="fiscalYear" type="number" min="1900" max="2100"
                  defaultValue={selected ?? new Date().getFullYear() - 1} required /></label>
                <label>语言<select className="select" name="language"><option value="">自动识别</option><option value="zh">中文</option><option value="en">English</option></select></label>
                <label>年报 PDF<input name="pdf" type="file" accept="application/pdf,.pdf" required /></label>
                <button className="btn btn-primary btn-sm" type="submit" disabled={uploading}>{uploading ? '导入中…' : '导入 PDF'}</button>
              </form>
              {uploadMessage && <p className="cr-meta" role="status">{uploadMessage}</p>}
            </details>
            {reports.map((report) => {
              const href = report.availableLocally ? reportPdf(query, report.fiscal_year, report.report_version) : sourceLink(report.source_url);
              return href && <p className="cr-meta" key={report.report_version}><a href={href} target="_blank" rel="noreferrer">{report.report_title}</a></p>;
            })}
            {current?.stale && <p className="cr-meta">正在使用已缓存的词频。</p>}
            {keywordError && <p className="cr-notice cr-error" role="alert">{keywordError} <button className="btn btn-sm" type="button" onClick={retryKeywords}>重试</button></p>}
            {!current && !keywordError && selected != null && <p className="cr-meta" role="status">正在分析两个财年的管理层讨论与分析…</p>}
            {reason && <div className="cr-notice" role="status">
              {Object.entries(current?.unavailableYears || {}).length
                ? Object.entries(current?.unavailableYears || {}).map(([period, status]) => <p key={period}>{period} 财年 · {unavailableLabels[status] || status}</p>)
                : unavailableLabels[reason] || reason}
              {reason === 'report_source_unavailable' && <button className="btn btn-sm" type="button" onClick={retryKeywords}>重试</button>}
            </div>}
            {current && !reason && (current.keywords.length
              ? <KeywordCloud key={current.year + ':' + current.compareYear} query={query} result={current} />
              : <p className="cr-meta">两个财年的 MD&A 均可读，当前词表没有命中。</p>)}
          </section>
        </>
      )}
    </div>
  </div>;
}

// Remount before any response for the previous stock can reach the new sheet.
export const CompanyResearchTab: React.FC<{
  query: string;
  replayActive?: boolean;
  asOfDate?: string | null;
  initialView?: 'single' | 'peers';
  initialPeers?: string[];
  onQuickAnalyzeStock?: (queryLabel: string, dimension?: JudgmentDimension) => void;
}> = ({ query, initialView = 'single', initialPeers, onQuickAnalyzeStock, replayActive, asOfDate }) => {
  const replay = useReplay();
  const [activeQuery, setActiveQuery] = useState(query);
  const [activeView, setActiveView] = useState<'single' | 'peers'>(initialView);
  const peersKey = Array.isArray(initialPeers) ? initialPeers.join(',') : '';

  useEffect(() => {
    setActiveQuery(query);
    setActiveView(initialView);
  }, [query, initialView, peersKey]);

  if (replay.isReplaying || replayActive) {
    return <ReplayCompanyResearch key={query} query={query} asOf={replay.isReplaying ? replay.asOfDate : asOfDate ?? null} />;
  }
  return (
    <ResearchSheet
      key={activeQuery}
      query={activeQuery}
      initialView={activeView}
      initialPeers={initialPeers}
      onQuickAnalyzeStock={onQuickAnalyzeStock}
      onSelectQuery={(symbol) => {
        setActiveQuery(symbol);
        setActiveView('single');
      }}
    />
  );
};
