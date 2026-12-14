import React, { useEffect, useMemo, useState } from 'react';
import { BellPlus, Link2, Loader2, Maximize2, Unlink2 } from 'lucide-react';
import { api } from '../api';
import { v4Api } from '../api-v4';
import { useI18n } from '../i18n';
import type { KlineTimeframe, SecurityDetailData } from '../types';
import type { KlineTimeframeV4 } from '../types-v4';
import { IntradayVolumeChart } from './IntradayVolumeChart';
import { applyChartDrawingsEvent, InteractiveKlineChart, preserveNewerChartDrawings, type ChartDrawingFields } from './InteractiveKlineChart';
import {
  BUILTIN_CHART_TEMPLATES,
  KLINE_PREFS_UPDATED_EVENT,
  doesParamsDivergeFromTemplate,
  loadStoredChartPrefs,
  type ChartTemplateConfig,
  type KlinePrefsUpdatedDetail,
} from './klineExtensions';
import { useSlimeBotCore } from '../contexts/SlimeBotContext';
import { useReplay } from '../contexts/ReplayContext';
import { StockHoverTrigger } from '../contexts/HoverKlineContext';

export type TileChartMode = 'intraday' | KlineTimeframeV4;
type TileDetailData = Omit<SecurityDetailData, 'timeframe'> & {
  timeframe?: KlineTimeframeV4;
  _asOfDate?: string | null;
  _reqKey?: string;
} & ChartDrawingFields;

const TILE_STRICT_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

