import React from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Clock,
  CopyCheck,
  Database,
  FolderKanban,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import {
  formatLocalCoverageCell,
  formatQuoteProvenanceCell,
} from '../../components/CustomizableQuoteTable';
import { InteractiveKlineChart } from '../../components/InteractiveKlineChart';
import { IntradayVolumeChart } from '../../components/IntradayVolumeChart';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import { normalizeQuoteProvenance } from '../../services/phase2-client';
import type { WatchlistLiveResponse } from '../../types';
import type { KlineTimeframeV4, WatchlistGroup } from '../../types-v4';
import type {
  LocalCoverageItem,
  RepairFreq,
  WatchlistQuoteItemPhase2,
} from '../../types/phase2-watchlist';
import {
  currencyPrefix,
  deriveReplayMetricsFromDetail,
  formatPct,
  formatPrice,
  MarketBadge,
  sanitizeWatchlistText,
  type RepairFeedbackState,
  type SecurityDetailV4Data,
  type TrackedRepairJobState,
} from './watchlistHelpers';

/* ============================================================================
   1. Stock Deep Detail Modal (KPI + Provenance + Queued Repair Card + Charts)
   ============================================================================ */
export interface WatchlistDetailModalProps {
  detailSecid: string | null;
  detailTimeframe: KlineTimeframeV4;
  detailData: SecurityDetailV4Data | null;
  expectedDetailKey: string;
  detailError: string | null;
  loadingDetail: boolean;
  board: WatchlistLiveResponse | null;
  isReplaying: boolean;
  asOfDate: string | null;
  // Local coverage & targeted repair (including queued state)
  repairFreq: RepairFreq;
  onChangeRepairFreq: (freq: RepairFreq) => void;
  repairStartDate: string;
  repairEndDate: string;
  onChangeManualRepairRange: (range: { startDate: string; endDate: string } | null) => void;
  selectedCoverage: LocalCoverageItem | null;
  getEffectiveLocalCoverage: (secid: string) => LocalCoverageItem | null;
  loadingCoverage: boolean;
  onRefreshCoverage: (secids: string[], forceRefresh: boolean) => void;
  repairJobsBySecid: Record<string, TrackedRepairJobState>;
  submittingRepair: boolean;
  repairFeedback: RepairFeedbackState | null;
  onClearRepairFeedback: () => void;
  onSubmitSymbolRepair: (target: {
    secid: string;
    code?: string;
    secuCode?: string;
    marketKind?: string;
    name?: string;
  }) => void;
  // Navigation & actions
  onClose: () => void;
  onReloadDetail: (secid: string, tf: KlineTimeframeV4) => void;
  onQuickAnalyzeStock: (label: string) => void;
  onOpenFullscreenStock?: (secid: string) => void;
  onToast: (msg: string) => void;
}

