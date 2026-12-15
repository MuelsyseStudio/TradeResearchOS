import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  Download,
  GitBranch,
  Layers,
  Loader2,
  PieChart,
  Radio,
  ShieldAlert,
  TrendingUp,
  Zap,
} from 'lucide-react';
import { quantV2 } from '../services/quant-v2-client';
import type { Comparison, CostSensitivityResult, DataStatus, EquityPoint, QualityFlag, Verification } from '../types/quant-v2';
import { useReplay } from '../contexts/ReplayContext';
import { api } from '../api';
import { CRYPTO_ENABLED } from '../config/edition';
import type {
  BacktestResultFull,
  DailyKlinePoint,
  EntityRef,
  QuantWalkForwardResult,
  SymbolTradeMarkers,
  QuantileNavPoint,
} from '../types';
import { InteractiveKlineChart } from './InteractiveKlineChart';
import { useVirtualWindow, VirtualTableSpacerRow } from './VirtualList';
import { ComplianceDisclaimerBanner } from './ComplianceDisclaimerBanner';
import { BacktestDailyCoverage } from './BacktestDailyCoverage';

export function isFiniteQuantNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function quantileNavPath(
  points: QuantileNavPoint[],
  key: keyof QuantileNavPoint,
  x: (index: number) => number,
  y: (value: number) => number,
) {
  let segmentOpen = false;
  return points.map((point, index) => {
    const value = point[key];
    if (!isFiniteQuantNumber(value)) {
      segmentOpen = false;
      return '';
    }
    const command = segmentOpen ? 'L' : 'M';
    segmentOpen = true;
    return command + x(index).toFixed(1) + ',' + y(value).toFixed(1);
  }).join(' ');
}

const QUANTILE_COLORS = ['#10b981', '#0ea5e9', '#64748b', '#f59e0b', '#dc2626', '#7c3aed', '#ec4899'];

function fmtOptNum(val: number | null | undefined, digits = 2, suffix = ''): string {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—';
  return `${Number(val).toFixed(digits)}${suffix}`;
}

