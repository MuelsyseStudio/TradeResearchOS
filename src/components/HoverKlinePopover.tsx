import React, { useEffect, useMemo, useRef, useState } from 'react';
import { dispose, init, type Chart, type KLineData } from 'klinecharts';
import { Loader2, Maximize2, MessageSquare, Star, X } from 'lucide-react';
import { useHoverKline, type HoverKlineTimeframe } from '../contexts/HoverKlineContext';
import { useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import { getActiveChartPalette } from '../config/uiCustomization';
import { ensureKlineExtensionsRegistered, parseKlineDateToTs, toKLineDataList } from './klineExtensions';

const POPOVER_WIDTH = 440;
const POPOVER_HEIGHT = 328;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(str: string): boolean {
  if (!ISO_DATE_RE.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const TF_BUTTONS: { id: HoverKlineTimeframe; zh: string; en: string }[] = [
  { id: 'intraday', zh: '分时', en: '1D' },
  { id: 'day', zh: '日K', en: 'Day' },
  { id: '60m', zh: '60m', en: '60m' },
  { id: '15m', zh: '15m', en: '15m' },
];

export const HoverKlinePopover: React.FC = () => {
  const {
    activeSession,
    timeframe,
    setTimeframe,
    entryData,
    loading,
    error,
    inWatchlist,
    watchlistBusy,
    toggleWatchlist,
    scheduleClose,
    cancelClose,
    closeImmediate,
  } = useHoverKline();
  const { asOfDate, isReplaying } = useReplay();
  const { upColor, downColor, pctColor, formatPct, t } = useI18n();

  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<Chart | null>(null);
  const barsRef = useRef<KLineData[]>([]);
  const [mainMode, setMainMode] = useState<'MA' | 'BOLL'>('MA');
  const [themeRevision, setThemeRevision] = useState(0);

  const isOpen = Boolean(activeSession);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => {
      setThemeRevision((v) => v + 1);
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-ui-theme'],
    });
    return () => obs.disconnect();
  }, []);

  // Viewport-quadrant smart positioning (never clipped at 1280px or 1440px)
  const position = useMemo(() => {
    if (!activeSession || typeof window === 'undefined') {
      return { left: -9999, top: -9999, width: POPOVER_WIDTH, height: POPOVER_HEIGHT };
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = Math.min(POPOVER_WIDTH, Math.max(300, vw - 24));
    const h = Math.min(POPOVER_HEIGHT, Math.max(250, vh - 80));
    const anchor = activeSession.anchorRect;
    const margin = 10;

    // Horizontal quadrant: prefer aligning left to anchor.left if right side fits, else shift left
    let left = anchor.left;
    if (left + w + margin > vw) {
      left = anchor.right - w;
    }
    left = Math.max(margin, Math.min(left, vw - w - margin));

    // Vertical quadrant: prefer below anchor if space permits, else above anchor
    const spaceBelow = vh - anchor.bottom - margin;
    const spaceAbove = anchor.top - margin;
    let top: number;
    if (spaceBelow >= h || spaceBelow >= spaceAbove) {
      top = anchor.bottom + 6;
    } else {
      top = anchor.top - h - 6;
    }
    top = Math.max(margin, Math.min(top, vh - h - margin));

    return { left, top, width: w, height: h };
  }, [activeSession]);

  // Reuse a single klinecharts Canvas instance across hover opens/closes; dispose only on unmount.
  useEffect(() => {
    const el = chartHostRef.current;
    if (!el || chartInstanceRef.current) return;

    ensureKlineExtensionsRegistered();
    const chart = init(el, {
      locale: 'zh-CN',
      timezone: 'Asia/Shanghai',
      zoomAnchor: 'cursor',
    });
    if (!chart) return;
    chartInstanceRef.current = chart;

    try {
      chart.overrideYAxis({
        paneId: 'candle_pane',
        gap: { top: 0.18, bottom: 0.08 },
      });
    } catch {
      // ignore
    }

    chart.setDataLoader({
      getBars: ({ type, callback }) => {
        if (type === 'init') {
          callback(barsRef.current, false);
        } else {
          callback([], false);
        }
      },
    });

    // Sub panes: VOL & MACD (compact)
    try {
      const volPaneId = chart.createIndicator('VOL', false);
      if (volPaneId) chart.setPaneOptions({ id: volPaneId, height: 42 });
      const macdPaneId = chart.createIndicator('MACD', false);
      if (macdPaneId) chart.setPaneOptions({ id: macdPaneId, height: 42 });
    } catch {
      // ignore
    }

    const ro = new ResizeObserver(() => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        chart.resize();
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chartInstanceRef.current = null;
      dispose(el);
    };
  }, []);

  // Ensure chart resizes cleanly whenever popover becomes visible
  useEffect(() => {
    if (!isOpen) return;
    const chart = chartInstanceRef.current;
    const el = chartHostRef.current;
    if (chart && el && el.clientWidth > 0 && el.clientHeight > 0) {
      requestAnimationFrame(() => {
        chartInstanceRef.current?.resize();
      });
    }
  }, [isOpen, position.width, position.height]);

  // Apply palette + candle/area style + main indicator (MA / BOLL)
  useEffect(() => {
    const chart = chartInstanceRef.current;
    if (!chart || !isOpen) return;
    const palette = getActiveChartPalette();
    const isIntraday = timeframe === 'intraday';

    chart.setStyles({
      grid: {
        show: true,
        horizontal: { show: true, size: 1, color: palette.gridColor, style: 'dashed', dashedValue: [2, 3] },
        vertical: { show: false },
      },
      candle: {
        type: isIntraday ? 'area' : 'candle_solid',
        area: {
          lineSize: 1.5,
          lineColor: '#2563eb',
          value: 'close',
          backgroundColor: [
            { offset: 0, color: 'rgba(37, 99, 235, 0.03)' },
            { offset: 1, color: 'rgba(37, 99, 235, 0.22)' },
          ],
        },
        bar: {
          compareRule: 'current_open',
          upColor,
          downColor,
          noChangeColor: '#94a3b8',
          upBorderColor: upColor,
          downBorderColor: downColor,
          noChangeBorderColor: '#94a3b8',
          upWickColor: upColor,
          downWickColor: downColor,
          noChangeWickColor: '#94a3b8',
        },
        priceMark: {
          show: true,
          high: { show: !isIntraday, color: palette.axisText, textSize: 9 },
          low: { show: !isIntraday, color: palette.axisText, textSize: 9 },
          last: {
            show: true,
            upColor,
            downColor,
            noChangeColor: '#94a3b8',
            line: { show: true, style: 'dashed', dashedValue: [3, 3], size: 1 },
            text: { show: true, size: 10, color: '#ffffff', weight: '700' },
          },
        },
        tooltip: {
          showRule: 'follow_cross',
          showType: 'standard',
        },
      },
      indicator: {
        ohlc: { upColor, downColor, noChangeColor: '#94a3b8' },
        bars: [
          {
            style: 'fill',
            borderStyle: 'solid',
            borderSize: 1,
            borderDashedValue: [2, 2],
            upColor: `${upColor}b0`,
            downColor: `${downColor}b0`,
            noChangeColor: '#64748b',
          },
        ],
        lines: [
          { style: 'solid', smooth: false, size: 1.15, dashedValue: [2, 2], color: '#f59e0b' },
          { style: 'solid', smooth: false, size: 1.15, dashedValue: [2, 2], color: '#38bdf8' },
          { style: 'solid', smooth: false, size: 1.15, dashedValue: [2, 2], color: '#a78bfa' },
          { style: 'solid', smooth: false, size: 1.1, dashedValue: [2, 2], color: '#ec4899' },
        ],
        tooltip: {
          showRule: 'always',
          showType: 'standard',
          title: { show: true, showName: true, showParams: false, color: palette.axisText, size: 9.5 },
          legend: { size: 9.5, color: palette.axisText, family: 'ui-monospace, Consolas, monospace' },
        },
      },
      xAxis: {
        axisLine: { color: palette.axisBorder },
        tickLine: { color: palette.axisBorder },
        tickText: { color: palette.axisText, size: 9.5, family: 'ui-monospace, Consolas, monospace' },
      },
      yAxis: {
        axisLine: { color: palette.axisBorder },
        tickLine: { color: palette.axisBorder },
        tickText: { color: palette.axisText, size: 9.5, family: 'ui-monospace, Consolas, monospace' },
      },
      separator: { size: 1, color: palette.separatorColor, fill: false },
      crosshair: {
        show: true,
        horizontal: {
          show: true,
          line: { show: true, style: 'dashed', dashedValue: [3, 2], size: 1, color: palette.crosshairLine },
          text: {
            show: true,
            size: 9.5,
            color: palette.crosshairLabelText,
            backgroundColor: palette.crosshairLabelBg,
            family: 'ui-monospace, Consolas, monospace',
          },
        },
        vertical: {
          show: true,
          line: { show: true, style: 'dashed', dashedValue: [3, 2], size: 1, color: palette.crosshairLine },
          text: {
            show: true,
            size: 9.5,
            color: palette.crosshairLabelText,
            backgroundColor: palette.crosshairLabelBg,
            family: 'ui-monospace, Consolas, monospace',
          },
        },
      },
    });

    try {
      chart.removeIndicator({ paneId: 'candle_pane', name: 'MA' });
      chart.removeIndicator({ paneId: 'candle_pane', name: 'BOLL' });
      if (!isIntraday) {
        if (mainMode === 'MA') {
          chart.createIndicator({ name: 'MA', paneId: 'candle_pane', calcParams: [5, 10, 20] }, true);
        } else {
          chart.createIndicator({ name: 'BOLL', paneId: 'candle_pane', calcParams: [20, 2] }, true);
        }
      }
    } catch {
      // ignore
    }
  }, [isOpen, timeframe, mainMode, upColor, downColor, themeRevision]);

  const matchedEntry =
    entryData &&
    activeSession &&
    entryData.secid === activeSession.target.secid &&
    entryData.timeframe === timeframe &&
    (entryData.asOfDate ?? null) === (asOfDate ?? null)
      ? entryData
      : null;

  // Build bars (90 bars max, truncated strictly to asOfDate when replaying) & feed to chart
  const unverifiedReplay = Boolean(
    isReplaying &&
      matchedEntry &&
      (matchedEntry.quoteVerified === false || matchedEntry.adjustMode === 'unverified')
  );
  const chartBars = useMemo<KLineData[]>(() => {
    if (!matchedEntry || unverifiedReplay) return [];
    if (timeframe === 'intraday') {
      if (isReplaying && asOfDate) return [];
      const pts = matchedEntry.intraday?.points || [];
      if (pts.length > 0) {
        let prevTs = 0;
        const baseDate = matchedEntry.intraday?.tradeDate || new Date().toISOString().slice(0, 10);
        return pts.slice(-240).map((pt, idx) => {
          const timeStr = String(pt.t || '').trim();
          const fullStr = /^\d{4}-\d{2}-\d{2}/.test(timeStr) ? timeStr : `${baseDate} ${timeStr}`;
          let ts = parseKlineDateToTs(fullStr, idx);
          if (ts <= prevTs) ts = prevTs + 60_000;
          prevTs = ts;
          const p = Number(pt.p);
          return {
            timestamp: ts,
            open: p,
            high: p,
            low: p,
            close: p,
            volume: pt.v != null ? Number(pt.v) : undefined,
          };
        });
      }
      return [];
    }

    const normalizedAsOf = asOfDate
      ? String(asOfDate).trim().replace(/\//g, '-').slice(0, 10)
      : '';
    if (normalizedAsOf && !isValidCalendarDate(normalizedAsOf)) {
      return [];
    }
    const filtered = normalizedAsOf
      ? matchedEntry.klines.filter((b) => {
          const d = String(b?.date || (b as any)?.time || '')
            .trim()
            .replace(/\//g, '-')
            .slice(0, 10);
          if (!isValidCalendarDate(d)) return false;
          return d <= normalizedAsOf;
        })
      : matchedEntry.klines;
    return toKLineDataList(filtered.slice(-90));
  }, [matchedEntry, unverifiedReplay, timeframe, isReplaying, asOfDate]);

  useEffect(() => {
    const chart = chartInstanceRef.current;
    if (!chart || !isOpen || !activeSession) return;
    // While switching symbols in live mode and waiting for new bars, keep previous canvas drawn to avoid blank flicker
    if (!isReplaying && loading && !matchedEntry && barsRef.current.length > 0) {
      return;
    }
    barsRef.current = chartBars;

    const lastClose = chartBars[chartBars.length - 1]?.close ?? 10;
    const pricePrecision = lastClose >= 1 ? 2 : 4;

    chart.setSymbol({
      ticker: activeSession.target.secid,
      pricePrecision,
      volumePrecision: 0,
    });
    chart.setPeriod(
      timeframe === 'intraday'
        ? { span: 1, type: 'minute' }
        : timeframe === '15m'
        ? { span: 15, type: 'minute' }
        : timeframe === '60m'
        ? { span: 60, type: 'minute' }
        : { span: 1, type: 'day' }
    );
    chart.resetData();

    // Render replay cutoff marker line on the final truncated bar when asOfDate is active
    try {
      chart.removeOverlay({ groupId: 'hover_replay_cutoff' });
      if (isReplaying && asOfDate && chartBars.length > 0) {
        const lastBar = chartBars[chartBars.length - 1];
        chart.createOverlay({
          name: 'verticalStraightLine',
          groupId: 'hover_replay_cutoff',
          lock: true,
          points: [{ timestamp: lastBar.timestamp, value: lastBar.close }],
          styles: {
            line: {
              color: '#d97706',
              style: 'dashed',
              size: 1.5,
              dashedValue: [4, 3],
            },
          },
        });
      }
    } catch {
      // ignore if overlay unavailable
    }
  }, [isOpen, activeSession, chartBars, timeframe, isReplaying, asOfDate, loading, matchedEntry]);

  const target = activeSession?.target || null;
  const displayName = matchedEntry?.name || target?.name || target?.code || target?.secid || '';
  const displayCode = matchedEntry?.code || target?.code || (target?.secid ? target.secid.replace(/^\d+\./, '') : '');
  const lastBar = chartBars[chartBars.length - 1];
  const prevBar = chartBars.length >= 2 ? chartBars[chartBars.length - 2] : null;

  const displayPrice = isReplaying
    ? !unverifiedReplay && lastBar
      ? lastBar.close
      : null
    : matchedEntry?.quote?.price ?? target?.price ?? (lastBar ? lastBar.close : null);
  const displayPct = isReplaying
    ? !unverifiedReplay && lastBar && prevBar && prevBar.close > 0
      ? ((lastBar.close - prevBar.close) / prevBar.close) * 100
      : null
    : matchedEntry?.quote?.pct ?? target?.changePct ?? null;

  const intradayMutedInReplay = isReplaying && Boolean(asOfDate) && timeframe === 'intraday';

  const handleOpenFullscreen = () => {
    if (isReplaying || !target) return;
    const secid = target.secid;
    const name = displayName;
    closeImmediate();
    window.dispatchEvent(
      new CustomEvent('srw:open-fullscreen-stock', {
        detail: { secid, name },
      })
    );
  };

  const handleAskSlimeBot = () => {
    if (!target) return;
    const secid = target.secid;
    const code = displayCode;
    const name = displayName;
    const replayActive = Boolean(isReplaying && asOfDate);
    const prompt = replayActive
      ? `研究日：${asOfDate}。请基于历史截面 ${asOfDate} 的 K 线与形态，结合三库方法论分析 ${name}(${code}) 的关键支撑压力位与量价结构`
      : `请结合技术形态与三库方法论分析 ${name}(${code}) 的关键支撑压力位与量价结构`;
    closeImmediate();
    window.dispatchEvent(
      new CustomEvent('srw:ask-slimebot-stock', {
        detail: {
          secid,
          code,
          name,
          ...(replayActive ? { asOfDate, isReplaying: true } : {}),
          prompt,
        },
      })
    );
  };

  return (
    <div
      className="hover-kline-popover no-print"
      style={{
        left: isOpen ? position.left : -9999,
        top: isOpen ? position.top : -9999,
        width: position.width,
        height: position.height,
        visibility: isOpen ? 'visible' : 'hidden',
        pointerEvents: isOpen ? 'auto' : 'none',
      }}
      aria-hidden={!isOpen}
      onMouseEnter={cancelClose}
      onMouseLeave={scheduleClose}
      role="dialog"
      aria-label={`${displayName} ${displayCode} K线快览`}
    >
      {/* Header Row 1: Identity + Price + Action Buttons */}
      <div className="hover-kline-header">
        <div className="hover-kline-identity">
          <span className="hover-kline-name" title={displayName}>
            {displayName}
          </span>
          <span className="hover-kline-code mono">{displayCode}</span>
          <span className="hover-kline-price mono" style={{ color: pctColor(displayPct) }}>
            {displayPrice != null && Number.isFinite(displayPrice) ? Number(displayPrice).toFixed(2) : '—'}
          </span>
          <span className="hover-kline-pct mono" style={{ color: pctColor(displayPct) }}>
            {displayPct != null && Number.isFinite(displayPct) ? formatPct(displayPct) : '—'}
          </span>
        </div>

        <div className="hover-kline-actions">
          <button
            type="button"
            className={`hover-kline-icon-btn ${inWatchlist ? 'is-starred' : ''}`}
            onClick={() => {
              if (!isReplaying) void toggleWatchlist();
            }}
            disabled={watchlistBusy || isReplaying}
            style={isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
            title={
              isReplaying
                ? t(
                    `历史回溯态（${asOfDate || '回溯中'}）下禁止修改自选`,
                    `Watchlist edits are disabled in replay mode (${asOfDate || 'replay'})`
                  )
                : inWatchlist
                ? t('移出自选', 'Remove from watchlist')
                : t('加入自选', 'Add to watchlist')
            }
          >
            <Star size={12} fill={inWatchlist ? 'currentColor' : 'none'} />
            <span>{inWatchlist ? t('已自选', 'Saved') : t('自选', 'Star')}</span>
          </button>
          <button
            type="button"
            className="hover-kline-icon-btn"
            onClick={handleOpenFullscreen}
            disabled={isReplaying}
            style={isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
            title={
              isReplaying
                ? t(
                    `历史回溯态（${asOfDate}）下全屏深研（实时盘口/分时）已静默，请退出回溯后查看`,
                    `Fullscreen deep research (live quote/intraday) is muted in replay mode (${asOfDate})`
                  )
                : t('打开全屏深度研股台', 'Open fullscreen chart')
            }
          >
            <Maximize2 size={12} />
            <span>{t('全屏', 'Full')}</span>
          </button>
          <button
            type="button"
            className="hover-kline-icon-btn hover-kline-bot-btn"
            onClick={handleAskSlimeBot}
            title={
              isReplaying && asOfDate
                ? t(
                    `向 SlimeBot 提问该标的（历史截面 ${asOfDate}）`,
                    `Ask SlimeBot about this security (As-Of ${asOfDate})`
                  )
                : t('向 SlimeBot 提问该标的', 'Ask SlimeBot about this security')
            }
          >
            <MessageSquare size={12} />
            <span>{t('问AI', 'Ask')}</span>
          </button>
          <button
            type="button"
            className="hover-kline-close-btn"
            onClick={closeImmediate}
            title={t('关闭 (Esc)', 'Close (Esc)')}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Header Row 2: Timeframe Switcher + MA/BOLL + Replay Cutoff Badge */}
      <div className="hover-kline-toolbar">
        <div className="hover-kline-tf-group">
          {TF_BUTTONS.map((btn) => (
            <button
              key={btn.id}
              type="button"
              className={`hover-kline-tf-btn ${timeframe === btn.id ? 'active' : ''}`}
              onClick={() => setTimeframe(btn.id)}
            >
              {t(btn.zh, btn.en)}
            </button>
          ))}
        </div>

        <div className="hover-kline-meta-group">
          {timeframe !== 'intraday' && (
            <button
              type="button"
              className="hover-kline-tf-btn"
              onClick={() => setMainMode((m) => (m === 'MA' ? 'BOLL' : 'MA'))}
              title={t('切换主图均线/布林指标', 'Toggle MA / BOLL')}
            >
              {mainMode}
            </button>
          )}
          {isReplaying && asOfDate && (
            <span className="hover-kline-cutoff-badge mono">
              ◷ {t(`截至 ${asOfDate}`, `As-Of ${asOfDate}`)}
            </span>
          )}
          {loading && <Loader2 size={12} className="spin" style={{ color: 'var(--navy)' }} />}
        </div>
      </div>

      {/* Chart Canvas Area */}
      <div className="hover-kline-canvas-wrap">
        <div ref={chartHostRef} className="hover-kline-canvas" />

        {intradayMutedInReplay && (
          <div className="hover-kline-overlay-msg">
            <span>
              {t(
                `历史回溯态 (${asOfDate}) 下分时实时图已静默`,
                `Intraday feed muted in replay mode (${asOfDate})`
              )}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => setTimeframe('day')}
            >
              {t('切至日K截面', 'Switch to Daily')}
            </button>
          </div>
        )}

        {!intradayMutedInReplay && (loading || (!matchedEntry && !error)) && (
          <div
            className="hover-kline-overlay-msg"
            style={
              !isReplaying && barsRef.current.length > 0
                ? {
                    background: 'color-mix(in srgb, var(--bg-elev) 42%, transparent)',
                    backdropFilter: 'blur(1px)',
                  }
                : undefined
            }
          >
            <Loader2 size={16} className="spin" style={{ color: 'var(--navy)' }} />
            <span>{t('加载K线中…', 'Loading chart…')}</span>
          </div>
        )}

        {!intradayMutedInReplay && !loading && error && chartBars.length === 0 && (
          <div className="hover-kline-overlay-msg">
            <span>{error}</span>
          </div>
        )}

        {!intradayMutedInReplay && !loading && !error && unverifiedReplay && chartBars.length === 0 && (
          <div className="hover-kline-overlay-msg">
            <span>
              {t(
                `历史截面 (${asOfDate || '回溯'}) 行情复权口径未通过校验，已拦截未认证价格展示`,
                `Unverified replay chart data blocked (${asOfDate || 'replay'})`
              )}
            </span>
          </div>
        )}

        {!intradayMutedInReplay && !loading && matchedEntry && !error && !unverifiedReplay && chartBars.length === 0 && (
          <div className="hover-kline-overlay-msg">
            {matchedEntry.coverageLimited ? (
              <>
                <span style={{ textAlign: 'center', padding: '0 12px' }}>
                  {matchedEntry.coverageMessage ||
                    (matchedEntry.earliestAvailableDate
                      ? t(
                          `历史分钟K线回溯超出上游窗口覆盖（最早可用 ${matchedEntry.earliestAvailableDate}${
                            asOfDate ? `，目标截面 ${asOfDate}` : ''
                          }）`,
                          `Historical minute bars unavailable before ${matchedEntry.earliestAvailableDate}`
                        )
                      : t('历史分钟K线回溯超出上游窗口覆盖', 'Historical minute bars exceed upstream coverage'))}
                </span>
                {matchedEntry.earliestAvailableDate &&
                  (!matchedEntry.coverageMessage ||
                    !matchedEntry.coverageMessage.includes(matchedEntry.earliestAvailableDate)) && (
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {t(
                        `最早可用日期：${matchedEntry.earliestAvailableDate}`,
                        `Earliest available: ${matchedEntry.earliestAvailableDate}`
                      )}
                    </span>
                  )}
                {timeframe !== 'day' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    style={{ padding: '2px 8px', fontSize: 11 }}
                    onClick={() => setTimeframe('day')}
                  >
                    {t('切至日K截面', 'Switch to Daily')}
                  </button>
                )}
              </>
            ) : (
              <span>{matchedEntry.coverageMessage || t('暂无K线数据', 'No chart bars available')}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
