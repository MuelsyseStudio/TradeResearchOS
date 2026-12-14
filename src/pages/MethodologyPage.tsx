import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Calendar,
  ChevronDown,
  ChevronRight,
  Code2,
  Edit3,
  Flame,
  GitBranch,
  History,
  Link2,
  Loader2,
  Mic,
  Network,
  Plus,
  RefreshCw,
  Scale,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api, createCombinedTimeoutSignal, getWorkspaceHeaders, parseSafeJsonResponse } from '../api';
import { quickNoteTime } from '../utils/quickNoteTime';
import type {
  AiSafeConfig,
  BackgroundJobSummary,
  EntityRef,
  KbCardTimelineResponse,
  MethodologyCard,
  QuickDraftNotePayload,
  WorkspaceCardDetailResponse,
  WorkspaceData,
  WorkspaceHydratableKind,
} from '../types';
import { useI18n } from '../i18n';
import { CardLinkText } from '../components/CardLinkText';
import { MarkdownBlock } from '../components/MarkdownBlock';
import { methodDraft } from './cardDrafts';
import { AiIngestionModal } from '../components/AiIngestionModal';
import { NeuralTaxonomyGraph } from '../components/NeuralTaxonomyGraph';
import { CitationNeuralPanel } from '../components/CitationNeuralPanel';
import { usePaneActive } from '../components/KeepAlivePane';
import { useResearchViewStyle } from '../utils/viewStyleStore';

const DOMAIN_LABELS: Record<string, [string, string]> = {
  macro: ['宏观利率', 'Macro'],
  asset_allocation: ['资产配置', 'Allocation'],
  industry_research: ['产业研究', 'Industry'],
  valuation: ['估值定价', 'Valuation'],
  financial_forensics: ['财报排雷', 'Forensics'],
  technical: ['技术分析', 'Technical'],
  trend_trading: ['趋势波段', 'Trend'],
  short_term_sentiment: ['短线情绪', 'Sentiment'],
  quant: ['量化回测', 'Quant'],
  derivatives: ['衍生品', 'Derivatives'],
  behavioral: ['行为金融', 'Behavioral'],
  risk_position: ['风控仓位', 'Risk/Pos'],
  policy_event: ['政策事件', 'Policy'],
};

const REGIME_LABELS: Record<string, [string, string]> = {
  all: ['全市场态', 'All Regimes'],
  bull_main_wave: ['主升浪', 'Bull Main'],
  structural_rotation: ['结构轮动', 'Rotation'],
  weak_choppy: ['弱市震荡', 'Weak Chop'],
  bear_liquidity_crunch: ['流动性挤兑', 'Liquidity Crunch'],
  sentiment_ice_point: ['情绪冰点', 'Ice Point'],
  sentiment_climax: ['情绪高潮', 'Climax'],
  supply_inflation_shock: ['供给通胀冲击', 'Inflation Shock'],
  growth_slowdown: ['增长放缓', 'Slowdown'],
};

const HORIZON_LABELS: Record<string, [string, string]> = {
  intraday: ['日内', 'Intraday'],
  swing_days: ['短线数日', 'Swing Days'],
  tactical_weeks: ['波段数周', 'Tactical Wks'],
  cyclical_quarters: ['周期季度', 'Cyclical Qtrs'],
  secular_years: ['长期多年', 'Secular Yrs'],
};

const SUBSYSTEM_LABELS: Record<string, [string, string]> = {
  S1: ['S1 宏观配置', 'S1 Macro'],
  S2: ['S2 产业穿透', 'S2 Industry'],
  S3: ['S3 价格行为', 'S3 Price Action'],
  S4: ['S4 游资情绪', 'S4 Sentiment'],
  S5: ['S5 行为风控', 'S5 Risk Eng'],
  UNMAPPED: ['未映射', 'Unmapped'],
};

function parseKbIdToEntityRef(raw: string): EntityRef | null {
  const s = String(raw || '').trim();
  const mM = s.match(/^M[:\-]?(\d+)$/i);
  if (mM) return { kind: 'methodology', id: mM[1].padStart(3, '0') };
  const mC = s.match(/^C[:\-]?(\d+)$/i);
  if (mC) return { kind: 'cognition', id: mC[1].padStart(3, '0') };
  const mCf = s.match(/^CF[:\-]?(\d+)$/i);
  if (mCf) return { kind: 'conflict', id: String(Number(mCf[1])) };
  return null;
}

interface MethodologyPageProps {
  workspace: WorkspaceData;
  aiConfig: AiSafeConfig | null;
  isActive?: boolean;
  recentIngestJob?: BackgroundJobSummary | null;
  onJobStarted?: (job: BackgroundJobSummary) => void;
  onJobFinished?: () => void;
  initialCardId?: string | null;
  initialConflictId?: string | null;
  initialModal?: 'createCard' | 'aiIngest' | null;
  initialDraftNote?: QuickDraftNotePayload | null;
  onDraftNoteAccepted?: (noteId: string, target: 'cognition' | 'method' | 'judgment') => void;
  onConsumeInitial?: () => void;
  onOpenEntity: (ref: EntityRef) => void;
  onOpenAiSettings: () => void;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: () => void) => void;
  onHydrateEntity?: (
    kind: WorkspaceHydratableKind | 'daily',
    id: string
  ) => Promise<WorkspaceCardDetailResponse | null>;
  onEnsureFullWorkspace?: () => Promise<WorkspaceData | null>;
  onToast: (msg: string) => void;
}

