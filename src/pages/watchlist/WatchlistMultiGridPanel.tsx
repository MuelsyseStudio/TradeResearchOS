import React from 'react';
import {
  BarChart3,
  Clock,
  Crosshair,
  History,
  Loader2,
  Maximize2,
  PanelRightClose,
  PanelRightOpen,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  formatLocalCoverageCell,
  formatQuoteProvenanceCell,
} from '../../components/CustomizableQuoteTable';
import { InteractiveKlineChart } from '../../components/InteractiveKlineChart';
import { IntradayVolumeChart } from '../../components/IntradayVolumeChart';
import { StockHoverTrigger } from '../../contexts/HoverKlineContext';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type { EntityRef, JudgmentEntry, WatchlistQuoteItem } from '../../types';
import type { KlineTimeframeV4 } from '../../types-v4';
import type { LocalCoverageItem, WatchlistQuoteItemPhase2 } from '../../types/phase2-watchlist';
import {
  currencyPrefix,
  deriveReplayMetricsFromDetail,
  formatAmount,
  formatMarketCap,
  formatPct,
  formatPrice,
  formatVolume,
  MarketBadge,
  sanitizeWatchlistText,
  type CompanySnapState,
  type SecurityDetailV4Data,
} from './watchlistHelpers';

/* ============================================================================
   1. TradingView Split View (Interactive Main Chart + Compact Right Watchlist Rail)
   ============================================================================ */
export interface WatchlistTvSplitViewProps {
  filteredItems: WatchlistQuoteItem[];
  tvSelectedSecid: string;
  onSelectTvSecid: (secid: string) => void;
  tvTimeframe: KlineTimeframeV4;
  onChangeTvTimeframe: (tf: KlineTimeframeV4) => void;
  tvDetail: SecurityDetailV4Data | null;
  expectedTvKey: string;
  tvLoading: boolean;
  tvError: string | null;
  tvChartPane: 'kline' | 'intraday' | 'both';
  onChangeTvChartPane: (pane: 'kline' | 'intraday' | 'both') => void;
  tvRailCollapsed: boolean;
  onToggleTvRailCollapsed: () => void;
  getEffectiveLocalCoverage: (secid: string) => LocalCoverageItem | null;
  loadingCoverage: boolean;
  isReplaying: boolean;
  asOfDate: string | null;
  isActive: boolean;
  onOpenFullscreenStock?: (secid: string) => void;
  onQuickAnalyzeStock: (label: string) => void;
  onToast: (msg: string) => void;
}

