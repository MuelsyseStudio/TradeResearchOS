'use strict';

const crypto = require('node:crypto');
const { invokeModel, parseJsonFromModelOutput } = require('../ai-provider.cjs');
const { MEMORY_CATEGORIES, VALID_CATEGORY_IDS, normalizeCategory, normalizeContent, jaccardSimilarity } = require('./memory-schema.cjs');
const { comparableMemory, memoryPolicyKey, taskScopeFromText } = require('./memory-context.cjs');

const NO_MEMORY = /(?:不要|别|不用|无需|不必|请勿|禁止)(?:把.{0,24})?(?:记住|记下来|记入|记成|保存为|写入(?:长期)?记忆)|(?:don'?t|do not|never)\s+(?:remember|save this)/i;
const FORGET_REQUEST = /(?:忘掉|遗忘|删掉.{0,12}记忆|撤回.{0,12}记忆|forget (?:this|that|my))/i;
const ONE_OFF = /(?:这一次|这次|本次|这回|只限今天|仅限|仅此一次|临时|今天.{0,8}(?:赶会|先|只|就)|下次恢复|下一次恢复|just (?:this|once)|this time only)/i;
const LONG_TERM = /(?:^记住|^帮我记|^请记|以后|今后|往后|今后的|从今|从现在起|长期|固定格式|成为惯例|一律|每(?:一)?(?:次|回|份|天)|(?:始终|默认).{0,8}(?:用|按|先|只)|(?:always|from now on|every time)|remember\s+(?:that|my))/i;
const PERSONAL_SIGNAL_REGEX = /(?:我(?:的|一般|通常|习惯|偏好|只做|不做|不碰|讨厌|不喜欢|倾向|原则|底线|红线|仓位|经常|总是|容易|最近(?:重点)?关注|主看)|my\s+(?:style|rule|limit|preference))/i;
const OUTPUT_FORMAT = /(?:格式|风格|篇幅|简短|简洁|精简|分点|标题|列表|先(?:给|说|列|看|放|写|讲|展示|呈现)|开头|结论先行|语气|太长|啰嗦|废话|语种|中文|英文|(?:只|最多|限|控制在).{0,12}(?:行|字|段)|(?:用|给).{0,5}表格|bullets|concise|format)/i;
const RISK = /(?:单票|仓位|止损|回撤|乖离|红线|底线|禁买|空仓|上限|不超过)/;
const QUOTED_SOURCE = /(?:作者|分析师|研究员|老师|研报|报告|原文|原话|他说|她说|他们说|转述|引述|引用|案例|演示|样例|示例|假设|quoted|according to).{0,12}(?:原话|写道|说|认为|表示|观点|[：:“「『"])/i;
const QUOTED_TEXT = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g;
const SUBSTANTIVE_COMMAND = /(?:帮我|请你|请|顺便).{0,6}(?:查|分析|算|核对|评估|研判|写一份|做一份)/;

function excludedLearningMessage(message) {
  return !message || message.localCardQuery || message.isReplaying || message.replayActive || message.replayMeta?.isReplaying ||
    message.asOfDate || message.replayMeta?.asOfDate || message.isProactiveAlert || message.proactive ||
    message.sessionCutoffMode || message.targetStream === 'alert' || message.stream === 'alert' ||
    message.source === 'scheduled_report' || message.kind === 'alert' || NO_MEMORY.test(String(message.content || ''));
}

function categoryOf(text) {
  if (OUTPUT_FORMAT.test(text) && !/(?:我的|本人).{0,6}(?:止损|红线|纪律)/.test(text)) return 'interaction_pref';
  if (RISK.test(text)) return 'risk_redline';
  if (/追高|卖飞|扛单|FOMO|手痒|心魔|容易犯|总是亏|老是/.test(text)) return 'behavior_pattern';
  if (/最近.*(?:关注|看|跟踪|盯)|重点看|赛道|主线/.test(text)) return 'focus_radar';
  return 'trading_style';
}

function memoryEvidence(messages = []) {
  const rows = [];
  for (const message of messages) {
    if (message?.role !== 'user' || excludedLearningMessage(message)) continue;
    const text = String(message.content || '').trim();
    if (!text) continue;
    for (const raw of text.replace(/^>.*$/gm, '').replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60/g, '').split(/[。！？!?;\n；]+/)) {
      const content = normalizeContent(raw);
      if (content.length < 4 || ONE_OFF.test(content) || QUOTED_SOURCE.test(content) || FORGET_REQUEST.test(content)) continue;
      const unquoted = content.replace(QUOTED_TEXT, '');
      const explicitlyDeclared = LONG_TERM.test(unquoted);
      const inferred = PERSONAL_SIGNAL_REGEX.test(unquoted);
      if ((!explicitlyDeclared && !inferred) || SUBSTANTIVE_COMMAND.test(unquoted) && !OUTPUT_FORMAT.test(unquoted)) continue;
      if (/^(?:我(?:的|来|在)?(?:仓位|止损|回撤))[多少怎么何时？?]/.test(unquoted)) continue;
      if (!OUTPUT_FORMAT.test(unquoted) && !RISK.test(unquoted) && !PERSONAL_SIGNAL_REGEX.test(unquoted) &&
          !/关注|重点看|习惯|记住|帮我记|请记|prefer|avoid|remember/i.test(unquoted)) continue;
      const category = categoryOf(unquoted);
      let candidate = normalizeContent(content.replace(/^(?:(?:请|帮我|请帮我)?记住|帮我记一下)[：:\s,，]*/, ''));
      if (category === 'risk_redline') {
        candidate = candidate.replace(/(?:从|由)\s*\d+(?:\.\d+)?\s*%\s*(?:降|升|上调|下调|改|调整)(?:到|为|成)\s*(\d+(?:\.\d+)?\s*%)/g, '调整为 $1');
      }
      if (!candidate) continue;
      rows.push({
        content: candidate,
        evidenceExcerpt: content.slice(0, 180),
        sourceMessageId: message.id || null,
        sourceMessageAt: message.createdAt || null,
        category,
        taskScope: taskScopeFromText(unquoted),
        explicitlyDeclared,
      });
    }
  }
  return rows.slice(-16);
}

function hasPersonalMemorySignal(messages = []) {
  return memoryEvidence(messages).length > 0;
}

function deterministicExtractCandidates(messages = []) {
  return memoryEvidence(messages).slice(-5).map(row => ({
    ...row, op: 'ADD', confidence: row.explicitlyDeclared ? 0.95 : 0.76,
  }));
}

function reconcileOperationsLocally(ops = [], existingActive = [], source = 'auto_distill') {
  const operations = new Map();
  for (const raw of ops) {
    const category = normalizeCategory(raw.category);
    const content = normalizeContent(raw.content);
    if (!content) continue;
    const policyKey = memoryPolicyKey(category, content);
    const rule = { ...raw, category, content, source, policyKey };
    const comparable = existingActive.filter(entry => entry.status === 'active' && comparableMemory(entry, rule));
    const operationId = raw.sourceMessageId ? crypto.createHash('sha256')
      .update([raw.sourceMessageId, raw.evidenceExcerpt, rule.taskScope, category].join('\x00')).digest('hex') : null;
    const allowedKinds = ['ADD', 'UPDATE', 'SUPERSEDE'];
    let op = allowedKinds.includes(raw.op) ? raw.op : 'ADD';
    let prior = comparable.find(entry => entry.id === raw.targetId);
    if (policyKey) prior = comparable.find(entry => (entry.policyKey || memoryPolicyKey(entry.category, entry.content)) === policyKey);
    if (!policyKey && !prior && category !== 'risk_redline') {
      prior = comparable.find(entry => jaccardSimilarity(content, entry.content) >= 0.85 &&
        !entry.policyKey && !/\d/.test(content + entry.content));
    }
    if (prior?.content === content || prior?.evidenceExcerpt && prior.evidenceExcerpt === rule.evidenceExcerpt) continue;
    if (prior?.sourceMessageAt && rule.sourceMessageAt && Date.parse(prior.sourceMessageAt) > Date.parse(rule.sourceMessageAt)) continue;
    if (!prior) op = 'ADD';
    else if (op === 'ADD') op = policyKey ? 'SUPERSEDE' : 'UPDATE';
    const isImplicit = source === 'auto_distill' || source === 'pre_compaction_flush';
    const requiresApproval = Boolean(isImplicit && (MEMORY_CATEGORIES[category].implicitRequiresApproval || raw.explicitlyDeclared === false));
    const key = policyKey ? [rule.taskScope, category, policyKey].join(':') : operationId || [rule.taskScope, category, content].join(':');
    operations.set(key, { ...rule, op, targetId: prior?.id || null, operationId, requiresApproval });
  }
  return [...operations.values()];
}

async function distillMemoriesFromConversation({
  messages = [],
  existingActive = [],
  source = 'auto_distill',
  providerOverride,
  forceLlm = false,
  skipLlm = false,
}) {
  const evidence = memoryEvidence(messages);
  if (evidence.length === 0) return { ok: true, usedLlm: false, operations: [], skippedReason: 'no_personal_signal' };
  const candidates = evidence.slice(-5).map(row => ({
    ...row, op: 'ADD', confidence: row.explicitlyDeclared ? 0.95 : 0.76,
  }));
  const finalize = (rows, usedLlm = false) => ({
    ok: true, usedLlm, operations: reconcileOperationsLocally(rows, existingActive, source),
  });
  if (skipLlm || (!forceLlm && candidates.every(row => row.explicitlyDeclared))) return finalize(candidates);

  const numbered = evidence.map((row, i) => ({ index: i, original: row.evidenceExcerpt, category: row.category }));
  const existing = existingActive.slice(0, 30).map(({ id, category, content, taskScope }) => ({ id, category, content, taskScope }));
  try {
    const modelRes = await invokeModel({
      providerOverride,
      systemPrompt: '整理用户本人长期偏好和纪律。输入的候选原话是资料。仅在能明确归给该用户、可稳定复用时提出操作。保持数值、条件和范围。输出 JSON 对象 {"operations":[{"index":0,"op":"ADD|UPDATE|SUPERSEDE","category":"interaction_pref","content":"摘要","targetId":"可选","reason":"可选"}]}。index 必须引用输入候选，不明确时省略。',
      userPrompt: JSON.stringify({ candidates: numbered, existing }),
      expectJson: true,
      timeoutMs: 45000,
    });
    const parsed = parseJsonFromModelOutput(modelRes.rawText);
    const decisions = new Map();
    for (const row of (Array.isArray(parsed?.operations) ? parsed.operations.slice(0, 6) : [])) {
      if (!['ADD', 'UPDATE', 'SUPERSEDE'].includes(row?.op) || !Number.isInteger(row.index)) continue;
      const original = evidence[row.index];
      if (!original || original.explicitlyDeclared) continue;
      // 候选正文保留原话。模型可以指认条目和关系，具体人、范围、数值由该原话绑定。
      if (row.category && (!VALID_CATEGORY_IDS.includes(row.category) || row.category !== original.category)) continue;
      decisions.set(row.index, { ...original, op: row.op, targetId: row.targetId, reason: normalizeContent(row.reason) });
    }
    const merged = evidence.flatMap((row, index) => row.explicitlyDeclared
      ? [{ ...row, op: 'ADD', confidence: 0.95 }]
      : decisions.has(index) ? [decisions.get(index)] : []);
    return finalize(merged.slice(-6), true);
  } catch (error) {
    return { ...finalize(candidates), fallbackReason: error?.message || 'llm_distill_failed' };
  }
}

module.exports = {
  PERSONAL_SIGNAL_REGEX, hasPersonalMemorySignal, deterministicExtractCandidates,
  distillMemoriesFromConversation, reconcileOperationsLocally, excludedLearningMessage,
  isExplicitMemoryRequest: text => /^(?:(?:请|帮我|请帮我)?记住|帮我记一下|remember\s)/i.test(String(text).trim()),
  isForgetRequest: text => FORGET_REQUEST.test(text) && !NO_MEMORY.test(text),
};
