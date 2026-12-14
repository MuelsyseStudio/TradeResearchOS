'use strict';

/**
 * 纯确定性矛盾与反证引擎 + 缺口敏感性区间（Direction 4 · 零 LLM）
 *
 * 100% 确定性规则扫描 6 类高价值数据矛盾：
 *   1. sector_strong_no_stock    — 涨幅 Top5 板块但在核心池与趋势高标 0 席
 *   2. theme_zt_sector_down      — 题材涨停家数 >= 3 但对应板块指数 <= -1.5%
 *   3. ambush_without_resonance  — 蓄势分高（>= 0.75）但题材当日涨停 < 3 家
 *   4. height_breadth_split      — 连板高度 >= 4 或涨停翻倍，但红盘率 < 35% / 炸板率 >= 30% / 首板占比 >= 85%
 *   5. missing_input_tier_cross  — 温度页或底部诊断卡缺失项敏感性区间跨越档位边界
 *   6. reject_outperforms_core   — 近 5 期到期冻结台账中 REJECT 池 T+1 或 T+5 中位数高于核心池（强制 n>=20 && days>=5 Resulting 防护）
 */

const CONTRADICTION_TYPES = Object.freeze({
  SECTOR_STRONG_NO_STOCK: 'sector_strong_no_stock',
  THEME_ZT_SECTOR_DOWN: 'theme_zt_sector_down',
  AMBUSH_WITHOUT_RESONANCE: 'ambush_without_resonance',
  HEIGHT_BREADTH_SPLIT: 'height_breadth_split',
  MISSING_INPUT_TIER_CROSS: 'missing_input_tier_cross',
  REJECT_OUTPERFORMS_CORE: 'reject_outperforms_core',
});

const RESULTING_MIN_SAMPLES = 20;
const RESULTING_MIN_TRADE_DAYS = 5;

const DEFAULT_BOTTOM_THRESHOLDS = Object.freeze([
  { min: -Infinity, max: 35, tier: 'none', label: '无底部基础' },
  { min: 35, max: 55, tier: 'watch', label: '观察（土壤形成中）' },
  { min: 55, max: 70, tier: 'ready', label: '备战（左侧土壤成熟）' },
  { min: 70, max: Infinity, tier: 'high_resonance', label: '高共振备战' },
]);

const DEFAULT_TEMPERATURE_THRESHOLDS = Object.freeze([
  { min: -Infinity, max: 30, tier: 'cold', label: '低温防御区' },
  { min: 30, max: 50, tier: 'cool', label: '偏冷震荡区' },
  { min: 50, max: 70, tier: 'warm', label: '温和主升区' },
  { min: 70, max: Infinity, tier: 'hot', label: '高温过热区' },
]);

const HARD_VETO_CATALYST_RISK_RE =
  /减持|问询函|关注函|监管函|警示函|立案调查|行政处罚|退市风险|业绩预亏|业绩下修|业绩变脸|商誉减值|(?<![A-Za-z])\*?ST(?![A-Za-z])|终止重组|重大诉讼/;

const HARD_CATALYST_WHITELIST_RE =
  /业绩预告|业绩快报|扭亏|同比预增|业绩预增|中标|重大合同|签署战略协议|战略合作协议|定点通知|重大资产重组|收购|股权转让|资产注入|股份回购|回购股份|增持计划|股权激励|产品提价|涨价函|重大产能投产|获批注册证|药品注册证书/;

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round1(v) {
  return Number.isFinite(v) ? Number(v.toFixed(1)) : null;
}

function round2(v) {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : null;
}

function median(values) {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function normalizeThresholds(thresholds) {
  if (!Array.isArray(thresholds) || thresholds.length === 0) {
    return DEFAULT_BOTTOM_THRESHOLDS;
  }
  if (thresholds.every((t) => typeof t === 'number' && Number.isFinite(t))) {
    const cuts = [...thresholds].sort((a, b) => a - b);
    const bands = [];
    for (let i = 0; i <= cuts.length; i++) {
      const min = i === 0 ? -Infinity : cuts[i - 1];
      const max = i === cuts.length ? Infinity : cuts[i];
      const label =
        i === 0
          ? `<${cuts[0]}`
          : i === cuts.length
          ? `>=${cuts[cuts.length - 1]}`
          : `${cuts[i - 1]}-${cuts[i]}`;
      bands.push({ min, max, tier: `tier_${i}`, label });
    }
    return bands;
  }
  const normalized = thresholds
    .filter((t) => t && typeof t === 'object')
    .map((t, idx) => ({
      min: Number.isFinite(Number(t.min ?? t.cutoff)) ? Number(t.min ?? t.cutoff) : -Infinity,
      max: Number.isFinite(Number(t.max)) ? Number(t.max) : Infinity,
      tier: String(t.tier || t.id || t.name || `tier_${idx}`),
      label: String(t.label || t.name || t.tier || `档位${idx + 1}`),
    }))
    .sort((a, b) => a.min - b.min);
  return normalized.length ? normalized : DEFAULT_BOTTOM_THRESHOLDS;
}

function classifyScoreByThresholds(score, bands) {
  if (!Number.isFinite(score) || !bands.length) {
    return { tier: 'unknown', label: '未知' };
  }
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    const isLast = i === bands.length - 1;
    if (score >= b.min && (isLast ? score <= b.max : score < b.max)) {
      return { tier: b.tier, label: b.label };
    }
  }
  const last = bands[bands.length - 1];
  return score >= last.min ? { tier: last.tier, label: last.label } : { tier: bands[0].tier, label: bands[0].label };
}

/**
 * 缺口敏感性区间计算（纯确定性）
 * 当某维度缺失或退化为代理口径时，分别代入保守下界（默认 10 分）与乐观上界（默认 90 分）重算总分，
 * 检验敏感性区间是否跨越档位阈值边界。
 */
