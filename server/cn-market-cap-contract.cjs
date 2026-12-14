'use strict';

/**
 * CN Market Cap Unit Contract (Direction 6 · 市值单位反算自检契约)
 *
 * Prevents silent 1e4x (万元 vs 亿元) or 1e8x (元 vs 亿元) market-cap drift across
 * EastMoney / Tencent / Sina multi-source fallbacks.
 *
 * Calibration dual dimensions:
 *   1. Anchor-stock implied share count back-calculation:
 *        impliedShares = (capYi * 1e8) / closePrice
 *        ratio = impliedShares / refShares ∈ [0.7, 1.4]
 *   2. A-share market-cap & implied share-count envelope:
 *        median total cap ∈ [30亿, 800亿], single-stock total cap ∈ [5亿, 40000亿]
 *        (Note: 40000 / 5 = 8000 < 10000, so yi / wan / yuan candidate intervals are strictly disjoint.)
 *
 * Fail-closed guarantee:
 *   If no candidate scale factor satisfies the contract, market-cap fields are set to `null`
 *   and `unitStatus: 'degraded_unverified'` is returned explicitly — never silently emitting 1e4x-wrong values.
 */

const { normalizeCnSymbolStrict } = require('./cn-volume-unit-contract.cjs');

// Reference share counts (in shares) for core A-share mega-cap anchors.
// The [0.7, 1.4] tolerance absorbs buybacks/convertibles/secondary listings while decisively rejecting 1e4x shifts.
const ANCHOR_REF_SHARES = Object.freeze({
  '600519': { name: '贵州茅台', totalShares: 12.56e8, floatShares: 12.56e8 },
  '601398': { name: '工商银行', totalShares: 3564.06e8, floatShares: 2696.12e8 },
  '000001': { name: '平安银行', totalShares: 194.06e8, floatShares: 194.06e8 },
  '300750': { name: '宁德时代', totalShares: 44.03e8, floatShares: 38.90e8 },
  '600036': { name: '招商银行', totalShares: 252.20e8, floatShares: 206.29e8 },
  '000858': { name: '五粮液', totalShares: 38.82e8, floatShares: 38.81e8 },
  '601318': { name: '中国平安', totalShares: 182.10e8, floatShares: 107.63e8 },
  '601857': { name: '中国石油', totalShares: 1830.21e8, floatShares: 1619.22e8 },
  '600900': { name: '长江电力', totalShares: 244.68e8, floatShares: 244.68e8 },
  '601288': { name: '农业银行', totalShares: 3499.83e8, floatShares: 3192.44e8 },
  '601988': { name: '中国银行', totalShares: 2943.88e8, floatShares: 2107.66e8 },
  '600000': { name: '浦发银行', totalShares: 293.52e8, floatShares: 293.52e8 },
  '000333': { name: '美的集团', totalShares: 76.60e8, floatShares: 68.60e8 },
  '600030': { name: '中信证券', totalShares: 148.21e8, floatShares: 121.87e8 },
  '000002': { name: '万科A', totalShares: 119.31e8, floatShares: 97.17e8 },
  '601939': { name: '建设银行', totalShares: 2500.11e8, floatShares: 95.94e8 },
  '600941': { name: '中国移动', totalShares: 215.20e8, floatShares: 9.03e8 },
  '600938': { name: '中国海油', totalShares: 475.30e8, floatShares: 29.90e8 },
  '600028': { name: '中国石化', totalShares: 1217.40e8, floatShares: 958.57e8 },
  '601088': { name: '中国神华', totalShares: 198.69e8, floatShares: 164.91e8 },
  '002594': { name: '比亚迪', totalShares: 29.09e8, floatShares: 11.62e8 },
  '601628': { name: '中国人寿', totalShares: 282.65e8, floatShares: 208.24e8 },
  '601658': { name: '邮储银行', totalShares: 991.61e8, floatShares: 793.04e8 },
  '601328': { name: '交通银行', totalShares: 742.63e8, floatShares: 392.51e8 },
  '601899': { name: '紫金矿业', totalShares: 265.78e8, floatShares: 205.89e8 },
});

