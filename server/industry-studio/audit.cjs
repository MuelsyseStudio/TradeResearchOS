'use strict';

const { dateOnly, numberOrNull, string } = require('./schema.cjs');

const RULES = {
  FACT_MISSING_SOURCE: ['red', '事实缺少可追溯出处或日期', 'sheet'],
  FORECAST_CONTAMINATION: ['red', '预测混入 Fact Base', 'sheet'],
  LOGIC_HOPS_EXCEEDED: ['red', '贝叶斯逻辑链超过三跳', 'sheet'],
  VETO_NODE_MISSING: ['red', '独立否决节点 X/Y 缺失或重复', 'sheet'],
  MISSING_ALTERNATIVE_EXPLANATION: ['yellow', '催化缺少有效备选解释', 'catalysts'],
  CATALYST_FRONT_RUN_DANGER: ['red', '催化存在抢跑或见光死风险', 'catalysts'],
  TRACK_MISMATCH_GUARD: ['red', '催化类型与交易轨道错配', 'catalysts'],
  IMAGE_METADATA_INCOMPLETE: ['yellow', '图表六项元数据不完整', 'chain'],
  NO_PRIMARY_BASE: ['yellow', '缺少一手证据底座', 'sheet'],
};

const isDocumented = (value) => Boolean(string(value)) &&
  !/^(?:[—–-]+|待补.*|待核.*|待确认.*|未知.*|暂无.*|无|同上|未提供.*|missing|unknown|n\/?a|null|tbd|none)$/i.test(string(value));
const comparableText = (value) => string(value).normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');

// Explicit projection language is a flag for review. A source name alone (e.g. a
// brokerage attribution to an observed figure) does not make a claim a forecast.
const forecastLanguage = /(?:预计|预测|预估|预期将|展望|外推|有望|假设|测算显示|目标价|远期\s*TAM|预计将|预告净利|计划于|\b(?:forecast(?:s|ed)?|projected|projection|estimate[ds]?|expected to|[12]\d{3}e)\b)/i;

function imageMissingMetadata(image) {
  const metadata = [image.sourceCitation, image.extractedMarkdown].join('\n');
  const labelValues = (labels) => [...metadata.matchAll(new RegExp(
    '(?:^|[\\s;；，,|、（(])(?:\\*{1,2})?(?:' + labels + ')(?:\\*{1,2})?\\s*[:：=]\\s*([^\\n;；，,|）)]+)', 'gim',
  ))].map(([, value]) => value.replace(/\*+$/, '').trim());
  const hasLabel = (labels) => labelValues(labels).some(isDocumented);
  const sources = labelValues('原始出处|原始来源|数据来源|来源|出处|source');
  const citationIsPlain = !/^[^：:\n]+[：:]/.test(image.sourceCitation) || /^https?:\/\//i.test(image.sourceCitation);
  return [
    [isDocumented(image.title), '名称与对象'],
    [dateOnly(image.cutoffDate), '截止日'],
    [hasLabel('计量单位|单位|unit'), '单位'],
    [hasLabel('统计口径|证券池范围|样本范围|统计范围|范围|样本|分母|范围/分母|scope|denominator'), '范围或分母'],
    [sources.some(isDocumented) || (citationIsPlain && isDocumented(image.sourceCitation)), '出处'],
    [hasLabel('调整与复算口径|计算口径|调整口径|复算口径|调整|复算|口径|methodology|method'), '复算口径'],
  ].filter(([present]) => !present).map(([, label]) => label);
}

function factTargetId(side, id) {
  return side + ':' + id;
}