function computeScoreSensitivityBand({ dimensions = [], thresholds, currentTier = null, baseScore = null } = {}) {
  const bands = normalizeThresholds(thresholds);
  const dims = Array.isArray(dimensions) ? dimensions.filter((d) => d && typeof d === 'object') : [];

  if (!dims.length) {
    const safeBase = numOrNull(baseScore);
    const tierInfo = safeBase !== null ? classifyScoreByThresholds(safeBase, bands) : { tier: 'unknown', label: '未知' };
    return {
      baseScore: safeBase !== null ? round1(safeBase) : null,
      minScore: safeBase !== null ? round1(safeBase) : null,
      maxScore: safeBase !== null ? round1(safeBase) : null,
      spread: 0,
      missingDims: [],
      missingDimLabels: [],
      tierAtMin: tierInfo.tier,
      tierAtBase: tierInfo.tier,
      tierAtMax: tierInfo.tier,
      tierAtMinLabel: tierInfo.label,
      tierAtBaseLabel: tierInfo.label,
      tierAtMaxLabel: tierInfo.label,
      crossesTier: false,
      conclusionInvariant: true,
      summary: safeBase !== null ? `综合分 ${round1(safeBase)}（无维度缺口）` : '无可用维度数据',
    };
  }

  let totalWeight = 0;
  let availableWeight = 0;
  let weightedAvailableSum = 0;
  let minWeightedSum = 0;
  let maxWeightedSum = 0;
  const missingDims = [];
  const missingDimLabels = [];

  for (const d of dims) {
    const id = String(d.id || d.key || d.name || 'dim');
    const label = String(d.label || d.name || d.id || id);
    const w = numOrNull(d.weight);
    const weight = w !== null && w > 0 ? w : 1;
    const rawScore = numOrNull(d.score);
    const status = String(d.status || '').toLowerCase();

    const isHardMissing = Boolean(
      d.missing === true ||
        d.available === false ||
        status === 'missing' ||
        status === 'pending' ||
        status === 'unavailable' ||
        rawScore === null
    );
    const isDegradedProxy =
      !isHardMissing &&
      Boolean(
        d.degraded === true ||
          d.isProxy === true ||
          status === 'degraded' ||
          status === 'proxy' ||
          status === 'price_proxy'
      );

    totalWeight += weight;

    if (isHardMissing) {
      missingDims.push(id);
      missingDimLabels.push(label);
      const lowBound = numOrNull(d.lowBound) ?? 10;
      const highBound = numOrNull(d.highBound) ?? 90;
      minWeightedSum += weight * Math.min(lowBound, highBound);
      maxWeightedSum += weight * Math.max(lowBound, highBound);
    } else if (isDegradedProxy) {
      missingDims.push(id);
      missingDimLabels.push(`${label}(代理口径)`);
      availableWeight += weight;
      weightedAvailableSum += weight * rawScore;
      const lowBound = numOrNull(d.lowBound) ?? Math.max(0, rawScore - 15);
      const highBound = numOrNull(d.highBound) ?? Math.min(100, rawScore + 15);
      minWeightedSum += weight * Math.min(lowBound, highBound);
      maxWeightedSum += weight * Math.max(lowBound, highBound);
    } else {
      availableWeight += weight;
      weightedAvailableSum += weight * rawScore;
      minWeightedSum += weight * rawScore;
      maxWeightedSum += weight * rawScore;
    }
  }

  const computedBase =
    numOrNull(baseScore) !== null
      ? round1(Number(baseScore))
      : availableWeight > 0
      ? round1(weightedAvailableSum / availableWeight)
      : 50.0;

  let minScore = totalWeight > 0 ? round1(minWeightedSum / totalWeight) : computedBase;
  let maxScore = totalWeight > 0 ? round1(maxWeightedSum / totalWeight) : computedBase;
  if (missingDims.length === 0) {
    minScore = computedBase;
    maxScore = computedBase;
  } else if (minScore > maxScore) {
    const tmp = minScore;
    minScore = maxScore;
    maxScore = tmp;
  }

  const tierMin = classifyScoreByThresholds(minScore, bands);
  const tierBase = classifyScoreByThresholds(computedBase, bands);
  const tierMax = classifyScoreByThresholds(maxScore, bands);

  const crossesTier = Boolean(
    missingDims.length > 0 &&
      (tierMin.tier !== tierMax.tier || tierMin.tier !== tierBase.tier || tierMax.tier !== tierBase.tier)
  );
  const conclusionInvariant = !crossesTier;
  const effectiveLabel = currentTier ? String(currentTier) : tierBase.label;

  let summary;
  if (missingDims.length === 0) {
    summary = `综合分 ${computedBase}（全部维度口径完整，无缺口敏感漂移）`;
  } else if (crossesTier) {
    summary = `综合分 ${computedBase}（缺口敏感区间 ${minScore} ~ ${maxScore} · 缺失/降级：${missingDimLabels.join('、')} · 极端值跨越「${tierMin.label} → ${tierMax.label}」边界，决策从严）`;
  } else {
    summary = `综合分 ${computedBase}（缺口敏感区间 ${minScore} ~ ${maxScore} · 缺失/降级：${missingDimLabels.join('、')} · 不改变「${effectiveLabel}」结论）`;
  }

  return {
    baseScore: computedBase,
    minScore,
    maxScore,
    spread: round1(maxScore - minScore),
    missingDims,
    missingDimLabels,
    tierAtMin: tierMin.tier,
    tierAtBase: tierBase.tier,
    tierAtMax: tierMax.tier,
    tierAtMinLabel: tierMin.label,
    tierAtBaseLabel: tierBase.label,
    tierAtMaxLabel: tierMax.label,
    crossesTier,
    conclusionInvariant,
    summary,
  };
}

function normalizeNameToken(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[\s·\-_()（）【】\[\]]+/g, '');
}

function sectorMatchesTheme(sectorName, textList) {
  const sNorm = normalizeNameToken(sectorName);
  if (!sNorm) return false;
  for (const raw of textList) {
    const tNorm = normalizeNameToken(raw);
    if (!tNorm) continue;
    if (tNorm === sNorm || tNorm.includes(sNorm) || sNorm.includes(tNorm)) return true;
  }
  return false;
}

function extractTopSectors(threeChannelScan, packet) {
  const candidates = [];
  const pushList = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const s of arr) {
      if (!s) continue;
      if (typeof s === 'string') {
        candidates.push({ name: s.trim(), pct: null });
        continue;
      }
      const name = String(s.name || s.industry || s.sector || s.boardName || s.theme || '').trim();
      const pct = numOrNull(s.pct ?? s.sectorPct ?? s.changePct ?? s.zdf ?? s.f3);
      if (name) candidates.push({ name, pct });
    }
  };

  pushList(threeChannelScan?.topSectors);
  pushList(threeChannelScan?.sectorTop5);
  pushList(threeChannelScan?.sectorRankTop5);
  if (!candidates.length) {
    pushList(threeChannelScan?.sectorQuotes);
    pushList(packet?.industryFlows?.topGainers);
    pushList(packet?.industryFlows?.industries);
    pushList(packet?.industryFlows?.sectors);
    pushList(packet?.industryFlows?.items);
  }
  if (!candidates.length && threeChannelScan?.sectorQuoteMap && typeof threeChannelScan.sectorQuoteMap === 'object') {
    const entries = threeChannelScan.sectorQuoteMap instanceof Map
      ? [...threeChannelScan.sectorQuoteMap.entries()]
      : Object.entries(threeChannelScan.sectorQuoteMap);
    for (const [k, v] of entries) {
      const pct = typeof v === 'object' && v !== null ? numOrNull(v.pct ?? v.sectorPct ?? v.zdf ?? v.f3) : numOrNull(v);
      const name = (typeof v === 'object' && v?.name) ? String(v.name).trim() : String(k).trim();
      if (name) candidates.push({ name, pct });
    }
  }

  // Deduplicate keeping highest pct
  const byName = new Map();
  for (const c of candidates) {
    const key = normalizeNameToken(c.name);
    if (!key) continue;
    const prev = byName.get(key);
    if (!prev || (c.pct !== null && (prev.pct === null || c.pct > prev.pct))) {
      byName.set(key, c);
    }
  }
  const all = [...byName.values()];
  const withPct = all.filter((x) => x.pct !== null);
  if (withPct.length > 0) {
    return withPct
      .filter((x) => x.pct > 0)
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 5);
  }
  return all.slice(0, 5);
}

