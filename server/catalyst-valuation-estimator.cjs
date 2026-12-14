'use strict';

/**
 * 纯确定性四类分型「三情景增量市值估测器」+ 同日风险公告对冲器
 * （Wave 1 · P0-2 · server/catalyst-valuation-estimator.cjs）
 *
 * 工程铁律：
 * 1. 100% 纯确定性算术函数执行（零 LLM 心算）；
 * 2. 所有基准收盘总市值必须经由 server/cn-market-cap-contract.cjs fail-closed 校验；
 *    校验失败时标记 capStatus='degraded_unverified' 且禁止输出相对市值百分比（deltaCapPct=null）；
 * 3. 四类模型：
 *    - order_capacity   : incrementalRevenueYi × netMargin × equityRatio × targetPE × (1 - uncertaintyDiscount)
 *    - cash_ma          : targetNetProfitYi × targetPE × acquireRatio - cashConsiderationYi（强制扣减现金对价）
 *    - one_off_gain     : oneOffNetProfitYi × 1.0 × (1 - realizationDiscount)（硬锁 1.0x，禁止乘持续 PE）
 *    - valuation_stress : stressedProfitYi × conservativePE - baseMarketCapYi（支持大额负值预警）
 * 4. 风险公告对冲复用 server/contradiction-audit-engine.cjs 的 HARD_VETO_CATALYST_RISK_RE 与 extractStockVetoContradictions；
 * 5. 强制物理区分 disclosedFacts（公告/客观事实）与 assumptions（研究假设）。
 */

const { normalizeSingleCapYi } = require('./cn-market-cap-contract.cjs');
const contradictionAuditMod = require('./contradiction-audit-engine.cjs');

function buildWordBoundaryStRiskRegex(baseRe) {
  const fallbackSrc =
    '减持|问询函|关注函|监管函|警示函|立案调查|行政处罚|退市风险|业绩预亏|业绩下修|业绩变脸|商誉减值|(?<![A-Za-z])\\*?ST(?![A-Za-z])|终止重组|重大诉讼';
  const rawSrc = baseRe instanceof RegExp ? baseRe.source : fallbackSrc;
  const patchedSrc = rawSrc.replace(/(^|\|)ST(\||$)/g, '$1(?<![A-Za-z])\\*?ST(?![A-Za-z])$2');
  const flags = baseRe instanceof RegExp ? baseRe.flags : '';
  return new RegExp(patchedSrc, flags);
}

const HARD_VETO_CATALYST_RISK_RE = buildWordBoundaryStRiskRegex(contradictionAuditMod.HARD_VETO_CATALYST_RISK_RE);

const RISK_CLARIFICATION_RE =
  /营收占比极小|收入占比(?:极小|较小|不足|低于)|收入(?:仅|约)?(?:数)?百万|尚未形成(?:规模)?收入|不涉及(?:相关)?业务|无实质性|股票交易异常波动|异动.*风险提示|澄清公告|风险提示公告|控股股东.*减持|实控人.*减持|董监高.*减持|拟减持/;

const MODEL_TYPES = Object.freeze({
  ORDER_CAPACITY: 'order_capacity',
  CASH_MA: 'cash_ma',
  ONE_OFF_GAIN: 'one_off_gain',
  VALUATION_STRESS: 'valuation_stress',
});

const MODEL_CATALOG = Object.freeze({
  order_capacity: {
    modelType: 'order_capacity',
    label: '订单/产能扩张型',
    formulaText: '增量营收(亿) × 稳态净利率 × 权益比例 × 合理PE × (1 - 不确定性折减)',
    guardrailRule: 'uncertaintyDiscount ∈ [20%, 50%] 默认必扣，防把远期框架协议当确定利润',
    defaultScenarios: {
      pessimistic: { uncertaintyDiscount: 0.50, equityRatio: 1.0 },
      neutral: { uncertaintyDiscount: 0.35, equityRatio: 1.0 },
      optimistic: { uncertaintyDiscount: 0.20, equityRatio: 1.0 },
    },
    editableParams: ['incrementalRevenueYi', 'netMargin', 'equityRatio', 'targetPE', 'uncertaintyDiscount'],
  },
  cash_ma: {
    modelType: 'cash_ma',
    label: '现金并购净值型',
    formulaText: '标的年均净利(亿) × 合理PE × 收购比例 − 现金收购对价(亿)',
    guardrailRule: '强制扣除现金收购对价，直接暴露平价/高溢价收购的零套利或负增量',
    defaultScenarios: {
      pessimistic: { acquireRatio: 1.0 },
      neutral: { acquireRatio: 1.0 },
      optimistic: { acquireRatio: 1.0 },
    },
    editableParams: ['targetNetProfitYi', 'targetPE', 'acquireRatio', 'cashConsiderationYi'],
  },
  one_off_gain: {
    modelType: 'one_off_gain',
    label: '一次性处置/非经常损益型',
    formulaText: '一次性净利(亿) × 1.0x（硬锁）× (1 - 兑现折减)',
    guardrailRule: '硬编码禁止乘以持续经营 PE（倍率永久锁死 1.0x）',
    defaultScenarios: {
      pessimistic: { realizationDiscount: 0.50 },
      neutral: { realizationDiscount: 0.30 },
      optimistic: { realizationDiscount: 0.00 },
    },
    editableParams: ['oneOffNetProfitYi', 'realizationDiscount'],
  },
  valuation_stress: {
    modelType: 'valuation_stress',
    label: '高估值透支压力测试',
    formulaText: '压力情景业绩(亿) × 保守PE − 当前收盘总市值(亿)',
    guardrailRule: '允许输出大额负值（如 -42.7%），直击高 PE 透支杀估值下限',
    defaultScenarios: {
      pessimistic: {},
      neutral: {},
      optimistic: {},
    },
    editableParams: ['stressedProfitYi', 'conservativePE'],
  },
});

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : null;
}

