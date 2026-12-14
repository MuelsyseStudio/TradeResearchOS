import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clock,
  FolderInput,
  Globe,
  Inbox,
  Loader2,
  Moon,
  Radio,
  RefreshCw,
} from 'lucide-react';
import { api } from '../api';
import { XueqiuHubPanel } from '../components/XueqiuHubPanel';
import { useEventStreamStatus, useSseEvent } from '../contexts/EventStreamContext';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import type {
  AiProvider,
  CatalystValuationEstimateResult,
  CatalystValuationModelType,
  EveningBoardResponse,
  EveningEventCard,
  IntelBatchRecord,
  IntelCandidateItem,
  IntelHubConfig,
  IntelHubOverviewResponse,
  IntelRawItem,
  IntelRoute,
  IntelZsxqGroupConfig,
  VaultScanResponse,
} from '../types';
import { toSafeExternalHref } from '../utils/safeUrl';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';
import { EveningCatalystBoardPanel } from './intel-hub/EveningCatalystBoardPanel';
import {
  extractCommittedKbIdsFromReceipt,
  filterEveningBoardForReplay,
  filterOverviewBatchesForReplay,
  IS_PERSONAL_COMPANION_ENABLED,
  todayLocalIso,
  VALUATION_MODEL_META,
  type EveningDirectionFilter,
  type ExtractMode,
  type IntelHubPageProps,
  type IntelSubTab,
} from './intel-hub/intelHubHelpers';
import { inlineCardPayload, inlineConflictPayload } from './intel-hub/inlineHandoff';
import { IntelInboxPanel } from './intel-hub/IntelInboxPanel';
import { IntelSourcesPanel } from './intel-hub/IntelSourcesPanel';
import { IntelSchedulePanel, IntelVaultImportPanel } from './intel-hub/IntelVaultSchedulePanel';

export type { IntelHubPageProps };

