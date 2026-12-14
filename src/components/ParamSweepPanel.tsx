import React, { useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Flame,
  Grid3x3,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, type QuantParamSweepResponse, type QuantParamSweepRow } from '../api';
import { useI18n } from '../i18n';
import { useVirtualWindow, VirtualTableSpacerRow } from './VirtualList';

export interface ParamSweepPanelProps {
  basePayloadBuilder: () => Record<string, any>;
  envAvailable: boolean;
  isReplaying: boolean;
  onApplyAndRunCombo: (params: Record<string, any>, runImmediately: boolean) => void;
  onToast: (msg: string) => void;
}

type SweepMetricKey =
  | 'sharpeRatio'
  | 'annualizedReturnPct'
  | 'totalReturnPct'
  | 'calmarRatio'
  | 'maxDrawdownPct'
  | 'winRatePct';

interface ParamAxisDraft {
  id: string;
  key: string;
  valuesText: string;
}

interface SweepBatchEntry {
  id: string;
  label: string;
  startedAt: string;
  status: 'running' | 'completed' | 'failed';
  paramGrid: Record<string, any[]>;
  response?: QuantParamSweepResponse;
  error?: string;
}

const PARAM_PRESET_OPTIONS: { key: string; label: string; sample: string }[] = [
  { key: 'buyTopN', label: '持仓只数 (buyTopN)', sample: '5, 10, 15, 20, 30' },
  { key: 'rebalanceDays', label: '调仓周期天 (rebalanceDays)', sample: '5, 10, 15, 20, 40' },
  { key: 'holdTopM', label: '滞后保留名次 (holdTopM)', sample: '10, 20, 30, 50' },
  { key: 'driftBandPct', label: '漂移缓冲带 (driftBandPct)', sample: '0, 0.02, 0.05, 0.1' },
  { key: 'maxPositionPct', label: '单票上限比例 (maxPositionPct)', sample: '0.08, 0.12, 0.16, 0.25' },
  { key: 'minAmountWan', label: '最低成交额万 (minAmountWan)', sample: '2000, 5000, 10000' },
  { key: 'targetAnnualVol', label: '目标波动率 (targetAnnualVol)', sample: '0.10, 0.15, 0.20, 0.25' },
  { key: 'ddReduceTriggerPct', label: '回撤降仓线 (ddReduceTriggerPct)', sample: '0.08, 0.12, 0.15, 0.20' },
];

const METRIC_OPTIONS: { key: SweepMetricKey; label: string; suffix: string; lowerBetter?: boolean }[] = [
  { key: 'sharpeRatio', label: '夏普比率 (Sharpe)', suffix: '' },
  { key: 'annualizedReturnPct', label: '年化收益 %', suffix: '%' },
  { key: 'totalReturnPct', label: '累计收益 %', suffix: '%' },
  { key: 'calmarRatio', label: '卡玛比率 (Calmar)', suffix: '' },
  { key: 'maxDrawdownPct', label: '最大回撤 %', suffix: '%', lowerBetter: true },
  { key: 'winRatePct', label: '胜率 %', suffix: '%' },
];

