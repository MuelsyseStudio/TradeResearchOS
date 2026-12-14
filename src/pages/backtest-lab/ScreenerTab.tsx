import React, { useMemo } from 'react';
import { ArrowRight, Loader2, Maximize2, Plus, Search, ShieldCheck, X } from 'lucide-react';
import { api } from '../../api';
import { CustomizableQuoteTable, formatQuotePctCell } from '../../components/CustomizableQuoteTable';
import { FrozenRankingPanel } from '../../components/Phase2QuantPanels';
import { IS_COMMERCIAL_EDITION } from '../../config/edition';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  QuantFactorDef,
  QuantScreenerItem,
  QuantScreenerResponse,
} from '../../types';
import type { ForwardReturnItem, QuoteColumnDef } from '../../types-v4';
import { getFactorName, UNIVERSE_OPTIONS_BY_MARKET } from './backtestHelpers';

export interface ScreenerTabProps {
  workspaceRoot: string;
  isReplaying: boolean;
  isReplayingRef: React.MutableRefObject<boolean>;
  asOfDate: string | null;
  asOfDateRef: React.MutableRefObject<string | null>;
  normalizedReplayCutoff: string;
  researchInstaller: boolean;
  defaultCnLivePages: number;
  scrMarket: 'CN' | 'US';
  setScrMarket: (mk: 'CN' | 'US') => void;
  scrSourceMode: 'auto' | 'duckdb' | 'live';
  setScrSourceMode: (mode: 'auto' | 'duckdb' | 'live') => void;
  effectiveScrSourceMode: 'auto' | 'duckdb' | 'live';
  scrUniverseId: string;
  setScrUniverseId: (id: string) => void;
  scrFactorWeights: Record<string, number>;
  setScrFactorWeights: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  scrFactorToAdd: string;
  setScrFactorToAdd: (fid: string) => void;
  scrNeutralizeIndustry: boolean;
  setScrNeutralizeIndustry: (v: boolean) => void;
  scrNeutralizeSize: boolean;
  setScrNeutralizeSize: (v: boolean) => void;
  scrMaxPe: string;
  setScrMaxPe: (v: string) => void;
  scrMaxPb: string;
  setScrMaxPb: (v: string) => void;
  scrMinRoe: string;
  setScrMinRoe: (v: string) => void;
  scrMinRevYoy: string;
  setScrMinRevYoy: (v: string) => void;
  scrIndustry: string;
  setScrIndustry: (v: string) => void;
  scrRequireMaBull: boolean;
  setScrRequireMaBull: (v: boolean) => void;
  scrExcludeSt: boolean;
  setScrExcludeSt: (v: boolean) => void;
  scrMinListDays: string;
  setScrMinListDays: (v: string) => void;
  scrMinAmtWan: string;
  setScrMinAmtWan: (v: string) => void;
  liveMinPrice: string;
  setLiveMinPrice: (v: string) => void;
  liveMaxPrice: string;
  setLiveMaxPrice: (v: string) => void;
  liveMinPct: string;
  setLiveMinPct: (v: string) => void;
  liveMaxPct: string;
  setLiveMaxPct: (v: string) => void;
  liveMinVolRatio: string;
  setLiveMinVolRatio: (v: string) => void;
  liveSortBy: string;
  setLiveSortBy: (v: string) => void;
  liveStrategyId: string;
  setLiveStrategyId: (v: string) => void;
  liveSignalFilter: 'any' | 'buy_recent' | 'in_position';
  setLiveSignalFilter: (v: 'any' | 'buy_recent' | 'in_position') => void;
  liveMaxPages: number;
  setLiveMaxPages: (v: number) => void;
  liveScreening: boolean;
  setLiveScreening: (v: boolean) => void;
  safeLiveScanMeta: QuantScreenerResponse | null;
  setLiveScanMeta: (v: QuantScreenerResponse | null) => void;
  liveScreenedItems: QuantScreenerItem[];
  publishedStrategies: any[];
  pfFactors: QuantFactorDef[];
  factorMetaMap: Map<string, QuantFactorDef>;
  canComputeScreenerForwardReturns: boolean;
  showForwardReturnsEffective: boolean;
  setShowScreenerForwardReturns: React.Dispatch<React.SetStateAction<boolean>>;
  loadingForwardReturns: boolean;
  forwardReturnMap: Record<string, ForwardReturnItem>;
  screenReqIdRef: React.MutableRefObject<number>;
  buildScreenerSharedSpec: () => Record<string, any>;
  sanitizeUiJobText: (raw: string | null | undefined) => string;
  onRunLiveScreener: () => void;
  onTransferScreenerRulesToPanelBacktest: () => void;
  onOpenFullscreenStock?: (secidOrQuery: string) => void;
  onStartFundamentalsSync: () => Promise<void>;
  onToast: (msg: string) => void;
}