export const IntelHubPage: React.FC<IntelHubPageProps> = ({
  aiConfig,
  recentIntelJob,
  eveningBoardNav,
  onConsumeEveningBoardNav,
  onJumpToDailyReview,
  onJobStarted,
  onJobFinished,
  onOpenAiSettings,
  onRequestMutation,
  onImportToDailyReview,
  onPendingCountChange,
  onToast,
}) => {
  const { t, lang } = useI18n();
  const { asOfDate, isReplaying } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;

  const [subTab, setSubTab] = useState<IntelSubTab>(() => {
    try {
      if (typeof window !== 'undefined') {
        const sp = new URLSearchParams(window.location.search);
        if (sp.get('xqClip') === '1') return 'xueqiu';
        if (sp.get('sub') === 'evening_board') return 'evening_board';
      }
    } catch {
      // ignore
    }
    return 'inbox';
  });
  const [overview, setOverview] = useState<IntelHubOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Inbox controls + Multi-select Batch Diff Commit
  const [selectedBatchId, setSelectedBatchId] = useState<string>('');
  const [selectedCids, setSelectedCids] = useState<string[]>([]);
  const [showPendingQueue, setShowPendingQueue] = useState(false);
  const [focusCandidate, setFocusCandidate] = useState<string | null>(null);
  useEffect(() => {
    setSelectedCids([]);
  }, [selectedBatchId]);
  useEffect(() => {
    const row = focusCandidate ? document.getElementById(focusCandidate) : null;
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center' });
      setFocusCandidate(null);
    }
  }, [focusCandidate, selectedBatchId]);
  const [candFilter, setCandFilter] = useState<'all' | 'pending' | 'cognition' | 'methodology'>('all');
  const [candSearch, setCandSearch] = useState<string>('');
  const deferredCandSearch = useDeferredValue(candSearch);
  const [rawChannelFilter, setRawChannelFilter] = useState<string>('all');
  const [showDiscarded, setShowDiscarded] = useState(false);
  const [showRawItems, setShowRawItems] = useState(false);
  const [batchDismissing, setBatchDismissing] = useState(false);

  // Local Vault Batch Importer state
  const [vaultDirPath, setVaultDirPath] = useState('');
  const [vaultMode, setVaultMode] = useState<'auto' | 'cognition' | 'methodology' | 'both'>('auto');
  const [vaultExtractMode, setVaultExtractMode] = useState<ExtractMode>('fast_ai');
  const [scanningVault, setScanningVault] = useState(false);
  const [vaultScan, setVaultScan] = useState<VaultScanResponse | null>(null);
  const [selectedVaultFiles, setSelectedVaultFiles] = useState<string[]>([]);

  // Run pipeline controls
  const [provider, setProvider] = useState<AiProvider>(aiConfig?.provider || 'codex_cli');
  const [intelExtractMode, setIntelExtractMode] = useState<ExtractMode>('fast_ai');
  const [lookbackDays, setLookbackDays] = useState<number>(1);
  const [syncWechatFirst, setSyncWechatFirst] = useState(false);
  const [ignoreWatermarks, setIgnoreWatermarks] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [jobStage, setJobStage] = useState<string>('');

  // Source discovery / interactive state
  const [probingZsxq, setProbingZsxq] = useState(false);
  const [zsxqProbeMsg, setZsxqProbeMsg] = useState<string>('');
  const [allProbedZsxq, setAllProbedZsxq] = useState<IntelZsxqGroupConfig[] | null>(null);

  const [wechatDirInput, setWechatDirInput] = useState('');
  const [syncingWechat, setSyncingWechat] = useState(false);
  const [launchingWechatUi, setLaunchingWechatUi] = useState(false);

  // Add Local Folder form
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderPath, setNewFolderPath] = useState('');
  const [newFolderKeyword, setNewFolderKeyword] = useState('');
  const [newFolderRoute, setNewFolderRoute] = useState<IntelRoute>('cognition');

  // Add Custom RSS form
  const [newRssName, setNewRssName] = useState('');
  const [newRssUrl, setNewRssUrl] = useState('');
  const [newRssRoute] = useState<IntelRoute>('cognition');

  // Single URL Quick Fetch
  const [quickUrl, setQuickUrl] = useState('');
  const [quickUrlRoute, setQuickUrlRoute] = useState<IntelRoute>('cognition');
  const [fetchingUrl, setFetchingUrl] = useState(false);

  // Inline HLG Handoff JSON paste-back import state
  const [handoffTaskStateMap, setHandoffTaskStateMap] = useState<Record<string, any>>({});
  const [expandedHandoffKey, setExpandedHandoffKey] = useState<string | null>(null);
  const [handoffImportText, setHandoffImportText] = useState<string>('');
  const [handoffSelectedBatchId, setHandoffSelectedBatchId] = useState<string>('');
  const [handoffImportingKey, setHandoffImportingKey] = useState<string | null>(null);
  const [handoffCommittedKeys, setHandoffCommittedKeys] = useState<Record<string, boolean>>({});

  // Evening Pricing Board state
  const [eveningDate, setEveningDate] = useState<string>(() => {
    try {
      if (typeof window !== 'undefined') {
        const d = new URLSearchParams(window.location.search).get('date');
        if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
      }
    } catch {
      // ignore
    }
    return todayLocalIso();
  });
  const eveningDateRef = useRef(eveningDate);
  eveningDateRef.current = eveningDate;

  const [eveningBoard, setEveningBoard] = useState<EveningBoardResponse | null>(null);
  const [loadingEveningBoard, setLoadingEveningBoard] = useState(false);
  const [refreshingCatalyst, setRefreshingCatalyst] = useState(false);
  const [generatingEveningBoard, setGeneratingEveningBoard] = useState(false);
  const [exportingEveningHtml, setExportingEveningHtml] = useState(false);
  const [stagingCardId, setStagingCardId] = useState<string | null>(null);
  const [eveningDirectionFilter, setEveningDirectionFilter] = useState<EveningDirectionFilter>('all');
  const [sseCatalystNotice, setSseCatalystNotice] = useState<{ date: string; stage: string; ts?: string } | null>(null);
  const lastHandledEveningNavRef = useRef<number>(0);

  // S5-07: Request sequence & AbortController guards against cross-day/batch race conditions
  const overviewSeqRef = useRef(0);
  const eveningBoardSeqRef = useRef(0);
  const eveningBoardAbortRef = useRef<AbortController | null>(null);
  const catalystRefreshSeqRef = useRef(0);
  const valuationSeqRef = useRef(0);
  const valuationAbortRef = useRef<AbortController | null>(null);

  // Interactive 4-Archetype 3-Scenario Valuation Calculator state
  const [calcModelType, setCalcModelType] = useState<CatalystValuationModelType>('order_capacity');
  const [calcStockName, setCalcStockName] = useState<string>(() => (lang === 'en' ? 'Sample Stock' : '示例标的'));
  const [calcStockCode, setCalcStockCode] = useState<string>('');
  const [calcBaseCapYi, setCalcBaseCapYi] = useState<number>(VALUATION_MODEL_META.order_capacity.defaultBaseCapYi);
  const [calcParams, setCalcParams] = useState<Record<string, number>>({ ...VALUATION_MODEL_META.order_capacity.defaultParams });
  const [calcDisclosedFacts, setCalcDisclosedFacts] = useState<string[]>(() => [
    ...(lang === 'en' ? VALUATION_MODEL_META.order_capacity.defaultFactsEn : VALUATION_MODEL_META.order_capacity.defaultFactsZh),
  ]);
  const [newFactInput, setNewFactInput] = useState<string>('');
  const [calcEstimate, setCalcEstimate] = useState<CatalystValuationEstimateResult | null>(null);
  const [calcLoading, setCalcLoading] = useState<boolean>(false);
  const [calcError, setCalcError] = useState<string | null>(null);
  const calcContainerRef = useRef<HTMLDivElement | null>(null);

  // S5-08: Clamp eveningDate <= asOfDate & clear live SSE notices when entering/updating historical replay
  useEffect(() => {
    if (isReplaying && asOfDate) {
      setSseCatalystNotice(null);
      setSelectedCids([]);
      setEveningDate((prev) => (prev > asOfDate ? asOfDate : prev));
    }
  }, [isReplaying, asOfDate]);

  // Cross-page jump from LedgerPage to Evening Board
  useEffect(() => {
    if (eveningBoardNav && eveningBoardNav.nonce !== lastHandledEveningNavRef.current) {
      lastHandledEveningNavRef.current = eveningBoardNav.nonce;
      if (eveningBoardNav.date && /^\d{4}-\d{2}-\d{2}$/.test(eveningBoardNav.date)) {
        const clamped = isReplayingRef.current && asOfDateRef.current && eveningBoardNav.date > asOfDateRef.current
          ? asOfDateRef.current
          : eveningBoardNav.date;
        setEveningDate(clamped);
      }
      setSubTab('evening_board');
      onConsumeEveningBoardNav?.();
    }
  }, [eveningBoardNav, onConsumeEveningBoardNav]);

  const loadEveningBoard = useCallback(
    async (targetDate: string) => {
      eveningBoardAbortRef.current?.abort();
      const ctrl = new AbortController();
      eveningBoardAbortRef.current = ctrl;
      const seq = ++eveningBoardSeqRef.current;
      const effectiveDate =
        isReplayingRef.current && asOfDateRef.current && targetDate > asOfDateRef.current
          ? asOfDateRef.current
          : targetDate;
      setLoadingEveningBoard(true);
      try {
        const res = await api.getEveningBoard(effectiveDate, undefined, ctrl.signal);
        if (ctrl.signal.aborted || seq !== eveningBoardSeqRef.current) return;
        setEveningBoard(filterEveningBoardForReplay(res, isReplayingRef.current, asOfDateRef.current));
      } catch (err: any) {
        if (ctrl.signal.aborted || err?.name === 'AbortError' || seq !== eveningBoardSeqRef.current) return;
        onToast(
          t(
            `加载晚间定价看板失败：${sanitizeDisplayText(err.message)}`,
            `Failed to load evening pricing board: ${sanitizeDisplayText(err.message)}`
          ),
          'error'
        );
      } finally {
        if (seq === eveningBoardSeqRef.current) {
          setLoadingEveningBoard(false);
        }
      }
    },
    [onToast, t]
  );

  useEffect(() => {
    if (subTab === 'evening_board') {
      const effectiveDate = isReplaying && asOfDate && eveningDate > asOfDate ? asOfDate : eveningDate;
      void loadEveningBoard(effectiveDate);
    }
    return () => {
      eveningBoardAbortRef.current?.abort();
    };
  }, [subTab, eveningDate, isReplaying, asOfDate, loadEveningBoard]);

  // Listen for SSE catalyst_pool_ready notice (muted during historical replay)
  useSseEvent(
    'pipeline_update',
    (payload) => {
      if (isReplayingRef.current) return;
      const ready = (payload?.summary as any)?.catalystPoolReady;
      if (!ready || !ready.date) return;
      const noticeDate = String(ready.date);
      if (asOfDateRef.current && noticeDate > asOfDateRef.current) return;
      setSseCatalystNotice({
        date: noticeDate,
        stage: String(ready.stage || 'evening_complete'),
        ts: String(ready.ts || ''),
      });
    },
    !isReplaying
  );

  // S5-07: Guarded against cross-day switches while catalyst refresh is in-flight
  const handleRefreshEveningCatalyst = async () => {
    if (isReplayingRef.current) {
      onToast(
        t(
          `历史回溯态（${asOfDateRef.current || ''}）下禁止刷新实时催化池`,
          `Live catalyst pool refresh is blocked during replay (${asOfDateRef.current || ''})`
        ),
        'warning'
      );
      return;
    }
    const targetDate = eveningDateRef.current;
    const refreshSeq = ++catalystRefreshSeqRef.current;
    eveningBoardAbortRef.current?.abort();
    setRefreshingCatalyst(true);
    try {
      const poolRes = await api.refreshCatalystPool({ date: targetDate, force: true });
      if (
        refreshSeq !== catalystRefreshSeqRef.current ||
        eveningDateRef.current !== targetDate ||
        isReplayingRef.current
      ) {
        return;
      }
      setSseCatalystNotice(null);
      await loadEveningBoard(targetDate);
      if (refreshSeq !== catalystRefreshSeqRef.current || eveningDateRef.current !== targetDate) return;
      const stageLabel =
        poolRes.stage === 'evening_complete'
          ? t('晚间完整版（含归档催化）', 'Evening Complete')
          : t('盘后初版（实时电报+公告）', 'Post-Close Preliminary');
      const cnt = poolRes.clusters?.length ?? poolRes.summary?.clusterCount ?? 0;
      onToast(
        t(
          `催化池已增量刷新（${targetDate} · ${stageLabel} · ${cnt} 簇）`,
          `Catalyst pool refreshed (${targetDate} · ${stageLabel} · ${cnt} clusters)`
        ),
        'success'
      );
    } catch (err: any) {
      if (refreshSeq !== catalystRefreshSeqRef.current) return;
      onToast(
        t(
          `刷新催化池失败：${sanitizeDisplayText(err.message)}`,
          `Failed to refresh catalyst pool: ${sanitizeDisplayText(err.message)}`
        ),
        'error'
      );
    } finally {
      if (refreshSeq === catalystRefreshSeqRef.current) {
        setRefreshingCatalyst(false);
      }
    }
  };

  // S5-07: Guarded with eveningBoardSeqRef & targetDate check
  const handleGenerateEveningBoard = async () => {
    if (isReplayingRef.current) {
      onToast(
        t(
          `历史回溯态（${asOfDateRef.current || ''}）下禁止生成实时晚间定价看板`,
          `Live pricing board generation is blocked during replay (${asOfDateRef.current || ''})`
        ),
        'warning'
      );
      return;
    }
    const targetDate = eveningDateRef.current;
    eveningBoardAbortRef.current?.abort();
    const seq = ++eveningBoardSeqRef.current;
    setGeneratingEveningBoard(true);
    try {
      const res = await api.generateEveningBoard({ date: targetDate, provider });
      if (seq !== eveningBoardSeqRef.current || eveningDateRef.current !== targetDate || isReplayingRef.current) return;
      setEveningBoard(filterEveningBoardForReplay(res, isReplayingRef.current, asOfDateRef.current));
      setSseCatalystNotice(null);
      onToast(
        t(
          `已生成 ${targetDate} 晚间定价看板（共 ${res.eventCards?.length || 0} 张事件卡）`,
          `Generated ${targetDate} evening pricing board (${res.eventCards?.length || 0} event cards)`
        ),
        'success'
      );
    } catch (err: any) {
      if (seq !== eveningBoardSeqRef.current) return;
      onToast(
        t(
          `生成晚间定价看板失败：${sanitizeDisplayText(err.message)}`,
          `Failed to generate evening pricing board: ${sanitizeDisplayText(err.message)}`
        ),
        'error'
      );
    } finally {
      if (seq === eveningBoardSeqRef.current) {
        setGeneratingEveningBoard(false);
      }
    }
  };

  const handleExportEveningHtml = async (saveToDisk = false) => {
    if (!displayedEveningBoard) return;
    setExportingEveningHtml(true);
    try {
      const isDarkUi =
        typeof document !== 'undefined' &&
        (document.documentElement.dataset.theme === 'dark' || document.documentElement.dataset.uiTheme === 'tv_dark');
      const res = await api.exportBriefHtml({
        kind: 'evening_sentiment',
        payload: displayedEveningBoard,
        saveToDisk,
        theme: isDarkUi ? 'dark' : 'light',
      });
      if (saveToDisk) {
        onToast(
          t(
            `已保存晚间看板 HTML 至本地：${res.fileName || '复盘简报HTML/'}`,
            `Saved evening board HTML locally: ${res.fileName || 'BriefsHTML/'}`
          ),
          'success'
        );
      } else if (res.html) {
        const blob = new Blob([res.html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = res.fileName || `${eveningDate}_evening_pricing_board.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        onToast(
          t(`已导出零外链独立 HTML：${a.download}`, `Exported standalone HTML: ${a.download}`),
          'success'
        );
      }
    } catch (err: any) {
      onToast(
        t(
          `导出独立 HTML 失败：${sanitizeDisplayText(err.message)}`,
          `Failed to export HTML: ${sanitizeDisplayText(err.message)}`
        ),
        'error'
      );
    } finally {
      setExportingEveningHtml(false);
    }
  };

  const handleStageEveningCardToCognition = async (card: EveningEventCard) => {
    if (isReplayingRef.current) {
      onToast(
        t('历史回溯态下禁止推送暂存至认知库收件箱', 'Staging to cognition inbox is blocked during replay'),
        'warning'
      );
      return;
    }
    const tierUpper = String(card.evidenceTier || card.tier || '').trim().toUpperCase();
    if (!tierUpper.startsWith('A') && !tierUpper.startsWith('B')) {
      onToast(
        t(
          'C类纯筹码博弈卡仅作盘面观察，不暂存至认知库收件箱（仅开放 A/B 类实证卡）',
          'Tier-C flow-only cards are watch-only and cannot be staged to Cognition Inbox (Tier A/B only)'
        ),
        'warning'
      );
      return;
    }
    setStagingCardId(card.id);
    try {
      const res = await api.stageEveningCardToCognition({ date: eveningDate, cardId: card.id, card });
      if (res?.ok) {
        setEveningBoard((prev) =>
          prev
            ? {
                ...prev,
                eventCards: (prev.eventCards || []).map((c) =>
                  c.id === card.id ? { ...c, stagedToInbox: true, stagedBatchId: res.batchId } : c
                ),
              }
            : prev
        );
        await loadOverview();
        onToast(
          res.message ||
            t(
              `已将「${card.title}」推送至认知库候选收件箱（请前往收件箱走 Diff 确认门入库）`,
              `Staged "${card.title}" to Cognition Candidate Inbox (commit via Diff Gate)`
            ),
          'success'
        );
      } else {
        onToast(res?.error || t('推送失败', 'Failed to stage card'), 'error');
      }
    } catch (err: any) {
      onToast(
        t(
          `推送至认知库候选收件箱失败：${sanitizeDisplayText(err.message)}`,
          `Failed to stage card to inbox: ${sanitizeDisplayText(err.message)}`
        ),
        'error'
      );
    } finally {
      setStagingCardId(null);
    }
  };

  const runValuationEstimate = useCallback(async () => {
    valuationAbortRef.current?.abort();
    const ctrl = new AbortController();
    valuationAbortRef.current = ctrl;
    const seq = ++valuationSeqRef.current;
    setCalcLoading(true);
    setCalcError(null);
    try {
      const res = await api.estimateCatalystValuation(
        {
          modelType: calcModelType,
          stockCode: calcStockCode.trim() || undefined,
          stockName: calcStockName.trim() || undefined,
          baseMarketCapYi: Number.isFinite(calcBaseCapYi) && calcBaseCapYi > 0 ? calcBaseCapYi : null,
          disclosedFacts: calcDisclosedFacts,
          params: calcParams,
        },
        ctrl.signal
      );
      if (ctrl.signal.aborted || seq !== valuationSeqRef.current) return;
      setCalcEstimate(res);
    } catch (err: any) {
      if (ctrl.signal.aborted || err?.name === 'AbortError' || seq !== valuationSeqRef.current) return;
      setCalcError(sanitizeDisplayText(err.message) || t('估算计算异常', 'Valuation estimation error'));
    } finally {
      if (seq === valuationSeqRef.current) {
        setCalcLoading(false);
      }
    }
  }, [calcModelType, calcStockCode, calcStockName, calcBaseCapYi, calcDisclosedFacts, calcParams, t]);

  // 180ms debounced deterministic recomputation
  useEffect(() => {
    if (subTab !== 'evening_board') return;
    const timer = window.setTimeout(() => {
      void runValuationEstimate();
    }, 180);
    return () => {
      window.clearTimeout(timer);
      valuationAbortRef.current?.abort();
    };
  }, [subTab, runValuationEstimate]);

  const handleSwitchCalcModel = (nextModel: CatalystValuationModelType) => {
    const meta = VALUATION_MODEL_META[nextModel];
    setCalcModelType(nextModel);
    setCalcParams({ ...meta.defaultParams });
    setCalcBaseCapYi(meta.defaultBaseCapYi);
    setCalcDisclosedFacts([...(lang === 'en' ? meta.defaultFactsEn : meta.defaultFactsZh)]);
  };

  const handleLoadCardIntoCalculator = (card: EveningEventCard) => {
    const seed = card.valuationSeed;
    const valRes = card.valuationResult || card.valuation;
    const targetModel: CatalystValuationModelType =
      seed?.modelType && VALUATION_MODEL_META[seed.modelType]
        ? seed.modelType
        : valRes?.modelType && VALUATION_MODEL_META[valRes.modelType]
        ? valRes.modelType
        : 'order_capacity';
    const meta = VALUATION_MODEL_META[targetModel];
    const firstStock = (card.relatedStocks || card.stocks)?.[0];
    setCalcModelType(targetModel);
    setCalcStockName(seed?.stockName || valRes?.stockName || firstStock?.name || card.title.slice(0, 12));
    setCalcStockCode(seed?.stockCode || valRes?.stockCode || firstStock?.code || '');
    const cap = Number(seed?.baseMarketCapYi ?? valRes?.baseMarketCapYi ?? (firstStock as any)?.marketCapYi ?? meta.defaultBaseCapYi);
    setCalcBaseCapYi(Number.isFinite(cap) && cap > 0 ? cap : meta.defaultBaseCapYi);
    const mergedParams: Record<string, number> = { ...meta.defaultParams };
    const sourceParamBag =
      (seed?.params && typeof seed.params === 'object' ? seed.params : null) ||
      (valRes?.scenarios?.neutral?.inputs && typeof valRes.scenarios.neutral.inputs === 'object'
        ? valRes.scenarios.neutral.inputs
        : null);
    if (sourceParamBag) {
      for (const [k, v] of Object.entries(sourceParamBag)) {
        if (typeof v === 'number' && Number.isFinite(v)) mergedParams[k] = v;
      }
    }
    setCalcParams(mergedParams);
    const rawFacts =
      Array.isArray(seed?.disclosedFacts) && seed!.disclosedFacts!.length > 0
        ? seed!.disclosedFacts!.map((f: any) =>
            typeof f === 'string' ? f : [f.label, f.value, f.ref || f.sourceId ? `[${f.ref || f.sourceId}]` : ''].filter(Boolean).join('：')
          )
        : [card.materialSummary || card.title];
    setCalcDisclosedFacts(rawFacts);
    calcContainerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    onToast(
      t(
        `已将「${card.title.slice(0, 20)}」的公告事实与估值参数种子带入交互计算器`,
        `Loaded disclosed facts & valuation seeds from "${card.title.slice(0, 24)}" into calculator`
      ),
      'info'
    );
  };

  useEffect(() => {
    if (aiConfig?.provider) setProvider(aiConfig.provider);
  }, [aiConfig?.provider]);

  // S5-07: Sequence-guarded overview reload to prevent stale responses overwriting batch selection
  const loadOverview = useCallback(async () => {
    const seq = ++overviewSeqRef.current;
    try {
      const data = await api.getIntelOverview();
      if (seq !== overviewSeqRef.current) return;
      setOverview(data);
      setWechatDirInput(data.config.wechat.toolDir || '');
      const visible = filterOverviewBatchesForReplay(data.batches, isReplayingRef.current, asOfDateRef.current);
      const pendingCnt = isReplayingRef.current
        ? visible.reduce((sum, b) => sum + (b.candidates || []).filter((c) => c.status === 'pending').length, 0)
        : data.pendingCandidatesCount || 0;
      onPendingCountChange?.(pendingCnt);
      if (visible.length > 0) {
        setSelectedBatchId((prev) => (prev && visible.some((b) => b.id === prev) ? prev : visible[0].id));
      } else {
        setSelectedBatchId('');
      }
    } catch (err: any) {
      if (seq !== overviewSeqRef.current) return;
      onToast(
        t(`加载情报中心失败：${sanitizeDisplayText(err.message)}`, `Failed to load Intel Hub: ${sanitizeDisplayText(err.message)}`),
        'error'
      );
    } finally {
      if (seq === overviewSeqRef.current) {
        setLoading(false);
      }
    }
  }, [onPendingCountChange, onToast, t]);

  useEffect(() => {
    void loadOverview();
    return () => {
      overviewSeqRef.current += 1;
      eveningBoardSeqRef.current += 1;
      catalystRefreshSeqRef.current += 1;
      valuationSeqRef.current += 1;
      eveningBoardAbortRef.current?.abort();
      valuationAbortRef.current?.abort();
    };
  }, [loadOverview]);

  // Monitor background intel job progress
  const runningJob =
    recentIntelJob && recentIntelJob.status === 'running'
      ? recentIntelJob
      : activeJobId && recentIntelJob?.id === activeJobId && recentIntelJob.status === 'running'
      ? recentIntelJob
      : null;

  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef(sseConnected);
  sseConnectedRef.current = sseConnected;

  const activeIntelJobId = activeJobId || (recentIntelJob?.status === 'running' ? recentIntelJob.id : null);

  const inspectIntelJob = useCallback(
    async (jid: string) => {
      try {
        const res = await api.getJob(jid);
        const j = res.job;
        setJobStage(sanitizeDisplayText(j.stage || ''));
        if (j.status === 'completed') {
          setActiveJobId(null);
          setJobStage('');
          onJobFinished();
          await loadOverview();
          const b: IntelBatchRecord | undefined = j.result?.batch;
          if (b) {
            setSelectedBatchId(b.id);
            onToast(
              t(
                `情报采集完成：共拉取 ${b.stats.totalFetched} 条，产出 ${b.stats.candidateCount} 条待审阅候选！`,
                `Intel ingestion complete: fetched ${b.stats.totalFetched} items, produced ${b.stats.candidateCount} candidates.`
              )
            );
          }
        } else if (j.status === 'failed' || j.status === 'cancelled') {
          setActiveJobId(null);
          setJobStage('');
          onJobFinished();
          onToast(
            j.status === 'cancelled'
              ? t('情报采集任务已取消', 'Intel ingestion job cancelled')
              : t(
                  `情报采集任务失败：${sanitizeDisplayText(j.error) || '未知错误'}`,
                  `Intel ingestion failed: ${sanitizeDisplayText(j.error) || 'Unknown error'}`
                )
          );
        }
      } catch {
        // retry next tick
      }
    },
    [loadOverview, onJobFinished, onToast, t]
  );

  useSseEvent(
    'job_update',
    (payload) => {
      if (!activeIntelJobId || !payload?.job || payload.job.id !== activeIntelJobId) return;
      if (payload.job.stage) setJobStage(sanitizeDisplayText(payload.job.stage));
      if (
        payload.job.status === 'completed' ||
        payload.job.status === 'failed' ||
        payload.job.status === 'cancelled'
      ) {
        void inspectIntelJob(activeIntelJobId);
      }
    },
    Boolean(activeIntelJobId)
  );

  useEffect(() => {
    if (!activeIntelJobId) return;
    void inspectIntelJob(activeIntelJobId);
    if (sseConnected) return;
    const timer = setInterval(() => {
      if (sseConnectedRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void inspectIntelJob(activeIntelJobId);
    }, 2200);
    return () => clearInterval(timer);
  }, [activeIntelJobId, sseConnected, inspectIntelJob]);

  const persistConfig = async (patch: Partial<IntelHubConfig>, toastMsg?: string) => {
    setSaving(true);
    try {
      const res = await api.saveIntelConfig(patch);
      setOverview((prev) => (prev ? { ...prev, config: res.config, wechatBridge: res.wechatBridge } : prev));
      if (toastMsg) onToast(toastMsg);
    } catch (err: any) {
      onToast(
        t(`保存配置失败：${sanitizeDisplayText(err.message)}`, `Failed to save config: ${sanitizeDisplayText(err.message)}`),
        'error'
      );
    } finally {
      setSaving(false);
    }
  };

  const handleStartPipeline = async (runAi: boolean, extraItems?: IntelRawItem[]) => {
    if (isReplayingRef.current) {
      onToast(
        t(
          `历史回溯态（${asOfDateRef.current || ''}）下禁止启动实时采集流水线`,
          `Live ingestion pipeline is blocked during historical replay (${asOfDateRef.current || ''})`
        ),
        'warning'
      );
      return;
    }
    try {
      const payload = {
        runAi,
        lookbackDays,
        syncWechatFirst: !IS_PERSONAL_COMPANION_ENABLED || extraItems ? false : syncWechatFirst,
        ignoreWatermarks: extraItems ? true : ignoreWatermarks,
        channels: extraItems ? [] : undefined,
        extraItems,
        provider,
        pushSummary: false,
        extractMode: intelExtractMode,
      };
      const res = await api.startIntelRunJob(payload as Parameters<typeof api.startIntelRunJob>[0]);
      setActiveJobId(res.job.id);
      setJobStage(sanitizeDisplayText(res.job.stage) || t('已启动后台采集与提纯任务...', 'Started background ingestion job...'));
      onJobStarted(res.job);
      setSubTab('inbox');
      const modeLabel =
        intelExtractMode === 'hlg_deep'
          ? t('深度拆解流水线', 'Deep Parse pipeline')
          : intelExtractMode === 'hlg_handoff'
          ? t('离线分析包', 'Offline analysis pack')
          : t('AI 轻量双轨提纯', 'AI fast dual-track distillation');
      onToast(
        runAi
          ? t(`已启动后台多信源采集 + ${modeLabel}，切换页面不中断`, `Started background ingestion + ${modeLabel} (continues in background)`)
          : t('已启动后台多信源原文拉取...', 'Started background raw feed fetch...')
      );
    } catch (err: any) {
      onToast(
        t(`启动采集任务失败：${sanitizeDisplayText(err.message)}`, `Failed to start ingestion job: ${sanitizeDisplayText(err.message)}`),
        'error'
      );
    }
  };

  const handleProbeZsxq = async () => {
    if (isReplayingRef.current) return;
    setProbingZsxq(true);
    setZsxqProbeMsg('');
    try {
      const res = await api.probeZsxqGroups(true);
      setAllProbedZsxq(res.groups || []);
      setOverview((prev) => (prev ? { ...prev, config: res.config } : prev));
      if (!res.installed || !res.authenticated) {
        setZsxqProbeMsg(res.message || t('未检测到已登录的 zsxq-cli', 'Authenticated zsxq-cli not detected'));
      } else {
        setZsxqProbeMsg(
          t(
            `探测完成：当前账号共加入 ${res.totalCount} 个星球，其中 ${res.readableCount} 个已开通 Skill 读取权限（已自动勾选活跃星球，可自由调整路由）。`,
            `Probe complete: found ${res.totalCount} groups (${res.readableCount} Skill-readable). Active groups auto-checked.`
          )
        );
        onToast(t(`已发现 ${res.readableCount} 个可直连知识星球`, `Found ${res.readableCount} readable ZSXQ groups`));
      }
    } catch (err: any) {
      setZsxqProbeMsg(t(`探测失败：${sanitizeDisplayText(err.message)}`, `Probe failed: ${sanitizeDisplayText(err.message)}`));
    } finally {
      setProbingZsxq(false);
    }
  };

  const handleToggleZsxqGroup = (group: IntelZsxqGroupConfig, patch: Partial<IntelZsxqGroupConfig>) => {
    if (!overview) return;
    const curGroups = [...overview.config.zsxq.groups];
    const idx = curGroups.findIndex((g) => g.groupId === group.groupId);
    const updated = { ...group, ...patch };
    if (idx >= 0) curGroups[idx] = updated;
    else curGroups.push(updated);

    if (allProbedZsxq) {
      setAllProbedZsxq(allProbedZsxq.map((g) => (g.groupId === group.groupId ? updated : g)));
    }
    void persistConfig({ zsxq: { ...overview.config.zsxq, groups: curGroups } });
  };

  const handleWechatAccountUpdate = (bookId: string, patch: { enabled?: boolean; route?: IntelRoute }) => {
    if (!overview) return;
    const acc = overview.wechatBridge.accounts.find((a) => a.id === bookId);
    const cur = overview.config.wechat.accountRoutes[bookId] || {
      enabled: acc?.enabled ?? true,
      route: acc?.route ?? 'sentiment',
    };
    const nextRoutes = {
      ...overview.config.wechat.accountRoutes,
      [bookId]: { ...cur, ...patch },
    };
    void persistConfig({ wechat: { ...overview.config.wechat, accountRoutes: nextRoutes } });
  };

  const handleWechatSyncNow = async (bookId = '') => {
    if (!IS_PERSONAL_COMPANION_ENABLED || isReplayingRef.current) return;
    setSyncingWechat(true);
    try {
      const res = await api.syncWechatSubscriptions(bookId);
      setOverview((prev) => (prev ? { ...prev, wechatBridge: res.bridgeStatus } : prev));
      const sum = res.summary;
      if (sum?.stoppedEarly) {
        onToast(
          t(
            `本地配套归档同步已按合规策略暂停：${sum.stopReason || '触发频控冷却'}`,
            `Local companion sync paused: ${sum.stopReason || 'Rate-limit cooldown'}`
          )
        );
      } else {
        onToast(
          t(
            `本地配套归档增量同步完成（检查 ${sum?.accountsChecked ?? '-'} 源，新增 ${sum?.totalNewArticles ?? 0} 篇）`,
            `Local companion sync complete (checked ${sum?.accountsChecked ?? '-'}, +${sum?.totalNewArticles ?? 0} docs)`
          )
        );
      }
    } catch (err: any) {
      onToast(t(`同步失败：${sanitizeDisplayText(err.message)}`, `Sync failed: ${sanitizeDisplayText(err.message)}`), 'error');
    } finally {
      setSyncingWechat(false);
    }
  };

  const handleLaunchWechatUi = async () => {
    if (!IS_PERSONAL_COMPANION_ENABLED || isReplayingRef.current) return;
    setLaunchingWechatUi(true);
    try {
      const res = await api.launchWechatWebUi();
      setOverview((prev) =>
        prev ? { ...prev, wechatBridge: { ...prev.wechatBridge, webUiRunning: true, webUiUrl: res.webUiUrl } } : prev
      );
      const safeHref = toSafeExternalHref(res.webUiUrl);
      if (safeHref) {
        window.open(safeHref, '_blank', 'noopener,noreferrer');
        onToast(t(`已打开本地配套工作台 (${safeHref})`, `Opened local companion UI (${safeHref})`), 'success');
      } else {
        onToast(t('配套工具返回了无效的本地链接地址', 'Companion tool returned an invalid URL'), 'warning');
      }
    } catch (err: any) {
      onToast(sanitizeDisplayText(err.message) || t('打开本地配套工作台失败', 'Failed to launch local companion UI'), 'error');
    } finally {
      setLaunchingWechatUi(false);
    }
  };

  const handleAddLocalFolder = () => {
    if (!overview) return;
    if (!newFolderPath.trim()) {
      onToast(t('请填写本地研报或日报文件夹路径', 'Please enter a local report/folder path'));
      return;
    }
    const entry = {
      id: `local-${Date.now().toString(36)}`,
      name: newFolderName.trim() || newFolderPath.trim().split(/[\\/]/).pop() || t('本地目录', 'Local Folder'),
      dirPath: newFolderPath.trim(),
      route: newFolderRoute,
      extensions: ['.md', '.txt', '.html', '.pdf', '.docx'],
      nameIncludes: newFolderKeyword.trim(),
      maxAgeDays: 3,
      enabled: true,
    };
    void persistConfig(
      { localFolders: [...overview.config.localFolders, entry] },
      t(`已挂载本地监听目录「${entry.name}」`, `Mounted local folder watcher "${entry.name}"`)
    );
    setNewFolderName('');
    setNewFolderPath('');
    setNewFolderKeyword('');
  };

  const handleAddRss = (preset?: { id: string; name: string; url: string; route: IntelRoute }) => {
    if (!overview) return;
    const url = (preset?.url || newRssUrl).trim();
    const name = (preset?.name || newRssName || url).trim();
    const route = preset?.route || newRssRoute;
    if (!/^https?:\/\//i.test(url)) {
      onToast(t('请输入以 http:// 或 https:// 开头的有效 RSS/Atom 地址', 'Enter a valid http:// or https:// RSS/Atom URL'));
      return;
    }
    if (overview.config.rssFeeds.some((r) => r.url === url)) {
      onToast(t('该 RSS 订阅源已在列表中', 'This RSS feed is already subscribed'));
      return;
    }
    const next = [
      ...overview.config.rssFeeds,
      { id: preset?.id || `rss-${Date.now().toString(36)}`, name, url, route, enabled: true },
    ];
    void persistConfig({ rssFeeds: next }, t(`已订阅 RSS「${name}」`, `Subscribed to RSS "${name}"`));
    if (!preset) {
      setNewRssName('');
      setNewRssUrl('');
    }
  };

  const handleAddRssBatch = (presets: Array<{ id: string; name: string; url: string; route: IntelRoute }>) => {
    if (!overview || !presets.length) return;
    const existingUrls = new Set(overview.config.rssFeeds.map((r) => r.url.trim()));
    const toAdd = presets.filter((p) => /^https?:\/\//i.test(p.url.trim()) && !existingUrls.has(p.url.trim()));
    if (!toAdd.length) {
      onToast(t('精选 RSS 预设均已订阅', 'All preset RSS feeds are already subscribed'));
      return;
    }
    const next = [
      ...overview.config.rssFeeds,
      ...toAdd.map((p) => ({
        id: p.id || `rss-${Date.now().toString(36)}`,
        name: p.name.trim(),
        url: p.url.trim(),
        route: p.route || 'cognition',
        enabled: true,
      })),
    ];
    void persistConfig(
      { rssFeeds: next },
      t(`已批量订阅 ${toAdd.length} 个精选 RSS 源`, `Subscribed to ${toAdd.length} preset RSS feeds`)
    );
  };

  const handleQuickUrlIngest = async () => {
    if (isReplayingRef.current) return;
    if (!quickUrl.trim()) {
      onToast(t('请粘贴文章链接', 'Please paste an article URL'));
      return;
    }
    setFetchingUrl(true);
    try {
      const res = await api.fetchSingleIntelUrl(quickUrl.trim(), quickUrlRoute);
      setQuickUrl('');
      await handleStartPipeline(true, [res.item]);
    } catch (err: any) {
      onToast(sanitizeDisplayText(err.message) || t('解析链接失败', 'Failed to fetch URL'), 'error');
    } finally {
      setFetchingUrl(false);
    }
  };

  const handleResetWatermarks = async () => {
    if (isReplayingRef.current) return;
    try {
      await api.resetIntelWatermarks();
      await loadOverview();
      onToast(t('已清空情报去重水印', 'Cleared deduplication watermarks'), 'success');
    } catch (err: any) {
      onToast(
        t(`清空去重水印失败：${sanitizeDisplayText(err.message)}`, `Failed to clear watermarks: ${sanitizeDisplayText(err.message)}`),
        'error'
      );
    }
  };

  const notifyHlgStagingCommitted = async (stagingIds: string[], commitRes?: any) => {
    const cleanIds = [...new Set(stagingIds.map((x) => String(x || '').trim()).filter(Boolean))];
    if (cleanIds.length === 0) return;
    let proofIds = extractCommittedKbIdsFromReceipt(commitRes);
    if (proofIds.length === 0) {
      try {
        const bk = await api.listBackups();
        const latest = bk?.backups?.[0];
        if (latest) {
          const fromManifest = extractCommittedKbIdsFromReceipt({
            backupId: latest.backupId,
            files: (latest.files || []).map((f) => f.label || f.key),
          });
          if (fromManifest.length > 0) {
            proofIds = fromManifest;
          } else if (latest.backupId) {
            proofIds = [String(latest.backupId)];
          }
        }
      } catch {
        // handled below
      }
    }
    if (proofIds.length === 0) {
      onToast(
        t(
          '卡片已落库，但未获取到落库回执编号，未能自动更新暂存已入库状态。',
          'Card committed, but receipt ID was missing; staging status was not auto-updated.'
        ),
        'warning'
      );
      return;
    }
    try {
      const res = await api.markHlgStagingCommitted(cleanIds, proofIds);
      if (!res || res.ok === false) {
        onToast(
          t(
            `暂存状态更新返回异常：${sanitizeDisplayText(res?.error) || '未知原因'}`,
            `Staging status update failed: ${sanitizeDisplayText(res?.error) || 'Unknown error'}`
          ),
          'warning'
        );
      }
    } catch (err: any) {
      onToast(
        t(
          `卡片已落库，但更新暂存状态失败：${sanitizeDisplayText(err?.message || String(err))}`,
          `Card committed, but failed to update staging status: ${sanitizeDisplayText(err?.message || String(err))}`
        ),
        'warning'
      );
    }
  };

  const handleCommitCandidate = (batch: IntelBatchRecord, cand: IntelCandidateItem) => {
    if (isReplayingRef.current) return;
    const hlgStagingId = String((cand as any).hlgStagingId || (cand.payload as any)?.hlgStagingId || '').trim();
    onRequestMutation(cand.action, cand.payload, async (commitRes?: any) => {
      try {
        await api.updateIntelCandidateStatus(batch.id, cand.cid, 'committed');
        setSelectedCids((prev) => prev.filter((id) => id !== cand.cid));
      } catch (err: any) {
        onToast(
          t(
            `卡片已落库，但更新收件箱状态失败：${sanitizeDisplayText(err?.message || String(err))}`,
            `Card committed, but inbox status update failed: ${sanitizeDisplayText(err?.message || String(err))}`
          ),
          'warning'
        );
      }
      if (hlgStagingId) {
        await notifyHlgStagingCommitted([hlgStagingId], commitRes);
      }
      await loadOverview();
    });
  };

  const applyBatchCandidateStatus = useCallback(
    async (batchId: string, cids: string[], status: 'committed' | 'dismissed' | 'pending'): Promise<number> => {
      if (cids.length === 0) return 0;
      const updates = cids.map((cid) => ({ batchId, cid, status }));
      try {
        const res = await api.batchUpdateIntelCandidateStatuses(updates);
        if (res && res.ok) {
          return Number(res.failedCount || 0);
        }
      } catch (err: any) {
        if (err?.status && err.status !== 404 && err.status !== 405) {
          // fall through to concurrent fallback
        }
      }
      const settled = await Promise.allSettled(
        cids.map((cid) => api.updateIntelCandidateStatus(batchId, cid, status))
      );
      return settled.filter((s) => s.status === 'rejected').length;
    },
    []
  );

  const handleBatchCommitSelected = (batch: IntelBatchRecord) => {
    if (isReplayingRef.current) return;
    const picked = (batch.candidates || []).filter(
      (c) => c.status === 'pending' && selectedCids.includes(c.cid)
    );
    if (picked.length === 0) {
      onToast(t('请先勾选至少 1 条待审阅的候选卡片', 'Please select at least 1 pending candidate card'));
      return;
    }
    const operations = picked.map((c) => ({ action: c.action, payload: c.payload }));
    const hlgStagingIds = picked
      .map((c) => String((c as any).hlgStagingId || (c.payload as any)?.hlgStagingId || '').trim())
      .filter(Boolean);
    onRequestMutation('batch.commitOperations', { operations }, async (commitRes?: any) => {
      const statusFailCount = await applyBatchCandidateStatus(
        batch.id,
        picked.map((c) => c.cid),
        'committed'
      );
      if (statusFailCount > 0) {
        onToast(
          t(
            `批量落库已完成，但有 ${statusFailCount} 条收件箱状态回写失败，请刷新确认。`,
            `Batch commit done, but ${statusFailCount} inbox statuses failed to update. Please refresh.`
          ),
          'warning'
        );
      }
      if (hlgStagingIds.length > 0) {
        await notifyHlgStagingCommitted(hlgStagingIds, commitRes);
      }
      setSelectedCids([]);
      await loadOverview();
    });
  };

  const handleBatchDismissSelected = async (batch: IntelBatchRecord) => {
    if (isReplayingRef.current) return;
    const picked = (batch.candidates || []).filter(
      (c) => c.status === 'pending' && selectedCids.includes(c.cid)
    );
    if (picked.length === 0) return;
    setBatchDismissing(true);
    try {
      const failedCount = await applyBatchCandidateStatus(
        batch.id,
        picked.map((c) => c.cid),
        'dismissed'
      );
      setSelectedCids([]);
      await loadOverview();
      if (failedCount > 0) {
        onToast(
          t(`批量忽略完成，但有 ${failedCount} 条更新失败`, `Batch dismiss finished with ${failedCount} failures`),
          'warning'
        );
      } else {
        onToast(
          t(`已 1 次原子批量忽略 ${picked.length} 条候选卡片`, `Atomically dismissed ${picked.length} candidate cards`),
          'success'
        );
      }
    } catch (err: any) {
      onToast(sanitizeDisplayText(err?.message) || t('批量忽略失败', 'Batch dismiss failed'), 'error');
    } finally {
      setBatchDismissing(false);
    }
  };

  const handleImportInlineHandoff = async (taskKey: string, taskState: any) => {
    if (isReplayingRef.current) return;
    const raw = handoffImportText.trim();
    if (!raw) {
      onToast(t('请先粘贴外部工具针对当前离线分析包输出的结果内容', 'Please paste the JSON output from external workflow'), 'warning');
      return;
    }
    setHandoffImportingKey(taskKey);
    try {
      const targetLibrary = taskState.targetLibrary === 'methodology' ? 'methodology' : 'cognition';
      const activeBatchId = handoffSelectedBatchId || taskState.batchId || taskState.batches?.[0]?.batchId || '';
      const data = await api.importHlgHandoff({
        sourceId: taskState.sourceId,
        stage: taskState.stage,
        rawJson: raw,
        targetLibrary,
        batchId: activeBatchId,
        graphHash: taskState.graphHash || '',
        meta: {
          sourceName: taskState.title?.trim() || undefined,
          batchNote: activeBatch
            ? t(`情报批次 ${activeBatch.date} (${activeBatch.id})`, `Intel Batch ${activeBatch.date} (${activeBatch.id})`)
            : t('情报中心离线导入', 'Intel Hub Offline Import'),
        },
      });
      if (data.completed && data.result) {
        setHandoffTaskStateMap((prev) => ({
          ...prev,
          [taskKey]: {
            ...taskState,
            completed: true,
            stage: 'completed',
            result: data.result,
            batches: data.batches || taskState.batches || [],
          },
        }));
        setHandoffImportText('');
        setExpandedHandoffKey(null);
        const cardCount = data.result?.newCards?.length || 0;
        const confCount = data.result?.conflicts?.length || 0;
        onToast(
          t(
            `离线分析包已完成解析并产出 ${cardCount} 张候选卡、${confCount} 条冲突，请预览 Diff 入库！`,
            `Offline pack compiled: ${cardCount} candidate cards, ${confCount} conflicts. Preview Diff to commit.`
          ),
          'success'
        );
      } else {
        const nextBatches = Array.isArray(data.nextBatches)
          ? data.nextBatches
          : Array.isArray(data.batches)
          ? data.batches
          : taskState.batches || [];
        const firstPending = nextBatches.find((b: any) => !b.imported);
        const nextBatchId = data.nextBatchId || firstPending?.batchId || '';
        setHandoffTaskStateMap((prev) => ({
          ...prev,
          [taskKey]: {
            ...taskState,
            stage: data.nextStage || taskState.stage,
            taskFile: data.nextTaskFile || firstPending?.taskFile || taskState.taskFile,
            batchId: nextBatchId,
            graphHash: data.nextGraphHash ?? taskState.graphHash ?? '',
            batches: nextBatches,
            taskPreview: data.nextTaskPreview || firstPending?.taskPreview || null,
          },
        }));
        setHandoffSelectedBatchId(nextBatchId);
        setHandoffImportText('');
        if (data.stageCompleted === false && typeof data.remainingBatchCount === 'number' && data.remainingBatchCount > 0) {
          onToast(
            t(
              `已回导分片，当前阶段 (${sanitizeDisplayText(data.nextStage)}) 还剩 ${data.remainingBatchCount} 个分片待导入。`,
              `Shard imported; ${data.remainingBatchCount} shards remaining in stage (${sanitizeDisplayText(data.nextStage)}).`
            ),
            'info'
          );
        } else {
          onToast(
            t(
              `阶段导入成功！已自动生成下一阶段 (${sanitizeDisplayText(data.nextStage)}) 任务包。`,
              `Stage imported! Generated next stage (${sanitizeDisplayText(data.nextStage)}) packet.`
            ),
            'success'
          );
        }
      }
    } catch (err: any) {
      onToast(
        t(
          `离线分析包回导失败：${sanitizeDisplayText(err?.message || String(err))}`,
          `Offline pack import failed: ${sanitizeDisplayText(err?.message || String(err))}`
        ),
        'error'
      );
    } finally {
      setHandoffImportingKey(null);
    }
  };

  const handleCommitInlineHandoffCard = (taskKey: string, targetLibrary: string, card: any, idx: number) => {
    if (isReplayingRef.current) return;
    const isMethod = targetLibrary === 'methodology';
    const commitKey = `${taskKey}:card:${idx}`;
    const action = isMethod ? 'methodology.createCard' : 'cognition.createCard';
    const payload = inlineCardPayload(targetLibrary, card, activeBatch?.date);
    onRequestMutation(action, payload, async (commitRes?: any) => {
      setHandoffCommittedKeys((prev) => ({ ...prev, [commitKey]: true }));
      if (card.hlgStagingId) {
        await notifyHlgStagingCommitted([String(card.hlgStagingId)], commitRes);
      }
      await loadOverview();
    });
  };

  const handleCommitInlineHandoffConflict = (taskKey: string, cf: any, idx: number) => {
    if (isReplayingRef.current) return;
    const commitKey = `${taskKey}:conflict:${idx}`;
    onRequestMutation(
      'methodology.createConflict',
      inlineConflictPayload(cf),
      async (commitRes?: any) => {
        setHandoffCommittedKeys((prev) => ({ ...prev, [commitKey]: true }));
        if (cf.hlgStagingId) {
          await notifyHlgStagingCommitted([String(cf.hlgStagingId)], commitRes);
        }
        await loadOverview();
      }
    );
  };

  const handleScanVault = async () => {
    if (isReplayingRef.current) return;
    if (!vaultDirPath.trim()) {
      onToast(
        t('请填写要导入的本地知识库文件夹路径（如 Obsidian 库或研报目录）', 'Please enter a local vault or reports folder path')
      );
      return;
    }
    setScanningVault(true);
    try {
      const res = await api.scanLocalVault(vaultDirPath.trim(), 300);
      setVaultScan(res);
      setSelectedVaultFiles(res.files.slice(0, 30).map((f) => f.relPath));
      onToast(
        t(
          `扫描完成：共发现 ${res.totalFiles} 份支持文档（默认已勾选最新 ${Math.min(30, res.totalFiles)} 份）`,
          `Scan complete: found ${res.totalFiles} supported docs (latest ${Math.min(30, res.totalFiles)} selected)`
        )
      );
    } catch (err: any) {
      onToast(t(`扫描失败：${sanitizeDisplayText(err.message)}`, `Scan failed: ${sanitizeDisplayText(err.message)}`), 'error');
    } finally {
      setScanningVault(false);
    }
  };

  const handleStartVaultImport = async () => {
    if (isReplayingRef.current) return;
    if (!vaultScan || selectedVaultFiles.length === 0) {
      onToast(t('请先扫描并勾选至少 1 份文档', 'Please scan and select at least 1 document'));
      return;
    }
    try {
      const payload = {
        dirPath: vaultScan.rootDir,
        selectedRelPaths: selectedVaultFiles,
        mode: vaultMode,
        provider,
        extractMode: vaultExtractMode,
      };
      const res = await api.startVaultImportJob(payload as Parameters<typeof api.startVaultImportJob>[0]);
      setActiveJobId(res.job.id);
      setJobStage(
        vaultExtractMode === 'hlg_handoff'
          ? t('已启动存量知识库离线分析包批量导出...', 'Started offline pack export for local vault...')
          : vaultExtractMode === 'hlg_deep'
          ? t('已启动存量知识库深度拆解提纯...', 'Started deep parsing for local vault...')
          : t('已启动存量本地知识库分批 AI 提纯任务...', 'Started batch AI distillation for local vault...')
      );
      onJobStarted(res.job);
      setSubTab('inbox');
      onToast(
        vaultExtractMode === 'hlg_handoff'
          ? t(
              `已启动存量库离线包导出（${selectedVaultFiles.length} 份文档），导出离线分析包后可回导审阅！`,
              `Started offline pack export (${selectedVaultFiles.length} docs).`
            )
          : t(
              `已启动存量库批量导入（${selectedVaultFiles.length} 份文档，模式：${vaultExtractMode === 'hlg_deep' ? '深度拆解' : '轻量快速'}），提纯后汇入候选收件箱！`,
              `Started batch vault import (${selectedVaultFiles.length} docs, mode: ${vaultExtractMode === 'hlg_deep' ? 'Deep Parse' : 'Fast AI'}).`
            )
      );
    } catch (err: any) {
      onToast(
        t(`启动批量导入失败：${sanitizeDisplayText(err.message)}`, `Failed to start batch import: ${sanitizeDisplayText(err.message)}`),
        'error'
      );
    }
  };

  const handleDismissCandidate = async (batch: IntelBatchRecord, cand: IntelCandidateItem) => {
    if (isReplayingRef.current) return;
    try {
      await api.updateIntelCandidateStatus(batch.id, cand.cid, cand.status === 'dismissed' ? 'pending' : 'dismissed');
      await loadOverview();
    } catch (err: any) {
      onToast(sanitizeDisplayText(err.message) || t('更新候选状态失败', 'Failed to update candidate status'), 'error');
    }
  };

  // S5-08: Replay-truncated batches & evening board
  const visibleBatches = useMemo(
    () => filterOverviewBatchesForReplay(overview?.batches || [], isReplaying, asOfDate),
    [overview?.batches, isReplaying, asOfDate]
  );

  const visiblePendingCount = useMemo(() => {
    if (!overview) return 0;
    if (!isReplaying) return overview.pendingCandidatesCount || 0;
    return visibleBatches.reduce((sum, b) => sum + (b.candidates || []).filter((c) => c.status === 'pending').length, 0);
  }, [overview, isReplaying, visibleBatches]);

  useEffect(() => {
    if (!overview) return;
    onPendingCountChange?.(visiblePendingCount);
  }, [overview, visiblePendingCount, onPendingCountChange]);

  const displayedEveningBoard = useMemo(
    () => filterEveningBoardForReplay(eveningBoard, isReplaying, asOfDate),
    [eveningBoard, isReplaying, asOfDate]
  );

  const activeBatch = useMemo(
    () => (visibleBatches.length > 0 ? visibleBatches.find((b) => b.id === selectedBatchId) || visibleBatches[0] || null : null),
    [visibleBatches, selectedBatchId]
  );

  const filteredCandidates = useMemo(() => {
    const list = activeBatch?.candidates || [];
    const q = deferredCandSearch.trim().toLowerCase();
    return list.filter((c) => {
      if (candFilter === 'pending' && c.status !== 'pending') return false;
      if (candFilter === 'cognition' && c.targetLibrary !== 'cognition') return false;
      if (candFilter === 'methodology' && c.targetLibrary !== 'methodology') return false;
      if (!q) return true;
      return (
        String(c.title || '').toLowerCase().includes(q) ||
        String(c.subtitle || '').toLowerCase().includes(q) ||
        String(c.sourceTag || '').toLowerCase().includes(q) ||
        String(c.cid || '').toLowerCase().includes(q)
      );
    });
  }, [activeBatch?.candidates, candFilter, deferredCandSearch]);

  const filteredRawItems = useMemo(() => {
    const list = activeBatch?.rawItems || [];
    if (rawChannelFilter === 'all') return list;
    return list.filter((it) => it.channel === rawChannelFilter);
  }, [activeBatch?.rawItems, rawChannelFilter]);

  const pendingInBatchCount = useMemo(
    () => (activeBatch?.candidates || []).filter((c) => c.status === 'pending').length,
    [activeBatch?.candidates]
  );

  if (loading || !overview) {
    return (
      <div className="scroll-page">
        <div style={{ padding: 36, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
          {t('正在加载情报信源与定时进化中心...', 'Loading Intel Hub & Auto-Evolution...')}
        </div>
      </div>
    );
  }

  const cfg = overview.config;
  const displayedZsxqGroups = allProbedZsxq || cfg.zsxq.groups;

  const enabledSourceCount =
    (cfg.zsxq.enabled ? cfg.zsxq.groups.filter((g) => g.enabled).length : 0) +
    (IS_PERSONAL_COMPANION_ENABLED && cfg.wechat.enabled && overview.wechatBridge.connected
      ? overview.wechatBridge.accounts.filter((a) => a.enabled).length
      : 0) +
    (overview.xueqiu?.allowed && overview.xueqiu?.enabled && overview.xueqiu?.intelEnabled ? 1 : 0) +
    cfg.localFolders.filter((f) => f.enabled).length +
    cfg.publicFeeds.filter((f) => f.enabled).length +
    cfg.rssFeeds.filter((r) => r.enabled).length;

  const scheduleTimeLabel = `${String(cfg.schedule.dailyHour).padStart(2, '0')}:${String(cfg.schedule.dailyMinute).padStart(2, '0')}`;

  return (
    <div className="scroll-page">
      <div className="cockpit-canvas" style={{ width: '100%', gap: 16 }}>
        {/* 顶部平铺命令头 */}
        <header className="cockpit-header" style={{ paddingBottom: 12 }}>
          <div className="cockpit-header-main">
            <div className="cockpit-title-row">
              <h1 className="cockpit-title">{t('情报信源与定时进化中心', 'Intel Hub & Auto-Evolution')}</h1>
              <div className="cockpit-meta-strip">
                {visiblePendingCount > 0 ? (
                  <button
                    className="cockpit-status cockpit-status-crimson"
                    type="button"
                    aria-expanded={showPendingQueue}
                    onClick={() => {
                      setSubTab('inbox');
                      setShowPendingQueue((open) => subTab !== 'inbox' || !open);
                    }}
                  >
                    <span className="cockpit-dot cockpit-dot-crimson" />
                    <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {visiblePendingCount} {t('条待审候选', 'Pending')}
                    </span>
                  </button>
                ) : (
                  <span className="cockpit-status cockpit-status-emerald">
                    <span className="cockpit-dot cockpit-dot-emerald" />
                    {t('收件箱已清零', 'Inbox Clear')}
                  </span>
                )}
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {t(`已启 ${enabledSourceCount} 源`, `${enabledSourceCount} Sources`)}
                </span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {t(`已去重水印 ${overview.watermarkCount} 条`, `${overview.watermarkCount} Watermarks`)}
                </span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className={`cockpit-status ${cfg.schedule.enabled ? 'cockpit-status-emerald' : 'cockpit-status-muted'}`}>
                  <span className={`cockpit-dot ${cfg.schedule.enabled ? 'cockpit-dot-emerald' : 'cockpit-dot-muted'}`} />
                  <span className="mono" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {cfg.schedule.enabled ? t(`每日 ${scheduleTimeLabel}`, `Daily ${scheduleTimeLabel}`) : t('未开启定时', 'Schedule Off')}
                  </span>
                </span>
              </div>
            </div>
          </div>

          <div className="cockpit-actions">
            <button
              type="button"
              className="cockpit-util-btn"
              onClick={() => void loadOverview()}
              title={t('刷新情报中心状态', 'Refresh Intel Hub state')}
            >
              <RefreshCw size={13} /> {t('刷新状态', 'Refresh')}
            </button>
          </div>
        </header>

        {/* 平铺发丝线子导航栏 */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-end',
            borderBottom: '1px solid var(--border-strong)',
            marginTop: -6,
          }}
        >
          <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
            <button
              type="button"
              className={`seg-tab ${subTab === 'inbox' ? 'active' : ''}`}
              style={{ whiteSpace: 'nowrap' }}
              onClick={() => setSubTab('inbox')}
            >
              <Inbox size={13} />
              <span>{t('候选收件箱与每日情报', 'Candidate Inbox & Daily Feeds')}</span>
              {visiblePendingCount > 0 && (
                <span
                  className="cockpit-status cockpit-status-crimson mono"
                  style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums', marginLeft: 4 }}
                >
                  <span className="cockpit-dot cockpit-dot-crimson" />
                  {visiblePendingCount}
                </span>
              )}
            </button>
            <button
              type="button"
              className={`seg-tab ${subTab === 'evening_board' ? 'active' : ''}`}
              style={{ whiteSpace: 'nowrap' }}
              onClick={() => setSubTab('evening_board')}
            >
              <Moon size={13} />
              <span>{t('晚间情绪定价看板', 'Evening Pricing Board')}</span>
              {!isReplaying && sseCatalystNotice && (
                <span
                  className="cockpit-dot cockpit-dot-amber"
                  style={{ marginLeft: 4 }}
                  title={t(`SSE 检测到 ${sseCatalystNotice.date} 催化池更新`, `SSE detected ${sseCatalystNotice.date} catalyst update`)}
                />
              )}
            </button>
            <button
              type="button"
              className={`seg-tab ${subTab === 'sources' ? 'active' : ''}`}
              style={{ whiteSpace: 'nowrap' }}
              onClick={() => setSubTab('sources')}
            >
              <Radio size={13} />
              <span>{t('信源接入与三轨路由', 'Sources & 3-Track Routing')}</span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums', marginLeft: 4 }}>
                {enabledSourceCount}
              </span>
            </button>
            {overview.xueqiu?.allowed !== false && (
              <button
                type="button"
                className={`seg-tab ${subTab === 'xueqiu' ? 'active' : ''}`}
                style={{ whiteSpace: 'nowrap' }}
                onClick={() => setSubTab('xueqiu')}
              >
                <Globe size={13} />
                <span>{t('雪球数据源', 'Xueqiu Hub')}</span>
                <span
                  className={`cockpit-dot ${
                    overview.xueqiu?.hasCookie && overview.xueqiu?.lastVerifyOk !== false
                      ? 'cockpit-dot-emerald'
                      : overview.xueqiu?.hasCookie
                      ? 'cockpit-dot-amber'
                      : 'cockpit-dot-muted'
                  }`}
                  style={{ marginLeft: 4 }}
                />
              </button>
            )}
            <button
              type="button"
              className={`seg-tab ${subTab === 'vault' ? 'active' : ''}`}
              style={{ whiteSpace: 'nowrap' }}
              onClick={() => setSubTab('vault')}
            >
              <FolderInput size={13} />
              <span>{t('存量知识库批量导入', 'Local Vault Batch Import')}</span>
            </button>
            <button
              type="button"
              className={`seg-tab ${subTab === 'schedule' ? 'active' : ''}`}
              style={{ whiteSpace: 'nowrap' }}
              onClick={() => setSubTab('schedule')}
            >
              <Clock size={13} />
              <span>{t('每日定时进化 & 单篇快采', 'Scheduled Digest & URL Fetch')}</span>
              <span
                className={`cockpit-dot ${cfg.schedule.enabled ? 'cockpit-dot-emerald' : 'cockpit-dot-muted'}`}
                style={{ marginLeft: 4 }}
              />
            </button>
          </div>
        </div>

        {/* Running Job Live Progress Strip */}
        {(runningJob || activeJobId) && (
          <section className="cockpit-sheet" style={{ borderColor: 'var(--navy)' }}>
            <div className="cockpit-calm-line">
              <div style={{ display: 'flex', alignItems: 'center', gap: 9, fontSize: 12.5 }}>
                <Loader2 size={14} className="spin" color="var(--navy)" />
                <strong style={{ color: 'var(--navy)' }}>{t('后台情报引擎运行中', 'Background Intel Engine Running')}</strong>
                <span style={{ color: 'var(--text)' }}>
                  {sanitizeDisplayText(jobStage || runningJob?.stage) || t('正在并发采集并提纯情报...', 'Fetching & distilling feeds...')}
                </span>
              </div>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('切换其他页面不中断，完成后自动通知', 'Continues running when switching tabs; notifies upon completion')}
              </span>
            </div>
          </section>
        )}

        {/* SUB-TAB: 晚间情绪催化定价看板 */}
        {subTab === 'evening_board' && (
          <EveningCatalystBoardPanel
            eveningDate={eveningDate}
            onChangeEveningDate={setEveningDate}
            eveningBoard={displayedEveningBoard}
            loadingEveningBoard={loadingEveningBoard}
            refreshingCatalyst={refreshingCatalyst}
            generatingEveningBoard={generatingEveningBoard}
            exportingEveningHtml={exportingEveningHtml}
            stagingCardId={stagingCardId}
            eveningDirectionFilter={eveningDirectionFilter}
            onChangeDirectionFilter={setEveningDirectionFilter}
            sseCatalystNotice={isReplaying ? null : sseCatalystNotice}
            provider={provider}
            aiConfig={aiConfig}
            onChangeProvider={setProvider}
            onOpenAiSettings={onOpenAiSettings}
            onJumpToDailyReview={onJumpToDailyReview}
            onRefreshCatalyst={() => void handleRefreshEveningCatalyst()}
            onGenerateBoard={() => void handleGenerateEveningBoard()}
            onExportHtml={(save) => void handleExportEveningHtml(save)}
            onLoadCardIntoCalculator={handleLoadCardIntoCalculator}
            onStageCardToCognition={(card) => void handleStageEveningCardToCognition(card)}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
            calcContainerRef={calcContainerRef}
            calcModelType={calcModelType}
            calcStockName={calcStockName}
            calcStockCode={calcStockCode}
            calcBaseCapYi={calcBaseCapYi}
            calcParams={calcParams}
            calcDisclosedFacts={calcDisclosedFacts}
            newFactInput={newFactInput}
            calcEstimate={calcEstimate}
            calcLoading={calcLoading}
            calcError={calcError}
            onSwitchCalcModel={handleSwitchCalcModel}
            onChangeStockName={setCalcStockName}
            onChangeStockCode={setCalcStockCode}
            onChangeBaseCapYi={setCalcBaseCapYi}
            onUpdateParam={(key, val) => setCalcParams((prev) => ({ ...prev, [key]: val }))}
            onChangeNewFactInput={setNewFactInput}
            onAddDisclosedFact={() => {
              if (!newFactInput.trim()) return;
              setCalcDisclosedFacts((prev) => [...prev, newFactInput.trim()]);
              setNewFactInput('');
            }}
            onRecomputeValuation={() => void runValuationEstimate()}
          />
        )}

        {/* SUB-TAB: 候选收件箱与每日情报 */}
        {subTab === 'inbox' && (
          <IntelInboxPanel
            overview={overview}
            visibleBatches={visibleBatches}
            visiblePendingCount={visiblePendingCount}
            activeBatch={activeBatch}
            filteredCandidates={filteredCandidates}
            filteredRawItems={filteredRawItems}
            pendingInBatchCount={pendingInBatchCount}
            selectedCids={selectedCids}
            onChangeSelectedCids={setSelectedCids}
            showPendingQueue={showPendingQueue}
            onSelectBatchId={setSelectedBatchId}
            onSetCandFilter={setCandFilter}
            candFilter={candFilter}
            candSearch={candSearch}
            onChangeCandSearch={setCandSearch}
            onFocusCandidate={setFocusCandidate}
            rawChannelFilter={rawChannelFilter}
            onChangeRawChannelFilter={setRawChannelFilter}
            showDiscarded={showDiscarded}
            onToggleShowDiscarded={() => setShowDiscarded((v) => !v)}
            showRawItems={showRawItems}
            onToggleShowRawItems={() => setShowRawItems((v) => !v)}
            batchDismissing={batchDismissing}
            lookbackDays={lookbackDays}
            onChangeLookbackDays={setLookbackDays}
            ignoreWatermarks={ignoreWatermarks}
            onChangeIgnoreWatermarks={setIgnoreWatermarks}
            syncWechatFirst={syncWechatFirst}
            onChangeSyncWechatFirst={setSyncWechatFirst}
            intelExtractMode={intelExtractMode}
            onChangeIntelExtractMode={setIntelExtractMode}
            provider={provider}
            aiConfig={aiConfig}
            onChangeProvider={setProvider}
            onOpenAiSettings={onOpenAiSettings}
            runningJob={runningJob}
            activeJobId={activeJobId}
            onStartPipeline={(runAi, extra) => void handleStartPipeline(runAi, extra)}
            onSwitchToSources={() => setSubTab('sources')}
            onCommitCandidate={handleCommitCandidate}
            onDismissCandidate={(batch, cand) => void handleDismissCandidate(batch, cand)}
            onBatchCommitSelected={handleBatchCommitSelected}
            onBatchDismissSelected={(batch) => void handleBatchDismissSelected(batch)}
            onImportToDailyReview={onImportToDailyReview}
            onToast={onToast}
            handoffTaskStateMap={handoffTaskStateMap}
            expandedHandoffKey={expandedHandoffKey}
            onSetExpandedHandoffKey={setExpandedHandoffKey}
            handoffImportText={handoffImportText}
            onChangeHandoffImportText={setHandoffImportText}
            handoffSelectedBatchId={handoffSelectedBatchId}
            onChangeHandoffSelectedBatchId={setHandoffSelectedBatchId}
            handoffImportingKey={handoffImportingKey}
            handoffCommittedKeys={handoffCommittedKeys}
            onImportInlineHandoff={(k, st) => void handleImportInlineHandoff(k, st)}
            onCommitInlineHandoffCard={handleCommitInlineHandoffCard}
            onCommitInlineHandoffConflict={handleCommitInlineHandoffConflict}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
          />
        )}

        {/* SUB-TAB: 雪球数据源 */}
        {subTab === 'xueqiu' && (
          isReplaying && asOfDate ? (
            <ReplayMuteNotice
              moduleName={t('雪球社区实时数据源', 'Xueqiu Live Community Feed')}
              supportLevel="live_only_muted"
              reason={t(
                `历史回溯态（${asOfDate}）下雪球实时动态与剪藏拉取已静默，防止未来社区帖子串扰历史截面。`,
                `Xueqiu live feed & clipping are muted during historical replay (${asOfDate}) to prevent future posts from leaking.`
              )}
            />
          ) : (
            <XueqiuHubPanel
              onConfigUpdated={loadOverview}
              onSendPostsToIntel={(items) => void handleStartPipeline(true, items)}
              onToast={onToast}
            />
          )
        )}

        {/* SUB-TAB: 信源接入与三轨路由 */}
        {subTab === 'sources' && (
          <IntelSourcesPanel
            overview={overview}
            cfg={cfg}
            displayedZsxqGroups={displayedZsxqGroups}
            saving={saving}
            probingZsxq={probingZsxq}
            zsxqProbeMsg={zsxqProbeMsg}
            wechatDirInput={wechatDirInput}
            onChangeWechatDirInput={setWechatDirInput}
            syncingWechat={syncingWechat}
            launchingWechatUi={launchingWechatUi}
            newFolderName={newFolderName}
            onChangeNewFolderName={setNewFolderName}
            newFolderPath={newFolderPath}
            onChangeNewFolderPath={setNewFolderPath}
            newFolderKeyword={newFolderKeyword}
            onChangeNewFolderKeyword={setNewFolderKeyword}
            newFolderRoute={newFolderRoute}
            onChangeNewFolderRoute={setNewFolderRoute}
            newRssName={newRssName}
            onChangeNewRssName={setNewRssName}
            newRssUrl={newRssUrl}
            onChangeNewRssUrl={setNewRssUrl}
            onPersistConfig={(patch, msg) => void persistConfig(patch, msg)}
            onProbeZsxq={() => void handleProbeZsxq()}
            onToggleZsxqGroup={handleToggleZsxqGroup}
            onWechatAccountUpdate={handleWechatAccountUpdate}
            onWechatSyncNow={(id) => void handleWechatSyncNow(id)}
            onLaunchWechatUi={() => void handleLaunchWechatUi()}
            onAddLocalFolder={handleAddLocalFolder}
            onAddRss={handleAddRss}
            onAddRssBatch={handleAddRssBatch}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
          />
        )}

        {/* SUB-TAB: 存量知识库批量导入 */}
        {subTab === 'vault' && (
          <IntelVaultImportPanel
            vaultDirPath={vaultDirPath}
            onChangeVaultDirPath={setVaultDirPath}
            vaultMode={vaultMode}
            onChangeVaultMode={setVaultMode}
            vaultExtractMode={vaultExtractMode}
            onChangeVaultExtractMode={setVaultExtractMode}
            scanningVault={scanningVault}
            vaultScan={vaultScan}
            selectedVaultFiles={selectedVaultFiles}
            onChangeSelectedVaultFiles={setSelectedVaultFiles}
            provider={provider}
            aiConfig={aiConfig}
            onChangeProvider={setProvider}
            onOpenAiSettings={onOpenAiSettings}
            runningJob={runningJob}
            activeJobId={activeJobId}
            onScanVault={() => void handleScanVault()}
            onStartVaultImport={() => void handleStartVaultImport()}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
          />
        )}

        {/* SUB-TAB: 每日定时进化 & 单篇快采 */}
        {subTab === 'schedule' && (
          <IntelSchedulePanel
            overview={overview}
            cfg={cfg}
            scheduleTimeLabel={scheduleTimeLabel}
            quickUrl={quickUrl}
            onChangeQuickUrl={setQuickUrl}
            quickUrlRoute={quickUrlRoute}
            onChangeQuickUrlRoute={setQuickUrlRoute}
            fetchingUrl={fetchingUrl}
            runningJob={runningJob}
            activeJobId={activeJobId}
            onPersistConfig={(patch, msg) => void persistConfig(patch, msg)}
            onQuickUrlIngest={() => void handleQuickUrlIngest()}
            onResetWatermarks={() => void handleResetWatermarks()}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
          />
        )}
      </div>
    </div>
  );
};
