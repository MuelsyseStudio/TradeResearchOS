'use strict';

/**
 * 可插拔 MemoryProvider 注册表与双实现（Apache-2.0 开源扩展契约）
 *
 * 1. LocalMarkdownSqliteProvider (`local_markdown_sqlite`，默认内置，零外部服务依赖):
 *    - 真源：agent-memory-core.md（人类可读 MEMORY.md）+ agent-memory-episodes.jsonl（双时态演化日志）
 *    - 派生索引：agent-memory-index.sqlite（node:sqlite FTS5 + 中文分词 + 指数时间衰减）
 * 2. ExternalHttpMem0Provider (`external_http_mem0`，默认关闭，开源社区可选接入自建 Mem0 / OpenMemory Bridge):
 *    - 凭据经 secret-vault.cjs AES-256-GCM 加密存储；超时/异常时 fail-safe 自动回退本地引擎。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  getActiveProjectRootReadOnly,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('../app-paths.cjs');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { encryptSecret, decryptSecret } = require('../secret-vault.cjs');
const { changedMemory, comparableMemory, resolveMemoryAt } = require('./memory-context.cjs');
const {
  MEMORY_CATEGORIES,
  VALID_CATEGORY_IDS,
  VALID_STATUSES,
  nowOffsetISO,
  normalizeCategory,
  normalizeContent,
  createMemoryEntry,
  sanitizeStoredEntry,
  renderCoreMemoryMarkdown,
} = require('./memory-schema.cjs');
const {
  getMemorySqliteProbe,
  syncMemorySqliteIndex,
  queryMemoryIndex,
} = require('./memory-sqlite.cjs');

const CORE_MD_FILENAME = 'agent-memory-core.md';
const EPISODES_FILENAME = 'agent-memory-episodes.jsonl';
const SQLITE_INDEX_FILENAME = 'agent-memory-index.sqlite';
const MEMORY_CONFIG_FILENAME = 'agent-memory-config.local.json';
const LEGACY_COPY_FILENAME = 'agent-memory-before-upgrade.local.jsonl';

const DEFAULT_MEMORY_CONFIG = {
  version: 1,
  providerId: 'local_markdown_sqlite', // 'local_markdown_sqlite' | 'external_http_mem0'
  autoDistillEnabled: true,
  preCompactionFlushEnabled: true,
  injectIntoDailyReview: true,
  injectIntoJudgment: true,
  focusHalfLifeDays: 21,
  externalHttp: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    userId: 'default-trader',
    timeoutMs: 4500,
    dualWriteLocal: true,
  },
  updatedAt: null,
};

function readOnlyWorkspaceKey() {
  return path.resolve(getActiveProjectRootReadOnly());
}

function getMemoryPaths(mode = 'read') {
  const resolver = mode === 'write' ? workspaceStateFile : workspaceStateFileReadOnly;
  return {
    workspaceKey: readOnlyWorkspaceKey(),
    coreMdPath: resolver(CORE_MD_FILENAME),
    episodesPath: resolver(EPISODES_FILENAME),
    sqlitePath: resolver(SQLITE_INDEX_FILENAME),
    configPath: resolver(MEMORY_CONFIG_FILENAME),
  };
}

/**
 * 纯读加载记忆引擎配置（文件缺失时返回内存默认对象，绝不隐式写盘）
 */
