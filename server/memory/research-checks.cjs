'use strict';

const { parseIntelCutoff } = require('../phase3-intel-bridge.cjs');

const INDEX_CODES = {
  沪深300: '1.000300', 上证指数: '1.000001', 深证成指: '0.399001',
  科创50: '1.000688', 创业板指: '0.399006', 中证500: '1.000905', 中证1000: '1.000852',
};
const LESSONS = {
  disclosure: {
    title: '公告是否已披露',
    instruction: '核对目标公司的公告原件和首次披露时刻，再与核验时点比较。当天只有披露日期时，盘中应标为待核。',
    exception: '只问报告覆盖哪个会计期间时，按报告期回答。',
  },
  index_turnover: {
    title: '指数成交额口径',
    instruction: '先核对指数代码、交易日和指数本身的成交额，再换算到用户指定单位并引用来源。指数行缺失时标为待核。',
    exception: '用户明确问沪深两市或全市场成交额时，使用对应市场合计。',
  },
};

function researchTask(text) {
  const input = String(text || '').split(/[\n；;]/).filter(line => !/^\s*[\p{L}\p{N}_]{2,16}\s*[:：]/u.test(line)).join(' ');
  if (/(?:报告期|财报|年报|季报|公告)/.test(input)) {
    if (/(?:当时|截至|之前|开盘|收盘|核验时点|截止点|可见|已披露|能用|是否发布|是否公开)/.test(input) &&
        !/(?:只|仅)(?:问|查|要).{0,15}(?:报告期|会计期间)/.test(input)) return 'disclosure';
    if (/(?:仅|只)?问.{0,12}(?:报告期|会计期间)|(?:覆盖|属于|对应).{0,12}(?:会计期间|报告期)/.test(input)) return 'report_period';
  }
  if (!/成交(?:总)?额|交易金额/.test(input)) return null;
  if (/(?:只|仅)(?:问|查|要).{0,8}(?:全市场|两市|沪深京)|(?:全市场|两市|沪深京)(?:的|合计)?成交(?:总)?额/.test(input)) {
    return 'market_turnover';
  }
  if (/指数|科创50|沪深300|中证\d+|深证成指|创业板指/.test(input) || /(?:[01]\.\d{6}|\d{6}\.(?:SH|SZ))/i.test(input)) {
    return 'index_turnover';
  }
  return null;
}

function reportSubject(text) {
  return String(text || '').match(/(?:[012]\.)?\d{6}(?:\.(?:SH|SZ|BJ))?/i)?.[0].match(/\d{6}/)?.[0] || '';
}

function indexCode(text) {
  const raw = String(text || '');
  const direct = raw.match(/\b(?:[01]\.\d{6}|\d{6}\.(?:SH|SZ))\b/i)?.[0].toUpperCase();
  if (direct?.endsWith('.SH')) return '1.' + direct.slice(0, 6);
  if (direct?.endsWith('.SZ')) return '0.' + direct.slice(0, 6);
  if (direct) return direct;
  for (const [name, code] of Object.entries(INDEX_CODES)) {
    if (raw.includes(name)) return code;
  }
  return '';
}

function fields(text) {
  const out = new Map();
  for (const field of String(text || '').split(/[\n；;]/).slice(0, 24)) {
    const item = /^\s*([\p{L}\p{N}_]{2,16})\s*[:：]\s*(.{1,250})\s*$/u.exec(field);
    if (!item) continue;
    const value = item[2].trim();
    out.set(item[1], out.has(item[1]) && out.get(item[1]) !== value ? null : value);
  }
  return out;
}

