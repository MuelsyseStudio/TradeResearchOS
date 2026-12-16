import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Bot,
  CheckCircle2,
  Database,
  EyeOff,
  Globe,
  KeyRound,
  Keyboard,
  Languages,
  Layers,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
  Moon,
  Palette,
  Plus,
  Search,
  Sliders,
  SlidersHorizontal,
  StickyNote,
  Sun,
  Zap,
} from 'lucide-react';
import {
  api,
  clearWorkspaceDetailCache,
  hydrateWorkspaceCardDetail,
  mergeHydratedEntityIntoWorkspace,
  setClientWorkspaceRoot,
} from './api';
import { useI18n } from './i18n';
import { setAvailableMethodologyCardIds } from './utils/methodologyCardRegistry';
import { CRYPTO_ENABLED, IS_COMMERCIAL_EDITION, IS_OPEN_SOURCE_EDITION, IS_EMAIL_APPROVAL_EDITION, RESEARCH_ONLY_MODE } from './config/edition';
import { setClientEntitlements } from './config/entitlements';
import type {
  ActiveTab,
  AiSafeConfig,
  AuditReport,
  BackgroundJobSummary,
  BrandStateResponse,
  DataSourceChannelId,
  DataSourceConfigResponse,
  EntitlementsSnapshot,
  EntityRef,
  EulaStatusInfo,
  LicenseStatusInfo,
  MarketTempSubView,
  MutationPreview,
  QuickDraftNotePayload,
  SecuritySearchItem,
  UpgradeRequiredEventDetail,
  WorkbenchMode,
  WorkspaceCardDetailResponse,
  WorkspaceData,
  WorkspaceHydratableKind,
  WorkspaceProfileInfo,
} from './types';
import { KnowledgeReview } from './components/KnowledgeReview';
import { Sidebar } from './components/Sidebar';
import { BrandMark } from './components/BrandMark';
import { ModuleIcon } from './components/ModuleIcon';
import {
  MODULE_MAP,
  MODULE_REGISTRY,
  SHELL_LAYOUTS,
  UI_THEMES,
  applyUiCustomizationToDom,
  getThemeBaseMode,
  loadUiCustomization,
  saveUiCustomization,
  type ShellLayoutId,
  type UiCustomizationState,
} from './config/uiCustomization';
import { reloadCitationVerificationsForWorkspace, setLastOpenedEdgeContext } from './utils/citationVerifyStore';
import type { DailyReviewIntelRef } from './utils/dailyReviewIntelStore';
import {
  loadUserUiPrefs,
  saveUserUiPrefs,
  type UserUiPreferences,
} from './utils/userUiPrefs';
import type { XueqiuAuthTriggerDetail } from './components/XueqiuLoginModal';
import { PageErrorBoundary } from './components/PageErrorBoundary';
import { KeepAlivePane } from './components/KeepAlivePane';
import { ToastStack, inferToastLevel, type ToastItem, type ToastLevel } from './components/ToastStack';
import { ModuleHelp } from './components/ModuleHelp';
import { MarketTickerStrip } from './components/MarketTickerStrip';
import { TerminalStatusBar } from './components/TerminalStatusBar';
import { SlimeBotProvider, useSlimeBotCore } from './contexts/SlimeBotContext';
import { ReplayProvider, ReplayTopBanner, ReplayMuteNotice, useReplay } from './contexts/ReplayContext';
import { HoverKlineProvider } from './contexts/HoverKlineContext';
import { AlertStreamProvider } from './contexts/AlertStreamContext';
import { EventStreamProvider, useEventStreamStatus, useSseEvent } from './contexts/EventStreamContext';
import { WorkspaceRecoveryBanner } from './components/WorkspaceRecoveryBanner';
import { sanitizeDisplayText } from './utils/sanitizeDisplayText';

export function sanitizeUiJobText(raw: string | null | undefined): string {
  return sanitizeDisplayText(raw);
}
import type {
  AddPriceAlertEventDetail,
  AskSlimeBotStockEventDetail,
  OpenFullscreenStockEventDetail,
} from './types-v4';
import type {
  AttachedAlertEvidence,
  ChartDraftEvidenceContext,
  FullscreenStockOpenOptions,
  QuickAnalyzeHandoffContext,
} from './types/phase1-evidence';
import { alertTriggerRecordToEvidence } from './services/phase1-client';
import { getAiProviderBadgeText, isAiProviderReady } from './components/AiProviderPicker';
import { DashboardPage } from './pages/DashboardPage';

export const SlimeBotEventBridge: React.FC = () => {
  const { setContextPill, setDockDrawerOpen, setInputText, addPriceAlertQuick } = useSlimeBotCore();
  const { asOfDate: replayAsOfDate, isReplaying } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;

  useEffect(() => {
    const onAskStock = (e: Event) => {
      const detail = (e as CustomEvent<
        AskSlimeBotStockEventDetail & { asOfDate?: string | null; isReplaying?: boolean }
      >).detail;
      if (!detail?.secid) return;
      const code = detail.code || detail.secid.replace(/^\d+\./, '');
      const name = detail.name || code;
      const effectiveAsOf = detail.asOfDate || (isReplaying ? replayAsOfDate : null);
      setContextPill({
        secid: detail.secid,
        code,
        name,
        label: `${name}(${code})`,
      });
      if (detail.prompt) {
        const nextPrompt =
          effectiveAsOf && !detail.prompt.includes(effectiveAsOf)
            ? `研究日：${effectiveAsOf}。${detail.prompt}`
            : detail.prompt;
        setInputText(nextPrompt);
      } else if (effectiveAsOf) {
        setInputText(
          `研究日：${effectiveAsOf}。请基于历史截面 ${effectiveAsOf} 的 K 线与形态，结合三库方法论分析 ${name}(${code})`
        );
      }
      setDockDrawerOpen(true);
    };

    const onAddPriceAlert = (e: Event) => {
      if (isReplaying || isReplayingRef.current) return;
      const detail = (e as CustomEvent<AddPriceAlertEventDetail>).detail;
      if (!detail?.secid || detail.price == null || !Number.isFinite(Number(detail.price))) return;
      void addPriceAlertQuick({
        secid: detail.secid,
        name: detail.name || detail.secid,
        price: Number(detail.price),
        condition: detail.condition || 'price_above',
      });
    };

    window.addEventListener('srw:ask-slimebot-stock', onAskStock);
    window.addEventListener('srw:add-price-alert', onAddPriceAlert);
    return () => {
      window.removeEventListener('srw:ask-slimebot-stock', onAskStock);
      window.removeEventListener('srw:add-price-alert', onAddPriceAlert);
    };
  }, [addPriceAlertQuick, isReplaying, replayAsOfDate, setContextPill, setDockDrawerOpen, setInputText]);

  return null;
};

// 路由级与重型弹窗代码分割（React.lazy）：将 klinecharts 及 15 个非首屏页面彻底移出首屏包
function lazyWithRetry<T extends React.ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
): React.LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await loader();
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      if (/dynamically imported module|Loading chunk|Failed to fetch/i.test(msg)) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return await loader();
      }
      throw err;
    }
  });
}

const WorkspaceLicenseModal = lazyWithRetry(() =>
  import('./components/WorkspaceLicenseModal').then((m) => ({ default: m.WorkspaceLicenseModal }))
);
const StockFullscreenModal = lazyWithRetry(() =>
  import('./components/StockFullscreenModal').then((m) => ({ default: m.StockFullscreenModal }))
);
const SlimeBotWidget = lazyWithRetry(() =>
  import('./components/SlimeBotWidget').then((m) => ({ default: m.SlimeBotWidget }))
);
const BotBottomDock = lazyWithRetry(() =>
  import('./components/BotBottomDock').then((m) => ({ default: m.BotBottomDock }))
);
const BotPipWindow = lazyWithRetry(() =>
  import('./components/BotPipWindow').then((m) => ({ default: m.BotPipWindow }))
);
const SignalStreamDrawer = lazyWithRetry(() =>
  import('./components/SignalStreamDrawer').then((m) => ({ default: m.SignalStreamDrawer }))
);
const DataSourceModal = lazyWithRetry(() =>
  import('./components/DataSourceModal').then((m) => ({ default: m.DataSourceModal }))
);
const AiConfigModal = lazyWithRetry(() =>
  import('./components/AiConfigModal').then((m) => ({ default: m.AiConfigModal }))
);
const XueqiuLoginModal = lazyWithRetry(() =>
  import('./components/XueqiuLoginModal').then((m) => ({ default: m.XueqiuLoginModal }))
);
const BrandCustomizeModal = lazyWithRetry(() =>
  import('./components/BrandCustomizeModal').then((m) => ({ default: m.BrandCustomizeModal }))
);
const WorkspaceCustomizeDrawer = lazyWithRetry(() =>
  import('./components/WorkspaceCustomizeDrawer').then((m) => ({ default: m.WorkspaceCustomizeDrawer }))
);
const QuickNotesModal = lazyWithRetry(() =>
  import('./components/QuickNotesModal').then((m) => ({ default: m.QuickNotesModal }))
);
const RoleOnboardingModal = lazyWithRetry(() =>
  import('./components/RoleOnboardingModal').then((m) => ({ default: m.RoleOnboardingModal }))
);
const EulaOnboardingModal = lazyWithRetry(() =>
  import('./components/EulaOnboardingModal').then((m) => ({ default: m.EulaOnboardingModal }))
);
const UpgradeGateModal = lazyWithRetry(() =>
  import('./components/UpgradeGateModal').then((m) => ({ default: m.UpgradeGateModal }))
);
const ShortcutHelpModal = lazyWithRetry(() =>
  import('./components/ShortcutHelpModal').then((m) => ({ default: m.ShortcutHelpModal }))
);
const DiffConfirmModal = lazyWithRetry(() =>
  import('./components/DiffConfirmModal').then((m) => ({ default: m.DiffConfirmModal }))
);
const EntityPreviewDrawer = lazyWithRetry(() =>
  import('./components/EntityPreviewDrawer').then((m) => ({ default: m.EntityPreviewDrawer }))
);
const CommandPalette = lazyWithRetry(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);

