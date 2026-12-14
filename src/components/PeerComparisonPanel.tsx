import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  Info,
  Layers,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Scale,
  X,
} from 'lucide-react';

/* ============================================================================
   P1 可复查同行对照面板 — 自包含类型定义（对齐冻结 API 契约）
   ============================================================================ */

export type PeerCompareMode = 'common_fy' | 'ttm';

export type PeerCompareMetricKey =
  | 'revenue'
  | 'gross_margin_pct'
  | 'ocf'
  | 'net_profit_parent'
  | 'fcf'
  | 'net_margin_pct'
  | 'roe_pct'
  | 'rd_intensity_pct';

export type PeerCompareColumnStatus =
  | 'ok'
  | 'not_disclosed_as_of'
  | 'missing_period'
  | 'missing_financials'
  | 'ttm_incomplete';

export interface PeerCompareFxRateItem {
  rate: number;
  source: string;
  asOf: string;
}

export interface PeerCompareFxPayload {
  baseCurrency: string;
  rates: Record<string, PeerCompareFxRateItem>;
}

export interface PeerCompareMetricDef {
  key: PeerCompareMetricKey;
  label: string;
  kind: 'amount' | 'ratio';
  unitHint: string;
  sortable: boolean;
  sortDisabledReason: string | null;
}

export interface PeerCompareSegmentItem {
  name: string;
  revenue: number | null;
  sharePct: number | null;
  grossMarginPct: number | null;
  currency: string | null;
  sourceRef: string | null;
  sourceUrl: string | null;
  comparisonKey: string | null;
}

export interface PeerCompareColumn {
  symbol: string;
  market: 'CN' | 'HK' | 'US';
  name: string;
  status: PeerCompareColumnStatus;
  statusReason: string | null;
  periodLabel: string;
  periodStart: string | null;
  periodEnd: string | null;
  filingDate: string | null;
  availableOn: string | null;
  filingDateNote: string | null;
  reportingCurrency: string | null;
  tradingCurrency: string | null;
  tradingCurrencySource: string | null;
  metadataGaps: string[];
  accountingBasis: string | null;
  sourceName: string | null;
  sourceRef: string | null;
  sourceUrl: string | null;
  localReport: { fiscalYear: number; version: string; title: string } | null;
  values: Record<string, number | null>;
  convertedValues: Record<string, number | null> | null;
  segments: PeerCompareSegmentItem[];
  segmentBoundaryNote: string | null;
}

export interface PeerCompareResponse {
  ok: true;
  mode: PeerCompareMode;
  asOfDate: string | null;
  commonFiscalYear: number | null;
  availableCommonYears: number[];
  fiscalEndGapDays: number | null;
  fiscalEndGapWarning: string | null;
  currencies: string[];
  sameReportingCurrency: boolean;
  fxApplied: PeerCompareFxPayload | null;
  completeness: {
    status: 'ready' | 'partial' | 'insufficient';
    completenessPct: number;
    comparableCompanyCount: number;
    expectedCompanyCount: number;
    filledCells: number;
    totalCells: number;
    warnings: string[];
  };
  metrics: PeerCompareMetricDef[];
  columns: PeerCompareColumn[];
  segmentComparisons: Array<{
    key: string;
    label: string;
    values: Array<{
      symbol: string;
      name: string;
      revenue: number | null;
      currency: string | null;
      sourceUrl: string | null;
    }>;
  }>;
  errors: Array<{ query: string; error: string }>;
  disclaimer: string;
}

export interface PeerComparisonPanelProps {
  initialQueries?: string[];
  primaryQuery?: string;
  onOpenSingleStock?: (symbol: string) => void;
}

interface FxDraftRow {
  rate: string;
  source: string;
  asOf: string;
}

interface SortState {
  metricKey: PeerCompareMetricKey;
  direction: 'desc' | 'asc';
}

/* ============================================================================
   局部样式（复用全站 4 主题 CSS 变量与 Operate 终端高密度扁平美学）
   ============================================================================ */

