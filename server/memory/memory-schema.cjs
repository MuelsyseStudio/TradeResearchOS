'use strict';

/**
 * SRW Agent Memory System — 受控分类、双时态数据契约与 MEMORY.md 真源渲染器（Apache-2.0）
 *
 * 吸收开源社区最佳实践：
 * - Letta (MemGPT): Core Memory Block 分区常驻
 * - Zep / Graphiti: Bi-temporal 双时态（validFrom / supersededAt / supersededBy）保留演进轨迹
 * - OpenClaw / Hermes Agent: 人类可读 MEMORY.md 作为可审计真源 + 指数时间衰减策略
 */

const crypto = require('node:crypto');
const { normalizeTaskScope, memoryPolicyKey } = require('./memory-context.cjs');

const MEMORY_CATEGORIES = {
  trading_style: {
    id: 'trading_style',
    label: '交易风格与模式偏好',
    shortLabel: '交易风格',
    evergreen: true,
    defaultHalfLifeDays: null,
    implicitRequiresApproval: false,
    description: '偏好的交易模式与战法取向（如趋势中军、首阴低吸、回避一字板接力等）',
  },
  risk_redline: {
    id: 'risk_redline',
    label: '风控红线与仓位纪律',
    shortLabel: '风控红线',
    evergreen: true,
    defaultHalfLifeDays: null,
    implicitRequiresApproval: true, // 隐式对话提炼必须经用户审批才生效，严防幻觉锁死风控底线
    description: '单票仓位上限、MA5 乖离红线、硬止损铁律与极端行情空仓规则',
  },
  behavior_pattern: {
    id: 'behavior_pattern',
    label: '实盘错因与心魔规律',
    shortLabel: '行为错因',
    evergreen: true,
    defaultHalfLifeDays: null,
    implicitRequiresApproval: false,
    description: '高频心理偏差与反面教训（如 FOMO 追高、卖飞后接回、扛单不止损等）',
  },
  focus_radar: {
    id: 'focus_radar',
    label: '近期关注主线与赛道',
    shortLabel: '近期关注',
    evergreen: false,
    defaultHalfLifeDays: 21, // 带指数时间衰减，避免半年前过气题材长期占据权重
    implicitRequiresApproval: false,
    description: '近期重点跟踪的产业主线、核心标的与阶段性催化方向',
  },
  interaction_pref: {
    id: 'interaction_pref',
    label: '表达风格与交互偏好',
    shortLabel: '交互偏好',
    evergreen: true,
    defaultHalfLifeDays: null,
    implicitRequiresApproval: false,
    description: '期望的回复结构、篇幅详略、术语口径与提醒方式（如结论先行、列证伪点）',
  },
};

const VALID_CATEGORY_IDS = Object.keys(MEMORY_CATEGORIES);
const VALID_STATUSES = new Set(['active', 'pending_approval', 'superseded', 'deleted']);
const VALID_SOURCES = new Set([
  'explicit_user',
  'bot_tool',
  'auto_distill',
  'pre_compaction_flush',
  'manual_ui',
  'external_sync',
]);

