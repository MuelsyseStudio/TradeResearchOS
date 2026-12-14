import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Filter,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { sanitizeDisplayTextV4, v4Api } from '../api-v4';
import { useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import type { EntityRef } from '../types';
import type {
  HunterCycleMatrixResponse,
  HunterEntityTrendResponse,
  HunterMarket,
  HunterPoolStockRow,
  HunterScreenPoolResponse,
  QuoteColumnDef,
} from '../types-v4';
import {
  CustomizableQuoteTable,
  formatQuoteNumCell,
  formatQuotePctCell,
} from './CustomizableQuoteTable';

import {FrozenRankingPanel} from './Phase2QuantPanels';
import { ThreeChannelWorkspace } from './ThreeChannelWorkspace';

function renderHunterChainBadge(
  status?: string | null,
  sectorPct?: number | null,
  note?: string | null
): React.ReactNode {
  if (!status || status === 'neutral') return null;
  const pctText =
    sectorPct != null && Number.isFinite(Number(sectorPct))
      ? ` ${Number(sectorPct) > 0 ? '+' : ''}${Number(sectorPct).toFixed(1)}%`
      : '';
  if (status === 'collapsed_excluded') {
    return (
      <span
        className="badge badge-crimson mono"
        style={{ fontSize: 9.5, padding: '0 4px' }}
        title={note || '崩塌链：板块指数≤-3.5%或跌停≥3家，已硬剔除'}
      >
        崩塌链{pctText}
      </span>
    );
  }
  if (status === 'divergent_demoted') {
    return (
      <span
        className="badge badge-amber mono"
        style={{ fontSize: 9.5, padding: '0 4px' }}
        title={note || '链内分歧降权：涨停家数多但板块指数大跌或红盘率偏低'}
      >
        分歧降权{pctText}
      </span>
    );
  }
  if (status === 'mainline') {
    return (
      <span
        className="badge badge-teal mono"
        style={{ fontSize: 9.5, padding: '0 4px' }}
        title={note || '主线成立：涨停≥3且板块承接健康'}
      >
        主线{pctText}
      </span>
    );
  }
  return null;
}

export interface HunterWorkspacePanelProps {
  onOpenFullscreenStock: (secidOrQuery: string, name?: string) => void;
  onOpenEntity?: (ref: EntityRef) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

const WHITEBOX_SIGNAL_CHIPS: Array<{ id: string; label: string }> = [
  { id: 'sig_donchian_key_breakout', label: '关键位突破' },
  { id: 'sig_ma20_pullback_stabilize', label: '均线回踩企稳' },
  { id: 'sig_wyckoff_volume_surge', label: '放量突破启动' },
  { id: 'sig_chan_bottom_divergence', label: '缠论底背驰' },
  { id: 'sig_poc_breakout', label: '筹码密集峰突破' },
  { id: 'sig_2b_false_breakout', label: '2B 假突破见顶' },
];

function formatEntityLabel(label: string, tickerCode?: string): string {
  const cleanLabel = String(label || '').trim();
  const cleanTicker = String(tickerCode || '').trim().toUpperCase();
  if (!cleanTicker) return cleanLabel || '—';
  if (cleanLabel.toUpperCase().includes(cleanTicker)) return cleanLabel;
  return `${cleanTicker} · ${cleanLabel}`;
}

function normalizeCardId(raw: string): string {
  return String(raw || '').replace(/^M:/i, '').trim();
}

export const HunterWorkspacePanel: React.FC<HunterWorkspacePanelProps> = ({
  onOpenFullscreenStock,
  onOpenEntity,
  onToast,
}) => {
  const { t } = useI18n();
  const { asOfDate, isReplaying } = useReplay();

  const [workbenchMode, setWorkbenchMode] = useState<'hunter' | 'three_channel'>('hunter');
  const [market, setMarket] = useState<HunterMarket>('CN');
  const [windowDays, setWindowDays] = useState<5 | 10 | 20 | 30>(10);
  const [excludeSt, setExcludeSt] = useState<boolean>(true);
  const [dedupe, setDedupe] = useState<boolean>(true);
  const [thresholdPct, setThresholdPct] = useState<number>(5);
  const [customThresholdInput, setCustomThresholdInput] = useState<string>('5');

  const [selectedEntityKey, setSelectedEntityKey] = useState<string | null>(null);
  const [selectedEntityLabel, setSelectedEntityLabel] = useState<string>('');
  const [matrixCollapsed, setMatrixCollapsed] = useState<boolean>(false);

  // Two-stage active pool filters
  const [minPct, setMinPct] = useState<string>('');
  const [minAmountYi, setMinAmountYi] = useState<string>('');
  const [minTurnoverPct, setMinTurnoverPct] = useState<string>('');
  const [onlyLeader, setOnlyLeader] = useState<boolean>(false);
  const [selectedSignalIds, setSelectedSignalIds] = useState<string[]>([]);

  // Data state
  const [matrixRes, setMatrixRes] = useState<HunterCycleMatrixResponse | null>(null);
  const [loadingMatrix, setLoadingMatrix] = useState<boolean>(false);
  const [matrixError, setMatrixError] = useState<string | null>(null);

  const [entityTrendRes, setEntityTrendRes] = useState<HunterEntityTrendResponse | null>(null);
  const [loadingTrend, setLoadingTrend] = useState<boolean>(false);

  const [poolRes, setPoolRes] = useState<HunterScreenPoolResponse | null>(null);
  const [loadingPool, setLoadingPool] = useState<boolean>(false);
  const [poolError, setPoolError] = useState<string | null>(null);

  const [savingTask, setSavingTask] = useState<boolean>(false);

  const matrixSeqRef = useRef<number>(0);
  const trendSeqRef = useRef<number>(0);
  const poolSeqRef = useRef<number>(0);
  const isReplayingRef = useRef<boolean>(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef<string | null>(asOfDate);
  asOfDateRef.current = asOfDate;
  const marketRef = useRef<HunterMarket>(market);
  marketRef.current = market;
  const effectiveAsOfDate = isReplaying && asOfDate ? asOfDate : null;

  const loadMatrix = useCallback(async () => {
    const seq = ++matrixSeqRef.current;
    const curReplaying = isReplayingRef.current;
    const curAsOf = asOfDateRef.current;
    const curMarket = marketRef.current;
    setLoadingMatrix(true);
    setMatrixError(null);
    try {
      const res = await v4Api.getHunterCycleMatrix({
        market: curMarket,
        asOfDate: curReplaying && curAsOf ? curAsOf : null,
        days: 10,
        excludeSt: curMarket === 'CN' ? excludeSt : undefined,
        thresholdPct: curMarket === 'US' ? thresholdPct : undefined,
      });
      if (
        seq !== matrixSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf ||
        marketRef.current !== curMarket
      ) {
        return;
      }
      if (res && res.ok === false) {
        setMatrixRes(null);
        setMatrixError(sanitizeDisplayTextV4(res.error || '加载猎手周期矩阵失败'));
        return;
      }
      setMatrixRes(res);
      if (res?.error) setMatrixError(sanitizeDisplayTextV4(res.error));
    } catch (err: any) {
      if (
        seq !== matrixSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf ||
        marketRef.current !== curMarket
      ) {
        return;
      }
      setMatrixRes(null);
      setMatrixError(sanitizeDisplayTextV4(err?.message || '加载猎手周期矩阵失败'));
    } finally {
      if (
        seq === matrixSeqRef.current &&
        isReplayingRef.current === curReplaying &&
        asOfDateRef.current === curAsOf &&
        marketRef.current === curMarket
      ) {
        setLoadingMatrix(false);
      }
    }
  }, [market, effectiveAsOfDate, excludeSt, thresholdPct]);

  const loadEntityTrend = useCallback(
    async (entityKey: string) => {
      const seq = ++trendSeqRef.current;
      const curReplaying = isReplayingRef.current;
      const curAsOf = asOfDateRef.current;
      const curMarket = marketRef.current;
      setLoadingTrend(true);
      try {
        const res = await v4Api.getHunterEntityTrend({
          market: curMarket,
          key: entityKey,
          asOfDate: curReplaying && curAsOf ? curAsOf : null,
          days: 20,
          excludeSt: curMarket === 'CN' ? excludeSt : undefined,
          thresholdPct: curMarket === 'US' ? thresholdPct : undefined,
        });
        if (
          seq !== trendSeqRef.current ||
          isReplayingRef.current !== curReplaying ||
          asOfDateRef.current !== curAsOf ||
          marketRef.current !== curMarket
        ) {
          return;
        }
        setEntityTrendRes(res);
      } catch {
        if (
          seq !== trendSeqRef.current ||
          isReplayingRef.current !== curReplaying ||
          asOfDateRef.current !== curAsOf ||
          marketRef.current !== curMarket
        ) {
          return;
        }
        setEntityTrendRes(null);
      } finally {
        if (
          seq === trendSeqRef.current &&
          isReplayingRef.current === curReplaying &&
          asOfDateRef.current === curAsOf &&
          marketRef.current === curMarket
        ) {
          setLoadingTrend(false);
        }
      }
    },
    [market, effectiveAsOfDate, excludeSt, thresholdPct]
  );

  const loadPool = useCallback(async () => {
    const seq = ++poolSeqRef.current;
    const curReplaying = isReplayingRef.current;
    const curAsOf = asOfDateRef.current;
    const curMarket = marketRef.current;
    const curEffectiveAsOf = curReplaying && curAsOf ? curAsOf : null;
    setLoadingPool(true);
    setPoolError(null);
    const parsedMinPct = minPct.trim() !== '' && Number.isFinite(Number(minPct)) ? Number(minPct) : undefined;
    const parsedMinAmt =
      minAmountYi.trim() !== '' && Number.isFinite(Number(minAmountYi)) ? Number(minAmountYi) : undefined;
    const parsedMinTurn =
      minTurnoverPct.trim() !== '' && Number.isFinite(Number(minTurnoverPct)) ? Number(minTurnoverPct) : undefined;

    try {
      const res = await v4Api.screenHunterPool({
        market: curMarket,
        asOfDate: curEffectiveAsOf,
        windowDays,
        entityKey: selectedEntityKey || undefined,
        excludeSt: curMarket === 'CN' ? excludeSt : undefined,
        dedupe: curMarket === 'CN' ? dedupe : true,
        thresholdPct: curMarket === 'US' ? thresholdPct : undefined,
        minPct: parsedMinPct,
        minAmountYi: parsedMinAmt,
        minTurnoverPct: parsedMinTurn,
        signalIds: selectedSignalIds.length > 0 ? selectedSignalIds : undefined,
        onlyLeader: onlyLeader || undefined,
        attachForwardReturns: Boolean(curEffectiveAsOf),
        includeForwardReturns: Boolean(curEffectiveAsOf),
      });
      if (
        seq !== poolSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf ||
        marketRef.current !== curMarket
      ) {
        return;
      }
      if (res && res.ok === false) {
        setPoolRes(null);
        setPoolError(sanitizeDisplayTextV4(res.error || '筛选猎手活跃股池失败'));
        return;
      }
      setPoolRes(res);
      if (res?.error) setPoolError(sanitizeDisplayTextV4(res.error));
    } catch (err: any) {
      if (
        seq !== poolSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf ||
        marketRef.current !== curMarket
      ) {
        return;
      }
      setPoolRes(null);
      setPoolError(sanitizeDisplayTextV4(err?.message || '筛选猎手活跃股池失败'));
    } finally {
      if (
        seq === poolSeqRef.current &&
        isReplayingRef.current === curReplaying &&
        asOfDateRef.current === curAsOf &&
        marketRef.current === curMarket
      ) {
        setLoadingPool(false);
      }
    }
  }, [
    market,
    effectiveAsOfDate,
    windowDays,
    selectedEntityKey,
    excludeSt,
    dedupe,
    thresholdPct,
    minPct,
    minAmountYi,
    minTurnoverPct,
    selectedSignalIds,
    onlyLeader,
  ]);

  // Clear stale matrix/trend/pool data immediately when cutoff or market switches
  useEffect(() => {
    matrixSeqRef.current += 1;
    trendSeqRef.current += 1;
    poolSeqRef.current += 1;
    setSelectedEntityKey(null);
    setSelectedEntityLabel('');
    setMatrixRes(null);
    setEntityTrendRes(null);
    setPoolRes(null);
    setMatrixError(null);
    setPoolError(null);
  }, [isReplaying, asOfDate, market]);

  useEffect(() => {
    void loadMatrix();
  }, [loadMatrix]);

  useEffect(() => {
    if (!selectedEntityKey) {
      setEntityTrendRes(null);
      return;
    }
    void loadEntityTrend(selectedEntityKey);
  }, [selectedEntityKey, loadEntityTrend]);

  useEffect(() => {
    void loadPool();
  }, [loadPool]);

  const handleToggleSignalFilter = (sigId: string) => {
    setSelectedSignalIds((prev) =>
      prev.includes(sigId) ? prev.filter((x) => x !== sigId) : [...prev, sigId]
    );
  };

  const handleResetFilters = () => {
    setSelectedEntityKey(null);
    setSelectedEntityLabel('');
    setMinPct('');
    setMinAmountYi('');
    setMinTurnoverPct('');
    setOnlyLeader(false);
    setSelectedSignalIds([]);
  };

  const handleSaveAutoTask = async () => {
    if (isReplaying) {
      onToast(t('历史回溯态下禁止保存盘后自动选股任务', 'Blocked during replay'), 'warning');
      return;
    }
    const labelPrefix = market === 'US' ? `美股热点(≥${thresholdPct}%)` : 'A股题材猎手';
    const scopePart = selectedEntityLabel ? `·${selectedEntityLabel}` : `·近${windowDays}日`;
    const taskName = `${labelPrefix}${scopePart}`;
    setSavingTask(true);
    try {
      await v4Api.saveHunterAutoTask({
        name: taskName,
        market,
        criteria: {
          windowDays,
          entityKey: selectedEntityKey || null,
          excludeSt,
          dedupe,
          thresholdPct: market === 'US' ? thresholdPct : undefined,
          minPct: minPct.trim() ? Number(minPct) : undefined,
          minAmountYi: minAmountYi.trim() ? Number(minAmountYi) : undefined,
          minTurnoverPct: minTurnoverPct.trim() ? Number(minTurnoverPct) : undefined,
          onlyLeader,
          signalIds: selectedSignalIds,
        },
      });
      onToast(t(`已保存盘后自动选股任务「${taskName}」`, `Saved auto-screen task "${taskName}"`), 'success');
    } catch (err: any) {
      onToast(sanitizeDisplayTextV4(err?.message || '保存自动选股任务失败'), 'error');
    } finally {
      setSavingTask(false);
    }
  };

  const matrixDates = matrixRes?.dates || [];
  const matrixEntities = matrixRes?.entities || [];
  const dayCellMap = useMemo(() => {
    const map = new Map<string, Map<string, HunterCycleMatrixResponse['matrix'][number]['cells'][number]>>();
    for (const dayRow of matrixRes?.matrix || []) {
      const inner = new Map<string, HunterCycleMatrixResponse['matrix'][number]['cells'][number]>();
      for (const cell of dayRow.cells || []) {
        inner.set(cell.key, cell);
      }
      map.set(dayRow.date, inner);
    }
    return map;
  }, [matrixRes]);

  const maxCellCount = useMemo(() => {
    let maxV = 1;
    for (const dayRow of matrixRes?.matrix || []) {
      for (const cell of dayRow.cells || []) {
        if (cell.count > maxV) maxV = cell.count;
      }
    }
    return maxV;
  }, [matrixRes]);

  const barSeries = useMemo(() => {
    if (selectedEntityKey && entityTrendRes?.series?.length) {
      return entityTrendRes.series.map((pt) => ({
        date: pt.date,
        count: Number(pt.count) || 0,
        avgPct: pt.avgPct ?? null,
        isAsOf: Boolean(effectiveAsOfDate && pt.date === effectiveAsOfDate),
      }));
    }
    return (matrixRes?.globalTrend || []).map((pt) => ({
      date: pt.date,
      count: Number(pt.count) || 0,
      avgPct: null as number | null,
      isAsOf: Boolean(pt.isAsOf || (effectiveAsOfDate && pt.date === effectiveAsOfDate)),
    }));
  }, [selectedEntityKey, entityTrendRes, matrixRes, effectiveAsOfDate]);

  const poolColumns = useMemo<QuoteColumnDef<HunterPoolStockRow>[]>(() => {
    return [
      {
        key: 'name',
        label: t('标的', 'Symbol'),
        category: 'quote',
        align: 'left',
        minWidth: 150,
        sortable: true,
        sortValue: (r) => r.name,
        render: (r) => (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
              <strong style={{ color: 'var(--text)', fontSize: 12.5 }}>{r.name}</strong>
              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {r.code}
              </span>
              {r.leaderBadge && (
                <span className="hunter-leader-tag">{r.leaderBadge}</span>
              )}
              {market === 'CN' && renderHunterChainBadge(r.chainStatus, r.sectorPct, r.chainNote)}
            </div>
            {(r.themes?.length > 0 || r.industry) && (
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 185 }}>
                {(r.themes || []).slice(0, 2).join(' · ') || r.industry}
              </div>
            )}
          </div>
        ),
      },
      {
        key: 'price',
        label: t('现价', 'Price'),
        category: 'quote',
        align: 'right',
        minWidth: 74,
        sortable: true,
        sortValue: (r) => r.price,
        render: (r) => {
          const sym = r.market === 'US' ? '$' : '¥';
          return r.price != null && Number.isFinite(r.price) ? (
            <span className="mono num" style={{ fontWeight: 700 }}>
              {sym}
              {r.price.toFixed(2)}
            </span>
          ) : (
            <span className="mono num" style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          );
        },
      },
      {
        key: 'pct',
        label: t('涨跌幅', 'Chg%'),
        category: 'quote',
        align: 'right',
        minWidth: 78,
        sortable: true,
        sortValue: (r) => r.pct,
        render: (r) => formatQuotePctCell(r.pct, t('暂无行情涨跌幅', 'Missing price change')),
      },
      {
        key: 'hitDays',
        label: t('上榜/达标', 'Hits'),
        category: 'signal',
        align: 'right',
        minWidth: 74,
        sortable: true,
        sortValue: (r) => r.hitDays,
        render: (r) => (
          <div className="mono num" style={{ fontSize: 11.5 }}>
            <strong>{r.hitDays}日</strong>
            <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
              {r.latestHitDate ? r.latestHitDate.slice(5) : '—'}
            </div>
          </div>
        ),
      },
      {
        key: 'amountYi',
        label: market === 'US' ? t('成交额(亿$)', 'Amt($B/100M)') : t('成交额(亿)', 'Amt(亿)'),
        category: 'flow',
        align: 'right',
        minWidth: 84,
        sortable: true,
        sortValue: (r) => r.amountYi,
        render: (r) => formatQuoteNumCell(r.amountYi, 2, market === 'US' ? '亿$' : '亿'),
      },
      {
        key: 'turnoverPct',
        label: t('换手率', 'Turnover'),
        category: 'flow',
        align: 'right',
        minWidth: 72,
        sortable: true,
        sortValue: (r) => r.turnoverPct,
        render: (r) => formatQuoteNumCell(r.turnoverPct, 2, '%'),
      },
      {
        key: 'signals',
        label: t('技术共振与方法论', 'Signals & Cards'),
        category: 'signal',
        align: 'left',
        minWidth: 170,
        sortable: false,
        render: (r) => {
          const sigs = r.signals || [];
          if (sigs.length === 0) {
            return <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>—</span>;
          }
          return (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {sigs.slice(0, 3).map((s) => (
                <span key={s.signalId} className="hunter-signal-chip">
                  <span>{s.label}</span>
                  {(s.methodCardIds || []).slice(0, 1).map((cid) => {
                    const clean = normalizeCardId(cid);
                    if (!clean) return null;
                    return (
                      <button
                        key={cid}
                        type="button"
                        className="ref-chip ref-chip-method"
                        style={{ fontSize: 10, padding: '0 4px', marginLeft: 3 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenEntity?.({ kind: 'methodology', id: clean });
                        }}
                      >
                        M:{clean}
                      </button>
                    );
                  })}
                </span>
              ))}
            </div>
          );
        },
      },
      {
        key: 'actions',
        label: t('操作', 'Act'),
        category: 'custom',
        align: 'center',
        minWidth: 66,
        sortable: false,
        render: (r) => (
          <button
            type="button"
            className="cockpit-link-btn"
            disabled={isReplaying}
            style={isReplaying ? { opacity: 0.45, cursor: 'not-allowed', color: 'var(--text-muted)' } : undefined}
            title={
              isReplaying
                ? t(`历史回溯态（${asOfDate}）下全屏深研已静默，可悬停标的名称看历史 K 线`, 'Fullscreen muted in replay; hover name for historical K-line')
                : t('全屏深研与 K 线', 'Fullscreen Research')
            }
            onClick={(e) => {
              e.stopPropagation();
              if (!isReplaying) onOpenFullscreenStock(r.secid, r.name);
            }}
          >
            <Maximize2 size={11} /> {t('深研', 'Open')}
          </button>
        ),
      },
    ];
  }, [t, market, isReplaying, asOfDate, onOpenEntity, onOpenFullscreenStock]);

  const forwardExtraColumns = useMemo<QuoteColumnDef<HunterPoolStockRow>[]>(() => {
    const showFr = Boolean(effectiveAsOfDate || poolRes?.forwardReturnsAttached);
    if (!showFr) return [];
    return [
      {
        key: 'next1ClosePct',
        label: t('次日', 'T+1 Close'),
        category: 'forward_return',
        align: 'right',
        minWidth: 74,
        defaultVisible: true,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next1ClosePct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next1ClosePct, r.forwardReturn?.statusReason),
        tooltip: t('基准日后第1个交易日收盘相对收益', 'Next 1 trading day close return'),
      },
      {
        key: 'next1HighPct',
        label: t('次高', 'T+1 High'),
        category: 'forward_return',
        align: 'right',
        minWidth: 74,
        defaultVisible: true,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next1HighPct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next1HighPct, r.forwardReturn?.statusReason),
        tooltip: t('基准日后第1个交易日最高价相对收益', 'Next 1 trading day intraday high return'),
      },
      {
        key: 'next5ClosePct',
        label: t('次5日', 'T+5 Close'),
        category: 'forward_return',
        align: 'right',
        minWidth: 76,
        defaultVisible: true,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next5ClosePct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next5ClosePct, r.forwardReturn?.statusReason),
        tooltip: t('基准日后第5个交易日收盘相对收益', 'Next 5 trading days close return'),
      },
      {
        key: 'next5HighPct',
        label: t('次5高', 'T+5 High'),
        category: 'forward_return',
        align: 'right',
        minWidth: 76,
        defaultVisible: true,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next5HighPct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next5HighPct, r.forwardReturn?.statusReason),
        tooltip: t('基准日后5个交易日区间最高价相对收益', 'Max intraday high over next 5 trading days'),
      },
    ];
  }, [effectiveAsOfDate, poolRes?.forwardReturnsAttached, t]);

  // Render strictly zero-baseline SVG bar chart
  const renderZeroBaselineBarChart = () => {
    const svgW = 460;
    const svgH = 166;
    const padLeft = 28;
    const padRight = 10;
    const padTop = 14;
    const padBottom = 24;
    const plotW = svgW - padLeft - padRight;
    const plotH = svgH - padTop - padBottom;
    const baselineY = padTop + plotH; // Exact zero-baseline y coordinate!
    const maxVal = Math.max(1, ...barSeries.map((b) => b.count));
    const midVal = Math.round(maxVal / 2);

    if (barSeries.length === 0) {
      return (
        <div style={{ padding: '26px 12px', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
          {loadingMatrix || loadingTrend ? t('正在加载柱图序列...', 'Loading trend bars...') : t('暂无趋势柱图数据', 'No bar data available')}
        </div>
      );
    }

    const slotW = plotW / Math.max(1, barSeries.length);
    const barW = Math.max(4, Math.min(20, slotW * 0.68));

    return (
      <svg
        viewBox={`0 0 ${svgW} ${svgH}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        role="img"
        aria-label={selectedEntityKey ? `${selectedEntityLabel} 每日家数柱图` : '全局每日达标家数柱图'}
      >
        {/* Zero, mid, max horizontal gridlines */}
        {[
          { val: 0, y: baselineY },
          { val: midVal, y: baselineY - (midVal / maxVal) * plotH },
          { val: maxVal, y: padTop },
        ].map((tick, idx) => (
          <g key={`${tick.val}-${idx}`}>
            <line
              x1={padLeft}
              y1={tick.y}
              x2={svgW - padRight}
              y2={tick.y}
              stroke={tick.val === 0 ? 'var(--border-strong)' : 'var(--border)'}
              strokeDasharray={tick.val === 0 ? undefined : '3 3'}
              strokeWidth={tick.val === 0 ? 1.1 : 0.8}
            />
            <text
              x={padLeft - 4}
              y={tick.y + 3}
              textAnchor="end"
              fontSize={9.5}
              className="mono"
              fill="var(--text-muted)"
            >
              {tick.val}
            </text>
          </g>
        ))}

        {/* Bars strictly anchored to baselineY (minY = 0) */}
        {barSeries.map((pt, i) => {
          const val = Math.max(0, pt.count);
          const barH = (val / maxVal) * plotH;
          const x = padLeft + i * slotW + (slotW - barW) / 2;
          const y = baselineY - barH; // y + barH === baselineY strictly!
          const fill = pt.isAsOf
            ? 'var(--amber)'
            : selectedEntityKey
            ? 'var(--crimson)'
            : market === 'US'
            ? 'var(--navy)'
            : 'var(--teal)';
          return (
            <g key={pt.date}>
              <rect x={x} y={y} width={barW} height={barH} rx={1.5} fill={fill} opacity={pt.isAsOf ? 1 : 0.84}>
                <title>
                  {pt.date}: {val} 家{pt.avgPct != null ? ` (均幅 ${pt.avgPct > 0 ? '+' : ''}${pt.avgPct}%)` : ''}
                </title>
              </rect>
              {(i === 0 || i === barSeries.length - 1 || i === Math.floor(barSeries.length / 2) || pt.isAsOf) && (
                <text
                  x={x + barW / 2}
                  y={svgH - 6}
                  textAnchor="middle"
                  fontSize={9}
                  className="mono"
                  fill={pt.isAsOf ? 'var(--amber)' : 'var(--text-muted)'}
                  fontWeight={pt.isAsOf ? 700 : 400}
                >
                  {pt.date.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Top Mode Switch: 题材周期猎手 | 三通道扫描台 */}
      <section className="cockpit-sheet">
        <div
          style={{
            padding: '8px 14px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            background: 'var(--bg-soft)',
          }}
        >
          <div className="cockpit-action-group" role="tablist" aria-label={t('猎手与三通道主切换', 'Hunter or Three-Channel Workbench')}>
            <button
              type="button"
              role="tab"
              aria-selected={workbenchMode === 'hunter'}
              className="cockpit-seg-btn"
              style={workbenchMode === 'hunter' ? { background: 'var(--navy-soft)', color: 'var(--navy)', fontWeight: 700 } : undefined}
              onClick={() => setWorkbenchMode('hunter')}
            >
              {t('题材周期猎手', 'Theme Cycle Hunter')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workbenchMode === 'three_channel'}
              className="cockpit-seg-btn"
              style={workbenchMode === 'three_channel' ? { background: 'color-mix(in srgb, var(--crimson) 12%, var(--bg-elev))', color: 'var(--crimson)', fontWeight: 700 } : undefined}
              onClick={() => setWorkbenchMode('three_channel')}
            >
              {t('三通道扫描台', 'Three-Channel Scanner')}
            </button>
          </div>
          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {workbenchMode === 'three_channel'
              ? '启动 / 蓄势 / 独立三通道严格分列 · 链内分歧检验 · 真实持仓配额与挤出 · 零 CDN 简报导出'
              : 'A股/美股 10日周期热力矩阵 + 链内分歧降权/崩塌链标识 + 二段活跃股筛选'}
          </span>
        </div>
      </section>

      {workbenchMode === 'three_channel' ? (
        <ThreeChannelWorkspace
          onOpenFullscreenStock={onOpenFullscreenStock}
          onOpenEntity={onOpenEntity}
          onToast={onToast}
        />
      ) : (
      <>
      {!isReplaying && <FrozenRankingPanel key={market} spec={()=>({hunterRule:{market,windowDays,excludeSt,dedupe,thresholdPct,
        entityKey:selectedEntityKey,minPct:minPct || undefined,minAmountYi:minAmountYi || undefined,
        minTurnoverPct:minTurnoverPct || undefined,onlyLeader,signalIds:selectedSignalIds}})}/>}
      {/* Market & Window Control Strip */}
      <section className="cockpit-sheet">
        <div className="hunter-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="cockpit-action-group" role="tablist" aria-label={t('猎手市场切换', 'Hunter market')}>
              <button
                type="button"
                role="tab"
                aria-selected={market === 'CN'}
                className="cockpit-seg-btn"
                style={market === 'CN' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                onClick={() => setMarket('CN')}
              >
                {t('A 股题材/连板猎手', 'CN Theme Hunter')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={market === 'US'}
                className="cockpit-seg-btn"
                style={market === 'US' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                onClick={() => setMarket('US')}
              >
                {t('美股强势热点猎手', 'US Momentum Hunter')}
              </button>
            </div>

            {/* Pool window selector */}
            <div className="cockpit-action-group" aria-label={t('活跃池时间窗口', 'Pool window days')}>
              {([5, 10, 20, 30] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className="cockpit-seg-btn mono"
                  style={windowDays === d ? { background: 'var(--teal-soft)', color: 'var(--teal)' } : undefined}
                  onClick={() => setWindowDays(d)}
                >
                  {d}日
                </button>
              ))}
            </div>

            {market === 'CN' ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={excludeSt}
                    onChange={(e) => setExcludeSt(e.target.checked)}
                  />
                  <span>{t('剔除 ST', 'Exclude ST')}</span>
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={dedupe}
                    onChange={(e) => setDedupe(e.target.checked)}
                  />
                  <span>{t('上榜去重', 'Dedupe')}</span>
                </label>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{t('涨幅门槛', 'Min Move')}:</span>
                {[3, 5, 8].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    className={`st-mini-tab mono ${thresholdPct === pct ? 'active' : ''}`}
                    onClick={() => {
                      setThresholdPct(pct);
                      setCustomThresholdInput(String(pct));
                    }}
                  >
                    ≥{pct}%
                  </button>
                ))}
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    step={0.5}
                    className="input mono"
                    style={{ width: 58, padding: '2px 6px', fontSize: 11.5 }}
                    value={customThresholdInput}
                    onChange={(e) => {
                      setCustomThresholdInput(e.target.value);
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v > 0) setThresholdPct(v);
                    }}
                    aria-label={t('自定义美股涨幅门槛', 'Custom US threshold %')}
                  />
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>%</span>
                </div>
              </div>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {effectiveAsOfDate && (
              <span className="cockpit-status cockpit-status-amber mono" style={{ fontSize: 11 }}>
                <span className="cockpit-dot cockpit-dot-amber" />
                截面日 {effectiveAsOfDate} · 自动挂载次日/次高/次5日/次5高
              </span>
            )}
            {matrixRes?.archiveStatus && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                周期归档 {matrixRes.archiveStatus.coveredDays} 日
              </span>
            )}
            <button
              type="button"
              className="cockpit-util-btn hunter-collapse-toggle"
              onClick={() => setMatrixCollapsed((v) => !v)}
            >
              {matrixCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
              <span>{matrixCollapsed ? t('展开周期矩阵', 'Show Matrix') : t('收起周期矩阵', 'Hide Matrix')}</span>
            </button>
            <button
              type="button"
              className="cockpit-util-btn"
              disabled={loadingMatrix || loadingPool}
              onClick={() => {
                void loadMatrix();
                void loadPool();
                if (selectedEntityKey) void loadEntityTrend(selectedEntityKey);
              }}
              title={t('刷新猎手矩阵与活跃股池', 'Refresh Hunter')}
            >
              <RefreshCw size={12} className={loadingMatrix || loadingPool ? 'spin' : ''} />
            </button>
          </div>
        </div>
      </section>

      {/* Responsive Dual-Pane Workspace */}
      <div className={`hunter-dual-pane ${matrixCollapsed ? 'is-matrix-collapsed' : ''}`}>
        {/* Left Pane: Cycle Matrix + Zero-Baseline Bar Chart */}
        {!matrixCollapsed && (
          <div className="hunter-left-pane">
            {/* Left-Top: 10-Day Cycle Matrix */}
            <section className="cockpit-sheet" style={{ minWidth: 0 }}>
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h2 className="cockpit-sheet-title">
                    {market === 'CN'
                      ? t('近 10 日题材周期热力矩阵', '10-Day Theme Cycle Matrix')
                      : t('近 10 日美股热点板块/ETF 矩阵', '10-Day US Momentum Matrix')}
                  </h2>
                  <span className="cockpit-sheet-meta">
                    {t('点击行下钻单体柱图与右侧活跃股', 'Click row for 20d bar chart & pool filter')}
                  </span>
                </div>
                {selectedEntityKey && (
                  <button
                    type="button"
                    className="cockpit-link-btn"
                    style={{ fontSize: 11 }}
                    onClick={() => {
                      setSelectedEntityKey(null);
                      setSelectedEntityLabel('');
                    }}
                  >
                    <RotateCcw size={11} /> {t('全部活跃股', 'All Active')}
                  </button>
                )}
              </div>

              {matrixError && (
                <div style={{ padding: '8px 14px', fontSize: 12, color: 'var(--crimson)' }} role="alert">
                  {matrixError}
                </div>
              )}

              <div className="table-scroll-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
                {loadingMatrix && matrixEntities.length === 0 ? (
                  <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                    <Loader2 size={14} className="spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
                    {t('正在加载周期矩阵...', 'Loading cycle matrix...')}
                  </div>
                ) : matrixEntities.length === 0 ? (
                  <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                    {t('当前条件暂无上榜题材/热点板块', 'No qualifying themes or sectors')}
                  </div>
                ) : (
                  <table className="cockpit-table hunter-matrix-table">
                    <thead>
                      <tr>
                        <th className="hunter-sticky-col">
                          {market === 'US' ? t('板块 / 代码', 'Sector / Ticker') : t('题材 / 龙头', 'Theme / Leader')}
                        </th>
                        <th className="num-col">{t('总计', 'Sum')}</th>
                        {matrixDates.map((d) => (
                          <th key={d} className="num-col mono" style={{ fontSize: 10.5 }}>
                            {d.slice(5)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {matrixEntities.map((ent) => {
                        const isSelected = selectedEntityKey === ent.key;
                        const displayName = formatEntityLabel(ent.label, ent.tickerCode);
                        return (
                          <tr
                            key={ent.key}
                            className={`clickable ${isSelected ? 'is-selected' : ''}`}
                            onClick={() => {
                              if (isSelected) {
                                setSelectedEntityKey(null);
                                setSelectedEntityLabel('');
                              } else {
                                setSelectedEntityKey(ent.key);
                                setSelectedEntityLabel(displayName);
                              }
                            }}
                          >
                            <td className="hunter-sticky-col">
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                                <span
                                  style={{
                                    fontWeight: isSelected ? 700 : 600,
                                    color: isSelected ? 'var(--navy)' : 'var(--text)',
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    maxWidth: 145,
                                  }}
                                  title={displayName}
                                >
                                  {displayName}
                                </span>
                                {market === 'CN' && ent.chainStatus && ent.chainStatus !== 'neutral' && (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginTop: 1 }}>
                                    {renderHunterChainBadge(ent.chainStatus, ent.sectorPct, ent.chainNote)}
                                  </div>
                                )}
                                {ent.leaderName && (
                                  <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                                    {ent.leaderRole ? (
                                      <span className="hunter-leader-tag" style={{ marginRight: 4 }}>
                                        {ent.leaderRole}
                                      </span>
                                    ) : null}
                                    {ent.leaderName}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="num-col mono" style={{ fontWeight: 700, fontSize: 11.5 }}>
                              {ent.totalCount}
                            </td>
                            {matrixDates.map((d) => {
                              const cell = dayCellMap.get(d)?.get(ent.key);
                              const cnt = cell?.count || 0;
                              const intensity = cnt > 0 ? Math.min(28, 6 + Math.round((cnt / maxCellCount) * 22)) : 0;
                              const bg =
                                cnt > 0
                                  ? `color-mix(in srgb, ${market === 'US' ? 'var(--navy)' : 'var(--crimson)'} ${intensity}%, transparent)`
                                  : undefined;
                              return (
                                <td
                                  key={d}
                                  className="num-col mono"
                                  style={{
                                    background: bg,
                                    fontWeight: cnt > 0 ? 700 : 400,
                                    color: cnt > 0 ? 'var(--text)' : 'var(--text-muted)',
                                    fontSize: 11,
                                  }}
                                  title={
                                    cell
                                      ? `${displayName} · ${d}: ${cnt}家${cell.leaderName ? ` · ${cell.leaderRole || '龙头'} ${cell.leaderName}` : ''}`
                                      : `${displayName} · ${d}: 0`
                                  }
                                >
                                  {cnt > 0 ? cnt : '·'}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </section>

            {/* Left-Bottom: Strict Zero-Baseline Bar Chart */}
            <section className="cockpit-sheet" style={{ minWidth: 0 }}>
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h2 className="cockpit-sheet-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <BarChart3 size={14} color="var(--navy)" />
                    {selectedEntityKey
                      ? `${selectedEntityLabel} · ${t('近 20 日每日家数', '20-Day Count')}`
                      : market === 'CN'
                      ? t('全局每日涨停家数柱图 (0 基线)', 'Global Daily Limit-Ups (Zero-Baseline)')
                      : t(`全局每日 ≥${thresholdPct}% 达标家数 (0 基线)`, `Global ≥${thresholdPct}% Hits (Zero-Baseline)`)}
                  </h2>
                </div>
                {selectedEntityKey && (
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ fontSize: 11 }}
                    onClick={() => {
                      setSelectedEntityKey(null);
                      setSelectedEntityLabel('');
                    }}
                  >
                    {t('查看全局', 'View Global')}
                  </button>
                )}
              </div>
              <div style={{ padding: '8px 12px 10px' }}>{renderZeroBaselineBarChart()}</div>
            </section>
          </div>
        )}

        {/* Right Pane: Two-Stage Active Pool Screener */}
        <div className="hunter-right-pane">
          <section className="cockpit-sheet" style={{ minWidth: 0 }}>
            <div className="cockpit-sheet-head" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Filter size={14} color="var(--teal)" />
                  {selectedEntityKey
                    ? `${selectedEntityLabel} · ${t('活跃股池二段筛', 'Entity Active Pool')}`
                    : t(`近 ${windowDays} 日活跃股池二段筛选`, `${windowDays}D Active Pool Screener`)}
                </h2>
                <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  {poolRes
                    ? `${poolRes.items?.length || 0} / ${poolRes.totalCandidates ?? poolRes.items?.length ?? 0} 只`
                    : ''}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="cockpit-util-btn"
                  onClick={handleResetFilters}
                  title={t('重置全部二段筛选条件', 'Reset filters')}
                >
                  <RotateCcw size={12} /> {t('重置', 'Reset')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={isReplaying || savingTask}
                  title={
                    isReplaying
                      ? t(`历史回溯态（${asOfDate}）下禁止保存盘后自动任务`, 'Blocked in replay')
                      : t('将当前二段筛选条件保存为盘后自动选股任务', 'Save as post-close auto task')
                  }
                  onClick={() => void handleSaveAutoTask()}
                >
                  {savingTask ? <Loader2 size={12} className="spin" /> : <BookmarkPlus size={12} />}
                  {t('保存为盘后自动选股任务', 'Save Auto Task')}
                </button>
              </div>
            </div>

            {/* Stage 2 numeric + signal filters */}
            <div className="hunter-filter-bar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <label className="hunter-inline-field">
                  <span>{t('最小涨幅%', 'Min%')}</span>
                  <input
                    type="number"
                    step="0.5"
                    className="input mono"
                    style={{ width: 62, padding: '2px 6px', fontSize: 11.5 }}
                    placeholder="不限"
                    value={minPct}
                    onChange={(e) => setMinPct(e.target.value)}
                  />
                </label>
                <label className="hunter-inline-field">
                  <span>{market === 'US' ? t('最低成交(亿$)', 'MinAmt($B/100M)') : t('最低成交(亿)', 'MinAmt(亿)')}</span>
                  <input
                    type="number"
                    step="0.5"
                    className="input mono"
                    style={{ width: 64, padding: '2px 6px', fontSize: 11.5 }}
                    placeholder="不限"
                    value={minAmountYi}
                    onChange={(e) => setMinAmountYi(e.target.value)}
                  />
                </label>
                <label className="hunter-inline-field">
                  <span>{t('最小换手%', 'MinTurn%')}</span>
                  <input
                    type="number"
                    step="0.5"
                    className="input mono"
                    style={{ width: 60, padding: '2px 6px', fontSize: 11.5 }}
                    placeholder="不限"
                    value={minTurnoverPct}
                    onChange={(e) => setMinTurnoverPct(e.target.value)}
                  />
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={onlyLeader}
                    onChange={(e) => setOnlyLeader(e.target.checked)}
                  />
                  <span>{t('只看龙头', 'Leaders Only')}</span>
                </label>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('白盒信号', 'Signals')}:</span>
                {WHITEBOX_SIGNAL_CHIPS.map((sig) => {
                  const active = selectedSignalIds.includes(sig.id);
                  return (
                    <button
                      key={sig.id}
                      type="button"
                      className={`st-mini-tab ${active ? 'active' : ''}`}
                      onClick={() => handleToggleSignalFilter(sig.id)}
                    >
                      {sig.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {poolError && (
              <div style={{ padding: '8px 14px', fontSize: 12, color: 'var(--crimson)' }} role="alert">
                {poolError}
              </div>
            )}

            {(() => {
              const poolMeta = poolRes as (HunterScreenPoolResponse & {
                signalFilterApplied?: boolean;
                warning?: string | null;
              }) | null;
              if (poolMeta?.signalFilterApplied !== false || !poolMeta?.warning) return null;
              return (
                <div
                  role="status"
                  style={{
                    margin: '8px 12px 0',
                    padding: '7px 11px',
                    borderRadius: 4,
                    border: '1px solid color-mix(in srgb, var(--amber) 40%, var(--border))',
                    background: 'color-mix(in srgb, var(--amber) 9%, var(--bg-elev))',
                    color: 'var(--amber)',
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <span>
                    {sanitizeDisplayTextV4(poolMeta.warning)}
                    {t('（当前展示未按白盒信号二次过滤的候选列表）', ' (Showing pool without white-box signal filter)')}
                  </span>
                </div>
              );
            })()}

            <div style={{ padding: '8px 12px 12px' }}>
              <CustomizableQuoteTable<HunterPoolStockRow>
                tableId={market === 'US' ? 'hunter_us_pool' : 'hunter_cn_pool'}
                rows={poolRes?.items || []}
                rowKey={(r) => r.secid || r.code}
                columns={poolColumns}
                extraColumns={forwardExtraColumns}
                stickyColumnKey="name"
                getHoverStock={(r) => ({
                  secid: r.secid,
                  code: r.code,
                  name: r.name,
                  market: r.market,
                  price: r.price,
                  changePct: r.pct,
                })}
                emptyText={
                  loadingPool
                    ? t('正在筛选猎手活跃股池...', 'Screening hunter pool...')
                    : t('当前筛选条件下暂无命中标的', 'No matching stocks in active pool')
                }
                maxHeight="clamp(360px, 60vh, 680px)"
              />
            </div>
          </section>
        </div>
      </div>
      </>
      )}
    </div>
  );
};
