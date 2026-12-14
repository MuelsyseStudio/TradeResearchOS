'use strict';

const FUND_CALIBER_NOTE = '大单/主力净流仅作二级市场代理观察，ETF 仅作二级成交估算，官方份额以盘后清算披露为准。';
const HYPOTHESIS_VERDICTS = Object.freeze(['成立', '部分成立', '证伪', '数据不足或环境不适用']);
const PRE_MARKET_HYPOTHESES = 'pre_market.hypotheses';

function step(id, name, required, note, dependsOn = []) {
  return Object.freeze({ id, name, required, dependsOn: Object.freeze(dependsOn), note });
}

function recipe(id, name, defaultHHMM, cutoffHHMM, asOfPolicy, steps, experimentalNote = null) {
  return Object.freeze({
    id, name, defaultHHMM, cutoffHHMM, asOfPolicy,
    experimental: experimentalNote !== null, experimentalNote, steps: Object.freeze(steps),
  });
}

const SESSION_RECIPES = Object.freeze([
  recipe('pre_market', '盘前', '08:30', '09:25', 'pre_open', [
    step('overnight_global', '隔夜外围行情与宏观锚点', true, '核对隔夜市场和宏观数据的首次可得时间。'),
    step('premarket_risk', '异动红线与前日温度', true, '日线截至前一交易日。'),
    step('intel_overnight', '隔夜情报', false, '登记有出处、可按时点核验的情报。'),
    step('hypothesis_seed', '盘前假设', false, '按事实、研究观点、A 股传导与反证条件整理，待人工确认。'),
  ]),
  recipe('auction', '竞价', '09:27', '09:28', 'auction', [
    step('auction_pulse', '竞价强弱与对比篮子', true, '核对开盘前竞价数据与比较基准。'),
    step('hypothesis_auction_check', '竞价假设跟踪', false, '追加竞价观察。', [PRE_MARKET_HYPOTHESES]),
  ]),
  recipe('midday', '午盘', '12:30', '11:30', 'intraday_am', [
    step('midday_breadth_vol', '半日成交额、广度与温度', true, '采用截至上午收盘的半日数据。'),
    step('midday_fund_proxy', '半日资金面代理观察', false, FUND_CALIBER_NOTE),
    step('hypothesis_midday_check', '午盘假设跟踪', false, '追加截至 11:30 的观察。', [PRE_MARKET_HYPOTHESES]),
  ], '午盘为实验性观察，采用截至上午收盘可核的半日数据。'),
  recipe('close', '收盘', '15:30', '15:10', 'close', [
    step('close_market_summary', '收盘行情与梯队', true, '核对指数、成交额、涨跌停与连板。'),
    step('etf_official_note', 'ETF 盘后官方份额', false, '核对官方份额的披露状态及实际披露时点。'),
    step('hypothesis_close_verdict', '收盘假设判定', false, '沿用盘前假设编号，登记观察和判定。', [PRE_MARKET_HYPOTHESES]),
  ]),
]);
const SESSION_RECIPE_MAP = Object.freeze(Object.fromEntries(SESSION_RECIPES.map(item => [item.id, item])));

function getSessionRecipe(sessionId) {
  return Object.hasOwn(SESSION_RECIPE_MAP, sessionId) ? SESSION_RECIPE_MAP[sessionId] : null;
}

function validateFundCaliberText(value) {
  if (typeof value !== 'string') return false;
  for (const clause of value.split(/[。\n；;]/)) {
    if (/(?:主力|大单).*净流|净流.*(?:主力|大单)/.test(clause) &&
      !/(?:二级市场.*代理|二级.*代理)/.test(clause)) return false;
    if (/\bETF\b/i.test(clause) && /估算|流入|净流|份额|申赎/.test(clause) &&
      !/二级.*(?:估算|成交)|(?:官方|披露).*(?:盘后|清算)|盘后.*官方/.test(clause)) return false;
  }
  return true;
}

module.exports = { SESSION_RECIPES, SESSION_RECIPE_MAP, getSessionRecipe, HYPOTHESIS_VERDICTS, FUND_CALIBER_NOTE, validateFundCaliberText };