function auditProject(project, computedAt = project.updatedAt || '') {
  const sheet = project.supplyDemandSheet;
  const risk = sheet.bayesianRisk;
  const facts = [...sheet.demand.facts, ...sheet.supply.facts];
  const forecasts = new Set([...sheet.demand.forecasts, ...sheet.supply.forecasts]
    .map((item) => comparableText(item.text)).filter(Boolean));
  const issues = [];
  function issue(code, detail, targetId, scope = targetId) {
    const [severity, title, targetTab] = RULES[code];
    issues.push({ id: scope ? code + '-' + scope : code, severity, code, title, detail, targetTab,
      ...(targetId ? { targetId } : {}) });
  }

  for (const side of ['demand', 'supply']) {
    for (const fact of sheet[side].facts) {
      const scope = side + '-' + fact.id;
      const targetId = factTargetId(side, fact.id);
      if (!isDocumented(fact.source) || !dateOnly(fact.date)) {
        issue('FACT_MISSING_SOURCE', '请补原始出处与 YYYY-MM-DD 日期。' + fact.text, targetId, scope);
      }
      if (forecastLanguage.test(fact.text) || forecasts.has(comparableText(fact.text))) {
        issue('FORECAST_CONTAMINATION', '请核查预测、计划或估算，并将其移至 Forecast 栏。' + fact.text, targetId, scope);
      }
    }
  }
  if (numberOrNull(risk.logicChainHops) > 3) {
    issue('LOGIC_HOPS_EXCEEDED', '当前 ' + risk.logicChainHops + ' 跳，最多允许 3 跳。');
  }
  if (!isDocumented(risk.vetoNodeX) || !isDocumented(risk.vetoNodeY) ||
      comparableText(risk.vetoNodeX) === comparableText(risk.vetoNodeY)) {
    issue('VETO_NODE_MISSING', '请分别填写两个可独立验证、任一触发即可证伪的观测条件。');
  }
  for (const catalyst of project.catalysts) {
    if (!isDocumented(catalyst.alternativeExplanation) ||
        comparableText(catalyst.alternativeExplanation) === comparableText(catalyst.mainThesis)) {
      issue('MISSING_ALTERNATIVE_EXPLANATION', '请为「' + catalyst.title + '」补一条能解释同一事件的反方假设。', catalyst.id);
    }
    const frontRun = catalyst.frontRunAssessment;
    const overheated = frontRun.seeLightDieRisk === 'high' ||
      (frontRun.priceAxis === 'axis_2_3' && (frontRun.sellSideCrowding === 'high' || frontRun.pre20dReturnPct >= 20)) ||
      (frontRun.sellSideCrowding === 'high' && frontRun.pre20dReturnPct >= 20);
    if (catalyst.recommendedTrack !== 'observe_only' && catalyst.status !== 'resolved' && overheated) {
      issue('CATALYST_FRONT_RUN_DANGER', '「' + catalyst.title + '」已触及见光死或拥挤抢跑条件，请复核定价或降为观察。', catalyst.id);
    }
    const type5Mismatch = catalyst.catalystType === 'type5_slow_variable' && catalyst.recommendedTrack === 'S4_catalyst';
    const type12Mismatch = ['type1_calendar', 'type2_shock'].includes(catalyst.catalystType) &&
      catalyst.recommendedTrack === 'S1_trend' && !isDocumented(catalyst.mainThesis);
    if (type5Mismatch || type12Mismatch) {
      issue('TRACK_MISMATCH_GUARD', '「' + catalyst.title + '」请按长期基本面兑现或短期情绪脉冲明确归口。', catalyst.id);
    }
  }
  for (const image of project.chainImages) {
    const missing = imageMissingMetadata(image);
    if (missing.length) issue('IMAGE_METADATA_INCOMPLETE', '缺少' + missing.join('、') + '。', image.id);
  }
  const hasPrimaryFact = facts.some((item) => item.grade === 'A' && isDocumented(item.text) &&
    isDocumented(item.source) && dateOnly(item.date) && !forecastLanguage.test(item.text) && !forecasts.has(comparableText(item.text)));
  const hasPrimarySignal = sheet.primarySignals.some((item) => isDocumented(item.summary) &&
    isDocumented(item.source) && dateOnly(item.date) && (item.kind !== 'primary_valuation' || item.antiBubbleChecked));
  if (!hasPrimaryFact && !hasPrimarySignal) {
    issue('NO_PRIMARY_BASE', '请补具备原始出处与日期的 A 级硬事实，或可核验的一手产业信号。');
  }

  const redCount = issues.filter((item) => item.severity === 'red').length;
  const yellowCount = issues.length - redCount;
  const totalRules = Object.keys(RULES).length;
  return { computedAt, redCount, yellowCount, passedRules: totalRules - new Set(issues.map((item) => item.code)).size,
    totalRules, scoreLabel: redCount ? 'blocked' : yellowCount ? 'warning' : 'pass', issues };
}

module.exports = { auditProject, factTargetId };