function normalizeRatio(val, pctVal, defaultVal) {
  const r = numOrNull(val);
  if (r !== null) {
    // If caller passed percent > 1 (e.g., 20 for 20%), convert carefully only when > 1 and <= 100
    if (r > 1 && r <= 100) return r / 100;
    return Math.max(0, Math.min(1, r));
  }
  const p = numOrNull(pctVal);
  if (p !== null) {
    return Math.max(0, Math.min(1, p / 100));
  }
  return defaultVal;
}

/**
 * 带符号利润率归一化（保留负号，供亏损敏感分支使用）：
 * - 小数 [-1, 1] 直接保留；
 * - 正百分比 (1, 100] 与负百分比 [-100, -1) 自动除以 100 转为小数；
 * - 超界值钳制在 [-1, 1]；pctVal 按百分比除以 100 并钳制在 [-1, 1]。
 */
function normalizeSignedMargin(val, pctVal, defaultVal) {
  const r = numOrNull(val);
  if (r !== null) {
    if (r > 1 && r <= 100) return r / 100;
    if (r >= -100 && r < -1) return r / 100;
    return Math.max(-1, Math.min(1, r));
  }
  const p = numOrNull(pctVal);
  if (p !== null) {
    return Math.max(-1, Math.min(1, p / 100));
  }
  return defaultVal;
}

function normalizeModelType(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'order_capacity' || s === 'order' || s === 'capacity') return MODEL_TYPES.ORDER_CAPACITY;
  if (s === 'cash_ma' || s === 'ma' || s === 'merger') return MODEL_TYPES.CASH_MA;
  if (s === 'one_off_gain' || s === 'one_off' || s === 'oneoff') return MODEL_TYPES.ONE_OFF_GAIN;
  if (s === 'valuation_stress' || s === 'stress' || s === 'overvaluation') return MODEL_TYPES.VALUATION_STRESS;
  return '';
}

/**
 * 复用 server/cn-market-cap-contract.cjs 校验基准收盘总市值（fail-closed）
 */
function validateBaseMarketCap({
  baseMarketCapYi = null,
  rawMarketCap = null,
  closePrice = null,
  code = '',
  sourceHint = '',
  refSharesMap = null,
} = {}) {
  const hasExplicitYi = numOrNull(baseMarketCapYi) !== null;
  const rawCap = hasExplicitYi ? numOrNull(baseMarketCapYi) : numOrNull(rawMarketCap);
  const hint = sourceHint || (hasExplicitYi ? 'yi' : '');

  if (rawCap === null || rawCap <= 0) {
    return {
      capVerified: false,
      baseMarketCapYi: null,
      capStatus: 'degraded_unverified',
      capAudit: {
        capYi: null,
        unitStatus: 'degraded_unverified',
        scaleApplied: null,
        impliedSharesYi: null,
        anchorRatio: null,
        sourceHint: hint,
        degradedReason: 'missing_or_non_positive_cap',
      },
    };
  }

  const audit = normalizeSingleCapYi(rawCap, closePrice, code, hint, {
    ...(refSharesMap ? { refSharesMap } : {}),
  });
  const verified = audit.unitStatus !== 'degraded_unverified' && audit.capYi !== null && audit.capYi > 0;
  return {
    capVerified: verified,
    baseMarketCapYi: verified ? audit.capYi : null,
    capStatus: verified ? audit.unitStatus : 'degraded_unverified',
    capAudit: audit,
  };
}

/**
 * 同日风险/减持/问询/澄清公告并排对冲器
 * 复用 contradiction-audit-engine 的 HARD_VETO_CATALYST_RISK_RE 与 extractStockVetoContradictions
 */