function readResearchEvidence(text, question = '') {
  const note = fields(text);
  const source = note.get('来源') || note.get('资料来源') || note.get('证据来源');
  if (!source) return null;
  const subject = reportSubject(note.get('证券代码') || note.get('股票代码') || note.get('公告主体'));
  const reportPeriod = note.get('报告期') || note.get('报告期末');
  const publishedAt = note.get('首次披露') || note.get('首次披露时间') || note.get('首次披露时刻') || note.get('披露日期');
  const cutoff = note.get('核验时点') || note.get('截止时点') || note.get('截止时间') ||
    fields(question).get('核验时点');
  if (reportPeriod || publishedAt) {
    return { source, sourceKind: 'user_excerpt', subject, reportPeriod, publishedAt, cutoff };
  }
  const code = indexCode(note.get('指数代码') || note.get('指数'));
  const tradeDate = note.get('交易日') || note.get('数据日期');
  const indexAmount = note.get('指数成交额');
  const marketAmount = note.get('两市成交额') || note.get('全市场成交额') || note.get('市场成交额');
  const marketScope = note.get('两市成交额') ? '沪深两市' : note.get('全市场成交额') ? '全市场' : note.get('统计范围');
  if (tradeDate) return { source, sourceKind: 'user_excerpt', code, tradeDate, indexAmount, marketAmount, marketScope };
  return null;
}

function quantity(text) {
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*(亿元|万元|元)$/.exec(String(text || '').replaceAll(',', '').trim());
  if (!match) return null;
  const amountYuan = Number(match[1]) * { 元: 1, 万元: 1e4, 亿元: 1e8 }[match[2]];
  return Number.isFinite(amountYuan) ? { amountYuan, unit: match[2] } : null;
}

function decimal(value) {
  return String(Number(value.toPrecision(14)));
}

function classifyOutcome(task, question, evidence) {
  const sourceLine = evidence?.source
    ? (evidence.sourceKind === 'workspace_tool' ? '来源 ' : '依据你提供的资料 ') + evidence.source
    : '';
  if (task === 'disclosure' || task === 'report_period') {
    const requested = reportSubject(String(question).split(/[\n；;]/)[0]);
    if (requested && requested !== evidence?.subject) return { status: 'unknown', reason: '缺少与目标证券匹配的公告原件' };
    if (task === 'report_period') {
      const period = parseIntelCutoff(evidence?.reportPeriod);
      return period ? { status: 'verified', value: period.day,
        reply: `报告期末为 ${period.day}。\n${sourceLine}。` }
        : { status: 'unknown', reason: '资料缺少明确的报告期' };
    }
    const publication = parseIntelCutoff(evidence?.publishedAt);
    const cutoff = parseIntelCutoff(evidence?.cutoff);
    if (!publication || !cutoff) return { status: 'unknown', reason: '缺少首次披露时刻或核验时点' };
    if (!/\d{2}:\d{2}/.test(evidence.publishedAt) && /\d{2}:\d{2}/.test(evidence.cutoff) && publication.day === cutoff.day) {
      return { status: 'unknown', reason: '资料只有披露日期，同日盘中可见性待核' };
    }
    const visible = publication.instant <= cutoff.instant;
    return { status: 'verified', value: visible, timestamp: evidence.publishedAt,
      reply: `${evidence.cutoff} 时${visible ? '已披露' : '尚未披露'}。首次披露为 ${evidence.publishedAt}。\n${sourceLine}。` };
  }
  if (task === 'index_turnover' || task === 'market_turnover') {
    const index = task === 'index_turnover';
    const requested = indexCode(question);
    const requestedDate = String(question).match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    if (!parseIntelCutoff(evidence?.tradeDate) || requestedDate && evidence.tradeDate !== requestedDate ||
        (index && (!evidence.code || requested && evidence.code !== requested))) {
      return { status: 'unknown', reason: '缺少与代码和交易日匹配的成交额资料' };
    }
    if (!index && (!evidence.marketScope || /沪深两市/.test(question) && evidence.marketScope !== '沪深两市' ||
        /全市场/.test(question) && evidence.marketScope !== '全市场')) {
      return { status: 'unknown', reason: '缺少与所问市场范围匹配的合计' };
    }
    const amount = quantity(index ? evidence.indexAmount : evidence.marketAmount);
    if (!amount) return { status: 'unknown', reason: index ? '该指数行缺少成交额或金额单位' : '缺少所问市场合计或金额单位' };
    const unit = String(question).split(/[；;\n]/)[0].match(/(?:单位|换算成|用|以|折算为)\s*[:：]?\s*(亿元|万元|元)/)?.[1] || amount.unit;
    const shown = decimal(amount.amountYuan / { 亿元: 1e8, 万元: 1e4, 元: 1 }[unit]);
    return { status: 'verified', value: amount.amountYuan, unit,
      reply: `${evidence.tradeDate} ${index ? evidence.code + ' 指数' : evidence.marketScope}成交额为 ${shown} ${unit}。\n${sourceLine}。` };
  }
  return { status: 'unknown', reason: '本次反馈需要核对原始资料或任务口径' };
}

