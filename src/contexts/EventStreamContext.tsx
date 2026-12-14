import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { getClientWorkspaceRoot } from '../api';
import { useReplay } from './ReplayContext';
import type { BackgroundJobSummary } from '../types';
import type { AlertTriggerRecord } from '../types-v4';

export type SseEventType =
  | 'connected'
  | 'job_update'
  | 'alert_new'
  | 'pipeline_update'
  | 'workspace_epoch'
  | 'bot_alert'
  | 'bot_progress'
  | 'ticker_update'
  | 'resync_required';

export interface SseConnectedPayload {
  type?: 'connected';
  seq?: number;
  workspaceEpoch?: number;
  ts?: number | string;
}

export interface SseJobUpdatePayload {
  type: 'job_update';
  seq?: number;
  ts?: number | string;
  job: BackgroundJobSummary & {
    meta?: Record<string, any>;
    result?: any;
  };
  activeCount?: number;
}

export interface SseAlertNewPayload {
  type: 'alert_new';
  seq?: number;
  ts?: number | string;
  items: AlertTriggerRecord[];
  unreadCount: number;
  total: number;
}

export interface SsePipelineUpdatePayload {
  type: 'pipeline_update';
  seq?: number;
  ts?: number | string;
  summary: {
    activeJobCount?: number;
    unreadAlertCount?: number;
    unreadBotAlerts?: number;
    intelPendingCount?: number;
    techAlertCount?: number;
    techHighSeverityCount?: number;
    workspaceEpoch?: number;
  };
}

export interface SseWorkspaceEpochPayload {
  type: 'workspace_epoch';
  seq?: number;
  ts?: number | string;
  epoch: number;
  reason?: string;
  targetKinds?: string[];
}

export interface SseBotAlertPayload {
  type: 'bot_alert';
  seq?: number;
  ts?: number | string;
  unreadCount: number;
  latestAlerts?: any[];
}

export interface SseTickerUpdatePayload {
  type: 'ticker_update';
  seq?: number;
  ts?: number | string;
  data: any;
  updatedAt?: string;
}

export interface SseResyncRequiredPayload {
  type?: 'resync_required';
  seq?: number;
  workspaceEpoch?: number;
  reason?: string;
  ts?: number | string;
}

export interface SseEventPayloadMap {
  connected: SseConnectedPayload;
  job_update: SseJobUpdatePayload;
  alert_new: SseAlertNewPayload;
  pipeline_update: SsePipelineUpdatePayload;
  workspace_epoch: SseWorkspaceEpochPayload;
  bot_alert: SseBotAlertPayload;
  bot_progress: {
    type: 'bot_progress';
    requestId: string;
    phase: 'draft' | 'evidence' | 'crosscheck' | 'review' | 'lookup' | 'repair';
    seq?: number;
  };
  ticker_update: SseTickerUpdatePayload;
  resync_required: SseResyncRequiredPayload;
}

export type SseEventHandler<K extends SseEventType = SseEventType> = (payload: SseEventPayloadMap[K]) => void;

interface EventStreamActionsValue {
  subscribe: <K extends SseEventType>(eventType: K, handler: SseEventHandler<K>) => () => void;
  isConnectedNow: () => boolean;
  getLastEventAt: () => number | null;
}

interface EventStreamStatusValue {
  connected: boolean;
  serverWorkspaceEpoch: number | null;
}

const EventStreamActionsContext = createContext<EventStreamActionsValue | null>(null);
const EventStreamStatusContext = createContext<EventStreamStatusValue>({
  connected: false,
  serverWorkspaceEpoch: null,
});

const ALL_SSE_EVENT_TYPES: SseEventType[] = [
  'connected',
  'job_update',
  'alert_new',
  'pipeline_update',
  'workspace_epoch',
  'bot_alert',
  'bot_progress',
  'ticker_update',
  'resync_required',
];

const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];