function collectActionableStockThemes(threeChannelScan, packet) {
  const texts = [];
  const pushStock = (s) => {
    if (!s) return;
    if (typeof s === 'string') {
      texts.push(s);
      return;
    }
    const tier = String(s.tier || '').toLowerCase();
    const ch = String(s.channel || '').toLowerCase();
    if (tier === 'reject' || tier === 'eliminated' || tier === 'ambush' || ch === 'ambush') return;
    for (const f of [s.theme, s.industry, s.sector, s.boardName, s.concept, s.name]) {
      if (f) texts.push(String(f));
    }
    if (Array.isArray(s.themes)) s.themes.forEach((t) => t && texts.push(String(t)));
    if (Array.isArray(s.concepts)) s.concepts.forEach((t) => t && texts.push(String(t)));
  };

  const extractChannelArray = (node, preferredKeys = ['core', 'confirmed', 'candidates', 'items', 'all']) => {
    if (Array.isArray(node)) return node;
    if (node && typeof node === 'object') {
      for (const k of preferredKeys) {
        if (Array.isArray(node[k]) && node[k].length > 0) return node[k];
      }
      for (const k of preferredKeys) {
        if (Array.isArray(node[k])) return node[k];
      }
    }
    return [];
  };

  const scanPools = [
    extractChannelArray(threeChannelScan?.channels?.launch, ['core', 'items', 'all']),
    extractChannelArray(threeChannelScan?.launch, ['core', 'items', 'all']),
    threeChannelScan?.launchPool,
    threeChannelScan?.core,
    extractChannelArray(threeChannelScan?.channels?.independent, ['confirmed', 'items', 'all']),
    extractChannelArray(threeChannelScan?.independent, ['confirmed', 'items', 'all']),
    threeChannelScan?.independentPool,
    threeChannelScan?.candidates,
  ];
  for (const pool of scanPools) {
    if (Array.isArray(pool)) pool.forEach(pushStock);
  }

  const thb = packet?.trendHighBoardsSummary;
  if (thb && thb.available !== false) {
    for (const bucket of [thb.bucketA, thb.bucketB, thb.bucketC]) {
      if (Array.isArray(bucket)) bucket.forEach(pushStock);
    }
  }

  return texts;
}

function extractSectorPctMap(threeChannelScan, packet) {
  const map = new Map();
  const add = (name, pct) => {
    const k = normalizeNameToken(name);
    const p = numOrNull(pct);
    if (k && p !== null && !map.has(k)) map.set(k, p);
  };
  const sqm = threeChannelScan?.sectorQuoteMap;
  if (sqm instanceof Map) {
    for (const [k, v] of sqm.entries()) add(k, typeof v === 'object' ? (v?.pct ?? v?.sectorPct ?? v?.zdf) : v);
  } else if (sqm && typeof sqm === 'object') {
    for (const [k, v] of Object.entries(sqm)) add(k, typeof v === 'object' ? (v?.pct ?? v?.sectorPct ?? v?.zdf) : v);
  }
  for (const list of [
    threeChannelScan?.sectorQuotes,
    packet?.industryFlows?.industries,
    packet?.industryFlows?.sectors,
    packet?.industryFlows?.items,
    packet?.industryFlows?.topLosers,
    packet?.industryFlows?.topGainers,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (s && typeof s === 'object') {
        add(s.name || s.industry || s.sector || s.boardName, s.pct ?? s.sectorPct ?? s.changePct ?? s.zdf ?? s.f3);
      }
    }
  }
  return map;
}

function lookupSectorPct(map, themeName) {
  const key = normalizeNameToken(themeName);
  if (!key) return null;
  if (map.has(key)) return map.get(key);
  for (const [k, v] of map.entries()) {
    if (k.includes(key) || key.includes(k)) return v;
  }
  return null;
}

function buildTemperatureSensitivityBand(temperature) {
  if (!temperature || typeof temperature !== 'object') return null;
  if (temperature.sensitivityBand && typeof temperature.sensitivityBand === 'object') {
    return temperature.sensitivityBand;
  }
  const hasProxyBreadth = Boolean(
    temperature.basis === 'price_proxy' ||
      temperature.breadthBasis === 'price_proxy' ||
      temperature.breadth?.basis === 'price_proxy' ||
      temperature.components?.B?.basis === 'price_proxy' ||
      temperature.components?.breadth?.basis === 'price_proxy'
  );
  const compP = numOrNull(temperature.P ?? temperature.components?.P?.score ?? temperature.components?.price?.score);
  const compB = numOrNull(temperature.B ?? temperature.components?.B?.score ?? temperature.components?.breadth?.score);
  const compF = numOrNull(temperature.F ?? temperature.components?.F?.score ?? temperature.components?.flow?.score);
  const baseT = numOrNull(temperature.T ?? temperature.score ?? temperature.temperatureT);
  const hasMissingComp = (compP === null || compB === null || compF === null) && (compP !== null || compB !== null || compF !== null);

  if (!hasProxyBreadth && !hasMissingComp && !Array.isArray(temperature.dimensions)) {
    return null;
  }

  if (Array.isArray(temperature.dimensions) && temperature.dimensions.length > 0) {
    return computeScoreSensitivityBand({
      dimensions: temperature.dimensions,
      thresholds: temperature.thresholds || DEFAULT_TEMPERATURE_THRESHOLDS,
      currentTier: temperature.tierLabel || temperature.regimeLabel || temperature.tier,
      baseScore: baseT,
    });
  }

  const dims = [
    { id: 'P', label: '趋势动量(P)', weight: 0.45, score: compP, missing: compP === null },
    {
      id: 'B',
      label: '市场广度(B)',
      weight: 0.35,
      score: compB,
      missing: compB === null,
      degraded: hasProxyBreadth,
      status: compB === null ? 'missing' : hasProxyBreadth ? 'price_proxy' : 'ok',
      lowBound: compB === null ? 10 : Math.max(0, compB - 20),
      highBound: compB === null ? 90 : Math.min(100, compB + 20),
    },
    { id: 'F', label: '资金上攻占比(F)', weight: 0.2, score: compF, missing: compF === null },
  ];

  return computeScoreSensitivityBand({
    dimensions: dims,
    thresholds: temperature.thresholds || DEFAULT_TEMPERATURE_THRESHOLDS,
    currentTier: temperature.tierLabel || temperature.regimeLabel || temperature.tier,
    baseScore: baseT,
  });
}

