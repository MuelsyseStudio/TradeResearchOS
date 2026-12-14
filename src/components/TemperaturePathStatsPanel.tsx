import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ModuleHelp } from './ModuleHelp';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  ChevronDown,
  ChevronUp,
  History,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';

/* ============================================================================
   P2 行情温度信号路径诊断面板 — 自包含类型定义（对齐冻结 API 契约）
   ============================================================================ */

export type PathStatsRuleId =
  | 'temp_freezing'
  | 'temp_warming_confirm'
  | 'temp_cooling_confirm'
  | 'deep_below_ma250';

export type PathStatsHoldDays = 20 | 40 | 60;

export interface PathFailureItem {
  date: string;
  close: number;
  retPct: number;
  maePct: number;
  maeDay: number | null;
  breakevenDay: number | null;
}

export interface PathDistributionSummary {
  minGapDays: number;
  rawTriggerDays: number;
  completedEvents: number;
  winCount: number;
  winRatePct: number | null;
  wilsonCI95: [number | null, number | null];
  medianRetPct: number | null;
  meanRetPct: number | null;
  bestRetPct: number | null;
  worstRetPct: number | null;
  maeNote: string;
  maeQuantiles: {
    p25: number | null;
    p50: number | null;
    p75: number | null;
    worst: number | null;
  };
  medianMaeDay: number | null;
  unrecoveredRatePct: number | null;
  medianBreakevenDay: number | null;
  retestUnder3Rate20dPct: number | null;
  yearCounts: Record<string, number>;
  failures: PathFailureItem[];
}

export interface PathBaselineItem {
  n: number;
  thresholdPct?: number;
  winRatePct: number | null;
  medianRetPct: number | null;
  medianMaePct: number | null;
  excessWinRatePp: number | null;
  excessMedianRetPp: number | null;
}

export interface MarketTempPathStatsResponse {
  ok: true;
  researchOnly: true;
  market: 'CN' | 'US' | 'HK';
  indexId: string;
  indexName: string;
  indexCode: string;
  ruleId: PathStatsRuleId;
  ruleLabel: string;
  ruleDescription: string;
  ruleDirection: 'bullish_watch' | 'defensive_watch';
  holdDays: PathStatsHoldDays;
  basis: 'historical_constituents' | 'current_roster_breadth' | 'price_proxy' | 'mixed_segmented';
  basisLabel: string;
  sampleRange: { startDate: string | null; endDate: string | null; totalBars: number };
  sampleSource?: 'recent_index_cache';
  rulesCatalog: Array<{
    id: string;
    label: string;
    description: string;
    direction: 'bullish_watch' | 'defensive_watch';
  }>;
  shortGapStats: PathDistributionSummary;
  independentStats: PathDistributionSummary;
  ongoingEpisodes: Array<{
    date: string;
    close: number;
    elapsedDays: number;
    currentRetPct: number | null;
    worstCloseDdPct: number | null;
  }>;
  baselines: {
    allDays: PathBaselineItem;
    similarDrawdownNonTrigger: PathBaselineItem & { thresholdPct: number };
  };
  validationSplit: {
    holdoutStartDate: string | null;
    inSampleEvents: number;
    inSampleWinRatePct: number | null;
    inSampleMedianRetPct: number | null;
    holdoutEvents: number;
    holdoutWinRatePct: number | null;
    holdoutMedianRetPct: number | null;
    note: string;
  };
  smallSampleWarning: string | null;
  disclaimer: string;
}

export interface TemperaturePathStatsPanelProps {
  market: 'CN' | 'US' | 'HK';
  indexId: string;
  indexName?: string;
  visibleDates?: string[];
  onJumpReplayDate?: (date: string) => void;
}

/* ============================================================================
   局部样式（与 MarketTemperaturePage cockpit-sheet / mt-section 完全一致）
   ============================================================================ */

