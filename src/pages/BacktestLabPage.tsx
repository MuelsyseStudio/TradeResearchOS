import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { v4Api } from '../api-v4';
import {
  BacktestReportView,
  isFiniteQuantNumber,
  type WalkForwardResultExtended,
  type WalkForwardStatusKind,
} from '../components/BacktestReportView';
import { ParamSweepPanel } from '../components/ParamSweepPanel';
import { CardToStrategyModal } from '../components/StrategyRuleBuilder';
import { APP_EDITION, IS_COMMERCIAL_EDITION, IS_EMAIL_APPROVAL_EDITION } from '../config/edition';
import { useSseEvent } from '../contexts/EventStreamContext';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import type {
  AiProvider,
  BackgroundJobDetail,
  BacktestResultFull,
  BacktestRunSummary,
  QuantDataSummary,
  QuantEnvStatus,
  QuantFactorDef,
  QuantFactorIcResponse,
  QuantHardFilter as HardFilterRule,
  QuantMarket,
  QuantPanelRequest,
  QuantPrivateFundTemplate as PrivateFundTemplateDef,
  QuantScreenerRequest,
  QuantScreenerResponse,
  QuantStrategyItem,
  QuantUniverseSyncResult,
  QuantWalkForwardObjective,
  QuantWalkForwardResult,
  VisualRuleConfig,
} from '../types';
import type { StrategyFamily } from '../types/quant-v2';
import type { ForwardReturnItem } from '../types-v4';
import { describeIncompleteSync } from '../utils/manualSyncResult';
import {
  applySweepParamsToPanelQuant,
  canonicalUniverseScopeId,
  DEFAULT_PANEL_QUANT,
  DEFAULT_VISUAL_RULE,
  extractWatchlistSymbolsByMarket,
  getLocalTodayIso,
  isBacktestRunAtOrBeforeCutoff,
  isIcResultAtOrBeforeCutoff,
  isScreenerResponseStale,
  isWfResultAtOrBeforeCutoff,
  LOCAL_FALLBACK_FACTORS,
  LOCAL_FALLBACK_TEMPLATES,
  MARKET_PRESETS,
  normalizeBacktestPitDate,
  panelConfigFromPresetDefaults,
  readWalkForwardTarget,
  saveWalkForwardTarget,
  UNIVERSE_OPTIONS_BY_MARKET,
  type BacktestLabPageProps,
  type BacktestRunCutoffCandidate,
  type PanelQuantConfig,
  type SubTab,
  type WalkForwardTarget,
} from './backtest-lab/backtestHelpers';
import { CompareRunsTab, DataWarehouseTab } from './backtest-lab/CompareAndDataTabs';
import { LabHeaderAndBanners } from './backtest-lab/LabHeaderAndBanners';
import { ScreenerTab } from './backtest-lab/ScreenerTab';
import { FamilyLedger } from './backtest-lab/StrategyFamilyLedger';
import { StrategyWorkspaceTab } from './backtest-lab/StrategyWorkspaceTab';

export { isScreenerResponseStale, normalizeBacktestPitDate };
export type { BacktestLabPageProps };