function inspectFrozenMaturitiesForRejectOutperformance(frozenMaturities) {
  if (!frozenMaturities) return null;

  // Support both array of batch maturity objects and an aggregate summary object
  const batches = Array.isArray(frozenMaturities)
    ? frozenMaturities.slice(-5)
    : Array.isArray(frozenMaturities.batches)
    ? frozenMaturities.batches.slice(-5)
    : Array.isArray(frozenMaturities.recentBatches)
    ? frozenMaturities.recentBatches.slice(-5)
    : null;

  const extractHorizonStats = (obj, horizonKey) => {
    if (!obj || typeof obj !== 'object') return null;
    const hMap = obj.horizons || obj.byHorizon || obj.maturityByHorizon || null;
    const hObj = hMap
      ? hMap[horizonKey] || hMap[`T+${horizonKey}`] || hMap[`t${horizonKey}`] || hMap[String(horizonKey)]
      : obj.horizon === Number(horizonKey)
      ? obj
      : null;
    const tb = hObj?.tierBreakdown || obj.tierBreakdown || null;
    const reject = tb?.reject || tb?.REJECT || null;
    const core = tb?.core || tb?.CORE || tb?.launch || null;
    const rejectMed = numOrNull(reject?.medianReturnPct ?? reject?.medianPct ?? reject?.median);
    const coreMed = numOrNull(core?.medianReturnPct ?? core?.medianPct ?? core?.median);
    const explicitSpread = numOrNull(
      hObj?.vetoRuleAudit?.rejectMinusCoreMedianPct ??
        obj.vetoRuleAudit?.rejectMinusCoreMedianPct ??
        hObj?.rejectMinusCoreMedianPct
    );
    const rejectN = numOrNull(reject?.n ?? reject?.count);
    const coreN = numOrNull(core?.n ?? core?.count);
    const spread =
      rejectMed !== null && coreMed !== null
        ? round2(rejectMed - coreMed)
        : explicitSpread !== null
        ? round2(explicitSpread)
        : null;
    if (spread === null) return null;
    return {
      horizon: Number(horizonKey),
      rejectMed,
      coreMed,
      spread,
      rejectN,
      coreN,
      guard: hObj?.resultingGuard || obj.resultingGuard || null,
      tradeDays: numOrNull(obj.distinctTradeDays ?? obj.tradeDays ?? hObj?.distinctTradeDays ?? hObj?.tradeDays),
    };
  };

  if (batches && batches.length > 0) {
    const tradeDaySet = new Set();
    for (const b of batches) {
      const d = String(b?.asOfDate || b?.snapshotDate || b?.tradeDate || b?.date || '').slice(0, 10);
      if (d) tradeDaySet.add(d);
    }

    const horizonFindings = [];
    let totalRejectN = 0;
    let totalCoreN = 0;
    let anyExplicitSmallSample = false;

    for (const h of [1, 5]) {
      const rMeds = [];
      const cMeds = [];
      const spreads = [];
      let rN = 0;
      let cN = 0;
      for (const b of batches) {
        const st = extractHorizonStats(b, h);
        if (!st) continue;
        if (st.rejectMed !== null) rMeds.push(st.rejectMed);
        if (st.coreMed !== null) cMeds.push(st.coreMed);
        spreads.push(st.spread);
        if (st.rejectN !== null) rN += st.rejectN;
        if (st.coreN !== null) cN += st.coreN;
        if (st.guard?.smallSample) anyExplicitSmallSample = true;
      }
      if (spreads.length > 0) {
        const medReject = median(rMeds);
        const medCore = median(cMeds);
        const medSpread =
          medReject !== null && medCore !== null ? round2(medReject - medCore) : round2(median(spreads));
        totalRejectN = Math.max(totalRejectN, rN);
        totalCoreN = Math.max(totalCoreN, cN);
        if (medSpread > 0) {
          horizonFindings.push({
            horizon: h,
            rejectMedianPct: round2(medReject),
            coreMedianPct: round2(medCore),
            spreadPct: medSpread,
            rejectN: rN,
            coreN: cN,
          });
        }
      }
    }

    const tradeDays = tradeDaySet.size || batches.length;
    const minSampleN =
      totalRejectN > 0 && totalCoreN > 0
        ? Math.min(totalRejectN, totalCoreN)
        : Math.max(totalRejectN, totalCoreN) || null;
    const smallSample = Boolean(
      anyExplicitSmallSample ||
        minSampleN === null ||
        minSampleN < RESULTING_MIN_SAMPLES ||
        tradeDays < RESULTING_MIN_TRADE_DAYS
    );
    return {
      outperforms: horizonFindings.length > 0,
      horizonFindings,
      sampleCount: minSampleN,
      rejectSampleCount: totalRejectN || null,
      coreSampleCount: totalCoreN || null,
      tradeDays,
      smallSample,
    };
  }

  // Single aggregated object case
  const horizonFindings = [];
  let minSampleN = null;
  let tradeDays = numOrNull(
    frozenMaturities.distinctSignalDays ??
      frozenMaturities.distinctTradeDays ??
      frozenMaturities.tradeDays ??
      frozenMaturities.resultingGuard?.observedTradeDays ??
      frozenMaturities.resultingGuard?.tradeDays ??
      frozenMaturities.batchCount
  );
  let explicitSmallSample = Boolean(frozenMaturities.resultingGuard?.smallSample);
  const guardCoreN = numOrNull(frozenMaturities.resultingGuard?.coreSamples);
  const guardRejectN = numOrNull(frozenMaturities.resultingGuard?.rejectSamples);
  if (guardCoreN !== null && guardRejectN !== null) {
    minSampleN = Math.min(guardCoreN, guardRejectN);
  }

  for (const h of [1, 5]) {
    const st = extractHorizonStats(frozenMaturities, h);
    if (!st) continue;
    const candN =
      st.rejectN !== null && st.coreN !== null
        ? Math.min(st.rejectN, st.coreN)
        : st.rejectN ?? st.coreN;
    if (candN !== null && (minSampleN === null || candN < minSampleN)) minSampleN = candN;
    if (st.tradeDays !== null && tradeDays === null) tradeDays = st.tradeDays;
    if (st.guard?.smallSample) explicitSmallSample = true;
    if (st.spread > 0) {
      horizonFindings.push({
        horizon: h,
        rejectMedianPct: st.rejectMed,
        coreMedianPct: st.coreMed,
        spreadPct: st.spread,
        rejectN: st.rejectN,
        coreN: st.coreN,
      });
    }
  }

  // Fallback if caller passed flat tierBreakdown without explicit horizon key
  if (horizonFindings.length === 0 && frozenMaturities.tierBreakdown) {
    const st = extractHorizonStats({ horizon: 5, ...frozenMaturities }, 5);
    if (st) {
      const candN =
        st.rejectN !== null && st.coreN !== null
          ? Math.min(st.rejectN, st.coreN)
          : st.rejectN ?? st.coreN;
      if (candN !== null) minSampleN = candN;
      if (st.spread > 0) {
        horizonFindings.push({
          horizon: numOrNull(frozenMaturities.horizon) || 5,
          rejectMedianPct: st.rejectMed,
          coreMedianPct: st.coreMed,
          spreadPct: st.spread,
          rejectN: st.rejectN,
          coreN: st.coreN,
        });
      }
    }
  }

  const smallSample = Boolean(
    explicitSmallSample ||
      minSampleN === null ||
      minSampleN < RESULTING_MIN_SAMPLES ||
      tradeDays === null ||
      tradeDays < RESULTING_MIN_TRADE_DAYS
  );

  return {
    outperforms: horizonFindings.length > 0,
    horizonFindings,
    sampleCount: minSampleN,
    tradeDays,
    smallSample,
  };
}

/**
 * 纯确定性 6 类矛盾扫描主入口（零 LLM 调用）
 */