function loadMemoryConfigRaw() {
  const { configPath } = getMemoryPaths('read');
  const def = JSON.parse(JSON.stringify(DEFAULT_MEMORY_CONFIG));
  if (!fs.existsSync(configPath)) return def;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return def;
    const extRaw = raw.externalHttp && typeof raw.externalHttp === 'object' ? raw.externalHttp : {};
    const decKey = extRaw.apiKey ? decryptSecret(extRaw.apiKey) : '';
    return {
      version: 1,
      providerId: raw.providerId === 'external_http_mem0' ? 'external_http_mem0' : 'local_markdown_sqlite',
      autoDistillEnabled: typeof raw.autoDistillEnabled === 'boolean' ? raw.autoDistillEnabled : def.autoDistillEnabled,
      preCompactionFlushEnabled:
        typeof raw.preCompactionFlushEnabled === 'boolean' ? raw.preCompactionFlushEnabled : def.preCompactionFlushEnabled,
      injectIntoDailyReview:
        typeof raw.injectIntoDailyReview === 'boolean' ? raw.injectIntoDailyReview : def.injectIntoDailyReview,
      injectIntoJudgment: typeof raw.injectIntoJudgment === 'boolean' ? raw.injectIntoJudgment : def.injectIntoJudgment,
      focusHalfLifeDays:
        Number.isInteger(Number(raw.focusHalfLifeDays)) && Number(raw.focusHalfLifeDays) >= 3 && Number(raw.focusHalfLifeDays) <= 365
          ? Number(raw.focusHalfLifeDays)
          : def.focusHalfLifeDays,
      externalHttp: {
        enabled: Boolean(extRaw.enabled),
        baseUrl: typeof extRaw.baseUrl === 'string' ? extRaw.baseUrl.trim().replace(/\/+$/, '') : '',
        apiKey: decKey,
        userId: typeof extRaw.userId === 'string' && extRaw.userId.trim() ? extRaw.userId.trim().slice(0, 64) : 'default-trader',
        timeoutMs:
          Number.isInteger(Number(extRaw.timeoutMs)) && Number(extRaw.timeoutMs) >= 1000 && Number(extRaw.timeoutMs) <= 15000
            ? Number(extRaw.timeoutMs)
            : 4500,
        dualWriteLocal: typeof extRaw.dualWriteLocal === 'boolean' ? extRaw.dualWriteLocal : true,
      },
      updatedAt: raw.updatedAt || null,
    };
  } catch {
    return def;
  }
}

