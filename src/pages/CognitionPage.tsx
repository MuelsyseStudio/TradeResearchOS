import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Edit3,
  Eye,
  FileText,
  GitBranch,
  History,
  Layers,
  Lightbulb,
  Link2,
  Loader2,
  Mic,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import { api } from '../api';
import { quickNoteTime } from '../utils/quickNoteTime';
import { useI18n } from '../i18n';
import type {
  AiSafeConfig,
  BackgroundJobSummary,
  CognitionCard,
  EntityRef,
  KbTopicMemberItem,
  KbTopicView,
  QuickDraftNotePayload,
  WorkspaceCardDetailResponse,
  WorkspaceData,
  WorkspaceHydratableKind,
} from '../types';
import { CardLinkText } from '../components/CardLinkText';
import { MarkdownBlock } from '../components/MarkdownBlock';
import { cognitionDraft, studioDraft } from './cardDrafts';
import { AiIngestionModal } from '../components/AiIngestionModal';
import { CitationNeuralPanel } from '../components/CitationNeuralPanel';
import { CompanyResearchTab } from '../components/CompanyResearchTab';
import { IndustryStudioView } from '../features/industry-studio/IndustryStudioView';
import { ModuleHelp } from '../components/ModuleHelp';
import { useResearchViewStyle } from '../utils/viewStyleStore';

function normalizeKbCardId(raw: string): string {
  const s = String(raw || '').trim();
  const m = s.match(/^[A-Z]+[:\-]?(\d+)$/i);
  return m ? m[1].padStart(3, '0') : s;
}

function parseKbIdToEntityRef(raw: string, fallbackKind: 'cognition' | 'methodology' | 'conflict' = 'cognition'): EntityRef {
  const s = String(raw || '').trim();
  const mM = s.match(/^M[:\-]?(\d+)$/i);
  if (mM) return { kind: 'methodology', id: mM[1].padStart(3, '0') };
  const mC = s.match(/^C[:\-]?(\d+)$/i);
  if (mC) return { kind: 'cognition', id: mC[1].padStart(3, '0') };
  const mCf = s.match(/^CF[:\-]?(\d+)$/i);
  if (mCf) return { kind: 'conflict', id: String(Number(mCf[1])) };
  if (fallbackKind === 'conflict') return { kind: 'conflict', id: String(Number(s) || s) };
  return { kind: fallbackKind, id: s.padStart(3, '0') };
}

function normalizeTopicKey(raw: string): string {
  return String(raw || '').trim().replace(/^T[:\-]/i, 'T:').toLowerCase();
}

