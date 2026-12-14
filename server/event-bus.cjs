'use strict';

/**
 * Unified SSE Event Bus (server/event-bus.cjs)
 *
 * Multiplexes real-time backend deltas over a single `GET /api/v4/events` SSE connection:
 * - `job_update`      : background job start / progress / completion / cancellation
 * - `alert_new`       : new signal-matrix alert triggers or unread count changes
 * - `pipeline_update` : lightweight workbench pipeline / badge summary changes
 * - `workspace_epoch` : three-library / KB v2 mutation, restore, or workspace switch
 * - `bot_alert`       : SlimeBot alert feed delta (without full chat history)
 * - `bot_progress`    : opaque request id and phase only, no chat content
 * - `ticker_update`   : shared market ticker strip refresh
 *
 * Features:
 * - 25s SSE comment heartbeat (`: ping <ts>\n\n`), timer `.unref()`ed so tests/CLI exit cleanly
 * - 100-event ring buffer supporting `Last-Event-ID` reconnect replay
 * - Optional `?topics=a,b` topic filtering per client
 * - Automatic dead-client cleanup on socket close/error
 */

const HEARTBEAT_INTERVAL_MS = 25_000;
const RING_BUFFER_MAX = 100;
const MAX_CLIENT_BUFFER_BYTES = 512 * 1024;

let nextSeq = 0;
const ringBuffer = [];
const clients = new Set();
const localListeners = new Set();
let heartbeatTimer = null;

function evictStalledClient(client) {
  try {
    client.res.end?.();
  } catch {
    // ignore
  }
  try {
    client.res.destroy?.();
  } catch {
    // ignore
  }
  removeClient(client);
}

function safeWriteToClient(client, frame) {
  try {
    if (client.res.writableEnded || client.res.destroyed) {
      removeClient(client);
      return false;
    }
    const maxBuf = Number.isFinite(client.maxBufferBytes) ? client.maxBufferBytes : MAX_CLIENT_BUFFER_BYTES;
    const preLen = typeof client.res.writableLength === 'number' ? client.res.writableLength : 0;
    if (preLen > maxBuf) {
      evictStalledClient(client);
      return false;
    }
    client.res.write(frame);
    const postLen = typeof client.res.writableLength === 'number' ? client.res.writableLength : 0;
    if (postLen > maxBuf) {
      evictStalledClient(client);
      return false;
    }
    return true;
  } catch {
    evictStalledClient(client);
    return false;
  }
}

