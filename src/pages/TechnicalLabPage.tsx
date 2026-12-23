import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Calculator,
  ClipboardCopy,
  Crosshair,
  Flame,
  Gauge,
  Loader2,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldAlert,
  Sparkles,
  Thermometer,
  Trash2,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { api } from '../api';
import { sanitizeDisplayTextV4, v4Api } from '../api-v4';
import { currencyPrefixStatic, useI18n } from '../i18n';
import type {
  AiProvider,
  AiSafeConfig,
  EntityRef,
  KlineTimeframe,
  MarketTempOverviewResponse,
  MarketTempSubView,
  RegulatoryWatchItem,
  RuleCardDriftAudit,
  SentimentEntryAction,
  SentimentHoldAction,
  TechnicalAlertRule,
  TechnicalAnalysisResponse,
  TechnicalMetricOption,
  TechnicalRadarResponse,
  TechnicalSignalRole,
  WorkspaceData,
} from '../types';
import type {
  AlertTriggerRecord,
  QuoteColumnDef,
  SignalBarMode,
  SignalCombineMode,
  SignalMatrixSelection,
  SignalMonitorTaskItem,
  SignalReplayHitRow,
  SignalReplayResponse,
  SignalTimeframe,
  WhiteBoxSignalCatalogItem,
} from '../types-v4';
import { AiProviderPicker, isAiProviderReady } from '../components/AiProviderPicker';
import { applyChartDrawingsEvent, InteractiveKlineChart, preserveNewerChartDrawings, type ChartDrawingFields } from '../components/InteractiveKlineChart';
import { TradePlanCardModal } from '../components/TradePlanCardModal';
import { CustomizableQuoteTable, formatQuotePctCell } from '../components/CustomizableQuoteTable';
import { StockHoverTrigger } from '../contexts/HoverKlineContext';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useSlimeBotCore } from '../contexts/SlimeBotContext';

interface TechnicalLabPageProps {
  workspace: WorkspaceData;
  aiConfig: AiSafeConfig | null;
  isActive?: boolean;
  initialTargetQuery?: string | null;
  initialAccountType?: 'real' | 'sim';
  onConsumeInitial?: () => void;
  onRadarSummaryChange?: (summary: { totalAlerts: number; highSeverityCount: number }) => void;
  onOpenEntity: (ref: EntityRef) => void;
  onQuickAnalyzeStock: (queryLabel: string) => void;
  onOpenFullscreenStock?: (secidOrQuery: string) => void;
  onOpenMarketTemp?: (subView?: MarketTempSubView) => void;
  onOpenAiSettings: () => void;
  onEnsureFullWorkspace?: () => Promise<WorkspaceData | null>;
  onToast: (msg: string) => void;
}

function getLocalIsoDate(offsetDays = 0): string {
  const d = new Date();
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftIsoCalendarDate(isoDate: string, offsetDays: number): string {
  const parts = isoDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return isoDate;
  const dt = new Date(parts[0], parts[1] - 1, parts[2] + offsetDays);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function currencyPrefix(currency: string) {
  return currencyPrefixStatic(currency);
}

function alertValueColor(sev: 'high' | 'medium' | 'info', signalRole?: TechnicalSignalRole) {
  if (signalRole === 'overheat_no_chase') return 'var(--amber)';
  if (signalRole === 'exit_defense') return 'var(--crimson)';
  if (signalRole === 'opportunity') return 'var(--teal)';
  if (sev === 'high') return 'var(--crimson)';
  if (sev === 'medium') return 'var(--amber)';
  return 'var(--teal)';
}

function isExitDefenseAlert(sev: 'high' | 'medium' | 'info', signalRole?: TechnicalSignalRole) {
  if (signalRole) return signalRole === 'exit_defense';
  return sev === 'high';
}

function isOverheatAlert(sev: 'high' | 'medium' | 'info', signalRole?: TechnicalSignalRole) {
  if (signalRole) return signalRole === 'overheat_no_chase';
  return sev === 'medium';
}

function holdActionTone(action?: SentimentHoldAction): 'emerald' | 'amber' | 'crimson' | 'navy' {
  if (action === 'hold_trend') return 'emerald';
  if (action === 'trim_weak') return 'amber';
  if (action === 'defend') return 'crimson';
  return 'navy';
}

function entryActionTone(action?: SentimentEntryAction): 'emerald' | 'amber' | 'crimson' | 'navy' {
  if (action === 'attack_ok') return 'emerald';
  if (action === 'no_chase_wait_pullback') return 'amber';
  if (action === 'forbidden_new') return 'crimson';
  return 'navy';
}

function severityStatus(
  sev: 'high' | 'medium' | 'info',
  signalRole: TechnicalSignalRole | undefined,
  t: (zh: string, en: string) => string
) {
  if (signalRole === 'overheat_no_chase') {
    return (
      <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11.5 }}>
        <span className="cockpit-dot cockpit-dot-amber" />
        {t('加速过热·禁追新仓', 'Overheated · No Chase')}
      </span>
    );
  }
  if (signalRole === 'exit_defense') {
    return (
      <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11.5 }}>
        <span className="cockpit-dot cockpit-dot-crimson" />
        {t('破位/背驰防守', 'Breakdown / Divergence Defense')}
      </span>
    );
  }
  if (signalRole === 'opportunity') {
    return (
      <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11.5, color: 'var(--teal)' }}>
        <span className="cockpit-dot cockpit-dot-teal" />
        {t('观察提示', 'Watch Signal')}
      </span>
    );
  }
  if (sev === 'high') {
    return (
      <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11.5 }}>
        <span className="cockpit-dot cockpit-dot-crimson" />
        {t('破位/背驰防守', 'Breakdown / Divergence Defense')}
      </span>
    );
  }
  if (sev === 'medium') {
    return (
      <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11.5 }}>
        <span className="cockpit-dot cockpit-dot-amber" />
        {t('中度警戒', 'Medium Alert')}
      </span>
    );
  }
  return (
    <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11.5, color: 'var(--teal)' }}>
      <span className="cockpit-dot cockpit-dot-teal" />
      {t('观察提示', 'Watch Signal')}
    </span>
  );
}