const PANEL_STYLES = `
.pc-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--text);
  font: 13px/1.5 var(--font-sans);
  min-width: 0;
}
.pc-root *, .pc-root *::before, .pc-root *::after {
  box-sizing: border-box;
}
.pc-card {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  overflow: hidden;
  min-width: 0;
}
.pc-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
}
.pc-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.pc-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.pc-controls {
  padding: 11px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--bg-elev);
}
.pc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
}
.pc-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  flex: 1 1 280px;
  min-width: 0;
}
.pc-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-strong);
  background: var(--bg-soft);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
}
.pc-tag-primary {
  border-color: color-mix(in srgb, var(--navy) 45%, var(--border));
  background: var(--navy-soft);
  color: var(--navy);
}
.pc-tag-rm {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 1px;
  border-radius: 3px;
}
.pc-tag-rm:hover {
  color: var(--crimson);
  background: var(--crimson-soft);
}
.pc-add-form {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pc-input {
  height: 29px;
  padding: 0 9px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  min-width: 0;
}
.pc-input:focus {
  border-color: var(--navy);
  outline: none;
}
.pc-select {
  height: 29px;
  padding: 0 8px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
}
.pc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 29px;
  padding: 0 10px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.pc-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--navy);
}
.pc-btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}
.pc-btn-primary {
  background: var(--navy);
  border-color: var(--navy);
  color: #ffffff;
}
.pc-btn-primary:hover:not(:disabled) {
  background: var(--navy-light);
  border-color: var(--navy-light);
}
[data-theme="dark"] .pc-btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
[data-theme="dark"] .pc-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
  border-color: #1d4ed8;
}
html[data-ui-theme="tv_dark"] .pc-btn-primary {
  background: #2962ff;
  border-color: #2962ff;
  color: #ffffff;
}
html[data-ui-theme="tv_dark"] .pc-btn-primary:hover:not(:disabled) {
  background: #1e53e5;
  border-color: #1e53e5;
}
html[data-ui-theme="tv_light"] .pc-btn-primary {
  background: #1e4ed8;
  border-color: #1e4ed8;
  color: #ffffff;
}
html[data-ui-theme="tv_light"] .pc-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
  border-color: #1d4ed8;
}
.pc-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--text-secondary);
}
.pc-btn-ghost:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border);
  color: var(--text);
}
.pc-seg {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  overflow: hidden;
  background: var(--bg);
}
.pc-seg-btn {
  height: 27px;
  padding: 0 10px;
  border: none;
  border-right: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.pc-seg-btn:last-child {
  border-right: none;
}
.pc-seg-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.pc-seg-btn.active {
  background: var(--navy-soft);
  color: var(--navy);
}
.pc-field-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}
.pc-banners {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pc-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--bg-soft);
  font-size: 12px;
  line-height: 1.5;
}
.pc-banner-amber {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--border));
  background: color-mix(in srgb, var(--amber) 10%, var(--bg-elev));
  color: var(--text);
}
.pc-banner-crimson {
  border-color: color-mix(in srgb, var(--crimson) 45%, var(--border));
  background: color-mix(in srgb, var(--crimson) 10%, var(--bg-elev));
  color: var(--text);
}
.pc-banner-emerald {
  border-color: color-mix(in srgb, var(--emerald) 38%, var(--border));
  background: color-mix(in srgb, var(--emerald) 8%, var(--bg-elev));
  color: var(--text);
}
.pc-banner-navy {
  border-color: color-mix(in srgb, var(--navy) 35%, var(--border));
  background: color-mix(in srgb, var(--navy) 7%, var(--bg-elev));
  color: var(--text);
}
.pc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--text-secondary);
}
.pc-badge-navy {
  border-color: color-mix(in srgb, var(--navy) 35%, var(--border));
  background: var(--navy-soft);
  color: var(--navy);
}
.pc-badge-emerald {
  border-color: color-mix(in srgb, var(--emerald) 35%, var(--border));
  background: var(--emerald-soft);
  color: var(--emerald);
}
.pc-badge-amber {
  border-color: color-mix(in srgb, var(--amber) 40%, var(--border));
  background: var(--amber-soft);
  color: var(--amber);
}
.pc-badge-crimson {
  border-color: color-mix(in srgb, var(--crimson) 40%, var(--border));
  background: var(--crimson-soft);
  color: var(--crimson);
}
.pc-badge-teal {
  border-color: color-mix(in srgb, var(--teal) 35%, var(--border));
  background: var(--teal-soft);
  color: var(--teal);
}
.pc-table-wrap {
  overflow-x: auto;
  width: 100%;
}
.pc-table {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
  min-width: 640px;
}
.pc-table th,
.pc-table td {
  padding: 9px 11px;
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  vertical-align: top;
}
.pc-table th:last-child,
.pc-table td:last-child {
  border-right: none;
}
.pc-table thead th {
  background: var(--bg-soft);
  text-align: left;
  font-weight: 600;
}
.pc-col-metric {
  width: 196px;
  min-width: 180px;
  position: sticky;
  left: 0;
  z-index: 2;
  background: var(--bg-elev);
}
.pc-table thead th.pc-col-metric {
  background: var(--bg-soft);
  z-index: 3;
}
.pc-col-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 168px;
}
@media (max-width: 640px) {
  .pc-table {
    table-layout: fixed;
    min-width: 0;
    width: max(100%, calc(104px + var(--pc-columns) * min(240px, 58vw)));
  }
  .pc-col-head { min-width: 0; }
  .pc-table .pc-col-metric { min-width: 104px; width: 104px; }
  .pc-table th, .pc-table td { padding: 7px; }
}
.pc-stock-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--navy);
  font-size: 13px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
  text-align: left;
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}
.pc-stock-btn:hover {
  text-decoration: underline;
}
.pc-meta-line {
  font-size: 11px;
  overflow-wrap: anywhere;
  color: var(--text-secondary);
  line-height: 1.4;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  align-items: center;
}
.pc-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--navy);
  font-size: 11px;
  font-weight: 600;
  text-decoration: none;
}
.pc-link:hover {
  text-decoration: underline;
}
.pc-sort-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  font-weight: 700;
  font-family: inherit;
  padding: 2px 5px;
  margin: -2px -5px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  text-align: left;
}
.pc-sort-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border);
  color: var(--navy);
}
.pc-sort-btn.active {
  background: var(--navy-soft);
  color: var(--navy);
  border-color: color-mix(in srgb, var(--navy) 35%, transparent);
}
.pc-sort-btn:disabled {
  cursor: not-allowed;
  color: var(--text-secondary);
}
.pc-cell-val {
  text-align: right;
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}
.pc-cell-muted {
  color: var(--text-muted);
  font-weight: 400;
}
.pc-cell-highlight {
  background: color-mix(in srgb, var(--navy) 7%, transparent);
}
.pc-cell-sub {
  margin-top: 2px;
  font-size: 11px;
  font-weight: 500;
  color: var(--teal);
  font-family: var(--font-mono);
}
.pc-rank-pill {
  display: inline-block;
  margin-left: 5px;
  padding: 0 5px;
  border-radius: 3px;
  background: var(--navy-soft);
  color: var(--navy);
  font-size: 10px;
  font-weight: 700;
}
.pc-fx-toggle {
  width: 100%;
  border: none;
  background: transparent;
  padding: 9px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--text);
  font-size: 12.5px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
}
.pc-fx-toggle:hover {
  background: var(--bg-hover);
}
.pc-fx-body {
  padding: 12px 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: color-mix(in srgb, var(--bg-soft) 50%, var(--bg-elev));
}
.pc-fx-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: 10px;
}
.pc-fx-row {
  padding: 9px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg-elev);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.pc-seg-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: 10px;
  padding: 12px 14px;
}
.pc-seg-col {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg);
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.pc-seg-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-top: 6px;
  border-top: 1px dashed var(--border);
}
.pc-seg-bar-track {
  width: 100%;
  height: 5px;
  border-radius: 99px;
  background: var(--bg-soft);
  overflow: hidden;
}
.pc-seg-bar-fill {
  height: 100%;
  border-radius: 99px;
  background: var(--navy);
}
.pc-disclaimer {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.5;
  padding: 2px 2px 0;
}
.pc-spin {
  animation: pc-rotate 1s linear infinite;
}
@keyframes pc-rotate {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
`;

/* ============================================================================
   纯工具函数
   ============================================================================ */

const MAX_PEERS = 10;
const DEMO_PAIR = ['AMAT.US', 'KLAC.US'];
const CORE_METRICS = new Set<PeerCompareMetricKey>(['revenue', 'gross_margin_pct', 'ocf']);

const STATUS_LABELS: Record<PeerCompareColumnStatus, string> = {
  ok: '可比就绪',
  not_disclosed_as_of: '截至研究日未披露',
  missing_period: '缺少该报告期',
  missing_financials: '暂无财报记录',
  ttm_incomplete: '近4季不完整',
};

function normalizeQueryList(primaryQuery?: string, initialQueries?: string[]): string[] {
  const raw: string[] = [];
  if (primaryQuery && primaryQuery.trim()) raw.push(primaryQuery.trim());
  if (Array.isArray(initialQueries)) {
    for (const q of initialQueries) {
      if (q && q.trim()) raw.push(q.trim());
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const key = item.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= MAX_PEERS) break;
  }
  return out;
}

