'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { workspaceStateFile, workspaceStateFileReadOnly } = require('../app-paths.cjs');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { excludedLearningMessage } = require('./memory-distiller.cjs');
const { localProvider } = require('./provider-registry.cjs');
const { LESSONS, researchTask, readResearchEvidence, classifyOutcome, checkAnswer, verifyLesson } = require('./research-checks.cjs');

const LEARNING_FILE = 'bot-learning.local.json';
const RULE_VERSION = 'research-checks-v1';
const FEEDBACK_TYPES = new Set(['fact', 'process', 'preference']);
const ID_PATTERN = /^[\w-]{6,100}$/;

function loadLearning() {
  const target = workspaceStateFileReadOnly(LEARNING_FILE);
  try {
    const state = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (state.version !== 1 || !state.answers || !state.corrections || !state.lessons) {
      throw new Error('经验记录格式无法读取');
    }
    return state;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, answers: {}, corrections: {}, lessons: {} };
  }
}

function saveLearning(data) {
  atomicWriteFileSync(workspaceStateFile(LEARNING_FILE), JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function feedbackError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function compactTool(record) {
  const result = record.result;
  const args = Object.fromEntries(['date', 'asOfDate', 'query', 'symbol', 'secid'].flatMap(key =>
    typeof record.args?.[key] === 'string' ? [[key, text(record.args[key], 120)]] : []));
  return {
    tool: record.tool, status: result?.error || result?.blocked || result?.ok === false ? 'error' : 'ok',
    ...(record.latencyMs != null && { latencyMs: record.latencyMs }),
    ...(Object.keys(args).length && { args }),
    ...(result?.tradeDate && { tradeDate: text(result.tradeDate, 40) }),
    ...(result?.source && { source: text(result.source, 120) }),
  };
}

function recordAnswer({ message, prompt, task, taskScope, recordedAt, tools = [], sources = [], references = [],
  lesson, evidence, assessment, correctionId, correctionTarget, learnedMemories = [], modelRuns = [] }) {
  const state = loadLearning();
  const previous = state.answers[message.id];
  if (previous) return previous;
  const record = {
    id: message.id, prompt: text(prompt.content, 1800), reply: text(message.content, 2400),
    promptId: prompt.id, subject: 'workspace-owner', task, taskScope, recordedAt,
    businessCutoff: evidence?.cutoff || evidence?.tradeDate || null,
    knowledgeCutoff: message.createdAt || recordedAt,
    latencyMs: recordedAt ? Math.max(0, Date.now() - Date.parse(recordedAt)) : null,
    modelRuns: modelRuns.map(({ callId, usageMetrics }) => ({
      callId, totalTokens: usageMetrics?.actualTotalTokens ?? null, costUsd: usageMetrics?.costUsd ?? null,
    })),
    provider: message.providerUsed, model: message.modelUsed, ruleVersion: RULE_VERSION,
    tools: tools.slice(0, 32).map(compactTool),
    sources: sources.slice(0, 20).map(source => text(source, 120)).filter(Boolean),
    memories: references,
    learnedMemories,
    lesson: lesson ? { id: lesson.id, revision: lesson.revision, cited: Boolean(assessment?.used) } : null,
    evidence: evidence || null,
    assessment: assessment || null,
    correctionTarget: correctionTarget || null,
  };
  state.answers[message.id] = record;
  if (correctionId && state.corrections[correctionId]) state.corrections[correctionId].repairAnswerId = message.id;
  saveLearning(state);
  return record;
}

function caseDigest(prompt) {
  return crypto.createHash('sha256').update(text(prompt, 1800).replace(/\s+/g, '')).digest('hex');
}

function getActiveLesson(task, prompt) {
  if (!LESSONS[task]) return null;
  try {
    const lesson = loadLearning().lessons[task];
    return lesson?.status === 'active' && lesson.ruleVersion === RULE_VERSION &&
      !lesson.inapplicableCases?.includes(caseDigest(prompt)) ? lesson : null;
  } catch {
    return null;
  }
}

function resolveAnswer(state, id, legacyLookup) {
  if (typeof id !== 'string' || !id.startsWith('msg-a-') || !ID_PATTERN.test(id)) throw feedbackError(404, '找不到这条回答');
  const answer = state.answers[id] || legacyLookup(id);
  if (!answer) throw feedbackError(404, '本工作空间找不到这条回答');
  if (answer.excluded) throw feedbackError(409, '这条对话仅用于当前任务');
  return answer;
}

function getAnswerBasis(id, legacyLookup) {
  const state = loadLearning();
  const answer = resolveAnswer(state, id, legacyLookup);
  const corrections = Object.values(state.corrections).filter(item => item.answerId === id);
  const selectedId = answer.lesson?.id || corrections.findLast(item => item.lessonId)?.lessonId;
  const selected = selectedId && Object.values(state.lessons).find(lesson => lesson.id === selectedId);
  const byId = new Map(localProvider.listEntries().map(entry => [entry.id, entry]));
  const memories = (answer.memories || []).map(ref => {
    const entry = byId.get(ref.id);
    const revision = entry?.revision === ref.revision ? entry : entry?.revisions.find(item => item.revision === ref.revision);
    return { ...ref, content: revision?.content, evidenceExcerpt: revision?.evidenceExcerpt, withdrawn: !entry };
  });
  return {
    ok: true, answer: { ...answer, memories }, corrections,
    lesson: selected ? { ...selected, ...LESSONS[selected.task] } : null,
  };
}

function submitCorrection({ answerId, operationId, kind, detail, evidenceText }, legacyLookup) {
  if (typeof operationId !== 'string' || !ID_PATTERN.test(operationId) || Object.hasOwn(Object.prototype, operationId) ||
      !FEEDBACK_TYPES.has(kind) || !text(detail, 1200)) {
    throw feedbackError(400, '请写明需要纠正的内容');
  }
  if (excludedLearningMessage({ content: detail + '\n' + (evidenceText || '') })) {
    throw feedbackError(409, '这段内容仅用于本次对话');
  }
  const state = loadLearning();
  const answer = resolveAnswer(state, answerId, legacyLookup);
  const existing = state.corrections[operationId];
  if (existing) {
    if (existing.answerId !== answerId) throw feedbackError(409, '纠正编号已关联另一条回答');
    return { ok: true, correction: existing, duplicate: true };
  }
  const task = answer.task || researchTask(answer.prompt);
  const source = kind === 'preference' ? null : readResearchEvidence(evidenceText || detail, answer.prompt) || answer.evidence;
  const result = kind === 'preference' ? null : classifyOutcome(task, answer.prompt, source);
  const sourcesMissing = /(?:缺少|未提供|没有|暂无|找不到).{0,16}(?:资料|证据|原件|披露时刻|成交额)|无法(?:核实|确定|判断)|待核/.test(answer.reply);
  const original = source && (!sourcesMissing || answer.evidence)
    ? checkAnswer(task, answer.prompt, source, answer.reply)
    : null;
  const repair = result?.status === 'verified' ? result.reply : null;
  const checked = repair ? checkAnswer(task, answer.prompt, source, repair) : null;
  const verified = checked?.status === 'passed';
  const now = new Date().toISOString();
  const correction = {
    id: operationId, answerId, kind, detail: text(detail, 1200), at: now,
    evidence: source || null, status: verified ? 'verified' : 'pending',
    originalCheck: original?.status || 'unverified', repair, reason: result?.reason || null,
    lessonId: null,
  };
  if (verified && original?.status === 'failed' && LESSONS[task] && verifyLesson(task)) {
    const current = state.lessons[task];
    const lesson = {
      id: current?.id || 'lesson-' + crypto.randomUUID(), task, ruleVersion: RULE_VERSION,
      revision: (current?.revision || 0) + 1, status: 'active',
      correctionId: operationId, validatedAt: now, validation: 'fixed_business_cases_v1',
      inapplicableCases: current?.inapplicableCases || [],
    };
    if (current?.status === 'active') lesson.revision = current.revision;
    state.lessons[task] = lesson;
    correction.lessonId = lesson.id;
  }
  state.corrections[operationId] = correction;
  saveLearning(state);
  return { ok: true, correction };
}

function changeLesson({ answerId, lessonId, action }, legacyLookup) {
  const state = loadLearning();
  const answer = resolveAnswer(state, answerId, legacyLookup);
  const lesson = Object.values(state.lessons).find(item => item.id === lessonId &&
    (answer.lesson?.id === item.id || Object.values(state.corrections).some(correction =>
      correction.answerId === answerId && correction.lessonId === item.id)));
  if (!lesson) throw feedbackError(404, '找不到这条经验');
  if (action === 'revoke') {
    if (lesson.status === 'active') {
      lesson.status = 'revoked';
      lesson.revokedAt = new Date().toISOString();
      saveLearning(state);
    }
  } else if (action === 'not_applicable') {
    if (!answer.markedInapplicable) {
      answer.markedInapplicable = true;
      lesson.inapplicableCases = [...new Set([...(lesson.inapplicableCases || []), caseDigest(answer.prompt)])];
      saveLearning(state);
    }
  } else {
    throw feedbackError(400, '请选择经验操作');
  }
  return { ok: true, status: lesson.status };
}

function looksLikeCorrection(text) {
  return /(?:刚才|上一条|上次|你(?:方才|之前)|这条回答).{0,28}(?:错|混用|混淆|误|应当|应该|要用|要看|口径|当成|算成)/s.test(text);
}

module.exports = {
  LEARNING_FILE, recordAnswer, getAnswerBasis, submitCorrection,
  changeLesson, getActiveLesson, looksLikeCorrection,
};
