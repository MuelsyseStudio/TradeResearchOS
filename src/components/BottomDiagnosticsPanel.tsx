import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Download,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { createCombinedTimeoutSignal, getWorkspaceHeaders, parseSafeJsonResponse } from '../api';
import '../styles/shadow-observation.css';

export interface BottomDiagSensitivityBand {
  baseScore: number | null;
  minScore: number;
  maxScore: number;
  missingDims: string[];
  crossesTier: boolean;
  conclusionInvariant: boolean;
  summary: string;
}

export interface BottomDiagDimension {
  id: 'D1' | 'D2' | 'D3' | 'D4' | string;
  key: string;
  name: string;
  weight: number;
  score: number | null;
  available: boolean;
  status: 'ok' | 'partial' | 'pending' | 'missing' | string;
  lagRule: string;
  effectiveDate: string | null;
  pendingDisclosure: boolean;
  metrics: Record<string, unknown>;
  detail: string;
}

export interface BottomDiagTriggerItem {
  id: string;
  index: number;
  name: string;
  rule: string;
  passed: boolean;
  status: 'passed' | 'failed' | 'pending' | 'missing' | string;
  actualText: string;
  value: number | null;
}

export interface BottomDiagHistoryPoint {
  date: string;
  soilScore: number | null;
  ma5: number | null;
  minScore: number;
  maxScore: number;
  d1: number | null;
  d2: number | null;
  d3: number | null;
  d4: number | null;
  tier: string;
  tierLabel?: string;
  breadthDemoted: boolean;
  triggerPassedCount: number;
  triggerReady: boolean;
  hl: number | null;
  hl5: number | null;
}

export interface BottomDiagnosticsData {
  ok: boolean;
  market: string;
  supported: boolean;
  asOfDate: string | null;
  computedAt?: string;
  reason?: string;
  soilScore: number | null;
  rawTier?: string;
  rawTierLabel?: string;
  tier: string;
  tierLabel: string;
  breadthDemoted: boolean;
  breadthDemoteReason?: string | null;
  sensitivityBand: BottomDiagSensitivityBand | null;
  dimensions: BottomDiagDimension[];
  triggerChecklist: BottomDiagTriggerItem[];
  triggerPassedCount: number;
  triggerTotalCount: number;
  triggerReady: boolean;
  actionVerdict?: string;
  history20d: BottomDiagHistoryPoint[];
  pitDisclaimer?: string;
  limitations: string[];
  dataSources?: Record<string, Record<string, unknown>>;
}