function maskSecret(str) {
  const s = String(str || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

function getSafeMemoryConfig() {
  const cfg = loadMemoryConfigRaw();
  return {
    ...cfg,
    externalHttp: {
      enabled: cfg.externalHttp.enabled,
      baseUrl: cfg.externalHttp.baseUrl,
      hasApiKey: Boolean(cfg.externalHttp.apiKey),
      maskedApiKey: maskSecret(cfg.externalHttp.apiKey),
      userId: cfg.externalHttp.userId,
      timeoutMs: cfg.externalHttp.timeoutMs,
      dualWriteLocal: cfg.externalHttp.dualWriteLocal,
    },
  };
}

function saveMemoryConfig(patch = {}) {
  const cur = loadMemoryConfigRaw();
  const next = {
    ...cur,
    ...(patch.providerId === 'local_markdown_sqlite' || patch.providerId === 'external_http_mem0'
      ? { providerId: patch.providerId }
      : {}),
    ...(typeof patch.autoDistillEnabled === 'boolean' ? { autoDistillEnabled: patch.autoDistillEnabled } : {}),
    ...(typeof patch.preCompactionFlushEnabled === 'boolean' ? { preCompactionFlushEnabled: patch.preCompactionFlushEnabled } : {}),
    ...(typeof patch.injectIntoDailyReview === 'boolean' ? { injectIntoDailyReview: patch.injectIntoDailyReview } : {}),
    ...(typeof patch.injectIntoJudgment === 'boolean' ? { injectIntoJudgment: patch.injectIntoJudgment } : {}),
    updatedAt: nowOffsetISO(),
  };
  if (patch.focusHalfLifeDays != null) {
    const hl = Math.round(Number(patch.focusHalfLifeDays));
    if (Number.isFinite(hl)) next.focusHalfLifeDays = Math.max(3, Math.min(365, hl));
  }
  if (patch.externalHttp && typeof patch.externalHttp === 'object') {
    const pExt = patch.externalHttp;
    const baseUrl =
      typeof pExt.baseUrl === 'string'
        ? pExt.baseUrl.trim().replace(/\/+$/, '')
        : cur.externalHttp.baseUrl;
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      throw new Error('外部记忆存储引擎地址必须以 http:// 或 https:// 开头');
    }
    let nextKey = cur.externalHttp.apiKey;
    if (pExt.clearApiKey) nextKey = '';
    else if (typeof pExt.apiKey === 'string' && pExt.apiKey.trim()) nextKey = pExt.apiKey.trim();

    next.externalHttp = {
      enabled: typeof pExt.enabled === 'boolean' ? pExt.enabled : cur.externalHttp.enabled,
      baseUrl,
      apiKey: nextKey,
      userId:
        typeof pExt.userId === 'string' && pExt.userId.trim()
          ? pExt.userId.trim().slice(0, 64)
          : cur.externalHttp.userId,
      timeoutMs:
        Number.isFinite(Number(pExt.timeoutMs))
          ? Math.max(1000, Math.min(15000, Math.round(Number(pExt.timeoutMs))))
          : cur.externalHttp.timeoutMs,
      dualWriteLocal: typeof pExt.dualWriteLocal === 'boolean' ? pExt.dualWriteLocal : cur.externalHttp.dualWriteLocal,
    };
  }

  const toDisk = JSON.parse(JSON.stringify(next));
  if (toDisk.externalHttp?.apiKey) {
    toDisk.externalHttp.apiKey = encryptSecret(toDisk.externalHttp.apiKey);
  }
  const { configPath } = getMemoryPaths('write');
  atomicWriteFileSync(configPath, JSON.stringify(toDisk, null, 2) + '\n', 'utf8', { mode: 0o600 });
  return getSafeMemoryConfig();
}

// ============================================================================
// 内置 Provider 1：LocalMarkdownSqliteProvider（零外部服务依赖，Apache-2.0 默认引擎）
// ============================================================================

function readEpisodeSnapshot({ requireComplete = false } = {}) {
  const { episodesPath } = getMemoryPaths('read');
  let bytes;
  try {
    bytes = fs.readFileSync(episodesPath);
  } catch (err) {
    if (err.code === 'ENOENT' || !requireComplete) return { entries: [], bytes: Buffer.alloc(0) };
    throw new Error(`无法读取记忆原件 ${episodesPath}（${err.code || err.message}）。请检查访问权限后重试。`, { cause: err });
  }
  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: requireComplete }).decode(bytes);
  } catch (err) {
    throw new Error(`记忆原件 ${episodesPath} 的 UTF-8 编码有误。请从备份恢复或修正文件后重试。`, { cause: err });
  }
  const byId = new Map();
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line.trim());
      if (requireComplete && (typeof parsed?.id !== 'string' || !parsed.id.trim() || typeof parsed.content !== 'string')) {
        throw new Error('缺少有效的记忆编号或正文');
      }
      if (requireComplete && parsed.status != null && !VALID_STATUSES.has(parsed.status)) {
        throw new Error('记忆状态无效');
      }
      const clean = sanitizeStoredEntry(parsed);
      if (!clean) throw new Error('记忆条目无效');
      byId.set(clean.id, clean);
    } catch (err) {
      // Ordinary searches can still serve intact entries. A full rewrite requires every row.
      if (requireComplete) {
        throw new Error(`记忆原件 ${episodesPath} 第 ${index + 1} 行无效。请核对该行或从备份恢复后重试。`, { cause: err });
      }
    }
  }
  return { entries: [...byId.values()], bytes };
}

function readEpisodesFromDiskReadOnly() {
  return readEpisodeSnapshot().entries;
}