export const ScreenerTab: React.FC<ScreenerTabProps> = ({
  workspaceRoot,
  isReplaying,
  isReplayingRef,
  asOfDate,
  asOfDateRef,
  normalizedReplayCutoff,
  researchInstaller,
  defaultCnLivePages,
  scrMarket,
  setScrMarket,
  setScrSourceMode,
  effectiveScrSourceMode,
  scrUniverseId,
  setScrUniverseId,
  scrFactorWeights,
  setScrFactorWeights,
  scrFactorToAdd,
  setScrFactorToAdd,
  scrNeutralizeIndustry,
  setScrNeutralizeIndustry,
  scrNeutralizeSize,
  setScrNeutralizeSize,
  scrMaxPe,
  setScrMaxPe,
  scrMaxPb,
  setScrMaxPb,
  scrMinRoe,
  setScrMinRoe,
  scrMinRevYoy,
  setScrMinRevYoy,
  scrIndustry,
  setScrIndustry,
  scrRequireMaBull,
  setScrRequireMaBull,
  scrExcludeSt,
  setScrExcludeSt,
  scrMinListDays,
  setScrMinListDays,
  scrMinAmtWan,
  setScrMinAmtWan,
  liveMinPrice,
  setLiveMinPrice,
  liveMaxPrice,
  setLiveMaxPrice,
  liveMinPct,
  setLiveMinPct,
  liveMaxPct,
  setLiveMaxPct,
  liveMinVolRatio,
  setLiveMinVolRatio,
  liveSortBy,
  setLiveSortBy,
  liveStrategyId,
  setLiveStrategyId,
  liveSignalFilter,
  setLiveSignalFilter,
  liveMaxPages,
  setLiveMaxPages,
  liveScreening,
  setLiveScreening,
  safeLiveScanMeta,
  setLiveScanMeta,
  liveScreenedItems,
  publishedStrategies,
  pfFactors,
  factorMetaMap,
  canComputeScreenerForwardReturns,
  showForwardReturnsEffective,
  setShowScreenerForwardReturns,
  loadingForwardReturns,
  forwardReturnMap,
  screenReqIdRef,
  buildScreenerSharedSpec,
  sanitizeUiJobText,
  onRunLiveScreener,
  onTransferScreenerRulesToPanelBacktest,
  onOpenFullscreenStock,
  onStartFundamentalsSync,
  onToast,
}) => {
  const { lang, t, pctColor, upColor, downColor, formatYi } = useI18n();
  const replayLabel = asOfDate || t('回溯中', 'Replaying');

  const screenerColumns = useMemo<QuoteColumnDef<QuantScreenerItem>[]>(() => {
    return [
      {
        key: 'rank',
        label: t('排名', 'Rank'),
        category: 'quote',
        align: 'left',
        width: 56,
        minWidth: 50,
        sortable: true,
        sortValue: (it) => it.rank ?? 99999,
        render: (it) => (
          <span className="mono" style={{ fontWeight: 700, color: (it.rank ?? 99) <= 5 ? 'var(--navy)' : 'var(--text-muted)' }}>
            #{it.rank ?? '—'}
          </span>
        ),
      },
      {
        key: 'name',
        label: t('标的 (点击全屏研报/K线)', 'Security (Click for Research/K-Line)'),
        category: 'quote',
        align: 'left',
        minWidth: 150,
        sortable: true,
        sortValue: (it) => it.name,
        render: (it) => (
          <button
            type="button"
            disabled={isReplaying}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              textAlign: 'left',
              cursor: !isReplaying && onOpenFullscreenStock ? 'pointer' : 'default',
              fontFamily: 'inherit',
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (!isReplaying) onOpenFullscreenStock?.(it.secid || it.symbol);
            }}
          >
            <strong style={{ color: 'var(--navy)' }}>{it.name}</strong>{' '}
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {it.symbol}
            </span>
          </button>
        ),
      },
      {
        key: 'industry',
        label: t('行业', 'Industry'),
        category: 'quote',
        align: 'left',
        minWidth: 96,
        sortable: true,
        sortValue: (it) => it.industry || it.sector || '',
        render: (it) => <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{it.industry || it.sector || '—'}</span>,
      },
      {
        key: 'pricePct',
        label: t('现价 / 涨跌', 'Price / Chg'),
        category: 'quote',
        align: 'right',
        minWidth: 96,
        sortable: true,
        sortValue: (it) => it.pct ?? null,
        render: (it) => {
          const isUsItem = (it.market || safeLiveScanMeta?.market || scrMarket) === 'US';
          const priceSym = isUsItem ? '$' : '¥';
          const px = it.close ?? it.price;
          return (
            <div className="mono num">
              <div style={{ fontWeight: 700 }}>{px != null && Number.isFinite(Number(px)) ? `${priceSym}${Number(px).toFixed(2)}` : '—'}</div>
              <div style={{ fontSize: 11 }}>{formatQuotePctCell(it.pct, t('暂无涨跌幅', 'N/A'))}</div>
            </div>
          );
        },
      },
      {
        key: 'pePb',
        label: 'PE / PB',
        category: 'valuation',
        align: 'right',
        minWidth: 88,
        sortable: true,
        sortValue: (it) => it.peTtm ?? null,
        render: (it) => {
          const pbVal = it.pbMrq ?? it.pb;
          return (
            <div className="mono num" style={{ fontSize: 11.5 }}>
              <div>PE {it.peTtm != null && Number.isFinite(Number(it.peTtm)) ? Number(it.peTtm).toFixed(1) : '—'}</div>
              <div style={{ color: 'var(--text-muted)' }}>
                PB {pbVal != null && Number.isFinite(Number(pbVal)) ? Number(pbVal).toFixed(2) : '—'}
              </div>
            </div>
          );
        },
      },
      {
        key: 'roeRev',
        label: t('ROE / 营收增速', 'ROE / Rev YoY'),
        category: 'valuation',
        align: 'right',
        minWidth: 102,
        sortable: true,
        sortValue: (it) => it.roePct ?? null,
        render: (it) => (
          <div className="mono num" style={{ fontSize: 11.5 }}>
            <div>{it.roePct != null && Number.isFinite(Number(it.roePct)) ? `${Number(it.roePct).toFixed(1)}%` : '—'}</div>
            <div style={{ color: 'var(--text-muted)' }}>
              {it.revYoyPct != null && Number.isFinite(Number(it.revYoyPct))
                ? `${Number(it.revYoyPct) >= 0 ? '+' : ''}${Number(it.revYoyPct).toFixed(1)}%`
                : '—'}
            </div>
          </div>
        ),
      },
      {
        key: 'scoreAmt',
        label: t('综合得分 / 成交额', 'Score / Turnover'),
        category: 'flow',
        align: 'right',
        minWidth: 118,
        sortable: true,
        sortValue: (it) => it.compositeScore ?? null,
        render: (it) => {
          const isUsItem = (it.market || safeLiveScanMeta?.market || scrMarket) === 'US';
          const amtYi = it.amountYi != null ? Number(it.amountYi) : it.amount ? Number(it.amount) / 1e8 : null;
          return (
            <div className="mono num">
              {it.compositeScore != null && Number.isFinite(Number(it.compositeScore)) ? (
                <div style={{ fontWeight: 800, color: pctColor(Number(it.compositeScore)) }}>
                  {it.compositeScore >= 0 ? '+' : ''}
                  {Number(it.compositeScore).toFixed(3)}
                </div>
              ) : (
                <div style={{ color: 'var(--text-muted)' }}>—</div>
              )}
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {amtYi != null && Number.isFinite(amtYi)
                  ? lang === 'en'
                    ? `${isUsItem ? '$' : '¥'}${formatYi(amtYi)}`
                    : `${amtYi.toFixed(2)}${isUsItem ? '亿$' : '亿'}`
                  : '—'}
              </div>
            </div>
          );
        },
      },
      {
        key: 'factorReason',
        label: t('因子拆解 / 理由', 'Factor Breakdown / Reason'),
        category: 'signal',
        align: 'left',
        minWidth: 185,
        sortable: false,
        render: (it) => {
          const topFactors =
            it.factorScores && typeof it.factorScores === 'object'
              ? Object.entries(it.factorScores)
                  .filter(([, v]) => v !== null && v !== undefined && Number.isFinite(Number(v)))
                  .slice(0, 3)
              : [];
          return (
            <div style={{ fontSize: 11.5 }}>
              {topFactors.length > 0 && (
                <div className="mono" style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 2 }}>
                  {topFactors.map(([fk, fv]) => (
                    <span
                      key={fk}
                      style={{
                        padding: '1px 5px',
                        borderRadius: 4,
                        background: 'var(--bg-soft)',
                        border: '1px solid var(--border)',
                        fontSize: 10.5,
                      }}
                    >
                      {fk}:{Number(fv) >= 0 ? '+' : ''}
                      {Number(fv).toFixed(2)}
                    </span>
                  ))}
                </div>
              )}
              {it.latestSignal ? (
                <span
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: it.latestSignal.side === 'BUY' ? upColor : downColor,
                    fontWeight: 600,
                  }}
                >
                  {it.latestSignal.side === 'BUY' ? t('策B', 'BUY') : t('策S', 'SELL')} (
                  {it.latestSignal.barsAgo === 0 ? t('今日', 'Today') : t(`${it.latestSignal.barsAgo}日前`, `${it.latestSignal.barsAgo}d ago`)})
                </span>
              ) : (
                <span style={{ color: 'var(--text-muted)' }}>{sanitizeUiJobText(it.reason) || '—'}</span>
              )}
            </div>
          );
        },
      },
      {
        key: 'actions',
        label: t('操作', 'Actions'),
        category: 'custom',
        align: 'center',
        width: 116,
        minWidth: 110,
        sortable: false,
        render: (it) => {
          const isUsItem = (it.market || safeLiveScanMeta?.market || scrMarket) === 'US';
          return (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'center' }}>
              {onOpenFullscreenStock && (
                <button
                  type="button"
                  className="cockpit-link-btn"
                  disabled={isReplaying}
                  style={{
                    color: isReplaying ? 'var(--text-muted)' : 'var(--navy)',
                    ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
                  }}
                  title={
                    isReplaying
                      ? t(`历史回溯态（${asOfDate}）下全屏深研已静默`, `Fullscreen research is muted in Replay Mode (${asOfDate})`)
                      : undefined
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!isReplaying) onOpenFullscreenStock(it.secid || it.symbol);
                  }}
                >
                  <Maximize2 size={11} /> {t('研报', 'Chart')}
                </button>
              )}
              <button
                type="button"
                className="cockpit-link-btn"
                disabled={isReplaying}
                style={isReplaying ? { color: 'var(--text-muted)', opacity: 0.45, cursor: 'not-allowed' } : undefined}
                title={
                  isReplaying
                    ? t(`历史回溯态（${replayLabel}）下禁止写入实时自选`, `Writing to watchlist is disabled in Replay Mode (${replayLabel})`)
                    : t('加入自选看板', 'Add to Watchlist')
                }
                onClick={async (e) => {
                  e.stopPropagation();
                  if (isReplayingRef.current) {
                    const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
                    onToast(
                      sanitizeUiJobText(
                        t(`历史回溯态（${cutoff}）下禁止写入实时自选`, `Writing to live watchlist is disabled in Replay Mode (${cutoff})`)
                      )
                    );
                    return;
                  }
                  try {
                    await api.addWatchlistItem(
                      {
                        secid: it.secid || it.symbol,
                        code: it.code || String(it.symbol || '').replace(/\.(SH|SZ|BJ|US)$/i, ''),
                        secuCode: it.symbol,
                        name: it.name,
                        marketKind: isUsItem ? 'US' : 'CN',
                        currency: isUsItem ? 'USD' : 'CNY',
                        group: t('多因子选股', 'Multi-Factor Screener'),
                      },
                      true
                    );
                    onToast(sanitizeUiJobText(t(`已将 ${it.name} (${it.symbol}) 加入自选看板`, `Added ${it.name} (${it.symbol}) to Watchlist`)));
                  } catch (err: any) {
                    onToast(sanitizeUiJobText(err?.message || t('加入自选失败', 'Failed to add to Watchlist')));
                  }
                }}
              >
                <Plus size={11} /> {t('自选', 'Watch')}
              </button>
            </div>
          );
        },
      },
    ];
  }, [
    lang,
    t,
    pctColor,
    upColor,
    downColor,
    formatYi,
    isReplaying,
    isReplayingRef,
    asOfDate,
    asOfDateRef,
    replayLabel,
    safeLiveScanMeta?.market,
    scrMarket,
    onOpenFullscreenStock,
    onToast,
    sanitizeUiJobText,
  ]);

  const screenerForwardExtraColumns = useMemo<QuoteColumnDef<QuantScreenerItem>[]>(() => {
    if (!showForwardReturnsEffective) return [];
    const lookupFr = (it: QuantScreenerItem): ForwardReturnItem | undefined => {
      const keyA = String(it.secid || '').trim();
      const keyB = String(it.symbol || '').trim();
      return (keyA && forwardReturnMap[keyA]) || (keyB && forwardReturnMap[keyB]) || undefined;
    };
    return [
      {
        key: 'next1ClosePct',
        label: t('次日', 'T+1 Close'),
        category: 'forward_return',
        align: 'right',
        minWidth: 74,
        defaultVisible: true,
        sortable: true,
        sortValue: (it) => lookupFr(it)?.next1ClosePct ?? null,
        render: (it) => {
          const fr = lookupFr(it);
          return formatQuotePctCell(fr?.next1ClosePct, fr?.statusReason);
        },
      },
      {
        key: 'next1HighPct',
        label: t('次高', 'T+1 High'),
        category: 'forward_return',
        align: 'right',
        minWidth: 74,
        defaultVisible: true,
        sortable: true,
        sortValue: (it) => lookupFr(it)?.next1HighPct ?? null,
        render: (it) => {
          const fr = lookupFr(it);
          return formatQuotePctCell(fr?.next1HighPct, fr?.statusReason);
        },
      },
      {
        key: 'next5ClosePct',
        label: t('次5日', 'T+5 Close'),
        category: 'forward_return',
        align: 'right',
        minWidth: 76,
        defaultVisible: true,
        sortable: true,
        sortValue: (it) => lookupFr(it)?.next5ClosePct ?? null,
        render: (it) => {
          const fr = lookupFr(it);
          return formatQuotePctCell(fr?.next5ClosePct, fr?.statusReason);
        },
      },
      {
        key: 'next5HighPct',
        label: t('次5高', 'T+5 High'),
        category: 'forward_return',
        align: 'right',
        minWidth: 76,
        defaultVisible: true,
        sortable: true,
        sortValue: (it) => lookupFr(it)?.next5HighPct ?? null,
        render: (it) => {
          const fr = lookupFr(it);
          return formatQuotePctCell(fr?.next5HighPct, fr?.statusReason);
        },
      },
    ];
  }, [showForwardReturnsEffective, forwardReturnMap, t]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
      {!isReplaying && effectiveScrSourceMode === 'duckdb' && (
        <FrozenRankingPanel key={workspaceRoot + scrMarket} spec={buildScreenerSharedSpec} />
      )}
      {isReplaying && <ReplayMuteNotice moduleName={t('实时全市场扫描', 'Live Full-Market Screener')} />}

      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group" style={{ flexWrap: 'wrap', gap: 10 }}>
            <h2 className="cockpit-sheet-title">{t('全市场多因子选股器 (CN / US)', 'Full-Market Multi-Factor Screener (CN / US)')}</h2>
            <div className="cockpit-action-group" role="group" aria-label={t('选股市场', 'Screener Market')}>
              {(['CN', 'US'] as const).map((mk) => (
                <button
                  key={mk}
                  type="button"
                  className="cockpit-seg-btn"
                  style={scrMarket === mk ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                  onClick={() => {
                    screenReqIdRef.current += 1;
                    setLiveScreening(false);
                    setScrMarket(mk);
                    setScrUniverseId(
                      researchInstaller && effectiveScrSourceMode === 'live' ? 'duckdb_all' : mk === 'US' ? 'us_sp500' : 'cn_hs300'
                    );
                    setLiveMaxPages(mk === 'US' ? 6 : defaultCnLivePages);
                    setScrMinAmtWan(mk === 'US' ? '1000' : '30000');
                    setLiveScanMeta(null);
                  }}
                >
                  {mk === 'CN' ? t('A 股 (CN)', 'China A (CN)') : t('美股 (US)', 'US (US)')}
                </button>
              ))}
            </div>

            <div className="cockpit-action-group" role="group" aria-label={t('数据源模式', 'Data Source Mode')}>
              {(
                [
                  ['auto', t('智能自动', 'Smart Auto')],
                  ['duckdb', t('本地历史时点多因子', 'Local PIT Multi-Factor')],
                  ['live', t('实时全市场多页扫描', 'Live Paginated Scan')],
                ] as const
              )
                .filter(([mode]) => !IS_COMMERCIAL_EDITION || mode === 'duckdb')
                .map(([mId, mLabel]) => {
                  const disabledByReplay = isReplaying && mId !== 'duckdb';
                  return (
                    <button
                      key={mId}
                      type="button"
                      className="cockpit-seg-btn"
                      disabled={disabledByReplay}
                      style={{
                        ...(effectiveScrSourceMode === mId ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined),
                        ...(disabledByReplay ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
                      }}
                      title={
                        disabledByReplay
                          ? t(`历史回溯态（${asOfDate}）下已静默，防当日行情串扰`, `Muted in Replay Mode (${asOfDate}) to prevent lookahead leakage`)
                          : undefined
                      }
                      onClick={() => {
                        if (disabledByReplay) return;
                        screenReqIdRef.current += 1;
                        setLiveScreening(false);
                        setScrSourceMode(mId);
                        setLiveScanMeta(null);
                      }}
                    >
                      {mLabel}
                    </button>
                  );
                })}
            </div>
          </div>

          <div className="cockpit-sheet-right" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={isReplaying}
              style={{
                borderColor: 'var(--navy)',
                color: 'var(--navy)',
                ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
              }}
              onClick={onTransferScreenerRulesToPanelBacktest}
              title={
                isReplaying
                  ? t(`历史回溯态（${replayLabel}）下已静默，防误写回测参数`, `Muted in Replay Mode (${replayLabel}) to avoid altering backtest params`)
                  : t(
                      '将筛选规则、因子权重与股票池带入回测，按历史调仓日重算。指数池优先使用历史成分，报告注明覆盖口径。',
                      'Carry filters, factor weights & universe into backtest, recomputing at each rebalance date. Historical constituents used where available.'
                    )
              }
            >
              <ArrowRight size={12} /> {t('转为私募动态调仓回测', 'Transfer to Dynamic Backtest')}
            </button>
            <button type="button" className="btn btn-primary btn-sm" disabled={liveScreening} onClick={onRunLiveScreener}>
              {liveScreening ? <Loader2 size={13} className="spin" /> : <Search size={13} />}
              {liveScreening ? t('扫描中...', 'Scanning...') : t('运行多因子选股', 'Run Screener')}
            </button>
          </div>
        </div>

        <div
          style={{
            padding: '6px 16px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--bg-soft)',
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            display: 'flex',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <span>
            <ShieldCheck size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
            {lang === 'en' ? (
              <>
                Transfers <b>filters, factor weights, and universe</b> to recompute selection on every historical rebalance date without lookahead. Import historical index constituent CSVs in Local Market Store; reports record the coverage basis.
              </>
            ) : (
              <>
                迁移<b>筛选规则、因子权重与股票池</b>，按历史调仓日重新选股，避免将今日赢家带入历史。可在「本地数据仓管理」导入历史指数成分 CSV，报告注明实际使用的成分口径。
              </>
            )}
          </span>
          {safeLiveScanMeta?.ok &&
            safeLiveScanMeta.dataSourceMode &&
            (() => {
              const actualScrAsOf = safeLiveScanMeta.asOfDate || null;
              const reqScrAsOf = safeLiveScanMeta.requestedAsOfDate || null;
              const scrDateDiffers = Boolean(actualScrAsOf && reqScrAsOf && actualScrAsOf !== reqScrAsOf);
              return (
                <span className="mono" style={{ color: safeLiveScanMeta.dataSourceMode === 'duckdb_pit' ? 'var(--emerald)' : 'var(--amber)' }}>
                  {t('当前口径：', 'Active Basis: ')}
                  {safeLiveScanMeta.dataSourceMode === 'duckdb_pit'
                    ? scrDateDiffers
                      ? t(`历史时点 (实际截面 ${actualScrAsOf} · 请求截止 ${reqScrAsOf})`, `PIT (Actual ${actualScrAsOf} · Req ${reqScrAsOf})`)
                      : t(
                          `历史时点 (${actualScrAsOf || reqScrAsOf || (isReplaying && asOfDate ? asOfDate : '最新')})`,
                          `PIT (${actualScrAsOf || reqScrAsOf || (isReplaying && asOfDate ? asOfDate : 'Latest')})`
                        )
                    : t(`实时多页扫描 (${safeLiveScanMeta.pagesFetched || 1}页)`, `Live Paginated (${safeLiveScanMeta.pagesFetched || 1} pages)`)}
                </span>
              );
            })()}
        </div>

        {effectiveScrSourceMode !== 'live' && (
          <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 700 }}>{t('横截面综合打分因子：', 'Cross-Sectional Scoring Factors:')}</span>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, cursor: 'pointer' }}>
                  <input type="checkbox" checked={scrNeutralizeIndustry} onChange={(e) => setScrNeutralizeIndustry(e.target.checked)} />
                  {t('行业中性化', 'Industry Neutral')}
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, cursor: 'pointer' }}>
                  <input type="checkbox" checked={scrNeutralizeSize} onChange={(e) => setScrNeutralizeSize(e.target.checked)} />
                  {t('市值中性化', 'Size Neutral')}
                </label>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select
                  className="input"
                  style={{ width: 190, fontSize: 11.5 }}
                  value={scrFactorToAdd}
                  onChange={(e) => setScrFactorToAdd(e.target.value)}
                >
                  {pfFactors.map((f) => (
                    <option key={f.id} value={f.id}>
                      {getFactorName(f, f.id, lang)} ({f.id})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setScrFactorWeights((prev) => ({ ...prev, [scrFactorToAdd]: prev[scrFactorToAdd] ?? 0.25 }))}
                >
                  <Plus size={11} /> {t('加因子', 'Add Factor')}
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {Object.entries(scrFactorWeights).map(([fid, w]) => (
                <span
                  key={fid}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '3px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-soft)',
                    fontSize: 11.5,
                  }}
                >
                  <span>{getFactorName(factorMetaMap.get(fid), fid, lang)}</span>
                  <input
                    type="number"
                    step={0.05}
                    className="input mono"
                    style={{ width: 54, padding: '1px 4px', fontSize: 11 }}
                    value={w}
                    onChange={(e) => setScrFactorWeights((prev) => ({ ...prev, [fid]: Number(e.target.value) || 0 }))}
                  />
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'inline-flex' }}
                    onClick={() =>
                      setScrFactorWeights((prev) => {
                        const next = { ...prev };
                        delete next[fid];
                        return next;
                      })
                    }
                  >
                    <X size={11} color="var(--crimson)" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        <div
          style={{
            padding: '12px 16px 14px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 140px), 1fr))',
            gap: 10,
          }}
        >
          <div>
            <label className="field-label">{t('PE (TTM) 上限', 'Max PE (TTM)')}</label>
            <input type="number" className="input mono" placeholder={t('如 35', 'e.g. 35')} value={scrMaxPe} onChange={(e) => setScrMaxPe(e.target.value)} />
          </div>
          <div>
            <label className="field-label">{t('PB 上限', 'Max PB')}</label>
            <input type="number" step="0.5" className="input mono" placeholder={t('如 5', 'e.g. 5')} value={scrMaxPb} onChange={(e) => setScrMaxPb(e.target.value)} />
          </div>
          <div>
            <label className="field-label">{t('PIT ROE 下限 (%)', 'Min PIT ROE (%)')}</label>
            <input type="number" className="input mono" placeholder={t('如 10', 'e.g. 10')} value={scrMinRoe} onChange={(e) => setScrMinRoe(e.target.value)} />
          </div>
          <div>
            <label className="field-label">{t('营收增速下限 (%)', 'Min Rev YoY (%)')}</label>
            <input type="number" className="input mono" placeholder={t('如 15', 'e.g. 15')} value={scrMinRevYoy} onChange={(e) => setScrMinRevYoy(e.target.value)} />
          </div>
          <div>
            <label className="field-label" htmlFor="quant-screener-amount">
              {effectiveScrSourceMode === 'live'
                ? t(`当日成交额下限 (${scrMarket === 'US' ? '万美元' : '万元'})`, `Min Intraday Turnover (${scrMarket === 'US' ? '10k USD' : '10k CNY'})`)
                : t(`近 5 日均成交额下限 (${scrMarket === 'US' ? '万美元' : '万元'})`, `Min 5D Avg Turnover (${scrMarket === 'US' ? '10k USD' : '10k CNY'})`)}
            </label>
            <input id="quant-screener-amount" type="number" min={0} className="input mono" value={scrMinAmtWan} onChange={(e) => setScrMinAmtWan(e.target.value)} />
          </div>
          <div>
            <label className="field-label" htmlFor="quant-screener-universe">
              {t('股票池', 'Universe')}
            </label>
            <select id="quant-screener-universe" className="input" value={scrUniverseId} onChange={(e) => setScrUniverseId(e.target.value)}>
              {UNIVERSE_OPTIONS_BY_MARKET[scrMarket].map((option) => (
                <option key={option.id} value={option.id}>
                  {option.id === 'duckdb_all' && effectiveScrSourceMode === 'live'
                    ? t('实时全市场', 'Live Full Market')
                    : lang === 'en'
                    ? option.labelEn
                    : option.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label">{t(`股价区间 (${scrMarket === 'US' ? '$' : '¥'})`, `Price Range (${scrMarket === 'US' ? '$' : '¥'})`)}</label>
            <div style={{ display: 'flex', gap: 4 }}>
              <input type="number" className="input mono" style={{ minWidth: 0 }} placeholder={t('最低', 'Min')} value={liveMinPrice} onChange={(e) => setLiveMinPrice(e.target.value)} />
              <input type="number" className="input mono" style={{ minWidth: 0 }} placeholder={t('最高', 'Max')} value={liveMaxPrice} onChange={(e) => setLiveMaxPrice(e.target.value)} />
            </div>
          </div>
          {effectiveScrSourceMode === 'live' && (
            <>
              <div>
                <label className="field-label">{t('涨跌幅区间 (%)', 'Chg % Range')}</label>
                <div style={{ display: 'flex', gap: 4 }}>
                  <input type="number" className="input mono" style={{ minWidth: 0 }} value={liveMinPct} onChange={(e) => setLiveMinPct(e.target.value)} />
                  <input type="number" className="input mono" style={{ minWidth: 0 }} value={liveMaxPct} onChange={(e) => setLiveMaxPct(e.target.value)} />
                </div>
              </div>
              <div>
                <label className="field-label">{t('最小量比 / 行业关键词', 'Min Vol Ratio / Industry')}</label>
                <div style={{ display: 'flex', gap: 4 }}>
                  <input type="number" step="0.1" className="input mono" style={{ width: 64 }} value={liveMinVolRatio} onChange={(e) => setLiveMinVolRatio(e.target.value)} />
                  <input className="input" style={{ minWidth: 0 }} placeholder={t('行业筛选', 'Industry filter')} value={scrIndustry} onChange={(e) => setScrIndustry(e.target.value)} />
                </div>
              </div>
              <div>
                <label className="field-label">{t('分页扫描深度 / 排序', 'Pages / Sort By')}</label>
                <div style={{ display: 'flex', gap: 4 }}>
                  <select className="input mono" style={{ width: 78 }} value={liveMaxPages} onChange={(e) => setLiveMaxPages(Number(e.target.value))}>
                    {(scrMarket === 'US' ? [1, 3, 6, 10] : [1, 3, 6, 10, 12]).map((p) => (
                      <option key={p} value={p}>
                        {t(`${p}页`, `${p}p`)}
                      </option>
                    ))}
                  </select>
                  <select className="input" style={{ minWidth: 0 }} value={liveSortBy} onChange={(e) => setLiveSortBy(e.target.value)}>
                    <option value="f6">{t('成交额', 'Turnover')}</option>
                    <option value="f3">{t('涨幅', 'Change %')}</option>
                    <option value="f20">{t('总市值', 'Market Cap')}</option>
                    <option value="f9">{t('市盈率', 'P/E Ratio')}</option>
                    {scrMarket === 'CN' && <option value="f62">{t('主力净流', 'Main Net Flow')}</option>}
                    <option value="f10">{t('量比', 'Vol Ratio')}</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="field-label">{t('叠加策略 B/S 复筛', 'Overlay Strategy B/S Filter')}</label>
                <select className="input" value={liveStrategyId} onChange={(e) => setLiveStrategyId(e.target.value)}>
                  <option value="">{t('不叠加策略', 'No Strategy Overlay')}</option>
                  {publishedStrategies.map((ps) => (
                    <option key={ps.id} value={ps.id}>
                      {ps.builtinPreset ? t('[内置] ', '[Built-in] ') : t('[自建] ', '[Custom] ')}
                      {ps.name}
                    </option>
                  ))}
                </select>
              </div>
              {liveStrategyId && (
                <div>
                  <label className="field-label">{t('策略信号过滤', 'Signal Filter')}</label>
                  <select className="input" value={liveSignalFilter} onChange={(e) => setLiveSignalFilter(e.target.value as typeof liveSignalFilter)}>
                    <option value="any">{t('全部展示', 'Show All')}</option>
                    <option value="buy_recent">{t('近5日触发策B', 'Recent 5D Buy Signal')}</option>
                    <option value="in_position">{t('当前多头持仓态', 'Currently Long')}</option>
                  </select>
                </div>
              )}
            </>
          )}
          {effectiveScrSourceMode !== 'live' && (
            <div>
              <label className="field-label">{t('排除次新 (上市≥天)', 'Min Listing Days')}</label>
              <input type="number" className="input mono" value={scrMinListDays} onChange={(e) => setScrMinListDays(e.target.value)} />
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 5, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input type="checkbox" checked={scrExcludeSt} onChange={(e) => setScrExcludeSt(e.target.checked)} />
              {t('排除 ST / 退市警示', 'Exclude ST / Delisting Risk')}
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
              <input type="checkbox" checked={scrRequireMaBull} onChange={(e) => setScrRequireMaBull(e.target.checked)} />
              {t('要求均线多头排列', 'Require Bullish MA Alignment')}
            </label>
          </div>
        </div>
      </section>

      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group" style={{ flexWrap: 'wrap', gap: 8 }}>
            <h2 className="cockpit-sheet-title">{t('多因子选股排名结果', 'Multi-Factor Ranking Results')}</h2>
            <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {t(`返回 ${liveScreenedItems.length} 只`, `${liveScreenedItems.length} returned`)}
            </span>
            {safeLiveScanMeta && safeLiveScanMeta.ok && (
              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t(
                  `池总量 ${safeLiveScanMeta.totalPoolScanned} / 合格 ${safeLiveScanMeta.eligibleCount ?? safeLiveScanMeta.matchedCount}`,
                  `Scanned ${safeLiveScanMeta.totalPoolScanned} / Eligible ${safeLiveScanMeta.eligibleCount ?? safeLiveScanMeta.matchedCount}`
                )}
                {safeLiveScanMeta.universeStats?.fundamentalsAttached ? t(' · PIT财报已挂载', ' · PIT Fundamentals Attached') : ''}
              </span>
            )}
          </div>
          {safeLiveScanMeta?.fallbackReason && (
            <span style={{ fontSize: 11, color: 'var(--amber)' }}>{sanitizeUiJobText(safeLiveScanMeta.fallbackReason)}</span>
          )}
        </div>

        {(() => {
          const actualScrAsOf = safeLiveScanMeta?.asOfDate || null;
          const reqScrAsOf = safeLiveScanMeta?.requestedAsOfDate || null;
          const scrDateDiffers = Boolean(actualScrAsOf && reqScrAsOf && actualScrAsOf !== reqScrAsOf);
          const coverage = safeLiveScanMeta?.dataSourceMode === 'duckdb_pit' ? safeLiveScanMeta.universeStats : null;
          if (!safeLiveScanMeta?.pitNote && !scrDateDiffers && !coverage) return null;
          return (
            <div style={{ padding: '6px 16px', fontSize: 11, color: 'var(--text-muted)', borderBottom: '1px solid var(--border)', background: 'var(--bg-soft)' }}>
              {scrDateDiffers && (
                <span className="mono" style={{ color: 'var(--amber)', marginRight: safeLiveScanMeta?.pitNote ? 8 : 0 }}>
                  {t(`实际截面 ${actualScrAsOf}（请求截止 ${reqScrAsOf}）`, `Actual As-Of ${actualScrAsOf} (Requested ${reqScrAsOf})`)}
                </span>
              )}
              {safeLiveScanMeta?.pitNote ? sanitizeUiJobText(safeLiveScanMeta.pitNote) : null}
              {coverage && coverage.validPriceCount != null && (
                <div className="mono">
                  {t(
                    `有效日线 ${coverage.validPriceCount}/${coverage.memberCount} 只，行情缺口 ${Math.max(0, coverage.memberCount - coverage.validPriceCount)} 只`,
                    `Valid prices ${coverage.validPriceCount}/${coverage.memberCount}, missing ${Math.max(0, coverage.memberCount - coverage.validPriceCount)}`
                  )}
                  {coverage.requiredFactorCoverage && t(
                    `，所需字段齐备 ${coverage.requiredFactorCoverage.count} 只`,
                    `, required data available for ${coverage.requiredFactorCoverage.count}`
                  )}
                  {t(`，通过筛选并评分 ${coverage.rankedCount} 只，展示 ${safeLiveScanMeta?.items.length ?? 0} 只`,
                    `, filtered and ranked ${coverage.rankedCount}, shown ${safeLiveScanMeta?.items.length ?? 0}`)}
                </div>
              )}
            </div>
          );
        })()}

        {safeLiveScanMeta?.dataSourceMode === 'live_paginated' && (safeLiveScanMeta.truncated || safeLiveScanMeta.strategyApplied) && (
          <div style={{ padding: '6px 16px', color: 'var(--text-secondary)', fontSize: 12 }}>
            {safeLiveScanMeta.truncated
              ? t(
                  `行情覆盖不完整，扫描 ${safeLiveScanMeta.totalPoolScanned ?? 0} / ${safeLiveScanMeta.providerTotal ?? '总数未知'} 只。失败页：${safeLiveScanMeta.failedPages?.map(({ page, status }) => (status == null ? page : page + ' (' + status + ')')).join('、') || '无'}。`,
                  `Partial quote coverage: scanned ${safeLiveScanMeta.totalPoolScanned ?? 0} / ${safeLiveScanMeta.providerTotal ?? 'unknown'}. Failed pages: ${safeLiveScanMeta.failedPages?.map(({ page, status }) => (status == null ? page : page + ' (' + status + ')')).join(', ') || 'none'}.`
                )
              : ''}
            {safeLiveScanMeta.strategyApplied
              ? t(
                  `策略评估 ${safeLiveScanMeta.strategyScannedCount ?? 0} / ${safeLiveScanMeta.strategyCandidateCount ?? 0} 只候选。`,
                  `Evaluated strategy on ${safeLiveScanMeta.strategyScannedCount ?? 0} / ${safeLiveScanMeta.strategyCandidateCount ?? 0} candidates.`
                )
              : ''}
          </div>
        )}

        {liveScreenedItems.length === 0 ? (
          <div className="cockpit-calm-line" role="status" style={{ padding: '24px 16px', color: 'var(--text-secondary)' }}>
            {liveScreening
              ? t('正在读取并筛选行情…', 'Reading and screening market data...')
              : sanitizeUiJobText(safeLiveScanMeta?.error) ||
                (safeLiveScanMeta?.ok
                  ? safeLiveScanMeta.universeStats?.dataCoverageStatus === 'ready'
                    ? t('数据齐备，0 只命中', 'Data ready, 0 matches')
                    : safeLiveScanMeta.truncated
                    ? t('已获取的行情中 0 只命中，部分页面未覆盖', '0 matches in fetched pages; some pages were not covered')
                    : t('本次扫描 0 只命中', '0 matches in this scan')
                  : t('运行选股后查看符合条件的标的。', 'Run the screener to view matching securities.'))}
            {safeLiveScanMeta?.coverageDiagnostics?.dataCoverageStatus === 'insufficient_bars' && (
              <div>
                {t(
                  `本地日线覆盖不足，有效价格 ${safeLiveScanMeta.coverageDiagnostics.validPriceCount ?? 0} / ${safeLiveScanMeta.coverageDiagnostics.memberCount} 只。`,
                  `Insufficient local daily bars: valid prices ${safeLiveScanMeta.coverageDiagnostics.validPriceCount ?? 0} / ${safeLiveScanMeta.coverageDiagnostics.memberCount}.`
                )}
              </div>
            )}
            {safeLiveScanMeta?.coverageDiagnostics?.dataCoverageStatus === 'insufficient_factor_data' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
                <span>
                  {t(
                    `本地因子覆盖不足。缺失字段：${safeLiveScanMeta.coverageDiagnostics.missingRequiredFields?.join('、') || '所需字段无联合覆盖'}。`,
                    `Insufficient local factor coverage. Missing fields: ${safeLiveScanMeta.coverageDiagnostics.missingRequiredFields?.join(', ') || 'no joint coverage for required fields'}.`
                  )}
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={isReplaying}
                  title={
                    isReplaying
                      ? t(`历史回溯态（${replayLabel}）下禁止启动实时财报季报同步`, `Syncing fundamentals is disabled in Replay Mode (${replayLabel})`)
                      : undefined
                  }
                  onClick={() => {
                    void onStartFundamentalsSync();
                  }}
                >
                  {t('一键批量同步本地财报季报', 'Batch Sync Local Fundamentals')}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div style={{ padding: '8px 12px 12px' }}>
            <CustomizableQuoteTable<QuantScreenerItem>
              tableId="backtest_screener_results"
              rows={liveScreenedItems}
              rowKey={(it) => it.secid || it.symbol || String(it.rank ?? it.code)}
              columns={screenerColumns}
              extraColumns={screenerForwardExtraColumns}
              stickyColumnKey="name"
              getHoverStock={(it) => ({
                secid: it.secid || it.symbol,
                code: it.code,
                name: it.name,
                market: it.market || safeLiveScanMeta?.market || scrMarket,
                price: it.close ?? it.price ?? null,
                changePct: it.pct ?? null,
              })}
              toolbarRight={
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    disabled={!canComputeScreenerForwardReturns || isReplaying}
                    style={showForwardReturnsEffective ? { background: 'var(--amber-soft)', color: 'var(--amber)' } : undefined}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${normalizedReplayCutoff}）已自动挂载事后回验列`, `Forward returns auto-enabled in Replay Mode (${normalizedReplayCutoff})`)
                        : !canComputeScreenerForwardReturns
                        ? t('实时当日截面暂无次日回验数据，请先切换历史截面或开启历史回溯', 'No next-day forward returns for today; switch to a historical date or Replay Mode')
                        : t('开关事后回验列（次日/次高/次5日/次5高）', 'Toggle forward return columns (T+1/T+1H/T+5/T+5H)')
                    }
                    onClick={() => setShowScreenerForwardReturns((v) => !v)}
                  >
                    {loadingForwardReturns ? <Loader2 size={11} className="spin" /> : null}
                    {t('事后回验列 (次日/次高/次5日/次5高)', 'Forward Returns (T+1 / T+5)')}
                  </button>
                </div>
              }
              emptyText={t('暂无选股结果', 'No screener results')}
              maxHeight="clamp(360px, 60vh, 660px)"
            />
          </div>
        )}
      </section>
    </div>
  );
};
