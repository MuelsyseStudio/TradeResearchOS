import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Bot,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Clock,
  Cpu,
  ExternalLink,
  Eye,
  FileJson,
  Globe,
  History,
  ImagePlus,
  Loader2,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../api';
import { isImageFile, spliceVisionMarkdownIntoPlainText } from '../utils/pdfVisionSplice';
import {
  buildAttachedEvidenceFactsText,
  evidenceBlobUrl,
  formatAlertConditionSummary,
  formatAlertSourceLabel,
  getEvidenceSnapshot,
  snapshotRecordToDraftContext,
} from '../services/phase1-client';
import {
  attachEvidenceToJudgmentPayload,
  buildJudgmentDraftEvidenceBundle,
  buildJudgmentEvidenceRef,
  detectPhase2LlmErrorAlert,
  extractJudgmentFormFingerprint,
  normalizePacketQualityGate,
  revalidateJudgmentFourDim,
  startPhase2AiJudgmentJob,
} from '../services/phase2-client';
import type {
  AttachedAlertEvidence,
  ChartDraftEvidenceContext,
  EvidencePriceLevels,
  EvidenceQuoteSnapshot,
} from '../types/phase1-evidence';
import type {
  CommitteeRoleKey,
  JudgmentDraftEvidenceBundle,
  PacketQualityGateResult,
  Phase2LlmErrorAlert,
  RoleProvidersConfig,
} from '../types/phase2-watchlist';
import type {
  AiProvider,
  AiSafeConfig,
  BackgroundJobSummary,
  DebateTranscript,
  ExtractedDoc,
  JudgmentEntry,
  ReconcileItem,
  ReconcileReport,
  StockResearchPacket,
} from '../types';
import { AI_PROVIDER_OPTIONS, AiProviderPicker, getAiProviderModelLabel, isAiProviderReady } from './AiProviderPicker';
import { ReconcileAuditBanner } from './ReconcileAuditBanner';
import { ComplianceDisclaimerBanner } from './ComplianceDisclaimerBanner';

type JudgmentDimension = 'industry' | 'technical' | 'theme' | 'leader';
type ResearchDepthTier = 'quick' | 'tear_sheet' | 'deep_pack';

const RESEARCH_DEPTH_OPTIONS: readonly {
  id: ResearchDepthTier;
  label: string;
  desc: string;
}[] = [
  { id: 'quick', label: '快答速判', desc: '精简核心矛盾与风险边界，节省上下文' },
  { id: 'tear_sheet', label: '投资速览 (Tear Sheet)', desc: '完整六节 + analysisBrief 契约 + 打印版速览' },
  { id: 'deep_pack', label: '深度研究包', desc: '含三情景推演、排除替代解释与真公式 .xlsx 驱动参数' },
];

const JUDGMENT_DIMENSION_OPTIONS: readonly {
  id: JudgmentDimension;
  label: string;
  desc: string;
  antiMix: string;
  color: string;
}[] = [
  {
    id: 'industry',
    label: '产业方向',
    desc: '基本面 / 季报单季拐点 / 产业链卡位 / 订单估值',
    antiMix: '主轴 S1/S2：严禁用短线连板情绪替代财报与供需验证',
    color: 'var(--navy)',
  },
  {
    id: 'technical',
    label: '技术面方向',
    desc: '价格行为 / 均线乖离 / 支撑阻力 / 量价背离',
    antiMix: '主轴 S3：严禁用宏大产业叙事替技术破位找借口',
    color: 'var(--teal)',
  },
  {
    id: 'theme',
    label: '题材方向',
    desc: '事件催化 / 叙事发酵阶段 / 板块梯队 / 认知背书',
    antiMix: '主轴 S4+认知库：严禁混淆题材情绪扩张与业绩兑现逻辑',
    color: 'var(--amber)',
  },
  {
    id: 'leader',
    label: '短线龙头地位',
    desc: '连板身位 / 换手封单 / 情绪周期节点 / 卡位淘汰',
    antiMix: '主轴 S4 龙头战法：严禁断板退潮期拿基本面安慰锁仓',
    color: 'var(--crimson)',
  },
];

const COMMITTEE_ROLE_META: readonly {
  key: CommitteeRoleKey;
  label: string;
  desc: string;
  accent: string;
}[] = [
  { key: 'bull', label: '多头研究员 (bull)', desc: '正面产业逻辑与催化观测', accent: '#dc2626' },
  { key: 'bear', label: '空头质疑员 (bear)', desc: '魔鬼代言人 / 证伪与风险排查', accent: '#16a34a' },
  { key: 'chief', label: '风控终审官 (chief)', desc: '无谄媚裁决与最终草稿定稿', accent: 'var(--navy)' },
];

const MISSING_DOMAIN_LABELS: Record<string, string> = {
  packet: '完整数据包',
  target: '标的解析',
  quote: '实时/最新行情',
  financials: '财务报表',
  announcements: '官方公告',
  news: '新闻舆情',
  shareholders_lockups: '股东筹码/限售解禁',
};

function qualityGradePalette(grade: PacketQualityGateResult['grade']) {
  if (grade === 'A') return { bg: 'var(--emerald-soft)', fg: 'var(--emerald)', border: 'color-mix(in srgb, var(--emerald) 38%, transparent)' };
  if (grade === 'B') return { bg: 'color-mix(in srgb, var(--teal) 12%, transparent)', fg: 'var(--teal)', border: 'color-mix(in srgb, var(--teal) 36%, transparent)' };
  if (grade === 'C') return { bg: 'var(--amber-soft)', fg: 'var(--amber)', border: 'color-mix(in srgb, var(--amber) 42%, transparent)' };
  return { bg: 'color-mix(in srgb, var(--crimson) 11%, transparent)', fg: 'var(--crimson)', border: 'color-mix(in srgb, var(--crimson) 42%, transparent)' };
}

interface AiJudgmentPanelProps {
  aiConfig: AiSafeConfig | null;
  currentForm?: Record<string, any>;
  recentJudgmentJob?: BackgroundJobSummary | null;
  externalTargetQuery?: string;
  externalQuickTrigger?: {
    query: string;
    dimension?: JudgmentDimension;
    nonce: number;
    evidenceSnapshotId?: string;
    evidenceSummary?: ChartDraftEvidenceContext | null;
    alertContext?: AttachedAlertEvidence | null;
  } | null;
  attachedEvidenceId: string | null;
  setAttachedEvidenceId: (id: string | null) => void;
  existingJudgments?: JudgmentEntry[];
  onJumpToJudgment?: (id: string) => void;
  onPreviewJudgment?: (id: string) => void;
  onJobStarted?: (job: BackgroundJobSummary) => void;
  onJobFinished?: () => void;
  onDraftGenerated: (formPatch: Record<string, any>, evidenceBundle?: JudgmentDraftEvidenceBundle) => void;
  onEvidenceContextChange?: (evidenceBundle: JudgmentDraftEvidenceBundle | null) => void;
  onOpenAiSettings: () => void;
  onToast: (msg: string) => void;
}

