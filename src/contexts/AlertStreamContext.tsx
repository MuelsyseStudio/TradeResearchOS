import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { sanitizeDisplayTextV4, v4Api } from '../api-v4';
import { useReplay } from './ReplayContext';
import { useEventStreamStatus, useSseEvent } from './EventStreamContext';
import type { AlertTriggerRecord } from '../types-v4';

export interface AlertStreamPreferences {
  desktopNotifyEnabled: boolean;
  soundEnabled: boolean;
  doNotDisturb: boolean;
  autoOpenDrawerOnTrigger: boolean;
}

export interface AlertStreamContextValue {
  items: AlertTriggerRecord[];
  total: number;
  hasMore: boolean;
  unreadCount: number;
  drawerOpen: boolean;
  drawerPinned: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  prefs: AlertStreamPreferences;
  permissionState: NotificationPermission | 'unsupported';
  setDrawerOpen: (open: boolean | ((v: boolean) => boolean)) => void;
  setDrawerPinned: (pinned: boolean) => void;
  updatePrefs: (patch: Partial<AlertStreamPreferences>) => void;
  requestDesktopPermission: () => Promise<NotificationPermission | 'unsupported'>;
  refreshStream: () => Promise<void>;
  loadMoreStream: () => Promise<void>;
  markRead: (ids?: string[]) => Promise<void>;
}

const PREFS_STORAGE_KEY = 'srw-alert-stream-prefs-v1';
const PIN_STORAGE_KEY = 'srw-alert-stream-pinned-v1';

const DEFAULT_PREFS: AlertStreamPreferences = {
  desktopNotifyEnabled: true,
  soundEnabled: false,
  doNotDisturb: false,
  autoOpenDrawerOnTrigger: true,
};