function scanRiskAnnouncementHedge({
  stockCode = '',
  stockName = '',
  items = [],
  announcements = [],
} = {}) {
  const cleanCode = String(stockCode || '').replace(/[^\d]/g, '').slice(-6);
  const cleanName = String(stockName || '').trim();
  const filterByStock = Boolean(cleanCode || cleanName);

  const combined = [];
  if (Array.isArray(announcements)) {
    for (const a of announcements) {
      if (!a || typeof a !== 'object') continue;
      combined.push({
        sourceId: String(a.sourceId || a.id || ''),
        code: String(a.code || '').replace(/[^\d]/g, '').slice(-6),
        name: String(a.name || a.stockName || '').trim(),
        title: String(a.title || '').trim(),
        content: String(a.content || a.summary || a.snippet || a.category || '').trim(),
        availableAt: String(a.availableAt || a.publishedAt || a.date || ''),
        url: String(a.url || ''),
        stocks: Array.isArray(a.stocks) ? a.stocks : [],
      });
    }
  }
  if (Array.isArray(items)) {
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      combined.push({
        sourceId: String(it.id || it.sourceId || ''),
        code: String(it.code || '').replace(/[^\d]/g, '').slice(-6),
        name: String(it.name || '').trim(),
        title: String(it.title || '').trim(),
        content: String(it.snippet || it.summary || it.content || '').trim(),
        availableAt: String(it.availableAt || it.publishedAt || ''),
        url: String(it.url || ''),
        stocks: Array.isArray(it.stocks) ? it.stocks : [],
      });
    }
  }

  const alerts = [];
  const allMatchedKeywords = new Set();
  const seenKeys = new Set();
  let hardVetoTriggered = false;

  for (const entry of combined) {
    const fullText = `${entry.title} ${entry.content}`;
    if (!fullText.trim()) continue;

    if (filterByStock) {
      const codeMatch =
        cleanCode &&
        (entry.code === cleanCode ||
          fullText.includes(cleanCode) ||
          entry.stocks.some((s) => String(s?.code || '').endsWith(cleanCode)));
      const nameMatch =
        cleanName &&
        (entry.name === cleanName ||
          fullText.includes(cleanName) ||
          entry.stocks.some((s) => s?.name === cleanName));
      if (!codeMatch && !nameMatch) continue;
    }

    const hardMatches = fullText.match(new RegExp(HARD_VETO_CATALYST_RISK_RE.source, 'g')) || [];
    const suppMatches = fullText.match(new RegExp(RISK_CLARIFICATION_RE.source, 'g')) || [];
    const uniqueKw = [...new Set([...hardMatches, ...suppMatches])];
    if (uniqueKw.length === 0) continue;

    const isHardVeto = hardMatches.length > 0;
    if (isHardVeto) hardVetoTriggered = true;
    uniqueKw.forEach((k) => allMatchedKeywords.add(k));

    const dedupKey = `${entry.sourceId || ''}:${entry.title.slice(0, 40)}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    alerts.push({
      code: entry.code || cleanCode || entry.stocks[0]?.code || '',
      name: entry.name || cleanName || entry.stocks[0]?.name || '',
      sourceId: entry.sourceId || null,
      title: entry.title || entry.content.slice(0, 72),
      snippet: entry.content.slice(0, 180),
      availableAt: entry.availableAt || null,
      url: entry.url || '',
      hardVeto: isHardVeto,
      severity: isHardVeto ? 'high' : 'medium',
      matchedKeywords: uniqueKw,
    });
  }

  // Also cross-verify with contradiction-audit-engine.extractStockVetoContradictions when announcements exist
  let engineVetoSummary = null;
  if (alerts.length > 0 && typeof contradictionAuditMod.extractStockVetoContradictions === 'function') {
    const vetoRes = contradictionAuditMod.extractStockVetoContradictions({
      researchPacket: {
        target: { code: cleanCode, name: cleanName },
        announcements: alerts.map((a) => ({
          date: String(a.availableAt || '').slice(0, 10),
          // Strip embedded ASCII words containing ST (e.g. NIST / FAST / STARLINK / SYSTEM / TEST)
          // so upstream contradiction-audit-engine bare-ST regex never false-positives on English acronyms.
          title: `${a.title} ${a.snippet}`.replace(/[A-Za-z0-9_]*ST[A-Za-z0-9_]+|[A-Za-z0-9_]+ST[A-Za-z0-9_]*/gi, ' '),
          category: a.matchedKeywords.join(','),
        })),
      },
    });
    if (vetoRes && vetoRes.items?.some((x) => x.id === 'announcement_risk_redline')) {
      hardVetoTriggered = true;
      engineVetoSummary = vetoRes.items.find((x) => x.id === 'announcement_risk_redline')?.guidance || null;
    }
  }

  alerts.sort((a, b) => (b.hardVeto ? 1 : 0) - (a.hardVeto ? 1 : 0));

  return {
    hasRisk: alerts.length > 0,
    hardVetoTriggered,
    severity: hardVetoTriggered ? 'high' : alerts.length > 0 ? 'medium' : 'none',
    matchedKeywords: [...allMatchedKeywords],
    engineVetoSummary,
    alerts,
  };
}

function buildScenarioResult({ deltaCapYi, baseMarketCapYi, capVerified, inputs, formulaDetail }) {
  const rawDelta = Number.isFinite(deltaCapYi) ? round2(deltaCapYi) : null;
  const canComputePct = Boolean(capVerified && Number.isFinite(baseMarketCapYi) && baseMarketCapYi > 0 && rawDelta !== null);
  // Limited-liability equity floor: total equity market cap can NEVER be negative (< 0)
  const flooredByEquityZero = Boolean(canComputePct && baseMarketCapYi + rawDelta < 0);
  const safeDelta = flooredByEquityZero ? round2(-baseMarketCapYi) : rawDelta;
  const deltaCapPct = canComputePct ? Math.max(-100, round2((safeDelta / baseMarketCapYi) * 100)) : null;
  const impliedTargetCapYi = canComputePct ? Math.max(0, round2(baseMarketCapYi + safeDelta)) : null;
  return {
    deltaCapYi: safeDelta,
    deltaCapPct,
    impliedTargetCapYi,
    inputs: flooredByEquityZero ? { ...inputs, equityFloorClamped: true } : inputs,
    formulaDetail:
      safeDelta !== null
        ? `${formulaDetail}${flooredByEquityZero ? ' [有限责任总市值底线 ≥ 0]' : ''} = ${safeDelta >= 0 ? '+' : ''}${safeDelta.toFixed(2)}亿元${
            deltaCapPct !== null ? ` (${deltaCapPct >= 0 ? '+' : ''}${deltaCapPct.toFixed(2)}%)` : ' (总市值未校验·禁止算%)'
          }`
        : `${formulaDetail} = 待核验（fail-closed）`,
  };
}

function auditScenarioMonotonicity(scenarios, warnings) {
  if (!scenarios || !scenarios.pessimistic || !scenarios.neutral || !scenarios.optimistic) return false;
  const p = scenarios.pessimistic.deltaCapYi;
  const n = scenarios.neutral.deltaCapYi;
  const o = scenarios.optimistic.deltaCapYi;
  if (!Number.isFinite(p) || !Number.isFinite(n) || !Number.isFinite(o)) return false;
  if (p <= n && n <= o) return false;
  if (Array.isArray(warnings)) {
    warnings.push(
      '提示：当前显式分档假设算出的增量市值未呈单调递增（悲观/中性/乐观可能因现金对价、折减率或成本假设跨档抵消出现倒挂），系统已原样保留各档输入假设与测算结果而未对调档位，请复核分档参数。'
    );
  }
  return true;
}

function normalizeDisclosedFacts(rawFacts, extraFacts = []) {
  const out = [];
  const push = (item) => {
    if (!item) return;
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push({ label: '公告/披露事实', value: s, sourceId: null, verified: true });
      return;
    }
    const label = String(item.label || item.name || '披露事实').trim();
    const value = item.value !== undefined && item.value !== null ? String(item.value).trim() : '';
    if (label && value) {
      out.push({
        label,
        value,
        sourceId: item.sourceId ? String(item.sourceId) : null,
        verified: item.verified !== false,
      });
    }
  };
  if (Array.isArray(rawFacts)) rawFacts.forEach(push);
  extraFacts.forEach(push);
  return out;
}

function normalizeAssumptions(rawAssumptions, autoAssumptions = []) {
  if (Array.isArray(rawAssumptions) && rawAssumptions.length > 0) {
    return rawAssumptions.map((a) =>
      typeof a === 'string'
        ? { key: 'note', label: '研究假设', value: a, note: a }
        : {
            key: String(a.key || ''),
            label: String(a.label || a.key || '研究假设'),
            pessimistic: a.pessimistic ?? null,
            neutral: a.neutral ?? null,
            optimistic: a.optimistic ?? null,
            unit: String(a.unit || ''),
            note: String(a.note || ''),
          }
    );
  }
  return autoAssumptions;
}

/**
 * 纯确定性四类分型「三情景增量市值估测器」主入口
 */
function estimateCatalystValuation(input = {}) {
  const modelType = normalizeModelType(input.modelType || input.model);
  if (!modelType) {
    throw new Error(
      `不支持的催化估值模型类型：${input.modelType}（仅支持 order_capacity | cash_ma | one_off_gain | valuation_stress）`
    );
  }
  const meta = MODEL_CATALOG[modelType];
  const stockCode = String(input.stockCode || input.code || '').replace(/[^\d]/g, '').slice(-6);
  const stockName = String(input.stockName || input.name || '').trim();

  // 1) Fail-closed market cap validation via cn-market-cap-contract
  const capRes = validateBaseMarketCap({
    baseMarketCapYi: input.baseMarketCapYi,
    rawMarketCap: input.rawMarketCap,
    closePrice: input.closePrice,
    code: stockCode,
    sourceHint: input.sourceHint,
    refSharesMap: input.refSharesMap,
  });

  const guardrails = [meta.guardrailRule];
  const warnings = [];
  if (!capRes.capVerified) {
    warnings.push(
      `基准总市值未通过 cn-market-cap-contract 校验（${capRes.capAudit?.degradedReason || 'degraded_unverified'}），已按 fail-closed 规则禁止输出相对市值百分比。`
    );
  }

  const baseParams = input.params && typeof input.params === 'object' ? input.params : input;
  const scIn = input.scenarios && typeof input.scenarios === 'object' ? input.scenarios : {};
  const mergeSc = (tier) => ({
    ...baseParams,
    ...(scIn[tier] && typeof scIn[tier] === 'object' ? scIn[tier] : {}),
  });

  const scenarios = {};
  const autoFacts = [];
  const autoAssumptions = [];
  let scenarioOrderInverted = false;

  if (capRes.capVerified) {
    autoFacts.push({
      label: '基准收盘总市值（已过契约校验）',
      value: `${capRes.baseMarketCapYi.toFixed(2)} 亿元（${capRes.capStatus}）`,
      sourceId: null,
      verified: true,
    });
  }

  // ---------------------------------------------------------------------------
  // Model 1: order_capacity
  // deltaCapYi = incrementalRevenueYi * netMargin * equityRatio * targetPE * (1 - uncertaintyDiscount)
  // ---------------------------------------------------------------------------
  if (modelType === MODEL_TYPES.ORDER_CAPACITY) {
    const defaultDiscounts = { pessimistic: 0.50, neutral: 0.35, optimistic: 0.20 };
    const defaultPeFactor = { pessimistic: 0.80, neutral: 1.0, optimistic: 1.20 };
    const defaultRevFactor = { pessimistic: 0.70, neutral: 1.0, optimistic: 1.30 };

    const flatRev = numOrNull(baseParams.incrementalRevenueYi ?? baseParams.revenueYi);
    const flatMargin = normalizeSignedMargin(baseParams.netMargin, baseParams.netMarginPct, 0.15);
    const flatEquity = normalizeRatio(baseParams.equityRatio, baseParams.equityRatioPct, 1.0);
    const flatPE = numOrNull(baseParams.targetPE ?? baseParams.pe) ?? 25;
    const flatDiscountProvided =
      numOrNull(baseParams.uncertaintyDiscount) !== null || numOrNull(baseParams.uncertaintyDiscountPct) !== null;
    const flatDiscount = flatDiscountProvided
      ? normalizeRatio(baseParams.uncertaintyDiscount, baseParams.uncertaintyDiscountPct, 0.35)
      : null;

    for (const tier of ['pessimistic', 'neutral', 'optimistic']) {
      const explicitSc = scIn[tier] && typeof scIn[tier] === 'object' ? scIn[tier] : {};
      const margin =
        explicitSc.netMargin !== undefined || explicitSc.netMarginPct !== undefined
          ? normalizeSignedMargin(explicitSc.netMargin, explicitSc.netMarginPct, flatMargin)
          : flatMargin;
      const revFactorForTier =
        margin < 0
          ? { pessimistic: 1.30, neutral: 1.0, optimistic: 0.70 }[tier]
          : defaultRevFactor[tier];
      const rev =
        numOrNull(explicitSc.incrementalRevenueYi ?? explicitSc.revenueYi) ??
        (flatRev !== null ? round2(flatRev * revFactorForTier) : null);
      if (rev === null || rev < 0) {
        throw new Error(`order_capacity 缺少有效的增量营收参数 incrementalRevenueYi（${tier}）`);
      }
      const equity =
        explicitSc.equityRatio !== undefined || explicitSc.equityRatioPct !== undefined
          ? normalizeRatio(explicitSc.equityRatio, explicitSc.equityRatioPct, flatEquity)
          : flatEquity;
      const pe =
        numOrNull(explicitSc.targetPE ?? explicitSc.pe) ?? round2(flatPE * defaultPeFactor[tier]);
      if (pe === null || pe <= 0) {
        throw new Error(`order_capacity 缺少有效的目标 PE 参数 targetPE（${tier}）`);
      }

      let discount;
      if (explicitSc.uncertaintyDiscount !== undefined || explicitSc.uncertaintyDiscountPct !== undefined) {
        discount = normalizeRatio(explicitSc.uncertaintyDiscount, explicitSc.uncertaintyDiscountPct, defaultDiscounts[tier]);
      } else if (margin < 0) {
        const lossDiscounts =
          flatDiscount !== null
            ? {
                pessimistic: Math.max(0.0, Number((flatDiscount - 0.15).toFixed(4))),
                neutral: flatDiscount,
                optimistic: Math.min(0.85, Number((flatDiscount + 0.15).toFixed(4))),
              }
            : { pessimistic: 0.20, neutral: 0.35, optimistic: 0.50 };
        discount = lossDiscounts[tier];
      } else if (flatDiscount !== null) {
        discount =
          tier === 'neutral'
            ? flatDiscount
            : tier === 'pessimistic'
            ? Math.min(0.85, Number((flatDiscount + 0.15).toFixed(4)))
            : Math.max(0.0, Number((flatDiscount - 0.15).toFixed(4)));
      } else {
        discount = defaultDiscounts[tier];
      }

      if (input.enforceMinDiscount === true && discount < 0.20) {
        discount = 0.20;
      }
      if (discount < 0.20) {
        warnings.push(`${tier} 情景不确定性折减为 ${(discount * 100).toFixed(1)}%，低于 20% 默认防呆红线。`);
      }

      const isNegativeMargin = margin < 0;
      const effectiveOrderPe = isNegativeMargin ? 1.0 : pe;
      if (isNegativeMargin && !warnings.some((w) => w.includes('订单稳态净利率 < 0'))) {
        warnings.push('检测到订单稳态净利率 < 0（亏损业务），禁止将负利润乘以正 PE 放大亏损，已按 1.0x 当期亏损测算。');
      }
      const deltaCapYi = rev * margin * equity * effectiveOrderPe * (1 - discount);
      scenarios[tier] = buildScenarioResult({
        deltaCapYi,
        baseMarketCapYi: capRes.baseMarketCapYi,
        capVerified: capRes.capVerified,
        inputs: {
          incrementalRevenueYi: rev,
          netMargin: Number(margin.toFixed(4)),
          equityRatio: Number(equity.toFixed(4)),
          targetPE: pe,
          effectiveMultiplier: effectiveOrderPe,
          negativeProfitPeGuarded: isNegativeMargin,
          uncertaintyDiscount: Number(discount.toFixed(4)),
        },
        formulaDetail: isNegativeMargin
          ? `${rev}亿 × ${(margin * 100).toFixed(1)}% × ${(equity * 100).toFixed(0)}% × 1.0x(亏损禁乘PE) × (1 - ${(discount * 100).toFixed(1)}%)`
          : `${rev}亿 × ${(margin * 100).toFixed(1)}% × ${(equity * 100).toFixed(0)}% × ${pe}x × (1 - ${(discount * 100).toFixed(1)}%)`,
      });
    }

    scenarioOrderInverted = auditScenarioMonotonicity(scenarios, warnings);
    autoAssumptions.push(
      {
        key: 'incrementalRevenueYi',
        label: '新增可兑现营收',
        pessimistic: scenarios.pessimistic.inputs.incrementalRevenueYi,
        neutral: scenarios.neutral.inputs.incrementalRevenueYi,
        optimistic: scenarios.optimistic.inputs.incrementalRevenueYi,
        unit: '亿元',
        note: '研究假设/订单转化口径',
      },
      {
        key: 'netMargin',
        label: '稳态净利率',
        pessimistic: round2(scenarios.pessimistic.inputs.netMargin * 100),
        neutral: round2(scenarios.neutral.inputs.netMargin * 100),
        optimistic: round2(scenarios.optimistic.inputs.netMargin * 100),
        unit: '%',
        note: '需核验毛利与规模效应假设',
      },
      {
        key: 'targetPE',
        label: '给予目标 PE',
        pessimistic: scenarios.pessimistic.inputs.targetPE,
        neutral: scenarios.neutral.inputs.targetPE,
        optimistic: scenarios.optimistic.inputs.targetPE,
        unit: 'x',
        note: '研究估值倍数假设',
      },
      {
        key: 'uncertaintyDiscount',
        label: '不确定性折减系数',
        pessimistic: round2(scenarios.pessimistic.inputs.uncertaintyDiscount * 100),
        neutral: round2(scenarios.neutral.inputs.uncertaintyDiscount * 100),
        optimistic: round2(scenarios.optimistic.inputs.uncertaintyDiscount * 100),
        unit: '%',
        note: '默认 [20%, 50%] 必扣防呆',
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Model 2: cash_ma
  // deltaCapYi = targetNetProfitYi * targetPE * acquireRatio - cashConsiderationYi
  // ---------------------------------------------------------------------------
  if (modelType === MODEL_TYPES.CASH_MA) {
    const flatProfit = numOrNull(baseParams.targetNetProfitYi ?? baseParams.netProfitYi);
    const flatAcquire = normalizeRatio(baseParams.acquireRatio, baseParams.acquireRatioPct, 1.0);
    const flatCash = numOrNull(baseParams.cashConsiderationYi ?? baseParams.cashPaidYi);
    const flatPE = numOrNull(baseParams.targetPE ?? baseParams.pe) ?? 12;
    const defaultPeFactor = { pessimistic: 0.85, neutral: 1.0, optimistic: 1.35 };

    for (const tier of ['pessimistic', 'neutral', 'optimistic']) {
      const explicitSc = scIn[tier] && typeof scIn[tier] === 'object' ? scIn[tier] : {};
      const profit = numOrNull(explicitSc.targetNetProfitYi ?? explicitSc.netProfitYi) ?? flatProfit;
      const acquireRatio =
        explicitSc.acquireRatio !== undefined || explicitSc.acquireRatioPct !== undefined
          ? normalizeRatio(explicitSc.acquireRatio, explicitSc.acquireRatioPct, flatAcquire)
          : flatAcquire;
      const cash = numOrNull(explicitSc.cashConsiderationYi ?? explicitSc.cashPaidYi) ?? flatCash;
      const pe = numOrNull(explicitSc.targetPE ?? explicitSc.pe) ?? round2(flatPE * defaultPeFactor[tier]);

      if (profit === null) {
        throw new Error(`cash_ma 缺少有效的标的年均净利润参数 targetNetProfitYi（${tier}）`);
      }
      if (cash === null || cash < 0) {
        throw new Error(`cash_ma 强制要求有效的现金收购对价参数 cashConsiderationYi（${tier}），严禁漏扣现金支出`);
      }
      if (pe === null || pe <= 0) {
        throw new Error(`cash_ma 缺少有效的目标 PE 参数 targetPE（${tier}）`);
      }

      // Negative-earnings guard [H8]: NEVER multiply negative targetNetProfitYi by positive PE!
      const isNonPositiveTargetProfit = profit <= 0;
      const effectiveMaMultiplier = isNonPositiveTargetProfit ? 1.0 : pe;
      if (profit < 0 && !warnings.some((w) => w.includes('标的净利润为负'))) {
        warnings.push('检测到并购标的净利润为负（亏损资产），禁止将负利润乘以正 PE 放大亏损，已按 1.0x 当期亏损拖累并扣除现金对价测算。');
      }
      const deltaCapYi = profit * effectiveMaMultiplier * acquireRatio - cash;
      scenarios[tier] = buildScenarioResult({
        deltaCapYi,
        baseMarketCapYi: capRes.baseMarketCapYi,
        capVerified: capRes.capVerified,
        inputs: {
          targetNetProfitYi: profit,
          targetPE: pe,
          effectiveMultiplier: effectiveMaMultiplier,
          negativeProfitPeGuarded: profit < 0,
          acquireRatio: Number(acquireRatio.toFixed(4)),
          cashConsiderationYi: cash,
          cashConsiderationDeducted: true,
        },
        formulaDetail: isNonPositiveTargetProfit
          ? `${profit}亿 × 1.0x(亏损禁乘PE) × ${(acquireRatio * 100).toFixed(0)}% − ${cash}亿(现金对价)`
          : `${profit}亿 × ${pe}x × ${(acquireRatio * 100).toFixed(0)}% − ${cash}亿(现金对价)`,
      });
    }
    scenarioOrderInverted = auditScenarioMonotonicity(scenarios, warnings);

    autoFacts.push({
      label: '现金收购对价（强制扣减）',
      value: `${scenarios.neutral.inputs.cashConsiderationYi} 亿元（收购比例 ${(scenarios.neutral.inputs.acquireRatio * 100).toFixed(0)}%）`,
      sourceId: null,
      verified: true,
    });
    autoAssumptions.push(
      {
        key: 'targetNetProfitYi',
        label: '标的年均净利润',
        pessimistic: scenarios.pessimistic.inputs.targetNetProfitYi,
        neutral: scenarios.neutral.inputs.targetNetProfitYi,
        optimistic: scenarios.optimistic.inputs.targetNetProfitYi,
        unit: '亿元',
        note: '业绩承诺或保守测算口径',
      },
      {
        key: 'targetPE',
        label: '并表资产合理 PE',
        pessimistic: scenarios.pessimistic.inputs.targetPE,
        neutral: scenarios.neutral.inputs.targetPE,
        optimistic: scenarios.optimistic.inputs.targetPE,
        unit: 'x',
        note: '扣除现金对价后的净值重估倍数',
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Model 3: one_off_gain
  // deltaCapYi = oneOffNetProfitYi * 1.0 * (1 - realizationDiscount) — HARD LOCK 1.0x!
  // ---------------------------------------------------------------------------
  if (modelType === MODEL_TYPES.ONE_OFF_GAIN) {
    const defaultDiscounts = { pessimistic: 0.50, neutral: 0.30, optimistic: 0.00 };
    const flatGain = numOrNull(baseParams.oneOffNetProfitYi ?? baseParams.oneOffProfitYi ?? baseParams.netProfitYi);
    const flatDiscountProvided =
      numOrNull(baseParams.realizationDiscount) !== null || numOrNull(baseParams.realizationDiscountPct) !== null;
    const flatDiscount = flatDiscountProvided
      ? normalizeRatio(baseParams.realizationDiscount, baseParams.realizationDiscountPct, 0.30)
      : null;

    // Detect if caller tried to pass a PE > 1 and warn explicitly that 1.0x is hard-locked
    const attemptedPe =
      numOrNull(baseParams.targetPE ?? baseParams.pe) ??
      numOrNull(scIn.neutral?.targetPE ?? scIn.optimistic?.targetPE ?? scIn.pessimistic?.targetPE);
    if (attemptedPe !== null && attemptedPe !== 1) {
      warnings.push(`检测到传入 PE=${attemptedPe}x，已触发一次性损益硬风控：永久忽略持续 PE 并硬锁倍率 = 1.0x。`);
    }

    for (const tier of ['pessimistic', 'neutral', 'optimistic']) {
      const explicitSc = scIn[tier] && typeof scIn[tier] === 'object' ? scIn[tier] : {};
      const gain = numOrNull(explicitSc.oneOffNetProfitYi ?? explicitSc.oneOffProfitYi ?? explicitSc.netProfitYi) ?? flatGain;
      if (gain === null) {
        throw new Error(`one_off_gain 缺少有效的一次性净利参数 oneOffNetProfitYi（${tier}）`);
      }

      let discount;
      if (explicitSc.realizationDiscount !== undefined || explicitSc.realizationDiscountPct !== undefined) {
        discount = normalizeRatio(explicitSc.realizationDiscount, explicitSc.realizationDiscountPct, defaultDiscounts[tier]);
      } else if (gain < 0) {
        // Negative one-off disposal/impairment loss: pessimistic = full 100% loss realization (0% mitigation),
        // optimistic = partial tax-shield / recovery mitigation so pessimistic <= neutral <= optimistic!
        const lossMitigationDiscounts =
          flatDiscount !== null
            ? {
                pessimistic: Math.max(0.0, Number((flatDiscount - 0.20).toFixed(4))),
                neutral: flatDiscount,
                optimistic: Math.min(0.80, Number((flatDiscount + 0.20).toFixed(4))),
              }
            : { pessimistic: 0.00, neutral: 0.15, optimistic: 0.30 };
        discount = lossMitigationDiscounts[tier];
      } else if (flatDiscount !== null) {
        discount =
          tier === 'neutral'
            ? flatDiscount
            : tier === 'pessimistic'
            ? Math.min(0.80, Number((flatDiscount + 0.20).toFixed(4)))
            : Math.max(0.0, Number((flatDiscount - 0.30).toFixed(4)));
      } else {
        discount = defaultDiscounts[tier];
      }

      const effectiveMultiplier = 1.0; // HARD LOCKED 1.0x
      const deltaCapYi = gain * effectiveMultiplier * (1 - discount);
      scenarios[tier] = buildScenarioResult({
        deltaCapYi,
        baseMarketCapYi: capRes.baseMarketCapYi,
        capVerified: capRes.capVerified,
        inputs: {
          oneOffNetProfitYi: gain,
          effectiveMultiplier: 1.0,
          peLockedToOne: true,
          realizationDiscount: Number(discount.toFixed(4)),
        },
        formulaDetail: `${gain}亿 × 1.0x(硬锁) × (1 - ${(discount * 100).toFixed(0)}%)`,
      });
    }
    scenarioOrderInverted = auditScenarioMonotonicity(scenarios, warnings);

    autoAssumptions.push(
      {
        key: 'effectiveMultiplier',
        label: '估值倍率（硬风控）',
        pessimistic: 1.0,
        neutral: 1.0,
        optimistic: 1.0,
        unit: 'x',
        note: '一次性损益严禁乘以持续经营 PE，硬锁 1.0x',
      },
      {
        key: 'realizationDiscount',
        label: '税务/交割兑现折减',
        pessimistic: round2(scenarios.pessimistic.inputs.realizationDiscount * 100),
        neutral: round2(scenarios.neutral.inputs.realizationDiscount * 100),
        optimistic: round2(scenarios.optimistic.inputs.realizationDiscount * 100),
        unit: '%',
        note: '反映交易落地不确定性与税费折减',
      }
    );
  }

  // ---------------------------------------------------------------------------
  // Model 4: valuation_stress
  // deltaCapYi = stressedProfitYi * conservativePE - baseMarketCapYi
  // ---------------------------------------------------------------------------
  if (modelType === MODEL_TYPES.VALUATION_STRESS) {
    const flatProfit = numOrNull(baseParams.stressedProfitYi ?? baseParams.netProfitYi);
    const flatPE = numOrNull(baseParams.conservativePE ?? baseParams.targetPE ?? baseParams.pe);
    const defaultProfitFactor = { pessimistic: 0.75, neutral: 1.0, optimistic: 1.25 };
    const defaultPeFactor = { pessimistic: 0.80, neutral: 1.0, optimistic: 1.20 };

    for (const tier of ['pessimistic', 'neutral', 'optimistic']) {
      const explicitSc = scIn[tier] && typeof scIn[tier] === 'object' ? scIn[tier] : {};
      const profitFactorForTier =
        flatProfit !== null && flatProfit < 0
          ? { pessimistic: 1.25, neutral: 1.0, optimistic: 0.75 }[tier]
          : defaultProfitFactor[tier];
      const profit =
        numOrNull(explicitSc.stressedProfitYi ?? explicitSc.netProfitYi) ??
        (flatProfit !== null ? round2(flatProfit * profitFactorForTier) : null);
      const pe =
        numOrNull(explicitSc.conservativePE ?? explicitSc.targetPE ?? explicitSc.pe) ??
        (flatPE !== null ? round2(flatPE * defaultPeFactor[tier]) : null);
      if (profit === null) {
        throw new Error(`valuation_stress 缺少有效的压力情景业绩参数 stressedProfitYi（${tier}）`);
      }
      if (pe === null || pe <= 0) {
        throw new Error(`valuation_stress 缺少有效的保守 PE 参数 conservativePE（${tier}）`);
      }

      // Negative-earnings guard [H8]: NEVER multiply stressedProfitYi <= 0 by positive PE (which would yield negative equity cap & inverted tiers)!
      const isNonPositiveStressProfit = profit <= 0;
      if (isNonPositiveStressProfit && !warnings.some((w) => w.includes('压力情景净利润 <= 0'))) {
        warnings.push('检测到压力情景净利润 <= 0（亏损/零利），已触发负盈利估值保护：禁止负利润乘以正 PE，目标总市值按有限责任底线钳制为 ≥ 0 亿元。');
      }
      const impliedStressCapYi = isNonPositiveStressProfit ? 0 : profit * pe;
      // Fail-closed if baseMarketCapYi is unverified!
      const deltaCapYi = capRes.capVerified ? impliedStressCapYi - capRes.baseMarketCapYi : null;
      scenarios[tier] = buildScenarioResult({
        deltaCapYi,
        baseMarketCapYi: capRes.baseMarketCapYi,
        capVerified: capRes.capVerified,
        inputs: {
          stressedProfitYi: profit,
          conservativePE: pe,
          negativeProfitPeGuarded: isNonPositiveStressProfit,
          baseMarketCapYi: capRes.baseMarketCapYi,
        },
        formulaDetail: capRes.capVerified
          ? isNonPositiveStressProfit
            ? `max(0, ${profit}亿 亏损禁乘PE) − ${capRes.baseMarketCapYi.toFixed(2)}亿`
            : `${profit}亿 × ${pe}x − ${capRes.baseMarketCapYi.toFixed(2)}亿`
          : `${profit}亿 × ${pe}x − [总市值未校验]`,
      });
    }
    scenarioOrderInverted = auditScenarioMonotonicity(scenarios, warnings);

    autoAssumptions.push(
      {
        key: 'stressedProfitYi',
        label: '压力情景归母净利',
        pessimistic: scenarios.pessimistic.inputs.stressedProfitYi,
        neutral: scenarios.neutral.inputs.stressedProfitYi,
        optimistic: scenarios.optimistic.inputs.stressedProfitYi,
        unit: '亿元',
        note: '业绩兑现不及预期或行业降速压力测试',
      },
      {
        key: 'conservativePE',
        label: '保守估值倍数',
        pessimistic: scenarios.pessimistic.inputs.conservativePE,
        neutral: scenarios.neutral.inputs.conservativePE,
        optimistic: scenarios.optimistic.inputs.conservativePE,
        unit: 'x',
        note: '高估值消化/杀估值下限倍数',
      }
    );
  }

  // 2) Risk announcement hedge scan
  const riskHedge = scanRiskAnnouncementHedge({
    stockCode,
    stockName,
    items: input.catalystItems || [],
    announcements: input.announcements || [],
  });

  return {
    ok: true,
    deterministicOnly: true,
    modelType,
    modelLabel: meta.label,
    formulaText: meta.formulaText,
    stockCode: stockCode || null,
    stockName: stockName || null,
    baseMarketCapYi: capRes.baseMarketCapYi,
    capVerified: capRes.capVerified,
    capStatus: capRes.capStatus,
    capAudit: capRes.capAudit,
    scenarioOrderInverted,
    scenarios,
    disclosedFacts: normalizeDisclosedFacts(input.disclosedFacts, autoFacts),
    assumptions: normalizeAssumptions(input.assumptions, autoAssumptions),
    guardrails,
    warnings,
    riskHedge,
  };
}

module.exports = {
  MODEL_TYPES,
  MODEL_CATALOG,
  HARD_VETO_CATALYST_RISK_RE,
  RISK_CLARIFICATION_RE,
  normalizeSignedMargin,
  validateBaseMarketCap,
  scanRiskAnnouncementHedge,
  estimateCatalystValuation,
};