const CANDIDATE_SCALES = Object.freeze([
  Object.freeze({ k: 1, status: 'verified_yi', unit: 'yi' }),
  Object.freeze({ k: 1e-4, status: 'scaled_from_wan', unit: 'wan' }),
  Object.freeze({ k: 1e-8, status: 'scaled_from_yuan', unit: 'yuan' }),
]);

const ANCHOR_RATIO_MIN = 0.7;
const ANCHOR_RATIO_MAX = 1.4;
const SINGLE_TOTAL_MIN_YI = 1.5; // Allows legitimate <5亿 BSE micro-caps down to 1.5亿
const SINGLE_TOTAL_MAX_YI = 40000;
const SINGLE_FLOAT_MIN_YI = 0.8;
const BSE_FLOAT_MIN_YI = 0.4;
const SINGLE_FLOAT_MAX_YI = 40000;
const NON_ANCHOR_MAX_CAP_YI = 10000; // All >=1万亿 A-share mega-caps are in ANCHOR_REF_SHARES
const BSE_MAX_CAP_YI = 1500;
const MEDIAN_TOTAL_MIN_YI = 30;
const MEDIAN_TOTAL_MAX_YI = 800;
const IMPLIED_SHARES_MIN_YI = 0.1; // 1,000 万股 (float / BSE floor: 0.05 亿股)
const IMPLIED_TOTAL_SHARES_MIN_MAIN_YI = 0.25; // 2,500 万股 (Main/ChiNext/STAR statutory total share floor)
const IMPLIED_FLOAT_SHARES_MIN_BSE_YI = 0.05; // 500 万股
const IMPLIED_SHARES_MAX_YI = 5000; // 5,000 亿股 (anchor mega-banks)
const NON_ANCHOR_IMPLIED_SHARES_MAX_YI = 800; // 800 亿股 (all >800亿股 giants are in ANCHOR_REF_SHARES)
const BSE_IMPLIED_SHARES_MAX_YI = 50; // 50 亿股
const FLOAT_TO_TOTAL_MIN_RATIO = 0.02;
const FLOAT_TO_TOTAL_MAX_RATIO = 1.05;

function isBseSymbolOrCode(sym, sixCode) {
  if (sym && sym.board === 'BJ') return true;
  return /^(?:4|8|92)\d{4}$/.test(String(sixCode || ''));
}

function getRowBounds(sym, sixCode, hasAnchorRef, isFloat) {
  const isBse = isBseSymbolOrCode(sym, sixCode);
  const minCapYi = isFloat ? (isBse ? BSE_FLOAT_MIN_YI : SINGLE_FLOAT_MIN_YI) : SINGLE_TOTAL_MIN_YI;
  const maxCapYi = hasAnchorRef
    ? (isFloat ? SINGLE_FLOAT_MAX_YI : SINGLE_TOTAL_MAX_YI)
    : isBse
    ? BSE_MAX_CAP_YI
    : NON_ANCHOR_MAX_CAP_YI;
  const minSharesYi = isBse
    ? (isFloat ? IMPLIED_FLOAT_SHARES_MIN_BSE_YI : IMPLIED_SHARES_MIN_YI)
    : (isFloat ? IMPLIED_SHARES_MIN_YI : IMPLIED_TOTAL_SHARES_MIN_MAIN_YI);
  const maxSharesYi = hasAnchorRef
    ? IMPLIED_SHARES_MAX_YI
    : isBse
    ? BSE_IMPLIED_SHARES_MAX_YI
    : NON_ANCHOR_IMPLIED_SHARES_MAX_YI;
  return { isBse, minCapYi, maxCapYi, minSharesYi, maxSharesYi };
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function posOrNull(v) {
  const n = numOrNull(v);
  return n !== null && n > 0 ? n : null;
}

function round2(v) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(2));
}

function round4(v) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(4));
}

