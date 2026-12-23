'use strict';

/**
 * P1-3：盘中定时巡检 + 离屏多通道告警推送（飞书 / 企业微信 / 钉钉 / Bark / 自定义 Webhook）+ 盘后自动快照与补跑调度器
 * 灵感源自 ai-mock-trade scheduler.ts（交易时段门控 + 休眠漏跑补跑）与 daily_stock_analysis_workbench（多通道推送）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { scanTechnicalRadar } = require('./technical-engine.cjs');
const { fetchDailyMarketPacket } = require('./market-fetcher.cjs');
const { evaluateAllDrawingAlerts } = require('./chart-drawings.cjs');
const { loadIntelConfig, runIntelPipeline, hasScheduledIntelRun } = require('./intel-hub.cjs');
const { runDelayedBackfillBatch, getPinnedWorkspaceContext } = require('./delayed-backfill-service.cjs');
const { startJob, getJob } = require('./job-runner.cjs');

const { PATHS, stateFile, getActiveProjectRootReadOnly } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { encryptSecret, decryptSecret } = require('./secret-vault.cjs');
const { getVerifiedIngestDay } = require('./post-close-progress.cjs');
const { evaluateMarketSession, getLocalClockParts, getPreviousTradingDay } = require('./equity-session-calendar.cjs');
const CONFIG_PATH = stateFile('scheduler-config.local.json');
const LOGS_PATH = stateFile('scheduler-logs.local.json');

const DEFAULT_CONFIG = {
  enabled: false,
  intradayScanEnabled: true,
  intradayIntervalMin: 15,
  postMarketSnapshotEnabled: true,
  postMarketHour: 15,
  postMarketMinute: 12,
  globalMarketSyncEnabled: true,
  delayedBackfillEnabled: true,
  eveningBackfillHour: 17,
  eveningBackfillMinute: 45,
  morningBackfillHour: 9,
  morningBackfillMinute: 20,
  anchorScanEnabled: true,
  anchorScanMaxPerDay: 5,
  onlyHighSeverityPush: false,
  webhooks: {
    feishu: { enabled: false, url: '' },
    wecom: { enabled: false, url: '' },
    dingtalk: { enabled: false, url: '' },
    bark: { enabled: false, url: '' },
    custom: { enabled: false, url: '' },
  },
  lastIntradayScanAt: null,
  lastPostMarketDate: null,
  postMarketByWorkspace: {},
  globalMarketSyncByMarket: {},
  lastEveningBackfillDate: null,
  lastMorningBackfillDate: null,
  backfillByWorkspace: {},
  lastAnchorScanDate: null,
  anchorScanByWorkspace: {},
  updatedAt: null,
};

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function todayISO(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr;
}

function isCnTradingWindow(now = new Date()) {
  const session = evaluateMarketSession({
    market: 'CN',
    now,
    taskCategory: 'trading_session',
    slotOrRuleId: 'intraday_scan',
    postBufferMin: 2,
  });
  return session.allowed;
}

function evaluateSchedulerGates(cfg = DEFAULT_CONFIG, now = new Date()) {
  const clock = getLocalClockParts(now, 'CN');
  const postMarketTargetHm = Number(cfg.postMarketHour ?? 15) * 60 + Number(cfg.postMarketMinute ?? 12);
  const morningTargetHm = Number(cfg.morningBackfillHour ?? 9) * 60 + Number(cfg.morningBackfillMinute ?? 20);
  const eveningTargetHm = Number(cfg.eveningBackfillHour ?? 17) * 60 + Number(cfg.eveningBackfillMinute ?? 45);
  return {
    today: clock.dateStr,
    hm: clock.minutesOfDay,
    intraday: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_session',
      slotOrRuleId: 'intraday_scan',
      postBufferMin: 2,
    }),
    signalRealtime: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_session',
      slotOrRuleId: 'signal_realtime',
      postBufferMin: 2,
    }),
    postMarket: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_day_post_close',
      jobType: 'post_market_snapshot',
      targetMinuteOfDay: postMarketTargetHm,
    }),
    temperatureClose: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_day_post_close',
      jobType: 'temperature_close',
      targetMinuteOfDay: 15 * 60,
    }),
    morningBackfill: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_day_post_close',
      jobType: 'backfill_next_morning',
      targetMinuteOfDay: morningTargetHm,
    }),
    eveningBackfill: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_day_post_close',
      jobType: 'backfill_evening',
      targetMinuteOfDay: eveningTargetHm,
    }),
    anchorScan: evaluateMarketSession({
      market: 'CN',
      now,
      taskCategory: 'trading_day_post_close',
      jobType: 'anchor_scan',
      targetMinuteOfDay: postMarketTargetHm,
    }),
  };
}

function loadSchedulerConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...raw,
        webhooks: {
          feishu: { ...DEFAULT_CONFIG.webhooks.feishu, ...(raw.webhooks?.feishu || {}), url: decryptSecret(raw.webhooks?.feishu?.url) },
          wecom: { ...DEFAULT_CONFIG.webhooks.wecom, ...(raw.webhooks?.wecom || {}), url: decryptSecret(raw.webhooks?.wecom?.url) },
          dingtalk: { ...DEFAULT_CONFIG.webhooks.dingtalk, ...(raw.webhooks?.dingtalk || {}), url: decryptSecret(raw.webhooks?.dingtalk?.url) },
          bark: { ...DEFAULT_CONFIG.webhooks.bark, ...(raw.webhooks?.bark || {}), url: decryptSecret(raw.webhooks?.bark?.url) },
          custom: { ...DEFAULT_CONFIG.webhooks.custom, ...(raw.webhooks?.custom || {}), url: decryptSecret(raw.webhooks?.custom?.url) },
        },
      };
    }
  } catch {
    // fallback
  }
  return { ...DEFAULT_CONFIG };
}

function maskWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const segs = u.pathname.split('/').filter(Boolean);
    const maskedPath = segs
      .map((seg, i) => (i === segs.length - 1 && seg.length > 8 ? `${seg.slice(0, 4)}***${seg.slice(-3)}` : seg))
      .join('/');
    const maskedQuery = u.search ? '?***' : '';
    return `${u.origin}/${maskedPath}${maskedQuery}`;
  } catch {
    return s.length > 12 ? `${s.slice(0, 6)}***${s.slice(-4)}` : '***';
  }
}

function saveSchedulerConfig(patch, anchorScanUpdate = null, backfillUpdate = null, postMarketUpdate = null) {
  const cur = loadSchedulerConfig();
  const mergeHook = (key) => {
    const prev = cur.webhooks[key] || { enabled: false, url: '' };
    const inc = patch?.webhooks?.[key] || {};
    let nextUrl = prev.url;
    if (typeof inc.url === 'string') {
      const trimmed = inc.url.trim();
      // 若前端回传了脱敏后的 Webhook URL，保留原磁盘完整密钥地址不覆盖
      if (!trimmed) nextUrl = '';
      else if (prev.url && trimmed === maskWebhookUrl(prev.url)) nextUrl = prev.url;
      else nextUrl = trimmed;
    }
    return { ...prev, ...inc, url: nextUrl };
  };
  const backfillByWorkspace = { ...cur.backfillByWorkspace };
  if (backfillUpdate) {
    const { workspaceKey, stage, entry } = backfillUpdate;
    if (!Object.keys(backfillByWorkspace).length) {
      backfillByWorkspace[workspaceKey] = {
        next_morning: { lastSuccessDate: cur.lastMorningBackfillDate },
        evening: { lastSuccessDate: cur.lastEveningBackfillDate },
      };
    }
    backfillByWorkspace[workspaceKey] = { ...backfillByWorkspace[workspaceKey], [stage]: entry };
  }
  const next = {
    ...cur,
    ...patch,
    backfillByWorkspace,
    postMarketByWorkspace: postMarketUpdate
      ? { ...cur.postMarketByWorkspace, [postMarketUpdate.key]: postMarketUpdate.entry } : cur.postMarketByWorkspace,
    lastAnchorScanDate: null,
    anchorScanByWorkspace: anchorScanUpdate
      ? { ...cur.anchorScanByWorkspace, [anchorScanWorkspaceKey(anchorScanUpdate.workspaceRoot)]: anchorScanUpdate.ledger }
      : cur.anchorScanByWorkspace,
    intradayIntervalMin: Math.max(5, Math.min(60, Number(patch?.intradayIntervalMin ?? cur.intradayIntervalMin) || 15)),
    postMarketHour: Math.max(15, Math.min(23, Number(patch?.postMarketHour ?? cur.postMarketHour) || 15)),
    postMarketMinute: Math.max(0, Math.min(59, Number(patch?.postMarketMinute ?? cur.postMarketMinute) || 12)),
    anchorScanEnabled: patch?.anchorScanEnabled !== undefined ? Boolean(patch.anchorScanEnabled) : cur.anchorScanEnabled !== false,
    globalMarketSyncEnabled: patch?.globalMarketSyncEnabled !== undefined ? Boolean(patch.globalMarketSyncEnabled) : cur.globalMarketSyncEnabled !== false,
    globalMarketSyncByMarket: patch?.globalMarketSyncByMarket
      ? { ...(cur.globalMarketSyncByMarket || {}), ...patch.globalMarketSyncByMarket }
      : { ...(cur.globalMarketSyncByMarket || {}) },
    anchorScanMaxPerDay: Math.max(1, Math.min(10, Number(patch?.anchorScanMaxPerDay ?? cur.anchorScanMaxPerDay) || 5)),
    webhooks: {
      feishu: mergeHook('feishu'),
      wecom: mergeHook('wecom'),
      dingtalk: mergeHook('dingtalk'),
      bark: mergeHook('bark'),
      custom: mergeHook('custom'),
    },
    updatedAt: nowOffsetISO(),
  };
  const toDisk = JSON.parse(JSON.stringify(next));
  for (const k of ['feishu', 'wecom', 'dingtalk', 'bark', 'custom']) {
    if (toDisk.webhooks?.[k]?.url) {
      toDisk.webhooks[k].url = encryptSecret(toDisk.webhooks[k].url);
    }
  }
  atomicWriteFileSync(CONFIG_PATH, JSON.stringify(toDisk, null, 2) + '\n', 'utf8', { mode: 0o600 });
  return getSanitizedSchedulerConfig(next, anchorScanUpdate?.workspaceRoot);
}

function getSanitizedSchedulerConfig(cfgInput = null, workspaceRoot = require('./app-paths.cjs').getActiveProjectRootReadOnly()) {
  const cfg = cfgInput || loadSchedulerConfig();
  const webhooks = {};
  for (const [k, v] of Object.entries(cfg.webhooks || {})) {
    webhooks[k] = {
      enabled: Boolean(v?.enabled),
      hasUrl: Boolean(v?.url),
      url: v?.url ? maskWebhookUrl(v.url) : '',
    };
  }
  const ledger = cfg.anchorScanByWorkspace?.[anchorScanWorkspaceKey(workspaceRoot)];
  const key = anchorScanWorkspaceKey(workspaceRoot);
  const scoped = cfg.backfillByWorkspace?.[key] || {};
  const migrated = Object.keys(cfg.backfillByWorkspace || {}).length > 0;
  const { backfillByWorkspace, postMarketByWorkspace, globalMarketSyncByMarket, ...publicConfig } = cfg;
  return { ...publicConfig, lastAnchorScanDate: ledger?.complete ? ledger.date : null, webhooks,
    lastPostMarketDate: Object.keys(postMarketByWorkspace || {}).length ? postMarketByWorkspace[key]?.lastSuccessDate || null : cfg.lastPostMarketDate,
    lastMorningBackfillDate: migrated ? scoped.next_morning?.lastSuccessDate || null : cfg.lastMorningBackfillDate,
    lastEveningBackfillDate: migrated ? scoped.evening?.lastSuccessDate || null : cfg.lastEveningBackfillDate,
    lastHkSyncDate: globalMarketSyncByMarket?.HK?.lastSuccessDate || null,
    lastUsSyncDate: globalMarketSyncByMarket?.US?.lastSuccessDate || null,
  };
}

function loadSchedulerLogs() {
  try {
    if (fs.existsSync(LOGS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(LOGS_PATH, 'utf8'));
      if (Array.isArray(raw)) return raw;
    }
  } catch {
    // ignore
  }
  return [];
}

function appendSchedulerLog(entry) {
  const logs = loadSchedulerLogs();
  logs.unshift({
    id: `slog-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    time: nowOffsetISO(),
    ...entry,
  });
  const trimmed = logs.slice(0, 50);
  try {
    atomicWriteFileSync(LOGS_PATH, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  } catch {
    // non-fatal
  }
  return trimmed[0];
}

// ============================================================================
// S4-07：按 workspaceKey 隔离的进程内异步互斥写队列（消灭跨 await 整文件覆写丢更新）
// ============================================================================

const schedulerWriteQueues = new Map(); // normalizedWorkspaceKey -> tail Promise

function normalizeSchedulerWriteKey(workspaceKeyOrRoot) {
  const raw = workspaceKeyOrRoot ? String(workspaceKeyOrRoot).trim() : '';
  const target = raw || getActiveProjectRootReadOnly() || PATHS.projectRoot;
  return anchorScanWorkspaceKey(target);
}

function withSchedulerConfigWriteLock(workspaceKeyOrRoot, fn) {
  const lockKey = normalizeSchedulerWriteKey(workspaceKeyOrRoot);
  const prev = schedulerWriteQueues.get(lockKey) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.catch(() => {});
  schedulerWriteQueues.set(lockKey, tail);
  tail.finally(() => {
    if (schedulerWriteQueues.get(lockKey) === tail) {
      schedulerWriteQueues.delete(lockKey);
    }
  });
  return run;
}

function saveSchedulerConfigQueued(patch, anchorScanUpdate = null, backfillUpdate = null, postMarketUpdate = null, opts = {}) {
  const scopeKey =
    opts?.workspaceKey ||
    opts?.workspaceId ||
    anchorScanUpdate?.workspaceRoot ||
    backfillUpdate?.workspaceKey ||
    postMarketUpdate?.key ||
    getActiveProjectRootReadOnly() ||
    PATHS.projectRoot;
  return withSchedulerConfigWriteLock(scopeKey, () =>
    saveSchedulerConfig(patch, anchorScanUpdate, backfillUpdate, postMarketUpdate)
  );
}

// ============================================================================
// 多通道 Webhook 推送引擎（飞书 / 企业微信 / 钉钉 / Bark / 自定义）
// ============================================================================

async function sendToChannel(channelKey, url, title, markdownBody) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) throw new Error(`${channelKey} Webhook URL 为空`);

  if (channelKey === 'bark') {
    const base = cleanUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ title, body: markdownBody.slice(0, 1000), group: '二级投研工作台' }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Bark HTTP ${res.status}`);
    return { ok: true, channel: 'bark' };
  }

  let payload;
  if (channelKey === 'feishu') {
    payload = {
      msg_type: 'post',
      content: {
        post: {
          zh_cn: {
            title,
            content: [[{ tag: 'text', text: markdownBody }]],
          },
        },
      },
    };
  } else if (channelKey === 'wecom') {
    payload = {
      msgtype: 'markdown',
      markdown: { content: `### ${title}\n${markdownBody}` },
    };
  } else if (channelKey === 'dingtalk') {
    payload = {
      msgtype: 'markdown',
      markdown: { title, text: `### ${title}\n${markdownBody}` },
    };
  } else {
    payload = { title, content: markdownBody, sentAt: nowOffsetISO(), source: '二级投研三库工作台' };
  }

  const res = await fetch(cleanUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`${channelKey} HTTP ${res.status}: ${t.slice(0, 120)}`);
  }
  return { ok: true, channel: channelKey };
}

async function dispatchWebhookMessage(title, markdownBody, targetChannel = null, opts = {}) {
  const allowDisabled = Boolean(opts && opts.allowDisabled);
  const cfg = loadSchedulerConfig();
  const results = [];
  const entries = Object.entries(cfg.webhooks || {});
  for (const [key, ch] of entries) {
    if (targetChannel && targetChannel !== key) continue;
    if (!ch.enabled) {
      if (targetChannel && !allowDisabled) {
        results.push({ channel: key, ok: false, error: '该渠道已停用' });
        continue;
      }
      if (!targetChannel) continue;
    }
    if (!ch.url) {
      if (targetChannel) results.push({ channel: key, ok: false, error: '未配置 Webhook 地址' });
      continue;
    }
    try {
      await sendToChannel(key, ch.url, title, markdownBody);
      results.push({ channel: key, ok: true });
    } catch (err) {
      results.push({ channel: key, ok: false, error: err.message });
    }
  }
  return results;
}

// ============================================================================
// 去重预警队列 + 手动/定时巡检执行器
// ============================================================================

const sentAlertKeysToday = new Set();
let sentAlertDate = todayISO();
const recentBrowserNotifs = [];
const intradayRuns = new Map();

function resetDailyDedupeIfNeeded() {
  const t = todayISO();
  if (t !== sentAlertDate) {
    sentAlertKeysToday.clear();
    sentAlertDate = t;
  }
}

function runIntradayScan(triggerSource = 'manual') {
  const workspaceId = path.resolve(getActiveProjectRootReadOnly() || PATHS.projectRoot);
  const key = anchorScanWorkspaceKey(workspaceId);
  if (intradayRuns.has(key)) return intradayRuns.get(key);
  const run = scanIntradayWorkspace(triggerSource, workspaceId).finally(() => intradayRuns.delete(key));
  intradayRuns.set(key, run);
  return run;
}

async function scanIntradayWorkspace(triggerSource, workspaceId) {
  resetDailyDedupeIfNeeded();
  const cfg = loadSchedulerConfig();
  const [radarResult, hunterResult] = await Promise.allSettled([
    scanTechnicalRadar(),
    require('./market-hunter-engine.cjs').runSavedHunterTasks('intraday', { workspaceId }),
  ]);
  if (radarResult.status === 'rejected') throw radarResult.reason;
  const radar = radarResult.value;
  const hunter = hunterResult.status === 'fulfilled' ? hunterResult.value : null;
  const failedHunterTasks = hunter?.results.filter(task => !task.ok).length || 0;
  const hunterFailed = !hunter?.ok || failedHunterTasks > 0;
  const hunterNote = !hunter?.ok ? '；盘中猎手任务执行失败'
    : hunter.executed ? `；盘中猎手执行 ${hunter.executed} 项，失败 ${failedHunterTasks} 项` : '';
  const drawingAlerts = await evaluateAllDrawingAlerts(radar.stockScans || []);

  const allAlerts = [
    ...(radar.marketAlerts || []).map((a) => ({ ...a, group: '全市场情绪' })),
    ...(radar.stockAlerts || []).map((a) => ({ ...a, group: a.stockName || a.secuCode || '自选标的' })),
    ...drawingAlerts.map((a) => ({ ...a, group: `${a.stockName || a.secid}·自定义画线` })),
  ];

  const filtered = cfg.onlyHighSeverityPush ? allAlerts.filter((a) => a.severity === 'high') : allAlerts;
  const freshAlerts = [];
  for (const a of filtered) {
    const dedupeKey = `${sentAlertDate}::${a.ruleId || a.id}::${a.secid || 'MKT'}`;
    if (triggerSource === 'scheduler' && sentAlertKeysToday.has(dedupeKey)) continue;
    sentAlertKeysToday.add(dedupeKey);
    freshAlerts.push(a);
  }

  let pushResults = [];
  if (freshAlerts.length > 0) {
    const nodeInfo = radar.sentimentChain?.current;
    const scoreTxt = radar.sentiment?.sentimentScore != null ? `${radar.sentiment.sentimentScore}分` : '数据降级';
    const title = `【三库工作台预警】${freshAlerts.length} 项技术/画线信号触发（情绪：${nodeInfo?.node || radar.sentiment?.stage || '暂缺'} ${scoreTxt}）`;
    const body = freshAlerts
      .slice(0, 12)
      .map(
        (a, i) =>
          `${i + 1}. [${a.severity === 'high' ? '高危' : a.severity === 'medium' ? '中级' : '提示'}] ${a.group} · ${a.ruleName}（当前 ${a.actualValue ?? '-'}）— ${a.actionAdvice || ''}`
      )
      .join('\n');

    pushResults = await dispatchWebhookMessage(title, body);
    recentBrowserNotifs.unshift({
      id: `notif-${Date.now()}`,
      time: nowOffsetISO(),
      title,
      body: freshAlerts.slice(0, 4).map((a) => `${a.group}: ${a.ruleName}`).join('；'),
      count: freshAlerts.length,
    });
    if (recentBrowserNotifs.length > 20) recentBrowserNotifs.pop();
  }

  await saveSchedulerConfigQueued({ lastIntradayScanAt: nowOffsetISO() }, null, null, null, { workspaceId });

  // 联动执行白盒信号矩阵「盘中实时」定时任务并镜像新鲜预警至永久信号流水（非致命）
  let signalTaskRes = null;
  try {
    const signalEngine = require('./signal-matrix-engine.cjs');
    if (freshAlerts.length > 0 && typeof signalEngine.appendAlertTriggers === 'function') {
      const mirrored = freshAlerts
        .filter((a) => a && (a.secid || a.group === '全市场情绪'))
        .map((a) => ({
          secid: a.secid || '1.000001',
          name: a.stockName || a.group || '大盘情绪',
          signalId: `radar:${a.ruleId || a.id || 'rule'}`,
          signalLabel: a.ruleName || a.title || '技术预警',
          timeframe: 'day',
          barMode: 'realtime',
          barTime: a.barTime ?? (String(a.ruleId || '').startsWith('drawing-') ? null : sentAlertDate),
          ruleCondition: a.ruleCondition || (a.metric && a.operator ? [a.metric, a.operator, a.threshold].join(' ') : null),
          threshold: a.triggerThreshold ?? a.threshold ?? null,
          triggerPrice: a.price ?? null,
          triggerPct: a.pct ?? null,
          methodCardIds: a.sourceCardId ? [`M:${String(a.sourceCardId).padStart(3, '0')}`] : [],
          source: 'live',
          note: a.actionAdvice || '',
        }));
      if (mirrored.length > 0) signalEngine.appendAlertTriggers(mirrored, { workspaceId });
    }
    if (typeof signalEngine.runScheduledSignalTasks === 'function') {
      signalTaskRes = await signalEngine.runScheduledSignalTasks('realtime', { workspaceId });
    }
  } catch {
    // non-fatal
  }

  const signalNote =
    signalTaskRes && signalTaskRes.taskCount > 0
      ? `；信号矩阵任务 ${signalTaskRes.taskCount} 项触发 ${signalTaskRes.totalTriggers} 条`
      : '';
  const logRec = appendSchedulerLog({
    type: 'intraday_scan',
    source: triggerSource,
    status: hunterFailed ? 'partial' : 'ok',
    summary: `扫描 ${radar.summary.scannedStockCount} 只标的，命中 ${allAlerts.length} 条预警（含画线 ${drawingAlerts.length} 条），新增推送 ${freshAlerts.length} 条${signalNote}${hunterNote}`,
    pushResults,
  });

  return {
    ok: true,
    totalAlerts: allAlerts.length,
    freshCount: freshAlerts.length,
    drawingAlertCount: drawingAlerts.length,
    intradayHunterTasks: hunter || { ok: false, results: [] },
    signalTasksTriggered: signalTaskRes?.totalTriggers || 0,
    sentimentNode: radar.sentimentChain?.current || null,
    pushResults,
    log: logRec,
  };
}

const postMarketRuns = new Map();
const verifiedTemperatureRuns = new Map();
const TEMPERATURE_RETRY_MS = 15 * 60_000;

function hasVerifiedTemperatureCloses(day) {
  const { getTemperatureCloseProgress } = require('./market-temperature-engine.cjs');
  const progress = getTemperatureCloseProgress(day);
  return progress.confirmedCount === progress.total;
}

async function runVerifiedTemperatureCapture({ workspaceId, today, now = Date.now(), deps = {} }) {
  const key = anchorScanWorkspaceKey(workspaceId);
  let state = verifiedTemperatureRuns.get(key);
  if (state?.day !== today) {
    state = { day: today, pending: null, nextAttemptAt: 0 };
    verifiedTemperatureRuns.set(key, state);
  }
  if (state.pending) return state.pending;
  const getMarketDay = deps.getMarketDay || getVerifiedIngestDay;
  const getArchivedDay = deps.getArchivedDay || hasVerifiedTemperatureCloses;
  if (getMarketDay(workspaceId, today) !== today) return { status: 'waiting' };
  if (getArchivedDay(today)) return { status: 'already_confirmed' };
  if (state.nextAttemptAt > now) return { status: 'retry_later', nextAttemptAt: state.nextAttemptAt };

  const capture = deps.capture || require('./market-temperature-engine.cjs').captureDailyTemperatureSnapshot;
  state.pending = Promise.resolve()
    .then(() => capture({ expectedDate: today }))
    .then(result => {
      if (result?.ok && result.closeArchived === true && result.asOfDate === today &&
          Number.isFinite(result.cnMarketTemp) && getArchivedDay(today)) {
        return { status: 'confirmed', day: today };
      }
      const pending = result?.closeProgress?.pools.filter(pool => !pool.confirmed).map(pool => pool.name) || [];
      return { status: 'failed', error: pending.length ? pending.join('、') + '收盘温度待确认' : '当日七池收盘温度尚未齐备' };
    })
    .catch(err => ({ status: 'failed', error: String(err?.message || '温度快照未完成') }))
    .finally(() => {
      state.nextAttemptAt = now + TEMPERATURE_RETRY_MS;
      state.pending = null;
    });
  return state.pending;
}

function runPostMarketCapture(triggerSource = 'manual', opts = {}) {
  const workspaceId = path.resolve(opts.workspaceId || getActiveProjectRootReadOnly() || PATHS.projectRoot);
  const key = anchorScanWorkspaceKey(workspaceId);
  if (postMarketRuns.has(key)) return postMarketRuns.get(key);
  const pending = capturePostMarketSteps(triggerSource, workspaceId, key, opts).finally(() => postMarketRuns.delete(key));
  postMarketRuns.set(key, pending);
  return pending;
}

async function capturePostMarketSteps(source, workspaceId, key, opts) {
  const today = opts.asOfDate || todayISO();
  const cfg = loadSchedulerConfig();
  const prev = cfg.postMarketByWorkspace?.[key];
  const entry = prev?.date === today ? prev : {
    date: today, lastSuccessDate: prev?.lastSuccessDate || null, steps: {}, complete: false, attempts: 0,
  };
  if (source === 'scheduler' && !prev && !Object.keys(cfg.postMarketByWorkspace || {}).length && cfg.lastPostMarketDate === today) {
    return { ok: true, date: today, skipped: 'completed_before_upgrade' };
  }
  const save = () =>
    saveSchedulerConfigQueued(entry.complete ? { lastPostMarketDate: today } : {}, null, null, { key, entry }, { workspaceKey: key });
  const deps = opts.deps || {};
  const { steps } = entry;
  const stepLabels = { radar: '情绪扫描', packet: '当日分钟包', temperature: '温度快照', theme: '题材归档', hunter: '雷达任务', signals: '信号矩阵' };
  const failed = () => Object.entries(steps).filter(([, s]) => !s.ok).map(([name]) => name);
  function result() {
    return { ok: entry.complete, date: today, node: steps.radar?.value?.node || null,
      packetBars: steps.packet?.value || 0, themeCycleArchived: Boolean(steps.theme?.ok),
      postCloseHunterTasks: steps.hunter?.value || null, postCloseSignals: steps.signals?.value || null,
      pushResults: Object.entries(steps).filter(([name]) => name.startsWith('push:')).map(([name, s]) => ({ channel: name.slice(5), ok: s.ok })),
      failedSteps: failed(), failedLabels: failed().map(name => stepLabels[name] || name.replace('push:', '推送 ')), nextAttemptAt: entry.nextAttemptAt || null };
  }
  if (entry.complete || (source === 'scheduler' && entry.nextAttemptAt > Date.now())) return result();
  entry.attempts += 1;
  entry.nextAttemptAt = Date.now() + Math.min(120, 15 * 2 ** Math.min(3, entry.attempts - 1)) * 60_000;
  await save();
  async function runStep(name, run) {
    if (steps[name]?.ok) return;
    try {
      const value = await run();
      steps[name] = { ok: true, value };
    } catch (err) {
      steps[name] = { ok: false, error: String(err?.message || '未完成').slice(0, 240) };
    }
    await save();
  }

  await runStep('radar', async () => {
    const radar = await (deps.radar || scanTechnicalRadar)();
    if (!radar || radar.ok === false) throw new Error('情绪扫描失败');
    return { node: radar.sentimentChain?.current || null, sentiment: radar.sentiment || {} };
  });
  await runStep('packet', async () => {
    const wl = require('./watchlist-service.cjs').loadWatchlistConfig({ workspaceId });
    const codes = wl.isDemo ? [] : (wl.items || []).filter(x => x?.marketKind === 'CN' && /^\d{6}$/.test(x.code)).map(x => x.code).slice(0, 10);
    const packet = await (deps.packet || fetchDailyMarketPacket)({ date: today, watchStocks: codes, workspaceId });
    if (packet?.actualTradeDate !== today || !(packet.totalIntradayBars > 0)) throw new Error('未取得当日分钟行情');
    return packet.totalIntradayBars;
  });
  await runStep('temperature', async () => {
    const capture = deps.temperature || require('./market-temperature-engine.cjs').captureDailyTemperatureSnapshot;
    const value = await capture();
    if (!value?.ok || value.closeArchived !== true || value.asOfDate !== today || !Number.isFinite(value.cnMarketTemp)) {
      throw new Error('当日全 A 收盘温度尚未确认入档');
    }
    return { asOfDate: value.asOfDate, cnMarketTemp: value.cnMarketTemp };
  });
  await runStep('theme', async () => {
    const archive = deps.theme || require('./market-hunter-engine.cjs').archiveDailyThemeCycle;
    const value = await archive({ date: today, workspaceId });
    if (!value?.ok || value.latestArchivedDate !== today) throw new Error('当日题材尚未归档');
    return value.latestArchivedDate;
  });
  for (const name of ['hunter', 'signals']) {
    await runStep(name, async () => {
      const fn = deps[name] || (name === 'hunter'
        ? require('./market-hunter-engine.cjs').runSavedHunterTasks : require('./signal-matrix-engine.cjs').runScheduledSignalTasks);
      const value = await fn('post_close', { workspaceId });
      if (!value?.ok || (value.taskResults || value.results || []).some(task => !task.ok)) throw new Error('部分扫描任务失败');
      return value;
    });
  }

  const radar = steps.radar?.value;
  const latestCfg = loadSchedulerConfig();
  for (const [channel, hook] of Object.entries(latestCfg.webhooks || {})) {
    const name = 'push:' + channel;
    if (!hook.enabled) {
      if (steps[name]?.ok === false) delete steps[name];
      continue;
    }
    if (!hook.url) { steps[name] = { ok: false, error: '未配置推送地址' }; continue; }
    if (!radar) { steps[name] = { ok: false, error: '等待情绪扫描' }; continue; }
    await runStep(name, async () => {
      const node = radar.node;
      const s = radar.sentiment;
      const title = `【三库工作台盘后快照】${today} · ${node?.node || s.stage || '行情暂缺'}（${s.sentimentScore ?? '—'}分）`;
      const body = [`• 市场节点：${node?.node || '-'}（通道：${node?.channelLabel || '-'}，建议上限 ${node?.maxPositionPct ?? '-'}%）`,
        `• 盘面统计：红盘率 ${s.redRatePct ?? '-'}%｜涨停 ${s.ztCount ?? '-'} / 跌停 ${s.dtCount ?? '-'} / 炸板率 ${s.burstRatePct ?? '-'}%｜最高连板 ${s.maxBoard ?? '-'}板`,
        steps.packet?.ok ? `• 当日分钟包已落盘（${steps.packet.value}条）。` : '• 当日分钟包待补跑。'].join('\n');
      const sent = await (deps.notify || dispatchWebhookMessage)(title, body, channel);
      if (!sent?.some(item => item.channel === channel && item.ok)) throw new Error('推送未取得成功回执');
      return true;
    });
  }

  entry.complete = failed().length === 0;
  if (entry.complete) { entry.lastSuccessDate = today; entry.nextAttemptAt = null; }
  await save();
  const res = result();
  const signal = res.postCloseSignals;
  const detail = `节点 ${res.node?.node || '—'}，分钟行情 ${res.packetBars} 条`
    + (res.themeCycleArchived ? '，题材已归档' : '')
    + (signal?.taskCount > 0 ? `，${signal.taskCount} 项信号任务触发 ${signal.totalTriggers} 条` : '');
  res.log = appendSchedulerLog({ type: 'post_market', source, status: entry.complete ? 'ok' : 'partial',
    summary: `${today} ${entry.complete ? '盘后步骤已全部完成' : '盘后待补跑：' + res.failedLabels.join('、')}（${detail}）`, pushResults: res.pushResults });
  return res;
}

/**
 * 盘后/次日白天滞后披露数据自动回填（龙虎榜、DR001、央行逆回购、两融、沪深ETF官方份额）
 * 严格遵循方案 1：更新数据包与 HTML 简报，三库台账仅产出待确认提案。
 */
