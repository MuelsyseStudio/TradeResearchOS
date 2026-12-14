'use strict';

const { calendarDate } = require('../peer-compare-engine.cjs');
const { marketForSymbol, getLocalClockParts } = require('../equity-session-calendar.cjs');

const CONDITION_OPERATORS = new Map([
  ['price_above', ['price', '>=']], ['price_below', ['price', '<=']],
  ['price_gt', ['price', '>']], ['price_lt', ['price', '<']],
  ['pct_above', ['changePct', '>=']], ['pct_below', ['changePct', '<=']],
]);

function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeRule(alert) {
  const condition = String(alert.ruleCondition || '').trim();
  const fromId = /^watch:(price_above|price_below|pct_above|pct_below)$/.exec(alert.signalId || '');
  const known = CONDITION_OPERATORS.get(condition || fromId?.[1]);
  if (known) return { field: known[0], operator: known[1], threshold: numeric(alert.threshold) };

  // A technical alert stores its metric, operator and value as one literal. Only price metrics
  // with the original numeric threshold can be compared to a closing price.
  const technical = /^(price|close)\s*(>=|<=|>|<)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/i.exec(condition);
  if (!technical) return null;
  const threshold = numeric(alert.threshold);
  if (threshold === null || threshold !== numeric(technical[3])) return null;
  return { field: 'price', operator: technical[2], threshold };
}

function comparisonDay(alert) {
  // The caller resolves the exchange session, including unzoned timestamps from overseas feeds.
  if (alert.tradeDate != null) return calendarDate(alert.tradeDate);
  const bar = String(alert.barTime || '').trim();
  if (calendarDate(bar)) return bar;
  const market = marketForSymbol(alert.market) || marketForSymbol(alert.secid);
  if (market && /(?:Z|[+-]\d{2}:\d{2})$/i.test(bar)) {
    const time = Date.parse(bar);
    return Number.isFinite(time) ? getLocalClockParts(new Date(time), market).dateStr : null;
  }
  return (market === 'CN' || market === 'HK') && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(bar)
    ? calendarDate(bar.slice(0, 10)) : null;
}

// quote is a finalized, unadjusted exchange close as of the caller's cutoff.
// changePct, when available, is in percentage points against the exchange reference close.
function evaluateAlertClose(alert, quote) {
  const event = alert || {};
  const closePrice = numeric(quote?.price);
  if (closePrice === null || closePrice <= 0) return { status: 'pending', note: '当日收盘价待补。' };
  const day = comparisonDay(event);
  if (!day || !calendarDate(quote.date) || day !== quote.date) {
    return { status: 'pending', note: '缺少与预警交易日一致的收盘记录。' };
  }
  const rule = normalizeRule(event);
  if (!rule) return { status: 'unassessable', note: '单凭收盘价无法判定该预警，原规则缺少可直接对照的单一方向及数值条件。' };
  const { field, operator, threshold } = rule;
  const percent = field === 'changePct';
  if (threshold === null || (!percent && threshold <= 0)) {
    return { status: 'unassessable', note: percent ? '原预警缺少有效涨跌幅阈值。' : '原预警缺少有效价格阈值。' };
  }
  const value = percent ? numeric(quote.changePct) : closePrice;
  if (value === null) return { status: 'pending', note: '同口径的收盘涨跌幅待补。' };
  const upward = operator.startsWith('>');
  const equalAllowed = operator.endsWith('=');
  const held = value === threshold ? equalAllowed : (upward ? value > threshold : value < threshold);
  const unit = percent ? '%' : '';
  const subject = percent ? '收盘涨跌幅' : '收盘价';
  const outcome = percent
    ? (held ? '收盘仍满足涨跌幅条件' : '收盘已不满足涨跌幅条件')
    : upward ? (held ? '收盘守住触发位' : '收盘未守住触发位')
             : (held ? '收盘仍满足向下触发条件' : '收盘已不满足向下触发条件');
  const sign = operator === '>=' ? '≥' : operator === '<=' ? '≤' : operator;
  const note = outcome + '（' + subject + ' ' + value + unit + '，原条件 ' + sign + ' ' + threshold + unit + '）。';
  return { status: held ? 'held' : 'lost', note, field, operator, threshold, value };
}

module.exports = { evaluateAlertClose };