function median(values) {
  const arr = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function parseRowSymbol(row, options = {}) {
  if (!row || typeof row !== 'object') return null;
  if (options.codeField && row[options.codeField] != null) {
    const parsed = normalizeCnSymbolStrict(row[options.codeField]);
    if (parsed) return parsed;
  }
  if (row.secid) {
    const p = normalizeCnSymbolStrict(row.secid);
    if (p) return p;
  }
  if (row.tencentSymbol) {
    const p = normalizeCnSymbolStrict(row.tencentSymbol);
    if (p) return p;
  }
  if (row.secuCode) {
    const p = normalizeCnSymbolStrict(row.secuCode);
    if (p) return p;
  }
  if (row.symbol) {
    const p = normalizeCnSymbolStrict(row.symbol);
    if (p) return p;
  }
  if (row.f12 != null) {
    const f12 = String(row.f12).trim();
    if (row.f13 === 0 || row.f13 === 1 || row.f13 === '0' || row.f13 === '1') {
      const p = normalizeCnSymbolStrict(`${row.f13}.${f12}`);
      if (p) return p;
    }
    const p = normalizeCnSymbolStrict(f12);
    if (p) return p;
  }
  if (row.code != null) {
    const p = normalizeCnSymbolStrict(row.code);
    if (p) return p;
  }
  return null;
}

function extractRowCapInputs(row, options = {}) {
  const sym = parseRowSymbol(row, options);
  const code = sym && sym.market === 'CN' ? sym.code : '';
  const isIndex = Boolean(sym && (sym.isIndex || sym.board === 'INDEX' || sym.board === 'ETF'));

  const price =
    (options.priceField ? posOrNull(row[options.priceField]) : null) ??
    posOrNull(row.price) ??
    posOrNull(row.close) ??
    posOrNull(row.zxj) ??
    posOrNull(row.f2) ??
    posOrNull(row.trade);

  const rawTotalCap =
    (options.totalCapField ? posOrNull(row[options.totalCapField]) : null) ??
    posOrNull(row.rawTotalCap) ??
    posOrNull(row.totalCapYi) ??
    posOrNull(row.totalCap) ??
    posOrNull(row.zsz) ??
    posOrNull(row.f20);

  const rawFloatCap =
    (options.floatCapField ? posOrNull(row[options.floatCapField]) : null) ??
    posOrNull(row.rawFloatCap) ??
    posOrNull(row.floatCapYi) ??
    posOrNull(row.floatCap) ??
    posOrNull(row.ltsz) ??
    posOrNull(row.f21);

  return {
    sym,
    code,
    isIndex,
    suspended: Boolean(row.suspended),
    price,
    rawTotalCap,
    rawFloatCap,
  };
}

function normalizeRefEntry(entry) {
  if (entry == null) return null;
  if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) {
    return { totalShares: entry, floatShares: entry };
  }
  if (typeof entry === 'object') {
    const total = posOrNull(entry.totalShares ?? entry.total_shares ?? entry.shares);
    const flt = posOrNull(entry.floatShares ?? entry.float_shares) ?? total;
    if (total || flt) {
      return { totalShares: total ?? flt, floatShares: flt ?? total };
    }
  }
  return null;
}

function getMergedAnchorMap(customRefSharesMap) {
  if (!customRefSharesMap || typeof customRefSharesMap !== 'object') {
    return ANCHOR_REF_SHARES;
  }
  const merged = { ...ANCHOR_REF_SHARES };
  const entries = customRefSharesMap instanceof Map
    ? [...customRefSharesMap.entries()]
    : Object.entries(customRefSharesMap);
  for (const [k, v] of entries) {
    const parsed = normalizeCnSymbolStrict(k);
    const code = parsed && parsed.market === 'CN' ? parsed.code : String(k || '').trim();
    const norm = normalizeRefEntry(v);
    if (/^\d{6}$/.test(code) && norm) {
      merged[code] = norm;
    }
  }
  return merged;
}

