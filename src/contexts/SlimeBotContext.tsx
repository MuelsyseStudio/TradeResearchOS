import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api, getClientWorkspaceRoot } from '../api';
import { v4Api } from '../api-v4';
import { useReplay } from './ReplayContext';
import { useEventStreamStatus, useSseEvent, type SseEventPayloadMap } from './EventStreamContext';
import orbCatalog from '../../server/bot-mascots.json';
import type {
  AiProvider,
  AiSafeConfig,
  BotWatchFullState,
  NativePetCapability,
  SlimeBotActionCard,
  SlimeBotAlertFeedItem,
  SlimeBotConfig,
  SlimeBotMessage,
  SlimeBotPageContext,
  SlimeBotStateResponse,
  SlimeMiniTickerData,
} from '../types';
import {
  computeClientPipLeaseDeadline,
  createInitialPetOwnershipState,
  decidePopoutStrategy,
  isPipAcquireGranted,
  isPipLeaseExpired,
  reduceOwnershipBroadcast,
  reduceOwnershipSnapshot,
  type OwnershipBroadcastMessage,
  type OwnershipSnapshotInput,
  type PetOwnershipState,
} from '../utils/petOwnership';

export const TOOL_LABELS: Record<string, string> = {
  local_card_lookup: '本机查卡',
  local_card_contrast: '本机对证',
  search_knowledge: '🔍 检索三库',
  get_card_detail: '📖 读取卡片',
  get_market_board: '📈 实时行情看板',
  get_market_breadth: '📊 大盘宽度与量能',
  get_short_term_cycle: '🌡️ 情绪周期与赚钱效应',
  get_market_news: '📰 实时财经要闻',
  get_stock_fundamentals: '📑 个股财务',
  compare_stocks: '⚖️ 跨股对比',
  get_kb_topic_view: '🗂️ KB 主题',
  query_observation_anchors: '⚓ 观察锚核验',
  run_market_screener: '🎯 全市场选股',
  analyze_stock: '📐 标的6流派点位',
  web_search_info: '🌐 联网搜资讯',
  get_trade_stats: '💼 交易账本统计',
  mutate_library: '✍️ 三库增删改',
  manage_watchlist: '⭐ 管理自选股',
  manage_watch_alert: '🔔 设定盯盘预警',
  manage_bot_schedule: '⏰ 设定定时任务',
  bot_watch_daemon: '🚨 主动盯盘预警',
  rollback_last_backup: '⏪ 快照回滚',
  memory_remember: '🧠 写入长期记忆',
  memory_search: '🔎 检索长期记忆',
  memory_forget: '🧹 遗忘记忆条目',
};

export const ORB_MASCOTS = orbCatalog;

export function getOrbMascot(id?: string) {
  return ORB_MASCOTS.find((item) => item.id === id) ?? ORB_MASCOTS[0];
}

