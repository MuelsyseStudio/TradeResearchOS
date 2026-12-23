import React, { useCallback, useId, useMemo, useRef, useSyncExternalStore } from 'react';
import { useI18n } from '../../i18n';
import type { IndexAnalysisDayPoint } from '../../types';
import {
  buildLinePath,
  describeArc,
  fmtIndexPoint,
  fmtNum,
  fmtPosPct,
  getExecutedPosPct,
  getPositionTierMeta,
  getRegimeColor,
  polarToCartesian,
  POSITION_TIER_LEGEND,
  REGIME_ZONES,
  translateRegimeZone,
  useContainerWidth,
  type HoverDateBus,
  type SubChartMode,
} from './tempHelpers';

export const HoveredOhlcStrip: React.FC<{
  bars: IndexAnalysisDayPoint[];
  fallbackPoint: IndexAnalysisDayPoint | null;
  lockedDate?: string | null;
  hoverBus: HoverDateBus;
  pctColor?: (v: number | null | undefined) => string;
  formatPct?: (v: number | null | undefined) => string;
}> = React.memo(({ bars, fallbackPoint, lockedDate, hoverBus, pctColor: propPctColor, formatPct: propFormatPct }) => {
  const { t, pctColor: ctxPctColor, formatPct: ctxFormatPct } = useI18n();
  const pctColor = propPctColor || ctxPctColor;
  const formatPct = propFormatPct || ctxFormatPct;

  const hoveredDate = useSyncExternalStore(hoverBus.subscribe, hoverBus.get);
  const effectiveDate = lockedDate || hoveredDate;
  const pt = useMemo(() => {
    if (effectiveDate) {
      const hit = bars.find((b) => b.date === effectiveDate);
      if (hit) return hit;
    }
    return fallbackPoint;
  }, [bars, effectiveDate, fallbackPoint]);
  if (!pt) return null;
  return (
    <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
      {pt.date} · {t('开', 'O')} {fmtIndexPoint(pt.open)} {t('高', 'H')} {fmtIndexPoint(pt.high)} {t('低', 'L')}{' '}
      {fmtIndexPoint(pt.low)} {t('收', 'C')}{' '}
      <strong style={{ color: pctColor(pt.pct) }}>{fmtIndexPoint(pt.close)}</strong> (
      <span style={{ color: pctColor(pt.pct) }}>{formatPct(pt.pct)}</span>)
    </span>
  );
});

export const HoveredSubChartStrip: React.FC<{
  bars: IndexAnalysisDayPoint[];
  fallbackPoint: IndexAnalysisDayPoint | null;
  lockedDate?: string | null;
  hoverBus: HoverDateBus;
  subChartMode: SubChartMode;
  showLegacyV1: boolean;
  confirmedPosition?: IndexAnalysisDayPoint['position'] | null;
  isConfirmedDefault: boolean;
}> = React.memo(({ bars, fallbackPoint, lockedDate, hoverBus, subChartMode, showLegacyV1, confirmedPosition, isConfirmedDefault }) => {
  const { t, lang } = useI18n();
  const hoveredDate = useSyncExternalStore(hoverBus.subscribe, hoverBus.get);
  const effectiveDate = lockedDate || hoveredDate;
  const pt = useMemo(() => {
    if (effectiveDate) {
      const hit = bars.find((b) => b.date === effectiveDate);
      if (hit) return hit;
    }
    return fallbackPoint;
  }, [bars, effectiveDate, fallbackPoint]);
  if (!pt) return null;
  const pos = !effectiveDate && isConfirmedDefault ? confirmedPosition : pt.position;
  const execPosPct = getExecutedPosPct(pos);
  const tierMeta = getPositionTierMeta(execPosPct, pos?.positionTier, lang);
  return (
    <div className="mono num" style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11, flexWrap: 'wrap' }}>
      {subChartMode === 'three_lines' ? (
        <>
          <span style={{ color: 'var(--amber)', fontWeight: 700 }}>
            {t('短线', 'Short')} {pt.shortTrendPct != null ? fmtNum(pt.shortTrendPct, 1) : '--'}
          </span>
          <span style={{ color: 'var(--navy)', fontWeight: 700 }}>
            {t('中线', 'Mid')} {pt.midTrendPct != null ? fmtNum(pt.midTrendPct, 1) : '--'}
          </span>
          <span style={{ color: 'var(--teal)', fontWeight: 700 }}>
            {t('长线', 'Long')} {pt.longTrendPct != null ? fmtNum(pt.longTrendPct, 1) : '--'}
          </span>
        </>
      ) : (
        <>
          <span style={{ color: tierMeta.color, fontWeight: 800 }}>
            {pos
              ? `■ ${t('执行仓位', 'Executed')} ${fmtPosPct(execPosPct)} (${tierMeta.shortLabel})`
              : t('仓位待收盘确认', 'Position Pending Close')}
          </span>
          <span style={{ color: 'var(--violet)', fontWeight: 700 }}>
            ┄ {t('温度', 'Temp')} {pt.temperature != null ? `${fmtNum(pt.temperature, 1)}°` : '--'}
          </span>
          {showLegacyV1 && pos?.legacyPosPct != null && (
            <span style={{ color: 'var(--text)', fontWeight: 700 }}>
              ┄ {t('旧模型', 'Legacy v1')} {fmtPosPct(pos.legacyPosPct)}
            </span>
          )}
        </>
      )}
    </div>
  );
});