const SANITIZE_JOB_TEXT_RULES: [RegExp, string][] = [
  [new RegExp('(?:lib|py)?' + 'duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('(?:py)?' + 'sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

function sanitizeUiJobText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_JOB_TEXT_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

const optionalNumber = (value: string) => (value === '' ? undefined : Number(value));

const DEFAULT_MAX_POSITION_PCT = 45;

export const BacktestLabPage: React.FC<BacktestLabPageProps> = ({
  workspace,
  aiConfig,
  onJobStarted,
  onOpenEntity,
  onOpenFullscreenStock,
  onToast,
}) => {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const { asOfDate, isReplaying } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;
  const normalizedReplayCutoff = normalizeBacktestPitDate(asOfDate);

  const isRunAtOrBeforeCutoff = useCallback(
    (runLike: BacktestRunCutoffCandidate | null | undefined, cutoffOverride?: string): boolean => {
      if (!isReplayingRef.current && !cutoffOverride) return true;
      const effectiveCutoff = cutoffOverride ? normalizeBacktestPitDate(cutoffOverride) : normalizedReplayCutoff;
      return isBacktestRunAtOrBeforeCutoff(runLike, effectiveCutoff);
    },
    [normalizedReplayCutoff]
  );

  const screenReqIdRef = useRef<number>(0);
  const runsLoadSeqRef = useRef<number>(0);
  const [family, setFamily] = useState<StrategyFamily | null>(null);
  const [subTab, setSubTab] = useState<SubTab>('workspace');
  const [env, setEnv] = useState<QuantEnvStatus | null>(null);
  const [summary, setSummary] = useState<QuantDataSummary | null>(null);
  const [strategies, setStrategies] = useState<QuantStrategyItem[]>([]);
  const [runs, setRuns] = useState<BacktestRunSummary[]>([]);
  const [activeRun, setActiveRun] = useState<BacktestResultFull | null>(null);
  const [loadingInit, setLoadingInit] = useState<boolean>(true);
  const [showGuide, setShowGuide] = useState<boolean>(false);

  const [customPythonDraft, setCustomPythonDraft] = useState<string>('');
  const [setupJobId, setSetupJobId] = useState<string | null>(null);
  const [setupJob, setSetupJob] = useState<BackgroundJobDetail | null>(null);

  const [syncJobId, setSyncJobId] = useState<string | null>(null);
  const [syncJob, setSyncJob] = useState<BackgroundJobDetail | null>(null);
  const [btJobId, setBtJobId] = useState<string | null>(null);
  const [btJob, setBtJob] = useState<BackgroundJobDetail | null>(null);
  const [btPollNotice, setBtPollNotice] = useState('');
  const isActiveJobStatus = (s?: string | null) => s === 'running' || s === 'queued';
  const runningBtLabel = btPollNotice
    ? t('进度重连中', 'Reconnecting')
    : btJob?.status === 'queued'
    ? t('排队等待写锁…', 'Queued...')
    : `${t('回测中', 'Running')} ${Math.round(btJob?.pct || 0)}%`;

  const [watchlistSymbols, setWatchlistSymbols] = useState<{ cn: string[]; us: string[]; hk: string[]; crypto: string[] }>({
    cn: [],
    us: [],
    hk: [],
    crypto: [],
  });

  const [selectedStrategyId, setSelectedStrategyId] = useState<string>('builtin_dual_ma');
  const [strategyName, setStrategyName] = useState<string>('');
  const [strategyDesc, setStrategyDesc] = useState<string>('');
  const [strategyMode, setStrategyMode] = useState<'python' | 'visual'>('python');
  const [strategyCode, setStrategyCode] = useState<string>('');
  const [cardRefs, setCardRefs] = useState<string[]>([]);
  const [visualRule, setVisualRule] = useState<VisualRuleConfig>(DEFAULT_VISUAL_RULE);
  const [cardModalOpen, setCardModalOpen] = useState<boolean>(false);

  const [market, setMarket] = useState<QuantMarket>('CN');
  const [universeMode, setUniverseMode] = useState<'explicit' | 'duckdb_all' | 'screener' | 'panel_quant'>('explicit');
  const [eventFullA, setEventFullA] = useState(false);
  const [symbolsText, setSymbolsText] = useState<string>('300308.SZ, 002384.SZ');
  const [screenerTopK, setScreenerTopK] = useState<number>(5);
  const [screenerRebalDays, setScreenerRebalDays] = useState<number>(5);
  const [screenerRankBy, setScreenerRankBy] = useState<string>('momentum_20d');
  const [screenerRequireMaBull, setScreenerRequireMaBull] = useState<boolean>(true);
  const [screenerPureRotation, setScreenerPureRotation] = useState<boolean>(true);
  const [screenerMinAmtWan, setScreenerMinAmtWan] = useState<number>(5000);
  const [publishingLive, setPublishingLive] = useState<boolean>(false);
  const [publishedStrategies, setPublishedStrategies] = useState<any[]>([]);

  const [pfTemplates, setPfTemplates] = useState<PrivateFundTemplateDef[]>(LOCAL_FALLBACK_TEMPLATES);
  const [pfFactors, setPfFactors] = useState<QuantFactorDef[]>(LOCAL_FALLBACK_FACTORS);
  const [activePfTemplateId, setActivePfTemplateId] = useState<string>('pf_multifactor_index_enh');
  const [panelQuant, setPanelQuant] = useState<PanelQuantConfig>(DEFAULT_PANEL_QUANT);
  const [factorToAdd, setFactorToAdd] = useState<string>('mom_120d');
  const [icLoading, setIcLoading] = useState<boolean>(false);
  const [icResult, setIcResult] = useState<QuantFactorIcResponse | null>(null);
  const [icForwardDays, setIcForwardDays] = useState<number>(5);
  const [wfTrainDays, setWfTrainDays] = useState<number>(126);
  const [wfTestDays, setWfTestDays] = useState<number>(63);
  const [wfStepDays, setWfStepDays] = useState<number>(63);
  const [wfObjective, setWfObjective] = useState<QuantWalkForwardObjective>('sharpe');
  const [wfMinTrades, setWfMinTrades] = useState<number>(0);
  const [wfEnableCheckpoint, setWfEnableCheckpoint] = useState<boolean>(true);
  const [wfTarget, setWfTarget] = useState<WalkForwardTarget | null>(readWalkForwardTarget);
  const [wfPolling, setWfPolling] = useState(Boolean(wfTarget));
  const [launchingWf, setLaunchingWf] = useState(false);
  const wfLaunchLock = useRef(false);
  const [wfStatus, setWfStatus] = useState('');
  const [wfJob, setWfJob] = useState<BackgroundJobDetail | null>(null);
  const [wfResult, setWfResult] = useState<QuantWalkForwardResult | null>(null);

  const researchInstaller = APP_EDITION === 'personal' && IS_EMAIL_APPROVAL_EDITION;
  const [scrMarket, setScrMarket] = useState<'CN' | 'US'>('CN');
  const [scrSourceMode, setScrSourceMode] = useState<'auto' | 'duckdb' | 'live'>(
    researchInstaller ? 'live' : IS_COMMERCIAL_EDITION ? 'duckdb' : 'auto'
  );
  const [scrUniverseId, setScrUniverseId] = useState<string>(researchInstaller ? 'duckdb_all' : 'cn_hs300');
  const [scrFactorWeights, setScrFactorWeights] = useState<Record<string, number>>({
    mom_20d: 0.35,
    ep_ttm: 0.3,
    roe_pit: 0.35,
  });
  const [scrFactorToAdd, setScrFactorToAdd] = useState<string>('mom_60d');
  const [scrNeutralizeIndustry, setScrNeutralizeIndustry] = useState<boolean>(false);
  const [scrNeutralizeSize, setScrNeutralizeSize] = useState<boolean>(false);
  const [scrMaxPe, setScrMaxPe] = useState<string>(researchInstaller ? '' : '40');
  const [scrMaxPb, setScrMaxPb] = useState<string>('');
  const [scrMinRoe, setScrMinRoe] = useState<string>('');
  const [scrMinRevYoy, setScrMinRevYoy] = useState<string>('');
  const [scrIndustry, setScrIndustry] = useState<string>('');
  const [scrRequireMaBull, setScrRequireMaBull] = useState<boolean>(false);
  const [scrExcludeSt, setScrExcludeSt] = useState<boolean>(true);
  const [scrMinListDays, setScrMinListDays] = useState<string>('60');
  const [scrMinAmtWan, setScrMinAmtWan] = useState('30000');
  const [liveMinPrice, setLiveMinPrice] = useState<string>('5');
  const [liveMaxPrice, setLiveMaxPrice] = useState<string>('300');
  const [liveMinPct, setLiveMinPct] = useState<string>('-3');
  const [liveMaxPct, setLiveMaxPct] = useState<string>('11');
  const [liveMinVolRatio, setLiveMinVolRatio] = useState<string>('1.0');
  const [liveSortBy, setLiveSortBy] = useState<string>('f6');
  const [liveStrategyId, setLiveStrategyId] = useState<string>('');
  const [liveSignalFilter, setLiveSignalFilter] = useState<'any' | 'buy_recent' | 'in_position'>('any');
  const defaultCnLivePages = researchInstaller ? 12 : 10;
  const [liveMaxPages, setLiveMaxPages] = useState<number>(defaultCnLivePages);
  const [liveScreening, setLiveScreening] = useState<boolean>(false);
  const [liveScanMeta, setLiveScanMeta] = useState<QuantScreenerResponse | null>(null);

  const safeLiveScanMeta = useMemo(() => {
    if (!liveScanMeta) return null;
    if (!isReplaying) return liveScanMeta;
    if (!liveScanMeta.ok) return { ...liveScanMeta, items: [] };
    const actualAsOf = normalizeBacktestPitDate(liveScanMeta.asOfDate);
    if (
      !normalizedReplayCutoff ||
      !actualAsOf ||
      actualAsOf > normalizedReplayCutoff ||
      liveScanMeta.dataSourceMode !== 'duckdb_pit'
    ) {
      return {
        ok: false,
        items: [],
        error: t(
          '历史回溯选股返回截面缺失或晚于目标截止日，已拦截展示',
          'Replay screener snapshot is missing or later than the target cutoff; display blocked'
        ),
      } as QuantScreenerResponse;
    }
    return liveScanMeta;
  }, [liveScanMeta, isReplaying, normalizedReplayCutoff, t]);

  const liveScreenedItems = safeLiveScanMeta?.items || [];
  const [showScreenerForwardReturns, setShowScreenerForwardReturns] = useState<boolean>(false);
  const [forwardReturnMap, setForwardReturnMap] = useState<Record<string, ForwardReturnItem>>({});
  const [loadingForwardReturns, setLoadingForwardReturns] = useState<boolean>(false);
  const frReqSeqRef = useRef<number>(0);

  const localTodayIso = useMemo(() => getLocalTodayIso(), []);

  const screenerForwardAsOfDate = useMemo(() => {
    if (isReplaying) return normalizedReplayCutoff || '';
    if (safeLiveScanMeta?.dataSourceMode === 'duckdb_pit') {
      return normalizeBacktestPitDate(safeLiveScanMeta?.asOfDate) || '';
    }
    return '';
  }, [isReplaying, normalizedReplayCutoff, safeLiveScanMeta]);

  const canComputeScreenerForwardReturns = Boolean(
    screenerForwardAsOfDate && (isReplaying || screenerForwardAsOfDate < localTodayIso)
  );
  const showForwardReturnsEffective = Boolean(
    canComputeScreenerForwardReturns && (isReplaying || showScreenerForwardReturns)
  );

  useEffect(() => {
    frReqSeqRef.current += 1;
    setForwardReturnMap({});
    setLoadingForwardReturns(false);
  }, [isReplaying, asOfDate, scrMarket, liveScanMeta]);

  useEffect(() => {
    if (!showForwardReturnsEffective || !screenerForwardAsOfDate || liveScreenedItems.length === 0) {
      return;
    }
    const seq = ++frReqSeqRef.current;
    const startReplaying = isReplayingRef.current;
    const startAsOf = asOfDateRef.current;
    const payloadItems = liveScreenedItems
      .map((it) => ({
        secid: String(it.secid || it.symbol || '').trim(),
        market: String(it.market || safeLiveScanMeta?.market || scrMarket || 'CN'),
        baseClose: it.close ?? it.price ?? null,
      }))
      .filter((x) => x.secid);
    if (payloadItems.length === 0) return;

    setLoadingForwardReturns(true);
    v4Api
      .getForwardReturns({
        asOfDate: screenerForwardAsOfDate,
        horizons: [1, 5],
        items: payloadItems,
      })
      .then((res) => {
        if (
          seq !== frReqSeqRef.current ||
          isReplayingRef.current !== startReplaying ||
          asOfDateRef.current !== startAsOf
        ) {
          return;
        }
        setForwardReturnMap(res?.results || {});
      })
      .catch(() => {
        if (seq === frReqSeqRef.current) {
          setForwardReturnMap({});
        }
      })
      .finally(() => {
        if (seq === frReqSeqRef.current) {
          setLoadingForwardReturns(false);
        }
      });
  }, [showForwardReturnsEffective, screenerForwardAsOfDate, liveScreenedItems, safeLiveScanMeta?.market, scrMarket]);

  const [startDate, setStartDate] = useState<string>('2025-01-01');
  const [endDate, setEndDate] = useState<string>(() => getLocalTodayIso());
  const [freq, setFreq] = useState<string>('1d');
  const [adjust, setAdjust] = useState<string>('qfq');
  const [matchMode, setMatchMode] = useState<'next_open' | 'close'>('next_open');
  const [initialCash, setInitialCash] = useState<number>(1_000_000);
  const [benchmark, setBenchmark] = useState<string>('000300.SH');

  const [maxPositionPct, setMaxPositionPct] = useState<number>(DEFAULT_MAX_POSITION_PCT);
  const templateCapRef = useRef<number | null>(null);
  const [maxTotalExposurePct, setMaxTotalExposurePct] = useState<number>(95);
  const [maxSectorPct, setMaxSectorPct] = useState<string>('');
  const [maxDailyLossPct, setMaxDailyLossPct] = useState<string>('');
  const [rebalanceTolerancePct, setRebalanceTolerancePct] = useState<string>('');
  const [stopLossPct, setStopLossPct] = useState<string>('');
  const [takeProfitPct, setTakeProfitPct] = useState<string>('');
  const [trailingAtrMult, setTrailingAtrMult] = useState<string>('');
  const [enableCard174Guard, setEnableCard174Guard] = useState<boolean>(true);
  const [enableSentimentCap, setEnableSentimentCap] = useState<boolean>(false);
  const [savingStrategy, setSavingStrategy] = useState<boolean>(false);
  const [launchingBt, setLaunchingBt] = useState<boolean>(false);

  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareDetails, setCompareDetails] = useState<Record<string, BacktestResultFull>>({});
  const [loadingCompare, setLoadingCompare] = useState<boolean>(false);
  const compareFetchBlockedKeysRef = useRef<Set<string>>(new Set());
  const workspaceRoot = (workspace?.paths?.projectRoot || '').trim();
  useEffect(() => {
    setFamily(null);
  }, [workspaceRoot]);
  const workspaceRootRef = useRef<string>(workspaceRoot);
  workspaceRootRef.current = workspaceRoot;
  const prevWorkspaceRootRef = useRef<string>(workspaceRoot);
  const isWorkspaceSwitching = prevWorkspaceRootRef.current !== workspaceRoot;
  const [compareRefreshNonce, setCompareRefreshNonce] = useState<number>(0);
  const compareEpochKey = `${workspaceRoot}::${isReplaying ? normalizedReplayCutoff || 'replay' : 'live'}`;
  const compareEpochKeyRef = useRef<string>(compareEpochKey);
  compareEpochKeyRef.current = compareEpochKey;

  const effectiveScrSourceMode: 'auto' | 'duckdb' | 'live' = isReplaying ? 'duckdb' : scrSourceMode;
  const effectiveEndDate = isReplaying && asOfDate && (!endDate || endDate > asOfDate) ? asOfDate : endDate;

  useEffect(() => {
    screenReqIdRef.current += 1;
    setLiveScreening(false);
    setLiveScanMeta(null);
    if (!isReplaying) return;
    setRuns([]);
    setScrSourceMode('duckdb');
    if (asOfDate) {
      setEndDate((prev) => (!prev || prev > asOfDate ? asOfDate : prev));
      setStartDate((prev) => (prev && prev > asOfDate ? asOfDate : prev));
    }
    setIcResult((prev) => (prev && isIcResultAtOrBeforeCutoff(prev, normalizedReplayCutoff) ? prev : null));
    setWfResult((prev) => (prev && isWfResultAtOrBeforeCutoff(prev, normalizedReplayCutoff) ? prev : null));
    setActiveRun((prev) => (prev && isRunAtOrBeforeCutoff(prev, normalizedReplayCutoff) ? prev : null));
  }, [isReplaying, asOfDate, normalizedReplayCutoff, isRunAtOrBeforeCutoff]);

  const loadAllQuantState = useCallback(
    async (selectFirstStrategy = false) => {
      const loadSeq = ++runsLoadSeqRef.current;
      const startReplaying = isReplayingRef.current;
      const startAsOfDate = normalizeBacktestPitDate(asOfDateRef.current);
      const startWorkspaceRoot = workspaceRootRef.current;
      try {
        const runsPromise = startReplaying
          ? startAsOfDate && typeof v4Api.listQuantRunsV4 === 'function'
            ? v4Api
                .listQuantRunsV4({ asOfDate: startAsOfDate, limit: 1000 })
                .then((res) =>
                  res && res.ok !== false && Array.isArray(res.runs)
                    ? {
                        ...res,
                        runs: res.runs.map((r) => ({
                          ...r,
                          _pitVerifiedByV4: true,
                          _pitVerifiedAsOfDate: startAsOfDate,
                        })),
                      }
                    : { ok: true, runs: [] }
                )
                .catch(() => ({ ok: true, runs: [] }))
            : Promise.resolve({ ok: true, runs: [] })
          : api.listQuantRuns();
        const [envRes, sumRes, stratRes, runsRes, pubRes, tplRes] = await Promise.all([
          api.getQuantEnv(),
          api.getQuantDataSummary(),
          api.listQuantStrategies(),
          runsPromise,
          api.listPublishedStrategies().catch(() => ({ ok: true, allStrategies: [] })),
          api.getQuantTemplates().catch(() => null),
        ]);
        if (
          loadSeq !== runsLoadSeqRef.current ||
          startWorkspaceRoot !== workspaceRootRef.current ||
          startReplaying !== isReplayingRef.current ||
          (startReplaying && normalizeBacktestPitDate(asOfDateRef.current) !== startAsOfDate)
        ) {
          return;
        }
        setEnv(envRes);
        setCustomPythonDraft(envRes.config?.pythonPath || '');
        setSummary(sumRes);
        setStrategies(stratRes.strategies || []);
        setRuns(runsRes.runs || []);
        setPublishedStrategies(pubRes.allStrategies || []);
        if (tplRes?.templates?.length) setPfTemplates(tplRes.templates);
        if (tplRes?.factors?.length) setPfFactors(tplRes.factors);

        if (!sumRes.totalSeries && !sumRes.writeLocked) {
          setShowGuide(true);
        }

        if (selectFirstStrategy && stratRes.strategies?.length) {
          const first = stratRes.strategies[0];
          setSelectedStrategyId(first.id);
          setStrategyName(first.name);
          setStrategyDesc(first.description || '');
          setStrategyMode(first.mode || 'python');
          setStrategyCode(first.code || '');
          setCardRefs(first.cardRefs || []);
          if (first.ruleConfig) setVisualRule(first.ruleConfig);
        }

        const initialPitRuns = startReplaying
          ? (runsRes.runs || []).filter((r) => isRunAtOrBeforeCutoff(r, startAsOfDate))
          : runsRes.runs || [];
        if (initialPitRuns.length && selectFirstStrategy) {
          setCompareIds(initialPitRuns.slice(0, 3).map((r) => r.runId));
          api
            .getQuantRun(initialPitRuns[0].runId)
            .then((full) => {
              if (
                loadSeq !== runsLoadSeqRef.current ||
                startWorkspaceRoot !== workspaceRootRef.current ||
                startReplaying !== isReplayingRef.current ||
                (startReplaying && normalizeBacktestPitDate(asOfDateRef.current) !== startAsOfDate)
              ) {
                return;
              }
              if (isReplayingRef.current && !isRunAtOrBeforeCutoff(full || initialPitRuns[0], startAsOfDate)) return;
              setActiveRun(full);
            })
            .catch(() => {});
        }
      } catch (err: any) {
        if (loadSeq !== runsLoadSeqRef.current || startWorkspaceRoot !== workspaceRootRef.current) return;
        onToast(
          sanitizeUiJobText(
            tRef.current(`加载回测实验室状态失败：${err?.message || err}`, `Failed to load Backtest Lab state: ${err?.message || err}`)
          )
        );
      } finally {
        if (loadSeq === runsLoadSeqRef.current && startWorkspaceRoot === workspaceRootRef.current) {
          setLoadingInit(false);
        }
      }
    },
    [onToast, isRunAtOrBeforeCutoff]
  );

  const initialQuantMountRef = useRef(true);
  useEffect(() => {
    if (initialQuantMountRef.current) {
      initialQuantMountRef.current = false;
      return;
    }
    if (prevWorkspaceRootRef.current !== workspaceRootRef.current) return;
    void loadAllQuantState(false);
  }, [isReplaying, normalizedReplayCutoff, loadAllQuantState]);

  useEffect(() => {
    if (prevWorkspaceRootRef.current === workspaceRoot) return;
    prevWorkspaceRootRef.current = workspaceRoot;
    runsLoadSeqRef.current += 1;
    screenReqIdRef.current += 1;
    compareFetchBlockedKeysRef.current.clear();
    setLoadingInit(true);
    setEnv(null);
    setSummary(null);
    setRuns([]);
    setCompareDetails({});
    setCompareIds([]);
    setActiveRun(null);
    setIcResult(null);
    setWfResult(null);
    setStrategies([]);
    setPublishedStrategies([]);
    setSelectedStrategyId('builtin_dual_ma');
    setLiveScanMeta(null);
    setLiveScreening(false);
    setSetupJobId(null);
    setSetupJob(null);
    setSyncJobId(null);
    setSyncJob(null);
    setBtJobId(null);
    setBtJob(null);
    setBtPollNotice('');
    void loadAllQuantState(true);
  }, [workspaceRoot, loadAllQuantState]);

  useEffect(() => {
    loadAllQuantState(true);
    api
      .getWatchlist()
      .then((res) => setWatchlistSymbols(extractWatchlistSymbolsByMarket(res.items)))
      .catch(() => {});
  }, [loadAllQuantState]);

  // Auto-hydrate any active running/queued quant jobs across browser refresh or KeepAlive tab remounts
  useEffect(() => {
    if (isReplaying) return;
    let alive = true;
    api
      .listJobs()
      .then((res) => {
        if (!alive || isReplayingRef.current || !Array.isArray(res?.jobs)) return;
        const active = res.jobs.filter((j) => j && (j.status === 'running' || j.status === 'queued'));
        const activeSync = active.find(
          (j) =>
            j.kind === 'quant_universe_sync' ||
            j.kind === 'quant_sync' ||
            j.kind === 'quant_fundamentals_sync'
        );
        if (activeSync) {
          setSyncJobId((prev) => prev || activeSync.id);
          setSyncJob((prev) => prev || (activeSync as BackgroundJobDetail));
        }
        const activeBt = active.find((j) => j.kind === 'quant_backtest');
        if (activeBt) {
          setBtJobId((prev) => prev || activeBt.id);
          setBtJob((prev) => prev || (activeBt as BackgroundJobDetail));
        }
        const activeSetup = active.find((j) => j.kind === 'quant_setup');
        if (activeSetup) {
          setSetupJobId((prev) => prev || activeSetup.id);
          setSetupJob((prev) => prev || (activeSetup as BackgroundJobDetail));
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isReplaying, workspaceRoot]);

  useEffect(() => {
    const onOpenSubTab = (ev: Event) => {
      const detail = (ev as CustomEvent<{ subTab?: SubTab; jobId?: string; kind?: string }>).detail;
      if (detail?.subTab) {
        setSubTab(detail.subTab);
      }
      if (detail?.jobId && !isReplayingRef.current) {
        const k = String(detail.kind || '');
        if (k === 'quant_universe_sync' || k === 'quant_sync' || k === 'quant_fundamentals_sync') {
          setSyncJobId(detail.jobId);
        } else if (k === 'quant_backtest') {
          setBtJobId(detail.jobId);
        } else if (k === 'quant_setup') {
          setSetupJobId(detail.jobId);
        }
      }
    };
    window.addEventListener('srw:open-backtest-subtab', onOpenSubTab);
    return () => window.removeEventListener('srw:open-backtest-subtab', onOpenSubTab);
  }, []);

  useSseEvent(
    'job_update',
    (payload) => {
      if (isReplayingRef.current || !payload?.job?.id) return;
      const j = payload.job;
      const isSyncKind =
        j.kind === 'quant_universe_sync' ||
        j.kind === 'quant_sync' ||
        j.kind === 'quant_fundamentals_sync';
      if (!syncJobId && isSyncKind && (j.status === 'running' || j.status === 'queued')) {
        setSyncJobId(j.id);
        setSyncJob(j as BackgroundJobDetail);
        return;
      }
      const watched = j.id === setupJobId || j.id === syncJobId || j.id === btJobId;
      if (!watched) return;
      if (j.status === 'running' || j.status === 'queued') {
        if (j.id === setupJobId) setSetupJob((prev) => ({ ...(prev || j), ...j } as BackgroundJobDetail));
        if (j.id === syncJobId) setSyncJob((prev) => ({ ...(prev || j), ...j } as BackgroundJobDetail));
        if (j.id === btJobId) {
          setBtJob((prev) => ({ ...(prev || j), ...j } as BackgroundJobDetail));
          setBtPollNotice('');
        }
      }
    },
    !isReplaying
  );

  // Sync setup / data-sync / backtest jobs (zero polling when SSE is online; auto-fallback on disconnect)
  useEffect(() => {
    if (isReplaying) return;
    const ids = [setupJobId, syncJobId, btJobId].filter(Boolean) as string[];
    if (!ids.length) return;
    let alive = true;
    let timer: number | undefined;
    let polling = false;
    let checkAgain = false;
    const tr = typeof tRef !== 'undefined' ? tRef.current : (zh: string) => zh;
    const isSseUp = () => Boolean((window as unknown as { __srwSseConnected?: boolean }).__srwSseConnected);
    const pollJobs = async () => {
      let retry = false;
      for (const jid of ids) {
        if (!alive || isReplayingRef.current) return;
        try {
          const res = await api.getJob(jid);
          if (!alive || isReplayingRef.current) return;
          if (!res.job || res.job.id !== jid) throw new Error(tr('任务状态响应缺少对应记录', 'Job status response missing matching record'));
          const j = res.job;
          if (jid === setupJobId) {
            setSetupJob(j);
            if (!isActiveJobStatus(j.status)) {
              setSetupJobId(null);
              if (j.status === 'completed') {
                onToast(tr('本地量化回测环境 初始化成功！', 'Local quant runtime initialized successfully!'));
                loadAllQuantState(false);
              } else if (j.status === 'failed') {
                onToast(tr(`环境初始化失败：${sanitizeUiJobText(j.error)}`, `Environment setup failed: ${sanitizeUiJobText(j.error)}`));
              }
            }
          }
          if (jid === syncJobId) {
            setSyncJob(j);
            if (!isActiveJobStatus(j.status)) {
              setSyncJobId(null);
              if (j.status === 'completed') {
                const completed = j.kind === 'quant_universe_sync' ? (j.result as QuantUniverseSyncResult | null)?.summary : undefined;
                const incompleteManualSync = j.kind === 'quant_sync' ? describeIncompleteSync(j.result) : '';
                if (j.kind === 'quant_fundamentals_sync') {
                  const { quarterlyRowsWritten = 0, annualRowsWritten = 0, failed = 0, skipped = 0,
                    pendingPeriod = 0, reportPeriod = '' } = j.result?.summary || {};
                  const written = quarterlyRowsWritten + annualRowsWritten;
                  onToast(tr(
                    `财报同步结束。入库 ${written} 条，已有最新报告 ${skipped} 只，失败 ${failed} 只${pendingPeriod ? `，${pendingPeriod} 只尚未取得 ${reportPeriod} 报告` : ''}。`,
                    `Fundamentals sync ended. Wrote ${written} rows, ${skipped} symbols already current, ${failed} failed${pendingPeriod ? `, ${pendingPeriod} still lack the ${reportPeriod} report` : ''}.`
                  ));
                } else if (completed && (completed.status === 'partial' || completed.failedCount > 0)) {
                  const samples = (completed.failedSamples || []).slice(0, 3).map(({ symbol }) => symbol).join(tr('、', ', '));
                  onToast(
                    sanitizeUiJobText(
                      tr(
                        `股票池部分同步：新增 ${completed.syncedCount}，已同步 ${completed.skippedCount}，失败 ${completed.failedCount}${samples ? '（' + samples + '）' : ''}。可继续断点同步。`,
                        `Partial universe sync: added ${completed.syncedCount}, skipped ${completed.skippedCount}, failed ${completed.failedCount}${samples ? ' (' + samples + ')' : ''}. You can resume sync.`
                      )
                    )
                  );
                } else if (incompleteManualSync) {
                  onToast(tr(`${incompleteManualSync}可查看任务日志后重试。`, `${incompleteManualSync} Check job logs and retry.`));
                } else {
                  onToast(tr('本地历史行情同步完成！', 'Local historical data sync completed!'));
                }
                loadAllQuantState(false);
              } else if (j.status === 'failed') {
                onToast(tr(`数据同步失败：${sanitizeUiJobText(j.error)}`, `Data sync failed: ${sanitizeUiJobText(j.error)}`));
              }
            }
          }
          if (jid === btJobId) {
            setBtJob(j);
            setBtPollNotice('');
            if (!isActiveJobStatus(j.status)) {
              if (j.status === 'completed' && j.result?.runId) {
                const finishedRunId = j.result.runId as string;
                const finishedName = j.result.meta?.strategyName || '';
                const finishedRet = j.result.summary?.totalReturnPct ?? 0;
                onToast(
                  sanitizeUiJobText(
                    tr(`回测完成：${finishedName} (${finishedRet}%)`, `Backtest finished: ${finishedName} (${finishedRet}%)`)
                  )
                );
                try {
                  const [full, runsRes] = await Promise.all([api.getQuantRun(finishedRunId), api.listQuantRuns()]);
                  if (!alive || isReplayingRef.current) return;
                  setActiveRun(full);
                  setRuns(runsRes.runs || []);
                  setSubTab('report');
                } catch {
                  // fallback
                }
              } else if (j.status === 'failed') {
                onToast(tr(`回测失败：${sanitizeUiJobText(j.error)}`, `Backtest failed: ${sanitizeUiJobText(j.error)}`));
              }
              if (alive && !isReplayingRef.current) {
                setBtJobId(null);
              }
            }
          }
        } catch (error) {
          retry ||= (error as { status?: number })?.status !== 404;
          if (alive && !isReplayingRef.current && jid === btJobId) {
            if ((error as { status?: number })?.status === 404) {
              setBtPollNotice(
                tr(
                  '工作台找不到这笔回测的任务记录，执行结果未知。可查看历史报告或重新发起。',
                  'Backtest job record not found; outcome is unknown. Check archived runs or re-run.'
                )
              );
              setBtJobId(null);
              setBtJob(null);
            } else {
              setBtPollNotice(
                tr(
                  '暂时无法获取回测进度，正在重连。显示的是上次收到的进度。',
                  'Unable to fetch backtest progress, reconnecting. Showing last received progress.'
                )
              );
            }
          }
        }
      }
      return retry;
    };
    const poll = async () => {
      if (!alive || isReplayingRef.current || document.hidden) return;
      if (polling) {
        checkAgain = true;
        return;
      }
      window.clearTimeout(timer);
      polling = true;
      let retry = false;
      try {
        retry = Boolean(await pollJobs());
      } finally {
        polling = false;
        if (alive && !document.hidden && (checkAgain || retry || !isSseUp())) {
          timer = window.setTimeout(poll, checkAgain ? 0 : 1500);
        }
        checkAgain = false;
      }
    };
    const onSseEvent = (ev: Event) => {
      if (!alive || isReplayingRef.current) return;
      const detail = (ev as CustomEvent<{ type?: string; payload?: { job?: { id?: string; status?: string } } }>)?.detail;
      if (detail?.type !== 'job_update') return;
      const job = detail?.payload?.job;
      if (!job?.id || !ids.includes(job.id)) return;
      if (job.status && job.status !== 'running' && job.status !== 'queued') {
        window.clearTimeout(timer);
        void poll();
      }
    };
    const onSseStatus = (ev: Event) => {
      if (!alive || isReplayingRef.current) return;
      const detail = (ev as CustomEvent<{ connected?: boolean }>)?.detail;
      if (detail && detail.connected === false) {
        window.clearTimeout(timer);
        timer = window.setTimeout(poll, 1500);
      }
    };
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('srw:sse-event', onSseEvent);
      window.addEventListener('srw:sse-status', onSseStatus);
    }
    document.addEventListener('visibilitychange', poll);
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('srw:sse-event', onSseEvent);
        window.removeEventListener('srw:sse-status', onSseStatus);
      }
    };
  }, [isReplaying, setupJobId, syncJobId, btJobId, loadAllQuantState, onToast]);

  // Walk-Forward job & archive poller
  useEffect(() => {
    if (isReplaying || !wfTarget || !wfPolling) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let checkJob = Boolean(wfTarget.jobId);
    let failures = 0;
    const tr = typeof tRef !== 'undefined' ? tRef.current : (zh: string) => zh;

    const finish = (message: string, clearTarget = false) => {
      if (signal.aborted || isReplayingRef.current) return;
      const safeMessage = sanitizeUiJobText(message);
      setWfStatus(safeMessage);
      setWfPolling(false);
      if (clearTarget) saveWalkForwardTarget(null);
      onToast(safeMessage);
    };
    const schedule = (delay: number) => {
      if (!signal.aborted && !isReplayingRef.current) {
        const effDelay = typeof document !== 'undefined' && document.hidden ? Math.max(delay, 3000) : delay;
        timer = window.setTimeout(poll, effDelay);
      }
    };
    const formatResultMessage = (res: QuantWalkForwardResult): string => {
      const r = res as WalkForwardResultExtended;
      const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
      const folds = Array.isArray(r?.folds) ? r.folds : [];
      const cov = r?.oosCoverage && typeof r.oosCoverage === 'object' ? r.oosCoverage : null;
      const rawStatus = typeof r?.status === 'string' ? r.status.trim() : '';
      const totalFolds = isNum(cov?.totalFolds) && cov.totalFolds >= 0 ? Math.trunc(cov.totalFolds) : folds.length;
      const foldCompleteCount = folds.filter((f) => {
        if (!f || typeof f !== 'object') return false;
        if (typeof f.oosIncluded === 'boolean') return f.oosIncluded;
        if (typeof f.status === 'string' && f.status.trim()) return f.status.trim() === 'completed';
        if (f.testMetrics && typeof f.testMetrics === 'object') {
          return (
            isNum(f.testMetrics.totalReturnPct) ||
            isNum(f.testMetrics.sharpeRatio) ||
            isNum(f.testMetrics.maxDrawdownPct)
          );
        }
        return false;
      }).length;
      const rawCompleted =
        isNum(cov?.completedFolds) && cov.completedFolds >= 0
          ? Math.trunc(cov.completedFolds)
          : isNum(r?.completedFolds) && r.completedFolds >= 0
          ? Math.trunc(r.completedFolds)
          : foldCompleteCount;
      const completedFolds = totalFolds > 0 ? Math.min(rawCompleted, totalFolds) : rawCompleted;
      const timedOutFolds =
        isNum(r?.timedOutFolds) && r.timedOutFolds >= 0
          ? Math.trunc(r.timedOutFolds)
          : folds.filter((f) => f?.status === 'incomplete_timeout').length;
      const noEligibleFolds =
        isNum(r?.noEligibleFolds) && r.noEligibleFolds >= 0
          ? Math.trunc(r.noEligibleFolds)
          : folds.filter((f) => f?.status === 'incomplete_no_eligible').length;
      const coveredDates = isNum(cov?.coveredDates) && cov.coveredDates >= 0 ? Math.trunc(cov.coveredDates) : null;
      const expectedDates = isNum(cov?.expectedDates) && cov.expectedDates > 0 ? Math.trunc(cov.expectedDates) : null;
      const ratio = isNum(cov?.ratio)
        ? cov.ratio
        : coveredDates !== null && expectedDates !== null
        ? coveredDates / expectedDates
        : null;
      const coveragePctText = ratio !== null ? `${(Math.min(1, Math.max(0, ratio)) * 100).toFixed(1)}%` : null;

      let kind: WalkForwardStatusKind;
      if (rawStatus === 'completed') {
        if (r.ok === false || totalFolds === 0) kind = 'incomplete_other';
        else if (completedFolds < totalFolds) kind = completedFolds > 0 ? 'partial' : 'incomplete_other';
        else kind = 'completed';
      } else if (rawStatus === 'partial') {
        kind = 'partial';
      } else if (rawStatus === 'incomplete_timeout') {
        kind = 'incomplete_timeout';
      } else if (rawStatus === 'incomplete_no_eligible') {
        kind = 'incomplete_no_eligible';
      } else if (rawStatus) {
        kind = 'incomplete_other';
      } else if (r?.ok === false || totalFolds === 0) {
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

      if (kind === 'completed') {
        const completeDetail = coveragePctText
          ? tr(`${completedFolds}/${totalFolds} Folds，OOS 覆盖 ${coveragePctText}`, `${completedFolds}/${totalFolds} folds, OOS coverage ${coveragePctText}`)
          : `${completedFolds}/${totalFolds} Folds`;
        return tr(`Walk-Forward 滚动验证完成（${completeDetail}）`, `Walk-Forward completed (${completeDetail})`);
      }
      const parts: string[] = [tr(`有效 ${completedFolds}/${totalFolds} Folds`, `Valid ${completedFolds}/${totalFolds} folds`)];
      if (coveragePctText) {
        parts.push(
          coveredDates !== null && expectedDates !== null
            ? tr(`OOS 覆盖 ${coveragePctText} (${coveredDates}/${expectedDates} 日)`, `OOS coverage ${coveragePctText} (${coveredDates}/${expectedDates}d)`)
            : tr(`OOS 覆盖 ${coveragePctText}`, `OOS coverage ${coveragePctText}`)
        );
      }
      if (timedOutFolds > 0) parts.push(tr(`超时 ${timedOutFolds} 折`, `${timedOutFolds} timed out`));
      if (noEligibleFolds > 0) parts.push(tr(`无达标候选 ${noEligibleFolds} 折`, `${noEligibleFolds} no eligible candidate`));
      const detailText = parts.join(tr('，', ', '));
      if (kind === 'partial') return tr(`Walk-Forward 部分完成（${detailText}）`, `Walk-Forward partially completed (${detailText})`);
      if (kind === 'incomplete_timeout') return tr(`Walk-Forward 未完成：验证超时（${detailText}）`, `Walk-Forward incomplete: timeout (${detailText})`);
      if (kind === 'incomplete_no_eligible') {
        return tr(
          `Walk-Forward 未完成：无满足过滤条件的候选参数（${detailText}）`,
          `Walk-Forward incomplete: no candidates met filter criteria (${detailText})`
        );
      }
      return tr(
        `Walk-Forward 未完成（${rawStatus ? `状态：${rawStatus}，` : ''}${detailText}）`,
        `Walk-Forward incomplete (${rawStatus ? `status: ${rawStatus}, ` : ''}${detailText})`
      );
    };
    const poll = async () => {
      if (signal.aborted || isReplayingRef.current) return;
      try {
        if (checkJob && wfTarget.jobId) {
          try {
            const { job } = await api.getQuantWalkForwardJob(wfTarget.jobId, signal);
            if (signal.aborted || isReplayingRef.current) return;
            setWfJob(job);
            if (isActiveJobStatus(job.status)) {
              failures = 0;
              schedule((window as unknown as { __srwSseConnected?: boolean }).__srwSseConnected ? 3000 : 750);
              return;
            }
            if (job.status === 'cancelled') return finish(tr('Walk-Forward 验证已取消', 'Walk-Forward validation cancelled'), true);
            if (job.status === 'failed') {
              return finish(
                tr('Walk-Forward 验证失败：', 'Walk-Forward validation failed: ') + sanitizeUiJobText(job.error),
                true
              );
            }
            checkJob = false;
          } catch (error) {
            if (signal.aborted || isReplayingRef.current) return;
            if ((error as { status?: number }).status !== 404) throw error;
          }
        }
        const result = await api.getQuantWalkForwardResult(wfTarget.wfId, signal);
        if (signal.aborted || isReplayingRef.current) return;
        setWfResult(result);
        setWfJob((job) => (isActiveJobStatus(job?.status) || job?.status === 'completed' ? null : job));
        saveWalkForwardTarget({ wfId: wfTarget.wfId });
        finish(formatResultMessage(result));
      } catch (error) {
        if (signal.aborted || isReplayingRef.current) return;
        const notFound = (error as { status?: number }).status === 404;
        if (++failures < 5) {
          schedule(Math.min(5000, 500 * 2 ** (failures - 1)));
          return;
        }
        setWfJob(null);
        finish(
          notFound
            ? tr('未找到 Walk-Forward 任务或归档', 'Walk-Forward job or archive not found')
            : tr('Walk-Forward 状态查询失败，请检查本地服务连接', 'Walk-Forward status query failed; check local server connection')
        );
      }
    };
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isReplaying, wfTarget, wfPolling, onToast]);

  const pitRuns = useMemo(
    () => (isWorkspaceSwitching ? [] : isReplaying ? runs.filter((r) => isRunAtOrBeforeCutoff(r)) : runs),
    [isWorkspaceSwitching, isReplaying, runs, isRunAtOrBeforeCutoff]
  );

  const visibleCompareIds = useMemo(() => {
    if (isWorkspaceSwitching) return [];
    return isReplaying
      ? compareIds.filter((id) => {
          if (!pitRuns.some((r) => r.runId === id)) return false;
          const detail = compareDetails[id];
          return !detail || isRunAtOrBeforeCutoff(detail);
        })
      : compareIds.filter((id) => runs.some((r) => r.runId === id));
  }, [isWorkspaceSwitching, isReplaying, compareIds, pitRuns, runs, compareDetails, isRunAtOrBeforeCutoff]);

  useEffect(() => {
    if (subTab !== 'compare' || !visibleCompareIds.length) {
      setLoadingCompare(false);
      return;
    }
    const requestEpochKey = compareEpochKey;
    const missing = visibleCompareIds.filter(
      (id) => !compareDetails[id] && !compareFetchBlockedKeysRef.current.has(`${requestEpochKey}::${id}`)
    );
    if (!missing.length) {
      setLoadingCompare(false);
      return;
    }
    let alive = true;
    setLoadingCompare(true);
    Promise.all(
      missing.map((id) =>
        api
          .getQuantRun(id)
          .then((item) => ({ id, item }))
          .catch(() => ({ id, item: null }))
      )
    )
      .then((results) => {
        if (!alive || requestEpochKey !== compareEpochKeyRef.current) return;
        const validItems: BacktestResultFull[] = [];
        for (const { id, item } of results) {
          const blockKey = `${requestEpochKey}::${id}`;
          if (!item || !item.runId) {
            compareFetchBlockedKeysRef.current.add(blockKey);
            continue;
          }
          if (isReplayingRef.current && !isRunAtOrBeforeCutoff(item)) {
            compareFetchBlockedKeysRef.current.add(blockKey);
            if (item.runId !== id) {
              compareFetchBlockedKeysRef.current.add(`${requestEpochKey}::${item.runId}`);
            }
            continue;
          }
          if (item.runId !== id) {
            compareFetchBlockedKeysRef.current.add(blockKey);
          }
          validItems.push(item);
        }
        setCompareDetails((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const item of validItems) {
            if (prev[item.runId] !== item) {
              next[item.runId] = item;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      })
      .finally(() => {
        if (alive && requestEpochKey === compareEpochKeyRef.current) {
          setLoadingCompare(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [subTab, visibleCompareIds, compareDetails, isRunAtOrBeforeCutoff, compareEpochKey, compareRefreshNonce]);

  const storedSymbolsForMarket = useMemo(() => {
    return (summary?.items || []).filter((it) => it.market === market && it.freq === freq);
  }, [summary, market, freq]);

  const universeStatsMap = useMemo(() => {
    const map = new Map<string, { memberCount: number; syncedCount: number; updatedAt?: string }>();
    const list = ((summary as any)?.universes || []) as any[];
    for (const u of list) {
      if (u?.universeId) map.set(u.universeId, u);
    }
    return map;
  }, [summary]);

  const factorMetaMap = useMemo(() => {
    const map = new Map<string, QuantFactorDef>();
    for (const f of pfFactors) map.set(f.id, f);
    return map;
  }, [pfFactors]);

  const loadPrivateFundTemplate = (tpl: PrivateFundTemplateDef, targetMarket?: 'CN' | 'US', useUsLongShort = false) => {
    const mkt: 'CN' | 'US' = targetMarket || (market === 'US' ? 'US' : 'CN');
    const base = tpl.defaults?.[mkt] || tpl.defaults?.CN || {};
    const merged = useUsLongShort && tpl.variants?.usLongShort ? { ...base, ...tpl.variants.usLongShort } : base;
    const effMkt: QuantMarket = (merged.market || mkt) === 'US' ? 'US' : 'CN';
    setActivePfTemplateId(tpl.id);
    setSelectedStrategyId(tpl.id);
    setStrategyName(useUsLongShort ? `${tpl.name} (${t('美股多空', 'US L/S')})` : tpl.name);
    setStrategyDesc(tpl.description);
    setUniverseMode('panel_quant');
    setMarket(effMkt);
    setBenchmark(effMkt === 'US' ? 'SPY.US' : '000300.SH');
    setInitialCash(effMkt === 'US' ? 100_000 : 1_000_000);
    setPanelQuant(panelConfigFromPresetDefaults(merged, effMkt));
    setIcResult(null);
    setWfResult(null);
  };

  const handleSelectStrategy = (s: QuantStrategyItem) => {
    const ext = s as any;
    if (ext.isPrivateFundPreset || ext.engineMode === 'quant_multi_factor' || ext.mode === 'quant_multi_factor') {
      const matched = pfTemplates.find((tpl) => tpl.id === s.id);
      if (matched) {
        loadPrivateFundTemplate(matched, market === 'US' ? 'US' : 'CN');
        return;
      }
      setSelectedStrategyId(s.id);
      setStrategyName(s.name);
      setStrategyDesc(s.description || '');
      setUniverseMode('panel_quant');
      if (ext.quantConfig) {
        setPanelQuant(panelConfigFromPresetDefaults(ext.quantConfig, s.market || market));
      }
      return;
    }
    setSelectedStrategyId(s.id);
    setStrategyName(s.name);
    setStrategyDesc(s.description || '');
    setStrategyMode(s.mode || 'python');
    setStrategyCode(s.code || '');
    setCardRefs(s.cardRefs || []);
    const templateCap =
      typeof s.defaultRisk?.maxPositionPct === 'number' && Number.isFinite(s.defaultRisk.maxPositionPct)
        ? Math.max(5, Math.min(100, Math.round(s.defaultRisk.maxPositionPct * 100)))
        : null;
    if (templateCap !== null) {
      setMaxPositionPct(templateCap);
    } else if (templateCapRef.current !== null && maxPositionPct === templateCapRef.current) {
      // Only undo a cap the previous template set; keep a value the user chose by hand.
      setMaxPositionPct(DEFAULT_MAX_POSITION_PCT);
    }
    templateCapRef.current = templateCap;
    if (s.ruleConfig) setVisualRule(s.ruleConfig);
    if (universeMode === 'panel_quant') {
      setUniverseMode('explicit');
    }
  };

  const handleMarketSwitch = (mk: QuantMarket) => {
    const preset = MARKET_PRESETS[mk];
    if (!preset) return;
    setMarket(mk);
    setInitialCash(preset.defaultCash);
    setBenchmark(preset.benchmark);
    if (universeMode === 'panel_quant') {
      const opts = UNIVERSE_OPTIONS_BY_MARKET[mk === 'US' ? 'US' : 'CN'] || UNIVERSE_OPTIONS_BY_MARKET.CN;
      const validIds = new Set(opts.map((o) => o.id));
      setPanelQuant((prev) => ({
        ...prev,
        universeId: validIds.has(prev.universeId) ? prev.universeId : opts[0].id,
        portfolioMode: mk === 'US' ? prev.portfolioMode : 'long_only',
        minAmountWan: mk === 'US' ? Math.min(prev.minAmountWan, 500) : Math.max(prev.minAmountWan, 1000),
      }));
    }
    const stored = (summary?.items || [])
      .filter((it) => it.market === mk && it.freq === '1d' && it.symbol !== preset.benchmark)
      .map((it) => it.symbol);
    if (stored.length) {
      setSymbolsText(stored.slice(0, 3).join(', '));
    } else if (preset.defaultSymbols.length) {
      setSymbolsText(preset.defaultSymbols.join(', '));
    } else {
      setSymbolsText('');
    }
  };

  const handleImportWatchlistForMarket = () => {
    const key = market.toLowerCase() as 'cn' | 'us' | 'hk' | 'crypto';
    const list = watchlistSymbols[key] || [];
    if (!list.length) {
      onToast(t(`当前自选股池中暂无 ${market} 市场标的`, `No ${market} symbols found in current watchlist`));
      return;
    }
    setSymbolsText(list.slice(0, 8).join(', '));
    onToast(
      t(
        `已导入 ${Math.min(8, list.length)} 只 ${market} 自选股到回测标的池`,
        `Imported ${Math.min(8, list.length)} ${market} watchlist symbols into backtest pool`
      )
    );
  };

  const handleSaveStrategy = async () => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止保存或改写量化策略库`, `Saving strategies is disabled in Replay Mode (${cutoff})`));
      return;
    }
    const name = (strategyMode === 'visual' ? visualRule.name : strategyName).trim() || t('自定义量化策略', 'Custom Quant Strategy');
    setSavingStrategy(true);
    try {
      const res = await api.saveQuantStrategy({
        id: selectedStrategyId.startsWith('builtin_') ? undefined : selectedStrategyId,
        name,
        description: strategyDesc,
        mode: strategyMode,
        market,
        code: strategyCode,
        ruleConfig: strategyMode === 'visual' ? visualRule : null,
        cardRefs,
      });
      if (isReplayingRef.current) return;
      setSelectedStrategyId(res.strategy.id);
      const listRes = await api.listQuantStrategies();
      if (isReplayingRef.current) return;
      setStrategies(listRes.strategies || []);
      onToast(
        sanitizeUiJobText(
          t(`策略「${res.strategy.name}」已保存至本地 quant_data/strategies/`, `Strategy "${res.strategy.name}" saved to local quant_data/strategies/`)
        )
      );
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(sanitizeUiJobText(t(`保存策略失败：${err?.message || err}`, `Failed to save strategy: ${err?.message || err}`)));
    } finally {
      setSavingStrategy(false);
    }
  };

  const handleDeleteStrategy = async (id: string) => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止删除量化策略`, `Deleting strategies is disabled in Replay Mode (${cutoff})`));
      return;
    }
    try {
      await api.deleteQuantStrategy(id);
      if (isReplayingRef.current) return;
      const listRes = await api.listQuantStrategies();
      if (isReplayingRef.current) return;
      setStrategies(listRes.strategies || []);
      if (selectedStrategyId === id && listRes.strategies?.length) {
        handleSelectStrategy(listRes.strategies[0]);
      }
      onToast(t('策略已删除', 'Strategy deleted'));
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(sanitizeUiJobText(t(`删除策略失败：${err?.message || err}`, `Failed to delete strategy: ${err?.message || err}`)));
    }
  };

  const handlePublishCurrentStrategyToLive = async () => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下已静默发布实时盯盘策略操作`, `Publishing live signals is muted in Replay Mode (${cutoff})`));
      return;
    }
    const name = (strategyMode === 'visual' ? visualRule.name : strategyName).trim() || t('自定义策略指标', 'Custom Strategy Indicator');
    setPublishingLive(true);
    try {
      const res = await api.publishLiveStrategy({
        strategyId: selectedStrategyId,
        strategyName: name,
        description: strategyDesc,
        strategyMode,
        code: strategyCode,
        ruleConfig: strategyMode === 'visual' ? visualRule : null,
        setDefault: true,
      });
      if (isReplayingRef.current) return;
      if (res.strategy?.id) {
        try {
          localStorage.setItem('srw_active_live_strategy_id_v1', res.strategy.id);
        } catch {
          // ignore
        }
        window.dispatchEvent(new Event('srw-published-strategies-changed'));
      }
      const pub = await api.listPublishedStrategies().catch(() => null);
      if (isReplayingRef.current) return;
      if (pub?.allStrategies) setPublishedStrategies(pub.allStrategies);
      onToast(
        sanitizeUiJobText(
          t(
            `已将「${name}」提取为全市场盯盘 B/S 指标！打开任意股票 K 线或自选看板即可直接查看「策B / 策S」点位。`,
            `Published "${name}" as live B/S overlay! Open any stock K-line or Watchlist to inspect B/S signals.`
          )
        )
      );
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(sanitizeUiJobText(t(`提取实时策略指标失败：${err?.message || err}`, `Failed to publish live signals: ${err?.message || err}`)));
    } finally {
      setPublishingLive(false);
    }
  };

  const buildPanelQuantPayload = (researchWindow: { strategyFamilyId?: string; holdoutStartDate?: string } = {}) => {
    const tr = typeof tRef !== 'undefined' ? tRef.current : (zh: string) => zh;
    const isUs = market === 'US';
    const cleanWeights: Record<string, number> = {};
    for (const [k, v] of Object.entries(panelQuant.factorWeights || {})) {
      if (Number.isFinite(Number(v)) && Math.abs(Number(v)) > 0) cleanWeights[k] = Number(v);
    }
    if (!Object.keys(cleanWeights).length) cleanWeights.mom_20d = 1;
    const recovery = panelQuant.ddRecoverPct;
    if (recovery !== '' && (!Number.isFinite(recovery) || recovery < 0 || recovery > panelQuant.ddReduceTriggerPct)) {
      throw new Error(tr('回撤恢复线必须在 0% 与回撤降仓触发线之间', 'Drawdown recovery threshold must be between 0% and the drawdown trigger'));
    }
    const payload: QuantPanelRequest = {
      ...researchWindow,
      market: isUs ? 'US' : 'CN',
      universeMode: 'panel_quant',
      strategyMode: 'quant_multi_factor',
      symbols: [],
      universeId: panelQuant.universeId || (isUs ? 'us_sp500' : 'cn_hs300'),
      startDate,
      endDate: effectiveEndDate,
      ...(isReplaying && asOfDate ? { asOfDate } : {}),
      freq: '1d',
      adjust: adjust === 'none' ? 'none' : 'hfq',
      matchMode,
      initialCash,
      benchmark,
      strategyId: activePfTemplateId || selectedStrategyId || 'pf_custom',
      strategyName: strategyName.trim() || tr('私募多因子动态组合', 'Multi-Factor Dynamic Portfolio'),
      factorWeights: cleanWeights,
      filters: panelQuant.filters.filter((f) => f.field && Number.isFinite(f.value)),
      neutralizeIndustry: panelQuant.neutralizeIndustry,
      neutralizeSize: panelQuant.neutralizeSize,
      minFactorCoverage: panelQuant.minFactorCoverage,
      rebalanceSchedule: panelQuant.rebalanceSchedule,
      rebalanceDays: panelQuant.rebalanceDays,
      buyTopN: panelQuant.buyTopN,
      holdTopM: Math.max(panelQuant.buyTopN, panelQuant.holdTopM),
      driftBandPct: Math.max(0, panelQuant.driftBandPct / 100),
      allocator: panelQuant.allocator,
      volLookback: panelQuant.volLookback,
      maxPositionPct: Math.max(0.02, Math.min(1, panelQuant.maxPositionPct / 100)),
      maxSectorPct: Math.max(0.05, Math.min(1, panelQuant.maxSectorPct / 100)),
      maxGrossExposure: Math.max(0.1, Math.min(3, panelQuant.maxGrossExposurePct / 100)),
      ...(panelQuant.risk ? { risk: {
        ...panelQuant.risk,
        maxPositionPct: Math.max(0.02, Math.min(1, panelQuant.maxPositionPct / 100)),
        maxSectorPct: Math.max(0.05, Math.min(1, panelQuant.maxSectorPct / 100)),
        maxTotalExposurePct: Math.max(0.1, Math.min(3, panelQuant.maxGrossExposurePct / 100)),
      } } : {}),
      portfolioMode: isUs ? panelQuant.portfolioMode : 'long_only',
      maxAdvParticipation: Math.max(0, panelQuant.maxAdvParticipationPct / 100),
      impactCoeffBps: Math.max(0, panelQuant.impactCoeffBps),
      retryTtlDays: Math.max(0, Math.trunc(panelQuant.retryTtlDays)),
      excludeSt: panelQuant.excludeSt,
      minListDays: Math.max(0, Math.trunc(panelQuant.minListDays)),
      minPrice: Math.max(0, panelQuant.minPrice),
      maxPrice: Math.max(0, panelQuant.maxPrice),
      minAmountWan: Math.max(0, panelQuant.minAmountWan),
    };
    if (panelQuant.allocator === 'vol_target' || panelQuant.allocator === 'risk_parity') {
      payload.targetAnnualVol = Math.max(0.02, panelQuant.targetAnnualVolPct / 100);
    }
    if (panelQuant.allocator === 'fractional_kelly') {
      payload.kellyFraction = Math.max(0.05, Math.min(1, panelQuant.kellyFraction));
    }
    if (isUs && panelQuant.portfolioMode === 'long_short') {
      payload.longGross = Math.max(0.1, panelQuant.longGross);
      payload.shortGross = Math.max(0.1, panelQuant.shortGross);
      payload.shortBorrowAnnualRate = Math.max(0, panelQuant.shortBorrowAnnualRatePct / 100);
      payload.shortTopN = Math.max(1, panelQuant.shortTopN);
      payload.shortHoldTopM = Math.max(panelQuant.shortTopN, panelQuant.shortHoldTopM);
      payload.feeOverrides = { allowShort: true };
    }
    if (panelQuant.regimeMaWindow > 0) {
      payload.regimeMaWindow = panelQuant.regimeMaWindow;
      payload.regimeVolCap = Math.max(0.05, panelQuant.regimeVolCapPct / 100);
      payload.defensiveExposure = Math.max(0, Math.min(1, panelQuant.defensiveExposurePct / 100));
      if (panelQuant.defensiveSymbol.trim()) payload.defensiveSymbol = panelQuant.defensiveSymbol.trim();
    }
    if (!isUs && payload.universeId === 'cn_etf' && !payload.defensiveSymbol) {
      payload.feeOverrides = { sellStampDuty: 0 };
    }
    if (panelQuant.ddReduceTriggerPct > 0) {
      payload.ddReduceTriggerPct = panelQuant.ddReduceTriggerPct / 100;
      payload.ddReduceFactor = Math.max(0, Math.min(1, panelQuant.ddReduceFactor));
    }
    if (recovery !== '') payload.ddRecoverPct = recovery / 100;
    if (panelQuant.includeWalkForward) {
      payload.walkForward = {
        enabled: true,
        trainDays: wfTrainDays,
        testDays: wfTestDays,
        stepDays: wfStepDays,
        objective: wfObjective,
        ...(wfMinTrades > 0 ? { minTrades: wfMinTrades } : {}),
        enableCheckpoint: wfEnableCheckpoint,
      };
    }
    return payload;
  };

  const handleRunFactorIc = async () => {
    if (holdoutBlocked) {
      onToast(t('开发窗或家族状态禁止因子验证', 'Factor validation is blocked by current dev window or family status'));
      return;
    }
    if (!env?.available) {
      onToast(t('请先初始化 本地量化回测环境', 'Please initialize the local quant runtime first'));
      return;
    }
    const startReplaying = isReplayingRef.current;
    const startAsOf = normalizeBacktestPitDate(asOfDateRef.current);
    if (startReplaying && !startAsOf) {
      onToast(t('历史回溯态缺少有效截面日期，已阻止因子 IC 检验', 'Missing valid Replay cutoff date; Factor IC test blocked'));
      return;
    }
    setIcLoading(true);
    try {
      const payload = buildPanelQuantPayload(familySpec);
      const res = await api.runQuantFactorIc({ ...payload, forwardDays: icForwardDays, nQuantiles: 5 });
      if (
        startReplaying !== isReplayingRef.current ||
        (startReplaying && normalizeBacktestPitDate(asOfDateRef.current) !== startAsOf)
      ) {
        return;
      }
      if (startReplaying) {
        const resAny = res as any;
        const taggedRes = { ...resAny, _pitCutoff: startAsOf };
        const payloadEnd = normalizeBacktestPitDate(payload?.endDate);
        const respAsOf = normalizeBacktestPitDate(resAny?.asOfDate);
        if (!payloadEnd || payloadEnd > startAsOf || !respAsOf || respAsOf > startAsOf || !isIcResultAtOrBeforeCutoff(taggedRes, startAsOf)) {
          setIcResult(null);
          onToast(
            t(
              '因子 IC 检验结果包含晚于回溯截止日的样本或未经截面校验，已拦截展示',
              'Factor IC result contains post-cutoff or unverified samples; display blocked'
            )
          );
          return;
        }
        setIcResult(taggedRes);
      } else {
        setIcResult(res);
      }
      onToast(
        sanitizeUiJobText(
          t(
            `因子检验完成：Rank IC ${isFiniteQuantNumber(res.rankIcMean) ? res.rankIcMean.toFixed(4) : '-'} / ICIR ${isFiniteQuantNumber(res.rankIcir) ? res.rankIcir.toFixed(2) : '-'}`,
            `Factor test completed: Rank IC ${isFiniteQuantNumber(res.rankIcMean) ? res.rankIcMean.toFixed(4) : '-'} / ICIR ${isFiniteQuantNumber(res.rankIcir) ? res.rankIcir.toFixed(2) : '-'}`
          )
        )
      );
    } catch (err: any) {
      if (
        startReplaying !== isReplayingRef.current ||
        (startReplaying && normalizeBacktestPitDate(asOfDateRef.current) !== startAsOf)
      ) {
        return;
      }
      onToast(sanitizeUiJobText(t(`因子 IC 检验失败：${err?.message || err}`, `Factor IC test failed: ${err?.message || err}`)));
    } finally {
      setIcLoading(false);
    }
  };

  const handleRunWalkForward = async (researchWindow: { strategyFamilyId?: string; holdoutStartDate?: string } = {}) => {
    const tr = typeof tRef !== 'undefined' ? tRef.current : (zh: string) => zh;
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || tr('回溯中', 'Replaying');
      onToast(tr(`历史回溯态（${cutoff}）下已静默 Walk-Forward 滚动验证`, `Walk-Forward validation is muted in Replay Mode (${cutoff})`));
      return;
    }
    if (wfLaunchLock.current || wfPolling || !env?.available) return;
    wfLaunchLock.current = true;
    setLaunchingWf(true);
    setWfResult(null);
    setWfJob(null);
    setWfStatus('');
    try {
      const payload = buildPanelQuantPayload(researchWindow);
      const res = await api.startQuantWalkForward({
        ...payload,
        walkForward: {
          trainDays: wfTrainDays,
          testDays: wfTestDays,
          stepDays: wfStepDays,
          objective: wfObjective,
          ...(wfMinTrades > 0 ? { minTrades: wfMinTrades } : {}),
          enableCheckpoint: wfEnableCheckpoint,
        },
      });
      if (isReplayingRef.current) return;
      const wfId = res.job.meta?.wfId;
      if (typeof wfId !== 'string') throw new Error(tr('服务未返回 Walk-Forward 归档 ID', 'Server did not return Walk-Forward archive ID'));
      const target = { jobId: res.job.id, wfId };
      saveWalkForwardTarget(target);
      setWfTarget(target);
      setWfPolling(true);
      onJobStarted?.(res.job);
      onToast(tr('已启动 Walk-Forward 样本外滚动验证', 'Started Walk-Forward out-of-sample validation'));
    } catch (error) {
      if (isReplayingRef.current) return;
      onToast(
        sanitizeUiJobText(
          tr('启动 Walk-Forward 验证失败：', 'Failed to start Walk-Forward: ') + (error instanceof Error ? error.message : String(error))
        )
      );
    } finally {
      wfLaunchLock.current = false;
      setLaunchingWf(false);
    }
  };

  const buildScreenerSpec = () => {
    const tr = typeof tRef !== 'undefined' ? tRef.current : (zh: string) => zh;
    const replayActive = isReplayingRef.current;
    const replayCutoff = asOfDateRef.current;
    const effectiveMode: 'auto' | 'duckdb' | 'live' = replayActive ? 'duckdb' : scrSourceMode;
    const isLive = effectiveMode === 'live';
    const filters: HardFilterRule[] = [];
    const maxPe = optionalNumber(scrMaxPe);
    const maxPb = optionalNumber(scrMaxPb);
    const minRoe = optionalNumber(scrMinRoe);
    const minRevYoy = optionalNumber(scrMinRevYoy);
    if (maxPe != null) filters.push({ field: 'pe_ttm', op: '<=', value: maxPe }, { field: 'pe_ttm', op: '>', value: 0 });
    if (maxPb != null) filters.push({ field: 'pb_mrq', op: '<=', value: maxPb }, { field: 'pb_mrq', op: '>', value: 0 });
    if (minRoe != null) filters.push({ field: 'roe_pit', op: '>=', value: minRoe });
    if (minRevYoy != null) filters.push({ field: 'rev_yoy_pit', op: '>=', value: minRevYoy });
    if (scrRequireMaBull) filters.push({ field: 'ma_bull_score', op: '>=', value: 0.75 });
    const factorWeights = Object.fromEntries(Object.entries(scrFactorWeights).filter(([, weight]) => isFiniteQuantNumber(weight) && weight !== 0));
    const hasWeights = Object.keys(factorWeights).length > 0;
    const minAmountWan = optionalNumber(scrMinAmtWan) ?? (isLive ? (scrMarket === 'US' ? 1000 : 30000) : 0);
    const shared = {
      market: scrMarket,
      universeId: scrUniverseId,
      filters,
      excludeSt: scrExcludeSt,
      minPrice: optionalNumber(liveMinPrice),
      maxPrice: optionalNumber(liveMaxPrice),
      minAmountWan,
      minListDays: isLive ? undefined : optionalNumber(scrMinListDays),
      factorWeights: !isLive && hasWeights ? factorWeights : undefined,
      minFactorCoverage: !isLive && (effectiveMode === 'duckdb' || hasWeights) ? Number(hasWeights) : undefined,
      minRequired: effectiveMode === 'duckdb' ? 5 : undefined,
      neutralizeIndustry: !isLive && scrNeutralizeIndustry,
      neutralizeSize: !isLive && scrNeutralizeSize,
    };
    const live = isLive
      ? {
          minPct: optionalNumber(liveMinPct),
          maxPct: optionalNumber(liveMaxPct),
          minVolRatio: optionalNumber(liveMinVolRatio),
          industry: scrIndustry.trim() || undefined,
          strategyId: liveStrategyId || undefined,
          signalFilter: liveStrategyId ? liveSignalFilter : undefined,
          sortBy: liveSortBy,
          maxPages: liveMaxPages,
        }
      : undefined;
    const screen: QuantScreenerRequest & { replay?: boolean } = {
      ...shared,
      ...live,
      mode: effectiveMode,
      ...(replayActive && replayCutoff ? { asOfDate: replayCutoff, replay: true } : {}),
      limit: 40,
    };
    const omitted = [];
    if (live?.minPct != null || live?.maxPct != null) omitted.push(tr('盘中涨跌幅', 'intraday % change'));
    if ((live?.minVolRatio ?? 0) > 0) omitted.push(tr('实时量比', 'live volume ratio'));
    if (live?.industry) omitted.push(tr('行情行业关键词', 'quote industry keyword'));
    if (live?.strategyId) omitted.push(tr('实时策略 B/S 信号', 'live strategy B/S signals'));
    const transferNote = [
      omitted.length ? tr('未迁移', 'Not transferred: ') + omitted.join(tr('、', ', ')) : '',
      isLive
        ? tr('成交额下限沿用数值，改按历史近 5 日均额计算', 'Min turnover threshold kept, evaluated on historical 5D average')
        : '',
    ]
      .filter(Boolean)
      .join(tr('。', '. '));
    return { screen, shared, transferNote };
  };

  const handleRunLiveScreener = async () => {
    const replayActive = isReplayingRef.current;
    const replayCutoff = asOfDateRef.current;
    if (replayActive) {
      if (scrSourceMode === 'live' || scrSourceMode === 'auto') {
        screenReqIdRef.current += 1;
        setScrSourceMode('duckdb');
        setLiveScreening(false);
        setLiveScanMeta(null);
        onToast(t('历史回溯态下实时/智能自动扫描已静默，已切至本地历史时点模式', 'Live/Auto scan muted in Replay Mode; switched to local PIT mode'));
        return;
      }
      if (!replayCutoff) {
        onToast(t('历史回溯态缺少有效截面日期，已阻止扫描', 'Missing valid Replay cutoff date; scan blocked'));
        return;
      }
    }
    const reqId = ++screenReqIdRef.current;
    const startedReplaying = replayActive;
    const startedAsOfDate = replayCutoff;
    setLiveScreening(true);
    setLiveScanMeta(null);
    try {
      const { screen } = buildScreenerSpec();
      const payload: QuantScreenerRequest & { replay?: boolean } = replayActive
        ? { ...screen, mode: 'duckdb', asOfDate: replayCutoff!, replay: true }
        : screen;
      const result = await api.screenQuantFullMarket(payload);
      if (
        isScreenerResponseStale({
          reqId,
          currentReqId: screenReqIdRef.current,
          startedReplaying,
          currentReplaying: isReplayingRef.current,
          startedAsOfDate,
          currentAsOfDate: asOfDateRef.current,
        })
      ) {
        return;
      }
      if (startedReplaying && result.ok) {
        const startedCutoff = normalizeBacktestPitDate(startedAsOfDate);
        const actualAsOf = normalizeBacktestPitDate(result.asOfDate);
        if (!startedCutoff || !actualAsOf || actualAsOf > startedCutoff || result.dataSourceMode !== 'duckdb_pit') {
          setLiveScanMeta({
            ok: false,
            items: [],
            error: t('历史回溯选股返回截面缺失或晚于目标截止日，已拦截展示', 'Replay screener snapshot missing or past cutoff; display blocked'),
          });
          onToast(
            t(
              '历史回溯选股返回截面未通过 PIT 校验（缺少有效截面日或晚于截止日），已拦截展示',
              'Replay screener failed PIT check (missing or post-cutoff as-of date); blocked'
            )
          );
          return;
        }
      }
      setLiveScanMeta(result);
      if (!result.ok) {
        onToast(sanitizeUiJobText(result.error || t('选股执行失败', 'Screener execution failed')));
        return;
      }
      const mode =
        result.dataSourceMode === 'duckdb_pit'
          ? t('历史时点(PIT)', 'PIT')
          : t(`实时 ${result.pagesFetched ?? 0} 页`, `Live ${result.pagesFetched ?? 0}p`);
      onToast(
        sanitizeUiJobText(
          t(
            `[${scrMarket} · ${mode}] 扫描 ${result.totalPoolScanned ?? 0} 只，命中 ${result.matchedCount ?? result.items.length} 只${result.truncated ? '（行情覆盖不完整）' : ''}`,
            `[${scrMarket} · ${mode}] Scanned ${result.totalPoolScanned ?? 0}, matched ${result.matchedCount ?? result.items.length}${result.truncated ? ' (partial coverage)' : ''}`
          )
        )
      );
    } catch (error) {
      if (
        isScreenerResponseStale({
          reqId,
          currentReqId: screenReqIdRef.current,
          startedReplaying,
          currentReplaying: isReplayingRef.current,
          startedAsOfDate,
          currentAsOfDate: asOfDateRef.current,
        })
      ) {
        return;
      }
      const message = sanitizeUiJobText(
        t('全市场选股扫描失败：', 'Full-market screener failed: ') + (error instanceof Error ? error.message : String(error))
      );
      setLiveScanMeta({ ok: false, items: [], error: message });
      onToast(message);
    } finally {
      if (reqId === screenReqIdRef.current) {
        setLiveScreening(false);
      }
    }
  };

  const handleTransferScreenerRulesToPanelBacktest = () => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(
        t(
          `历史回溯态（${cutoff}）下已静默，禁止迁移实时选股规则至动态调仓回测`,
          `Muted in Replay Mode (${cutoff}); transferring live screener rules is disabled`
        )
      );
      return;
    }
    const { shared, transferNote } = buildScreenerSpec();
    const targetMarket = shared.market;
    setMarket(targetMarket);
    setBenchmark(targetMarket === 'US' ? 'SPY.US' : '000300.SH');
    setInitialCash(targetMarket === 'US' ? 100_000 : 1_000_000);
    setUniverseMode('panel_quant');
    setSymbolsText('');
    setStrategyName(targetMarket + t(' 多因子选股规则动态轮动', ' Multi-Factor Dynamic Rotation'));
    setStrategyDesc(
      t(
        '按历史每个调仓日重新计算选股。指数池按本地历史成分覆盖回放，口径随报告记录。',
        'Recomputes selection at each historical rebalance date. Index pools replay with local constituent coverage recorded in the report. '
      ) + transferNote
    );
    setPanelQuant((prev) => ({
      ...prev,
      universeId: shared.universeId,
      factorWeights: shared.factorWeights ?? { mom_20d: 1 },
      minFactorCoverage: shared.factorWeights ? 1 : 0,
      filters: shared.filters,
      neutralizeIndustry: shared.neutralizeIndustry,
      neutralizeSize: shared.neutralizeSize,
      excludeSt: shared.excludeSt,
      minListDays: shared.minListDays ?? 0,
      minPrice: shared.minPrice ?? 0,
      maxPrice: shared.maxPrice ?? 0,
      minAmountWan: shared.minAmountWan,
    }));
    setSubTab('workspace');
    onToast(t('已迁移筛选规则、因子权重与股票池。', 'Transferred filters, factor weights & universe. ') + transferNote);
  };

  const handleSyncSymbolsBatch = async (syms: string[], label: string) => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下已静默本地行情仓同步`, `Local market store sync is muted in Replay Mode (${cutoff})`));
      return;
    }
    if (!env?.available) {
      onToast(t('请先初始化 本地量化回测环境', 'Please initialize the local quant runtime first'));
      return;
    }
    try {
      const res = await api.startQuantDataSync({
        symbols: syms,
        market: 'CN',
        start: startDate,
        end: effectiveEndDate,
        freq: '1d',
      });
      if (isReplayingRef.current) return;
      setSyncJobId(res.job.id);
      onJobStarted?.(res.job);
      setSymbolsText(syms.join(', '));
      onToast(
        sanitizeUiJobText(
          t(
            `已启动「${label}」(${syms.length}只) 批量同步至本地行情仓，同步完成后可直接选股回测！`,
            `Started batch sync for "${label}" (${syms.length} symbols) into local market store!`
          )
        )
      );
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(sanitizeUiJobText(t(`启动批量同步失败：${err?.message || err}`, `Failed to start batch sync: ${err?.message || err}`)));
    }
  };

  const handleStartFundamentalsSync = async () => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下已静默财报季报同步`, `Fundamentals sync is muted in Replay Mode (${cutoff})`));
      return;
    }
    try {
      const res = await api.startQuantFundamentalsSync({ universeId: 'stored_cn', resume: true });
      if (isReplayingRef.current) return;
      setSyncJobId(res.job.id);
      setSubTab('data');
      onToast(
        t(
          `已启动批量财报季报同步（${sanitizeUiJobText(res.job.title)}），完成后返回即可使用披露ROE等财报因子选股`,
          `Started fundamentals sync (${sanitizeUiJobText(res.job.title)}). Return once complete to screen with PIT fundamentals.`
        )
      );
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(t(`启动财报同步失败：${sanitizeUiJobText(err?.message || String(err))}`, `Fundamentals sync failed: ${sanitizeUiJobText(err?.message || String(err))}`));
    }
  };

  const panelMode = universeMode === 'panel_quant';
  const useListedFullA = market === 'CN' && eventFullA && (universeMode === 'duckdb_all' || universeMode === 'screener');
  const scopeMarket = panelMode ? (market === 'US' ? 'US' : 'CN') : market.trim().toUpperCase();
  const selectedUniverse = panelMode
    ? (panelQuant.universeId || (scopeMarket === 'US' ? 'us_sp500' : 'cn_hs300')).trim().toLowerCase()
    : useListedFullA ? 'cn_all' : universeMode;
  const scopeUniverse = panelMode && selectedUniverse === 'all' ? 'duckdb_all' : selectedUniverse;
  const scopeMismatch =
    !!family &&
    (family.market.trim().toUpperCase() !== scopeMarket ||
      canonicalUniverseScopeId(family.universeId) !== canonicalUniverseScopeId(scopeUniverse));
  const holdoutBlocked = !!family && (scopeMismatch || family.status !== 'active' || effectiveEndDate >= family.holdoutStartDate);
  const familySpec = family ? { strategyFamilyId: family.strategyFamilyId, holdoutStartDate: family.holdoutStartDate } : {};

  const handleApplySweepCombo = useCallback(
    (params: Record<string, any>, runImmediately: boolean) => {
      if (!params || typeof params !== 'object') return;
      setUniverseMode('panel_quant');
      setPanelQuant((prev) => applySweepParamsToPanelQuant(prev, params));

      const summaryTxt = Object.entries(params)
        .map(([k, v]) => `${k}=${v}`)
        .join(' · ');

      if (!runImmediately) {
        onToast(tRef.current(`已将参数组合 (${summaryTxt}) 回填至策略工作区`, `Applied parameter set (${summaryTxt}) to Strategy Workspace`));
        return;
      }

      void (async () => {
        if (isReplayingRef.current) {
          onToast(tRef.current('历史回溯态下禁止发起实时完整回测', 'Full live backtests are disabled in Replay Mode'));
          return;
        }
        setLaunchingBt(true);
        try {
          const base = buildPanelQuantPayload(familySpec);
          const mergedSpec: Record<string, any> = {
            ...base,
            ...params,
            strategyName: `${base.strategyName || tRef.current('多因子组合', 'Multi-Factor Portfolio')} [${summaryTxt}]`,
          };
          if (mergedSpec.buyTopN != null && mergedSpec.holdTopM != null) {
            mergedSpec.holdTopM = Math.max(Number(mergedSpec.buyTopN), Number(mergedSpec.holdTopM));
          }
          const res = await api.startQuantBacktest(mergedSpec);
          if (isReplayingRef.current) return;
          setBtJobId(res.job.id);
          setBtJob({ ...res.job, result: null });
          setBtPollNotice('');
          onJobStarted?.(res.job);
          onToast(tRef.current(`已按扫参组合 (${summaryTxt}) 启动完整归档回测`, `Started archived backtest with sweep params (${summaryTxt})`));
        } catch (err: any) {
          onToast(
            tRef.current(
              `按扫参组合启动回测失败：${sanitizeUiJobText(err?.message || String(err))}`,
              `Failed to run sweep combo: ${sanitizeUiJobText(err?.message || String(err))}`
            )
          );
        } finally {
          setLaunchingBt(false);
        }
      })();
    },
    [buildPanelQuantPayload, familySpec, onJobStarted, onToast]
  );

  const handleRunBacktest = async (final = false) => {
    if (scopeMismatch) {
      onToast(t('当前市场/股票池与已选策略家族范围不一致', 'Current market/universe does not match selected strategy family scope'));
      return;
    }
    if (
      final &&
      (!family || family.unsealReservation || family.unsealHistory || startDate < family.holdoutStartDate || effectiveEndDate < startDate)
    ) {
      onToast(t('请选择该家族尚未使用的留出期，并核对起止日', 'Select an unused holdout window for this family and verify start/end dates'));
      return;
    }
    const researchWindow = final ? { ...familySpec, isFinalHoldoutUnseal: true } : familySpec;
    if (!final && holdoutBlocked) {
      onToast(t('该家族当前开发窗或迭代状态禁止继续回测', 'Current dev window or family status blocks further dev backtests'));
      return;
    }
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止启动实时回测任务`, `Live backtests are disabled in Replay Mode (${cutoff})`));
      return;
    }
    if (!env?.available) {
      onToast(t('请先初始化 本地量化回测环境', 'Please initialize the local quant runtime first'));
      return;
    }
    if (universeMode === 'panel_quant') {
      setLaunchingBt(true);
      try {
        const res = await api.startQuantBacktest({ ...buildPanelQuantPayload(), ...researchWindow });
        if (isReplayingRef.current) return;
        setBtJobId(res.job.id);
        setBtJob({ ...res.job, result: null });
        setBtPollNotice('');
        onJobStarted?.(res.job);
        onToast(
          t(
            `已启动私募多因子动态调仓回测：${sanitizeUiJobText(res.job.title)}`,
            `Started multi-factor dynamic backtest: ${sanitizeUiJobText(res.job.title)}`
          )
        );
      } catch (err: any) {
        if (isReplayingRef.current) return;
        onToast(
          t(
            `启动私募回测失败：${sanitizeUiJobText(err?.message || String(err))}`,
            `Failed to start dynamic backtest: ${sanitizeUiJobText(err?.message || String(err))}`
          )
        );
      } finally {
        setLaunchingBt(false);
      }
      return;
    }
    const syms = symbolsText
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!syms.length && universeMode === 'explicit') {
      onToast(
        t(
          '请至少输入或点选 1 个回测标的，或切换为「本地行情仓全库选股」/「私募多因子动态调仓」模式',
          'Enter or pick at least 1 symbol, or switch to All Local Store / Multi-Factor Panel Quant mode'
        )
      );
      return;
    }
    setLaunchingBt(true);
    try {
      const res = await api.startQuantBacktest({
        ...researchWindow,
        market,
        universeMode,
        ...(useListedFullA ? { universeId: 'cn_all', symbols: [] } : { symbols: syms }),
        screener:
          universeMode === 'screener'
            ? {
                enabled: true,
                topK: screenerTopK,
                rebalanceDays: screenerRebalDays,
                rankBy: screenerRankBy,
                requireMaBull: screenerRequireMaBull,
                pureRotation: screenerPureRotation,
                minAmountWan: screenerMinAmtWan,
                excludeSt: true,
              }
            : null,
        startDate,
        endDate: effectiveEndDate,
        freq,
        adjust,
        matchMode,
        initialCash,
        benchmark,
        strategyId: selectedStrategyId,
        strategyName: strategyMode === 'visual' ? visualRule.name : strategyName || t('自定义策略', 'Custom Strategy'),
        strategyMode,
        code: strategyCode,
        ruleConfig: strategyMode === 'visual' ? visualRule : null,
        cardRefs,
        risk: {
          maxPositionPct: Math.max(0.05, Math.min(1, maxPositionPct / 100)),
          maxTotalExposurePct: Math.max(0.1, Math.min(1, maxTotalExposurePct / 100)),
          maxSectorPct: maxSectorPct.trim() ? Math.max(0.05, Math.min(1, Number(maxSectorPct) / 100)) : null,
          maxDailyLossPct: maxDailyLossPct.trim() ? Math.max(0.005, Math.min(0.5, Number(maxDailyLossPct) / 100)) : null,
          rebalanceTolerance: rebalanceTolerancePct.trim()
            ? Math.max(0, Math.min(0.2, Number(rebalanceTolerancePct) / 100))
            : 0,
          stopLossPct: stopLossPct.trim() ? Number(stopLossPct) : null,
          takeProfitPct: takeProfitPct.trim() ? Number(takeProfitPct) : null,
          trailingAtrMult: trailingAtrMult.trim() ? Number(trailingAtrMult) : null,
          enableCard174Guard,
          enableSentimentCap,
        },
      });
      if (isReplayingRef.current) return;
      setBtJobId(res.job.id);
      setBtJob({ ...res.job, result: null });
      setBtPollNotice('');
      onJobStarted?.(res.job);
      onToast(
        t(`已启动多市场回测任务：${sanitizeUiJobText(res.job.title)}`, `Started multi-market backtest: ${sanitizeUiJobText(res.job.title)}`)
      );
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(t(`启动回测失败：${sanitizeUiJobText(err?.message || String(err))}`, `Failed to start backtest: ${sanitizeUiJobText(err?.message || String(err))}`));
    } finally {
      setLaunchingBt(false);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止取消实时量化任务`, `Cancelling live jobs is disabled in Replay Mode (${cutoff})`));
      return;
    }
    try {
      await api.cancelJob(jobId);
      if (isReplayingRef.current) return;
      onToast(t('已发送取消指令，正在安全终止子进程...', 'Cancel signal sent; safely terminating worker process...'));
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(t(`取消任务失败：${sanitizeUiJobText(err?.message || String(err))}`, `Failed to cancel job: ${sanitizeUiJobText(err?.message || String(err))}`));
    }
  };

  const handleStartSetup = async () => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止初始化本地量化环境`, `Environment setup is disabled in Replay Mode (${cutoff})`));
      return;
    }
    try {
      const res = await api.startQuantEnvSetup();
      if (isReplayingRef.current) return;
      setSetupJobId(res.job.id);
      onJobStarted?.(res.job);
      onToast(
        t(
          '已开始后台创建独立 .venv 并安装商业友好依赖 (MIT/Apache/BSD)...',
          'Started creating isolated .venv and installing permissive dependencies (MIT/Apache/BSD)...'
        )
      );
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(t(`初始化启动失败：${sanitizeUiJobText(err?.message || String(err))}`, `Setup launch failed: ${sanitizeUiJobText(err?.message || String(err))}`));
    }
  };

  const handleSaveCustomPython = async () => {
    if (isReplayingRef.current) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止保存或探测量化配置`, `Saving Python config is disabled in Replay Mode (${cutoff})`));
      return;
    }
    try {
      const next = await api.saveQuantConfig({ pythonPath: customPythonDraft.trim() });
      if (isReplayingRef.current) return;
      setEnv(next);
      onToast(
        next.available
          ? t(`Python 环境已切换并自检通过 (${next.pythonVersion})`, `Python runtime verified (${next.pythonVersion})`)
          : sanitizeUiJobText(next.reason) || t('已保存路径，但自检未通过', 'Path saved, but verification failed')
      );
      if (next.available) loadAllQuantState(false);
    } catch (err: any) {
      if (isReplayingRef.current) return;
      onToast(t(`保存 Python 路径失败：${sanitizeUiJobText(err?.message || String(err))}`, `Failed to save Python path: ${sanitizeUiJobText(err?.message || String(err))}`));
    }
  };

  const handleInspectRun = async (r: BacktestRunSummary) => {
    if (isReplayingRef.current && !isRunAtOrBeforeCutoff(r)) {
      const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
      onToast(t(`历史回溯态（${cutoff}）下禁止查看截面日之后的回测报告`, `Post-cutoff backtest reports are blocked in Replay Mode (${cutoff})`));
      return;
    }
    const startWorkspaceRoot = workspaceRootRef.current;
    try {
      const full = await api.getQuantRun(r.runId);
      if (startWorkspaceRoot !== workspaceRootRef.current) return;
      if (isReplayingRef.current && (!full || !isRunAtOrBeforeCutoff(full))) {
        const cutoff = asOfDateRef.current || t('回溯中', 'Replaying');
        onToast(t(`历史回溯态（${cutoff}）下已拦截截面日之后的回测报告`, `Blocked post-cutoff backtest report in Replay Mode (${cutoff})`));
        return;
      }
      setActiveRun(full);
      setSubTab('report');
    } catch (err: any) {
      if (startWorkspaceRoot !== workspaceRootRef.current || isReplayingRef.current) return;
      onToast(sanitizeUiJobText(t(`加载报告失败：${err?.message || err}`, `Failed to load report: ${err?.message || err}`)));
    }
  };

  const handleDeleteRun = async (runId: string) => {
    if (isReplayingRef.current) return;
    await api.deleteQuantRun(runId);
    if (isReplayingRef.current) return;
    setRuns((prev) => prev.filter((x) => x.runId !== runId));
    setCompareIds((prev) => prev.filter((x) => x !== runId));
    onToast(t('已删除该回测归档', 'Archived backtest run deleted'));
  };

  const toggleCompareId = (runId: string) => {
    setCompareIds((prev) => {
      if (prev.includes(runId)) return prev.filter((x) => x !== runId);
      if (prev.length >= 4) return [...prev.slice(1), runId];
      return [...prev, runId];
    });
  };

  const comparedRuns = visibleCompareIds
    .map((id) => compareDetails[id])
    .filter((r): r is BacktestResultFull => Boolean(r) && visibleCompareIds.includes(r.runId) && (!isReplaying || isRunAtOrBeforeCutoff(r)));

  const handleRefreshAll = () => {
    compareFetchBlockedKeysRef.current.clear();
    setCompareRefreshNonce((n) => n + 1);
    loadAllQuantState(false);
  };

  const btJobActive = isActiveJobStatus(btJob?.status);
  const setupJobActive = isActiveJobStatus(setupJob?.status);
  const isActiveRunVisible = Boolean(activeRun && (!isReplaying || isRunAtOrBeforeCutoff(activeRun)));

  return (
    <div className="scroll-page">
      <div className="cockpit-canvas" style={{ minWidth: 0 }}>
        <LabHeaderAndBanners
          loadingInit={loadingInit}
          env={env}
          summary={summary}
          strategiesCount={strategies.length}
          pitRunsCount={pitRuns.length}
          publishedStrategiesCount={publishedStrategies.length}
          subTab={subTab}
          setSubTab={setSubTab}
          activeRun={activeRun}
          isActiveRunVisible={isActiveRunVisible}
          isReplaying={isReplaying}
          asOfDate={asOfDate}
          holdoutBlocked={holdoutBlocked}
          liveScreening={liveScreening}
          launchingBt={launchingBt}
          btJob={btJob}
          btJobActive={btJobActive}
          runningBtLabel={runningBtLabel}
          syncJob={syncJob}
          syncJobActive={isActiveJobStatus(syncJob?.status)}
          setupJob={setupJob}
          setupJobActive={setupJobActive}
          showGuide={showGuide}
          setShowGuide={setShowGuide}
          customPythonDraft={customPythonDraft}
          setCustomPythonDraft={setCustomPythonDraft}
          sanitizeUiJobText={sanitizeUiJobText}
          onRunLiveScreener={handleRunLiveScreener}
          onRunBacktest={() => handleRunBacktest()}
          onCancelJob={handleCancelJob}
          onRefresh={handleRefreshAll}
          onStartSetup={handleStartSetup}
          onSaveCustomPython={handleSaveCustomPython}
        />

        {subTab === 'workspace' && !isReplaying && (
          <FamilyLedger
            key={workspaceRoot}
            family={family}
            select={setFamily}
            startFinal={() => handleRunBacktest(true)}
            scopeMismatch={scopeMismatch}
            canStartFinal={!scopeMismatch && !launchingBt && !!family && startDate >= family.holdoutStartDate && effectiveEndDate >= startDate}
            runs={runs}
            endDate={effectiveEndDate}
            market={scopeMarket}
            universe={scopeUniverse}
          />
        )}

        {subTab === 'workspace' && (
          <StrategyWorkspaceTab
            workspaceRoot={workspaceRoot}
            strategies={strategies}
            selectedStrategyId={selectedStrategyId}
            setSelectedStrategyId={setSelectedStrategyId}
            strategyName={strategyName}
            setStrategyName={setStrategyName}
            strategyDesc={strategyDesc}
            setStrategyDesc={setStrategyDesc}
            strategyMode={strategyMode}
            setStrategyMode={setStrategyMode}
            strategyCode={strategyCode}
            setStrategyCode={setStrategyCode}
            setCardRefs={setCardRefs}
            visualRule={visualRule}
            setVisualRule={setVisualRule}
            setCardModalOpen={setCardModalOpen}
            market={market}
            universeMode={universeMode}
            setUniverseMode={setUniverseMode}
            eventFullA={eventFullA}
            setEventFullA={setEventFullA}
            symbolsText={symbolsText}
            setSymbolsText={setSymbolsText}
            storedSymbolsForMarket={storedSymbolsForMarket}
            screenerTopK={screenerTopK}
            setScreenerTopK={setScreenerTopK}
            screenerRebalDays={screenerRebalDays}
            setScreenerRebalDays={setScreenerRebalDays}
            screenerRankBy={screenerRankBy}
            setScreenerRankBy={setScreenerRankBy}
            screenerRequireMaBull={screenerRequireMaBull}
            setScreenerRequireMaBull={setScreenerRequireMaBull}
            screenerPureRotation={screenerPureRotation}
            setScreenerPureRotation={setScreenerPureRotation}
            screenerMinAmtWan={screenerMinAmtWan}
            setScreenerMinAmtWan={setScreenerMinAmtWan}
            startDate={startDate}
            setStartDate={setStartDate}
            effectiveEndDate={effectiveEndDate}
            setEndDate={setEndDate}
            initialCash={initialCash}
            setInitialCash={setInitialCash}
            benchmark={benchmark}
            setBenchmark={setBenchmark}
            matchMode={matchMode}
            setMatchMode={setMatchMode}
            freq={freq}
            setFreq={setFreq}
            adjust={adjust}
            setAdjust={setAdjust}
            maxPositionPct={maxPositionPct}
            setMaxPositionPct={setMaxPositionPct}
            maxTotalExposurePct={maxTotalExposurePct}
            setMaxTotalExposurePct={setMaxTotalExposurePct}
            maxSectorPct={maxSectorPct}
            setMaxSectorPct={setMaxSectorPct}
            maxDailyLossPct={maxDailyLossPct}
            setMaxDailyLossPct={setMaxDailyLossPct}
            rebalanceTolerancePct={rebalanceTolerancePct}
            setRebalanceTolerancePct={setRebalanceTolerancePct}
            stopLossPct={stopLossPct}
            setStopLossPct={setStopLossPct}
            takeProfitPct={takeProfitPct}
            setTakeProfitPct={setTakeProfitPct}
            trailingAtrMult={trailingAtrMult}
            setTrailingAtrMult={setTrailingAtrMult}
            enableCard174Guard={enableCard174Guard}
            setEnableCard174Guard={setEnableCard174Guard}
            enableSentimentCap={enableSentimentCap}
            setEnableSentimentCap={setEnableSentimentCap}
            publishingLive={publishingLive}
            savingStrategy={savingStrategy}
            pfTemplates={pfTemplates}
            pfFactors={pfFactors}
            factorMetaMap={factorMetaMap}
            activePfTemplateId={activePfTemplateId}
            panelQuant={panelQuant}
            setPanelQuant={setPanelQuant}
            factorToAdd={factorToAdd}
            setFactorToAdd={setFactorToAdd}
            universeStatsMap={universeStatsMap}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
            normalizedReplayCutoff={normalizedReplayCutoff}
            holdoutBlocked={holdoutBlocked}
            family={family}
            familySpec={familySpec}
            env={env}
            icLoading={icLoading}
            icResult={icResult}
            setIcResult={setIcResult}
            icForwardDays={icForwardDays}
            setIcForwardDays={setIcForwardDays}
            wfTrainDays={wfTrainDays}
            setWfTrainDays={setWfTrainDays}
            wfTestDays={wfTestDays}
            setWfTestDays={setWfTestDays}
            wfStepDays={wfStepDays}
            setWfStepDays={setWfStepDays}
            wfObjective={wfObjective}
            setWfObjective={setWfObjective}
            wfMinTrades={wfMinTrades}
            setWfMinTrades={setWfMinTrades}
            wfEnableCheckpoint={wfEnableCheckpoint}
            setWfEnableCheckpoint={setWfEnableCheckpoint}
            wfTarget={wfTarget}
            wfPolling={wfPolling}
            launchingWf={launchingWf}
            wfStatus={wfStatus}
            wfJob={wfJob}
            wfResult={wfResult}
            setWfResult={setWfResult}
            launchingBt={launchingBt}
            btJob={btJob}
            btJobId={btJobId}
            btJobActive={btJobActive}
            btPollNotice={btPollNotice}
            runningBtLabel={runningBtLabel}
            setSubTab={setSubTab}
            sanitizeUiJobText={sanitizeUiJobText}
            onSelectStrategy={handleSelectStrategy}
            onDeleteStrategy={handleDeleteStrategy}
            onMarketSwitch={handleMarketSwitch}
            onSyncSymbolsBatch={handleSyncSymbolsBatch}
            onImportWatchlistForMarket={handleImportWatchlistForMarket}
            onPublishCurrentStrategyToLive={handlePublishCurrentStrategyToLive}
            onSaveStrategy={handleSaveStrategy}
            onCancelJob={handleCancelJob}
            onLoadPrivateFundTemplate={loadPrivateFundTemplate}
            onRunFactorIc={handleRunFactorIc}
            onRunWalkForward={handleRunWalkForward}
            onRunBacktest={() => handleRunBacktest()}
            buildPanelPayload={buildPanelQuantPayload}
            onToast={onToast}
          />
        )}

        {subTab === 'screener' && (
          <ScreenerTab
            workspaceRoot={workspaceRoot}
            isReplaying={isReplaying}
            isReplayingRef={isReplayingRef}
            asOfDate={asOfDate}
            asOfDateRef={asOfDateRef}
            normalizedReplayCutoff={normalizedReplayCutoff}
            researchInstaller={researchInstaller}
            defaultCnLivePages={defaultCnLivePages}
            scrMarket={scrMarket}
            setScrMarket={setScrMarket}
            scrSourceMode={scrSourceMode}
            setScrSourceMode={setScrSourceMode}
            effectiveScrSourceMode={effectiveScrSourceMode}
            scrUniverseId={scrUniverseId}
            setScrUniverseId={setScrUniverseId}
            scrFactorWeights={scrFactorWeights}
            setScrFactorWeights={setScrFactorWeights}
            scrFactorToAdd={scrFactorToAdd}
            setScrFactorToAdd={setScrFactorToAdd}
            scrNeutralizeIndustry={scrNeutralizeIndustry}
            setScrNeutralizeIndustry={setScrNeutralizeIndustry}
            scrNeutralizeSize={scrNeutralizeSize}
            setScrNeutralizeSize={setScrNeutralizeSize}
            scrMaxPe={scrMaxPe}
            setScrMaxPe={setScrMaxPe}
            scrMaxPb={scrMaxPb}
            setScrMaxPb={setScrMaxPb}
            scrMinRoe={scrMinRoe}
            setScrMinRoe={setScrMinRoe}
            scrMinRevYoy={scrMinRevYoy}
            setScrMinRevYoy={setScrMinRevYoy}
            scrIndustry={scrIndustry}
            setScrIndustry={setScrIndustry}
            scrRequireMaBull={scrRequireMaBull}
            setScrRequireMaBull={setScrRequireMaBull}
            scrExcludeSt={scrExcludeSt}
            setScrExcludeSt={setScrExcludeSt}
            scrMinListDays={scrMinListDays}
            setScrMinListDays={setScrMinListDays}
            scrMinAmtWan={scrMinAmtWan}
            setScrMinAmtWan={setScrMinAmtWan}
            liveMinPrice={liveMinPrice}
            setLiveMinPrice={setLiveMinPrice}
            liveMaxPrice={liveMaxPrice}
            setLiveMaxPrice={setLiveMaxPrice}
            liveMinPct={liveMinPct}
            setLiveMinPct={setLiveMinPct}
            liveMaxPct={liveMaxPct}
            setLiveMaxPct={setLiveMaxPct}
            liveMinVolRatio={liveMinVolRatio}
            setLiveMinVolRatio={setLiveMinVolRatio}
            liveSortBy={liveSortBy}
            setLiveSortBy={setLiveSortBy}
            liveStrategyId={liveStrategyId}
            setLiveStrategyId={setLiveStrategyId}
            liveSignalFilter={liveSignalFilter}
            setLiveSignalFilter={setLiveSignalFilter}
            liveMaxPages={liveMaxPages}
            setLiveMaxPages={setLiveMaxPages}
            liveScreening={liveScreening}
            setLiveScreening={setLiveScreening}
            safeLiveScanMeta={safeLiveScanMeta}
            setLiveScanMeta={setLiveScanMeta}
            liveScreenedItems={liveScreenedItems}
            publishedStrategies={publishedStrategies}
            pfFactors={pfFactors}
            factorMetaMap={factorMetaMap}
            canComputeScreenerForwardReturns={canComputeScreenerForwardReturns}
            showForwardReturnsEffective={showForwardReturnsEffective}
            setShowScreenerForwardReturns={setShowScreenerForwardReturns}
            loadingForwardReturns={loadingForwardReturns}
            forwardReturnMap={forwardReturnMap}
            screenReqIdRef={screenReqIdRef}
            buildScreenerSharedSpec={() => buildScreenerSpec().shared}
            sanitizeUiJobText={sanitizeUiJobText}
            onRunLiveScreener={handleRunLiveScreener}
            onTransferScreenerRulesToPanelBacktest={handleTransferScreenerRulesToPanelBacktest}
            onOpenFullscreenStock={onOpenFullscreenStock}
            onStartFundamentalsSync={handleStartFundamentalsSync}
            onToast={onToast}
          />
        )}

        {subTab === 'report' &&
          (isReplaying && activeRun && !isRunAtOrBeforeCutoff(activeRun) ? (
            <section className="cockpit-sheet" style={{ padding: 16 }}>
              <ReplayMuteNotice moduleName={t('历史回测归档', 'Historical Backtest Archive')} />
            </section>
          ) : (
            <BacktestReportView
              run={activeRun}
              onPromotedRun={async (id) => {
                const root = workspaceRootRef.current;
                try {
                  const [report, list] = await Promise.all([api.getQuantRun(id), api.listQuantRuns()]);
                  if (root !== workspaceRootRef.current || isReplayingRef.current) return;
                  setRuns(list.runs);
                  setActiveRun(report);
                  setSubTab('report');
                } catch (err) {
                  onToast(String(err));
                }
              }}
              onOpenEntity={onOpenEntity}
              onToast={onToast}
            />
          ))}

        {subTab === 'compare' && (
          <CompareRunsTab
            comparedRuns={comparedRuns}
            pitRuns={pitRuns}
            visibleCompareIds={visibleCompareIds}
            loadingCompare={loadingCompare}
            isReplaying={isReplaying}
            onToggleCompareId={toggleCompareId}
            onInspectRun={handleInspectRun}
            onDeleteRun={handleDeleteRun}
          />
        )}

        {subTab === 'sweep' && (
          <ParamSweepPanel
            basePayloadBuilder={() => buildPanelQuantPayload(familySpec)}
            envAvailable={Boolean(env?.available)}
            isReplaying={isReplaying}
            onApplyAndRunCombo={handleApplySweepCombo}
            onToast={onToast}
          />
        )}

        {subTab === 'data' && (
          <DataWarehouseTab
            isReplaying={isReplaying}
            env={env}
            summary={summary}
            syncJob={syncJob}
            watchlistSymbols={watchlistSymbols}
            onSyncJobStarted={(jid) => setSyncJobId(jid)}
            onCancelJob={handleCancelJob}
            onDataDirSaved={(next) => setEnv(next)}
            onRefresh={handleRefreshAll}
            onToast={onToast}
          />
        )}
      </div>

      <CardToStrategyModal
        open={cardModalOpen}
        cards={workspace.methodology.cards}
        market={market}
        provider={(aiConfig?.provider as AiProvider | undefined) || undefined}
        onClose={() => setCardModalOpen(false)}
        onGenerated={(draft) => {
          setSelectedStrategyId('');
          setStrategyMode('python');
          setStrategyName(draft.name);
          setStrategyDesc(draft.description);
          setCardRefs(draft.cardRefs);
          setStrategyCode(draft.code);
        }}
        onToast={onToast}
      />
    </div>
  );
};
