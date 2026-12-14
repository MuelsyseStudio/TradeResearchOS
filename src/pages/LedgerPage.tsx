import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Calendar,
  CalendarRange,
  CheckCircle2,
  ClipboardCheck,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FilePlus2,
  FileSpreadsheet,
  Flame,
  FolderDown,
  History,
  LayoutGrid,
  Moon,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  X,
} from 'lucide-react';
import { api, createCombinedTimeoutSignal, getWorkspaceHeaders } from '../api';
import { quickNoteTime } from '../utils/quickNoteTime';
import { useI18n } from '../i18n';
import type {
  AiSafeConfig,
  BackgroundJobSummary,
  DailyReviewDecisionCoords,
  DailyReviewEntry,
  DailyReviewStructuredSidecar,
  EntityRef,
  EvidenceFact,
  JudgmentEntry,
  MarketPacket,
  QuickDraftNotePayload,
  WorkspaceCardDetailResponse,
  WorkspaceData,
  WorkspaceHydratableKind,
} from '../types';
import { CardLinkText } from '../components/CardLinkText';
import { useDailyReviewDraft } from '../utils/useDailyReviewDraft';
import { MarkdownBlock } from '../components/MarkdownBlock';
import { AutoDailyReviewPanel } from '../components/AutoDailyReviewPanel';
import { SessionTrackerPanel } from '../components/SessionTrackerPanel';
import { DailyWindowRules } from '../components/DailyWindowRules';
import { AiJudgmentPanel } from '../components/AiJudgmentPanel';
import { JudgmentTrackerPanel } from '../components/JudgmentTrackerPanel';
import { PeriodicReviewPanel } from '../components/PeriodicReviewPanel';
import { AnchorVerificationInbox } from '../components/AnchorVerificationInbox';
import {
  loadDailyReviewIntelRef,
  saveDailyReviewIntelRef,
  type DailyReviewIntelRef,
} from '../utils/dailyReviewIntelStore';
import type {
  AttachedAlertEvidence,
  ChartDraftEvidenceContext,
} from '../types/phase1-evidence';
import { JudgmentChartEvidence } from '../components/JudgmentChartEvidence';
import { applySelectedChartEvidence, attachEvidenceToJudgmentPayload } from '../services/phase2-client';
import type { JudgmentDraftEvidenceBundle } from '../types/phase2-watchlist';

interface LedgerNavRequest {
  subView: 'daily' | 'judgments' | 'tracker' | 'periodic' | 'anchors' | 'createDaily' | 'createJudgment';
  dailyId?: string | null;
  judgmentId?: string | null;
  judgeQuery?: string | null;
  judgeDimension?: 'industry' | 'technical' | 'theme' | 'leader' | null;
  evidenceSnapshotId?: string | null;
  evidenceSummary?: ChartDraftEvidenceContext | null;
  alertContext?: AttachedAlertEvidence | null;
  intelRef?: DailyReviewIntelRef | null;
  macroSummaryDraft?: string | null;
  nonce: number;
}

interface LedgerPageProps {
  workspace: WorkspaceData;
  aiConfig: AiSafeConfig | null;
  theme: 'light' | 'dark';
  recentDailyJob?: BackgroundJobSummary | null;
  recentJudgmentJob?: BackgroundJobSummary | null;
  onJobStarted?: (job: BackgroundJobSummary) => void;
  onJobFinished?: () => void;
  initialDailyId?: string | null;
  initialJudgmentId?: string | null;
  initialMode?: 'createDaily' | 'createJudgment' | null;
  initialJudgeQuery?: string | null;
  navRequest?: LedgerNavRequest | null;
  initialDraftNote?: QuickDraftNotePayload | null;
  onDraftNoteAccepted?: (noteId: string, target: 'cognition' | 'method' | 'judgment') => void;
  onConsumeInitial?: () => void;
  onOpenEntity: (ref: EntityRef) => void;
  onPreviewEntity?: (ref: EntityRef) => void;
  onOpenTechnical?: (secidOrQuery: string) => void;
  onOpenEveningBoard?: (date: string) => void;
  onOpenAiSettings: () => void;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: (commitRes?: any) => void) => void;
  onHydrateEntity?: (
    kind: WorkspaceHydratableKind | 'daily',
    id: string
  ) => Promise<WorkspaceCardDetailResponse | null>;
  onEnsureFullWorkspace?: () => Promise<WorkspaceData | null>;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * 从 DailyReviewEntry 的 structuredSidecar 提取 2×2 五信号决策坐标；
 * 历史 120+ 期无 Sidecar JSON 时，自动从旧字段（score / marketState / rawMarkdown / nextAnchors）无损降级。
 */
function deriveMarkdownDecisionCoords(entry: DailyReviewEntry): {
  isLegacyFallback: boolean;
  coords: DailyReviewDecisionCoords;
} {
  const scCoords = entry.structuredSidecar?.decisionCoords as Record<string, any> | undefined;
  if (
    scCoords &&
    (scCoords.tempDual || scCoords.nodeStage || scCoords.structureConflict || scCoords.actionBoundary)
  ) {
    const td = scCoords.tempDual || {};
    const ns = scCoords.nodeStage || {};
    const sc = scCoords.structureConflict || {};
    const ab = scCoords.actionBoundary || {};
    return {
      isLegacyFallback: false,
      coords: {
        tempDual: {
          shortTermScore: td.shortTermScore ?? td.shortScore ?? null,
          shortTermLabel: td.shortTermLabel || '短线情绪',
          marketTempT: td.marketTempT ?? td.marketTemp ?? null,
          marketTempLabel: td.marketTempLabel || '全A温度 T',
          bottomSoilScore: td.bottomSoilScore ?? td.soilScore ?? null,
          bottomTriggerPassed: td.bottomTriggerPassed ?? td.triggerPassedCount ?? null,
          bottomTriggerTotal: td.bottomTriggerTotal ?? td.triggerTotalCount ?? 5,
          showBottomSoilBadge: Boolean(td.showBottomSoilBadge ?? td.showBottomBadge),
          note: td.note,
        },
        nodeStage: {
          node: ns.node || ns.stage || '常态观察',
          prevNode: ns.prevNode ?? null,
          maxBoard: ns.maxBoard ?? null,
          prevMaxBoard: ns.prevMaxBoard ?? null,
          maxBoardTransition: ns.maxBoardTransition || ns.boardHeightChange || undefined,
          yestZtPremiumPct: ns.yestZtPremiumPct ?? null,
          sealRatePct: ns.sealRatePct ?? null,
          note: ns.note || (typeof ns.prevZtPremium === 'string' ? `昨涨停溢价 ${ns.prevZtPremium}` : undefined),
        },
        structureConflict: {
          threeChannelStatus: sc.threeChannelStatus,
          mainlineThemes: sc.mainlineThemes || [],
          divergentThemes: sc.divergentThemes || [],
          collapsedThemes: sc.collapsedThemes || [],
          focusConflict: sc.focusConflict || sc.strongestVsWeakest || sc.summary,
          summary: sc.summary,
        },
        actionBoundary: {
          exposureGridSummary: ab.exposureGridSummary || ab.exposureSummary,
          existingPositionDefense: ab.existingPositionDefense || ab.existingDefense,
          newObservationGuard: ab.newObservationGuard || ab.newTrialLine,
          maxPositionPct: ab.maxPositionPct ?? null,
          note: ab.note,
        },
      },
    };
  }

  const raw = String(entry.rawMarkdown || '');
  const stateStr = String(entry.marketState || '');
  // 支持半角 = 和全角 ＝（\uFF1D）拆分市场状态
  const stateParts: Record<string, string> = {};
  for (const seg of stateStr.split(/[；;\n]+/)) {
    const m = seg.trim().match(/^([^=＝：:\n]{2,14})\s*[=＝：:]\s*(.+)$/);
    if (m) stateParts[m[1].trim()] = m[2].trim();
  }

  const tempMatch = raw.match(/(?:全A(?:市场)?温度|市场温度|温度\s*T)\s*[：:=＝]?\s*(\d{1,3}(?:\.\d+)?)/i);
  const marketTempT = tempMatch ? Number(tempMatch[1]) : null;
  const stScoreMatch = raw.match(/(?:短线情绪(?:分|温度)?|情绪温度)\s*[：:=＝]?\s*(\d{1,3}(?:\.\d+)?)/i);
  const shortTermScore = stScoreMatch
    ? Number(stScoreMatch[1])
    : entry.score != null
    ? Math.round(entry.score * 10)
    : null;
  const maxBoardMatch = raw.match(/(?:最高(?:连板)?|连板高度)\s*[：:=＝]?\s*(\d+)\s*板/);
  const maxBoard = maxBoardMatch ? Number(maxBoardMatch[1]) : null;
  const sealMatch = raw.match(/封板率\s*[：:=＝]?\s*(\d{1,3}(?:\.\d+)?)%/);
  const sealRatePct = sealMatch ? Number(sealMatch[1]) : null;
  const premMatch = raw.match(/(?:昨(?:日)?涨停溢价)\s*[：:=＝]?\s*([+-]?\d+(?:\.\d+)?)%/);
  const yestZtPremiumPct = premMatch ? Number(premMatch[1]) : null;

  const nodeLabel =
    stateParts['投机'] ||
    (entry.title ? entry.title.slice(0, 22) : '') ||
    '历史复盘记录';
  const showBottomSoilBadge =
    (marketTempT != null && marketTempT < 35) || /主跌|退潮|冰点/.test(nodeLabel);

  const conflictLine =
    [
      stateParts['趋势成长'] ? `趋势成长=${stateParts['趋势成长']}` : '',
      stateParts['防御'] ? `防御=${stateParts['防御']}` : '',
    ]
      .filter(Boolean)
      .join(' ｜ ') ||
    (entry.gaps?.length ? `待核缺口：${entry.gaps[0]}` : '历史旧口径复盘（无结构化三通道快照）');

  const firstAnchor = (entry.nextAnchors || [])[0] || '';
  return {
    isLegacyFallback: true,
    coords: {
      tempDual: {
        shortTermScore,
        shortTermLabel: stScoreMatch ? '短线情绪' : entry.score != null ? '复盘评分折算' : '待补充',
        marketTempT,
        marketTempLabel: marketTempT != null ? '全A温度 T' : '历史未记录 T',
        showBottomSoilBadge,
        note: entry.score != null ? `大盘综合评分 ${entry.score}/10` : undefined,
      },
      nodeStage: {
        node: nodeLabel,
        maxBoard,
        maxBoardTransition: maxBoard != null ? `最高 ${maxBoard} 板` : undefined,
        yestZtPremiumPct,
        sealRatePct,
      },
      structureConflict: {
        threeChannelStatus: stateParts['趋势成长'] ? '历史状态拆分' : '历史降级视图',
        focusConflict: conflictLine,
      },
      actionBoundary: {
        exposureGridSummary: stateParts['防御']
          ? `防御姿态：${stateParts['防御']}`
          : '参见第十节次日跟踪锚与仓位框架',
        existingPositionDefense: firstAnchor ? firstAnchor.slice(0, 60) : undefined,
      },
    },
  };
}

const ALLOWED_LEDGER_CRED_DELTAS = [-0.1, -0.05, 0, 0.05, 0.1] as const;

