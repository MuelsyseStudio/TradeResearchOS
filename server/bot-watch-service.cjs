'use strict';

/**
 * Bot 自主定时任务调度器 + 实时盯盘预警与主动推送引擎
 *
 * 响应用户需求：
 * - 取消死板的 6 时段 AI 专家广场，改为完全可由用户（或聊天指令）给自己的 Bot（史莱姆/大肥鱼/开源伙伴）自由设定定时任务；
 * - Bot 加入盯盘与预警功能：支持在工作台任意页面设置价格/涨跌幅/量比/严重异动红线预警，也可一键转发工作台技术预警规则（见顶/破位/趋势线），触发时 Bot 主动弹窗气泡 + 写入聊天记录 + 同步 Windows 桌面悬浮宠物 + 可选推飞书/企微/钉钉/Bark！
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  APP_ROOT,
  getActiveProjectRootReadOnly,
  getStateDir,
  hasThreeLibraries,
  workspaceStateFile,
} = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { getEditionInfo } = require('./edition.cjs');
const {
  inferMarketMetaFromSecid,
  isUnsupportedAssetSecid,
  isCryptoSecid,
  cryptoPairFromSecid,
  fetchCryptoTickers,
} = require('./global-markets.cjs');
const { resolveStockQuery } = require('./stock-researcher.cjs');
const { dispatchWebhookMessage, loadSchedulerConfig } = require('./scheduler-service.cjs');
const { fetchEastmoneyJson } = require('./eastmoney-rate-limiter.cjs');
const { evaluateMarketSession, getLocalClockParts } = require('./equity-session-calendar.cjs');
const {
  runSessionRecipe,
  getHypothesesAtCutoff,
  resolveWorkspaceContext,
} = require('./session-tracker/engine.cjs');
const { getSessionRecipe } = require('./session-tracker/recipes.cjs');
const { formatPremarketFallback } = require('./memory/memory-context.cjs');

function resolveWorkspaceFileForId(workspaceId, fileName) {
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    return workspaceStateFile(fileName);
  }
  const targetResolved = path.resolve(workspaceId.trim());
  const currentActive = path.resolve(getActiveProjectRootReadOnly());
  if (targetResolved.toLowerCase() === currentActive.toLowerCase()) {
    return workspaceStateFile(fileName);
  }
  const baseDir = getStateDir();
  const defRoot = process.env.SRW_DATA_DIR
    ? path.resolve(process.env.SRW_DATA_DIR)
    : hasThreeLibraries(path.resolve(APP_ROOT, '..'))
    ? path.resolve(APP_ROOT, '..')
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return path.join(baseDir, fileName);
  }
  const subWsRoot = path.resolve(baseDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portableFile = path.join(baseDir, `ws-sub-${portableHash}-${fileName}`);
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyFile = path.join(baseDir, `ws-${legacyHash}-${fileName}`);
    return fs.existsSync(portableFile) || !fs.existsSync(legacyFile) ? portableFile : legacyFile;
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(baseDir, `ws-${hash}-${fileName}`);
}

function getAlertsPath(workspaceId = null) {
  return resolveWorkspaceFileForId(workspaceId, 'bot-watch-alerts.local.json');
}
function getSchedulesPath(workspaceId = null) {
  return resolveWorkspaceFileForId(workspaceId, 'bot-schedules.local.json');
}
function getNotifsPath(workspaceId = null) {
  return resolveWorkspaceFileForId(workspaceId, 'bot-notifications.local.json');
}
function getBotStorePath(workspaceId = null) {
  return resolveWorkspaceFileForId(workspaceId, 'slime-bot.local.json');
}

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

const ALERT_CONDITIONS = [
  { id: 'price_above', labelZh: '价格突破上限 ≥', labelEn: 'Price >= Target', unit: '' },
  { id: 'price_below', labelZh: '价格跌破下限 ≤', labelEn: 'Price <= Target', unit: '' },
  { id: 'pct_above', labelZh: '盘中涨幅达 ≥', labelEn: 'Intraday Change >= %', unit: '%' },
  { id: 'pct_below', labelZh: '盘中跌幅达 ≤', labelEn: 'Intraday Change <= %', unit: '%' },
  { id: 'vol_ratio_above', labelZh: '放量异动（量比 ≥）', labelEn: 'Volume Ratio >=', unit: 'x' },
  { id: 'ma_above', labelZh: '价格站上均线（≥ MA）', labelEn: 'Price >= MA(N)', unit: '日' },
  { id: 'ma_below', labelZh: '价格跌破均线（≤ MA）', labelEn: 'Price <= MA(N)', unit: '日' },
];

const ALERT_CONDITION_ALIASES = Object.freeze({
  price_above_ma: 'ma_above',
  price_below_ma: 'ma_below',
});

const ALERT_CHANNELS = Object.freeze(['signal_stream', 'feishu', 'bark', 'webhook']);
const ALERT_SCHEDULE_MODES = Object.freeze(['market_hours', 'all_day']);
const ALERT_LOGICS = Object.freeze(['AND', 'OR']);

const MIN_NEWS_POLL_INTERVAL_SEC = 60;
const MAX_NEWS_POLL_INTERVAL_SEC = 1800;
const DEFAULT_NEWS_POLL_INTERVAL_SEC = 180;
const MAX_NEWS_SEEN_IDS = 200;
const MAX_NEWS_RECENT_ITEMS = 25;

const NEWS_STREAM_SOURCES = Object.freeze([
  {
    id: 'wscn_astock',
    labelZh: '华尔街见闻 · A股快讯',
    labelEn: 'WSCN A-Share Wire',
    descZh: 'A股盘面催化、政策动态与重要标红快讯',
    requiresCommunityScrapers: true,
  },
  {
    id: 'wscn_global',
    labelZh: '华尔街见闻 · 全球宏观科技',
    labelEn: 'WSCN Global Macro & Tech',
    descZh: '美联储、美股科技巨头、AI算力与大宗重磅快讯',
    requiresCommunityScrapers: true,
  },
  {
    id: 'em_important',
    labelZh: '东财 7×24 · 产业宏观要闻',
    labelEn: 'Eastmoney Macro & Industry',
    descZh: '国内宏观政策、产业部委与行业供需快讯',
    requiresCommunityScrapers: true,
  },
  {
    id: 'em_company',
    labelZh: '东财 7×24 · 上市公司重磅公告',
    labelEn: 'Eastmoney Company Filings',
    descZh: '回购、业绩预告、大额订单、产能扩建与并购快讯',
    requiresCommunityScrapers: true,
  },
  {
    id: 'rss',
    labelZh: '情报中心已启用 RSS 订阅',
    labelEn: 'Enabled Intel Hub RSS Feeds',
    descZh: '同步推送你在情报信源中心勾选的公开/合规 RSS 订阅',
    requiresCommunityScrapers: false,
  },
]);
const DEFAULT_NEWS_SOURCE_IDS = Object.freeze(NEWS_STREAM_SOURCES.map((s) => s.id));
const VALID_NEWS_SOURCE_SET = new Set(DEFAULT_NEWS_SOURCE_IDS);
const IMPORTANT_EM_NEWS_RE = /重磅|央行|国常会|证监会|发改委|工信部|美联储|降息|降准|关税|制裁|涨停|业绩|预增|预盈|回购|增持|并购|重组|大单|中标|订单|算力|光模块|芯片|半导体|机器人|核查|停牌/;

const SCHEDULE_TEMPLATES = [
  {
    id: 'tpl_premarket',
    name: '盘前早报与异动排雷',
    nameEn: 'Pre-Market Brief & Anomaly Check',
    timeHHMM: '08:30',
    weekdaysOnly: true,
    taskType: 'premarket_brief',
    prompt: '汇总隔夜美股/台韩欧股与全球期货核心异动，检查自选与高连板股的严重异动红线（卡片174），给出今日开盘 3 条观察重点。',
  },
  {
    id: 'tpl_auction',
    name: '竞价异动与主线快扫',
    nameEn: 'Opening Auction Pulse',
    timeHHMM: '09:27',
    weekdaysOnly: true,
    taskType: 'market_pulse',
    prompt: '扫描今日自选股与连板梯队开盘竞价强弱，标出大幅高开/核按钮风险标的并给出仓位提醒。',
  },
  {
    id: 'tpl_midday',
    name: '午盘温度与资金总结',
    nameEn: 'Midday Temperature Summary',
    timeHHMM: '12:30',
    weekdaysOnly: true,
    taskType: 'midday_check',
    prompt: '播报半日两市成交额与盘面温度、半日资金面代理观察（明确区分大单二级代理与 ETF 二级估算，官方 ETF 份额以盘后披露为准）、炸板率变化，给出下午盯盘重点。',
  },
  {
    id: 'tpl_close',
    name: '收盘连板复盘与自选诊断',
    nameEn: 'Market Close Review',
    timeHHMM: '15:30',
    weekdaysOnly: true,
    taskType: 'close_review',
    prompt: '总结今日涨跌停与连板天梯高度、昨日涨停溢价及自选股收盘强弱，提示触发技术预警的标的。',
  },
];

const LEGACY_MIDDAY_PROMPT_RE = /^播报半日两市成交额与盘面温度、主力净流入前三方向、炸板率变化，给出下午盯盘重点。$/;

function getShanghaiClockParts(input = new Date()) {
  const baseMs = input instanceof Date ? input.getTime() : Number(input);
  const ms = Number.isFinite(baseMs) ? baseMs : Date.now();
  const sh = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const year = sh.getUTCFullYear();
  const month = pad(sh.getUTCMonth() + 1);
  const day = pad(sh.getUTCDate());
  const hour = sh.getUTCHours();
  const minute = sh.getUTCMinutes();
  const second = pad(sh.getUTCSeconds());
  const dateStr = `${year}-${month}-${day}`;
  const hhmm = `${pad(hour)}:${pad(minute)}`;
  return {
    dateStr,
    hhmm,
    dayOfWeek: sh.getUTCDay(),
    minutesOfDay: hour * 60 + minute,
    iso: `${dateStr}T${hhmm}:${second}+08:00`,
  };
}

function nowOffsetISO(now = new Date()) {
  return getShanghaiClockParts(now).iso;
}

function readJson(p, fallback) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    // ignore
  }
  return fallback;
}

function writeJson(p, obj) {
  require('./backup-zip-service.cjs').assertRestoreRecoveryClean('bot-watch.save');
  atomicWriteFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function isCnTradingHour(now = new Date()) {
  const session = evaluateMarketSession({
    market: 'CN',
    now,
    taskCategory: 'trading_session',
    slotOrRuleId: 'bot_watch_cn',
    preBufferMin: 15,
    postBufferMin: 10,
  });
  return session.allowed;
}

function resolveAlertMarketKey(alert) {
  const rawMk = String(alert?.marketKind || '').trim().toUpperCase();
  const mk =
    rawMk ||
    (alert?.secid ? String(inferMarketMetaFromSecid(alert.secid)?.marketKind || 'CN').trim().toUpperCase() : 'CN');
  if (mk === 'CRYPTO') return 'CRYPTO';
  if (mk === 'CN' || mk === 'HK' || mk === 'US') return mk;
  return 'GLOBAL';
}

function evaluateBotWatchScheduleGate(task, now = new Date()) {
  const clock = getLocalClockParts(now, 'CN');
  const gate = evaluateMarketSession({
    taskCategory: 'calendar_weekday',
    now,
    reminderId: task?.id || 'reminder',
  });
  if (!task || !task.enabled) {
    return { ...gate, allowed: false, reason: 'disabled' };
  }
  if (task.weekdaysOnly && !gate.allowed) {
    return { ...gate, allowed: false, reason: 'calendar_weekend' };
  }
  if (task.lastRunDate === clock.dateStr) {
    return { ...gate, allowed: false, reason: 'already_ran_today' };
  }
  const timeMatch = !task.timeHHMM || task.timeHHMM === clock.hhmm;
  return {
    ...gate,
    allowed: timeMatch,
    reason: timeMatch ? 'calendar_weekday_due' : 'not_due_minute',
  };
}

function parseHHMMToMinutes(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = /^(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

function normalizeConditionId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const mapped = ALERT_CONDITION_ALIASES[s] || s;
  return ALERT_CONDITIONS.some((c) => c.id === mapped) ? mapped : null;
}

function normalizeAlertLogic(raw) {
  const s = String(raw || 'AND').trim().toUpperCase();
  return ALERT_LOGICS.includes(s) ? s : 'AND';
}

function normalizeScheduleMode(raw) {
  const s = String(raw || 'market_hours').trim().toLowerCase();
  return ALERT_SCHEDULE_MODES.includes(s) ? s : 'market_hours';
}

function normalizeMaxTriggersPerDay(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    throw new Error('每日最大触发次数必须为大于等于 1 的整数');
  }
  return Math.min(999, n);
}

function normalizeExpiresAt(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{2}:\d{2}$/.test(s)) {
    if (parseHHMMToMinutes(s) === null) {
      throw new Error('到期时间 HH:mm 格式不合法（范围 00:00–23:59）');
    }
    return s;
  }
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    const normalized = `${s.replace(' ', 'T')}${s.length === 16 ? ':00' : ''}+08:00`;
    if (!Number.isFinite(Date.parse(normalized))) {
      throw new Error('到期时间 ISO 格式不合法');
    }
    return normalized;
  }
  if (Number.isFinite(Date.parse(s))) {
    return s;
  }
  throw new Error('到期时间格式不合法，请填写 HH:mm 或 ISO 日期时间');
}

function normalizeQuietHours(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') {
    throw new Error('静默时段需为 { start: "HH:mm", end: "HH:mm" } 对象');
  }
  const start = String(raw.start || '').trim();
  const end = String(raw.end || '').trim();
  if (!start && !end) return null;
  if (parseHHMMToMinutes(start) === null || parseHHMMToMinutes(end) === null) {
    throw new Error('静默时段起止时间需为合法 HH:mm 格式（如 22:30 至 08:00）');
  }
  return { start, end };
}

function normalizeAlertChannels(rawChannels, legacyNotifyWebhook = false) {
  if (Array.isArray(rawChannels) && rawChannels.length > 0) {
    const dedup = [];
    for (const ch of rawChannels) {
      const k = String(ch || '').trim().toLowerCase();
      if (ALERT_CHANNELS.includes(k) && !dedup.includes(k)) {
        dedup.push(k);
      }
    }
    if (dedup.length === 0) {
      throw new Error('至少选择一个有效的预警推送渠道（signal_stream / feishu / bark / webhook）');
    }
    return dedup;
  }
  return legacyNotifyWebhook ? ['signal_stream', 'webhook'] : ['signal_stream'];
}

function validateConditionSpec(spec, { allowFallbackCondition = false } = {}) {
  const condId = normalizeConditionId(spec?.condition) || (allowFallbackCondition ? 'price_above' : null);
  if (!condId) {
    throw new Error(`不支持的预警条件类型：${spec?.condition || '(空)'}`);
  }
  const rawThreshold = spec?.threshold;
  if (rawThreshold === '' || rawThreshold === null || rawThreshold === undefined) {
    throw new Error('请填写合法的预警触发数值（不能为空）');
  }
  const threshold = Number(rawThreshold);
  if (!Number.isFinite(threshold)) {
    throw new Error('请填写合法的预警触发数值');
  }
  if ((condId === 'price_above' || condId === 'price_below') && threshold <= 0) {
    throw new Error('价格预警阈值必须为大于 0 的正数');
  }
  if (condId === 'vol_ratio_above' && threshold <= 0) {
    throw new Error('量比预警阈值必须为大于 0 的正数');
  }
  if ((condId === 'ma_above' || condId === 'ma_below') && (!Number.isInteger(threshold) || threshold < 1 || threshold > 250)) {
    throw new Error('均线周期必须为 1–250 的正整数（如 5 / 10 / 20 / 60）');
  }
  const out = { condition: condId, threshold };
  if (spec?.maValue !== undefined && spec?.maValue !== null && Number.isFinite(Number(spec.maValue)) && Number(spec.maValue) > 0) {
    out.maValue = round2(spec.maValue);
  }
  return out;
}

function normalizeAlertConditions(input = {}) {
  if (Array.isArray(input.conditions) && input.conditions.length > 0) {
    return input.conditions.slice(0, 8).map((c) => validateConditionSpec(c, { allowFallbackCondition: false }));
  }
  return [
    validateConditionSpec(
      { condition: input.condition, threshold: input.threshold, maValue: input.maValue },
      { allowFallbackCondition: true }
    ),
  ];
}

function getEffectiveAlertConditions(alert) {
  if (Array.isArray(alert?.conditions) && alert.conditions.length > 0) {
    return alert.conditions;
  }
  return [{ condition: alert?.condition || 'price_above', threshold: Number(alert?.threshold) }];
}

function getEffectiveAlertChannels(alert) {
  if (Array.isArray(alert?.channels) && alert.channels.length > 0) {
    return alert.channels.filter((c) => ALERT_CHANNELS.includes(String(c).toLowerCase()));
  }
  return alert?.notifyWebhook ? ['signal_stream', 'webhook'] : ['signal_stream'];
}

function getAlertMarketDateKey(alert, now = new Date()) {
  const mkt = resolveAlertMarketKey(alert);
  return getLocalClockParts(now, mkt === 'CRYPTO' ? 'CN' : mkt).dateStr;
}

function isAlertExpired(alert, now = new Date()) {
  if (!alert || !alert.expiresAt) return false;
  const exp = String(alert.expiresAt).trim();
  if (!exp) return false;
  if (/^\d{2}:\d{2}$/.test(exp)) {
    const expMin = parseHHMMToMinutes(exp);
    if (expMin === null) return false;
    const mkt = resolveAlertMarketKey(alert);
    const clock = getLocalClockParts(now, mkt === 'CRYPTO' ? 'CN' : mkt);
    return clock.minutesOfDay >= expMin;
  }
  const parsed = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(exp)
    ? Date.parse(`${exp.replace(' ', 'T')}${exp.length === 16 ? ':00' : ''}+08:00`)
    : Date.parse(exp);
  if (!Number.isFinite(parsed)) return false;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  return Number.isFinite(nowMs) && nowMs >= parsed;
}

function isWithinQuietHours(quietHours, now = new Date(), tzOrMarket = 'CN') {
  if (!quietHours || typeof quietHours !== 'object') return false;
  const startMin = parseHHMMToMinutes(quietHours.start);
  const endMin = parseHHMMToMinutes(quietHours.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const curMin = getLocalClockParts(now, tzOrMarket).minutesOfDay;
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  // Cross-midnight quiet window (e.g., 22:30 - 08:00)
  return curMin >= startMin || curMin < endMin;
}

function evaluateSingleCondition(condSpec, quoteSnapshot = {}) {
  const cond = normalizeConditionId(condSpec?.condition) || String(condSpec?.condition || '');
  const threshold = Number(condSpec?.threshold);
  const price = quoteSnapshot.price ?? null;
  const pct = quoteSnapshot.pct ?? null;
  const volRatio = quoteSnapshot.volRatio ?? null;
  const maMap = quoteSnapshot.maMap && typeof quoteSnapshot.maMap === 'object' ? quoteSnapshot.maMap : {};

  if (cond === 'price_above' && price != null) {
    return {
      condition: cond,
      threshold,
      actualVal: price,
      hit: price >= threshold,
      desc: `现价 ${price} 突破设定上限 ${threshold}`,
    };
  }
  if (cond === 'price_below' && price != null) {
    return {
      condition: cond,
      threshold,
      actualVal: price,
      hit: price <= threshold,
      desc: `现价 ${price} 跌破设定下限 ${threshold}`,
    };
  }
  if (cond === 'pct_above' && pct != null) {
    return {
      condition: cond,
      threshold,
      actualVal: pct,
      hit: pct >= threshold,
      desc: `盘中涨幅 ${pct >= 0 ? '+' : ''}${pct}% 达到预警线 +${threshold}%`,
    };
  }
  if (cond === 'pct_below' && pct != null) {
    return {
      condition: cond,
      threshold,
      actualVal: pct,
      hit: pct <= threshold,
      desc: `盘中跌幅 ${pct}% 触及止损预警线 ${threshold}%`,
    };
  }
  if (cond === 'vol_ratio_above' && volRatio != null) {
    return {
      condition: cond,
      threshold,
      actualVal: volRatio,
      hit: volRatio >= threshold,
      desc: `盘中量比放大至 ${volRatio}x（预警线 ${threshold}x）`,
    };
  }
  if ((cond === 'ma_above' || cond === 'ma_below') && price != null && Number.isFinite(threshold) && threshold >= 1) {
    const period = Math.round(threshold);
    const rawMa =
      maMap[period] ??
      maMap[String(period)] ??
      quoteSnapshot[`ma${period}`] ??
      quoteSnapshot[`MA${period}`] ??
      condSpec?.maValue ??
      null;
    const maVal = rawMa != null && Number.isFinite(Number(rawMa)) ? round2(rawMa) : null;
    if (maVal != null && maVal > 0) {
      if (cond === 'ma_above') {
        return {
          condition: cond,
          threshold: period,
          actualVal: price,
          maValue: maVal,
          hit: price >= maVal,
          desc: `现价 ${price} 站上 MA${period}(${maVal})`,
        };
      }
      return {
        condition: cond,
        threshold: period,
        actualVal: price,
        maValue: maVal,
        hit: price <= maVal,
        desc: `现价 ${price} 跌破 MA${period}(${maVal})`,
      };
    }
  }
  return {
    condition: cond,
    threshold,
    actualVal: null,
    hit: false,
    desc: '',
  };
}

function evaluateCompoundAlertConditions(alert, quoteSnapshot = {}) {
  const logic = normalizeAlertLogic(alert?.logic);
  const conditions = getEffectiveAlertConditions(alert);
  const results = conditions.map((c) => evaluateSingleCondition(c, quoteSnapshot));
  const hit = logic === 'OR' ? results.some((r) => r.hit) : results.length > 0 && results.every((r) => r.hit);
  const matched = results.filter((r) => r.hit);
  const isCompound = conditions.length > 1;
  const primaryVal = results[0]?.actualVal ?? quoteSnapshot.price ?? null;
  const ruleCondition = isCompound
    ? `${logic}(${conditions.map((c) => `${c.condition}:${c.threshold}`).join(', ')})`
    : String(conditions[0]?.condition || alert?.condition || 'price_alert');
  const threshold = conditions[0]?.threshold ?? alert?.threshold ?? null;
  const joiner = logic === 'OR' ? ' 或 ' : ' 且 ';
  const descParts = (matched.length > 0 ? matched : results).map((r) => r.desc).filter(Boolean);
  const desc = descParts.join(joiner);
  const isHighRisk = conditions.some((c) => String(c.condition || '').includes('below'));
  return {
    hit,
    actualVal: primaryVal,
    desc,
    ruleCondition,
    threshold,
    isCompound,
    isHighRisk,
    logic,
    conditionResults: results,
  };
}

function evaluateBotWatchAlertsGate(alStore, now = new Date()) {
  const alerts = Array.isArray(alStore?.alerts) ? alStore.alerts.filter((a) => a && a.enabled) : [];
  const techGate = evaluateMarketSession({
    market: 'CN',
    now,
    taskCategory: 'trading_session',
    slotOrRuleId: 'technical_rules',
    preBufferMin: 15,
    postBufferMin: 10,
  });
  const shouldScanTech = Boolean(alStore?.forwardTechnicalRules) && techGate.allowed;

  const activeAlertMarkets = [];
  const allDayAlertIds = [];
  const expiredAlertIds = [];
  const blockedAlertGates = [];
  const cryptoEnabled = getEditionInfo().features.crypto;
  let shouldEvalAlerts = false;

  for (const al of alerts) {
    if (isAlertExpired(al, now)) {
      expiredAlertIds.push(al.id);
      continue;
    }
    const mkt = resolveAlertMarketKey(al);
    if (mkt === 'CRYPTO') {
      if (cryptoEnabled) {
        shouldEvalAlerts = true;
        activeAlertMarkets.push('CRYPTO');
      }
      continue;
    }
    if (normalizeScheduleMode(al.scheduleMode) === 'all_day') {
      shouldEvalAlerts = true;
      allDayAlertIds.push(al.id);
      continue;
    }
    const g = evaluateMarketSession({
      market: mkt,
      now,
      taskCategory: 'trading_session',
      slotOrRuleId: al.id || mkt,
      preBufferMin: 15,
      postBufferMin: 10,
    });
    if (g.allowed) {
      shouldEvalAlerts = true;
      activeAlertMarkets.push(mkt);
    } else {
      blockedAlertGates.push(g);
    }
  }

  return {
    shouldScanTech,
    shouldEvalAlerts,
    techGate,
    activeAlertMarkets: [...new Set(activeAlertMarkets)],
    allDayAlertIds,
    expiredAlertIds,
    blockedAlertGates,
    hasUnknownCalendar:
      techGate.status === 'unknown_calendar' ||
      blockedAlertGates.some((g) => g.status === 'unknown_calendar'),
  };
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

// ============================================================================
// 1. 预警规则存取（支持全局技术预警转发开关 + 个股/期货价格/涨跌/量比规则）
// ============================================================================

const MIN_POLL_INTERVAL_SEC = 20;
const MAX_POLL_INTERVAL_SEC = 600;
const DEFAULT_POLL_INTERVAL_SEC = 120;

function clampPollIntervalSec(raw, fallback = DEFAULT_POLL_INTERVAL_SEC) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, Math.round(n)));
}

function clampNewsPollIntervalSec(raw, fallback = DEFAULT_NEWS_POLL_INTERVAL_SEC) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_NEWS_POLL_INTERVAL_SEC, Math.min(MAX_NEWS_POLL_INTERVAL_SEC, Math.round(n)));
}

function sanitizeSafeNewsUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
  } catch {
    // ignore invalid url
  }
  return '';
}

function stripSimpleHtml(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeNewsKeywords(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
    ? raw.split(/[,，、;\n\s]+/)
    : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').trim().slice(0, 40);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 30) break;
  }
  return out;
}

function normalizeNewsStreamConfig(raw = {}) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawSources = Array.isArray(obj.sources)
    ? [...new Set(obj.sources.map((s) => String(s || '').trim()).filter((s) => VALID_NEWS_SOURCE_SET.has(s)))]
    : null;
  const maxPushNum = Number(obj.maxPushPerCycle);
  const maxPushPerCycle = Number.isFinite(maxPushNum) ? Math.max(1, Math.min(8, Math.round(maxPushNum))) : 3;
  const channels = normalizeAlertChannels(obj.channels, Boolean(obj.notifyWebhook));
  const quietHours = normalizeQuietHours(obj.quietHours);
  const seenIds = Array.isArray(obj.seenIds)
    ? [...new Set(obj.seenIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(-MAX_NEWS_SEEN_IDS)
    : [];
  const recentItems = Array.isArray(obj.recentItems)
    ? obj.recentItems
        .filter((it) => it && typeof it === 'object' && (it.title || it.summary))
        .slice(0, MAX_NEWS_RECENT_ITEMS)
        .map((it) => ({
          id: String(it.id || ''),
          sourceId: String(it.sourceId || ''),
          sourceName: String(it.sourceName || ''),
          title: String(it.title || '').slice(0, 160),
          summary: String(it.summary || '').slice(0, 300),
          url: sanitizeSafeNewsUrl(it.url),
          publishedAt: String(it.publishedAt || ''),
          timestamp: Number(it.timestamp) || 0,
          important: Boolean(it.important),
          matchedKeywords: Array.isArray(it.matchedKeywords) ? it.matchedKeywords.slice(0, 8) : [],
          pushed: Boolean(it.pushed),
        }))
    : [];
  return {
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : true,
    sources: rawSources && rawSources.length > 0 ? rawSources : [...DEFAULT_NEWS_SOURCE_IDS],
    keywords: normalizeNewsKeywords(obj.keywords),
    matchWatchlist: Boolean(obj.matchWatchlist),
    importantOnly: obj.importantOnly !== false,
    pollIntervalSec: clampNewsPollIntervalSec(obj.pollIntervalSec, DEFAULT_NEWS_POLL_INTERVAL_SEC),
    maxPushPerCycle,
    channels,
    quietHours,
    lastPolledAt: obj.lastPolledAt || null,
    lastPushedAt: obj.lastPushedAt || null,
    lastError: obj.lastError || null,
    seenIds,
    recentItems,
  };
}

function loadWatchAlertsStore(filePath = getAlertsPath()) {
  const raw = readJson(filePath, null);
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: true,
      forwardTechnicalRules: false,
      forwardAnomalyRedline: true,
      pollIntervalSec: DEFAULT_POLL_INTERVAL_SEC,
      alerts: [],
      techCooldownMap: {},
      newsStream: normalizeNewsStreamConfig(),
      updatedAt: null,
    };
  }
  return {
    enabled: raw.enabled !== false,
    forwardTechnicalRules: Boolean(raw.forwardTechnicalRules),
    forwardAnomalyRedline: raw.forwardAnomalyRedline !== false,
    pollIntervalSec: clampPollIntervalSec(raw.pollIntervalSec, DEFAULT_POLL_INTERVAL_SEC),
    alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
    techCooldownMap: raw.techCooldownMap && typeof raw.techCooldownMap === 'object' ? raw.techCooldownMap : {},
    newsStream: normalizeNewsStreamConfig(raw.newsStream),
    updatedAt: raw.updatedAt || null,
  };
}

function saveWatchAlertsStore(store, filePath = getAlertsPath()) {
  const payload = {
    ...store,
    updatedAt: nowOffsetISO(),
  };
  writeJson(filePath, payload);
  return payload;
}

function updateWatchSettings(patch = {}) {
  const store = loadWatchAlertsStore();
  if (typeof patch.enabled === 'boolean') store.enabled = patch.enabled;
  if (typeof patch.forwardTechnicalRules === 'boolean') store.forwardTechnicalRules = patch.forwardTechnicalRules;
  if (typeof patch.forwardAnomalyRedline === 'boolean') store.forwardAnomalyRedline = patch.forwardAnomalyRedline;
  if (patch.pollIntervalSec != null) {
    store.pollIntervalSec = clampPollIntervalSec(patch.pollIntervalSec, DEFAULT_POLL_INTERVAL_SEC);
  }
  if (patch.newsStream && typeof patch.newsStream === 'object' && !Array.isArray(patch.newsStream)) {
    const prevNews = normalizeNewsStreamConfig(store.newsStream);
    const nextPatch = { ...patch.newsStream };
    if (nextPatch.resetSeen === true) {
      nextPatch.seenIds = [];
    }
    delete nextPatch.resetSeen;
    store.newsStream = normalizeNewsStreamConfig({
      ...prevNews,
      ...nextPatch,
      seenIds: nextPatch.seenIds !== undefined ? nextPatch.seenIds : prevNews.seenIds,
      recentItems: nextPatch.recentItems !== undefined ? nextPatch.recentItems : prevNews.recentItems,
      lastPolledAt: nextPatch.lastPolledAt !== undefined ? nextPatch.lastPolledAt : prevNews.lastPolledAt,
      lastPushedAt: nextPatch.lastPushedAt !== undefined ? nextPatch.lastPushedAt : prevNews.lastPushedAt,
      lastError: nextPatch.lastError !== undefined ? nextPatch.lastError : prevNews.lastError,
    });
  }
  return saveWatchAlertsStore(store);
}

async function upsertWatchAlert(input = {}, lookup = resolveStockQuery) {
  const pinnedWorkspaceId =
    typeof input.workspaceId === 'string' && input.workspaceId.trim()
      ? path.resolve(input.workspaceId.trim())
      : path.resolve(getActiveProjectRootReadOnly());
  const boundAlertsPath = getAlertsPath(pinnedWorkspaceId);
  let secid = String(input.secid || '').trim();
  let name = String(input.name || '').trim();
  let code = String(input.code || '').trim();
  let secuCode = String(input.secuCode || '').trim();
  let marketKind = String(input.marketKind || '').trim();
  let currency = String(input.currency || '').trim();

  if (!secid && input.query) {
    const resolved = await lookup(String(input.query).trim());
    require('./backup-zip-service.cjs').assertRestoreRecoveryClean('bot-watch.save');
    if (!resolved?.resolved || !resolved.secid) {
      throw new Error(`无法识别预警标的：${input.query}`);
    }
    secid = resolved.secid;
    name = name || resolved.name;
    code = code || resolved.code;
    secuCode = secuCode || resolved.secuCode;
    marketKind = marketKind || resolved.marketKind;
    currency = currency || resolved.currency;
  }

  if (isUnsupportedAssetSecid(secid) || (!getEditionInfo().features.crypto && String(marketKind || '').toUpperCase() === 'CRYPTO')) {
    throw new Error('当前版本不支持该资产类型');
  }
  if (!secid || !/^(?:\d+|crypto)\.[A-Za-z0-9._-]+$/i.test(secid)) {
    throw new Error(getEditionInfo().features.crypto ? '请先选择有效的预警标的（支持全球股票、期货与扩展资产）' : '请先选择有效的预警标的（支持 A股、港美股、全球股市与期货）');
  }
  const meta = inferMarketMetaFromSecid(secid);
  const logic = normalizeAlertLogic(input.logic);
  const conditions = normalizeAlertConditions(input);
  const condition = conditions[0].condition;
  const threshold = conditions[0].threshold;
  const scheduleMode = normalizeScheduleMode(input.scheduleMode);
  const maxTriggersPerDay = normalizeMaxTriggersPerDay(input.maxTriggersPerDay);
  const expiresAt = normalizeExpiresAt(input.expiresAt);
  const quietHours = normalizeQuietHours(input.quietHours);
  const channels = normalizeAlertChannels(input.channels, Boolean(input.notifyWebhook));
  const notifyWebhook =
    Array.isArray(input.channels) && input.channels.length > 0
      ? channels.some((c) => c !== 'signal_stream')
      : Boolean(input.notifyWebhook);

  const id = String(input.id || `alrt-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
  const store = loadWatchAlertsStore(boundAlertsPath);
  const idx = store.alerts.findIndex((a) => a.id === id);
  const existing = idx >= 0 ? store.alerts[idx] : null;
  const item = {
    id,
    secid,
    code: code || meta.code,
    secuCode: secuCode || meta.secuCode,
    name: name || meta.name || meta.code,
    marketKind: marketKind || meta.marketKind,
    currency: currency || meta.currency,
    condition,
    threshold,
    logic,
    conditions,
    scheduleMode,
    maxTriggersPerDay,
    expiresAt,
    quietHours,
    channels,
    note: String(input.note || '').trim().slice(0, 120),
    cooldownMinutes: Math.max(5, Math.min(1440, Number(input.cooldownMinutes) || 30)),
    notifyWebhook,
    enabled: input.enabled !== false,
    createdAt: input.createdAt || existing?.createdAt || nowOffsetISO(),
    lastTriggeredAt: input.lastTriggeredAt !== undefined ? input.lastTriggeredAt : (existing?.lastTriggeredAt || null),
    lastValue: input.lastValue !== undefined ? input.lastValue : (existing?.lastValue ?? null),
    triggerCount: input.triggerCount !== undefined ? Number(input.triggerCount || 0) : Number(existing?.triggerCount || 0),
    dailyTriggerDate: input.dailyTriggerDate !== undefined ? input.dailyTriggerDate : (existing?.dailyTriggerDate || null),
    dailyTriggerCount: input.dailyTriggerCount !== undefined ? Number(input.dailyTriggerCount || 0) : Number(existing?.dailyTriggerCount || 0),
  };

  if (idx >= 0) store.alerts[idx] = { ...existing, ...item };
  else store.alerts.unshift(item);

  saveWatchAlertsStore(store, boundAlertsPath);
  return { alert: item, store };
}

function toggleWatchAlert(id, enabled) {
  const store = loadWatchAlertsStore();
  const target = store.alerts.find((a) => a.id === id);
  if (!target) throw new Error('未找到对应预警规则');
  target.enabled = typeof enabled === 'boolean' ? enabled : !target.enabled;
  saveWatchAlertsStore(store);
  return store;
}

function deleteWatchAlert(id) {
  const store = loadWatchAlertsStore();
  store.alerts = store.alerts.filter((a) => a.id !== id);
  saveWatchAlertsStore(store);
  return store;
}

// ============================================================================
// 2. Bot 自定义定时任务存取（取代死板的 6 时段专家广场）
// ============================================================================

function loadBotSchedulesStore(filePath = getSchedulesPath()) {
  const raw = readJson(filePath, null);
  if (!raw || typeof raw !== 'object') {
    return {
      tasks: [],
      updatedAt: null,
    };
  }
  const currentMiddayPrompt = SCHEDULE_TEMPLATES.find((tpl) => tpl.id === 'tpl_midday')?.prompt || '';
  let migrated = false;
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : []).map((t) => {
    if (
      t &&
      (t.id === 'tpl_midday' || t.taskType === 'midday_check') &&
      currentMiddayPrompt &&
      LEGACY_MIDDAY_PROMPT_RE.test(String(t.prompt || '').trim())
    ) {
      migrated = true;
      return { ...t, prompt: currentMiddayPrompt };
    }
    return t;
  });
  const store = {
    tasks,
    updatedAt: raw.updatedAt || null,
  };
  if (migrated) {
    try {
      saveBotSchedulesStore(store, filePath);
    } catch {
      // non-fatal
    }
  }
  return store;
}

function saveBotSchedulesStore(store, filePath = getSchedulesPath()) {
  const payload = { ...store, updatedAt: nowOffsetISO() };
  writeJson(filePath, payload);
  return payload;
}

function upsertBotSchedule(input = {}) {
  const store = loadBotSchedulesStore();
  const timeHHMM = String(input.timeHHMM || '09:27').trim();
  if (!/^\d{2}:\d{2}$/.test(timeHHMM)) {
    throw new Error('定时时间格式需为 HH:mm（例如 08:30 或 15:30）');
  }
  const name = String(input.name || 'Bot 定时播报').trim().slice(0, 60);
  const prompt = String(input.prompt || '').trim().slice(0, 600);
  if (!prompt) throw new Error('请填写定时任务的执行指令内容');

  const id = String(input.id || `sched-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`);
  const task = {
    id,
    name,
    timeHHMM,
    weekdaysOnly: input.weekdaysOnly !== false,
    taskType: String(input.taskType || 'custom_prompt'),
    prompt,
    useAi: input.useAi !== false,
    notifyWebhook: Boolean(input.notifyWebhook),
    enabled: input.enabled !== false,
    createdAt: input.createdAt || nowOffsetISO(),
    lastRunAt: input.lastRunAt || null,
    lastRunDate: input.lastRunDate || null,
    lastSummary: input.lastSummary || '',
  };

  const idx = store.tasks.findIndex((t) => t.id === id);
  if (idx >= 0) store.tasks[idx] = { ...store.tasks[idx], ...task };
  else store.tasks.push(task);

  store.tasks.sort((a, b) => a.timeHHMM.localeCompare(b.timeHHMM));
  saveBotSchedulesStore(store);
  return { task, store };
}

function toggleBotSchedule(id, enabled) {
  const store = loadBotSchedulesStore();
  const t = store.tasks.find((x) => x.id === id);
  if (!t) throw new Error('未找到对应定时任务');
  t.enabled = typeof enabled === 'boolean' ? enabled : !t.enabled;
  saveBotSchedulesStore(store);
  return store;
}

function deleteBotSchedule(id) {
  const store = loadBotSchedulesStore();
  store.tasks = store.tasks.filter((x) => x.id !== id);
  saveBotSchedulesStore(store);
  return store;
}

// ============================================================================
// 3. 主动推送通知队列（同时供给网页悬浮 Bot 气泡 + Windows 桌面宠物 + Webhook）
// ============================================================================

function loadNotificationsStore(filePath = getNotifsPath()) {
  const raw = readJson(filePath, null);
  if (!raw || !Array.isArray(raw.items)) {
    return { items: [], updatedAt: null };
  }
  return raw;
}

function cleanSourceMarketTime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // 东方财富 f124 为 Unix 秒时间戳；兼容 Unix 毫秒时间戳
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : NaN;
    if (!Number.isFinite(ms)) return null;
    const iso = nowOffsetISO(new Date(ms));
    return iso.slice(0, 19).replace('T', ' ');
  }
  const s = String(value).trim();
  if (!s || s === '-' || s === 'null' || s === 'undefined') return null;
  if (/^\d{10,13}$/.test(s)) {
    return cleanSourceMarketTime(Number(s));
  }
  return s;
}

function extractSourceMarketTime(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const candidates = [
    obj.barTime,
    obj.bar_time,
    obj.quoteTime,
    obj.quote_time,
    obj.marketTime,
    obj.market_time,
    obj.barTimestamp,
    obj.asOf,
    obj.as_of,
    obj.time,
    obj.f124,
    obj.quoteTs,
    obj.timestamp,
  ];
  for (const cand of candidates) {
    const cleaned = cleanSourceMarketTime(cand);
    if (cleaned) return cleaned;
  }
  return null;
}

function mirrorNotificationToSignalStream(entry, extra = {}) {
  if (!entry || extra?.skipSignalMirror) return;
  const kind = String(entry.kind || '');
  if (!['watch_alert', 'technical_rule', 'anomaly_redline'].includes(kind)) return;
  const secid = String(extra.secid || entry.secid || '').trim();
  if (!secid) return;
  try {
    const signalEngine = require('./signal-matrix-engine.cjs');
    if (typeof signalEngine?.appendAlertTriggers !== 'function') return;
    const triggeredAt = String(extra.triggeredAt || entry.createdAt || nowOffsetISO()).trim();
    const defaultSource =
      kind === 'watch_alert'
        ? 'price_alert'
        : kind === 'technical_rule'
        ? 'technical_rule'
        : kind === 'anomaly_redline'
        ? 'anomaly_redline'
        : 'live';
    const defaultSignalId =
      kind === 'watch_alert'
        ? 'watch:price_alert'
        : kind === 'technical_rule'
        ? 'radar:technical_rule'
        : kind === 'anomaly_redline'
        ? 'risk:anomaly_redline'
        : `radar:${kind}`;
    const ruleCondition =
      extra.ruleCondition != null && String(extra.ruleCondition).trim() !== ''
        ? String(extra.ruleCondition).trim()
        : entry.ruleCondition != null && String(entry.ruleCondition).trim() !== ''
        ? String(entry.ruleCondition).trim()
        : null;
    const threshold =
      extra.threshold !== undefined && extra.threshold !== null && extra.threshold !== ''
        ? extra.threshold
        : entry.threshold !== undefined && entry.threshold !== null && entry.threshold !== ''
        ? entry.threshold
        : null;
    // 严禁拿 triggeredAt 伪造行情/K线时点：仅透传来源明确提供的真实行情时间，缺失时严格传 null
    const resolvedBarTime =
      extractSourceMarketTime(extra) ||
      extractSourceMarketTime(entry) ||
      null;

    const mirrorOpts =
      typeof extra.workspaceId === 'string' && extra.workspaceId.trim()
        ? { workspaceId: path.resolve(extra.workspaceId.trim()) }
        : undefined;
    signalEngine.appendAlertTriggers(
      [
        {
          triggeredAt,
          barTime: resolvedBarTime,
          date: extra.date || (resolvedBarTime && /^\d{4}-\d{2}-\d{2}/.test(resolvedBarTime) ? resolvedBarTime.slice(0, 10) : triggeredAt.slice(0, 10)),
          secid,
          name: extra.stockName || entry.stockName || '',
          signalId: extra.signalId || defaultSignalId,
          signalLabel: extra.signalLabel || entry.title || '盯盘提醒',
          timeframe: extra.timeframe || 'day',
          barMode: extra.barMode || 'realtime',
          triggerPrice: extra.triggerPrice ?? entry.triggerPrice ?? null,
          triggerPct: extra.triggerPct ?? entry.triggerPct ?? null,
          ruleCondition,
          threshold,
          methodCardIds: Array.isArray(extra.methodCardIds) ? extra.methodCardIds : [],
          source: extra.source || defaultSource,
          note: extra.note != null ? String(extra.note) : entry.body || '',
        },
      ],
      mirrorOpts
    );
  } catch {
    // non-fatal
  }
}

function pushBotNotification(notif, filePath = getNotifsPath()) {
  const store = loadNotificationsStore(filePath);
  const resolvedBarTime = extractSourceMarketTime(notif);
  const safeNotifUrl = sanitizeSafeNewsUrl(notif.url);
  const entry = {
    id: `ntf-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    kind: notif.kind || 'watch_alert', // watch_alert | technical_rule | anomaly_redline | schedule_report | news_stream
    severity: notif.severity || 'high', // high | medium | info
    title: String(notif.title || '盯盘提醒'),
    body: String(notif.body || ''),
    secid: notif.secid || '',
    stockName: notif.stockName || '',
    ...(safeNotifUrl ? { url: safeNotifUrl } : {}),
    ...(notif.sourceName ? { sourceName: String(notif.sourceName).slice(0, 60) } : {}),
    ...(notif.publishedAt ? { publishedAt: String(notif.publishedAt).slice(0, 40) } : {}),
    ...(Array.isArray(notif.matchedKeywords) && notif.matchedKeywords.length ? { matchedKeywords: notif.matchedKeywords.slice(0, 8) } : {}),
    ...(notif.ruleCondition != null ? { ruleCondition: String(notif.ruleCondition) } : {}),
    ...(notif.threshold !== undefined && notif.threshold !== null ? { threshold: notif.threshold } : {}),
    ...(notif.triggerPrice != null ? { triggerPrice: notif.triggerPrice } : {}),
    ...(notif.triggerPct != null ? { triggerPct: notif.triggerPct } : {}),
    ...(resolvedBarTime ? { barTime: resolvedBarTime } : {}),
    ...(Array.isArray(notif.channels) ? { channels: notif.channels } : {}),
    ...(Array.isArray(notif.sentChannels) ? { sentChannels: notif.sentChannels } : {}),
    ...(Array.isArray(notif.failedChannels) ? { failedChannels: notif.failedChannels } : {}),
    ...(Array.isArray(notif.suppressedChannels) ? { suppressedChannels: notif.suppressedChannels } : {}),
    ...(typeof notif.quietHoursSuppressed === 'boolean' ? { quietHoursSuppressed: notif.quietHoursSuppressed } : {}),
    read: false,
    createdAt: String(notif.createdAt || notif.triggeredAt || nowOffsetISO()),
  };
  store.items.unshift(entry);
  store.items = store.items.slice(0, 60);
  store.updatedAt = entry.createdAt;
  writeJson(filePath, store);
  mirrorNotificationToSignalStream(entry, notif);
  return entry;
}

function markNotificationsRead(ids = null) {
  const store = loadNotificationsStore();
  const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
  for (const it of store.items) {
    if (!idSet || idSet.has(it.id)) it.read = true;
  }
  store.updatedAt = nowOffsetISO();
  writeJson(getNotifsPath(), store);
  return store;
}

function getUnreadAlertSummary(filePath = getNotifsPath()) {
  const store = loadNotificationsStore(filePath);
  const unread = store.items.filter((x) => !x.read);
  return {
    unreadCount: unread.length,
    latestUnread: unread[0] || null,
    recent: store.items.slice(0, 20),
  };
}

async function sendOptionalWebhook(title, text, targetChannel = null) {
  try {
    const results = await dispatchWebhookMessage(title, text, targetChannel);
    return Array.isArray(results) && results.some((r) => r && r.ok);
  } catch {
    return false;
  }
}

async function dispatchAlertChannels({ alert, title, body, now = new Date(), deps = {} }) {
  const channels = getEffectiveAlertChannels(alert);
  const includeSignalStream = channels.includes('signal_stream');
  const externalChannels = channels.filter((c) => c !== 'signal_stream');
  const quietHoursSuppressed = isWithinQuietHours(alert?.quietHours, now, 'CN');

  if (quietHoursSuppressed) {
    return {
      channels,
      includeSignalStream,
      quietHoursSuppressed: true,
      sentChannels: includeSignalStream ? ['signal_stream'] : [],
      failedChannels: [],
      suppressedChannels: externalChannels,
      dispatchResults: [],
    };
  }

  const dispatchResults = [];
  const sentChannels = includeSignalStream ? ['signal_stream'] : [];
  const failedChannels = [];
  const explicitlyHandledWebhooks = new Set(externalChannels.filter((c) => c === 'feishu' || c === 'bark'));

  const isSuccessResult = (res) => {
    if (res === true) return true;
    if (res === false || res === null || res === undefined) return false;
    if (Array.isArray(res)) return res.some((r) => r && r.ok === true);
    if (typeof res === 'object' && Object.prototype.hasOwnProperty.call(res, 'ok')) {
      return res.ok === true;
    }
    return Boolean(res);
  };

  // P1-3: Enumerate ONLY enabled & configured webhooks from scheduler config before dispatching,
  // so disabled channels that still retain saved URLs are NEVER sent messages.
  const getEnabledWebhookKeys = () => {
    try {
      const loader = typeof deps.loadSchedulerConfig === 'function' ? deps.loadSchedulerConfig : loadSchedulerConfig;
      const cfg = loader ? loader() : null;
      const hooks = cfg?.webhooks && typeof cfg.webhooks === 'object' ? cfg.webhooks : {};
      return Object.entries(hooks)
        .filter(([, chCfg]) => Boolean(chCfg && chCfg.enabled === true && String(chCfg.url || '').trim()))
        .map(([k]) => k);
    } catch {
      return [];
    }
  };

  const sendViaWebhook = async (targetKey) => {
    if (typeof deps.dispatchWebhookMessage === 'function') {
      const res = await deps.dispatchWebhookMessage(title, body, targetKey);
      return { ok: isSuccessResult(res), detail: res ?? null };
    }
    const ok = await sendOptionalWebhook(title, body, targetKey);
    return { ok, detail: null };
  };

  const useConfigDrivenWebhookFilter =
    typeof deps.dispatchChannel !== 'function' &&
    (typeof deps.dispatchWebhookMessage !== 'function' || typeof deps.loadSchedulerConfig === 'function');
  const enabledWebhookKeys = useConfigDrivenWebhookFilter ? getEnabledWebhookKeys() : null;

  for (const ch of externalChannels) {
    try {
      let ok = false;
      let detail = null;
      if (typeof deps.dispatchChannel === 'function') {
        const res = await deps.dispatchChannel(ch, title, body, alert);
        ok = isSuccessResult(res);
        detail = res ?? null;
      } else if (!useConfigDrivenWebhookFilter && typeof deps.dispatchWebhookMessage === 'function') {
        const target = ch === 'webhook' ? null : ch;
        const res = await deps.dispatchWebhookMessage(title, body, target);
        ok = isSuccessResult(res);
        detail = res ?? null;
      } else if (ch === 'feishu' || ch === 'bark') {
        if (!enabledWebhookKeys.includes(ch)) {
          ok = false;
          detail = { skipped: 'channel_disabled_or_unconfigured' };
        } else {
          const sent = await sendViaWebhook(ch);
          ok = sent.ok;
          detail = sent.detail;
        }
      } else if (ch === 'webhook') {
        // Strictly enumerate enabled channels first, then subtract any explicitly routed feishu/bark targets
        const remainingEnabledKeys = enabledWebhookKeys.filter((k) => !explicitlyHandledWebhooks.has(k));
        if (remainingEnabledKeys.length === 0) {
          ok = false;
          detail = { skipped: 'no_enabled_webhook_channels' };
        } else {
          const subRes = [];
          for (const ek of remainingEnabledKeys) {
            const sent = await sendViaWebhook(ek);
            subRes.push({ channel: ek, ok: sent.ok });
          }
          ok = subRes.some((r) => r.ok === true);
          detail = subRes;
        }
      }
      dispatchResults.push({ channel: ch, ok, ...(detail !== null ? { detail } : {}) });
      if (ok) {
        sentChannels.push(ch);
      } else {
        failedChannels.push(ch);
      }
    } catch (err) {
      dispatchResults.push({ channel: ch, ok: false, error: err?.message || 'dispatch_failed' });
      failedChannels.push(ch);
    }
  }

  return {
    channels,
    includeSignalStream,
    quietHoursSuppressed: false,
    sentChannels,
    failedChannels,
    suppressedChannels: [],
    dispatchResults,
  };
}

async function resolveMaMapForAlert(al, quoteObj, livePrice, deps = {}) {
  const conditions = getEffectiveAlertConditions(al);
  const neededPeriods = [
    ...new Set(
      conditions
        .filter((c) => c.condition === 'ma_above' || c.condition === 'ma_below')
        .map((c) => Math.round(Number(c.threshold)))
        .filter((p) => Number.isInteger(p) && p >= 1 && p <= 250)
    ),
  ];
  const maMap = {};
  if (neededPeriods.length === 0) return maMap;

  const missingPeriods = [];
  for (const p of neededPeriods) {
    const inlineVal =
      quoteObj?.ma?.[p] ??
      quoteObj?.ma?.[String(p)] ??
      quoteObj?.[`ma${p}`] ??
      quoteObj?.[`MA${p}`] ??
      null;
    if (inlineVal != null && Number.isFinite(Number(inlineVal)) && Number(inlineVal) > 0) {
      maMap[p] = round2(inlineVal);
    } else {
      missingPeriods.push(p);
    }
  }
  if (missingPeriods.length === 0) return maMap;

  try {
    if (typeof deps.fetchMaMap === 'function') {
      const fetched = await deps.fetchMaMap(al.secid, missingPeriods);
      if (fetched && typeof fetched === 'object') {
        for (const p of missingPeriods) {
          const v = fetched[p] ?? fetched[String(p)] ?? fetched[`ma${p}`];
          if (v != null && Number.isFinite(Number(v)) && Number(v) > 0) {
            maMap[p] = round2(v);
          }
        }
      }
      return maMap;
    }

    let klines = null;
    const neededCount = Math.max(...missingPeriods) + 5;
    if (typeof deps.fetchKlines === 'function') {
      klines = await deps.fetchKlines(al.secid, neededCount);
    } else {
      const marketFetcher = require('./market-fetcher.cjs');
      const klineOpts = typeof deps.klineFetcher === 'function' ? { fetcher: deps.klineFetcher } : {};
      if (typeof marketFetcher?.fetchKlinesByTimeframe === 'function') {
        const res = await marketFetcher.fetchKlinesByTimeframe(al.secid, 'day', neededCount, klineOpts);
        klines = Array.isArray(res) ? res : Array.isArray(res?.klines) ? res.klines : null;
      } else if (typeof marketFetcher?.fetchDailyKlines === 'function') {
        const res = await marketFetcher.fetchDailyKlines(al.secid, neededCount, klineOpts);
        klines = Array.isArray(res) ? res : Array.isArray(res?.klines) ? res.klines : null;
      }
      if ((!Array.isArray(klines) || klines.length === 0) && !isCryptoSecid(al.secid) && !/^[01]\.\d{6}$/.test(al.secid)) {
        const quoteFetcher = typeof deps.fetchEastmoneyJson === 'function' ? deps.fetchEastmoneyJson : fetchEastmoneyJson;
        const emUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(al.secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&end=20500101&lmt=${neededCount}`;
        const emJson = await quoteFetcher(emUrl, { headers: HEADERS, timeoutMs: 8000 }).catch(() => null);
        const rawLines = emJson?.data?.klines || [];
        if (Array.isArray(rawLines) && rawLines.length > 0) {
          klines = rawLines
            .map((line) => {
              const p = String(line).split(',');
              const closeVal = Number(p[2]);
              return Number.isFinite(closeVal) && closeVal > 0 ? { date: p[0], close: closeVal } : null;
            })
            .filter(Boolean);
        }
      }
    }
    if (Array.isArray(klines) && klines.length > 0) {
      const closes = klines
        .map((k) => Number(k?.close ?? k?.c))
        .filter((v) => Number.isFinite(v) && v > 0);
      if (closes.length > 0) {
        for (const p of missingPeriods) {
          if (closes.length >= p) {
            const slice = closes.slice(-p);
            const sum = slice.reduce((acc, v) => acc + v, 0);
            maMap[p] = round2(sum / slice.length);
          }
        }
      }
    }
  } catch {
    // non-fatal: missing MA stays null and condition evaluates fail-safe false
  }
  return maMap;
}

// ============================================================================
// 4. 实时盯盘预警评估（支持全球股票 & 期货 + 复合条件 + 频控/过期/静默/分渠道路由 + 联动技术预警）
// ============================================================================

async function evaluateWatchAlertsNow(deps = {}) {
  // P1-8: Freeze workspace context and all state file paths synchronously at scan entry,
  // preventing mid-flight workspace switches from cross-writing rules, notifications, or signals.
  const pinnedWorkspaceId =
    typeof deps.workspaceId === 'string' && deps.workspaceId.trim()
      ? path.resolve(deps.workspaceId.trim())
      : path.resolve(getActiveProjectRootReadOnly());
  const boundAlertsPath = getAlertsPath(pinnedWorkspaceId);
  const boundNotifsPath = getNotifsPath(pinnedWorkspaceId);
  const boundBotStorePath = getBotStorePath(pinnedWorkspaceId);

  const store = loadWatchAlertsStore(boundAlertsPath);
  if (!store.enabled) return { ok: true, triggered: [], skipped: 'disabled' };

  const now = deps.now ? new Date(deps.now) : new Date();
  const nowMs = now.getTime();
  const bypassGate = deps.bypassMarketSessionGate === true;
  const alertGates = bypassGate ? null : deps.alertGates || evaluateBotWatchAlertsGate(store, now);
  const allowedMarketSet = alertGates ? new Set(alertGates.activeAlertMarkets || []) : null;
  const allDayAlertIdSet = alertGates ? new Set(alertGates.allDayAlertIds || []) : null;

  const activeAlerts = store.alerts.filter((a) => a.enabled);
  const triggered = [];
  const updatedAlertsById = new Map();
  const updatedTechCooldownKeys = new Map();
  const prunedTechCooldownKeys = new Set();

  // 4A. 评估自定义单条件/复合条件预警（按市场独立会话门控、全天候模式与到期时间过滤）
  const cryptoEnabled = getEditionInfo().features.crypto;
  const supportedAlerts = activeAlerts.filter(
    (a) => !isUnsupportedAssetSecid(a.secid) && (cryptoEnabled || a.marketKind !== 'CRYPTO')
  );
  let skippedExpiredAlerts = 0;
  let skippedDailyCapAlerts = 0;
  let skippedClosedMarketAlerts = 0;
  let suppressedQuietExternalCount = 0;
  const marketAllowedAlerts = [];

  for (const a of supportedAlerts) {
    if (isAlertExpired(a, now)) {
      skippedExpiredAlerts += 1;
      continue;
    }
    const mkt = resolveAlertMarketKey(a);
    const isAllDay = normalizeScheduleMode(a.scheduleMode) === 'all_day';
    const marketAllowed =
      bypassGate ||
      isAllDay ||
      (allDayAlertIdSet && allDayAlertIdSet.has(a.id)) ||
      (allowedMarketSet ? allowedMarketSet.has(mkt) : true);
    if (!marketAllowed) {
      skippedClosedMarketAlerts += 1;
      continue;
    }
    marketAllowedAlerts.push(a);
  }

  const quoteFetcher = typeof deps.fetchEastmoneyJson === 'function' ? deps.fetchEastmoneyJson : fetchEastmoneyJson;

  if (marketAllowedAlerts.length > 0) {
    const emSecids = [...new Set(marketAllowedAlerts.filter((a) => !isCryptoSecid(a.secid)).map((a) => a.secid))];
    const cryptoPairs = cryptoEnabled
      ? [...new Set(marketAllowedAlerts.filter((a) => isCryptoSecid(a.secid)).map((a) => cryptoPairFromSecid(a.secid)))]
      : [];
    try {
      const [emJson, cryptoMap] = await Promise.all([
        emSecids.length > 0
          ? quoteFetcher(
              `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f2,f3,f10,f12,f13,f14,f124&secids=${encodeURIComponent(emSecids.join(','))}`,
              { headers: HEADERS, timeoutMs: 8000 }
            ).catch(() => null)
          : Promise.resolve(null),
        cryptoEnabled && cryptoPairs.length > 0 ? fetchCryptoTickers(cryptoPairs).catch(() => new Map()) : Promise.resolve(new Map()),
      ]);
      const bySecid = new Map();
      for (const r of emJson?.data?.diff || []) {
        bySecid.set(`${r.f13}.${r.f12}`, r);
      }

      for (const al of marketAllowedAlerts) {
        let price = null;
        let pct = null;
        let volRatio = null;
        let sourceBarTime = null;
        let rawQuote = null;
        if (isCryptoSecid(al.secid)) {
          const cl = cryptoMap.get(cryptoPairFromSecid(al.secid));
          if (!cl) continue;
          rawQuote = cl;
          price = cl.price;
          pct = cl.pct;
          volRatio = cl.volRatio != null ? round2(cl.volRatio) : null;
          sourceBarTime = extractSourceMarketTime(cl);
        } else {
          const q = bySecid.get(al.secid);
          if (!q) continue;
          rawQuote = q;
          price = q.f2 !== '-' ? round2(q.f2) : null;
          pct = q.f3 !== '-' ? round2(q.f3) : null;
          volRatio = q.f10 !== '-' ? round2(q.f10) : null;
          if (q.f14) al.name = q.f14;
          sourceBarTime = extractSourceMarketTime(q);
        }

        const maMap = await resolveMaMapForAlert(al, rawQuote, price, deps);
        const evalRes = evaluateCompoundAlertConditions(al, { price, pct, volRatio, maMap });

        al.lastValue = evalRes.actualVal;
        if (!evalRes.hit) continue;

        // 单日最大触发次数检查（按标的所在市场交易日计数）
        const marketDateKey = getAlertMarketDateKey(al, now);
        const currentDailyCount = al.dailyTriggerDate === marketDateKey ? Number(al.dailyTriggerCount || 0) : 0;
        if (al.maxTriggersPerDay != null && currentDailyCount >= Number(al.maxTriggersPerDay)) {
          skippedDailyCapAlerts += 1;
          continue;
        }

        const lastMs = al.lastTriggeredAt ? Date.parse(al.lastTriggeredAt) : 0;
        if (!deps.ignoreCooldown && lastMs && nowMs - lastMs < al.cooldownMinutes * 60000) {
          continue;
        }

        al.lastTriggeredAt = nowOffsetISO(now);
        al.triggerCount = Number(al.triggerCount || 0) + 1;
        al.dailyTriggerDate = marketDateKey;
        al.dailyTriggerCount = currentDailyCount + 1;
        updatedAlertsById.set(al.id, {
          name: al.name,
          lastValue: al.lastValue,
          lastTriggeredAt: al.lastTriggeredAt,
          triggerCount: al.triggerCount,
          dailyTriggerDate: al.dailyTriggerDate,
          dailyTriggerCount: al.dailyTriggerCount,
        });

        const title = `盯盘预警触发：${al.name} (${al.secuCode})`;
        const body = `${evalRes.desc}${pct != null ? `（当前 ${pct >= 0 ? '+' : ''}${pct}%）` : ''}${al.note ? ` · 备注：${al.note}` : ''}`;

        const routeInfo = await dispatchAlertChannels({ alert: al, title, body, now, deps });
        if (routeInfo.quietHoursSuppressed && routeInfo.suppressedChannels.length > 0) {
          suppressedQuietExternalCount += 1;
        }

        const ntf = pushBotNotification(
          {
            kind: 'watch_alert',
            severity: evalRes.isHighRisk ? 'high' : 'medium',
            title,
            body,
            secid: al.secid,
            stockName: al.name,
            ruleCondition: evalRes.ruleCondition,
            threshold: evalRes.threshold,
            triggerPrice: price,
            triggerPct: pct,
            barTime: sourceBarTime,
            triggeredAt: al.lastTriggeredAt,
            channels: routeInfo.channels,
            sentChannels: routeInfo.sentChannels,
            failedChannels: routeInfo.failedChannels,
            suppressedChannels: routeInfo.suppressedChannels,
            quietHoursSuppressed: routeInfo.quietHoursSuppressed,
            skipSignalMirror: true,
          },
          boundNotifsPath
        );
        if (routeInfo.includeSignalStream) {
          mirrorNotificationToSignalStream(ntf, {
            source: 'price_alert',
            secid: al.secid,
            stockName: al.name,
            signalId: `watch:${evalRes.isCompound ? `compound_${evalRes.logic.toLowerCase()}` : (al.condition || 'price_alert')}`,
            signalLabel: title,
            ruleCondition: evalRes.ruleCondition,
            threshold: evalRes.threshold,
            timeframe: 'day',
            triggeredAt: al.lastTriggeredAt,
            barTime: sourceBarTime,
            triggerPrice: price,
            triggerPct: pct,
            workspaceId: pinnedWorkspaceId,
          });
        }
        if (typeof deps.appendBotMessage === 'function') {
          deps.appendBotMessage({
            content: `🔔 【${title}】\n${body}\n\n点右下角可一键全屏查看 K 线与支撑压力位！`,
            mood: evalRes.isHighRisk ? 'alert' : 'excited',
            storagePath: boundBotStorePath,
            expectedWorkspaceId: pinnedWorkspaceId,
          });
        }
        triggered.push(ntf);
      }
    } catch {
      // network error non-fatal
    }
  }

  // 4B. 转发工作台技术预警规则（scanTechnicalRadar，受 CN 交易时段门控）
  const techAllowed = bypassGate ? true : Boolean(alertGates?.shouldScanTech);
  let techScanned = false;
  if (store.forwardTechnicalRules && techAllowed && typeof deps.scanTechnicalRadar === 'function') {
    techScanned = true;
    try {
      const radar = await deps.scanTechnicalRadar(false);
      const highAlerts = [];
      const formatRuleMetric = (a) => {
        if (a.operator === '==' && Number(a.threshold) === 1 && Number(a.actualValue) === 1) {
          return '条件已触发';
        }
        return `实测 ${a.actualValue ?? '-'} ${a.operator || ''} ${a.threshold ?? '-'}`;
      };
      const radarBarTime = extractSourceMarketTime(radar);
      for (const a of radar?.marketAlerts || []) {
        if (a.severity === 'high') {
          highAlerts.push({
            key: `mkt:${a.ruleId}`,
            ruleId: a.ruleId,
            sourceCardId: a.sourceCardId || null,
            ruleCondition: a.operator
              ? `${a.metric || a.ruleName || a.ruleId} ${a.operator} ${a.threshold ?? ''}`.trim()
              : (a.ruleName || a.ruleId || null),
            threshold: a.threshold ?? null,
            barTime: extractSourceMarketTime(a) || radarBarTime || null,
            title: `盘面情绪高危预警：${a.ruleName}`,
            body: `${a.actionAdvice || a.message || '触发风控纪律预警'}（${formatRuleMetric(a)}）`,
            secid: '1.000001',
            stockName: '大盘情绪',
            price: null,
            pct: null,
          });
        }
      }
      for (const s of radar?.stockScans || radar?.stocks || []) {
        const stockBarTime = extractSourceMarketTime(s) || radarBarTime || null;
        for (const a of s.alerts || s.triggeredAlerts || []) {
          if (a.severity === 'high') {
            highAlerts.push({
              key: `stk:${s.secid}:${a.ruleId}`,
              ruleId: a.ruleId,
              sourceCardId: a.sourceCardId || null,
              ruleCondition: a.operator
                ? `${a.metric || a.ruleName || a.ruleId} ${a.operator} ${a.threshold ?? ''}`.trim()
                : (a.ruleName || a.ruleId || null),
              threshold: a.threshold ?? null,
              barTime: extractSourceMarketTime(a) || stockBarTime || null,
              title: `技术面高危预警：${s.name} · ${a.ruleName}`,
              body: `${a.actionAdvice || a.message || '触发个股技术面风控'}（现价 ${s.price ?? '-'}，${formatRuleMetric(a)}）`,
              secid: s.secid,
              stockName: s.name,
              price: s.price ?? null,
              pct: s.pct ?? null,
            });
          }
        }
      }

      const techTriggeredAt = nowOffsetISO(now);
      for (const ha of highAlerts.slice(0, 6)) {
        const lastTs = Number(store.techCooldownMap[ha.key] || 0);
        // 同一条技术预警 4 小时内最多主动弹 1 次，避免刷屏
        if (!deps.ignoreCooldown && lastTs && nowMs - lastTs < 4 * 3600000) continue;
        store.techCooldownMap[ha.key] = nowMs;
        updatedTechCooldownKeys.set(ha.key, nowMs);
        const ntf = pushBotNotification(
          {
            kind: 'technical_rule',
            severity: 'high',
            title: ha.title,
            body: ha.body,
            secid: ha.secid,
            stockName: ha.stockName,
            ruleCondition: ha.ruleCondition,
            threshold: ha.threshold,
            triggerPrice: ha.price ?? null,
            triggerPct: ha.pct ?? null,
            barTime: ha.barTime ?? null,
            triggeredAt: techTriggeredAt,
            skipSignalMirror: true,
          },
          boundNotifsPath
        );
        mirrorNotificationToSignalStream(ntf, {
          source: 'technical_rule',
          secid: ha.secid,
          stockName: ha.stockName,
          signalId: `radar:${ha.ruleId || 'rule'}`,
          signalLabel: ha.title,
          ruleCondition: ha.ruleCondition,
          threshold: ha.threshold,
          timeframe: 'day',
          triggeredAt: techTriggeredAt,
          barTime: ha.barTime ?? null,
          triggerPrice: ha.price ?? null,
          triggerPct: ha.pct ?? null,
          methodCardIds: ha.sourceCardId ? [`M:${String(ha.sourceCardId).padStart(3, '0')}`] : [],
          workspaceId: pinnedWorkspaceId,
        });
        if (typeof deps.appendBotMessage === 'function') {
          deps.appendBotMessage({
            content: `⚠️ 【工作台技术预警转发】${ha.title}\n${ha.body}`,
            mood: 'alert',
            storagePath: boundBotStorePath,
            expectedWorkspaceId: pinnedWorkspaceId,
          });
        }
        triggered.push(ntf);
      }
    } catch {
      // non-fatal
    }
  }

  // 清理超过 24 小时的冷却键，防止长期挂机 Map 无限增长
  let cooldownPruned = false;
  for (const [k, ts] of Object.entries(store.techCooldownMap || {})) {
    if (!Number.isFinite(Number(ts)) || nowMs - Number(ts) > 24 * 3600000) {
      delete store.techCooldownMap[k];
      prunedTechCooldownKeys.add(k);
      cooldownPruned = true;
    }
  }

  // 仅当有触发记录或冷却清理变更时才向发起瞬间锁定的工作区路径合并写回，绝不覆写切换后的其他工作区
  if (triggered.length > 0 || cooldownPruned) {
    const latestStore = loadWatchAlertsStore(boundAlertsPath);
    if (updatedAlertsById.size > 0) {
      for (const existing of latestStore.alerts || []) {
        const patch = updatedAlertsById.get(existing.id);
        if (patch) {
          existing.name = patch.name;
          existing.lastValue = patch.lastValue;
          existing.lastTriggeredAt = patch.lastTriggeredAt;
          existing.triggerCount = patch.triggerCount;
          existing.dailyTriggerDate = patch.dailyTriggerDate;
          existing.dailyTriggerCount = patch.dailyTriggerCount;
        }
      }
    }
    latestStore.techCooldownMap = { ...(latestStore.techCooldownMap || {}) };
    for (const k of prunedTechCooldownKeys) {
      delete latestStore.techCooldownMap[k];
    }
    for (const [k, ts] of updatedTechCooldownKeys.entries()) {
      latestStore.techCooldownMap[k] = ts;
    }
    saveWatchAlertsStore(latestStore, boundAlertsPath);
  }
  return {
    ok: true,
    triggered,
    evaluatedAlertsCount: marketAllowedAlerts.length,
    skippedClosedMarketAlerts,
    skippedExpiredAlerts,
    skippedDailyCapAlerts,
    suppressedQuietExternalCount,
    techScanned,
    activeAlertMarkets: alertGates ? alertGates.activeAlertMarkets : null,
    checkedAt: nowOffsetISO(now),
  };
}

// ============================================================================
// 4.5. 智能 Agent 新闻信息流推送引擎（7×24 财经快讯 + 公告 + 情报中心 RSS）
// ============================================================================

function formatBjtTimestamp(ms) {
  const parts = getShanghaiClockParts(Number.isFinite(ms) ? ms : Date.now());
  return `${parts.dateStr} ${parts.hhmm}`;
}

function sha1ShortNews(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
}

async function fetchNewsStreamCandidates(newsCfg, deps = {}) {
  if (typeof deps.fetchCandidates === 'function') {
    const injected = await deps.fetchCandidates(newsCfg);
    const items = Array.isArray(injected) ? injected : Array.isArray(injected?.items) ? injected.items : [];
    const errors = Array.isArray(injected?.errors) ? injected.errors : [];
    return { items, errors };
  }

  const editionInfo = typeof deps.getEditionInfo === 'function' ? deps.getEditionInfo() : getEditionInfo();
  const allowPublicWeb = Boolean(editionInfo?.features?.allowCommunityScrapers);
  const selected = new Set(Array.isArray(newsCfg?.sources) ? newsCfg.sources : DEFAULT_NEWS_SOURCE_IDS);
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const emFetch = typeof deps.fetchEastmoneyJson === 'function' ? deps.fetchEastmoneyJson : fetchEastmoneyJson;

  const tasks = [];
  const errors = [];

  const fetchWscnChannel = async (sourceId, channel, sourceName) => {
    const url = `https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=${encodeURIComponent(channel)}&client=pc&limit=20`;
    const res = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(7000) });
    if (!res || !res.ok) throw new Error(`HTTP ${res?.status || 'ERR'}`);
    const json = await res.json();
    const rows = Array.isArray(json?.data?.items) ? json.data.items : [];
    const out = [];
    for (const row of rows) {
      const text = stripSimpleHtml(row.content_text || row.content || row.title || '');
      if (text.length < 12) continue;
      const title = stripSimpleHtml(row.title || '') || text.slice(0, 64);
      const ts = row.display_time ? Number(row.display_time) * 1000 : Date.now();
      const score = Number(row.score || 1);
      out.push({
        id: `wscn:${sourceId}:${row.id || sha1ShortNews(title + text.slice(0, 60))}`,
        sourceId,
        sourceName,
        title: title.slice(0, 140),
        summary: text.slice(0, 260),
        url: sanitizeSafeNewsUrl(row.uri || ''),
        publishedAt: formatBjtTimestamp(ts),
        timestamp: Number.isFinite(ts) ? ts : Date.now(),
        important: score >= 2,
      });
    }
    return out;
  };

  const fetchEmFastColumn = async (sourceId, fastColumn, sourceName, treatAsImportant = false) => {
    const url = `https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=${encodeURIComponent(fastColumn)}&sortEnd=&pageSize=18&req_trace=${Date.now()}`;
    const json = await emFetch(url, { headers: HEADERS, timeoutMs: 7000 });
    const rows = Array.isArray(json?.data?.fastNewsList) ? json.data.fastNewsList : [];
    const out = [];
    for (const row of rows) {
      const title = stripSimpleHtml(row.title || '');
      const summary = stripSimpleHtml(row.summary || title);
      if (!title && !summary) continue;
      const st = String(row.showTime || '').trim();
      const ts = st ? Date.parse(st.replace(' ', 'T') + '+08:00') || Date.now() : Date.now();
      const titleStr = (title || summary.slice(0, 64)).slice(0, 140);
      out.push({
        id: `em:${fastColumn}:${row.code || sha1ShortNews(titleStr + st)}`,
        sourceId,
        sourceName,
        title: titleStr,
        summary: (summary || titleStr).slice(0, 260),
        url: row.code ? sanitizeSafeNewsUrl(`https://finance.eastmoney.com/a/${row.code}.html`) : '',
        publishedAt: st ? st.slice(0, 16) : formatBjtTimestamp(ts),
        timestamp: Number.isFinite(ts) ? ts : Date.now(),
        important: treatAsImportant || IMPORTANT_EM_NEWS_RE.test(titleStr),
      });
    }
    return out;
  };

  const fetchRssCandidates = async () => {
    let rssRes;
    if (typeof deps.fetchRssFeeds === 'function') {
      rssRes = await deps.fetchRssFeeds();
    } else {
      const intelHub = require('./intel-hub.cjs');
      const intelCfg = intelHub.loadIntelConfig();
      const enabledRss = (intelCfg?.rssFeeds || []).filter((r) => r && r.enabled && r.url);
      if (enabledRss.length === 0) return [];
      const since = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
      rssRes = await Promise.race([
        intelHub.fetchRssFeeds(intelCfg, since, { timeoutMs: 6000 }),
        new Promise((resolve) => setTimeout(() => resolve({ items: [], errors: [] }), 6500)),
      ]);
    }
    const rows = Array.isArray(rssRes?.items) ? rssRes.items : Array.isArray(rssRes) ? rssRes : [];
    return rows.slice(0, 15).map((it) => {
      const title = stripSimpleHtml(it.title || '');
      const summary = stripSimpleHtml(it.content || it.summary || title);
      const rawTime = String(it.publishedAt || it.date || '').trim();
      const parsedTs = rawTime ? Date.parse(rawTime.replace(' ', 'T')) : NaN;
      const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
      return {
        id: `rss:${it.itemKey || sha1ShortNews(title + (it.url || ''))}`,
        sourceId: 'rss',
        sourceName: String(it.sourceName || 'RSS订阅').slice(0, 60),
        title: (title || summary.slice(0, 64)).slice(0, 140),
        summary: summary.slice(0, 260),
        url: sanitizeSafeNewsUrl(it.url || ''),
        publishedAt: rawTime ? rawTime.slice(0, 16) : formatBjtTimestamp(ts),
        timestamp: ts,
        important: true,
      };
    });
  };

  if (allowPublicWeb && selected.has('wscn_astock')) {
    tasks.push(fetchWscnChannel('wscn_astock', 'a-stock-channel', '华尔街见闻·A股').catch((e) => {
      errors.push(`华尔街见闻·A股：${e?.message || '抓取失败'}`);
      return [];
    }));
  }
  if (allowPublicWeb && selected.has('wscn_global')) {
    tasks.push(fetchWscnChannel('wscn_global', 'global-channel', '华尔街见闻·全球').catch((e) => {
      errors.push(`华尔街见闻·全球：${e?.message || '抓取失败'}`);
      return [];
    }));
  }
  if (allowPublicWeb && selected.has('em_important')) {
    tasks.push(fetchEmFastColumn('em_important', '102', '东财7×24要闻', false).catch((e) => {
      errors.push(`东财7×24要闻：${e?.message || '抓取失败'}`);
      return [];
    }));
  }
  if (allowPublicWeb && selected.has('em_company')) {
    tasks.push(fetchEmFastColumn('em_company', '103', '东财公司公告', true).catch((e) => {
      errors.push(`东财公司公告：${e?.message || '抓取失败'}`);
      return [];
    }));
  }
  if (selected.has('rss')) {
    tasks.push(fetchRssCandidates().catch((e) => {
      errors.push(`RSS订阅：${e?.message || '抓取失败'}`);
      return [];
    }));
  }

  const settled = await Promise.all(tasks);
  const merged = [];
  const seenKeys = new Set();
  for (const batch of settled) {
    for (const item of batch || []) {
      if (!item || (!item.title && !item.summary)) continue;
      const dedupKey = item.id || sha1ShortNews(item.title);
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      merged.push(item);
    }
  }
  merged.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  return { items: merged, errors };
}

function collectWatchlistMatchTerms(workspaceId, deps = {}) {
  try {
    let cfg = null;
    if (typeof deps.loadWatchlistConfig === 'function') {
      cfg = deps.loadWatchlistConfig(workspaceId);
    } else {
      const wlPath = resolveWorkspaceFileForId(workspaceId, 'watchlist.local.json');
      cfg = readJson(wlPath, null);
    }
    const items = Array.isArray(cfg?.items) ? cfg.items : [];
    const terms = [];
    const seen = new Set();
    for (const it of items) {
      for (const raw of [it?.name, it?.code]) {
        const s = String(raw || '').trim();
        if (!s || s.length < 2) continue;
        const low = s.toLowerCase();
        if (seen.has(low)) continue;
        seen.add(low);
        terms.push(s);
      }
    }
    return terms.slice(0, 60);
  } catch {
    return [];
  }
}

async function evaluateNewsStreamPushNow(deps = {}) {
  const pinnedWorkspaceId =
    typeof deps.workspaceId === 'string' && deps.workspaceId.trim()
      ? path.resolve(deps.workspaceId.trim())
      : path.resolve(getActiveProjectRootReadOnly());
  const boundAlertsPath = getAlertsPath(pinnedWorkspaceId);
  const boundNotifsPath = getNotifsPath(pinnedWorkspaceId);
  const boundBotStorePath = getBotStorePath(pinnedWorkspaceId);

  const store = loadWatchAlertsStore(boundAlertsPath);
  const newsCfg = normalizeNewsStreamConfig(store.newsStream);
  const now = deps.now ? new Date(deps.now) : new Date();
  const checkedAt = nowOffsetISO(now);

  if (!newsCfg.enabled && deps.force !== true) {
    return { ok: true, pushed: [], fetchedCount: 0, skipped: 'disabled', checkedAt };
  }

  const { items: rawCandidates, errors } = await fetchNewsStreamCandidates(newsCfg, deps);
  const selectedSourceSet = new Set(newsCfg.sources);
  const candidates = rawCandidates.filter((it) => !it.sourceId || selectedSourceSet.has(it.sourceId));

  const watchlistTerms = newsCfg.matchWatchlist ? collectWatchlistMatchTerms(pinnedWorkspaceId, deps) : [];
  const filterTerms = [...new Set([...newsCfg.keywords, ...watchlistTerms])];
  const hasFilterTerms = filterTerms.length > 0;
  const seenSet = new Set(deps.ignoreSeen === true ? [] : newsCfg.seenIds || []);

  const annotated = candidates.map((item) => {
    const hay = `${item.title || ''} ${item.summary || ''}`.toLowerCase();
    const matchedKeywords = hasFilterTerms
      ? filterTerms.filter((term) => hay.includes(term.toLowerCase())).slice(0, 6)
      : [];
    const passesFilter = hasFilterTerms
      ? matchedKeywords.length > 0
      : newsCfg.importantOnly
      ? Boolean(item.important)
      : true;
    return {
      ...item,
      matchedKeywords,
      passesFilter,
      pushed: false,
    };
  });

  const eligibleUnseen = annotated.filter((it) => it.passesFilter && !seenSet.has(it.id));
  const toPush = eligibleUnseen.slice(0, newsCfg.maxPushPerCycle);
  const pushedIds = new Set(toPush.map((it) => it.id));

  const pushedNotifications = [];
  for (const item of toPush) {
    const kwPrefix = item.matchedKeywords.length > 0 ? `[命中: ${item.matchedKeywords.join('/')}] ` : '';
    const title = `📰 ${item.sourceName || '财经快讯'}：${item.title}`;
    const body = `${kwPrefix}${item.summary || item.title}${item.publishedAt ? `（${item.publishedAt}）` : ''}`;
    const routeInfo = await dispatchAlertChannels({
      alert: {
        channels: newsCfg.channels,
        quietHours: newsCfg.quietHours,
      },
      title,
      body: item.url ? `${body}\n原文：${item.url}` : body,
      now,
      deps,
    });
    const ntf = pushBotNotification(
      {
        kind: 'news_stream',
        severity: item.important || item.matchedKeywords.length > 0 ? 'medium' : 'info',
        title,
        body,
        url: item.url || '',
        sourceName: item.sourceName || '',
        publishedAt: item.publishedAt || '',
        matchedKeywords: item.matchedKeywords,
        channels: routeInfo.channels,
        sentChannels: routeInfo.sentChannels,
        failedChannels: routeInfo.failedChannels,
        suppressedChannels: routeInfo.suppressedChannels,
        quietHoursSuppressed: routeInfo.quietHoursSuppressed,
        createdAt: checkedAt,
        skipSignalMirror: true,
      },
      boundNotifsPath
    );
    if (routeInfo.includeSignalStream && typeof deps.appendBotMessage === 'function') {
      const kwLine = item.matchedKeywords.length > 0 ? `\n命中关键词：${item.matchedKeywords.join('、')}` : '';
      const timeLine = item.publishedAt ? ` · ${item.publishedAt}` : '';
      deps.appendBotMessage({
        content: `📰 【新闻信息流 · ${item.sourceName || '快讯'}${timeLine}】\n${item.title}${item.summary && item.summary !== item.title ? `\n${item.summary}` : ''}${kwLine}`,
        mood: item.important ? 'excited' : 'curious',
        source: 'news_stream',
        title: item.title,
        url: item.url || undefined,
        sourceName: item.sourceName || undefined,
        publishedAt: item.publishedAt || undefined,
        matchedKeywords: item.matchedKeywords,
        storagePath: boundBotStorePath,
        expectedWorkspaceId: pinnedWorkspaceId,
      });
    }
    pushedNotifications.push(ntf);
  }

  // Persist seenIds (mark all fetched candidates seen so old backlog does not trickle later), recentItems & poll timestamps
  const nextSeen = [...(newsCfg.seenIds || [])];
  const nextSeenSet = new Set(nextSeen);
  for (const item of candidates) {
    if (item.id && !nextSeenSet.has(item.id)) {
      nextSeenSet.add(item.id);
      nextSeen.push(item.id);
    }
  }
  const latestStore = loadWatchAlertsStore(boundAlertsPath);
  const latestNews = normalizeNewsStreamConfig(latestStore.newsStream);
  latestStore.newsStream = normalizeNewsStreamConfig({
    ...latestNews,
    seenIds: nextSeen.slice(-MAX_NEWS_SEEN_IDS),
    recentItems: annotated.slice(0, MAX_NEWS_RECENT_ITEMS).map((it) => ({
      id: it.id,
      sourceId: it.sourceId,
      sourceName: it.sourceName,
      title: it.title,
      summary: it.summary,
      url: it.url,
      publishedAt: it.publishedAt,
      timestamp: it.timestamp,
      important: it.important,
      matchedKeywords: it.matchedKeywords,
      pushed: pushedIds.has(it.id),
    })),
    lastPolledAt: checkedAt,
    lastPushedAt: pushedNotifications.length > 0 ? checkedAt : latestNews.lastPushedAt,
    lastError: candidates.length === 0 && errors.length > 0 ? errors.join('；') : null,
  });
  saveWatchAlertsStore(latestStore, boundAlertsPath);

  return {
    ok: true,
    pushed: pushedNotifications,
    fetchedCount: candidates.length,
    matchedCount: annotated.filter((it) => it.passesFilter).length,
    errors,
    checkedAt,
  };
}

// ============================================================================
// 5. Bot 定时任务执行器（到点或手动立即执行，并主动推送到 Bot 气泡/聊天/Webhook）
// ============================================================================

const SESSION_TRACKER_TASK_MAP = {
  premarket_brief: 'pre_market',
  market_pulse: 'auction',
  midday_check: 'midday',
  close_review: 'close',
};

const runningTaskKeys = new Set();

async function runBotScheduledTask(taskId, deps = {}) {
  // Freeze workspace context and every state file path once at entry so async workspace switches never cross-write.
  const frozenSessionCtx = resolveWorkspaceContext({
    workspaceId: deps.workspaceId,
    marketPacketsDir: deps.marketPacketsDir,
    storePath: deps.sessionTrackerStorePath,
  });
  const memory = require('./memory/index.cjs');
  const memoryGuard = memory.getMemoryWorkspaceGuard();
  const boundSchedulesPath = getSchedulesPath(frozenSessionCtx.workspaceId);
  const boundNotifsPath = getNotifsPath(frozenSessionCtx.workspaceId);
  const boundBotStorePath = getBotStorePath(frozenSessionCtx.workspaceId);
  const lockKey = `${frozenSessionCtx.workspaceId.toLowerCase()}::${taskId}`;
  if (runningTaskKeys.has(lockKey)) {
    return {
      ok: false,
      skipped: 'already_running',
      error: '该定时任务正在执行中，已跳过重复触发。',
    };
  }
  runningTaskKeys.add(lockKey);

  try {
    const initialStore = loadBotSchedulesStore(boundSchedulesPath);
    const initialTask = initialStore.tasks.find((t) => t.id === taskId);
    if (!initialTask) throw new Error('未找到对应的 Bot 定时任务');
    const taskSnapshot = { ...initialTask };

    let sessionSnapshot = null;
    let sessionTrackerContext = '';
    let effectiveCutoff = null;
    let cutoffHyps = [];
    const mappedSessionId = SESSION_TRACKER_TASK_MAP[taskSnapshot.taskType] || null;
    if (mappedSessionId) {
      try {
        const todayStr = getShanghaiClockParts().dateStr;
        const runOpts = {
          _frozenWorkspaceContext: frozenSessionCtx,
          ...(typeof deps.collectLiveEvidence === 'function' ? { collectLiveEvidence: deps.collectLiveEvidence } : {}),
          ...(typeof deps.summarizeWithAi === 'function' ? { summarizeWithAi: deps.summarizeWithAi } : {}),
        };
        const runRes = await runSessionRecipe(
          {
            date: todayStr,
            sessionId: mappedSessionId,
            useAi: Boolean(taskSnapshot.useAi),
            note: `定时任务联动：${taskSnapshot.name}`,
          },
          runOpts
        );
        sessionSnapshot = runRes?.snapshot || null;
        const recipeDef = getSessionRecipe(mappedSessionId);
        effectiveCutoff = sessionSnapshot?.cutoff || `${todayStr}T${recipeDef?.cutoffHHMM || '15:10'}:00+08:00`;
        cutoffHyps = getHypothesesAtCutoff(todayStr, effectiveCutoff, {
          _frozenWorkspaceContext: frozenSessionCtx,
        });
        const hypLines = cutoffHyps.map((h) => {
          const latestUpd = Array.isArray(h.updates) && h.updates.length > 0 ? h.updates[h.updates.length - 1] : null;
          const statusLabel = h.finalVerdict ? `判定=${h.finalVerdict}` : h.confirmedByUser ? '已锁定追踪' : '待确认';
          const tail = latestUpd ? `；最新观察：${latestUpd.observation}` : '';
          return `- ${h.hypothesisId}（${statusLabel}）：${h.fact}${tail}`;
        });
        const snapLine = sessionSnapshot
          ? `分时快照已落盘：${sessionSnapshot.snapshotId}（状态：${sessionSnapshot.status}${sessionSnapshot.statusReason ? `，${sessionSnapshot.statusReason}` : ''}）`
          : '';
        sessionTrackerContext = [
          snapLine,
          hypLines.length > 0 ? `截至 ${effectiveCutoff} 的追踪假设：\n${hypLines.join('\n')}` : `截至 ${effectiveCutoff} 暂无登记假设。`,
        ]
          .filter(Boolean)
          .join('\n');
      } catch {
        // 非致命：分时追踪落盘或读取失败不影响原有定时播报
      }
    }

    let reportText = '';
    let usedAi = false;

    if (taskSnapshot.useAi && typeof deps.runBotChat === 'function') {
      try {
        const promptPayload = sessionTrackerContext
          ? `[定时任务自动触发：${taskSnapshot.name}] ${taskSnapshot.prompt}\n\n[分时追踪联动上下文]\n${sessionTrackerContext}`
          : `[定时任务自动触发：${taskSnapshot.name}] ${taskSnapshot.prompt}`;
        const chatRes = await deps.runBotChat(promptPayload, null, {
          storagePath: boundBotStorePath,
          expectedWorkspaceId: frozenSessionCtx.workspaceId,
          taskType: taskSnapshot.taskType,
          ...(mappedSessionId
            ? {
                sessionCutoffMode: true,
                cutoff: effectiveCutoff,
                sessionSnapshotSummary: sessionSnapshot?.summaryMarkdown || '',
                cutoffHypotheses: cutoffHyps,
              }
            : {}),
        });
        reportText = chatRes?.message?.content || '';
        usedAi = Boolean(reportText);
      } catch (err) {
        reportText = `（AI 播报执行降级：${err.message}）`;
      }
    }

    if (!reportText || !usedAi) {
      if (mappedSessionId) {
        // 四大标准分时任务严格复用同一 cutoff 快照结论，绝不绕过截止点另抓无 cutoff 限制的实时行情
        let snapshotBody = sessionSnapshot?.summaryMarkdown || '本时段暂无通过截止点门禁的可核对事实（已记为数据缺口）。';
        if (taskSnapshot.taskType === 'premarket_brief' && effectiveCutoff &&
            path.resolve(frozenSessionCtx.workspaceId) === memoryGuard.workspaceKey) {
          const scoped = await memory.compileAgentMemoryContext({
            taskScope: 'premarket_brief', asOfDate: effectiveCutoff, onlyTaskPreference: true,
            workspaceGuard: memoryGuard,
          }).catch(() => null);
          if (scoped?.enabled) snapshotBody = formatPremarketFallback(sessionSnapshot, scoped.promptText, cutoffHyps);
        }
        reportText = `⏰ 定时任务「${taskSnapshot.name}」分时播报：\n${snapshotBody}${sessionTrackerContext ? `\n\n${sessionTrackerContext}` : ''}`;
      } else {
        // 非分时自定义任务保留零 Token 实时快报兜底
        const snap = typeof deps.getMiniTickerSnapshot === 'function' ? await deps.getMiniTickerSnapshot(true).catch(() => null) : null;
        const stockLines = (snap?.stocks || [])
          .slice(0, 6)
          .map((s) => `${s.name} ${s.pct != null ? `${s.pct >= 0 ? '+' : ''}${s.pct}%` : '-'}`)
          .join(' ｜ ');
        reportText = `⏰ 定时任务「${taskSnapshot.name}」播报：\n盘面情绪：${snap?.sentiment?.label || '已更新'}（温度 ${snap?.sentiment?.score ?? '-'} 分，涨停 ${snap?.sentiment?.ztCount ?? '-'} / 跌停 ${snap?.sentiment?.dtCount ?? '-'}）\n核心自选：${stockLines || '暂无数据'}\n预设指令：${taskSnapshot.prompt}`;
      }
      if (typeof deps.appendBotMessage === 'function') {
        deps.appendBotMessage({ content: reportText, mood: 'happy', storagePath: boundBotStorePath });
      }
    }

    const runAtIso = nowOffsetISO();
    const runDate = runAtIso.slice(0, 10);
    const runSummary = reportText.slice(0, 220);

    // Re-read latest store at the frozen workspace path and merge only this taskId.
    const latestStore = loadBotSchedulesStore(boundSchedulesPath);
    const latestTarget = latestStore.tasks.find((t) => t.id === taskId);
    let savedStore = latestStore;
    let updatedTask = { ...taskSnapshot, lastRunAt: runAtIso, lastRunDate: runDate, lastSummary: runSummary };
    if (latestTarget) {
      latestTarget.lastRunAt = runAtIso;
      latestTarget.lastRunDate = runDate;
      latestTarget.lastSummary = runSummary;
      savedStore = saveBotSchedulesStore(latestStore, boundSchedulesPath);
      updatedTask = latestTarget;
    }

    const ntf = pushBotNotification(
      {
        kind: 'schedule_report',
        severity: 'info',
        title: `⏰ Bot 定时播报：${taskSnapshot.name}`,
        body: runSummary,
      },
      boundNotifsPath
    );
    if (taskSnapshot.notifyWebhook) {
      sendOptionalWebhook(`Bot定时任务·${taskSnapshot.name}`, reportText).catch(() => {});
    }

    return { ok: true, task: updatedTask, reportText, notification: ntf, store: savedStore, ...(sessionSnapshot ? { sessionSnapshot } : {}) };
  } finally {
    runningTaskKeys.delete(lockKey);
  }
}

function getVisibleAlertsStore(workspaceId = null) {
  const store = loadWatchAlertsStore(getAlertsPath(workspaceId));
  const cryptoEnabled = getEditionInfo().features.crypto;
  if (cryptoEnabled) {
    return {
      ...store,
      filteredUnsupportedCount: 0,
      unsupportedNotice: null,
    };
  }
  const visible = [];
  let hiddenCount = 0;
  for (const al of store.alerts || []) {
    if (isUnsupportedAssetSecid(al?.secid) || String(al?.marketKind || '').toUpperCase() === 'CRYPTO') {
      hiddenCount += 1;
      continue;
    }
    visible.push(al);
  }
  return {
    ...store,
    alerts: visible,
    filteredUnsupportedCount: hiddenCount,
    unsupportedNotice:
      hiddenCount > 0 ? `已自动过滤 ${hiddenCount} 条当前版本不支持的历史资产预警（原配置已保留，未修改本地文件）` : null,
  };
}

function getBotWatchFullState(workspaceId = null) {
  const allowPublicWeb = Boolean(getEditionInfo()?.features?.allowCommunityScrapers);
  return {
    alertsStore: getVisibleAlertsStore(workspaceId),
    schedulesStore: loadBotSchedulesStore(getSchedulesPath(workspaceId)),
    notifications: getUnreadAlertSummary(getNotifsPath(workspaceId)),
    conditionCatalog: ALERT_CONDITIONS,
    scheduleTemplates: SCHEDULE_TEMPLATES,
    newsSourceCatalog: NEWS_STREAM_SOURCES.map((s) => ({
      ...s,
      available: !s.requiresCommunityScrapers || allowPublicWeb,
    })),
  };
}

let daemonTimer = null;
let isPolling = false;
let lastWatchEvalAt = 0;
let lastNewsPollAt = 0;

function startBotWatchDaemon(deps = {}) {
  if (daemonTimer) return;
  daemonTimer = setInterval(async () => {
    if (isPolling) return;
    isPolling = true;
    try {
      if (deps.canRunBackground && !(await deps.canRunBackground())) return;
      const now = new Date();
      const tickWorkspaceId = path.resolve(getActiveProjectRootReadOnly());

      // 1) 检查到点的 Bot 定时任务（归属 calendar_weekday：仅按自然周一至五，不受股市休市表影响）
      const schedStore = loadBotSchedulesStore(getSchedulesPath(tickWorkspaceId));
      for (const task of schedStore.tasks) {
        const schedGate = evaluateBotWatchScheduleGate(task, now);
        if (schedGate.allowed) {
          await runBotScheduledTask(task.id, { ...deps, workspaceId: tickWorkspaceId }).catch(() => {});
        }
      }

      // 2) 按 pollIntervalSec 节流并按目标市场分类时钟门控（CN / HK / US / GLOBAL 各自独立校验休市、半日市与 unknown_calendar）
      const alStore = loadWatchAlertsStore(getAlertsPath(tickWorkspaceId));
      const intervalMs = clampPollIntervalSec(alStore.pollIntervalSec, DEFAULT_POLL_INTERVAL_SEC) * 1000;
      const alertGates = evaluateBotWatchAlertsGate(alStore, now);
      const shouldScanTech = alertGates.shouldScanTech;
      const shouldEvalAlerts = alertGates.shouldEvalAlerts;

      if (alStore.enabled && (shouldEvalAlerts || shouldScanTech) && Date.now() - lastWatchEvalAt >= intervalMs) {
        lastWatchEvalAt = Date.now();
        await evaluateWatchAlertsNow({ ...deps, workspaceId: tickWorkspaceId, now, alertGates }).catch(() => {});
      }

      // 3) 7×24 智能 Agent 新闻信息流推送轮询（独立于股市开市时钟，外发渠道仍遵循 quietHours）
      const newsCfg = normalizeNewsStreamConfig(alStore.newsStream);
      const newsIntervalMs = clampNewsPollIntervalSec(newsCfg.pollIntervalSec, DEFAULT_NEWS_POLL_INTERVAL_SEC) * 1000;
      if (alStore.enabled && newsCfg.enabled && Date.now() - lastNewsPollAt >= newsIntervalMs) {
        lastNewsPollAt = Date.now();
        await evaluateNewsStreamPushNow({ ...deps, workspaceId: tickWorkspaceId, now }).catch(() => {});
      }
    } finally {
      isPolling = false;
    }
  }, MIN_POLL_INTERVAL_SEC * 1000);
  if (daemonTimer.unref) daemonTimer.unref();
}

module.exports = {
  MIN_POLL_INTERVAL_SEC,
  MAX_POLL_INTERVAL_SEC,
  clampPollIntervalSec,
  MIN_NEWS_POLL_INTERVAL_SEC,
  MAX_NEWS_POLL_INTERVAL_SEC,
  clampNewsPollIntervalSec,
  NEWS_STREAM_SOURCES,
  normalizeNewsStreamConfig,
  ALERT_CONDITIONS,
  ALERT_CHANNELS,
  ALERT_SCHEDULE_MODES,
  ALERT_LOGICS,
  SCHEDULE_TEMPLATES,
  loadWatchAlertsStore,
  updateWatchSettings,
  upsertWatchAlert,
  toggleWatchAlert,
  deleteWatchAlert,
  loadBotSchedulesStore,
  upsertBotSchedule,
  toggleBotSchedule,
  deleteBotSchedule,
  loadNotificationsStore,
  pushBotNotification,
  mirrorNotificationToSignalStream,
  markNotificationsRead,
  getUnreadAlertSummary,
  evaluateWatchAlertsNow,
  fetchNewsStreamCandidates,
  evaluateNewsStreamPushNow,
  runBotScheduledTask,
  getBotWatchFullState,
  startBotWatchDaemon,
  isCnTradingHour,
  evaluateBotWatchScheduleGate,
  evaluateBotWatchAlertsGate,
  isAlertExpired,
  isWithinQuietHours,
  getAlertMarketDateKey,
  evaluateSingleCondition,
  evaluateCompoundAlertConditions,
  dispatchAlertChannels,
};
