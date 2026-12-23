import React, { useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  ExternalLink,
  Flame,
  Gauge,
  Layers,
  Loader2,
  Search,
  SlidersHorizontal,
  TrendingUp,
} from 'lucide-react';
import { BottomDiagnosticsPanel } from '../../components/BottomDiagnosticsPanel';
import { IntradayReading, intradayLabel, poolReading } from '../../components/IntradayTemperature';
import { QuoteFreshness } from '../../components/QuoteFreshness';
import { ShadowObservationPanel } from '../../components/ShadowObservationPanel';
import { useI18n } from '../../i18n';
import type {
  IntradayTemperaturePool,
  IntradayTemperatureSnapshot,
  MarketTempConfirmedCard,
  MarketTempIndexCard,
  MarketTempMarket,
  MarketTempOverviewResponse,
  MarketTempSectorHeatItem,
  MarketTempSeriesPoint,
} from '../../types';
import { DualCoreStrip } from './DualCoreStrip';
import {
  BreadthHistogramChart,
  MainTemperatureChart,
  MiniTempSparkline,
  StyleSpreadChart,
  VolumeTrendChart,
} from './TempTrajectoryCharts';
import {
  computeTemperatureSensitivityBand,
  DAYS_OPTIONS,
  FALLBACK_AVAILABLE_INDICES,
  fmtIndexPoint,
  fmtNum,
  fmtSigned,
  getBasisBadgeMeta,
  getIndexDisplayName,
  getStateMeta,
  getTempColor,
  getTempToneClass,
  getTempZoneMeta,
  MARKET_OPTIONS,
  type SectorSortKey,
  type StyleWindow,
  type TempDaysWindow,
} from './tempHelpers';