function clampLedgerCredDelta(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  if (n <= -0.1) return -0.1;
  if (n >= 0.1) return 0.1;
  let best = 0;
  let bestDist = Infinity;
  for (const d of ALLOWED_LEDGER_CRED_DELTAS) {
    const dist = Math.abs(n - d);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best;
}

export const LedgerPage: React.FC<LedgerPageProps> = ({
  workspace,
  aiConfig,
  theme,
  recentDailyJob,
  recentJudgmentJob,
  onJobStarted,
  onJobFinished,
  initialDailyId,
  initialJudgmentId,
  initialMode,
  initialJudgeQuery,
  navRequest,
  initialDraftNote,
  onDraftNoteAccepted,
  onConsumeInitial,
  onOpenEntity,
  onPreviewEntity,
  onOpenTechnical,
  onOpenEveningBoard,
  onOpenAiSettings,
  onRequestMutation,
  onHydrateEntity,
  onEnsureFullWorkspace,
  onToast,
}) => {
  const { t, pctColor, upColor } = useI18n();
  const { ledger, highFreqCards, evidenceFiles } = workspace;

  const [subView, setSubView] = useState<'daily' | 'judgments' | 'tracker' | 'periodic' | 'anchors' | 'createDaily' | 'createJudgment'>(() => {
    try {
      const pendingJump = sessionStorage.getItem('srw-ledger-open-subview');
      if (pendingJump === 'anchors') {
        sessionStorage.removeItem('srw-ledger-open-subview');
        return 'anchors';
      }
    } catch {
      // ignore
    }
    if (navRequest?.subView) return navRequest.subView;
    if (initialMode === 'createDaily') return 'createDaily';
    if (initialMode === 'createJudgment') return 'createJudgment';
    return 'daily';
  });
  const lastHandledNavNonceRef = useRef<number>(0);
  const [includeIntelRefInAi, setIncludeIntelRefInAi] = useState<boolean>(true);
  const [dailyViewMode, setDailyViewMode] = useState<'visual' | 'structured'>('visual');
  const [savingHtml, setSavingHtml] = useState(false);
  const [draftHtmlPreview, setDraftHtmlPreview] = useState<{ html: string; fileName: string } | null>(null);
  const [renderingDraftHtml, setRenderingDraftHtml] = useState(false);
  const [search, setSearch] = useState('');
  const [targetFilterKey, setTargetFilterKey] = useState<string>('ALL');
  const [selectedDailyId, setSelectedDailyId] = useState<string>(ledger.dailyReviews[0]?.id || '');
  const [selectedJudgeId, setSelectedJudgeId] = useState<string>(
    ledger.judgments[ledger.judgments.length - 1]?.id || ledger.judgments[0]?.id || ''
  );
  const judgeDetailRef = useRef<HTMLDivElement>(null);
  const dailyIframeRef = useRef<HTMLIFrameElement>(null);
  const draftIframeRef = useRef<HTMLIFrameElement>(null);
  const draftPreviewSeqRef = useRef<number>(0);
  const stSnapSeqRef = useRef<number>(0);
  const hydratedDailySidecarRef = useRef<{ epochKey: string; ids: Set<string> }>({
    epochKey: '',
    ids: new Set(),
  });
  const [activeUiTheme, setActiveUiTheme] = useState<string>(() =>
    typeof document !== 'undefined' ? document.documentElement.getAttribute('data-ui-theme') || '' : ''
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setActiveUiTheme(document.documentElement.getAttribute('data-ui-theme') || '');
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui-theme'] });
    return () => obs.disconnect();
  }, []);
  const [activeSubSecIdx, setActiveSubSecIdx] = useState<number>(-1); // -1 = 全部展开
  const [liveMarketPacket, setLiveMarketPacket] = useState<MarketPacket | null>(null);
  const [draftStructuredSidecar, setDraftStructuredSidecar] = useState<DailyReviewStructuredSidecar | null>(null);
  const [pairedEveningMeta, setPairedEveningMeta] = useState<{
    date: string;
    exists: boolean;
    llmGenerated: boolean;
    cardCount: number;
    radarCount: number;
  } | null>(null);

  // 统一复盘：短线盘面情绪 + 主线题材趋势一键同步快照
  const [loadingStSnap, setLoadingStSnap] = useState(false);
  const [stSnapshot, setStSnapshot] = useState<{
    fetchedAt: string;
    sentimentScore: number | null;
    stage: string;
    yestZtPremiumPct: number | null;
    yestLianbanPremiumPct: number | null;
    sealRatePct: number | null;
    ztCount: number | null;
    dtCount: number | null;
    zbCount: number | null;
    lianbanCount: number | null;
    maxBoard: number | null;
    topThemes: { name: string; pct: number | null; mainNetYi: number | null; leaderName?: string }[];
    topLadder: { board: number; count: number; promotionRatePct?: number | null; names: string[] }[];
    profitEffectVerdict?: string;
    championModeId?: string | null;
    championLabel?: string;
    championTopThemes?: { concept: string; medianPct: number | null; winRatePct: number | null; n: number }[];
    dominantSpaceAnchor?: string;
    trendLeaders?: { bucket: string; names: string[] }[];
    etfBroadLine?: string;
    anomalyCriticalNames?: string[];
    modeStageConflict?: string | null;
  } | null>(null);
  const [aiNotesAppend, setAiNotesAppend] = useState<{ text: string; nonce: number } | null>(null);

  const buildStSnapshotText = (snap: NonNullable<typeof stSnapshot>) => {
    const fmtP = (v: number | null | undefined) => (v == null ? '--' : `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%`);
    const themesLine = snap.topThemes
      .map((th) => `${th.name}(${fmtP(th.pct)}${th.mainNetYi != null ? `/主力${th.mainNetYi > 0 ? '+' : ''}${Number(th.mainNetYi).toFixed(1)}亿` : ''}${th.leaderName ? `/领涨:${th.leaderName}` : ''})`)
      .join('；');
    const ladderLine = snap.topLadder
      .map((lv) => `${lv.board}板(${lv.count}家${lv.promotionRatePct != null ? `/晋级${lv.promotionRatePct}%` : ''}): ${lv.names.join('、')}`)
      .join(' | ');
    const lines = [
      `情绪温度：${snap.sentimentScore ?? '--'}分（${snap.stage}）｜涨停 ${snap.ztCount ?? '--'} / 跌停 ${snap.dtCount ?? '--'} / 炸板 ${snap.zbCount ?? '--'}｜封板率 ${snap.sealRatePct ?? '--'}%｜连板 ${snap.lianbanCount ?? '--'} 家（最高 ${snap.maxBoard ?? '--'} 板）`,
      `接力溢价：昨涨停溢价 ${fmtP(snap.yestZtPremiumPct)}｜昨连板溢价 ${fmtP(snap.yestLianbanPremiumPct)}`,
      `领涨主线题材 TOP5：${themesLine || '暂无'}`,
      `连板梯队核心：${ladderLine || '暂无'}`,
    ];
    if (snap.profitEffectVerdict) {
      const topCells = (snap.championTopThemes || [])
        .slice(0, 3)
        .map((c) => `${c.concept}(中位${fmtP(c.medianPct)}/胜率${c.winRatePct ?? '--'}%/n=${c.n})`)
        .join('；');
      lines.push(`四模式赚钱效应归因：${snap.profitEffectVerdict}${topCells ? `｜前3核心题材格：${topCells}` : ''}`);
    }
    if (snap.dominantSpaceAnchor || (snap.trendLeaders && snap.trendLeaders.length > 0)) {
      const trStr = (snap.trendLeaders || []).map((b) => `${b.bucket}: ${b.names.join('、')}`).join(' | ');
      lines.push(`非连板趋势高标双锚：${snap.dominantSpaceAnchor || '双轨均衡'}${trStr ? `｜${trStr}` : ''}`);
    }
    if (snap.etfBroadLine) {
      lines.push(`ETF 宽基资金观测（二级估算）：${snap.etfBroadLine}`);
    }
    if (snap.anomalyCriticalNames && snap.anomalyCriticalNames.length > 0) {
      lines.push(`⚠️ 异动红线临近警示：${snap.anomalyCriticalNames.join('、')}`);
    }
    if (snap.modeStageConflict) {
      lines.push(`⚠️ 模式与情绪节点背离提醒：${snap.modeStageConflict}`);
    }
    return lines.join('\n');
  };

  const handleSyncShortTermSnapshot = async () => {
    const seq = ++stSnapSeqRef.current;
    setLoadingStSnap(true);
    try {
      const [dash, lad, peRes, trRes, etfRes, anomRes] = await Promise.all([
        api.getShortTermDashboard(),
        api.getShortTermLadder().catch(() => null),
        api.getProfitEffectMatrix(false).catch(() => null),
        api.getTrendHighBoards(false).catch(() => null),
        api.getEtfFlowDashboard('all', false).catch(() => null),
        api.getShortTermAnomaly().catch(() => null),
      ]);
      if (seq !== stSnapSeqRef.current) return;
      const temp = dash?.temperature || {};
      const sum = lad?.summary || {};
      const topThemes = ((dash?.concepts || []).length ? dash.concepts : dash?.industries || [])
        .slice(0, 5)
        .map((c: any) => ({
          name: c.name,
          pct: c.pct ?? null,
          mainNetYi: c.mainNetYi ?? null,
          leaderName: c.leaderName || '',
        }));
      const topLadder = (lad?.levels || [])
        .filter((lv: any) => lv.board >= 2)
        .slice(0, 4)
        .map((lv: any) => ({
          board: lv.board,
          count: lv.count,
          promotionRatePct: lv.promotionRatePct ?? null,
          names: (lv.stocks || []).slice(0, 4).map((s: any) => `${s.name}${s.industry ? `(${s.industry})` : ''}`),
        }));
      const trendLeaders: { bucket: string; names: string[] }[] = [];
      if (trRes?.buckets?.bucketA_ma5Trend?.length) {
        trendLeaders.push({ bucket: '沿5日线主升', names: trRes.buckets.bucketA_ma5Trend.slice(0, 3).map((x: any) => `${x.name}(20D+${x.gain20dPct}%)`) });
      }
      if (trRes?.buckets?.bucketB_breakRebound?.length) {
        trendLeaders.push({ bucket: '断板反包', names: trRes.buckets.bucketB_breakRebound.slice(0, 3).map((x: any) => x.name) });
      }
      if (trRes?.buckets?.bucketC_capacityNewHigh?.length) {
        trendLeaders.push({ bucket: '趋势中军新高', names: trRes.buckets.bucketC_capacityNewHigh.slice(0, 3).map((x: any) => x.name) });
      }
      const etfBroadLine =
        etfRes && etfRes.core20TotalAmtYi != null
          ? `20大核心宽基成交 ${etfRes.core20TotalAmtYi}亿（覆盖${etfRes.core20CoveredCount ?? '--'}/20，节奏 ${etfRes.intraday?.pacingRatioVs20d ?? '--'}x），雷达：${etfRes.broadSupportSignal?.label || '常规'}`
          : '';
      const anomalyCriticalNames = (anomRes?.items || [])
        .filter((x: any) => x.riskLevel === 'triggered' || x.riskLevel === 'critical')
        .slice(0, 5)
        .map((x: any) => `${x.name}(10D ${x.dev10dPct}%)`);

      const stageStr = temp.node?.node || temp.stage || '常态震荡';
      let modeStageConflict: string | null = null;
      if (peRes?.championModeId === 'trend_leader' && /冰点|退潮|亏钱/.test(stageStr)) {
        modeStageConflict = `情绪节点报「${stageStr}」，但四模式实盘冠军在「趋势抱团」，切忌用纯连板退潮口径误杀趋势主线！`;
      } else if (peRes?.championModeId === 'defensive_retreat' && /高潮|主升|强化/.test(stageStr)) {
        modeStageConflict = `情绪节点偏强（${stageStr}），但四模式实盘全线负中位数（退潮防守），警惕高位诱多派发！`;
      }

      const snap = {
        fetchedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        sentimentScore: temp.sentimentScore ?? null,
        stage: stageStr,
        yestZtPremiumPct: temp.yestZtPremiumPct ?? null,
        yestLianbanPremiumPct: temp.yestLianbanPremiumPct ?? null,
        sealRatePct: sum.sealRatePct ?? temp.sealRatePct ?? null,
        ztCount: sum.ztCount ?? temp.ztCount ?? null,
        dtCount: sum.dtCount ?? temp.dtCount ?? null,
        zbCount: sum.zbCount ?? temp.zbCount ?? null,
        lianbanCount: sum.lianbanCount ?? temp.lianbanCount ?? null,
        maxBoard: sum.maxBoard ?? temp.maxBoard ?? null,
        topThemes,
        topLadder,
        profitEffectVerdict: peRes?.verdictText || '',
        championModeId: peRes?.championModeId ?? null,
        championLabel: peRes?.championLabel || '',
        championTopThemes: (peRes?.championTopThemes || []).slice(0, 3),
        dominantSpaceAnchor: trRes?.spaceHeight?.dominantSpaceAnchor || '',
        trendLeaders,
        etfBroadLine,
        anomalyCriticalNames,
        modeStageConflict,
      };
      setStSnapshot(snap);
      onToast(
        t(
          `已同步今日短线情绪(${snap.sentimentScore ?? '--'}分)、四模式归因、非连板趋势高标与 ETF 宽基快照`,
          `Synced today's short-term sentiment (${snap.sentimentScore ?? '--'}), 4-mode attribution, trend leaders & broad ETF snapshot`
        )
      );
    } catch (err: any) {
      if (seq !== stSnapSeqRef.current) return;
      onToast(t(`同步短线盘面快照失败：${err.message}`, `Failed to sync short-term snapshot: ${err.message}`));
    } finally {
      if (seq === stSnapSeqRef.current) setLoadingStSnap(false);
    }
  };

  const handleFillShortTermIntoForm = () => {
    if (!stSnapshot) return;
    const summaryText = buildStSnapshotText(stSnapshot);
    const themeTemplate = stSnapshot.topThemes
      .slice(0, 4)
      .map((th, i) => `${i + 1}. 【${th.name}】盘面强度：${th.pct != null ? `${th.pct > 0 ? '+' : ''}${th.pct.toFixed(2)}%` : '--'}｜领涨/核心：${th.leaderName || '待填'}｜产业趋势与认知库逻辑映射：（待补充景气度/催化持续性）`)
      .join('\n');
    const ladderBrief = stSnapshot.topLadder
      .map((lv) => `${lv.board}板(${lv.count}家)：${lv.names.join('、')}`)
      .join('；');

    const trendBrief = (stSnapshot.trendLeaders || [])
      .map((b) => `${b.bucket}: ${b.names.join('、')}`)
      .join(' | ');

    setDailyForm((prev) => ({
      ...prev,
      marketFacts: prev.marketFacts.includes('情绪温度：')
        ? prev.marketFacts
        : [prev.marketFacts.trim(), `【短线情绪与涨跌停快照 ${stSnapshot.fetchedAt}】\n${summaryText}`].filter(Boolean).join('\n\n'),
      dualLineSplit: prev.dualLineSplit.includes('【主线题材趋势与产业逻辑】')
        ? prev.dualLineSplit
        : [
            prev.dualLineSplit.trim(),
            `【投机连板梯队】最高 ${stSnapshot.maxBoard ?? '--'} 板（连板 ${stSnapshot.lianbanCount ?? '--'} 家）；${ladderBrief || '暂无高标连板'}`,
            stSnapshot.dominantSpaceAnchor || trendBrief
              ? `【非连板趋势高标双锚】${stSnapshot.dominantSpaceAnchor || '双轨均衡'}${trendBrief ? `｜${trendBrief}` : ''}`
              : '',
            `【主线题材趋势与产业逻辑】\n${themeTemplate}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
      marketState:
        prev.marketState === '投机=；趋势成长=；防御='
          ? `投机=${stSnapshot.stage}(温度${stSnapshot.sentimentScore ?? '--'})；趋势成长=主线聚焦${stSnapshot.topThemes.slice(0, 2).map((x) => x.name).join('/')}；防御=待定`
          : prev.marketState,
    }));
    onToast(
      t(
        '已将短线情绪、连板梯队与主线题材产业逻辑模板填入下方复盘表单（未覆盖已有内容）',
        'Filled short-term sentiment, board ladder & mainline theme template into form below (existing text preserved)'
      )
    );
  };

  const handleInjectShortTermIntoAi = () => {
    if (!stSnapshot) return;
    setAiNotesAppend({ text: buildStSnapshotText(stSnapshot), nonce: Date.now() });
    onToast(
      t(
        '已注入 AI 复盘附加材料，执行 AI 复盘时将自动融合短线盘面与题材产业逻辑',
        'Injected into AI review context; AI review will integrate short-term tape & theme logic'
      )
    );
  };

  // -------------------------------------------------------------------------
  // 新建每日复盘表单 + 证据核验状态
  // -------------------------------------------------------------------------
  const { draft: dailyDraft, handoffScope, setDailyForm, setEvidenceRecord, setEvidenceCheck, selectDate, loadEvidence,
    clearCommittedDraft, applyGeneratedForm, storageError } = useDailyReviewDraft(workspace.paths.ledger, ledger.dailyReviews, todayISO(), workspace.paths.projectRoot, subView === 'createDaily');
  const { form: dailyForm, evidence: evidenceRecord, check: evidenceCheck } = dailyDraft;
  const intelRoot = workspace.paths.projectRoot;
  const [intelReference, setDailyIntelRef] = useState<DailyReviewIntelRef | null>(() => loadDailyReviewIntelRef(intelRoot, dailyForm.date));
  const [otherDayIntel, setOtherDayIntel] = useState<DailyReviewIntelRef | null>(null);
  const dailyIntelRef = intelReference?.workspaceRoot === intelRoot && intelReference.reviewDate === dailyForm.date ? intelReference : null;
  useEffect(() => {
    setDailyIntelRef(loadDailyReviewIntelRef(intelRoot, dailyForm.date));
    setOtherDayIntel(null);
    setIncludeIntelRefInAi(true);
    setDraftStructuredSidecar((prev) => {
      if (!prev) return null;
      const scDate = String(prev.tradeDate || (prev as any).date || '').trim();
      if (scDate && dailyForm.date && scDate !== dailyForm.date) return null;
      return prev;
    });
  }, [intelRoot, dailyForm.date]);

  function selectReviewDate(date: string) {
    if (!date || (!dailyDraft.demo && date === dailyForm.date)) return;
    selectDate(date);
    setLiveMarketPacket(null);
    setDraftStructuredSidecar(null);
  }
  const [checkingEvidence, setCheckingEvidence] = useState(false);

  // -------------------------------------------------------------------------
  // 新建标的研判向导（工作模式二）
  // -------------------------------------------------------------------------
  const [selectedChartEvidenceId, setSelectedChartEvidenceId] = useState<string | null>(null);
  const [judgeEvidenceBundle, setJudgeEvidenceBundle] = useState<JudgmentDraftEvidenceBundle | null>(null);
  type ForwardDesign = { card:string; start:string; end:string; series:string };
  type HypothesisDraft = {claim:string; verifyMethod:string; verifyDate:string; falsifyCond:string; validation?:ForwardDesign};
  const [judgeForm, setJudgeForm] = useState({
    recordKey: ledger.stats.nextJudgmentKey,
    target: '',
    date: todayISO(),
    dataCutoff: todayISO(),
    score: '6.0',
    marketState: '趋势成长池（独立止损，不与短线池混管）',
    conclusion: '',
    industryPosition: '',
    bullArgs: '',
    bearArgs: '',
    tradingStructure: '',
    behavioralCheck: '',
    methodIds: '',
    cognitionIds: '',
    hypotheses: [
      { claim: '', verifyMethod: '', verifyDate: '', falsifyCond: '' },
      { claim: '', verifyMethod: '', verifyDate: '', falsifyCond: '' },
      { claim: '', verifyMethod: '', verifyDate: '', falsifyCond: '' },
    ] as HypothesisDraft[],
    kbEvidenceManifest: undefined as {entries: {id:string;role:string;support:boolean}[]} | undefined,
  });

  useEffect(() => {
    setJudgeForm((prev) => ({ ...prev, recordKey: ledger.stats.nextJudgmentKey }));
  }, [ledger.stats.nextJudgmentKey]);

  // 监听可视化 HTML 研报 iframe 内的卡片徽章点击事件，唤起工作台右侧双链预览抽屉
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const fromDaily = Boolean(dailyIframeRef.current && e.source === dailyIframeRef.current.contentWindow);
      const fromDraft = Boolean(draftIframeRef.current && e.source === draftIframeRef.current.contentWindow);
      const isKnownIframe = fromDaily || fromDraft;
      if (!isKnownIframe) return;
      if (e.origin !== window.location.origin && e.origin !== 'null') return;
      if (
        e.data &&
        e.data.type === 'srw-open-entity' &&
        ['methodology', 'cognition', 'conflict', 'judgment', 'dailyReview'].includes(String(e.data.kind)) &&
        e.data.id
      ) {
        onOpenEntity({ kind: e.data.kind, id: String(e.data.id) });
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [onOpenEntity]);

  const handleSaveArchivedHtml = async (dailyId: string) => {
    setSavingHtml(true);
    try {
      const res = await api.saveDailyReviewHtml({ id: dailyId, theme });
      onToast(
        t(
          `已保存独立分享 HTML：复盘简报HTML/${res.fileName} (${Math.round(res.sizeBytes / 1024)} KB)`,
          `Saved standalone HTML: 复盘简报HTML/${res.fileName} (${Math.round(res.sizeBytes / 1024)} KB)`
        )
      );
    } catch (err: any) {
      onToast(t(`保存 HTML 失败：${err.message}`, `Failed to save HTML: ${err.message}`));
    } finally {
      setSavingHtml(false);
    }
  };

  const handlePreviewDraftHtml = async () => {
    const seq = ++draftPreviewSeqRef.current;
    setRenderingDraftHtml(true);
    const combined = createCombinedTimeoutSignal(25_000);
    try {
      const resp = await fetch('/api/daily-review/html-draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SRW-Client': 'workbench',
          ...getWorkspaceHeaders(),
        },
        body: JSON.stringify({
          form: dailyForm,
          packet: liveMarketPacket,
          theme,
          uiTheme: activeUiTheme,
          embedded: true,
          ...(draftStructuredSidecar ? { structuredSidecar: draftStructuredSidecar } : {}),
        }),
        signal: combined.signal,
      });
      const rawText = await resp.text();
      let data: any = {};
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          throw new Error(
            t(
              `草稿渲染响应格式异常（状态码 ${resp.status}）`,
              `Invalid draft HTML render response (status ${resp.status})`
            )
          );
        }
      }
      if (!resp.ok) {
        throw new Error(data?.message || data?.error || t(`请求失败 (${resp.status})`, `Request failed (${resp.status})`));
      }
      if (seq !== draftPreviewSeqRef.current) return;
      setDraftHtmlPreview({ html: String(data?.html || ''), fileName: String(data?.fileName || `${dailyForm.date || todayISO()}_draft.html`) });
    } catch (err: any) {
      if (seq !== draftPreviewSeqRef.current) return;
      const msg =
        combined.didTimeout() || err?.name === 'AbortError' || err?.name === 'TimeoutError'
          ? t('草稿 HTML 渲染超时（>25s）', 'Draft HTML render timed out (>25s)')
          : err?.message || String(err);
      onToast(t(`生成草稿 HTML 失败：${msg}`, `Failed to render draft HTML: ${msg}`));
    } finally {
      combined.cleanup();
      if (seq === draftPreviewSeqRef.current) setRenderingDraftHtml(false);
    }
  };

  const handleDownloadHtmlText = (html: string, fileName: string) => {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  const handleSaveDraftHtmlToDisk = async () => {
    setSavingHtml(true);
    try {
      const res = await api.saveDailyReviewHtml({
        form: dailyForm,
        packet: liveMarketPacket,
        structuredSidecar: draftStructuredSidecar,
        theme,
      });
      onToast(
        t(
          `已保存草稿分享 HTML 至本地：复盘简报HTML/${res.fileName}`,
          `Saved draft HTML locally: 复盘简报HTML/${res.fileName}`
        )
      );
    } catch (err: any) {
      onToast(t(`保存失败：${err.message}`, `Save failed: ${err.message}`));
    } finally {
      setSavingHtml(false);
    }
  };

  const [quickJudgeTrigger, setQuickJudgeTrigger] = useState<{
    query: string;
    dimension?: 'industry' | 'technical' | 'theme' | 'leader';
    nonce: number;
    evidenceSnapshotId?: string;
    evidenceSummary?: ChartDraftEvidenceContext | null;
    alertContext?: AttachedAlertEvidence | null;
  } | null>(null);

  useEffect(() => {
    if (navRequest && navRequest.nonce !== lastHandledNavNonceRef.current) {
      lastHandledNavNonceRef.current = navRequest.nonce;
      setSubView(navRequest.subView);
      if (navRequest.dailyId) {
        setSelectedDailyId(navRequest.dailyId);
        setActiveSubSecIdx(-1);
      }
      if (navRequest.judgmentId) {
        setSelectedJudgeId(navRequest.judgmentId);
      }
      if (navRequest.subView === 'createJudgment' && navRequest.judgeQuery) {
        setJudgeForm((prev) => ({ ...prev, target: navRequest.judgeQuery || '' }));
        setSelectedChartEvidenceId(navRequest.evidenceSnapshotId?.trim() || navRequest.evidenceSummary?.evidenceSnapshotId || null);
        setQuickJudgeTrigger({
          query: navRequest.judgeQuery,
          dimension: navRequest.judgeDimension || undefined,
          nonce: Date.now(),
          ...(navRequest.evidenceSnapshotId ? { evidenceSnapshotId: navRequest.evidenceSnapshotId } : {}),
          ...(navRequest.evidenceSummary ? { evidenceSummary: navRequest.evidenceSummary } : {}),
          ...(navRequest.alertContext ? { alertContext: navRequest.alertContext } : {}),
        });
      }
      if (navRequest.intelRef?.workspaceRoot === intelRoot) {
        if (navRequest.intelRef.date === dailyForm.date) {
          setDailyIntelRef(navRequest.intelRef);
          setIncludeIntelRefInAi(true);
        } else {
          setOtherDayIntel(navRequest.intelRef);
        }
      }
      if (navRequest.macroSummaryDraft && navRequest.macroSummaryDraft.trim()) {
        const draft = navRequest.macroSummaryDraft.trim();
        setDailyForm((prev) => {
          const cur = (prev.macroNotes || '').trim();
          if (cur.includes(draft)) return prev;
          return {
            ...prev,
            macroNotes: cur ? `${cur}\n\n${draft}` : draft,
          };
        });
      }
      onConsumeInitial?.();
      return;
    }
    if (initialDraftNote && initialDraftNote.target === 'judgment') {
      const symLabel = initialDraftNote.symbol || initialDraftNote.symbolName || '';
      const stampedNote = `【盘中闪念 · ${initialDraftNote.tag} · ${quickNoteTime(initialDraftNote.createdAt)}】\n${initialDraftNote.text}`;
      setSubView('createJudgment');
      setJudgeForm((prev) => ({
        ...prev,
        target: symLabel || prev.target,
        conclusion: prev.conclusion ? `${prev.conclusion}\n\n${stampedNote}` : stampedNote,
        tradingStructure: prev.tradingStructure || stampedNote,
      }));
      if (symLabel) {
        setSelectedChartEvidenceId(null);
        setQuickJudgeTrigger({ query: symLabel, nonce: Date.now() });
      }
      onDraftNoteAccepted?.(initialDraftNote.noteId, 'judgment');
      onConsumeInitial?.();
      return;
    }
    if (initialMode === 'createDaily') {
      setSubView('createDaily');
      onConsumeInitial?.();
    } else if (initialMode === 'createJudgment') {
      setSubView('createJudgment');
      if (initialJudgeQuery) {
        setJudgeForm((prev) => ({ ...prev, target: initialJudgeQuery }));
        setSelectedChartEvidenceId(null);
        setQuickJudgeTrigger({ query: initialJudgeQuery, nonce: Date.now() });
      }
      onConsumeInitial?.();
    } else if (initialDailyId) {
      setSubView('daily');
      setSelectedDailyId(initialDailyId);
      setActiveSubSecIdx(-1);
      onConsumeInitial?.();
    } else if (initialJudgmentId) {
      setSubView('judgments');
      setSelectedJudgeId(initialJudgmentId);
      onConsumeInitial?.();
    }
  }, [navRequest, initialDailyId, initialJudgmentId, initialMode, initialJudgeQuery, initialDraftNote, onDraftNoteAccepted, onConsumeInitial]);

  const filteredDaily = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ledger.dailyReviews.filter((d) => {
      if (!q) return true;
      return (
        d.date.includes(q) ||
        d.title.toLowerCase().includes(q) ||
        d.rawMarkdown.toLowerCase().includes(q)
      );
    });
  }, [ledger.dailyReviews, search]);

  const multiTargetGroups = useMemo(
    () => (ledger.targetGroups || []).filter((g) => g.count > 1),
    [ledger.targetGroups]
  );

  const filteredJudgments = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...ledger.judgments].reverse().filter((j) => {
      if (targetFilterKey !== 'ALL' && j.targetKey !== targetFilterKey) return false;
      if (!q) return true;
      return (
        j.recordKey.toLowerCase().includes(q) ||
        j.target.toLowerCase().includes(q) ||
        (j.stockCode || '').includes(q) ||
        (j.stockName || '').toLowerCase().includes(q) ||
        j.rawMarkdown.toLowerCase().includes(q)
      );
    });
  }, [ledger.judgments, search, targetFilterKey]);

  const selectedDaily: DailyReviewEntry | undefined =
    ledger.dailyReviews.find((d) => d.id === selectedDailyId) || filteredDaily[0];

  const selectedJudge: JudgmentEntry | undefined =
    ledger.judgments.find((j) => j.id === selectedJudgeId || j.recordKey === selectedJudgeId) || filteredJudgments[0];

  const selectedTargetGroup = useMemo(() => {
    if (!selectedJudge) return null;
    return (
      (ledger.targetGroups || []).find((g) => g.judgmentIds.includes(selectedJudge.id)) || null
    );
  }, [selectedJudge, ledger.targetGroups]);

  const sameTargetJudgments = useMemo(() => {
    if (!selectedTargetGroup) return [];
    return selectedTargetGroup.judgmentIds
      .map((id) => ledger.judgments.find((j) => j.id === id))
      .filter((x): x is JudgmentEntry => Boolean(x));
  }, [selectedTargetGroup, ledger.judgments]);

  // 为选中的标的研判配对同一编号前缀及同标的历史复盘回填记录
  const pairedBackfills = useMemo(() => {
    if (!selectedJudge) return [];
    const baseKey = selectedJudge.recordKey.replace(/[a-z]+$/i, '');
    const groupBfIds = new Set(selectedTargetGroup?.backfillIds || []);
    return ledger.backfills.filter(
      (b) =>
        b.recordKey === selectedJudge.recordKey ||
        b.recordKey.startsWith(baseKey) ||
        groupBfIds.has(b.id)
    );
  }, [selectedJudge, selectedTargetGroup, ledger.backfills]);

  useEffect(() => {
    if (subView !== 'daily' || !selectedDaily || !onHydrateEntity) return;
    const epochKey = `${workspace.workspaceEpoch ?? ''}:${workspace.loadedAt ?? ''}`;
    if (hydratedDailySidecarRef.current.epochKey !== epochKey) {
      hydratedDailySidecarRef.current = { epochKey, ids: new Set() };
    }
    const targetKey = selectedDaily.id || selectedDaily.date;
    if (!targetKey) return;
    const needsBody = Boolean(
      selectedDaily.detailOmitted || selectedDaily.rawContentOmitted || !selectedDaily.rawMarkdown
    );
    const needsSidecar =
      selectedDaily.structuredSidecar === undefined && !hydratedDailySidecarRef.current.ids.has(targetKey);
    if (needsBody || needsSidecar) {
      hydratedDailySidecarRef.current.ids.add(targetKey);
      void onHydrateEntity('dailyReview', targetKey);
    }
  }, [
    subView,
    selectedDaily?.id,
    selectedDaily?.date,
    selectedDaily?.detailOmitted,
    selectedDaily?.rawContentOmitted,
    selectedDaily?.rawMarkdown,
    selectedDaily?.structuredSidecar,
    workspace.workspaceEpoch,
    workspace.loadedAt,
    onHydrateEntity,
  ]);

  // 探测当前选中复盘日是否已有配对黑底晚间看板，用于按钮高亮状态
  useEffect(() => {
    if (subView !== 'daily' || !selectedDaily?.date) {
      setPairedEveningMeta(null);
      return;
    }
    const targetDate = selectedDaily.date;
    let alive = true;
    const ctrl = new AbortController();
    api
      .getEveningBoard(targetDate, undefined, ctrl.signal)
      .then((res) => {
        if (!alive) return;
        const cardCount = Array.isArray(res?.eventCards) ? res.eventCards.length : 0;
        const radarCount = Array.isArray(res?.heatDivergenceRadar) ? res.heatDivergenceRadar.length : 0;
        setPairedEveningMeta({
          date: targetDate,
          exists: Boolean(res?.ok && (cardCount > 0 || radarCount > 0)),
          llmGenerated: Boolean((res?.llmDistilled ?? res?.llmGenerated) && cardCount > 0),
          cardCount,
          radarCount,
        });
      })
      .catch(() => {
        if (alive) setPairedEveningMeta(null);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [subView, selectedDaily?.date]);

  useEffect(() => {
    if (subView !== 'judgments' || !selectedJudge || !onHydrateEntity) return;
    if (selectedJudge.detailOmitted || selectedJudge.rawContentOmitted || !selectedJudge.rawMarkdown) {
      void onHydrateEntity('judgment', selectedJudge.id);
    }
    for (const bf of pairedBackfills) {
      if (bf.detailOmitted || bf.rawContentOmitted || !bf.rawMarkdown) {
        void onHydrateEntity('backfill', bf.id);
      }
    }
    for (const item of sameTargetJudgments) {
      if (item.id !== selectedJudge.id && item.detailOmitted) {
        void onHydrateEntity('judgment', item.id);
      }
    }
  }, [
    subView,
    selectedJudge?.id,
    selectedJudge?.detailOmitted,
    selectedJudge?.rawContentOmitted,
    selectedJudge?.rawMarkdown,
    pairedBackfills,
    sameTargetJudgments,
    onHydrateEntity,
  ]);

  useEffect(() => {
    if (workspace.mode !== 'index' || !onEnsureFullWorkspace) return;
    if (subView === 'createDaily' || subView === 'createJudgment' || search.trim().length >= 1) {
      void onEnsureFullWorkspace();
    }
  }, [workspace.mode, subView, search, onEnsureFullWorkspace]);

  const jumpToJudgment = (id: string) => {
    setSubView('judgments');
    setSelectedJudgeId(id);
    if (judgeDetailRef.current) {
      judgeDetailRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const scoreTextColor = (score: number | null) => {
    if (score === null) return 'var(--text-muted)';
    if (score >= 6.5) return 'var(--emerald)';
    if (score >= 5.0) return 'var(--amber)';
    return 'var(--crimson)';
  };

  const scoreDotClass = (score: number | null) => {
    if (score === null) return 'cockpit-dot-muted';
    if (score >= 6.5) return 'cockpit-dot-emerald';
    if (score >= 5.0) return 'cockpit-dot-amber';
    return 'cockpit-dot-crimson';
  };

  const activeFilterStyle: React.CSSProperties = {
    borderColor: 'var(--navy)',
    background: 'var(--navy-soft)',
    color: 'var(--navy)',
    fontWeight: 600,
  };

  // 证据核验器动作
  const handleLoadEvidenceSample = async (fileName: string) => {
    try {
      const res = await api.getEvidenceFile(fileName);
      loadEvidence(res.data, res.check);
      setLiveMarketPacket(null);
      onToast(t(`已加载证据表：${fileName}`, `Loaded evidence file: ${fileName}`), 'success');
    } catch (err: any) {
      onToast(t(`加载失败：${err.message}`, `Load failed: ${err.message}`), 'error');
    }
  };

  const handleRunEvidenceCheck = async () => {
    setCheckingEvidence(true);
    try {
      const res = await api.checkEvidence(evidenceRecord);
      setEvidenceCheck(res, evidenceRecord);
    } catch (err: any) {
      onToast(t(`核验异常：${err.message}`, `Verification error: ${err.message}`), 'error');
    } finally {
      setCheckingEvidence(false);
    }
  };

  const handleSaveEvidenceFile = async () => {
    try {
      const fileName = `${evidenceRecord.review_date || todayISO()}_复盘证据.json`;
      const res = await api.saveEvidence(fileName, evidenceRecord);
      setEvidenceCheck(res.check, evidenceRecord);
      onToast(t(`核验通过并已保存至日度复盘工作台：${res.fileName}`, `Verified & saved to daily review workspace: ${res.fileName}`), 'success');
    } catch (err: any) {
      onToast(t(`保存证据表失败：${err.message || String(err)}`, `Failed to save evidence file: ${err.message || String(err)}`), 'error');
    }
  };

  const updateFact = (idx: number, patch: Partial<EvidenceFact>) => {
    setEvidenceRecord((prev) => ({
      ...prev,
      facts: prev.facts.map((f, i) => (i === idx ? { ...f, ...patch } : f)),
    }));
  };

  const addFactRow = () => {
    const ids = new Set(evidenceRecord.facts.map((fact) => fact.id));
    let nextNum = 1;
    while (ids.has(`E${String(nextNum).padStart(2, '0')}`)) nextNum++;
    setEvidenceRecord((prev) => ({
      ...prev,
      facts: [
        ...prev.facts,
        {
          id: `E${String(nextNum).padStart(2, '0')}`,
          metric: '',
          date: prev.review_date || todayISO(),
          kind: 'same_day',
          state: 'observed',
          value: null,
          unit: '',
          scope: '',
          source: '',
          chain: '',
          available_at: null,
        },
      ],
    }));
  };

  const toggleHighFreqAdjustment = (cardId: string) => {
    setDailyForm((prev) => {
      const exists = prev.credibilityAdjustments.some((x) => x.cardId === cardId);
      if (exists) {
        return {
          ...prev,
          credibilityAdjustments: prev.credibilityAdjustments.filter((x) => x.cardId !== cardId),
        };
      }
      return {
        ...prev,
        credibilityAdjustments: [...prev.credibilityAdjustments, { cardId, delta: 0, reason: '' }],
      };
    });
  };

  return (
    <div className="page-viewport">
      {/* 顶部子模式切换栏 */}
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
            className={`seg-tab ${subView === 'createDaily' ? 'active' : ''}`}
            onClick={() => setSubView('createDaily')}
          >
            <ClipboardCheck size={14} /> {t('录入日度复盘', 'Log Daily Review')}
            {dailyIntelRef && <span className="cockpit-dot cockpit-dot-teal" style={{ marginLeft: 4 }} title={t('已挂载今日情报参考材料', 'Today intel reference attached')} />}
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'createJudgment' ? 'active' : ''}`}
            onClick={() => setSubView('createJudgment')}
          >
            <FilePlus2 size={14} /> {t('发起标的研判', 'New Thesis')} ({ledger.stats.nextJudgmentKey})
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'daily' ? 'active' : ''}`}
            onClick={() => setSubView('daily')}
          >
            <Calendar size={14} /> {t('每日复盘', 'Daily Reviews')} ({ledger.stats.dailyReviewCount})
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'judgments' ? 'active' : ''}`}
            onClick={() => setSubView('judgments')}
          >
            <Target size={14} /> {t('标的研判', 'Stock Theses')} ({ledger.stats.judgmentCount})
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'tracker' ? 'active' : ''}`}
            onClick={() => setSubView('tracker')}
          >
            <BarChart3 size={14} /> {t('T+N 追踪 & 否决池', 'T+N Tracker & Vetos')}
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'anchors' ? 'active' : ''}`}
            onClick={() => setSubView('anchors')}
          >
            <ShieldCheck size={14} /> {t('观察锚核验', 'Anchor Inbox')}
          </button>
          <button
            type="button"
            className={`seg-tab ${subView === 'periodic' ? 'active' : ''}`}
            onClick={() => setSubView('periodic')}
          >
            <CalendarRange size={14} /> {t('周报 / 月报聚合', 'Weekly / Monthly')}
          </button>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }} onClick={() => window.print()} title={t('打印当前研报/复盘导出 PDF', 'Print / Export PDF')}>
          <Printer size={13} /> {t('打印 PDF', 'Print PDF')}
        </button>

        <div style={{ fontSize: 12, color: 'var(--text-muted)', minWidth: 0 }}>
          {t('框架增订：①宏观必查 · ②日内分时 · ③涨停穷举 · ④双线分治 · ⑤龙虎榜10日池 · ⑥评分校准', 'Framework Addenda: ①Macro Check · ②Intraday Tape · ③Limit-Up Sweep · ④Dual-Track Split · ⑤10D Dragon-Tiger · ⑥Score Calibration')}
        </div>
      </div>

      {/* 子视图 1：每日 A 股复盘精读 */}
      {subView === 'daily' && (
        <div className="split-workbench">
          <div className="list-pane">
            <div className="list-pane-header">
              <div style={{ position: 'relative' }}>
                <Search size={14} color="var(--text-muted)" style={{ position: 'absolute', left: 10, top: 10 }} />
                <input
                  className="input"
                  style={{ paddingLeft: 30 }}
                  placeholder={t('搜日期、板块、标的、关键词...', 'Search date, sector, stock, keyword...')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('按交易日倒序 · 共 ', 'Latest first · ')}<strong className="num">{filteredDaily.length}</strong>{t(' 个复盘日', ' daily reviews')}
              </div>
            </div>
            <div className="list-pane-scroll">
              {filteredDaily.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  className={`list-card ${selectedDaily?.id === d.id ? 'selected-amber' : ''}`}
                  onClick={() => {
                    setSelectedDailyId(d.id);
                    setActiveSubSecIdx(-1);
                  }}
                >
                  <div className="list-card-top">
                    <span className="cockpit-feed-id" style={{ color: 'var(--amber)' }}>{d.date}</span>
                    {d.score !== null && (
                      <span
                        className="cockpit-status mono num"
                        style={{ fontSize: 11.5, color: scoreTextColor(d.score) }}
                      >
                        <span className={`cockpit-dot ${scoreDotClass(d.score)}`} />
                        {d.score} / 10
                      </span>
                    )}
                  </div>
                  <div className="list-card-title">{d.title}</div>
                  <div className="list-card-sub">
                    <span>{d.subsectionsCount ?? d.subsections.length} {t('模块', 'sections')}</span>
                    {(d.anchorChecksCount ?? d.anchorChecks.length) > 0 && (
                      <span>· {t('核对', 'Checked')} {d.anchorChecksCount ?? d.anchorChecks.length} {t('锚', 'anchors')}</span>
                    )}
                    {(d.credibilityEntriesCount ?? d.credibilityEntries.length) > 0 && (
                      <span>· {t('高频卡', 'Core cards')} {d.credibilityEntriesCount ?? d.credibilityEntries.length}</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div
            className="detail-pane"
            style={
              dailyViewMode === 'visual' && selectedDaily
                ? { padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }
                : undefined
            }
          >
            {!selectedDaily ? (
              <div className="empty-state">{t('请选择左侧交易日复盘记录', 'Select a daily review from the left list')}</div>
            ) : dailyViewMode === 'visual' ? (
              <>
                <div
                  style={{
                    padding: '9px 18px',
                    background: 'var(--bg-elev)',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    flexWrap: 'wrap',
                    flexShrink: 0,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <div className="seg-tabs">
                      <button
                        type="button"
                        className="seg-tab active"
                        onClick={() => setDailyViewMode('visual')}
                      >
                        <LayoutGrid size={13} /> {t('可视化研报视图', 'Visual Report View')}
                      </button>
                      <button
                        type="button"
                        className="seg-tab"
                        onClick={() => setDailyViewMode('structured')}
                      >
                        <FileCode2 size={13} /> {t('原文分节视图', 'Structured Source View')}
                      </button>
                    </div>
                    <span className="cockpit-meta-sep" aria-hidden="true" />
                    <span className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--amber)' }}>
                      {selectedDaily.date}
                    </span>
                    {selectedDaily.score !== null && (
                      <>
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span
                          className="cockpit-status mono num"
                          style={{ fontSize: 12, color: scoreTextColor(selectedDaily.score) }}
                        >
                          <span className={`cockpit-dot ${scoreDotClass(selectedDaily.score)}`} />
                          {t('评分', 'Score')} {selectedDaily.score} / 10
                        </span>
                      </>
                    )}
                  </div>

                  <div className="cockpit-actions">
                    {onOpenEveningBoard && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{
                          background: pairedEveningMeta?.exists ? 'var(--amber-soft)' : 'var(--bg-soft)',
                          color: pairedEveningMeta?.exists ? 'var(--amber)' : 'var(--text-secondary)',
                          borderColor: pairedEveningMeta?.exists
                            ? 'color-mix(in srgb, var(--amber) 55%, var(--border-strong))'
                            : 'var(--border-strong)',
                          fontWeight: 600,
                        }}
                        onClick={() => onOpenEveningBoard(selectedDaily.date)}
                        title={t(`跳转至情报中心查看 ${selectedDaily.date} 配对黑底晚间调研定价看板`, `Open paired evening board for ${selectedDaily.date} in Intel Hub`)}
                      >
                        <Moon size={12} />
                        {t('查看配对黑底晚间看板', 'Paired Evening Board')}
                        {pairedEveningMeta?.date === selectedDaily.date && pairedEveningMeta.exists && (
                          <span className="mono" style={{ fontSize: 12, opacity: 0.92 }}>
                            ({pairedEveningMeta.llmGenerated ? t(`${pairedEveningMeta.cardCount}卡`, `${pairedEveningMeta.cardCount} cards`) : t('雷达就绪', 'Radar Ready')})
                          </span>
                        )}
                      </button>
                    )}
                    <div className="cockpit-action-group">
                      <a
                        className="cockpit-seg-btn"
                        style={{ textDecoration: 'none' }}
                        href={`/api/daily-review/html?id=${encodeURIComponent(selectedDaily.id)}&theme=${theme}&uiTheme=${encodeURIComponent(activeUiTheme)}`}
                        target="_blank"
                        rel="noreferrer"
                        title={t('在浏览器新标签页打开完整研报，支持一键打印/存 PDF', 'Open full report in a new browser tab for one-click print / PDF')}
                      >
                        <ExternalLink size={12} /> {t('新标签页打开 HTML', 'Open HTML in New Tab')}
                      </a>
                      <button
                        type="button"
                        className="cockpit-seg-btn"
                        disabled={savingHtml}
                        onClick={() => handleSaveArchivedHtml(selectedDaily.id)}
                        title={t('保存到本地项目目录 复盘简报HTML/', 'Save to local project folder 复盘简报HTML/')}
                      >
                        <FolderDown size={12} /> {savingHtml ? t('保存中...', 'Saving...') : t('存至本地文件夹', 'Save to Local Folder')}
                      </button>
                    </div>
                    <a
                      className="btn btn-primary btn-sm"
                      style={{ textDecoration: 'none' }}
                      href={`/api/daily-review/html?id=${encodeURIComponent(selectedDaily.id)}&download=1&theme=${theme}&uiTheme=${encodeURIComponent(activeUiTheme)}`}
                      download={`${selectedDaily.date}_A股复盘研报.html`}
                      title={t('下载零外链单文件 .html，可直接发微信/飞书/邮件', 'Download self-contained standalone .html file for sharing')}
                    >
                      <Download size={13} /> {t('下载独立 HTML 分享', 'Download Standalone HTML')}
                    </a>
                  </div>
                </div>

                <iframe
                  ref={dailyIframeRef}
                  sandbox="allow-scripts allow-modals allow-popups allow-popups-to-escape-sandbox"
                  key={`${selectedDaily.id}-${theme}-${activeUiTheme}-${workspace.loadedAt}`}
                  title={t(`${selectedDaily.date} 每日复盘可视化研报`, `${selectedDaily.date} Daily Review Visual Report`)}
                  src={`/api/daily-review/html?id=${encodeURIComponent(selectedDaily.id)}&embedded=1&theme=${theme}&uiTheme=${encodeURIComponent(activeUiTheme)}&v=${encodeURIComponent(workspace.loadedAt)}`}
                  style={{ flex: 1, width: '100%', minHeight: 0, border: 'none', background: 'var(--bg)' }}
                />
              </>
            ) : (
              <div className="detail-centered-doc">
                <div className="cockpit-sheet" style={{ marginBottom: 14 }}>
                  <div className="panel-pad">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ flex: 1, minWidth: 'min(100%, 240px)' }}>
                        <div className="cockpit-meta-strip" style={{ marginBottom: 8, gap: '6px 10px' }}>
                          <span className="mono" style={{ fontWeight: 700, color: 'var(--amber)', fontSize: 12 }}>
                            {selectedDaily.date}
                          </span>
                          {selectedDaily.score !== null && (
                            <>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span
                                className="cockpit-status mono num"
                                style={{ fontSize: 12, color: scoreTextColor(selectedDaily.score) }}
                              >
                                <span className={`cockpit-dot ${scoreDotClass(selectedDaily.score)}`} />
                                {t('大盘评分', 'Market Score')} {selectedDaily.score} / 10
                              </span>
                            </>
                          )}
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span className="mono" style={{ fontSize: 11.5 }}>{t('行', 'Lines')} L{selectedDaily.startLine}–L{selectedDaily.endLine}</span>
                        </div>
                        <h2 className="cockpit-title" style={{ margin: '0 0 6px', fontSize: 18, lineHeight: 1.4 }}>{selectedDaily.title}</h2>
                        {selectedDaily.marketState && (
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 6 }}>
                            <strong>{t('市场状态：', 'Market Regime: ')}</strong>
                            <CardLinkText text={selectedDaily.marketState} onOpenEntity={onOpenEntity} />
                          </div>
                        )}
                      </div>
                      <div className="cockpit-actions">
                        {onOpenEveningBoard && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{
                              background: pairedEveningMeta?.exists ? 'var(--amber-soft)' : 'var(--bg-soft)',
                              color: pairedEveningMeta?.exists ? 'var(--amber)' : 'var(--text-secondary)',
                              borderColor: pairedEveningMeta?.exists
                                ? 'color-mix(in srgb, var(--amber) 55%, var(--border-strong))'
                                : 'var(--border-strong)',
                              fontWeight: 600,
                            }}
                            onClick={() => onOpenEveningBoard(selectedDaily.date)}
                            title={t(`跳转至情报中心查看 ${selectedDaily.date} 配对黑底晚间调研定价看板`, `Open paired evening board for ${selectedDaily.date} in Intel Hub`)}
                          >
                            <Moon size={12} />
                            {t('查看配对黑底晚间看板', 'Paired Evening Board')}
                          </button>
                        )}
                        <a
                          className="btn btn-sm"
                          style={{ textDecoration: 'none' }}
                          href={`/api/daily-review/html?id=${encodeURIComponent(selectedDaily.id)}&download=1&theme=${theme}&uiTheme=${encodeURIComponent(activeUiTheme)}`}
                          download={`${selectedDaily.date}_A股复盘研报.html`}
                        >
                          <Download size={13} /> {t('下载 HTML', 'Download HTML')}
                        </a>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => setDailyViewMode('visual')}>
                          <LayoutGrid size={13} /> {t('切回可视化研报', 'Switch to Visual Report')}
                        </button>
                      </div>
                    </div>

                    {/* Wave 3 原生 2×2 五信号决策坐标条（与白底 HTML 保持口径一致；历史无 Sidecar 自动降级） */}
                    {(() => {
                      const { coords, isLegacyFallback } = deriveMarkdownDecisionCoords(selectedDaily);
                      const td = coords.tempDual || {};
                      const ns = coords.nodeStage || {};
                      const sc = coords.structureConflict || {};
                      const ab = coords.actionBoundary || {};
                      const showBottomSoil = Boolean(
                        td.showBottomSoilBadge ||
                          (td.marketTempT != null && td.marketTempT < 35) ||
                          /主跌|退潮|冰点/.test(String(ns.node || ''))
                      );
                      return (
                        <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              marginBottom: 8,
                              fontSize: 12.5,
                              color: 'var(--text-muted)',
                            }}
                          >
                            <span style={{ fontWeight: 700, color: 'var(--navy)' }}>
                              {t('2×2 五信号决策坐标条（短线情绪 / 全A温度T · 10态节点 · 三通道结构矛盾 · 观察边界）', '2×2 Five-Signal Decision Coords (Short-Term / All-A Temp T · 10-State Node · 3-Channel Structure · Guardrails)')}
                            </span>
                            <span className="mono" style={{ fontSize: 12 }}>
                              {isLegacyFallback ? t('历史旧口径自动降级', 'Legacy Auto-Fallback') : t('Sidecar v2.0 同步口径', 'Sidecar v2.0 Synced')}
                            </span>
                          </div>
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                              gap: 8,
                            }}
                          >
                            {/* 坐标 1：温度双针 (+低温底部5条件土壤角标) */}
                            <div
                              style={{
                                padding: '9px 11px',
                                borderRadius: 7,
                                border: '1px solid var(--border)',
                                background: 'var(--bg-soft)',
                              }}
                            >
                              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>
                                {t('坐标 1 · 温度双针', 'Coord 1 · Dual Temperature')}
                              </div>
                              <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
                                <span className="mono" style={{ fontSize: 14, fontWeight: 800, color: 'var(--crimson)' }}>
                                  {td.shortTermScore != null ? `${td.shortTermScore}` : '--'}
                                  <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', marginLeft: 3 }}>
                                    {td.shortTermLabel || t('短线情绪', 'Short-Term')}
                                  </span>
                                </span>
                                <span style={{ color: 'var(--border-strong)' }}>|</span>
                                <span className="mono" style={{ fontSize: 14, fontWeight: 800, color: 'var(--navy)' }}>
                                  {td.marketTempT != null ? `${td.marketTempT}°` : '--'}
                                  <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', marginLeft: 3 }}>
                                    {td.marketTempLabel || t('全A温度 T', 'All-A Temp T')}
                                  </span>
                                </span>
                              </div>
                              {showBottomSoil && (
                                <div
                                  className="mono"
                                  style={{
                                    marginTop: 5,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 5,
                                    padding: '2px 7px',
                                    borderRadius: 4,
                                    background: 'var(--amber-soft)',
                                    color: 'var(--amber)',
                                    fontSize: 12,
                                    fontWeight: 700,
                                  }}
                                >
                                  {t('底部5条件土壤：', 'Bottom 5-Cond Soil: ')}
                                  {td.bottomSoilScore != null ? `${td.bottomSoilScore}/100` : t('低温待核', 'Low-Temp Check')}
                                  {td.bottomTriggerPassed != null
                                    ? t(` · ${td.bottomTriggerPassed}/${td.bottomTriggerTotal || 5} 满足`, ` · ${td.bottomTriggerPassed}/${td.bottomTriggerTotal || 5} met`)
                                    : ''}
                                </div>
                              )}
                              {!showBottomSoil && td.note && (
                                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>{td.note}</div>
                              )}
                            </div>

                            {/* 坐标 2：节点定位 */}
                            <div
                              style={{
                                padding: '9px 11px',
                                borderRadius: 7,
                                border: '1px solid var(--border)',
                                background: 'var(--bg-soft)',
                              }}
                            >
                              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>
                                {t('坐标 2 · 节点定位', 'Coord 2 · Cycle Node')}
                              </div>
                              <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)' }}>
                                {ns.node || t('常态观察', 'Normal Watch')}
                              </div>
                              <div className="mono" style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 4, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                                <span>
                                  {t('高度：', 'Height: ')}{ns.maxBoardTransition || (ns.maxBoard != null ? t(`${ns.maxBoard}板`, `${ns.maxBoard}B`) : '--')}
                                </span>
                                {ns.yestZtPremiumPct != null && (
                                  <span>
                                    {t('昨涨停溢价', 'Prev LU Prem')} {ns.yestZtPremiumPct > 0 ? '+' : ''}
                                    {ns.yestZtPremiumPct}%
                                  </span>
                                )}
                                {ns.sealRatePct != null && <span>{t('封板率', 'Seal Rate')} {ns.sealRatePct}%</span>}
                              </div>
                            </div>

                            {/* 坐标 3：结构矛盾 */}
                            <div
                              style={{
                                padding: '9px 11px',
                                borderRadius: 7,
                                border: '1px solid var(--border)',
                                background: 'var(--bg-soft)',
                              }}
                            >
                              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>
                                {t('坐标 3 · 结构矛盾（三通道口径）', 'Coord 3 · Structure Conflict (3-Channel)')}
                              </div>
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 3 }}>
                                {sc.threeChannelStatus && (
                                  <span className="badge badge-navy" style={{ fontSize: 12 }}>
                                    {sc.threeChannelStatus}
                                  </span>
                                )}
                                {(sc.mainlineThemes || []).slice(0, 2).map((th) => (
                                  <span key={`m-${th}`} className="badge badge-emerald" style={{ fontSize: 12 }}>
                                    {t('主线:', 'Main:')}{th}
                                  </span>
                                ))}
                                {(sc.divergentThemes || []).slice(0, 2).map((th) => (
                                  <span key={`d-${th}`} className="badge badge-amber" style={{ fontSize: 12 }}>
                                    {t('分化:', 'Split:')}{th}
                                  </span>
                                ))}
                                {(sc.collapsedThemes || []).slice(0, 1).map((th) => (
                                  <span key={`c-${th}`} className="badge badge-crimson" style={{ fontSize: 12 }}>
                                    {t('崩塌:', 'Fade:')}{th}
                                  </span>
                                ))}
                              </div>
                              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                                {sc.focusConflict || sc.summary || t('参见第三/五节主线与退潮拆分', 'See Sections 3 & 5 for mainline vs fade split')}
                              </div>
                            </div>

                            {/* 坐标 4：观察边界 */}
                            <div
                              style={{
                                padding: '9px 11px',
                                borderRadius: 7,
                                border: '1px solid var(--border)',
                                background: 'var(--bg-soft)',
                              }}
                            >
                              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>
                                {t('坐标 4 · 观察边界（条件仓位 & 新老仓双轨）', 'Coord 4 · Action Guardrails (Conditional Sizing & Dual Track)')}
                              </div>
                              <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--teal)' }}>
                                {ab.exposureGridSummary || (ab.maxPositionPct != null ? t(`观察上限 ${ab.maxPositionPct}%`, `Cap ≤ ${ab.maxPositionPct}%`) : t('严格条件化观察', 'Strict Conditional Watch'))}
                              </div>
                              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 3, lineHeight: 1.45 }}>
                                {ab.existingPositionDefense && <div>{t('老仓防守：', 'Hold Defense: ')}{ab.existingPositionDefense}</div>}
                                {ab.newObservationGuard && <div>{t('新观察线：', 'New Entry Guard: ')}{ab.newObservationGuard}</div>}
                                {!ab.existingPositionDefense && !ab.newObservationGuard && (ab.note || t('严守不追高与失效防守锚', 'No chasing; respect invalidation defense anchors'))}
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })()}

                    {/* 十节快速切换条 */}
                    {selectedDaily.subsections.length > 0 && (
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{
                            padding: '2px 8px',
                            fontSize: 11.5,
                            borderRadius: 4,
                            ...(activeSubSecIdx === -1 ? activeFilterStyle : {}),
                          }}
                          onClick={() => setActiveSubSecIdx(-1)}
                        >
                          {t('展开全部', 'Expand All')} ({selectedDaily.subsections.length})
                        </button>
                        {selectedDaily.subsections.map((s, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className="btn btn-sm"
                            style={{
                              padding: '2px 8px',
                              fontSize: 11.5,
                              borderRadius: 4,
                              ...(activeSubSecIdx === idx ? activeFilterStyle : {}),
                            }}
                            onClick={() => setActiveSubSecIdx(idx)}
                          >
                            {s.title.slice(0, 14)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* 分节渲染 */}
                {selectedDaily.subsections.length === 0 ? (
                  <div className="panel panel-pad">
                    <MarkdownBlock content={selectedDaily.rawMarkdown} onOpenEntity={onOpenEntity} />
                  </div>
                ) : (
                  selectedDaily.subsections.map((sub, idx) => {
                    if (activeSubSecIdx !== -1 && activeSubSecIdx !== idx) return null;
                    return (
                      <div key={idx} className="panel panel-pad" style={{ marginBottom: 12 }}>
                        <h3 style={{ margin: '0 0 10px', fontSize: 15, color: 'var(--navy)', borderBottom: '1px solid var(--border)', paddingBottom: 6 }}>
                          {sub.title}
                        </h3>
                        <MarkdownBlock content={sub.content} onOpenEntity={onOpenEntity} />
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 子视图 2：标的研判与复盘回填 */}
      {subView === 'judgments' && (
        <div className="split-workbench">
          <div className="list-pane">
            <div className="list-pane-header">
              <div style={{ position: 'relative' }}>
                <Search size={14} color="var(--text-muted)" style={{ position: 'absolute', left: 10, top: 10 }} />
                <input
                  className="input"
                  style={{ paddingLeft: 30 }}
                  placeholder={t('搜编号(#001)、标的(东山/立讯)...', 'Search ID (#001), stock...')}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t(`按最新倒序 · 研判 ${filteredJudgments.length} 条 · 配套回填 ${ledger.stats.backfillCount} 条`, `Latest first · ${filteredJudgments.length} theses · ${ledger.stats.backfillCount} backfills`)}
              </div>
              {multiTargetGroups.length > 0 && (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', maxHeight: 132, overflowY: 'auto' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{
                      padding: '2px 7px',
                      fontSize: 11,
                      borderRadius: 4,
                      ...(targetFilterKey === 'ALL' ? activeFilterStyle : {}),
                    }}
                    onClick={() => setTargetFilterKey('ALL')}
                  >
                    {t('全部', 'All')}
                  </button>
                  {multiTargetGroups.map((g) => (
                    <button
                      key={g.targetKey}
                      type="button"
                      className="btn btn-sm"
                      style={{
                        padding: '2px 7px',
                        fontSize: 11,
                        borderRadius: 4,
                        ...(targetFilterKey === g.targetKey ? activeFilterStyle : {}),
                      }}
                      onClick={() => {
                        setTargetFilterKey(g.targetKey);
                        const latestId = g.judgmentIds[g.judgmentIds.length - 1];
                        if (latestId) setSelectedJudgeId(latestId);
                      }}
                    >
                      {g.stockName || g.displayName} ({g.count})
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="list-pane-scroll">
              {filteredJudgments.map((j) => (
                <button
                  key={j.id}
                  type="button"
                  className={`list-card ${selectedJudge?.id === j.id ? 'selected-amber' : ''}`}
                  onClick={() => {
                    setSelectedJudgeId(j.id);
                    judgeDetailRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                >
                  <div className="list-card-top">
                    <span className="cockpit-feed-id" style={{ color: 'var(--amber)' }}>{j.recordKey}</span>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      {(j.sameTargetCount || 0) > 1 && (
                        <span className="mono num" style={{ fontSize: 10.5, color: 'var(--navy)' }}>
                          {t('历次', 'Runs')} {j.sameTargetCount}
                        </span>
                      )}
                      {j.isLegacyRef && <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{t('旧库引', 'Legacy Ref')}</span>}
                      {j.score !== null && (
                        <span
                          className="cockpit-status mono num"
                          style={{ fontSize: 11.5, color: scoreTextColor(j.score) }}
                        >
                          <span className={`cockpit-dot ${scoreDotClass(j.score)}`} />
                          {j.score}/10
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="list-card-title">{j.target}</div>
                  <div className="list-card-sub">
                    <span className="mono">{j.date || t('历史记录', 'Archive')}</span>
                    {(j.hypothesesCount ?? j.hypotheses.length) > 0 && (
                      <span>· {t('假设', 'Hypotheses')} {j.hypothesesCount ?? j.hypotheses.length} {t('条', '')}</span>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="detail-pane" ref={judgeDetailRef}>
            {selectedJudge && (
              <div className="detail-canvas">
                <div className="cockpit-sheet" style={{ marginBottom: 14 }}>
                  <div className="panel-pad">
                    <div className="cockpit-meta-strip" style={{ marginBottom: 8, gap: '6px 10px' }}>
                      <span className="mono" style={{ fontWeight: 700, color: 'var(--amber)', fontSize: 12 }}>
                        {selectedJudge.recordKey}
                      </span>
                      {selectedJudge.date && (
                        <>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span className="mono" style={{ fontSize: 11.5 }}>{selectedJudge.date}</span>
                        </>
                      )}
                      {selectedJudge.score !== null && (
                        <>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span
                            className="cockpit-status mono num"
                            style={{ fontSize: 12, color: scoreTextColor(selectedJudge.score) }}
                          >
                            <span className={`cockpit-dot ${scoreDotClass(selectedJudge.score)}`} />
                            {t('评分', 'Score')} {selectedJudge.score} / 10
                          </span>
                        </>
                      )}
                      {selectedTargetGroup && selectedTargetGroup.count > 1 && (
                        <>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span style={{ fontSize: 11.5, color: 'var(--navy)', fontWeight: 600 }}>
                            {t(`同标的历次研判共 ${selectedTargetGroup.count} 次`, `${selectedTargetGroup.count} theses on this stock`)}
                          </span>
                        </>
                      )}
                      {selectedJudge.isLegacyRef && (
                        <>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span className="cockpit-status cockpit-status-violet" style={{ fontSize: 11.5 }}>
                            <span className="cockpit-dot cockpit-dot-violet" />
                            {t('声明含穿透三部曲旧库编号（非现行同号）', 'Contains legacy trilogy card IDs (not current numbering)')}
                          </span>
                        </>
                      )}
                    </div>
                    <h2 className="cockpit-title" style={{ margin: '0 0 8px', fontSize: 18.5 }}>{selectedJudge.target}</h2>
                    {selectedJudge.conclusion && (
                      <div className="field-block field-block-thesis" style={{ marginBottom: 0 }}>
                        <div className="field-block-label">{t('一句话结论', 'One-Line Conclusion')}</div>
                        <CardLinkText text={selectedJudge.conclusion} onOpenEntity={onOpenEntity} />
                      </div>
                    )}
                    {selectedJudge.evidenceSnapshotId && (
                      <JudgmentChartEvidence key={selectedJudge.evidenceSnapshotId} snapshotId={selectedJudge.evidenceSnapshotId} />
                    )}
                  </div>
                </div>

                {/* 宽屏双栏：左侧完整档案 + 复盘回填，右侧同标的演变 + 关键假设清单 */}
                <div className="detail-two-col">
                  <div className="detail-main-col">
                    <div className="panel panel-pad" style={{ marginBottom: pairedBackfills.length > 0 ? 14 : 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>{t('研判正文完整档案', 'Full Thesis Archive')}</div>
                      <MarkdownBlock content={selectedJudge.rawMarkdown} onOpenEntity={onOpenEntity} />
                    </div>

                    {/* 自动配对的复盘回填记录 */}
                    {pairedBackfills.length > 0 && (
                      <div className="panel panel-pad">
                        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12, color: 'var(--teal)' }}>
                          {t(`关联复盘回填记录（${pairedBackfills.length} 条）`, `Linked Review Backfills (${pairedBackfills.length})`)}
                        </div>
                        {pairedBackfills.map((bf) => (
                          <div key={bf.id} className="field-block" style={{ marginBottom: 12 }}>
                            <div className="cockpit-meta-strip" style={{ marginBottom: 6, gap: '4px 9px' }}>
                              <span className="mono" style={{ fontWeight: 700, color: 'var(--teal)', fontSize: 11.5 }}>{bf.recordKey}</span>
                              {bf.date && (
                                <>
                                  <span className="cockpit-meta-sep" aria-hidden="true" />
                                  <span className="mono" style={{ fontSize: 11.5 }}>{bf.date}</span>
                                </>
                              )}
                              {bf.isPostHoc && (
                                <>
                                  <span className="cockpit-meta-sep" aria-hidden="true" />
                                  <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11.5 }}>
                                    <span className="cockpit-dot cockpit-dot-amber" />
                                    {t('事后复盘（无事前基准，不调可信度）', 'Post-hoc review (no prior baseline; credibility unchanged)')}
                                  </span>
                                </>
                              )}
                            </div>
                            <MarkdownBlock content={bf.rawMarkdown} onOpenEntity={onOpenEntity} />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="detail-side-col">
                {/* 同标的历次研判成果与评分演变（平铺发丝线，取消渐变与嵌套圆角小卡） */}
                {selectedTargetGroup && (sameTargetJudgments.length > 1 || selectedTargetGroup.dailyMentions.length > 0) && (
                  <section className="cockpit-sheet" style={{ marginBottom: 14 }}>
                    <div className="cockpit-sheet-head">
                      <div className="cockpit-sheet-title-group">
                        <span className="cockpit-sheet-title" style={{ fontSize: 13.5 }}>
                          <History size={14} color="var(--navy)" />
                          {t(`同标的历次研判成果 · ${selectedTargetGroup.displayName}（共 ${sameTargetJudgments.length} 次）`, `Thesis History · ${selectedTargetGroup.displayName} (${sameTargetJudgments.length})`)}
                        </span>
                      </div>
                      {selectedTargetGroup.scoreSeries.length > 1 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, flexWrap: 'wrap' }}>
                          <span style={{ color: 'var(--text-muted)' }}>{t('评分演变：', 'Score Trend: ')}</span>
                          {selectedTargetGroup.scoreSeries.map((pt, idx) => (
                            <React.Fragment key={pt.id}>
                              <button
                                type="button"
                                className="cockpit-inline-trigger mono num"
                                style={{
                                  fontSize: 11.5,
                                  fontWeight: pt.id === selectedJudge.id ? 700 : 600,
                                  color: pt.id === selectedJudge.id ? 'var(--amber)' : scoreTextColor(pt.score),
                                }}
                                onClick={() => jumpToJudgment(pt.id)}
                                title={t(`点击跳转查看 ${pt.recordKey} (${pt.date})`, `Jump to ${pt.recordKey} (${pt.date})`)}
                              >
                                {pt.recordKey} {pt.score}
                              </button>
                              {idx < selectedTargetGroup.scoreSeries.length - 1 && (
                                <ArrowRight size={11} color="var(--text-muted)" />
                              )}
                            </React.Fragment>
                          ))}
                        </div>
                      )}
                    </div>

                    {sameTargetJudgments.length > 1 && (
                      <div className="cockpit-ledger-list">
                        {sameTargetJudgments.map((item) => {
                          const isCurrent = item.id === selectedJudge.id;
                          return (
                            <div
                              key={item.id}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 10,
                                flexWrap: 'wrap',
                                padding: '10px 16px',
                                background: isCurrent ? 'var(--bg-soft)' : 'transparent',
                                borderBottom: '1px solid var(--border)',
                              }}
                            >
                              <div
                                style={{ flex: '1 1 220px', minWidth: 0, cursor: isCurrent ? 'default' : 'pointer' }}
                                onClick={() => {
                                  if (!isCurrent) jumpToJudgment(item.id);
                                }}
                              >
                                <div className="cockpit-meta-strip" style={{ gap: '4px 9px', marginBottom: 4 }}>
                                  <span className="mono" style={{ fontWeight: 700, color: 'var(--amber)', fontSize: 11.5 }}>
                                    {item.recordKey}
                                  </span>
                                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                    {item.date || t('历史', 'Archive')}
                                  </span>
                                  {item.score !== null && (
                                    <span
                                      className="cockpit-status mono num"
                                      style={{ fontSize: 11.5, color: scoreTextColor(item.score) }}
                                    >
                                      <span className={`cockpit-dot ${scoreDotClass(item.score)}`} />
                                      {item.score} / 10
                                    </span>
                                  )}
                                  {(item.hypothesesCount ?? item.hypotheses.length) > 0 && (
                                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                      {t(`假设 ${item.hypothesesCount ?? item.hypotheses.length} 条`, `${item.hypothesesCount ?? item.hypotheses.length} hypotheses`)}
                                    </span>
                                  )}
                                  {isCurrent && (
                                    <span className="cockpit-status cockpit-status-navy" style={{ fontSize: 11 }}>
                                      <span className="cockpit-dot cockpit-dot-navy" />{t('当前查看', 'Current')}
                                    </span>
                                  )}
                                </div>
                                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                                  {item.conclusion || item.title}
                                </div>
                              </div>

                              {!isCurrent && (
                                <div className="cockpit-action-group" style={{ flexShrink: 0 }}>
                                  {onPreviewEntity && (
                                    <button
                                      type="button"
                                      className="cockpit-seg-btn"
                                      onClick={() => onPreviewEntity({ kind: 'judgment', id: item.id })}
                                      title={t('在右侧抽屉打开，与当前研判并排对照', 'Open in side drawer to compare side by side')}
                                    >
                                      <Eye size={12} /> {t('抽屉对照', 'Compare')}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="cockpit-seg-btn"
                                    style={{ color: 'var(--navy)' }}
                                    onClick={() => jumpToJudgment(item.id)}
                                  >
                                    {t('跳转查看', 'Open')} <ArrowRight size={12} />
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {selectedTargetGroup.dailyMentions.length > 0 && (
                      <div className="panel-pad" style={{ paddingTop: 10, paddingBottom: 10 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6 }}>
                          {t('近期每日复盘中提及该标的的交易日（点击直达当日复盘）：', 'Recent daily reviews mentioning this stock (click to jump):')}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {selectedTargetGroup.dailyMentions.map((dm) => (
                            <button
                              key={dm.id}
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: '2px 8px', fontSize: 11.5, borderRadius: 4 }}
                              onClick={() => {
                                setSelectedDailyId(dm.id);
                                setSubView('daily');
                              }}
                              title={dm.title}
                            >
                              <Calendar size={11} /> {dm.date}
                              {dm.score !== null ? t(` (${dm.score}分)`, ` (${dm.score})`) : ''}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {/* 关键假设发丝线台账清单 */}
                {selectedJudge.hypotheses.length > 0 && (
                  <section className="cockpit-sheet">
                    <div className="cockpit-sheet-head">
                      <span className="cockpit-sheet-title" style={{ fontSize: 13.5 }}>
                        <Target size={14} color="var(--amber)" /> {t(`事前关键假设清单（${selectedJudge.hypotheses.length} 条）`, `Ex-Ante Key Hypotheses (${selectedJudge.hypotheses.length})`)}
                      </span>
                    </div>
                    <div className="cockpit-ledger-list">
                      {selectedJudge.hypotheses.map((h) => (
                        <div
                          key={h.id}
                          style={{
                            padding: '9px 16px',
                            borderBottom: '1px solid var(--border)',
                            fontSize: 13,
                            display: 'flex',
                            alignItems: 'baseline',
                            gap: 10,
                            lineHeight: 1.55,
                          }}
                        >
                          <span className="mono" style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--amber)', flexShrink: 0 }}>
                            {h.id}
                          </span>
                          <span style={{ color: 'var(--text-secondary)', minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>
                            <CardLinkText text={h.content} onOpenEntity={onOpenEntity} />
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* 近期研判速览（保证无多期对比或假设时右侧依然充实有序） */}
                <section className="cockpit-sheet">
                  <div className="cockpit-sheet-head">
                    <span className="cockpit-sheet-title" style={{ fontSize: 13 }}>{t('近期标的研判速览', 'Recent Stock Theses')}</span>
                    <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {t(`${Math.min(6, filteredJudgments.length)} 条`, `${Math.min(6, filteredJudgments.length)}`)}
                    </span>
                  </div>
                  <div>
                    {filteredJudgments
                      .filter((j) => j.id !== selectedJudge.id)
                      .slice(0, 6)
                      .map((j) => (
                        <button
                          key={j.id}
                          type="button"
                          className="cockpit-feed-row"
                          onClick={() => jumpToJudgment(j.id)}
                        >
                          <div className="cockpit-feed-row-top">
                            <span className="cockpit-feed-id" style={{ color: 'var(--amber)' }}>{j.recordKey}</span>
                            {j.score !== null && (
                              <span
                                className="cockpit-status mono num"
                                style={{ fontSize: 11, color: scoreTextColor(j.score) }}
                              >
                                <span className={`cockpit-dot ${scoreDotClass(j.score)}`} />
                                {j.score}/10
                              </span>
                            )}
                          </div>
                          <div className="cockpit-feed-title">{j.target}</div>
                        </button>
                      ))}
                  </div>
                </section>
                  </div>{/* end detail-side-col */}
                </div>{/* end detail-two-col */}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 子视图 3：新建每日复盘 + 真实 1 分钟数据采集 + GPT/Gemini 自动执行 + 证据核验（Keep-Alive 不卸载） */}
      <div className="scroll-page" style={{ display: subView === 'createDaily' ? 'block' : 'none' }}>
        <div className="detail-centered-doc" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* 统一复盘融合栏：短线盘面情绪 + 题材趋势与产业逻辑一体化注入 */}
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h3 className="cockpit-sheet-title">
                  <Flame size={15} color="var(--crimson)" />
                  {t('统一复盘底座 · 短线情绪周期 × 主线题材趋势 × 产业逻辑（单入口沉淀，不再拆分复盘营）', 'Unified Review Hub · Short-Term Sentiment × Mainline Themes × Industry Logic')}
                </h3>
                {stSnapshot && (
                  <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {t('快照', 'Snapshot')} {stSnapshot.fetchedAt}
                  </span>
                )}
              </div>
              <div className="cockpit-actions">
                {stSnapshot && (
                  <div className="cockpit-action-group">
                    <button type="button" className="cockpit-seg-btn" onClick={handleFillShortTermIntoForm}>
                      <ClipboardCheck size={12} /> {t('填入盘面事实 & 题材逻辑字段', 'Fill Market Facts & Theme Logic')}
                    </button>
                    <button type="button" className="cockpit-seg-btn" onClick={handleInjectShortTermIntoAi}>
                      <Sparkles size={12} /> {t('注入 AI 复盘附加材料', 'Inject into AI Context')}
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={loadingStSnap}
                  onClick={handleSyncShortTermSnapshot}
                >
                  <RefreshCw size={12} className={loadingStSnap ? 'spin' : ''} />
                  {loadingStSnap
                    ? t('正在同步盘面与主线...', 'Syncing tape & themes...')
                    : stSnapshot
                    ? t('刷新短线与题材快照', 'Refresh Tape & Theme Snapshot')
                    : t('一键同步今日短线情绪与主线题材', 'Sync Today Sentiment & Themes')}
                </button>
              </div>
            </div>
            {stSnapshot ? (
              <div>
                {/* 四列核心情绪指标发丝线台账带 */}
                <div
                  className="cockpit-kpi-band"
                  style={{ border: 'none', borderBottom: '1px solid var(--border)', borderRadius: 0 }}
                >
                  <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '10px 16px' }}>
                    <div className="cockpit-kpi-label">
                      <span className="cockpit-dot cockpit-dot-crimson" /> {t('情绪温度', 'Sentiment')}
                    </div>
                    <div className="cockpit-kpi-value" style={{ fontSize: 18 }}>
                      {stSnapshot.sentimentScore ?? '--'}
                      <span className="cockpit-kpi-unit">{stSnapshot.stage}</span>
                    </div>
                  </div>
                  <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '10px 16px' }}>
                    <div className="cockpit-kpi-label">
                      <span className="cockpit-dot cockpit-dot-amber" /> {t('涨停 / 跌停 / 炸板', 'LU / LD / Broken')}
                    </div>
                    <div className="cockpit-kpi-value mono" style={{ fontSize: 17 }}>
                      {stSnapshot.ztCount ?? '--'} / {stSnapshot.dtCount ?? '--'} / {stSnapshot.zbCount ?? '--'}
                    </div>
                  </div>
                  <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '10px 16px' }}>
                    <div className="cockpit-kpi-label">
                      <span className="cockpit-dot cockpit-dot-teal" /> {t('封板率', 'Seal Rate')}
                    </div>
                    <div className="cockpit-kpi-value mono" style={{ fontSize: 18 }}>
                      {stSnapshot.sealRatePct ?? '--'}%
                    </div>
                  </div>
                  <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '10px 16px' }}>
                    <div className="cockpit-kpi-label">
                      <span className="cockpit-dot cockpit-dot-navy" /> {t('连板高度', 'Board Height')}
                    </div>
                    <div className="cockpit-kpi-value mono" style={{ fontSize: 17 }}>
                      {stSnapshot.lianbanCount ?? '--'} {t('家', 'stocks')}
                      <span className="cockpit-kpi-unit">{t(`最高 ${stSnapshot.maxBoard ?? '--'} 板`, `Max ${stSnapshot.maxBoard ?? '--'}B`)}</span>
                    </div>
                  </div>
                </div>

                {/* 主线题材 TOP5 × 核心连板梯队（平铺 2 列发丝线，零嵌套灰盒） */}
                <div
                  className="cockpit-split-2"
                  style={{ border: 'none', borderRadius: 0 }}
                >
                  <div className="cockpit-pane">
                    <div className="cockpit-pane-body" style={{ padding: '11px 16px' }}>
                      <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 7 }}>
                        {t('今日领涨主线题材 TOP 5（对接产业逻辑与认知库映射）', 'Top 5 Leading Themes (Industry & Cognition Mapping)')}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {stSnapshot.topThemes.map((th) => (
                          <div key={th.name} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, gap: 8, minWidth: 0 }}>
                            <span style={{ fontWeight: 600 }}>
                              {th.name}{' '}
                              {th.leaderName && <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: 11 }}>· {th.leaderName}</span>}
                            </span>
                            <span className="mono num" style={{ fontWeight: 700, flexShrink: 0, color: pctColor(th.pct) }}>
                              {th.pct != null ? `${th.pct > 0 ? '+' : ''}${th.pct.toFixed(2)}%` : '--'}
                              {th.mainNetYi != null && (
                                <span style={{ color: 'var(--text-muted)', fontWeight: 500, marginLeft: 6 }}>
                                  {th.mainNetYi > 0 ? '+' : ''}{th.mainNetYi.toFixed(1)}{t('亿', '00M')}
                                </span>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="cockpit-pane">
                    <div className="cockpit-pane-body" style={{ padding: '11px 16px' }}>
                      <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 7 }}>
                        {t('核心连板梯队（短线投机情绪标尺）', 'Core Consecutive-Board Ladder')}
                      </div>
                      {stSnapshot.topLadder.length === 0 ? (
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{t('当前无 2 板以上连板或盘前暂无数据', 'No 2+ board streak stocks or pre-market data unavailable')}</div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          {stSnapshot.topLadder.map((lv) => (
                            <div key={lv.board} style={{ fontSize: 11.5, display: 'flex', gap: 8, alignItems: 'baseline' }}>
                              <span className="mono num" style={{ flexShrink: 0, fontWeight: 700, color: upColor, minWidth: 52 }}>
                                {t(`${lv.board}板`, `${lv.board}B`)}({lv.count})
                              </span>
                              <span style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>
                                {lv.names.join('、')}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* 四模式赚钱效应冠军 / 非连板趋势双锚 / ETF 宽基观测（平铺 2 列发丝线） */}
                {(stSnapshot.profitEffectVerdict ||
                  stSnapshot.dominantSpaceAnchor ||
                  (stSnapshot.trendLeaders && stSnapshot.trendLeaders.length > 0) ||
                  stSnapshot.etfBroadLine) && (
                  <div
                    className="cockpit-split-2"
                    style={{ border: 'none', borderTop: '1px solid var(--border)', borderRadius: 0 }}
                  >
                    <div className="cockpit-pane">
                      <div className="cockpit-pane-body" style={{ padding: '11px 16px', fontSize: 11.5 }}>
                        <div style={{ fontWeight: 700, color: 'var(--navy)', marginBottom: 5 }}>
                          {t('四模式赚钱效应归因：', '4-Mode Profit Attribution: ')}{stSnapshot.championLabel || t('采集中', 'Collecting')}
                        </div>
                        {stSnapshot.profitEffectVerdict && (
                          <div style={{ color: 'var(--text-secondary)', marginBottom: 5, lineHeight: 1.5 }}>{stSnapshot.profitEffectVerdict}</div>
                        )}
                        {(stSnapshot.championTopThemes || []).length > 0 && (
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {stSnapshot.championTopThemes!.slice(0, 3).map((c) => (
                              <span
                                key={c.concept}
                                className="mono num"
                                style={{
                                  fontSize: 10.5,
                                  color: 'var(--amber)',
                                  padding: '1px 6px',
                                  border: '1px solid var(--border)',
                                  borderRadius: 4,
                                }}
                              >
                                {c.concept} {c.medianPct != null ? `${c.medianPct > 0 ? '+' : ''}${c.medianPct}%` : '--'} (n={c.n})
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="cockpit-pane">
                      <div className="cockpit-pane-body" style={{ padding: '11px 16px', fontSize: 11.5 }}>
                        <div style={{ fontWeight: 700, color: 'var(--teal)', marginBottom: 5 }}>
                          {t('非连板趋势高标双锚：', 'Non-Limit Trend Leader Anchors: ')}{stSnapshot.dominantSpaceAnchor || t('双轨均衡', 'Dual-Track Balanced')}
                        </div>
                        {(stSnapshot.trendLeaders || []).length > 0 ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                            {stSnapshot.trendLeaders!.map((b) => (
                              <div key={b.bucket} style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                <b>{b.bucket}：</b>{b.names.join('、')}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div style={{ color: 'var(--text-muted)' }}>{t('当前严格门槛下暂无趋势三桶候选', 'No trend bucket candidates under strict filter')}</div>
                        )}
                        {stSnapshot.etfBroadLine && (
                          <div style={{ marginTop: 5, fontSize: 11, color: 'var(--text-muted)' }}>
                            <b>{t('ETF 宽基（二级估算）：', 'Broad ETFs (Est.): ')}</b>{stSnapshot.etfBroadLine}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {((stSnapshot.anomalyCriticalNames && stSnapshot.anomalyCriticalNames.length > 0) || stSnapshot.modeStageConflict) && (
                  <div
                    style={{
                      padding: '8px 16px',
                      background: 'var(--crimson-soft)',
                      borderTop: '1px solid color-mix(in srgb, var(--crimson) 35%, transparent)',
                      fontSize: 11.5,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    {stSnapshot.anomalyCriticalNames && stSnapshot.anomalyCriticalNames.length > 0 && (
                      <div className="cockpit-status cockpit-status-crimson" style={{ whiteSpace: 'normal', alignItems: 'flex-start' }}>
                        <span className="cockpit-dot cockpit-dot-crimson" style={{ marginTop: 5 }} />
                        <span>{t('异动红线临近警示：', 'Anomaly Red-Line Alert: ')}{stSnapshot.anomalyCriticalNames.join('、')}</span>
                      </div>
                    )}
                    {stSnapshot.modeStageConflict && (
                      <div className="cockpit-status cockpit-status-amber" style={{ whiteSpace: 'normal', alignItems: 'flex-start' }}>
                        <span className="cockpit-dot cockpit-dot-amber" style={{ marginTop: 5 }} />
                        <span>{t('模式与情绪节点背离：', 'Mode vs Sentiment Divergence: ')}{stSnapshot.modeStageConflict}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="cockpit-calm-line" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {t(
                  '点击右上角按钮可实时拉取短线情绪温度、连板梯队与领涨主线题材，一键写入下方复盘表的「盘面事实」与「投机/题材产业双线分析」或作为 AI 附加硬材料，在同一份复盘档案里兼顾短线节奏与中长期产业逻辑。',
                  'Click the top-right button to pull live short-term sentiment, board ladder & leading themes, then fill into Market Facts / Dual-Track Split or inject into AI review context.'
                )}
              </div>
            )}
          </section>

          {/* 当天情报参考材料槽位（从情报中枢「导入到每日复盘参考」直达落位） */}
          {otherDayIntel?.workspaceRoot === intelRoot && (
            <button type="button" className="btn btn-sm" onClick={() => {
              const attached = { ...otherDayIntel, reviewDate: dailyForm.date };
              saveDailyReviewIntelRef(intelRoot, dailyForm.date, attached);
              setDailyIntelRef(attached);
              setOtherDayIntel(null);
              setIncludeIntelRefInAi(true);
            }}>
              {t(`将 ${otherDayIntel.date} 的情报引用到 ${dailyForm.date} 复盘`, `Attach ${otherDayIntel.date} intel to ${dailyForm.date} review`)}
            </button>
          )}
          {dailyIntelRef && (
            <section className="cockpit-sheet" style={{ borderColor: 'color-mix(in srgb, var(--teal) 45%, var(--border))' }}>
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h3 className="cockpit-sheet-title">
                    <Sparkles size={14} color="var(--teal)" />
                    {t(`情报参考材料（采集批次 ${dailyIntelRef.date} · 复盘 ${dailyIntelRef.reviewDate}）`, `Intel Reference (Batch ${dailyIntelRef.date} · Review ${dailyIntelRef.reviewDate})`)}
                  </h3>
                  <span className="cockpit-sheet-meta">
                    {t(`${dailyIntelRef.sourceHighlights.length} 组信源摘要 / ${dailyIntelRef.hotThemes.length} 个高频共识词`, `${dailyIntelRef.sourceHighlights.length} source digests / ${dailyIntelRef.hotThemes.length} consensus keywords`)}
                  </span>
                </div>
                <div className="cockpit-actions">
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer', color: 'var(--text-secondary)' }}>
                    <input
                      type="checkbox"
                      checked={includeIntelRefInAi}
                      onChange={(e) => setIncludeIntelRefInAi(e.target.checked)}
                    />
                    <span>{t('纳入 AI 复盘生成', 'Include in AI Review')}</span>
                  </label>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-xs)' }}
                    onClick={() => {
                      setDailyForm((prev) => ({
                        ...prev,
                        dualLineSplit: prev.dualLineSplit
                          ? `${prev.dualLineSplit}\n\n${dailyIntelRef.formattedText}`
                          : dailyIntelRef.formattedText,
                      }));
                      onToast(
                        t(
                          '已将情报参考材料追加到下方复盘表单的「双线分治（投机/题材与产业主线）」字段',
                          'Appended intel reference into Dual-Track Split field below'
                        ),
                        'success'
                      );
                    }}
                  >
                    <ClipboardCheck size={12} /> {t('写入下方表单', 'Append to Form')}
                  </button>
                  <button
                    type="button"
                    className="cockpit-util-btn"
                    style={{ color: 'var(--text-muted)' }}
                    onClick={() => {
                      setDailyIntelRef(null);
                      saveDailyReviewIntelRef(intelRoot, dailyForm.date, null);
                      onToast(t('已清除当天导入的情报参考材料', 'Cleared imported intel reference for this day'), 'info');
                    }}
                  >
                    <Trash2 size={12} /> {t('移除', 'Remove')}
                  </button>
                </div>
              </div>

              {dailyIntelRef.hotThemes.length > 0 && (
                <div
                  style={{
                    padding: '7px 16px',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    gap: 6,
                    flexWrap: 'wrap',
                    alignItems: 'center',
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>{t('高频共识：', 'Top Consensus: ')}</span>
                  {dailyIntelRef.hotThemes.map((ht) => (
                    <span
                      key={ht.kw}
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        padding: '1px 6px',
                        border: '1px solid var(--border)',
                        borderRadius: 'var(--radius-xs)',
                        color: 'var(--teal)',
                        fontWeight: 600,
                      }}
                    >
                      {ht.kw} ×{ht.hits}
                    </span>
                  ))}
                </div>
              )}

              {dailyIntelRef.sourceHighlights.length > 0 && (
                <div className="cockpit-autofit-grid">
                  {dailyIntelRef.sourceHighlights.map((h) => (
                    <div
                      key={h.sourceName}
                      style={{
                        padding: '9px 14px',
                        background: 'var(--bg-elev)',
                        fontSize: 12,
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 3 }}>
                        <strong style={{ color: 'var(--text)' }}>{h.sourceName}</strong>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
                          {t(`${h.count} 篇/条`, `${h.count} items`)}
                        </span>
                      </div>
                      <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: 3, lineHeight: 1.4 }}>{h.latestTitle}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.45 }}>{h.excerpt}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          <SessionTrackerPanel
            defaultDate={dailyForm.date || undefined}
            handoffScope={handoffScope}
            workspaceRoot={workspace.paths.projectRoot}
            onHandoffDailyReview={(payload) => {
              const summaryText = String(payload.markdownSummary || '').trim();
              if (summaryText) {
                const sessionStart = `【分时追踪回填·${payload.date}·起】`;
                const sessionEnd = `【分时追踪回填·${payload.date}·止】`;
                const sessionBlock = `${sessionStart}\n${summaryText}\n${sessionEnd}`;
                setAiNotesAppend((prev) => {
                  const base = prev?.text || '';
                  const idxA = base.indexOf(sessionStart);
                  let nextText: string;
                  if (idxA >= 0) {
                    const searchFrom = idxA + sessionStart.length;
                    const idxB = base.indexOf(sessionEnd, searchFrom);
                    if (idxB >= 0) {
                      nextText = `${base.slice(0, idxA)}${sessionBlock}${base.slice(idxB + sessionEnd.length)}`;
                    } else {
                      // 仅存「起」哨兵缺少配对「止」哨兵时，替换到下一个哨兵边界或文末，防重复追加第二块
                      const tail = base.slice(searchFrom);
                      const nextBoundaryRel = tail.search(/\n?【(?:分时追踪回填·|短线盘面与主线题材实时快照】)/);
                      const replaceEnd = nextBoundaryRel >= 0 ? searchFrom + nextBoundaryRel : base.length;
                      const suffix = base.slice(replaceEnd);
                      nextText = `${base.slice(0, idxA)}${sessionBlock}${suffix && !suffix.startsWith('\n') ? `\n\n${suffix}` : suffix}`;
                    }
                  } else {
                    nextText = base.trim() ? `${base.trim()}\n\n${sessionBlock}` : sessionBlock;
                  }
                  return { text: nextText, nonce: Date.now() };
                });
              }
              if (Array.isArray(payload.anchorChecks) && payload.anchorChecks.length > 0) {
                setDailyForm((prev) => {
                  const merged = Array.isArray(prev.anchorChecks) ? [...prev.anchorChecks] : [];
                  for (const incoming of payload.anchorChecks) {
                    const anchorKey = String(incoming.anchor || '').trim();
                    if (!anchorKey) continue;
                    const idx = merged.findIndex((item) => String(item.anchor || '').trim() === anchorKey);
                    if (idx >= 0) {
                      merged[idx] = { ...merged[idx], ...incoming };
                    } else {
                      merged.push({ ...incoming });
                    }
                  }
                  return { ...prev, anchorChecks: merged };
                });
              }
              onToast(
                t(
                  `已将 ${payload.date} 分时追踪摘要与 ${payload.anchorChecks?.length || 0} 条假设复核带入今日复盘草稿（未写入三库文件）`,
                  `Imported ${payload.date} intraday tracker summary & ${payload.anchorChecks?.length || 0} anchor checks into today's draft (not yet written to files)`
                ),
                'success'
              );
            }}
            onToast={onToast}
          />

          <AutoDailyReviewPanel
            aiConfig={aiConfig}
            packet={liveMarketPacket}
            currentForm={dailyForm}
            recentDailyJob={recentDailyJob}
            externalNotesAppend={aiNotesAppend}
            importedIntelRef={dailyIntelRef}
            includeIntelRefInAi={includeIntelRefInAi}
            onPacketFetched={(pkt) => {
              setLiveMarketPacket(pkt);
              setDraftStructuredSidecar((prev) => {
                if (!prev) return null;
                const scDate = String(prev.tradeDate || (prev as any).date || '').trim();
                return scDate && scDate === pkt.actualTradeDate ? prev : null;
              });
              loadEvidence(pkt.evidenceRecord, pkt.evidenceCheck, pkt.isDemoPacket);
              setDailyForm((prev) => ({
                ...prev,
                date: pkt.actualTradeDate,
                evidenceCutoff: pkt.fetchedAt,
                dataSource: pkt.isDemoPacket ? '内置模拟行情（演示）' : `日度行情数据包（抓取于 ${pkt.fetchedAt}）`,
              }));
            }}
            onDraftGenerated={(formPatch, _audit, _warnings, structuredSidecar) => {
              const rawSidecar = structuredSidecar || (formPatch as any)?.structuredSidecar || null;
              const stampedSidecar = rawSidecar
                ? {
                    ...rawSidecar,
                    tradeDate: rawSidecar.tradeDate || (formPatch as any)?.date || dailyForm.date,
                  }
                : null;
              setDraftStructuredSidecar(stampedSidecar);
              const normalizedPatch = Array.isArray((formPatch as any)?.credibilityAdjustments)
                ? {
                    ...formPatch,
                    credibilityAdjustments: (formPatch as any).credibilityAdjustments.map((adj: any) =>
                      adj && typeof adj === 'object' ? { ...adj, delta: clampLedgerCredDelta(adj.delta) } : adj
                    ),
                  }
                : formPatch;
              applyGeneratedForm(normalizedPatch);
            }}
            draftSidecar={draftStructuredSidecar}
            onJobStarted={onJobStarted}
            onJobFinished={onJobFinished}
            onOpenAiSettings={onOpenAiSettings}
            onToast={onToast}
          />

            {/* Part A：结构化证据登记与离线核验（融合 日度复盘工作台_2026-11-23） */}
            <div className="panel">
              <div className="panel-header" style={{ flexWrap: 'wrap' }}>
                <h3 className="panel-title">
                  <FileSpreadsheet size={16} color="var(--teal)" />
                  {t('Step 1 · 结构化证据登记与防未来函数核验（对齐 核验复盘.cjs）', 'Step 1 · Structured Evidence Registry & Lookahead Verification')}
                </h3>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {evidenceFiles.map((ef) => (
                    <button
                      key={ef.name}
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleLoadEvidenceSample(ef.name)}
                    >
                      {t('载入', 'Load')} {ef.name}
                    </button>
                  ))}
                  <button type="button" className="btn btn-sm" disabled={dailyDraft.demo} onClick={handleSaveEvidenceFile}>
                    <Save size={13} /> {t('保存证据 JSON', 'Save Evidence JSON')}
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleRunEvidenceCheck} disabled={checkingEvidence}>
                    <CheckCircle2 size={13} /> {checkingEvidence ? t('核验中...', 'Verifying...') : t('运行离线核验', 'Run Offline Check')}
                  </button>
                </div>
              </div>
              <div className="panel-pad">
                <div className="grid-3" style={{ marginBottom: 12 }}>
                  <div className="field-group" style={{ marginBottom: 0 }}>
                    <label className="field-label">{t('复盘交易日 (YYYY-MM-DD)', 'Review Trading Date (YYYY-MM-DD)')}</label>
                    <input
                      className="input"
                      type="date"
                      value={evidenceRecord.review_date}
                      onChange={(e) => selectReviewDate(e.target.value)}
                    />
                  </div>
                  <div className="field-group" style={{ marginBottom: 0 }}>
                    <label className="field-label">{t('记录模式', 'Record Mode')}</label>
                    <select
                      className="select"
                      value={evidenceRecord.mode}
                      onChange={(e) => setEvidenceRecord({ ...evidenceRecord, mode: e.target.value as 'daily' | 'archive_replay' })}
                    >
                      <option value="daily">{t('daily（当日登记）', 'daily (Same-Day Log)')}</option>
                      <option value="archive_replay">{t('archive_replay（档案回放）', 'archive_replay (Archive Replay)')}</option>
                    </select>
                  </div>
                  <div className="field-group" style={{ marginBottom: 0 }}>
                    <label className="field-label">{t('证据冻结时点（含时区）', 'Evidence Cutoff Timestamp (with TZ)')}</label>
                    <input
                      className="input mono"
                      placeholder="2026-11-23T18:00:00+08:00"
                      value={evidenceRecord.cutoff ?? ''}
                      onChange={(e) => {
                        const v = e.target.value || null;
                        setEvidenceRecord({ ...evidenceRecord, cutoff: v });
                        setDailyForm((p) => ({ ...p, evidenceCutoff: v || '' }));
                      }}
                    />
                  </div>
                </div>

                <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 4, marginBottom: 10 }}>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th style={{ width: 64 }}>ID</th>
                        <th style={{ width: 150 }}>{t('指标名', 'Metric')}</th>
                        <th style={{ width: 112 }}>{t('状态', 'State')}</th>
                        <th style={{ width: 92 }}>{t('数值', 'Value')}</th>
                        <th style={{ width: 72 }}>{t('单位', 'Unit')}</th>
                        <th style={{ minWidth: 210 }}>{t('口径 / 出处 / 缺失原因', 'Scope / Source / Missing Reason')}</th>
                        <th style={{ width: 165 }}>{t('首次可得时间', 'First Available At')}</th>
                        <th style={{ width: 42 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {evidenceRecord.facts.map((f, idx) => (
                        <tr key={idx}>
                          <td>
                            <input className="input mono" style={{ padding: '4px 6px', fontSize: 12 }} value={f.id} onChange={(e) => updateFact(idx, { id: e.target.value })} />
                          </td>
                          <td>
                            <input className="input" style={{ padding: '4px 6px', fontSize: 12 }} value={f.metric} onChange={(e) => updateFact(idx, { metric: e.target.value })} />
                          </td>
                          <td>
                            <select
                              className="select"
                              style={{ padding: '4px 6px', fontSize: 12 }}
                              value={f.state}
                              onChange={(e) => {
                                const st = e.target.value as EvidenceFact['state'];
                                updateFact(idx, {
                                  state: st,
                                  value: ['missing', 'conflict', 'not_applicable'].includes(st) ? null : f.value,
                                });
                              }}
                            >
                              <option value="observed">observed</option>
                              <option value="archived">archived</option>
                              <option value="missing">missing</option>
                              <option value="conflict">conflict</option>
                              <option value="not_applicable">not_applicable</option>
                            </select>
                          </td>
                          <td>
                            <input
                              className="input mono"
                              style={{ padding: '4px 6px', fontSize: 12 }}
                              disabled={['missing', 'conflict', 'not_applicable'].includes(f.state)}
                              placeholder="null"
                              value={f.value === null ? '' : String(f.value)}
                              onChange={(e) => updateFact(idx, { value: e.target.value === '' ? null : Number(e.target.value) })}
                            />
                          </td>
                          <td>
                            <input className="input" style={{ padding: '4px 6px', fontSize: 12 }} value={f.unit || ''} onChange={(e) => updateFact(idx, { unit: e.target.value })} />
                          </td>
                          <td>
                            {['missing', 'conflict', 'not_applicable'].includes(f.state) ? (
                              <input className="input" style={{ padding: '4px 6px', fontSize: 12, minWidth: 160 }} placeholder={t('必填缺失/冲突原因（禁填0）', 'Required reason for missing/conflict (do not enter 0)')} value={f.reason || ''} onChange={(e) => updateFact(idx, { reason: e.target.value })} />
                            ) : (
                              <div style={{ display: 'flex', gap: 4 }}>
                                <input className="input" style={{ padding: '4px 6px', fontSize: 12, minWidth: 90 }} placeholder={t('证券池范围', 'Universe / Scope')} value={f.scope || ''} onChange={(e) => updateFact(idx, { scope: e.target.value })} />
                                <input className="input" style={{ padding: '4px 6px', fontSize: 12, minWidth: 90 }} placeholder={t('出处', 'Source')} value={f.source || ''} onChange={(e) => updateFact(idx, { source: e.target.value })} />
                                <input className="input" style={{ padding: '4px 6px', fontSize: 12, minWidth: 90 }} placeholder={t('证据链编号', 'Chain ID')} aria-label={t('证据链编号', 'Evidence chain ID')} value={f.chain || ''} onChange={(e) => updateFact(idx, { chain: e.target.value })} />
                              </div>
                            )}
                          </td>
                          <td>
                            <input
                              className="input mono"
                              style={{ padding: '4px 6px', fontSize: 11 }}
                              placeholder="YYYY-MM-DDTHH:MM+08:00"
                              value={f.available_at || ''}
                              onChange={(e) => updateFact(idx, { available_at: e.target.value || null })}
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => setEvidenceRecord((p) => ({ ...p, facts: p.facts.filter((_, i) => i !== idx) }))}
                            >
                              <Trash2 size={13} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <button type="button" className="btn btn-sm" onClick={addFactRow}>
                    <Plus size={13} /> {t('新增证据行', 'Add Evidence Row')}
                  </button>
                  {evidenceCheck && (
                    <div style={{ fontSize: 12.5 }}>
                      {evidenceCheck.ok ? (
                        <span className="cockpit-status cockpit-status-emerald">
                          <CheckCircle2 size={13} /> {evidenceCheck.status} · {t(`独立证据链 ${evidenceCheck.chains.length} 条`, `${evidenceCheck.chains.length} independent chains`)}
                          {evidenceCheck.calculations.length > 0 ? t(` · 点差复算通过 ${evidenceCheck.calculations.length} 项`, ` · ${evidenceCheck.calculations.length} spread checks passed`) : ''}
                        </span>
                      ) : (
                        <span className="cockpit-status cockpit-status-crimson">
                          <AlertTriangle size={13} /> {evidenceCheck.errors[0]}（{t(`共 ${evidenceCheck.errors.length} 项错误`, `${evidenceCheck.errors.length} errors total`)}）
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Part B：结构化每日复盘主体 + 高频方法论卡双库联动 */}
            <div className="panel">
              <div className="panel-header" style={{ flexWrap: 'wrap' }}>
                <h3 className="panel-title">
                  <Sparkles size={16} color="var(--amber)" />
                  {t('Step 2 · 编写每日 A 股复盘（支持原子联动更新方法论卡片库）', 'Step 2 · Draft Daily Market Review (Atomic Sync with Methodology Cards)')}
                </h3>
                <div className="cockpit-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={renderingDraftHtml}
                    onClick={handlePreviewDraftHtml}
                    title={t('将当前草稿与1分钟分时图渲染为独立可视化 HTML 研报', 'Render current draft & intraday tape as an interactive HTML report')}
                  >
                    <Eye size={13} /> {renderingDraftHtml ? t('生成中...', 'Rendering...') : t('预览/分享 HTML 研报', 'Preview / Share HTML')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={dailyDraft.demo}
                    onClick={() =>
                      onRequestMutation(
                        'ledger.createDailyReview',
                        {
                          ...dailyForm,
                          credibilityAdjustments: dailyForm.credibilityAdjustments.map((adj) => ({
                            ...adj,
                            delta: clampLedgerCredDelta(adj.delta),
                          })),
                          ...(draftStructuredSidecar ? { structuredSidecar: draftStructuredSidecar } : {}),
                        },
                        (result) => {
                          if (!result?.committed) return;
                          clearCommittedDraft(dailyDraft);
                          setDraftStructuredSidecar(null);
                          setSubView('daily');
                          setDailyViewMode('visual');
                          setSelectedDailyId(`daily-${dailyForm.date}`);
                        }
                      )
                    }
                  >
                    {t('预览变更 Diff 并落库', 'Preview Diff & Commit')}
                  </button>
                </div>
              </div>
              <div className="panel-pad">
                <div className="grid-3">
                  <div className="field-group">
                    <label className="field-label">{t('复盘日期', 'Review Date')} <span className="field-req">*</span></label>
                    <input className="input" type="date" value={dailyForm.date} onChange={(e) => selectReviewDate(e.target.value)} />
                    {dailyDraft.demo ? <button type="button" className="btn btn-sm" onClick={() => selectReviewDate(dailyForm.date)}>{t('退出模拟行情，返回本日草稿', 'Exit Demo Mode & Return to Draft')}</button>
                      : <small role="status">{storageError ? t('本机草稿保存失败，请在离开前导出。', 'Local draft save failed; please export before leaving.') : t('本机按工作区和日期保留草稿，切换日期可继续编辑。', 'Drafts auto-save locally by workspace & date.')}</small>}
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t('大盘综合评分 (/10)', 'Overall Market Score (/10)')}</label>
                    <input className="input" type="number" step="0.1" min="0" max="10" value={dailyForm.score} onChange={(e) => setDailyForm({ ...dailyForm, score: e.target.value })} />
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t('数据来源与口径', 'Data Source & Scope')}</label>
                    <input className="input" value={dailyForm.dataSource} onChange={(e) => setDailyForm({ ...dailyForm, dataSource: e.target.value })} />
                  </div>
                </div>

                <div className="field-group">
                  <label className="field-label">{t('当日一句话盘面定性标题', 'One-Line Session Headline')} <span className="field-req">*</span></label>
                  <input className="input" placeholder={t('例：周一 · 缩量震荡分化日/「算力承接+投机高低切」', 'e.g. Mon · Low-Vol Chop & Rotation')} value={dailyForm.headline} onChange={(e) => setDailyForm({ ...dailyForm, headline: e.target.value })} />
                </div>

                <div className="grid-2">
                  <div className="field-group">
                    <label className="field-label">{t('二、隔夜美股与宏观事件（增订①，无则明示）', 'II. Overnight US & Macro Events (Addendum ①; state if none)')}</label>
                    <textarea className="textarea" placeholder={t('无重大宏观变量，或列举中国/美国宏观与央行变量...', 'No major macro catalysts, or list CN/US macro & central bank events...')} value={dailyForm.macroNotes} onChange={(e) => setDailyForm({ ...dailyForm, macroNotes: e.target.value })} />
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t('三、指数与盘面事实（量能/广度/涨跌停/聚类）', 'III. Index & Market Facts (Volume / Breadth / Limits / Clusters)')}<span className="field-req">*</span></label>
                    <textarea className="textarea" placeholder={t('沪指/创指/科创50、两市量能、红盘数、三源涨跌停、≥3只集群穷举...', 'Major indices, turnover, advancers/decliners, limit-up/down counts & theme clusters...')} value={dailyForm.marketFacts} onChange={(e) => setDailyForm({ ...dailyForm, marketFacts: e.target.value })} />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field-group">
                    <label className="field-label">{t('四、日内结构（增订②：竞价→早盘→午盘→尾盘 + 个股分时）', 'IV. Intraday Structure (Auction → AM → PM → Close + Key Tapes)')}</label>
                    <textarea className="textarea" value={dailyForm.intradayStructure} onChange={(e) => setDailyForm({ ...dailyForm, intradayStructure: e.target.value })} />
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t('五、投机高标 vs 价值成长拆分 & 双线仓位框架', 'V. Speculative Leaders vs Trend Growth Split & Dual-Track Sizing')}</label>
                    <textarea className="textarea" value={dailyForm.dualLineSplit} onChange={(e) => setDailyForm({ ...dailyForm, dualLineSplit: e.target.value })} />
                  </div>
                </div>

                {/* 自动带出的上期跟踪锚核对表 */}
                {dailyForm.anchorChecks.length > 0 && (
                  <div className="field-group">
                    <label className="field-label">{t(`六、上期跟踪锚逐条回填（共 ${dailyForm.anchorChecks.length} 条）`, `VI. Prior Session Anchor Verification (${dailyForm.anchorChecks.length} items)`)}</label>
                    <div style={{ border: '1px solid var(--border)', borderRadius: 4, overflowX: 'auto' }}>
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th style={{ width: '32%' }}>{t('预设锚', 'Preset Anchor')}</th>
                            <th>{t('当日事实证据', 'Session Fact Evidence')}</th>
                            <th style={{ width: 120 }}>{t('判定', 'Verdict')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dailyForm.anchorChecks.map((ac, idx) => (
                            <tr key={idx}>
                              <td style={{ fontSize: 12 }}>{ac.preset}</td>
                              <td>
                                <input
                                  className="input"
                                  style={{ padding: '4px 8px', fontSize: 12 }}
                                  placeholder={t('填写对应盘面事实...', 'Enter session fact evidence...')}
                                  value={ac.evidence}
                                  onChange={(e) =>
                                    setDailyForm((p) => ({
                                      ...p,
                                      anchorChecks: p.anchorChecks.map((x, i) => (i === idx ? { ...x, evidence: e.target.value } : x)),
                                    }))
                                  }
                                />
                              </td>
                              <td>
                                <select
                                  className="select"
                                  style={{ padding: '4px 6px', fontSize: 12 }}
                                  value={ac.verdict}
                                  onChange={(e) =>
                                    setDailyForm((p) => ({
                                      ...p,
                                      anchorChecks: p.anchorChecks.map((x, i) => (i === idx ? { ...x, verdict: e.target.value } : x)),
                                    }))
                                  }
                                >
                                  <option value="待核">{t('待核', 'Pending')}</option>
                                  <option value="成立" disabled={!ac.evidence.trim()}>{t('成立', 'Confirmed')}</option>
                                  <option value="部分成立" disabled={!ac.evidence.trim()}>{t('部分成立', 'Partial')}</option>
                                  <option value="证伪" disabled={!ac.evidence.trim()}>{t('证伪', 'Falsified')}</option>
                                  <option value="未获得，不判定">{t('未获得，不判定', 'Unavailable / N/A')}</option>
                                  {ac.verdict === '数据不足或环境不适用' && <option value={ac.verdict}>{t('数据不足或环境不适用', 'Insufficient Data / N/A')}</option>}
                                </select>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* 高频方法论卡双库联动勾选 */}
                <div className="field-group">
                  <label className="field-label" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <span>{t('七、高频核心方法论卡联动回填（勾选后将同步写入《方法论卡片库.md》与《台账》，三处一致）', 'VII. Core Methodology Card Credibility Sync (Atomic Update across Library & Ledger)')}</span>
                    <label style={{ fontWeight: 500, fontSize: 12, display: 'flex', alignItems: 'center', gap: 5 }}>
                      <input
                        type="checkbox"
                        checked={dailyForm.syncMethodology}
                        onChange={(e) => setDailyForm({ ...dailyForm, syncMethodology: e.target.checked })}
                      />
                      {t('同步回写方法论卡片库', 'Sync back to Methodology Library')}
                    </label>
                  </label>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                    {highFreqCards.slice(0, 14).map((hc) => {
                      const active = dailyForm.credibilityAdjustments.some((x) => x.cardId === hc.id);
                      return (
                        <button
                          key={hc.id}
                          type="button"
                          className="btn btn-sm mono"
                          style={{ borderRadius: 4, ...(active ? activeFilterStyle : {}) }}
                          onClick={() => toggleHighFreqAdjustment(hc.id)}
                        >
                          {hc.id} ({hc.credibilityScore})
                        </button>
                      );
                    })}
                  </div>
                  {dailyForm.credibilityAdjustments.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', borderTop: '1px solid var(--border)' }}>
                      {dailyForm.credibilityAdjustments.map((adj, idx) => (
                        <div
                          key={adj.cardId}
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 10,
                            alignItems: 'center',
                            padding: '8px 0',
                            borderBottom: '1px solid var(--border)',
                          }}
                        >
                          <span className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--navy)', minWidth: 66 }}>
                            {t('卡片', 'Card')} {adj.cardId}
                          </span>
                          <select
                            className="select"
                            style={{ width: 168, flexShrink: 0, padding: '5px 8px', fontSize: 12 }}
                            value={clampLedgerCredDelta(adj.delta)}
                            onChange={(e) =>
                              setDailyForm((p) => ({
                                ...p,
                                credibilityAdjustments: p.credibilityAdjustments.map((x, i) =>
                                  i === idx ? { ...x, delta: clampLedgerCredDelta(e.target.value) } : x
                                ),
                              }))
                            }
                          >
                            <option value={0}>{t('维持现值 (+0)', 'Hold (+0)')}</option>
                            <option value={0.1}>{t('验证为真 (+0.10)', 'Verified (+0.10)')}</option>
                            <option value={0.05}>{t('轻度验证 (+0.05)', 'Mild Support (+0.05)')}</option>
                            <option value={-0.05}>{t('轻度削弱 (-0.05)', 'Mild Weaken (-0.05)')}</option>
                            <option value={-0.1}>{t('证伪 (-0.10)', 'Falsified (-0.10)')}</option>
                          </select>
                          <input
                            className="input"
                            style={{ flex: '1 1 220px', minWidth: 0, padding: '5px 8px', fontSize: 12.5 }}
                            placeholder={t('填写当日复盘依据（如封存维持/边际递减/独立验证理由）...', 'Enter review rationale for this credibility adjustment...')}
                            value={adj.reason}
                            onChange={(e) =>
                              setDailyForm((p) => ({
                                ...p,
                                credibilityAdjustments: p.credibilityAdjustments.map((x, i) =>
                                  i === idx ? { ...x, reason: e.target.value } : x
                                ),
                              }))
                            }
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="grid-2">
                  <div className="field-group">
                    <label className="field-label">{t('八、方法论失效 vs 应用错误', 'VIII. Methodology Failure vs Execution Error')}</label>
                    <input className="input" style={{ marginBottom: 6 }} placeholder={t('方法论失效（无/具体说明）', 'Methodology failure (none or details)')} value={dailyForm.methodFailure} onChange={(e) => setDailyForm({ ...dailyForm, methodFailure: e.target.value })} />
                    <input className="input" placeholder={t('应用错误（无新增/具体教训）', 'Execution error (none or lessons)')} value={dailyForm.applicationError} onChange={(e) => setDailyForm({ ...dailyForm, applicationError: e.target.value })} />
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t('九、行为金融检视（锚定/近因/处置/叙事拥挤）', 'IX. Behavioral Bias Check (Anchoring / Recency / Disposition / Crowding)')}</label>
                    <textarea className="textarea" style={{ minHeight: 74 }} value={dailyForm.behavioralReview} onChange={(e) => setDailyForm({ ...dailyForm, behavioralReview: e.target.value })} />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field-group">
                    <label className="field-label">{t('十、评分加扣分依据 & 市场状态', 'X. Score Rationale & Market Regime')}</label>
                    <input className="input" style={{ marginBottom: 6 }} placeholder={t('加分项 / 扣分项（外部二元事件扣分封顶 -1.5）', 'Plus / minus factors (external binary event cap -1.5)')} value={dailyForm.scoreReason} onChange={(e) => setDailyForm({ ...dailyForm, scoreReason: e.target.value })} />
                    <input className="input" placeholder={t('市场状态（投机 / 趋势成长 / 防御）', 'Market regime (Speculative / Trend Growth / Defensive)')} value={dailyForm.marketState} onChange={(e) => setDailyForm({ ...dailyForm, marketState: e.target.value })} />
                  </div>
                  <div className="field-group">
                    <label className="field-label">{t('次日跟踪锚（①②③...）与数据缺口登记', 'Next-Session Watch Anchors (①②③...)')}</label>
                    <textarea className="textarea" style={{ minHeight: 74 }} value={dailyForm.nextAnchors} onChange={(e) => setDailyForm({ ...dailyForm, nextAnchors: e.target.value })} />
                  </div>
                </div>
                <DailyWindowRules rules={dailyForm.windowRules || []} onChange={windowRules => setDailyForm(p => ({ ...p, windowRules }))} />

                <div className="field-group">
                  <label className="field-label">{t('缺口登记', 'Data Gaps Registry')}</label>
                  <input className="input" value={dailyForm.gaps} onChange={(e) => setDailyForm({ ...dailyForm, gaps: e.target.value })} />
                </div>
              </div>
            </div>
          </div>
      </div>

      {/* 子视图 4：发起标的研判向导（工作模式二，Keep-Alive 不卸载） */}
      <div className="scroll-page" style={{ display: subView === 'createJudgment' ? 'block' : 'none' }}>
        <div className="detail-centered-doc" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <AiJudgmentPanel
            aiConfig={aiConfig}
            currentForm={applySelectedChartEvidence(judgeForm, selectedChartEvidenceId)}
            attachedEvidenceId={selectedChartEvidenceId}
            setAttachedEvidenceId={setSelectedChartEvidenceId}
            recentJudgmentJob={recentJudgmentJob}
            externalTargetQuery={judgeForm.target}
            externalQuickTrigger={quickJudgeTrigger}
            existingJudgments={ledger.judgments}
            onJumpToJudgment={jumpToJudgment}
            onPreviewJudgment={(id) => onPreviewEntity?.({ kind: 'judgment', id })}
            onJobStarted={onJobStarted}
            onJobFinished={onJobFinished}
            onEvidenceContextChange={setJudgeEvidenceBundle}
            onDraftGenerated={(formPatch, evidenceBundle) => {
              if (evidenceBundle) setJudgeEvidenceBundle(evidenceBundle);
              setJudgeForm((prev) => ({
                ...prev,
                ...formPatch,
                recordKey: prev.recordKey || formPatch.recordKey || ledger.stats.nextJudgmentKey,
              }));
            }}
            onOpenAiSettings={onOpenAiSettings}
            onToast={onToast}
          />
          <div className="panel">
            <div className="panel-header" style={{ flexWrap: 'wrap' }}>
              <h3 className="panel-title">
                <Target size={16} color="var(--amber)" />
                {t(`工作模式二 · 标的研判向导（自动分配 ${judgeForm.recordKey}）`, `Mode 2 · Stock Thesis Wizard (Auto ID ${judgeForm.recordKey})`)}
              </h3>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  const payloadWithEvidence = applySelectedChartEvidence(
                    attachEvidenceToJudgmentPayload(judgeForm, judgeEvidenceBundle), selectedChartEvidenceId
                  );
                  onRequestMutation('ledger.createJudgment', payloadWithEvidence, (result) => {
                    if (!result?.committed) return;
                    setQuickJudgeTrigger(null);
                    setSelectedChartEvidenceId(null);
                    setSelectedJudgeId(judgeForm.recordKey);
                    setSubView('judgments');
                  });
                }}
              >
                {t('预览变更 Diff 并写入台账', 'Preview Diff & Write to Ledger')}
              </button>
            </div>
            <div className="panel-pad">
              <div className="grid-3">
                <div className="field-group">
                  <label className="field-label">{t('研判编号', 'Thesis ID')}</label>
                  <input className="input mono" value={judgeForm.recordKey} onChange={(e) => setJudgeForm({ ...judgeForm, recordKey: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('标的名称与代码', 'Stock Name & Ticker')} <span className="field-req">*</span></label>
                  <input className="input" placeholder={t('例：强一股份（688809.SH）或 英伟达（NVDA.US）', 'e.g. 688809.SH or NVDA.US')} value={judgeForm.target} onChange={(e) => setJudgeForm({ ...judgeForm, target: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('综合评分 (1-10) / 数据截止日', 'Overall Score (1-10) / Data Cutoff')}</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input className="input" style={{ width: 76, flexShrink: 0 }} value={judgeForm.score} onChange={(e) => setJudgeForm({ ...judgeForm, score: e.target.value })} />
                    <input className="input" style={{ minWidth: 0 }} value={judgeForm.dataCutoff} onChange={(e) => setJudgeForm({ ...judgeForm, dataCutoff: e.target.value })} />
                  </div>
                </div>
              </div>

              <div className="field-group">
                <label className="field-label">{t('一句话综合结论', 'One-Line Conclusion')} <span className="field-req">*</span></label>
                <textarea className="textarea" style={{ minHeight: 68 }} value={judgeForm.conclusion} onChange={(e) => setJudgeForm({ ...judgeForm, conclusion: e.target.value })} />
              </div>

              <div className="field-group">
                <label className="field-label">{t('一、产业定位（产业链位置、供需格局、核心驱动变量）', 'I. Industry Positioning (Value Chain, Supply/Demand, Core Drivers)')}</label>
                <textarea className="textarea" style={{ minHeight: 68 }} value={judgeForm.industryPosition} onChange={(e) => setJudgeForm({ ...judgeForm, industryPosition: e.target.value })} />
              </div>

              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">{t('二、多头核心论断（3-5条，注明卡号与适用条件状态）', 'II. Bull Thesis (3-5 points with Card IDs & Condition Status)')}</label>
                  <textarea className="textarea" value={judgeForm.bullArgs} onChange={(e) => setJudgeForm({ ...judgeForm, bullArgs: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('二、空头核心论断（3-5条，注明卡号与风险点）', 'II. Bear Thesis (3-5 points with Card IDs & Key Risks)')}</label>
                  <textarea className="textarea" value={judgeForm.bearArgs} onChange={(e) => setJudgeForm({ ...judgeForm, bearArgs: e.target.value })} />
                </div>
              </div>

              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">{t('三、交易结构（介入触发器、失效离场条件、双线仓位边界）', 'III. Trade Structure (Entry Trigger, Invalidation Exit, Dual-Track Sizing)')}</label>
                  <textarea className="textarea" value={judgeForm.tradingStructure} onChange={(e) => setJudgeForm({ ...judgeForm, tradingStructure: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('四、行为金融检视（市场认知偏差 + 自身最易犯错误）', 'IV. Behavioral Check (Market Bias + Own Prone Mistakes)')}</label>
                  <textarea className="textarea" value={judgeForm.behavioralCheck} onChange={(e) => setJudgeForm({ ...judgeForm, behavioralCheck: e.target.value })} />
                </div>
              </div>

              <div className="field-group">
                <label className="field-label">{t('五、关键假设清单（每条须含验证方式 + 验证时点 + 证伪条件）', 'V. Key Hypotheses (Verify Method + Verify Date + Falsification Condition)')}<span className="field-req">*</span></label>
                <div style={{ borderTop: '1px solid var(--border)', marginBottom: 8 }}>
                  {judgeForm.hypotheses.map((h, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: '10px 0',
                        borderBottom: '1px solid var(--border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div className="mono" style={{ fontSize: 11, fontWeight: 700, color: 'var(--amber)' }}>
                        H{idx + 1}
                      </div>
                      <div className="grid-2">
                        <input
                          className="input"
                          placeholder={t(`假设 H${idx + 1} 主张内容`, `Hypothesis H${idx + 1} claim`)}
                          value={h.claim}
                          onChange={(e) =>
                            setJudgeForm((p) => ({
                              ...p,
                              hypotheses: p.hypotheses.map((x, i) => (i === idx ? { ...x, claim: e.target.value } : x)),
                            }))
                          }
                        />
                        <input
                          className="input"
                          placeholder={t('验证方式（如季报毛利率/公告）', 'Verify method (e.g. quarterly margin / filing)')}
                          value={h.verifyMethod}
                          onChange={(e) =>
                            setJudgeForm((p) => ({
                              ...p,
                              hypotheses: p.hypotheses.map((x, i) => (i === idx ? { ...x, verifyMethod: e.target.value } : x)),
                            }))
                          }
                        />
                        <input
                          className="input"
                          placeholder={t('验证时点（如 2027-04 年报季）', 'Verify date (e.g. 2027-04 earnings)')}
                          value={h.verifyDate}
                          onChange={(e) =>
                            setJudgeForm((p) => ({
                              ...p,
                              hypotheses: p.hypotheses.map((x, i) => (i === idx ? { ...x, verifyDate: e.target.value } : x)),
                            }))
                          }
                        />
                        <input
                          className="input"
                          placeholder={t('证伪条件（出现什么即判定假设失效）', 'Falsification condition (what invalidates this claim)')}
                          value={h.falsifyCond}
                          onChange={(e) =>
                            setJudgeForm((p) => ({
                              ...p,
                              hypotheses: p.hypotheses.map((x, i) => (i === idx ? { ...x, falsifyCond: e.target.value } : x)),
                            }))
                          }
                        />
                      </div>
                      {(h.validation || judgeForm.kbEvidenceManifest?.entries?.some(e=>e.support&&e.role==='claim'&&e.id.startsWith('M:'))) &&
                      <details>
                        <summary>前瞻验证登记{h.validation?' · 已选择':'（可选）'}</summary>
                        <p className="field-label">选择实际引用的方法卡。窗口采用北京时间，结束日期须与本条验证时点一致。只有登记后才开始的窗口可计前瞻。</p>
                        <div className="grid-2">
                          <select className="input" aria-label="冻结验证方法卡" value={h.validation?.card||''}
                            onChange={e=>setJudgeForm(p=>({...p,hypotheses:p.hypotheses.map((x,i)=>i!==idx?x:{...x,
                              validation:e.target.value?{card:e.target.value,start:'',end:'',series:''}:undefined})}))}>
                            <option value="">不登记</option>
                            {[...new Set(judgeForm.kbEvidenceManifest?.entries?.filter(e=>e.role==='claim'&&e.support&&e.id.startsWith('M:')).map(e=>e.id))]
                              .map(v=><option key={v}>{v}</option>)}
                          </select>
                          {h.validation && (['series','start','end'] as const).map(k=>
                            <label key={k}>{({series:'样本序列',start:'开始',end:'结束'})[k]}
                              <input className="input" type={k==='series'?'text':'datetime-local'}
                                value={k==='series'?h.validation?.series:h.validation?.[k].slice(0,16)}
                                onChange={e=>{
                                  const v=e.target.value;
                                  setJudgeForm(p=>({...p,hypotheses:p.hypotheses.map((x,i)=>i!==idx||!x.validation?x:{
                                    ...x,verifyDate:k==='end'?v.slice(0,10):x.verifyDate,
                                    validation:{...x.validation,[k]:k==='series'||!v?v:v+':00+08:00'}})}));
                                }}/>
                            </label>)}
                        </div>
                      </details>}
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    setJudgeForm((p) => ({
                      ...p,
                      hypotheses: [...p.hypotheses, { claim: '', verifyMethod: '', verifyDate: '', falsifyCond: '' }],
                    }))
                  }
                >
                  <Plus size={13} /> {t('添加一条关键假设', 'Add Key Hypothesis')}
                </button>
              </div>

              <div className="grid-2">
                <div className="field-group">
                  <label className="field-label">{t('引用方法论卡片编号', 'Cited Methodology Card IDs')}</label>
                  <input className="input" placeholder={t('例：209/212/213/163', 'e.g. 209/212/213/163')} value={judgeForm.methodIds} onChange={(e) => setJudgeForm({ ...judgeForm, methodIds: e.target.value })} />
                </div>
                <div className="field-group">
                  <label className="field-label">{t('引用产业认知卡编号', 'Cited Industry Cognition Card IDs')}</label>
                  <input className="input" placeholder={t('例：135/136/138', 'e.g. 135/136/138')} value={judgeForm.cognitionIds} onChange={(e) => setJudgeForm({ ...judgeForm, cognitionIds: e.target.value })} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* P0-1 子视图：研判 T+N 自动回填追踪 & 否决观察池 */}
      {subView === 'tracker' && (
        <div className="scroll-page">
          <div className="detail-canvas">
            <JudgmentTrackerPanel
              onOpenEntity={(ref) => {
                if (ref.kind === 'judgment') {
                  setSelectedJudgeId(ref.id);
                  setSubView('judgments');
                } else {
                  onOpenEntity(ref);
                }
              }}
              onOpenTechnical={onOpenTechnical}
              onToast={onToast}
            />
          </div>
        </div>
      )}

      {/* P2-2 子视图：周度 / 月度聚合复盘与 HTML 导出 */}
      {subView === 'periodic' && (
        <div className="scroll-page">
          <div className="detail-canvas">
            <PeriodicReviewPanel
              aiConfig={aiConfig}
              theme={theme}
              onOpenEntity={(ref) => {
                if (ref.kind === 'daily') {
                  setSelectedDailyId(ref.id);
                  setSubView('daily');
                } else {
                  onOpenEntity(ref);
                }
              }}
              onOpenAiSettings={onOpenAiSettings}
              onToast={onToast}
            />
          </div>
        </div>
      )}

      {/* Wave 2 Module E 子视图：统一 4 类观察锚核验与人类确认门收件箱 */}
      {subView === 'anchors' && (
        <div className="scroll-page">
          <div className="detail-canvas">
            <AnchorVerificationInbox
              workspace={workspace}
              aiConfig={aiConfig}
              onOpenEntity={(ref) => {
                if (ref.kind === 'judgment') {
                  setSelectedJudgeId(ref.id);
                  setSubView('judgments');
                } else if (ref.kind === 'daily') {
                  setSelectedDailyId(ref.id);
                  setSubView('daily');
                } else {
                  onOpenEntity(ref);
                }
              }}
              onRequestMutation={onRequestMutation}
              onToast={onToast}
            />
          </div>
        </div>
      )}

      {/* 草稿 HTML 可视化预览与导出模态框 */}
      {draftHtmlPreview && (
        <div className="modal-backdrop" onClick={() => setDraftHtmlPreview(null)}>
          <div
            className="modal-box"
            style={{ maxWidth: '94vw', width: 1160, height: '90vh', maxHeight: '90vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header" style={{ flexWrap: 'wrap' }}>
              <div style={{ fontWeight: 700, fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
                <LayoutGrid size={16} color="var(--navy)" />
                {t('每日复盘可视化 HTML 研报预览', 'Daily Review Visual HTML Preview')} · <span className="mono">{draftHtmlPreview.fileName}</span>
              </div>
              <div style={{ display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => handleDownloadHtmlText(draftHtmlPreview.html, draftHtmlPreview.fileName)}
                >
                  <Download size={13} /> {t('下载独立 HTML 分享', 'Download Standalone HTML')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={savingHtml}
                  onClick={handleSaveDraftHtmlToDisk}
                >
                  <FolderDown size={13} /> {savingHtml ? t('保存中...', 'Saving...') : t('存至本地 复盘简报HTML/', 'Save to Local 复盘简报HTML/')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDraftHtmlPreview(null)}>
                  <X size={16} />
                </button>
              </div>
            </div>
            <iframe
              ref={draftIframeRef}
              sandbox="allow-scripts allow-modals allow-popups allow-popups-to-escape-sandbox"
              title={t('草稿可视化 HTML 预览', 'Draft Visual HTML Preview')}
              srcDoc={draftHtmlPreview.html}
              style={{ flex: 1, width: '100%', minHeight: 0, border: 'none', background: 'var(--bg)' }}
            />
          </div>
        </div>
      )}
    </div>
  );
};