export const TechnicalLabPage: React.FC<TechnicalLabPageProps> = ({
  workspace,
  aiConfig,
  isActive = true,
  initialTargetQuery,
  initialAccountType = 'real',
  onConsumeInitial,
  onRadarSummaryChange,
  onOpenEntity,
  onQuickAnalyzeStock,
  onOpenFullscreenStock,
  onOpenMarketTemp,
  onOpenAiSettings,
  onEnsureFullWorkspace,
  onToast,
}) => {
  const { t, pctColor, upColor, downColor } = useI18n();
  const { isReplaying, asOfDate } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;
  const { watchState, addPriceAlertQuick, deleteWatchAlertQuick, setContextPill } = useSlimeBotCore();
  const [subView, setSubView] = useState<'overview' | 'rules' | 'matrix' | 'replay'>(() =>
    isReplaying ? 'replay' : 'overview'
  );

  // Wave 2 F11: 2D Signal Matrix & Historical Signal Replay shared state
  const [signalCatalog, setSignalCatalog] = useState<WhiteBoxSignalCatalogItem[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState<boolean>(false);
  const [matrixCategory, setMatrixCategory] = useState<'all' | 'methodology' | 'technical' | 'strategy'>('all');
  const [matrixQuery, setMatrixQuery] = useState<string>('');
  const [matrixSelections, setMatrixSelections] = useState<SignalMatrixSelection[]>([]);
  const [matrixBarMode, setMatrixBarMode] = useState<SignalBarMode>('close');
  const [matrixCombineMode, setMatrixCombineMode] = useState<SignalCombineMode>('OR');
  const [matrixPoolScope, setMatrixPoolScope] = useState<'watchlist' | 'hunter_active' | 'watchlist_and_hunter' | 'custom'>('watchlist_and_hunter');
  const [matrixCustomSecids, setMatrixCustomSecids] = useState<string>('');
  const [matrixTaskName, setMatrixTaskName] = useState<string>('');
  const [matrixSchedule, setMatrixSchedule] = useState<'realtime' | 'post_close'>('realtime');
  const [signalTasks, setSignalTasks] = useState<SignalMonitorTaskItem[]>([]);
  const [scanningMatrix, setScanningMatrix] = useState<boolean>(false);
  const [savingSignalTask, setSavingSignalTask] = useState<boolean>(false);
  const [matrixScanHits, setMatrixScanHits] = useState<AlertTriggerRecord[] | null>(null);
  const [matrixScannedCount, setMatrixScannedCount] = useState<number>(0);
  const matrixScanSeqRef = useRef<number>(0);

  const [replayStartDate, setReplayStartDate] = useState<string>(() => getLocalIsoDate(-30));
  const [replayEndDate, setReplayEndDate] = useState<string>(() => getLocalIsoDate(0));
  const [runningSignalReplay, setRunningSignalReplay] = useState<boolean>(false);
  const [signalReplayResult, setSignalReplayResult] = useState<SignalReplayResponse | null>(null);
  const replayReqSeqRef = useRef<number>(0);
  const rulesSeqRef = useRef<number>(0);
  const marketTempSeqRef = useRef<number>(0);
  const radarSeqRef = useRef<number>(0);
  const signalMetaSeqRef = useRef<number>(0);

  // 雷达扫描状态
  const [radar, setRadar] = useState<TechnicalRadarResponse | null>(null);
  const [loadingRadar, setLoadingRadar] = useState(true);
  const [marketTempSummary, setMarketTempSummary] = useState<MarketTempOverviewResponse | null>(null);

  // 支撑压力位生成器状态（优先读当前空间自选股，不写死个人私有标的）
  const [targetInput, setTargetInput] = useState('');
  const [timeframe, setTimeframe] = useState<KlineTimeframe>('day');
  const [markerAccountType, setMarkerAccountType] = useState<'real' | 'sim'>(initialAccountType);
  const [analysis, setAnalysis] = useState<(TechnicalAnalysisResponse & ChartDrawingFields & { requestQuery: string }) | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  // 规则库管理状态 + P0-3B 漂移审计 + P0-2 监管红线名单（卡片174）
  const [rules, setRules] = useState<TechnicalAlertRule[]>([]);
  const [metricCatalog, setMetricCatalog] = useState<TechnicalMetricOption[]>([]);
  const [driftAudit, setDriftAudit] = useState<RuleCardDriftAudit | null>(null);
  const [savingRules, setSavingRules] = useState(false);

  const [regItems, setRegItems] = useState<RegulatoryWatchItem[]>([]);
  const [newRegCode, setNewRegCode] = useState('');
  const [newRegName, setNewRegName] = useState('');
  const [newRegReason, setNewRegReason] = useState('10日4次异动 / 交易所重点监控红线（卡片174）');
  const [savingReg, setSavingReg] = useState(false);

  // P0-4：R 倍数仓位与同方向集中度计算器状态
  const [calcCapital, setCalcCapital] = useState('500000');
  const [calcRiskPct, setCalcRiskPct] = useState('1.5');
  const [calcMaxSinglePct, setCalcMaxSinglePct] = useState('25');
  const [calcStopOverride, setCalcStopOverride] = useState('');
  const [showPlanCard, setShowPlanCard] = useState(false);

  // 手动自定义规则表单
  const [newRule, setNewRule] = useState<{
    name: string;
    scope: 'market_sentiment' | 'stock_peak';
    metric: string;
    operator: '>=' | '<=' | '>' | '<' | '==';
    threshold: string;
    severity: 'high' | 'medium' | 'info';
    signalRole: TechnicalSignalRole;
    sourceCardId: string;
    actionAdvice: string;
  }>({
    name: '',
    scope: 'stock_peak',
    metric: 'ma5BiasPct',
    operator: '>=',
    threshold: '10',
    severity: 'medium',
    signalRole: 'overheat_no_chase',
    sourceCardId: '',
    actionAdvice: '',
  });

  // 从方法论卡片库提取规则状态
  const [cardSearch, setCardSearch] = useState('');
  const [onlyTechCards, setOnlyTechCards] = useState(true);
  const [selectedCardIds, setSelectedCardIds] = useState<string[]>(['054', '055', '061', '196']);
  const [extractingCards, setExtractingCards] = useState(false);
  const [extractedCandidates, setExtractedCandidates] = useState<TechnicalAlertRule[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<AiProvider>(aiConfig?.provider || 'codex_cli');

  useEffect(() => {
    if (aiConfig?.provider) setSelectedProvider(aiConfig.provider);
  }, [aiConfig?.provider]);

  const loadRules = useCallback(async () => {
    const seq = ++rulesSeqRef.current;
    try {
      const [res, regRes] = await Promise.all([
        api.getTechnicalRules(),
        api.getRegulatoryWatchlist().catch(() => ({ ok: true, items: [] as RegulatoryWatchItem[], updatedAt: null })),
      ]);
      if (seq !== rulesSeqRef.current) return;
      setRules(res.rules || []);
      setMetricCatalog(res.metricCatalog || []);
      setDriftAudit(res.driftAudit || null);
      setRegItems(regRes.items || []);
    } catch {
      // ignore
    }
  }, []);

  const handleSyncRuleHashes = async () => {
    setSavingRules(true);
    try {
      const res = await api.saveTechnicalRules({ syncHashes: true });
      setRules(res.rules || []);
      setDriftAudit(res.driftAudit || null);
      onToast(
        t(
          '已同步全部预警规则对应的《方法论卡片库》最新内容指纹，漂移告警已清零！',
          'Synced latest Methodology Card fingerprints across all alert rules; drift alerts cleared.'
        )
      );
    } catch (err: any) {
      onToast(t(`同步失败：${err.message}`, `Sync failed: ${err.message}`));
    } finally {
      setSavingRules(false);
    }
  };

  const handleAddRegulatoryItem = async () => {
    if (!newRegCode.trim() && !newRegName.trim()) {
      onToast(t('请输入交易所监管标的的代码或简称', 'Please enter a ticker or stock name for the regulatory watchlist'));
      return;
    }
    setSavingReg(true);
    try {
      const next: RegulatoryWatchItem[] = [
        {
          id: `reg-${Date.now()}`,
          code: newRegCode.trim().toUpperCase(),
          name: newRegName.trim() || newRegCode.trim().toUpperCase(),
          reason: newRegReason.trim() || '交易所重点监管/严重异动红线（卡片174）',
          level: 'ban',
          startDate: getLocalIsoDate(0),
          endDate: '',
          active: true,
        },
        ...regItems,
      ];
      const res = await api.saveRegulatoryWatchlist(next);
      setRegItems(res.items || []);
      setNewRegCode('');
      setNewRegName('');
      onToast(
        t(
          '已加入交易所重点监管红线名单（卡片174），标的研判与盘前预检将自动拦截提示！',
          'Added to Exchange Regulatory Red-Line Watchlist (Card 174); theses & pre-open checks will warn automatically.'
        )
      );
    } catch (err: any) {
      onToast(t(`保存监管名单失败：${err.message}`, `Failed to save regulatory list: ${err.message}`));
    } finally {
      setSavingReg(false);
    }
  };

  const handleRemoveRegulatoryItem = async (id: string) => {
    setSavingReg(true);
    try {
      const res = await api.saveRegulatoryWatchlist(regItems.filter((x) => x.id !== id));
      setRegItems(res.items || []);
      onToast(t('已移出重点监管名单', 'Removed from regulatory watchlist'));
    } catch (err: any) {
      onToast(t(`移出监管名单失败：${err?.message || String(err)}`, `Failed to remove regulatory item: ${err?.message || String(err)}`));
    } finally {
      setSavingReg(false);
    }
  };

  const loadMarketTempSummary = useCallback(() => {
    const seq = ++marketTempSeqRef.current;
    api
      .getMarketTempOverview('CN', '', 30)
      .then((res) => {
        if (seq !== marketTempSeqRef.current || isReplayingRef.current) return;
        if (res?.ok && (res.selectedIndex || res.shortTermSentiment?.available || res.todayPositionSummary)) {
          setMarketTempSummary(res);
        } else {
          setMarketTempSummary(null);
        }
      })
      .catch(() => {
        if (seq !== marketTempSeqRef.current || isReplayingRef.current) return;
        setMarketTempSummary(null);
      });
  }, []);

  const runRadarScan = useCallback(async () => {
    if (isReplayingRef.current) {
      setLoadingRadar(false);
      return;
    }
    const seq = ++radarSeqRef.current;
    setLoadingRadar(true);
    loadMarketTempSummary();
    try {
      const data = await api.getTechnicalRadar();
      if (seq !== radarSeqRef.current || isReplayingRef.current) return;
      setRadar(data);
      onRadarSummaryChange?.({
        totalAlerts: data.summary.totalAlerts,
        highSeverityCount: data.summary.highSeverityCount,
      });
    } catch (err: any) {
      if (seq !== radarSeqRef.current || isReplayingRef.current) return;
      onToast(t(`预警雷达扫描失败：${err.message}`, `Alert radar scan failed: ${err.message}`));
    } finally {
      if (seq === radarSeqRef.current) setLoadingRadar(false);
    }
  }, [loadMarketTempSummary, onRadarSummaryChange, onToast, t]);

  const analyzeSeqRef = useRef(0);
  const activeQueryRef = useRef('');
  const activeTimeframeRef = useRef<KlineTimeframe>(timeframe);
  const activeAccountRef = useRef<'real' | 'sim'>(markerAccountType);
  activeTimeframeRef.current = timeframe;
  activeAccountRef.current = markerAccountType;

  const runAnalyzeTarget = useCallback(
    async (queryOrSecid: string, tfOverride?: KlineTimeframe, acctOverride?: 'real' | 'sim') => {
      const q = queryOrSecid.trim();
      if (!q) {
        onToast(
          t(
            '请输入标的代码或简称（如 300308 / 中际旭创 / NVDA / 英伟达 / 688809）',
            'Please enter a ticker or stock name (e.g. 300308 / NVDA / 688809)'
          )
        );
        return;
      }
      const seq = ++analyzeSeqRef.current;
      const nextTf = tfOverride || activeTimeframeRef.current;
      const nextAcct = acctOverride || activeAccountRef.current;
      activeQueryRef.current = q;
      activeTimeframeRef.current = nextTf;
      activeAccountRef.current = nextAcct;
      if (tfOverride) setTimeframe(tfOverride);
      if (acctOverride) setMarkerAccountType(acctOverride);
      setAnalyzing(true);
      try {
        const res = await api.analyzeTechnical(q, nextTf, nextAcct);
        // 严格单调序号 + 当前标的/周期/账户一致性守卫：彻底拦截慢请求乱序回写
        if (seq !== analyzeSeqRef.current) return;
        if (q !== activeQueryRef.current || nextTf !== activeTimeframeRef.current || nextAcct !== activeAccountRef.current) return;
        if (res.timeframe && res.timeframe !== activeTimeframeRef.current) return;
        if (res.tradeMarkers?.accountType && res.tradeMarkers.accountType !== activeAccountRef.current) return;
        setAnalysis((prev) => preserveNewerChartDrawings({ ...res, timeframe: nextTf, requestQuery: q },
          prev?.target.secid === res.target.secid && prev.timeframe === nextTf ? prev : null, res.target.secid, nextTf));
        setTargetInput(`${res.target.name}（${res.target.secuCode}）`);
      } catch (err: any) {
        if (seq !== analyzeSeqRef.current) return;
        onToast(t(`生成支撑压力位失败：${err.message}`, `Failed to compute S/R levels: ${err.message}`));
      } finally {
        if (seq === analyzeSeqRef.current) setAnalyzing(false);
      }
    },
    [onToast, t]
  );

  const drawingSecid = analysis?.requestQuery === activeQueryRef.current ? analysis?.target.secid : undefined;
  useEffect(() => {
    const onDrawingsBus = (ev: Event) => {
      setAnalysis((prev) =>
        prev && prev.requestQuery === activeQueryRef.current && prev.target.secid === drawingSecid && prev.timeframe === timeframe
          ? applyChartDrawingsEvent(prev, ev, drawingSecid, timeframe) : prev
      );
    };
    window.addEventListener('srw-chart-drawings-changed', onDrawingsBus);
    return () => window.removeEventListener('srw-chart-drawings-changed', onDrawingsBus);
  }, [drawingSecid, timeframe]);

  // 初始化并发拉取：规则库 + 全量预警雷达 + 当前空间首只自选标的支撑压力位（历史回溯态下静默实时雷达）
  useEffect(() => {
    if (isReplaying) {
      setLoadingRadar(false);
      return;
    }
    loadRules();
    runRadarScan();
    if (initialTargetQuery) return;
    api
      .getWatchlist()
      .then((wl) => {
        if (isReplayingRef.current || analyzeSeqRef.current > 0) return;
        const first = wl.items?.[0]?.secid || '1.000001';
        runAnalyzeTarget(first, 'day');
      })
      .catch(() => {
        if (isReplayingRef.current || analyzeSeqRef.current > 0) return;
        runAnalyzeTarget('1.000001', 'day');
      });
  }, [isReplaying, loadRules, runRadarScan]); // eslint-disable-line react-hooks/exhaustive-deps

  // 响应从「跨市场盯盘看板」或「交易账本（含模拟/实盘分账）」跳转查询某只标的的支撑压力位
  useEffect(() => {
    if (initialTargetQuery) {
      setSubView('overview');
      setTargetInput(initialTargetQuery);
      setMarkerAccountType(initialAccountType);
      runAnalyzeTarget(initialTargetQuery, undefined, initialAccountType);
      onConsumeInitial?.();
    }
  }, [initialTargetQuery, initialAccountType, onConsumeInitial, runAnalyzeTarget]);

  // Wave 2 F11: Load white-box signal catalog & saved tasks + listen to subview switch bus
  const loadSignalMatrixMeta = useCallback(async () => {
    const seq = ++signalMetaSeqRef.current;
    setLoadingCatalog(true);
    try {
      const [catRes, taskRes] = await Promise.all([
        v4Api.getSignalCatalog(),
        v4Api.getSignalTasks().catch(() => ({ ok: true, items: [] as SignalMonitorTaskItem[] })),
      ]);
      if (seq !== signalMetaSeqRef.current) return;
      const items = catRes?.items || [];
      setSignalCatalog(items);
      setSignalTasks(taskRes?.items || []);
      setMatrixSelections((prev) => {
        if (prev.length > 0 || items.length === 0) return prev;
        const first = items[0];
        const defaultTf = first.supportedTimeframes.includes('day')
          ? 'day'
          : first.supportedTimeframes[0] || 'day';
        return [{ signalId: first.signalId, timeframe: defaultTf }];
      });
    } catch {
      // ignore if signal matrix endpoint not yet ready
    } finally {
      if (seq === signalMetaSeqRef.current) setLoadingCatalog(false);
    }
  }, []);

  useEffect(() => {
    void loadSignalMatrixMeta();
  }, [loadSignalMatrixMeta]);

  useEffect(() => {
    replayReqSeqRef.current += 1;
    matrixScanSeqRef.current += 1;
    if (isReplaying) {
      radarSeqRef.current += 1;
      marketTempSeqRef.current += 1;
      setLoadingRadar(false);
    }
    setRunningSignalReplay(false);
    setScanningMatrix(false);
    setSignalReplayResult(null);
    setMatrixScanHits(null);
    setMatrixScannedCount(0);
    if (isReplaying && asOfDate) {
      setReplayEndDate((prev) => (!prev || prev > asOfDate ? asOfDate : prev));
      setReplayStartDate((prev) => {
        if (prev && prev <= asOfDate) return prev;
        const candidate = shiftIsoCalendarDate(asOfDate, -30);
        return candidate <= asOfDate ? candidate : asOfDate;
      });
      setSubView((cur) => (cur === 'overview' || cur === 'rules' ? 'replay' : cur));
    }
  }, [isReplaying, asOfDate]);

  useEffect(() => {
    if (isReplaying && asOfDate && replayEndDate > asOfDate) {
      setReplayEndDate(asOfDate);
      return;
    }
    if (replayStartDate && replayEndDate && replayStartDate > replayEndDate) {
      setReplayStartDate(replayEndDate);
    }
  }, [isReplaying, asOfDate, replayStartDate, replayEndDate]);

  useEffect(() => {
    const onSubViewBus = (ev: Event) => {
      const targetView = (ev as CustomEvent<{ subView?: string }>).detail?.subView;
      if (
        targetView === 'overview' ||
        targetView === 'rules' ||
        targetView === 'matrix' ||
        targetView === 'replay'
      ) {
        setSubView(targetView);
      }
    };
    window.addEventListener('srw:set-technical-subview', onSubViewBus);
    return () => window.removeEventListener('srw:set-technical-subview', onSubViewBus);
  }, []);

  // 筛选方法论卡片供提取（在 mode=index 下按需触发补水以覆盖 invalidationSignals 等完整字段）
  useEffect(() => {
    if (
      workspace.mode === 'index' &&
      onEnsureFullWorkspace &&
      (isActive !== false || onlyTechCards || cardSearch.trim().length >= 1)
    ) {
      void onEnsureFullWorkspace();
    }
  }, [workspace.mode, isActive, onlyTechCards, cardSearch, onEnsureFullWorkspace]);

  const filteredMethodCards = useMemo(() => {
    const kw = /高点|见顶|顶背|乖离|均线|支撑|压力|量能|放量|缩量|炸板|连板|高度|冰点|高潮|过热|拥挤|换手|分歧|止损|回踩|箱体|突破|情绪|MACD|RSI|2B|威科夫|缠论|波浪|订单流|筹码|抱团/i;
    const q = cardSearch.trim().toLowerCase();
    return workspace.methodology.cards
      .filter((c) => !c.isRevoked)
      .filter((c) => (!onlyTechCards ? true : kw.test(`${c.title} ${c.coreThesis} ${c.invalidationSignals}`)))
      .filter((c) => {
        if (!q) return true;
        return c.id.includes(q) || c.title.toLowerCase().includes(q) || c.coreThesis.toLowerCase().includes(q);
      });
  }, [workspace.methodology.cards, cardSearch, onlyTechCards]);

  const persistRulesAndRescan = async (nextRules: TechnicalAlertRule[], toastMsg: string) => {
    const startSeq = analyzeSeqRef.current;
    const startQuery = activeQueryRef.current;
    setSavingRules(true);
    try {
      const res = await api.saveTechnicalRules({ rules: nextRules });
      setRules(res.rules || []);
      onToast(toastMsg);
      await runRadarScan();
      // 若保存期间用户已切换到新标的或触发新分析，严禁用旧闭包 analysis?.target?.secid 回查旧标的
      if (analyzeSeqRef.current === startSeq && activeQueryRef.current === startQuery && activeQueryRef.current) {
        await runAnalyzeTarget(activeQueryRef.current);
      }
    } catch (err: any) {
      onToast(t(`保存规则失败：${err.message}`, `Failed to save rules: ${err.message}`));
    } finally {
      setSavingRules(false);
    }
  };

  const pendingRulePatchesRef = useRef<Map<string, Partial<TechnicalAlertRule> & { id: string }>>(new Map());
  const rulesRef = useRef<TechnicalAlertRule[]>(rules);
  rulesRef.current = rules;
  const ruleFlushTimerRef = useRef<number | null>(null);

  const flushBatchedRulePatches = useCallback(async () => {
    ruleFlushTimerRef.current = null;
    const patches = Array.from(pendingRulePatchesRef.current.values());
    if (patches.length === 0) return;
    pendingRulePatchesRef.current.clear();

    const startSeq = analyzeSeqRef.current;
    const startQuery = activeQueryRef.current;
    setSavingRules(true);
    try {
      let usedBatch = false;
      try {
        const res = await api.batchUpdateTechnicalRules({ patches, rescan: true });
        if (res?.ok) {
          usedBatch = true;
          if (Array.isArray(res.rules)) setRules(res.rules);
          if (res.driftAudit) setDriftAudit(res.driftAudit);
          if (res.radar) {
            setRadar(res.radar);
            onRadarSummaryChange?.({
              totalAlerts: res.radar.summary.totalAlerts,
              highSeverityCount: res.radar.summary.highSeverityCount,
            });
          } else {
            await runRadarScan();
          }
          onToast(
            t(
              `已批量保存 ${patches.length} 项预警规则变更并完成 1 次全量扫描`,
              `Batch saved ${patches.length} alert rule changes & completed full rescan`
            )
          );
        }
      } catch (batchErr: any) {
        if (batchErr?.status && batchErr.status !== 404 && batchErr.status !== 405) {
          throw batchErr;
        }
      }
      if (!usedBatch) {
        const res = await api.saveTechnicalRules({ rules: rulesRef.current });
        setRules(res.rules || []);
        onToast(
          t(
            `已批量更新 ${patches.length} 项预警规则并重新扫描`,
            `Updated ${patches.length} alert rules & rescanned`
          )
        );
        await runRadarScan();
      }
      if (analyzeSeqRef.current === startSeq && activeQueryRef.current === startQuery && activeQueryRef.current) {
        await runAnalyzeTarget(activeQueryRef.current);
      }
    } catch (err: any) {
      onToast(t(`批量保存规则失败：${err.message}`, `Batch save rules failed: ${err.message}`));
      void loadRules();
    } finally {
      setSavingRules(false);
    }
  }, [loadRules, onRadarSummaryChange, onToast, runAnalyzeTarget, runRadarScan, t]);

  useEffect(() => {
    return () => {
      if (ruleFlushTimerRef.current !== null) {
        window.clearTimeout(ruleFlushTimerRef.current);
      }
    };
  }, []);

  const handleToggleRule = (id: string) => {
    const cur = rulesRef.current.find((r) => r.id === id);
    if (!cur) return;
    const nextEnabled = !cur.enabled;
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, enabled: nextEnabled } : r)));
    const prevPatch = pendingRulePatchesRef.current.get(id);
    pendingRulePatchesRef.current.set(id, { ...(prevPatch || {}), id, enabled: nextEnabled });
    if (ruleFlushTimerRef.current !== null) {
      window.clearTimeout(ruleFlushTimerRef.current);
    }
    ruleFlushTimerRef.current = window.setTimeout(() => {
      void flushBatchedRulePatches();
    }, 450);
  };

  const handleThresholdChange = (id: string, valStr: string) => {
    const num = Number(valStr);
    if (!Number.isFinite(num)) return;
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, threshold: num } : r)));
  };

  const handleDeleteRule = (id: string) => {
    const next = rules.filter((r) => r.id !== id);
    persistRulesAndRescan(next, t('已删除预警规则并刷新扫描', 'Deleted alert rule & refreshed scan'));
  };

  const handleResetDefaultRules = async () => {
    setSavingRules(true);
    try {
      const res = await api.saveTechnicalRules({ reset: true });
      setRules(res.rules || []);
      onToast(t('已恢复内置方法论默认预警规则集', 'Restored default methodology alert rule set'));
      await runRadarScan();
    } catch (err: any) {
      onToast(t(`重置失败：${err.message}`, `Reset failed: ${err.message}`));
    } finally {
      setSavingRules(false);
    }
  };

  const handleAddCustomRule = async () => {
    const th = Number(newRule.threshold);
    if (!Number.isFinite(th)) {
      onToast(t('请输入有效的数值阈值', 'Please enter a valid numeric threshold'));
      return;
    }
    const metricObj = metricCatalog.find((m) => m.key === newRule.metric);
    const cardObj = newRule.sourceCardId
      ? workspace.methodology.cards.find((c) => c.id === newRule.sourceCardId.padStart(3, '0'))
      : null;

    const item: TechnicalAlertRule = {
      id: `custom-${Date.now()}`,
      name: newRule.name.trim() || `${metricObj?.label || newRule.metric} ${newRule.operator} ${th}`,
      scope: newRule.scope,
      metric: newRule.metric,
      operator: newRule.operator,
      threshold: th,
      severity: newRule.severity,
      signalRole: newRule.signalRole,
      enabled: true,
      sourceCardId: cardObj ? cardObj.id : newRule.sourceCardId.replace(/[^\d]/g, '').slice(0, 3),
      sourceCardTitle: cardObj ? cardObj.title : t('自定义技术指标', 'Custom Technical Metric'),
      actionAdvice: newRule.actionAdvice.trim() || t('触发预设阈值，结合成交量与支撑压力位复核仓位纪律。', 'Threshold triggered; review volume & S/R levels for position discipline.'),
    };

    await persistRulesAndRescan(
      [item, ...rules],
      t(`已录入自定义预警指标「${item.name}」并完成全量扫描`, `Added custom alert "${item.name}" & completed scan`)
    );
    setNewRule((p) => ({ ...p, name: '', actionAdvice: '' }));
  };

  const handleExtractFromCards = async (useAi: boolean) => {
    if (selectedCardIds.length === 0) {
      onToast(t('请先在左侧勾选至少 1 张方法论卡片', 'Select at least 1 methodology card on the left first'));
      return;
    }
    if (useAi && !isAiProviderReady(aiConfig, selectedProvider)) {
      onToast(t('所选 AI 引擎尚未就绪，请先配置或改用「规则引擎秒提」。', 'Selected AI provider not configured; set it up or use Instant Rule Engine.'));
      onOpenAiSettings();
      return;
    }
    setExtractingCards(true);
    try {
      const res = await api.extractTechnicalRulesFromCards(selectedCardIds, useAi, selectedProvider);
      setExtractedCandidates(res.extractedRules || []);
      onToast(
        t(
          `已从 ${res.sourceCards.length} 张方法论卡片${res.mode === 'ai' ? '经 AI 深度提炼' : '秒速提取'}出 ${res.extractedRules.length} 条可执行预警规则`,
          `Extracted ${res.extractedRules.length} alert rules from ${res.sourceCards.length} methodology cards (${res.mode === 'ai' ? 'AI' : 'Rule Engine'})`
        )
      );
    } catch (err: any) {
      onToast(t(`卡片提取规则失败：${err.message}`, `Card rule extraction failed: ${err.message}`));
    } finally {
      setExtractingCards(false);
    }
  };

  const handleAcceptExtracted = async (candidates: TechnicalAlertRule[]) => {
    if (!candidates.length) return;
    const existingSig = new Set(rules.map((r) => `${r.scope}|${r.metric}|${r.operator}|${r.threshold}`));
    const fresh = candidates.filter((c) => !existingSig.has(`${c.scope}|${c.metric}|${c.operator}|${c.threshold}`));
    if (fresh.length === 0) {
      onToast(t('所选候选规则已存在于现行预警库中（相同指标与阈值）', 'Selected candidate rules already exist with identical metric & threshold'));
      return;
    }
    await persistRulesAndRescan(
      [...fresh, ...rules],
      t(`已将 ${fresh.length} 条源自方法论卡片的预警规则加入实时雷达！`, `Added ${fresh.length} methodology alert rules to live radar`)
    );
    setExtractedCandidates((prev) => prev.filter((c) => !fresh.some((f) => f.id === c.id)));
  };

  const handleCopyMarkdownLevels = async () => {
    if (!analysis) return;
    try {
      await navigator.clipboard.writeText(analysis.levels.markdownSummary);
      onToast(
        t(
          `已复制 ${analysis.target.name} 支撑压力位与止损 Markdown 摘要，可直接贴入复盘或标的研判！`,
          `Copied ${analysis.target.name} S/R & stop-loss Markdown summary to clipboard`
        )
      );
    } catch {
      onToast(t('复制失败，请检查剪贴板权限', 'Copy failed; check clipboard permissions'));
    }
  };

  const metricLabel = (key: string) => metricCatalog.find((m) => m.key === key)?.label || key;
  const scopeMetrics = metricCatalog.filter((m) => m.scope === newRule.scope);

  // Wave 2 F11: Signal Matrix & Replay handlers
  const matrixSelectedKeySet = useMemo(
    () => new Set(matrixSelections.map((s) => `${s.signalId}::${s.timeframe}`)),
    [matrixSelections]
  );

  const hasIntradaySelection = useMemo(
    () => matrixSelections.some((s) => s.timeframe === '15m' || s.timeframe === '60m'),
    [matrixSelections]
  );

  const filteredSignalCatalog = useMemo(() => {
    const q = matrixQuery.trim().toLowerCase();
    return signalCatalog.filter((item) => {
      if (matrixCategory !== 'all' && item.category !== matrixCategory) return false;
      if (!q) return true;
      return (
        item.label.toLowerCase().includes(q) ||
        (item.school || '').toLowerCase().includes(q) ||
        item.logicHint.toLowerCase().includes(q) ||
        item.methodCardIds.some((id) => id.toLowerCase().includes(q))
      );
    });
  }, [signalCatalog, matrixCategory, matrixQuery]);

  const parsedCustomSecids = useMemo(
    () =>
      matrixCustomSecids
        .split(/[\s,，;；]+/)
        .map((x) => x.trim())
        .filter(Boolean),
    [matrixCustomSecids]
  );

  const handleToggleMatrixCell = (signalId: string, tf: SignalTimeframe) => {
    setMatrixSelections((prev) => {
      const exists = prev.some((s) => s.signalId === signalId && s.timeframe === tf);
      if (exists) {
        return prev.filter((s) => !(s.signalId === signalId && s.timeframe === tf));
      }
      return [...prev, { signalId, timeframe: tf }];
    });
  };

  const handleScanSignalMatrixNow = async () => {
    if (isReplayingRef.current) {
      onToast(t('历史回溯态下实时信号扫描已静默，请使用「历史预警回放」', 'Live scan muted during replay'));
      return;
    }
    if (matrixSelections.length === 0) {
      onToast(t('请至少勾选 1 个信号 × 周期格', 'Select at least one signal × timeframe cell'));
      return;
    }
    const scanSeq = ++matrixScanSeqRef.current;
    const curReplaying = isReplayingRef.current;
    const curAsOf = asOfDateRef.current;
    setMatrixScanHits(null);
    setMatrixScannedCount(0);
    setScanningMatrix(true);
    try {
      const res = await v4Api.scanSignalMatrix({
        selections: matrixSelections,
        combineMode: matrixCombineMode,
        barMode: matrixBarMode,
        poolScope: matrixPoolScope,
        secids: matrixPoolScope === 'custom' ? parsedCustomSecids : undefined,
      });
      if (
        scanSeq !== matrixScanSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf
      ) {
        return;
      }
      setMatrixScanHits(res?.items || []);
      setMatrixScannedCount(res?.scannedCount || 0);
      onToast(
        t(
          `矩阵扫描完成：覆盖 ${res?.scannedCount ?? 0} 只标的，触发 ${res?.items?.length ?? 0} 条信号`,
          `Matrix scan done: ${res?.scannedCount ?? 0} stocks scanned, ${res?.items?.length ?? 0} hits`
        )
      );
    } catch (err: any) {
      if (
        scanSeq !== matrixScanSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf
      ) {
        return;
      }
      setMatrixScanHits(null);
      setMatrixScannedCount(0);
      onToast(sanitizeDisplayTextV4(err?.message || t('信号矩阵扫描失败', 'Signal matrix scan failed')));
    } finally {
      if (
        scanSeq === matrixScanSeqRef.current &&
        isReplayingRef.current === curReplaying &&
        asOfDateRef.current === curAsOf
      ) {
        setScanningMatrix(false);
      }
    }
  };

  const handleSaveSignalMonitorTask = async () => {
    if (isReplayingRef.current) {
      onToast(t('历史回溯态下禁止保存自动监控任务', 'Blocked during replay'));
      return;
    }
    if (matrixSelections.length === 0) {
      onToast(t('请先在二维矩阵中勾选信号与周期', 'Select signal matrix cells first'));
      return;
    }
    const autoName =
      matrixTaskName.trim() ||
      `信号矩阵(${matrixSelections.length}项·${matrixCombineMode === 'AND' ? '并' : '或'}·${
        matrixSchedule === 'realtime' ? '盘中' : '盘后'
      })`;
    setSavingSignalTask(true);
    try {
      const res = await v4Api.saveSignalMonitorTask({
        name: autoName,
        schedule: matrixSchedule,
        selections: matrixSelections,
        combineMode: matrixCombineMode,
        barMode: matrixBarMode,
        poolScope: matrixPoolScope,
        secids: matrixPoolScope === 'custom' ? parsedCustomSecids : undefined,
      });
      if (res?.task) {
        setSignalTasks((prev) => [res.task, ...prev.filter((x) => x.id !== res.task.id)]);
      }
      setMatrixTaskName('');
      onToast(t(`已保存并开启自动监控「${autoName}」`, `Saved & enabled monitor "${autoName}"`));
    } catch (err: any) {
      onToast(sanitizeDisplayTextV4(err?.message || t('保存自动监控失败', 'Failed to save monitor task')));
    } finally {
      setSavingSignalTask(false);
    }
  };

  const handleRunSignalReplay = async () => {
    if (matrixSelections.length === 0) {
      onToast(t('请先在「二维信号预警矩阵」勾选至少 1 个信号 × 周期', 'Select signals in matrix first'));
      return;
    }
    const curReplaying = isReplayingRef.current;
    const curAsOf = asOfDateRef.current;
    const effectiveEnd =
      curReplaying && curAsOf && replayEndDate > curAsOf
        ? curAsOf
        : replayEndDate;
    const effectiveStart =
      replayStartDate && effectiveEnd && replayStartDate > effectiveEnd
        ? effectiveEnd
        : replayStartDate;
    if (!effectiveStart || !effectiveEnd || effectiveStart > effectiveEnd) {
      onToast(t('请设置合法的历史回放起止日期', 'Invalid start/end dates'));
      return;
    }
    if (effectiveEnd !== replayEndDate) setReplayEndDate(effectiveEnd);
    if (effectiveStart !== replayStartDate) setReplayStartDate(effectiveStart);
    const seq = ++replayReqSeqRef.current;
    setSignalReplayResult(null);
    setRunningSignalReplay(true);
    try {
      const res = await v4Api.replaySignals({
        selections: matrixSelections,
        combineMode: matrixCombineMode,
        barMode: matrixBarMode,
        poolScope: matrixPoolScope,
        secids: matrixPoolScope === 'custom' ? parsedCustomSecids : undefined,
        startDate: effectiveStart,
        endDate: effectiveEnd,
      });
      if (
        seq !== replayReqSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf
      ) {
        return;
      }
      setSignalReplayResult(res);
    } catch (err: any) {
      if (
        seq !== replayReqSeqRef.current ||
        isReplayingRef.current !== curReplaying ||
        asOfDateRef.current !== curAsOf
      ) {
        return;
      }
      setSignalReplayResult(null);
      onToast(sanitizeDisplayTextV4(err?.message || t('历史预警回放失败', 'Historical signal replay failed')));
    } finally {
      if (
        seq === replayReqSeqRef.current &&
        isReplayingRef.current === curReplaying &&
        asOfDateRef.current === curAsOf
      ) {
        setRunningSignalReplay(false);
      }
    }
  };

  const replayColumns = useMemo<QuoteColumnDef<SignalReplayHitRow>[]>(() => {
    const cleanId = (raw: string) => String(raw || '').replace(/^M:/i, '').trim();
    return [
      {
        key: 'name',
        label: t('标的', 'Stock'),
        category: 'quote',
        align: 'left',
        minWidth: 132,
        sortable: true,
        sortValue: (r) => r.name,
        render: (r) => (
          <div>
            <strong style={{ color: 'var(--text)' }}>{r.name}</strong>{' '}
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
              {r.code}
            </span>
          </div>
        ),
      },
      {
        key: 'barTime',
        label: t('触发时间', 'Trigger Time'),
        category: 'signal',
        align: 'left',
        minWidth: 120,
        sortable: true,
        sortValue: (r) => r.barTime || r.triggeredAt,
        render: (r) => (
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            {(r.barTime || r.triggeredAt || '').slice(0, 16).replace('T', ' ') || '—'}
          </span>
        ),
      },
      {
        key: 'signalLabel',
        label: t('信号与方法论', 'Signal & Cards'),
        category: 'signal',
        align: 'left',
        minWidth: 190,
        sortable: true,
        sortValue: (r) => r.signalLabel,
        render: (r) => (
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 600, color: 'var(--text)', fontSize: 12 }}>{r.signalLabel}</span>
            {(r.methodCardIds || []).map((rawId) => {
              const cid = cleanId(rawId);
              if (!cid) return null;
              return (
                <button
                  key={rawId}
                  type="button"
                  className="ref-chip ref-chip-method"
                  style={{ fontSize: 10, padding: '0 4px' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenEntity({ kind: 'methodology', id: cid });
                  }}
                >
                  M:{cid}
                </button>
              );
            })}
          </div>
        ),
      },
      {
        key: 'timeframe',
        label: t('周期', 'TF'),
        category: 'signal',
        align: 'center',
        minWidth: 74,
        sortable: true,
        sortValue: (r) => r.timeframe,
        render: (r) => (
          <span className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {r.timeframe === 'day' ? t('日K', '1D') : r.timeframe === 'week' ? t('周K', '1W') : r.timeframe}·
            {r.barMode === 'realtime' ? t('实时', 'Live') : t('收盘', 'Close')}
          </span>
        ),
      },
      {
        key: 'triggerPrice',
        label: t('触发价', 'Price'),
        category: 'quote',
        align: 'right',
        minWidth: 74,
        sortable: true,
        sortValue: (r) => r.triggerPrice,
        render: (r) => {
          const sym = r.market === 'US' ? '$' : r.market === 'HK' ? 'HK$' : '¥';
          return r.triggerPrice != null && Number.isFinite(r.triggerPrice) ? (
            <span className="mono num" style={{ fontWeight: 700 }}>
              {sym}
              {r.triggerPrice.toFixed(2)}
            </span>
          ) : (
            <span className="mono num" style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          );
        },
      },
      {
        key: 'triggerPct',
        label: t('当日涨幅', 'Day%'),
        category: 'quote',
        align: 'right',
        minWidth: 78,
        sortable: true,
        sortValue: (r) => r.triggerPct,
        render: (r) => formatQuotePctCell(r.triggerPct, t('触发日涨跌幅缺失', 'Trigger day pct missing')),
      },
      {
        key: 'sameDayHighPct',
        label: t('预警后当日最高', 'Intraday High%'),
        category: 'forward_return',
        align: 'right',
        minWidth: 102,
        sortable: true,
        sortValue: (r) => r.sameDayHighPct ?? null,
        render: (r) => formatQuotePctCell(r.sameDayHighPct, r.forwardReturn?.statusReason || t('当日最高数据缺失', 'Intraday high missing')),
      },
      {
        key: 'next1ClosePct',
        label: t('次日涨', 'T+1 Close'),
        category: 'forward_return',
        align: 'right',
        minWidth: 74,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next1ClosePct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next1ClosePct, r.forwardReturn?.statusReason),
      },
      {
        key: 'next5ClosePct',
        label: t('次5日涨', 'T+5 Close'),
        category: 'forward_return',
        align: 'right',
        minWidth: 76,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next5ClosePct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next5ClosePct, r.forwardReturn?.statusReason),
      },
      {
        key: 'next5HighPct',
        label: t('次5高', 'T+5 High'),
        category: 'forward_return',
        align: 'right',
        minWidth: 76,
        sortable: true,
        sortValue: (r) => r.forwardReturn?.next5HighPct ?? null,
        render: (r) => formatQuotePctCell(r.forwardReturn?.next5HighPct, r.forwardReturn?.statusReason),
      },
    ];
  }, [onOpenEntity, t]);

  const sentiment = radar?.sentiment;
  const currSym = analysis ? currencyPrefix(analysis.target.currency) : '¥';
  const enabledRulesCount = rules.filter((r) => r.enabled).length;
  const totalAlerts = radar?.summary.totalAlerts || 0;
  const highSeverityCount = radar?.summary.highSeverityCount || 0;
  const allRadarAlerts = [...(radar?.marketAlerts || []), ...(radar?.stockAlerts || [])];
  const exitDefenseCount =
    allRadarAlerts.length > 0
      ? allRadarAlerts.filter((x) => isExitDefenseAlert(x.severity, x.signalRole)).length
      : highSeverityCount;

  return (
    <div className="page-viewport">
      {/* 顶部平铺命令头与发丝线切换栏 */}
      <div
        style={{
          padding: '12px 22px 0',
          background: 'var(--bg-elev)',
          borderBottom: '1px solid var(--border-strong)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          flexShrink: 0,
          minWidth: 0,
        }}
      >
        <div className="cockpit-header" style={{ padding: 0, borderBottom: 'none', flexWrap: 'wrap', gap: 10 }}>
          <div className="cockpit-header-main">
            <div className="cockpit-title-row">
              <h1 className="cockpit-title">{t('技术流派与预警实验室', 'Technical Lab & Alert Radar')}</h1>
              <div className="cockpit-meta-strip">
                {exitDefenseCount > 0 ? (
                  <span className="cockpit-status cockpit-status-crimson">
                    <span className="cockpit-dot cockpit-dot-crimson" />
                    <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {t(`破位防守 ${exitDefenseCount} / 总预警 ${totalAlerts}`, `Defense ${exitDefenseCount} / Total ${totalAlerts}`)}
                    </span>
                  </span>
                ) : totalAlerts > 0 ? (
                  <span className="cockpit-status cockpit-status-amber">
                    <span className="cockpit-dot cockpit-dot-amber" />
                    <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {t(`过热/提示 ${totalAlerts} 条`, `Overheat/Watch ${totalAlerts}`)}
                    </span>
                  </span>
                ) : (
                  <span className="cockpit-status cockpit-status-emerald">
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    {t('雷达平稳', 'Radar Calm')}
                  </span>
                )}
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {t(`自选扫描 ${radar?.summary.scannedStockCount ?? 0} 只`, `Scanned ${radar?.summary.scannedStockCount ?? 0}`)}
                </span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {t(`启用规则 ${enabledRulesCount}/${rules.length}`, `Active Rules ${enabledRulesCount}/${rules.length}`)}
                </span>
                {sentiment && (
                  <>
                    <span className="cockpit-meta-sep" aria-hidden="true" />
                    <span className="mono" style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)' }}>
                      {t('情绪', 'Sentiment')} {sentiment.sentimentScore}/100 · {sentiment.stage}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="cockpit-actions">
            {!isReplaying && (
              <button type="button" className="btn btn-primary btn-sm" disabled={loadingRadar} onClick={runRadarScan}>
                <RefreshCw size={13} className={loadingRadar ? 'spin' : ''} />
                {loadingRadar ? t('雷达扫描中...', 'Scanning...') : t('全市场 & 自选重新扫描', 'Rescan Market & Watchlist')}
              </button>
            )}
          </div>
        </div>

        <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
          <button
            type="button"
            className={`seg-tab ${subView === 'overview' ? 'active' : ''}`}
            onClick={() => setSubView('overview')}
          >
            <Radar size={13} /> {t('见顶预警雷达 & 一键支撑压力位', 'Alert Radar & Multi-School S/R')}
            {!isReplaying && totalAlerts > 0 && (
              <span
                className={`cockpit-status ${exitDefenseCount > 0 ? 'cockpit-status-crimson' : 'cockpit-status-amber'} mono`}
                style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', marginLeft: 4 }}
              >
                <span className={`cockpit-dot ${exitDefenseCount > 0 ? 'cockpit-dot-crimson' : 'cockpit-dot-amber'}`} />
                {totalAlerts}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'rules' ? 'active' : ''}`}
            onClick={() => setSubView('rules')}
          >
            <Settings2 size={13} /> {t('预警指标库（方法论提取 + 自定义）', 'Alert Rule Engine')}
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums', marginLeft: 4 }}>
              {enabledRulesCount}/{rules.length}
            </span>
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'matrix' ? 'active' : ''}`}
            onClick={() => setSubView('matrix')}
          >
            <Sparkles size={13} /> {t('二维信号预警矩阵', '2D Signal Matrix')}
            {matrixSelections.length > 0 && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--navy)', fontVariantNumeric: 'tabular-nums', marginLeft: 4 }}>
                {matrixSelections.length}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'replay' ? 'active' : ''}`}
            onClick={() => setSubView('replay')}
          >
            <RotateCcw size={13} /> {t('历史预警回放', 'Signal Replay')}
            {signalReplayResult?.summary?.totalHits != null && (
              <span className="mono" style={{ fontSize: 11, color: 'var(--teal)', fontVariantNumeric: 'tabular-nums', marginLeft: 4 }}>
                {signalReplayResult.summary.totalHits}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* 视图一：实时预警雷达 + 一键支撑压力位实验室                             */}
      {/* ===================================================================== */}
      {isReplaying && subView === 'overview' && (
        <div className="scroll-page">
          <ReplayMuteNotice moduleName={t('见顶预警雷达 & 一键支撑压力位', 'Alert Radar & Multi-School S/R')} />
        </div>
      )}
      <div className="scroll-page" style={{ display: !isReplaying && subView === 'overview' ? 'flex' : 'none', flexDirection: 'column', gap: 16, minWidth: 0 }}>
        {/* P0-3A：跨日 10 态市场情绪状态机（平铺 Sheet，零左彩条，双轨持股/新仓 + 客观降温状态） */}
        {radar?.sentimentChain?.current && (() => {
          const cur = radar.sentimentChain.current;
          const toneClass =
            cur.colorTone === 'crimson'
              ? 'crimson'
              : cur.colorTone === 'emerald'
              ? 'emerald'
              : cur.colorTone === 'amber'
              ? 'amber'
              : 'navy';
          const holdTone = holdActionTone(cur.holdAction);
          const entryTone = entryActionTone(cur.entryAction);
          const hasCoolingData = typeof cur.coolingTriggered === 'boolean' || Array.isArray(cur.coolingTriggers);
          const coolingTriggers = Array.isArray(cur.coolingTriggers) ? cur.coolingTriggers.filter(Boolean) : [];
          const coolingTriggered = hasCoolingData && Boolean(cur.coolingTriggered || coolingTriggers.length > 0);
          const isTrendHold = cur.holdAction
            ? cur.holdAction === 'hold_trend'
            : cur.channel === 'attack_ok' || cur.channel === 'hold_no_chase';
          return (
            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h2 className="cockpit-sheet-title">{t('跨日 10 态市场情绪状态机', '10-State Cross-Day Sentiment State Machine')}</h2>
                  <span className={`cockpit-status cockpit-status-${toneClass}`}>
                    <span className={`cockpit-dot cockpit-dot-${toneClass}`} />
                    {cur.prevNode ? `${cur.prevNode} → ` : ''}
                    {cur.node}
                  </span>
                  <span className="cockpit-meta-sep" aria-hidden="true" />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{cur.channelLabel}</span>
                  <span className="cockpit-meta-sep" aria-hidden="true" />
                  <span className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--navy)', fontVariantNumeric: 'tabular-nums' }}>
                    {t(`建议总仓位上限 ≤ ${cur.maxPositionPct}%`, `Ref Position Cap ≤ ${cur.maxPositionPct}%`)}
                  </span>
                </div>
                <div className="cockpit-sheet-right">
                  {cur.boundCards.map((cid) => (
                    <button
                      key={cid}
                      type="button"
                      className="ref-chip ref-chip-method"
                      onClick={() => onOpenEntity({ kind: 'methodology', id: cid })}
                    >
                      {t(`卡片${cid}`, `Card ${cid}`)}
                    </button>
                  ))}
                </div>
              </div>
              <div style={{ padding: '10px 16px', display: 'flex', flexDirection: 'column', gap: 9 }}>
                {/* 双轨策略 + 客观降温状态三栏平铺条 */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: 1,
                    background: 'var(--border)',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    overflow: 'hidden',
                  }}
                >
                  <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)' }}>{t('持仓轨道', 'Hold Track')}</span>
                      <span className={`cockpit-status cockpit-status-${holdTone}`} style={{ fontSize: 11 }}>
                        <span className={`cockpit-dot cockpit-dot-${holdTone}`} />
                        {cur.holdAction === 'hold_trend'
                          ? t('顺势持股', 'Hold Trend')
                          : cur.holdAction === 'trim_weak'
                          ? t('去弱留强', 'Trim Weak')
                          : cur.holdAction === 'defend'
                          ? t('防守减仓', 'Defend & Trim')
                          : cur.holdAction === 'trial_left'
                          ? t('左侧小仓', 'Small Left-Side')
                          : t('持仓纪律', 'Hold Discipline')}
                      </span>
                    </div>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)', lineHeight: 1.45 }}>
                      {cur.holdLabel || cur.channelLabel}
                    </div>
                  </div>

                  <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)' }}>{t('新仓轨道', 'New Entry Track')}</span>
                      <span className={`cockpit-status cockpit-status-${entryTone}`} style={{ fontSize: 11 }}>
                        <span className={`cockpit-dot cockpit-dot-${entryTone}`} />
                        {cur.entryAction === 'attack_ok'
                          ? t('主线进攻', 'Mainline Attack')
                          : cur.entryAction === 'no_chase_wait_pullback'
                          ? t('控追高/等回踩', 'No Chase / Pullback')
                          : cur.entryAction === 'forbidden_new'
                          ? t('禁开新仓', 'No New Entries')
                          : cur.entryAction === 'trial_only'
                          ? t('小仓试错', 'Small Probe')
                          : t('开仓纪律', 'Entry Discipline')}
                      </span>
                    </div>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)', lineHeight: 1.45 }}>
                      {cur.entryLabel || cur.channelLabel}
                    </div>
                  </div>

                  <div style={{ padding: '8px 12px', background: 'var(--bg-elev)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)' }}>{t('客观降温状态', 'Cooling Triggers')}</span>
                      <span
                        className={`cockpit-status ${
                          coolingTriggered
                            ? 'cockpit-status-crimson'
                            : hasCoolingData && isTrendHold
                            ? 'cockpit-status-emerald'
                            : 'cockpit-status-muted'
                        }`}
                        style={{ fontSize: 11 }}
                      >
                        <span
                          className={`cockpit-dot ${
                            coolingTriggered
                              ? 'cockpit-dot-crimson'
                              : hasCoolingData && isTrendHold
                              ? 'cockpit-dot-emerald'
                              : 'cockpit-dot-muted'
                          }`}
                        />
                        {coolingTriggered
                          ? t(`已触发 ${coolingTriggers.length || 1} 项`, `${coolingTriggers.length || 1} triggered`)
                          : !hasCoolingData
                          ? t('未采集', 'Not Collected')
                          : isTrendHold
                          ? t('未触发', 'None')
                          : t('无极端降温', 'No Extreme Cooling')}
                      </span>
                    </div>
                    {coolingTriggered ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 1 }}>
                        {coolingTriggers.length > 0 ? (
                          coolingTriggers.map((trig, idx) => (
                            <span
                              key={idx}
                              className="mono"
                              style={{
                                fontSize: 11,
                                padding: '1px 6px',
                                borderRadius: 'var(--radius-xs)',
                                border: '1px solid color-mix(in srgb, var(--crimson) 35%, transparent)',
                                background: 'var(--crimson-soft)',
                                color: 'var(--crimson)',
                                fontWeight: 600,
                              }}
                            >
                              {trig}
                            </span>
                          ))
                        ) : (
                          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--crimson)' }}>
                            {t('已触发客观降温信号 · 切换去弱留强/防守', 'Cooling triggered · switch to trim-weak / defensive mode')}
                          </span>
                        )}
                      </div>
                    ) : !hasCoolingData ? (
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                        {t('未采集降温明细 · 按当前节点纪律', 'Cooling details not collected · follow current cycle discipline')}
                      </div>
                    ) : isTrendHold ? (
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--emerald)', lineHeight: 1.45 }}>
                        {t('0 项降温触发 · 顺势持股中', '0 cooling triggers · hold trend')}
                      </div>
                    ) : (
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                        {t('0 项极端降温项 · 按当前节点纪律', '0 extreme cooling triggers · follow cycle discipline')}
                      </div>
                    )}
                  </div>
                </div>

                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>{cur.actionNote}</div>
                {radar.sentimentChain.history.length > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      gap: 6,
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      paddingTop: 8,
                      borderTop: '1px solid var(--border)',
                    }}
                  >
                    <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>{t('演化链：', 'History: ')}</span>
                    {radar.sentimentChain.history.slice(-14).map((h) => (
                      <span
                        key={h.date}
                        className="mono"
                        title={t(
                          `${h.date} | 情绪分 ${h.sentimentScore} | 节点 ${h.node} | 红盘率 ${h.redRatePct ?? '-'}%${
                            h.holdLabel ? ` | ${h.holdLabel}` : ''
                          }${h.entryLabel ? ` | ${h.entryLabel}` : ''}${
                            h.coolingTriggered && h.coolingTriggers?.length ? ` | 降温：${h.coolingTriggers.join('、')}` : ''
                          }`,
                          `${h.date} | Sentiment ${h.sentimentScore} | Node ${h.node} | Breadth ${h.redRatePct ?? '-'}%`
                        )}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          fontSize: 10.5,
                          fontVariantNumeric: 'tabular-nums',
                          padding: '2px 6px',
                          borderRadius: 'var(--radius-xs)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-secondary)',
                          background: 'transparent',
                        }}
                      >
                        <span
                          className={`cockpit-dot ${
                            h.colorTone === 'crimson'
                              ? 'cockpit-dot-crimson'
                              : h.colorTone === 'emerald'
                              ? 'cockpit-dot-emerald'
                              : h.colorTone === 'amber'
                              ? 'cockpit-dot-amber'
                              : 'cockpit-dot-muted'
                          }`}
                        />
                        {h.date.slice(5)} {h.node}({h.sentimentScore})
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </section>
          );
        })()}

        {/* P0-3B 卡片-规则漂移审计 */}
        {(driftAudit?.driftedCount || 0) > 0 && (
          <section className="cockpit-sheet" style={{ borderColor: 'var(--amber)' }}>
            <div className="cockpit-calm-line" style={{ flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--text)' }}>
                <span className="cockpit-status cockpit-status-amber">
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {t('卡片-规则漂移审计', 'Card–Rule Drift Audit')}
                </span>
                <span style={{ color: 'var(--text-secondary)' }}>
                  {t('《方法论卡片库》已有 ', 'Methodology Library has ')}<strong className="mono">{driftAudit!.driftedCount}</strong>{t(' 张关联卡片更新（', ' linked cards updated (')}
                  {driftAudit!.driftedRules.map((d) => t(`卡${d.sourceCardId}`, `C${d.sourceCardId}`)).join('、')}{t('），请核对预警规则阈值是否需要同步。', '); verify whether alert thresholds need syncing.')}
                </span>
              </div>
              <button type="button" className="btn btn-sm" disabled={savingRules} onClick={handleSyncRuleHashes}>
                {t('确认无误并同步卡片指纹', 'Confirm & Sync Fingerprints')}
              </button>
            </div>
          </section>
        )}

        {/* 市场温度 & 大盘仓位跨页联动摘要条（加载失败时优雅隐藏） */}
        {marketTempSummary && (() => {
          const idxCard = marketTempSummary.selectedIndex || marketTempSummary.indices?.[0] || null;
          const stSent = marketTempSummary.shortTermSentiment?.available ? marketTempSummary.shortTermSentiment : null;
          const posSum = marketTempSummary.todayPositionSummary || null;
          if (!idxCard && !stSent && !posSum) return null;
          const tempDotClass = (temp: number) =>
            temp >= 70
              ? 'cockpit-dot-crimson'
              : temp >= 50
              ? 'cockpit-dot-amber'
              : temp <= 30
              ? 'cockpit-dot-teal'
              : 'cockpit-dot-navy';
          return (
            <section className="cockpit-sheet" aria-label={t('市场温度与大盘仓位速览', 'Market Temperature & Index Position Summary')}>
              <div className="cockpit-calm-line" style={{ flexWrap: 'wrap', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0, flex: '1 1 420px' }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12.5,
                      fontWeight: 700,
                      color: 'var(--text)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <Thermometer size={14} color="var(--amber)" />
                    {t('市场温度 & 大盘仓位', 'Market Temp & Position')}
                  </span>

                  {idxCard && (() => {
                    const dr = idxCard.displayReading;
                    const useDr = Boolean(dr && (dr.mode === 'intraday_live' || dr.mode === 'last_confirmed_close') && dr.temperature != null);
                    const shownTemp = useDr ? (dr!.temperature as number) : idxCard.temperature;
                    const bVal = useDr ? dr!.bScore : idxCard.bScore;
                    const fVal = useDr ? dr!.fScore : idxCard.fScore;
                    const pVal = useDr ? dr!.pScore : idxCard.pScore;
                    const bfText = bVal != null && fVal != null
                      ? `P${Math.round(pVal ?? shownTemp)}/B${Math.round(bVal)}/F${Math.round(fVal)}`
                      : null;
                    return (
                    <>
                      <span className="cockpit-meta-sep" aria-hidden="true" />
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          fontSize: 12,
                          color: 'var(--text)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                        title={`${idxCard.name} · ${useDr ? dr!.basisLabel : idxCard.basisLabel} · ${idxCard.state}`}
                      >
                        <span className={`cockpit-dot ${tempDotClass(shownTemp)}`} />
                        <span style={{ color: 'var(--text-muted)' }}>{t('整体温度', 'Market')}</span>
                        <strong>{shownTemp.toFixed(1)}°</strong>
                        <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          ({idxCard.name}{bfText ? ` · ${bfText}` : ''} · {idxCard.state})
                        </span>
                      </span>
                    </>
                    );
                  })()}

                  {stSent && (
                    <>
                      <span className="cockpit-meta-sep" aria-hidden="true" />
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          fontSize: 12,
                          color: 'var(--text)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                        title={stSent.dualDivergenceNote || stSent.state}
                      >
                        <span
                          className={`cockpit-dot ${
                            stSent.numbExhaustion ? 'cockpit-dot-teal' : tempDotClass(stSent.temperature)
                          }`}
                        />
                        <span style={{ color: 'var(--text-muted)' }}>{t('短线情绪', 'Short-Term')}</span>
                        <strong>{stSent.temperature.toFixed(1)}°</strong>
                        <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          ({stSent.dualDivergenceLabel || stSent.state})
                        </span>
                      </span>
                    </>
                  )}

                  {posSum && (
                    <>
                      <span className="cockpit-meta-sep" aria-hidden="true" />
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          fontSize: 12,
                          fontWeight: 700,
                          color: 'var(--navy)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                        title={posSum.actionHint || posSum.regimeLabel}
                      >
                        <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>{t('今日推荐仓位', 'Ref Position')}</span>
                        <span>{Math.round(posSum.totalPosPct)}%</span>
                        <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)' }}>
                          ({t(`趋势底仓 ${Math.round(posSum.trendCorePosPct)}% / 短线博弈 ${Math.round(posSum.shortTermPosPct)}%`, `Core ${Math.round(posSum.trendCorePosPct)}% / Tactical ${Math.round(posSum.shortTermPosPct)}%`)} · {posSum.regimeLabel})
                        </span>
                      </span>
                    </>
                  )}
                </div>

                {onOpenMarketTemp && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <button type="button" className="btn btn-sm" onClick={() => onOpenMarketTemp('temperature')}>
                      {t('进入市场温度', 'Market Temp')} <ArrowRight size={12} />
                    </button>
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => onOpenMarketTemp('index_position')}>
                      {t('进入大盘仓位', 'Index Position')} <ArrowRight size={12} />
                    </button>
                  </div>
                )}
              </div>
            </section>
          );
        })()}

        {/* 上半区：统一双栏分析分屏（左：全市场情绪温度计；右：自选股见顶与破位雷达） */}
        <section className="cockpit-split-2">
          {/* 1. 全市场阶段性情绪高点雷达 */}
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <Gauge size={14} color="var(--amber)" />
                  {t('A 股阶段性情绪温度计 & 高点预警', 'A-Share Sentiment Gauge & Peak Alerts')}
                </h2>
              </div>
              {sentiment && (
                <span
                  className={`cockpit-status mono ${
                    sentiment.sentimentScore >= 75
                      ? 'cockpit-status-crimson'
                      : sentiment.sentimentScore >= 58
                      ? 'cockpit-status-amber'
                      : sentiment.sentimentScore <= 28
                      ? 'cockpit-status-navy'
                      : 'cockpit-status-muted'
                  }`}
                  style={{
                    fontVariantNumeric: 'tabular-nums',
                    color: sentiment.sentimentScore <= 28 ? 'var(--teal)' : undefined,
                  }}
                >
                  <span
                    className={`cockpit-dot ${
                      sentiment.sentimentScore >= 75
                        ? 'cockpit-dot-crimson'
                        : sentiment.sentimentScore >= 58
                        ? 'cockpit-dot-amber'
                        : sentiment.sentimentScore <= 28
                        ? 'cockpit-dot-teal'
                        : 'cockpit-dot-navy'
                    }`}
                  />
                  {sentiment.sentimentScore} / 100 · {sentiment.stage}
                </span>
              )}
            </div>

            {sentiment && (
              <>
                {/* 四分段平铺温度尺（无渐变、零硬编码色值） */}
                <div style={{ padding: '12px 16px 10px' }}>
                  <div style={{ position: 'relative', padding: '4px 0' }}>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '30fr 30fr 20fr 20fr',
                        gap: 2,
                        height: 6,
                        borderRadius: 2,
                        overflow: 'hidden',
                      }}
                    >
                      <div style={{ background: 'var(--teal)', opacity: 0.78 }} />
                      <div style={{ background: 'var(--navy)', opacity: 0.72 }} />
                      <div style={{ background: 'var(--amber)', opacity: 0.82 }} />
                      <div style={{ background: 'var(--crimson)', opacity: 0.85 }} />
                    </div>
                    <div
                      style={{
                        position: 'absolute',
                        left: `calc(${Math.max(1, Math.min(99, sentiment.sentimentScore))}% - 2px)`,
                        top: 0,
                        width: 4,
                        height: 14,
                        borderRadius: 1,
                        background: 'var(--text)',
                        border: '1px solid var(--bg-elev)',
                      }}
                    />
                  </div>
                  <div
                    className="mono"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 6,
                      fontSize: 10.5,
                      color: 'var(--text-muted)',
                      marginTop: 4,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <span>{t('0 情绪冰点(181)', '0 Freeze (181)')}</span>
                    <span>{t('50 正常分化', '50 Normal Split')}</span>
                    <span>{t('80+ 一致高潮/过热(067/071)', '80+ Climax / Overheat (067/071)')}</span>
                  </div>
                </div>

                {/* 6 项硬情绪指标（平铺 3x2 发丝线账本格，无嵌套圆角盒） */}
                <div
                  className="cockpit-grid-3 cockpit-hairline-grid"
                  style={{
                    borderTop: '1px solid var(--border)',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('两市实时成交额', 'Total Turnover')}</div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 13.5, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                      {sentiment.twoMarketAmtYi != null ? `${sentiment.twoMarketAmtYi.toFixed(0)}${t('亿', '00M')}` : '--'}
                    </div>
                  </div>
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('全市场红盘率', 'Advancers Ratio')}</div>
                    <div
                      className="mono"
                      style={{
                        fontWeight: 700,
                        fontSize: 13.5,
                        marginTop: 2,
                        fontVariantNumeric: 'tabular-nums',
                        color: (sentiment.redRatePct || 0) >= 80 ? upColor : 'var(--text)',
                      }}
                    >
                      {sentiment.redRatePct != null ? `${sentiment.redRatePct}%` : '--'}
                      <span style={{ fontSize: 10.5, fontWeight: 400, color: 'var(--text-muted)' }}>
                        {' '}({sentiment.up ?? '-'}/{sentiment.down ?? '-'})
                      </span>
                    </div>
                  </div>
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('涨停 / 跌停 / 炸板', 'LU / LD / Broken')}</div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 13.5, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                      <span style={{ color: upColor }}>{sentiment.ztCount ?? '-'}</span> /{' '}
                      <span style={{ color: downColor }}>{sentiment.dtCount ?? '-'}</span> /{' '}
                      <span style={{ color: 'var(--amber)' }}>{sentiment.zbCount ?? '-'}</span>
                    </div>
                  </div>
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('封板率 / 炸板率', 'Seal / Break Rate')}</div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                      {sentiment.sealRatePct != null ? `${sentiment.sealRatePct}%` : '--'} /{' '}
                      <span style={{ color: (sentiment.burstRatePct || 0) >= 35 ? 'var(--crimson)' : 'var(--text)' }}>
                        {sentiment.burstRatePct != null ? `${sentiment.burstRatePct}%` : '--'}
                      </span>
                    </div>
                  </div>
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('最高连板 / 连板数', 'Max Board / Count')}</div>
                    <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                      {t(`${sentiment.maxBoard}板 · ${sentiment.lianbanCount}只`, `${sentiment.maxBoard}B · ${sentiment.lianbanCount}`)}
                    </div>
                  </div>
                  <div style={{ padding: '9px 12px', background: 'var(--bg-elev)' }}>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('当前高标龙头', 'Top Streak Leader')}</div>
                    <div
                      style={{
                        fontWeight: 600,
                        fontSize: 12,
                        marginTop: 2,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {sentiment.topLeaders[0] ? `${sentiment.topLeaders[0].name}(${t(`${sentiment.topLeaders[0].board}板`, `${sentiment.topLeaders[0].board}B`)})` : t('暂无连板', 'No streaks')}
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* 触发的市场情绪高点预警（发丝线列表行） */}
            <div className="cockpit-ledger-list">
              {(radar?.marketAlerts || []).length === 0 ? (
                <div className="cockpit-calm-line">
                  <span className="cockpit-status cockpit-status-emerald">
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    {t('全市场情绪指标暂未触发极端高点/退潮红警', 'No extreme peak or fade red alerts triggered')}
                  </span>
                </div>
              ) : (
                radar!.marketAlerts.map((a, idx) => (
                  <div
                    key={`${a.ruleId}-${idx}`}
                    style={{
                      padding: '9px 16px',
                      borderBottom: idx === radar!.marketAlerts.length - 1 ? 'none' : '1px solid var(--border)',
                      fontSize: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {severityStatus(a.severity, a.signalRole, t)}
                        <strong style={{ color: 'var(--text)' }}>{a.ruleName}</strong>
                      </div>
                      <span
                        className="mono"
                        style={{
                          fontWeight: 700,
                          fontVariantNumeric: 'tabular-nums',
                          color: alertValueColor(a.severity, a.signalRole),
                        }}
                      >
                        {t('当前', 'Now')} {a.actualValue} ({a.operator} {a.threshold})
                      </span>
                    </div>
                    <div
                      style={{
                        color: 'var(--text-secondary)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                        alignItems: 'center',
                      }}
                    >
                      <span>{a.actionAdvice}</span>
                      {a.sourceCardId && (
                        <button
                          type="button"
                          className="ref-chip ref-chip-method"
                          onClick={() => onOpenEntity({ kind: 'methodology', id: a.sourceCardId })}
                        >
                          {t(`卡片${a.sourceCardId}`, `Card ${a.sourceCardId}`)}
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 2. 自选池（A股+美股）股价阶段性高点与破位实时预警 */}
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <ShieldAlert size={14} color="var(--crimson)" />
                  {t('自选池（A股 + 美股）破位防守与过热分级预警', 'Watchlist (CN + US) Defense & Overheat Alerts')}
                </h2>
              </div>
              {(() => {
                const stockAlerts = radar?.stockAlerts || [];
                const exitCount = stockAlerts.filter((x) => isExitDefenseAlert(x.severity, x.signalRole)).length;
                const overheatCount = stockAlerts.filter((x) => isOverheatAlert(x.severity, x.signalRole)).length;
                return (
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                    {t(`已扫 ${radar?.summary.scannedStockCount ?? 0} 只 · 破位防守 `, `Scanned ${radar?.summary.scannedStockCount ?? 0} · Defense `)}
                    <strong style={{ color: exitCount > 0 ? 'var(--crimson)' : 'var(--emerald)' }}>{exitCount}</strong>
                    {t(' · 过热禁追 ', ' · Overheat ')}
                    <strong style={{ color: overheatCount > 0 ? 'var(--amber)' : 'var(--text-secondary)' }}>{overheatCount}</strong>
                  </span>
                );
              })()}
            </div>

            <div style={{ flex: 1, maxHeight: 330, overflowY: 'auto' }}>
              {loadingRadar && !radar ? (
                <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                  <Loader2 size={16} className="spin" style={{ verticalAlign: -3, marginRight: 6 }} />
                  {t('正在扫描 60 日 K 线、MACD 背驰、2B 法则与 MA5 乖离...', 'Scanning 60D bars, MACD divergence, 2B reversal & MA5 bias...')}
                </div>
              ) : (radar?.stockAlerts || []).length === 0 ? (
                <div className="cockpit-calm-line" style={{ padding: '22px 16px' }}>
                  <span className="cockpit-status cockpit-status-emerald">
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    {t('当前全部自选股均处于健康技术区间，未触发破位防守或加速过热禁追规则', 'All watchlist stocks are in healthy ranges with no defense or overheat alerts')}
                  </span>
                </div>
              ) : (
                radar!.stockAlerts.map((a, idx) => (
                  <div
                    key={`${a.secid}-${a.ruleId}-${idx}`}
                    style={{
                      padding: '9px 16px',
                      borderBottom: idx === radar!.stockAlerts.length - 1 ? 'none' : '1px solid var(--border)',
                      fontSize: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        {severityStatus(a.severity, a.signalRole, t)}
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {a.marketKind === 'US' ? 'US' : 'CN'}
                        </span>
                        <strong style={{ fontSize: 13, color: 'var(--text)' }}>{a.stockName}</strong>
                        <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                          {a.secuCode}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="cockpit-link-btn"
                        onClick={() => a.secid && runAnalyzeTarget(a.secid)}
                      >
                        <Crosshair size={12} /> {t('看支撑压力', 'View S/R')}
                      </button>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>
                        {a.ruleName}：
                        <span
                          className="mono"
                          style={{
                            color: alertValueColor(a.severity, a.signalRole),
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {a.operator === '==' ? t('已触发', 'Triggered') : `${a.actualValue} (${a.operator}${a.threshold})`}
                        </span>
                      </span>
                      {a.sourceCardId && (
                        <button
                          type="button"
                          className="ref-chip ref-chip-method"
                          onClick={() => onOpenEntity({ kind: 'methodology', id: a.sourceCardId })}
                        >
                          {t(`卡片${a.sourceCardId}`, `Card ${a.sourceCardId}`)}
                        </button>
                      )}
                    </div>
                    {a.actionAdvice && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.45 }}>{a.actionAdvice}</div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </section>

        {/* 下半区：多流派一键支撑压力位生成器 & K 线技术诊断台（统一平铺 Sheet） */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <Crosshair size={15} color="var(--navy)" />
                {t('多流派一键支撑压力位生成器', 'Multi-School Support & Resistance Generator')}
              </h2>
              <span className="cockpit-sheet-meta">
                {t('筹码峰POC · 波段颈线 · 均线 · 斐波那契 · 枢轴点 · 海龟2N（≤1.35% 自动共振聚类）', 'Volume POC · Swing Necklines · MAs · Fibonacci · Pivots · Turtle 2N (≤1.35% Resonance Clustering)')}
              </span>
            </div>

            <div className="cockpit-sheet-right" style={{ flexWrap: 'nowrap', flexShrink: 0 }}>
              <input
                className="input"
                style={{ width: 210, minWidth: 150 }}
                placeholder={t('输入代码/名称：300308 / NVDA / 强一股份', 'Enter ticker/name: 300308 / NVDA')}
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') runAnalyzeTarget(targetInput);
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                disabled={analyzing || !targetInput.trim()}
                onClick={() => runAnalyzeTarget(targetInput)}
              >
                {analyzing ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                {analyzing ? t('测算中...', 'Computing...') : t('一键生成支撑压力位', 'Compute S/R Levels')}
              </button>
            </div>
          </div>

          {/* 自选股快捷切换条（发丝线平铺条，带实时状态点） */}
          {(radar?.stockScans || []).length > 0 && (
            <div
              style={{
                padding: '7px 16px',
                borderBottom: '1px solid var(--border)',
                display: 'flex',
                gap: 5,
                flexWrap: 'wrap',
                alignItems: 'center',
              }}
            >
              <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginRight: 2 }}>{t('自选快切：', 'Quick Switch: ')}</span>
              {radar!.stockScans.map((s) => {
                const isSelected = analysis?.target.secid === s.secid;
                const hasExitDefense = s.alerts.some((x) => isExitDefenseAlert(x.severity, x.signalRole));
                const hasOverheat = s.alerts.some((x) => isOverheatAlert(x.severity, x.signalRole));
                const hasAlert = s.alerts.length > 0;
                return (
                  <button
                    key={s.secid}
                    type="button"
                    onClick={() => runAnalyzeTarget(s.secid)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '3px 8px',
                      borderRadius: 'var(--radius-xs)',
                      border: `1px solid ${isSelected ? 'var(--navy)' : 'var(--border)'}`,
                      background: isSelected ? 'var(--navy-soft)' : 'transparent',
                      color: isSelected ? 'var(--navy)' : 'var(--text-secondary)',
                      fontSize: 11.5,
                      fontWeight: isSelected ? 700 : 500,
                      fontFamily: 'inherit',
                      cursor: 'pointer',
                      transition: 'background 0.12s ease, border-color 0.12s ease',
                    }}
                  >
                    {hasAlert && (
                      <span
                        className={`cockpit-dot ${
                          hasExitDefense ? 'cockpit-dot-crimson' : hasOverheat ? 'cockpit-dot-amber' : 'cockpit-dot-teal'
                        }`}
                      />
                    )}
                    <span>{s.name}</span>
                    <span className="mono" style={{ opacity: 0.9, fontSize: 10.5, fontVariantNumeric: 'tabular-nums', color: pctColor(s.pct) }}>
                      {s.pct != null ? `${s.pct > 0 ? '+' : ''}${s.pct}%` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {analyzing && !analysis ? (
            <div style={{ padding: '44px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
              <Loader2 size={18} className="spin" style={{ verticalAlign: -3, marginRight: 6 }} />
              {t('正在获取 65 日 K 线并计算 6 大技术流派共振点位...', 'Fetching 65-day bars and computing 6-school resonance levels...')}
            </div>
          ) : analysis ? (
            <>
              {/* 单标技术状态汇总行（平铺内联 Readout，统一工具组无彩虹按钮） */}
              <div
                style={{
                  padding: '11px 16px',
                  borderBottom: '1px solid var(--border)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 9, flexWrap: 'wrap' }}>
                  <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>
                    {analysis.target.marketKind === 'US' ? t('美股', 'US') : analysis.target.marketKind === 'HK' ? t('港股', 'HK') : t('A股', 'CN')}
                  </span>
                  <strong style={{ fontSize: 16, letterSpacing: '-0.01em' }}>{analysis.target.name}</strong>
                  <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
                    {analysis.target.secuCode}
                  </span>
                  <span
                    className="mono"
                    style={{
                      fontSize: 17,
                      fontWeight: 700,
                      color: pctColor(analysis.indicators.pct),
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {currSym}{analysis.indicators.price.toFixed(2)}{' '}
                    ({analysis.indicators.pct != null ? `${analysis.indicators.pct > 0 ? '+' : ''}${analysis.indicators.pct}%` : '--'})
                  </span>
                  <span className="cockpit-meta-sep" aria-hidden="true" style={{ alignSelf: 'center' }} />
                  <span className="cockpit-status cockpit-status-navy">
                    <span className="cockpit-dot cockpit-dot-navy" />
                    {analysis.indicators.trendRegime}
                  </span>
                  {analysis.levels.rewardRiskRatio != null && (
                    <>
                      <span className="cockpit-meta-sep" aria-hidden="true" style={{ alignSelf: 'center' }} />
                      <span
                        className="mono"
                        style={{
                          fontSize: 12,
                          fontWeight: 700,
                          color: analysis.levels.rewardRiskRatio >= 2 ? upColor : 'var(--amber)',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {t('R1/S1 盈亏比', 'R1/S1 R:R')} {analysis.levels.rewardRiskRatio}:1
                      </span>
                    </>
                  )}
                </div>

                <div className="cockpit-action-group">
                  <button type="button" className="cockpit-seg-btn" onClick={() => setShowPlanCard(true)}>
                    <Calculator size={12} /> {t('A股交易计划卡', 'Trade Plan Card')}
                  </button>
                  <button type="button" className="cockpit-seg-btn" onClick={handleCopyMarkdownLevels}>
                    <ClipboardCopy size={12} /> {t('复制点位摘要', 'Copy Levels Summary')}
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ color: 'var(--navy)' }}
                    onClick={() => onQuickAnalyzeStock(`${analysis.target.name}（${analysis.target.secuCode}）`)}
                  >
                    <Sparkles size={12} /> {t('发起 AI 联网研判', 'Run AI Web Thesis')}
                  </button>
                </div>
              </div>

              {/* 当前标的触发的破位防守 / 加速过热提示行 */}
              {analysis.triggeredAlerts.length > 0 && (() => {
                const exitCount = analysis.triggeredAlerts.filter((x) => isExitDefenseAlert(x.severity, x.signalRole)).length;
                const overheatCount = analysis.triggeredAlerts.filter((x) => isOverheatAlert(x.severity, x.signalRole)).length;
                const headerToneClass = exitCount > 0 ? 'cockpit-status-crimson' : overheatCount > 0 ? 'cockpit-status-amber' : 'cockpit-status-muted';
                return (
                  <div
                    style={{
                      padding: '9px 16px',
                      borderBottom: '1px solid var(--border)',
                      background: 'var(--bg-soft)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    <div className={`cockpit-status ${headerToneClass}`} style={{ fontSize: 12.5, color: exitCount === 0 && overheatCount === 0 ? 'var(--teal)' : undefined }}>
                      <AlertTriangle size={13} />
                      {exitCount > 0
                        ? t(
                            `当前标的已触发 ${analysis.triggeredAlerts.length} 项技术预警（含 ${exitCount} 项破位/背驰防守）`,
                            `${analysis.triggeredAlerts.length} technical alerts triggered (${exitCount} breakdown/divergence defense)`
                          )
                        : overheatCount > 0
                        ? t(
                            `当前标的已触发 ${overheatCount} 项加速过热提示（禁追新仓，已有持仓沿趋势线移动防守）`,
                            `${overheatCount} overheat warnings triggered (no chasing; trail defense on existing holdings)`
                          )
                        : t(`当前标的已触发 ${analysis.triggeredAlerts.length} 项观察提示`, `${analysis.triggeredAlerts.length} watch signals triggered`)}
                    </div>
                    {analysis.triggeredAlerts.map((a, i) => (
                      <div
                        key={i}
                        style={{
                          fontSize: 12,
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          paddingTop: i > 0 ? 4 : 0,
                          borderTop: i > 0 ? '1px solid var(--border)' : 'none',
                        }}
                      >
                        <span style={{ color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {severityStatus(a.severity, a.signalRole, t)}
                          <strong style={{ color: 'var(--text)' }}>{a.ruleName}</strong>（{t('当前', 'Now')}{' '}
                          <span className="mono" style={{ fontVariantNumeric: 'tabular-nums', color: alertValueColor(a.severity, a.signalRole), fontWeight: 700 }}>
                            {a.operator === '==' ? t('已触发', 'Triggered') : a.actualValue}
                          </span>
                          ）— {a.actionAdvice}
                        </span>
                        {a.sourceCardId && (
                          <button
                            type="button"
                            className="ref-chip ref-chip-method"
                            onClick={() => onOpenEntity({ kind: 'methodology', id: a.sourceCardId })}
                          >
                            {t(`卡片${a.sourceCardId}`, `Card ${a.sourceCardId}`)}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })()}

              {/* 技术指标诊断八格（平铺 4x2 发丝线账本带，无嵌套 field-block 盒） */}
              <div
                className="cockpit-grid-4 cockpit-hairline-grid"
                style={{
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('MA5 / 乖离率', 'MA5 / Bias')}</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    {currSym}{analysis.indicators.ma5 ?? '--'}{' '}
                    <span style={{ color: Math.abs(analysis.indicators.ma5BiasPct || 0) >= 8 ? 'var(--crimson)' : 'var(--text-secondary)' }}>
                      ({analysis.indicators.ma5BiasPct != null ? `${analysis.indicators.ma5BiasPct > 0 ? '+' : ''}${analysis.indicators.ma5BiasPct}%` : '--'})
                    </span>
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('MA20 / 乖离率', 'MA20 / Bias')}</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    {currSym}{analysis.indicators.ma20 ?? '--'}{' '}
                    <span style={{ color: (analysis.indicators.ma20BiasPct || 0) < 0 ? downColor : 'var(--text-secondary)' }}>
                      ({analysis.indicators.ma20BiasPct != null ? `${analysis.indicators.ma20BiasPct > 0 ? '+' : ''}${analysis.indicators.ma20BiasPct}%` : '--'})
                    </span>
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>RSI(6) / RSI(14)</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    <span style={{ color: (analysis.indicators.rsi6 || 0) >= 80 ? 'var(--crimson)' : 'var(--text)' }}>
                      {analysis.indicators.rsi6 ?? '--'}
                    </span>{' '}
                    / {analysis.indicators.rsi14 ?? '--'}
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('MACD / 缠论顶背驰', 'MACD / Top Divergence')}</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums', display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span>{t('柱', 'Hist')} {analysis.indicators.macdHist ?? '--'}</span>
                    {analysis.indicators.macdTopDivergence === 1 ? (
                      <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11 }}>
                        <span className="cockpit-dot cockpit-dot-crimson" />
                        {t('顶背驰', 'Top Div')}
                      </span>
                    ) : (
                      <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 11 }}>
                        <span className="cockpit-dot cockpit-dot-emerald" />
                        {t('正常', 'Normal')}
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('60日筹码峰 POC', '60D Volume POC')}</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, color: 'var(--violet)', fontVariantNumeric: 'tabular-nums' }}>
                    {currSym}{analysis.levels.volumeProfile.poc ?? '--'}
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('海龟 2N 追踪止损', 'Turtle 2N Trail Stop')}</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, color: 'var(--amber)', fontVariantNumeric: 'tabular-nums' }}>
                    {currSym}{analysis.levels.turtleStop2N ?? '--'}
                    <span style={{ fontSize: 10.5, fontWeight: 400, color: 'var(--text-muted)' }}> (ATR {analysis.indicators.atrPct ?? '-'}%)</span>
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('量能倍数 / 上影线', 'Vol Ratio / Upper Wick')}</div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 13, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                    {analysis.indicators.volRatio5d ?? '--'}x / {analysis.indicators.upperShadowPct}%
                  </div>
                </div>
                <div style={{ padding: '9px 14px', background: 'var(--bg-elev)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('2B法则 / 威科夫量价', '2B Rule / Wyckoff Vol-Price')}</div>
                  <div style={{ fontWeight: 700, fontSize: 12, marginTop: 3 }}>
                    {analysis.indicators.is2BTopSignal === 1 ? (
                      <span style={{ color: 'var(--crimson)' }}>{t('2B假突破 · ', '2B Fakeout · ')}</span>
                    ) : (
                      <span style={{ color: 'var(--emerald)' }}>{t('无2B · ', 'No 2B · ')}</span>
                    )}
                    {analysis.indicators.isHighVolStall === 1 ? (
                      <span style={{ color: 'var(--crimson)' }}>{t('放量滞涨', 'High-Vol Stall')}</span>
                    ) : (
                      <span style={{ color: 'var(--emerald)' }}>{t('量价配合', 'Vol-Price Sync')}</span>
                    )}
                  </div>
                </div>
              </div>

              {/* 多周期可缩放 K 线 + 筹码峰 + 支撑压力位 + 三大趋势线流派 + B/S点位 + 盲测回放 + 交互画线 */}
              <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)', background: 'var(--bg-elev)', minWidth: 0, width: '100%', overflow: 'hidden' }}>
                <InteractiveKlineChart
                  secid={analysis.target.secid}
                  title={`${analysis.target.name} (${analysis.target.secuCode})`}
                  klines={analysis.klines}
                  timeframe={analysis.timeframe || timeframe}
                  isActive={Boolean(isActive) && subView === 'overview'}
                  loadingTimeframe={analyzing}
                  onChangeTimeframe={(tf) => runAnalyzeTarget(analysis.target.secid, tf)}
                  resistances={analysis.levels.resistances}
                  supports={analysis.levels.supports}
                  poc={analysis.levels.volumeProfile.poc}
                  volumeProfileBins={analysis.levels.volumeProfile.bins}
                  turtleStop2N={analysis.levels.turtleStop2N}
                  trendlines={analysis.trendlines || null}
                  tradeMarkers={analysis.tradeMarkers || null}
                  drawingsDataReady={analysis.target.secid === drawingSecid && analysis.timeframe === timeframe}
                  initialDrawings={analysis.drawings}
                  initialDrawingAlerts={analysis.drawingAlerts}
                  initialDrawingsVersion={analysis.drawingsVersion}
                  botPriceAlerts={(watchState?.alertsStore?.alerts || [])
                    .filter((a) => a.secid === analysis.target.secid && (a.condition === 'price_above' || a.condition === 'price_below') && a.enabled)
                    .map((a) => ({ id: a.id, price: a.threshold, condition: a.condition as 'price_above' | 'price_below', note: a.note }))}
                  onAddBotPriceAlert={(price, cond) => {
                    setContextPill({
                      label: `${analysis.target.name} ${analysis.target.code}`,
                      secid: analysis.target.secid,
                      code: analysis.target.code,
                      name: analysis.target.name,
                      price: analysis.indicators.price,
                    });
                    addPriceAlertQuick({ secid: analysis.target.secid, name: analysis.target.name, price, condition: cond });
                  }}
                  onDeleteBotPriceAlert={(id) => deleteWatchAlertQuick(id)}
                  onToast={onToast}
                  onRequestFullscreen={onOpenFullscreenStock ? () => onOpenFullscreenStock(analysis.target.secid) : undefined}
                  currencySymbol={currSym}
                  height={370}
                />
              </div>

              {/* P0-4：R 倍数仓位与单股红线计算器（平铺区域，无双层嵌套盒） */}
              {(() => {
                const entryP = analysis.indicators.price;
                const defaultStop = analysis.levels.supports[0]?.price || analysis.levels.turtleStop2N || Number((entryP * 0.93).toFixed(2));
                const stopP = Number(calcStopOverride) > 0 ? Number(calcStopOverride) : defaultStop;
                const targetP = analysis.levels.resistances[0]?.price || Number((entryP * 1.12).toFixed(2));
                const cap = Math.max(1000, Number(calcCapital) || 500000);
                const riskPct = Math.max(0.2, Math.min(10, Number(calcRiskPct) || 1.5));
                const maxSingle = Math.max(5, Math.min(100, Number(calcMaxSinglePct) || 25));
                const riskPerShare = Math.max(0.01, entryP - stopP);
                const stopDistPct = entryP > 0 ? ((entryP - stopP) / entryP) * 100 : 0;
                const riskBudget = (cap * riskPct) / 100;
                const rawSharesByRisk = entryP > stopP ? riskBudget / riskPerShare : 0;
                const maxSharesByCap = (cap * (maxSingle / 100)) / Math.max(0.01, entryP);
                const finalRaw = Math.min(rawSharesByRisk, maxSharesByCap);
                const lot = analysis.target.marketKind === 'CN' ? 100 : 1;
                const shares = Math.floor(finalRaw / lot) * lot;
                const positionAmt = shares * entryP;
                const positionPct = (positionAmt / cap) * 100;
                const clampedBySingle = rawSharesByRisk > maxSharesByCap;
                const rRatio = entryP > stopP && targetP > entryP ? (targetP - entryP) / (entryP - stopP) : null;

                return (
                  <div
                    style={{
                      padding: '12px 16px',
                      borderBottom: '1px solid var(--border)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13 }}>{t('R 倍数风控仓位计算器', 'R-Multiple Risk Sizing Calculator')}</strong>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                          {t(`以损定仓 + 单股红线钳制 · 现价 ${currSym}${entryP.toFixed(2)}`, `Stop-based sizing + single-stock cap · Last ${currSym}${entryP.toFixed(2)}`)}
                        </span>
                      </div>
                      <div className="cockpit-action-group">
                        <button
                          type="button"
                          className="cockpit-seg-btn"
                          style={{ padding: '4px 9px', fontSize: 11 }}
                          onClick={() => analysis.levels.supports[0] && setCalcStopOverride(String(analysis.levels.supports[0].price))}
                        >
                          {t('用 S1', 'Use S1')} ({currSym}{analysis.levels.supports[0]?.price ?? '-'})
                        </button>
                        <button
                          type="button"
                          className="cockpit-seg-btn"
                          style={{ padding: '4px 9px', fontSize: 11 }}
                          onClick={() => analysis.levels.turtleStop2N && setCalcStopOverride(String(analysis.levels.turtleStop2N))}
                        >
                          {t('用海龟 2N', 'Use Turtle 2N')} ({currSym}{analysis.levels.turtleStop2N ?? '-'})
                        </button>
                      </div>
                    </div>

                    <div className="cockpit-grid-4" style={{ gap: 10 }}>
                      <div>
                        <label className="field-label" style={{ fontSize: 11 }}>{t('账户总资金', 'Account Capital')}</label>
                        <input className="input mono" style={{ padding: '4px 8px', fontSize: 12 }} type="number" value={calcCapital} onChange={(e) => setCalcCapital(e.target.value)} />
                      </div>
                      <div>
                        <label className="field-label" style={{ fontSize: 11 }}>{t('单笔最大风险 (%)', 'Max Risk / Trade (%)')}</label>
                        <input className="input mono" style={{ padding: '4px 8px', fontSize: 12 }} type="number" step="0.1" value={calcRiskPct} onChange={(e) => setCalcRiskPct(e.target.value)} />
                      </div>
                      <div>
                        <label className="field-label" style={{ fontSize: 11 }}>{t('单股仓位红线 (%)', 'Max Single Weight (%)')}</label>
                        <input className="input mono" style={{ padding: '4px 8px', fontSize: 12 }} type="number" value={calcMaxSinglePct} onChange={(e) => setCalcMaxSinglePct(e.target.value)} />
                      </div>
                      <div>
                        <label className="field-label" style={{ fontSize: 11 }}>{t('硬止损价（默认S1/2N）', 'Hard Stop (Default S1/2N)')}</label>
                        <input className="input mono" style={{ padding: '4px 8px', fontSize: 12 }} type="number" step="0.01" placeholder={String(defaultStop)} value={calcStopOverride} onChange={(e) => setCalcStopOverride(e.target.value)} />
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        gap: 18,
                        flexWrap: 'wrap',
                        fontSize: 12.5,
                        paddingTop: 9,
                        borderTop: '1px dashed var(--border)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      <span>
                        {t('建议可买：', 'Ref Shares: ')}<strong className="mono" style={{ color: 'var(--navy)', fontSize: 14 }}>{shares.toLocaleString()} {t('股', 'shs')}</strong>
                        {analysis.target.marketKind === 'CN' ? t(' (整手)', ' (board lot)') : ''}
                      </span>
                      <span>
                        {t('投入金额：', 'Position Size: ')}<strong className="mono">{currSym}{Math.round(positionAmt).toLocaleString()}</strong> ({positionPct.toFixed(1)}%{t('仓位', ' wt')}
                        {clampedBySingle ? t(' · 已触发单股红线钳制!', ' · clamped by single-stock cap!') : ''})
                      </span>
                      <span>
                        {t('止损空间：', 'Stop Distance: ')}<strong className="mono" style={{ color: downColor }}>-{stopDistPct.toFixed(2)}%</strong>（{t('1R 预算', '1R Budget')} {currSym}{Math.round(riskBudget).toLocaleString()}）
                      </span>
                      <span>
                        {t(`至 R1(${currSym}${targetP.toFixed(2)}) 盈亏比：`, `To R1 (${currSym}${targetP.toFixed(2)}) R:R: `)}
                        <strong className="mono" style={{ color: (rRatio || 0) >= 2 ? upColor : 'var(--amber)' }}>
                          {rRatio != null ? `${rRatio.toFixed(2)} : 1` : '--'}
                        </strong>
                      </span>
                    </div>
                  </div>
                );
              })()}

              {/* 三大权威趋势线流派诊断（平铺三栏发丝线带，零彩色顶边、零硬编码色值） */}
              {analysis.trendlines && (
                <div>
                  <div className="cockpit-sheet-head">
                    <div className="cockpit-sheet-title-group">
                      <h3 className="cockpit-sheet-title">{t('趋势线流派客观划线与形态诊断', 'Objective Multi-School Trendlines & Pattern Diagnosis')}</h3>
                      <span className="cockpit-status cockpit-status-navy">
                        <span className="cockpit-dot cockpit-dot-navy" />
                        {analysis.trendlines.patternLabel}
                      </span>
                    </div>
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {t(`当前周期：${analysis.timeframe} · 已接入实时突破/破位预警`, `Timeframe: ${analysis.timeframe} · Live breakout/breakdown radar active`)}
                    </span>
                  </div>

                  <div
                    className="cockpit-feed-3"
                    style={{
                      border: 'none',
                      borderBottom: '1px solid var(--border)',
                      borderRadius: 0,
                    }}
                  >
                    {/* 流派 1：维克多·斯波朗迪 1-2-3 */}
                    <div className="cockpit-feed-col" style={{ padding: '12px 15px', background: 'var(--bg-elev)', fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <span className="cockpit-status" style={{ color: 'var(--text)', fontSize: 12.5 }}>
                          <span className="cockpit-dot cockpit-dot-crimson" />
                          {t('① 维克多严格趋势线 (1-2-3)', '① Victor Sperandeo Strict Trendline (1-2-3)')}
                        </span>
                        <button
                          type="button"
                          className="ref-chip ref-chip-method"
                          style={{ fontSize: 10.5 }}
                          onClick={() => onOpenEntity({ kind: 'methodology', id: '061' })}
                        >
                          {t('卡片061', 'Card 061')}
                        </button>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 8, lineHeight: 1.45 }}>
                        {t('严格连接极值与反转前最近拐点，数学保证不穿透区间内任何一根 K 线。', 'Connects extrema to last pre-reversal swing point without cutting through intermediate bars.')}
                      </div>
                      {analysis.trendlines.victor.downLine && (
                        <div style={{ marginBottom: 6 }}>
                          <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11, marginRight: 6 }}>
                            <span className="cockpit-dot cockpit-dot-crimson" />
                            {t('下降压制', 'Downtrend Cap')}
                          </span>
                          <strong className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {currSym}{analysis.trendlines.victor.downLine.currentPrice}
                          </strong>
                          <span className="mono" style={{ marginLeft: 5, color: 'var(--text-secondary)', fontSize: 11 }}>
                            ({analysis.trendlines.victor.downLine.status})
                          </span>
                          <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                            {t('锚点', 'Anchors')} {analysis.trendlines.victor.downLine.date1.slice(0, 10)} → {analysis.trendlines.victor.downLine.date2.slice(0, 10)}
                          </div>
                        </div>
                      )}
                      {analysis.trendlines.victor.upLine && (
                        <div>
                          <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 11, marginRight: 6 }}>
                            <span className="cockpit-dot cockpit-dot-emerald" />
                            {t('上升支撑', 'Uptrend Support')}
                          </span>
                          <strong className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {currSym}{analysis.trendlines.victor.upLine.currentPrice}
                          </strong>
                          <span
                            className="mono"
                            style={{
                              marginLeft: 5,
                              color: analysis.trendlines.victor.upLine.broken ? 'var(--crimson)' : 'var(--text-secondary)',
                              fontSize: 11,
                            }}
                          >
                            ({analysis.trendlines.victor.upLine.status})
                          </span>
                          <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                            {t('锚点', 'Anchors')} {analysis.trendlines.victor.upLine.date1.slice(0, 10)} → {analysis.trendlines.victor.upLine.date2.slice(0, 10)}
                          </div>
                        </div>
                      )}
                      {!analysis.trendlines.victor.downLine && !analysis.trendlines.victor.upLine && (
                        <div style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>{t('当前区间暂未形成有效维克多单边切线', 'No valid Victor trendline in current window')}</div>
                      )}
                    </div>

                    {/* 流派 2：汤姆·德马克 TD 供给/需求线 */}
                    <div className="cockpit-feed-col" style={{ padding: '12px 15px', background: 'var(--bg-elev)', fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <span className="cockpit-status" style={{ color: 'var(--text)', fontSize: 12.5 }}>
                          <span className="cockpit-dot cockpit-dot-amber" />
                          {t('② 德马克 TD 供给/需求线', '② DeMark TD Supply / Demand Lines')}
                        </span>
                        <button
                          type="button"
                          className="ref-chip ref-chip-method"
                          style={{ fontSize: 10.5 }}
                          onClick={() => onOpenEntity({ kind: 'methodology', id: '052' })}
                        >
                          {t('卡片052', 'Card 052')}
                        </button>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 8, lineHeight: 1.45 }}>
                        {t('由右向左锁定最近两个分形极值，消除画线主观性并测算突破目标位。', 'Locks the two most recent right-to-left fractal pivots objectively and projects breakout targets.')}
                      </div>
                      {analysis.trendlines.demark.supplyLine && (
                        <div style={{ marginBottom: 6 }}>
                          <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11, marginRight: 6 }}>
                            <span className="cockpit-dot cockpit-dot-amber" />
                            {t('TD 供给线', 'TD Supply Line')}
                          </span>
                          <strong className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {currSym}{analysis.trendlines.demark.supplyLine.currentPrice}
                          </strong>
                          <span style={{ marginLeft: 5, fontSize: 11, color: 'var(--text-secondary)' }}>
                            ({analysis.trendlines.demark.supplyLine.status})
                          </span>
                          {analysis.trendlines.demark.supplyLine.targetPrice && (
                            <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                              {t('突破测算目标', 'Breakout Target')} ≈ {currSym}{analysis.trendlines.demark.supplyLine.targetPrice}
                            </div>
                          )}
                        </div>
                      )}
                      {(analysis.trendlines.demark.demandLine || analysis.trendlines.demark.lowerChannel) && (() => {
                        const seg = (analysis.trendlines.demark.demandLine || analysis.trendlines.demark.lowerChannel)!;
                        return (
                          <div>
                            <span className="cockpit-status" style={{ fontSize: 11, color: 'var(--teal)', marginRight: 6 }}>
                              <span className="cockpit-dot cockpit-dot-teal" />
                              {analysis.trendlines.demark.demandLine ? t('TD 需求线', 'TD Demand Line') : t('下行下轨', 'Lower Channel')}
                            </span>
                            <strong className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {currSym}{seg.currentPrice}
                            </strong>
                            <span style={{ marginLeft: 5, fontSize: 11, color: seg.broken ? 'var(--crimson)' : 'var(--text-secondary)' }}>
                              ({seg.status})
                            </span>
                            <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                              {t('锚点', 'Anchors')} {seg.date1.slice(0, 10)} → {seg.date2.slice(0, 10)}
                            </div>
                          </div>
                        );
                      })()}
                      {!analysis.trendlines.demark.supplyLine && !analysis.trendlines.demark.demandLine && !analysis.trendlines.demark.lowerChannel && (
                        <div style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>{t('当前区间暂无满足斜率条件的 TD 线', 'No valid TD line in current window')}</div>
                      )}
                    </div>

                    {/* 流派 3：线性回归标准差通道 (±2σ) */}
                    <div className="cockpit-feed-col" style={{ padding: '12px 15px', background: 'var(--bg-elev)', fontSize: 12 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <span className="cockpit-status" style={{ color: 'var(--text)', fontSize: 12.5 }}>
                          <span className="cockpit-dot cockpit-dot-violet" />
                          {t('③ 线性回归标准差通道 (±2σ)', '③ Linear Regression Std-Dev Channel (±2σ)')}
                        </span>
                        <button
                          type="button"
                          className="ref-chip ref-chip-method"
                          style={{ fontSize: 10.5 }}
                          onClick={() => onOpenEntity({ kind: 'methodology', id: '065' })}
                        >
                          {t('卡片065', 'Card 065')}
                        </button>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 8, lineHeight: 1.45 }}>
                        {t('最小二乘法客观拟合趋势中轴与 ±2σ 平行上下轨，量化通道超买/超卖极值。', 'OLS-fitted trend axis and ±2σ parallel bands quantifying overbought/oversold extremes.')}
                      </div>
                      {analysis.trendlines.regressionChannel && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' }}>
                            <span>{t('上轨', 'Upper')} <strong style={{ color: upColor }}>{currSym}{analysis.trendlines.regressionChannel.endUpper}</strong></span>
                            <span>{t('中轴', 'Mid')} <strong>{currSym}{analysis.trendlines.regressionChannel.endMid}</strong></span>
                            <span>{t('下轨', 'Lower')} <strong style={{ color: downColor }}>{currSym}{analysis.trendlines.regressionChannel.endLower}</strong></span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, fontSize: 11, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                            <span>{t('趋势线性度', 'Linearity')} R² = <strong className="mono">{analysis.trendlines.regressionChannel.rSquared}</strong></span>
                            <span
                              style={{
                                fontWeight: 700,
                                color:
                                  analysis.trendlines.regressionChannel.posPct >= 90
                                    ? 'var(--crimson)'
                                    : analysis.trendlines.regressionChannel.posPct <= 10
                                    ? 'var(--teal)'
                                    : 'var(--navy)',
                              }}
                            >
                              {t('位置', 'Pos')} {analysis.trendlines.regressionChannel.posPct}% ({analysis.trendlines.regressionChannel.zoneLabel.split(' ')[0]})
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* 支撑压力位分级清单（平铺双栏发丝线清单，零左彩条与嵌套盒） */}
              <div className="cockpit-grid-2 cockpit-hairline-grid">
                {/* 左：上方压力 R1-R4 */}
                <div style={{ background: 'var(--bg-elev)' }}>
                  <div
                    style={{
                      padding: '10px 16px',
                      borderBottom: '1px solid var(--border)',
                      fontWeight: 700,
                      fontSize: 13,
                      color: upColor,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <TrendingUp size={14} /> {t('上方压力位梯队（由近及远）', 'Overhead Resistance Tiers (Nearest First)')}
                  </div>
                  {analysis.levels.resistances.length === 0 ? (
                    <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text-muted)' }}>
                      {t('当前已突破近 60 日全部历史套牢压制区（无近端压力）', 'Broken above all 60-day overhead supply zones (clear sky)')}
                    </div>
                  ) : (
                    <div>
                      {analysis.levels.resistances.map((lv, idx) => (
                        <div
                          key={lv.code}
                          style={{
                            padding: '9px 16px',
                            borderBottom: idx === analysis.levels.resistances.length - 1 ? 'none' : '1px solid var(--border)',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: 9 }}>
                              <span className="mono" style={{ fontWeight: 700, fontSize: 12, color: upColor, minWidth: 24 }}>
                                {lv.code}
                              </span>
                              <strong className="mono" style={{ fontSize: 14.5, fontVariantNumeric: 'tabular-nums' }}>
                                {currSym}{lv.price.toFixed(2)}
                              </strong>
                              <span className="mono" style={{ fontSize: 12, color: upColor, fontVariantNumeric: 'tabular-nums' }}>
                                +{lv.distPct}%
                              </span>
                            </div>
                            <span
                              className={`cockpit-status ${
                                lv.strength === '强共振'
                                  ? 'cockpit-status-crimson'
                                  : lv.strength === '中级'
                                  ? 'cockpit-status-amber'
                                  : 'cockpit-status-muted'
                              }`}
                              style={{ fontSize: 11.5 }}
                            >
                              <span
                                className={`cockpit-dot ${
                                  lv.strength === '强共振'
                                    ? 'cockpit-dot-crimson'
                                    : lv.strength === '中级'
                                    ? 'cockpit-dot-amber'
                                    : 'cockpit-dot-muted'
                                }`}
                              />
                              {lv.strength === '强共振' ? t('强共振', 'Strong Confluence') : lv.strength === '中级' ? t('中级', 'Medium') : lv.strength}
                              {lv.resonanceCount >= 2 ? t(` (${lv.resonanceCount}派)`, ` (${lv.resonanceCount} schools)`) : ''}
                            </span>
                          </div>
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--text-secondary)',
                              marginTop: 4,
                              display: 'flex',
                              justifyContent: 'space-between',
                              gap: 6,
                              flexWrap: 'wrap',
                              alignItems: 'center',
                            }}
                          >
                            <span>{lv.labels.join(' + ')}</span>
                            <span style={{ display: 'inline-flex', gap: 4 }}>
                              {lv.cardIds.map((cid) => (
                                <button
                                  key={cid}
                                  type="button"
                                  className="ref-chip ref-chip-method"
                                  style={{ fontSize: 10.5 }}
                                  onClick={() => onOpenEntity({ kind: 'methodology', id: cid })}
                                >
                                  {t(`卡${cid}`, `C${cid}`)}
                                </button>
                              ))}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 右：下方支撑 S1-S4 */}
                <div style={{ background: 'var(--bg-elev)' }}>
                  <div
                    style={{
                      padding: '10px 16px',
                      borderBottom: '1px solid var(--border)',
                      fontWeight: 700,
                      fontSize: 13,
                      color: downColor,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <TrendingDown size={14} /> {t('下方支撑与防守梯队（由近及远）', 'Support & Defense Tiers (Nearest First)')}
                  </div>
                  {analysis.levels.supports.length === 0 ? (
                    <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text-muted)' }}>
                      {t('当前处于近 60 日低位区，下方缺少历史筹码支撑', 'Near 60-day lows; limited historical chip support below')}
                    </div>
                  ) : (
                    <div>
                      {analysis.levels.supports.map((lv, idx) => (
                        <div
                          key={lv.code}
                          style={{
                            padding: '9px 16px',
                            borderBottom: idx === analysis.levels.supports.length - 1 ? 'none' : '1px solid var(--border)',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: 9 }}>
                              <span className="mono" style={{ fontWeight: 700, fontSize: 12, color: downColor, minWidth: 24 }}>
                                {lv.code}
                              </span>
                              <strong className="mono" style={{ fontSize: 14.5, fontVariantNumeric: 'tabular-nums' }}>
                                {currSym}{lv.price.toFixed(2)}
                              </strong>
                              <span className="mono" style={{ fontSize: 12, color: downColor, fontVariantNumeric: 'tabular-nums' }}>
                                {lv.distPct}%
                              </span>
                            </div>
                            <span
                              className={`cockpit-status ${
                                lv.strength === '强共振'
                                  ? 'cockpit-status-emerald'
                                  : lv.strength === '中级'
                                  ? 'cockpit-status-muted'
                                  : 'cockpit-status-muted'
                              }`}
                              style={{
                                fontSize: 11.5,
                                color: lv.strength === '中级' ? 'var(--teal)' : undefined,
                              }}
                            >
                              <span
                                className={`cockpit-dot ${
                                  lv.strength === '强共振'
                                    ? 'cockpit-dot-emerald'
                                    : lv.strength === '中级'
                                    ? 'cockpit-dot-teal'
                                    : 'cockpit-dot-muted'
                                }`}
                              />
                              {lv.strength === '强共振' ? t('强共振', 'Strong Confluence') : lv.strength === '中级' ? t('中级', 'Medium') : lv.strength}
                              {lv.resonanceCount >= 2 ? t(` (${lv.resonanceCount}派)`, ` (${lv.resonanceCount} schools)`) : ''}
                            </span>
                          </div>
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--text-secondary)',
                              marginTop: 4,
                              display: 'flex',
                              justifyContent: 'space-between',
                              gap: 6,
                              flexWrap: 'wrap',
                              alignItems: 'center',
                            }}
                          >
                            <span>{lv.labels.join(' + ')}</span>
                            <span style={{ display: 'inline-flex', gap: 4 }}>
                              {lv.cardIds.map((cid) => (
                                <button
                                  key={cid}
                                  type="button"
                                  className="ref-chip ref-chip-method"
                                  style={{ fontSize: 10.5 }}
                                  onClick={() => onOpenEntity({ kind: 'methodology', id: cid })}
                                >
                                  {t(`卡${cid}`, `C${cid}`)}
                                </button>
                              ))}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </section>
      </div>

      {/* ===================================================================== */}
      {/* 视图二：预警规则管理（从方法论卡片提取 + 手动自定义录入 + 现行规则总表） */}
      {/* ===================================================================== */}
      {isReplaying && subView === 'rules' && (
        <div className="scroll-page">
          <ReplayMuteNotice moduleName={t('预警指标库（规则管理）', 'Alert Rule Engine')} />
        </div>
      )}
      <div className="scroll-page" style={{ display: !isReplaying && subView === 'rules' ? 'flex' : 'none', flexDirection: 'column', gap: 16, minWidth: 0 }}>
        {/* 双栏构建台：左侧卡片提取 | 右侧自定义录入 */}
        <section className="cockpit-split-2">
          {/* 左栏：从《方法论卡片库》一键提取预警规则 */}
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <BookOpen size={14} color="var(--navy)" />
                  {t('从《方法论卡片库》提取预警指标', 'Extract Alert Rules from Methodology Cards')}
                </h2>
              </div>
              <AiProviderPicker
                value={selectedProvider}
                config={aiConfig}
                onChange={setSelectedProvider}
                onOpenSettings={onOpenAiSettings}
              />
            </div>

            <div className="cockpit-pane-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ position: 'relative', flex: 1, minWidth: 180 }}>
                  <Search size={13} color="var(--text-muted)" style={{ position: 'absolute', left: 9, top: 10 }} />
                  <input
                    className="input"
                    style={{ paddingLeft: 28, fontSize: 12.5 }}
                    placeholder={t('搜卡号或关键词（如 054 / 055 / 061 / 178 / 196 / 顶背离）', 'Search card ID or keyword (e.g. 054 / 061 / divergence)...')}
                    value={cardSearch}
                    onChange={(e) => setCardSearch(e.target.value)}
                  />
                </div>
                <label style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', color: 'var(--text-secondary)' }}>
                  <input type="checkbox" checked={onlyTechCards} onChange={(e) => setOnlyTechCards(e.target.checked)} />
                  {t('仅看技术/情绪/见顶卡', 'Tech / Sentiment / Peak only')} ({filteredMethodCards.length})
                </label>
              </div>

              <div
                style={{
                  maxHeight: 220,
                  overflowY: 'auto',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-xs)',
                }}
              >
                {filteredMethodCards.slice(0, 60).map((c, idx, arr) => {
                  const checked = selectedCardIds.includes(c.id);
                  return (
                    <label
                      key={c.id}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        padding: '7px 10px',
                        borderBottom: idx === arr.length - 1 ? 'none' : '1px solid var(--border)',
                        background: checked ? 'var(--navy-soft)' : 'transparent',
                        cursor: 'pointer',
                        fontSize: 12,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedCardIds((prev) =>
                            prev.includes(c.id) ? prev.filter((x) => x !== c.id) : [...prev, c.id]
                          )
                        }
                        style={{ marginTop: 3 }}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', gap: 7, alignItems: 'baseline' }}>
                          <span className="mono" style={{ fontSize: 11, fontWeight: 700, color: 'var(--navy)', fontVariantNumeric: 'tabular-nums' }}>
                            {c.id}
                          </span>
                          <strong style={{ fontSize: 12, color: 'var(--text)' }}>{c.title}</strong>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 1 }}>
                          {c.coreThesis}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={extractingCards || selectedCardIds.length === 0}
                  onClick={() => handleExtractFromCards(false)}
                >
                  {extractingCards ? <Loader2 size={13} className="spin" /> : <Flame size={13} />}
                  {t(`规则引擎秒提（已选 ${selectedCardIds.length} 张）`, `Instant Rule Engine (${selectedCardIds.length} selected)`)}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={extractingCards || selectedCardIds.length === 0}
                  onClick={() => handleExtractFromCards(true)}
                >
                  {extractingCards ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                  {t('AI 深度提炼规则', 'AI Deep Extract')}
                </button>
                {selectedCardIds.length > 0 && (
                  <button type="button" className="cockpit-util-btn" onClick={() => setSelectedCardIds([])}>
                    {t('清空勾选', 'Clear Selection')}
                  </button>
                )}
              </div>

              {/* 提炼出的候选规则确认区（发丝线列表，无绿色嵌套盒） */}
              {extractedCandidates.length > 0 && (
                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
                    <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 12.5 }}>
                      <span className="cockpit-dot cockpit-dot-emerald" />
                      {t(`已提取 ${extractedCandidates.length} 条候选预警规则`, `Extracted ${extractedCandidates.length} candidate rules`)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={savingRules}
                      onClick={() => handleAcceptExtracted(extractedCandidates)}
                    >
                      <Plus size={12} /> {t('全部加入实时雷达', 'Add All to Radar')}
                    </button>
                  </div>
                  <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-xs)' }}>
                    {extractedCandidates.map((cand, idx) => (
                      <div
                        key={cand.id}
                        style={{
                          padding: '8px 10px',
                          borderBottom: idx === extractedCandidates.length - 1 ? 'none' : '1px solid var(--border)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                          fontSize: 12,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <strong>{cand.name}</strong>{' '}
                          <span className="mono" style={{ color: 'var(--navy)', fontVariantNumeric: 'tabular-nums' }}>
                            [{metricLabel(cand.metric)} {cand.operator} {cand.threshold}]
                          </span>
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{cand.actionAdvice}</div>
                        </div>
                        <button type="button" className="btn btn-sm" disabled={savingRules} onClick={() => handleAcceptExtracted([cand])}>
                          <Plus size={11} /> {t('加入', 'Add')}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 右栏：手动自定义录入预警指标 */}
          <div className="cockpit-pane">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <Plus size={14} color="var(--teal)" />
                  {t('手动录入自定义预警指标', 'Add Custom Alert Rule')}
                </h2>
              </div>
            </div>

            <div className="cockpit-pane-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="grid-2" style={{ gap: 9 }}>
                <div className="field-group" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('监控范围', 'Scope')}</label>
                  <select
                    className="select"
                    value={newRule.scope}
                    onChange={(e) => {
                      const nextScope = e.target.value as 'market_sentiment' | 'stock_peak';
                      const firstM = metricCatalog.find((m) => m.scope === nextScope)?.key || '';
                      setNewRule((p) => ({ ...p, scope: nextScope, metric: firstM }));
                    }}
                  >
                    <option value="stock_peak">{t('个股阶段性股价高点 / 破位', 'Stock Peak / Breakdown')}</option>
                    <option value="market_sentiment">{t('全市场阶段性情绪高点 / 冰点', 'Market Sentiment Climax / Freeze')}</option>
                  </select>
                </div>

                <div className="field-group" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('信号分级（持仓防守 vs 禁追新仓）', 'Signal Role (Defense vs No-Chase)')}</label>
                  <select
                    className="select"
                    value={newRule.signalRole}
                    onChange={(e) => {
                      const role = e.target.value as TechnicalSignalRole;
                      const sev = role === 'exit_defense' ? 'high' : role === 'overheat_no_chase' ? 'medium' : 'info';
                      setNewRule((p) => ({ ...p, signalRole: role, severity: sev }));
                    }}
                  >
                    <option value="exit_defense">{t('破位/背驰防守（红警 · 持仓减仓防守）', 'Breakdown Defense (High · Trim/Defend)')}</option>
                    <option value="overheat_no_chase">{t('加速过热·禁追新仓（琥珀 · 持仓顺势守）', 'Overheated · No Chase (Medium · Hold Trend)')}</option>
                    <option value="opportunity">{t('观察提示（青色 · 机会/右侧观察）', 'Watch Signal (Info · Opportunity)')}</option>
                  </select>
                </div>
              </div>

              <div className="field-group" style={{ marginBottom: 0 }}>
                <label className="field-label">{t('预警指标名称（留空自动生成）', 'Rule Name (auto-generated if blank)')}</label>
                <input
                  className="input"
                  placeholder={t('例：算力大票短线 MA5 乖离 >= 10% 止盈警报', 'e.g. MA5 bias >= 10% take-profit alert')}
                  value={newRule.name}
                  onChange={(e) => setNewRule((p) => ({ ...p, name: e.target.value }))}
                />
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'end' }}>
                <div className="field-group" style={{ marginBottom: 0, flex: '2 1 180px', minWidth: 0 }}>
                  <label className="field-label">{t('量化指标', 'Metric')}</label>
                  <select
                    className="select"
                    value={newRule.metric}
                    onChange={(e) => setNewRule((p) => ({ ...p, metric: e.target.value }))}
                  >
                    {scopeMetrics.map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field-group" style={{ marginBottom: 0, flex: '0 1 84px', minWidth: 72 }}>
                  <label className="field-label">{t('条件', 'Op')}</label>
                  <select
                    className="select mono"
                    value={newRule.operator}
                    onChange={(e) => setNewRule((p) => ({ ...p, operator: e.target.value as any }))}
                  >
                    <option value=">=">&gt;=</option>
                    <option value="<=">&lt;=</option>
                    <option value=">">&gt;</option>
                    <option value="<">&lt;</option>
                    <option value="==">==</option>
                  </select>
                </div>
                <div className="field-group" style={{ marginBottom: 0, flex: '1 1 96px', minWidth: 84 }}>
                  <label className="field-label">{t('阈值', 'Threshold')}</label>
                  <input
                    className="input mono"
                    type="number"
                    step="any"
                    value={newRule.threshold}
                    onChange={(e) => setNewRule((p) => ({ ...p, threshold: e.target.value }))}
                  />
                </div>
              </div>

              <div className="grid-2" style={{ gap: 8 }}>
                <div className="field-group" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('关联方法论卡号（可选，3位）', 'Linked Card ID (optional, 3 digits)')}</label>
                  <input
                    className="input mono"
                    placeholder={t('如：054 / 067 / 178', 'e.g. 054 / 067 / 178')}
                    value={newRule.sourceCardId}
                    onChange={(e) => setNewRule((p) => ({ ...p, sourceCardId: e.target.value }))}
                  />
                </div>
                <div className="field-group" style={{ marginBottom: 0 }}>
                  <label className="field-label">{t('触发后操作纪律', 'Action Discipline')}</label>
                  <input
                    className="input"
                    placeholder={t('例：减仓50%，不追高，等回踩5日线', 'e.g. Trim 50%, no chasing, wait for MA5 pullback')}
                    value={newRule.actionAdvice}
                    onChange={(e) => setNewRule((p) => ({ ...p, actionAdvice: e.target.value }))}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 4 }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={savingRules} onClick={handleAddCustomRule}>
                  <Plus size={13} /> {t('保存并立即投入实时预警', 'Save & Activate Alert')}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* P0-2：交易所重点监管 / 严重异动名单红线管理（卡片174） */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">
                <ShieldAlert size={14} color="var(--crimson)" />
                {t('交易所重点监管 / 严重异动红线名单', 'Exchange Regulatory / Severe Anomaly Red-Line List')}
              </h2>
              <span className="cockpit-sheet-meta">{t('命中后在 AI 研判对账门禁与盘前预检中强制发出禁追红警', 'Triggers mandatory no-chase warnings in AI thesis checks & pre-open checks')}</span>
            </div>
            <button
              type="button"
              className="ref-chip ref-chip-method"
              onClick={() => onOpenEntity({ kind: 'methodology', id: '174' })}
            >
              {t('查看卡片174', 'Card 174')}
            </button>
          </div>

          <div
            style={{
              padding: '10px 16px',
              borderBottom: regItems.length > 0 ? '1px solid var(--border)' : 'none',
              display: 'flex',
              flexWrap: 'wrap',
              gap: 8,
              alignItems: 'center',
            }}
          >
            <input className="input mono" style={{ flex: '0 1 140px', minWidth: 110 }} placeholder={t('代码如 300XXX', 'Code e.g. 300XXX')} value={newRegCode} onChange={(e) => setNewRegCode(e.target.value)} />
            <input className="input" style={{ flex: '0 1 160px', minWidth: 120 }} placeholder={t('标的简称', 'Stock name')} value={newRegName} onChange={(e) => setNewRegName(e.target.value)} />
            <input className="input" style={{ flex: '1 1 220px', minWidth: 160 }} placeholder={t('异动/重点监控原因', 'Regulatory / anomaly reason')} value={newRegReason} onChange={(e) => setNewRegReason(e.target.value)} />
            <button type="button" className="btn btn-primary btn-sm" style={{ flexShrink: 0 }} disabled={savingReg} onClick={handleAddRegulatoryItem}>
              <Plus size={13} /> {t('加入监管红线', 'Add Red-Line Stock')}
            </button>
          </div>

          {regItems.length > 0 && (
            <div>
              {regItems.map((item, idx) => (
                <div
                  key={item.id}
                  style={{
                    padding: '8px 16px',
                    borderBottom: idx === regItems.length - 1 ? 'none' : '1px solid var(--border)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 10,
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
                    <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11.5 }}>
                      <span className="cockpit-dot cockpit-dot-crimson" />
                      {t('禁追红线', 'No-Chase Red Line')}
                    </span>
                    <strong className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>{item.code}</strong>
                    <strong>{item.name}</strong>
                    <span style={{ color: 'var(--text-secondary)' }}>— {item.reason}</span>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                      {item.startDate}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="cockpit-util-btn"
                    onClick={() => handleRemoveRegulatoryItem(item.id)}
                    title={t('移出监管名单', 'Remove from regulatory list')}
                  >
                    <Trash2 size={13} color="var(--crimson)" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 现行全部预警规则清单（标准终端数据表） */}
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">{t('现行实时预警规则总表', 'Active Live Alert Rules')}</h2>
              <span className="cockpit-sheet-meta mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {t(`共 ${rules.length} 条 · 修改阈值后点击保存即可生效`, `${rules.length} rules · Click Save after adjusting thresholds`)}
              </span>
            </div>
            <div className="cockpit-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={savingRules}
                onClick={() => persistRulesAndRescan(rules, t('已保存全部阈值修改并重新扫描', 'Saved threshold changes & rescanned'))}
              >
                {t('保存阈值修改', 'Save Thresholds')}
              </button>
              <button type="button" className="cockpit-util-btn" disabled={savingRules} onClick={handleResetDefaultRules}>
                <RotateCcw size={13} /> {t('恢复默认规则', 'Reset Defaults')}
              </button>
            </div>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="cockpit-table">
              <thead>
                <tr>
                  <th style={{ textAlign: 'center', width: 52 }}>{t('启用', 'On')}</th>
                  <th>{t('范围 / 级别', 'Scope / Role')}</th>
                  <th>{t('规则名称与操作纪律', 'Rule & Action Discipline')}</th>
                  <th>{t('指标条件与阈值', 'Condition & Threshold')}</th>
                  <th>{t('来源方法论卡', 'Source Card')}</th>
                  <th className="num-col">{t('操作', 'Action')}</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.id} style={{ opacity: r.enabled ? 1 : 0.52 }}>
                    <td style={{ textAlign: 'center' }}>
                      <input type="checkbox" checked={r.enabled} onChange={() => handleToggleRule(r.id)} />
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' }}>
                        <span
                          className="mono"
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            color: r.scope === 'market_sentiment' ? 'var(--violet)' : 'var(--navy)',
                          }}
                        >
                          {r.scope === 'market_sentiment' ? t('市场情绪', 'Market') : t('个股高点', 'Stock')}
                        </span>
                        {severityStatus(r.severity, r.signalRole, t)}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 700, color: 'var(--text)' }}>{r.name}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>{r.actionAdvice}</div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{metricLabel(r.metric)}</span>
                        <span className="mono" style={{ fontWeight: 700 }}>{r.operator}</span>
                        <input
                          className="input mono"
                          type="number"
                          step="any"
                          style={{ width: 72, padding: '3px 6px', fontSize: 12 }}
                          value={r.threshold}
                          onChange={(e) => handleThresholdChange(r.id, e.target.value)}
                        />
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {r.sourceCardId ? (
                        <button
                          type="button"
                          className="ref-chip ref-chip-method"
                          onClick={() => onOpenEntity({ kind: 'methodology', id: r.sourceCardId })}
                        >
                          {t(`卡片${r.sourceCardId}`, `Card ${r.sourceCardId}`)}
                        </button>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>{t('自定义', 'Custom')}</span>
                      )}
                    </td>
                    <td className="num-col">
                      <button type="button" className="cockpit-util-btn" onClick={() => handleDeleteRule(r.id)} title={t('删除该规则', 'Delete rule')}>
                        <Trash2 size={13} color="var(--text-muted)" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* ===================================================================== */}
      {/* 视图三：白盒「信号 × 周期二维矩阵」（方法论 + 6流派技术 + 策略规则）   */}
      {/* ===================================================================== */}
      {subView === 'matrix' && (
        <div className="scroll-page" style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">{t('白盒信号 × 周期二维矩阵', 'White-Box Signal × Timeframe Matrix')}</h2>
                <span className="cockpit-sheet-meta">
                  {t('语义化信号直连方法论卡片（悬停格子看触发机理与失效锚点）', 'Hover row for logic & invalidation; click M:NNN to trace card')}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={matrixSelections.length === 0}
                  onClick={() => {
                    setSubView('replay');
                  }}
                >
                  <RotateCcw size={12} /> {t('带入历史回放', 'Send to Replay')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={isReplaying || scanningMatrix || matrixSelections.length === 0}
                  title={
                    isReplaying
                      ? t(`历史回溯态（${asOfDate}）下实时扫描已静默，请使用「带入历史回放」`, 'Muted in replay')
                      : t('按当前二维矩阵执行扫描', 'Run signal matrix scan')
                  }
                  onClick={() => void handleScanSignalMatrixNow()}
                >
                  {scanningMatrix ? <Loader2 size={12} className="spin" /> : <Radar size={12} />}
                  {t('立即扫描', 'Scan Now')}
                </button>
              </div>
            </div>

            {/* Matrix Parameter Bar */}
            <div className="signal-matrix-controls">
              <div className="cockpit-action-group" role="group" aria-label={t('K线模式', 'Bar mode')}>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={matrixBarMode === 'close' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                  onClick={() => setMatrixBarMode('close')}
                >
                  {t('收盘K', 'Close Bar')}
                </button>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={matrixBarMode === 'realtime' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                  onClick={() => setMatrixBarMode('realtime')}
                >
                  {t('实时K', 'Realtime Bar')}
                </button>
              </div>

              <div className="cockpit-action-group" role="group" aria-label={t('组合逻辑', 'Combine logic')}>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={matrixCombineMode === 'AND' ? { background: 'var(--teal-soft)', color: 'var(--teal)' } : undefined}
                  onClick={() => setMatrixCombineMode('AND')}
                >
                  {t('全部满足 (并)', 'ALL (AND)')}
                </button>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={matrixCombineMode === 'OR' ? { background: 'var(--teal-soft)', color: 'var(--teal)' } : undefined}
                  onClick={() => setMatrixCombineMode('OR')}
                >
                  {t('任一满足 (或)', 'ANY (OR)')}
                </button>
              </div>

              <div className="cockpit-action-group" role="group" aria-label={t('扫描股池', 'Pool scope')}>
                {(
                  [
                    { id: 'watchlist_and_hunter', label: t('自选 + 猎手活跃池', 'Watchlist + Hunter') },
                    { id: 'watchlist', label: t('仅自选', 'Watchlist') },
                    { id: 'hunter_active', label: t('仅猎手活跃池', 'Hunter Pool') },
                    { id: 'custom', label: t('自定义股票池', 'Custom') },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="cockpit-seg-btn"
                    style={matrixPoolScope === p.id ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                    onClick={() => setMatrixPoolScope(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              {hasIntradaySelection && (
                <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {t('分钟周期仅扫自选 + 猎手活跃池 ≤ 120 只', '15m/60m scans capped at ≤120 stocks (watchlist + hunter)')}
                </span>
              )}

              {matrixPoolScope === 'custom' && (
                <input
                  type="text"
                  className="input mono"
                  style={{ width: 240, fontSize: 11.5, padding: '3px 8px' }}
                  placeholder={t('输入代码如 1.600519, 0.300308, 105.NVDA', 'Tickers e.g. 1.600519, 0.300308, 105.NVDA')}
                  value={matrixCustomSecids}
                  onChange={(e) => setMatrixCustomSecids(e.target.value)}
                />
              )}
            </div>

            {/* Category & Search Filter + Save Monitor Task */}
            <div className="signal-matrix-subbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {(
                  [
                    { id: 'all', label: t('全部信号', 'All') },
                    { id: 'methodology', label: t('方法论', 'Methodology') },
                    { id: 'technical', label: t('6流派技术', '6-School Tech') },
                    { id: 'strategy', label: t('策略规则', 'Strategy') },
                  ] as const
                ).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`st-mini-tab ${matrixCategory === c.id ? 'active' : ''}`}
                    onClick={() => setMatrixCategory(c.id)}
                  >
                    {c.label}
                  </button>
                ))}
                <input
                  type="text"
                  className="input"
                  style={{ width: 170, fontSize: 11.5, padding: '3px 8px' }}
                  placeholder={t('过滤信号 / 流派 / M:卡号', 'Filter signal or card...')}
                  value={matrixQuery}
                  onChange={(e) => setMatrixQuery(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <input
                  type="text"
                  className="input"
                  style={{ width: 150, fontSize: 11.5, padding: '3px 8px' }}
                  placeholder={t('监控任务名称（可选）', 'Monitor task name')}
                  value={matrixTaskName}
                  onChange={(e) => setMatrixTaskName(e.target.value)}
                  disabled={isReplaying}
                />
                <select
                  className="input"
                  style={{ width: 96, fontSize: 11.5, padding: '3px 6px' }}
                  value={matrixSchedule}
                  onChange={(e) => setMatrixSchedule(e.target.value as 'realtime' | 'post_close')}
                  disabled={isReplaying}
                >
                  <option value="realtime">{t('盘中轮询', 'Realtime')}</option>
                  <option value="post_close">{t('盘后归档', 'Post-Close')}</option>
                </select>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  disabled={isReplaying || savingSignalTask || matrixSelections.length === 0}
                  title={isReplaying ? t('历史回溯态下禁止开启自动监控', 'Blocked in replay') : undefined}
                  onClick={() => void handleSaveSignalMonitorTask()}
                >
                  {savingSignalTask ? <Loader2 size={11} className="spin" /> : null}
                  {t('保存并开启自动监控', 'Save & Enable Monitor')}
                </button>
              </div>
            </div>

            {/* Clean Light-Tinted 2D Matrix Table */}
            <div className="table-scroll-wrap">
              {loadingCatalog && signalCatalog.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  <Loader2 size={14} className="spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  {t('正在加载白盒信号目录...', 'Loading white-box signal catalog...')}
                </div>
              ) : filteredSignalCatalog.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                  {t('暂无匹配的白盒信号条目', 'No matching signals')}
                </div>
              ) : (
                <table className="cockpit-table signal-matrix-table">
                  <thead>
                    <tr>
                      <th style={{ minWidth: 260 }}>{t('信号名称 · 流派归属 · 方法论卡', 'Signal · School · Methodology')}</th>
                      {(['15m', '60m', 'day', 'week'] as const).map((tf) => (
                        <th key={tf} className="num-col" style={{ textAlign: 'center', width: 78 }}>
                          {tf === 'day' ? t('日K', '1D') : tf === 'week' ? t('周K', '1W') : tf}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSignalCatalog.map((sig) => (
                      <tr key={sig.signalId}>
                        <td title={sanitizeDisplayTextV4(sig.logicHint)}>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong style={{ color: 'var(--text)', fontSize: 12.5 }}>{sig.label}</strong>
                              {sig.school && (
                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{sig.school}</span>
                              )}
                              {(sig.methodCardIds || []).map((rawId) => {
                                const cid = String(rawId || '').replace(/^M:/i, '').trim();
                                if (!cid) return null;
                                return (
                                  <button
                                    key={rawId}
                                    type="button"
                                    className="ref-chip ref-chip-method"
                                    style={{ fontSize: 10.5, padding: '0 5px' }}
                                    onClick={() => onOpenEntity({ kind: 'methodology', id: cid })}
                                  >
                                    M:{cid}
                                  </button>
                                );
                              })}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.4 }}>
                              {sanitizeDisplayTextV4(sig.logicHint)}
                            </div>
                          </div>
                        </td>
                        {(['15m', '60m', 'day', 'week'] as const).map((tf) => {
                          const supported = (sig.supportedTimeframes || []).includes(tf);
                          const checked = matrixSelectedKeySet.has(`${sig.signalId}::${tf}`);
                          return (
                            <td
                              key={tf}
                              className={`signal-matrix-cell ${checked ? 'is-checked' : ''} ${!supported ? 'is-disabled' : ''}`}
                              style={{ textAlign: 'center' }}
                              title={
                                supported
                                  ? `${sig.label} (${tf}) · ${sanitizeDisplayTextV4(sig.logicHint)}`
                                  : t('该信号暂不支持此周期', 'Unsupported timeframe')
                              }
                            >
                              <input
                                type="checkbox"
                                disabled={!supported}
                                checked={checked}
                                onChange={() => handleToggleMatrixCell(sig.signalId, tf)}
                                aria-label={`${sig.label} ${tf}`}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          {/* Saved Monitor Tasks Strip */}
          {signalTasks.length > 0 && (
            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <h2 className="cockpit-sheet-title">{t('已保存的自动信号监控任务', 'Saved Auto Monitor Tasks')}</h2>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {t(`${signalTasks.length} 个`, `${signalTasks.length}`)}
                </span>
              </div>
              <div style={{ padding: '8px 14px', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {signalTasks.map((task) => (
                  <div
                    key={task.id}
                    style={{
                      padding: '5px 10px',
                      borderRadius: 'var(--radius-xs)',
                      border: '1px solid var(--border)',
                      background: 'var(--bg-soft)',
                      fontSize: 11.5,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <strong>{task.name}</strong>
                    <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                      {task.schedule === 'post_close' ? t('盘后', 'Post-Close') : t('盘中', 'Intraday')} · {t(`${task.selections?.length || 0}项`, `${task.selections?.length || 0} rules`)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Immediate Scan Hits */}
          {matrixScanHits !== null && !isReplaying && (
            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <h2 className="cockpit-sheet-title">
                  {t('矩阵实时扫描命中结果', 'Matrix Scan Hits')}
                </h2>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  {t(`扫描 ${matrixScannedCount} 只 · 命中 ${matrixScanHits.length} 条`, `Scanned ${matrixScannedCount} · Hits ${matrixScanHits.length}`)}
                </span>
              </div>
              <div className="table-scroll-wrap">
                {matrixScanHits.length === 0 ? (
                  <div style={{ padding: 20, textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                    {t('本次矩阵条件暂无即时命中标的', 'No hits in this scan')}
                  </div>
                ) : (
                  <table className="cockpit-table">
                    <thead>
                      <tr>
                        <th>{t('标的', 'Stock')}</th>
                        <th>{t('触发信号', 'Signal')}</th>
                        <th>{t('周期', 'TF')}</th>
                        <th className="num-col">{t('触发价', 'Price')}</th>
                        <th className="num-col">{t('涨跌幅', 'Chg%')}</th>
                        <th>{t('时间', 'Time')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {matrixScanHits.map((hit) => (
                        <tr
                          key={hit.id}
                          className="clickable"
                          onClick={() => onOpenFullscreenStock?.(hit.secid)}
                        >
                          <td>
                            <StockHoverTrigger
                              secid={hit.secid}
                              code={hit.code}
                              name={hit.name}
                              market={hit.market}
                              price={hit.triggerPrice}
                              changePct={hit.triggerPct}
                            >
                              <strong>{hit.name}</strong>{' '}
                              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                {hit.code}
                              </span>
                            </StockHoverTrigger>
                          </td>
                          <td>
                            <span>{hit.signalLabel}</span>{' '}
                            {(hit.methodCardIds || []).map((cid) => {
                              const clean = String(cid || '').replace(/^M:/i, '').trim();
                              if (!clean) return null;
                              return (
                                <button
                                  key={cid}
                                  type="button"
                                  className="ref-chip ref-chip-method"
                                  style={{ fontSize: 10, padding: '0 4px', marginLeft: 4 }}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenEntity({ kind: 'methodology', id: clean });
                                  }}
                                >
                                  M:{clean}
                                </button>
                              );
                            })}
                          </td>
                          <td className="mono" style={{ fontSize: 11 }}>
                            {hit.timeframe} · {hit.barMode === 'realtime' ? t('实时', 'Live') : t('收盘', 'Close')}
                          </td>
                          <td className="mono num-col">
                            {hit.triggerPrice != null ? hit.triggerPrice.toFixed(2) : '—'}
                          </td>
                          <td className="mono num-col">{formatQuotePctCell(hit.triggerPct)}</td>
                          <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {(hit.barTime || hit.triggeredAt || '').slice(5, 16).replace('T', ' ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* 视图四：历史预警回放（与二维矩阵共享规则，直接核验次日/次5日表现）     */}
      {/* ===================================================================== */}
      {subView === 'replay' && (
        <div className="scroll-page" style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">{t('同页历史预警回放', 'Historical Signal Replay')}</h2>
                <span className="cockpit-sheet-meta">
                  {t(
                    '复用二维矩阵规则在历史 K 线逐根回放，核验触发当日最高与次日/次5日表现',
                    'Replays matrix rules over historical bars and evaluates T+1/T+5 returns'
                  )}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  onClick={() => setSubView('matrix')}
                >
                  {t('编辑二维矩阵', 'Edit Matrix')} ({matrixSelections.length})
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={runningSignalReplay || matrixSelections.length === 0}
                  onClick={() => void handleRunSignalReplay()}
                >
                  {runningSignalReplay ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                  {runningSignalReplay ? t('回放计算中...', 'Replaying...') : t('开始历史预警回放', 'Run Signal Replay')}
                </button>
              </div>
            </div>

            <div className="signal-matrix-controls">
              <label className="hunter-inline-field">
                <span>{t('开始日期', 'Start')}</span>
                <input
                  type="date"
                  className="input mono"
                  style={{ fontSize: 12, padding: '3px 7px' }}
                  value={replayStartDate}
                  max={isReplaying && asOfDate && asOfDate < replayEndDate ? asOfDate : replayEndDate}
                  onChange={(e) => {
                    const val = e.target.value;
                    const maxStart = isReplaying && asOfDate && asOfDate < replayEndDate ? asOfDate : replayEndDate;
                    setReplayStartDate(val && maxStart && val > maxStart ? maxStart : val);
                  }}
                />
              </label>
              <label className="hunter-inline-field">
                <span>{t('结束日期', 'End')}</span>
                <input
                  type="date"
                  className="input mono"
                  style={{ fontSize: 12, padding: '3px 7px' }}
                  value={replayEndDate}
                  max={isReplaying && asOfDate ? asOfDate : undefined}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const clamped = isReplaying && asOfDate && raw > asOfDate ? asOfDate : raw;
                    setReplayEndDate(clamped);
                    if (clamped && replayStartDate > clamped) {
                      setReplayStartDate(clamped);
                    }
                  }}
                />
              </label>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {t('模式:', 'Mode:')} {matrixBarMode === 'realtime' ? t('实时K', 'Live Bar') : t('收盘K', 'Close Bar')} · {t('逻辑:', 'Logic:')}{' '}
                {matrixCombineMode === 'AND' ? t('并(AND)', 'AND') : t('或(OR)', 'OR')} · {t('股池:', 'Pool:')}{' '}
                {matrixPoolScope === 'watchlist_and_hunter'
                  ? t('自选 + 猎手活跃池', 'Watchlist + Hunter')
                  : matrixPoolScope === 'hunter_active'
                  ? t('仅猎手活跃池', 'Hunter Pool')
                  : matrixPoolScope === 'custom'
                  ? t(`自定义(${parsedCustomSecids.length})`, `Custom (${parsedCustomSecids.length})`)
                  : t('仅自选', 'Watchlist')}
              </span>
              {isReplaying && asOfDate && (
                <span className="cockpit-status cockpit-status-amber mono" style={{ fontSize: 11 }}>
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {t(`截止锁定 ≤ ${asOfDate}`, `Cutoff ≤ ${asOfDate}`)}
                </span>
              )}
            </div>

            {signalReplayResult?.summary && (
              <div
                className="mono"
                style={{
                  padding: '8px 16px',
                  borderBottom: '1px solid var(--border)',
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '6px 16px',
                  fontSize: 12,
                }}
              >
                <span>
                  {t('扫描标的', 'Scanned')} <strong>{signalReplayResult.scannedCount}</strong> {t('只', '')}
                  {signalReplayResult.cappedPool ? t(' (分钟周期已限池 ≤120)', ' (Intraday capped ≤120)') : ''}
                </span>
                <span>
                  {t('命中触发', 'Hits')} <strong style={{ color: 'var(--navy)' }}>{signalReplayResult.summary.totalHits}</strong> {t('次', '')}
                </span>
                <span>
                  {t('次日胜率', 'T+1 Win%')} {formatQuotePctCell(signalReplayResult.summary.win1dPct, t('样本不足', 'Insufficient sample'))}
                </span>
                <span>
                  {t('次5日胜率', 'T+5 Win%')} {formatQuotePctCell(signalReplayResult.summary.win5dPct, t('样本不足', 'Insufficient sample'))}
                </span>
              </div>
            )}

            <div style={{ padding: '8px 12px 12px' }}>
              <CustomizableQuoteTable<SignalReplayHitRow>
                tableId="signal_replay_hits"
                rows={signalReplayResult?.items || []}
                rowKey={(r) => r.id || `${r.secid}-${r.barTime}-${r.signalId}`}
                columns={replayColumns}
                stickyColumnKey="name"
                getHoverStock={(r) => ({
                  secid: r.secid,
                  code: r.code,
                  name: r.name,
                  market: r.market,
                  price: r.triggerPrice,
                  changePct: r.triggerPct,
                })}
                onRowClick={(r) => {
                  if (!isReplaying) onOpenFullscreenStock?.(r.secid);
                }}
                emptyText={
                  runningSignalReplay
                    ? t('正在回放历史 K 线并计算事后收益...', 'Replaying signals & computing forward returns...')
                    : t('点击右上角「开始历史预警回放」查看触发记录与事后回验', 'Click "Run Signal Replay" to inspect historical hits')
                }
                maxHeight="clamp(360px, 60vh, 660px)"
              />
            </div>
          </section>
        </div>
      )}

      <TradePlanCardModal
        open={showPlanCard}
        seed={
          analysis
            ? {
                code: analysis.target.code || analysis.target.secuCode,
                name: analysis.target.name,
                entryPrice: analysis.indicators.price ? Number(analysis.indicators.price.toFixed(2)) : '',
                stopLossPrice:
                  calcStopOverride ||
                  (analysis.levels.turtleStop2N && analysis.levels.turtleStop2N < analysis.indicators.price
                    ? Number(analysis.levels.turtleStop2N.toFixed(2))
                    : analysis.levels.supports?.[0]?.price && analysis.levels.supports[0].price < analysis.indicators.price
                    ? Number(analysis.levels.supports[0].price.toFixed(2))
                    : Number((analysis.indicators.price * 0.95).toFixed(2))),
                targetPrice: analysis.levels.resistances?.[0]?.price
                  ? Number(analysis.levels.resistances[0].price.toFixed(2))
                  : '',
                accountCapital: Number(calcCapital) || 500000,
                maxSinglePct: Number(calcMaxSinglePct) || 25,
                note: `参考技术位：${analysis.indicators.trendRegime}，R1=${analysis.levels.resistances?.[0]?.price ?? '--'} / S1=${analysis.levels.supports?.[0]?.price ?? '--'}`,
              }
            : null
        }
        onClose={() => setShowPlanCard(false)}
        onToast={onToast}
      />
    </div>
  );
};
