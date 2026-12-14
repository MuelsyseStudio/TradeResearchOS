import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  BellPlus,
  CheckCircle2,
  Clock,
  Edit3,
  ExternalLink,
  EyeOff,
  Loader2,
  Maximize2,
  MonitorUp,
  Newspaper,
  Palette,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  Shield,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { CRYPTO_ENABLED, RESEARCH_ONLY_MODE } from '../config/edition';
import type {
  AiSafeConfig,
  BotWatchAlertItem,
  EntityRef,
} from '../types';
import { AiProviderPicker } from './AiProviderPicker';
import { AgentMemoryPanel } from './AgentMemoryPanel';
import { BotAnswerLearning } from './BotAnswerLearning';
import { BotAnswerReview, BotChatProgress } from './BotAnswerReview';
import { MarkdownBlock } from './MarkdownBlock';
import {
  ORB_MASCOTS,
  getOrbMascot,
  filterBotMessagesForReplay,
  MascotSprite,
  TOOL_LABELS,
  useSlimeBot,
  type BotConfigWithApproval,
} from '../contexts/SlimeBotContext';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';

type WatchAlertConditionId =
  | 'price_above'
  | 'price_below'
  | 'pct_above'
  | 'pct_below'
  | 'vol_ratio_above'
  | 'ma_above'
  | 'ma_below';

type WatchAlertChannelId = 'signal_stream' | 'feishu' | 'bark' | 'webhook';

type WatchAlertConditionDraft = {
  condition: WatchAlertConditionId;
  threshold: string;
};

type CompoundWatchAlertItem = BotWatchAlertItem & {
  logic?: 'AND' | 'OR';
  conditions?: Array<{ condition: string; threshold: number }>;
  scheduleMode?: 'market_hours' | 'all_day';
  maxTriggersPerDay?: number | null;
  expiresAt?: string | null;
  quietHours?: { start: string; end: string } | null;
  channels?: WatchAlertChannelId[];
  dailyTriggerDate?: string | null;
  dailyTriggerCount?: number;
};

const WATCH_ALERT_CHANNEL_OPTIONS: Array<{ id: WatchAlertChannelId; labelZh: string; labelEn: string }> = [
  { id: 'signal_stream', labelZh: '信号流', labelEn: 'Signal Stream' },
  { id: 'feishu', labelZh: '飞书', labelEn: 'Feishu' },
  { id: 'bark', labelZh: 'Bark 强提醒', labelEn: 'Bark' },
  { id: 'webhook', labelZh: 'Webhook', labelEn: 'Webhook' },
];

function safeExternalHttpUrl(raw: string | null | undefined): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  } catch {
    // invalid url
  }
  return '';
}

function formatWatchConditionBrief(condition: string, threshold: number, isEn: boolean): string {
  switch (condition) {
    case 'price_above':
      return `${isEn ? 'Price≥' : '现价≥'}${threshold}`;
    case 'price_below':
      return `${isEn ? 'Price≤' : '现价≤'}${threshold}`;
    case 'pct_above':
      return `${isEn ? 'Chg≥' : '涨幅≥'}${threshold}%`;
    case 'pct_below':
      return `${isEn ? 'Chg≤' : '跌幅≤'}${threshold}%`;
    case 'vol_ratio_above':
      return `${isEn ? 'VolR≥' : '量比≥'}${threshold}x`;
    case 'ma_above':
      return `${isEn ? '≥MA' : '站上MA'}${threshold}`;
    case 'ma_below':
      return `${isEn ? '≤MA' : '跌破MA'}${threshold}`;
    default:
      return `${condition} ${threshold}`;
  }
}

