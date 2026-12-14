'use strict';

function buildScreenerFiltersFromParams(params = {}) {
  const filters = Array.isArray(params.filters)
    ? params.filters
        .filter((r) => r && typeof r === 'object' && (r.field || r.factor) && r.op && r.value != null && r.value !== '')
        .map((r) => ({
          field: String(r.field || r.factor).trim(),
          op: String(r.op).trim(),
          value: Number(r.value),
        }))
        .filter((r) => Number.isFinite(r.value))
    : [];

  const hasRule = (field, op, value) => filters.some((f) => f.field === field && f.op === op && f.value === value);
  const toNum = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

  const minRoe = toNum(params.minRoe);
  if (minRoe !== null && !hasRule('roe_pit', '>=', minRoe)) {
    filters.push({ field: 'roe_pit', op: '>=', value: minRoe });
  }
  const maxPe = toNum(params.maxPe);
  if (maxPe !== null) {
    if (!hasRule('pe_ttm', '<=', maxPe)) filters.push({ field: 'pe_ttm', op: '<=', value: maxPe });
    if (!hasRule('pe_ttm', '>', 0)) filters.push({ field: 'pe_ttm', op: '>', value: 0 });
  }
  const minPe = toNum(params.minPe);
  if (minPe !== null && !hasRule('pe_ttm', '>=', minPe)) {
    filters.push({ field: 'pe_ttm', op: '>=', value: minPe });
  }
  const maxPb = toNum(params.maxPb);
  if (maxPb !== null) {
    if (!hasRule('pb_mrq', '<=', maxPb)) filters.push({ field: 'pb_mrq', op: '<=', value: maxPb });
    if (!hasRule('pb_mrq', '>', 0)) filters.push({ field: 'pb_mrq', op: '>', value: 0 });
  }
  const minRevYoy = toNum(params.minRevYoy);
  if (minRevYoy !== null && !hasRule('rev_yoy_pit', '>=', minRevYoy)) {
    filters.push({ field: 'rev_yoy_pit', op: '>=', value: minRevYoy });
  }
  if (params.requireMaBull && !hasRule('ma_bull_score', '>=', 0.75)) {
    filters.push({ field: 'ma_bull_score', op: '>=', value: 0.75 });
  }
  return filters;
}

function normalizeScreenerRuleSpec(params = {}) {
  const hasValue = value => value !== undefined && value !== null && value !== '';
  const number = key => {
    const value = Number(params[key] ?? 0);
    if (!Number.isFinite(value)) throw new Error('筛选数值无效：' + key);
    return value;
  };
  if (hasValue(params.factorWeights) && typeof params.factorWeights !== 'object')
    throw new Error('factorWeights 必须为因子权重对象或数组');
  const customWeights = params.factorWeights && Object.keys(params.factorWeights).length > 0;
  for (const key of ['minPe', 'maxPe', 'maxPb', 'minRoe', 'minRevYoy']) {
    if (hasValue(params[key])) number(key);
  }
  const explicitFilters = buildScreenerFiltersFromParams({filters:params.filters});
  if (hasValue(params.filters) && (!Array.isArray(params.filters) || explicitFilters.length !== params.filters.length ||
      explicitFilters.some(r => !['<','<=','>','>=','==','!='].includes(r.op))))
    throw new Error('筛选规则必须包含有效字段、比较运算符及数值');
  return {
    excludeSt: params.excludeSt !== false,
    minListDays: number('minListDays'), minPrice: number('minPrice'), maxPrice: number('maxPrice'),
    minAmountWan: Math.max(0, number('minAmountWan'), number('minAmountYi') * 10000),
    minRequired: hasValue(params.minRequired) ? Math.max(1, Math.trunc(number('minRequired'))) : 5,
    minFactorCoverage: params.minFactorCoverage != null ? number('minFactorCoverage') : Number(Boolean(customWeights)),
    neutralizeIndustry: Boolean(params.neutralizeIndustry), neutralizeSize: Boolean(params.neutralizeSize),
    factorWeights: customWeights ? params.factorWeights : {mom_20d: 1},
    filters: buildScreenerFiltersFromParams(params),
  };
}

module.exports = {normalizeScreenerRuleSpec, buildScreenerFiltersFromParams};