export const IndexChannelKlineChart: React.FC<{
  bars: IndexAnalysisDayPoint[];
  nearResistance: number | null;
  rangeFloor: number | null;
  lockedDate: string | null;
  hoverBus: HoverDateBus;
  onLockDate: (date: string) => void;
  upColor?: string;
  downColor?: string;
  triggerKey: string;
}> = React.memo(({
  bars,
  nearResistance,
  rangeFloor,
  lockedDate,
  hoverBus,
  onLockDate,
  upColor: propUp,
  downColor: propDown,
  triggerKey,
}) => {
  const { t, lang, upColor: ctxUp, downColor: ctxDown } = useI18n();
  const upColor = propUp || ctxUp;
  const downColor = propDown || ctxDown;

  const hoveredDate = useSyncExternalStore(hoverBus.subscribe, hoverBus.get);
  const onHoverDate = hoverBus.set;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 760, triggerKey);
  const chanGradId = useId();

  const h = 406;
  const padL = 12;
  const padR = 66;
  const padT = 20;
  const ribbonH = 16;
  const ribbonGap = 8;
  const padB = 26 + ribbonGap + ribbonH;
  const plotW = Math.max(200, w - padL - padR);
  const plotH = h - padT - padB;
  const ribbonY = padT + plotH + ribbonGap;

  const { minP, maxP } = useMemo(() => {
    if (!bars.length) return { minP: 0, maxP: 1 };
    const vals: number[] = [];
    for (const b of bars) {
      if (Number.isFinite(b.high)) vals.push(b.high);
      if (Number.isFinite(b.low)) vals.push(b.low);
      if (b.upperChannel != null && Number.isFinite(b.upperChannel)) vals.push(b.upperChannel);
      if (b.lowerChannel != null && Number.isFinite(b.lowerChannel)) vals.push(b.lowerChannel);
    }
    const rawMin = vals.length ? Math.min(...vals) : 0;
    const rawMax = vals.length ? Math.max(...vals) : 1;
    const span = Math.max(0.01, rawMax - rawMin);
    if (nearResistance != null && Number.isFinite(nearResistance) && nearResistance <= rawMax + span * 0.28 && nearResistance >= rawMin - span * 0.15) {
      vals.push(nearResistance);
    }
    if (rangeFloor != null && Number.isFinite(rangeFloor) && rangeFloor >= rawMin - span * 0.28 && rangeFloor <= rawMax + span * 0.15) {
      vals.push(rangeFloor);
    }
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const pad = (hi - lo) * 0.08 || Math.max(1, lo * 0.02);
    return { minP: lo - pad, maxP: hi + pad };
  }, [bars, nearResistance, rangeFloor]);

  const spanP = Math.max(0.0001, maxP - minP);
  const stepX = plotW / Math.max(1, bars.length);
  const xOf = useCallback((idx: number) => padL + (idx + 0.5) * stepX, [stepX]);
  const yOf = useCallback((p: number) => padT + (1 - (p - minP) / spanP) * plotH, [minP, spanP, plotH]);

  const upperD = useMemo(
    () => buildLinePath(bars.map((b, i) => ({ x: xOf(i), y: b.upperChannel != null ? yOf(b.upperChannel) : null }))),
    [bars, xOf, yOf]
  );
  const lowerD = useMemo(
    () => buildLinePath(bars.map((b, i) => ({ x: xOf(i), y: b.lowerChannel != null ? yOf(b.lowerChannel) : null }))),
    [bars, xOf, yOf]
  );
  const midD = useMemo(
    () =>
      buildLinePath(
        bars.map((b, i) => ({
          x: xOf(i),
          y: b.midChannel != null ? yOf(b.midChannel) : b.ma20 != null ? yOf(b.ma20) : null,
        }))
      ),
    [bars, xOf, yOf]
  );

  const channelRibbonD = useMemo(() => {
    const valid = bars
      .map((b, i) => ({ i, u: b.upperChannel, l: b.lowerChannel }))
      .filter((x): x is { i: number; u: number; l: number } => x.u != null && x.l != null && Number.isFinite(x.u) && Number.isFinite(x.l));
    if (valid.length < 2) return '';
    const topPts = valid.map((v) => `${xOf(v.i).toFixed(1)},${yOf(v.u).toFixed(1)}`);
    const botPts = [...valid].reverse().map((v) => `${xOf(v.i).toFixed(1)},${yOf(v.l).toFixed(1)}`);
    return `M${topPts[0]} ${topPts.slice(1).map((p) => `L${p}`).join(' ')} ${botPts.map((p) => `L${p}`).join(' ')} Z`;
  }, [bars, xOf, yOf]);

  if (!bars.length) {
    return (
      <div ref={wrapRef} style={{ height: h, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
        {t('暂无 K 线与趋势通道数据', 'No K-line or trend channel data')}
      </div>
    );
  }

  const candleW = Math.max(2, Math.min(11, stepX * 0.66));
  const activeDate = lockedDate || hoveredDate;
  const activeIdx = activeDate ? bars.findIndex((b) => b.date === activeDate) : -1;
  const lockedIdx = lockedDate ? bars.findIndex((b) => b.date === lockedDate) : -1;
  const focusBar = activeIdx >= 0 ? bars[activeIdx] : bars[bars.length - 1];
  const focusPosPct = getExecutedPosPct(focusBar?.position);
  const focusTier = getPositionTierMeta(focusPosPct, focusBar?.position?.positionTier, lang);

  const idxFromClientX = (e: React.MouseEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = Math.max(0, Math.min(plotW, ((e.clientX - rect.left) / Math.max(1, rect.width)) * plotW));
    const idx = Math.floor(relX / Math.max(0.01, stepX));
    return Math.max(0, Math.min(bars.length - 1, idx));
  };

  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const xTickIndices = Array.from(
    new Set([0, Math.floor(bars.length * 0.25), Math.floor(bars.length * 0.5), Math.floor(bars.length * 0.75), bars.length - 1])
  ).filter((i) => i >= 0 && i < bars.length);

  const showResist =
    nearResistance != null && Number.isFinite(nearResistance) && nearResistance >= minP && nearResistance <= maxP;
  const showFloor =
    rangeFloor != null && Number.isFinite(rangeFloor) && rangeFloor >= minP && rangeFloor <= maxP;

  return (
    <div ref={wrapRef} style={{ width: '100%' }}>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block', userSelect: 'none' }}>
        <defs>
          <linearGradient id={chanGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--crimson)" stopOpacity="0.09" />
            <stop offset="50%" stopColor="var(--navy)" stopOpacity="0.03" />
            <stop offset="100%" stopColor="var(--teal)" stopOpacity="0.09" />
          </linearGradient>
        </defs>

        {/* Horizontal price grid */}
        {yTicks.map((r) => {
          const val = minP + r * spanP;
          const y = padT + (1 - r) * plotH;
          return (
            <g key={r}>
              <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="var(--border)" strokeDasharray="3 3" strokeWidth={0.7} />
              <text x={w - padR + 6} y={y + 3.5} fontSize={10} fontFamily="var(--font-mono)" fill="var(--text-muted)">
                {val >= 1000 ? Math.round(val).toLocaleString() : val.toFixed(1)}
              </text>
            </g>
          );
        })}

        {/* Locked historical date vertical column highlight */}
        {lockedIdx >= 0 && (
          <rect
            x={xOf(lockedIdx) - Math.max(4, stepX / 2)}
            y={padT}
            width={Math.max(8, stepX)}
            height={plotH + ribbonGap + ribbonH}
            fill="var(--navy)"
            opacity={0.11}
          />
        )}

        {/* Dynamic Trend Channel Ribbon + Lines */}
        {channelRibbonD && <path d={channelRibbonD} fill={`url(#${chanGradId})`} />}
        {upperD && <path d={upperD} fill="none" stroke="var(--crimson)" strokeWidth={1.6} opacity={0.88} />}
        {lowerD && <path d={lowerD} fill="none" stroke="var(--teal)" strokeWidth={1.6} opacity={0.88} />}
        {midD && <path d={midD} fill="none" stroke="var(--amber)" strokeWidth={1.15} strokeDasharray="4 3" opacity={0.85} />}

        {/* Near Resistance & Range Floor dashed reference levels */}
        {showResist && nearResistance != null && (
          <g pointerEvents="none">
            <line
              x1={padL}
              y1={yOf(nearResistance)}
              x2={w - padR}
              y2={yOf(nearResistance)}
              stroke="var(--crimson)"
              strokeDasharray="6 4"
              strokeWidth={1.15}
              opacity={0.85}
            />
            <rect
              x={w - padR + 2}
              y={yOf(nearResistance) - 8}
              width={62}
              height={16}
              rx={3}
              fill="var(--bg-elev)"
              stroke="var(--crimson)"
              strokeWidth={1.1}
            />
            <text x={w - padR + 33} y={yOf(nearResistance) + 3.5} textAnchor="middle" fontSize={9} fontWeight={700} fontFamily="var(--font-mono)" fill="var(--crimson)">
              {t('压 ', 'R ')}
              {nearResistance >= 1000 ? Math.round(nearResistance) : nearResistance.toFixed(1)}
            </text>
          </g>
        )}

        {showFloor && rangeFloor != null && (
          <g pointerEvents="none">
            <line
              x1={padL}
              y1={yOf(rangeFloor)}
              x2={w - padR}
              y2={yOf(rangeFloor)}
              stroke="var(--teal)"
              strokeDasharray="6 4"
              strokeWidth={1.15}
              opacity={0.85}
            />
            <rect
              x={w - padR + 2}
              y={yOf(rangeFloor) - 8}
              width={62}
              height={16}
              rx={3}
              fill="var(--bg-elev)"
              stroke="var(--teal)"
              strokeWidth={1.1}
            />
            <text x={w - padR + 33} y={yOf(rangeFloor) + 3.5} textAnchor="middle" fontSize={9} fontWeight={700} fontFamily="var(--font-mono)" fill="var(--teal)">
              {t('底 ', 'F ')}
              {rangeFloor >= 1000 ? Math.round(rangeFloor) : rangeFloor.toFixed(1)}
            </text>
          </g>
        )}

        {/* Candlesticks */}
        {bars.map((b, idx) => {
          const cx = xOf(idx);
          const isUp = b.close >= b.open;
          const color = isUp ? upColor : downColor;
          const yHigh = yOf(b.high);
          const yLow = yOf(b.low);
          const yOpen = yOf(b.open);
          const yClose = yOf(b.close);
          const bodyTop = Math.min(yOpen, yClose);
          const bodyH = Math.max(1.2, Math.abs(yClose - yOpen));
          return (
            <g key={`${b.date}-${idx}`}>
              <line x1={cx} y1={yHigh} x2={cx} y2={yLow} stroke={color} strokeWidth={1.1} />
              <rect
                x={cx - candleW / 2}
                y={bodyTop}
                width={candleW}
                height={bodyH}
                fill={color}
                stroke={color}
                strokeWidth={0.5}
                rx={0.5}
              />
            </g>
          );
        })}

        {/* Render each original trigger on its bar; the detail card explains its role. */}
        {bars.map((b, idx) => {
          if (!b.signal) return null;
          const cx = xOf(idx);
          const isBuy = b.signal === 'B';
          const badgeY = isBuy
            ? Math.min(padT + plotH - 9, yOf(b.low) + 14)
            : Math.max(padT + 9, yOf(b.high) - 14);
          const badgeColor = isBuy ? upColor : downColor;
          return (
            <g key={`sig-${b.date}-${idx}`} role="img" aria-label={`${b.date} ${t('原始拐点', 'Raw Signal')} ${b.signal}`} pointerEvents="none">
              <circle cx={cx} cy={badgeY} r={8.5} fill="var(--bg-elev)" stroke={badgeColor} strokeWidth={1.7} />
              <text x={cx} y={badgeY + 3.5} textAnchor="middle" fontSize={9.5} fontWeight={800} fontFamily="var(--font-mono)" fill={badgeColor}>
                {b.signal}
              </text>
            </g>
          );
        })}

        {/* Sync Point 1: Bottom 5-Tier Position Tier Ribbon (1:1 aligned per trading day) */}
        <line
          x1={padL}
          y1={ribbonY - 3}
          x2={w - padR}
          y2={ribbonY - 3}
          stroke="var(--border)"
          strokeWidth={0.8}
        />
        <rect
          x={padL}
          y={ribbonY}
          width={plotW}
          height={ribbonH}
          rx={3}
          fill="var(--bg-soft)"
        />
        {bars.map((b, idx) => {
          const pVal = getExecutedPosPct(b.position);
          const tMeta = getPositionTierMeta(pVal, b.position?.positionTier, lang);
          const tileGap = stepX > 6 ? 1 : stepX > 2.2 ? 0.35 : 0;
          const tileW = Math.min(stepX, Math.max(0.5, stepX - tileGap));
          const tileX = padL + idx * stepX + (stepX - tileW) / 2;
          const isSelected = idx === activeIdx || idx === lockedIdx;
          const tileOpacity = activeIdx >= 0 ? (isSelected ? 1 : 0.48) : 0.88;
          return (
            <g key={`rib-${b.date}-${idx}`}>
              <rect
                x={tileX}
                y={ribbonY}
                width={tileW}
                height={ribbonH}
                rx={stepX > 8 ? 1.5 : 0.3}
                fill={tMeta.color}
                opacity={tileOpacity}
              />
              {b.position?.rebalanceTriggered && (
                <circle
                  cx={xOf(idx)}
                  cy={ribbonY + ribbonH - 2.5}
                  r={stepX > 5 ? 1.5 : 1}
                  fill="var(--bg-elev)"
                  opacity={0.9}
                />
              )}
              {isSelected && (
                <rect
                  x={tileX - 0.6}
                  y={ribbonY - 1}
                  width={tileW + 1.2}
                  height={ribbonH + 2}
                  rx={1.5}
                  fill="none"
                  stroke="var(--text)"
                  strokeWidth={1.35}
                />
              )}
            </g>
          );
        })}

        {/* Right margin ribbon readout pill */}
        <g pointerEvents="none">
          <rect
            x={w - padR + 2}
            y={ribbonY}
            width={62}
            height={ribbonH}
            rx={3}
            fill="var(--bg-elev)"
            stroke={focusTier.color}
            strokeWidth={1.1}
          />
          <text
            x={w - padR + 33}
            y={ribbonY + 11.2}
            textAnchor="middle"
            fontSize={8.5}
            fontWeight={700}
            fontFamily="var(--font-mono)"
            fill={focusTier.color}
          >
            {t('仓 ', 'P ')}
            {fmtPosPct(focusPosPct)}
          </text>
        </g>

        {/* Active / Hovered crosshair spanning K-line and Position Ribbon */}
        {activeIdx >= 0 && (
          <g pointerEvents="none">
            <line
              x1={xOf(activeIdx)}
              y1={padT}
              x2={xOf(activeIdx)}
              y2={ribbonY + ribbonH}
              stroke="var(--navy)"
              strokeDasharray="3 3"
              strokeWidth={1.15}
            />
            <line
              x1={padL}
              y1={yOf(bars[activeIdx].close)}
              x2={w - padR}
              y2={yOf(bars[activeIdx].close)}
              stroke="var(--text-muted)"
              strokeDasharray="2 3"
              strokeWidth={0.85}
            />
            <rect
              x={w - padR + 2}
              y={yOf(bars[activeIdx].close) - 8}
              width={62}
              height={16}
              rx={3}
              fill="var(--bg-elev)"
              stroke="var(--navy)"
              strokeWidth={1.2}
            />
            <text
              x={w - padR + 33}
              y={yOf(bars[activeIdx].close) + 3.5}
              textAnchor="middle"
              fontSize={9}
              fontWeight={700}
              fontFamily="var(--font-mono)"
              fill="var(--navy)"
            >
              {bars[activeIdx].close >= 1000 ? bars[activeIdx].close.toFixed(0) : bars[activeIdx].close.toFixed(1)}
            </text>
          </g>
        )}

        {/* X-axis dates */}
        {xTickIndices.map((idx, pos) => {
          const anchor = pos === 0 ? 'start' : pos === xTickIndices.length - 1 ? 'end' : 'middle';
          return (
            <text
              key={idx}
              x={xOf(idx)}
              y={h - 6}
              textAnchor={anchor}
              fontSize={10}
              fontFamily="var(--font-mono)"
              fill="var(--text-muted)"
            >
              {bars[idx]?.date?.slice(2) || ''}
            </text>
          );
        })}

        {/* Interactive mouse layer covering both K-lines and Position Tier Ribbon */}
        <rect
          x={padL}
          y={padT}
          width={plotW}
          height={plotH + ribbonGap + ribbonH}
          fill="transparent"
          style={{ cursor: lockedDate ? 'pointer' : 'crosshair' }}
          onMouseMove={(e) => {
            if (lockedDate) return;
            const idx = idxFromClientX(e);
            if (bars[idx]) onHoverDate(bars[idx].date);
          }}
          onMouseLeave={() => {
            if (lockedDate) return;
            onHoverDate(null);
          }}
          onClick={(e) => {
            const idx = idxFromClientX(e);
            if (bars[idx]) onLockDate(bars[idx].date);
          }}
        />
      </svg>

      {/* 5-Tier Position Color Scale Legend */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '6px 10px',
          marginTop: 6,
          padding: '6px 9px',
          borderRadius: 'var(--radius-xs)',
          background: 'var(--bg-soft)',
          border: '1px solid var(--border)',
          fontSize: 10.5,
        }}
      >
        <span style={{ fontWeight: 700, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
          {t('每日仓位热力色带（5档同步）：', 'Daily Position Ribbon (5-Tier Sync):')}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {POSITION_TIER_LEGEND.map((tier) => {
            const isCurrentTier = focusTier.tier === tier.tier;
            const tierLabel = t(tier.label, tier.labelEn);
            const tierShort = t(tier.shortLabel, tier.shortLabelEn);
            return (
              <span
                key={tier.key}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '1px 5px',
                  borderRadius: 4,
                  background: isCurrentTier ? `color-mix(in srgb, ${tier.color} 14%, transparent)` : 'transparent',
                  border: isCurrentTier ? `1px solid color-mix(in srgb, ${tier.color} 42%, transparent)` : '1px solid transparent',
                  color: isCurrentTier ? tier.color : 'var(--text-secondary)',
                  fontWeight: isCurrentTier ? 700 : 500,
                }}
                title={`${tier.rangeLabel} · ${tierLabel}`}
              >
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 2,
                    background: tier.color,
                    display: 'inline-block',
                    flexShrink: 0,
                  }}
                />
                <span className="mono">{tier.rangeLabel}</span>
                <span>{tierShort}</span>
              </span>
            );
          })}
        </div>
        <span style={{ fontSize: 10, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
          {t('色带底白点 = 触发调仓日', 'White dot = Rebalance day')}
        </span>
      </div>
    </div>
  );
});