export interface BottomDiagnosticsPanelProps {
  asOfDate?: string | null;
  market?: string;
  temperatureT?: number | null;
  onExportBrief?: (data: any) => void;
  onToast?: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

function finiteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function fmtScore(v: number | null | undefined, digits = 1): string {
  return finiteNum(v) ? v.toFixed(digits) : '--';
}

function getTierColors(tier: string, breadthDemoted: boolean): { color: string; bg: string } {
  if (breadthDemoted || tier === 'borderline_ready' || tier === 'ready_demoted' || tier === 'watch_weak') {
    return { color: 'var(--amber)', bg: 'var(--amber-soft)' };
  }
  if (tier === 'high_resonance') {
    return { color: 'var(--emerald)', bg: 'var(--emerald-soft)' };
  }
  if (tier === 'ready') {
    return { color: 'var(--teal)', bg: 'var(--teal-soft)' };
  }
  if (tier === 'watch') {
    return { color: 'var(--navy)', bg: 'var(--navy-soft)' };
  }
  return { color: 'var(--text-secondary)', bg: 'var(--bg-soft)' };
}

function polarToCartesian(cx: number, cy: number, radius: number, score0to100: number): { x: number; y: number } {
  const clamped = Math.max(0, Math.min(100, score0to100));
  const rad = Math.PI * (1 - clamped / 100);
  return {
    x: cx + radius * Math.cos(rad),
    y: cy - radius * Math.sin(rad),
  };
}

function describeSemiArc(cx: number, cy: number, radius: number, startScore: number, endScore: number): string {
  const s = Math.max(0, Math.min(100, startScore));
  const e = Math.max(s, Math.min(100, endScore));
  if (e - s < 0.05) return '';
  const start = polarToCartesian(cx, cy, radius, s);
  const end = polarToCartesian(cx, cy, radius, e);
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${radius} ${radius} 0 0 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function SemiCircleGauge({
  soilScore,
  sensitivityBand,
  tierLabel,
  breadthDemoted,
}: {
  soilScore: number | null;
  sensitivityBand: BottomDiagSensitivityBand | null;
  tierLabel: string;
  breadthDemoted: boolean;
}) {
  const cx = 130;
  const cy = 126;
  const r = 92;
  const hasBand =
    sensitivityBand != null &&
    finiteNum(sensitivityBand.minScore) &&
    finiteNum(sensitivityBand.maxScore) &&
    sensitivityBand.maxScore - sensitivityBand.minScore >= 0.2;

  const scoreVal = finiteNum(soilScore) ? Math.max(0, Math.min(100, soilScore)) : null;
  const needleTip = scoreVal != null ? polarToCartesian(cx, cy, r - 12, scoreVal) : null;
  const minPt = hasBand && sensitivityBand ? polarToCartesian(cx, cy, r + 14, sensitivityBand.minScore) : null;
  const maxPt = hasBand && sensitivityBand ? polarToCartesian(cx, cy, r + 14, sensitivityBand.maxScore) : null;

  const segments = [
    { from: 0, to: 35, color: 'var(--border-strong)' },
    { from: 35, to: 55, color: 'var(--amber)' },
    { from: 55, to: 70, color: 'var(--navy)' },
    { from: 70, to: 100, color: 'var(--teal)' },
  ];
  const ticks = [0, 35, 55, 70, 100];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', minWidth: 240 }}>
      <svg
        viewBox="0 0 260 154"
        style={{ width: '100%', maxWidth: 268, height: 'auto', overflow: 'visible' }}
        role="img"
        aria-label={`底部土壤综合分仪表盘：${fmtScore(soilScore)} 分，${tierLabel}`}
      >
        {/* Background track */}
        <path
          d={describeSemiArc(cx, cy, r, 0, 100)}
          fill="none"
          stroke="var(--bg-soft)"
          strokeWidth={17}
          strokeLinecap="butt"
        />

        {/* 4 threshold segments */}
        {segments.map((seg) => (
          <path
            key={`${seg.from}-${seg.to}`}
            d={describeSemiArc(cx, cy, r, seg.from, seg.to)}
            fill="none"
            stroke={seg.color}
            strokeWidth={15}
            strokeOpacity={0.82}
          />
        ))}

        {/* Sensitivity interval outer overlay arc */}
        {hasBand && sensitivityBand && (
          <g>
            <path
              d={describeSemiArc(cx, cy, r + 14, sensitivityBand.minScore, sensitivityBand.maxScore)}
              fill="none"
              stroke={sensitivityBand.crossesTier ? 'var(--crimson)' : 'var(--amber)'}
              strokeWidth={5}
              strokeLinecap="round"
              strokeOpacity={0.85}
            />
            {minPt && (
              <circle
                cx={minPt.x}
                cy={minPt.y}
                r={3.2}
                fill={sensitivityBand.crossesTier ? 'var(--crimson)' : 'var(--amber)'}
              />
            )}
            {maxPt && (
              <circle
                cx={maxPt.x}
                cy={maxPt.y}
                r={3.2}
                fill={sensitivityBand.crossesTier ? 'var(--crimson)' : 'var(--amber)'}
              />
            )}
          </g>
        )}

        {/* Scale tick labels */}
        {ticks.map((tk) => {
          const inner = polarToCartesian(cx, cy, r - 9, tk);
          const outer = polarToCartesian(cx, cy, r + 9, tk);
          const lbl = polarToCartesian(cx, cy, r - 21, tk);
          return (
            <g key={tk}>
              <line
                x1={inner.x}
                y1={inner.y}
                x2={outer.x}
                y2={outer.y}
                stroke="var(--bg-elev)"
                strokeWidth={1.6}
              />
              <text
                x={lbl.x}
                y={lbl.y + 3}
                textAnchor="middle"
                fontSize="9.5"
                fill="var(--text-muted)"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                {tk}
              </text>
            </g>
          );
        })}

        {/* Base score needle */}
        {needleTip && (
          <g>
            <line
              x1={cx}
              y1={cy}
              x2={needleTip.x}
              y2={needleTip.y}
              stroke={breadthDemoted ? 'var(--amber)' : 'var(--text)'}
              strokeWidth={2.6}
              strokeLinecap="round"
            />
            <circle cx={cx} cy={cy} r={5} fill="var(--text)" />
            <circle cx={cx} cy={cy} r={2.2} fill="var(--bg-elev)" />
          </g>
        )}

        {/* Center score readout */}
        <text
          x={cx}
          y={cy - 22}
          textAnchor="middle"
          fontSize="26"
          fontWeight={700}
          fill={breadthDemoted ? 'var(--amber)' : 'var(--text)'}
          style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}
        >
          {fmtScore(soilScore, 1)}
        </text>
        <text
          x={cx}
          y={cy - 6}
          textAnchor="middle"
          fontSize="10.5"
          fill="var(--text-secondary)"
        >
          土壤综合分 (0–100)
        </text>

        {/* Bottom sensitivity range caption */}
        <text
          x={cx}
          y={cy + 20}
          textAnchor="middle"
          fontSize="11"
          fontWeight={600}
          fill={hasBand && sensitivityBand?.crossesTier ? 'var(--crimson)' : 'var(--text-secondary)'}
          style={{ fontFamily: 'var(--font-mono)' }}
        >
          {hasBand && sensitivityBand
            ? `敏感区间 ${sensitivityBand.minScore.toFixed(1)} ~ ${sensitivityBand.maxScore.toFixed(1)}`
            : '四维完整 · 无缺口偏移'}
        </text>
      </svg>
    </div>
  );
}