const PANEL_STYLES = `
.tps-sheet {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  overflow: hidden;
  color: var(--text);
  font: 12.5px/1.5 var(--font-sans);
  min-width: 0;
}
.tps-sheet *, .tps-sheet *::before, .tps-sheet *::after {
  box-sizing: border-box;
}
.tps-header-btn {
  width: 100%;
  border: none;
  background: transparent;
  padding: 11px 15px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  color: var(--text);
  font-family: inherit;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s ease;
}
.tps-header-btn:hover {
  background: var(--bg-hover);
}
.tps-header-row {
  display: flex;
  align-items: center;
  padding-inline-end: 8px;
}
.tps-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.tps-title {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tps-body {
  border-top: 1px solid var(--border);
  padding: 13px 15px 15px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.tps-pill-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
}
.tps-rule-tabs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.tps-pill {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  padding: 5px 10px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  font-family: inherit;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.tps-pill:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.tps-pill.active {
  background: var(--navy-soft);
  border-color: var(--navy);
  color: var(--navy);
}
.tps-seg {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  overflow: hidden;
  background: var(--bg);
}
.tps-seg-btn {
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
}
.tps-seg-btn:last-child {
  border-right: none;
}
.tps-seg-btn.active {
  background: var(--navy-soft);
  color: var(--navy);
}
.tps-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--text-secondary);
  white-space: nowrap;
}
.tps-badge-navy {
  border-color: color-mix(in srgb, var(--navy) 35%, var(--border));
  background: var(--navy-soft);
  color: var(--navy);
}
.tps-badge-teal {
  border-color: color-mix(in srgb, var(--teal) 35%, var(--border));
  background: var(--teal-soft);
  color: var(--teal);
}
.tps-badge-amber {
  border-color: color-mix(in srgb, var(--amber) 42%, var(--border));
  background: var(--amber-soft);
  color: var(--amber);
}
.tps-badge-crimson {
  border-color: color-mix(in srgb, var(--crimson) 42%, var(--border));
  background: var(--crimson-soft);
  color: var(--crimson);
}
.tps-badge-emerald {
  border-color: color-mix(in srgb, var(--emerald) 38%, var(--border));
  background: var(--emerald-soft);
  color: var(--emerald);
}
.tps-meta-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 8px 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg-soft);
  font-size: 11.5px;
  color: var(--text-secondary);
}
.tps-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 12px;
  border-radius: var(--radius-xs);
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--border));
  background: color-mix(in srgb, var(--amber) 10%, var(--bg-elev));
  font-size: 12px;
  line-height: 1.5;
  color: var(--text);
}
.tps-alert-crimson {
  border-color: color-mix(in srgb, var(--crimson) 45%, var(--border));
  background: color-mix(in srgb, var(--crimson) 10%, var(--bg-elev));
}
.tps-dual-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr);
  gap: 12px;
  align-items: stretch;
}
.tps-box {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg);
  padding: 12px 13px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.tps-box-primary {
  border-color: color-mix(in srgb, var(--navy) 42%, var(--border));
  box-shadow: inset 0 2px 0 var(--navy);
}
.tps-box-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border);
}
.tps-kpi-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.tps-kpi {
  padding: 8px 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.tps-kpi-label {
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 600;
}
.tps-kpi-val {
  font-size: 17px;
  font-weight: 800;
  line-height: 1.2;
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--text);
}
.tps-kpi-sub {
  font-size: 11px;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
}
.tps-ci-bar {
  position: relative;
  width: 100%;
  height: 6px;
  border-radius: 99px;
  background: var(--bg-soft);
  margin-top: 3px;
  overflow: hidden;
}
.tps-ci-range {
  position: absolute;
  top: 0;
  bottom: 0;
  background: color-mix(in srgb, var(--navy) 36%, transparent);
  border-radius: 99px;
}
.tps-ci-point {
  position: absolute;
  top: -1px;
  bottom: -1px;
  width: 3px;
  background: var(--navy);
  transform: translateX(-50%);
}
.tps-mae-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}
.tps-mae-cell {
  padding: 6px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg-elev);
  text-align: center;
}
.tps-table-wrap {
  overflow-x: auto;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg-elev);
}
.tps-table {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}
.tps-table th,
.tps-table td {
  padding: 6px 9px;
  border-bottom: 1px solid var(--border);
  text-align: right;
  white-space: nowrap;
}
.tps-table th:first-child,
.tps-table td:first-child {
  text-align: left;
}
.tps-table th {
  background: var(--bg-soft);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
}
.tps-table tbody tr:last-child td {
  border-bottom: none;
}
.tps-replay-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  border: 1px solid color-mix(in srgb, var(--navy) 45%, var(--border));
  background: var(--navy-soft);
  color: var(--navy);
  font-size: 11px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
}
.tps-replay-btn:hover {
  background: var(--navy);
  border-color: var(--navy);
  color: #ffffff;
}
[data-theme="dark"] .tps-replay-btn:hover {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
html[data-ui-theme="tv_dark"] .tps-replay-btn:hover {
  background: #2962ff;
  border-color: #2962ff;
  color: #ffffff;
}
html[data-ui-theme="tv_light"] .tps-replay-btn:hover {
  background: #1e4ed8;
  border-color: #1e4ed8;
  color: #ffffff;
}
.tps-btn-sm {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 27px;
  padding: 0 9px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
}
.tps-btn-sm:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.tps-btn-sm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.tps-year-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.tps-spin {
  animation: tps-rotate 1s linear infinite;
}
@keyframes tps-rotate {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@media (max-width: 980px) {
  .tps-dual-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 600px) {
  .tps-kpi-grid,
  .tps-mae-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
`;

/* ============================================================================
   常量与格式化助手
   ============================================================================ */