export const IndexSubTrendChart: React.FC<{
  bars: IndexAnalysisDayPoint[];
  mode: SubChartMode;
  showLegacyV1: boolean;
  showFixed50: boolean;
  lockedDate: string | null;
  hoverBus: HoverDateBus;
  onLockDate: (date: string) => void;
  triggerKey: string;
}> = React.memo(({ bars, mode, showLegacyV1, showFixed50, lockedDate, hoverBus, onLockDate, triggerKey }) => {
  const { t, lang } = useI18n();
  const hoveredDate = useSyncExternalStore(hoverBus.subscribe, hoverBus.get);
  const onHoverDate = hoverBus.set;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const w = useContainerWidth(wrapRef, 760, triggerKey);

  const h = 186;
  const padL = 12;
  const padR = 66;
  const padT = 15;
  const padB = 22;
  const plotW = Math.max(200, w - padL - padR);
  const plotH = h - padT - padB;

  const stepX = plotW / Math.max(1, bars.length);
  const xOf = useCallback((idx: number) => padL + (idx + 0.5) * stepX, [stepX]);

  const { yMin, yMax, refLine } = useMemo(() => {
    if (mode === 'temp_position') {
      return { yMin: 0, yMax: 100, refLine: 50 };
    }
    const vals = bars
      .flatMap((b) => [b.shortTrendPct, b.midTrendPct, b.longTrendPct])
      .filter((v): v is number => v != null && Number.isFinite(v));
    if (!vals.length) return { yMin: 0, yMax: 100, refLine: 50 };
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    if (lo < 0) {
      const bound = Math.max(10, Math.ceil(Math.max(Math.abs(lo), Math.abs(hi)) * 1.15));
      return { yMin: -bound, yMax: bound, refLine: 0 };
    }
    return { yMin: 0, yMax: Math.max(100, Math.ceil(hi)), refLine: 50 };
  }, [bars, mode]);

  const span = Math.max(1, yMax - yMin);
  const yOf = useCallback((v: number) => padT + (1 - (v - yMin) / span) * plotH, [yMin, span, plotH]);

  const shortD = useMemo(
    () => buildLinePath(bars.map((b, i) => ({ x: xOf(i), y: b.shortTrendPct != null ? yOf(b.shortTrendPct) : null }))),
    [bars, xOf, yOf]
  );
  const midD = useMemo(
    () => buildLinePath(bars.map((b, i) => ({ x: xOf(i), y: b.midTrendPct != null ? yOf(b.midTrendPct) : null }))),
    [bars, xOf, yOf]
  );
  const longD = useMemo(
    () => buildLinePath(bars.map((b, i) => ({ x: xOf(i), y: b.longTrendPct != null ? yOf(b.longTrendPct) : null }))),
    [bars, xOf, yOf]
  );
  const tempD = useMemo(
    () => buildLinePath(bars.map((b, i) => ({ x: xOf(i), y: b.temperature != null ? yOf(b.temperature) : null }))),
    [bars, xOf, yOf]
  );
  const legacyV1D = useMemo(() => {
    if (mode !== 'temp_position' || !showLegacyV1) return '';
    return buildLinePath(
      bars.map((b, i) => ({
        x: xOf(i),
        y: b.position?.legacyPosPct != null && Number.isFinite(b.position.legacyPosPct) ? yOf(b.position.legacyPosPct) : null,
      }))
    );
  }, [bars, mode, showLegacyV1, xOf, yOf]);

  if (!bars.length) return null;

  const activeDate = lockedDate || hoveredDate;
  const activeIdx = activeDate ? bars.findIndex((b) => b.date === activeDate) : -1;
  const lockedIdx = lockedDate ? bars.findIndex((b) => b.date === lockedDate) : -1;
  const maxBarW = Math.max(0.5, stepX * 0.9);
  const barW = Math.min(12, maxBarW, Math.max(Math.min(1.8, maxBarW), stepX * 0.68));

  const idxFromClientX = (e: React.MouseEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = Math.max(0, Math.min(plotW, ((e.clientX - rect.left) / Math.max(1, rect.width)) * plotW));
    const idx = Math.floor(relX / Math.max(0.01, stepX));
    return Math.max(0, Math.min(bars.length - 1, idx));
  };

  const tierRefLevels = [
    { val: 20, color: '#64748b' },
    { val: 35, color: 'var(--teal)' },
    { val: 55, color: 'var(--navy)' },
    { val: 70, color: 'var(--amber)' },
  ];

  return (
    <div ref={wrapRef} style={{ width: '100%' }}>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: h, display: 'block', userSelect: 'none' }}>
        {/* Reference levels */}
        {mode === 'temp_position' ? (
          <>
            <line x1={padL} y1={yOf(0)} x2={w - padR} y2={yOf(0)} stroke="var(--border-strong)" strokeWidth={0.9} />
            <line x1={padL} y1={yOf(100)} x2={w - padR} y2={yOf(100)} stroke="var(--border)" strokeWidth={0.6} opacity={0.6} />
            {tierRefLevels.map((lvl) => (
              <g key={lvl.val}>
                <line
                  x1={padL}
                  y1={yOf(lvl.val)}
                  x2={w - padR}
                  y2={yOf(lvl.val)}
                  stroke={lvl.color}
                  strokeDasharray="3 3"
                  strokeWidth={0.85}
                  opacity={0.55}
                />
                <text x={w - padR + 6} y={yOf(lvl.val) + 3} fontSize={9.5} fontFamily="var(--font-mono)" fill={lvl.color} fontWeight={600}>
                  {lvl.val}%
                </text>
              </g>
            ))}
            {showFixed50 && (
              <g pointerEvents="none">
                <line
                  x1={padL}
                  y1={yOf(50)}
                  x2={w - padR}
                  y2={yOf(50)}
                  stroke="var(--text-secondary)"
                  strokeDasharray="2 3"
                  strokeWidth={1.35}
                  opacity={0.9}
                />
                <text x={padL + 4} y={yOf(50) - 3} fontSize={9} fontWeight={700} fontFamily="var(--font-mono)" fill="var(--text-secondary)">
                  {t('固定 50% 基准', 'Fixed 50% Baseline')}
                </text>
              </g>
            )}
          </>
        ) : (
          <>
            {[yMin, refLine, yMax].map((v, i) => (
              <g key={i}>
                <line
                  x1={padL}
                  y1={yOf(v)}
                  x2={w - padR}
                  y2={yOf(v)}
                  stroke={v === refLine ? 'var(--border-strong)' : 'var(--border)'}
                  strokeDasharray="3 3"
                  strokeWidth={v === refLine ? 0.95 : 0.7}
                />
                <text x={w - padR + 6} y={yOf(v) + 3} fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
                  {Math.round(v)}
                </text>
              </g>
            ))}
          </>
        )}

        {lockedIdx >= 0 && (
          <rect
            x={xOf(lockedIdx) - Math.max(4, stepX / 2)}
            y={padT}
            width={Math.max(8, stepX)}
            height={plotH}
            fill="var(--navy)"
            opacity={0.11}
          />
        )}

        {mode === 'three_lines' ? (
          <>
            {longD && <path d={longD} fill="none" stroke="var(--teal)" strokeWidth={1.65} />}
            {midD && <path d={midD} fill="none" stroke="var(--navy)" strokeWidth={1.75} />}
            {shortD && <path d={shortD} fill="none" stroke="var(--amber)" strokeWidth={1.55} />}
          </>
        ) : (
          <>
            {/* Sync Point 2: 5-Tier Segmented Colored Position Bars */}
            {bars.map((b, idx) => {
              const pVal = Math.max(0, Math.min(100, getExecutedPosPct(b.position)));
              const tMeta = getPositionTierMeta(pVal, b.position?.positionTier, lang);
              const bx = xOf(idx) - barW / 2;
              const by = yOf(pVal);
              const bh = Math.max(pVal > 0 ? 1.5 : 0, yOf(0) - by);
              const isSelected = idx === activeIdx || idx === lockedIdx;
              return (
                <rect
                  key={`pbar-${b.date}-${idx}`}
                  x={bx}
                  y={by}
                  width={barW}
                  height={bh}
                  rx={stepX > 6 ? 1.5 : 0.4}
                  fill={tMeta.color}
                  stroke={isSelected ? 'var(--text)' : 'none'}
                  strokeWidth={isSelected ? 1.1 : 0}
                  opacity={activeIdx >= 0 ? (isSelected ? 1 : 0.46) : 0.84}
                />
              );
            })}
            {/* Market Temperature T dashed curve */}
            {tempD && <path d={tempD} fill="none" stroke="var(--violet)" strokeWidth={1.45} strokeDasharray="3 2" opacity={0.88} />}
            {/* Optional Legacy Model v1 overlay */}
            {legacyV1D && (
              <path
                d={legacyV1D}
                fill="none"
                stroke="var(--text)"
                strokeWidth={1.55}
                strokeDasharray="4 3"
                opacity={0.85}
              />
            )}
          </>
        )}

        {activeIdx >= 0 && (
          <g pointerEvents="none">
            <line
              x1={xOf(activeIdx)}
              y1={padT}
              x2={xOf(activeIdx)}
              y2={padT + plotH}
              stroke="var(--navy)"
              strokeDasharray="3 3"
              strokeWidth={1.15}
            />
            {mode === 'temp_position' && bars[activeIdx]?.temperature != null && (
              <circle
                cx={xOf(activeIdx)}
                cy={yOf(bars[activeIdx].temperature)}
                r={3.2}
                fill="var(--violet)"
                stroke="var(--bg-elev)"
                strokeWidth={1.3}
              />
            )}
            {mode === 'temp_position' && showLegacyV1 && bars[activeIdx]?.position?.legacyPosPct != null && (
              <circle
                cx={xOf(activeIdx)}
                cy={yOf(bars[activeIdx].position.legacyPosPct!)}
                r={3.2}
                fill="var(--text)"
                stroke="var(--bg-elev)"
                strokeWidth={1.3}
              />
            )}
          </g>
        )}

        <text x={padL} y={h - 5} fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {bars[0]?.date?.slice(2)}
        </text>
        <text x={w - padR} y={h - 5} textAnchor="end" fontSize={9.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
          {bars[bars.length - 1]?.date?.slice(2)}
        </text>

        <rect
          x={padL}
          y={padT}
          width={plotW}
          height={plotH}
          fill="transparent"
          style={{ cursor: lockedDate ? 'pointer' : 'crosshair' }}
          onMouseMove={(e) => {
            if (lockedDate) return;
            const idx = idxFromClientX(e);
            if (bars[idx]) onHoverDate(bars[idx].date);
          }}
          onMouseLeave={() => {
            if (lockedDate) return;
            onHoverDate(null);
          }}
          onClick={(e) => {
            const idx = idxFromClientX(e);
            if (bars[idx]) onLockDate(bars[idx].date);
          }}
        />
      </svg>
    </div>
  );
});