export const MethodologyPage: React.FC<MethodologyPageProps> = ({
  workspace,
  aiConfig,
  isActive = true,
  recentIngestJob,
  onJobStarted,
  onJobFinished,
  initialCardId,
  initialConflictId,
  initialModal,
  initialDraftNote,
  onDraftNoteAccepted,
  onConsumeInitial,
  onOpenEntity,
  onOpenAiSettings,
  onRequestMutation,
  onHydrateEntity,
  onEnsureFullWorkspace,
  onToast,
}) => {
  const { t } = useI18n();
  const paneActive = usePaneActive();
  const effectiveActive = isActive && paneActive;
  const effectiveActiveRef = useRef(effectiveActive);
  effectiveActiveRef.current = effectiveActive;
  const { methodology, backlinks } = workspace;

  const [subView, setSubView] = useState<'cards' | 'graph' | 'conflicts' | 'logs'>('cards');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [sectionFilter, setSectionFilter] = useState('ALL');
  const [credFilter, setCredFilter] = useState<'ALL' | 'HIGH' | 'MID' | 'LOW' | 'REVIEWS' | 'AMENDED' | 'VERIFY'>('ALL');
  const [domainFilter, setDomainFilter] = useState('ALL');
  const [regimeFilter, setRegimeFilter] = useState('ALL');
  const [horizonFilter, setHorizonFilter] = useState('ALL');
  const [subsystemFilter, setSubsystemFilter] = useState('ALL');
  const [showOrthoFilters, setShowOrthoFilters] = useState(true);
  const [viewStyle, setViewStyle] = useResearchViewStyle();
  const [orthoViewMode, setOrthoViewMode] = useState<'neural' | 'tags'>(() => (viewStyle === 'classic' ? 'tags' : 'neural'));

  useEffect(() => {
    setOrthoViewMode(viewStyle === 'classic' ? 'tags' : 'neural');
    if (viewStyle === 'classic' && subView === 'graph') {
      setSubView('cards');
    }
  }, [viewStyle]);
  // KB v4.0 只读专题战术手册抽屉状态
  const [playbooksList, setPlaybooksList] = useState<{ file: string; title: string; bytes: number; updatedAt: string }[]>([]);
  const [playbookDrawerOpen, setPlaybookDrawerOpen] = useState(false);
  const [activePlaybookFile, setActivePlaybookFile] = useState<string>('');
  const [activePlaybookContent, setActivePlaybookContent] = useState<string>('');
  const [loadingPlaybook, setLoadingPlaybook] = useState(false);
  const [selectedCardId, setSelectedCardId] = useState<string>(methodology.cards[0]?.id || '001');
  const [selectedConflictId, setSelectedConflictId] = useState<number>(
    methodology.conflicts[methodology.conflicts.length - 1]?.id || 1
  );

  // KB v2 逐日复盘实证时间轴 (review-log.jsonl) 懒加载状态
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [timelineCache, setTimelineCache] = useState<Record<string, KbCardTimelineResponse>>({});
  const [timelineLoadingId, setTimelineLoadingId] = useState<string | null>(null);
  const [timelineErrors, setTimelineErrors] = useState<Record<string, string>>({});

  const hasV2Meta = useMemo(
    () => workspace.kbMode === 'v2' || methodology.cards.some((c) => Boolean(c.v2Meta)),
    [workspace.kbMode, methodology.cards]
  );

  const orthogonalOptions = useMemo(() => {
    const domains = new Set<string>();
    const regimes = new Set<string>();
    const horizons = new Set<string>();
    for (const c of methodology.cards) {
      for (const d of c.v2Meta?.domains || []) domains.add(d);
      for (const r of c.v2Meta?.regimes || []) regimes.add(r);
      for (const h of c.v2Meta?.horizons || []) horizons.add(h);
    }
    return {
      domains: [...domains].sort(),
      regimes: [...regimes].sort(),
      horizons: [...horizons].sort(),
    };
  }, [methodology.cards]);

  const formatDomain = (d: string) => (DOMAIN_LABELS[d] ? t(DOMAIN_LABELS[d][0], DOMAIN_LABELS[d][1]) : d);
  const formatRegime = (r: string) => (REGIME_LABELS[r] ? t(REGIME_LABELS[r][0], REGIME_LABELS[r][1]) : r);
  const formatHorizon = (h: string) => (HORIZON_LABELS[h] ? t(HORIZON_LABELS[h][0], HORIZON_LABELS[h][1]) : h);

  useEffect(() => {
    setTimelineExpanded(false);
  }, [selectedCardId]);

  const playbooksStaleRef = useRef(false);
  const playbooksLoadedAtRef = useRef<string | null>(null);

  useEffect(() => {
    const loadedAtChanged =
      playbooksLoadedAtRef.current !== null && playbooksLoadedAtRef.current !== workspace.loadedAt;
    if (!effectiveActive) {
      if (loadedAtChanged) {
        playbooksStaleRef.current = true;
      }
      return;
    }
    if (playbooksLoadedAtRef.current === null || playbooksStaleRef.current || loadedAtChanged) {
      playbooksLoadedAtRef.current = workspace.loadedAt;
      playbooksStaleRef.current = false;
      setTimelineCache({});
      setTimelineErrors({});
      let alive = true;
      api
        .kbPlaybooks()
        .then((res) => {
          if (alive) setPlaybooksList(res?.items || []);
        })
        .catch(() => {
          if (alive) setPlaybooksList([]);
        });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [effectiveActive, workspace.loadedAt]);

  const playbookSeqRef = useRef(0);

  const openPlaybookReader = async (fileName: string) => {
    const seq = ++playbookSeqRef.current;
    setPlaybookDrawerOpen(true);
    setActivePlaybookFile(fileName);
    setActivePlaybookContent('');
    setLoadingPlaybook(true);
    try {
      const res = await api.kbReadPlaybook(fileName);
      if (seq !== playbookSeqRef.current) return;
      setActivePlaybookContent(res?.content || '');
    } catch (err: any) {
      if (seq !== playbookSeqRef.current) return;
      setActivePlaybookContent(`> 读取 Playbook 失败：${err?.message || '未知错误'}`);
    } finally {
      if (seq === playbookSeqRef.current) setLoadingPlaybook(false);
    }
  };

  const fetchCardTimeline = async (kbId: string, force = false) => {
    if (!force && timelineCache[kbId]) return;
    setTimelineLoadingId(kbId);
    setTimelineErrors((prev) => {
      const next = { ...prev };
      delete next[kbId];
      return next;
    });
    try {
      const res = await api.kbCardTimeline(kbId);
      setTimelineCache((prev) => ({ ...prev, [kbId]: res }));
    } catch (err: any) {
      setTimelineErrors((prev) => ({
        ...prev,
        [kbId]: err?.message || t('加载实证时间轴失败', 'Failed to load empirical timeline'),
      }));
    } finally {
      setTimelineLoadingId((cur) => (cur === kbId ? null : cur));
    }
  };

  // Modals
  const [showCreateCard, setShowCreateCard] = useState(false);
  const [showAiIngest, setShowAiIngest] = useState(false);
  const [ingestInitialMode, setIngestInitialMode] = useState<'document' | 'voice'>('document');
  const [showAmendModal, setShowAmendModal] = useState(false);
  const [showCredModal, setShowCredModal] = useState(false);
  const [showRawEditModal, setShowRawEditModal] = useState(false);
  const [showCreateConflict, setShowCreateConflict] = useState(false);
  const [showAnchorModal, setShowAnchorModal] = useState(false);

  // Wave 2 Module E：卡片定时观察锚 & 影响本卡的待审 AI 提案
  interface CardObservationAnchorItem {
    anchorId: string;
    id: string;
    title: string;
    dueDate: string | null;
    checkType: 'price' | 'financial' | 'market_breadth' | 'macro' | 'mixed';
    tickers: string[];
    passCriteria: string;
    failCriteria: string;
    note: string;
    urgency: string;
    status: string;
    sourceSubtype: string;
  }
  interface CardPendingProposalSummary {
    id: string;
    anchorTitle: string;
    verdict: string;
    evidenceSummary: string;
    opCount: number;
    createdAt: string;
  }
  const [anchorFetchError, setAnchorFetchError] = useState<string | null>(null);
  const [anchorsByCard, setAnchorsByCard] = useState<Record<string, CardObservationAnchorItem[]>>({});
  const [pendingProposalsByCard, setPendingProposalsByCard] = useState<Record<string, CardPendingProposalSummary[]>>({});
  const [anchorForm, setAnchorForm] = useState({
    id: '',
    title: '',
    due_date: '',
    check_type: 'mixed' as 'price' | 'financial' | 'market_breadth' | 'macro' | 'mixed',
    tickers: '',
    pass_criteria: '',
    fail_criteria: '',
    note: '',
  });

  const anchorsStaleRef = useRef(false);
  const anchorsLoadedAtRef = useRef<string | null>(null);
  const anchorsControllerRef = useRef<AbortController | null>(null);

  const refreshAnchorsOverview = useRef<() => Promise<void>>(async () => {});
  refreshAnchorsOverview.current = async () => {
    anchorsControllerRef.current?.abort();
    const request = new AbortController();
    anchorsControllerRef.current = request;
    const combined = createCombinedTimeoutSignal(25_000, request.signal);
    try {
      const response = await fetch('/api/anchors/overview', {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-SRW-Client': 'workbench',
          ...getWorkspaceHeaders(),
        },
        signal: combined.signal,
      });
      const data = await parseSafeJsonResponse<any>(response, '观察锚接口返回无效数据');
      if (request.signal.aborted) return;
      setAnchorFetchError(null);
      const aMap: Record<string, CardObservationAnchorItem[]> = {};
      for (const a of data.anchors || []) {
        if (a.sourceType !== 'methodology') continue;
        const cid = String(a.entityRef?.id || String(a.sourceRef || '').replace(/\D/g, '')).padStart(3, '0');
        if (!aMap[cid]) aMap[cid] = [];
        const rawIdMatch = String(a.anchorId || '').match(/^method:\d{3}:(.+)$/);
        let parsedRaw: any = {};
        try {
          parsedRaw = JSON.parse(a.rawContext || '{}');
        } catch {
          parsedRaw = {};
        }
        aMap[cid].push({
          anchorId: a.anchorId,
          id: parsedRaw.id || (rawIdMatch ? rawIdMatch[1] : a.anchorId),
          title: parsedRaw.title || String(a.title || '').replace(/^\[卡\d{3}\]\s*/, ''),
          dueDate: a.dueDate || null,
          checkType: a.checkType || 'mixed',
          tickers: Array.isArray(a.tickers) ? a.tickers : [],
          passCriteria: a.passCriteria || '',
          failCriteria: a.failCriteria || '',
          note: parsedRaw.note || '',
          urgency: a.urgency || 'open',
          status: a.status || 'open',
          sourceSubtype: a.sourceSubtype || 'explicit_anchor',
        });
      }
      const pMap: Record<string, CardPendingProposalSummary[]> = {};
      for (const p of data.proposals || []) {
        if (p.status !== 'pending') continue;
        const touched = new Set<string>(Array.isArray(p.linkedMethodIds) ? p.linkedMethodIds : []);
        for (const op of p.proposedOperations || []) {
          if (String(op?.action || '').startsWith('methodology.') && op?.payload?.cardId) {
            touched.add(String(op.payload.cardId).replace(/\D/g, '').padStart(3, '0'));
          }
        }
        for (const cid of touched) {
          if (!pMap[cid]) pMap[cid] = [];
          pMap[cid].push({
            id: p.id,
            anchorTitle: p.anchorTitle || p.anchorId,
            verdict: p.verdict || 'inconclusive',
            evidenceSummary: p.evidenceSummary || '',
            opCount: Array.isArray(p.proposedOperations) ? p.proposedOperations.length : 0,
            createdAt: p.createdAt || '',
          });
        }
      }
      setAnchorsByCard(aMap);
      setPendingProposalsByCard(pMap);
    } catch (error) {
      if (request.signal.aborted) return;
      setAnchorsByCard({});
      setPendingProposalsByCard({});
      setAnchorFetchError(
        combined.didTimeout()
          ? '加载观察锚超时（>25s）'
          : error instanceof Error
          ? error.message
          : String(error)
      );
    } finally {
      combined.cleanup();
    }
  };

  useEffect(() => {
    const onAnchorsChanged = () => {
      if (!effectiveActiveRef.current) {
        anchorsStaleRef.current = true;
        return;
      }
      void refreshAnchorsOverview.current();
    };
    window.addEventListener('srw-anchors-changed', onAnchorsChanged);
    return () => {
      window.removeEventListener('srw-anchors-changed', onAnchorsChanged);
      anchorsControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const loadedAtChanged =
      anchorsLoadedAtRef.current !== null && anchorsLoadedAtRef.current !== workspace.loadedAt;
    if (!effectiveActive) {
      if (loadedAtChanged) {
        anchorsStaleRef.current = true;
      }
      anchorsControllerRef.current?.abort();
      return;
    }
    if (anchorsLoadedAtRef.current === null || anchorsStaleRef.current || loadedAtChanged) {
      anchorsLoadedAtRef.current = workspace.loadedAt;
      anchorsStaleRef.current = false;
      void refreshAnchorsOverview.current();
    }
  }, [effectiveActive, workspace.loadedAt]);

  // Form states
  const [newCardForm, setNewCardForm] = useState(() => methodDraft());
  const [amendForm, setAmendForm] = useState({ batchNote: '日常增订', content: '' });
  const [credForm, setCredForm] = useState({ delta: 0, shortNote: '', reason: '' });
  const [rawEditForm, setRawEditForm] = useState({ cardId: '', summary: '', rawMarkdown: '', expectedTargetSha256: '' });
  const [conflictForm, setConflictForm] = useState({ title: '', sides: '', conflictPoint: '', resolution: '' });

  useEffect(() => {
    if (initialDraftNote && initialDraftNote.target === 'method') {
      const symTag = initialDraftNote.symbol ? ` · ${initialDraftNote.symbol}` : '';
      setSubView('cards');
      setNewCardForm({
        ...methodDraft(),
        topic: `${initialDraftNote.tag}${symTag}`,
        coreThesis: initialDraftNote.text,
        source: `盘中闪念速记 (${quickNoteTime(initialDraftNote.createdAt)})`,
      });
      setShowCreateCard(true);
      onDraftNoteAccepted?.(initialDraftNote.noteId, 'method');
      onConsumeInitial?.();
      return;
    }
    if (initialCardId) {
      setSubView('cards');
      setSelectedCardId(initialCardId);
      onConsumeInitial?.();
    } else if (initialConflictId) {
      setSubView('conflicts');
      setSelectedConflictId(Number(initialConflictId));
      onConsumeInitial?.();
    } else if (initialModal === 'createCard') {
      setSubView('cards');
      setShowCreateCard(true);
      onConsumeInitial?.();
    } else if (initialModal === 'aiIngest') {
      setSubView('cards');
      setShowAiIngest(true);
      onConsumeInitial?.();
    }
  }, [initialCardId, initialConflictId, initialModal, initialDraftNote, onDraftNoteAccepted, onConsumeInitial]);

  const filteredCards = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return methodology.cards.filter((c) => {
      if (sectionFilter !== 'ALL' && c.sectionTitle !== sectionFilter) return false;
      if (credFilter === 'HIGH' && (c.credibilityScore ?? 0) < 0.7) return false;
      if (credFilter === 'MID' && ((c.credibilityScore ?? 0) < 0.5 || (c.credibilityScore ?? 0) >= 0.7)) return false;
      if (credFilter === 'LOW' && (c.credibilityScore ?? 1) >= 0.5) return false;
      if (credFilter === 'REVIEWS' && (c.reviewCount ?? c.reviewHistoryTotal ?? c.reviewLogs.length) === 0) return false;
      if (credFilter === 'AMENDED' && (c.amendmentCount ?? c.amendments.length) === 0) return false;
      if (credFilter === 'VERIFY' && !c.isPendingVerify) return false;
      if (domainFilter !== 'ALL' && !(c.v2Meta?.domains || []).includes(domainFilter)) return false;
      if (regimeFilter !== 'ALL' && !(c.v2Meta?.regimes || []).includes(regimeFilter)) return false;
      if (horizonFilter !== 'ALL' && !(c.v2Meta?.horizons || []).includes(horizonFilter)) return false;
      if (subsystemFilter !== 'ALL') {
        const subs = c.v2Meta?.subsystems || [];
        if (subsystemFilter === 'UNMAPPED') {
          if (subs.length > 0) return false;
        } else if (!subs.includes(subsystemFilter)) {
          return false;
        }
      }
      if (!q) return true;
      return (
        c.id.includes(q) ||
        c.title.toLowerCase().includes(q) ||
        c.system.toLowerCase().includes(q) ||
        c.coreThesis.toLowerCase().includes(q) ||
        c.source.toLowerCase().includes(q) ||
        (c.rawMarkdown || '').toLowerCase().includes(q)
      );
    });
  }, [methodology.cards, deferredSearch, sectionFilter, credFilter, domainFilter, regimeFilter, horizonFilter, subsystemFilter]);

  const selectedCard: MethodologyCard | undefined =
    methodology.cards.find((c) => c.id === selectedCardId) || filteredCards[0];

  const selectedConflict =
    methodology.conflicts.find((c) => c.id === selectedConflictId) || methodology.conflicts[0];

  // 按需详情补水（< 3ms）：在 mode=index 轻快照下选中任意方法论卡片或冲突时立即拉取完整正文、全部复盘与增订轨迹
  useEffect(() => {
    if (!effectiveActive || subView !== 'cards' || !selectedCard || !onHydrateEntity) return;
    if (
      selectedCard.detailOmitted ||
      selectedCard.rawMarkdownOmitted ||
      (!selectedCard.isRevoked && !selectedCard.rawMarkdown)
    ) {
      void onHydrateEntity('methodology', selectedCard.id);
    }
  }, [
    effectiveActive,
    subView,
    selectedCard?.id,
    selectedCard?.detailOmitted,
    selectedCard?.rawMarkdownOmitted,
    selectedCard?.rawMarkdown,
    selectedCard?.isRevoked,
    onHydrateEntity,
  ]);

  useEffect(() => {
    if (!effectiveActive || subView !== 'conflicts' || !selectedConflict || !onHydrateEntity) return;
    if (
      selectedConflict.detailOmitted ||
      selectedConflict.rawMarkdownOmitted ||
      !selectedConflict.rawMarkdown
    ) {
      void onHydrateEntity('conflict', String(selectedConflict.id));
    }
  }, [
    effectiveActive,
    subView,
    selectedConflict?.id,
    selectedConflict?.detailOmitted,
    selectedConflict?.rawMarkdownOmitted,
    selectedConflict?.rawMarkdown,
    onHydrateEntity,
  ]);

  useEffect(() => {
    if (!effectiveActive || workspace.mode !== 'index' || !onEnsureFullWorkspace) return;
    if (
      showAiIngest ||
      showCreateCard ||
      showAmendModal ||
      showCredModal ||
      showRawEditModal ||
      showCreateConflict ||
      subView === 'graph' ||
      subView === 'logs' ||
      search.trim().length >= 1 ||
      deferredSearch.trim().length >= 1
    ) {
      void onEnsureFullWorkspace();
    }
  }, [
    effectiveActive,
    workspace.mode,
    showAiIngest,
    showCreateCard,
    showAmendModal,
    showCredModal,
    showRawEditModal,
    showCreateConflict,
    subView,
    search,
    deferredSearch,
    onEnsureFullWorkspace,
  ]);

  const cardBacklinks = selectedCard ? backlinks.methodBacklinks[selectedCard.id] || [] : [];

  const siblingCards = useMemo(() => {
    if (!selectedCard) return [];
    const sameSystem = methodology.cards.filter(
      (c) => c.id !== selectedCard.id && !c.isRevoked && (c.sectionTitle === selectedCard.sectionTitle || c.system === selectedCard.system)
    );
    return sameSystem.slice(0, 8);
  }, [methodology.cards, selectedCard]);

  const openRawEditor = async () => {
    if (!selectedCard) return;
    const targetCardId = selectedCard.id;
    let rawMd = selectedCard.rawMarkdown;
    let expectedTargetSha256 = '';
    if (workspace.kbMode === 'v2') {
      try {
        const detail = await api.getWorkspaceCard('methodology', targetCardId);
        if (!detail.editSource?.sha256 || !detail.editSource.rawMarkdown) throw new Error();
        rawMd = detail.editSource.rawMarkdown;
        expectedTargetSha256 = detail.editSource.sha256;
      } catch {
        onToast(t('无法载入卡片原件，请刷新后重试。', 'Unable to load source. Refresh and try again.'));
        return;
      }
    }
    const wasOmitted = Boolean(
      selectedCard.detailOmitted || selectedCard.rawMarkdownOmitted || (selectedCard as any).rawContentOmitted
    );
    if (!expectedTargetSha256 && (wasOmitted || !rawMd) && onHydrateEntity) {
      const detail = await onHydrateEntity('methodology', targetCardId);
      rawMd = detail?.item?.rawMarkdown || detail?.rawMarkdown || detail?.rawContent || rawMd;
    }
    if (!rawMd || (wasOmitted && !rawMd.trim())) {
      onToast(`加载卡片 ${targetCardId} 完整原文失败，已阻止打开空白编辑器以防误覆盖`);
      return;
    }
    setRawEditForm({
      cardId: targetCardId,
      summary: `定向修订卡片 ${targetCardId}`,
      rawMarkdown: rawMd, expectedTargetSha256,
    });
    setShowRawEditModal(true);
  };

  const openCredModal = () => {
    setCredForm({ delta: 0, shortNote: '', reason: '' });
    setShowCredModal(true);
  };

  const credColor = (score: number | null) => {
    if (score === null) return 'var(--text-muted)';
    if (score >= 0.8) return 'var(--emerald)';
    if (score >= 0.65) return 'var(--navy)';
    if (score >= 0.45) return 'var(--amber)';
    return 'var(--crimson)';
  };

  const credDotClass = (score: number | null) => {
    if (score === null) return 'cockpit-dot-muted';
    if (score >= 0.8) return 'cockpit-dot-emerald';
    if (score >= 0.65) return 'cockpit-dot-navy';
    if (score >= 0.45) return 'cockpit-dot-amber';
    return 'cockpit-dot-crimson';
  };

  const activeFilterStyle: React.CSSProperties = {
    borderColor: 'var(--navy)',
    background: 'var(--navy-soft)',
    color: 'var(--navy)',
    fontWeight: 600,
  };

  return (
    <div className="page-viewport">
      {/* 二级子工具条 */}
      <div
        style={{
          padding: '10px 22px',
          background: 'var(--bg-elev)',
          borderBottom: '1px solid var(--border-strong)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div className="seg-tabs" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
          <button
            type="button"
            className={`seg-tab ${subView === 'cards' ? 'active' : ''}`}
            onClick={() => setSubView('cards')}
          >
            <BookOpen size={14} /> {t('方法论卡片', 'Methodology Cards')} ({methodology.stats.totalTitles})
          </button>
          {viewStyle === 'neural' && (
            <button
              type="button"
              className={`seg-tab ${subView === 'graph' ? 'active' : ''}`}
              onClick={() => setSubView('graph')}
            >
              <Network size={14} /> {t('神经元图谱', 'Neural Graph')}
            </button>
          )}
          <button
            type="button"
            className={`seg-tab ${subView === 'conflicts' ? 'active' : ''}`}
            onClick={() => setSubView('conflicts')}
          >
            <Flame size={14} /> {t('冲突矩阵', 'Conflict Matrix')} ({methodology.stats.conflictCount})
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'logs' ? 'active' : ''}`}
            onClick={() => setSubView('logs')}
          >
            <History size={14} /> {t('历史入库清单', 'Ingestion Logs')} ({methodology.ingestionLogs.length})
          </button>
        </div>

        <div className="cockpit-actions">
          <div className="cockpit-action-group" role="group" aria-label={t('视图版本切换', 'View version toggle')}>
            <button
              type="button"
              className="cockpit-seg-btn"
              style={viewStyle === 'classic' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
              onClick={() => setViewStyle('classic')}
              title={t('切换至原版简洁视图（标签筛选 + 紧凑引用芯片 + 精简预览）', 'Switch to Classic compact view')}
            >
              {t('经典版', 'Classic')}
            </button>
            <button
              type="button"
              className="cockpit-seg-btn"
              style={viewStyle === 'neural' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
              onClick={() => setViewStyle('neural')}
              title={t('切换至神经网络版（交互式网状图 + 局部引用图谱 + 三段式溯源）', 'Switch to Neural Graph view')}
            >
              <Network size={12} /> {t('神经网版', 'Neural')}
            </button>
          </div>
          <div className="cockpit-action-group">
            <button
              type="button"
              className="cockpit-seg-btn"
              onClick={() => {
                setIngestInitialMode('voice');
                setShowAiIngest(true);
              }}
              title={t('实时语音口述或上传录音，一键清洗并 AI 转化为方法论卡片', 'Voice dictation or audio-to-card AI ingestion')}
            >
              <Mic size={13} color="var(--text-muted)" /> {t('语音输入转化', 'Voice Ingest')}
            </button>
            <button
              type="button"
              className="cockpit-seg-btn"
              onClick={() => {
                setIngestInitialMode('document');
                setShowAiIngest(true);
              }}
            >
              <Sparkles size={13} color="var(--text-muted)" /> {t('AI 文献/文档转化', 'AI Doc Ingest')}
            </button>
          </div>
          {subView === 'conflicts' ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowCreateConflict(true)}>
              <Plus size={14} /> {t('新增冲突', 'New Conflict')} #{methodology.stats.nextConflictId}
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowCreateCard(true)}>
              <Plus size={14} /> {t('新建方法论卡片', 'New Card')} ({methodology.stats.nextCardId})
            </button>
          )}
        </div>
      </div>

      {/* 子视图 1：方法论卡片 Master-Detail */}
      {subView === 'cards' && (
        <div className="split-workbench">
          <div className="list-pane">
            <div className="list-pane-header" style={{ flexShrink: 0, maxHeight: '52%', overflowY: 'auto' }}>
              <div style={{ position: 'relative' }}>
                <Search
                  size={14}
                  color="var(--text-muted)"
                  style={{ position: 'absolute', left: 10, top: 10 }}
                />
                <input
                  className="input"
                  style={{ paddingLeft: 30 }}
                  placeholder={t('搜卡号、主题、核心论断、来源...', 'Search ID, topic, thesis, source...')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <select
                className="select"
                value={sectionFilter}
                onChange={(e) => setSectionFilter(e.target.value)}
                style={{ fontSize: 12.5, padding: '6px 9px' }}
              >
                <option value="ALL">{t(`全部章节（${methodology.sections.length} 编）`, `All Sections (${methodology.sections.length})`)}</option>
                {methodology.sections.map((s) => (
                  <option key={s.title} value={s.title}>
                    {s.title}
                  </option>
                ))}
              </select>

              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {(
                  [
                    ['ALL', t('全部', 'All')],
                    ['HIGH', t('高确信 ≥0.7', 'High ≥0.7')],
                    ['REVIEWS', `${t('含复盘', 'Reviewed')} (${methodology.stats.withReviewsCount})`],
                    ['AMENDED', t('含增订', 'Amended')],
                    ['VERIFY', `${t('待核', 'Verify')} (${methodology.stats.pendingVerifyCount})`],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className="btn btn-sm"
                    style={{
                      padding: '2px 8px',
                      fontSize: 11.5,
                      borderRadius: 4,
                      ...(credFilter === k ? activeFilterStyle : {}),
                    }}
                    onClick={() => setCredFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* KB v2 神经元网状图 / 正交维度筛选（学习 HLG v2.1 三层交互图谱） */}
              {hasV2Meta &&
                (orthogonalOptions.domains.length > 0 ||
                  orthogonalOptions.regimes.length > 0 ||
                  orthogonalOptions.horizons.length > 0) && (
                  <div className="neural-sidebar-box">
                    <div className="neural-sidebar-bar" style={{ flexWrap: 'wrap', rowGap: 4 }}>
                      <button
                        type="button"
                        className="neural-sidebar-label"
                        onClick={() => setShowOrthoFilters((v) => !v)}
                      >
                        {showOrthoFilters ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        {orthoViewMode === 'neural' && <Network size={11} />}
                        {t('投研维度筛选', 'Strategy Filters')}
                      </button>

                      <div className="neural-sidebar-tools" style={{ flexWrap: 'wrap' }}>
                        {playbooksList.length > 0 && (
                          <button
                            type="button"
                            className="cockpit-link-btn"
                            style={{ padding: '0 4px', fontSize: 10.5, color: 'var(--teal)' }}
                            onClick={() => openPlaybookReader(playbooksList[0].file)}
                            title={t('查阅专题战术手册', 'Open Strategy Playbooks')}
                          >
                            <BookOpen size={10} /> {t(`手册 (${playbooksList.length})`, `Playbooks (${playbooksList.length})`)}
                          </button>
                        )}
                        {showOrthoFilters && (
                          <div className="neural-mini-toggle" role="group" aria-label={t('筛选视图切换', 'Filter view mode')}>
                            <button
                              type="button"
                              className={orthoViewMode === 'neural' ? 'active' : ''}
                              onClick={() => setOrthoViewMode('neural')}
                            >
                              {t('网状图', 'Mesh')}
                            </button>
                            <button
                              type="button"
                              className={orthoViewMode === 'tags' ? 'active' : ''}
                              onClick={() => setOrthoViewMode('tags')}
                            >
                              {t('标签', 'Tags')}
                            </button>
                          </div>
                        )}
                        {(domainFilter !== 'ALL' || regimeFilter !== 'ALL' || horizonFilter !== 'ALL' || subsystemFilter !== 'ALL') && (
                          <button
                            type="button"
                            className="cockpit-link-btn"
                            style={{ padding: '0 3px', fontSize: 10.5, color: 'var(--crimson)' }}
                            onClick={() => {
                              setDomainFilter('ALL');
                              setRegimeFilter('ALL');
                              setHorizonFilter('ALL');
                              setSubsystemFilter('ALL');
                            }}
                          >
                            {t('清空', 'Reset')}
                          </button>
                        )}
                      </div>
                    </div>

                    {showOrthoFilters && orthoViewMode === 'neural' && (
                      <NeuralTaxonomyGraph
                        mode="compact"
                        workspace={workspace}
                        cards={methodology.cards}
                        filters={{
                          subsystem: subsystemFilter,
                          domain: domainFilter,
                          regime: regimeFilter,
                          horizon: horizonFilter,
                        }}
                        onChangeFilters={(patch) => {
                          if (patch.subsystem !== undefined) setSubsystemFilter(patch.subsystem);
                          if (patch.domain !== undefined) setDomainFilter(patch.domain);
                          if (patch.regime !== undefined) setRegimeFilter(patch.regime);
                          if (patch.horizon !== undefined) setHorizonFilter(patch.horizon);
                        }}
                        onResetFilters={() => {
                          setSubsystemFilter('ALL');
                          setDomainFilter('ALL');
                          setRegimeFilter('ALL');
                          setHorizonFilter('ALL');
                        }}
                        onOpenWorkbench={() => setSubView('graph')}
                        onOpenEntity={onOpenEntity}
                        domainLabels={DOMAIN_LABELS}
                        regimeLabels={REGIME_LABELS}
                        horizonLabels={HORIZON_LABELS}
                        subsystemLabels={SUBSYSTEM_LABELS}
                      />
                    )}

                    {showOrthoFilters && orthoViewMode === 'tags' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 170, overflowY: 'auto', paddingRight: 2 }}>
                        <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap', alignItems: 'center' }}>
                          <span style={{ fontSize: 10, color: 'var(--text-muted)', marginRight: 2 }}>{t('子系统', 'Sub')}:</span>
                          {(['S1', 'S2', 'S3', 'S4', 'S5'] as const).map((sub) => (
                            <button
                              key={sub}
                              type="button"
                              className="btn btn-sm"
                              style={{
                                padding: '1px 6px',
                                fontSize: 10.5,
                                borderRadius: 4,
                                ...(subsystemFilter === sub ? activeFilterStyle : {}),
                              }}
                              onClick={() => setSubsystemFilter((cur) => (cur === sub ? 'ALL' : sub))}
                            >
                              {t(SUBSYSTEM_LABELS[sub][0], SUBSYSTEM_LABELS[sub][1])}
                            </button>
                          ))}
                        </div>
                        {orthogonalOptions.domains.length > 0 && (
                          <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap', alignItems: 'center' }}>
                            <span style={{ fontSize: 10, color: 'var(--text-muted)', marginRight: 2 }}>{t('领域', 'Dom')}:</span>
                            {orthogonalOptions.domains.map((d) => (
                              <button
                                key={d}
                                type="button"
                                className="btn btn-sm"
                                style={{
                                  padding: '1px 6px',
                                  fontSize: 10.5,
                                  borderRadius: 4,
                                  ...(domainFilter === d ? activeFilterStyle : {}),
                                }}
                                onClick={() => setDomainFilter((cur) => (cur === d ? 'ALL' : d))}
                              >
                                {formatDomain(d)}
                              </button>
                            ))}
                          </div>
                        )}
                        {orthogonalOptions.regimes.length > 0 && (
                          <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap', alignItems: 'center' }}>
                            <span style={{ fontSize: 10, color: 'var(--text-muted)', marginRight: 2 }}>{t('市场态', 'Reg')}:</span>
                            {orthogonalOptions.regimes.map((r) => (
                              <button
                                key={r}
                                type="button"
                                className="btn btn-sm"
                                style={{
                                  padding: '1px 6px',
                                  fontSize: 10.5,
                                  borderRadius: 4,
                                  ...(regimeFilter === r ? activeFilterStyle : {}),
                                }}
                                onClick={() => setRegimeFilter((cur) => (cur === r ? 'ALL' : r))}
                              >
                                {formatRegime(r)}
                              </button>
                            ))}
                          </div>
                        )}
                        {orthogonalOptions.horizons.length > 0 && (
                          <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap', alignItems: 'center' }}>
                            <span style={{ fontSize: 10, color: 'var(--text-muted)', marginRight: 2 }}>{t('周期', 'Hor')}:</span>
                            {orthogonalOptions.horizons.map((h) => (
                              <button
                                key={h}
                                type="button"
                                className="btn btn-sm"
                                style={{
                                  padding: '1px 6px',
                                  fontSize: 10.5,
                                  borderRadius: 4,
                                  ...(horizonFilter === h ? activeFilterStyle : {}),
                                }}
                                onClick={() => setHorizonFilter((cur) => (cur === h ? 'ALL' : h))}
                              >
                                {formatHorizon(h)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('显示', 'Showing')} <strong className="num">{filteredCards.length}</strong> / {methodology.stats.totalTitles}
                {methodology.stats.declaredMissing.length > 0 || methodology.stats.revokedCount > 0
                  ? `（${
                      methodology.stats.declaredMissing.length > 0
                        ? `${t('缺号', 'Gap')} ${methodology.stats.declaredMissing.join('/')}`
                        : ''
                    }${
                      methodology.stats.declaredMissing.length > 0 && methodology.stats.revokedCount > 0 ? '，' : ''
                    }${methodology.stats.revokedCount > 0 ? `${t('已撤销', 'Revoked')} ${methodology.stats.revokedCount}` : ''}）`
                  : ''}
              </div>
            </div>

            <div className="list-pane-scroll">
              {filteredCards.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`list-card ${selectedCard?.id === c.id ? 'selected' : ''}`}
                  onClick={() => setSelectedCardId(c.id)}
                >
                  <div className="list-card-top">
                    <span className="cockpit-feed-id" style={{ color: 'var(--navy)' }}>
                      卡片 {c.id}
                    </span>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      {c.isRevoked && (
                        <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-crimson" />撤销
                        </span>
                      )}
                      {c.isArchived && (
                        <span className="cockpit-status cockpit-status-violet" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-violet" />封存
                        </span>
                      )}
                      {c.isHighPaused && (
                        <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-amber" />高位暂停
                        </span>
                      )}
                      {!c.isRevoked && (
                        <span
                          className="cockpit-status mono num"
                          style={{ fontSize: 11.5, color: credColor(c.credibilityScore) }}
                        >
                          <span className={`cockpit-dot ${credDotClass(c.credibilityScore)}`} />
                          {c.credibilityScore ?? '-'}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="list-card-title">{c.title}</div>
                  <div className="list-card-sub">
                    <span>{c.system}</span>
                    {(c.reviewCount ?? c.reviewHistoryTotal ?? c.reviewLogs.length) > 0 && (
                      <span className="mono num" style={{ fontSize: 11 }}>
                        · 复盘 {c.reviewCount ?? c.reviewHistoryTotal ?? c.reviewLogs.length}
                      </span>
                    )}
                    {c.v2Meta && (c.v2Meta.independentChains || 0) > 0 && (
                      <span className="mono num" style={{ fontSize: 11, color: 'var(--teal)' }}>
                        · {t(`独立链 ${c.v2Meta.independentChains}`, `${c.v2Meta.independentChains} chains`)}
                      </span>
                    )}
                    {(c.amendmentCount ?? c.amendments.length) > 0 && (
                      <span className="mono num" style={{ fontSize: 11 }}>
                        · 增订 {c.amendmentCount ?? c.amendments.length}
                      </span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* 右侧详情与维护区 */}
          <div className="detail-pane">
            {!selectedCard ? (
              <div className="empty-state">请从左侧选择一张方法论卡片</div>
            ) : (
              <div className="detail-canvas">
                {/* 卡片头部 */}
                <div className="cockpit-sheet" style={{ marginBottom: 14 }}>
                  <div className="panel-pad">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
                      <div style={{ flex: 1, minWidth: 'min(100%, 240px)' }}>
                        <div className="cockpit-meta-strip" style={{ marginBottom: 8, gap: '6px 10px' }}>
                          <span className="mono" style={{ fontWeight: 700, color: 'var(--navy)', fontSize: 12 }}>
                            卡片 {selectedCard.id}
                          </span>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>{selectedCard.system}</span>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span
                            className="cockpit-status mono num"
                            style={{ fontSize: 12, color: credColor(selectedCard.credibilityScore) }}
                          >
                            <span className={`cockpit-dot ${credDotClass(selectedCard.credibilityScore)}`} />
                            可信度 {selectedCard.credibilityScore ?? '-'}
                          </span>
                          {selectedCard.v2Meta && typeof selectedCard.v2Meta.independentChains === 'number' && selectedCard.v2Meta.independentChains > 0 && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--teal)' }}>
                                {t(`独立验证 ${selectedCard.v2Meta.independentChains}`, `${selectedCard.v2Meta.independentChains} Chains`)}
                              </span>
                            </>
                          )}
                          {selectedCard.v2Meta && typeof selectedCard.v2Meta.reviewEventCount === 'number' && selectedCard.v2Meta.reviewEventCount > 0 && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                                {t(`复盘 ${selectedCard.v2Meta.reviewEventCount} 次`, `${selectedCard.v2Meta.reviewEventCount} Reviews`)}
                              </span>
                            </>
                          )}
                          {selectedCard.isArchived && (
                            <span className="cockpit-status cockpit-status-violet" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-violet" />封存维持
                            </span>
                          )}
                          {selectedCard.isHighPaused && (
                            <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-amber" />高位暂停上调
                            </span>
                          )}
                          {selectedCard.isPendingVerify && (
                            <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-amber" />待核
                            </span>
                          )}
                          {selectedCard.isPendingRetire && (
                            <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-crimson" />【待淘汰】
                            </span>
                          )}
                          {selectedCard.isRevoked && (
                            <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-crimson" />已撤销保留编号
                            </span>
                          )}
                        </div>
                        <h2 className="cockpit-title" style={{ margin: '0 0 6px', fontSize: 18.5, lineHeight: 1.35 }}>
                          {selectedCard.title}
                        </h2>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          归属：{selectedCard.sectionTitle} · 正文行 L{selectedCard.startLine}–L{selectedCard.endLine}
                          {selectedCard.batchTag ? ` · ${selectedCard.batchTag}` : ''}
                        </div>

                        {selectedCard.v2Meta &&
                          ((selectedCard.v2Meta.subsystems?.length || 0) > 0 ||
                            (selectedCard.v2Meta.domains?.length || 0) > 0 ||
                            (selectedCard.v2Meta.regimes?.length || 0) > 0 ||
                            (selectedCard.v2Meta.horizons?.length || 0) > 0) && (
                            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 9, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                              {(selectedCard.v2Meta.subsystems || []).map((sub) => (
                                <button
                                  key={`sub-${sub}`}
                                  type="button"
                                  className="btn btn-sm mono"
                                  style={{ padding: '1px 7px', fontSize: 11, borderRadius: 4, color: 'var(--violet)' }}
                                  onClick={() => setSubsystemFilter((cur) => (cur === sub ? 'ALL' : sub))}
                                  title={
                                    selectedCard.v2Meta?.subsystemSource === 'frontmatter'
                                      ? t('源卡显式声明的 KB v4.0 子系统', 'Explicit card metadata subsystem')
                                      : t('由受控领域标签确定性派生（只读视图）', 'Deterministically derived from controlled domains (read-only)')
                                  }
                                >
                                  {SUBSYSTEM_LABELS[sub] ? t(SUBSYSTEM_LABELS[sub][0], SUBSYSTEM_LABELS[sub][1]) : sub}
                                </button>
                              ))}
                              {(selectedCard.v2Meta.domains || []).map((d) => (
                                <button
                                  key={`cd-${d}`}
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ padding: '1px 7px', fontSize: 11, borderRadius: 4, color: 'var(--teal)' }}
                                  onClick={() => setDomainFilter((cur) => (cur === d ? 'ALL' : d))}
                                >
                                  {formatDomain(d)}
                                </button>
                              ))}
                              {(selectedCard.v2Meta.regimes || []).map((r) => (
                                <button
                                  key={`cr-${r}`}
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ padding: '1px 7px', fontSize: 11, borderRadius: 4, color: 'var(--amber)' }}
                                  onClick={() => setRegimeFilter((cur) => (cur === r ? 'ALL' : r))}
                                >
                                  {formatRegime(r)}
                                </button>
                              ))}
                              {(selectedCard.v2Meta.horizons || []).map((h) => (
                                <button
                                  key={`ch-${h}`}
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ padding: '1px 7px', fontSize: 11, borderRadius: 4, color: 'var(--navy)' }}
                                  onClick={() => setHorizonFilter((cur) => (cur === h ? 'ALL' : h))}
                                >
                                  {formatHorizon(h)}
                                </button>
                              ))}
                            </div>
                          )}
                      </div>

                      {!selectedCard.isRevoked && (
                        <div className="cockpit-actions">
                          <div className="cockpit-action-group">
                            <button
                              type="button"
                              className="cockpit-seg-btn"
                              onClick={() => {
                                setAmendForm({ batchNote: '日常增订', content: '' });
                                setShowAmendModal(true);
                              }}
                            >
                              <GitBranch size={12} /> 追加增订
                            </button>
                            <button type="button" className="cockpit-seg-btn" onClick={openRawEditor}>
                              <Edit3 size={12} /> 原文编辑
                            </button>
                          </div>
                          <button type="button" className="btn btn-primary btn-sm" onClick={openCredModal}>
                            <Scale size={13} /> 复盘调可信度
                          </button>
                        </div>
                      )}
                    </div>

                    {/* 可信度详情进度条 */}
                    {!selectedCard.isRevoked && selectedCard.credibilityScore != null && (
                      <div style={{ marginTop: 12, paddingTop: 11, borderTop: '1px solid var(--border)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 5 }}>
                          <span style={{ color: 'var(--text-muted)' }}>可信度原文：{selectedCard.credibilityRaw}</span>
                          <span className="mono num" style={{ fontWeight: 700, color: credColor(selectedCard.credibilityScore) }}>
                            {Math.round(selectedCard.credibilityScore * 100)}%
                          </span>
                        </div>
                        <div className="cred-bar-track">
                          <div
                            className="cred-bar-fill"
                            style={{
                              width: `${Math.round(selectedCard.credibilityScore * 100)}%`,
                              background:
                                selectedCard.credibilityScore >= 0.8
                                  ? 'var(--emerald)'
                                  : selectedCard.credibilityScore >= 0.6
                                  ? 'var(--navy)'
                                  : selectedCard.credibilityScore >= 0.3
                                  ? 'var(--amber)'
                                  : 'var(--crimson)',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* 双栏正文 + 右侧关联/实证/同体系速览（宽屏充分利用，窄屏自动折叠为单列） */}
                <div className="detail-two-col">
                  <div className="detail-main-col">
                    {/* 逻辑机理与风控边界 + 关联专题手册 */}
                {(selectedCard.v2Meta?.hlgRationale || (selectedCard.v2Meta?.playbookRefs || []).length > 0) && (
                  <section className="cockpit-sheet" style={{ marginBottom: 12 }}>
                    <div className="cockpit-sheet-head">
                      <div className="cockpit-sheet-title-group">
                        <span className="cockpit-dot cockpit-dot-violet" />
                        <strong style={{ fontSize: 13, color: 'var(--text)' }}>
                          {t('逻辑机理与风控边界', 'Logic Mechanism & Risk Boundary')}
                        </strong>
                      </div>
                      {selectedCard.v2Meta?.researchOnly && (
                        <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-amber" />
                          {t('前置条件待补 · 仅供研究参考', 'Preconditions pending · Research only')}
                        </span>
                      )}
                    </div>
                    <div className="panel-pad">
                      {selectedCard.v2Meta?.hlgRationale && (
                        <div className="cockpit-grid-3" style={{ gap: 12, fontSize: 12 }}>
                          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 700 }}>{t('传导机制', 'Mechanism')}</div>
                            <div style={{ marginTop: 3, color: 'var(--text-secondary)', lineHeight: 1.55 }}>{selectedCard.v2Meta.hlgRationale.mechanism || '—'}</div>
                          </div>
                          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 700 }}>{t('前置条件', 'Preconditions')}</div>
                            <div style={{ marginTop: 3, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                              {selectedCard.v2Meta.hlgRationale.preconditions.length > 0
                                ? selectedCard.v2Meta.hlgRationale.preconditions.join('；')
                                : t('未声明', 'None declared')}
                            </div>
                          </div>
                          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
                            <div style={{ fontSize: 11, color: 'var(--crimson)', fontWeight: 700 }}>{t('失效触发', 'Invalidation')}</div>
                            <div style={{ marginTop: 3, color: 'var(--text)', lineHeight: 1.55 }}>{selectedCard.v2Meta.hlgRationale.invalidationTrigger || '—'}</div>
                          </div>
                        </div>
                      )}
                      {(selectedCard.v2Meta?.playbookRefs || []).length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10, paddingTop: 9, borderTop: '1px solid var(--border)' }}>
                          {selectedCard.v2Meta!.playbookRefs!.map((ref) => {
                            const normRef = ref.trim();
                            const exact = playbooksList.find(
                              (p) => p.file === normRef || p.file === `${normRef}.md` || p.file.replace(/\.md$/i, '') === normRef
                            );
                            const fuzzyMatches = exact
                              ? [exact]
                              : playbooksList.filter((p) => p.file.startsWith(`${normRef}_`) || p.file.startsWith(`${normRef}-`));
                            const matched = fuzzyMatches.length === 1 ? fuzzyMatches[0] : null;
                            return (
                              <button
                                key={ref}
                                type="button"
                                className="btn btn-sm"
                                style={{ color: matched ? 'var(--teal)' : 'var(--text-muted)' }}
                                disabled={!matched}
                                onClick={() => matched && openPlaybookReader(matched.file)}
                                title={
                                  matched
                                    ? matched.title
                                    : fuzzyMatches.length > 1
                                    ? t('引用匹配多个 Playbook 存在歧义，请使用精确文件名', 'Ambiguous Playbook ref; exact filename required')
                                    : t('当前工作空间未找到精确匹配的 Playbook 文件', 'Exact Playbook file not found in workspace')
                                }
                              >
                                <BookOpen size={11} /> {ref}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </section>
                )}

                {/* 核心字段区 */}
                <div className="field-block field-block-thesis">
                  <div className="field-block-label" style={{ color: 'var(--navy)' }}>核心论断</div>
                  <div style={{ fontSize: 14.5, lineHeight: 1.75, color: 'var(--text)' }}>
                    <CardLinkText text={selectedCard.coreThesis} onOpenEntity={onOpenEntity} />
                  </div>
                </div>

                {selectedCard.logicChain && (
                  <div className="field-block">
                    <div className="field-block-label">逻辑链条</div>
                    <div style={{ color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                      <CardLinkText text={selectedCard.logicChain} onOpenEntity={onOpenEntity} />
                    </div>
                  </div>
                )}

                <div className="grid-2">
                  <div className="field-block" style={{ marginBottom: 12 }}>
                    <div className="field-block-label">适用条件</div>
                    <div style={{ color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                      <CardLinkText text={selectedCard.applicableConditions} onOpenEntity={onOpenEntity} />
                    </div>
                  </div>

                  <div className="field-block field-block-danger" style={{ marginBottom: 12 }}>
                    <div className="field-block-label" style={{ color: 'var(--crimson)' }}>
                      <AlertTriangle size={13} /> 失效信号（可证伪判据）
                    </div>
                    <div style={{ color: 'var(--text)', lineHeight: 1.7 }}>
                      <CardLinkText text={selectedCard.invalidationSignals} onOpenEntity={onOpenEntity} />
                    </div>
                  </div>
                </div>

                <div className="field-block">
                  <div className="field-block-label">历史案例</div>
                  <div style={{ color: 'var(--text-secondary)', lineHeight: 1.7 }}>
                    <CardLinkText text={selectedCard.historicalCases} onOpenEntity={onOpenEntity} />
                  </div>
                </div>

                <div className="field-block" style={{ marginBottom: 14 }}>
                  <div className="field-block-label">来源与溯源</div>
                  <div style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
                    <CardLinkText text={selectedCard.source} onOpenEntity={onOpenEntity} />
                  </div>
                </div>

                {/* Wave 2 Module E：定时观察锚与影响本卡的待审提案 */}
                {!selectedCard.isRevoked && (() => {
                  const cardAnchors = anchorsByCard[selectedCard.id] || [];
                  const cardProposals = pendingProposalsByCard[selectedCard.id] || [];
                  const defaultDue = (() => {
                    const d = new Date();
                    d.setDate(d.getDate() + 30);
                    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
                  })();
                  return (
                    <section className="cockpit-sheet" style={{ marginBottom: 0 }}>
                      <div className="cockpit-sheet-head">
                        <div className="cockpit-sheet-title-group">
                          <Calendar size={14} color="var(--teal)" />
                          <strong style={{ fontSize: 13 }}>
                            {t('定时观察锚与待审核验提案', 'Dated Observation Anchors & Pending Proposals')}
                          </strong>
                          <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            ({cardAnchors.length} 锚 · {cardProposals.length} 待审)
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => {
                            setAnchorForm({
                              id: '',
                              title: '',
                              due_date: defaultDue,
                              check_type: 'mixed',
                              tickers: '',
                              pass_criteria: '',
                              fail_criteria: '',
                              note: '',
                            });
                            setShowAnchorModal(true);
                          }}
                        >
                          <Plus size={12} /> 设立观察锚
                        </button>
                      </div>
                      <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {cardProposals.length > 0 && (
                          <div
                            style={{
                              padding: '8px 10px',
                              borderRadius: 6,
                              background: 'var(--amber-soft)',
                              border: '1px solid color-mix(in srgb, var(--amber) 35%, transparent)',
                              fontSize: 12,
                            }}
                          >
                            <div style={{ fontWeight: 700, color: 'var(--amber)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
                              <ShieldCheck size={13} />
                              有 {cardProposals.length} 份待拍板 AI 提案涉及本卡（请至「台账 → 观察锚核验」审阅 Diff 确认）
                            </div>
                            {cardProposals.map((p) => (
                              <div key={p.id} style={{ color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                                • <strong>{p.anchorTitle}</strong>（判定：{p.verdict}，{p.opCount} 项候选操作）— {p.evidenceSummary.slice(0, 90)}
                              </div>
                            ))}
                          </div>
                        )}

                        {anchorFetchError ? (
                          <div role="alert" style={{ color: 'var(--crimson)' }}>观察锚与待审提案加载失败（{anchorFetchError}）</div>
                        ) : cardAnchors.length === 0 ? (
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                            本卡尚未设立定时观察锚。可点击右上角「设立观察锚」，为失效信号或实证验证绑定到期日期、标的与成立/证伪口径（经 Diff 确认门写入卡片头部元数据）。
                          </div>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {cardAnchors.map((anc) => (
                              <div
                                key={anc.anchorId}
                                style={{
                                  padding: '8px 11px',
                                  borderRadius: 7,
                                  border: '1px solid var(--border)',
                                  background: 'var(--bg-elev)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 4,
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                    <span className="mono" style={{ fontSize: 11, color: 'var(--teal)', fontWeight: 700 }}>
                                      {anc.id}
                                    </span>
                                    <strong style={{ fontSize: 12.8 }}>{anc.title}</strong>
                                    <span
                                      className={`cockpit-status mono ${
                                        anc.urgency === 'due'
                                          ? 'cockpit-status-crimson'
                                          : anc.urgency === 'soon'
                                          ? 'cockpit-status-amber'
                                          : 'cockpit-status-navy'
                                      }`}
                                      style={{ fontSize: 11 }}
                                    >
                                      {anc.dueDate || '未定日'} · {anc.checkType}
                                    </span>
                                  </div>
                                  {anc.sourceSubtype === 'explicit_anchor' && (
                                    <div style={{ display: 'flex', gap: 5 }}>
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        style={{ padding: '2px 7px', fontSize: 11 }}
                                        onClick={() => {
                                          setAnchorForm({
                                            id: anc.id,
                                            title: anc.title,
                                            due_date: anc.dueDate || defaultDue,
                                            check_type: anc.checkType,
                                            tickers: anc.tickers.join(', '),
                                            pass_criteria: anc.passCriteria,
                                            fail_criteria: anc.failCriteria,
                                            note: anc.note,
                                          });
                                          setShowAnchorModal(true);
                                        }}
                                      >
                                        <Edit3 size={11} /> 编辑
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        style={{ padding: '2px 7px', fontSize: 11, color: 'var(--crimson)' }}
                                        onClick={() =>
                                          onRequestMutation('methodology.upsertObservationAnchor', {
                                            cardId: selectedCard.id,
                                            removeAnchorId: anc.id,
                                          })
                                        }
                                      >
                                        <Trash2 size={11} /> 移除
                                      </button>
                                    </div>
                                  )}
                                </div>
                                <div style={{ fontSize: 11.8, color: 'var(--text-secondary)', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                                  {anc.passCriteria && <span><strong style={{ color: 'var(--emerald)' }}>成立：</strong>{anc.passCriteria}</span>}
                                  {anc.failCriteria && <span><strong style={{ color: 'var(--crimson)' }}>证伪：</strong>{anc.failCriteria}</span>}
                                  {anc.tickers.length > 0 && <span className="mono">标的：{anc.tickers.join(', ')}</span>}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })()}
                  </div>{/* end detail-main-col */}

                  <div className="detail-side-col">
                {/* 跨库关联网络：神经网版 vs 经典版自由切换 */}
                {viewStyle === 'neural' ? (
                  <CitationNeuralPanel
                    centerKind="methodology"
                    centerId={selectedCard.id}
                    centerTitle={selectedCard.title}
                    references={selectedCard.references}
                    backlinks={cardBacklinks}
                    workspace={workspace}
                    onOpenEntity={onOpenEntity}
                  />
                ) : (
                  <div className="panel panel-pad" style={{ marginBottom: 14 }}>
                    <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 7 }}>
                      <Link2 size={15} color="var(--teal)" />
                      跨三库关联网络（显式引用 & 反向引用 {cardBacklinks.length}）
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: cardBacklinks.length > 0 ? 10 : 0 }}>
                      {selectedCard.references.methodIds.map((id) => (
                        <button key={`m-${id}`} type="button" className="ref-chip ref-chip-method" onClick={() => onOpenEntity({ kind: 'methodology', id })}>
                          引用卡片 {id}
                        </button>
                      ))}
                      {selectedCard.references.cognitionIds.map((id) => (
                        <button key={`c-${id}`} type="button" className="ref-chip ref-chip-cognition" onClick={() => onOpenEntity({ kind: 'cognition', id })}>
                          引用认知 {id}
                        </button>
                      ))}
                      {selectedCard.references.conflictIds.map((id) => (
                        <button key={`cf-${id}`} type="button" className="ref-chip ref-chip-conflict" onClick={() => onOpenEntity({ kind: 'conflict', id })}>
                          关联冲突 {id}
                        </button>
                      ))}
                      {selectedCard.references.methodIds.length + selectedCard.references.cognitionIds.length + selectedCard.references.conflictIds.length === 0 && (
                        <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>本卡暂无显式外链引用</span>
                      )}
                    </div>
                    {cardBacklinks.length > 0 && (
                      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 9 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6 }}>被以下条目引用：</div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {cardBacklinks.slice(0, 24).map((bl, idx) => (
                            <button
                              key={idx}
                              type="button"
                              className="btn btn-sm"
                              style={{ fontSize: 11.5, padding: '3px 8px' }}
                              onClick={() => onOpenEntity({ kind: bl.type, id: bl.id })}
                            >
                              {bl.label.slice(0, 34)}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 版本增订记录 */}
                {selectedCard.amendments.length > 0 && (
                  <div className="panel panel-pad" style={{ marginBottom: 14 }}>
                    <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 7 }}>
                      <Sparkles size={15} color="var(--violet)" />
                      历史版本增订（{selectedCard.amendments.length} 条 · 不覆盖原字段）
                    </div>
                    <div className="timeline-list">
                      {selectedCard.amendments.map((am, i) => (
                        <div key={i} className="timeline-item">
                          <div style={{ fontWeight: 700, fontSize: 12.5, color: 'var(--violet)', marginBottom: 3 }}>
                            {am.label}
                          </div>
                          <div style={{ color: 'var(--text-secondary)', lineHeight: 1.65 }}>
                            <CardLinkText text={am.content} onOpenEntity={onOpenEntity} />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* 实盘复盘验证记录轨迹 */}
                {selectedCard.reviewLogs.length > 0 && (
                  <div className="panel panel-pad" style={{ marginBottom: 14 }}>
                    <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 7 }}>
                      <History size={15} color="var(--amber)" />
                      实盘复盘验证轨迹（共 {selectedCard.reviewLogs.length} 条，按最新倒序）
                    </div>
                    <div className="timeline-list">
                      {[...selectedCard.reviewLogs].reverse().map((rl, i) => (
                        <div key={i} className="timeline-item">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                            <span className="cockpit-status cockpit-status-amber mono" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-amber" />
                              {rl.label}
                            </span>
                            {rl.date && (
                              <button
                                type="button"
                                className="cockpit-link-btn"
                                style={{ fontSize: 11 }}
                                onClick={() => onOpenEntity({ kind: 'daily', id: `daily-${rl.date}` })}
                              >
                                查看当日台账 →
                              </button>
                            )}
                          </div>
                          <div style={{ color: 'var(--text-secondary)', lineHeight: 1.65 }}>
                            <CardLinkText text={rl.content} onOpenEntity={onOpenEntity} />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* KB v2 可折叠逐日复盘实证时间轴（按需懒加载 events/review-log.jsonl + 有向关系边） */}
                {(selectedCard.v2Meta?.kbId || workspace.kbMode === 'v2') && (() => {
                  const kbId = selectedCard.v2Meta?.kbId || `M:${selectedCard.id}`;
                  const tlData = timelineCache[kbId];
                  const tlEvents = tlData?.events || tlData?.reviewEvents || [];
                  const tlOutEdges = tlData?.edges?.out || tlData?.outEdges || [];
                  const tlInEdges = tlData?.edges?.in || tlData?.inEdges || [];
                  const tlLoading = timelineLoadingId === kbId;
                  const tlError = timelineErrors[kbId];
                  const eventCountBadge =
                    tlData ? tlEvents.length : selectedCard.v2Meta?.reviewEventCount ?? selectedCard.reviewLogs.length;

                  const verdictMeta = (v: string) => {
                    if (v === 'confirmed') return { dot: 'cockpit-dot-emerald', status: 'cockpit-status-emerald', label: t('验证为真', 'Confirmed') };
                    if (v === 'falsified') return { dot: 'cockpit-dot-crimson', status: 'cockpit-status-crimson', label: t('证伪', 'Falsified') };
                    if (v === 'regime_na') return { dot: 'cockpit-dot-muted', status: 'cockpit-status-muted', label: t('市场态不适用', 'Regime N/A') };
                    if (v === 'data_gap') return { dot: 'cockpit-dot-amber', status: 'cockpit-status-amber', label: t('数据缺口', 'Data Gap') };
                    return { dot: 'cockpit-dot-navy', status: 'cockpit-status-navy', label: t('维持边界', 'Hold') };
                  };

                  return (
                    <div className="panel" style={{ marginBottom: 14 }}>
                      <div
                        className="panel-header"
                        style={{ cursor: 'pointer', userSelect: 'none', flexWrap: 'wrap' }}
                        onClick={() => {
                          const next = !timelineExpanded;
                          setTimelineExpanded(next);
                          if (next) fetchCardTimeline(kbId, false);
                        }}
                      >
                        <div className="panel-title" style={{ fontSize: 13.5 }}>
                          {timelineExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                          <History size={15} color="var(--teal)" />
                          {t('逐日复盘实证记录', 'Empirical Review Timeline')}
                          <span className="mono num" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                            ({eventCountBadge} {t('条', 'events')})
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }} onClick={(e) => e.stopPropagation()}>
                          {timelineExpanded && (
                            <button
                              type="button"
                              className="cockpit-link-btn"
                              disabled={tlLoading}
                              onClick={() => fetchCardTimeline(kbId, true)}
                            >
                              <RefreshCw size={12} className={tlLoading ? 'spin' : ''} /> {t('刷新', 'Refresh')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              const next = !timelineExpanded;
                              setTimelineExpanded(next);
                              if (next) fetchCardTimeline(kbId, false);
                            }}
                          >
                            {timelineExpanded ? t('收起', 'Collapse') : t('展开加载', 'Expand & Load')}
                          </button>
                        </div>
                      </div>

                      {timelineExpanded && (
                        <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          {tlLoading && !tlData ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, color: 'var(--text-muted)', padding: '10px 4px' }}>
                              <Loader2 size={14} className="spin" /> {t(`正在加载 ${kbId} 实证流水...`, `Loading timeline for ${kbId}...`)}
                            </div>
                          ) : tlError ? (
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, color: 'var(--crimson)', fontSize: 12.5 }}>
                              <span>{tlError}</span>
                              <button type="button" className="btn btn-sm" onClick={() => fetchCardTimeline(kbId, true)}>
                                {t('重试', 'Retry')}
                              </button>
                            </div>
                          ) : tlEvents.length === 0 ? (
                            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', padding: '6px 2px' }}>
                              {t('该卡片暂无结构化复盘实证事件。', 'No structured review events recorded for this card yet.')}
                            </div>
                          ) : (
                            <div className="timeline-list">
                              {[...tlEvents]
                                .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
                                .map((ev, idx) => {
                                  const vb = verdictMeta(ev.verdict);
                                  const chainId = ev.evidence_chain_id || ev.evidenceChainId;
                                  const delta = ev.legacy_delta ?? ev.legacyDelta ?? 0;
                                  const scoreAfter = ev.legacy_score_after ?? ev.legacyScoreAfter;
                                  return (
                                    <div key={ev.event_id || ev.eventId || `${ev.date}-${idx}`} className="timeline-item">
                                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
                                        <div className="cockpit-meta-strip" style={{ gap: '4px 9px' }}>
                                          <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{ev.date || '-'}</span>
                                          <span className={`cockpit-status ${vb.status}`} style={{ fontSize: 11.5 }}>
                                            <span className={`cockpit-dot ${vb.dot}`} />
                                            {vb.label}
                                          </span>
                                          {chainId && (
                                            <span className="mono" style={{ fontSize: 11, color: 'var(--teal)' }}>
                                              {chainId}
                                            </span>
                                          )}
                                          {ev.regime && (
                                            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                              {formatRegime(ev.regime)}
                                            </span>
                                          )}
                                          {delta !== 0 && (
                                            <span
                                              className="mono num"
                                              style={{
                                                fontSize: 11.5,
                                                fontWeight: 700,
                                                color: delta > 0 ? 'var(--emerald)' : 'var(--crimson)',
                                              }}
                                            >
                                              {delta > 0 ? `+${delta}` : delta}
                                              {scoreAfter !== null && scoreAfter !== undefined ? ` → ${scoreAfter}` : ''}
                                            </span>
                                          )}
                                        </div>
                                        {ev.date && (
                                          <button
                                            type="button"
                                            className="cockpit-link-btn"
                                            style={{ fontSize: 11 }}
                                            onClick={() => onOpenEntity({ kind: 'daily', id: `daily-${ev.date}` })}
                                          >
                                            {t('查看当日台账 →', 'Open Daily Ledger →')}
                                          </button>
                                        )}
                                      </div>
                                      <div style={{ color: 'var(--text-secondary)', lineHeight: 1.65, fontSize: 13 }}>
                                        <CardLinkText text={ev.note || ''} onOpenEntity={onOpenEntity} />
                                      </div>
                                    </div>
                                  );
                                })}
                            </div>
                          )}

                          {(tlOutEdges.length > 0 || tlInEdges.length > 0) && (
                            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 9 }}>
                              <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
                                {t(`关联规则与引用边（出链 ${tlOutEdges.length} · 入链 ${tlInEdges.length}）`, `Linked Edges (${tlOutEdges.length} out · ${tlInEdges.length} in)`)}
                              </div>
                              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                {tlOutEdges.map((e, i) => {
                                  const targetId = e.target || e.target_id || '';
                                  const edgeType = e.type || e.edge_type || 'rel';
                                  const ref = parseKbIdToEntityRef(targetId);
                                  return (
                                    <button
                                      key={`out-${targetId}-${edgeType}-${i}`}
                                      type="button"
                                      className={`ref-chip ${
                                        ref?.kind === 'conflict'
                                          ? 'ref-chip-conflict'
                                          : ref?.kind === 'cognition'
                                          ? 'ref-chip-cognition'
                                          : 'ref-chip-method'
                                      }`}
                                      disabled={!ref}
                                      onClick={() => ref && onOpenEntity(ref)}
                                      title={e.note || targetId}
                                    >
                                      {edgeType} → {targetId}
                                    </button>
                                  );
                                })}
                                {tlInEdges.map((e, i) => {
                                  const sourceId = e.source || e.source_id || '';
                                  const edgeType = e.type || e.edge_type || 'rel';
                                  const ref = parseKbIdToEntityRef(sourceId);
                                  return (
                                    <button
                                      key={`in-${sourceId}-${edgeType}-${i}`}
                                      type="button"
                                      className="btn btn-sm"
                                      style={{ fontSize: 11, padding: '2px 7px' }}
                                      disabled={!ref}
                                      onClick={() => ref && onOpenEntity(ref)}
                                      title={e.note || sourceId}
                                    >
                                      {sourceId} ({edgeType}) →
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* 同章节 / 同体系卡片速览（宽屏右侧补充上下文，点击直达） */}
                {siblingCards.length > 0 && (
                  <section className="cockpit-sheet">
                    <div className="cockpit-sheet-head">
                      <span className="cockpit-sheet-title" style={{ fontSize: 13 }}>
                        <BookOpen size={14} color="var(--navy)" />
                        同体系 / 同章节速览
                      </span>
                      <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{siblingCards.length} 张</span>
                    </div>
                    <div>
                      {siblingCards.map((sc) => (
                        <button
                          key={sc.id}
                          type="button"
                          className="cockpit-feed-row"
                          onClick={() => setSelectedCardId(sc.id)}
                        >
                          <div className="cockpit-feed-row-top">
                            <span className="cockpit-feed-id" style={{ color: 'var(--navy)' }}>卡片 {sc.id}</span>
                            <span
                              className="cockpit-status mono num"
                              style={{ fontSize: 11, color: credColor(sc.credibilityScore) }}
                            >
                              <span className={`cockpit-dot ${credDotClass(sc.credibilityScore)}`} />
                              {sc.credibilityScore ?? '-'}
                            </span>
                          </div>
                          <div className="cockpit-feed-title">{sc.title}</div>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
                  </div>{/* end detail-side-col */}
                </div>{/* end detail-two-col */}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 子视图 1B：HLG 风格全宽神经元图谱与引用溯源工作台 */}
      {subView === 'graph' && (
        <NeuralTaxonomyGraph
          mode="workbench"
          workspace={workspace}
          cards={methodology.cards}
          filters={{
            subsystem: subsystemFilter,
            domain: domainFilter,
            regime: regimeFilter,
            horizon: horizonFilter,
          }}
          onChangeFilters={(patch) => {
            if (patch.subsystem !== undefined) setSubsystemFilter(patch.subsystem);
            if (patch.domain !== undefined) setDomainFilter(patch.domain);
            if (patch.regime !== undefined) setRegimeFilter(patch.regime);
            if (patch.horizon !== undefined) setHorizonFilter(patch.horizon);
          }}
          onResetFilters={() => {
            setSubsystemFilter('ALL');
            setDomainFilter('ALL');
            setRegimeFilter('ALL');
            setHorizonFilter('ALL');
          }}
          onSelectCard={(cardId) => {
            setSelectedCardId(cardId);
            setSubView('cards');
          }}
          onOpenEntity={onOpenEntity}
          domainLabels={DOMAIN_LABELS}
          regimeLabels={REGIME_LABELS}
          horizonLabels={HORIZON_LABELS}
          subsystemLabels={SUBSYSTEM_LABELS}
        />
      )}

      {/* 子视图 2：冲突矩阵 */}
      {subView === 'conflicts' && (
        <div className="split-workbench">
          <div className="list-pane">
            <div className="list-pane-header">
              <div style={{ fontWeight: 700, fontSize: 13 }}>第十一编 · 方法论冲突矩阵（{methodology.conflicts.length} 项）</div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                两篇文献正面矛盾时不强行二选一，必须给出「何时用 A、何时用 B」的判别变量
              </div>
            </div>
            <div className="list-pane-scroll">
              {[...methodology.conflicts].reverse().map((cf) => (
                <button
                  key={cf.id}
                  type="button"
                  className={`list-card ${selectedConflict?.id === cf.id ? 'selected' : ''}`}
                  onClick={() => setSelectedConflictId(cf.id)}
                >
                  <div className="list-card-top">
                    <span className="cockpit-status cockpit-status-crimson mono" style={{ fontSize: 11.5 }}>
                      <span className="cockpit-dot cockpit-dot-crimson" />冲突 {cf.id}
                    </span>
                    {cf.versionTag && <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>{cf.versionTag}</span>}
                  </div>
                  <div className="list-card-title">{cf.title}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="detail-pane">
            {selectedConflict && (
              <div className="detail-canvas">
                <div className="panel panel-pad" style={{ marginBottom: 14 }}>
                  <div className="cockpit-meta-strip" style={{ marginBottom: 8 }}>
                    <span className="cockpit-status cockpit-status-crimson mono">
                      <span className="cockpit-dot cockpit-dot-crimson" />冲突 {selectedConflict.id}
                    </span>
                    {selectedConflict.versionTag && (
                      <>
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span className="mono" style={{ fontSize: 11.5 }}>{selectedConflict.versionTag}</span>
                      </>
                    )}
                  </div>
                  <h2 className="cockpit-title" style={{ margin: 0, fontSize: 18.5 }}>{selectedConflict.title}</h2>
                </div>

                <div className="detail-two-col">
                  <div className="detail-main-col">
                    <div className="field-block">
                      <div className="field-block-label">对抗双方（观点 A vs 观点 B）</div>
                      <div style={{ lineHeight: 1.75 }}>
                        <CardLinkText text={selectedConflict.sides} onOpenEntity={onOpenEntity} />
                      </div>
                    </div>

                    <div className="field-block field-block-danger" style={{ marginBottom: 0 }}>
                      <div className="field-block-label" style={{ color: 'var(--crimson)' }}>核心冲突点</div>
                      <div style={{ lineHeight: 1.75 }}>
                        <CardLinkText text={selectedConflict.conflictPoint} onOpenEntity={onOpenEntity} />
                      </div>
                    </div>
                  </div>

                  <div className="detail-side-col">
                    <div className="field-block field-block-mapping" style={{ marginBottom: 0 }}>
                      <div className="field-block-label" style={{ color: 'var(--teal)' }}>折中思路与硬判别变量</div>
                      <div style={{ lineHeight: 1.75, color: 'var(--text)' }}>
                        <CardLinkText text={selectedConflict.resolution} onOpenEntity={onOpenEntity} />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 子视图 3：入库清单日志 */}
      {subView === 'logs' && (
        <div className="scroll-page">
          <div className="logs-grid">
            {[...methodology.ingestionLogs].reverse().map((log, idx) => (
              <div key={idx} className="panel panel-pad">
                <h3 style={{ margin: '0 0 10px', fontSize: 15.5, color: 'var(--navy)' }}>{log.title}</h3>
                <MarkdownBlock content={log.content} onOpenEntity={onOpenEntity} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 弹窗 1：新建方法论卡片 */}
      {showCreateCard && (
        <div className="modal-backdrop" onClick={() => setShowCreateCard(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                新建方法论卡片 · 自动分配编号 <span className="mono" style={{ color: 'var(--navy)' }}>卡片 {methodology.stats.nextCardId}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCreateCard(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">体系名 <span className="field-req">*</span></label>
                  <input className="input" placeholder="例：产业研究 / 短线体系 / 估值体系" value={newCardForm.system} onChange={(e) => setNewCardForm({ ...newCardForm, system: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">主题名 <span className="field-req">*</span></label>
                  <input className="input" placeholder="例：半导体设备与材料周期解耦模型" value={newCardForm.topic} onChange={(e) => setNewCardForm({ ...newCardForm, topic: e.target.value })} />
                </div>
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">入库批次标注</label>
                  <input className="input" value={newCardForm.batchNote} onChange={(e) => setNewCardForm({ ...newCardForm, batchNote: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">可选：新建章节标题（留空则接在当前末尾编）</label>
                  <input className="input" placeholder="例：第十八编 XXX 专题" value={newCardForm.newSectionTitle} onChange={(e) => setNewCardForm({ ...newCardForm, newSectionTitle: e.target.value })} />
                </div>
              </div>
              <div className="field-group">
                <label className="field-label">核心论断（一句话可操作、可证伪）<span className="field-req">*</span></label>
                <textarea className="textarea" value={newCardForm.coreThesis} onChange={(e) => setNewCardForm({ ...newCardForm, coreThesis: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">逻辑链条（A → B → C 因果传导）</label>
                <textarea className="textarea" style={{ minHeight: 62 }} value={newCardForm.logicChain} onChange={(e) => setNewCardForm({ ...newCardForm, logicChain: e.target.value })} />
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">适用条件</label>
                  <textarea className="textarea" value={newCardForm.applicableConditions} onChange={(e) => setNewCardForm({ ...newCardForm, applicableConditions: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label" style={{ color: 'var(--crimson)' }}>失效信号（契约铁律必填）<span className="field-req">*</span></label>
                  <textarea className="textarea" placeholder="出现什么事实即证伪本论断？写不出不得入库" value={newCardForm.invalidationSignals} onChange={(e) => setNewCardForm({ ...newCardForm, invalidationSignals: e.target.value })} />
                </div>
              </div>
              <div className="field-group">
                <label className="field-label">历史案例（日期 + 个股 + 数据）</label>
                <textarea className="textarea" style={{ minHeight: 62 }} value={newCardForm.historicalCases} onChange={(e) => setNewCardForm({ ...newCardForm, historicalCases: e.target.value })} />
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">初始可信度 [0, 1]（留空表示未评）</label>
                  <input className="input" type="number" step="0.05" min="0" max="1" value={newCardForm.credibility} onChange={(e) => setNewCardForm({ ...newCardForm, credibility: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">来源（文献名+页码 / 复盘日期）<span className="field-req">*</span></label>
                  <input className="input" value={newCardForm.source} onChange={(e) => setNewCardForm({ ...newCardForm, source: e.target.value })} />
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowCreateCard(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation('methodology.createCard', newCardForm, () => {
                    setShowCreateCard(false);
                    setNewCardForm(methodDraft());
                    setSelectedCardId(methodology.stats.nextCardId);
                  })
                }
              >
                预览变更 Diff（进入确认门）
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 2：追加增订 */}
      {showAmendModal && selectedCard && (
        <div className="modal-backdrop" onClick={() => setShowAmendModal(false)}>
          <div className="modal-box" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15 }}>追加增订 → 卡片 {selectedCard.id}（不覆盖原字段）</div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAmendModal(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">批次/来源标注</label>
                <input className="input" value={amendForm.batchNote} onChange={(e) => setAmendForm({ ...amendForm, batchNote: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">增订正文 <span className="field-req">*</span></label>
                <textarea className="textarea" style={{ minHeight: 130 }} placeholder="补充新的适用边界、反例、跨源互证或观察变量..." value={amendForm.content} onChange={(e) => setAmendForm({ ...amendForm, content: e.target.value })} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowAmendModal(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation('methodology.appendAmendment', { cardId: selectedCard.id, ...amendForm }, () => setShowAmendModal(false))
                }
              >
                预览变更 Diff
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 3：可信度复盘调整 */}
      {showCredModal && selectedCard && (
        <div className="modal-backdrop" onClick={() => setShowCredModal(false)}>
          <div className="modal-box" style={{ maxWidth: 640 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                复盘可信度调整 → 卡片 {selectedCard.id}（当前 {selectedCard.credibilityScore ?? '-'}）
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCredModal(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              {(selectedCard.isArchived || selectedCard.isHighPaused) && (
                <div
                  style={{
                    padding: '9px 0',
                    marginBottom: 13,
                    borderTop: '1px solid var(--amber)',
                    borderBottom: '1px solid var(--border)',
                    fontSize: 12.5,
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                  }}
                >
                  <span className="cockpit-dot cockpit-dot-amber" style={{ marginTop: 6 }} />
                  <span>
                    <strong style={{ color: 'var(--amber)' }}>防通胀纪律提示：</strong>该卡片当前处于「{selectedCard.isArchived ? '封存' : '高位暂停'}」状态，按项目铁律除非出现全新独立形态，建议选择「维持现值（+0）仅追加复盘记录」。
                  </span>
                </div>
              )}

              <div className="field-group">
                <label className="field-label">本次复盘验证裁定</label>
                <div className="cockpit-action-group" style={{ width: 'fit-content', maxWidth: '100%', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    disabled={selectedCard.credibilityScore == null}
                    style={credForm.delta === 0.1 ? { background: 'var(--emerald-soft)', color: 'var(--emerald)' } : undefined}
                    onClick={() => setCredForm({ ...credForm, delta: 0.1 })}
                  >
                    <span className="cockpit-dot cockpit-dot-emerald" /> 验证为真 (+0.10)
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    disabled={selectedCard.credibilityScore == null}
                    style={credForm.delta === 0.05 ? { background: 'var(--emerald-soft)', color: 'var(--emerald)' } : undefined}
                    onClick={() => setCredForm({ ...credForm, delta: 0.05 })}
                  >
                    <span className="cockpit-dot cockpit-dot-emerald" /> 轻度验证 (+0.05)
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={credForm.delta === 0 ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                    onClick={() => setCredForm({ ...credForm, delta: 0 })}
                  >
                    <span className="cockpit-dot cockpit-dot-navy" /> 维持现值 (+0，仅记复盘)
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    disabled={selectedCard.credibilityScore == null}
                    style={credForm.delta === -0.05 ? { background: 'var(--amber-soft)', color: 'var(--amber)' } : undefined}
                    onClick={() => setCredForm({ ...credForm, delta: -0.05 })}
                  >
                    <span className="cockpit-dot cockpit-dot-amber" /> 轻度削弱 (-0.05)
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    disabled={selectedCard.credibilityScore == null}
                    style={credForm.delta === -0.1 ? { background: 'var(--crimson-soft)', color: 'var(--crimson)' } : undefined}
                    onClick={() => setCredForm({ ...credForm, delta: -0.1 })}
                  >
                    <span className="cockpit-dot cockpit-dot-crimson" /> 证伪 (-0.10)
                  </button>
                </div>
                <div className="field-hint">
                  {selectedCard.credibilityScore == null ? '未评分，仅追加复盘记录。' : <>
                  调整后可信度预览：<strong>{Math.max(0, Math.min(1, Number((selectedCard.credibilityScore + credForm.delta).toFixed(2))))}</strong>
                  {selectedCard.credibilityScore + credForm.delta < 0.3 && '（将自动附加【待淘汰】标记）'}
                  </>}
                </div>
              </div>

              {credForm.delta !== 0 && (
                <div className="field-group">
                  <label className="field-label">可信度行简短括号注记</label>
                  <input className="input" placeholder="例：11-23复盘+0.1：独立出样验证成立" value={credForm.shortNote} onChange={(e) => setCredForm({ ...credForm, shortNote: e.target.value })} />
                </div>
              )}

              <div className="field-group">
                <label className="field-label">复盘记录详细证据与依据 <span className="field-req">*</span></label>
                <textarea className="textarea" style={{ minHeight: 110 }} placeholder="写明日期、盘面/标的事实验证细节、以及是否属于独立证据链..." value={credForm.reason} onChange={(e) => setCredForm({ ...credForm, reason: e.target.value })} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowCredModal(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const clampedDelta = selectedCard.credibilityScore == null ? 0 : credForm.delta <= -0.1 ? -0.1 : credForm.delta >= 0.1 ? 0.1 : credForm.delta;
                  onRequestMutation(
                    'methodology.adjustCredibility',
                    { cardId: selectedCard.id, ...credForm, delta: clampedDelta },
                    () => setShowCredModal(false)
                  );
                }}
              >
                预览变更 Diff
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 3b：设立 / 编辑方法论卡定时观察锚（经 DiffConfirmModal 写入 YAML observation_anchors） */}
      {showAnchorModal && selectedCard && (
        <div className="modal-backdrop" onClick={() => setShowAnchorModal(false)}>
          <div className="modal-box" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 7 }}>
                <Calendar size={16} color="var(--teal)" />
                {anchorForm.id ? `编辑观察锚 (${anchorForm.id})` : '设立定时观察锚'} → 卡片 {selectedCard.id}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAnchorModal(false)}>
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">观察锚标题 <span className="field-req">*</span></label>
                <input
                  className="input"
                  placeholder="例：验证 2026Q4 财报季业绩预期差见光死规则"
                  value={anchorForm.title}
                  onChange={(e) => setAnchorForm({ ...anchorForm, title: e.target.value })}
                />
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">到期核验日期 <span className="field-req">*</span></label>
                  <input
                    type="date"
                    className="input mono"
                    value={anchorForm.due_date}
                    onChange={(e) => setAnchorForm({ ...anchorForm, due_date: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label">自动取数通道 (check_type)</label>
                  <select
                    className="input"
                    value={anchorForm.check_type}
                    onChange={(e) =>
                      setAnchorForm({
                        ...anchorForm,
                        check_type: e.target.value as 'price' | 'financial' | 'market_breadth' | 'macro' | 'mixed',
                      })
                    }
                  >
                    <option value="mixed">mixed（多源综合）</option>
                    <option value="price">price（行情/K线/均线）</option>
                    <option value="financial">financial（财报/营收/毛利）</option>
                    <option value="market_breadth">market_breadth（涨跌停/宽度/情绪）</option>
                    <option value="macro">macro（美股/宏观/大宗）</option>
                  </select>
                </div>
              </div>
              <div className="field-group">
                <label className="field-label">绑定观察标的（可选，逗号分隔，如 002384.SZ, 562500）</label>
                <input
                  className="input mono"
                  placeholder="例：002384.SZ, 688809.SH"
                  value={anchorForm.tickers}
                  onChange={(e) => setAnchorForm({ ...anchorForm, tickers: e.target.value })}
                />
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label" style={{ color: 'var(--emerald)' }}>量化成立口径 (pass_criteria)</label>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 68 }}
                    placeholder="出现什么可验证事实即判定成立？"
                    value={anchorForm.pass_criteria}
                    onChange={(e) => setAnchorForm({ ...anchorForm, pass_criteria: e.target.value })}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" style={{ color: 'var(--crimson)' }}>量化证伪口径 (fail_criteria)</label>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 68 }}
                    placeholder="出现什么反例即触发证伪/修正？"
                    value={anchorForm.fail_criteria}
                    onChange={(e) => setAnchorForm({ ...anchorForm, fail_criteria: e.target.value })}
                  />
                </div>
              </div>
              <div className="field-group">
                <label className="field-label">补充说明 (note)</label>
                <input
                  className="input"
                  placeholder="可选备注或参考数据源"
                  value={anchorForm.note}
                  onChange={(e) => setAnchorForm({ ...anchorForm, note: e.target.value })}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowAnchorModal(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const tickers = anchorForm.tickers
                    .split(/[,，/\s;；]+/)
                    .map((s) => s.trim().toUpperCase())
                    .filter(Boolean);
                  onRequestMutation(
                    'methodology.upsertObservationAnchor',
                    {
                      cardId: selectedCard.id,
                      anchor: {
                        ...(anchorForm.id ? { id: anchorForm.id } : {}),
                        title: anchorForm.title.trim(),
                        due_date: anchorForm.due_date.trim(),
                        check_type: anchorForm.check_type,
                        tickers,
                        pass_criteria: anchorForm.pass_criteria.trim(),
                        fail_criteria: anchorForm.fail_criteria.trim(),
                        note: anchorForm.note.trim(),
                      },
                    },
                    () => {
                      setShowAnchorModal(false);
                      onToast(`观察锚已通过确认门写入卡片 ${selectedCard.id}`);
                    }
                  );
                }}
              >
                预览变更 Diff（进入确认门）
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 4：高级原文编辑 */}
      {showRawEditModal && (rawEditForm.cardId || selectedCard) && (() => {
        const editingCardId = rawEditForm.cardId || selectedCard?.id || '';
        return (
        <div className="modal-backdrop" onClick={() => setShowRawEditModal(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 7 }}>
                <Code2 size={16} /> 定向原文编辑 · 卡片 {editingCardId}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowRawEditModal(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">修订摘要说明</label>
                <input className="input" value={rawEditForm.summary} onChange={(e) => setRawEditForm({ ...rawEditForm, summary: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">{workspace.kbMode === 'v2' ? '完整原件。请只改正文，保留头部、章节标题及历史留档。' : 'Markdown 正文，请保留首行卡号'}</label>
                <textarea className="textarea textarea-mono" style={{ minHeight: 320 }} value={rawEditForm.rawMarkdown} onChange={(e) => setRawEditForm({ ...rawEditForm, rawMarkdown: e.target.value })} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowRawEditModal(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation(
                    'methodology.editCardRaw',
                    { cardId: editingCardId, summary: rawEditForm.summary, rawMarkdown: rawEditForm.rawMarkdown, expectedTargetSha256: rawEditForm.expectedTargetSha256 },
                    () => setShowRawEditModal(false)
                  )
                }
              >
                预览变更 Diff
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* 弹窗 5：新增冲突矩阵条目 */}
      {showCreateConflict && (
        <div className="modal-backdrop" onClick={() => setShowCreateConflict(false)}>
          <div className="modal-box" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                新增冲突矩阵条目 · <span className="mono" style={{ color: 'var(--crimson)' }}>冲突 {methodology.stats.nextConflictId}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCreateConflict(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">冲突标题（观点 A vs 观点 B）<span className="field-req">*</span></label>
                <input className="input" value={conflictForm.title} onChange={(e) => setConflictForm({ ...conflictForm, title: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">双方立场与来源 <span className="field-req">*</span></label>
                <textarea className="textarea" value={conflictForm.sides} onChange={(e) => setConflictForm({ ...conflictForm, sides: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">核心冲突点 <span className="field-req">*</span></label>
                <textarea className="textarea" style={{ minHeight: 68 }} value={conflictForm.conflictPoint} onChange={(e) => setConflictForm({ ...conflictForm, conflictPoint: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">折中思路与硬判别变量（何时用 A、何时用 B）<span className="field-req">*</span></label>
                <textarea className="textarea" style={{ minHeight: 100 }} value={conflictForm.resolution} onChange={(e) => setConflictForm({ ...conflictForm, resolution: e.target.value })} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowCreateConflict(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation('methodology.createConflict', conflictForm, () => {
                    setShowCreateConflict(false);
                    setSelectedConflictId(methodology.stats.nextConflictId);
                  })
                }
              >
                预览变更 Diff
              </button>
            </div>
          </div>
        </div>
      )}
      {/* KB v4.0 专题战术子库只读阅读抽屉 */}
      {playbookDrawerOpen && (
        <div
          className="drawer-backdrop"
          style={{ zIndex: 1350 }}
          onClick={() => setPlaybookDrawerOpen(false)}
        >
          <div
            className="drawer-panel"
            style={{ width: 'min(820px, 92vw)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <BookOpen size={16} color="var(--teal)" />
                <strong style={{ fontSize: 14 }}>{t('专题战术子库 Playbooks v4（只读视图）', 'Playbooks v4 Tactical Manuals (Read-Only)')}</strong>
                <select
                  className="select"
                  style={{ fontSize: 12, padding: '3px 8px', maxWidth: '100%' }}
                  value={activePlaybookFile}
                  onChange={(e) => openPlaybookReader(e.target.value)}
                >
                  {playbooksList.map((p) => (
                    <option key={p.file} value={p.file}>
                      {p.title} ({(p.bytes / 1024).toFixed(0)} KB)
                    </option>
                  ))}
                </select>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPlaybookDrawerOpen(false)}>
                <X size={14} /> {t('关闭', 'Close')}
              </button>
            </div>
            <div style={{ flex: 1, overflowY: 'auto', padding: '16px 20px' }}>
              {loadingPlaybook ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-muted)', padding: 24 }}>
                  <Loader2 size={16} className="spin" /> {t('正在读取战术手册...', 'Loading playbook manual...')}
                </div>
              ) : (
                <MarkdownBlock content={activePlaybookContent} />
              )}
            </div>
          </div>
        </div>
      )}
      {/* 弹窗 6：AI 文献/文档/语音转化入库 */}
      <AiIngestionModal
        open={showAiIngest}
        targetLibrary="methodology"
        initialMode={ingestInitialMode}
        aiConfig={aiConfig}
        recentIngestJob={recentIngestJob}
        onJobStarted={onJobStarted}
        onJobFinished={onJobFinished}
        onClose={() => setShowAiIngest(false)}
        onOpenAiSettings={onOpenAiSettings}
        onFillNewCardForm={(card) => {
          setNewCardForm(methodDraft(card));
          setShowCreateCard(true);
          onToast('已将 AI 解析的候选卡填入「新建方法论卡片」表单，可微调后提交确认门！');
        }}
        onRequestMutation={onRequestMutation}
        onToast={onToast}
      />
    </div>
  );
};
