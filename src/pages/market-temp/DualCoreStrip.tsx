import React from 'react';
import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Compass,
  Gauge,
  Lock,
  Minus,
  Thermometer,
  Unlock,
} from 'lucide-react';
import { IntradayReading } from '../../components/IntradayTemperature';
import { ModuleHelp } from '../../components/ModuleHelp';
import { QuoteFreshness } from '../../components/QuoteFreshness';
import { useI18n } from '../../i18n';
import type {
  IntradayTemperaturePool,
  IntradayTemperatureSnapshot,
  MarketTempIndexCard,
  MarketTempMarket,
  MarketTempOverviewResponse,
  MarketTempSeriesPoint,
} from '../../types';
import {
  computeTemperatureSensitivityBand,
  fmtNum,
  fmtPosPct,
  fmtSigned,
  fmtSignedPosDelta,
  getBasisBadgeMeta,
  getIndexDisplayName,
  getPositionTierMeta,
  getStateMeta,
  getTempColor,
  getTempZoneMeta,
  translateRegimeName,
} from './tempHelpers';

export interface DualCoreStripProps {
  market: MarketTempMarket;
  activeCard: MarketTempIndexCard | null;
  overview: MarketTempOverviewResponse | null;
  currentReading: IntradayTemperaturePool | null;
  selectedName: string;
  latestDaily: MarketTempSeriesPoint | null | undefined;
  liveSnapshot: IntradayTemperatureSnapshot | null;
  onJumpToPosition: (targetMarket?: MarketTempMarket, targetIndexId?: string) => void;
}