const DEFAULT_RULES: Array<{
  id: PathStatsRuleId;
  label: string;
  description: string;
  direction: 'bullish_watch' | 'defensive_watch';
}> = [
  {
    id: 'temp_freezing',
    label: '防守冰点区 (T≤25)',
    description: '温度落入 25 分及以下低位区间后的持有期路径统计',
    direction: 'bullish_watch',
  },
  {
    id: 'temp_warming_confirm',
    label: '纯因果升温确认',
    description: '温度短均线上穿确认拐头向上后的持有期路径统计',
    direction: 'bullish_watch',
  },
  {
    id: 'temp_cooling_confirm',
    label: '纯因果降温确认',
    description: '温度短均线下穿确认降温后的风险与回撤路径观察',
    direction: 'defensive_watch',
  },
  {
    id: 'deep_below_ma250',
    label: '深跌乖离 (≤MA250×0.90)',
    description: '收盘较年线深跌 10% 以上基准口径对照',
    direction: 'bullish_watch',
  },
];

const HOLD_DAYS_OPTIONS: PathStatsHoldDays[] = [20, 40, 60];

function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

function fmtSignedPct(v: number | null | undefined, digits = 1, suffix = '%'): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function fmtDays(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${Math.round(v)} 日`;
}

function fmtPrice(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return v >= 1000
    ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : v.toFixed(2);
}

function toneColor(v: number | null | undefined, invert = false): string {
  if (v == null || !Number.isFinite(v) || Math.abs(v) < 0.001) return 'var(--text)';
  const positive = invert ? v < 0 : v > 0;
  return positive ? 'var(--crimson)' : 'var(--teal)';
}

function basisBadgeClass(basis?: MarketTempPathStatsResponse['basis']): string {
  if (basis === 'historical_constituents') return 'tps-badge tps-badge-emerald';
  if (basis === 'current_roster_breadth') return 'tps-badge tps-badge-navy';
  return 'tps-badge tps-badge-amber';
}

async function fetchPathStats(
  params: {
    market: 'CN' | 'US' | 'HK';
    indexId: string;
    ruleId: PathStatsRuleId;
    holdDays: PathStatsHoldDays;
  },
  signal: AbortSignal
): Promise<MarketTempPathStatsResponse> {
  const qs = new URLSearchParams({
    market: params.market,
    index: params.indexId,
    rule: params.ruleId,
    holdDays: String(params.holdDays),
  });
  const resp = await fetch(`/api/market-temp/path-stats?${qs.toString()}`, {
    method: 'GET',
    headers: { 'X-SRW-Client': 'workbench' },
    signal,
  });
  const payload = await resp.json().catch(() => null);
  if (!resp.ok || !payload || payload.ok !== true) {
    throw new Error(payload?.error || payload?.message || `路径诊断接口暂不可用 (${resp.status})`);
  }
  return payload as MarketTempPathStatsResponse;
}

/* ============================================================================
   主组件
   ============================================================================ */

export const TemperaturePathStatsPanel: React.FC<TemperaturePathStatsPanelProps> = ({
  market,
  indexId,
  indexName,
  visibleDates,
  onJumpReplayDate,
}) => {
  // 默认折叠，展开时才发起请求，绝不拖慢主图首屏
  const [expanded, setExpanded] = useState(false);
  const [ruleId, setRuleId] = useState<PathStatsRuleId>('temp_freezing');
  const [holdDays, setHoldDays] = useState<PathStatsHoldDays>(60);
  const [failureScope, setFailureScope] = useState<'independent' | 'shortGap'>('independent');
  const [refreshTick, setRefreshTick] = useState(0);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<MarketTempPathStatsResponse | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const visibleDateSet = useMemo(() => new Set(visibleDates || []), [visibleDates]);

  // 切换市场或指数时清除旧指数缓存，避免折叠态残留错误摘要
  useEffect(() => {
    setData((prev) => {
      if (!prev) return null;
      if (prev.market === market && prev.indexId === indexId) return prev;
      return null;
    });
    setError(null);
  }, [market, indexId]);

  useEffect(() => {
    abortRef.current?.abort();
    if (!expanded || !indexId) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++seqRef.current;

    setLoading(true);
    setError(null);

    fetchPathStats({ market, indexId, ruleId, holdDays }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error && err.message ? err.message : '路径诊断加载失败，请稍后重试。');
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [expanded, market, indexId, ruleId, holdDays, refreshTick]);

  const rulesCatalog = useMemo(() => {
    if (data?.rulesCatalog && data.rulesCatalog.length > 0) return data.rulesCatalog;
    return DEFAULT_RULES;
  }, [data?.rulesCatalog]);

  const ind = data?.independentStats || null;
  const sg = data?.shortGapStats || null;

  const dedupWinDiffPp = useMemo(() => {
    if (ind?.winRatePct == null || sg?.winRatePct == null) return null;
    return ind.winRatePct - sg.winRatePct;
  }, [ind?.winRatePct, sg?.winRatePct]);

  const dedupMedDiffPp = useMemo(() => {
    if (ind?.medianRetPct == null || sg?.medianRetPct == null) return null;
    return ind.medianRetPct - sg.medianRetPct;
  }, [ind?.medianRetPct, sg?.medianRetPct]);

  const activeFailures = useMemo(() => {
    if (!data) return [];
    return failureScope === 'independent' ? data.independentStats.failures : data.shortGapStats.failures;
  }, [data, failureScope]);

  const isDefensiveRule = data?.ruleDirection === 'defensive_watch';

  const yearEntries = useMemo(() => {
    if (!ind?.yearCounts) return [];
    return Object.entries(ind.yearCounts).sort(([a], [b]) => a.localeCompare(b));
  }, [ind?.yearCounts]);

  const displayIndexTitle = indexName || data?.indexName || indexId;

  return (
    <section className="tps-sheet mt-section" aria-label="行情温度信号路径诊断">
      <style>{PANEL_STYLES}</style>

      {/* 顶部折叠/展开条 */}
      <div className="tps-header-row">
        <button
          type="button"
          className="tps-header-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="tps-title-group">
            <span className="tps-title">
              <BarChart3 size={15} color="var(--navy)" />
              信号路径历史诊断
              <span className="mono" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                · {displayIndexTitle}
              </span>
            </span>
            <span className="tps-badge tps-badge-navy">
              <Lock size={11} />
              仅研究诊断 · 不改动现行仓位公式
            </span>
            {!expanded && (
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                点击展开查看独立去重轮次、收盘浮亏路径、双基准超额与失败日回放（按需加载）
              </span>
            )}
          </div>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--navy)', fontWeight: 600 }}>
            {expanded ? '收起诊断' : '展开诊断'}
            {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </span>
        </button>
        <ModuleHelp topic="temperaturePaths" />
      </div>

      {expanded && (
        <div className="tps-body">
          {/* 1. 4 条冻结规则切换 + 持有期切换 */}
          <div className="tps-pill-row">
            <div className="tps-rule-tabs" role="tablist" aria-label="冻结诊断规则">
              {rulesCatalog.map((rule) => {
                const active = rule.id === ruleId;
                return (
                  <button
                    key={rule.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`tps-pill ${active ? 'active' : ''}`}
                    title={rule.description}
                    onClick={() => setRuleId(rule.id as PathStatsRuleId)}
                  >
                    {rule.direction === 'defensive_watch' ? (
                      <TrendingDown size={13} color={active ? 'var(--navy)' : 'var(--teal)'} />
                    ) : (
                      <TrendingUp size={13} color={active ? 'var(--navy)' : 'var(--crimson)'} />
                    )}
                    <span>{rule.label}</span>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div className="tps-seg" role="group" aria-label="持有交易日窗口">
                {HOLD_DAYS_OPTIONS.map((days) => (
                  <button
                    key={days}
                    type="button"
                    className={`tps-seg-btn ${holdDays === days ? 'active' : ''}`}
                    onClick={() => setHoldDays(days)}
                  >
                    {days}日
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="tps-btn-sm"
                disabled={loading}
                onClick={() => setRefreshTick((v) => v + 1)}
              >
                <RefreshCw size={12} className={loading ? 'tps-spin' : ''} />
                重算
              </button>
            </div>
          </div>

          {/* 2. 口径、样本区间与收盘路径声明条 */}
          {data && (
            <div className="tps-meta-strip">
              <span className={basisBadgeClass(data.basis)}>{data.basisLabel}</span>
              <span className={`tps-badge ${isDefensiveRule ? 'tps-badge-amber' : 'tps-badge-teal'}`}>
                {isDefensiveRule ? '下行 / 防守观察' : '偏多窗口观察'}
              </span>
              <span className="tps-badge tps-badge-amber">
                <Activity size={11} />
                {data.independentStats.maeNote || '收盘路径（不含日内极值）'}
              </span>
              <span className="mono">
                样本区间：{data.sampleRange.startDate || '—'} ~ {data.sampleRange.endDate || '—'}（{data.sampleRange.totalBars} 日）
                {data.sampleSource === 'recent_index_cache' && ' · 同标的近期缓存'}
              </span>
              <span style={{ color: 'var(--text-muted)' }}>· {data.ruleDescription}</span>
            </div>
          )}

          {data && isDefensiveRule && (
            <div className="tps-alert" role="note">
              <Info size={14} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />
              <span>
                <strong style={{ color: 'var(--amber)' }}>下行 / 防守观察口径说明：</strong>
                本规则将触发后持有期收跌或走平（收益 ≤ 0%）计为防守兑现，将触发后反涨（收益 &gt; 0%）计为防守失效；防守兑现率越高、收益中位数越负，说明该降温信号后的回撤风险越显著。
              </span>
            </div>
          )}

          {/* 加载与错误态 */}
          {loading && !data && (
            <div style={{ padding: '28px 12px', textAlign: 'center', color: 'var(--text-muted)' }}>
              <Loader2 size={16} className="tps-spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
              正在拉取长历史日线并计算去重路径统计…
            </div>
          )}

          {error && (
            <div className="tps-alert tps-alert-crimson" role="alert">
              <AlertTriangle size={15} color="var(--crimson)" style={{ flexShrink: 0, marginTop: 2 }} />
              <div style={{ flex: 1 }}>
                <strong>路径诊断获取失败：</strong>
                {error}
              </div>
              <button type="button" className="tps-btn-sm" onClick={() => setRefreshTick((v) => v + 1)}>
                重试
              </button>
            </div>
          )}

          {/* 小样本警示 */}
          {data && (data.smallSampleWarning || data.independentStats.completedEvents < 15) && (
            <div className="tps-alert" role="status">
              <ShieldAlert size={15} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong style={{ color: 'var(--amber)' }}>小样本警示：</strong>
                {data.smallSampleWarning ||
                  `独立去重完结样本仅 ${data.independentStats.completedEvents} 轮（不足 15 轮），统计波动较大，仅作历史复盘研究诊断，不作为仓位规则调整依据。`}
              </div>
            </div>
          )}

          {/* 3. 核心并排双卡：独立轮次主卡 vs 5日短间隔对照 + 双基准 + 留出验证 */}
          {data && ind && sg && (
            <div className="tps-dual-grid">
              {/* 左主卡：持有期去重独立轮次 */}
              <div className="tps-box tps-box-primary">
                <div className="tps-box-head">
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                      持有期去重独立轮次（主结论 · 最小间隔 {ind.minGapDays} 日）
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 1 }}>
                      相邻入样窗口零重叠 · 原始触发 {ind.rawTriggerDays} 日 → 独立完结 {ind.completedEvents} 轮
                    </div>
                  </div>
                  <span className="tps-badge tps-badge-navy mono">N = {ind.completedEvents}</span>
                </div>

                {/* 4 格主 KPI */}
                <div className="tps-kpi-grid">
                  <div className="tps-kpi">
                    <span className="tps-kpi-label">
                      {isDefensiveRule ? '防守兑现率（收益 ≤ 0%）· Wilson 95% 区间' : '正收益胜率 · Wilson 95% 区间'}
                    </span>
                    <span className="tps-kpi-val" style={{ color: 'var(--navy)' }}>
                      {fmtPct(ind.winRatePct)}
                      <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-muted)', marginLeft: 5 }}>
                        ({ind.winCount}/{ind.completedEvents})
                      </span>
                    </span>
                    <span className="tps-kpi-sub">
                      95% CI: [{fmtPct(ind.wilsonCI95[0])}, {fmtPct(ind.wilsonCI95[1])}]
                      {isDefensiveRule && ind.winRatePct != null
                        ? ` · 触发后反涨/防守失效 ${fmtPct(Math.max(0, 100 - ind.winRatePct))}`
                        : ''}
                    </span>
                    {ind.winRatePct != null && ind.wilsonCI95[0] != null && ind.wilsonCI95[1] != null && (
                      <div className="tps-ci-bar" aria-hidden="true">
                        <div
                          className="tps-ci-range"
                          style={{
                            left: `${Math.max(0, Math.min(100, ind.wilsonCI95[0]))}%`,
                            width: `${Math.max(1, Math.min(100, ind.wilsonCI95[1]) - Math.max(0, Math.min(100, ind.wilsonCI95[0])))}%`,
                          }}
                        />
                        <div
                          className="tps-ci-point"
                          style={{ left: `${Math.max(0, Math.min(100, ind.winRatePct))}%` }}
                        />
                      </div>
                    )}
                  </div>

                  <div className="tps-kpi">
                    <span className="tps-kpi-label">{data.holdDays}日持有期中位收益</span>
                    <span className="tps-kpi-val" style={{ color: toneColor(ind.medianRetPct) }}>
                      {fmtSignedPct(ind.medianRetPct)}
                    </span>
                    <span className="tps-kpi-sub">
                      均值 {fmtSignedPct(ind.meanRetPct)} · 区间 [{fmtSignedPct(ind.worstRetPct)}, {fmtSignedPct(ind.bestRetPct)}]
                    </span>
                  </div>

                  <div className="tps-kpi">
                    <span className="tps-kpi-label">
                      {isDefensiveRule ? '持有期未翻红比例 / 首次翻红中位' : '未回本比例 / 首次回本中位'}
                    </span>
                    <span className="tps-kpi-val" style={{ color: ind.unrecoveredRatePct != null && ind.unrecoveredRatePct >= 40 ? 'var(--amber)' : 'var(--text)' }}>
                      {fmtPct(ind.unrecoveredRatePct)}
                    </span>
                    <span className="tps-kpi-sub">
                      {isDefensiveRule ? '首次翻红中位' : '回本中位'} {fmtDays(ind.medianBreakevenDay)} · 20日内
                      {isDefensiveRule ? '续跌' : '二次下探'}&lt;-3%占 {fmtPct(ind.retestUnder3Rate20dPct)}
                    </span>
                  </div>

                  <div className="tps-kpi">
                    <span className="tps-kpi-label">收盘浮亏触底中位时点</span>
                    <span className="tps-kpi-val">{fmtDays(ind.medianMaeDay)}</span>
                    <span className="tps-kpi-sub">
                      最深收盘浮亏 {fmtSignedPct(ind.maeQuantiles.worst)}（不含日内极值）
                    </span>
                  </div>
                </div>

                {/* 收盘 MAE 分位条 */}
                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: 11.5,
                      marginBottom: 5,
                    }}
                  >
                    <strong style={{ color: 'var(--text-secondary)' }}>
                      持有期收盘浮亏分位（MAE · {ind.maeNote || '收盘路径（不含日内极值）'}）
                    </strong>
                  </div>
                  <div className="tps-mae-strip">
                    <div className="tps-mae-cell">
                      <div className="tps-kpi-label">P25 较深</div>
                      <div className="mono" style={{ fontWeight: 700, color: 'var(--teal)' }}>
                        {fmtSignedPct(ind.maeQuantiles.p25)}
                      </div>
                    </div>
                    <div className="tps-mae-cell">
                      <div className="tps-kpi-label">P50 中位</div>
                      <div className="mono" style={{ fontWeight: 700, color: 'var(--text)' }}>
                        {fmtSignedPct(ind.maeQuantiles.p50)}
                      </div>
                    </div>
                    <div className="tps-mae-cell">
                      <div className="tps-kpi-label">P75 较浅</div>
                      <div className="mono" style={{ fontWeight: 700, color: 'var(--text-secondary)' }}>
                        {fmtSignedPct(ind.maeQuantiles.p75)}
                      </div>
                    </div>
                    <div className="tps-mae-cell">
                      <div className="tps-kpi-label">最深浮亏</div>
                      <div className="mono" style={{ fontWeight: 700, color: 'var(--crimson)' }}>
                        {fmtSignedPct(ind.maeQuantiles.worst)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 年度分布 */}
                {yearEntries.length > 0 && (
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                      独立轮次年份分布（核查样本是否集中于单一极端年份）：
                    </div>
                    <div className="tps-year-chips">
                      {yearEntries.map(([yr, cnt]) => (
                        <span key={yr} className="tps-badge mono">
                          {yr}: {cnt}轮
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* 右对照卡：5日短间隔对照 + 双基准超额 + 近1年留出验证 */}
              <div className="tps-box">
                <div className="tps-box-head">
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                      去重偏差对照 · 双基准超额 · 留出验证
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 1 }}>
                      核验密集触发去重影响、相对一般行情的增量区分度及近 1 年样本外表现
                    </div>
                  </div>
                </div>

                {/* A. 5日短间隔 vs 独立轮次 */}
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 5 }}>
                    1. 5日短间隔对照 vs 持有期独立轮次
                  </div>
                  <div className="tps-table-wrap">
                    <table className="tps-table">
                      <thead>
                        <tr>
                          <th>统计视角</th>
                          <th>轮次数</th>
                          <th>{isDefensiveRule ? '防守兑现率' : '正收益胜率'}</th>
                          <th>中位收益</th>
                          <th>中位收盘MAE</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td>{sg.minGapDays}日短间隔（窗口重叠）</td>
                          <td className="mono">{sg.completedEvents}</td>
                          <td className="mono">{fmtPct(sg.winRatePct)}</td>
                          <td className="mono" style={{ color: toneColor(sg.medianRetPct) }}>
                            {fmtSignedPct(sg.medianRetPct)}
                          </td>
                          <td className="mono">{fmtSignedPct(sg.maeQuantiles.p50)}</td>
                        </tr>
                        <tr style={{ background: 'color-mix(in srgb, var(--navy) 6%, transparent)' }}>
                          <td>
                            <strong>{ind.minGapDays}日独立轮次（主结论）</strong>
                          </td>
                          <td className="mono">
                            <strong>{ind.completedEvents}</strong>
                          </td>
                          <td className="mono">
                            <strong>{fmtPct(ind.winRatePct)}</strong>
                          </td>
                          <td className="mono" style={{ fontWeight: 700, color: toneColor(ind.medianRetPct) }}>
                            {fmtSignedPct(ind.medianRetPct)}
                          </td>
                          <td className="mono">
                            <strong>{fmtSignedPct(ind.maeQuantiles.p50)}</strong>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  {(dedupWinDiffPp != null || dedupMedDiffPp != null) && (
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }} className="mono">
                      去重变化（独立 − 5日短间隔）：{isDefensiveRule ? '防守兑现率' : '胜率'} {fmtSignedPct(dedupWinDiffPp, 1, ' pp')} · 中位收益{' '}
                      {fmtSignedPct(dedupMedDiffPp, 1, ' pp')}
                    </div>
                  )}
                </div>

                {/* B. 双基准超额对照 */}
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 5 }}>
                    2. 双基准对照（独立轮次 − 同指数同期基准）
                  </div>
                  <div className="tps-table-wrap">
                    <table className="tps-table">
                      <thead>
                        <tr>
                          <th>对照基准</th>
                          <th>样本</th>
                          <th>{isDefensiveRule ? '基准兑现率' : '基准胜率'}</th>
                          <th>基准中位MAE</th>
                          <th>{isDefensiveRule ? '超额兑现' : '超额胜率'}</th>
                          <th>{isDefensiveRule ? '收益差值' : '超额中位'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td>全样本一般日期</td>
                          <td className="mono">{data.baselines.allDays.n}</td>
                          <td className="mono">{fmtPct(data.baselines.allDays.winRatePct)}</td>
                          <td className="mono">{fmtSignedPct(data.baselines.allDays.medianMaePct)}</td>
                          <td className="mono" style={{ fontWeight: 700, color: toneColor(data.baselines.allDays.excessWinRatePp) }}>
                            {fmtSignedPct(data.baselines.allDays.excessWinRatePp, 1, ' pp')}
                          </td>
                          <td className="mono" style={{ fontWeight: 700, color: toneColor(data.baselines.allDays.excessMedianRetPp) }}>
                            {fmtSignedPct(data.baselines.allDays.excessMedianRetPp, 1, ' pp')}
                          </td>
                        </tr>
                        <tr>
                          <td>
                            相似回撤未触发（≤{data.baselines.similarDrawdownNonTrigger.thresholdPct}%）
                          </td>
                          <td className="mono">{data.baselines.similarDrawdownNonTrigger.n}</td>
                          <td className="mono">{fmtPct(data.baselines.similarDrawdownNonTrigger.winRatePct)}</td>
                          <td className="mono">{fmtSignedPct(data.baselines.similarDrawdownNonTrigger.medianMaePct)}</td>
                          <td
                            className="mono"
                            style={{ fontWeight: 700, color: toneColor(data.baselines.similarDrawdownNonTrigger.excessWinRatePp) }}
                          >
                            {fmtSignedPct(data.baselines.similarDrawdownNonTrigger.excessWinRatePp, 1, ' pp')}
                          </td>
                          <td
                            className="mono"
                            style={{ fontWeight: 700, color: toneColor(data.baselines.similarDrawdownNonTrigger.excessMedianRetPp) }}
                          >
                            {fmtSignedPct(data.baselines.similarDrawdownNonTrigger.excessMedianRetPp, 1, ' pp')}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* C. 近 1 年留出验证 */}
                <div
                  style={{
                    padding: '8px 10px',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-xs)',
                    background: 'var(--bg-elev)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)' }}>
                      3. 样本内 vs 近 1 年留出验证
                    </span>
                    {data.validationSplit.holdoutStartDate && (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        切分日 {data.validationSplit.holdoutStartDate}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8, fontSize: 11.5 }}>
                    <div className="mono">
                      <span style={{ color: 'var(--text-muted)' }}>历史样本内：</span>
                      <strong>{data.validationSplit.inSampleEvents}轮</strong> · {isDefensiveRule ? '兑现' : '胜率'}{' '}
                      {fmtPct(data.validationSplit.inSampleWinRatePct)} · 中位{' '}
                      {fmtSignedPct(data.validationSplit.inSampleMedianRetPct)}
                    </div>
                    <div className="mono">
                      <span style={{ color: 'var(--text-muted)' }}>近1年留出：</span>
                      <strong>{data.validationSplit.holdoutEvents}轮</strong> · {isDefensiveRule ? '兑现' : '胜率'}{' '}
                      {fmtPct(data.validationSplit.holdoutWinRatePct)} · 中位{' '}
                      {fmtSignedPct(data.validationSplit.holdoutMedianRetPct)}
                    </div>
                  </div>
                  {data.validationSplit.note && (
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{data.validationSplit.note}</div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 4. 进行中未完结轮次（单独列示，不污染已完结分母） */}
          {data && data.ongoingEpisodes.length > 0 && (
            <div className="tps-box">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>
                  进行中未满 {data.holdDays} 日轮次（{data.ongoingEpisodes.length} 笔 · 未计入上方已完结统计）
                </span>
                <span className="tps-badge">实时追踪参考</span>
              </div>
              <div className="tps-table-wrap">
                <table className="tps-table">
                  <thead>
                    <tr>
                      <th>触发日期</th>
                      <th>触发收盘</th>
                      <th>已过交易日</th>
                      <th>截至最新收益</th>
                      <th>截至目前收盘最深回撤</th>
                      {onJumpReplayDate && <th>主图回放</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {data.ongoingEpisodes.map((ep) => {
                      const canJump = Boolean(onJumpReplayDate && visibleDateSet.has(ep.date));
                      return (
                        <tr key={`ong-${ep.date}`}>
                          <td className="mono">{ep.date}</td>
                          <td className="mono">{fmtPrice(ep.close)}</td>
                          <td className="mono">
                            {ep.elapsedDays} / {data.holdDays} 日
                          </td>
                          <td className="mono" style={{ color: toneColor(ep.currentRetPct), fontWeight: 600 }}>
                            {fmtSignedPct(ep.currentRetPct)}
                          </td>
                          <td className="mono" style={{ color: 'var(--teal)' }}>
                            {fmtSignedPct(ep.worstCloseDdPct)}
                          </td>
                          {onJumpReplayDate && (
                            <td>
                              {canJump ? (
                                <button
                                  type="button"
                                  className="tps-replay-btn"
                                  onClick={() => onJumpReplayDate(ep.date)}
                                >
                                  <History size={11} />
                                  锁定回放
                                </button>
                              ) : (
                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>超出当前主图窗口</span>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 5. 失败/防守失效日期清单（落在 visibleDates 内支持一键锁定回放） */}
          {data && (
            <div className="tps-box">
              <div className="tps-box-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)' }}>
                    {isDefensiveRule
                      ? `触发后反涨 / 防守失效清单（收益 > 0%，${activeFailures.length} 笔）`
                      : `失败日期复盘清单（收益 ≤ 0%，${activeFailures.length} 笔）`}
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {isDefensiveRule
                      ? '本规则为下行/防守观察，列示触发后持有期反涨（收益 > 0%）导致防守信号失效的样本；落在当前主图窗口内的日期支持一键回放'
                      : '展示所有持有期未录得正收益的样本；落在当前主图窗口内的日期支持一键回放'}
                  </span>
                </div>
                <div className="tps-seg" role="group" aria-label="清单视角">
                  <button
                    type="button"
                    className={`tps-seg-btn ${failureScope === 'independent' ? 'active' : ''}`}
                    onClick={() => setFailureScope('independent')}
                  >
                    独立轮次 ({data.independentStats.failures.length})
                  </button>
                  <button
                    type="button"
                    className={`tps-seg-btn ${failureScope === 'shortGap' ? 'active' : ''}`}
                    onClick={() => setFailureScope('shortGap')}
                  >
                    5日短间隔 ({data.shortGapStats.failures.length})
                  </button>
                </div>
              </div>

              {activeFailures.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
                  {isDefensiveRule
                    ? '当前统计视角下暂无触发后反涨的防守失效记录（请结合上方样本量 N 与 Wilson 95% 区间审慎评估）。'
                    : '当前统计视角下暂无失败记录（请结合上方样本量 N 与 Wilson 95% 区间谨慎评估）。'}
                </div>
              ) : (
                <div className="tps-table-wrap">
                  <table className="tps-table">
                    <thead>
                      <tr>
                        <th>触发日期</th>
                        <th>触发收盘</th>
                        <th>{data.holdDays}日收益</th>
                        <th>收盘最深浮亏 (MAE)</th>
                        <th>触底日</th>
                        <th>{isDefensiveRule ? '首次翻红' : '首次回本'}</th>
                        <th>主图回放</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeFailures.map((fail) => {
                        const inVisible = Boolean(onJumpReplayDate && visibleDateSet.has(fail.date));
                        return (
                          <tr key={`${failureScope}-${fail.date}`}>
                            <td className="mono" style={{ fontWeight: 600 }}>
                              {fail.date}
                            </td>
                            <td className="mono">{fmtPrice(fail.close)}</td>
                            <td className="mono" style={{ fontWeight: 700, color: toneColor(fail.retPct) }}>
                              {fmtSignedPct(fail.retPct)}
                            </td>
                            <td className="mono" style={{ color: 'var(--teal)', fontWeight: 600 }}>
                              {fmtSignedPct(fail.maePct)}
                            </td>
                            <td className="mono">{fmtDays(fail.maeDay)}</td>
                            <td className="mono">
                              {fail.breakevenDay != null
                                ? fmtDays(fail.breakevenDay)
                                : isDefensiveRule
                                ? '持有期未翻红'
                                : '持有期未回本'}
                            </td>
                            <td>
                              {inVisible && onJumpReplayDate ? (
                                <button
                                  type="button"
                                  className="tps-replay-btn"
                                  onClick={() => onJumpReplayDate(fail.date)}
                                  title={`在上方主图锁定回放 ${fail.date} 当日温度与仓位状态`}
                                >
                                  <History size={11} />
                                  锁定回放
                                </button>
                              ) : (
                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                  {onJumpReplayDate ? '早于当前主图窗口' : '—'}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* 6. 底部声明 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
            <Info size={13} style={{ flexShrink: 0 }} />
            <span>
              {data?.disclaimer ||
                '本面板为历史信号路径只读研究诊断，不改变现行行情温度与仓位计算公式，亦不构成买卖建议。'}
            </span>
          </div>
        </div>
      )}
    </section>
  );
};

export default TemperaturePathStatsPanel;
