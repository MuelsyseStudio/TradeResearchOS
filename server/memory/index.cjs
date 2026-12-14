'use strict';

/**
 * SRW Agent Memory System 统一对外门面（server/memory/index.cjs）
 *
 * - 统一协调本地 Markdown+FTS5 真源引擎、零幻觉实盘行为画像、异步提炼/压缩前刷盘与可插拔外部扩展槽；
 * - 接入 app-paths.cjs 工作空间切换钩子，确保多工作空间 100% 物理隔离；
 * - 向 SlimeBot（读写）、AI 日度复盘（只读）、AI 个股研判/投委会（只读）提供严格受控的 Prompt 编译块。
 */

const fs = require('node:fs');
const { parseIntelCutoff } = require('../phase3-intel-bridge.cjs');
const {searchEntriesInMemory} = require('./memory-sqlite.cjs');
const path = require('node:path');
const { getActiveProjectRootReadOnly, registerWorkspaceChangeHook } = require('../app-paths.cjs');
const { MEMORY_CATEGORIES, VALID_CATEGORY_IDS, nowOffsetISO } = require('./memory-schema.cjs');
const { computeBehavioralHardProfile, invalidateBehavioralProfileCache } = require('./behavioral-profile.cjs');
const { distillMemoriesFromConversation, hasPersonalMemorySignal } = require('./memory-distiller.cjs');
const { normalizeTaskScope, resolveMemoryAt } = require('./memory-context.cjs');
const {
  CORE_MD_FILENAME,
  EPISODES_FILENAME,
  SQLITE_INDEX_FILENAME,
  MEMORY_CONFIG_FILENAME,
  getMemoryPaths,
  loadMemoryConfigRaw,
  getSafeMemoryConfig,
  saveMemoryConfig,
  localProvider,
  externalProvider,
} = require('./provider-registry.cjs');

let workspaceGeneration = 1;
let lastLearnedByWorkspace = new Map(); // workspaceKey -> { ts, items: [...] }
const distillInFlightCounts = new Map(); // normalizedWorkspaceKey -> refCount
const memoryWriteQueues = new Map(); // normalizedWorkspaceKey -> tail Promise

