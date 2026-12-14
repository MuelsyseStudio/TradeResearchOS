import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightCircle,
  Bot,
  CheckCircle2,
  ClipboardCopy,
  Download,
  Eye,
  FileAudio,
  FileJson,
  FileText,
  Flame,
  GitBranch,
  ImagePlus,
  Layers,
  Loader2,
  Mic,
  MicOff,
  Package,
  Radio,
  ScanSearch,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { useEventStreamStatus, useSseEvent } from '../contexts/EventStreamContext';
import { HlgResultGraph, HlgGraphHistory } from './HlgResultGraph';
import type {
  AiIngestionResult,
  AiProvider,
  AiSafeConfig,
  BackgroundJobSummary,
  ExtractedDoc,
  PdfVisualCandidate,
  VisionCapabilityInfo,
} from '../types';
import { AiProviderPicker, isAiProviderReady } from './AiProviderPicker';
import {
  formatVisualCategoryLabel,
  isImageFile,
  parsePageSpec,
  spliceVisionMarkdownIntoPlainText,
} from '../utils/pdfVisionSplice';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';

type ExtractMode = 'fast_ai' | 'hlg_deep' | 'hlg_handoff';

interface HlgRationale {
  mechanism?: string;
  preconditions?: string;
  invalidationTrigger?: string;
  evidenceRefs?: string[];
}

interface HlgPdfMeta {
  totalPages: number;
  parsedPages: number;
  truncatedPages: number;
  truncated: boolean;
  maxPages?: number;
  tablesDetected?: number;
  scannedWarningPages?: number[];
  pendingPages?: number[];
  effectiveTextPages?: number;
  extractor?: string;
  visionPages?: number[];
  visionPagesCount?: number;
}

const reviewGroups = [
  ['added', '新增'], ['corrections', '增订与纠正'], ['counters', '反证'],
  ['duplicates', '疑似重复'], ['impact', '涉及主题'], ['gaps', '待核缺口'],
] as const;
type ImportReview = Record<typeof reviewGroups[number][0], string[]>;

interface HlgMeta {
  sourceId?: string;
  graphHash?: string;
  stageStatus?: string;
  preAuditWarnings?: string[];
  auditFlags?: string[];
  hlgNodesCount?: number;
  hlgEdgesCount?: number;
  verifiedEdgesCount?: number;
  flaggedEdgesCount?: number;
  propositionsTotal?: number;
  propositionsKept?: number;
  stagingIds?: string[];
  committedStagingIds?: string[];
  committedCount?: number;
  pdfMeta?: HlgPdfMeta;
  claimIndex?: Array<{
    id: string; type: string; statement: string; anchor?: string; ambiguous?: boolean; occurrence?: number;
    forecast?: { pairs: { subject: string; horizon: string }[]; missingTerms: boolean };
    ranges?: Array<{ text: string; anchor?: string; sourceStart?: number | null; sourceEnd?: number | null }>;
  }>;
  versionDiff?: {
    changed: { title: string; reason: string; previousStatus?: string; previousNote?: string;
      added: [string, string, string][]; removed: [string, string, string][] }[];
    unmatchedPrevious: { title: string; status: string; stagingId: string }[];
  };
  draftOutcomes?: Array<{ title: string; outcome: string; reason?: string }>;
  rationaleSummary?: {
    edgeId?: string;
    relationType?: string;
    fromLabel?: string;
    toLabel?: string;
    mechanism?: string;
    preconditions?: string;
    invalidationTrigger?: string;
    verificationStatus?: string;
    concernTags?: string[];
  }[];
}

interface HlgTaskPreview {
  fileName?: string;
  taskFile?: string;
  sizeBytes?: number;
  sourceId?: string;
  stage?: string;
  batchId?: string;
  subBatchIndex?: number;
  subBatchTotal?: number;
  graphHash?: string;
  importCommand?: string;
  systemPromptPreview?: string;
  userPromptPreview?: string;
  fullPacketJson?: string;
}

interface HlgHandoffBatchDescriptor {
  batchId: string;
  taskFile: string;
  stage: string;
  itemCount: number;
  subBatchIndex?: number;
  subBatchTotal?: number;
  imported: boolean;
  taskPreview?: HlgTaskPreview | null;
}

interface HlgHandoffBundle {
  sourceId: string;
  stage: string;
  taskFile?: string;
  taskFiles?: string[];
  batches?: HlgHandoffBatchDescriptor[];
  subBatchCount?: number;
  remainingBatchCount?: number;
  batchId?: string;
  graphHash?: string;
  taskPreview?: HlgTaskPreview | null;
  preAuditWarnings?: string[];
  pdfMeta?: HlgPdfMeta | null;
  hlgStats?: {
    charCount?: number;
    chunksCount?: number;
    chaptersCount?: number;
    deduplicated?: boolean;
    auditFlags?: string[];
    parsedPages?: number;
    totalPages?: number;
    truncatedPages?: number;
    pdfTruncated?: boolean;
  };
}

interface HlgBridgeStatus {
  ok: boolean;
  available: boolean;
  pdfVenvOk?: boolean;
  defaultMaxPages?: number;
  kbV2Dir?: string;
  kbTotalCards?: number | null;
  budget?: {
    dayKey: string;
    callsCount: number;
    totalTokens: number;
    totalCostCny: number;
    limits?: { maxDailyCostCny?: number };
  } | null;
}

const HLG_STAGE_STEPS = [
  { key: 'ingest', label: '1.切片与预审' },
  { key: 'prefilter', label: '2.预筛去噪' },
  { key: 'propositionize', label: '3.原子命题' },
  { key: 'extract_hlg', label: '4.机理与关系' },
  { key: 'verify_conflicts', label: '5.冲突核验' },
  { key: 'compile', label: '6.编译入库' },
] as const;

function inferHlgProgressFromStage(stageText: string): { stageKey: string; pct: number } {
  const s = String(stageText || '').toLowerCase();
  if (s.includes('compile') || s.includes('编译')) return { stageKey: 'compile', pct: 95 };
  if (s.includes('verify_conflicts') || s.includes('冲突')) return { stageKey: 'verify_conflicts', pct: 82 };
  if (s.includes('extract_hlg') || s.includes('图谱') || s.includes('rationale')) return { stageKey: 'extract_hlg', pct: 64 };
  if (s.includes('propositionize') || s.includes('命题')) return { stageKey: 'propositionize', pct: 45 };
  if (s.includes('prefilter') || s.includes('预筛')) return { stageKey: 'prefilter', pct: 26 };
  if (s.includes('ingest') || s.includes('切片')) return { stageKey: 'ingest', pct: 14 };
  return { stageKey: 'ingest', pct: 8 };
}

function sanitizeIngestionDisplayText(raw: string | null | undefined): string {
  return sanitizeDisplayText(raw);
}

function relationPreview(candidate: Record<string, unknown>) {
  const links = candidate.relations;
  if (links === undefined) return null;
  if (!Array.isArray(links)) {
    return <div style={{ color: 'var(--crimson)' }}>关联格式无效，须核对关系类型和编号才能写入。</div>;
  }
  const labels: Record<string, string> = {
    uses_method: '使用方法', conflicts_with: '存在冲突', related_to: '相关',
  };
  return (
    <div style={{ color: 'var(--text-secondary)', overflowWrap: 'anywhere' }}>
      <strong>待核对关系</strong>
      {!links.length && ' · 明确无关联，不按正文补推'}
      {links.map((edge, i) => (
        <div key={i}>
          {labels[String(edge?.type)] || '未识别'} · {sanitizeIngestionDisplayText(String(edge?.target || '缺少编号'))}
          {edge?.note && ' · ' + sanitizeIngestionDisplayText(String(edge.note))}
        </div>
      ))}
    </div>
  );
}

function extractCommittedKbIdsFromReceipt(commitRes?: any): { kbIds: string[]; backupId: string } {
  const ids: string[] = [];
  const pushId = (val: unknown) => {
    const s = String(val || '').trim();
    if (!s) return;
    const m = s.match(/\b((?:M|C|CF):\d{2,3})\b/i);
    if (m) {
      ids.push(m[1].toUpperCase());
      return;
    }
    const fm = s.match(/(?:^|\/)(M|C|CF)-(\d{2,3})\.md$/i);
    if (fm) {
      ids.push(`${fm[1].toUpperCase()}:${fm[2]}`);
    }
  };
  if (Array.isArray(commitRes?.committedKbIds)) {
    for (const x of commitRes.committedKbIds) pushId(x);
  }
  if (Array.isArray(commitRes?.targetIds)) {
    for (const x of commitRes.targetIds) pushId(x);
  }
  if (Array.isArray(commitRes?.manifest?.files)) {
    for (const f of commitRes.manifest.files) {
      pushId(f?.label);
      pushId(f?.relToProject);
    }
  }
  if (Array.isArray(commitRes?.files)) {
    for (const f of commitRes.files) {
      pushId(f?.label);
      pushId(f?.key);
    }
  }
  const backupId = String(commitRes?.backupId || '').trim();
  return { kbIds: [...new Set(ids)], backupId };
}

interface AiIngestionModalProps {
  open: boolean;
  targetLibrary: 'methodology' | 'cognition';
  initialMode?: 'document' | 'voice';
  aiConfig: AiSafeConfig | null;
  recentIngestJob?: BackgroundJobSummary | null;
  onJobStarted?: (job: BackgroundJobSummary) => void;
  onJobFinished?: () => void;
  onClose: () => void;
  onOpenAiSettings: () => void;
  onFillNewCardForm: (cardData: Record<string, any>) => void;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: (commitRes?: any) => void) => void;
  onToast: (msg: string) => void;
}

function nowStampShort() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtMMSS(sec: number) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 工作模式一：AI 文献 / 文档 / 语音速记智能转化工作台
 * - 支持上传 .pdf / .docx / .md / .txt / .html / .csv / .json、直接粘贴文章、
 *   以及「浏览器实时中文语音听写 / 高保真麦克风录音转写 / 上传 .mp3/.m4a/.wav 语音文件」并一键 AI 转化！
 * - 支持全站 9 大引擎（Codex 官方套餐 / Gemini CLI / DeepSeek / 通义千问 / Kimi / 智谱 GLM / Gemini / GPT / 自定义接口）
 * - 后台异步持久化运行，关闭弹窗或切换页面均不中断
 */