async function runDelayedBackfill(triggerSource = 'manual', opts = {}) {
  const stage = opts.stage || 'all';
  const pinnedWorkspaceId = opts.workspaceId
    ? path.resolve(String(opts.workspaceId).trim())
    : path.resolve(getActiveProjectRootReadOnly() || PATHS.projectRoot);
  const pinnedCtx = getPinnedWorkspaceContext({
    workspaceId: pinnedWorkspaceId,
    packetsDir: opts.packetsDir,
    exportHtmlDir: opts.exportHtmlDir,
    proposalsWritePath: opts.proposalsWritePath,
    proposalsReadPath: opts.proposalsReadPath,
    etfShareHistoryWritePath: opts.etfShareHistoryWritePath,
    etfShareHistoryReadPath: opts.etfShareHistoryReadPath,
    paths: opts.paths,
  });
  const batchOpts = {
    date: opts.date || null,
    stage,
    lookbackPackets: opts.lookbackPackets || 3,
    workspaceId: pinnedWorkspaceId,
    packetsDir: pinnedCtx.packetsDir,
    exportHtmlDir: pinnedCtx.exportHtmlDir,
    proposalsWritePath: pinnedCtx.proposalsWritePath,
    proposalsReadPath: pinnedCtx.proposalsReadPath,
    etfShareHistoryWritePath: pinnedCtx.etfShareHistoryWritePath,
    etfShareHistoryReadPath: pinnedCtx.etfShareHistoryReadPath,
    paths: pinnedCtx.paths,
  };

  let batch = null;
  let jobInfo = null;
  const runBatch = async (cancelOpts = {}) => {
    const res = await runDelayedBackfillBatch({ ...batchOpts, ...cancelOpts });
    if (!res || res.ok === false) {
      throw Object.assign(new Error(res?.error || '滞后回填执行失败'), {
        statusCode: res?.statusCode || (res?.cancelled ? 499 : 502),
        result: res ?? null,
      });
    }
    return res;
  };

  try {
    let resolveOutcome;
    const outcomePromise = new Promise((r) => {
      resolveOutcome = r;
    });
    const retryPayload = {
      stage,
      ...(batchOpts.date ? { date: batchOpts.date } : {}),
      lookbackPackets: batchOpts.lookbackPackets,
      workspaceId: pinnedWorkspaceId,
      packetsDir: pinnedCtx.packetsDir,
      exportHtmlDir: pinnedCtx.exportHtmlDir,
      proposalsWritePath: pinnedCtx.proposalsWritePath,
      proposalsReadPath: pinnedCtx.proposalsReadPath,
      etfShareHistoryWritePath: pinnedCtx.etfShareHistoryWritePath,
      etfShareHistoryReadPath: pinnedCtx.etfShareHistoryReadPath,
      paths: pinnedCtx.paths,
    };
    const started = startJob({
      kind: 'delayed_backfill',
      title: `定时滞后数据回填 (${stage}${batchOpts.date ? ` · ${batchOpts.date}` : ''})`,
      meta: { triggerSource, ...retryPayload },
      retryPayload,
      runner: async (ctx) => {
        const ac = new AbortController();
        const isCancelled = () => Boolean(ctx?.isCancelled?.() || ac.signal.aborted);
        ctx?.onCancel?.(() => {
          ac.abort();
          resolveOutcome({
            ok: false,
            error: Object.assign(new Error('定时滞后回填任务已取消'), { statusCode: 499, result: null }),
          });
        });
        try {
          const res = await runBatch({ isCancelled, signal: ac.signal });
          resolveOutcome({ ok: true, result: res });
          return res;
        } catch (err) {
          resolveOutcome({ ok: false, error: err });
          throw err;
        }
      },
    });
    const outcome = await outcomePromise;
    for (let i = 0; i < 8; i++) {
      const cur = getJob(started.id);
      if (!cur || (cur.status !== 'running' && cur.status !== 'queued')) break;
      await Promise.resolve();
    }
    jobInfo = getJob(started.id) || started;
    if (outcome.ok) {
      batch = outcome.result;
    } else {
      batch = outcome.error?.result || {
        ok: false,
        statusCode: outcome.error?.statusCode || 502,
        error: outcome.error?.message || '滞后回填执行失败',
        stage,
        checkedDates: [],
        totalFulfilled: 0,
        rerenderedCount: 0,
        results: [],
      };
    }
  } catch (err) {
    if (err?.statusCode === 429) {
      const logRec = appendSchedulerLog({
        type: 'delayed_backfill',
        source: triggerSource,
        status: 'deferred',
        summary: `滞后数据回填(${stage})已延后：${err?.message || '当前活跃后台任务数已达上限'}`,
      });
      return {
        ok: false,
        deferred: true,
        statusCode: 429,
        error: err?.message || '当前活跃后台任务数已达上限，请等待现有任务完成后再试',
        stage,
        checkedDates: [],
        totalFulfilled: 0,
        rerenderedCount: 0,
        results: [],
        pushResults: [],
        log: logRec,
      };
    }
    return {
      ok: false,
      statusCode: Number.isInteger(err?.statusCode) ? err.statusCode : 500,
      error: err?.message || '滞后回填启动失败',
      stage,
      checkedDates: [],
      totalFulfilled: 0,
      rerenderedCount: 0,
      results: [],
      pushResults: [],
      log: null,
    };
  }

  let pushResults = [];
  if (batch.totalFulfilled > 0 && opts.skipWebhook !== true) {
    const lines = [];
    for (const r of batch.results || []) {
      if (!r.newlyFulfilled?.length) continue;
      lines.push(`• ${r.tradeDate} 补齐 ${r.newlyFulfilled.length} 项：${r.newlyFulfilled.map((x) => x.label).join('、')}`);
    }
    if (batch.rerenderedCount > 0) lines.push(`• 已自动重渲染 ${batch.rerenderedCount} 份复盘 HTML 简报。`);
    lines.push('• 台账正文未静默改写，已生成待确认补录提案供人工审阅。');
    pushResults = await dispatchWebhookMessage(
      `【三库工作台·滞后数据自动回填】补齐 ${batch.totalFulfilled} 项`,
      lines.join('\n')
    ).catch(() => []);
  }
  const logRec =
    batch.totalFulfilled > 0 || batch.ok === false || triggerSource === 'manual'
      ? appendSchedulerLog({
          type: 'delayed_backfill',
          source: triggerSource,
          status: batch.ok === false ? 'failed' : 'ok',
          summary:
            batch.ok === false
              ? `滞后数据回填(${stage})失败：${batch.error || '部分或全部槽位失败'}`
              : `滞后数据回填(${stage})：检查 ${batch.checkedDates.length} 个交易日，新补齐 ${batch.totalFulfilled} 项，重渲染 HTML ${batch.rerenderedCount} 份`,
          pushResults,
        })
      : null;
  return { ...batch, pushResults, log: logRec, ...(jobInfo ? { job: jobInfo } : {}) };
}