export const EventStreamProvider: React.FC<{
  workspaceEpoch?: number;
  children: React.ReactNode;
}> = ({ workspaceEpoch = 0, children }) => {
  const { isReplaying } = useReplay();
  const [connected, setConnected] = useState<boolean>(false);
  const [serverWorkspaceEpoch, setServerWorkspaceEpoch] = useState<number | null>(null);

  const connectedRef = useRef<boolean>(false);
  const lastEventAtRef = useRef<number | null>(null);
  const lastEventIdRef = useRef<string>('');
  const prevWorkspaceEpochPropRef = useRef<number>(workspaceEpoch);
  if (prevWorkspaceEpochPropRef.current !== workspaceEpoch) {
    prevWorkspaceEpochPropRef.current = workspaceEpoch;
    lastEventIdRef.current = '';
  }
  const listenersRef = useRef<Map<SseEventType, Set<SseEventHandler<any>>>>(new Map());
  const retryAttemptRef = useRef<number>(0);

  const emit = useCallback(<K extends SseEventType>(eventType: K, payload: SseEventPayloadMap[K]) => {
    lastEventAtRef.current = Date.now();
    if (eventType === 'connected' || eventType === 'resync_required') {
      const ep = Number((payload as SseConnectedPayload)?.workspaceEpoch);
      if (Number.isFinite(ep)) setServerWorkspaceEpoch(ep);
    } else if (eventType === 'workspace_epoch') {
      const ep = Number((payload as SseWorkspaceEpochPayload)?.epoch);
      if (Number.isFinite(ep)) setServerWorkspaceEpoch(ep);
    }
    const set = listenersRef.current.get(eventType);
    if (set && set.size > 0) {
      set.forEach((fn) => {
        try {
          fn(payload);
        } catch {
          // isolate subscriber errors
        }
      });
    }
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('srw:sse-event', { detail: { type: eventType, payload } }));
      } catch {
        // ignore
      }
    }
  }, []);

  const subscribe = useCallback(<K extends SseEventType>(eventType: K, handler: SseEventHandler<K>) => {
    let set = listenersRef.current.get(eventType);
    if (!set) {
      set = new Set();
      listenersRef.current.set(eventType, set);
    }
    set.add(handler as SseEventHandler<any>);
    return () => {
      const cur = listenersRef.current.get(eventType);
      if (cur) {
        cur.delete(handler as SseEventHandler<any>);
      }
    };
  }, []);

  const isConnectedNow = useCallback(() => connectedRef.current, []);
  const getLastEventAt = useCallback(() => lastEventAtRef.current, []);

  useEffect(() => {
    const setConnectionState = (val: boolean) => {
      const changed = connectedRef.current !== val;
      connectedRef.current = val;
      if (typeof window !== 'undefined') {
        (window as any).__srwSseConnected = val;
        if (changed && typeof CustomEvent === 'function') {
          try {
            window.dispatchEvent(new CustomEvent('srw:sse-status', { detail: { connected: val } }));
          } catch {
            // ignore
          }
        }
      }
      setConnected(val);
    };

    if (isReplaying || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      setConnectionState(false);
      return;
    }

    let disposed = false;
    let es: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const closeEs = () => {
      if (es) {
        try {
          es.close();
        } catch {
          // ignore
        }
        es = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      clearReconnect();
      const idx = Math.min(BACKOFF_MS.length - 1, retryAttemptRef.current);
      const base = BACKOFF_MS[idx];
      const jitter = Math.round(Math.random() * 300);
      retryAttemptRef.current += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) connect();
      }, base + jitter);
    };

    const handleRawEvent = (eventType: SseEventType, raw: string) => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        emit(eventType, parsed);
      } catch {
        // ignore malformed frame
      }
    };

    const connect = () => {
      if (disposed) return;
      closeEs();
      clearReconnect();
      try {
        const wsRoot = String(getClientWorkspaceRoot() || '').trim();
        const params = new URLSearchParams();
        if (wsRoot) params.set('workspaceRoot', wsRoot);
        if (lastEventIdRef.current) params.set('lastEventId', lastEventIdRef.current);
        const qs = params.toString();
        const url = qs ? `/api/v4/events?${qs}` : '/api/v4/events';
        const source = new EventSource(url);
        es = source;

        source.onopen = () => {
          if (disposed || es !== source) return;
          retryAttemptRef.current = 0;
          setConnectionState(true);
        };

        source.onmessage = (ev: MessageEvent) => {
          if (disposed || es !== source || !ev.data) return;
          if (ev.lastEventId) {
            lastEventIdRef.current = String(ev.lastEventId);
          }
          try {
            const parsed = JSON.parse(String(ev.data));
            const t = parsed?.type as SseEventType | undefined;
            if (t && ALL_SSE_EVENT_TYPES.includes(t)) {
              emit(t, parsed);
            }
          } catch {
            // ignore non-json comments/pings
          }
        };

        for (const evType of ALL_SSE_EVENT_TYPES) {
          source.addEventListener(evType, (ev: Event) => {
            if (disposed || es !== source) return;
            const me = ev as MessageEvent;
            if (me.lastEventId) {
              lastEventIdRef.current = String(me.lastEventId);
            }
            if (evType === 'connected') {
              retryAttemptRef.current = 0;
              setConnectionState(true);
            }
            handleRawEvent(evType, String(me.data || ''));
          });
        }

        source.onerror = () => {
          if (disposed || es !== source) return;
          setConnectionState(false);
          closeEs();
          scheduleReconnect();
        };
      } catch {
        setConnectionState(false);
        scheduleReconnect();
      }
    };

    connect();

    const onVisibilityChange = () => {
      if (disposed) return;
      if (!document.hidden && !connectedRef.current && !es) {
        retryAttemptRef.current = 0;
        connect();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearReconnect();
      closeEs();
      setConnectionState(false);
    };
  }, [isReplaying, workspaceEpoch, emit]);

  const actionsValue = useMemo<EventStreamActionsValue>(
    () => ({ subscribe, isConnectedNow, getLastEventAt }),
    [subscribe, isConnectedNow, getLastEventAt]
  );

  const statusValue = useMemo<EventStreamStatusValue>(
    () => ({ connected, serverWorkspaceEpoch }),
    [connected, serverWorkspaceEpoch]
  );

  return (
    <EventStreamActionsContext.Provider value={actionsValue}>
      <EventStreamStatusContext.Provider value={statusValue}>
        {children}
      </EventStreamStatusContext.Provider>
    </EventStreamActionsContext.Provider>
  );
};

export function useEventStreamStatus(): EventStreamStatusValue {
  return useContext(EventStreamStatusContext);
}

export function useEventStreamActions(): EventStreamActionsValue | null {
  return useContext(EventStreamActionsContext);
}

/**
 * Subscribe to a typed SSE event from `/api/v4/events` without causing component re-renders.
 */
export function useSseEvent<K extends SseEventType>(
  eventType: K,
  handler: SseEventHandler<K>,
  enabled = true
): void {
  const actions = useContext(EventStreamActionsContext);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled || !actions) return;
    return actions.subscribe(eventType, (payload) => {
      handlerRef.current(payload);
    });
  }, [actions, eventType, enabled]);
}