function PitHistorySvgChart({ history }: { history: BottomDiagHistoryPoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const clipId = useId();

  const points = useMemo(() => (Array.isArray(history) ? history : []), [history]);
  if (!points.length) {
    return <p className="shadow-meta" style={{ margin: '8px 0' }}>暂无近 20 日 point-in-time 回溯轨迹。</p>;
  }

  const width = 640;
  const height = 186;
  const padL = 34;
  const padR = 36;
  const padT = 16;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const xAt = (i: number) =>
    points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
  const yAt = (v: number) => padT + ((100 - Math.max(0, Math.min(100, v))) / 100) * plotH;

  const soilPath = points
    .map((p, i) => (finiteNum(p.soilScore) ? `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.soilScore).toFixed(1)}` : ''))
    .filter(Boolean)
    .join(' ');

  const ma5Path = points
    .map((p, i) => (finiteNum(p.ma5) ? `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${yAt(p.ma5).toFixed(1)}` : ''))
    .filter(Boolean)
    .join(' ');

  const hasAnyBand = points.some((p) => finiteNum(p.minScore) && finiteNum(p.maxScore) && p.maxScore - p.minScore >= 0.2);
  let bandPolygon = '';
  if (hasAnyBand) {
    const upper = points.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.maxScore).toFixed(1)}`).join(' ');
    const lower = [...points]
      .reverse()
      .map((p, revI) => `${xAt(points.length - 1 - revI).toFixed(1)},${yAt(p.minScore).toFixed(1)}`)
      .join(' ');
    bandPolygon = `${upper} ${lower}`;
  }

  const activePoint = hoverIdx != null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];
  const labelIndices = Array.from(
    new Set([0, Math.floor((points.length - 1) / 3), Math.floor(((points.length - 1) * 2) / 3), points.length - 1])
  );

  return (
    <div>
      {/* Hover / latest telemetry strip */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '6px 14px',
          padding: '6px 10px',
          marginBottom: 6,
          borderRadius: 'var(--radius-xs)',
          background: 'var(--bg-soft)',
          fontSize: 12,
          fontFamily: 'var(--font-mono)',
          color: 'var(--text-secondary)',
        }}
      >
        <span>
          <strong style={{ color: 'var(--text)' }}>{activePoint.date}</strong> · 土壤分{' '}
          <strong style={{ color: 'var(--teal)' }}>{fmtScore(activePoint.soilScore)}</strong> · MA5{' '}
          <strong style={{ color: 'var(--amber)' }}>{fmtScore(activePoint.ma5)}</strong>
          {activePoint.maxScore - activePoint.minScore >= 0.2 && (
            <span>
              {' '}
              · 区间 [{activePoint.minScore.toFixed(1)}~{activePoint.maxScore.toFixed(1)}]
            </span>
          )}
        </span>
        <span>
          D1:{fmtScore(activePoint.d1, 0)} / D2:{fmtScore(activePoint.d2, 0)} / D3:{fmtScore(activePoint.d3, 0)} / D4:
          {fmtScore(activePoint.d4, 0)} · 五条件{' '}
          <strong style={{ color: activePoint.triggerReady ? 'var(--emerald)' : 'var(--text)' }}>
            {activePoint.triggerPassedCount}/5
          </strong>
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        role="img"
        aria-label="近 20 个交易日 point-in-time 底部土壤分走势图"
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={padL} y={padT} width={plotW} height={plotH} />
          </clipPath>
        </defs>

        {/* Horizontal grid & tier reference lines */}
        {[0, 35, 55, 70, 100].map((level) => {
          const y = yAt(level);
          const isTierLine = level === 35 || level === 55 || level === 70;
          return (
            <g key={level}>
              <line
                x1={padL}
                y1={y}
                x2={padL + plotW}
                y2={y}
                stroke={level === 55 ? 'var(--teal)' : 'var(--border)'}
                strokeOpacity={level === 55 ? 0.55 : 0.9}
                strokeDasharray={isTierLine ? '3 3' : undefined}
                strokeWidth={1}
              />
              <text
                x={padL - 6}
                y={y + 3}
                textAnchor="end"
                fontSize="10"
                fill="var(--text-muted)"
                style={{ fontFamily: 'var(--font-mono)' }}
              >
                {level}
              </text>
              {isTierLine && (
                <text
                  x={padL + plotW + 4}
                  y={y + 3}
                  textAnchor="start"
                  fontSize="9.5"
                  fill="var(--text-muted)"
                >
                  {level === 70 ? '高共振' : level === 55 ? '备战' : '观察'}
                </text>
              )}
            </g>
          );
        })}

        {/* Sensitivity band polygon */}
        {bandPolygon && (
          <polygon
            points={bandPolygon}
            fill="var(--amber)"
            fillOpacity={0.14}
            clipPath={`url(#${clipId})`}
          />
        )}

        {/* MA5 line */}
        {ma5Path && (
          <path
            d={ma5Path}
            fill="none"
            stroke="var(--amber)"
            strokeWidth={1.6}
            strokeDasharray="4 3"
          />
        )}

        {/* Soil score main line */}
        {soilPath && (
          <path d={soilPath} fill="none" stroke="var(--teal)" strokeWidth={2.2} strokeLinejoin="round" />
        )}

        {/* Hover vertical crosshair */}
        {hoverIdx != null && points[hoverIdx] && (
          <line
            x1={xAt(hoverIdx)}
            y1={padT}
            x2={xAt(hoverIdx)}
            y2={padT + plotH}
            stroke="var(--border-strong)"
            strokeDasharray="2 2"
          />
        )}

        {/* Data markers & invisible hit columns */}
        {points.map((p, i) => {
          const cx = xAt(i);
          const cy = finiteNum(p.soilScore) ? yAt(p.soilScore) : null;
          const colW = points.length > 1 ? plotW / (points.length - 1) : plotW;
          return (
            <g key={p.date}>
              {cy != null && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={p.triggerReady ? 4.4 : hoverIdx === i ? 4 : 2.5}
                  fill={p.triggerReady ? 'var(--emerald)' : p.breadthDemoted ? 'var(--bg-elev)' : 'var(--teal)'}
                  stroke={p.triggerReady ? 'var(--bg-elev)' : p.breadthDemoted ? 'var(--amber)' : 'var(--teal)'}
                  strokeWidth={p.triggerReady || p.breadthDemoted ? 1.8 : 1}
                />
              )}
              <rect
                x={Math.max(padL, cx - colW / 2)}
                y={padT}
                width={colW}
                height={plotH}
                fill="transparent"
                style={{ cursor: 'crosshair' }}
                onMouseEnter={() => setHoverIdx(i)}
              />
            </g>
          );
        })}

        {/* X-axis dates */}
        {labelIndices.map((idx) => (
          <text
            key={idx}
            x={xAt(idx)}
            y={height - 8}
            textAnchor={idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle'}
            fontSize="10"
            fill="var(--text-muted)"
            style={{ fontFamily: 'var(--font-mono)' }}
          >
            {points[idx].date.slice(5)}
          </text>
        ))}
      </svg>

      {/* Legend */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px 14px',
          fontSize: 11.5,
          color: 'var(--text-muted)',
          marginTop: 4,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 14, height: 2, background: 'var(--teal)', display: 'inline-block' }} />
          土壤综合分
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span
            style={{
              width: 14,
              height: 0,
              borderTop: '2px dashed var(--amber)',
              display: 'inline-block',
            }}
          />
          5日均值 (MA5)
        </span>
        {hasAnyBand && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span
              style={{
                width: 12,
                height: 8,
                background: 'var(--amber)',
                opacity: 0.28,
                display: 'inline-block',
              }}
            />
            缺失敏感区间
          </span>
        )}
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: 'var(--emerald)',
              display: 'inline-block',
            }}
          />
          五条件全通过日
        </span>
      </div>
    </div>
  );
}