function loadPrefs(): AlertStreamPreferences {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_PREFS;
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw);
    return {
      desktopNotifyEnabled: parsed?.desktopNotifyEnabled !== false,
      soundEnabled: Boolean(parsed?.soundEnabled),
      doNotDisturb: Boolean(parsed?.doNotDisturb),
      autoOpenDrawerOnTrigger: parsed?.autoOpenDrawerOnTrigger !== false,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function loadPinned(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(PIN_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function getCurrentNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission || 'default';
}

function playGentleAlertTone(): void {
  try {
    if (typeof window === 'undefined') return;
    const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.24);
    osc.onended = () => {
      try {
        ctx.close?.();
      } catch {
        // ignore
      }
    };
  } catch {
    // ignore Web Audio restrictions
  }
}

function formatTriggerPctText(pct: number | null | undefined): string {
  if (pct == null || !Number.isFinite(pct)) return '—';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
}

const AlertStreamContext = createContext<AlertStreamContextValue | null>(null);

const POLL_LIMIT = 200;

function parseAlertTimestampMs(raw: string | null | undefined): number | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export interface AlertStreamProviderProps {
  children: React.ReactNode;
  onNavigateToSignal?: (record: AlertTriggerRecord) => void;
}

export const AlertStreamProvider: React.FC<AlertStreamProviderProps> = ({
  children,
  onNavigateToSignal,
}) => {
  const { isReplaying } = useReplay();
  const { connected: sseConnected } = useEventStreamStatus();
  const sseConnectedRef = useRef<boolean>(sseConnected);
  sseConnectedRef.current = sseConnected;
  const [items, setItems] = useState<AlertTriggerRecord[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerPinned, setDrawerPinnedState] = useState<boolean>(() => loadPinned());
  const [loading, setLoading] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<AlertStreamPreferences>(() => loadPrefs());
  const [permissionState, setPermissionState] = useState<NotificationPermission | 'unsupported'>(() =>
    getCurrentNotificationPermission()
  );

  const mountedRef = useRef<boolean>(true);
  const isReplayingRef = useRef<boolean>(isReplaying);
  isReplayingRef.current = isReplaying;
  const prefsRef = useRef<AlertStreamPreferences>(prefs);
  prefsRef.current = prefs;
  const onNavigateRef = useRef(onNavigateToSignal);
  onNavigateRef.current = onNavigateToSignal;
  const itemsRef = useRef<AlertTriggerRecord[]>(items);
  itemsRef.current = items;

  const seededRef = useRef<boolean>(false);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const pendingBootAlertsRef = useRef<AlertTriggerRecord[]>([]);
  const maxItemsCapRef = useRef<number>(Math.max(POLL_LIMIT, 200));
  const latestSeenBarTimeRef = useRef<string | null>(null);
  const seedFloorTriggeredAtMsRef = useRef<number | null>(null);
  const reqSeqRef = useRef<number>(0);
  const inFlightRef = useRef<boolean>(false);
  const loadingMoreInFlightRef = useRef<boolean>(false);

  const setDrawerPinned = useCallback((pinned: boolean) => {
    setDrawerPinnedState(pinned);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(PIN_STORAGE_KEY, pinned ? '1' : '0');
      }
    } catch {
      // ignore
    }
  }, []);

  const updatePrefs = useCallback((patch: Partial<AlertStreamPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
        }
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const requestDesktopPermission = useCallback(async (): Promise<NotificationPermission | 'unsupported'> => {
    if (typeof window === 'undefined' || typeof Notification === 'undefined') {
      setPermissionState('unsupported');
      return 'unsupported';
    }
    try {
      const perm = await Notification.requestPermission();
      setPermissionState(perm);
      return perm;
    } catch {
      const fallback = getCurrentNotificationPermission();
      setPermissionState(fallback);
      return fallback;
    }
  }, []);

  const markRead = useCallback(async (ids?: string[]) => {
    const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : undefined;
    if (cleanIds && cleanIds.length === 0) return;
    try {
      const res = await v4Api.markSignalsRead(cleanIds ? { ids: cleanIds } : { all: true });
      if (!mountedRef.current) return;
      const idSet = cleanIds ? new Set(cleanIds) : null;
      setItems((prev) =>
        prev.map((item) => (!idSet || idSet.has(item.id) ? { ...item, read: true } : item))
      );
      if (typeof res?.unreadCount === 'number') {
        setUnreadCount(Math.max(0, res.unreadCount));
      } else {
        setUnreadCount((prev) => (idSet ? Math.max(0, prev - idSet.size) : 0));
      }
    } catch (err: any) {
      if (mountedRef.current) {
        setError(sanitizeDisplayTextV4(err?.message || '标记已读失败'));
      }
    }
  }, []);

  const refreshStream = useCallback(async () => {
    if (isReplayingRef.current) return;
    if (inFlightRef.current) return;
    const reqSeq = ++reqSeqRef.current;
    inFlightRef.current = true;
    setLoading(true);
    try {
      const res = await v4Api.getSignalStream({ limit: POLL_LIMIT });
      if (!mountedRef.current || isReplayingRef.current || reqSeq !== reqSeqRef.current) return;
      const nextItems = Array.isArray(res?.items) ? res.items : [];
      const nextUnread =
        typeof res?.unreadCount === 'number'
          ? Math.max(0, res.unreadCount)
          : nextItems.filter((it) => !it.read).length;

      const cap = Math.max(maxItemsCapRef.current, POLL_LIMIT, 200);
      const prevLoaded = itemsRef.current;
      const nextIdSet = new Set(nextItems.map((it) => it?.id).filter(Boolean));
      let mergedItems: AlertTriggerRecord[];

      if (!seededRef.current) {
        // Preserve any early SSE `alert_new` items that arrived while the initial fetch was in flight
        const earlyMap = new Map<string, AlertTriggerRecord>();
        for (const it of [...pendingBootAlertsRef.current, ...prevLoaded]) {
          if (it?.id && !nextIdSet.has(it.id) && !earlyMap.has(it.id)) {
            earlyMap.set(it.id, it);
          }
        }
        const earlyOnly = Array.from(earlyMap.values());
        mergedItems = (earlyOnly.length > 0 ? [...earlyOnly, ...nextItems] : nextItems).slice(0, cap);
      } else {
        const topServerMs = nextItems.length
          ? parseAlertTimestampMs(nextItems[0]?.triggeredAt || nextItems[0]?.barTime)
          : null;
        const newerSse: AlertTriggerRecord[] = [];
        const preservedOlder: AlertTriggerRecord[] = [];
        for (const it of prevLoaded) {
          if (!it?.id || nextIdSet.has(it.id)) continue;
          const itMs = parseAlertTimestampMs(it.triggeredAt || it.barTime);
          if (topServerMs != null && itMs != null && itMs >= topServerMs) {
            newerSse.push(it);
          } else {
            preservedOlder.push(it);
          }
        }
        mergedItems = [...newerSse, ...nextItems, ...preservedOlder].slice(0, cap);
      }

      const nextUnreadComputed = !seededRef.current
        ? Math.max(
            nextUnread,
            mergedItems.filter((it) => !it.read).length
          )
        : nextUnread;
      const nextTotal =
        typeof res?.total === 'number' && Number.isFinite(res.total)
          ? Math.max(res.total, mergedItems.length)
          : mergedItems.length;
      const nextHasMore =
        mergedItems.length > nextItems.length
          ? mergedItems.length < nextTotal
          : typeof res?.hasMore === 'boolean'
          ? res.hasMore
          : mergedItems.length < nextTotal;

      setItems(mergedItems);
      setTotal(nextTotal);
      setHasMore(nextHasMore);
      setUnreadCount(nextUnreadComputed);
      setError(res?.error ? sanitizeDisplayTextV4(res.error) : null);

      if (!seededRef.current) {
        let minSeedMs: number | null = null;
        let maxBarTime: string | null = latestSeenBarTimeRef.current;
        for (const it of nextItems) {
          if (it?.id) seenIdsRef.current.add(it.id);
          const recBarTime = String(it?.barTime || it?.triggeredAt || '').trim();
          if (recBarTime && (!maxBarTime || recBarTime > maxBarTime)) {
            maxBarTime = recBarTime;
          }
          const recMs = parseAlertTimestampMs(it?.triggeredAt || it?.barTime);
          if (recMs != null && (minSeedMs == null || recMs < minSeedMs)) {
            minSeedMs = recMs;
          }
        }
        const earlyPending = pendingBootAlertsRef.current;
        pendingBootAlertsRef.current = [];
        const bootFreshMap = new Map<string, AlertTriggerRecord>();
        for (const it of earlyPending) {
          if (!it?.id) continue;
          const recBarTime = String(it.barTime || it.triggeredAt || '').trim();
          if (recBarTime && (!maxBarTime || recBarTime > maxBarTime)) {
            maxBarTime = recBarTime;
          }
          seenIdsRef.current.add(it.id);
          if (!it.read && !bootFreshMap.has(it.id)) {
            bootFreshMap.set(it.id, it);
          }
        }
        latestSeenBarTimeRef.current = maxBarTime;
        seedFloorTriggeredAtMsRef.current = minSeedMs;
        seededRef.current = true;
        const bootFreshUnread = Array.from(bootFreshMap.values());
        if (bootFreshUnread.length > 0 && !isReplayingRef.current) {
          const curPrefs = prefsRef.current;
          if (curPrefs.autoOpenDrawerOnTrigger && !curPrefs.doNotDisturb) {
            setDrawerOpen(true);
          }
          if (curPrefs.soundEnabled && !curPrefs.doNotDisturb) {
            playGentleAlertTone();
          }
          if (
            curPrefs.desktopNotifyEnabled &&
            !curPrefs.doNotDisturb &&
            typeof window !== 'undefined' &&
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted'
          ) {
            for (const rec of bootFreshUnread.slice(0, 3)) {
              try {
                const title = `${rec.name || rec.code} (${rec.code}) · ${rec.signalLabel}`;
                const body = `${rec.timeframe} · ${rec.barMode === 'realtime' ? '实时K' : '收盘K'} · 现价 ${
                  rec.triggerPrice != null ? rec.triggerPrice.toFixed(2) : '—'
                } (${formatTriggerPctText(rec.triggerPct)})`;
                const notif = new Notification(title, { body, tag: rec.id });
                notif.onclick = () => {
                  try {
                    window.focus();
                  } catch {
                    // ignore
                  }
                  onNavigateRef.current?.(rec);
                  void markRead([rec.id]);
                  try {
                    notif.close();
                  } catch {
                    // ignore
                  }
                };
              } catch {
                // ignore browser notification failures
              }
            }
          }
        }
        return;
      }

      const freshUnread: AlertTriggerRecord[] = [];
      for (const it of nextItems) {
        if (!it?.id) continue;
        const recBarTime = String(it.barTime || it.triggeredAt || '').trim();
        if (recBarTime && (!latestSeenBarTimeRef.current || recBarTime > latestSeenBarTimeRef.current)) {
          latestSeenBarTimeRef.current = recBarTime;
        }
        if (!seenIdsRef.current.has(it.id)) {
          seenIdsRef.current.add(it.id);
          const recMs = parseAlertTimestampMs(it.triggeredAt || it.barTime);
          const isOlderThanSeedWindow =
            seedFloorTriggeredAtMsRef.current != null &&
            recMs != null &&
            recMs < seedFloorTriggeredAtMsRef.current;
          if (!it.read && !isOlderThanSeedWindow) {
            freshUnread.push(it);
          }
        }
      }

      if (freshUnread.length > 0 && !isReplayingRef.current) {
        const curPrefs = prefsRef.current;
        if (curPrefs.autoOpenDrawerOnTrigger && !curPrefs.doNotDisturb) {
          setDrawerOpen(true);
        }
        if (curPrefs.soundEnabled && !curPrefs.doNotDisturb) {
          playGentleAlertTone();
        }
        if (
          curPrefs.desktopNotifyEnabled &&
          !curPrefs.doNotDisturb &&
          typeof window !== 'undefined' &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          for (const rec of freshUnread.slice(0, 3)) {
            try {
              const title = `${rec.name || rec.code} (${rec.code}) · ${rec.signalLabel}`;
              const body = `${rec.timeframe} · ${rec.barMode === 'realtime' ? '实时K' : '收盘K'} · 现价 ${
                rec.triggerPrice != null ? rec.triggerPrice.toFixed(2) : '—'
              } (${formatTriggerPctText(rec.triggerPct)})`;
              const notif = new Notification(title, {
                body,
                tag: rec.id,
              });
              notif.onclick = () => {
                try {
                  window.focus();
                } catch {
                  // ignore
                }
                onNavigateRef.current?.(rec);
                void markRead([rec.id]);
                try {
                  notif.close();
                } catch {
                  // ignore
                }
              };
            } catch {
              // ignore browser notification failures
            }
          }
        }
      }
    } catch (err: any) {
      if (!mountedRef.current || isReplayingRef.current || reqSeq !== reqSeqRef.current) return;
      if (err?.status === 404) {
        setError(null);
      } else {
        setError(sanitizeDisplayTextV4(err?.message || '拉取预警信号流失败'));
      }
    } finally {
      if (reqSeq === reqSeqRef.current) {
        inFlightRef.current = false;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, [markRead]);

  const loadMoreStream = useCallback(async () => {
    if (isReplayingRef.current) return;
    if (loadingMoreInFlightRef.current) return;
    const reqSeq = reqSeqRef.current;
    const offset = itemsRef.current.length;
    loadingMoreInFlightRef.current = true;
    setLoadingMore(true);
    try {
      const res = await v4Api.getSignalStream({ offset, limit: 80 });
      if (!mountedRef.current || isReplayingRef.current || reqSeq !== reqSeqRef.current) return;
      const pageItems = Array.isArray(res?.items) ? res.items : [];
      for (const it of pageItems) {
        if (it?.id) seenIdsRef.current.add(it.id);
      }
      const prev = itemsRef.current;
      const prevSeen = new Set(prev.map((x) => x.id));
      const extra = pageItems.filter((x) => x?.id && !prevSeen.has(x.id));
      const merged = [...prev, ...extra];
      const nextTotal =
        typeof res?.total === 'number' && Number.isFinite(res.total)
          ? Math.max(res.total, merged.length)
          : merged.length;
      const nextHasMore =
        pageItems.length > 0 &&
        (typeof res?.hasMore === 'boolean' ? res.hasMore : offset + pageItems.length < nextTotal);

      const nextCap = Math.min(1000, Math.max(maxItemsCapRef.current, merged.length, POLL_LIMIT, 200));
      maxItemsCapRef.current = nextCap;

      setItems((cur) => {
        const curSeen = new Set(cur.map((x) => x.id));
        const curExtra = pageItems.filter((x) => x?.id && !curSeen.has(x.id));
        const nextList = curExtra.length > 0 ? [...cur, ...curExtra] : cur;
        return nextList.length > nextCap ? nextList.slice(0, nextCap) : nextList;
      });
      setTotal((prevTotal) => Math.max(prevTotal, nextTotal));
      setHasMore(nextHasMore);
      if (typeof res?.unreadCount === 'number') {
        setUnreadCount(Math.max(0, res.unreadCount));
      }
    } catch (err: any) {
      if (!mountedRef.current || isReplayingRef.current || reqSeq !== reqSeqRef.current) return;
      if (err?.status !== 404) {
        setError(sanitizeDisplayTextV4(err?.message || '加载更多历史流水失败'));
      }
    } finally {
      loadingMoreInFlightRef.current = false;
      if (mountedRef.current) setLoadingMore(false);
    }
  }, []);

  const notifyFreshAlerts = useCallback(
    (freshUnread: AlertTriggerRecord[]) => {
      if (freshUnread.length === 0 || isReplayingRef.current) return;
      const curPrefs = prefsRef.current;
      if (curPrefs.autoOpenDrawerOnTrigger && !curPrefs.doNotDisturb) {
        setDrawerOpen(true);
      }
      if (curPrefs.soundEnabled && !curPrefs.doNotDisturb) {
        playGentleAlertTone();
      }
      if (
        curPrefs.desktopNotifyEnabled &&
        !curPrefs.doNotDisturb &&
        typeof window !== 'undefined' &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        for (const rec of freshUnread.slice(0, 3)) {
          try {
            const title = `${rec.name || rec.code} (${rec.code}) · ${rec.signalLabel}`;
            const body = `${rec.timeframe} · ${rec.barMode === 'realtime' ? '实时K' : '收盘K'} · 现价 ${
              rec.triggerPrice != null ? rec.triggerPrice.toFixed(2) : '—'
            } (${formatTriggerPctText(rec.triggerPct)})`;
            const notif = new Notification(title, {
              body,
              tag: rec.id,
            });
            notif.onclick = () => {
              try {
                window.focus();
              } catch {
                // ignore
              }
              onNavigateRef.current?.(rec);
              void markRead([rec.id]);
              try {
                notif.close();
              } catch {
                // ignore
              }
            };
          } catch {
            // ignore browser notification failures
          }
        }
      }
    },
    [markRead]
  );

  // Real-time incremental SSE push replacing 15s 200-alert redownload
  useSseEvent(
    'alert_new',
    (payload) => {
      if (!mountedRef.current || isReplayingRef.current) return;
      const incoming = Array.isArray(payload?.items) ? payload.items.filter((x) => x && x.id) : [];
      if (incoming.length > 0) {
        const cap = Math.max(maxItemsCapRef.current, POLL_LIMIT, 200);
        const incomingIds = new Set(incoming.map((x) => x.id));
        setItems((prev) => {
          const rest = prev.filter((x) => x?.id && !incomingIds.has(x.id));
          return [...incoming, ...rest].slice(0, cap);
        });
        if (!seededRef.current) {
          const existingPendingIds = new Set(pendingBootAlertsRef.current.map((x) => x.id));
          const freshBoot = incoming.filter((x) => !existingPendingIds.has(x.id));
          pendingBootAlertsRef.current = [...freshBoot, ...pendingBootAlertsRef.current].slice(0, cap);
        } else {
          const freshUnread: AlertTriggerRecord[] = [];
          for (const it of incoming) {
            const recBarTime = String(it.barTime || it.triggeredAt || '').trim();
            if (recBarTime && (!latestSeenBarTimeRef.current || recBarTime > latestSeenBarTimeRef.current)) {
              latestSeenBarTimeRef.current = recBarTime;
            }
            if (!seenIdsRef.current.has(it.id)) {
              seenIdsRef.current.add(it.id);
              if (!it.read) freshUnread.push(it);
            }
          }
          if (freshUnread.length > 0) {
            notifyFreshAlerts(freshUnread);
          }
        }
      }
      if (typeof payload?.unreadCount === 'number' && Number.isFinite(payload.unreadCount)) {
        setUnreadCount(Math.max(0, payload.unreadCount));
      }
      if (typeof payload?.total === 'number' && Number.isFinite(payload.total)) {
        setTotal((prev) => Math.max(prev, payload.total));
      }
    },
    !isReplaying
  );

  useSseEvent(
    'resync_required',
    () => {
      if (!mountedRef.current || isReplayingRef.current) return;
      void refreshStream();
    },
    !isReplaying
  );

  // Initial load + fallback polling ONLY when SSE is down (paused in replay or hidden tab)
  useEffect(() => {
    mountedRef.current = true;
    if (isReplaying) {
      reqSeqRef.current += 1;
      inFlightRef.current = false;
      loadingMoreInFlightRef.current = false;
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    void refreshStream();
    if (sseConnected) return;
    const timer = window.setInterval(() => {
      if (isReplayingRef.current || sseConnectedRef.current) return;
      if (typeof document === 'undefined' || !document.hidden) {
        void refreshStream();
      }
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, [isReplaying, sseConnected, refreshStream]);

  // Reset on workspace switch & cleanup unmount
  useEffect(() => {
    mountedRef.current = true;
    const onWorkspaceSwitched = () => {
      reqSeqRef.current += 1;
      inFlightRef.current = false;
      loadingMoreInFlightRef.current = false;
      seededRef.current = false;
      seenIdsRef.current.clear();
      pendingBootAlertsRef.current = [];
      maxItemsCapRef.current = Math.max(POLL_LIMIT, 200);
      latestSeenBarTimeRef.current = null;
      seedFloorTriggeredAtMsRef.current = null;
      setItems([]);
      setTotal(0);
      setHasMore(false);
      setLoadingMore(false);
      setUnreadCount(0);
      setError(null);
      if (!isReplayingRef.current) {
        void refreshStream();
      }
    };
    const onToggleDrawer = () => {
      setDrawerOpen((v) => !v);
    };
    window.addEventListener('srw:workspace-switched', onWorkspaceSwitched);
    window.addEventListener('srw:toggle-signal-drawer', onToggleDrawer);
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      window.removeEventListener('srw:workspace-switched', onWorkspaceSwitched);
      window.removeEventListener('srw:toggle-signal-drawer', onToggleDrawer);
    };
  }, [refreshStream]);

  // Sync unread badge & drawer open state to TerminalStatusBar
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('srw:signal-unread-updated', {
        detail: { unreadCount: isReplaying ? 0 : unreadCount },
      })
    );
  }, [unreadCount, isReplaying]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('srw:signal-drawer-state', {
        detail: { open: drawerOpen },
      })
    );
  }, [drawerOpen]);

  // Sync Notification permission if changed externally
  useEffect(() => {
    if (!drawerOpen) return;
    setPermissionState(getCurrentNotificationPermission());
  }, [drawerOpen]);

  const value = useMemo<AlertStreamContextValue>(
    () => ({
      items,
      total,
      hasMore,
      unreadCount,
      drawerOpen,
      drawerPinned,
      loading,
      loadingMore,
      error,
      prefs,
      permissionState,
      setDrawerOpen,
      setDrawerPinned,
      updatePrefs,
      requestDesktopPermission,
      refreshStream,
      loadMoreStream,
      markRead,
    }),
    [
      items,
      total,
      hasMore,
      unreadCount,
      drawerOpen,
      drawerPinned,
      loading,
      loadingMore,
      error,
      prefs,
      permissionState,
      setDrawerPinned,
      updatePrefs,
      requestDesktopPermission,
      refreshStream,
      loadMoreStream,
      markRead,
    ]
  );

  return <AlertStreamContext.Provider value={value}>{children}</AlertStreamContext.Provider>;
};

export function useAlertStream(): AlertStreamContextValue {
  const ctx = useContext(AlertStreamContext);
  if (!ctx) {
    return {
      items: [],
      total: 0,
      hasMore: false,
      unreadCount: 0,
      drawerOpen: false,
      drawerPinned: false,
      loading: false,
      loadingMore: false,
      error: null,
      prefs: DEFAULT_PREFS,
      permissionState: getCurrentNotificationPermission(),
      setDrawerOpen: () => {},
      setDrawerPinned: () => {},
      updatePrefs: () => {},
      requestDesktopPermission: async () => getCurrentNotificationPermission(),
      refreshStream: async () => {},
      loadMoreStream: async () => {},
      markRead: async () => {},
    };
  }
  return ctx;
}