export async function computePacketFingerprint(packet: StockResearchPacket | null): Promise<string> {
  if (!packet) return 'none';
  const canonical = JSON.stringify(packet, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return 'ev-' + Array.from(new Uint8Array(digest, 0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const AiJudgmentPanel: React.FC<AiJudgmentPanelProps> = ({
  aiConfig,
  currentForm,
  recentJudgmentJob,
  externalTargetQuery,
  externalQuickTrigger,
  attachedEvidenceId,
  setAttachedEvidenceId,
  existingJudgments = [],
  onJumpToJudgment,
  onPreviewJudgment,
  onJobStarted,
  onJobFinished,
  onDraftGenerated,
  onEvidenceContextChange,
  onOpenAiSettings,
  onToast,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [stockQuery, setStockQuery] = useState('');
  const [analysisDimension, setAnalysisDimension] = useState<JudgmentDimension>('industry');
  const [depthTier, setDepthTier] = useState<ResearchDepthTier>('tear_sheet');
  const [hint, setHint] = useState('');
  const [enableWebResearch, setEnableWebResearch] = useState(true);
  const [debateMode, setDebateMode] = useState(false);
  const [sourceName, setSourceName] = useState('');
  const [sourceText, setSourceText] = useState('');
  const [extractedMeta, setExtractedMeta] = useState<ExtractedDoc | null>(null);
  const [extracting, setExtracting] = useState(false);

  const [researchPacket, setResearchPacket] = useState<StockResearchPacket | null>(null);
  const [copiedPromptContext, setCopiedPromptContext] = useState<{
    promptContextId: string;
    packetFingerprint: string;
  } | null>(null);
  const [collectingWeb, setCollectingWeb] = useState(false);
  const [showDossierDetail, setShowDossierDetail] = useState(false);

  const [selectedProvider, setSelectedProvider] = useState<AiProvider>(aiConfig?.provider || 'codex_cli');
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [activeJobStartedAt, setActiveJobStartedAt] = useState<number>(Date.now());
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastResultInfo, setLastResultInfo] = useState<{
    summary: string;
    warnings: string[];
    auditTrail: Record<string, any> | null;
    reconcile?: ReconcileReport | null;
    debateTranscript?: DebateTranscript | null;
    analysisBrief?: Record<string, any> | null;
    qualityGate?: PacketQualityGateResult | null;
    degradedDraft?: boolean;
    roleRouting?: Record<string, any> | null;
    structureAudit?: {
      ok: boolean;
      depthTier: string;
      depthLabel: string;
      contentHash: string;
      totalCount: number;
      passCount: number;
      blockingCount: number;
      warningCount: number;
      checks: { id: string; name: string; passed: boolean; severity: string; message: string; details?: string[] }[];
    } | null;
  } | null>(null);
  const [auditedFormSig, setAuditedFormSig] = useState<string>('');
  const [validatingStructure, setValidatingStructure] = useState(false);
  const [exportingTearSheet, setExportingTearSheet] = useState(false);
  const [exportingXlsx, setExportingXlsx] = useState(false);
  const [applyingReconcile, setApplyingReconcile] = useState(false);
  const [showDebateBox, setShowDebateBox] = useState(true);

  // Phase 2: 投委会异构角色模型覆写 + 前置质量门 A-F + 截断/CLI 登录失效警示
  const [showRoleProviders, setShowRoleProviders] = useState(false);
  const [roleProviderOverrides, setRoleProviderOverrides] = useState<
    Record<CommitteeRoleKey, { provider: AiProvider | ''; model: string }>
  >({
    bull: { provider: '', model: '' },
    bear: { provider: '', model: '' },
    chief: { provider: '', model: '' },
  });
  const [qualityGateResult, setQualityGateResult] = useState<PacketQualityGateResult | null>(null);
  const [allowDegradedDraftOptIn, setAllowDegradedDraftOptIn] = useState(false);
  const [phase2ErrorAlert, setPhase2ErrorAlert] = useState<Phase2LlmErrorAlert | null>(null);
  // Phase 2 Codex #10: 端到端保留原始 researchPacket + 服务端可解析证据引用（生成 -> 改稿 -> 预检 -> 预览 -> 正式提交）
  const [sourceJobId, setSourceJobId] = useState<string | null>(null);
  const [latestEvidenceVersion, setLatestEvidenceVersion] = useState<string | null>(null);
  const [latestPrecheckTicket, setLatestPrecheckTicket] = useState<Record<string, any> | null>(null);

  const [showJsonImport, setShowJsonImport] = useState(false);
  const [manualJson, setManualJson] = useState('');

  // Phase 1 Contract 3: 不可变看图证据卡 + 带入的盘中预警事实卡（零 base64、零额外 Token）
  const [attachedEvidence, setAttachedEvidence] = useState<ChartDraftEvidenceContext | null>(null);
  const [attachedAlert, setAttachedAlert] = useState<AttachedAlertEvidence | null>(null);
  const [loadingEvidence, setLoadingEvidence] = useState(false);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [showFullEvidenceQa, setShowFullEvidenceQa] = useState(false);

  const appliedJobIds = useRef<Set<string>>(new Set());
  const onDraftGeneratedRef = useRef(onDraftGenerated);
  const onEvidenceContextChangeRef = useRef(onEvidenceContextChange);
  const onJobFinishedRef = useRef(onJobFinished);
  const onToastRef = useRef(onToast);
  const researchPacketRef = useRef<StockResearchPacket | null>(researchPacket);
  const attachedEvidenceIdRef = useRef<string | null>(attachedEvidenceId);
  const depthTierRef = useRef<ResearchDepthTier>(depthTier);
  const sourceJobIdRef = useRef<string | null>(sourceJobId);
  const latestEvidenceVersionRef = useRef<string | null>(latestEvidenceVersion);
  onDraftGeneratedRef.current = onDraftGenerated;
  onEvidenceContextChangeRef.current = onEvidenceContextChange;
  onJobFinishedRef.current = onJobFinished;
  onToastRef.current = onToast;
  researchPacketRef.current = researchPacket;
  attachedEvidenceIdRef.current = attachedEvidenceId;
  depthTierRef.current = depthTier;
  sourceJobIdRef.current = sourceJobId;
  latestEvidenceVersionRef.current = latestEvidenceVersion;

  const emitDraftWithEvidence = (
    rawForm: Record<string, any>,
    overrides?: {
      researchPacket?: StockResearchPacket | null;
      sourceJobId?: string | null;
      evidenceSnapshotId?: string | null;
      evidencePacketId?: string | null;
      evidenceVersion?: string | null;
      analysisBrief?: Record<string, any> | null;
      depthTier?: ResearchDepthTier;
      precheckTicket?: Record<string, any> | null;
      marketContext?: Record<string, any> | null;
    }
  ) => {
    const resolvedPacket =
      overrides?.researchPacket !== undefined ? overrides.researchPacket : researchPacketRef.current;
    const resolvedJobId =
      overrides?.sourceJobId !== undefined ? overrides.sourceJobId : sourceJobIdRef.current;
    const resolvedEvSnapId =
      overrides?.evidenceSnapshotId !== undefined ? overrides.evidenceSnapshotId : attachedEvidenceIdRef.current;
    const resolvedEvVer =
      overrides?.evidenceVersion !== undefined ? overrides.evidenceVersion : latestEvidenceVersionRef.current;
    const resolvedDepth = overrides?.depthTier || depthTierRef.current;
    const bundle = buildJudgmentDraftEvidenceBundle({
      researchPacket: resolvedPacket,
      sourceJobId: resolvedJobId,
      evidenceSnapshotId: resolvedEvSnapId,
      evidencePacketId: overrides?.evidencePacketId ?? null,
      evidenceVersion: resolvedEvVer,
      existingRef: (rawForm as any)?.evidenceRef ?? null,
      analysisBrief: overrides?.analysisBrief ?? null,
      depthTier: resolvedDepth,
      precheckTicket: overrides?.precheckTicket ?? null,
      marketContext: overrides?.marketContext ?? null,
    });
    if (bundle.sourceJobId) setSourceJobId(bundle.sourceJobId);
    if (bundle.evidenceVersion) setLatestEvidenceVersion(bundle.evidenceVersion);
    if (overrides?.precheckTicket !== undefined) setLatestPrecheckTicket(overrides.precheckTicket ?? null);
    onEvidenceContextChangeRef.current?.(bundle);
    const enrichedForm = attachEvidenceToJudgmentPayload(rawForm, bundle);
    onDraftGeneratedRef.current(enrichedForm, bundle);
    return { enrichedForm, bundle };
  };

  const running = Boolean(activeJobId);

  useEffect(() => {
    if (aiConfig?.provider) {
      setSelectedProvider(aiConfig.provider);
    }
  }, [aiConfig?.provider]);

  useEffect(() => {
    if (externalTargetQuery && externalTargetQuery.trim() && !stockQuery.trim()) {
      setStockQuery(externalTargetQuery.trim());
    }
  }, [externalTargetQuery, stockQuery]);

  // 从「跨市场盯盘看板 / 公司投研 / 全屏看图」点击 AI 研判跳转过来时，强制替换为目标标的与研判维度并接住不可变证据/预警上下文（零 LLM Token 消耗、零 base64）
  useEffect(() => {
    if (!externalQuickTrigger?.query) return;
    let alive = true;
    setStockQuery(externalQuickTrigger.query.trim());
    if (externalQuickTrigger.dimension) {
      setAnalysisDimension(externalQuickTrigger.dimension);
    }
    setResearchPacket(null);
    setCopiedPromptContext(null);
    setLastResultInfo(null);
    setQualityGateResult(null);
    setAllowDegradedDraftOptIn(false);
    setPhase2ErrorAlert(null);
    setSourceJobId(null);
    setLatestEvidenceVersion(null);
    setLatestPrecheckTicket(null);
    setEvidenceError(null);
    setShowFullEvidenceQa(false);
    onEvidenceContextChangeRef.current?.(null);

    const incomingEvId = attachedEvidenceIdRef.current;
    const incomingEvSummary = incomingEvId && externalQuickTrigger.evidenceSummary?.evidenceSnapshotId === incomingEvId
      ? externalQuickTrigger.evidenceSummary : null;
    const incomingAlert = externalQuickTrigger.alertContext || null;

    setAttachedEvidence(incomingEvSummary);
    setAttachedAlert(incomingAlert);

    if (incomingEvSummary || incomingAlert) {
      const injected = buildAttachedEvidenceFactsText(incomingEvSummary, incomingAlert);
      if (injected) {
        setSourceText(injected);
        setSourceName(
          incomingEvSummary
            ? `看图不可变证据 ${incomingEvSummary.evidenceSnapshotId}${incomingAlert ? ' + 盘中预警' : ''}`
            : `盘中预警 ${incomingAlert?.alertId || ''}`
        );
      }
    }

    if (incomingEvId && !incomingEvSummary) {
      setLoadingEvidence(true);
      getEvidenceSnapshot(incomingEvId)
        .then((res) => {
          if (!alive || attachedEvidenceIdRef.current !== incomingEvId) return;
          const ctx = snapshotRecordToDraftContext(res.snapshot, evidenceBlobUrl(res.snapshot.imageSha256));
          setAttachedEvidence(ctx);
          const injected = buildAttachedEvidenceFactsText(ctx, incomingAlert);
          if (injected) {
            setSourceText((prev) => (prev.trim() ? prev : injected));
            setSourceName((prev) => prev || `看图不可变证据 ${ctx.evidenceSnapshotId}`);
          }
        })
        .catch((err: unknown) => {
          if (!alive) return;
          setEvidenceError(err instanceof Error ? err.message : '加载不可变看图证据失败');
        })
        .finally(() => {
          if (alive) setLoadingEvidence(false);
        });
    } else {
      setLoadingEvidence(false);
    }

    return () => {
      alive = false;
    };
  }, [externalQuickTrigger]);

  // 刷新后如后端仍有运行中的标的研判任务，自动接管（防竞态重挂）
  useEffect(() => {
    if (
      !activeJobId &&
      recentJudgmentJob &&
      recentJudgmentJob.status === 'running' &&
      !appliedJobIds.current.has(recentJudgmentJob.id)
    ) {
      setActiveJobId(recentJudgmentJob.id);
      const ts = recentJudgmentJob.startedAt ? new Date(recentJudgmentJob.startedAt).getTime() : Date.now();
      setActiveJobStartedAt(Number.isFinite(ts) ? ts : Date.now());
    }
  }, [activeJobId, recentJudgmentJob]);

  const inspectActiveJob = useCallback(async (jobId: string) => {
    try {
      const res = await api.getJob(jobId);
      const job = res.job;
      if (job.status === 'completed') {
        setActiveJobId(null);
        onJobFinishedRef.current?.();
        const jobResult: any = job.result || null;
        const gate = normalizePacketQualityGate(
          jobResult?.qualityGate ?? jobResult?.debateTranscript?.qualityGate
        );
        if (gate) {
          setQualityGateResult(gate);
        }
        if (jobResult?.blocked === true && !appliedJobIds.current.has(job.id)) {
          appliedJobIds.current.add(job.id);
          if (jobResult.researchPacket) {
            setResearchPacket(jobResult.researchPacket);
            setCopiedPromptContext(null);
          }
          setAllowDegradedDraftOptIn(false);
          onToastRef.current(
            gate
              ? `前置质量门控拦截（评级 ${gate.grade}，得分 ${gate.score}/100）：本次 LLM Token 消耗 = 0`
              : jobResult.error || '数据包前置质量门未通过，已阻断生成（LLM 调用 0 次）'
          );
        } else if (jobResult?.form && !appliedJobIds.current.has(job.id)) {
          appliedJobIds.current.add(job.id);
          const effectivePacket = jobResult.researchPacket || researchPacketRef.current || null;
          if (jobResult.researchPacket) {
            setResearchPacket(jobResult.researchPacket);
            setCopiedPromptContext(null);
          }
          const truncAlert = detectPhase2LlmErrorAlert({
            code: jobResult.code || jobResult.auditTrail?.errorCode,
            message: jobResult.error,
            outputTruncated: Boolean(jobResult.outputTruncated || jobResult.auditTrail?.outputTruncated),
            finishReason: jobResult.finishReason || jobResult.auditTrail?.finishReason,
            warnings: jobResult.warnings || [],
            provider: jobResult.auditTrail?.provider,
            model: jobResult.auditTrail?.model,
          });
          setPhase2ErrorAlert(truncAlert);
          const isDegraded = Boolean(jobResult.degradedDraft || gate?.degradedDraft || jobResult.form?.degradedDraft);
          const resolvedEvVer =
            jobResult.evidenceVersion ||
            jobResult.structureAudit?.evidenceVersion ||
            jobResult.reconcile?.evidenceVersion ||
            jobResult.precheckTicket?.evidenceVersion ||
            null;
          const resolvedTicket =
            jobResult.precheckTicket || jobResult.structureAudit?.ticket || null;
          setLastResultInfo({
            summary: jobResult.summary || '',
            warnings: jobResult.warnings || [],
            auditTrail: jobResult.auditTrail || null,
            reconcile: jobResult.reconcile || null,
            debateTranscript: jobResult.debateTranscript || null,
            analysisBrief: jobResult.analysisBrief || null,
            qualityGate: gate,
            degradedDraft: isDegraded,
            roleRouting:
              jobResult.roleRouting ||
              jobResult.debateTranscript?.roleRouting ||
              jobResult.auditTrail?.roleRouting ||
              null,
            structureAudit: jobResult.structureAudit || null,
          });
          setAuditedFormSig(extractJudgmentFormFingerprint(jobResult.form || {}));
          emitDraftWithEvidence(jobResult.form, {
            researchPacket: effectivePacket,
            sourceJobId: job.id,
            evidencePacketId: jobResult.evidencePacketId || jobResult.evidenceRef?.evidencePacketId || null,
            evidenceVersion: resolvedEvVer,
            analysisBrief: jobResult.analysisBrief || null,
            depthTier: (jobResult.depthTier as ResearchDepthTier) || depthTierRef.current,
            precheckTicket: resolvedTicket,
            marketContext: jobResult.marketContext || null,
          });
          onToastRef.current(
            isDegraded
              ? `已生成降级草稿（degradedDraft=true，不计入正式研判成绩）：「${jobResult.form.target || '目标标的'}」`
              : `标的研判 AI 分析完成！已自动填充「${jobResult.form.target || '目标标的'}」全部字段与 ${
                  (jobResult.form.hypotheses || []).length
                } 条可证伪假设`
          );
        }
      } else if (job.status === 'failed' || job.status === 'cancelled') {
        appliedJobIds.current.add(job.id);
        setActiveJobId(null);
        onJobFinishedRef.current?.();
        if (job.status === 'failed') {
          const jobAny = job as any;
          const alert = detectPhase2LlmErrorAlert({
            code: jobAny.errorCode || jobAny.code || job.meta?.errorCode,
            message: job.error || '',
            outputTruncated: Boolean(job.meta?.outputTruncated),
            finishReason: job.meta?.finishReason,
            provider: job.meta?.provider,
            model: job.meta?.model,
          });
          if (alert) setPhase2ErrorAlert(alert);
          const failGate = normalizePacketQualityGate(jobAny.qualityGate ?? job.meta?.qualityGate);
          if (failGate) setQualityGateResult(failGate);
        }
        onToastRef.current(
          job.status === 'cancelled'
            ? '标的研判 AI 任务已取消'
            : `标的研判 AI 分析失败：${job.error || '未知错误'}`
        );
      }
    } catch {
      // retry next tick
    }
  }, []);

  // 后台进度追踪：优先消费全局 SSE job_update 事件，仅在 SSE 未连接时降级轮询（后台标签暂停）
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

    const onSseEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ type?: string; payload?: any }>).detail;
      if (detail?.type !== 'job_update') return;
      const j = detail.payload?.job;
      if (!j || j.id !== activeJobId) return;
      if (j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled') {
        void inspectActiveJob(activeJobId);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('srw:sse-event', onSseEvent);
    }

    const poll = setInterval(() => {
      if (typeof window !== 'undefined' && (window as any).__srwSseConnected) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void inspectActiveJob(activeJobId);
    }, 2000);

    return () => {
      clearInterval(tick);
      clearInterval(poll);
      if (typeof window !== 'undefined') {
        window.removeEventListener('srw:sse-event', onSseEvent);
      }
    };
  }, [activeJobId, activeJobStartedAt, inspectActiveJob]);

  const effectiveQuery = stockQuery.trim() || (externalTargetQuery || '').trim();

  // 实时匹配台账中同一标的的过往研判成果（支持 A股 6 位代码、美股 Ticker 如 NVDA/TSM 及简称）
  const matchedPastJudgments = useMemo(() => {
    const q = effectiveQuery;
    if (!q || q.length < 2) return [];
    const codeM =
      q.match(/\b(\d{6})\b/) ||
      q.match(/\b([A-Za-z]{1,6})\.(?:US|O|N|NASDAQ|NYSE)\b/i) ||
      q.match(/^([A-Za-z]{1,6})$/);
    const code = (researchPacket?.target?.code || (codeM ? codeM[1] : '')).toUpperCase();
    const nameClean = (researchPacket?.target?.name || q)
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/\b\d{6}(?:\.[A-Z]{2})?\b/gi, '')
      .replace(/\b[A-Za-z]{1,6}\.(?:US|O|N|NASDAQ|NYSE)\b/gi, '')
      .trim();

    return existingJudgments.filter((j) => {
      if (code && j.stockCode && j.stockCode.toUpperCase() === code) return true;
      if (nameClean.length >= 2 && (j.stockName === nameClean || j.target.includes(nameClean))) return true;
      return false;
    });
  }, [effectiveQuery, researchPacket, existingJudgments]);

  const [pdfVisionBusy, setPdfVisionBusy] = useState(false);
  const [pdfVisionProgress, setPdfVisionProgress] = useState('');
  const [pdfVisionDonePages, setPdfVisionDonePages] = useState<number[]>([]);
  const pdfVisionAbortRef = useRef<AbortController | null>(null);

  const handleFileSelected = async (file: File | undefined, { appendIfImage = false } = {}) => {
    if (!file) return;
    const isImg = isImageFile(file);
    setExtracting(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取本地文件失败'));
        reader.readAsDataURL(file);
      });
      const res = await api.extractDocument(file.name, base64, {
        provider: selectedProvider,
        hint: hint || undefined,
        scanPdfVisuals: !isImg,
      });
      if (isImg) {
        setSourceText((prev) =>
          appendIfImage && prev.trim() ? `${prev.trim()}\n\n${res.extracted.text}` : res.extracted.text
        );
        if (!sourceName.trim() || !appendIfImage) setSourceName(file.name);
        setExtractedMeta(res.extracted);
        onToast(
          `已完成识图 ${file.name}（${res.extracted.visionInfo?.imageType || '产业链/图表'} · ${res.extracted.extractedChars} 字）`
        );
      } else {
        setExtractedMeta(res.extracted);
        setSourceName(file.name);
        setSourceText(res.extracted.text);
        setPdfVisionDonePages([]);
        const visualCount = res.extracted.visualScan?.recommendedPages?.length || 0;
        onToast(
          `已解析 ${file.name}（${res.extracted.pageCount ? `${res.extracted.pageCount} 页，` : ''}${res.extracted.extractedChars} 字${visualCount > 0 ? `；检测到 ${visualCount} 页产业链/图表可一键视觉补抽` : ''}）`
        );
      }
    } catch (err: any) {
      onToast(`${isImg ? '图片视觉解析' : '文档提取'}失败：${err.message}`);
    } finally {
      setExtracting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRunJudgmentPdfVision = async () => {
    const pages = extractedMeta?.visualScan?.recommendedPages || [];
    if (!extractedMeta?.pdfToken || pages.length === 0 || pdfVisionBusy) return;
    const ctrl = new AbortController();
    pdfVisionAbortRef.current = ctrl;
    setPdfVisionBusy(true);
    let okCount = 0;
    try {
      for (let i = 0; i < pages.length; i++) {
        if (ctrl.signal.aborted) break;
        const p = pages[i];
        setPdfVisionProgress(`识图 P${p} (${i + 1}/${pages.length})`);
        const res = await api.analyzePdfVisionPages(
          {
            pdfToken: extractedMeta.pdfToken,
            fileName: extractedMeta.fileName,
            pages: [p],
            hint: hint || undefined,
            provider: selectedProvider,
          },
          ctrl.signal
        );
        const md = res.supplementsByPage?.[String(p)];
        if (md) {
          okCount += 1;
          setSourceText((prev) => spliceVisionMarkdownIntoPlainText(prev, p, md));
          setPdfVisionDonePages((prev) => [...new Set([...prev, p])].sort((a, b) => a - b));
        }
      }
      onToast(
        ctrl.signal.aborted
          ? `已停止识图，已回填 ${okCount} 页视觉解析内容。`
          : `PDF 图表页视觉补抽完成：共回填 ${okCount} 页产业链/图表内容至补充材料。`
      );
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        onToast(`PDF 视觉补抽失败：${err.message}`);
      }
    } finally {
      pdfVisionAbortRef.current = null;
      setPdfVisionBusy(false);
      setPdfVisionProgress('');
    }
  };

  const handleMaterialPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    const ext = file.type.includes('jpeg') ? '.jpg' : file.type.includes('webp') ? '.webp' : '.png';
    const namedFile = new File([file], `粘贴产业链图_${Date.now()}${ext}`, { type: file.type || 'image/png' });
    handleFileSelected(namedFile, { appendIfImage: true });
  };

  const handleCollectWebResearch = async () => {
    if (!effectiveQuery) {
      onToast('请先输入标的名称或代码（支持 A股如 688809/中际旭创、美股如 NVDA/英伟达/TSM、港股如 00700）。');
      return;
    }
    setCollectingWeb(true);
    try {
      const res = await api.collectStockResearch(effectiveQuery);
      setResearchPacket(res.packet);
      setCopiedPromptContext(null);
      const packetGate = normalizePacketQualityGate((res as any)?.qualityGate ?? (res.packet as any)?.qualityGate);
      setQualityGateResult(packetGate);
      setAllowDegradedDraftOptIn(false);
      setLatestEvidenceVersion((res.packet as any)?.evidenceVersion || null);
      setLatestPrecheckTicket(null);
      onEvidenceContextChangeRef.current?.(
        buildJudgmentDraftEvidenceBundle({
          researchPacket: res.packet,
          sourceJobId: sourceJobIdRef.current,
          evidenceSnapshotId: attachedEvidenceIdRef.current,
          evidenceVersion: (res.packet as any)?.evidenceVersion || null,
          analysisBrief: lastResultInfo?.analysisBrief || null,
          depthTier,
        })
      );
      setShowDossierDetail(true);
      if (res.packet.target.resolved) {
        setStockQuery(`${res.packet.target.name}（${res.packet.target.secuCode}）`);
        const isUS = res.packet.target.marketKind === 'US';
        onToast(
          isUS
            ? `已联网搜集美股 ${res.packet.target.name}（${res.packet.target.secuCode}）：GAAP 季报 ${res.packet.counts.financialPeriods}期 · 实时新闻 ${res.packet.counts.news}条 · 跨市场基准指数已锚定`
            : `已联网搜集 ${res.packet.target.name}（${res.packet.target.secuCode}）：A级财报 ${res.packet.counts.financialPeriods}期 · 官方公告 ${res.packet.counts.announcements}条 · 券商研报 ${res.packet.counts.brokerReports}篇 · 实时新闻 ${res.packet.counts.news}条`
        );
      } else {
        onToast(`未匹配到证券代码，已检索到相关实时财经新闻 ${res.packet.counts.news} 条。`);
      }
    } catch (err: any) {
      onToast(`联网采集失败：${err.message}`);
    } finally {
      setCollectingWeb(false);
    }
  };

  const activeRoleOverrideCount = useMemo(
    () =>
      COMMITTEE_ROLE_META.filter(
        (r) => Boolean(roleProviderOverrides[r.key].provider || roleProviderOverrides[r.key].model.trim())
      ).length,
    [roleProviderOverrides]
  );

  const buildRoleProvidersPayload = (): RoleProvidersConfig | null => {
    const out: RoleProvidersConfig = {};
    let hasAny = false;
    for (const r of COMMITTEE_ROLE_META) {
      const cfg = roleProviderOverrides[r.key];
      const prov = cfg.provider || (cfg.model.trim() ? selectedProvider : '');
      if (prov) {
        out[r.key] = {
          provider: prov,
          ...(cfg.model.trim() ? { model: cfg.model.trim() } : {}),
        };
        hasAny = true;
      }
    }
    return hasAny ? out : null;
  };

  const handleRunAi = async (explicitAllowDegraded = false) => {
    if (!effectiveQuery && sourceText.trim().length < 15) {
      onToast('请输入标的名称/6位代码（自动联网搜集资料），或上传/粘贴至少 15 字研判材料。');
      return;
    }
    if (!isAiProviderReady(aiConfig, selectedProvider)) {
      onToast('当前所选 AI 引擎尚未就绪，请先在设置中配置 API Key 或检查本机 CLI 登录状态。');
      onOpenAiSettings();
      return;
    }

    setPhase2ErrorAlert(null);

    // 若联网已开启且输入了新标的（尚未采集或标的已变），先实时抓取并展示给用户透明核验，再立刻启动后台 AI 分析
    let packetToUse = researchPacket;
    const queryChanged =
      packetToUse &&
      effectiveQuery &&
      !effectiveQuery.includes(packetToUse.target.code || '__NONE__') &&
      !effectiveQuery.includes(packetToUse.target.name || '__NONE__');

    if (enableWebResearch && effectiveQuery && (!packetToUse || queryChanged)) {
      setCollectingWeb(true);
      try {
        const res = await api.collectStockResearch(effectiveQuery);
        packetToUse = res.packet;
        setResearchPacket(res.packet);
        setCopiedPromptContext(null);
        const packetGate = normalizePacketQualityGate((res as any)?.qualityGate ?? (res.packet as any)?.qualityGate);
        if (packetGate) setQualityGateResult(packetGate);
        if (res.packet.target.resolved) {
          setStockQuery(`${res.packet.target.name}（${res.packet.target.secuCode}）`);
        }
      } catch {
        packetToUse = null;
      } finally {
        setCollectingWeb(false);
      }
    }

    try {
      const codeMatch = effectiveQuery.match(/\b(\d{6})\b/);
      const attachedFacts = buildAttachedEvidenceFactsText(attachedEvidence, attachedAlert);
      const composedSourceText = (() => {
        const base = sourceText.trim();
        if (!attachedFacts) return sourceText;
        const alreadyHasEv = !attachedEvidenceId || base.includes(attachedEvidenceId);
        const alreadyHasAlert = !attachedAlert?.alertId || base.includes(attachedAlert.alertId);
        if (alreadyHasEv && alreadyHasAlert && base) return sourceText;
        return base ? `${attachedFacts}\n\n${base}` : attachedFacts;
      })();
      const composedHint = (() => {
        const h = hint.trim();
        const refs: string[] = [];
        if (attachedEvidenceId && !h.includes(attachedEvidenceId)) refs.push(`evidenceSnapshotId=${attachedEvidenceId}`);
        if (attachedAlert?.alertId && !h.includes(attachedAlert.alertId)) refs.push(`alertId=${attachedAlert.alertId}`);
        if (!refs.length) return h;
        return h ? `${h} [${refs.join(', ')}]` : `[${refs.join(', ')}]`;
      })();

      const roleProvidersPayload = debateMode ? buildRoleProvidersPayload() : null;
      const useDegraded = Boolean(explicitAllowDegraded || allowDegradedDraftOptIn);

      const res = await startPhase2AiJudgmentJob({
        sourceText: composedSourceText,
        meta: {
          targetHint: packetToUse?.target?.resolved
            ? `${packetToUse.target.name}（${packetToUse.target.secuCode}）`
            : effectiveQuery,
          stockCode: packetToUse?.target?.code || (codeMatch ? codeMatch[1] : ''),
          sourceName: sourceName || (enableWebResearch ? '实时联网资料包 + 用户输入' : '用户粘贴研判材料'),
          analysisDimension,
          depthTier,
          hint: composedHint,
        },
        provider: selectedProvider,
        researchPacket: enableWebResearch ? packetToUse : null,
        enableWebResearch,
        debateMode,
        roleProviders: roleProvidersPayload,
        allowDegradedDraft: useDegraded,
      });

      if (res.qualityGate) {
        setQualityGateResult(res.qualityGate);
      }

      if (res.blocked || !res.job) {
        setAllowDegradedDraftOptIn(false);
        onToast(
          res.qualityGate
            ? `前置质量门控阻断（评级 ${res.qualityGate.grade}，得分 ${res.qualityGate.score}/100）：本次 LLM 消耗 0 Token`
            : res.error || '前置质量门阻断本次研判（LLM 调用 0 次）'
        );
        return;
      }

      setActiveJobStartedAt(Date.now());
      setActiveJobId(res.job.id);
      onJobStarted?.(res.job);
      onToast(
        useDegraded
          ? '已以【降级草稿模式】启动后台研判（degradedDraft=true，不计入正式成绩统计）'
          : debateMode
          ? roleProvidersPayload
            ? '已启动【异构多模型投委会对抗模式】：按角色分配独立引擎并发交锋，切页不中断。'
            : '已启动【投委会多空对抗模式】：并发运行多头研究员 vs 空头质疑员，再由风控终审官定稿！切页不中断。'
          : enableWebResearch
          ? '已携带实时联网资料包启动后台 AI 标的深度研判！切页不中断，完成后自动填入下方全部字段。'
          : '标的研判 AI 解析已转入后台运行！切页不中断，完成后自动填表。'
      );
    } catch (err: any) {
      if (err?.qualityGate) {
        setQualityGateResult(err.qualityGate);
      }
      const alert = detectPhase2LlmErrorAlert({
        code: err?.code,
        message: err?.message,
        outputTruncated: err?.outputTruncated,
        finishReason: err?.finishReason,
        provider: err?.provider || selectedProvider,
        model: err?.model,
      });
      if (alert) {
        setPhase2ErrorAlert(alert);
      }
      onToast(`启动标的研判分析失败：${err.message}`);
    }
  };

  const handleApplyJudgmentReconcile = async (items: ReconcileItem[]) => {
    const activePacket = researchPacket || (currentForm?.researchPacket as StockResearchPacket | null) || null;
    if (!currentForm || !activePacket) return;
    setApplyingReconcile(true);
    try {
      const res = await api.applyReconcileFixes({ kind: 'judgment', form: currentForm, items, researchPacket: activePacket });
      emitDraftWithEvidence(res.form, {
        researchPacket: activePacket,
        sourceJobId: sourceJobId || currentForm.sourceJobId || null,
        evidenceVersion:
          (res.reconcile as any)?.evidenceVersion || latestEvidenceVersion || currentForm.evidenceVersion || null,
        analysisBrief: lastResultInfo?.analysisBrief ?? currentForm.analysisBrief ?? null,
        depthTier,
        precheckTicket: null,
      });
      setLastResultInfo((prev) => (prev ? { ...prev, reconcile: res.reconcile } : prev));
      onToast(`已一键修正 ${res.applied} 处标的研判数字为实盘权威口径！`);
    } catch (err: any) {
      onToast(`修正失败：${err.message}`);
    } finally {
      setApplyingReconcile(false);
    }
  };

  const buildComposedSourceText = () => {
    const attachedFacts = buildAttachedEvidenceFactsText(attachedEvidence, attachedAlert);
    const base = sourceText.trim();
    if (!attachedFacts) return sourceText;
    const alreadyHasEv = !attachedEvidenceId || base.includes(attachedEvidenceId);
    const alreadyHasAlert = !attachedAlert?.alertId || base.includes(attachedAlert.alertId);
    if (alreadyHasEv && alreadyHasAlert && base) return sourceText;
    return base ? `${attachedFacts}\n\n${base}` : attachedFacts;
  };

  const handleCopyPrompt = async () => {
    const activePacket = enableWebResearch ? researchPacket : null;
    const composedSourceText = buildComposedSourceText();
    if (!effectiveQuery && composedSourceText.trim().length < 15) {
      onToast('请先输入标的名称/代码或研判材料。');
      return;
    }
    try {
      const codeMatch = effectiveQuery.match(/\b(\d{6})\b/);
      const composedHint = (() => {
        const h = hint.trim();
        const refs: string[] = [];
        if (attachedEvidenceId && !h.includes(attachedEvidenceId)) refs.push(`evidenceSnapshotId=${attachedEvidenceId}`);
        if (attachedAlert?.alertId && !h.includes(attachedAlert.alertId)) refs.push(`alertId=${attachedAlert.alertId}`);
        if (!refs.length) return h;
        return h ? `${h} [${refs.join(', ')}]` : `[${refs.join(', ')}]`;
      })();
      const res = await api.buildJudgmentPrompt(
        composedSourceText,
        {
          targetHint: effectiveQuery,
          stockCode: activePacket?.target?.code || (codeMatch ? codeMatch[1] : ''),
          sourceName: sourceName || '联网资料+用户输入',
          analysisDimension,
          depthTier,
          hint: composedHint,
        },
        activePacket,
        enableWebResearch
      );
      const boundPacket = res.researchPacket;
      if (enableWebResearch) setResearchPacket(boundPacket);
      if (res.researchPacket) {
        onEvidenceContextChangeRef.current?.(
          buildJudgmentDraftEvidenceBundle({
            researchPacket: res.researchPacket,
            sourceJobId: sourceJobIdRef.current,
            evidenceSnapshotId: attachedEvidenceIdRef.current,
            evidenceVersion: (res.researchPacket as any)?.evidenceVersion || latestEvidenceVersionRef.current || null,
            analysisBrief: lastResultInfo?.analysisBrief || null,
            depthTier,
          })
        );
      }
      setCopiedPromptContext(
        res.promptContextId
          ? {
              promptContextId: res.promptContextId,
              packetFingerprint: res.promptEvidenceVersion ?? await computePacketFingerprint(boundPacket),
            }
          : null
      );
      await navigator.clipboard.writeText(res.combinedPrompt);
      onToast('已复制含「实时联网 A/B 级资料 + 三库全量卡号索引」的完整 Prompt，可直接贴入网页版大模型！');
    } catch (err: any) {
      onToast(`复制 Prompt 失败：${err.message}`);
    }
  };

  const handleParseManualJson = async () => {
    try {
      const activePacket = enableWebResearch ? researchPacket : null;
      let activePromptContextId = copiedPromptContext?.promptContextId || null;
      if (copiedPromptContext) {
        const currentFingerprint = await computePacketFingerprint(activePacket);
        if (copiedPromptContext.packetFingerprint !== currentFingerprint) {
          activePromptContextId = null;
          setCopiedPromptContext(null);
        }
      }
      const composedSourceText = buildComposedSourceText();
      const codeMatch = effectiveQuery.match(/\b(\d{6})\b/);
      const res = await api.parseManualJudgmentJson(
        manualJson,
        {
          targetHint: effectiveQuery,
          stockCode: activePacket?.target?.code || (codeMatch ? codeMatch[1] : ''),
          sourceName: sourceName || '网页版导入',
          analysisDimension,
          depthTier,
        },
        activePacket,
        composedSourceText,
        activePromptContextId
      );
      setLastResultInfo({
        summary: res.summary,
        warnings: res.warnings,
        auditTrail: null,
        reconcile: (res as any)?.reconcile || (res.structureAudit as any)?.reconcile || null,
        analysisBrief: res.analysisBrief || null,
        structureAudit: res.structureAudit || null,
      });
      setAuditedFormSig(extractJudgmentFormFingerprint(res.form || {}));
      emitDraftWithEvidence(res.form, {
        researchPacket: activePacket,
        sourceJobId: activePacket ? sourceJobId || null : null,
        evidenceVersion: (res as any)?.evidenceVersion || (res.structureAudit as any)?.evidenceVersion || (activePacket ? latestEvidenceVersion : null),
        analysisBrief: res.analysisBrief || null,
        depthTier,
        precheckTicket: (res as any)?.precheckTicket || (res.structureAudit as any)?.ticket || null,
      });
      setShowJsonImport(false);
      setManualJson('');
      onToast(`已通过卡片编号校验并填入「${res.form.target}」标的研判表单！`);
    } catch (err: any) {
      onToast(`JSON 解析失败：${err.message}`);
    }
  };

  const handleLoadCompletedJob = async (jobId: string) => {
    try {
      const res = await api.getJob(jobId);
      const jobResult: any = res.job.result || null;
      const gate = normalizePacketQualityGate(
        jobResult?.qualityGate ?? jobResult?.debateTranscript?.qualityGate
      );
      if (gate) setQualityGateResult(gate);
      if (jobResult?.form) {
        const effectivePacket = jobResult.researchPacket || researchPacketRef.current || null;
        if (jobResult.researchPacket) {
          setResearchPacket(jobResult.researchPacket);
          setCopiedPromptContext(null);
        }
        const resolvedEvVer =
          jobResult.evidenceVersion ||
          jobResult.structureAudit?.evidenceVersion ||
          jobResult.reconcile?.evidenceVersion ||
          jobResult.precheckTicket?.evidenceVersion ||
          null;
        const resolvedTicket =
          jobResult.precheckTicket || jobResult.structureAudit?.ticket || null;
        setLastResultInfo({
          summary: jobResult.summary || '',
          warnings: jobResult.warnings || [],
          auditTrail: jobResult.auditTrail || null,
          reconcile: jobResult.reconcile || null,
          debateTranscript: jobResult.debateTranscript || null,
          analysisBrief: jobResult.analysisBrief || null,
          qualityGate: gate,
          degradedDraft: Boolean(jobResult.degradedDraft || gate?.degradedDraft || jobResult.form?.degradedDraft),
          roleRouting:
            jobResult.roleRouting ||
            jobResult.debateTranscript?.roleRouting ||
            jobResult.auditTrail?.roleRouting ||
            null,
          structureAudit: jobResult.structureAudit || null,
        });
        setAuditedFormSig(extractJudgmentFormFingerprint(jobResult.form || {}));
        emitDraftWithEvidence(jobResult.form, {
          researchPacket: effectivePacket,
          sourceJobId: jobId,
          evidencePacketId: jobResult.evidencePacketId || jobResult.evidenceRef?.evidencePacketId || null,
          evidenceVersion: resolvedEvVer,
          analysisBrief: jobResult.analysisBrief || null,
          depthTier: (jobResult.depthTier as ResearchDepthTier) || depthTier,
          precheckTicket: resolvedTicket,
          marketContext: jobResult.marketContext || null,
        });
        onToast('已从本地后台缓存载入上次 AI 标的研判草稿！');
      }
    } catch (err: any) {
      onToast(`载入失败：${err.message}`);
    }
  };

  const currentFormSig = useMemo(() => extractJudgmentFormFingerprint(currentForm), [currentForm]);
  const structureAuditStale = Boolean(lastResultInfo?.structureAudit && auditedFormSig && currentFormSig && auditedFormSig !== currentFormSig);

  const handleRevalidateStructure = async () => {
    if (!currentForm) {
      onToast('当前尚无草稿表单可检验');
      return;
    }
    setValidatingStructure(true);
    try {
      const effectivePacket =
        researchPacket || (currentForm.researchPacket as StockResearchPacket | null) || null;
      const effectiveJobId = sourceJobId || currentForm.sourceJobId || null;
      const effectiveEvSnapId = attachedEvidenceId || currentForm.evidenceSnapshotId || null;
      const effectiveEvVer = latestEvidenceVersion || currentForm.evidenceVersion || null;
      const effectiveRef = buildJudgmentEvidenceRef({
        researchPacket: effectivePacket,
        sourceJobId: effectiveJobId,
        evidenceSnapshotId: effectiveEvSnapId,
        evidenceVersion: effectiveEvVer,
        existingRef: currentForm.evidenceRef || null,
      });
      const effectiveBrief = lastResultInfo?.analysisBrief ?? currentForm.analysisBrief ?? null;

      const res = await revalidateJudgmentFourDim({
        form: currentForm,
        depthTier,
        analysisBrief: effectiveBrief,
        researchPacket: effectivePacket,
        evidenceVersion: effectiveEvVer,
        evidenceRef: effectiveRef,
        sourceJobId: effectiveJobId,
        evidenceSnapshotId: effectiveEvSnapId,
        marketContext: currentForm.marketContext || null,
      });
      const nextEvVer =
        res.precheckTicket?.evidenceVersion ||
        res.fourDimPrecheck?.evidenceVersion ||
        res.structureAudit?.evidenceVersion ||
        effectiveEvVer;
      const nextTicket = res.precheckTicket || res.fourDimPrecheck?.ticket || null;
      if (nextEvVer) setLatestEvidenceVersion(nextEvVer);
      setLatestPrecheckTicket(nextTicket);
      onEvidenceContextChangeRef.current?.(
        buildJudgmentDraftEvidenceBundle({
          researchPacket: effectivePacket,
          sourceJobId: effectiveJobId,
          evidenceSnapshotId: effectiveEvSnapId,
          evidenceVersion: nextEvVer,
          existingRef: effectiveRef,
          analysisBrief: effectiveBrief,
          depthTier,
          precheckTicket: nextTicket,
          marketContext: currentForm.marketContext || null,
        })
      );
      setLastResultInfo((prev) =>
        prev
          ? { ...prev, structureAudit: res.structureAudit }
          : {
              summary: '',
              warnings: [],
              auditTrail: null,
              analysisBrief: effectiveBrief,
              structureAudit: res.structureAudit,
            }
      );
      setAuditedFormSig(currentFormSig);
      onToast(
        res.structureAudit.ok
          ? `结构预检通过 (${res.structureAudit.passCount}/${res.structureAudit.totalCount})`
          : `结构预检检出 ${res.structureAudit.blockingCount} 项阻断 / ${res.structureAudit.warningCount} 项提示`
      );
    } catch (err: any) {
      onToast(`结构预检失败：${err.message || err}`);
    } finally {
      setValidatingStructure(false);
    }
  };

  const handleExportTearSheet = async () => {
    if (!currentForm) {
      onToast('请先生成或填写标的研判草稿');
      return;
    }
    setExportingTearSheet(true);
    try {
      const res = await api.exportJudgmentTearSheet({
        form: currentForm,
        depthTier,
        analysisBrief: lastResultInfo?.analysisBrief || null,
        researchPacket,
      });
      setLastResultInfo((prev) => (prev ? { ...prev, structureAudit: res.structureAudit } : prev));
      setAuditedFormSig(currentFormSig);
      const blob = new Blob([res.html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      if (!win) {
        const a = document.createElement('a');
        a.href = url;
        a.download = res.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      onToast(`已生成投资速览 (${res.filename})，可点击页面右上角「打印 / 另存为 PDF」`);
    } catch (err: any) {
      onToast(`导出投资速览失败：${err.message || err}`);
    } finally {
      setExportingTearSheet(false);
    }
  };

  const handleExportValuationXlsx = async () => {
    setExportingXlsx(true);
    try {
      const annual = (researchPacket as any)?.companyAnnualUnified?.annual5Y || [];
      const targetName = researchPacket?.target?.name || currentForm?.target || effectiveQuery || '目标公司';
      const symbol = researchPacket?.target?.secuCode || researchPacket?.target?.code || effectiveQuery || '000000.SH';
      const out = await api.downloadValuationModelXlsx({
        query: symbol,
        companyName: targetName,
        symbol,
        currency: researchPacket?.target?.currency || 'CNY',
        dataCutoff: currentForm?.dataCutoff || researchPacket?.snapshot?.tradeDate || undefined,
        annual,
        drivers: lastResultInfo?.analysisBrief?.valuationDrivers || {},
      });
      onToast(`已导出 8 Sheet 跨表真公式估值底稿：${out.filename}`);
    } catch (err: any) {
      onToast(`导出估值底稿失败：${err.message || err}`);
    } finally {
      setExportingXlsx(false);
    }
  };

  const pctColor = (v: number | null | undefined) => {
    if (v == null) return 'var(--text-muted)';
    if (v > 0) return '#dc2626';
    if (v < 0) return '#16a34a';
    return 'var(--text-secondary)';
  };

  const snap = researchPacket?.snapshot;
  const latestFin = researchPacket?.financials?.[0];
  const latestHolder = researchPacket?.shareholders?.gdrs?.[0];
  const isUSTarget = researchPacket?.target?.marketKind === 'US';
  const currSign = isUSTarget ? '$' : researchPacket?.target?.marketKind === 'HK' ? 'HK$' : '¥';

  return (
    <div className="panel" style={{ borderColor: 'color-mix(in srgb, var(--amber) 42%, var(--border))', marginBottom: 16 }}>
      <div
        className="panel-header"
        style={{ background: 'linear-gradient(120deg, var(--bg-elev) 0%, var(--amber-soft) 100%)', flexWrap: 'wrap' }}
      >
        <h3 className="panel-title">
          <Bot size={16} color="var(--amber)" />
          AI 跨市场联网一键深度研判（支持 A股 / 美股 / 港股 · 自动搜集财报·公告·新闻·日K与中美联动基准）
        </h3>
        <AiProviderPicker
          value={selectedProvider}
          config={aiConfig}
          onChange={setSelectedProvider}
          onOpenSettings={onOpenAiSettings}
        />
      </div>

      <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
        {/* 核心一行：标的输入 + 联网搜集 + AI 一键分析 */}
        <div className="grid-2" style={{ gap: 10 }}>
          <div className="field-group" style={{ marginBottom: 0 }}>
            <label className="field-label">
              目标标的名称或代码（A股 / 美股 / 港股） <span className="field-req">*</span>
              <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: 11.5 }}>
                （支持中美跨市场联动观察，无需上传文件也可直接联网搜集）
              </span>
            </label>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="input"
                placeholder="如：NVDA / 英伟达 / TSM / 博通 / 强一股份 / 688809 / 300308 / 00700"
                value={stockQuery}
                onChange={(e) => setStockQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && effectiveQuery && !collectingWeb) {
                    e.preventDefault();
                    handleCollectWebResearch();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={collectingWeb || !effectiveQuery}
                onClick={handleCollectWebResearch}
                title="先联网抓回该 A股/美股/港股标的的真实前复权日K、A级财报/公告、实时新闻与中美跨市场基准"
              >
                {collectingWeb ? <Loader2 size={13} className="spin" /> : <Globe size={13} color="var(--teal)" />}
                {collectingWeb ? '搜集中...' : '联网搜集资料'}
              </button>
            </div>
          </div>

          <div className="field-group" style={{ marginBottom: 0 }}>
            <label className="field-label">可选重点分析指令（如中美产业链映射、MA5乖离、证伪催化）</label>
            <input
              className="input"
              placeholder="例：重点分析美股算力CapEx对A股光模块映射传导（卡片159/192）及MA5乖离"
              value={hint}
              onChange={(e) => setHint(e.target.value)}
            />
          </div>
        </div>

        {/* 四维研判主攻方向选择器（严格区分产业 / 技术面 / 题材 / 短线龙头地位，防止逻辑串线） */}
        <div
          style={{
            padding: '9px 12px',
            borderRadius: 9,
            background: 'var(--bg-soft)',
            border: '1px solid var(--border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 7,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>
              研判主攻方向（四维严格分治，防止逻辑串线）
            </span>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {JUDGMENT_DIMENSION_OPTIONS.find((d) => d.id === analysisDimension)?.antiMix}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 7 }}>
            {JUDGMENT_DIMENSION_OPTIONS.map((dim) => {
              const active = analysisDimension === dim.id;
              return (
                <button
                  key={dim.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setAnalysisDimension(dim.id)}
                  style={{
                    textAlign: 'left',
                    padding: '7px 10px',
                    borderRadius: 8,
                    border: active ? `1.5px solid ${dim.color}` : '1px solid var(--border)',
                    background: active ? `color-mix(in srgb, ${dim.color} 12%, var(--bg-elev))` : 'var(--bg-elev)',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                  }}
                >
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: active ? dim.color : 'var(--text)' }}>
                    {active ? '● ' : ''}
                    {dim.label}
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.35 }}>{dim.desc}</span>
                </button>
              );
            })}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, paddingTop: 6, borderTop: '1px dashed var(--border)' }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>输出深度路由：</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flex: 1 }}>
              {RESEARCH_DEPTH_OPTIONS.map((opt) => {
                const active = depthTier === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setDepthTier(opt.id)}
                    title={opt.desc}
                    className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                    style={{ fontSize: 11.5, padding: '3px 10px' }}
                  >
                    {opt.label}
                  </button>
                );
              })}
              <span style={{ fontSize: 11, color: 'var(--text-muted)', alignSelf: 'center' }}>
                {RESEARCH_DEPTH_OPTIONS.find((o) => o.id === depthTier)?.desc}
              </span>
            </div>
          </div>
        </div>

        {/* 同标的历史研判成果实时匹配提示栏 */}
        {matchedPastJudgments.length > 0 && (
          <div
            style={{
              padding: '9px 12px',
              borderRadius: 8,
              background: 'var(--navy-soft)',
              border: '1px solid color-mix(in srgb, var(--navy) 28%, transparent)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--navy)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <History size={14} />
              发现该标的过往研判成果（{matchedPastJudgments.length} 次 · AI 分析时会自动纳入对照，你也可以直接点击查阅）
            </div>
            <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap' }}>
              {matchedPastJudgments.map((mj) => (
                <div
                  key={mj.id}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 8px',
                    borderRadius: 7,
                    background: 'var(--bg-elev)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                >
                  <span className="badge badge-amber mono" style={{ padding: '0 5px' }}>{mj.recordKey}</span>
                  <span className="mono" style={{ color: 'var(--text-muted)' }}>{mj.date}</span>
                  {mj.score !== null && <span className="badge badge-navy num" style={{ padding: '0 5px' }}>{mj.score}分</span>}
                  {onPreviewJudgment && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: '1px 6px', fontSize: 11.5 }}
                      onClick={() => onPreviewJudgment(mj.id)}
                      title="右侧抽屉对照阅读（不打断当前起草）"
                    >
                      <Eye size={11} /> 抽屉对照
                    </button>
                  )}
                  {onJumpToJudgment && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '1px 6px', fontSize: 11.5 }}
                      onClick={() => onJumpToJudgment(mj.id)}
                      title="跳转到「标的研判与回填」查看完整历史记录与回填"
                    >
                      跳转查看 <ArrowRight size={11} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 联网采集资料包摘要与展开核验区 */}
        {researchPacket && (
          <div
            style={{
              borderRadius: 9,
              background: 'var(--bg-soft)',
              border: '1px solid var(--border-strong)',
              padding: '10px 13px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', fontSize: 12 }}>
                <span className="badge badge-teal">
                  <Globe size={11} /> 已联网采集
                </span>
                {researchPacket.target.resolved && (
                  <span className="badge badge-navy mono">
                    {researchPacket.target.name} ({researchPacket.target.secuCode}) {researchPacket.target.boardType}
                  </span>
                )}
                {snap?.ok && (
                  <span className="mono" style={{ fontWeight: 700, color: pctColor(snap.pct) }}>
                    现价 {currSign}{snap.close} ({snap.pct != null ? `${snap.pct > 0 ? '+' : ''}${snap.pct}%` : '-'})
                  </span>
                )}
                {snap?.ok && (
                  <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                    MA5 {currSign}{snap.ma5 ?? '-'} (乖离{' '}
                    <strong style={{ color: Math.abs(snap.ma5BiasPct || 0) > 8 ? 'var(--crimson)' : 'var(--text)' }}>
                      {snap.ma5BiasPct != null ? `${snap.ma5BiasPct > 0 ? '+' : ''}${snap.ma5BiasPct}%` : '-'}
                    </strong>
                    ) · 市值{' '}
                    {isUSTarget
                      ? snap.totalCapUsdB != null
                        ? `$${snap.totalCapUsdB}B`
                        : '-'
                      : `${snap.totalCapYi ?? '-'}亿`}{' '}
                    · PE {snap.peTtm ?? '-'}
                  </span>
                )}
              </div>

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowDossierDetail((v) => !v)}
              >
                {showDossierDetail ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                {showDossierDetail ? '收起联网资料明细' : '展开核验联网资料明细'}
              </button>
            </div>

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 11.5 }}>
              <span className="badge badge-emerald">
                {isUSTarget ? `A级GAAP季报 ${researchPacket.counts.financialPeriods} 期` : `A级财报 ${researchPacket.counts.financialPeriods} 期`}
              </span>
              {!isUSTarget && (
                <>
                  <span className="badge badge-emerald">A级官方公告 {researchPacket.counts.announcements} 条</span>
                  <span className="badge badge-navy">B级券商研报 {researchPacket.counts.brokerReports} 篇</span>
                </>
              )}
              <span className="badge badge-amber">实时财经新闻 {researchPacket.counts.news} 条</span>
              {(researchPacket.crossMarketBenchmarks?.length || 0) > 0 && (
                <span className="badge badge-teal">
                  跨市场基准 {researchPacket.crossMarketBenchmarks?.length} 指数已锚定
                </span>
              )}
              {latestFin && (
                <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                  最新 {latestFin.period}：营收{' '}
                  {isUSTarget ? `$${latestFin.revenueUsdB ?? '-'}B` : `${latestFin.revenueYi ?? '-'}亿`} (
                  {latestFin.revenueYoyPct != null ? `${latestFin.revenueYoyPct > 0 ? '+' : ''}${latestFin.revenueYoyPct}%` : '-'}) · 净利{' '}
                  {isUSTarget ? `$${latestFin.parentNetProfitUsdB ?? '-'}B` : `${latestFin.parentNetProfitYi ?? '-'}亿`} (
                  {latestFin.parentNetProfitYoyPct != null ? `${latestFin.parentNetProfitYoyPct > 0 ? '+' : ''}${latestFin.parentNetProfitYoyPct}%` : '-'}) · 毛利率{' '}
                  {latestFin.grossMarginPct ?? '-'}%
                </span>
              )}
              {latestHolder && (
                <span className="mono" style={{ color: 'var(--text-muted)' }}>
                  · 股东 {latestHolder.holderCount?.toLocaleString()}户 ({latestHolder.holderChangePct != null ? `${latestHolder.holderChangePct > 0 ? '+' : ''}${latestHolder.holderChangePct}%` : '-'}, {latestHolder.concentration})
                </span>
              )}
            </div>

            {showDossierDetail && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 6, borderTop: '1px solid var(--border)', fontSize: 12 }}>
                {(researchPacket.crossMarketBenchmarks?.length || 0) > 0 && (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span style={{ fontWeight: 700, color: 'var(--teal)' }}>跨市场实时基准：</span>
                    {researchPacket.crossMarketBenchmarks!.map((bm) => (
                      <span
                        key={bm.secid}
                        className="mono"
                        style={{
                          padding: '1px 6px',
                          borderRadius: 4,
                          background: 'var(--bg-elev)',
                          border: '1px solid var(--border)',
                          fontSize: 11,
                        }}
                      >
                        {bm.name}{' '}
                        <strong style={{ color: pctColor(bm.pct) }}>
                          {bm.pct != null ? `${bm.pct > 0 ? '+' : ''}${bm.pct}%` : '-'}
                        </strong>
                      </span>
                    ))}
                  </div>
                )}

                <div className="grid-2" style={{ gap: 10 }}>
                  <div>
                    <div style={{ fontWeight: 700, color: 'var(--emerald)', marginBottom: 4 }}>
                      {isUSTarget ? 'A级 · 美股 GAAP 历期财报趋势' : 'A级 · 最新交易所公告（前 5 条，可点击溯源）'}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {isUSTarget ? (
                        researchPacket.financials.slice(0, 5).map((f, i) => (
                          <div key={i} className="mono" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11.5 }}>
                            <strong>{f.period}</strong>
                            <span>营收 ${f.revenueUsdB ?? '-'}B ({f.revenueYoyPct != null ? `${f.revenueYoyPct > 0 ? '+' : ''}${f.revenueYoyPct}%` : '-'})</span>
                            <span>净利 ${f.parentNetProfitUsdB ?? '-'}B ({f.parentNetProfitYoyPct != null ? `${f.parentNetProfitYoyPct > 0 ? '+' : ''}${f.parentNetProfitYoyPct}%` : '-'})</span>
                            <span>毛利 {f.grossMarginPct ?? '-'}%</span>
                          </div>
                        ))
                      ) : (
                        researchPacket.announcements.slice(0, 5).map((a, i) => (
                          <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'baseline' }}>
                            <span className="mono" style={{ color: 'var(--text-muted)', flexShrink: 0 }}>{a.date}</span>
                            {a.url ? (
                              <a href={a.url} target="_blank" rel="noreferrer" style={{ color: 'var(--text)', textDecoration: 'none' }}>
                                [{a.category}] {a.title} <ExternalLink size={10} style={{ verticalAlign: -1 }} />
                              </a>
                            ) : (
                              <span>[{a.category}] {a.title}</span>
                            )}
                          </div>
                        ))
                      )}
                      {!isUSTarget && researchPacket.announcements.length === 0 && (
                        <span style={{ color: 'var(--text-muted)' }}>暂无公告</span>
                      )}
                    </div>
                  </div>

                  <div>
                    <div style={{ fontWeight: 700, color: 'var(--navy)', marginBottom: 4 }}>
                      {isUSTarget ? 'B/C级 · 最新中文财经新闻与产业链动态' : 'B级 · 券商研报盈利预测 & 实时财经新闻'}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {researchPacket.brokerReports.slice(0, 3).map((r, i) => (
                        <div key={`r-${i}`} style={{ display: 'flex', gap: 6, alignItems: 'baseline' }}>
                          <span className="badge badge-navy" style={{ fontSize: 10, padding: '0 4px' }}>{r.org}</span>
                          <a href={r.url} target="_blank" rel="noreferrer" style={{ color: 'var(--text)', textDecoration: 'none' }}>
                            {r.title}
                            {r.epsThisYear != null ? ` (当年EPS ${r.epsThisYear}/次年 ${r.epsNextYear ?? '-'})` : ''}
                          </a>
                        </div>
                      ))}
                      {researchPacket.news.slice(0, isUSTarget ? 6 : 3).map((n, i) => (
                        <div key={`n-${i}`} style={{ display: 'flex', gap: 6, alignItems: 'baseline', color: 'var(--text-secondary)' }}>
                          <span className="mono" style={{ color: 'var(--text-muted)', flexShrink: 0 }}>{n.date.slice(5, 10)}</span>
                          <a href={n.url} target="_blank" rel="noreferrer" style={{ color: 'var(--text-secondary)', textDecoration: 'none' }}>
                            [{n.media}] {n.title}
                          </a>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 不可变看图证据卡（零 base64 落盘，缩略图按 imageSha256 走只读 Blob 接口） */}
        {(attachedEvidence || attachedEvidenceId || loadingEvidence) && (() => {
          const ev = attachedEvidence;
          const imgUrl = ev?.blobUrl || evidenceBlobUrl(ev?.imageSha256);
          const q = (ev?.quoteSnapshot || null) as EvidenceQuoteSnapshot | null;
          const lv = (ev?.priceLevels || null) as EvidencePriceLevels | null;
          const r1 = Array.isArray(lv?.resistances) && lv.resistances[0] ? lv.resistances[0] : null;
          const s1 = Array.isArray(lv?.supports) && lv.supports[0] ? lv.supports[0] : null;
          return (
            <div
              role="region"
              aria-label="不可变看图证据卡"
              style={{
                borderRadius: 9,
                background: 'var(--bg-soft)',
                border: '1px solid color-mix(in srgb, var(--teal) 38%, var(--border))',
                padding: '10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
                  <span className="badge badge-teal" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Camera size={11} /> 不可变看图证据卡
                  </span>
                  <span className="badge badge-navy mono" style={{ fontSize: 11 }}>
                    {ev?.evidenceSnapshotId || attachedEvidenceId}
                  </span>
                  {ev && (
                    <span className="mono" style={{ fontWeight: 700, color: 'var(--text)' }}>
                      {ev.name} ({ev.symbol || ev.code}) · {ev.timeframe}
                    </span>
                  )}
                  <span className="badge badge-muted" style={{ fontSize: 10.5 }}>
                    只读引用 · 零 base64 · 未触发额外 Token
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() => {
                    const chartFacts = buildAttachedEvidenceFactsText(attachedEvidence, null);
                    if (chartFacts) {
                      setSourceText(prev => prev.startsWith(chartFacts) ? prev.slice(chartFacts.length).trimStart() : prev);
                      setSourceName(prev => prev === `看图不可变证据 ${attachedEvidenceId}${attachedAlert ? ' + 盘中预警' : ''}`
                        ? (attachedAlert ? `盘中预警 ${attachedAlert.alertId}` : '') : prev);
                    }
                    attachedEvidenceIdRef.current = null;
                    setAttachedEvidenceId(null);
                    setLoadingEvidence(false);
                    setAttachedEvidence(null);
                    setEvidenceError(null);
                    setShowFullEvidenceQa(false);
                  }}
                >
                  <X size={12} /> 清除
                </button>
              </div>

              {loadingEvidence && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Loader2 size={13} className="spin" /> 正在读取不可变证据快照 {attachedEvidenceId}...
                </div>
              )}

              {evidenceError && (
                <div role="alert" style={{ fontSize: 12, color: 'var(--crimson)' }}>
                  {evidenceError}
                </div>
              )}

              {ev && (
                <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                  {imgUrl && (
                    <a
                      href={imgUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="点击新标签查看原分辨率不可变证据图"
                      style={{
                        flexShrink: 0,
                        display: 'block',
                        borderRadius: 6,
                        overflow: 'hidden',
                        border: '1px solid var(--border)',
                        background: 'var(--bg-elev)',
                      }}
                    >
                      <img
                        src={imgUrl}
                        alt={`不可变看图证据 ${ev.evidenceSnapshotId}`}
                        style={{ width: 176, height: 106, objectFit: 'cover', display: 'block' }}
                      />
                    </a>
                  )}
                  <div style={{ flex: 1, minWidth: 220, display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11.5 }}>
                    <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 10px', color: 'var(--text-secondary)' }}>
                      <span>截取 capturedAt: <b>{ev.capturedAt}</b></span>
                      <span>行情 marketAsOf: <b>{ev.marketAsOf || '—'}</b></span>
                      <span>复权 adjustMode: <b>{ev.adjustMode || '—'}</b></span>
                      <span>来源 dataSource: <b>{ev.dataSource || '—'}</b></span>
                    </div>

                    {q && (q.price != null || q.pct != null || q.trendRegime) && (
                      <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 10px', color: 'var(--text-secondary)' }}>
                        <span>
                          快照价: <b style={{ color: 'var(--text)' }}>{q.price ?? '—'}</b>
                          {typeof q.pct === 'number' && Number.isFinite(q.pct) && (
                            <b style={{ marginLeft: 4, color: pctColor(q.pct) }}>
                              ({q.pct >= 0 ? '+' : ''}{q.pct.toFixed(2)}%)
                            </b>
                          )}
                        </span>
                        {q.trendRegime && <span>趋势: <b>{q.trendRegime}</b></span>}
                        {(q.ma5 != null || q.ma20 != null) && <span>MA5/20: <b>{q.ma5 ?? '-'}/{q.ma20 ?? '-'}</b></span>}
                      </div>
                    )}

                    {(r1 || s1 || lv?.poc != null || lv?.turtleStop2N != null) && (
                      <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 10px', color: 'var(--text-secondary)' }}>
                        {r1 && <span>压力 R1: <b style={{ color: 'var(--crimson)' }}>{r1.price}</b></span>}
                        {s1 && <span>支撑 S1: <b style={{ color: 'var(--emerald)' }}>{s1.price}</b></span>}
                        {lv?.poc != null && <span>POC: <b style={{ color: 'var(--navy)' }}>{lv.poc}</b></span>}
                        {lv?.turtleStop2N != null && <span>2N止损: <b style={{ color: 'var(--amber)' }}>{lv.turtleStop2N}</b></span>}
                      </div>
                    )}

                    {(ev.selectedQuestion || ev.selectedAnswer) && (
                      <div
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          background: 'var(--bg-elev)',
                          border: '1px solid var(--border)',
                          fontSize: 11.5,
                          lineHeight: 1.5,
                        }}
                      >
                        {ev.selectedQuestion && (
                          <div style={{ color: 'var(--navy)', fontWeight: 600, marginBottom: 3 }}>
                            选定看图提问：{ev.selectedQuestion}
                          </div>
                        )}
                        {ev.selectedAnswer && (
                          <>
                            <div style={{ color: 'var(--text)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                              {showFullEvidenceQa || ev.selectedAnswer.length <= 240
                                ? ev.selectedAnswer
                                : `${ev.selectedAnswer.slice(0, 240)}…`}
                            </div>
                            {ev.selectedAnswer.length > 240 && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                style={{ padding: '1px 5px', fontSize: 11, marginTop: 3 }}
                                onClick={() => setShowFullEvidenceQa((v) => !v)}
                              >
                                {showFullEvidenceQa ? '收起解读' : '展开全部解读'}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* 带入的盘中预警事实卡（只读事实卡，绝不自动写入三库） */}
        {attachedAlert && (() => {
          const condTxt = formatAlertConditionSummary(attachedAlert);
          return (
            <div
              role="region"
              aria-label="带入的盘中预警事实卡"
              style={{
                borderRadius: 9,
                background: 'color-mix(in srgb, var(--amber) 7%, var(--bg-soft))',
                border: '1px solid color-mix(in srgb, var(--amber) 42%, var(--border))',
                padding: '9px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
                fontSize: 12,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span className="badge badge-amber" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Bell size={11} /> 带入的盘中预警事实卡
                  </span>
                  <span className="badge badge-navy" style={{ fontSize: 10.5 }}>
                    {formatAlertSourceLabel(attachedAlert.source)}
                  </span>
                  <strong>{attachedAlert.name} ({attachedAlert.code || attachedAlert.secid})</strong>
                  <span style={{ fontWeight: 600, color: 'var(--text)' }}>{attachedAlert.signalLabel}</span>
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    ID: {attachedAlert.alertId}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() => setAttachedAlert(null)}
                >
                  <X size={12} /> 清除
                </button>
              </div>

              <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 12px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {condTxt && <span>规则条件：<b style={{ color: 'var(--text)' }}>{condTxt}</b></span>}
                <span>
                  触发价：<b style={{ color: 'var(--text)' }}>{attachedAlert.triggerPrice ?? '—'}</b>
                  {attachedAlert.triggerPct != null && Number.isFinite(attachedAlert.triggerPct) && (
                    <b style={{ marginLeft: 4, color: pctColor(attachedAlert.triggerPct) }}>
                      ({attachedAlert.triggerPct >= 0 ? '+' : ''}{attachedAlert.triggerPct.toFixed(2)}%)
                    </b>
                  )}
                </span>
              </div>

              <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 10px', fontSize: 10.5, color: 'var(--text-muted)' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <Clock size={10} /> barTime: {attachedAlert.barTime || '—'}
                </span>
                <span>triggeredAt: {attachedAlert.triggeredAt || '—'}</span>
                <span>recordedAt: {attachedAlert.recordedAt || attachedAlert.attachedAt || '—'}</span>
                <span>visibleAt: {attachedAlert.visibleAt || '—'}</span>
              </div>

              {attachedAlert.userJudgmentNote && (
                <div style={{ fontSize: 11.5, color: 'var(--text)' }}>
                  <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>附注：</span>
                  {attachedAlert.userJudgmentNote}
                </div>
              )}
            </div>
          );
        })()}

        {/* 可选补充材料（支持叠加 PDF/DOCX 研报、产业链截图或调研纪要，也可以留空纯走联网分析） */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5, flexWrap: 'wrap', gap: 6 }}>
            <label className="field-label" style={{ margin: 0 }}>
              可选补充材料（留空则纯用联网实时资料；也可叠加上传 PDF/DOCX 研报、产业链图片或 Ctrl+V 贴图）
            </label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.docx,.md,.markdown,.txt,.html,.htm,.csv,.json,.png,.jpg,.jpeg,.webp"
                style={{ display: 'none' }}
                onChange={(e) => handleFileSelected(e.target.files?.[0], { appendIfImage: Boolean(sourceText.trim()) })}
              />
              <button type="button" className="btn btn-sm" disabled={extracting || pdfVisionBusy} onClick={() => fileInputRef.current?.click()}>
                {extracting ? <Loader2 size={13} className="spin" /> : <Upload size={13} />}{' '}
                {extracting ? '提取/识图中...' : '叠加上传研报 / 产业链图'}
              </button>
              {sourceText && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    pdfVisionAbortRef.current?.abort();
                    setSourceText('');
                    setExtractedMeta(null);
                    setSourceName('');
                    setPdfVisionDonePages([]);
                  }}
                >
                  <Trash2 size={13} /> 清空
                </button>
              )}
            </div>
          </div>

          {extractedMeta && (
            <div
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                background: 'var(--emerald-soft)',
                fontSize: 12,
                marginBottom: 6,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 6,
              }}
            >
              <span>
                <CheckCircle2 size={13} style={{ verticalAlign: -2, marginRight: 5, color: 'var(--emerald)' }} />
                已附加 <strong>{extractedMeta.fileName}</strong>
                {extractedMeta.sourceKind === 'image'
                  ? `（视觉识图 · ${extractedMeta.visionInfo?.imageType || '图像'}）`
                  : extractedMeta.pageCount
                  ? `（${extractedMeta.pageCount} 页）`
                  : ''}{' '}
                · <strong className="num">{extractedMeta.extractedChars.toLocaleString()}</strong> 字
                {pdfVisionDonePages.length > 0 && (
                  <span className="badge badge-teal" style={{ marginLeft: 6, fontSize: 10.5 }}>
                    <Eye size={10} /> 已识图 P{pdfVisionDonePages.join('/P')}
                  </span>
                )}
              </span>
              {extractedMeta.pdfToken && (extractedMeta.visualScan?.recommendedPages?.length || 0) > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  {!pdfVisionBusy ? (
                    <button
                      type="button"
                      className="btn btn-teal btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11.5 }}
                      disabled={!extractedMeta.visionCapability?.available}
                      title={
                        extractedMeta.visionCapability?.available
                          ? `自动识图推荐页：P${extractedMeta.visualScan!.recommendedPages.join('、P')}`
                          : extractedMeta.visionCapability?.reason || '需先配置视觉模型'
                      }
                      onClick={handleRunJudgmentPdfVision}
                    >
                      <ImagePlus size={12} /> 视觉补抽 {extractedMeta.visualScan!.recommendedPages.length} 页产业链/图表
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11.5 }}
                      onClick={() => pdfVisionAbortRef.current?.abort()}
                    >
                      <Square size={10} /> 停止（{pdfVisionProgress || '识图中...'}）
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <textarea
            className="textarea"
            style={{ minHeight: 74 }}
            placeholder="（可选）粘贴额外调研纪要、券商观点，或直接 Ctrl+V 粘贴产业链截图自动识图；留空时系统将直接基于上方标的的实时联网财报/公告/研报/新闻/K线 + 现行三库完成深度研判..."
            value={sourceText}
            onPaste={handleMaterialPaste}
            onChange={(e) => setSourceText(e.target.value)}
          />
        </div>

        {/* 主动作条 */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-amber"
              disabled={running || collectingWeb || (!effectiveQuery && sourceText.trim().length < 15)}
              onClick={() => void handleRunAi(false)}
            >
              {running || collectingWeb ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
              {collectingWeb
                ? '正在联网搜集财报/公告/研报...'
                : running
                ? `后台深度研判中 (${elapsedSec}s，切页不中断)...`
                : enableWebResearch
                ? 'AI 联网一键深度分析并自动填表'
                : 'AI 解析本地材料并自动填表'}
            </button>

            <button type="button" className="btn btn-sm" onClick={handleCopyPrompt} disabled={!effectiveQuery && sourceText.trim().length < 15}>
              <ClipboardCopy size={13} /> 复制联网完整 Prompt
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setShowJsonImport((v) => !v)}>
              <FileJson size={13} /> 导入 JSON
            </button>
            {!running && recentJudgmentJob && recentJudgmentJob.status === 'completed' && recentJudgmentJob.hasResult && (
              <button type="button" className="btn btn-sm" onClick={() => handleLoadCompletedJob(recentJudgmentJob.id)}>
                <CheckCircle2 size={13} color="var(--emerald)" /> 载入上次后台草稿 ({recentJudgmentJob.meta?.targetHint || ''})
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 5, color: 'var(--text-secondary)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={enableWebResearch}
                onChange={(e) => setEnableWebResearch(e.target.checked)}
              />
              联网搜集财报/公告/研报/新闻
            </label>
            <label
              style={{
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                color: debateMode ? 'var(--crimson)' : 'var(--text-secondary)',
                fontWeight: debateMode ? 700 : 500,
                cursor: 'pointer',
              }}
              title="多头研究员 vs 空头质疑员独立交锋，再由风控终审官无谄媚定稿（参考 TradingAgents）"
            >
              <input
                type="checkbox"
                checked={debateMode}
                onChange={(e) => setDebateMode(e.target.checked)}
              />
              投委会多空对抗辩论（Bull vs Bear 终审）
            </label>
          </div>
        </div>

        {/* Phase 2: 折叠高级区 —— 投委会角色模型覆写（roleProviders: 多头 / 空头 / 风控终审官） */}
        <div
          style={{
            borderRadius: 8,
            border: `1px solid ${activeRoleOverrideCount > 0 ? 'color-mix(in srgb, var(--navy) 35%, var(--border))' : 'var(--border)'}`,
            background: 'var(--bg-soft)',
            overflow: 'hidden',
          }}
        >
          <button
            type="button"
            onClick={() => setShowRoleProviders((v) => !v)}
            style={{
              width: '100%',
              padding: '7px 11px',
              border: 'none',
              background: 'transparent',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              cursor: 'pointer',
              color: 'var(--text)',
              fontSize: 12,
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
              <Cpu size={13} color="var(--navy)" />
              高级：投委会角色模型覆写（异构多模型对抗）
              <span
                className={`badge ${activeRoleOverrideCount > 0 ? 'badge-navy' : 'badge-muted'}`}
                style={{ fontSize: 10, fontWeight: 600 }}
              >
                {activeRoleOverrideCount > 0 ? `已自定义 ${activeRoleOverrideCount} 角色` : '默认沿用主模型'}
              </span>
              {!debateMode && activeRoleOverrideCount > 0 && (
                <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--amber)' }}>
                  （请勾选上方「投委会多空对抗辩论」后生效）
                </span>
              )}
            </span>
            {showRoleProviders ? <ChevronUp size={14} color="var(--text-muted)" /> : <ChevronDown size={14} color="var(--text-muted)" />}
          </button>

          {showRoleProviders && (
            <div style={{ padding: '8px 11px 10px', borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                <span>
                  留空角色自动沿用右上角主模型（<strong>{getAiProviderModelLabel(aiConfig, selectedProvider)}</strong>）；配置不同厂商模型可打破单模型左右互搏，同 (provider, model) 自动复用连接。
                </span>
                <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  {!debateMode && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      onClick={() => setDebateMode(true)}
                    >
                      开启投委会对抗
                    </button>
                  )}
                  {activeRoleOverrideCount > 0 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: '2px 8px', fontSize: 11 }}
                      onClick={() =>
                        setRoleProviderOverrides({
                          bull: { provider: '', model: '' },
                          bear: { provider: '', model: '' },
                          chief: { provider: '', model: '' },
                        })
                      }
                    >
                      全部恢复沿用主模型
                    </button>
                  )}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: 8 }}>
                {COMMITTEE_ROLE_META.map((role) => {
                  const cfg = roleProviderOverrides[role.key];
                  const effectiveProv = cfg.provider || selectedProvider;
                  const defaultModelPlaceholder =
                    effectiveProv === 'codex_cli'
                      ? aiConfig?.codex_cli?.model || '套餐默认'
                      : effectiveProv === 'agy_cli'
                      ? aiConfig?.agy_cli?.model || 'gemini-4-neon-xhigh'
                      : effectiveProv === 'gemini_cli'
                      ? aiConfig?.gemini_cli?.model || '默认模型'
                      : (aiConfig as any)?.[effectiveProv]?.model || '引擎默认模型';
                  return (
                    <div
                      key={role.key}
                      style={{
                        padding: '8px 10px',
                        borderRadius: 7,
                        background: 'var(--bg-elev)',
                        border: '1px solid var(--border)',
                        borderTop: `2.5px solid ${role.accent}`,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 6 }}>
                        <strong style={{ fontSize: 12, color: role.accent }}>{role.label}</strong>
                        <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{role.desc}</span>
                      </div>
                      <select
                        className="select"
                        aria-label={`${role.label} 引擎`}
                        style={{ height: 28, fontSize: 11.5, padding: '0 7px' }}
                        value={cfg.provider}
                        onChange={(e) => {
                          const val = e.target.value as AiProvider | '';
                          setRoleProviderOverrides((prev) => ({
                            ...prev,
                            [role.key]: { ...prev[role.key], provider: val },
                          }));
                        }}
                      >
                        <option value="">沿用主模型（{getAiProviderModelLabel(aiConfig, selectedProvider)}）</option>
                        <optgroup label="本机官方套餐 CLI">
                          {AI_PROVIDER_OPTIONS.filter((x) => x.group === 'cli').map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {isAiProviderReady(aiConfig, opt.id) ? '✓ ' : '○ '}
                              {opt.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="国内大模型 API">
                          {AI_PROVIDER_OPTIONS.filter((x) => x.group === 'cn').map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {isAiProviderReady(aiConfig, opt.id) ? '✓ ' : '○ '}
                              {opt.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="海外与自定义 API">
                          {AI_PROVIDER_OPTIONS.filter((x) => x.group === 'intl').map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {isAiProviderReady(aiConfig, opt.id) ? '✓ ' : '○ '}
                              {opt.label}
                            </option>
                          ))}
                        </optgroup>
                      </select>
                      <input
                        className="input mono"
                        aria-label={`${role.label} 模型名覆写`}
                        style={{ height: 26, fontSize: 11, padding: '0 7px' }}
                        placeholder={`可选模型覆写（留空用 ${defaultModelPlaceholder}）`}
                        value={cfg.model}
                        onChange={(e) => {
                          const val = e.target.value;
                          setRoleProviderOverrides((prev) => ({
                            ...prev,
                            [role.key]: { ...prev[role.key], model: val },
                          }));
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Phase 2: LLM 输出截断 (LLM_OUTPUT_TRUNCATED) / 本机订阅登录失效 (CLI_AUTH_EXPIRED) 醒目警示卡 */}
        {phase2ErrorAlert && (
          <div
            role="alert"
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              border: `1px solid ${
                phase2ErrorAlert.tone === 'crimson'
                  ? 'color-mix(in srgb, var(--crimson) 48%, transparent)'
                  : 'color-mix(in srgb, var(--amber) 50%, transparent)'
              }`,
              background:
                phase2ErrorAlert.tone === 'crimson'
                  ? 'color-mix(in srgb, var(--crimson) 9%, var(--bg-elev))'
                  : 'var(--amber-soft)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              fontSize: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontWeight: 800,
                  color: phase2ErrorAlert.tone === 'crimson' ? 'var(--crimson)' : 'var(--amber)',
                }}
              >
                <ShieldAlert size={15} />
                <span>{phase2ErrorAlert.title}</span>
                <span className={`badge ${phase2ErrorAlert.tone === 'crimson' ? 'badge-crimson' : 'badge-amber'} mono`} style={{ fontSize: 10 }}>
                  {phase2ErrorAlert.code}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ padding: '2px 5px' }}
                onClick={() => setPhase2ErrorAlert(null)}
                title="关闭警示"
              >
                <X size={13} />
              </button>
            </div>
            <div style={{ color: 'var(--text)' }}>{phase2ErrorAlert.detail}</div>
            <ol style={{ margin: 0, paddingLeft: 18, color: 'var(--text-secondary)', fontSize: 11.5, display: 'flex', flexDirection: 'column', gap: 2 }}>
              {phase2ErrorAlert.remediationSteps.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
            {phase2ErrorAlert.code === 'CLI_AUTH_EXPIRED' && (
              <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                <button type="button" className="btn btn-sm btn-primary" onClick={onOpenAiSettings}>
                  打开 AI 设置 / 切换引擎
                </button>
              </div>
            )}
          </div>
        )}

        {/* Phase 2: 数据包前置质量门控（A–F 等级徽标 + 缺失项详情 + D/F 0-Token 阻断与显式降级草稿开关） */}
        {qualityGateResult && (() => {
          const pal = qualityGradePalette(qualityGateResult.grade);
          const isBlockingGrade = qualityGateResult.grade === 'D' || qualityGateResult.grade === 'F';
          return (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                border: `1px solid ${pal.border}`,
                background: qualityGateResult.blocked ? pal.bg : 'var(--bg-soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
                fontSize: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <span
                    className="mono"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      minWidth: 26,
                      height: 24,
                      padding: '0 8px',
                      borderRadius: 6,
                      fontWeight: 900,
                      fontSize: 13,
                      background: pal.bg,
                      color: pal.fg,
                      border: `1.5px solid ${pal.border}`,
                    }}
                  >
                    质量门 {qualityGateResult.grade} 级
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, fontWeight: 700, color: pal.fg }}>
                    得分 {qualityGateResult.score} / 100
                  </span>
                  {qualityGateResult.blocked && (
                    <span className="badge badge-crimson mono" style={{ fontSize: 10.5 }}>
                      已前置阻断 · 0 Token 消耗（LLM 调用 {qualityGateResult.llmCallCount ?? 0} 次）
                    </span>
                  )}
                  {qualityGateResult.degradedDraft && !qualityGateResult.blocked && (
                    <span className="badge badge-amber mono" style={{ fontSize: 10.5 }}>
                      降级草稿 (degradedDraft) · 不计入正式成绩
                    </span>
                  )}
                </div>
                {qualityGateResult.missingDomains.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>缺失项：</span>
                    {qualityGateResult.missingDomains.map((dom) => (
                      <span key={dom} className="badge badge-amber" style={{ fontSize: 10 }}>
                        {MISSING_DOMAIN_LABELS[dom] || dom}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {qualityGateResult.warningBanner && (
                <div style={{ color: isBlockingGrade ? 'var(--crimson)' : 'var(--text-secondary)', fontWeight: isBlockingGrade ? 600 : 400 }}>
                  {qualityGateResult.warningBanner}
                </div>
              )}

              {qualityGateResult.reasons.length > 0 && (
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11.5, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {qualityGateResult.reasons.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              )}

              {qualityGateResult.blocked && (
                <div
                  style={{
                    marginTop: 2,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-elev)',
                    border: '1px dashed color-mix(in srgb, var(--amber) 55%, var(--border))',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 7,
                  }}
                >
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 7, cursor: 'pointer', fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={allowDegradedDraftOptIn}
                      onChange={(e) => setAllowDegradedDraftOptIn(e.target.checked)}
                      style={{ marginTop: 2 }}
                    />
                    <span>
                      <strong>显式开启降级草稿生成（允许跳过 D/F 阻断）</strong>
                      <div style={{ fontSize: 11, color: 'var(--amber)', marginTop: 2 }}>
                        注意：降级草稿仅作参考底稿，系统将强制写入 <code className="mono">degradedDraft: true</code>，<strong>自动排除出所有正式研判成绩统计分母</strong>。
                      </div>
                    </span>
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-amber btn-sm"
                      disabled={!allowDegradedDraftOptIn || running || collectingWeb}
                      onClick={() => void handleRunAi(true)}
                    >
                      {running ? <Loader2 size={12} className="spin" /> : <AlertTriangle size={12} />}
                      确认以「降级草稿」模式继续生成（不计入正式成绩）
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {showJsonImport && (
          <div className="panel panel-pad" style={{ background: 'var(--bg-soft)' }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>粘贴网页版大模型返回的标的研判 JSON：</div>
            <textarea
              className="textarea textarea-mono"
              style={{ minHeight: 120, marginBottom: 8 }}
              value={manualJson}
              onChange={(e) => setManualJson(e.target.value)}
              placeholder='{"target": "...", "score": "6.5", "conclusion": "...", "hypotheses": [...]}'
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-sm" onClick={() => setShowJsonImport(false)}>收起</button>
              <button type="button" className="btn btn-amber btn-sm" onClick={handleParseManualJson} disabled={!manualJson.trim()}>
                校验并填入下方研判表单
              </button>
            </div>
          </div>
        )}

        {lastResultInfo && (
          <div
            className="field-block"
            style={{
              marginBottom: 0,
              background: 'var(--navy-soft)',
              borderColor: 'color-mix(in srgb, var(--navy) 28%, transparent)',
              fontSize: 12.5,
            }}
          >
            {lastResultInfo.degradedDraft && (
              <div
                style={{
                  marginBottom: 6,
                  padding: '5px 9px',
                  borderRadius: 6,
                  background: 'var(--amber-soft)',
                  border: '1px solid color-mix(in srgb, var(--amber) 42%, transparent)',
                  color: 'var(--amber)',
                  fontSize: 11.5,
                  fontWeight: 700,
                }}
              >
                <AlertTriangle size={12} style={{ verticalAlign: -2, marginRight: 5 }} />
                当前为质量门降级草稿（degradedDraft=true），已自动排除出所有正式研判成绩统计分母，请谨慎核验数据缺口后再使用。
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, marginBottom: 4 }}>
              <strong style={{ color: 'var(--navy)' }}>
                AI 联网研判完成并已填入下方表单（尚未写盘，请人工核验后点「预览变更 Diff 并写入台账」）
              </strong>
              {lastResultInfo.auditTrail && (
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  {String(lastResultInfo.auditTrail.provider || '').toUpperCase()} ({lastResultInfo.auditTrail.model || ''}) ·{' '}
                  {((lastResultInfo.auditTrail.latencyMs || 0) / 1000).toFixed(1)}s
                  {lastResultInfo.auditTrail.webGrounded ? ' · 已联网锚定A/B级资料' : ''}
                </span>
              )}
            </div>
            {lastResultInfo.summary && <div style={{ color: 'var(--text-secondary)' }}>{lastResultInfo.summary}</div>}
            {lastResultInfo.warnings.length > 0 && (
              <div style={{ marginTop: 6, color: 'var(--amber)' }}>
                <AlertTriangle size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {lastResultInfo.warnings.join('；')}
              </div>
            )}

            {/* P0-2：标的研判数值与监管红线对账门禁 */}
            <ReconcileAuditBanner
              reconcile={lastResultInfo.reconcile}
              applying={applyingReconcile}
              onApplyAutoFix={currentForm ? handleApplyJudgmentReconcile : undefined}
            />

            {/* 确定性结构预检 + 改后必重验闭环 + 投资速览 / 真公式 Excel 导出 */}
            <div
              style={{
                marginTop: 10,
                padding: '9px 11px',
                borderRadius: 8,
                border: `1px solid ${
                  structureAuditStale
                    ? 'var(--amber)'
                    : lastResultInfo.structureAudit && !lastResultInfo.structureAudit.ok
                    ? 'var(--crimson)'
                    : 'var(--border)'
                }`,
                background: 'var(--bg-elev)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 12.5 }}>
                    确定性结构预检（{lastResultInfo.structureAudit?.depthLabel || RESEARCH_DEPTH_OPTIONS.find((o) => o.id === depthTier)?.label}）
                  </strong>
                  {(() => {
                    const hasBoundEvidence = Boolean(
                      researchPacket || currentForm?.researchPacket || sourceJobId || currentForm?.sourceJobId
                    );
                    const evTag = latestEvidenceVersion || currentForm?.evidenceVersion || sourceJobId || currentForm?.sourceJobId;
                    return (
                      <span
                        className={`badge ${hasBoundEvidence ? 'badge-teal' : 'badge-amber'} mono`}
                        style={{ fontSize: 10.5 }}
                        title={
                          hasBoundEvidence
                            ? `已随草稿绑定原始证据包与服务端可解析引用（预览与正式写盘将使用同一份证据对账）${
                                latestPrecheckTicket?.ticketId ? ` · 票据 ${latestPrecheckTicket.ticketId}` : ''
                              }`
                            : '当前草稿未绑定联网证据包，正文补充数字将标记为待核参考（unverified），可直接保存'
                        }
                      >
                        {hasBoundEvidence ? `已绑定证据包${evTag ? ` · ${String(evTag).slice(0, 14)}` : ''}` : '未绑定证据包'}
                      </span>
                    );
                  })()}
                  {(() => {
                    const unverifiedList =
                      (lastResultInfo.reconcile as any)?.unverifiedClaims ||
                      (lastResultInfo.structureAudit as any)?.unverifiedClaims ||
                      (lastResultInfo.structureAudit as any)?.reconcile?.unverifiedClaims ||
                      [];
                    if (!Array.isArray(unverifiedList) || unverifiedList.length === 0) return null;
                    return (
                      <span
                        className="badge badge-amber mono"
                        style={{ fontSize: 10.5 }}
                        title={`包外或待核补充数字（不计入已核验分母，不阻断保存）：${unverifiedList
                          .slice(0, 5)
                          .map((u: any) => u.snippet)
                          .join('、')}`}
                      >
                        待核 {unverifiedList.length} 项
                      </span>
                    );
                  })()}
                  {lastResultInfo.structureAudit && (
                    <span
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        padding: '1px 7px',
                        borderRadius: 999,
                        background: structureAuditStale
                          ? 'var(--amber-soft)'
                          : lastResultInfo.structureAudit.ok
                          ? 'color-mix(in srgb, var(--emerald) 14%, transparent)'
                          : 'color-mix(in srgb, var(--crimson) 14%, transparent)',
                        color: structureAuditStale
                          ? 'var(--amber)'
                          : lastResultInfo.structureAudit.ok
                          ? 'var(--emerald)'
                          : 'var(--crimson)',
                      }}
                    >
                      {structureAuditStale
                        ? '草稿已改动（保存时自动核验，也可重跑预检）'
                        : `${lastResultInfo.structureAudit.passCount}/${lastResultInfo.structureAudit.totalCount} 通过 · 阻断 ${lastResultInfo.structureAudit.blockingCount} · 提示 ${lastResultInfo.structureAudit.warningCount} · #${lastResultInfo.structureAudit.contentHash}`}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={validatingStructure || !currentForm}
                    onClick={handleRevalidateStructure}
                  >
                    {validatingStructure ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
                    重跑结构预检
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={exportingTearSheet || !currentForm}
                    onClick={handleExportTearSheet}
                    title="基于当前契约导出 A4 打印友好型 3–5 页投资速览（支持浏览器打印存为 PDF）"
                  >
                    {exportingTearSheet ? <Loader2 size={12} className="spin" /> : <Eye size={12} />}
                    导出投资速览 (HTML/PDF)
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={exportingXlsx}
                    onClick={handleExportValuationXlsx}
                    title="导出 8 张跨表真公式工作表 (.xlsx)：Raw Data → Operating Drivers → 三表 → DCF → 5×5 WACC×g 敏感性"
                  >
                    {exportingXlsx ? <Loader2 size={12} className="spin" /> : <ExternalLink size={12} />}
                    导出真公式估值底稿 (.xlsx)
                  </button>
                </div>
              </div>
              {lastResultInfo.structureAudit && lastResultInfo.structureAudit.checks.some((c) => !c.passed) && (
                <ul style={{ margin: '7px 0 0', paddingLeft: 18, fontSize: 12, color: 'var(--text-secondary)' }}>
                  {lastResultInfo.structureAudit.checks
                    .filter((c) => !c.passed)
                    .map((c) => (
                      <li key={c.id} style={{ color: c.severity === 'blocking' ? 'var(--crimson)' : 'var(--amber)' }}>
                        <strong>[{c.severity === 'blocking' ? '阻断' : '提示'}] {c.name}：</strong>
                        {c.message}
                      </li>
                    ))}
                </ul>
              )}
            </div>

            {/* P2-1：投委会多空对抗辩论实录 */}
            {lastResultInfo.debateTranscript?.enabled && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 7 }}>
                  <strong style={{ color: 'var(--crimson)' }}>
                    投委会多空对抗辩论实录（耗时 {((lastResultInfo.debateTranscript.totalLatencyMs || 0) / 1000).toFixed(1)}s）
                    {lastResultInfo.roleRouting?.isHeterogeneous && (
                      <span className="badge badge-navy" style={{ marginLeft: 6, fontSize: 10 }}>
                        异构多模型对抗
                      </span>
                    )}
                  </strong>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowDebateBox((v) => !v)}>
                    {showDebateBox ? '收起辩论实录' : '展开多空交锋'}
                  </button>
                </div>
                {showDebateBox && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {lastResultInfo.debateTranscript.chiefArbitration && (
                      <div style={{ padding: '8px 11px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-elev)', border: '1px solid color-mix(in srgb, var(--navy) 35%, var(--border))' }}>
                        <strong>风控终审官裁决：</strong>
                        {lastResultInfo.roleRouting?.chief?.provider && (
                          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)', marginRight: 6 }}>
                            [{String(lastResultInfo.roleRouting.chief.provider).toUpperCase()}
                            {lastResultInfo.roleRouting.chief.model ? ` · ${lastResultInfo.roleRouting.chief.model}` : ''}]
                          </span>
                        )}
                        {lastResultInfo.debateTranscript.chiefArbitration}
                      </div>
                    )}
                    <div className="grid-2" style={{ gap: 8 }}>
                      <div style={{ padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'var(--bg-elev)', border: '1px solid var(--border)', borderTop: '2px solid var(--crimson)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ color: 'var(--crimson)' }}>多头研究员陈述</strong>
                          {lastResultInfo.roleRouting?.bull?.provider && (
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                              {String(lastResultInfo.roleRouting.bull.provider).toUpperCase()}
                              {lastResultInfo.roleRouting.bull.model ? ` · ${lastResultInfo.roleRouting.bull.model}` : ''}
                            </span>
                          )}
                        </div>
                        <div style={{ marginTop: 4 }}>{lastResultInfo.debateTranscript.bullBrief?.thesis || '-'}</div>
                        {(lastResultInfo.debateTranscript.bullBrief?.catalysts || []).length > 0 && (
                          <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>
                            {lastResultInfo.debateTranscript.bullBrief.catalysts!.map((c, idx) => (
                              <li key={idx}>{c}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div style={{ padding: '8px 10px', borderRadius: 7, background: 'var(--bg-elev)', borderTop: '3px solid #16a34a' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ color: '#16a34a' }}>空头质疑员反驳（魔鬼代言人）</strong>
                          {lastResultInfo.roleRouting?.bear?.provider && (
                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                              {String(lastResultInfo.roleRouting.bear.provider).toUpperCase()}
                              {lastResultInfo.roleRouting.bear.model ? ` · ${lastResultInfo.roleRouting.bear.model}` : ''}
                            </span>
                          )}
                        </div>
                        <div style={{ marginTop: 4 }}>{lastResultInfo.debateTranscript.bearBrief?.thesis || '-'}</div>
                        {(lastResultInfo.debateTranscript.bearBrief?.killSwitches || []).length > 0 && (
                          <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>
                            {lastResultInfo.debateTranscript.bearBrief.killSwitches!.map((c, idx) => (
                              <li key={idx}>{c}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      <ComplianceDisclaimerBanner variant="footer" showExecutionBoundary />
    </div>
  );
};