function persistEpisodesAndArtifacts(entries) {
  const { episodesPath, coreMdPath, sqlitePath } = getMemoryPaths('write');
  const cleanList = (entries || []).map(sanitizeStoredEntry).filter(Boolean);
  const jsonl = cleanList.map((e) => JSON.stringify(e)).join('\n') + (cleanList.length ? '\n' : '');
  const sourceSha = crypto.createHash('sha256').update(jsonl).digest('hex').slice(0, 16);
  const mdText = renderCoreMemoryMarkdown(cleanList, { updatedAt: nowOffsetISO() });

  if (fs.existsSync(episodesPath)) {
    const backup = workspaceStateFile(LEGACY_COPY_FILENAME);
    if (!fs.existsSync(backup)) {
      const original = fs.readFileSync(episodesPath, 'utf8');
      const lines = original.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (lines.length && !lines.some(line => Object.hasOwn(JSON.parse(line), 'revision'))) {
        atomicWriteFileSync(backup, original, 'utf8');
      }
    }
  }
  atomicWriteFileSync(episodesPath, jsonl, 'utf8');
  try {
    atomicWriteFileSync(coreMdPath, mdText, 'utf8');
  } catch (error) {
    console.warn('[agent-memory] 无法更新 Markdown 视图:', error.code || error.message);
  }
  const indexRes = syncMemorySqliteIndex(sqlitePath, cleanList, { sourceSha });
  return { entries: cleanList, coreMarkdown: mdText, indexRes };
}

function nextMonotonicUpdatedAt(prevUpdatedAt) {
  const prevMs = Date.parse(prevUpdatedAt);
  return nowOffsetISO(new Date(Math.max(Date.now(), Number.isFinite(prevMs) ? prevMs + 1 : 0)));
}

function conflictingRules(entries, entry) {
  return entry.policyKey ? entries.filter(other =>
    other.status === 'active' && other.id !== entry.id &&
    other.policyKey === entry.policyKey && comparableMemory(other, entry)
  ) : [];
}

function retireEntry(oldEntry, replacement, knownAt, reason) {
  return changedMemory(oldEntry, {
    status: 'superseded',
    validUntil: replacement.validFrom,
    supersededAt: replacement.validFrom,
    supersededBy: replacement.id,
    supersedeReason: reason || '已被新记忆替代',
  }, knownAt);
}

function previousOperation(entries, id) {
  if (!id) return null;
  return entries.find(entry => entry.operationId === id || entry.revisions.some(version => version.operationId === id));
}

function memoryConflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

class LocalMarkdownSqliteProvider {
  constructor() {
    this.id = 'local_markdown_sqlite';
    this.label = '内置本地投研记忆引擎（本地 Markdown + 全文检索）';
  }

  healthCheck() {
    const probe = getMemorySqliteProbe();
    const { coreMdPath, episodesPath, sqlitePath } = getMemoryPaths('read');
    return {
      ok: true,
      providerId: this.id,
      label: this.label,
      sqliteAvailable: probe.available,
      sqliteIndexed: fs.existsSync(sqlitePath),
      hasCoreMarkdown: fs.existsSync(coreMdPath),
      hasEpisodesFile: fs.existsSync(episodesPath),
      nodeVersion: probe.nodeVersion,
      fallbackMode: probe.available ? 'sqlite_fts5' : 'js_bm25',
    };
  }

