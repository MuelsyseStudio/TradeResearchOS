'use strict';

const { randomUUID } = require('node:crypto');

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const EDIT_KEYS = ['editedBy', 'manualLocked'];
const MODES = ['supply_demand', 'catalyst', 'both'];
const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const array = (value) => Array.isArray(value) ? value : [];
const string = (value) => typeof value === 'string' ? value.trim() : '';
const enumValue = (value, choices, fallback = choices[0]) => choices.includes(value) ? value : fallback;
const sanitizeId = (value) => typeof value === 'string' && ID_PATTERN.test(value) && !/[\r\n]/.test(value) ? value : null;
const itemId = (value) => sanitizeId(value) || randomUUID();

function numberOrNull(value) {
  if (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    value = Number(value);
  }
  if (value === 0) return 0;
  return Number.isFinite(value) ? value : null;
}

function integerOrNull(value, minimum) {
  const number = numberOrNull(value);
  return Number.isSafeInteger(number) && number >= minimum ? number : null;
}

function dateOnly(value) {
  const date = string(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : '';
}

function topicSlug(value) {
  return sanitizeId(string(value).replace(/^T[:-]/i, '').toLowerCase());
}

function editMeta(value) {
  return { editedBy: enumValue(value.editedBy, ['ai', 'user']), manualLocked: value.manualLocked === true };
}

function normalizeGrade(value) {
  return string(value).match(/^([ABCD])级?$/u)?.[1] || '';
}

function normalizeEvidence(input) {
  const value = object(input);
  return { id: itemId(value.id), text: string(value.text), source: string(value.source), date: dateOnly(value.date),
    grade: normalizeGrade(value.grade), ...editMeta(value) };
}

function normalizeForecast(input) {
  const value = object(input);
  return { id: itemId(value.id), text: string(value.text), source: string(value.source), date: dateOnly(value.date),
    physicalDeviationNote: string(value.physicalDeviationNote), ...editMeta(value) };
}

function normalizePrimarySignal(input) {
  const value = object(input);
  return { id: itemId(value.id), kind: enumValue(value.kind, ['cvc_jv', 'ipo_prospectus', 'institute_standard', 'primary_valuation']),
    summary: string(value.summary), source: string(value.source), date: dateOnly(value.date),
    antiBubbleChecked: value.antiBubbleChecked === true, ...editMeta(value) };
}

const MIME_EXTENSIONS = Object.freeze({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' });

function normalizeImage(input, studioId) {
  const value = object(input);
  const id = itemId(value.id);
  const mimeType = enumValue(value.mimeType, Object.keys(MIME_EXTENSIONS), '');
  const studio = sanitizeId(studioId);
  return {
    id, fileName: string(value.fileName).split(/[\\/]/).at(-1),
    relativePath: studio && mimeType ? studio + '/' + id + MIME_EXTENSIONS[mimeType] : '',
    imageUrl: studio ? '/api/industry-studio/' + studio + '/images/' + id : '',
    mimeType, sourceFile: string(value.sourceFile), pageNumber: integerOrNull(value.pageNumber, 1),
    imageType: string(value.imageType), title: string(value.title), sourceCitation: string(value.sourceCitation),
    cutoffDate: dateOnly(value.cutoffDate), extractedMarkdown: string(value.extractedMarkdown),
    userNotes: string(value.userNotes), sortOrder: integerOrNull(value.sortOrder, 0), ...editMeta(value),
  };
}

const SNAPSHOT_FIELDS = Object.freeze({
  fiscalYear: 'fiscal_year', grossMarginPct: 'gross_margin_pct', roePct: 'roe_pct', ocf: 'ocf',
  netProfitParent: 'net_profit_parent', ocfToNetProfit: 'ocf_to_net_profit', rdIntensityPct: 'rd_intensity_pct',
  debtRatioPct: 'debt_ratio_pct', receivableTurnover: 'receivable_turnover',
  fixedIntangibleTurnover: 'fixed_intangible_turnover', netWorkingCapitalRatio: 'net_working_capital_ratio',
});

function canonicalTicker(value) {
  const ticker = string(value).toUpperCase();
  const cn = ticker.match(/^(?:(0|1)\.)?(\d{6})(?:\.(SH|SZ|BJ))?$/);
  if (cn) {
    const code = cn[2];
    return code + '.' + (cn[3] || (cn[1] === '1' ? 'SH' : /^(4|8|92)/.test(code) ? 'BJ' : /^[69]/.test(code) ? 'SH' : 'SZ'));
  }
  const hk = ticker.match(/^(?:116\.)?(\d{1,5})\.HK$|^(\d{5})$|^116\.(\d{1,5})$/);
  if (hk) return (hk[1] || hk[2] || hk[3]).padStart(5, '0') + '.HK';
  const us = ticker.match(/^(?:10[567]\.)?([A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?)(?:\.(US|O|N|A|NASDAQ|NYSE))?$/);
  if (us) return us[1].replace('.', '-') + '.US';
  return ticker;
}

function normalizeFundamentalsSnapshot(input) {
  if (object(input) !== input) return null;
  const values = Object.fromEntries(Object.keys(SNAPSHOT_FIELDS).map((key) => [key, numberOrNull(input[key])]));
  values.fiscalYear = integerOrNull(values.fiscalYear, 1);
  const { ocf, netProfitParent } = values;
  values.ocfToNetProfit = ocf === null || netProfitParent === null || netProfitParent === 0
    ? null : numberOrNull(ocf / netProfitParent);
  return { ...values, tickerCode: canonicalTicker(input.tickerCode) || null,
    sourceRef: string(input.sourceRef) || null, unavailableReason: string(input.unavailableReason) ||
    (values.ocfToNetProfit === null ? '经营现金流或归母净利润缺失，或比值不可计算' : null), fetchedAt: string(input.fetchedAt) };
}

function normalizeNode(input) {
  const value = object(input);
  const tickers = normalizeList(value.tickers, (ticker) => {
    const code = string(ticker.code).toUpperCase();
    const entry = { code, name: string(ticker.name), role: string(ticker.role) };
    if (Object.hasOwn(ticker, 'fundamentalsSnapshot')) {
      const snapshot = normalizeFundamentalsSnapshot(ticker.fundamentalsSnapshot);
      const hasIdentity = ticker.fundamentalsSnapshot?.tickerCode != null;
      entry.fundamentalsSnapshot = hasIdentity && snapshot?.tickerCode !== canonicalTicker(code) ? null : snapshot;
    }
    return entry;
  }, 'code').filter((ticker) => ticker.code);
  return {
    id: itemId(value.id), stage: enumValue(value.stage, ['upstream', 'midstream', 'downstream', 'enabler']),
    segmentName: string(value.segmentName), bottleneckRigidity: enumValue(value.bottleneckRigidity, ['medium', 'high', 'low']),
    expansionCycleMonths: string(value.expansionCycleMonths),
    costCurveDirection: enumValue(value.costCurveDirection, ['unknown', 'counter_clockwise', 'flat_involution', 'negative_second_deriv']),
    profitCaptureRank: integerOrNull(value.profitCaptureRank, 1),
    bomShareAndPricingPower: string(value.bomShareAndPricingPower), tickers,
    linkedImageIds: [...new Set(array(value.linkedImageIds).map(sanitizeId).filter(Boolean))],
    notes: string(value.notes), ...editMeta(value),
  };
}

function normalizeCatalyst(input) {
  const value = object(input);
  const frontRun = object(value.frontRunAssessment);
  return {
    id: itemId(value.id), title: string(value.title), eventSummary: string(value.eventSummary),
    sourceUrlOrRef: string(value.sourceUrlOrRef), evidenceGrade: normalizeGrade(value.evidenceGrade),
    catalystType: enumValue(value.catalystType, ['type1_calendar', 'type2_shock', 'type3_policy_supply',
      'type4_order_filing', 'type5_slow_variable']),
    recommendedTrack: enumValue(value.recommendedTrack, ['observe_only', 'S1_trend', 'S4_catalyst']),
    frontRunAssessment: {
      pre20dReturnPct: numberOrNull(frontRun.pre20dReturnPct),
      sellSideCrowding: enumValue(frontRun.sellSideCrowding, ['medium', 'low', 'high']),
      priceAxis: enumValue(frontRun.priceAxis, ['unknown', 'axis_1_2', 'axis_2_3']),
      seeLightDieRisk: enumValue(frontRun.seeLightDieRisk, ['medium', 'low', 'high']),
    },
    beneficiaryRanking: string(value.beneficiaryRanking), mainThesis: string(value.mainThesis),
    alternativeExplanation: string(value.alternativeExplanation), vetoTrigger: string(value.vetoTrigger),
    expiryWindow: string(value.expiryWindow),
    status: enumValue(value.status, ['draft', 'active_watch', 'promoted_to_ledger', 'resolved']),
    linkedLedgerId: string(value.linkedLedgerId) || null, ...editMeta(value),
  };
}

function normalizeList(input, normalize, key = 'id') {
  const seen = new Set();
  return array(input).filter((item) => object(item) === item).map(normalize).filter((item) => {
    if (seen.has(item[key])) return false;
    seen.add(item[key]);
    return true;
  });
}

function normalizeSheet(input) {
  const value = object(input);
  const demand = object(value.demand);
  const supply = object(value.supply);
  const implied = object(value.impliedPricing);
  const risk = object(value.bayesianRisk);
  return {
    demand: { realPayerAndDedupFormula: string(demand.realPayerAndDedupFormula),
      penetrationStage: enumValue(demand.penetrationStage, ['unknown', '0_to_1', '1_to_10', 'replacement_cycle']),
      facts: normalizeList(demand.facts, normalizeEvidence), forecasts: normalizeList(demand.forecasts, normalizeForecast) },
    supply: { physicalCapacityCheck: string(supply.physicalCapacityCheck),
      antiInvolutionStage: enumValue(supply.antiInvolutionStage, ['none', 'verbal_invalid', 'stage1_hard_cap', 'stage2_plateau', 'stage3_dividend']),
      facts: normalizeList(supply.facts, normalizeEvidence), forecasts: normalizeList(supply.forecasts, normalizeForecast) },
    impliedPricing: { representativeTicker: string(implied.representativeTicker),
      axisPosition: enumValue(implied.axisPosition, ['unassessed', 'axis_1_2_value', 'axis_2_3_trading']),
      impliedTerminalNote: string(implied.impliedTerminalNote),
      earningsBeatZone: enumValue(implied.earningsBeatZone, ['unknown', 'zone1_blacklist', 'zone2_low', 'zone3_mild', 'zone4_high_trap']) },
    bayesianRisk: { logicChainHops: integerOrNull(risk.logicChainHops, 0), vetoNodeX: string(risk.vetoNodeX),
      vetoNodeY: string(risk.vetoNodeY), wrongCaseDrawdownPct: numberOrNull(risk.wrongCaseDrawdownPct),
      nextCheckDate: dateOnly(risk.nextCheckDate) },
    primarySignals: normalizeList(value.primarySignals, normalizePrimarySignal), ...editMeta(value),
  };
}

const COLLECTIONS = Object.freeze({
  chainNodes: { path: ['chainNodes'], normalize: normalizeNode },
  demandFacts: { path: ['supplyDemandSheet', 'demand', 'facts'], normalize: normalizeEvidence },
  demandForecasts: { path: ['supplyDemandSheet', 'demand', 'forecasts'], normalize: normalizeForecast },
  supplyFacts: { path: ['supplyDemandSheet', 'supply', 'facts'], normalize: normalizeEvidence },
  supplyForecasts: { path: ['supplyDemandSheet', 'supply', 'forecasts'], normalize: normalizeForecast },
  primarySignals: { path: ['supplyDemandSheet', 'primarySignals'], normalize: normalizePrimarySignal },
  catalysts: { path: ['catalysts'], normalize: normalizeCatalyst },
});

const SHEET_FIELDS = Object.freeze(Object.fromEntries(
  ['demand', 'supply', 'impliedPricing', 'bayesianRisk'].flatMap((group) =>
    Object.entries(normalizeSheet()[group]).filter(([, value]) => !Array.isArray(value))
      .map(([key, value]) => [group + '.' + key, value])),
));

function getAt(value, parts) {
  return parts.reduce((current, key) => current?.[key], value);
}

function setAt(value, parts, next) {
  getAt(value, parts.slice(0, -1))[parts.at(-1)] = next;
}

function normalizeProposal(input) {
  const value = object(input);
  const items = normalizeList(value.items, (raw) => ({
    itemId: itemId(raw.itemId), section: raw.section, action: enumValue(raw.action, ['add', 'update']),
    targetId: sanitizeId(raw.targetId), ...(raw.section === 'sheetField' ? { fieldPath: string(raw.fieldPath) } : {}),
    conflictWithManualLock: raw.conflictWithManualLock === true, currentValue: raw.currentValue ?? null,
    proposedValue: raw.proposedValue ?? null, summary: string(raw.summary),
  }), 'itemId').filter((item) => Object.hasOwn(COLLECTIONS, item.section) ||
    (item.section === 'sheetField' && Object.hasOwn(SHEET_FIELDS, item.fieldPath)));
  return { id: itemId(value.id), createdAt: string(value.createdAt), sourceName: string(value.sourceName),
    mode: enumValue(value.mode, MODES), summary: string(value.summary), items,
    status: enumValue(value.status, ['pending', 'applied', 'dismissed']) };
}

function normalizeProject(input, { now = new Date().toISOString() } = {}) {
  const value = object(input);
  const id = itemId(value.id);
  return {
    id, linkedTopicId: topicSlug(value.linkedTopicId) ? string(value.linkedTopicId) : null,
    slug: sanitizeId(string(value.slug).toLowerCase()) || topicSlug(value.linkedTopicId) || id.toLowerCase(),
    title: string(value.title), chainPrefix: string(value.chainPrefix),
    status: enumValue(value.status, ['cold_start', 'active_draft', 'synced']),
    createdAt: string(value.createdAt) || now, updatedAt: string(value.updatedAt) || now,
    chainImages: normalizeList(value.chainImages, (image) => normalizeImage(image, id)),
    chainNodes: normalizeList(value.chainNodes, normalizeNode),
    supplyDemandSheet: normalizeSheet(value.supplyDemandSheet),
    catalysts: normalizeList(value.catalysts, normalizeCatalyst),
    pendingMergeProposals: normalizeList(value.pendingMergeProposals, normalizeProposal),
    auditReport: { computedAt: '', redCount: 0, yellowCount: 0, passedRules: 9, totalRules: 9, scoreLabel: 'pass', issues: [] },
  };
}

module.exports = {
  ID_PATTERN, EDIT_KEYS, MODES, MIME_EXTENSIONS, SNAPSHOT_FIELDS, COLLECTIONS, SHEET_FIELDS,
  object, array, string, numberOrNull, dateOnly, sanitizeId, topicSlug, canonicalTicker, getAt, setAt,
  normalizeEvidence, normalizeForecast, normalizePrimarySignal, normalizeImage, normalizeFundamentalsSnapshot,
  normalizeNode, normalizeCatalyst, normalizeSheet, normalizeProposal, normalizeProject,
};