export const RegimeSemiGauge: React.FC<{
  regimeZone?: string | null;
  temperature: number | null;
  maxWidth?: number;
}> = ({ regimeZone, temperature, maxWidth = 224 }) => {
  const { t, lang } = useI18n();
  const cx = 132;
  const cy = 114;
  const r = 86;
  const safeZone = String(regimeZone || '');

  const zoneIdx = useMemo(() => {
    const idx = REGIME_ZONES.findIndex((z) => safeZone.includes(z.short) || safeZone === z.key);
    if (idx >= 0) return idx;
    if (temperature != null) {
      if (temperature >= 70) return 3;
      if (temperature >= 48) return 2;
      if (temperature >= 30) return 1;
      return 0;
    }
    return 2;
  }, [safeZone, temperature]);

  const seg = REGIME_ZONES[zoneIdx];
  const segMid = (seg.range[0] + seg.range[1]) / 2;
  const fineOffset = temperature != null ? ((Math.max(0, Math.min(100, temperature)) - 50) / 50) * 10 : 0;
  const needleAngle = Math.max(seg.range[0] + 6, Math.min(seg.range[1] - 6, segMid + fineOffset));
  const needleTip = polarToCartesian(cx, cy, r - 18, needleAngle);
  const needleColor = getRegimeColor(safeZone);

  return (
    <svg viewBox="0 0 264 142" style={{ width: '100%', maxWidth, height: 'auto', display: 'block', margin: '0 auto' }}>
      {REGIME_ZONES.map((z, idx) => {
        const isCurrent = idx === zoneIdx;
        return (
          <path
            key={z.key}
            d={describeArc(cx, cy, r, z.range[0] + 2, z.range[1] - 2)}
            fill="none"
            stroke={z.color}
            strokeWidth={isCurrent ? 16 : 11}
            strokeLinecap="butt"
            opacity={isCurrent ? 0.96 : 0.28}
          />
        );
      })}

      <text x={24} y={122} fontSize={9.5} fill="var(--teal)" fontWeight={600} textAnchor="start">
        {t(REGIME_ZONES[0].gaugeZh, REGIME_ZONES[0].gaugeEn)}
      </text>
      <text x={66} y={32} fontSize={9.5} fill="var(--amber)" fontWeight={600} textAnchor="middle">
        {t(REGIME_ZONES[1].gaugeZh, REGIME_ZONES[1].gaugeEn)}
      </text>
      <text x={198} y={32} fontSize={9.5} fill="var(--navy)" fontWeight={600} textAnchor="middle">
        {t(REGIME_ZONES[2].gaugeZh, REGIME_ZONES[2].gaugeEn)}
      </text>
      <text x={240} y={122} fontSize={9.5} fill="var(--crimson)" fontWeight={600} textAnchor="end">
        {t(REGIME_ZONES[3].gaugeZh, REGIME_ZONES[3].gaugeEn)}
      </text>

      <line
        x1={cx}
        y1={cy}
        x2={needleTip.x}
        y2={needleTip.y}
        stroke={needleColor}
        strokeWidth={3}
        strokeLinecap="round"
      />
      <circle cx={cx} cy={cy} r={6.5} fill="var(--bg-elev)" stroke={needleColor} strokeWidth={2.8} />

      <text x={cx} y={136} textAnchor="middle" fontSize={13.5} fontWeight={800} fill={needleColor}>
        {translateRegimeZone(safeZone, t, lang)}
      </text>
    </svg>
  );
};