export const WatchlistTvSplitView: React.FC<WatchlistTvSplitViewProps> = ({
  filteredItems,
  tvSelectedSecid,
  onSelectTvSecid,
  tvTimeframe,
  onChangeTvTimeframe,
  tvDetail,
  expectedTvKey,
  tvLoading,
  tvError,
  tvChartPane,
  onChangeTvChartPane,
  tvRailCollapsed,
  onToggleTvRailCollapsed,
  getEffectiveLocalCoverage,
  loadingCoverage,
  isReplaying,
  asOfDate,
  isActive,
  onOpenFullscreenStock,
  onQuickAnalyzeStock,
  onToast,
}) => {
  const { t, lang, pctColor } = useI18n();

  const activeItem = filteredItems.find((x) => x.secid === tvSelectedSecid) || filteredItems[0];
  const activeSecid = activeItem?.secid || '';
  const matchedTvDetail =
    tvDetail && tvDetail._reqKey === expectedTvKey && (!isReplaying || tvDetail.quoteMeta?.verified === true)
      ? tvDetail
      : null;
  const tvReplayMetrics = isReplaying ? deriveReplayMetricsFromDetail(matchedTvDetail, asOfDate) : null;
  const activeQuote = matchedTvDetail ? matchedTvDetail.quote : activeItem;
  const resolvedPrice = isReplaying ? (tvReplayMetrics?.price ?? null) : (activeQuote?.price ?? activeItem?.price);
  const resolvedPct = isReplaying ? (tvReplayMetrics?.pct ?? null) : (activeQuote?.pct ?? activeItem?.pct);

  return (
    <div className={`wl-tv-split${tvRailCollapsed ? ' wl-tv-collapsed' : ''}`}>
      {/* 左侧联动主图区 */}
      <div className="cockpit-sheet wl-tv-primary">
        <div
          className="cockpit-sheet-head"
          style={{
            padding: '7px 12px',
            background: 'var(--bg-elev)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 9, flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' }}>
            {activeItem && <MarketBadge kind={activeItem.marketKind} />}
            <strong style={{ fontSize: 15, color: 'var(--text)' }}>{activeItem?.name || '--'}</strong>
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {activeItem?.secuCode || activeSecid}
            </span>
            <span
              className="mono num"
              style={{
                fontSize: 18,
                fontWeight: 700,
                color: resolvedPrice != null ? pctColor(resolvedPct) : 'var(--text-muted)',
              }}
            >
              {resolvedPrice != null ? formatPrice(resolvedPrice, activeItem?.currency || 'CNY') : '—'}
            </span>
            <span
              className="mono num"
              style={{
                fontSize: 13,
                fontWeight: 700,
                color: resolvedPct != null ? pctColor(resolvedPct) : 'var(--text-muted)',
              }}
            >
              {resolvedPct != null ? formatPct(resolvedPct) : '—'}
            </span>
            {!isReplaying &&
              (() => {
                const extQ = matchedTvDetail?.quote?.extendedQuote || activeItem?.extendedQuote;
                if (!extQ || extQ.price == null) return null;
                return (
                  <span
                    className="mono num"
                    style={{
                      fontSize: 11.5,
                      padding: '1px 6px',
                      border: '1px solid var(--border-strong)',
                      color: pctColor(extQ.pct),
                      fontWeight: 700,
                    }}
                    title={t(
                      `补充行情 · ${extQ.marketStatus || ''} ${extQ.time || ''}`,
                      `Extended Quote · ${extQ.marketStatus || ''} ${extQ.time || ''}`
                    )}
                  >
                    {extQ.label || t('盘前/盘后', 'Pre/After')} {formatPrice(extQ.price, activeItem?.currency || 'USD')}{' '}
                    {formatPct(extQ.pct)}
                  </span>
                );
              })()}
            {activeItem && (
              <>
                <span className="cockpit-meta-sep" />
                {isReplaying ? (
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                    ◷ {t('历史截面', 'As-Of')} {tvReplayMetrics?.barDate || asOfDate}
                    {tvReplayMetrics?.turnoverPct != null ? t(` · 换 ${tvReplayMetrics.turnoverPct}%`, ` · Turn ${tvReplayMetrics.turnoverPct}%`) : ''}{' '}
                    · {t('实时盘口已静默', 'Live Muted')}
                  </span>
                ) : (
                  <>
                    {formatQuoteProvenanceCell(
                      matchedTvDetail?.quoteProvenance || (activeItem as WatchlistQuoteItemPhase2)?.quoteProvenance,
                      { compact: true, showSource: true }
                    )}
                    {formatLocalCoverageCell(getEffectiveLocalCoverage(activeItem.secid), {
                      compact: true,
                      loading: loadingCoverage,
                    })}
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {t('额', 'Amt')} {formatAmount(activeItem, lang)} · {t('换', 'Turn')}{' '}
                      {activeItem.turnoverPct != null ? `${activeItem.turnoverPct}%` : '--'} · {t('量比', 'VR')}{' '}
                      {activeItem.volumeRatio != null ? activeItem.volumeRatio.toFixed(2) : '--'}
                    </span>
                  </>
                )}
              </>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {!isReplaying ? (
              <div className="seg-tabs" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
                {(
                  [
                    ['kline', t('K线', 'K-Line')],
                    ['intraday', t('分时', 'Intraday')],
                    ['both', t('双联', 'Dual')],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`seg-tab ${tvChartPane === k ? 'active' : ''}`}
                    style={{ padding: '3px 8px', fontSize: 11.5 }}
                    onClick={() => onChangeTvChartPane(k)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            ) : (
              <span className="mono" style={{ fontSize: 11, color: 'var(--amber)' }}>
                {t(`仅历史 K 线（≤ ${asOfDate}）`, `Historical K-Line Only (≤ ${asOfDate})`)}
              </span>
            )}
            <div className="cockpit-action-group">
              {onOpenFullscreenStock && activeSecid && (
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  onClick={() => onOpenFullscreenStock(activeSecid)}
                >
                  <Maximize2 size={12} /> {t('全屏', 'Fullscreen')}
                </button>
              )}
              {activeItem && (
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--navy)' }}
                  onClick={() => onQuickAnalyzeStock(`${activeItem.name}（${activeItem.secuCode}）`)}
                >
                  <Sparkles size={12} /> {t('AI研判', 'AI Analysis')}
                </button>
              )}
            </div>
            <button
              type="button"
              className="cockpit-util-btn"
              style={{ padding: '4px 6px' }}
              onClick={onToggleTvRailCollapsed}
              title={
                tvRailCollapsed
                  ? t('展开右侧自选列表', 'Expand Watchlist Rail')
                  : t('折叠右侧自选列表最大化图表', 'Collapse Watchlist Rail to Maximize Chart')
              }
            >
              {tvRailCollapsed ? <PanelRightOpen size={14} /> : <PanelRightClose size={14} />}
            </button>
          </div>
        </div>

        <div style={{ flex: 1, minHeight: 0, minWidth: 0, padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {tvLoading && !matchedTvDetail ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', gap: 8 }}>
              <Loader2 size={16} className="spin" />{' '}
              {t(`正在加载 ${activeItem?.name} 多周期 K 线与分时...`, `Loading multi-timeframe K-line & intraday for ${activeItem?.name}...`)}
            </div>
          ) : (
            <>
              {!tvLoading && tvError && (
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--amber)',
                    padding: '5px 10px',
                    border: '1px solid var(--border-strong)',
                    borderRadius: 6,
                    background: 'var(--bg-soft)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <span>{sanitizeWatchlistText(tvError)}</span>
                  {tvTimeframe !== 'day' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      onClick={() => onChangeTvTimeframe('day')}
                    >
                      {t('切回日K', 'Back to Daily')}
                    </button>
                  )}
                </div>
              )}
              {(tvChartPane === 'intraday' || tvChartPane === 'both') &&
                (isReplaying ? (
                  <ReplayMuteNotice
                    moduleName={t('盘中分时走势', 'Intraday Curve')}
                    supportLevel="live_only_muted"
                    reason={t(
                      `历史回溯态（${asOfDate}）下分时实时图已静默，请在 K 线视图查看历史走势。`,
                      `Live intraday curve muted during replay (${asOfDate}); switch to K-Line view for historical bars.`
                    )}
                  />
                ) : (
                  <div style={{ flex: tvChartPane === 'both' ? '0 0 36%' : 1, minHeight: 110, minWidth: 0, width: '100%', display: 'flex' }}>
                    <IntradayVolumeChart
                      intraday={matchedTvDetail?.intraday ?? activeItem?.intraday ?? null}
                      preClose={activeQuote?.preClose}
                      pct={activeQuote?.pct}
                      interactive
                      fillHeight
                      currencySymbol={currencyPrefix(activeItem?.currency || 'CNY')}
                    />
                  </div>
                ))}
              {(tvChartPane === 'kline' || tvChartPane === 'both') && (
                <div style={{ flex: 1, minHeight: 185, minWidth: 0, width: '100%', display: 'flex', flexDirection: 'column' }}>
                  <InteractiveKlineChart
                    secid={activeSecid}
                    title={activeItem?.name}
                    klines={matchedTvDetail?.klines || []}
                    timeframe={tvTimeframe}
                    asOfDate={asOfDate}
                    onChangeTimeframe={onChangeTvTimeframe}
                    loadingTimeframe={tvLoading}
                    currencySymbol={currencyPrefix(activeItem?.currency || 'CNY')}
                    trendlines={matchedTvDetail?.trendlines || null}
                    tradeMarkers={matchedTvDetail?.tradeMarkers || null}
                    drawingsDataReady={Boolean(matchedTvDetail && matchedTvDetail.secid === activeSecid && matchedTvDetail.timeframe === tvTimeframe)}
                    initialDrawings={matchedTvDetail?.drawings}
                    initialDrawingAlerts={matchedTvDetail?.drawingAlerts}
                    initialDrawingsVersion={matchedTvDetail?.drawingsVersion}
                    defaultShowSR={false}
                    defaultShowVictor
                    defaultShowDemark={false}
                    defaultShowRegression
                    onRequestFullscreen={onOpenFullscreenStock && activeSecid ? () => onOpenFullscreenStock(activeSecid) : undefined}
                    fillHeight
                    isActive={isActive}
                    onToast={onToast}
                  />
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 右侧紧凑自选列 */}
      {!tvRailCollapsed && (
        <div className="panel wl-tv-rail">
          <div
            style={{
              padding: '8px 10px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--bg-sidebar)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 12,
              fontWeight: 700,
            }}
          >
            <span>
              {t('自选股列表', 'Watchlist')} ({filteredItems.length})
            </span>
            <span style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--text-muted)' }}>
              {t('↑↓ 键切股', '↑↓ Navigate')}
            </span>
          </div>
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {filteredItems.map((item) => {
              const selected = item.secid === activeSecid;
              return (
                <div
                  key={item.secid}
                  onClick={() => onSelectTvSecid(item.secid)}
                  className={`st-dense-row${selected ? ' active' : ''}`}
                  style={{
                    gridTemplateColumns: 'minmax(0, 1fr) 70px 68px',
                    gap: 4,
                    padding: '7px 10px',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <StockHoverTrigger
                      secid={item.secid}
                      code={item.code}
                      name={item.name}
                      market={item.marketKind}
                      price={isReplaying ? null : item.price}
                      changePct={isReplaying ? null : item.pct}
                    >
                      <div style={{ fontWeight: 700, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text)' }}>
                        {item.name}
                      </div>
                    </StockHoverTrigger>
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                      {item.code} · {item.group}
                      {!isReplaying && item.extendedQuote?.price != null && (
                        <span style={{ marginLeft: 5, color: pctColor(item.extendedQuote.pct), fontWeight: 700 }}>
                          {item.extendedQuote.label || t('盘后', 'Ext')} {formatPct(item.extendedQuote.pct)}
                        </span>
                      )}
                    </div>
                    {!isReplaying ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 2, flexWrap: 'wrap' }}>
                        {formatQuoteProvenanceCell((item as WatchlistQuoteItemPhase2).quoteProvenance, { compact: true })}
                        {formatLocalCoverageCell(getEffectiveLocalCoverage(item.secid), {
                          compact: true,
                          loading: loadingCoverage,
                        })}
                      </div>
                    ) : (
                      <div className="mono" style={{ fontSize: 10, color: 'var(--amber)', marginTop: 1 }}>
                        ≤ {asOfDate} {t('历史 K 线', 'Hist K-Line')}
                      </div>
                    )}
                  </div>
                  <div
                    className="mono num"
                    style={{
                      textAlign: 'right',
                      fontWeight: 700,
                      fontSize: 12.5,
                      color: isReplaying ? 'var(--text-muted)' : pctColor(item.pct),
                    }}
                    title={isReplaying ? t(`历史回溯态（${asOfDate}）下列表实时报价已静默`, `Live price muted during replay`) : undefined}
                  >
                    {isReplaying ? '—' : formatPrice(item.price, item.currency)}
                  </div>
                  <div
                    className="mono num"
                    style={{
                      textAlign: 'right',
                      fontWeight: 800,
                      fontSize: 12,
                      color: isReplaying ? 'var(--text-muted)' : pctColor(item.pct),
                    }}
                    title={isReplaying ? t(`历史回溯态（${asOfDate}）下列表实时涨跌幅已静默`, `Live chg % muted during replay`) : undefined}
                  >
                    {isReplaying ? t('历史静默', 'Muted') : formatPct(item.pct)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

/* ============================================================================
   2. Multi-Chart Intraday Cards Grid View
   ============================================================================ */
export interface WatchlistCardsGridViewProps {
  filteredItems: WatchlistQuoteItem[];
  findLinkedJudgments: (item: WatchlistQuoteItem) => JudgmentEntry[];
  strategySignalMap: Record<string, any>;
  companySnapMap: Record<string, CompanySnapState>;
  getEffectiveLocalCoverage: (secid: string) => LocalCoverageItem | null;
  loadingCoverage: boolean;
  savingList: boolean;
  isReplaying: boolean;
  asOfDate: string | null;
  onOpenDetailModal: (secid: string) => void;
  onLoadCompanySnap: (item: WatchlistQuoteItem) => void;
  onRemoveSecurity: (item: WatchlistQuoteItem) => void;
  onPreviewEntity: (ref: EntityRef) => void;
  onQuickAnalyzeStock: (label: string) => void;
  onOpenTechnical?: (secid: string) => void;
  onOpenFullscreenStock?: (secid: string) => void;
  onToast: (msg: string) => void;
}

export const WatchlistCardsGridView: React.FC<WatchlistCardsGridViewProps> = ({
  filteredItems,
  findLinkedJudgments,
  strategySignalMap,
  companySnapMap,
  getEffectiveLocalCoverage,
  loadingCoverage,
  savingList,
  isReplaying,
  asOfDate,
  onOpenDetailModal,
  onLoadCompanySnap,
  onRemoveSecurity,
  onPreviewEntity,
  onQuickAnalyzeStock,
  onOpenTechnical,
  onOpenFullscreenStock,
  onToast,
}) => {
  const { t, lang, pctColor, upColor, downColor } = useI18n();

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 335px), 1fr))',
        gap: 12,
      }}
    >
      {filteredItems.map((item) => {
        const linkedJudgments = findLinkedJudgments(item);
        const latestJudge = linkedJudgments[linkedJudgments.length - 1];
        const isUp = !isReplaying && (item.pct ?? 0) >= 0;
        const cardMuteTitle = t(
          `历史回溯态已静默当日盘口（截面日 ${asOfDate || ''}）`,
          `Live quote muted during replay (As-Of ${asOfDate || ''})`
        );

        return (
          <div
            key={item.secid}
            className="cockpit-sheet"
            style={{
              padding: '12px 14px',
              display: 'flex',
              flexDirection: 'column',
              gap: 9,
            }}
          >
            {/* 卡片头部：市场 + 名称 + 代码 + 历史研判直达 */}
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 6 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <MarketBadge kind={item.marketKind} />
                  <StockHoverTrigger
                    secid={item.secid}
                    code={item.code}
                    name={item.name}
                    market={item.marketKind}
                    price={isReplaying ? null : item.price}
                    changePct={isReplaying ? null : item.pct}
                  >
                    <strong style={{ fontSize: 14.5, color: 'var(--text)' }}>{item.name}</strong>
                  </StockHoverTrigger>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {item.secuCode}
                  </span>
                  {!isReplaying &&
                    strategySignalMap[item.secid]?.latestSignal &&
                    (() => {
                      const sig = strategySignalMap[item.secid].latestSignal;
                      const isB = sig.side === 'BUY';
                      return (
                        <span
                          className={`cockpit-status mono ${isB ? 'cockpit-status-violet' : 'cockpit-status-navy'}`}
                          style={{ fontSize: 10.5, fontWeight: 700 }}
                          title={`${sig.strategyName} · ${sig.date} @${sig.price} · ${sig.reason}`}
                        >
                          <span className={`cockpit-dot ${isB ? 'cockpit-dot-violet' : 'cockpit-dot-navy'}`} />
                          {isB ? t('策B', 'BUY') : t('策S', 'SELL')}{' '}
                          {sig.barsAgo === 0 ? t('今日', 'Today') : t(`${sig.barsAgo}日前`, `${sig.barsAgo}d ago`)}
                        </span>
                      );
                    })()}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 3, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span>{item.group}</span>
                  {!isReplaying ? (
                    <>
                      {formatQuoteProvenanceCell((item as WatchlistQuoteItemPhase2).quoteProvenance, { compact: true })}
                      {formatLocalCoverageCell(getEffectiveLocalCoverage(item.secid), {
                        compact: true,
                        loading: loadingCoverage,
                      })}
                    </>
                  ) : (
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--amber)' }}>
                      ◷ {t('历史截面', 'As-Of')} ≤ {asOfDate}
                    </span>
                  )}
                  {latestJudge && (
                    <button
                      type="button"
                      className="ref-chip ref-chip-method"
                      style={{ fontSize: 10.5 }}
                      onClick={() => onPreviewEntity({ kind: 'judgment', id: latestJudge.id })}
                      title={
                        isReplaying
                          ? t(`查看截至 ${asOfDate} 的历史研判（共 ${linkedJudgments.length} 次）`, `View historical judgments up to ${asOfDate} (${linkedJudgments.length})`)
                          : t(`查看台账中该标的的历史研判（共 ${linkedJudgments.length} 次）`, `View ledger judgments (${linkedJudgments.length})`)
                      }
                    >
                      <History size={10} /> {t('台账', 'Ledger')} {latestJudge.recordKey}
                      {latestJudge.score != null ? t(` · ${latestJudge.score}分`, ` · ${latestJudge.score}pt`) : ''}
                    </button>
                  )}
                </div>
              </div>

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={savingList || isReplaying}
                style={{
                  padding: 4,
                  ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
                }}
                onClick={() => {
                  if (!isReplaying) onRemoveSecurity(item);
                }}
                title={
                  isReplaying
                    ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止从自选看板移除`, `Removing symbols disabled during replay`)
                    : t('从自选看板移除', 'Remove from watchlist')
                }
              >
                <Trash2 size={13} color="var(--text-muted)" />
              </button>
            </div>

            {/* 价格 & 涨跌幅 */}
            {!isReplaying && (
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, fontVariantNumeric: 'tabular-nums' }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span
                    className="mono num"
                    style={{
                      fontSize: 22,
                      fontWeight: 700,
                      color: pctColor(item.pct),
                      letterSpacing: '-0.02em',
                    }}
                  >
                    {formatPrice(item.price, item.currency)}
                  </span>
                  <span className="mono num" style={{ fontSize: 12, color: pctColor(item.pct) }}>
                    {item.chg != null ? `${item.chg > 0 ? '+' : ''}${item.chg.toFixed(2)}` : ''}
                  </span>
                </div>

                <span
                  className="mono num"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 13.5,
                    fontWeight: 700,
                    color: pctColor(item.pct),
                  }}
                >
                  <span
                    className="cockpit-dot"
                    style={{ background: item.pct == null ? 'var(--text-muted)' : isUp ? upColor : downColor }}
                  />
                  {item.pct != null && (isUp ? <TrendingUp size={13} /> : <TrendingDown size={13} />)}
                  {formatPct(item.pct)}
                </span>
              </div>
            )}

            {/* 盘前/盘后/夜盘与关注热度 */}
            {!isReplaying && (item.extendedQuote?.price != null || item.xueqiuFollowers != null) && (
              <div
                className="mono num"
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 11,
                  padding: '4px 0',
                  borderTop: '1px dashed var(--border)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {item.extendedQuote?.price != null ? (
                  <span style={{ color: pctColor(item.extendedQuote.pct), fontWeight: 700 }}>
                    {item.extendedQuote.label || t('盘前/盘后', 'Pre/After')} {formatPrice(item.extendedQuote.price, item.currency)}{' '}
                    {formatPct(item.extendedQuote.pct)}
                  </span>
                ) : (
                  <span style={{ color: 'var(--text-muted)' }}>{item.quoteNote || t('补充行情', 'Extended')}</span>
                )}
                {item.xueqiuFollowers != null && (
                  <span style={{ color: 'var(--text-muted)' }}>
                    {t('雪球关注', 'Followers')}{' '}
                    {item.xueqiuFollowers >= 10000
                      ? lang === 'en'
                        ? `${(item.xueqiuFollowers / 1000).toFixed(1)}K`
                        : `${(item.xueqiuFollowers / 10000).toFixed(1)}万`
                      : item.xueqiuFollowers}
                  </span>
                )}
              </div>
            )}

            {/* 分时走势 + VWAP + 成交量 */}
            {isReplaying ? (
              <div
                onClick={() => onOpenDetailModal(item.secid)}
                title={t(`点击查看截断至 ${asOfDate} 的历史 K 线`, `Click to view historical K-lines up to ${asOfDate}`)}
                style={{
                  height: 54,
                  borderRadius: 'var(--radius-xs)',
                  border: '1px dashed var(--border-strong)',
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 11.5,
                  color: 'var(--text-muted)',
                  cursor: 'pointer',
                  gap: 6,
                }}
              >
                <Clock size={12} />
                <span>{t('历史态已静默（点击看截面 K 线）', 'Replay Muted (Click for Snapshot K-Line)')}</span>
              </div>
            ) : (
              <div
                style={{ cursor: 'pointer' }}
                onClick={() => onOpenDetailModal(item.secid)}
                title={t('点击展开高清交互分时图 + 多周期 K 线', 'Click to open interactive intraday + multi-timeframe K-line')}
              >
                <IntradayVolumeChart
                  intraday={item.intraday}
                  preClose={item.preClose}
                  pct={item.pct}
                  height={94}
                  currencySymbol={currencyPrefix(item.currency)}
                />
              </div>
            )}

            {/* 核心盘中量价指标四格 */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                gap: 8,
                padding: '7px 0',
                borderTop: '1px solid var(--border)',
                borderBottom: '1px solid var(--border)',
                fontSize: 11.5,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <div style={{ minWidth: 0 }} title={isReplaying ? cardMuteTitle : undefined}>
                <div style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>{t('成交额', 'Turnover')}</div>
                <div className="mono num" style={{ fontWeight: 700, color: isReplaying ? 'var(--text-muted)' : 'var(--text)' }}>
                  {isReplaying ? '—' : formatAmount(item, lang)}
                </div>
              </div>
              <div style={{ minWidth: 0 }} title={isReplaying ? cardMuteTitle : undefined}>
                <div style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>{t('成交量', 'Volume')}</div>
                <div className="mono num" style={{ fontWeight: 700, color: isReplaying ? 'var(--text-muted)' : 'var(--text)' }}>
                  {isReplaying ? '—' : formatVolume(item, lang)}
                </div>
              </div>
              <div style={{ minWidth: 0 }} title={isReplaying ? cardMuteTitle : undefined}>
                <div style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>{t('换手 / 量比', 'Turn / VR')}</div>
                <div className="mono num" style={{ fontWeight: 700, color: isReplaying ? 'var(--text-muted)' : 'var(--text)' }}>
                  {isReplaying
                    ? '— / —'
                    : `${item.turnoverPct != null ? `${item.turnoverPct}%` : '--'}${
                        item.volumeRatio != null ? ` / ${item.volumeRatio}` : ''
                      }`}
                </div>
              </div>
              <div style={{ minWidth: 0 }} title={isReplaying ? cardMuteTitle : undefined}>
                <div style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>{t('市值 / PE', 'Cap / PE')}</div>
                <div className="mono num" style={{ fontWeight: 700, color: isReplaying ? 'var(--text-muted)' : 'var(--text)' }}>
                  {isReplaying
                    ? '— · —'
                    : `${formatMarketCap(item, lang)}${item.peTtm != null && item.peTtm > 0 ? ` · ${item.peTtm.toFixed(0)}x` : ''}`}
                </div>
              </div>
            </div>

            {/* 按需财务摘要条 */}
            {(item.marketKind === 'CN' || item.marketKind === 'US' || item.marketKind === 'HK') && isReplaying ? (
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', padding: '2px 0' }}>
                {t('最新年报财务摘要已静默（历史回溯态防未来数据泄露）', 'Latest annual financials muted in replay mode')}
              </div>
            ) : (
              (item.marketKind === 'CN' || item.marketKind === 'US' || item.marketKind === 'HK') &&
              companySnapMap[item.secid] && (
                <div
                  className="mono num"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 11,
                    color: 'var(--text-secondary)',
                    padding: '2px 0',
                  }}
                >
                  {companySnapMap[item.secid].loading ? (
                    <span style={{ color: 'var(--text-muted)' }}>{t('正在读取十年财报缓存…', 'Loading annual financials…')}</span>
                  ) : companySnapMap[item.secid].error ? (
                    <span style={{ color: 'var(--text-muted)' }}>{sanitizeWatchlistText(companySnapMap[item.secid].error)}</span>
                  ) : (
                    <span>
                      FY{companySnapMap[item.secid].fiscalYear ?? '--'} · ROE{' '}
                      <b>{companySnapMap[item.secid].roePct != null ? `${companySnapMap[item.secid].roePct!.toFixed(1)}%` : '—'}</b> ·{' '}
                      {t('毛利', 'GM')}{' '}
                      <b>
                        {companySnapMap[item.secid].grossMarginPct != null ? `${companySnapMap[item.secid].grossMarginPct!.toFixed(1)}%` : '—'}
                      </b>{' '}
                      · {t('营收YoY', 'Rev YoY')}{' '}
                      <b>
                        {companySnapMap[item.secid].revYoyPct != null
                          ? `${companySnapMap[item.secid].revYoyPct! >= 0 ? '+' : ''}${companySnapMap[item.secid].revYoyPct!.toFixed(1)}%`
                          : '—'}
                      </b>
                    </span>
                  )}
                  {onOpenFullscreenStock && (
                    <button
                      type="button"
                      className="cockpit-link-btn"
                      style={{ fontSize: 11 }}
                      onClick={() => onOpenFullscreenStock(item.secid)}
                    >
                      {t('十年投研 →', '10Y Research →')}
                    </button>
                  )}
                </div>
              )
            )}

            {/* 日内高低点 + 操作栏 */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div
                style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}
                className="mono"
                title={isReplaying ? cardMuteTitle : undefined}
              >
                {isReplaying
                  ? t('高 — / 低 — · 历史静默', 'H — / L — · Replay Muted')
                  : t(
                      `高 ${item.high != null ? item.high.toFixed(2) : '--'} / 低 ${item.low != null ? item.low.toFixed(2) : '--'}${
                        item.amplitudePct != null ? ` · 振${item.amplitudePct}%` : ''
                      }`,
                      `H ${item.high != null ? item.high.toFixed(2) : '--'} / L ${item.low != null ? item.low.toFixed(2) : '--'}${
                        item.amplitudePct != null ? ` · Amp ${item.amplitudePct}%` : ''
                      }`
                    )}
              </div>

              <div className="cockpit-action-group">
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={{ padding: '4px 8px', fontSize: 11.5 }}
                  onClick={() => onOpenDetailModal(item.secid)}
                >
                  <BarChart3 size={11} /> {t('K线', 'Chart')}
                </button>
                {(item.marketKind === 'CN' || item.marketKind === 'US' || item.marketKind === 'HK') && (
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ padding: '4px 8px', fontSize: 11.5 }}
                    disabled={isReplaying || Boolean(companySnapMap[item.secid]?.loading)}
                    onClick={() => onLoadCompanySnap(item)}
                    title={
                      isReplaying
                        ? t(
                            `历史回溯态（${asOfDate}）下最新年报财务摘要已静默，防止未来数据泄露`,
                            `Annual financials muted during replay (${asOfDate})`
                          )
                        : t('按需加载本地公司财务摘要（ROE / 毛利率 / 营收增速）', 'Load local annual financial snapshot (ROE / GM / Rev YoY)')
                    }
                  >
                    {companySnapMap[item.secid]?.loading ? <Loader2 size={11} className="spin" /> : null}
                    {t('财务', 'Fin')}
                  </button>
                )}
                {onOpenTechnical && (
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ padding: '4px 8px', fontSize: 11.5 }}
                    disabled={isReplaying}
                    onClick={() => {
                      if (isReplaying) {
                        onToast(
                          t(
                            `历史回溯态（${asOfDate || '历史截面'}）下技术支撑压力诊断（实时盘口/指标）已静默，防止当日数据泄露`,
                            `Live technical S/R diagnostics muted during replay (${asOfDate || ''})`
                          )
                        );
                        return;
                      }
                      onOpenTechnical(item.secid);
                    }}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${asOfDate || '历史截面'}）下技术支撑压力诊断已静默`, `S/R diagnostics muted during replay`)
                        : t('一键生成该标的 6 流派支撑压力位、筹码峰 POC 与见顶预警诊断', 'Open 6-school S/R, POC & topping risk diagnostics')
                    }
                  >
                    <Crosshair size={11} color="var(--navy)" /> {t('支撑压力', 'S/R')}
                  </button>
                )}
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--navy)' }}
                  onClick={() => onQuickAnalyzeStock(`${item.name}（${item.secuCode}）`)}
                  title={t('跳转到「发起标的研判」并自动带入该标的进行联网深度分析', 'Open deep AI analysis for this security')}
                >
                  <Sparkles size={11} /> {t('AI 研判', 'AI')}
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