function normalizeMemoryWorkspaceKey(workspaceKeyOrRoot) {
  const raw = workspaceKeyOrRoot ? String(workspaceKeyOrRoot).trim() : '';
  const resolved = path.resolve(raw || getActiveProjectRootReadOnly());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * S4-07：按 workspaceKey 隔离的进程内异步互斥写队列，防止并发记忆写盘互相覆盖
 */
function withMemoryWorkspaceWriteLock(workspaceKeyOrRoot, fn) {
  const lockKey = normalizeMemoryWorkspaceKey(workspaceKeyOrRoot);
  const prev = memoryWriteQueues.get(lockKey) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.catch(() => {});
  memoryWriteQueues.set(lockKey, tail);
  tail.finally(() => {
    if (memoryWriteQueues.get(lockKey) === tail) {
      memoryWriteQueues.delete(lockKey);
    }
  });
  return run;
}

function getMemoryWorkspaceGuard() {
  return {
    workspaceKey: path.resolve(getActiveProjectRootReadOnly()),
    generation: workspaceGeneration,
  };
}

function isMemoryGuardActive(guard) {
  if (!guard) return true;
  return guard.generation === workspaceGeneration && guard.workspaceKey === path.resolve(getActiveProjectRootReadOnly());
}

function onMemoryWorkspaceChanged() {
  workspaceGeneration += 1;
  invalidateBehavioralProfileCache();
}

function onMemoryWorkspaceRestored() {
  onMemoryWorkspaceChanged();
  lastLearnedByWorkspace.clear();
  try {
    const { episodesPath } = getMemoryPaths('read');
    if (fs.existsSync(episodesPath)) {
      localProvider.rebuildIndex();
    }
  } catch {
    // non-fatal
  }
}

try {
  if (typeof registerWorkspaceChangeHook === 'function') {
    registerWorkspaceChangeHook(onMemoryWorkspaceChanged);
  }
} catch {
  // ignore
}

function recordRecentLearned(workspaceKey, committed = [], pending = []) {
  if (committed.length === 0 && pending.length === 0) return;
  const prev = lastLearnedByWorkspace.get(workspaceKey)?.items || [];
  const added = [
    ...committed.map((c) => ({
      id: c.entry.id,
      op: c.op,
      category: c.entry.category,
      content: c.entry.content,
      status: 'active',
      createdAt: nowOffsetISO(),
    })),
    ...pending.map((p) => ({
      id: p.id,
      op: 'PROPOSE_REDLINE',
      category: p.category,
      content: p.content,
      status: 'pending_approval',
      createdAt: nowOffsetISO(),
    })),
  ];
  lastLearnedByWorkspace.set(workspaceKey, {
    ts: Date.now(),
    items: [...added, ...prev].slice(0, 8),
  });
}

function getSuppressedMemoryMessages() {
  const suppressed = new Set();
  for (const entry of localProvider.listEntries({ includeDeleted: true })) {
    if (entry.status !== 'deleted') continue;
    for (const version of [entry, ...entry.revisions]) {
      if (version.sourceMessageId) suppressed.add(version.sourceMessageId);
    }
  }
  return suppressed;
}

function getMemoryBadgeSummary() {
  const wsKey = path.resolve(getActiveProjectRootReadOnly());
  const all = localProvider.listEntries();
  const activeCount = all.filter((e) => e.status === 'active').length;
  const pendingCount = all.filter((e) => e.status === 'pending_approval').length;
  const supersededCount = all.filter((e) => e.status === 'superseded').length;
  const recentBucket = lastLearnedByWorkspace.get(wsKey);
  const recentLearned =
    recentBucket && Date.now() - recentBucket.ts < 15 * 60 * 1000
      ? recentBucket.items.filter((item) => all.some((e) => e.id === item.id && e.status !== 'deleted')).slice(0, 4)
      : [];
  return { activeCount, pendingCount, supersededCount, recentLearned };
}

/**
 * 总览接口（100% 纯读零写盘）
 */
async function getMemoryOverview(opts = {}) {
  const cfg = getSafeMemoryConfig();
  const health = localProvider.healthCheck();
  const all = localProvider.listEntries();
  const activeEntries = all.filter((e) => e.status === 'active');
  const pendingEntries = all.filter((e) => e.status === 'pending_approval').map(entry => {
    const previous = all.find(item => item.id === entry.replaces?.id);
    return { ...entry, replacementPreview: previous ? {
      content: previous.content, stale: previous.revision !== entry.replaces.revision || previous.status !== 'active',
    } : null };
  });
  const supersededEntries = all.filter((e) => e.status === 'superseded');
  const behavioralProfile = await computeBehavioralHardProfile({
    workspace: opts.workspace || null,
    forceRefresh: Boolean(opts.forceRefreshProfile),
  });

  const byCategoryCounts = {};
  for (const cid of VALID_CATEGORY_IDS) {
    byCategoryCounts[cid] = activeEntries.filter((e) => e.category === cid).length;
  }

  return {
    ok: true,
    workspaceKey: health.hasCoreMarkdown || health.hasEpisodesFile ? getMemoryPaths('read').workspaceKey : path.resolve(getActiveProjectRootReadOnly()),
    categories: Object.values(MEMORY_CATEGORIES),
    config: cfg,
    health,
    stats: {
      activeCount: activeEntries.length,
      pendingCount: pendingEntries.length,
      supersededCount: supersededEntries.length,
      byCategoryCounts,
    },
    behavioralProfile,
    activeEntries,
    pendingEntries,
    supersededEntries: supersededEntries.slice(0, 40),
    recentLearned: getMemoryBadgeSummary().recentLearned,
  };
}

/**
 * 检索个人记忆（本地 FTS5/BM25 + 可选外部 Provider 联邦召回，100% 纯读零写盘）
 */
async function searchMemories(opts = {}) {
  const guard = getMemoryWorkspaceGuard();
  const at = parseIntelCutoff(new Date().toISOString());
  const scope = opts.taskScope;
  const entryFilter = entry => (entry.subjectId || 'workspace-owner') === 'workspace-owner' &&
    (!scope || entry.taskScope === 'all' || entry.taskScope === scope);
  const localRes = localProvider.search({ ...opts, at, entryFilter });
  const cfg = loadMemoryConfigRaw();
  let results = localRes.results || [];
  let remoteUsed = false;

  if (cfg.providerId === 'external_http_mem0' && cfg.externalHttp.enabled && opts.query) {
    const remoteHits = await externalProvider.searchRemote(opts.query, Math.min(6, Number(opts.limit || 10)));
    if (remoteHits.length > 0) {
      remoteUsed = true;
      const local = new Map(localProvider.listEntries().map(entry => [
        entry.id, resolveMemoryAt(entry, at, at),
      ]));
      for (const rh of remoteHits) {
        const entry = rh.localId && local.get(rh.localId);
        if (entry && entryFilter(entry) && rh.revision === entry.revision && !results.some(item => item.id === entry.id)) {
          results.push({ ...entry, matchSource: 'remote_candidate' });
        }
      }
    }
  }

  if (!isMemoryGuardActive(guard)) return { ok: false, total: 0, results: [] };
  return {
    ok: true,
    engine: remoteUsed ? `${localRes.engine}+external_http_mem0` : localRes.engine,
    total: results.length,
    results: results.slice(0, Number(opts.limit || 20)),
  };
}

/**
 * 编译多智能体 Prompt 注入上下文（100% 纯读，严格剔除 pending_approval 提案与客观事实隔离）
 * @param {{ agent: 'slime_bot'|'daily_review'|'judgment', query?: string, charBudget?: number, workspace?: any }} opts
 */
function handleMemoryFailure(error) {
  if (error?.code === 'MEMORY_REDLINE_BLOCKED') throw error;
  return null;
}

function requireRiskPolicy(entries, budget) {
  const rules = entries.filter(e => e.category === 'risk_redline');
  const keys = new Map();
  const block = (reason, ids) => {
    throw Object.assign(new Error('已停止送模。' + reason), {
      code: 'MEMORY_REDLINE_BLOCKED', statusCode: 409, ids,
    });
  };
  for (const entry of rules) {
    if (!entry.policyKey) continue;
    const prior = keys.get(entry.policyKey);
    if (prior && prior.content.trim() !== entry.content.trim()) {
      block('存在同一规则的多条不同风控红线，请核对后再试。', [prior.id,entry.id]);
    }
    keys.set(entry.policyKey,entry);
  }
  const title = '【用户已确认风控红线】';
  const needed = [title, ...rules.map(e => '- ' + e.content)].join('\n').length;
  if (rules.length && needed > budget) block('已确认风控红线超出当前上下文预算，请核对或精简。', rules.map(e => e.id));
  return { rules, title };
}

async function compileAgentMemoryContext(opts = {}) {
  const guard = opts.workspaceGuard || getMemoryWorkspaceGuard();
  if (!isMemoryGuardActive(guard)) return null;
  const agent = opts.agent || 'slime_bot';
  const config = loadMemoryConfigRaw();
  const empty = { enabled: false, promptText: '', activeCount: 0, recalledCount: 0, references: [] };
  if (agent === 'daily_review' && !config.injectIntoDailyReview ||
      agent === 'judgment' && !config.injectIntoJudgment) return empty;

  const replay = Boolean(opts.replayActive || opts.asOfDate);
  const now = parseIntelCutoff(new Date().toISOString());
  const effective = replay ? parseIntelCutoff(opts.asOfDate) : now;
  const known = opts.knowledgeCutoff ? parseIntelCutoff(opts.knowledgeCutoff) : effective;
  if (!effective || !known) return empty;
  const knowledge = known.instant < now.instant ? known : now;
  const taskScope = normalizeTaskScope(opts.taskScope || agent);
  const visibleToTask = entry => (entry.subjectId || 'workspace-owner') === 'workspace-owner' &&
    (normalizeTaskScope(entry.taskScope) === 'all' || entry.taskScope === taskScope) &&
    (!opts.onlyTaskPreference || (entry.taskScope === taskScope && entry.category === 'interaction_pref'));
  const visible = localProvider.listEntries().map(entry => resolveMemoryAt(entry, effective, knowledge))
    .filter(entry => entry && visibleToTask(entry));
  const ordered = [...visible].sort((a, b) => Number(b.taskScope === taskScope) - Number(a.taskScope === taskScope) ||
    Number(b.pinned) - Number(a.pinned) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const budget = Math.max(1, Math.min(2800, Math.floor(Number(opts.charBudget ?? (agent === 'slime_bot' ? 1600 : 1000))) || 1));
  const required = requireRiskPolicy(ordered, budget);
  const policyKeys = new Set();
  const applicable = ordered.filter(entry => {
    if (!entry.policyKey) return true;
    const key = entry.category + ':' + entry.policyKey;
    if (policyKeys.has(key)) return false;
    policyKeys.add(key);
    return true;
  });

  const profile = replay || opts.onlyTaskPreference ? { hasHardStats: false } :
    await computeBehavioralHardProfile({ workspace: opts.workspace || null });
  if (!isMemoryGuardActive(guard)) return null;
  const sections = [];
  const references = [];
  const used = new Set();
  function appendSection(title, entries, limit) {
    const lines = [];
    for (const entry of entries) {
      if (lines.length >= limit) break;
      if (used.has(entry.id)) continue;
      const next = '- ' + entry.content;
      const projected = [...sections, title + '\n' + [...lines, next].join('\n')].join('\n\n');
      if (projected.length > budget) continue;
      lines.push(next);
      used.add(entry.id);
      references.push({ id: entry.id, revision: entry.revision, category: entry.category, taskScope: entry.taskScope });
    }
    if (lines.length) sections.push(title + '\n' + lines.join('\n'));
    return lines.length;
  }
  appendSection(required.title, required.rules, required.rules.length);
  appendSection('【用户沟通与输出偏好】', applicable.filter(entry => entry.category === 'interaction_pref' &&
    (agent === 'slime_bot' || entry.taskScope === taskScope)), 4);
  appendSection('【交易风格与历史错因提醒】', applicable.filter(entry => entry.category === 'trading_style' ||
    entry.category === 'behavior_pattern' || entry.pinned && entry.category !== 'interaction_pref'), 6);
  const searchOptions = {
    query: String(opts.query || '').trim(), limit: 12,
    nowMs: Number(effective.instant / 1000n), focusHalfLifeDays: config.focusHalfLifeDays,
  };
  let recalledCount = 0;
  if (searchOptions.query && !opts.onlyTaskPreference) {
    const candidates = visible.filter(entry => entry.category !== 'interaction_pref' && entry.category !== 'risk_redline');
    const visibleIds = new Set(candidates.map(entry => entry.id));
    const hits = replay
      ? searchEntriesInMemory(candidates, searchOptions)
      : localProvider.search({ ...searchOptions, at: now, entryFilter: entry => visibleIds.has(entry.id) }).results;
    recalledCount = appendSection('【当前话题的个人记忆】', hits, 4);
  }
  if (profile.hasHardStats && profile.promptSummary) {
    const left = budget - sections.join('\n\n').length - 29;
    if (left > 50) sections.push('【已登记交易的行为统计】\n' + profile.promptSummary.slice(0, left));
  }
  const promptText = sections.join('\n\n');
  return {
    enabled: Boolean(promptText),
    ...(replay && { asOfDate: opts.asOfDate }),
    promptText,
    activeCount: visible.length,
    recalledCount,
    hasHardStats: profile.hasHardStats,
    references,
  };
}

/**
 * 异步/显式写入记忆（用户手动添加或 SlimeBot memory_remember 工具），按 workspaceKey 串行入队
 */
async function rememberMemory(input = {}) {
  const guard = getMemoryWorkspaceGuard();
  return withMemoryWorkspaceWriteLock(guard.workspaceKey, async () => {
    if (!isMemoryGuardActive(guard)) {
      return { ok: false, discarded: true, reason: 'workspace_switched_before_write', entry: null };
    }
    const res = localProvider.upsertEntry(input);
    if (res.ok && res.entry && isMemoryGuardActive(guard)) {
      const cfg = loadMemoryConfigRaw();
      if (cfg.providerId === 'external_http_mem0' && cfg.externalHttp.enabled && res.entry.status === 'active') {
        externalProvider.mirrorWriteRemote(res.entry).catch(() => null);
      }
    }
    return res;
  });
}

/**
 * 触发对话记忆整理 / Pre-Compaction Flush（支持异步非阻塞调用、工作空间代数守卫、按空间串行写队列与 updatedAt 乐观校验）
 */
async function consolidateConversationMemories({
  messages = [],
  source = 'auto_distill',
  providerOverride,
  forceLlm = false,
  skipLlm = false,
  explicitSave = false,
  distillFn = null,
  workspaceGuard = getMemoryWorkspaceGuard(),
}) {
  const cfg = loadMemoryConfigRaw();
  if (source === 'auto_distill' && !cfg.autoDistillEnabled && !explicitSave) {
    return { ok: true, skipped: true, reason: 'auto_distill_disabled', committed: [], pendingProposals: [], skippedConflicts: [] };
  }
  if (source === 'pre_compaction_flush' && !cfg.preCompactionFlushEnabled) {
    return { ok: true, skipped: true, reason: 'pre_compaction_disabled', committed: [], pendingProposals: [], skippedConflicts: [] };
  }

  const guard = workspaceGuard;
  if (!isMemoryGuardActive(guard)) return { ok: false, discarded: true, reason: 'workspace_changed' };
  const lockKey = normalizeMemoryWorkspaceKey(guard.workspaceKey);
  const activeCount = distillInFlightCounts.get(lockKey) || 0;
  if (activeCount > 0 && !forceLlm && !skipLlm) {
    return { ok: true, skipped: true, reason: 'distill_in_flight', committed: [], pendingProposals: [], skippedConflicts: [] };
  }
  distillInFlightCounts.set(lockKey, activeCount + 1);
  try {
    const existingActive = localProvider.listEntries().filter((e) => e.status === 'active');
    const expectedUpdatedAtById = new Map(
      existingActive.map((e) => [e.id, String(e.updatedAt || e.validFrom || '')])
    );
    const runner = typeof distillFn === 'function' ? distillFn : distillMemoriesFromConversation;
    const dist = await runner({
      messages,
      existingActive,
      source,
      providerOverride,
      forceLlm,
      skipLlm,
    });
    // 严格工作空间代数守卫 + 按 workspaceKey 互斥写队列 + updatedAt 乐观并发校验
    return await withMemoryWorkspaceWriteLock(guard.workspaceKey, async () => {
      if (!isMemoryGuardActive(guard)) {
        return {
          ok: false,
          discarded: true,
          reason: 'workspace_switched_during_distill',
          committed: [],
          pendingProposals: [],
          skippedConflicts: [],
        };
      }
      const applied = localProvider.applyDistilledOperations(dist.operations || [], {
        expectedUpdatedAtById,
      });
      recordRecentLearned(guard.workspaceKey, applied.committed, applied.pendingProposals);

      // 可选镜像到外部 Mem0 Provider
      if (cfg.providerId === 'external_http_mem0' && cfg.externalHttp.enabled) {
        for (const c of applied.committed) {
          externalProvider.mirrorWriteRemote(c.entry).catch(() => null);
        }
      }
      return {
        ok: true,
        usedLlm: dist.usedLlm,
        committed: applied.committed,
        pendingProposals: applied.pendingProposals,
        skippedConflicts: applied.skippedConflicts || [],
      };
    });
  } finally {
    const remaining = (distillInFlightCounts.get(lockKey) || 1) - 1;
    if (remaining <= 0) distillInFlightCounts.delete(lockKey);
    else distillInFlightCounts.set(lockKey, remaining);
  }
}

function scheduleBackgroundMemoryDistill(params) {
  // 零阻塞后台执行（仅在检测到个人偏好信号或预压缩刷盘时触发）
  if (params.source !== 'pre_compaction_flush' && !hasPersonalMemorySignal(params.messages)) {
    return false;
  }
  const workspaceGuard = params.workspaceGuard || getMemoryWorkspaceGuard();
  setImmediate(() => {
    consolidateConversationMemories({ ...params, workspaceGuard }).catch(() => null);
  });
  return true;
}

module.exports = {
  CORE_MD_FILENAME,
  EPISODES_FILENAME,
  SQLITE_INDEX_FILENAME,
  MEMORY_CONFIG_FILENAME,
  MEMORY_CATEGORIES,
  VALID_CATEGORY_IDS,
  getMemoryPaths,
  getMemoryWorkspaceGuard,
  isMemoryGuardActive,
  withMemoryWorkspaceWriteLock,
  onMemoryWorkspaceChanged,
  onMemoryWorkspaceRestored,
  invalidateBehavioralProfileCache,
  getSafeMemoryConfig,
  saveMemoryConfig,
  getMemoryBadgeSummary,
  getMemoryOverview,
  getSuppressedMemoryMessages,
  searchMemories,
  compileAgentMemoryContext,
  handleMemoryFailure,
  requireRiskPolicy,
  rememberMemory,
  updateMemoryEntry: (id, patch) => localProvider.updateEntry(id, patch),
  forgetMemoryEntry: (opts) => localProvider.forgetEntry(opts),
  readCoreMemoryMarkdown: () => localProvider.readCoreMarkdown(),
  rebuildMemoryIndex: () => localProvider.rebuildIndex(),
  testExternalMemoryProvider: () => externalProvider.testConnection(),
  consolidateConversationMemories,
  scheduleBackgroundMemoryDistill,
  computeBehavioralHardProfile,
};