export const PositionDonutRing: React.FC<{
  pct: number;
  color: string;
  tierShortLabel?: string;
  size?: number;
}> = ({ pct, color, tierShortLabel, size = 108 }) => {
  const { t } = useI18n();
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  const stroke = size <= 98 ? 8.5 : 9.5;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - clamped / 100);
  const formattedPct = fmtPosPct(clamped);
  const numPart = formattedPct.endsWith('%') ? formattedPct.slice(0, -1) : formattedPct;
  const baseFontSize = numPart.length >= 5 ? 16.5 : numPart.length >= 4 ? 19 : 22;
  const numFontSize = size <= 98 ? baseFontSize - 1.5 : baseFontSize;

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ display: 'block', flexShrink: 0 }}>
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="var(--bg-soft)"
        strokeWidth={stroke}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        style={{ transition: 'stroke-dashoffset 0.3s ease, stroke 0.25s ease' }}
      />
      <text
        x={size / 2}
        y={size / 2 + 1}
        textAnchor="middle"
        fontSize={numFontSize}
        fontWeight={800}
        fontFamily="var(--font-mono)"
        fill={color}
      >
        {numPart}
        <tspan fontSize={10.5} fontWeight={600} fill="var(--text-muted)">
          %
        </tspan>
      </text>
      <text x={size / 2} y={size / 2 + 18} textAnchor="middle" fontSize={9.5} fontWeight={700} fill={color}>
        {tierShortLabel || t('参考仓位', 'Ref Pos')}
      </text>
    </svg>
  );
};