export const AiIngestionModal: React.FC<AiIngestionModalProps> = ({
  open,
  targetLibrary,
  initialMode = 'document',
  aiConfig,
  recentIngestJob,
  onJobStarted,
  onJobFinished,
  onClose,
  onOpenAiSettings,
  onFillNewCardForm,
  onRequestMutation,
  onToast,
}) => {
  const isMethod = targetLibrary === 'methodology';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const audioFileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const uploadSeqRef = useRef(0);
  const visionAbortRef = useRef<AbortController | null>(null);

  const [sourceName, setSourceName] = useState('');
  const [batchNote, setBatchNote] = useState(isMethod ? '研报/文献AI转化批次' : '产业研报AI转化批次');
  const [hint, setHint] = useState('');
  const [sourceText, setSourceText] = useState('');
  const [extractedMeta, setExtractedMeta] = useState<ExtractedDoc | null>(null);
  const [rawUploadedFile, setRawUploadedFile] = useState<{ fileName: string; base64: string; sizeBytes: number } | null>(null);
  const [extracting, setExtracting] = useState(false);

  // 多模态识图（产业链截图 + PDF 内嵌产业链/图表页自动视觉补抽）
  const [visionStatus, setVisionStatus] = useState<VisionCapabilityInfo | null>(null);
  const [autoPdfVision, setAutoPdfVision] = useState<boolean>(true);
  const [selectedVisionPages, setSelectedVisionPages] = useState<number[]>([]);
  const [customVisionPagesInput, setCustomVisionPagesInput] = useState<string>('');
  const [pdfVisionSupplements, setPdfVisionSupplements] = useState<
    Record<number, { markdown: string; imageType: string; provider: string; model: string }>
  >({});
  const [pdfVisionRunning, setPdfVisionRunning] = useState<boolean>(false);
  const [pdfVisionProgress, setPdfVisionProgress] = useState<{
    current: number;
    total: number;
    page: number;
    detail: string;
  } | null>(null);
  const [imageParsing, setImageParsing] = useState<boolean>(false);
  const [uploadedImages, setUploadedImages] = useState<
    { id: string; name: string; dataUrl: string; imageType: string; chars: number; provider?: string; model?: string }[]
  >([]);

  // 3-Mode Extraction Switcher ('fast_ai' | 'hlg_deep' | 'hlg_handoff')
  const [extractMode, setExtractMode] = useState<ExtractMode>('fast_ai');
  const [hlgMaxPages, setHlgMaxPages] = useState<number>(120);
  const [hlgStatus, setHlgStatus] = useState<HlgBridgeStatus | null>(null);
  const [activeJobStage, setActiveJobStage] = useState<string>('');
  const [activeJobPct, setActiveJobPct] = useState<number>(0);
  const [activeJobIsHlg, setActiveJobIsHlg] = useState<boolean>(false);
  const [handoffLoading, setHandoffLoading] = useState<boolean>(false);
  const [handoffBundle, setHandoffBundle] = useState<HlgHandoffBundle | null>(null);
  const [selectedHandoffBatchId, setSelectedHandoffBatchId] = useState<string>('');
  const [handoffImportJson, setHandoffImportJson] = useState<string>('');
  const [handoffImporting, setHandoffImporting] = useState<boolean>(false);

  // 语音输入与录音转写状态
  const [voicePanelOpen, setVoicePanelOpen] = useState(initialMode === 'voice');
  const [isVoiceInput, setIsVoiceInput] = useState(initialMode === 'voice');
  const [isListening, setIsListening] = useState(false); // Web Speech API 实时中文听写
  const [interimText, setInterimText] = useState('');
  const [voiceSec, setVoiceSec] = useState(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [isRecordingAudio, setIsRecordingAudio] = useState(false); // MediaRecorder 高保真录音
  const [transcribingAudio, setTranscribingAudio] = useState(false);
  const [autoConvertAfterVoice, setAutoConvertAfterVoice] = useState(true);

  const recognitionRef = useRef<any>(null);
  const keepListeningRef = useRef(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const mediaStreamRef = useRef<MediaStream | null>(null);

  const [selectedProvider, setSelectedProvider] = useState<AiProvider>(aiConfig?.provider || 'codex_cli');
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJobStartedAt, setActiveJobStartedAt] = useState<number>(Date.now());
  const [elapsedSec, setElapsedSec] = useState(0);
  const [result, setResult] = useState<AiIngestionResult | null>(null);
  const hlgMeta = (result as (AiIngestionResult & { hlgMeta?: HlgMeta }) | null)?.hlgMeta;
  const [auditInfo, setAuditInfo] = useState<{ provider: string; model: string; latencyMs: number; sourceChars: number } | null>(null);
  const [committedKeys, setCommittedKeys] = useState<Set<string>>(new Set());
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const reviewSummary = (result as (AiIngestionResult & { reviewSummary?: ImportReview }) | null)?.reviewSummary;
  useEffect(() => {
    setSelectedKeys(new Set());
    setCommittedKeys(new Set());
  }, [result]);

  const [showJsonImport, setShowJsonImport] = useState(false);
  const [manualJson, setManualJson] = useState('');

  const appliedJobIds = useRef<Set<string>>(new Set());
  const onJobFinishedRef = useRef(onJobFinished);
  const onToastRef = useRef(onToast);
  onJobFinishedRef.current = onJobFinished;
  onToastRef.current = onToast;

  const running = Boolean(activeJobId);

  useEffect(() => {
    if (open && initialMode === 'voice') {
      setVoicePanelOpen(true);
      setIsVoiceInput(true);
      setRawUploadedFile(null);
      setExtractedMeta(null);
      if (!sourceName) setSourceName(`语音口述速记 ${nowStampShort()}`);
      setBatchNote(isMethod ? '方法论语音速记AI转化' : '行业认知语音速记AI转化');
    }
  }, [open, initialMode, isMethod]);

  useEffect(() => {
    if (aiConfig?.provider) {
      setSelectedProvider(aiConfig.provider);
    }
  }, [aiConfig?.provider]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .getHlgBridgeStatus()
      .then((res) => {
        if (!cancelled) setHlgStatus(res as HlgBridgeStatus);
      })
      .catch(() => {
        // non-fatal if HLG route not yet active
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .getVisionStatus(selectedProvider)
      .then((res) => {
        if (!cancelled) setVisionStatus(res);
      })
      .catch(() => {
        // non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedProvider]);

  useEffect(() => {
    return () => {
      visionAbortRef.current?.abort();
    };
  }, []);

  // 语音/录音计时器
  useEffect(() => {
    if (!isListening && !isRecordingAudio) {
      setVoiceSec(0);
      return;
    }
    const start = Date.now();
    const timer = setInterval(() => {
      setVoiceSec(Math.floor((Date.now() - start) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [isListening, isRecordingAudio]);

  // 组件卸载时释放麦克风与识别器
  useEffect(() => {
    return () => {
      keepListeningRef.current = false;
      try {
        recognitionRef.current?.stop?.();
      } catch {
        // ignore
      }
      try {
        mediaRecorderRef.current?.stop?.();
        mediaStreamRef.current?.getTracks?.().forEach((t) => t.stop());
      } catch {
        // ignore
      }
    };
  }, []);

  // 浏览器刷新后如后端仍有正在跑的同库转化任务，自动接管并恢复 HLG 模式徽章与真实 pct 进度
  useEffect(() => {
    if (
      !activeJobId &&
      recentIngestJob &&
      recentIngestJob.status === 'running' &&
      !appliedJobIds.current.has(recentIngestJob.id)
    ) {
      setActiveJobId(recentIngestJob.id);
      const ts = recentIngestJob.startedAt ? new Date(recentIngestJob.startedAt).getTime() : Date.now();
      setActiveJobStartedAt(Number.isFinite(ts) ? ts : Date.now());
      const jobExtractMode = String((recentIngestJob.meta as Record<string, any> | undefined)?.extractMode || '');
      const isHlgJob =
        jobExtractMode === 'hlg_deep' ||
        jobExtractMode === 'hlg_handoff' ||
        /HLG|深度解析/i.test(String(recentIngestJob.title || ''));
      setActiveJobIsHlg(isHlgJob);
      if (jobExtractMode === 'hlg_deep' || jobExtractMode === 'hlg_handoff') {
        setExtractMode(jobExtractMode);
      }
      if (recentIngestJob.stage) {
        setActiveJobStage(sanitizeIngestionDisplayText(recentIngestJob.stage));
      }
      const initialPct = Number((recentIngestJob as any).pct ?? (recentIngestJob as any).progress);
      if (Number.isFinite(initialPct) && initialPct > 0) {
        setActiveJobPct(initialPct);
      }
    }
  }, [activeJobId, recentIngestJob]);

  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef(sseConnected);
  sseConnectedRef.current = sseConnected;

  const inspectActiveJob = useCallback(
    async (jobId: string) => {
      try {
        const res = await api.getJob(jobId);
        const job = res.job;
        const jobMode = String((job.meta as Record<string, any> | undefined)?.extractMode || '');
        if (jobMode === 'hlg_deep' || jobMode === 'hlg_handoff') {
          setActiveJobIsHlg(true);
        }
        const explicitPct = Number((job as any).pct ?? (job as any).progress);
        if (job.stage) {
          setActiveJobStage(sanitizeIngestionDisplayText(job.stage));
          const inferred = inferHlgProgressFromStage(job.stage);
          setActiveJobPct(Number.isFinite(explicitPct) && explicitPct > 0 ? explicitPct : inferred.pct);
        } else if (Number.isFinite(explicitPct) && explicitPct > 0) {
          setActiveJobPct(explicitPct);
        }
        if (job.status === 'completed') {
          setActiveJobId(null);
          setActiveJobStage('');
          setActiveJobPct(100);
          onJobFinishedRef.current?.();
          if (job.result?.result && !appliedJobIds.current.has(job.id)) {
            appliedJobIds.current.add(job.id);
            setResult(job.result.result);
            setAuditInfo(job.result.auditTrail || null);
            setCommittedKeys(new Set());
            onToastRef.current(
              `后台${isMethod ? '方法论' : '认知库'}文献转化完成！提炼新增候选 ${job.result.result.newCards.length} 张、增订 ${job.result.result.amendments.length} 处`
            );
          } else if (job.result?.mode === 'handoff' && job.result?.sourceId && !appliedJobIds.current.has(job.id)) {
            appliedJobIds.current.add(job.id);
            const hb = job.result as HlgHandoffBundle;
            setHandoffBundle(hb);
            setSelectedHandoffBatchId(hb.batchId || hb.batches?.[0]?.batchId || '');
            onToastRef.current(`离线分析包已导出（阶段：${sanitizeIngestionDisplayText(job.result.stage)}）`);
          }
        } else if (job.status === 'failed' || job.status === 'cancelled') {
          appliedJobIds.current.add(job.id);
          setActiveJobId(null);
          setActiveJobStage('');
          setActiveJobPct(0);
          onJobFinishedRef.current?.();
          onToastRef.current(
            job.status === 'cancelled'
              ? '后台文献转化任务已取消'
              : `后台文献转化失败：${sanitizeIngestionDisplayText(job.error) || '未知错误'}`
          );
        }
      } catch {
        // retry next tick
      }
    },
    [isMethod]
  );

  useSseEvent(
    'job_update',
    (payload) => {
      if (!activeJobId || !payload?.job || payload.job.id !== activeJobId) return;
      const j = payload.job;
      if (j.stage) {
        setActiveJobStage(sanitizeIngestionDisplayText(j.stage));
        const inferred = inferHlgProgressFromStage(j.stage);
        const explicitPct = Number((j as any).pct ?? (j as any).progress);
        setActiveJobPct(Number.isFinite(explicitPct) && explicitPct > 0 ? explicitPct : inferred.pct);
      }
      if (j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled') {
        void inspectActiveJob(activeJobId);
      }
    },
    Boolean(activeJobId)
  );

  // 后台进度追踪：优先 SSE 推送，仅在 SSE 断线时降级轮询（后台标签暂停）
  useEffect(() => {
    if (!activeJobId) {
      setElapsedSec(0);
      return;
    }
    const updateElapsed = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setElapsedSec(Math.max(0, Math.floor((Date.now() - activeJobStartedAt) / 1000)));
    };
    updateElapsed();
    const tick = setInterval(updateElapsed, 1000);
    void inspectActiveJob(activeJobId);

    const poll = !sseConnected
      ? setInterval(() => {
          if (sseConnectedRef.current) return;
          if (typeof document !== 'undefined' && document.hidden) return;
          void inspectActiveJob(activeJobId);
        }, 2000)
      : null;

    return () => {
      clearInterval(tick);
      if (poll) clearInterval(poll);
    };
  }, [activeJobId, activeJobStartedAt, sseConnected, inspectActiveJob]);

  const handleLoadCompletedJob = async (jobId: string) => {
    try {
      const res = await api.getJob(jobId);
      if (res.job.result?.result) {
        setResult(res.job.result.result);
        setAuditInfo(res.job.result.auditTrail || null);
        setCommittedKeys(new Set());
        onToast('已从本地后台缓存载入上次 AI 转化结果！');
      }
    } catch (err: any) {
      onToast(`恢复失败：${sanitizeIngestionDisplayText(err.message)}`);
    }
  };

  if (!open) return null;

  const isProviderReady = (p: AiProvider) => isAiProviderReady(aiConfig, p);

  const runPdfVisionOnPages = async (
    pagesToRun: number[],
    opts: {
      pdfToken?: string;
      base64?: string;
      fileName: string;
      candidates?: PdfVisualCandidate[];
    }
  ) => {
    const uniquePages = [...new Set(pagesToRun.filter((p) => Number.isInteger(p) && p >= 1))]
      .sort((a, b) => a - b)
      .slice(0, 12);
    if (uniquePages.length === 0) {
      onToast('请至少选择或输入 1 个有效 PDF 页码。');
      return;
    }
    visionAbortRef.current?.abort();
    const ctrl = new AbortController();
    visionAbortRef.current = ctrl;
    setPdfVisionRunning(true);

    const candMap = new Map((opts.candidates || []).map((c) => [c.page, c]));
    let okCount = 0;
    let skippedCount = 0;
    let failCount = 0;
    let usedModelLabel = '';
    let fallbackTip = '';

    try {
      for (let i = 0; i < uniquePages.length; i++) {
        if (ctrl.signal.aborted) break;
        const pageNum = uniquePages[i];
        const cand = candMap.get(pageNum);
        const hintLabel = cand?.titleHint
          ? cand.titleHint.slice(0, 22)
          : cand
          ? formatVisualCategoryLabel(cand.category)
          : '视觉图表解析';
        setPdfVisionProgress({
          current: i + 1,
          total: uniquePages.length,
          page: pageNum,
          detail: `第 ${pageNum} 页 · ${hintLabel}`,
        });

        try {
          const res = await api.analyzePdfVisionPages(
            {
              pdfToken: opts.pdfToken || undefined,
              base64: opts.pdfToken ? undefined : opts.base64,
              fileName: opts.fileName,
              pages: [pageNum],
              hint: hint || undefined,
              provider: selectedProvider,
              concurrency: 1,
            },
            ctrl.signal
          );
          if (res.model) usedModelLabel = res.model;
          if (res.fallbackFrom && res.warnings?.[0]) fallbackTip = res.warnings[0];
          const first = res.results?.[0];
          const md = res.supplementsByPage?.[String(pageNum)];
          if (md) {
            okCount += 1;
            setPdfVisionSupplements((prev) => ({
              ...prev,
              [pageNum]: {
                markdown: md,
                imageType: first?.imageType || '产业链/图表',
                provider: first?.provider || res.provider || '',
                model: first?.model || res.model || '',
              },
            }));
            setSourceText((prev) => spliceVisionMarkdownIntoPlainText(prev, pageNum, md));
          } else if (first?.status === 'skipped') {
            skippedCount += 1;
          } else if (first?.status === 'error') {
            failCount += 1;
          }
        } catch (pageErr: any) {
          if (pageErr?.name === 'AbortError' || ctrl.signal.aborted) break;
          failCount += 1;
          if (uniquePages.length === 1) {
            onToast(`第 ${pageNum} 页视觉解析失败：${sanitizeIngestionDisplayText(pageErr.message)}`);
          }
        }
      }

      if (ctrl.signal.aborted) {
        onToast(`已停止 PDF 视觉识图（已回填 ${okCount} 页至正文）。`);
      } else {
        const parts = [`已完成 PDF 视觉补抽：成功回填 ${okCount} 页`];
        if (skippedCount > 0) parts.push(`跳过装饰页 ${skippedCount} 页`);
        if (failCount > 0) parts.push(`失败 ${failCount} 页`);
        if (usedModelLabel) parts.push(`引擎：${usedModelLabel}`);
        onToast(parts.join(' · ') + (fallbackTip ? `（${fallbackTip}）` : ''));
      }
    } finally {
      if (visionAbortRef.current === ctrl) visionAbortRef.current = null;
      setPdfVisionRunning(false);
      setPdfVisionProgress(null);
    }
  };

  const handleImageFilesSelected = async (files: File[], { append = false } = {}) => {
    const validFiles = (files || []).filter((f) => f && isImageFile(f));
    if (validFiles.length === 0) return;

    const seq = ++uploadSeqRef.current;
    visionAbortRef.current?.abort();
    setImageParsing(true);
    setIsVoiceInput(false);
    setHandoffBundle(null);
    setResult(null);

    let appendedCount = 0;
    try {
      for (let i = 0; i < validFiles.length; i++) {
        const file = validFiles[i];
        if (file.size > 15 * 1024 * 1024) {
          onToast(`图片 ${file.name} 超过 15MB 上限，已跳过。`);
          continue;
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error(`读取图片 ${file.name} 失败`));
          reader.readAsDataURL(file);
        });
        if (seq !== uploadSeqRef.current) return;

        const res = await api.extractDocument(file.name, dataUrl, {
          provider: selectedProvider,
          hint: hint || undefined,
        });
        if (seq !== uploadSeqRef.current) return;

        const shouldAppend = append || appendedCount > 0;
        setSourceText((prev) =>
          shouldAppend && prev.trim() ? `${prev.trim()}\n\n${res.extracted.text}` : res.extracted.text
        );
        if (!shouldAppend) {
          setRawUploadedFile(null);
          setExtractedMeta(res.extracted);
          setPdfVisionSupplements({});
          setSelectedVisionPages([]);
          setSourceName(file.name);
        } else if (!sourceName.trim()) {
          setSourceName(file.name);
        }
        setUploadedImages((prev) => [
          ...(shouldAppend ? prev : []),
          {
            id: `${Date.now()}_${i}`,
            name: file.name,
            dataUrl,
            imageType: res.extracted.visionInfo?.imageType || '产业链/图表',
            chars: res.extracted.extractedChars,
            provider: res.extracted.visionInfo?.provider,
            model: res.extracted.visionInfo?.model,
          },
        ]);
        appendedCount += 1;
        onToast(
          `识图完成 ${file.name}（${res.extracted.visionInfo?.imageType || '产业链/图表'} · ${res.extracted.extractedChars} 字${
            res.extracted.visionInfo?.model ? ` · ${res.extracted.visionInfo.model}` : ''
          }）`
        );
      }
    } catch (err: any) {
      if (seq === uploadSeqRef.current) {
        onToast(`产业链图片视觉解析失败：${sanitizeIngestionDisplayText(err.message)}`);
      }
    } finally {
      if (seq === uploadSeqRef.current) {
        setImageParsing(false);
        if (imageInputRef.current) imageInputRef.current.value = '';
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  };

  const handleModalPaste = (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgFiles: File[] = [];
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) {
          const ext = f.type.includes('jpeg') ? '.jpg' : f.type.includes('webp') ? '.webp' : '.png';
          imgFiles.push(new File([f], `粘贴产业链图_${nowStampShort().replace(/[:\s]/g, '')}${ext}`, { type: f.type || 'image/png' }));
        }
      }
    }
    if (imgFiles.length === 0) return;
    e.preventDefault();
    handleImageFilesSelected(imgFiles, { append: Boolean(sourceText.trim()) });
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    if (isImageFile(file)) {
      await handleImageFilesSelected([file], { append: Boolean(sourceText.trim()) });
      return;
    }

    const seq = ++uploadSeqRef.current;
    visionAbortRef.current?.abort();
    // P1-8: Clear previous preview & rawUploadedFile IMMEDIATELY so failed uploads never keep stale file!
    setExtractedMeta(null);
    setRawUploadedFile(null);
    setPdfVisionSupplements({});
    setSelectedVisionPages([]);
    setCustomVisionPagesInput('');
    setUploadedImages([]);
    setSourceText('');
    setHandoffBundle(null);
    setResult(null);
    setIsVoiceInput(false);
    setExtracting(true);
    try {
      if (file.size > 25 * 1024 * 1024) {
        throw new Error(`上传文件超过 25MB 上限（当前 ${(file.size / (1024 * 1024)).toFixed(1)} MB）。`);
      }
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取本地文件失败'));
        reader.readAsDataURL(file);
      });
      if (seq !== uploadSeqRef.current) return;
      setSourceName(file.name);
      try {
        const res = await api.extractDocument(file.name, base64, {
          provider: selectedProvider,
          hint: hint || undefined,
          scanPdfVisuals: true,
          maxScanPages: hlgMaxPages,
        });
        if (seq !== uploadSeqRef.current) return;
        setExtractedMeta(res.extracted);
        setSourceText(res.extracted.text);
        setRawUploadedFile({ fileName: file.name, base64, sizeBytes: file.size });
        if (res.extracted.visionCapability) {
          setVisionStatus(res.extracted.visionCapability);
        }
        const recPages = res.extracted.visualScan?.recommendedPages || [];
        setSelectedVisionPages(recPages);
        const chainCount = res.extracted.visualScan?.chainPages?.length || 0;
        const candCount = res.extracted.visualScan?.candidateCount || 0;
        onToast(
          `已解析 ${file.name}（${res.extracted.pageCount ? `${res.extracted.pageCount} 页，` : ''}${res.extracted.extractedChars} 字${
            candCount > 0 ? `；检测到 ${candCount} 页含图/产业链${chainCount > 0 ? `（含 ${chainCount} 页产业链图）` : ''}` : ''
          }）`
        );

        // 若开启自动识图且视觉引擎就绪，立刻后台逐页视觉解析推荐产业链/图表页并自动回填正文
        if (autoPdfVision && recPages.length > 0 && res.extracted.visionCapability?.available && res.extracted.pdfToken) {
          void runPdfVisionOnPages(recPages, {
            pdfToken: res.extracted.pdfToken,
            base64,
            fileName: file.name,
            candidates: res.extracted.visualScan?.candidates || [],
          });
        }
      } catch (extractErr: any) {
        if (seq !== uploadSeqRef.current) return;
        const isHlgNativeBinary = /\.(pdf|docx|pptx)$/i.test(file.name);
        if (isHlgNativeBinary && extractMode !== 'fast_ai') {
          setRawUploadedFile({ fileName: file.name, base64, sizeBytes: file.size });
          onToast(`轻提取未成功（${sanitizeIngestionDisplayText(extractErr.message)}），已仅保留当前新文件供深度解析`);
        } else {
          setRawUploadedFile(null);
          setSourceName('');
          onToast(`文档预览解析失败，已清空本次文件：${sanitizeIngestionDisplayText(extractErr.message)}`);
        }
      }
    } catch (err: any) {
      if (seq !== uploadSeqRef.current) return;
      setRawUploadedFile(null);
      setExtractedMeta(null);
      setSourceName('');
      onToast(`文档读取失败：${sanitizeIngestionDisplayText(err.message)}`);
    } finally {
      if (seq === uploadSeqRef.current) {
        setExtracting(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    }
  };

  const launchAiJob = async (textOverride?: string, voiceFlag?: boolean) => {
    const finalText = (textOverride !== undefined ? textOverride : sourceText).trim();
    const useVoice = voiceFlag !== undefined ? voiceFlag : isVoiceInput;
    const hasBinaryForHlg = Boolean(rawUploadedFile?.base64) && extractMode !== 'fast_ai';

    if (!hasBinaryForHlg && (!finalText || finalText.length < 20)) {
      onToast('内容过短（需至少 20 字），请继续语音口述、上传文档或补充文字材料。');
      return;
    }

    const origin = extractedMeta as (ExtractedDoc & {
      sourceSha256?: string; sourceVersion?: string; acquiredAt?: string; coverage?: object;
    }) | null;
    const fileOrigin = origin && textOverride === undefined
      ? { sourceSha256: origin.sourceSha256, sourceVersion: origin.sourceVersion, acquiredAt: origin.acquiredAt, coverage: origin.coverage }
      : {};
    const finalSourceName =
      sourceName.trim() || rawUploadedFile?.fileName || (useVoice ? `语音口述速记 ${nowStampShort()}` : '');
    const finalBatch = batchNote.trim() || (useVoice ? '语音速记AI转化批次' : '文献AI转化批次');

    const flatVisionSupplements: Record<string, string> = {};
    for (const [pKey, item] of Object.entries(pdfVisionSupplements)) {
      if (item?.markdown) flatVisionSupplements[String(pKey)] = item.markdown;
    }
    const hasPrecomputedVision = Object.keys(flatVisionSupplements).length > 0;
    const isPdfRaw = Boolean(rawUploadedFile && /\.pdf$/i.test(rawUploadedFile.fileName));
    const shouldAutoVisionInHlg = !hasPrecomputedVision && isPdfRaw && autoPdfVision && Boolean(visionStatus?.available);

    // Mode 3: HLG Offline Handoff (Zero API cost)
    if (extractMode === 'hlg_handoff') {
      setHandoffLoading(true);
      try {
        const res = (await api.startHlgIngestion({
          targetLibrary,
          fileName: rawUploadedFile?.fileName || finalSourceName,
          base64: rawUploadedFile?.base64 || undefined,
          sourceText: finalText,
          maxPages: hlgMaxPages,
          visionPageSupplements: hasPrecomputedVision ? flatVisionSupplements : undefined,
          enablePdfVision: shouldAutoVisionInHlg,
          visionPages: selectedVisionPages.length > 0 ? selectedVisionPages : undefined,
          provider: selectedProvider,
          meta: { ...fileOrigin, sourceName: finalSourceName, batchNote: finalBatch, hint, isVoiceInput: useVoice, maxPages: hlgMaxPages },
          mode: 'handoff',
        })) as {
          ok: boolean;
          mode?: string;
          job?: BackgroundJobSummary;
          handoff?: HlgHandoffBundle;
          sourceId?: string;
          stage?: string;
          taskFile?: string;
          taskFiles?: string[];
          batches?: HlgHandoffBatchDescriptor[];
          batchId?: string;
          graphHash?: string;
          taskPreview?: HlgTaskPreview | null;
          preAuditWarnings?: string[];
          pdfMeta?: HlgPdfMeta | null;
          hlgStats?: HlgHandoffBundle['hlgStats'];
        };
        const bundle: HlgHandoffBundle | null = res.handoff
          ? res.handoff
          : res.sourceId
          ? {
              sourceId: res.sourceId,
              stage: res.stage || 'prefilter',
              taskFile: res.taskFile,
              taskFiles: res.taskFiles,
              batches: res.batches,
              batchId: res.batchId,
              graphHash: res.graphHash,
              taskPreview: res.taskPreview,
              preAuditWarnings: res.preAuditWarnings,
              pdfMeta: res.pdfMeta,
              hlgStats: res.hlgStats,
            }
          : null;
        if (bundle) {
          setHandoffBundle(bundle);
          setSelectedHandoffBatchId(bundle.batchId || bundle.batches?.[0]?.batchId || '');
          onToast(
            `已导出离线分析包（sourceId=${bundle.sourceId}，阶段=${sanitizeIngestionDisplayText(bundle.stage)}${bundle.batches && bundle.batches.length > 1 ? `，共 ${bundle.batches.length} 批` : ''}），零 API 成本！`
          );
        } else if (res.job) {
          setActiveJobIsHlg(true);
          setActiveJobStartedAt(Date.now());
          setActiveJobStage(sanitizeIngestionDisplayText(res.job.stage) || '正在切片并导出离线分析包...');
          setActiveJobPct(30);
          setActiveJobId(res.job.id);
          onJobStarted?.(res.job);
        }
      } catch (err: any) {
        onToast(`导出离线分析包失败：${sanitizeIngestionDisplayText(err.message)}`);
      } finally {
        setHandoffLoading(false);
      }
      return;
    }

    if (!isProviderReady(selectedProvider)) {
      onToast('当前所选 AI 引擎尚未就绪，请先检查登录状态或填写 API Key。');
      onOpenAiSettings();
      return;
    }

    // Mode 2: HLG Deep In-Process Pipeline (5 stages + Rationale τ + PDF)
    if (extractMode === 'hlg_deep') {
      try {
        const res = (await api.startHlgIngestion({
          targetLibrary,
          fileName: rawUploadedFile?.fileName || finalSourceName,
          base64: rawUploadedFile?.base64 || undefined,
          sourceText: finalText,
          maxPages: hlgMaxPages,
          visionPageSupplements: hasPrecomputedVision ? flatVisionSupplements : undefined,
          enablePdfVision: shouldAutoVisionInHlg,
          visionPages: selectedVisionPages.length > 0 ? selectedVisionPages : undefined,
          meta: { ...fileOrigin, sourceName: finalSourceName, batchNote: finalBatch, hint, isVoiceInput: useVoice, maxPages: hlgMaxPages },
          mode: 'api',
          provider: selectedProvider,
        })) as { ok: boolean; job?: BackgroundJobSummary; result?: AiIngestionResult; auditTrail?: any };
        if (res.job) {
          setActiveJobIsHlg(true);
          setActiveJobStartedAt(Date.now());
          setActiveJobStage(sanitizeIngestionDisplayText(res.job.stage) || '深度拆解流程启动中...');
          setActiveJobPct(8);
          setActiveJobId(res.job.id);
          onJobStarted?.(res.job);
          onToast('深度拆解已转入后台运行（全文解析、核心机理与全库冲突核验），切页不中断！');
        } else if (res.result) {
          setResult(res.result);
          setAuditInfo(res.auditTrail || null);
          setCommittedKeys(new Set());
          onToast(`深度拆解完成：新增候选 ${res.result.newCards.length} 张`);
        }
      } catch (err: any) {
        onToast(`启动深度拆解失败：${sanitizeIngestionDisplayText(err.message)}`);
      }
      return;
    }

    // Mode 1: Fast AI (default)
    try {
      const res = await api.startAiIngestionJob(
        targetLibrary,
        finalText,
        { ...fileOrigin, sourceName: finalSourceName, batchNote: finalBatch, hint, isVoiceInput: useVoice },
        selectedProvider
      );
      setActiveJobIsHlg(false);
      setActiveJobStartedAt(Date.now());
      setActiveJobStage('');
      setActiveJobPct(0);
      setActiveJobId(res.job.id);
      onJobStarted?.(res.job);
      onToast(
        useVoice
          ? '语音内容已送入后台 AI 清洗并转化入库！关闭弹窗或切页均不中断，完成后顶栏会提醒。'
          : '文献转化已转入后台运行！关闭弹窗或切到其他页面都不会中断，完成后顶栏会提醒。'
      );
    } catch (err: any) {
      onToast(`启动后台转化失败：${sanitizeIngestionDisplayText(err.message)}`);
    }
  };

  const activeHandoffBatch =
    handoffBundle?.batches?.find((b) => b.batchId === selectedHandoffBatchId) ||
    handoffBundle?.batches?.find((b) => !b.imported) ||
    handoffBundle?.batches?.[0] ||
    null;

  const activeHandoffTaskPreview = activeHandoffBatch?.taskPreview || handoffBundle?.taskPreview || null;
  const activeHandoffTaskFile = activeHandoffBatch?.taskFile || handoffBundle?.taskFile || '';
  const activeHandoffBatchId = activeHandoffBatch?.batchId || handoffBundle?.batchId || '';

  const handleDownloadHandoffTask = () => {
    if (!activeHandoffTaskPreview?.fullPacketJson) {
      onToast(`任务包已保存至本地：${sanitizeIngestionDisplayText(activeHandoffTaskFile) || '工作台/data/handoff/'}`);
      return;
    }
    const blob = new Blob([activeHandoffTaskPreview.fullPacketJson], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = activeHandoffTaskPreview.fileName || `${handoffBundle?.sourceId}_${handoffBundle?.stage}.task.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyHandoffTask = async () => {
    const content = activeHandoffTaskPreview?.fullPacketJson || activeHandoffTaskFile || '';
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      onToast(
        activeHandoffTaskPreview?.fullPacketJson
          ? '已复制离线分析包到剪贴板，可交由外部工具处理后回导！'
          : '已复制任务包文件路径'
      );
    } catch (err: any) {
      onToast(`复制失败：${sanitizeIngestionDisplayText(err.message)}`);
    }
  };

  const handleImportHandoffJson = async () => {
    if (!handoffBundle?.sourceId || !handoffImportJson.trim()) {
      onToast('请粘贴外部 Agent 返回的本阶段 JSON 结果。');
      return;
    }
    setHandoffImporting(true);
    try {
      const res = (await api.importHlgHandoff({
        sourceId: handoffBundle.sourceId,
        stage: handoffBundle.stage,
        rawJson: handoffImportJson.trim(),
        targetLibrary,
        batchId: activeHandoffBatchId,
        graphHash: handoffBundle.graphHash || activeHandoffTaskPreview?.graphHash || '',
        meta: {
          sourceName: sourceName.trim() || rawUploadedFile?.fileName || '',
          batchNote: batchNote.trim() || '离线分析包批次',
        },
      })) as {
        ok: boolean;
        completed?: boolean;
        compiled?: boolean;
        stageCompleted?: boolean;
        sourceId: string;
        nextStage?: string;
        nextTaskFile?: string;
        nextTaskFiles?: string[];
        batches?: HlgHandoffBatchDescriptor[];
        nextSubBatchCount?: number;
        remainingBatchCount?: number;
        nextBatchId?: string;
        nextGraphHash?: string;
        nextTaskPreview?: HlgTaskPreview | null;
        result?: AiIngestionResult;
      };
      setHandoffImportJson('');
      if (res.completed && res.result) {
        setResult(res.result);
        setAuditInfo({
          provider: 'hlg_handoff',
          model: 'offline-agent',
          latencyMs: 0,
          sourceChars: handoffBundle.hlgStats?.charCount || sourceText.length,
        });
        setCommittedKeys(new Set());
        setHandoffBundle(null);
        setSelectedHandoffBatchId('');
        onToast(
          `离线分析包解析完成！共产出候选新卡 ${res.result.newCards.length} 张、冲突 ${res.result.conflicts.length} 项`
        );
      } else if (res.nextStage) {
        const nextBatchList = Array.isArray(res.batches) ? res.batches : undefined;
        const nextTargetBatchId =
          res.nextBatchId || nextBatchList?.find((b) => !b.imported)?.batchId || nextBatchList?.[0]?.batchId || '';
        setHandoffBundle((prev) => ({
          ...(prev || { sourceId: res.sourceId, stage: res.nextStage! }),
          sourceId: res.sourceId,
          stage: res.nextStage!,
          taskFile: res.nextTaskFile,
          taskFiles: res.nextTaskFiles,
          batches: nextBatchList,
          subBatchCount: res.nextSubBatchCount,
          remainingBatchCount: res.remainingBatchCount,
          batchId: nextTargetBatchId,
          graphHash: res.nextGraphHash,
          taskPreview: res.nextTaskPreview || null,
        }));
        setSelectedHandoffBatchId(nextTargetBatchId);
        onToast(
          res.stageCompleted === false && (res.remainingBatchCount || 0) > 0
            ? `子批次导入成功！当前阶段（${sanitizeIngestionDisplayText(res.nextStage)}）尚余 ${res.remainingBatchCount} 批待回导`
            : `本阶段校验导入成功！已自动生成下一阶段（${sanitizeIngestionDisplayText(res.nextStage)}）离线任务包`
        );
      }
    } catch (err: any) {
      onToast(`离线分析包导入校验失败：${sanitizeIngestionDisplayText(err.message)}`);
    } finally {
      setHandoffImporting(false);
    }
  };

  const notifyHlgStagingCommitted = async (card: Record<string, any>, commitRes?: any) => {
    const sid = String(card?.hlgStagingId || '').trim();
    if (!sid) return;
    try {
      const { kbIds, backupId } = extractCommittedKbIdsFromReceipt(commitRes);
      const proofIds = kbIds.length === 1 ? kbIds : [];
      if (!proofIds.length && !backupId) {
        onToast('卡片已入库，但未捕获到目标卡号/快照凭证，暂存状态未同步。');
        return;
      }
      await api.markHlgStagingCommitted([sid], proofIds, backupId ? { backupId } : undefined);
    } catch (err: any) {
      onToast(`卡片已入库，但暂存状态同步失败：${sanitizeIngestionDisplayText(err?.message) || '未知错误'}`);
    }
  };

  const handleRunAi = async () => {
    await launchAiJob();
  };

  // =========================================================================
  // 语音通道 1：浏览器原生实时中文语音听写（Web Speech API，免费免 Key）
  // =========================================================================
  const speechSupported =
    typeof window !== 'undefined' &&
    Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);

  const startLiveSpeech = () => {
    setVoiceError(null);
    setRawUploadedFile(null);
    setExtractedMeta(null);
    if (!speechSupported) {
      setVoiceError('当前浏览器不支持原生 Web Speech 听写，请改用「录制音频转写 / 上传音频」或按 Windows 快捷键 Win+H 直接在下方文本框语音听写。');
      return;
    }
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    const rec = new SpeechRec();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;

    rec.onstart = () => {
      setIsListening(true);
      setIsVoiceInput(true);
      if (!sourceName.trim()) setSourceName(`语音口述速记 ${nowStampShort()}`);
    };

    rec.onresult = (event: any) => {
      let finalChunk = '';
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const seg = event.results[i][0]?.transcript || '';
        if (event.results[i].isFinal) {
          finalChunk += seg;
        } else {
          interim += seg;
        }
      }
      setInterimText(interim);
      if (finalChunk.trim()) {
        setSourceText((prev) => {
          const sep = prev && !/[\n。！？，、\s]$/.test(prev) ? '。' : '';
          return `${prev}${sep}${finalChunk.trim()}`;
        });
      }
    };

    rec.onerror = (event: any) => {
      const code = event?.error || 'unknown';
      keepListeningRef.current = false;
      setIsListening(false);
      setInterimText('');
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        setVoiceError('麦克风权限被拒绝，请在浏览器地址栏左侧允许麦克风访问；或使用下方「上传录音文件」。');
      } else if (code === 'network') {
        setVoiceError(
          '浏览器在线语音服务网络受限（Chrome 原生听写需连通 Google 语音接口）。建议直接按 Windows 11 系统快捷键 Win+H 在下方文本框内离线语音输入，或改用「录制音频 / 上传音频文件」！'
        );
      } else if (code !== 'no-speech' && code !== 'aborted') {
        setVoiceError(`实时语音识别中断 (${code})，可点击重试或改用 Win+H / 上传录音。`);
      }
    };

    rec.onend = () => {
      if (keepListeningRef.current) {
        try {
          rec.start();
          return;
        } catch {
          // stop cleanly
        }
      }
      setIsListening(false);
    };

    recognitionRef.current = rec;
    keepListeningRef.current = true;
    try {
      rec.start();
    } catch (err: any) {
      keepListeningRef.current = false;
      setVoiceError(`启动语音识别失败：${err.message}`);
    }
  };

  const stopLiveSpeech = (andConvert = false) => {
    keepListeningRef.current = false;
    try {
      recognitionRef.current?.stop?.();
    } catch {
      // ignore
    }
    setIsListening(false);
    const pending = interimText.trim();
    setInterimText('');
    let combined = sourceText;
    if (pending) {
      const sep = combined && !/[\n。！？，、\s]$/.test(combined) ? '。' : '';
      combined = `${combined}${sep}${pending}`;
      setSourceText(combined);
    }
    if (andConvert) {
      setTimeout(() => {
        launchAiJob(combined, true);
      }, 60);
    }
  };

  // =========================================================================
  // 语音通道 2：MediaRecorder 高保真录音 / 上传音频文件 -> 后端转写并一键转化
  // =========================================================================
  const sendAudioBlobToTranscribe = async (blob: Blob, fileName: string) => {
    setTranscribingAudio(true);
    setVoiceError(null);
    setRawUploadedFile(null);
    setExtractedMeta(null);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取音频数据失败'));
        reader.readAsDataURL(blob);
      });
      const res = await api.transcribeAudio(fileName, blob.type || '', base64);
      setIsVoiceInput(true);
      if (!sourceName.trim()) setSourceName(`语音转写：${fileName}`);
      const nextText = sourceText.trim() ? `${sourceText.trim()}\n\n${res.text}` : res.text;
      setSourceText(nextText);
      onToast(`语音转写完成（${res.engine}，${(res.latencyMs / 1000).toFixed(1)}s，共 ${res.text.length} 字）`);
      if (autoConvertAfterVoice && nextText.trim().length >= 20) {
        await launchAiJob(nextText, true);
      }
    } catch (err: any) {
      setVoiceError(sanitizeIngestionDisplayText(err.message));
      onToast(`音频转写提示：${sanitizeIngestionDisplayText(err.message)}`);
    } finally {
      setTranscribingAudio(false);
    }
  };

  const startMediaRecording = async () => {
    setVoiceError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setVoiceError('当前浏览器不支持麦克风音频录制，请使用「上传录音文件」或按 Win+H 语音听写。');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      audioChunksRef.current = [];
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
      const mr = new MediaRecorder(stream, { mimeType: mime });
      mr.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      mr.onstop = () => {
        const blob = new Blob(audioChunksRef.current, { type: mime });
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        setIsRecordingAudio(false);
        if (blob.size > 200) {
          sendAudioBlobToTranscribe(blob, `mic_${Date.now()}.webm`);
        }
      };
      mediaRecorderRef.current = mr;
      mr.start();
      setIsRecordingAudio(true);
    } catch (err: any) {
      setVoiceError(`无法打开麦克风：${err.message}`);
    }
  };

  const stopMediaRecording = () => {
    try {
      mediaRecorderRef.current?.stop?.();
    } catch {
      setIsRecordingAudio(false);
    }
  };

  const handleAudioFileSelected = async (file: File | undefined) => {
    if (!file) return;
    await sendAudioBlobToTranscribe(file, file.name);
  };

  const handleCopyPrompt = async () => {
    if (!sourceText.trim() || sourceText.trim().length < 20) {
      onToast('请先上传文档或粘贴原文内容。');
      return;
    }
    try {
      const res = await api.buildIngestionPrompt(targetLibrary, sourceText, {
        sourceName: sourceName.trim() || rawUploadedFile?.fileName || '',
        batchNote,
        hint,
      });
      await navigator.clipboard.writeText(res.combinedPrompt);
      onToast('已复制包含全库去重索引的文献转化 Prompt，可贴入 ChatGPT/Gemini 网页版运行！');
    } catch (err: any) {
      onToast(`复制失败：${sanitizeIngestionDisplayText(err.message)}`);
    }
  };

  const handleParseManualJson = async () => {
    try {
      const res = await api.parseManualIngestionJson(targetLibrary, manualJson, {
        sourceName: sourceName.trim() || rawUploadedFile?.fileName || '',
        batchNote,
      });
      setResult(res.result);
      setAuditInfo(null);
      setShowJsonImport(false);
      setManualJson('');
      onToast(`已校验导入 ${res.result.newCards.length} 张候选卡与 ${res.result.amendments.length} 条增订`);
    } catch (err: any) {
      onToast(`JSON 解析失败：${sanitizeIngestionDisplayText(err.message)}`);
    }
  };

  const pickControl = (key: string, label: string, disabled = false) => (
    <input type="checkbox" aria-label={'勾选' + label} style={{ marginRight: 8 }}
      checked={selectedKeys.has(key) && !committedKeys.has(key)}
      disabled={disabled || committedKeys.has(key)}
      onChange={e => {
        const next = new Set(selectedKeys);
        if (e.target.checked) next.add(key);
        else next.delete(key);
        setSelectedKeys(next);
      }} />
  );
  const selectedOperations = result ? [
    ...result.newCards.map((card, i) => ({
      key: 'new-' + i, action: isMethod ? 'methodology.createCard' : 'cognition.createCard', payload: card,
    })),
    ...result.amendments.map((am, i) => ({
      key: 'amend-' + i, action: isMethod ? 'methodology.appendAmendment' : 'cognition.appendAmendment', payload: am,
    })).filter(row => row.payload.valid),
    ...(isMethod ? result.conflicts.map((cf, i) => ({ key: 'conf-' + i, action: 'methodology.createConflict', payload: cf })) : []),
  ].filter(row => selectedKeys.has(row.key) && !committedKeys.has(row.key)) : [];

  const previewSelected = () => {
    if (!selectedOperations.length) return;
    const operations = selectedOperations.map(({ action, payload }) => ({ action, payload }));
    onRequestMutation('batch.commitOperations', { operations }, async receipt => {
      setCommittedKeys(prev => new Set([...prev, ...selectedOperations.map(o => o.key)]));
      setSelectedKeys(new Set());
      const stagingIds = operations.map(op => String((op.payload as Record<string, unknown>).hlgStagingId || '')).filter(Boolean);
      if (!stagingIds.length) return;
      const { backupId } = extractCommittedKbIdsFromReceipt(receipt);
      if (!backupId) { onToast('已入库，缺少本批次回执，暂存状态未更新。'); return; }
      try {
        await api.markHlgStagingCommitted(stagingIds, [], { backupId });
      } catch (err: any) {
        onToast('已入库，暂存状态同步失败。' + sanitizeIngestionDisplayText(err?.message));
      }
    });
  };

  const markCommitted = (key: string) => {
    setCommittedKeys((prev) => new Set(prev).add(key));
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-box" style={{ maxWidth: 960, maxHeight: '90vh' }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Sparkles size={19} color={isMethod ? 'var(--navy)' : 'var(--teal)'} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 15.5 }}>
                AI 文献 / 产业链图谱 / 语音速记转化入库 → {isMethod ? '《方法论卡片库》' : '《行业前沿认知库》'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                支持 PDF·DOCX·MD（自动识图 PDF 产业链/图表页） / 上传或 Ctrl+V 贴产业链图 / 语音口述 → 自动去重拆解成卡
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }} onPaste={handleModalPaste}>
          {/* Step 1: 语音输入 / 上传文档 / 产业链图 / 粘贴文本 */}
          <div className="panel panel-pad" style={{ background: 'var(--bg-soft)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
              <div style={{ fontWeight: 700, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
                <FileText size={15} color={isMethod ? 'var(--navy)' : 'var(--teal)'} />
                Step 1 · 上传研报 / 产业链图 / 语音口述 / 粘贴原文
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn btn-sm ${voicePanelOpen || isListening || isRecordingAudio ? 'btn-amber' : ''}`}
                  onClick={() =>
                    setVoicePanelOpen((v) => {
                      const next = !v;
                      if (next) {
                        setRawUploadedFile(null);
                        setExtractedMeta(null);
                      }
                      return next;
                    })
                  }
                >
                  <Mic size={13} /> {isListening ? `语音听写中 ${fmtMMSS(voiceSec)}` : voicePanelOpen ? '收起语音工作台' : '语音输入 / 录音转化'}
                </button>
                <input
                  ref={imageInputRef}
                  type="file"
                  accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const list = Array.from(e.target.files || []);
                    if (list.length > 0) {
                      handleImageFilesSelected(list, { append: Boolean(sourceText.trim()) });
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={imageParsing || extracting}
                  onClick={() => imageInputRef.current?.click()}
                  title="上传 PNG/JPG/WEBP 产业链全景图、架构图或图表截图（也支持直接 Ctrl+V 粘贴截图）"
                >
                  {imageParsing ? <Loader2 size={13} className="spin" /> : <ImagePlus size={13} />}
                  {imageParsing ? '正在视觉识图...' : '上传产业链图'}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,.docx,.md,.markdown,.txt,.html,.htm,.csv,.json,.png,.jpg,.jpeg,.webp"
                  style={{ display: 'none' }}
                  onChange={(e) => handleFileSelected(e.target.files?.[0])}
                />
                <button
                  type="button"
                  className={`btn btn-sm ${isMethod ? 'btn-primary' : 'btn-teal'}`}
                  disabled={extracting || imageParsing}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} />
                  {extracting ? '正在提取文档文字...' : '上传 PDF / DOCX / MD'}
                </button>
                {(sourceText || rawUploadedFile || uploadedImages.length > 0) && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      visionAbortRef.current?.abort();
                      setSourceText('');
                      setExtractedMeta(null);
                      setRawUploadedFile(null);
                      setPdfVisionSupplements({});
                      setSelectedVisionPages([]);
                      setCustomVisionPagesInput('');
                      setUploadedImages([]);
                      setSourceName('');
                      setResult(null);
                      setHandoffBundle(null);
                      setIsVoiceInput(false);
                    }}
                  >
                    <Trash2 size={13} /> 清空
                  </button>
                )}
              </div>
            </div>

            {/* 🎙️ 语音输入与一键 AI 转化工作台 */}
            {voicePanelOpen && (
              <div
                style={{
                  padding: '11px 13px',
                  borderRadius: 9,
                  background: 'var(--bg-elev)',
                  border: `1px solid ${isListening || isRecordingAudio ? 'var(--crimson)' : 'color-mix(in srgb, var(--amber) 45%, var(--border))'}`,
                  marginBottom: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13, fontWeight: 700 }}>
                    {isListening || isRecordingAudio ? <span className="rec-dot" /> : <Mic size={15} color="var(--amber)" />}
                    <span>语音口述速记 & 一键 AI 转化</span>
                    {(isListening || isRecordingAudio) && (
                      <span className="badge badge-crimson mono">
                        {isListening ? '实时听写中' : '录音中'} {fmtMMSS(voiceSec)}
                      </span>
                    )}
                    {isVoiceInput && !isListening && !isRecordingAudio && (
                      <span className="badge badge-amber">已启用语音口语自动清洗</span>
                    )}
                  </div>

                  <label style={{ fontSize: 11.5, display: 'flex', alignItems: 'center', gap: 5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={autoConvertAfterVoice}
                      onChange={(e) => setAutoConvertAfterVoice(e.target.checked)}
                    />
                    音频转写后自动一键 AI 转化
                  </label>
                </div>

                <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center' }}>
                  {!isListening ? (
                    <button
                      type="button"
                      className="btn btn-amber btn-sm"
                      disabled={isRecordingAudio || transcribingAudio}
                      onClick={startLiveSpeech}
                      title="使用浏览器内置中文实时语音识别，免费免 API Key"
                    >
                      <Mic size={13} /> 开始实时中文语音输入
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn btn-danger btn-sm" onClick={() => stopLiveSpeech(false)}>
                        <MicOff size={13} /> 仅停止听写
                      </button>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => stopLiveSpeech(true)}>
                        <Sparkles size={13} /> 停止并一键 AI 转化成卡
                      </button>
                    </>
                  )}

                  {!isRecordingAudio ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isListening || transcribingAudio}
                      onClick={startMediaRecording}
                      title="录制高清音频并交由 Gemini / OpenAI Whisper / 硅基流动 SenseVoice 转写"
                    >
                      <Radio size={13} /> {transcribingAudio ? '正在转写音频...' : '高清录音转写'}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-danger btn-sm" onClick={stopMediaRecording}>
                      <Square size={12} /> 结束录音并转写
                    </button>
                  )}

                  <input
                    ref={audioFileInputRef}
                    type="file"
                    accept=".mp3,.m4a,.wav,.webm,.ogg,.flac,.aac,audio/*"
                    style={{ display: 'none' }}
                    onChange={(e) => handleAudioFileSelected(e.target.files?.[0])}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={transcribingAudio || isRecordingAudio}
                    onClick={() => audioFileInputRef.current?.click()}
                  >
                    <FileAudio size={13} /> {transcribingAudio ? '音频转写中...' : '上传录音 (.mp3/.m4a/.wav)'}
                  </button>

                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 11.5 }}
                    onClick={() => {
                      setIsVoiceInput(true);
                      setRawUploadedFile(null);
                      setExtractedMeta(null);
                      if (!sourceName.trim()) setSourceName(`语音口述速记 ${nowStampShort()}`);
                      textareaRef.current?.focus();
                      onToast('已聚焦下方文本框：你也可以直接按 Windows 11 系统快捷键 Win + H 开启系统级中文语音听写，说完点一键 AI 转化！');
                    }}
                  >
                    💡 Win+H 系统听写
                  </button>
                </div>

                {interimText && (
                  <div
                    style={{
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'var(--amber-soft)',
                      color: 'var(--amber)',
                      fontSize: 12.5,
                    }}
                  >
                    正在识别：{interimText}
                  </div>
                )}

                {voiceError && (
                  <div style={{ fontSize: 12, color: 'var(--crimson)', background: 'var(--crimson-soft)', padding: '6px 10px', borderRadius: 6 }}>
                    <AlertTriangle size={12} style={{ verticalAlign: -1, marginRight: 5 }} />
                    {voiceError}
                  </div>
                )}
              </div>
            )}

            {extractedMeta && (
              <div
                style={{
                  padding: '7px 11px',
                  borderRadius: 7,
                  background: 'var(--emerald-soft)',
                  fontSize: 12,
                  marginBottom: 10,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 6,
                }}
              >
                <span>
                  <CheckCircle2 size={13} style={{ verticalAlign: -2, marginRight: 5, color: 'var(--emerald)' }} />
                  已加载 <strong>{extractedMeta.fileName}</strong>
                  {extractedMeta.sourceKind === 'image'
                    ? `（视觉识图 · ${extractedMeta.visionInfo?.imageType || '图像'}）`
                    : extractedMeta.pageCount
                    ? `（共 ${extractedMeta.pageCount} 页）`
                    : ''}{' '}
                  · 提取 <strong className="num">{extractedMeta.extractedChars.toLocaleString()}</strong> 字
                  {Object.keys(pdfVisionSupplements).length > 0 && (
                    <span className="badge badge-teal" style={{ marginLeft: 6, fontSize: 10.5 }}>
                      <Eye size={10} /> 已视觉回填 {Object.keys(pdfVisionSupplements).length} 页
                    </span>
                  )}
                </span>
                {extractedMeta.warnings.length > 0 && (
                  <span style={{ color: 'var(--amber)' }}>
                    {extractedMeta.warnings.map((w) => sanitizeIngestionDisplayText(w)).join('；')}
                  </span>
                )}
              </div>
            )}

            {/* 独立上传 / Ctrl+V 粘贴的产业链图片缩略图条 */}
            {uploadedImages.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  marginBottom: 10,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--bg-elev)',
                  border: '1px solid var(--border)',
                }}
              >
                {uploadedImages.map((img) => (
                  <div
                    key={img.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '4px 8px 4px 4px',
                      borderRadius: 6,
                      background: 'var(--bg-soft)',
                      border: '1px solid var(--border)',
                      fontSize: 11.5,
                    }}
                  >
                    <img
                      src={img.dataUrl}
                      alt={img.name}
                      style={{ width: 38, height: 38, objectFit: 'cover', borderRadius: 4, border: '1px solid var(--border)' }}
                    />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span style={{ fontWeight: 600, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {img.name}
                      </span>
                      <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                        {img.imageType} · {img.chars} 字{img.model ? ` · ${img.model}` : ''}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* PDF 内嵌产业链/图表页视觉解析控制条 */}
            {extractedMeta && extractedMeta.ext === '.pdf' && (extractedMeta.visualScan || extractedMeta.pdfToken) && (
              <div
                style={{
                  padding: '9px 11px',
                  borderRadius: 8,
                  background: 'var(--bg-elev)',
                  border: '1px solid color-mix(in srgb, var(--teal) 35%, var(--border))',
                  marginBottom: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 7,
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <ScanSearch size={14} color="var(--teal)" />
                    <strong>PDF 产业链 / 图表页视觉补抽</strong>
                    {extractedMeta.visualScan && extractedMeta.visualScan.candidateCount > 0 ? (
                      <span className="badge badge-teal">
                        检出 {extractedMeta.visualScan.candidateCount} 页含图
                        {extractedMeta.visualScan.chainPages.length > 0
                          ? `（含 ${extractedMeta.visualScan.chainPages.length} 页产业链图）`
                          : ''}
                      </span>
                    ) : (
                      <span className="badge badge-muted">未检出明显大图（仍可手动指定页码识图）</span>
                    )}
                    {visionStatus?.available ? (
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        视觉引擎：{visionStatus.model || visionStatus.provider}
                        {visionStatus.fallbackFrom ? '（自动切换）' : ''}
                      </span>
                    ) : (
                      <span style={{ fontSize: 11, color: 'var(--amber)' }}>未配置多模态视觉引擎</span>
                    )}
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={autoPdfVision}
                      onChange={(e) => setAutoPdfVision(e.target.checked)}
                    />
                    上传 PDF 自动识图产业链/图表页
                  </label>
                </div>

                {extractedMeta.visualScan && extractedMeta.visualScan.candidates.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {extractedMeta.visualScan.candidates.slice(0, 18).map((cand) => {
                      const isPicked = selectedVisionPages.includes(cand.page);
                      const doneInfo = pdfVisionSupplements[cand.page];
                      const isChain = cand.category === 'industry_chain';
                      return (
                        <button
                          key={cand.page}
                          type="button"
                          className={`btn btn-sm ${doneInfo ? 'btn-teal' : isPicked ? 'btn-primary' : ''}`}
                          style={{
                            padding: '2px 7px',
                            fontSize: 11,
                            borderColor: isChain && !doneInfo && !isPicked ? 'var(--amber)' : undefined,
                          }}
                          title={`${cand.titleHint ? `${cand.titleHint}\n` : ''}${cand.reasons.join('；')}（得分 ${cand.score}）`}
                          onClick={() => {
                            setSelectedVisionPages((prev) =>
                              prev.includes(cand.page)
                                ? prev.filter((p) => p !== cand.page)
                                : [...prev, cand.page].sort((a, b) => a - b)
                            );
                          }}
                        >
                          {doneInfo ? '✓ ' : ''}P{cand.page} {formatVisualCategoryLabel(cand.category)}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <input
                      className="input mono"
                      style={{ width: 170, height: 26, fontSize: 11.5, padding: '0 8px' }}
                      placeholder="补选页码，如 3,7,10-12"
                      value={customVisionPagesInput}
                      onChange={(e) => setCustomVisionPagesInput(e.target.value)}
                    />
                    {!pdfVisionRunning ? (
                      <button
                        type="button"
                        className="btn btn-teal btn-sm"
                        style={{ padding: '3px 10px', fontSize: 11.5 }}
                        disabled={!visionStatus?.available}
                        title={visionStatus?.available ? '对勾选或输入的页码执行多模态识图并回填到正文' : visionStatus?.reason}
                        onClick={() => {
                          const manualPages = parsePageSpec(customVisionPagesInput, extractedMeta.pageCount);
                          const pagesToRun = manualPages.length > 0 ? manualPages : selectedVisionPages;
                          runPdfVisionOnPages(pagesToRun, {
                            pdfToken: extractedMeta.pdfToken,
                            base64: rawUploadedFile?.base64,
                            fileName: extractedMeta.fileName,
                            candidates: extractedMeta.visualScan?.candidates || [],
                          });
                        }}
                      >
                        <Eye size={12} /> 识图并回填正文（
                        {parsePageSpec(customVisionPagesInput, extractedMeta.pageCount).length || selectedVisionPages.length} 页）
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        style={{ padding: '3px 10px', fontSize: 11.5 }}
                        onClick={() => visionAbortRef.current?.abort()}
                      >
                        <Square size={10} /> 停止识图
                      </button>
                    )}
                  </div>

                  {pdfVisionRunning && pdfVisionProgress && (
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--teal)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Loader2 size={12} className="spin" />
                      正在视觉解析 ({pdfVisionProgress.current}/{pdfVisionProgress.total})：{pdfVisionProgress.detail}
                    </span>
                  )}
                </div>
              </div>
            )}

            <div className="grid-3" style={{ marginBottom: 8 }}>
              <div className="field-group" style={{ marginBottom: 0 }}>
                <label className="field-label">材料来源/标题</label>
                <input className="input" placeholder="例：东吴证券《探针卡行业深度》" value={sourceName} onChange={(e) => setSourceName(e.target.value)} />
              </div>
              <div className="field-group" style={{ marginBottom: 0 }}>
                <label className="field-label">入库批次标注</label>
                <input className="input" value={batchNote} onChange={(e) => setBatchNote(e.target.value)} />
              </div>
              <div className="field-group" style={{ marginBottom: 0 }}>
                <label className="field-label">可选提炼重点指令</label>
                <input className="input" placeholder="例：重点提炼估值框架与失效边界" value={hint} onChange={(e) => setHint(e.target.value)} />
              </div>
            </div>

            <textarea
              ref={textareaRef}
              className="textarea"
              style={{ minHeight: 135, background: 'var(--bg-elev)' }}
              placeholder="在此直接口述语音、粘贴研报正文、微信文章、电话会纪要，或直接 Ctrl+V 粘贴产业链图谱截图自动识图（上传 PDF/DOCX/图片或录音转写的文本也会显示在此，可删减噪音再一键转化）..."
              value={sourceText}
              onChange={(e) => {
                setSourceText(e.target.value);
                if (rawUploadedFile || extractedMeta) {
                  setRawUploadedFile(null);
                  setExtractedMeta(null);
                  setPdfVisionSupplements({});
                }
              }}
            />
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4, display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <span>
                已输入 <strong className="num">{sourceText.length.toLocaleString()}</strong> 字（支持 Ctrl+V 直接粘贴产业链截图识图）
              </span>
              <span>AI 会自动对照库内全部已有卡片去重，避免重复建卡</span>
            </div>
          </div>

          {/* Step 2: 三模式自由切换 + 引擎选择与触发栏 */}
          <div className="panel panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginRight: 2 }}>提炼引擎模式：</span>
                {(
                  [
                    {
                      id: 'fast_ai',
                      label: '轻量快速直出',
                      desc: '单次 AI 快速提纯，适合短文/语音/快讯',
                      icon: <Zap size={12} />,
                    },
                    {
                      id: 'hlg_deep',
                      label: '深度拆解',
                      desc: '全文无截断 PDF 解析 + 核心机理与证伪提取 + 全库冲突核验',
                      icon: <Layers size={12} />,
                    },
                    {
                      id: 'hlg_handoff',
                      label: '离线分析包',
                      desc: '零 API 成本导出 .task.json，外部 Agent 完成后一键回导编译',
                      icon: <Package size={12} />,
                    },
                  ] as const
                ).map((m) => {
                  const active = extractMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={`btn btn-sm ${active ? (m.id === 'fast_ai' ? 'btn-primary' : m.id === 'hlg_deep' ? 'btn-teal' : 'btn-amber') : ''}`}
                      title={m.desc}
                      onClick={() => setExtractMode(m.id)}
                    >
                      {m.icon} {m.label}
                    </button>
                  );
                })}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {extractMode !== 'fast_ai' && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--text-secondary)' }}>
                    <span>PDF上限</span>
                    <select
                      className="input mono"
                      style={{ height: 24, padding: '0 6px', fontSize: 11, width: 78 }}
                      value={hlgMaxPages}
                      onChange={(e) => setHlgMaxPages(Number(e.target.value) || 120)}
                      title="配置深度解析 PDF 时的最大页数上限，超页将显式标注剩余页数"
                    >
                      <option value={120}>120 页</option>
                      <option value={240}>240 页</option>
                      <option value={500}>500 页</option>
                    </select>
                  </label>
                )}
                {hlgStatus?.available && (
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    本地深度解析就绪{hlgStatus.pdfVenvOk ? ' · PDF引擎就绪' : ''}
                    {visionStatus?.available
                      ? Object.keys(pdfVisionSupplements).length > 0
                        ? ` · 已融入 ${Object.keys(pdfVisionSupplements).length} 页视觉图表`
                        : ' · 视觉识图就绪'
                      : ''}
                    {hlgStatus.budget ? ` · 今日 ¥${hlgStatus.budget.totalCostCny.toFixed(2)}` : ''}
                  </span>
                )}
              </div>
            </div>

            {extractMode !== 'fast_ai' && hlgStatus && !hlgStatus.available && (
              <div
                style={{
                  fontSize: 11.5,
                  padding: '6px 10px',
                  borderRadius: 6,
                  background: 'var(--amber-soft, rgba(245,158,11,0.12))',
                  color: 'var(--amber, #b45309)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <span>当前环境未就绪本地深度解析内核，建议先切换「轻量快速直出」直接进行 AI 文献转化。</span>
                <button type="button" className="btn btn-sm btn-primary" onClick={() => setExtractMode('fast_ai')}>
                  切回轻量快速直出
                </button>
              </div>
            )}

            {rawUploadedFile && extractMode !== 'fast_ai' && (
              <div
                style={{
                  fontSize: 11.5,
                  padding: '5px 9px',
                  borderRadius: 6,
                  background: 'var(--teal-soft, var(--emerald-soft))',
                  color: 'var(--teal, var(--emerald))',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <CheckCircle2 size={12} />
                <span>
                  已保留原始文件二进制 <strong>{rawUploadedFile.fileName}</strong>（
                  {Math.max(1, Math.round(rawUploadedFile.sizeBytes / 1024))} KB），深度模式将按当前页数上限（
                  <strong>{hlgMaxPages} 页</strong>）解析 PDF 表格与页码锚点，若文档超页将如实标注已解析/总页数。
                </span>
              </div>
            )}

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {extractMode !== 'hlg_handoff' ? (
                  <>
                    <Bot size={16} color="var(--navy)" />
                    <AiProviderPicker
                      value={selectedProvider}
                      config={aiConfig}
                      onChange={setSelectedProvider}
                      onOpenSettings={onOpenAiSettings}
                    />
                  </>
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--amber)', fontWeight: 600 }}>
                    <Package size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                    离线分析包模式无需配置 API，零接口费用
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                {extractMode === 'fast_ai' && (
                  <>
                    <button type="button" className="btn btn-sm" onClick={handleCopyPrompt} disabled={!sourceText.trim()}>
                      <ClipboardCopy size={13} /> 复制去重 Prompt
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setShowJsonImport((v) => !v)}>
                      <FileJson size={13} /> 粘贴 JSON
                    </button>
                  </>
                )}
                {!running && !result && recentIngestJob && recentIngestJob.status === 'completed' && recentIngestJob.hasResult && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => handleLoadCompletedJob(recentIngestJob.id)}
                  >
                    <CheckCircle2 size={13} color="var(--emerald)" /> 载入上次后台转化
                  </button>
                )}
                <button
                  type="button"
                  className={`btn ${
                    extractMode === 'hlg_handoff'
                      ? 'btn-amber'
                      : extractMode === 'hlg_deep'
                      ? 'btn-teal'
                      : isMethod
                      ? 'btn-primary'
                      : 'btn-teal'
                  }`}
                  disabled={
                    running ||
                    handoffLoading ||
                    (sourceText.trim().length < 20 && !(rawUploadedFile?.base64 && extractMode !== 'fast_ai'))
                  }
                  onClick={handleRunAi}
                >
                  {running || handoffLoading ? <Loader2 size={14} className="spin" /> : extractMode === 'hlg_handoff' ? <Package size={14} /> : <Sparkles size={14} />}
                  {handoffLoading
                    ? '正在切片并导出 .task.json...'
                    : running
                    ? `后台解析中 (${elapsedSec}s，关窗/切页不中断)...`
                    : extractMode === 'hlg_handoff'
                    ? '切片并导出离线分析包'
                    : extractMode === 'hlg_deep'
                    ? '启动全文深度拆解'
                    : isVoiceInput
                    ? '一键清洗口语并 AI 转化为候选卡'
                    : 'AI 自动解析转化为候选卡'}
                </button>
              </div>
            </div>

            {/* Live HLG 5-Stage Progress Bar */}
            {running && activeJobIsHlg && (
              <div style={{ padding: '8px 10px', borderRadius: 7, background: 'var(--bg-soft)', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, marginBottom: 6 }}>
                  <span style={{ fontWeight: 600, color: 'var(--teal, var(--navy))' }}>
                    {sanitizeIngestionDisplayText(activeJobStage) || '全文深度拆解执行中...'}
                  </span>
                  <span className="mono" style={{ color: 'var(--text-muted)' }}>
                    {activeJobPct}% · {elapsedSec}s
                  </span>
                </div>
                <div style={{ height: 5, borderRadius: 3, background: 'var(--border)', overflow: 'hidden', marginBottom: 6 }}>
                  <div
                    style={{
                      width: `${Math.max(8, Math.min(100, activeJobPct))}%`,
                      height: '100%',
                      background: 'var(--teal, var(--navy))',
                      transition: 'width 0.35s ease',
                    }}
                  />
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
                  {HLG_STAGE_STEPS.map((st, idx) => {
                    const curKey = inferHlgProgressFromStage(activeJobStage).stageKey;
                    const curIdx = HLG_STAGE_STEPS.findIndex((x) => x.key === curKey);
                    const done = idx < curIdx;
                    const active = idx === curIdx;
                    return (
                      <span
                        key={st.key}
                        className={`badge ${done ? 'badge-emerald' : active ? 'badge-teal' : ''}`}
                        style={{ opacity: done || active ? 1 : 0.55 }}
                      >
                        {st.label}
                      </span>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {extractMode === 'hlg_deep' && !result && !running && <HlgGraphHistory />}

          {/* HLG 离线 Handoff 导出与回导面板 */}
          {handoffBundle && (
            <div className="panel panel-pad" style={{ background: 'var(--bg-soft)', borderTop: '2px solid var(--amber)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Package size={15} color="var(--amber)" />
                  <span>离线分析包已就绪</span>
                  <span className="badge badge-amber mono">阶段: {sanitizeIngestionDisplayText(handoffBundle.stage)}</span>
                  <span className="badge mono">{handoffBundle.sourceId}</span>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="btn btn-sm" onClick={handleCopyHandoffTask}>
                    <ClipboardCopy size={12} /> 复制 Task JSON
                  </button>
                  <button type="button" className="btn btn-amber btn-sm" onClick={handleDownloadHandoffTask}>
                    <Download size={12} /> 下载 .task.json
                  </button>
                </div>
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {activeHandoffTaskFile && (
                  <div className="mono" style={{ wordBreak: 'break-all' }}>
                    本地路径：{sanitizeIngestionDisplayText(activeHandoffTaskFile)}
                  </div>
                )}
                {handoffBundle.batches && handoffBundle.batches.length > 1 && (
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center', marginTop: 2 }}>
                    <span style={{ fontWeight: 600 }}>子批次进度（{handoffBundle.batches.filter((b) => b.imported).length}/{handoffBundle.batches.length} 已回导）：</span>
                    {handoffBundle.batches.map((b, bi) => {
                      const isSel = b.batchId === activeHandoffBatchId;
                      return (
                        <button
                          key={b.batchId}
                          type="button"
                          className={`btn btn-sm ${b.imported ? 'btn-ghost' : isSel ? 'btn-amber' : ''}`}
                          style={{ padding: '2px 7px', fontSize: 11 }}
                          onClick={() => setSelectedHandoffBatchId(b.batchId)}
                        >
                          批次 {bi + 1}（{b.itemCount}项）{b.imported ? ' ✓' : ''}
                        </button>
                      );
                    })}
                  </div>
                )}
                {handoffBundle.hlgStats && (
                  <div>
                    已切片 <strong>{handoffBundle.hlgStats.chunksCount || 0}</strong> 块 /{' '}
                    <strong>{handoffBundle.hlgStats.chaptersCount || 0}</strong> 章节 ·{' '}
                    <strong>{(handoffBundle.hlgStats.charCount || 0).toLocaleString()}</strong> 字
                    {handoffBundle.hlgStats.totalPages ? (
                      <>
                        {' '}· PDF 页数 <strong>{handoffBundle.hlgStats.parsedPages}/{handoffBundle.hlgStats.totalPages}</strong>
                        {handoffBundle.hlgStats.pdfTruncated && (
                          <span className="badge badge-amber" style={{ marginLeft: 6 }}>
                            剩余 {handoffBundle.hlgStats.truncatedPages} 页未提取
                          </span>
                        )}
                      </>
                    ) : null}
                  </div>
                )}
                {Array.isArray(handoffBundle.preAuditWarnings) && handoffBundle.preAuditWarnings.length > 0 && (
                  <div style={{ color: 'var(--amber)' }}>
                    <ShieldAlert size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                    语料预审告警：{handoffBundle.preAuditWarnings.map((w) => sanitizeIngestionDisplayText(w)).join('；')}
                  </div>
                )}
              </div>

              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 5 }}>
                将外部 Agent / IDE 完成的 <code className="mono">{sanitizeIngestionDisplayText(handoffBundle.stage)}</code> 阶段 JSON 结果粘贴至此，自动推进下一阶段或编译卡片：
              </div>
              <textarea
                className="textarea textarea-mono"
                style={{ minHeight: 110, marginBottom: 8, background: 'var(--bg-elev)' }}
                value={handoffImportJson}
                onChange={(e) => setHandoffImportJson(e.target.value)}
                placeholder={`粘贴外部 Agent 返回的 ${sanitizeIngestionDisplayText(handoffBundle.stage)} 阶段严格 JSON 结果...`}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn btn-sm" onClick={() => setHandoffBundle(null)}>
                  收起离线包
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={handoffImporting || !handoffImportJson.trim()}
                  onClick={handleImportHandoffJson}
                >
                  {handoffImporting ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
                  {handoffImporting ? '正在校验并推进...' : '校验并导入本阶段分析结果'}
                </button>
              </div>
            </div>
          )}

          {/* 手动 JSON 粘贴展开区 */}
          {showJsonImport && (
            <div className="panel panel-pad" style={{ background: 'var(--bg-soft)' }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>粘贴网页版 GPT / Gemini 返回的转化 JSON：</div>
              <textarea
                className="textarea textarea-mono"
                style={{ minHeight: 140, marginBottom: 8 }}
                value={manualJson}
                onChange={(e) => setManualJson(e.target.value)}
                placeholder='{"summary": "...", "newCards": [...], "amendments": [...], "discarded": [...]}'
              />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-sm" onClick={() => setShowJsonImport(false)}>收起</button>
                <button type="button" className="btn btn-primary btn-sm" onClick={handleParseManualJson} disabled={!manualJson.trim()}>
                  校验并载入候选结果
                </button>
              </div>
            </div>
          )}

          {/* Step 3: 候选结果审核与一键填表/入库 */}
          {result && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="field-block" style={{ marginBottom: 0, background: 'var(--navy-soft)', borderColor: 'color-mix(in srgb, var(--navy) 30%, transparent)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
                  <strong style={{ color: 'var(--navy)' }}>AI 文献提炼摘要</strong>
                  {auditInfo && (
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {sanitizeIngestionDisplayText(auditInfo.provider)} ({auditInfo.model}) · {(auditInfo.latencyMs / 1000).toFixed(1)}s · {auditInfo.sourceChars}字
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 13 }}>{sanitizeIngestionDisplayText(result.summary) || '提炼完成，请逐条核验后选择填入表单微调或直接预览入库 Diff。'}</div>
                {(() => {
                  if (!hlgMeta) return null;
                  return (
                    <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 }}>
                      <span className="badge badge-teal mono">批次 {hlgMeta.sourceId}</span>
                      <span className="badge mono">
                        节点 {hlgMeta.hlgNodesCount ?? 0} · 推理边 {hlgMeta.hlgEdgesCount ?? 0}（核验 {hlgMeta.verifiedEdgesCount ?? 0}）
                      </span>
                      {hlgMeta.pdfMeta && (
                        <span className={`badge mono ${hlgMeta.pdfMeta.truncated || hlgMeta.pdfMeta.pendingPages?.length ? 'badge-amber' : 'badge-teal'}`}>
                          PDF 已尝试提取 {hlgMeta.pdfMeta.parsedPages}/{hlgMeta.pdfMeta.totalPages} 页
                          {hlgMeta.pdfMeta.truncated ? `（余 ${hlgMeta.pdfMeta.truncatedPages} 页未提）` : ''}
                          {' · 文字达阈值 '}{hlgMeta.pdfMeta.effectiveTextPages ?? '未知'} 页
                          {' · 待核 '}{hlgMeta.pdfMeta.pendingPages?.length ?? '未知'} 页
                        </span>
                      )}
                      {hlgMeta.versionDiff && (
                        <details style={{ flexBasis: '100%', maxHeight: 300, overflowY: 'auto', overflowWrap: 'anywhere' }}>
                          <summary>版本对照与重新提议原因（{hlgMeta.versionDiff.changed.length} 项）</summary>
                          {hlgMeta.versionDiff.changed.map((c, i) => (
                            <div key={i}>
                              <strong>{c.title}</strong> · {c.reason}
                              {c.previousStatus && <div>旧状态 {c.previousStatus} {c.previousNote || ''}</div>}
                              {[...c.removed.map(t => ['移除', ...t]), ...c.added.map(t => ['新增', ...t])].map(([op, type, text, quote], index) => (
                                <p key={index}>{op} · {type} · {text}<br />原句 {quote}</p>
                              ))}
                            </div>
                          ))}
                          {hlgMeta.versionDiff.unmatchedPrevious.map(c => (
                            <p key={c.stagingId}>旧候选未匹配 · {c.title} · {c.status}</p>
                          ))}
                        </details>
                      )}
                      {!!hlgMeta.claimIndex?.length && (
                        <details style={{ flexBasis: '100%', maxHeight: 300, overflowY: 'auto' }}>
                          <summary>查看全文命题与出处（{hlgMeta.claimIndex.length} 条，含未成卡命题）</summary>
                          {hlgMeta.claimIndex.map(claim => (
                            <p key={claim.id}>
                              <strong>{claim.type} · {claim.anchor || claim.id}</strong> {sanitizeIngestionDisplayText(claim.statement)}
                              {claim.forecast && <><br />预测归属待核 · {claim.forecast.pairs.map(p => p.subject + ' · ' + p.horizon).join('，')}
                                {claim.forecast.missingTerms && ' 主体或期限有缺失'}</>}
                              {claim.ambiguous && <strong> 引文重复，须确认位置</strong>}
                              {claim.occurrence && <span> 第 {claim.occurrence} 处</span>}
                              <br />{claim.ranges?.map(r => [r.anchor, r.sourceStart != null && r.sourceEnd != null
                                ? '[' + r.sourceStart + ', ' + r.sourceEnd + ')' : '', sanitizeIngestionDisplayText(r.text)]
                                .filter(Boolean).join(' ')).join(' … ') || '引文待核'}
                            </p>
                          ))}
                        </details>
                      )}
                      {hlgMeta.draftOutcomes?.filter(o => o.reason).map((o, i) => (
                        <span className="badge badge-amber" key={i}>{sanitizeIngestionDisplayText(o.title)} · {o.reason}</span>
                      ))}
                      {(hlgMeta.auditFlags || []).map((flag) => (
                        <span key={flag} className="badge badge-amber">
                          <ShieldAlert size={11} style={{ marginRight: 3, verticalAlign: -1 }} />
                          {sanitizeIngestionDisplayText(flag)}
                        </span>
                      ))}
                    </div>
                  );
                })()}
                {result.warnings.length > 0 && (
                  <div style={{ marginTop: 6, color: 'var(--amber)', fontSize: 12.5 }}>
                    <AlertTriangle size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                    {result.warnings.map((w) => sanitizeIngestionDisplayText(w)).join('；')}
                  </div>
                )}
              </div>

              {reviewSummary && (
                <section className="panel panel-pad" aria-label="导入审阅摘要">
                  <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))' }}>
                    {reviewGroups.map(([key, label]) => (
                      <details key={key} open={key==='gaps' && reviewSummary.gaps?.some(x=>x.startsWith('逐句核对')) || undefined}>
                        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>{label} · {reviewSummary[key]?.length || 0}</summary>
                        <ul style={{ fontSize: 12, maxHeight: 150, overflowY: 'auto', paddingLeft: 16 }}>
                          {reviewSummary[key]?.map((item, i) => <li key={i}>{sanitizeIngestionDisplayText(item)}</li>)}
                        </ul>
                      </details>
                    ))}
                  </div>
                </section>
              )}
              {hlgMeta?.sourceId && <HlgResultGraph key={hlgMeta.sourceId + (hlgMeta.graphHash || '')}
                sourceId={hlgMeta.sourceId} graphHash={hlgMeta.graphHash} />}

              {/* 新增候选卡 */}
              <div>
                <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>
                  <button type="button" className="btn btn-sm btn-primary" disabled={!selectedOperations.length} onClick={previewSelected}>
                    预览所选变更（{selectedOperations.length}）
                  </button>
                  新增候选卡片（{result.newCards.length} 张）
                </div>
                {result.newCards.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)', padding: 10 }}>
                    本次未提炼出需新建的独立卡片（请查看下方既有卡增订与丢弃清单）。
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {result.newCards.map((card, idx) => {
                      const key = `new-${idx}`;
                      const done = committedKeys.has(key);
                      return (
                        <div key={key} className="panel panel-pad" style={{ borderTop: `2px solid ${isMethod ? 'var(--navy)' : 'var(--teal)'}` }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
                            <div>
                              <span className={`badge ${isMethod ? 'badge-navy' : 'badge-teal'}`} style={{ marginRight: 7 }}>
                                {pickControl(key, '候选新卡 ' + (idx + 1))}
                                候选新卡 #{idx + 1}
                              </span>
                              {isMethod ? (
                                <strong style={{ fontSize: 14 }}>
                                  {sanitizeIngestionDisplayText(card.system)}（{sanitizeIngestionDisplayText(card.topic)}）
                                </strong>
                              ) : (
                                <>
                                  <strong style={{ fontSize: 14 }}>{sanitizeIngestionDisplayText(card.title)}</strong>
                                  <span className="badge badge-amber" style={{ marginLeft: 7 }}>建议等级 {sanitizeIngestionDisplayText(card.evidenceLevel).slice(0, 14) || '未定级'}</span>
                                </>
                              )}
                            </div>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  onFillNewCardForm(card);
                                  onClose();
                                }}
                              >
                                <ArrowRightCircle size={13} /> 填入新建表单微调
                              </button>
                              <button
                                type="button"
                                className={`btn btn-sm ${done ? 'btn-ghost' : isMethod ? 'btn-primary' : 'btn-teal'}`}
                                onClick={() =>
                                  !done && onRequestMutation(
                                    isMethod ? 'methodology.createCard' : 'cognition.createCard',
                                    card,
                                    (commitRes) => {
                                      markCommitted(key);
                                      void notifyHlgStagingCommitted(card, commitRes);
                                    }
                                  )
                                }
                              >
                                {done ? '已入库 ✓' : '直接预览落库 Diff'}
                              </button>
                            </div>
                          </div>

                          {/* HLG Pre-audit & Concern Warning Badges */}
                          {((Array.isArray(card.hlgConcernTags) && card.hlgConcernTags.length > 0) ||
                            (Array.isArray(card.hlgAuditWarnings) && card.hlgAuditWarnings.length > 0)) && (
                            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginBottom: 7 }}>
                              {(card.hlgConcernTags || []).map((tag: string) => (
                                <span key={tag} className="badge badge-amber" style={{ fontSize: 11 }}>
                                  <ShieldAlert size={10} style={{ marginRight: 3, verticalAlign: -1 }} />
                                  {sanitizeIngestionDisplayText(tag)}
                                </span>
                              ))}
                              {(card.hlgAuditWarnings || []).slice(0, 3).map((w: string, wi: number) => (
                                <span key={wi} className="badge badge-crimson" style={{ fontSize: 11 }}>
                                  预审提醒：{sanitizeIngestionDisplayText(w).slice(0, 48)}
                                </span>
                              ))}
                            </div>
                          )}

                          {isMethod ? (
                            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <div><strong>核心论断：</strong>{sanitizeIngestionDisplayText(card.coreThesis)}</div>
                              {card.logicChain && <div><strong>逻辑链条：</strong>{sanitizeIngestionDisplayText(card.logicChain)}</div>}
                              <div><strong>适用条件：</strong>{sanitizeIngestionDisplayText(card.applicableConditions)}</div>
                              <div style={{ color: 'var(--crimson)' }}><strong>失效信号：</strong>{card.invalidationSignals ? sanitizeIngestionDisplayText(card.invalidationSignals) : '（缺失，请先填入表单补充）'}</div>
                              <div><strong>历史案例：</strong>{sanitizeIngestionDisplayText(card.historicalCases)}</div>
                              <div style={{ color: 'var(--text-muted)' }}><strong>来源：</strong>{sanitizeIngestionDisplayText(card.source)}</div>
                            </div>
                          ) : (
                            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <div><strong style={{ color: 'var(--emerald)' }}>事实与发现：</strong>{sanitizeIngestionDisplayText(card.facts) || '暂无已定位事实'}</div>
                              {card.nonFactClaims && <div><strong>预测与观点：</strong>{sanitizeIngestionDisplayText(card.nonFactClaims)}</div>}
                              <div><strong style={{ color: 'var(--navy)' }}>产业含义：</strong>{sanitizeIngestionDisplayText(card.industryImplications)}</div>
                              <div><strong style={{ color: 'var(--teal)' }}>A 股映射：</strong>{sanitizeIngestionDisplayText(card.aShareMapping)}</div>
                              <div style={{ color: 'var(--crimson)' }}><strong>失效/更新条件：</strong>{sanitizeIngestionDisplayText(card.invalidationConditions)}</div>
                              <div style={{ color: 'var(--text-muted)' }}>
                                <strong>来源：</strong>{sanitizeIngestionDisplayText(card.source)} · <strong>关联方法论：</strong>{sanitizeIngestionDisplayText(card.relatedMethodIds || '-')} · <strong>关联认知：</strong>{sanitizeIngestionDisplayText(card.relatedCognitionIds || '-')}
                              </div>
                            </div>
                          )}

                          {relationPreview(card)}
                          {(card.sourceSha256 || card.validUntil || card.publishDate || card.tickers?.length) && (
                            <div style={{ color: 'var(--text-muted)', fontSize: 12, marginTop: 6, overflowWrap: 'anywhere' }}>
                              事件 {card.eventDate || '未知'} · 发布 {card.publishedAt || card.publishDate || '未知'} · 获取 {card.acquiredAt || '未知'}
                              {' · 复核 '}{card.nextCheckDate || '未设'} · 到期 {card.validUntil || '未设'}
                              <br />标的 {Array.isArray(card.tickers) ? card.tickers.map((t: string | { code?: string }) => typeof t === 'string' ? t : t.code).join('、') || '无' : '无'}
                              {' · 来源版本 '}{card.sourceSha256?.slice(0, 12) || '未定位'}
                            </div>
                          )}
                          {/* HLG Rationale τ Structured Box */}
                          {(() => {
                            const rat = card.hlgRationale as HlgRationale | undefined;
                            if (!rat || (!rat.mechanism && !rat.preconditions && !rat.invalidationTrigger)) return null;
                            return (
                              <div
                                style={{
                                  marginTop: 8,
                                  padding: '7px 10px',
                                  borderRadius: 6,
                                  background: 'var(--bg-soft)',
                                  border: '1px dashed color-mix(in srgb, var(--teal, var(--navy)) 45%, var(--border))',
                                  fontSize: 11.5,
                                  color: 'var(--text-secondary)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 3,
                                }}
                              >
                                <div style={{ fontWeight: 700, color: 'var(--teal, var(--navy))', display: 'flex', alignItems: 'center', gap: 5 }}>
                                  <Layers size={12} /> 核心机理与证伪依据
                                </div>
                                {rat.mechanism && <div><strong>机理 (Why)：</strong>{sanitizeIngestionDisplayText(rat.mechanism)}</div>}
                                {rat.preconditions && (
                                  <div>
                                    <strong>前提 (When)：</strong>
                                    {sanitizeIngestionDisplayText(
                                      Array.isArray(rat.preconditions) ? rat.preconditions.join('；') : rat.preconditions
                                    )}
                                  </div>
                                )}
                                {rat.invalidationTrigger && (
                                  <div style={{ color: 'var(--crimson)' }}>
                                    <strong>失效触发器 (Trigger)：</strong>{sanitizeIngestionDisplayText(rat.invalidationTrigger)}
                                  </div>
                                )}
                                {Array.isArray(rat.evidenceRefs) && rat.evidenceRefs.length > 0 && (
                                  <div style={{ color: 'var(--text-muted)' }}>
                                    <strong>证据锚点：</strong>
                                    {rat.evidenceRefs.slice(0, 3).map((refItem) => sanitizeIngestionDisplayText(refItem)).join(' ｜ ')}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 既有卡增订候选 */}
              {result.amendments.length > 0 && (
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <GitBranch size={15} color="var(--violet)" />
                    既有卡片增订候选（{result.amendments.length} 处 · 不覆盖原字段）
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {result.amendments.map((am, idx) => {
                      const key = `amend-${idx}`;
                      const done = committedKeys.has(key);
                      return (
                        <div key={key} className="panel panel-pad" style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                          <div style={{ flex: 1, minWidth: 260, fontSize: 12.5 }}>
                            <div style={{ marginBottom: 4 }}>
                              <span className="badge badge-violet mono" style={{ marginRight: 6 }}>
                                {isMethod ? `卡片 ${am.cardId}` : `认知卡 ${am.cardId}`}
                              </span>
                              {pickControl(key, '增订 ' + am.cardId, !am.valid)}
                              <strong>{sanitizeIngestionDisplayText(am.cardTitle)}</strong>
                              {!am.valid && <span className="badge badge-crimson" style={{ marginLeft: 6 }}>库内无此编号</span>}
                            </div>
                            <div style={{ color: 'var(--text-secondary)' }}>{sanitizeIngestionDisplayText(am.content)}</div>
                            {relationPreview(am)}
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!am.valid || done}
                            onClick={() =>
                              onRequestMutation(
                                isMethod ? 'methodology.appendAmendment' : 'cognition.appendAmendment',
                                { ...am },
                                () => markCommitted(key)
                              )
                            }
                          >
                            {done ? '已增订 ✓' : '预览增订 Diff'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 冲突矩阵候选（仅方法论库） */}
              {isMethod && result.conflicts.length > 0 && (
                <div>
                  <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Flame size={15} color="var(--crimson)" />
                    冲突矩阵候选（{result.conflicts.length} 项）
                  </div>
                  {result.conflicts.map((cf, idx) => {
                    const key = `conf-${idx}`;
                    const done = committedKeys.has(key);
                    return (
                      <div key={key} className="panel panel-pad" style={{ marginBottom: 8, borderTop: '2px solid var(--crimson)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                          <strong style={{ fontSize: 13.5 }}>{pickControl(key, '冲突 ' + (idx + 1))}{sanitizeIngestionDisplayText(cf.title)}</strong>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={done}
                            onClick={() =>
                              onRequestMutation('methodology.createConflict', cf, (commitRes) => {
                                markCommitted(key);
                                void notifyHlgStagingCommitted(cf as Record<string, any>, commitRes);
                              })
                            }
                          >
                            {done ? '已新增 ✓' : '预览新增冲突 Diff'}
                          </button>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          <div><strong>双方：</strong>{sanitizeIngestionDisplayText(cf.sides)}</div>
                          <div><strong>冲突点：</strong>{sanitizeIngestionDisplayText(cf.conflictPoint)}</div>
                          <div><strong>折中判别：</strong>{sanitizeIngestionDisplayText(cf.resolution)}</div>
                          {relationPreview(cf)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 丢弃清单 */}
              {result.discarded.length > 0 && (
                <div className="field-block" style={{ marginBottom: 0, background: 'var(--bg-soft)' }}>
                  <div className="field-block-label">按契约过滤丢弃项（{result.discarded.length} 项）</div>
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12, color: 'var(--text-muted)' }}>
                    {result.discarded.map((d, i) => (
                      <li key={i}>
                        <strong>{sanitizeIngestionDisplayText(d.item)}</strong> — {sanitizeIngestionDisplayText(d.reason)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