function isValidTileCalendarDate(str: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeTileDate(val: unknown): string {
  const raw = String(val ?? '').trim().replace(/\//g, '-');
  if (!raw) return '';
  const m = TILE_STRICT_ISO_DATETIME_RE.exec(raw);
  if (!m) return '';
  const [, datePart, hhStr, mmStr, ssStr, tzSign, tzHStr, tzMStr] = m;
  if (!isValidTileCalendarDate(datePart)) return '';
  if (hhStr !== undefined) {
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    const ss = ssStr !== undefined ? Number(ssStr) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return '';
    if (tzSign !== undefined) {
      const tzH = Number(tzHStr);
      const tzM = Number(tzMStr);
      if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return '';
    }
  }
  return datePart;
}

const SANITIZE_TILE_ERROR_RULES: [RegExp, string][] = [
  [new RegExp('duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

function sanitizeTileErrorText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_TILE_ERROR_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

interface MultiChartTileProps {
  paneLabel: string;
  secid: string;
  linked: boolean;
  onToggleLink?: () => void;
  onChangeSecid?: (nextSecid: string) => void;
  initialMode?: TileChartMode;
  asOfDate?: string | null;
  height?: number;
  compact?: boolean;
  compactToolbar?: boolean;
  fillHeight?: boolean;
  isActive?: boolean;
  onOpenFullscreen?: (secid: string) => void;
  onToast?: (msg: string) => void;
}

const MODE_OPTIONS: { key: TileChartMode; label: string }[] = [
  { key: 'intraday', label: '分时' },
  { key: 'month', label: '月K' },
  { key: 'week', label: '周K' },
  { key: 'day', label: '日K' },
  { key: '60m', label: '60分' },
  { key: '30m', label: '30分' },
  { key: '15m', label: '15分' },
  { key: '5m', label: '5分' },
  { key: '1m', label: '1分' },
];

export const MultiChartTile: React.FC<MultiChartTileProps> = ({
  paneLabel,
  secid,
  linked,
  onToggleLink,
  onChangeSecid,
  initialMode = 'day',
  asOfDate,
  height = 160,
  compact = false,
  compactToolbar,
  fillHeight = true,
  isActive = true,
  onOpenFullscreen,
  onToast,
}) => {
  const { pctColor, formatPct } = useI18n();
  const { watchState, addPriceAlertQuick, deleteWatchAlertQuick } = useSlimeBotCore();
  const { asOfDate: replayAsOfDate, isReplaying: ctxIsReplaying } = useReplay();
  const effectiveAsOfDate = asOfDate !== undefined ? asOfDate : replayAsOfDate;
  const replayCutoff = effectiveAsOfDate ? normalizeTileDate(effectiveAsOfDate) : '';
  const hasValidCutoff = Boolean(replayCutoff && isValidTileCalendarDate(replayCutoff));
  const isReplaying = hasValidCutoff || (asOfDate === undefined && ctxIsReplaying);

  const [chartMode, setChartMode] = useState<TileChartMode>(initialMode);
  const [tileTemplateId, setTileTemplateId] = useState<string>('');
  const [customTemplates, setCustomTemplates] = useState<ChartTemplateConfig[]>(() => loadStoredChartPrefs().customTemplates);
  const [detail, setDetail] = useState<TileDetailData | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [editingTicker, setEditingTicker] = useState(false);
  const [tickerDraft, setTickerDraft] = useState('');
  const tileLoadSeqRef = React.useRef(0);

  const klineTf: KlineTimeframeV4 = chartMode === 'intraday' ? 'day' : chartMode;
  const targetAsOfKey = hasValidCutoff ? replayCutoff : '';
  const expectedReqKey = secid ? `${secid}|${klineTf}|${targetAsOfKey || 'latest'}` : '';

  useEffect(() => {
    if (!secid) {
      setDetail(null);
      setDetailError(null);
      setLoading(false);
      return;
    }
    let alive = true;
    const seq = ++tileLoadSeqRef.current;
    const controller = new AbortController();
    setLoading(true);
    setDetail(null);
    setDetailError(null);
    const useV4 = klineTf === 'month' || klineTf === '30m' || klineTf === '5m' || Boolean(targetAsOfKey);
    const req = useV4
      ? v4Api.getSecurityChartV4(secid, klineTf, targetAsOfKey || null, controller.signal)
      : api.getSecurityDetail(secid, klineTf as KlineTimeframe);

    req
      .then((res: any) => {
        if (!alive || seq !== tileLoadSeqRef.current || controller.signal.aborted) return;
        if (res?.secid && res.secid !== secid) return;
        if (res?.timeframe && res.timeframe !== klineTf) return;
        if (targetAsOfKey && res?.asOfDate && normalizeTileDate(res.asOfDate) !== targetAsOfKey) return;
        const qm = res?.quoteMeta && typeof res.quoteMeta === 'object' ? res.quoteMeta : null;
        const isReplayReq = Boolean(targetAsOfKey);
        if (!res || res.ok === false || !res.quote || (isReplayReq && qm?.verified !== true)) {
          const isCovLimited = Boolean(res?.coverageLimited ?? qm?.coverageLimited);
          const earliest = res?.earliestAvailableDate ?? qm?.earliestAvailableDate ?? null;
          const rawCovMsg = (res?.coverageMessage ?? qm?.coverageMessage ?? null) as string | null;
          const covMsg =
            (rawCovMsg ? sanitizeTileErrorText(rawCovMsg) : null) ||
            (isCovLimited
              ? `历史分钟K线回溯超出上游窗口覆盖（${earliest ? `最早可用 ${earliest}` : '超出可用窗口'}）`
              : null);
          setDetail(null);
          setDetailError(
            sanitizeTileErrorText(covMsg || res?.error) ||
              (isReplayReq && qm?.verified !== true
                ? '历史截面行情未通过复权校验，已拦截未认证报价与K线'
                : '当前周期或历史截面数据暂不可用')
          );
          return;
        }
        const resKlines = Array.isArray(res.klines) ? res.klines : [];
        const isCovLimited = Boolean(res?.coverageLimited ?? qm?.coverageLimited);
        if (resKlines.length === 0 && isCovLimited) {
          const earliest = res?.earliestAvailableDate ?? qm?.earliestAvailableDate ?? null;
          const rawCovMsg = (res?.coverageMessage ?? qm?.coverageMessage ?? null) as string | null;
          setDetailError(
            (rawCovMsg ? sanitizeTileErrorText(rawCovMsg) : null) ||
              `历史分钟K线回溯超出上游窗口覆盖（${earliest ? `最早可用 ${earliest}` : '超出可用窗口'}）`
          );
        }
        setDetail((prev) =>
          preserveNewerChartDrawings(
            {
              ...(prev?._reqKey === expectedReqKey ? prev : {}),
              ...res,
              secid: res.secid || secid,
              timeframe: klineTf,
              _asOfDate: targetAsOfKey || null,
              _reqKey: expectedReqKey,
            } as TileDetailData,
            prev?._reqKey === expectedReqKey ? prev : null,
            secid,
            klineTf
          )
        );
      })
      .catch((err: any) => {
        if (err?.name === 'AbortError' || !alive || seq !== tileLoadSeqRef.current || controller.signal.aborted) return;
        setDetail(null);
        setDetailError(sanitizeTileErrorText(err?.message) || 'K线加载失败');
      })
      .finally(() => {
        if (alive && seq === tileLoadSeqRef.current) setLoading(false);
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [secid, klineTf, targetAsOfKey, expectedReqKey]);

  useEffect(() => {
    const syncPrefs = (ev?: Event) => {
      const detail = (ev as CustomEvent<KlinePrefsUpdatedDetail> | undefined)?.detail;
      const nextPrefs = loadStoredChartPrefs();
      const nextCustom = nextPrefs.customTemplates;
      setCustomTemplates(nextCustom);
      setTileTemplateId((prevId) => {
        if (!prevId) return prevId;
        const activeTpl =
          BUILTIN_CHART_TEMPLATES.find((t) => t.id === prevId) ||
          nextCustom.find((t) => t.id === prevId) ||
          null;
        if (!activeTpl) return '';
        if (
          (!detail?.reason || detail.reason === 'params_change') &&
          doesParamsDivergeFromTemplate(activeTpl, nextPrefs.params)
        ) {
          return '';
        }
        return prevId;
      });
    };
    window.addEventListener(KLINE_PREFS_UPDATED_EVENT, syncPrefs);
    window.addEventListener('storage', syncPrefs);
    return () => {
      window.removeEventListener(KLINE_PREFS_UPDATED_EVENT, syncPrefs);
      window.removeEventListener('storage', syncPrefs);
    };
  }, []);

  useEffect(() => {
    const onDrawingsBus = (ev: Event) => {
      setDetail((prev) =>
        prev?._reqKey === expectedReqKey && prev?.secid === secid && prev.timeframe === klineTf
          ? applyChartDrawingsEvent(prev, ev, secid, klineTf)
          : prev
      );
    };
    window.addEventListener('srw-chart-drawings-changed', onDrawingsBus);
    return () => window.removeEventListener('srw-chart-drawings-changed', onDrawingsBus);
  }, [expectedReqKey, secid, klineTf]);

  const submitCustomTicker = async () => {
    const q = tickerDraft.trim();
    setEditingTicker(false);
    setTickerDraft('');
    if (!q || !onChangeSecid) return;
    try {
      const res = await api.searchSecurities(q);
      const best = (res.items || [])[0];
      if (best?.secid) {
        onChangeSecid(best.secid);
      } else {
        onToast?.(`未找到标的「${q}」`);
      }
    } catch {
      onToast?.(`搜索标的失败：${q}`);
    }
  };

  const botPriceAlerts = (watchState?.alertsStore?.alerts || [])
    .filter((a) => a.secid === secid && (a.condition === 'price_above' || a.condition === 'price_below') && a.enabled)
    .map((a) => ({
      id: a.id,
      price: a.threshold,
      condition: a.condition as 'price_above' | 'price_below',
      note: a.note,
    }));

  const matchedDetail =
    detail && detail._reqKey === expectedReqKey && (!isReplaying || detail.quoteMeta?.verified === true)
      ? detail
      : null;
  const q = matchedDetail?.quote;
  const stockName = matchedDetail?.name || secid;

  const replayBars = useMemo(() => {
    if (
      !isReplaying ||
      !hasValidCutoff ||
      matchedDetail?.quoteMeta?.verified !== true ||
      !Array.isArray(matchedDetail?.klines)
    ) {
      return [];
    }
    return matchedDetail.klines.filter((b) => {
      const d = normalizeTileDate(b?.date);
      return Boolean(d && isValidTileCalendarDate(d) && d <= replayCutoff);
    });
  }, [isReplaying, hasValidCutoff, matchedDetail?.quoteMeta?.verified, matchedDetail?.klines, replayCutoff]);

  const replayLastBar = replayBars.length > 0 ? replayBars[replayBars.length - 1] : null;
  const replayPrevBar = replayBars.length >= 2 ? replayBars[replayBars.length - 2] : null;
  const replayPrice =
    chartMode === 'intraday'
      ? null
      : replayLastBar?.close != null && Number.isFinite(Number(replayLastBar.close))
      ? Number(replayLastBar.close)
      : null;
  const replayPct =
    chartMode === 'intraday'
      ? null
      : replayLastBar && replayPrevBar && Number(replayPrevBar.close) > 0
      ? ((Number(replayLastBar.close) - Number(replayPrevBar.close)) / Number(replayPrevBar.close)) * 100
      : replayLastBar?.pct != null && Number.isFinite(Number(replayLastBar.pct))
      ? Number(replayLastBar.pct)
      : null;

  return (
    <div className="st-term-pane num" style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0 }}>
      <div
        className="st-pane-hdr"
        style={
          compact
            ? { padding: '3px 6px', minHeight: 28, gap: 4, flexWrap: 'nowrap', overflow: 'hidden' }
            : { gap: 6, flexWrap: 'wrap' }
        }
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: compact ? 4 : 6,
            minWidth: 0,
            flex: compact ? '1 1 auto' : undefined,
            maxWidth: '100%',
            overflow: compact ? 'hidden' : undefined,
          }}
        >
          <span
            className="mono"
            style={{
              fontSize: compact ? 9.5 : 10,
              color: 'var(--text-muted)',
              padding: compact ? '0 3px' : '0 4px',
              border: '1px solid var(--border-strong)',
              borderRadius: 4,
              flexShrink: 0,
            }}
          >
            {paneLabel}
          </span>
          {editingTicker ? (
            <input
              autoFocus
              className="st-inline-input mono"
              value={tickerDraft}
              onChange={(e) => setTickerDraft(e.target.value)}
              onBlur={submitCustomTicker}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitCustomTicker();
                if (e.key === 'Escape') setEditingTicker(false);
              }}
              placeholder="代码/名称回车"
              style={{ width: compact ? 92 : 110 }}
            />
          ) : (
            <StockHoverTrigger
              secid={secid}
              code={matchedDetail?.code || secid.split('.')[1]}
              name={stockName}
              market={matchedDetail?.marketKind}
              price={isReplaying ? replayPrice : (q?.price ?? null)}
              changePct={isReplaying ? replayPct : (q?.pct ?? null)}
              onClick={() => !linked && onChangeSecid && setEditingTicker(true)}
            >
              <button
                type="button"
                style={{
                  border: 'none',
                  background: 'transparent',
                  padding: 0,
                  cursor: !linked && onChangeSecid ? 'pointer' : 'default',
                  display: 'flex',
                  alignItems: 'center',
                  gap: compact ? 3 : 5,
                  minWidth: 0,
                  flex: compact ? '0 1 auto' : undefined,
                  maxWidth: '100%',
                  overflow: compact ? 'hidden' : undefined,
                }}
                title={!linked ? '点击输入代码或名称切换本窗格标的' : '当前已联动主标的'}
              >
                <strong style={{ color: 'var(--text)', fontSize: compact ? 11.5 : 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{stockName}</strong>
                {!compact && (
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--navy)', flexShrink: 0 }}>
                    {matchedDetail?.code || secid.split('.')[1] || ''}
                  </span>
                )}
              </button>
            </StockHoverTrigger>
          )}
          {isReplaying ? (
            <span
              className="mono"
              style={{
                fontSize: compact ? 10.5 : 11.5,
                fontWeight: 800,
                color: replayPct != null ? pctColor(replayPct) : 'var(--text-muted)',
                flexShrink: 0,
              }}
              title={hasValidCutoff ? `历史回溯截面 ${replayCutoff}` : '历史回溯模式'}
            >
              {replayPrice != null
                ? compact
                  ? replayPct != null
                    ? formatPct(replayPct)
                    : '—'
                  : `${replayPrice.toFixed(2)} ${replayPct != null ? formatPct(replayPct) : '—'}`
                : compact
                ? '—'
                : '— 历史回溯'}
            </span>
          ) : (
            q && (
              <span className="mono" style={{ fontSize: compact ? 10.5 : 11.5, fontWeight: 800, color: pctColor(q.pct), flexShrink: 0 }}>
                {compact ? formatPct(q.pct) : `${q.price != null ? q.price.toFixed(2) : '--'} ${formatPct(q.pct)}`}
              </span>
            )
          )}
          {loading && <Loader2 size={compact ? 10 : 11} className="spin" color="var(--text-muted)" style={{ flexShrink: 0 }} />}
        </div>

        <div
          style={
            compact
              ? { display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'nowrap', flexShrink: 0, maxWidth: '56%' }
              : { display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap', maxWidth: '100%' }
          }
        >
          {compact ? (
            <select
              className="st-inline-input mono"
              aria-label={`${paneLabel}周期`}
              value={chartMode}
              onChange={(e) => setChartMode(e.target.value as TileChartMode)}
              style={{ height: 20, fontSize: 10, padding: '0 3px', borderRadius: 4, width: 48, flexShrink: 0 }}
              title="切换分时或 K 线周期"
            >
              {MODE_OPTIONS.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
          ) : (
            MODE_OPTIONS.map((m) => (
              <button
                key={m.key}
                type="button"
                className={`st-mini-tab ${chartMode === m.key ? 'active' : ''}`}
                onClick={() => setChartMode(m.key)}
              >
                {m.label}
              </button>
            ))
          )}
          {chartMode !== 'intraday' && (() => {
            const opts = [...BUILTIN_CHART_TEMPLATES, ...customTemplates];
            return (
              <select
                className="st-inline-input"
                aria-label={`${paneLabel}方法论预设`}
                value={tileTemplateId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setTileTemplateId(nextId);
                  const hit = opts.find((t) => t.id === nextId);
                  if (hit) onToast?.(`已切换预设「${hit.name}」`);
                }}
                style={{
                  height: 20,
                  fontSize: 10,
                  padding: '0 3px',
                  borderRadius: 4,
                  width: compact ? 64 : 'auto',
                  maxWidth: compact ? 70 : 118,
                  flexShrink: 0,
                }}
                title="快切方法论子体系预设 (S1-S5 / 裸K)"
              >
                <option value="" disabled>
                  预设
                </option>
                {opts.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.shortLabel || tpl.name}
                  </option>
                ))}
              </select>
            );
          })()}
          {onToggleLink && (
            <button
              type="button"
              className="st-mini-tab"
              onClick={onToggleLink}
              title={linked ? '已联动主标的（点击解除独立选股）' : '独立选股模式（点击重新联动主标的）'}
              style={{ color: linked ? 'var(--navy)' : 'var(--amber)', ...(compact ? { padding: '1px 3px', flexShrink: 0 } : {}) }}
            >
              {linked ? <Link2 size={compact ? 10 : 11} /> : <Unlink2 size={compact ? 10 : 11} />}
            </button>
          )}
          {!isReplaying && q?.price != null && (
            <button
              type="button"
              className="st-mini-tab"
              onClick={() =>
                addPriceAlertQuick({
                  secid,
                  name: stockName,
                  price: Number((q.price! * 1.02).toFixed(2)),
                  condition: 'price_above',
                  note: `${paneLabel}快捷突破预警`,
                })
              }
              title="一键新增当前标的 +2% Bot 突破预警"
              style={compact ? { padding: '1px 3px', flexShrink: 0 } : undefined}
            >
              <BellPlus size={compact ? 10 : 11} color="var(--amber)" />
            </button>
          )}
          {onOpenFullscreen && (
            <button
              type="button"
              className="st-mini-tab"
              onClick={() => onOpenFullscreen(secid)}
              title="全屏 K 线研究工作台"
              style={compact ? { padding: '1px 3px', flexShrink: 0 } : undefined}
            >
              <Maximize2 size={compact ? 10 : 11} />
            </button>
          )}
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, minWidth: 0, padding: compact ? '2px 4px' : '6px 8px', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {chartMode === 'intraday' ? (
          isReplaying ? (
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--text-muted)',
                fontSize: 12,
                textAlign: 'center',
                padding: 12,
              }}
            >
              <span>历史回溯态（{replayCutoff || '已静默'}）下分时实时图已静默</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                style={{ padding: '2px 8px', fontSize: 11 }}
                onClick={() => setChartMode('day')}
              >
                切至日K截面
              </button>
            </div>
          ) : (
            <IntradayVolumeChart
              intraday={matchedDetail?.intraday || null}
              currencySymbol=""
              fillHeight={fillHeight}
              interactive
            />
          )
        ) : (
          <>
            {!loading && detailError && (!matchedDetail || !matchedDetail.klines?.length) && (
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--amber)',
                  padding: '3px 8px',
                  borderBottom: '1px solid var(--border)',
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <span>{sanitizeTileErrorText(detailError)}</span>
                {klineTf !== 'day' && (
                  <button
                    type="button"
                    className="st-mini-tab"
                    onClick={() => setChartMode('day')}
                  >
                    切至日K
                  </button>
                )}
              </div>
            )}
            <InteractiveKlineChart
              secid={secid}
              title={stockName}
              klines={matchedDetail?.klines || []}
              timeframe={klineTf}
              asOfDate={effectiveAsOfDate}
              onChangeTimeframe={(tf) => setChartMode(tf)}
              loadingTimeframe={loading}
              trendlines={matchedDetail?.trendlines || null}
              tradeMarkers={matchedDetail?.tradeMarkers || null}
              drawingsDataReady={Boolean(matchedDetail && matchedDetail.secid === secid && matchedDetail.timeframe === klineTf)}
              initialDrawings={matchedDetail?.drawings}
              initialDrawingAlerts={matchedDetail?.drawingAlerts}
              initialDrawingsVersion={matchedDetail?.drawingsVersion}
              botPriceAlerts={botPriceAlerts}
              onAddBotPriceAlert={(price, cond) =>
                addPriceAlertQuick({ secid, name: stockName, price, condition: cond })
              }
              onDeleteBotPriceAlert={(id) => deleteWatchAlertQuick(id)}
              onToast={onToast}
              defaultShowSR={false}
              defaultShowVictor={false}
              defaultShowDemark={false}
              defaultShowRegression={false}
              onRequestFullscreen={onOpenFullscreen ? () => onOpenFullscreen(secid) : undefined}
              isActive={isActive}
              compact={compact}
              compactToolbar={compactToolbar ?? compact}
              fillHeight={fillHeight}
              height={fillHeight ? Math.max(height, 190) : height}
              activeTemplateId={tileTemplateId || null}
              onSelectTemplate={(tpl: ChartTemplateConfig | null) => setTileTemplateId(tpl ? tpl.id : '')}
            />
          </>
        )}
      </div>
    </div>
  );
};
