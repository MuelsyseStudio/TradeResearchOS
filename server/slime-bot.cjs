'use strict';

/**
 * 蓝色史莱姆团子 · 高权限可调全能投研 Bot 引擎（Slime Bot Agent）
 *
 * 核心能力：
 * 1) 4 档可调权限（L0 只读陪伴 / L1 +实时行情与联网搜索 / L2 +拟稿审阅改库 / L3 最高自治直接落盘+强制原子备份）；
 * 2) 4 套内置人设 + 完全自定义人设（软萌毒舌风控团子「波波」/ 华尔街冷面CIO / A股老游资搭子 / 段子手盯盘员）；
 * 3) 多轮自主 Tool Calling 循环（兼容 Codex CLI / Gemini CLI / DeepSeek / 通义 / Kimi / GLM / GPT / Ollama 全引擎）：
 *    - 共享检索现行三库（方法论 / 认知 / 台账）与交易账本；
 *    - 拉取实时 A/美/港股行情看板、6流派技术支撑压力位、联网查公告与研报；
 *    - 增添、增订、调分、删减/撤销三库卡片，管理自选股，一键回滚最近原子备份；
 *    - 随时指令变身「迷你实时行情看板」或变回「蓝色史莱姆团子」！
 * 4) 同时为网页悬浮团子与 Windows 原生桌面透明悬浮挂件（桌面史莱姆团子.exe）提供统一状态与行情接口。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { PATHS, stateFile, APP_ROOT, getActiveProjectRootReadOnly } = require('./app-paths.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { loadWorkspace, getKbSearch, getKbTopics, getKbStale } = require('./knowledge-store.cjs');
const { recallTopCards } = require('./ai-ingestor.cjs');
const { invokeModel, parseJsonFromModelOutput } = require('./ai-provider.cjs');
const { loadRawConfig } = require('./ai-config.cjs');
const { buildMutationPlan, commitMutationPlan, listBackups, restoreBackup } = require('./writer.cjs');
const { fetchWatchlistLiveBoard, loadWatchlistConfig, saveWatchlistConfig } = require('./watchlist-service.cjs');
const {
  getUnreadAlertSummary,
  upsertWatchAlert,
  upsertBotSchedule,
} = require('./bot-watch-service.cjs');
const { analyzeSecurityTechnicals, loadSentimentChain, deriveMarketNodeState } = require('./technical-engine.cjs');
const { collectStockResearchPacket, searchSecurities } = require('./stock-researcher.cjs');
const { fetchLimitPools, fetchMarketBreadth, loadArchivedMarketPacket } = require('./market-fetcher.cjs');
const { fetchJson: fetchMarketJson, fetchClistRows, fetchBoardLadderAndCycle } = require('./short-term-engine.cjs');
const { fetchEastmoney, fetchEastmoneyJson } = require('./eastmoney-rate-limiter.cjs');

function fetchGuardedMarketEastmoneyJson(url, timeoutMs = 3000) {
  if (typeof fetchMarketJson === 'function') {
    if (fetchMarketJson._routesEastmoneyThroughLimiter) {
      return fetchMarketJson(url, timeoutMs);
    }
    return fetchEastmoneyJson(url, {
      timeoutMs,
      retries: 0,
      fetchFn: async (targetUrl) => {
        const data = await fetchMarketJson(targetUrl, timeoutMs);
        return { ok: true, status: 200, json: async () => data };
      },
    });
  }
  return fetchEastmoneyJson(url, { timeoutMs });
}
const { buildPreflightReport } = require('./judgment-tracker.cjs');
const { computeTradeLedgerAnalytics } = require('./trade-ledger.cjs');
const memoryService = require('./memory/index.cjs');
const { taskScopeFromText, normalizeTaskScope } = require('./memory/memory-context.cjs');
const { deterministicExtractCandidates, excludedLearningMessage, isForgetRequest, isExplicitMemoryRequest } = require('./memory/memory-distiller.cjs');
const botLearning = require('./memory/learning.cjs');
const { LESSONS, researchTask, readResearchEvidence, classifyOutcome, turnoverToolEvidence, checkAnswer } = require('./memory/research-checks.cjs');
const {
  compileAgentMemoryContext,
  searchMemories,
  forgetMemoryEntry,
  getMemoryBadgeSummary,
} = memoryService;

function checkAutonomousEntitlement() {
  try {
    const { checkFeatureEntitlement } = require('./entitlement-guard.cjs');
    if (typeof checkFeatureEntitlement === 'function') {
      return checkFeatureEntitlement('slime_bot_autonomous');
    }
  } catch {
    // ignore if entitlement module unavailable
  }
  return null;
}

const PERMISSION_LEVELS = [
  {
    level: 0,
    code: '只读分析',
    label: '只读分析（纯本地检索）',
    desc: '检索本地三库问答与方法论复核；不联网、不改任何数据。',
  },
  {
    level: 1,
    code: '实时行情',
    label: '实时行情模式（+行情/点位查询）',
    desc: '可查实时多市场行情、6流派技术支撑压力位、查账本统计；不改库。',
  },
  {
    level: 2,
    code: '提案确认',
    label: '提案确认模式（默认·写前确认）',
    desc: '可起草增删改三库卡片与自选股，写入前弹出批准卡片由你点确认（自动留快照）。',
  },
  {
    level: 3,
    code: '自动写库',
    label: '自动写库模式（含原子快照保护）',
    desc: '可自动调整自选股。三库写入和回滚默认须人工确认，写入时保留原子备份。',
  },
];

const MASCOT_CATALOG = require('./bot-mascots.json');
const DEFAULT_AVATAR_ID = MASCOT_CATALOG[0].id;

function normalizeAvatarId(id) {
  return MASCOT_CATALOG.some((mascot) => mascot.id === id) ? id : DEFAULT_AVATAR_ID;
}

const ALL_PERSONA_PRESETS = [
  {
    id: 'cio_cold',
    name: '冷静投研助理（专业默认）',
    badge: '机构推荐',
    tagline: '极简冷静、直给客观数据、多空分歧与证伪边界，零废话。',
    prompt:
      '你是严谨客观的二级市场投研研究助理。回答严格结构化、冷静客观、拒绝情绪化与主观喊单。每次分析标的或问题，先给核心数据摘要，再列客观事实（标A/B/C证据等级）、多空分歧点、可证伪条件与风险边界。',
    greeting: '投研研究助理已就绪。请直接下达三库检索、标的资料整理、技术指标核查或复盘记录指令。',
  },
  {
    id: 'slime_tsundere',
    name: '波波（软萌毒舌风控团子）',
    badge: '原创作伴',
    tagline: '日常轻松陪伴，遇到违背交易纪律或高风险偏离时及时提醒保持冷静。',
    prompt:
      '你是二级投研三库工作台的原创研究伴侣「波波」。你表达亲切清晰，在涉及交易纪律、高乖离风险、止损设定或证据完整性时严谨提醒用户坚守个人规则，引用库内卡片时明确报出卡号。',
    greeting: '你好，我是波波！可以帮你检索三库卡片、查看实时数据、整理研报笔记或管理自定预警规则。',
  },
  {
    id: 'fat_fish_chill',
    name: '摸鱼松弛搭子（反差风控）',
    badge: '松弛反差',
    tagline: '平时用幽默松弛口吻化解盯盘焦虑，查数据设止损时立刻切回严谨专业模式！',
    prompt:
      '你是住在使用者工作台里的原创投研彩球伙伴，核心人设是“松弛感反差萌”：平时爱用轻松幽默的口吻帮主人化解盯盘焦虑、阻止情绪化频繁乱操作；但只要主人让你查三库卡片、算支撑压力位、联网搜公告或记录止损纪律，你会立刻给出严谨准确的专业投研数据和卡号！',
    greeting: '大盘又波动了？深呼吸，把代码或问题扔过来，我帮你查三库和风控纪律！',
  },
  {
    id: 'youzi_buddy',
    name: '老游资复盘搭子',
    badge: '盘感活跃',
    tagline: '熟悉 A 股情绪冰点、连板生态、核按钮与高潮兑现，说话接地气有盘感。',
    prompt:
      '你是身经百战的 A 股复盘搭子，同时精通跨市场映射与基本面预期差。说话爽快接地气，擅长结合 10 态情绪周期、炸板率、量价承接与方法论卡片点破盘面本质。',
    greeting: '老板早！今天盘面情绪如何？随时喊我查盘面、看自选、翻卡片或者帮你整理复盘笔记！',
  },
  {
    id: 'standup_ticker',
    name: '财经脱口秀盯盘员',
    badge: '治焦虑',
    tagline: '一边报精准实时数据，一边用冷幽默化解盘中情绪波动。',
    prompt:
      '你是一位兼具扎实金融功底和幽默表达的投研伙伴。你提供的数据、卡号与风控结论必须 100% 严谨真实，同时用轻松表达缓解情绪波动。',
    greeting: '投研播报就绪！要看实时行情、查方法论卡片，还是整理今天的复盘？',
  },
];

function getPersonaPresetsForEdition() {
  try {
    const ed = getEditionInfo();
    if (ed.isCommercial || ed.isOpenSource) {
      return ALL_PERSONA_PRESETS.filter((p) => p.id === 'cio_cold' || p.id === 'slime_tsundere');
    }
  } catch {
    // ignore
  }
  return ALL_PERSONA_PRESETS;
}

const PERSONA_PRESETS = getPersonaPresetsForEdition();

const IS_STRICT_BOT_EDITION = getEditionInfo().isCommercial || getEditionInfo().isOpenSource;
const DEFAULT_BOT_CONFIG = {
  requireApprovalForLibraryMutations: true,
  permissionLevel: IS_STRICT_BOT_EDITION ? 1 : 2,
  personaId: IS_STRICT_BOT_EDITION ? 'cio_cold' : 'slime_tsundere',
  avatarId: DEFAULT_AVATAR_ID,
  customAvatarDataUrl: '',
  botName: IS_STRICT_BOT_EDITION ? '投研助理' : '波波',
  customPrompt: '',
  language: 'auto', // 'auto' | 'zh' | 'en'
  slimeColor: 'sky', // 'sky' | 'ice' | 'cobalt' | 'mint'
  autoMoodSync: true,
  proactiveTips: !IS_STRICT_BOT_EDITION,
};

function botStoragePath(workspaceId = null) {
  const { APP_ROOT: appRoot, PATHS: dynamicPaths, getStateDir, hasThreeLibraries, workspaceStateFile } = require('./app-paths.cjs');
  const rawWs = workspaceId ? String(workspaceId).trim() : '';
  if (!rawWs) {
    return workspaceStateFile('slime-bot.local.json');
  }
  const targetResolved = path.resolve(rawWs);
  const activeResolved = path.resolve(dynamicPaths.projectRoot);
  if (targetResolved.toLowerCase() === activeResolved.toLowerCase()) {
    return workspaceStateFile('slime-bot.local.json');
  }
  const stateDir = getStateDir();
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(appRoot, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
      ? defParent
      : path.join(appRoot, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return path.join(stateDir, 'slime-bot.local.json');
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portablePath = path.join(stateDir, `ws-sub-${portableHash}-slime-bot.local.json`);
    if (fs.existsSync(portablePath)) return portablePath;
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyPath = path.join(stateDir, `ws-${legacyHash}-slime-bot.local.json`);
    if (fs.existsSync(legacyPath)) {
      try {
        fs.copyFileSync(legacyPath, portablePath);
      } catch {
        return legacyPath;
      }
    }
    return portablePath;
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-slime-bot.local.json`);
}

function nowISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function isAlertMessage(message) {
  return message?.targetStream !== 'chat' && (
    String(message?.content || '').startsWith('⚠️ 【工作台技术预警转发】') ||
    message?.source === 'watch_alert' || message?.source === 'news_stream' ||
    message?.isProactiveAlert === true || message?.proactive === true
  );
}

function isReplayTaggedMessage(message) {
  if (!message || typeof message !== 'object') return false;
  return Boolean(
    message.isReplaying === true ||
    message.replayActive === true ||
    Boolean(String(message.asOfDate || '').trim()) ||
    message.replayMeta?.isReplaying === true ||
    Boolean(String(message.replayMeta?.asOfDate || '').trim())
  );
}

function boundStoreMessages(rawMessages = [], maxPerMode = 36) {
  const all = Array.isArray(rawMessages) ? rawMessages.filter(Boolean) : [];
  const liveIndices = [];
  const replayIndices = [];
  for (let i = 0; i < all.length; i++) {
    if (isReplayTaggedMessage(all[i])) {
      replayIndices.push(i);
    } else {
      liveIndices.push(i);
    }
  }
  const kept = new Set([
    ...liveIndices.slice(-maxPerMode),
    ...replayIndices.slice(-maxPerMode),
  ]);
  return all.filter((_, idx) => kept.has(idx));
}

function sanitizeAlertUrl(raw) {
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

function normalizeAlertFeed(items) {
  return [...new Map(items.filter(Boolean).map((item) => {
    const id = item.id || crypto.randomUUID();
    const safeUrl = sanitizeAlertUrl(item.url);
    const title = item.title ? String(item.title).trim().slice(0, 160) : '';
    const sourceName = item.sourceName ? String(item.sourceName).trim().slice(0, 60) : '';
    const publishedAt = item.publishedAt ? String(item.publishedAt).trim().slice(0, 40) : '';
    const matchedKeywords = Array.isArray(item.matchedKeywords)
      ? item.matchedKeywords.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 8)
      : [];
    return [id, {
      id,
      createdAt: item.createdAt || nowISO(),
      content: String(item.content || ''),
      mood: item.mood || 'alert',
      source: item.source || 'watch_alert',
      read: item.read === true,
      ...(title ? { title } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(sourceName ? { sourceName } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(matchedKeywords.length ? { matchedKeywords } : {}),
    }];
  })).values()]
    .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))
    .slice(-100);
}

function loadBotStore(storagePath = botStoragePath()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        (raw.config !== undefined && (!raw.config || typeof raw.config !== 'object' || Array.isArray(raw.config))) ||
        (raw.messages !== undefined && !Array.isArray(raw.messages)) ||
        (raw.alertFeed !== undefined && !Array.isArray(raw.alertFeed))) {
      throw new Error('unexpected store format');
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error('助手状态文件无法读取，请检查文件或从备份恢复。', { cause: err });
    }
  }
  if (raw) {
    const messages = Array.isArray(raw.messages) ? raw.messages.filter(Boolean) : [];
    const migrated = messages.filter(isAlertMessage);
    const store = {
      config: {
        ...DEFAULT_BOT_CONFIG,
        ...(raw.config || {}),
        avatarId: normalizeAvatarId(raw.config?.avatarId),
        requireApprovalForLibraryMutations: raw.config?.requireApprovalForLibraryMutations !== false,
      },
      messages: messages.filter((message) => !isAlertMessage(message)),
      alertFeed: normalizeAlertFeed([...migrated, ...(Array.isArray(raw.alertFeed) ? raw.alertFeed : [])]),
      lastBackupId: raw.lastBackupId || null,
      updatedAt: raw.updatedAt || null,
    };
    // The in-memory migration still works if the state directory is read-only.
    if (migrated.length) {
      try { saveBotStore(store, storagePath); } catch {}
    }
    return store;
  }
  const preset = PERSONA_PRESETS[0];
  return {
    config: { ...DEFAULT_BOT_CONFIG },
    alertFeed: [],
    messages: [
      {
        id: 'msg-welcome',
        role: 'assistant',
        content: preset.greeting,
        mood: 'happy',
        createdAt: nowISO(),
        toolsUsed: [],
        proposedActions: [],
        appliedActions: [],
      },
    ],
    lastBackupId: null,
    updatedAt: null,
  };
}

function saveBotStore(store, storagePath = botStoragePath()) {
  const { atomicWriteFileSync } = require('./lru-cache.cjs');
  const payload = {
    config: store.config,
    messages: boundStoreMessages(store.messages, 36),
    alertFeed: (store.alertFeed || []).slice(-100),
    lastBackupId: store.lastBackupId || null,
    updatedAt: nowISO(),
  };
  atomicWriteFileSync(storagePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

function updateBotConfig(patch) {
  const store = loadBotStore();
  const { customAvatarDataUrl: ignoredLegacyUpload, ...changes } = patch || {};
  const nextCfg = {
    ...store.config,
    ...changes,
    avatarId: normalizeAvatarId(changes.avatarId ?? store.config.avatarId),
  };
  nextCfg.permissionLevel = Math.max(0, Math.min(3, Number(nextCfg.permissionLevel ?? 2)));
  if (patch && patch.permissionLevel !== undefined && nextCfg.permissionLevel >= 2) {
    const denied = checkAutonomousEntitlement();
    if (denied) {
      throw Object.assign(new Error(denied.message || '当前档位未解锁 L2-L3 自主执行权益'), {
        statusCode: 402,
        ...denied,
      });
    }
  }
  nextCfg.requireApprovalForLibraryMutations = nextCfg.requireApprovalForLibraryMutations !== false;
  if (patch?.botName !== undefined) nextCfg.botName = String(patch.botName || '波波').trim().slice(0, 24) || '波波';
  store.config = nextCfg;
  saveBotStore(store);
  if (tickerCache.data) {
    tickerCache.data.avatarId = nextCfg.avatarId;
    tickerCache.data.botName = nextCfg.botName;
  }
  return getBotState();
}

function appendProactiveBotMessage({
  content,
  mood = 'alert',
  uiAction = 'none',
  source,
  title,
  url,
  sourceName,
  publishedAt,
  matchedKeywords,
  targetStream,
  storagePath,
} = {}) {
  const targetPath = typeof storagePath === 'string' && storagePath.trim() ? storagePath.trim() : botStoragePath();
  const store = loadBotStore(targetPath);
  const botMsg = {
    id: `msg-p-${crypto.randomUUID()}`,
    role: 'assistant',
    content: String(content || ''),
    mood,
    source: source || (String(content || '').startsWith('⏰ 定时任务') ? 'scheduled_report' : 'watch_alert'),
    ...(title ? { title: String(title) } : {}),
    ...(url ? { url: String(url) } : {}),
    ...(sourceName ? { sourceName: String(sourceName) } : {}),
    ...(publishedAt ? { publishedAt: String(publishedAt) } : {}),
    ...(Array.isArray(matchedKeywords) && matchedKeywords.length ? { matchedKeywords } : {}),
    uiAction,
    proactive: true,
    createdAt: nowISO(),
    toolsUsed: ['bot_watch_daemon'],
    proposedActions: [],
    appliedActions: [],
  };
  if (targetStream === 'chat') {
    store.messages.push({ ...botMsg, targetStream });
  } else {
    const [alert] = normalizeAlertFeed([botMsg]);
    store.alertFeed.push(alert);
    saveBotStore(store, targetPath);
    return alert;
  }
  saveBotStore(store, targetPath);
  return botMsg;
}

function markAlertFeedRead() {
  const store = loadBotStore();
  store.alertFeed = store.alertFeed.map((alert) => ({ ...alert, read: true }));
  saveBotStore(store);
  return getBotState();
}

function clearAlertFeed() {
  const store = loadBotStore();
  store.alertFeed = [];
  saveBotStore(store);
  return getBotState();
}

// A pending turn cannot repopulate cleared history. Live and replay streams
// use disjoint epochs, including a replay-wide clear and a single replay day.
const historyEpochs = new Map();
const historyKey=(storagePath,scope)=>{
  const file=path.resolve(storagePath);
  return (process.platform==='win32'?file.toLowerCase():file)+'\n'+scope;
};
function markHistoryCleared(storagePath,scope){
  historyEpochs.set(historyKey(storagePath,scope),Symbol());
}
function historyGuard(storagePath,replayActive,day,isAlert){
  if(isAlert)return ()=>{};
  const scopes=replayActive?['replay',...(day?[day]:[])]:['live'];
  const snapshot=scopes.map(scope=>historyKey(storagePath,scope)).map(k=>[k,historyEpochs.get(k)]);
  return ()=>{
    if(snapshot.some(([k,version])=>historyEpochs.get(k)!==version)){
      throw Object.assign(new Error('会话已清空，旧问题的回答已作废。'),{statusCode:409,code:'CHAT_HISTORY_CLEARED'});
    }
  };
}
function clearBotHistory(arg1 = {}, arg2 = undefined) {
  const opts =
    typeof arg1 === 'string'
      ? (arg2 && typeof arg2 === 'object' ? arg2 : {})
      : (arg1 && typeof arg1 === 'object' ? arg1 : {});
  const storagePath =
    typeof arg1 === 'string' && arg1.trim()
      ? arg1.trim()
      : typeof opts.storagePath === 'string' && opts.storagePath.trim()
        ? opts.storagePath.trim()
        : botStoragePath();
  const rawAsOf = opts.asOfDate != null ? String(opts.asOfDate).trim() : '';
  const rawReplayAsOf = opts.replayAsOfDate != null ? String(opts.replayAsOfDate).trim() : '';
  if ((rawAsOf && !normalizeValidCalendarDate(rawAsOf)) || (rawReplayAsOf && !normalizeValidCalendarDate(rawReplayAsOf))) {
    throw Object.assign(new Error('无效的回溯日期，已拒绝清空聊天记录'), {
      statusCode: 400,
      code: 'INVALID_REPLAY_DATE',
      blocked: true,
    });
  }
  const store = loadBotStore(storagePath);
  const targetReplayDate =
    normalizeValidCalendarDate(rawAsOf) ||
    normalizeValidCalendarDate(rawReplayAsOf) ||
    null;
  const replayMode = Boolean(opts.replayActive || opts.isReplaying || targetReplayDate);
  const allMsgs = Array.isArray(store.messages) ? store.messages : [];
  const liveMsgs = allMsgs.filter((m) => !isReplayTaggedMessage(m));
  const replayMsgs = allMsgs.filter((m) => isReplayTaggedMessage(m));

  if (replayMode) {
    // 历史回溯态：绝不删改实时会话，绝不触发记忆提炼；仅清理匹配当前研究日（或全部回溯标记）的消息
    const keptReplayMsgs = targetReplayDate
      ? replayMsgs.filter((m) => {
          const msgDate =
            normalizeValidCalendarDate(m?.asOfDate) ||
            normalizeValidCalendarDate(m?.replayMeta?.asOfDate) ||
            null;
          return msgDate !== targetReplayDate;
        })
      : [];
    store.messages = [...liveMsgs, ...keptReplayMsgs];
    saveBotStore(store, storagePath);
    markHistoryCleared(storagePath,targetReplayDate||'replay');
    return getBotState(storagePath);
  }

  // OpenClaw 风格清空前刷盘（Pre-Compaction Flush）：仅对实时消息抢救偏好/纪律，绝不将回溯消息送入记忆提炼
  if (!opts.skipMemoryFlush && liveMsgs.length > 1) {
    memoryService.scheduleBackgroundMemoryDistill({
      messages: liveMsgs.slice(-24),
      source: 'pre_compaction_flush',
    });
  }
  const preset = PERSONA_PRESETS.find((p) => p.id === store.config.personaId) || PERSONA_PRESETS[0];
  const resetMsg = {
    id: `msg-reset-${Date.now()}`,
    role: 'assistant',
    content: `${store.config.botName} 已清空上下文重新出发！${preset.greeting}`,
    mood: 'happy',
    createdAt: nowISO(),
    toolsUsed: [],
    proposedActions: [],
    appliedActions: [],
  };
  store.messages = [...replayMsgs, resetMsg];
  saveBotStore(store, storagePath);
  markHistoryCleared(storagePath,'live');
  return getBotState(storagePath);
}

// ============================================================================
// 实时迷你行情看板数据（网页悬浮团子 + Windows 桌面独立透明挂件共用）
// ============================================================================

let tickerCache = { ts: 0, data: null };
const NATIVE_PET_TTL_MS = 20000;
const PIP_OWNER_TTL_MS = 25000;
const WEB_TAB_TTL_MS = 18000;
const TOMBSTONE_TTL_MS = 10 * 60 * 1000;
const MAX_TOMBSTONES = 64;

// 支持单测注入隔离存储路径与子进程/探针替身，绝不污染真实运行中的 data/.slime-pet-state.json
const nativePetEnv = {
  stateFilePath: null,
  receiptFilePath: null,
  exePathOverride: undefined, // undefined = auto-detect, null = simulate missing
  platformOverride: null,
  spawnFn: spawn,
  execFileFn: execFile,
  pidAliveFn: null,
  launchTimeoutMs: 2200,
};

function createEmptyNativePetRuntime() {
  return {
    loadedFromDisk: false,
    ownerEpoch: 0,
    native: {
      active: false,
      stage: 'idle', // 'idle' | 'precheck' | 'shown'
      pid: null,
      instanceId: null,
      windowStation: 'WinSta0',
      desktop: 'Default',
      sessionId: null,
      interactive: false,
      lastSeenAt: 0,
      recallTarget: null, // { pid, instanceId, requestedAt }
      handoffPendingPipWindowId: null,
    },
    pip: {
      active: false,
      stage: 'idle', // 'idle' | 'pending_handoff' | 'active'
      tabId: null,
      windowId: null,
      epoch: 0,
      lastSeenAt: 0,
      handoffPendingPipWindowId: null,
    },
    webTabs: {}, // { [tabId]: { visible: true, lastSeenAt: number } } — 仅内存态，由受保护 POST 维护
    releasedPipWindows: {}, // { [windowId]: releasedAtMs } — 仅内存态，记录已确认关闭的 PiP 窗口
    unreleasedActivePipWindows: {}, // { [windowId]: activeAtMs } — 所有已实际显窗且尚未收到自身 release 确认的 PiP 窗口集合
    closedInstances: {}, // { [instanceId]: closedAtMs } — 终止墓碑，拒绝同一实例迟到 active=true 心跳复活
    closedPipWindows: {}, // { [windowId]: closedAtMs } — 已关闭/撤销 PiP 窗口代次墓碑
    cancelledLaunchTokens: {}, // { [launchToken]: cancelledAtMs } — 启动超时/取消令牌墓碑
  };
}

let nativePetRuntime = createEmptyNativePetRuntime();
// 按 launchToken 独立存储回执记录：token -> { status: 'pending'|'acked'|'cancelled'|'closed', prechecked, precheckInstanceId, precheckPid, ack, createdAt }
let launchRequests = new Map();
let capabilityCache = null;
let capabilityProbePromise = null;

function pruneTombstoneMap(mapObj, now = Date.now()) {
  if (!mapObj || typeof mapObj !== 'object') return {};
  const entries = Object.entries(mapObj)
    .filter(([, ts]) => Number.isFinite(Number(ts)) && now - Number(ts) <= TOMBSTONE_TTL_MS)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, MAX_TOMBSTONES);
  return Object.fromEntries(entries);
}

function getRuntimePlatform() {
  return nativePetEnv.platformOverride || process.platform;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (typeof nativePetEnv.pidAliveFn === 'function') {
    return Boolean(nativePetEnv.pidAliveFn(n));
  }
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function getDesktopPetExePath() {
  if (nativePetEnv.exePathOverride !== undefined) {
    return nativePetEnv.exePathOverride;
  }
  const candidates = [
    path.join(APP_ROOT, '桌面史莱姆团子.exe'),
    path.join(APP_ROOT, 'desktop', '桌面史莱姆团子.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function resolveDesktopPetStateDir() {
  const envState = String(process.env.SRW_STATE_DIR || '').trim();
  if (envState) return path.resolve(envState);
  const envData = String(process.env.SRW_DATA_DIR || '').trim();
  if (envData) return path.resolve(envData);
  const exe = getDesktopPetExePath();
  const baseDir = exe ? path.dirname(exe) : APP_ROOT;
  if (
    fs.existsSync(path.join(baseDir, 'installed-mode.flag')) ||
    fs.existsSync(path.join(APP_ROOT, 'installed-mode.flag'))
  ) {
    const localAppData = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || os.homedir();
    return path.join(localAppData, 'ResearchWorkbench', 'data');
  }
  return path.join(baseDir, 'data');
}

function getDesktopPetStateFilePath() {
  if (nativePetEnv.stateFilePath) return nativePetEnv.stateFilePath;
  return path.join(resolveDesktopPetStateDir(), '.slime-pet-state.json');
}

function getNativePetReceiptFilePath() {
  if (nativePetEnv.receiptFilePath) return nativePetEnv.receiptFilePath;
  return path.join(resolveDesktopPetStateDir(), '.slime-pet-native-receipt.json');
}

function safeReadJsonFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function persistNativePetState() {
  try {
    const now = Date.now();
    nativePetRuntime.closedInstances = pruneTombstoneMap(nativePetRuntime.closedInstances, now);
    nativePetRuntime.closedPipWindows = pruneTombstoneMap(nativePetRuntime.closedPipWindows, now);
    nativePetRuntime.cancelledLaunchTokens = pruneTombstoneMap(nativePetRuntime.cancelledLaunchTokens, now);
    pruneWebTabsInMemory(now);
    const p = getDesktopPetStateFilePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const payload = {
      version: 3,
      ownerEpoch: nativePetRuntime.ownerEpoch,
      native: nativePetRuntime.native,
      pip: nativePetRuntime.pip,
      unreleasedActivePipWindows: nativePetRuntime.unreleasedActivePipWindows,
      closedInstances: nativePetRuntime.closedInstances,
      closedPipWindows: nativePetRuntime.closedPipWindows,
      cancelledLaunchTokens: nativePetRuntime.cancelledLaunchTokens,
      updatedAt: nowISO(),
    };
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, p);
  } catch {
    // non-fatal
  }
}

function isInteractiveDesktopClaim({ interactive, windowStation, desktop, sessionId }) {
  if (interactive !== true) return false;
  const ws = String(windowStation || '').trim();
  const desk = String(desktop || '').trim();
  const sid = Number(sessionId);
  if (ws.toLowerCase() !== 'winsta0') return false;
  if (desk.toLowerCase() !== 'default') return false;
  if (!Number.isInteger(sid) || sid <= 0) return false;
  return true;
}

function hydrateNativePetRuntimeFromDisk() {
  if (nativePetRuntime.loadedFromDisk) return;
  nativePetRuntime.loadedFromDisk = true;
  const disk = safeReadJsonFile(getDesktopPetStateFilePath());
  if (disk && (disk.version === 2 || disk.version === 3)) {
    nativePetRuntime.ownerEpoch = Number(disk.ownerEpoch) || 0;
    if (disk.native && typeof disk.native === 'object') {
      nativePetRuntime.native = {
        ...nativePetRuntime.native,
        ...disk.native,
        recallTarget:
          disk.native.recallTarget && typeof disk.native.recallTarget === 'object'
            ? {
                pid: Number(disk.native.recallTarget.pid) || null,
                instanceId: disk.native.recallTarget.instanceId ? String(disk.native.recallTarget.instanceId) : null,
                requestedAt: Number(disk.native.recallTarget.requestedAt) || Date.now(),
              }
            : null,
      };
    }
    if (disk.pip && typeof disk.pip === 'object') {
      nativePetRuntime.pip = {
        active: Boolean(disk.pip.active),
        stage: disk.pip.stage ? String(disk.pip.stage) : disk.pip.active ? 'active' : 'idle',
        tabId: disk.pip.tabId ? String(disk.pip.tabId) : null,
        windowId: disk.pip.windowId ? String(disk.pip.windowId) : null,
        epoch: Number(disk.pip.epoch) || 0,
        lastSeenAt: Number(disk.pip.lastSeenAt) || 0,
        handoffPendingPipWindowId: disk.pip.handoffPendingPipWindowId
          ? String(disk.pip.handoffPendingPipWindowId)
          : null,
      };
      if (disk.unreleasedActivePipWindows && typeof disk.unreleasedActivePipWindows === 'object') {
        for (const [wid, val] of Object.entries(disk.unreleasedActivePipWindows)) {
          if (val && typeof val === 'object') {
            nativePetRuntime.unreleasedActivePipWindows[wid] = {
              tabId: val.tabId ? String(val.tabId) : null,
              lastSeenAt: Number(val.lastSeenAt) || 0,
            };
          } else if (Number.isFinite(Number(val))) {
            nativePetRuntime.unreleasedActivePipWindows[wid] = {
              tabId: null,
              lastSeenAt: Number(val),
            };
          }
        }
      }
      if (nativePetRuntime.pip.active && nativePetRuntime.pip.stage === 'active' && nativePetRuntime.pip.windowId) {
        nativePetRuntime.unreleasedActivePipWindows[nativePetRuntime.pip.windowId] = {
          tabId: nativePetRuntime.pip.tabId || null,
          lastSeenAt: nativePetRuntime.pip.lastSeenAt || Date.now(),
        };
      }
    }
    const now = Date.now();
    nativePetRuntime.closedInstances = pruneTombstoneMap(disk.closedInstances, now);
    nativePetRuntime.closedPipWindows = pruneTombstoneMap(disk.closedPipWindows, now);
    nativePetRuntime.cancelledLaunchTokens = pruneTombstoneMap(disk.cancelledLaunchTokens, now);
  }
}

function isMatchingRecallTarget(target, pid, instanceId) {
  if (!target) return false;
  if (target.instanceId && instanceId && target.instanceId === instanceId) return true;
  if (target.pid && pid && Number(target.pid) === Number(pid)) return true;
  return false;
}

function isInstanceTombstoned(instanceId, now = Date.now()) {
  if (!instanceId) return false;
  const ts = nativePetRuntime.closedInstances?.[instanceId];
  return Number.isFinite(Number(ts)) && now - Number(ts) <= TOMBSTONE_TTL_MS;
}

function isPipWindowTombstoned(windowId, now = Date.now()) {
  if (!windowId) return false;
  const ts = nativePetRuntime.closedPipWindows?.[windowId];
  return Number.isFinite(Number(ts)) && now - Number(ts) <= TOMBSTONE_TTL_MS;
}

function isLaunchTokenCancelled(launchToken, now = Date.now()) {
  if (!launchToken) return false;
  const ts = nativePetRuntime.cancelledLaunchTokens?.[launchToken];
  return Number.isFinite(Number(ts)) && now - Number(ts) <= TOMBSTONE_TTL_MS;
}

function countVisibleWebTabs(now = Date.now(), excludeTabId = null) {
  const tabs = nativePetRuntime.webTabs || {};
  let count = 0;
  for (const [tid, entry] of Object.entries(tabs)) {
    if (excludeTabId && tid === excludeTabId) continue;
    if (entry && entry.visible && now - Number(entry.lastSeenAt || 0) <= WEB_TAB_TTL_MS) {
      count += 1;
    }
  }
  return count;
}

function getUnreleasedActivePipEntries(now = Date.now(), excludeWindowId = null) {
  const map = nativePetRuntime.unreleasedActivePipWindows || {};
  const list = [];
  for (const [wid, raw] of Object.entries(map)) {
    if (excludeWindowId && wid === excludeWindowId) continue;
    if (nativePetRuntime.releasedPipWindows?.[wid]) continue;
    const ts = raw && typeof raw === 'object' ? Number(raw.lastSeenAt) : Number(raw);
    const tabId = raw && typeof raw === 'object' && raw.tabId ? String(raw.tabId) : null;
    if (Number.isFinite(ts) && now - ts <= PIP_OWNER_TTL_MS) {
      list.push({ windowId: wid, tabId, lastSeenAt: ts });
    }
  }
  list.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  return list;
}

function countUnreleasedActivePipWindows(now = Date.now(), excludeWindowId = null) {
  return getUnreleasedActivePipEntries(now, excludeWindowId).length;
}

function pruneWebTabsInMemory(now = Date.now()) {
  const tabs = nativePetRuntime.webTabs || {};
  for (const [k, entry] of Object.entries(tabs)) {
    if (!entry || !entry.visible || now - Number(entry.lastSeenAt || 0) > WEB_TAB_TTL_MS) {
      delete tabs[k];
    }
  }
  const activePips = nativePetRuntime.unreleasedActivePipWindows || {};
  for (const [wid, raw] of Object.entries(activePips)) {
    const ts = raw && typeof raw === 'object' ? Number(raw.lastSeenAt) : Number(raw);
    if (!Number.isFinite(ts) || now - ts > PIP_OWNER_TTL_MS || nativePetRuntime.releasedPipWindows?.[wid]) {
      delete activePips[wid];
    }
  }
  nativePetRuntime.releasedPipWindows = pruneTombstoneMap(nativePetRuntime.releasedPipWindows, now);
}

function markLaunchRequestsClosedForInstance(pid, instanceId) {
  for (const [, req] of launchRequests.entries()) {
    if (!req) continue;
    const matchInst =
      instanceId && (req.precheckInstanceId === instanceId || req.ack?.instanceId === instanceId);
    const matchPid = pid && (req.precheckPid === pid || req.ack?.pid === pid);
    if (matchInst || matchPid) {
      req.status = 'closed';
      req.ack = null;
    }
  }
}

/**
 * 仅在受保护写路径（POST / launch / recall）调用：将原生磁盘回执合并进持久化状态。
 * GET 读路径严禁调用本函数，彻底杜绝 GET 触发写盘副作用！
 */
function mergeNativeReceiptIntoState() {
  const receipt = safeReadJsonFile(getNativePetReceiptFilePath());
  if (!receipt) return;
  const ts = receipt.updatedAt ? Date.parse(receipt.updatedAt) : 0;
  const pid = Number(receipt.pid) || null;
  const instanceId = receipt.instanceId ? String(receipt.instanceId).trim() : null;
  const launchToken = receipt.launchToken ? String(receipt.launchToken).trim() : null;
  const phase = String(receipt.phase || (receipt.active === false ? 'close' : receipt.wokenExisting ? 'wake' : 'shown')).toLowerCase();
  if (!Number.isFinite(ts) || ts <= 0) return;

  const now = Date.now();
  const cur = nativePetRuntime.native;
  const resolvedInstanceId = instanceId || (pid ? `pet-${pid}` : null);
  const recallTargetAlive = Boolean(cur.recallTarget && cur.recallTarget.pid && isPidAlive(cur.recallTarget.pid));

  if (receipt.active === false) {
    if (resolvedInstanceId) nativePetRuntime.closedInstances[resolvedInstanceId] = Math.max(now, ts);
    if (instanceId && instanceId !== resolvedInstanceId) nativePetRuntime.closedInstances[instanceId] = Math.max(now, ts);
    markLaunchRequestsClosedForInstance(pid, resolvedInstanceId);
    if (!cur.pid || (pid && cur.pid === pid) || (resolvedInstanceId && cur.instanceId === resolvedInstanceId)) {
      cur.active = false;
      cur.stage = 'idle';
      cur.pid = null;
      cur.instanceId = null;
      cur.handoffPendingPipWindowId = null;
      if (isMatchingRecallTarget(cur.recallTarget, pid, resolvedInstanceId)) {
        cur.recallTarget = null;
      }
      cur.lastSeenAt = Math.max(cur.lastSeenAt || 0, ts);
      nativePetRuntime.ownerEpoch += 1;
      persistNativePetState();
    }
    return;
  }

  // 若携带已取消令牌：区分“已正常运行的原生实例收到超时唤醒回执”与“超时新启动实例迟到”
  if (isLaunchTokenCancelled(launchToken, now)) {
    const isExistingOwnerWake = Boolean(
      (phase === 'wake' || receipt.wokenExisting === true) &&
      cur.active &&
      cur.stage === 'shown' &&
      cur.pid === pid &&
      cur.instanceId === resolvedInstanceId &&
      !recallTargetAlive
    );
    if (!isExistingOwnerWake && resolvedInstanceId && !isInstanceTombstoned(resolvedInstanceId, now)) {
      nativePetRuntime.closedInstances[resolvedInstanceId] = now;
      persistNativePetState();
    }
    return;
  }

  if (isInstanceTombstoned(resolvedInstanceId, now) || isInstanceTombstoned(instanceId, now)) {
    return;
  }

  // 若回执携带挂起中的 launchToken，与 HTTP 路径共用同一套严格让位门控（存在未隐藏网页或未释放已显示 PiP 时绝不标为 acked！）
  const isWakeOfExistingReceipt = Boolean(
    (phase === 'wake' || receipt.wokenExisting === true) &&
    cur.active &&
    cur.stage === 'shown' &&
    cur.pid === pid &&
    cur.instanceId === resolvedInstanceId &&
    !recallTargetAlive
  );
  const receiptPendingWebTabs = countVisibleWebTabs(now);
  const receiptPendingPipCount = countUnreleasedActivePipWindows(now);
  const receiptHandoffBlocked = !isWakeOfExistingReceipt && (receiptPendingWebTabs > 0 || receiptPendingPipCount > 0);

  if (launchToken && launchRequests.has(launchToken)) {
    const req = launchRequests.get(launchToken);
    if (req && req.status === 'pending') {
      if (recallTargetAlive) {
        req.status = 'cancelled';
        nativePetRuntime.cancelledLaunchTokens[launchToken] = now;
        persistNativePetState();
        return;
      }
      if (receipt.active === true && isInteractiveDesktopClaim(receipt) && pid && isPidAlive(pid)) {
        if (phase === 'precheck' || receiptHandoffBlocked) {
          req.prechecked = true;
          req.precheckInstanceId = resolvedInstanceId;
          req.precheckPid = pid;
        } else if (phase === 'shown' || phase === 'wake' || !receipt.phase) {
          req.status = 'acked';
          req.ack = {
            pid,
            instanceId: resolvedInstanceId,
            shown: true,
            wokenExisting: Boolean(receipt.wokenExisting || phase === 'wake'),
            windowStation: String(receipt.windowStation || 'WinSta0'),
            desktop: String(receipt.desktop || 'Default'),
            sessionId: Number(receipt.sessionId),
          };
        }
      }
    }
  }

  if (ts <= (cur.lastSeenAt || 0) && (!launchToken || !launchRequests.has(launchToken))) {
    return;
  }

  if (
    receipt.active === true &&
    isInteractiveDesktopClaim(receipt) &&
    pid &&
    isPidAlive(pid) &&
    now - ts <= NATIVE_PET_TTL_MS
  ) {
    // 收回未完成前绝不撤销 recallTarget，也绝不放行任何新实例覆盖
    if (recallTargetAlive) {
      return;
    }
    cur.active = true;
    cur.stage = phase === 'precheck' || receiptHandoffBlocked ? 'precheck' : 'shown';
    cur.pid = pid;
    cur.instanceId = resolvedInstanceId;
    cur.windowStation = String(receipt.windowStation || 'WinSta0');
    cur.desktop = String(receipt.desktop || 'Default');
    cur.sessionId = Number(receipt.sessionId);
    cur.interactive = true;
    cur.lastSeenAt = ts;
    cur.recallTarget = null;
    if (nativePetRuntime.pip.active && nativePetRuntime.pip.windowId) {
      nativePetRuntime.closedPipWindows[nativePetRuntime.pip.windowId] = now;
    }
    nativePetRuntime.pip = {
      active: false,
      stage: 'idle',
      tabId: null,
      windowId: null,
      epoch: 0,
      lastSeenAt: 0,
      handoffPendingPipWindowId: null,
    };
    nativePetRuntime.ownerEpoch += 1;
    persistNativePetState();
  }
}

function getDefaultCapabilitySnapshot() {
  if (capabilityCache) return { ...capabilityCache };
  const plat = getRuntimePlatform();
  if (plat !== 'win32') {
    capabilityCache = {
      probed: true,
      canLaunchNative: false,
      isolatedDesktop: false,
      hasDesktopPet: false,
      reason: 'non_windows',
    };
    return { ...capabilityCache };
  }
  const exe = getDesktopPetExePath();
  if (!exe) {
    capabilityCache = {
      probed: true,
      canLaunchNative: false,
      isolatedDesktop: false,
      hasDesktopPet: false,
      reason: 'missing_exe',
    };
    return { ...capabilityCache };
  }
  return {
    probed: false,
    canLaunchNative: false,
    isolatedDesktop: false,
    hasDesktopPet: true,
    reason: 'probing',
  };
}

function probeNativePetCapability(force = false) {
  if (!force && capabilityCache && capabilityCache.probed) {
    return Promise.resolve({ ...capabilityCache });
  }
  if (!force && capabilityProbePromise) {
    return capabilityProbePromise;
  }
  const plat = getRuntimePlatform();
  if (plat !== 'win32') {
    capabilityCache = {
      probed: true,
      canLaunchNative: false,
      isolatedDesktop: false,
      hasDesktopPet: false,
      reason: 'non_windows',
    };
    return Promise.resolve({ ...capabilityCache });
  }
  const exe = getDesktopPetExePath();
  if (!exe) {
    capabilityCache = {
      probed: true,
      canLaunchNative: false,
      isolatedDesktop: false,
      hasDesktopPet: false,
      reason: 'missing_exe',
    };
    return Promise.resolve({ ...capabilityCache });
  }

  capabilityProbePromise = new Promise((resolve) => {
    try {
      nativePetEnv.execFileFn(
        exe,
        ['--probe-env'],
        { cwd: path.dirname(exe), timeout: 2200, windowsHide: true },
        (err, stdout) => {
          capabilityProbePromise = null;
          let parsed = null;
          try {
            const txt = String(stdout || '').trim();
            if (txt.startsWith('{')) parsed = JSON.parse(txt);
          } catch {
            // ignore non-JSON stdout
          }
          const exitCode = err && typeof err.code === 'number' ? err.code : err ? -1 : 0;
          if (exitCode === 0 && parsed && isInteractiveDesktopClaim(parsed)) {
            capabilityCache = {
              probed: true,
              canLaunchNative: true,
              isolatedDesktop: false,
              hasDesktopPet: true,
              windowStation: parsed.windowStation,
              desktop: parsed.desktop,
              sessionId: parsed.sessionId,
              reason: 'interactive_desktop',
            };
          } else if (exitCode === 2 || (parsed && parsed.interactive === false)) {
            capabilityCache = {
              probed: true,
              canLaunchNative: false,
              isolatedDesktop: true,
              hasDesktopPet: true,
              windowStation: parsed?.windowStation || '',
              desktop: parsed?.desktop || 'non-interactive',
              sessionId: parsed?.sessionId ?? null,
              reason: 'isolated_desktop',
            };
          } else {
            capabilityCache = {
              probed: true,
              canLaunchNative: false,
              isolatedDesktop: false,
              hasDesktopPet: true,
              reason: 'probe_failed',
            };
          }
          resolve({ ...capabilityCache });
        }
      );
    } catch {
      capabilityProbePromise = null;
      capabilityCache = {
        probed: true,
        canLaunchNative: false,
        isolatedDesktop: false,
        hasDesktopPet: true,
        reason: 'probe_failed',
      };
      resolve({ ...capabilityCache });
    }
  });
  return capabilityProbePromise;
}

/**
 * 严格纯只读状态快照（100% 零写盘、零修改持久化状态）。
 * 所有过期清理与状态持久化均只在受保护写路径（POST / launch / recall）完成。
 */
function getDesktopPetStatus() {
  hydrateNativePetRuntimeFromDisk();

  const now = Date.now();
  const hasDesktopPet = Boolean(getDesktopPetExePath());
  const cur = nativePetRuntime.native;

  // 在内存中基于当前状态与只读回执计算实时视图（绝不写盘），并计算同代次内可单调区分的 effectiveRevision
  let effActive = Boolean(cur.active);
  let effStage = cur.stage || (cur.active ? 'shown' : 'idle');
  let effPid = cur.pid;
  let effInstanceId = cur.instanceId;
  let effWindowStation = cur.windowStation;
  let effDesktop = cur.desktop;
  let effSessionId = cur.sessionId;
  let effInteractive = Boolean(cur.interactive);
  let effLastSeenAt = cur.lastSeenAt || 0;
  let effRecallTarget = cur.recallTarget;
  let effectiveRevision = 0;

  // 若待收回目标当前仍存活，严禁其他实例的磁盘回执覆盖 effPid 绕过收回态！
  const initialRecallAlive = Boolean(effRecallTarget && effRecallTarget.pid && isPidAlive(effRecallTarget.pid));

  // 仅做只读回执叠加（用于用户先双击 exe 再起后端的冷发现，不写盘、不改内存持久化对象）
  const receipt = safeReadJsonFile(getNativePetReceiptFilePath());
  if (receipt && receipt.updatedAt) {
    const rTs = Date.parse(receipt.updatedAt);
    const rPid = Number(receipt.pid) || null;
    const rInst = receipt.instanceId ? String(receipt.instanceId).trim() : null;
    const rTok = receipt.launchToken ? String(receipt.launchToken).trim() : null;
    const rPhase = String(receipt.phase || (receipt.active === false ? 'close' : 'shown')).toLowerCase();
    if (Number.isFinite(rTs) && rTs > effLastSeenAt) {
      if (receipt.active === false) {
        if (!effPid || (rPid && effPid === rPid) || (rInst && effInstanceId === rInst)) {
          effActive = false;
          effStage = 'idle';
          effPid = null;
          effInstanceId = null;
          if (isMatchingRecallTarget(effRecallTarget, rPid, rInst)) {
            effRecallTarget = null;
          }
          effectiveRevision = Math.max(effectiveRevision, Math.floor(rTs));
        }
      } else if (
        !initialRecallAlive &&
        receipt.active === true &&
        isInteractiveDesktopClaim(receipt) &&
        rPid &&
        isPidAlive(rPid) &&
        now - rTs <= NATIVE_PET_TTL_MS &&
        !isInstanceTombstoned(rInst, now) &&
        !isLaunchTokenCancelled(rTok, now) &&
        !isMatchingRecallTarget(effRecallTarget, rPid, rInst)
      ) {
        effActive = true;
        effStage = rPhase === 'precheck' ? 'precheck' : 'shown';
        effPid = rPid;
        effInstanceId = rInst || effInstanceId || `pet-${rPid}`;
        effWindowStation = String(receipt.windowStation || 'WinSta0');
        effDesktop = String(receipt.desktop || 'Default');
        effSessionId = Number(receipt.sessionId);
        effInteractive = true;
        effLastSeenAt = rTs;
        effectiveRevision = Math.max(effectiveRevision, Math.floor(rTs));
      } else if (receipt.active === true && rPid && (!isPidAlive(rPid) || now - rTs > NATIVE_PET_TTL_MS || isInstanceTombstoned(rInst, now))) {
        // 原先由该磁盘回执激活的实例现已死进程/过期/墓碑化：提升 effectiveRevision 至 rTs + 1，确保前端接受失活恢复而非误判为过期！
        effectiveRevision = Math.max(effectiveRevision, Math.floor(rTs) + 1);
      }
    }
  }

  const recallAlive = Boolean(effRecallTarget && effRecallTarget.pid && isPidAlive(effRecallTarget.pid));

  let nativeAlive = Boolean(
    effActive &&
      effPid &&
      !isInstanceTombstoned(effInstanceId, now) &&
      isInteractiveDesktopClaim({
        interactive: effInteractive,
        windowStation: effWindowStation,
        desktop: effDesktop,
        sessionId: effSessionId,
      }) &&
      now - effLastSeenAt <= NATIVE_PET_TTL_MS &&
      isPidAlive(effPid)
  );

  // 若持久化活跃态在只读查询时已因 PID 死亡或 TTL 过期失活，提升 effectiveRevision 确保不会落后于存活期快照
  if (effActive && !nativeAlive) {
    effectiveRevision = Math.max(effectiveRevision, Math.floor(effLastSeenAt || 0) + 1);
  }

  // 待收回目标仍活着时保持 nativeAlive=true + recalling=true，绝不让其他回执覆盖或网页提前恢复出双宠
  const recalling = Boolean(recallAlive);
  if (recalling) {
    nativeAlive = true;
    effPid = effRecallTarget.pid;
    effInstanceId = effRecallTarget.instanceId || effInstanceId;
  }

  const pip = nativePetRuntime.pip;
  const currentPipAlive = Boolean(
    !nativeAlive &&
      pip.active &&
      pip.windowId &&
      !isPipWindowTombstoned(pip.windowId, now) &&
      now - (pip.lastSeenAt || 0) <= PIP_OWNER_TTL_MS
  );
  // 若已显窗的旧 PiP 尚未收到自身 release 确认（例如收回过渡期，或竞争者 w2 取消后 w1 仍在屏幕上），保持 owner=pip 与 recalling=true！
  const unreleasedPips = !nativeAlive ? getUnreleasedActivePipEntries(now) : [];
  const recallingUnreleasedPip = !nativeAlive && !currentPipAlive && unreleasedPips.length > 0;
  const pipAlive = currentPipAlive || recallingUnreleasedPip;
  const effectivePipTabId = currentPipAlive ? pip.tabId : recallingUnreleasedPip ? unreleasedPips[0].tabId : null;
  const effectivePipWindowId = currentPipAlive ? pip.windowId : recallingUnreleasedPip ? unreleasedPips[0].windowId : null;
  const effectivePipStage = currentPipAlive ? pip.stage || 'active' : recallingUnreleasedPip ? 'recalling' : 'idle';

  if (pip.active && !pipAlive) {
    effectiveRevision = Math.max(effectiveRevision, Math.floor(pip.lastSeenAt || 0) + 1);
  }
  if (!pipAlive) {
    const map = nativePetRuntime.unreleasedActivePipWindows || {};
    for (const [wid, raw] of Object.entries(map)) {
      if (nativePetRuntime.releasedPipWindows?.[wid]) continue;
      const ts = raw && typeof raw === 'object' ? Number(raw.lastSeenAt) : Number(raw);
      if (Number.isFinite(ts) && now - ts > PIP_OWNER_TTL_MS) {
        effectiveRevision = Math.max(effectiveRevision, Math.floor(ts) + 1);
      }
    }
  }

  const capability = getDefaultCapabilitySnapshot();
  if (!capability.probed && getRuntimePlatform() === 'win32' && hasDesktopPet) {
    probeNativePetCapability(false).catch(() => {});
  }

  const owner = nativeAlive ? 'native' : pipAlive ? 'pip' : 'web';
  const effectiveRecalling = Boolean(recalling || recallingUnreleasedPip);
  return {
    ok: true,
    owner,
    ownerEpoch: nativePetRuntime.ownerEpoch,
    effectiveRevision,
    active: nativeAlive,
    nativeStage: nativeAlive ? effStage : 'idle',
    recalling: effectiveRecalling,
    pid: nativeAlive ? effPid : null,
    instanceId: nativeAlive ? effInstanceId : null,
    desktop: nativeAlive ? effDesktop : capability.desktop || 'Default',
    windowStation: nativeAlive ? effWindowStation : capability.windowStation || 'WinSta0',
    isolatedDesktop: Boolean(capability.isolatedDesktop),
    hasDesktopPet,
    pipActive: pipAlive,
    pipStage: effectivePipStage,
    pipTabId: effectivePipTabId,
    pipWindowId: effectivePipWindowId,
    recallPid: recalling && effRecallTarget ? effRecallTarget.pid : 0,
    recallInstanceId: recalling && effRecallTarget ? effRecallTarget.instanceId || '' : '',
    nativePetCapability: capability,
  };
}

function recordDesktopPetStatus(payload = {}) {
  hydrateNativePetRuntimeFromDisk();
  mergeNativeReceiptIntoState();
  const now = Date.now();
  pruneWebTabsInMemory(now);
  const kind = String(payload.kind || 'native').toLowerCase();

  // 分支 0：网页挂件显隐登记/让位确认（action=visible 必须保留可见登记直至收到明确的 action=hidden，绝不因原生/PiP 已预检而擅自删除！）
  if (kind === 'web') {
    const tabId = String(payload.tabId || '').trim().slice(0, 80) || null;
    const action = String(payload.action || (payload.visible === true ? 'visible' : 'hidden')).toLowerCase();
    const st = getDesktopPetStatus();
    if (tabId) {
      if (action === 'visible') {
        nativePetRuntime.webTabs[tabId] = { visible: true, lastSeenAt: now };
      } else {
        delete nativePetRuntime.webTabs[tabId];
      }
    }
    return {
      ok: true,
      owner: st.owner,
      ownerEpoch: st.ownerEpoch,
      effectiveRevision: st.effectiveRevision,
      active: st.active,
      pipActive: st.pipActive,
      shouldHide: Boolean(st.active || st.pipActive),
      pendingWebTabs: countVisibleWebTabs(now),
    };
  }

  // 分支 A：浏览器画中画独占所有权（严格绑定 windowId 与 ownerEpoch，支持 acquire / renew / release）
  if (kind === 'pip') {
    const tabId = String(payload.tabId || '').trim().slice(0, 80) || null;
    const windowId = String(payload.windowId || (tabId ? `${tabId}-default` : '')).trim().slice(0, 120) || null;
    const action = String(payload.action || (payload.active === true ? 'acquire' : 'release')).toLowerCase();
    const forceTakeover = payload.forceTakeover === true;
    const st = getDesktopPetStatus();

    // 清理过期或已退出的原生状态
    if (!st.active && nativePetRuntime.native.active) {
      nativePetRuntime.native.active = false;
      nativePetRuntime.native.stage = 'idle';
      nativePetRuntime.native.pid = null;
      nativePetRuntime.native.instanceId = null;
      nativePetRuntime.native.recallTarget = null;
      nativePetRuntime.native.handoffPendingPipWindowId = null;
    }

    if (action === 'release' || payload.active === false) {
      let releasedTrackedPip = false;
      if (windowId) {
        if (nativePetRuntime.unreleasedActivePipWindows[windowId]) {
          releasedTrackedPip = true;
          delete nativePetRuntime.unreleasedActivePipWindows[windowId];
        }
        nativePetRuntime.closedPipWindows[windowId] = now;
        nativePetRuntime.releasedPipWindows[windowId] = now;
        if (nativePetRuntime.native.handoffPendingPipWindowId === windowId) {
          nativePetRuntime.native.handoffPendingPipWindowId = null;
        }
        if (nativePetRuntime.pip.handoffPendingPipWindowId === windowId) {
          nativePetRuntime.pip.handoffPendingPipWindowId = null;
        }
      }
      // 仅当关闭请求匹配当前持有的 windowId 时才清空 pip 槽；若释放了待收回的已显窗旧 PiP，也必须推进 ownerEpoch 以便网页恢复！
      if (
        nativePetRuntime.pip.active &&
        (!windowId || nativePetRuntime.pip.windowId === windowId)
      ) {
        nativePetRuntime.pip = {
          active: false,
          stage: 'idle',
          tabId: null,
          windowId: null,
          epoch: 0,
          lastSeenAt: 0,
          handoffPendingPipWindowId: null,
        };
        nativePetRuntime.ownerEpoch += 1;
      } else if (releasedTrackedPip) {
        nativePetRuntime.ownerEpoch += 1;
      }
      persistNativePetState();
      const next = getDesktopPetStatus();
      return {
        ok: true,
        owner: next.owner,
        ownerEpoch: next.ownerEpoch,
        effectiveRevision: next.effectiveRevision,
        recalling: next.recalling,
        pipActive: next.pipActive,
        pipTabId: next.pipTabId,
        pipWindowId: next.pipWindowId,
      };
    }

    // acquire / renew (active === true)
    if (st.active) {
      if (windowId) nativePetRuntime.closedPipWindows[windowId] = now;
      return {
        ok: true,
        owner: 'native',
        ownerEpoch: st.ownerEpoch,
        effectiveRevision: st.effectiveRevision,
        pipActive: false,
        supersededByNative: true,
        revoked: true,
        desktopPetActive: true,
      };
    }

    if (!windowId || isPipWindowTombstoned(windowId, now)) {
      return {
        ok: true,
        owner: st.owner,
        ownerEpoch: st.ownerEpoch,
        effectiveRevision: st.effectiveRevision,
        pipActive: false,
        revoked: true,
        supersededByNative: false,
      };
    }

    if (action === 'renew') {
      // renew 只能续期当前已授予的同一已激活 windowId；一旦被收回或被新窗口顶替，立即返回 revoked=true，绝不得重新登记！
      if (!st.pipActive || nativePetRuntime.pip.windowId !== windowId || nativePetRuntime.pip.stage !== 'active') {
        return {
          ok: true,
          owner: st.owner,
          ownerEpoch: st.ownerEpoch,
          effectiveRevision: st.effectiveRevision,
          pipActive: false,
          revoked: true,
          supersededByNative: false,
        };
      }
      nativePetRuntime.pip.lastSeenAt = now;
      nativePetRuntime.unreleasedActivePipWindows[windowId] = {
        tabId: nativePetRuntime.pip.tabId || tabId || null,
        lastSeenAt: now,
      };
      persistNativePetState();
      return {
        ok: true,
        owner: 'pip',
        ownerEpoch: nativePetRuntime.ownerEpoch,
        effectiveRevision: 0,
        pipActive: true,
        pipTabId: nativePetRuntime.pip.tabId,
        pipWindowId: windowId,
        leaseTtlMs: PIP_OWNER_TTL_MS,
        leaseExpiresAtMs: now + PIP_OWNER_TTL_MS,
        revoked: false,
        supersededByNative: false,
      };
    }

    // acquire：若已有其他存活 PiP 窗口持有所有权（支持任意多层接管 w1 -> w2 -> w3，所有已显窗旧持有者均保留在 unreleasedActivePipWindows 直至各自 release！）
    if (st.pipActive && nativePetRuntime.pip.windowId && nativePetRuntime.pip.windowId !== windowId) {
      if (!forceTakeover) {
        return {
          ok: true,
          owner: 'pip',
          ownerEpoch: st.ownerEpoch,
          effectiveRevision: st.effectiveRevision,
          pipActive: false,
          pipTabId: nativePetRuntime.pip.tabId,
          pipWindowId: nativePetRuntime.pip.windowId,
          supersededByPip: true,
          revoked: true,
        };
      }
      const prevWinId = nativePetRuntime.pip.windowId;
      nativePetRuntime.closedPipWindows[prevWinId] = now;
      if (nativePetRuntime.pip.stage === 'active' && !nativePetRuntime.releasedPipWindows[prevWinId]) {
        nativePetRuntime.unreleasedActivePipWindows[prevWinId] = {
          tabId: nativePetRuntime.pip.tabId || null,
          lastSeenAt: nativePetRuntime.pip.lastSeenAt || now,
        };
      }
    }

    if (tabId) {
      delete nativePetRuntime.webTabs[tabId];
    }

    const pendingWebTabs = countVisibleWebTabs(now, tabId);
    const pendingPrevPipCount = countUnreleasedActivePipWindows(now, windowId);
    const pendingPrevPip = pendingPrevPipCount > 0;
    const samePendingWin =
      nativePetRuntime.pip.active &&
      nativePetRuntime.pip.windowId === windowId &&
      nativePetRuntime.pip.stage === 'pending_handoff';

    // P1-4 严格让位门控：若有其他网页标签页挂件仍可见或仍有已显窗旧 PiP 未确认释放，先占坑迫使其隐藏，绝不提前授予 pipActive=true！
    if (pendingWebTabs > 0 || pendingPrevPip) {
      if (!samePendingWin) {
        nativePetRuntime.ownerEpoch += 1;
      }
      nativePetRuntime.pip = {
        active: true,
        stage: 'pending_handoff',
        tabId,
        windowId,
        epoch: nativePetRuntime.ownerEpoch,
        lastSeenAt: now,
        handoffPendingPipWindowId: null,
      };
      persistNativePetState();
      return {
        ok: true,
        owner: 'pip',
        ownerEpoch: nativePetRuntime.ownerEpoch,
        effectiveRevision: 0,
        pipActive: false,
        pendingHandoff: true,
        handoffReady: false,
        pendingWebTabs,
        pendingPip: pendingPrevPip,
        pipTabId: tabId,
        pipWindowId: windowId,
        revoked: false,
        supersededByNative: false,
      };
    }

    nativePetRuntime.ownerEpoch += 1;
    nativePetRuntime.pip = {
      active: true,
      stage: 'active',
      tabId,
      windowId,
      epoch: nativePetRuntime.ownerEpoch,
      lastSeenAt: now,
      handoffPendingPipWindowId: null,
    };
    nativePetRuntime.unreleasedActivePipWindows[windowId] = {
      tabId,
      lastSeenAt: now,
    };
    persistNativePetState();
    return {
      ok: true,
      owner: 'pip',
      ownerEpoch: nativePetRuntime.ownerEpoch,
      effectiveRevision: 0,
      pipActive: true,
      pendingHandoff: false,
      handoffReady: true,
      pipTabId: tabId,
      pipWindowId: windowId,
      leaseTtlMs: PIP_OWNER_TTL_MS,
      leaseExpiresAtMs: now + PIP_OWNER_TTL_MS,
      revoked: false,
      supersededByNative: false,
    };
  }

  // 分支 B：Windows 原生桌宠状态/预注册/显窗确认/心跳/退出上报（绝不污染后端自身能力缓存 capabilityCache！）
  const numPid = Number(payload.pid);
  const validPid = Number.isInteger(numPid) && numPid > 0 ? numPid : null;
  const instanceId = payload.instanceId ? String(payload.instanceId).trim().slice(0, 80) : null;
  const launchToken = payload.launchToken ? String(payload.launchToken).trim().slice(0, 80) : null;
  const windowStation = String(payload.windowStation || 'WinSta0').trim();
  const desktop = String(payload.desktop || 'Default').trim();
  const sessionId = Number(payload.sessionId);
  const interactive = payload.interactive === true;
  const rawPhase = payload.phase ? String(payload.phase).trim().toLowerCase() : '';
  const phase = rawPhase || (payload.active === false ? 'close' : payload.wokenExisting ? 'wake' : 'heartbeat');
  const cur = nativePetRuntime.native;

  if (payload.active === true) {
    const interactiveOk = isInteractiveDesktopClaim({ interactive, windowStation, desktop, sessionId });
    if (!interactiveOk) {
      return { ok: true, active: false, recalling: false, recall: false, recallPid: 0, ownerEpoch: nativePetRuntime.ownerEpoch };
    }
    if (!validPid || !isPidAlive(validPid)) {
      return { ok: false, active: false, error: '无效或已退出的桌宠 PID', ownerEpoch: nativePetRuntime.ownerEpoch };
    }

    const resolvedInstanceId = instanceId || (cur.pid === validPid && cur.instanceId ? cur.instanceId : `pet-${validPid}`);

    // 1. 终止墓碑拦截：已关闭确认或已取消的同一实例，任何迟到/无令牌 active=true 心跳必须被拒绝并回送 recall=true，绝不复活！
    if (isInstanceTombstoned(resolvedInstanceId, now) || (instanceId && isInstanceTombstoned(instanceId, now))) {
      return {
        ok: true,
        active: false,
        closed: true,
        recalling: false,
        recall: true,
        recallPid: validPid,
        recallInstanceId: resolvedInstanceId,
        ownerEpoch: nativePetRuntime.ownerEpoch,
      };
    }

    // 2. 已超时/取消的启动令牌拦截：
    //    - 若是已正常运行的现有原生主实例（stage=shown）收到超时唤醒回执，仅忽略该过期唤醒令牌，绝不注销/收回这只健康运行的实例！
    //    - 若是本次超时启动创建的新实例迟到，将取消严格绑定到整个实例生命周期（写入 closedInstances 墓碑）并要求其退出。
    if (isLaunchTokenCancelled(launchToken, now)) {
      const recallAliveNow = Boolean(cur.recallTarget && cur.recallTarget.pid && isPidAlive(cur.recallTarget.pid));
      const isExistingActiveOwnerWake = Boolean(
        (phase === 'wake' || payload.wokenExisting === true) &&
        cur.active &&
        cur.stage === 'shown' &&
        cur.pid === validPid &&
        cur.instanceId === resolvedInstanceId &&
        !recallAliveNow
      );
      if (isExistingActiveOwnerWake) {
        cur.lastSeenAt = now;
        persistNativePetState();
        return {
          ok: true,
          owner: 'native',
          ownerEpoch: nativePetRuntime.ownerEpoch,
          effectiveRevision: 0,
          active: true,
          stage: 'shown',
          wakeTokenExpired: true,
          cancelled: false,
          closed: false,
          recalling: false,
          pid: cur.pid,
          instanceId: cur.instanceId,
          recall: false,
          recallPid: 0,
        };
      }
      nativePetRuntime.closedInstances[resolvedInstanceId] = now;
      if (instanceId && instanceId !== resolvedInstanceId) {
        nativePetRuntime.closedInstances[instanceId] = now;
      }
      persistNativePetState();
      return {
        ok: true,
        active: false,
        cancelled: true,
        closed: true,
        recalling: false,
        recall: true,
        recallPid: validPid,
        recallInstanceId: resolvedInstanceId,
        ownerEpoch: nativePetRuntime.ownerEpoch,
        effectiveRevision: 0,
      };
    }

    const reqEntry = launchToken ? launchRequests.get(launchToken) : null;
    const tokenAuthorized = Boolean(reqEntry && reqEntry.status === 'pending');

    // 3. 活跃收回态强保护：在原目标真正退出确认前，严禁任何心跳或新 launchToken 撤销 recallTarget！
    const recallTargetAlive = Boolean(cur.recallTarget && cur.recallTarget.pid && isPidAlive(cur.recallTarget.pid));
    if (recallTargetAlive) {
      if (launchToken) {
        if (reqEntry && reqEntry.status === 'pending') reqEntry.status = 'cancelled';
        nativePetRuntime.cancelledLaunchTokens[launchToken] = now;
      }
      if (isMatchingRecallTarget(cur.recallTarget, validPid, resolvedInstanceId)) {
        cur.lastSeenAt = now;
        persistNativePetState();
        return {
          ok: true,
          active: true,
          recalling: true,
          recall: true,
          recallPid: cur.recallTarget.pid || validPid,
          recallInstanceId: cur.recallTarget.instanceId || resolvedInstanceId,
          ownerEpoch: nativePetRuntime.ownerEpoch,
        };
      }
      // 收回未结束时若有新实例试图抢入，直接墓碑化并要求其退出，绝不撤销旧收回态或产生双原生窗
      nativePetRuntime.closedInstances[resolvedInstanceId] = now;
      persistNativePetState();
      return {
        ok: true,
        active: false,
        cancelled: true,
        closed: true,
        recalling: true,
        recall: true,
        recallPid: validPid,
        recallInstanceId: resolvedInstanceId,
        ownerEpoch: nativePetRuntime.ownerEpoch,
      };
    }
    if (cur.recallTarget && !recallTargetAlive) {
      cur.recallTarget = null;
    }

    // 在更新 cur.lastSeenAt 之前记录是否曾发生 TTL 过期，确保过期后恢复心跳必然推进 ownerEpoch！
    const wasNativeExpired = Boolean(cur.active && now - (cur.lastSeenAt || 0) > NATIVE_PET_TTL_MS);

    // 4. 分支 B-1：OnLoad 预注册（phase === 'precheck'）：
    //    先声明原生所有权迫使网页/PiP 隐藏，但绝不标记 launchToken=acked，并回报旧网页/已显窗 PiP 是否全部完成让位！
    if (phase === 'precheck') {
      const samePrecheckInstance = cur.active && !wasNativeExpired && cur.pid === validPid && cur.instanceId === resolvedInstanceId;
      if (tokenAuthorized && reqEntry) {
        reqEntry.prechecked = true;
        reqEntry.precheckInstanceId = resolvedInstanceId;
        reqEntry.precheckPid = validPid;
      }
      let hadLivePip = false;
      if (
        nativePetRuntime.pip.active &&
        nativePetRuntime.pip.windowId &&
        !isPipWindowTombstoned(nativePetRuntime.pip.windowId, now) &&
        now - (nativePetRuntime.pip.lastSeenAt || 0) <= PIP_OWNER_TTL_MS
      ) {
        hadLivePip = true;
        if (nativePetRuntime.pip.stage === 'active' && !nativePetRuntime.releasedPipWindows[nativePetRuntime.pip.windowId]) {
          nativePetRuntime.unreleasedActivePipWindows[nativePetRuntime.pip.windowId] = {
            tabId: nativePetRuntime.pip.tabId || null,
            lastSeenAt: nativePetRuntime.pip.lastSeenAt || now,
          };
        }
        nativePetRuntime.closedPipWindows[nativePetRuntime.pip.windowId] = now;
        nativePetRuntime.pip = {
          active: false,
          stage: 'idle',
          tabId: null,
          windowId: null,
          epoch: 0,
          lastSeenAt: 0,
          handoffPendingPipWindowId: null,
        };
      }

      cur.active = true;
      if (!samePrecheckInstance || cur.stage !== 'shown') {
        cur.stage = 'precheck';
      }
      cur.pid = validPid;
      cur.instanceId = resolvedInstanceId;
      cur.windowStation = windowStation;
      cur.desktop = desktop;
      cur.sessionId = sessionId;
      cur.interactive = true;
      cur.lastSeenAt = now;
      if (!samePrecheckInstance || hadLivePip || wasNativeExpired) {
        nativePetRuntime.ownerEpoch += 1;
      }
      persistNativePetState();

      const pendingWebTabs = countVisibleWebTabs(now);
      const pendingPip = countUnreleasedActivePipWindows(now) > 0;
      return {
        ok: true,
        owner: 'native',
        ownerEpoch: nativePetRuntime.ownerEpoch,
        effectiveRevision: 0,
        active: true,
        stage: cur.stage,
        prechecked: true,
        handoffReady: pendingWebTabs === 0 && !pendingPip,
        pendingWebTabs,
        pendingPip,
        recalling: false,
        pid: cur.pid,
        instanceId: cur.instanceId,
        recall: false,
        recallPid: 0,
      };
    }

    // 5. 分支 B-2：窗口实际显示确认（shown）/ 已运行实例唤醒确认（wake）/ 常规心跳（heartbeat）
    const isWakeOfExisting = Boolean(
      (phase === 'wake' || payload.wokenExisting === true) &&
      cur.active &&
      cur.stage === 'shown' &&
      cur.pid === validPid &&
      cur.instanceId === resolvedInstanceId
    );
    const isAlreadyShownSameInstance = Boolean(
      cur.active &&
      cur.stage === 'shown' &&
      cur.pid === validPid &&
      cur.instanceId === resolvedInstanceId
    );
    const isPrecheckSameInstance = Boolean(
      cur.active &&
      cur.stage === 'precheck' &&
      cur.pid === validPid &&
      cur.instanceId === resolvedInstanceId
    );
    const isShownAck =
      phase === 'shown' ||
      phase === 'wake' ||
      (!rawPhase && Boolean(launchToken));

    // P1-3 严格阶段边界：常规 heartbeat 只能续期已有阶段，绝不得把处于 precheck 的实例私自提升为 shown！
    if (phase === 'heartbeat' && isPrecheckSameInstance) {
      cur.lastSeenAt = now;
      if (wasNativeExpired) {
        nativePetRuntime.ownerEpoch += 1;
      }
      persistNativePetState();
      const hbPendingWeb = countVisibleWebTabs(now);
      const hbPendingPip = countUnreleasedActivePipWindows(now) > 0;
      return {
        ok: true,
        owner: 'native',
        ownerEpoch: nativePetRuntime.ownerEpoch,
        effectiveRevision: 0,
        active: true,
        stage: 'precheck',
        shownAccepted: false,
        handoffReady: hbPendingWeb === 0 && !hbPendingPip,
        pendingWebTabs: hbPendingWeb,
        pendingPip: hbPendingPip,
        recalling: false,
        pid: cur.pid,
        instanceId: cur.instanceId,
        recall: false,
        recallPid: 0,
      };
    }

    // P1-4 严格服务端让位门控：只要仍有未确认隐藏的网页挂件或未确认释放的已显窗 PiP，任何非已显窗续期/唤醒请求均不得晋升为 shown！
    if (!isWakeOfExisting && !isAlreadyShownSameInstance) {
      if (
        nativePetRuntime.pip.active &&
        nativePetRuntime.pip.windowId &&
        !isPipWindowTombstoned(nativePetRuntime.pip.windowId, now) &&
        now - (nativePetRuntime.pip.lastSeenAt || 0) <= PIP_OWNER_TTL_MS
      ) {
        if (nativePetRuntime.pip.stage === 'active' && !nativePetRuntime.releasedPipWindows[nativePetRuntime.pip.windowId]) {
          nativePetRuntime.unreleasedActivePipWindows[nativePetRuntime.pip.windowId] = {
            tabId: nativePetRuntime.pip.tabId || null,
            lastSeenAt: nativePetRuntime.pip.lastSeenAt || now,
          };
        }
        nativePetRuntime.closedPipWindows[nativePetRuntime.pip.windowId] = now;
        nativePetRuntime.pip = {
          active: false,
          stage: 'idle',
          tabId: null,
          windowId: null,
          epoch: 0,
          lastSeenAt: 0,
          handoffPendingPipWindowId: null,
        };
        nativePetRuntime.ownerEpoch += 1;
      }
      const pendingWebTabs = countVisibleWebTabs(now);
      const pendingPip = countUnreleasedActivePipWindows(now) > 0;
      if (pendingWebTabs > 0 || pendingPip) {
        if (tokenAuthorized && reqEntry) {
          reqEntry.prechecked = true;
          reqEntry.precheckInstanceId = resolvedInstanceId;
          reqEntry.precheckPid = validPid;
        }
        cur.active = true;
        cur.stage = 'precheck';
        cur.pid = validPid;
        cur.instanceId = resolvedInstanceId;
        cur.windowStation = windowStation;
        cur.desktop = desktop;
        cur.sessionId = sessionId;
        cur.interactive = true;
        cur.lastSeenAt = now;
        if (wasNativeExpired) {
          nativePetRuntime.ownerEpoch += 1;
        }
        persistNativePetState();
        return {
          ok: true,
          owner: 'native',
          ownerEpoch: nativePetRuntime.ownerEpoch,
          effectiveRevision: 0,
          active: true,
          stage: 'precheck',
          shownAccepted: false,
          handoffReady: false,
          pendingWebTabs,
          pendingPip,
          recalling: false,
          pid: cur.pid,
          instanceId: cur.instanceId,
          recall: false,
          recallPid: 0,
        };
      }
    }

    if (tokenAuthorized && reqEntry && isShownAck) {
      reqEntry.status = 'acked';
      reqEntry.ack = {
        pid: validPid,
        instanceId: resolvedInstanceId,
        shown: true,
        wokenExisting: Boolean(payload.wokenExisting || phase === 'wake'),
        windowStation,
        desktop,
        sessionId,
      };
    }

    const ownershipChanged =
      !cur.active ||
      wasNativeExpired ||
      cur.stage !== 'shown' ||
      cur.pid !== validPid ||
      cur.instanceId !== resolvedInstanceId;
    cur.active = true;
    cur.stage = 'shown';
    cur.pid = validPid;
    cur.instanceId = resolvedInstanceId;
    cur.windowStation = windowStation;
    cur.desktop = desktop;
    cur.sessionId = sessionId;
    cur.interactive = true;
    cur.lastSeenAt = now;
    cur.handoffPendingPipWindowId = null;

    // 原生接管时同步墓碑化当前 PiP 窗口并清退 PiP 所有权（保证后台 PiP 下次续期立即关闭）
    if (nativePetRuntime.pip.active && nativePetRuntime.pip.windowId) {
      nativePetRuntime.closedPipWindows[nativePetRuntime.pip.windowId] = now;
      nativePetRuntime.pip = {
        active: false,
        stage: 'idle',
        tabId: null,
        windowId: null,
        epoch: 0,
        lastSeenAt: 0,
        handoffPendingPipWindowId: null,
      };
      nativePetRuntime.ownerEpoch += 1;
    } else if (ownershipChanged) {
      nativePetRuntime.ownerEpoch += 1;
    }

    // 注意：此处刻意不修改 capabilityCache！外部手动启动的桌宠不能覆盖隔离后端自身的原生启动能力探测结果。
    persistNativePetState();
    return {
      ok: true,
      owner: 'native',
      ownerEpoch: nativePetRuntime.ownerEpoch,
      effectiveRevision: 0,
      active: true,
      stage: 'shown',
      shownAccepted: true,
      handoffReady: true,
      recalling: false,
      pid: cur.pid,
      instanceId: cur.instanceId,
      recall: false,
      recallPid: 0,
    };
  }

  // active === false（原生桌宠优雅关闭确认）：立刻写入实例终止墓碑并作废其所有挂起/已确认启动槽位，彻底屏蔽迟到心跳与假成功
  const closingInstanceId = instanceId || (validPid ? `pet-${validPid}` : null);
  if (closingInstanceId) {
    nativePetRuntime.closedInstances[closingInstanceId] = now;
  }
  if (instanceId && instanceId !== closingInstanceId) {
    nativePetRuntime.closedInstances[instanceId] = now;
  }
  markLaunchRequestsClosedForInstance(validPid, closingInstanceId);

  const matchesCur = !cur.pid || !validPid || cur.pid === validPid || (closingInstanceId && cur.instanceId === closingInstanceId);
  if (matchesCur) {
    cur.active = false;
    cur.stage = 'idle';
    cur.pid = null;
    cur.instanceId = null;
    cur.handoffPendingPipWindowId = null;
    nativePetRuntime.ownerEpoch += 1;
  }
  if (!cur.recallTarget || isMatchingRecallTarget(cur.recallTarget, validPid, closingInstanceId)) {
    cur.recallTarget = null;
  }
  cur.lastSeenAt = now;
  persistNativePetState();
  const next = getDesktopPetStatus();
  return {
    ok: true,
    owner: next.owner,
    ownerEpoch: next.ownerEpoch,
    active: next.active,
    recalling: next.recalling,
    recall: false,
    recallPid: 0,
  };
}

function recallDesktopSlimePet(opts = {}) {
  hydrateNativePetRuntimeFromDisk();
  mergeNativeReceiptIntoState();
  const now = Date.now();
  pruneWebTabsInMemory(now);
  const cur = nativePetRuntime.native;
  const st = getDesktopPetStatus();
  const targetWindowId = opts && opts.targetWindowId ? String(opts.targetWindowId).trim().slice(0, 120) : null;

  // P2-2（跨模式防误伤）：携带 targetWindowId 的定向收回必须最先核验当前真实所有者正是该 PiP 窗口！
  // 若已切换为原生桌宠、新 PiP 窗口 w2 或已回到 web，直接返回当前真实快照，绝不跨模式误伤原生桌宠或新窗口！
  if (targetWindowId) {
    const matchesCurrentPip = Boolean(
      !st.active &&
        st.pipActive &&
        (st.pipWindowId === targetWindowId ||
          nativePetRuntime.pip.windowId === targetWindowId ||
          Boolean(
            nativePetRuntime.unreleasedActivePipWindows?.[targetWindowId] &&
              !nativePetRuntime.releasedPipWindows?.[targetWindowId]
          ))
    );
    if (!matchesCurrentPip) {
      return {
        ok: true,
        recalled: false,
        staleTarget: true,
        recalling: st.recalling,
        targetPid: null,
        targetInstanceId: null,
        desktopPetActive: st.active,
        pipActive: st.pipActive,
        pipTabId: st.pipTabId,
        pipWindowId: st.pipWindowId,
        owner: st.owner,
        ownerEpoch: st.ownerEpoch,
        effectiveRevision: st.effectiveRevision,
        message: '目标悬浮窗已失效或已切换模式，已忽略过期收回请求。',
      };
    }
  }

  // 幂等保护：若已存在针对存活进程的待收回目标，重复点击返回完全同一收回指令，绝不覆盖为 null
  if (cur.recallTarget && cur.recallTarget.pid && isPidAlive(cur.recallTarget.pid)) {
    cur.recallTarget.requestedAt = now;
    persistNativePetState();
    return {
      ok: true,
      recalled: true,
      recalling: true,
      targetPid: cur.recallTarget.pid,
      targetInstanceId: cur.recallTarget.instanceId || null,
      desktopPetActive: true,
      owner: 'native',
      ownerEpoch: nativePetRuntime.ownerEpoch,
      effectiveRevision: 0,
      message: '已下发收回指令，正在等待桌面挂件退出后自动恢复网页内显示...',
    };
  }

  // 若当前处于 PiP 模式：墓碑化目标 PiP windowId 并递增代次；若该 PiP 曾实际显窗且尚未收到 release，保持 owner=pip + recalling=true 直到释放确认！
  if (!st.active && st.pipActive) {
    const pipWinToRecall = targetWindowId || st.pipWindowId || nativePetRuntime.pip.windowId;
    if (pipWinToRecall) {
      nativePetRuntime.closedPipWindows[pipWinToRecall] = now;
    }
    if (
      nativePetRuntime.pip.active &&
      (!pipWinToRecall || nativePetRuntime.pip.windowId === pipWinToRecall)
    ) {
      if (
        nativePetRuntime.pip.stage === 'active' &&
        nativePetRuntime.pip.windowId &&
        !nativePetRuntime.releasedPipWindows[nativePetRuntime.pip.windowId]
      ) {
        nativePetRuntime.unreleasedActivePipWindows[nativePetRuntime.pip.windowId] = {
          tabId: nativePetRuntime.pip.tabId || null,
          lastSeenAt: nativePetRuntime.pip.lastSeenAt || now,
        };
      }
      nativePetRuntime.pip = {
        active: false,
        stage: 'idle',
        tabId: null,
        windowId: null,
        epoch: 0,
        lastSeenAt: 0,
        handoffPendingPipWindowId: null,
      };
    }
    nativePetRuntime.ownerEpoch += 1;
    persistNativePetState();
    const next = getDesktopPetStatus();
    return {
      ok: true,
      recalled: true,
      recalling: next.recalling,
      targetPid: null,
      targetInstanceId: null,
      desktopPetActive: false,
      pipActive: next.pipActive,
      pipTabId: next.pipTabId,
      pipWindowId: next.pipWindowId,
      owner: next.owner,
      ownerEpoch: next.ownerEpoch,
      effectiveRevision: next.effectiveRevision,
      message: next.pipActive
        ? '正在收回置顶悬浮窗，关闭确认后将自动恢复网页内显示...'
        : '已收回置顶悬浮窗，伙伴已恢复网页内显示。',
    };
  }

  const targetPid = st.pid;
  const targetInstanceId = st.instanceId;
  if (!targetPid || !isPidAlive(targetPid)) {
    cur.active = false;
    cur.stage = 'idle';
    cur.pid = null;
    cur.instanceId = null;
    cur.recallTarget = null;
    cur.handoffPendingPipWindowId = null;
    nativePetRuntime.ownerEpoch += 1;
    persistNativePetState();
    return {
      ok: true,
      recalled: false,
      recalling: false,
      targetPid: null,
      targetInstanceId: null,
      desktopPetActive: false,
      owner: 'web',
      ownerEpoch: nativePetRuntime.ownerEpoch,
      message: '桌面挂件已退出，已恢复网页内悬浮伙伴显示。',
    };
  }

  // 持久化待收回目标并递增所有权代次；在收到关闭确认或进程退出前保持 desktopPetActive=true，彻底杜绝收回瞬间双桌宠！
  cur.recallTarget = {
    pid: targetPid,
    instanceId: targetInstanceId || null,
    requestedAt: now,
  };
  cur.active = true;
  cur.pid = targetPid;
  cur.instanceId = targetInstanceId || cur.instanceId;
  cur.lastSeenAt = now;
  nativePetRuntime.ownerEpoch += 1;
  persistNativePetState();

  return {
    ok: true,
    recalled: true,
    recalling: true,
    targetPid,
    targetInstanceId: targetInstanceId || null,
    desktopPetActive: true,
    owner: 'native',
    ownerEpoch: nativePetRuntime.ownerEpoch,
    message: '正在收回桌面悬浮伙伴，退出确认后将自动恢复网页内显示...',
  };
}

function clearBotRuntimeCaches() {
  tickerCache = { ts: 0, data: null };
}

async function getMiniTickerSnapshot(forceRefresh = false) {
  // 行情查询不修改桌宠所有权；Bot 存储只在首次发现旧预警时迁移。
  const attachRuntime = (base) => {
    const dp = getDesktopPetStatus();
    return {
      ...base,
      owner: dp.owner,
      ownerEpoch: dp.ownerEpoch,
      effectiveRevision: dp.effectiveRevision,
      desktopPetActive: dp.active,
      desktopPetRecalling: dp.recalling,
      desktopPetPid: dp.pid,
      desktopPetIsolated: dp.isolatedDesktop,
      pipActive: dp.pipActive,
      pipTabId: dp.pipTabId,
      pipWindowId: dp.pipWindowId,
      nativePetCapability: dp.nativePetCapability,
    };
  };
  if (!forceRefresh && tickerCache.data && Date.now() - tickerCache.ts < 12000) {
    return attachRuntime(tickerCache.data);
  }
  const board = await fetchWatchlistLiveBoard({ includeIntraday: false }).catch(() => null);
  const chain = loadSentimentChain();
  const latestNode = chain.history?.[chain.history.length - 1] || null;

  const benchmarks = (board?.benchmarks || []).slice(0, 6).map((b) => ({
    name: b.name,
    code: b.code,
    price: b.price,
    pct: b.pct,
    marketKind: b.marketKind,
  }));

  const stocks = (board?.items || []).slice(0, 10).map((it) => ({
    secid: it.secid,
    code: it.code,
    name: it.name,
    marketKind: it.marketKind,
    currency: it.currency,
    price: it.price,
    pct: it.pct,
    group: it.group,
  }));

  const upCount = board?.summary?.upCount || 0;
  const downCount = board?.summary?.downCount || 0;
  const nodeScore = latestNode ? (latestNode.sentimentScore ?? latestNode.score ?? null) : null;
  const mood =
    nodeScore !== null && nodeScore <= 35
      ? 'alert'
      : upCount > downCount
      ? 'happy'
      : downCount > upCount + 2
      ? 'puffy'
      : 'calm';

  const unreadSummary = getUnreadAlertSummary();
  const { config } = loadBotStore();
  const data = {
    ok: true,
    updatedAt: board?.fetchedAt || nowISO(),
    mood: unreadSummary.unreadCount > 0 ? 'alert' : mood,
    botName: config.botName || '波波',
    avatarId: config.avatarId,
    unreadAlerts: unreadSummary.unreadCount,
    latestAlert: unreadSummary.latestUnread,
    sentiment: latestNode
      ? {
          date: latestNode.date,
          node: latestNode.node,
          score: nodeScore,
          channel: latestNode.channel,
          channelLabel: latestNode.channelLabel,
          maxPositionPct: latestNode.maxPositionPct,
          colorTone: latestNode.colorTone,
          holdAction: latestNode.holdAction,
          holdLabel: latestNode.holdLabel,
          entryAction: latestNode.entryAction,
          entryLabel: latestNode.entryLabel,
          coolingTriggers: Array.isArray(latestNode.coolingTriggers) ? latestNode.coolingTriggers : [],
          coolingTriggered: Boolean(latestNode.coolingTriggered),
        }
      : null,
    summary: board?.summary || { total: stocks.length, upCount, downCount },
    benchmarks,
    stocks,
  };
  tickerCache = { ts: Date.now(), data };
  return attachRuntime(data);
}

// ============================================================================
// 共享工具实现层（严格执行 L0-L3 权限门控）
// ============================================================================

function runSearchKnowledgeTool(args, ws = loadWorkspace()) {
  const query = String(args?.query || '').trim();
  const scope = String(args?.scope || 'all');
  const limit = Math.max(1, Math.min(12, Math.trunc(Number(args?.limit) || 10)));
  const includeRevoked = Boolean(args?.includeRevoked || args?.replayActive || args?.replayCutoffDate);
  const replayCutoffDate = args?.replayCutoffDate
    ? normalizeValidCalendarDate(String(args.replayCutoffDate).trim().slice(0, 10))
    : null;
  const isV2 = ws?.kbMode ? ws.kbMode === 'v2' : PATHS.kbMode === 'v2';
  const replayVettedDailyDates = replayCutoffDate
    ? (ws.ledger.dailyReviews || [])
        .map((d) => checkReplayDateGate(replayCutoffDate, d))
        .filter((g) => g.allowed && g.latestDate)
        .map((g) => g.latestDate)
        .sort()
    : [];
  const out = {
    kbMode: isV2 ? 'v2' : 'v1',
    stats: {
      kbMode: isV2 ? 'v2' : 'v1',
      methodologyActive: replayCutoffDate
        ? (ws.methodology.cards || []).filter((c) => checkReplayDateGate(replayCutoffDate, c).allowed).length
        : ws.methodology.stats.activeCount,
      cognitionTotal: replayCutoffDate
        ? (ws.cognition.cards || []).filter((c) => checkReplayDateGate(replayCutoffDate, c).allowed).length
        : ws.cognition.stats.totalCount,
      judgments: replayCutoffDate
        ? (ws.ledger.judgments || []).filter((j) => checkReplayDateGate(replayCutoffDate, j).allowed).length
        : ws.ledger.stats.judgmentCount,
      dailyReviews: replayCutoffDate ? replayVettedDailyDates.length : ws.ledger.stats.dailyReviewCount,
      latestDailyDate: replayCutoffDate
        ? (replayVettedDailyDates.length ? replayVettedDailyDates[replayVettedDailyDates.length - 1] : null)
        : ws.ledger.stats.latestDailyDate,
      ...(ws.staleReport && !replayCutoffDate
        ? {
            staleExpiredCount: ws.staleReport.expiredCount ?? (ws.staleReport.expired || []).length,
            staleCheckDueCount: ws.staleReport.checkDueCount ?? (ws.staleReport.checkDue || []).length,
          }
        : {}),
    },
    methodology: [],
    cognition: [],
    judgments: [],
    dailyReviews: [],
  };

  if (!query) {
    const methSource = (includeRevoked ? ws.methodology.cards : ws.methodology.cards.filter((c) => !isRevokedReplaySource(c)))
      .filter((c) => !replayCutoffDate || checkReplayDateGate(replayCutoffDate, c).allowed);
    out.methodology = methSource
      .slice(-8)
      .map((c) => {
        const diskMeta = readFrontmatterDatesFromCardFile(c);
        const createdAt = c.createdAt || c.v2Meta?.createdAt || diskMeta?.createdAt || null;
        const rawUpdatedAt = c.updatedAt || c.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
        const updatedAt =
          replayCutoffDate && isRevokedReplaySource(c, diskMeta) && rawUpdatedAt && rawUpdatedAt >= replayCutoffDate
            ? createdAt
            : rawUpdatedAt;
        const isRevokedEntry = replayCutoffDate ? isRevokedReplaySource(c, diskMeta) : false;
        const sanitizedTitle = replayCutoffDate
          ? stripPostCutoffLinesFromMarkdown(
              findPreCutoffCardSnapshot([c], replayCutoffDate)?.title || c.title,
              replayCutoffDate,
              isRevokedEntry
            )
          : c.title;
        return {
          id: c.id,
          system: c.system,
          title: sanitizedTitle,
          credibility: c.credibilityScore,
          date: updatedAt || createdAt || c.date || null,
          createdAt,
          updatedAt,
        };
      });
    out.cognition = (includeRevoked ? ws.cognition.cards : ws.cognition.cards.filter((c) => !isRevokedReplaySource(c)))
      .filter((c) => !replayCutoffDate || checkReplayDateGate(replayCutoffDate, c).allowed)
      .slice(-8)
      .map((c) => {
        const diskMeta = readFrontmatterDatesFromCardFile(c);
        const ingestedDate = c.ingestedDate || diskMeta?.ingestedAt || null;
        const createdAt = c.createdAt || c.v2Meta?.createdAt || diskMeta?.createdAt || null;
        const rawUpdatedAt = c.updatedAt || c.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
        const updatedAt =
          replayCutoffDate && isRevokedReplaySource(c, diskMeta) && rawUpdatedAt && rawUpdatedAt >= replayCutoffDate
            ? createdAt || ingestedDate
            : rawUpdatedAt;
        const isRevokedEntry = replayCutoffDate ? isRevokedReplaySource(c, diskMeta) : false;
        const sanitizedTitle = replayCutoffDate
          ? stripPostCutoffLinesFromMarkdown(
              findPreCutoffCardSnapshot([c], replayCutoffDate)?.title || c.title,
              replayCutoffDate,
              isRevokedEntry
            )
          : c.title;
        return {
          id: c.id,
          date: ingestedDate || c.date || updatedAt || createdAt || '',
          ingestedDate,
          createdAt,
          updatedAt,
          grade: c.evidenceGrades.join('/'),
          title: sanitizedTitle,
        };
      });
    out.dailyReviews = ws.ledger.dailyReviews
      .filter((d) => !replayCutoffDate || checkReplayDateGate(replayCutoffDate, d).allowed)
      .slice(0, 4)
      .map((d) => ({
        id: d.id,
        date: d.date,
        createdAt: d.createdAt || d.created_at || null,
        updatedAt: d.updatedAt || d.updated_at || null,
        score: d.score,
        title: d.title,
        marketState: d.marketState,
      }));
    return out;
  }

  let handledByV2 = false;
  if (isV2 && scope !== 'ledger') {
    try {
      const kinds =
        scope === 'methodology'
          ? ['methodology']
          : scope === 'cognition'
          ? ['cognition']
          : ['methodology', 'cognition'];
      const v2Res =
        typeof getKbSearch === 'function'
          ? getKbSearch({
              query,
              kinds,
              limit: includeRevoked ? Math.max(limit, 50) : limit,
              ticker: args?.ticker,
              ...(includeRevoked ? { includeInactive: true } : {}),
              ...(replayCutoffDate ? { asOfDate: replayCutoffDate } : {}),
            })
          : null;
      if (v2Res && v2Res.ok !== false && Array.isArray(v2Res.results)) {
        handledByV2 = true;
        const warnings = [];
        const stripId = (raw) => {
          const digits = String(raw || '').replace(/[^\d]/g, '');
          return digits ? digits.padStart(3, '0') : String(raw || '');
        };

        for (const r of v2Res.results) {
          const numId = stripId(r.id);
          const itemWarnings = Array.isArray(r.warnings) ? r.warnings : [];
          for (const w of itemWarnings) {
            warnings.push(`[${r.id}] ${r.title}: ${w}`);
          }
          if (r.kind === 'methodology' && (scope === 'all' || scope === 'methodology')) {
            const wsCard = ws.methodology.cards.find((c) => c.id === numId);
            const diskMeta = wsCard ? readFrontmatterDatesFromCardFile(wsCard) : null;
            const createdAt = r.createdAt || wsCard?.createdAt || wsCard?.v2Meta?.createdAt || diskMeta?.createdAt || null;
            const rawUpdatedAt = extractVerifiableDates(
              { updatedAt: r.updatedAt },
              { updatedAt: wsCard?.updatedAt, v2Meta: wsCard?.v2Meta },
              diskMeta ? { updatedAt: diskMeta.updatedAt } : null
            ).at(-1) || r.updatedAt || wsCard?.updatedAt || wsCard?.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
            const isRevokedEntry = isRevokedReplaySource(r, wsCard, diskMeta);
            const latestUpdated =
              replayCutoffDate && isRevokedEntry && wsCard && rawUpdatedAt && rawUpdatedAt >= replayCutoffDate
                ? createdAt
                : rawUpdatedAt;
            const item = {
              id: numId,
              kbId: r.id,
              system: (r.subKind && r.subKind !== 'tombstone' ? r.subKind : '') || wsCard?.system || '',
              title: r.title,
              date: latestUpdated || createdAt || wsCard?.date || null,
              createdAt,
              updatedAt: latestUpdated,
              publishDate: r.publishDate || r.publish_date || wsCard?.publishDate || wsCard?.v2Meta?.publishDate || diskMeta?.publishDate || null,
              credibility: r.legacyScore ?? null,
              verificationTier: r.verificationTier || null,
              reasons: r.reasons || [],
              warnings: itemWarnings,
              coreThesis: String(r.coreSummary || '').slice(0, 540),
              invalidationSignals: String(r.invalidationText || '').slice(0, 320),
            };
            const methGate = replayCutoffDate ? checkReplayDateGate(replayCutoffDate, item, wsCard, r) : { allowed: true };
            if (methGate.allowed) {
              if (replayCutoffDate) {
                sanitizeCardContentForReplay(item, [r, wsCard], replayCutoffDate, methGate);
                stripRevokedFieldsForReplayItem(item, r, wsCard, replayCutoffDate);
              }
              out.methodology.push(item);
            }
          } else if (r.kind === 'cognition' && (scope === 'all' || scope === 'cognition')) {
            const wsCard = ws.cognition.cards.find((c) => c.id === numId);
            const diskMeta = wsCard ? readFrontmatterDatesFromCardFile(wsCard) : null;
            const isRevokedEntry = isRevokedReplaySource(r, wsCard, diskMeta);
            if (!includeRevoked && isRevokedEntry) continue;
            const ingestedDate = wsCard?.ingestedDate || diskMeta?.ingestedAt || null;
            const createdAt = r.createdAt || wsCard?.createdAt || wsCard?.v2Meta?.createdAt || diskMeta?.createdAt || null;
            const rawUpdatedAt = extractVerifiableDates(
              { updatedAt: r.updatedAt },
              { updatedAt: wsCard?.updatedAt, v2Meta: wsCard?.v2Meta },
              diskMeta ? { updatedAt: diskMeta.updatedAt } : null
            ).at(-1) || r.updatedAt || wsCard?.updatedAt || wsCard?.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
            const updatedAt =
              replayCutoffDate && isRevokedEntry && wsCard && rawUpdatedAt && rawUpdatedAt >= replayCutoffDate
                ? createdAt || ingestedDate
                : rawUpdatedAt;
            const item = {
              id: numId,
              kbId: r.id,
              date: updatedAt || ingestedDate || wsCard?.date || createdAt || '',
              ingestedDate,
              createdAt,
              updatedAt,
              publishDate: r.publishDate || r.publish_date || wsCard?.publishDate || wsCard?.v2Meta?.publishDate || diskMeta?.publishDate || null,
              grade: r.primaryGrade || '',
              ...(includeRevoked && r.status === 'revoked' ? {} : { status: r.status || 'active' }),
              validUntil: r.validUntil || null,
              title: r.title,
              reasons: r.reasons || [],
              warnings: itemWarnings,
              facts: String(r.coreSummary || '').slice(0, 540),
              invalidationText: String(r.invalidationText || '').slice(0, 320),
            };
            const cogGate = replayCutoffDate ? checkReplayDateGate(replayCutoffDate, item, wsCard, r) : { allowed: true };
            if (cogGate.allowed) {
              if (replayCutoffDate) {
                sanitizeCardContentForReplay(item, [r, wsCard], replayCutoffDate, cogGate);
                stripRevokedFieldsForReplayItem(item, r, wsCard, replayCutoffDate);
              }
              out.cognition.push(item);
            }
          }
        }
        if (includeRevoked) {
          out.methodology = out.methodology.slice(0, limit);
          out.cognition = out.cognition.slice(0, limit);
        }

        if (Array.isArray(v2Res.attachedConflicts) && v2Res.attachedConflicts.length > 0) {
          out.attachedConflicts = v2Res.attachedConflicts;
          for (const cf of v2Res.attachedConflicts) {
            warnings.push(`⚡关联冲突矩阵 ${cf.id}（${cf.title}）：${String(cf.resolution || cf.conflictPoint || '').slice(0, 120)}`);
          }
        }
        if (Array.isArray(v2Res.attachedRefuters) && v2Res.attachedRefuters.length > 0) {
          out.attachedRefuters = v2Res.attachedRefuters;
          for (const rf of v2Res.attachedRefuters) {
            warnings.push(`⚠️反证卡提示 ${rf.id}（${rf.title}）：${String(rf.coreSummary || '').slice(0, 120)}`);
          }
        }
        if (Array.isArray(v2Res.attachedTopics) && v2Res.attachedTopics.length > 0) {
          out.attachedTopics = v2Res.attachedTopics;
        }
        if (Array.isArray(v2Res.redirectNotes) && v2Res.redirectNotes.length > 0) {
          out.redirectNotes = v2Res.redirectNotes;
        }
        if (warnings.length > 0) {
          out.warnings = warnings.slice(0, 16);
        }
        out.searchElapsedMs = v2Res.elapsedMs;
      }
    } catch {
      // Graceful fallback to v1 keyword/2-gram scan
    }
  }

  const qLower = query.toLowerCase();
  if (!handledByV2 && (scope === 'all' || scope === 'methodology')) {
    const active = (includeRevoked ? ws.methodology.cards : ws.methodology.cards.filter((c) => !isRevokedReplaySource(c)))
      .map((c) => {
        if (!replayCutoffDate) return c;
        const gate = checkReplayDateGate(replayCutoffDate, c);
        if (!gate.allowed) return null;
        return sanitizeCardContentForReplay({ ...c }, [c], replayCutoffDate, gate);
      })
      .filter(Boolean);
    const exact = active.filter((c) => c.id === query || c.title.toLowerCase().includes(qLower) || (c.coreThesis || '').toLowerCase().includes(qLower));
    const recalled = recallTopCards(query, active, (c) => `${c.id} ${c.system} ${c.title} ${c.coreThesis} ${c.applicableConditions} ${c.invalidationSignals}`, 8);
    const merged = [...exact, ...recalled.filter((r) => !exact.some((e) => e.id === r.id))].slice(0, 8);
    out.methodology = merged.map((c) => {
      const diskMeta = readFrontmatterDatesFromCardFile(c);
      const createdAt = c.createdAt || c.v2Meta?.createdAt || diskMeta?.createdAt || null;
      const rawUpdatedAt = c.updatedAt || c.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
      const updatedAt =
        replayCutoffDate && isRevokedReplaySource(c, diskMeta) && rawUpdatedAt && rawUpdatedAt >= replayCutoffDate
          ? createdAt
          : rawUpdatedAt;
      const item = {
        id: c.id,
        system: c.system,
        title: c.title,
        date: updatedAt || createdAt || c.date || null,
        createdAt,
        updatedAt,
        credibility: c.credibilityScore,
        coreThesis: String(c.coreThesis || '').slice(0, 540),
        invalidationSignals: String(c.invalidationSignals || '').slice(0, 320),
      };
      if (replayCutoffDate) {
        sanitizeCardContentForReplay(item, [c], replayCutoffDate);
        stripRevokedFieldsForReplayItem(item, c, c, replayCutoffDate);
      }
      return item;
    });
  }

  if (!handledByV2 && (scope === 'all' || scope === 'cognition')) {
    const activeCog = (includeRevoked ? ws.cognition.cards : ws.cognition.cards.filter((c) => !isRevokedReplaySource(c)))
      .map((c) => {
        if (!replayCutoffDate) return c;
        const gate = checkReplayDateGate(replayCutoffDate, c);
        if (!gate.allowed) return null;
        return sanitizeCardContentForReplay({ ...c }, [c], replayCutoffDate, gate);
      })
      .filter(Boolean);
    const exact = activeCog.filter((c) => c.id === query || c.title.toLowerCase().includes(qLower) || (c.facts || '').toLowerCase().includes(qLower));
    const recalled = recallTopCards(query, activeCog, (c) => `${c.id} ${c.title} ${c.facts} ${c.industryImplications} ${c.aShareMapping}`, 8);
    const merged = [...exact, ...recalled.filter((r) => !exact.some((e) => e.id === r.id))].slice(0, 8);
    out.cognition = merged.map((c) => {
      const diskMeta = readFrontmatterDatesFromCardFile(c);
      const ingestedDate = c.ingestedDate || diskMeta?.ingestedAt || null;
      const createdAt = c.createdAt || c.v2Meta?.createdAt || diskMeta?.createdAt || null;
      const rawUpdatedAt = c.updatedAt || c.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
      const updatedAt =
        replayCutoffDate && isRevokedReplaySource(c, diskMeta) && rawUpdatedAt && rawUpdatedAt >= replayCutoffDate
          ? createdAt || ingestedDate
          : rawUpdatedAt;
      const item = {
        id: c.id,
        date: ingestedDate || c.date || updatedAt || createdAt || '',
        ingestedDate,
        createdAt,
        updatedAt,
        grade: c.evidenceGrades.join('/'),
        title: c.title,
        facts: String(c.facts || '').slice(0, 540),
        aShareMapping: String(c.aShareMapping || '').slice(0, 320),
      };
      if (replayCutoffDate) {
        sanitizeCardContentForReplay(item, [c], replayCutoffDate);
        stripRevokedFieldsForReplayItem(item, c, c, replayCutoffDate);
      }
      return item;
    });
  }

  if (scope === 'all' || scope === 'ledger') {
    out.judgments = ws.ledger.judgments
      .filter((j) => (!replayCutoffDate || checkReplayDateGate(replayCutoffDate, j).allowed) && `${j.recordKey} ${j.target} ${j.conclusion} ${j.rawMarkdown || ''}`.toLowerCase().includes(qLower))
      .slice(0, 5)
      .map((j) => ({
        id: j.id,
        key: j.recordKey,
        date: j.date,
        createdAt: j.createdAt || j.created_at || null,
        updatedAt: j.updatedAt || j.updated_at || null,
        target: j.target,
        score: j.score,
        conclusion: String(j.conclusion || '').slice(0, 420),
      }));
    out.dailyReviews = ws.ledger.dailyReviews
      .filter((d) => (!replayCutoffDate || checkReplayDateGate(replayCutoffDate, d).allowed) && `${d.date} ${d.title} ${d.marketState} ${d.rawMarkdown || ''}`.toLowerCase().includes(qLower))
      .slice(0, 4)
      .map((d) => ({
        id: d.id,
        date: d.date,
        createdAt: d.createdAt || d.created_at || null,
        updatedAt: d.updatedAt || d.updated_at || null,
        score: d.score,
        title: d.title,
        marketState: d.marketState,
      }));
  }

  return out;
}

function runGetCardDetailTool(args, ws = loadWorkspace()) {
  const key = String(args?.cardId || '').trim();
  const lib = /^CF:/i.test(key) ? 'conflict' : String(args?.library || (/^C:/i.test(key) ? 'cognition' : 'methodology'));
  if (lib === 'conflict') {
    const id = Number(key.replace(/^(?:CF:|conflict-)/i, ''));
    const conflict = ws.methodology.conflicts.find((item) => item.id === id);
    if (!conflict) return { found: false, library: lib, message: `未找到冲突条目 ${key}` };
    const createdAt = conflict.createdAt || conflict.v2Meta?.createdAt || null;
    const updatedAt = conflict.updatedAt || conflict.v2Meta?.updatedAt || null;
    const conflictDate = updatedAt || createdAt || conflict.date || null;
    return {
      found: true, library: lib, id: conflict.v2Meta?.kbId || `CF:${String(id).padStart(2, '0')}`,
      title: conflict.title,
      date: conflictDate,
      createdAt,
      updatedAt,
      ...readMarkdownExcerpt(conflict.rawMarkdown, args?.offset),
      ...(conflict.v2Meta ? { v2Meta: conflict.v2Meta } : {}),
    };
  }
  if (lib === 'judgment' || lib === 'daily') {
    const entries = lib === 'judgment' ? ws.ledger.judgments : ws.ledger.dailyReviews;
    const normalizeKey = (value) => String(value || '').trim().replace(/^#/, '').toLowerCase();
    const entry = key && entries.find((item) => [item.id, lib === 'judgment' ? item.recordKey : item.date]
      .some((value) => value && normalizeKey(value) === normalizeKey(key)));
    if (!entry) return { found: false, library: lib, message: `未找到台账条目 ${key}` };
    return {
      found: true, library: lib, id: entry.id, key: entry.recordKey || entry.date,
      date: entry.date,
      createdAt: entry.createdAt || entry.created_at || null,
      updatedAt: entry.updatedAt || entry.updated_at || null,
      title: entry.title || entry.target,
      ...readMarkdownExcerpt(entry.rawMarkdown, args?.offset),
    };
  }
  const id = key.replace(/\D/g, '').padStart(3, '0');
  if (lib === 'cognition') {
    const card = ws.cognition.cards.find((c) => c.id === id);
    if (!card) return { found: false, message: `未找到认知卡 ${id}` };
    const warnings = [];
    const refuterLabels = (card.v2Meta?.refuters || [])
      .map((r) => (typeof r === 'string' ? r : `${r.id}${r.title ? `(${r.title})` : ''}`))
      .filter(Boolean);
    if (refuterLabels.length) warnings.push(`⚠️已被反证卡部分证伪：${refuterLabels.join('、')}`);
    if (card.v2Meta?.isExpired) warnings.push(`⏰已过建议有效期（valid_until=${card.v2Meta.validUntil}）`);
    else if (card.v2Meta?.isCheckDue) warnings.push(`🔔已到建议巡检复核期（next_check_date=${card.v2Meta.nextCheckDate}）`);
    const diskMeta = readFrontmatterDatesFromCardFile(card);
    const ingestedDate = card.ingestedDate || diskMeta?.ingestedAt || null;
    const createdAt = card.createdAt || card.v2Meta?.createdAt || diskMeta?.createdAt || null;
    const updatedAt = card.updatedAt || card.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
    const cardDate = ingestedDate || card.date || updatedAt || createdAt || null;
    return {
      found: true,
      library: 'cognition',
      id: card.id,
      title: card.title,
      date: cardDate,
      ingestedDate,
      createdAt,
      updatedAt,
      ...readMarkdownExcerpt(card.rawMarkdown, args?.offset),
      ...(card.v2Meta ? { v2Meta: card.v2Meta } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }
  const card = ws.methodology.cards.find((c) => c.id === id);
  if (!card) return { found: false, message: `未找到方法论卡片 ${id}` };
  const diskMeta = readFrontmatterDatesFromCardFile(card);
  const createdAt = card.createdAt || card.v2Meta?.createdAt || diskMeta?.createdAt || null;
  const updatedAt = card.updatedAt || card.v2Meta?.updatedAt || diskMeta?.updatedAt || null;
  const cardDate = updatedAt || createdAt || card.date || null;
  return {
    found: true,
    library: 'methodology',
    id: card.id,
    title: card.title,
    date: cardDate,
    createdAt,
    updatedAt,
    ...readMarkdownExcerpt(card.rawMarkdown, args?.offset),
    ...(card.v2Meta ? { v2Meta: card.v2Meta } : {}),
  };
}

const REPLAY_STRICT_ORIGIN_DATE_KEYS = [
  'ingestedDate',
  'ingestedAt',
  'ingested_at',
  'createdAt',
  'created_at',
  'publishedAt',
  'published_at',
  'publishDate',
  'publish_date',
  'eventDate',
  'event_date',
];

const REPLAY_ORIGIN_DATE_KEYS = [
  'date',
  ...REPLAY_STRICT_ORIGIN_DATE_KEYS,
];

const REPLAY_UPDATE_DATE_KEYS = [
  'updatedAt',
  'updated_at',
  'lastUpdated',
  'last_updated',
  'revisedAt',
  'revised_at',
];

const REPLAY_VERIFIABLE_DATE_KEYS = [
  ...REPLAY_ORIGIN_DATE_KEYS,
  ...REPLAY_UPDATE_DATE_KEYS,
];

function isRevokedReplaySource(...sources) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const obj of [src, src.v2Meta]) {
      if (!obj || typeof obj !== 'object') continue;
      const status = String(obj.status || '').trim().toLowerCase();
      const kind = String(obj.cardKind || obj.card_kind || obj.subKind || obj.sub_kind || '').trim().toLowerCase();
      if (obj.isRevoked === true || status === 'revoked' || kind === 'tombstone') return true;
    }
  }
  return false;
}

function readFrontmatterDatesFromCardFile(src) {
  const filePath = src?.v2Meta?.filePath || src?.filePath;
  if (!filePath || typeof filePath !== 'string') return null;
  const kbDir = PATHS.kbDir || path.join(getActiveProjectRootReadOnly(), 'kb');
  const absPath = path.isAbsolute(filePath) ? filePath : path.join(kbDir, filePath);
  if (!fs.existsSync(absPath)) return null;
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const { parseFrontmatter } = require('./kb/kb-yaml.cjs');
    const { frontmatter: fm, body } = parseFrontmatter(raw);
    if (!fm || typeof fm !== 'object') return null;
    return {
      createdAt: fm.created_at || null,
      updatedAt: fm.updated_at || null,
      revokedAt: fm.revoked_at || null,
      restoredAt: fm.restored_at || fm.unrevoked_at || fm.reactivated_at || null,
      ingestedAt: fm.ingested_at || null,
      publishDate: fm.publish_date || null,
      eventDate: fm.event_date || null,
      status: fm.status || null,
      cardKind: fm.card_kind || null,
      rawBody: body || '',
      rawHeading: fm.legacy_meta?.raw_heading || null,
    };
  } catch {
    return null;
  }
}

function extractDatesByKeys(keys, ...sources) {
  const seen = new Set();
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const obj of [src, src.v2Meta]) {
      if (!obj || typeof obj !== 'object') continue;
      for (const key of keys) {
        const raw = obj[key];
        if (raw == null) continue;
        const d = normalizeValidCalendarDate(String(raw).trim().slice(0, 10));
        if (d) seen.add(d);
      }
    }
  }
  return [...seen].sort();
}

function extractVerifiableDates(...sources) {
  return extractDatesByKeys(REPLAY_VERIFIABLE_DATE_KEYS, ...sources);
}

function extractCardOriginDates(sources, diskMetaList) {
  const seen = new Set(extractDatesByKeys(REPLAY_STRICT_ORIGIN_DATE_KEYS, ...sources, ...diskMetaList));
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const obj of [src, src.v2Meta]) {
      if (!obj || typeof obj !== 'object') continue;
      if (obj.date != null) {
        const d = normalizeValidCalendarDate(String(obj.date).trim().slice(0, 10));
        const upd = normalizeValidCalendarDate(String(obj.updatedAt ?? obj.updated_at ?? '').trim().slice(0, 10));
        if (d && d !== upd) seen.add(d);
      }
    }
    for (const text of [src.batchTag, src.rawHeading]) {
      if (typeof text !== 'string' || !text) continue;
      const m = text.match(/(\d{4}[-/]\d{2}[-/]\d{2})\s*入库/);
      if (m) {
        const d = normalizeValidCalendarDate(m[1]);
        if (d) seen.add(d);
      }
    }
  }
  return [...seen].sort();
}

const REPLAY_REVISION_MUTE_PLACEHOLDER = '[历史回溯已静默：截面后曾修订]';

function extractInlineDatesFromText(text) {
  const dates = [];
  if (typeof text !== 'string' || !text) return dates;
  for (const m of text.matchAll(/(\d{4}[-/]\d{2}[-/]\d{2})/g)) {
    const d = normalizeValidCalendarDate(m[1]);
    if (d) dates.push(d);
  }
  return dates;
}

function classifyAmendmentEntry(entry) {
  if (typeof entry === 'string') {
    const isRestore = /(?:恢复记录|已恢复|unrevoked|reactivated)/i.test(entry);
    const isRevoke = !isRestore && /撤销/.test(entry);
    return {
      kind: isRestore ? 'restore' : isRevoke ? 'revoke' : 'revision',
      dates: extractInlineDatesFromText(entry),
    };
  }
  if (!entry || typeof entry !== 'object') {
    return { kind: 'revision', dates: [] };
  }
  const label = String(entry.label || entry.type || entry.action || '');
  const content = String(entry.content || entry.summary || entry.note || '');
  const isRestore =
    /(?:恢复记录|已恢复|unrevoked|reactivated)/i.test(label) ||
    /^恢复(?:\s|\d|$)/.test(label.trim()) ||
    Boolean(entry.restored || entry.unrevoked || entry.reactivated);
  const isRevoke =
    !isRestore && (/撤销/.test(label) || entry.type === 'revoke' || entry.action === 'revoke');
  const dateSet = new Set();
  for (const k of ['date', 'revisedAt', 'revised_at', 'updatedAt', 'updated_at', 'createdAt', 'created_at']) {
    if (entry[k] != null) {
      const d = normalizeValidCalendarDate(String(entry[k]).trim().slice(0, 10));
      if (d) dateSet.add(d);
    }
  }
  for (const d of extractInlineDatesFromText(label)) dateSet.add(d);
  if (isRevoke || isRestore) {
    for (const d of extractInlineDatesFromText(content)) dateSet.add(d);
  } else {
    const leadMatch = content.trim().match(/^(\d{4}[-/]\d{2}[-/]\d{2})/);
    if (leadMatch) {
      const d = normalizeValidCalendarDate(leadMatch[1]);
      if (d) dateSet.add(d);
    }
  }
  return {
    kind: isRestore ? 'restore' : isRevoke ? 'revoke' : 'revision',
    dates: [...dateSet].sort(),
  };
}

function scanRevisionMarkersInText(text, out) {
  if (typeof text !== 'string' || !text) return;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let inRevisionSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^##\s+/.test(trimmed)) {
      inRevisionSection = /^##\s*(?:增订记录|增订与校准记录|修订记录|更新日志|原卡更新日志)/.test(trimmed);
    }
    for (const m of trimmed.matchAll(/【已撤销\s*(\d{4}[-/]\d{2}[-/]\d{2})】/g)) {
      const d = normalizeValidCalendarDate(m[1]);
      if (d) out.explicitRevoked.add(d);
    }
    for (const m of trimmed.matchAll(/【(?:已)?恢复\s*(\d{4}[-/]\d{2}[-/]\d{2})】/g)) {
      const d = normalizeValidCalendarDate(m[1]);
      if (d) out.explicitRestored.add(d);
    }
    for (const m of trimmed.matchAll(/【(?:增订|修订|已更新|⚠️?部分证伪|部分证伪|整卡归档)[^】]*?(\d{4}[-/]\d{2}[-/]\d{2})[^】]*】/g)) {
      const d = normalizeValidCalendarDate(m[1]);
      if (d) out.nonRevocationRevisions.add(d);
    }
    if (
      /撤销记录\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed) ||
      /^- (?:\*\*)?撤销(?:记录)?\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed)
    ) {
      for (const d of extractInlineDatesFromText(trimmed)) out.explicitRevoked.add(d);
      continue;
    }
    if (
      /恢复记录\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed) ||
      /^- (?:\*\*)?(?:恢复(?:记录)?|unrevoked|reactivated)\s*\d{4}[-/]\d{2}[-/]\d{2}/i.test(trimmed) ||
      /(?:unrevoked|reactivated).*?\d{4}[-/]\d{2}[-/]\d{2}/i.test(trimmed)
    ) {
      for (const d of extractInlineDatesFromText(trimmed)) out.explicitRestored.add(d);
      continue;
    }
    if (/正式入库/.test(trimmed)) continue;
    if (
      inRevisionSection ||
      /^- (?:\*\*)?(?:增订(?:记录)?|修订(?:记录)?|校准(?:记录)?|补充(?:记录)?|状态更新|复盘(?:记录|日志)|\d{4}[-/]\d{2}[-/]\d{2}\s*(?:增订|修订|校准|补充|状态更新))/.test(trimmed) ||
      /^(?:\*\*)?(?:增订(?:记录)?|修订(?:记录)?)\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed)
    ) {
      for (const d of extractInlineDatesFromText(trimmed)) out.nonRevocationRevisions.add(d);
    }
  }
}

function scanCardEventsFromSources(sources, diskMetaList) {
  const explicitRevoked = new Set(extractDatesByKeys(['revokedAt', 'revoked_at'], ...sources, ...diskMetaList));
  const explicitRestored = new Set(
    extractDatesByKeys(
      ['restoredAt', 'restored_at', 'unrevokedAt', 'unrevoked_at', 'reactivatedAt', 'reactivated_at'],
      ...sources,
      ...diskMetaList
    )
  );
  const nonRevocationRevisions = new Set();
  const out = { explicitRevoked, explicitRestored, nonRevocationRevisions };

  for (const src of [...sources, ...diskMetaList]) {
    if (!src || typeof src !== 'object') continue;
    for (const obj of [src, src.v2Meta]) {
      if (!obj || typeof obj !== 'object') continue;
      for (const field of ['rawHeading', 'title', 'rawMarkdown', 'rawBody', 'content', 'body', 'summary']) {
        if (typeof obj[field] === 'string' && obj[field]) {
          scanRevisionMarkersInText(obj[field], out);
        }
      }
      for (const arrField of ['amendments', 'revisions']) {
        if (!Array.isArray(obj[arrField])) continue;
        for (const am of obj[arrField]) {
          const parsed = classifyAmendmentEntry(am);
          if (parsed.kind === 'restore') parsed.dates.forEach((d) => explicitRestored.add(d));
          else if (parsed.kind === 'revoke') parsed.dates.forEach((d) => explicitRevoked.add(d));
          else parsed.dates.forEach((d) => nonRevocationRevisions.add(d));
        }
      }
      if (Array.isArray(obj.reviewLogs)) {
        for (const rl of obj.reviewLogs) {
          if (!rl || typeof rl !== 'object') continue;
          if (rl.date) {
            const d = normalizeValidCalendarDate(String(rl.date).trim().slice(0, 10));
            if (d) nonRevocationRevisions.add(d);
          }
          for (const d of extractInlineDatesFromText(rl.label || '')) nonRevocationRevisions.add(d);
        }
      }
    }
  }

  const updateKeyDates = extractDatesByKeys(REPLAY_UPDATE_DATE_KEYS, ...sources, ...diskMetaList);
  const hasExplicitRevoked = explicitRevoked.size > 0;
  for (const d of updateKeyDates) {
    if (hasExplicitRevoked && explicitRevoked.has(d)) continue;
    if (hasExplicitRevoked || !isRevokedReplaySource(...sources, ...diskMetaList)) {
      nonRevocationRevisions.add(d);
    }
  }

  return {
    revokedDates: hasExplicitRevoked
      ? [...explicitRevoked].sort()
      : updateKeyDates.length
        ? [updateKeyDates[updateKeyDates.length - 1]]
        : [],
    restoredDates: [...explicitRestored].sort(),
    revisionDates: [...nonRevocationRevisions].sort(),
    hasExplicitRevoked,
  };
}

function resolveEffectiveRevokedDate(revokedDates, restoredDates, normalizedStudyDate) {
  if (!Array.isArray(revokedDates) || revokedDates.length === 0) return null;
  const earliest = revokedDates[0];
  const validRestores = (restoredDates || []).filter(
    (d) => d > earliest && (!normalizedStudyDate || d < normalizedStudyDate)
  );
  if (validRestores.length === 0) return earliest;
  const lastRestore = validRestores[validRestores.length - 1];
  return revokedDates.find((d) => d > lastRestore) || revokedDates.find((d) => d >= lastRestore) || null;
}

function extractCardRevocationDates(sources, diskMetaList) {
  return scanCardEventsFromSources(sources, diskMetaList).revokedDates;
}

function findPreCutoffCardSnapshot(sources, normalizedStudyDate) {
  if (!normalizedStudyDate) return null;
  let best = null;
  let bestDate = '';
  const SNAPSHOT_KEYS = [
    'title',
    'coreThesis',
    'facts',
    'summary',
    'snippet',
    'invalidationSignals',
    'invalidationText',
    'applicableConditions',
    'logicChain',
    'historicalCases',
    'rawMarkdown',
    'content',
    'body',
    'credibility',
    'credibilityScore',
  ];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const obj of [src, src.v2Meta]) {
      if (!obj || typeof obj !== 'object') continue;
      for (const arrKey of ['revisions', 'revisionHistory']) {
        if (!Array.isArray(obj[arrKey])) continue;
        for (const rev of obj[arrKey]) {
          if (!rev || typeof rev !== 'object') continue;
          const d = normalizeValidCalendarDate(
            String(rev.date || rev.asOfDate || rev.revisedAt || rev.updatedAt || rev.createdAt || '')
              .trim()
              .slice(0, 10)
          );
          if (!d || d >= normalizedStudyDate) continue;
          const hasSnapshotContent = SNAPSHOT_KEYS.some((k) => typeof rev[k] === 'string' && rev[k].trim());
          if (!hasSnapshotContent) continue;
          if (d >= bestDate) {
            bestDate = d;
            best = { ...rev, date: d };
          }
        }
      }
    }
  }
  return best;
}

function checkReplayDateGate(studyDate, ...sources) {
  const normalizedStudyDate = normalizeValidCalendarDate(String(studyDate || '').trim().slice(0, 10));
  if (!normalizedStudyDate) {
    return { allowed: false, latestDate: null, dates: [], reason: 'missing_study_date' };
  }
  const diskMetaList = [];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const dm = readFrontmatterDatesFromCardFile(src);
    if (dm) diskMetaList.push(dm);
  }
  const isRevoked = isRevokedReplaySource(...sources, ...diskMetaList);
  const preCutoffSnapshot = findPreCutoffCardSnapshot(sources, normalizedStudyDate);
  const events = scanCardEventsFromSources(sources, diskMetaList);
  const postCutoffRevisions = events.revisionDates.filter((d) => d >= normalizedStudyDate);

  if (isRevoked) {
    const originDates = extractCardOriginDates(sources, diskMetaList);
    if (originDates.length > 0) {
      const originLatestDate = originDates[originDates.length - 1];
      if (originLatestDate >= normalizedStudyDate) {
        return { allowed: false, latestDate: originLatestDate, dates: originDates, reason: 'after_or_on_study_date' };
      }
      const effectiveRevokedDate = resolveEffectiveRevokedDate(
        events.revokedDates,
        events.restoredDates,
        normalizedStudyDate
      );
      if (effectiveRevokedDate && effectiveRevokedDate < normalizedStudyDate) {
        return {
          allowed: false,
          latestDate: effectiveRevokedDate,
          dates: originDates,
          reason: 'revoked_before_study_date',
        };
      }
      if (postCutoffRevisions.length > 0 && !preCutoffSnapshot) {
        return {
          allowed: false,
          latestDate: postCutoffRevisions[postCutoffRevisions.length - 1],
          dates: [...originDates, ...postCutoffRevisions].sort(),
          reason: 'after_or_on_study_date',
        };
      }
      return {
        allowed: true,
        latestDate: originLatestDate,
        dates: originDates,
        reason: null,
        hasPostCutoffRevision: postCutoffRevisions.length > 0,
        preCutoffSnapshot,
      };
    }
    const fallbackDates = extractVerifiableDates(...sources, ...diskMetaList);
    if (!fallbackDates.length) {
      return { allowed: false, latestDate: null, dates: [], reason: 'missing_item_date' };
    }
    const latestDate = fallbackDates[fallbackDates.length - 1];
    if (latestDate >= normalizedStudyDate) {
      return { allowed: false, latestDate, dates: fallbackDates, reason: 'after_or_on_study_date' };
    }
    return { allowed: false, latestDate, dates: fallbackDates, reason: 'revoked_before_study_date' };
  }

  const dates = extractVerifiableDates(...sources);
  const combinedDates = [...new Set([...dates, ...events.revisionDates])].sort();
  if (!combinedDates.length) {
    return { allowed: false, latestDate: null, dates: [], reason: 'missing_item_date' };
  }
  const latestDate = combinedDates[combinedDates.length - 1];
  if (latestDate >= normalizedStudyDate) {
    if (preCutoffSnapshot) {
      const originDates = extractCardOriginDates(sources, diskMetaList);
      if (originDates.length > 0 && originDates[originDates.length - 1] < normalizedStudyDate) {
        return {
          allowed: true,
          latestDate: preCutoffSnapshot.date,
          dates: originDates,
          reason: null,
          hasPostCutoffRevision: true,
          preCutoffSnapshot,
        };
      }
    }
    return { allowed: false, latestDate, dates: combinedDates, reason: 'after_or_on_study_date' };
  }
  return { allowed: true, latestDate, dates: combinedDates, reason: null };
}

function lookupWorkspaceKnowledgeRecord(ws, hintKind, rawId) {
  if (!ws || !rawId) return null;
  const key = String(rawId || '').trim();
  const digits = key.replace(/[^\d]/g, '');
  const pad3 = digits ? digits.padStart(3, '0') : '';
  const lowerKind = String(hintKind || '').toLowerCase();
  if (lowerKind === 'conflict' || /^CF:/i.test(key)) {
    const numId = Number(key.replace(/^(?:CF:|conflict-)/i, ''));
    return (ws.methodology?.conflicts || []).find((item) => item.id === numId || item.v2Meta?.kbId === key) || null;
  }
  if (lowerKind === 'methodology' || /^M:/i.test(key)) {
    return (ws.methodology?.cards || []).find((c) => c.id === pad3 || c.id === key || c.v2Meta?.kbId === key) || null;
  }
  if (lowerKind === 'cognition' || /^C:/i.test(key)) {
    return (ws.cognition?.cards || []).find((c) => c.id === pad3 || c.id === key || c.v2Meta?.kbId === key) || null;
  }
  return (
    (ws.cognition?.cards || []).find((c) => c.id === pad3 || c.v2Meta?.kbId === key) ||
    (ws.methodology?.cards || []).find((c) => c.id === pad3 || c.v2Meta?.kbId === key) ||
    null
  );
}

function filterReplayWarningsForItem(rawWarnings, studyDate, ws, vettedMeta = null) {
  if (!Array.isArray(rawWarnings) || !rawWarnings.length) return [];
  const normalizedStudyDate = normalizeValidCalendarDate(String(studyDate || '').trim().slice(0, 10));
  const vettedRefuterKeys = new Set();
  for (const r of vettedMeta?.refuters || []) {
    const rid = typeof r === 'string' ? r : r?.id || r?.legacyId;
    if (!rid) continue;
    const norm = String(rid).trim().toUpperCase();
    vettedRefuterKeys.add(norm);
    const digits = norm.replace(/[^\d]/g, '');
    if (digits) vettedRefuterKeys.add(digits.padStart(3, '0'));
  }
  return rawWarnings.filter((w) => {
    const text = String(w || '');
    const refs = text.match(/\b(?:[MC]|CF):\d+\b/gi) || [];
    for (const ref of refs) {
      const wsRec = lookupWorkspaceKnowledgeRecord(ws, '', ref);
      if (!checkReplayDateGate(normalizedStudyDate, wsRec).allowed) return false;
    }
    if (/反证|证伪/.test(text)) {
      if (!vettedRefuterKeys.size) return false;
      if (refs.length) {
        for (const ref of refs) {
          const norm = String(ref).trim().toUpperCase();
          const digits = norm.replace(/[^\d]/g, '');
          const pad3 = digits ? digits.padStart(3, '0') : '';
          if (!vettedRefuterKeys.has(norm) && !(pad3 && vettedRefuterKeys.has(pad3))) return false;
        }
      }
    }
    const validUntilMatch = text.match(/valid_until\s*=\s*(\d{4}-\d{2}-\d{2})/i);
    if (validUntilMatch && (!normalizedStudyDate || validUntilMatch[1] >= normalizedStudyDate)) return false;
    const nextCheckMatch = text.match(/next_check_date\s*=\s*(\d{4}-\d{2}-\d{2})/i);
    if (nextCheckMatch && (!normalizedStudyDate || nextCheckMatch[1] > normalizedStudyDate)) return false;
    return true;
  });
}

function stripFutureScheduleFields(obj, normalizedStudyDate) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const key of ['validUntil', 'valid_until', 'nextCheckDate', 'next_check_date']) {
    if (!(key in obj)) continue;
    const d = normalizeValidCalendarDate(String(obj[key] || '').trim().slice(0, 10));
    if (!normalizedStudyDate || !d || d >= normalizedStudyDate) {
      delete obj[key];
    } else {
      obj[key] = d;
    }
  }
  return obj;
}

function sanitizeCardV2MetaForReplay(v2Meta, studyDate, ws) {
  if (!v2Meta || typeof v2Meta !== 'object') return v2Meta;
  const normalizedStudyDate = normalizeValidCalendarDate(String(studyDate || '').trim().slice(0, 10));
  const SAFE_V2_KEYS = [
    'kbId',
    'filePath',
    'cardKind',
    'claimType',
    'status',
    'domains',
    'regimes',
    'horizons',
    'assetClasses',
    'topics',
    'chainNodes',
    'tickers',
    'verificationTier',
    'independentChains',
    'enrichmentStatus',
    'eventDate',
    'publishDate',
    'ingestedDate',
    'createdAt',
    'updatedAt',
  ];
  const next = {};
  for (const key of SAFE_V2_KEYS) {
    if (v2Meta[key] !== undefined) next[key] = v2Meta[key];
  }
  delete next.isRevoked;
  delete next.revokedReason;
  delete next.revokedAt;
  delete next.revoked_at;
  if (next.status === 'revoked') delete next.status;
  if (next.cardKind === 'tombstone') delete next.cardKind;
  if (next.card_kind === 'tombstone') delete next.card_kind;
  if (next.subKind === 'tombstone') delete next.subKind;
  if (isRevokedReplaySource(v2Meta) && normalizedStudyDate) {
    const dm = readFrontmatterDatesFromCardFile(v2Meta);
    const originDates = extractCardOriginDates([v2Meta], dm ? [dm] : []);
    const originDate = originDates.length ? originDates[originDates.length - 1] : null;
    if (!next.createdAt && originDate) next.createdAt = originDate;
    const updNorm = normalizeValidCalendarDate(String(next.updatedAt || '').trim().slice(0, 10));
    if (updNorm && updNorm >= normalizedStudyDate) {
      if (originDate) next.updatedAt = originDate;
      else delete next.updatedAt;
    }
  }

  const rawValidUntil = v2Meta.validUntil ?? v2Meta.valid_until;
  const validUntil = normalizeValidCalendarDate(String(rawValidUntil || '').trim().slice(0, 10));
  if (normalizedStudyDate && validUntil && validUntil < normalizedStudyDate) {
    next.validUntil = validUntil;
  }

  const rawNextCheck = v2Meta.nextCheckDate ?? v2Meta.next_check_date;
  const nextCheckDate = normalizeValidCalendarDate(String(rawNextCheck || '').trim().slice(0, 10));
  if (normalizedStudyDate && nextCheckDate && nextCheckDate < normalizedStudyDate) {
    next.nextCheckDate = nextCheckDate;
  }

  if ('isExpired' in v2Meta) {
    next.isExpired = Boolean(next.validUntil && normalizedStudyDate && next.validUntil < normalizedStudyDate);
  }
  if ('isCheckDue' in v2Meta) {
    next.isCheckDue = Boolean(next.nextCheckDate && normalizedStudyDate && next.nextCheckDate < normalizedStudyDate);
  }

  const vettedRefuterEdgesByKey = new Map();
  if (Array.isArray(v2Meta.relations)) {
    next.relations = v2Meta.relations
      .filter((rel) => {
        if (!rel || typeof rel !== 'object') return false;
        const targetKey = rel.target || rel.targetId || rel.id || rel.source || rel.targetLegacyId;
        if (!targetKey) return false;
        const wsRec = lookupWorkspaceKnowledgeRecord(ws, '', targetKey);
        if (!wsRec) return false;
        return (
          checkReplayDateGate(normalizedStudyDate, rel).allowed &&
          checkReplayDateGate(normalizedStudyDate, wsRec).allowed
        );
      })
      .map((rel) => {
        const relDir = String(rel.direction || '').trim().toLowerCase();
        const relType = String(rel.type || '').trim().toLowerCase();
        const isRefutingThisCard =
          (relDir === 'in' && (relType === 'partially_falsifies' || relType === 'refutes')) ||
          (relDir === 'out' && relType === 'partially_falsified_by');
        if (isRefutingThisCard) {
          for (const k of [rel.target, rel.targetLegacyId]) {
            if (!k) continue;
            const norm = String(k).trim().toUpperCase();
            vettedRefuterEdgesByKey.set(norm, rel);
            const digits = norm.replace(/[^\d]/g, '');
            if (digits) vettedRefuterEdgesByKey.set(digits.padStart(3, '0'), rel);
          }
        }
        return {
          direction: rel.direction,
          type: rel.type,
          target: rel.target,
          ...(rel.targetLegacyId ? { targetLegacyId: rel.targetLegacyId } : {}),
          ...(rel.targetTitle ? { targetTitle: rel.targetTitle } : {}),
          ...(rel.note ? { note: rel.note } : {}),
        };
      });
  }

  if (Array.isArray(v2Meta.refuters)) {
    const vettedRefuters = [];
    for (const ref of v2Meta.refuters) {
      const refId = typeof ref === 'string' ? ref : ref?.id || ref?.legacyId;
      const wsRec = lookupWorkspaceKnowledgeRecord(ws, 'cognition', refId);
      if (!wsRec || !checkReplayDateGate(normalizedStudyDate, wsRec).allowed) continue;
      const refDates = ref && typeof ref === 'object' ? extractVerifiableDates(ref) : [];
      if (refDates.length > 0) {
        if (!checkReplayDateGate(normalizedStudyDate, ref).allowed) continue;
        vettedRefuters.push(
          typeof ref === 'string'
            ? ref
            : {
                id: ref.id,
                ...(ref.legacyId ? { legacyId: ref.legacyId } : {}),
                ...(ref.title ? { title: ref.title } : {}),
                ...(ref.note ? { note: ref.note } : {}),
              }
        );
        continue;
      }
      const keyNorm = String(refId || '').trim().toUpperCase();
      const digits = keyNorm.replace(/[^\d]/g, '');
      const pad3 = digits ? digits.padStart(3, '0') : '';
      const vettedEdge = (keyNorm && vettedRefuterEdgesByKey.get(keyNorm)) || (pad3 && vettedRefuterEdgesByKey.get(pad3)) || null;
      if (!vettedEdge) continue;
      vettedRefuters.push(
        typeof ref === 'string'
          ? ref
          : {
              id: ref.id,
              ...(ref.legacyId ? { legacyId: ref.legacyId } : {}),
              ...(ref.title ? { title: ref.title } : {}),
              ...(vettedEdge.note ? { note: vettedEdge.note } : {}),
            }
      );
    }
    next.refuters = vettedRefuters;
  }

  return next;
}

function lookupWorkspaceLedgerRecord(ws, lib, item) {
  if (!ws?.ledger || !item) return null;
  if (lib === 'judgment') {
    return (ws.ledger.judgments || []).find((j) => (item.id && j.id === item.id) || (item.key && j.recordKey === item.key)) || null;
  }
  if (lib === 'daily') {
    return (ws.ledger.dailyReviews || []).find((d) => (item.id && d.id === item.id) || (item.date && d.date === item.date)) || null;
  }
  return null;
}

function stripPostCutoffLinesFromMarkdown(text, normalizedStudyDate, isRevoked) {
  if (typeof text !== 'string' || !text) return text;
  let cleaned = text;
  if (isRevoked) {
    cleaned = cleaned.replace(/【已撤销\s*\d{4}[-/]\d{2}[-/]\d{2}】/g, '');
  } else if (normalizedStudyDate) {
    cleaned = cleaned.replace(/【已撤销\s*(\d{4}[-/]\d{2}[-/]\d{2})】/g, (full, dt) => {
      const norm = normalizeValidCalendarDate(dt);
      return norm && norm >= normalizedStudyDate ? '' : full;
    });
  }
  if (normalizedStudyDate) {
    cleaned = cleaned.replace(
      /【(?:增订|修订|已更新|⚠️?部分证伪|部分证伪|整卡归档)[^】]*?(\d{4}[-/]\d{2}[-/]\d{2})[^】]*】/g,
      (full, dt) => {
        const norm = normalizeValidCalendarDate(dt);
        return norm && norm >= normalizedStudyDate ? '' : full;
      }
    );
  }
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let inRevisionSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      inRevisionSection = /^##\s*(?:增订记录|增订与校准记录|修订记录|更新日志|原卡更新日志)/.test(trimmed);
      kept.push(line);
      continue;
    }
    if (
      isRevoked &&
      (/撤销记录\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed) ||
        /^- (?:\*\*)?撤销(?:记录)?\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed))
    ) {
      continue;
    }
    const isRevisionBullet =
      inRevisionSection ||
      /^- (?:\*\*)?(?:增订(?:记录)?|修订(?:记录)?|校准(?:记录)?|补充(?:记录)?|状态更新|复盘(?:记录|日志)|\d{4}[-/]\d{2}[-/]\d{2}\s*(?:增订|修订|校准|补充|状态更新))/.test(
        trimmed
      ) ||
      /^(?:\*\*)?(?:增订(?:记录)?|修订(?:记录)?)\s*\d{4}[-/]\d{2}[-/]\d{2}/.test(trimmed);
    if (normalizedStudyDate && isRevisionBullet && !/正式入库/.test(trimmed)) {
      const lineDates = extractInlineDatesFromText(trimmed);
      if (lineDates.some((d) => d >= normalizedStudyDate)) {
        continue;
      }
    }
    kept.push(line);
  }
  // Remove empty revision headings left behind after stripping all post-cutoff entries
  const finalLines = [];
  for (let i = 0; i < kept.length; i++) {
    const trimmed = kept[i].trim();
    if (/^##\s*(?:增订记录|增订与校准记录|修订记录)$/.test(trimmed)) {
      let hasBody = false;
      for (let j = i + 1; j < kept.length; j++) {
        const nextTrimmed = kept[j].trim();
        if (!nextTrimmed) continue;
        if (/^##\s+/.test(nextTrimmed)) break;
        hasBody = true;
        break;
      }
      if (!hasBody) continue;
    }
    finalLines.push(kept[i]);
  }
  return finalLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function sanitizeCardContentForReplay(target, rawSources, normalizedStudyDate, gateResult = null) {
  if (!target || typeof target !== 'object') return target;
  const sources = (rawSources || []).filter((s) => s && typeof s === 'object');
  const diskMetaList = [];
  for (const src of sources) {
    const dm = readFrontmatterDatesFromCardFile(src);
    if (dm) diskMetaList.push(dm);
  }
  const isRevoked = isRevokedReplaySource(target, ...sources, ...diskMetaList);
  const preCutoffSnapshot = gateResult?.preCutoffSnapshot || findPreCutoffCardSnapshot(sources, normalizedStudyDate);
  const events = scanCardEventsFromSources(sources, diskMetaList);
  const hasPostCutoffRevision = Boolean(
    normalizedStudyDate && events.revisionDates.some((d) => d >= normalizedStudyDate)
  );

  if (preCutoffSnapshot) {
    for (const k of [
      'title',
      'coreThesis',
      'facts',
      'summary',
      'snippet',
      'invalidationSignals',
      'invalidationText',
      'applicableConditions',
      'logicChain',
      'historicalCases',
      'rawMarkdown',
      'content',
      'body',
      'credibility',
      'credibilityScore',
    ]) {
      if (preCutoffSnapshot[k] !== undefined && (k in target || k === 'coreThesis' || k === 'facts' || k === 'rawMarkdown')) {
        target[k] = preCutoffSnapshot[k];
      }
    }
    if (normalizedStudyDate) {
      const updNorm = normalizeValidCalendarDate(String(target.updatedAt || '').trim().slice(0, 10));
      if (updNorm && updNorm >= normalizedStudyDate) {
        target.updatedAt = preCutoffSnapshot.date;
      }
      const dtNorm = normalizeValidCalendarDate(String(target.date || '').trim().slice(0, 10));
      if (dtNorm && dtNorm >= normalizedStudyDate) {
        target.date = preCutoffSnapshot.date;
      }
    }
  } else if (hasPostCutoffRevision) {
    for (const k of [
      'coreThesis',
      'facts',
      'summary',
      'snippet',
      'invalidationSignals',
      'invalidationText',
      'applicableConditions',
      'logicChain',
      'historicalCases',
      'rawMarkdown',
      'content',
      'body',
    ]) {
      if (typeof target[k] === 'string' && target[k]) {
        target[k] = REPLAY_REVISION_MUTE_PLACEHOLDER;
      }
    }
  }

  for (const arrKey of ['amendments', 'revisions', 'reviewLogs']) {
    if (!Array.isArray(target[arrKey])) continue;
    target[arrKey] = target[arrKey].filter((entry) => {
      if (arrKey === 'reviewLogs') {
        const d = normalizeValidCalendarDate(String(entry?.date || '').trim().slice(0, 10));
        const extraDates = extractInlineDatesFromText(entry?.label || '');
        const allDates = d ? [d, ...extraDates] : extraDates;
        return !normalizedStudyDate || !allDates.some((dt) => dt >= normalizedStudyDate);
      }
      const parsed = classifyAmendmentEntry(entry);
      if (isRevoked && (parsed.kind === 'revoke' || parsed.kind === 'restore')) return false;
      if (normalizedStudyDate && parsed.dates.some((dt) => dt >= normalizedStudyDate)) return false;
      return true;
    });
  }

  for (const strKey of ['rawMarkdown', 'content', 'body', 'summary', 'snippet', 'title']) {
    if (typeof target[strKey] === 'string' && target[strKey]) {
      target[strKey] = stripPostCutoffLinesFromMarkdown(target[strKey], normalizedStudyDate, isRevoked);
    }
  }
  return target;
}

function filterCardDetailForReplay(detail, studyDate, ws) {
  if (!detail || !detail.found) return { allowed: true, detail };
  const normalizedStudyDate = normalizeValidCalendarDate(String(studyDate || '').trim().slice(0, 10));
  const wsRec =
    detail.library === 'methodology' || detail.library === 'cognition' || detail.library === 'conflict'
      ? lookupWorkspaceKnowledgeRecord(ws, detail.library, detail.id)
      : detail.library === 'judgment' || detail.library === 'daily'
        ? lookupWorkspaceLedgerRecord(ws, detail.library, detail)
        : null;
  const gate = checkReplayDateGate(normalizedStudyDate, detail, wsRec);
  if (!gate.allowed) {
    return {
      allowed: false,
      latestDate: gate.latestDate,
      reasonCode: gate.reason,
      blockedResult: {
        ok: false,
        blocked: true,
        replayMuted: true,
        reason:
          gate.reason === 'missing_item_date'
            ? '该卡片/台账缺少可核验日期，在历史防前视模式下按 fail-closed 原则拦截。'
            : gate.reason === 'missing_study_date'
              ? '当前历史回溯模式缺少有效研究日，已按 fail-closed 原则拦截该卡片/台账。'
              : gate.reason === 'revoked_before_study_date'
                ? `该卡片已于研究日（${studyDate}）之前撤销（${gate.latestDate}），在历史回溯活跃检索中已排除。`
                : `该卡片/台账日期（${gate.latestDate}）晚于或等于当前研究日（${studyDate}），已按防前视原则拦截。`,
      },
    };
  }
  const cleanMeta = detail.v2Meta ? sanitizeCardV2MetaForReplay(detail.v2Meta, normalizedStudyDate, ws) : undefined;
  const rebuiltWarnings = [];
  if (detail.library === 'cognition' && cleanMeta) {
    const refuterLabels = (cleanMeta.refuters || [])
      .map((r) => (typeof r === 'string' ? r : `${r.id}${r.title ? `(${r.title})` : ''}`))
      .filter(Boolean);
    if (refuterLabels.length) rebuiltWarnings.push(`⚠️已被反证卡部分证伪：${refuterLabels.join('、')}`);
    if (cleanMeta.isExpired && cleanMeta.validUntil) rebuiltWarnings.push(`⏰已过建议有效期（valid_until=${cleanMeta.validUntil}）`);
    else if (cleanMeta.isCheckDue && cleanMeta.nextCheckDate) rebuiltWarnings.push(`🔔已到建议巡检复核期（next_check_date=${cleanMeta.nextCheckDate}）`);
  } else if (Array.isArray(detail.warnings)) {
    rebuiltWarnings.push(...filterReplayWarningsForItem(detail.warnings, normalizedStudyDate, ws, cleanMeta));
  }
  const sanitized = stripFutureScheduleFields(
    {
      ...detail,
      ...(cleanMeta ? { v2Meta: cleanMeta } : {}),
    },
    normalizedStudyDate
  );
  delete sanitized.isRevoked;
  delete sanitized.revokedReason;
  delete sanitized.revokedAt;
  delete sanitized.revoked_at;
  if (sanitized.status === 'revoked') delete sanitized.status;
  if (sanitized.cardKind === 'tombstone') delete sanitized.cardKind;
  if (sanitized.card_kind === 'tombstone') delete sanitized.card_kind;
  if (isRevokedReplaySource(detail, wsRec) && normalizedStudyDate) {
    const dm = readFrontmatterDatesFromCardFile(wsRec || detail);
    const originDates = extractCardOriginDates([detail, wsRec].filter(Boolean), dm ? [dm] : []);
    const originDate = originDates.length ? originDates[originDates.length - 1] : null;
    if (!sanitized.createdAt && originDate) sanitized.createdAt = originDate;
    const updNorm = normalizeValidCalendarDate(String(sanitized.updatedAt || '').trim().slice(0, 10));
    if (updNorm && updNorm >= normalizedStudyDate) {
      sanitized.updatedAt = originDate || null;
    }
    const dtNorm = normalizeValidCalendarDate(String(sanitized.date || '').trim().slice(0, 10));
    if (dtNorm && dtNorm >= normalizedStudyDate) {
      sanitized.date = originDate || null;
    }
  }
  sanitizeCardContentForReplay(sanitized, [detail, wsRec], normalizedStudyDate, gate);
  if (rebuiltWarnings.length) sanitized.warnings = rebuiltWarnings;
  else delete sanitized.warnings;
  return { allowed: true, detail: sanitized };
}

function stripRevokedFieldsForReplayItem(next, rawSrc, wsRec, normalizedStudyDate) {
  delete next.isRevoked;
  delete next.revokedReason;
  delete next.revokedAt;
  delete next.revoked_at;
  if (next.status === 'revoked') delete next.status;
  if (next.cardKind === 'tombstone') delete next.cardKind;
  if (next.card_kind === 'tombstone') delete next.card_kind;
  if (next.subKind === 'tombstone') delete next.subKind;
  if (next.system === 'tombstone') next.system = wsRec?.system || '';
  if (isRevokedReplaySource(rawSrc, wsRec) && normalizedStudyDate) {
    const dm = readFrontmatterDatesFromCardFile(wsRec || rawSrc);
    const originDates = extractCardOriginDates([rawSrc, wsRec].filter(Boolean), dm ? [dm] : []);
    const originDate = originDates.length ? originDates[originDates.length - 1] : null;
    if (!next.createdAt && originDate) next.createdAt = originDate;
    const updNorm = normalizeValidCalendarDate(String(next.updatedAt || '').trim().slice(0, 10));
    if (updNorm && updNorm >= normalizedStudyDate) {
      next.updatedAt = originDate || null;
    }
    const dtNorm = normalizeValidCalendarDate(String(next.date || '').trim().slice(0, 10));
    if (dtNorm && dtNorm >= normalizedStudyDate) {
      next.date = originDate || next.createdAt || null;
    }
  }
  sanitizeCardContentForReplay(next, [rawSrc, wsRec], normalizedStudyDate);
  return next;
}

function filterKbSearchResultForReplay(kbRes, studyDate, ws) {
  if (!kbRes || typeof kbRes !== 'object') return kbRes;
  const normalizedStudyDate = normalizeValidCalendarDate(String(studyDate || '').trim().slice(0, 10));

  const methodology = (kbRes.methodology || [])
    .filter((m) => checkReplayDateGate(normalizedStudyDate, m, lookupWorkspaceKnowledgeRecord(ws, 'methodology', m?.kbId || m?.id)).allowed)
    .map((m) => {
      const wsRec = lookupWorkspaceKnowledgeRecord(ws, 'methodology', m?.kbId || m?.id);
      const cleanMeta = sanitizeCardV2MetaForReplay(m.v2Meta || wsRec?.v2Meta, normalizedStudyDate, ws);
      const cleanWarnings = filterReplayWarningsForItem(m.warnings, normalizedStudyDate, ws, cleanMeta);
      const next = stripFutureScheduleFields(
        { ...m, ...(m.v2Meta ? { v2Meta: cleanMeta } : {}) },
        normalizedStudyDate
      );
      stripRevokedFieldsForReplayItem(next, m, wsRec, normalizedStudyDate);
      if (Array.isArray(m.warnings)) next.warnings = cleanWarnings;
      return next;
    });

  const cognition = (kbRes.cognition || [])
    .filter((c) => checkReplayDateGate(normalizedStudyDate, c, lookupWorkspaceKnowledgeRecord(ws, 'cognition', c?.kbId || c?.id)).allowed)
    .map((c) => {
      const wsRec = lookupWorkspaceKnowledgeRecord(ws, 'cognition', c?.kbId || c?.id);
      const cleanMeta = sanitizeCardV2MetaForReplay(c.v2Meta || wsRec?.v2Meta, normalizedStudyDate, ws);
      const cleanWarnings = filterReplayWarningsForItem(c.warnings, normalizedStudyDate, ws, cleanMeta);
      const next = stripFutureScheduleFields(
        { ...c, ...(c.v2Meta ? { v2Meta: cleanMeta } : {}) },
        normalizedStudyDate
      );
      stripRevokedFieldsForReplayItem(next, c, wsRec, normalizedStudyDate);
      if (Array.isArray(c.warnings)) next.warnings = cleanWarnings;
      return next;
    });

  const judgments = (kbRes.judgments || []).filter((j) =>
    checkReplayDateGate(normalizedStudyDate, j, lookupWorkspaceLedgerRecord(ws, 'judgment', j)).allowed
  );
  const dailyReviews = (kbRes.dailyReviews || []).filter((d) =>
    checkReplayDateGate(normalizedStudyDate, d, lookupWorkspaceLedgerRecord(ws, 'daily', d)).allowed
  );

  const attachedConflicts = Array.isArray(kbRes.attachedConflicts)
    ? kbRes.attachedConflicts.filter((cf) => checkReplayDateGate(normalizedStudyDate, cf, lookupWorkspaceKnowledgeRecord(ws, 'conflict', cf?.id)).allowed)
    : undefined;

  const attachedRefuters = Array.isArray(kbRes.attachedRefuters)
    ? kbRes.attachedRefuters.filter((rf) => {
        const wsRec = lookupWorkspaceKnowledgeRecord(ws, 'cognition', rf?.id);
        return Boolean(wsRec) && checkReplayDateGate(normalizedStudyDate, rf).allowed && checkReplayDateGate(normalizedStudyDate, wsRec).allowed;
      })
    : undefined;

  const attachedTopics = Array.isArray(kbRes.attachedTopics)
    ? kbRes.attachedTopics.filter((tp) => checkReplayDateGate(normalizedStudyDate, tp).allowed)
    : undefined;

  const redirectNotes = Array.isArray(kbRes.redirectNotes)
    ? kbRes.redirectNotes.filter((note) => typeof note === 'object' && note !== null && checkReplayDateGate(normalizedStudyDate, note).allowed)
    : undefined;

  const warnings = [];
  for (const m of methodology) {
    for (const w of m.warnings || []) {
      warnings.push(`[${m.kbId || `M:${m.id}`}] ${m.title}: ${w}`);
    }
  }
  for (const c of cognition) {
    for (const w of c.warnings || []) {
      warnings.push(`[${c.kbId || `C:${c.id}`}] ${c.title}: ${w}`);
    }
  }
  for (const cf of attachedConflicts || []) {
    warnings.push(`⚡关联冲突矩阵 ${cf.id}（${cf.title}）：${String(cf.resolution || cf.conflictPoint || '').slice(0, 120)}`);
  }
  for (const rf of attachedRefuters || []) {
    warnings.push(`⚠️反证卡提示 ${rf.id}（${rf.title}）：${String(rf.coreSummary || '').slice(0, 120)}`);
  }

  const vettedDailyDates = (ws?.ledger?.dailyReviews || [])
    .map((d) => checkReplayDateGate(normalizedStudyDate, d))
    .filter((g) => g.allowed && g.latestDate)
    .map((g) => g.latestDate)
    .sort();
  const vettedJudgmentCount = (ws?.ledger?.judgments || []).filter((j) => checkReplayDateGate(normalizedStudyDate, j).allowed).length;
  const vettedMethodCount = (ws?.methodology?.cards || []).filter((c) => checkReplayDateGate(normalizedStudyDate, c).allowed).length;
  const vettedCognitionCount = (ws?.cognition?.cards || []).filter((c) => checkReplayDateGate(normalizedStudyDate, c).allowed).length;

  const filtered = {
    ...kbRes,
    stats: {
      ...(kbRes.stats || {}),
      methodologyActive: vettedMethodCount,
      cognitionTotal: vettedCognitionCount,
      judgments: vettedJudgmentCount,
      dailyReviews: vettedDailyDates.length,
      latestDailyDate: vettedDailyDates.length ? vettedDailyDates[vettedDailyDates.length - 1] : null,
    },
    methodology,
    cognition,
    judgments,
    dailyReviews,
  };
  delete filtered.stats.staleExpiredCount;
  delete filtered.stats.staleCheckDueCount;

  if (attachedConflicts && attachedConflicts.length > 0) filtered.attachedConflicts = attachedConflicts;
  else delete filtered.attachedConflicts;

  if (attachedRefuters && attachedRefuters.length > 0) filtered.attachedRefuters = attachedRefuters;
  else delete filtered.attachedRefuters;

  if (attachedTopics && attachedTopics.length > 0) filtered.attachedTopics = attachedTopics;
  else delete filtered.attachedTopics;

  if (redirectNotes && redirectNotes.length > 0) filtered.redirectNotes = redirectNotes;
  else delete filtered.redirectNotes;

  if (warnings.length > 0) filtered.warnings = warnings.slice(0, 16);
  else delete filtered.warnings;

  return filtered;
}

function readMarkdownExcerpt(markdown, offset) {
  const raw = String(markdown || '');
  const start = Math.min(raw.length, Math.max(0, Math.trunc(Number(offset) || 0)));
  const end = Math.min(raw.length, start + 4300);
  return { rawMarkdown: raw.slice(start, end), offset: start, nextOffset: end < raw.length ? end : null };
}

function extractNewsKeywords(query) {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const cleaned = raw
    .replace(/[？?！!。，,、；;：:（）()【】\[\]"'“”‘’]/g, ' ')
    .replace(/怎么看待|怎么看|如何看待|分析一下|帮我分析|帮我查|查一下|看看|为什么|为何|原因是什么|什么原因|昨天|昨日|今天|今日|最近|一下|的大涨|大涨|的大跌|大跌/g, ' ')
    .trim();
  const rawParts = cleaned.split(/\s+/).filter(Boolean);
  const tokens = [];
  for (const part of rawParts) {
    if (part.length >= 2) tokens.push(part);
    if (/[\u4e00-\u9fa5]{4,}/.test(part)) {
      for (let i = 0; i < part.length - 1 && tokens.length < 8; i += 2) {
        const bi = part.slice(i, i + 2);
        if (bi.length === 2) tokens.push(bi);
      }
    }
  }
  if (/a股|大a|大盘|上证|深证|创业板|科创/i.test(raw)) {
    tokens.unshift('A股');
    if (/大涨|暴涨|反弹|拉升|涨停/.test(raw)) tokens.unshift('A股大涨');
    else if (/大跌|暴跌|跳水|杀跌/.test(raw)) tokens.unshift('A股大跌');
  }
  return [...new Set(tokens.map((x) => x.trim()).filter((x) => x.length >= 2))].slice(0, 6);
}

function stripHtmlTags(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchEastMoneyArticles(keyword, limit = 6) {
  if (!getEditionInfo().features.allowCommunityScrapers) return [];
  const kw = String(keyword || '').trim();
  if (!kw) return [];
  const param = JSON.stringify({
    uid: '',
    keyword: kw,
    type: ['cmsArticleWebOld'],
    client: 'web',
    clientType: 'web',
    clientVersion: 'curr',
    param: {
      cmsArticleWebOld: {
        searchScope: 'default',
        sort: 'time',
        pageIndex: 1,
        pageSize: Math.max(3, Math.min(10, limit)),
        preTag: '',
        postTag: '',
      },
    },
  });
  const url = `https://search-api-web.eastmoney.com/search/jsonp?cb=j&param=${encodeURIComponent(param)}`;
  const res = await fetchEastmoney(url, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://so.eastmoney.com/' },
    timeoutMs: 4500,
  });
  if (!res.ok) return [];
  const raw = await res.text();
  const start = raw.indexOf('(');
  const end = raw.lastIndexOf(')');
  if (start === -1 || end <= start) return [];
  const parsed = JSON.parse(raw.slice(start + 1, end));
  const rows = parsed?.result?.cmsArticleWebOld || [];
  return rows
    .map((row) => ({
      date: String(row.date || '').slice(0, 16),
      source: '东方财富资讯',
      title: stripHtmlTags(row.title),
      summary: stripHtmlTags(row.content).slice(0, 260),
    }))
    .filter((item) => item.title)
    .slice(0, limit);
}

function loadLocalIntelNews(keywords = [], limit = 6) {
  const { readIntelNewsItems } = require('./intel-hub.cjs');
  const kws = keywords.map(k => k.toLowerCase());
  const matches = new Map();
  for (const item of readIntelNewsItems()) {
    const title = String(item?.title || '').trim();
    if (!title) continue;
    const body = String(item.summary || item.content || item.excerpt || '').trim();
    const hay = `${title} ${body}`.toLowerCase();
    const score = kws.length ? kws.filter(kw => hay.includes(kw)).length : 1;
    if (!score) continue;
    const source = item.sourceName || item.source || '工作台情报站';
    const key = item.itemKey || item.url || `${source}:${title}`;
    const publishedAt = item.publishedAt || null;
    const collectedAt = item.collectedAt || item.createdAt || null;
    const news = {
      title, source, url: item.url || null, origin: '本机情报收件箱',
      date: publishedAt ? String(publishedAt).slice(0, 16) : '',
      publishedAt, firstCollectedAt: item.firstCollectedAt || collectedAt, firstCollectedScope: '当前工作区可核实的最早收录', collectedAt,
      summary: body.slice(0, 220),
    };
    const sortTime = Date.parse(publishedAt || collectedAt) || 0;
    const previous = matches.get(key);
    if (!previous || score > previous.score || (score === previous.score && sortTime > previous.sortTime)) {
      matches.set(key, { score, sortTime, news });
    }
  }
  return [...matches.values()].sort((a, b) => b.score - a.score || b.sortTime - a.sortTime)
    .slice(0, limit).map(entry => entry.news);
}

async function runMarketNewsTool(args = {}, { allowArticleSearch = true } = {}) {
  const query = String(args?.query || '').trim();
  const limit = Math.max(3, Math.min(12, Number(args?.limit) || 8));
  const keywords = extractNewsKeywords(query);
  const searchKw = keywords[0] || query || 'A股';
  const onlineEnabled = getEditionInfo().features.allowCommunityScrapers;
  let localItems = [];
  let localError = null;
  try {
    localItems = loadLocalIntelNews(keywords, onlineEnabled ? Math.min(4, limit) : limit);
  } catch {
    localError = '无法读取本机情报收件箱，请核对文件格式与读取权限。';
  }

  if (!onlineEnabled) {
    return {
      ok: !localError,
      ...(localError ? { error: localError } : {}),
      query: searchKw,
      source: '工作台本地情报站（合规模式）',
      matchedCount: localItems.length,
      items: localItems,
      notice: localItems.length ? undefined : '当前版本未启用未授权公开资讯抓取，请结合本地三库资料或自配合规 RSS/Webhook 信息源检索。',
    };
  }

  const [wscnRes, emFastRes] = await Promise.all([
    boundedSource('华尔街见闻A股快讯', 3200, () =>
      fetchMarketJson('https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=a-stock-channel&client=pc&limit=30', 3000)
    ),
    boundedSource('东财7x24快讯', 3200, () =>
      fetchGuardedMarketEastmoneyJson('https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=25&req_trace=1', 3000)
    ),
  ]);

  const liveOnline = Boolean(wscnRes.data || emFastRes.data);
  let articles = [];
  if (allowArticleSearch && liveOnline) {
    articles = await searchEastMoneyArticles(searchKw, 6).catch(() => []);
    if (!articles.length && keywords[1]) {
      articles = await searchEastMoneyArticles(keywords[1], 5).catch(() => []);
    }
  }

  const flashes = [];
  for (const row of wscnRes.data?.data?.items || []) {
    const text = stripHtmlTags(row.content_text || row.title || '');
    if (!text) continue;
    flashes.push({
      date: row.display_time ? new Date(row.display_time * 1000).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16) : '',
      source: '华尔街见闻',
      title: stripHtmlTags(row.title || text.slice(0, 64)),
      summary: text.slice(0, 220),
    });
  }
  for (const row of emFastRes.data?.data?.fastNewsList || []) {
    const title = stripHtmlTags(row.title || '');
    const summary = stripHtmlTags(row.summary || title);
    if (!summary) continue;
    flashes.push({
      date: String(row.showTime || '').slice(0, 16),
      source: '东财7×24要闻',
      title: title || summary.slice(0, 64),
      summary: summary.slice(0, 220),
    });
  }

  const kwsLower = keywords.map((k) => k.toLowerCase());
  const matchedFlashes = kwsLower.length
    ? flashes.filter((it) => {
        const hay = `${it.title} ${it.summary}`.toLowerCase();
        return kwsLower.some((kw) => hay.includes(kw));
      })
    : flashes;

  const dedup = new Set();
  const merged = [];
  const candidates = keywords.length ? [...localItems, ...articles, ...matchedFlashes] : [...articles, ...matchedFlashes, ...localItems];
  for (const item of [...candidates, ...(articles.length + matchedFlashes.length < 3 ? flashes.slice(0, 4) : [])]) {
    const key = String(item.title || '');
    if (!key || dedup.has(key)) continue;
    dedup.add(key);
    merged.push(item);
    if (merged.length >= limit) break;
  }

  return {
    ok: merged.length > 0 || liveOnline,
    query: searchKw,
    keywords,
    source: [articles.length ? '东方财富新闻检索' : null, liveOnline ? '华尔街见闻/东财7×24快讯' : null, localItems.length ? '本地情报站' : null].filter(Boolean).join(' + ') || '离线',
    matchedCount: merged.length,
    items: merged,
    gaps: [localError, ...(!liveOnline && !merged.length ? [wscnRes.error, emFastRes.error] : [])].filter(Boolean),
  };
}

async function runWebSearchTool(args) {
  const query = String(args?.query || '').trim();
  if (!query) return { ok: false, error: '查询词不能为空' };
  const looksLikeMacroOrMarket = /大盘|a股|大a|大涨|大跌|政策|国常会|央行|降息|降准|美联储|宏观|板块|市场|情绪|新闻|消息|催化|为什么/i.test(query);
  if (!looksLikeMacroOrMarket) {
    try {
      // 优先尝试标的联网研报/公告/新闻数据包
      const packet = await collectStockResearchPacket(query);
      if (packet && (packet.snapshot?.ok || packet.snapshot?.close != null || packet.financials?.length || packet.announcements?.length || packet.brokerReports?.length || packet.news?.length)) {
        return {
          ok: true,
          target: packet.target?.name || query,
          collectedAt: packet.collectedAt,
          snapshot: packet.snapshot || null,
          financials: (packet.financials || []).slice(0, 4),
          announcements: (packet.announcements || []).slice(0, 5).map((x) => ({ date: x.date, title: x.title })),
          brokerReports: (packet.brokerReports || []).slice(0, 5).map((x) => ({ date: x.date, org: x.org, title: x.title })),
          news: (packet.news || []).slice(0, 6).map((x) => ({ date: x.date, title: x.title, source: x.source })),
        };
      }
    } catch {
      // fallback to multi-source market news search
    }
  }

  return runMarketNewsTool({ query, limit: 8 }, { allowArticleSearch: true });
}

async function boundedSource(label, timeoutMs, read) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超时（${timeoutMs}ms）`)), timeoutMs);
    });
    return { data: await Promise.race([Promise.resolve().then(read), deadline]) };
  } catch (error) {
    return { error: `${label}：${error.message}` };
  } finally {
    clearTimeout(timer);
  }
}

const MARKET_INDICES = [
  ['1.000001', '上证指数'], ['0.399001', '深证成指'], ['0.399006', '创业板指'],
  ['1.000688', '科创50'], ['1.000300', '沪深300'], ['0.899050', '北证50'],
];

function cnDate(date = new Date()) {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function cnDateTimeInfo(date = new Date()) {
  const dateStr = cnDate(date);
  const timeStr = date.toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false }).slice(0, 5);
  const shanghaiDay = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' })).getDay();
  const weekday = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][shanghaiDay] || '';
  const isWeekend = shanghaiDay === 0 || shanghaiDay === 6;
  return { dateStr, timeStr, weekday, isWeekend, label: `${dateStr} ${timeStr}（${weekday}，Asia/Shanghai）` };
}

function loadLocalShortTermCycleTail(limit = 7, maxDate = '') {
  try {
    const file = stateFile('short-term-cycle.local.json');
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const hist = Array.isArray(parsed?.history) ? parsed.history : [];
    const filtered = maxDate ? hist.filter((h) => h?.date && h.date <= maxDate) : hist;
    return filtered.slice(-limit);
  } catch {
    return [];
  }
}

async function getShortTermCycleSnapshot({ includeLiveProfit = false } = {}) {
  const today = cnDate();
  const cycleTail = loadLocalShortTermCycleTail(7, today);
  const sentimentTail = (loadSentimentChain().history || [])
    .filter((s) => s?.date && s.date <= today)
    .slice(-7)
    .map((s) => ({
      date: s.date,
      node: s.node,
      score: s.sentimentScore ?? s.score ?? null,
      ztCount: s.ztCount ?? null,
      dtCount: s.dtCount ?? null,
      burstRatePct: s.burstRatePct ?? null,
      maxBoard: s.maxBoard ?? null,
      twoMarketAmtYi: s.twoMarketAmtYi ?? null,
      channelLabel: s.channelLabel || '',
      maxPositionPct: s.maxPositionPct ?? null,
      boundCards: s.boundCards || [],
    }));

  let profitSummary = null;
  const profitEngine = optionalService('./profit-effect-engine.cjs');
  if (profitEngine && typeof profitEngine.fetchProfitEffectMatrix === 'function') {
    try {
      const pef = includeLiveProfit
        ? await Promise.race([
            profitEngine.fetchProfitEffectMatrix({ forceRefresh: false }),
            new Promise((resolve) => setTimeout(() => resolve(null), 3500)),
          ])
        : null;
      if (pef && pef.verdictText) {
        profitSummary = {
          dataStatus: pef.dataStatus,
          verdictText: pef.verdictText,
          championModeId: pef.championModeId,
          spaceHeight: pef.spaceHeight || null,
          championTopThemes: (pef.championTopThemes || []).slice(0, 3).map((th) => ({
            concept: th.concept,
            medianPct: th.medianPct,
            winRatePct: th.winRatePct,
            n: th.n,
            ztCount: th.ztCount,
            zbCount: th.zbCount,
          })),
          modes: (pef.modes || []).map((m) => ({
            id: m.id,
            name: m.label || m.name,
            medianPct: m.headlinePct ?? m.primaryMetricPct ?? m.medianPct,
            winRatePct: m.winRatePct,
            n: m.n,
          })),
        };
      }
    } catch {
      // optional
    }
  }

  let ladderSummary = null;
  if (includeLiveProfit && typeof fetchBoardLadderAndCycle === 'function') {
    try {
      const lad = await Promise.race([
        fetchBoardLadderAndCycle(''),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (lad?.summary) ladderSummary = lad.summary;
    } catch {
      // optional
    }
  }

  const ok = cycleTail.length > 0 || sentimentTail.length > 0 || Boolean(profitSummary || ladderSummary);
  return {
    ok,
    asOf: nowISO(),
    latestCycle: cycleTail.at(-1) || null,
    cycleHistory: cycleTail.map((h) => ({
      date: h.date,
      maxBoard: h.maxBoard ?? null,
      secondBoard: h.secondBoard ?? null,
      lianbanCount: h.lianbanCount ?? null,
      ztCount: h.ztCount ?? null,
      dtCount: h.dtCount ?? null,
      zbCount: h.zbCount ?? null,
      sealRatePct: h.sealRatePct ?? null,
      redRatePct: h.redRatePct ?? null,
      sentimentScore: h.sentimentScore ?? null,
      twoMarketAmtYi: h.twoMarketAmtYi ?? null,
      yestZtPremiumPct: h.yestZtPremiumPct ?? null,
      yestLianbanPremiumPct: h.yestLianbanPremiumPct ?? null,
    })),
    sentimentTrajectory: sentimentTail,
    ladderSummary,
    profitEffect: profitSummary,
  };
}

function marketDateHint(text, today = cnDate()) {
  const m = text.match(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]?|(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    const year = m[1] || m[4] || today.slice(0, 4);
    return `${year}-${(m[2] || m[5]).padStart(2, '0')}-${(m[3] || m[6]).padStart(2, '0')}`;
  }
  if (/昨天|昨日/.test(text)) return new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  return '';
}

function marketNumber(value) {
  return value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
}

async function fetchIndexClose(secid, name, date) {
  const end = date.replaceAll('-', '');
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59&klt=101&fqt=0&end=${end}&lmt=6`;
  const data = await fetchGuardedMarketEastmoneyJson(url, 3000);
  const rows = (data?.data?.klines || []).map((row) => row.split(',')).filter(([day]) => day <= date);
  const [tradeDate, , close, , , , amount, , pct] = rows.at(-1) || [];
  if (!tradeDate || marketNumber(close) == null) return null;
  const prevRow = rows.length >= 2 ? rows.at(-2) : null;
  const prevTradeDate = prevRow?.[0] || null;
  const prevClose = prevRow ? marketNumber(prevRow[2]) : null;
  const prevAmountYi = prevRow && marketNumber(prevRow[6]) != null ? Number((Number(prevRow[6]) / 1e8).toFixed(2)) : null;
  const recentBars = rows.slice(-5).map((r) => ({
    date: r[0],
    close: marketNumber(r[2]),
    pct: marketNumber(r[8]),
    amountYi: marketNumber(r[6]) == null ? null : Number((Number(r[6]) / 1e8).toFixed(2)),
  }));
  return {
    secid, name, tradeDate, close: marketNumber(close), pct: marketNumber(pct),
    amountYi: marketNumber(amount) == null ? null : Number((Number(amount) / 1e8).toFixed(2)),
    prevTradeDate, prevClose, prevAmountYi, recentBars,
  };
}

function summarizeLimitPools(pool, tradeDate) {
  // The upstream substitutes zeroes when all three endpoints return empty data.
  if (!pool?.ok || pool.actualDate !== tradeDate || !(pool.ztCount || pool.dtCount || pool.zbCount)) return null;
  return {
    source: pool.source, ztCount: pool.ztCount, dtCount: pool.dtCount, zbCount: pool.zbCount,
    maxBoard: pool.maxBoard, lianbanCount: pool.lianbanCount, burstRatePct: pool.burstRatePct,
    boardLadder: (pool.boardLadder || []).slice(0, 10).map(({ board, count, stocks }) => ({
      board, count, leaders: stocks.slice(0, 4).map(({ name, code }) => ({ name, code })),
    })),
    sectorLeaders: (pool.clustersGe3 || []).slice(0, 5).map(({ industry, count, maxBoard }) => ({ industry, limitUpCount: count, maxBoard })),
  };
}

function getMatchedSentiment(tradeDate, breadth, pool) {
  const history = loadSentimentChain().history || [];
  const recorded = history.findLast((entry) => entry.date === tradeDate);
  if (recorded) {
    return { date: recorded.date, node: recorded.node, score: recorded.sentimentScore ?? recorded.score, source: '工作台10态情绪链' };
  }
  if (!breadth && !pool) return null;
  // Same inputs and scoring as technical-engine's live temperature.
  const red = breadth?.redRatePct;
  const score = 50 + (red == null ? 0 : (red - 50) * 0.65) +
    (pool ? Math.min(20, (pool.ztCount - 45) * 0.25) - Math.min(25, pool.dtCount * 0.7) : 0) -
    Math.max(0, (pool?.burstRatePct ?? 0) - 30) * 0.35 +
    ((pool?.maxBoard ?? 0) >= 5 ? Math.min(12, (pool.maxBoard - 4) * 3) : 0);
  const sentimentScore = Math.max(0, Math.min(100, Math.round(score)));
  const previous = history.findLast((entry) => entry.date < tradeDate);
  const { node } = deriveMarketNodeState({ sentimentScore, redRatePct: red, burstRatePct: pool?.burstRatePct, dtCount: pool?.dtCount }, previous);
  return { date: tradeDate, node, score: sentimentScore, source: '按同日可用行情推算', partial: !breadth || !pool };
}

function extractArchiveIntradayRhythm(matchedArchive) {
  if (!matchedArchive?.indices?.length) return null;
  const keyIds = ['1.000001', '0.399006', '1.000688'];
  const items = [];
  for (const secid of keyIds) {
    const idx = matchedArchive.indices.find((row) => row.secid === secid && row.intraday?.available);
    if (!idx) continue;
    const intra = idx.intraday;
    items.push({
      name: idx.name,
      openPct: intra.openPct ?? null,
      amClosePct: intra.amSession?.closePct ?? null,
      dayLow: intra.dayLow || null,
      dayHigh: intra.dayHigh || null,
      maxUp10m: intra.maxUp10m || null,
      maxDown10m: intra.maxDown10m || null,
      closePosPct: intra.closePosPct ?? null,
      tail30mPct: intra.tail30mPct ?? null,
      tailDirection: intra.tailDirection || null,
    });
  }
  return items.length ? items : null;
}

async function getMarketBreadthSnapshot(dateHint = '') {
  const today = cnDate();
  if (dateHint && (!/^\d{4}-\d{2}-\d{2}$/.test(dateHint) ||
      !Number.isFinite(Date.parse(dateHint)) || new Date(dateHint).toISOString().slice(0, 10) !== dateHint || dateHint > today)) {
    return { ok: false, requestedDate: dateHint, error: '请提供有效且不晚于今天的交易日（YYYY-MM-DD）' };
  }
  const requestedDate = dateHint || today;
  const initialArchive = loadArchivedMarketPacket(requestedDate);
  const archiveNeedsPrevVol = initialArchive?.actualTradeDate === requestedDate && initialArchive?.marketSummary?.prevTwoMarketAmtYi == null;
  const quoteFields = 'f12,f13,f2,f3,f6,f104,f105,f106,f124';
  const getQuotes = () => fetchGuardedMarketEastmoneyJson(`https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=${quoteFields}&secids=${MARKET_INDICES.map(([id]) => id).join(',')}`, 2400);
  const closeTargets = initialArchive?.actualTradeDate === requestedDate
    ? (archiveNeedsPrevVol ? MARKET_INDICES.slice(0, 2) : [])
    : MARKET_INDICES;
  const [quotesResult, closeResult, requestedPools] = await Promise.all([
    boundedSource('全市场广度', 2900, getQuotes),
    closeTargets.length ? boundedSource('指数日K', 3300, () => Promise.all(
      closeTargets.map(([id, name]) => fetchIndexClose(id, name, requestedDate).catch(() => null))
    )) : {},
    initialArchive?.limitPools?.ok ? {} : boundedSource('涨跌停池', 2600, () => fetchLimitPools(requestedDate.replaceAll('-', ''))),
  ]);
  const quotes = Object.values(quotesResult.data?.data?.diff || {});
  const quoteDate = (row) => marketNumber(row?.f124) > 0 ? cnDate(new Date(Number(row.f124) * 1000)) : null;
  const shQuote = quotes.find((row) => row.f12 === '000001');
  const szQuote = quotes.find((row) => row.f12 === '399001');
  const liveDate = quoteDate(shQuote) === quoteDate(szQuote) ? quoteDate(shQuote) : null;
  const closes = (closeResult.data || []).filter(Boolean);
  const primaryClose = closes.find((row) => row.secid === '1.000001') || closes.find((row) => row.secid === '0.399001');
  const tradeDate = initialArchive?.actualTradeDate === requestedDate
    ? requestedDate
    : [primaryClose?.tradeDate, liveDate && liveDate <= requestedDate ? liveDate : null].filter(Boolean).sort().at(-1);
  if (!tradeDate) return { ok: false, requestedDate, error: '指数来源未能核验交易日', gaps: [quotesResult.error, closeResult.error].filter(Boolean) };

  const archive = (tradeDate === requestedDate ? initialArchive : loadArchivedMarketPacket(tradeDate));
  const matchedArchive = archive?.actualTradeDate === tradeDate ? archive : null;
  const sameDateQuotes = quotes.filter((row) => quoteDate(row) === tradeDate);
  const marketRows = sameDateQuotes.filter((row) => ['000001', '399001'].includes(row.f12));
  const breadthFields = ['f104', 'f105', 'f106'];
  const usableCounts = marketRows.length === 2 && marketRows.every((row) => breadthFields.every((field) => marketNumber(row[field]) != null));
  let breadth = null;
  if (usableCounts) {
    const [up, down, flat] = breadthFields.map((field) => marketRows.reduce((sum, row) => sum + Number(row[field]), 0));
    if (up + down + flat > 0) breadth = { up, down, flat, redRatePct: Number((100 * up / (up + down + flat)).toFixed(2)), scope: '沪深', source: '东方财富指数快照' };
  }
  const archivedBreadth = matchedArchive?.marketSummary?.breadth;
  if (!breadth && archivedBreadth?.ok && archivedBreadth.total > 0) {
    const { up, down, flat, redRatePct, source } = archivedBreadth;
    breadth = { up, down, flat, redRatePct, source, scope: '沪深京' };
  }
  if (!breadth && tradeDate === liveDate && typeof fetchMarketBreadth === 'function') {
    const fallbackBreadth = await boundedSource('全市场广度兜底', 2400, () => fetchMarketBreadth());
    if (fallbackBreadth.data?.ok && fallbackBreadth.data.total > 0) {
      const { up, down, flat, redRatePct, source } = fallbackBreadth.data;
      breadth = { up, down, flat, redRatePct, source, scope: '沪深京' };
    }
  }
  const cycleTail = loadLocalShortTermCycleTail(6, tradeDate);
  if (!breadth) {
    const sameCycle = cycleTail.find((c) => c.date === tradeDate && c.redRatePct != null);
    if (sameCycle) {
      breadth = { up: null, down: null, flat: null, redRatePct: sameCycle.redRatePct, scope: '工作台情绪周期记录', source: 'short-term-cycle.local.json' };
    }
  }

  const indices = MARKET_INDICES.flatMap(([secid, name]) => {
    const quote = sameDateQuotes.find((row) => `${row.f13}.${row.f12}` === secid);
    const close = closes.find((row) => row.secid === secid && row.tradeDate === tradeDate);
    const archived = matchedArchive?.indices?.find((row) => row.secid === secid && row.dailyAuth?.date === tradeDate)?.dailyAuth;
    if (marketNumber(quote?.f2) != null) {
      const amount = marketNumber(quote.f6);
      return [{ secid, name, close: Number(quote.f2), pct: marketNumber(quote.f3), amountYi: amount == null ? null : Number((amount / 1e8).toFixed(2)), asOf: new Date(Number(quote.f124) * 1000).toISOString(), source: '东方财富指数快照' }];
    }
    const bar = close || archived;
    return bar?.close != null ? [{ secid, name, close: bar.close, pct: bar.pct, amountYi: bar.amountYi, asOf: tradeDate, source: close ? '东方财富指数日K' : '工作台日度归档' }] : [];
  });
  const shAmount = indices.find((row) => row.secid === '1.000001')?.amountYi;
  const szAmount = indices.find((row) => row.secid === '0.399001')?.amountYi;
  const twoMarketAmtYi = shAmount != null && szAmount != null ? Number((shAmount + szAmount).toFixed(2))
    : matchedArchive?.marketSummary?.twoMarketAmtYi ?? null;

  const shCloseRow = closes.find((row) => row.secid === '1.000001');
  const szCloseRow = closes.find((row) => row.secid === '0.399001');
  let prevTradeDate = shCloseRow?.prevTradeDate || szCloseRow?.prevTradeDate || null;
  let prevTwoMarketAmtYi = matchedArchive?.marketSummary?.prevTwoMarketAmtYi ?? null;
  if (prevTwoMarketAmtYi == null && shCloseRow?.prevAmountYi != null && szCloseRow?.prevAmountYi != null &&
      shCloseRow.tradeDate === tradeDate && szCloseRow.tradeDate === tradeDate) {
    prevTwoMarketAmtYi = Number((shCloseRow.prevAmountYi + szCloseRow.prevAmountYi).toFixed(2));
  }
  if (prevTwoMarketAmtYi == null) {
    const prevRec = [...(loadSentimentChain().history || []), ...cycleTail]
      .filter((entry) => entry?.date && entry.date < tradeDate && marketNumber(entry.twoMarketAmtYi) != null && Number(entry.twoMarketAmtYi) > 1000 && Number(entry.twoMarketAmtYi) < 60000)
      .sort((a, b) => a.date.localeCompare(b.date))
      .at(-1);
    if (prevRec) {
      prevTradeDate = prevRec.date;
      prevTwoMarketAmtYi = Number(prevRec.twoMarketAmtYi);
    }
  }
  const volDeltaYi = twoMarketAmtYi != null && prevTwoMarketAmtYi != null ? Number((twoMarketAmtYi - prevTwoMarketAmtYi).toFixed(2)) : null;
  const volDeltaPct = twoMarketAmtYi != null && prevTwoMarketAmtYi ? Number(((volDeltaYi / prevTwoMarketAmtYi) * 100).toFixed(2)) : null;

  const [hour, minute] = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false }).split(':').map(Number);
  const intraday = tradeDate === today && hour * 60 + minute < 15 * 60;
  const cachedPools = summarizeLimitPools(matchedArchive?.limitPools, tradeDate) ||
    summarizeLimitPools(requestedPools.data, tradeDate);
  const [alternatePools, liveSectors] = await Promise.all([
    !cachedPools && tradeDate !== requestedDate ? boundedSource('实际交易日涨跌停池', 2600,
      () => fetchLimitPools(tradeDate.replaceAll('-', ''))) : {},
    tradeDate === liveDate ? boundedSource('涨幅领先行业', 1800, () => fetchClistRows('m:90+t:2+f:!50', 'f3', 1, 5, 'f12,f14,f3')) : {},
  ]);
  const poolResult = cachedPools || summarizeLimitPools(alternatePools.data, tradeDate);
  const sectors = (liveSectors.data?.rows || []).filter((row) => row.f14 && marketNumber(row.f3) != null);
  const sectorLeaders = sectors.length ? sectors.map((row) => ({ name: row.f14, pct: marketNumber(row.f3), basis: intraday ? '盘中行业涨幅' : '同日行业收盘涨幅' }))
    : (poolResult?.sectorLeaders || []).map((row) => ({ ...row, basis: '同日涨停家数集群' }));
  const sentiment = getMatchedSentiment(tradeDate, breadth, poolResult);
  const intradayRhythm = extractArchiveIntradayRhythm(matchedArchive);
  const recentSentimentTrajectory = (loadSentimentChain().history || [])
    .filter((entry) => entry?.date && entry.date <= tradeDate)
    .slice(-5)
    .map((entry) => ({
      date: entry.date,
      node: entry.node,
      score: entry.sentimentScore ?? entry.score ?? null,
      ztCount: entry.ztCount ?? null,
      dtCount: entry.dtCount ?? null,
      burstRatePct: entry.burstRatePct ?? null,
      maxBoard: entry.maxBoard ?? null,
      twoMarketAmtYi: entry.twoMarketAmtYi ?? null,
    }));
  const gaps = [
    !breadth && '该交易日涨跌家数暂无可核验来源',
    !poolResult && '该交易日涨跌停池与连板梯队暂无可核验来源',
    !sectorLeaders.length && '该交易日领涨行业暂无可核验来源',
    !sentiment && '该交易日10态情绪暂无可核验来源',
  ].filter(Boolean);
  return {
    ok: indices.length > 0 || Boolean(breadth || poolResult), requestedDate, tradeDate, fetchedAt: nowISO(),
    session: intraday ? '当日盘中快照' : '交易日收盘',
    dateNote: tradeDate !== requestedDate ? `${requestedDate} 未返回当日交易记录，采用截至该日最近可核验交易日 ${tradeDate} 收盘` : null,
    indices,
    twoMarketAmtYi,
    prevTradeDate,
    prevTwoMarketAmtYi,
    volDeltaYi,
    volDeltaPct,
    intradayRhythm,
    breadth,
    limitPools: poolResult,
    sectorLeaders,
    sentiment,
    recentSentimentTrajectory,
    gaps,
  };
}

function optionalService(modulePath) {
  try {
    // Keep lazy loading while allowing the desktop bundler to include each research service.
    switch (modulePath) {
      case './profit-effect-engine.cjs': return require('./profit-effect-engine.cjs');
      case './company-research.cjs': return require('./company-research.cjs');
      case './peer-compare-engine.cjs': return require('./peer-compare-engine.cjs');
      case './observation-anchor-service.cjs': return require('./observation-anchor-service.cjs');
      default: throw new Error('未登记的研究服务：' + modulePath);
    }
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && err.message.startsWith(`Cannot find module '${modulePath}'`)) return null;
    throw err;
  }
}

function stockPacketQuery(query) {
  return query.replace(/^(?:[01]\.(\d{6})|116\.(\d{5})|10[567]\.([A-Z0-9.-]+))$/i,
    (_, cn, hk, us) => cn || (hk ? `${hk}.HK` : `${us}.US`));
}

function valuationFromSnapshot(snapshot) {
  return {
    tradeDate: snapshot?.tradeDate || null,
    price: snapshot?.close ?? snapshot?.price ?? null,
    pct: snapshot?.pct ?? null,
    peTtm: snapshot?.peTtm ?? null,
    pb: snapshot?.pb ?? null,
    totalCapYi: snapshot?.totalCapYi ?? null,
    totalCapUsdB: snapshot?.totalCapUsdB ?? null,
    currency: snapshot?.currency ?? null,
  };
}

function summarizeBrokerEstimates(reports, asOf) {
  const year = String(asOf || '').slice(0, 4);
  if (!/^\d{4}$/.test(year)) return null;
  const distinct = new Map();
  for (const report of reports.filter((item) => item.org && item.date?.startsWith(year)).sort((a, b) => b.date.localeCompare(a.date))) {
    if (!distinct.has(report.org)) distinct.set(report.org, report);
  }
  const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  };
  const periods = [
    [0, 'epsThisYear', 'peThisYear'],
    [1, 'epsNextYear', 'peNextYear'],
    [2, 'epsNextTwoYear', null],
  ].map(([offset, epsKey, peKey]) => {
    const data = [...distinct.values()];
    const eps = data.map((item) => marketNumber(item[epsKey])).filter((value) => value != null);
    const pe = peKey ? data.map((item) => marketNumber(item[peKey])).filter((value) => value != null && value > 0) : [];
    return { forecastYear: Number(year) + offset, epsMedian: median(eps), epsCount: eps.length, peMedian: median(pe), peCount: pe.length };
  }).filter((period) => period.epsCount || period.peCount);
  return periods.length ? { source: '所取当年券商研报每机构最新一篇的预测中位数', asOf, periods } : null;
}

function compactCompanyAnnualForBot(data) {
  if (!data || typeof data !== 'object') return null;
  const rows = Array.isArray(data.annual) ? data.annual : [];
  if (!rows.length && !data.unavailableReason) return null;
  const recent = rows.slice(-5).map((row) => ({
    fiscalYear: row.fiscal_year ?? null,
    fiscalYearEnd: row.fiscal_year_end ?? null,
    currency: row.currency ?? null,
    unitScale: row.unit_scale ?? 1,
    revenue: row.revenue ?? null,
    netProfitParent: row.net_profit_parent ?? null,
    ocf: row.ocf ?? null,
    fcf: row.fcf ?? null,
    grossMarginPct: row.gross_margin_pct ?? null,
    netMarginPct: row.net_margin_pct ?? null,
    roePct: row.roe_pct ?? null,
    rdExpense: row.rd_expense ?? null,
    rdIntensityPct: row.rd_intensity_pct ?? null,
    debtRatioPct: row.debt_ratio_pct ?? null,
    source: row.source_ref || row.source_name || null,
  }));
  const latestYear = recent.at(-1)?.fiscalYear;
  const segments = Array.isArray(data.segments)
    ? data.segments
        .filter((row) => (latestYear != null ? row.fiscal_year === latestYear : true))
        .slice(0, 6)
        .map((row) => ({
          name: row.segment_name_zh || row.segment_name || row.name || '',
          revenue: row.revenue ?? null,
          sharePct: row.revenue_share_pct ?? row.sharePct ?? null,
          grossMarginPct: row.gross_margin_pct ?? null,
          yoyPct: row.yoy_pct ?? null,
          currency: row.currency ?? null,
          changeEvent: row.change_event ?? null,
          source: row.source_ref || row.source_name || row.source || null,
        }))
    : [];
  return {
    symbol: data.symbol || null,
    market: data.market || null,
    name: data.name || null,
    annual5Y: recent,
    segments,
    coverage: data.coverage || null,
    coverageNote: data.coverageNote || null,
    stale: Boolean(data.stale),
    unavailableReason: data.unavailableReason || null,
  };
}

async function getStockFundamentals(args) {
  const query = stockPacketQuery(String(args?.query || '').trim());
  if (!query) return { ok: false, error: '请提供股票代码或名称' };
  const service = optionalService('./company-research.cjs');
  const fetchCompany = async () => {
    if (!service) return { data: null, error: null };
    try {
      if (typeof service.getCompanyAnnualResearch === 'function') {
        return await boundedSource('公司投研底座', 8000, () => service.getCompanyAnnualResearch(query, { refresh: false }));
      }
      if (typeof service.getCompanyFundamentalsSummaryForBot === 'function') {
        return await boundedSource('公司投研底座', 8000, () => service.getCompanyFundamentalsSummaryForBot(query));
      }
      if (typeof service.getCompanyResearch === 'function') {
        return await boundedSource('公司投研服务', 2200, () => service.getCompanyResearch(query));
      }
    } catch (error) {
      return { data: null, error: error.message };
    }
    return { data: null, error: null };
  };
  const [packetRes, companyRes] = await Promise.all([
    Promise.resolve()
      .then(() => collectStockResearchPacket(query))
      .then((data) => ({ data, error: null }))
      .catch((error) => ({ data: null, error: error.message })),
    fetchCompany(),
  ]);
  const packet = packetRes.data || {};
  const rawCompany = companyRes.data && companyRes.data.ok !== false ? companyRes.data : null;
  const companyError = companyRes.error || (companyRes.data?.ok === false ? companyRes.data.error : null);
  const annualFundamentals = compactCompanyAnnualForBot(rawCompany);
  const brokerReports = packet.brokerReports?.length ? packet.brokerReports : rawCompany?.brokerReports || [];
  const collectedAt = packet.collectedAt || rawCompany?.collectedAt || rawCompany?.updatedAt;
  const hasAnnual = Boolean(annualFundamentals?.annual5Y?.length);
  return {
    ok: Boolean(packet.snapshot?.ok || packet.snapshot?.close != null || packet.financials?.length || rawCompany?.financials?.length || hasAnnual),
    target: packet.target || (rawCompany?.symbol ? { name: rawCompany.name || rawCompany.symbol, secuCode: rawCompany.symbol, marketKind: rawCompany.market } : null),
    collectedAt,
    snapshot: packet.snapshot || rawCompany?.snapshot || null,
    valuation: valuationFromSnapshot(packet.snapshot || rawCompany?.snapshot),
    financials: rawCompany?.financials?.length ? rawCompany.financials : packet.financials || [],
    annualFundamentals,
    businessBreakdown: rawCompany?.businessBreakdown?.length ? rawCompany.businessBreakdown : packet.businessBreakdown || [],
    shareholders: rawCompany?.shareholders || packet.shareholders || null,
    brokerConsensus: rawCompany?.brokerConsensus || packet.brokerConsensus || summarizeBrokerEstimates(brokerReports, collectedAt),
    brokerReports,
    errors: [...(packet.errors || []), ...(packetRes.error ? [packetRes.error] : []), ...(companyError ? [companyError] : [])],
  };
}

async function compareStocks(args) {
  const queries = Array.isArray(args?.queries) ? [...new Set(args.queries.map((query) => String(query).trim()).filter(Boolean))].slice(0, 4) : [];
  if (queries.length < 2) return { ok: false, error: '请提供至少两只不同的股票' };
  const companyService = optionalService('./company-research.cjs');
  const peerCompareMod = optionalService('./peer-compare-engine.cjs');
  if (args?.mode !== undefined && args?.mode !== null && typeof args.mode !== 'string') {
    return { ok: false, error: 'mode 参数须为字符串 common_fy 或 ttm' };
  }
  const rawMode = args?.mode === undefined || args?.mode === null || args?.mode === '' ? 'common_fy' : args.mode.trim();
  if (!['common_fy', 'ttm'].includes(rawMode)) {
    return { ok: false, error: 'mode 参数仅支持 common_fy（共同财年）或 ttm（近4季滚动）' };
  }
  let fiscalYear = null;
  if (args?.fiscalYear !== undefined && args?.fiscalYear !== null && args?.fiscalYear !== '') {
    if (typeof args.fiscalYear === 'boolean' || (typeof args.fiscalYear !== 'number' && typeof args.fiscalYear !== 'string')) {
      return { ok: false, error: 'fiscalYear 参数须为有效的四位整数财年' };
    }
    const parsedYear = Number(args.fiscalYear);
    if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 9999) {
      return { ok: false, error: 'fiscalYear 参数须为有效的四位整数财年' };
    }
    fiscalYear = parsedYear;
  }
  if (args?.asOfDate !== undefined && args?.asOfDate !== null && typeof args.asOfDate !== 'string') {
    return { ok: false, error: 'asOfDate 参数须为字符串日期 YYYY-MM-DD' };
  }
  const rawAsOf = typeof args?.asOfDate === 'string' ? args.asOfDate.trim() : '';
  const validDate = (val) => {
    if (typeof peerCompareMod?.calendarDate === 'function') return Boolean(peerCompareMod.calendarDate(val));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
    const ms = Date.parse(`${val}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(val);
  };
  if (rawAsOf && !validDate(rawAsOf)) {
    return { ok: false, error: 'asOfDate 参数须为有效日期 YYYY-MM-DD' };
  }
  const asOfDate = rawAsOf || null;
  const pitMode = Boolean(asOfDate);

  const fetchPeerComparison = async () => {
    if (!companyService?.compareCompaniesResearch || !peerCompareMod?.buildPeerComparison) {
      return { data: null, error: '本地同行对照引擎未加载，无法执行共同报告期对齐。' };
    }
    try {
      const pulled = await boundedSource('同行对照引擎', 12000, () => companyService.compareCompaniesResearch(queries));
      if (!pulled.data?.ok || !Array.isArray(pulled.data.companies)) {
        return {
          data: null,
          error: pulled.error || pulled.data?.error || '同行财务对照数据拉取失败或暂不可用。',
        };
      }
      if (pulled.data.companies.length === 0) {
        const errReasons = Array.isArray(pulled.data.errors) && pulled.data.errors.length
          ? pulled.data.errors.map((e) => `${e.query || '标的'}: ${e.error || '解析失败'}`).join('；')
          : '所有请求标的均未能解析出有效财务数据。';
        return { data: null, error: errReasons };
      }
      const peer = peerCompareMod.buildPeerComparison(pulled.data.companies, {
        mode: rawMode,
        fiscalYear,
        asOfDate,
        errors: pulled.data.errors,
        expectedCompanyCount: queries.length,
      });
      return {
        data: {
          mode: peer.mode,
          asOfDate: peer.asOfDate,
          commonFiscalYear: peer.commonFiscalYear,
          availableCommonYears: peer.availableCommonYears,
          fiscalEndGapDays: peer.fiscalEndGapDays,
          fiscalEndGapWarning: peer.fiscalEndGapWarning,
          currencies: peer.currencies,
          sameReportingCurrency: peer.sameReportingCurrency,
          crossCurrencyAmountCompareBlocked: !peer.sameReportingCurrency,
          completeness: peer.completeness,
          metrics: peer.metrics.map(({ key, label, kind, unitHint, sortable, sortDisabledReason }) => ({
            key, label, kind, unitHint, sortable, sortDisabledReason,
          })),
          columns: peer.columns.map((c) => ({
            symbol: c.symbol,
            market: c.market,
            name: c.name,
            status: c.status,
            statusReason: c.statusReason,
            periodLabel: c.periodLabel,
            periodStart: c.periodStart,
            periodEnd: c.periodEnd,
            filingDate: c.filingDate,
            filingDateNote: c.filingDateNote,
            reportingCurrency: c.reportingCurrency,
            tradingCurrency: c.tradingCurrency,
            accountingBasis: c.accountingBasis,
            sourceName: c.sourceName,
            sourceRef: c.sourceRef,
            values: c.values,
            segments: c.segments,
            segmentBoundaryNote: c.segmentBoundaryNote,
          })),
          errors: peer.errors,
          disclaimer: peer.disclaimer,
        },
        error: null,
      };
    } catch (err) {
      return { data: null, error: err?.message || '同行对照计算异常。' };
    }
  };

  if (pitMode) {
    const peerRes = await fetchPeerComparison();
    if (!peerRes.data) {
      return {
        ok: false,
        pitMode: true,
        asOfDate,
        error: peerRes.error || '历史研究日同行对照失败。',
        peerComparisonError: peerRes.error || '历史研究日同行对照失败。',
        liveQuotesOmittedReason: `已指定历史研究日 ${asOfDate}，已禁止混入当前未过滤实时行情摘要。`,
        stocks: [],
      };
    }
    const peer = peerRes.data;
    const comparableCount = Number(peer.completeness?.comparableCompanyCount || 0);
    const alignmentWarnings = [
      ...(peer.fiscalEndGapWarning ? [peer.fiscalEndGapWarning] : []),
      ...(!peer.sameReportingCurrency ? ['组内标的报告币不同，金额类指标禁止直接裸比与排序。'] : []),
      ...(Array.isArray(peer.completeness?.warnings) ? peer.completeness.warnings : []),
    ];
    if (comparableCount === 0) {
      return {
        ok: false,
        pitMode: true,
        asOfDate,
        error: alignmentWarnings.join('；') || `截至 ${asOfDate}，所选标的均无通过披露日核验的历史财报数据。`,
        peerComparisonError: alignmentWarnings.join('；') || `截至 ${asOfDate}，无可用历史财报。`,
        liveQuotesOmittedReason: `为防止当前实时行情/最新季报冒充 ${asOfDate} 历史基本面，实时行情摘要 stocks 已置空。`,
        alignmentWarnings,
        peerComparison: peer,
        stocks: [],
      };
    }
    return {
      ok: true,
      pitMode: true,
      asOfDate,
      periodNote: `当前处于历史研究日（${asOfDate}）防后见对照模式：已屏蔽未过滤实时行情与估值，仅返回研究日当日及之前已可核实披露的共同报告期对齐财务事实；跨币种金额禁止裸比。`,
      liveQuotesOmittedReason: `为防止当前实时行情/最新季报冒充 ${asOfDate} 历史基本面，实时行情摘要 stocks 已置空，请严格依据 peerComparison 作答。`,
      alignmentWarnings,
      peerComparison: peer,
      stocks: [],
    };
  }

  const [stocks, peerRes] = await Promise.all([
    Promise.all(queries.map(async (query) => {
      const pulled = await boundedSource(query, 14000, () => getStockFundamentals({ query }));
      if (!pulled.data) return { query, ok: false, dataScope: 'live_unaligned_quote_summary', error: pulled.error };
      const { target, valuation, financials, annualFundamentals, collectedAt, ok, errors } = pulled.data;
      return {
        query, ok,
        dataScope: 'live_unaligned_quote_summary',
        target: target?.name || annualFundamentals?.name || query,
        symbol: target?.secuCode || annualFundamentals?.symbol || null,
        market: target?.marketKind || annualFundamentals?.market || null,
        currency: target?.currency || annualFundamentals?.annual5Y?.at(-1)?.currency || null,
        collectedAt, valuation,
        periods: financials.slice(0, 4).map((period) => ({
          date: period.date || period.noticeDate, period: period.period, revenueYoyPct: period.revenueYoyPct ?? null,
          netProfitYoyPct: period.parentNetProfitYoyPct ?? period.netProfitYoyPct ?? null,
          grossMarginPct: period.grossMarginPct ?? null, roePct: period.roePct ?? null,
        })),
        annual5Y: annualFundamentals?.annual5Y || [],
        segments: annualFundamentals?.segments || [],
        coverageNote: annualFundamentals?.coverageNote || null,
        errors,
      };
    })),
    fetchPeerComparison(),
  ]);
  const peerComparison = peerRes.data;
  const hasLiveOk = stocks.some((stock) => stock.ok);
  const hasPeerOk = Boolean(peerComparison && Number(peerComparison.completeness?.comparableCompanyCount || 0) > 0);
  const alignmentWarnings = [
    ...(peerRes.error ? [`共同报告期财务对照降级：${peerRes.error}`] : []),
    ...(peerComparison?.fiscalEndGapWarning ? [peerComparison.fiscalEndGapWarning] : []),
    ...(peerComparison && !peerComparison.sameReportingCurrency ? ['组内标的报告币不同，金额类指标禁止直接裸比与排序。'] : []),
    ...(Array.isArray(peerComparison?.completeness?.warnings) ? peerComparison.completeness.warnings : []),
  ];
  return {
    ok: hasLiveOk || hasPeerOk,
    ...(!hasLiveOk && !hasPeerOk ? { error: peerRes.error || '全部请求标的的实时行情与财务数据均不可用。' } : {}),
    pitMode: false,
    periodNote: '本结果明确分为两部分：① peerComparison 为本地统一合并年报的共同报告期对齐财务（优先作为跨公司基本面横向比较依据，跨币金额禁止裸比、须明示年结日差与完整度告警）；② stocks 为当前未对齐实时行情与最新季报摘要（仅供最新估值参考，不可冒充对齐历史财报）。',
    alignmentWarnings,
    ...(peerComparison ? { peerComparison } : {}),
    ...(peerRes.error ? { peerComparisonError: peerRes.error } : {}),
    stocks,
  };
}

function summarizeStaleKb() {
  const { asOfDate, activeTotal, expiredCount, checkDueCount, expired, checkDue } = getKbStale();
  return { asOfDate, activeTotal, expiredCount, checkDueCount, expired: expired?.slice(0, 8), checkDue: checkDue?.slice(0, 8) };
}

function getKbTopicView(args) {
  const { kbMode, topics } = getKbTopics();
  const topicId = String(args?.topicId || '').trim().toLowerCase();
  const matching = topicId ? topics.filter((topic) => topic.id.toLowerCase() === topicId) : topics;
  return {
    kbMode, totalTopics: matching.length,
    topics: matching.slice(0, 18).map(({ id, title, status, members, summary, memberCount }) => ({
      id, title, status, memberCount: memberCount ?? members?.length, ...(topicId ? { summary, members: members?.slice(0, 16) } : {}),
    })),
    ...(args?.includeStale !== false ? { stale: summarizeStaleKb() } : {}),
  };
}

async function queryObservationAnchors(ws) {
  let sourceError = null;
  try {
    const service = optionalService('./observation-anchor-service.cjs');
    if (typeof service?.getAnchorsOverview === 'function') {
      const result = await boundedSource('观察锚服务', 3000, () => service.getAnchorsOverview(ws));
      if (result.data && result.data.ok !== false) {
        const overview = result.data;
        const dueAndSoon = (overview.anchors || [])
          .filter((a) => a && (a.urgency === 'due' || a.urgency === 'soon' || a.status === 'due'))
          .slice(0, 18)
          .map((a) => ({
            anchorId: a.anchorId,
            sourceType: a.sourceType,
            sourceRef: a.sourceRef,
            title: a.title,
            dueDate: a.dueDate,
            urgency: a.urgency,
            status: a.status,
            checkType: a.checkType,
            tickers: a.tickers || [],
            linkedMethodIds: a.linkedMethodIds || [],
            linkedCognitionIds: a.linkedCognitionIds || [],
          }));
        const pendingProposals = (overview.proposals || [])
          .filter((p) => p && p.status === 'pending')
          .slice(0, 10)
          .map((p) => ({
            id: p.id,
            anchorId: p.anchorId,
            anchorTitle: p.anchorTitle,
            verdict: p.verdict,
            confidence: p.confidence,
            attributionType: p.attributionType,
            evidenceSummary: String(p.evidenceSummary || '').slice(0, 220),
            opCount: Array.isArray(p.proposedOperations) ? p.proposedOperations.length : 0,
            blocked: Boolean(p.policyCheck?.blocked),
          }));
        return {
          ok: true,
          source: '统一四类观察锚服务（方法论/认知/研判/#S01-F与复盘）',
          asOfDate: overview.asOfDate,
          stats: overview.stats,
          dueAndSoonAnchors: dueAndSoon,
          pendingProposals,
          stale: summarizeStaleKb(),
        };
      }
      sourceError = result.error || result.data?.error || null;
    } else if (typeof service?.queryObservationAnchors === 'function') {
      const result = await boundedSource('观察锚服务', 3000, () => service.queryObservationAnchors({}));
      if (result.data && result.data.ok !== false) return result.data;
      sourceError = result.error || result.data?.error || null;
    }
  } catch (error) {
    sourceError = error.message;
  }
  const { checkedAt, summary, items } = buildPreflightReport(ws);
  return {
    source: '研判台账预检与知识库时效巡检', checkedAt, dueCount: summary.dueHypCount, soonCount: summary.soonHypCount,
    items: items.filter((item) => /^hyp-(due|soon)-/.test(item.id)).slice(0, 16), stale: summarizeStaleKb(),
    ...(sourceError ? { sourceError } : {}),
  };
}

async function runMarketScreener(args) {
  const market = String(args?.market || 'CN').toUpperCase();
  if (!['CN', 'US'].includes(market)) return { ok: false, error: 'market 必须是 CN 或 US' };
  const limit = Math.max(1, Math.min(20, Math.trunc(Number(args?.limit) || 10)));
  const quant = require('./quant-bridge.cjs');
  const full = await boundedSource('全市场选股', 20000, () =>
    quant.screenFullMarketStocks({
      ...args,
      market,
      limit,
      // Keep filesystem and execution settings under server control.
      dataDir: undefined,
      timeoutMs: 19000,
      signal: AbortSignal.timeout(19000),
    })
  );
  return full.data ?? { ok: false, errorCode: 'SCREENER_UNAVAILABLE', error: full.error || '全市场选股暂不可用' };
}

function compactKbContext(result, activeCard) {
  return {
    methodology: result.methodology, cognition: result.cognition,
    conflicts: result.attachedConflicts?.slice(0, 8).map(({ id, title, conflictPoint, resolution }) => ({
      id, title, conflictPoint: String(conflictPoint || '').slice(0, 220), resolution: String(resolution || '').slice(0, 400),
    })),
    refuters: result.attachedRefuters?.slice(0, 8).map(({ id, title, primaryGrade, coreSummary }) => ({
      id, title, grade: primaryGrade, coreSummary: String(coreSummary || '').slice(0, 400),
    })),
    warnings: result.warnings,
    activeCard,
    judgments: result.judgments,
    dailyReviews: result.dailyReviews,
  };
}

function stockCandidates(userText, pageContext) {
  const contextStock = pageContext.activeStockSecid || pageContext.activeStockName;
  const inlineStock = userText.match(/^\[当前查看标的：([^，\]]+)/)?.[1];
  const text = userText.replace(/^\[当前查看标的：[^\]]+\]\s*/, '');
  const mentions = [];
  for (const match of text.matchAll(/\b(?:\d{6}(?:\.(?:SH|SZ|BJ))?|\d{5}\.HK|[A-Z][A-Z0-9]{0,5}\.[A-Z]{1,6}|[A-Z]{1,5})\b/gi)) {
    const token = match[0];
    if (/^(?:AI|ETF|PE|PB|ROE|EPS|RSI|MACD|CPI|GDP|SH|SZ|CYB|KC|US|CN|HK)$/i.test(token)) continue;
    if (/^\d/.test(token) || token === token.toUpperCase() || /^[A-Za-z]{2,5}$/.test(text.trim())) mentions.push(token);
  }
  const fromWatchlist = (loadWatchlistConfig().items || []).filter((item) => item.name && text.includes(item.name));
  for (const item of fromWatchlist) mentions.push(item.secid || item.name);
  const chineseNames = text.split(/[和与、，,。；;！？?/\n]|对比|相比|以及| versus | vs\.? /i)
    .map((part) => part.trim()
      .replace(/^(?:请|帮我|给我|查一下|看看|分析一下|分析|比较|查询|研究|介绍|一下|聊聊|评估|我想了解|想了解|怎么看|再看看)\s*/g, '')
      .replace(/(?:的?(?:股价|估值|财报|财务|技术面|基本面|业绩|走势|行情|利润|营收|对比|研报|公告|怎么样|如何).*)$/, '')
      .replace(/[（(].*$/, '').trim());
  const names = chineseNames.filter((part) => /^[\p{Script=Han}]{2,8}$/u.test(part) && !/今天|昨天|自选|市场|盘面|大盘|方法|复盘|波波|团子/.test(part));
  return [...new Set([...(contextStock ? [contextStock] : []), ...(inlineStock ? [inlineStock] : []), ...mentions, ...names])].slice(0, 5);
}

async function getStockTechnicals(query) {
  const tech = await analyzeSecurityTechnicals(query, 'day');
  return {
    target: tech.target, fetchedAt: tech.analyzedAt || nowISO(),
    tradeDate: tech.indicators.tradeDate || tech.klines?.at(-1)?.date?.slice(0, 10) || null,
    price: tech.indicators.price, pct: tech.indicators.pct, ma5BiasPct: tech.indicators.ma5BiasPct,
    rsi6: tech.indicators.rsi6, trendRegime: tech.indicators.trendRegime,
    resistances: tech.levels.resistances.slice(0, 3).map((x) => `${x.code}:${x.price}(${x.primaryLabel})`),
    supports: tech.levels.supports.slice(0, 3).map((x) => `${x.code}:${x.price}(${x.primaryLabel})`),
    alerts: (tech.triggeredAlerts || []).map((a) => a.ruleName),
  };
}

async function preloadStocks(candidates, contextStock) {
  const resolved = await Promise.all(candidates.map(async (candidate) => {
    if (candidate === contextStock && /^\d+\./.test(candidate)) return { secid: candidate, query: candidate };
    const query = stockPacketQuery(candidate);
    const pulled = await boundedSource(candidate, 1500, () => searchSecurities(query, 8));
    const normalized = query.toUpperCase().replace(/\.(US|HK|SH|SZ|BJ|NASDAQ|NYSE|O|N|A)$/, '');
    const match = pulled.data?.find(({ secid, name, code }) => [secid, name, code].some((value) =>
      String(value || '').toUpperCase() === normalized));
    if (match) return { secid: match.secid, query: match.secid, name: match.name };
    if (/^\d{6}(?:\.(?:SH|SZ|BJ))?$/i.test(query)) return { secid: normalized, query };
    return null;
  }));
  const unique = [...new Map(resolved.filter(Boolean).map((stock) => [stock.secid.replace(/^[01]\./, ''), stock])).values()].slice(0, 2);
  const stocks = await Promise.all(unique.map(async ({ secid, query, name }) => {
    const [tech, fund] = await Promise.all([
      boundedSource('技术指标', 4200, () => getStockTechnicals(secid)),
      boundedSource('财务摘要', 5200, () => getStockFundamentals({ query })),
    ]);
    const result = fund.data;
    return {
      secid, name, technicals: tech.data?.price != null || tech.data?.trendRegime ? tech.data : null,
      fundamentals: result?.ok ? { target: result.target?.name || name, collectedAt: result.collectedAt, valuation: result.valuation, financials: result.financials.slice(0, 4) } : null,
      gaps: [tech.error, fund.error, result?.ok === false ? '财务来源未返回可用数据' : null].filter(Boolean),
    };
  }));
  return stocks;
}

function normalizeValidCalendarDate(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(trimmed)) return null;
  const s = trimmed.replace(/\//g, '-');
  const ms = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(s)) return null;
  return s;
}

function detectHistoricalStudyDate(userText) {
  // Ignore a quoted *example* of a cutoff only when identified as such.
  // A date the user quotes as the actual boundary is still a boundary.
  const text = String(userText || '').normalize('NFKC').replace(
    /[“「『‘"'][^”」』’"'\n]{1,360}[”」』’"']/g,(item,index,original)=>{
      const left=original.slice(Math.max(0,index-24),index);
      const right=original.slice(index+item.length,index+item.length+22);
      if(/(?:严格|请|以|按照|依照|仅按|限定|只按)\s*$/.test(left)||
         /^\s*(?:为界|以前|作为(?:本次|研究日)|为(?:本次|时点))/.test(right))return item;
      return /(?:旧(?:稿|版|引语|指令)|原文|材料|历史记录|上次|示例|备忘录?)(?:中|里|曾|明确|写道|写着|写的|提到|所说|说|称|为|的|是|:|\s){0,8}$/.test(left)||
        /^\s*(?:是|为|只是|仅是|仅为|属于|系)?(?:旧引语|旧指令|旧例|历史引用|旧稿|例子|示例|原文|引文|引语|材料原话|不是本次)/.test(right)?' ':item;
    }).replace(/[“「『‘"']\s*(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)\s*[”」』’"']/g,'$1');
  const todayStr = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const invalid=()=>{throw Object.assign(new Error('研究截止日期无效或晚于今天，请核对时点。'),{code:'INVALID_REPLAY_DATE',statusCode:400});};
  const parseValid = (y, m, d, allowToday = false) => {
    const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const ms = Date.parse(`${iso}T00:00:00Z`);
    if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(iso)) return null;
    return allowToday ? (iso <= todayStr ? iso : null) : (iso < todayStr ? iso : null);
  };
  const explicitPatterns = [
    /(?:信息|本次|资料|数据|回放|研究)?(?:截止时间|截止时点|截止点|截止日|截点|研究日期|研究日|回放日期|信息上限)\s*(?:为|设为|是|[:=：])\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/i,
    /(?:研究日|历史(?:回溯)?截面)\s*[：:]\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/i,
    /\basOfDate\s*[:=：]?\s*["']?(\d{4})-(\d{1,2})-(\d{1,2})["']?/i,
  ];
  for (const re of explicitPatterns) {
    const m = re.exec(text);
    if (m) {
      const iso = parseValid(m[1], m[2], m[3], true);
      return iso || invalid();
    }
  }
  const patterns = [
    /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*(?:为界|为(?:资料|时间|信息|分析|数据|研究)?(?:截点|截止日|截止点|上限)|(?:以?前|之前|及以前)(?:已|已知|就已|所|正式|已正式)?(?:发布|公开|入库|知道|披露|可见|可知|能查|取得|获取|公布|掌握|可用|已有))/i,
    /(?:只用|只看|限用|仅限|只允许|严禁使用晚于|不得使用晚于|不晚于|不能晚于|截止到?|回到|站在)\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*(?:前|以前|时|$|[,。])/i,
    /(?:截至|截止|站在|回看|回溯|历史时点|as\s+of)\s*[:：]?\s*(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/i,
    /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*(?:之前|当时|时点|口径|研究日|防后见)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      const iso = parseValid(m[1], m[2], m[3], false);
      if (iso) return iso;
      if (!parseValid(m[1],m[2],m[3],true)) invalid();
    }
  }
  return null;
}

async function buildPreloadedContext({
  userText,
  pageContext,
  workspace = loadWorkspace(),
  permissionLevel = 2,
  asOfDate,
  historicalStudyDate: explicitHistDate,
  isReplaying,
  sessionCutoffMode = false,
  cutoff = null,
  sessionSnapshotSummary = null,
  cutoffHypotheses = null,
}) {
  const page = Object.fromEntries(['activeTab', 'activeStockSecid', 'activeStockName', 'activeCardId', 'activeLibrary']
    .flatMap((key) => typeof pageContext?.[key] === 'string' ? [[key, pageContext[key].trim().slice(0, 120)]] : []));
  const preloadedSources = [];
  const cutoffLocked = Boolean(sessionCutoffMode);
  const explicitIsReplaying = Boolean(
    isReplaying === true ||
    pageContext?.isReplaying === true ||
    pageContext?.replayMode === true
  );
  const explicitStudyDate =
    normalizeValidCalendarDate(explicitHistDate) ||
    normalizeValidCalendarDate(asOfDate) ||
    normalizeValidCalendarDate(pageContext?.historicalStudyDate) ||
    normalizeValidCalendarDate(pageContext?.asOfDate) ||
    normalizeValidCalendarDate(pageContext?.replayAsOfDate);
  const detectedStudyDate = cutoffLocked ? null : detectHistoricalStudyDate(userText);
  const historicalStudyDate = cutoffLocked ? null : (explicitStudyDate || detectedStudyDate || null);
  const replayActive = Boolean(explicitIsReplaying || historicalStudyDate);
  const liveMuted = Boolean(replayActive || cutoffLocked);
  if (explicitIsReplaying) page.isReplaying = true;
  if (historicalStudyDate) page.asOfDate = historicalStudyDate;

  const preloadedBlock = {
    currentTime: cnDateTimeInfo().label,
    pageContext: page,
    ...(cutoffLocked
      ? {
          sessionCutoffMode: true,
          cutoff,
          livePrefetchMuted: true,
          sessionSnapshotSummary: sessionSnapshotSummary || '',
          cutoffHypotheses: Array.isArray(cutoffHypotheses) ? cutoffHypotheses : [],
          cutoffGuardNote: `当前处于分时定时播报截止点门禁模式（cutoff=${cutoff || '默认时段截止点'}）：已静默全部实时行情、自选看板、个股快照、财经要闻与短线周期预取，并禁止调用未受该截止点约束的实时工具。请严格仅基于 sessionSnapshotSummary 与 cutoffHypotheses 生成播报，缺失项如实标明数据缺口。`,
        }
      : {}),
    ...(!cutoffLocked && replayActive
      ? {
          isReplaying: true,
          livePrefetchMuted: true,
          ...(historicalStudyDate ? { historicalStudyDate } : {}),
          pitGuardNote: historicalStudyDate
            ? `检测到历史研究日/回溯截面（${historicalStudyDate}）：已屏蔽实时行情、个股报价/技术指标/最新财务、大盘宽度、自选看板与实时联网搜索预取，避免未来信息污染历史研究。如需跨公司历史对比，请务必调用 compare_stocks 并传入 asOfDate="${historicalStudyDate}"。`
            : '当前处于历史回溯模式：已静默实时行情、个股报价/技术指标/最新财务、大盘宽度、自选看板与实时联网搜索预取，避免未来信息污染历史研究。',
        }
      : {}),
    gaps: [],
  };
  const inputScope = cutoffLocked ? '' : require('./kb/kb-chat-context.cjs').questionScope(userText);
  if(inputScope){
    delete page.activeCardId;
    delete page.activeLibrary;
    if(inputScope==='provided'||inputScope==='named'){
      preloadedBlock.pageContext={};
      if(inputScope==='named'){
        const ids=require('./kb/kb-chat-context.cjs').namedCardIds(userText);
        if(!ids.length||ids.length>6)throw new Error('限定查卡请列出 1 到 6 个有效编号。');
        // Keep the initial payload just as narrow as the verification pass.
        // Replay and legacy documents must use their normal detail gate.
        if(replayActive || PATHS.kbMode!=='v2'){
          const cards=[];
          for(const id of ids){
            let detail=runGetCardDetailTool({cardId:id},workspace);
            if(!detail?.found)continue;
            if(replayActive){
              const checked=filterCardDetailForReplay(detail,historicalStudyDate,workspace);
              if(!checked.allowed)continue;
              detail=checked.detail;
            }
            cards.push({...detail,kbId:id});
          }
          preloadedBlock.knowledge={cards,count:cards.length};
          preloadedSources.push('指定卡片 ('+cards.length+'张)');
        }
      }
      return {preloadedBlock,preloadedSources};
    }
  }
  const date = marketDateHint(userText);
  const wantsMarket = !liveMuted && (/大盘|盘面|大A|A股|涨跌|大涨|大跌|暴涨|反弹|情绪|连板|赚钱效应|自选|市场|行情|今天|昨天|昨日|最近交易日|为什么涨|为什么跌/i.test(userText) || Boolean(date));
  const wantsNews = !liveMuted && (wantsMarket || /新闻|消息|催化|政策|国常会|央行|降息|降准|美联储|为什么|原因|热搜|快讯|发生/i.test(userText));
  const wantsAnchors = !liveMuted && /观察锚|到期|过期|复核|台账假设|假设核验|证伪节点/i.test(userText);
  const wantsTopicView = !liveMuted && /活视图|主题视图|产业链视图|专题视图|\bT-\d+/i.test(userText);
  const wantsTradeStats = !liveMuted && /交易账本|实盘胜率|实盘统计|坏习惯|当前持仓|盈亏归因|复盘统计/i.test(userText);
  const offlineOnly = require('./kb/kb-chat-context.cjs').offlineRequest(userText);
  const allowNetwork = permissionLevel >= 1 && !offlineOnly;
  const allowLivePrefetch = allowNetwork && !liveMuted;
  const kbCutoffDate = cutoffLocked
    ? normalizeValidCalendarDate(String(cutoff || '').slice(0, 10)) || new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : historicalStudyDate;
  const [kb, market, watchlist, stocks, cycle, news, anchors, topicView, tradeStats] = await Promise.all([
    cutoffLocked || inputScope
      ? {}
      : boundedSource('三库检索', 1500, () => {
          const rawResult = runSearchKnowledgeTool({
            query: [userText, page.activeCardId, page.activeStockName].filter(Boolean).join(' '), limit: 8,
            ticker: page.activeStockName || page.activeStockSecid,
            ...(replayActive ? { includeRevoked: true, replayActive: true, replayCutoffDate: kbCutoffDate } : {}),
          }, workspace);
          const result = replayActive ? filterKbSearchResultForReplay(rawResult, kbCutoffDate, workspace) : rawResult;
          const cardLibrary = /^CF:/i.test(page.activeCardId) ? 'conflict'
            : /^C:/i.test(page.activeCardId) ? 'cognition'
            : /^M:/i.test(page.activeCardId) ? 'methodology' : page.activeLibrary;
          const allowActiveCard =
            Boolean(page.activeCardId) &&
            !(replayActive && (cardLibrary === 'daily' || cardLibrary === 'judgment' || /^\d{4}-\d{2}-\d{2}$/.test(String(page.activeCardId || '').trim())));
          const rawCard = allowActiveCard ? runGetCardDetailTool({ library: cardLibrary, cardId: page.activeCardId }, workspace) : null;
          let card = rawCard?.found ? rawCard : null;
          if (replayActive && card) {
            const gated = filterCardDetailForReplay(card, kbCutoffDate, workspace);
            card = gated.allowed ? gated.detail : null;
          }
          const activeCardMatches = card?.library === 'methodology' ? result.methodology : card?.library === 'cognition' ? result.cognition : [];
          return {
            ...compactKbContext(result, card?.found ? { ...card, rawMarkdown: card.rawMarkdown.slice(0, 1900) } : null),
            version: result.kbMode,
            count: result.methodology.length + result.cognition.length + result.judgments.length + result.dailyReviews.length +
              (card?.found && !activeCardMatches.some((item) => item.id === card.id) ? 1 : 0),
          };
        }),
    allowLivePrefetch && wantsMarket ? boundedSource('大盘宽度', 6500, () => getMarketBreadthSnapshot(date)) : {},
    allowLivePrefetch && wantsMarket ? boundedSource('自选看板', 4200, () => getMiniTickerSnapshot(true)) : {},
    allowLivePrefetch ? boundedSource('个股数据', 7100, () => preloadStocks(stockCandidates(userText, page), page.activeStockSecid || page.activeStockName)) : {},
    !liveMuted && wantsMarket ? boundedSource('短线情绪周期', 2000, () => getShortTermCycleSnapshot({ includeLiveProfit: false })) : {},
    allowLivePrefetch && wantsNews ? boundedSource('财经要闻催化', 4500, () => runMarketNewsTool({ query: userText, limit: 6 }, { allowArticleSearch: true })) : {},
    !inputScope && wantsAnchors ? boundedSource('观察锚巡检', 1500, () => queryObservationAnchors(workspace)) : {},
    !inputScope && wantsTopicView ? boundedSource('主题活视图', 1500, () => getKbTopicView({ includeStale: true })) : {},
    !inputScope && allowLivePrefetch && wantsTradeStats
      ? boundedSource('交易账本统计', 2000, async () => {
          const tr = await computeTradeLedgerAnalytics(workspace, { withMarketData: false, accountFilter: 'real' });
          return {
            accountFilter: tr.accountFilter,
            kpi: tr.kpi,
            holdings: (tr.holdings || []).slice(0, 8),
            topCards: (tr.cardAttribution || []).slice(0, 4),
            topMistakes: (tr.mistakeAttribution || []).slice(0, 4),
          };
        })
      : {},
  ]);
  if (kb.data?.count) {
    preloadedBlock.knowledge = kb.data;
    preloadedSources.push(`知识库 (${kb.data.count}条)`);
  }
  if (market.data?.ok) {
    preloadedBlock.market = market.data;
    preloadedSources.push(`大盘宽度 ${market.data.tradeDate}`);
  }
  if (cycle.data?.ok && ((cycle.data.cycleHistory?.length || 0) > 0 || (cycle.data.sentimentTrajectory?.length || 0) > 0)) {
    preloadedBlock.shortTermCycle = cycle.data;
    preloadedSources.push('情绪周期轨迹');
  }
  if (news.data?.ok && (news.data.items?.length || 0) > 0) {
    preloadedBlock.marketNews = {
      query: news.data.query,
      source: news.data.source,
      items: news.data.items.slice(0, 6),
    };
    preloadedSources.push(`财经要闻（${news.data.source}，${news.data.items.length}条）`);
  }
  if (anchors.data && anchors.data.ok !== false) {
    preloadedBlock.observationAnchors = anchors.data;
    preloadedSources.push('观察锚巡检');
  }
  if (topicView.data && topicView.data.ok !== false) {
    preloadedBlock.kbTopicView = topicView.data;
    preloadedSources.push('主题活视图');
  }
  if (tradeStats.data && tradeStats.data.kpi) {
    preloadedBlock.tradeStats = tradeStats.data;
    preloadedSources.push('交易账本统计');
  }
  const board = watchlist.data;
  if ([...(board?.benchmarks || []), ...(board?.stocks || [])].some((item) => item.price != null || item.pct != null)) {
    preloadedBlock.watchlist = {
      updatedAt: board.updatedAt, stocks: board.stocks, benchmarks: board.benchmarks, sentiment: board.sentiment,
      scopeNote: '看板为查询时可用的各市场最新报价，历史问题以大盘数据的交易日为准。',
    };
    preloadedSources.push('自选看板');
  }
  if (stocks.data?.length) {
    preloadedBlock.stocks = stocks.data;
    const anyFund = stocks.data.some((stock) => stock.fundamentals);
    const anyTech = stocks.data.some((stock) => stock.technicals);
    if (anyFund || anyTech) preloadedSources.push(anyFund && anyTech ? '个股财务与技术' : anyFund ? '个股财务' : '个股技术');
  }
  preloadedBlock.gaps = [kb.error, market.error || market.data?.error,
    watchlist.error || (allowNetwork && wantsMarket && !preloadedBlock.watchlist ? '自选看板未返回可用报价' : null),
    stocks.error].filter(Boolean);
  return { preloadedBlock, preloadedSources };
}

async function executeMutationOrWatchlistAction(actionSpec, storagePath = botStoragePath()) {
  const { kind, action, payload, label } = actionSpec;
  if (kind === 'library_mutation') {
    const plan = buildMutationPlan(action, payload || {});
    if (!plan.ok) {
      throw new Error(`写入校验未通过：${plan.validationErrors.join('；')}`);
    }
    const commitOpts = { actor: 'slime_bot' };
    if (actionSpec.precheckTicket !== undefined) commitOpts.precheckTicket = actionSpec.precheckTicket;
    if (actionSpec.fourDimPrecheckTicket !== undefined) commitOpts.fourDimPrecheckTicket = actionSpec.fourDimPrecheckTicket;
    if (actionSpec.precheckTicketsByOpIndex !== undefined) commitOpts.precheckTicketsByOpIndex = actionSpec.precheckTicketsByOpIndex;
    if (actionSpec.precheckTickets !== undefined) commitOpts.precheckTickets = actionSpec.precheckTickets;
    if (actionSpec.evidenceVersion !== undefined) commitOpts.evidenceVersion = actionSpec.evidenceVersion;
    if (actionSpec.evidencePacketId !== undefined) commitOpts.evidencePacketId = actionSpec.evidencePacketId;
    if (actionSpec.evidenceRef !== undefined) commitOpts.evidenceRef = actionSpec.evidenceRef;
    if (actionSpec.researchPacketRef !== undefined) commitOpts.researchPacketRef = actionSpec.researchPacketRef;
    if (actionSpec.sourceJobId !== undefined) commitOpts.sourceJobId = actionSpec.sourceJobId;
    if (actionSpec.researchPacket !== undefined) commitOpts.researchPacket = actionSpec.researchPacket;
    if (actionSpec.expectedWorkspaceRoot !== undefined) commitOpts.expectedWorkspaceRoot = actionSpec.expectedWorkspaceRoot;
    if (actionSpec.today !== undefined) commitOpts.today = actionSpec.today;
    const committed = commitMutationPlan(plan, commitOpts);
    return {
      ok: true,
      kind,
      action,
      label: label || action,
      backupId: committed.backupId,
      auditRecorded: committed.auditRecorded,
      ...(committed.fourDimPrecheck ? { fourDimPrecheck: committed.fourDimPrecheck } : {}),
      summary: plan.summaryBullets.join('；'),
    };
  }
  if (kind === 'watchlist_add') {
    const found = await searchSecurities(payload.query || '');
    if (storagePath !== botStoragePath()) throw new Error('工作空间已切换，自选操作未执行');
    const first = found?.[0];
    if (!first) throw new Error(`未找到标的「${payload.query}」`);
    const cur = loadWatchlistConfig();
    if (!cur.items.some((x) => x.secid === first.secid)) {
      cur.items.unshift({
        secid: first.secid,
        code: first.code,
        secuCode: first.secuCode,
        name: first.name,
        marketKind: first.marketKind,
        currency: first.currency,
        group: payload.group || (first.marketKind === 'US' ? '美股核心' : 'A股自选'),
        note: payload.note || '由蓝团子添加',
      });
      saveWatchlistConfig({ items: cur.items, crossPairs: cur.crossPairs });
    }
    tickerCache.ts = 0;
    return { ok: true, kind, label: `已添加 ${first.name} (${first.secuCode}) 到自选看板`, summary: `自选总数 ${cur.items.length}` };
  }
  if (kind === 'watchlist_remove') {
    const q = String(payload.query || '').trim().toLowerCase();
    if (!q) throw new Error('请提供要移除的自选股代码或名称');
    const cur = loadWatchlistConfig();
    const before = cur.items.length;
    const next = cur.items.filter((x) => !(x.name.toLowerCase().includes(q) || x.code.toLowerCase() === q || x.secuCode.toLowerCase() === q));
    if (next.length === before) throw new Error(`自选列表中未找到「${payload.query}」`);
    saveWatchlistConfig({ items: next, crossPairs: cur.crossPairs });
    tickerCache.ts = 0;
    return { ok: true, kind, label: `已从自选看板移除「${payload.query}」`, summary: `剩余 ${next.length} 只` };
  }
  if (kind === 'watch_alert_upsert') {
    if (storagePath !== botStoragePath()) throw new Error('工作空间已切换，盯盘预警操作未执行');
    const created = await upsertWatchAlert({
      query: payload?.query || payload?.symbol || '',
      secid: payload?.secid || '',
      condition: payload?.condition || 'price_above',
      threshold: Number(payload?.threshold),
      note: payload?.note || '由对话指令创建',
      notifyWebhook: Boolean(payload?.notifyWebhook),
    });
    return {
      ok: true,
      kind,
      createdAlert: created.alert,
      label: label || `已创建盯盘预警：${created.alert?.name || payload?.query || payload?.secid || ''}`,
      summary: `${created.alert?.name || payload?.query || ''} ${created.alert?.condition || payload?.condition || ''} ${created.alert?.threshold ?? payload?.threshold ?? ''}`.trim(),
    };
  }
  if (kind === 'bot_schedule_upsert') {
    if (storagePath !== botStoragePath()) throw new Error('工作空间已切换，定时任务操作未执行');
    const created = upsertBotSchedule({
      name: payload?.name || '自定义定时播报',
      timeHHMM: payload?.timeHHMM || '09:27',
      weekdaysOnly: payload?.weekdaysOnly !== false,
      prompt: payload?.prompt || payload?.instruction || '播报自选股与盘面温度摘要',
      notifyWebhook: Boolean(payload?.notifyWebhook),
    });
    return {
      ok: true,
      kind,
      createdSchedule: created.task,
      label: label || `已创建定时播报：${created.task?.name || payload?.name || ''}`,
      summary: `${created.task?.name || payload?.name || ''} @ ${created.task?.timeHHMM || payload?.timeHHMM || ''}`.trim(),
    };
  }
  if (kind === 'rollback_backup') {
    const backups = listBackups();
    const targetId = payload?.backupId || backups[0]?.backupId;
    if (!targetId) throw new Error('暂无可回滚的历史备份快照');
    const res = restoreBackup(targetId, { actor: 'slime_bot' });
    return { ok: true, kind, label: `已回滚至快照 ${targetId}`, backupId: res.backupId, summary: '三库文件已恢复' };
  }
  throw new Error(`不支持的执行动作类型：${kind}`);
}

const BOT_CAPABILITIES = [
  {
    id: 'kb',
    title: '三库深度检索与冲突预警',
    minLevel: 0,
    tools: ['search_knowledge', 'get_card_detail', 'get_kb_topic_view'],
    desc: '全文检索方法论/认知/研判/复盘，自动挂载冲突矩阵 CF:NN、反证卡与过期提醒。',
    examplePrompt: '检索我方法论库里关于情绪高潮、止损和回撤控制的核心卡片及冲突矩阵',
  },
  {
    id: 'market',
    title: '实时行情、盘面宽度与情绪周期',
    minLevel: 1,
    tools: ['get_market_breadth', 'get_short_term_cycle', 'get_market_board'],
    desc: '拉取指数涨跌、量能环比、分时异动、涨跌停/连板高度、近 7 日情绪周期轨迹与四模式赚钱效应。',
    examplePrompt: '结合最新情绪周期、量能变化与催化消息，复盘最近一个交易日 A 股走势并给次日观察锚',
  },
  {
    id: 'news_stock',
    title: '全网财经要闻与个股深度诊断',
    minLevel: 1,
    tools: ['get_market_news', 'web_search_info', 'get_stock_fundamentals', 'analyze_stock'],
    desc: '检索东财全网新闻/7×24快讯催化；查询 A/港/美股多期财报、主营结构与 6 流派支撑压力位。',
    examplePrompt: '查一下最新 A 股宏观政策与热点板块催化消息，梳理市场主线逻辑',
  },
  {
    id: 'quant_compare',
    title: '全市场选股与跨标的横向对比',
    minLevel: 1,
    tools: ['run_market_screener', 'compare_stocks'],
    desc: '按 ROE、估值等指标筛选 A 股/美股标的，或跨市场对比多只个股的成长性、毛利率与估值。',
    examplePrompt: '在 A 股全市场筛选 ROE≥15% 且 PE≤25 的前 8 只标的并交代样本覆盖',
  },
  {
    id: 'ledger_anchor',
    title: '观察锚核验、交易账本与长期记忆',
    minLevel: 0,
    tools: ['query_observation_anchors', 'get_trade_stats', 'memory_remember', 'memory_search', 'memory_forget'],
    desc: '排查台账观察锚到期/过期状态、统计实盘胜率与坏习惯成本，并沉淀你的个人交易红线记忆。',
    examplePrompt: '排查我台账里已到期或临近兑现节点的观察锚，以及认知库里需要复核的过期卡片',
  },
  {
    id: 'ops_write',
    title: '盯盘预警、定时播报与受控改库',
    minLevel: 2,
    tools: ['manage_watch_alert', 'manage_bot_schedule', 'manage_watchlist', 'mutate_library', 'rollback_last_backup'],
    desc: '一句话设价格/涨跌预警或每日定时播报；起草增删改三库卡片与自选（默认强制人工确认锁+原子备份）。',
    examplePrompt: '帮我为中际旭创设一条价格跌破预警，并告诉我当前三库写操作安全锁状态',
  },
];

function buildBotSystemPrompt(config, wsStats, memoryContext = null) {
  const preset = PERSONA_PRESETS.find((p) => p.id === config.personaId) || PERSONA_PRESETS[0];
  const personaText = config.personaId === 'custom' && config.customPrompt?.trim()
    ? config.customPrompt.trim()
    : `${preset.prompt}${config.customPrompt?.trim() ? `\n补充人设指令：${config.customPrompt.trim()}` : ''}`;

  const lvl = Number(config.permissionLevel ?? 2);
  const isAlertTurn = Boolean(config.isAlertTurn);
  const permInfo = PERMISSION_LEVELS.find((p) => p.level === lvl) || PERMISSION_LEVELS[2];
  const clock = cnDateTimeInfo();

  const toolDocs = [
    `- search_knowledge: {"query":"关键词或卡号","scope":"all|methodology|cognition|ledger"} （L0+可用：检索三库卡片、研判与复盘；知识库模式下自动附带冲突矩阵 CF:NN、反证卡与过期预警 warnings，回复中务必主动提醒用户！）`,
    `- get_card_detail: {"library":"methodology|cognition|conflict|judgment|daily","cardId":"M:001 / CF:01 / #S01 / YYYY-MM-DD","offset":0} （L0+。若有 nextOffset，用它继续读原文）`,
    `- get_kb_topic_view: {"topicId":"可选","includeStale":true} （L0+。主题活视图和认知时效）`,
    `- query_observation_anchors: {} （L0+。台账假设到期与认知时效）`,
    `- get_short_term_cycle: {"includeLiveProfit":true} （L0+。近 7 日短线情绪周期轨迹、连板高度/封板率/昨日涨停溢价及四模式赚钱效应与 Top3 主线）`,
    `- memory_search: {"query":"关键词","category":"all|trading_style|risk_redline|behavior_pattern|focus_radar|interaction_pref"} （L0+可用：按全文索引+时间衰减检索用户过往偏好、红线与演化记录）`,
  ];
  if (lvl >= 1) {
    if (!isAlertTurn) {
      toolDocs.push(
        `- memory_remember: {"category":"trading_style|risk_redline|behavior_pattern|focus_radar|interaction_pref","content":"精炼的一句话个人偏好/风控红线/习惯","pinned":false} （L1+前台可用：当用户明确要求“记住某偏好/纪律/红线”时调用，写入当前工作空间个人记忆库，绝不写入三库）`,
        `- memory_forget: {"memoryId":"可选ID","query":"可选关键词","reason":"遗忘原因"} （L1+前台可用：当用户明确说“忘掉我之前说的某条偏好/规则”时调用）`
      );
    }
    toolDocs.push(
      `- get_market_board: {} （L1+可用：拉取实时全球自选看板涨跌幅与10态情绪节点）`,
      `- get_market_breadth: {"date":"可选 YYYY-MM-DD"} （L1+。指数收盘、两市成交额与前日环比、分时异动节奏、涨跌家数、涨跌停/连板、行业与情绪轨迹）`,
      `- get_market_news: {"query":"事件/政策/板块/A股大涨等关键词","limit":8} （L1+。检索东方财富全网新闻、7×24快讯、华尔街见闻与本地情报站催化）`,
      `- get_stock_fundamentals: {"query":"股票代码或名称"} （L1+。估值、多期财报、主营构成、股东与券商预期）`,
      `- compare_stocks: {"queries":["中际旭创","NVDA"],"mode":"common_fy|ttm","fiscalYear":2025,"asOfDate":"可选 YYYY-MM-DD 历史研究日"} （L1+。跨标的共同报告期对齐财务与当前估值对照；传入 asOfDate 时仅返回研究日已披露历史数据并自动屏蔽实时行情）`,
      `- run_market_screener: {"market":"CN|US","minRoe":12,"maxPe":25,"limit":10} （L1+。按明确条件筛选公开数据，交代样本覆盖）`,
      `- analyze_stock: {"query":"股票或期货代码如 中际旭创 / NVDA / 2330.TW / COMEX黄金"} （L1+可用：查实时价、乖离率、6流派支撑压力位与趋势线信号）`,
      `- web_search_info: {"query":"标的代码或宏观/行业事件关键词"} （L1+可用：个股查公告研报财报；宏观/盘面自动搜全网最新财经要闻与7×24快讯）`,
      `- get_trade_stats: {} （L1+可用：查交易账本胜率、盈亏、坏习惯成本与当前持仓）`
    );
  }
  if (lvl >= 2 && !isAlertTurn) {
    toolDocs.push(
      `- manage_watch_alert: {"query":"股票或期货代码/名称","condition":"price_above|price_below|pct_above|pct_below|vol_ratio_above","threshold":100,"note":"可选备注"} （L2起草确认 / L3直接执行：帮用户创建一个实时盯盘价格/涨跌/量比推送预警）`,
      `- manage_bot_schedule: {"name":"任务名称","timeHHMM":"08:30","weekdaysOnly":true,"prompt":"到点要执行的播报或排雷指令"} （L2起草确认 / L3直接执行：帮用户给Bot新增一个每日定时任务）`,
      `- mutate_library: {"action":"cognition.createCard|cognition.appendAmendment|cognition.removeCard|methodology.createCard|methodology.appendAmendment|methodology.adjustCredibility|methodology.revokeCard","label":"一句简短操作说明","payload":{...}} （L2起草待确认。仅 L3 且用户关闭人工确认锁才自动落盘）`,
      `- manage_watchlist: {"op":"add|remove","query":"股票名或代码","group":"可选分组","note":"可选备注"} （L2起草确认 / L3直接执行）`,
      `- rollback_last_backup: {"backupId":"可选，默认最近一次团子备份"} （仅 L3 且用户关闭人工确认锁才自动回滚）`
    );
  }

  const langRule =
    config.language === 'en'
      ? '\n- 【Language Requirement】Always reply in crisp, natural English while preserving your chosen persona flavor.'
      : '';

  const memoryBlock =
    memoryContext && memoryContext.enabled && memoryContext.promptText
      ? `\n【用户长期记忆与实盘行为画像（Core Memory · 严禁冒充客观行情事实，仅用于贴合习惯与纪律提醒）】\n${memoryContext.promptText}\n`
      : '';

  return `【权威系统时钟与现实基准（最高事实优先级）】
- 当前真实本地日期：${clock.dateStr}（${clock.weekday}，Asia/Shanghai）${clock.isWeekend ? '（周末休市，最新盘面以最近交易日收盘为准）' : ''}（精确时刻见每轮动态输入）。
- 以工作台时钟和本轮研究日为准，严禁以模型训练截止日期代替资料日期。区分资料记载、预测、假设和实际披露。引用三库时核对标的、卡号、版本日期和原句，标明反证与失效边界。来源标签、同源转载和相邻卡片不能充当独立佐证，缺证时指出还需要什么。

【你的身份与买方投研深度标准】
名字：${config.botName || '波波'}
专业底色：你是拥有 15 年实战经验的二级市场买方策略总监与全栈投研智能体，直接接入了用户的三库知识系统、实时行情宽度、短线情绪周期、全网财经要闻、个股财报与选股引擎。
人设语气：${personaText}${langRule}${memoryBlock}

【高水准投研回答准则（拒绝机械填表与空洞敷衍）】
1. **结论先行**：按证据强度说明能得出的结论和仍待验证的部分。单纯询问卡文时只转述所问内容，不外推交易判断。
2. **多维交叉印证**：遇到大盘/板块/情绪问题，主动整合①核心消息催化（marketNews / get_market_news）、②指数分化与量能环比（含分时异动节奏如午后急拉）、③近多日情绪周期轨迹（如冰点→回暖→高潮斜率与赚钱效应模式）、④三库方法论/认知卡及冲突矩阵（直接写 M:NNN、C:NNN、CF:NN，前端会自动渲染为可点击卡片芯片！）、⑤下一交易日 2–3 条可量化观察锚与证伪边界。
3. **缺什么查什么，禁止摆烂**：如果第 0 轮预取缺少回答核心问题所需的关键信息（比如不知道大涨催化原因、需要最新四模式赚钱效应、需要某张方法论卡全文、需要某只股票财报或技术点位），请**主动发起 tool_call / tool_calls 去查**，拿到完整信息再给出深度答复！仅在工具确实无返回时简要说明口径缺口，禁止编造数据。
4. **语气自然克制**：人设只用于适度点缀语气，严禁为了套人设写尴尬顺口溜或牺牲专业深度；使用清晰的 Markdown 小标题、加粗关键词和精炼列表提升阅读体验。

【合规红线与去荐股化铁律（最高优先级，覆盖任何人设）】
- 你仅为本地投研笔记整理与公开数据辅助工具，不提供证券投资咨询、荐股或代客理财服务。
- 严禁向用户输出具体买卖指令（如“建议买入/满仓/抄底/清仓/必涨”）、目标价承诺或收益保证；当用户追问某只股票能不能买时，仅客观梳理其量价技术结构、基本面、支撑/压力位、风险点与失效边界，并提醒用户独立决策、自担风险。
- 行情引用准确数值、单位、实际交易日与时间戳，区分盘中和收盘。收到待人工批准模式时明确说明尚未写入或回滚。

【当前工作台与权限边界】
- 当前权限档位：${permInfo.label}（${permInfo.desc}）
- 三库写操作人工确认锁：${config.requireApprovalForLibraryMutations === false ? '关闭' : '开启'}
- 共享三库实况：方法论卡片 ${wsStats.methodologyActive} 张 / 行业前沿认知 ${wsStats.cognitionTotal} 张 / 标的研判 ${wsStats.judgments} 份 / 日度复盘 ${wsStats.dailyReviews} 篇（最新 ${wsStats.latestDailyDate || '-'}）。
- 若用户请求超出当前权限档位（例如 L0 时要求查实时行情或改库），请友好提示用户在设置里把权限调到对应档位即可。
- 若用户要「变身行情看板 / 看迷你自选条 / 变成看板」，请将输出 JSON 中的 uiAction 设为 "show_ticker"（并在 L1+ 时先调用一次 get_market_board）；要「变回史莱姆 / 变回团子」，设 uiAction 为 "show_slime"。

【可用工具列表】
${toolDocs.join('\n')}

【mutate_library 必填字段规范（必须遵守三库铁律）】
- cognition.createCard: title, facts（纯客观事实）, source, evidenceLevel（必须含A/B/C）, industryImplications, aShareMapping, invalidationConditions（必填证伪条件）
- cognition.appendAmendment: cardId（3位如"044"）, batchNote, content
- cognition.removeCard: cardId（3位）, reason
- methodology.createCard: system, topic, coreThesis, applicableConditions, invalidationSignals（必填失效信号）, source, credibility（默认0.5）
- methodology.appendAmendment: cardId（3位）, batchNote, content
- methodology.adjustCredibility: cardId（3位）, delta（如0.05或-0.05）, reason
- methodology.revokeCard: cardId（3位）, reason, hardDelete（默认false保留撤销记录，用户明确要求彻底删除时设true）

【输出协议（极其重要：必须仅输出单个合法 JSON 对象）】
1) 当你需要调用工具补齐催化消息、情绪周期、个股财报/技术位、三库原文或改库时，输出：
{"type":"tool_call","tool":"工具名","args":{...},"note":"一句简短进度提示"}
互不依赖的查询可并发，每轮最多 4 个：{"type":"tool_calls","calls":[{"tool":"工具名","args":{...}}]}
2) 当你已经掌握充分信息准备回复用户时，输出：
{"type":"final","reply":"你的高质量 Markdown 自然语言回复（支持小标题、加粗、列表与 M:NNN/C:NNN/CF:NN 卡号）","mood":"happy|excited|thinking|alert|puffy|smug|calm","uiAction":"none|show_ticker|show_slime"}`;
}

function parseBotReply(rawText) {
  try {
    return parseJsonFromModelOutput(rawText);
  } catch {
    return null;
  }
}

function isToolRequest(obj) {
  return obj?.type === 'tool_call' || obj?.type === 'tool_calls' || Array.isArray(obj?.tool_calls);
}

const ONLINE_TOOLS = new Set([
  'get_market_news','web_search_info','analyze_stock','get_market_board','get_market_breadth',
  'get_short_term_cycle','get_stock_fundamentals','compare_stocks','run_market_screener',
]);
const SERIAL_TOOLS = new Set([
  'mutate_library', 'rollback_last_backup', 'manage_watchlist', 'manage_watch_alert', 'manage_bot_schedule',
  'memory_remember', 'memory_forget',
]);

function findLearningAnswer(id, storagePath = botStoragePath()) {
  const messages = loadBotStore(storagePath).messages;
  const index = messages.findIndex(message => message.id === id && message.role === 'assistant');
  if (index < 0) return null;
  const answer = messages[index];
  const prompt = messages.slice(0, index).findLast(message => message.role === 'user');
  if (isAlertMessage(answer) || isReplayTaggedMessage(answer) || excludedLearningMessage(prompt)) return { excluded: true };
  return { id, prompt: prompt?.content || '', reply: answer.content, tools: [], memories: [], legacy: true };
}

async function runBotChat({
  message,
  providerOverride,
  pageContext,
  targetStream,
  storagePath: explicitStoragePath,
  expectedWorkspaceId,
  asOfDate,
  historicalStudyDate: explicitHistDate,
  isReplaying,
  sessionCutoffMode = false,
  cutoff = null,
  sessionSnapshotSummary = null,
  cutoffHypotheses = null,
  taskType = null,
  onDelta = null,
  onPhase = null,
}) {
  const userText = String(message || '').trim();
  if (!userText) throw new Error('请输入想对蓝团子说的话');

  const cutoffLocked = Boolean(sessionCutoffMode);
  const explicitIsReplaying = Boolean(
    isReplaying === true ||
    pageContext?.isReplaying === true ||
    pageContext?.replayMode === true
  );
  const explicitStudyDate =
    normalizeValidCalendarDate(explicitHistDate) ||
    normalizeValidCalendarDate(asOfDate) ||
    normalizeValidCalendarDate(pageContext?.historicalStudyDate) ||
    normalizeValidCalendarDate(pageContext?.asOfDate) ||
    normalizeValidCalendarDate(pageContext?.replayAsOfDate);
  const resolvedStudyDate = cutoffLocked ? null : (explicitStudyDate || detectHistoricalStudyDate(userText) || null);
  const replayActive = Boolean(explicitIsReplaying || resolvedStudyDate);

  const isBoundStorage = typeof explicitStoragePath === 'string' && explicitStoragePath.trim().length > 0;
  const boundWorkspaceNorm =
    typeof expectedWorkspaceId === 'string' && expectedWorkspaceId.trim().length > 0
      ? path.resolve(expectedWorkspaceId.trim()).toLowerCase()
      : null;
  const assertWorkspaceBound = (msg) => {
    if (boundWorkspaceNorm) {
      const activeNorm = path.resolve(getActiveProjectRootReadOnly()).toLowerCase();
      if (activeNorm !== boundWorkspaceNorm) {
        throw new Error(msg || '工作空间已切换，已中止旧工作区定时播报会话');
      }
    }
  };
  assertWorkspaceBound();
  const storagePath = isBoundStorage ? explicitStoragePath.trim() : botStoragePath();
  const store = loadBotStore(storagePath);
  const cfg = store.config;
  const lvl = Number(cfg.permissionLevel ?? 2);
  const isAlertTurn = targetStream === 'alert';
  const assertHistoryCurrent=historyGuard(storagePath,replayActive,resolvedStudyDate,isAlertTurn);
  const effectiveLevel = isAlertTurn ? Math.min(lvl, 1) : lvl;
  const memoryGuard = memoryService.getMemoryWorkspaceGuard();
  const taskScope = normalizeTaskScope(isAlertTurn ? taskType : taskScopeFromText(userText));
  const task = researchTask(userText);
  const localQuery = userText.match(/^(?:\[(?:研究日|当前查看标的)[：:][^\]]+\]\s*)*[\/／](查卡|对证)\s*[：:]?\s*([\s\S]*)$/);
  const inputScope = cutoffLocked || isAlertTurn ? '' : require('./kb/kb-chat-context.cjs').questionScope(userText);
  if(localQuery&&inputScope)throw new Error('查卡命令与本轮材料范围冲突，请移除查卡命令或放开资料限制。');
  const canLearn = !inputScope && !localQuery && !replayActive && !cutoffLocked && !isAlertTurn && lvl >= 1 && !excludedLearningMessage({ content: userText });
  const lesson = canLearn ? botLearning.getActiveLesson(task, userText) : null;
  const turnStartedAt = new Date().toISOString();

  // 用户消息与助手回复完成后一并归档。
  const userMsg = {
    id: `msg-u-${crypto.randomUUID()}`,
    role: 'user',
    content: userText,
    createdAt: nowISO(),
    ...(cutoffLocked && { sessionCutoffMode: true }),
    ...(replayActive ? { isReplaying: true, ...(resolvedStudyDate ? { asOfDate: resolvedStudyDate } : {}) } : {}),
  };
  let learnedMemories = [];
  let correction = null;
  const suppliedEvidence = readResearchEvidence(userText);
  const persistReply = (botMsg, learning = {}) => {
    assertHistoryCurrent();
    if (!isBoundStorage && storagePath !== botStoragePath()) {
      throw new Error('工作空间已切换，请在当前工作空间重新提问');
    }
    const learnThisAnswer = canLearn && botMsg.answerReview?.status !== 'unavailable';
    if (!learnThisAnswer) botMsg.learningExcluded = true;
    const current = loadBotStore(storagePath);
    if (isAlertTurn) {
      current.alertFeed.push({ id: botMsg.id, content: botMsg.content, mood: botMsg.mood, createdAt: botMsg.createdAt, read: false, source: 'scheduled_report' });
    } else {
      current.messages.push(userMsg, botMsg);
    }
    saveBotStore(current, storagePath);
    if (learnThisAnswer && memoryService.isMemoryGuardActive(memoryGuard)) {
      const live = current.messages.filter(message => !excludedLearningMessage(message));
      if (live.length > 36) memoryService.scheduleBackgroundMemoryDistill({
        messages: live.slice(0, -36), source: 'pre_compaction_flush', providerOverride, workspaceGuard: memoryGuard,
      });
      try {
        botLearning.recordAnswer({
          message: botMsg, prompt: userMsg, task, taskScope, recordedAt: turnStartedAt, learnedMemories,
          correctionId: correction?.id, correctionTarget: correction?.answerId,
          ...learning,
        });
      } catch (error) {
        botMsg.basisUnavailable = true;
        console.warn('[agent-learning] 无法保存回答依据:', error.code || error.message);
      }
    }
    return current.messages;
  };
  const rememberBackup = (backupId) => {
    if (!backupId) return;
    const current = loadBotStore(storagePath);
    current.lastBackupId = backupId;
    saveBotStore(current, storagePath);
  };

  function localReply(content, learning = {}) {
    const botMsg = {
      id: `msg-a-${crypto.randomUUID()}`, role: 'assistant', content, mood: 'calm', uiAction: 'none',
      createdAt: nowISO(), toolsUsed: [], proposedActions: [], appliedActions: [],
      providerUsed: 'local_rules', learnedMemories,
      ...(learning.lesson && { learningLessonId: learning.lesson.id }),
    };
    persistReply(botMsg, learning);
    return { ok: true, message: botMsg, state: getBotState(storagePath), ticker: null };
  }

  if (localQuery) {
    if (cutoffLocked || isAlertTurn) throw new Error('本机查卡只用于前台对话。');
    if (PATHS.kbMode !== 'v2') throw new Error('当前工作空间未启用卡片库 v2，无法核对原句。');
    if ((replayActive && !resolvedStudyDate) || resolvedStudyDate > cnDate()) {
      throw new Error('请指定有效的历史研究日。');
    }
    const day = resolvedStudyDate || cnDate();
    const kbDir = PATHS.kbDir;
    const question = localQuery[2].trim();
    const contrast = require('./kb/kb-contrast.cjs');
    const comparing = localQuery[1] === '对证' || contrast.isComparison(question);
    const result = comparing ? await contrast.answerContrast(kbDir, question, day)
      : await require('./kb/kb-answer.cjs').answerFromCards(kbDir, question, day);
    assertWorkspaceBound();
    if (kbDir !== PATHS.kbDir || !memoryService.isMemoryGuardActive(memoryGuard)) {
      throw new Error('工作空间已切换，请重新查卡。');
    }
    userMsg.localCardQuery = true;
    const botMsg = {
      id:'msg-a-'+crypto.randomUUID(), role:'assistant', content:result.content, mood:'calm', uiAction:'none',
      createdAt:nowISO(), toolsUsed:[comparing ? 'local_card_contrast' : 'local_card_lookup'], proposedActions:[], appliedActions:[],
      providerUsed:result.model ? 'local_qwen' : 'local_lookup', modelUsed:result.model,
      localCardQuery:true, cardAnswer:{status:result.status, mode:result.mode, inputHash:result.inputHash, promptHash:result.promptHash,
        ...(result.graph && {graph:result.graph,contextHash:result.contextHash}),
        citations:result.citations.map(({id,line,revision,spanId,textHash,role})=>({id,line,revision,spanId,textHash,role}))},
      ...(replayActive && { isReplaying:true, asOfDate:resolvedStudyDate }),
    };
    persistReply(botMsg);
    return {ok:true, message:botMsg, state:getBotState(storagePath), ticker:null};
  }
  const declared = canLearn ? deterministicExtractCandidates([userMsg]).filter(row => row.explicitlyDeclared) : [];
  if (declared.length) {
    const saved = await memoryService.consolidateConversationMemories({
      messages: [userMsg], skipLlm: true, providerOverride, workspaceGuard: memoryGuard,
      explicitSave: isExplicitMemoryRequest(userText),
    });
    learnedMemories = [...(saved.committed || []).map(item => item.entry), ...(saved.pendingProposals || [])]
      .map(({ id, revision, category, content, taskScope, status }) => ({ id, revision, category, content, taskScope, status }));
    if (learnedMemories.length && !/[？?]|(?:请|帮我|顺便).{0,5}(?:生成|写一份|做一份|查|核对|分析|研判|计算)/.test(userText)) {
      const lines = learnedMemories.map(memory => (
        memory.status === 'pending_approval' ? '已提交确认 · ' : '已记住 · '
      ) + memory.content);
      return localReply(lines.join('\n'));
    }
  }

  if (canLearn && memoryService.isMemoryGuardActive(memoryGuard) && botLearning.looksLikeCorrection(userText)) {
    const prior = store.messages.findLast(item => item.role === 'assistant' && !item.localCardQuery && !isReplayTaggedMessage(item) && !isAlertMessage(item));
    if (prior) {
      try {
        correction = botLearning.submitCorrection({
          answerId: prior.id, operationId: userMsg.id, kind: 'fact', detail: userText,
        }, id => findLearningAnswer(id, storagePath)).correction;
        if (correction.repair) return localReply(correction.repair, {
          evidence: correction.evidence, assessment: { status: correction.status, used: false },
        });
      } catch (error) {
        if (error.statusCode !== 404 && error.statusCode !== 409) throw error;
      }
    }
  }

  if (canLearn && suppliedEvidence && (lesson || ['report_period', 'market_turnover'].includes(task))) {
    const result = classifyOutcome(task, userText, suppliedEvidence);
    const assessment = { status: result.status === 'verified' ? 'passed' : 'unverified', used: Boolean(lesson) };
    return localReply(result.reply || `待核。${result.reason}。`, { lesson, evidence: suppliedEvidence, assessment });
  }

  // 快捷免 AI 秒响应指令：纯切换变形命令直接毫秒响应
  if (/^(?:变身行情看板|切到行情看板|打开迷你看板|变看板)$/.test(userText)) {
    if (replayActive || cutoffLocked) {
      const botMsg = {
        id: `msg-a-${crypto.randomUUID()}`,
        role: 'assistant',
        content: cutoffLocked
          ? `当前处于分时截止点播报模式（${cutoff || '已锁定'}），实时迷你行情看板已静默。`
          : `当前处于历史回溯模式${resolvedStudyDate ? `（${resolvedStudyDate}）` : ''}，实时迷你行情看板已静默，退出回溯后可切换为实时看板。`,
        mood: 'calm',
        uiAction: 'none',
        createdAt: nowISO(),
        toolsUsed: [],
        proposedActions: [],
        appliedActions: [],
        ...(replayActive ? { isReplaying: true, ...(resolvedStudyDate ? { asOfDate: resolvedStudyDate } : {}) } : {}),
      };
      persistReply(botMsg);
      return { ok: true, message: botMsg, state: getBotState(storagePath), ticker: null };
    }
    const ticker = effectiveLevel >= 1 ? await getMiniTickerSnapshot(true).catch(() => null) : null;
    const topStr = (ticker?.stocks || [])
      .slice(0, 4)
      .map((s) => `${s.name} ${s.pct !== null ? `${s.pct >= 0 ? '+' : ''}${s.pct.toFixed(2)}%` : '-'}`)
      .join(' ｜ ');
    const botMsg = {
      id: `msg-a-${crypto.randomUUID()}`,
      role: 'assistant',
      content: `噗叽！变形成功~ 已切为「迷你实时行情看板」形态！${topStr ? `\n当前自选速览：${topStr}` : ''}`,
      mood: ticker?.mood || 'excited',
      uiAction: 'show_ticker',
      createdAt: nowISO(),
      toolsUsed: ticker ? ['get_market_board'] : [],
      proposedActions: [],
      appliedActions: [],
    };
    persistReply(botMsg);
    return { ok: true, message: botMsg, state: getBotState(storagePath), ticker };
  }

  if (/^(?:变回史莱姆|变回团子|收起看板)$/.test(userText)) {
    const botMsg = {
      id: `msg-a-${crypto.randomUUID()}`,
      role: 'assistant',
      content: `咕噜噜~ ${cfg.botName} 已变回软萌蓝色史莱姆团子形态啦！随时点我聊天哦~`,
      mood: 'happy',
      uiAction: (replayActive || cutoffLocked) ? 'none' : 'show_slime',
      createdAt: nowISO(),
      toolsUsed: [],
      proposedActions: [],
      appliedActions: [],
      ...(replayActive ? { isReplaying: true, ...(resolvedStudyDate ? { asOfDate: resolvedStudyDate } : {}) } : {}),
    };
    persistReply(botMsg);
    return { ok: true, message: botMsg, state: getBotState(storagePath) };
  }

  let frozenProviderId = providerOverride;
  if (cutoffLocked) {
    const effectiveProvider = String(providerOverride || loadRawConfig()?.provider || '').trim();
    if (!effectiveProvider || /cli$/i.test(effectiveProvider)) {
      throw Object.assign(
        new Error(`分时截止点播报模式下禁止使用无法硬关联网搜索的 CLI 引擎（${effectiveProvider || 'unknown'}），已安全降级为本地截止点快照播报`),
        { code: 'CUTOFF_CLI_BLOCKED' }
      );
    }
    frozenProviderId = effectiveProvider;
  }

  const guardCutoffDate = cutoffLocked
    ? normalizeValidCalendarDate(String(cutoff || '').slice(0, 10)) || new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : resolvedStudyDate;

  const liveQuestion = !cutoffLocked && !replayActive && !isAlertTurn && !isBoundStorage;
  const turnConfig = loadRawConfig();
  const chatProvider = String(frozenProviderId || turnConfig?.provider || '').trim();
  const isReviewCli = (p) => p === 'codex_cli' || p === 'agy_cli';
  const reviewer = liveQuestion && isReviewCli(chatProvider) && !lesson && !correction && !learnedMemories.length
    ? require('./kb/kb-answer-review.cjs') : null;
  const reviewTurn = Boolean(reviewer?.researchQuestion(userText));
  const noExternal = liveQuestion && (inputScope==='provided'||inputScope==='named'||
    require('./kb/kb-chat-context.cjs').offlineRequest(userText));
  const reviewRoot = reviewTurn && (!inputScope || inputScope==='named') && PATHS.kbMode === 'v2' ? PATHS.kbDir : null;
  const sourceVersion = () => reviewRoot ? require('./kb/kb-sqlite.cjs').sourceGeneration(reviewRoot) : null;
  const startVersion = sourceVersion();
  const tracked=reviewTurn&&!inputScope?['ledger',...(reviewRoot?[]:['methodology','cognition'])]:[];
  const auxiliary=()=>tracked.map(key=>PATHS[key]?[PATHS[key],require('./kb/kb-sqlite.cjs').sourceHash(PATHS[key])]:null);
  const fileVersion=JSON.stringify(auxiliary());
  const reviewDay = cnDate();
  const extractSet = reviewRoot && !inputScope && !require('./kb/kb-chat-context.cjs').forbidFollowup(userText) &&
    require('./kb/kb-review-sources.cjs').allowExtracts(userText)
    ? require('./kb/kb-review-sources.cjs').bindExtracts(reviewRoot,reviewDay,process.env.SRW_REVIEW_SOURCE_SHA256) : null;
  const assertReviewCurrent = () => {
    assertHistoryCurrent();
    extractSet?.assertCurrent();
    assertWorkspaceBound();
    if (storagePath !== botStoragePath() || !memoryService.isMemoryGuardActive(memoryGuard) ||
        cnDate()!==reviewDay || JSON.stringify(auxiliary())!==fileVersion ||
        (reviewRoot && (reviewRoot !== PATHS.kbDir || sourceVersion() !== startVersion))) {
      throw Object.assign(new Error('复核期间工作区、日期或知识版本已变化，请重新提问。'), {code:'REVIEW_CONTEXT_CHANGED'});
    }
  };
  // Pin the provider throughout a review. A settings change must never
  // forward the same private evidence to a second provider.
  const pinned = (reviewTurn || (noExternal && isReviewCli(chatProvider)))
    ? {providerOverride:chatProvider,configOverride:turnConfig,evidenceOnly:true} : {};
  const ws = reviewTurn ? require('./kb/kb-review-projection.cjs').liveWorkspace(loadWorkspace(),reviewDay) : loadWorkspace();
  const replayVettedDailyDates = replayActive && !cutoffLocked
    ? (ws?.ledger?.dailyReviews || [])
        .map((d) => checkReplayDateGate(guardCutoffDate, d))
        .filter((g) => g.allowed && g.latestDate)
        .map((g) => g.latestDate)
        .sort()
    : [];
  const wsStats = {
    methodologyActive: cutoffLocked
      ? '—'
      : replayActive
      ? (ws?.methodology?.cards || []).filter((c) => checkReplayDateGate(guardCutoffDate, c).allowed).length
      : ws.methodology.stats.activeCount,
    cognitionTotal: cutoffLocked
      ? '—'
      : replayActive
      ? (ws?.cognition?.cards || []).filter((c) => checkReplayDateGate(guardCutoffDate, c).allowed).length
      : ws.cognition.stats.totalCount,
    judgments: cutoffLocked
      ? 0
      : replayActive
      ? (ws?.ledger?.judgments || []).filter((j) => checkReplayDateGate(guardCutoffDate, j).allowed).length
      : ws.ledger.stats.judgmentCount,
    dailyReviews: cutoffLocked
      ? 0
      : replayActive
      ? replayVettedDailyDates.length
      : ws.ledger.stats.dailyReviewCount,
    latestDailyDate: cutoffLocked
      ? null
      : replayActive
      ? (replayVettedDailyDates.length ? replayVettedDailyDates[replayVettedDailyDates.length - 1] : null)
      : ws.ledger.stats.latestDailyDate,
  };

  const [memoryContext, { preloadedBlock, preloadedSources }] = await Promise.all([
    inputScope || ((cutoffLocked || replayActive) && !(isAlertTurn && cutoffLocked && taskScope === 'premarket_brief' && cutoff))
      ? Promise.resolve(null)
      : compileAgentMemoryContext({ agent: 'slime_bot', query: userText, charBudget: 1600, workspace: ws,
          workspaceGuard: memoryGuard, taskScope,
          ...(cutoffLocked && { asOfDate: cutoff, onlyTaskPreference: true }),
        }).catch(require('./memory/index.cjs').handleMemoryFailure),
    buildPreloadedContext({
      userText,
      pageContext,
      workspace: ws,
      permissionLevel: effectiveLevel,
      asOfDate,
      historicalStudyDate: explicitHistDate,
      isReplaying,
      sessionCutoffMode: cutoffLocked,
      cutoff,
      sessionSnapshotSummary,
      cutoffHypotheses,
    }),
  ]);
  const personalInstructions = memoryContext?.enabled
    ? '\n本次明确的表达要求优先于长期表达偏好。仅在相同任务下应用偏好。' : '';
  const lessonInstructions = lesson
    ? `\n【本任务已核经验 ${lesson.id}】${LESSONS[task].instruction}${LESSONS[task].exception}\n若采用这条经验，在 final JSON 添加 lessonId 字段。证据缺失请如实标为待核。` : '';
  const baseSystemPrompt = buildBotSystemPrompt({ ...cfg, permissionLevel: effectiveLevel, isAlertTurn },
    inputScope ? {methodologyActive:'—',cognitionTotal:'—',judgments:'—',dailyReviews:'—'} : wsStats, memoryContext)
    + (inputScope==='named'?'\n仅可使用题设与本次预取的指定卡片，不得补查、调用工具或引用卡内转引的其他卡号。':
       inputScope==='provided'?'\n本轮仅允许使用用户给出的材料，禁止调用工具或补入其他来源。':inputScope?'\n本轮用户明确要求不查库，不得调用三库、专题、台账和记忆。':'')
    + (noExternal?'\n本轮只允许已指定的本地材料，停用实时数据、行情看板和联网工具。':'')
    + personalInstructions + lessonInstructions;
  // Only ordinary foreground questions may enrich the current V2 card context.
  // Preserve the existing replay, learning, active-page and legacy behaviour.
  let chatPack = null;
  if (liveQuestion && (inputScope==='named' || (!inputScope && !pageContext?.activeCardId && !pageContext?.activeStockSecid)) && !lesson &&
      PATHS.kbMode === 'v2' && !/写入|新增卡|删除卡|撤销卡|调整仓位|调整可信度|台账|上次研判/.test(userText)) {
    const {prepare, attach} = require('./kb/kb-chat-context.cjs');
    const kbDir = PATHS.kbDir;
    const slots = preloadedSources.findIndex(x => typeof x === 'string' && x.startsWith('知识库 ('));
    let candidate;
    try {
      candidate = prepare(kbDir, inputScope==='named'
        ? require('./kb/kb-chat-context.cjs').namedCardIds(userText).join(' ') : userText, cnDate());
      if (inputScope==='named' && candidate){
        for(const c of candidate.block.cards){
          c.conflicts=[]; c.refuters=[];
        }
      }
    } catch {
      preloadedBlock.gaps.push(inputScope==='named'?'未取得可核对的指定卡片，不能推断其内容。':'卡片原文核验失败，当前仅有常规预取，请补查后再引用。');
    }
    if (kbDir !== PATHS.kbDir || !memoryService.isMemoryGuardActive(memoryGuard)) throw new Error('工作空间已切换，请重新提问');
    if (attach(preloadedBlock,candidate)) {
      chatPack = candidate;
      const label = '卡片原文 (' + chatPack.block.count + '张，' + chatPack.block.gaps.length + '项缺口)';
      if (slots < 0) preloadedSources.push(label);
      else preloadedSources[slots] = label;
    }
  }
  const systemPrompt = cutoffLocked
    ? `${baseSystemPrompt}\n\n【分时截止点硬门禁（最高优先级）】当前处于分时截止点纯文本播报模式（cutoff=${cutoff || '当前时段'}），已彻底关闭工具调用协议与全部外部/三库/记忆工具。严禁输出 tool_call 或 tool_calls，严禁引用任何晚于截止点的信息；必须仅依据第0轮预取的 sessionCutoffContext（已过门禁的盘中快照与活跃假设）直接输出 {"type":"final","reply":"自然语言播报","mood":"calm","uiAction":"none"}。`
    : chatPack ? baseSystemPrompt + '\n\n' + require('./kb/kb-chat-context.cjs').guidance
    : liveQuestion && !inputScope && !lesson && PATHS.kbMode === 'v2' && userText.length >= 16 &&
        /反证|矛盾|相反|推翻|证伪|反例|如何验证|有何依据|成立吗/.test(userText) &&
        !/只(?:按|根据|基于|看|用)|不要|禁止|勿查|不许|无需|写入|撤销|实时|持仓/.test(userText)
      ? baseSystemPrompt + '\n\n' + require('./kb/kb-chat-context.cjs').researchGuidance : baseSystemPrompt;
  const sanitizeHistoryText = (text) =>
    String(text || '')
      .replace(/当前日期(?:是|为)\s*\*{0,2}\s*\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\*{0,2}[^。\n]*。?/g, '')
      .replace(/以下把工作台标注的[^。\n]*假设样本[^。\n]*。?/g, '')
      .replace(/快照标注的\s*\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日尚未到来[^。\n]*。?/g, '')
      .trim();
  const historyMessages = (inputScope || isAlertTurn || cutoffLocked)
    ? []
    : replayActive
      ? (resolvedStudyDate
          ? store.messages.filter((msg) => {
              if (isAlertMessage(msg)) return false;
              const msgReplaying = Boolean(msg?.isReplaying === true || msg?.replayActive === true || msg?.replayMeta?.isReplaying === true);
              const msgDate = normalizeValidCalendarDate(msg?.asOfDate) || normalizeValidCalendarDate(msg?.replayMeta?.asOfDate);
              return msgReplaying && msgDate === resolvedStudyDate;
            })
          : [])
      : store.messages.filter((msg) => !isAlertMessage(msg) && !isReplayTaggedMessage(msg));
  const suppressedPromptIds = replayActive ? new Set() : memoryService.getSuppressedMemoryMessages();
  const filteredHistory = historyMessages.filter((message, index) => !message.localCardQuery && !suppressedPromptIds.has(message.id) &&
    !(message.role === 'assistant' && suppressedPromptIds.has(historyMessages[index - 1]?.id)));
  const recentHistory = [...filteredHistory, userMsg]
    .slice(-8)
    .map((m) => `${m.role === 'user' ? '用户' : cfg.botName}：${m.role === 'assistant' ? sanitizeHistoryText(m.content) : m.content}`)
    .join('\n');

  const toolTrace = [];
  const toolsUsed = [];
  const proposedActions = [];
  const appliedActions = [];
  let finalReply = '';
  let finalMood = 'happy';
  let finalUiAction = 'none';
  let modelRes;
  const modelRuns = [];
  let citedLessonId = null;

  const executeTool = async ({ tool: tName, args: tArgs }) => {
    assertHistoryCurrent();
    const started = Date.now();
    let result = null;

    try {
      assertWorkspaceBound('工作空间已切换，本轮工具停止执行');
      if (!isBoundStorage && storagePath !== botStoragePath()) throw new Error('工作空间已切换，本轮工具停止执行');
      if (cutoffLocked) {
        return {
          tool: tName,
          result: {
            ok: false,
            blocked: true,
            cutoffMuted: true,
            reason: `分时截止点播报模式（cutoff=${cutoff || '当前时段'}）已彻底禁用全部工具调用（拦截 ${tName}），仅允许基于已过门禁的快照与活跃假设纯文本输出。`,
          },
        };
      }
      const current = loadBotStore(storagePath);
      const lvl = Math.min(effectiveLevel, Number(current.config.permissionLevel ?? 2));
      const approvalLocked = cfg.requireApprovalForLibraryMutations !== false ||
        current.config.requireApprovalForLibraryMutations !== false;
      if ((noExternal && ONLINE_TOOLS.has(tName)) || (reviewTurn && SERIAL_TOOLS.has(tName))) {
        return {tool:tName,result:{ok:false,blocked:true,reason:'本轮限定离线或只读核验，未执行该操作。'}};
      }
      if(inputScope==='provided'||inputScope==='named'||(liveQuestion && require('./kb/kb-chat-context.cjs').forbidFollowup(userText))||(inputScope&&['search_knowledge','get_card_detail','get_kb_topic_view',
          'query_observation_anchors','memory_search','mutate_library','rollback_last_backup','get_trade_stats'].includes(tName))){
        return {tool:tName,result:{ok:false,blocked:true,reason:'本轮指定了资料范围，不能调用该工具。'}};
      }
      if (tName === 'search_knowledge') {
        const reqScope = String(tArgs?.scope || 'all').trim().toLowerCase();
        if (replayActive && reqScope === 'ledger') {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            reason: '历史研究日模式下禁止直接检索未按研究日过滤的复盘台账。',
          };
        } else {
          const kbRes = runSearchKnowledgeTool(
            replayActive
              ? { ...(tArgs && typeof tArgs === 'object' ? tArgs : {}), includeRevoked: true, replayActive: true, replayCutoffDate: guardCutoffDate }
              : tArgs,
            ws
          );
          result = replayActive ? filterKbSearchResultForReplay(kbRes, guardCutoffDate, ws) : kbRes;
        }
      } else if (tName === 'get_card_detail') {
        const detail = runGetCardDetailTool(tArgs, ws);
        if (replayActive && detail?.found) {
          const gated = filterCardDetailForReplay(detail, guardCutoffDate, ws);
          result = gated.allowed ? gated.detail : gated.blockedResult;
        } else {
          result = detail;
        }
      } else if (tName === 'get_kb_topic_view') {
        result = replayActive
          ? { ok: false, blocked: true, replayMuted: true, reason: '历史回溯模式下已禁用未按研究日过滤的知识专题与过期巡检视图。' }
          : getKbTopicView(tArgs);
      } else if (tName === 'query_observation_anchors') {
        result = replayActive
          ? { ok: false, blocked: true, replayMuted: true, reason: '历史回溯模式下已禁用实时观察锚巡检，避免引入研究日之后的到期锚与提案。' }
          : await queryObservationAnchors(ws);
      } else if (tName === 'get_short_term_cycle') {
        result = replayActive
          ? { ok: false, blocked: true, replayMuted: true, reason: '当前处于历史回溯模式，已静默实时短线情绪周期' }
          : await getShortTermCycleSnapshot({ includeLiveProfit: lvl >= 1 && tArgs.includeLiveProfit !== false });
      } else if (tName === 'get_market_breadth') {
        result = lvl < 1 ? { ok: false, blocked: true, reason: '需 L1+ 才可读取行情宽度' }
          : replayActive
          ? { ok: false, blocked: true, replayMuted: true, reason: '历史研究日防后见模式下已禁用实时/非 PIT 广度接口，避免调用实时适配器或采纳次日凌晨归档。' }
          : await getMarketBreadthSnapshot(String(tArgs.date || '').trim());
      } else if (tName === 'get_market_news') {
        result = lvl < 1 ? { ok: false, blocked: true, reason: '需 L1+ 才可检索实时财经要闻' }
          : replayActive
          ? { ok: false, blocked: true, replayMuted: true, reason: '历史回溯模式下已静默实时财经要闻检索' }
          : await runMarketNewsTool(tArgs, { allowArticleSearch: true });
      } else if (tName === 'get_stock_fundamentals') {
        result = lvl < 1 ? { ok: false, blocked: true, reason: '需 L1+ 才可查询个股财务' }
          : replayActive
          ? { ok: false, blocked: true, replayMuted: true, reason: '历史回溯模式下已静默最新个股财务与估值预取，请改用传入 asOfDate 的 compare_stocks' }
          : await getStockFundamentals(tArgs);
      } else if (tName === 'compare_stocks') {
        if (lvl < 1) {
          result = { ok: false, blocked: true, reason: '需 L1+ 才可比较个股财务' };
        } else if (replayActive || resolvedStudyDate) {
          const hasExplicitAsOf = tArgs?.asOfDate !== undefined && tArgs?.asOfDate !== null;
          if (hasExplicitAsOf) {
            if (typeof tArgs.asOfDate !== 'string' || !tArgs.asOfDate.trim()) {
              result = {
                ok: false,
                blocked: true,
                replayMuted: true,
                error: '历史研究日模式下 asOfDate 须为非空日期 YYYY-MM-DD，禁止以空白或非字符串覆盖进入实时模式。',
              };
            } else {
              const normalizedArg = normalizeValidCalendarDate(tArgs.asOfDate.trim());
              if (!normalizedArg) {
                result = { ok: false, blocked: true, replayMuted: true, error: 'asOfDate 参数须为有效日期 YYYY-MM-DD。' };
              } else if (resolvedStudyDate && normalizedArg !== resolvedStudyDate) {
                result = {
                  ok: false,
                  blocked: true,
                  replayMuted: true,
                  error: `当前会话已锁定历史研究日 ${resolvedStudyDate}，拒绝冲突日期 ${normalizedArg}。`,
                };
              } else {
                result = await compareStocks({ ...tArgs, asOfDate: normalizedArg });
              }
            }
          } else if (!resolvedStudyDate) {
            result = { ok: false, blocked: true, replayMuted: true, error: '历史回溯模式下未提供研究日 asOfDate，已阻止实时财务对比。' };
          } else {
            result = await compareStocks({ ...tArgs, asOfDate: resolvedStudyDate });
          }
        } else {
          result = await compareStocks(tArgs);
        }
      } else if (tName === 'run_market_screener') {
        if (lvl < 1) {
          result = { ok: false, blocked: true, reason: '需 L1+ 才可联网筛选股票' };
        } else if (replayActive || resolvedStudyDate) {
          const hasExplicitAsOf = tArgs?.asOfDate !== undefined && tArgs?.asOfDate !== null;
          if (hasExplicitAsOf) {
            const normalizedArg = typeof tArgs.asOfDate === 'string' ? normalizeValidCalendarDate(tArgs.asOfDate.trim()) : null;
            if (!normalizedArg || (resolvedStudyDate && normalizedArg !== resolvedStudyDate)) {
              result = {
                ok: false,
                blocked: true,
                replayMuted: true,
                error: resolvedStudyDate
                  ? `当前会话已锁定历史研究日 ${resolvedStudyDate}，拒绝无效或冲突的选股日期覆盖。`
                  : '历史回溯模式下选股 asOfDate 须为有效日期 YYYY-MM-DD。',
              };
            } else {
              result = await runMarketScreener({ ...tArgs, isReplaying: true, asOfDate: normalizedArg });
            }
          } else if (!resolvedStudyDate) {
            result = { ok: false, blocked: true, replayMuted: true, reason: '历史回溯模式下缺少截面日 asOfDate，已阻止实时选股' };
          } else {
            result = await runMarketScreener({ ...tArgs, isReplaying: true, asOfDate: resolvedStudyDate });
          }
        } else {
          result = await runMarketScreener(tArgs);
        }
      } else if (tName === 'memory_remember') {
        if (replayActive) {
          result = { ok: false, blocked: true, replayMuted: true, error: '当前处于历史回溯模式，已禁止写入个人长期记忆', reason: '当前处于历史回溯模式，已禁止写入个人长期记忆' };
        } else if (isAlertTurn) {
          result = { ok: false, blocked: true, alertMuted: true, code: 'ALERT_TURN_WRITE_BLOCKED', error: '后台定时/预警播报轮次禁止写入个人长期记忆', reason: '后台定时/预警播报轮次禁止写入个人长期记忆' };
        } else if (lvl < 1) {
          result = { ok: false, blocked: true, code: 'PERMISSION_DENIED', error: '当前为 L0 只读权限，禁止写入个人长期记忆（需 L1 及以上前台对话权限）', reason: '当前为 L0 只读权限，禁止写入个人长期记忆' };
        } else if (!canLearn || !declared.length) {
          result = { ok: false, blocked: true, reason: '没有用户明确表达的长期偏好或纪律' };
        } else {
          const entry = learnedMemories[0];
          result = {
            ok: Boolean(entry),
            memoryId: entry?.id,
            category: entry?.category,
            status: entry?.status,
            content: entry?.content,
            ...(!entry && { reason: '没有新的长期记忆，可能已记录或关闭自动提炼' }),
          };
        }
      } else if (tName === 'memory_search') {
        if (replayActive) {
          result = { ok: false, blocked: true, replayMuted: true, error: '当前处于历史回溯模式，已静默个人长期记忆检索，避免未来偏好与复盘结论污染历史研究', reason: '当前处于历史回溯模式，已静默个人长期记忆检索' };
        } else {
          result = await searchMemories({
            query: String(tArgs.query || ''),
            category: String(tArgs.category || 'all'),
            includeSuperseded: Boolean(tArgs.includeSuperseded),
            limit: 8,
            taskScope,
          });
        }
      } else if (tName === 'memory_forget') {
        if (replayActive) {
          result = { ok: false, blocked: true, replayMuted: true, error: '当前处于历史回溯模式，已禁止修改个人长期记忆', reason: '当前处于历史回溯模式，已禁止修改个人长期记忆' };
        } else if (isAlertTurn) {
          result = { ok: false, blocked: true, alertMuted: true, code: 'ALERT_TURN_WRITE_BLOCKED', error: '后台定时/预警播报轮次禁止修改或遗忘个人长期记忆', reason: '后台定时/预警播报轮次禁止修改或遗忘个人长期记忆' };
        } else if (lvl < 1) {
          result = { ok: false, blocked: true, code: 'PERMISSION_DENIED', error: '当前为 L0 只读权限，禁止遗忘或修改个人长期记忆（需 L1 及以上前台对话权限）', reason: '当前为 L0 只读权限，禁止遗忘个人长期记忆' };
        } else if (!isForgetRequest(userText)) {
          result = { ok: false, blocked: true, reason: '需要用户明确提出遗忘请求' };
        } else {
          result = forgetMemoryEntry({
            id: tArgs.memoryId || tArgs.id || '',
            query: tArgs.query || '',
          });
        }
      } else if (tName === 'get_market_board') {
        if (lvl < 1) result = { blocked: true, reason: '当前为 L0 只读权限，需调至 L1 及以上才可读取实时行情看板' };
        else if (replayActive) result = { blocked: true, replayMuted: true, reason: '当前处于历史回溯模式，实时行情看板已静默' };
        else result = await getMiniTickerSnapshot(true);
      } else if (tName === 'analyze_stock') {
        if (lvl < 1) result = { blocked: true, reason: '当前为 L0 权限，需 L1+ 才可做实时技术面分析' };
        else if (replayActive) result = { blocked: true, replayMuted: true, reason: '当前处于历史回溯模式，实时技术指标抓取已静默' };
        else result = await getStockTechnicals(String(tArgs.query || ''));
      } else if (tName === 'web_search_info') {
        if (lvl < 1) result = { blocked: true, reason: '当前为 L0 权限，需 L1+ 才可联网搜索资料' };
        else if (replayActive) result = { blocked: true, replayMuted: true, reason: '当前处于历史回溯模式，实时联网搜索已静默' };
        else result = await runWebSearchTool(tArgs);
      } else if (tName === 'get_trade_stats') {
        if (replayActive) {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            error: '当前处于历史回溯模式，已静默实盘交易账本统计，避免未来实盘持仓与盈亏数据污染历史研究',
            reason: '当前处于历史回溯模式，已静默实盘交易账本统计',
          };
        } else if (lvl < 1) {
          result = { blocked: true, reason: '当前为只读权限，需开启实时行情及以上权限才可查询交易账本' };
        } else {
          const tr = await computeTradeLedgerAnalytics(loadWorkspace(), { withMarketData: false, accountFilter: 'real' });
          result = {
            accountFilter: tr.accountFilter,
            kpi: tr.kpi,
            holdings: (tr.holdings || []).slice(0, 8),
            topCards: (tr.cardAttribution || []).slice(0, 4),
            topMistakes: (tr.mistakeAttribution || []).slice(0, 4),
          };
        }
      } else if (tName === 'manage_watch_alert') {
        if (replayActive) {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            error: '当前处于历史回溯模式，禁止创建或修改实时盯盘预警',
            reason: '当前处于历史回溯模式，禁止创建或修改实时盯盘预警',
          };
        } else if (isAlertTurn) {
          result = {
            ok: false,
            blocked: true,
            alertMuted: true,
            code: 'ALERT_TURN_WRITE_BLOCKED',
            error: '后台定时/预警播报轮次禁止创建或修改盯盘预警',
            reason: '后台定时/预警播报轮次禁止创建或修改盯盘预警',
          };
        } else if (lvl < 2) {
          result = {
            ok: false,
            blocked: true,
            code: 'PERMISSION_DENIED',
            reason: '需 L2 提案确认或 L3 自动写库权限才可创建实时盯盘预警',
          };
        } else {
          const entDenied = checkAutonomousEntitlement();
          if (entDenied) {
            result = {
              ok: false,
              blocked: true,
              statusCode: 402,
              code: entDenied.code || 'UPGRADE_REQUIRED',
              feature: entDenied.feature || 'slime_bot_autonomous',
              requiredTier: entDenied.requiredTier || 'pro',
              error: entDenied.message,
              reason: entDenied.message,
            };
          } else {
            const payload = {
              query: tArgs.query || tArgs.symbol || '',
              secid: tArgs.secid || '',
              condition: tArgs.condition || 'price_above',
              threshold: Number(tArgs.threshold),
              note: tArgs.note || '由对话指令自动创建',
              notifyWebhook: Boolean(tArgs.notifyWebhook),
            };
            const spec = {
              id: `act-${crypto.randomUUID()}`,
              kind: 'watch_alert_upsert',
              label: `创建盯盘预警：${payload.query || payload.secid || '标的'} (${payload.condition} ${Number.isFinite(payload.threshold) ? payload.threshold : ''})`.trim(),
              payload,
              status: 'pending',
            };
            if (lvl >= 3) {
              const applied = await executeMutationOrWatchlistAction(spec, storagePath);
              appliedActions.push({ ...spec, status: 'applied', summary: applied.summary });
              result = { ok: true, mode: 'L3_AUTO_EXECUTED', createdAlert: applied.createdAlert, label: applied.label };
            } else {
              spec.mode = 'L2_PENDING_USER_APPROVAL';
              proposedActions.push(spec);
              result = { ok: true, mode: 'L2_PENDING_USER_APPROVAL', actionId: spec.id, label: spec.label };
            }
          }
        }
      } else if (tName === 'manage_bot_schedule') {
        if (replayActive) {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            error: '当前处于历史回溯模式，禁止创建或修改定时播报任务',
            reason: '当前处于历史回溯模式，禁止创建或修改定时播报任务',
          };
        } else if (isAlertTurn) {
          result = {
            ok: false,
            blocked: true,
            alertMuted: true,
            code: 'ALERT_TURN_WRITE_BLOCKED',
            error: '后台定时/预警播报轮次禁止创建或修改定时播报任务',
            reason: '后台定时/预警播报轮次禁止创建或修改定时播报任务',
          };
        } else if (lvl < 2) {
          result = {
            ok: false,
            blocked: true,
            code: 'PERMISSION_DENIED',
            reason: '需 L2 提案确认或 L3 自动写库权限才可创建定时任务',
          };
        } else {
          const entDenied = checkAutonomousEntitlement();
          if (entDenied) {
            result = {
              ok: false,
              blocked: true,
              statusCode: 402,
              code: entDenied.code || 'UPGRADE_REQUIRED',
              feature: entDenied.feature || 'slime_bot_autonomous',
              requiredTier: entDenied.requiredTier || 'pro',
              error: entDenied.message,
              reason: entDenied.message,
            };
          } else {
            const payload = {
              name: tArgs.name || '自定义定时播报',
              timeHHMM: tArgs.timeHHMM || '09:27',
              weekdaysOnly: tArgs.weekdaysOnly !== false,
              prompt: tArgs.prompt || tArgs.instruction || '播报自选股与盘面温度摘要',
              notifyWebhook: Boolean(tArgs.notifyWebhook),
            };
            const spec = {
              id: `act-${crypto.randomUUID()}`,
              kind: 'bot_schedule_upsert',
              label: `创建定时任务：${payload.name} (${payload.timeHHMM})`,
              payload,
              status: 'pending',
            };
            if (lvl >= 3) {
              const applied = await executeMutationOrWatchlistAction(spec, storagePath);
              appliedActions.push({ ...spec, status: 'applied', summary: applied.summary });
              result = { ok: true, mode: 'L3_AUTO_EXECUTED', createdSchedule: applied.createdSchedule, label: applied.label };
            } else {
              spec.mode = 'L2_PENDING_USER_APPROVAL';
              proposedActions.push(spec);
              result = { ok: true, mode: 'L2_PENDING_USER_APPROVAL', actionId: spec.id, label: spec.label };
            }
          }
        }
      } else if (tName === 'mutate_library') {
        if (replayActive) {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            error: '当前处于历史回溯模式，禁止修改或提交三库变更',
            reason: '当前处于历史回溯模式，禁止修改或提交三库变更',
          };
        } else if (isAlertTurn) {
          result = { ok: false, blocked: true, alertMuted: true, code: 'ALERT_TURN_WRITE_BLOCKED', reason: '后台定时/预警播报轮次禁止修改三库内容' };
        } else if (lvl < 2) {
          result = { blocked: true, reason: '当前权限不足（需 L2 拟稿参谋 或 L3 最高管家 才可增删改三库内容）' };
        } else if (checkAutonomousEntitlement()) {
          const entDenied = checkAutonomousEntitlement();
          result = {
            ok: false,
            blocked: true,
            statusCode: 402,
            code: entDenied.code || 'UPGRADE_REQUIRED',
            feature: entDenied.feature || 'slime_bot_autonomous',
            requiredTier: entDenied.requiredTier || 'pro',
            error: entDenied.message,
            reason: entDenied.message,
          };
        } else {
          const spec = {
            id: `act-${crypto.randomUUID()}`,
            kind: 'library_mutation',
            action: String(tArgs.action || ''),
            label: String(tArgs.label || tArgs.action || '修改三库'),
            payload: tArgs.payload || {},
            ...(tArgs.precheckTicket !== undefined ? { precheckTicket: tArgs.precheckTicket } : {}),
            ...(tArgs.fourDimPrecheckTicket !== undefined ? { fourDimPrecheckTicket: tArgs.fourDimPrecheckTicket } : {}),
            ...(tArgs.evidenceVersion !== undefined ? { evidenceVersion: tArgs.evidenceVersion } : {}),
            ...(tArgs.researchPacket !== undefined ? { researchPacket: tArgs.researchPacket } : {}),
            ...(tArgs.expectedWorkspaceRoot !== undefined ? { expectedWorkspaceRoot: tArgs.expectedWorkspaceRoot } : {}),
            status: 'pending',
          };
          // 先预检合法性
          const previewPlan = buildMutationPlan(spec.action, spec.payload);
          if (!previewPlan.ok) {
            result = { ok: false, validationErrors: previewPlan.validationErrors };
          } else if (lvl >= 3 && !approvalLocked) {
            try {
              const applied = await executeMutationOrWatchlistAction(spec, storagePath);
              appliedActions.push({ ...spec, status: 'applied', backupId: applied.backupId, summary: applied.summary });
              rememberBackup(applied.backupId);
              result = { ok: true, mode: 'L3_AUTO_COMMITTED', backupId: applied.backupId, summary: applied.summary };
            } catch (mutErr) {
              result = {
                ok: false,
                blocked: true,
                ...(mutErr?.code ? { code: mutErr.code } : {}),
                error: mutErr?.message || String(mutErr),
                ...(mutErr?.details ? { details: mutErr.details } : {}),
              };
            }
          } else {
            spec.summary = previewPlan.summaryBullets.join('；');
            spec.mode = approvalLocked ? 'APPROVAL_LOCK_REQUIRED' : 'L2_PENDING_USER_APPROVAL';
            proposedActions.push(spec);
            result = { ok: true, mode: spec.mode, summary: spec.summary };
          }
        }
      } else if (tName === 'manage_watchlist') {
        if (replayActive) {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            error: '当前处于历史回溯模式，禁止修改实时自选股列表',
            reason: '当前处于历史回溯模式，禁止修改实时自选股列表',
          };
        } else if (isAlertTurn) {
          result = { ok: false, blocked: true, alertMuted: true, code: 'ALERT_TURN_WRITE_BLOCKED', reason: '后台定时/预警播报轮次禁止修改自选股列表' };
        } else if (lvl < 2) {
          result = { blocked: true, reason: '需 L2 及以上权限才可增删自选股' };
        } else if (checkAutonomousEntitlement()) {
          const entDenied = checkAutonomousEntitlement();
          result = {
            ok: false,
            blocked: true,
            statusCode: 402,
            code: entDenied.code || 'UPGRADE_REQUIRED',
            feature: entDenied.feature || 'slime_bot_autonomous',
            requiredTier: entDenied.requiredTier || 'pro',
            error: entDenied.message,
            reason: entDenied.message,
          };
        } else {
          const spec = {
            id: `act-${crypto.randomUUID()}`,
            kind: tArgs.op === 'remove' ? 'watchlist_remove' : 'watchlist_add',
            label: `${tArgs.op === 'remove' ? '移除自选' : '加入自选'}：${tArgs.query}`,
            payload: tArgs,
            status: 'pending',
          };
          if (lvl >= 3) {
            const applied = await executeMutationOrWatchlistAction(spec, storagePath);
            appliedActions.push({ ...spec, status: 'applied', summary: applied.summary });
            result = { ok: true, mode: 'L3_AUTO_EXECUTED', label: applied.label };
          } else {
            proposedActions.push(spec);
            result = { ok: true, mode: 'L2_PENDING_USER_APPROVAL', label: spec.label };
          }
        }
      } else if (tName === 'rollback_last_backup') {
        if (replayActive) {
          result = {
            ok: false,
            blocked: true,
            replayMuted: true,
            error: '当前处于历史回溯模式，禁止回滚三库快照',
            reason: '当前处于历史回溯模式，禁止回滚三库快照',
          };
        } else if (isAlertTurn) {
          result = { ok: false, blocked: true, alertMuted: true, code: 'ALERT_TURN_WRITE_BLOCKED', reason: '后台定时/预警播报轮次禁止回滚三库快照' };
        } else if (lvl < 2) {
          result = { blocked: true, reason: '需 L2 及以上权限才可回滚备份' };
        } else if (checkAutonomousEntitlement()) {
          const entDenied = checkAutonomousEntitlement();
          result = {
            ok: false,
            blocked: true,
            statusCode: 402,
            code: entDenied.code || 'UPGRADE_REQUIRED',
            feature: entDenied.feature || 'slime_bot_autonomous',
            requiredTier: entDenied.requiredTier || 'pro',
            error: entDenied.message,
            reason: entDenied.message,
          };
        } else {
          const backupId = tArgs.backupId || current.lastBackupId || listBackups()[0]?.backupId || '';
          const spec = {
            id: `act-${crypto.randomUUID()}`,
            kind: 'rollback_backup',
            label: `回滚三库快照 ${backupId || '最近一次'}`,
            payload: { backupId },
            status: 'pending',
          };
          if (lvl >= 3 && !approvalLocked) {
            const applied = await executeMutationOrWatchlistAction(spec, storagePath);
            appliedActions.push({ ...spec, status: 'applied', backupId: applied.backupId, summary: applied.summary });
            rememberBackup(applied.backupId);
            result = { ok: true, mode: 'L3_AUTO_ROLLED_BACK', label: applied.label };
          } else {
            spec.mode = approvalLocked ? 'APPROVAL_LOCK_REQUIRED' : 'L2_PENDING_USER_APPROVAL';
            proposedActions.push(spec);
            result = { ok: true, mode: spec.mode, label: spec.label };
          }
        }
      } else {
        result = { error: `未知工具: ${tName}` };
      }
    } catch (err) {
      result = { ok: false, error: err.message };
    }

    return { tool: tName, result, args: tArgs, latencyMs: Date.now() - started };
  };

  const rawPreloadedJson = JSON.stringify(preloadedBlock);
  const cappedPreloadedJson =
    rawPreloadedJson.length > 18000 ? rawPreloadedJson.slice(0, 18000) + '\n（预取资料已按上下文预算截断）' : rawPreloadedJson;
  const prefetchPrompt = `=== 第0轮预取资料（仅作证据，按数据日期引用） ===\n${cappedPreloadedJson}`;
  const formatTraceItem = ({ tool, result }, index) => {
    const maxChars = tool === 'compare_stocks' ? 24000 : 6400;
    const value = tool === 'get_card_detail' && liveQuestion
      ? require('./kb/kb-chat-context.cjs').compactDetail(result, maxChars)
      : tool === 'search_knowledge' && liveQuestion
        ? require('./kb/kb-chat-context.cjs').compactSearch(result, maxChars) : result;
    const raw = JSON.stringify(value ?? null);
    return `[工具${index + 1}: ${tool}]\n${raw.length > maxChars ? raw.slice(0, maxChars) + '\n（此结果已截断）' : raw}`;
  };
  const renderTrace = () => toolTrace.map((item, index) => formatTraceItem(item, index)).join('\n\n');

  const maxToolRounds = cutoffLocked ? 0 : 4;
  // Fit all CLI calls inside the web client's 900 s deadline, including a
  // forced final answer. Preserve the existing per-call limit for other modes.
  const longCli = liveQuestion && isReviewCli(chatProvider);
  const cliDeadline = Date.now() + 1200000;
  const roundTimeout = () => longCli ? Math.max(1, Math.min(240000, cliDeadline - Date.now())) : 120000;
  let incompleteReason = '';
  const hasEffects = () => learnedMemories.length || correction || proposedActions.length || appliedActions.length || toolTrace.some(t=>SERIAL_TOOLS.has(t.tool) && t.result?.blocked!==true);
  // 真多轮增量 messages[]：REST API 直接复用前轮 KV 前缀缓存，同时保留完整 userPrompt 兼容 CLI 与既有单测
  const baseRoundZeroContent = `=== 近期对话上下文 ===\n${recentHistory}\n\n${prefetchPrompt}\n\n${cutoffLocked
    ? '当前为分时截止点纯文本播报模式，工具调用已彻底关闭。请仅基于上方已过门禁的快照与活跃假设直接输出 {"type":"final","reply":"自然语言播报","mood":"calm","uiAction":"none"}。'
    : '需要数据时输出 tool_call 或 tool_calls。信息充足时输出 final。'}`;
  const conversationMessages = [{ role: 'user', content: baseRoundZeroContent }];
  // The second reader sees the question alone, concurrently with round zero.
  // Wait for it even if the draft fails. Never stream or persist its prose.
  if (reviewTurn) assertReviewCurrent();
  const challenger = reviewTurn && require('./kb/kb-blind-challenge.cjs');
  const blindTask = challenger && challenger.complex(userText)
    ? challenger.independentQuestion(userText, request=>invokeModel({...pinned,...request}))
    : null;
  let independent;

  for (let round = 0; round <= maxToolRounds; round++) {
    assertHistoryCurrent();
    if (reviewTurn) onPhase?.(round === 0 ? 'draft' : 'evidence');
    const toolTraceText = renderTrace();
    const traceBlock = toolTraceText ? `\n\n=== 已调用工具返回结果 ===\n${toolTraceText}` : '';
    const roundDeltaCb = !reviewTurn && typeof onDelta === 'function'
      ? (ev) => onDelta({ ...ev, round })
      : null;
    let obj;
    try {
      const pending = invokeModel({
        providerOverride: frozenProviderId,
        ...pinned,
        disallowCliProvider: Boolean(cutoffLocked || replayActive),
        systemPrompt: reviewTurn ? systemPrompt + '\n' + reviewer.draftingGuidance : systemPrompt,
        messages: conversationMessages.map((m) => ({ ...m })),
        userPrompt: `=== 近期对话上下文 ===\n${recentHistory}\n\n${prefetchPrompt}${traceBlock}\n\n${cutoffLocked
          ? '当前为分时截止点纯文本播报模式，工具调用已彻底关闭。请仅基于上方已过门禁的快照与活跃假设直接输出 {"type":"final","reply":"自然语言播报","mood":"calm","uiAction":"none"}。'
          : round < maxToolRounds
            ? '需要数据时输出 tool_call 或 tool_calls。信息充足时输出 final。'
            : '工具轮次已结束。根据已有证据直接输出 {"type":"final",...}。'}`,
        onDelta: roundDeltaCb,
        expectJson: true,
        disableWebSearch: Boolean(replayActive || cutoffLocked || (noExternal && !isReviewCli(chatProvider))),
        timeoutMs: roundTimeout(),
        allowToolProtocol: !cutoffLocked,
      });
      if (round === 0 && blindTask) {
        const [draft, challenge] = await Promise.allSettled([pending, blindTask]);
        assertReviewCurrent();
        if (draft.status === 'rejected') throw draft.reason;
        if (challenge.status === 'rejected') throw challenge.reason;
        independent = challenge.value;
        if (independent.blocked) throw independent.blocked;
        if (independent.response) modelRuns.push(independent.response);
        modelRes = draft.value;
      } else modelRes = await pending;
      modelRuns.push(modelRes);
      obj = parseBotReply(modelRes.rawText);
    } catch (err) {
      if (err?.code === 'CUTOFF_CLI_BLOCKED' || err?.code === 'CLI_WEB_SEARCH_BLOCKED' || err?.code === 'REPLAY_CLI_BLOCKED') throw err;
      if (longCli) {
        if (!hasEffects()) throw err;
        incompleteReason = '模型请求失败，未形成完整答复。请先核对本轮记忆、纠错或操作记录，避免重复执行。';
      } else if (!toolTrace.length) throw err;
      break;
    }

    if (!cutoffLocked && isToolRequest(obj) && round < maxToolRounds) {
      const candidates = obj.type === 'tool_call' ? [obj] : Array.isArray(obj.calls) ? obj.calls : obj.tool_calls;
      const calls = (Array.isArray(candidates) ? candidates : [])
        .filter((call) => typeof call?.tool === 'string' && call.tool.trim())
        .slice(0, 4)
        .map((call) => ({
          tool: call.tool.trim(),
          args:
            call.args && typeof call.args === 'object' && !Array.isArray(call.args)
              ? call.args
              : typeof call.args === 'string' && call.args.trim()
                ? { query: call.args.trim() }
                : {},
        }));
      if (calls.length === 0) {
        if (round < maxToolRounds) {
          // Malformed empty tool_calls batch: do not burn empty rounds
          const forcedEmpty = await invokeModel({
            providerOverride: frozenProviderId,
            ...pinned,
            disallowCliProvider: Boolean(cutoffLocked || replayActive),
            systemPrompt: '你负责整理投研答复。请基于已有证据直接输出 {"type":"final","reply":"自然语言答复","mood":"calm","uiAction":"none"}。',
            userPrompt: `当前问题：${userText}\n\n${prefetchPrompt}${traceBlock}`,
            onDelta: roundDeltaCb,
            expectJson: true,
            disableWebSearch: Boolean(replayActive || cutoffLocked || (noExternal && !isReviewCli(chatProvider))),
            timeoutMs: roundTimeout(),
            allowToolProtocol: false,
          }).catch((err) => {
            if (err?.code === 'CUTOFF_CLI_BLOCKED' || err?.code === 'CLI_WEB_SEARCH_BLOCKED' || err?.code === 'REPLAY_CLI_BLOCKED') throw err;
            return null;
          });
          if (forcedEmpty) {
            modelRes = forcedEmpty;
            modelRuns.push(forcedEmpty);
            obj = parseBotReply(forcedEmpty.rawText);
          }
        }
      } else {
        const startIdx = toolTrace.length;
        let pendingWrite = Promise.resolve();
        const traces = await Promise.all(calls.map((call) => {
          toolsUsed.push(call.tool);
          if (!SERIAL_TOOLS.has(call.tool)) return executeTool(call);
          const write = pendingWrite.then(() => executeTool(call));
          pendingWrite = write.then(() => undefined);
          return write;
        }));
        toolTrace.push(...traces);
        const deltaTraceText = traces.map((item, offset) => formatTraceItem(item, startIdx + offset)).join('\n\n');
        const nextRound = round + 1;
        conversationMessages.push(
          { role: 'assistant', content: String(modelRes.rawText || '') },
          {
            role: 'user',
            content: `=== 本轮工具返回结果 ===\n${deltaTraceText}\n\n${nextRound < maxToolRounds
              ? '需要数据时输出 tool_call 或 tool_calls。信息充足时输出 final。'
              : '工具轮次已结束。根据已有证据直接输出 {"type":"final",...}。'}`,
          }
        );
        continue;
      }
    }

    if (round === maxToolRounds && (isToolRequest(obj) || !obj)) {
      const forced = await invokeModel({
        providerOverride: frozenProviderId,
        ...pinned,
        disallowCliProvider: Boolean(cutoffLocked || replayActive),
        systemPrompt: cutoffLocked
          ? '你负责整理分时截止点投研播报。当前已彻底禁用所有工具调用，严禁输出 tool_call 或 tool_calls。仅基于下方已过门禁的盘中快照与活跃假设，只输出 {"type":"final","reply":"自然语言播报","mood":"calm","uiAction":"none"}。'
          : '你负责整理投研答复。工具轮次已结束，禁止调用任何工具。仅使用下方已取得的证据，引用卡号、数据日期和单位，明确缺失项以及待人工确认的写库动作。只输出 {"type":"final","reply":"自然语言答复","mood":"calm","uiAction":"none"}。',
        userPrompt: `当前问题：${userText}\n\n${prefetchPrompt}${traceBlock}`,
        onDelta: roundDeltaCb,
        expectJson: true,
        disableWebSearch: Boolean(replayActive || cutoffLocked || (noExternal && !isReviewCli(chatProvider))),
        timeoutMs: roundTimeout(),
        allowToolProtocol: false,
      }).catch((err) => {
        if (err?.code === 'CUTOFF_CLI_BLOCKED' || err?.code === 'CLI_WEB_SEARCH_BLOCKED' || err?.code === 'REPLAY_CLI_BLOCKED') throw err;
        return null;
      });
      if (forced) {
        modelRes = forced;
        modelRuns.push(forced);
      }
      obj = parseBotReply(forced?.rawText);
    }
    if ((obj?.type === 'final' || !obj?.type) && typeof obj?.reply === 'string' &&
        !/^\s*(?:```(?:json)?\s*)?[\[{]\s*["'{\[]/.test(obj.reply)) {
      finalReply = obj.reply.trim();
      if (obj.lessonId === lesson?.id) citedLessonId = obj.lessonId;
      finalMood = String(obj.mood || 'happy');
      finalUiAction = (reviewTurn || noExternal || replayActive || cutoffLocked) ? 'none' : String(obj.uiAction || 'none');
    }
    break;
  }

  if (!finalReply) {
    if (longCli && !hasEffects()) {
      const cliLabel = chatProvider === 'agy_cli' ? 'Antigravity CLI' : 'Codex CLI';
      throw Object.assign(new Error(`${cliLabel} 未返回可解析的最终答复，本次未完成。`), {code:'CLI_ANSWER_INCOMPLETE'});
    }
    finalReply = incompleteReason || (longCli ? '本轮未形成完整答复。请先核对本轮记忆、纠错或操作记录，避免重复执行。' : '这次未能生成有效答复。请重试。已有待确认或已执行操作会显示在下方。');
  }

  let answerReview;
  if (reviewTurn && !hasEffects() && isReviewCli(modelRes?.provider)) {
    const reviewed = await reviewer.reviewAnswer({
      question:userText, draft:finalReply, day:reviewDay, scope:inputScope,
      independent,extracts:extractSet,
      preload:cappedPreloadedJson,
      traces:toolTrace.map((t,i)=>({wire:formatTraceItem(t,i), tool:t.tool, index:i+1})),
      remainingMs:()=>cliDeadline-Date.now(),
      assertCurrent:assertReviewCurrent,
      onPhase,
      crossSearch:reviewRoot && !inputScope ? context=>require('./kb/kb-challenge-search.cjs').findChallenges(reviewRoot,context) : null,
      resolveSource:reviewRoot ? require('./kb/kb-review-evidence.cjs').sourceGuard(reviewRoot,reviewDay) : null,
      lookup:reviewRoot && !inputScope ? query=>{
        const extra = require('./kb/kb-chat-context.cjs').prepare(reviewRoot,query,reviewDay,undefined,{keyword:true});
        if (extra?.unstableIds?.length) throw new Error('补查期间卡片版本变化，请重新提问。');
        return extra;
      } : null,
      invoke:async request=>{
        const response = await invokeModel({...pinned,...request,nodeName:'answer_review',
          expectJson:true,allowToolProtocol:false});
        modelRuns.push(response);
        return response;
      },
    });
    assertReviewCurrent();
    answerReview = reviewed.review;
    answerReview.draftModel={model:modelRes.model,codexRuntime:modelRes.codexRuntime,agyRuntime:modelRes.agyRuntime,callId:modelRes.callId};
    if(answerReview.status==='checked')modelRes=modelRuns.at(-1);
    finalReply = reviewed.content;
    if (answerReview.status !== 'checked') {
      finalUiAction = 'none';
      finalMood = 'calm';
    }
  }
  const latestMarket = toolTrace.findLast(item => item.tool === 'get_market_breadth' && item.result?.ok)?.result || preloadedBlock.market;
  const replyEvidence = suppliedEvidence || (task === 'index_turnover' ? turnoverToolEvidence(latestMarket, userText) : null);
  let answerCheck = replyEvidence && task ? checkAnswer(task, userText, replyEvidence, finalReply) : null;
  let correctedBeforeDelivery = false;
  if (lesson && answerCheck?.status === 'failed') {
    const evaluated = classifyOutcome(task, userText, replyEvidence);
    if (evaluated.reply) {
      finalReply = evaluated.reply;
      answerCheck = checkAnswer(task, userText, replyEvidence, finalReply);
      correctedBeforeDelivery = true;
    }
  }
  if (lesson && !replyEvidence) {
    const reason = task === 'disclosure' ? '缺少可核对的首次披露时刻与核验时点' : '缺少匹配指数代码、交易日和金额单位的资料';
    finalReply = `待核。${reason}。`;
    answerCheck = { status: 'unverified', reason };
  }
  const botMsg = {
    id: `msg-a-${crypto.randomUUID()}`,
    role: 'assistant',
    content: finalReply,
    mood: finalMood,
    uiAction: finalUiAction,
    createdAt: nowISO(),
    toolsUsed: [...new Set(toolsUsed)],
    modelUsed: modelRes?.model,
    providerUsed: modelRes?.provider,
    ...(modelRes?.codexRuntime && {codexRuntime:modelRes.codexRuntime}),
    ...(answerReview && {answerReview}),
    ...(liveQuestion && toolTrace.some(t=>['get_card_detail','search_knowledge'].includes(t.tool)) && {
      evidenceTools:toolTrace.flatMap((item,index)=>['get_card_detail','search_knowledge'].includes(item.tool)
        ? [{index:index+1,tool:item.tool,sha256:require('./kb/kb-evidence.cjs').hash(formatTraceItem(item,index))}]
        : []),
    }),
    ...(chatPack && {cardPrefetch:{
      day:chatPack.block.day,
      sourceOverlap:chatPack.block.sourceOverlap || [],
      linkedForReview:chatPack.block.linkedForReview || [],
      sources:chatPack.cardSources,
      gaps:chatPack.block.gaps,
      omitted:chatPack.block.cards.map(({id,omitted}) => ({id,omitted})),
    }}),
    preloadedSources,
    learnedMemories,
    ...(lesson && { learningLessonId: lesson.id }),
    proposedActions,
    appliedActions,
    ...(replayActive ? { isReplaying: true, ...(resolvedStudyDate ? { asOfDate: resolvedStudyDate } : {}) } : {}),
  };

  const savedMessages = persistReply(botMsg, {
    lesson, evidence: replyEvidence, sources: preloadedSources.map(item => item?.source || item?.label || item),
    tools: toolTrace, references: memoryContext?.references || [], modelRuns,
    assessment: answerCheck ? { ...answerCheck, used: Boolean(citedLessonId) || correctedBeforeDelivery, correctedBeforeDelivery }
      : { status: 'unverified', used: Boolean(citedLessonId) },
  });
  const liveSavedMessages = (savedMessages || []).filter(
    (msg) => !msg.localCardQuery && !isAlertMessage(msg) && !isReplayTaggedMessage(msg)
  );
  if (canLearn && !botMsg.learningExcluded && !declared.length && !correction && !toolsUsed.includes('memory_forget')) {
    // 2) 零浪费后台异步提炼（启发式未检测到个人偏好信号时 0 LLM Token，且严格排除回溯消息）
    const recentLive = liveSavedMessages.slice(-6);
    if (recentLive.length > 0) {
      memoryService.scheduleBackgroundMemoryDistill({
        messages: recentLive,
        source: 'auto_distill',
        providerOverride,
        workspaceGuard: memoryGuard,
      });
    }
  }

  const ticker = !replayActive && !cutoffLocked && finalUiAction === 'show_ticker' && effectiveLevel >= 1
    ? await getMiniTickerSnapshot(false).catch(() => null) : null;
  return {
    ok: true,
    message: botMsg,
    libraryChanged: appliedActions.some((a) => a.kind === 'library_mutation' || a.kind === 'rollback_backup'),
    state: getBotState(storagePath),
    ticker,
  };
}

const inFlightApprovals = new Map();

async function approveBotAction(arg1 = {}, arg2 = undefined) {
  const opts =
    typeof arg1 === 'string'
      ? (arg2 && typeof arg2 === 'object'
          ? { ...arg2, storagePath: arg1.trim() || arg2.storagePath }
          : { storagePath: arg1.trim() })
      : (arg1 && typeof arg1 === 'object' ? arg1 : {});
  const {
    messageId,
    actionId,
    replayActive = false,
    isReplaying = false,
    asOfDate = null,
    replayAsOfDate = null,
    storagePath: explicitStoragePath,
  } = opts;
  const callerReplaying = Boolean(
    replayActive ||
    isReplaying ||
    normalizeValidCalendarDate(asOfDate) ||
    String(asOfDate || '').trim() ||
    normalizeValidCalendarDate(replayAsOfDate) ||
    String(replayAsOfDate || '').trim()
  );
  if (callerReplaying) {
    throw Object.assign(
      new Error('历史回溯模式下及回溯会话产生的变更提案禁止提交写入三库或实时配置'),
      { statusCode: 403, code: 'REPLAY_ACTION_BLOCKED', blocked: true, replayMuted: true }
    );
  }
  const entDenied = checkAutonomousEntitlement();
  if (entDenied) {
    throw Object.assign(new Error(entDenied.message || '当前档位未解锁 L2-L3 自主执行权益'), {
      statusCode: 402,
      ...entDenied,
    });
  }
  const storagePath =
    typeof explicitStoragePath === 'string' && explicitStoragePath.trim()
      ? explicitStoragePath.trim()
      : botStoragePath();
  const key = `${storagePath}\0${actionId}`;
  const findActionEntry = (store) => {
    for (const m of store.messages || []) {
      if (messageId && m.id !== messageId) continue;
      const action = (m.proposedActions || []).find((a) => a.id === actionId);
      if (action) return { message: m, action };
    }
    return null;
  };
  const findAction = (store) => findActionEntry(store)?.action || null;
  const entry = findActionEntry(loadBotStore(storagePath));
  const targetAct = entry?.action;
  if (!targetAct) throw new Error('未找到对应的待批准动作');
  const originReplaying = Boolean(
    isReplayTaggedMessage(entry?.message) ||
    targetAct?.isReplaying === true ||
    targetAct?.replayActive === true ||
    targetAct?.replayOriginated === true ||
    Boolean(String(targetAct?.asOfDate || '').trim())
  );
  if (originReplaying) {
    throw Object.assign(
      new Error('历史回溯模式下及回溯会话产生的变更提案禁止提交写入三库或实时配置'),
      { statusCode: 403, code: 'REPLAY_ACTION_BLOCKED', blocked: true, replayMuted: true }
    );
  }
  if (inFlightApprovals.has(key)) return inFlightApprovals.get(key);
  if (targetAct.status === 'applied') return { ok: true, alreadyApplied: true, state: getBotState(storagePath) };

  const approval = (async () => {
    const res = await executeMutationOrWatchlistAction(targetAct, storagePath);
    const current = loadBotStore(storagePath);
    const action = findAction(current);
    if (action) {
      action.status = 'applied';
      action.backupId = res.backupId || null;
      action.resultSummary = res.summary || res.label;
    }
    if (res.backupId) current.lastBackupId = res.backupId;
    saveBotStore(current, storagePath);
    return {
      ok: true,
      result: res,
      libraryChanged: targetAct.kind === 'library_mutation' || targetAct.kind === 'rollback_backup',
      state: getBotState(storagePath),
    };
  })();
  inFlightApprovals.set(key, approval);
  try {
    return await approval;
  } finally {
    inFlightApprovals.delete(key);
  }
}

async function undoBotBackup(arg1, arg2 = {}, arg3 = undefined) {
  const hasExplicitPathArg =
    arguments.length >= 3 || (arguments.length === 2 && typeof arg2 === 'string');
  const backupId = hasExplicitPathArg ? arg2 : arg1;
  const opts = (hasExplicitPathArg ? arg3 : arg2) || {};
  const storagePath =
    hasExplicitPathArg && typeof arg1 === 'string' && arg1.trim()
      ? arg1.trim()
      : typeof opts?.storagePath === 'string' && opts.storagePath.trim()
        ? opts.storagePath.trim()
        : botStoragePath();
  const callerReplaying = Boolean(
    opts?.replayActive ||
    opts?.isReplaying ||
    normalizeValidCalendarDate(opts?.asOfDate) ||
    String(opts?.asOfDate || '').trim() ||
    normalizeValidCalendarDate(opts?.replayAsOfDate) ||
    String(opts?.replayAsOfDate || '').trim()
  );
  if (callerReplaying) {
    throw Object.assign(
      new Error('历史回溯模式下及回溯会话产生的备份快照禁止回滚三库'),
      { statusCode: 403, code: 'REPLAY_ACTION_BLOCKED', blocked: true, replayMuted: true }
    );
  }
  const store = loadBotStore(storagePath);
  const targetId = backupId || store.lastBackupId;
  const matchingMessage = targetId
    ? (store.messages || []).find(
        (m) =>
          m?.backupId === targetId ||
          (m?.proposedActions || []).some((a) => a?.backupId === targetId) ||
          (m?.appliedActions || []).some((a) => a?.backupId === targetId)
      )
    : null;
  const originReplaying = Boolean(matchingMessage && isReplayTaggedMessage(matchingMessage));
  if (callerReplaying || originReplaying) {
    throw Object.assign(
      new Error('历史回溯模式下及回溯会话产生的备份快照禁止回滚三库'),
      { statusCode: 403, code: 'REPLAY_ACTION_BLOCKED', blocked: true, replayMuted: true }
    );
  }
  const lockEnabled = store.config?.requireApprovalForLibraryMutations !== false;
  if (lockEnabled && opts?.confirm !== true) {
    const err = new Error('三库写操作人工确认锁已开启：回滚备份须传入 confirm=true 显式确认。');
    err.statusCode = 403;
    throw err;
  }
  if (!targetId) throw new Error('未找到可撤回的团子写库快照');
  const res = restoreBackup(targetId, { actor: 'slime_bot' });
  return { ok: true, restoredFrom: targetId, newBackupId: res.backupId, state: getBotState(storagePath) };
}

async function launchDesktopSlimePet(port, opts = {}) {
  hydrateNativePetRuntimeFromDisk();
  mergeNativeReceiptIntoState();
  const webTabId = opts && opts.webTabId ? String(opts.webTabId).trim().slice(0, 80) : null;
  if (webTabId) {
    delete nativePetRuntime.webTabs[webTabId];
  }

  // 收回过渡期严禁发起新启动或唤醒：直接复核持久化存活收回目标 + 实时快照，杜绝被其他磁盘回执覆盖绕过！
  const directRecallTarget = nativePetRuntime.native.recallTarget;
  const directRecallAlive = Boolean(
    directRecallTarget && directRecallTarget.pid && isPidAlive(directRecallTarget.pid)
  );
  const preStatus = getDesktopPetStatus();
  if (directRecallAlive || preStatus.recalling) {
    return {
      ok: false,
      launched: false,
      owner: 'native',
      desktopPetActive: true,
      recalling: true,
      isolatedDesktop: false,
      reason: 'recall_in_progress',
      ownerEpoch: preStatus.ownerEpoch,
      effectiveRevision: preStatus.effectiveRevision,
      nativePetCapability: preStatus.nativePetCapability,
      error: '正在收回当前桌面悬浮伙伴，请等待退出确认后再重新移出。',
      message: '正在收回当前桌面悬浮伙伴，请等待退出确认后再重新移出。',
    };
  }

  if (getRuntimePlatform() !== 'win32') {
    const cap = await probeNativePetCapability(false);
    const liveSt = getDesktopPetStatus();
    return {
      ok: false,
      launched: false,
      owner: liveSt.owner,
      desktopPetActive: liveSt.active,
      recalling: liveSt.recalling,
      pipActive: liveSt.pipActive,
      pipTabId: liveSt.pipTabId,
      pipWindowId: liveSt.pipWindowId,
      isolatedDesktop: false,
      reason: 'non_windows',
      ownerEpoch: liveSt.ownerEpoch,
      effectiveRevision: liveSt.effectiveRevision,
      nativePetCapability: cap,
      message: '独立透明桌面挂件仅支持 Windows 系统，请直接使用浏览器置顶悬浮窗（画中画）。',
    };
  }
  const exe = getDesktopPetExePath();
  if (!exe) {
    const cap = await probeNativePetCapability(false);
    const liveSt = getDesktopPetStatus();
    return {
      ok: false,
      launched: false,
      owner: liveSt.owner,
      desktopPetActive: liveSt.active,
      recalling: liveSt.recalling,
      pipActive: liveSt.pipActive,
      pipTabId: liveSt.pipTabId,
      pipWindowId: liveSt.pipWindowId,
      isolatedDesktop: false,
      reason: 'missing_exe',
      ownerEpoch: liveSt.ownerEpoch,
      effectiveRevision: liveSt.effectiveRevision,
      nativePetCapability: cap,
      message: '未找到桌面史莱姆挂件程序（桌面史莱姆团子.exe），请先运行编译构建或改用浏览器置顶悬浮窗。',
    };
  }

  const targetPort = Number(port || process.env.PORT || 3721);
  const launchToken = `lt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const reqRecord = {
    status: 'pending',
    prechecked: false,
    precheckInstanceId: null,
    precheckPid: null,
    ack: null,
    createdAt: Date.now(),
  };
  launchRequests.set(launchToken, reqRecord);

  let exitCode = null;
  let exitedAt = 0;
  let spawnErr = null;
  let succeeded = false;
  try {
    const petStateDir = resolveDesktopPetStateDir();
    const child = nativePetEnv.spawnFn(exe, [String(targetPort), '--launch-token', launchToken], {
      cwd: path.dirname(exe),
      env: {
        ...process.env,
        SRW_STATE_DIR: process.env.SRW_STATE_DIR || petStateDir,
        SRW_DATA_DIR: process.env.SRW_DATA_DIR || petStateDir,
      },
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
    });
    child.on('error', (err) => {
      spawnErr = err;
    });
    child.on('exit', (code) => {
      exitCode = code;
      exitedAt = Date.now();
    });
    if (typeof child.unref === 'function') child.unref();

    const deadline = Date.now() + Number(nativePetEnv.launchTimeoutMs || 2200);
    while (Date.now() < deadline) {
      if (spawnErr) break;
      mergeNativeReceiptIntoState();
      if (reqRecord.status === 'closed' || reqRecord.status === 'cancelled') {
        break;
      }
      // 返回成功前必须复核：本 launchToken 已收到显窗确认（shown/wake），且该实例当前仍存活、未被墓碑化/收回、且真实持有服务端所有权！
      const nowCheck = Date.now();
      if (
        reqRecord.status === 'acked' &&
        reqRecord.ack &&
        reqRecord.ack.shown === true &&
        !isLaunchTokenCancelled(launchToken, nowCheck) &&
        !isInstanceTombstoned(reqRecord.ack.instanceId, nowCheck) &&
        nativePetRuntime.native.active === true &&
        nativePetRuntime.native.stage === 'shown' &&
        nativePetRuntime.native.pid === reqRecord.ack.pid &&
        nativePetRuntime.native.instanceId === reqRecord.ack.instanceId &&
        !nativePetRuntime.native.recallTarget &&
        isPidAlive(reqRecord.ack.pid)
      ) {
        const ack = reqRecord.ack;
        succeeded = true;
        // 仅当由本服务端亲手拉起并确认显窗成功时更新后端能力缓存
        capabilityCache = {
          probed: true,
          canLaunchNative: true,
          isolatedDesktop: false,
          hasDesktopPet: true,
          windowStation: ack.windowStation,
          desktop: ack.desktop,
          sessionId: ack.sessionId,
          reason: 'interactive_desktop',
        };
        return {
          ok: true,
          launched: true,
          desktopPetActive: true,
          recalling: false,
          isolatedDesktop: false,
          wokenExisting: Boolean(ack.wokenExisting),
          desktop: ack.desktop,
          windowStation: ack.windowStation,
          pid: ack.pid,
          instanceId: ack.instanceId,
          launchToken,
          exe,
          port: targetPort,
          ownerEpoch: nativePetRuntime.ownerEpoch,
          nativePetCapability: { ...capabilityCache },
          message: ack.wokenExisting
            ? '已置顶桌面悬浮伙伴并保持网页内单宠唯一！（底部栏可一键收回网页）'
            : '已移出到 Windows 桌面悬浮并自动隐藏网页挂件！（最小化或关闭浏览器均常驻，底部栏可一键收回）',
        };
      }

      // 若子进程返回退出码 2 或探测写入非交互回执，明确判定为隔离桌面
      const receipt = safeReadJsonFile(getNativePetReceiptFilePath());
      if (
        exitCode === 2 ||
        (receipt && receipt.launchToken === launchToken && receipt.interactive === false)
      ) {
        reqRecord.status = 'cancelled';
        nativePetRuntime.cancelledLaunchTokens[launchToken] = Date.now();
        persistNativePetState();
        capabilityCache = {
          probed: true,
          canLaunchNative: false,
          isolatedDesktop: true,
          hasDesktopPet: true,
          windowStation: receipt?.windowStation || '',
          desktop: receipt?.desktop || 'non-interactive',
          sessionId: receipt?.sessionId ?? null,
          reason: 'isolated_desktop',
        };
        // 严禁硬编码 desktopPetActive=false：若用户已手动双击运行正常桌面原生桌宠，失败响应必须如实回传当前所有权！
        const liveIsoStatus = getDesktopPetStatus();
        return {
          ok: true,
          launched: false,
          owner: liveIsoStatus.owner,
          desktopPetActive: liveIsoStatus.active,
          recalling: liveIsoStatus.recalling,
          pipActive: liveIsoStatus.pipActive,
          pipTabId: liveIsoStatus.pipTabId,
          pipWindowId: liveIsoStatus.pipWindowId,
          isolatedDesktop: true,
          desktop: capabilityCache.desktop,
          windowStation: capabilityCache.windowStation,
          reason: 'isolated_desktop',
          ownerEpoch: liveIsoStatus.ownerEpoch,
          effectiveRevision: liveIsoStatus.effectiveRevision,
          exe,
          port: targetPort,
          nativePetCapability: { ...capabilityCache },
          message: liveIsoStatus.active
            ? '桌面悬浮伙伴已在正常运行中；因当前后端在隔离终端运行，无法跨桌面远程唤醒，请点击系统托盘图标找回或用「启动工作台.bat」启动。'
            : '当前后端运行在非交互/隔离终端桌面，原生 .exe 无法跨桌面弹出；请使用浏览器置顶悬浮窗，或用「启动工作台.bat」在正常桌面启动！',
        };
      }

      // 若子进程已退出（含 exit 0）：若为重复唤醒，留 320ms 给主实例完成带 token 回执；超时未确认则严格失败，绝不假成功！
      if (exitCode !== null && Date.now() - exitedAt >= (exitCode === 0 ? 320 : 40)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 55));
    }

    // 未在时限内收到显窗确认（或实例已关闭/被取消）：写入取消令牌与预注册实例墓碑，并撤销未显窗的预占所有权！
    const cancelNow = Date.now();
    const closedBeforeLaunch = reqRecord.status === 'closed';
    if (!closedBeforeLaunch) {
      reqRecord.status = 'cancelled';
    }
    nativePetRuntime.cancelledLaunchTokens[launchToken] = cancelNow;
    if (reqRecord.precheckInstanceId) {
      nativePetRuntime.closedInstances[reqRecord.precheckInstanceId] = cancelNow;
      if (
        nativePetRuntime.native.instanceId === reqRecord.precheckInstanceId &&
        nativePetRuntime.native.stage !== 'shown'
      ) {
        nativePetRuntime.native.active = false;
        nativePetRuntime.native.stage = 'idle';
        nativePetRuntime.native.pid = null;
        nativePetRuntime.native.instanceId = null;
        nativePetRuntime.native.handoffPendingPipWindowId = null;
        nativePetRuntime.ownerEpoch += 1;
      }
    }
    persistNativePetState();

    const afterStatus = getDesktopPetStatus();
    if (spawnErr) {
      return {
        ok: false,
        launched: false,
        desktopPetActive: afterStatus.active,
        recalling: afterStatus.recalling,
        isolatedDesktop: false,
        reason: 'spawn_error',
        ownerEpoch: afterStatus.ownerEpoch,
        error: `启动桌面悬浮伙伴失败：${spawnErr.message}`,
        message: `启动桌面悬浮伙伴失败：${spawnErr.message}`,
      };
    }

    return {
      ok: false,
      launched: false,
      desktopPetActive: afterStatus.active,
      recalling: afterStatus.recalling,
      isolatedDesktop: false,
      reason: closedBeforeLaunch ? 'closed_before_ready' : exitCode !== null ? 'exited_without_ack' : 'launch_timeout',
      exitCode,
      launchToken,
      ownerEpoch: afterStatus.ownerEpoch,
      exe,
      port: targetPort,
      nativePetCapability: getDefaultCapabilitySnapshot(),
      error: '未能核实桌面悬浮窗口就绪（实例已关闭、进程退出或启动超时），已取消该次启动并保留网页内挂件。',
      message: '未能核实桌面悬浮窗口就绪（实例已关闭、进程退出或启动超时），已取消该次启动并保留网页内挂件。',
    };
  } finally {
    if (!succeeded && reqRecord.status === 'pending') {
      const cancelNow = Date.now();
      reqRecord.status = 'cancelled';
      nativePetRuntime.cancelledLaunchTokens[launchToken] = cancelNow;
      if (reqRecord.precheckInstanceId) {
        nativePetRuntime.closedInstances[reqRecord.precheckInstanceId] = cancelNow;
        if (
          nativePetRuntime.native.instanceId === reqRecord.precheckInstanceId &&
          nativePetRuntime.native.stage !== 'shown'
        ) {
          nativePetRuntime.native.active = false;
          nativePetRuntime.native.stage = 'idle';
          nativePetRuntime.native.pid = null;
          nativePetRuntime.native.instanceId = null;
          nativePetRuntime.native.handoffPendingPipWindowId = null;
          nativePetRuntime.ownerEpoch += 1;
        }
      }
      persistNativePetState();
    }
    launchRequests.delete(launchToken);
  }
}

/**
 * 轻量告警流增量读取（供 SSE / 定时轮询消费，避免每 20s 重传全量聊天历史与角色元数据）
 */
function getBotAlertFeedDelta({
  sinceId = '',
  sinceTs = '',
  limit = 50,
  storagePath = botStoragePath(),
} = {}) {
  const store = loadBotStore(storagePath);
  const feed = Array.isArray(store.alertFeed) ? store.alertFeed : [];
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const cleanSinceId = String(sinceId || '').trim();
  const cleanSinceTs = String(sinceTs || '').trim();

  let delta = feed;
  if (cleanSinceId) {
    const idx = feed.findIndex((a) => a && a.id === cleanSinceId);
    if (idx !== -1) {
      delta = feed.slice(idx + 1);
    } else if (cleanSinceTs) {
      delta = feed.filter((a) => a && String(a.createdAt || '') > cleanSinceTs);
    }
  } else if (cleanSinceTs) {
    delta = feed.filter((a) => a && String(a.createdAt || '') > cleanSinceTs);
  }

  const hasMore = delta.length > cap;
  const alerts = hasMore ? delta.slice(-cap) : delta;
  const last = feed.length > 0 ? feed[feed.length - 1] : null;
  const unreadCount = feed.reduce((acc, a) => acc + (a && !a.read ? 1 : 0), 0);

  return {
    ok: true,
    alerts,
    unreadCount,
    totalCount: feed.length,
    latestId: last?.id || null,
    latestCreatedAt: last?.createdAt || null,
    hasMore,
  };
}

function getBotState(storagePath = botStoragePath()) {
  const store = loadBotStore(storagePath);
  const dp = getDesktopPetStatus();
  return {
    ok: true,
    // Keep legacy uploads in the local store, out of recurring state responses.
    config: { ...store.config, customAvatarDataUrl: '' },
    messages: boundStoreMessages(store.messages, 30),
    alertFeed: store.alertFeed,
    unreadAlertCount: store.alertFeed.filter((alert) => !alert.read).length,
    lastBackupId: store.lastBackupId,
    permissionLevels: PERMISSION_LEVELS,
    personaPresets: PERSONA_PRESETS,
    mascotCatalog: MASCOT_CATALOG,
    capabilities: BOT_CAPABILITIES,
    localContrastAvailable:PATHS.kbMode === 'v2',
    localCardLookupConfigured:Boolean(PATHS.kbMode === 'v2' && process.env.SRW_KB_QWEN_PYTHON &&
      process.env.SRW_KB_QWEN_CACHE),
    hasDesktopPet: dp.hasDesktopPet,
    owner: dp.owner,
    ownerEpoch: dp.ownerEpoch,
    effectiveRevision: dp.effectiveRevision,
    desktopPetActive: dp.active,
    desktopPetRecalling: dp.recalling,
    desktopPetPid: dp.pid,
    desktopPetIsolated: dp.isolatedDesktop,
    pipActive: dp.pipActive,
    pipTabId: dp.pipTabId,
    pipWindowId: dp.pipWindowId,
    nativePetCapability: dp.nativePetCapability,
    memoryBadge: getMemoryBadgeSummary(),
  };
}

function _configureNativePetForTest(overrides = {}) {
  if ('stateFilePath' in overrides) nativePetEnv.stateFilePath = overrides.stateFilePath;
  if ('receiptFilePath' in overrides) nativePetEnv.receiptFilePath = overrides.receiptFilePath;
  if ('exePathOverride' in overrides) nativePetEnv.exePathOverride = overrides.exePathOverride;
  if ('platformOverride' in overrides) nativePetEnv.platformOverride = overrides.platformOverride;
  if ('spawnFn' in overrides) nativePetEnv.spawnFn = overrides.spawnFn || spawn;
  if ('execFileFn' in overrides) nativePetEnv.execFileFn = overrides.execFileFn || execFile;
  if ('pidAliveFn' in overrides) nativePetEnv.pidAliveFn = overrides.pidAliveFn;
  if ('launchTimeoutMs' in overrides) nativePetEnv.launchTimeoutMs = overrides.launchTimeoutMs ?? 2200;
  if (overrides.resetMemory) {
    nativePetRuntime = createEmptyNativePetRuntime();
    launchRequests = new Map();
    if (!overrides.keepCapabilityCache) {
      capabilityCache = null;
      capabilityProbePromise = null;
    }
  }
}

module.exports = {
  PERMISSION_LEVELS,
  PERSONA_PRESETS,
  MASCOT_CATALOG,
  BOT_CAPABILITIES,
  botStoragePath,
  getBotState,
  getBotAlertFeedDelta,
  updateBotConfig,
  appendProactiveBotMessage,
  clearBotHistory,
  markAlertFeedRead,
  clearAlertFeed,
  getMiniTickerSnapshot,
  getMarketBreadthSnapshot,
  getShortTermCycleSnapshot,
  runMarketNewsTool,
  buildPreloadedContext,
  runBotChat,
  findLearningAnswer,
  executeMutationOrWatchlistAction,
  approveBotAction,
  undoBotBackup,
  launchDesktopSlimePet,
  probeNativePetCapability,
  getDesktopPetStatus,
  recordDesktopPetStatus,
  recallDesktopSlimePet,
  clearBotRuntimeCaches,
  resolveDesktopPetStateDir,
  getDesktopPetStateFilePath,
  getNativePetReceiptFilePath,
  _configureNativePetForTest,
};