export const DualCoreStrip: React.FC<DualCoreStripProps> = ({
  market,
  activeCard,
  overview,
  currentReading,
  selectedName,
  latestDaily,
  liveSnapshot,
  onJumpToPosition,
}) => {
  const { t, lang, pctColor, upColor, downColor } = useI18n();

  const st = overview?.shortTermSentiment;
  const pos = overview?.todayPositionSummary;
  const activeSeries = overview?.series || [];
  const lastSeriesPt = activeSeries.length ? activeSeries[activeSeries.length - 1] : null;
  const dr = activeCard?.displayReading;
  const useAnchoredClose = Boolean(
    dr && (dr.mode === 'last_confirmed_close' || dr.mode === 'intraday_live') && dr.bScore != null && dr.fScore != null
  );
  const mktTemp = (useAnchoredClose ? dr?.temperature : null) ?? activeCard?.temperature ?? null;
  const mktDelta = useAnchoredClose ? null : activeCard?.tempDelta ?? null;
  const mktDeltaBroken = Boolean(useAnchoredClose || activeCard?.basisSwitched || mktDelta == null);
  const mktStateMeta = getStateMeta(activeCard?.state, t, lang);
  const effectiveBasis = useAnchoredClose ? dr?.basis : activeCard?.basis;
  const effectiveBasisLabel = useAnchoredClose ? dr?.basisLabel : activeCard?.basisLabel;
  const basisMeta = getBasisBadgeMeta(effectiveBasis, effectiveBasisLabel, t, lang);
  const tempZoneMeta = getTempZoneMeta(
    mktTemp,
    activeCard?.tempZone ?? lastSeriesPt?.tempZone,
    activeCard?.tempZoneLabel ?? lastSeriesPt?.tempZoneLabel,
    t,
    lang
  );

  const pScore =
    (useAnchoredClose ? dr?.pScore : null) ?? activeCard?.pScore ?? lastSeriesPt?.pScore ?? (basisMeta.isProxy ? mktTemp : null);
  const bScore =
    (useAnchoredClose ? dr?.bScore : null) ??
    (activeCard?.bScore !== undefined ? activeCard.bScore : lastSeriesPt?.bScore ?? null);
  const fScore =
    (useAnchoredClose ? dr?.fScore : null) ??
    (activeCard?.fScore !== undefined ? activeCard.fScore : lastSeriesPt?.fScore ?? null);
  const hasFullBF = !basisMeta.isProxy && bScore != null && fScore != null;
  const isPartialB = !hasFullBF && effectiveBasis === 'partial_breadth' && bScore != null;
  const isPartialF = !hasFullBF && effectiveBasis === 'partial_flow' && fScore != null;
  const tempSensitivityBand = computeTemperatureSensitivityBand(pScore, bScore, fScore, effectiveBasis, t);

  const contribP = useAnchoredClose && pScore != null
    ? 0.45 * (pScore - 50)
    : activeCard?.contribP ??
      lastSeriesPt?.contribP ??
      (pScore != null ? (hasFullBF ? 0.45 * (pScore - 50) : isPartialB ? (0.45 / 0.8) * (pScore - 50) : pScore - 50) : null);
  const contribB = useAnchoredClose && bScore != null
    ? 0.35 * (bScore - 50)
    : activeCard?.contribB !== undefined
    ? activeCard.contribB
    : lastSeriesPt?.contribB !== undefined
    ? lastSeriesPt.contribB
    : (hasFullBF || isPartialB) && bScore != null
    ? (hasFullBF ? 0.35 : 0.35 / 0.8) * (bScore - 50)
    : null;
  const contribF = useAnchoredClose && fScore != null
    ? 0.2 * (fScore - 50)
    : activeCard?.contribF !== undefined
    ? activeCard.contribF
    : lastSeriesPt?.contribF !== undefined
    ? lastSeriesPt.contribF
    : (hasFullBF || isPartialF) && fScore != null
    ? (hasFullBF ? 0.2 : 0.2 / 0.65) * (fScore - 50)
    : null;
  const netContribVs50 = mktTemp != null ? mktTemp - 50 : null;
  const effCoverage = useAnchoredClose ? activeCard?.lastFullFactor?.coverage : activeCard?.factorCoverage;
  const coverageText = !basisMeta.isProxy && effCoverage
    ? `${effCoverage.covered}/${effCoverage.expected}`
    : null;

  const posExecPct = pos ? (pos.executedPosPct ?? pos.totalPosPct) : null;
  const posTier = pos ? getPositionTierMeta(posExecPct, pos.positionTier, lang) : null;
  const posDelta =
    pos && pos.prevTotalPosPct != null && Number.isFinite(pos.prevTotalPosPct) && posExecPct != null
      ? posExecPct - pos.prevTotalPosPct
      : null;

  const stTemp =
    st?.available && st.temperature != null && Number.isFinite(st.temperature) ? st.temperature : null;
  const stStateMeta = getStateMeta(st?.state, t, lang);
  const relayGateClosed = market === 'CN' && Boolean(st && (st.relayGateOpen === false || st.numbExhaustion));
  const relayGateBadgeLabel =
    !st?.available || stTemp == null
      ? t('待核 · 暂关', 'Pending · Closed')
      : relayGateClosed
      ? st?.numbExhaustion || st?.relayBlockReason?.includes('阴跌')
        ? t('无量阴跌关闸', 'Low-Vol Drift Gate Closed')
        : st?.relayBlockReason?.includes('亏钱')
        ? t('亏钱拐点关闸', 'Loss-Effect Gate Closed')
        : t('接力关闸', 'Relay Gate Closed')
      : t('正常开放', 'Open');

  const activeCardDisplayName = getIndexDisplayName(activeCard?.id, activeCard?.name, lang) || t('当前宽基', 'Selected Index');

  const renderFactorBarRow = (
    code: string,
    title: string,
    weightText: string,
    score: number | null,
    contrib: number | null,
    barColor: string,
    missingNote?: string
  ) => {
    const isMissing = score == null || !Number.isFinite(score);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 11 }}>
          <span style={{ color: 'var(--text-secondary)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <strong className="mono" style={{ color: isMissing ? 'var(--text-muted)' : barColor }}>
              {code}
            </strong>
            <span>{title}</span>
            <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
              {weightText}
            </span>
          </span>
          {isMissing ? (
            <span
              className="badge badge-muted"
              style={{ fontSize: 10, padding: '0 5px' }}
              title={missingNote || t('缺少有效成分数据，暂不估算', 'Missing valid constituent data; left pending without fabrication')}
            >
              {t('待补', 'Pending')}
            </span>
          ) : (
            <span className="mono num" style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>
              {fmtNum(score, 1)}{' '}
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: pctColor(contrib),
                }}
              >
                ({t('贡献', 'Contrib')} {fmtSigned(contrib, 1)})
              </span>
            </span>
          )}
        </div>
        <div className="mt-pbf-track">
          <span className="mt-pbf-midtick" />
          {!isMissing && (
            <div
              className="mt-meter-fill"
              style={{
                width: `${Math.max(2, Math.min(100, score))}%`,
                background: barColor,
              }}
            />
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="cockpit-sheet mt-section mt-dual-bar">
      {/* Column 1: Selected Index Hero Readout + Orthogonal P / B / F Breakdown */}
      {currentReading ? (
        <div className="mt-dual-cell">
          <IntradayReading
            name={selectedName + t(' · 温度分项', ' · Temp Breakdown')}
            row={currentReading}
            snapshot={liveSnapshot}
            detail
            previousT={latestDaily ? { date: latestDaily.date, value: latestDaily.temperature } : null}
          />
        </div>
      ) : (
        <div className="mt-dual-cell">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <Thermometer size={14} color="var(--amber)" />
              <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)' }}>
                {activeCardDisplayName} · {t('温度分项拆解', 'Temperature Breakdown')}
              </span>
              <ModuleHelp topic="temperatureT" />
              <span
                className="badge"
                style={{ background: basisMeta.bg, color: basisMeta.color, fontSize: 10, fontWeight: 700 }}
                title={
                  coverageText
                    ? t(
                        `有效成分覆盖 ${coverageText} (${Math.round((activeCard?.factorCoverage?.ratio || 0) * 100)}%)`,
                        `Valid constituent coverage ${coverageText} (${Math.round((activeCard?.factorCoverage?.ratio || 0) * 100)}%)`
                      )
                    : basisMeta.label
                }
              >
                {basisMeta.label}
                {coverageText ? ` · ${coverageText}` : ''}
              </span>
              {tempSensitivityBand && (
                <span
                  className="badge mono"
                  style={{
                    background: tempSensitivityBand.crossesTier
                      ? 'color-mix(in srgb, var(--amber) 14%, var(--bg-soft))'
                      : 'color-mix(in srgb, var(--teal) 10%, var(--bg-soft))',
                    color: tempSensitivityBand.crossesTier ? 'var(--amber)' : 'var(--teal)',
                    fontSize: 10,
                    fontWeight: 700,
                  }}
                  title={t(
                    '仅按缺失维度极端值 [10, 90] 估算敏感性区间，绝不改变原温度 T 与 V2 仓位模型计算',
                    'Estimates sensitivity band using [10, 90] extremes for missing inputs only; never alters official T or v2 position calculations.'
                  )}
                >
                  {tempSensitivityBand.summary}
                </span>
              )}
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              {tempZoneMeta && (
                <span className="badge" style={{ background: tempZoneMeta.bg, color: tempZoneMeta.color, fontSize: 10, fontWeight: 700 }}>
                  {tempZoneMeta.label}
                </span>
              )}
              <span className="badge" style={{ background: mktStateMeta.bg, color: mktStateMeta.color, fontSize: 10 }}>
                {mktStateMeta.label}
              </span>
            </div>
          </div>
          {activeCard && <QuoteFreshness market={activeCard.market} date={activeCard.sparkline.at(-1)?.date} meta={activeCard} />}

          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(98px, auto) minmax(0, 1fr)', gap: 14, alignItems: 'center' }}>
            {/* Large Hero Readout */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, borderRight: '1px solid var(--border)', paddingRight: 12 }}>
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {hasFullBF ? t('综合温度 T', 'Composite Temp T') : t('指数价格强度 P', 'Index Price Strength P')}
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
                <span className="mono num" style={{ fontSize: 30, fontWeight: 800, color: getTempColor(mktTemp), lineHeight: 1.05 }}>
                  {mktTemp != null ? fmtNum(mktTemp, 1) : '--'}
                </span>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>°</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11 }}>
                <span style={{ color: 'var(--text-muted)' }}>{t('日变', '1D Δ')}</span>
                {mktDeltaBroken ? (
                  <span
                    className="mono"
                    title={t('口径切换日中断单日温差', '1D delta paused on basis shift day')}
                    style={{
                      color: 'var(--text-muted)',
                      borderBottom: '1px dashed var(--text-muted)',
                      cursor: 'help',
                      fontWeight: 700,
                    }}
                  >
                    —
                  </span>
                ) : (
                  <span className="mono num" style={{ fontWeight: 700, color: pctColor(mktDelta) }}>
                    {fmtSigned(mktDelta, 1)}
                  </span>
                )}
              </div>
              {netContribVs50 != null && (
                <div className="mono num" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                  {t('较50分', 'vs 50')} {fmtSigned(netContribVs50, 1)}
                </div>
              )}
            </div>

            {/* Orthogonal P / B / F Progress Bars + Contributions */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7, minWidth: 0 }}>
              {renderFactorBarRow(
                'P',
                t('价格强度', 'Price Strength'),
                hasFullBF ? '45%' : isPartialB ? '56.3%' : isPartialF ? '69.2%' : t('100%代理', '100% Proxy'),
                pScore,
                contribP,
                'var(--navy)'
              )}
              {renderFactorBarRow(
                'B',
                t('个股广度', 'Breadth'),
                isPartialB ? '43.8%' : '35%',
                hasFullBF || isPartialB ? bScore : null,
                hasFullBF || isPartialB ? contribB : null,
                'var(--teal)',
                activeCard?.breadthStatus === 'timeout'
                  ? t('广度引擎本次计算超时，请点击刷新重试', 'Breadth computation timed out; retry refresh')
                  : coverageText
                  ? t(
                      `当前有效成分覆盖 ${coverageText}，未达 85% 覆盖门禁，保留待补不造假数`,
                      `Current coverage ${coverageText} is below the 85% threshold; left pending without fabrication`
                    )
                  : t('暂无完整成分广度档案，保留待补不造假数', 'No complete constituent breadth archive; left pending without fabrication')
              )}
              {renderFactorBarRow(
                'F',
                t('成交参与', 'Participation'),
                isPartialF ? '30.8%' : '20%',
                hasFullBF || isPartialF ? fScore : null,
                hasFullBF || isPartialF ? contribF : null,
                'var(--amber)',
                activeCard?.breadthStatus === 'timeout'
                  ? t('广度/成交参与计算超时，请点击刷新重试', 'Participation computation timed out; retry refresh')
                  : t('缺少高覆盖率个股成交数据，保留待补不造假数', 'Missing high-coverage constituent turnover data; left pending without fabrication')
              )}
            </div>
          </div>

          <div
            style={{
              marginTop: 8,
              paddingTop: 6,
              borderTop: '1px solid var(--border)',
              fontSize: 10.5,
              color: 'var(--text-muted)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            {hasFullBF ? (
              <span>
                {useAnchoredClose && dr?.mode === 'last_confirmed_close'
                  ? t(
                      `主读数锚定最近三因子收盘（${dr.date}）；最新价格代理 P=${fmtNum(dr.livePriceP, 1)}（${dr.liveDate || ''} 待成分同步）`,
                      `Anchored to last full 3-factor close (${dr.date}); latest price-only P=${fmtNum(dr.livePriceP, 1)} (${dr.liveDate || ''} awaiting constituent sync)`
                    )
                  : t(
                      '正交合成：T = 0.45P + 0.35B + 0.20F（三项贡献之和 = T − 50）',
                      'Orthogonal Composite: T = 0.45P + 0.35B + 0.20F (Sum of contributions = T − 50)'
                    )}
              </span>
            ) : isPartialB ? (
              <span>
                {t(
                  '部分因子展示（P+B 归一化，F 待补）：广度 B 已达 85% 覆盖，仓位模型仍要求三因子全齐',
                  'Partial factors (P+B renormalized, F pending): breadth B ≥85%; formal sizing still requires all 3 factors'
                )}
              </span>
            ) : isPartialF ? (
              <span>
                {t(
                  '部分因子展示（P+F 归一化，B 待补）：成交参与 F 已达 85% 覆盖，仓位模型仍要求三因子全齐',
                  'Partial factors (P+F renormalized, B pending): flow F ≥85%; formal sizing still requires all 3 factors'
                )}
              </span>
            ) : activeCard?.breadthStatus === 'timeout' ? (
              <span style={{ color: 'var(--amber)', fontWeight: 600 }}>
                {t('广度计算本次超时（非缺库），已暂降级为价格代理 P，建议点击右上角「刷新数据」重试', 'Breadth query timed out (not missing DB); showing price proxy P, please refresh')}
              </span>
            ) : (
              <span>
                {t('价格代理：仅以指数价格强度 P 度量，B/F 保留待补', 'Price Proxy: measured by index price strength P only; B/F pending')}
                {coverageText ? t(`（当前覆盖 ${coverageText}）`, ` (Coverage ${coverageText})`) : ''}
              </span>
            )}
            {hasFullBF && market !== 'CN' && (
              <span>{t('海外成分成交额可能按收盘价 × 成交量估算', 'Overseas constituent turnover may be estimated as close × volume')}</span>
            )}
            {activeCard?.basisSwitched && (
              <span style={{ color: 'var(--amber)', fontWeight: 600 }} title={t('口径切换日中断单日温差', '1D delta paused on basis shift day')}>
                {t('口径切换日已重置温差与连续确认', 'Basis shift day reset 1D delta & confirmation streak')}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Column 2: Short-Term Sentiment S & Independent Relay Gate (CN) / Honest N/A (US & HK) */}
      <div className="mt-dual-cell">
        {market === 'CN' ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Compass size={14} color="var(--violet)" />
                {t('A股短线情绪温度 S', 'CN Short-Term Sentiment S')}
                <ModuleHelp topic="temperatureS" />
              </span>
              <span
                className={`badge ${
                  !st?.available || stTemp == null
                    ? 'badge-muted'
                    : relayGateClosed
                    ? 'badge-crimson'
                    : 'badge-teal'
                }`}
                style={{ fontSize: 10, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 3 }}
                title={t(
                  '接力开关与 S 原分解耦：关闸仅将新增接力置 0，不改 S 原分且不清零趋势底仓',
                  'Relay gate is decoupled from raw S score: closing sets new relay quota to 0 without altering raw S or clearing trend core.'
                )}
              >
                {relayGateClosed || stTemp == null ? <Lock size={10} /> : <Unlock size={10} />}
                {t('接力开关：', 'Relay Gate: ')}
                {relayGateBadgeLabel}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                <span className="mono num" style={{ fontSize: 24, fontWeight: 800, color: getTempColor(stTemp), lineHeight: 1.05 }}>
                  {stTemp != null ? `${fmtNum(stTemp, 1)}°` : '—'}
                </span>
                {stTemp != null && st?.delta != null && Number.isFinite(st.delta) && (
                  <span className="mono num" style={{ fontSize: 11.5, fontWeight: 600, color: pctColor(st.delta) }}>
                    {fmtSigned(st.delta, 1)}
                  </span>
                )}
              </div>
              <span className="badge" style={{ background: stStateMeta.bg, color: stStateMeta.color, fontSize: 10 }}>
                {stTemp != null ? stStateMeta.label : t('待采集', 'Pending')}
              </span>
            </div>

            <div className="mt-meter-track" style={{ marginTop: 6 }}>
              {stTemp != null && (
                <div
                  className="mt-meter-fill"
                  style={{
                    width: `${Math.max(2, Math.min(100, stTemp))}%`,
                    background: 'var(--violet)',
                  }}
                />
              )}
            </div>

            {relayGateClosed ? (
              <div
                style={{
                  marginTop: 7,
                  padding: '6px 8px',
                  borderRadius: 'var(--radius-xs)',
                  background: 'color-mix(in srgb, var(--crimson) 9%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--crimson) 32%, transparent)',
                  fontSize: 11,
                  color: 'var(--crimson)',
                  lineHeight: 1.45,
                  fontWeight: 600,
                }}
              >
                <div>{st?.relayBlockReason || t('命中亏钱拐点或无量阴跌拦截', 'Triggered loss-effect or low-volume drift block')}</div>
                <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--text-secondary)', marginTop: 2 }}>
                  {t(
                    '关闸仅将新增接力额度置 0，不改 S 原分且不清零趋势底仓。',
                    'Gate closure zeroes new relay quota only; raw S score and trend core remain untouched.'
                  )}
                </div>
              </div>
            ) : (
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.45, marginTop: 6 }}>
                <strong style={{ color: 'var(--navy)' }}>
                  {st?.dualDivergenceLabel || t('双轨温度同步观测中', 'Dual-Track Temperature Active')}
                </strong>
                {st?.dualDivergenceNote ? ` · ${st.dualDivergenceNote}` : ''}
              </div>
            )}

            {st?.available && (
              <div
                className="mono num"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '3px 10px',
                  marginTop: 7,
                  paddingTop: 6,
                  borderTop: '1px solid var(--border)',
                  fontSize: 10.5,
                  color: 'var(--text-muted)',
                }}
              >
                <span>
                  {t('涨停', 'Limit+')} <strong style={{ color: upColor }}>{st.ztCount ?? '--'}</strong>
                </span>
                <span>
                  {t('跌停', 'Limit-')} <strong style={{ color: downColor }}>{st.dtCount ?? '--'}</strong>
                </span>
                <span>
                  {t('炸板率', 'Break%')}{' '}
                  <strong style={{ color: (st.burstRatePct ?? 0) >= 35 ? 'var(--crimson)' : 'var(--text)' }}>
                    {st.burstRatePct != null ? `${st.burstRatePct.toFixed(1)}%` : '--'}
                  </strong>
                </span>
                <span>
                  {t('高标', 'Max Streak')}{' '}
                  <strong style={{ color: 'var(--text)' }}>
                    {st.maxBoard ?? '--'}
                    {t('板', 'B')}
                  </strong>
                </span>
                {st.yestZtMedianPct != null && (
                  <span>
                    {t('昨板溢价', 'Prev LU Prem')}{' '}
                    <strong style={{ color: pctColor(st.yestZtMedianPct) }}>{fmtSigned(st.yestZtMedianPct, 2, '%')}</strong>
                  </span>
                )}
                {(st.qPrem != null || st.qPromo != null) && (
                  <span
                    title={t(
                      'S 四项分位：昨板溢价(35%) / 晋级(25%) / 涨停(20%) / 跌停反向(20%)',
                      'S 4 Percentiles: Prev LU Prem (35%) / Promo (25%) / Limit-Up (20%) / Inv Limit-Down (20%)'
                    )}
                  >
                    {t('分位', 'Pctiles')} {fmtNum(st.qPrem, 0)}/{fmtNum(st.qPromo, 0)}/{fmtNum(st.qZt, 0)}/{fmtNum(st.qDt, 0)}
                  </span>
                )}
              </div>
            )}

            {st?.pendingNote && (
              <div style={{ fontSize: 10, color: 'var(--amber)', marginTop: 4 }}>{st.pendingNote}</div>
            )}
          </>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7, justifyContent: 'center', height: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Compass size={14} color="var(--text-muted)" />
                {t('短线接力情绪', 'Short-Term Relay Sentiment')}
              </span>
              <span className="badge badge-muted" style={{ fontSize: 10 }}>
                {t('不适用', 'N/A')}
              </span>
            </div>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
              {t('短线接力情绪：不适用（仅适用于 A 股涨跌停生态）', 'Short-Term Relay Sentiment: N/A (CN A-share limit-up ecosystem only)')}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.55 }}>
              {market === 'US'
                ? t(
                    '美股不设日内涨跌停连板接力机制，短线博弈仓位自动设为不适用（0%），仅独立依据本地市场温度与波动率预算评估趋势底仓。',
                    'US equities have no daily price-limit relay mechanism; short-term tactical allocation defaults to N/A (0%), evaluating trend core via local market temperature and volatility budget only.'
                  )
                : t(
                    '港股不设日内涨跌停连板接力机制，短线博弈仓位自动设为不适用（0%），仅独立依据本地市场温度与波动率预算评估趋势底仓。',
                    'HK equities have no daily price-limit relay mechanism; short-term tactical allocation defaults to N/A (0%), evaluating trend core via local market temperature and volatility budget only.'
                  )}
            </div>
          </div>
        )}
      </div>

      {/* Column 3: Today Position Quick Card (5-Tier Color Synced, Clickable -> SubView 2) */}
      <div className="mt-dual-cell mt-dual-pos-cta">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Gauge size={14} color={posTier?.color || 'var(--navy)'} />
            {pos?.positionBasis === 'price_proxy' ? t('价格代理仓位试算', 'Price-proxy position estimate')
              : pos?.positionBasis === 'model' ? t('模型仓位试算', 'Model position estimate') : t('参考仓位', 'Ref Position')}
            {pos?.confirmedPositionDate ? ` · ${t('收盘', 'Close')} ${pos.confirmedPositionDate}` : ''}
            <ModuleHelp topic="position" />
          </span>
          <button
            type="button"
            className="mt-open-position"
            onClick={() => onJumpToPosition(market, activeCard?.id)}
            title={t(
              '点击进入「大盘与仓位」查看 5 档多色仓位匹配图与历史回放',
              'Open "Index & Position" for 5-tier position matching chart and historical replay'
            )}
          >
            {t('大盘与仓位', 'Index & Pos')} <ArrowRight size={12} />
          </button>
        </div>

        {pos && posExecPct != null && posTier ? (
          <>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
              <span className="mono num" style={{ fontSize: 28, fontWeight: 800, color: posTier.color, lineHeight: 1.08 }}>
                {fmtPosPct(posExecPct)}
              </span>
              <span
                className="badge"
                style={{
                  background: `color-mix(in srgb, ${posTier.color} 14%, transparent)`,
                  color: posTier.color,
                  fontSize: 10.5,
                  fontWeight: 700,
                }}
              >
                {posTier.shortLabel}
              </span>
              {posDelta != null && (
                <span
                  className="mono num"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: Math.abs(posDelta) >= 0.005 ? posTier.color : 'var(--text-muted)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 1,
                  }}
                >
                  {posDelta >= 0.005 ? <ArrowUpRight size={13} /> : posDelta <= -0.005 ? <ArrowDownRight size={13} /> : <Minus size={12} />}
                  {Math.abs(posDelta) >= 0.005 ? fmtSignedPosDelta(posDelta) : t('持平', 'Flat')}
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 7, flexWrap: 'wrap' }}>
              <span className="badge badge-navy" style={{ fontSize: 10 }}>
                {translateRegimeName(pos.regimeId, pos.regimeName || pos.regimeLabel, lang)}
              </span>
              {pos.bindingConstraint && (
                <span className="badge badge-muted" style={{ fontSize: 10 }}>
                  {t('约束：', 'Cap: ')}
                  {pos.bindingConstraint}
                </span>
              )}
              {pos.rebalanceTriggered !== undefined && (
                <span className={`badge ${pos.rebalanceTriggered ? 'badge-amber' : 'badge-muted'}`} style={{ fontSize: 10 }}>
                  {pos.rebalanceTriggered ? t('今日调仓', 'Rebalanced Today') : t('5%缓冲带维持', '5% Deadband Hold')}
                </span>
              )}
            </div>

            <div className="mono num" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 6 }}>
              {t('趋势底仓', 'Trend Core')} <strong>{Math.round(pos.trendCorePosPct)}%</strong> · {t('短线博弈', 'Short-Term')}{' '}
              {market !== 'CN' || pos.shortTermApplicable === false ? (
                <span style={{ color: 'var(--text-muted)' }}>{t('不适用', 'N/A')}</span>
              ) : pos.relayGateOpen === false ? (
                <span style={{ color: 'var(--crimson)' }}>{t('0% (关闸)', '0% (Closed)')}</span>
              ) : (
                <strong>{Math.round(pos.shortTermPosPct)}%</strong>
              )}
            </div>

            <div className="mt-split-bar" style={{ marginTop: 6 }}>
              <div style={{ width: `${Math.max(0, Math.min(100, pos.trendCorePosPct))}%`, background: 'var(--navy)' }} />
              {market === 'CN' && pos.shortTermApplicable !== false && (
                <div style={{ width: `${Math.max(0, Math.min(100, pos.shortTermPosPct))}%`, background: 'var(--amber)' }} />
              )}
            </div>

            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6, lineHeight: 1.45 }}>
              {pos.actionHint}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 12 }}>
            {t(
              '点击切换至「大盘与仓位」查看 5 档仓位热力色带与波动率预算测算',
              'Click to open "Index & Position" for 5-tier position ribbon and volatility budget analysis'
            )}
          </div>
        )}
      </div>
    </div>
  );
};