function parseSourceHintScale(sourceHint) {
  const s = String(sourceHint || '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'yuan' || s.includes('_yuan') || s.includes('eastmoney') || s.includes('push2')) return 1e-8;
  if (s === 'wan' || s.includes('_wan')) return 1e-4;
  if (s === 'yi' || s.includes('_yi') || s.includes('tencent') || s.includes('qq')) return 1;
  return null;
}

function computeAnchorRatio(capYi, price, ref, preferFloat = false) {
  if (!ref || !(capYi > 0) || !(price > 0)) return null;
  const impliedShares = (capYi * 1e8) / price;
  const primaryRef = preferFloat ? (ref.floatShares || ref.totalShares) : (ref.totalShares || ref.floatShares);
  const secondaryRef = preferFloat ? ref.totalShares : ref.floatShares;
  const r1 = primaryRef > 0 ? impliedShares / primaryRef : null;
  if (r1 !== null && r1 >= ANCHOR_RATIO_MIN && r1 <= ANCHOR_RATIO_MAX) {
    return r1;
  }
  if (secondaryRef > 0 && secondaryRef !== primaryRef) {
    const r2 = impliedShares / secondaryRef;
    if (r2 >= ANCHOR_RATIO_MIN && r2 <= ANCHOR_RATIO_MAX) {
      return r2;
    }
  }
  return r1;
}

/**
 * Calibrate and normalize a single stock's market cap to 亿元 (yi).
 * Fails closed (`capYi: null`, `unitStatus: 'degraded_unverified'`) when unverifiable.
 */
function normalizeSingleCapYi(rawCap, closePrice, code, sourceHint = '', options = {}) {
  const raw = posOrNull(rawCap);
  const price = posOrNull(closePrice);
  const parsed = normalizeCnSymbolStrict(code);
  const sixCode = parsed && parsed.market === 'CN' ? parsed.code : '';
  const isIndex = Boolean(parsed && (parsed.isIndex || parsed.board === 'INDEX'));
  const isFloat = Boolean(options.isFloat);
  const refTotalCapYi = posOrNull(options.refTotalCapYi);

  if (isIndex) {
    return {
      capYi: null,
      unitStatus: 'degraded_unverified',
      scaleApplied: null,
      impliedSharesYi: null,
      anchorRatio: null,
      sourceHint: String(sourceHint || ''),
      degradedReason: 'index_has_no_market_cap',
    };
  }

  if (raw === null) {
    return {
      capYi: null,
      unitStatus: 'degraded_unverified',
      scaleApplied: null,
      impliedSharesYi: null,
      anchorRatio: null,
      sourceHint: String(sourceHint || ''),
      degradedReason: 'missing_or_non_positive_cap',
    };
  }

  const anchorMap = getMergedAnchorMap(options.refSharesMap);
  const ref = sixCode ? anchorMap[sixCode] || null : null;
  const refFloatCapYi = posOrNull(options.refFloatCapYi);
  const { minCapYi, maxCapYi, minSharesYi, maxSharesYi } = getRowBounds(parsed, sixCode, Boolean(ref), isFloat);
  const hintScale = parseSourceHintScale(sourceHint);

  const validCandidates = [];
  for (const cand of CANDIDATE_SCALES) {
    const capYi = raw * cand.k;
    if (capYi < minCapYi || capYi > maxCapYi) continue;
    if (isFloat && refTotalCapYi !== null) {
      if (capYi > refTotalCapYi * FLOAT_TO_TOTAL_MAX_RATIO || capYi < refTotalCapYi * FLOAT_TO_TOTAL_MIN_RATIO) {
        continue;
      }
    }
    if (!isFloat && refFloatCapYi !== null) {
      if (refFloatCapYi > capYi * FLOAT_TO_TOTAL_MAX_RATIO || refFloatCapYi < capYi * FLOAT_TO_TOTAL_MIN_RATIO) {
        continue;
      }
    }

    let impliedSharesYi = null;
    if (price !== null) {
      impliedSharesYi = capYi / price;
      if (impliedSharesYi < minSharesYi || impliedSharesYi > maxSharesYi) {
        continue;
      }
    }

    let anchorRatio = null;
    if (ref && price !== null) {
      anchorRatio = computeAnchorRatio(capYi, price, ref, isFloat);
      if (anchorRatio === null || anchorRatio < ANCHOR_RATIO_MIN || anchorRatio > ANCHOR_RATIO_MAX) {
        continue;
      }
    }

    validCandidates.push({
      ...cand,
      capYi,
      impliedSharesYi,
      anchorRatio,
    });
  }

  let chosen = null;
  if (validCandidates.length === 1) {
    chosen = validCandidates[0];
  } else if (validCandidates.length > 1) {
    // Disambiguate overlap (e.g. float-only without price) strictly via cross-checked totalCap or explicit unit sourceHint; otherwise fail closed.
    if (isFloat && refTotalCapYi !== null) {
      const consistent = validCandidates.filter(
        (c) => c.capYi <= refTotalCapYi * FLOAT_TO_TOTAL_MAX_RATIO && c.capYi >= refTotalCapYi * FLOAT_TO_TOTAL_MIN_RATIO
      );
      if (consistent.length === 1) chosen = consistent[0];
    } else if (!isFloat && refFloatCapYi !== null) {
      const consistent = validCandidates.filter(
        (c) => refFloatCapYi <= c.capYi * FLOAT_TO_TOTAL_MAX_RATIO && refFloatCapYi >= c.capYi * FLOAT_TO_TOTAL_MIN_RATIO
      );
      if (consistent.length === 1) chosen = consistent[0];
    }
    if (!chosen && hintScale !== null) {
      chosen = validCandidates.find((c) => c.k === hintScale) || null;
    }
  }

  if (!chosen) {
    return {
      capYi: null,
      unitStatus: 'degraded_unverified',
      scaleApplied: null,
      impliedSharesYi: null,
      anchorRatio: null,
      sourceHint: String(sourceHint || ''),
      degradedReason:
        validCandidates.length > 1
          ? 'ambiguous_cap_unit_scale'
          : ref
          ? 'anchor_or_envelope_check_failed'
          : 'envelope_check_failed',
    };
  }

  return {
    capYi: round2(chosen.capYi),
    unitStatus: chosen.status,
    scaleApplied: chosen.k,
    impliedSharesYi: chosen.impliedSharesYi !== null ? round2(chosen.impliedSharesYi) : null,
    anchorRatio: chosen.anchorRatio !== null ? round4(chosen.anchorRatio) : null,
    sourceHint: String(sourceHint || ''),
    degradedReason: null,
  };
}

/**
 * Batch market-cap unit verification & normalization contract.
 *
 * Returns `{ rows, capUnitAudit }`:
 *   - Every row receives normalized `totalCapYi` and `floatCapYi` (in 亿元, or `null` if missing/degraded).
 *   - If `options.writeEmYuanFields === true`, also updates `f20` and `f21` in 元 (or `missingEmToken`, default `null`).
 *   - Fail-closed: if calibration fails, `totalCapYi` & `floatCapYi` are nulled out and
 *     `capUnitAudit.unitStatus === 'degraded_unverified'`.
 */
function verifyAndNormalizeCapYi(rows, sourceTag = '', options = {}) {
  const inputRows = Array.isArray(rows) ? rows : [];
  const tag = String(sourceTag || 'unknown');
  const anchorMap = getMergedAnchorMap(options.refSharesMap);
  const writeEmYuanFields = Boolean(options.writeEmYuanFields);
  const missingEmToken = Object.prototype.hasOwnProperty.call(options, 'missingEmToken')
    ? options.missingEmToken
    : null;

  const extracted = inputRows.map((row) => ({
    row,
    info: extractRowCapInputs(row, options),
  }));

  const eligible = extracted.filter(
    ({ info }) =>
      !info.isIndex &&
      !info.suspended &&
      info.price !== null &&
      (info.rawTotalCap !== null || info.rawFloatCap !== null)
  );

  const degradeAll = (degradedReason, sampleChecks = []) => {
    const outRows = extracted.map(({ row, info }) => {
      if (!row || typeof row !== 'object') return row;
      const next = { ...row };
      if (!info.isIndex) {
        next.totalCapYi = null;
        next.floatCapYi = null;
        if (writeEmYuanFields) {
          next.f20 = missingEmToken;
          next.f21 = missingEmToken;
        }
      }
      return next;
    });
    return {
      rows: outRows,
      capUnitAudit: {
        unitStatus: 'degraded_unverified',
        scaleApplied: null,
        sampleCount: eligible.length,
        anchorMatchCount: 0,
        medianCapYi: null,
        medianRatio: null,
        sampleChecks,
        sourceTag: tag,
        degradedReason,
      },
    };
  };

  if (eligible.length === 0) {
    return degradeAll('no_valid_cap_samples', []);
  }

  const anchorEligible = eligible.filter(({ info }) => info.code && Boolean(anchorMap[info.code]));
  const nonAnchorEligible = eligible.filter(({ info }) => !info.code || !anchorMap[info.code]);

  // Build diagnostic sample up to 12 stocks (anchors first, then non-anchors)
  const diagnosticSample = [...anchorEligible.slice(0, 12)];
  if (diagnosticSample.length < 12) {
    const needed = 12 - diagnosticSample.length;
    const step = nonAnchorEligible.length > needed ? Math.floor(nonAnchorEligible.length / needed) : 1;
    for (let i = 0; i < nonAnchorEligible.length && diagnosticSample.length < 12; i += Math.max(1, step)) {
      diagnosticSample.push(nonAnchorEligible[i]);
    }
  }

  // Evaluate on up to 200 evenly distributed rows for O(1)-bounded latency on full 5500-stock A-share batches
  const envelopeSample = [];
  const maxEval = 200;
  if (eligible.length <= maxEval) {
    envelopeSample.push(...eligible);
  } else {
    const step = eligible.length / maxEval;
    for (let i = 0; i < maxEval; i++) {
      envelopeSample.push(eligible[Math.floor(i * step)]);
    }
  }

  const evaluations = CANDIDATE_SCALES.map((cand) => {
    // 1. Anchor share-count back-calculation
    const anchorRatios = [];
    let anchorPassCount = 0;
    for (const { info } of anchorEligible) {
      const ref = anchorMap[info.code];
      const useFloat = info.rawTotalCap === null;
      const rawVal = useFloat ? info.rawFloatCap : info.rawTotalCap;
      const capYi = rawVal * cand.k;
      const ratio = computeAnchorRatio(capYi, info.price, ref, useFloat);
      if (ratio !== null && Number.isFinite(ratio)) {
        anchorRatios.push(ratio);
        if (ratio >= ANCHOR_RATIO_MIN && ratio <= ANCHOR_RATIO_MAX) {
          anchorPassCount += 1;
        }
      }
    }
    const medianRatio = median(anchorRatios);
    const hasAnchors = anchorRatios.length > 0;
    const anchorOk = hasAnchors
      ? medianRatio !== null &&
        medianRatio >= ANCHOR_RATIO_MIN &&
        medianRatio <= ANCHOR_RATIO_MAX &&
        anchorPassCount >= Math.ceil(anchorRatios.length * 0.6)
      : false;

    // 2. Envelope check across sampled A-share rows
    const capYiList = [];
    let inBoundsCount = 0;
    for (const { info } of envelopeSample) {
      const totalYi = info.rawTotalCap !== null ? info.rawTotalCap * cand.k : null;
      const floatYi = info.rawFloatCap !== null ? info.rawFloatCap * cand.k : null;
      const primaryCapYi = totalYi ?? floatYi;
      if (primaryCapYi === null) continue;
      capYiList.push(primaryCapYi);

      const hasAnchor = Boolean(info.code && anchorMap[info.code]);
      const totalBounds = getRowBounds(info.sym, info.code, hasAnchor, false);
      const floatBounds = getRowBounds(info.sym, info.code, hasAnchor, true);

      const totalOk = totalYi === null || (totalYi >= totalBounds.minCapYi && totalYi <= totalBounds.maxCapYi);
      const floatOk = floatYi === null || (floatYi >= floatBounds.minCapYi && floatYi <= floatBounds.maxCapYi);
      const orderOk =
        totalYi === null ||
        floatYi === null ||
        (floatYi <= totalYi * FLOAT_TO_TOTAL_MAX_RATIO && floatYi >= totalYi * FLOAT_TO_TOTAL_MIN_RATIO);
      const totalSharesOk =
        totalYi === null ||
        (totalYi / info.price >= totalBounds.minSharesYi && totalYi / info.price <= totalBounds.maxSharesYi);
      const floatSharesOk =
        floatYi === null ||
        (floatYi / info.price >= floatBounds.minSharesYi && floatYi / info.price <= floatBounds.maxSharesYi);
      if (totalOk && floatOk && orderOk && totalSharesOk && floatSharesOk) {
        inBoundsCount += 1;
      }
    }

    const inBoundsRatio = capYiList.length > 0 ? inBoundsCount / capYiList.length : 0;
    const requiredBoundsRatio = capYiList.length >= 5 ? 0.85 : 1.0;
    const boundsOk = capYiList.length > 0 && inBoundsRatio >= requiredBoundsRatio;
    const anchorBoundsOk =
      capYiList.length > 0 &&
      inBoundsCount >= Math.max(1, anchorPassCount) &&
      inBoundsRatio >= (capYiList.length >= 5 ? 0.75 : 0.5);
    const medianCapYi = median(capYiList);
    const strictMedianOk =
      medianCapYi !== null && medianCapYi >= MEDIAN_TOTAL_MIN_YI && medianCapYi <= MEDIAN_TOTAL_MAX_YI;

    // 3. Acceptance tier:
    //   tier 3: anchors verified + batch scale consistent (individual row outliers nulled downstream)
    //   tier 2: no anchors, strict A-share median [30, 800] + single-stock envelope verified
    //   tier 1: no anchors, small/skewed basket (e.g. micro-cap / mega-cap watchlist) where 100% satisfy single-stock & share bounds
    let passTier = 0;
    if (hasAnchors) {
      if (anchorOk && (boundsOk || anchorBoundsOk)) passTier = 3;
    } else if (boundsOk && strictMedianOk) {
      passTier = 2;
    } else if (!options.requireStrictMedian && boundsOk && inBoundsRatio === 1.0) {
      passTier = 1;
    }

    return {
      cand,
      passTier,
      hasAnchors,
      anchorOk,
      anchorPassCount,
      anchorTotalCount: anchorRatios.length,
      medianRatio,
      medianCapYi,
      inBoundsRatio,
      boundsOk,
      strictMedianOk,
    };
  });

  const maxTier = Math.max(...evaluations.map((e) => e.passTier));
  const winners = maxTier > 0 ? evaluations.filter((e) => e.passTier === maxTier) : [];

  let chosen = null;
  if (winners.length === 1) {
    chosen = winners[0];
  } else if (winners.length > 1) {
    const hintScale = parseSourceHintScale(options.sourceHint || tag);
    if (hintScale !== null) {
      chosen = winners.find((w) => w.cand.k === hintScale) || null;
    }
  }

  if (!chosen) {
    const bestDiag = evaluations.reduce((a, b) => (b.inBoundsRatio > a.inBoundsRatio ? b : a), evaluations[0]);
    const failChecks = diagnosticSample.slice(0, 6).map(({ info }) => {
      const rawVal = info.rawTotalCap ?? info.rawFloatCap;
      return {
        code: info.code || '',
        close: round2(info.price),
        capYi: null,
        rawCap: rawVal,
        impliedSharesYi: null,
      };
    });
    const reason = anchorEligible.length > 0
      ? 'anchor_share_backcalc_mismatch'
      : bestDiag.inBoundsRatio < 1
      ? 'cap_envelope_check_failed'
      : 'ambiguous_cap_unit_scale';
    return degradeAll(reason, failChecks);
  }

  const k = chosen.cand.k;
  const sampleChecks = diagnosticSample.map(({ info }) => {
    const useFloat = info.rawTotalCap === null;
    const rawVal = useFloat ? info.rawFloatCap : info.rawTotalCap;
    const capYi = round2(rawVal * k);
    const impliedSharesYi = info.price > 0 && capYi !== null ? round2(capYi / info.price) : null;
    const ref = info.code ? anchorMap[info.code] || null : null;
    const anchorRatio = ref && capYi !== null ? round4(computeAnchorRatio(capYi, info.price, ref, useFloat)) : null;
    return {
      code: info.code || '',
      close: round2(info.price),
      capYi,
      impliedSharesYi,
      ...(anchorRatio !== null ? { anchorRatio } : {}),
    };
  });

  const outRows = extracted.map(({ row, info }) => {
    if (!row || typeof row !== 'object') return row;
    if (info.isIndex) return { ...row };
    const rawT = info.rawTotalCap;
    const rawF = info.rawFloatCap;
    let totalCapYi = rawT !== null ? round2(rawT * k) : null;
    let floatCapYi = rawF !== null ? round2(rawF * k) : null;

    // Row-level outlier & impliedSharesYi fail-closed guard (protects against corrupted rows inside a valid batch)
    const ref = info.code ? anchorMap[info.code] || null : null;
    const totalBounds = getRowBounds(info.sym, info.code, Boolean(ref), false);
    const floatBounds = getRowBounds(info.sym, info.code, Boolean(ref), true);

    if (totalCapYi !== null) {
      if (totalCapYi < totalBounds.minCapYi || totalCapYi > totalBounds.maxCapYi) {
        totalCapYi = null;
      } else if (info.price !== null && info.price > 0) {
        const impTotalSharesYi = totalCapYi / info.price;
        if (impTotalSharesYi < totalBounds.minSharesYi || impTotalSharesYi > totalBounds.maxSharesYi) {
          totalCapYi = null;
        } else if (ref) {
          const ar = computeAnchorRatio(totalCapYi, info.price, ref, false);
          if (ar === null || ar < ANCHOR_RATIO_MIN || ar > ANCHOR_RATIO_MAX) {
            totalCapYi = null;
          }
        }
      }
    }
    if (floatCapYi !== null) {
      if (floatCapYi < floatBounds.minCapYi || floatCapYi > floatBounds.maxCapYi) {
        floatCapYi = null;
      } else if (info.price !== null && info.price > 0) {
        const impFloatSharesYi = floatCapYi / info.price;
        if (impFloatSharesYi < floatBounds.minSharesYi || impFloatSharesYi > floatBounds.maxSharesYi) {
          floatCapYi = null;
        } else if (ref && rawT === null) {
          const ar = computeAnchorRatio(floatCapYi, info.price, ref, true);
          if (ar === null || ar < ANCHOR_RATIO_MIN || ar > ANCHOR_RATIO_MAX) {
            floatCapYi = null;
          }
        }
      }
    }
    if (rawT !== null && rawF !== null) {
      if (
        totalCapYi === null ||
        floatCapYi === null ||
        floatCapYi > totalCapYi * FLOAT_TO_TOTAL_MAX_RATIO ||
        floatCapYi < totalCapYi * FLOAT_TO_TOTAL_MIN_RATIO
      ) {
        if (totalCapYi !== null && floatCapYi !== null) {
          // Inverted or unit-mismatched total vs float on the same row: fail both closed
          totalCapYi = null;
          floatCapYi = null;
        } else if (totalCapYi === null) {
          floatCapYi = null;
        }
      }
    }

    const next = { ...row };
    if (rawT !== null || Object.prototype.hasOwnProperty.call(row, 'totalCapYi')) {
      next.totalCapYi = totalCapYi;
    }
    if (rawF !== null || Object.prototype.hasOwnProperty.call(row, 'floatCapYi')) {
      next.floatCapYi = floatCapYi;
    }
    if (writeEmYuanFields) {
      if (rawT !== null || Object.prototype.hasOwnProperty.call(row, 'f20')) {
        next.f20 = totalCapYi !== null ? Math.round(totalCapYi * 1e8) : missingEmToken;
      }
      if (rawF !== null || Object.prototype.hasOwnProperty.call(row, 'f21')) {
        next.f21 = floatCapYi !== null ? Math.round(floatCapYi * 1e8) : missingEmToken;
      }
    }
    return next;
  });

  return {
    rows: outRows,
    capUnitAudit: {
      unitStatus: chosen.cand.status,
      scaleApplied: k,
      sampleCount: eligible.length,
      anchorMatchCount: chosen.anchorPassCount,
      medianCapYi: round2(chosen.medianCapYi),
      medianRatio: chosen.medianRatio !== null ? round4(chosen.medianRatio) : null,
      sampleChecks,
      sourceTag: tag,
      degradedReason: null,
    },
  };
}

module.exports = {
  ANCHOR_REF_SHARES,
  CANDIDATE_SCALES,
  verifyAndNormalizeCapYi,
  normalizeSingleCapYi,
};
