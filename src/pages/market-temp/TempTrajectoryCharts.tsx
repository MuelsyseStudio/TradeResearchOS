import React, { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import type { MarketTempSeriesPoint } from '../../types';
import {
  buildLinePath,
  fmtIndexPoint,
  fmtNum,
  fmtSigned,
  getBasisBadgeMeta,
  getTempColor,
  getTempZoneMeta,
  translateBreadthBinLabel,
  translateMarkerLabel,
  useContainerWidth,
} from './tempHelpers';

export const MiniTempSparkline: React.FC<{
  points?: { date: string; temp: number; close: number }[] | null;
  color: string;
}> = ({ points, color }) => {
  const gradId = useId();
  if (!points || points.length < 2) {
    return (
      <div style={{ width: 82, height: 30, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: 'var(--text-muted)' }}>
        —
      </div>
    );
  }
  const w = 82;
  const h = 30;
  const vals = points.map((p) => p.temp).filter((v) => Number.isFinite(v));
  const minV = Math.max(0, Math.min(...vals, 20) - 5);
  const maxV = Math.min(100, Math.max(...vals, 80) + 5);
  const span = Math.max(10, maxV - minV);
  const coords = points.map((p, idx) => {
    const x = 2 + (idx / Math.max(1, points.length - 1)) * (w - 4);
    const y = h - 3 - ((Math.max(0, Math.min(100, p.temp)) - minV) / span) * (h - 6);
    return { x, y };
  });
  const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${h - 1} L${coords[0].x.toFixed(1)},${h - 1} Z`;
  const last = coords[coords.length - 1];

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ display: 'block', flexShrink: 0, overflow: 'visible' }}>
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaD} fill={`url(#${gradId})`} />
      <path d={lineD} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" />
      <circle cx={last.x} cy={last.y} r={2.2} fill={color} />
    </svg>
  );
};

export const MainTemperatureChart: React.FC<{
  series: MarketTempSeriesPoint[];
  preview?: { date: string; value: number } | null;
  indexName: string;
  showShortTerm: boolean;
  isActiveTrigger: string;
  upColor?: string;
  downColor?: string;
}> = ({ series, preview, indexName, showShortTerm, isActiveTrigger, upColor: propUp, downColor: propDown }) => {
  const { t, lang, pctColor, upColor: ctxUp, downColor: ctxDown } = useI18n();
  const upColor = propUp || ctxUp;
  const downColor = propDown || ctxDown;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 720, isActiveTrigger);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const gradId = useId();

  const h = 304;
  const padL = 38;
  const padR = 54;
  const padT = 28;
  const padB = 26;
  const plotW = Math.max(180, w - padL - padR);
  const plotH = h - padT - padB;

  const closes = useMemo(
    () => series.map((d) => d.close).filter((v): v is number => v != null && Number.isFinite(v)),
    [series]
  );
  const minClose = closes.length ? Math.min(...closes) : 0;
  const maxClose = closes.length ? Math.max(...closes) : 1;
  const closePad = (maxClose - minClose) * 0.08 || Math.max(1, minClose * 0.02);
  const cMin = minClose - closePad;
  const cMax = maxClose + closePad;
  const cSpan = Math.max(0.0001, cMax - cMin);

  const xOf = useCallback(
    (idx: number) => padL + (idx / Math.max(1, series.length - 1 + (preview ? 1 : 0))) * plotW,
    [plotW, series.length, preview]
  );
  const yTemp = useCallback(
    (tVal: number) => padT + (1 - Math.max(0, Math.min(100, tVal)) / 100) * plotH,
    [plotH]
  );
  const yClose = useCallback(
    (cVal: number) => padT + (1 - (cVal - cMin) / cSpan) * plotH,
    [cMin, cSpan, plotH]
  );

  const tempLineD = useMemo(
    () =>
      buildLinePath(
        series.map((d, i) => ({ x: xOf(i), y: Number.isFinite(d.temperature) ? yTemp(d.temperature) : null }))
      ),
    [series, xOf, yTemp]
  );

  const tempAreaD = useMemo(() => {
    if (series.length < 2) return '';
    const pts = series.map((d, i) => `${xOf(i).toFixed(1)},${yTemp(d.temperature).toFixed(1)}`);
    return `M${pts[0]} ${pts.slice(1).map((p) => `L${p}`).join(' ')} L${xOf(series.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)} L${xOf(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
  }, [series, xOf, yTemp, plotH]);

  const ema5D = useMemo(
    () =>
      buildLinePath(
        series.map((d, i) => ({ x: xOf(i), y: d.ema5 != null && Number.isFinite(d.ema5) ? yTemp(d.ema5) : null }))
      ),
    [series, xOf, yTemp]
  );

  const closeD = useMemo(
    () =>
      buildLinePath(
        series.map((d, i) => ({ x: xOf(i), y: Number.isFinite(d.close) ? yClose(d.close) : null }))
      ),
    [series, xOf, yClose]
  );

  const shortTermD = useMemo(() => {
    if (!showShortTerm) return '';
    return buildLinePath(
      series.map((d, i) => ({
        x: xOf(i),
        y: d.shortTermTemp != null && Number.isFinite(d.shortTermTemp) ? yTemp(d.shortTermTemp) : null,
      }))
    );
  }, [series, showShortTerm, xOf, yTemp]);

  const markers = useMemo(() => {
    const raw: {
      idx: number;
      x: number;
      y: number;
      labelY: number;
      marker: 'warm_confirm' | 'cool_confirm';
      label: string;
      color: string;
    }[] = [];
    let lastX = -999;
    let stagger = 0;

    series.forEach((d, idx) => {
      if (d.marker !== 'warm_confirm' && d.marker !== 'cool_confirm') return;
      const x = xOf(idx);
      const y = yTemp(d.temperature);
      const label = translateMarkerLabel(d.marker, d.markerLabel, t, lang);
      const color = d.marker === 'warm_confirm' ? upColor : downColor;

      const tooClose = x - lastX < 58;
      stagger = tooClose ? (stagger + 1) % 3 : 0;
      lastX = x;

      const preferBelow = d.marker === 'warm_confirm';
      let labelY = preferBelow ? y + 18 + stagger * 14 : y - 16 - stagger * 14;
      labelY = Math.max(padT + 4, Math.min(padT + plotH - 8, labelY));

      raw.push({ idx, x, y, labelY, marker: d.marker, label, color });
    });

    return raw;
  }, [series, xOf, yTemp, plotH, upColor, downColor, t, lang]);

  const basisSwitchIndices = useMemo(() => {
    const out: number[] = [];
    for (let i = 1; i < series.length; i++) {
      const cur = series[i];
      const prev = series[i - 1];
      if (cur.basisSwitched || (cur.basis && prev.basis && cur.basis !== prev.basis)) {
        out.push(i);
      }
    }
    return out;
  }, [series]);

  const handleMouseMove = (e: React.MouseEvent<SVGRectElement>) => {
    if (!series.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = Math.max(0, Math.min(plotW, ((e.clientX - rect.left) / Math.max(1, rect.width)) * plotW));
    const idx = Math.round((relX / Math.max(1, plotW)) * Math.max(0, series.length - 1 + (preview ? 1 : 0)));
    if (idx >= series.length) {
      setHoverIdx(null);
      return;
    }
    setHoverIdx(Math.max(0, Math.min(series.length - 1, idx)));
  };

  if (!series || series.length < 2) {
    return (
      <div
        ref={wrapRef}
        style={{
          height: h,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 12.5,
          color: 'var(--text-muted)',
        }}
      >
        {t('暂无足够的历史温度序列数据', 'Insufficient historical temperature data')}
      </div>
    );
  }

  const activePoint = hoverIdx != null ? series[hoverIdx] : null;
  const activeX = hoverIdx != null ? xOf(hoverIdx) : 0;
  const activeZoneMeta = activePoint
    ? getTempZoneMeta(activePoint.temperature, activePoint.tempZone, activePoint.tempZoneLabel, t, lang)
    : null;
  const activeBasisMeta = activePoint ? getBasisBadgeMeta(activePoint.basis, activePoint.basisLabel, t, lang) : null;
  const tickIndices = [0, Math.floor(series.length * 0.25), Math.floor(series.length * 0.5), Math.floor(series.length * 0.75), series.length - 1];
  const uniqueTicks = Array.from(new Set(tickIndices)).filter((i) => i >= 0 && i < series.length);

  const tooltipW = lang === 'en' ? 248 : 224;
  const hasActiveShort = Boolean(showShortTerm && activePoint?.shortTermTemp != null);
  const tooltipH = hasActiveShort ? 142 : 126;
  const tipX = activeX + 14 + tooltipW > w - padR ? Math.max(padL + 4, activeX - tooltipW - 14) : activeX + 14;
  const tipY = padT + 4;

  const activeBadgeText = activePoint?.marker
    ? translateMarkerLabel(activePoint.marker, activePoint.markerLabel, t, lang)
    : activePoint?.markerLabel || activeZoneMeta?.label;

  return (
    <div ref={wrapRef} style={{ width: '100%', position: 'relative' }}>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block', userSelect: 'none' }}>
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--amber)" stopOpacity="0.24" />
            <stop offset="65%" stopColor="var(--amber)" stopOpacity="0.06" />
            <stop offset="100%" stopColor="var(--amber)" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {/* Causal T>=70 high-temp and T<30 low-temp bands */}
        <rect x={padL} y={padT} width={plotW} height={plotH * 0.3} fill="var(--crimson)" opacity={0.045} />
        <rect x={padL} y={padT + plotH * 0.7} width={plotW} height={plotH * 0.3} fill="var(--teal)" opacity={0.055} />

        {/* Horizontal grid lines */}
        {[0, 30, 50, 70, 100].map((tv) => {
          const y = yTemp(tv);
          return (
            <g key={tv}>
              <line
                x1={padL}
                y1={y}
                x2={w - padR}
                y2={y}
                stroke={tv === 50 ? 'var(--border-strong)' : tv === 70 ? 'var(--crimson)' : tv === 30 ? 'var(--teal)' : 'var(--border)'}
                strokeDasharray={tv === 0 || tv === 100 ? undefined : '3 3'}
                strokeWidth={tv === 50 ? 0.9 : 0.75}
                opacity={tv === 70 || tv === 30 ? 0.55 : 1}
              />
              <text
                x={padL - 6}
                y={y + 3.5}
                textAnchor="end"
                fontSize={10}
                fontFamily="var(--font-mono)"
                fill="var(--text-muted)"
              >
                {tv}
              </text>
            </g>
          );
        })}

        {/* Right axis index labels */}
        {[0, 0.5, 1].map((ratio) => {
          const val = cMin + ratio * cSpan;
          const y = padT + (1 - ratio) * plotH;
          return (
            <text
              key={ratio}
              x={w - padR + 6}
              y={y + 3.5}
              textAnchor="start"
              fontSize={10}
              fontFamily="var(--font-mono)"
              fill="var(--navy)"
              opacity={0.85}
            >
              {val >= 1000 ? Math.round(val).toLocaleString() : val.toFixed(1)}
            </text>
          );
        })}

        {/* Basis switch seam markers */}
        {basisSwitchIndices.map((sIdx) => {
          const sx = xOf(sIdx);
          return (
            <g key={`bsw-${sIdx}`} pointerEvents="none">
              <line
                x1={sx}
                y1={padT}
                x2={sx}
                y2={padT + plotH}
                stroke="var(--navy)"
                strokeDasharray="2 3"
                strokeWidth={1}
                opacity={0.55}
              />
              <text
                x={Math.min(w - padR - 26, Math.max(padL + 26, sx))}
                y={padT - 5}
                textAnchor="middle"
                fontSize={8.5}
                fontWeight={600}
                fill="var(--navy)"
                opacity={0.85}
              >
                {t('口径切换', 'Basis Shift')}
              </text>
            </g>
          );
        })}

        {/* Zone watermarks */}
        <text x={padL + 6} y={padT + 12} fontSize={9.5} fill="var(--crimson)" opacity={0.68} fontWeight={600}>
          {t('高温区 (T≥70)', 'Hot Zone (T≥70)')}
        </text>
        <text x={padL + 6} y={padT + plotH - 5} fontSize={9.5} fill="var(--teal)" opacity={0.72} fontWeight={600}>
          {t('低温区 (T<30)', 'Cold Zone (T<30)')}
        </text>

        {/* Temperature fill + curves */}
        {tempAreaD && <path d={tempAreaD} fill={`url(#${gradId})`} />}
        {closeD && (
          <path
            d={closeD}
            fill="none"
            stroke="var(--navy)"
            strokeWidth={1.35}
            strokeDasharray="4 3"
            opacity={0.82}
          />
        )}
        {ema5D && (
          <path
            d={ema5D}
            fill="none"
            stroke="var(--teal)"
            strokeWidth={1.35}
            strokeDasharray="2.5 2.5"
            opacity={0.92}
          />
        )}
        {shortTermD && (
          <path
            d={shortTermD}
            fill="none"
            stroke="var(--violet)"
            strokeWidth={1.55}
            opacity={0.92}
          />
        )}
        {tempLineD && (
          <path
            d={tempLineD}
            fill="none"
            stroke="var(--amber)"
            strokeWidth={2.2}
            strokeLinejoin="round"
          />
        )}

        {/* Strictly causal EMA5 warm_confirm / cool_confirm markers */}
        {preview && (
          <g aria-label={t('盘中估算末端', 'Intraday Estimate Tail')} stroke="var(--amber)">
            <line
              x1={xOf(series.length - 1)}
              y1={yTemp(series[series.length - 1].temperature)}
              x2={xOf(series.length)}
              y2={yTemp(preview.value)}
              strokeWidth={2.2}
              strokeDasharray="4 4"
            />
            <circle cx={xOf(series.length)} cy={yTemp(preview.value)} r={3.5} fill="var(--bg-elev)">
              <title>{`${preview.date} ${t('盘中估算', 'Intraday Est.')} ${preview.value.toFixed(2)}°`}</title>
            </circle>
          </g>
        )}
        {markers.map((m) => {
          const textW = Array.from(m.label).reduce((acc, ch) => acc + (/[\u3000-\u9fff]/.test(ch) ? 10 : 6), 0);
          const bw = Math.max(46, textW + 12);
          const bx = Math.max(padL + 2, Math.min(w - padR - bw - 2, m.x - bw / 2));
          return (
            <g key={`${m.idx}-${m.marker}`}>
              <line
                x1={m.x}
                y1={m.y}
                x2={m.x}
                y2={m.labelY}
                stroke={m.color}
                strokeWidth={0.9}
                strokeDasharray="2 1.5"
                opacity={0.72}
              />
              <circle cx={m.x} cy={m.y} r={3.4} fill="var(--bg-elev)" stroke={m.color} strokeWidth={1.8} />
              <rect
                x={bx}
                y={m.labelY - 8.5}
                width={bw}
                height={17}
                rx={8.5}
                fill="var(--bg-elev)"
                stroke={m.color}
                strokeWidth={1}
              />
              <text
                x={bx + bw / 2}
                y={m.labelY + 3}
                textAnchor="middle"
                fontSize={9.5}
                fontWeight={700}
                fill={m.color}
              >
                {m.label}
              </text>
            </g>
          );
        })}

        {/* X-axis dates */}
        {uniqueTicks.map((idx, pos) => {
          const x = xOf(idx);
          const anchor = pos === 0 ? 'start' : pos === uniqueTicks.length - 1 ? 'end' : 'middle';
          return (
            <text
              key={idx}
              x={x}
              y={h - 7}
              textAnchor={anchor}
              fontSize={10}
              fontFamily="var(--font-mono)"
              fill="var(--text-muted)"
            >
              {series[idx]?.date?.slice(2) || ''}
            </text>
          );
        })}

        {/* Hover crosshair + points */}
        {activePoint && hoverIdx != null && (
          <g pointerEvents="none">
            <line
              x1={activeX}
              y1={padT}
              x2={activeX}
              y2={padT + plotH}
              stroke="var(--text-muted)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <circle
              cx={activeX}
              cy={yTemp(activePoint.temperature)}
              r={4.2}
              fill="var(--amber)"
              stroke="var(--bg-elev)"
              strokeWidth={1.8}
            />
            <circle
              cx={activeX}
              cy={yClose(activePoint.close)}
              r={3.5}
              fill="var(--navy)"
              stroke="var(--bg-elev)"
              strokeWidth={1.5}
            />
            {showShortTerm && activePoint.shortTermTemp != null && (
              <circle
                cx={activeX}
                cy={yTemp(activePoint.shortTermTemp)}
                r={3.5}
                fill="var(--violet)"
                stroke="var(--bg-elev)"
                strokeWidth={1.5}
              />
            )}

            {/* Floating SVG Tooltip */}
            <g transform={`translate(${tipX}, ${tipY})`}>
              <rect
                x={0}
                y={0}
                width={tooltipW}
                height={tooltipH}
                rx={6}
                fill="var(--bg-elev)"
                stroke="var(--border-strong)"
                strokeWidth={1}
                opacity={0.97}
              />
              <text x={10} y={16} fontSize={11} fontWeight={700} fontFamily="var(--font-mono)" fill="var(--text)">
                {activePoint.date}
              </text>
              {activeBadgeText && (
                <text
                  x={tooltipW - 10}
                  y={16}
                  textAnchor="end"
                  fontSize={9.5}
                  fontWeight={700}
                  fill={
                    activePoint.marker === 'warm_confirm'
                      ? upColor
                      : activePoint.marker === 'cool_confirm'
                      ? downColor
                      : activeZoneMeta?.color || 'var(--text-secondary)'
                  }
                >
                  {activeBadgeText}
                </text>
              )}

              <text x={10} y={35} fontSize={10.5} fill="var(--text-secondary)">
                {t('市场温度 T', 'Market Temp T')}
              </text>
              <text
                x={tooltipW - 10}
                y={35}
                textAnchor="end"
                fontSize={11.5}
                fontWeight={700}
                fontFamily="var(--font-mono)"
                fill={getTempColor(activePoint.temperature)}
              >
                {fmtNum(activePoint.temperature, 1)}°
              </text>

              <text x={10} y={51} fontSize={10} fill="var(--text-secondary)">
                {t('三分项 P / B / F', 'Factors P / B / F')}
              </text>
              <text x={tooltipW - 10} y={51} textAnchor="end" fontSize={10} fontFamily="var(--font-mono)" fill="var(--text)">
                {activePoint.bScore != null && activePoint.fScore != null
                  ? `P ${fmtNum(activePoint.pScore ?? activePoint.temperature, 1)} · B ${fmtNum(activePoint.bScore, 1)} · F ${fmtNum(activePoint.fScore, 1)}`
                  : `P ${fmtNum(activePoint.pScore ?? activePoint.temperature, 1)} · ${t('B/F 待补', 'B/F N/A')}`}
              </text>

              <text x={10} y={68} fontSize={10.5} fill="var(--text-secondary)">
                {t('EMA5 平滑', 'EMA5 Smooth')}
              </text>
              <text x={tooltipW - 10} y={68} textAnchor="end" fontSize={11} fontFamily="var(--font-mono)" fill="var(--teal)">
                {activePoint.ema5 != null ? `${fmtNum(activePoint.ema5, 1)}°` : '--'}
              </text>

              <text x={10} y={85} fontSize={10.5} fill="var(--text-secondary)">
                {indexName.slice(0, lang === 'en' ? 12 : 8)}
              </text>
              <text x={tooltipW - 10} y={85} textAnchor="end" fontSize={11} fontFamily="var(--font-mono)" fill="var(--navy)">
                {fmtIndexPoint(activePoint.close)}{' '}
                <tspan fill={pctColor(activePoint.pct)}>
                  ({fmtSigned(activePoint.pct, 2, '%')})
                </tspan>
              </text>

              {hasActiveShort && activePoint.shortTermTemp != null && (
                <>
                  <text x={10} y={102} fontSize={10.5} fill="var(--text-secondary)">
                    {t('短线情绪 S', 'Short-Term S')}
                  </text>
                  <text x={tooltipW - 10} y={102} textAnchor="end" fontSize={11} fontWeight={700} fontFamily="var(--font-mono)" fill="var(--violet)">
                    {fmtNum(activePoint.shortTermTemp, 1)}°
                  </text>
                </>
              )}

              <text x={10} y={tooltipH - 10} fontSize={9.5} fill={activeBasisMeta?.color || 'var(--text-muted)'}>
                {t('口径：', 'Basis: ')}
                {activeBasisMeta?.shortLabel || t('价格代理 · B/F 待补', 'Price Proxy · B/F N/A')}
                {activePoint.basisSwitched ? t('（口径切换日）', ' (Shift Day)') : ''}
              </text>
            </g>
          </g>
        )}

        {/* Transparent mouse capture layer */}
        <rect
          x={padL}
          y={padT}
          width={plotW}
          height={plotH}
          fill="transparent"
          style={{ cursor: 'crosshair' }}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        />
      </svg>
    </div>
  );
};

export const BreadthHistogramChart: React.FC<{
  bins: { label: string; count: number; tone: 'up' | 'down' | 'flat' }[];
  totalCount: number;
  upColor?: string;
  downColor?: string;
  triggerKey: string;
}> = ({ bins, totalCount, upColor: propUp, downColor: propDown, triggerKey }) => {
  const { t, lang, upColor: ctxUp, downColor: ctxDown } = useI18n();
  const upColor = propUp || ctxUp;
  const downColor = propDown || ctxDown;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 360, triggerKey);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const h = 156;
  const padL = 8;
  const padR = 8;
  const padT = 22;
  const padB = 34;
  const plotW = Math.max(180, w - padL - padR);
  const plotH = h - padT - padB;

  if (!bins || bins.length === 0) {
    return (
      <div ref={wrapRef} style={{ height: h, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
        {t('暂无涨跌分布明细', 'No breadth distribution data')}
      </div>
    );
  }

  const maxCount = Math.max(1, ...bins.map((b) => b.count || 0));
  const slotW = plotW / bins.length;
  const barW = Math.max(8, Math.min(24, slotW * 0.66));

  const compactLabel = (raw: string): string => {
    return translateBreadthBinLabel(raw, lang).replace(/%/g, '');
  };

  const activeBin = hoverIdx != null ? bins[hoverIdx] : null;

  return (
    <div ref={wrapRef} style={{ width: '100%', position: 'relative' }}>
      {activeBin && (
        <div
          style={{
            position: 'absolute',
            top: 0,
            right: 2,
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-secondary)',
            background: 'var(--bg-soft)',
            padding: '1px 6px',
            borderRadius: 4,
            border: '1px solid var(--border)',
            pointerEvents: 'none',
          }}
        >
          {translateBreadthBinLabel(activeBin.label, lang)}:{' '}
          <strong style={{ color: 'var(--text)' }}>
            {activeBin.count}
            {t('家', ' stocks')}
          </strong>
          {totalCount > 0 ? ` (${((activeBin.count / totalCount) * 100).toFixed(1)}%)` : ''}
        </div>
      )}
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block', userSelect: 'none' }}>
        <line x1={padL} y1={padT + plotH} x2={w - padR} y2={padT + plotH} stroke="var(--border-strong)" strokeWidth={1} />
        {bins.map((bin, idx) => {
          const cx = padL + idx * slotW + slotW / 2;
          const bh = Math.max(bin.count > 0 ? 3 : 0, (bin.count / maxCount) * plotH);
          const y = padT + plotH - bh;
          const fill = bin.tone === 'up' ? upColor : bin.tone === 'down' ? downColor : 'var(--text-muted)';
          const isHovered = hoverIdx === idx;
          return (
            <g
              key={`${bin.label}-${idx}`}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx(null)}
              style={{ cursor: 'pointer' }}
            >
              <rect x={padL + idx * slotW} y={padT} width={slotW} height={plotH + padB} fill="transparent" />
              <rect
                x={cx - barW / 2}
                y={y}
                width={barW}
                height={bh}
                rx={2.5}
                fill={fill}
                opacity={isHovered ? 1 : 0.8}
              />
              {bin.count > 0 && (
                <text
                  x={cx}
                  y={y - 4}
                  textAnchor="middle"
                  fontSize={9}
                  fontFamily="var(--font-mono)"
                  fontWeight={isHovered ? 700 : 500}
                  fill={isHovered ? 'var(--text)' : 'var(--text-secondary)'}
                >
                  {bin.count}
                </text>
              )}
              <text
                x={cx}
                y={padT + plotH + 12}
                textAnchor="middle"
                fontSize={8.5}
                fontFamily="var(--font-mono)"
                fill={isHovered ? 'var(--text)' : 'var(--text-muted)'}
                transform={`rotate(-28, ${cx}, ${padT + plotH + 12})`}
              >
                {compactLabel(bin.label)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
};

export const VolumeTrendChart: React.FC<{
  bars: { date: string; amountYi: number; pct: number | null }[];
  ma20AmtYi: number | null;
  upColor?: string;
  downColor?: string;
  formatYi?: (v: number | null | undefined) => string;
  triggerKey: string;
}> = ({ bars, ma20AmtYi, upColor: propUp, downColor: propDown, formatYi: propFormatYi, triggerKey }) => {
  const { t, lang, pctColor, upColor: ctxUp, downColor: ctxDown, formatYi: ctxFormatYi } = useI18n();
  const upColor = propUp || ctxUp;
  const downColor = propDown || ctxDown;
  const formatYi = propFormatYi || ctxFormatYi;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 360, triggerKey);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visible = useMemo(() => bars.slice(-30), [bars]);
  const h = 156;
  const padL = 42;
  const padR = 10;
  const padT = 18;
  const padB = 22;
  const plotW = Math.max(160, w - padL - padR);
  const plotH = h - padT - padB;

  if (!visible.length) {
    return (
      <div ref={wrapRef} style={{ height: h, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
        {t('暂无成交额趋势数据', 'No turnover trend data')}
      </div>
    );
  }

  const maxV = Math.max(1, ...visible.map((b) => b.amountYi || 0), ma20AmtYi || 0) * 1.1;
  const slotW = plotW / visible.length;
  const barW = Math.max(3, slotW * 0.68);
  const maY = ma20AmtYi != null && ma20AmtYi > 0 ? padT + (1 - ma20AmtYi / maxV) * plotH : null;
  const activeBar = hoverIdx != null ? visible[hoverIdx] : null;

  const formatAxisYi = (v: number): string => {
    if (lang === 'en') {
      if (v >= 10) return `${(v / 10).toFixed(0)}B`;
      return `${(v * 100).toFixed(0)}M`;
    }
    return v >= 10000 ? `${(v / 10000).toFixed(1)}万` : `${Math.round(v)}`;
  };

  return (
    <div ref={wrapRef} style={{ width: '100%', position: 'relative' }}>
      {activeBar && (
        <div
          style={{
            position: 'absolute',
            top: -2,
            right: 4,
            fontSize: 11,
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-secondary)',
            background: 'var(--bg-soft)',
            padding: '1px 6px',
            borderRadius: 4,
            border: '1px solid var(--border)',
            pointerEvents: 'none',
          }}
        >
          {activeBar.date.slice(5)} · <strong style={{ color: 'var(--text)' }}>{formatYi(activeBar.amountYi)}</strong>
          {activeBar.pct != null && (
            <span style={{ color: pctColor(activeBar.pct) }}> ({fmtSigned(activeBar.pct, 2, '%')})</span>
          )}
        </div>
      )}
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block', userSelect: 'none' }}>
        {[0.5, 1].map((r) => {
          const y = padT + (1 - r) * plotH;
          const v = maxV * r;
          return (
            <g key={r}>
              <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="var(--border)" strokeDasharray="3 3" strokeWidth={0.7} />
              <text x={padL - 5} y={y + 3} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
                {formatAxisYi(v)}
              </text>
            </g>
          );
        })}
        <line x1={padL} y1={padT + plotH} x2={w - padR} y2={padT + plotH} stroke="var(--border-strong)" strokeWidth={1} />
        {visible.map((b, idx) => {
          const x = padL + idx * slotW + (slotW - barW) / 2;
          const bh = Math.max(1.5, ((b.amountYi || 0) / maxV) * plotH);
          const fill = b.pct == null ? 'var(--navy)' : b.pct >= 0 ? upColor : downColor;
          const isHovered = hoverIdx === idx;
          return (
            <g
              key={`${b.date}-${idx}`}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx(null)}
              style={{ cursor: 'pointer' }}
            >
              <rect x={padL + idx * slotW} y={padT} width={slotW} height={plotH} fill="transparent" />
              <rect
                x={x}
                y={padT + plotH - bh}
                width={barW}
                height={bh}
                rx={1.5}
                fill={fill}
                opacity={isHovered ? 1 : idx === visible.length - 1 ? 0.92 : 0.62}
              />
            </g>
          );
        })}
        {maY != null && (
          <g pointerEvents="none">
            <line x1={padL} y1={maY} x2={w - padR} y2={maY} stroke="var(--amber)" strokeDasharray="4 3" strokeWidth={1.3} />
            <text x={padL + 4} y={Math.max(padT + 9, maY - 3)} fontSize={9} fontWeight={600} fill="var(--amber)">
              {t('20日均量', '20D Avg')} {formatYi(ma20AmtYi)}
            </text>
          </g>
        )}
        <text x={padL} y={h - 5} fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {visible[0]?.date?.slice(5)}
        </text>
        <text x={w - padR} y={h - 5} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {visible[visible.length - 1]?.date?.slice(5)}
        </text>
      </svg>
    </div>
  );
};

export const StyleSpreadChart: React.FC<{
  series: { date: string; largePct: number; smallPct: number }[];
  labelLarge: string;
  labelSmall: string;
  triggerKey: string;
}> = ({ series, labelLarge, labelSmall, triggerKey }) => {
  const { t, pctColor } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 360, triggerKey);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const h = 156;
  const padL = 38;
  const padR = 10;
  const padT = 18;
  const padB = 22;
  const plotW = Math.max(160, w - padL - padR);
  const plotH = h - padT - padB;

  if (!series || series.length < 2) {
    return (
      <div ref={wrapRef} style={{ height: h, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
        {t('暂无风格相对收益曲线', 'No style relative return curve')}
      </div>
    );
  }

  const allVals = series.flatMap((d) => [d.largePct, d.smallPct, 0]).filter((v) => Number.isFinite(v));
  const minV = Math.min(...allVals);
  const maxV = Math.max(...allVals);
  const pad = Math.max(1, (maxV - minV) * 0.12);
  const yMin = minV - pad;
  const yMax = maxV + pad;
  const ySpan = Math.max(0.5, yMax - yMin);

  const xOf = (i: number) => padL + (i / Math.max(1, series.length - 1)) * plotW;
  const yOf = (v: number) => padT + (1 - (v - yMin) / ySpan) * plotH;

  const largeD = buildLinePath(series.map((d, i) => ({ x: xOf(i), y: yOf(d.largePct) })));
  const smallD = buildLinePath(series.map((d, i) => ({ x: xOf(i), y: yOf(d.smallPct) })));
  const zeroY = yOf(0);
  const active = hoverIdx != null ? series[hoverIdx] : null;

  const handleMouseMove = (e: React.MouseEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = Math.max(0, Math.min(plotW, ((e.clientX - rect.left) / Math.max(1, rect.width)) * plotW));
    const idx = Math.round((relX / Math.max(1, plotW)) * Math.max(0, series.length - 1));
    setHoverIdx(Math.max(0, Math.min(series.length - 1, idx)));
  };

  return (
    <div ref={wrapRef} style={{ width: '100%', position: 'relative' }}>
      {active && (
        <div
          style={{
            position: 'absolute',
            top: -2,
            right: 4,
            fontSize: 10.5,
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-secondary)',
            background: 'var(--bg-soft)',
            padding: '1px 6px',
            borderRadius: 4,
            border: '1px solid var(--border)',
            pointerEvents: 'none',
          }}
        >
          {active.date.slice(5)} · <span style={{ color: 'var(--navy)' }}>{labelLarge}:</span>
          <span style={{ color: pctColor(active.largePct), fontWeight: 600 }}>{fmtSigned(active.largePct, 1, '%')}</span> ·{' '}
          <span style={{ color: 'var(--amber)' }}>{labelSmall}:</span>
          <span style={{ color: pctColor(active.smallPct), fontWeight: 600 }}>{fmtSigned(active.smallPct, 1, '%')}</span>
        </div>
      )}
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block', userSelect: 'none' }}>
        <line x1={padL} y1={zeroY} x2={w - padR} y2={zeroY} stroke="var(--border-strong)" strokeDasharray="3 3" strokeWidth={1} />
        <text x={padL - 5} y={padT + 8} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {fmtSigned(yMax, 1, '%')}
        </text>
        <text x={padL - 5} y={zeroY + 3} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          0%
        </text>
        <text x={padL - 5} y={padT + plotH} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {fmtSigned(yMin, 1, '%')}
        </text>

        {largeD && <path d={largeD} fill="none" stroke="var(--navy)" strokeWidth={1.85} strokeLinejoin="round" />}
        {smallD && <path d={smallD} fill="none" stroke="var(--amber)" strokeWidth={1.85} strokeLinejoin="round" />}

        {active && hoverIdx != null && (
          <g pointerEvents="none">
            <line x1={xOf(hoverIdx)} y1={padT} x2={xOf(hoverIdx)} y2={padT + plotH} stroke="var(--text-muted)" strokeDasharray="2 2" strokeWidth={0.9} />
            <circle cx={xOf(hoverIdx)} cy={yOf(active.largePct)} r={3.2} fill="var(--navy)" stroke="var(--bg-elev)" strokeWidth={1.2} />
            <circle cx={xOf(hoverIdx)} cy={yOf(active.smallPct)} r={3.2} fill="var(--amber)" stroke="var(--bg-elev)" strokeWidth={1.2} />
          </g>
        )}

        <text x={padL} y={h - 5} fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {series[0]?.date?.slice(5)}
        </text>
        <text x={w - padR} y={h - 5} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {series[series.length - 1]?.date?.slice(5)}
        </text>

        <rect
          x={padL}
          y={padT}
          width={plotW}
          height={plotH}
          fill="transparent"
          style={{ cursor: 'crosshair' }}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIdx(null)}
        />
      </svg>
    </div>
  );
};