function getLocalIsoDate(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface CognitionPageProps {
  workspace: WorkspaceData;
  aiConfig: AiSafeConfig | null;
  recentIngestJob?: BackgroundJobSummary | null;
  onJobStarted?: (job: BackgroundJobSummary) => void;
  onJobFinished?: () => void;
  initialCardId?: string | null;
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

export const CognitionPage: React.FC<CognitionPageProps> = ({
  workspace,
  aiConfig,
  recentIngestJob,
  onJobStarted,
  onJobFinished,
  initialCardId,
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
  const { cognition, backlinks } = workspace;
  const [viewStyle, setViewStyle] = useResearchViewStyle();
  const isKbV2 = workspace.kbMode === 'v2';

  const [subView, setSubView] = useState<'cards' | 'topics' | 'archives' | 'logs'>('cards');
  const [search, setSearch] = useState('');
  const [gradeFilter, setGradeFilter] = useState<'ALL' | 'A' | 'B' | 'C' | 'AMENDED' | 'FLAGGED'>('ALL');
  const [batchFilter, setBatchFilter] = useState('ALL');
  const [selectedCardId, setSelectedCardId] = useState<string>(
    cognition.cards[cognition.cards.length - 1]?.id || '001'
  );

  // KB v2 产业链活视图 (Topics) 状态
  const [topicsList, setTopicsList] = useState<KbTopicView[]>(workspace.topics || []);
  const topicsHydratedKeyRef = useRef<string | null>(null);
  const archiveReqSeqRef = useRef<number>(0);
  const [loadingTopics, setLoadingTopics] = useState(false);
  const [topicStatusFilter, setTopicStatusFilter] = useState<'all' | 'dirty' | 'synced'>('all');
  const [topicSearch, setTopicSearch] = useState('');
  const [expandedTopics, setExpandedTopics] = useState<Record<string, boolean>>({});
  const [synthesizingTopicId, setSynthesizingTopicId] = useState<string | null>(null);
  const [savingTopicId, setSavingTopicId] = useState<string | null>(null);
  const [editingTopicId, setEditingTopicId] = useState<string | null>(null);
  const draftVersions = useRef<Record<string, string>>({});
  const [topicDrafts, setTopicDrafts] = useState<Record<string, string>>({});
  const [topicPreviewMode, setTopicPreviewMode] = useState<Record<string, 'split' | 'edit' | 'preview'>>({});
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioDirty, setStudioDirty] = useState(false);
  const [studioLinkedTopic, setStudioLinkedTopic] = useState<{
    id: string;
    title: string;
    chainPrefix?: string;
    consensusSummary?: string;
  } | null>(null);
  const [studioStockQuery, setStudioStockQuery] = useState<{
    code: string;
    name?: string;
    initialView?: 'single' | 'peers';
    initialPeers?: string[];
  } | null>(null);

  const handleSwitchSubView = (nextView: 'cards' | 'topics' | 'archives' | 'logs') => {
    if (subView === 'topics' && studioOpen && studioDirty && nextView !== 'topics') {
      const ok = window.confirm(
        t(
          '当前产业链工作室有未保存的人工修改，切换标签将放弃未保存草稿，确认离开吗？',
          'Industry Studio has unsaved manual edits. Switching tabs will discard them. Leave anyway?'
        )
      );
      if (!ok) return;
      setStudioDirty(false);
    }
    setSubView(nextView);
  };

  const studioAiProviders = useMemo(() => {
    if (!aiConfig) return [];
    const list: Array<{ id: string; label: string; ready: boolean }> = [
      { id: 'codex_cli', label: 'Codex CLI', ready: Boolean(aiConfig.codex_cli?.installed && aiConfig.codex_cli?.loggedIn) },
      { id: 'agy_cli', label: 'Antigravity CLI', ready: Boolean(aiConfig.agy_cli?.installed && aiConfig.agy_cli?.loggedIn) },
      { id: 'gemini_cli', label: 'Gemini CLI', ready: Boolean(aiConfig.gemini_cli?.installed && aiConfig.gemini_cli?.loggedIn) },
      { id: 'anthropic', label: 'Claude API', ready: Boolean(aiConfig.anthropic?.hasApiKey) },
      { id: 'gemini', label: 'Gemini API', ready: Boolean(aiConfig.gemini?.hasApiKey) },
      { id: 'openai', label: 'OpenAI API', ready: Boolean(aiConfig.openai?.hasApiKey) },
      { id: 'deepseek', label: 'DeepSeek', ready: Boolean(aiConfig.deepseek?.hasApiKey) },
      { id: 'qwen', label: t('Qwen 通义', 'Qwen'), ready: Boolean(aiConfig.qwen?.hasApiKey) },
      { id: 'moonshot', label: 'Moonshot', ready: Boolean(aiConfig.moonshot?.hasApiKey) },
      { id: 'zhipu', label: t('智谱 GLM', 'Zhipu GLM'), ready: Boolean(aiConfig.zhipu?.hasApiKey) },
      { id: 'custom', label: aiConfig.custom?.label || t('自定义网关', 'Custom Gateway'), ready: Boolean(aiConfig.custom?.hasApiKey) },
    ];
    return list;
  }, [aiConfig, t]);

  useEffect(() => {
    setTopicsList((prev) => {
      const incoming = workspace.topics || [];
      if (
        incoming.some((tp: any) => tp?.detailOmitted) &&
        prev.length > 0 &&
        prev.every((tp: any) => !tp?.detailOmitted)
      ) {
        return prev;
      }
      return incoming;
    });
  }, [workspace.topics, workspace.loadedAt]);

  const hasOmittedTopics = useMemo(
    () => topicsList.some((tp: any) => tp?.detailOmitted),
    [topicsList]
  );

  useEffect(() => {
    if (subView !== 'topics') return;
    const hydrateKey = `${workspace.loadedAt || ''}:${workspace.mode || ''}`;
    const needsHydrate = hasOmittedTopics || workspace.mode === 'index';
    if (!needsHydrate) return;
    if (topicsHydratedKeyRef.current === hydrateKey) return;
    let alive = true;
    topicsHydratedKeyRef.current = hydrateKey;
    api
      .kbTopics()
      .then((res) => {
        if (alive && Array.isArray(res?.topics)) {
          setTopicsList(res.topics);
        }
      })
      .catch(() => {
        if (alive) {
          topicsHydratedKeyRef.current = null;
        }
      });
    return () => {
      alive = false;
    };
  }, [subView, workspace.mode, workspace.loadedAt, hasOmittedTopics]);

  const showTopicsTab = isKbV2 || topicsList.length > 0;
  const dirtyTopicsCount = useMemo(
    () => topicsList.filter((tp) => tp.status === 'dirty').length,
    [topicsList]
  );

  const refreshTopics = async () => {
    setLoadingTopics(true);
    try {
      const res = await api.kbTopics();
      topicsHydratedKeyRef.current = `${workspace.loadedAt || ''}:${workspace.mode || ''}`;
      setTopicsList(res.topics || []);
      onToast(t(`已刷新 ${res.topics?.length || 0} 个产业链活视图`, `Refreshed ${res.topics?.length || 0} living topic views`));
    } catch (err: any) {
      onToast(t(`刷新活视图失败：${err.message}`, `Failed to refresh topics: ${err.message}`));
    } finally {
      setLoadingTopics(false);
    }
  };

  const handleSynthesizeTopic = async (topic: KbTopicView) => {
    setSynthesizingTopicId(topic.id);
    try {
      const res = await api.kbSynthesizeTopic(topic.id);
      draftVersions.current[topic.id] = topic.expectedTargetSha256 || '';
      setTopicDrafts((prev) => ({ ...prev, [topic.id]: res.draftSummary || '' }));
      setEditingTopicId(topic.id);
      setTopicPreviewMode((prev) => ({ ...prev, [topic.id]: prev[topic.id] || 'split' }));
      onToast(
        t(
          `AI 已为「${topic.title}」起草共识摘要初稿，可审阅修改后点击「保存共识摘要」落盘！`,
          `AI drafted consensus summary for "${topic.title}". Review and click Save to persist.`
        )
      );
    } catch (err: any) {
      onToast(t(`AI 起草共识摘要失败：${err.message}`, `AI topic synthesis failed: ${err.message}`));
    } finally {
      setSynthesizingTopicId(null);
    }
  };

  const handleSaveTopicSummary = async (topic: KbTopicView) => {
    const draft = (topicDrafts[topic.id] ?? '').trim();
    if (!draft) {
      onToast(t('共识摘要内容不能为空', 'Consensus summary cannot be empty'));
      return;
    }
    setSavingTopicId(topic.id);
    try {
      const res = await api.kbSaveTopicSummary(topic.id, draft, draftVersions.current[topic.id] || '');
      setTopicsList((prev) =>
        prev.map((item) =>
          item.id === topic.id
            ? {
                ...item,
                ...(res.topic || {}),
                consensusSummary: draft,
                consensus_summary: draft,
                status: 'synced',
                lastSynthesizedAt: res.topic?.lastSynthesizedAt || getLocalIsoDate(),
              }
            : item
        )
      );
      setEditingTopicId(null);
      const pending = Object.values(res.commitState || {}).includes('pending');
      onToast(pending ? t('原件已提交，仍有同步或审计待处理。', 'Saved with pending synchronization or audit.') : t(`已保存「${topic.title}」共识摘要并同步检索索引！`, `Saved consensus summary for "${topic.title}"!`));
    } catch (err: any) {
      onToast(t(`保存共识摘要失败：${err.message}`, `Failed to save consensus summary: ${err.message}`));
    } finally {
      setSavingTopicId(null);
    }
  };

  const resolveTopicMembers = (topic: KbTopicView): { active: KbTopicMemberItem[]; inactive: KbTopicMemberItem[] } => {
    if (Array.isArray(topic.activeMembers) || Array.isArray(topic.inactiveMembers)) {
      return {
        active: topic.activeMembers || [],
        inactive: topic.inactiveMembers || [],
      };
    }
    if (Array.isArray(topic.members) && topic.members.length > 0) {
      return {
        active: topic.members.filter((m) => m.status === 'active'),
        inactive: topic.members.filter((m) => m.status !== 'active'),
      };
    }
    const targetKey = normalizeTopicKey(topic.id);
    const matched = cognition.cards.filter((c) =>
      (c.v2Meta?.topics || []).some((tid) => normalizeTopicKey(tid) === targetKey)
    );
    const mapped: KbTopicMemberItem[] = matched.map((c) => ({
      id: c.v2Meta?.kbId || `C:${c.id}`,
      cardId: c.id,
      num: c.num,
      title: c.title,
      status:
        c.v2Meta?.status ||
        (c.isArchived
          ? 'archived'
          : c.isPartiallyFalsified
          ? 'partially_falsified'
          : c.updatedToId
          ? 'superseded'
          : 'active'),
      primaryGrade: c.primaryGrade,
      subKind: c.v2Meta?.claimType || '',
      ingestedAt: c.ingestedDate,
      updatedAt: c.v2Meta?.updatedAt || c.ingestedDate,
      validUntil: c.v2Meta?.validUntil || null,
    }));
    return {
      active: mapped.filter((m) => m.status === 'active'),
      inactive: mapped.filter((m) => m.status !== 'active'),
    };
  };

  const filteredTopics = useMemo(() => {
    const q = topicSearch.trim().toLowerCase();
    return topicsList.filter((tp) => {
      if (topicStatusFilter !== 'all' && tp.status !== topicStatusFilter) return false;
      if (!q) return true;
      const summary = tp.consensusSummary || tp.consensus_summary || '';
      const prefix = tp.chainPrefix || tp.chain_prefix || '';
      return (
        tp.id.toLowerCase().includes(q) ||
        tp.title.toLowerCase().includes(q) ||
        prefix.toLowerCase().includes(q) ||
        summary.toLowerCase().includes(q)
      );
    });
  }, [topicsList, topicStatusFilter, topicSearch]);

  const jumpToCardById = (rawId: string) => {
    const norm = normalizeKbCardId(rawId);
    setSelectedCardId(norm);
    setSubView('cards');
  };

  // Archive reader state
  const [selectedArchivePath, setSelectedArchivePath] = useState<string>(
    cognition.researchArchives[0]?.relativePath || ''
  );
  const [archiveContent, setArchiveContent] = useState<string>('');
  const [archiveLoading, setArchiveLoading] = useState(false);

  // Modals
  const [showCreate, setShowCreate] = useState(false);
  const [showAiIngest, setShowAiIngest] = useState(false);
  const [ingestInitialMode, setIngestInitialMode] = useState<'document' | 'voice'>('document');
  const [showAmend, setShowAmend] = useState(false);
  const [showStatus, setShowStatus] = useState(false);
  const [showRawEdit, setShowRawEdit] = useState(false);

  // Forms
  const [createForm, setCreateForm] = useState(() => cognitionDraft());
  const [amendForm, setAmendForm] = useState({ batchNote: '跨源互证增订', content: '' });
  const [statusForm, setStatusForm] = useState({
    statusType: 'updated',
    targetCardId: '',
    statusDetail: '',
  });
  const [gradeChange, setGradeChange] = useState({ primaryGrade: '', reason: '' });
  const [rawForm, setRawForm] = useState({ cardId: '', summary: '', rawMarkdown: '', expectedTargetSha256: '' });

  useEffect(() => {
    if (initialDraftNote && initialDraftNote.target === 'cognition') {
      const symLabel = initialDraftNote.symbol || initialDraftNote.symbolName || '';
      setSubView('cards');
      setCreateForm({
        ...cognitionDraft(),
        title: `${initialDraftNote.tag}${symLabel ? `：${symLabel}` : ''}`,
        facts: initialDraftNote.text,
        aShareMapping: symLabel,
        source: `盘中闪念速记 (${quickNoteTime(initialDraftNote.createdAt)})`,
      });
      setShowCreate(true);
      onDraftNoteAccepted?.(initialDraftNote.noteId, 'cognition');
      onConsumeInitial?.();
      return;
    }
    if (initialCardId) {
      setSubView('cards');
      setSelectedCardId(initialCardId);
      onConsumeInitial?.();
    } else if (initialModal === 'createCard') {
      setSubView('cards');
      setShowCreate(true);
      onConsumeInitial?.();
    } else if (initialModal === 'aiIngest') {
      setSubView('cards');
      setShowAiIngest(true);
      onConsumeInitial?.();
    }
  }, [initialCardId, initialModal, initialDraftNote, onDraftNoteAccepted, onConsumeInitial]);

  useEffect(() => {
    if (subView === 'archives' && selectedArchivePath) {
      const seq = ++archiveReqSeqRef.current;
      setArchiveLoading(true);
      api
        .getArchiveDoc(selectedArchivePath)
        .then((res) => {
          if (seq === archiveReqSeqRef.current) setArchiveContent(res.content);
        })
        .catch((err) => {
          if (seq === archiveReqSeqRef.current) {
            setArchiveContent(t(`> 无法加载归档文件：${err.message}`, `> Failed to load archive: ${err.message}`));
          }
        })
        .finally(() => {
          if (seq === archiveReqSeqRef.current) setArchiveLoading(false);
        });
    }
  }, [subView, selectedArchivePath, t]);

  const filteredCards = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...cognition.cards].reverse().filter((c) => {
      if (batchFilter !== 'ALL' && c.batchTitle !== batchFilter) return false;
      if (gradeFilter === 'A' && !c.evidenceGrades.includes('A')) return false;
      if (gradeFilter === 'B' && !c.evidenceGrades.includes('B')) return false;
      if (gradeFilter === 'C' && !c.evidenceGrades.includes('C')) return false;
      if (gradeFilter === 'AMENDED' && (c.amendmentCount ?? c.amendments.length) === 0) return false;
      if (gradeFilter === 'FLAGGED' && !c.isArchived && !c.isPartiallyFalsified && !c.updatedToId) return false;
      if (!q) return true;
      return (
        c.id.includes(q) ||
        c.title.toLowerCase().includes(q) ||
        c.facts.toLowerCase().includes(q) ||
        c.aShareMapping.toLowerCase().includes(q) ||
        c.source.toLowerCase().includes(q) ||
        c.rawMarkdown.toLowerCase().includes(q)
      );
    });
  }, [cognition.cards, search, gradeFilter, batchFilter]);

  const selectedCard: CognitionCard | undefined =
    cognition.cards.find((c) => c.id === selectedCardId) || filteredCards[0];

  useEffect(() => {
    if (subView !== 'cards' || !selectedCard || !onHydrateEntity) return;
    if (selectedCard.detailOmitted || selectedCard.rawMarkdownOmitted || !selectedCard.rawMarkdown) {
      void onHydrateEntity('cognition', selectedCard.id);
    }
  }, [
    subView,
    selectedCard?.id,
    selectedCard?.detailOmitted,
    selectedCard?.rawMarkdownOmitted,
    selectedCard?.rawMarkdown,
    onHydrateEntity,
  ]);

  useEffect(() => {
    if (workspace.mode !== 'index' || !onEnsureFullWorkspace) return;
    if (
      showAiIngest ||
      showCreate ||
      showAmend ||
      showStatus ||
      showRawEdit ||
      subView === 'topics' ||
      subView === 'logs' ||
      search.trim().length >= 1
    ) {
      void onEnsureFullWorkspace();
    }
  }, [
    workspace.mode,
    showAiIngest,
    showCreate,
    showAmend,
    showStatus,
    showRawEdit,
    subView,
    search,
    onEnsureFullWorkspace,
  ]);

  const cardBacklinks = selectedCard ? backlinks.cognitionBacklinks[selectedCard.id] || [] : [];

  const siblingCards = useMemo(() => {
    if (!selectedCard) return [];
    const sameGroup = cognition.cards.filter(
      (c) =>
        c.id !== selectedCard.id &&
        !c.isArchived &&
        ((selectedCard.categoryTag && c.categoryTag === selectedCard.categoryTag) ||
          c.batchTitle === selectedCard.batchTitle)
    );
    return [...sameGroup].reverse().slice(0, 8);
  }, [cognition.cards, selectedCard]);

  const gradeColor = (g: string) => {
    if (g === 'A') return 'var(--emerald)';
    if (g === 'B') return 'var(--navy)';
    if (g === 'C') return 'var(--amber)';
    return 'var(--text-muted)';
  };

  const gradeDotClass = (g: string) => {
    if (g === 'A') return 'cockpit-dot-emerald';
    if (g === 'B') return 'cockpit-dot-navy';
    if (g === 'C') return 'cockpit-dot-amber';
    return 'cockpit-dot-muted';
  };

  const activeFilterStyle: React.CSSProperties = {
    borderColor: 'var(--navy)',
    background: 'var(--navy-soft)',
    color: 'var(--navy)',
    fontWeight: 600,
  };

  return (
    <div className="page-viewport">
      {/* 二级工具栏 */}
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
            onClick={() => handleSwitchSubView('cards')}
          >
            <Lightbulb size={14} /> {t('卡片列表', 'Card List')} ({cognition.stats.totalCount})
          </button>
          {showTopicsTab && (
            <button
              type="button"
              className={`seg-tab ${subView === 'topics' ? 'active' : ''}`}
              onClick={() => handleSwitchSubView('topics')}
            >
              <Layers size={14} /> {t('产业链活视图', 'Living Topics')}
              {topicsList.length > 0 ? ` (${topicsList.length})` : ''}
              {dirtyTopicsCount > 0 && (
                <span className="cockpit-status cockpit-status-amber mono" style={{ fontSize: 11, marginLeft: 4 }}>
                  <span className="cockpit-dot cockpit-dot-amber" />
                  {t(`${dirtyTopicsCount} 待更新`, `${dirtyTopicsCount} pending`)}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            className={`seg-tab ${subView === 'archives' ? 'active' : ''}`}
            onClick={() => handleSwitchSubView('archives')}
          >
            <FileText size={14} /> {t('研究观点归档', 'Research Archives')} ({cognition.researchArchives.length})
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'logs' ? 'active' : ''}`}
            onClick={() => handleSwitchSubView('logs')}
          >
            <History size={14} /> {t('批次更新日志', 'Batch Logs')} ({cognition.updateLogs.length})
          </button>
        </div>

        <div className="cockpit-actions">
          <div className="cockpit-action-group" role="group" aria-label={t('视图版本切换', 'View version toggle')}>
            <button
              type="button"
              className="cockpit-seg-btn"
              style={viewStyle === 'classic' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
              onClick={() => setViewStyle('classic')}
            >
              {t('经典版', 'Classic')}
            </button>
            <button
              type="button"
              className="cockpit-seg-btn"
              style={viewStyle === 'neural' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
              onClick={() => setViewStyle('neural')}
            >
              {t('神经网版', 'Neural')}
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
              title={t('实时语音口述或上传路演/调研录音，一键清洗并 AI 转化为产业认知卡', 'Voice or audio-to-card AI ingestion')}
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
              <Sparkles size={13} color="var(--text-muted)" /> {t('AI 研报/文档转化', 'AI Report Ingest')}
            </button>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowCreate(true)}>
            <Plus size={14} /> {t('新建产业认知卡', 'New Intel Card')} ({cognition.stats.nextCardId})
          </button>
        </div>
      </div>

      {/* 子视图 1：认知卡 Master-Detail */}
      {subView === 'cards' && (
        <div className="split-workbench">
          <div className="list-pane">
            <div className="list-pane-header">
              <div style={{ position: 'relative' }}>
                <Search size={14} color="var(--text-muted)" style={{ position: 'absolute', left: 10, top: 10 }} />
                <input
                  className="input"
                  style={{ paddingLeft: 30 }}
                  placeholder={t('搜卡号、产业链、A股标的、机构...', 'Search card ID, industry chain, ticker, broker...')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <select
                className="select"
                value={batchFilter}
                onChange={(e) => setBatchFilter(e.target.value)}
                style={{ fontSize: 12.5, padding: '6px 9px' }}
              >
                <option value="ALL">
                  {t(`全部编 / 入库批次（${cognition.batches.length}）`, `All Chapters / Batches (${cognition.batches.length})`)}
                </option>
                {[...cognition.batches].reverse().map((b) => (
                  <option key={b.title} value={b.title}>
                    {b.title}
                  </option>
                ))}
              </select>

              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {(
                  [
                    ['ALL', t('全部', 'All')],
                    ['A', t(`A级 (${cognition.stats.gradeACount})`, `G-A (${cognition.stats.gradeACount})`)],
                    ['B', t(`B级 (${cognition.stats.gradeBCount})`, `G-B (${cognition.stats.gradeBCount})`)],
                    ['C', t(`C级 (${cognition.stats.gradeCCount})`, `G-C (${cognition.stats.gradeCCount})`)],
                    ['AMENDED', t(`有增订 (${cognition.stats.withAmendmentsCount})`, `Amended (${cognition.stats.withAmendmentsCount})`)],
                    ['FLAGGED', t('证伪/归档', 'Flagged')],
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
                      ...(gradeFilter === k ? activeFilterStyle : {}),
                    }}
                    onClick={() => setGradeFilter(k)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('按最新倒序 · 显示', 'Newest first · Showing')} <strong className="num">{filteredCards.length}</strong> / {cognition.stats.totalCount} {t('张', 'cards')}
              </div>
            </div>

            <div className="list-pane-scroll">
              {filteredCards.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`list-card ${selectedCard?.id === c.id ? 'selected-teal' : ''}`}
                  onClick={() => setSelectedCardId(c.id)}
                >
                  <div className="list-card-top">
                    <span className="cockpit-feed-id" style={{ color: 'var(--teal)' }}>
                      {t(`认知 ${c.id}`, `C:${c.id}`)}
                    </span>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      {c.evidenceGrades.length > 0 && (
                        <span
                          className="cockpit-status mono"
                          style={{ fontSize: 11, color: gradeColor(c.evidenceGrades[0]) }}
                        >
                          <span className={`cockpit-dot ${gradeDotClass(c.evidenceGrades[0])}`} />
                          {c.evidenceGrades.join('/')}
                        </span>
                      )}
                      {c.isPartiallyFalsified && (
                        <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-crimson" />{t('部分证伪', 'Part. Falsified')}
                        </span>
                      )}
                      {c.v2Meta?.refuters && c.v2Meta.refuters.length > 0 && !c.isPartiallyFalsified && (
                        <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-crimson" />{t('有反证', 'Refuted')}
                        </span>
                      )}
                      {c.v2Meta?.isExpired && (
                        <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-crimson" />{t('已过期', 'Expired')}
                        </span>
                      )}
                      {!c.v2Meta?.isExpired && c.v2Meta?.isCheckDue && (
                        <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-amber" />{t('待巡检', 'Due')}
                        </span>
                      )}
                      {c.isArchived && (
                        <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11 }}>
                          <span className="cockpit-dot cockpit-dot-muted" />{t('归档', 'Archived')}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="list-card-title">{c.title}</div>
                  <div className="list-card-sub">
                    <span className="mono">{c.ingestedDate || t('早期批次', 'Early batch')}</span>
                    {(c.amendmentCount ?? c.amendments.length) > 0 && (
                      <span className="mono num" style={{ fontSize: 11 }}>
                        · {t('增订', 'Amends')} {c.amendmentCount ?? c.amendments.length}
                      </span>
                    )}
                    {c.updatedToId && (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--amber)' }}>
                        · {t(`已更新→${c.updatedToId}`, `Superseded→${c.updatedToId}`)}
                      </span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* 右侧认知卡精读（事实 / 产业含义 / A股映射严格分栏） */}
          <div className="detail-pane">
            {!selectedCard ? (
              <div className="empty-state">{t('请从左侧选择一张产业认知卡', 'Select an industry cognition card on the left')}</div>
            ) : (
              <div className="detail-canvas">
                {/* KB v2 1-Hop 反证警报横幅 */}
                {selectedCard.v2Meta?.refuters && selectedCard.v2Meta.refuters.length > 0 && (
                  <section
                    className="cockpit-sheet"
                    style={{
                      marginBottom: 12,
                      borderColor: 'var(--crimson)',
                    }}
                  >
                    <div
                      className="panel-pad"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flex: 1, minWidth: 'min(100%, 240px)' }}>
                        <ShieldAlert size={16} color="var(--crimson)" style={{ flexShrink: 0 }} />
                        <div>
                          <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--crimson)' }}>
                            {t(
                              `已被 ${selectedCard.v2Meta.refuters
                                .map((r) => (typeof r === 'string' ? r : r.id))
                                .join(' / ')} 部分证伪或存在直接反证`,
                              `Partially refuted by ${selectedCard.v2Meta.refuters
                                .map((r) => (typeof r === 'string' ? r : r.id))
                                .join(' / ')}`
                            )}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                            {t(
                              '交叉核验提示：引用本卡历史结论前，请对照最新反证卡核实当前产业链事实。',
                              'Cross-check the latest refuting card(s) before relying on this thesis.'
                            )}
                          </div>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {selectedCard.v2Meta.refuters.map((r) => {
                          const rid = typeof r === 'string' ? r : r.id;
                          const rTitle = typeof r === 'string' ? '' : r.title || '';
                          const targetRef = parseKbIdToEntityRef(rid, 'cognition');
                          return (
                            <button
                              key={rid}
                              type="button"
                              className="btn btn-sm"
                              style={{ color: 'var(--crimson)', borderColor: 'color-mix(in srgb, var(--crimson) 45%, var(--border))' }}
                              title={rTitle || rid}
                              onClick={() => {
                                if (targetRef.kind === 'cognition') {
                                  setSelectedCardId(targetRef.id);
                                } else {
                                  onOpenEntity(targetRef);
                                }
                              }}
                            >
                              {t(`跳转查看 ${rid} →`, `Jump to ${rid} →`)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </section>
                )}

                <div className="cockpit-sheet" style={{ marginBottom: 14 }}>
                  <div className="panel-pad">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
                      <div style={{ flex: 1, minWidth: 'min(100%, 240px)' }}>
                        <div className="cockpit-meta-strip" style={{ marginBottom: 8, gap: '6px 10px' }}>
                          <span className="mono" style={{ fontWeight: 700, color: 'var(--teal)', fontSize: 12 }}>
                            {t(`认知卡 ${selectedCard.id}`, `Card C:${selectedCard.id}`)}
                          </span>
                          {selectedCard.evidenceGrades.map((g) => (
                            <React.Fragment key={g}>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span className="cockpit-status" style={{ fontSize: 12, color: gradeColor(g) }}>
                                <span className={`cockpit-dot ${gradeDotClass(g)}`} />
                                {t(`证据 ${g} 级`, `Grade ${g}`)}
                              </span>
                            </React.Fragment>
                          ))}
                          {selectedCard.ingestedDate && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span className="mono" style={{ fontSize: 11.5 }}>
                                {t(`${selectedCard.ingestedDate} 入库`, `Ingested ${selectedCard.ingestedDate}`)}
                              </span>
                            </>
                          )}
                          {selectedCard.categoryTag && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>{selectedCard.categoryTag}</span>
                            </>
                          )}
                          {selectedCard.v2Meta?.subsystems && selectedCard.v2Meta.subsystems.length > 0 && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              {selectedCard.v2Meta.subsystems.map((sub) => (
                                <span
                                  key={`csub-${sub}`}
                                  className="mono"
                                  style={{ fontSize: 11, fontWeight: 600, color: 'var(--violet)' }}
                                  title={
                                    selectedCard.v2Meta?.subsystemSource === 'frontmatter'
                                      ? t('来源：源文档显式标注', 'Source: explicit card metadata')
                                      : t('来源：按领域标签映射', 'Source: domain mapping')
                                  }
                                >
                                  {sub}
                                </span>
                              ))}
                            </>
                          )}
                          {selectedCard.v2Meta?.validUntil && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span
                                className={`cockpit-status mono ${selectedCard.v2Meta.isExpired ? 'cockpit-status-crimson' : 'cockpit-status-emerald'}`}
                                style={{ fontSize: 11.5 }}
                              >
                                <CalendarClock size={11} />
                                {selectedCard.v2Meta.isExpired
                                  ? t(`已过期 (${selectedCard.v2Meta.validUntil})`, `Expired (${selectedCard.v2Meta.validUntil})`)
                                  : t(`有效至 ${selectedCard.v2Meta.validUntil}`, `Valid until ${selectedCard.v2Meta.validUntil}`)}
                              </span>
                            </>
                          )}
                          {selectedCard.v2Meta?.nextCheckDate && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span
                                className={`cockpit-status mono ${selectedCard.v2Meta.isCheckDue ? 'cockpit-status-amber' : 'cockpit-status-muted'}`}
                                style={{ fontSize: 11.5 }}
                              >
                                <span className={`cockpit-dot ${selectedCard.v2Meta.isCheckDue ? 'cockpit-dot-amber' : 'cockpit-dot-muted'}`} />
                                {selectedCard.v2Meta.isCheckDue
                                  ? t(`到期复核 ${selectedCard.v2Meta.nextCheckDate}`, `Check due ${selectedCard.v2Meta.nextCheckDate}`)
                                  : t(`复核日 ${selectedCard.v2Meta.nextCheckDate}`, `Next check ${selectedCard.v2Meta.nextCheckDate}`)}
                              </span>
                            </>
                          )}
                          {selectedCard.isPartiallyFalsified && (
                            <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-crimson" />{t('部分证伪', 'Partially Falsified')}
                            </span>
                          )}
                          {selectedCard.isArchived && (
                            <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11.5 }}>
                              <span className="cockpit-dot cockpit-dot-muted" />{t('已归档', 'Archived')}
                            </span>
                          )}
                          {selectedCard.updatedToId && (
                            <button
                              type="button"
                              className="ref-chip ref-chip-cognition"
                              onClick={() => onOpenEntity({ kind: 'cognition', id: selectedCard.updatedToId! })}
                            >
                              {t(`已更新 → 认知卡 ${selectedCard.updatedToId}`, `Superseded → C:${selectedCard.updatedToId}`)}
                            </button>
                          )}
                        </div>
                        <h2 className="cockpit-title" style={{ margin: '0 0 6px', fontSize: 18.5, lineHeight: 1.35 }}>
                          {selectedCard.title}
                        </h2>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                          {t('批次：', 'Batch: ')}{selectedCard.batchTitle} · {t('行', 'Lines')} L{selectedCard.startLine}–L{selectedCard.endLine}
                        </div>

                        {/* KB v2 产业链节点 / 标的实体 / 所属活视图标签条 */}
                        {selectedCard.v2Meta &&
                          ((selectedCard.v2Meta.chainNodes?.length || 0) > 0 ||
                            (selectedCard.v2Meta.tickers?.length || 0) > 0 ||
                            (selectedCard.v2Meta.topics?.length || 0) > 0) && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 9, paddingTop: 9, borderTop: '1px solid var(--border)' }}>
                              {(selectedCard.v2Meta.chainNodes || []).map((cn) => (
                                <span
                                  key={`cn-${cn}`}
                                  className="mono"
                                  style={{ fontSize: 11, color: 'var(--teal)', padding: '1px 6px', border: '1px solid var(--border)', borderRadius: 4 }}
                                >
                                  #{cn}
                                </span>
                              ))}
                              {(selectedCard.v2Meta.tickers || []).map((tk, idx) => {
                                const code = typeof tk === 'string' ? tk : tk.code;
                                const name = typeof tk === 'string' ? '' : tk.name;
                                return (
                                  <span
                                    key={`tk-${code}-${idx}`}
                                    className="mono"
                                    style={{ fontSize: 11, color: 'var(--navy)', padding: '1px 6px', border: '1px solid var(--border)', borderRadius: 4 }}
                                  >
                                    {name && name !== code ? `${name} (${code})` : code}
                                  </span>
                                );
                              })}
                              {(selectedCard.v2Meta.topics || []).map((tid) => (
                                <button
                                  key={`tp-${tid}`}
                                  type="button"
                                  className="btn btn-sm mono"
                                  style={{ padding: '1px 7px', fontSize: 11, borderRadius: 4, color: 'var(--violet)' }}
                                  onClick={() => {
                                    setExpandedTopics((prev) => ({ ...prev, [tid]: true }));
                                    setSubView('topics');
                                  }}
                                  title={t('跳转到所属产业链活视图', 'Jump to living topic view')}
                                >
                                  {tid}
                                </button>
                              ))}
                            </div>
                          )}
                      </div>

                      <div className="cockpit-actions">
                        <div className="cockpit-action-group">
                          <button
                            type="button"
                            className="cockpit-seg-btn"
                            onClick={() => {
                              setStatusForm({ statusType: 'updated', targetCardId: '', statusDetail: '' });
                              setShowStatus(true);
                            }}
                          >
                            <Tag size={12} /> {t('标记覆盖/状态', 'Mark Status')}
                          </button>
                          <button
                            type="button"
                            className="cockpit-seg-btn"
                            onClick={async () => {
                              const targetCardId = selectedCard.id;
                              let rawMd = selectedCard.rawMarkdown;
                              let expectedTargetSha256 = '';
                              if (workspace.kbMode === 'v2') {
                                try {
                                  const detail = await api.getWorkspaceCard('cognition', targetCardId);
                                  if (!detail.editSource?.sha256 || !detail.editSource.rawMarkdown) throw new Error();
                                  rawMd = detail.editSource.rawMarkdown;
                                  expectedTargetSha256 = detail.editSource.sha256;
                                } catch {
                                  onToast(t('无法载入卡片原件，请刷新后重试。', 'Unable to load source. Refresh and try again.'));
                                  return;
                                }
                              }
                              const wasOmitted = Boolean(
                                selectedCard.detailOmitted ||
                                  selectedCard.rawMarkdownOmitted ||
                                  (selectedCard as any).rawContentOmitted
                              );
                              if (!expectedTargetSha256 && (wasOmitted || !rawMd) && onHydrateEntity) {
                                const detail = await onHydrateEntity('cognition', targetCardId);
                                rawMd = detail?.item?.rawMarkdown || detail?.rawMarkdown || detail?.rawContent || rawMd;
                              }
                              if (!rawMd || (wasOmitted && !rawMd.trim())) {
                                onToast(
                                  t(
                                    `加载认知卡 ${targetCardId} 完整原文失败，已阻止打开空白编辑器以防误覆盖`,
                                    `Failed to load full Markdown for Card ${targetCardId}; blocked empty editor to prevent data loss`
                                  )
                                );
                                return;
                              }
                              setGradeChange({ primaryGrade: '', reason: '' });
                              setRawForm({
                                cardId: targetCardId,
                                summary: `定向修订认知卡 ${targetCardId}`,
                                rawMarkdown: rawMd, expectedTargetSha256,
                              });
                              setShowRawEdit(true);
                            }}
                          >
                            <Edit3 size={12} /> {t('原文编辑', 'Edit Raw')}
                          </button>
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => {
                            setAmendForm({ batchNote: '跨源互证增订', content: '' });
                            setShowAmend(true);
                          }}
                        >
                          <GitBranch size={13} /> {t('追加增订', 'Add Amendment')}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                {/* 宽屏双栏：左侧三层认知主体，右侧溯源 / 增订 / 关联网络 / 同主题速览 */}
                <div className="detail-two-col">
                  <div className="detail-main-col">
                    {/* 铁律③：事实 / 产业含义 / A股映射严格分离 */}
                <div className="field-block field-block-fact">
                  <div className="field-block-label" style={{ color: 'var(--emerald)' }}>
                    {t('客观事实 / 要点（Fact Layer）', 'Objective Facts / Key Data (Fact Layer)')}
                  </div>
                  <div style={{ lineHeight: 1.75, color: 'var(--text)' }}>
                    <CardLinkText text={selectedCard.facts} onOpenEntity={onOpenEntity} />
                  </div>
                </div>

                <div className="field-block field-block-analysis">
                  <div className="field-block-label" style={{ color: 'var(--navy)' }}>
                    {t('产业含义（Analysis · 非事实）', 'Industry Implications (Analysis · Non-Fact)')}
                  </div>
                  <div style={{ lineHeight: 1.75, color: 'var(--text)' }}>
                    <CardLinkText text={selectedCard.industryImplications} onOpenEntity={onOpenEntity} />
                  </div>
                </div>

                <div className="field-block field-block-mapping">
                  <div className="field-block-label" style={{ color: 'var(--teal)' }}>
                    {t('A 股映射（Mapping · 分析判断）', 'Equity Mapping (Analysis & Tickers)')}
                  </div>
                  <div style={{ lineHeight: 1.75, color: 'var(--text)' }}>
                    <CardLinkText text={selectedCard.aShareMapping} onOpenEntity={onOpenEntity} />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field-block" style={{ marginBottom: 12 }}>
                    <div className="field-block-label">{t('证据等级与置信度', 'Evidence Grade & Confidence')}</div>
                    <div style={{ fontSize: 13, marginBottom: 6 }}>
                      <strong>{t('证据等级：', 'Evidence Grade: ')}</strong>
                      <CardLinkText text={selectedCard.evidenceLevelRaw} onOpenEntity={onOpenEntity} />
                    </div>
                    <div style={{ fontSize: 13 }}>
                      <strong>{t('置信度：', 'Confidence: ')}</strong>
                      <CardLinkText text={selectedCard.confidence} onOpenEntity={onOpenEntity} />
                    </div>
                  </div>

                  <div className="field-block field-block-danger" style={{ marginBottom: 0 }}>
                    <div className="field-block-label" style={{ color: 'var(--crimson)' }}>
                      <AlertTriangle size={13} /> {t('失效 / 更新条件（铁律②必填）', 'Invalidation / Update Trigger (Required)')}
                    </div>
                    <div style={{ lineHeight: 1.65 }}>
                      <CardLinkText text={selectedCard.invalidationConditions} onOpenEntity={onOpenEntity} />
                    </div>
                  </div>
                </div>
                  </div>{/* end detail-main-col */}

                  <div className="detail-side-col">
                <div className="field-block" style={{ marginBottom: 0 }}>
                  <div className="field-block-label">{t('原始来源与更新日志', 'Original Source & Update Log')}</div>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: selectedCard.updateLog ? 6 : 0 }}>
                    <strong>{t('来源：', 'Source: ')}</strong>
                    <CardLinkText text={selectedCard.source} onOpenEntity={onOpenEntity} />
                  </div>
                  {selectedCard.updateLog && (
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                      <strong>{t('更新日志：', 'Update Log: ')}</strong>
                      {selectedCard.updateLog}
                    </div>
                  )}
                </div>

                {/* 增订历史 */}
                {selectedCard.amendments.length > 0 && (
                  <div className="panel panel-pad" style={{ marginBottom: 14 }}>
                    <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 7 }}>
                      <Sparkles size={15} color="var(--teal)" />
                      {t(
                        `跨源互证与后续增订（${selectedCard.amendments.length} 条 · 原数据未覆盖）`,
                        `Cross-Source Amendments (${selectedCard.amendments.length} · Non-Destructive)`
                      )}
                    </div>
                    <div className="timeline-list">
                      {selectedCard.amendments.map((am, i) => (
                        <div key={i} className="timeline-item">
                          <div style={{ fontWeight: 700, fontSize: 12.5, color: 'var(--teal)', marginBottom: 3 }}>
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

                {/* 双向关联网络：神经网版 vs 经典版自由切换 */}
                {viewStyle === 'neural' ? (
                  <CitationNeuralPanel
                    centerKind="cognition"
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
                      <Link2 size={15} color="var(--navy)" />
                      {t(`关联方法论 / 关联认知 / 反向引用（${cardBacklinks.length}）`, `Linked Methods / Cognition / Backlinks (${cardBacklinks.length})`)}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                      {selectedCard.references.methodIds.map((id) => (
                        <button key={`m-${id}`} type="button" className="ref-chip ref-chip-method" onClick={() => onOpenEntity({ kind: 'methodology', id })}>
                          {t(`方法论 ${id}`, `M:${id}`)}
                        </button>
                      ))}
                      {selectedCard.references.cognitionIds.map((id) => (
                        <button key={`c-${id}`} type="button" className="ref-chip ref-chip-cognition" onClick={() => onOpenEntity({ kind: 'cognition', id })}>
                          {t(`认知卡 ${id}`, `C:${id}`)}
                        </button>
                      ))}
                      {selectedCard.references.conflictIds.map((id) => (
                        <button key={`cf-${id}`} type="button" className="ref-chip ref-chip-conflict" onClick={() => onOpenEntity({ kind: 'conflict', id })}>
                          {t(`冲突 ${id}`, `CF:${id}`)}
                        </button>
                      ))}
                    </div>
                    {cardBacklinks.length > 0 && (
                      <div style={{ borderTop: '1px solid var(--border)', paddingTop: 9 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6 }}>
                          {t('被以下条目引用：', 'Cited by:')}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {cardBacklinks.slice(0, 20).map((bl, idx) => (
                            <button
                              key={idx}
                              type="button"
                              className="btn btn-sm"
                              style={{ fontSize: 11.5, padding: '3px 8px' }}
                              onClick={() => onOpenEntity({ kind: bl.type, id: bl.id })}
                            >
                              {bl.label.slice(0, 36)}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 同分类 / 同批次认知卡速览 */}
                {siblingCards.length > 0 && (
                  <section className="cockpit-sheet">
                    <div className="cockpit-sheet-head">
                      <span className="cockpit-sheet-title" style={{ fontSize: 13 }}>
                        <Layers size={14} color="var(--teal)" />
                        {t('同分类 / 同批次认知速览', 'Same Category / Batch Cards')}
                      </span>
                      <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {siblingCards.length} {t('张', 'cards')}
                      </span>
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
                            <span className="cockpit-feed-id" style={{ color: 'var(--teal)' }}>
                              {t(`认知卡 ${sc.id}`, `C:${sc.id}`)}
                            </span>
                            {sc.evidenceGrades[0] && (
                              <span
                                className="cockpit-status mono"
                                style={{ fontSize: 11, color: gradeColor(sc.evidenceGrades[0]) }}
                              >
                                <span className={`cockpit-dot ${gradeDotClass(sc.evidenceGrades[0])}`} />
                                {t(`${sc.evidenceGrades[0]}级`, `G-${sc.evidenceGrades[0]}`)}
                              </span>
                            )}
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

      {/* 子视图 1B：KB v2 产业链活视图 (Topics) / 产业链专题研究工作室 */}
      {subView === 'topics' && studioOpen && (
        <div className="scroll-page">
          <div className="cockpit-canvas" style={{ maxWidth: 1620 }}>
            <IndustryStudioView
              isActive={subView === 'topics' && studioOpen}
              initialLinkedTopic={studioLinkedTopic}
              aiProviders={studioAiProviders}
              defaultProvider={aiConfig?.provider}
              onDirtyChange={setStudioDirty}
              onClose={() => {
                setStudioDirty(false);
                setStudioOpen(false);
                setStudioLinkedTopic(null);
              }}
              onOpenEntity={(ref) => {
                if (ref.kind === 'stock') {
                  setStudioStockQuery({ code: ref.id, name: ref.label });
                } else if (ref.kind === 'method') {
                  onOpenEntity({ kind: 'methodology', id: ref.id });
                } else if (ref.kind === 'ledger') {
                  onOpenEntity({ kind: 'judgment', id: String(ref.id || '').replace(/^#/, '') });
                } else if (ref.kind === 'cognition' || ref.kind === 'conflict') {
                  onOpenEntity({ kind: ref.kind, id: ref.id });
                }
              }}
              onComparePeers={(peers, segmentLabel) => {
                const validCodeRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;
                const seen = new Set<string>();
                const cleanPeers: string[] = [];
                for (const item of peers || []) {
                  const code = String(item || '').trim();
                  if (!code || !validCodeRe.test(code)) continue;
                  const key = code.toUpperCase();
                  if (seen.has(key)) continue;
                  seen.add(key);
                  cleanPeers.push(code);
                }
                if (cleanPeers.length < 2) {
                  onToast(t('本环节有效证券代码不足 2 家，请先补充股票代码后再发起同行对照', 'Need at least 2 valid ticker codes to run peer comparison'));
                  return;
                }
                setStudioStockQuery({
                  code: cleanPeers[0],
                  name: segmentLabel || t('产业链环节同行对照', 'Peer Comparison'),
                  initialView: 'peers',
                  initialPeers: cleanPeers,
                });
              }}
              onPromoteFactsToCognition={(candidates) => {
                if (!Array.isArray(candidates) || candidates.length === 0) return;
                setCreateForm(studioDraft(candidates));
                setShowCreate(true);
                onToast(
                  t(
                    `已填入 ${candidates.length} 条精选事实，请核对逐条出处、日期和评级后预览。`,
                    `Pre-filled ${candidates.length} facts. Check sources, dates and grades before preview.`
                  )
                );
              }}
              onTopicsChanged={() => {
                void refreshTopics();
              }}
              onToast={onToast}
            />
          </div>
        </div>
      )}

      {subView === 'topics' && !studioOpen && (
        <div className="scroll-page">
          <div className="cockpit-canvas cockpit-canvas-readable">
            <header className="cockpit-header">
              <div className="cockpit-header-main">
                <div className="cockpit-title-row">
                  <h2 className="cockpit-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <Layers size={17} color="var(--teal)" />
                    {t(`产业链活视图矩阵（共 ${topicsList.length} 个专题）`, `Living Industry Topic Views (${topicsList.length})`)}
                  </h2>
                  {dirtyTopicsCount > 0 && (
                    <span className="cockpit-status cockpit-status-amber">
                      <span className="cockpit-dot cockpit-dot-amber" />
                      {t(`${dirtyTopicsCount} 个待更新摘要`, `${dirtyTopicsCount} pending update`)}
                    </span>
                  )}
                </div>
                <div className="cockpit-meta-strip">
                  <span>
                    {t(
                      '自动聚合各产业链活跃与已更新认知卡，支持 AI 起草共识摘要并人工审阅保存。',
                      'Auto-aggregates active & updated cards by industry chain with AI consensus drafting.'
                    )}
                  </span>
                </div>
              </div>
              <div className="cockpit-actions">
                <div style={{ position: 'relative' }}>
                  <Search size={13} color="var(--text-muted)" style={{ position: 'absolute', left: 9, top: 8 }} />
                  <input
                    className="input"
                    style={{ paddingLeft: 26, width: 'min(200px, 100%)', fontSize: 12.5, paddingTop: 4, paddingBottom: 4 }}
                    placeholder={t('搜专题 ID / 产业链...', 'Search topic / chain...')}
                    value={topicSearch}
                    onChange={(e) => setTopicSearch(e.target.value)}
                  />
                </div>
                <div className="cockpit-action-group">
                  {(
                    [
                      ['all', t('全部', 'All')],
                      ['dirty', t('待更新 dirty', 'Dirty')],
                      ['synced', t('已同步 synced', 'Synced')],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      className="cockpit-seg-btn"
                      style={topicStatusFilter === k ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                      onClick={() => setTopicStatusFilter(k)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="cockpit-util-btn"
                  disabled={loadingTopics}
                  onClick={refreshTopics}
                >
                  <RefreshCw size={12} className={loadingTopics ? 'spin' : ''} /> {t('刷新', 'Refresh')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    setStudioLinkedTopic(null);
                    setStudioOpen(true);
                  }}
                >
                  <Plus size={13} /> {t('新建新行业研究（工作室）', 'New Industry Studio')}
                </button>
                <ModuleHelp topic="industryStudio" />
              </div>
            </header>

            {filteredTopics.length === 0 ? (
              <div className="panel panel-pad empty-state" style={{ padding: '38px 18px' }}>
                {topicsList.length === 0
                  ? t('当前工作空间暂无产业链活视图（请先在系统维护中开启多维知识库并同步索引）。', 'No living topic views yet (enable multi-dimensional KB in Maintenance).')
                  : t('当前筛选条件下无匹配的产业链活视图。', 'No topic views match the current filter.')}
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 490px), 1fr))', gap: 14, alignItems: 'start' }}>
                {filteredTopics.map((topic) => {
                  const isDirty = topic.status === 'dirty';
                  const isExpanded = Boolean(expandedTopics[topic.id]);
                  const isEditing = editingTopicId === topic.id;
                  const isSynth = synthesizingTopicId === topic.id;
                  const isSaving = savingTopicId === topic.id;
                  const summaryText = topic.consensusSummary ?? topic.consensus_summary ?? '';
                  const chainPrefix = topic.chainPrefix ?? topic.chain_prefix ?? '';
                  const lastSynth = topic.lastSynthesizedAt ?? topic.last_synthesized_at;
                  const { active, inactive } = resolveTopicMembers(topic);
                  const totalMembers = topic.memberCount || active.length + inactive.length;
                  const viewMode = topicPreviewMode[topic.id] || 'split';

                  return (
                    <section
                      key={topic.id}
                      className="cockpit-sheet"
                      style={{ display: 'flex', flexDirection: 'column' }}
                    >
                      <div className="cockpit-sheet-head" style={{ alignItems: 'flex-start' }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="cockpit-meta-strip" style={{ marginBottom: 5, gap: '4px 9px' }}>
                            <span className="mono" style={{ fontWeight: 700, color: 'var(--teal)', fontSize: 11.5 }}>{topic.id}</span>
                            <span className="cockpit-meta-sep" aria-hidden="true" />
                            <span className={`cockpit-status ${isDirty ? 'cockpit-status-amber' : 'cockpit-status-emerald'}`} style={{ fontSize: 11.5 }}>
                              <span className={`cockpit-dot ${isDirty ? 'cockpit-dot-amber' : 'cockpit-dot-emerald'}`} />
                              {isDirty ? t('待更新 dirty', 'dirty') : t('已同步 synced', 'synced')}
                            </span>
                            <span className="cockpit-meta-sep" aria-hidden="true" />
                            <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              {t(`成员 ${totalMembers}（活 ${active.length} / 非活 ${inactive.length}）`, `${totalMembers} cards (${active.length} active)`)}
                            </span>
                            {chainPrefix && (
                              <>
                                <span className="cockpit-meta-sep" aria-hidden="true" />
                                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                  {chainPrefix}
                                </span>
                              </>
                            )}
                          </div>
                          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, lineHeight: 1.35, color: 'var(--text)' }}>
                            {topic.title}
                          </h3>
                          {isDirty && (
                            <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              {t('历史摘要，待复核', 'Previous summary, review pending')}
                              {topic.dirtySince ? ' · ' + t('首次变更 ', 'First change ') + topic.dirtySince : ''}
                              {topic.lastCardEventAt ? ' · ' + t('最近变更 ', 'Last change ') + topic.lastCardEventAt : ''}
                              {topic.memberVersionHash ? ' · ' + topic.memberVersionHash.slice(0,8) : ''}
                            </span>
                          )}
                          {lastSynth && (
                            <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3 }}>
                              {t(`上次共识综合：${lastSynth}`, `Last synthesized: ${lastSynth}`)}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                        {/* 共识摘要展示或编辑预览区（平铺发丝线，取消嵌套圆角底盒） */}
                        {!isEditing ? (
                          <div style={{ fontSize: 13 }}>
                            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 5 }}>
                              {t('当前产业链共识摘要', 'Current Consensus Summary')}
                            </div>
                            {summaryText.trim() ? (
                              <MarkdownBlock content={summaryText} onOpenEntity={onOpenEntity} />
                            ) : (
                              <div style={{ color: 'var(--text-muted)', fontSize: 12.5, fontStyle: 'italic' }}>
                                {t(
                                  '尚无共识摘要。点击下方「AI 起草共识摘要」自动综合本专题活跃卡与反证卡。',
                                  'No consensus summary yet. Click "AI Draft Consensus" to synthesize active & refuting cards.'
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div
                            style={{
                              paddingTop: 10,
                              borderTop: '1px solid var(--teal)',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 8,
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--teal)' }}>
                                {t('编辑共识摘要（Markdown）', 'Edit Consensus Summary (Markdown)')}
                              </span>
                              <div className="cockpit-action-group">
                                {(
                                  [
                                    ['edit', t('源码', 'Edit')],
                                    ['split', t('双栏', 'Split')],
                                    ['preview', t('预览', 'Preview')],
                                  ] as const
                                ).map(([m, lbl]) => (
                                  <button
                                    key={m}
                                    type="button"
                                    className="cockpit-seg-btn"
                                    style={{
                                      padding: '3px 8px',
                                      fontSize: 11,
                                      ...(viewMode === m ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : {}),
                                    }}
                                    onClick={() => setTopicPreviewMode((prev) => ({ ...prev, [topic.id]: m }))}
                                  >
                                    {m === 'preview' && <Eye size={10} />} {lbl}
                                  </button>
                                ))}
                              </div>
                            </div>
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns:
                                  viewMode === 'split' ? 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' : 'minmax(0, 1fr)',
                                gap: 8,
                              }}
                            >
                              {viewMode !== 'preview' && (
                                <textarea
                                  className="textarea textarea-mono"
                                  style={{ minHeight: 180, fontSize: 12 }}
                                  value={topicDrafts[topic.id] ?? ''}
                                  onChange={(e) =>
                                    setTopicDrafts((prev) => ({ ...prev, [topic.id]: e.target.value }))
                                  }
                                  placeholder={t('输入或修改 Markdown 共识摘要...', 'Enter Markdown consensus summary...')}
                                />
                              )}
                              {viewMode !== 'edit' && (
                                <div
                                  style={{
                                    padding: '8px 10px',
                                    borderRadius: 4,
                                    background: 'var(--bg-elev)',
                                    border: '1px solid var(--border)',
                                    maxHeight: 220,
                                    overflowY: 'auto',
                                    fontSize: 12.5,
                                  }}
                                >
                                  <MarkdownBlock content={topicDrafts[topic.id] ?? ''} onOpenEntity={onOpenEntity} />
                                </div>
                              )}
                            </div>
                            <div style={{ display: 'flex', gap: 7, justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={isSaving}
                                onClick={() => setEditingTopicId(null)}
                              >
                                {t('取消', 'Cancel')}
                              </button>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={isSaving}
                                onClick={() => handleSaveTopicSummary(topic)}
                              >
                                {isSaving ? <Loader2 size={12} className="spin" /> : <Save size={12} />}{' '}
                                {isSaving ? t('保存中...', 'Saving...') : t('保存共识摘要', 'Save Consensus Summary')}
                              </button>
                            </div>
                          </div>
                        )}

                        {/* 活视图操作按钮条 */}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                          <button
                            type="button"
                            className="cockpit-link-btn"
                            onClick={() =>
                              setExpandedTopics((prev) => ({ ...prev, [topic.id]: !prev[topic.id] }))
                            }
                          >
                            {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            {isExpanded
                              ? t('收起成员卡表', 'Hide Member Cards')
                              : t(`展开成员卡表 (${active.length} 活 / ${inactive.length} 非活)`, `Expand Members (${active.length} / ${inactive.length})`)}
                          </button>

                          <div className="cockpit-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setStudioLinkedTopic({
                                  id: topic.id,
                                  title: topic.title,
                                  chainPrefix: chainPrefix || undefined,
                                  consensusSummary: summaryText || undefined,
                                });
                                setStudioOpen(true);
                              }}
                            >
                              <GitBranch size={12} /> {t('专题工作室', 'Studio')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={!topic.editableSummary}
                              onClick={() => {
                                draftVersions.current[topic.id] = topic.expectedTargetSha256 || '';
                                setTopicDrafts((prev) => ({
                                  ...prev,
                                  [topic.id]: summaryText,
                                }));
                                setEditingTopicId(topic.id);
                              }}
                            >
                              <Edit3 size={12} /> {t('编辑摘要', 'Edit')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={isSynth || !topic.editableSummary}
                              onClick={() => handleSynthesizeTopic(topic)}
                            >
                              {isSynth ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}{' '}
                              {isSynth ? t('AI 起草中...', 'Drafting...') : t('AI 起草共识摘要', 'AI Draft Consensus')}
                            </button>
                          </div>
                        </div>

                        {/* 可展开的活跃/非活跃成员表 + 关联方法论/冲突 */}
                        {isExpanded && (
                          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 12 }}>
                            <div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--emerald)', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                                <CheckCircle2 size={13} />
                                {t(`活跃认知卡（${active.length} 张 · 点击跳转）`, `Active Cognition Cards (${active.length})`)}
                              </div>
                              {active.length === 0 ? (
                                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('暂无活跃成员卡', 'No active cards')}</div>
                              ) : (
                                <div style={{ maxHeight: 240, overflowY: 'auto', overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 4 }}>
                                  <table className="cockpit-table">
                                    <thead>
                                      <tr>
                                        <th style={{ width: 70 }}>{t('卡号', 'ID')}</th>
                                        <th style={{ width: 54 }}>{t('证据', 'Grd')}</th>
                                        <th style={{ width: 92 }}>{t('更新日', 'Updated')}</th>
                                        <th>{t('标题', 'Title')}</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {active.map((m) => {
                                        const grade = m.primaryGrade || m.primary_grade || '-';
                                        const upd = m.updatedAt || m.updated_at || m.ingestedAt || m.ingested_at || '-';
                                        return (
                                          <tr
                                            key={m.id}
                                            className="clickable"
                                            onClick={() => jumpToCardById(m.cardId || m.id)}
                                          >
                                            <td className="mono" style={{ fontWeight: 700, color: 'var(--teal)' }}>
                                              {m.id}
                                            </td>
                                            <td>
                                              <span className="cockpit-status mono" style={{ fontSize: 11, color: gradeColor(grade) }}>
                                                <span className={`cockpit-dot ${gradeDotClass(grade)}`} />
                                                {grade}
                                              </span>
                                            </td>
                                            <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                              {upd}
                                            </td>
                                            <td style={{ fontSize: 12 }}>{m.title}</td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>

                            {inactive.length > 0 && (
                              <div>
                                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--crimson)', marginBottom: 5 }}>
                                  {t(`已替代 / 部分证伪 / 归档卡（${inactive.length} 张）`, `Inactive / Superseded / Falsified (${inactive.length})`)}
                                </div>
                                <div className="cockpit-ledger-list" style={{ borderTop: '1px solid var(--border)' }}>
                                  {inactive.map((m) => {
                                    const dotCls =
                                      m.status === 'partially_falsified'
                                        ? 'cockpit-dot-crimson'
                                        : m.status === 'superseded'
                                        ? 'cockpit-dot-amber'
                                        : 'cockpit-dot-muted';
                                    const statusColor =
                                      m.status === 'partially_falsified'
                                        ? 'var(--crimson)'
                                        : m.status === 'superseded'
                                        ? 'var(--amber)'
                                        : 'var(--text-muted)';
                                    return (
                                      <button
                                        key={m.id}
                                        type="button"
                                        onClick={() => jumpToCardById(m.cardId || m.id)}
                                        style={{
                                          textAlign: 'left',
                                          padding: '7px 4px',
                                          background: 'transparent',
                                          border: 'none',
                                          borderBottom: '1px solid var(--border)',
                                          cursor: 'pointer',
                                          display: 'flex',
                                          alignItems: 'center',
                                          gap: 8,
                                          fontSize: 12,
                                          width: '100%',
                                          minWidth: 0,
                                        }}
                                      >
                                        <span className={`cockpit-dot ${dotCls}`} />
                                        <span className="mono" style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', flexShrink: 0 }}>
                                          {m.id}
                                        </span>
                                        <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: statusColor, flexShrink: 0 }}>
                                          {m.status}
                                        </span>
                                        <span style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>
                                          {m.title}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            )}

                            {(topic.linkedDisagreements?.length || 0) > 0 && (
                              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                                <strong>{t('卡间分歧', 'Disagreements')}</strong>
                                {topic.linkedDisagreements?.map(d => (
                                  <button type="button" key={d.id} className="ref-chip"
                                    onClick={() => onOpenEntity(parseKbIdToEntityRef(d.id))}>
                                    {d.id}{d.title ? ' · ' + d.title.slice(0,16) : ''}
                                  </button>
                                ))}
                              </div>
                            )}
                            {((topic.linkedMethods?.length || 0) > 0 || (topic.linkedConflicts?.length || 0) > 0) && (
                              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', paddingTop: 4 }}>
                                {(topic.linkedMethods || []).map((lm, i) => {
                                  const rawId = lm.id || lm.target_id || '';
                                  if (!rawId) return null;
                                  return (
                                    <button
                                      key={`lm-${rawId}-${i}`}
                                      type="button"
                                      className="ref-chip ref-chip-method"
                                      onClick={() => onOpenEntity(parseKbIdToEntityRef(rawId, 'methodology'))}
                                    >
                                      {rawId}{lm.title ? ` · ${lm.title.slice(0, 14)}` : ''}
                                    </button>
                                  );
                                })}
                                {(topic.linkedConflicts || []).map((cf, i) => {
                                  const rawId = cf.id || cf.target_id || '';
                                  if (!rawId) return null;
                                  return (
                                    <button
                                      key={`lcf-${rawId}-${i}`}
                                      type="button"
                                      className="ref-chip ref-chip-conflict"
                                      title={cf.currentDecision || cf.title}
                                      onClick={() => onOpenEntity(parseKbIdToEntityRef(rawId, 'conflict'))}
                                    >
                                      {rawId}{cf.title ? ` · ${cf.title.slice(0, 16)}` : ''}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 子视图 2：研究观点归档本地阅读器 */}
      {subView === 'archives' && (
        <div className="split-workbench">
          <div className="list-pane">
            <div className="list-pane-header">
              <div style={{ fontWeight: 700, fontSize: 13 }}>
                {t(`研究观点归档专题（${cognition.researchArchives.length} 篇）`, `Research Archives (${cognition.researchArchives.length})`)}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t(
                  '收到的材料先辨析来源、口径与关键判断后归档，支持在工作台内直接全文研读',
                  'Materials are audited for source, scope, and thesis before archiving for full-text study'
                )}
              </div>
            </div>
            <div className="list-pane-scroll">
              {cognition.researchArchives.map((arch) => (
                <button
                  key={arch.relativePath}
                  type="button"
                  className={`list-card ${selectedArchivePath === arch.relativePath ? 'selected-teal' : ''}`}
                  onClick={() => setSelectedArchivePath(arch.relativePath)}
                >
                  <div className="list-card-top">
                    <span className="cockpit-feed-id" style={{ color: 'var(--teal)' }}>{arch.date}</span>
                    {!arch.exists && (
                      <span className="cockpit-status cockpit-status-crimson" style={{ fontSize: 11 }}>
                        <span className="cockpit-dot cockpit-dot-crimson" />{t('文件缺失', 'Missing')}
                      </span>
                    )}
                  </div>
                  <div className="list-card-title">{arch.title}</div>
                  <div className="list-card-sub">{arch.summary}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="detail-pane">
            <div className="panel panel-pad detail-centered-doc">
              {archiveLoading ? (
                <div className="empty-state">{t('正在读取归档专题 Markdown...', 'Loading archived Markdown...')}</div>
              ) : (
                <MarkdownBlock content={archiveContent} onOpenEntity={onOpenEntity} />
              )}
            </div>
          </div>
        </div>
      )}

      {/* 子视图 3：批次更新日志 */}
      {subView === 'logs' && (
        <div className="scroll-page">
          <div className="logs-grid">
            {[...cognition.updateLogs].reverse().map((log, idx) => (
              <div key={idx} className="panel panel-pad">
                <h3 style={{ margin: '0 0 8px', fontSize: 15, color: 'var(--teal)' }}>{log.title}</h3>
                <MarkdownBlock content={log.content} onOpenEntity={onOpenEntity} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 弹窗 1：新建产业认知卡 */}
      {showCreate && (
        <div className="modal-backdrop" onClick={() => setShowCreate(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                {t('新建产业认知卡 · 自动分配', 'New Cognition Card · Auto ID')}{' '}
                <span className="mono" style={{ color: 'var(--teal)' }}>
                  {t(`认知卡 ${cognition.stats.nextCardId}`, `C:${cognition.stats.nextCardId}`)}
                </span>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCreate(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">
                  {t('主题标题（核心量化结论一目了然）', 'Title (clear quantified takeaway)')}<span className="field-req">*</span>
                </label>
                <input
                  className="input"
                  placeholder={t('例：某细分产业链产能与订单实证：2027年缺口XX%', 'e.g. Sub-sector capacity & order evidence: XX% gap in 2027')}
                  value={createForm.title}
                  onChange={(e) => setCreateForm({ ...createForm, title: e.target.value })}
                />
              </div>
              <div className="grid-3">
                <div className="field-group">
                  <label className="field-label">{t('编目归属标注', 'Category Tag')}</label>
                  <input className="input" value={createForm.categoryTag} onChange={(e) => setCreateForm({ ...createForm, categoryTag: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">
                    {t('证据等级（铁律①必填 A/B/C）', 'Evidence Grade (A/B/C required)')}<span className="field-req">*</span>
                  </label>
                  <input className="input" placeholder="A / B / C" value={createForm.evidenceLevel} onChange={(e) => setCreateForm({ ...createForm, evidenceLevel: e.target.value })} />
                  <label className="field-label">{t('审核依据', 'Evidence basis')}</label>
                  <input className="input" value={createForm.evidenceBasis} onChange={(e) => setCreateForm({ ...createForm, evidenceBasis: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('置信度', 'Confidence')}</label>
                  <input className="input" value={createForm.confidence} onChange={(e) => setCreateForm({ ...createForm, confidence: e.target.value })} />
                </div>
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">{t('批次名称', 'Batch Name')}</label>
                  <input className="input" value={createForm.batchName} onChange={(e) => setCreateForm({ ...createForm, batchName: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('可选：新开批次 H1 标题（留空接在末尾）', 'Optional: New Batch H1 Heading')}</label>
                  <input
                    className="input"
                    placeholder={t('例：第十八批入库（2026-11-24，XXX专题）', 'e.g. Batch 18 (2026-11-24, Topic)')}
                    value={createForm.newBatchTitle}
                    onChange={(e) => setCreateForm({ ...createForm, newBatchTitle: e.target.value })}
                  />
                </div>
              </div>
              <div className="field-group">
                <label className="field-label" style={{ color: 'var(--emerald)' }}>
                  {t('客观事实 / 要点（严格不含主观映射）', 'Objective Facts / Key Data (strictly factual)')}<span className="field-req">*</span>
                </label>
                <textarea className="textarea" style={{ minHeight: 96 }} value={createForm.facts} onChange={(e) => setCreateForm({ ...createForm, facts: e.target.value })} />
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label" style={{ color: 'var(--navy)' }}>{t('产业含义（分析）', 'Industry Implications (Analysis)')}</label>
                  <textarea className="textarea" value={createForm.industryImplications} onChange={(e) => setCreateForm({ ...createForm, industryImplications: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label" style={{ color: 'var(--teal)' }}>{t('A 股映射（分析，具体标的与逻辑）', 'Equity Mapping (Tickers & Thesis)')}</label>
                  <textarea className="textarea" value={createForm.aShareMapping} onChange={(e) => setCreateForm({ ...createForm, aShareMapping: e.target.value })} />
                </div>
              </div>
              <div className="field-group">
                <label className="field-label" style={{ color: 'var(--crimson)' }}>
                  {t('失效 / 更新条件（铁律②必填）', 'Invalidation / Update Trigger (Required)')}<span className="field-req">*</span>
                </label>
                <textarea className="textarea" style={{ minHeight: 68 }} value={createForm.invalidationConditions} onChange={(e) => setCreateForm({ ...createForm, invalidationConditions: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">
                  {t('原始来源（报告名+机构+日期+页码）', 'Original Source (Report + Broker + Date + Page)')}<span className="field-req">*</span>
                </label>
                <input className="input" value={createForm.source} onChange={(e) => setCreateForm({ ...createForm, source: e.target.value })} />
              </div>
              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">{t('关联方法论卡号（逗号或顿号分隔）', 'Linked Method IDs (comma-separated)')}</label>
                  <input className="input" placeholder={t('例：177、212、213', 'e.g. 177, 212, 213')} value={createForm.relatedMethodIds} onChange={(e) => setCreateForm({ ...createForm, relatedMethodIds: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('关联认知卡号（三位数字，逗号分隔）', 'Linked Cognition IDs (3-digit, comma-separated)')}</label>
                  <input className="input" placeholder={t('例：044, 135, 138', 'e.g. 044, 135, 138')} value={createForm.relatedCognitionIds} onChange={(e) => setCreateForm({ ...createForm, relatedCognitionIds: e.target.value })} />
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowCreate(false)}>{t('取消', 'Cancel')}</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation('cognition.createCard', createForm, () => {
                    setShowCreate(false);
                    setCreateForm(cognitionDraft());
                    setSelectedCardId(cognition.stats.nextCardId);
                  })
                }
              >
                {t('预览变更 Diff（进入确认门）', 'Preview Diff & Confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 2：追加增订 */}
      {showAmend && selectedCard && (
        <div className="modal-backdrop" onClick={() => setShowAmend(false)}>
          <div className="modal-box" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                {t(`追加增订 → 认知卡 ${selectedCard.id}（不覆盖原数据）`, `Append Amendment → C:${selectedCard.id} (Non-Destructive)`)}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAmend(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">{t('增订批次/来源标注', 'Amendment Batch / Source Tag')}</label>
                <input className="input" value={amendForm.batchNote} onChange={(e) => setAmendForm({ ...amendForm, batchNote: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">
                  {t('新增事实或跨源互证内容', 'New Facts or Cross-Source Verification')} <span className="field-req">*</span>
                </label>
                <textarea className="textarea" style={{ minHeight: 130 }} value={amendForm.content} onChange={(e) => setAmendForm({ ...amendForm, content: e.target.value })} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowAmend(false)}>{t('取消', 'Cancel')}</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation('cognition.appendAmendment', { cardId: selectedCard.id, ...amendForm }, () => setShowAmend(false))
                }
              >
                {t('预览变更 Diff', 'Preview Diff')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 3：标记覆盖/部分证伪/归档（不删除历史） */}
      {showStatus && selectedCard && (
        <div className="modal-backdrop" onClick={() => setShowStatus(false)}>
          <div className="modal-box" style={{ maxWidth: 580 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 7 }}>
                <Archive size={16} />{' '}
                {t(
                  `更新认知卡 ${selectedCard.id} 生命周期状态（契约：不删除历史）`,
                  `Update Lifecycle Status for C:${selectedCard.id} (History Preserved)`
                )}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowStatus(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">{t('状态类型', 'Status Type')}</label>
                <select className="select" value={statusForm.statusType} onChange={(e) => setStatusForm({ ...statusForm, statusType: e.target.value })}>
                  <option value="updated">{t('被新事实覆盖 → 标记【已更新→卡号X】', 'Superseded by new facts → Mark [Updated → Card X]')}</option>
                  <option value="falsified">{t('新证据证伪 → 标记【⚠️部分证伪】', 'Falsified by new evidence → Mark [Partially Falsified]')}</option>
                  <option value="archived">{t('事件过期 → 标记【整卡归档】', 'Event expired → Mark [Archived]')}</option>
                </select>
              </div>
              {statusForm.statusType === 'updated' && (
                <div className="field-group">
                  <label className="field-label">{t('替代的新认知卡编号（3位数字）', 'Superseding Card ID (3 digits)')}</label>
                  <input className="input" placeholder={t('例：138', 'e.g. 138')} value={statusForm.targetCardId} onChange={(e) => setStatusForm({ ...statusForm, targetCardId: e.target.value })} />
                </div>
              )}
              <div className="field-group">
                <label className="field-label">{t('状态变更依据与说明', 'Status Change Rationale')}</label>
                <textarea className="textarea" placeholder={t('注明新事实来源、时间边界与替代说明...', 'Cite new fact source, date boundary, and transition notes...')} value={statusForm.statusDetail} onChange={(e) => setStatusForm({ ...statusForm, statusDetail: e.target.value })} />
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowStatus(false)}>{t('取消', 'Cancel')}</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation('cognition.markStatus', { cardId: selectedCard.id, ...statusForm }, () => setShowStatus(false))
                }
              >
                {t('预览变更 Diff', 'Preview Diff')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 弹窗 4：原文编辑 */}
      {showRawEdit && (rawForm.cardId || selectedCard) && (() => {
        const editingCardId = rawForm.cardId || selectedCard?.id || '';
        return (
        <div className="modal-backdrop" onClick={() => setShowRawEdit(false)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 7 }}>
                <Code2 size={16} /> {t(`原文编辑 · 认知卡 ${editingCardId}`, `Edit Raw Markdown · C:${editingCardId}`)}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowRawEdit(false)}><X size={16} /></button>
            </div>
            <div className="modal-body">
              <div className="field-group">
                <label className="field-label">{t('修订说明', 'Edit Summary')}</label>
                <input className="input" value={rawForm.summary} onChange={(e) => setRawForm({ ...rawForm, summary: e.target.value })} />
              </div>
              <div className="field-group">
                <label className="field-label">
                  {isKbV2 ? t('完整原件。请只改正文，保留头部、章节标题及历史留档。', 'Edit the body only. Preserve metadata, headings and history.') : t(`Markdown 正文（保留首行 ## 认知卡 ${editingCardId}）`, `Markdown Body (keep first heading ## 认知卡 ${editingCardId})`)}
                </label>
                <textarea className="textarea textarea-mono" style={{ minHeight: 320 }} value={rawForm.rawMarkdown} onChange={(e) => setRawForm({ ...rawForm, rawMarkdown: e.target.value })} />
                {isKbV2 && <details>
                  <summary>{t('单独调整证据主等级', 'Change primary grade separately')}</summary>
                  <select className="input" value={gradeChange.primaryGrade} onChange={e => setGradeChange({ ...gradeChange, primaryGrade: e.target.value })}>
                    <option value="">{t('选择新等级', 'Select a new grade')}</option>
                    {['A','B','C'].map(grade => <option key={grade}>{grade}</option>)}
                  </select>
                  <input className="input" placeholder={t('必填审核依据', 'Required approval basis')} value={gradeChange.reason} onChange={e => setGradeChange({ ...gradeChange, reason: e.target.value })} />
                  <button type="button" className="btn" disabled={!gradeChange.reason.trim() || !gradeChange.primaryGrade}
                    onClick={() => onRequestMutation('cognition.changeGrade', { cardId: editingCardId, expectedTargetSha256: rawForm.expectedTargetSha256,
                      ...gradeChange, humanOverrideConfirmed: true }, () => setShowRawEdit(false))}>{t('仅预览改级', 'Preview grade change only')}</button>
                </details>}
              </div>
            </div>
            <div className="modal-footer">
              <button type="button" className="btn" onClick={() => setShowRawEdit(false)}>{t('取消', 'Cancel')}</button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  onRequestMutation(
                    'cognition.editCardRaw',
                    { cardId: editingCardId, summary: rawForm.summary, rawMarkdown: rawForm.rawMarkdown, expectedTargetSha256: rawForm.expectedTargetSha256 },
                    () => setShowRawEdit(false)
                  )
                }
              >
                {t('预览变更 Diff', 'Preview Diff')}
              </button>
            </div>
          </div>
        </div>
        );
      })()}
      {/* 弹窗 5：AI 研报/文档/语音转化入库 */}
      {studioStockQuery && (
        <div className="modal-backdrop" onClick={() => setStudioStockQuery(null)}>
          <div
            className="modal-box"
            style={{ maxWidth: 1080, width: '94vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 7 }}>
                <FileText size={16} color="var(--teal)" />
                <span>
                  {studioStockQuery.initialView === 'peers'
                    ? `${t('产业链环节同行对照', 'Peer Fundamentals Comparison')} — ${studioStockQuery.name || studioStockQuery.code} (${studioStockQuery.initialPeers?.length || 0} ${t('家', 'peers')})`
                    : `${t('公司年报与基本面穿透', 'Company Fundamentals & Annual Report')} — ${studioStockQuery.name || studioStockQuery.code} (${studioStockQuery.code})`}
                </span>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setStudioStockQuery(null)}>
                <X size={14} />
              </button>
            </div>
            <div style={{ overflowY: 'auto', padding: '12px 16px', flex: 1 }}>
              <CompanyResearchTab
                query={studioStockQuery.code}
                initialView={studioStockQuery.initialView}
                initialPeers={studioStockQuery.initialPeers}
              />
            </div>
          </div>
        </div>
      )}
      <AiIngestionModal
        open={showAiIngest}
        targetLibrary="cognition"
        initialMode={ingestInitialMode}
        aiConfig={aiConfig}
        recentIngestJob={recentIngestJob}
        onJobStarted={onJobStarted}
        onJobFinished={onJobFinished}
        onClose={() => setShowAiIngest(false)}
        onOpenAiSettings={onOpenAiSettings}
        onFillNewCardForm={(card) => {
          setCreateForm(cognitionDraft(card));
          setShowCreate(true);
          onToast(
            t(
              '已将 AI 解析的认知候选卡填入「新建产业认知卡」表单，可微调后提交确认门！',
              'AI-extracted draft populated into "New Cognition Card" form. Review and preview Diff to commit.'
            )
          );
        }}
        onRequestMutation={onRequestMutation}
        onToast={onToast}
      />
    </div>
  );
};