export interface TemperatureSubViewProps {
  isActive: boolean;
  market: MarketTempMarket;
  selectedIndexId: string;
  selectedLiveId: string;
  selectedName: string;
  days: TempDaysWindow;
  overview: MarketTempOverviewResponse | null;
  overviewLoading: boolean;
  overviewError: string | null;
  confirmedCards: MarketTempConfirmedCard[];
  sectorRows: MarketTempSectorHeatItem[] | null;
  sectorError: boolean;
  onRetrySector: () => void;
  activeCard: MarketTempIndexCard | null;
  liveEnabled: boolean;
  liveDay: string;
  liveSnapshot: IntradayTemperatureSnapshot | null;
  liveError: string;
  showsIntraday: (id: string, card?: MarketTempIndexCard | null) => boolean;
  currentReading: IntradayTemperaturePool | null;
  latestDaily: MarketTempSeriesPoint | null | undefined;
  chartTriggerKey: string;
  onMarketSwitch: (nextMarket: MarketTempMarket) => void;
  onSelectIndexId: (id: string) => void;
  onSetDays: (days: TempDaysWindow) => void;
  onRetryLoadOverview: () => void;
  onJumpToPosition: (targetMarket?: MarketTempMarket, targetIndexId?: string) => void;
  onNavigateBacktestData?: (poolId?: string) => void;
  onOpenTechnical?: (secidOrQuery: string) => void;
  onExportBottomDiagnosticsBrief: (diagData: any) => Promise<void>;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

function translateIntradayBadge(raw: string, lang: 'zh' | 'en'): string {
  if (lang !== 'en') return raw;
  const map: Record<string, string> = {
    '休市': 'Closed',
    '开盘前': 'Pre-Open',
    '盘中估算': 'Intraday Est.',
    '行情延迟': 'Delayed',
    '数据待齐': 'Partial',
    '午间休市': 'Midday Break',
    '待收盘核验': 'Pending Close',
    '收盘确认': 'Confirmed',
  };
  return map[raw] || raw;
}

export const TemperatureSubView: React.FC<TemperatureSubViewProps> = ({
  isActive,
  market,
  selectedIndexId,
  selectedLiveId,
  selectedName,
  days,
  overview,
  overviewLoading,
  overviewError,
  confirmedCards,
  sectorRows,
  sectorError,
  onRetrySector,
  activeCard,
  liveEnabled,
  liveDay,
  liveSnapshot,
  liveError,
  showsIntraday,
  currentReading,
  latestDaily,
  chartTriggerKey,
  onMarketSwitch,
  onSelectIndexId,
  onSetDays,
  onRetryLoadOverview,
  onJumpToPosition,
  onNavigateBacktestData,
  onOpenTechnical,
  onExportBottomDiagnosticsBrief,
  onToast,
}) => {
  const { t, lang, pctColor, formatPct, formatYi, upColor, downColor } = useI18n();

  const [overlayShortTerm, setOverlayShortTerm] = useState<boolean>(true);
  const [sectorQuery, setSectorQuery] = useState('');
  const [sectorSort, setSectorSort] = useState<SectorSortKey>('temperature');
  const [styleWindow, setStyleWindow] = useState<StyleWindow>('20d');

  useEffect(() => {
    setSectorQuery('');
  }, [market]);

  const deferredSectorQuery = useDeferredValue(sectorQuery);
  const filteredSectors = useMemo(() => {
    const list = sectorRows || [];
    const q = deferredSectorQuery.trim().toLowerCase();
    const filtered = q
      ? list.filter((s) => s.name.toLowerCase().includes(q) || s.code.toLowerCase().includes(q))
      : list;
    return [...filtered].sort((a, b) => {
      if (sectorSort === 'temperature') return (b.temperature ?? -999) - (a.temperature ?? -999);
      if (sectorSort === 'pct') return (b.pct ?? -999) - (a.pct ?? -999);
      return (b.amountYi ?? -999) - (a.amountYi ?? -999);
    });
  }, [sectorRows, deferredSectorQuery, sectorSort]);

  const hasShortTermCurve = useMemo(
    () => market === 'CN' && Boolean(overview?.series?.some((p) => p.shortTermTemp != null)),
    [market, overview?.series]
  );

  const indices = overview?.indices || [];
  const breadth = overview?.breadthDistribution;
  const volume = overview?.volumeTrend;
  const style = overview?.styleSpread;
  const activeSeries = currentReading
    ? (activeCard?.id === selectedLiveId ? overview?.series?.filter((point) => point.date < liveDay) || [] : [])
    : overview?.series || [];
  const activeBasisMeta = getBasisBadgeMeta(activeCard?.basis, activeCard?.basisLabel, t, lang);
  const activeZoneMeta = getTempZoneMeta(activeCard?.temperature, activeCard?.tempZone, activeCard?.tempZoneLabel, t, lang);

  const breadthTotal = Math.max(1, (breadth?.upCount || 0) + (breadth?.downCount || 0) + (breadth?.flatCount || 0));
  const upShare = ((breadth?.upCount || 0) / breadthTotal) * 100;
  const flatShare = ((breadth?.flatCount || 0) / breadthTotal) * 100;
  const downShare = ((breadth?.downCount || 0) / breadthTotal) * 100;

  const styleSeries = style ? (styleWindow === '20d' ? style.series20d : style.series60d) : [];
  const styleLargeRet = style ? (styleWindow === '20d' ? style.ret20dLarge : style.ret60dLarge) : null;
  const styleSmallRet = style ? (styleWindow === '20d' ? style.ret20dSmall : style.ret60dSmall) : null;
  const styleSpreadVal = styleLargeRet != null && styleSmallRet != null ? styleSmallRet - styleLargeRet : null;

  const activeCardDisplayName = getIndexDisplayName(activeCard?.id, activeCard?.name, lang);
  const closeProgress = overview?.closeProgress;
  const styleLabelLarge = style?.labelLarge || t('沪深300', 'CSI 300');
  const styleLabelSmall = style?.labelSmall || t('中证1000', 'CSI 1000');

  return (
    <div className="mt-stack">
      {/* Market & Window Controls Bar */}
      <div className="mt-controls-bar mt-section">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div className="mt-capsule-group" role="tablist" aria-label={t('市场切换', 'Market Switcher')}>
            {MARKET_OPTIONS.map((m) => (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={market === m.id}
                className={`mt-capsule-btn ${market === m.id ? 'active' : ''}`}
                onClick={() => onMarketSwitch(m.id)}
              >
                {t(m.label, m.labelEn)}
              </button>
            ))}
          </div>

          <div className="mt-capsule-group" role="group" aria-label={t('时间窗口', 'Time Window')}>
            {DAYS_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`mt-capsule-btn ${days === opt.value ? 'active' : ''}`}
                onClick={() => onSetDays(opt.value)}
              >
                {t(opt.label, opt.labelEn)}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {activeCard && onOpenTechnical && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => onOpenTechnical(activeCard.secid || activeCard.code)}
              title={t('前往技术流派与预警实验室深度分析该指数', 'Open Technical Lab for deep index structure analysis')}
            >
              <ExternalLink size={12} /> {t('技术分析', 'Technical')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onJumpToPosition(market, activeCard?.id)}
          >
            <Gauge size={13} /> {t('查看该指数大盘仓位', 'View Index Position')}
          </button>
        </div>
      </div>

      {/* Error banner if fetch failed */}
      {overviewError && (
        <div
          className="cockpit-sheet mt-section"
          style={{
            padding: '10px 14px',
            borderColor: 'color-mix(in srgb, var(--crimson) 40%, var(--border))',
            background: 'color-mix(in srgb, var(--crimson) 7%, var(--bg-elev))',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span style={{ fontSize: 12.5, color: 'var(--crimson)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={14} /> {overviewError}
          </span>
          <button type="button" className="btn btn-sm" onClick={onRetryLoadOverview}>
            {t('重试', 'Retry')}
          </button>
        </div>
      )}

      {/* Horizontal Broad-Based Index Temperature Strip */}
      <div className="mt-section">
        {overviewLoading && !indices.length && !liveEnabled ? (
          <div className="mt-card-strip" aria-busy="true">
            {[1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="mt-index-card" style={{ opacity: 0.55, pointerEvents: 'none' }}>
                <div style={{ height: 14, width: '60%', background: 'var(--bg-soft)', borderRadius: 3 }} />
                <div style={{ height: 28, width: '48%', background: 'var(--bg-soft)', borderRadius: 3, marginTop: 10 }} />
                <div style={{ height: 12, width: '80%', background: 'var(--bg-soft)', borderRadius: 3, marginTop: 12 }} />
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-card-strip">
            {liveEnabled &&
              FALLBACK_AVAILABLE_INDICES.filter(i => i.market === 'CN' && !indices.some(card => card.id === i.id)).map(i => {
                const row = poolReading(liveSnapshot, i.id, liveError);
                const archived = confirmedCards.find(card => card.id === i.id);
                if (archived && (row.t == null || archived.date === liveDay)) {
                  return (
                    <button type="button" key={i.id} className={`mt-index-card ${selectedLiveId === i.id ? 'active' : ''}`}
                      onClick={() => onSelectIndexId(i.id)}>
                      <strong>{t(i.name, i.nameEn)}</strong>
                      <span className="num">{fmtNum(archived.temperature, 1)}°</span>
                      <small>{t('最近归档收盘', 'Last archived close')} · {archived.date}</small>
                    </button>
                  );
                }
                return (
                  <button type="button" key={i.id} className={`mt-index-card mt-live-card ${selectedLiveId === i.id ? 'active' : ''}`}
                    onClick={() => onSelectIndexId(i.id)}>
                    <IntradayReading name={t(i.name, i.nameEn)} row={row} snapshot={liveSnapshot} />
                  </button>
                );
              })}
            {!liveEnabled && overview?.unavailableIndices?.map(i => (
              <button type="button" key={i.id} className={`mt-index-card ${overview.selectedIndexId === i.id ? 'active' : ''}`}
                onClick={() => onSelectIndexId(i.id)}>
                <strong>{getIndexDisplayName(i.id, i.name, lang)} · {i.code}</strong>
                <small>{t('同一标的行情暂缺', 'Matching instrument data unavailable')}</small>
              </button>
            ))}
            {indices.map((card) => {
              const cardDisplayName = getIndexDisplayName(card.id, card.name, lang);
              if (showsIntraday(card.id, card)) {
                return (
                  <button
                    type="button"
                    key={card.id}
                    className={`mt-index-card mt-live-card ${selectedLiveId === card.id ? 'active' : ''}`}
                    onClick={() => onSelectIndexId(card.id)}
                  >
                    <IntradayReading name={cardDisplayName} row={poolReading(liveSnapshot, card.id, liveError)} snapshot={liveSnapshot} />
                  </button>
                );
              }
              const isSelected = (overview?.selectedIndexId || selectedIndexId) === card.id;
              const dr = card.displayReading;
              const hasAnchored3F = Boolean(
                dr && (dr.mode === 'last_confirmed_close' || dr.mode === 'intraday_live') && dr.temperature != null && dr.bScore != null && dr.fScore != null
              );
              const displayTemp = hasAnchored3F ? (dr!.temperature as number) : card.temperature;
              const tColor = getTempColor(displayTemp);
              const stateMeta = getStateMeta(card.state, t, lang);
              const bMeta = getBasisBadgeMeta(
                hasAnchored3F ? dr!.basis : card.basis,
                hasAnchored3F ? dr!.basisLabel : card.basisLabel,
                t,
                lang
              );
              const canUpgrade = (bMeta.isProxy || dr?.mode === 'last_confirmed_close') && Boolean(card.syncPoolId) && Boolean(onNavigateBacktestData);
              const factorCoverage = hasAnchored3F ? card.lastFullFactor?.coverage || card.factorCoverage : card.factorCoverage;
              const covTip =
                card.breadthStatus === 'timeout'
                  ? t('广度计算超时，请点击刷新重试', 'Breadth query timed out; retry refresh')
                  : factorCoverage && !bMeta.isProxy
                  ? t(
                      `因子覆盖 ${factorCoverage.covered}/${factorCoverage.expected} (${Math.round(factorCoverage.ratio * 100)}%)`,
                      `Factor coverage ${factorCoverage.covered}/${factorCoverage.expected} (${Math.round(factorCoverage.ratio * 100)}%)`
                    )
                  : bMeta.label;
              const deltaBroken = Boolean(hasAnchored3F || card.basisSwitched || card.tempDelta == null);

              return (
                <div
                  key={card.id}
                  role="button"
                  tabIndex={0}
                  className={`mt-index-card ${isSelected ? 'active' : ''}`}
                  onClick={() => onSelectIndexId(card.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectIndexId(card.id);
                    }
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <div style={{ minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 5 }}>
                      <span
                        style={{
                          fontSize: 13,
                          fontWeight: 700,
                          color: 'var(--text)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {cardDisplayName}
                      </span>
                      <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)', flexShrink: 0 }}>
                        {card.code}
                      </span>
                    </div>
                    <span
                      className="badge"
                      style={{
                        fontSize: 9.5,
                        flexShrink: 0,
                        background: bMeta.bg,
                        color: bMeta.color,
                        fontWeight: 700,
                      }}
                      title={covTip}
                    >
                      {bMeta.shortLabel}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 5 }}>
                        <span className="mono num" style={{ fontSize: 24, fontWeight: 800, color: tColor, lineHeight: 1.05 }}>
                          {displayTemp != null ? fmtNum(displayTemp, 1) : '--'}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>°</span>
                        {deltaBroken ? (
                          <span
                            className="mono"
                            title={t('口径切换日中断单日温差', '1D delta paused on basis shift day')}
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              color: 'var(--text-muted)',
                              borderBottom: '1px dashed var(--text-muted)',
                              cursor: 'help',
                            }}
                          >
                            —
                          </span>
                        ) : (
                          <span className="mono num" style={{ fontSize: 11, fontWeight: 600, color: pctColor(card.tempDelta) }}>
                            {fmtSigned(card.tempDelta, 1)}
                          </span>
                        )}
                      </div>
                      <div style={{ marginTop: 5, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                        <span className="badge" style={{ background: stateMeta.bg, color: stateMeta.color, fontSize: 10 }}>
                          {stateMeta.label}
                        </span>
                        <QuoteFreshness market={card.market} date={card.sparkline.at(-1)?.date} meta={card} />
                        {!bMeta.isProxy && card.coverage && (
                          <span className="mono" style={{ fontSize: 9.5, color: 'var(--text-muted)' }} title={covTip}>
                            {card.coverage.covered}/{card.coverage.expected}
                          </span>
                        )}
                      </div>
                    </div>
                    <MiniTempSparkline points={card.sparkline} color={tColor} />
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      marginTop: 9,
                      paddingTop: 7,
                      borderTop: '1px solid var(--border)',
                      fontSize: 11.5,
                    }}
                  >
                    <span className="mono num" style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>
                      {fmtIndexPoint(card.close)}{card.instrument?.priceUnit === 'currency' ? ' ' + card.instrument.currency : ''}
                    </span>
                    <span className="mono num" style={{ color: pctColor(card.pct), fontWeight: 700 }}>
                      {formatPct(card.pct)}
                    </span>
                  </div>

                  {hasAnchored3F && dr && (
                    <small className="shadow-meta mono" style={{ display: 'block', marginTop: 4 }}>
                      P {fmtNum(dr.pScore, 0)} · B {fmtNum(dr.bScore, 0)} · F {fmtNum(dr.fScore, 0)}
                      {dr.mode === 'last_confirmed_close' && dr.livePriceP != null
                        ? ` · ${t('收盘', 'Close')} ${dr.date} (${t('实时P', 'Live P')} ${fmtNum(dr.livePriceP, 0)})`
                        : ''}
                    </small>
                  )}

                  {!hasAnchored3F && bMeta.isProxy && (
                    <small className="shadow-meta">
                      {card.breadthStatus === 'timeout'
                        ? t('广度计算超时（点击刷新重试）', 'Breadth query timed out (refresh to retry)')
                        : `${t('最近 B/F', 'Last B/F')} ${card.factorAsOfDate || '—'}${card.rosterCoverage ? ` · ${t('名册覆盖', 'Roster coverage')} ${card.rosterCoverage.covered}/${card.rosterCoverage.expected}` : ''}`}
                    </small>
                  )}
                  {canUpgrade && (
                    <button
                      type="button"
                      className="mt-upgrade-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onNavigateBacktestData?.(card.syncPoolId || undefined);
                      }}
                      title={t(
                        '前往本地行情数据管理同步该指数成分股，达标后自动启用完整成分广度口径',
                        'Sync index constituents in local data manager to unlock full constituent breadth basis'
                      )}
                    >
                      <Layers size={11} /> {t('同步成分行情升级', 'Sync Constituents')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Dual-Core Strip (Selected P/B/F Breakdown + Short-Term S / Relay Gate + 5-Tier Position Quick Card) */}
      {liveEnabled && liveSnapshot?.setupRequired && (
        <div
          className="shadow-meta"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            padding: '8px 12px',
            borderRadius: 8,
            border: '1px solid var(--border)',
            background: 'var(--bg-subtle, rgba(148,163,184,0.08))',
          }}
        >
          <span>
            {liveSnapshot.setupReason ||
              t(
                '尚未同步本地量化行情库：请先在「回测实验室」初始化量化环境并在「量化数据管理」同步 A 股日线与成分股。',
                'Local quant market DB not initialized yet: initialize Python quant env and sync CN daily bars in Backtest Lab -> Data Manager.'
              )}
          </span>
          {onNavigateBacktestData && (
            <button
              type="button"
              className="cockpit-util-btn"
              onClick={() => onNavigateBacktestData('cn_all')}
            >
              <Layers size={12} /> {t('前往回测实验室初始化 / 同步行情', 'Open Quant Data Manager')}
            </button>
          )}
        </div>
      )}
      {closeProgress && !liveSnapshot?.setupRequired && (closeProgress.confirmedCount > 0 || liveSnapshot?.phase === 'after_close') && (
        <small className="shadow-meta">
          {closeProgress.day} · {t('收盘温度归档', 'Temperature closes archived')} {closeProgress.confirmedCount}/{closeProgress.total}
          {closeProgress.confirmedCount < closeProgress.total && ' · ' + t('待归档', 'Pending') + ' ' +
            closeProgress.pools.filter(pool => !pool.confirmed).map(pool => pool.name).join('、')}
        </small>
      )}
      <DualCoreStrip
        market={market}
        activeCard={activeCard}
        overview={overview}
        currentReading={currentReading}
        selectedName={selectedName}
        latestDaily={latestDaily}
        liveSnapshot={liveSnapshot}
        onJumpToPosition={onJumpToPosition}
      />

      {isActive && market === 'CN' && (
        <>
          <ShadowObservationPanel />
          <BottomDiagnosticsPanel
            asOfDate={activeCard?.sparkline?.at(-1)?.date || null}
            market={market}
            temperatureT={activeCard?.temperature ?? null}
            onExportBrief={onExportBottomDiagnosticsBrief}
            onToast={onToast}
          />
        </>
      )}

      {/* Middle Section: Left Main Temperature Dual-Axis Chart + Right Sector Heat Board */}
      <div className="mt-mid-grid mt-section">
        {/* Left: Main Chart */}
        <div className="cockpit-sheet" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h3 className="cockpit-sheet-title">
                <Activity size={14} color="var(--amber)" />
                {currentReading ? selectedName : activeCardDisplayName || t('宽基', 'Broad Index')}{' '}
                {t('历史温度曲线', 'Temperature History')}
              </h3>
              {currentReading && (
                <span className="badge">
                  {translateIntradayBadge(intradayLabel(currentReading, liveSnapshot?.phase), lang)} · T{' '}
                  {currentReading.t?.toFixed(2) ?? '—'}
                </span>
              )}
              {!currentReading && activeCard && (
                <>
                  <span className={`badge ${getTempToneClass(activeCard.temperature)} mono num`}>
                    {activeCard.temperature != null ? `${fmtNum(activeCard.temperature, 1)}°` : '--'}
                    {activeCard.basisSwitched || activeCard.tempDelta == null ? (
                      <span title={t('口径切换日中断单日温差', '1D delta paused on basis shift day')}> (—)</span>
                    ) : (
                      ` (${fmtSigned(activeCard.tempDelta, 1)})`
                    )}
                  </span>
                  <span
                    className="badge"
                    style={{ background: activeBasisMeta.bg, color: activeBasisMeta.color, fontWeight: 700 }}
                  >
                    {activeBasisMeta.label}
                  </span>
                  {(() => {
                    const band = computeTemperatureSensitivityBand(
                      activeCard.pScore ?? (activeBasisMeta.isProxy ? activeCard.temperature : null),
                      activeCard.bScore,
                      activeCard.fScore,
                      activeCard.basis,
                      t
                    );
                    if (!band) return null;
                    return (
                      <span
                        className="badge mono"
                        style={{
                          background: band.crossesTier
                            ? 'color-mix(in srgb, var(--amber) 14%, var(--bg-soft))'
                            : 'color-mix(in srgb, var(--teal) 10%, var(--bg-soft))',
                          color: band.crossesTier ? 'var(--amber)' : 'var(--teal)',
                          fontWeight: 700,
                        }}
                        title={t(
                          '仅测算缺失输入导致的敏感性区间，绝不改变原温度 T 与 V2 仓位',
                          'Estimates sensitivity band for missing inputs only; never alters official T or v2 position.'
                        )}
                      >
                        {t('敏感区间', 'Band')} {band.minScore.toFixed(1)}°~{band.maxScore.toFixed(1)}°
                        {band.crossesTier ? t(' · 跨档从严', ' · Cross-Zone Strict') : ''}
                      </span>
                    );
                  })()}
                  {activeZoneMeta && (
                    <span
                      className="badge"
                      style={{ background: activeZoneMeta.bg, color: activeZoneMeta.color, fontWeight: 700 }}
                    >
                      {activeZoneMeta.label}
                    </span>
                  )}
                </>
              )}
            </div>

            <div className="cockpit-sheet-right">
              {market === 'CN' && (
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 11.5,
                    color: hasShortTermCurve ? 'var(--text-secondary)' : 'var(--text-muted)',
                    cursor: hasShortTermCurve ? 'pointer' : 'not-allowed',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={overlayShortTerm && hasShortTermCurve}
                    disabled={!hasShortTermCurve}
                    onChange={(e) => setOverlayShortTerm(e.target.checked)}
                    style={{ accentColor: 'var(--violet)' }}
                  />
                  {t('叠加短线情绪 S', 'Overlay Short-Term S')}
                </label>
              )}
              {overviewLoading && <Loader2 size={13} className="spin" color="var(--text-muted)" />}
            </div>
          </div>

          <div style={{ padding: '10px 14px 12px', flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {/* Legend row */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
                fontSize: 11,
                color: 'var(--text-muted)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <span style={{ color: 'var(--amber)', fontWeight: 700 }}>
                  {t('━ 市场温度 T (左轴 0–100)', '━ Market Temp T (Left 0–100)')}
                </span>
                <span style={{ color: 'var(--teal)', fontWeight: 600 }}>
                  {t('┄ EMA5 平滑', '┄ EMA5 Smooth')}
                </span>
                <span style={{ color: 'var(--navy)', fontWeight: 600 }}>
                  ┄ {activeCardDisplayName || t('指数', 'Index')}
                  {activeCard?.instrument?.priceUnit === 'currency'
                    ? `${activeCard.instrument.currency} ${t('价格 (右轴)', 'Price (Right)')}` : t('点位 (右轴)', ' Close (Right)')}
                </span>
                {market === 'CN' && overlayShortTerm && hasShortTermCurve && (
                  <span style={{ color: 'var(--violet)', fontWeight: 700 }}>
                    {t('━ 短线情绪 S (左轴)', '━ Short-Term S (Left)')}
                  </span>
                )}
              </div>
              <span>
                {t(
                  '纯因果 EMA5 确认 · 仅标升温/降温确认与当日高低温区',
                  'Strictly causal EMA5 confirmation · warming/cooling & daily zone markers only'
                )}
              </span>
            </div>

            <MainTemperatureChart
              series={activeSeries}
              preview={currentReading?.t != null ? { date: liveDay, value: currentReading.t } : null}
              indexName={activeCardDisplayName || t('指数', 'Index')}
              showShortTerm={market === 'CN' && overlayShortTerm && hasShortTermCurve}
              isActiveTrigger={chartTriggerKey}
              upColor={upColor}
              downColor={downColor}
            />
          </div>
        </div>

        {/* Right: Sector Heat Board */}
        <div className="cockpit-sheet" style={{ display: 'flex', flexDirection: 'column', minHeight: 370 }}>
          <div className="cockpit-sheet-head" style={{ padding: '10px 13px' }}>
            <h3 className="cockpit-sheet-title">
              <Flame size={14} color="var(--crimson)" />
              {t('行业板块热度榜', 'Sector Heat Board')}
            </h3>
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {filteredSectors.length} {t('板块', 'sectors')}
            </span>
          </div>

          <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 7 }}>
            <div style={{ position: 'relative' }}>
              <Search
                size={13}
                color="var(--text-muted)"
                style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
              />
              <input
                type="text"
                className="input"
                value={sectorQuery}
                onChange={(e) => setSectorQuery(e.target.value)}
                placeholder={t('搜索行业板块...', 'Filter sectors...')}
                style={{ padding: '5px 9px 5px 28px', fontSize: 12 }}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              {(
                [
                  { key: 'amountYi', label: t('按成交额', 'Turnover') },
                  { key: 'temperature', label: t('按温度', 'Temp') },
                  { key: 'pct', label: t('按涨跌幅', 'Change %') },
                ] as { key: SectorSortKey; label: string }[]
              ).map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`mt-mini-sort-btn ${sectorSort === opt.key ? 'active' : ''}`}
                  onClick={() => setSectorSort(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ flex: 1, maxHeight: 312, overflowY: 'auto' }}>
            {filteredSectors.length === 0 ? (
              <div style={{ padding: '36px 16px', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.6 }}>
                {market !== 'CN' ? (
                  <>
                    <div>{t('行业板块热度榜当前覆盖 A 股行业板块', 'Sector heat board currently covers CN A-share sectors')}</div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ marginTop: 10 }}
                      onClick={() => onMarketSwitch('CN')}
                    >
                      {t('切回 A 股查看行业热度', 'Switch to CN for Sector Heat')}
                    </button>
                  </>
                ) : sectorError ? (
                  <button type="button" className="btn btn-sm" onClick={onRetrySector}>{t('重试读取行业热度', 'Retry sector heat')}</button>
                ) : sectorRows === null ? (
                  <span role="status">{t('正在读取行业热度…', 'Loading sector heat…')}</span>
                ) : sectorQuery ? (
                  t('未匹配到对应行业板块', 'No matching sectors found')
                ) : (
                  t('暂无行业板块热度数据', 'No sector heat data available')
                )}
              </div>
            ) : (
              filteredSectors.map((sec, idx) => {
                const sMeta = getStateMeta(sec.state, t, lang);
                const tCol = getTempColor(sec.temperature);
                return (
                  <div
                    key={`${sec.code}-${idx}`}
                    className="mt-sector-row"
                    onClick={() => onOpenTechnical?.(sec.name || sec.code)}
                    title={onOpenTechnical ? t(`点击查看 ${sec.name} 技术结构`, `View technical structure for ${sec.name}`) : undefined}
                    style={{ cursor: onOpenTechnical ? 'pointer' : 'default' }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', width: 18, flexShrink: 0 }}>
                          {idx + 1}
                        </span>
                        <span
                          style={{
                            fontSize: 12.5,
                            fontWeight: 600,
                            color: 'var(--text)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {sec.name}
                        </span>
                        {sec.state && (
                          <span
                            className="badge"
                            style={{ background: sMeta.bg, color: sMeta.color, fontSize: 9.5, padding: '0 4px', flexShrink: 0 }}
                          >
                            {sMeta.label}
                          </span>
                        )}
                      </div>
                      {sec.state && <QuoteFreshness market="CN" date={sec.signalDate} meta={sec} />}
                      <small className="shadow-meta">
                        {sec.code}{sec.quoteSource ? ' · ' + sec.quoteSource : ''} · {sec.calculationBasis === 'same_day_kline'
                          ? t('同日 K 线校准', 'Same-day K-line') : t('行情估算', 'Quote estimate')}
                        {sec.structureDate && sec.structureDate !== sec.signalDate && ` · ${t('K 线截至', 'Bars through')} ${sec.structureDate}`}
                      </small>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, paddingLeft: 24 }}>
                        <div className="mt-meter-track" style={{ flex: 1, height: 4 }}>
                          <div
                            className="mt-meter-fill"
                            style={{ width: `${Math.max(3, Math.min(100, sec.temperature))}%`, background: tCol }}
                          />
                        </div>
                        <span className="mono num" style={{ fontSize: 11, fontWeight: 700, color: tCol, width: 34, textAlign: 'right' }}>
                          {fmtNum(sec.temperature, 0)}°
                        </span>
                      </div>
                    </div>

                    <div style={{ textAlign: 'right', flexShrink: 0, minWidth: 62 }}>
                      <div className="mono num" style={{ fontSize: 12, fontWeight: 700, color: pctColor(sec.pct) }}>
                        {formatPct(sec.pct)}
                      </div>
                      <div className="mono num" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                        {formatYi(sec.amountYi)}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Bottom 3-Column Section: Breadth Histogram | Volume Trend | Style Spread */}
      <div className="mt-bottom-grid mt-section">
        {/* Card 1: Market Breadth Distribution & Median Return */}
        <div className="cockpit-sheet" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="cockpit-sheet-head" style={{ padding: '10px 14px' }}>
            <h3 className="cockpit-sheet-title">
              <BarChart3 size={14} color="var(--crimson)" />
              {t('市场涨跌分布与中位数', 'Market Breadth & Median Return')}
            </h3>
            {breadth?.available && (
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {breadth.coveredCount || breadth.totalCount} {t('家', 'stocks')}
              </span>
            )}
          </div>
          <div style={{ padding: '12px 14px', flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {breadth?.available ? (
              <>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {breadth.scope === 'sh_sz_ordinary' ? t('沪深普通 A 股中位涨幅', 'SH/SZ A-share Median Return') : t('全市场中位数涨幅', 'Market Median Return')}
                    </div>
                    <div className="mono num" style={{ fontSize: 22, fontWeight: 800, color: pctColor(breadth.medianPct), lineHeight: 1.15 }}>
                      {formatPct(breadth.medianPct)}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('平均涨幅', 'Mean Return')}</div>
                    <div className="mono num" style={{ fontSize: 13.5, fontWeight: 700, color: pctColor(breadth.avgPct) }}>
                      {formatPct(breadth.avgPct)}
                    </div>
                  </div>
                </div>

                <BreadthHistogramChart
                  bins={breadth.bins || []}
                  totalCount={breadth.totalCount || breadth.coveredCount || 0}
                  upColor={upColor}
                  downColor={downColor}
                  triggerKey={chartTriggerKey}
                />

                {/* Up / Flat / Down ratio bar */}
                <div style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: 'var(--bg-soft)' }}>
                  <div style={{ width: `${upShare}%`, background: upColor }} />
                  <div style={{ width: `${flatShare}%`, background: 'var(--text-muted)', opacity: 0.45 }} />
                  <div style={{ width: `${downShare}%`, background: downColor }} />
                </div>

                <div
                  className="mono num"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 6,
                    fontSize: 11,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span>
                    {t('涨', 'Up')} <strong style={{ color: upColor }}>{breadth.upCount}</strong> · {t('平', 'Flat')}{' '}
                    <strong>{breadth.flatCount}</strong> · {t('跌', 'Dn')}{' '}
                    <strong style={{ color: downColor }}>{breadth.downCount}</strong>
                  </span>
                  <span>
                    {t('涨停', 'LU')} <strong style={{ color: upColor }}>{breadth.ztCount}</strong> / {t('跌停', 'LD')}{' '}
                    <strong style={{ color: downColor }}>{breadth.dtCount}</strong>
                    {breadth.limitCountBasis === 'estimated' && t('（估算）', ' (estimated)')}
                    {breadth.limitCountBasis === 'mixed' && t('（部分估算）', ' (partly estimated)')}
                  </span>
                </div>
              </>
            ) : (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: 24, fontSize: 12, color: 'var(--text-muted)' }}>
                {market !== 'CN'
                  ? t('全市场个股涨跌分布与中位数涨幅目前面向 A 股展示', 'Full-market breadth histogram & median return currently apply to CN A-shares')
                  : t('暂未获取到全市场涨跌分布快照，可点击右上角刷新重试', 'Market breadth snapshot unavailable; click Refresh in the top-right to retry')}
              </div>
            )}
          </div>
        </div>

        {/* Card 2: Volume Trend */}
        <div className="cockpit-sheet" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="cockpit-sheet-head" style={{ padding: '10px 14px' }}>
            <h3 className="cockpit-sheet-title">
              <TrendingUp size={14} color="var(--navy)" />
              {t('量能趋势（近30日）', 'Turnover Trend (30D)')}
            </h3>
            {volume?.volRatio20d != null && (
              <span
                className={`badge mono num ${
                  volume.volRatio20d >= 1.25
                    ? 'badge-crimson'
                    : volume.volRatio20d <= 0.78
                    ? 'badge-teal'
                    : 'badge-navy'
                }`}
              >
                {t('20日均量比', '20D Ratio')} {volume.volRatio20d.toFixed(2)}x
              </span>
            )}
          </div>
          <div style={{ padding: '12px 14px', flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {volume && volume.bars?.length ? (
              <>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('当日成交额', 'Daily Turnover')}</div>
                    <div className="mono num" style={{ fontSize: 22, fontWeight: 800, color: 'var(--text)', lineHeight: 1.15 }}>
                      {formatYi(volume.todayAmtYi)} {volume.currency || (market === 'CN' ? 'CNY' : market === 'HK' ? 'HKD' : 'USD')}
                    </div>
                    {volume.scopeLabel && <small className="shadow-meta">{volume.scopeLabel}</small>}
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('较前日变化', 'vs Prev Day')}</div>
                    <div className="mono num" style={{ fontSize: 13.5, fontWeight: 700, color: pctColor(volume.deltaVsPrevPct) }}>
                      {fmtSigned(volume.deltaVsPrevPct, 1, '%')}
                    </div>
                  </div>
                </div>

                <VolumeTrendChart
                  bars={volume.bars}
                  ma20AmtYi={volume.ma20AmtYi}
                  upColor={upColor}
                  downColor={downColor}
                  formatYi={formatYi}
                  triggerKey={chartTriggerKey}
                />

                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-muted)' }}>
                  <span>
                    {t('量能状态：', 'Volume State: ')}
                    <strong style={{ color: 'var(--text-secondary)' }}>
                      {volume.volRatio20d == null
                        ? t('观察中', 'Observing')
                        : volume.volRatio20d >= 1.3
                        ? t('明显放量', 'Strong Expansion')
                        : volume.volRatio20d >= 1.05
                        ? t('温和放量', 'Mild Expansion')
                        : volume.volRatio20d <= 0.75
                        ? t('缩量观望', 'Contracted / Wait')
                        : t('常态水平', 'Normal Level')}
                    </strong>
                  </span>
                  <span className="mono">
                    {t('截至', 'As of')} {volume.asOfDate || overview?.asOfDate || '--'}
                  </span>
                </div>
              </>
            ) : (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, fontSize: 12, color: 'var(--text-muted)' }}>
                {market === 'US' && overview && activeCard?.instrument?.assetType === 'index'
                  ? t('该指数暂无已核实的成交额序列', 'Verified turnover unavailable for this index')
                  : t('暂无成交额序列数据', 'No turnover series available')}
              </div>
            )}
          </div>
        </div>

        {/* Card 3: Large vs Small Cap Style Spread */}
        <div className="cockpit-sheet" style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="cockpit-sheet-head" style={{ padding: '10px 14px' }}>
            <h3 className="cockpit-sheet-title">
              <SlidersHorizontal size={14} color="var(--amber)" />
              {t('大小盘风格观察', 'Large vs Small Cap Style')}
            </h3>
            <div className="mt-capsule-group" style={{ padding: 1 }}>
              <button
                type="button"
                className={`mt-mini-sort-btn ${styleWindow === '20d' ? 'active' : ''}`}
                onClick={() => setStyleWindow('20d')}
              >
                {t('近20日', '20D')}
              </button>
              <button
                type="button"
                className={`mt-mini-sort-btn ${styleWindow === '60d' ? 'active' : ''}`}
                onClick={() => setStyleWindow('60d')}
              >
                {t('近60日', '60D')}
              </button>
            </div>
          </div>
          <div style={{ padding: '12px 14px', flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {style && styleSeries.length >= 2 ? (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 10.5, color: 'var(--navy)', fontWeight: 600 }}>━ {styleLabelLarge}</div>
                    <div className="mono num" style={{ fontSize: 15, fontWeight: 800, color: pctColor(styleLargeRet) }}>
                      {formatPct(styleLargeRet)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 10.5, color: 'var(--amber)', fontWeight: 600 }}>━ {styleLabelSmall}</div>
                    <div className="mono num" style={{ fontSize: 15, fontWeight: 800, color: pctColor(styleSmallRet) }}>
                      {formatPct(styleSmallRet)}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{t('小减大剪刀差', 'Small − Large')}</div>
                    <div className="mono num" style={{ fontSize: 15, fontWeight: 800, color: pctColor(styleSpreadVal) }}>
                      {fmtSigned(styleSpreadVal, 2, '%')}
                    </div>
                  </div>
                </div>

                <StyleSpreadChart
                  series={styleSeries}
                  labelLarge={styleLabelLarge}
                  labelSmall={styleLabelSmall}
                  triggerKey={`${chartTriggerKey}-${styleWindow}`}
                />

                <div
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text-secondary)',
                    background: 'var(--bg-soft)',
                    padding: '5px 9px',
                    borderRadius: 'var(--radius-xs)',
                    border: '1px solid var(--border)',
                  }}
                >
                  {t('风格结论：', 'Style Summary: ')}
                  <strong style={{ color: 'var(--text)' }}>{style.dominantNote || t('大小盘风格均衡', 'Balanced Large/Small Cap Style')}</strong>
                </div>
              </>
            ) : (
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, fontSize: 12, color: 'var(--text-muted)' }}>
                {t('暂无大小盘相对走势对比数据', 'No large vs small cap style data available')}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
