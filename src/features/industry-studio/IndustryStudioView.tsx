import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ModuleHelp } from '../../components/ModuleHelp';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  FileCode2,
  FileSearch,
  FileUp,
  Flame,
  FolderPlus,
  GitBranch,
  GitCompareArrows,
  Layers,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  industryStudioApi,
  isDocxFileLike,
  isImageFileLike,
  isPdfFileLike,
  isStudioConflictError,
  parsePageRangeSpec,
  readFileAsBase64,
  readFileAsText,
} from './api';
import { CatalystMatrixPanel } from './CatalystMatrixPanel';
import { ChainImageGalleryPanel } from './ChainImageGalleryPanel';
import { SupplyDemandEditorPanel } from './SupplyDemandEditorPanel';
import {
  MERGE_SECTION_LABELS,
  SOURCE_KIND_LABELS,
  canonicalTicker,
  getMergeSectionLabel,
  getSourceKindLabel,
} from './types';
import { useI18n } from '../../i18n';
import type {
  AuditIssue,
  ChainImageAsset,
  ChainNode,
  IndustryStudioProject,
  IndustryStudioSummary,
  IndustryStudioViewProps,
  IngestMode,
  MergeDecision,
  MergeProposal,
  PromotePreviewResponse,
  ScanPdfExtracted,
  SourceKind,
  StudioTabKey,
  SupplyDemandSheet,
  CatalystCard,
} from './types';
import './styles.css';

export type { IndustryStudioViewProps } from './types';

export interface IndustryStudioLauncherBarProps {
  linkedTopic?: { id: string; title: string; chainPrefix?: string; consensusSummary?: string } | null;
  studioCount?: number;
  onOpenStudio: (studioId?: string | null) => void;
}