  listEntries(opts = {}) {
    const all = readEpisodesFromDiskReadOnly();
    const includeDeleted = Boolean(opts.includeDeleted);
    return all
      .filter((e) => (includeDeleted ? true : e.status !== 'deleted'))
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          String(b.updatedAt || b.validFrom).localeCompare(String(a.updatedAt || a.validFrom))
      );
  }

  search(opts = {}) {
    const { entries: all, bytes } = readEpisodeSnapshot();
    const { sqlitePath } = getMemoryPaths('read');
    const cfg = loadMemoryConfigRaw();
    const entries = opts.at && !opts.includeSuperseded && !opts.includePending
      ? all.map(entry => resolveMemoryAt(entry, opts.at, opts.at)).filter(Boolean)
      : all;
    const matching = opts.entryFilter ? entries.filter(opts.entryFilter) : entries;
    return queryMemoryIndex(sqlitePath, matching, {
      ...opts,
      sourceSha: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16),
      focusHalfLifeDays: opts.focusHalfLifeDays ?? cfg.focusHalfLifeDays,
    });
  }

  readCoreMarkdown() {
    const { coreMdPath, episodesPath } = getMemoryPaths('read');
    if (!fs.existsSync(episodesPath) && fs.existsSync(coreMdPath)) {
      try {
        return fs.readFileSync(coreMdPath, 'utf8');
      } catch {
        // fallback render
      }
    }
    return renderCoreMemoryMarkdown(readEpisodesFromDiskReadOnly());
  }

  upsertEntry(input = {}) {
    const { entries: all } = readEpisodeSnapshot({ requireComplete: true });
    const knownOperation = previousOperation(all, input.operationId);
    if (knownOperation) return { ok: true, entry: knownOperation, duplicate: true };
    const now = nowOffsetISO();
    let entry = createMemoryEntry({ ...input, now, knownFrom: now, updatedAt: now });

    // 检查是否已有相同 id 或归一化指纹完全一致的 active 条目
    const sameIdx = all.findIndex(
      (x) =>
        x.id === entry.id ||
        (x.status === 'active' && x.normalizedKey === entry.normalizedKey && entry.status === 'active')
    );
    if (sameIdx >= 0 && all[sameIdx].status === 'deleted') throw memoryConflict('该记忆已遗忘，请新建条目');
    const comparable = conflictingRules(all, entry).filter(rule => rule.id !== all[sameIdx]?.id);
    const conflicting = input.supersedeTargetId
      ? all.find(rule => rule.id === input.supersedeTargetId && rule.status === 'active' && comparableMemory(rule, entry))
      : comparable.length === 1 ? comparable[0] : null;
    if (input.supersedeTargetId && !conflicting) throw memoryConflict('待替换记忆已变化，请重新选择');
    if (comparable.some(rule => rule.id !== conflicting?.id)) throw memoryConflict('存在多个冲突版本，请先核对旧规则');
    if (conflicting && entry.category === 'risk_redline' && entry.status === 'active' && !input.supersedeTargetId) {
      throw memoryConflict('已有同范围风控红线，可编辑旧条目或在对话中提交替换');
    }
    if (conflicting && conflicting.id !== all[sameIdx]?.id) {
      if (entry.status === 'pending_approval') {
        entry = { ...entry, replaces: { id: conflicting.id, revision: conflicting.revision } };
      } else if (entry.status === 'active') {
        all[all.indexOf(conflicting)] = retireEntry(conflicting, entry, entry.knownFrom, input.supersedeReason);
      }
    }
    let savedEntry = entry;
    if (sameIdx >= 0) {
      const previous = all[sameIdx];
      const nextTs = nextMonotonicUpdatedAt(previous.updatedAt);
      const { revisions, revision, ...changes } = entry;
      savedEntry = changedMemory(previous, {
        ...changes,
        id: previous.id,
        validFrom: entry.content === previous.content ? previous.validFrom : (input.validFrom || nextTs),
        pinned: input.pinned === undefined ? previous.pinned : Boolean(input.pinned),
      }, nextTs);
      all[sameIdx] = savedEntry;
    } else {
      all.push(entry);
    }

    const persisted = persistEpisodesAndArtifacts(all);
    return { ok: true, entry: savedEntry, indexRes: persisted.indexRes };
  }

  updateEntry(id, patch = {}) {
    const { entries: all } = readEpisodeSnapshot({ requireComplete: true });
    const idx = all.findIndex((x) => x.id === id);
    if (idx < 0) throw Object.assign(new Error('未找到记忆条目'), { statusCode: 404 });
    const cur = all[idx];
    if (previousOperation([cur], patch.operationId)) return { ok: true, entry: cur, duplicate: true };
    if (patch.action === 'approve' && cur.status === 'active') return { ok: true, entry: cur, duplicate: true };
    if (patch.action === 'reject' && cur.status === 'deleted') return { ok: true, entry: cur, duplicate: true };
    if (patch.expectedRevision != null && Number(patch.expectedRevision) !== cur.revision) {
      throw memoryConflict('这条记忆已被修改，请刷新后确认最新版本');
    }
    if (cur.status === 'deleted') throw memoryConflict('这条记忆已遗忘');
    const now = nextMonotonicUpdatedAt(cur.updatedAt || cur.validFrom);

    // 支持审批待确认风控红线提案（approve / reject）
    let nextStatus = cur.status;
    if (patch.action === 'approve') {
      if (cur.status !== 'pending_approval') throw memoryConflict('这条记忆已不在待确认列表');
      nextStatus = 'active';
    }
    else if (patch.action === 'reject') nextStatus = 'deleted';
    else if (patch.status && ['active', 'pending_approval', 'superseded', 'deleted'].includes(patch.status)) {
      nextStatus = patch.status;
    }

    const nextCategory = patch.category ? normalizeCategory(patch.category) : cur.category;
    const nextContent = patch.content !== undefined ? normalizeContent(patch.content) : cur.content;
    if (!nextContent) throw new Error('记忆内容不能为空');

    const scopeChanged = patch.taskScope !== undefined && patch.taskScope !== cur.taskScope;
    const effectiveChange = nextStatus !== cur.status || nextContent !== cur.content || nextCategory !== cur.category || scopeChanged;
    const updated = createMemoryEntry(changedMemory(cur, {
      ...cur,
      category: nextCategory,
      content: nextContent,
      status: nextStatus,
      pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : cur.pinned,
      tags: Array.isArray(patch.tags) ? patch.tags : cur.tags,
      confidence: patch.confidence !== undefined ? Number(patch.confidence) : cur.confidence,
      taskScope: patch.taskScope ?? cur.taskScope,
      operationId: patch.operationId,
      validFrom: effectiveChange ? now : cur.validFrom,
    }, now));
    if (nextStatus === 'active') {
      const conflicts = conflictingRules(all, updated);
      if (cur.replaces && cur.status === 'pending_approval') {
        const prior = all.find(item => item.id === cur.replaces.id);
        if (!prior || prior.status !== 'active' || prior.revision !== cur.replaces.revision ||
            !comparableMemory(prior, updated) || conflicts.some(item => item.id !== prior.id)) {
          throw memoryConflict('待替换的旧记忆已变化，请刷新后重新发起替换');
        }
        all[all.indexOf(prior)] = retireEntry(prior, updated, now);
      } else if (conflicts.length) {
        throw memoryConflict('已有同范围规则，请明确替换哪条旧记忆');
      }
    }
    all[idx] = updated;
    const persisted = persistEpisodesAndArtifacts(all);
    return { ok: true, entry: updated, indexRes: persisted.indexRes };
  }

  forgetEntry({ id, query, hardDelete = false }) {
    const { entries: all } = readEpisodeSnapshot({ requireComplete: true });
    const now = nowOffsetISO();
    let targetIdx = -1;
    if (id) {
      targetIdx = all.findIndex((x) => x.id === id);
    } else if (query) {
      const hits = this.search({ query, includePending: true, limit: 1 }).results;
      if (hits[0]) targetIdx = all.findIndex((x) => x.id === hits[0].id);
    }
    if (targetIdx < 0) {
      return { ok: false, removed: null, error: '未找到匹配的记忆条目' };
    }
    const target = all[targetIdx];
    if (target.status === 'deleted' && !hardDelete) return { ok: true, removed: null, duplicate: true };
    const nextTs = nextMonotonicUpdatedAt(target.updatedAt || target.validFrom);
    if (hardDelete) {
      all[targetIdx] = createMemoryEntry({
        id: target.id, content: '（已遗忘）', status: 'deleted',
        sourceMessageId: target.sourceMessageId, operationId: target.operationId, now: nextTs,
      });
    } else {
      all[targetIdx] = changedMemory(target, { status: 'deleted' }, nextTs);
    }
    persistEpisodesAndArtifacts(all);
    return { ok: true, removed: target };
  }

  applyDistilledOperations(operations = [], { expectedUpdatedAtById } = {}) {
    const { entries: all } = readEpisodeSnapshot({ requireComplete: true });
    const committed = [];
    const pendingProposals = [];
    const skippedConflicts = [];

    for (const op of operations) {
      if (!op?.content || previousOperation(all, op.operationId)) continue;
      if (op.sourceMessageId && all.some(entry => entry.status === 'deleted' && entry.sourceMessageId === op.sourceMessageId)) continue;

      const entry = createMemoryEntry({
        ...op,
        id: null,
        source: op.source || 'auto_distill',
        status: op.requiresApproval ? 'pending_approval' : 'active',
      });
      if (all.some(item => item.id !== op.targetId && ['active', 'pending_approval'].includes(item.status) &&
          item.normalizedKey === entry.normalizedKey)) continue;

      const scopeConflicts = conflictingRules(all, entry);
      const target = op.targetId ? all.find(item => item.id === op.targetId) : scopeConflicts[0];
      const expectedAt = target && (expectedUpdatedAtById instanceof Map
        ? expectedUpdatedAtById.get(target.id) : expectedUpdatedAtById?.[target.id]);
      if (scopeConflicts.some(item => item.id !== target?.id) ||
          (op.targetId && !target) ||
          (target && (target.status !== 'active' || !comparableMemory(target, entry) ||
            (expectedUpdatedAtById && expectedAt !== target.updatedAt)))) {
        const reason = target && target.status !== 'active' ? 'target_status_' + target.status
          : target && expectedUpdatedAtById && expectedAt !== target.updatedAt ? 'updatedAt_mismatch'
          : target ? 'scope_conflict' : 'target_missing';
        skippedConflicts.push({ op: op.op, targetId: op.targetId || target?.id, reason,
          expectedUpdatedAt: expectedAt || null, actualUpdatedAt: target?.updatedAt || null });
        continue;
      }
      if (target && target.normalizedKey === entry.normalizedKey) continue;

      if (entry.status === 'pending_approval') {
        if (target) entry.replaces = { id: target.id, revision: target.revision };
        all.push(entry);
        pendingProposals.push(entry);
        continue;
      }
      if (!target) {
        all.push(entry);
        committed.push({ op: 'ADD', entry });
        continue;
      }

      const knownAt = nextMonotonicUpdatedAt(target.updatedAt);
      const idx = all.indexOf(target);
      if (op.op === 'SUPERSEDE') {
        entry.validFrom = knownAt;
        entry.knownFrom = knownAt;
        entry.updatedAt = knownAt;
        all[idx] = retireEntry(target, entry, knownAt, op.reason);
        all.push(entry);
        committed.push({ op: 'SUPERSEDE', entry, supersededId: target.id });
      } else {
        const { id, revisions, revision, ...changes } = entry;
        const next = changedMemory(target, {
          ...changes,
          pinned: target.pinned,
          confidence: Math.max(target.confidence, entry.confidence),
          validFrom: knownAt,
        }, knownAt);
        all[idx] = next;
        committed.push({ op: 'UPDATE', entry: next });
      }
    }

    if (committed.length || pendingProposals.length) persistEpisodesAndArtifacts(all);
    return { committed, pendingProposals, skippedConflicts };
  }

  rebuildIndex() {
    const { entries, bytes } = readEpisodeSnapshot({ requireComplete: true });
    const sourceSha = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const indexRes = syncMemorySqliteIndex(workspaceStateFile(SQLITE_INDEX_FILENAME), entries, { sourceSha });
    if (!indexRes.ok && getMemorySqliteProbe().available) {
      throw new Error(`重建记忆索引失败：${indexRes.reason || 'SQLite 写入失败'}。请检查索引文件后重试。`);
    }
    return {
      ok: true,
      entryCount: entries.length,
      indexedCount: indexRes.count,
      sqliteUsed: indexRes.sqliteUsed,
      engine: indexRes.sqliteUsed ? 'sqlite_fts5' : 'js_bm25',
      reason: indexRes.reason || null,
    };
  }
}