const AppSseBridge: React.FC<{
  hasRunningJobs: boolean;
  isReplaying: boolean;
  onJobUpdate: (job: BackgroundJobSummary) => void;
  onFallbackRefreshJobs: () => Promise<void>;
  onPipelineSummary: (summary: {
    intelPendingCount?: number;
    techAlertCount?: number;
    techHighSeverityCount?: number;
  }) => void;
  onWorkspaceEpochBump: (epoch: number) => void;
}> = ({
  hasRunningJobs,
  isReplaying,
  onJobUpdate,
  onFallbackRefreshJobs,
  onPipelineSummary,
  onWorkspaceEpochBump,
}) => {
  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef(sseConnected);
  sseConnectedRef.current = sseConnected;
  const lastSeenEpochRef = useRef<number | null>(null);
  const onBumpRef = useRef(onWorkspaceEpochBump);
  onBumpRef.current = onWorkspaceEpochBump;
  const onFallbackRefreshJobsRef = useRef(onFallbackRefreshJobs);
  onFallbackRefreshJobsRef.current = onFallbackRefreshJobs;

  useSseEvent(
    'connected',
    (payload) => {
      if (typeof payload?.workspaceEpoch === 'number' && Number.isFinite(payload.workspaceEpoch)) {
        const prevEpoch = lastSeenEpochRef.current;
        lastSeenEpochRef.current = payload.workspaceEpoch;
        if (prevEpoch !== null && payload.workspaceEpoch !== prevEpoch) {
          onBumpRef.current(payload.workspaceEpoch);
        }
      }
    },
    !isReplaying
  );

  useSseEvent(
    'resync_required',
    (payload) => {
      const ep =
        typeof payload?.workspaceEpoch === 'number' && Number.isFinite(payload.workspaceEpoch)
          ? payload.workspaceEpoch
          : lastSeenEpochRef.current ?? 0;
      if (typeof payload?.workspaceEpoch === 'number' && Number.isFinite(payload.workspaceEpoch)) {
        lastSeenEpochRef.current = payload.workspaceEpoch;
      }
      onBumpRef.current(ep);
      void onFallbackRefreshJobsRef.current();
    },
    !isReplaying
  );

  useSseEvent(
    'job_update',
    (payload) => {
      if (payload?.job && payload.job.id) {
        onJobUpdate(payload.job);
      }
    },
    !isReplaying
  );

  useSseEvent(
    'pipeline_update',
    (payload) => {
      if (payload?.summary) {
        onPipelineSummary(payload.summary);
      }
    },
    !isReplaying
  );

  useSseEvent(
    'workspace_epoch',
    (payload) => {
      const ep = Number(payload?.epoch);
      if (Number.isFinite(ep) && lastSeenEpochRef.current !== null && ep !== lastSeenEpochRef.current) {
        lastSeenEpochRef.current = ep;
        onBumpRef.current(ep);
      } else if (Number.isFinite(ep)) {
        lastSeenEpochRef.current = ep;
      }
    },
    !isReplaying
  );

  // Fallback polling ONLY when SSE is unavailable and jobs are actively running
  useEffect(() => {
    if (isReplaying || !hasRunningJobs || sseConnected) return;
    const timer = window.setInterval(() => {
      if (sseConnectedRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void onFallbackRefreshJobs();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasRunningJobs, isReplaying, sseConnected, onFallbackRefreshJobs]);

  return null;
};
const WatchlistPage = lazyWithRetry(() => import('./pages/WatchlistPage').then((m) => ({ default: m.WatchlistPage })));
const MarketTemperaturePage = lazyWithRetry(() => import('./pages/MarketTemperaturePage').then((m) => ({ default: m.MarketTemperaturePage })));
const EtfFlowPage = lazyWithRetry(() => import('./pages/EtfFlowPage').then((m) => ({ default: m.EtfFlowPage })));
const TechnicalLabPage = lazyWithRetry(() => import('./pages/TechnicalLabPage').then((m) => ({ default: m.TechnicalLabPage })));
const TradeLedgerPage = lazyWithRetry(() => import('./pages/TradeLedgerPage').then((m) => ({ default: m.TradeLedgerPage })));
const BacktestLabPage = lazyWithRetry(() => import('./pages/BacktestLabPage').then((m) => ({ default: m.BacktestLabPage })));
const IntelHubPage = lazyWithRetry(() => import('./pages/IntelHubPage').then((m) => ({ default: m.IntelHubPage })));
const MethodologyPage = lazyWithRetry(() => import('./pages/MethodologyPage').then((m) => ({ default: m.MethodologyPage })));
const CognitionPage = lazyWithRetry(() => import('./pages/CognitionPage').then((m) => ({ default: m.CognitionPage })));
const LedgerPage = lazyWithRetry(() => import('./pages/LedgerPage').then((m) => ({ default: m.LedgerPage })));
const MaintenancePage = lazyWithRetry(() => import('./pages/MaintenancePage').then((m) => ({ default: m.MaintenancePage })));

const TAB_TITLES: Record<ActiveTab, { title: string; titleEn: string; subtitle: string; subtitleEn: string }> = {
  dashboard: {
    title: '研究总览驾驶舱',
    titleEn: 'Research Cockpit',
    subtitle: '盘前预检收件箱 · 10态情绪红绿灯 · 三库实时状态 · 评分轨迹 · 高频卡可信度',
    subtitleEn: 'Preflight Inbox · 10-State Market Regime · 3-Library Truth · Credibility',
  },
  market_temp: {
    title: '市场温度与大盘',
    titleEn: 'Market Temperature & Index Regime',
    subtitle: '跨市场整体温度 · A股短线情绪双核对照 · 板块热度与涨跌分布 · 大盘三线趋势通道与每日参考仓位',
    subtitleEn: 'Cross-Market Breadth Temperature · Short-Term Sentiment · Trend Channel & Daily Position Model',
  },
  etf_flow: {
    title: 'ETF 盘中资金流向与官方申赎中心',
    titleEn: 'Institutional ETF Flows & Shares',
    subtitle: '20大宽基分钟成交节奏 · 五层ETF二级估算与IOPV折溢价 · 盘后官方份额推导与22日热力 · 主题等权分时',
    subtitleEn: 'Core-20 Intraday Pacing · 5-Layer IOPV & Official Creation/Redemption · Theme Intraday',
  },
  watchlist: {
    title: CRYPTO_ENABLED ? '全球多市场 · 期货 · 加密实时盯盘' : '全球多市场股市与期货实时盯盘',
    titleEn: CRYPTO_ENABLED ? 'Global Equities, World Futures & Crypto' : 'Global Equities & World Futures',
    subtitle: CRYPTO_ENABLED
      ? 'A股 / 美股 / 港股 / 台股 / 韩股 / 法股 / 英股 / 日德 / 世界期货 / BTC 24/7 + 顶部盘面温度'
      : 'A股 / 美股 / 港股 / 台股 / 韩股 / 法股 / 英股 / 日德 / 世界大宗期货 + 顶部盘面温度',
    subtitleEn: CRYPTO_ENABLED
      ? 'CN · US · HK · TW · KR · FR · UK · JP · DE · Global Futures · Crypto 24/7'
      : 'CN · US · HK · TW · KR · FR · UK · JP · DE · Global Futures',
  },
  technical: {
    title: '技术流派 · 预警与支撑压力位',
    titleEn: 'Technical Lab & S/R Levels',
    subtitle: '跨日10态情绪链 · 卡片漂移审计 · R倍数仓位风控 · 监管异动红线 · 6流派共振点位',
    subtitleEn: 'Multi-School S/R · Trendlines · R-Multiple Sizing · Rule Drift Audit',
  },
  trades: {
    title: '实盘 / 模拟交易账本与归因中心',
    titleEn: 'Trade Ledger & Attribution',
    subtitle: 'CSV/AI截图交割单导入 · B/S点位直绘K线 · 卖飞/逃顶审计 · 方法论卡片实战胜率与坏习惯成本',
    subtitleEn: 'Trade Import · K-Line B/S Markers · Card Win-Rate & Mistake Cost',
  },
  backtest: {
    title: '策略回测实验室 · 多市场量化回测',
    titleEn: 'Multi-Market Strategy Backtest Lab',
    subtitle: CRYPTO_ENABLED
      ? '100%原创多市场撮合内核 (A股T+1涨跌停 / 美股T+0 / 港股每手 / 加密24×7) · 本地行情仓 · K线B/S复盘 · 方法论卡片AI转译'
      : '100%原创多市场撮合内核 (A股T+1涨跌停 / 美股T+0 / 港股每手 / 全球期货) · 本地行情仓 · K线B/S复盘 · 方法论卡片AI转译',
    subtitleEn: 'Original Event-Driven Engine · Local Market Store · Visual & Python Strategies · K-Line B/S Replay',
  },
  intel: {
    title: '情报信源与定时进化中心',
    titleEn: 'Intel Hub & Auto-Evolution',
    subtitle: '知识星球 + 微信公众号双向桥接 + 本地研报目录 + 公开电报/RSS · 三轨分流提纯至候选收件箱',
    subtitleEn: 'Multi-Channel Research Ingestion & Local Vault Batch Migration',
  },
  methodology: {
    title: '方法论卡片库',
    titleEn: 'Methodology Cards',
    subtitle: '回答“应当怎样研究和交易” · 冲突矩阵 · 复盘校准',
    subtitleEn: 'Trading & Research Rules · Conflict Matrix · Post-Review Calibration',
  },
  cognition: {
    title: '行业前沿认知库',
    titleEn: 'Industry Cognition Library',
    subtitle: '回答“产业正在发生什么” · 事实 / 产业含义 / A股映射严格分离',
    subtitleEn: 'Facts · Industry Implications · Stock Mappings · Evidence Grading',
  },
  ledger: {
    title: RESEARCH_ONLY_MODE ? '研判与复盘台账' : '研判与复盘台账（短线 + 投研统一复盘）',
    titleEn: 'Unified Review & Judgment Ledger',
    subtitle: RESEARCH_ONLY_MODE
      ? '标的研判与日度复盘一体化台账 · T+N 假设追踪 · 否决池 · 周/月报 HTML'
      : '短线情绪/连板周期 + 题材趋势/产业逻辑一体化复盘 · T+N 追踪 · 否决池 · 周/月报 HTML',
    subtitleEn: RESEARCH_ONLY_MODE
      ? 'Thesis Judgment & Daily Reviews · T+N Tracking · Veto Ledger'
      : 'Short-Term Tape + Theme Trend & Industry Logic · T+N Tracking · Veto Ledger',
  },
  maintenance: {
    title: '质检 · 推送调度 · 备份中心',
    titleEn: 'Audit, Scheduler & Backups',
    subtitle: '三库质检 · 盘中定时巡检 & 飞书/企微/钉钉/Bark Webhook 推送 · 原子快照与一键回滚',
    subtitleEn: 'Integrity Checks · Webhook Dispatch · Atomic Snapshots & Rollback',
  },
  st_watch: {
    title: '短线全景看盘驾驶舱',
    titleEn: 'Short-Term Tape Cockpit',
    subtitle: '板块→成分股→分时/K线/五档盘口全联动 · 拖拽调栏与自由模块定制 · 盘面温度 & 短线精灵',
    subtitleEn: 'Linked Sector/Chart/OrderBook · Resizable Customizable Panes · Live Sprite',
  },
  st_ladder: {
    title: '连板天梯 · 情绪周期 · 竞价雷达',
    titleEn: 'Board Ladder, Emotion Cycle & Auction',
    subtitle: '逐级晋级率与首封时间 · 4联短线龙头情绪周期曲线 · 涨停封单额与封流比 Top10',
    subtitleEn: 'Promotion Rates · 4-Chart Leader Emotion Cycle · Seal Order Intensity',
  },
  st_clouds: {
    title: '题材云图 & 情绪封单云图',
    titleEn: 'Theme & Emotion Seal Treemaps',
    subtitle: '全A成交额面积×涨跌热力云图 · 全市场涨停封单金额按题材分组下钻',
    subtitleEn: 'Turnover-Weighted Sector Heatmap · Limit-Up Seal Order Treemap',
  },
  st_anomaly: {
    title: 'A股异动中心 · 严重异动与重点监控',
    titleEn: 'A-Share Severe Anomaly & Monitor Center',
    subtitle: '10日(+100%) / 30日(+200%) 基准偏离值实时精确测算 · 停牌核查公告 · 联动监管异动红线规则',
    subtitleEn: '10D (+100%) & 30D (+200%) Deviation Radar · Regulatory Anomaly Redline Sync',
  },
  st_themes: {
    title: '题材小表格 · 四象限轮动 · 区间统计',
    titleEn: 'Theme Matrix, Quadrant & Range Stats',
    subtitle: '热点分层小表格 & 个人认知库产业链 · 60日×5日板块四象限 · 大盘K线拖拽区间涨幅榜（复盘统一归口至台账）',
    subtitleEn: 'Chain Matrix · 4-Quadrant Sector Rotation · Brushable Range Stats',
  },
  st_lhb: {
    title: 'A股龙虎榜与席位资金',
    titleEn: 'Dragon-Tiger List & Flows',
    subtitle: '近10日上榜数量与净额趋势 · 单日/三日榜净买明细 · 点击直达全屏个股研究',
    subtitleEn: '10-Day LHB Trend · Buy/Sell Breakdown · One-Click Fullscreen Research',
  },
};

const AppInner: React.FC = () => {
  const { lang, toggleLang, colorConvention, toggleColorConvention, t } = useI18n();
  const { isReplaying, asOfDate: replayAsOfDate } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const replayAsOfDateRef = useRef(replayAsOfDate);
  replayAsOfDateRef.current = replayAsOfDate;
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const workspaceRef = useRef<WorkspaceData | null>(null);
  workspaceRef.current = workspace;
  const fullHydrateInflightRef = useRef<{ key: string; promise: Promise<WorkspaceData | null> } | null>(null);
  const [audit, setAudit] = useState<AuditReport | null>(null);

  const methodCardIdsKey = useMemo(
    () => (workspace ? (workspace.methodology?.cards || []).map((c) => c.id).join(',') : ''),
    [workspace?.methodology?.cards]
  );

  useEffect(() => {
    if (!workspace) {
      setAvailableMethodologyCardIds(null);
      return;
    }
    setAvailableMethodologyCardIds((workspace.methodology?.cards || []).map((c) => c.id));
  }, [Boolean(workspace), methodCardIdsKey]);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [xueqiuAuthTrigger, setXueqiuAuthTrigger] = useState<XueqiuAuthTriggerDetail | null>(null);

  useEffect(() => {
    const onXueqiuAuth = (ev: Event) => {
      const detail = (ev as CustomEvent<XueqiuAuthTriggerDetail>).detail || {};
      setXueqiuAuthTrigger({ ...detail });
    };
    window.addEventListener('srw-xueqiu-auth-required', onXueqiuAuth as EventListener);
    return () => window.removeEventListener('srw-xueqiu-auth-required', onXueqiuAuth as EventListener);
  }, []);

  const [workbenchMode, setWorkbenchMode] = useState<WorkbenchMode>(() => {
    if (RESEARCH_ONLY_MODE) return 'research';
    try {
      return (localStorage.getItem('srw-mode') as WorkbenchMode) === 'short_term' ? 'short_term' : 'research';
    } catch {
      return 'research';
    }
  });
  const initialResolvedTab = useMemo<ActiveTab>(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('tab') === 'intel' || sp.get('xqClip') === '1') return 'intel';
      if (sp.get('tab') === 'market_temp') return 'market_temp';
    } catch {
      // ignore
    }
    if (RESEARCH_ONLY_MODE) return 'dashboard';
    try {
      return localStorage.getItem('srw-mode') === 'short_term' ? 'st_watch' : 'dashboard';
    } catch {
      return 'dashboard';
    }
  }, []);
  const [activeTab, setActiveTab] = useState<ActiveTab>(initialResolvedTab);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const [fullscreenStockQuery, setFullscreenStockQuery] = useState<string | null>(null);
  const [fullscreenAlertContext, setFullscreenAlertContext] = useState<AttachedAlertEvidence | null>(null);
  const [lastStockQuery, setLastStockQuery] = useState<string>('');
  const [firstWatchlistSecid, setFirstWatchlistSecid] = useState<string>('');
  const [stLinkedSecid, setStLinkedSecid] = useState<string | null>(null);
  const [workspaceEpoch, setWorkspaceEpoch] = useState<number>(0);
  const workspaceGenRef = useRef<number>(0);
  const loadSeqRef = useRef<number>(0);
  const activeWorkspaceRootRef = useRef<string>('');
  const [visitedTabs, setVisitedTabs] = useState<Set<ActiveTab>>(() => new Set<ActiveTab>([initialResolvedTab]));
  const standaloneStockInitial = useMemo(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('standalone') === 'stock') {
        return (sp.get('secid') || sp.get('q') || '1.000001').trim();
      }
    } catch {
      // ignore
    }
    return '';
  }, []);
  const [standaloneSecid, setStandaloneSecid] = useState<string>(standaloneStockInitial);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('srw-sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [sidebarExpandOverride, setSidebarExpandOverride] = useState<boolean>(false);
  const [pinnedBottomBar, setPinnedBottomBar] = useState<boolean>(() => {
    try {
      return localStorage.getItem('srw-pinned-bottom-bar') === '1';
    } catch {
      return false;
    }
  });
  const [slimeHidden, setSlimeHidden] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('srw-slime-hidden');
      if (saved === '1') return true;
      if (saved === '0') return false;
      // 商业版首次默认关闭悬浮萌系挂件，保持严肃简洁；个人版默认保留悬浮挂件
      return IS_COMMERCIAL_EDITION;
    } catch {
      return IS_COMMERCIAL_EDITION;
    }
  });
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [topbarScrolled, setTopbarScrolled] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [customizeTab, setCustomizeTab] = useState<'themes' | 'layouts' | 'modules'>('themes');
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [quickNotesOpen, setQuickNotesOpen] = useState(false);
  useEffect(() => { if (isReplaying) setQuickNotesOpen(false); }, [isReplaying]);
  const prefsRef = useRef<HTMLDivElement | null>(null);

  const [uiCustom, setUiCustom] = useState<UiCustomizationState>(() => loadUiCustomization());
  const lastNonZenLayoutRef = useRef<ShellLayoutId>(
    uiCustom.layoutId === 'zen' ? 'sidebar' : uiCustom.layoutId
  );
  const theme: 'light' | 'dark' = getThemeBaseMode(uiCustom.themeId);

  const updateUiCustom = useCallback((updater: UiCustomizationState | ((prev: UiCustomizationState) => UiCustomizationState)) => {
    setUiCustom((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next.layoutId !== 'zen') {
        lastNonZenLayoutRef.current = next.layoutId;
      }
      saveUiCustomization(next);
      return next;
    });
  }, []);

  const openCustomizeDrawer = useCallback((initial: 'themes' | 'layouts' | 'modules' = 'themes') => {
    setPrefsOpen(false);
    setCustomizeTab(initial);
    setCustomizeOpen(true);
  }, []);

  const handleChangeWorkbenchMode = useCallback((mode: WorkbenchMode) => {
    const effectiveMode: WorkbenchMode = RESEARCH_ONLY_MODE ? 'research' : mode;
    setWorkbenchMode(effectiveMode);
    try {
      localStorage.setItem('srw-mode', effectiveMode);
    } catch {
      // ignore storage access errors
    }
    setActiveTab((cur) => {
      const list = uiCustom.enabledModules[effectiveMode] || [];
      if (list.includes(cur)) return cur;
      if (cur === 'etf_flow' || cur === 'market_temp') return cur;
      if (list.length > 0) return list[0];
      return effectiveMode === 'short_term' ? 'st_watch' : 'dashboard';
    });
  }, [uiCustom.enabledModules]);

  const handleToggleLanguage = useCallback(() => {
    const next = lang === 'zh' ? 'en' : 'zh';
    toggleLang();
    api.saveBotConfig({ language: next }).catch(() => {});
  }, [lang, toggleLang]);

  // Global overlays
  const [cmdOpen, setCmdOpen] = useState(false);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [aiConfig, setAiConfig] = useState<AiSafeConfig | null>(null);
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [workspaceModalTab, setWorkspaceModalTab] = useState<'workspace' | 'license'>('workspace');
  const [workspaceProfile, setWorkspaceProfile] = useState<WorkspaceProfileInfo | null>(null);
  const [licenseStatus, setLicenseStatus] = useState<LicenseStatusInfo | null>(null);
  const [entitlementsStatus, setEntitlementsStatus] = useState<EntitlementsSnapshot | null>(null);
  const [eulaStatus, setEulaStatus] = useState<EulaStatusInfo | null>(null);
  const [upgradeGateDetail, setUpgradeGateDetail] = useState<UpgradeRequiredEventDetail | null>(null);
  const [uiPrefs, setUiPrefs] = useState<UserUiPreferences>(() => loadUserUiPrefs());
  const [partnerForceFocus, setPartnerForceFocus] = useState(false);
  const [roleWizardOpen, setRoleWizardOpen] = useState(false);
  const [brandModalOpen, setBrandModalOpen] = useState(false);
  const [brandState, setBrandState] = useState<BrandStateResponse | null>(null);
  const [dataSourceModalOpen, setDataSourceModalOpen] = useState(false);
  const [dataSourceInitialChannel, setDataSourceInitialChannel] = useState<DataSourceChannelId>('cn_quotes');
  const [dataSourceConfig, setDataSourceConfig] = useState<DataSourceConfigResponse | null>(null);
  const [previewEntity, setPreviewEntity] = useState<EntityRef | null>(null);
  const [previewEdgeKey, setPreviewEdgeKey] = useState<string | null>(null);

  // English users land on the global markets tab, where bring-your-own-key providers live.
  const openDataSourceModal = useCallback(
    (channel?: DataSourceChannelId) => {
      setDataSourceInitialChannel(channel ?? (lang === 'en' ? 'global_markets' : 'cn_quotes'));
      setDataSourceModalOpen(true);
    },
    [lang]
  );
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Pending navigation targets inside pages
  const [targetMethodCard, setTargetMethodCard] = useState<string | null>(null);
  const [targetConflict, setTargetConflict] = useState<string | null>(null);
  const [targetMethodModal, setTargetMethodModal] = useState<'createCard' | 'aiIngest' | null>(null);
  const [targetCogCard, setTargetCogCard] = useState<string | null>(null);
  const [targetCogModal, setTargetCogModal] = useState<'createCard' | 'aiIngest' | null>(null);
  const [targetDailyId, setTargetDailyId] = useState<string | null>(null);
  const [targetJudgeId, setTargetJudgeId] = useState<string | null>(null);
  const [targetLedgerMode, setTargetLedgerMode] = useState<'createDaily' | 'createJudgment' | null>(null);
  const [targetJudgeQuery, setTargetJudgeQuery] = useState<string | null>(null);
  const ledgerNavSeqRef = useRef<number>(0);
  const [ledgerNavReq, setLedgerNavReq] = useState<{
    subView: 'createDaily' | 'createJudgment' | 'daily' | 'judgments' | 'tracker' | 'periodic' | 'anchors';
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
  } | null>(null);

  const navigateLedger = useCallback(
    (req: {
      subView: 'createDaily' | 'createJudgment' | 'daily' | 'judgments' | 'tracker' | 'periodic' | 'anchors';
      dailyId?: string | null;
      judgmentId?: string | null;
      judgeQuery?: string | null;
      judgeDimension?: 'industry' | 'technical' | 'theme' | 'leader' | null;
      evidenceSnapshotId?: string | null;
      evidenceSummary?: ChartDraftEvidenceContext | null;
      alertContext?: AttachedAlertEvidence | null;
      intelRef?: DailyReviewIntelRef | null;
      macroSummaryDraft?: string | null;
    }) => {
      const nonce = ++ledgerNavSeqRef.current;
      setTargetDailyId(req.dailyId || null);
      setTargetJudgeId(req.judgmentId || null);
      setTargetLedgerMode(req.subView === 'createDaily' || req.subView === 'createJudgment' ? req.subView : null);
      setTargetJudgeQuery(req.judgeQuery || null);
      setLedgerNavReq({ ...req, nonce });
      setVisitedTabs((prev) => {
        if (prev.has('ledger')) return prev;
        const ordered = [...prev, 'ledger' as ActiveTab].slice(-4);
        return new Set<ActiveTab>(ordered);
      });
      setActiveTab('ledger');
    },
    []
  );
  const [targetTechnicalQuery, setTargetTechnicalQuery] = useState<string | null>(null);
  const [targetTechnicalAccount, setTargetTechnicalAccount] = useState<'real' | 'sim'>('real');
  const [marketTempSubView, setMarketTempSubView] = useState<MarketTempSubView>('temperature');
  const intelEveningNavSeqRef = useRef<number>(0);
  const [intelEveningNav, setIntelEveningNav] = useState<{ date: string; nonce: number } | null>(null);

  const openTab = useCallback((tab: ActiveTab) => {
    setVisitedTabs((prev) => {
      if (prev.has(tab)) return prev;
      const ordered = [...prev, tab].slice(-4);
      return new Set<ActiveTab>(ordered);
    });
    setActiveTab(tab);
  }, []);

  const openEveningBoard = useCallback(
    (date?: string | null) => {
      const cleanDate = String(date || '').trim();
      const nonce = ++intelEveningNavSeqRef.current;
      setIntelEveningNav({ date: cleanDate, nonce });
      openTab('intel');
    },
    [openTab]
  );

  const openMarketTemp = useCallback(
    (subView?: MarketTempSubView) => {
      setMarketTempSubView(subView || 'temperature');
      openTab('market_temp');
    },
    [openTab]
  );
  const [cmdHintMode, setCmdHintMode] = useState<'all' | 'stock'>('all');
  const [activeStockCtx, setActiveStockCtx] = useState<{ secid: string; code: string; name: string } | null>(null);
  const [pendingDraftNote, setPendingDraftNote] = useState<QuickDraftNotePayload | null>(null);
  const [techRadarSummary, setTechRadarSummary] = useState<{
    totalAlerts: number | null;
    highSeverityCount: number | null;
  }>({
    totalAlerts: null,
    highSeverityCount: null,
  });
  const [intelPendingCount, setIntelPendingCount] = useState<number | null>(null);

  // 全局后台 AI 任务队列（切页/刷新不中断）
  const [jobs, setJobs] = useState<BackgroundJobSummary[]>([]);

  // Confirmation Gate (Diff Modal) state
  const [pendingMutation, setPendingMutation] = useState<{
    action: string;
    payload: Record<string, unknown>;
    preview: MutationPreview;
    onSuccess?: (commitRes?: any) => void;
  } | null>(null);
  const [pendingProjection, setPendingProjection] = useState<{ id: string; root: string; states: Record<string, string> } | null>(null);
  const [committing, setCommitting] = useState(false);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback((msg: string, level?: ToastLevel) => {
    const safeMsg = sanitizeUiJobText(msg);
    const resolvedLevel = level || inferToastLevel(safeMsg);
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev.slice(-4), { id, message: safeMsg, level: resolvedLevel }]);
    const duration = resolvedLevel === 'error' || resolvedLevel === 'warning' ? 6800 : 4800;
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, duration);
  }, []);

  const handleCycleTheme = useCallback(() => {
    updateUiCustom((prev) => {
      const idx = UI_THEMES.findIndex((x) => x.id === prev.themeId);
      const nextTheme = UI_THEMES[(idx + 1) % UI_THEMES.length];
      showToast(`已切换主题：${nextTheme.labelZh}`, 'info');
      return { ...prev, themeId: nextTheme.id };
    });
  }, [updateUiCustom, showToast]);

  const handleCycleLayout = useCallback(() => {
    updateUiCustom((prev) => {
      const idx = SHELL_LAYOUTS.findIndex((x) => x.id === prev.layoutId);
      const nextLayout = SHELL_LAYOUTS[(idx + 1) % SHELL_LAYOUTS.length];
      showToast(`已切换页面布局：${nextLayout.labelZh}`, 'info');
      return { ...prev, layoutId: nextLayout.id };
    });
  }, [updateUiCustom, showToast]);

  const handleToggleZenLayout = useCallback(() => {
    updateUiCustom((prev) => {
      if (prev.layoutId === 'zen') {
        const back = lastNonZenLayoutRef.current || 'sidebar';
        showToast('已退出专注禅模式', 'info');
        return { ...prev, layoutId: back };
      }
      lastNonZenLayoutRef.current = prev.layoutId;
      showToast('已进入专注禅模式（按 Alt+Z 或点击右上角微条随时退出）', 'info');
      return { ...prev, layoutId: 'zen' };
    });
  }, [updateUiCustom, showToast]);

  const normalizeWorkspaceRoot = useCallback((projectRoot?: string | null) => {
    return String(projectRoot || '')
      .trim()
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  }, []);

  const getWorkspaceStockKey = useCallback(
    (projectRoot?: string | null) => {
      const norm = normalizeWorkspaceRoot(projectRoot);
      return norm ? `srw-last-stock-query::${norm}` : '';
    },
    [normalizeWorkspaceRoot]
  );

  const applyWorkspaceRootTransition = useCallback(
    (nextRootRaw: string, options?: { forceReset?: boolean; keepTabs?: boolean }) => {
      const nextRoot = String(nextRootRaw || '').trim();
      const prevNorm = normalizeWorkspaceRoot(activeWorkspaceRootRef.current);
      const nextNorm = normalizeWorkspaceRoot(nextRoot);
      const rootChanged = Boolean(prevNorm && nextNorm && prevNorm !== nextNorm);
      activeWorkspaceRootRef.current = nextRoot;
      setClientWorkspaceRoot(nextRoot);
      if (options?.forceReset || rootChanged) {
        workspaceGenRef.current += 1;
        setPendingMutation(null);
        setPendingDraftNote(null);
        setActiveStockCtx(null);
        setFullscreenStockQuery(null);
        setFullscreenAlertContext(null);
        setPreviewEntity(null);
        setPreviewEdgeKey(null);
        setLastOpenedEdgeContext(null);
        void reloadCitationVerificationsForWorkspace(nextRoot);
        setStLinkedSecid(null);
        setTargetTechnicalQuery(null);
        setFirstWatchlistSecid('');
        setLastStockQuery('');
        if (!options?.keepTabs) {
          setVisitedTabs(new Set([activeTabRef.current]));
        }
        setWorkspaceEpoch(workspaceGenRef.current);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('srw:workspace-switched'));
        }
        return true;
      }
      return false;
    },
    [normalizeWorkspaceRoot]
  );

  const persistWorkspaceLastStock = useCallback(
    (secid: string) => {
      const wsKey = getWorkspaceStockKey(activeWorkspaceRootRef.current);
      if (!wsKey || !secid) return;
      try {
        localStorage.setItem(wsKey, secid);
      } catch {
        // ignore storage quota errors
      }
    },
    [getWorkspaceStockKey]
  );

  const handleActiveStockChange = useCallback(
    (info: { secid: string; code: string; name: string }, expectedGen?: number) => {
      if (expectedGen !== undefined && expectedGen !== workspaceGenRef.current) return;
      setActiveStockCtx(info);
      if (info.secid) {
        setLastStockQuery(info.secid);
        persistWorkspaceLastStock(info.secid);
      }
    },
    [persistWorkspaceLastStock]
  );

  const handleConsumeStLinked = useCallback(() => setStLinkedSecid(null), []);

  const handleOpenUnifiedReview = useCallback(() => {
    navigateLedger({ subView: 'createDaily' });
  }, [navigateLedger]);

  useEffect(() => {
    if (isReplaying) setFullscreenAlertContext(null);
    else setFullscreenStockQuery(current => current || null);
  }, [isReplaying]);

  useEffect(() => {
    if (isReplaying && targetTechnicalQuery) {
      setTargetTechnicalQuery(null);
    }
  }, [isReplaying, targetTechnicalQuery]);

  useEffect(() => {
    if (isReplaying) {
      setPendingMutation(null);
      setPreviewEntity((prev) => (prev?.kind === 'methodology' ? prev : null));
      setPreviewEdgeKey(null);
      setLastOpenedEdgeContext(null);
      setCmdOpen(false);
    }
  }, [isReplaying]);

  const openTechnical = useCallback(
    (secidOrQuery: string, accountType: 'real' | 'sim' = 'real') => {
      if (isReplaying) {
        showToast(
          t(
            `历史回溯态（${replayAsOfDate}）下技术支撑压力诊断（实时盘口/指标）已自动静默，请先返回最新实时模式`,
            `Technical S/R analysis is muted during historical replay (${replayAsOfDate}); exit replay first`
          ),
          'warning'
        );
        return;
      }
      setTargetTechnicalAccount(accountType === 'sim' ? 'sim' : 'real');
      setTargetTechnicalQuery(secidOrQuery);
      openTab('technical');
    },
    [isReplaying, openTab, replayAsOfDate, showToast, t]
  );

  const openFullscreenStock = useCallback(
    (explicitQuery?: string, explicitName?: string, options?: FullscreenStockOpenOptions) => {
      const cleanedExplicit = String(explicitQuery || '').trim();
      const target = cleanedExplicit || activeStockCtx?.secid || lastStockQuery || firstWatchlistSecid;
      if (isReplaying) {
        setFullscreenStockQuery(target || '');
        return;
      }
      if (target) {
        setFullscreenStockQuery(target);
        setFullscreenAlertContext(options?.alertContext ?? null);
        setLastStockQuery(target);
        if (cleanedExplicit) {
          setActiveStockCtx((prev) => ({
            secid: target,
            code: target.replace(/^\d+\./, ''),
            name: explicitName || (prev?.secid === target ? prev.name : ''),
          }));
        } else if (explicitName) {
          setActiveStockCtx({ secid: target, code: target.replace(/^\d+\./, ''), name: explicitName });
        }
        persistWorkspaceLastStock(target);
        return;
      }
      setCmdHintMode('stock');
      setCmdOpen(true);
      showToast(
        t(
          '当前空间暂无自选标的，请直接输入股票代码或名称（如 600519 / NVDA）打开全屏 K 线或加入自选',
          'No watchlist symbol yet — type a stock ticker or name (e.g. 600519 / NVDA) to open chart or add to watchlist'
        ),
        'info'
      );
    },
    [activeStockCtx?.secid, firstWatchlistSecid, isReplaying, lastStockQuery, persistWorkspaceLastStock, showToast, t]
  );

  const handleAddSecurityToWatchlist = useCallback(
    async (item: SecuritySearchItem) => {
      if (isReplayingRef.current) {
        showToast(
          t(
            `历史回溯态（${replayAsOfDateRef.current || '回溯中'}）下禁止修改实时自选列表`,
            `Adding to live watchlist is blocked during historical replay (${replayAsOfDateRef.current || ''})`
          ),
          'warning'
        );
        return;
      }
      const reqGen = workspaceGenRef.current;
      const reqRootRaw = activeWorkspaceRootRef.current;
      const reqRootNorm = normalizeWorkspaceRoot(reqRootRaw);
      try {
        const res = await api.addWatchlistItem(
          {
            secid: item.secid,
            code: item.code,
            secuCode: item.secuCode,
            name: item.name,
            marketKind: item.marketKind,
            currency: item.currency,
            group: item.marketKind === 'US' ? '美股自选' : item.marketKind === 'HK' ? '港股自选' : 'A股自选',
            note: '',
          },
          true,
          reqRootRaw || undefined
        );
        // 严格核对回放态、工作空间代次、当前活动空间及响应归属，防止切入回放或切空间后延迟回包写入当前态
        if (isReplayingRef.current) return;
        if (reqGen !== workspaceGenRef.current) return;
        const curRootNorm = normalizeWorkspaceRoot(activeWorkspaceRootRef.current);
        if (reqRootNorm && curRootNorm && reqRootNorm !== curRootNorm) return;
        const resRootNorm = normalizeWorkspaceRoot(res?.workspaceRoot);
        if (resRootNorm && curRootNorm && resRootNorm !== curRootNorm) return;
        if (res.alreadyExists) {
          setFirstWatchlistSecid((prev) => prev || item.secid);
          showToast(t(`${item.name} (${item.code}) 已在自选列表中`, `${item.name} (${item.code}) is already in watchlist`), 'info');
          return;
        }
        setFirstWatchlistSecid(item.secid);
        handleActiveStockChange({ secid: item.secid, code: item.code, name: item.name }, reqGen);
        showToast(t(`已将 ${item.name} (${item.code}) 加入当前空间自选`, `Added ${item.name} (${item.code}) to watchlist`), 'success');
      } catch (err: any) {
        if (reqGen !== workspaceGenRef.current || isReplayingRef.current) return;
        showToast(`${t('加入自选失败：', 'Failed to add to watchlist: ')}${err.message}`, 'error');
      }
    },
    [handleActiveStockChange, normalizeWorkspaceRoot, showToast, t]
  );

  const handleDraftNoteAccepted = useCallback(
    async (noteId: string, target: 'cognition' | 'method' | 'judgment') => {
      if (isReplayingRef.current) {
        showToast(
          t(
            `历史回溯态（${replayAsOfDateRef.current || '回溯中'}）下禁止转换盘中闪念`,
            `Converting quick notes is blocked during historical replay (${replayAsOfDateRef.current || ''})`
          ),
          'warning'
        );
        return;
      }
      const reqGen = workspaceGenRef.current;
      const reqRootNorm = normalizeWorkspaceRoot(activeWorkspaceRootRef.current);
      try {
        await api.markQuickNoteConverted(noteId, target);
        if (
          isReplayingRef.current ||
          reqGen !== workspaceGenRef.current ||
          (reqRootNorm && normalizeWorkspaceRoot(activeWorkspaceRootRef.current) !== reqRootNorm)
        ) {
          return;
        }
        showToast(
          t('已将盘中闪念内容与标的直接预填至草稿表单', 'Quick note text & symbol prefilled into draft form'),
          'success'
        );
      } catch (err: any) {
        if (
          isReplayingRef.current ||
          reqGen !== workspaceGenRef.current ||
          (reqRootNorm && normalizeWorkspaceRoot(activeWorkspaceRootRef.current) !== reqRootNorm)
        ) {
          return;
        }
        showToast(
          `${t('正文已预填，但登记转换状态失败（原速记已保留）：', 'Draft prefilled, but failed to mark note converted: ')}${err.message}`,
          'warning'
        );
      }
    },
    [normalizeWorkspaceRoot, showToast, t]
  );

  const refreshJobs = useCallback(async () => {
    if (isReplayingRef.current) return;
    try {
      const res = await api.listJobs();
      if (isReplayingRef.current) return;
      setJobs(res.jobs || []);
    } catch {
      // non-fatal
    }
  }, []);

  const handleJobStarted = useCallback((job: BackgroundJobSummary) => {
    setJobs((prev) => [job, ...prev.filter((x) => x.id !== job.id)]);
  }, []);

  const hydrateWorkspaceEntity = useCallback(
    async (
      kind: WorkspaceHydratableKind | 'daily',
      id: string
    ): Promise<WorkspaceCardDetailResponse | null> => {
      const trimmedId = String(id || '').trim();
      if (!trimmedId) return null;
      const reqGen = workspaceGenRef.current;
      const curEpoch = workspaceRef.current?.workspaceEpoch;
      try {
        const detail = await hydrateWorkspaceCardDetail(kind, trimmedId, {
          workspaceEpoch: curEpoch,
        });
        if (reqGen !== workspaceGenRef.current || !detail?.ok) return null;
        setWorkspace((prev) => mergeHydratedEntityIntoWorkspace(prev, detail));
        return detail;
      } catch {
        return null;
      }
    },
    []
  );

  const ensureFullWorkspace = useCallback(async (): Promise<WorkspaceData | null> => {
    const cur = workspaceRef.current;
    if (!cur || cur.mode !== 'index') return cur;
    const reqGen = workspaceGenRef.current;
    const reqSeq = loadSeqRef.current;
    const inflightKey = `${reqGen}:${reqSeq}:${cur.workspaceEpoch ?? 0}`;
    if (fullHydrateInflightRef.current?.key === inflightKey) {
      return fullHydrateInflightRef.current.promise;
    }
    const promise = api
      .getWorkspace({ mode: 'full' })
      .then((fullWs) => {
        if (
          reqGen !== workspaceGenRef.current ||
          reqSeq !== loadSeqRef.current ||
          normalizeWorkspaceRoot(fullWs.paths.projectRoot) !== normalizeWorkspaceRoot(cur.paths.projectRoot)
        ) {
          return workspaceRef.current;
        }
        clearWorkspaceDetailCache(fullWs.workspaceEpoch);
        setWorkspace((prev) => {
          if (!prev) return fullWs;
          if (
            typeof prev.workspaceEpoch === 'number' &&
            typeof fullWs.workspaceEpoch === 'number' &&
            fullWs.workspaceEpoch < prev.workspaceEpoch
          ) {
            return prev;
          }
          const sameEpoch =
            prev.workspaceEpoch !== undefined && fullWs.workspaceEpoch === prev.workspaceEpoch;
          let nextLedger = fullWs.ledger;
          if (prev.ledger?.dailyReviews?.length && fullWs.ledger?.dailyReviews?.length) {
            const prevSidecarMap = new Map<string, WorkspaceData['ledger']['dailyReviews'][number]['structuredSidecar']>();
            for (const d of prev.ledger.dailyReviews) {
              if (d.structuredSidecar !== undefined) {
                if (d.id) prevSidecarMap.set(d.id, d.structuredSidecar);
                if (d.date) prevSidecarMap.set(`date:${d.date}`, d.structuredSidecar);
              }
            }
            if (prevSidecarMap.size > 0) {
              let changed = false;
              const mergedDaily = fullWs.ledger.dailyReviews.map((d) => {
                if (d.structuredSidecar !== undefined) return d;
                const carried =
                  (d.id && prevSidecarMap.has(d.id) ? prevSidecarMap.get(d.id) : undefined) ??
                  (d.date && prevSidecarMap.has(`date:${d.date}`) ? prevSidecarMap.get(`date:${d.date}`) : undefined);
                if (carried !== undefined) {
                  changed = true;
                  return { ...d, structuredSidecar: carried };
                }
                return d;
              });
              if (changed) {
                nextLedger = { ...fullWs.ledger, dailyReviews: mergedDaily };
              }
            }
          }
          return {
            ...fullWs,
            ledger: nextLedger,
            mode: 'full',
            loadedAt: sameEpoch ? prev.loadedAt : fullWs.loadedAt,
          };
        });
        return fullWs;
      })
      .catch(() => workspaceRef.current)
      .finally(() => {
        if (fullHydrateInflightRef.current?.key === inflightKey) {
          fullHydrateInflightRef.current = null;
        }
      });
    fullHydrateInflightRef.current = { key: inflightKey, promise };
    return promise;
  }, [normalizeWorkspaceRoot]);

  const loadAll = useCallback(async (isInitial = false) => {
    let reqGen = workspaceGenRef.current;
    const reqSeq = ++loadSeqRef.current;
    if (isInitial) setLoading(true);
    else setReloading(true);
    setError(null);
    try {
      const [ws, au, aiRes, jobsRes, appProfileRes, brandRes, dsRes, wlRes, sideSummaryRes] = await Promise.all([
        api.getWorkspace({ mode: 'index' }),
        api.runAudit(),
        api.getAiConfig().catch(() => null),
        api.listJobs().catch(() => ({ ok: true, jobs: [] as BackgroundJobSummary[] })),
        api.getAppProfile().catch(() => null),
        api.getBrandState().catch(() => null),
        api.getDataSources().catch(() => null),
        api.getWatchlist().catch(() => null),
        api.getSidebarSummary().catch(() => null),
      ]);
      // 丢弃旧工作空间代次或过期并发请求，杜绝切换空间后被旧数据回写
      if (reqGen !== workspaceGenRef.current || reqSeq !== loadSeqRef.current) return;
      const nextRoot = ws.paths.projectRoot;
      const nextRootNorm = normalizeWorkspaceRoot(nextRoot);
      if (applyWorkspaceRootTransition(nextRoot)) {
        reqGen = workspaceGenRef.current;
        if (activeTabRef.current === 'trades') {
          showToast('工作空间已切换。导入交割单前，请确认当前空间并重新预检。', 'warning');
        }
      }
      clearWorkspaceDetailCache(ws.workspaceEpoch);
      setWorkspace(ws);
      setAudit(au);
      if (aiRes?.config) setAiConfig(aiRes.config);
      setJobs(jobsRes.jobs || []);
      if (sideSummaryRes?.ok) {
        setIntelPendingCount(sideSummaryRes.intelPendingCount);
        setTechRadarSummary({
          totalAlerts: sideSummaryRes.techAlertCount,
          highSeverityCount: sideSummaryRes.techHighSeverityCount,
        });
      } else {
        setIntelPendingCount(null);
        setTechRadarSummary({ totalAlerts: null, highSeverityCount: null });
      }
      if (appProfileRes?.ok) {
        if (normalizeWorkspaceRoot(appProfileRes.workspaceProfile?.activeProjectRoot) === nextRootNorm) {
          setWorkspaceProfile(appProfileRes.workspaceProfile);
        }
        const wsKey = getWorkspaceStockKey(nextRoot);
        let scopedLast = '';
        if (wsKey) {
          try {
            // 仅读取带工作空间归属的最近查看标的；无归属记录的旧全局键不再强行归属任何空间
            scopedLast = localStorage.getItem(wsKey) || '';
          } catch {
            scopedLast = '';
          }
        }
        setLastStockQuery(scopedLast);
        setLicenseStatus(appProfileRes.license);
        setEntitlementsStatus(appProfileRes.entitlements || null);
        if (appProfileRes.eula) setEulaStatus(appProfileRes.eula);
        setClientEntitlements(appProfileRes.entitlements, appProfileRes.license?.machineCode || '');
        const lockedFocus = Boolean(
          appProfileRes.entitlements?.partnerManifest?.forceFocusProMode ||
            appProfileRes.features?.lockBrandDisclaimer
        );
        setPartnerForceFocus(lockedFocus);
      }
      // 仅接纳与当前空间资料同根的自选结果，避免并发切换瞬间旧空间自选覆盖新空间
      const wlRootNorm = normalizeWorkspaceRoot(wlRes?.workspaceRoot);
      const wlMatchesRoot = !wlRootNorm || !nextRootNorm || wlRootNorm === nextRootNorm;
      if (wlMatchesRoot && wlRes?.items?.length && !wlRes?.isDemo) {
        setFirstWatchlistSecid(wlRes.items[0].secid || wlRes.items[0].code || '');
      } else {
        setFirstWatchlistSecid('');
      }
      if (brandRes?.ok) {
        setBrandState(brandRes);
        if (brandRes.profile?.title) document.title = brandRes.profile.title;
      }
      if (dsRes) {
        setDataSourceConfig(dsRes);
      }
    } catch (err: any) {
      if (reqGen !== workspaceGenRef.current || reqSeq !== loadSeqRef.current) return;
      setError(sanitizeUiJobText(err?.message) || '本地投研服务暂未响应，请点击下方重试按钮或重启桌面工作台程序');
    } finally {
      if (reqGen === workspaceGenRef.current && reqSeq === loadSeqRef.current) {
        setLoading(false);
        setReloading(false);
      }
    }
  }, [applyWorkspaceRootTransition, getWorkspaceStockKey, normalizeWorkspaceRoot, showToast]);

  const refreshWorkspaceSlice = useCallback(async () => {
    const reqGen = workspaceGenRef.current;
    const reqSeq = ++loadSeqRef.current;
    const targetMode = workspaceRef.current?.mode === 'full' ? 'full' : 'index';
    setReloading(true);
    try {
      const [ws, au, sideSummaryRes] = await Promise.all([
        api.getWorkspace({ mode: targetMode }),
        api.runAudit(),
        api.getSidebarSummary().catch(() => null),
      ]);
      if (reqGen !== workspaceGenRef.current || reqSeq !== loadSeqRef.current) return;
      if (normalizeWorkspaceRoot(ws.paths.projectRoot) !== normalizeWorkspaceRoot(activeWorkspaceRootRef.current)) {
        await loadAll(false);
        return;
      }
      clearWorkspaceDetailCache(ws.workspaceEpoch);
      setWorkspace(ws);
      setAudit(au);
      if (sideSummaryRes?.ok) {
        setIntelPendingCount(sideSummaryRes.intelPendingCount);
        setTechRadarSummary({
          totalAlerts: sideSummaryRes.techAlertCount,
          highSeverityCount: sideSummaryRes.techHighSeverityCount,
        });
      }
    } catch {
      // non-fatal incremental refresh; keep existing state
    } finally {
      if (reqGen === workspaceGenRef.current && reqSeq === loadSeqRef.current) {
        setReloading(false);
      }
    }
  }, [loadAll, normalizeWorkspaceRoot]);

  useEffect(() => {
    loadAll(true);
  }, [loadAll]);

  // 二阶段低优先级后台静默补水：首屏 mode=index 可交互渲染 + 1.5s 空闲后（且页面可见）自动升级为全量数据
  useEffect(() => {
    if (!workspace || workspace.mode !== 'index' || loading || reloading) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    let cancelled = false;
    let rafId: number | null = null;
    let delayTimer: number | null = null;
    let idleId: number | null = null;
    let fallbackTimer: number | null = null;

    const scheduleIdleUpgrade = () => {
      if (cancelled || document.hidden) return;
      const ric = (window as any).requestIdleCallback as
        | ((cb: () => void, opts?: { timeout?: number }) => number)
        | undefined;
      if (typeof ric === 'function') {
        idleId = ric(
          () => {
            if (!cancelled && !document.hidden) {
              void ensureFullWorkspace();
            }
          },
          { timeout: 4000 }
        );
      } else {
        fallbackTimer = window.setTimeout(() => {
          if (!cancelled && !document.hidden) {
            void ensureFullWorkspace();
          }
        }, 200);
      }
    };

    const onVisibilityChange = () => {
      if (!cancelled && !document.hidden) {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        scheduleIdleUpgrade();
      }
    };

    const armAfterPaint = () => {
      delayTimer = window.setTimeout(() => {
        if (cancelled) return;
        if (document.hidden) {
          document.addEventListener('visibilitychange', onVisibilityChange);
        } else {
          scheduleIdleUpgrade();
        }
      }, 1500);
    };

    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => armAfterPaint());
    } else {
      armAfterPaint();
    }

    return () => {
      cancelled = true;
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      if (idleId !== null && typeof (window as any).cancelIdleCallback === 'function') {
        (window as any).cancelIdleCallback(idleId);
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [workspace?.mode, workspace?.workspaceEpoch, loading, reloading, ensureFullWorkspace]);

  // 退出历史回溯态时同步一次作业队列（实时态进度由 SSE job_update 推送，不再盲目每 2 秒轮询）
  const hasRunningJobs = jobs.some((j) => j.status === 'running' || j.status === 'queued');
  const prevIsReplayingJobsRef = useRef(isReplaying);
  useEffect(() => {
    const wasReplaying = prevIsReplayingJobsRef.current;
    prevIsReplayingJobsRef.current = isReplaying;
    if (!isReplaying && wasReplaying) {
      void refreshJobs();
    }
  }, [isReplaying, refreshJobs]);

  const handleSseJobUpdate = useCallback((job: BackgroundJobSummary) => {
    if (isReplayingRef.current) return;
    setJobs((prev) => {
      const idx = prev.findIndex((x) => x.id === job.id);
      if (idx === -1) return [job, ...prev].slice(0, 60);
      const next = [...prev];
      next[idx] = { ...next[idx], ...job };
      return next;
    });
  }, []);

  const handleSsePipelineSummary = useCallback(
    (summary: { intelPendingCount?: number; techAlertCount?: number; techHighSeverityCount?: number }) => {
      if (isReplayingRef.current) return;
      if (typeof summary.intelPendingCount === 'number') {
        setIntelPendingCount(summary.intelPendingCount);
      }
      if (typeof summary.techAlertCount === 'number' || typeof summary.techHighSeverityCount === 'number') {
        setTechRadarSummary((prev) => ({
          totalAlerts: typeof summary.techAlertCount === 'number' ? summary.techAlertCount : prev.totalAlerts,
          highSeverityCount:
            typeof summary.techHighSeverityCount === 'number' ? summary.techHighSeverityCount : prev.highSeverityCount,
        }));
      }
    },
    []
  );

  const handleSseWorkspaceEpochBump = useCallback(() => {
    if (isReplayingRef.current) return;
    void refreshWorkspaceSlice();
  }, [refreshWorkspaceSlice]);

  useEffect(() => {
    const onPipelineChanged = () => {
      if (isReplayingRef.current) return;
      void refreshJobs();
    };
    window.addEventListener('srw-pipeline-changed', onPipelineChanged);
    return () => window.removeEventListener('srw-pipeline-changed', onPipelineChanged);
  }, [refreshJobs]);

  const jumpToJob = useCallback((job: BackgroundJobSummary) => {
    const kind = String(job.kind || '');
    if (kind === 'daily_review') {
      navigateLedger({ subView: 'createDaily' });
    } else if (kind === 'judgment_draft') {
      navigateLedger({ subView: 'createJudgment' });
    } else if (kind === 'ingest_methodology') {
      setTargetMethodModal('aiIngest');
      setActiveTab('methodology');
    } else if (kind === 'ingest_cognition') {
      setTargetCogModal('aiIngest');
      setActiveTab('cognition');
    } else if (kind === 'intel_digest') {
      setActiveTab('intel');
    } else if (
      kind === 'quant_sync' ||
      kind === 'quant_universe_sync' ||
      kind === 'quant_fundamentals_sync'
    ) {
      setActiveTab('backtest');
      window.setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent('srw:open-backtest-subtab', {
            detail: { subTab: 'data', jobId: job.id, kind },
          })
        );
      }, 0);
    } else if (
      kind === 'quant_backtest' ||
      kind === 'quant_setup' ||
      kind === 'quant_walk_forward' ||
      kind.startsWith('quant_')
    ) {
      setActiveTab('backtest');
    }
  }, [navigateLedger]);

  // LRU Keep-Alive 池（上限 4 个活跃页签，防止长期挂机 16 页 DOM/Canvas 无限驻留导致内存飙升）
  const MAX_KEEP_ALIVE_TABS = 4;
  useEffect(() => {
    setVisitedTabs((prev) => {
      const previous = [...prev];
      const ordered = previous.filter((t) => t !== activeTab);
      ordered.push(activeTab);
      const trimmed = ordered.slice(-MAX_KEEP_ALIVE_TABS);
      if (trimmed.length === previous.length && trimmed.every((tab, index) => tab === previous[index])) {
        return prev;
      }
      return new Set<ActiveTab>(trimmed);
    });
  }, [activeTab]);

  const effectiveFocusProMode = partnerForceFocus || uiPrefs.focusProMode;

  useEffect(() => {
    applyUiCustomizationToDom(uiCustom);
  }, [uiCustom]);

  useEffect(() => {
    document.documentElement.setAttribute('data-focus-pro', effectiveFocusProMode ? 'true' : 'false');
  }, [effectiveFocusProMode]);

  useEffect(() => {
    document.documentElement.setAttribute('data-sidebar-expanded', sidebarExpandOverride ? 'true' : 'false');
  }, [sidebarExpandOverride]);

  const handleTogglePinBottomBar = useCallback(() => {
    setPinnedBottomBar((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('srw-pinned-bottom-bar', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // 商业版首次启动：EULA 签署完成后，自动弹出一次 3 分钟角色向导（personal 模式不主动打扰）
  useEffect(() => {
    if (eulaStatus?.required && eulaStatus?.accepted && !uiPrefs.onboarded) {
      setRoleWizardOpen(true);
    }
  }, [eulaStatus, uiPrefs.onboarded]);

  const handleApplyUiPrefs = useCallback(
    (next: UserUiPreferences) => {
      setUiPrefs(next);
      saveUserUiPrefs(next);
      setRoleWizardOpen(false);
      if (!RESEARCH_ONLY_MODE && next.role === 'short_term_a') {
        handleChangeWorkbenchMode('short_term');
        setActiveTab('st_watch');
      } else if (next.role === 'wave_research' || RESEARCH_ONLY_MODE) {
        handleChangeWorkbenchMode('research');
        setActiveTab('dashboard');
      }
      showToast(
        `已应用「${
          next.role === 'wave_research' ? '波段投研' : next.role === 'short_term_a' ? 'A股短线' : '全功能工作台'
        }」${next.focusProMode ? ' · 专注专业模式' : ''}`
      );
    },
    [handleChangeWorkbenchMode, showToast]
  );

  const handleToggleFocusProMode = useCallback(() => {
    if (partnerForceFocus) {
      showToast(t('当前机构白标策略已锁定专注专业模式', 'Institutional Focus Mode is locked by Partner policy'), 'warning');
      return;
    }
    setUiPrefs((prev) => {
      const next = { ...prev, focusProMode: !prev.focusProMode };
      saveUserUiPrefs(next);
      showToast(
        next.focusProMode
          ? t('已开启专注专业模式（机构克制视觉 + 隐藏萌系挂件与趣味文案）', 'Institutional Focus Mode enabled')
          : t('已退出专注专业模式', 'Institutional Focus Mode disabled'),
        'info'
      );
      return next;
    });
  }, [partnerForceFocus, showToast, t]);

  // 监听任意页面的自选股增删，按响应归属工作空间实时同步首只自选标的，拒绝旧空间事件污染当前空间
  useEffect(() => {
    const onWatchlistChanged = (e: Event) => {
      const detail = (
        e as CustomEvent<{ workspaceRoot?: string; items?: { secid?: string; code?: string }[]; isDemo?: boolean }>
      ).detail;
      const curRoot = activeWorkspaceRootRef.current.trim().toLowerCase();
      const evtRoot = String(detail?.workspaceRoot || '').trim().toLowerCase();
      if (curRoot && evtRoot && evtRoot !== curRoot) return;
      if (detail?.items?.length && !detail?.isDemo) {
        setFirstWatchlistSecid(detail.items[0].secid || detail.items[0].code || '');
      } else if (Array.isArray(detail?.items)) {
        setFirstWatchlistSecid('');
      }
    };
    const onAiCfgUpdated = (e: Event) => {
      const cfg = (e as CustomEvent<AiSafeConfig>).detail;
      if (cfg) setAiConfig(cfg);
    };
    window.addEventListener('srw-watchlist-changed', onWatchlistChanged);
    window.addEventListener('srw-ai-config-updated', onAiCfgUpdated);
    return () => {
      window.removeEventListener('srw-watchlist-changed', onWatchlistChanged);
      window.removeEventListener('srw-ai-config-updated', onAiCfgUpdated);
    };
  }, []);

  // Global 402 UPGRADE_REQUIRED & v4 terminal custom event listeners
  useEffect(() => {
    const onUpgrade = (e: Event) => {
      const detail = (e as CustomEvent<UpgradeRequiredEventDetail>).detail;
      if (detail) setUpgradeGateDetail(detail);
    };
    const onOpenFullscreenEvt = (e: Event) => {
      const detail = (e as CustomEvent<OpenFullscreenStockEventDetail>).detail;
      if (detail?.secid) {
        openFullscreenStock(detail.secid, detail.name);
      }
    };
    window.addEventListener('srw-upgrade-required', onUpgrade);
    window.addEventListener('srw:open-fullscreen-stock', onOpenFullscreenEvt);
    return () => {
      window.removeEventListener('srw-upgrade-required', onUpgrade);
      window.removeEventListener('srw:open-fullscreen-stock', onOpenFullscreenEvt);
    };
  }, [openFullscreenStock]);

  // Close Preferences Popover on outside click
  useEffect(() => {
    if (!prefsOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (prefsRef.current && !prefsRef.current.contains(e.target as Node)) {
        setPrefsOpen(false);
      }
    };
    window.addEventListener('mousedown', onDocClick);
    return () => window.removeEventListener('mousedown', onDocClick);
  }, [prefsOpen]);

  const handleToggleSidebarCollapsed = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 1180) {
      setSidebarExpandOverride((v) => !v);
      return;
    }
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('srw-sidebar-collapsed', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleToggleSlimeHidden = useCallback(
    (hide?: boolean) => {
      setSlimeHidden((prev) => {
        const next = typeof hide === 'boolean' ? hide : !prev;
        try {
          localStorage.setItem('srw-slime-hidden', next ? '1' : '0');
        } catch {
          // ignore
        }
        showToast(next ? t('已将悬浮挂件贴边隐藏至底部栏', 'Floating mascot hidden to bottom dock') : t('已恢复显示悬浮挂件', 'Floating mascot restored'), 'info');
        return next;
      });
    },
    [showToast, t]
  );

  const openCommandPalette = useCallback(
    (hint: 'all' | 'stock' = 'all') => {
      if (isReplayingRef.current) {
        setCmdOpen(false);
        showToast(
          t(
            '历史回溯模式下已静默全局检索，请先返回最新态',
            'Global search is muted during historical replay; exit replay first'
          ),
          'info'
        );
        return;
      }
      setCmdHintMode(hint);
      setCmdOpen(true);
    },
    [showToast, t]
  );

  // 全局高频快捷键：Ctrl+K / '/' 秒搜 · Ctrl+Shift+N 闪念速记 · '?' 快捷键总表 · Alt+1..9 极速切页
  // 严守未签署 EULA 门控、输入态屏蔽 Alt+*、Escape 按顶层浮层逐层栈关闭不击穿
  const eulaBlocked = Boolean(eulaStatus?.required && !eulaStatus?.accepted);
  useEffect(() => {
    const isTypingTarget = (el: EventTarget | null) => {
      const node = el as HTMLElement | null;
      if (!node) return false;
      const tag = node.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (node.isContentEditable) return true;
      if (typeof node.closest === 'function' && node.closest('[contenteditable="true"], [contenteditable=""]')) {
        return true;
      }
      return false;
    };

    const onEscapeCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // 1. 未签署 EULA（z-index: 2200）时拦截 Escape，不允许绕过或击穿关闭底层面板
      if (eulaBlocked) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // 2. Diff 写盘确认弹窗（z-index: 1850）
      if (!isReplaying && pendingMutation?.preview) {
        e.preventDefault();
        e.stopPropagation();
        if (!committing) {
          setPendingMutation(null);
        }
        return;
      }
      // 3. 全局模态框层（z-index: 1700），每次仅关闭最顶层一个
      if (shortcutsOpen) {
        e.preventDefault();
        e.stopPropagation();
        setShortcutsOpen(false);
        return;
      }
      if (quickNotesOpen) {
        e.preventDefault();
        e.stopPropagation();
        setQuickNotesOpen(false);
        return;
      }
      if (!isReplaying && cmdOpen) {
        e.preventDefault();
        e.stopPropagation();
        setCmdOpen(false);
        setCmdHintMode('all');
        return;
      }
      if (upgradeGateDetail) {
        e.preventDefault();
        e.stopPropagation();
        setUpgradeGateDetail(null);
        return;
      }
      if (aiModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        setAiModalOpen(false);
        return;
      }
      if (dataSourceModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        setDataSourceModalOpen(false);
        return;
      }
      if (workspaceModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        setWorkspaceModalOpen(false);
        setWorkspaceModalTab('workspace');
        return;
      }
      if (brandModalOpen) {
        e.preventDefault();
        e.stopPropagation();
        setBrandModalOpen(false);
        return;
      }
      if (roleWizardOpen) {
        e.preventDefault();
        e.stopPropagation();
        if (uiPrefs.onboarded || !eulaStatus?.required) {
          setRoleWizardOpen(false);
        }
        return;
      }
      // 4. 侧滑抽屉层（z-index: 1600），位于全屏看盘（1300）之上，优先单层关闭且不击穿全屏
      if (customizeOpen) {
        e.preventDefault();
        e.stopPropagation();
        setCustomizeOpen(false);
        return;
      }
      if (previewEntity && (!isReplaying || previewEntity.kind === 'methodology')) {
        e.preventDefault();
        e.stopPropagation();
        setPreviewEntity(null);
        setPreviewEdgeKey(null);
        setLastOpenedEdgeContext(null);
        return;
      }
    };

    const onKey = (e: KeyboardEvent) => {
      // 未签署 EULA 时彻底禁用全部全局快捷键
      if (eulaBlocked) return;
      const hasConfirmGate = Boolean(!isReplaying && pendingMutation?.preview);

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
        if (hasConfirmGate) return;
        e.preventDefault();
        if (isReplayingRef.current) {
          setCmdOpen(false);
          showToast(
            t(
              '历史回溯模式下已静默全局检索，请先返回最新态',
              'Global search is muted during historical replay; exit replay first'
            ),
            'info'
          );
          return;
        }
        setCmdHintMode('all');
        setCmdOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n') {
        if (hasConfirmGate) return;
        e.preventDefault();
        if (!isReplaying) setQuickNotesOpen((v) => !v);
        return;
      }
      // 输入态（input / textarea / select / contentEditable）下严格屏蔽 Alt+* 快捷键
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        if (hasConfirmGate || isTypingTarget(e.target)) return;
        if (/^[1-9]$/.test(e.key)) {
          e.preventDefault();
          const idx = Number(e.key) - 1;
          const activeList = uiCustom.enabledModules[workbenchMode] || [];
          const nextTab = activeList[idx];
          if (nextTab) setActiveTab(nextTab);
          return;
        }
        const k = e.key.toLowerCase();
        if (k === 't') {
          e.preventDefault();
          handleCycleTheme();
          return;
        }
        if (k === 'l') {
          e.preventDefault();
          handleCycleLayout();
          return;
        }
        if (k === 'z') {
          e.preventDefault();
          handleToggleZenLayout();
          return;
        }
        if (k === 'b') {
          e.preventDefault();
          handleToggleSidebarCollapsed();
          return;
        }
        if (k === 'm') {
          e.preventDefault();
          setCustomizeOpen((v) => !v);
          return;
        }
      }
      if (!hasConfirmGate && !isTypingTarget(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === '?' || (e.shiftKey && e.key === '/')) {
          e.preventDefault();
          setShortcutsOpen((v) => !v);
          return;
        }
        if (e.key === '/') {
          // 在短线盯盘驾驶舱页内，'/' 键独占给盘内快速切票搜索框，绝不触发双重搜索弹窗
          if (activeTab === 'st_watch') return;
          e.preventDefault();
          openCommandPalette('all');
          return;
        }
      }
      // 5. 低层气泡（z-index: 900）：仅在无更高浮层（含全屏看盘 1300）消费 Escape 时关闭
      if (e.key === 'Escape' && !e.defaultPrevented && fullscreenStockQuery === null && prefsOpen) {
        e.preventDefault();
        setPrefsOpen(false);
      }
    };
    window.addEventListener('keydown', onEscapeCapture, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onEscapeCapture, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [
    eulaBlocked,
    eulaStatus?.required,
    isReplaying,
    pendingMutation,
    committing,
    shortcutsOpen,
    quickNotesOpen,
    cmdOpen,
    upgradeGateDetail,
    aiModalOpen,
    dataSourceModalOpen,
    workspaceModalOpen,
    brandModalOpen,
    roleWizardOpen,
    uiPrefs.onboarded,
    customizeOpen,
    previewEntity,
    fullscreenStockQuery,
    prefsOpen,
    workbenchMode,
    activeTab,
    uiCustom.enabledModules,
    handleCycleTheme,
    handleCycleLayout,
    handleToggleZenLayout,
    handleToggleSidebarCollapsed,
    openCommandPalette,
    showToast,
    t,
  ]);

  // 主屏直接跳转
  const jumpToEntity = useCallback((ref: EntityRef) => {
    if (ref.kind === 'methodology') {
      setTargetMethodCard(ref.id);
      setActiveTab('methodology');
    } else if (ref.kind === 'conflict') {
      setTargetConflict(ref.id);
      setActiveTab('methodology');
    } else if (ref.kind === 'cognition') {
      setTargetCogCard(ref.id);
      setActiveTab('cognition');
    } else if (ref.kind === 'daily') {
      navigateLedger({ subView: 'daily', dailyId: ref.id });
    } else if (ref.kind === 'judgment') {
      navigateLedger({ subView: 'judgments', judgmentId: ref.id });
    }
  }, [navigateLedger]);

  // 文本双链点击：全部三库与台账引用均在右侧三段式抽屉就地溯源（历史回溯态下保留只读方法论 M:NNN 溯源，静默实时库）
  const handleOpenEntity = useCallback((ref: EntityRef, contextEdgeKey?: string) => {
    if (isReplayingRef.current && ref.kind !== 'methodology') {
      showToast(
        t(
          `历史回溯态（${replayAsOfDateRef.current || '回溯中'}）下已静默三库实时溯源抽屉，避免混入当前版本`,
          `Entity preview drawer is muted during historical replay (${replayAsOfDateRef.current || ''})`
        ),
        'warning'
      );
      return;
    }
    const normalizedRef: EntityRef =
      ref.kind === 'methodology'
        ? { ...ref, id: String(ref.id || '').trim().replace(/^M:/i, '') }
        : ref;
    const cleanEdge = contextEdgeKey ? String(contextEdgeKey).trim() : null;
    setLastOpenedEdgeContext(cleanEdge);
    setPreviewEdgeKey(cleanEdge);
    setPreviewEntity(normalizedRef);
  }, [showToast, t]);

  useEffect(() => {
    const onOpenEntityEvt = (e: Event) => {
      const detail = (e as CustomEvent<EntityRef>).detail;
      if (detail && detail.kind && detail.id) {
        handleOpenEntity(detail);
      }
    };
    window.addEventListener('srw:open-entity', onOpenEntityEvt);
    return () => window.removeEventListener('srw:open-entity', onOpenEntityEvt);
  }, [handleOpenEntity]);

  // 触发写库确认门（先请求 preview Diff）
  const handleRequestMutation = useCallback(
    async (action: string, payload: Record<string, unknown>, onSuccess?: (commitRes?: any) => void) => {
      if (isReplayingRef.current) {
        showToast(
          t(
            `历史回溯态（${replayAsOfDateRef.current || '回溯中'}）下禁止发起三库写入预览`,
            `Library mutation preview is blocked during historical replay (${replayAsOfDateRef.current || ''})`
          ),
          'warning'
        );
        return;
      }
      const reqGen = workspaceGenRef.current;
      if (workspaceRef.current?.mode === 'index') {
        void ensureFullWorkspace();
      }
      try {
        const preview = await api.previewMutation(action, payload);
        if (isReplayingRef.current || reqGen !== workspaceGenRef.current) return;
        setPendingMutation({ action, payload, preview, onSuccess });
      } catch (err: any) {
        if (isReplayingRef.current || reqGen !== workspaceGenRef.current) return;
        showToast(`生成变更预览失败：${err.message}`);
      }
    },
    [ensureFullWorkspace, showToast, t]
  );

  const handleConfirmMutation = async () => {
    if (isReplayingRef.current) {
      setPendingMutation(null);
      showToast(
        t(
          `历史回溯态（${replayAsOfDateRef.current || '回溯中'}）下禁止确认写入三库`,
          `Committing mutations is blocked during historical replay (${replayAsOfDateRef.current || ''})`
        ),
        'warning'
      );
      return;
    }
    if (!pendingMutation) return;
    const reqGen = workspaceGenRef.current;
    const reqRootNorm = normalizeWorkspaceRoot(activeWorkspaceRootRef.current);
    setCommitting(true);
    try {
      const pv = pendingMutation.preview as any;
      const pl = (pendingMutation.payload || {}) as Record<string, any>;
      const resolvedEvidencePacketId = pl.evidencePacketId ?? pl.evidenceRef?.evidencePacketId ?? undefined;
      const resolvedEvidenceVersion =
        pv?.fourDimPrecheck?.evidenceVersion ??
        (pl.evidenceVersion !== undefined ? pl.evidenceVersion : undefined);
      const res = await api.commitMutation(pendingMutation.action, pendingMutation.payload, {
        previewToken: pv?.previewToken,
        expectedBaseHashes: pv?.baseHashes,
        expectedTargetKeys: pv?.targetKeys,
        expectedWorkspaceRoot: pv?.workspaceRoot,
        ...(pv?.precheckTicket
          ? { precheckTicket: pv.precheckTicket }
          : pl.precheckTicket
          ? { precheckTicket: pl.precheckTicket }
          : {}),
        ...(pv?.precheckTicketsByOpIndex ? { precheckTicketsByOpIndex: pv.precheckTicketsByOpIndex } : {}),
        ...(pv?.precheckTickets ? { precheckTickets: pv.precheckTickets } : {}),
        ...(pl.researchPacket !== undefined ? { researchPacket: pl.researchPacket } : {}),
        ...(resolvedEvidenceVersion !== undefined ? { evidenceVersion: resolvedEvidenceVersion } : {}),
        ...(resolvedEvidencePacketId !== undefined ? { evidencePacketId: resolvedEvidencePacketId } : {}),
        ...(pl.evidenceRef !== undefined ? { evidenceRef: pl.evidenceRef } : {}),
        ...(pl.researchPacketRef !== undefined ? { researchPacketRef: pl.researchPacketRef } : {}),
        ...(pl.sourceJobId !== undefined ? { sourceJobId: pl.sourceJobId } : {}),
        ...(pl.analysisBrief !== undefined ? { analysisBrief: pl.analysisBrief } : {}),
        ...(pl.depthTier ? { depthTier: pl.depthTier } : {}),
      });
      if (
        isReplayingRef.current ||
        reqGen !== workspaceGenRef.current ||
        (reqRootNorm && normalizeWorkspaceRoot(activeWorkspaceRootRef.current) !== reqRootNorm)
      ) {
        setPendingMutation(null);
        return;
      }
      const cb = pendingMutation.onSuccess;
      if (res.committed === true && res.backupId && ['methodology.upsertObservationAnchor', 'ledger.appendJudgmentBackfill', 'cognition.markStatus'].includes(pendingMutation.action)) {
        window.dispatchEvent(new Event('srw-anchors-changed'));
      }
      setPendingMutation(null);
      cb?.(res);
      await refreshWorkspaceSlice();
      if (isReplayingRef.current || reqGen !== workspaceGenRef.current) return;
      if (!res.committed) {
        showToast(t('无文件变更需要落库', 'No file changes to commit'), 'info');
      } else if (res.commitState && Object.values(res.commitState).includes('pending') && res.operationId) {
        setPendingProjection({ id: res.operationId, root: pv?.workspaceRoot || workspaceRef.current?.paths.projectRoot || '', states: res.commitState });
        showToast(t('原件已保存，部分同步工作待重试', 'Saved with pending sync tasks'), 'warning');
      } else if (res.ssotSync && (res.ssotSync.ok === false || res.ssotSync.inSync === false)) {
        const safeSyncError = sanitizeUiJobText(res.ssotSync.error);
        showToast(
          t(
            `主库已落盘（快照 ${res.backupId}），但知识库镜像同步异常：${safeSyncError || '请稍后在维护页重试同步'}`,
            `Primary KB saved (snapshot ${res.backupId}), but mirror consistency sync failed: ${safeSyncError || 'retry in Maintenance'}`
          ),
          'warning'
        );
      } else if (res.auditRecorded === false) {
        const safeAuditError = sanitizeUiJobText(res.auditError);
        showToast(
          t(
            `三库已安全落盘（快照 ${res.backupId}），但审计日志写入失败：${safeAuditError || '磁盘写入受阻'}。请留存快照编号并在质检中心补记。`,
            `Saved to disk (snapshot ${res.backupId}), but audit trail write failed: ${safeAuditError || 'disk error'}. Keep snapshot ID for reconciliation.`
          ),
          'warning'
        );
      } else {
        showToast(
          t(`已安全落库并自动保存快照备份（${res.backupId}）`, `Saved safely with snapshot backup (${res.backupId})`),
          'success'
        );
      }
    } catch (err: any) {
      if (isReplayingRef.current || reqGen !== workspaceGenRef.current) return;
      showToast(`${t('落库失败：', 'Commit failed: ')}${sanitizeUiJobText(err?.message)}`, 'error');
    } finally {
      setCommitting(false);
    }
  };

  const handleQuickCreate = (kind: 'method' | 'cognition' | 'daily' | 'judgment') => {
    if (isReplayingRef.current) {
      showToast(
        t(
          `历史回溯态（${replayAsOfDateRef.current || '回溯中'}）下已静默快捷新建入口`,
          `Quick create is muted during historical replay (${replayAsOfDateRef.current || ''})`
        ),
        'warning'
      );
      return;
    }
    if (kind === 'method') {
      setTargetMethodModal('createCard');
      setActiveTab('methodology');
    } else if (kind === 'cognition') {
      setTargetCogModal('createCard');
      setActiveTab('cognition');
    } else if (kind === 'daily') {
      navigateLedger({ subView: 'createDaily' });
    } else if (kind === 'judgment') {
      navigateLedger({ subView: 'createJudgment' });
    }
  };

  // 多屏独立弹出全屏研股窗口模式（?standalone=stock&secid=...）
  if (standaloneSecid) {
    return (
      <EventStreamProvider workspaceEpoch={workspaceEpoch}>
      <HoverKlineProvider>
        <SlimeBotProvider
          aiConfig={aiConfig}
          pageContext={{ activeTab: 'watchlist', activeStockSecid: standaloneSecid }}
          onRequestMutation={handleRequestMutation}
          onLibraryChanged={refreshWorkspaceSlice}
          onToast={showToast}
        >
          <SlimeBotEventBridge />
          <PageErrorBoundary pageName="独立研股窗口" onToast={showToast}>
            <Suspense
              fallback={
                <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                  正在加载独立全屏研股窗口...
                </div>
              }
            >
              <StockFullscreenModal
                standalone
                queryOrSecid={standaloneSecid}
                onClose={() => {
                  window.location.href = '/';
                }}
                onChangeTarget={(nextQ) => {
                  setStandaloneSecid(nextQ);
                  try {
                    const u = new URL(window.location.href);
                    u.searchParams.set('secid', nextQ);
                    window.history.replaceState(null, '', u.toString());
                  } catch {
                    // ignore
                  }
                }}
                onToast={showToast}
              />
            </Suspense>
          </PageErrorBoundary>
          <ToastStack items={toasts} onDismiss={dismissToast} />
        </SlimeBotProvider>
      </HoverKlineProvider>
      </EventStreamProvider>
    );
  }

  if (loading) {
    return (
      <div style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}>
        正在解析《方法论卡片库》《行业前沿认知库》《研判与复盘台账》...
      </div>
    );
  }

  if (error || !workspace) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
        <WorkspaceRecoveryBanner onRecovered={() => loadAll(true)} onToast={showToast} />
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <div className="panel panel-pad" style={{ maxWidth: 480, textAlign: 'center' }}>
            <h3 style={{ marginTop: 0, color: 'var(--crimson)' }}>无法连接三库工作台后端</h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>{sanitizeUiJobText(error)}</p>
            <button type="button" className="btn btn-primary" onClick={() => loadAll(true)}>
              重试连接
            </button>
          </div>
        </div>
      </div>
    );
  }

  const headerInfo = TAB_TITLES[activeTab];
  const runningJobs = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const recentDailyJob = jobs.find((j) => j.kind === 'daily_review') || null;
  const recentJudgmentJob = jobs.find((j) => j.kind === 'judgment_draft') || null;
  const recentMethodIngestJob = jobs.find((j) => j.kind === 'ingest_methodology') || null;
  const recentCogIngestJob = jobs.find((j) => j.kind === 'ingest_cognition') || null;
  const recentIntelJob = jobs.find((j) => j.kind === 'intel_digest') || null;
  const topbarJob =
    runningJobs[0] ||
    jobs.find((j) => {
      if (j.status === 'running' || j.status === 'queued') return false;
      const t = j.finishedAt ? new Date(j.finishedAt).getTime() : 0;
      return Date.now() - t < 30 * 60 * 1000;
    }) ||
    null;

  const activeWorkspaceLabel =
    workspaceProfile?.workspaces.find((w) => w.isActive)?.label || t('默认三库', 'Default');

  const licenseShortBadge = IS_EMAIL_APPROVAL_EDITION
    ? t('已批准', 'Approved')
    : !IS_COMMERCIAL_EDITION && !IS_OPEN_SOURCE_EDITION
    ? t('全功能', 'Full')
    : IS_OPEN_SOURCE_EDITION || licenseStatus?.tier === 'community_oss'
    ? 'OSS'
    : !licenseStatus
    ? t('本地版', 'Local')
    : licenseStatus.tier === 'max_lifetime'
    ? t('Max买断', 'Max Life')
    : licenseStatus.tier === 'max_annual'
    ? t('Max年费', 'Max Yr')
    : licenseStatus.tier === 'partner'
    ? 'Partner'
    : licenseStatus.tier === 'pro_lifetime'
    ? t('Pro买断', 'Pro Life')
    : licenseStatus.tier === 'pro_annual'
    ? t('Pro年费', 'Pro Yr')
    : licenseStatus.tier === 'friend_trial'
    ? t('好友体验', 'Trial')
    : licenseStatus.tier === 'developer'
    ? t('主理人', 'Dev')
    : workspaceProfile?.isPortableMode
    ? licenseStatus.enforcementMode === 'enforced'
      ? t('Free版', 'Free')
      : t('便携体验', 'Portable')
    : t('基础版', 'Basic');

  const isShortTermTab = ['st_watch', 'st_ladder', 'st_clouds', 'st_anomaly', 'st_themes', 'st_lhb'].includes(activeTab);
  const currentEnabledModules = uiCustom.enabledModules[workbenchMode] || [];
  const currentThemeMeta = UI_THEMES.find((x) => x.id === uiCustom.themeId) || UI_THEMES[0];
  const currentLayoutMeta = SHELL_LAYOUTS.find((x) => x.id === uiCustom.layoutId) || SHELL_LAYOUTS[0];
  const isTvLayout = uiCustom.layoutId === 'tv_terminal';
  const isTopNavLayout = uiCustom.layoutId === 'topnav';
  const isZenLayout = uiCustom.layoutId === 'zen';

  return (
    <EventStreamProvider workspaceEpoch={workspaceEpoch}>
    <AppSseBridge
      hasRunningJobs={hasRunningJobs}
      isReplaying={isReplaying}
      onJobUpdate={handleSseJobUpdate}
      onFallbackRefreshJobs={refreshJobs}
      onPipelineSummary={handleSsePipelineSummary}
      onWorkspaceEpochBump={handleSseWorkspaceEpochBump}
    />
    <HoverKlineProvider>
    <SlimeBotProvider
      aiConfig={aiConfig}
      workspaceEpoch={workspaceEpoch}
      pageContext={{
        activeTab,
        activeStockSecid: fullscreenStockQuery || activeStockCtx?.secid,
        activeStockName: activeStockCtx?.name,
        activeLibrary:
          previewEntity?.kind ??
          (activeTab === 'methodology' || activeTab === 'cognition' ? activeTab : undefined),
        activeCardId:
          previewEntity?.id ??
          (activeTab === 'methodology' ? targetMethodCard : activeTab === 'cognition' ? targetCogCard : null) ??
          undefined,
        asOfDate: replayAsOfDate || undefined,
        isReplaying,
      }}
      onRequestMutation={handleRequestMutation}
      onLibraryChanged={refreshWorkspaceSlice}
      onToast={showToast}
    >
    <AlertStreamProvider
      onNavigateToSignal={(rec) => {
        if (!isReplayingRef.current && rec.secid) {
          openFullscreenStock(rec.secid, rec.name, { alertContext: alertTriggerRecordToEvidence(rec) });
        } else {
          openTab('technical');
        }
      }}
    >
    <SlimeBotEventBridge />
    <div className="app-shell">
      {/* 布局 1：经典左侧栏 */}
      {uiCustom.layoutId === 'sidebar' && (
        <Sidebar
          workbenchMode={workbenchMode}
          onChangeWorkbenchMode={handleChangeWorkbenchMode}
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          enabledModules={currentEnabledModules}
          workspace={workspace}
          audit={audit}
          techAlertCount={techRadarSummary.highSeverityCount || techRadarSummary.totalAlerts}
          intelPendingCount={intelPendingCount}
          theme={theme}
          onToggleTheme={handleCycleTheme}
          onReload={() => {
            loadAll(false);
            showToast(t('已从磁盘重新解析最新现行三库', 'Reloaded latest 3-library markdown files'));
          }}
          reloading={reloading}
          activeWorkspaceLabel={activeWorkspaceLabel}
          onOpenWorkspaceModal={() => setWorkspaceModalOpen(true)}
          brandProfile={brandState?.profile || null}
          onOpenBrandModal={() => setBrandModalOpen(true)}
          onOpenFullscreenStock={(q) => openFullscreenStock(q)}
          onOpenCustomize={openCustomizeDrawer}
          rolePreset={uiPrefs.role}
          focusProMode={effectiveFocusProMode}
          collapsed={sidebarCollapsed}
          onToggleCollapse={handleToggleSidebarCollapsed}
          onOpenRoleWizard={() => setRoleWizardOpen(true)}
          onToggleFocusProMode={handleToggleFocusProMode}
        />
      )}

      {/* 布局 2：TradingView 极简终端（48px 极窄左轨快捷工具） */}
      {isTvLayout && (
        <nav className="tv-rail no-print" aria-label={t('TradingView 快捷工具轨', 'TradingView Quick Rail')}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5 }}>
            <button
              type="button"
              className="tv-rail-btn"
              style={{ height: 36, padding: 0 }}
              onClick={() => setBrandModalOpen(true)}
              title={brandState?.profile?.title || t('工作台品牌与空间', 'Brand & Workspace')}
            >
              <BrandMark profile={brandState?.profile || null} size={28} institutional={effectiveFocusProMode} />
            </button>
            {!RESEARCH_ONLY_MODE && (
              <button
                type="button"
                className={`tv-rail-btn ${workbenchMode === 'short_term' ? 'active' : ''}`}
                onClick={() => handleChangeWorkbenchMode(workbenchMode === 'research' ? 'short_term' : 'research')}
                title={workbenchMode === 'research' ? t('切换至短线模式', 'Switch to Short-Term Mode') : t('切换至投研模式', 'Switch to Research Mode')}
              >
                {workbenchMode === 'research' ? <BookOpen size={16} /> : <Zap size={16} color="var(--crimson)" />}
              </button>
            )}
            <span style={{ width: 24, height: 1, background: 'var(--border)' }} />
            {(uiCustom.pinnedModules.length > 0 ? uiCustom.pinnedModules : currentEnabledModules.slice(0, 6)).map((modId) => {
              const def = MODULE_MAP[modId];
              if (!def) return null;
              return (
                <button
                  key={modId}
                  type="button"
                  className={`tv-rail-btn ${activeTab === modId ? 'active' : ''}`}
                  onClick={() => setActiveTab(modId)}
                  title={lang === 'en' ? def.labelEn : def.labelZh}
                >
                  <ModuleIcon iconKey={def.iconKey} size={16} />
                  {modId === 'technical' && (techRadarSummary.highSeverityCount || 0) > 0 && <span className="tv-rail-dot" />}
                </button>
              );
            })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5 }}>
            <button
              type="button"
              className="tv-rail-btn"
              onClick={() => openFullscreenStock()}
              title={t('个股全屏 K 线台', 'Fullscreen K-Line')}
            >
              <Maximize2 size={15} />
            </button>
            <button
              type="button"
              className="tv-rail-btn"
              disabled={isReplaying}
              onClick={() => setQuickNotesOpen(true)}
              title={t('盘中闪念速记 (Ctrl+Shift+N)', 'Quick Notes')}
            >
              <StickyNote size={15} color="var(--amber)" />
            </button>
            <button
              type="button"
              className="tv-rail-btn"
              onClick={() => openCustomizeDrawer('modules')}
              title={t('外观风格 · 页面布局 · 增删模块 (Alt+M)', 'Theme, Layout & Modules (Alt+M)')}
            >
              <Sliders size={15} color="var(--navy)" />
            </button>
          </div>
        </nav>
      )}

      <div className="main-column">
        <WorkspaceRecoveryBanner onRecovered={() => loadAll(false)} onToast={showToast} />
        {/* 布局 4：专注禅模式右上角轻量悬浮微条 */}
        {isZenLayout && (
          <div className="zen-float-bar no-print">
            <select
              className="select"
              style={{ width: 'auto', height: 24, padding: '0 6px', fontSize: 11.5, border: 'none', background: 'transparent' }}
              value={activeTab}
              onChange={(e) => setActiveTab(e.target.value as ActiveTab)}
              aria-label={t('禅模式快捷切页', 'Zen quick module switch')}
            >
              {MODULE_REGISTRY.map((m) => (
                <option key={m.id} value={m.id}>
                  {lang === 'en' ? m.shortEn : m.shortZh}
                </option>
              ))}
            </select>
            <ModuleHelp key={activeTab} topic={activeTab} />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 6px', height: 22 }}
              onClick={() => openCommandPalette('all')}
              title={isReplaying ? t('历史回溯模式下已静默全局检索', 'Global search muted in replay') : 'Ctrl+K'}
            >
              <Search size={12} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 6px', height: 22 }}
              onClick={() => openCustomizeDrawer('themes')}
              title={t('外观与模块定制 (Alt+M)', 'Customize Studio (Alt+M)')}
            >
              <Sliders size={12} color="var(--navy)" />
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ padding: '2px 8px', height: 22, fontSize: 11 }}
              onClick={handleToggleZenLayout}
              title="Alt+Z"
            >
              <Minimize2 size={11} /> {t('退出禅模式', 'Exit Zen')}
            </button>
          </div>
        )}

        {!isZenLayout && (
        <header className={`topbar${topbarScrolled ? ' is-scrolled' : ''}`} style={{ gap: 8 }}>
          {isTvLayout && <ModuleHelp key={activeTab} topic={activeTab} />}
          {isTvLayout ? (
            <div className="tv-inline-tabs">
              {currentEnabledModules.map((modId) => {
                const def = MODULE_MAP[modId];
                if (!def) return null;
                return (
                  <button
                    key={modId}
                    type="button"
                    className={`topnav-pill ${activeTab === modId ? 'active' : ''}`}
                    onClick={() => setActiveTab(modId)}
                    title={lang === 'en' ? def.labelEn : def.labelZh}
                  >
                    <ModuleIcon iconKey={def.iconKey} size={13} />
                    <span>{lang === 'en' ? def.shortEn : def.shortZh}</span>
                  </button>
                );
              })}
              <button
                type="button"
                className="topnav-pill"
                style={{ border: '1px dashed var(--border-strong)', color: 'var(--navy)' }}
                onClick={() => openCustomizeDrawer('modules')}
                title={t('增添、移除或排序功能模块 (Alt+M)', 'Add, remove or reorder modules')}
              >
                <Plus size={12} />
              </button>
            </div>
          ) : (
            <div className="topbar-left" style={{ minWidth: 0, flex: '1 1 100px', overflow: 'hidden' }}>
              {isTopNavLayout && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, marginRight: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: 2 }}
                    onClick={() => setBrandModalOpen(true)}
                  >
                    <BrandMark profile={brandState?.profile || null} size={26} institutional={effectiveFocusProMode} />
                  </button>
                  {!RESEARCH_ONLY_MODE && (
                    <div className="seg-tabs" style={{ padding: 2 }}>
                      <button
                        type="button"
                        className={`seg-tab ${workbenchMode === 'research' ? 'active' : ''}`}
                        style={{ padding: '2px 8px', fontSize: 13 }}
                        onClick={() => handleChangeWorkbenchMode('research')}
                      >
                        {t('投研', 'Res')}
                      </button>
                      <button
                        type="button"
                        className={`seg-tab ${workbenchMode === 'short_term' ? 'active' : ''}`}
                        style={{ padding: '2px 8px', fontSize: 13 }}
                        onClick={() => handleChangeWorkbenchMode('short_term')}
                      >
                        {t('短线', 'ST')}
                      </button>
                    </div>
                  )}
                </div>
              )}
              <h1 className="topbar-title" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {lang === 'en' ? headerInfo.titleEn : headerInfo.title}
              </h1>
              <ModuleHelp key={activeTab} topic={activeTab} />
              <span className="topbar-meta" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {lang === 'en' ? headerInfo.subtitleEn : headerInfo.subtitle}
              </span>
            </div>
          )}

          <div className="topbar-right" style={{ flexShrink: 0, gap: 4 }}>
            {!isReplaying && <KnowledgeReview key={workspace.paths.projectRoot} request={handleRequestMutation} ingest={method=>{
              if (method) setTargetMethodModal("aiIngest"); else setTargetCogModal("aiIngest");
              setActiveTab(method ? "methodology" : "cognition");
            }} />}
            {!isTvLayout && (
              <>
                <button
                  type="button"
                  className="btn btn-sm topbar-hide-mobile"
                  onClick={() => openFullscreenStock()}
                  title={t('打开最近查看或首只自选标的的全屏研究工作台', 'Open Fullscreen Security Terminal')}
                >
                  <Maximize2 size={13} />
                  <span>{t('全屏研股', 'Full')}</span>
                </button>

                <button
                  type="button"
                  className="btn btn-ghost btn-sm topbar-hide-mobile"
                  style={{ padding: '4px 7px' }}
                  disabled={isReplaying}
                  onClick={() => setQuickNotesOpen(true)}
                  title={t('盘中闪念速记框 (Ctrl+Shift+N)', 'Intraday Quick Notes (Ctrl+Shift+N)')}
                >
                  <StickyNote size={13} color="var(--amber)" />
                  <span>{t('速记', 'Note')}</span>
                </button>
              </>
            )}

            {topbarJob && (() => {
              const safeJobTitle = sanitizeUiJobText(topbarJob.title);
              const safeJobStage = topbarJob.stage ? sanitizeUiJobText(topbarJob.stage) : '';
              const safeJobError = topbarJob.error ? sanitizeUiJobText(topbarJob.error) : '';
              const jobPctLabel =
                typeof topbarJob.pct === 'number' && Number.isFinite(topbarJob.pct) && topbarJob.pct > 0
                  ? ` ${Math.round(topbarJob.pct)}%`
                  : '';
              return (
              <button
                type="button"
                className={`job-pill ${
                  topbarJob.status === 'running'
                    ? 'job-pill-running'
                    : topbarJob.status === 'completed'
                    ? 'job-pill-done'
                    : 'job-pill-failed'
                }`}
                onClick={() => jumpToJob(topbarJob)}
                title={`${safeJobTitle}${safeJobStage ? ` · ${safeJobStage}` : ''}${jobPctLabel ? ` (${jobPctLabel.trim()})` : ''}${safeJobError ? ` — ${safeJobError}` : '（点击直接跳转查看或终止）'}`}
              >
                {topbarJob.status === 'running' ? (
                  <Loader2 size={13} className="spin" />
                ) : topbarJob.status === 'completed' ? (
                  <CheckCircle2 size={13} />
                ) : (
                  <AlertTriangle size={13} />
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {topbarJob.status === 'running'
                    ? `后台${jobPctLabel || '运行中'} · ${safeJobStage || safeJobTitle}${runningJobs.length > 1 ? ` (+${runningJobs.length - 1})` : ''}`
                    : topbarJob.status === 'completed'
                    ? `后台已完成 · 查看`
                    : `后台任务失败 · 查看`}
                </span>
              </button>
              );
            })()}

            {!isTvLayout && (
              <>
                <button
                  type="button"
                  className="btn btn-sm topbar-hide-mobile"
                  style={{ padding: '4px 7px' }}
                  onClick={() => {
                    setWorkspaceModalTab(!IS_EMAIL_APPROVAL_EDITION && !IS_OPEN_SOURCE_EDITION && IS_COMMERCIAL_EDITION && !licenseStatus?.activated ? 'license' : 'workspace');
                    setWorkspaceModalOpen(true);
                  }}
                  title={
                    IS_EMAIL_APPROVAL_EDITION
                      ? t('管理工作空间与邮箱账户', 'Manage workspace and email account')
                      : !IS_COMMERCIAL_EDITION
                      ? t('切换或创建本地三库工作空间', 'Switch or create local Markdown workspaces')
                      : t('切换本地三库工作空间或激活离线授权', 'Switch workspace or activate offline license')
                  }
                >
                  {!IS_COMMERCIAL_EDITION ? (
                    <Layers size={13} color="var(--emerald)" />
                  ) : (
                    <KeyRound size={13} color={IS_EMAIL_APPROVAL_EDITION || licenseStatus?.activated ? 'var(--navy)' : 'var(--amber)'} />
                  )}
                  <span>{t('空间', 'Space')}</span>
                  <span className="topbar-status-meta">
                    <span
                      className={`cockpit-dot ${
                        !IS_COMMERCIAL_EDITION || IS_EMAIL_APPROVAL_EDITION || IS_OPEN_SOURCE_EDITION || licenseStatus?.activated || licenseStatus?.tier === 'developer'
                          ? 'cockpit-dot-emerald'
                          : 'cockpit-dot-amber'
                      }`}
                    />
                    {licenseShortBadge}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm topbar-hide-mobile"
                  style={{ padding: '4px 7px' }}
                  onClick={() => openDataSourceModal()}
                  title={t('管理可插拔数据源（免费 / 付费行情 / L2 / Webhook）', 'Manage pluggable market data feeds')}
                >
                  <Database size={13} color="var(--navy)" />
                  <span>{t('源', 'Feeds')}</span>
                  <span className="topbar-status-meta mono">
                    <span
                      className={`cockpit-dot ${
                        (dataSourceConfig?.capabilities?.customChannelCount || 0) > 0 ? 'cockpit-dot-amber' : 'cockpit-dot-emerald'
                      }`}
                    />
                    {(dataSourceConfig?.capabilities?.customChannelCount || 0) > 0
                      ? `${dataSourceConfig?.capabilities?.customChannelCount}`
                      : t('免', 'Free')}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm topbar-hide-mobile"
                  style={{ padding: '4px 7px' }}
                  onClick={() => setAiModalOpen(true)}
                  title={t('配置 DeepSeek / 通义 / Kimi / 本机 CLI 等 AI 引擎', 'Configure AI providers')}
                >
                  <Bot size={13} color="var(--navy)" />
                  <span>AI</span>
                  <span className="topbar-status-meta mono">
                    <span
                      className={`cockpit-dot ${
                        aiConfig && isAiProviderReady(aiConfig, aiConfig.provider) ? 'cockpit-dot-emerald' : 'cockpit-dot-muted'
                      }`}
                    />
                    {getAiProviderBadgeText(aiConfig, undefined, lang)}
                  </span>
                </button>
              </>
            )}

            <button
              type="button"
              className={`search-trigger${isTvLayout ? ' tv-topbar-search' : ''}`}
              style={{ padding: '4px 8px' }}
              onClick={() => openCommandPalette('all')}
              title={isReplaying ? t('历史回溯模式下已静默全局检索', 'Global search muted in replay') : undefined}
            >
              <Search size={13} />
              <span className="topbar-search-label">{t('秒搜', 'Search')}</span>
              <span className="kbd">Ctrl K</span>
            </button>

            <button
              type="button"
              className={`btn btn-sm ${customizeOpen ? 'btn-primary' : ''}`}
              style={{ padding: '4px 8px' }}
              onClick={() => openCustomizeDrawer('themes')}
              title={t('切换 4 套视觉主题、4 种页面布局与增删功能模块 (Alt+M)', 'Themes, Layouts & Modules Studio (Alt+M)')}
            >
              <Sliders size={13} color={customizeOpen ? '#fff' : 'var(--navy)'} />
              <span className="topbar-studio-label">{t('外观·模块', 'Studio')}</span>
            </button>

            {/* 收敛右上角偏好设置 Popover */}
            <div ref={prefsRef} style={{ position: 'relative' }}>
              <button
                type="button"
                className={`btn btn-sm ${prefsOpen ? 'btn-primary' : 'btn-ghost'}`}
                style={{ padding: '4px 7px' }}
                onClick={() => setPrefsOpen((v) => !v)}
                title={t('更多设置（主题 / 布局 / 数据源 / AI / 快捷键）', 'More settings')}
                aria-label={t('更多设置', 'More settings')}
              >
                <SlidersHorizontal size={14} />
              </button>
              {prefsOpen && (
                <div className="prefs-popover">
                  <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-muted)', padding: '2px 6px' }}>
                    {t('快速显示与系统入口', 'Quick Display & System')}
                  </div>
                  <div className="prefs-row">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {theme === 'light' ? <Sun size={14} color="var(--amber)" /> : <Moon size={14} color="var(--navy)" />}
                      {t('主题外观 (Alt+T)', 'Theme (Alt+T)')}
                    </span>
                    <button type="button" className="btn btn-sm" style={{ padding: '2px 8px', fontSize: 13 }} onClick={handleCycleTheme}>
                      {lang === 'en' ? currentThemeMeta.labelEn : currentThemeMeta.labelZh.slice(0, 8)}
                    </button>
                  </div>
                  <div className="prefs-row">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <LayoutGrid size={14} color="var(--navy)" /> {t('页面布局 (Alt+L)', 'Layout (Alt+L)')}
                    </span>
                    <button type="button" className="btn btn-sm" style={{ padding: '2px 8px', fontSize: 13 }} onClick={handleCycleLayout}>
                      {lang === 'en' ? currentLayoutMeta.labelEn : currentLayoutMeta.labelZh.slice(0, 8)}
                    </button>
                  </div>
                  <div className="prefs-row">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Languages size={14} color="var(--navy)" /> {t('界面语言', 'Language')}
                    </span>
                    <button type="button" className="btn btn-sm" style={{ padding: '2px 8px', fontSize: 13 }} onClick={handleToggleLanguage}>
                      {lang === 'en' ? 'EN → 中文' : '中文 → EN'}
                    </button>
                  </div>
                  <div className="prefs-row">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Globe size={14} color="var(--navy)" /> {t('涨跌配色', 'Color Rule')}
                    </span>
                    <button type="button" className="btn btn-sm" style={{ padding: '2px 8px', fontSize: 13 }} onClick={toggleColorConvention}>
                      {colorConvention === 'global_green_up' ? '绿涨红跌' : '红涨绿跌'}
                    </button>
                  </div>
                  <div className="prefs-row">
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <EyeOff size={14} color="var(--navy)" /> {t('专注专业模式', 'Focus Pro')}
                    </span>
                    <button
                      type="button"
                      className={`btn btn-sm ${effectiveFocusProMode ? 'btn-primary' : ''}`}
                      style={{ padding: '2px 8px', fontSize: 13 }}
                      onClick={handleToggleFocusProMode}
                      disabled={partnerForceFocus}
                    >
                      {partnerForceFocus ? t('锁定', 'Locked') : effectiveFocusProMode ? t('开启', 'ON') : t('关闭', 'OFF')}
                    </button>
                  </div>
                  <div
                    className={isTvLayout ? undefined : 'prefs-mobile-system-row'}
                    style={
                      isTvLayout
                        ? { borderTop: '1px solid var(--border)', paddingTop: 6, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }
                        : undefined
                    }
                  >
                    <button type="button" className="btn btn-sm" style={{ justifyContent: 'center', fontSize: 13 }} onClick={() => { setPrefsOpen(false); setWorkspaceModalOpen(true); }}>
                      <Layers size={12} /> {t('空间', 'Space')}
                    </button>
                    <button type="button" className="btn btn-sm" style={{ justifyContent: 'center', fontSize: 13 }} onClick={() => { setPrefsOpen(false); openDataSourceModal(); }}>
                      <Database size={12} /> {t('数据源', 'Feeds')}
                    </button>
                    <button type="button" className="btn btn-sm" style={{ justifyContent: 'center', fontSize: 13 }} onClick={() => { setPrefsOpen(false); setAiModalOpen(true); }}>
                      <Bot size={12} /> AI
                    </button>
                  </div>
                  <div style={{ borderTop: '1px solid var(--border)', marginTop: 2, paddingTop: 6, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ justifyContent: 'center', fontSize: 13 }}
                      onClick={() => openCustomizeDrawer('modules')}
                    >
                      <Sliders size={12} /> {t('增删模块', 'Modules')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ justifyContent: 'center', fontSize: 13 }}
                      onClick={() => {
                        setPrefsOpen(false);
                        setShortcutsOpen(true);
                      }}
                    >
                      <Keyboard size={12} /> {t('快捷键', 'Keys')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ justifyContent: 'center', fontSize: 13 }}
                      onClick={() => {
                        setPrefsOpen(false);
                        setBrandModalOpen(true);
                      }}
                    >
                      <Palette size={12} /> {t('品牌', 'Brand')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>
        )}
        {!isReplaying && pendingProjection && pendingProjection.root === workspace.paths.projectRoot && (
          <div className="panel" role="alert" style={{ padding: 10 }}>
            {Object.entries(pendingProjection.states).map(([k,v]) =>
              <span key={k} style={{ marginRight: 12 }}>
                {({source:'原件',index:'索引',mirror:'镜像',audit:'审计'} as Record<string,string>)[k]}
                {v === 'ready' ? '已完成' : v === 'skipped' ? '无须同步' : '待重试'}
              </span>)}
            <button className="btn" disabled={committing} onClick={async () => {
              setCommitting(true);
              try {
                const r = await api.retryMutation(pendingProjection.id, pendingProjection.root);
                if (Object.values(r.commitState).includes('pending')) setPendingProjection({ ...pendingProjection, states: r.commitState });
                else { setPendingProjection(null); await refreshWorkspaceSlice(); }
              } catch (err) { showToast(sanitizeUiJobText(String(err)), 'error'); }
              finally { setCommitting(false); }
            }}>重试同步</button>
          </div>
        )}

        {/* 布局 3：纯顶部横向宽屏导航条 */}
        {isTopNavLayout && (
          <nav className="topnav-strip no-print" aria-label={t('顶部横向模块导航', 'Top Horizontal Module Navigation')}>
            {currentEnabledModules.map((modId) => {
              const def = MODULE_MAP[modId];
              if (!def) return null;
              return (
                <button
                  key={modId}
                  type="button"
                  className={`topnav-pill ${activeTab === modId ? 'active' : ''}`}
                  onClick={() => setActiveTab(modId)}
                  title={lang === 'en' ? def.descEn : def.descZh}
                >
                  <ModuleIcon iconKey={def.iconKey} size={13} />
                  <span>{lang === 'en' ? def.labelEn : def.labelZh}</span>
                </button>
              );
            })}
            <button
              type="button"
              className="topnav-pill"
              style={{ marginLeft: 'auto', border: '1px dashed var(--border-strong)', color: 'var(--navy)' }}
              onClick={() => openCustomizeDrawer('modules')}
            >
              <Plus size={12} /> {t('增删模块', 'Manage Modules')}
            </button>
          </nav>
        )}

        {/* 全局历史回溯警示条（仅回溯模式激活时渲染 28px 琥珀警示条） */}
        <ReplayTopBanner />

        {/* 模块二：常驻顶部大盘摘要条（短线全6页与实时盯盘页顶部常驻，不混入投研三库编辑页） */}
        {(isShortTermTab || activeTab === 'watchlist') && (
          <MarketTickerStrip
            onSelectStock={(secid) => {
              if (activeTab === 'st_watch') {
                setStLinkedSecid(secid);
              } else {
                openFullscreenStock(secid);
              }
            }}
            onOpenFullscreenStock={(secid) => openFullscreenStock(secid)}
            onOpenDataSources={openDataSourceModal}
            customSourceCount={dataSourceConfig?.capabilities?.customChannelCount || 0}
          />
        )}

        {/* 首次访问懒加载 + LRU 保活（最多保活 4 页）：大幅压缩首屏 JS 体积与长期挂机内存；每页独立 ErrorBoundary 防白屏 */}
        <main
          className="page-viewport"
          key={`ws-main-${workspaceEpoch}`}
          onScrollCapture={(e) => {
            const target = e.target as HTMLElement | null;
            if (target && target.classList?.contains('scroll-page')) {
              const nextScrolled = target.scrollTop > 4;
              setTopbarScrolled((prev) => (prev === nextScrolled ? prev : nextScrolled));
            }
          }}
        >
          <Suspense
            fallback={
              <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--text-muted)', fontSize: 13 }}>
                <Loader2 size={16} className="spin" /> 正在加载页面模块...
              </div>
            }
          >
          {visitedTabs.has('dashboard') && (
            <KeepAlivePane active={activeTab === 'dashboard'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="研究总览驾驶舱" onToast={showToast}>
                <DashboardPage
                  workspace={workspace}
                  audit={audit}
                  isActive={activeTab === 'dashboard'}
                  widgets={uiCustom.dashboardWidgets}
                  onOpenCustomizeWidgets={() => openCustomizeDrawer('modules')}
                  onOpenAnchorInbox={() => navigateLedger({ subView: 'anchors' })}
                  onNavigateTab={setActiveTab}
                  onOpenMarketTemp={openMarketTemp}
                  onOpenEntity={jumpToEntity}
                  onQuickCreate={handleQuickCreate}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('market_temp') && (
            <KeepAlivePane active={activeTab === 'market_temp'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="市场温度与大盘" onToast={showToast}>
                <MarketTemperaturePage
                  isActive={activeTab === 'market_temp'}
                  initialSubView={marketTempSubView}
                  onNavigateBacktestData={(poolId?: string) => {
                    openTab('backtest');
                    showToast(
                      poolId
                        ? t(
                            `已跳转策略回测实验室，请在「本地数据仓管理」同步 ${poolId} 成分股升级广度口径`,
                            `Opened Backtest Lab — sync ${poolId} constituents in Local Market Store`
                          )
                        : t(
                            '已跳转策略回测实验室，请在「本地数据仓管理」同步指数成分股',
                            'Opened Backtest Lab — sync index constituents in Local Market Store'
                          ),
                      'info'
                    );
                  }}
                  onOpenTechnical={(secidOrQuery: string) => {
                    openTechnical(secidOrQuery, 'real');
                  }}
                  onMergeMacroToLedger={(text: string) => {
                    navigateLedger({ subView: 'createDaily', macroSummaryDraft: text });
                  }}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('etf_flow') && (
            <KeepAlivePane
              active={activeTab === 'etf_flow'}
              activeDisplay="block"
              className="scroll-page page-viewport-pane"
            >
              <PageErrorBoundary pageName="ETF 资金与申赎中心" onToast={showToast}>
                <EtfFlowPage
                  isActive={activeTab === 'etf_flow'}
                  onOpenFullscreenStock={(q) => openFullscreenStock(q)}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('watchlist') && (
            <KeepAlivePane active={activeTab === 'watchlist'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="全球市场实时盯盘" onToast={showToast}>
                <WatchlistPage
                  workspace={workspace}
                  isActive={activeTab === 'watchlist'}
                  defaultViewMode={uiCustom.watchlistDefaultView}
                  onOpenEntity={handleOpenEntity}
                  onPreviewEntity={setPreviewEntity}
                  onQuickAnalyzeStock={(queryLabel) => {
                    navigateLedger({ subView: 'createJudgment', judgeQuery: queryLabel });
                  }}
                  onOpenTechnical={openTechnical}
                  onOpenFullscreenStock={(secidOrQuery) => openFullscreenStock(secidOrQuery)}
                  onNavigateShortTerm={RESEARCH_ONLY_MODE ? undefined : () => handleChangeWorkbenchMode('short_term')}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('technical') && (
            <KeepAlivePane active={activeTab === 'technical'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="技术流派与预警实验室" onToast={showToast}>
                <TechnicalLabPage
                  workspace={workspace}
                  aiConfig={aiConfig}
                  isActive={activeTab === 'technical'}
                  initialTargetQuery={targetTechnicalQuery}
                  initialAccountType={targetTechnicalAccount}
                  onConsumeInitial={() => setTargetTechnicalQuery(null)}
                  onRadarSummaryChange={setTechRadarSummary}
                  onOpenEntity={handleOpenEntity}
                  onQuickAnalyzeStock={(queryLabel) => {
                    navigateLedger({ subView: 'createJudgment', judgeQuery: queryLabel, judgeDimension: 'technical' });
                  }}
                  onOpenFullscreenStock={(q) => openFullscreenStock(q)}
                  onOpenMarketTemp={openMarketTemp}
                  onOpenAiSettings={() => setAiModalOpen(true)}
                  onEnsureFullWorkspace={ensureFullWorkspace}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('trades') && (
            <KeepAlivePane active={activeTab === 'trades'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="交易账本与归因中心" onToast={showToast}>
                <TradeLedgerPage
                  key={workspace.paths.projectRoot}
                  workspace={workspace}
                  aiConfig={aiConfig}
                  onOpenEntity={handleOpenEntity}
                  onOpenTechnical={openTechnical}
                  onOpenAiSettings={() => setAiModalOpen(true)}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('backtest') && (
            <KeepAlivePane active={activeTab === 'backtest'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="策略回测实验室" onToast={showToast}>
                <BacktestLabPage
                  workspace={workspace}
                  aiConfig={aiConfig}
                  onJobStarted={handleJobStarted}
                  onOpenEntity={handleOpenEntity}
                  onOpenFullscreenStock={(q) => openFullscreenStock(q)}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('intel') && (
            <KeepAlivePane active={activeTab === 'intel'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="情报信源与进化中心" onToast={showToast}>
                <IntelHubPage
                  aiConfig={aiConfig}
                  recentIntelJob={recentIntelJob}
                  eveningBoardNav={intelEveningNav}
                  onConsumeEveningBoardNav={() => setIntelEveningNav(null)}
                  onJumpToDailyReview={(date) => {
                    const match = workspace?.ledger?.dailyReviews?.find((d) => d.date === date);
                    navigateLedger({ subView: 'daily', dailyId: match ? match.id : `daily-${date}` });
                  }}
                  onJobStarted={handleJobStarted}
                  onJobFinished={refreshJobs}
                  onOpenAiSettings={() => setAiModalOpen(true)}
                  onRequestMutation={handleRequestMutation}
                  onImportToDailyReview={(ref) => {
                    navigateLedger({ subView: 'createDaily', intelRef: ref });
                    showToast(`已导入 ${ref.date} 情报主线风向至「录入日度复盘」参考材料区`, 'success');
                  }}
                  onPendingCountChange={setIntelPendingCount}
                  onToast={showToast}
                />
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('methodology') && (
            <KeepAlivePane active={activeTab === 'methodology'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="方法论卡片库" onToast={showToast}>
                {isReplaying ? (
                  <div style={{ padding: '16px 20px' }}>
                    <ReplayMuteNotice moduleName="方法论卡片库（含全量修订与后续版本）" />
                  </div>
                ) : (
                  <MethodologyPage
                    workspace={workspace}
                    aiConfig={aiConfig}
                    isActive={activeTab === 'methodology'}
                    recentIngestJob={recentMethodIngestJob}
                    onJobStarted={handleJobStarted}
                    onJobFinished={refreshJobs}
                    initialCardId={targetMethodCard}
                    initialConflictId={targetConflict}
                    initialModal={targetMethodModal}
                    initialDraftNote={pendingDraftNote?.target === 'method' ? pendingDraftNote : null}
                    onDraftNoteAccepted={handleDraftNoteAccepted}
                    onConsumeInitial={() => {
                      setTargetMethodCard(null);
                      setTargetConflict(null);
                      setTargetMethodModal(null);
                      setPendingDraftNote((prev) => (prev?.target === 'method' ? null : prev));
                    }}
                    onOpenEntity={handleOpenEntity}
                    onOpenAiSettings={() => setAiModalOpen(true)}
                    onRequestMutation={handleRequestMutation}
                    onHydrateEntity={hydrateWorkspaceEntity}
                    onEnsureFullWorkspace={ensureFullWorkspace}
                    onToast={showToast}
                  />
                )}
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('cognition') && (
            <KeepAlivePane active={activeTab === 'cognition'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="行业前沿认知库" onToast={showToast}>
                {isReplaying ? (
                  <ReplayMuteNotice moduleName={t('行业前沿认知库', 'Industry Cognition')} reason={t(
                    `暂无 ${replayAsOfDate} 的认知库版本快照。`,
                    `No cognition library snapshot is available for ${replayAsOfDate}.`)} />
                ) : (
                  <CognitionPage
                    workspace={workspace}
                    aiConfig={aiConfig}
                    recentIngestJob={recentCogIngestJob}
                    onJobStarted={handleJobStarted}
                    onJobFinished={refreshJobs}
                    initialCardId={targetCogCard}
                    initialModal={targetCogModal}
                    initialDraftNote={pendingDraftNote?.target === 'cognition' ? pendingDraftNote : null}
                    onDraftNoteAccepted={handleDraftNoteAccepted}
                    onConsumeInitial={() => {
                      setTargetCogCard(null);
                      setTargetCogModal(null);
                      setPendingDraftNote((prev) => (prev?.target === 'cognition' ? null : prev));
                    }}
                    onOpenEntity={handleOpenEntity}
                    onOpenAiSettings={() => setAiModalOpen(true)}
                    onRequestMutation={handleRequestMutation}
                    onHydrateEntity={hydrateWorkspaceEntity}
                    onEnsureFullWorkspace={ensureFullWorkspace}
                    onToast={showToast}
                  />
                )}
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('ledger') && (
            <KeepAlivePane active={activeTab === 'ledger'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="研判与复盘台账" onToast={showToast}>
                {isReplaying ? (
                  <div style={{ padding: '16px 20px' }}>
                    <ReplayMuteNotice moduleName="研判与复盘台账（含截面后复盘与修订记录）" />
                  </div>
                ) : (
                  <LedgerPage
                    workspace={workspace}
                    aiConfig={aiConfig}
                    theme={theme}
                    recentDailyJob={recentDailyJob}
                    recentJudgmentJob={recentJudgmentJob}
                    onJobStarted={handleJobStarted}
                    onJobFinished={refreshJobs}
                    initialDailyId={targetDailyId}
                    initialJudgmentId={targetJudgeId}
                    initialMode={targetLedgerMode}
                    initialJudgeQuery={targetJudgeQuery}
                    navRequest={ledgerNavReq}
                    initialDraftNote={pendingDraftNote?.target === 'judgment' ? pendingDraftNote : null}
                    onDraftNoteAccepted={handleDraftNoteAccepted}
                    onConsumeInitial={() => {
                      setTargetDailyId(null);
                      setTargetJudgeId(null);
                      setTargetLedgerMode(null);
                      setTargetJudgeQuery(null);
                      setPendingDraftNote((prev) => (prev?.target === 'judgment' ? null : prev));
                    }}
                    onOpenEntity={handleOpenEntity}
                    onPreviewEntity={setPreviewEntity}
                    onOpenTechnical={openTechnical}
                    onOpenEveningBoard={openEveningBoard}
                    onOpenAiSettings={() => setAiModalOpen(true)}
                    onRequestMutation={handleRequestMutation}
                    onHydrateEntity={hydrateWorkspaceEntity}
                    onEnsureFullWorkspace={ensureFullWorkspace}
                    onToast={showToast}
                  />
                )}
              </PageErrorBoundary>
            </KeepAlivePane>
          )}

          {visitedTabs.has('maintenance') && (
            <KeepAlivePane active={activeTab === 'maintenance'} className="page-viewport page-viewport-pane">
              <PageErrorBoundary pageName="质检·推送·备份中心" onToast={showToast}>
                {isReplaying ? <ReplayMuteNotice moduleName={t('质检·推送·备份中心', 'Maintenance')} /> : (
                <MaintenancePage
                  workspace={workspace}
                  audit={audit}
                  isActive={activeTab === 'maintenance'}
                  onRerunAudit={async () => {
                    const au = await api.runAudit();
                    setAudit(au);
                    showToast(t('三库全量质检完成', 'Full 3-library audit completed'), 'success');
                  }}
                  onRequestMutation={handleRequestMutation}
                  onRestored={async (msg) => {
                    await loadAll(false);
                    showToast(msg, 'success');
                  }}
                  onToast={showToast}
                />
                )}
              </PageErrorBoundary>
            </KeepAlivePane>
          )}
          {/* 打印导出机构 PDF 固定合规免责页脚 */}
          <div className="print-compliance-footer">
            <strong>{t('合规免责声明：', 'Compliance Disclaimer: ')}</strong>
            {t(
              '本文件由本地优先三库投研工作台生成，仅供个人/机构内部研究笔记整理与复盘归档使用，不构成任何证券投资咨询、荐股、目标价预测或买卖建议。投资决策及全部风险由使用者自行承担。',
              'Generated by Local-First Secondary Research Workbench for internal research documentation and review archiving only. Does not constitute investment advice, security recommendations, or price targets.'
            )}{' '}
            · {new Date().toISOString().slice(0, 16).replace('T', ' ')}
          </div>
          </Suspense>
        </main>

        {/* 模块四：单一 34px 终端状态底栏 + 默认收口为向上抽屉的 SlimeBot AI（支持一键固定输入条；禅模式隐藏） */}
        {!isZenLayout && (
        <div className="no-print" data-assistant-layer="true" style={{ position: 'relative', flexShrink: 0 }}>
          <Suspense fallback={null}>
            <BotBottomDock
              collapsedToStatusBar={!pinnedBottomBar}
              pinnedBottomBar={pinnedBottomBar}
              onTogglePinBottomBar={handleTogglePinBottomBar}
              focusProMode={effectiveFocusProMode}
              slimeHidden={slimeHidden}
              onShowSlime={() => handleToggleSlimeHidden(false)}
              onOpenFullscreenStock={(q) => openFullscreenStock(q)}
              onOpenEntity={handleOpenEntity}
            />
          </Suspense>
          <TerminalStatusBar
            jobs={isReplaying ? [] : jobs}
            pinnedBottomBar={pinnedBottomBar}
            onTogglePinBottomBar={handleTogglePinBottomBar}
            onOpenFullscreenStock={(secid, name) => openFullscreenStock(secid, name)}
            onOpenMarketTemp={() => openMarketTemp('temperature')}
            onJumpToJob={jumpToJob}
          />
        </div>
        )}
      </div>

      {/* 全局跨三库、17 功能模块与全市场证券秒搜（按需懒加载） */}
      {!isReplaying && cmdOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={cmdOpen}
            workspace={workspace}
            initialFocusHint={cmdHintMode}
            onClose={() => {
              setCmdOpen(false);
              setCmdHintMode('all');
            }}
            onSelectEntity={jumpToEntity}
            onSelectTab={setActiveTab}
            onOpenFullscreenStock={(secid, name) => openFullscreenStock(secid, name)}
            onAddToWatchlist={isReplaying ? undefined : handleAddSecurityToWatchlist}
            onEnsureFullWorkspace={ensureFullWorkspace}
          />
        </Suspense>
      )}

      {/* 三合一可视化「外观风格 · 页面布局 · 功能模块」定制抽屉（按需懒加载） */}
      {customizeOpen && (
        <Suspense fallback={null}>
          <WorkspaceCustomizeDrawer
            open={customizeOpen}
            initialTab={customizeTab}
            state={uiCustom}
            workbenchMode={workbenchMode}
            focusProMode={effectiveFocusProMode}
            partnerForceFocus={partnerForceFocus}
            slimeHidden={slimeHidden}
            onChangeState={updateUiCustom}
            onToggleFocusProMode={handleToggleFocusProMode}
            onToggleSlimeHidden={() => handleToggleSlimeHidden()}
            onOpenBrandModal={() => setBrandModalOpen(true)}
            onClose={() => setCustomizeOpen(false)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 跨库双链右侧预览抽屉（按需懒加载；回溯态允许只读 M:NNN 方法论卡片溯源） */}
      {previewEntity && (!isReplaying || previewEntity.kind === 'methodology') && (
        <Suspense fallback={null}>
          <EntityPreviewDrawer
            entity={previewEntity}
            contextEdgeKey={previewEdgeKey}
            workspace={workspace}
            onHydrateEntity={hydrateWorkspaceEntity}
            onClose={() => {
              setPreviewEntity(null);
              setPreviewEdgeKey(null);
            }}
            onJumpToMain={jumpToEntity}
            onPreviewEntity={handleOpenEntity}
          />
        </Suspense>
      )}

      {/* 全局实时预警信号流右侧覆盖抽屉（按需懒加载） */}
      <Suspense fallback={null}>
        <SignalStreamDrawer
          onOpenFullscreenStock={(q, name, options) => openFullscreenStock(q, name, options)}
          onOpenEntity={handleOpenEntity}
          onOpenSignalMatrix={() => {
            openTab('technical');
            window.dispatchEvent(new CustomEvent('srw:set-technical-subview', { detail: { subView: 'matrix' } }));
          }}
        />
      </Suspense>

      {/* AI 自动复盘引擎配置模态框（按需懒加载） */}
      {aiModalOpen && (
        <Suspense fallback={null}>
          <AiConfigModal
            open={aiModalOpen}
            config={aiConfig}
            onClose={() => setAiModalOpen(false)}
            onSaved={(cfg) => setAiConfig(cfg)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 模块一：可插拔数据源与接口管理模态框（按需懒加载） */}
      {dataSourceModalOpen && (
        <Suspense fallback={null}>
          <DataSourceModal
            open={dataSourceModalOpen}
            initialChannel={dataSourceInitialChannel}
            onClose={() => setDataSourceModalOpen(false)}
            onUpdated={(cfg) => setDataSourceConfig(cfg)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 雪球可视化登录授权弹窗（仅首次触发授权事件时懒加载） */}
      {xueqiuAuthTrigger && (
        <Suspense fallback={null}>
          <XueqiuLoginModal initialDetail={xueqiuAuthTrigger} onToast={showToast} />
        </Suspense>
      )}

      {/* 方案 A：工作空间切换 & 离线授权管理模态框（按需懒加载） */}
      {workspaceModalOpen && (
        <Suspense fallback={null}>
          <WorkspaceLicenseModal
            open={workspaceModalOpen}
            initialTab={workspaceModalTab}
            workspaceProfile={workspaceProfile}
            license={licenseStatus}
            entitlements={entitlementsStatus}
            onClose={() => {
              setWorkspaceModalOpen(false);
              setWorkspaceModalTab('workspace');
            }}
            onProfileUpdated={(p) => setWorkspaceProfile(p)}
            onLicenseUpdated={(lic, ents) => {
              setLicenseStatus(lic);
              if (ents) {
                setEntitlementsStatus(ents);
                setClientEntitlements(ents, lic.machineCode || '');
              } else {
                api.getAppLicense().then((res) => {
                  if (res?.entitlements) {
                    setEntitlementsStatus(res.entitlements);
                    setClientEntitlements(res.entitlements, lic.machineCode || '');
                  }
                }).catch(() => {});
              }
            }}
            onWorkspaceSwitched={(nextProfile) => {
              applyWorkspaceRootTransition(nextProfile?.activeProjectRoot || '', { forceReset: true });
              return loadAll(false);
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 商业化受控权益统一升级引导弹窗（按需懒加载） */}
      {upgradeGateDetail && (
        <Suspense fallback={null}>
          <UpgradeGateModal
            detail={upgradeGateDetail}
            machineCode={licenseStatus?.machineCode}
            onClose={() => setUpgradeGateDetail(null)}
            onOpenLicenseModal={() => {
              setWorkspaceModalTab('license');
              setWorkspaceModalOpen(true);
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 左上角工作台品牌个性化定制模态框（按需懒加载） */}
      {brandModalOpen && (
        <Suspense fallback={null}>
          <BrandCustomizeModal
            open={brandModalOpen}
            brandState={brandState}
            aiConfig={aiConfig}
            onClose={() => setBrandModalOpen(false)}
            onSaved={(st) => {
              setBrandState(st);
              if (st.profile?.title) document.title = st.profile.title;
            }}
            onOpenAiSettings={() => setAiModalOpen(true)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 写盘确认门（Diff Preview + 原子备份落库，按需懒加载） */}
      {!isReplaying && pendingMutation?.preview && (
        <div className="confirm-layer-host">
          <Suspense fallback={null}>
            <DiffConfirmModal
              preview={pendingMutation.preview}
              committing={committing}
              onCancel={() => setPendingMutation(null)}
              onConfirm={handleConfirmMutation}
            />
          </Suspense>
        </div>
      )}

      {/* 弈盘风格：全局任意标的/期货个股全屏研究工作台（按需懒加载） */}
      {fullscreenStockQuery !== null && (isReplaying || fullscreenStockQuery) && (
        <Suspense fallback={null}>
          <StockFullscreenModal
            key={`fs-${workspaceEpoch}-${isReplaying}`}
            queryOrSecid={fullscreenStockQuery}
            alertContext={fullscreenAlertContext}
            onClose={() => {
              setFullscreenStockQuery(null);
              setFullscreenAlertContext(null);
            }}
            onChangeTarget={(nextQ, nextName) => openFullscreenStock(nextQ, nextName)}
            onTargetResolved={(info) => handleActiveStockChange(info, workspaceEpoch)}
            onOpenEntity={handleOpenEntity}
            onQuickAnalyzeStock={(queryLabel, dimension, handoffContext?: QuickAnalyzeHandoffContext) => {
              setFullscreenStockQuery(null);
              setFullscreenAlertContext(null);
              navigateLedger({
                subView: 'createJudgment',
                judgeQuery: queryLabel,
                judgeDimension: dimension || null,
                evidenceSnapshotId: handoffContext?.evidenceSnapshotId ?? null,
                evidenceSummary: handoffContext?.evidenceSummary ?? null,
                alertContext: handoffContext?.alertContext ?? null,
              });
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 浏览器系统级置顶悬浮窗（按需懒加载） */}
      <Suspense fallback={null}>
        <BotPipWindow />
      </Suspense>

      {/* 蓝色史莱姆团子 · 权限可调全局悬浮 Bot（按需懒加载） */}
      {!effectiveFocusProMode && !slimeHidden && (
        <div className="no-print" data-assistant-layer="true">
          <Suspense fallback={null}>
            <SlimeBotWidget
              aiConfig={aiConfig}
              compactEdge={activeTab === 'st_watch'}
              onHideToDock={() => handleToggleSlimeHidden(true)}
              onOpenAiSettings={() => setAiModalOpen(true)}
              onOpenFullscreenStock={(q) => openFullscreenStock(q)}
              onOpenEntity={handleOpenEntity}
              onToast={showToast}
            />
          </Suspense>
        </div>
      )}

      {/* 全局键盘快捷键速查表 (?)（按需懒加载） */}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      )}

      {/* 盘中闪念速记框 (Ctrl+Shift+N)（按需懒加载） */}
      {quickNotesOpen && !isReplaying && (
        <Suspense fallback={null}>
          <QuickNotesModal
            open={quickNotesOpen}
            workspaceRoot={workspace.paths.projectRoot}
            defaultSymbol={activeStockCtx?.secid || lastStockQuery || firstWatchlistSecid}
            defaultSymbolName={activeStockCtx?.name || ''}
            onClose={() => setQuickNotesOpen(false)}
            onConvertToDraft={(target, note) => {
              setPendingDraftNote({
                noteId: note.id,
                target,
                symbol: note.symbol || '',
                symbolName: note.symbolName || '',
                tag: note.tag || '盘中灵感',
                text: note.text,
                createdAt: note.createdAt,
                nonce: Date.now(),
              });
              if (target === 'cognition') {
                setActiveTab('cognition');
              } else if (target === 'method') {
                setActiveTab('methodology');
              } else {
                setActiveTab('ledger');
              }
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* 商业版首次 3 分钟角色向导与专注专业模式配置（按需懒加载） */}
      {roleWizardOpen && (
        <Suspense fallback={null}>
          <RoleOnboardingModal
            open={roleWizardOpen}
            initialPrefs={uiPrefs}
            machineCode={licenseStatus?.machineCode || ''}
            canDismiss={uiPrefs.onboarded || !eulaStatus?.required}
            onApply={handleApplyUiPrefs}
            onQuickSetupDone={({ addedStocks, aiConfigured, licenseActivated }) => {
              const parts: string[] = [];
              if (addedStocks > 0) parts.push(`已导入 ${addedStocks} 只初始观察股`);
              if (aiConfigured) parts.push('AI 密钥已保存');
              if (licenseActivated) parts.push('离线授权已激活');
              if (parts.length > 0) {
                showToast(parts.join(' · '), 'success');
                loadAll(false);
              }
              // 兑现向导第 2 步承诺：若勾选了初始自选股且为波段投研模式，直接落地至实时自选盯盘页立即可看行情与 K 线
              if (addedStocks > 0) {
                setActiveTab('watchlist');
              }
            }}
            onToast={showToast}
            onClose={() => setRoleWizardOpen(false)}
          />
        </Suspense>
      )}

      {/* 商业版首次启动 EULA（按需懒加载） */}
      {eulaStatus?.required && !eulaStatus?.accepted && (
        <div className="eula-layer-host">
          <Suspense fallback={null}>
            <EulaOnboardingModal
              eula={eulaStatus}
              onAccepted={(next) => setEulaStatus(next)}
              onToast={showToast}
            />
          </Suspense>
        </div>
      )}

      {/* 全局语义分级多条堆叠 Toast 队列 */}
      <ToastStack items={toasts} onDismiss={dismissToast} />
    </div>
    </AlertStreamProvider>
    </SlimeBotProvider>
    </HoverKlineProvider>
    </EventStreamProvider>
  );
};

export const App: React.FC = () => (
  <ReplayProvider>
    <AppInner />
  </ReplayProvider>
);

export default App;