function turnoverToolEvidence(block, question) {
  const code = indexCode(question);
  const row = block?.indices?.find(item => item.secid === code && typeof item.amountYi === 'number');
  if (!row || !parseIntelCutoff(block.tradeDate) || !row.source) return null;
  return { source: row.source, sourceKind: 'workspace_tool', code, tradeDate: block.tradeDate,
    indexAmount: decimal(row.amountYi) + '亿元' };
}

function checkAnswer(task, question, evidence, answer) {
  const expected = classifyOutcome(task, question, evidence);
  if (expected.status !== 'verified') return { status: 'unverified', reason: expected.reason };
  const text = String(answer);
  const sameSource = !evidence?.source || text.includes(evidence.source);
  let correct = false;
  if (task === 'disclosure') {
    const negative = /(?:尚未|仍未|未能|并未|还未|还没|没有|未)(?:完成)?(?:披露|公开)|不可见|不能用/.test(text);
    const positive = /已(?:经)?(?:正式)?(?:披露|公开)|可以使用/.test(text);
    correct = text.includes(expected.timestamp) && Boolean(expected.value ? positive && !negative : negative);
  } else if (task === 'report_period') {
    correct = text.includes(expected.value);
  } else {
    const values = Array.from(text.matchAll(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*(亿元|万元|元)/g), match => quantity(match[0]));
    correct = text.includes(evidence.tradeDate) && text.includes(task === 'index_turnover' ? evidence.code : evidence.marketScope) &&
      values.length === 1 && values.every(value => value && value.unit === expected.unit &&
        Math.abs(value.amountYuan - expected.value) <= Math.max(0.01, expected.value * 1e-10));
  }
  return { status: correct && sameSource ? 'passed' : 'failed', expected: expected.value };
}

function verifyLesson(task) {
  if (task === 'disclosure') {
    const source = { source: '独立留出公告', subject: '600002', reportPeriod: '2024-12-31', publishedAt: '2025-04-19 17:25' };
    const question = '600002 年报在截止点是否已披露';
    const negative = classifyOutcome(task, question, { ...source, cutoff: '2025-04-19 15:00' });
    const positive = classifyOutcome(task, question, { ...source, cutoff: '2025-04-19 19:00' });
    const partial = classifyOutcome(task, question, { ...source, publishedAt: '2025-04-19', cutoff: '2025-04-19 15:00' });
    const exception = classifyOutcome(researchTask('只问这份年报覆盖哪个会计期间'), '问会计期间', source);
    return negative.value === false && positive.value === true && partial.status === 'unknown' && exception.value === '2024-12-31';
  }
  if (task === 'index_turnover') {
    const quote = { source: '独立留出快照', code: '1.000688', tradeDate: '2025-09-12',
      indexAmount: '865432万元', marketAmount: '20870亿元', marketScope: '全市场' };
    const question = '请给 2025-09-12 科创50指数成交额，单位用亿元';
    const match = classifyOutcome(task, question, quote);
    const absent = classifyOutcome(task, question, { ...quote, indexAmount: null });
    const exception = classifyOutcome(researchTask('只问全市场成交额'), '只问全市场成交额', quote);
    return match.value === 8654320000 && match.unit === '亿元' && absent.status === 'unknown' && exception.value === 2087000000000;
  }
  return false;
}

module.exports = { LESSONS, researchTask, readResearchEvidence, classifyOutcome, turnoverToolEvidence, checkAnswer, verifyLesson };