/**
 * 盘后到期观察锚巡检与 AI 核验提案生成（绝对红线：仅生成 pending 提案，绝不自动写入三库/KB！）
 */
function anchorScanWorkspaceKey(root) {
  return process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
}

const anchorScanLocks = new Set();
const MAX_ANCHOR_RETRIES = 3;

async function runPostMarketAnchorScan(triggerSource = 'manual', opts = {}) {
  const today = opts.asOfDate || todayISO();
  const cfg = loadSchedulerConfig();
  const maxPerDay = Math.max(1, Math.min(10, Math.floor(Number(cfg.anchorScanMaxPerDay) || 5)));
  const runLimit = Math.max(1, Math.min(maxPerDay, Math.floor(Number(opts.maxPerDay) || maxPerDay)));
  const { loadWorkspace } = require('./knowledge-store.cjs');
  const { isValidCalendarDate } = require('./judgment-tracker.cjs');
  const { pinAnchorWorkspace, scanAllObservationAnchors, listAnchorProposals, runBatchAnchorAiVerification } =
    require('./observation-anchor-service.cjs');
  if (!isValidCalendarDate(today)) throw Object.assign(new Error('无效的巡检日期。'), { statusCode: 400 });
  const context = opts.context || pinAnchorWorkspace(opts.workspace);
  const { workspaceRoot } = context;
  const workspaceKey = anchorScanWorkspaceKey(workspaceRoot);
  const empty = { ok: true, date: today, attemptedCount: 0, succeededCount: 0, failedCount: 0, proposals: [] };
  if (anchorScanLocks.has(workspaceKey)) return { ...empty, skipped: 'running' };

  anchorScanLocks.add(workspaceKey);
  try {
    const previous = cfg.anchorScanByWorkspace?.[workspaceKey];
    const ledger = previous?.date === today ? previous : {
      date: today, attemptedCount: 0, succeededCount: 0, failedAnchorIds: [], retryCount: 0, attempts: {}, quota: runLimit, complete: false,
    };
    if (previous?.date > today) throw Object.assign(new Error('不能通过历史日期重置当前巡检限额。'), { statusCode: 409 });
    if (ledger.complete) return { ...empty, skipped: 'complete', ledger };

    const ws = opts.workspace || loadWorkspace({ readOnly: true, context });
    const scan = scanAllObservationAnchors(ws, { asOfDate: today, context });
    const pending = new Set(listAnchorProposals({ status: 'pending' }, context).map((proposal) => proposal.anchorId));
    const due = scan.anchors.filter((anchor) => anchor.urgency === 'due' && !pending.has(anchor.anchorId)).map((anchor) => anchor.anchorId);
    const retries = due.filter((id) => ledger.failedAnchorIds.includes(id) && ledger.attempts[id] <= MAX_ANCHOR_RETRIES);
    const available = Math.max(0, Math.min(ledger.quota ?? maxPerDay, maxPerDay) - Object.keys(ledger.attempts).length);
    const selected = [...retries, ...due.filter((id) => !ledger.attempts[id]).slice(0, available)].slice(0, runLimit);
    const persist = () => saveSchedulerConfigQueued({}, { workspaceRoot, ledger }, null, null, { workspaceKey });

    let result = empty;
    if (selected.length) {
      if (selected.some((id) => ledger.attempts[id])) ledger.retryCount++;
      for (const id of selected) ledger.attempts[id] = (ledger.attempts[id] || 0) + 1;
      ledger.attemptedCount += selected.length;
      // 预留尝试次数，进程中断后可从失败队列补跑。
      ledger.failedAnchorIds = [...new Set([...ledger.failedAnchorIds, ...selected])];
      await persist();
      result = await runBatchAnchorAiVerification({
        anchorIds: selected, maxCount: selected.length, providerOverride: opts.providerOverride,
        workspace: ws, context, asOfDate: today, deps: opts.deps || {},
      });
      const succeeded = new Set(result.proposals.map((proposal) => proposal.anchorId));
      ledger.succeededCount += succeeded.size;
      ledger.failedAnchorIds = ledger.failedAnchorIds.filter((id) => !succeeded.has(id) && !pending.has(id));
      for (const id of succeeded) pending.add(id);
    }
    ledger.failedAnchorIds = ledger.failedAnchorIds.filter((id) => due.includes(id) && !pending.has(id));
    ledger.complete = due.every((id) => pending.has(id) || ledger.attempts[id] > MAX_ANCHOR_RETRIES);
    await persist();

    let pushResults = [];
    if (result.succeededCount > 0 && opts.skipWebhook !== true) {
      const title = `【三库工作台·观察锚到期核验】新生成 ${result.succeededCount} 份待拍板提案`;
      const lines = [`巡检日期：${today}`, ...result.proposals.slice(0, 5).map((proposal) =>
        `${proposal.anchorTitle} → ${proposal.verdict}`)];
      pushResults = await dispatchWebhookMessage(title, lines.join('\n')).catch(() => []);
    }
    const logRec = selected.length || ledger.complete ? appendSchedulerLog({
      workspaceRoot, type: 'anchor_scan', source: triggerSource, status: result.failedCount ? 'failed' : 'ok',
      summary: `${today} 观察锚巡检：到期 ${due.length} 条，核验 ${result.attemptedCount} 条，成功 ${result.succeededCount} 条，失败 ${result.failedCount} 条`,
      pushResults,
    }) : null;
    return { ...result, date: today, dueCount: due.length, ledger, pushResults, log: logRec,
      ...(!selected.length && !ledger.complete ? { skipped: 'quota' } : {}) };
  } finally {
    anchorScanLocks.delete(workspaceKey);
  }
}