const SANITIZE_WIDGET_SOURCE_RULES: [RegExp, string][] = [
  [new RegExp('(?:lib|py)?' + 'duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('(?:py)?' + 'sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('(?<![A-Za-z])' + 'kb[\\s_-]*' + 'v2(?![A-Za-z0-9])', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

function sanitizeBotSourceLabel(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_WIDGET_SOURCE_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

interface SlimeBotWidgetProps {
  aiConfig: AiSafeConfig | null;
  compactEdge?: boolean;
  onHideToDock?: () => void;
  onOpenAiSettings: () => void;
  onOpenFullscreenStock?: (secidOrQuery: string) => void;
  onOpenEntity?: (ref: EntityRef) => void;
  onToast: (msg: string) => void;
}

const SLIME_POSITION_KEY = 'srw-slime-pos-v1';
const DEFAULT_SLIME_POSITION = { right: 24, bottom: 58 };
const EDGE = 8;
type AnchorPosition = typeof DEFAULT_SLIME_POSITION;
type Dimensions = { width: number; height: number };

function viewportDimensions(): Dimensions {
  return typeof window === 'undefined' ? { width: 1024, height: 768 }
    : { width: window.innerWidth, height: window.innerHeight };
}

function clampAnchor(pos: AnchorPosition, viewport: Dimensions, panel: Dimensions): AnchorPosition {
  const fit = (offset: number, available: number) => Math.max(EDGE, Math.min(offset, available - EDGE));
  return { right: fit(pos.right, viewport.width - panel.width), bottom: fit(pos.bottom, viewport.height - panel.height) };
}

function readSlimePosition(): AnchorPosition {
  try {
    const stored = JSON.parse(localStorage.getItem(SLIME_POSITION_KEY) || 'null');
    if (Number.isFinite(stored?.right) && Number.isFinite(stored?.bottom)) {
      return clampAnchor(stored, viewportDimensions(), { width: 80, height: 80 });
    }
  } catch {
    // Storage is optional for private or embedded windows.
  }
  return clampAnchor(DEFAULT_SLIME_POSITION, viewportDimensions(), { width: 80, height: 80 });
}

const QUICK_PROMPTS = [
  '复盘最近交易日A股走势、催化与情绪周期',
  '看看今天自选盘面和情绪',
  '在A股筛选ROE≥15%且PE≤25的前8只标的',
  '排查台账到期观察锚与过期认知卡片',
  '查下我交易账本最近的胜率和坏习惯成本',
];

export const SlimeBotWidget: React.FC<SlimeBotWidgetProps> = ({
  aiConfig,
  compactEdge = false,
  onHideToDock,
  onOpenAiSettings,
  onOpenFullscreenStock,
  onOpenEntity,
  onToast,
}) => {
  const { t } = useI18n();
  const { asOfDate, isReplaying } = useReplay();
  const {
    mode,
    setMode,
    drawerTab,
    setDrawerTab,
    dockDrawerOpen,
    botState,
    setBotState,
    ticker,
    tickerLoading,
    watchState,
    setWatchState,
    inputText,
    setInputText,
    sending,
    provider,
    setProvider,
    loadState,
    refreshTicker,
    saveConfig: ctxSaveConfig,
    updateAlertFeed,
    sendMessage,
    approveAction: handleApproveAction,
    undoBackup: handleUndoBackup,
    clearHistory: handleClearHistory,
    petStatusHydrated,
    externalFloatingActive,
    desktopPetActive,
    desktopPetRecalling,
    nativeCapabilityReady,
    pipSupported,
    launchDesktopPet: handleLaunchDesktopPet,
    openPipWindow: handleOpenPipWindow,
    recallDesktopPet: handleRecallDesktopPet,
  } = useSlimeBot();

  const [dismissedAlertId, setDismissedAlertId] = useState<string>('');
  const [editingAlertMeta, setEditingAlertMeta] = useState<{
    id: string;
    secid: string;
    code: string;
    secuCode: string;
    name: string;
    marketKind: string;
    currency: string;
    originalLabel: string;
  } | null>(null);
  const [newAlertQuery, setNewAlertQuery] = useState('');
  const [newAlertLogic, setNewAlertLogic] = useState<'AND' | 'OR'>('AND');
  const [newAlertConditions, setNewAlertConditions] = useState<WatchAlertConditionDraft[]>([
    { condition: 'price_above', threshold: '' },
  ]);
  const [newAlertScheduleMode, setNewAlertScheduleMode] = useState<'market_hours' | 'all_day'>('market_hours');
  const [newAlertMaxPerDay, setNewAlertMaxPerDay] = useState('');
  const [newAlertExpiresAt, setNewAlertExpiresAt] = useState('');
  const [newAlertQuietStart, setNewAlertQuietStart] = useState('');
  const [newAlertQuietEnd, setNewAlertQuietEnd] = useState('');
  const [newAlertChannels, setNewAlertChannels] = useState<WatchAlertChannelId[]>(['signal_stream']);
  const [showAlertAdvanced, setShowAlertAdvanced] = useState(false);
  const [newAlertNote, setNewAlertNote] = useState('');
  const [newSchedName, setNewSchedName] = useState('');
  const [newSchedTime, setNewSchedTime] = useState('08:30');
  const [newSchedPrompt, setNewSchedPrompt] = useState('');
  const [runningSchedId, setRunningSchedId] = useState<string | null>(null);
  const [evaluatingAlerts, setEvaluatingAlerts] = useState(false);
  const [updatingFeed, setUpdatingFeed] = useState(false);
  const [feedFilter, setFeedFilter] = useState<'all' | 'signal' | 'news' | 'schedule'>('all');
  const [alertsSubTab, setAlertsSubTab] = useState<'signal' | 'news'>('signal');
  const [pollingNews, setPollingNews] = useState(false);
  const [savingNewsCfg, setSavingNewsCfg] = useState(false);
  const [newsSourcesDraft, setNewsSourcesDraft] = useState<string[]>([
    'wscn_astock',
    'wscn_global',
    'em_important',
    'em_company',
    'rss',
  ]);
  const [newsKeywordsDraft, setNewsKeywordsDraft] = useState('');
  const [newsMatchWatchlistDraft, setNewsMatchWatchlistDraft] = useState(false);
  const [newsImportantOnlyDraft, setNewsImportantOnlyDraft] = useState(true);
  const [newsIntervalDraft, setNewsIntervalDraft] = useState(180);
  const [newsMaxPushDraft, setNewsMaxPushDraft] = useState(3);
  const [newsChannelsDraft, setNewsChannelsDraft] = useState<WatchAlertChannelId[]>(['signal_stream']);
  const [newsQuietStartDraft, setNewsQuietStartDraft] = useState('');
  const [newsQuietEndDraft, setNewsQuietEndDraft] = useState('');
  const newsDraftHydratedRef = useRef(false);

  const showSettings = drawerTab === 'settings';
  const setShowSettings = (v: boolean | ((prev: boolean) => boolean)) => {
    setDrawerTab((cur) => {
      const next = typeof v === 'function' ? v(cur === 'settings') : v;
      return next ? 'settings' : 'chat';
    });
  };
  const [hoveringSlime, setHoveringSlime] = useState(false);

  const [draftName, setDraftName] = useState('波波');
  const [draftCustomPrompt, setDraftCustomPrompt] = useState('');

  const [pos, setPos] = useState(readSlimePosition);
  const [viewport, setViewport] = useState(viewportDimensions);
  const [panelSize, setPanelSize] = useState<(Dimensions & { mode: typeof mode }) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelVisible = mode !== 'slime' || (petStatusHydrated && !dockDrawerOpen && !externalFloatingActive);
  const sizing = {
    width: Math.min(mode === 'chat' ? 458 : mode === 'ticker' ? 356 : 80, Math.max(0, viewport.width - 2 * EDGE)),
    height: Math.min(mode === 'chat' ? 640 : mode === 'ticker' ? 380 : 80, Math.max(0, viewport.height - 2 * EDGE)),
  };
  const boundingSize = mode !== 'chat' && panelSize?.mode === mode ? panelSize : sizing;
  const anchor = clampAnchor(pos, viewport, boundingSize);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; anchor: AnchorPosition } | null>(null);
  const wasDragged = useRef(false);

  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (botState?.config) {
      setDraftName(botState.config.botName || '波波');
      setDraftCustomPrompt(botState.config.customPrompt || '');
    }
  }, [botState?.config?.botName, botState?.config?.customPrompt]);

  const visibleMessages = filterBotMessagesForReplay(botState?.messages, isReplaying, asOfDate);

  useEffect(() => {
    if (mode === 'chat') {
      setTimeout(() => chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
    }
  }, [mode, visibleMessages.length, sending]);

  const modeRef = useRef(mode);
  modeRef.current = mode;

  useLayoutEffect(() => {
    const resize = () => {
      const next = viewportDimensions();
      setViewport(next);
      const curMode = modeRef.current;
      const box = {
        width: Math.min(curMode === 'chat' ? 458 : curMode === 'ticker' ? 356 : 80, Math.max(0, next.width - 2 * EDGE)),
        height: Math.min(curMode === 'chat' ? 640 : curMode === 'ticker' ? 380 : 80, Math.max(0, next.height - 2 * EDGE)),
      };
      setPos((current) => clampAnchor(current, next, box));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || mode === 'chat') return;
    const measure = () => {
      const { width, height } = panel.getBoundingClientRect();
      setPanelSize((previous) => previous?.mode === mode && previous.width === width && previous.height === height
        ? previous : { width, height, mode });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [mode, panelVisible, viewport]);

  useEffect(() => {
    try { localStorage.setItem(SLIME_POSITION_KEY, JSON.stringify(pos)); } catch {}
  }, [pos]);

  const dragHandlers = {
    onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
      if (e.button !== 0 || !e.isPrimary || (e.target as Element).closest('button, input, select, textarea, a, [data-no-drag]')) return;
      wasDragged.current = false;
      dragRef.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, anchor };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!wasDragged.current && Math.hypot(dx, dy) < 4) return;
      wasDragged.current = true;
      setPos(clampAnchor({ right: drag.anchor.right - dx, bottom: drag.anchor.bottom - dy }, viewport, boundingSize));
    },
    onLostPointerCapture() { dragRef.current = null; },
  };

  const handleSaveConfig = async (patch: Partial<BotConfigWithApproval>, msg?: string) => {
    await ctxSaveConfig(patch, msg);
  };

  const handleSend = async (textOverride?: string) => {
    await sendMessage(textOverride, { openFloatingChat: false, attachContext: true });
  };

  const cfg = botState?.config;
  const selectedOrb = getOrbMascot(cfg?.avatarId);
  const lastBotMsg = [...visibleMessages].reverse().find((m) => m.role === 'assistant');
  const liveMood = sending ? 'thinking' : lastBotMsg?.mood || (!isReplaying ? ticker?.mood : undefined) || 'happy';
  const permBadgeColor =
    cfg?.permissionLevel === 3
      ? 'badge-crimson'
      : cfg?.permissionLevel === 2
      ? 'badge-navy'
      : cfg?.permissionLevel === 1
      ? 'badge-emerald'
      : 'badge-muted';

  const unreadCount = isReplaying ? 0 : (watchState?.notifications?.unreadCount || 0);
  const alertFeed = isReplaying ? [] : (botState?.alertFeed || []);
  const unreadFeedCount = isReplaying
    ? 0
    : (botState?.unreadAlertCount ?? alertFeed.filter((alert) => !alert.read).length);
  const handleFeedAction = async (action: 'read' | 'clear') => {
    setUpdatingFeed(true);
    try {
      await updateAlertFeed(action);
    } finally {
      setUpdatingFeed(false);
    }
  };
  const latestUnread = isReplaying ? null : (watchState?.notifications?.latestUnread || null);
  const showProactiveBubble = Boolean(!isReplaying && !compactEdge && latestUnread && latestUnread.id !== dismissedAlertId);
  const newsStreamCfg = watchState?.alertsStore?.newsStream;
  const newsSourceCatalog = watchState?.newsSourceCatalog || [
    { id: 'wscn_astock', labelZh: '华尔街见闻 · A股快讯', labelEn: 'WSCN A-Share', descZh: '', available: true },
    { id: 'wscn_global', labelZh: '华尔街见闻 · 全球宏观科技', labelEn: 'WSCN Global', descZh: '', available: true },
    { id: 'em_important', labelZh: '东财 7×24 · 产业宏观要闻', labelEn: 'EM Macro', descZh: '', available: true },
    { id: 'em_company', labelZh: '东财 7×24 · 上市公司重磅公告', labelEn: 'EM Filings', descZh: '', available: true },
    { id: 'rss', labelZh: '情报中心已启用 RSS 订阅', labelEn: 'Intel RSS', descZh: '', available: true },
  ];

  useEffect(() => {
    if (!newsStreamCfg || newsDraftHydratedRef.current) return;
    newsDraftHydratedRef.current = true;
    setNewsSourcesDraft(newsStreamCfg.sources?.length ? newsStreamCfg.sources : ['wscn_astock', 'wscn_global', 'em_important', 'em_company', 'rss']);
    setNewsKeywordsDraft((newsStreamCfg.keywords || []).join(', '));
    setNewsMatchWatchlistDraft(Boolean(newsStreamCfg.matchWatchlist));
    setNewsImportantOnlyDraft(newsStreamCfg.importantOnly !== false);
    setNewsIntervalDraft(newsStreamCfg.pollIntervalSec || 180);
    setNewsMaxPushDraft(newsStreamCfg.maxPushPerCycle || 3);
    setNewsChannelsDraft(
      (newsStreamCfg.channels?.length ? newsStreamCfg.channels : ['signal_stream']) as WatchAlertChannelId[]
    );
    setNewsQuietStartDraft(newsStreamCfg.quietHours?.start || '');
    setNewsQuietEndDraft(newsStreamCfg.quietHours?.end || '');
  }, [newsStreamCfg]);

  const handleToggleNewsSource = (sourceId: string) => {
    setNewsSourcesDraft((prev) => {
      if (prev.includes(sourceId)) {
        return prev.length > 1 ? prev.filter((x) => x !== sourceId) : prev;
      }
      return [...prev, sourceId];
    });
  };

  const handleToggleNewsChannel = (ch: WatchAlertChannelId) => {
    setNewsChannelsDraft((prev) => {
      if (prev.includes(ch)) {
        return prev.length > 1 ? prev.filter((x) => x !== ch) : prev;
      }
      return [...prev, ch];
    });
  };

  const handleSaveNewsStreamSettings = async (override?: Partial<{ enabled: boolean }>) => {
    if (isReplaying) {
      onToast(t(`历史回溯态（${asOfDate || '回溯中'}）下已静默新闻推送配置`, 'News push muted in replay'));
      return;
    }
    const qStart = newsQuietStartDraft.trim();
    const qEnd = newsQuietEndDraft.trim();
    if ((qStart && !qEnd) || (!qStart && qEnd)) {
      onToast(t('静默时段需同时填写开始和结束 HH:mm', 'Provide both quiet-hours start and end HH:mm'));
      return;
    }
    setSavingNewsCfg(true);
    try {
      const nextKeywords = newsKeywordsDraft
        .split(/[,，、;\n\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const prevKwSig = (newsStreamCfg?.keywords || []).join('|');
      const prevSrcSig = (newsStreamCfg?.sources || []).join('|');
      const filterChanged =
        nextKeywords.join('|') !== prevKwSig ||
        newsSourcesDraft.join('|') !== prevSrcSig ||
        newsMatchWatchlistDraft !== Boolean(newsStreamCfg?.matchWatchlist) ||
        newsImportantOnlyDraft !== (newsStreamCfg?.importantOnly !== false);
      const ws = await api.saveBotWatchSettings({
        newsStream: {
          enabled: override?.enabled !== undefined ? override.enabled : newsStreamCfg?.enabled !== false,
          sources: newsSourcesDraft.length ? newsSourcesDraft : ['wscn_astock', 'em_important', 'rss'],
          keywords: nextKeywords,
          matchWatchlist: newsMatchWatchlistDraft,
          importantOnly: newsImportantOnlyDraft,
          pollIntervalSec: newsIntervalDraft,
          maxPushPerCycle: newsMaxPushDraft,
          channels: newsChannelsDraft.length ? newsChannelsDraft : ['signal_stream'],
          quietHours: qStart && qEnd ? { start: qStart, end: qEnd } : null,
          ...(filterChanged ? { resetSeen: true } : {}),
        },
      });
      setWatchState(ws);
      onToast(
        override?.enabled !== undefined
          ? override.enabled
            ? t('已开启智能体新闻信息流推送', 'News stream push enabled')
            : t('已暂停智能体新闻信息流推送', 'News stream push paused')
          : t('新闻信息流推送配置已保存', 'News stream push settings saved')
      );
    } catch (err: any) {
      onToast(err?.message || t('保存失败', 'Save failed'));
    } finally {
      setSavingNewsCfg(false);
    }
  };

  const handlePollNewsNow = async (ignoreSeen = false) => {
    if (isReplaying) {
      onToast(t(`历史回溯态（${asOfDate || '回溯中'}）下已静默实时新闻拉取`, 'Live news pull muted in replay'));
      return;
    }
    setPollingNews(true);
    try {
      const r = await api.pollBotWatchNewsNow({ force: true, ignoreSeen });
      if (r.watchState) setWatchState(r.watchState);
      await loadState();
      if (r.pushed?.length) {
        onToast(t(`已拉取 ${r.fetchedCount} 条快讯，新推送 ${r.pushed.length} 条至预警流`, `Fetched ${r.fetchedCount}, pushed ${r.pushed.length} news alerts`));
      } else {
        onToast(t(`已刷新 ${r.fetchedCount} 条快讯（暂无新的未读命中条目）`, `Refreshed ${r.fetchedCount} headlines (no new matches)`));
      }
    } catch (err: any) {
      onToast(err?.message || t('拉取新闻流失败', 'Failed to pull news stream'));
    } finally {
      setPollingNews(false);
    }
  };

  const filteredAlertFeed = alertFeed.filter((alert) => {
    if (feedFilter === 'all') return true;
    if (feedFilter === 'news') return alert.source === 'news_stream';
    if (feedFilter === 'schedule') return alert.source === 'scheduled_report';
    return alert.source !== 'news_stream' && alert.source !== 'scheduled_report';
  });

  const resetWatchAlertForm = () => {
    setEditingAlertMeta(null);
    setNewAlertQuery('');
    setNewAlertLogic('AND');
    setNewAlertConditions([{ condition: 'price_above', threshold: '' }]);
    setNewAlertScheduleMode('market_hours');
    setNewAlertMaxPerDay('');
    setNewAlertExpiresAt('');
    setNewAlertQuietStart('');
    setNewAlertQuietEnd('');
    setNewAlertChannels(['signal_stream']);
    setNewAlertNote('');
    setShowAlertAdvanced(false);
  };

  const handleStartEditWatchAlert = (rawAlert: BotWatchAlertItem) => {
    const al = rawAlert as CompoundWatchAlertItem;
    const label = al.secuCode || al.code || al.name;
    setEditingAlertMeta({
      id: al.id,
      secid: al.secid,
      code: al.code,
      secuCode: al.secuCode,
      name: al.name,
      marketKind: al.marketKind,
      currency: al.currency,
      originalLabel: label,
    });
    setNewAlertQuery(label);
    setNewAlertLogic(al.logic === 'OR' ? 'OR' : 'AND');
    const condList =
      Array.isArray(al.conditions) && al.conditions.length > 0
        ? al.conditions.map((c) => ({
            condition: (c.condition as WatchAlertConditionId) || 'price_above',
            threshold: String(c.threshold ?? ''),
          }))
        : [{ condition: (al.condition as WatchAlertConditionId) || 'price_above', threshold: String(al.threshold ?? '') }];
    setNewAlertConditions(condList);
    setNewAlertScheduleMode(al.scheduleMode === 'all_day' ? 'all_day' : 'market_hours');
    setNewAlertMaxPerDay(al.maxTriggersPerDay != null ? String(al.maxTriggersPerDay) : '');
    setNewAlertExpiresAt(al.expiresAt || '');
    setNewAlertQuietStart(al.quietHours?.start || '');
    setNewAlertQuietEnd(al.quietHours?.end || '');
    const chs: WatchAlertChannelId[] =
      Array.isArray(al.channels) && al.channels.length > 0
        ? al.channels
        : al.notifyWebhook
        ? ['signal_stream', 'webhook']
        : ['signal_stream'];
    setNewAlertChannels(chs);
    setNewAlertNote(al.note || '');
    const hasAdv =
      al.scheduleMode === 'all_day' ||
      al.maxTriggersPerDay != null ||
      Boolean(al.expiresAt) ||
      Boolean(al.quietHours?.start || al.quietHours?.end) ||
      chs.some((c) => c !== 'signal_stream');
    setShowAlertAdvanced(hasAdv);
  };

  const handleToggleAlertChannel = (ch: WatchAlertChannelId) => {
    setNewAlertChannels((prev) => {
      if (prev.includes(ch)) {
        return prev.length > 1 ? prev.filter((x) => x !== ch) : prev;
      }
      return [...prev, ch];
    });
  };

  const handleAddWatchAlert = async () => {
    if (isReplaying) {
      onToast(t(`历史回溯态（${asOfDate || '回溯中'}）下已静默价格预警创建`, `Alerts muted in replay (${asOfDate || ''})`));
      return;
    }
    const trimmedQuery = newAlertQuery.trim();
    if (!trimmedQuery) {
      onToast(t('请填写标的名称或代码', 'Enter symbol'));
      return;
    }
    const parsedConditions: Array<{ condition: WatchAlertConditionId; threshold: number }> = [];
    for (const row of newAlertConditions) {
      if (!row.threshold.trim() || !Number.isFinite(Number(row.threshold))) {
        onToast(t('请为每条预警条件填写合法触发数值', 'Enter a valid numeric threshold for every condition'));
        return;
      }
      parsedConditions.push({
        condition: row.condition,
        threshold: Number(row.threshold),
      });
    }
    if (parsedConditions.length === 0) {
      onToast(t('至少配置 1 条预警条件', 'Add at least one condition'));
      return;
    }
    const quietStart = newAlertQuietStart.trim();
    const quietEnd = newAlertQuietEnd.trim();
    if ((quietStart && !quietEnd) || (!quietStart && quietEnd)) {
      onToast(t('静默时段需同时填写开始和结束 HH:mm（如 22:30 至 08:00）', 'Provide both quiet-hours start and end HH:mm'));
      return;
    }
    const channels: WatchAlertChannelId[] = newAlertChannels.length > 0 ? newAlertChannels : ['signal_stream'];
    try {
      const reuseSecid =
        editingAlertMeta &&
        (trimmedQuery === editingAlertMeta.originalLabel ||
          trimmedQuery === editingAlertMeta.secuCode ||
          trimmedQuery === editingAlertMeta.code ||
          trimmedQuery === editingAlertMeta.name);
      const payload: Record<string, any> = {
        ...(editingAlertMeta ? { id: editingAlertMeta.id } : {}),
        ...(reuseSecid
          ? {
              secid: editingAlertMeta.secid,
              code: editingAlertMeta.code,
              secuCode: editingAlertMeta.secuCode,
              name: editingAlertMeta.name,
              marketKind: editingAlertMeta.marketKind,
              currency: editingAlertMeta.currency,
            }
          : { query: trimmedQuery }),
        condition: parsedConditions[0].condition,
        threshold: parsedConditions[0].threshold,
        logic: newAlertLogic,
        conditions: parsedConditions,
        scheduleMode: newAlertScheduleMode,
        maxTriggersPerDay: newAlertMaxPerDay.trim() ? Number(newAlertMaxPerDay) : null,
        expiresAt: newAlertExpiresAt.trim() || null,
        quietHours: quietStart && quietEnd ? { start: quietStart, end: quietEnd } : null,
        channels,
        notifyWebhook: channels.some((c) => c !== 'signal_stream'),
        note: newAlertNote.trim(),
      };
      const ws = await api.mutateBotWatchAlert(payload);
      setWatchState(ws);
      const wasEdit = Boolean(editingAlertMeta);
      resetWatchAlertForm();
      onToast(
        wasEdit
          ? t('已更新复合盯盘预警规则！', 'Watch alert updated!')
          : t('已新增 Bot 盯盘预警！后台将按规则时段与渠道自动巡检推送', 'Bot watch alert added!')
      );
    } catch (err: any) {
      onToast(err.message);
    }
  };

  const handleAddSchedule = async (tpl?: { name: string; timeHHMM: string; prompt: string; taskType?: string }) => {
    const name = tpl ? tpl.name : newSchedName.trim();
    const timeHHMM = tpl ? tpl.timeHHMM : newSchedTime.trim();
    const prompt = tpl ? tpl.prompt : newSchedPrompt.trim();
    if (!name || !prompt) {
      onToast(t('请填写任务名称和定时指令', 'Enter task name and instruction'));
      return;
    }
    try {
      const ws = await api.mutateBotSchedule({
        name,
        timeHHMM,
        prompt,
        taskType: tpl?.taskType || 'custom_prompt',
        weekdaysOnly: true,
        enabled: true,
      });
      setWatchState(ws);
      if (!tpl) {
        setNewSchedName('');
        setNewSchedPrompt('');
      }
      onToast(t(`已添加定时任务「${name}」(${timeHHMM})`, `Scheduled task "${name}" (${timeHHMM}) added`));
    } catch (err: any) {
      onToast(err.message);
    }
  };

  // 首次所有权尚未核验、底部常驻对话抽屉展开、或已移出为桌面原生挂件/画中画悬浮窗时，自动隐身网页内悬浮宠，彻底杜绝双桌宠闪现或重叠
  if (!panelVisible) {
    return null;
  }

  // =========================================================================
  // 形态 1：右下角彩球助手
  // =========================================================================
  if (mode === 'slime') {
    return (
      <div
        ref={panelRef}
        onMouseEnter={() => setHoveringSlime(true)}
        onMouseLeave={() => setHoveringSlime(false)}
        style={{
          position: 'fixed',
          ...anchor,
          maxWidth: Math.max(0, viewport.width - 2 * EDGE),
          zIndex: 920,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-end',
          userSelect: 'none',
          cursor: 'grab',
        }}
      >
        {/* Bot 主动触发预警 / 定时播报悬浮气泡 */}
        {showProactiveBubble && latestUnread && viewport.width < 640 && (
          <button type="button" data-no-drag="1" className="btn btn-sm"
            style={{ marginBottom: 6 }}
            title={latestUnread.title}
            onClick={() => { setDrawerTab(alertFeed.length ? 'feed' : 'alerts'); setMode('chat'); }}>
            {t('查看预警', 'View alert')}
          </button>
        )}
        {showProactiveBubble && latestUnread && viewport.width >= 640 && (
          <div
            data-no-drag="1"
            style={{
              marginBottom: 6,
              width: 270,
              padding: '8px 10px',
              borderRadius: 12,
              background: 'var(--bg-card)',
              border: latestUnread.severity === 'high' ? '1.5px solid #dc2626' : '1.5px solid #0284c7',
              boxShadow: '0 10px 28px rgba(15,23,42,0.18)',
              fontSize: 11.5,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4, marginBottom: 3 }}>
              <strong style={{ color: latestUnread.severity === 'high' ? '#dc2626' : '#0284c7', fontSize: 11.5 }}>
                {latestUnread.kind === 'news_stream' ? '' : '🔔 '}
                {latestUnread.title}
              </strong>
              <button
                type="button"
                data-no-drag="1"
                className="btn btn-ghost btn-sm"
                style={{ padding: 2, height: 'auto' }}
                onClick={async () => {
                  setDismissedAlertId(latestUnread.id);
                  const ws = await api.markBotNotificationsRead([latestUnread.id]).catch(() => null);
                  if (ws) setWatchState(ws);
                }}
              >
                <X size={12} />
              </button>
            </div>
            <div style={{ color: 'var(--text-secondary)', lineHeight: 1.4, marginBottom: 6 }}>{latestUnread.body.slice(0, 120)}</div>
            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
              {latestUnread.secid && onOpenFullscreenStock && (
                <button
                  type="button"
                  data-no-drag="1"
                  className="btn btn-primary btn-sm"
                  style={{ fontSize: 10.5, padding: '2px 7px' }}
                  disabled={isReplaying}
                  onClick={() => {
                    if (!isReplaying) onOpenFullscreenStock(latestUnread.secid!);
                  }}
                >
                  <Maximize2 size={10} /> {t('全屏看盘', 'Fullscreen')}
                </button>
              )}
              {latestUnread.kind === 'news_stream' && (
                <button
                  type="button"
                  data-no-drag="1"
                  className="btn btn-primary btn-sm"
                  style={{ fontSize: 10.5, padding: '2px 7px' }}
                  disabled={sending || isReplaying}
                  onClick={async () => {
                    setDismissedAlertId(latestUnread.id);
                    const ws = await api.markBotNotificationsRead([latestUnread.id]).catch(() => null);
                    if (ws) setWatchState(ws);
                    setDrawerTab('chat');
                    setMode('chat');
                    void handleSend(`请结合当前三库与市场背景，快速解读这条新闻信息流催化并评估潜在影响：\n${latestUnread.title}\n${latestUnread.body}`);
                  }}
                >
                  <Sparkles size={10} /> {t('解读催化', 'Analyze')}
                </button>
              )}
              <button
                type="button"
                data-no-drag="1"
                className="btn btn-sm"
                style={{ fontSize: 10.5, padding: '2px 7px' }}
                onClick={async () => {
                  setDismissedAlertId(latestUnread.id);
                  const ws = await api.markBotNotificationsRead().catch(() => null);
                  if (ws) setWatchState(ws);
                  setDrawerTab(alertFeed.length ? 'feed' : 'alerts');
                  setMode('chat');
                }}
              >
                {t('查看全部预警', 'All Alerts')}
              </button>
            </div>
          </div>
        )}

        {hoveringSlime && (
          <div
            style={{
              marginBottom: 4,
              display: 'flex',
              gap: 4,
              background: 'var(--bg-card)',
              border: '1px solid var(--border)',
              borderRadius: 999,
              padding: '4px 8px',
              boxShadow: '0 8px 24px rgba(15, 23, 42, 0.14)',
              whiteSpace: 'nowrap',
            }}
          >
            <button
              type="button"
              data-no-drag="1"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
              onClick={() => setMode('ticker')}
              title={t('变身迷你实时行情看板', 'Morph into Mini Ticker')}
            >
              <Activity size={12} color="var(--crimson)" /> {t('变看板', 'Ticker')}
            </button>
            <button
              type="button"
              data-no-drag="1"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
              onClick={() => {
                setDrawerTab(unreadFeedCount ? 'feed' : 'alerts');
                setMode('chat');
              }}
              title={t('管理盯盘预警与定时任务', 'Manage Watch Alerts & Schedules')}
            >
              <Bell size={12} color="#d97706" /> {t('预警/定时', 'Alerts')}
            </button>
            <button
              type="button"
              data-no-drag="1"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
              onClick={() => {
                setDrawerTab('settings');
                setMode('chat');
              }}
              title={t('选择彩球配色与人设', 'Switch Mascot & Persona')}
            >
              <Palette size={12} color="#0284c7" /> {t('换配色', 'Orb color')}
            </button>
            {(botState?.hasDesktopPet || pipSupported) && (
              <button
                type="button"
                data-no-drag="1"
                className="btn btn-ghost btn-sm"
                style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
                disabled={!nativeCapabilityReady || desktopPetRecalling}
                onClick={handleLaunchDesktopPet}
                title={
                  nativeCapabilityReady
                    ? t('移出到桌面悬浮并自动隐藏网页挂件（最小化浏览器依然常驻置顶）', 'Pop out to desktop & hide in-page pet')
                    : t('正在探测本地桌面悬浮能力，请稍候片刻...', 'Probing desktop capability...')
                }
              >
                <MonitorUp size={12} color="var(--navy)" />{' '}
                {nativeCapabilityReady ? t('移出桌面悬浮', 'Pop Out') : t('探测中...', 'Probing...')}
              </button>
            )}
            {onHideToDock && (
              <button
                type="button"
                data-no-drag="1"
                className="btn btn-ghost btn-sm"
                style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
                onClick={onHideToDock}
                title={t('隐藏悬浮挂件并收纳至底部栏（彻底不遮挡内容）', 'Hide floating pet into bottom dock')}
              >
                <EyeOff size={12} color="var(--text-muted)" /> {t('贴边隐藏', 'Hide')}
              </button>
            )}
          </div>
        )}

        <div
          {...dragHandlers}
          tabIndex={0}
          role="button"
          aria-label={t('打开对话', 'Open chat')}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setDrawerTab('chat');
              setMode('chat');
            }
          }}
          onClick={() => {
            if (!wasDragged.current) {
              setDrawerTab('chat');
              setMode('chat');
            }
          }}
          onDoubleClick={() => { if (!wasDragged.current) setMode('ticker'); }}
          title={`单击和 ${cfg?.botName || '波波'} 对话 · 双击变身迷你行情看板 · 拖拽移动`}
          style={{ cursor: 'grab', position: 'relative', touchAction: 'none' }}
        >
          {Math.max(unreadCount, unreadFeedCount) > 0 && (
            <span
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                zIndex: 5,
                minWidth: 19,
                height: 19,
                borderRadius: 999,
                background: '#dc2626',
                color: '#fff',
                fontSize: 10.5,
                fontWeight: 800,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '0 4px',
                boxShadow: '0 2px 6px rgba(220,38,38,0.45)',
              }}
            >
              {Math.max(unreadCount, unreadFeedCount)}
            </span>
          )}
          <MascotSprite
            avatarId={cfg?.avatarId}
            size={compactEdge ? 52 : 80}
            mood={unreadCount > 0 ? 'alert' : liveMood}
            thinking={sending}
            showBadges={unreadCount === 0 && unreadFeedCount === 0}
          />
        </div>

        <div
          style={{
            marginTop: -4,
            padding: '2px 9px',
            borderRadius: 999,
            background: 'var(--bg-card)',
            border: '1px solid var(--border)',
            boxShadow: '0 3px 10px rgba(15,23,42,0.10)',
            fontSize: 10.5,
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <span>{cfg?.botName || '波波'}</span>
          <span style={{ color: '#0284c7' }}>
            {(cfg?.permissionLevel ?? 2) === 0
              ? '只读'
              : (cfg?.permissionLevel ?? 2) === 1
              ? '行情'
              : (cfg?.permissionLevel ?? 2) === 2
              ? '提案'
              : '自动'}
          </span>
        </div>
      </div>
    );
  }

  // =========================================================================
  // 形态 2：变身「迷你实时行情悬浮看板」
  // =========================================================================
  if (mode === 'ticker') {
    return (
      <div
        ref={panelRef}
        className="panel"
        style={{
          position: 'fixed',
          ...anchor,
          width: sizing.width,
          maxHeight: Math.max(0, viewport.height - 2 * EDGE),
          boxSizing: 'border-box',
          zIndex: 930,
          boxShadow: '0 16px 40px rgba(15, 23, 42, 0.22)',
          border: '1.5px solid #38bdf8',
          overflow: 'auto',
        }}
      >
        <div
          {...dragHandlers}
          style={{
            cursor: 'grab',
            touchAction: 'none',
            userSelect: 'none',
            padding: '8px 12px',
            background: 'linear-gradient(135deg, rgba(14,165,233,0.15), rgba(24,49,83,0.08))',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <MascotSprite
              avatarId={cfg?.avatarId}
              size={34}
              mood={ticker?.mood || 'happy'}
              showBadges={false}
            />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 12.5 }}>{cfg?.botName || '波波'} · 迷你行情看板</div>
              <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                {isReplaying
                  ? `历史回溯态（${asOfDate}）实时行情已静默`
                  : ticker?.sentiment
                  ? `情绪：${ticker.sentiment.node}${ticker.sentiment.score != null ? ` ${ticker.sentiment.score}分` : ''}（上限${ticker.sentiment.maxPositionPct}%）`
                  : '实时同步自选 A/美/港股'}
              </div>
              {!isReplaying && ticker?.sentiment && (() => {
                const s = ticker.sentiment;
                const hasCoolingData = typeof s.coolingTriggered === 'boolean' || Array.isArray(s.coolingTriggers);
                const triggers = Array.isArray(s.coolingTriggers) ? s.coolingTriggers.filter(Boolean) : [];
                const coolingTriggered = hasCoolingData && Boolean(s.coolingTriggered || triggers.length > 0);
                const isTrendHold = s.holdAction
                  ? s.holdAction === 'hold_trend'
                  : s.channel === 'attack_ok' || s.channel === 'hold_no_chase';
                const dualText =
                  s.holdLabel || s.entryLabel
                    ? [s.holdLabel, s.entryLabel].filter(Boolean).join(' ｜ ')
                    : s.channelLabel;
                if (!dualText && !hasCoolingData) return null;
                const coolingTooltip = !hasCoolingData
                  ? null
                  : coolingTriggered
                  ? `降温触发：${triggers.join('、') || '已触发客观降温信号'}`
                  : isTrendHold
                  ? '0 项降温触发 · 顺势持股中'
                  : '0 项极端降温项 · 按当前节点纪律';
                return (
                  <div
                    style={{
                      fontSize: 10,
                      color: 'var(--text-secondary)',
                      marginTop: 1,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      flexWrap: 'wrap',
                    }}
                    title={[s.holdLabel, s.entryLabel, !s.holdLabel && !s.entryLabel ? s.channelLabel : null, coolingTooltip]
                      .filter(Boolean)
                      .join('\n')}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 215 }}>
                      {dualText}
                    </span>
                    {hasCoolingData && (
                      <span
                        className="mono"
                        style={{
                          fontWeight: 700,
                          color: coolingTriggered
                            ? 'var(--crimson)'
                            : isTrendHold
                            ? 'var(--emerald)'
                            : 'var(--text-muted)',
                          flexShrink: 0,
                        }}
                      >
                        {coolingTriggered
                          ? `降温(${triggers.length || 1})`
                          : isTrendHold
                          ? '0降温·顺势'
                          : '0极端降温·按纪律'}
                      </span>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: 4 }}
              disabled={isReplaying}
              onClick={() => {
                if (!isReplaying) refreshTicker(true);
              }}
              title={isReplaying ? '历史回溯态下实时行情已静默' : '刷新实时行情'}
            >
              <RefreshCw size={13} className={!isReplaying && tickerLoading ? 'spin' : ''} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
              onClick={() => setMode('chat')}
            >
              对话
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: '2px 7px', fontSize: 11, height: 'auto' }}
              onClick={() => setMode('slime')}
              title="返回彩球助手"
            >
              变回团子
            </button>
          </div>
        </div>

        <div style={{ padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {isReplaying ? (
            <ReplayMuteNotice moduleName="SlimeBot 实时行情看板" />
          ) : (
            <>
          {ticker?.benchmarks && ticker.benchmarks.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 5 }}>
              {ticker.benchmarks.slice(0, 6).map((b) => {
                const up = (b.pct ?? 0) >= 0;
                return (
                  <div
                    key={b.code}
                    style={{
                      padding: '4px 6px',
                      borderRadius: 6,
                      background: 'var(--bg-subtle)',
                      fontSize: 11,
                    }}
                  >
                    <div style={{ color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {b.name}
                    </div>
                    <div className="mono" style={{ fontWeight: 700, color: up ? 'var(--crimson)' : 'var(--emerald)' }}>
                      {b.pct !== null ? `${up ? '+' : ''}${b.pct.toFixed(2)}%` : '-'}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 230, overflowY: 'auto' }}>
            {(ticker?.stocks || []).map((s) => {
              const up = (s.pct ?? 0) >= 0;
              return (
                <div
                  key={s.secid}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '4px 7px',
                    borderRadius: 6,
                    background: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', gap: 5, alignItems: 'center', minWidth: 0 }}>
                    <span className="badge badge-muted" style={{ fontSize: 9.5, padding: '0 4px' }}>
                      {s.marketKind === 'US' ? '美' : s.marketKind === 'HK' ? '港' : 'A'}
                    </span>
                    <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.name}</strong>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                      {s.code}
                    </span>
                  </div>
                  <div className="mono" style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                    <span>{s.price !== null ? s.price.toFixed(2) : '-'}</span>
                    <span
                      style={{
                        minWidth: 56,
                        textAlign: 'right',
                        fontWeight: 700,
                        color: up ? 'var(--crimson)' : 'var(--emerald)',
                      }}
                    >
                      {s.pct !== null ? `${up ? '+' : ''}${s.pct.toFixed(2)}%` : '-'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
            </>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // 形态 3：展开对话 + 形象选择画廊 / 权限滑块 / 人设工坊
  // =========================================================================
  return (
    <div
      className="panel"
      role="dialog"
      aria-label={t('投研伙伴', 'Research assistant')}
      style={{
        position: 'fixed',
        ...anchor,
        ...sizing,
        boxSizing: 'border-box',
        zIndex: 940,
        display: 'flex',
        flexDirection: 'column',
        boxShadow: '0 20px 54px rgba(15, 23, 42, 0.25)',
        border: '1.5px solid #38bdf8',
        overflow: 'hidden',
      }}
    >
      {/* Header */}
      <div
        {...dragHandlers}
        style={{
          cursor: 'grab',
          touchAction: 'none',
          userSelect: 'none',
          padding: '10px 12px',
          background: 'linear-gradient(135deg, rgba(14,165,233,0.15), rgba(24,49,83,0.08))',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <MascotSprite
            avatarId={cfg?.avatarId}
            size={44}
            mood={liveMood}
            thinking={sending}
            showBadges={false}
          />
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13.5 }}>{cfg?.botName || '波波'}</strong>
              <span className={`badge ${permBadgeColor}`} style={{ fontSize: 10, padding: '0 5px' }}>
                L{cfg?.permissionLevel ?? 2}
              </span>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-sm"
            style={{ padding: '3px 7px', fontSize: 11, height: 'auto' }}
            onClick={() => setMode('ticker')}
            title="变身迷你行情看板"
          >
            <Activity size={12} color="var(--crimson)" /> 变看板
          </button>
          {(botState?.hasDesktopPet || pipSupported) && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: 5 }}
              disabled={!externalFloatingActive && (!nativeCapabilityReady || desktopPetRecalling)}
              onClick={externalFloatingActive ? handleRecallDesktopPet : handleLaunchDesktopPet}
              title={
                externalFloatingActive
                  ? '桌宠当前正在桌面悬浮，点击一键收回网页内'
                  : nativeCapabilityReady
                  ? '一键移出到桌面悬浮并自动隐藏网页重复挂件'
                  : '正在探测本地桌面悬浮能力，请稍候片刻...'
              }
            >
              <MonitorUp size={14} color={externalFloatingActive ? 'var(--emerald)' : 'var(--navy)'} />
            </button>
          )}
          <button
            type="button"
            className={`btn btn-sm ${showSettings ? 'btn-primary' : 'btn-ghost'}`}
            style={{ padding: 5 }}
            onClick={() => setShowSettings((v) => !v)}
            title="设置彩球配色、人设与权限"
          >
            <Settings2 size={14} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={sending || isReplaying}
            style={{
              padding: 5,
              ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
            }}
            onClick={() => {
              if (!isReplaying) void handleClearHistory();
            }}
            title={
              isReplaying
                ? `历史回溯态（${asOfDate || '回溯中'}）下禁止清空共享对话记录，防止误删实时上下文`
                : '清空对话记录'
            }
          >
            <Trash2 size={13} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: 5 }}
            onClick={() => setMode('slime')}
            title="收起为悬浮伙伴"
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <nav aria-label={t('伙伴功能', 'Assistant sections')} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: '6px 10px', borderBottom: '1px solid var(--border)', background: 'var(--bg-subtle)' }}>
        {([
          { id: 'chat', label: t('对话', 'Chat'), pending: 0 },
          { id: 'capabilities', label: t('能力', 'Tools'), pending: 0 },
          { id: 'feed', label: t('预警流', 'Alert feed'), pending: unreadFeedCount },
          {
            id: 'memory',
            label: `${t('记忆', 'Memory')}${
              isReplaying
                ? ''
                : (botState?.memoryBadge?.pendingCount || 0) > 0
                ? ` !${botState?.memoryBadge?.pendingCount}`
                : (botState?.memoryBadge?.activeCount || 0) > 0
                ? ` (${botState?.memoryBadge?.activeCount})`
                : ''
            }`,
            pending: isReplaying ? 0 : (botState?.memoryBadge?.pendingCount || 0),
          },
          { id: 'alerts', label: t('预警设置', 'Alerts'), pending: 0 },
          { id: 'schedules', label: `${t('定时', 'Jobs')} (${isReplaying ? 0 : watchState?.schedulesStore.tasks.length || 0})`, pending: 0 },
          { id: 'settings', label: t('设置', 'Settings'), pending: 0 },
        ] as const).map((tb) => (
          <button
            key={tb.id}
            type="button"
            aria-pressed={drawerTab === tb.id}
            className={`btn btn-sm ${drawerTab === tb.id ? 'btn-primary' : 'btn-ghost'}`}
            style={{
              fontSize: 11,
              padding: '4px 6px',
              flex: '1 0 auto',
              justifyContent: 'center',
              ...(tb.pending > 0 && drawerTab !== tb.id
                ? { border: '1px solid #f59e0b', color: '#b45309', background: 'rgba(245,158,11,0.12)' }
                : {}),
            }}
            onClick={() => setDrawerTab(tb.id)}
          >
            {tb.label}
            {tb.id === 'feed' && tb.pending > 0 && <span className="badge badge-crimson" aria-label={`${tb.pending} 条未读`}>{tb.pending}</span>}
          </button>
        ))}
      </nav>

      {drawerTab === 'capabilities' ? (
        <section aria-label={t('智能体能力清单', 'Assistant capabilities')} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
            已配备 <strong>6 大投研模块（22 项工作台实时工具）</strong>，当前权限 <strong>L{cfg?.permissionLevel ?? 2}</strong>。点「一键试问」立即实测：
          </div>
          {(botState?.capabilities || []).map((cap) => {
            const unlocked = (cfg?.permissionLevel ?? 2) >= cap.minLevel;
            return (
              <div key={cap.id} className="card" style={{ padding: 9, display: 'flex', flexDirection: 'column', gap: 5, opacity: unlocked ? 1 : 0.7 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <strong style={{ fontSize: 12 }}>{cap.title}</strong>
                  <span className={`badge ${unlocked ? 'badge-emerald' : 'badge-muted'}`} style={{ fontSize: 10 }}>
                    {unlocked ? `L${cap.minLevel}+ 可用` : `需 L${cap.minLevel}+`}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.45 }}>{cap.desc}</div>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {cap.tools.map((tl) => (
                    <span key={tl} className="badge badge-muted" style={{ fontSize: 9.5, padding: '1px 5px' }}>
                      {TOOL_LABELS[tl] || tl}
                    </span>
                  ))}
                </div>
                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ fontSize: 10.5, padding: '2px 8px', height: 22 }}
                    disabled={sending}
                    onClick={() => {
                      setDrawerTab('chat');
                      handleSend(cap.examplePrompt);
                    }}
                  >
                    <Sparkles size={10} /> 一键试问
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      ) : drawerTab === 'feed' ? (
        <section aria-label={t('预警流', 'Alert feed')} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 12 }}>
          {isReplaying ? (
            <ReplayMuteNotice moduleName="SlimeBot 实时预警流" />
          ) : (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 8 }}>
                {([
                  { id: 'all', label: t('全部', 'All') },
                  { id: 'signal', label: t('信号预警', 'Signals') },
                  { id: 'news', label: t('新闻信息流', 'News Wire') },
                  { id: 'schedule', label: t('定时播报', 'Jobs') },
                ] as const).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`btn btn-sm ${feedFilter === f.id ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ fontSize: 10.5, padding: '2px 7px', height: 22 }}
                    onClick={() => setFeedFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={pollingNews}
                  style={{ fontSize: 11 }}
                  onClick={() => handlePollNewsNow(false)}
                >
                  <Newspaper size={11} className={pollingNews ? 'spin' : ''} /> {t('拉取新闻流', 'Pull News')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ fontSize: 11 }}
                  onClick={() => {
                    setAlertsSubTab('news');
                    setDrawerTab('alerts');
                  }}
                >
                  <Settings2 size={11} /> {t('新闻推送配置', 'News Rules')}
                </button>
                <button type="button" className="btn btn-sm" style={{ fontSize: 11 }} disabled={updatingFeed || !unreadFeedCount} onClick={() => handleFeedAction('read')}>
                  {t('全部已读', 'Mark all read')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" style={{ fontSize: 11 }} disabled={updatingFeed || !alertFeed.length} onClick={() => handleFeedAction('clear')}>
                  {t('清空', 'Clear')}
                </button>
              </div>
              {!filteredAlertFeed.length && (
                <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                  {feedFilter === 'news'
                    ? t('暂无新闻信息流推送，点击上方「拉取新闻流」或前往「新闻推送配置」定制关注源与关键词。', 'No news stream pushes yet. Click Pull News or configure rules.')
                    : t('暂无预警记录', 'No alerts yet')}
                </p>
              )}
              {[...filteredAlertFeed].reverse().map((alert) => {
                const isNews = alert.source === 'news_stream';
                const isSchedule = alert.source === 'scheduled_report';
                const safeUrl = safeExternalHttpUrl(alert.url);
                return (
                  <article key={alert.id} className="card" style={{ padding: 9, marginBottom: 8, fontSize: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 5, color: 'var(--text-muted)', marginBottom: 4, fontSize: 10.5 }}>
                      {!alert.read && <span className="badge badge-crimson">{t('未读', 'Unread')}</span>}
                      <span className={`badge ${isNews ? 'badge-navy' : isSchedule ? 'badge-muted' : 'badge-amber'}`} style={{ fontSize: 10, padding: '0 5px' }}>
                        {isNews ? t('新闻信息流', 'News') : isSchedule ? t('定时播报', 'Job') : t('信号预警', 'Signal')}
                      </span>
                      {alert.sourceName && <span style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>{alert.sourceName}</span>}
                      <time dateTime={alert.createdAt}>{new Date(alert.createdAt).toLocaleString()}</time>
                    </div>
                    {Array.isArray(alert.matchedKeywords) && alert.matchedKeywords.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
                        {alert.matchedKeywords.map((kw) => (
                          <span key={kw} className="badge badge-emerald" style={{ fontSize: 9.5, padding: '0 5px' }}>
                            #{kw}
                          </span>
                        ))}
                      </div>
                    )}
                    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.48 }}>{alert.content}</div>
                    {isNews && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ fontSize: 10.5, padding: '2px 7px', height: 22 }}
                          disabled={sending}
                          onClick={() => {
                            setDrawerTab('chat');
                            void handleSend(`请结合我的三库方法论与产业认知，快速解读这条新闻信息流并评估潜在催化与风险：\n${alert.title || alert.content}`);
                          }}
                        >
                          <Sparkles size={10} /> {t('让助手解读', 'Analyze')}
                        </button>
                        {safeUrl && (
                          <a
                            href={safeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-ghost btn-sm"
                            style={{ fontSize: 10.5, padding: '2px 7px', height: 22, textDecoration: 'none' }}
                          >
                            <ExternalLink size={10} /> {t('原文', 'Source')}
                          </a>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </>
          )}
        </section>
      ) : drawerTab === 'memory' ? (
        isReplaying ? (
          <section aria-label={t('记忆库', 'Memory')} style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 12 }}>
            <ReplayMuteNotice moduleName="AI 记忆库" />
          </section>
        ) : (
          <AgentMemoryPanel onToast={onToast} onMemoryMutated={loadState} />
        )
      ) : drawerTab === 'alerts' ? (
        <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {isReplaying ? (
            <ReplayMuteNotice moduleName="SlimeBot 信号预警与新闻信息流" />
          ) : (
            <>
          {/* Sub-tabs: 信号预警 vs 新闻信息流推送 */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${alertsSubTab === 'signal' ? 'btn-primary' : ''}`}
              style={{ justifyContent: 'center', fontSize: 11.5 }}
              onClick={() => setAlertsSubTab('signal')}
            >
              <Bell size={12} /> {t(`信号预警 (${watchState?.alertsStore.alerts.length || 0})`, `Signal Alerts (${watchState?.alertsStore.alerts.length || 0})`)}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${alertsSubTab === 'news' ? 'btn-primary' : ''}`}
              style={{ justifyContent: 'center', fontSize: 11.5 }}
              onClick={() => setAlertsSubTab('news')}
            >
              <Newspaper size={12} /> {t('新闻信息流推送', 'News Stream')}{' '}
              <span
                className={`badge ${newsStreamCfg?.enabled !== false ? 'badge-emerald' : 'badge-muted'}`}
                style={{ fontSize: 9.5, padding: '0 4px' }}
              >
                {newsStreamCfg?.enabled !== false ? t('开', 'ON') : t('关', 'OFF')}
              </span>
            </button>
          </div>

          {alertsSubTab === 'news' ? (
            <>
              <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 7 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <Newspaper size={13} color="#0284c7" /> {t('7×24 财经新闻信息流自动推送', '24/7 News Wire Auto-Push')}
                  </strong>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={pollingNews}
                    style={{ fontSize: 11, padding: '2px 8px' }}
                    onClick={() => handlePollNewsNow(false)}
                  >
                    <RefreshCw size={11} className={pollingNews ? 'spin' : ''} /> {t('立即拉取推送', 'Pull Now')}
                  </button>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={newsStreamCfg?.enabled !== false}
                    disabled={savingNewsCfg}
                    onChange={(e) => void handleSaveNewsStreamSettings({ enabled: e.target.checked })}
                  />
                  <span>{t('启用后台定时抓取快讯/公告/RSS，自动推入 Agent 预警流与可选外部渠道', 'Auto-poll wire/filings/RSS into Agent Alert Feed & external channels')}</span>
                </label>
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <span>{t('上次轮询', 'Last poll')}: {newsStreamCfg?.lastPolledAt ? new Date(newsStreamCfg.lastPolledAt).toLocaleTimeString() : t('尚未轮询', 'Never')}</span>
                  <span>{t('上次推送', 'Last push')}: {newsStreamCfg?.lastPushedAt ? new Date(newsStreamCfg.lastPushedAt).toLocaleTimeString() : t('暂无', 'None')}</span>
                </div>
                {newsStreamCfg?.lastError && (
                  <div style={{ fontSize: 10.5, color: 'var(--crimson)' }}>{t('最近抓取提示', 'Last error')}: {newsStreamCfg.lastError}</div>
                )}
              </div>

              <div className="card" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontWeight: 700, fontSize: 12 }}>{t('信息源与过滤规则', 'Sources & Filters')}</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {newsSourceCatalog.map((src) => {
                    const available = src.available !== false;
                    const active = newsSourcesDraft.includes(src.id);
                    return (
                      <button
                        key={src.id}
                        type="button"
                        disabled={!available}
                        className={`btn btn-sm ${active && available ? 'btn-primary' : 'btn-ghost'}`}
                        style={{ fontSize: 10.5, padding: '2px 7px', opacity: available ? 1 : 0.45 }}
                        title={available ? src.descZh : t('当前版本仅开放合规 RSS 订阅源', 'Only compliant RSS enabled in this edition')}
                        onClick={() => handleToggleNewsSource(src.id)}
                      >
                        {t(src.labelZh, src.labelEn)}
                      </button>
                    );
                  })}
                </div>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                  <span style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                    {t('关注关键词（逗号或空格分隔；留空则按重要快讯推送）', 'Keywords (comma/space separated; empty = top headlines)')}
                  </span>
                  <input
                    className="input"
                    style={{ fontSize: 11.5 }}
                    value={newsKeywordsDraft}
                    onChange={(e) => setNewsKeywordsDraft(e.target.value)}
                    placeholder={t('例如：算力, 光模块, 美联储, 降息, 业绩预告, 回购', 'e.g. AI, Fed, earnings, semiconductor')}
                  />
                </label>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11.5 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={newsImportantOnlyDraft}
                      onChange={(e) => setNewsImportantOnlyDraft(e.target.checked)}
                    />
                    <span>{t('无关键词时仅推送重要标红/重磅快讯（防刷屏）', 'Push important/highlighted items only when no keywords set')}</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={newsMatchWatchlistDraft}
                      onChange={(e) => setNewsMatchWatchlistDraft(e.target.checked)}
                    />
                    <span>{t('自动匹配当前工作空间自选股名称/代码', 'Auto-match current watchlist stock names & codes')}</span>
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px', gap: 6 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('轮询间隔', 'Poll Interval')}</span>
                    <select
                      className="input"
                      style={{ fontSize: 11 }}
                      value={newsIntervalDraft}
                      onChange={(e) => setNewsIntervalDraft(Number(e.target.value))}
                    >
                      <option value={60}>{t('每 1 分钟', 'Every 1 min')}</option>
                      <option value={180}>{t('每 3 分钟（推荐）', 'Every 3 min')}</option>
                      <option value={300}>{t('每 5 分钟', 'Every 5 min')}</option>
                      <option value={600}>{t('每 10 分钟', 'Every 10 min')}</option>
                      <option value={900}>{t('每 15 分钟', 'Every 15 min')}</option>
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('单次上限', 'Max/Cycle')}</span>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      max={8}
                      style={{ fontSize: 11 }}
                      value={newsMaxPushDraft}
                      onChange={(e) => setNewsMaxPushDraft(Math.max(1, Math.min(8, Number(e.target.value) || 3)))}
                    />
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 6 }}>
                  <div>
                    <div style={{ color: 'var(--text-muted)', fontSize: 10, marginBottom: 4 }}>
                      {t('推送渠道（默认推入 Agent 预警流，可选联动飞书/Bark/Webhook）', 'Push Channels')}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {WATCH_ALERT_CHANNEL_OPTIONS.map((opt) => {
                        const active = newsChannelsDraft.includes(opt.id);
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            className={`btn btn-sm ${active ? 'btn-primary' : 'btn-ghost'}`}
                            style={{ fontSize: 10.5, padding: '2px 7px' }}
                            onClick={() => handleToggleNewsChannel(opt.id)}
                          >
                            {opt.id === 'signal_stream' ? t('Agent 预警流', 'Agent Feed') : t(opt.labelZh, opt.labelEn)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('外部渠道静默时段（选填，支持跨午夜，如 23:00–07:30）', 'External Quiet Hours (optional)')}</span>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 4, alignItems: 'center' }}>
                      <input
                        className="input mono"
                        style={{ fontSize: 10.5, padding: '3px 6px' }}
                        value={newsQuietStartDraft}
                        onChange={(e) => setNewsQuietStartDraft(e.target.value)}
                        placeholder="23:00"
                      />
                      <span style={{ color: 'var(--text-muted)' }}>–</span>
                      <input
                        className="input mono"
                        style={{ fontSize: 10.5, padding: '3px 6px' }}
                        value={newsQuietEndDraft}
                        onChange={(e) => setNewsQuietEndDraft(e.target.value)}
                        placeholder="07:30"
                      />
                    </div>
                  </label>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingNewsCfg}
                    onClick={() => void handleSaveNewsStreamSettings()}
                  >
                    {savingNewsCfg ? <Loader2 size={11} className="spin" /> : <CheckCircle2 size={11} />} {t('保存推送配置', 'Save News Config')}
                  </button>
                </div>
              </div>

              {/* Latest fetched news preview */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                  <strong style={{ fontSize: 12 }}>
                    {t('最新抓取快讯流', 'Latest Fetched Headlines')} ({newsStreamCfg?.recentItems?.length || 0})
                  </strong>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 10.5 }}
                    onClick={() => {
                      setFeedFilter('news');
                      setDrawerTab('feed');
                    }}
                  >
                    {t('去预警流查看 →', 'Open Feed →')}
                  </button>
                </div>
                {(newsStreamCfg?.recentItems || []).length === 0 ? (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: 8 }}>
                    {t('点击上方「立即拉取推送」即可立刻抓取最新 7×24 财经快讯、公告与 RSS 订阅。', 'Click Pull Now to fetch latest headlines.')}
                  </div>
                ) : (
                  (newsStreamCfg?.recentItems || []).slice(0, 10).map((it) => {
                    const safeUrl = safeExternalHttpUrl(it.url);
                    return (
                      <div key={it.id} style={{ padding: '7px 9px', borderRadius: 7, border: '1px solid var(--border)', marginBottom: 5, fontSize: 11.5 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', marginBottom: 3, fontSize: 10 }}>
                          <span className="badge badge-navy" style={{ fontSize: 9.5, padding: '0 4px' }}>{it.sourceName || '快讯'}</span>
                          {it.important && <span className="badge badge-crimson" style={{ fontSize: 9.5, padding: '0 4px' }}>{t('重磅', 'Hot')}</span>}
                          {it.pushed && <span className="badge badge-emerald" style={{ fontSize: 9.5, padding: '0 4px' }}>{t('已推送', 'Pushed')}</span>}
                          {it.publishedAt && <span style={{ color: 'var(--text-muted)' }}>{it.publishedAt}</span>}
                        </div>
                        <div style={{ fontWeight: 600, lineHeight: 1.4 }}>{it.title}</div>
                        {it.summary && it.summary !== it.title && (
                          <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.4 }}>{it.summary.slice(0, 130)}</div>
                        )}
                        <div style={{ display: 'flex', gap: 6, marginTop: 5, flexWrap: 'wrap', alignItems: 'center' }}>
                          {(it.matchedKeywords || []).map((kw) => (
                            <span key={kw} className="badge badge-emerald" style={{ fontSize: 9.5, padding: '0 4px' }}>#{kw}</span>
                          ))}
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ fontSize: 10, padding: '1px 6px', height: 20 }}
                            disabled={sending}
                            onClick={() => {
                              setDrawerTab('chat');
                              void handleSend(`请结合我的三库与盘面背景，快速解读这条新闻并评估催化影响：\n[${it.sourceName}] ${it.title}\n${it.summary || ''}`);
                            }}
                          >
                            <Sparkles size={9} /> {t('助手解读', 'Analyze')}
                          </button>
                          {safeUrl && (
                            <a
                              href={safeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="btn btn-ghost btn-sm"
                              style={{ fontSize: 10, padding: '1px 6px', height: 20, textDecoration: 'none' }}
                            >
                              <ExternalLink size={9} /> {t('原文', 'Link')}
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          ) : (
            <>
          {/* Global Toggle: 转发工作台技术预警 */}
          <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 12 }}><Bell size={13} color="#d97706" /> {t('Bot 后台自动盯盘与推送', 'Bot Auto-Watch Push')}</strong>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={evaluatingAlerts}
                style={{ fontSize: 11, padding: '2px 8px' }}
                onClick={async () => {
                  setEvaluatingAlerts(true);
                  try {
                    const r = await api.evaluateBotWatchAlertsNow(false);
                    setWatchState(r.watchState);
                    loadState();
                    onToast(t(`巡检完毕：新触发 ${r.triggered.length} 条预警`, `Checked: ${r.triggered.length} triggered`));
                  } finally {
                    setEvaluatingAlerts(false);
                  }
                }}
              >
                <RefreshCw size={11} className={evaluatingAlerts ? 'spin' : ''} /> {t('立即巡检', 'Check Now')}
              </button>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={watchState?.alertsStore.forwardTechnicalRules !== false}
                onChange={async (e) => {
                  const ws = await api.saveBotWatchSettings({ forwardTechnicalRules: e.target.checked });
                  setWatchState(ws);
                }}
              />
              <span>{t('自动转发工作台高危「技术预警规则」触发结果到 Bot 弹窗', 'Auto-forward Workbench High-Severity Technical Alerts to Bot')}</span>
            </label>
          </div>

          {/* Create / Edit Compound Watch Alert */}
          <div className="card" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 7 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
              <div style={{ fontWeight: 700, fontSize: 12 }}>
                <BellPlus size={13} color="#0284c7" />{' '}
                {editingAlertMeta
                  ? t(`编辑预警：${editingAlertMeta.name}`, `Edit Alert: ${editingAlertMeta.name}`)
                  : CRYPTO_ENABLED
                  ? t('新建复合盯盘预警（AND/OR + 渠道）', 'Add Compound Alert (AND/OR + Channels)')
                  : t('新建复合盯盘预警（AND/OR + 渠道）', 'Add Compound Alert (AND/OR + Channels)')}
              </div>
              {editingAlertMeta && (
                <button type="button" className="btn btn-ghost btn-sm" style={{ fontSize: 10.5, padding: '1px 6px' }} onClick={resetWatchAlertForm}>
                  {t('取消编辑', 'Cancel')}
                </button>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 6, alignItems: 'center' }}>
              <input
                className="input"
                style={{ fontSize: 11.5 }}
                value={newAlertQuery}
                onChange={(e) => setNewAlertQuery(e.target.value)}
                placeholder={
                  CRYPTO_ENABLED
                    ? t('标的如 中际旭创 / 2330.TW / BTC', 'Symbol e.g. NVDA / BTC / 300308')
                    : t('标的如 贵州茅台 / 300308 / NVDA', 'Symbol e.g. NVDA / 2330.TW / 300308')
                }
              />
              <select
                className="input"
                style={{ fontSize: 11, width: 102 }}
                value={newAlertLogic}
                onChange={(e) => setNewAlertLogic(e.target.value === 'OR' ? 'OR' : 'AND')}
                title={t('多条件组合逻辑', 'Compound condition logic')}
              >
                <option value="AND">{t('AND 全部满足', 'AND (All)')}</option>
                <option value="OR">{t('OR 任一满足', 'OR (Any)')}</option>
              </select>
            </div>

            {/* Compound Condition Rows */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {newAlertConditions.map((row, idx) => (
                <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 94px auto', gap: 5, alignItems: 'center' }}>
                  <select
                    className="input"
                    style={{ fontSize: 11 }}
                    value={row.condition}
                    onChange={(e) => {
                      const val = e.target.value as WatchAlertConditionId;
                      setNewAlertConditions((prev) => prev.map((it, i) => (i === idx ? { ...it, condition: val } : it)));
                    }}
                  >
                    <option value="price_above">{t('价格突破 ≥', 'Price >=')}</option>
                    <option value="price_below">{t('价格跌破 ≤', 'Price <=')}</option>
                    <option value="pct_above">{t('涨幅达 ≥%', 'Pct >= %')}</option>
                    <option value="pct_below">{t('跌幅达 ≤%', 'Pct <= %')}</option>
                    <option value="vol_ratio_above">{t('量比 ≥x', 'VolRatio >=')}</option>
                    <option value="ma_above">{t('站上均线 MA(日)', 'Price >= MA(N)')}</option>
                    <option value="ma_below">{t('跌破均线 MA(日)', 'Price <= MA(N)')}</option>
                  </select>
                  <input
                    className="input mono"
                    type="number"
                    step="any"
                    style={{ fontSize: 11 }}
                    value={row.threshold}
                    onChange={(e) => {
                      const val = e.target.value;
                      setNewAlertConditions((prev) => prev.map((it, i) => (i === idx ? { ...it, threshold: val } : it)));
                    }}
                    placeholder={row.condition === 'ma_above' || row.condition === 'ma_below' ? t('均线如 20', 'e.g. 20') : t('阈值', 'Value')}
                  />
                  {newAlertConditions.length > 1 ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: 3 }}
                      title={t('删除此条件', 'Remove condition')}
                      onClick={() => setNewAlertConditions((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <X size={12} />
                    </button>
                  ) : (
                    <span style={{ width: 22 }} />
                  )}
                </div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 10.5, padding: '2px 6px' }}
                  disabled={newAlertConditions.length >= 6}
                  onClick={() =>
                    setNewAlertConditions((prev) => [...prev, { condition: 'vol_ratio_above', threshold: '' }])
                  }
                >
                  <Plus size={11} /> {t('添加组合条件', 'Add Condition')}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 10.5, padding: '2px 6px', color: 'var(--text-secondary)' }}
                  onClick={() => setShowAlertAdvanced((v) => !v)}
                >
                  <Settings2 size={11} />{' '}
                  {showAlertAdvanced ? t('收起时段/静默/渠道', 'Hide Advanced') : t('时段 / 限次 / 过期 / 静默 / 渠道', 'Schedule / Cap / Quiet / Channels')}
                </button>
              </div>
            </div>

            {/* Advanced Strategy Options */}
            {showAlertAdvanced && (
              <div
                style={{
                  padding: 8,
                  borderRadius: 6,
                  background: 'var(--bg-subtle)',
                  border: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  fontSize: 11,
                }}
              >
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px', gap: 6 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('巡检时段', 'Schedule Mode')}</span>
                    <select
                      className="input"
                      style={{ fontSize: 11 }}
                      value={newAlertScheduleMode}
                      onChange={(e) => setNewAlertScheduleMode(e.target.value === 'all_day' ? 'all_day' : 'market_hours')}
                    >
                      <option value="market_hours">{t('仅法定交易时段', 'Market Hours Only')}</option>
                      <option value="all_day">{t('全天候（含盘前/盘后）', 'All Day')}</option>
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('每日限次', 'Max/Day')}</span>
                    <input
                      className="input mono"
                      type="number"
                      min={1}
                      max={999}
                      style={{ fontSize: 11 }}
                      value={newAlertMaxPerDay}
                      onChange={(e) => setNewAlertMaxPerDay(e.target.value)}
                      placeholder={t('不限', 'Any')}
                    />
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('到期时间（HH:mm 或 ISO）', 'Expires At (HH:mm or ISO)')}</span>
                    <input
                      className="input mono"
                      style={{ fontSize: 11 }}
                      value={newAlertExpiresAt}
                      onChange={(e) => setNewAlertExpiresAt(e.target.value)}
                      placeholder={t('如 14:50 或 2026-12-31 15:00', 'e.g. 14:50 or ISO')}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 10 }}>{t('静默时段（抑制外发，支持跨午夜）', 'Quiet Hours (suppresses push)')}</span>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 3, alignItems: 'center' }}>
                      <input
                        className="input mono"
                        style={{ fontSize: 10.5, padding: '3px 5px' }}
                        value={newAlertQuietStart}
                        onChange={(e) => setNewAlertQuietStart(e.target.value)}
                        placeholder="22:30"
                      />
                      <span style={{ color: 'var(--text-muted)' }}>–</span>
                      <input
                        className="input mono"
                        style={{ fontSize: 10.5, padding: '3px 5px' }}
                        value={newAlertQuietEnd}
                        onChange={(e) => setNewAlertQuietEnd(e.target.value)}
                        placeholder="08:00"
                      />
                    </div>
                  </label>
                </div>

                <div>
                  <div style={{ color: 'var(--text-muted)', fontSize: 10, marginBottom: 4 }}>
                    {t('推送渠道路由（普通观察留信号流，高危止损可勾选 Bark/飞书）', 'Notification Channels')}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {WATCH_ALERT_CHANNEL_OPTIONS.map((opt) => {
                      const active = newAlertChannels.includes(opt.id);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          className={`btn btn-sm ${active ? 'btn-primary' : 'btn-ghost'}`}
                          style={{ fontSize: 10.5, padding: '2px 7px' }}
                          onClick={() => handleToggleAlertChannel(opt.id)}
                        >
                          {t(opt.labelZh, opt.labelEn)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 6 }}>
              <input
                className="input"
                style={{ fontSize: 11.5 }}
                value={newAlertNote}
                onChange={(e) => setNewAlertNote(e.target.value)}
                placeholder={t('备注（如跌破MA20且放量止损）', 'Note')}
              />
              <button type="button" className="btn btn-primary btn-sm" onClick={handleAddWatchAlert}>
                <Plus size={12} /> {editingAlertMeta ? t('保存修改', 'Save') : t('添加', 'Add')}
              </button>
            </div>
          </div>

          {/* Active Watch Alerts List */}
          <div>
            <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 5 }}>
              {t('已设定的盯盘预警', 'Active Watch Alerts')} ({watchState?.alertsStore.alerts.length || 0})
            </div>
            {(watchState?.alertsStore.alerts || []).length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: 8 }}>
                {CRYPTO_ENABLED
                  ? t('暂无自定义预警。你也可以直接在聊天里说：“帮我盯着 BTC 跌破 58000 提醒我”！', 'No alerts yet. You can also ask Bot directly in chat!')
                  : t('暂无自定义预警。你也可以直接在聊天里说：“帮我盯着中际旭创跌破 140 提醒我”！', 'No alerts yet. You can also ask Bot directly in chat!')}
              </div>
            ) : (
              (watchState?.alertsStore.alerts || []).map((rawAl) => {
                const al = rawAl as CompoundWatchAlertItem;
                const conds =
                  Array.isArray(al.conditions) && al.conditions.length > 0
                    ? al.conditions
                    : [{ condition: al.condition, threshold: al.threshold }];
                const logic = al.logic === 'OR' ? 'OR' : 'AND';
                const chs: WatchAlertChannelId[] =
                  Array.isArray(al.channels) && al.channels.length > 0
                    ? al.channels
                    : al.notifyWebhook
                    ? ['signal_stream', 'webhook']
                    : ['signal_stream'];
                const isEn = t('zh', 'en') === 'en';
                const condText = conds
                  .map((c) => formatWatchConditionBrief(c.condition, c.threshold, isEn))
                  .join(logic === 'OR' ? (isEn ? ' OR ' : ' 或 ') : (isEn ? ' AND ' : ' 且 '));
                return (
                  <div key={al.id} style={{ padding: '7px 9px', borderRadius: 7, border: '1px solid var(--border)', marginBottom: 5, fontSize: 11.5, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 700, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }} onClick={() => onOpenFullscreenStock?.(al.secid)}>
                        <span>{al.name}</span>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{al.secuCode}</span>
                        {conds.length > 1 && (
                          <span className="badge badge-navy" style={{ fontSize: 9.5, padding: '0 4px' }}>{logic}</span>
                        )}
                        {al.scheduleMode === 'all_day' && (
                          <span className="badge badge-muted" style={{ fontSize: 9.5, padding: '0 4px' }}>{t('全天候', 'All-day')}</span>
                        )}
                      </div>
                      <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                        <span className="mono">{condText}</span>
                        {al.lastValue != null ? ` (${t('现', 'Now')} ${al.lastValue})` : ''}
                        {al.note ? ` · ${al.note}` : ''}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4, fontSize: 9.5, color: 'var(--text-muted)' }}>
                        {chs.map((ch) => {
                          const meta = WATCH_ALERT_CHANNEL_OPTIONS.find((x) => x.id === ch);
                          return (
                            <span key={ch} className="badge badge-muted" style={{ fontSize: 9.5, padding: '0 4px' }}>
                              {meta ? t(meta.labelZh, meta.labelEn) : ch}
                            </span>
                          );
                        })}
                        {al.maxTriggersPerDay != null && (
                          <span>
                            {t(`日限${al.maxTriggersPerDay}次`, `Cap ${al.maxTriggersPerDay}/d`)}
                            {al.dailyTriggerCount ? ` (${al.dailyTriggerCount})` : ''}
                          </span>
                        )}
                        {al.expiresAt && <span>{t(`过期 ${al.expiresAt}`, `Exp ${al.expiresAt}`)}</span>}
                        {al.quietHours?.start && al.quietHours?.end && (
                          <span>{t(`静默 ${al.quietHours.start}–${al.quietHours.end}`, `Quiet ${al.quietHours.start}-${al.quietHours.end}`)}</span>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 3, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: 3 }}
                        title={t('编辑复合规则', 'Edit alert')}
                        onClick={() => handleStartEditWatchAlert(al)}
                      >
                        <Edit3 size={12} />
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${al.enabled ? 'btn-primary' : ''}`}
                        style={{ fontSize: 10, padding: '2px 6px' }}
                        onClick={async () => setWatchState(await api.mutateBotWatchAlert({ action: 'toggle', id: al.id }))}
                      >
                        {al.enabled ? t('盯盘中', 'On') : t('已暂停', 'Off')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: 3 }}
                        onClick={async () => setWatchState(await api.mutateBotWatchAlert({ action: 'delete', id: al.id }))}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Push Notification History */}
          {(watchState?.notifications?.recent || []).length > 0 && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                <strong style={{ fontSize: 12 }}>{t('近期触发推送记录', 'Recent Push Alerts')}</strong>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 10.5 }}
                    onClick={async () => setWatchState(await api.markBotNotificationsRead())}
                  >
                    {t('全部标已读', 'Mark all read')}
                  </button>
                )}
              </div>
              {(watchState?.notifications?.recent || []).slice(0, 8).map((n) => (
                <div key={n.id} style={{ padding: '6px 8px', borderRadius: 6, background: n.read ? 'var(--bg-subtle)' : 'rgba(220,38,38,0.08)', marginBottom: 4, fontSize: 11 }}>
                  <div style={{ fontWeight: 700 }}>{n.title}</div>
                  <div style={{ color: 'var(--text-secondary)', marginTop: 1 }}>{n.body}</div>
                </div>
              ))}
            </div>
          )}
            </>
          )}
            </>
          )}
        </div>
      ) : drawerTab === 'schedules' ? (
        /* Tab: Bot Custom Scheduled Tasks (取代死板 6 时段专家广场，完全自定义！) */
        <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {isReplaying ? (
            <ReplayMuteNotice moduleName="SlimeBot 定时任务" />
          ) : (
            <>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: 8, borderRadius: 8, background: 'var(--bg-subtle)' }}>
            <Clock size={12} style={{ verticalAlign: -2 }} />{' '}
            {RESEARCH_ONLY_MODE
              ? t('给你的专属伙伴设定任意时间点的定时任务（到点自动按你选定的人设播报并弹窗推送，支持一键套用盘前/午盘/收盘模板）', 'Schedule custom timed tasks for your Bot with proactive push reports.')
              : t('给你的专属伙伴设定任意时间点的定时任务（到点自动按你选定的人设播报并弹窗推送，支持一键套用短线模板）', 'Schedule custom timed tasks for your Bot with proactive push reports.')}
          </div>

          {/* 4 One-Click Templates */}
          <div>
            <div style={{ fontWeight: 700, fontSize: 11.5, marginBottom: 5 }}>{t('快捷模板一键添加：', 'Quick Templates:')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
              {(watchState?.scheduleTemplates || []).map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 'auto', padding: '5px 7px', flexDirection: 'column', alignItems: 'flex-start', whiteSpace: 'normal', textAlign: 'left' }}
                  onClick={() => handleAddSchedule(tpl)}
                >
                  <span style={{ fontWeight: 700, fontSize: 11 }}>⏰ {tpl.timeHHMM} {t(tpl.name, tpl.nameEn)}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Custom Schedule Creator */}
          <div className="card" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontWeight: 700, fontSize: 12 }}>{t('自定义新定时任务', 'Create Custom Schedule')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 96px', gap: 6 }}>
              <input className="input" style={{ fontSize: 11.5 }} value={newSchedName} onChange={(e) => setNewSchedName(e.target.value)} placeholder={t('任务名称（如：尾盘偷袭扫描）', 'Task name')} />
              <input className="input mono" type="time" style={{ fontSize: 11.5 }} value={newSchedTime} onChange={(e) => setNewSchedTime(e.target.value)} />
            </div>
            <textarea
              className="input"
              rows={2}
              style={{ fontSize: 11.5 }}
              value={newSchedPrompt}
              onChange={(e) => setNewSchedPrompt(e.target.value)}
              placeholder={t('到点要让 Bot 执行的指令（如：查台积电与自选光模块强弱，提醒有无破位风险）', 'Instruction for Bot to run at scheduled time...')}
            />
            <button type="button" className="btn btn-primary btn-sm" onClick={() => handleAddSchedule()}>
              <Plus size={12} /> {t('保存定时任务', 'Save Schedule')}
            </button>
          </div>

          {/* Existing Schedules */}
          <div>
            <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 5 }}>
              {t('我的 Bot 定时任务', 'My Bot Schedules')} ({watchState?.schedulesStore.tasks.length || 0})
            </div>
            {(watchState?.schedulesStore.tasks || []).map((tk) => (
              <div key={tk.id} className="card" style={{ padding: 8, marginBottom: 6, fontSize: 11.5 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <strong>⏰ {tk.timeHHMM} · {tk.name}</strong>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 10, padding: '2px 6px' }}
                      disabled={runningSchedId === tk.id}
                      onClick={async () => {
                        setRunningSchedId(tk.id);
                        try {
                          const r = await api.runBotScheduleNow(tk.id);
                          setWatchState(r.watchState);
                          await loadState();
                          onToast(t(`已立即执行「${tk.name}」并推送播报`, `Executed "${tk.name}"`));
                        } catch (err: any) {
                          onToast(err.message);
                        } finally {
                          setRunningSchedId(null);
                        }
                      }}
                    >
                      {runningSchedId === tk.id ? <Loader2 size={10} className="spin" /> : <Play size={10} />} {t('试跑', 'Run')}
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${tk.enabled ? 'btn-primary' : ''}`}
                      style={{ fontSize: 10, padding: '2px 6px' }}
                      onClick={async () => setWatchState(await api.mutateBotSchedule({ action: 'toggle', id: tk.id }))}
                    >
                      {tk.enabled ? t('开启', 'On') : t('暂停', 'Off')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: 3 }}
                      onClick={async () => setWatchState(await api.mutateBotSchedule({ action: 'delete', id: tk.id }))}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 3 }}>{tk.prompt}</div>
                {tk.lastSummary && (
                  <div style={{ fontSize: 10.5, color: 'var(--navy)', marginTop: 4, padding: '4px 6px', borderRadius: 5, background: 'var(--bg-subtle)' }}>
                    {t('上次播报', 'Last')}: {tk.lastSummary}
                  </div>
                )}
              </div>
            ))}
          </div>
            </>
          )}
        </div>
      ) : showSettings && botState && cfg ? (
        <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: 12, display: 'flex', flexDirection: 'column', gap: 13 }}>
          <section aria-label={t('彩球配色', 'Orb color')}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
              <Palette size={14} />
              {t('彩球配色', 'Orb color')}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 6 }}>
              {ORB_MASCOTS.map((orb) => (
                <button
                  key={orb.id}
                  type="button"
                  className="btn"
                  aria-pressed={selectedOrb.id === orb.id}
                  onClick={() => handleSaveConfig({ avatarId: orb.id })}
                  style={{
                    height: 'auto', minWidth: 0, padding: 5, flexDirection: 'column', gap: 3,
                    border: selectedOrb.id === orb.id ? '2px solid var(--navy)' : '1px solid var(--border)',
                  }}
                >
                  <img src={orb.imageUrl} alt="" width={40} height={40} />
                  <span>{t(orb.colorZh, orb.colorEn)}</span>
                </button>
              ))}
            </div>
          </section>

          {/* 2. Permission Levels */}
          <div>
            <div style={{ fontWeight: 700, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 5, marginBottom: 6 }}>
              <Shield size={14} color="var(--navy)" />
              <span>Bot 权限档位（实时生效，随时可调）</span>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, marginBottom: 8 }}>
              <input
                type="checkbox"
                checked={cfg.requireApprovalForLibraryMutations !== false}
                onChange={(event) => handleSaveConfig({ requireApprovalForLibraryMutations: event.target.checked })}
              />
              {t('三库写操作强制人工确认锁', 'Require approval for library changes')}
            </label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {botState.permissionLevels.map((pl) => {
                const active = cfg.permissionLevel === pl.level;
                return (
                  <button
                    key={pl.level}
                    type="button"
                    className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                    style={{
                      justifyContent: 'flex-start',
                      textAlign: 'left',
                      height: 'auto',
                      padding: '6px 9px',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: 1,
                      whiteSpace: 'normal',
                      width: '100%',
                    }}
                    onClick={() =>
                      handleSaveConfig({ permissionLevel: pl.level as 0 | 1 | 2 | 3 }, `已切换权限为：${pl.label}`)
                    }
                  >
                    <span style={{ fontWeight: 700, fontSize: 11.5 }}>{pl.label}</span>
                    <span style={{ fontSize: 10.5, opacity: active ? 0.9 : 0.72, fontWeight: 400 }}>{pl.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Persona Workshop */}
          <div>
            <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>人设工坊（可任意混搭形象与性格）</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6, marginBottom: 8 }}>
              {botState.personaPresets.map((p) => {
                const active = cfg.personaId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`btn btn-sm ${active ? 'btn-primary' : ''}`}
                    style={{
                      height: 'auto',
                      padding: '6px 8px',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      textAlign: 'left',
                      gap: 2,
                      whiteSpace: 'normal',
                      width: '100%',
                    }}
                    onClick={() => handleSaveConfig({ personaId: p.id }, `人设已切换为「${p.name}」`)}
                  >
                    <span style={{ fontWeight: 700, fontSize: 11.5 }}>{p.name}</span>
                    <span style={{ fontSize: 10, opacity: active ? 0.88 : 0.68, fontWeight: 400, lineHeight: 1.35 }}>
                      {p.tagline}
                    </span>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '120px minmax(0, 1fr)', gap: 8, marginBottom: 8 }}>
              <div>
                <label className="field-label">伙伴昵称</label>
                <input
                  className="input"
                  style={{ fontSize: 12 }}
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">补充/自定义人设指令</label>
                <input
                  className="input"
                  style={{ fontSize: 12 }}
                  placeholder="例如：称呼我为老板，优先列出关键数据"
                  value={draftCustomPrompt}
                  onChange={(e) => setDraftCustomPrompt(e.target.value)}
                />
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <AiProviderPicker value={provider} config={aiConfig} onChange={setProvider} onOpenSettings={onOpenAiSettings} />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  handleSaveConfig({ botName: draftName, customPrompt: draftCustomPrompt }, '形象与人设配置已保存');
                  setShowSettings(false);
                }}
              >
                完成并返回聊天
              </button>
            </div>
          </div>

          {(botState.hasDesktopPet || pipSupported) && (
            <div style={{ padding: 9, borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', flex: 1, minWidth: 160 }}>
                <strong>桌面悬浮单宠模式</strong>：移出到桌面后自动隐藏网页内挂件（绝不出现两只），双击可原地变身迷你行情看板！
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                {externalFloatingActive ? (
                  <button type="button" className="btn btn-sm" onClick={handleRecallDesktopPet} disabled={desktopPetRecalling}>
                    {desktopPetRecalling ? '正在收回桌宠...' : '收回网页内'}
                  </button>
                ) : (
                  <>
                    <button type="button" className="btn btn-sm btn-primary" onClick={handleLaunchDesktopPet}>
                      <MonitorUp size={13} /> 移出桌面悬浮
                    </button>
                    {pipSupported && botState.hasDesktopPet && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={async () => {
                          const ok = await handleOpenPipWindow();
                          if (ok) onToast('已弹出系统置顶悬浮窗并自动隐藏网页挂件！');
                        }}
                        title="直接使用浏览器系统级置顶画中画悬浮窗（无需 .exe）"
                      >
                        置顶浮窗
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Chat Thread */}
          <div data-chat-thread="float" style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {visibleMessages.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 12, padding: '24px 8px', lineHeight: 1.6 }}>
                {isReplaying
                  ? `当前处于历史回溯截面（${asOfDate || '回溯中'}），仅展示该研究日的隔离对话；实时会话与预警已静默。`
                  : `跟 ${cfg?.botName || '波波'} 聊点什么：查三库卡片、问个股逻辑、看盘面诊断或增删卡片。`}
              </div>
            ) : (
            visibleMessages.map((m) => {
              const isUser = m.role === 'user';
              const replySources = [
                ...(m.preloadedSources || []).map((src) => sanitizeBotSourceLabel(src)),
                ...(m.toolsUsed || []).map((tool) => sanitizeBotSourceLabel(TOOL_LABELS[tool] || tool)),
                sanitizeBotSourceLabel([m.providerUsed, m.modelUsed].filter(Boolean).join(' / ')),
              ].filter(Boolean);
              return (
                <div
                  key={m.id}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: isUser ? 'flex-end' : 'flex-start',
                    gap: 5,
                  }}
                >
                  <div
                    style={{
                      maxWidth: isUser ? '84%' : '94%',
                      padding: isUser ? '8px 11px' : '9px 12px',
                      borderRadius: isUser ? '12px 12px 2px 12px' : '12px 12px 12px 2px',
                      background: isUser ? 'var(--navy)' : 'var(--bg-subtle)',
                      color: isUser ? '#ffffff' : 'var(--text-primary)',
                      border: isUser ? 'none' : '1px solid var(--border)',
                      fontSize: 12.5,
                      lineHeight: 1.58,
                      whiteSpace: isUser ? 'pre-wrap' : 'normal',
                      wordBreak: 'break-word',
                    }}
                  >
                    {isUser ? m.content : <MarkdownBlock content={m.content} compact onOpenEntity={onOpenEntity} />}
                  </div>
                  {!isUser && !isReplaying && m.answerReview && <BotAnswerReview message={m} onOpenEntity={onOpenEntity} />}
                  {!isUser && replySources.length > 0 && (
                    <div aria-label={t('答复来源', 'Reply sources')} style={{ color: 'var(--text-muted)', fontSize: 10, overflowWrap: 'anywhere', maxWidth: '96%' }}>
                      {replySources.join(' ｜ ')}
                    </div>
                  )}

                  {!isUser && !isReplaying && m.id.startsWith('msg-a-') && !m.learningExcluded && <BotAnswerLearning message={m} />}
                  {(m.proposedActions || []).map((act) => (
                    <div
                      key={act.id}
                      style={{
                        width: '92%',
                        padding: '8px 10px',
                        borderRadius: 8,
                        border: act.status === 'applied' ? '1px solid var(--emerald)' : '1.5px solid #38bdf8',
                        background: 'var(--bg-card)',
                        fontSize: 12,
                      }}
                    >
                      <div style={{ fontWeight: 700, marginBottom: 3 }}>
                        {act.status === 'applied' ? '✅ 已执行：' : '📋 待确认提案变更：'}
                        {act.label}
                      </div>
                      {act.summary && <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6 }}>{act.summary}</div>}
                      {act.status === 'pending' ? (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isReplaying}
                            style={{ fontSize: 11, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                            title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止批准写库操作` : undefined}
                            onClick={() => {
                              if (!isReplaying) void handleApproveAction(m.id, act, false);
                            }}
                          >
                            <CheckCircle2 size={12} /> 批准并执行
                          </button>
                          {act.kind === 'library_mutation' && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={isReplaying}
                              style={{ fontSize: 11, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                              title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止预览并执行写库` : undefined}
                              onClick={() => {
                                if (!isReplaying) void handleApproveAction(m.id, act, true);
                              }}
                            >
                              预览完整 Diff
                            </button>
                          )}
                        </div>
                      ) : (
                        act.backupId && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={isReplaying}
                            style={{ fontSize: 11, padding: '2px 6px', ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                            title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止撤回快照` : undefined}
                            onClick={() => {
                              if (!isReplaying) void handleUndoBackup(act.backupId);
                            }}
                          >
                            <RotateCcw size={11} /> 撤回本次修改
                          </button>
                        )
                      )}
                    </div>
                  ))}

                  {(m.appliedActions || []).map((act) => (
                    <div
                      key={act.id}
                      style={{
                        width: '92%',
                        padding: '7px 10px',
                        borderRadius: 8,
                        border: '1px solid var(--emerald)',
                        background: 'var(--emerald-soft)',
                        fontSize: 11.5,
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <div>
                        <strong>⚡ 已自动落盘执行：</strong>
                        <span>{act.summary || act.label}</span>
                      </div>
                      {act.backupId && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={isReplaying}
                          style={{ fontSize: 10.5, padding: '2px 7px', flexShrink: 0, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
                          title={isReplaying ? `历史回溯态（${asOfDate || '回溯中'}）下禁止撤回快照` : undefined}
                          onClick={() => {
                            if (!isReplaying) void handleUndoBackup(act.backupId);
                          }}
                        >
                          <RotateCcw size={11} /> 撤回
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              );
            })
            )}

            {sending && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)' }}>
                <Loader2 size={14} className="spin" color="#0284c7" />
                <BotChatProgress name={cfg?.botName || '波波'} />
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <div style={{ padding: '8px 10px', borderTop: '1px solid var(--border)', background: 'var(--bg-subtle)' }}>
            {!isReplaying && ((botState?.memoryBadge?.pendingCount || 0) > 0 || (botState?.memoryBadge?.recentLearned?.length || 0) > 0) && (
              <div
                style={{
                  marginBottom: 6,
                  padding: '5px 8px',
                  borderRadius: 7,
                  background:
                    (botState?.memoryBadge?.pendingCount || 0) > 0
                      ? 'rgba(245, 158, 11, 0.14)'
                      : 'rgba(14, 165, 233, 0.10)',
                  border:
                    (botState?.memoryBadge?.pendingCount || 0) > 0
                      ? '1px solid rgba(245, 158, 11, 0.5)'
                      : '1px solid rgba(14, 165, 233, 0.35)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  fontSize: 11,
                }}
              >
                <div style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {(botState?.memoryBadge?.pendingCount || 0) > 0
                    ? `⚠️ 有 ${botState?.memoryBadge?.pendingCount} 条风控红线记忆待确认`
                    : `🧠 已记住：${botState?.memoryBadge?.recentLearned?.[0]?.content || ''}`}
                </div>
                <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                  {(botState?.memoryBadge?.pendingCount || 0) === 0 && botState?.memoryBadge?.recentLearned?.[0] && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ fontSize: 10.5, padding: '1px 6px', height: 20, color: 'var(--crimson)' }}
                      onClick={async () => {
                        const target = botState.memoryBadge!.recentLearned[0];
                        await api.deleteMemoryEntry(target.id, true);
                        await loadState();
                        onToast('已撤回该条自动记忆');
                      }}
                    >
                      撤回
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ fontSize: 10.5, padding: '1px 6px', height: 20, color: '#0284c7' }}
                    onClick={() => setDrawerTab('memory')}
                  >
                    {(botState?.memoryBadge?.pendingCount || 0) > 0 ? '去审批' : '查看记忆'}
                  </button>
                </div>
              </div>
            )}
            <div style={{ display: 'flex', gap: 5, overflowX: 'auto', paddingBottom: 7 }}>
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="btn btn-sm"
                  style={{ fontSize: 11, padding: '2px 8px', height: 'auto', whiteSpace: 'nowrap', flexShrink: 0 }}
                  disabled={sending}
                  onClick={() => handleSend(q)}
                >
                  <Sparkles size={10} color="#0284c7" /> {q}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <textarea
                className="input"
                style={{ flex: 1, fontSize: 12.5, resize: 'none', minWidth: 0 }}
                rows={Math.min(4, inputText.split('\n').length)}
                aria-label={t('给投研伙伴发消息', 'Message the research assistant')}
                placeholder={t('输入问题，或粘贴多行资料', 'Ask a question or paste source excerpts')}
                value={inputText}
                disabled={sending}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                aria-label={t('发送', 'Send')}
                disabled={sending || !inputText.trim()}
                onClick={() => handleSend()}
              >
                <Send size={14} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
};
