import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  FileText,
  Layers,
  Loader2,
  Printer,
  RefreshCw,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { QuoteFreshness } from './QuoteFreshness';
import { formatQuoteTime } from '../utils/quoteFreshness';
import type {
  MarketTempMarket,
  MarketTempSummaryGroup,
  MarketTempSummaryItem,
  MarketTempSummaryResponse,
} from '../types';

export interface IndexSummaryPanelProps {
  isActive: boolean;
  asOfDate?: string | null;
  isReplaying?: boolean;
  onMergeToLedger?: (markdownText: string) => void;
  onOpenPositionDetail?: (market: MarketTempMarket, indexId: string) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(v)) return '--';
  return v.toFixed(digits);
}

function fmtPrice(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '--';
  if (Math.abs(v) >= 1000) {
    return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  return v.toFixed(2);
}

function instrumentPrice(item: MarketTempSummaryItem): string {
  return fmtPrice(item.close) + (item.instrument?.priceUnit === 'currency' ? ' ' + item.instrument.currency : '');
}

function positionLabel(item: MarketTempSummaryItem): string {
  return item.positionBasis === 'price_proxy' ? '价格代理试算' :
    item.positionBasis === 'historical_recalculation' ? '历史重算' :
    item.positionBasis === 'model' ? '模型试算' : '收盘参考仓位';
}

function temperatureAverages(items: MarketTempSummaryItem[], historical: boolean): string {
  const groups = new Map<string, number[]>();
  const showDate = new Set(items.map(item => item.date)).size > 1;
  for (const item of items) {
    if (!Number.isFinite(item.temperature)) continue;
    const basis = item.bScore == null || item.fScore == null ? '价格代理 P' : '三因子 T';
    const phase = historical ? '' : item.barCloseVerified ? '收盘' : '盘中/待核';
    const label = [basis, phase, showDate ? item.date : ''].filter(Boolean).join(' ');
    const values = groups.get(label) || [];
    values.push(item.temperature);
    groups.set(label, values);
  }
  return [...groups].map(([label, values]) =>
    `${label} ${fmtNum(values.reduce((a, b) => a + b, 0) / values.length, 1)}°（${values.length}）`).join(' · ');
}

function averagePositionLabel(items: MarketTempSummaryItem[]): string {
  const values = items.flatMap(it => it.position && it.confirmedPositionDate ? [it.position.executedPosPct] : []);
  if (!values.length) return '';
  const average = values.reduce((a, b) => a + b, 0) / values.length;
  return `收盘参考均仓 ${fmtNum(average, 1)}%（${values.length}）`;
}

function fmtSigned(v: number | null | undefined, digits = 2, suffix = ''): string {
  if (v == null || !Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function getTempColor(temp: number | null | undefined): string {
  if (temp == null || !Number.isFinite(temp)) return 'var(--text-muted)';
  if (temp >= 70) return 'var(--crimson)';
  if (temp >= 55) return 'var(--amber)';
  if (temp >= 30) return 'var(--navy)';
  return 'var(--teal)';
}

function getStateTone(state?: string | null): { color: string; bg: string } {
  const s = String(state || '');
  if (s.includes('升温确认')) {
    return { color: 'var(--crimson)', bg: 'color-mix(in srgb, var(--crimson) 12%, transparent)' };
  }
  if (s.includes('升温') || s.includes('偏暖') || s.includes('高温')) {
    return { color: 'var(--amber)', bg: 'color-mix(in srgb, var(--amber) 13%, transparent)' };
  }
  if (s.includes('降温确认') || s.includes('低温') || s.includes('阴跌')) {
    return { color: 'var(--teal)', bg: 'color-mix(in srgb, var(--teal) 13%, transparent)' };
  }
  if (s.includes('降温') || s.includes('回落') || s.includes('偏冷')) {
    return { color: 'var(--emerald)', bg: 'color-mix(in srgb, var(--emerald) 12%, transparent)' };
  }
  return { color: 'var(--text-secondary)', bg: 'var(--bg-soft)' };
}

/* ============================================================================
   3 张零基线 / 100% 浅灰底轨迷你诊断图
   ============================================================================ */

const ChannelRangeMiniChart: React.FC<{ item: MarketTempSummaryItem }> = ({ item }) => {
  const values = [
    item.rangeFloor,
    item.lowerChannel,
    item.ma60,
    item.ma20,
    item.midChannel,
    item.close,
    item.upperChannel,
    item.nearResistance,
  ].filter((v): v is number => v != null && Number.isFinite(v) && v > 0);

  const minV = values.length ? Math.min(...values) * 0.985 : item.close * 0.9;
  const maxV = values.length ? Math.max(...values) * 1.015 : item.close * 1.1;
  const span = Math.max(1e-6, maxV - minV);
  const toX = (val: number | null | undefined) => {
    if (val == null || !Number.isFinite(val)) return null;
    const pct = Math.max(0, Math.min(1, (val - minV) / span));
    return 10 + pct * 240;
  };

  const closeX = toX(item.close) ?? 130;
  const lowX = toX(item.lowerChannel);
  const highX = toX(item.upperChannel);
  const ma20X = toX(item.ma20);
  const ma60X = toX(item.ma60);
  const resX = toX(item.nearResistance);
  const floorX = toX(item.rangeFloor);

  const channelWidth =
    lowX != null && highX != null && highX > lowX ? Math.max(0, highX - lowX) : 0;

  return (
    <div className="index-summary-diag-card">
      <div className="index-summary-diag-title">
        <span>① 强弱通道与关键位</span>
        <span className="mono" style={{ color: 'var(--text)', fontWeight: 700 }}>
          现价 {instrumentPrice(item)}
        </span>
      </div>
      <svg viewBox="0 0 260 44" width="100%" height="44" style={{ display: 'block' }}>
        {/* 100% 浅灰底轨 */}
        <rect x="10" y="12" width="240" height="10" rx="5" fill="#e2e8f0" opacity="0.85" />
        {/* 通道带 */}
        {lowX != null && channelWidth > 0 && (
          <rect
            x={lowX}
            y="12"
            width={channelWidth}
            height="10"
            rx="4"
            fill="var(--navy)"
            opacity="0.22"
          />
        )}
        {/* 支撑 / 阻力标记线 */}
        {floorX != null && (
          <line x1={floorX} y1="6" x2={floorX} y2="28" stroke="var(--teal)" strokeWidth="1.5" strokeDasharray="2 2" />
        )}
        {resX != null && (
          <line x1={resX} y1="6" x2={resX} y2="28" stroke="var(--crimson)" strokeWidth="1.5" strokeDasharray="2 2" />
        )}
        {/* MA60 & MA20 */}
        {ma60X != null && (
          <line x1={ma60X} y1="8" x2={ma60X} y2="26" stroke="var(--amber)" strokeWidth="1.8" />
        )}
        {ma20X != null && (
          <line x1={ma20X} y1="8" x2={ma20X} y2="26" stroke="var(--navy)" strokeWidth="1.8" />
        )}
        {/* 现价锚点 */}
        <circle cx={closeX} cy="17" r="5.5" fill="var(--bg-elev)" stroke="var(--crimson)" strokeWidth="2.5" />
        <text x="10" y="40" fontSize="9" fill="var(--text-muted)" className="mono">
          下沿 {fmtPrice(minV)}
        </text>
        <text x="250" y="40" fontSize="9" textAnchor="end" fill="var(--text-muted)" className="mono">
          上沿 {fmtPrice(maxV)}
        </text>
      </svg>
      <div className="index-summary-macd-meta mono" style={{ color: 'var(--text-secondary)' }}>
        <span>20日 {fmtPrice(item.ma20)}</span>
        <span>60日 {fmtPrice(item.ma60)}</span>
      </div>
      <div className="index-summary-macd-meta mono">
        <span>支撑 {fmtPrice(item.rangeFloor ?? item.lowerChannel)}</span>
        <span>阻力 {fmtPrice(item.nearResistance ?? item.upperChannel)}</span>
      </div>
    </div>
  );
};

const MacdMiniChart: React.FC<{ item: MarketTempSummaryItem }> = ({ item }) => {
  const { macd } = item;
  const maxAbs = Math.max(
    1,
    Math.abs(macd.dif),
    Math.abs(macd.dea),
    Math.abs(macd.hist)
  );
  const toOffset = (v: number) => Math.max(-1, Math.min(1, v / maxAbs)) * 98;
  const zeroX = 130;
  const rawHistW = Number.isFinite(macd.hist) ? Math.abs(toOffset(macd.hist)) : 0;
  const histW = macd.hist === 0 ? 0 : rawHistW;
  const histX = macd.hist >= 0 ? zeroX : zeroX - histW;
  const difX = zeroX + toOffset(macd.dif);
  const deaX = zeroX + toOffset(macd.dea);

  const signalBadge =
    macd.signal === 'bullish'
      ? { label: '多头柱体', color: 'var(--crimson)' }
      : macd.signal === 'bearish'
      ? { label: '空头柱体', color: 'var(--teal)' }
      : { label: '中性走平', color: 'var(--text-muted)' };

  return (
    <div className="index-summary-diag-card">
      <div className="index-summary-diag-title">
        <span>② MACD 动能与交叉</span>
        <span style={{ color: signalBadge.color, fontWeight: 700 }}>{signalBadge.label}</span>
      </div>
      <svg viewBox="0 0 260 54" width="100%" height="54" style={{ display: 'block' }}>
        {/* 100% 浅灰底轨 */}
        <rect x="10" y="16" width="240" height="12" rx="4" fill="#e2e8f0" opacity="0.85" />
        {/* 零基线 */}
        <line x1={zeroX} y1="11" x2={zeroX} y2="33" stroke="#64748b" strokeWidth="1.4" />
        {/* MACD 柱体从零基线出发（零值保持 0px 零宽） */}
        {histW > 0 && (
          <rect
            x={histX}
            y="17"
            width={histW}
            height="10"
            rx="2"
            fill={macd.hist >= 0 ? 'var(--crimson)' : 'var(--teal)'}
            opacity="0.82"
          />
        )}
        {/* DEA 与 DIF 位置点 */}
        <circle cx={deaX} cy="22" r="3.5" fill="var(--amber)" />
        <circle cx={difX} cy="22" r="3.5" fill="var(--navy)" />
        <text x="10" y="45" fontSize="9.2" fill="var(--text-secondary)" className="mono">
          DIF {fmtSigned(macd.dif)} · DEA {fmtSigned(macd.dea)} · 柱 {fmtSigned(macd.hist)}
        </text>
      </svg>
      <div className="index-summary-macd-meta mono">
        <span>
          金叉：{macd.lastGoldenCrossDate ? `${macd.lastGoldenCrossDate} (${macd.lastGoldenCrossBarsAgo}日)` : '近期无'}
        </span>
        <span>
          死叉：{macd.lastDeathCrossDate ? `${macd.lastDeathCrossDate} (${macd.lastDeathCrossBarsAgo}日)` : '近期无'}
        </span>
      </div>
    </div>
  );
};

const ThreeFactorMiniBars: React.FC<{ item: MarketTempSummaryItem }> = ({ item }) => {
  const rows: {
    key: string;
    label: string;
    score: number | null;
    contrib: number | null;
    color: string;
  }[] = [
    { key: 'P', label: '价格强度 P (45%)', score: item.pScore, contrib: item.contribP, color: 'var(--navy)' },
    { key: 'B', label: '个股广度 B (35%)', score: item.bScore ?? null, contrib: item.contribB ?? null, color: 'var(--teal)' },
    { key: 'F', label: '成交参与 F (20%)', score: item.fScore ?? null, contrib: item.contribF ?? null, color: 'var(--amber)' },
  ];

  return (
    <div className="index-summary-diag-card">
      <div className="index-summary-diag-title">
        <span>③ 三线参与度与贡献拆解</span>
        <span className="mono" style={{ color: getTempColor(item.temperature), fontWeight: 700 }}>
          T = {fmtNum(item.temperature, 1)}
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
        {rows.map((r) => {
          const hasVal = r.score != null && Number.isFinite(r.score);
          const pct = hasVal ? Math.max(0, Math.min(100, r.score as number)) : 0;
          const barW = pct > 0 ? (pct / 100) * 240 : 0;
          return (
            <div key={r.key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--text-secondary)' }}>
                <span>{r.label}</span>
                <span className="mono">
                  {hasVal ? `${fmtNum(r.score, 1)} 分` : '待补'}
                  {r.contrib != null && Number.isFinite(r.contrib) && (
                    <span
                      style={{
                        marginLeft: 5,
                        color: r.contrib >= 0 ? 'var(--crimson)' : 'var(--teal)',
                        fontWeight: 600,
                      }}
                    >
                      ({fmtSigned(r.contrib, 1)})
                    </span>
                  )}
                </span>
              </div>
              <svg viewBox="0 0 240 8" width="100%" height="8" style={{ display: 'block' }}>
                {/* 100% 浅灰底轨 */}
                <rect x="0" y="0" width="240" height="8" rx="4" fill="#e2e8f0" opacity="0.88" />
                {hasVal && barW > 0 && (
                  <rect
                    x="0"
                    y="0"
                    width={barW}
                    height="8"
                    rx="4"
                    fill={r.color}
                  />
                )}
              </svg>
            </div>
          );
        })}
      </div>
    </div>
  );
};

/* ============================================================================
   Main Panel Component
   ============================================================================ */

export const IndexSummaryPanel: React.FC<IndexSummaryPanelProps> = ({
  isActive,
  asOfDate,
  isReplaying = false,
  onMergeToLedger,
  onOpenPositionDetail,
  onToast,
}) => {
  const { pctColor, formatPct } = useI18n();
  const [loadedSummary, setLoadedSummary] = useState<{
    key: string;
    response: MarketTempSummaryResponse;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showArchive, setShowArchive] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({
    cn_all: true,
    hs300: true,
    spx: true,
  });

  const seqRef = useRef(0);
  const effectiveAsOf = isReplaying && asOfDate ? asOfDate : null;
  const requestedKey = effectiveAsOf || 'latest';
  const archiveView = Boolean(effectiveAsOf && showArchive);
  const data = loadedSummary && loadedSummary.key === requestedKey ? loadedSummary.response : null;
  const loadedAsOfDate = loadedSummary?.key ?? null;

  useEffect(() => {
    seqRef.current += 1;
    setLoadedSummary((prev) => (prev && prev.key === requestedKey ? prev : null));
    setError(null);
  }, [requestedKey]);

  const loadSummary = useCallback(
    async (force = false) => {
      const seq = ++seqRef.current;
      const reqKey = requestedKey;
      setLoading(true);
      setError(null);
      setLoadedSummary(null);
      try {
        const res = await api.getMarketTempSummary(effectiveAsOf, force);
        if (seq !== seqRef.current) return;
        if (!res || res.ok === false) {
          const msg = res?.error || '获取多指数横向总结失败，请稍后重试';
          setLoadedSummary(null);
          setError(msg);
          onToast(msg, 'error');
          return;
        }
        if (effectiveAsOf && res.asOfDate && res.asOfDate !== effectiveAsOf) {
          const msg = `截面日期不匹配（请求 ${effectiveAsOf}，返回 ${res.asOfDate}）`;
          setLoadedSummary(null);
          setError(msg);
          onToast(msg, 'error');
          return;
        }
        setLoadedSummary({ key: reqKey, response: res });
      } catch (err: any) {
        if (seq !== seqRef.current) return;
        const msg = err?.message || '获取多指数横向总结失败，请稍后重试';
        setLoadedSummary(null);
        setError(msg);
        onToast(msg, 'error');
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [effectiveAsOf, requestedKey, onToast]
  );

  useEffect(() => {
    if (!isActive) return;
    loadSummary(false);
  }, [isActive, loadSummary]);

  const toggleGroup = (mkt: MarketTempMarket) => {
    setCollapsedGroups((prev) => ({ ...prev, [mkt]: !prev[mkt] }));
  };

  const toggleItemExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const expandAllInGroup = (group: MarketTempSummaryGroup, open: boolean) => {
    setExpandedIds((prev) => {
      const next = { ...prev };
      for (const it of group.items) next[it.id] = open;
      return next;
    });
  };

  const allIndicesCount = data?.indices?.length || 0;
  const isDataBound = Boolean(
    data &&
      !loading &&
      !error &&
      loadedAsOfDate === requestedKey &&
      Array.isArray(data.indices) &&
      data.indices.length > 0
  );
  const archived = data?.closeArchive || [];
  const overallTemperatures = temperatureAverages(data?.indices || [], Boolean(effectiveAsOf));
  const canPrint = archiveView ? archived.some(item => item.values) && !loading : isDataBound;

  const handleMergeDraft = () => {
    if (isReplaying) {
      onToast('回溯模式下研判台账处于静默只读态，请退出回溯后再并入今日草稿', 'warning');
      return;
    }
    if (!isDataBound || !data || !data.groups?.length) {
      onToast('当前尚无与截面匹配的多指数汇总数据可并入复盘草稿', 'warning');
      return;
    }
    const lines: string[] = [];
    const targetDate = data.resolvedDate || data.asOfDate || '最新交易日';
    lines.push(`### 跨市场宽基横向汇总（截面日：${targetDate}）`);
    for (const grp of data.groups) {
      lines.push(`\n**${grp.label}**`);
      for (const it of grp.items) {
        const bfStr =
          it.bScore != null && it.fScore != null
            ? `P=${fmtNum(it.pScore, 1)}/B=${fmtNum(it.bScore, 1)}/F=${fmtNum(it.fScore, 1)}`
            : `P=${fmtNum(it.pScore, 1)}(价格代理)`;
        const deltaStr =
          it.position?.posDeltaPct != null && Math.abs(it.position.posDeltaPct) >= 0.05
            ? `（较前日 ${fmtSigned(it.position.posDeltaPct, 1, '%')}）`
            : '';
        const macdTag =
          it.macd.signal === 'bullish' ? 'MACD多头' : it.macd.signal === 'bearish' ? 'MACD空头' : 'MACD中性';
        const posText = it.position
          ? `${positionLabel(it)} ${fmtNum(it.position.executedPosPct, 1)}%${deltaStr} [${it.position.positionTier.label}]${it.confirmedPositionDate ? ' · 收盘 ' + it.confirmedPositionDate : ''}`
          : '正式仓位待确认';
        lines.push(`- ${it.name}(${it.code}) · ${it.date} ${instrumentPrice(it)} (${fmtSigned(it.pct, 2, '%')}) | 温度 ${fmtNum(it.temperature, 1)} [${it.state} · ${bfStr}] | ${macdTag} | ${posText}`);
      }
    }
    const markdownText = lines.join('\n');
    if (onMergeToLedger) {
      onMergeToLedger(markdownText);
    } else {
      onToast('已生成复盘草稿文本，请前往复盘台账查看', 'info');
    }
  };

  const handlePrintPdf = () => {
    if (!canPrint) {
      onToast('当前截面汇总尚未加载完成，暂不可导出 PDF', 'warning');
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <div className="index-summary-root">
      {/* Top Action & Meta Strip */}
      <div className="cockpit-sheet index-summary-toolbar no-print">
        <div className="index-summary-meta">
          <span className="badge badge-navy mono">
            截面：{data?.resolvedDate || effectiveAsOf || '--'}
          </span>
          {effectiveAsOf && (
            <span className="badge badge-amber mono">
              ◷ 历史回溯已锁定至 {effectiveAsOf}
            </span>
          )}
          {isReplaying && (
            <span
              className="badge badge-muted"
              title="回溯模式下研判台账处于静默只读态，请退出回溯后再并入今日草稿"
            >
              回溯只读（退出回溯后可并入草稿）
            </span>
          )}
          {!archiveView && allIndicesCount > 0 && (
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              覆盖 {allIndicesCount} 个标的 · {overallTemperatures}
            </span>
          )}
          {data?.elapsedMs != null && (
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {data.cached ? '缓存命中' : effectiveAsOf ? '截面重算' : '实时聚合'} {data.elapsedMs}ms
            </span>
          )}
        </div>

        <div className="index-summary-actions">
          {effectiveAsOf && (
            <div className="seg-tabs" role="group" aria-label="历史数据口径">
              <button type="button" className={`btn btn-sm ${!archiveView ? 'btn-primary' : ''}`} aria-pressed={!archiveView} onClick={() => setShowArchive(false)}>截面重算</button>
              <button type="button" className={`btn btn-sm ${archiveView ? 'btn-primary' : ''}`} aria-pressed={archiveView} onClick={() => setShowArchive(true)}>收盘归档</button>
            </div>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => loadSummary(true)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} /> 刷新汇总
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={handleMergeDraft}
            disabled={!isDataBound || isReplaying}
            title={
              isReplaying
                ? '回溯模式下研判台账处于静默只读态，请退出回溯后再并入今日草稿'
                : '将 15 只跨市场宽基温度、仓位与 MACD 摘要并入今日复盘草稿'
            }
          >
            <FileText size={13} /> 一键并入今日复盘草稿
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handlePrintPdf}
            disabled={!canPrint}
            title="调用系统打印并导出干净的横向总结观点 PDF"
          >
            <Printer size={13} /> 导出观点 PDF
          </button>
        </div>
      </div>

      {/* Print-Only Header */}
      <div className="index-summary-print-header">
        <h2 style={{ margin: 0, fontSize: 18 }}>三库投研 · 跨市场多指数横向总结报告</h2>
        <div className="mono" style={{ fontSize: 11.5, color: '#475569', marginTop: 4 }}>
          截面日期 {archiveView ? effectiveAsOf : data?.resolvedDate || effectiveAsOf || '--'} ｜ {archiveView
            ? 'A 股收盘归档'
            : `${allIndicesCount} 个标的 · ${overallTemperatures}`}
        </div>
      </div>

      {loading && !data && (
        <div className="cockpit-sheet no-print" style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)' }}>
          <Loader2 size={20} className="spin" style={{ marginBottom: 8 }} />
          <div>正在聚合 A股(7) / 港股(3) / 美股(5) 共 15 只宽基的横向温度与仓位诊断…</div>
        </div>
      )}

      {error && !data && (
        <div className="cockpit-sheet no-print" style={{ padding: 20, color: 'var(--crimson)' }}>
          {error}
        </div>
      )}

      {/* 3 Market Groups (Screen Interactive View): 01 A 股 (7 只) / 02 港股 (3 只) / 03 美股 (5 只) */}
      {!archiveView && !!data?.unavailableIndices?.length && <small role="status">
        同标的行情暂缺 · {data.unavailableIndices.map(item => item.name).join('、')}
      </small>}
      {archiveView && data && (
        <section className="cockpit-sheet index-summary-group" aria-label="A 股收盘温度归档">
          <div className="cockpit-sheet-head">A 股收盘温度归档 · {effectiveAsOf}</div>
          <div className="table-scroll-wrap index-summary-table-wrap">
            <table className="data-table index-summary-table">
              <thead><tr><th>指数</th><th>归档状态</th><th>记录时间（北京时间）</th><th>温度</th><th>P / B / F</th><th>存档仓位</th></tr></thead>
              <tbody>{archived.map(item => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{item.kind === 'same_day' ? '当日归档' : item.kind === 'reconstructed' ? '事后重建' : '该日未归档'}
                    {item.revisionCount > 0 && <small> · {item.revisionCount} 次修订</small>}</td>
                  <td>{formatQuoteTime(item.recordedAt) || '—'}</td>
                  <td>{item.values ? `${fmtNum(item.values.temperature, 2)}°` : '—'}</td>
                  <td>{item.values ? [item.values.pScore, item.values.bScore, item.values.fScore].map(v => fmtNum(v, 2)).join(' / ') : '—'}</td>
                  <td>{item.position ? `${fmtNum(item.position.executedPosPct, 2)}%` : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}
      {!archiveView && <div className="index-summary-screen-only">
      {data?.groups?.map((group) => {
        const isCollapsed = Boolean(collapsedGroups[group.market]);
        const anyExpanded = group.items.some((it) => expandedIds[it.id]);

        return (
          <section key={group.market} className="cockpit-sheet index-summary-group">
            <div className="index-summary-group-hdr">
              <button
                type="button"
                className="index-summary-group-toggle"
                onClick={() => toggleGroup(group.market)}
                aria-expanded={!isCollapsed}
              >
                {isCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                <span className="index-summary-group-title">{group.label}</span>
                <span className="badge mono" style={{ fontSize: 11 }}>
                  {temperatureAverages(group.items, Boolean(effectiveAsOf))}
                </span>
                {averagePositionLabel(group.items) && <span className="badge mono" style={{ fontSize: 11 }}>
                  {averagePositionLabel(group.items)}
                </span>}
              </button>

              {!isCollapsed && (
                <div className="no-print" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11, height: 24 }}
                    onClick={() => expandAllInGroup(group, !anyExpanded)}
                  >
                    <Layers size={12} /> {anyExpanded ? '收起本组诊断图' : '展开全部诊断图'}
                  </button>
                </div>
              )}
            </div>

            {!isCollapsed && (
              <div className="index-summary-group-body">
                {/* Compact Horizontal Overview Table */}
                <div className="table-scroll-wrap index-summary-table-wrap">
                  <table className="data-table index-summary-table">
                    <thead>
                      <tr>
                        <th style={{ minWidth: 140 }}>指数</th>
                        <th style={{ minWidth: 92 }}>截面日期</th>
                        <th style={{ textAlign: 'right', minWidth: 92 }}>收盘</th>
                        <th style={{ textAlign: 'right', minWidth: 74 }}>涨跌幅</th>
                        <th style={{ textAlign: 'right', minWidth: 86 }}>v2 温度</th>
                        <th style={{ minWidth: 108 }}>状态</th>
                        <th style={{ minWidth: 168 }}>P / B / F 因子</th>
                        <th style={{ minWidth: 138 }}>5 档推荐仓位</th>
                        <th style={{ textAlign: 'right', minWidth: 82 }}>较昨日</th>
                        <th style={{ minWidth: 120 }}>主导约束</th>
                      </tr>
                    </thead>
                    <tbody>
                      {group.items.map((item) => {
                        const isOpen = Boolean(expandedIds[item.id]);
                        const stateMeta = getStateTone(item.state);
                        const tier = item.position?.positionTier;
                        const delta = item.position?.posDeltaPct;
                        return (
                          <React.Fragment key={item.id}>
                            <tr
                              className={`index-summary-row ${isOpen ? 'is-expanded' : ''}`}
                              onClick={() => toggleItemExpand(item.id)}
                              title="点击展开或收起白盒结构结论与 3 张迷你诊断图"
                            >
                              <td>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <span className="no-print" style={{ color: 'var(--text-muted)', display: 'inline-flex' }}>
                                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  </span>
                                  <div>
                                    <div style={{ fontWeight: 700, color: 'var(--text)' }}>{item.name}</div>
                                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                                      {item.code} · {item.basisLabel}
                                    </div>
                                  </div>
                                </div>
                              </td>
                              <td className="mono" style={{ fontSize: 11.5 }}>{item.date}</td>
                              <td className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                                {instrumentPrice(item)}
                              </td>
                              <td
                                className="mono"
                                style={{ textAlign: 'right', fontWeight: 700, color: pctColor(item.pct) }}
                              >
                                {formatPct(item.pct)}
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                {(() => {
                                  const dr = item.displayReading;
                                  const useDr = Boolean(dr && (dr.mode === 'intraday_live' || dr.mode === 'last_confirmed_close') && dr.temperature != null);
                                  const shownT = useDr ? (dr!.temperature as number) : item.temperature;
                                  return (
                                    <>
                                      <span
                                        className="mono"
                                        style={{ fontWeight: 800, fontSize: 13, color: getTempColor(shownT) }}
                                        title={useDr ? dr!.basisLabel : item.basisLabel}
                                      >
                                        {fmtNum(shownT, 1)}
                                      </span>
                                      {!useDr && item.tempDelta != null && (
                                        <span
                                          className="mono"
                                          style={{
                                            marginLeft: 4,
                                            fontSize: 10.5,
                                            color: item.tempDelta >= 0 ? 'var(--crimson)' : 'var(--teal)',
                                          }}
                                        >
                                          {fmtSigned(item.tempDelta, 1)}
                                        </span>
                                      )}
                                      {useDr && (
                                        <small style={{ display: 'block', fontSize: 10, color: 'var(--text-muted)' }}>
                                          {dr!.mode === 'intraday_live' ? '盘中三因子' : `收盘 ${dr!.date}`}
                                        </small>
                                      )}
                                    </>
                                  );
                                })()}
                              </td>
                              <td>
                                <span
                                  className="badge"
                                  style={{
                                    color: stateMeta.color,
                                    background: stateMeta.bg,
                                    fontSize: 11,
                                    fontWeight: 600,
                                  }}
                                >
                                  {item.state}
                                </span>
                                <div style={{ marginTop: 3 }}>
                                  <QuoteFreshness market={item.market} date={item.date} meta={item} replay={Boolean(effectiveAsOf)} />
                                </div>
                              </td>
                              <td className="mono" style={{ fontSize: 11 }}>
                                {(() => {
                                  const dr = item.displayReading;
                                  const useDr = Boolean(dr && (dr.mode === 'intraday_live' || dr.mode === 'last_confirmed_close') && dr.bScore != null && dr.fScore != null);
                                  const pVal = useDr ? dr!.pScore : item.pScore;
                                  const bVal = useDr ? dr!.bScore : item.bScore;
                                  const fVal = useDr ? dr!.fScore : item.fScore;
                                  return (
                                    <>
                                      <span>P {fmtNum(pVal, 0)}</span>
                                      <span style={{ margin: '0 4px', color: 'var(--text-muted)' }}>/</span>
                                      <span>B {bVal != null ? fmtNum(bVal, 0) : '—'}</span>
                                      <span style={{ margin: '0 4px', color: 'var(--text-muted)' }}>/</span>
                                      <span>F {fVal != null ? fmtNum(fVal, 0) : '—'}</span>
                                      {useDr && dr!.mode === 'last_confirmed_close' && dr!.livePriceP != null && (
                                        <small style={{ display: 'block', color: 'var(--text-muted)' }}>
                                          实时 P {fmtNum(dr!.livePriceP, 0)} ({dr!.liveDate || item.date})
                                        </small>
                                      )}
                                      {!useDr && item.breadthStatus === 'timeout' && (
                                        <small style={{ display: 'block', color: 'var(--amber)' }}>广度超时，请刷新</small>
                                      )}
                                      {!useDr && item.breadthStatus !== 'timeout' && item.bScore == null && item.factorAsOfDate && (
                                        <small style={{ display: 'block' }}>最近 B/F {item.factorAsOfDate}</small>
                                      )}
                                    </>
                                  );
                                })()}
                              </td>
                              <td>
                                {item.position && tier ? <span
                                  className="badge mono"
                                  style={{
                                    color: tier.color,
                                    background: `color-mix(in srgb, ${tier.color} 13%, transparent)`,
                                    border: `1px solid color-mix(in srgb, ${tier.color} 30%, transparent)`,
                                    fontWeight: 700,
                                    fontSize: 11,
                                  }}
                                >
                                  {fmtNum(item.position.executedPosPct, 1)}% · {tier.label}
                                </span> : '待收盘确认'}
                                {item.confirmedPositionDate && <small style={{ display: 'block' }}>收盘 {item.confirmedPositionDate}</small>}
                                {item.position && !item.confirmedPositionDate && <small style={{ display: 'block' }}>{positionLabel(item)}</small>}
                              </td>
                              <td className="mono" style={{ textAlign: 'right', fontSize: 11.5 }}>
                                {delta == null ? (
                                  <span style={{ color: 'var(--text-muted)' }}>--</span>
                                ) : Math.abs(delta) < 0.05 ? (
                                  <span style={{ color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                                    <ArrowRight size={11} /> 持平
                                  </span>
                                ) : delta > 0 ? (
                                  <span style={{ color: 'var(--crimson)', display: 'inline-flex', alignItems: 'center', gap: 2, fontWeight: 700 }}>
                                    <ArrowUpRight size={12} /> +{delta.toFixed(1)}%
                                  </span>
                                ) : (
                                  <span style={{ color: 'var(--teal)', display: 'inline-flex', alignItems: 'center', gap: 2, fontWeight: 700 }}>
                                    <ArrowDownRight size={12} /> {delta.toFixed(1)}%
                                  </span>
                                )}
                              </td>
                              <td style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                {item.position?.bindingConstraint || '—'}
                              </td>
                            </tr>

                            {isOpen && (
                              <tr className="index-summary-detail-row">
                                <td colSpan={10} style={{ padding: 0, background: 'var(--bg-soft)' }}>
                                  <div className="index-summary-expanded-card">
                                    <div className="index-summary-summary-box">
                                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                          <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>
                                            {item.name} 白盒结构结论
                                          </strong>
                                          {item.position && <><span className="badge mono" style={{ fontSize: 10.5 }}>
                                            {item.position.regimeName}
                                          </span>
                                          <span className="badge mono" style={{ fontSize: 10.5 }}>
                                            趋势 {fmtNum(item.position.trendCorePosPct, 1)}% + 接力 {fmtNum(item.position.shortTermPosPct, 1)}%
                                          </span></>}
                                          {item.shortTrendPct != null && (
                                            <span className="badge mono" style={{ fontSize: 10.5 }}>
                                              短/中/长趋势 {fmtNum(item.shortTrendPct, 0)}/{fmtNum(item.midTrendPct, 0)}/{fmtNum(item.longTrendPct, 0)}
                                            </span>
                                          )}
                                        </div>

                                        {!isReplaying && !effectiveAsOf && onOpenPositionDetail && (
                                          <button
                                            type="button"
                                            className="btn btn-ghost btn-sm no-print"
                                            style={{ fontSize: 11, height: 22 }}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              onOpenPositionDetail(item.market, item.id);
                                            }}
                                          >
                                            查看通道与逐日仓位
                                          </button>
                                        )}
                                      </div>
                                      <p className="index-summary-whitebox-text">{item.summaryText}</p>
                                    </div>

                                    <div className="index-summary-diag-grid">
                                      <ChannelRangeMiniChart item={item} />
                                      <MacdMiniChart item={item} />
                                      <ThreeFactorMiniBars item={item} />
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        );
      })}
      </div>}

      {/* Dedicated A4 Print-Only Expanded View (all 15 indices always expanded, zero horizontal overflow) */}
      {!archiveView && isDataBound && data?.groups && (
        <div className="index-summary-print-only">
          {data.groups.map((group) => {
            return (
              <section key={`print-${group.market}`} className="index-summary-print-group">
                <div className="index-summary-print-group-hdr">
                  <span>{group.label}</span>
                  <span className="mono" style={{ fontSize: 10.5, fontWeight: 600 }}>
                    {temperatureAverages(group.items, Boolean(effectiveAsOf))} {averagePositionLabel(group.items)}
                  </span>
                </div>
                <table className="index-summary-print-table">
                  <colgroup>
                    <col style={{ width: '17%' }} />
                    <col style={{ width: '10%' }} />
                    <col style={{ width: '13%' }} />
                    <col style={{ width: '10%' }} />
                    <col style={{ width: '11%' }} />
                    <col style={{ width: '13%' }} />
                    <col style={{ width: '14%' }} />
                    <col style={{ width: '12%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>指数 / 口径</th>
                      <th>截面日</th>
                      <th style={{ textAlign: 'right' }}>收盘 / 涨跌</th>
                      <th style={{ textAlign: 'right' }}>v2 温度</th>
                      <th>状态</th>
                      <th>P / B / F</th>
                      <th>5档仓位 / 较昨日</th>
                      <th>主导约束</th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.items.map((item) => {
                      const tier = item.position?.positionTier;
                      const delta = item.position?.posDeltaPct;
                      const deltaStr =
                        delta == null
                          ? '--'
                          : Math.abs(delta) < 0.05
                          ? '持平'
                          : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}%`;
                      return (
                        <tr key={`print-row-${item.id}`}>
                          <td>
                            <div style={{ fontWeight: 700 }}>{item.name}</div>
                            <div className="mono" style={{ fontSize: 8.5, color: '#475569' }}>
                              {item.code} · {item.basisLabel}
                            </div>
                          </td>
                          <td className="mono">{item.date}</td>
                          <td className="mono" style={{ textAlign: 'right' }}>
                            <div style={{ fontWeight: 600 }}>{instrumentPrice(item)}</div>
                            <div style={{ color: pctColor(item.pct), fontWeight: 700 }}>{formatPct(item.pct)}</div>
                          </td>
                          <td className="mono" style={{ textAlign: 'right' }}>
                            <div style={{ fontWeight: 800, color: getTempColor(item.temperature) }}>
                              {fmtNum(item.temperature, 1)}
                            </div>
                            {item.tempDelta != null && (
                              <div style={{ fontSize: 8.5, color: '#475569' }}>
                                {fmtSigned(item.tempDelta, 1)}
                              </div>
                            )}
                          </td>
                          <td>
                            <div>{item.state}</div>
                            <QuoteFreshness market={item.market} date={item.date} meta={item} replay={Boolean(effectiveAsOf)} />
                          </td>
                          <td className="mono">
                            {fmtNum(item.pScore, 0)} / {item.bScore != null ? fmtNum(item.bScore, 0) : '—'} /{' '}
                            {item.fScore != null ? fmtNum(item.fScore, 0) : '—'}
                          </td>
                          <td className="mono">
                            <div style={{ fontWeight: 700, color: tier?.color }}>
                              {item.position && tier ? `${fmtNum(item.position.executedPosPct, 1)}% · ${tier.label}` : '待收盘确认'}
                            </div>
                            {item.confirmedPositionDate && <div>收盘 {item.confirmedPositionDate}</div>}
                            <div style={{ fontSize: 8.5, color: '#475569' }}>较昨 {deltaStr}</div>
                          </td>
                          <td>{item.position?.bindingConstraint || '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>

                <div className="index-summary-print-cards">
                  {group.items.map((item) => (
                    <div key={`print-card-${item.id}`} className="index-summary-print-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 11 }}>
                          {item.name}（{item.code}）白盒诊断
                        </strong>
                        {item.position && <span className="mono" style={{ fontSize: 9.5, color: '#475569' }}>
                          {item.position.regimeName} ｜ 趋势 {fmtNum(item.position.trendCorePosPct, 1)}% + 接力{' '}
                          {fmtNum(item.position.shortTermPosPct, 1)}%
                        </span>}
                      </div>
                      <p style={{ margin: '0 0 6px', fontSize: 9.8, lineHeight: 1.45, color: '#334155' }}>
                        {item.summaryText}
                      </p>
                      <div className="index-summary-diag-grid">
                        <ChannelRangeMiniChart item={item} />
                        <MacdMiniChart item={item} />
                        <ThreeFactorMiniBars item={item} />
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Research Disclaimer (both screen & print) */}
      {data?.disclaimer && (
        <div
          className="index-summary-disclaimer"
          style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.5, padding: '6px 4px' }}
        >
          {data.disclaimer}
        </div>
      )}
    </div>
  );
};

export default IndexSummaryPanel;