export const IndustryStudioLauncherBar: React.FC<IndustryStudioLauncherBarProps> = ({
  linkedTopic,
  studioCount,
  onOpenStudio,
}) => {
  const { t } = useI18n();
  return (
    <div className="istudio-launcher-bar">
      <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
        <Layers size={16} color="var(--teal)" />
        <div>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
            {t('产业链深度工作台（Industry Studio）', 'Industry Research Studio')}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {t(
              '原图画廊 · 利润分配排序 · Fact/Forecast 物理隔离 · 五类催化矩阵 · Diff 安全回写知识库',
              'Image Gallery · Profit Capture Ranking · Fact/Forecast Isolation · 5-Type Catalysts · Safe Diff Sync'
            )}
          </div>
        </div>
        {typeof studioCount === 'number' && (
          <span className="istudio-badge istudio-badge-teal">
            {t(`已有 ${studioCount} 个专题`, `${studioCount} Topics`)}
          </span>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
        {linkedTopic && (
          <button
            type="button"
            className="istudio-btn istudio-btn-teal"
            onClick={() => onOpenStudio(null)}
          >
            <Sparkles size={13} />{' '}
            {t(`从「${linkedTopic.title}」进入工作台`, `Open from "${linkedTopic.title}"`)}
          </button>
        )}
        <button
          type="button"
          className="istudio-btn istudio-btn-primary"
          onClick={() => onOpenStudio(null)}
        >
          <GitBranch size={13} /> {t('打开产业链深度工作台', 'Open Industry Studio')}
        </button>
      </div>
    </div>
  );
};

function formatVisualCategory(category: string, lang: 'zh' | 'en'): string {
  if (category === 'industry_chain') return lang === 'en' ? 'Chain Map' : '产业链图';
  if (category === 'scanned_page') return lang === 'en' ? 'Scanned' : '扫描页';
  if (category === 'vector_diagram') return lang === 'en' ? 'Diagram' : '矢量框图';
  return lang === 'en' ? 'Chart Page' : '图表页';
}

function formatReadableValue(val: unknown, lang: 'zh' | 'en' = 'zh'): string {
  if (val === null || val === undefined) return lang === 'en' ? '(empty)' : '（空）';
  if (typeof val === 'string') return val || (lang === 'en' ? '(empty string)' : '（空字符串）');
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function buildSafeDefaultMergeDecisions(
  proposal: MergeProposal
): Partial<Record<string, MergeDecision>> {
  const defaults: Partial<Record<string, MergeDecision>> = {};
  for (const item of proposal.items || []) {
    if (item.conflictWithManualLock) {
      defaults[item.itemId] = 'keep_manual';
    } else if (item.action === 'add') {
      defaults[item.itemId] = 'apply';
    }
    // Non-conflict 'update' items stay undefined until the user explicitly decides.
  }
  return defaults;
}

function extractCandidateFactKey(
  candidate: Record<string, unknown>,
  knownFactKeys: Set<string>
): string | null {
  if (typeof candidate.factKey === 'string' && knownFactKeys.has(candidate.factKey)) {
    return candidate.factKey;
  }
  if (
    (candidate.factSide === 'demand' || candidate.factSide === 'supply') &&
    typeof candidate.factId === 'string'
  ) {
    const composed = `${candidate.factSide}:${candidate.factId}`;
    if (knownFactKeys.has(composed)) return composed;
  }
  for (const key of ['factId', 'sourceFactId', 'id']) {
    const val = candidate[key];
    if (typeof val === 'string' && knownFactKeys.has(val)) return val;
  }
  return null;
}

function resolveAuditJumpTarget(issue: AuditIssue): { targetKey: string; bareId?: string } {
  const rawId = issue.targetId?.trim();
  if (rawId) {
    if (rawId.startsWith('demand:') || rawId.startsWith('supply:')) {
      return { targetKey: rawId, bareId: rawId.slice(rawId.indexOf(':') + 1) };
    }
    if (issue.targetTab === 'sheet') {
      if (issue.id.includes('-demand-')) {
        return { targetKey: `demand:${rawId}`, bareId: rawId };
      }
      if (issue.id.includes('-supply-')) {
        return { targetKey: `supply:${rawId}`, bareId: rawId };
      }
    }
    return { targetKey: rawId, bareId: rawId };
  }
  return { targetKey: issue.code };
}

function normalizeFactIdsKey(ids: string[]): string {
  return [...new Set(ids)].sort().join('|');
}

export const IndustryStudioView: React.FC<IndustryStudioViewProps> = ({
  isActive = true,
  initialStudioId = null,
  initialLinkedTopic = null,
  aiProviders = [],
  defaultProvider,
  onClose,
  onDirtyChange,
  onOpenEntity,
  onComparePeers,
  onPromoteFactsToCognition,
  onTopicsChanged,
  onToast,
}) => {
  const { lang, t } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  // --- Studio List & Active Project ---
  const [summaries, setSummaries] = useState<IndustryStudioSummary[]>([]);
  const [project, setProject] = useState<IndustryStudioProject | null>(null);
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [loadingProject, setLoadingProject] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // --- Dirty & Concurrency Guard Refs ---
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const localEditVersionRef = useRef<number>(0);
  const activeProjectIdRef = useRef<string | null>(null);
  const isDirtyRef = useRef<boolean>(false);
  const onDirtyChangeRef = useRef<IndustryStudioViewProps['onDirtyChange']>(onDirtyChange);
  const openSeqRef = useRef<number>(0);
  const scanDocSeqRef = useRef<number>(0);
  const promotePreviewSeqRef = useRef<number>(0);

  // --- Tabs & Selection ---
  const [activeTab, setActiveTab] = useState<StudioTabKey>('chain');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [filterImagesByNode, setFilterImagesByNode] = useState<boolean>(false);
  const [highlightTargetId, setHighlightTargetId] = useState<string | null>(null);
  const [catalystResetNonce, setCatalystResetNonce] = useState<number>(0);
  const [pendingAuditJump, setPendingAuditJump] = useState<{
    tab: StudioTabKey;
    targetKey: string;
    bareId?: string;
    nonce: number;
  } | null>(null);

  // --- Create New Studio Modal ---
  const [createModalOpen, setCreateModalOpen] = useState<boolean>(false);
  const [newTitle, setNewTitle] = useState<string>('');
  const [newChainPrefix, setNewChainPrefix] = useState<string>('');
  const [newLinkedTopicId, setNewLinkedTopicId] = useState<string | null>(null);
  const [newInitialMarkdown, setNewInitialMarkdown] = useState<string>('');
  const [creating, setCreating] = useState<boolean>(false);

  // --- Material Ingestion Bar State ---
  const ingestFileRef = useRef<HTMLInputElement | null>(null);
  const [ingestExpanded, setIngestExpanded] = useState<boolean>(true);
  const [ingestMode, setIngestMode] = useState<IngestMode>('both');
  const [sourceKind, setSourceKind] = useState<SourceKind>('sellside_report');
  const [selectedProvider, setSelectedProvider] = useState<string>(() => {
    if (defaultProvider) return defaultProvider;
    const ready = aiProviders.find((p) => p.ready);
    return ready?.id || aiProviders[0]?.id || '';
  });
  const [sourceName, setSourceName] = useState<string>('');
  const [sourceText, setSourceText] = useState<string>('');
  const [ingestHint, setIngestHint] = useState<string>('');
  const [scannedPdf, setScannedPdf] = useState<ScanPdfExtracted | null>(null);
  const [selectedVisionPages, setSelectedVisionPages] = useState<number[]>([]);
  const [manualPageSpec, setManualPageSpec] = useState<string>('');
  const [scanningDoc, setScanningDoc] = useState<boolean>(false);
  const [extracting, setExtracting] = useState<boolean>(false);
  const [uploadingImage, setUploadingImage] = useState<boolean>(false);
  const [ingestDragOver, setIngestDragOver] = useState<boolean>(false);
  const [enrichingFundamentals, setEnrichingFundamentals] = useState<boolean>(false);

  // --- Pending Merge Review Modal ---
  const [mergeModalOpen, setMergeModalOpen] = useState<boolean>(false);
  const [activeProposalId, setActiveProposalId] = useState<string | null>(null);
  const [mergeReviewedUpdatedAt, setMergeReviewedUpdatedAt] = useState<string | null>(null);
  const [mergeDecisions, setMergeDecisions] = useState<Partial<Record<string, MergeDecision>>>({});
  const [applyingMerge, setApplyingMerge] = useState<boolean>(false);

  // --- Promote & Diff Preview Modal ---
  const [promoteModalOpen, setPromoteModalOpen] = useState<boolean>(false);
  const [promoteTarget, setPromoteTarget] = useState<'topic' | 'cognition_drafts'>('topic');
  const [promotePreviewData, setPromotePreviewData] = useState<PromotePreviewResponse | null>(null);
  const [promoteEditedMd, setPromoteEditedMd] = useState<string>('');
  const [promoteViewTab, setPromoteViewTab] = useState<'diff' | 'markdown'>('diff');
  const [selectedFactIds, setSelectedFactIds] = useState<string[]>([]);
  const [cognitionPreviewFactIdsKey, setCognitionPreviewFactIdsKey] = useState<string>('');
  const [promoteConflictNotice, setPromoteConflictNotice] = useState<string | null>(null);
  const [loadingPromote, setLoadingPromote] = useState<boolean>(false);
  const [committingPromote, setCommittingPromote] = useState<boolean>(false);

  // Keep concurrency refs & parent dirty notifier synchronized
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);

  useEffect(() => {
    isDirtyRef.current = isDirty;
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => {
    activeProjectIdRef.current = project?.id ?? null;
  }, [project?.id]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  // Keep defaultProvider synced if providers arrive asynchronously
  useEffect(() => {
    if (selectedProvider) return;
    if (defaultProvider) {
      setSelectedProvider(defaultProvider);
      return;
    }
    const ready = aiProviders.find((p) => p.ready);
    if (ready) setSelectedProvider(ready.id);
    else if (aiProviders[0]) setSelectedProvider(aiProviders[0].id);
  }, [aiProviders, defaultProvider, selectedProvider]);

  const refreshSummaries = useCallback(async (): Promise<IndustryStudioSummary[]> => {
    const res = await industryStudioApi.listProjects();
    const list = res.projects || [];
    setSummaries(list);
    return list;
  }, []);

  const openProjectById = useCallback(async (id: string) => {
    const seq = ++openSeqRef.current;
    scanDocSeqRef.current += 1;
    setScanningDoc(false);
    activeProjectIdRef.current = id;
    setLoadingProject(true);
    setLoadError(null);
    try {
      const res = await industryStudioApi.getProject(id);
      if (seq !== openSeqRef.current) return;
      const proj = res.project;
      activeProjectIdRef.current = proj.id;
      localEditVersionRef.current = 0;
      setProject(proj);
      setIsDirty(false);
      setSelectedNodeId(proj.chainNodes[0]?.id ?? null);
      setSelectedImageId(proj.chainImages[0]?.id ?? null);
      setFilterImagesByNode(false);
      setScannedPdf(null);
      setSelectedVisionPages([]);
      setManualPageSpec('');
      setIngestExpanded(proj.chainNodes.length === 0 && proj.catalysts.length === 0);
    } catch (err: unknown) {
      if (seq !== openSeqRef.current) return;
      const msg = err instanceof Error ? err.message : t('加载产业链工作台失败', 'Failed to load Industry Studio');
      setLoadError(msg);
      onToast(msg);
    } finally {
      if (seq === openSeqRef.current) {
        setLoadingProject(false);
      }
    }
  }, [onToast, t]);

  // Initial mount bootstrap
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingList(true);
      setLoadError(null);
      try {
        const list = await refreshSummaries();
        if (cancelled) return;

        if (initialStudioId) {
          await openProjectById(initialStudioId);
          return;
        }
        if (initialLinkedTopic) {
          const matched = list.find((s) => s.linkedTopicId === initialLinkedTopic.id);
          if (matched) {
            await openProjectById(matched.id);
            return;
          }
          // Pre-fill cold start creation fields for this linked topic
          setNewTitle(initialLinkedTopic.title);
          setNewChainPrefix(initialLinkedTopic.chainPrefix || '');
          setNewLinkedTopicId(initialLinkedTopic.id);
          setNewInitialMarkdown(initialLinkedTopic.consensusSummary || '');
          return;
        }
        if (list.length > 0) {
          await openProjectById(list[0].id);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : t('无法加载产业链工作台列表', 'Failed to load studio list');
          setLoadError(msg);
        }
      } finally {
        if (!cancelled) setLoadingList(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialStudioId, initialLinkedTopic, openProjectById, refreshSummaries, t]);

  // Helper: save current project to backend (guards against clobbering concurrent local edits)
  const saveCurrentProject = useCallback(
    async (silent = false): Promise<IndustryStudioProject | null> => {
      if (!project) return null;
      const sentId = project.id;
      const sentVersion = localEditVersionRef.current;
      setSaving(true);
      try {
        const res = await industryStudioApi.saveProject(sentId, project, true);
        if (activeProjectIdRef.current !== sentId) {
          return null;
        }
        if (localEditVersionRef.current > sentVersion) {
          setProject((prev) =>
            prev && prev.id === sentId
              ? {
                  ...prev,
                  updatedAt: res.project.updatedAt,
                  auditReport: res.project.auditReport,
                }
              : prev
          );
          void refreshSummaries();
          onToast(
            t(
              '已保存此前版本，但你在保存期间继续修改了本地内容，请再次保存（Ctrl+S）',
              'Saved earlier snapshot, but local edits occurred while saving — please press Ctrl+S again'
            )
          );
          return null;
        }
        setProject(res.project);
        setIsDirty(false);
        void refreshSummaries();
        if (!silent) {
          onToast(t('已保存人工修改并重新执行买方风控审计', 'Saved manual edits and re-ran buy-side risk audit'));
        }
        return res.project;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : t('保存失败', 'Save failed');
        onToast(t(`保存失败：${msg}`, `Save failed: ${msg}`));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [project, refreshSummaries, onToast, t]
  );

  // Global Ctrl+S shortcut (strictly gated when hidden or inactive so it never hijacks other tabs)
  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  useEffect(() => {
    if (isActive === false) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isActiveRef.current === false) return;
      const rootEl = rootRef.current;
      if (!rootEl || rootEl.offsetParent === null) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (project && !saving) {
          void saveCurrentProject(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, project, saving, saveCurrentProject]);

  // Helper: ensure latest edits are persisted before server-side operations
  const ensureSavedBeforeServerOp = useCallback(async (): Promise<IndustryStudioProject | null> => {
    if (!project) return null;
    if (!isDirty) return project;
    return saveCurrentProject(true);
  }, [project, isDirty, saveCurrentProject]);

  // --- Create & Delete Project ---
  const handleCreateProject = async (opts?: {
    title: string;
    chainPrefix?: string;
    linkedTopicId?: string | null;
    initialMarkdown?: string;
  }) => {
    const title = (opts ? opts.title : newTitle).trim();
    if (!title) {
      onToast(t('请输入专题名称', 'Please enter a topic title'));
      return;
    }
    setCreating(true);
    try {
      const res = await industryStudioApi.createProject({
        title,
        chainPrefix: (opts ? opts.chainPrefix : newChainPrefix)?.trim() || undefined,
        linkedTopicId: opts ? opts.linkedTopicId : newLinkedTopicId,
        initialMarkdown: (opts ? opts.initialMarkdown : newInitialMarkdown)?.trim() || undefined,
      });
      scanDocSeqRef.current += 1;
      setScanningDoc(false);
      activeProjectIdRef.current = res.project.id;
      localEditVersionRef.current = 0;
      setProject(res.project);
      setIsDirty(false);
      setSelectedNodeId(res.project.chainNodes[0]?.id ?? null);
      setSelectedImageId(res.project.chainImages[0]?.id ?? null);
      setCreateModalOpen(false);
      setIngestExpanded(true);
      await refreshSummaries();
      onToast(t(`已创建产业链工作台「${res.project.title}」`, `Created Industry Studio "${res.project.title}"`));
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : t('创建工作台失败', 'Failed to create studio'));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteCurrentProject = async () => {
    if (!project) return;
    if (
      !window.confirm(
        t(
          `确认删除整个产业链工作台「${project.title}」及其原图资产？此操作不可撤销。`,
          `Delete entire Industry Studio "${project.title}" and all its image assets? This cannot be undone.`
        )
      )
    ) {
      return;
    }
    try {
      await industryStudioApi.deleteProject(project.id);
      onToast(t(`已删除工作台「${project.title}」`, `Deleted studio "${project.title}"`));
      const nextList = await refreshSummaries();
      if (nextList.length > 0) {
        await openProjectById(nextList[0].id);
      } else {
        activeProjectIdRef.current = null;
        localEditVersionRef.current = 0;
        setProject(null);
        setIsDirty(false);
      }
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : t('删除工作台失败', 'Failed to delete studio'));
    }
  };

  // --- Local State Mutators (Always increment edit version + mark dirty) ---
  const patchLocalProject = useCallback(
    (updater: (prev: IndustryStudioProject) => IndustryStudioProject) => {
      localEditVersionRef.current += 1;
      setProject((prev) => (prev ? updater(prev) : prev));
      setIsDirty(true);
    },
    []
  );

  const handleUpdateImage = useCallback(
    (imageId: string, patch: Partial<ChainImageAsset>, explicitLockToggle = false) => {
      patchLocalProject((prev) => ({
        ...prev,
        chainImages: prev.chainImages.map((img) =>
          img.id === imageId
            ? {
                ...img,
                ...patch,
                editedBy: explicitLockToggle ? img.editedBy : 'user',
                manualLocked: explicitLockToggle ? Boolean(patch.manualLocked) : true,
              }
            : img
        ),
      }));
    },
    [patchLocalProject]
  );

  const handleMoveImage = useCallback(
    (imageId: string, direction: 'up' | 'down') => {
      patchLocalProject((prev) => {
        const sorted = [...prev.chainImages].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        const idx = sorted.findIndex((i) => i.id === imageId);
        if (idx < 0) return prev;
        const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
        if (swapIdx < 0 || swapIdx >= sorted.length) return prev;
        const tmp = sorted[idx];
        sorted[idx] = sorted[swapIdx];
        sorted[swapIdx] = tmp;
        const reordered = sorted.map((img, i) => ({
          ...img,
          sortOrder: i + 1,
          editedBy: 'user' as const,
          manualLocked: true,
        }));
        return { ...prev, chainImages: reordered };
      });
    },
    [patchLocalProject]
  );

  const handleUploadImage = useCallback(
    async (
      file: File,
      options: { title?: string; sourceCitation?: string; cutoffDate?: string; runVision: boolean }
    ) => {
      const saved = await ensureSavedBeforeServerOp();
      if (!saved) return;
      const sentId = saved.id;
      const sentVersion = localEditVersionRef.current;
      setUploadingImage(true);
      try {
        const base64 = await readFileAsBase64(file);
        const res = await industryStudioApi.uploadImage(sentId, {
          fileName: file.name,
          base64,
          mimeType: file.type || undefined,
          title: options.title,
          sourceCitation: options.sourceCitation,
          cutoffDate: options.cutoffDate,
          runVision: options.runVision,
          hint: ingestHint.trim() || undefined,
          provider: selectedProvider || undefined,
        });
        if (activeProjectIdRef.current !== sentId) return;
        if (localEditVersionRef.current > sentVersion) {
          setProject((prev) => {
            if (!prev || prev.id !== sentId) return prev;
            const exists = prev.chainImages.some((img) => img.id === res.image.id);
            return {
              ...prev,
              updatedAt: res.project.updatedAt,
              chainImages: exists ? prev.chainImages : [...prev.chainImages, res.image],
            };
          });
        } else {
          setProject(res.project);
          setIsDirty(false);
        }
        setSelectedImageId(res.image.id);
        setActiveTab('chain');
        void refreshSummaries();
        const warnText = res.warnings?.length ? t(`（提示：${res.warnings[0]}）`, ` (Note: ${res.warnings[0]})`) : '';
        onToast(
          t(
            `已上传原图「${res.image.title || res.image.fileName}」${warnText}`,
            `Uploaded image "${res.image.title || res.image.fileName}"${warnText}`
          )
        );
      } catch (err: unknown) {
        onToast(err instanceof Error ? err.message : t('上传原图失败', 'Failed to upload image'));
      } finally {
        setUploadingImage(false);
      }
    },
    [ensureSavedBeforeServerOp, ingestHint, selectedProvider, refreshSummaries, onToast, t]
  );

  const handleDeleteImage = useCallback(
    async (imageId: string) => {
      const saved = await ensureSavedBeforeServerOp();
      if (!saved) return;
      const sentId = saved.id;
      const sentVersion = localEditVersionRef.current;
      try {
        const res = await industryStudioApi.deleteImage(sentId, imageId);
        if (activeProjectIdRef.current !== sentId) return;
        if (localEditVersionRef.current > sentVersion) {
          setProject((prev) =>
            prev && prev.id === sentId
              ? {
                  ...prev,
                  updatedAt: res.project.updatedAt,
                  chainImages: prev.chainImages.filter((img) => img.id !== imageId),
                  chainNodes: prev.chainNodes.map((n) => ({
                    ...n,
                    linkedImageIds: (n.linkedImageIds || []).filter((id) => id !== imageId),
                  })),
                }
              : prev
          );
        } else {
          setProject(res.project);
          setIsDirty(false);
        }
        void refreshSummaries();
        onToast(t('已删除产业链原图', 'Deleted value-chain image'));
      } catch (err: unknown) {
        onToast(err instanceof Error ? err.message : t('删除原图失败', 'Failed to delete image'));
      }
    },
    [ensureSavedBeforeServerOp, refreshSummaries, onToast, t]
  );

  const handleChangeNodes = useCallback(
    (nextNodes: ChainNode[]) => {
      patchLocalProject((prev) => ({ ...prev, chainNodes: nextNodes }));
    },
    [patchLocalProject]
  );

  const handleChangeSheet = useCallback(
    (nextSheet: SupplyDemandSheet) => {
      patchLocalProject((prev) => ({ ...prev, supplyDemandSheet: nextSheet }));
    },
    [patchLocalProject]
  );

  const handleChangeCatalysts = useCallback(
    (nextCatalysts: CatalystCard[]) => {
      patchLocalProject((prev) => ({ ...prev, catalysts: nextCatalysts }));
    },
    [patchLocalProject]
  );

  const handleEnrichFundamentals = useCallback(
    async (tickers?: string[]) => {
      const saved = await ensureSavedBeforeServerOp();
      if (!saved) return;
      const sentId = saved.id;
      const sentVersion = localEditVersionRef.current;
      setEnrichingFundamentals(true);
      try {
        const res = await industryStudioApi.enrichFundamentals(sentId, tickers);
        if (activeProjectIdRef.current !== sentId) return;
        if (localEditVersionRef.current > sentVersion) {
          const snapByCode = new Map<string, ChainNode['tickers'][number]['fundamentalsSnapshot']>();
          for (const node of res.project.chainNodes || []) {
            for (const tk of node.tickers || []) {
              const canonKey = canonicalTicker(tk.code);
              if (canonKey && tk.fundamentalsSnapshot) {
                snapByCode.set(canonKey, tk.fundamentalsSnapshot);
              }
            }
          }
          setProject((prev) =>
            prev && prev.id === sentId
              ? {
                  ...prev,
                  updatedAt: res.project.updatedAt,
                  chainNodes: prev.chainNodes.map((node) => ({
                    ...node,
                    tickers: (node.tickers || []).map((tk) => {
                      const nextSnap = snapByCode.get(canonicalTicker(tk.code));
                      return nextSnap ? { ...tk, fundamentalsSnapshot: nextSnap } : tk;
                    }),
                  })),
                }
              : prev
          );
        } else {
          setProject(res.project);
          setIsDirty(false);
        }
        void refreshSummaries();
        const errSuffix =
          res.errors && res.errors.length > 0
            ? t(`，${res.errors.length} 只标的部分字段暂缺`, ` (${res.errors.length} partial)`)
            : '';
        onToast(
          t(
            `已回填 ${res.enrichedCount} 只核心标的年报指标${errSuffix}`,
            `Enriched annual metrics for ${res.enrichedCount} core tickers${errSuffix}`
          )
        );
      } catch (err: unknown) {
        onToast(err instanceof Error ? err.message : t('回填年报指标失败', 'Failed to enrich annual metrics'));
      } finally {
        setEnrichingFundamentals(false);
      }
    },
    [ensureSavedBeforeServerOp, refreshSummaries, onToast, t]
  );

  // --- Material Ingestion File / Paste Handling ---
  const handleIngestFile = async (file: File) => {
    if (!project) return;
    if (isImageFileLike(file)) {
      await handleUploadImage(file, {
        title: file.name.replace(/\.[^.]+$/, ''),
        runVision: true,
      });
      return;
    }

    if (isPdfFileLike(file) || isDocxFileLike(file)) {
      const saved = await ensureSavedBeforeServerOp();
      if (!saved) return;
      const requestProjectId = saved.id;
      const scanSeq = ++scanDocSeqRef.current;
      setScanningDoc(true);
      try {
        const base64 = await readFileAsBase64(file);
        if (activeProjectIdRef.current !== requestProjectId || scanSeq !== scanDocSeqRef.current) return;
        const res = await industryStudioApi.scanPdf(requestProjectId, {
          fileName: file.name,
          base64,
          maxScanPages: 45,
        });
        if (activeProjectIdRef.current !== requestProjectId || scanSeq !== scanDocSeqRef.current) return;
        const ext = res.extracted;
        setSourceName(ext.fileName || file.name);
        setSourceText(ext.text || '');
        if (isPdfFileLike(file)) {
          setScannedPdf(ext);
          const vs = ext.visualScan;
          const initialPages =
            vs?.chainPages && vs.chainPages.length > 0
              ? vs.chainPages.slice(0, 8)
              : (vs?.recommendedPages || []).slice(0, 6);
          setSelectedVisionPages(initialPages);
          setManualPageSpec(initialPages.join(', '));
          onToast(
            t(
              `已扫描 PDF「${file.name}」（共 ${ext.pageCount ?? '?'} 页，发现 ${
                vs?.chainPages?.length || 0
              } 页产业链图候选）`,
              `Scanned PDF "${file.name}" (${ext.pageCount ?? '?'} pages, ${
                vs?.chainPages?.length || 0
              } chain-map candidates)`
            )
          );
        } else {
          setScannedPdf(null);
          setSelectedVisionPages([]);
          onToast(
            t(
              `已提取文档「${file.name}」（${ext.extractedChars} 字）`,
              `Extracted document "${file.name}" (${ext.extractedChars} chars)`
            )
          );
        }
      } catch (err: unknown) {
        if (activeProjectIdRef.current !== requestProjectId || scanSeq !== scanDocSeqRef.current) return;
        onToast(err instanceof Error ? err.message : t('扫描文档失败', 'Failed to scan document'));
      } finally {
        if (scanSeq === scanDocSeqRef.current) {
          setScanningDoc(false);
        }
      }
      return;
    }

    // Plain MD / TXT
    const requestProjectId = project.id;
    try {
      const text = await readFileAsText(file);
      if (activeProjectIdRef.current !== requestProjectId) return;
      setSourceName(file.name);
      setSourceText(text);
      setScannedPdf(null);
      setSelectedVisionPages([]);
      onToast(
        t(
          `已载入文本「${file.name}」（${text.length} 字）`,
          `Loaded text "${file.name}" (${text.length} chars)`
        )
      );
    } catch (err: unknown) {
      if (activeProjectIdRef.current !== requestProjectId) return;
      onToast(err instanceof Error ? err.message : t('读取文本失败', 'Failed to read text file'));
    }
  };

  const handleIngestPaste = async (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) {
        e.preventDefault();
        const ext = file.type.includes('png') ? 'png' : file.type.includes('webp') ? 'webp' : 'jpg';
        const named = new File([file], `clipboard-chain-${Date.now()}.${ext}`, { type: file.type });
        await handleUploadImage(named, {
          title: `${t('剪贴板截图', 'Clipboard Image')} ${new Date().toLocaleTimeString(lang === 'en' ? 'en-US' : 'zh-CN', { hour12: false })}`,
          runVision: true,
        });
      }
    }
  };

  const toggleVisionPage = (pageNum: number) => {
    setSelectedVisionPages((prev) => {
      const exists = prev.includes(pageNum);
      const next = exists
        ? prev.filter((p) => p !== pageNum)
        : [...prev, pageNum].sort((a, b) => a - b);
      setManualPageSpec(next.join(', '));
      return next;
    });
  };

  const handleRunIngestExtract = async () => {
    const saved = await ensureSavedBeforeServerOp();
    if (!saved) {
      if (isDirtyRef.current) {
        onToast(
          t(
            '自动保存当前人工修改未完成，已中止本次 AI 拆解以防丢失编辑',
            'Auto-save did not complete; aborted AI extraction to protect unsaved edits'
          )
        );
      }
      return;
    }
    const sentId = saved.id;
    const sentVersion = localEditVersionRef.current;
    const trimmedText = sourceText.trim();
    const pagesToExtract =
      scannedPdf && manualPageSpec.trim()
        ? parsePageRangeSpec(manualPageSpec, scannedPdf.pageCount)
        : selectedVisionPages;

    if (!trimmedText && (!scannedPdf?.pdfToken || pagesToExtract.length === 0)) {
      onToast(t('请先上传研报/招股书文档或粘贴材料正文', 'Please upload a report/prospectus or paste source text first'));
      return;
    }

    const hasScannedPdf = Boolean(scannedPdf?.pdfToken);
    const visionDisabledByUser = hasScannedPdf && pagesToExtract.length === 0;

    setExtracting(true);
    try {
      const res = await industryStudioApi.ingestExtract(sentId, {
        mode: ingestMode,
        sourceName: sourceName.trim() || `${t('手工粘贴材料', 'Pasted Material')} ${new Date().toLocaleDateString(lang === 'en' ? 'en-US' : 'zh-CN')}`,
        sourceKind,
        sourceText: trimmedText,
        pdfToken: scannedPdf?.pdfToken || undefined,
        ...(hasScannedPdf
          ? {
              visionPages: visionDisabledByUser ? [] : pagesToExtract,
              disableVision: visionDisabledByUser,
            }
          : {}),
        hint: ingestHint.trim() || undefined,
        provider: selectedProvider || undefined,
      });

      if (activeProjectIdRef.current !== sentId) return;

      const localAdvanced = localEditVersionRef.current > sentVersion;
      if (localAdvanced) {
        setProject((prev) => {
          if (!prev || prev.id !== sentId) return prev;
          const existingImgIds = new Set(prev.chainImages.map((img) => img.id));
          const mergedImages = [
            ...prev.chainImages,
            ...(res.addedImages || []).filter((img) => !existingImgIds.has(img.id)),
          ];
          const existingPropIds = new Set(prev.pendingMergeProposals.map((p) => p.id));
          const mergedProposals =
            res.proposal && !existingPropIds.has(res.proposal.id)
              ? [...prev.pendingMergeProposals, res.proposal]
              : prev.pendingMergeProposals;
          return {
            ...prev,
            updatedAt: res.project.updatedAt,
            chainImages: mergedImages,
            pendingMergeProposals: mergedProposals,
          };
        });
      } else {
        setProject(res.project);
        setIsDirty(false);
      }
      void refreshSummaries();

      if (res.addedImages && res.addedImages.length > 0) {
        setSelectedImageId(res.addedImages[0].id);
      }

      if (res.proposal) {
        openMergeModalForProposal(res.proposal);
        onToast(
          localAdvanced
            ? t(
                `拆解完成：已保留你期间的本地编辑，并追加 ${res.addedImages.length} 张原图与 ${res.proposal.items.length} 条增量合并提案`,
                `Extraction complete: kept local edits, added ${res.addedImages.length} images and ${res.proposal.items.length} merge proposals`
              )
            : t(
                `拆解完成：新增 ${res.addedImages.length} 张原图，并生成 ${res.proposal.items.length} 条增量合并提案（已保护你的锁定内容）`,
                `Extraction complete: added ${res.addedImages.length} images and ${res.proposal.items.length} merge proposals (locked edits protected)`
              )
        );
      } else {
        onToast(
          localAdvanced
            ? t(
                `拆解完成：检测到拆解期间有新本地编辑，已保护你的未保存修改并追加 ${res.addedImages.length} 张原图`,
                `Extraction complete: protected concurrent local edits and added ${res.addedImages.length} images`
              )
            : t(
                `拆解完成：提取 ${res.addedImages.length} 张原图，更新 ${res.project.chainNodes.length} 个环节 / ${res.project.catalysts.length} 条催化`,
                `Extraction complete: ${res.addedImages.length} images, ${res.project.chainNodes.length} nodes / ${res.project.catalysts.length} catalysts`
              )
        );
      }

      if (res.warnings?.length) {
        onToast(t(`拆解提醒：${res.warnings[0]}`, `Extraction note: ${res.warnings[0]}`));
      }
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : t('AI 拆解失败', 'AI extraction failed'));
    } finally {
      setExtracting(false);
    }
  };

  // --- Pending Merge Review Modal ---
  const pendingProposals = useMemo(
    () => (project?.pendingMergeProposals || []).filter((p) => p.status === 'pending'),
    [project?.pendingMergeProposals]
  );

  const openMergeModalForProposal = useCallback(
    (proposal: MergeProposal, reviewedAt?: string | null) => {
      setActiveProposalId(proposal.id);
      setMergeReviewedUpdatedAt(reviewedAt ?? project?.updatedAt ?? null);
      setMergeDecisions(buildSafeDefaultMergeDecisions(proposal));
      setMergeModalOpen(true);
    },
    [project?.updatedAt]
  );

  const activeProposal = useMemo(() => {
    if (pendingProposals.length === 0) return null;
    return pendingProposals.find((p) => p.id === activeProposalId) || pendingProposals[0];
  }, [pendingProposals, activeProposalId]);

  const undecidedMergeCount = useMemo(() => {
    if (!activeProposal) return 0;
    return activeProposal.items.filter((item) => !mergeDecisions[item.itemId]).length;
  }, [activeProposal, mergeDecisions]);

  const handleApplyMerge = async () => {
    if (!project || !activeProposal) return;
    if (undecidedMergeCount > 0) {
      onToast(
        t(
          `仍有 ${undecidedMergeCount} 项更新提案尚未显式选择决策，请先逐项确认`,
          `${undecidedMergeCount} update item(s) still require an explicit merge decision`
        )
      );
      return;
    }
    const reviewedAt = mergeReviewedUpdatedAt ?? project.updatedAt;
    const saved = await ensureSavedBeforeServerOp();
    if (!saved) return;
    const sentId = saved.id;
    const sentVersion = localEditVersionRef.current;
    // 若自动保存使版本推进（说明审阅旧提案时存在未保存编辑），刷新最新差异要求重新确认，绝不把旧决定直接套到新版本
    if (reviewedAt && saved.updatedAt !== reviewedAt) {
      setApplyingMerge(true);
      try {
        const latest = await industryStudioApi.getProject(sentId);
        if (activeProjectIdRef.current !== sentId) return;
        if (!isDirtyRef.current && localEditVersionRef.current === sentVersion) {
          setProject(latest.project);
          setIsDirty(false);
        } else {
          setProject((prev) =>
            prev && prev.id === sentId
              ? {
                  ...prev,
                  pendingMergeProposals: latest.project.pendingMergeProposals,
                  auditReport: latest.project.auditReport,
                }
              : prev
          );
        }
        const refreshed = (latest.project.pendingMergeProposals || []).find(
          (p) => p.status === 'pending' && p.id === activeProposal.id
        );
        if (refreshed && mergeModalOpen) {
          openMergeModalForProposal(refreshed, latest.project.updatedAt);
        }
      } catch {
        // fallback: keep modal open
      } finally {
        setApplyingMerge(false);
      }
      onToast(
        t(
          '已保存你的最新人工修改，为防旧决策覆盖新内容，已刷新实时冲突标记，请重新确认后再点应用',
          'Saved your latest edits and refreshed conflict markers so stale decisions cannot overwrite them — please re-confirm'
        )
      );
      return;
    }
    const finalizedDecisions: Record<string, MergeDecision> = {};
    const confirmedConflictIds: string[] = [];
    for (const item of activeProposal.items) {
      const dec = mergeDecisions[item.itemId];
      const eff = dec || (item.conflictWithManualLock ? 'keep_manual' : 'skip');
      finalizedDecisions[item.itemId] = eff;
      if (item.conflictWithManualLock && eff === 'apply') {
        confirmedConflictIds.push(item.itemId);
      }
    }
    setApplyingMerge(true);
    try {
      const res = await industryStudioApi.mergeApply(
        sentId,
        activeProposal.id,
        finalizedDecisions,
        reviewedAt,
        confirmedConflictIds
      );
      if (activeProjectIdRef.current !== sentId) return;
      if (localEditVersionRef.current > sentVersion) {
        setProject((prev) =>
          prev && prev.id === sentId
            ? {
                ...prev,
                pendingMergeProposals: res.project.pendingMergeProposals,
              }
            : prev
        );
        onToast(
          t(
            '增量合并已执行，但你在合并期间有新的本地编辑，请保存或刷新核对',
            'Merge applied, but new local edits occurred during merge — please save or review'
          )
        );
      } else {
        setProject(res.project);
        setIsDirty(false);
        onToast(
          t(
            `已应用 ${res.appliedCount} 条增量更新（保留所有人工选择）`,
            `Applied ${res.appliedCount} incremental updates (manual choices preserved)`
          )
        );
      }
      void refreshSummaries();
      const remaining = (res.project.pendingMergeProposals || []).filter(
        (p) => p.status === 'pending'
      );
      if (remaining.length > 0) {
        openMergeModalForProposal(remaining[0], res.project.updatedAt);
      } else {
        setMergeModalOpen(false);
      }
    } catch (err: unknown) {
      if (isStudioConflictError(err)) {
        try {
          const latest = await industryStudioApi.getProject(sentId);
          if (activeProjectIdRef.current !== sentId) return;
          if (!isDirtyRef.current && localEditVersionRef.current === sentVersion) {
            setProject(latest.project);
          } else {
            setProject((prev) =>
              prev && prev.id === sentId
                ? {
                    ...prev,
                    auditReport: latest.project.auditReport,
                    pendingMergeProposals: latest.project.pendingMergeProposals,
                  }
                : prev
            );
          }
          const refreshedPending = (latest.project.pendingMergeProposals || []).filter(
            (p) => p.status === 'pending'
          );
          const refreshedProposal =
            refreshedPending.find((p) => p.id === activeProposal.id) || refreshedPending[0];
          if (refreshedProposal) {
            openMergeModalForProposal(refreshedProposal, latest.project.updatedAt);
          }
          void refreshSummaries();
        } catch {
          // ignore secondary reload error; user still sees conflict message
        }
        onToast(
          t(
            '检测到工作台存在并发更新或人工锁定冲突（409），已重新拉取最新数据与冲突标记，请重新确认后再应用合并',
            'Detected concurrent update or manual-lock conflict (409). Reloaded latest data — please re-confirm before applying'
          )
        );
      } else {
        onToast(err instanceof Error ? err.message : t('应用合并失败', 'Failed to apply merge'));
      }
    } finally {
      setApplyingMerge(false);
    }
  };

  const handleDismissMerge = async () => {
    if (!project || !activeProposal) return;
    const saved = await ensureSavedBeforeServerOp();
    if (!saved) return;
    const sentId = saved.id;
    const sentVersion = localEditVersionRef.current;
    const dismissedId = activeProposal.id;
    setApplyingMerge(true);
    try {
      const res = await industryStudioApi.mergeDismiss(sentId, dismissedId);
      if (activeProjectIdRef.current !== sentId) return;
      if (isDirtyRef.current || localEditVersionRef.current > sentVersion) {
        // 请求飞行期间若又产生新编辑，不覆盖本地草稿也不改 updatedAt，确保后续保存仍受乐观锁保护
        setProject((prev) =>
          prev && prev.id === sentId
            ? {
                ...prev,
                pendingMergeProposals: prev.pendingMergeProposals.map((p) =>
                  p.id === dismissedId ? { ...p, status: 'dismissed' as const } : p
                ),
              }
            : prev
        );
      } else {
        setProject(res.project);
        setIsDirty(false);
      }
      void refreshSummaries();
      onToast(t('已忽略该增量合并提案', 'Dismissed merge proposal'));
      const remaining = (res.project.pendingMergeProposals || []).filter(
        (p) => p.status === 'pending'
      );
      if (remaining.length > 0) {
        openMergeModalForProposal(remaining[0], res.project.updatedAt);
      } else {
        setMergeModalOpen(false);
      }
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : t('忽略提案失败', 'Failed to dismiss proposal'));
    } finally {
      setApplyingMerge(false);
    }
  };

  // --- Audit Strip Jump (Resets active filters & scrolls after render commit) ---
  const handleAuditIssueClick = (issue: AuditIssue) => {
    const resolved = resolveAuditJumpTarget(issue);
    if (issue.targetTab === 'catalysts') {
      setCatalystResetNonce((n) => n + 1);
    }
    if (issue.targetTab === 'chain') {
      const targetImageId =
        issue.code === 'IMAGE_METADATA_INCOMPLETE'
          ? issue.targetId || project?.chainImages[0]?.id || null
          : project?.chainImages.some((img) => img.id === issue.targetId)
          ? issue.targetId || null
          : null;
      if (targetImageId) {
        setFilterImagesByNode(false);
        setSelectedImageId(targetImageId);
      }
    }
    setActiveTab(issue.targetTab);
    setHighlightTargetId(resolved.targetKey);
    setPendingAuditJump({
      tab: issue.targetTab,
      targetKey: resolved.targetKey,
      bareId: resolved.bareId,
      nonce: Date.now(),
    });
  };

  useEffect(() => {
    if (!pendingAuditJump || activeTab !== pendingAuditJump.tab) return;
    let raf1 = 0;
    let raf2 = 0;
    const { targetKey, bareId } = pendingAuditJump;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        const selectors = [
          `[data-audit-target="${CSS.escape(targetKey)}"]`,
          `[data-istudio-target="${CSS.escape(targetKey)}"]`,
          ...(bareId && bareId !== targetKey
            ? [
                `[data-audit-target="${CSS.escape(bareId)}"]`,
                `[data-istudio-target="${CSS.escape(bareId)}"]`,
              ]
            : []),
        ];
        let el: Element | null = null;
        for (const sel of selectors) {
          el = document.querySelector(sel);
          if (el) break;
        }
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setPendingAuditJump(null);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [pendingAuditJump, activeTab, filterImagesByNode, catalystResetNonce]);

  useEffect(() => {
    if (!highlightTargetId) return;
    const timer = window.setTimeout(() => {
      setHighlightTargetId((curr) => (curr === highlightTargetId ? null : curr));
    }, 2800);
    return () => {
      window.clearTimeout(timer);
    };
  }, [highlightTargetId]);

  // --- Promote & Diff Preview Modal ---
  const allFacts = useMemo(() => {
    if (!project) return [];
    const demand = (project.supplyDemandSheet.demand.facts || []).map((f) => ({
      ...f,
      factKey: `demand:${f.id}`,
      side: t('需求 Fact', 'Demand Fact'),
    }));
    const supply = (project.supplyDemandSheet.supply.facts || []).map((f) => ({
      ...f,
      factKey: `supply:${f.id}`,
      side: t('供给 Fact', 'Supply Fact'),
    }));
    return [...demand, ...supply];
  }, [project, t]);

  const allFactKeySet = useMemo(() => new Set(allFacts.map((f) => f.factKey)), [allFacts]);

  const selectedFactIdsKey = useMemo(
    () => normalizeFactIdsKey(selectedFactIds),
    [selectedFactIds]
  );

  const cognitionPreviewStale =
    promoteTarget === 'cognition_drafts' && selectedFactIdsKey !== cognitionPreviewFactIdsKey;

  const displayedCognitionCandidates = useMemo(() => {
    const raw = promotePreviewData?.cognitionCandidates || [];
    if (promoteTarget !== 'cognition_drafts') return raw;
    const selectedSet = new Set(selectedFactIds);
    return raw.filter((cand) => {
      const factKey = extractCandidateFactKey(cand, allFactKeySet);
      return factKey ? selectedSet.has(factKey) : selectedFactIds.length > 0;
    });
  }, [promotePreviewData?.cognitionCandidates, promoteTarget, selectedFactIds, allFactKeySet]);

  const fetchPromotePreview = useCallback(
    async (
      studioId: string,
      target: 'topic' | 'cognition_drafts',
      factIds?: string[]
    ): Promise<PromotePreviewResponse | null> => {
      const seq = ++promotePreviewSeqRef.current;
      setLoadingPromote(true);
      setPromoteConflictNotice(null);
      try {
        const res = await industryStudioApi.promotePreview(studioId, {
          target,
          selectedFactIds: factIds,
        });
        if (seq !== promotePreviewSeqRef.current) return null;
        setPromotePreviewData(res);
        setPromoteEditedMd(res.compiledMarkdown || '');
        if (target === 'cognition_drafts') {
          setCognitionPreviewFactIdsKey(normalizeFactIdsKey(factIds || []));
        }
        return res;
      } catch (err: unknown) {
        if (seq === promotePreviewSeqRef.current) {
          onToast(err instanceof Error ? err.message : t('生成同步预览失败', 'Failed to generate sync preview'));
        }
        return null;
      } finally {
        if (seq === promotePreviewSeqRef.current) {
          setLoadingPromote(false);
        }
      }
    },
    [onToast, t]
  );

  const openPromoteModal = async (target: 'topic' | 'cognition_drafts') => {
    const saved = await ensureSavedBeforeServerOp();
    if (!saved) return;
    setPromoteTarget(target);
    setPromoteModalOpen(true);
    setPromoteViewTab('diff');
    setPromotePreviewData(null);
    setPromoteConflictNotice(null);

    const defaultFactIds = [
      ...(saved.supplyDemandSheet.demand.facts || [])
        .filter((f) => f.text.trim() && ['A', 'B', 'C'].includes(f.grade))
        .map((f) => `demand:${f.id}`),
      ...(saved.supplyDemandSheet.supply.facts || [])
        .filter((f) => f.text.trim() && ['A', 'B', 'C'].includes(f.grade))
        .map((f) => `supply:${f.id}`),
    ];
    setSelectedFactIds(defaultFactIds);
    setCognitionPreviewFactIdsKey('');

    await fetchPromotePreview(
      saved.id,
      target,
      target === 'cognition_drafts' ? defaultFactIds : undefined
    );
  };

  const handleTogglePromoteFact = (factId: string) => {
    if (!project) return;
    const nextIds = selectedFactIds.includes(factId)
      ? selectedFactIds.filter((id) => id !== factId)
      : [...selectedFactIds, factId];
    setSelectedFactIds(nextIds);
    void fetchPromotePreview(project.id, 'cognition_drafts', nextIds);
  };

  const handleCommitPromoteTopic = async () => {
    if (!project || !promotePreviewData) return;
    const sentId = project.id;
    const sentVersion = localEditVersionRef.current;
    setCommittingPromote(true);
    setPromoteConflictNotice(null);
    try {
      const res = await industryStudioApi.promoteCommit(sentId, {
        target: 'topic',
        compiledMarkdown: promoteEditedMd,
        expectedProjectUpdatedAt:
          promotePreviewData.expectedProjectUpdatedAt || project.updatedAt,
        expectedTargetSha256: promotePreviewData.expectedTargetSha256 ?? null,
      });
      if (activeProjectIdRef.current === sentId && localEditVersionRef.current === sentVersion) {
        setProject(res.project);
        setIsDirty(false);
      }
      setPromoteModalOpen(false);
      void refreshSummaries();
      onTopicsChanged?.();
      const backupInfo = res.backupPath
        ? t(`（已自动备份至 ${res.backupPath}）`, ` (auto-backed up to ${res.backupPath})`)
        : '';
      onToast(t(`已同步写入 ${res.writtenPath}${backupInfo}`, `Synced to ${res.writtenPath}${backupInfo}`));
    } catch (err: unknown) {
      if (isStudioConflictError(err)) {
        const msg = t(
          '目标文件或工作台内容在预览后已发生变更（409 冲突），请点击“重新预览 Diff”刷新后再确认写入。',
          'Target file or studio changed since preview (409 conflict). Click "Refresh Diff" before committing.'
        );
        setPromoteConflictNotice(msg);
        onToast(msg);
      } else {
        onToast(err instanceof Error ? err.message : t('写入专题失败', 'Failed to write topic'));
      }
    } finally {
      setCommittingPromote(false);
    }
  };

  const handleDispatchFactsToCognition = async () => {
    if (!project) return;
    if (selectedFactIds.length === 0) {
      onToast(t('请至少勾选一条硬事实（Fact）', 'Please select at least one Hard Fact'));
      return;
    }

    let freshCandidates = displayedCognitionCandidates;
    if (cognitionPreviewStale || !promotePreviewData) {
      const refreshed = await fetchPromotePreview(project.id, 'cognition_drafts', selectedFactIds);
      if (!refreshed) return;
      const selectedSet = new Set(selectedFactIds);
      freshCandidates = (refreshed.cognitionCandidates || []).filter((cand) => {
        const factKey = extractCandidateFactKey(cand, allFactKeySet);
        return factKey ? selectedSet.has(factKey) : true;
      });
    }

    if (!freshCandidates.length) {
      onToast(
        t(
          '当前勾选的 Fact 无可转换候选（请检查是否存在缺出处或预测污染红标）',
          'No eligible cognition drafts from selected Facts (check for missing source or forecast contamination alerts)'
        )
      );
      return;
    }

    if (onPromoteFactsToCognition) {
      onPromoteFactsToCognition(freshCandidates);
      setPromoteModalOpen(false);
      onToast(
        t(
          `已将 ${freshCandidates.length} 条精选 Fact 发送至认知卡草稿`,
          `Sent ${freshCandidates.length} selected Fact(s) to Cognition Card drafts`
        )
      );
    } else {
      void navigator.clipboard?.writeText(JSON.stringify(freshCandidates, null, 2));
      onToast(t('已复制精选 Fact 认知卡草稿 JSON 至剪贴板', 'Copied Fact draft JSON to clipboard'));
    }
  };

  // --- Computed active node ---
  const activeNode = useMemo(() => {
    if (!project || !selectedNodeId) return null;
    return project.chainNodes.find((n) => n.id === selectedNodeId) || null;
  }, [project, selectedNodeId]);

  const auditReport = project?.auditReport;

  // ============================================================================
  // RENDER: LOADING OR EMPTY COLD-START STATE
  // ============================================================================
  if (loadingList) {
    return (
      <div ref={rootRef} className="istudio-root">
        <div className="istudio-topbar">
          <div className="istudio-topbar-left">
            <button type="button" className="istudio-btn" onClick={onClose}>
              <ArrowLeft size={13} /> {t('返回活视图', 'Back to Topics')}
            </button>
            <strong style={{ fontSize: 14 }}>{t('产业链深度工作台', 'Industry Research Studio')}</strong>
          </div>
        </div>
        <div className="istudio-scroll" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--text-secondary)' }}>
            <Loader2 size={18} className="istudio-spin" />
            {t('正在加载产业链专题工作台...', 'Loading Industry Research Studio...')}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="istudio-root">
      {/* ==================== TOP COMMAND BAR ==================== */}
      <header className="istudio-topbar">
        <div className="istudio-topbar-left">
          <button
            type="button"
            className="istudio-btn"
            onClick={() => {
              if (
                isDirty &&
                !window.confirm(
                  t('当前有未保存的人工修改，确定离开工作台吗？', 'You have unsaved manual edits. Leave Industry Studio anyway?')
                )
              ) {
                return;
              }
              onClose();
            }}
          >
            <ArrowLeft size={13} /> {t('返回活视图', 'Back to Topics')}
          </button>

          {/* Studio Switcher */}
          <ModuleHelp topic="industryStudio" />
          {summaries.length > 0 && (
            <select
              className="istudio-select istudio-select-sm"
              style={{ width: 'auto', maxWidth: 210 }}
              value={project?.id || ''}
              onChange={(e) => {
                const nextId = e.target.value;
                if (!nextId || nextId === project?.id) return;
                if (
                  isDirty &&
                  !window.confirm(
                    t('当前专题有未保存修改，切换将丢弃未保存内容，继续吗？', 'Current topic has unsaved changes. Switch and discard?')
                  )
                ) {
                  return;
                }
                void openProjectById(nextId);
              }}
            >
              {!project && <option value="">{t('选择已有专题...', 'Select existing topic...')}</option>}
              {summaries.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.redCount > 0 ? '🔴 ' : s.yellowCount > 0 ? '🟡 ' : '🟢 '}
                  {s.title} ({s.nodeCount}{t('环', 'N')}/{s.catalystCount}{t('催', 'C')})
                </option>
              ))}
            </select>
          )}

          {project && (
            <>
              <input
                className="istudio-title-input"
                value={project.title}
                title={t('点击编辑产业链专题标题', 'Click to edit topic title')}
                onChange={(e) =>
                  patchLocalProject((prev) => ({ ...prev, title: e.target.value }))
                }
              />
              <span className="istudio-slug-badge" title={t('知识库目标标识 Slug', 'Knowledge Base target slug')}>
                {project.slug}
              </span>
              {project.linkedTopicId && (
                <span className="istudio-topic-badge" title={t('关联的知识库活视图专题 ID', 'Linked living topic ID')}>
                  <Layers size={11} /> {project.linkedTopicId}
                </span>
              )}
              <span
                className={`istudio-save-pill ${
                  isDirty ? 'istudio-save-pill-dirty' : 'istudio-save-pill-clean'
                }`}
              >
                <span className="istudio-dot" />
                {isDirty ? t('有未保存修改', 'Unsaved Changes') : t('已保存', 'Saved')}
              </span>
            </>
          )}
        </div>

        <div className="istudio-topbar-right">
          <button
            type="button"
            className="istudio-btn istudio-btn-xs"
            onClick={() => {
              setNewTitle('');
              setNewChainPrefix('');
              setNewLinkedTopicId(null);
              setNewInitialMarkdown('');
              setCreateModalOpen(true);
            }}
          >
            <FolderPlus size={12} /> {t('新建空白专题', 'New Blank Topic')}
          </button>

          {initialLinkedTopic && project?.linkedTopicId !== initialLinkedTopic.id && (
            <button
              type="button"
              className="istudio-btn istudio-btn-xs istudio-btn-teal"
              onClick={() => {
                setNewTitle(initialLinkedTopic.title);
                setNewChainPrefix(initialLinkedTopic.chainPrefix || '');
                setNewLinkedTopicId(initialLinkedTopic.id);
                setNewInitialMarkdown(initialLinkedTopic.consensusSummary || '');
                setCreateModalOpen(true);
              }}
            >
              <Layers size={12} /> {t('从现有活视图导入', 'Import from Topic')}
            </button>
          )}

          {project && (
            <>
              <button
                type="button"
                className={`istudio-btn ${isDirty ? 'istudio-btn-primary' : ''}`}
                disabled={saving}
                title={t('保存所有手工修改并重新运行买方风控审计（快捷键 Ctrl+S）', 'Save manual edits and re-run risk audit (Ctrl+S)')}
                onClick={() => void saveCurrentProject(false)}
              >
                {saving ? <Loader2 size={13} className="istudio-spin" /> : <Save size={13} />}
                {t('保存人工修改', 'Save Edits')}
              </button>

              <button
                type="button"
                className="istudio-btn istudio-btn-teal"
                onClick={() => void openPromoteModal('topic')}
              >
                <GitCompareArrows size={13} /> {t('预览 Diff 并同步至 kb/topics/', 'Preview Diff & Sync Topic')}
              </button>

              <button
                type="button"
                className="istudio-btn"
                onClick={() => void openPromoteModal('cognition_drafts')}
              >
                <Sparkles size={13} /> {t('精选 Fact 转认知卡', 'Promote Facts to Cards')}
              </button>

              <button
                type="button"
                className="istudio-btn istudio-btn-icon istudio-btn-danger"
                title={t('删除当前产业链专题', 'Delete Current Topic')}
                onClick={() => void handleDeleteCurrentProject()}
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      </header>

      {/* ==================== MAIN SCROLLABLE WORKSPACE ==================== */}
      <div className="istudio-scroll">
        <div className="istudio-canvas">
          {loadError && (
            <div className="istudio-inline-warn" style={{ justifyContent: 'space-between' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={14} /> {loadError}
              </span>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs"
                onClick={() => void refreshSummaries()}
              >
                <RefreshCw size={11} /> {t('重试', 'Retry')}
              </button>
            </div>
          )}

          {/* Cold-Start Welcome Screen when no project is open */}
          {!project && !loadingProject && (
            <section className="istudio-panel" style={{ maxWidth: 740, margin: '28px auto', width: '100%' }}>
              <div className="istudio-panel-head">
                <div className="istudio-panel-title">
                  <GitBranch size={16} color="var(--teal)" />
                  <span>{t('启动新的产业链深度研究专题', 'Start a New Industry Deep-Dive Topic')}</span>
                </div>
              </div>
              <div className="istudio-panel-body">
                {initialLinkedTopic && (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: 'var(--radius)',
                      background: 'var(--teal-soft)',
                      border: '1px solid color-mix(in srgb, var(--teal) 35%, transparent)',
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--teal)' }}>
                        {t(
                          `已检测到关联活视图：${initialLinkedTopic.title} (${initialLinkedTopic.id})`,
                          `Linked Topic Detected: ${initialLinkedTopic.title} (${initialLinkedTopic.id})`
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {t(
                          '一键初始化后可继承现有共识摘要，并在原图画廊 + 五步供需底稿中深度拆解。',
                          'Initialize in one click to inherit the consensus summary into the gallery & 5-step sheet.'
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="istudio-btn istudio-btn-primary"
                      disabled={creating}
                      onClick={() =>
                        void handleCreateProject({
                          title: initialLinkedTopic.title,
                          chainPrefix: initialLinkedTopic.chainPrefix,
                          linkedTopicId: initialLinkedTopic.id,
                          initialMarkdown: initialLinkedTopic.consensusSummary,
                        })
                      }
                    >
                      {creating ? <Loader2 size={13} className="istudio-spin" /> : <Sparkles size={13} />}
                      {t('基于该活视图立即创建', 'Create from Linked Topic')}
                    </button>
                  </div>
                )}

                <div>
                  <div className="istudio-field-label">
                    {t('专题名称（例：AI 光模块 / 人形机器人丝杠 / 固态电池）', 'Topic Title (e.g. AI Optical Transceivers / Actuators / Solid-State Battery)')}
                  </div>
                  <input
                    className="istudio-input"
                    value={newTitle}
                    placeholder={t('输入产业链或细分赛道名称...', 'Enter industry chain or sub-sector name...')}
                    onChange={(e) => setNewTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleCreateProject();
                    }}
                  />
                </div>

                <div className="istudio-form-grid-2">
                  <div>
                    <div className="istudio-field-label">
                      {t('产业链分类前缀（可选，如 科技/算力/光模块）', 'Chain Taxonomy Prefix (Optional, e.g. Tech/Compute/Optics)')}
                    </div>
                    <input
                      className="istudio-input"
                      value={newChainPrefix}
                      placeholder={t('可选：用于挂接三库多维目录', 'Optional: taxonomy path in knowledge base')}
                      onChange={(e) => setNewChainPrefix(e.target.value)}
                    />
                  </div>
                  <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                    <button
                      type="button"
                      className="istudio-btn istudio-btn-primary"
                      style={{ width: '100%' }}
                      disabled={creating || !newTitle.trim()}
                      onClick={() => void handleCreateProject()}
                    >
                      {creating ? <Loader2 size={13} className="istudio-spin" /> : <Plus size={13} />}
                      {t('创建空白产业链专题', 'Create Blank Topic')}
                    </button>
                  </div>
                </div>
              </div>
            </section>
          )}

          {loadingProject && (
            <div className="istudio-empty">
              <Loader2 size={18} className="istudio-spin" style={{ marginBottom: 6 }} />
              <div>{t('正在加载专题资产与供需底稿...', 'Loading topic assets & supply-demand sheet...')}</div>
            </div>
          )}

          {project && !loadingProject && (
            <>
              {/* ==================== 1. UNIFIED MATERIAL INGESTION BAR ==================== */}
              <section
                className="istudio-ingest-panel"
                onPaste={handleIngestPaste}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIngestDragOver(true);
                }}
                onDragLeave={() => setIngestDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIngestDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleIngestFile(file);
                }}
              >
                <div className="istudio-ingest-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <FileUp size={15} color="var(--navy)" />
                    <strong style={{ fontSize: 12.5 }}>{t('材料投喂与 AI 视觉拆解', 'Material Ingestion & AI Vision Extract')}</strong>
                    <div className="istudio-seg-group">
                      {(
                        [
                          ['supply_demand', t('拆供需与利润', 'Supply/Demand')],
                          ['catalyst', t('拆催化立项', 'Catalysts')],
                          ['both', t('全量双拆', 'Dual Extract')],
                        ] as const
                      ).map(([m, label]) => (
                        <button
                          key={m}
                          type="button"
                          className={`istudio-seg-btn ${
                            ingestMode === m ? 'istudio-seg-btn-active' : ''
                          }`}
                          onClick={() => setIngestMode(m)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto' }}
                      value={sourceKind}
                      onChange={(e) => setSourceKind(e.target.value as SourceKind)}
                      title={t('材料来源属性（决定 AI 对 Fact / Forecast 的严格度）', 'Source type (controls AI strictness between Fact and Forecast)')}
                    >
                      {(Object.keys(SOURCE_KIND_LABELS) as SourceKind[]).map((sk) => (
                        <option key={sk} value={sk}>
                          {getSourceKindLabel(sk, lang)}
                        </option>
                      ))}
                    </select>

                    {aiProviders.length > 0 && (
                      <select
                        className="istudio-select istudio-select-sm"
                        style={{ width: 'auto' }}
                        value={selectedProvider}
                        onChange={(e) => setSelectedProvider(e.target.value)}
                        title={t('选择执行拆解与视觉提取的 AI 模型提供商', 'Choose AI model provider for extraction & vision')}
                      >
                        {aiProviders.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.ready ? '● ' : '○ '}
                            {p.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className="istudio-btn istudio-btn-xs istudio-btn-teal"
                      disabled={scanningDoc || uploadingImage}
                      onClick={() => ingestFileRef.current?.click()}
                    >
                      {scanningDoc || uploadingImage ? (
                        <Loader2 size={12} className="istudio-spin" />
                      ) : (
                        <Upload size={12} />
                      )}
                      {t('上传 PDF / DOCX / MD / 图片', 'Upload PDF / DOCX / MD / Image')}
                    </button>
                    <input
                      ref={ingestFileRef}
                      type="file"
                      accept=".pdf,.docx,.md,.txt,.png,.jpg,.jpeg,.webp"
                      style={{ display: 'none' }}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) {
                          setIngestExpanded(true);
                          void handleIngestFile(file);
                          e.target.value = '';
                        }
                      }}
                    />

                    <button
                      type="button"
                      className="istudio-btn istudio-btn-xs istudio-btn-ghost"
                      onClick={() => setIngestExpanded((v) => !v)}
                    >
                      {ingestExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      {ingestExpanded ? t('收起投喂区', 'Collapse') : t('展开投喂区', 'Expand')}
                    </button>
                  </div>
                </div>

                {ingestExpanded && (
                  <div className="istudio-ingest-body">
                    {/* Dropzone + Paste Text/Screenshot */}
                    <div
                      className={`istudio-dropzone ${ingestDragOver ? 'istudio-dropzone-over' : ''}`}
                    >
                      <div className="istudio-ingest-row" style={{ justifyContent: 'space-between' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flex: '1 1 280px' }}>
                          <input
                            className="istudio-input istudio-input-sm"
                            style={{ maxWidth: 260 }}
                            value={sourceName}
                            placeholder={t('材料出处标题（例：XX证券《光模块深度》2026-11）', 'Source title (e.g. Broker Deep Dive 2026-11)')}
                            onChange={(e) => setSourceName(e.target.value)}
                          />
                          <input
                            className="istudio-input istudio-input-sm"
                            style={{ flex: 1, minWidth: 160 }}
                            value={ingestHint}
                            placeholder={t('可选拆解指引（例：重点抓 1.6T 良率、设备交期与利润占比）', 'Optional extraction focus (e.g. yield, tool lead time, margin split)')}
                            onChange={(e) => setIngestHint(e.target.value)}
                          />
                        </div>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <ClipboardPaste size={11} />{' '}
                          {t('支持拖拽文件，或直接 Ctrl+V 粘贴截图/研报正文', 'Drop files here or Ctrl+V paste screenshots / text')}
                        </span>
                      </div>

                      <textarea
                        className="istudio-textarea"
                        rows={3}
                        value={sourceText}
                        placeholder={t(
                          '在此粘贴招股书片段、年报产能数据、纪要或公告全文；上传 PDF/DOCX 后会自动填入提取文本...',
                          'Paste prospectus excerpts, annual-report capacity tables, transcripts, or filings; PDF/DOCX auto-populates here...'
                        )}
                        onChange={(e) => setSourceText(e.target.value)}
                      />
                    </div>

                    {/* PDF Visual / Chain Page Selector */}
                    {scannedPdf && (
                      <div className="istudio-pdf-pages-box">
                        <div className="istudio-ingest-row" style={{ justifyContent: 'space-between' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <FileSearch size={14} color="var(--teal)" />
                            <strong style={{ fontSize: 12 }}>
                              {t('PDF 视觉扫描结果：', 'PDF Visual Scan:')} {scannedPdf.fileName}
                            </strong>
                            <span className="istudio-badge istudio-badge-navy istudio-mono">
                              {t(
                                `共 ${scannedPdf.pageCount ?? '?'} 页 / ${scannedPdf.extractedChars} 字`,
                                `${scannedPdf.pageCount ?? '?'} pp / ${scannedPdf.extractedChars} chars`
                              )}
                            </span>
                            {scannedPdf.visualScan?.chainPages?.length ? (
                              <span className="istudio-badge istudio-badge-teal">
                                {t(
                                  `检测到 ${scannedPdf.visualScan.chainPages.length} 页产业链图`,
                                  `${scannedPdf.visualScan.chainPages.length} chain-map pages detected`
                                )}
                              </span>
                            ) : null}
                            {scannedPdf.visionCapability && !scannedPdf.visionCapability.available && (
                              <span className="istudio-badge istudio-badge-yellow">
                                {t('视觉模型暂不可用：', 'Vision unavailable:')} {scannedPdf.visionCapability.reason}
                              </span>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="istudio-btn istudio-btn-xs"
                              onClick={() => {
                                const pages = scannedPdf.visualScan?.chainPages || [];
                                setSelectedVisionPages(pages);
                                setManualPageSpec(pages.join(', '));
                              }}
                            >
                              {t('全选产业链图', 'Select Chain Pages')}
                            </button>
                            <button
                              type="button"
                              className="istudio-btn istudio-btn-xs"
                              onClick={() => {
                                const pages = (scannedPdf.visualScan?.recommendedPages || []).slice(0, 8);
                                setSelectedVisionPages(pages);
                                setManualPageSpec(pages.join(', '));
                              }}
                            >
                              {t('选推荐页', 'Recommended')}
                            </button>
                            <button
                              type="button"
                              className="istudio-btn istudio-btn-xs"
                              onClick={() => {
                                setSelectedVisionPages([]);
                                setManualPageSpec('');
                              }}
                            >
                              {t('清空选页', 'Clear Pages')}
                            </button>
                          </div>
                        </div>

                        {scannedPdf.visualScan?.candidates &&
                        scannedPdf.visualScan.candidates.length > 0 ? (
                          <div className="istudio-page-chips">
                            {scannedPdf.visualScan.candidates.slice(0, 18).map((cand) => {
                              const isSelected = selectedVisionPages.includes(cand.page);
                              const isChain = cand.category === 'industry_chain';
                              return (
                                <button
                                  key={cand.page}
                                  type="button"
                                  className={`istudio-page-chip ${
                                    isChain ? 'istudio-page-chip-chain' : ''
                                  } ${isSelected ? 'istudio-page-chip-selected' : ''}`}
                                  title={`${cand.titleHint || ''} (${cand.reasons?.join(' / ') || ''})`}
                                  onClick={() => toggleVisionPage(cand.page)}
                                >
                                  <span className="istudio-mono" style={{ fontWeight: 700 }}>
                                    P.{cand.page}
                                  </span>
                                  <span
                                    className={`istudio-badge ${
                                      isChain ? 'istudio-badge-teal' : 'istudio-badge-muted'
                                    }`}
                                    style={{ padding: '1px 5px', fontSize: 10 }}
                                  >
                                    {formatVisualCategory(cand.category, lang)}
                                  </span>
                                  {cand.titleHint && (
                                    <span className="istudio-page-chip-title">{cand.titleHint}</span>
                                  )}
                                  {isSelected && <Check size={11} />}
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            {t(
                              '未自动识别到高密度图页，可在下方手动输入需要提取原图的页码。',
                              'No high-density chart pages detected automatically; specify page numbers manually below.'
                            )}
                          </div>
                        )}

                        <div className="istudio-ingest-row">
                          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                            {t('手动指定提取页码：', 'Manual pages:')}
                          </span>
                          <input
                            className="istudio-input istudio-input-sm istudio-mono"
                            style={{ width: 200 }}
                            placeholder={t('例：3, 7-9, 14', 'e.g. 3, 7-9, 14')}
                            value={manualPageSpec}
                            onChange={(e) => {
                              setManualPageSpec(e.target.value);
                              setSelectedVisionPages(
                                parsePageRangeSpec(e.target.value, scannedPdf.pageCount)
                              );
                            }}
                          />
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {t(
                              `已选 ${selectedVisionPages.length} 页原图（自动过滤纯装饰/封面页）`,
                              `${selectedVisionPages.length} page(s) selected (cover/decorative pages filtered)`
                            )}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Action Footer */}
                    <div className="istudio-ingest-row" style={{ justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {sourceText.trim()
                          ? t(
                              `当前待拆正文 ${sourceText.trim().length.toLocaleString()} 字`,
                              `${sourceText.trim().length.toLocaleString()} chars queued`
                            )
                          : t('尚无待拆正文', 'No text queued')}
                        {project.chainNodes.length > 0 || project.catalysts.length > 0
                          ? t(
                              ' · 已有内容时将自动生成增量待审合并提案，绝不覆盖你的锁定修改',
                              ' · Incremental merge proposals will be created without overwriting locked edits'
                            )
                          : t(
                              ' · 空白冷启动将直接填充初稿供人工审校',
                              ' · Blank workspace will be populated directly for review'
                            )}
                      </span>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {(sourceText || scannedPdf) && (
                          <button
                            type="button"
                            className="istudio-btn istudio-btn-xs istudio-btn-ghost"
                            onClick={() => {
                              setSourceText('');
                              setSourceName('');
                              setScannedPdf(null);
                              setSelectedVisionPages([]);
                              setManualPageSpec('');
                            }}
                          >
                            {t('清空材料', 'Clear Material')}
                          </button>
                        )}
                        <button
                          type="button"
                          className="istudio-btn istudio-btn-primary"
                          disabled={
                            extracting ||
                            scanningDoc ||
                            (!sourceText.trim() &&
                              (!scannedPdf?.pdfToken || selectedVisionPages.length === 0))
                          }
                          onClick={() => void handleRunIngestExtract()}
                        >
                          {extracting ? (
                            <Loader2 size={13} className="istudio-spin" />
                          ) : (
                            <Sparkles size={13} />
                          )}
                          {scannedPdf && selectedVisionPages.length > 0
                            ? t(
                                `开始提取原图 (${selectedVisionPages.length}页) 并拆解`,
                                `Extract ${selectedVisionPages.length} Page(s) & Analyze`
                              )
                            : scannedPdf
                            ? t('仅拆解文本（已关闭 PDF 视觉提图）', 'Analyze Text Only (Vision Off)')
                            : t('开始 AI 结构化拆解', 'Run AI Structured Extract')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </section>

              {/* ==================== 2. PENDING MERGE BANNER ==================== */}
              {pendingProposals.length > 0 && (
                <div className="istudio-merge-banner" role="alert">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Lock size={15} />
                    <strong>
                      {t(
                        `有 ${pendingProposals.length} 份新研报增量待审合并`,
                        `${pendingProposals.length} Pending Incremental Merge Proposal(s)`
                      )}
                    </strong>
                    <span style={{ fontSize: 12 }}>
                      {t(
                        `（来源：${pendingProposals.map((p) => p.sourceName).join('、')} · 人工锁定字段默认受保护）`,
                        `(Source: ${pendingProposals.map((p) => p.sourceName).join(', ')} · manual locks protected)`
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-primary"
                    onClick={() => openMergeModalForProposal(pendingProposals[0])}
                  >
                    <GitCompareArrows size={13} /> {t('审阅增量合并', 'Review Merge')}
                  </button>
                </div>
              )}

              {/* ==================== 3. ALWAYS-VISIBLE RISK AUDIT STRIP ==================== */}
              {auditReport && (
                <div className="istudio-audit-strip" aria-label={t('买方风控红黄标审计条', 'Buy-side risk audit bar')}>
                  <div className="istudio-audit-summary">
                    <ShieldAlert
                      size={14}
                      color={
                        auditReport.redCount > 0
                          ? 'var(--crimson)'
                          : auditReport.yellowCount > 0
                          ? 'var(--amber)'
                          : 'var(--emerald)'
                      }
                    />
                    {auditReport.redCount === 0 && auditReport.yellowCount === 0 ? (
                      <span className="istudio-badge istudio-badge-green">
                        <CheckCircle2 size={11} /> {t('全部通过', 'All Passed')} ({auditReport.passedRules}/
                        {auditReport.totalRules})
                      </span>
                    ) : (
                      <>
                        {auditReport.redCount > 0 && (
                          <span className="istudio-badge istudio-badge-red">
                            {t('红标', 'Red')} {auditReport.redCount}
                          </span>
                        )}
                        {auditReport.yellowCount > 0 && (
                          <span className="istudio-badge istudio-badge-yellow">
                            {t('黄标', 'Warn')} {auditReport.yellowCount}
                          </span>
                        )}
                        <span className="istudio-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {auditReport.passedRules}/{auditReport.totalRules}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="istudio-audit-pills">
                    {auditReport.issues.length === 0 ? (
                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        {t(
                          '当前底稿满足 Fact 溯源、逻辑跳数 ≤3、双证伪锚与催化反方解释等全部买方硬规则。',
                          'Sheet passes all buy-side hard rules: sourced Facts, logic hops ≤3, dual veto anchors, and catalyst bear cases.'
                        )}
                      </span>
                    ) : (
                      auditReport.issues.map((issue) => (
                        <button
                          key={issue.id}
                          type="button"
                          className={`istudio-audit-pill ${
                            issue.severity === 'red'
                              ? 'istudio-audit-pill-red'
                              : 'istudio-audit-pill-yellow'
                          }`}
                          title={`${issue.detail}${t('（点击定位到对应编辑区）', ' (click to jump to field)')}`}
                          onClick={() => handleAuditIssueClick(issue)}
                        >
                          <AlertTriangle size={11} />
                          <span>{issue.title}</span>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}

              {/* ==================== 4. MAIN WORKSPACE TABS ==================== */}
              <div className="istudio-tabs-bar">
                <div className="istudio-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'chain'}
                    className={`istudio-tab-btn ${
                      activeTab === 'chain' ? 'istudio-tab-btn-active' : ''
                    }`}
                    onClick={() => setActiveTab('chain')}
                  >
                    <GitBranch size={14} />
                    <span>{t('产业链拓扑与利润分配', 'Value Chain & Profit Split')}</span>
                    <span className="istudio-tab-count">
                      {project.chainImages.length}{t('图', ' img')} · {project.chainNodes.length}{t('环', ' nodes')}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'sheet'}
                    className={`istudio-tab-btn ${
                      activeTab === 'sheet' ? 'istudio-tab-btn-active' : ''
                    }`}
                    onClick={() => setActiveTab('sheet')}
                  >
                    <FileCode2 size={14} />
                    <span>{t('供需五步底稿 & 一级雷达', '5-Step Sheet & Primary Radar')}</span>
                    <span className="istudio-tab-count">
                      {(project.supplyDemandSheet.demand.facts?.length || 0) +
                        (project.supplyDemandSheet.supply.facts?.length || 0)}
                      F /{' '}
                      {(project.supplyDemandSheet.demand.forecasts?.length || 0) +
                        (project.supplyDemandSheet.supply.forecasts?.length || 0)}
                      P
                    </span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'catalysts'}
                    className={`istudio-tab-btn ${
                      activeTab === 'catalysts' ? 'istudio-tab-btn-active' : ''
                    }`}
                    onClick={() => setActiveTab('catalysts')}
                  >
                    <Flame size={14} />
                    <span>{t('五类催化立项池', '5-Type Catalyst Pool')}</span>
                    <span className="istudio-tab-count">{project.catalysts.length}</span>
                  </button>
                </div>

                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', paddingBottom: 4 }}>
                  {t('更新于', 'Updated')}{' '}
                  <span className="istudio-mono">
                    {project.updatedAt ? project.updatedAt.slice(0, 16).replace('T', ' ') : '-'}
                  </span>
                </div>
              </div>

              {/* ==================== 5. ACTIVE TAB CONTENT ==================== */}
              {activeTab === 'chain' && (
                <div className="istudio-chain-split">
                  <ChainImageGalleryPanel
                    studioId={project.id}
                    images={project.chainImages}
                    selectedImageId={selectedImageId}
                    onSelectImage={setSelectedImageId}
                    activeNode={activeNode}
                    filterByActiveNode={filterImagesByNode}
                    onToggleFilterByActiveNode={setFilterImagesByNode}
                    highlightTargetId={highlightTargetId}
                    uploading={uploadingImage}
                    onUpdateImage={handleUpdateImage}
                    onMoveImage={handleMoveImage}
                    onUploadImage={handleUploadImage}
                    onDeleteImage={handleDeleteImage}
                  />

                  <SupplyDemandEditorPanel
                    mode="chain"
                    chainNodes={project.chainNodes}
                    chainImages={project.chainImages}
                    sheet={project.supplyDemandSheet}
                    selectedNodeId={selectedNodeId}
                    onSelectNode={setSelectedNodeId}
                    highlightTargetId={highlightTargetId}
                    enrichingFundamentals={enrichingFundamentals}
                    onChangeNodes={handleChangeNodes}
                    onChangeSheet={handleChangeSheet}
                    onEnrichFundamentals={handleEnrichFundamentals}
                    onOpenEntity={onOpenEntity}
                    onComparePeers={onComparePeers}
                    onPreviewImage={(imgId) => {
                      setFilterImagesByNode(false);
                      setSelectedImageId(imgId);
                    }}
                  />
                </div>
              )}

              {activeTab === 'sheet' && (
                <SupplyDemandEditorPanel
                  mode="sheet"
                  chainNodes={project.chainNodes}
                  chainImages={project.chainImages}
                  sheet={project.supplyDemandSheet}
                  selectedNodeId={selectedNodeId}
                  onSelectNode={setSelectedNodeId}
                  highlightTargetId={highlightTargetId}
                  enrichingFundamentals={enrichingFundamentals}
                  onChangeNodes={handleChangeNodes}
                  onChangeSheet={handleChangeSheet}
                  onEnrichFundamentals={handleEnrichFundamentals}
                  onOpenEntity={onOpenEntity}
                  onComparePeers={onComparePeers}
                />
              )}

              {activeTab === 'catalysts' && (
                <CatalystMatrixPanel
                  catalysts={project.catalysts}
                  highlightTargetId={highlightTargetId}
                  resetFiltersSignal={catalystResetNonce}
                  onChangeCatalysts={handleChangeCatalysts}
                  onOpenEntity={onOpenEntity}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* ==================== MODAL 1: CREATE NEW STUDIO ==================== */}
      {createModalOpen && (
        <div
          className="istudio-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setCreateModalOpen(false)}
        >
          <div
            className="istudio-modal"
            style={{ width: 'min(540px, 100%)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="istudio-modal-head">
              <strong style={{ fontSize: 14 }}>
                {newLinkedTopicId
                  ? t(`从活视图「${newLinkedTopicId}」创建工作台`, `Create Studio from Topic "${newLinkedTopicId}"`)
                  : t('新建空白产业链专题', 'New Blank Industry Topic')}
              </strong>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                onClick={() => setCreateModalOpen(false)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="istudio-modal-body">
              <div>
                <div className="istudio-field-label">{t('专题名称（必填）', 'Topic Title (Required)')}</div>
                <input
                  className="istudio-input"
                  value={newTitle}
                  placeholder={t('例：人形机器人行星滚柱丝杠 / AI 液冷散热', 'e.g. Humanoid Actuators / AI Liquid Cooling')}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </div>
              <div>
                <div className="istudio-field-label">{t('产业链前缀（可选）', 'Chain Prefix (Optional)')}</div>
                <input
                  className="istudio-input"
                  value={newChainPrefix}
                  placeholder={t('例：制造/机器人/丝杠', 'e.g. Industrial/Robotics/Actuators')}
                  onChange={(e) => setNewChainPrefix(e.target.value)}
                />
              </div>
              <div>
                <div className="istudio-field-label">{t('初始底稿/背景摘要（可选）', 'Initial Background Summary (Optional)')}</div>
                <textarea
                  className="istudio-textarea"
                  rows={4}
                  value={newInitialMarkdown}
                  placeholder={t('可粘贴现有活视图共识摘要或冷启动研究笔记...', 'Paste existing topic summary or starter research notes...')}
                  onChange={(e) => setNewInitialMarkdown(e.target.value)}
                />
              </div>
            </div>
            <div className="istudio-modal-foot">
              <button
                type="button"
                className="istudio-btn"
                onClick={() => setCreateModalOpen(false)}
              >
                {t('取消', 'Cancel')}
              </button>
              <button
                type="button"
                className="istudio-btn istudio-btn-primary"
                disabled={creating || !newTitle.trim()}
                onClick={() => void handleCreateProject()}
              >
                {creating ? <Loader2 size={13} className="istudio-spin" /> : <Plus size={13} />}
                {t('立即创建', 'Create Now')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL 2: PENDING MERGE REVIEW ==================== */}
      {mergeModalOpen && activeProposal && (
        <div
          className="istudio-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('增量研报待审合并弹窗', 'Incremental Merge Review Modal')}
          onClick={() => !applyingMerge && setMergeModalOpen(false)}
        >
          <div className="istudio-modal" onClick={(e) => e.stopPropagation()}>
            <div className="istudio-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <GitCompareArrows size={16} color="var(--amber)" />
                <strong style={{ fontSize: 14 }}>{t('新研报增量待审合并（人工锁定保护）', 'Incremental Merge Review (Manual-Lock Protected)')}</strong>
                {pendingProposals.length > 1 && (
                  <select
                    className="istudio-select istudio-select-sm"
                    style={{ width: 'auto' }}
                    value={activeProposal.id}
                    onChange={(e) => {
                      const next = pendingProposals.find((p) => p.id === e.target.value);
                      if (next) openMergeModalForProposal(next);
                    }}
                  >
                    {pendingProposals.map((p, idx) => (
                      <option key={p.id} value={p.id}>
                        {t('提案', 'Proposal')} {idx + 1}: {p.sourceName} ({p.items.length}{t('项', ' items')})
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                onClick={() => setMergeModalOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="istudio-modal-body">
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 'var(--radius)',
                  background: 'var(--bg-soft)',
                  border: '1px solid var(--border)',
                  fontSize: 12,
                }}
              >
                <div>
                  <strong>{t('来源：', 'Source:')}</strong>
                  {activeProposal.sourceName}
                  {activeProposal.summary ? ` — ${activeProposal.summary}` : ''}
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-xs"
                    onClick={() => {
                      setMergeDecisions(buildSafeDefaultMergeDecisions(activeProposal));
                    }}
                  >
                    {t('恢复安全默认（仅纯新增默认采用，冲突全保留人工）', 'Reset Safe Defaults (Apply Adds, Keep Manual Locks)')}
                  </button>
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-xs"
                    onClick={() => {
                      const next: Record<string, MergeDecision> = {};
                      for (const it of activeProposal.items) {
                        next[it.itemId] = 'skip';
                      }
                      setMergeDecisions(next);
                    }}
                  >
                    {t('全部跳过', 'Skip All')}
                  </button>
                </div>
              </div>

              {activeProposal.items.map((item) => {
                const currentDecision = mergeDecisions[item.itemId];

                return (
                  <div
                    key={item.itemId}
                    className={`istudio-merge-item ${
                      item.conflictWithManualLock ? 'istudio-merge-item-conflict' : ''
                    }`}
                  >
                    <div className="istudio-merge-item-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span className="istudio-badge istudio-badge-navy">
                          {getMergeSectionLabel(item.section, lang) || MERGE_SECTION_LABELS[item.section] || item.section}
                        </span>
                        <span className="istudio-badge istudio-badge-teal">
                          {item.action === 'add' ? t('新增', 'Add') : t('更新', 'Update')}
                        </span>
                        {item.conflictWithManualLock && (
                          <span className="istudio-badge istudio-badge-yellow">
                            <Lock size={10} /> {t('冲突：你已人工修改锁定', 'Conflict: Manually Locked')}
                          </span>
                        )}
                        {!currentDecision && (
                          <span className="istudio-badge istudio-badge-red">
                            {t('待选择决策', 'Decision Required')}
                          </span>
                        )}
                        <strong style={{ fontSize: 12 }}>{item.summary}</strong>
                      </div>

                      <div className="istudio-seg-group">
                        {(
                          [
                            ['keep_manual', t('保留人工', 'Keep Manual')],
                            ['apply', t('覆盖采用', 'Apply')],
                            ['append_note', t('追加备注', 'Append Note')],
                            ['skip', t('跳过', 'Skip')],
                          ] as const
                        ).map(([dec, label]) => (
                          <button
                            key={dec}
                            type="button"
                            className={`istudio-seg-btn ${
                              currentDecision === dec ? 'istudio-seg-btn-active' : ''
                            }`}
                            onClick={() =>
                              setMergeDecisions((prev) => ({ ...prev, [item.itemId]: dec }))
                            }
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="istudio-merge-compare">
                      <div className="istudio-merge-box">
                        <div className="istudio-field-label">
                          <span>{t('当前工作台值', 'Current Studio Value')}</span>
                          {item.conflictWithManualLock && (
                            <span style={{ color: 'var(--navy)' }}>{t('🔒 人工已锁定', '🔒 Locked')}</span>
                          )}
                        </div>
                        <pre className="istudio-merge-pre">
                          {formatReadableValue(item.currentValue, lang)}
                        </pre>
                      </div>

                      <div className="istudio-merge-box">
                        <div className="istudio-field-label" style={{ color: 'var(--teal)' }}>
                          <span>{t('新研报提议值', 'Proposed Value')}</span>
                          {item.fieldPath && <span className="istudio-mono">{item.fieldPath}</span>}
                        </div>
                        <pre className="istudio-merge-pre">
                          {formatReadableValue(item.proposedValue, lang)}
                        </pre>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="istudio-modal-foot">
              <button
                type="button"
                className="istudio-btn istudio-btn-danger"
                disabled={applyingMerge}
                onClick={() => void handleDismissMerge()}
              >
                {t('忽略此提案', 'Dismiss Proposal')}
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="istudio-btn"
                  disabled={applyingMerge}
                  onClick={() => setMergeModalOpen(false)}
                >
                  {t('稍后处理', 'Later')}
                </button>
                <button
                  type="button"
                  className="istudio-btn istudio-btn-primary"
                  disabled={applyingMerge || undecidedMergeCount > 0}
                  title={
                    undecidedMergeCount > 0
                      ? t(
                          `请先为其余 ${undecidedMergeCount} 项更新提案明确选择处理方式`,
                          `Choose an action for ${undecidedMergeCount} remaining item(s) first`
                        )
                      : t('应用已确认的合并决策', 'Apply confirmed merge decisions')
                  }
                  onClick={() => void handleApplyMerge()}
                >
                  {applyingMerge ? (
                    <Loader2 size={13} className="istudio-spin" />
                  ) : (
                    <Check size={13} />
                  )}
                  {undecidedMergeCount > 0
                    ? t(`还有 ${undecidedMergeCount} 项更新待决策`, `${undecidedMergeCount} Undecided`)
                    : t('确认应用合并', 'Apply Merge')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MODAL 3: PROMOTE & DIFF PREVIEW ==================== */}
      {promoteModalOpen && project && (
        <div
          className="istudio-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('同步预览与 Diff 确认', 'Sync Preview & Diff Confirmation')}
          onClick={() => !committingPromote && setPromoteModalOpen(false)}
        >
          <div className="istudio-modal" onClick={(e) => e.stopPropagation()}>
            <div className="istudio-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <GitCompareArrows size={16} color="var(--teal)" />
                <strong style={{ fontSize: 14 }}>
                  {promoteTarget === 'topic'
                    ? t('预览 Diff 并同步至 kb/topics/', 'Preview Diff & Sync to kb/topics/')
                    : t('精选硬事实（Fact）转认知卡草稿', 'Promote Hard Facts to Cognition Drafts')}
                </strong>
              </div>
              <button
                type="button"
                className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                onClick={() => setPromoteModalOpen(false)}
              >
                <X size={14} />
              </button>
            </div>

            <div className="istudio-modal-body">
              {/* Fact Selection Checklist for cognition_drafts */}
              {promoteTarget === 'cognition_drafts' && (
                <div
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius)',
                    padding: '9px 11px',
                    background: 'var(--bg)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12 }}>
                      {t(
                        `勾选要转为认知卡的 Fact（已选 ${selectedFactIds.length}/${allFacts.length}）`,
                        `Select Facts to Promote (${selectedFactIds.length}/${allFacts.length})`
                      )}
                    </strong>
                    <button
                      type="button"
                      className="istudio-btn istudio-btn-xs istudio-btn-teal"
                      disabled={loadingPromote}
                      onClick={() =>
                        void fetchPromotePreview(project.id, 'cognition_drafts', selectedFactIds)
                      }
                    >
                      <RefreshCw size={11} className={loadingPromote ? 'istudio-spin' : ''} />
                      {t('刷新草稿预览', 'Refresh Preview')}
                    </button>
                  </div>
                  {allFacts.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {t('当前底稿尚无 Fact 硬事实，请先在「供需五步底稿」中录入。', 'No Hard Facts yet — add them in the 5-Step Sheet first.')}
                    </div>
                  ) : (
                    <div style={{ maxHeight: 150, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {allFacts.map((f) => {
                        const checked = selectedFactIds.includes(f.factKey);
                        const pending = !['A', 'B', 'C'].includes(f.grade);
                        return (
                          <label
                            key={f.factKey}
                            style={{
                              display: 'flex',
                              alignItems: 'flex-start',
                              gap: 6,
                              fontSize: 12,
                              cursor: pending ? 'not-allowed' : 'pointer',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={pending}
                              onChange={() => handleTogglePromoteFact(f.factKey)}
                            />
                            <span className={`istudio-badge ${pending ? 'istudio-badge-yellow' : 'istudio-badge-green'}`}>
                              {f.grade ? t(`${f.grade}级`, `G-${f.grade}`) : t('未定级', 'Unrated')}
                              {pending && t(' · 待核', ' · Pending review')}
                            </span>
                            <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                              [{f.side}]
                            </span>
                            <span style={{ flex: 1 }}>
                              {f.text || t('（空内容）', '(empty)')}{' '}
                              <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>
                                — {f.source || t('缺来源', 'No Source')} {f.date}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {loadingPromote ? (
                <div className="istudio-empty">
                  <Loader2 size={18} className="istudio-spin" style={{ marginBottom: 6 }} />
                  <div>{t('正在编译 Markdown 与计算 Unified Diff...', 'Compiling Markdown & computing Unified Diff...')}</div>
                </div>
              ) : promotePreviewData ? (
                <>
                  {/* Target path + audit alert */}
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12, fontWeight: 700 }}>{t('目标路径：', 'Target Path:')}</span>
                      <span className="istudio-slug-badge">{promotePreviewData.targetPath}</span>
                      <span
                        className={`istudio-badge ${
                          promotePreviewData.exists ? 'istudio-badge-yellow' : 'istudio-badge-teal'
                        }`}
                      >
                        {promotePreviewData.exists
                          ? t('将更新已有文件（写入前自动备份至 backups/）', 'Updating existing file (auto-backed up to backups/)')
                          : t('新建专题文件', 'New Topic File')}
                      </span>
                    </div>

                    {promoteTarget === 'topic' && (
                      <div className="istudio-seg-group">
                        <button
                          type="button"
                          className={`istudio-seg-btn ${
                            promoteViewTab === 'diff' ? 'istudio-seg-btn-active' : ''
                          }`}
                          onClick={() => setPromoteViewTab('diff')}
                        >
                          {t('Unified Diff 预览', 'Unified Diff')}
                        </button>
                        <button
                          type="button"
                          className={`istudio-seg-btn ${
                            promoteViewTab === 'markdown' ? 'istudio-seg-btn-active' : ''
                          }`}
                          onClick={() => setPromoteViewTab('markdown')}
                        >
                          {t('查看/微调编译全文', 'Edit Compiled MD')}
                        </button>
                      </div>
                    )}
                  </div>

                  {promoteConflictNotice && (
                    <div
                      className="istudio-inline-warn"
                      style={{ justifyContent: 'space-between', alignItems: 'center' }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <AlertTriangle size={14} /> {promoteConflictNotice}
                      </span>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-primary"
                        disabled={loadingPromote}
                        onClick={() => void fetchPromotePreview(project.id, 'topic')}
                      >
                        <RefreshCw size={11} className={loadingPromote ? 'istudio-spin' : ''} />
                        {t('重新预览 Diff', 'Refresh Diff')}
                      </button>
                    </div>
                  )}

                  {promotePreviewData.auditReport.redCount > 0 && (
                    <div className="istudio-inline-warn" style={{ alignItems: 'flex-start' }}>
                      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                      <div>
                        <strong>
                          {t(
                            `风险审计警告：当前存在 ${promotePreviewData.auditReport.redCount} 项红标未解决`,
                            `Risk Audit Warning: ${promotePreviewData.auditReport.redCount} unresolved red alert(s)`
                          )}
                        </strong>
                        <div style={{ fontWeight: 400, marginTop: 2 }}>
                          {promotePreviewData.auditReport.issues
                            .filter((i) => i.severity === 'red')
                            .map((i) => `• ${i.title}`)
                            .join('  ')}
                        </div>
                      </div>
                    </div>
                  )}

                  {promoteTarget === 'topic' ? (
                    promoteViewTab === 'diff' ? (
                      <div className="istudio-diff-viewer">
                        {(promotePreviewData.diffPreview || t('（无差异变更）', '(No diff changes)'))
                          .split('\n')
                          .map((line, i) => {
                            let cls = 'istudio-diff-line';
                            if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
                              cls += ' istudio-diff-hunk';
                            } else if (line.startsWith('+')) {
                              cls += ' istudio-diff-add';
                            } else if (line.startsWith('-')) {
                              cls += ' istudio-diff-del';
                            }
                            return (
                              <div key={i} className={cls}>
                                {line || ' '}
                              </div>
                            );
                          })}
                      </div>
                    ) : (
                      <textarea
                        className="istudio-textarea istudio-mono"
                        rows={16}
                        style={{ fontSize: 11.5 }}
                        value={promoteEditedMd}
                        onChange={(e) => setPromoteEditedMd(e.target.value)}
                      />
                    )
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {cognitionPreviewStale && (
                        <div className="istudio-inline-caution">
                          <AlertTriangle size={12} />
                          <span>
                            {t(
                              '勾选项正在同步最新认知卡草稿预览，提交时将按当前勾选严格过滤。',
                              'Syncing latest draft preview; submission strictly filters by your current selection.'
                            )}
                          </span>
                        </div>
                      )}
                      <div className="istudio-diff-viewer" style={{ padding: 10 }}>
                        <pre className="istudio-merge-pre" style={{ margin: 0 }}>
                          {formatReadableValue(displayedCognitionCandidates, lang)}
                        </pre>
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </div>

            <div className="istudio-modal-foot">
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {promoteTarget === 'topic'
                  ? t(
                      '安全写入机制：仅在点击右侧确认按钮后才执行磁盘写入并自动生成 backups/ 快照。',
                      'Safe write: disk write & automatic backups/ snapshot happen only after clicking Confirm.'
                    )
                  : t(
                      '精选 Fact 转为认知卡草稿后，可继续在认知库中审核入库。',
                      'Promoted Fact drafts can be reviewed and committed in the Cognition Library.'
                    )}
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="istudio-btn"
                  disabled={committingPromote}
                  onClick={() => setPromoteModalOpen(false)}
                >
                  {t('取消', 'Cancel')}
                </button>
                {promoteTarget === 'topic' ? (
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-primary"
                    disabled={loadingPromote || committingPromote || !promotePreviewData}
                    onClick={() => void handleCommitPromoteTopic()}
                  >
                    {committingPromote ? (
                      <Loader2 size={13} className="istudio-spin" />
                    ) : (
                      <Check size={13} />
                    )}
                    {t('确认写入并自动备份', 'Confirm Write & Backup')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="istudio-btn istudio-btn-primary"
                    disabled={
                      loadingPromote ||
                      selectedFactIds.length === 0 ||
                      (!cognitionPreviewStale && displayedCognitionCandidates.length === 0)
                    }
                    onClick={() => void handleDispatchFactsToCognition()}
                  >
                    <Sparkles size={13} />
                    {t(
                      `发送 ${displayedCognitionCandidates.length} 条草稿至认知库`,
                      `Send ${displayedCognitionCandidates.length} Draft(s) to Cognition`
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default IndustryStudioView;