function nowOffsetISO(dateObj = new Date()) {
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  const pad = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad3(d.getMilliseconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function normalizeCategory(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (VALID_CATEGORY_IDS.includes(s)) return s;
  if (/红线|止损|仓位|风控|纪律|risk|redline/.test(s)) return 'risk_redline';
  if (/错因|心魔|情绪|追高|卖飞|扛单|behavior|mistake/.test(s)) return 'behavior_pattern';
  if (/主线|赛道|题材|关注|标的|focus|sector|theme/.test(s)) return 'focus_radar';
  if (/表达|语气|格式|交互|简短|啰嗦|interaction|pref|style_reply/.test(s)) return 'interaction_pref';
  return 'trading_style';
}

function normalizeContent(raw) {
  return String(raw || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

function computeNormalizedKey(category, content) {
  const clean = normalizeContent(content)
    .toLowerCase()
    .replace(/[，。！？、；：“”‘’（）()\[\]【】\s,.!?;:'"`~\-—_]+/g, '');
  return `${normalizeCategory(category)}::${crypto.createHash('sha1').update(clean).digest('hex').slice(0, 16)}`;
}

function computeTextBigrams(text) {
  const clean = normalizeContent(text)
    .toLowerCase()
    .replace(/[，。！？、；：“”‘’（）()\[\]【】\s,.!?;:'"`~\-—_]+/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    set.add(clean.slice(i, i + 2));
  }
  if (set.size === 0 && clean) set.add(clean);
  return set;
}

function jaccardSimilarity(textA, textB) {
  const a = computeTextBigrams(textA);
  const b = computeTextBigrams(textB);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) {
    if (b.has(x)) inter += 1;
  }
  return inter / (a.size + b.size - inter);
}

function createMemoryEntry(input = {}, includeRevisions = true) {
  const category = normalizeCategory(input.category);
  const content = normalizeContent(input.content);
  if (!content) {
    throw new Error('记忆内容不能为空');
  }
  const source = VALID_SOURCES.has(input.source) ? input.source : 'manual_ui';
  const catMeta = MEMORY_CATEGORIES[category];
  const isImplicit = source === 'auto_distill' || source === 'pre_compaction_flush';
  const defaultStatus = isImplicit && catMeta.implicitRequiresApproval ? 'pending_approval' : 'active';
  const status = VALID_STATUSES.has(input.status) ? input.status : defaultStatus;
  const now = input.now || nowOffsetISO();
  const id =
    typeof input.id === 'string' && input.id.trim()
      ? input.id.trim()
      : `mem_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const confNum = Number(input.confidence);
  const confidence = Number.isFinite(confNum)
    ? Math.max(0.1, Math.min(1, Number(confNum.toFixed(2))))
    : source === 'explicit_user' || source === 'manual_ui' || source === 'bot_tool'
    ? 0.95
    : 0.78;

  const tags = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((x) => String(x || '').trim().slice(0, 24)).filter(Boolean))].slice(0, 8)
    : [];
  const subjectId = normalizeContent(input.subjectId || 'workspace-owner').slice(0, 80);
  const taskScope = normalizeTaskScope(input.taskScope);
  const validFrom = input.validFrom || now;
  const updatedAt = input.updatedAt || now;

  return {
    id,
    category,
    content,
    normalizedKey: computeNormalizedKey(category, content) + ':' + subjectId + ':' + taskScope,
    status,
    pinned: Boolean(input.pinned),
    confidence,
    source,
    tags,
    evidenceExcerpt: normalizeContent(input.evidenceExcerpt || '').slice(0, 180),
    subjectId,
    taskScope,
    policyKey: memoryPolicyKey(category, content),
    sourceMessageId: typeof input.sourceMessageId === 'string' ? input.sourceMessageId.slice(0, 100) : null,
    sourceMessageAt: typeof input.sourceMessageAt === 'string' ? input.sourceMessageAt.slice(0, 40) : null,
    revision: Number.isSafeInteger(input.revision) && input.revision > 0 ? input.revision : 1,
    validFrom,
    validUntil: input.validUntil || input.supersededAt || null,
    knownFrom: input.knownFrom ?? updatedAt,
    updatedAt,
    ...(includeRevisions && { revisions: Array.isArray(input.revisions)
      ? input.revisions.map(version => createMemoryEntry({ ...version, id }, false))
      : [] }),
    ...(input.replaces && typeof input.replaces.id === 'string' && {
      replaces: { id: input.replaces.id, revision: Number(input.replaces.revision) },
    }),
    ...(typeof input.operationId === 'string' && { operationId: input.operationId.slice(0, 128) }),
    lastRecalledAt: input.lastRecalledAt || null,
    recallCount: Number.isFinite(Number(input.recallCount)) ? Math.max(0, Math.round(Number(input.recallCount))) : 0,
    supersededAt: input.supersededAt || null,
    supersededBy: input.supersededBy || null,
    supersedeReason: input.supersedeReason ? normalizeContent(input.supersedeReason).slice(0, 120) : null,
  };
}

function sanitizeStoredEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const content = normalizeContent(raw.content);
  if (!content) return null;
  try {
    return createMemoryEntry({
      ...raw,
      content,
      now: raw.validFrom || raw.updatedAt || nowOffsetISO(),
      knownFrom: raw.knownFrom || raw.updatedAt || raw.validFrom || '',
    });
  } catch {
    return null;
  }
}

/**
 * 计算单条记忆的时间衰减系数（OpenClaw 指数半衰期模型）
 * - 置顶（pinned）或常青类别（evergreen）恒为 1.0
 * - 近期关注（focus_radar）按 halfLifeDays（默认 21 天）平滑衰减，保底 0.15
 */
function computeDecayFactor(entry, opts = {}) {
  if (!entry) return 1.0;
  if (entry.pinned) return 1.0;
  const cat = MEMORY_CATEGORIES[entry.category];
  if (!cat || cat.evergreen) return 1.0;
  const halfLife = Number(opts.focusHalfLifeDays || cat.defaultHalfLifeDays || 21);
  if (!Number.isFinite(halfLife) || halfLife <= 0) return 1.0;

  const refMs = opts.nowMs != null ? Number(opts.nowMs) : Date.now();
  const anchorStr = entry.updatedAt || entry.validFrom;
  const anchorMs = anchorStr ? Date.parse(anchorStr) : Number.NaN;
  if (!Number.isFinite(anchorMs)) return 1.0;
  const ageDays = Math.max(0, (refMs - anchorMs) / 86400000);
  const rawDecay = Math.exp((-Math.LN2 * ageDays) / halfLife);
  return Math.max(0.15, Math.min(1.0, Number(rawDecay.toFixed(4))));
}

/**
 * 渲染人类可读的 MEMORY.md（agent-memory-core.md）真源文件
 */
function renderCoreMemoryMarkdown(entries = [], meta = {}) {
  const active = entries.filter((e) => e && e.status === 'active');
  const pending = entries.filter((e) => e && e.status === 'pending_approval');
  const superseded = entries.filter((e) => e && e.status === 'superseded');
  const lines = [
    '# Agent Memory · 个人投研画像与长期记忆（MEMORY.md）',
    '',
    `> 更新时间：${meta.updatedAt || nowOffsetISO()}  `,
    `> 活跃记忆：${active.length} 条 ｜ 待确认红线提案：${pending.length} 条 ｜ 历史演化替代：${superseded.length} 条  `,
    '> 口径边界：本文件为个人偏好、纪律与习惯记忆真源，与《现行三库》客观 A/B/C 事实严格隔离；可人工审阅，底层完整双时态记录存储于 `agent-memory-episodes.jsonl`。',
    '',
  ];

  for (const catId of VALID_CATEGORY_IDS) {
    const cat = MEMORY_CATEGORIES[catId];
    const items = active
      .filter((e) => e.category === catId)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.confidence - a.confidence || String(b.updatedAt).localeCompare(String(a.updatedAt)));
    lines.push(`## ${cat.label} (\`${catId}\`)`);
    if (items.length === 0) {
      lines.push('- *（暂无记录）*');
    } else {
      for (const it of items) {
        const pinMark = it.pinned ? '📌 ' : '';
        const dt = String(it.updatedAt || it.validFrom || '').slice(0, 10);
        const tagStr = it.tags?.length ? ` [${it.tags.join('/')}]` : '';
        lines.push(`- ${pinMark}${it.content}${tagStr} *(id:${it.id} · 置信${Math.round((it.confidence || 0.8) * 100)}% · ${dt} · ${it.source})*`);
      }
    }
    lines.push('');
  }

  if (pending.length > 0) {
    lines.push('## 待确认风控红线提案（未生效，不参与 Prompt 注入）');
    for (const p of pending) {
      lines.push(`- [待批] ${p.content} *(id:${p.id} · 来源:${p.source} · ${String(p.validFrom || '').slice(0, 10)})*`);
    }
    lines.push('');
  }

  if (superseded.length > 0) {
    lines.push('## 近期演化历史（双时态替代轨迹，最多展示最近 10 条）');
    const recentOld = [...superseded]
      .sort((a, b) => String(b.supersededAt || '').localeCompare(String(a.supersededAt || '')))
      .slice(0, 10);
    for (const old of recentOld) {
      lines.push(
        `- ~~${old.content}~~ → 已被 \`${old.supersededBy || '新记忆'}\` 替代于 ${String(old.supersededAt || '').slice(0, 10)}${old.supersedeReason ? `（${old.supersedeReason}）` : ''}`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

module.exports = {
  MEMORY_CATEGORIES,
  VALID_CATEGORY_IDS,
  VALID_STATUSES,
  VALID_SOURCES,
  nowOffsetISO,
  normalizeCategory,
  normalizeContent,
  computeNormalizedKey,
  jaccardSimilarity,
  createMemoryEntry,
  sanitizeStoredEntry,
  computeDecayFactor,
  renderCoreMemoryMarkdown,
};