function splitBatchQueries(input: string): string[] {
  return input
    .split(/[\s,，;；、/|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function safeExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function buildLocalPdfUrl(symbol: string, report: { fiscalYear: number; version: string }): string {
  const params = new URLSearchParams({
    query: symbol,
    year: String(report.fiscalYear),
    version: report.version,
  });
  return `/api/company/report-pdf?${params.toString()}`;
}

function fmtAmountYi(value: number | null | undefined, currency?: string | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const yi = value / 1e8;
  const formatted = yi.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${formatted} 亿 ${currency}` : `${formatted} 亿`;
}

function fmtPct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(2)}%`;
}

function sortValue(column: PeerCompareColumn, metric: PeerCompareMetricDef, sameCurrency: boolean) {
  if (column.status !== 'ok' || !metric.sortable) return null;
  const value = metric.kind === 'amount' && !sameCurrency
    ? column.convertedValues?.[metric.key]
    : column.values[metric.key];
  return value != null && Number.isFinite(value) ? value : null;
}

async function fetchPeerCompare(
  body: {
    queries: string[];
    mode: PeerCompareMode;
    fiscalYear: number | null;
    asOfDate: string | null;
    fxRates: PeerCompareFxPayload | null;
  },
  signal: AbortSignal
): Promise<PeerCompareResponse> {
  const resp = await fetch('/api/company/peer-compare', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-SRW-Client': 'workbench',
    },
    body: JSON.stringify(body),
    signal,
  });
  const payload = await resp.json().catch(() => null);
  if (!resp.ok || !payload || payload.ok !== true) {
    throw new Error(payload?.error || payload?.message || `同行对照接口暂不可用 (${resp.status})`);
  }
  return payload as PeerCompareResponse;
}

/* ============================================================================
   主组件
   ============================================================================ */

export const PeerComparisonPanel: React.FC<PeerComparisonPanelProps> = ({
  initialQueries,
  primaryQuery,
  onOpenSingleStock,
}) => {
  // 解耦外部 initialQueries 切换与异步解析的 primaryQuery：
  // 仅当 initialQueries 真正切换时整组重置并清空旧汇率/研究日/模式；
  // 仅 primaryQuery 异步从名称解析为代码时，原地替换或去重补入，绝不覆盖用户手工追加标的。
  const initialQueriesSignature = useMemo(
    () =>
      normalizeQueryList(undefined, initialQueries)
        .map((q) => q.toUpperCase())
        .join('|'),
    [initialQueries]
  );
  const normalizedPrimary = useMemo(() => (primaryQuery ? primaryQuery.trim() : ''), [primaryQuery]);

  const [queries, setQueries] = useState<string[]>(() => normalizeQueryList(primaryQuery, initialQueries));
  const fiscalYearsList = React.useId();
  const [inputValue, setInputValue] = useState('');
  const [mode, setMode] = useState<PeerCompareMode>('common_fy');
  const [fiscalYear, setFiscalYear] = useState<number | null>(null);
  const [asOfDate, setAsOfDate] = useState<string>('');
  const [refreshTick, setRefreshTick] = useState(0);

  // 手动汇率参考栏（默认折叠，绝不覆盖原币原值）
  const [fxOpen, setFxOpen] = useState(false);
  const [fxBaseCurrency, setFxBaseCurrency] = useState<string>('USD');
  const [fxDrafts, setFxDrafts] = useState<Record<string, FxDraftRow>>({});
  const [appliedFx, setAppliedFx] = useState<PeerCompareFxPayload | null>(null);
  const [fxFormError, setFxFormError] = useState<string | null>(null);

  // 排序状态
  const [sortState, setSortState] = useState<SortState | null>(null);
  const [showOtherMetrics, setShowOtherMetrics] = useState(false);

  // 请求状态
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PeerCompareResponse | null>(null);
  const [cachedCommonYears, setCachedCommonYears] = useState<number[]>([]);

  const prevInitialQueriesSigRef = useRef<string>(initialQueriesSignature);
  const prevPrimaryRef = useRef<string>(normalizedPrimary);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  // 1) 父级/产业链切换同行组（initialQueries 变化）时整组重置并清空旧组状态
  useEffect(() => {
    if (initialQueriesSignature === prevInitialQueriesSigRef.current) return;
    prevInitialQueriesSigRef.current = initialQueriesSignature;
    prevPrimaryRef.current = normalizedPrimary;
    const next = normalizeQueryList(normalizedPrimary, initialQueries);
    setQueries(next);
    setMode('common_fy');
    setFiscalYear(null);
    setAsOfDate('');
    setAppliedFx(null);
    setFxDrafts({});
    setFxFormError(null);
    setFxOpen(false);
    setSortState(null);
    setData(null);
    setCachedCommonYears([]);
    setError(null);
  }, [initialQueriesSignature, initialQueries, normalizedPrimary]);

  // 2) 单公司弹窗内 primaryQuery 异步从名称解析为规范代码时，原地替换首项或去重补入，保留用户手工追加的同行标的
  useEffect(() => {
    const prevPrimary = prevPrimaryRef.current;
    if (normalizedPrimary.toUpperCase() === prevPrimary.toUpperCase()) return;
    prevPrimaryRef.current = normalizedPrimary;
    if (!normalizedPrimary) return;

    setQueries((prev) => {
      const nextUpper = normalizedPrimary.toUpperCase();
      const prevUpper = prevPrimary.toUpperCase();

      if (prev.length === 0) return [normalizedPrimary];

      const prevIdx = prevUpper ? prev.findIndex((q) => q.toUpperCase() === prevUpper) : -1;
      if (prevIdx >= 0) {
        const replaced = prev.map((q, idx) => (idx === prevIdx ? normalizedPrimary : q));
        const seen = new Set<string>();
        return replaced.filter((q) => {
          const key = q.toUpperCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      // 若此前无 primaryQuery（初次延迟到达），去重补入首位，不丢弃已有手工标的
      if (!prevUpper) {
        if (prev.some((q) => q.toUpperCase() === nextUpper)) return prev;
        return [normalizedPrimary, ...prev].slice(0, MAX_PEERS);
      }

      return prev;
    });
  }, [normalizedPrimary]);

  // 请求同行对照数据（内置 AbortController 防快速切换竞态，卸载时自动清理）
  useEffect(() => {
    abortRef.current?.abort();
    if (queries.length === 0) {
      setData(null);
      setCachedCommonYears([]);
      setSortState(null);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    // 切换研究日/模式/标的发起新请求时立即清空旧数据与排序，避免加载期间展示旧研究日表格
    setData(null);
    setSortState(null);
    setLoading(true);
    setError(null);

    fetchPeerCompare(
      {
        queries,
        mode,
        fiscalYear: mode === 'common_fy' ? fiscalYear : null,
        asOfDate: asOfDate.trim() ? asOfDate.trim() : null,
        fxRates: appliedFx,
      },
      controller.signal
    )
      .then((res) => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setData(res);
        setCachedCommonYears(res.availableCommonYears || []);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        // 请求失败时立即清空旧对照表与排序状态，防止用户误把旧研究日/旧模式数据当成当前结果排序
        setData(null);
        setSortState(null);
        setError(err instanceof Error && err.message ? err.message : '同行对照加载失败，请稍后重试。');
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [queries, mode, fiscalYear, asOfDate, appliedFx, refreshTick]);

  // 若排序指标在新返回结果中变为不可排序，自动清除排序状态
  useEffect(() => {
    if (!data || !sortState) return;
    const matched = data.metrics.find((m) => m.key === sortState.metricKey);
    if (!matched || !matched.sortable) {
      setSortState(null);
    }
  }, [data, sortState]);

  // 根据报告币列表同步汇率草稿行
  const foreignCurrencies = useMemo(() => {
    const list = data?.currencies || [];
    return list.filter((c) => c && c.toUpperCase() !== fxBaseCurrency.toUpperCase());
  }, [data?.currencies, fxBaseCurrency]);

  useEffect(() => {
    if (foreignCurrencies.length === 0) return;
    setFxDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const cur of foreignCurrencies) {
        if (!next[cur]) {
          next[cur] = {
            rate: appliedFx?.rates?.[cur]?.rate != null ? String(appliedFx.rates[cur].rate) : '',
            source: appliedFx?.rates?.[cur]?.source || '',
            asOf: appliedFx?.rates?.[cur]?.asOf || '',
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [foreignCurrencies, appliedFx]);

  const handleAddQueries = useCallback(
    (rawInput: string) => {
      const incoming = splitBatchQueries(rawInput);
      if (incoming.length === 0) return;
      setQueries((prev) => {
        const seen = new Set(prev.map((q) => q.toUpperCase()));
        const next = [...prev];
        for (const item of incoming) {
          const key = item.toUpperCase();
          if (seen.has(key)) continue;
          if (next.length >= MAX_PEERS) break;
          seen.add(key);
          next.push(item);
        }
        return next;
      });
      setInputValue('');
      setFiscalYear(null);
    },
    []
  );

  const handleRemoveQuery = useCallback((target: string) => {
    setQueries((prev) => prev.filter((q) => q.toUpperCase() !== target.toUpperCase()));
    setFiscalYear(null);
  }, []);

  const handleLoadDemo = useCallback(() => {
    setQueries([...DEMO_PAIR]);
    setMode('common_fy');
    setFiscalYear(2025);
    setAsOfDate('');
    setAppliedFx(null);
    setFxDrafts({});
    setFxFormError(null);
    setFxOpen(false);
    setSortState(null);
  }, []);

  const handleToggleSort = useCallback((metric: PeerCompareMetricDef) => {
    if (!metric.sortable || loading || Boolean(error)) return;
    setSortState((prev) => {
      if (!prev || prev.metricKey !== metric.key) {
        return { metricKey: metric.key, direction: 'desc' };
      }
      if (prev.direction === 'desc') {
        return { metricKey: metric.key, direction: 'asc' };
      }
      return null;
    });
  }, [loading, error]);

  const handleApplyFx = useCallback(() => {
    setFxFormError(null);
    if (foreignCurrencies.length === 0) {
      setFxFormError('当前所选标的均为同一报告币，无需设置跨币折算参考。');
      return;
    }
    const rates: Record<string, PeerCompareFxRateItem> = {};
    for (const cur of foreignCurrencies) {
      const draft = fxDrafts[cur] || { rate: '', source: '', asOf: '' };
      const rateNum = Number(draft.rate);
      if (!Number.isFinite(rateNum) || rateNum <= 0) {
        setFxFormError(`请为 ${cur} 填写大于 0 的有效汇率数值（1 ${cur} = ? ${fxBaseCurrency}）。`);
        return;
      }
      if (!draft.source.trim()) {
        setFxFormError(`请为 ${cur} 注明汇率来源（如「中国外汇交易中心」或「央行中间价」）。`);
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.asOf.trim())) {
        setFxFormError(`请为 ${cur} 选择有效的汇率日期（YYYY-MM-DD）。`);
        return;
      }
      if (asOfDate && draft.asOf > asOfDate) {
        setFxFormError(`${cur} 汇率日期晚于研究截止日 ${asOfDate}。`);
        return;
      }
      rates[cur] = {
        rate: rateNum,
        source: draft.source.trim(),
        asOf: draft.asOf.trim(),
      };
    }
    setAppliedFx({
      baseCurrency: fxBaseCurrency,
      rates,
    });
  }, [foreignCurrencies, fxDrafts, fxBaseCurrency, asOfDate]);

  const handleClearFx = useCallback(() => {
    setAppliedFx(null);
    setFxFormError(null);
  }, []);

  // 按当前有效排序列重排公司列（不可比或空值始终沉底到最右）
  const orderedColumns = useMemo(() => {
    const cols = data?.columns || [];
    if (!sortState || !data) return cols;
    const metric = data.metrics.find((m) => m.key === sortState.metricKey);
    if (!metric || !metric.sortable) return cols;

    return [...cols].sort((a, b) => {
      const va = sortValue(a, metric, data.sameReportingCurrency);
      const vb = sortValue(b, metric, data.sameReportingCurrency);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return sortState.direction === 'desc' ? vb - va : va - vb;
    });
  }, [data, sortState]);

  // 排序激活时计算各列排名映射
  const activeRankMap = useMemo(() => {
    const map = new Map<string, number>();
    if (!sortState || !data) return map;
    const metric = data.metrics.find((m) => m.key === sortState.metricKey);
    if (!metric || !metric.sortable) return map;
    let rank = 0;
    let previousValue: number | null = null;
    for (const [index, col] of orderedColumns.entries()) {
      const val = sortValue(col, metric, data.sameReportingCurrency);
      if (val != null) {
        if (val !== previousValue) rank = index + 1;
        map.set(col.symbol, rank);
        previousValue = val;
      }
    }
    return map;
  }, [orderedColumns, sortState, data]);

  const completenessBadgeClass = useMemo(() => {
    const st = data?.completeness.status;
    if (st === 'ready') return 'pc-badge pc-badge-emerald';
    if (st === 'partial') return 'pc-badge pc-badge-amber';
    return 'pc-badge pc-badge-crimson';
  }, [data?.completeness.status]);

  const hasFiscalGapAlert = Boolean(
    data && ((data.fiscalEndGapDays != null && data.fiscalEndGapDays > 31) || data.fiscalEndGapWarning)
  );

  const hasCrossCurrency = Boolean(data && !data.sameReportingCurrency && data.currencies.length > 1);
  const allCurrenciesKnown = Boolean(data?.columns.length && data.columns.every(col => col.reportingCurrency));
  const sortableCoreCount = data?.metrics.filter(metric => CORE_METRICS.has(metric.key) && metric.sortable).length ?? 0;
  const visibleMetrics = (data?.metrics ?? []).filter(metric => showOtherMetrics || CORE_METRICS.has(metric.key));

  return (
    <div className="pc-root" style={{ '--pc-columns': orderedColumns.length } as React.CSSProperties}>
      <style>{PANEL_STYLES}</style>

      {/* 1. 顶部标的栏与口径控制区 */}
      <section className="pc-card" aria-label="同行对照控制栏">
        <div className="pc-head">
          <div className="pc-title-wrap">
            <h3 className="pc-title">
              <Scale size={15} color="var(--navy)" />
              同行财报对照
            </h3>
            {data && (
              <span className={completenessBadgeClass}>
                证据完整度 {data.completeness.completenessPct.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pc-btn"
              onClick={handleLoadDemo}
              title="一键载入美股半导体设备龙头对照样例，核验财年错位与原文披露日"
            >
              AMAT / KLAC · FY2025
            </button>
            <button
              type="button"
              className="pc-btn"
              disabled={loading || queries.length === 0}
              onClick={() => setRefreshTick((v) => v + 1)}
            >
              <RefreshCw size={13} className={loading ? 'pc-spin' : ''} />
              刷新
            </button>
          </div>
        </div>

        <div className="pc-controls">
          {/* 标的标签栏 */}
          <div className="pc-row">
            <div className="pc-tags" aria-label="已选对照标的">
              {queries.length === 0 ? (
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  请添加 2–10 只标的（支持 A股/港股/美股代码或简称），或点击右上角载入示例。
                </span>
              ) : (
                queries.map((q, idx) => (
                  <span
                    key={q}
                    className={`pc-tag ${idx === 0 && primaryQuery && q.toUpperCase() === primaryQuery.toUpperCase() ? 'pc-tag-primary' : ''}`}
                  >
                    <span>{q}</span>
                    <button
                      type="button"
                      className="pc-tag-rm"
                      aria-label={`移除 ${q}`}
                      title={`移除 ${q}`}
                      onClick={() => handleRemoveQuery(q)}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))
              )}
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {queries.length}/{MAX_PEERS}
              </span>
            </div>

            <form
              className="pc-add-form"
              onSubmit={(e) => {
                e.preventDefault();
                handleAddQueries(inputValue);
              }}
            >
              <input
                className="pc-input"
                style={{ width: 210 }}
                placeholder="输入代码/简称，逗号分隔可批量"
                aria-label="添加同行代码或简称"
                value={inputValue}
                disabled={queries.length >= MAX_PEERS}
                onChange={(e) => setInputValue(e.target.value)}
              />
              <button
                type="submit"
                className="pc-btn pc-btn-primary"
                disabled={!inputValue.trim() || queries.length >= MAX_PEERS}
              >
                <Plus size={13} />
                添加标的
              </button>
            </form>
          </div>

          {/* 模式、财年与研究日防后见控制 */}
          <div className="pc-row" style={{ paddingTop: 8, borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div className="pc-seg" role="group" aria-label="报告期对齐模式">
                <button
                  type="button"
                  className={`pc-seg-btn ${mode === 'common_fy' ? 'active' : ''}`}
                  onClick={() => setMode('common_fy')}
                >
                  共同财年
                </button>
                <button
                  type="button"
                  className={`pc-seg-btn ${mode === 'ttm' ? 'active' : ''}`}
                  onClick={() => setMode('ttm')}
                >
                  近4季滚动(TTM)
                </button>
              </div>

              {mode === 'common_fy' ? (
                <form className="pc-field-inline" onSubmit={(event) => {
                  event.preventDefault();
                  const year = new FormData(event.currentTarget).get('fiscalYear');
                  setFiscalYear(year ? Number(year) : null);
                }}>
                  <label className="pc-field-inline">
                    财年
                    <input
                      key={fiscalYear ?? 'auto'}
                      className="pc-input mono" style={{ width: '8em' }}
                      name="fiscalYear" type="number" min="1900" max="2100" step="1"
                      list={fiscalYearsList} defaultValue={fiscalYear ?? ''} placeholder="自动共同财年"
                    />
                  </label>
                  <datalist id={fiscalYearsList}>
                    {(data?.availableCommonYears ?? cachedCommonYears).map((yr) => (
                      <option key={yr} value={yr}>FY{yr}</option>
                    ))}
                  </datalist>
                  <button className="pc-btn" type="submit">应用财年</button>
                </form>
              ) : (
                <span className="pc-badge pc-badge-teal">
                  按最近连续 4 个单季度滚动聚合（不足 4 季不补零）
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <label
                className="pc-field-inline"
                title="设定历史研究日后，晚于该日期披露的财报将被自动过滤，用于检验历史时点可见口径"
              >
                <span>研究日截止</span>
                <input
                  type="date"
                  className="pc-input mono"
                  value={asOfDate}
                  onChange={(e) => setAsOfDate(e.target.value)}
                />
              </label>
              {asOfDate && (
                <button
                  type="button"
                  className="pc-btn pc-btn-ghost"
                  onClick={() => setAsOfDate('')}
                  title="清空研究日，恢复使用最新已披露财报"
                >
                  清除日期
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 2. 口径告警与状态横幅 */}
      {queries.length === 1 && (
        <div className="pc-banner pc-banner-navy">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Info size={14} color="var(--navy)" />
            再添加一家同行即可对照，也可载入 AMAT / KLAC 的 FY2025 年报。
          </span>
        </div>
      )}

      {error && (
        <div className="pc-banner pc-banner-crimson" role="alert">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={14} color="var(--crimson)" />
            {error}
          </span>
          <button type="button" className="pc-btn" onClick={() => setRefreshTick((v) => v + 1)}>
            重试
          </button>
        </div>
      )}

      {data && (
        <div className="pc-banners">
          {/* 财年结日差 > 31 天醒目警示 */}
          {hasFiscalGapAlert && (
            <div className="pc-banner pc-banner-amber" role="status">
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <AlertTriangle size={15} color="var(--amber)" style={{ marginTop: 2, flexShrink: 0 }} />
                <div>
                  <strong style={{ color: 'var(--amber)' }}>
                    财年结日错位警示
                    {data.fiscalEndGapDays != null ? `（组内最大相差 ${data.fiscalEndGapDays} 天）` : ''}
                  </strong>
                  <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
                    {data.fiscalEndGapWarning ||
                      '不同公司的财年结日相隔超过 31 天，横向对比周期拐点或景气变化时建议切换「近4季滚动(TTM)」对齐窗口。'}
                  </div>
                </div>
              </div>
              {mode === 'common_fy' && (
                <button
                  type="button"
                  className="pc-btn"
                  style={{ borderColor: 'var(--amber)', color: 'var(--amber)' }}
                  onClick={() => setMode('ttm')}
                >
                  切换至近4季滚动(TTM)
                </button>
              )}
            </div>
          )}

          {/* 完整度、币种与研究日摘要条 */}
          <div
            className={`pc-banner ${
              data.completeness.status === 'insufficient'
                ? 'pc-banner-crimson'
                : data.completeness.status === 'partial' || hasCrossCurrency
                ? 'pc-banner-amber'
                : 'pc-banner-emerald'
            }`}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700 }}>
                {data.completeness.status === 'ready' ? (
                  <CheckCircle2 size={14} color="var(--emerald)" />
                ) : (
                  <AlertTriangle
                    size={14}
                    color={data.completeness.status === 'insufficient' ? 'var(--crimson)' : 'var(--amber)'}
                  />
                )}
                {data.mode === 'common_fy'
                  ? data.commonFiscalYear
                    ? fiscalYear != null && !data.availableCommonYears.includes(data.commonFiscalYear)
                      ? `指定财年：FY${data.commonFiscalYear}（无共同财年交集）`
                      : `共同财年：FY${data.commonFiscalYear}`
                    : '无共同财年，按各列已披露期间展示'
                  : '近4季滚动(TTM) 对齐'}
              </span>
              <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                已核指标格 {data.completeness.filledCells}/{data.completeness.totalCells}（{data.metrics.length} 项 × {data.completeness.expectedCompanyCount} 家）
              </span>
              {data.asOfDate && (
                <span className="pc-badge pc-badge-navy">
                  研究日过滤：≤ {data.asOfDate} 已披露
                </span>
              )}
              {hasCrossCurrency ? (
                <span className="pc-badge pc-badge-amber">
                  <Lock size={11} />
                  跨报告币（{data.currencies.join(' / ')}）· 金额默认原币并列
                  {data.fxApplied ? ` · 已启 ${data.fxApplied.baseCurrency} 折算参考` : ' · 已暂停金额直接排序'}
                </span>
              ) : data.currencies.length === 1 ? (
                <span className="pc-badge">{allCurrenciesKnown ? '报告币一致' : '已知报告币'} · {data.currencies[0]}</span>
              ) : null}
            </div>

            {hasCrossCurrency && !fxOpen && (
              <button type="button" className="pc-btn" onClick={() => setFxOpen(true)}>
                展开手动汇率参考
              </button>
            )}
          </div>

          {/* 告警列表与失败标的 */}
          {(data.completeness.warnings.length > 0 || data.errors.length > 0) && (
            <div className="pc-banner">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
                {data.completeness.warnings.map((w, idx) => (
                  <div key={`w-${idx}`} style={{ display: 'flex', alignItems: 'baseline', gap: 6, color: 'var(--text-secondary)' }}>
                    <span className="cockpit-dot cockpit-dot-amber" />
                    <span>{w}</span>
                  </div>
                ))}
                {data.errors.map((e, idx) => (
                  <div key={`e-${idx}`} style={{ display: 'flex', alignItems: 'baseline', gap: 6, color: 'var(--crimson)' }}>
                    <span className="cockpit-dot cockpit-dot-crimson" />
                    <span>
                      <strong>{e.query}</strong>：{e.error}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 3. 核心可复查指标对照主表 */}
      <section className="pc-card" aria-label="核心财务指标对照表">
        <div className="pc-head">
          <div className="pc-title-wrap">
            <h4 className="pc-title">核心指标并排对照</h4>
            {data && <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {sortableCoreCount ? `核心指标可排序 ${sortableCoreCount}/3 项` : '核心指标均暂停排序'}
            </span>}
            {data?.metrics.some(metric => !CORE_METRICS.has(metric.key)) && (
              <button type="button" className="pc-btn pc-btn-ghost" aria-expanded={showOtherMetrics}
                onClick={() => {
                  setShowOtherMetrics(!showOtherMetrics);
                  if (sortState && !CORE_METRICS.has(sortState.metricKey)) setSortState(null);
                }}>
                {showOtherMetrics ? '收起其他指标' : '展开其他指标'}
              </button>
            )}
          </div>
          {sortState && (
            <button type="button" className="pc-btn pc-btn-ghost" onClick={() => setSortState(null)}>
              恢复默认顺序
            </button>
          )}
        </div>

        {loading && !data ? (
          <div style={{ padding: '32px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
            <Loader2 size={16} className="pc-spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
            正在核对各标财报期间、披露日与币种口径…
          </div>
        ) : error && !data ? (
          <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--crimson)', fontSize: 12.5 }}>
            当前筛选条件下对照请求失败，已清空旧表并暂停排序以防口径错配；请调整条件或点击上方「重试」。
          </div>
        ) : !data || orderedColumns.length === 0 ? (
          <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
            暂无同行对照数据。请添加标的，或载入 AMAT / KLAC 的 FY2025 年报。
          </div>
        ) : (
          <div className="pc-table-wrap">
            <table className="pc-table">
              <thead>
                <tr>
                  <th className="pc-col-metric">
                    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>指标与排序口径</div>
                    <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)', marginTop: 2 }}>
                      显示 {visibleMetrics.length} 项指标
                    </div>
                  </th>
                  {orderedColumns.map((col) => {
                    const extUrl = safeExternalUrl(col.sourceUrl);
                    const tradingUrl = safeExternalUrl(col.tradingCurrencySource);
                    const pdfUrl = col.localReport ? buildLocalPdfUrl(col.symbol, col.localReport) : null;
                    const currMismatch =
                      col.reportingCurrency &&
                      col.tradingCurrency &&
                      col.reportingCurrency.toUpperCase() !== col.tradingCurrency.toUpperCase();

                    return (
                      <th key={col.symbol}>
                        <div className="pc-col-head">
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                            {onOpenSingleStock ? (
                              <button
                                type="button"
                                className="pc-stock-btn"
                                onClick={() => onOpenSingleStock(col.symbol)}
                                title={`打开 ${col.name} (${col.symbol}) 单公司深度财报`}
                              >
                                <span>{col.name || col.symbol}</span>
                                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 500 }}>
                                  {col.symbol}
                                </span>
                              </button>
                            ) : (
                              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                                {col.name || col.symbol}{' '}
                                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 500 }}>
                                  {col.symbol}
                                </span>
                              </span>
                            )}
                            <span className="pc-badge">{col.market}</span>
                          </div>

                          {/* 状态标签 */}
                          {col.status !== 'ok' && (
                            <div
                              className="pc-badge pc-badge-crimson"
                              style={{ whiteSpace: 'normal', alignSelf: 'flex-start' }}
                              title={col.statusReason || STATUS_LABELS[col.status]}
                            >
                              {STATUS_LABELS[col.status]}
                              {col.statusReason ? `：${col.statusReason}` : ''}
                            </div>
                          )}

                          {/* 覆盖期间与披露日 */}
                          <div className="pc-meta-line mono">
                            <strong style={{ color: 'var(--text)' }}>{col.periodLabel || '—'}</strong>
                            <span>{col.periodStart || '起日待核'} 至 {col.periodEnd || '止日待核'}</span>
                          </div>

                          <div className="pc-meta-line">
                            <span>
                              披露日：
                              <span className="mono" style={{ color: col.filingDate ? 'var(--text)' : 'var(--amber)' }}>
                                {col.filingDate || col.filingDateNote || '披露日待核'}
                              </span>
                            </span>
                            {col.availableOn && col.availableOn !== col.filingDate &&
                              <span>本版可用 <span className="mono">{col.availableOn}</span></span>}
                          </div>

                          {/* 报告币 / 交易币双标签 */}
                          <div className="pc-meta-line">
                            <span className={`pc-badge ${currMismatch ? 'pc-badge-amber' : ''}`}>
                              报告币 {col.reportingCurrency || '待核'}
                            </span>
                            <span className="pc-badge">交易币 {col.tradingCurrency || '待核'}</span>
                          </div>
                          {tradingUrl ? (
                            <a href={tradingUrl} className="pc-link" target="_blank" rel="noopener noreferrer">
                              交易币依据 · {new URL(tradingUrl).hostname}
                            </a>
                          ) : col.tradingCurrencySource && <div className="pc-meta-line">交易币依据 · {col.tradingCurrencySource}</div>}
                          {col.metadataGaps?.length > 0 && <div className="pc-meta-line">待核 · {col.metadataGaps.join('、')}</div>}

                          {/* 准则与来源 */}
                          {(col.accountingBasis || col.sourceName) && (
                            <div className="pc-meta-line" style={{ color: 'var(--text-muted)' }}>
                              {[col.accountingBasis, col.sourceName].filter(Boolean).join(' · ')}
                            </div>
                          )}

                          {/* 官方原文 + 本地 PDF 溯源链接 */}
                          <div className="pc-meta-line" style={{ paddingTop: 2 }}>
                              {extUrl && (
                                <a
                                  href={extUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="pc-link"
                                  title={col.sourceRef || '打开官方披露原文'}
                                >
                                  <ExternalLink size={11} />
                                  官方原文
                                </a>
                              )}
                              {!extUrl && !pdfUrl && <span>原文链接待核</span>}
                              {pdfUrl && col.localReport && (
                                <a
                                  href={pdfUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="pc-link"
                                  title={col.localReport.title || `本地存档 FY${col.localReport.fiscalYear}`}
                                >
                                  <FileText size={11} />
                                  本地 PDF
                                </a>
                              )}
                          </div>
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visibleMetrics.map((metric) => {
                  const isSorted = sortState?.metricKey === metric.key;
                  const disabledTitle = metric.sortDisabledReason || '当前口径不可直接排序';

                  return (
                    <tr key={metric.key}>
                      <td className="pc-col-metric">
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <button
                            type="button"
                            className={`pc-sort-btn ${isSorted ? 'active' : ''}`}
                            disabled={!metric.sortable || loading || Boolean(error)}
                            title={
                              loading
                                ? '正在按新筛选条件刷新，暂不可排序'
                                : metric.sortable
                                ? `点击按「${metric.label}」横向排序`
                                : disabledTitle
                            }
                            onClick={() => handleToggleSort(metric)}
                          >
                            <span>{metric.label}</span>
                            <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
                              ({metric.unitHint})
                            </span>
                            {!metric.sortable ? (
                              <Lock size={12} color="var(--amber)" />
                            ) : isSorted ? (
                              sortState.direction === 'desc' ? (
                                <ArrowDown size={12} />
                              ) : (
                                <ArrowUp size={12} />
                              )
                            ) : (
                              <ArrowUpDown size={12} color="var(--text-muted)" />
                            )}
                          </button>
                          {!metric.sortable && metric.sortDisabledReason && (
                            <span style={{ fontSize: 10.5, color: 'var(--amber)', lineHeight: 1.35 }}>
                              {metric.sortDisabledReason}
                            </span>
                          )}
                        </div>
                      </td>

                      {orderedColumns.map((col) => {
                        const rawVal = col.status === 'ok' ? col.values?.[metric.key] : null;
                        const convVal =
                          col.status === 'ok' && metric.kind === 'amount'
                            ? col.convertedValues?.[metric.key]
                            : null;
                        const showConverted =
                          Boolean(data.fxApplied) &&
                          metric.kind === 'amount' &&
                          convVal != null &&
                          Number.isFinite(convVal) &&
                          col.reportingCurrency?.toUpperCase() !== data.fxApplied?.baseCurrency.toUpperCase();
                        const rank = isSorted ? activeRankMap.get(col.symbol) : undefined;

                        return (
                          <td
                            key={`${metric.key}-${col.symbol}`}
                            className={`pc-cell-val ${isSorted && rank === 1 ? 'pc-cell-highlight' : ''} ${
                              rawVal == null ? 'pc-cell-muted' : ''
                            }`}
                          >
                            <div>
                              {metric.kind === 'amount'
                                ? fmtAmountYi(rawVal, rawVal != null ? col.reportingCurrency : null)
                                : fmtPct(rawVal)}
                              {rank != null && <span className="pc-rank-pill">#{rank}</span>}
                            </div>
                            {showConverted && data.fxApplied && (
                              <div className="pc-cell-sub" title="按手动输入汇率计算的辅助参考值，未改动原币原值">
                                折算参考 ≈ {fmtAmountYi(convVal, data.fxApplied.baseCurrency)}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 4. 可折叠手动汇率折算参考栏（不覆盖原币原值） */}
      {data && (
        <section className="pc-card" aria-label="手动汇率折算参考">
          <button
            type="button"
            className="pc-fx-toggle"
            aria-expanded={fxOpen}
            onClick={() => setFxOpen((v) => !v)}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>手动汇率折算参考</span>
              {data.fxApplied ? (
                <span className="pc-badge pc-badge-teal">
                  已启用 {data.fxApplied.baseCurrency} 折算
                </span>
              ) : hasCrossCurrency ? (
                <span className="pc-badge pc-badge-amber">检测到多报告币种，可手填汇率与出处</span>
              ) : (
                <span className="pc-badge">{data.sameReportingCurrency && allCurrenciesKnown ? '报告币一致' : '报告币待核'}</span>
              )}
            </span>
            {fxOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>

          {data.fxApplied && (
            <div className="pc-meta-line" style={{ padding: '0 14px 8px' }}>
              {Object.entries(data.fxApplied.rates).map(([currency, rate]) => (
                <span key={currency}>1 {currency} = {rate.rate} {data.fxApplied!.baseCurrency} · {rate.source} · {rate.asOf}</span>
              ))}
            </div>
          )}
          {fxOpen && (
            <div className="pc-fx-body">
              <div className="pc-row">
                <label className="pc-field-inline">
                  <span>参考基准币</span>
                  <select
                    className="pc-select"
                    value={fxBaseCurrency}
                    onChange={(e) => {
                      setFxBaseCurrency(e.target.value);
                      setAppliedFx(null);
                      setFxDrafts({});
                      setFxFormError(null);
                    }}
                  >
                    <option value="USD">USD（美元）</option>
                    <option value="CNY">CNY（人民币）</option>
                    <option value="HKD">HKD（港币）</option>
                  </select>
                </label>

                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  请填写汇率、来源与报价日。折算参考值列在年报原值下方。
                </span>
              </div>

              {foreignCurrencies.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {data.currencies.length ? `已知报告币均为 ${fxBaseCurrency}，无需换算。` : '报告币待核，暂无法换算。'}
                </div>
              ) : (
                <>
                  <div className="pc-fx-grid">
                    {foreignCurrencies.map((cur) => {
                      const draft = fxDrafts[cur] || { rate: '', source: '', asOf: '' };
                      return (
                        <div key={cur} className="pc-fx-row">
                          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>
                            1 {cur} = ? {fxBaseCurrency}
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                            <input
                              type="number"
                              step="0.0001"
                              min="0"
                              className="pc-input mono"
                              placeholder={`汇率 (如 0.138)`}
                              aria-label={`${cur} 兑 ${fxBaseCurrency} 汇率`}
                              value={draft.rate}
                              onChange={(e) =>
                                setFxDrafts((prev) => ({
                                  ...prev,
                                  [cur]: { ...draft, rate: e.target.value },
                                }))
                              }
                            />
                            <input
                              type="date"
                              className="pc-input mono"
                              aria-label={`${cur} 汇率报价日`}
                              max={asOfDate || undefined}
                              value={draft.asOf}
                              onChange={(e) =>
                                setFxDrafts((prev) => ({
                                  ...prev,
                                  [cur]: { ...draft, asOf: e.target.value },
                                }))
                              }
                            />
                          </div>
                          <input
                            className="pc-input"
                            placeholder="汇率来源（必填，如 中国外汇交易中心）"
                            aria-label={`${cur} 汇率来源`}
                            value={draft.source}
                            onChange={(e) =>
                              setFxDrafts((prev) => ({
                                ...prev,
                                [cur]: { ...draft, source: e.target.value },
                              }))
                            }
                          />
                        </div>
                      );
                    })}
                  </div>

                  {fxFormError && (
                    <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{fxFormError}</div>
                  )}

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="pc-btn pc-btn-primary" onClick={handleApplyFx}>
                      应用折算参考
                    </button>
                    {appliedFx && (
                      <button type="button" className="pc-btn" onClick={handleClearFx}>
                        清除折算参考
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {/* 5. 业务分部并排对照与口径差异说明 */}
      {data && orderedColumns.length > 0 && (
        <section className="pc-card" aria-label="业务分部并排对照">
          <div className="pc-head">
            <div className="pc-title-wrap">
              <h4 className="pc-title">
                <Layers size={14} color="var(--teal)" />
                业务分部营收
              </h4>
            </div>
          </div>

          {data.segmentComparisons?.length > 0 ? (
            <div className="pc-table-wrap">
              <table className="pc-table" aria-label="披露范围可对应的分部营收">
                <thead><tr>
                  <th scope="col" className="pc-col-metric">可对应的业务范围</th>
                  {orderedColumns.map(col => <th scope="col" key={col.symbol}>{col.symbol} · {col.periodLabel}</th>)}
                </tr></thead>
                <tbody>
                  {data.segmentComparisons.map(group => (
                    <tr key={group.key}>
                      <th scope="row" className="pc-col-metric">{group.label}</th>
                      {orderedColumns.map(col => {
                        const entry = group.values.find(item => item.symbol === col.symbol);
                        if (!entry) return <td key={col.symbol} className="pc-cell-muted">无对应披露</td>;
                        const url = safeExternalUrl(entry.sourceUrl);
                        return <td key={col.symbol} className="pc-cell-val">
                          <div>{fmtAmountYi(entry.revenue, entry.currency)}</div>
                          <div className="pc-meta-line">{entry.name}
                            {url && <a className="pc-link" href={url} target="_blank" rel="noopener noreferrer">分部原文</a>}
                          </div>
                        </td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="cr-meta" style={{ padding: '4px 14px' }}>
              {data.mode === 'ttm' ? '滚动四季暂无可核对的分部营收。' : '缺少可对应的分部披露范围，暂停分部排序。'}
            </p>
          )}

          <div className="pc-seg-grid">
            {orderedColumns.map((col) => (
              <div key={`seg-${col.symbol}`} className="pc-seg-col">
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 6 }}>
                  <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>
                    {col.name || col.symbol}{' '}
                    <span className="mono" style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-muted)' }}>
                      {col.symbol}
                    </span>
                  </strong>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {col.periodLabel}
                  </span>
                </div>

                {col.segmentBoundaryNote && (
                  <div
                    style={{
                      fontSize: 11,
                      lineHeight: 1.45,
                      padding: '5px 8px',
                      borderRadius: 'var(--radius-xs)',
                      background: 'color-mix(in srgb, var(--amber) 10%, var(--bg-elev))',
                      border: '1px solid color-mix(in srgb, var(--amber) 35%, var(--border))',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <strong style={{ color: 'var(--amber)' }}>口径边界提示：</strong>
                    {col.segmentBoundaryNote}
                  </div>
                )}

                {col.segments.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '6px 0' }}>
                    {col.status === 'ok' ? '当期未披露结构化分部明细。' : `当期不可比（${STATUS_LABELS[col.status]}）。`}
                  </div>
                ) : (
                  col.segments.map((seg, idx) => {
                    const source = safeExternalUrl(seg.sourceUrl);
                    const pct = seg.sharePct != null && Number.isFinite(seg.sharePct)
                      ? Math.max(0, Math.min(100, seg.sharePct))
                      : 0;
                    return (
                      <div key={`${col.symbol}-seg-${idx}`} className="pc-seg-item">
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                          <span style={{ fontWeight: 600, color: 'var(--text)', overflowWrap: 'anywhere' }}>
                            {seg.name}
                          </span>
                          <span className="mono" style={{ color: 'var(--text)', whiteSpace: 'nowrap' }}>
                            {seg.sharePct != null ? `${seg.sharePct.toFixed(1)}%` : '—'}
                          </span>
                        </div>
                        <div className="pc-seg-bar-track" aria-hidden="true">
                          <div className="pc-seg-bar-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <div
                          className="mono"
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 11,
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <span>营收 {fmtAmountYi(seg.revenue, seg.currency || col.reportingCurrency)}</span>
                          <span>毛利率 {fmtPct(seg.grossMarginPct)}</span>
                        </div>
                        {source
                          ? <a className="pc-link" href={source} title={seg.sourceRef || undefined} target="_blank" rel="noopener noreferrer">分部原文</a>
                          : seg.sourceRef && <div className="pc-meta-line">{seg.sourceRef}</div>}
                      </div>
                    );
                  })
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 6. 研究声明 */}
      <div className="pc-disclaimer">
        {data?.disclaimer || '以上财务数据与业务分部均来自公开财报披露记录，仅供同业口径对齐与研究对照参考，不构成任何投资建议或交易指引。'}
      </div>
    </div>
  );
};

export default PeerComparisonPanel;
