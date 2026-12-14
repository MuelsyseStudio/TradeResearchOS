'use strict';

const { equitySession } = require('./equity-session-calendar.cjs');

const indices = ['000001.SH', '399001.SZ', '399006.SZ', '000688.SH', '000300.SH', '000016.SH', '899050.BJ'];
const operators = {
  '>': (value, threshold) => value > threshold,
  '>=': (value, threshold) => value >= threshold,
  '<': (value, threshold) => value < threshold,
  '<=': (value, threshold) => value <= threshold,
};

function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function instant(value) {
  if (typeof value !== 'string' || !validDay(value.slice(0, 10)) ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  return Date.parse(value);
}

function tradeDates(start, end) {
  const dates = [];
  if (!validDay(start) || !validDay(end) || start > end) return null;
  for (let ms = Date.parse(start); ms <= Date.parse(end); ms += 86400000) {
    const day = new Date(ms).toISOString().slice(0, 10);
    const session = equitySession(day, 'CN');
    if (session === null) return null;
    if (session) dates.push(day);
  }
  return dates;
}

function ruleError(rule, { requireCalendar = true } = {}) {
  if (!rule || !['anchor', 'source'].every(k => typeof rule[k] === 'string' && rule[k].trim())) return '缺少原预设或出处';
  if ([rule.anchor, rule.source].some(text => /[\r\n]/.test(text))) return '观察锚与出处须各占一行';
  const scopeValid = rule.metric === 'turnover'
    ? rule.scope === '沪深两市' && rule.unit === '亿元'
    : indices.includes(rule.scope) && ((rule.metric === 'indexClose' && rule.unit === '点') ||
        (rule.metric === 'indexChangePct' && rule.unit === '%'));
  if (!scopeValid) return '指标、市场范围与单位不匹配';
  if (!Object.hasOwn(operators, rule.operator) || !Number.isFinite(rule.threshold)) return '比较符或阈值无效';
  if (!validDay(rule.startDate) || !validDay(rule.endDate) || rule.startDate > rule.endDate) return '原窗口起止日期无效';
  const dates = tradeDates(rule.startDate, rule.endDate);
  if (requireCalendar && dates === null) return '交易所日历未覆盖原窗口，缺失交易日待核';
  const maxDays = dates?.length ?? (1 + (Date.parse(rule.endDate) - Date.parse(rule.startDate)) / 86400000);
  if (!Number.isSafeInteger(rule.consecutiveDays) || rule.consecutiveDays < 1 || rule.consecutiveDays > maxDays) {
    return '连续交易日数须在原窗口交易日数以内';
  }
  return '';
}

function availableObservation(row, rule, cutoff) {
  return row && row.metric === rule.metric && row.scope === rule.scope && row.unit === rule.unit &&
    Number.isFinite(row.value) && (rule.metric === 'indexChangePct' || row.value > 0) &&
    typeof row.source === 'string' && Boolean(row.source.trim()) && validDay(row.date) &&
    instant(row.availableAt) >= Date.parse(row.date + 'T15:00:00+08:00') && instant(row.availableAt) <= cutoff;
}

function evaluateWindow(rule, observations, asOf) {
  const err = ruleError(rule);
  const expectedDates = tradeDates(rule?.startDate, rule?.endDate) || [];
  const result = { verdict: '待核', expectedDates, missingDates: [], observations: [], reasons: [] };
  if (err) result.reasons.push(err);
  const cutoff = instant(asOf);
  if (!Number.isFinite(cutoff)) result.reasons.push('核验截止时点无效');
  if (expectedDates.length && cutoff < Date.parse(expectedDates.at(-1) + 'T15:00:00+08:00')) result.reasons.push('原窗口尚未收盘');
  let streak = 0;
  let longest = 0;
  for (const date of expectedDates) {
    const matches = (Array.isArray(observations) ? observations : []).filter(
      r => r?.date === date && availableObservation(r, rule, cutoff));
    result.observations.push(...matches);
    if (!matches.length) {
      result.missingDates.push(date);
      streak = 0;
    } else if (matches.some(row => row.value !== matches[0].value)) {
      result.reasons.push(date + ' 同口径来源数值冲突');
      streak = 0;
    } else if (!err) {
      streak = operators[rule.operator](matches[0].value, rule.threshold) ? streak + 1 : 0;
      longest = Math.max(longest, streak);
    }
  }
  if (result.missingDates.length) result.reasons.push('缺少同口径收盘证据');
  if (!result.reasons.length) result.verdict = longest >= rule.consecutiveDays ? '成立' : '证伪';
  return result;
}

function describeRule(r) {
  const metric = { turnover: '成交额', indexClose: '收盘点位', indexChangePct: '收盘涨跌幅' }[r.metric];
  return r.startDate + ' 至 ' + r.endDate + '，' + r.scope + ' ' + metric + ' ' + r.operator + ' ' +
    r.threshold + ' ' + r.unit + '，至少连续 ' + r.consecutiveDays + ' 个交易日。来源 ' + r.source;
}

module.exports = { availableObservation, describeRule, evaluateWindow, instant, ruleError, tradeDates, validDay };