function runContradictionAudit({
  packet = null,
  temperature = null,
  bottomDiagnostics = null,
  threeChannelScan = null,
  frozenMaturities = null,
  asOfDate = null,
} = {}) {
  const effectiveDate =
    asOfDate ||
    packet?.actualTradeDate ||
    threeChannelScan?.asOfDate ||
    bottomDiagnostics?.asOfDate ||
    temperature?.asOfDate ||
    new Date().toISOString().slice(0, 10);

  const items = [];
  let seq = 0;
  const pushItem = ({
    type,
    severity,
    title,
    evidence,
    guidance,
    metrics = {},
    smallSampleGuard = false,
    resultingNote = null,
  }) => {
    seq += 1;
    items.push({
      id: `contra_${type}_${seq}`,
      type,
      severity,
      title,
      evidence,
      guidance,
      metrics,
      requiresResponse: severity === 'high' || severity === 'medium',
      smallSampleGuard: Boolean(smallSampleGuard),
      resultingNote: resultingNote || null,
    });
  };

  // -------------------------------------------------------------------------
  // 1. sector_strong_no_stock: 涨幅 Top5 板块但在三通道核心池与趋势高标 0 席
  // -------------------------------------------------------------------------
  const topSectors = extractTopSectors(threeChannelScan, packet);
  const hasStockUniverseToCompare = Boolean(threeChannelScan || packet?.trendHighBoardsSummary?.available);
  if (topSectors.length > 0 && hasStockUniverseToCompare) {
    const actionableTexts = collectActionableStockThemes(threeChannelScan, packet);
    const unseated = topSectors.filter((sec) => !sectorMatchesTheme(sec.name, actionableTexts));
    if (unseated.length > 0) {
      const desc = unseated
        .map((s) => (s.pct !== null ? `${s.name}(+${s.pct.toFixed(2)}%)` : s.name))
        .join('、');
      pushItem({
        type: CONTRADICTION_TYPES.SECTOR_STRONG_NO_STOCK,
        severity: 'medium',
        title: `涨幅靠前板块但在核心/高标池 0 席（${unseated.length}/${topSectors.length}）`,
        evidence: `当日涨幅 Top5 板块中，${desc} 在三通道启动/独立核心池及趋势高标中均占 0 席。`,
        guidance: '板块涨幅 ≠ 个股有买点，禁止追无买点跟风。',
        metrics: {
          topSectorCount: topSectors.length,
          unseatedCount: unseated.length,
          unseatedSectors: unseated,
        },
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. theme_zt_sector_down: 某题材涨停 >= 3 家但对应板块指数 <= -1.5%
  // -------------------------------------------------------------------------
  const sectorPctMap = extractSectorPctMap(threeChannelScan, packet);
  const divergentThemes = [];
  const seenThemeNorm = new Set();

  const inspectThemeRow = (row) => {
    if (!row || typeof row !== 'object') return;
    const name = String(row.theme || row.label || row.industry || row.name || row.key || row.boardName || '').trim();
    const norm = normalizeNameToken(name);
    if (!name || !norm || seenThemeNorm.has(norm)) return;
    const ztCount = numOrNull(row.ztCount ?? row.count);
    if (ztCount === null || ztCount < 3) return;
    const rawSectorPct = numOrNull(row.sectorPct ?? row.indexPct ?? row.boardPct);
    const sectorPct = rawSectorPct !== null ? rawSectorPct : lookupSectorPct(sectorPctMap, name);
    const chainStatus = String(row.chainStatus || '').toLowerCase();
    if ((sectorPct !== null && sectorPct <= -1.5) || chainStatus === 'divergent_demoted' || chainStatus === 'collapsed_excluded') {
      seenThemeNorm.add(norm);
      divergentThemes.push({
        theme: name,
        ztCount,
        sectorPct,
        chainStatus: chainStatus || 'divergent_demoted',
      });
    }
  };

  for (const list of [
    threeChannelScan?.themeDivergence,
    threeChannelScan?.themes,
    Array.isArray(threeChannelScan?.chainDivergence)
      ? threeChannelScan.chainDivergence
      : threeChannelScan?.chainDivergence?.items,
    threeChannelScan?.themeGroups,
    packet?.limitPools?.clustersGe3,
  ]) {
    if (Array.isArray(list)) list.forEach(inspectThemeRow);
  }

  if (divergentThemes.length > 0) {
    const desc = divergentThemes
      .map((t) => `${t.theme}(涨停${t.ztCount}家，板块${t.sectorPct !== null ? `${t.sectorPct.toFixed(2)}%` : t.chainStatus})`)
      .join('；');
    pushItem({
      type: CONTRADICTION_TYPES.THEME_ZT_SECTOR_DOWN,
      severity: 'high',
      title: `涨停集群与板块指数严重背离（${divergentThemes.length} 条链）`,
      evidence: `${desc} — 个股涨停家数 ≥ 3 但板块指数明显走弱（≤ -1.5% 或已触发链内降权/崩塌）。`,
      guidance: '链内严重分歧，警惕逆势首板诱多，严禁将分歧链误判为主线。',
      metrics: { themes: divergentThemes },
    });
  }

  // -------------------------------------------------------------------------
  // 3. ambush_without_resonance: 蓄势分高 (>= 0.75) 但所在题材当日涨停 < 3 家
  // -------------------------------------------------------------------------
  const themeZtLookup = new Map();
  const registerThemeZt = (name, cnt) => {
    const k = normalizeNameToken(name);
    const n = numOrNull(cnt);
    if (k && n !== null) themeZtLookup.set(k, Math.max(themeZtLookup.get(k) || 0, n));
  };
  for (const list of [
    threeChannelScan?.themeDivergence,
    threeChannelScan?.themes,
    Array.isArray(threeChannelScan?.chainDivergence)
      ? threeChannelScan.chainDivergence
      : threeChannelScan?.chainDivergence?.items,
    packet?.limitPools?.clustersGe3,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const r of list) {
      if (r && typeof r === 'object') {
        registerThemeZt(r.theme || r.label || r.industry || r.name || r.key, r.ztCount ?? r.count);
      }
    }
  }

  const ambushList =
    (Array.isArray(threeChannelScan?.channels?.ambush) && threeChannelScan.channels.ambush) ||
    (Array.isArray(threeChannelScan?.channels?.ambush?.candidates) && threeChannelScan.channels.ambush.candidates) ||
    (Array.isArray(threeChannelScan?.channels?.ambush?.items) && threeChannelScan.channels.ambush.items) ||
    (Array.isArray(threeChannelScan?.ambush) && threeChannelScan.ambush) ||
    (Array.isArray(threeChannelScan?.ambush?.candidates) && threeChannelScan.ambush.candidates) ||
    (Array.isArray(threeChannelScan?.ambushPool) && threeChannelScan.ambushPool) ||
    (Array.isArray(threeChannelScan?.candidates)
      ? threeChannelScan.candidates.filter((c) => c && (c.channel === 'ambush' || c.tier === 'ambush'))
      : []);

  const isolatedAmbush = [];
  for (const c of ambushList) {
    if (!c || typeof c !== 'object') continue;
    const rawScore = numOrNull(c.score ?? c.compositeScore ?? c.ambushScore);
    if (rawScore === null) continue;
    const normScore = rawScore > 1.5 ? rawScore / 100 : rawScore;
    if (normScore < 0.75) continue;
    const theme = String(c.theme || c.industry || c.sector || '未归类题材').trim();
    const explicitZt = numOrNull(c.themeZtCount ?? c.ztCount);
    const themeZtCount =
      explicitZt !== null ? explicitZt : (themeZtLookup.get(normalizeNameToken(theme)) ?? 0);
    if (themeZtCount < 3) {
      isolatedAmbush.push({
        code: c.code || '',
        name: c.name || c.code || '',
        score: round2(normScore),
        theme,
        themeZtCount,
      });
    }
  }

  if (isolatedAmbush.length > 0) {
    const sampleStr = isolatedAmbush
      .slice(0, 4)
      .map((s) => `${s.name}(${s.code}，蓄势分${s.score}，${s.theme}涨停${s.themeZtCount}家)`)
      .join('；');
    pushItem({
      type: CONTRADICTION_TYPES.AMBUSH_WITHOUT_RESONANCE,
      severity: 'medium',
      title: `高分蓄势标的缺乏板块涨停共振（${isolatedAmbush.length} 只）`,
      evidence: `${sampleStr} — 形态蓄势分 ≥ 0.75 但对应题材当日涨停家数 < 3 家。`,
      guidance: '仅属左侧埋伏，未触发不构成买入理由，严格保持 0% 配额等待放量或题材共振触发。',
      metrics: { count: isolatedAmbush.length, stocks: isolatedAmbush.slice(0, 8) },
    });
  }

  // -------------------------------------------------------------------------
  // 4. height_breadth_split: 连板高度 >= 4 或涨停翻倍，但红盘率 < 35% / 炸板率 >= 30% / 首板占比 >= 85%
  // -------------------------------------------------------------------------
  const lp = packet?.limitPools?.ok ? packet.limitPools : null;
  const ctx = threeChannelScan?.marketContext || {};
  const maxBoard = numOrNull(lp?.maxBoard ?? ctx.maxBoard);
  const ztCount = numOrNull(lp?.ztCount ?? ctx.ztCount);
  const prevZtCount = numOrNull(
    lp?.prevZtCount ?? packet?.prevPoolContinuation?.prevZtCount ?? ctx.prevZtCount
  );
  const lianbanCount = numOrNull(lp?.lianbanCount ?? ctx.lianbanCount);
  const zbCount = numOrNull(lp?.zbCount ?? ctx.zbCount);
  const breadth = packet?.marketSummary?.breadth;
  const redRatePct = numOrNull(
    (breadth && breadth.ok !== false ? breadth.redRatePct : null) ?? ctx.redRatePct
  );
  let burstRatePct = numOrNull(lp?.burstRatePct ?? ctx.burstRatePct);
  if (burstRatePct === null && ztCount !== null && zbCount !== null && ztCount + zbCount > 0) {
    burstRatePct = round1((zbCount / (ztCount + zbCount)) * 100);
  }
  const firstBoardRatio =
    ztCount !== null && ztCount > 0 && lianbanCount !== null
      ? Number(((ztCount - lianbanCount) / ztCount).toFixed(3))
      : numOrNull(ctx.firstBoardRatio);

  const heightSurge = Boolean(
    (maxBoard !== null && maxBoard >= 4) ||
      (ztCount !== null && prevZtCount !== null && prevZtCount > 0 && ztCount >= prevZtCount * 2)
  );
  const splitReasons = [];
  if (redRatePct !== null && redRatePct < 35) {
    splitReasons.push(`全市场红盘率仅 ${redRatePct}% (< 35%)`);
  }
  if (burstRatePct !== null && burstRatePct >= 30) {
    splitReasons.push(`炸板率高达 ${burstRatePct}% (≥ 30%)`);
  }
  if (firstBoardRatio !== null && firstBoardRatio >= 0.85 && (ztCount === null || ztCount >= 10)) {
    splitReasons.push(`首板占比 ${(firstBoardRatio * 100).toFixed(1)}% (≥ 85%，梯队缺乏接力厚度)`);
  }

  if (heightSurge && splitReasons.length > 0) {
    const heightParts = [];
    if (maxBoard !== null && maxBoard >= 4) heightParts.push(`最高连板 ${maxBoard} 板`);
    if (ztCount !== null && prevZtCount !== null && prevZtCount > 0 && ztCount >= prevZtCount * 2) {
      heightParts.push(`涨停家数较前日翻倍（${prevZtCount} → ${ztCount} 家）`);
    }
    pushItem({
      type: CONTRADICTION_TYPES.HEIGHT_BREADTH_SPLIT,
      severity: 'high',
      title: '空间高度/涨停脉冲与全市场广度质量割裂',
      evidence: `局部高标强势（${heightParts.join('，')}），但底层盘面出现${splitReasons.join('、')}。`,
      guidance: '普涨修复或极度抱团割裂，非全面主升；严格区分核心辨识度与后排跟风，新开仓严防退潮回撤。',
      metrics: {
        maxBoard,
        ztCount,
        prevZtCount,
        lianbanCount,
        redRatePct,
        burstRatePct,
        firstBoardRatio,
        splitReasons,
      },
    });
  }

  // -------------------------------------------------------------------------
  // 5. missing_input_tier_cross: 温度页或底部诊断卡缺口敏感性区间跨档
  // -------------------------------------------------------------------------
  let bottomBand = null;
  if (bottomDiagnostics && typeof bottomDiagnostics === 'object') {
    if (bottomDiagnostics.sensitivityBand && typeof bottomDiagnostics.sensitivityBand === 'object') {
      bottomBand = bottomDiagnostics.sensitivityBand;
    } else if (Array.isArray(bottomDiagnostics.dimensions)) {
      bottomBand = computeScoreSensitivityBand({
        dimensions: bottomDiagnostics.dimensions,
        thresholds: bottomDiagnostics.thresholds || DEFAULT_BOTTOM_THRESHOLDS,
        currentTier: bottomDiagnostics.tierLabel || bottomDiagnostics.tier,
        baseScore: bottomDiagnostics.soilScore,
      });
    }
  }
  const tempBand = buildTemperatureSensitivityBand(temperature);

  for (const entry of [
    { source: '低温底部诊断卡', band: bottomBand },
    { source: '市场温度计', band: tempBand },
  ]) {
    if (entry.band && entry.band.crossesTier === true) {
      pushItem({
        type: CONTRADICTION_TYPES.MISSING_INPUT_TIER_CROSS,
        severity: 'high',
        title: `${entry.source}缺失项敏感区间跨越档位边界`,
        evidence: entry.band.summary || `${entry.source}缺口敏感区间 [${entry.band.minScore} ~ ${entry.band.maxScore}] 跨越档位阈值。`,
        guidance: '缺失项极端值可能改变档位，决策从严（按保守下沿口径约束仓位与操作）。',
        metrics: {
          source: entry.source,
          baseScore: entry.band.baseScore,
          minScore: entry.band.minScore,
          maxScore: entry.band.maxScore,
          missingDims: entry.band.missingDims,
          tierAtMin: entry.band.tierAtMin,
          tierAtMax: entry.band.tierAtMax,
        },
      });
    }
  }

  // -------------------------------------------------------------------------
  // 6. reject_outperforms_core: 近 5 期冻结台账 REJECT 中位数高于核心池 + Resulting 防护
  // -------------------------------------------------------------------------
  const vetoInspect = inspectFrozenMaturitiesForRejectOutperformance(frozenMaturities);
  const resultingGuard = {
    triggered: Boolean(vetoInspect && vetoInspect.smallSample),
    sampleCount: vetoInspect?.sampleCount ?? null,
    tradeDays: vetoInspect?.tradeDays ?? null,
    minSamples: RESULTING_MIN_SAMPLES,
    minTradeDays: RESULTING_MIN_TRADE_DAYS,
    note:
      vetoInspect && vetoInspect.smallSample
        ? `样本不足（有效样本 n=${vetoInspect.sampleCount ?? '未知'} < ${RESULTING_MIN_SAMPLES} 或独立交易日 ${vetoInspect.tradeDays ?? '未知'} < ${RESULTING_MIN_TRADE_DAYS} 天），受 Resulting 防护约束，仅作复核线索，禁止据此修改过滤规则。`
        : null,
  };

  if (vetoInspect && vetoInspect.outperforms) {
    const hDesc = vetoInspect.horizonFindings
      .map(
        (h) =>
          `T+${h.horizon}：REJECT 中位数 ${h.rejectMedianPct != null ? `${h.rejectMedianPct}%` : '—'} vs 核心池 ${h.coreMedianPct != null ? `${h.coreMedianPct}%` : '—'}（差值 +${h.spreadPct}%）`
      )
      .join('；');
    pushItem({
      type: CONTRADICTION_TYPES.REJECT_OUTPERFORMS_CORE,
      severity: vetoInspect.smallSample ? 'medium' : 'high',
      title: vetoInspect.smallSample
        ? '潜在规则误杀线索（受 Resulting 小样本防护约束）'
        : '规则 REJECT 池近期到期收益跑赢核心池（规则误杀预警）',
      evidence: `最近到期冻结台账中，${hDesc}（有效样本 n=${vetoInspect.sampleCount ?? '未知'}，独立交易日 ${vetoInspect.tradeDays ?? '未知'} 天）。`,
      guidance: vetoInspect.smallSample
        ? '仅登记为潜在规则误杀线索；因样本量不足受 Resulting 防护约束，严禁据此盲目放宽或修改一票否决规则。'
        : '已满足大样本统计门槛（n≥20 且 ≥5 独立交易日），建议专项复核各 Veto 规则的误杀分布后再决策是否迭代。',
      metrics: {
        horizonFindings: vetoInspect.horizonFindings,
        sampleCount: vetoInspect.sampleCount,
        tradeDays: vetoInspect.tradeDays,
      },
      smallSampleGuard: vetoInspect.smallSample,
      resultingNote: resultingGuard.note,
    });
  }

  const highCount = items.filter((x) => x.severity === 'high').length;
  const mediumCount = items.filter((x) => x.severity === 'medium').length;
  const lowCount = items.filter((x) => x.severity === 'low').length;

  const summary =
    items.length === 0
      ? `确定性反证扫描完成（${effectiveDate}）：未检出 6 类显著数据矛盾。`
      : `确定性反证扫描检出 ${items.length} 条矛盾（高危 ${highCount} / 中危 ${mediumCount}）：${items
          .map((x) => x.title)
          .join('；')}`;

  return {
    ok: true,
    asOfDate: effectiveDate,
    generatedAt: new Date().toISOString(),
    deterministic: true,
    llmUsed: false,
    totalCount: items.length,
    highCount,
    mediumCount,
    lowCount,
    items,
    sensitivityBands: {
      temperature: tempBand,
      bottomDiagnostics: bottomBand,
    },
    resultingGuard,
    summary,
  };
}

/**
 * 单标的确定性技术/催化硬反证提取（供 ai-judgment.cjs 注入 bear 与 chief 角色上下文）
 */
function extractStockVetoContradictions(researchPacket = null, meta = {}) {
  const items = [];
  const seen = new Set();
  const add = (id, severity, category, title, evidence, guidance) => {
    if (seen.has(id)) return;
    seen.add(id);
    items.push({ id, severity, category, title, evidence, guidance, requiresResponse: true });
  };

  // 1. 显式传入的三通道否决原因 / 外部反证
  const candidate = meta?.threeChannelCandidate && typeof meta.threeChannelCandidate === 'object'
    ? meta.threeChannelCandidate
    : null;
  const rawVetos = [
    ...(Array.isArray(meta?.vetoReasons) ? meta.vetoReasons : []),
    ...(Array.isArray(candidate?.vetoReasons) ? candidate.vetoReasons : []),
  ];
  const vetoLabelMap = {
    below_ma60: ['跌破 MA60 生命线', '收盘处于 MA60 之下，中期趋势尚未扭转', '除非存在底部爆量收复在即且仓位从严，否则严控右侧追涨'],
    ma20_overextended: ['MA20 乖离率过高', '股价大幅偏离 20 日均线，短期超买乖离触及风控上限', '新开仓严禁追高，须等待回踩结构防守位'],
    one_word_untradable: ['一字板不可交易', '涨停封死且极低换手，流动性不可参与', '排除次日无脑排板幻想，须防范开板放量分歧'],
    low_liquidity: ['流动性不足', '20 日均额或换手低于流通市值分档门槛', '大资金进出滑点过高，存在流动性折价风险'],
    copycat_noise: ['跟风杂毛属性', '非主线龙头/中军且缺乏产业认知库背书', '退潮时最易率先补跌，严禁以核心逻辑自我安慰'],
    anomaly_redline: ['触发严重异动/监管红线', '临近或触发交易所严重异动监控红线', '存在停牌核查或监管降温风险，风控优先'],
  };

  for (const v of rawVetos) {
    const key = typeof v === 'string' ? v.trim() : String(v?.code || v?.rule || v?.id || '').trim();
    const detail = typeof v === 'object' && v?.detail ? String(v.detail) : '';
    if (!key) continue;
    const mapped = vetoLabelMap[key];
    add(
      `veto_${key}`,
      'high',
      'technical_veto',
      mapped ? `三通道一票否决：${mapped[0]}` : `三通道一票否决：${key}`,
      detail || (mapped ? mapped[1] : `标的触发规则一票否决项 ${key}`),
      mapped ? mapped[2] : 'chief 终审必须在 bearArgs / tradingStructure 中正面回应该硬否决项。'
    );
  }

  if (Array.isArray(meta?.contradictions)) {
    meta.contradictions.forEach((c, idx) => {
      if (!c) return;
      if (typeof c === 'string') {
        add(`ext_contra_${idx + 1}`, 'high', 'external', '外部确定性反证', c, '必须逐条正面回应，不可忽略。');
      } else if (typeof c === 'object') {
        add(
          String(c.id || `ext_contra_${idx + 1}`),
          c.severity || 'high',
          c.category || c.type || 'external',
          String(c.title || '确定性反证'),
          String(c.evidence || c.detail || ''),
          String(c.guidance || '必须正面回应并给出证伪边界。')
        );
      }
    });
  }

  // 2. 催化实证状态（通道③两段式闸门）
  const catalystStatus = String(meta?.catalystStatus || candidate?.catalystStatus || '').toLowerCase();
  if (catalystStatus === 'rumor_pending') {
    add(
      'catalyst_rumor_pending',
      'high',
      'catalyst_gate',
      '催化未获交易所公告实证（rumor_pending）',
      '近 10 日交易所公告未命中硬催化白名单，当前上涨催化可能仅为市场传闻或预期博弈。',
      '严禁将未实证传闻当作 A 级事实；须在结论与缺口中明示待公告验证，未确认前维持观察档。'
    );
  }

  // 3. 从 researchPacket.snapshot 自动提取确定性技术面/口径反证
  const snap = researchPacket?.snapshot;
  if (snap && snap.ok !== false) {
    const close = numOrNull(snap.close ?? snap.price);
    const ma60 = numOrNull(snap.ma60);
    const ma20 = numOrNull(snap.ma20);
    const ma5BiasPct = numOrNull(snap.ma5BiasPct);
    const code = String(researchPacket?.target?.code || snap.code || '');
    const is20cm = /^(?:300|301|688|689)/.test(code);
    const ma20BiasLimit = is20cm ? 40 : 30;
    const ma20BiasPct =
      numOrNull(snap.ma20BiasPct) ??
      (close !== null && ma20 !== null && ma20 > 0 ? round2(((close - ma20) / ma20) * 100) : null);

    if (close !== null && ma60 !== null && close < ma60) {
      add(
        'veto_below_ma60',
        'high',
        'technical_veto',
        '收盘价位于 MA60 之下（中期趋势弱势反证）',
        `现价 ${close} 低于 MA60（${ma60}），中期均线构成上方压制。`,
        '须正面说明当前属于左侧反转试错还是下跌中继，并给出明确失效边界。'
      );
    }
    if (ma20BiasPct !== null && ma20BiasPct > ma20BiasLimit) {
      add(
        'veto_ma20_overextended',
        'high',
        'technical_veto',
        `MA20 正乖离超限（+${ma20BiasPct}% > ${ma20BiasLimit}%）`,
        `股价相对 MA20 偏离度达 +${ma20BiasPct}%，超过${is20cm ? '20cm' : '主板'}乖离风控红线 ${ma20BiasLimit}%。`,
        '新开仓严禁追高；已有持仓须以移动防守线跟踪，不可忽略短期均值回归风险。'
      );
    } else if (ma5BiasPct !== null && ma5BiasPct >= 12) {
      add(
        'warn_ma5_overheated',
        'medium',
        'technical_caution',
        `MA5 短期正乖离偏高（+${ma5BiasPct}%）`,
        `现价偏离 MA5 达 +${ma5BiasPct}%，短期情绪加速明显。`,
        '严格执行双轨拆治：已有持仓沿移动防守位观察，新开仓等待分歧回踩。'
      );
    }
    if (snap.capUnitAudit?.unitStatus === 'degraded_unverified') {
      add(
        'cap_unit_degraded',
        'medium',
        'data_integrity',
        '市值单位反算未通过（市值字段已降级置空）',
        `行情源 ${snap.capUnitAudit.sourceTag || 'unknown'} 市值单位校验失败（${snap.capUnitAudit.degradedReason || 'degraded_unverified'}），已主动置空防 1e4 倍失真。`,
        '严禁凭记忆编造总市值或估值倍数，应在缺口中标明市值待人工核验。'
      );
    }
  }

  // 4. 从 researchPacket.announcements 自动扫描近期负面/监管公告反证
  const anns = Array.isArray(researchPacket?.announcements) ? researchPacket.announcements : [];
  const riskAnns = anns
    .filter((a) => a && HARD_VETO_CATALYST_RISK_RE.test(`${a.title || ''} ${a.category || ''}`))
    .slice(0, 3);
  if (riskAnns.length > 0) {
    add(
      'announcement_risk_redline',
      'high',
      'catalyst_risk',
      `交易所近期存在负面/监管类公告（${riskAnns.length} 条）`,
      riskAnns.map((a) => `[${a.date || '近期'}] ${a.title}`).join('；'),
      '必须逐条核验减持/问询/预亏/监管函对逻辑的实质冲击，严禁单边报喜不报忧。'
    );
  }

  // 若显式要求独立催化核查且公告列表非空但无任何硬催化白名单命中
  if (
    !seen.has('catalyst_rumor_pending') &&
    String(meta?.channel || candidate?.channel || '').toLowerCase() === 'independent' &&
    anns.length > 0 &&
    !anns.some((a) => a && HARD_CATALYST_WHITELIST_RE.test(String(a.title || '')))
  ) {
    add(
      'catalyst_rumor_pending',
      'high',
      'catalyst_gate',
      '独立强度标的近期公告未命中硬催化白名单',
      `已扫描最近 ${anns.length} 条交易所公告，未命中业绩预增/中标合同/重组/回购/提价等确定性硬催化。`,
      '按两段式闸门约束保持 rumor_pending，终审须明确催化真实性待核。'
    );
  }

  const promptBlock = items.length
    ? items
        .map(
          (it, idx) =>
            `${idx + 1}. [${it.severity.toUpperCase()} · ${it.id}] ${it.title}\n   - 事实依据：${it.evidence}\n   - 约束要求：${it.guidance}`
        )
        .join('\n')
    : '';

  return {
    count: items.length,
    highCount: items.filter((x) => x.severity === 'high').length,
    items,
    promptBlock,
  };
}

/**
 * 校验 AI 草稿是否逐条覆盖全部 high / medium 确定性反证
 */
function evaluateContradictionResponseCoverage(contradictionAudit, rawResponses) {
  const required = (contradictionAudit?.items || []).filter(
    (it) => it && (it.severity === 'high' || it.severity === 'medium' || it.requiresResponse)
  );
  const responses = Array.isArray(rawResponses)
    ? rawResponses
        .filter((r) => r && typeof r === 'object')
        .map((r) => ({
          id: String(r.id || '').trim(),
          topic: String(r.topic || r.title || '').trim(),
          response: String(r.response || r.answer || '').trim(),
          actionImpact: String(r.actionImpact || r.impact || '').trim(),
        }))
        .filter((r) => r.id || r.topic || r.response)
    : [];

  const isSubstantive = (txt) => {
    const s = String(txt || '').trim();
    if (s.length < 4) return false;
    if (/^(无|略|暂无|待核|未知|n\/a|none|-+)$/i.test(s)) return false;
    return true;
  };

  const unaddressedItems = [];
  const addressedIds = [];

  for (const req of required) {
    const match = responses.find((r) => {
      if (!isSubstantive(r.response)) return false;
      if (r.id && r.id.toLowerCase() === req.id.toLowerCase()) return true;
      if (r.id && r.id.toLowerCase() === req.type.toLowerCase()) return true;
      if (r.topic && req.title && (r.topic.includes(req.type) || req.title.includes(r.topic) || r.topic.includes(req.title.slice(0, 6)))) {
        return true;
      }
      return false;
    });
    if (match) {
      addressedIds.push(req.id);
    } else {
      unaddressedItems.push({
        id: req.id,
        type: req.type,
        severity: req.severity,
        title: req.title,
        guidance: req.guidance,
      });
    }
  }

  return {
    totalRequired: required.length,
    addressedCount: addressedIds.length,
    unaddressedCount: unaddressedItems.length,
    addressedIds,
    unaddressedIds: unaddressedItems.map((x) => x.id),
    unaddressedItems,
    allAddressed: unaddressedItems.length === 0,
    responses,
  };
}

module.exports = {
  CONTRADICTION_TYPES,
  HARD_VETO_CATALYST_RISK_RE,
  HARD_CATALYST_WHITELIST_RE,
  RESULTING_MIN_SAMPLES,
  RESULTING_MIN_TRADE_DAYS,
  DEFAULT_BOTTOM_THRESHOLDS,
  DEFAULT_TEMPERATURE_THRESHOLDS,
  computeScoreSensitivityBand,
  runContradictionAudit,
  extractStockVetoContradictions,
  evaluateContradictionResponseCoverage,
};