function parseAxisValues(raw: string): any[] {
  return raw
    .split(/[,，;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((tok) => {
      if (tok === 'true') return true;
      if (tok === 'false') return false;
      const n = Number(tok);
      return Number.isFinite(n) ? n : tok;
    });
}

function getRowMetric(row: QuantParamSweepRow, key: SweepMetricKey): number | null {
  const m = row.metrics || {};
  let v: any;
  if (key === 'sharpeRatio') v = row.sharpeRatio ?? row.sharpe ?? m.sharpeRatio ?? m.sharpe;
  else if (key === 'calmarRatio') v = row.calmarRatio ?? row.calmar ?? m.calmarRatio ?? m.calmar;
  else if (key === 'annualizedReturnPct') v = row.annualizedReturnPct ?? m.annualizedReturnPct;
  else if (key === 'totalReturnPct') v = row.totalReturnPct ?? m.totalReturnPct;
  else if (key === 'maxDrawdownPct') v = row.maxDrawdownPct ?? m.maxDrawdownPct;
  else if (key === 'winRatePct') v = row.winRatePct ?? m.winRatePct;
  const num = Number(v);
  return v != null && Number.isFinite(num) ? num : null;
}

function fmtMetricVal(v: number | null, suffix = '', digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}${suffix}`;
}

export const ParamSweepPanel: React.FC<ParamSweepPanelProps> = React.memo(({
  basePayloadBuilder,
  envAvailable,
  isReplaying,
  onApplyAndRunCombo,
  onToast,
}) => {
  const { colorConvention } = useI18n();
  const upToken = colorConvention === 'global_green_up' ? 'var(--emerald)' : 'var(--crimson)';
  const downToken = colorConvention === 'global_green_up' ? 'var(--crimson)' : 'var(--emerald)';
  const [axes, setAxes] = useState<ParamAxisDraft[]>([
    { id: 'ax-1', key: 'buyTopN', valuesText: '5, 10, 15, 20, 30' },
    { id: 'ax-2', key: 'rebalanceDays', valuesText: '5, 10, 15, 20, 40' },
  ]);
  const [sortMetric, setSortMetric] = useState<SweepMetricKey>('sharpeRatio');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [maxCombos, setMaxCombos] = useState<number>(200);
  const [minTrades, setMinTrades] = useState<number>(0);
  const [maxDdFilter, setMaxDdFilter] = useState<string>('');
  const [queue, setQueue] = useState<SweepBatchEntry[]>([]);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);

  const tableScrollRef = useRef<HTMLDivElement | null>(null);

  const parsedGrid = useMemo(() => {
    const grid: Record<string, any[]> = {};
    let totalCombos = 1;
    let validAxes = 0;
    for (const ax of axes) {
      const k = ax.key.trim();
      const vals = parseAxisValues(ax.valuesText);
      if (k && vals.length > 0) {
        grid[k] = vals;
        totalCombos *= vals.length;
        validAxes += 1;
      }
    }
    return { grid, totalCombos: validAxes > 0 ? totalCombos : 0, validAxes };
  }, [axes]);

  const activeBatch = useMemo(
    () => queue.find((b) => b.id === activeBatchId) || queue[0] || null,
    [queue, activeBatchId]
  );

  const activeResp = activeBatch?.response || null;

  const sortedRows = useMemo(() => {
    const raw = activeResp?.rows || [];
    if (!raw.length) return [];
    const copy = [...raw];
    copy.sort((a, b) => {
      const av = getRowMetric(a, sortMetric);
      const bv = getRowMetric(b, sortMetric);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return sortDir === 'desc' ? bv - av : av - bv;
    });
    return copy;
  }, [activeResp?.rows, sortMetric, sortDir]);

  const axisKeys = useMemo(() => {
    if (activeResp?.axisKeys && activeResp.axisKeys.length > 0) return activeResp.axisKeys;
    if (activeBatch?.paramGrid) return Object.keys(activeBatch.paramGrid);
    if (sortedRows[0]?.params) return Object.keys(sortedRows[0].params);
    return [];
  }, [activeResp?.axisKeys, activeBatch?.paramGrid, sortedRows]);

  // 2D Heatmap aggregation over first two sweep axes (takes best cell when >2 axes)
  const heatmapData = useMemo(() => {
    if (axisKeys.length < 2 || sortedRows.length === 0) return null;
    const xKey = axisKeys[0];
    const yKey = axisKeys[1];
    const xVals = Array.from(new Set(sortedRows.map((r) => String(r.params?.[xKey] ?? ''))));
    const yVals = Array.from(new Set(sortedRows.map((r) => String(r.params?.[yKey] ?? ''))));
    const numSort = (a: string, b: string) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
      return a.localeCompare(b);
    };
    xVals.sort(numSort);
    yVals.sort(numSort);

    const lowerBetter = METRIC_OPTIONS.find((m) => m.key === sortMetric)?.lowerBetter ?? false;
    const cellMap = new Map<string, { val: number | null; row: QuantParamSweepRow }>();
    let minVal = Infinity;
    let maxVal = -Infinity;

    for (const row of sortedRows) {
      const xv = String(row.params?.[xKey] ?? '');
      const yv = String(row.params?.[yKey] ?? '');
      const k = `${xv}||${yv}`;
      const v = getRowMetric(row, sortMetric);
      const prev = cellMap.get(k);
      const better =
        !prev ||
        (v != null &&
          (prev.val == null || (lowerBetter ? v < prev.val : v > prev.val)));
      if (better) {
        cellMap.set(k, { val: v, row });
      }
      if (v != null && Number.isFinite(v)) {
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
    }

    return {
      xKey,
      yKey,
      xVals,
      yVals,
      cellMap,
      minVal: Number.isFinite(minVal) ? minVal : 0,
      maxVal: Number.isFinite(maxVal) ? maxVal : 1,
      lowerBetter,
    };
  }, [axisKeys, sortedRows, sortMetric]);

  const win = useVirtualWindow({
    itemCount: sortedRows.length,
    itemHeight: 34,
    overscan: 8,
    threshold: 50,
    scrollRef: tableScrollRef,
    defaultViewportHeight: 380,
    headerOffset: 34,
  });
  const visibleRows = win.isVirtualized ? sortedRows.slice(win.startIndex, win.endIndex) : sortedRows;

  const handleRunSweep = async () => {
    if (isReplaying) {
      onToast('历史回溯态下禁止发起实时扫参任务');
      return;
    }
    if (!envAvailable) {
      onToast('请先在「本地数据仓管理」初始化量化引擎环境');
      return;
    }
    if (parsedGrid.validAxes === 0 || parsedGrid.totalCombos === 0) {
      onToast('请至少配置 1 个有效参数维度及其取值列表');
      return;
    }
    const baseSpec = basePayloadBuilder();
    const batchId = `sweep-${Date.now().toString(36)}`;
    const label = `${Object.entries(parsedGrid.grid)
      .map(([k, v]) => `${k}(${v.length})`)
      .join(' × ')} · ${Math.min(parsedGrid.totalCombos, maxCombos)}组`;
    const entry: SweepBatchEntry = {
      id: batchId,
      label,
      startedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      status: 'running',
      paramGrid: parsedGrid.grid,
    };
    setQueue((prev) => [entry, ...prev].slice(0, 12));
    setActiveBatchId(batchId);

    try {
      const ddNum = maxDdFilter.trim() ? Number(maxDdFilter) : undefined;
      const res = await api.runQuantParamSweep({
        ...baseSpec,
        paramGrid: parsedGrid.grid,
        sortBy: sortMetric,
        maxCombos: Math.max(1, Math.min(2000, maxCombos)),
        minTrades: Math.max(0, minTrades),
        ...(ddNum != null && Number.isFinite(ddNum) ? { maxDrawdownPct: ddNum } : {}),
      });
      setQueue((prev) =>
        prev.map((it) =>
          it.id === batchId ? { ...it, status: 'completed', response: res } : it
        )
      );
      const ms = Math.round(res.elapsedMs || 0);
      onToast(
        `参数网格扫参完成：${res.completedCombos}/${res.totalCombos} 组，引擎 ${res.engine || 'numba'}，耗时 ${ms} ms`
      );
    } catch (err: any) {
      const msg = String(err?.message || err || '扫参失败');
      setQueue((prev) =>
        prev.map((it) =>
          it.id === batchId ? { ...it, status: 'failed', error: msg } : it
        )
      );
      onToast(`参数扫参失败：${msg}`);
    }
  };

  const selectedMetricMeta = METRIC_OPTIONS.find((m) => m.key === sortMetric) || METRIC_OPTIONS[0];
  const runningCount = queue.filter((q) => q.status === 'running').length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Sweep Configurator Card */}
      <section className="cockpit-sheet" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Grid3x3 size={16} color="var(--navy)" />
              <strong style={{ fontSize: 14.5 }}>百组参数网格极速扫参 & 批量对比队列</strong>
              <span className="badge badge-teal mono" style={{ fontSize: 10.5 }}>
                Numba 16核并行 · 非阻塞队列
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              基于当前策略工作区的市场、时间区间、股票池与因子组合，一次并行扫描多组超参数组合并生成 Sharpe / 收益 / 回撤热力图，点选任意格子即可一键精跑完整报告。
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="badge mono" style={{ fontSize: 11.5 }}>
              组合数：{parsedGrid.totalCombos} 组{parsedGrid.totalCombos > maxCombos ? `（上限截断 ${maxCombos}）` : ''}
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!envAvailable || isReplaying || parsedGrid.totalCombos === 0}
              onClick={() => void handleRunSweep()}
            >
              {runningCount > 0 ? <Loader2 size={13} className="spin" /> : <Zap size={13} />}
              {runningCount > 0 ? `追加并发扫参 (${runningCount} 运行中)` : '一键极速网格扫参'}
            </button>
          </div>
        </div>

        {/* Parameter Axes Builder */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
          {axes.map((ax, idx) => (
            <div
              key={ax.id}
              style={{
                display: 'grid',
                gridTemplateColumns: '44px minmax(180px, 230px) minmax(240px, 1fr) auto',
                gap: 8,
                alignItems: 'center',
              }}
            >
              <span className="badge mono" style={{ justifyContent: 'center', fontSize: 11 }}>
                轴 {idx + 1}
              </span>
              <select
                className="select mono"
                style={{ height: 30, fontSize: 12 }}
                value={PARAM_PRESET_OPTIONS.some((p) => p.key === ax.key) ? ax.key : '__custom'}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === '__custom') return;
                  const preset = PARAM_PRESET_OPTIONS.find((p) => p.key === v);
                  setAxes((prev) =>
                    prev.map((item) =>
                      item.id === ax.id
                        ? { ...item, key: v, valuesText: preset?.sample || item.valuesText }
                        : item
                    )
                  );
                }}
              >
                {PARAM_PRESET_OPTIONS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
                {!PARAM_PRESET_OPTIONS.some((p) => p.key === ax.key) && (
                  <option value="__custom">{ax.key}</option>
                )}
              </select>
              <input
                className="input mono"
                style={{ height: 30, fontSize: 12 }}
                value={ax.valuesText}
                onChange={(e) =>
                  setAxes((prev) =>
                    prev.map((item) => (item.id === ax.id ? { ...item, valuesText: e.target.value } : item))
                  )
                }
                placeholder="逗号分隔候选值，如 5, 10, 15, 20, 30"
              />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={axes.length <= 1}
                onClick={() => setAxes((prev) => prev.filter((item) => item.id !== ax.id))}
                title="删除该参数轴"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={axes.length >= 4}
              onClick={() => {
                const used = new Set(axes.map((a) => a.key));
                const nextPreset = PARAM_PRESET_OPTIONS.find((p) => !used.has(p.key)) || PARAM_PRESET_OPTIONS[0];
                setAxes((prev) => [
                  ...prev,
                  { id: `ax-${Date.now().toString(36)}`, key: nextPreset.key, valuesText: nextPreset.sample },
                ]);
              }}
            >
              <Plus size={12} /> 添加参数维度
            </button>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>排序/热力指标</span>
              <select
                className="select"
                style={{ height: 28, fontSize: 11.5, width: 'auto' }}
                value={sortMetric}
                onChange={(e) => {
                  const next = e.target.value as SweepMetricKey;
                  setSortMetric(next);
                  const lb = METRIC_OPTIONS.find((m) => m.key === next)?.lowerBetter;
                  setSortDir(lb ? 'asc' : 'desc');
                }}
              >
                {METRIC_OPTIONS.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>上限组合</span>
              <input
                type="number"
                className="input mono"
                style={{ width: 72, height: 28, fontSize: 11.5 }}
                min={1}
                max={2000}
                value={maxCombos}
                onChange={(e) => setMaxCombos(Number(e.target.value) || 100)}
              />
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>最少成交</span>
              <input
                type="number"
                className="input mono"
                style={{ width: 64, height: 28, fontSize: 11.5 }}
                min={0}
                value={minTrades}
                onChange={(e) => setMinTrades(Number(e.target.value) || 0)}
              />
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
              <span style={{ color: 'var(--text-muted)' }}>回撤上限%</span>
              <input
                type="number"
                className="input mono"
                style={{ width: 68, height: 28, fontSize: 11.5 }}
                placeholder="不限"
                value={maxDdFilter}
                onChange={(e) => setMaxDdFilter(e.target.value)}
              />
            </label>
          </div>
        </div>
      </section>

      {/* Batch Queue Strip */}
      {queue.length > 0 && (
        <section className="cockpit-sheet" style={{ padding: '10px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
              扫参批量队列 ({queue.length})
            </span>
            {queue.map((b) => {
              const isSelected = activeBatch?.id === b.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  className={`btn btn-sm ${isSelected ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ fontSize: 11.5 }}
                  onClick={() => setActiveBatchId(b.id)}
                >
                  {b.status === 'running' && <Loader2 size={11} className="spin" />}
                  {b.status === 'completed' && <Sparkles size={11} />}
                  <span className="mono">{b.startedAt}</span>
                  <span>{b.label}</span>
                  {b.response?.elapsedMs != null && (
                    <span className="badge mono" style={{ fontSize: 10 }}>
                      {Math.round(b.response.elapsedMs)}ms
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Active Batch Result: Summary + 2D Heatmap + Virtualized Sortable Table */}
      {activeBatch?.status === 'running' && (
        <div className="cockpit-sheet" style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)' }}>
          <Loader2 size={20} className="spin" style={{ marginBottom: 6 }} />
          <div style={{ fontSize: 13 }}>正在多核并行扫描参数网格（{activeBatch.label}）… 你仍可自由修改上方条件并追加下一批次。</div>
        </div>
      )}

      {activeBatch?.status === 'failed' && (
        <div className="cockpit-sheet" style={{ padding: 16, color: 'var(--crimson)', fontSize: 12.5 }}>
          扫参任务失败：{activeBatch.error}
        </div>
      )}

      {activeResp && (
        <>
          {/* Summary KPI Strip */}
          <section className="cockpit-sheet" style={{ padding: '10px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
              <span className="badge badge-emerald mono">
                完成 {activeResp.completedCombos}/{activeResp.totalCombos} 组
              </span>
              <span className="badge badge-navy mono">
                耗时 {Math.round(activeResp.elapsedMs || 0)} ms
                {activeResp.elapsedMs > 0 && activeResp.completedCombos > 0
                  ? ` (${Math.round((activeResp.completedCombos / activeResp.elapsedMs) * 1000)} 组/秒)`
                  : ''}
              </span>
              {activeResp.engine && (
                <span className="badge mono" style={{ fontSize: 10.5 }}>
                  引擎：{activeResp.engine}
                </span>
              )}
              {activeResp.bestParams && (
                <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                  最优组合：{Object.entries(activeResp.bestParams).map(([k, v]) => `${k}=${v}`).join(' · ')}
                </span>
              )}
            </div>
            {activeResp.bestParams && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => onApplyAndRunCombo(activeResp.bestParams!, true)}
              >
                <Play size={12} /> 最优参数一键精跑完整报告
              </button>
            )}
          </section>

          {/* 2D Parameter Heatmap */}
          {heatmapData && (
            <section className="cockpit-sheet" style={{ padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13 }}>
                  <Flame size={14} color="var(--crimson)" />
                  二维参数热力矩阵：{heatmapData.xKey}（行） × {heatmapData.yKey}（列） · 指标：{selectedMetricMeta.label}
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  点击任意单元格即可套用该组参数并查看或运行完整绩效报告
                </span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="data-table mono" style={{ width: '100%', fontSize: 11.5, textAlign: 'center' }}>
                  <thead>
                    <tr>
                      <th style={{ textAlign: 'left' }}>
                        {heatmapData.xKey} \ {heatmapData.yKey}
                      </th>
                      {heatmapData.yVals.map((yv) => (
                        <th key={yv}>{yv}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {heatmapData.xVals.map((xv) => (
                      <tr key={xv}>
                        <td style={{ fontWeight: 700, textAlign: 'left' }}>{xv}</td>
                        {heatmapData.yVals.map((yv) => {
                          const cell = heatmapData.cellMap.get(`${xv}||${yv}`);
                          if (!cell || cell.val == null) {
                            return (
                              <td key={yv} style={{ color: 'var(--text-muted)' }}>
                                —
                              </td>
                            );
                          }
                          const span = Math.max(1e-6, heatmapData.maxVal - heatmapData.minVal);
                          const normRaw = (cell.val - heatmapData.minVal) / span;
                          const score01 = heatmapData.lowerBetter ? 1 - normRaw : normRaw;
                          const mixPct = Math.round(8 + Math.abs(score01 - 0.5) * 68);
                          const bg =
                            score01 >= 0.5
                              ? `color-mix(in srgb, ${upToken} ${mixPct}%, transparent)`
                              : `color-mix(in srgb, ${downToken} ${mixPct}%, transparent)`;
                          const rKey = String(cell.row.comboId);
                          const isPicked = selectedRowKey === rKey;
                          const sh = getRowMetric(cell.row, 'sharpeRatio');
                          const ret = getRowMetric(cell.row, 'annualizedReturnPct');
                          const dd = getRowMetric(cell.row, 'maxDrawdownPct');
                          return (
                            <td
                              key={yv}
                              onClick={() => {
                                setSelectedRowKey(rKey);
                                onApplyAndRunCombo(cell.row.params, false);
                              }}
                              onDoubleClick={() => onApplyAndRunCombo(cell.row.params, true)}
                              title={`${heatmapData.xKey}=${xv}, ${heatmapData.yKey}=${yv}\nSharpe: ${fmtMetricVal(sh)}\n年化: ${fmtMetricVal(ret, '%')}\n最大回撤: ${fmtMetricVal(dd, '%')}\n单击套用参数 · 双击直接运行完整报告`}
                              style={{
                                background: bg,
                                cursor: 'pointer',
                                fontWeight: isPicked ? 800 : 600,
                                outline: isPicked ? '2px solid var(--navy)' : undefined,
                                transition: 'transform 0.1s ease',
                              }}
                            >
                              <div>{fmtMetricVal(cell.val, selectedMetricMeta.suffix)}</div>
                              {sortMetric !== 'maxDrawdownPct' && dd != null && (
                                <div style={{ fontSize: 9.5, opacity: 0.78 }}>DD {dd.toFixed(1)}%</div>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Virtualized Sortable Results Grid */}
          <section className="cockpit-sheet" style={{ padding: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13 }}>
                <BarChart3 size={14} color="var(--navy)" />
                全量参数组合明细榜（{sortedRows.length} 组）
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
              >
                当前按 {selectedMetricMeta.label} {sortDir === 'desc' ? '降序 ↓' : '升序 ↑'}
              </button>
            </div>
            <div ref={tableScrollRef} style={{ overflowX: 'auto', maxHeight: 380, overflowY: 'auto' }}>
              <table className="data-table mono" style={{ width: '100%', fontSize: 11.5 }}>
                <thead style={{ position: 'sticky', top: 0, zIndex: 2, background: 'var(--bg-sidebar)' }}>
                  <tr>
                    <th>#</th>
                    {axisKeys.map((k) => (
                      <th key={k}>{k}</th>
                    ))}
                    <th style={{ textAlign: 'right', cursor: 'pointer' }} onClick={() => setSortMetric('sharpeRatio')}>Sharpe</th>
                    <th style={{ textAlign: 'right', cursor: 'pointer' }} onClick={() => setSortMetric('annualizedReturnPct')}>年化%</th>
                    <th style={{ textAlign: 'right', cursor: 'pointer' }} onClick={() => setSortMetric('totalReturnPct')}>总收益%</th>
                    <th style={{ textAlign: 'right', cursor: 'pointer' }} onClick={() => setSortMetric('maxDrawdownPct')}>最大回撤%</th>
                    <th style={{ textAlign: 'right', cursor: 'pointer' }} onClick={() => setSortMetric('calmarRatio')}>Calmar</th>
                    <th style={{ textAlign: 'right', cursor: 'pointer' }} onClick={() => setSortMetric('winRatePct')}>胜率%</th>
                    <th style={{ textAlign: 'right' }}>成交数</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  <VirtualTableSpacerRow colSpan={axisKeys.length + 9} height={win.topPadding} />
                  {visibleRows.map((row, idx) => {
                    const rank = (win.isVirtualized ? win.startIndex : 0) + idx + 1;
                    const sh = getRowMetric(row, 'sharpeRatio');
                    const ann = getRowMetric(row, 'annualizedReturnPct');
                    const tot = getRowMetric(row, 'totalReturnPct');
                    const dd = getRowMetric(row, 'maxDrawdownPct');
                    const cal = getRowMetric(row, 'calmarRatio');
                    const wr = getRowMetric(row, 'winRatePct');
                    const tc = row.tradeCount ?? (row.metrics as any)?.tradeCount ?? null;
                    const isPicked = selectedRowKey === String(row.comboId);
                    return (
                      <tr
                        key={String(row.comboId)}
                        style={{
                          height: 34,
                          background: isPicked ? 'var(--navy-soft)' : undefined,
                        }}
                      >
                        <td style={{ color: 'var(--text-muted)' }}>{rank}</td>
                        {axisKeys.map((k) => (
                          <td key={k} style={{ fontWeight: 700 }}>
                            {String(row.params?.[k] ?? '—')}
                          </td>
                        ))}
                        <td style={{ textAlign: 'right', fontWeight: 700, color: sh != null && sh >= 1 ? upToken : 'var(--text)' }}>
                          {fmtMetricVal(sh)}
                        </td>
                        <td style={{ textAlign: 'right', color: ann == null ? 'var(--text-muted)' : ann >= 0 ? upToken : downToken }}>
                          {fmtMetricVal(ann, '%')}
                        </td>
                        <td style={{ textAlign: 'right', color: tot == null ? 'var(--text-muted)' : tot >= 0 ? upToken : downToken }}>
                          {fmtMetricVal(tot, '%')}
                        </td>
                        <td style={{ textAlign: 'right', color: 'var(--amber)' }}>
                          {fmtMetricVal(dd, '%')}
                        </td>
                        <td style={{ textAlign: 'right' }}>{fmtMetricVal(cal)}</td>
                        <td style={{ textAlign: 'right' }}>{fmtMetricVal(wr, '%', 1)}</td>
                        <td style={{ textAlign: 'right' }}>{tc != null ? Number(tc).toLocaleString() : '—'}</td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            style={{ padding: '2px 7px', fontSize: 11 }}
                            onClick={() => {
                              setSelectedRowKey(String(row.comboId));
                              onApplyAndRunCombo(row.params, true);
                            }}
                          >
                            <Play size={10} /> 精跑报告
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  <VirtualTableSpacerRow colSpan={axisKeys.length + 9} height={win.bottomPadding} />
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
});
