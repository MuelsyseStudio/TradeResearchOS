'use strict';

const { parseIntelCutoff } = require('../phase3-intel-bridge.cjs');

const TASK_LABELS = {
  all: '全部任务',
  premarket_brief: '盘前早报',
  daily_review: '日度复盘',
  judgment: '个股研判',
};

function normalizeTaskScope(value) {
  return Object.hasOwn(TASK_LABELS, value) ? value : 'all';
}

function taskScopeFromText(text) {
  const task = String(text || '').replace(/(?:不用|不要按|别用|并非|不是).{0,5}(?:晨报|早报|研判|复盘)(?:的?格式)?/g, '');
  if (/盘前(?:早报|简报|晨报)|晨报|早报|pre[- ]?market (?:brief|report)/i.test(task)) return 'premarket_brief';
  if (/日度复盘|盘后复盘|每日复盘|^复盘|daily review/i.test(task)) return 'daily_review';
  if (/个股研判|单股研判|个股分析|stock judgment/i.test(task)) return 'judgment';
  return 'all';
}

function memoryPolicyKey(category, text) {
  if (category === 'risk_redline') {
    if (!/(?:单票|单只|单股).{0,18}(?:仓位|敞口)|(?:仓位|敞口).{0,10}(?:单票|单只|单股)/.test(text)) return '';
    if (!/上限|最多|不得超过|不超|不高于|改(?:为|成)|从.{1,20}(?:降|升|改)|cap|limit/.test(text)) return '';
    const account = /(?:账户|组合)[「“『]([^」”』]+)[」”』]/.exec(text)?.[1];
    if (!account && /账户|账号|组合/.test(text)) return '';
    return 'single-position-cap:' + (account?.trim() || 'default');
  }
  if (category !== 'interaction_pref') return '';
  if (/先(?:给|说|列|看|放|写|讲|展示|呈现)|放在开头|开头(?:放|先|列)|优先(?:展示|写|列)|结论先行/.test(text)) {
    return 'opening-order';
  }
  if (/简短|精简|简洁|啰嗦|篇幅|(?:只|最多|限|控制在).{0,10}(?:行|字|段)/.test(text)) return 'length';
  return '';
}

function sameMemoryScope(left, right) {
  return (left.subjectId || 'workspace-owner') === (right.subjectId || 'workspace-owner') &&
    normalizeTaskScope(left.taskScope) === normalizeTaskScope(right.taskScope);
}

function comparableMemory(left, right) {
  return left.category === right.category && sameMemoryScope(left, right);
}

function changedMemory(entry, changes, knownFrom) {
  const { revisions = [], ...previous } = entry;
  return {
    ...entry,
    ...changes,
    revision: entry.revision + 1,
    knownFrom,
    updatedAt: knownFrom,
    revisions: [...revisions, previous],
  };
}

function resolveMemoryAt(entry, effectiveCutoff, knowledgeCutoff) {
  if (!effectiveCutoff || !knowledgeCutoff || entry.status === 'deleted') return null;
  const versions = [entry, ...(entry.revisions || []).slice().reverse()];
  const selected = versions.find(version => {
    const valid = parseIntelCutoff(version.validFrom);
    const known = parseIntelCutoff(version.knownFrom ?? version.updatedAt ?? version.validFrom);
    return valid && known && valid.instant <= effectiveCutoff.instant && known.instant <= knowledgeCutoff.instant;
  });
  if (!selected || !['active', 'superseded'].includes(selected.status)) return null;
  const until = parseIntelCutoff(selected.validUntil);
  if ((until && effectiveCutoff.instant >= until.instant) || (selected.status === 'superseded' && !until)) return null;
  const { revisions, ...visible } = selected;
  return { ...visible, status: 'active' };
}

/** 日度复盘可指定精确时点，旧日期数据包默认按该交易日回放。 */
function dailyReviewMemoryOptions(packet, options = {}) {
  const day = packet?.actualTradeDate || packet?.tradeDate;
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const candidates = [options.asOfDate, options.replayAsOfDate, packet?.asOfDate, packet?.replayAsOfDate]
    .filter(value => value != null && value !== '');
  if (candidates.some(value => !parseIntelCutoff(value)) || (day && !parseIntelCutoff(day)) ||
      (options.replayActive === true && options.asOfDate === null)) {
    return { replayActive: true, asOfDate: null };
  }
  if (options.reviewMode === 'retrospective' && !candidates.length && !packet?.replayActive && !options.replayActive) {
    return { replayActive: false, reviewMode: 'retrospective' };
  }
  if (day && day !== today) candidates.push(day);
  const earliest = candidates.reduce((result, value) => {
    const time = parseIntelCutoff(value);
    if (!time) return result;
    return !result || time.instant < result.time.instant ? { value, time } : result;
  }, null);
  const replayActive = Boolean(earliest || options.replayActive || packet?.replayActive || (day && day !== today));
  return { replayActive, ...(earliest && { asOfDate: earliest.value }) };
}

function formatPremarketFallback(snapshot, preferenceText, hypotheses = []) {
  const summary = snapshot?.summaryMarkdown || '本时段暂无通过截止点检查的事实（数据待补）。';
  const preferred = /开头.{0,8}(?:反证|缺口)|(?:反证|缺口).{0,8}开头|先(?:给|列|看|放|写|说|展示).{0,5}(?:反证|证据缺口)|优先(?:展示|列).{0,5}(?:反证|证据缺口)/.test(preferenceText);
  if (!preferred) return summary;
  const cautions = [
    ...hypotheses.map(item => item.falsifyCondition).filter(Boolean).slice(0, 3),
    ...(snapshot?.stepResults || []).filter(item => item.status !== 'ok' && item.reason)
      .slice(0, 3).map(item => item.stepName + ' · ' + item.reason),
  ];
  return ['### 反证与待核', ...(cautions.length ? cautions.map(item => '- ' + item) : ['- 当前快照没有可列出的反证。']), '', summary].join('\n');
}

module.exports = {
  TASK_LABELS,
  normalizeTaskScope,
  taskScopeFromText,
  memoryPolicyKey,
  sameMemoryScope,
  comparableMemory,
  changedMemory,
  resolveMemoryAt,
  dailyReviewMemoryOptions,
  formatPremarketFallback,
};