export function BottomDiagnosticsPanel({
  asOfDate = null,
  market = 'CN',
  temperatureT = null,
  onExportBrief,
  onToast,
}: BottomDiagnosticsPanelProps) {
  const normMarket = String(market || 'CN').trim().toUpperCase();
  const isLowTemp = finiteNum(temperatureT) && temperatureT < 30;

  const [data, setData] = useState<BottomDiagnosticsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [expanded, setExpanded] = useState<boolean>(isLowTemp);
  const userToggledRef = useRef(false);

  const loadDiagnostics = useCallback(
    async (forceRefresh = false, signal?: AbortSignal) => {
      if (normMarket !== 'CN') return;
      setLoading(true);
      setError(null);
      const combined = createCombinedTimeoutSignal(60_000, signal);
      try {
        const params = new URLSearchParams();
        params.set('market', normMarket);
        if (asOfDate) params.set('asOfDate', asOfDate);
        if (forceRefresh) params.set('forceRefresh', '1');
        const res = await fetch(`/api/market/bottom-diagnostics?${params.toString()}`, {
          headers: {
            'X-SRW-Client': 'workbench',
            ...getWorkspaceHeaders(),
          },
          signal: combined.signal,
        });
        const json = await parseSafeJsonResponse<BottomDiagnosticsData>(res, '底部诊断接口请求失败', {
          allowOkFalse: true,
        });
        if (!signal?.aborted) {
          setData(json);
        }
      } catch (err: unknown) {
        if (signal?.aborted) return;
        if (combined.didTimeout()) {
          setError('读取低温底部诊断超时（>60s），请稍后重试');
          return;
        }
        if ((err as { name?: string })?.name === 'AbortError') return;
        const msg = err instanceof Error ? err.message : '读取低温底部诊断失败';
        setError(msg);
      } finally {
        combined.cleanup();
        if (!signal?.aborted) setLoading(false);
      }
    },
    [asOfDate, normMarket]
  );

  useEffect(() => {
    if (normMarket !== 'CN') return;
    const ac = new AbortController();
    loadDiagnostics(false, ac.signal);
    return () => ac.abort();
  }, [loadDiagnostics, normMarket]);

  // Auto-expand when T < 30 OR soilScore >= 55 OR triggerReady === true (unless user manually toggled)
  const autoHighlight = Boolean(
    isLowTemp || (data?.soilScore != null && data.soilScore >= 55) || data?.triggerReady
  );

  useEffect(() => {
    if (autoHighlight && !userToggledRef.current) {
      setExpanded(true);
    }
  }, [autoHighlight]);

  const handleToggleExpand = () => {
    userToggledRef.current = true;
    setExpanded((prev) => !prev);
  };

  const handleExport = async () => {
    if (!data) return;
    if (typeof onExportBrief === 'function') {
      onExportBrief(data);
      return;
    }
    setExporting(true);
    const combined = createCombinedTimeoutSignal(60_000);
    try {
      const res = await fetch('/api/briefs/export-html', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SRW-Client': 'workbench',
          ...getWorkspaceHeaders(),
        },
        body: JSON.stringify({ kind: 'bottom_diagnostics', payload: data, saveToDisk: true }),
        signal: combined.signal,
      });
      const json = await parseSafeJsonResponse<{ ok: boolean; html?: string; fileName?: string; savedPath?: string; error?: string }>(
        res,
        '导出离线简报失败'
      );
      if (json.html && typeof window !== 'undefined') {
        const blob = new Blob([json.html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = json.fileName || `bottom-diagnostics-${data.asOfDate || 'latest'}.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
      }
      onToast?.(
        json.savedPath ? `底部诊断离线简报已导出并落盘：${json.savedPath}` : '底部诊断离线 HTML 简报已导出',
        'success'
      );
    } catch (err: unknown) {
      const msg = combined.didTimeout()
        ? '导出离线简报超时（>60s），请稍后重试'
        : err instanceof Error
        ? err.message
        : '导出离线简报失败';
      onToast?.(msg, 'error');
    } finally {
      combined.cleanup();
      setExporting(false);
    }
  };

  // Strictly CN A-share market panel
  if (normMarket !== 'CN') {
    return null;
  }

  const tierTone = getTierColors(data?.tier || 'unavailable', Boolean(data?.breadthDemoted));
  const band = data?.sensitivityBand || null;
  const hasMissing = Boolean(band && band.missingDims && band.missingDims.length > 0);

  return (
    <section
      className="cockpit-sheet mt-section shadow-observation"
      aria-label="低温底部诊断与左侧抄底五条件核对卡"
      style={
        autoHighlight
          ? {
              borderColor: data?.triggerReady ? 'var(--emerald)' : 'var(--teal)',
              boxShadow: '0 0 0 1px color-mix(in srgb, var(--teal) 24%, transparent)',
            }
          : undefined
      }
    >
      {/* Header Bar */}
      <header className="cockpit-sheet-head shadow-heading">
        <div className="cockpit-sheet-title-group" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 className="cockpit-sheet-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Compass size={15} color="var(--teal)" />
            低温底部诊断 · 左侧抄底五条件核对卡
          </h2>

          {isLowTemp && (
            <span
              className="badge"
              style={{
                background: 'var(--teal-soft)',
                color: 'var(--teal)',
                fontWeight: 700,
                fontSize: 11.5,
              }}
            >
              低温区激活 (T={temperatureT!.toFixed(1)}°&lt;30°)
            </span>
          )}

          {data && data.supported && (
            <>
              <span
                className="badge"
                style={{
                  background: tierTone.bg,
                  color: tierTone.color,
                  fontWeight: 700,
                  fontSize: 11.5,
                  fontFamily: 'var(--font-mono)',
                }}
              >
                土壤 {fmtScore(data.soilScore)} · {data.tierLabel}
              </span>

              {hasMissing && band && (
                <span
                  className="badge"
                  title={band.summary}
                  style={{
                    background: band.crossesTier ? 'var(--crimson-soft)' : 'var(--amber-soft)',
                    color: band.crossesTier ? 'var(--crimson)' : 'var(--amber)',
                    fontWeight: 600,
                    fontSize: 11,
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  敏感区间 {band.minScore.toFixed(1)}~{band.maxScore.toFixed(1)}
                  {band.crossesTier ? ' · 跨档从严' : ' · 结论不变'}
                </span>
              )}

              <span
                className="badge"
                style={{
                  background: data.triggerReady ? 'var(--emerald-soft)' : 'var(--bg-soft)',
                  color: data.triggerReady ? 'var(--emerald)' : 'var(--text-secondary)',
                  fontWeight: 700,
                  fontSize: 11.5,
                  fontFamily: 'var(--font-mono)',
                }}
              >
                {data.triggerReady ? (
                  <ShieldCheck size={12} style={{ marginRight: 3, verticalAlign: '-2px' }} />
                ) : (
                  <ShieldAlert size={12} style={{ marginRight: 3, verticalAlign: '-2px' }} />
                )}
                行动层 {data.triggerPassedCount}/{data.triggerTotalCount || 5}
                {data.triggerReady ? ' 绿灯' : ' 未触发'}
              </span>
            </>
          )}
        </div>

        <div className="shadow-controls">
          {data?.asOfDate && <span className="shadow-meta">基准日 {data.asOfDate}</span>}
          <button
            type="button"
            className="cockpit-util-btn"
            disabled={loading}
            onClick={() => loadDiagnostics(true)}
            title="刷新底部诊断数据"
          >
            <RefreshCw size={12} className={loading ? 'spin' : undefined} />
            刷新
          </button>
          {data && data.supported && (
            <button
              type="button"
              className="cockpit-util-btn"
              disabled={exporting}
              onClick={handleExport}
              title="导出零 CDN 离线单页 HTML 简报"
            >
              <Download size={12} />
              {exporting ? '导出中…' : '导出简报'}
            </button>
          )}
          <button
            type="button"
            className="cockpit-util-btn"
            onClick={handleToggleExpand}
            aria-expanded={expanded}
          >
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            {expanded ? '收起' : '展开详情'}
          </button>
        </div>
      </header>

      {/* Compact collapsed bar */}
      {!expanded && (
        <div className="shadow-provenance" style={{ justifyContent: 'space-between' }}>
          <span>
            {loading && !data
              ? '正在读取低温底部四维土壤分与左侧五条件…'
              : error
              ? `读取失败：${error}`
              : data?.sensitivityBand?.summary || '平时默认折叠以节省首屏空间；当温度 T<30 或土壤分 ≥55 时自动高亮展开。'}
          </span>
          <span style={{ color: 'var(--text-muted)' }}>严格解耦既有温度 T 与 computePositionV2</span>
        </div>
      )}

      {/* Expanded Body */}
      {expanded && (
        <>
          {error && (
            <p className="shadow-empty" role="alert">
              {error}{' '}
              <button type="button" className="cockpit-util-btn" onClick={() => loadDiagnostics(true)}>
                重试
              </button>
            </p>
          )}

          {loading && !data && !error && (
            <p className="shadow-empty" role="status">
              正在计算全 A 250 日新低衰竭、T-1 两融出清、创/上比价与宽基 ETF 官方盘后份额…
            </p>
          )}

          {data && data.supported && (
            <>
              {/* Provenance / Sensitivity Banner */}
              <div className="shadow-provenance" style={{ justifyContent: 'space-between' }}>
                <div>
                  <strong>{data.tierLabel}</strong>
                  <span style={{ marginInlineStart: 10 }}>
                    {data.sensitivityBand?.summary}
                  </span>
                </div>
                <span>口径独立 · 不修改 T 与 V2 仓位上限</span>
              </div>

              {/* Breadth Demotion Warning */}
              {data.breadthDemoted && data.breadthDemoteReason && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '8px 14px',
                    background: 'var(--amber-soft)',
                    color: 'var(--amber)',
                    borderBottom: '1px solid var(--border)',
                    fontSize: 12.5,
                    fontWeight: 600,
                  }}
                >
                  <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                  <span>{data.breadthDemoteReason}</span>
                </div>
              )}

              {/* Row 1: Soil Layer Gauge (Left) + 4-Dim Breakdown Bars (Right) */}
              <div className="shadow-signals" style={{ borderBottom: '1px solid var(--border)' }}>
                {/* Left Pane: SVG Gauge + Verdict */}
                <div className="shadow-pane">
                  <h3>预警层 · 底部土壤分（0–100）</h3>
                  <SemiCircleGauge
                    soilScore={data.soilScore}
                    sensitivityBand={data.sensitivityBand}
                    tierLabel={data.tierLabel}
                    breadthDemoted={data.breadthDemoted}
                  />
                  <div
                    style={{
                      marginTop: 8,
                      padding: '8px 10px',
                      borderRadius: 'var(--radius-xs)',
                      background: data.triggerReady ? 'var(--emerald-soft)' : 'var(--bg-soft)',
                      color: data.triggerReady ? 'var(--emerald)' : 'var(--text-secondary)',
                      fontSize: 12,
                      lineHeight: 1.5,
                    }}
                  >
                    <strong style={{ color: data.triggerReady ? 'var(--emerald)' : 'var(--text)' }}>
                      行动层结论：
                    </strong>
                    {data.actionVerdict ||
                      (data.triggerReady
                        ? '五条件同日全通过，具备左侧试仓纪律前提'
                        : `当前 ${data.triggerPassedCount}/5 条件满足，缺一不可，暂不扣扳机`)}
                  </div>
                </div>

                {/* Right Pane: 4 Orthogonal Dimensions */}
                <div className="shadow-pane">
                  <h3>四维正交分解（252 日先验分位 Q_prior）</h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 11, marginTop: 8 }}>
                    {data.dimensions.map((dim) => {
                      const isD2 = dim.id === 'D2';
                      const d2FailedGate = isD2 && dim.available && finiteNum(dim.score) && dim.score < 50;
                      const barPct = dim.available && finiteNum(dim.score) ? Math.max(0, Math.min(100, dim.score)) : 0;
                      const barColor = !dim.available
                        ? 'var(--border-strong)'
                        : d2FailedGate
                        ? 'var(--amber)'
                        : barPct >= 65
                        ? 'var(--teal)'
                        : barPct >= 45
                        ? 'var(--navy)'
                        : 'var(--text-muted)';

                      return (
                        <div
                          key={dim.id}
                          style={{
                            padding: '7px 9px',
                            borderRadius: 'var(--radius-xs)',
                            border: `1px solid ${d2FailedGate ? 'var(--amber)' : 'var(--border)'}`,
                            background: dim.available ? 'var(--bg-elev)' : 'var(--bg-soft)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              marginBottom: 4,
                            }}
                          >
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>{dim.id}</strong>
                              <span style={{ fontWeight: 600, color: 'var(--text)' }}>{dim.name}</span>
                              <span className="shadow-meta">权重 {Math.round(dim.weight * 100)}%</span>
                              {isD2 && (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    padding: '1px 5px',
                                    borderRadius: 3,
                                    background: d2FailedGate ? 'var(--amber-soft)' : 'var(--teal-soft)',
                                    color: d2FailedGate ? 'var(--amber)' : 'var(--teal)',
                                    fontWeight: 600,
                                  }}
                                >
                                  核心门 ≥50
                                </span>
                              )}
                              {dim.status === 'partial' && (
                                <span
                                  style={{
                                    fontSize: 10.5,
                                    padding: '1px 5px',
                                    borderRadius: 3,
                                    background: 'var(--amber-soft)',
                                    color: 'var(--amber)',
                                  }}
                                >
                                  部分缺失
                                </span>
                              )}
                            </div>

                            <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6 }}>
                              <span className="shadow-meta" style={{ fontSize: 11 }}>
                                {dim.lagRule}
                                {dim.id !== 'D4' && dim.effectiveDate ? ` · ${dim.effectiveDate}` : ''}
                              </span>
                              <strong
                                style={{
                                  fontFamily: 'var(--font-mono)',
                                  fontSize: 14,
                                  color: !dim.available
                                    ? 'var(--amber)'
                                    : d2FailedGate
                                    ? 'var(--amber)'
                                    : 'var(--text)',
                                }}
                              >
                                {dim.available && finiteNum(dim.score)
                                  ? dim.score.toFixed(1)
                                  : dim.pendingDisclosure
                                  ? '待披露'
                                  : '暂缺'}
                              </strong>
                            </div>
                          </div>

                          {dim.id === 'D4' && (
                            <div className="shadow-meta" style={{ marginBottom: 5 }}>
                              ETF 官方份额日 {String(dim.metrics.etfOfficialDate ?? '—')}（覆盖 {String(dim.metrics.etfCoveredCount ?? '—')}/{String(dim.metrics.etfTotalBroad ?? '—')} 只）
                              {' · '}成交参与日 {String(data.dataSources?.flowF?.effectiveDate ?? '—')}
                            </div>
                          )}
                          {/* Progress bar */}
                          <div
                            style={{
                              position: 'relative',
                              height: 7,
                              borderRadius: 4,
                              background: 'var(--bg-soft)',
                              overflow: 'hidden',
                              marginBottom: 4,
                            }}
                          >
                            <div
                              style={{
                                width: `${barPct}%`,
                                height: '100%',
                                background: barColor,
                                borderRadius: 4,
                                transition: 'width 0.25s ease',
                              }}
                            />
                            {isD2 && (
                              <div
                                title="D2 核心门阈值 50 分"
                                style={{
                                  position: 'absolute',
                                  left: '50%',
                                  top: 0,
                                  bottom: 0,
                                  width: 1.5,
                                  background: 'var(--text)',
                                  opacity: 0.45,
                                }}
                              />
                            )}
                          </div>

                          <div className="shadow-meta" style={{ fontSize: 11.5 }}>
                            {dim.detail}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Row 2: Action Layer 5-Condition Strict Conjunction Checklist */}
              <div className="shadow-accounts" style={{ borderTop: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <h3 style={{ margin: 0 }}>
                    行动层 · 买点确认五条件核对表
                    <span>必须同日 5/5 全部满足才亮绿灯，缺一条不触发</span>
                  </h3>
                  <span
                    className="badge"
                    style={{
                      background: data.triggerReady ? 'var(--emerald-soft)' : 'var(--bg-soft)',
                      color: data.triggerReady ? 'var(--emerald)' : 'var(--text-secondary)',
                      fontWeight: 700,
                      fontFamily: 'var(--font-mono)',
                    }}
                  >
                    已通过 {data.triggerPassedCount} / {data.triggerTotalCount || 5}
                  </span>
                </div>

                <table className="shadow-table" aria-label="买点确认五条件合取核对表">
                  <thead>
                    <tr>
                      <th scope="col" style={{ width: '22%' }}>条件项</th>
                      <th scope="col" style={{ width: '12%' }}>核对状态</th>
                      <th scope="col" style={{ width: '33%' }}>客观判定门槛</th>
                      <th scope="col" style={{ width: '33%' }}>当日实测读数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.triggerChecklist.map((item) => {
                      const icon =
                        item.passed ? (
                          <CheckCircle2 size={14} color="var(--emerald)" />
                        ) : item.status === 'pending' ? (
                          <Clock size={14} color="var(--amber)" />
                        ) : item.status === 'missing' ? (
                          <AlertTriangle size={14} color="var(--amber)" />
                        ) : (
                          <XCircle size={14} color="var(--text-muted)" />
                        );
                      const statusLabel = item.passed
                        ? '满足'
                        : item.status === 'pending'
                        ? '待披露'
                        : item.status === 'missing'
                        ? '暂缺'
                        : '未满足';
                      const statusColor = item.passed
                        ? 'var(--emerald)'
                        : item.status === 'pending' || item.status === 'missing'
                        ? 'var(--amber)'
                        : 'var(--text-muted)';

                      return (
                        <tr key={item.id}>
                          <th scope="row">
                            <span style={{ fontFamily: 'var(--font-mono)', marginRight: 6, color: 'var(--text-muted)' }}>
                              {item.index}.
                            </span>
                            <strong style={{ color: 'var(--text)' }}>{item.name}</strong>
                          </th>
                          <td>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                fontWeight: 600,
                                color: statusColor,
                              }}
                            >
                              {icon}
                              {statusLabel}
                            </span>
                          </td>
                          <td className="shadow-meta">{item.rule}</td>
                          <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>{item.actualText}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Row 3: 20-Day Point-in-Time Inline SVG Trend Chart */}
              <div className="shadow-accounts">
                <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Activity size={14} color="var(--teal)" />
                  近 20 个交易日 Point-in-Time 信号演化路径
                </h3>
                <PitHistorySvgChart history={data.history20d} />
                <p className="shadow-meta" style={{ marginTop: 6 }}>
                  {data.pitDisclaimer ||
                    '历史回溯仅用于观察信号演化路径，非实盘当时提示。'}
                </p>
              </div>

              {/* Row 4: Limitations & Methodology Caveats */}
              {Array.isArray(data.limitations) && data.limitations.length > 0 && (
                <div className="shadow-notes">
                  <strong>口径与局限性说明</strong>
                  <ul className="shadow-lines" style={{ marginTop: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
                    {data.limitations.map((note, idx) => (
                      <li key={idx}>• {note}</li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