async function dispatchIntelWebhookSummary(batch) {
  if (!batch) return [];
  const s = batch.stats || {};
  const title = `【三库工作台·每日情报进化】新增 ${s.candidateCount || 0} 条候选入库建议（认知 ${s.cognitionCandidateCount || 0} / 方法论 ${s.methodologyCandidateCount || 0}）`;
  const lines = [
    `• 采集概览（自 ${batch.sinceDate}）：共拉取 ${s.totalFetched || 0} 条（新增 ${s.freshCount || 0} 条）｜星球 ${s.byChannel?.zsxq || 0} · 公众号 ${s.byChannel?.wechat || 0} · 本地日报 ${s.byChannel?.local_folder || 0} · 电报/RSS ${(s.byChannel?.public_feed || 0) + (s.byChannel?.rss || 0)}`,
  ];
  if (batch.aiSummaries?.cognition) lines.push(`• 行业认知摘要：${batch.aiSummaries.cognition}`);
  if (batch.aiSummaries?.methodology) lines.push(`• 方法论摘要：${batch.aiSummaries.methodology}`);
  const pendingTitles = (batch.candidates || []).slice(0, 6).map((c, i) => `${i + 1}. [${c.targetLibrary === 'cognition' ? '认知' : '方法论'}] ${c.title}`);
  if (pendingTitles.length > 0) {
    lines.push('• 待审阅候选：');
    lines.push(...pendingTitles);
  }
  lines.push('• 请打开三库工作台「情报信源与进化」勾选并通过 Diff 确认门一键入库。');
  return dispatchWebhookMessage(title, lines.join('\n'));
}