// ============================================================================
// 可选开源扩展槽 Provider 2：ExternalHttpMem0Provider（兼容自托管 Mem0 / OpenMemory Bridge）
// ============================================================================

class ExternalHttpMem0Provider {
  constructor(localFallback) {
    this.id = 'external_http_mem0';
    this.label = '外部 Mem0 / OpenMemory HTTP 扩展槽（开源可插拔）';
    this.local = localFallback;
  }

  async testConnection() {
    const cfg = loadMemoryConfigRaw();
    const ext = cfg.externalHttp;
    if (!ext.baseUrl) return { ok: false, error: '尚未填写外部记忆存储引擎地址 (Base URL)', message: '尚未填写外部记忆存储引擎地址 (Base URL)' };
    const t0 = Date.now();
    try {
      const headers = { Accept: 'application/json' };
      if (ext.apiKey) headers.Authorization = `Bearer ${ext.apiKey}`;
      const r = await fetch(`${ext.baseUrl}/health`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(ext.timeoutMs || 4500),
      });
      const latencyMs = Date.now() - t0;
      return {
        ok: r.ok,
        status: r.status,
        latencyMs,
        message: r.ok ? '外部记忆存储引擎连通正常' : `HTTP ${r.status}`,
        error: r.ok ? undefined : `HTTP ${r.status}`,
      };
    } catch (err) {
      const msg = `连接失败：${err?.message || String(err)}`;
      return { ok: false, latencyMs: Date.now() - t0, message: msg, error: msg };
    }
  }

  async searchRemote(query, limit = 6) {
    const cfg = loadMemoryConfigRaw();
    const ext = cfg.externalHttp;
    if (!ext.enabled || !ext.baseUrl || !query) return [];
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (ext.apiKey) headers.Authorization = `Bearer ${ext.apiKey}`;
      const r = await fetch(`${ext.baseUrl}/v1/memories/search/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, user_id: ext.userId || 'default-trader', limit }),
        signal: AbortSignal.timeout(ext.timeoutMs || 4500),
      });
      if (!r.ok) return [];
      const json = await r.json();
      const rows = Array.isArray(json?.results) ? json.results : Array.isArray(json) ? json : [];
      return rows
        .map((x, idx) => ({
          id: String(x.id || `ext_${idx}`),
          localId: x.metadata?.localId,
          revision: x.metadata?.revision,
          category: normalizeCategory(x.metadata?.category || 'trading_style'),
          content: normalizeContent(x.memory || x.text || x.content || ''),
          status: 'active',
          source: 'external_sync',
          confidence: Number(x.score) > 0 && Number(x.score) <= 1 ? Number(x.score) : 0.75,
          score: Number(x.score) || 0.7,
        }))
        .filter((x) => x.content);
    } catch {
      return [];
    }
  }

  async mirrorWriteRemote(entry) {
    const cfg = loadMemoryConfigRaw();
    const ext = cfg.externalHttp;
    if (!ext.enabled || !ext.baseUrl || !entry || entry.status !== 'active') return false;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (ext.apiKey) headers.Authorization = `Bearer ${ext.apiKey}`;
      const r = await fetch(`${ext.baseUrl}/v1/memories/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          messages: [{ role: 'user', content: entry.content }],
          user_id: ext.userId || 'default-trader',
          metadata: { category: entry.category, localId: entry.id, revision: entry.revision, source: entry.source },
        }),
        signal: AbortSignal.timeout(ext.timeoutMs || 4500),
      });
      return r.ok;
    } catch {
      return false;
    }
  }
}

const localProvider = new LocalMarkdownSqliteProvider();
const externalProvider = new ExternalHttpMem0Provider(localProvider);

module.exports = {
  CORE_MD_FILENAME,
  EPISODES_FILENAME,
  SQLITE_INDEX_FILENAME,
  MEMORY_CONFIG_FILENAME,
  DEFAULT_MEMORY_CONFIG,
  MEMORY_CATEGORIES,
  VALID_CATEGORY_IDS,
  getMemoryPaths,
  loadMemoryConfigRaw,
  getSafeMemoryConfig,
  saveMemoryConfig,
  readEpisodesFromDiskReadOnly,
  localProvider,
  externalProvider,
};