function ensureHeartbeatTimer() {
  if (heartbeatTimer || clients.size === 0) return;
  heartbeatTimer = setInterval(() => {
    if (clients.size === 0) {
      stopHeartbeatTimer();
      return;
    }
    const pingFrame = `: ping ${Date.now()}\n\n`;
    for (const client of [...clients]) {
      safeWriteToClient(client, pingFrame);
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }
}

function stopHeartbeatTimer() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function removeClient(client) {
  if (!clients.has(client)) return;
  clients.delete(client);
  if (typeof client.cleanup === 'function') {
    try {
      client.cleanup();
    } catch {
      // ignore
    }
  }
  if (clients.size === 0) {
    stopHeartbeatTimer();
  }
}

function formatSseFrame(seq, type, envelope) {
  return `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

function publishEvent(type, payload = {}) {
  const eventType = String(type || '').trim();
  if (!eventType) return null;
  nextSeq += 1;
  const seq = nextSeq;
  const ts = new Date().toISOString();
  const envelope = {
    type: eventType,
    seq,
    ts,
    ...(payload && typeof payload === 'object' ? payload : { value: payload }),
  };
  const frame = formatSseFrame(seq, eventType, envelope);

  ringBuffer.push({ seq, type: eventType, ts, envelope, frame });
  if (ringBuffer.length > RING_BUFFER_MAX) {
    ringBuffer.splice(0, ringBuffer.length - RING_BUFFER_MAX);
  }

  for (const client of [...clients]) {
    if (client.topics && !client.topics.has(eventType)) continue;
    if (safeWriteToClient(client, frame)) {
      client.lastSeq = seq;
    }
  }

  for (const fn of localListeners) {
    try {
      fn(envelope);
    } catch {
      // non-fatal listener error
    }
  }

  return envelope;
}

function parseTopicFilter(rawTopics) {
  if (!rawTopics) return null;
  const list = Array.isArray(rawTopics)
    ? rawTopics
    : String(rawTopics)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

function attachSseClient(req, res, { corsHeaders = {}, topics = null, workspaceEpoch = 1, lastEventId = null, maxBufferBytes = MAX_CLIENT_BUFFER_BYTES } = {}) {
  const topicSet = parseTopicFilter(topics);
  const resolvedEpoch = Number(workspaceEpoch) || 1;
  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...corsHeaders,
  };
  res.writeHead(200, headers);
  if (typeof res.flushHeaders === 'function') {
    try {
      res.flushHeaders();
    } catch {
      // ignore
    }
  }

  const ts = new Date().toISOString();
  const connectedEnvelope = {
    type: 'connected',
    seq: nextSeq,
    workspaceEpoch: resolvedEpoch,
    ts,
  };
  try {
    res.write(formatSseFrame(nextSeq, 'connected', connectedEnvelope));
  } catch {
    try { res.end(); } catch { /* ignore */ }
    return null;
  }

  // Optional Last-Event-ID replay from ring buffer (with resync_required notification on eviction or server restart)
  const rawLastId = lastEventId ?? req?.headers?.['last-event-id'] ?? null;
  const parsedLastId = rawLastId !== null && rawLastId !== '' ? Number(rawLastId) : NaN;
  if (Number.isFinite(parsedLastId) && parsedLastId >= 0) {
    const oldestSeq = ringBuffer.length > 0 ? ringBuffer[0].seq : null;
    const crossedRestart = parsedLastId > nextSeq;
    const fellOffRing =
      parsedLastId < nextSeq &&
      (oldestSeq === null || (parsedLastId === 0 ? oldestSeq > 1 : parsedLastId < oldestSeq));

    if (crossedRestart || fellOffRing) {
      const resyncEnvelope = {
        type: 'resync_required',
        seq: nextSeq,
        lastEventId: parsedLastId,
        oldestSeq,
        workspaceEpoch: resolvedEpoch,
        reason: crossedRestart ? 'server_restart_seq_reset' : 'last_event_id_evicted',
        ts,
      };
      try {
        res.write(formatSseFrame(nextSeq, 'resync_required', resyncEnvelope));
      } catch {
        try { res.end(); } catch { /* ignore */ }
        return null;
      }
    } else {
      for (const entry of ringBuffer) {
        if (entry.seq <= parsedLastId) continue;
        if (topicSet && !topicSet.has(entry.type)) continue;
        try {
          res.write(entry.frame);
        } catch {
          try { res.end(); } catch { /* ignore */ }
          return null;
        }
      }
    }
  }

  const client = {
    res,
    topics: topicSet,
    connectedAt: Date.now(),
    lastSeq: nextSeq,
    maxBufferBytes: Number.isFinite(maxBufferBytes) && maxBufferBytes > 0 ? maxBufferBytes : MAX_CLIENT_BUFFER_BYTES,
    cleanup: null,
  };

  const onDisconnect = () => removeClient(client);
  client.cleanup = () => {
    try { req?.removeListener?.('close', onDisconnect); } catch { /* ignore */ }
    try { res?.removeListener?.('close', onDisconnect); } catch { /* ignore */ }
    try { res?.removeListener?.('error', onDisconnect); } catch { /* ignore */ }
  };

  req?.on?.('close', onDisconnect);
  res?.on?.('close', onDisconnect);
  res?.on?.('error', onDisconnect);

  clients.add(client);
  ensureHeartbeatTimer();
  return client;
}

function onBusEvent(listener) {
  if (typeof listener !== 'function') return () => {};
  localListeners.add(listener);
  return () => localListeners.delete(listener);
}

function closeAllEventClients() {
  stopHeartbeatTimer();
  for (const client of [...clients]) {
    try {
      client.res.end();
    } catch {
      // ignore
    }
    removeClient(client);
  }
}

function getEventBusStats() {
  return {
    clientCount: clients.size,
    lastSeq: nextSeq,
    ringSize: ringBuffer.length,
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  };
}

function emitWorkspaceEpoch(epoch, reason = 'mutation', targetKinds = null) {
  return publishEvent('workspace_epoch', {
    epoch: Number(epoch) || 1,
    reason: String(reason || 'mutation'),
    ...(Array.isArray(targetKinds) && targetKinds.length > 0 ? { targetKinds } : {}),
  });
}

function emitAlertNew({ items = [], unreadCount = 0, total = 0 } = {}) {
  return publishEvent('alert_new', {
    items: Array.isArray(items) ? items : [],
    unreadCount: Number(unreadCount) || 0,
    total: Number(total) || 0,
  });
}

function emitJobUpdate(job, activeCount = 0) {
  if (!job || typeof job !== 'object') return null;
  const compactJob = {
    id: job.id,
    kind: job.kind,
    title: job.title,
    status: job.status,
    pct: job.pct ?? 0,
    stage: job.stage || '',
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    ...(job.error ? { error: job.error } : {}),
    ...(job.meta ? { meta: job.meta } : {}),
  };
  return publishEvent('job_update', {
    job: compactJob,
    activeCount: Number(activeCount) || 0,
  });
}

function emitPipelineUpdate(summary = {}) {
  return publishEvent('pipeline_update', { summary });
}

function emitBotAlert({ unreadCount = 0, latestAlerts = [] } = {}) {
  return publishEvent('bot_alert', {
    unreadCount: Number(unreadCount) || 0,
    latestAlerts: Array.isArray(latestAlerts) ? latestAlerts : [],
  });
}

function emitTickerUpdate({ data = null, updatedAt = null } = {}) {
  return publishEvent('ticker_update', {
    data,
    updatedAt: updatedAt || new Date().toISOString(),
  });
}

function emitBotProgress(requestId,phase) {
  if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId) ||
      !['draft','evidence','crosscheck','review','lookup','repair'].includes(phase)) return null;
  return publishEvent('bot_progress',{requestId,phase});
}

module.exports = {
  HEARTBEAT_INTERVAL_MS,
  RING_BUFFER_MAX,
  MAX_CLIENT_BUFFER_BYTES,
  publishEvent,
  attachSseClient,
  onBusEvent,
  closeAllEventClients,
  getEventBusStats,
  emitWorkspaceEpoch,
  emitAlertNew,
  emitJobUpdate,
  emitPipelineUpdate,
  emitBotAlert,
  emitBotProgress,
  emitTickerUpdate,
};