let schedulerTimer = null;
let tickBusy = false;
let lastSignalRealtimeScanAt = 0;
let lastIntradayPreheatAt = 0;
const globalMarketSyncRuns = new Map();

const GLOBAL_MARKET_SYNC_POOLS = Object.freeze({
  HK: Object.freeze(['hk_hsi', 'hk_hstech', 'hk_hscei']),
  US: Object.freeze(['us_sp500', 'us_ndx100', 'us_dji', 'us_sox', 'us_iwm']),
});

function subtractCalendarDaysIso(isoDate, days) {
  const ms = Date.parse(`${String(isoDate || '').slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDate;
  return new Date(ms - Math.max(1, Number(days) || 14) * 86400_000).toISOString().slice(0, 10);
}

function resolveLatestCompletedTradingDay(market, now = new Date()) {
  const mkt = String(market || '').trim().toUpperCase();
  const targetMin = 16 * 60 + 25;
  const session = evaluateMarketSession({
    market: mkt,
    now,
    taskCategory: 'trading_day_post_close',
    jobType: 'global_constituent_sync',
    targetMinuteOfDay: targetMin,
  });
  if (session.status === 'unknown_calendar') {
    return { allowed: false, targetDate: null, reason: 'unknown_calendar', session };
  }
  if (session.allowed && session.localDate) {
    return { allowed: true, targetDate: session.localDate, reason: 'post_close_today', session };
  }
  const prev = getPreviousTradingDay({ market: mkt, date: session.localDate });
  if (prev?.ok && prev.date) {
    return { allowed: true, targetDate: prev.date, reason: 'previous_completed_session', session };
  }
  return { allowed: false, targetDate: null, reason: prev?.reason || session.reason || 'no_trading_day', session };
}

async function runGlobalMarketConstituentSync(market = 'ALL', triggerSource = 'scheduler', opts = {}) {
  const rawMkt = String(market || 'ALL').trim().toUpperCase();
  const targetMarkets = rawMkt === 'ALL' ? ['HK', 'US'] : ['HK', 'US'].includes(rawMkt) ? [rawMkt] : [];
  if (!targetMarkets.length) {
    return { ok: false, error: `不支持的海外同步市场: ${market}` };
  }
  const deps = opts.deps || {};
  const nowDate = opts.now instanceof Date ? opts.now : new Date(Number(opts.now) || Date.now());
  const nowMs = nowDate.getTime();
  const lookbackDays = Math.max(5, Math.min(60, Math.trunc(Number(opts.lookbackDays) || 14)));
  const results = [];

  for (const mkt of targetMarkets) {
    const runKey = `global_sync::${mkt}`;
    if (globalMarketSyncRuns.has(runKey)) {
      results.push({ market: mkt, skipped: 'in_flight' });
      continue;
    }

    const readinessCheck = deps.readiness || (() => require('./intraday-temperature.cjs').inspectLocalMarketDbReadiness());
    const notReady = readinessCheck();
    if (notReady) {
      results.push({ market: mkt, skipped: notReady.code, reason: notReady.reason });
      continue;
    }

    const gate = deps.gate ? deps.gate(mkt, nowDate) : resolveLatestCompletedTradingDay(mkt, nowDate);
    const targetDate = opts.targetDate || gate.targetDate;
    if (!targetDate) {
      results.push({ market: mkt, skipped: gate.reason || 'no_target_date' });
      continue;
    }

    const cfg = loadSchedulerConfig();
    const prev = cfg.globalMarketSyncByMarket?.[mkt] || {};
    if (triggerSource === 'scheduler') {
      if (prev.lastSuccessDate && prev.lastSuccessDate >= targetDate) {
        results.push({ market: mkt, targetDate, skipped: 'already_synced' });
        continue;
      }
      if (prev.date === targetDate && Number(prev.nextAttemptAt) > nowMs) {
        results.push({ market: mkt, targetDate, skipped: 'backoff' });
        continue;
      }
    }

    const start = subtractCalendarDaysIso(targetDate, lookbackDays);
    const pools = Array.isArray(opts.pools) && opts.pools.length ? opts.pools : GLOBAL_MARKET_SYNC_POOLS[mkt];
    const attempts = prev.date === targetDate ? (Number(prev.attempts) || 0) + 1 : 1;
    const retryDelayMs = Math.min(240, 20 * 2 ** Math.min(attempts - 1, 3)) * 60_000;
    const entry = {
      date: targetDate,
      lastSuccessDate: prev.lastSuccessDate || null,
      attempts,
      nextAttemptAt: nowMs + retryDelayMs,
      syncedPools: [],
      failedPools: [],
    };
    await saveSchedulerConfigQueued({ globalMarketSyncByMarket: { [mkt]: entry } });

    const jobPromise = (async () => {
      const syncPool =
        deps.syncPool ||
        (async (universeId) => {
          const { executeUniverseSync } = require('./quant-bridge.cjs');
          const fakeCtx = {
            jobId: `sched-${mkt.toLowerCase()}-${universeId}-${Date.now()}`,
            isCancelled: () => false,
            setProgress: () => {},
            appendLog: () => {},
          };
          return await executeUniverseSync(
            { universeId, start, end: targetDate, resume: true, batchSize: 50, dataDir: opts.dataDir },
            fakeCtx
          );
        });

      const syncedPools = [];
      const failedPools = [];
      for (const poolId of pools) {
        try {
          const res = await syncPool(poolId, { start, end: targetDate, market: mkt });
          const st = res?.summary?.status || res?.status;
          if (res?.ok !== false && st !== 'failed') {
            syncedPools.push(poolId);
          } else {
            failedPools.push({ poolId, error: res?.error || res?.summary?.benchmarkError || 'sync_partial_or_failed' });
          }
        } catch (err) {
          failedPools.push({ poolId, error: String(err?.message || err).slice(0, 200) });
        }
      }

      if (syncedPools.length > 0) {
        try {
          const { invalidateBreadthCaches } = require('./market-temperature-engine.cjs');
          if (typeof invalidateBreadthCaches === 'function') invalidateBreadthCaches();
        } catch {
          // non-fatal
        }
      }

      const allOk = syncedPools.length === pools.length && failedPools.length === 0;
      entry.syncedPools = syncedPools;
      entry.failedPools = failedPools;
      if (allOk) {
        entry.lastSuccessDate = targetDate;
        entry.nextAttemptAt = null;
      }
      await saveSchedulerConfigQueued({ globalMarketSyncByMarket: { [mkt]: entry } });

      appendSchedulerLog({
        type: 'global_market_sync',
        source: triggerSource,
        status: allOk ? 'ok' : syncedPools.length > 0 ? 'partial' : 'failed',
        summary: `${mkt} 成分股增量同步 (${start}~${targetDate})：成功 ${syncedPools.length}/${pools.length} 池${
          failedPools.length ? `（待补：${failedPools.map((x) => x.poolId).join('、')}）` : ''
        }`,
      });

      return {
        ok: allOk,
        market: mkt,
        start,
        targetDate,
        syncedPools,
        failedPools,
      };
    })().finally(() => {
      globalMarketSyncRuns.delete(runKey);
    });

    globalMarketSyncRuns.set(runKey, jobPromise);
    results.push(await jobPromise);
  }

  return {
    ok: results.every((r) => r.ok !== false),
    results,
  };
}

async function runDueBackfillStage(stage, today, workspaceRoot, { now = Date.now, run = runDelayedBackfill } = {}) {
  const cfg = loadSchedulerConfig();
  const workspaceKey = anchorScanWorkspaceKey(workspaceRoot);
  const lastDateKey = stage === 'next_morning' ? 'lastMorningBackfillDate' : 'lastEveningBackfillDate';
  const previous = cfg.backfillByWorkspace?.[workspaceKey]?.[stage];
  const lastSuccessDate = previous?.lastSuccessDate || (Object.keys(cfg.backfillByWorkspace || {}).length === 0 ? cfg[lastDateKey] : null);
  if (lastSuccessDate === today || (previous?.date === today && previous.nextAttemptAt > now())) return;

  const attempts = previous?.date === today ? previous.attempts + 1 : 1;
  const retryDelayMs = Math.min(120, 15 * 2 ** Math.min(attempts - 1, 3)) * 60_000;
  const entry = { date: today, attempts, lastSuccessDate, nextAttemptAt: now() + retryDelayMs };
  const save = (patch) => saveSchedulerConfigQueued(patch, null, { workspaceKey, stage, entry }, null, { workspaceKey });
  // Persist before dispatch so restarting the process cannot turn a provider outage into a retry loop.
  await save({});
  const result = await run('scheduler', { stage, workspaceId: workspaceRoot });
  const isTerminalFailureSlot = (slot) =>
    Boolean(
      slot &&
        (slot.errorCode === 'history_unavailable' ||
          slot.errorCode === 'rolling_window_passed' ||
          slot.errorCode === 'permanently_unavailable' ||
          slot.status === 'permanently_unavailable' ||
          slot.terminalStatus === 'permanently_unavailable' ||
          (typeof slot.latestDisclosedDate === 'string' &&
            /^\d{4}-\d{2}-\d{2}$/.test(slot.latestDisclosedDate) &&
            slot.latestDisclosedDate > today))
    );
  if (result?.ok && !result.pendingSlots?.length) {
    entry.lastSuccessDate = today;
    entry.nextAttemptAt = null;
    await save({ [lastDateKey]: today });
  } else if (
    !result?.pendingSlots?.length &&
    ((result?.failedSlots?.length && result.failedSlots.every(isTerminalFailureSlot)) ||
      (result?.permanentlyUnavailableSlots?.length && !result?.failedSlots?.length))
  ) {
    // Terminal rolling-window miss (e.g., DR001 past rolling window): stop retrying for 24h instead of spinning.
    entry.nextAttemptAt = now() + 24 * 3600_000;
    entry.terminalBackoff = true;
    await save({});
  }
  return result;
}

async function schedulerTick() {
  if (tickBusy) return;
  const cfg = loadSchedulerConfig();
  const intelCfg = loadIntelConfig();
  if (
    !cfg.enabled &&
    !cfg.postMarketSnapshotEnabled &&
    !intelCfg.schedule?.enabled &&
    cfg.delayedBackfillEnabled === false &&
    cfg.globalMarketSyncEnabled === false
  ) {
    return;
  }
  tickBusy = true;
  try {
    const now = new Date();
    const gates = evaluateSchedulerGates(cfg, now);
    const today = gates.today;
    const hm = gates.hm;

    // 0) A 股开盘前/盘中自动预热实时三因子基线（非阻塞、每 5 分钟节流，消除首访「正在准备当日数据」）
    if (process.env.SRW_DISABLE_INTRADAY_PREHEAT !== '1' && Date.now() - lastIntradayPreheatAt >= 5 * 60_000) {
      lastIntradayPreheatAt = Date.now();
      try {
        const { preheatIntradayTemperature } = require('./intraday-temperature.cjs');
        if (typeof preheatIntradayTemperature === 'function') {
          preheatIntradayTemperature();
        }
      } catch {
        // non-fatal
      }
    }

    // 1) 盘中交易时段巡检（CN trading_session，法定休市及 unknown_calendar 自动阻断）
    if (cfg.enabled && cfg.intradayScanEnabled && gates.intraday.allowed) {
      const lastTs = cfg.lastIntradayScanAt ? new Date(cfg.lastIntradayScanAt).getTime() : 0;
      if (Date.now() - lastTs >= cfg.intradayIntervalMin * 60 * 1000) {
        await runIntradayScan('scheduler');
      }
    }

    // 1b) 盘中白盒信号矩阵实时任务（每3分钟节流，与引擎缓存对齐）
    if (cfg.enabled && gates.signalRealtime.allowed && Date.now() - lastSignalRealtimeScanAt >= 180 * 1000) {
      lastSignalRealtimeScanAt = Date.now();
      try {
        const signalEngine = require('./signal-matrix-engine.cjs');
        if (typeof signalEngine?.runScheduledSignalTasks === 'function') {
          await signalEngine.runScheduledSignalTasks('realtime');
        }
      } catch {
        // non-fatal
      }
    }

    // 2) 盘后快照与漏跑补跑（CN trading_day_post_close：法定交易日过了设定时间如 15:12 且今日尚未落盘）
    if (cfg.enabled && cfg.postMarketSnapshotEnabled && gates.postMarket.allowed) {
      await runPostMarketCapture('scheduler');
    }

    // The verified after-hours warehouse runs separately from radar, hunter tasks and webhooks.
    if (cfg.postMarketSnapshotEnabled && gates.temperatureClose.allowed) {
      const workspaceId = path.resolve(getActiveProjectRootReadOnly() || PATHS.projectRoot);
      const outcome = await runVerifiedTemperatureCapture({ workspaceId, today, now: now.getTime() });
      if (outcome.status === 'confirmed' || outcome.status === 'failed') {
        appendSchedulerLog({ type: 'temperature_close', source: 'scheduler',
          status: outcome.status === 'confirmed' ? 'ok' : 'failed',
          summary: outcome.error || `${outcome.day} 七池收盘温度已确认` });
      }
    }

    // 2a) 滞后数据自动回填：CN trading_day_post_close（次日白天 09:20 与晚间 17:45）
    if (cfg.delayedBackfillEnabled !== false) {
      const workspaceRoot = path.resolve(getActiveProjectRootReadOnly() || PATHS.projectRoot);
      if (gates.morningBackfill.allowed) await runDueBackfillStage('next_morning', today, workspaceRoot);
      if (gates.eveningBackfill.allowed) await runDueBackfillStage('evening', today, workspaceRoot);
    }

    // 2c) 港美股收盘后自动增量补数（仅补近 14 日缺口并同步更新 trade_calendar，维持 HK/US B/F 三因子）
    if (cfg.globalMarketSyncEnabled !== false && process.env.SRW_DISABLE_GLOBAL_MARKET_SYNC !== '1') {
      void runGlobalMarketConstituentSync('ALL', 'scheduler', { now }).catch((err) => {
        appendSchedulerLog({ type: 'global_market_sync', source: 'scheduler', status: 'failed', summary: err.message });
      });
    }

    // 2b) 盘后观察锚到期巡检与 AI 提案生成（仅生成 pending 提案，绝不自动写入三库/KB！）
    if (cfg.enabled && cfg.anchorScanEnabled !== false && gates.anchorScan.allowed) {
      void runPostMarketAnchorScan('scheduler').catch((err) => {
        appendSchedulerLog({ type: 'anchor_scan', source: 'scheduler', status: 'failed', summary: err.message });
      });
    }

    // 3) 每日情报信源定时采集与 AI 提纯（支持全周每天定时执行，如 20:30，并支持漏跑补跑）
    if (intelCfg.schedule?.enabled) {
      const intelTargetHm = Number(intelCfg.schedule.dailyHour ?? 20) * 60 + Number(intelCfg.schedule.dailyMinute ?? 30);
      if (hm >= intelTargetHm && !hasScheduledIntelRun(today)) {
        const res = await runIntelPipeline({
          trigger: 'scheduler',
          runAi: intelCfg.schedule.autoAiDistill !== false,
          syncWechatFirst: Boolean(intelCfg.schedule.autoWechatSync),
          lookbackDays: intelCfg.schedule.lookbackDays || 1,
        });
        let pushResults = [];
        if (intelCfg.schedule.pushWebhookSummary !== false && res?.batch) {
          pushResults = await dispatchIntelWebhookSummary(res.batch);
        }
        appendSchedulerLog({
          type: 'intel_daily',
          source: 'scheduler',
          status: 'ok',
          summary: `${today} 定时情报进化完成：拉取 ${res.batch?.stats?.totalFetched || 0} 条，产出 ${res.batch?.stats?.candidateCount || 0} 条待审阅候选`,
          pushResults,
        });
      }
    }
  } catch (err) {
    appendSchedulerLog({ type: 'error', source: 'scheduler', status: 'failed', summary: err.message });
  } finally {
    tickBusy = false;
  }
}

const alertClosePolls = new Map();
const ALERT_CLOSE_POLL_MS = 5 * 60_000;

async function runDueSessionAlertCloses({ workspaceId = getActiveProjectRootReadOnly(), now = Date.now(), review } = {}) {
  const key = anchorScanWorkspaceKey(workspaceId);
  const previous = alertClosePolls.get(key);
  if (previous?.running || now < (previous?.nextAttemptAt ?? 0)) return;
  const poll = { running: true, nextAttemptAt: now + ALERT_CLOSE_POLL_MS };
  alertClosePolls.set(key, poll);
  function logFailure(error, date) {
    appendSchedulerLog({ type: 'session_alert_close', source: 'scheduler', status: 'failed',
      summary: (date ? date + ' ' : '') + (error?.message || '预警收盘核验失败') });
  }
  try {
    const { resolveWorkspaceContext } = require('./session-tracker/store.cjs');
    const opts = {
      workspaceId,
      _frozenWorkspaceContext: resolveWorkspaceContext({ workspaceId }),
      supplementClosingPrices: require('./session-tracker/closing-remote.cjs').supplementClosingPrices,
    };
    const service = review || require('./session-tracker/closing-review.cjs');
    // Discover backlog from the workspace store on every poll, including attachments added after the close.
    // Individual instruments can close in different markets. The review service applies their own session clocks.
    const dates = await service.listSessionAlertCloseDates(opts);
    for (const date of [...dates].sort().reverse()) {
      try {
        await service.reconcileSessionAlertCloses(date, opts);
      } catch (error) {
        logFailure(error, date);
      }
    }
  } catch (error) {
    logFailure(error);
  } finally {
    poll.running = false;
  }
}

async function runBackgroundSchedulerTick(canRunBackground, canRunAutomation, {
  reviewCloses = runDueSessionAlertCloses, runAutomation = schedulerTick,
} = {}) {
  if (canRunBackground && !(await canRunBackground())) return;
  await Promise.all([
    reviewCloses(),
    (async () => {
      if (!canRunAutomation || await canRunAutomation()) await runAutomation();
    })(),
  ]);
}

function startBackgroundScheduler(canRunBackground, canRunAutomation) {
  if (schedulerTimer) return;
  const tick = () => runBackgroundSchedulerTick(canRunBackground, canRunAutomation)
    .catch(error => appendSchedulerLog({ type: 'error', source: 'scheduler', status: 'failed', summary: error.message }));
  schedulerTimer = setInterval(tick, 60 * 1000);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
  // 启动后 10 秒检查一次是否需要盘后漏跑补跑
  const bootTimer = setTimeout(tick, 10000);
  if (typeof bootTimer.unref === 'function') bootTimer.unref();
}

function getSchedulerStatus() {
  return {
    ok: true,
    config: getSanitizedSchedulerConfig(),
    inTradingWindow: isCnTradingWindow(),
    logs: loadSchedulerLogs(),
    recentBrowserNotifs: recentBrowserNotifs.slice(0, 10),
  };
}

module.exports = {
  loadSchedulerConfig,
  saveSchedulerConfig,
  saveSchedulerConfigQueued,
  withSchedulerConfigWriteLock,
  getSchedulerStatus,
  dispatchWebhookMessage,
  dispatchIntelWebhookSummary,
  runIntradayScan,
  runPostMarketCapture,
  runVerifiedTemperatureCapture,
  runDelayedBackfill,
  runDueBackfillStage,
  runPostMarketAnchorScan,
  runGlobalMarketConstituentSync,
  resolveLatestCompletedTradingDay,
  GLOBAL_MARKET_SYNC_POOLS,
  startBackgroundScheduler,
  runBackgroundSchedulerTick,
  runDueSessionAlertCloses,
  isCnTradingWindow,
  evaluateSchedulerGates,
};