function fmtOptSigned(val: number | null | undefined, digits = 2, suffix = ''): string {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—';
  const n = Number(val);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${suffix}`;
}

export type WalkForwardCoverageInfo = {
  completedFolds?: number | null;
  totalFolds?: number | null;
  coveredDates?: number | null;
  expectedDates?: number | null;
  ratio?: number | null;
};

export type WalkForwardFoldExtended = Omit<
  QuantWalkForwardResult['folds'][number],
  'trainSharpe' | 'testMetrics' | 'selectedConfig'
> & {
  status?: string | null;
  oosIncluded?: boolean | null;
  trainSharpe?: number | null;
  selectedConfig?: { buyTopN?: number; holdTopM?: number; [key: string]: unknown } | null;
  testMetrics?: {
    totalReturnPct?: number | null;
    sharpeRatio?: number | null;
    maxDrawdownPct?: number | null;
  } | null;
};

export type WalkForwardResultExtended = Omit<QuantWalkForwardResult, 'folds' | 'oosMetrics' | 'inSampleAvgSharpe'> & {
  status?: string | null;
  completedFolds?: number | null;
  incompleteFolds?: number | null;
  timedOutFolds?: number | null;
  noEligibleFolds?: number | null;
  oosCoverage?: WalkForwardCoverageInfo | null;
  oosMetrics?: {
    totalReturnPct?: number | null;
    annualizedReturnPct?: number | null;
    sharpeRatio?: number | null;
    maxDrawdownPct?: number | null;
    calmarRatio?: number | null;
  } | null;
  inSampleAvgSharpe?: number | null;
  folds?: WalkForwardFoldExtended[] | null;
};

export type WalkForwardStatusKind =
  | 'completed'
  | 'partial'
  | 'incomplete_timeout'
  | 'incomplete_no_eligible'
  | 'incomplete_other';

export interface WalkForwardDisplaySummary {
  kind: WalkForwardStatusKind;
  isComplete: boolean;
  rawStatus: string;
  completedFolds: number;
  totalFolds: number;
  incompleteFolds: number;
  timedOutFolds: number;
  noEligibleFolds: number;
  coveredDates: number | null;
  expectedDates: number | null;
  oosCoveragePctText: string | null;
  badgeLabel: string;
  badgeClass: string;
  tone: 'success' | 'warning' | 'error';
  statusMessage: string;
  bannerText: string;
}

export function formatOptionalQuantNumber(value: unknown, digits = 2): string {
  return isFiniteQuantNumber(value) ? value.toFixed(digits) : '—';
}

export function formatOptionalSignedPct(value: unknown, digits = 2): string {
  if (!isFiniteQuantNumber(value)) return '—';
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

export function formatOptionalDrawdownPct(value: unknown, digits = 2): string {
  if (!isFiniteQuantNumber(value)) return '—';
  const absVal = Math.abs(value);
  const fixed = absVal.toFixed(digits);
  return Number(fixed) === 0 ? `${(0).toFixed(digits)}%` : `-${fixed}%`;
}

export function isWalkForwardFoldComplete(fold: WalkForwardFoldExtended | null | undefined): boolean {
  if (!fold || typeof fold !== 'object') return false;
  if (typeof fold.oosIncluded === 'boolean') return fold.oosIncluded;
  if (typeof fold.status === 'string' && fold.status.trim()) {
    return fold.status.trim() === 'completed';
  }
  if (fold.testMetrics && typeof fold.testMetrics === 'object') {
    return (
      isFiniteQuantNumber(fold.testMetrics.totalReturnPct) ||
      isFiniteQuantNumber(fold.testMetrics.sharpeRatio) ||
      isFiniteQuantNumber(fold.testMetrics.maxDrawdownPct)
    );
  }
  return false;
}

export function describeWalkForwardFoldStatus(fold: WalkForwardFoldExtended | null | undefined): {
  label: string;
  badgeClass: string;
  isComplete: boolean;
} {
  const status = typeof fold?.status === 'string' ? fold.status.trim() : '';
  if (status === 'incomplete_timeout') {
    return { label: '超时未完成', badgeClass: 'badge-crimson', isComplete: false };
  }
  if (status === 'incomplete_no_eligible') {
    return { label: '无达标候选', badgeClass: 'badge-crimson', isComplete: false };
  }
  if (fold?.oosIncluded === false || (status && status !== 'completed')) {
    return {
      label: status ? `未完成 (${status})` : '未纳入 OOS',
      badgeClass: 'badge-amber',
      isComplete: false,
    };
  }
  if (isWalkForwardFoldComplete(fold)) {
    return { label: '已纳入 OOS', badgeClass: 'badge-emerald', isComplete: true };
  }
  return { label: '未纳入 OOS', badgeClass: 'badge-amber', isComplete: false };
}

export function summarizeWalkForwardResult(res: QuantWalkForwardResult): WalkForwardDisplaySummary {
  const r = res as WalkForwardResultExtended;
  const folds = Array.isArray(r.folds) ? r.folds : [];
  const cov = r.oosCoverage && typeof r.oosCoverage === 'object' ? r.oosCoverage : null;
  const rawStatus = typeof r.status === 'string' ? r.status.trim() : '';

  const totalFolds =
    isFiniteQuantNumber(cov?.totalFolds) && cov.totalFolds >= 0 ? Math.trunc(cov.totalFolds) : folds.length;
  const rawCompleted =
    isFiniteQuantNumber(cov?.completedFolds) && cov.completedFolds >= 0
      ? Math.trunc(cov.completedFolds)
      : isFiniteQuantNumber(r.completedFolds) && r.completedFolds >= 0
      ? Math.trunc(r.completedFolds)
      : folds.filter(isWalkForwardFoldComplete).length;
  const completedFolds = totalFolds > 0 ? Math.min(rawCompleted, totalFolds) : rawCompleted;
  const incompleteFolds =
    isFiniteQuantNumber(r.incompleteFolds) && r.incompleteFolds >= 0
      ? Math.trunc(r.incompleteFolds)
      : Math.max(0, totalFolds - completedFolds);
  const timedOutFolds =
    isFiniteQuantNumber(r.timedOutFolds) && r.timedOutFolds >= 0
      ? Math.trunc(r.timedOutFolds)
      : folds.filter((f) => f?.status === 'incomplete_timeout').length;
  const noEligibleFolds =
    isFiniteQuantNumber(r.noEligibleFolds) && r.noEligibleFolds >= 0
      ? Math.trunc(r.noEligibleFolds)
      : folds.filter((f) => f?.status === 'incomplete_no_eligible').length;

  const coveredDates =
    isFiniteQuantNumber(cov?.coveredDates) && cov.coveredDates >= 0 ? Math.trunc(cov.coveredDates) : null;
  const expectedDates =
    isFiniteQuantNumber(cov?.expectedDates) && cov.expectedDates > 0 ? Math.trunc(cov.expectedDates) : null;
  const hasDateCoverage = isFiniteQuantNumber(cov?.ratio) || (coveredDates !== null && expectedDates !== null);
  const coverageRatio = isFiniteQuantNumber(cov?.ratio)
    ? cov.ratio
    : coveredDates !== null && expectedDates !== null
    ? coveredDates / expectedDates
    : null;
  const oosCoveragePctText =
    hasDateCoverage && coverageRatio !== null
      ? `${(Math.min(1, Math.max(0, coverageRatio)) * 100).toFixed(1)}%`
      : null;

  let kind: WalkForwardStatusKind;
  if (rawStatus === 'completed') {
    if (r.ok === false || totalFolds === 0) {
      kind = 'incomplete_other';
    } else if (completedFolds < totalFolds) {
      kind = completedFolds > 0 ? 'partial' : 'incomplete_other';
    } else {
      kind = 'completed';
    }
  } else if (rawStatus === 'partial') {
    kind = 'partial';
  } else if (rawStatus === 'incomplete_timeout') {
    kind = 'incomplete_timeout';
  } else if (rawStatus === 'incomplete_no_eligible') {
    kind = 'incomplete_no_eligible';
  } else if (rawStatus) {
    kind = 'incomplete_other';
  } else if (r.ok === false || totalFolds === 0) {
    kind = 'incomplete_other';
  } else if (completedFolds >= totalFolds) {
    kind = 'completed';
  } else if (completedFolds > 0) {
    kind = 'partial';
  } else if (timedOutFolds > 0) {
    kind = 'incomplete_timeout';
  } else if (noEligibleFolds > 0) {
    kind = 'incomplete_no_eligible';
  } else {
    kind = 'incomplete_other';
  }

  const coverageParts: string[] = [`有效 ${completedFolds}/${totalFolds} Folds`];
  if (oosCoveragePctText) {
    coverageParts.push(
      coveredDates !== null && expectedDates !== null
        ? `OOS 覆盖 ${oosCoveragePctText} (${coveredDates}/${expectedDates} 日)`
        : `OOS 覆盖 ${oosCoveragePctText}`
    );
  }
  const reasonParts: string[] = [];
  if (timedOutFolds > 0) reasonParts.push(`超时 ${timedOutFolds} 折`);
  if (noEligibleFolds > 0) reasonParts.push(`无达标候选 ${noEligibleFolds} 折`);
  const detailText = [...coverageParts, ...reasonParts].join('，');

  if (kind === 'completed') {
    const completeDetail = oosCoveragePctText
      ? `${completedFolds}/${totalFolds} Folds，OOS 覆盖 ${oosCoveragePctText}`
      : `${completedFolds}/${totalFolds} Folds`;
    return {
      kind,
      isComplete: true,
      rawStatus: rawStatus || 'completed',
      completedFolds,
      totalFolds,
      incompleteFolds: 0,
      timedOutFolds,
      noEligibleFolds,
      coveredDates,
      expectedDates,
      oosCoveragePctText,
      badgeLabel: '验证完成',
      badgeClass: 'badge-emerald',
      tone: 'success',
      statusMessage: `Walk-Forward 滚动验证完成（${completeDetail}）`,
      bannerText: '',
    };
  }

  if (kind === 'partial') {
    return {
      kind,
      isComplete: false,
      rawStatus: rawStatus || 'partial',
      completedFolds,
      totalFolds,
      incompleteFolds,
      timedOutFolds,
      noEligibleFolds,
      coveredDates,
      expectedDates,
      oosCoveragePctText,
      badgeLabel: '部分完成',
      badgeClass: 'badge-amber',
      tone: 'warning',
      statusMessage: `Walk-Forward 部分完成（${detailText}）`,
      bannerText: `后端状态：${rawStatus || 'partial'}（部分完成）。${detailText}；未完成折已从样本外拼接剔除，缺失指标以“—”留空。`,
    };
  }

  if (kind === 'incomplete_timeout') {
    return {
      kind,
      isComplete: false,
      rawStatus: rawStatus || 'incomplete_timeout',
      completedFolds,
      totalFolds,
      incompleteFolds,
      timedOutFolds,
      noEligibleFolds,
      coveredDates,
      expectedDates,
      oosCoveragePctText,
      badgeLabel: '未完成 · 验证超时',
      badgeClass: 'badge-crimson',
      tone: 'error',
      statusMessage: `Walk-Forward 未完成：验证超时（${detailText}）`,
      bannerText: `后端状态：${rawStatus || 'incomplete_timeout'}（验证超时未完成）。${detailText}，无可用样本外指标（缺失项以“—”留空）。`,
    };
  }

  if (kind === 'incomplete_no_eligible') {
    return {
      kind,
      isComplete: false,
      rawStatus: rawStatus || 'incomplete_no_eligible',
      completedFolds,
      totalFolds,
      incompleteFolds,
      timedOutFolds,
      noEligibleFolds,
      coveredDates,
      expectedDates,
      oosCoveragePctText,
      badgeLabel: '未完成 · 无达标候选',
      badgeClass: 'badge-crimson',
      tone: 'error',
      statusMessage: `Walk-Forward 未完成：无满足过滤条件的候选参数（${detailText}）`,
      bannerText: `后端状态：${rawStatus || 'incomplete_no_eligible'}（训练折无满足过滤门槛的候选参数）。${detailText}，无可用样本外指标（缺失项以“—”留空）。`,
    };
  }

  const statusTag = rawStatus ? `状态：${rawStatus}，` : '';
  return {
    kind,
    isComplete: false,
    rawStatus,
    completedFolds,
    totalFolds,
    incompleteFolds,
    timedOutFolds,
    noEligibleFolds,
    coveredDates,
    expectedDates,
    oosCoveragePctText,
    badgeLabel: rawStatus ? `未完成 · ${rawStatus}` : '未完成',
    badgeClass: completedFolds > 0 ? 'badge-amber' : 'badge-crimson',
    tone: completedFolds > 0 ? 'warning' : 'error',
    statusMessage: `Walk-Forward 未完成（${statusTag}${detailText}）`,
    bannerText: `后端状态：${rawStatus || 'incomplete'}（未完成）。${detailText}，缺失指标以“—”留空。`,
  };
}

import {FactorFamilyTable,WalkComparison} from './Phase2QuantPanels';
import type {FactorFamily,WalkColumns} from '../types/phase2-quant';

export const CURRENT_CALC_ENGINE_VERSION = 'v2.2-cn-execution';

export function normalizeCalcEngineVersion(version?: string | null): string {
  const trimmed = typeof version === 'string' ? version.trim() : '';
  return trimmed || 'legacy';
}

export function describeCalcEngineVersionMismatch(
  versions: Array<string | null | undefined>,
): { hasMismatch: boolean; versions: string[]; message: string } {
  const unique = Array.from(new Set(versions.map(normalizeCalcEngineVersion)));
  if (unique.length <= 1) {
    return { hasMismatch: false, versions: unique, message: '' };
  }
  const labels = unique.map((v) => (v === 'legacy' ? '历史未标记口径' : v));
  return {
    hasMismatch: true,
    versions: unique,
    message: `跨口径提示：所对照归档来自不同计算引擎版本（${labels.join(' vs ')}），撮合涨跌停、面板风控、Walk-Forward 连续账本或 Sortino 计算口径已升级；对比功能不锁定，差异数据供参考。`,
  };
}

interface BacktestReportViewProps {
  onPromotedRun?: (newRunId: string) => void;
  run: (BacktestResultFull & {
    meta: BacktestResultFull['meta'] & { calcEngineVersion?: string | null };
    accountEvents?: { date: string; symbol: string; kind: string; cash?: number; shareRatio?: number;
      paymentDate?: string; lastValue?: number; carriedValue?: number; halfRecoveryValue?: number; navImpactPct?: number }[];
    valuationOnlyDates?: string[];
    stCoverageGaps?: { date: string; symbols: string[] }[];
  }) | null;
  comparedRuns?: Array<{ runId?: string; meta?: { calcEngineVersion?: string | null; strategyName?: string } } | null>;
  onOpenEntity?: (ref: EntityRef) => void;
  onToast: (msg: string) => void;
}

const CURRENCY_SYMBOL: Record<string, string> = {
  CNY: '¥',
  USD: '$',
  HKD: 'HK$',
  ...(CRYPTO_ENABLED ? { USDT: 'USDT ' } : {}),
  EUR: '€',
  GBP: '£',
  JPY: '¥',
};

function fmtMoney(val: number, currency: string): string {
  const sym = CURRENCY_SYMBOL[currency] || `${currency} `;
  return `${sym}${Number(val || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtSignedPct(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return '—';
  const n = val;
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

export const BacktestReportView: React.FC<BacktestReportViewProps> = ({ run, comparedRuns, onOpenEntity, onToast, onPromotedRun }) => {
  const {isReplaying: versionReplay} = useReplay();
  const [selectedSymbol, setSelectedSymbol] = useState<string>('');
  const [symbolBars, setSymbolBars] = useState<DailyKlinePoint[]>([]);
  const [loadingBars, setLoadingBars] = useState<boolean>(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [detailTab, setDetailTab] = useState<'trades' | 'rejects'>('trades');
  const [publishingLive, setPublishingLive] = useState<boolean>(false);
  const [holdingIdx, setHoldingIdx] = useState<number>(0);
  const [symbolAttrFilter, setSymbolAttrFilter] = useState<'top_win' | 'top_loss' | 'all'>('top_win');

  const holdingsHistory = run?.holdingsHistory || [];
  useEffect(() => {
    setHoldingIdx(holdingsHistory.length > 0 ? holdingsHistory.length - 1 : 0);
  }, [run?.runId, holdingsHistory.length]);

  const handlePublishRunToLiveOverlay = async () => {
    if (!run || run.meta.strategyMode === 'quant_multi_factor') return;
    setPublishingLive(true);
    try {
      const res = await api.publishLiveStrategy({
        strategyId: run.meta.strategyId || '',
        strategyName: run.meta.strategyName,
        strategyMode: run.meta.strategyMode,
        params: run.meta.params || {},
        sourceRunId: run.runId,
        metricsSummary: {
          totalReturnPct: run.metrics.totalReturnPct,
          winRatePct: run.metrics.winRatePct,
          maxDrawdownPct: run.metrics.maxDrawdownPct,
          sharpe: (run.metrics as any).sharpeRatio ?? (run.metrics as any).sharpe ?? null,
        },
        setDefault: true,
      });
      if (res.strategy?.id) {
        try {
          localStorage.setItem('srw_active_live_strategy_id_v1', res.strategy.id);
        } catch {
          // ignore
        }
        window.dispatchEvent(new Event('srw-published-strategies-changed'));
      }
      onToast(`已将「${run.meta.strategyName}」提取为全市场盯盘 B/S 指标！现在打开任意标的 K 线或自选看板即可直接显示「策B / 策S」点位。`);
    } catch (err: any) {
      onToast(`提取实时策略指标失败：${err.message || err}`);
    } finally {
      setPublishingLive(false);
    }
  };

  const symbols = run?.meta?.symbols || [];
  useEffect(() => {
    if (!run) return;
    const tradedSyms = Array.from(new Set(run.trades.map((t) => t.symbol)));
    const first = tradedSyms[0] || run.meta.symbols[0] || '';
    setSelectedSymbol(first);
  }, [run?.runId]);

  useEffect(() => {
    if (!run || !selectedSymbol) {
      setSymbolBars([]);
      return;
    }
    let cancelled = false;
    setLoadingBars(true);
    api
      .getQuantSymbolBars({
        symbol: selectedSymbol,
        market: run.meta.market,
        start: run.meta.startDate,
        end: run.meta.endDate,
        freq: run.meta.freq || '1d',
      })
      .then((res) => {
        if (cancelled) return;
        const pts: DailyKlinePoint[] = [];
        let prevClose: number | null = null;
        for (const b of res.bars || []) {
          const chg = prevClose != null ? Number((b.close - prevClose).toFixed(4)) : null;
          const pct = prevClose != null && prevClose > 0 ? Number((((b.close - prevClose) / prevClose) * 100).toFixed(2)) : null;
          pts.push({
            date: b.time.slice(0, 10),
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            vol: b.volume,
            amt: b.amount,
            ampPct: b.open > 0 ? Number((((b.high - b.low) / b.open) * 100).toFixed(2)) : null,
            pct,
            chg,
            turnoverPct: null,
          });
          prevClose = b.close;
        }
        setSymbolBars(pts);
      })
      .catch(() => {
        if (!cancelled) setSymbolBars([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingBars(false);
      });
    return () => {
      cancelled = true;
    };
  }, [run?.runId, selectedSymbol]);

  const tradeCountBySymbol = useMemo(() => {
    const counts = new Map<string, number>();
    if (!run?.trades) return counts;
    for (const t of run.trades) {
      counts.set(t.symbol, (counts.get(t.symbol) || 0) + 1);
    }
    return counts;
  }, [run?.trades]);

  const tradesScrollRef = useRef<HTMLDivElement | null>(null);
  const rejectsScrollRef = useRef<HTMLDivElement | null>(null);
  const tradesList = run?.trades || [];
  const rejectsList = run?.rejects || [];
  const rejectsTotalCount = Number((run as any)?.rejectsTotalCount ?? (run?.metrics as any)?.rejectCount ?? rejectsList.length);
  const rejectsTruncated = Boolean((run as any)?.rejectsTruncated);

  const tradesWin = useVirtualWindow({
    itemCount: tradesList.length,
    itemHeight: 33,
    overscan: 8,
    threshold: 50,
    scrollRef: tradesScrollRef,
    defaultViewportHeight: 340,
    headerOffset: 34,
  });
  const rejectsWin = useVirtualWindow({
    itemCount: rejectsList.length,
    itemHeight: 33,
    overscan: 8,
    threshold: 50,
    scrollRef: rejectsScrollRef,
    defaultViewportHeight: 300,
    headerOffset: 34,
  });

  const visibleTrades = tradesWin.isVirtualized
    ? tradesList.slice(tradesWin.startIndex, tradesWin.endIndex)
    : tradesList;
  const visibleRejects = rejectsWin.isVirtualized
    ? rejectsList.slice(rejectsWin.startIndex, rejectsWin.endIndex)
    : rejectsList;

  const tradeMarkersForChart = useMemo<SymbolTradeMarkers | null>(() => {
    if (!run || !selectedSymbol) return null;
    const symTrades = run.trades.filter((t) => t.symbol === selectedSymbol);
    if (!symTrades.length) return null;
    return {
      code: selectedSymbol,
      markers: symTrades.map((t, idx) => ({
        id: `${run.runId}_${idx}`,
        date: t.date.slice(0, 10),
        time: t.date.length > 10 ? t.date.slice(11, 16) : '09:30',
        side: t.side,
        price: t.price,
        quantity: t.shares,
        emotionTag: t.pnlPct != null ? `${t.pnlPct >= 0 ? '+' : ''}${t.pnlPct.toFixed(1)}%` : t.side === 'BUY' ? '信号建仓' : '信号平仓',
        cardIds: run.meta.cardRefs || [],
        note: t.reason || '',
      })),
      holdingQty: 0,
      avgCostPrice: null,
      stopLossPrice: null,
    };
  }, [run, selectedSymbol]);

  // 月度收益热力矩阵 Year × 1..12（兼容引擎返回的按年分组矩阵与平铺数组两种形态）
  const monthlyGrid = useMemo(() => {
    if (!run || !Array.isArray(run.monthlyReturns) || !run.monthlyReturns.length) return [];
    const byYear = new Map<number, { months: Record<number, number>; yearTotalPct: number | null }>();
    for (const item of run.monthlyReturns) {
      if (!byYear.has(item.year)) {
        byYear.set(item.year, { months: {}, yearTotalPct: item.yearTotalPct ?? null });
      }
      const bucket = byYear.get(item.year)!;
      if (item.months && typeof item.months === 'object') {
        for (const [k, v] of Object.entries(item.months)) {
          const numV = Number(v);
          if (Number.isFinite(numV)) bucket.months[Number(k)] = numV;
        }
        if (typeof item.yearTotalPct === 'number' && Number.isFinite(item.yearTotalPct)) {
          bucket.yearTotalPct = item.yearTotalPct;
        }
      } else if (typeof item.month === 'number' && typeof item.returnPct === 'number' && Number.isFinite(item.returnPct)) {
        bucket.months[item.month] = item.returnPct;
      }
    }
    return Array.from(byYear.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([year, data]) => {
        const vals = Object.values(data.months).filter((v) => Number.isFinite(v));
        const computedYtd = vals.length ? (vals.reduce((acc, r) => acc * (1 + r / 100), 1) - 1) * 100 : 0;
        const ytdPct = data.yearTotalPct != null && Number.isFinite(data.yearTotalPct) ? data.yearTotalPct : computedYtd;
        return { year, months: data.months, ytdPct };
      });
  }, [run]);

  if (!run) {
    return (
      <div className="panel" style={{ padding: 36, textAlign: 'center', color: 'var(--text-muted)' }}>
        <BarChart3 size={34} style={{ opacity: 0.35, marginBottom: 8 }} />
        <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>尚未选中回测报告</div>
        <div style={{ fontSize: 12.5, marginTop: 4 }}>请在「策略工作区」一键运行回测，或在「历史回测对比」中点击任意一条归档记录查看。</div>
      </div>
    );
  }

  const m = run.metrics;
  const cur = run.meta.currency || 'CNY';
  const curve = run.equityCurve || [];
  const W = 920;
  const H = 220;
  const H_DD = 92;
  const PAD_L = 56;
  const PAD_R = 16;
  const PAD_T = 16;
  const PAD_B = 24;

  const navVals = curve.flatMap((c) => c.benchmarkNav != null && Number.isFinite(c.benchmarkNav) ? [c.nav, c.benchmarkNav] : [c.nav]);
  const minNav = navVals.length ? Math.min(...navVals) * 0.97 : 0.9;
  const maxNav = navVals.length ? Math.max(...navVals) * 1.03 : 1.1;
  const spanNav = Math.max(0.01, maxNav - minNav);
  const minDD = curve.length ? Math.min(-5, ...curve.map((c) => c.drawdownPct)) : -10;

  const xOf = (i: number) => PAD_L + (curve.length <= 1 ? 0 : (i / (curve.length - 1)) * (W - PAD_L - PAD_R));
  const yNav = (v: number) => PAD_T + ((maxNav - v) / spanNav) * (H - PAD_T - PAD_B);
  const yDD = (v: number) => 10 + (v / Math.min(-1, minDD)) * (H_DD - 24);

  const stratPath = curve.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yNav(p.nav).toFixed(1)}`).join(' ');
  const benchPath = curve
    .map((p, i) => {
      if (p.benchmarkNav == null || !Number.isFinite(p.benchmarkNav)) return '';
      const command = i === 0 || curve[i - 1].benchmarkNav == null ? 'M' : 'L';
      return `${command}${xOf(i).toFixed(1)},${yNav(p.benchmarkNav).toFixed(1)}`;
    })
    .join(' ');
  const ddArea = curve.length
    ? `M${xOf(0).toFixed(1)},10 ` +
      curve.map((p, i) => `L${xOf(i).toFixed(1)},${yDD(p.drawdownPct).toFixed(1)}`).join(' ') +
      ` L${xOf(curve.length - 1).toFixed(1)},10 Z`
    : '';

  const activePoint = hoverIdx != null && curve[hoverIdx] ? curve[hoverIdx] : curve[curve.length - 1];
  const pro = run?.proMetrics || null;
  const factorAnalytics = run?.factorAnalytics || null;
  const attribution = run?.attribution || null;
  const attachedFamily = (run as {factorFamily?:FactorFamily} | null)?.factorFamily;
  const walkForward = run?.walkForward || null;
  const tradedSymbolsSorted = (() => {
    const counts = new Map<string, number>();
    for (const t of run.trades) counts.set(t.symbol, (counts.get(t.symbol) || 0) + 1);
    const traded = Array.from(counts.keys()).sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));
    const extras = symbols.filter((s) => !counts.has(s));
    return [...traded, ...extras];
  })();

  const compareVersionNotice = useMemo(() => {
    if (!run || !comparedRuns?.length) return null;
    const versions: Array<string | null | undefined> = [
      run.meta.calcEngineVersion,
      ...comparedRuns.filter(Boolean).map((item) => item?.meta?.calcEngineVersion),
    ];
    const info = describeCalcEngineVersionMismatch(versions);
    return info.hasMismatch ? info : null;
  }, [run, comparedRuns]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {compareVersionNotice && (
        <div
          role="note"
          data-testid="calc-engine-version-notice"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            borderRadius: 6,
            fontSize: 12,
            border: '1px solid color-mix(in srgb, var(--amber) 38%, var(--border))',
            background: 'color-mix(in srgb, var(--amber) 8%, var(--bg-soft))',
            color: 'var(--text-secondary)',
          }}
        >
          <AlertTriangle size={14} color="var(--amber)" style={{ flexShrink: 0 }} />
          <span>{compareVersionNotice.message}</span>
        </div>
      )}
      {!versionReplay && <VersionPanel key={run.runId} runId={run.runId} meta={run.meta} onPromotedRun={onPromotedRun} />}
      {/* 报告头部元信息与导出 */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="badge badge-navy mono">{run.meta.market}</span>
              <span style={{ fontWeight: 700, fontSize: 15.5 }}>{run.meta.strategyName}</span>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{run.runId}</span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <span>区间：<b className="mono">{run.meta.startDate} ~ {run.meta.endDate}</b> ({run.meta.freq})</span>
              <span>撮合：<b>{run.meta.matchMode === 'next_open' ? '次日开盘 (零未来函数)' : '当日收盘'}</b></span>
              <span>初始资金：<b className="mono">{fmtMoney(run.meta.initialCash, cur)}</b></span>
              <span>基准：<b className="mono">{run.meta.benchmark || '-'}</b></span>
              {typeof run.meta.risk?.maxPositionPct === 'number' && (
                <span>
                  单票仓位上限：
                  <b className="mono">{(run.meta.risk.maxPositionPct * 100).toFixed(0)}%</b>
                  {(run.meta.symbols?.length ?? 0) === 1 && run.meta.risk.maxPositionPct < 0.9 && (
                    <span
                      style={{
                        marginLeft: 4,
                        color: 'var(--amber)',
                        fontWeight: 600,
                      }}
                      title="单标的回测受单票上限约束，实际收益与最大回撤均按该仓位比例缩放"
                    >
                      （单标仓位受限，收益/回撤已按上限缩放）
                    </span>
                  )}
                </span>
              )}
              <span>数据源：<b className="mono">{(run.meta.sources || []).join(', ') || '本地行情仓'}</b></span>
              {run.meta.calcEngineVersion && (
                <span>引擎口径：<b className="mono">{run.meta.calcEngineVersion}</b></span>
              )}
              {run.meta.computeTelemetry && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <Zap size={11} color="var(--emerald)" />
                  计算引擎：
                  <b className="mono">
                    {[
                      run.meta.computeTelemetry.mode === 'auto' ? '自动调度' : run.meta.computeTelemetry.mode.toUpperCase(),
                      run.meta.computeTelemetry.usedGpu ? `GPU(${run.meta.computeTelemetry.gpuDevice?.replace(/^NVIDIA\s+GeForce\s+/i, '') || 'CUDA'})` : null,
                      run.meta.computeTelemetry.usedNumba ? 'Numba JIT' : null,
                      run.meta.computeTelemetry.usedMultiprocess ? `CPU ${run.meta.computeTelemetry.workersUsed}核并行` : null,
                      run.meta.computeTelemetry.panelCacheHit ? '内存面板缓存命中' : null,
                    ]
                      .filter(Boolean)
                      .join(' + ')}
                    {run.meta.computeTelemetry.totalMs != null
                      ? ` · ${(run.meta.computeTelemetry.totalMs / 1000).toFixed(2)}s`
                      : ''}
                  </b>
                </span>
              )}
            </div>
            {run.meta.benchmarkFallbackReason && (
              <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--amber)' }}>
                基准提示：{run.meta.benchmarkFallbackReason}
              </p>
            )}
            {m.benchmarkCoverage && (
              <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--text-secondary)' }}>
                基准行情覆盖 {m.benchmarkCoverage.observed}/{m.benchmarkCoverage.total} 根
                {m.benchmarkCoverage.total > 0 && `（${(100 * m.benchmarkCoverage.observed / m.benchmarkCoverage.total).toFixed(1)}%）`}
                {m.benchmarkCoverage.first && ` · 有效区间 ${m.benchmarkCoverage.first} 至 ${m.benchmarkCoverage.last}`}
                {m.excessReturnPct == null && m.benchmarkCoverage.comparableExcessPct != null &&
                  ` · 该区间超额 ${fmtSignedPct(m.benchmarkCoverage.comparableExcessPct)}`}
              </p>
            )}
            {run.meta.survivorshipNote && (
              <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--text-secondary)' }}>{run.meta.survivorshipNote}</p>
            )}
            {run.meta.cardRefs && run.meta.cardRefs.length > 0 && (
              <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <BookOpen size={12} color="var(--navy)" />
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>关联方法论卡片：</span>
                {run.meta.cardRefs.map((cid) => (
                  <button
                    key={cid}
                    type="button"
                    className="badge badge-gold mono"
                    style={{ cursor: 'pointer', border: 'none' }}
                    onClick={() => onOpenEntity?.({ kind: 'methodology', id: cid })}
                  >
                    卡片 {cid}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={publishingLive || run.meta.strategyMode === 'quant_multi_factor'}
              onClick={handlePublishRunToLiveOverlay}
              title={run.meta.strategyMode === 'quant_multi_factor'
                ? '横截面多因子组合请在全市场多因子选股器执行，暂不支持单股 B/S 叠加。'
                : '在单股 K 线与盯盘页显示策略 B/S 买卖信号'}
            >
              {publishingLive ? <Loader2 size={12} className="spin" /> : <Radio size={12} />}
              {run.meta.strategyMode === 'quant_multi_factor' ? '多因子组合暂不支持 B/S 叠加' : '提取为全市场盯盘 B/S 指标'}
            </button>
            <a
              className="btn btn-sm"
              href={`/api/quant/runs/${encodeURIComponent(run.runId)}/csv?kind=trades`}
              download
            >
              <Download size={12} /> 导出成交 CSV
            </a>
            <a
              className="btn btn-sm"
              href={`/api/quant/runs/${encodeURIComponent(run.runId)}/csv?kind=equity`}
              download
            >
              <Download size={12} /> 导出净值 CSV
            </a>
          </div>
        </div>

        {/* 缺口警告（智能汇总 + 点击展开明细，避免数百只标的刷满屏幕） */}
        {!m.tradePnlBasis && !m.benchmarkCoverage && (
          <p className="muted">这份历史归档沿用生成时的计算口径。重新运行后可核对双边费用、按日年化及基准行情覆盖。</p>
        )}
        {!!run.valuationOnlyDates?.length && <p className="muted">以下日期仅用于确认行情结束后的公司行动与退市估值：{run.valuationOnlyDates.join('、')}</p>}
        {!!run.accountEvents?.length && (
          <details className="muted"><summary>公司行动与退市估值（{run.accountEvents.length} 条）</summary>
            {run.accountEvents.map((e, i) => <p key={i}>{e.date} · {e.symbol} · {e.kind}
              {e.shareRatio != null && ` · 股数倍率 ${e.shareRatio.toFixed(4)}`}
              {e.kind === '总回报因子再投资估算' && '（缺分红或拆股明细，按总回报再投资估算份额）'}
              {e.cash != null && ` · 现金 ${fmtMoney(e.cash, cur)}`}{e.paymentDate && ` · 到账日 ${e.paymentDate}`}
              {e.lastValue != null && ` · 最后市值 ${fmtMoney(e.lastValue, cur)} · 隔离时计入 ${fmtMoney(e.carriedValue ?? 0, cur)} · 净值影响 ${fmtSignedPct(e.navImpactPct)}（相对初始本金） · 按末价回收50%时敞口价值 ${fmtMoney(e.halfRecoveryValue ?? 0, cur)}`}
            </p>)}
          </details>
        )}
        {!!run.stCoverageGaps?.length && (
          <details className="muted"><summary>历史 ST 状态缺失，以下候选保留为未知状态（{run.stCoverageGaps.length} 日）</summary>
            {run.stCoverageGaps.map(row => <p key={row.date}>{row.date} · {row.symbols.length} 只 · {row.symbols.join('、')}</p>)}
          </details>
        )}
        {run.meta.marketDataCoverage && (
          <p className="muted">
            本次股票池共 {run.meta.marketDataCoverage.poolSymbols} 只，其中 {run.meta.marketDataCoverage.symbolsWithPrices} 只在回测期间至少有一根有效日线。
            {run.meta.marketDataCoverage.symbolsWithPrices < run.meta.marketDataCoverage.poolSymbols && ' 缺少行情的标的未参与选股。'}
          </p>
        )}
        <BacktestDailyCoverage meta={run.meta} />
      </div>

      {/* 核心绩效 KPI 矩阵 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))', gap: 10 }}>
        {[
          {
            label: '策略累计收益',
            val: fmtSignedPct(m.totalReturnPct),
            sub: `期末 ${fmtMoney(m.finalEquity, cur)}`,
            tone: m.totalReturnPct >= 0 ? 'var(--crimson)' : 'var(--emerald)',
          },
          {
            label: '年化收益率',
            val: fmtSignedPct(m.annualizedReturnPct),
            sub: `基准 ${fmtSignedPct(m.benchmarkReturnPct)}`,
            tone: m.annualizedReturnPct >= 0 ? 'var(--crimson)' : 'var(--emerald)',
          },
          {
            label: '累计超额收益',
            val: fmtSignedPct(m.excessReturnPct),
            sub: `对比 ${run.meta.benchmark || '基准'}${m.excessReturnPct == null ? ' · 全期样本不足' : ''}`,
            tone: m.excessReturnPct == null ? 'var(--text-muted)' : m.excessReturnPct >= 0 ? 'var(--crimson)' : 'var(--emerald)',
          },
          {
            label: run.meta.freq !== '1d' ? '最大回撤（含盘中）' : '最大回撤',
            val: formatOptionalDrawdownPct(m.maxDrawdownPct, 2),
            sub: m.maxDrawdownStart ? `${m.maxDrawdownStart}→${m.maxDrawdownEnd}` : '无回撤',
            tone: 'var(--emerald)',
          },
          {
            label: '夏普 / 索提诺',
            val: `${m.sharpeRatio.toFixed(2)} / ${m.sortinoRatio.toFixed(2)}`,
            sub: `卡玛 ${m.calmarRatio.toFixed(2)} · Rf ${((m.riskFreeRate ?? 0) * 100).toFixed(1)}%`,
            tone: 'var(--navy)',
          },
          {
            label: '胜率 / 盈亏比',
            val: `${m.winRatePct.toFixed(1)}% / ${m.profitLossRatio.toFixed(2)}`,
            sub:
              m.avgWin != null && m.avgLoss != null
                ? `均盈 +${fmtMoney(m.avgWin, cur)}${m.avgWinPct ? ` (+${m.avgWinPct.toFixed(1)}%)` : ''} · 均亏 -${fmtMoney(m.avgLoss, cur)}${m.avgLossPct ? ` (-${m.avgLossPct.toFixed(1)}%)` : ''} · ${m.closedTradeCount} 笔`
                : `${m.closedTradeCount} 笔平仓 · ${m.tradePnlBasis ? '已扣双边费用' : '历史归档口径'}`,
            tone: 'var(--text-primary)',
          },
          {
            label: '累计交易费用 / 拒单',
            val: fmtMoney(m.totalFees, cur),
            sub: `换手 ${m.turnoverRatio.toFixed(2)}x · 拒单 ${m.rejectCount} 笔`,
            tone: 'var(--text-secondary)',
          },
        ].map((k) => (
          <div key={k.label} className="panel" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{k.label}</div>
            <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: k.tone, marginTop: 3 }}>
              {k.val}
            </div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
              {k.sub}
            </div>
          </div>
        ))}
      </div>

      {/* 私募级扩展绩效 KPI 行 */}
      {pro && (
        <div className="panel" style={{ padding: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13 }}>
              <Activity size={14} color="var(--navy)" />
              <span>私募级组合绩效与交易摩擦审计</span>
              {run?.meta?.universeId && (
                <span className="badge badge-navy mono" style={{ fontSize: 10.5 }}>
                  池: {run.meta.universeId}
                </span>
              )}
            </div>
            {run?.meta?.pitNote && (
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }} title={run.meta.pitNote}>
                PIT 口径：{run.meta.pitNote.slice(0, 56)}...
              </span>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(148px, 1fr))', gap: 8 }}>
            {[
              {
                label: '信息比率 (IR)',
                val: fmtOptNum(pro.informationRatio, 2),
                sub: `跟踪误差 TE ${fmtOptNum(pro.trackingErrorPct, 2, '%')}`,
                tone: (pro.informationRatio ?? 0) >= 0.5 ? 'var(--crimson)' : 'var(--navy)',
              },
              {
                label: 'CAPM Alpha / Beta',
                val: fmtOptSigned(pro.alphaAnnualPct, 2, '%'),
                sub: `Beta ${fmtOptNum(pro.beta, 2)}`,
                tone: (pro.alphaAnnualPct ?? 0) >= 0 ? 'var(--crimson)' : 'var(--emerald)',
              },
              {
                label: '年化波动率',
                val: fmtOptNum(pro.annualVolatilityPct, 2, '%'),
                sub: `年化换手 ${fmtOptNum(pro.annualTurnoverRatio, 2, 'x')}`,
                tone: 'var(--text-primary)',
              },
              {
                label: '最大回撤修复',
                val: pro.maxDrawdownRecoveryDays != null ? `${pro.maxDrawdownRecoveryDays} 日` : '尚未修复',
                sub: `日均持股 ${fmtOptNum(pro.avgHoldingsCount, 1)} 只`,
                tone: 'var(--navy)',
              },
              {
                label: '市场冲击成本',
                val: fmtMoney(pro.totalImpactCost, cur),
                sub: `融券费用 ${fmtMoney(pro.totalShortBorrowFee, cur)}`,
                tone: 'var(--amber)',
              },
              {
                label: '涨跌停重试成交',
                val: `${pro.retriedFillsCount ?? run?.retriedFillsCount ?? 0} 笔`,
                sub: `过期撤单 ${pro.expiredRetryCount ?? run?.expiredRetryCount ?? 0} 笔`,
                tone: 'var(--text-secondary)',
              },
            ].map((item) => (
              <div
                key={item.label}
                style={{
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--bg-subtle)',
                  border: '1px solid var(--border)',
                }}
              >
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{item.label}</div>
                <div className="mono" style={{ fontSize: 15, fontWeight: 800, color: item.tone, marginTop: 2 }}>
                  {item.val}
                </div>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                  {item.sub}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 交互式双线净值曲线 + 水下回撤图 */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <TrendingUp size={16} color="var(--navy)" />
            <span style={{ fontWeight: 700, fontSize: 13.5 }}>策略净值 vs 基准净值 & 动态回撤</span>
            <span style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 10, height: 3, background: '#ef4444', display: 'inline-block' }} /> 策略净值
            </span>
            <span style={{ fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-muted)' }}>
              <span style={{ width: 10, height: 2, background: '#64748b', display: 'inline-block' }} /> 基准 ({run.meta.benchmark})
            </span>
          </div>
          {activePoint && (
            <div className="mono" style={{ fontSize: 11.5, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <span>日期: <b>{activePoint.date}</b></span>
              <span style={{ color: '#ef4444' }}>策略NAV: <b>{activePoint.nav.toFixed(4)}</b></span>
              <span style={{ color: 'var(--text-muted)' }}>
                基准NAV: <b>{activePoint.benchmarkNav != null && Number.isFinite(activePoint.benchmarkNav) ? activePoint.benchmarkNav.toFixed(4) : '—'}</b>
              </span>
              <span style={{ color: 'var(--emerald)' }}>回撤: <b>{activePoint.drawdownPct.toFixed(2)}%</b></span>
              <span>仓位: <b>{activePoint.positionPct.toFixed(1)}%</b></span>
            </div>
          )}
        </div>

        <svg
          viewBox={`0 0 ${W} ${H}`}
          style={{ width: '100%', height: 215, display: 'block', cursor: 'crosshair' }}
          onMouseLeave={() => setHoverIdx(null)}
          onMouseMove={(e) => {
            if (!curve.length) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const relX = ((e.clientX - rect.left) / rect.width) * W;
            const ratio = Math.max(0, Math.min(1, (relX - PAD_L) / (W - PAD_L - PAD_R)));
            setHoverIdx(Math.round(ratio * (curve.length - 1)));
          }}
        >
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const val = minNav + (1 - t) * spanNav;
            const y = PAD_T + t * (H - PAD_T - PAD_B);
            return (
              <g key={t}>
                <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} stroke="var(--border)" strokeDasharray="3 3" />
                <text x={PAD_L - 6} y={y + 3} textAnchor="end" fontSize="10" fill="var(--text-muted)" className="mono">
                  {val.toFixed(2)}
                </text>
              </g>
            );
          })}
          {/* 1.00 基准平线 */}
          {minNav < 1 && maxNav > 1 && (
            <line x1={PAD_L} y1={yNav(1)} x2={W - PAD_R} y2={yNav(1)} stroke="var(--border-strong)" strokeDasharray="4 4" />
          )}
          <path d={benchPath} fill="none" stroke="#64748b" strokeWidth="1.6" strokeDasharray="4 2" />
          <path d={stratPath} fill="none" stroke="#ef4444" strokeWidth="2.2" />
          {hoverIdx != null && curve[hoverIdx] && (
            <>
              <line x1={xOf(hoverIdx)} y1={PAD_T} x2={xOf(hoverIdx)} y2={H - PAD_B} stroke="var(--navy)" strokeDasharray="2 2" />
              <circle cx={xOf(hoverIdx)} cy={yNav(curve[hoverIdx].nav)} r="4" fill="#ef4444" stroke="#fff" strokeWidth="1.5" />
              {curve[hoverIdx].benchmarkNav != null && <circle
                cx={xOf(hoverIdx)}
                cy={yNav(curve[hoverIdx].benchmarkNav!)}
                r="3.5"
                fill="#64748b"
                stroke="#fff"
                strokeWidth="1.2"
              />}
            </>
          )}
          {curve.length > 0 && (
            <>
              <text x={PAD_L} y={H - 5} fontSize="10" fill="var(--text-muted)" className="mono">{curve[0].date}</text>
              <text x={W - PAD_R} y={H - 5} textAnchor="end" fontSize="10" fill="var(--text-muted)" className="mono">{curve[curve.length - 1].date}</text>
            </>
          )}
        </svg>

        {/* 水下回撤面积图 */}
        <svg viewBox={`0 0 ${W} ${H_DD}`} style={{ width: '100%', height: 84, display: 'block', marginTop: 4 }}>
          <line x1={PAD_L} y1={10} x2={W - PAD_R} y2={10} stroke="var(--border)" />
          <text x={PAD_L - 6} y={14} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">0%</text>
          <text x={PAD_L - 6} y={H_DD - 10} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">
            {minDD.toFixed(0)}%
          </text>
          <path d={ddArea} fill="rgba(16, 185, 129, 0.22)" stroke="#10b981" strokeWidth="1.2" />
        </svg>
      </div>

      {/* 因子 IC / Rank IC 与 5 分组分层收益面板 */}
      {factorAnalytics && (
        <div className="panel" style={{ padding: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Layers size={15} color="var(--navy)" />
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>因子 IC / Rank IC 与 {factorAnalytics.nQuantiles || 5} 分组分层收益检验</span>
              <span className="badge badge-navy mono" style={{ fontSize: 10.5 }}>
                前瞻 {factorAnalytics.forwardDays} 日
              </span>
            </div>
            <div className="mono" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11.5 }}>
              <span>IC均值: <b>{fmtOptSigned(factorAnalytics.icMean, 4)}</b></span>
              <span>Rank IC: <b style={{ color: (factorAnalytics.rankIcMean ?? 0) >= 0 ? 'var(--crimson)' : 'var(--emerald)' }}>{fmtOptSigned(factorAnalytics.rankIcMean, 4)}</b></span>
              <span>ICIR: <b>{fmtOptNum(factorAnalytics.icir, 2)}</b></span>
              <span>Rank ICIR: <b style={{ color: 'var(--navy)' }}>{fmtOptNum(factorAnalytics.rankIcir, 2)}</b></span>
              <span>IC胜率: <b>{fmtOptNum(factorAnalytics.icPositiveRatePct, 1, '%')}</b></span>
              <span>单调性: <b style={{ color: (factorAnalytics.monotonicityScore ?? 0) >= 0.6 ? 'var(--crimson)' : 'var(--text-primary)' }}>{fmtOptNum(factorAnalytics.monotonicityScore, 2)}</b></span>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 12 }}>
            {/* 5分组累计净值曲线 SVG */}
            {(() => {
              const qData = factorAnalytics.quantileNav || [];
              const nQ = factorAnalytics.nQuantiles || 5;
              const qKeys = Array.from({ length: nQ }, (_, i) => `Q${i + 1}` as const);
              const allKeys = [...qKeys, 'longShort'] as const;
              const qW = 460;
              const qH = 190;
              const qPadL = 44;
              const qPadR = 14;
              const qPadT = 14;
              const qPadB = 22;
              const vals = qData.flatMap((pt) => allKeys.map((k) => pt[k]).filter(isFiniteQuantNumber));
              const minV = vals.length ? Math.min(...vals, 0.95) * 0.98 : 0.9;
              const maxV = vals.length ? Math.max(...vals, 1.05) * 1.02 : 1.1;
              const span = Math.max(0.01, maxV - minV);
              const qx = (i: number) => qPadL + (qData.length <= 1 ? 0 : (i / (qData.length - 1)) * (qW - qPadL - qPadR));
              const qy = (v: number) => qPadT + ((maxV - v) / span) * (qH - qPadT - qPadB);
              const lastPt = qData[qData.length - 1];
              const lastValue = (key: keyof QuantileNavPoint) => fmtOptNum(lastPt?.[key] as number | null | undefined);
              return (
                <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 12 }}>分组净值分层曲线 (Q1最低 → Q{nQ}最高 + 多空)</span>
                    <div className="mono" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 10.5 }}>
                      {qKeys.map((k, idx) => (
                        <span key={k} style={{ color: QUANTILE_COLORS[idx % QUANTILE_COLORS.length], fontWeight: idx === nQ - 1 ? 700 : 500 }}>
                          {k}{isFiniteQuantNumber(lastPt?.[k]) ? ' ' + lastValue(k) : ''}
                        </span>
                      ))}
                      <span style={{ color: 'var(--navy)', fontWeight: 700 }}>
                        L-S{isFiniteQuantNumber(lastPt?.longShort) ? ' ' + lastValue('longShort') : ''}
                      </span>
                    </div>
                  </div>
                  {qData.length < 2 || vals.length === 0 ? (
                    <div style={{ padding: 28, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>有效分组期数不足</div>
                  ) : (
                    <svg viewBox={`0 0 ${qW} ${qH}`} style={{ width: '100%', height: 180, display: 'block' }}>
                      {[0, 0.5, 1].map((f) => {
                        const v = minV + (1 - f) * span;
                        const y = qPadT + f * (qH - qPadT - qPadB);
                        return (
                          <g key={f}>
                            <line x1={qPadL} y1={y} x2={qW - qPadR} y2={y} stroke="var(--border)" strokeDasharray="3 3" />
                            <text x={qPadL - 5} y={y + 3} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">
                              {v.toFixed(2)}
                            </text>
                          </g>
                        );
                      })}
                      {qKeys.map((k, idx) => {
                        const d = quantileNavPath(qData, k, qx, qy);
                        return (
                          <path
                            key={k}
                            d={d}
                            fill="none"
                            stroke={QUANTILE_COLORS[idx % QUANTILE_COLORS.length]}
                            strokeWidth={idx === nQ - 1 ? '2.1' : '1.3'}
                          />
                        );
                      })}
                      <path
                        d={quantileNavPath(qData, 'longShort', qx, qy)}
                        fill="none"
                        stroke="var(--navy)"
                        strokeWidth="1.8"
                        strokeDasharray="4 2"
                      />
                      <text x={qPadL} y={qH - 5} fontSize="9.5" fill="var(--text-muted)" className="mono">{qData[0].date}</text>
                      <text x={qW - qPadR} y={qH - 5} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">{qData[qData.length - 1].date}</text>
                    </svg>
                  )}
                </div>
              );
            })()}

            {/* Rank IC 时序柱状图 SVG */}
            {(() => {
              const pts = factorAnalytics.icSeries || [];
              const vals = pts.map((p) => p.rankIc).filter(isFiniteQuantNumber);
              const bW = 460;
              const bH = 190;
              const bPadL = 40;
              const bPadR = 12;
              const bPadT = 14;
              const bPadB = 22;
              const maxAbs = Math.max(0.2, ...vals.map((v) => Math.abs(v)));
              const midY = bPadT + (bH - bPadT - bPadB) / 2;
              const halfH = (bH - bPadT - bPadB) / 2;
              const innerW = bW - bPadL - bPadR;
              const barW = pts.length ? Math.max(2, Math.min(12, innerW / pts.length - 1.5)) : 4;
              return (
                <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 12 }}>各期 Rank IC 序列 ({vals.length} 期)</span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>红正 / 绿负</span>
                  </div>
                  {vals.length === 0 ? (
                    <div style={{ padding: 28, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>暂无有效 IC 期次</div>
                  ) : (
                    <svg viewBox={`0 0 ${bW} ${bH}`} style={{ width: '100%', height: 180, display: 'block' }}>
                      <line x1={bPadL} y1={midY} x2={bW - bPadR} y2={midY} stroke="var(--border-strong)" />
                      <text x={bPadL - 5} y={bPadT + 4} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">+{maxAbs.toFixed(2)}</text>
                      <text x={bPadL - 5} y={midY + 3} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">0</text>
                      <text x={bPadL - 5} y={bH - bPadB} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">-{maxAbs.toFixed(2)}</text>
                      {pts.map((p, i) => {
                        const v = p.rankIc;
                        if (!isFiniteQuantNumber(v)) return null;
                        const x = bPadL + (i / Math.max(1, pts.length)) * innerW;
                        const h = (Math.abs(v) / maxAbs) * halfH;
                        const y = v >= 0 ? midY - h : midY;
                        return (
                          <rect
                            key={`${p.date}-${i}`}
                            x={x}
                            y={y}
                            width={barW}
                            height={Math.max(1, h)}
                            fill={v >= 0 ? '#dc2626' : '#10b981'}
                            opacity={0.82}
                          >
                            <title>{`${p.date} → ${p.forwardDate}: RankIC=${fmtOptSigned(p.rankIc, 3)}, IC=${fmtOptSigned(p.ic, 3)} (N=${p.count})`}</title>
                          </rect>
                        );
                      })}
                      <text x={bPadL} y={bH - 5} fontSize="9.5" fill="var(--text-muted)" className="mono">{pts[0].date}</text>
                      <text x={bW - bPadR} y={bH - 5} textAnchor="end" fontSize="9.5" fill="var(--text-muted)" className="mono">{pts[pts.length - 1].date}</text>
                    </svg>
                  )}
                </div>
              );
            })()}
          </div>

          {/* 单因子 IC 拆解表 */}
          {factorAnalytics.byFactor && Object.keys(factorAnalytics.byFactor).length > 1 && (
            <div style={{ marginTop: 10, overflowX: 'auto' }}>
              <table className="data-table mono" style={{ width: '100%', fontSize: 11.5 }}>
                <thead>
                  <tr>
                    <th>单因子 ID</th>
                    <th style={{ textAlign: 'right' }}>IC 均值</th>
                    <th style={{ textAlign: 'right' }}>Rank IC 均值</th>
                    <th style={{ textAlign: 'right' }}>ICIR</th>
                    <th style={{ textAlign: 'right' }}>Rank ICIR</th>
                    <th style={{ textAlign: 'right' }}>IC 胜率</th>
                    <th style={{ textAlign: 'right' }}>分组单调性</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(factorAnalytics.byFactor).map(([fid, fstat]) => (
                    <tr key={fid}>
                      <td style={{ fontWeight: 700 }}>{fid}</td>
                      <td style={{ textAlign: 'right' }}>{fmtOptSigned(fstat.icMean, 4)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: (fstat.rankIcMean ?? 0) >= 0 ? 'var(--crimson)' : 'var(--emerald)' }}>
                        {fmtOptSigned(fstat.rankIcMean, 4)}
                      </td>
                      <td style={{ textAlign: 'right' }}>{fmtOptNum(fstat.icir, 2)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{fmtOptNum(fstat.rankIcir, 2)}</td>
                      <td style={{ textAlign: 'right' }}>{fmtOptNum(fstat.icPositiveRatePct, 1, '%')}</td>
                      <td style={{ textAlign: 'right' }}>{fmtOptNum(fstat.monotonicityScore, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* 行业与个股收益归因 + 持仓演变时间轴 */}
      {(attribution || holdingsHistory.length > 0) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {attribution && (attribution.bySector?.length > 0 || attribution.bySymbol?.length > 0) && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 14 }}>
              {/* 行业收益归因 */}
              <div className="panel" style={{ padding: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13.5, marginBottom: 10 }}>
                  <PieChart size={15} color="var(--navy)" />
                  <span>行业收益归因 ({attribution.bySector.length} 个行业)</span>
                </div>
                {(() => {
                  const sorted = [...attribution.bySector].sort((a, b) => b.totalPnl - a.totalPnl);
                  const maxAbs = Math.max(1, ...sorted.map((s) => Math.abs(s.totalPnl)));
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7, maxHeight: 280, overflowY: 'auto' }}>
                      {sorted.map((s) => {
                        const pctW = Math.max(3, (Math.abs(s.totalPnl) / maxAbs) * 100);
                        const pos = s.totalPnl >= 0;
                        return (
                          <div key={s.sector} style={{ display: 'grid', gridTemplateColumns: '110px 1fr 110px', gap: 8, alignItems: 'center', fontSize: 12 }}>
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }} title={s.sector}>
                              {s.sector}
                            </span>
                            <div style={{ height: 8, borderRadius: 4, background: 'var(--bg-subtle)', overflow: 'hidden' }}>
                              <div
                                style={{
                                  width: `${pctW.toFixed(1)}%`,
                                  height: '100%',
                                  background: pos ? 'var(--crimson)' : 'var(--emerald)',
                                  borderRadius: 4,
                                }}
                              />
                            </div>
                            <span className="mono" style={{ textAlign: 'right', fontWeight: 700, color: pos ? 'var(--crimson)' : 'var(--emerald)' }}>
                              {pos ? '+' : ''}{fmtMoney(s.totalPnl, cur)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>

              {/* 个股收益归因 */}
              <div className="panel" style={{ padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 6 }}>
                  <span style={{ fontWeight: 700, fontSize: 13.5 }}>个股收益归因 ({attribution.bySymbol.length} 只)</span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {(
                      [
                        ['top_win', '盈利 Top'],
                        ['top_loss', '拖累 Top'],
                        ['all', '全部'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        className={`btn btn-sm ${symbolAttrFilter === k ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setSymbolAttrFilter(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>
                {(() => {
                  const base = [...attribution.bySymbol];
                  const rows =
                    symbolAttrFilter === 'top_win'
                      ? base.sort((a, b) => b.totalPnl - a.totalPnl).slice(0, 10)
                      : symbolAttrFilter === 'top_loss'
                      ? base.sort((a, b) => a.totalPnl - b.totalPnl).slice(0, 10)
                      : base.sort((a, b) => Math.abs(b.totalPnl) - Math.abs(a.totalPnl)).slice(0, 40);
                  return (
                    <div style={{ maxHeight: 280, overflowY: 'auto' }}>
                      <table className="data-table mono" style={{ width: '100%', fontSize: 11.5 }}>
                        <thead>
                          <tr>
                            <th>标的</th>
                            <th>行业</th>
                            <th style={{ textAlign: 'right' }}>已实现</th>
                            <th style={{ textAlign: 'right' }}>浮盈亏</th>
                            <th style={{ textAlign: 'right' }}>合计 PnL</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((r) => (
                            <tr
                              key={r.symbol}
                              style={{ cursor: 'pointer' }}
                              title="点击切换下方 K 线 B/S 复盘标的"
                              onClick={() => r.symbol && setSelectedSymbol(r.symbol)}
                            >
                              <td style={{ fontWeight: 700, color: 'var(--navy)' }}>
                                {r.symbol}
                                {r.symbol && run.meta.symbolNames?.[r.symbol] && run.meta.symbolNames[r.symbol] !== r.symbol
                                  ? ` ${run.meta.symbolNames[r.symbol]}`
                                  : ''}
                              </td>
                              <td style={{ color: 'var(--text-muted)' }}>{r.sector}</td>
                              <td style={{ textAlign: 'right' }}>{r.realizedPnl >= 0 ? '+' : ''}{r.realizedPnl.toFixed(0)}</td>
                              <td style={{ textAlign: 'right' }}>{r.unrealizedPnl >= 0 ? '+' : ''}{r.unrealizedPnl.toFixed(0)}</td>
                              <td style={{ textAlign: 'right', fontWeight: 700, color: r.totalPnl >= 0 ? 'var(--crimson)' : 'var(--emerald)' }}>
                                {r.totalPnl >= 0 ? '+' : ''}{fmtMoney(r.totalPnl, cur)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {/* 持仓演变时间轴 */}
          {holdingsHistory.length > 0 && (() => {
            const safeIdx = Math.max(0, Math.min(holdingsHistory.length - 1, holdingIdx));
            const snap = holdingsHistory[safeIdx];
            const sectorPairs = Object.entries(snap.sectorWeights || {}).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
            return (
              <div className="panel" style={{ padding: 14 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>持仓演变时间轴与行业敞口快照</div>
                  <div className="mono" style={{ display: 'flex', gap: 12, fontSize: 12, flexWrap: 'wrap' }}>
                    <span>日期: <b style={{ color: 'var(--navy)' }}>{snap.date}</b></span>
                    <span>持股数: <b>{snap.count}</b></span>
                    <span>总敞口: <b>{(snap.grossExposure * 100).toFixed(1)}%</b></span>
                    <span>净敞口: <b>{(snap.netExposure * 100).toFixed(1)}%</b></span>
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{holdingsHistory[0].date}</span>
                  <input
                    type="range"
                    min={0}
                    max={holdingsHistory.length - 1}
                    value={safeIdx}
                    onChange={(e) => setHoldingIdx(Number(e.target.value))}
                    aria-label="持仓日期"
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{holdingsHistory[holdingsHistory.length - 1].date}</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))', gap: 12 }}>
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
                      前十大持仓权重 (点击看 K 线)
                    </div>
                    {snap.topHoldings.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>当日空仓</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {snap.topHoldings.map((h) => {
                          const isShort = h.weight < 0;
                          const pct = Math.abs(h.weight) * 100;
                          return (
                            <div
                              key={h.symbol}
                              style={{ display: 'grid', gridTemplateColumns: '125px 1fr 62px', gap: 8, alignItems: 'center', fontSize: 11.5, cursor: 'pointer' }}
                              onClick={() => setSelectedSymbol(h.symbol)}
                            >
                              <span className="mono" style={{ fontWeight: 600, color: 'var(--navy)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {h.symbol} {run.meta.symbolNames?.[h.symbol] && run.meta.symbolNames[h.symbol] !== h.symbol ? run.meta.symbolNames[h.symbol] : ''}
                              </span>
                              <div style={{ height: 7, borderRadius: 4, background: 'var(--bg-subtle)', overflow: 'hidden' }}>
                                <div style={{ width: `${Math.min(100, pct * 2.5).toFixed(1)}%`, height: '100%', background: isShort ? 'var(--emerald)' : 'var(--navy)' }} />
                              </div>
                              <span className="mono" style={{ textAlign: 'right', fontWeight: 700, color: isShort ? 'var(--emerald)' : 'var(--text-primary)' }}>
                                {isShort ? '-' : ''}{pct.toFixed(1)}%
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 6 }}>
                      行业权重分布 ({sectorPairs.length} 个行业)
                    </div>
                    {sectorPairs.length === 0 ? (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>当日无行业敞口</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {sectorPairs.slice(0, 10).map(([sec, w]) => {
                          const pct = Math.abs(w) * 100;
                          return (
                            <div key={sec} style={{ display: 'grid', gridTemplateColumns: '115px 1fr 62px', gap: 8, alignItems: 'center', fontSize: 11.5 }}>
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sec}</span>
                              <div style={{ height: 7, borderRadius: 4, background: 'var(--bg-subtle)', overflow: 'hidden' }}>
                                <div style={{ width: `${Math.min(100, pct * 2).toFixed(1)}%`, height: '100%', background: w >= 0 ? 'var(--amber)' : 'var(--emerald)' }} />
                              </div>
                              <span className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                                {w < 0 ? '-' : ''}{pct.toFixed(1)}%
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {attachedFamily && <FactorFamilyTable family={attachedFamily}/>}
      {/* Walk-Forward 样本内外滚动验证卡片 */}
      {walkForward && (() => {
        const wfSummary = summarizeWalkForwardResult(walkForward);
        const wfExt = walkForward as WalkForwardResultExtended;
        const oosMetrics = wfExt.oosMetrics;
        const oosRet = oosMetrics?.totalReturnPct;
        const oosSharpe = oosMetrics?.sharpeRatio;
        const oosDd = oosMetrics?.maxDrawdownPct;
        const panelBorder =
          wfSummary.tone === 'error'
            ? 'color-mix(in srgb, var(--crimson) 45%, var(--border))'
            : wfSummary.tone === 'warning'
            ? 'color-mix(in srgb, var(--amber) 50%, var(--border))'
            : undefined;
        return (
          <div className="panel" style={{ padding: 14, borderColor: panelBorder }}>
            <WalkComparison columns={(walkForward as {threeColumnComparison?:WalkColumns}).threeColumnComparison}/>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <GitBranch size={15} color="var(--navy)" />
                <span style={{ fontWeight: 700, fontSize: 13.5 }}>Walk-Forward 样本内外滚动验证报告</span>
                <span
                  className={`badge ${wfSummary.badgeClass} mono`}
                  style={{ fontSize: 10.5 }}
                  data-wf-status={wfSummary.rawStatus || wfSummary.kind}
                >
                  {wfSummary.badgeLabel}
                </span>
                <span className="badge badge-navy mono" style={{ fontSize: 10.5 }}>
                  目标: {walkForward.objective} · 有效 {wfSummary.completedFolds}/{wfSummary.totalFolds} Folds
                  {wfSummary.oosCoveragePctText ? ` · OOS 覆盖 ${wfSummary.oosCoveragePctText}` : ''}
                </span>
              </div>
              <div className="mono" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
                <span>
                  样本外 OOS 夏普:{' '}
                  <b style={{ color: isFiniteQuantNumber(oosSharpe) ? 'var(--navy)' : 'var(--text-muted)' }}>
                    {formatOptionalQuantNumber(oosSharpe, 2)}
                  </b>
                </span>
                <span>样本内均值夏普: <b>{formatOptionalQuantNumber(wfExt.inSampleAvgSharpe, 2)}</b></span>
                <span>
                  过拟合比率 (OOS/IS):{' '}
                  <b
                    style={{
                      color:
                        !isFiniteQuantNumber(wfExt.overfitRatio)
                          ? 'var(--text-muted)'
                          : wfExt.overfitRatio >= 0.6
                          ? 'var(--emerald)'
                          : wfExt.overfitRatio >= 0.3
                          ? 'var(--amber)'
                          : 'var(--crimson)',
                    }}
                  >
                    {formatOptionalQuantNumber(wfExt.overfitRatio, 2)}
                  </b>
                </span>
                <span>
                  OOS 收益:{' '}
                  <b
                    style={{
                      color: !isFiniteQuantNumber(oosRet)
                        ? 'var(--text-muted)'
                        : oosRet >= 0
                        ? 'var(--crimson)'
                        : 'var(--emerald)',
                    }}
                  >
                    {formatOptionalSignedPct(oosRet, 2)}
                  </b>
                </span>
                <span>
                  OOS 最大回撤:{' '}
                  <b style={{ color: isFiniteQuantNumber(oosDd) ? undefined : 'var(--text-muted)' }}>
                    {formatOptionalDrawdownPct(oosDd, 2)}
                  </b>
                </span>
              </div>
            </div>

            {!wfSummary.isComplete && (
              <div
                role="alert"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '8px 12px',
                  marginBottom: 10,
                  borderRadius: 6,
                  fontSize: 12,
                  border: `1px solid ${
                    wfSummary.tone === 'error'
                      ? 'color-mix(in srgb, var(--crimson) 35%, var(--border))'
                      : 'color-mix(in srgb, var(--amber) 40%, var(--border))'
                  }`,
                  background:
                    wfSummary.tone === 'error'
                      ? 'color-mix(in srgb, var(--crimson) 7%, var(--bg-soft))'
                      : 'color-mix(in srgb, var(--amber) 9%, var(--bg-soft))',
                  color: wfSummary.tone === 'error' ? 'var(--crimson)' : 'var(--amber)',
                }}
              >
                <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                <span>{wfSummary.bannerText}</span>
              </div>
            )}

            {wfExt.folds && wfExt.folds.length > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table className="data-table mono" style={{ width: '100%', fontSize: 11.5 }}>
                  <thead>
                    <tr>
                      <th>Fold</th>
                      <th>状态</th>
                      <th>样本内训练期</th>
                      <th>样本外测试期</th>
                      <th style={{ textAlign: 'right' }}>训练夏普</th>
                      <th style={{ textAlign: 'right' }}>OOS 收益</th>
                      <th style={{ textAlign: 'right' }}>OOS 夏普</th>
                      <th style={{ textAlign: 'right' }}>OOS 最大回撤</th>
                      <th>入选配置</th>
                    </tr>
                  </thead>
                  <tbody>
                    {wfExt.folds.map((f) => {
                      const foldStatus = describeWalkForwardFoldStatus(f);
                      const foldRet = f.testMetrics?.totalReturnPct;
                      const foldSharpe = f.testMetrics?.sharpeRatio;
                      const foldDd = f.testMetrics?.maxDrawdownPct;
                      const hasConfig =
                        f.selectedConfig != null &&
                        (f.selectedConfig.buyTopN != null || f.selectedConfig.holdTopM != null);
                      return (
                        <tr key={f.fold}>
                          <td style={{ fontWeight: 700 }}>#{f.fold}</td>
                          <td>
                            <span className={`badge ${foldStatus.badgeClass}`} style={{ fontSize: 10.5 }}>
                              {foldStatus.label}
                            </span>
                          </td>
                          <td>{f.trainStart} ~ {f.trainEnd}</td>
                          <td>{f.testStart} ~ {f.testEnd}</td>
                          <td style={{ textAlign: 'right', color: isFiniteQuantNumber(f.trainSharpe) ? undefined : 'var(--text-muted)' }}>
                            {formatOptionalQuantNumber(f.trainSharpe, 2)}
                          </td>
                          <td
                            style={{
                              textAlign: 'right',
                              fontWeight: isFiniteQuantNumber(foldRet) ? 700 : 400,
                              color: !isFiniteQuantNumber(foldRet)
                                ? 'var(--text-muted)'
                                : foldRet >= 0
                                ? 'var(--crimson)'
                                : 'var(--emerald)',
                            }}
                          >
                            {formatOptionalSignedPct(foldRet, 2)}
                          </td>
                          <td
                            style={{
                              textAlign: 'right',
                              fontWeight: isFiniteQuantNumber(foldSharpe) ? 700 : 400,
                              color: isFiniteQuantNumber(foldSharpe) ? undefined : 'var(--text-muted)',
                            }}
                          >
                            {formatOptionalQuantNumber(foldSharpe, 2)}
                          </td>
                          <td
                            style={{
                              textAlign: 'right',
                              color: isFiniteQuantNumber(foldDd) ? 'var(--emerald)' : 'var(--text-muted)',
                            }}
                          >
                            {formatOptionalDrawdownPct(foldDd, 2)}
                          </td>
                          <td style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                            {hasConfig
                              ? `Top${f.selectedConfig?.buyTopN ?? '-'} / Hold${f.selectedConfig?.holdTopM ?? '-'}`
                              : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        );
      })()}

      {/* K 线 B/S 买卖点实战复盘联动（直接复用 Stage 3 InteractiveKlineChart / klinecharts） */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>K 线 B/S 买卖点实战复盘联动</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              直接读取本次回测对应的本地历史 K 线，叠加所有成交 B/S 标记点与盈亏原因，支持拖拽缩放、指标切换与盲测重演
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {tradedSymbolsSorted.slice(0, 18).map((sym) => {
              const cnt = tradeCountBySymbol.get(sym) || 0;
              return (
                <button
                  key={sym}
                  type="button"
                  className={`btn btn-sm ${selectedSymbol === sym ? 'btn-primary' : ''}`}
                  onClick={() => setSelectedSymbol(sym)}
                >
                  <span className="mono">{sym}</span>
                  <span>{run.meta.symbolNames?.[sym] && run.meta.symbolNames[sym] !== sym ? ` ${run.meta.symbolNames[sym]}` : ''}</span>
                  <span className="badge" style={{ fontSize: 10, padding: '0 4px' }}>{cnt}笔</span>
                </button>
              );
            })}
            {tradedSymbolsSorted.length > 18 && (
              <select
                className="input mono"
                style={{ width: 170, fontSize: 11.5 }}
                value={selectedSymbol}
                onChange={(e) => setSelectedSymbol(e.target.value)}
              >
                {tradedSymbolsSorted.map((sym) => (
                  <option key={sym} value={sym}>
                    {sym} {run.meta.symbolNames?.[sym] && run.meta.symbolNames[sym] !== sym ? run.meta.symbolNames[sym] : ''}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {loadingBars ? (
          <div style={{ padding: 36, textAlign: 'center', color: 'var(--text-muted)' }}>
            <Loader2 size={18} className="spin" /> 正在加载 {selectedSymbol} 历史 K 线...
          </div>
        ) : symbolBars.length > 0 ? (
          <InteractiveKlineChart
            secid={selectedSymbol}
            title={`${selectedSymbol} ${run.meta.symbolNames?.[selectedSymbol] || ''} · 回测 B/S 买卖点复盘`}
            klines={symbolBars}
            timeframe="day"
            currencySymbol={CURRENCY_SYMBOL[cur] || ''}
            tradeMarkers={tradeMarkersForChart}
            height={410}
            onToast={onToast}
          />
        ) : (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
            未读取到 {selectedSymbol} 的 K 线序列。
          </div>
        )}
      </div>

      {/* 月度收益热力表 */}
      {monthlyGrid.length > 0 && (
        <div className="panel" style={{ padding: 14 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>月度收益率热力矩阵 (%)</div>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table mono" style={{ width: '100%', fontSize: 11.5, textAlign: 'center' }}>
              <thead>
                <tr>
                  <th>年份</th>
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((mo) => (
                    <th key={mo}>{mo}月</th>
                  ))}
                  <th>年度合计</th>
                </tr>
              </thead>
              <tbody>
                {monthlyGrid.map((row) => (
                  <tr key={row.year}>
                    <td style={{ fontWeight: 700 }}>{row.year}</td>
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((mo) => {
                      const v = row.months[mo];
                      if (v === undefined) return <td key={mo} style={{ color: 'var(--text-muted)' }}>—</td>;
                      const alpha = Math.min(0.45, Math.abs(v) / 25 + 0.08);
                      const bg = v >= 0 ? `rgba(220, 38, 38, ${alpha.toFixed(2)})` : `rgba(16, 185, 129, ${alpha.toFixed(2)})`;
                      return (
                        <td key={mo} style={{ background: bg, fontWeight: 600 }}>
                          {v >= 0 ? '+' : ''}{v.toFixed(1)}%
                        </td>
                      );
                    })}
                    <td style={{ fontWeight: 800, color: row.ytdPct >= 0 ? 'var(--crimson)' : 'var(--emerald)' }}>
                      {row.ytdPct >= 0 ? '+' : ''}{row.ytdPct.toFixed(1)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 成交明细 & 拒单风控日志 */}
      <div className="panel" style={{ padding: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${detailTab === 'trades' ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setDetailTab('trades')}
            >
              成交明细 ({run.trades.length})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${detailTab === 'rejects' ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setDetailTab('rejects')}
            >
              <ShieldAlert size={12} /> 拒单与风控拦截日志 ({rejectsTotalCount.toLocaleString()}
              {rejectsTruncated ? ` · 展示前 ${rejectsList.length}` : ''})
            </button>
          </div>
        </div>

        {detailTab === 'trades' ? (
          <div ref={tradesScrollRef} style={{ overflowX: 'auto', maxHeight: 340, overflowY: 'auto' }}>
            <table className="data-table" style={{ width: '100%', fontSize: 12 }}>
              <thead style={{ position: 'sticky', top: 0, zIndex: 2, background: 'var(--bg-sidebar)' }}>
                <tr>
                  <th>日期</th>
                  <th>标的</th>
                  <th>方向</th>
                  <th style={{ textAlign: 'right' }}>成交价</th>
                  <th style={{ textAlign: 'right' }}>数量</th>
                  <th style={{ textAlign: 'right' }}>成交额</th>
                  <th style={{ textAlign: 'right' }}>交易费用</th>
                  <th style={{ textAlign: 'right' }}>单笔盈亏</th>
                  <th>信号/风控原因</th>
                </tr>
              </thead>
              <tbody>
                <VirtualTableSpacerRow colSpan={9} height={tradesWin.topPadding} />
                {visibleTrades.map((t, idx) => {
                  const realIdx = tradesWin.isVirtualized ? tradesWin.startIndex + idx : idx;
                  return (
                    <tr key={`${t.date}-${t.symbol}-${realIdx}`} style={{ height: 33 }}>
                      <td className="mono">{t.date}</td>
                      <td className="mono" style={{ fontWeight: 600 }}>{t.symbol}</td>
                      <td>
                        <span className={`badge ${t.side === 'BUY' ? 'badge-crimson' : 'badge-emerald'}`}>{t.side}</span>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>{t.price.toFixed(4)}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{t.shares}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{fmtMoney(t.amount, cur)}</td>
                      <td className="mono" title={t.executionCost == null ? undefined : `含滑点与冲击成本 ${fmtMoney(t.executionCost, cur)}`} style={{ textAlign: 'right', color: 'var(--text-muted)' }}>{t.fee.toFixed(2)}</td>
                      <td
                        className="mono"
                        style={{
                          textAlign: 'right',
                          fontWeight: 700,
                          color: t.pnl == null ? 'var(--text-muted)' : t.pnl >= 0 ? 'var(--crimson)' : 'var(--emerald)',
                        }}
                      >
                        {t.pnl == null ? '—' : `${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)} (${t.pnlPct != null ? fmtSignedPct(t.pnlPct) : ''})`}
                      </td>
                      <td style={{ color: 'var(--text-secondary)' }}>{t.reason}</td>
                    </tr>
                  );
                })}
                <VirtualTableSpacerRow colSpan={9} height={tradesWin.bottomPadding} />
                {tradesList.length === 0 && (
                  <tr>
                    <td colSpan={9} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 18 }}>
                      本次回测期间未触发任何成交信号。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div ref={rejectsScrollRef} style={{ overflowX: 'auto', maxHeight: 300, overflowY: 'auto' }}>
            <table className="data-table" style={{ width: '100%', fontSize: 12 }}>
              <thead style={{ position: 'sticky', top: 0, zIndex: 2, background: 'var(--bg-sidebar)' }}>
                <tr>
                  <th>日期</th>
                  <th>标的</th>
                  <th>方向</th>
                  <th style={{ textAlign: 'right' }}>申请数量</th>
                  <th>拒单 / 拦截原因（T+1 / 涨跌停 / 停牌 / 卡片174监管 / 资金）</th>
                </tr>
              </thead>
              <tbody>
                <VirtualTableSpacerRow colSpan={5} height={rejectsWin.topPadding} />
                {visibleRejects.map((r, idx) => {
                  const realIdx = rejectsWin.isVirtualized ? rejectsWin.startIndex + idx : idx;
                  return (
                    <tr key={`${r.date}-${r.symbol}-${realIdx}`} style={{ height: 33 }}>
                      <td className="mono">{r.date}</td>
                      <td className="mono" style={{ fontWeight: 600 }}>{r.symbol}</td>
                      <td>{r.side}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{r.requestedShares}</td>
                      <td style={{ color: 'var(--amber)' }}>{r.reason}</td>
                    </tr>
                  );
                })}
                <VirtualTableSpacerRow colSpan={5} height={rejectsWin.bottomPadding} />
                {rejectsList.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 18 }}>
                      本次回测未发生任何涨跌停封死、停牌、T+1 或风控拒单记录。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 合规与回测风险边界页脚 */}
      <ComplianceDisclaimerBanner variant="footer" showExecutionBoundary />
    </div>
  );
};

function EquityOverlay({points}: {points: EquityPoint[]}) {
  const paths = (keys: ('original' | 'current' | 'delta')[], height: number) => {
    let min = keys.includes('delta') ? 0 : Infinity, max = keys.includes('delta') ? 0 : -Infinity;
    for (const p of points) for (const k of keys) {
      const v = p[k];
      if (v !== null) { min = Math.min(min,v); max = Math.max(max,v); }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
    const y = (v: number) => height - 10 - (v-min)/Math.max(1e-9,max-min)*(height-20);
    const fmt = (v: number) => v.toLocaleString('zh-CN', {maximumFractionDigits:2});
    const lines = keys.map(k => {
      let line = '', move = true;
      points.forEach((p,i) => {
        const v = p[k];
        if (v === null) { move = true; return; }
        line += (move ? 'M' : 'L') + (i*696/Math.max(1,points.length-1)+94).toFixed(2) + ' ' +
          y(v).toFixed(2);
        move = false;
      });
      return <path key={k} d={line} stroke={k === 'current' ? 'var(--amber)' : 'var(--navy)'} strokeDasharray={k==='current'?'5 4':undefined} vectorEffect="non-scaling-stroke" strokeWidth="2"  fill="none"/>;
    });
    return <>{[...new Set([min,max])].map(v=><g key={v}>
      <line x1="90" x2="790" y1={y(v)} y2={y(v)} stroke="var(--border)" />
      <text x="84" y={y(v)+4} textAnchor="end" fill="var(--text-secondary)" fontSize="11">{fmt(v)}</text>
    </g>)}{lines}</>;
  };
  return <figure style={{margin:0}}><figcaption>原始权益（蓝色实线） · 当前权益（琥珀色虚线）</figcaption>
    <svg viewBox="0 0 800 128" role="img" aria-label="原始与当前权益曲线">{paths(['original','current'],128)}</svg>
    <figcaption>权益差额 · 当前减原始</figcaption>
    <svg viewBox="0 0 800 56" role="img" aria-label="权益差额曲线">{paths(['delta'],56)}</svg>
    <small>{points[0]?.date} 至 {points.at(-1)?.date}</small></figure>;
}
async function exportDiff(runId: string, c: Comparison) {
  const {dataDiff} = await quantV2.fullDiff(runId,c.comparisonId);
  const url = URL.createObjectURL(new Blob([JSON.stringify(dataDiff,null,2)],{type:'application/json'}));
  const a = document.createElement('a');
  a.href=url; a.download=c.comparisonId + '.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}
function TradeChanges({diff}: {diff: Comparison['tradeDiff']}) {
  const [limit,setLimit] = useState(50);
  return <>{(['onlyInOriginal','onlyInCurrent','modified'] as const).map((key,index) => {
    const rows = diff[key];
    return <details key={key}><summary>{['仅原报告','仅当前报告','成交变化'][index]}（{rows.length}）</summary>
      {!!rows.length && <div style={{overflowX:'auto'}}><table className="data-table">
        <thead><tr>{['成交日期','证券','方向','数量','成交价','费用'].map(label=><th key={label}>{label}</th>)}</tr></thead>
        <tbody>{rows.slice(0,limit).map((row,i)=>{
          const current = 'current' in row ? row.current : row;
          const previous = 'original' in row ? row.original : current;
          return <tr key={i}>{(['date','symbol','side','shares','price','fee'] as const).map(field=>
            <td key={field}>{previous[field]!==current[field] && String(previous[field])+' → '}{current[field]??'—'}</td>)}</tr>;
        })}</tbody></table>
        {rows.length>limit && <button className="cockpit-util-btn" onClick={()=>setLimit(limit+50)}>继续显示 50 笔</button>}</div>}
    </details>;
  })}</>;
}

type ComparisonWithVersion = Comparison & {
  originalCalcEngineVersion?: string | null;
  currentCalcEngineVersion?: string | null;
  calcEngineVersionDiff?: { original?: string | null; current?: string | null } | null;
};

function ComparisonRow({c,archiveCalcVersion,onPromote,onExport,busy}: {
  c: ComparisonWithVersion;
  archiveCalcVersion?: string | null;
  onPromote?: () => void;
  onExport: () => void;
  busy: boolean;
}) {
  const [tab,setTab] = useState('数据差异');
  const origVer = c.calcEngineVersionDiff?.original ?? c.originalCalcEngineVersion ?? archiveCalcVersion;
  const curVer = c.calcEngineVersionDiff?.current ?? c.currentCalcEngineVersion ?? CURRENT_CALC_ENGINE_VERSION;
  const verNotice = describeCalcEngineVersionMismatch([origVer, curVer]);
  return <details style={{padding:'8px 0'}}><summary>{c.mode === 'replay_original' ? '原数据复跑' : '当前数据对照'} · {new Date(c.createdAt).toLocaleString()} · {c.exactMatch ? '成交与权益一致' : '成交或权益有变化'}</summary>
    {verNotice.hasMismatch && (
      <div
        role="note"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          margin: '8px 0',
          padding: '6px 10px',
          borderRadius: 6,
          fontSize: 11.5,
          border: '1px solid color-mix(in srgb, var(--amber) 35%, var(--border))',
          background: 'color-mix(in srgb, var(--amber) 7%, var(--bg-soft))',
          color: 'var(--text-secondary)',
        }}
      >
        <AlertTriangle size={13} color="var(--amber)" style={{ flexShrink: 0 }} />
        <span>{verNotice.message}</span>
      </div>
    )}
    <div className="seg-tabs" style={{margin:'8px 0'}}>{['数据差异','成交差异','权益叠图'].map(t =>
      <button className={'seg-tab ' + (t===tab?'active':'')} key={t} aria-pressed={t===tab} onClick={() => setTab(t)}>{t}</button>)}</div>
    {tab==='数据差异' && <div style={{overflowX:'auto'}}><p>共 {c.dataDiff.totalChanges} 处变化 · 展示前 {c.dataDiff.preview.length} 处
      {' '}<button className="cockpit-util-btn" disabled={busy} onClick={onExport}>导出完整 JSON</button></p>
      {!!c.dataDiff.preview.length && <table className="data-table"><thead><tr>{['证券','日期','数据集','字段','原值','现值'].map(v=><th key={v}>{v}</th>)}</tr></thead>
      <tbody>{c.dataDiff.preview.map((r,i)=><tr key={i}><td>{r.symbol||'—'}</td><td>{r.date||'—'}</td><td>{r.table}</td>
        <td>{r.field || (r.changeType==='added' ? '新增行' : r.changeType==='removed' ? '移除行' : '—')}</td><td>{String(r.oldValue??'—')}</td><td>{String(r.newValue??'—')}</td></tr>)}</tbody></table>}</div>}
    {tab==='成交差异' && <><p>首次分歧 {c.firstDivergentDate || '无'}</p><TradeChanges diff={c.tradeDiff}/>
      <table className="data-table"><thead><tr><th>指标</th><th>原报告</th><th>当前</th><th>差额</th></tr></thead>
        <tbody>{Object.entries(c.metricsDiff).map(([k,v])=><tr key={k}><td>{k}</td><td>{String(v.original??'—')}</td><td>{String(v.current??'—')}</td><td>{v.delta?.toFixed(4)??'—'}</td></tr>)}</tbody></table></>}
    {tab==='权益叠图' && <EquityOverlay points={c.equityDiff}/>}
    <button className="btn btn-sm" disabled={busy || !onPromote} onClick={onPromote}>升格为正式新报告</button>
  </details>;
}
function VersionPanel({runId,meta,onPromotedRun}: {runId:string;meta: BacktestResultFull['meta'] & {
  calcEngineVersion?: string | null;
  isFinalHoldoutUnseal?: boolean; unsealReservationToken?: string; holdoutStartDate?: string;
  dataVersionSummary?: {dataDigest:string}; dataQualityFlags?: QualityFlag[]}; onPromotedRun?: (id:string)=>void}) {
  const [state,setState]=useState<DataStatus>();
  const [statusFailed,setStatusFailed]=useState(false);
  const [records,setRecords]=useState<ComparisonWithVersion[]>([]);
  const [verification,setVerification]=useState<Verification>();
  const [costGrid,setCostGrid]=useState<CostSensitivityResult>();
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  useEffect(()=>{
    let active=true;
    const fail=(e:Error)=>{if(active)setError(e.message);};
    quantV2.status(runId).then(s=>{if(active)setState(s);}).catch(e=>{if(active)setStatusFailed(true);fail(e);});
    quantV2.comparisons(runId).then(s=>{if(active)setRecords(s.comparisons);}).catch(fail);
    return ()=>{active=false;};
  },[runId]);
  async function action(label:string,fn:()=>Promise<void>) {
    setBusy(label);setError('');
    try {await fn();} catch(e) {setError(String(e));} finally {setBusy('');}
  }
  const flags = verification?.dataQualityFlags ?? meta.dataQualityFlags ?? [];
  const frozen = meta.isFinalHoldoutUnseal === true || !!meta.unsealReservationToken?.trim() ||
    (!!meta.holdoutStartDate && meta.endDate?.slice(0,10) >= meta.holdoutStartDate);
  const frozenMessage = '终审留出集归档已冻结，禁止用当前库重跑留出期（仅支持按原快照复跑）';
  const enabled = (state?.hasManifest ?? !!meta.dataVersionSummary) && !busy;
  const digest=state?.dataDigest || meta.dataVersionSummary?.dataDigest;
  const engineVersionNotice = describeCalcEngineVersionMismatch([
    meta.calcEngineVersion,
    CURRENT_CALC_ENGINE_VERSION,
    ...records.flatMap((r) => [
      r.calcEngineVersionDiff?.original ?? r.originalCalcEngineVersion ?? meta.calcEngineVersion,
      r.calcEngineVersionDiff?.current ?? r.currentCalcEngineVersion ?? CURRENT_CALC_ENGINE_VERSION,
    ]),
  ]);
  return <section className="cockpit-sheet" style={{padding:14}}>
    <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'baseline'}}><strong>输入数据版本</strong>
      <span role="status">{statusFailed?'当前库版本核对失败':!state?'正在核对数据版本…':state.status==='legacy_no_manifest'?'原始数据版本未留存':
        state.status==='input_consistent'?'当前库输入一致':('当前库已有变动（涉及 '+state.changedSymbols.length+' 只证券 / '+state.changedTables.length+' 项数据集）')}</span>
      {!!state?.addedSymbols?.length && <span>新增成分 {state.addedSymbols.length} 只</span>}
      {!!state?.removedSymbols?.length && <span>移出成分 {state.removedSymbols.length} 只</span>}
      {digest && <code title={digest}>{digest.slice(7,19)}</code>}
      {frozen && <span className="badge" title={frozenMessage}>终审留出集已冻结</span>}</div>
    {engineVersionNotice.hasMismatch && (
      <div
        role="note"
        data-testid="calc-engine-version-notice"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          margin: '8px 0 4px',
          padding: '7px 10px',
          borderRadius: 6,
          fontSize: 11.5,
          border: '1px solid color-mix(in srgb, var(--amber) 38%, var(--border))',
          background: 'color-mix(in srgb, var(--amber) 8%, var(--bg-soft))',
          color: 'var(--text-secondary)',
        }}
      >
        <AlertTriangle size={13} color="var(--amber)" style={{ flexShrink: 0 }} />
        <span>{engineVersionNotice.message}</span>
      </div>
    )}
    <div style={{display:'flex',gap:8,flexWrap:'wrap',margin:'10px 0'}}>
      {(['按原数据复跑','用当前数据对照','3截点未来函数抽检','成本敏感性压力网格'] as const).map((label,i)=><button className="btn btn-sm" key={label} disabled={!enabled || (i===1 && frozen)} title={i===1 && frozen ? frozenMessage : i===3 ? '基于冻结快照一键跑 1x/2x/3x 费用 × 0/5/10/20 bps 滑点矩阵' : undefined}
        onClick={()=>action(label,async()=>{if(i===2)setVerification(await quantV2.verify(runId));else if(i===3)setCostGrid(await quantV2.costSensitivity(runId));else {
          const record=await (i===0?quantV2.replay:quantV2.compare)(runId);setRecords(prev=>[record,...prev]);}})}>{busy===label?'执行中…':label}</button>)}</div>
    {error && <p role="alert">{error}</p>}
    {verification && <div><span className="badge badge-navy">{verification.status}</span>{' '}{verification.cutoffs.join(' / ')}
      {verification.dependency && <p>{verification.dependency.table} · {verification.dependency.symbol} · {verification.dependency.detail}</p>}
      {verification.results.filter(r=>r.divergentFields.length).map(r=><details key={r.cutoff_dt}><summary>{r.cutoff_dt} 状态差异</summary>{r.divergentFields.join('、')} · 最大绝对差 {r.maxAbsDiff}</details>)}</div>}
    {costGrid && <div style={{margin:'10px 0',padding:10,border:'1px solid var(--border)',borderRadius:8,background:'var(--bg-soft)'}}>
      <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center',marginBottom:6}}>
        <strong>成本敏感性压力网格（{costGrid.scenarioCount} 场景）</strong>
        <span className={`badge ${costGrid.robustness.verdict==='robust'?'badge-emerald':costGrid.robustness.verdict==='cost_sensitive'?'badge-amber':'badge-rose'}`}>{costGrid.robustness.label}</span>
        <span style={{fontSize:11.5,color:'var(--text-muted)'}}>收益临界：{costGrid.breakevenReturn.label} · 夏普临界：{costGrid.breakevenSharpe.label}</span>
      </div>
      <div style={{fontSize:11.5,color:'var(--text-secondary)',marginBottom:8}}>{costGrid.robustness.detail}（基线：佣金 {(costGrid.baseline.commissionRate*10000).toFixed(2)}‱ / 卖方印花税 {(costGrid.baseline.sellStampDuty*10000).toFixed(1)}‱ / 滑点 {costGrid.baseline.slippageBps} bps）</div>
      <div style={{overflowX:'auto'}}>
        <table className="data-table" style={{fontSize:11.5}}>
          <thead><tr><th>费用倍数 \ 滑点</th>{costGrid.slippageBpsList.map(s=><th key={s}>{s} bps</th>)}</tr></thead>
          <tbody>{costGrid.feeMultipliers.map(m=><tr key={m}>
            <td><strong>{m}x</strong></td>
            {costGrid.slippageBpsList.map(s=>{
              const cell = costGrid.scenarios.find(x=>x.feeMultiplier===m && x.slippageBps===s);
              if (!cell) return <td key={s}>—</td>;
              const ret = cell.totalReturnPct;
              const bg = ret==null ? undefined : ret > 0 ? 'rgba(16,185,129,0.10)' : 'rgba(244,63,94,0.12)';
              return <td key={s} style={{background:bg,outline:cell.isBaselineMatch?'1px solid var(--teal)':undefined}}>
                <div className="mono" style={{fontWeight:700}}>{ret!=null?`${ret>=0?'+':''}${ret.toFixed(2)}%`:'—'}{cell.isBaselineMatch?' ·基线':''}</div>
                <div className="mono" style={{fontSize:10.5,color:'var(--text-muted)'}}>SR {cell.sharpeRatio!=null?cell.sharpeRatio.toFixed(2):'—'} · 费耗 {cell.feeDragPct.toFixed(2)}%</div>
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
    </div>}
    {flags.length>0 && <ul>{flags.map(f=><li key={f.code} title={f.source}>{f.message} <code>{f.code}</code></li>)}</ul>}
    <details><summary>版本对照记录 ({records.length})</summary>{records.map(c=><ComparisonRow key={c.comparisonId} c={c} archiveCalcVersion={meta.calcEngineVersion} busy={!!busy} onExport={()=>action("导出",()=>exportDiff(runId,c))}
      onPromote={frozen ? undefined : ()=>action('升格',async()=>{const res=await quantV2.promote(runId,c.comparisonId);onPromotedRun?.(res.newRunId);})}/>)}</details>
  </section>;
}