export const MascotSprite: React.FC<{
  avatarId?: string;
  size?: number;
  mood?: string;
  thinking?: boolean;
  showBadges?: boolean;
}> = ({
  avatarId,
  size = 80,
  mood = 'happy',
  thinking = false,
  showBadges = true,
}) => {
  const isAlert = mood === 'alert' || mood === 'puffy';
  const src = getOrbMascot(avatarId).imageUrl;

  return (
    <div
      style={{
        position: 'relative',
        width: size,
        height: size,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <img
        src={src}
        alt="投研伙伴形象"
        draggable={false}
        className={thinking ? 'slime-thinking' : 'slime-breathe'}
        style={{
          width: size,
          height: size,
          objectFit: 'contain',
          display: 'block',
          filter: isAlert ? 'drop-shadow(0 2px 3px rgba(239, 68, 68, 0.32))' : undefined,
        }}
      />
      {showBadges && thinking && (
        <span
          style={{
            position: 'absolute',
            top: 0,
            right: -2,
            background: '#ffffff',
            border: '1.5px solid #38bdf8',
            color: '#0284c7',
            borderRadius: 999,
            padding: '0px 5px',
            fontSize: 10,
            fontWeight: 800,
            boxShadow: '0 2px 8px rgba(15,23,42,0.14)',
          }}
        >
          ...
        </span>
      )}
      {showBadges && isAlert && !thinking && (
        <span
          style={{
            position: 'absolute',
            top: 2,
            right: 2,
            width: 18,
            height: 18,
            borderRadius: '50%',
            background: '#ef4444',
            color: '#ffffff',
            border: '2px solid #ffffff',
            fontSize: 11,
            fontWeight: 900,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: '0 2px 8px rgba(239,68,68,0.45)',
          }}
        >
          !
        </span>
      )}
    </div>
  );
};

export interface BotContextPill {
  label: string;
  secid?: string;
  code?: string;
  name?: string;
  price?: number | null;
}

export type { SlimeBotPageContext, SlimeBotAlertFeedItem };

export type BotConfigWithApproval = SlimeBotConfig;

export interface ReplayFilterableBotMessage {
  isReplaying?: boolean;
  replayActive?: boolean;
  asOfDate?: string | null;
  replayMeta?: {
    isReplaying?: boolean;
    asOfDate?: string | null;
  } | null;
}

export function filterBotMessagesForReplay<T extends ReplayFilterableBotMessage>(
  messages: readonly T[] | null | undefined,
  isReplaying: boolean,
  replayAsOfDate: string | null | undefined
): T[] {
  const list = Array.isArray(messages) ? [...messages] : [];
  if (!isReplaying) {
    return list.filter((msg) => {
      if (!msg) return false;
      const hasAsOfDate = Boolean(
        String(msg.asOfDate || '').trim() || String(msg.replayMeta?.asOfDate || '').trim()
      );
      const isReplayTagged = Boolean(
        msg.isReplaying === true ||
          msg.replayActive === true ||
          msg.replayMeta?.isReplaying === true ||
          hasAsOfDate
      );
      return !isReplayTagged;
    });
  }
  const cutoff = typeof replayAsOfDate === 'string' ? replayAsOfDate.trim().slice(0, 10) : '';
  if (!cutoff || !/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) return [];
  return list.filter((msg) => {
    if (!msg) return false;
    const msgReplaying = Boolean(
      msg.isReplaying === true || msg.replayActive === true || msg.replayMeta?.isReplaying === true
    );
    if (!msgReplaying) return false;
    const topAsOf = typeof msg.asOfDate === 'string' ? msg.asOfDate.trim() : '';
    const metaAsOf = typeof msg.replayMeta?.asOfDate === 'string' ? msg.replayMeta.asOfDate.trim() : '';
    const msgDate = (topAsOf || metaAsOf).slice(0, 10);
    if (!msgDate || !/^\d{4}-\d{2}-\d{2}$/.test(msgDate)) return false;
    return msgDate === cutoff;
  });
}

type BotStateWithFeed = SlimeBotStateResponse;

// Keep the workspace build compatible with the current shared API.
const botApi = api;

type BotDrawerTab = 'chat' | 'capabilities' | 'feed' | 'memory' | 'alerts' | 'schedules' | 'settings';

interface SlimeBotContextValue {
  mode: 'slime' | 'ticker' | 'chat';
  setMode: React.Dispatch<React.SetStateAction<'slime' | 'ticker' | 'chat'>>;
  drawerTab: BotDrawerTab;
  setDrawerTab: React.Dispatch<React.SetStateAction<BotDrawerTab>>;
  workspaceEpoch: number;
  dockDrawerOpen: boolean;
  setDockDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  botState: BotStateWithFeed | null;
  setBotState: React.Dispatch<React.SetStateAction<BotStateWithFeed | null>>;
  ticker: SlimeMiniTickerData | null;
  tickerLoading: boolean;
  watchState: BotWatchFullState | null;
  setWatchState: React.Dispatch<React.SetStateAction<BotWatchFullState | null>>;
  inputText: string;
  setInputText: React.Dispatch<React.SetStateAction<string>>;
  sending: boolean;
  chatPhase: SseEventPayloadMap['bot_progress']['phase'] | null;
  provider: AiProvider;
  setProvider: React.Dispatch<React.SetStateAction<AiProvider>>;
  contextPill: BotContextPill | null;
  setContextPill: (pill: BotContextPill | null) => void;
  dismissedContextKey: string;
  dismissContextPill: () => void;
  loadState: () => Promise<void>;
  refreshTicker: (force?: boolean) => Promise<void>;
  refreshWatchState: () => Promise<void>;
  saveConfig: (patch: Partial<BotConfigWithApproval>, msg?: string) => Promise<void>;
  updateAlertFeed: (action: 'read' | 'clear') => Promise<void>;
  sendMessage: (textOverride?: string, opts?: { openDockDrawer?: boolean; openFloatingChat?: boolean; attachContext?: boolean }) => Promise<void>;
  approveAction: (messageId: string, act: SlimeBotActionCard, viaDiffModal?: boolean) => Promise<void>;
  undoBackup: (backupId?: string | null) => Promise<void>;
  clearHistory: () => Promise<void>;
  petStatusHydrated: boolean;
  desktopPetActive: boolean;
  desktopPetRecalling: boolean;
  desktopPetIsolated: boolean;
  nativePetCapability: NativePetCapability | null;
  nativeCapabilityReady: boolean;
  pipWindow: Window | null;
  pipSupported: boolean;
  externalFloatingActive: boolean;
  launchDesktopPet: () => Promise<void>;
  openPipWindow: () => Promise<boolean>;
  closePipWindow: () => void;
  recallDesktopPet: () => Promise<void>;
  addPriceAlertQuick: (params: { secid: string; name: string; price: number; condition?: 'price_above' | 'price_below'; note?: string }) => Promise<void>;
  deleteWatchAlertQuick: (id: string) => Promise<void>;
}

export interface MarketTickerContextValue {
  ticker: SlimeMiniTickerData | null;
  tickerLoading: boolean;
  refreshTicker: (force?: boolean) => Promise<void>;
}

type SlimeBotCoreContextValue = Omit<SlimeBotContextValue, 'inputText'>;

interface SlimeBotInputContextValue {
  inputText: string;
  setInputText: React.Dispatch<React.SetStateAction<string>>;
}

const SlimeBotCoreContext = createContext<SlimeBotCoreContextValue | null>(null);
export const MarketTickerContext = createContext<MarketTickerContextValue | null>(null);
const SlimeBotInputContext = createContext<SlimeBotInputContextValue | null>(null);

export const SlimeBotProvider: React.FC<{
  aiConfig: AiSafeConfig | null;
  workspaceEpoch?: number;
  pageContext?: SlimeBotPageContext;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: () => void) => void;
  onLibraryChanged: () => Promise<void>;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
  children: React.ReactNode;
}> = ({ aiConfig, workspaceEpoch = 0, pageContext, onRequestMutation, onLibraryChanged, onToast, children }) => {
  const { asOfDate, isReplaying } = useReplay();
  const pageContextRef = useRef<SlimeBotPageContext | undefined>(pageContext);
  pageContextRef.current = pageContext;
  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef(sseConnected);
  sseConnectedRef.current = sseConnected;
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const asOfDateRef = useRef(asOfDate);
  asOfDateRef.current = asOfDate;
  const workspaceEpochRef = useRef(workspaceEpoch);
  workspaceEpochRef.current = workspaceEpoch;
  const wsSwitchGenRef = useRef(0);
  const sendSeqRef = useRef(0);
  const tickerReqSeqRef = useRef(0);
  const watchStateReqSeqRef = useRef(0);
  const normWsRoot = useCallback((ws?: string | null) => {
    return String(ws || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  }, []);
  const [mode, setMode] = useState<'slime' | 'ticker' | 'chat'>('slime');
  const [drawerTab, setDrawerTab] = useState<BotDrawerTab>('chat');
  const [dockDrawerOpen, setDockDrawerOpen] = useState(false);
  const [rawBotState, setRawBotState] = useState<BotStateWithFeed | null>(null);
  const rawBotStateRef = useRef<BotStateWithFeed | null>(null);
  rawBotStateRef.current = rawBotState;
  const botState = useMemo<BotStateWithFeed | null>(() => {
    if (!rawBotState) return null;
    return {
      ...rawBotState,
      messages: filterBotMessagesForReplay(rawBotState.messages, isReplaying, asOfDate),
    };
  }, [rawBotState, isReplaying, asOfDate]);
  const stateLoadRevisionRef = useRef(0);
  const alertFeedRevision = useRef(0);
  const [ticker, setTicker] = useState<SlimeMiniTickerData | null>(null);
  const [tickerLoading, setTickerLoading] = useState(false);
  const [watchState, setWatchState] = useState<BotWatchFullState | null>(null);
  const [inputText, setInputText] = useState('');
  const inputTextRef = useRef(inputText);
  inputTextRef.current = inputText;
  const [sending, setSending] = useState(false);
  const [chatPhase, setChatPhase] = useState<SseEventPayloadMap['bot_progress']['phase'] | null>(null);
  const progressRequest = useRef<{ id: string; stale: () => boolean; seq: number } | null>(null);
  const [provider, setProvider] = useState<AiProvider>(aiConfig?.provider || 'codex_cli');
  const [rawContextPill, setRawContextPill] = useState<BotContextPill | null>(null);
  const [dismissedContextKey, setDismissedContextKey] = useState('');

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onSwitched = () => {
      wsSwitchGenRef.current += 1;
      sendSeqRef.current += 1;
      tickerReqSeqRef.current += 1;
      watchStateReqSeqRef.current += 1;
      stateLoadRevisionRef.current += 1;
      alertFeedRevision.current += 1;
      setRawContextPill(null);
      setDismissedContextKey('');
      setRawBotState(null);
      setSending(false);
      setTicker(null);
      setTickerLoading(false);
      setWatchState(null);
    };
    window.addEventListener('srw:workspace-switched', onSwitched);
    return () => window.removeEventListener('srw:workspace-switched', onSwitched);
  }, []);
  const [ownership, setOwnership] = useState<PetOwnershipState>(createInitialPetOwnershipState);
  const ownershipRef = useRef<PetOwnershipState>(ownership);
  const [pipPending, setPipPending] = useState(false);
  const [nativeLaunchPending, setNativeLaunchPending] = useState(false);
  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const pipWindowRef = useRef<Window | null>(null);
  const pipWindowIdMapRef = useRef<WeakMap<Window, string>>(new WeakMap());
  const pipWindowEpochRef = useRef<number>(-1);
  const pipGrantedRef = useRef<boolean>(false);
  const pipLeaseExpiresAtRef = useRef<number>(0);
  const releasedPipWinsRef = useRef<WeakSet<Window>>(new WeakSet());
  const pipWindowSeqRef = useRef(0);
  const pipOpeningRef = useRef(false);
  const mountedRef = useRef(true);
  const tabIdRef = useRef(`tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  const bcRef = useRef<BroadcastChannel | null>(null);

  const commitOwnership = useCallback((next: PetOwnershipState) => {
    ownershipRef.current = next;
    if (mountedRef.current) {
      setOwnership(next);
    }
  }, []);

  const petStatusHydrated = ownership.hydrated;
  const desktopPetActive = ownership.desktopPetActive;
  const desktopPetRecalling = ownership.desktopPetRecalling;
  const desktopPetIsolated = ownership.desktopPetIsolated;
  const remotePipActive = ownership.remotePipActive;
  const nativePetCapability = ownership.nativePetCapability;

  const pipSupported =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { documentPictureInPicture?: { requestWindow?: unknown } }).documentPictureInPicture?.requestWindow);
  const localPipOpen = Boolean(pipWindow && !pipWindow.closed);
  const externalFloatingActive =
    desktopPetActive || localPipOpen || remotePipActive || pipPending || nativeLaunchPending;
  const nativeCapabilityReady = Boolean(
    nativePetCapability?.probed || (petStatusHydrated && botState !== null && !botState.hasDesktopPet)
  );

  useEffect(() => {
    pipWindowRef.current = pipWindow;
  }, [pipWindow]);

  const broadcastOwnership = useCallback((msg: OwnershipBroadcastMessage) => {
    try {
      bcRef.current?.postMessage(msg);
    } catch {
      // ignore
    }
  }, []);

  const closeSpecificPipWindow = useCallback(
    (targetWin: Window | null, notifyBackend = true) => {
      if (!targetWin) return;
      const winId = pipWindowIdMapRef.current.get(targetWin) || '';
      const alreadyReleased = releasedPipWinsRef.current.has(targetWin);
      if (notifyBackend) {
        releasedPipWinsRef.current.add(targetWin);
      }
      try {
        if (!targetWin.closed) targetWin.close();
      } catch {
        // ignore
      }
      if (pipWindowRef.current === targetWin) {
        pipWindowRef.current = null;
        pipWindowEpochRef.current = -1;
        pipGrantedRef.current = false;
        pipLeaseExpiresAtRef.current = 0;
        if (mountedRef.current) setPipWindow(null);
      }
      if (notifyBackend && winId && !alreadyReleased) {
        api
          .reportPipOwnership({
            action: 'release',
            active: false,
            tabId: tabIdRef.current,
            windowId: winId,
          })
          .then((relRes) => {
            const reduced = reduceOwnershipSnapshot(
              ownershipRef.current,
              {
                owner: relRes?.owner,
                ownerEpoch: relRes?.ownerEpoch,
                effectiveRevision: relRes?.effectiveRevision,
                active: relRes?.owner === 'native',
                recalling: Boolean(relRes?.recalling),
                pipActive: Boolean(relRes?.pipActive),
                pipTabId: relRes?.pipTabId ?? null,
                pipWindowId: relRes?.pipWindowId ?? null,
              },
              {
                tabId: tabIdRef.current,
                localPipWindowId: null,
                localPipEpoch: -1,
              }
            );
            commitOwnership(reduced.next);
            const relEpoch =
              typeof relRes?.ownerEpoch === 'number' && Number.isFinite(relRes.ownerEpoch)
                ? relRes.ownerEpoch
                : reduced.next.lastOwnerEpoch;
            broadcastOwnership({
              type: 'pip_close',
              tabId: tabIdRef.current,
              windowId: winId,
              ownerEpoch: relEpoch,
              effectiveRevision: relRes?.effectiveRevision,
              nextOwner: relRes?.owner,
              nextPipActive: relRes?.pipActive,
              nextPipTabId: relRes?.pipTabId ?? null,
              nextPipWindowId: relRes?.pipWindowId ?? null,
              nextRecalling: Boolean(relRes?.recalling),
            });
          })
          .catch(() => {
            // 释放请求通信失败时绝不广播乐观解锁，交由各标签页后台轮询权威状态
          });
      }
    },
    [broadcastOwnership, commitOwnership]
  );

  useEffect(() => {
    mountedRef.current = true;

    // 跨标签页统一所有权通道（BroadcastChannel，严格匹配 windowId 与单调 ownerEpoch）
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const ch = new BroadcastChannel('srw-pet-ownership');
        bcRef.current = ch;
        ch.onmessage = (ev) => {
          const data = ev.data as OwnershipBroadcastMessage | null;
          const localWin = pipWindowRef.current;
          const localWinId = localWin && !localWin.closed ? pipWindowIdMapRef.current.get(localWin) || null : null;
          const reduced = reduceOwnershipBroadcast(ownershipRef.current, data, {
            tabId: tabIdRef.current,
            localPipWindowId: localWinId,
          });
          if (reduced.ignored) return;
          commitOwnership(reduced.next);
          if (reduced.shouldCloseLocalPip && localWin && !localWin.closed) {
            closeSpecificPipWindow(localWin, reduced.notifyBackendOnClose);
          }
        };
      } catch {
        // ignore unsupported BroadcastChannel
      }
    }

    return () => {
      mountedRef.current = false;
      const activeWin = pipWindowRef.current;
      if (activeWin) {
        closeSpecificPipWindow(activeWin, true);
      }
      api.reportWebPetVisibility({ action: 'hidden', tabId: tabIdRef.current }).catch(() => {});
      try {
        bcRef.current?.close();
        bcRef.current = null;
      } catch {
        // ignore
      }
    };
  }, [closeSpecificPipWindow, commitOwnership]);

  useEffect(() => {
    if (aiConfig?.provider) setProvider(aiConfig.provider);
  }, [aiConfig?.provider]);

  const prevWorkspaceEpochRef = useRef(workspaceEpoch);
  // 切换工作空间时同步清空 Bot 当前标的上下文与在途对话/提案状态，避免将旧空间个股或审批提案带入新空间
  useEffect(() => {
    setRawContextPill(null);
    setDismissedContextKey('');
    if (prevWorkspaceEpochRef.current !== workspaceEpoch) {
      prevWorkspaceEpochRef.current = workspaceEpoch;
      sendSeqRef.current += 1;
      stateLoadRevisionRef.current += 1;
      alertFeedRevision.current += 1;
      setRawBotState(null);
      setSending(false);
      setTicker(null);
      setWatchState(null);
    }
  }, [workspaceEpoch]);

  const setContextPill = useCallback((pill: BotContextPill | null) => {
    setRawContextPill(pill);
    if (pill) {
      const nextKey = pill.secid || pill.label;
      setDismissedContextKey((prev) => (prev === nextKey ? '' : prev));
    }
  }, []);

  const dismissContextPill = useCallback(() => {
    if (rawContextPill) {
      setDismissedContextKey(rawContextPill.secid || rawContextPill.label);
    }
  }, [rawContextPill]);

  const contextPill =
    rawContextPill && (rawContextPill.secid || rawContextPill.label) !== dismissedContextKey
      ? rawContextPill
      : null;

  const applyOwnershipSnapshot = useCallback(
    (st: OwnershipSnapshotInput) => {
      if (!mountedRef.current) return;
      const localWin = pipWindowRef.current;
      // 仅已获授权的本地 PiP 参与快照级撤权；尚未完成 acquire 的候选窗由 openPipWindow 自身仲裁
      const localWinId =
        pipGrantedRef.current && localWin && !localWin.closed ? pipWindowIdMapRef.current.get(localWin) || null : null;
      const reduced = reduceOwnershipSnapshot(ownershipRef.current, st, {
        tabId: tabIdRef.current,
        localPipWindowId: localWinId,
        localPipEpoch: pipGrantedRef.current ? pipWindowEpochRef.current : -1,
      });
      commitOwnership(reduced.next);
      if (reduced.shouldCloseLocalPip && localWinId && localWin && !localWin.closed) {
        // 携带旧窗口自身 windowId 上报 release，立刻解除后端交接等待（服务端保证旧 windowId 绝不会误清新窗口或原生所有权）
        closeSpecificPipWindow(localWin, true);
      }
    },
    [closeSpecificPipWindow, commitOwnership]
  );

  const loadState = useCallback(async () => {
    const rev = ++stateLoadRevisionRef.current;
    const startedWhileReplaying = isReplayingRef.current;
    const startWsNorm = normWsRoot(getClientWorkspaceRoot());
    const startEpoch = workspaceEpochRef.current;
    const startWsGen = wsSwitchGenRef.current;
    try {
      const st = await api.getBotState();
      if (
        !mountedRef.current ||
        rev !== stateLoadRevisionRef.current ||
        workspaceEpochRef.current !== startEpoch ||
        wsSwitchGenRef.current !== startWsGen ||
        normWsRoot(getClientWorkspaceRoot()) !== startWsNorm
      ) {
        return;
      }
      if (!startedWhileReplaying && isReplayingRef.current) {
        applyOwnershipSnapshot(st);
        return;
      }
      setRawBotState(st);
      applyOwnershipSnapshot(st);
    } catch {
      // 首次请求失败绝不解除首屏隐藏门控，保持未知态直至收到真实所有权快照
    }
  }, [applyOwnershipSnapshot, normWsRoot]);

  const refreshAlertFeed = useCallback(async () => {
    if (isReplayingRef.current) return;
    const revision = ++alertFeedRevision.current;
    try {
      const state: BotStateWithFeed = await api.getBotState();
      if (!mountedRef.current || isReplayingRef.current || revision !== alertFeedRevision.current || !state.alertFeed) return;
      setRawBotState((current) => current && { ...current, alertFeed: state.alertFeed, unreadAlertCount: state.unreadAlertCount });
    } catch {
      // Unavailable polling leaves the last feed intact.
    }
  }, []);

  const updateAlertFeed = useCallback(async (action: 'read' | 'clear') => {
    const update = action === 'read' ? botApi.markBotAlertFeedRead : botApi.clearBotAlertFeed;
    if (!update) {
      onToast('预警流操作接口待接入', 'info');
      return;
    }
    try {
      const state = await update();
      if (!mountedRef.current) return;
      alertFeedRevision.current++;
      setRawBotState((current) => current && { ...current, alertFeed: state.alertFeed, unreadAlertCount: state.unreadAlertCount });
    } catch (error) {
      onToast(error instanceof Error ? error.message : '预警流更新失败', 'error');
    }
  }, [onToast]);

  const refreshTicker = useCallback(
    async (force = false) => {
      if (isReplayingRef.current) {
        if (mountedRef.current) {
          setTicker(null);
          setTickerLoading(false);
        }
        return;
      }
      const startWsGen = wsSwitchGenRef.current;
      const startEpoch = workspaceEpochRef.current;
      const reqSeq = ++tickerReqSeqRef.current;
      const startWs = normWsRoot(getClientWorkspaceRoot());
      setTickerLoading(true);
      try {
        const t = await api.getBotTicker(force);
        if (
          !mountedRef.current ||
          isReplayingRef.current ||
          wsSwitchGenRef.current !== startWsGen ||
          workspaceEpochRef.current !== startEpoch ||
          reqSeq !== tickerReqSeqRef.current ||
          normWsRoot(getClientWorkspaceRoot()) !== startWs
        ) {
          return;
        }
        setTicker(t);
        applyOwnershipSnapshot(t);
      } catch {
        // non-fatal
      } finally {
        if (
          mountedRef.current &&
          wsSwitchGenRef.current === startWsGen &&
          workspaceEpochRef.current === startEpoch &&
          reqSeq === tickerReqSeqRef.current
        ) {
          setTickerLoading(false);
        }
      }
    },
    [applyOwnershipSnapshot, normWsRoot]
  );

  const refreshNativePetStatus = useCallback(
    async (probe = false, force = false) => {
      try {
        const st = await api.getNativePetStatus(probe, force);
        applyOwnershipSnapshot(st);
      } catch {
        // 网络/后端未就绪时保留未知态，由后台轮询自动重试
      }
    },
    [applyOwnershipSnapshot]
  );

  const refreshWatchState = useCallback(async () => {
    if (isReplayingRef.current) return;
    const startWsGen = wsSwitchGenRef.current;
    const startEpoch = workspaceEpochRef.current;
    const reqSeq = ++watchStateReqSeqRef.current;
    const startWs = normWsRoot(getClientWorkspaceRoot());
    try {
      const ws = await api.getBotWatchState();
      if (
        !mountedRef.current ||
        isReplayingRef.current ||
        wsSwitchGenRef.current !== startWsGen ||
        workspaceEpochRef.current !== startEpoch ||
        reqSeq !== watchStateReqSeqRef.current ||
        normWsRoot(getClientWorkspaceRoot()) !== startWs
      ) {
        return;
      }
      setWatchState(ws);
    } catch {
      // non-fatal
    }
  }, [normWsRoot]);

  // 网页内悬浮宠实际显隐同步：供原生桌宠 OnLoad 预注册阶段等待网页挂件确认隐藏后再显窗
  const webMascotVisible = Boolean(petStatusHydrated && !dockDrawerOpen && !externalFloatingActive && mode === 'slime');
  useEffect(() => {
    if (!petStatusHydrated) return;
    const reportVis = (vis: boolean) => {
      api
        .reportWebPetVisibility({
          action: vis ? 'visible' : 'hidden',
          tabId: tabIdRef.current,
          ownerEpoch: ownershipRef.current.lastOwnerEpoch,
        })
        .then((res) => {
          if (res?.shouldHide) {
            refreshNativePetStatus(false);
          }
        })
        .catch(() => {});
    };
    reportVis(webMascotVisible);
    if (!webMascotVisible) return;
    const keepAlive = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      reportVis(true);
    }, 12000);
    return () => {
      clearInterval(keepAlive);
      reportVis(false);
    };
  }, [petStatusHydrated, webMascotVisible, refreshNativePetStatus]);

  useSseEvent('bot_progress', event => {
    const active = progressRequest.current;
    if (!active || event?.requestId !== active.id || isReplayingRef.current || active.stale()) return;
    const seq = event.seq ?? 0;
    if (seq && seq <= active.seq) return;
    active.seq = seq;
    setChatPhase(event.phase);
  });

  // Subscribe to SSE `bot_alert` to update unread badge & latest alerts without redownloading full chat history
  useSseEvent(
    'bot_alert',
    (payload) => {
      if (!mountedRef.current || isReplayingRef.current) return;
      alertFeedRevision.current++;
      setRawBotState((current) => {
        if (!current) return current;
        const nextUnread =
          typeof payload?.unreadCount === 'number' && Number.isFinite(payload.unreadCount)
            ? Math.max(0, payload.unreadCount)
            : current.unreadAlertCount;
        const incomingAlerts = Array.isArray(payload?.latestAlerts) ? payload.latestAlerts : null;
        if (!incomingAlerts) {
          return { ...current, unreadAlertCount: nextUnread };
        }
        const existing = Array.isArray(current.alertFeed) ? current.alertFeed : [];
        const incomingIds = new Set(incomingAlerts.map((a: any) => a?.id).filter(Boolean));
        const merged = [
          ...incomingAlerts,
          ...existing.filter((a) => a?.id && !incomingIds.has(a.id)),
        ].slice(0, 120);
        return { ...current, alertFeed: merged, unreadAlertCount: nextUnread };
      });
    },
    !isReplaying
  );

  useEffect(() => {
    loadState();
    if (!isReplayingRef.current) {
      refreshTicker(false);
      refreshWatchState();
    }
    // 首次挂载触发无窗口原生能力预探测，确保冷启动首次点击「移出桌面悬浮」即可同步决定是否直开 PiP
    refreshNativePetStatus(true);

    // Watch/alert fallback polling: when SSE is live, skip 20s full `/api/bot/state` chat redownload completely!
    let watchTicks = 0;
    const watchPoll = setInterval(() => {
      watchTicks += 1;
      const hasLocalPip = Boolean(pipWindowRef.current && !pipWindowRef.current.closed);
      if (typeof document !== 'undefined' && document.hidden && !hasLocalPip) return;
      if (isReplayingRef.current) return;
      if (sseConnectedRef.current) {
        // Watch rules rarely change asynchronously; slow 60s sync while SSE pushes live alerts
        if (watchTicks % 3 === 0) {
          refreshWatchState();
        }
        return;
      }
      refreshWatchState();
      refreshAlertFeed();
    }, 20000);

    // 统一所有权轮询：仅在未核验、本地 PiP 活跃、收回过渡或原生桌宠活跃时高频检测；常规无原生桌宠闲置态降至 30s
    let tickCount = 0;
    const petPoll = setInterval(() => {
      tickCount += 1;
      const curOwn = ownershipRef.current;
      const hasLocalPip = Boolean(pipWindowRef.current && !pipWindowRef.current.closed);
      const hasGrantedLocalPip = Boolean(pipGrantedRef.current && hasLocalPip);
      const isRecalling = curOwn.desktopPetRecalling;
      const needsHydration = !curOwn.hydrated;
      const needsProbe = !curOwn.nativePetCapability?.probed;
      const nativeActive = curOwn.desktopPetActive;
      const isHidden = typeof document !== 'undefined' && document.hidden;
      if (isHidden && !hasLocalPip && !isRecalling) return;

      // 客户端租约围栏（仅对已获授权的窗口生效；截止期严格按请求发出时间计算且比服务端 25s TTL 早 7s，杜绝迟到续租越界！）
      if (hasGrantedLocalPip && pipWindowRef.current && isPipLeaseExpired(pipLeaseExpiresAtRef.current, Date.now())) {
        closeSpecificPipWindow(pipWindowRef.current, true);
        return;
      }

      // 空闲无原生桌宠时降频至 30 秒，消除 3 秒一次的无谓轮询；原生/PiP/收回态保持高频响应
      if (!needsHydration && !isRecalling && !hasLocalPip && !nativeActive && tickCount % 30 !== 0) return;
      if (!needsHydration && !isRecalling && !hasLocalPip && nativeActive && tickCount % 5 !== 0) return;
      if (!needsHydration && !isRecalling && hasLocalPip && tickCount % 2 !== 0) return;
      if (needsHydration && tickCount % 2 !== 0) return;

      // 仅对已获后端正式授权的窗口发起 renew，绝不对仍在等待 acquire/pendingHandoff 的候选窗发起 renew！
      if (hasGrantedLocalPip && tickCount % 4 === 0) {
        const curWin = pipWindowRef.current;
        const curWinId = curWin ? pipWindowIdMapRef.current.get(curWin) || '' : '';
        if (curWin && curWinId) {
          const reqSentAt = Date.now();
          api
            .reportPipOwnership({
              action: 'renew',
              active: true,
              tabId: tabIdRef.current,
              windowId: curWinId,
            })
            .then((res) => {
              if (res?.revoked || res?.supersededByNative || !res?.pipActive) {
                if (pipWindowRef.current === curWin) {
                  closeSpecificPipWindow(curWin, true);
                }
                if (res?.supersededByNative) {
                  applyOwnershipSnapshot({
                    owner: 'native',
                    ownerEpoch: res.ownerEpoch,
                    effectiveRevision: res.effectiveRevision,
                    active: true,
                    pipActive: false,
                  });
                }
              } else {
                // 严格按 reqSentAt 与服务端截止时间 - 7s 计算客户端截止期；若迟到响应本身已越期，立刻主动自关！
                if (pipWindowRef.current === curWin && pipGrantedRef.current) {
                  const nextDeadline = computeClientPipLeaseDeadline(reqSentAt, res.leaseExpiresAtMs);
                  pipLeaseExpiresAtRef.current = Math.max(pipLeaseExpiresAtRef.current, nextDeadline);
                  if (isPipLeaseExpired(pipLeaseExpiresAtRef.current, Date.now())) {
                    closeSpecificPipWindow(curWin, true);
                    return;
                  }
                }
                if (typeof res?.ownerEpoch === 'number' && res.ownerEpoch > ownershipRef.current.lastOwnerEpoch) {
                  commitOwnership({
                    ...ownershipRef.current,
                    lastOwnerEpoch: res.ownerEpoch,
                    lastEffectiveRevision: 0,
                  });
                }
              }
            })
            .catch(() => {
              // 续期网络异常绝不延长客户端租约，若租约已到期则立即自关让位
              if (pipWindowRef.current === curWin && pipGrantedRef.current && isPipLeaseExpired(pipLeaseExpiresAtRef.current, Date.now())) {
                closeSpecificPipWindow(curWin, true);
              }
            });
        }
      }
      refreshNativePetStatus(needsHydration || needsProbe);
    }, 1000);

    const onVisibleOrFocus = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      refreshNativePetStatus(!ownershipRef.current.nativePetCapability?.probed);
      if (!isReplayingRef.current) {
        refreshWatchState();
        refreshAlertFeed();
      }
    };
    window.addEventListener('focus', onVisibleOrFocus);
    document.addEventListener('visibilitychange', onVisibleOrFocus);
    return () => {
      alertFeedRevision.current++;
      clearInterval(watchPoll);
      clearInterval(petPoll);
      window.removeEventListener('focus', onVisibleOrFocus);
      document.removeEventListener('visibilitychange', onVisibleOrFocus);
    };
  }, [applyOwnershipSnapshot, closeSpecificPipWindow, commitOwnership, loadState, refreshTicker, refreshWatchState, refreshAlertFeed, refreshNativePetStatus, workspaceEpoch]);

  const prevReplayingRef = useRef(isReplaying);
  useEffect(() => {
    const wasReplaying = prevReplayingRef.current;
    prevReplayingRef.current = isReplaying;
    if (isReplaying) {
      setWatchState(null);
    } else if (wasReplaying) {
      void loadState();
      void refreshWatchState();
      void refreshAlertFeed();
    }
  }, [isReplaying, loadState, refreshAlertFeed, refreshWatchState]);

  useEffect(() => {
    if (isReplaying) {
      setTicker(null);
      setTickerLoading(false);
      return;
    }
    if (mode !== 'ticker') return;
    refreshTicker(false);
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      refreshTicker(true);
    }, 20000);
    return () => clearInterval(id);
  }, [mode, isReplaying, refreshTicker]);

  const saveConfig = useCallback(
    async (patch: Partial<BotConfigWithApproval>, msg?: string) => {
      try {
        const next = await api.saveBotConfig(patch);
        stateLoadRevisionRef.current++;
        setRawBotState(next);
        if (msg) onToast(msg);
      } catch (err: any) {
        onToast(`保存形象与设置失败：${err.message}`);
      }
    },
    [onToast]
  );

  const sendMessage = useCallback(
    async (
      textOverride?: string,
      opts?: { openDockDrawer?: boolean; openFloatingChat?: boolean; attachContext?: boolean }
    ) => {
      const raw = (textOverride ?? inputTextRef.current).trim();
      if (!raw || sending) return;
      const replayActive = isReplayingRef.current;
      const replayDate = asOfDateRef.current;
      const startWsNorm = normWsRoot(getClientWorkspaceRoot());
      const startEpoch = workspaceEpochRef.current;
      const startWsGen = wsSwitchGenRef.current;
      const startSendSeq = ++sendSeqRef.current;
      const isStaleWorkspace = () =>
        !mountedRef.current ||
        sendSeqRef.current !== startSendSeq ||
        workspaceEpochRef.current !== startEpoch ||
        wsSwitchGenRef.current !== startWsGen ||
        normWsRoot(getClientWorkspaceRoot()) !== startWsNorm;
      const isStaleOrReplay = () => isStaleWorkspace() || replayActive !== isReplayingRef.current;

      const structuredApi = typeof botApi.markBotAlertFeedRead === 'function';
      const curPageCtx = pageContextRef.current;
      const context: SlimeBotPageContext | undefined =
        opts?.attachContext || replayActive
          ? {
              ...(opts?.attachContext ? curPageCtx : {}),
              ...(opts?.attachContext
                ? {
                    activeStockSecid:
                      contextPill?.secid || (dismissedContextKey ? undefined : curPageCtx?.activeStockSecid),
                    activeStockName:
                      contextPill?.name || contextPill?.code || (dismissedContextKey ? undefined : curPageCtx?.activeStockName),
                  }
                : {}),
              ...(replayActive ? { isReplaying: true, asOfDate: replayDate || undefined } : {}),
            }
          : undefined;
      let payloadText =
        !structuredApi && opts?.attachContext && contextPill && !raw.includes(contextPill.name || contextPill.code || '___') &&
          !/^(?:变身行情看板|切到行情看板|打开迷你看板|变看板|变回史莱姆|变回团子|收起看板)$/.test(raw)
          ? `[当前查看标的：${contextPill.label}${!replayActive && contextPill.price != null ? `，现价 ${contextPill.price}` : ''}] ${raw}`
          : raw;
      if (replayActive && replayDate && !payloadText.includes(replayDate)) {
        payloadText = `[研究日：${replayDate}] ${payloadText}`;
      }

      setInputText('');
      if (opts?.openDockDrawer) setDockDrawerOpen(true);
      if (opts?.openFloatingChat) {
        setDrawerTab('chat');
        setMode('chat');
      }
      const requestId = !replayActive && typeof globalThis.crypto?.getRandomValues === 'function'
        ? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
        : undefined;
      progressRequest.current = requestId ? { id: requestId, stale: isStaleOrReplay, seq: 0 } : null;
      setChatPhase(null);
      setSending(true);
      try {
        const res = await botApi.sendBotChat(payloadText, provider, context, requestId);
        if (isStaleOrReplay()) return;
        stateLoadRevisionRef.current++;
        setRawBotState(res.state);
        if (res.ticker && !isReplayingRef.current) setTicker(res.ticker);
        if (res.libraryChanged && !isReplayingRef.current) {
          await onLibraryChanged();
          if (isStaleOrReplay()) return;
          const locked = res.state.config.requireApprovalForLibraryMutations !== false;
          onToast(
            locked
              ? `${res.state.config.botName} 已完成授权写入并自动留好原子备份`
              : `${res.state.config.botName} 已在自动写库权限下完成写入并自动留好原子备份`
          );
        }
        if (isStaleOrReplay()) return;
        if (res.message.uiAction === 'show_ticker') {
          setMode('ticker');
          if (!isReplayingRef.current) {
            refreshTicker(true);
          }
        } else if (res.message.uiAction === 'show_slime') {
          setMode('slime');
        }
        if (!isReplayingRef.current) {
          refreshWatchState();
        }
      } catch (err: any) {
        if (isStaleOrReplay()) return;
        onToast(`回复失败：${err.message}`);
      } finally {
        if (!isStaleWorkspace()) {
          progressRequest.current = null;
          setChatPhase(null);
          setSending(false);
        }
      }
    },
    [sending, contextPill, dismissedContextKey, provider, onLibraryChanged, onToast, refreshTicker, refreshWatchState, normWsRoot]
  );

  const approveAction = useCallback(
    async (messageId: string, act: SlimeBotActionCard, viaDiffModal = false) => {
      if (isReplayingRef.current) {
        onToast(`历史回溯态（${asOfDateRef.current || '回溯中'}）下已静默 AI 写库审批与变更执行`);
        return;
      }
      const pinnedWs = String(getClientWorkspaceRoot() || '').trim();
      const startWsNorm = normWsRoot(pinnedWs);
      const startEpoch = workspaceEpochRef.current;
      const startWsGen = wsSwitchGenRef.current;
      const isStaleOrReplay = () =>
        isReplayingRef.current ||
        workspaceEpochRef.current !== startEpoch ||
        wsSwitchGenRef.current !== startWsGen ||
        normWsRoot(getClientWorkspaceRoot()) !== startWsNorm;
      if (viaDiffModal && act.kind === 'library_mutation' && act.action) {
        if (isStaleOrReplay()) return;
        const msgExistsInCurrentWs = Boolean(
          rawBotStateRef.current?.messages?.some((m) => m.id === messageId)
        );
        if (!msgExistsInCurrentWs) {
          onToast('当前对话提案不属于当前工作区，请在新工作区重新发起操作');
          return;
        }
        onRequestMutation(act.action, act.payload, async () => {
          if (isStaleOrReplay()) return;
          await loadState();
        });
        return;
      }
      try {
        const res = await v4Api.approveBotAction({
          messageId,
          actionId: act.id,
          isReplaying: false,
          asOfDate: null,
          ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
        });
        if (isStaleOrReplay()) return;
        stateLoadRevisionRef.current++;
        setRawBotState(res.state);
        if (res.libraryChanged) {
          await onLibraryChanged();
          if (isStaleOrReplay()) return;
        }
        onToast(`已执行：${act.label}`);
      } catch (err: any) {
        if (isStaleOrReplay()) return;
        onToast(`执行失败：${err.message}`);
      }
    },
    [onRequestMutation, loadState, onLibraryChanged, onToast, normWsRoot]
  );

  const undoBackup = useCallback(
    async (backupId?: string | null) => {
      if (isReplayingRef.current) {
        onToast(`历史回溯态（${asOfDateRef.current || '回溯中'}）下已静默快照撤回操作`);
        return;
      }
      const pinnedWs = String(getClientWorkspaceRoot() || '').trim();
      const startWsNorm = normWsRoot(pinnedWs);
      const startEpoch = workspaceEpochRef.current;
      const startWsGen = wsSwitchGenRef.current;
      const isStaleOrReplay = () =>
        isReplayingRef.current ||
        workspaceEpochRef.current !== startEpoch ||
        wsSwitchGenRef.current !== startWsGen ||
        normWsRoot(getClientWorkspaceRoot()) !== startWsNorm;
      try {
        const res = await v4Api.undoBotBackup({
          backupId: backupId || undefined,
          confirm: true,
          isReplaying: false,
          asOfDate: null,
          ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
        });
        if (isStaleOrReplay()) return;
        stateLoadRevisionRef.current++;
        setRawBotState(res.state);
        await onLibraryChanged();
        if (isStaleOrReplay()) return;
        onToast(`已撤回操作，三库已恢复至快照 ${res.restoredFrom}`);
      } catch (err: any) {
        if (isStaleOrReplay()) return;
        onToast(`撤回失败：${err.message}`);
      }
    },
    [onLibraryChanged, onToast, normWsRoot]
  );

  const clearHistory = useCallback(async () => {
    if (isReplayingRef.current) {
      onToast(`历史回溯态（${asOfDateRef.current || '回溯中'}）下禁止清空对话历史，避免污染实时会话与记忆`);
      return;
    }
    const pinnedWs = String(getClientWorkspaceRoot() || '').trim();
    const startWsNorm = normWsRoot(pinnedWs);
    const startEpoch = workspaceEpochRef.current;
    const startWsGen = wsSwitchGenRef.current;
    const isStaleOrReplay = () =>
      isReplayingRef.current ||
      workspaceEpochRef.current !== startEpoch ||
      wsSwitchGenRef.current !== startWsGen ||
      normWsRoot(getClientWorkspaceRoot()) !== startWsNorm;
    try {
      const next = await v4Api.clearBotHistory({
        isReplaying: false,
        ...(pinnedWs ? { workspaceRoot: pinnedWs } : {}),
      });
      if (isStaleOrReplay()) return;
      sendSeqRef.current++;
      progressRequest.current = null;
      setSending(false);
      setChatPhase(null);
      stateLoadRevisionRef.current++;
      setRawBotState(next);
      onToast('已清空会话历史');
    } catch (err: any) {
      if (isStaleOrReplay()) return;
      onToast(err.message);
    }
  }, [onToast, normWsRoot]);

  const closePipWindow = useCallback(() => {
    closeSpecificPipWindow(pipWindowRef.current, true);
  }, [closeSpecificPipWindow]);

  const openPipWindow = useCallback(async (): Promise<boolean> => {
    const dpip = (window as unknown as {
      documentPictureInPicture?: {
        requestWindow: (opts: { width: number; height: number }) => Promise<Window>;
      };
    }).documentPictureInPicture;
    if (!dpip || typeof dpip.requestWindow !== 'function') {
      return false;
    }
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      try {
        pipWindowRef.current.focus();
      } catch {
        // ignore
      }
      return true;
    }
    if (pipOpeningRef.current) return false;
    pipOpeningRef.current = true;
    // 打开外部 PiP 窗前先隐藏网页内挂件，确保新旧窗口绝不短暂并存
    setPipPending(true);
    let openedWin: Window | null = null;
    const windowId = `${tabIdRef.current}-w${++pipWindowSeqRef.current}`;
    try {
      openedWin = await dpip.requestWindow({ width: 232, height: 254 });
      // 若在异步返回前 Provider 已卸载，立即关闭防止孤立空窗泄漏
      if (!mountedRef.current) {
        try {
          openedWin.close();
        } catch {
          // ignore
        }
        return false;
      }
      const win = openedWin;
      pipWindowIdMapRef.current.set(win, windowId);
      // 立即登记窗口引用，确保卸载或二次调用都能安全清理
      if (pipWindowRef.current && pipWindowRef.current !== win && !pipWindowRef.current.closed) {
        closeSpecificPipWindow(pipWindowRef.current, false);
      }
      pipWindowRef.current = win;

      const srcHtml = document.documentElement;
      const dstHtml = win.document.documentElement;
      for (const attr of ['data-theme', 'data-ui-theme', 'data-focus-pro', 'data-density']) {
        const val = srcHtml.getAttribute(attr);
        if (val !== null) dstHtml.setAttribute(attr, val);
      }
      win.document.title = `${botState?.config?.botName || '波波'} · 桌面悬浮伙伴`;
      win.document.body.style.margin = '0';
      win.document.body.style.overflow = 'hidden';

      for (const sheet of Array.from(document.styleSheets)) {
        try {
          if (sheet.href) {
            const link = win.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = sheet.href;
            win.document.head.appendChild(link);
          } else if (sheet.cssRules) {
            const style = win.document.createElement('style');
            style.textContent = Array.from(sheet.cssRules)
              .map((r) => r.cssText)
              .join('\n');
            win.document.head.appendChild(style);
          }
        } catch {
          // ignore cross-origin stylesheet
        }
      }

      // 准备独立挂载容器与暂态校验提示（后端正式授予所有权前绝不渲染桌宠！）
      const pipRoot = win.document.createElement('div');
      pipRoot.id = 'srw-pip-root';
      pipRoot.style.width = '100vw';
      pipRoot.style.height = '100vh';
      win.document.body.appendChild(pipRoot);

      const loadingEl = win.document.createElement('div');
      loadingEl.id = 'srw-pip-loading';
      loadingEl.textContent = '正在校验单宠所有权...';
      loadingEl.style.cssText =
        'height:100vh;display:flex;align-items:center;justify-content:center;font-size:12px;color:#64748b;font-family:sans-serif;';
      pipRoot.appendChild(loadingEl);

      // pagehide 只清理当前这一 windowId 对应的窗口，并携带后端释放后的权威所有权同步给其他标签页
      win.addEventListener('pagehide', () => {
        if (pipWindowRef.current === win) {
          pipWindowRef.current = null;
          pipWindowEpochRef.current = -1;
          pipGrantedRef.current = false;
          pipLeaseExpiresAtRef.current = 0;
          if (mountedRef.current) setPipWindow(null);
        }
        if (releasedPipWinsRef.current.has(win)) return;
        releasedPipWinsRef.current.add(win);
        api
          .reportPipOwnership({
            action: 'release',
            active: false,
            tabId: tabIdRef.current,
            windowId,
          })
          .then((relRes) => {
            const reduced = reduceOwnershipSnapshot(
              ownershipRef.current,
              {
                owner: relRes?.owner,
                ownerEpoch: relRes?.ownerEpoch,
                effectiveRevision: relRes?.effectiveRevision,
                active: relRes?.owner === 'native',
                recalling: Boolean(relRes?.recalling),
                pipActive: Boolean(relRes?.pipActive),
                pipTabId: relRes?.pipTabId ?? null,
                pipWindowId: relRes?.pipWindowId ?? null,
              },
              {
                tabId: tabIdRef.current,
                localPipWindowId: null,
                localPipEpoch: -1,
              }
            );
            commitOwnership(reduced.next);
            const relEpoch =
              typeof relRes?.ownerEpoch === 'number' && Number.isFinite(relRes.ownerEpoch)
                ? relRes.ownerEpoch
                : reduced.next.lastOwnerEpoch;
            broadcastOwnership({
              type: 'pip_close',
              tabId: tabIdRef.current,
              windowId,
              ownerEpoch: relEpoch,
              effectiveRevision: relRes?.effectiveRevision,
              nextOwner: relRes?.owner,
              nextPipActive: relRes?.pipActive,
              nextPipTabId: relRes?.pipTabId ?? null,
              nextPipWindowId: relRes?.pipWindowId ?? null,
              nextRecalling: Boolean(relRes?.recalling),
            });
          })
          .catch(() => {
            // 释放请求失败时不发乐观恢复广播
          });
      });

      // 广播 pip_pending 迫使同浏览器其他标签页在数毫秒内立刻隐藏挂件/释放旧 PiP 并上报后端，完成严格让位交接
      broadcastOwnership({
        type: 'pip_pending',
        tabId: tabIdRef.current,
        windowId,
        ownerEpoch: ownershipRef.current.lastOwnerEpoch,
      });

      // 严格等待后端完成旧网页/旧 PiP 让位确认并正式授予独占所有权；等待期间 pipGrantedRef=false，绝不渲染桌宠也不触发 renew！
      pipGrantedRef.current = false;
      pipLeaseExpiresAtRef.current = 0;
      let acquireRes: Awaited<ReturnType<typeof api.reportPipOwnership>> | null = null;
      let acquireSentAt = Date.now();
      let reservedOnServer = false;
      for (let attempt = 0; attempt < 14; attempt++) {
        if (!mountedRef.current || pipWindowRef.current !== win || win.closed) {
          closeSpecificPipWindow(win, reservedOnServer);
          return false;
        }
        try {
          acquireSentAt = Date.now();
          acquireRes = await api.reportPipOwnership({
            action: 'acquire',
            active: true,
            tabId: tabIdRef.current,
            windowId,
            forceTakeover: true,
          });
        } catch {
          closeSpecificPipWindow(win, reservedOnServer);
          return false;
        }
        if (acquireRes?.pendingHandoff && !acquireRes?.pipActive && !acquireRes?.revoked && !acquireRes?.supersededByNative) {
          reservedOnServer = true;
          loadingEl.textContent = '正在等待其他窗口隐藏挂件...';
          await new Promise((r) => setTimeout(r, 110));
          continue;
        }
        break;
      }

      const initialDeadline = acquireRes ? computeClientPipLeaseDeadline(acquireSentAt, acquireRes.leaseExpiresAtMs) : 0;
      const granted =
        isPipAcquireGranted({
          res: acquireRes,
          windowId,
          mounted: mountedRef.current,
          isCurrentWindow: pipWindowRef.current === win,
          windowClosed: win.closed,
          currentOwnerEpoch: ownershipRef.current.lastOwnerEpoch,
          currentEffectiveRevision: ownershipRef.current.lastEffectiveRevision,
        }) && !isPipLeaseExpired(initialDeadline, Date.now());
      if (!granted) {
        // 若此前已进入 pendingHandoff 占坑或迟到的旧授权已被收回/取代/越期，显式通知后端 release 释放该 windowId 并关闭窗口！
        closeSpecificPipWindow(win, (reservedOnServer || Boolean(acquireRes?.pipActive)) && !acquireRes?.supersededByNative);
        if (acquireRes?.supersededByNative) {
          applyOwnershipSnapshot({
            owner: 'native',
            ownerEpoch: acquireRes.ownerEpoch,
            effectiveRevision: acquireRes.effectiveRevision,
            active: true,
            pipActive: false,
          });
        }
        return false;
      }

      try {
        loadingEl.remove();
      } catch {
        // ignore
      }
      const grantedEpoch =
        typeof acquireRes?.ownerEpoch === 'number' && Number.isFinite(acquireRes.ownerEpoch)
          ? acquireRes.ownerEpoch
          : ownershipRef.current.lastOwnerEpoch;
      pipWindowEpochRef.current = grantedEpoch;
      pipGrantedRef.current = true;
      pipLeaseExpiresAtRef.current = initialDeadline;
      commitOwnership({
        ...ownershipRef.current,
        hydrated: true,
        lastOwnerEpoch: Math.max(ownershipRef.current.lastOwnerEpoch, grantedEpoch),
        lastEffectiveRevision:
          grantedEpoch > ownershipRef.current.lastOwnerEpoch ? 0 : ownershipRef.current.lastEffectiveRevision,
        desktopPetActive: false,
        desktopPetRecalling: false,
        remotePipActive: false,
        remotePipWindowId: null,
      });
      setPipWindow(win);
      setMode('slime');
      broadcastOwnership({
        type: 'pip_open',
        tabId: tabIdRef.current,
        windowId,
        ownerEpoch: grantedEpoch,
      });
      return true;
    } catch {
      if (openedWin) {
        closeSpecificPipWindow(openedWin, false);
      }
      return false;
    } finally {
      pipOpeningRef.current = false;
      if (mountedRef.current) setPipPending(false);
    }
  }, [applyOwnershipSnapshot, botState?.config?.botName, broadcastOwnership, closeSpecificPipWindow, commitOwnership]);

  const recallDesktopPet = useCallback(async () => {
    const hadLocalPip = Boolean(pipWindowRef.current && !pipWindowRef.current.closed);
    if (hadLocalPip) {
      closePipWindow();
    }
    if (ownershipRef.current.remotePipActive) {
      const targetRemoteWinId = ownershipRef.current.remotePipWindowId || undefined;
      try {
        const res = await api.recallDesktopSlimePet(targetRemoteWinId ? { targetWindowId: targetRemoteWinId } : undefined);
        // 严格采用后端返回的真实所有权（若原 PiP 窗口尚未发送 release 确认，保持 remotePipActive=true + recalling=true，绝不提前恢复网页挂件！）
        applyOwnershipSnapshot({
          owner: res?.owner,
          ownerEpoch: res?.ownerEpoch,
          effectiveRevision: res?.effectiveRevision,
          active: Boolean(res?.desktopPetActive),
          recalling: Boolean(res?.recalling),
          pipActive: Boolean(res?.pipActive),
          pipTabId: res?.pipTabId ?? null,
          pipWindowId: res?.pipWindowId ?? null,
        });
        if (res?.staleTarget) {
          onToast(res.message || '目标悬浮窗已失效或已切换模式，已同步最新状态。');
          return;
        }
        broadcastOwnership({
          type: 'pip_recall',
          tabId: tabIdRef.current,
          windowId: targetRemoteWinId,
          ownerEpoch: res?.ownerEpoch ?? ownershipRef.current.lastOwnerEpoch,
        });
        onToast(
          res?.message ||
            (res?.pipActive
              ? '正在收回其他标签页的置顶悬浮窗，关闭确认后将自动恢复网页内显示...'
              : '已收回其他标签页的置顶悬浮窗，伙伴已恢复网页内显示！')
        );
      } catch (err: any) {
        broadcastOwnership({
          type: 'pip_recall',
          tabId: tabIdRef.current,
          windowId: targetRemoteWinId,
          ownerEpoch: ownershipRef.current.lastOwnerEpoch,
        });
        onToast(err?.message || '已下发收回指令，等待悬浮窗关闭确认...');
      }
      return;
    }
    if (ownershipRef.current.desktopPetActive || ownershipRef.current.desktopPetRecalling) {
      try {
        const res = await api.recallDesktopSlimePet();
        // 严格等待原生窗口关闭确认或进程退出后再恢复网页挂件，杜绝收回过渡期双桌宠
        applyOwnershipSnapshot({
          owner: res?.owner,
          ownerEpoch: res?.ownerEpoch,
          effectiveRevision: res?.effectiveRevision,
          active: Boolean(res?.desktopPetActive),
          recalling: Boolean(res?.recalling),
          pipActive: Boolean(res?.pipActive),
        });
        onToast(
          res?.message ||
            (res?.recalling
              ? '正在收回桌面悬浮伙伴，退出确认后将自动恢复网页内显示...'
              : '桌面挂件已退出，已恢复网页内悬浮伙伴显示！')
        );
      } catch (err: any) {
        onToast(err.message);
      }
      return;
    }
    if (hadLocalPip) {
      onToast('已收回系统置顶悬浮窗，伙伴已回到网页右下角！');
    }
  }, [applyOwnershipSnapshot, broadcastOwnership, closePipWindow, commitOwnership, onToast]);

  const launchDesktopPet = useCallback(async () => {
    const curOwn = ownershipRef.current;
    const strategy = decidePopoutStrategy({
      desktopPetActive: curOwn.desktopPetActive,
      desktopPetRecalling: curOwn.desktopPetRecalling,
      desktopPetIsolated: curOwn.desktopPetIsolated,
      nativePetCapability: curOwn.nativePetCapability,
      pipSupported,
    });

    if (strategy === 'block_recalling') {
      onToast('正在收回当前桌面悬浮伙伴，请等待退出确认后再重新移出。');
      return;
    }

    if (strategy === 'wait_probe') {
      refreshNativePetStatus(true);
      onToast('正在探测本地桌面悬浮环境，请稍候片刻再点击。');
      return;
    }

    if (strategy === 'unsupported_non_windows') {
      onToast('当前非 Windows 系统且浏览器不支持 Document PiP，已保留网页内悬浮挂件。');
      return;
    }
    if (strategy === 'unsupported_missing_exe') {
      onToast('未检测到桌面史莱姆团子.exe，且当前浏览器不支持画中画悬浮窗，已保留网页内挂件。');
      return;
    }
    if (strategy === 'unsupported_isolated') {
      onToast('当前后端在隔离终端运行且浏览器不支持画中画悬浮窗，请用「启动工作台.bat」在正常桌面启动。');
      return;
    }

    // 同步画中画入口：在能力未探明或确认不可弹出原生 .exe 时，直接在点击手势内同步调用 requestWindow，零丢失用户激活！
    if (strategy === 'pip_sync') {
      if (!curOwn.nativePetCapability?.probed) {
        refreshNativePetStatus(true);
      }
      const opened = await openPipWindow();
      if (opened) {
        onToast(
          curOwn.nativePetCapability?.reason === 'isolated_desktop' || curOwn.desktopPetIsolated
            ? '已移出为系统置顶悬浮窗并自动隐藏网页挂件！（最小化浏览器依然置顶桌面；如需关闭浏览器也常驻，请用「启动工作台.bat」在正常桌面启动）'
            : '已移出为系统置顶悬浮窗并自动隐藏网页挂件！（最小化浏览器依然置顶桌面）'
        );
        return;
      }
      onToast('未能授予系统置顶悬浮窗所有权（可能已有原生桌宠运行、其他窗口未完成让位或浏览器阻止弹窗），已保留当前状态。');
      return;
    }

    // 原生 Windows 桌宠弹出 / 唤醒：先隐藏网页内挂件并通知后端让位，确保原生窗显窗时绝无瞬态双宠！
    setNativeLaunchPending(true);
    try {
      const res = await api.launchDesktopSlimePet(tabIdRef.current);
      if (res?.launched && res?.desktopPetActive) {
        if (pipWindowRef.current && !pipWindowRef.current.closed) {
          closeSpecificPipWindow(pipWindowRef.current, false);
        }
        applyOwnershipSnapshot({
          owner: 'native',
          ownerEpoch: res.ownerEpoch,
          effectiveRevision: res.effectiveRevision,
          active: true,
          recalling: false,
          isolatedDesktop: false,
          pipActive: false,
          nativePetCapability: res.nativePetCapability,
        });
        setMode('slime');
        broadcastOwnership({
          type: 'native_active',
          tabId: tabIdRef.current,
          ownerEpoch: res.ownerEpoch,
          effectiveRevision: res.effectiveRevision,
        });
        onToast(
          res.message ||
            '已移出到 Windows 桌面悬浮并自动隐藏网页重复挂件！（最小化或关闭浏览器均常驻，底部栏可一键收回）'
        );
        return;
      }
      if (res?.reason === 'recall_in_progress') {
        applyOwnershipSnapshot({
          owner: 'native',
          ownerEpoch: res.ownerEpoch,
          effectiveRevision: res.effectiveRevision,
          active: true,
          recalling: true,
          nativePetCapability: res.nativePetCapability,
        });
        onToast(res.message || '正在收回当前桌面悬浮伙伴，请等待退出确认后再重新移出。');
        return;
      }
      if (res?.isolatedDesktop) {
        // 严格按后端回传的真实所有权更新状态（若用户已手动双击运行原生桌宠，绝不得将其翻回 web 导致双宠！）
        const stillNative = Boolean(res.desktopPetActive);
        applyOwnershipSnapshot({
          owner: res.owner || (stillNative ? 'native' : 'web'),
          ownerEpoch: res.ownerEpoch,
          effectiveRevision: res.effectiveRevision,
          active: stillNative,
          recalling: Boolean(res.recalling),
          isolatedDesktop: true,
          pipActive: Boolean(res.pipActive),
          pipTabId: res.pipTabId ?? null,
          pipWindowId: res.pipWindowId ?? null,
          nativePetCapability: res.nativePetCapability,
        });
        onToast(
          res.message ||
            (stillNative
              ? '当前桌面伙伴已在运行中；因后端在隔离终端无法跨桌面唤醒，请点击右下角托盘图标找回。'
              : '检测到隔离终端桌面，已切换为浏览器画中画模式；请点击「移出桌面」即可一键弹出置顶浮窗！')
        );
        return;
      }
      if (res?.nativePetCapability || typeof res?.ownerEpoch === 'number') {
        applyOwnershipSnapshot({
          owner: res?.owner,
          ownerEpoch: res?.ownerEpoch,
          effectiveRevision: res?.effectiveRevision,
          active: Boolean(res?.desktopPetActive),
          recalling: Boolean(res?.recalling),
          pipActive: Boolean(res?.pipActive),
          pipTabId: res?.pipTabId ?? null,
          pipWindowId: res?.pipWindowId ?? null,
          nativePetCapability: res?.nativePetCapability,
        });
      }
      // 启动超时、实例关闭或未核实显窗就绪时严格保留当前真实所有权，绝不假成功
      onToast(res?.error || res?.message || '未能核实桌面悬浮窗口就绪，已保留当前状态。');
    } catch (err: any) {
      onToast(err?.message || '启动桌面悬浮伙伴失败，已保留当前状态。');
    } finally {
      if (mountedRef.current) setNativeLaunchPending(false);
    }
  }, [
    applyOwnershipSnapshot,
    broadcastOwnership,
    closeSpecificPipWindow,
    onToast,
    openPipWindow,
    pipSupported,
    refreshNativePetStatus,
  ]);

  const addPriceAlertQuick = useCallback(
    async (params: {
      secid: string;
      name: string;
      price: number;
      condition?: 'price_above' | 'price_below';
      note?: string;
    }) => {
      if (isReplayingRef.current) {
        onToast(`历史回溯态（${asOfDateRef.current || '回溯中'}）下已静默价格预警创建，请退出回溯后再试`);
        return;
      }
      try {
        const ws = await api.mutateBotWatchAlert({
          query: params.secid,
          secid: params.secid,
          stockName: params.name,
          condition: params.condition || 'price_above',
          threshold: Number(params.price.toFixed(2)),
          note: params.note || `图表快捷价格预警 (${params.price.toFixed(2)})`,
        });
        setWatchState(ws);
        onToast(`已为 ${params.name} 设定 Bot 价格预警：${params.condition === 'price_below' ? '跌破' : '突破'} ${params.price.toFixed(2)}`);
      } catch (err: any) {
        onToast(`设定价格预警失败：${err.message}`);
      }
    },
    [onToast]
  );

  const deleteWatchAlertQuick = useCallback(
    async (id: string) => {
      if (isReplayingRef.current) {
        onToast(`历史回溯态（${asOfDateRef.current || '回溯中'}）下已静默价格预警变更，请退出回溯后再试`);
        return;
      }
      try {
        const ws = await api.mutateBotWatchAlert({ action: 'delete', id });
        setWatchState(ws);
        onToast('已移除图表价格预警线');
      } catch (err: any) {
        onToast(err.message);
      }
    },
    [onToast]
  );

  // Keep 20s ticker updates isolated in MarketTickerContext so standard core consumers
  // (StockFullscreenModal, MultiChartTile, TerminalStatusBar, BotBottomDock, etc.) do not re-render.
  // Only mirror ticker into core when a local Document PiP window is open (legacy BotPipWindow compat).
  const pipTicker = pipWindow ? ticker : null;
  const pipTickerLoading = pipWindow ? tickerLoading : false;

  const coreContextValue = useMemo<SlimeBotCoreContextValue>(
    () => ({
      mode,
      setMode,
      drawerTab,
      setDrawerTab,
      workspaceEpoch,
      dockDrawerOpen,
      setDockDrawerOpen,
      botState,
      setBotState: setRawBotState,
      ticker: pipTicker,
      tickerLoading: pipTickerLoading,
      watchState,
      setWatchState,
      setInputText,
      sending,
      chatPhase,
      provider,
      setProvider,
      contextPill,
      setContextPill,
      dismissedContextKey,
      dismissContextPill,
      loadState,
      refreshTicker,
      refreshWatchState,
      saveConfig,
      updateAlertFeed,
      sendMessage,
      approveAction,
      undoBackup,
      clearHistory,
      petStatusHydrated,
      desktopPetActive,
      desktopPetRecalling,
      desktopPetIsolated,
      nativePetCapability,
      nativeCapabilityReady,
      pipWindow,
      pipSupported,
      externalFloatingActive,
      launchDesktopPet,
      openPipWindow,
      closePipWindow,
      recallDesktopPet,
      addPriceAlertQuick,
      deleteWatchAlertQuick,
    }),
    [
      mode,
      drawerTab,
      workspaceEpoch,
      dockDrawerOpen,
      botState,
      pipTicker,
      pipTickerLoading,
      watchState,
      sending,
      chatPhase,
      provider,
      contextPill,
      dismissedContextKey,
      dismissContextPill,
      loadState,
      refreshTicker,
      refreshWatchState,
      saveConfig,
      updateAlertFeed,
      sendMessage,
      approveAction,
      undoBackup,
      clearHistory,
      petStatusHydrated,
      desktopPetActive,
      desktopPetRecalling,
      desktopPetIsolated,
      nativePetCapability,
      nativeCapabilityReady,
      pipWindow,
      pipSupported,
      externalFloatingActive,
      launchDesktopPet,
      openPipWindow,
      closePipWindow,
      recallDesktopPet,
      addPriceAlertQuick,
      deleteWatchAlertQuick,
    ]
  );

  const marketTickerValue = useMemo<MarketTickerContextValue>(
    () => ({ ticker, tickerLoading, refreshTicker }),
    [ticker, tickerLoading, refreshTicker]
  );

  const inputContextValue = useMemo<SlimeBotInputContextValue>(
    () => ({ inputText, setInputText }),
    [inputText]
  );

  return (
    <SlimeBotCoreContext.Provider value={coreContextValue}>
      <MarketTickerContext.Provider value={marketTickerValue}>
        <SlimeBotInputContext.Provider value={inputContextValue}>
          {children}
        </SlimeBotInputContext.Provider>
      </MarketTickerContext.Provider>
    </SlimeBotCoreContext.Provider>
  );
};

export function useSlimeBotCore(): SlimeBotCoreContextValue {
  const ctx = useContext(SlimeBotCoreContext);
  if (!ctx) throw new Error('useSlimeBotCore must be used within SlimeBotProvider');
  return ctx;
}

export function useMarketTicker(): MarketTickerContextValue {
  const ctx = useContext(MarketTickerContext);
  if (!ctx) throw new Error('useMarketTicker must be used within SlimeBotProvider');
  return ctx;
}

export function useSlimeBotInput(): SlimeBotInputContextValue {
  const ctx = useContext(SlimeBotInputContext);
  if (!ctx) throw new Error('useSlimeBotInput must be used within SlimeBotProvider');
  return ctx;
}

export function useSlimeBot(): SlimeBotContextValue {
  const core = useSlimeBotCore();
  const marketTicker = useMarketTicker();
  const input = useSlimeBotInput();
  return useMemo(
    () => ({
      ...core,
      ticker: marketTicker.ticker,
      tickerLoading: marketTicker.tickerLoading,
      refreshTicker: marketTicker.refreshTicker,
      inputText: input.inputText,
    }),
    [core, marketTicker.ticker, marketTicker.tickerLoading, marketTicker.refreshTicker, input.inputText]
  );
}