export const WatchlistDetailModal: React.FC<WatchlistDetailModalProps> = ({
  detailSecid,
  detailTimeframe,
  detailData,
  expectedDetailKey,
  detailError,
  loadingDetail,
  board,
  isReplaying,
  asOfDate,
  repairFreq,
  onChangeRepairFreq,
  repairStartDate,
  repairEndDate,
  onChangeManualRepairRange,
  selectedCoverage,
  getEffectiveLocalCoverage,
  loadingCoverage,
  onRefreshCoverage,
  repairJobsBySecid,
  submittingRepair,
  repairFeedback,
  onClearRepairFeedback,
  onSubmitSymbolRepair,
  onClose,
  onReloadDetail,
  onQuickAnalyzeStock,
  onOpenFullscreenStock,
  onToast,
}) => {
  const { t, pctColor, formatYi } = useI18n();

  if (!detailSecid) return null;

  const matchedDetailData =
    detailData && detailData._reqKey === expectedDetailKey && (!isReplaying || detailData.quoteMeta?.verified === true)
      ? detailData
      : null;
  const detailReplayMetrics = isReplaying ? deriveReplayMetricsFromDetail(matchedDetailData, asOfDate) : null;
  const dPrice = isReplaying ? (detailReplayMetrics?.price ?? null) : (matchedDetailData?.quote?.price ?? null);
  const dPct = isReplaying ? (detailReplayMetrics?.pct ?? null) : (matchedDetailData?.quote?.pct ?? null);
  const dMa5 = isReplaying ? (detailReplayMetrics?.ma5 ?? null) : (matchedDetailData?.quote?.ma5 ?? null);
  const dMa5Bias = isReplaying ? (detailReplayMetrics?.ma5BiasPct ?? null) : (matchedDetailData?.quote?.ma5BiasPct ?? null);
  const dMa10 = isReplaying ? (detailReplayMetrics?.ma10 ?? null) : (matchedDetailData?.quote?.ma10 ?? null);
  const dMa20 = isReplaying ? (detailReplayMetrics?.ma20 ?? null) : (matchedDetailData?.quote?.ma20 ?? null);
  const dRet5d = isReplaying ? (detailReplayMetrics?.ret5dPct ?? null) : (matchedDetailData?.quote?.ret5dPct ?? null);
  const dRet20d = isReplaying ? (detailReplayMetrics?.ret20dPct ?? null) : (matchedDetailData?.quote?.ret20dPct ?? null);
  const dTurnover = isReplaying ? (detailReplayMetrics?.turnoverPct ?? null) : (matchedDetailData?.quote?.turnoverPct ?? null);
  const dVolRatio = isReplaying ? null : (matchedDetailData?.quote?.volumeRatio ?? null);
  const dAmplitude = isReplaying ? (detailReplayMetrics?.amplitudePct ?? null) : (matchedDetailData?.quote?.amplitudePct ?? null);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-box"
        style={{ maxWidth: '94vw', width: 1060, maxHeight: '92vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Activity size={16} color="var(--navy)" />
            {matchedDetailData ? (
              <>
                <MarketBadge kind={matchedDetailData.marketKind} />
                <strong style={{ fontSize: 16 }}>{matchedDetailData.name}</strong>
                <span className="mono" style={{ color: 'var(--text-muted)' }}>
                  {matchedDetailData.secuCode}
                </span>
                <span
                  className="mono num"
                  style={{
                    fontSize: 16,
                    fontWeight: 800,
                    color: dPrice != null ? pctColor(dPct) : 'var(--text-muted)',
                  }}
                >
                  {dPrice != null ? formatPrice(dPrice, matchedDetailData.currency) : '—'} ({dPct != null ? formatPct(dPct) : '—'})
                </span>
                {isReplaying && (
                  <span
                    className="cockpit-status cockpit-status-amber mono"
                    style={{ fontSize: 11 }}
                    title={t(
                      '历史回溯模式下已屏蔽当日实时盘口，所有数值均按截面日 K 线截断计算',
                      'Live quote masked during replay; all metrics derived from K-lines truncated to snapshot date'
                    )}
                  >
                    <span className="cockpit-dot cockpit-dot-amber" />
                    ◷ {t('截至', 'As-Of')} {detailReplayMetrics?.barDate || asOfDate}
                    {t('（实时盘口已静默）', ' (Live Muted)')}
                  </span>
                )}
                {!isReplaying && matchedDetailData.quote?.extendedQuote?.price != null && (
                  <span
                    className="mono num"
                    style={{
                      fontSize: 12,
                      padding: '1px 6px',
                      border: '1px solid var(--border-strong)',
                      color: pctColor(matchedDetailData.quote.extendedQuote.pct),
                      fontWeight: 700,
                    }}
                  >
                    {matchedDetailData.quote.extendedQuote.label || t('盘前/盘后', 'Pre/After')}{' '}
                    {formatPrice(matchedDetailData.quote.extendedQuote.price, matchedDetailData.currency)}{' '}
                    {formatPct(matchedDetailData.quote.extendedQuote.pct)}
                  </span>
                )}
              </>
            ) : detailError && !loadingDetail ? (
              <strong>
                {detailSecid} · {t('详情数据暂不可用', 'Detail Unavailable')}
              </strong>
            ) : (
              <strong>{t('加载盘中分时与日K图表...', 'Loading Intraday & K-Line Charts...')}</strong>
            )}
          </div>

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {matchedDetailData && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  const label = `${matchedDetailData.name}（${matchedDetailData.secuCode}）`;
                  onClose();
                  onQuickAnalyzeStock(label);
                }}
              >
                <Sparkles size={13} /> {t('发起 AI 联网深度研判', 'Run Deep AI Analysis')}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {!matchedDetailData ? (
            loadingDetail ? (
              <div style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
                <Loader2 size={20} className="spin" />
                <div style={{ marginTop: 8 }}>
                  {t('正在拉取高清 1 分钟分时 + 多周期 K 线数据...', 'Loading HD 1-min intraday & multi-timeframe K-lines...')}
                </div>
              </div>
            ) : (
              <div style={{ textAlign: 'center', padding: 42, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
                <div style={{ color: 'var(--amber)', fontWeight: 600, fontSize: 13.5 }}>
                  {sanitizeWatchlistText(detailError) || t('当前周期或历史截面数据暂不可用', 'Data unavailable for selected timeframe or snapshot')}
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => onReloadDetail(detailSecid, detailTimeframe)}
                  >
                    <RefreshCw size={12} /> {t('重试', 'Retry')}
                  </button>
                  {detailTimeframe !== 'day' && (
                    <button type="button" className="btn btn-sm" onClick={() => onReloadDetail(detailSecid, 'day')}>
                      {t('切回日K', 'Switch to Daily')}
                    </button>
                  )}
                </div>
              </div>
            )
          ) : (
            <>
              {/* 技术面与量价汇总栏 */}
              <div
                className="cockpit-sheet"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))',
                  gap: 1,
                  background: 'var(--border)',
                }}
              >
                <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('MA5 / 乖离率', 'MA5 / Bias')}</div>
                  <div className="mono num" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    {dMa5 ?? (isReplaying ? '—' : '--')}{' '}
                    <span
                      style={{
                        color: Math.abs(dMa5Bias || 0) > 8 ? 'var(--crimson)' : 'var(--text-secondary)',
                      }}
                    >
                      ({dMa5Bias != null ? `${dMa5Bias > 0 ? '+' : ''}${dMa5Bias}%` : isReplaying ? '—' : '--'})
                    </span>
                  </div>
                </div>
                <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>MA10 / MA20</div>
                  <div className="mono num" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    {dMa10 ?? (isReplaying ? '—' : '--')} / {dMa20 ?? (isReplaying ? '—' : '--')}
                  </div>
                </div>
                <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('5日 / 20日涨跌', '5D / 20D Return')}</div>
                  <div className="mono num" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    <span style={{ color: dRet5d != null ? pctColor(dRet5d) : 'var(--text-muted)' }}>
                      {dRet5d != null ? formatPct(dRet5d) : isReplaying ? '—' : '--'}
                    </span>
                    {' / '}
                    <span style={{ color: dRet20d != null ? pctColor(dRet20d) : 'var(--text-muted)' }}>
                      {dRet20d != null ? formatPct(dRet20d) : isReplaying ? '—' : '--'}
                    </span>
                  </div>
                </div>
                <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('换手 / 量比 / 振幅', 'Turn / VR / Amp')}</div>
                  <div className="mono num" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    {dTurnover != null ? `${dTurnover}%` : isReplaying ? '—' : '--'} / {dVolRatio ?? (isReplaying ? '—' : '--')} /{' '}
                    {dAmplitude != null ? `${dAmplitude}%` : isReplaying ? '—' : '--'}
                  </div>
                </div>
                <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('总市值 / PE(TTM)', 'Mkt Cap / PE (TTM)')}</div>
                  <div
                    className="mono num"
                    style={{
                      fontWeight: 700,
                      fontSize: 13,
                      marginTop: 2,
                      fontVariantNumeric: 'tabular-nums',
                      color: isReplaying ? 'var(--text-muted)' : undefined,
                    }}
                    title={isReplaying ? t(`历史回溯态（${asOfDate}）下实时估值已静默`, `Live valuation muted in replay`) : undefined}
                  >
                    {isReplaying
                      ? t('— · —（历史静默）', '— · — (Muted)')
                      : `${
                          matchedDetailData.marketKind === 'US'
                            ? matchedDetailData.quote?.totalCapUsdB != null
                              ? `$${matchedDetailData.quote.totalCapUsdB}B`
                              : '--'
                            : matchedDetailData.quote?.totalCapYi != null
                            ? formatYi(matchedDetailData.quote.totalCapYi)
                            : '--'
                        } · ${matchedDetailData.quote?.peTtm ?? '--'}x`}
                  </div>
                </div>
              </div>

              {/* Phase 2: 完整行级行情来源链路 + 能力门控定点补数操作卡（含 queued 状态完整保留） */}
              {!isReplaying &&
                (() => {
                  const boardMatch = (board?.items || []).find((x) => x.secid === matchedDetailData.secid) as WatchlistQuoteItemPhase2 | undefined;
                  const detailProv = normalizeQuoteProvenance(
                    matchedDetailData.quoteProvenance || (matchedDetailData.quote as any)?.quoteProvenance || boardMatch?.quoteProvenance
                  );
                  const detailCov = repairFreq === 'day' ? getEffectiveLocalCoverage(matchedDetailData.secid) : selectedCoverage;
                  const activeRepairJob = repairJobsBySecid[matchedDetailData.secid] || null;
                  const freqCapability =
                    detailCov?.capabilitiesByFreq?.[repairFreq] ?? (repairFreq === 'day' ? detailCov?.capability : null) ?? null;
                  const isCalendarUncertain = Boolean(
                    detailCov?.status === 'calendar_uncertain' || detailCov?.calendarUncertain || freqCapability?.calendarUncertain
                  );
                  const isWindowExceeded = Boolean(
                    freqCapability?.supported &&
                      freqCapability.earliestSupportedDate &&
                      repairStartDate &&
                      repairStartDate < freqCapability.earliestSupportedDate
                  );
                  const repairBlockedReason = isCalendarUncertain
                    ? detailCov?.calendarReason ||
                      freqCapability?.reason ||
                      t('该市场交易日历待核，暂不自动补数', 'Market trading calendar unverified; auto-repair paused')
                    : isWindowExceeded
                    ? t(
                        `当前已接源不支持该历史区间（${repairFreq} 最早仅覆盖至 ${freqCapability?.earliestSupportedDate}${
                          freqCapability?.maxWindowDays ? `，近 ${freqCapability.maxWindowDays} 天` : ''
                        }）`,
                        `Selected range exceeds upstream window (${repairFreq} earliest: ${freqCapability?.earliestSupportedDate}${
                          freqCapability?.maxWindowDays ? `, last ${freqCapability.maxWindowDays}d` : ''
                        })`
                      )
                    : freqCapability && !freqCapability.supported
                    ? freqCapability.reason ||
                      t('当前已接数据源不支持该市场/周期/区间的定点补数', 'Configured data source does not support repair for this market/timeframe')
                    : !freqCapability
                    ? t('当前已接数据源能力尚未返回支持声明，为防止盲补已禁用', 'Source capability declaration unavailable; repair disabled')
                    : null;
                  const canTriggerRepair = Boolean(
                    freqCapability?.supported === true &&
                      !isCalendarUncertain &&
                      !isWindowExceeded &&
                      repairStartDate &&
                      repairEndDate &&
                      repairStartDate <= repairEndDate &&
                      !submittingRepair
                  );

                  return (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 10 }}>
                      {/* 行级来源链路说明卡 */}
                      <div className="cockpit-sheet" style={{ padding: '10px 13px', display: 'flex', flexDirection: 'column', gap: 7 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <Clock size={13} color="var(--navy)" />
                            {t('报价时点与完整来源链路', 'Quote Timing & Full Provenance Chain')}
                          </strong>
                          {formatQuoteProvenanceCell(detailProv)}
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                          <span>
                            {t('主来源：', 'Primary Source: ')}
                            <strong>{detailProv.priceSourceLabel}</strong>
                            {detailProv.priceSource && detailProv.priceSource !== detailProv.priceSourceLabel && (
                              <span className="mono" style={{ color: 'var(--text-muted)', marginLeft: 4 }}>
                                ({detailProv.priceSource})
                              </span>
                            )}
                          </span>
                          {detailProv.quoteTimezone && (
                            <span className="mono" style={{ color: 'var(--text-muted)' }}>
                              {t('时区', 'TZ')} {detailProv.quoteTimezone}
                            </span>
                          )}
                          {detailProv.quoteDate && (
                            <span className="mono" style={{ color: 'var(--text-muted)' }}>
                              {t('交易日', 'Trade Date')} {detailProv.quoteDate}
                            </span>
                          )}
                        </div>
                        {detailProv.fallbackChain.length > 0 && (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 11 }}>
                            <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>{t('回退链路：', 'Fallback Chain: ')}</span>
                            {detailProv.fallbackChain.map((step, idx) => (
                              <React.Fragment key={`${step}-${idx}`}>
                                {idx > 0 && <span style={{ color: 'var(--text-muted)' }}>→</span>}
                                <span
                                  className="mono"
                                  style={{
                                    padding: '1px 6px',
                                    borderRadius: 4,
                                    background: 'var(--bg-soft)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--text-secondary)',
                                  }}
                                >
                                  {sanitizeWatchlistText(step)}
                                </span>
                              </React.Fragment>
                            ))}
                          </div>
                        )}
                        {detailProv.note && (
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            <span style={{ color: 'var(--text-muted)' }}>{t('补充说明：', 'Note: ')}</span>
                            {sanitizeWatchlistText(detailProv.note)}
                          </div>
                        )}
                        {detailProv.timeKind === 'time_unknown' && (
                          <div style={{ fontSize: 11, color: 'var(--amber)' }}>
                            {t(
                              '诚实口径提示：上游未返回逐股行情时间戳，页面严格标为「时点未知」，绝不拿看板刷新时间冒充报价时点。',
                              'Honest provenance: upstream omitted a per-symbol quote timestamp; marked as Unknown instead of substituting board poll time.'
                            )}
                          </div>
                        )}
                      </div>

                      {/* 定点补数（证券 + 周期 + 日期）操作卡 */}
                      <div className="cockpit-sheet" style={{ padding: '10px 13px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <Wrench size={13} color="var(--navy)" />
                            {t('定点补数（证券 + 周期 + 日期）', 'Targeted Repair (Symbol + Freq + Dates)')}
                          </strong>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            {formatLocalCoverageCell(detailCov, { loading: loadingCoverage })}
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={{ padding: '1px 6px', fontSize: 11 }}
                              disabled={loadingCoverage}
                              onClick={() => onRefreshCoverage([matchedDetailData.secid], true)}
                              title={t('重新检查本地行情仓覆盖状态', 'Re-check local market warehouse coverage')}
                            >
                              <RefreshCw size={11} className={loadingCoverage ? 'spin' : ''} /> {t('刷新覆盖', 'Refresh')}
                            </button>
                          </div>
                        </div>

                        <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', flexWrap: 'wrap', gap: '3px 10px' }}>
                          <span>
                            <Database size={10} style={{ verticalAlign: -1, marginRight: 3 }} />
                            {t('本地仓：', 'Local Store: ')}
                            {detailCov?.minDate && detailCov?.maxDate
                              ? t(`${detailCov.minDate} ~ ${detailCov.maxDate} (${detailCov.rowCount}条)`, `${detailCov.minDate} ~ ${detailCov.maxDate} (${detailCov.rowCount} bars)`)
                              : t('尚未入库', 'Not stored')}
                          </span>
                          {detailCov?.missingStart && detailCov?.missingEnd && (
                            <span style={{ color: 'var(--amber)', fontWeight: 600 }}>
                              {t(
                                `缺口：${detailCov.missingStart} ~ ${detailCov.missingEnd}（${detailCov.gapDays}天）`,
                                `Gap: ${detailCov.missingStart} ~ ${detailCov.missingEnd} (${detailCov.gapDays}d)`
                              )}
                            </span>
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span
                            className="mono"
                            style={{
                              fontSize: 11.5,
                              fontWeight: 700,
                              padding: '3px 7px',
                              borderRadius: 5,
                              background: 'var(--bg-soft)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            {matchedDetailData.secuCode}
                          </span>
                          <select
                            className="select"
                            aria-label={t('定点补数周期', 'Repair Timeframe')}
                            style={{ width: 'auto', height: 28, fontSize: 11.5, padding: '0 7px' }}
                            value={repairFreq}
                            onChange={(e) => {
                              onChangeRepairFreq(e.target.value as RepairFreq);
                              onChangeManualRepairRange(null);
                              onClearRepairFeedback();
                            }}
                          >
                            <option value="day">{t('日线 (day)', 'Daily (day)')}</option>
                            <option value="60m">{t('60分钟 (60m)', '60-min (60m)')}</option>
                            <option value="30m">{t('30分钟 (30m)', '30-min (30m)')}</option>
                            <option value="15m">{t('15分钟 (15m)', '15-min (15m)')}</option>
                            <option value="5m">{t('5分钟 (5m)', '5-min (5m)')}</option>
                            <option value="1m">{t('1分钟 (1m)', '1-min (1m)')}</option>
                          </select>
                          <input
                            type="date"
                            className="input mono"
                            aria-label={t('补数起始日期', 'Repair Start Date')}
                            style={{ width: 126, height: 28, fontSize: 11.5, padding: '0 6px' }}
                            value={repairStartDate}
                            onChange={(e) => onChangeManualRepairRange({ startDate: e.target.value, endDate: repairEndDate })}
                          />
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('至', 'to')}</span>
                          <input
                            type="date"
                            className="input mono"
                            aria-label={t('补数结束日期', 'Repair End Date')}
                            style={{ width: 126, height: 28, fontSize: 11.5, padding: '0 6px' }}
                            value={repairEndDate}
                            onChange={(e) => onChangeManualRepairRange({ startDate: repairStartDate, endDate: e.target.value })}
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            style={{
                              height: 28,
                              fontSize: 11.5,
                              ...(canTriggerRepair ? undefined : { opacity: 0.5, cursor: 'not-allowed' }),
                            }}
                            disabled={!canTriggerRepair}
                            title={
                              repairBlockedReason ||
                              t(`使用 ${freqCapability?.channel || '已配置数据源'} 执行定点补数`, `Repair via ${freqCapability?.channel || 'configured source'}`)
                            }
                            onClick={() =>
                              onSubmitSymbolRepair({
                                secid: matchedDetailData.secid,
                                code: matchedDetailData.code,
                                secuCode: matchedDetailData.secuCode,
                                marketKind: matchedDetailData.marketKind,
                                name: matchedDetailData.name,
                              })
                            }
                          >
                            {submittingRepair ? <Loader2 size={12} className="spin" /> : <Wrench size={12} />}
                            {t('定点补数', 'Repair')}
                          </button>
                        </div>

                        {canTriggerRepair && freqCapability?.channel && (
                          <div style={{ fontSize: 11, color: 'var(--emerald)' }}>
                            {t('已就绪通道：', 'Ready Channel: ')}
                            <strong>{sanitizeWatchlistText(freqCapability.channel)}</strong>
                            {freqCapability.earliestSupportedDate
                              ? t(`（最早可用 ${freqCapability.earliestSupportedDate}）`, ` (earliest ${freqCapability.earliestSupportedDate})`)
                              : ''}
                          </div>
                        )}

                        {repairBlockedReason && (
                          <div
                            style={{
                              fontSize: 11.5,
                              color: isCalendarUncertain ? 'var(--violet)' : 'var(--amber)',
                              background: isCalendarUncertain
                                ? 'color-mix(in srgb, var(--violet) 8%, transparent)'
                                : 'var(--amber-soft)',
                              border: `1px solid ${
                                isCalendarUncertain
                                  ? 'color-mix(in srgb, var(--violet) 26%, transparent)'
                                  : 'color-mix(in srgb, var(--amber) 34%, transparent)'
                              }`,
                              borderRadius: 6,
                              padding: '5px 8px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                          >
                            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                            <span>
                              {t('补数已禁用：', 'Repair Disabled: ')}
                              {sanitizeWatchlistText(repairBlockedReason)}
                            </span>
                          </div>
                        )}

                        {(activeRepairJob || repairFeedback) && (
                          <div
                            style={{
                              fontSize: 11.5,
                              padding: '6px 9px',
                              borderRadius: 6,
                              background:
                                activeRepairJob?.status === 'failed' || repairFeedback?.tone === 'err'
                                  ? 'color-mix(in srgb, var(--crimson) 9%, transparent)'
                                  : activeRepairJob?.status === 'queued' || repairFeedback?.queued
                                  ? 'var(--amber-soft)'
                                  : activeRepairJob?.status === 'completed'
                                  ? 'var(--emerald-soft)'
                                  : 'var(--navy-soft)',
                              color:
                                activeRepairJob?.status === 'failed' || repairFeedback?.tone === 'err'
                                  ? 'var(--crimson)'
                                  : activeRepairJob?.status === 'queued' || repairFeedback?.queued
                                  ? 'var(--amber)'
                                  : activeRepairJob?.status === 'completed'
                                  ? 'var(--emerald)'
                                  : 'var(--navy)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              flexWrap: 'wrap',
                            }}
                          >
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                              {activeRepairJob?.status === 'queued' ? (
                                <Clock size={12} />
                              ) : activeRepairJob?.status === 'running' ? (
                                <Loader2 size={12} className="spin" />
                              ) : activeRepairJob?.status === 'completed' ? (
                                <Check size={12} />
                              ) : null}
                              <span>
                                {activeRepairJob?.error
                                  ? t(`补数失败：${sanitizeWatchlistText(activeRepairJob.error)}`, `Repair failed: ${sanitizeWatchlistText(activeRepairJob.error)}`)
                                  : activeRepairJob?.status === 'queued'
                                  ? t(
                                      `排队中${activeRepairJob.queuePosition != null ? ` (#${activeRepairJob.queuePosition})` : ''}：${sanitizeWatchlistText(activeRepairJob.message) || '等待前序本地仓写入任务完成…'}`,
                                      `Queued${activeRepairJob.queuePosition != null ? ` (#${activeRepairJob.queuePosition})` : ''}: ${sanitizeWatchlistText(activeRepairJob.message) || 'Waiting for prior local store write…'}`
                                    )
                                  : activeRepairJob?.status === 'running'
                                  ? t(
                                      `补数中 (${activeRepairJob.pct}%)：${sanitizeWatchlistText(activeRepairJob.message) || '正在写入本地行情仓…'}`,
                                      `Repairing (${activeRepairJob.pct}%): ${sanitizeWatchlistText(activeRepairJob.message) || 'Writing to local warehouse…'}`
                                    )
                                  : activeRepairJob?.status === 'completed'
                                  ? t('补数完成，已自动刷新本地覆盖状态', 'Repair complete; local coverage refreshed')
                                  : repairFeedback?.text}
                              </span>
                            </div>
                            {(activeRepairJob?.deduplicated || repairFeedback?.deduplicated) && (
                              <span className="badge badge-teal" style={{ fontSize: 10, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <CopyCheck size={10} /> {t('已复用任务', 'Deduplicated')}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

              {/* 多周期交互缩放 K 线 */}
              <div className="cockpit-sheet" style={{ padding: '12px 14px' }}>
                {!loadingDetail &&
                  (matchedDetailData.klines || []).length === 0 &&
                  (matchedDetailData.coverageLimited || detailError) && (
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--amber)',
                        padding: '6px 10px',
                        marginBottom: 8,
                        border: '1px solid var(--border-strong)',
                        borderRadius: 6,
                        background: 'var(--bg-soft)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <span>
                        {sanitizeWatchlistText(matchedDetailData.coverageMessage) ||
                          sanitizeWatchlistText(detailError) ||
                          (matchedDetailData.earliestAvailableDate
                            ? t(
                                `历史分钟K线回溯超出上游窗口覆盖（最早可用 ${matchedDetailData.earliestAvailableDate}）`,
                                `Intraday replay exceeds upstream window (earliest ${matchedDetailData.earliestAvailableDate})`
                              )
                            : t('历史分钟K线回溯超出上游窗口覆盖', 'Intraday replay exceeds upstream coverage window'))}
                      </span>
                      {detailTimeframe !== 'day' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ padding: '2px 8px', fontSize: 11 }}
                          onClick={() => onReloadDetail(detailSecid, 'day')}
                        >
                          {t('切回日K', 'Back to Daily')}
                        </button>
                      )}
                    </div>
                  )}
                <InteractiveKlineChart
                  secid={matchedDetailData.secid}
                  title={t(`${matchedDetailData.name} 多周期交互 K 线`, `${matchedDetailData.name} Multi-Timeframe K-Line`)}
                  klines={matchedDetailData.klines || []}
                  timeframe={detailTimeframe}
                  asOfDate={asOfDate}
                  loadingTimeframe={loadingDetail}
                  onChangeTimeframe={(tf) => onReloadDetail(detailSecid, tf)}
                  trendlines={matchedDetailData.trendlines || null}
                  tradeMarkers={matchedDetailData.tradeMarkers || null}
                  drawingsDataReady={matchedDetailData.secid === detailSecid && matchedDetailData.timeframe === detailTimeframe}
                  initialDrawings={matchedDetailData.drawings}
                  initialDrawingAlerts={matchedDetailData.drawingAlerts}
                  initialDrawingsVersion={matchedDetailData.drawingsVersion}
                  onToast={onToast}
                  defaultShowSR={false}
                  defaultShowVictor
                  defaultShowDemark={false}
                  defaultShowRegression
                  onRequestFullscreen={
                    onOpenFullscreenStock
                      ? () => {
                          onClose();
                          onOpenFullscreenStock(matchedDetailData.secid);
                        }
                      : undefined
                  }
                  currencySymbol={currencyPrefix(matchedDetailData.currency)}
                  height={310}
                />
              </div>

              {/* 高清盘中分时 + VWAP + 成交量 */}
              {isReplaying ? (
                <ReplayMuteNotice
                  moduleName={t('盘中分时走势', 'Intraday Curve')}
                  supportLevel="live_only_muted"
                  reason={t(
                    `历史回溯态（${asOfDate}）下盘中分时实时走势已自动静默，防止当日分时串扰历史截面。`,
                    `Live intraday curve muted during replay (${asOfDate}).`
                  )}
                />
              ) : (
                <div className="cockpit-sheet">
                  <div className="cockpit-sheet-head">
                    <h3 className="cockpit-sheet-title">
                      {t('今日盘中分时走势 · VWAP 均价线（黄虚线）· 分钟成交量柱', 'Intraday Curve · VWAP (Dashed) · Minute Volume')}
                    </h3>
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                      {matchedDetailData.intraday?.tradeDate || '—'} ·{' '}
                      {t(`共 ${matchedDetailData.intraday?.barCount ?? 0} 根分时柱`, `${matchedDetailData.intraday?.barCount ?? 0} bars`)}
                      {matchedDetailData.intraday?.aboveAvgRatioPct != null
                        ? t(` · 均价上方占比 ${matchedDetailData.intraday.aboveAvgRatioPct}%`, ` · Above VWAP ${matchedDetailData.intraday.aboveAvgRatioPct}%`)
                        : ''}
                    </span>
                  </div>
                  <div style={{ padding: '10px 14px' }}>
                    <IntradayVolumeChart
                      intraday={matchedDetailData.intraday || null}
                      preClose={matchedDetailData.quote?.preClose ?? null}
                      pct={matchedDetailData.quote?.pct ?? null}
                      height={185}
                      interactive
                      currencySymbol={currencyPrefix(matchedDetailData.currency)}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

/* ============================================================================
   2. Watchlist Group Management Modal
   ============================================================================ */
export interface WatchlistGroupModalProps {
  open: boolean;
  isReplaying: boolean;
  groups: WatchlistGroup[];
  newGroupName: string;
  onChangeNewGroupName: (v: string) => void;
  newGroupColor: string;
  onChangeNewGroupColor: (v: string) => void;
  editingGroupId: string | null;
  editingGroupName: string;
  onStartEditGroup: (id: string, name: string) => void;
  onCancelEditGroup: () => void;
  onChangeEditingGroupName: (v: string) => void;
  groupBusy: boolean;
  onCreateGroup: () => void;
  onRenameGroup: (id: string) => void;
  onReorderGroup: (idx: number, delta: -1 | 1) => void;
  onDeleteGroup: (g: WatchlistGroup) => void;
  onClose: () => void;
}

export const WatchlistGroupModal: React.FC<WatchlistGroupModalProps> = ({
  open,
  isReplaying,
  groups,
  newGroupName,
  onChangeNewGroupName,
  newGroupColor,
  onChangeNewGroupColor,
  editingGroupId,
  editingGroupName,
  onStartEditGroup,
  onCancelEditGroup,
  onChangeEditingGroupName,
  groupBusy,
  onCreateGroup,
  onRenameGroup,
  onReorderGroup,
  onDeleteGroup,
  onClose,
}) => {
  const { t } = useI18n();

  if (!open || isReplaying) return null;

  return (
    <div className="modal-backdrop" style={{ zIndex: 'var(--z-modal, 1700)' as any }} onClick={onClose}>
      <div className="modal-box" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderKanban size={16} color="var(--navy)" />
            <strong style={{ fontSize: 15 }}>{t('管理自选分组', 'Manage Watchlist Groups')}</strong>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="color"
              value={newGroupColor}
              onChange={(e) => onChangeNewGroupColor(e.target.value)}
              title={t('分组标记色', 'Group Badge Color')}
              style={{ width: 32, height: 30, padding: 2, border: '1px solid var(--border-strong)', borderRadius: 6, background: 'transparent', cursor: 'pointer' }}
            />
            <input
              className="input"
              style={{ flex: 1, height: 30, fontSize: 12.5 }}
              placeholder={t('输入新分组名称（如：AI算力、高股息防御）', 'New group name (e.g. AI Compute, High Dividend)')}
              value={newGroupName}
              onChange={(e) => onChangeNewGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isReplaying) onCreateGroup();
              }}
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={groupBusy || !newGroupName.trim() || isReplaying}
              onClick={() => !isReplaying && onCreateGroup()}
            >
              <Plus size={13} /> {t('新建分组', 'Create')}
            </button>
          </div>

          <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
            {groups.length === 0 ? (
              <div style={{ padding: 20, textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>
                {t('暂无自定义分组，请在上方输入名称新建', 'No custom groups yet. Enter a name above to create one.')}
              </div>
            ) : (
              groups.map((g, idx) => {
                const editing = editingGroupId === g.id;
                return (
                  <div
                    key={g.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 10px',
                      borderBottom: '1px solid var(--border)',
                      background: 'var(--bg-elev)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
                      {g.color && <span style={{ width: 9, height: 9, borderRadius: '50%', background: g.color, flexShrink: 0 }} />}
                      {editing ? (
                        <input
                          autoFocus
                          className="input"
                          style={{ height: 26, fontSize: 12, flex: 1 }}
                          value={editingGroupName}
                          onChange={(e) => onChangeEditingGroupName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') onRenameGroup(g.id);
                            if (e.key === 'Escape') onCancelEditGroup();
                          }}
                        />
                      ) : (
                        <>
                          <span style={{ fontWeight: 600, fontSize: 13 }}>{g.name}</span>
                          {g.count != null && (
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              ({g.count})
                            </span>
                          )}
                        </>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      {editing ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          style={{ height: 24, padding: '0 7px' }}
                          disabled={groupBusy || isReplaying}
                          onClick={() => !isReplaying && onRenameGroup(g.id)}
                        >
                          <Check size={12} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ height: 24, padding: '0 6px' }}
                          disabled={groupBusy || isReplaying}
                          onClick={() => !isReplaying && onStartEditGroup(g.id, g.name)}
                          title={t('重命名', 'Rename')}
                        >
                          <Pencil size={12} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 24, padding: '0 5px' }}
                        disabled={groupBusy || idx === 0 || isReplaying}
                        onClick={() => !isReplaying && onReorderGroup(idx, -1)}
                        title={t('上移', 'Move Up')}
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 24, padding: '0 5px' }}
                        disabled={groupBusy || idx === groups.length - 1 || isReplaying}
                        onClick={() => !isReplaying && onReorderGroup(idx, 1)}
                        title={t('下移', 'Move Down')}
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ height: 24, padding: '0 6px', color: 'var(--crimson)' }}
                        disabled={groupBusy || isReplaying}
                        onClick={() => !isReplaying && onDeleteGroup(g)}
                        title={t('删除分组', 'Delete Group')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
            {t('完成', 'Done')}
          </button>
        </div>
      </div>
    </div>
  );
};
