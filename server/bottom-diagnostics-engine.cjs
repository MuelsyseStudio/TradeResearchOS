'use strict';

/**
 * 方向 2 · 低温底部诊断与左侧抄底五条件核对引擎（server/bottom-diagnostics-engine.cjs）
 *
 * 硬边界承诺：
 * 1. 与既有市场温度 T = 0.45*P + 0.35*B + 0.20*F 及 computePositionV2 完全解耦，绝不修改原温度公式；
 * 2. 严格区分「预警层（土壤分 0–100 + 缺口敏感性区间）」与「行动层（五条件同日合取，缺一不可）」；
 * 3. 全链路严守 point-in-time 因果与真实披露时滞：
 *    - D1 两融余额严格按 T-1 披露生效（T 日绝不读取 >= T 的两融记录）；
 *    - D2 全 A 250 日新高/新低 hl 与新低衰竭由只读 DuckDB 无前视计算（覆盖率 <85% 诚实降级）；
 *    - D3 创业板指 / 上证指数比价 strictly <= T；
 *    - D4 宽基 ETF 一级份额严格仅用盘后官方份额（彻底排除 public_snapshot 盘中估算），严禁臆断买方身份；
 *      结合全 A 客观上攻成交额占比 F 斜率替代失真的东财主力大单净流入。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { APP_ROOT, workspaceStateFileReadOnly } = require('./app-paths.cjs');
const { withDbHandoffLock } = require('./duckdb-lock-manager.cjs');
const { LruTtlCache } = require('./lru-cache.cjs');
const {
  INDEX_CATALOG,
  fetchIndexKlines,
  getQuantDataDir,
  resolvePythonBin,
} = require('./market-temperature-engine.cjs');
const {
  CORE_20_BROAD_ETFS,
  loadShareHistoryStore,
  computeOfficialShareFlow,
} = require('./etf-flow-engine.cjs');

const IS_WIN = process.platform === 'win32';
const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');
const VENV_PYTHON = IS_WIN
  ? path.join(ENGINE_ROOT, '.venv', 'Scripts', 'python.exe')
  : path.join(ENGINE_ROOT, '.venv', 'bin', 'python');

const DIMENSION_WEIGHTS = Object.freeze({
  D1: 0.25, // 杠杆出清度
  D2: 0.30, // 市场宽度扭转（核心门）
  D3: 0.25, // 成长/价值弹性拐点
  D4: 0.20, // 宽基ETF官方份额 + 全A客观上攻成交额占比F斜率
});

const SENSITIVITY_LOW_BOUND = 10;
const SENSITIVITY_HIGH_BOUND = 90;
const Q_PRIOR_WINDOW = 252;
const Q_PRIOR_MIN_WARMUP = 40;
const HISTORY_PIT_DAYS = 20;

const PIT_DISCLAIMER =
  '历史回溯仅用于观察信号演化路径，按各维度真实披露时滞（两融T-1、ETF官方份额盘后、250日新低盘后）逐日重算，非实盘当时提示。';

const diagnosticsCache = new LruTtlCache({ maxEntries: 16, defaultTtlMs: 3 * 60 * 1000 });

function clearBottomDiagnosticsCache() {
  diagnosticsCache.clear();
}

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function round4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null;
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function normalizeIsoDate(raw) {
  const s = String(raw || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return s;
}

function calendarDaysBetween(isoA, isoB) {
  const a = normalizeIsoDate(isoA);
  const b = normalizeIsoDate(isoB);
  if (!a || !b) return null;
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/**
 * Strictly causal empirical prior percentile Q_prior(x_idx) over strictly prior valid values (k < idx).
 * Matches quant_engine/core/market_stress.py: Q = 100 * (less + 0.5 * equal) / m.
 */
function computePriorPercentile(values, idx, window = Q_PRIOR_WINDOW, minWarmup = Q_PRIOR_MIN_WARMUP) {
  if (!Array.isArray(values) || idx < 0 || idx >= values.length) {
    return { value: null, sampleCount: 0, isFullWindow: false };
  }
  const cur = Number(values[idx]);
  if (!Number.isFinite(cur)) {
    return { value: null, sampleCount: 0, isFullWindow: false };
  }
  const prior = [];
  for (let k = idx - 1; k >= 0 && prior.length < window; k--) {
    const v = Number(values[k]);
    if (Number.isFinite(v)) prior.push(v);
  }
  if (prior.length < minWarmup) {
    return { value: null, sampleCount: prior.length, isFullWindow: false };
  }
  let less = 0;
  let equal = 0;
  for (const v of prior) {
    if (v < cur) less += 1;
    else if (v === cur) equal += 1;
  }
  const pct = (100 * (less + 0.5 * equal)) / prior.length;
  return {
    value: round2(clamp(pct, 0, 100)),
    sampleCount: prior.length,
    isFullWindow: prior.length >= window,
  };
}

/**
 * Classify soil score (0-100) with mandatory half-tier demotion when D2 < 50.
 */
function classifySoilTier(score, d2Score = null, d2Available = false) {
  if (score == null || !Number.isFinite(Number(score))) {
    return {
      rawTier: 'unavailable',
      rawTierLabel: '数据不足·暂无法诊断',
      tier: 'unavailable',
      tierLabel: '数据不足·暂无法诊断',
      breadthDemoted: false,
      breadthDemoteReason: null,
    };
  }
  const s = Number(score);
  let rawTier = 'none';
  let rawTierLabel = '无底部基础';
  if (s >= 70) {
    rawTier = 'high_resonance';
    rawTierLabel = '高共振备战';
  } else if (s >= 55) {
    rawTier = 'ready';
    rawTierLabel = '备战（左侧土壤成熟）';
  } else if (s >= 35) {
    rawTier = 'watch';
    rawTierLabel = '观察（土壤形成中）';
  }

  const d2Low = Boolean(d2Available && d2Score != null && Number.isFinite(Number(d2Score)) && Number(d2Score) < 50);
  if (d2Low && s >= 35) {
    if (rawTier === 'high_resonance') {
      return {
        rawTier,
        rawTierLabel,
        tier: 'ready_demoted',
        tierLabel: '备战降档·宽度未确认',
        breadthDemoted: true,
        breadthDemoteReason: `D2 市场宽度扭转仅 ${Number(d2Score).toFixed(1)} 分 (<50 核心门)，强制由「高共振备战」降半级`,
      };
    }
    if (rawTier === 'ready') {
      return {
        rawTier,
        rawTierLabel,
        tier: 'borderline_ready',
        tierLabel: '临界备战·宽度未确认',
        breadthDemoted: true,
        breadthDemoteReason: `D2 市场宽度扭转仅 ${Number(d2Score).toFixed(1)} 分 (<50 核心门)，强制由「备战」降半级为「临界备战·宽度未确认」`,
      };
    }
    return {
      rawTier,
      rawTierLabel,
      tier: 'watch_weak',
      tierLabel: '弱观察·宽度未确认',
      breadthDemoted: true,
      breadthDemoteReason: `D2 市场宽度扭转仅 ${Number(d2Score).toFixed(1)} 分 (<50 核心门)，强制由「观察」降半级`,
    };
  }

  return {
    rawTier,
    rawTierLabel,
    tier: rawTier,
    tierLabel: rawTierLabel,
    breadthDemoted: false,
    breadthDemoteReason: null,
  };
}

/**
 * Compute sensitivity interval [minScore, maxScore] when any dimension or sub-dimension is missing/pending.
 */
function computeSensitivityBand(dimensions, triggerReady = false) {
  let knownWeight = 0;
  let knownWeightedSum = 0;
  let missingWeight = 0;
  const missingDims = [];
  const missingLabels = [];

  let d2Dim = null;

  for (const dim of dimensions || []) {
    if (dim.id === 'D2') d2Dim = dim;
    const w = Number(dim.weight || 0);
    if (w <= 0) continue;

    if (dim.available && dim.score != null && Number.isFinite(Number(dim.score))) {
      const missingSubWeight =
        dim.status === 'partial' && Number.isFinite(Number(dim.missingSubWeight)) && Number(dim.missingSubWeight) > 0
          ? clamp(Number(dim.missingSubWeight), 0, w)
          : 0;
      const effKnownW = w - missingSubWeight;
      knownWeight += effKnownW;
      knownWeightedSum += effKnownW * Number(dim.score);
      if (missingSubWeight > 0) {
        missingWeight += missingSubWeight;
        missingDims.push(dim.missingSubId || `${dim.id}_partial`);
        missingLabels.push(dim.missingSubLabel || `${dim.id}(部分缺失)`);
      }
    } else {
      missingWeight += w;
      missingDims.push(dim.id);
      missingLabels.push(`${dim.id} ${dim.name}`);
    }
  }

  if (knownWeight <= 1e-9) {
    return {
      baseScore: null,
      minScore: SENSITIVITY_LOW_BOUND,
      maxScore: SENSITIVITY_HIGH_BOUND,
      missingDims,
      tierAtMin: 'none',
      tierAtMax: 'high_resonance',
      tierAtMinLabel: '无底部基础',
      tierAtMaxLabel: '高共振备战',
      crossesTier: true,
      conclusionInvariant: false,
      summary: `全部维度暂缺（${missingLabels.join('、')}），敏感区间 ${SENSITIVITY_LOW_BOUND} ~ ${SENSITIVITY_HIGH_BOUND}，暂无法形成有效诊断`,
    };
  }

  const baseScore = round2(clamp(knownWeightedSum / knownWeight, 0, 100));
  if (missingWeight <= 1e-9) {
    const tierInfo = classifySoilTier(baseScore, d2Dim?.score ?? null, Boolean(d2Dim?.available));
    return {
      baseScore,
      minScore: baseScore,
      maxScore: baseScore,
      missingDims: [],
      tierAtMin: tierInfo.tier,
      tierAtMax: tierInfo.tier,
      tierAtMinLabel: tierInfo.tierLabel,
      tierAtMaxLabel: tierInfo.tierLabel,
      crossesTier: false,
      conclusionInvariant: true,
      summary: `综合分 ${baseScore.toFixed(1)}（四维数据完整，无缺口敏感区间偏移，当前档位「${tierInfo.tierLabel}」）`,
    };
  }

  const totalW = knownWeight + missingWeight;
  const rawMin = (knownWeightedSum + missingWeight * SENSITIVITY_LOW_BOUND) / totalW;
  const rawMax = (knownWeightedSum + missingWeight * SENSITIVITY_HIGH_BOUND) / totalW;
  const minScore = round2(clamp(Math.min(baseScore, rawMin), 0, 100));
  const maxScore = round2(clamp(Math.max(baseScore, rawMax), 0, 100));

  const d2Avail = Boolean(d2Dim?.available && d2Dim?.score != null);
  const tierAtBase = classifySoilTier(baseScore, d2Dim?.score ?? null, d2Avail);
  const tierAtMin = classifySoilTier(minScore, d2Avail ? d2Dim.score : SENSITIVITY_LOW_BOUND, true);
  const tierAtMax = classifySoilTier(maxScore, d2Avail ? d2Dim.score : SENSITIVITY_HIGH_BOUND, true);

  const crossesTier = tierAtMin.tier !== tierAtMax.tier;
  const conclusionInvariant = !crossesTier;

  const triggerSuffix = triggerReady ? '买点已触发' : '不触发买点';
  const summary = crossesTier
    ? `综合分 ${baseScore.toFixed(1)}（缺口敏感区间 ${minScore.toFixed(1)} ~ ${maxScore.toFixed(1)} · 缺失 ${missingLabels.join('、')}，极端值跨越档位 [${tierAtMin.tierLabel} → ${tierAtMax.tierLabel}]，决策从严）`
    : `综合分 ${baseScore.toFixed(1)}（缺口敏感区间 ${minScore.toFixed(1)} ~ ${maxScore.toFixed(1)} · 缺失 ${missingLabels.join('、')}，不改变「${tierAtBase.tierLabel}、${triggerSuffix}」结论）`;

  return {
    baseScore,
    minScore,
    maxScore,
    missingDims,
    tierAtMin: tierAtMin.tier,
    tierAtMax: tierAtMax.tier,
    tierAtMinLabel: tierAtMin.tierLabel,
    tierAtMaxLabel: tierAtMax.tierLabel,
    crossesTier,
    conclusionInvariant,
    summary,
  };
}

// ============================================================================
// Dimension Builders (All 100% Pure & Strictly Point-in-Time)
// ============================================================================

/**
 * D1 杠杆出清度 (25%, 严格 T-1 披露时滞):
 * - 仅允许读取 date < targetDate 的两融历史记录（绝不读取 >= targetDate！）
 * - 若已知上一交易日 prevTradingDate 且最新两融披露日 < prevTradingDate，诚实标 pending 并并入敏感性区间
 * - dd60 = rzye / max(rzye[i-59..i]) - 1; g20 = rzye / rzye[i-20] - 1
 * - D1 = 0.6 * Q_prior(-dd60) + 0.4 * Q_prior(-g20)
 */
function computeDimensionD1AtDate(marginItems, targetDate, prevTradingDate = null) {
  const baseMeta = {
    id: 'D1',
    key: 'leverage_clearing',
    name: '杠杆出清度',
    weight: DIMENSION_WEIGHTS.D1,
    lagRule: 'T-1 盘前披露',
  };

  const validRows = (Array.isArray(marginItems) ? marginItems : [])
    .filter((r) => r && r.date && r.date < targetDate)
    .map((r) => {
      const bal = Number.isFinite(Number(r.rzyeYi)) && Number(r.rzyeYi) > 0
        ? Number(r.rzyeYi)
        : Number.isFinite(Number(r.rzrqyeYi)) && Number(r.rzrqyeYi) > 0
        ? Number(r.rzrqyeYi)
        : null;
      return bal != null ? { ...r, _bal: bal } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));

  if (!validRows.length) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'pending',
      effectiveDate: null,
      pendingDisclosure: true,
      metrics: { rzyeYi: null, dd60Pct: null, g20Pct: null, qPriorDd60: null, qPriorG20: null, qPriorSampleCount: 0 },
      detail: `截至 ${targetDate} 尚无 T-1 两融披露数据（标记 pending 并计入敏感性区间）`,
      limitation: 'D1 两融余额数据暂缺或 T-1 未披露，已并入缺口敏感性区间。',
    };
  }

  const latest = validRows[validRows.length - 1];
  const gapDays = calendarDaysBetween(latest.date, targetDate);
  const isStalePending = Boolean(
    (prevTradingDate && latest.date < prevTradingDate) ||
    (!prevTradingDate && gapDays != null && gapDays > 7)
  );

  if (isStalePending) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'pending',
      effectiveDate: latest.date,
      pendingDisclosure: true,
      metrics: {
        rzyeYi: round2(latest._bal),
        dd60Pct: null,
        g20Pct: null,
        qPriorDd60: null,
        qPriorG20: null,
        qPriorSampleCount: 0,
      },
      detail: `T-1 (${prevTradingDate || '上一交易日'}) 两融暂未披露（最新仅至 ${latest.date}），标记 pending 并计入敏感性区间`,
      limitation: `D1 两融余额最新披露日为 ${latest.date}，滞后于 T-1 (${prevTradingDate || '上一交易日'})，标记 pending 并入敏感性区间。`,
    };
  }

  const n = validRows.length;
  const negDd60 = new Array(n).fill(NaN);
  const negG20 = new Array(n).fill(NaN);

  for (let i = 0; i < n; i++) {
    if (i >= 59) {
      let peak = -Infinity;
      for (let k = i - 59; k <= i; k++) {
        if (validRows[k]._bal > peak) peak = validRows[k]._bal;
      }
      if (peak > 0) {
        const dd60 = validRows[i]._bal / peak - 1;
        negDd60[i] = -dd60; // >= 0; deeper drawdown -> larger positive number
      }
    }
    if (i >= 20 && validRows[i - 20]._bal > 0) {
      const g20 = validRows[i]._bal / validRows[i - 20]._bal - 1;
      negG20[i] = -g20; // negative growth -> larger positive number
    }
  }

  const lastIdx = n - 1;
  const curNegDd60 = negDd60[lastIdx];
  const curNegG20 = negG20[lastIdx];
  if (!Number.isFinite(curNegDd60) || !Number.isFinite(curNegG20)) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'missing',
      effectiveDate: latest.date,
      pendingDisclosure: false,
      metrics: {
        rzyeYi: round2(latest._bal),
        dd60Pct: Number.isFinite(curNegDd60) ? round2(-curNegDd60 * 100) : null,
        g20Pct: Number.isFinite(curNegG20) ? round2(-curNegG20 * 100) : null,
        qPriorDd60: null,
        qPriorG20: null,
        qPriorSampleCount: 0,
      },
      detail: `两融历史不足 60 个交易日（当前 ${n} 日），无法计算 60 日峰值回撤`,
      limitation: `D1 两融历史仅 ${n} 个交易日，不足 60 日窗口，已并入缺口敏感性区间。`,
    };
  }

  const qDd = computePriorPercentile(negDd60, lastIdx, Q_PRIOR_WINDOW, Q_PRIOR_MIN_WARMUP);
  const qG = computePriorPercentile(negG20, lastIdx, Q_PRIOR_WINDOW, Q_PRIOR_MIN_WARMUP);
  if (qDd.value == null || qG.value == null) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'missing',
      effectiveDate: latest.date,
      pendingDisclosure: false,
      metrics: {
        rzyeYi: round2(latest._bal),
        dd60Pct: round2(-curNegDd60 * 100),
        g20Pct: round2(-curNegG20 * 100),
        qPriorDd60: qDd.value,
        qPriorG20: qG.value,
        qPriorSampleCount: Math.min(qDd.sampleCount, qG.sampleCount),
      },
      detail: `两融 Q_prior 先验样本不足（当前 ${Math.min(qDd.sampleCount, qG.sampleCount)} 日 < ${Q_PRIOR_MIN_WARMUP} 日）`,
      limitation: `D1 两融先验分位样本不足（${Math.min(qDd.sampleCount, qG.sampleCount)} 日），已并入缺口敏感性区间。`,
    };
  }

  const score = round2(clamp(0.6 * qDd.value + 0.4 * qG.value, 0, 100));
  const dd60Pct = round2(-curNegDd60 * 100);
  const g20Pct = round2(-curNegG20 * 100);
  const minSamples = Math.min(qDd.sampleCount, qG.sampleCount);
  const partialWarmup = !qDd.isFullWindow || !qG.isFullWindow;

  return {
    ...baseMeta,
    score,
    available: true,
    status: 'ok',
    effectiveDate: latest.date,
    pendingDisclosure: false,
    metrics: {
      rzyeYi: round2(latest._bal),
      dd60Pct,
      g20Pct,
      qPriorDd60: qDd.value,
      qPriorG20: qG.value,
      qPriorSampleCount: minSamples,
      qPriorFull252: !partialWarmup,
    },
    detail: `T-1(${latest.date}) 融资余额 ${round2(latest._bal)}亿 · 60日回撤 ${dd60Pct >= 0 ? '+' : ''}${dd60Pct}% (Q=${qDd.value}) · 20日增速 ${g20Pct >= 0 ? '+' : ''}${g20Pct}% (Q=${qG.value})`,
    limitation: partialWarmup
      ? `D1 两融 Q_prior 当前有效先验样本 ${minSamples} 日（未满 252 日，严格无前视扩展分位）。`
      : null,
  };
}

/**
 * D2 市场宽度扭转（核心门, 30%）:
 * - 读取 bottom_diagnostics.py 的严格无前视 250 日 NH/NL, hl, hl5, nlExhaustion, panicIn20d, Q_prior
 * - 仅在近 20 日出现过恐慌极值后，新低衰竭越明显 + hl5 低位拐头分越高；无恐慌极值时得分受限 (<50)
 * - 若 D2 < 50，外层强制对综合档位降半级
 */
function computeDimensionD2AtDate(breadthRow, targetDate, breadthMeta = {}) {
  const baseMeta = {
    id: 'D2',
    key: 'breadth_reversal',
    name: '市场宽度扭转（核心门）',
    weight: DIMENSION_WEIGHTS.D2,
    lagRule: '当日盘后全A 250日口径',
  };

  if (!breadthRow || breadthRow.hl == null || !Number.isFinite(Number(breadthRow.hl))) {
    const reasonText =
      breadthMeta?.reason === 'duckdb_not_found'
        ? '本地 DuckDB 行情库未就绪'
        : breadthMeta?.latestDayInsufficient
        ? `${targetDate} 全A覆盖率不足 85%（诚实降级，不前向填充）`
        : '全A 250日新高/新低宽度数据缺失或覆盖率 <85%';
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'missing',
      effectiveDate: breadthMeta?.latestValidDate || null,
      pendingDisclosure: false,
      metrics: {
        nh: null,
        nl: null,
        hl: null,
        hl5: null,
        nl5dAvg: null,
        nl60dPeak: null,
        nlExhaustion: null,
        qPriorHl: null,
        qPriorHl5: null,
        qPriorNlExhaust: null,
        panicIn20d: false,
        panicTriggerDate: null,
        coverageRatio: breadthMeta?.latestDateCoverageRatio ?? null,
      },
      detail: `${reasonText}，已并入缺口敏感性区间`,
      limitation: `D2 市场宽度扭转暂缺（${reasonText}），已并入敏感性区间且行动层宽度条件无法通过。`,
    };
  }

  const hl = Number(breadthRow.hl);
  const hl5 = breadthRow.hl5 != null && Number.isFinite(Number(breadthRow.hl5)) ? Number(breadthRow.hl5) : hl;
  const hl5Delta1d =
    breadthRow.hl5Delta1d != null && Number.isFinite(Number(breadthRow.hl5Delta1d)) ? Number(breadthRow.hl5Delta1d) : 0;
  const hl5Slope5d =
    breadthRow.hl5Slope5d != null && Number.isFinite(Number(breadthRow.hl5Slope5d)) ? Number(breadthRow.hl5Slope5d) : 0;
  const nlExhaustion =
    breadthRow.nlExhaustion != null && Number.isFinite(Number(breadthRow.nlExhaustion))
      ? clamp(Number(breadthRow.nlExhaustion), 0, 1)
      : 0;
  const qPriorHl =
    breadthRow.qPriorHl != null && Number.isFinite(Number(breadthRow.qPriorHl)) ? Number(breadthRow.qPriorHl) : null;
  const qPriorHl5 =
    breadthRow.qPriorHl5 != null && Number.isFinite(Number(breadthRow.qPriorHl5)) ? Number(breadthRow.qPriorHl5) : null;
  const qPriorNlExhaust =
    breadthRow.qPriorNlExhaust != null && Number.isFinite(Number(breadthRow.qPriorNlExhaust))
      ? Number(breadthRow.qPriorNlExhaust)
      : null;
  const panicIn20d = Boolean(breadthRow.panicIn20d);

  // Exhaustion component (55%): blends 252d Q_prior(exhaustion) with actual exhaustion magnitude
  const exhaustLevel = clamp(nlExhaustion * 100, 0, 100);
  const exhaustScore = qPriorNlExhaust != null ? 0.6 * qPriorNlExhaust + 0.4 * exhaustLevel : exhaustLevel;

  // Low-level hl5 turn component (45%): depressed hl5 level + turning upward
  const lowDepthScore =
    qPriorHl5 != null ? clamp(100 - qPriorHl5, 0, 100) : clamp(((0.5 - hl5) / 1.5) * 100, 0, 100);
  const turnScore = clamp(50 + hl5Slope5d * 120 + hl5Delta1d * 150, 0, 100);
  const hlTurnScore = 0.45 * lowDepthScore + 0.55 * turnScore;

  const rawReversal = clamp(0.55 * exhaustScore + 0.45 * hlTurnScore, 0, 100);
  // Only after a 20d panic extreme can breadth reversal confirm (>=50); otherwise cap strictly below 50
  const score = panicIn20d ? round2(rawReversal) : round2(Math.min(35, rawReversal * 0.45));

  const exhPct = round2(nlExhaustion * 100);
  const panicTag = panicIn20d
    ? `近20日有恐慌极值(${breadthRow.panicTriggerDate || '已触发'})`
    : '近20日无恐慌极值(上限锁<50)';

  return {
    ...baseMeta,
    score,
    available: true,
    status: 'ok',
    effectiveDate: breadthRow.date,
    pendingDisclosure: false,
    metrics: {
      nh: breadthRow.nh,
      nl: breadthRow.nl,
      hl: round4(hl),
      hl5: round4(hl5),
      hl5Delta1d: round4(hl5Delta1d),
      hl5Slope5d: round4(hl5Slope5d),
      nl5dAvg: breadthRow.nl5dAvg ?? null,
      nl60dPeak: breadthRow.nl60dPeak ?? null,
      nlExhaustion: round4(nlExhaustion),
      nlExhaustionPct: exhPct,
      qPriorHl,
      qPriorHl5,
      qPriorNlExhaust,
      panicIn20d,
      panicTriggerDate: breadthRow.panicTriggerDate || null,
      minHl20d: breadthRow.minHl20d ?? null,
      minHl5_20d: breadthRow.minHl5_20d ?? null,
      coverageRatio: breadthRow.coverageRatio ?? null,
      nValid: breadthRow.nValid ?? null,
      nExpected: breadthRow.nExpected ?? null,
    },
    detail: `250日新高 ${breadthRow.nh} / 新低 ${breadthRow.nl} · hl=${hl.toFixed(2)} · hl5=${hl5.toFixed(2)} · 新低衰竭 ${exhPct}% · ${panicTag}`,
    limitation:
      qPriorHl == null
        ? 'D2 宽度历史不足 252 日 Q_prior 预热，当前采用连续绝对量纲与低位斜率测算。'
        : null,
  };
}

/**
 * Align cyb & sh daily klines by matching date (strictly <= asOfDate) and precompute ratio / chg5.
 */
function buildAlignedCybShSeries(cybBars, shBars, asOfDate = null) {
  const shMap = new Map();
  for (const b of Array.isArray(shBars) ? shBars : []) {
    const d = normalizeIsoDate(b?.date);
    const c = Number(b?.close);
    if (!d || !Number.isFinite(c) || c <= 0) continue;
    if (asOfDate && d > asOfDate) continue;
    shMap.set(d, c);
  }
  const aligned = [];
  for (const b of Array.isArray(cybBars) ? cybBars : []) {
    const d = normalizeIsoDate(b?.date);
    const cybC = Number(b?.close);
    if (!d || !Number.isFinite(cybC) || cybC <= 0) continue;
    if (asOfDate && d > asOfDate) continue;
    const shC = shMap.get(d);
    if (!Number.isFinite(shC) || shC <= 0) continue;
    aligned.push({ date: d, cybClose: cybC, shClose: shC, ratio: cybC / shC });
  }
  aligned.sort((a, b) => a.date.localeCompare(b.date));
  // Deduplicate by date keeping last
  const dedup = [];
  for (const row of aligned) {
    if (dedup.length && dedup[dedup.length - 1].date === row.date) dedup[dedup.length - 1] = row;
    else dedup.push(row);
  }
  return dedup;
}

/**
 * D3 成长/价值弹性拐点 (25%):
 * - ratio = cyb / sh (创业板指 / 上证指数)
 * - 60日先验分位 pct60（低分位 = 超跌偏离大）+ 5日变化率 chg5（拐头转正得分最高，继续加速杀跌时得分受压）
 */
function computeDimensionD3AtDate(alignedSeries, targetDate) {
  const baseMeta = {
    id: 'D3',
    key: 'growth_value_ratio',
    name: '成长/价值弹性拐点',
    weight: DIMENSION_WEIGHTS.D3,
    lagRule: '当日收盘指数日K',
  };

  const rows = (Array.isArray(alignedSeries) ? alignedSeries : []).filter((r) => r.date <= targetDate);
  if (rows.length < 61) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'missing',
      effectiveDate: rows.length ? rows[rows.length - 1].date : null,
      pendingDisclosure: false,
      metrics: { cybClose: null, shClose: null, ratio: null, pct60: null, chg5Pct: null, qPriorChg5: null },
      detail: `创业板/上证对齐日K仅 ${rows.length} 日 (<61日)，暂缺 60 日比价分位`,
      limitation: 'D3 创业板指/上证指数日K历史不足 61 日，已并入缺口敏感性区间。',
    };
  }

  const n = rows.length;
  const lastIdx = n - 1;
  const latest = rows[lastIdx];

  // Check if aligned series is stale relative to targetDate (>7 calendar days behind)
  const gapDays = calendarDaysBetween(latest.date, targetDate);
  if (gapDays != null && gapDays > 7) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'missing',
      effectiveDate: latest.date,
      pendingDisclosure: false,
      metrics: {
        cybClose: round2(latest.cybClose),
        shClose: round2(latest.shClose),
        ratio: round4(latest.ratio),
        pct60: null,
        chg5Pct: null,
        qPriorChg5: null,
      },
      detail: `指数日K仅更新至 ${latest.date}，距 ${targetDate} 滞后过久`,
      limitation: `D3 成长/价值比价最新日K为 ${latest.date}，滞后于 ${targetDate}。`,
    };
  }

  const ratios = rows.map((r) => r.ratio);
  const chg5Arr = new Array(n).fill(NaN);
  for (let i = 5; i < n; i++) {
    if (ratios[i - 5] > 0) {
      chg5Arr[i] = (ratios[i] / ratios[i - 5] - 1) * 100;
    }
  }

  // Strictly causal 60-day prior percentile of cyb/sh ratio
  const pct60Res = computePriorPercentile(ratios, lastIdx, 60, 60);
  const pct252Res = computePriorPercentile(ratios, lastIdx, Q_PRIOR_WINDOW, Q_PRIOR_MIN_WARMUP);
  const chg5 = chg5Arr[lastIdx];
  const qChg5Res = computePriorPercentile(chg5Arr, lastIdx, Q_PRIOR_WINDOW, Q_PRIOR_MIN_WARMUP);

  if (pct60Res.value == null || !Number.isFinite(chg5)) {
    return {
      ...baseMeta,
      score: null,
      available: false,
      status: 'missing',
      effectiveDate: latest.date,
      pendingDisclosure: false,
      metrics: {
        cybClose: round2(latest.cybClose),
        shClose: round2(latest.shClose),
        ratio: round4(latest.ratio),
        pct60: pct60Res.value,
        chg5Pct: round2(chg5),
        qPriorChg5: qChg5Res.value,
      },
      detail: '成长/价值比价 60 日分位或 5 日变化率缺失',
      limitation: 'D3 成长/价值比价样本不足，已并入缺口敏感性区间。',
    };
  }

  const oversoldScore = clamp(100 - pct60Res.value, 0, 100);
  const slopeScore = qChg5Res.value != null ? qChg5Res.value : clamp(50 + chg5 * 12, 0, 100);
  const rawScore = 0.55 * oversoldScore + 0.45 * slopeScore;
  // Suppress score smoothly when cyb/sh is still accelerating downward (chg5 < 0)
  const turnDamp = chg5 >= 0 ? 1.0 : clamp(1.0 + chg5 / 6.0, 0.45, 1.0);
  const score = round2(clamp(rawScore * turnDamp, 0, 100));

  return {
    ...baseMeta,
    score,
    available: true,
    status: 'ok',
    effectiveDate: latest.date,
    pendingDisclosure: false,
    metrics: {
      cybClose: round2(latest.cybClose),
      shClose: round2(latest.shClose),
      ratio: round4(latest.ratio),
      pct60: pct60Res.value,
      qPrior252Ratio: pct252Res.value,
      chg5Pct: round2(chg5),
      qPriorChg5: qChg5Res.value,
      turnDamp: round2(turnDamp),
    },
    detail: `创/上比价 ${round4(latest.ratio)} · 60日分位 ${pct60Res.value}% · 5日斜率 ${chg5 >= 0 ? '+' : ''}${round2(chg5)}%`,
    limitation:
      qChg5Res.value == null
        ? 'D3 比价 5 日变化率历史不足 40 日 Q_prior 预热，采用连续线性斜率映射。'
        : null,
  };
}

/**
 * Aggregate CORE_20_BROAD_ETFS official post-close share changes strictly up to targetDate.
 * STRICTLY ignores `sourceKind === 'public_snapshot'` (intraday estimates) and NEVER attributes named buyers.
 */
function aggregateBroadEtfOfficialSharesAtDate(etfStore, targetDate) {
  const byCode = etfStore && typeof etfStore === 'object' && etfStore.byCode ? etfStore.byCode : {};
  let coveredEtfCount = 0;
  let excludedSnapshotRows = 0;
  let totalFlow5dYi = 0;
  let flow5dCount = 0;
  let totalFlow20dYi = 0;
  let flow20dCount = 0;
  const growth5dList = [];
  const growth20dList = [];
  let latestOfficialDate = null;

  for (const etf of CORE_20_BROAD_ETFS) {
    const rawRows = Array.isArray(byCode[etf.code]) ? byCode[etf.code] : [];
    if (!rawRows.length) continue;

    const officialRows = [];
    for (const r of rawRows) {
      if (!r || typeof r !== 'object') continue;
      if (r.sourceKind === 'public_snapshot') {
        excludedSnapshotRows += 1;
        continue;
      }
      const dt = normalizeIsoDate(r.date);
      if (!dt || dt > targetDate) continue;
      officialRows.push(r);
    }
    if (officialRows.length < 2) continue;

    const flow = computeOfficialShareFlow(officialRows, { todayDate: targetDate });
    if (!flow || !flow.officialAsOfDate) continue;
    const gapDays = calendarDaysBetween(flow.officialAsOfDate, targetDate);
    if (gapDays == null || gapDays > 7) continue;

    const validSeries = (flow.series || []).filter(
      (s) => s && s.status !== '不可比' && Number.isFinite(Number(s.netShareChangePct))
    );
    if (!validSeries.length) continue;

    coveredEtfCount += 1;
    if (!latestOfficialDate || flow.officialAsOfDate > latestOfficialDate) {
      latestOfficialDate = flow.officialAsOfDate;
    }

    const last5 = validSeries.slice(-5);
    const last20 = validSeries.slice(-20);
    const g5 = last5.reduce((acc, x) => acc + Number(x.netShareChangePct || 0), 0);
    const g20 = last20.reduce((acc, x) => acc + Number(x.netShareChangePct || 0), 0);
    growth5dList.push(g5);
    growth20dList.push(g20);

    if (flow.flow5dYi != null && Number.isFinite(Number(flow.flow5dYi))) {
      totalFlow5dYi += Number(flow.flow5dYi);
      flow5dCount += 1;
    }
    if (flow.flow20dYi != null && Number.isFinite(Number(flow.flow20dYi))) {
      totalFlow20dYi += Number(flow.flow20dYi);
      flow20dCount += 1;
    }
  }

  if (coveredEtfCount < 3) {
    return {
      available: false,
      coveredEtfCount,
      totalBroadEtfs: CORE_20_BROAD_ETFS.length,
      excludedSnapshotRows,
      latestOfficialDate,
      shareGrowth5dPct: null,
      shareGrowth20dPct: null,
      flow5dYi: null,
      flow20dYi: null,
      score: null,
    };
  }

  const avgGrowth5dPct = round2(growth5dList.reduce((a, b) => a + b, 0) / growth5dList.length);
  const avgGrowth20dPct = round2(growth20dList.reduce((a, b) => a + b, 0) / growth20dList.length);
  // Smooth continuous score: positive 20d/5d official share expansion -> higher mid-term support score
  const etfScore = round2(clamp(50 + avgGrowth20dPct * 10 + avgGrowth5dPct * 14, 0, 100));

  return {
    available: true,
    coveredEtfCount,
    totalBroadEtfs: CORE_20_BROAD_ETFS.length,
    excludedSnapshotRows,
    latestOfficialDate,
    shareGrowth5dPct: avgGrowth5dPct,
    shareGrowth20dPct: avgGrowth20dPct,
    flow5dYi: flow5dCount > 0 ? round2(totalFlow5dYi) : null,
    flow20dYi: flow20dCount > 0 ? round2(totalFlow20dYi) : null,
    score: etfScore,
  };
}

/**
 * D4 宽基ETF官方盘后份额与客观上攻成交额占比F斜率 (20%):
 * - 4A (10%): 20只宽基ETF盘后官方份额 5d/20d 累计净变化（绝不混用盘中估算，严禁臆断买方机构身份）
 * - 4B (10%): 全A客观上攻成交额占比 F 的 5日变化率及当日承接强度
 */
function computeDimensionD4AtDate(etfStore, breadthRow, targetDate) {
  const baseMeta = {
    id: 'D4',
    key: 'etf_and_flow_support',
    name: '宽基ETF份额与客观量价承接',
    weight: DIMENSION_WEIGHTS.D4,
    lagRule: 'ETF官方盘后份额 + 当日全A上攻占比F',
  };

  const etfAgg = aggregateBroadEtfOfficialSharesAtDate(etfStore, targetDate);

  const fRaw =
    breadthRow && breadthRow.fRaw != null && Number.isFinite(Number(breadthRow.fRaw)) ? Number(breadthRow.fRaw) : null;
  const f5d =
    breadthRow && breadthRow.f5d != null && Number.isFinite(Number(breadthRow.f5d)) ? Number(breadthRow.f5d) : null;
  const f5dSlope5d =
    breadthRow && breadthRow.f5dSlope5d != null && Number.isFinite(Number(breadthRow.f5dSlope5d))
      ? Number(breadthRow.f5dSlope5d)
      : null;
  const f5dDelta1d =
    breadthRow && breadthRow.f5dDelta1d != null && Number.isFinite(Number(breadthRow.f5dDelta1d))
      ? Number(breadthRow.f5dDelta1d)
      : null;
  const f5dPrevDelta1d =
    breadthRow && breadthRow.f5dPrevDelta1d != null && Number.isFinite(Number(breadthRow.f5dPrevDelta1d))
      ? Number(breadthRow.f5dPrevDelta1d)
      : null;
  const qPriorF5dSlope =
    breadthRow && breadthRow.qPriorF5dSlope != null && Number.isFinite(Number(breadthRow.qPriorF5dSlope))
      ? Number(breadthRow.qPriorF5dSlope)
      : null;
  const f5dTurnedPositive = Boolean(
    breadthRow?.f5dTurnedPositive ||
    (f5dDelta1d != null && f5dPrevDelta1d != null && f5dDelta1d > 0 && f5dPrevDelta1d <= 0)
  );

  let flowScore = null;
  const flowAvail = fRaw != null && (f5dSlope5d != null || f5d != null);
  if (flowAvail) {
    const slopeComponent =
      qPriorF5dSlope != null
        ? qPriorF5dSlope
        : f5dSlope5d != null
        ? clamp(50 + f5dSlope5d * 2.5, 0, 100)
        : clamp(f5d, 0, 100);
    const dayComponent = clamp(fRaw, 0, 100);
    flowScore = round2(clamp(0.65 * slopeComponent + 0.35 * dayComponent, 0, 100));
  }

  const metrics = {
    etfOfficialAvailable: etfAgg.available,
    etfCoveredCount: etfAgg.coveredEtfCount,
    etfTotalBroad: etfAgg.totalBroadEtfs,
    etfOfficialDate: etfAgg.latestOfficialDate,
    etfExcludedIntradaySnapshots: etfAgg.excludedSnapshotRows,
    etfShareGrowth5dPct: etfAgg.shareGrowth5dPct,
    etfShareGrowth20dPct: etfAgg.shareGrowth20dPct,
    etfFlow5dYi: etfAgg.flow5dYi,
    etfFlow20dYi: etfAgg.flow20dYi,
    etfSubScore: etfAgg.score,
    flowAvailable: flowAvail,
    fRaw,
    f5d,
    f5dSlope5d,
    f5dDelta1d,
    f5dPrevDelta1d,
    qPriorF5dSlope,
    f5dTurnedPositive,
    flowSubScore: flowScore,
  };

  if (etfAgg.available && flowAvail) {
    const score = round2(0.5 * etfAgg.score + 0.5 * flowScore);
    const flowYiText = etfAgg.flow20dYi != null ? ` (20日净申赎 ${etfAgg.flow20dYi >= 0 ? '+' : ''}${etfAgg.flow20dYi}亿)` : '';
    return {
      ...baseMeta,
      score,
      available: true,
      status: 'ok',
      effectiveDate: breadthRow?.date || etfAgg.latestOfficialDate,
      pendingDisclosure: false,
      metrics,
      detail: `宽基ETF官方份额(${etfAgg.coveredEtfCount}/${etfAgg.totalBroadEtfs}只) 20日 ${etfAgg.shareGrowth20dPct >= 0 ? '+' : ''}${etfAgg.shareGrowth20dPct}%${flowYiText} · 全A上攻占比 F=${fRaw}% (5日斜率 ${f5dSlope5d != null ? (f5dSlope5d >= 0 ? '+' : '') + f5dSlope5d : '--'})`,
      limitation: null,
    };
  }

  if (flowAvail && !etfAgg.available) {
    return {
      ...baseMeta,
      score: flowScore,
      available: true,
      status: 'partial',
      missingSubWeight: DIMENSION_WEIGHTS.D4 * 0.5,
      missingSubId: 'D4_etf_shares',
      missingSubLabel: 'D4(宽基ETF官方盘后份额)',
      effectiveDate: breadthRow?.date || null,
      pendingDisclosure: true,
      metrics,
      detail: `全A上攻占比 F=${fRaw}% (5日斜率 ${f5dSlope5d != null ? (f5dSlope5d >= 0 ? '+' : '') + f5dSlope5d : '--'}) · 宽基ETF官方份额覆盖不足(${etfAgg.coveredEtfCount}/${etfAgg.totalBroadEtfs}只，已计入敏感性区间)`,
      limitation: `D4 宽基ETF盘后官方份额有效覆盖仅 ${etfAgg.coveredEtfCount}/${etfAgg.totalBroadEtfs} 只（已严格隔离盘中估算快照），缺失子权重(10%)已并入敏感性区间。`,
    };
  }

  if (etfAgg.available && !flowAvail) {
    return {
      ...baseMeta,
      score: etfAgg.score,
      available: true,
      status: 'partial',
      missingSubWeight: DIMENSION_WEIGHTS.D4 * 0.5,
      missingSubId: 'D4_flow_f',
      missingSubLabel: 'D4(全A上攻成交额占比F)',
      effectiveDate: etfAgg.latestOfficialDate,
      pendingDisclosure: false,
      metrics,
      detail: `宽基ETF官方份额(${etfAgg.coveredEtfCount}/${etfAgg.totalBroadEtfs}只) 20日 ${etfAgg.shareGrowth20dPct >= 0 ? '+' : ''}${etfAgg.shareGrowth20dPct}% · 全A上攻占比F暂缺(已计入敏感性区间)`,
      limitation: 'D4 全A客观上攻成交额占比 F 暂缺，缺失子权重(10%)已并入敏感性区间。',
    };
  }

  return {
    ...baseMeta,
    score: null,
    available: false,
    status: 'missing',
    effectiveDate: etfAgg.latestOfficialDate || null,
    pendingDisclosure: true,
    metrics,
    detail: `宽基ETF官方份额(${etfAgg.coveredEtfCount}/${etfAgg.totalBroadEtfs}只)与全A上攻占比F均暂缺，已并入缺口敏感性区间`,
    limitation: 'D4 宽基ETF盘后官方份额与全A上攻成交额占比 F 均暂缺，已并入缺口敏感性区间。',
  };
}

// ============================================================================
// Action Layer: Strict 5-Condition Same-Day Conjunction Checklist
// ============================================================================

function evaluateTriggerChecklist({ d1, d2, d3, d4 }) {
  // Condition 1: 前置恐慌极值
  const c1Avail = Boolean(d2?.available);
  const c1Passed = Boolean(c1Avail && d2.metrics?.panicIn20d === true);
  const c1 = {
    id: 'panic_extreme_20d',
    index: 1,
    name: '前置恐慌极值',
    rule: '近20个交易日内曾出现单日 hl ≤ -0.80 或 hl5 ≤ -0.60 或 Q_prior(hl) ≤ 5%',
    passed: c1Passed,
    status: !c1Avail ? 'missing' : c1Passed ? 'passed' : 'failed',
    actualText: !c1Avail
      ? 'D2 全A宽度暂缺，无法验证前置恐慌极值'
      : c1Passed
      ? `已出现（触发日 ${d2.metrics.panicTriggerDate || d2.effectiveDate} · 20日最低 hl=${d2.metrics.minHl20d ?? '--'} / hl5=${d2.metrics.minHl5_20d ?? '--'}）`
      : `未触发（20日最低 hl=${d2.metrics.minHl20d ?? '--'}，hl5=${d2.metrics.minHl5_20d ?? '--'}）`,
    value: d2?.metrics?.minHl20d ?? null,
  };

  // Condition 2: 客观资金止血
  const fRaw = d4?.metrics?.fRaw ?? null;
  const f5dTurned = Boolean(d4?.metrics?.f5dTurnedPositive);
  const c2Avail = fRaw != null || d4?.metrics?.f5dDelta1d != null;
  const c2Passed = Boolean(c2Avail && ((fRaw != null && fRaw >= 55) || f5dTurned));
  const c2 = {
    id: 'flow_stabilization',
    index: 2,
    name: '客观资金止血',
    rule: '当日全A上攻成交额占比 F_day ≥ 55% 或 F_5d 斜率由负转正',
    passed: c2Passed,
    status: !c2Avail ? 'missing' : c2Passed ? 'passed' : 'failed',
    actualText: !c2Avail
      ? '全A上攻成交额占比 F 暂缺'
      : c2Passed
      ? `已止血（F_day=${fRaw != null ? fRaw + '%' : '--'}${f5dTurned ? ' · F_5d斜率由负转正' : ''}）`
      : `未止血（F_day=${fRaw != null ? fRaw + '%' : '--'}，F_5d日变=${d4?.metrics?.f5dDelta1d != null ? (d4.metrics.f5dDelta1d >= 0 ? '+' : '') + d4.metrics.f5dDelta1d : '--'}）`,
    value: fRaw,
  };

  // Condition 3: 底部共振项 >= 1 (新低衰竭 >= 60% OR cyb/sh 5d chg > 0)
  const nlExh = d2?.available ? d2.metrics?.nlExhaustion : null;
  const nlPeak = d2?.available ? d2.metrics?.nl60dPeak : null;
  const exhHit = Boolean(nlExh != null && nlPeak != null && nlPeak >= 1 && nlExh >= 0.6);
  const chg5 = d3?.available ? d3.metrics?.chg5Pct : null;
  const ratioHit = Boolean(chg5 != null && chg5 > 0);
  const c3Avail = Boolean(d2?.available || d3?.available);
  const c3Passed = Boolean(c3Avail && (exhHit || ratioHit));
  const resonanceHits = [];
  if (exhHit) resonanceHits.push(`新低衰竭 ${round2(nlExh * 100)}% ≥ 60%`);
  if (ratioHit) resonanceHits.push(`创/上比价5日 +${chg5}% > 0`);
  const c3 = {
    id: 'bottom_resonance',
    index: 3,
    name: '底部共振项 ≥ 1',
    rule: '5日均新低较60日峰值回落 ≥ 60%（新低衰竭），或 创/上比价5日变化率 > 0',
    passed: c3Passed,
    status: !c3Avail ? 'missing' : c3Passed ? 'passed' : 'failed',
    actualText: !c3Avail
      ? '新低衰竭与创/上比价均暂缺'
      : c3Passed
      ? `命中 ${resonanceHits.length} 项：${resonanceHits.join('；')}`
      : `均未满足（新低衰竭=${nlExh != null ? round2(nlExh * 100) + '%' : '缺'}，创/上5日=${chg5 != null ? chg5 + '%' : '缺'}）`,
    value: resonanceHits.length,
  };

  // Condition 4: 杠杆出清充分 (D1 >= 55)
  const c4Avail = Boolean(d1?.available && d1?.score != null);
  const c4Passed = Boolean(c4Avail && d1.score >= 55);
  const c4 = {
    id: 'leverage_cleared',
    index: 4,
    name: '杠杆出清充分',
    rule: 'D1 杠杆出清度 ≥ 55（严格按 T-1 两融披露计算）',
    passed: c4Passed,
    status: !c4Avail ? (d1?.pendingDisclosure ? 'pending' : 'missing') : c4Passed ? 'passed' : 'failed',
    actualText: !c4Avail
      ? d1?.pendingDisclosure
        ? 'T-1 两融暂未披露 (pending)，不可视作通过'
        : 'D1 两融数据暂缺'
      : `D1 = ${d1.score} 分（${c4Passed ? '≥ 55 达标' : '< 55 未达标'}，T-1=${d1.effectiveDate}）`,
    value: d1?.score ?? null,
  };

  // Condition 5: 恐慌余波仍在 (nl >= 30 OR hl <= 0)
  const nlToday = d2?.available ? d2.metrics?.nl : null;
  const hlToday = d2?.available ? d2.metrics?.hl : null;
  const c5Avail = Boolean(d2?.available && nlToday != null && hlToday != null);
  const c5Passed = Boolean(c5Avail && (nlToday >= 30 || hlToday <= 0));
  const c5 = {
    id: 'panic_aftermath_still_present',
    index: 5,
    name: '恐慌余波仍在（防追高）',
    rule: '当日 250 日新低 ≥ 30 家 或 hl ≤ 0（防止反弹走远后追高误判）',
    passed: c5Passed,
    status: !c5Avail ? 'missing' : c5Passed ? 'passed' : 'failed',
    actualText: !c5Avail
      ? 'D2 全A 250日新低暂缺'
      : c5Passed
      ? `满足（当日新低 ${nlToday} 家，hl=${Number(hlToday).toFixed(2)}）`
      : `已走远（当日新低仅 ${nlToday} 家 < 30 且 hl=${Number(hlToday).toFixed(2)} > 0，不宜左侧追高）`,
    value: nlToday,
  };

  const checklist = [c1, c2, c3, c4, c5].map((item) => ({
    ...item,
    valueText: item.actualText,
  }));
  const triggerPassedCount = checklist.filter((c) => c.passed).length;
  const triggerReady = triggerPassedCount === checklist.length;
  return {
    triggerChecklist: checklist,
    triggerPassedCount,
    triggerTotalCount: checklist.length,
    triggerReady,
    actionVerdict: triggerReady
      ? '左侧买点五条件同日全通过（5/5 绿灯 · 仍须服从仓位上限与止损纪律）'
      : `暂不触发买点（${triggerPassedCount}/5 条件满足，五条件须同日全部满足、缺一不可）`,
  };
}

// ============================================================================
// Python Subprocess Bridge (Strictly Read-Only DuckDB)
// ============================================================================

const activeBottomDiagChildren = new Map();

function killBottomDiagChildTree(pid, { grouped = false, onExit = false } = {}) {
  if (!pid || !Number.isFinite(pid)) return;
  const fallbackKill = () => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  };
  try {
    if (IS_WIN) {
      if (onExit) {
        const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 3000,
          stdio: 'ignore',
        });
        if (res.error || res.status !== 0) fallbackKill();
        return;
      }
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', fallbackKill);
      killer.once('close', (code) => {
        if (code !== 0) fallbackKill();
      });
      killer.unref?.();
    } else {
      try {
        process.kill(grouped ? -pid : pid, 'SIGKILL');
      } catch {
        fallbackKill();
      }
    }
  } catch {
    fallbackKill();
  }
}

function registerBottomDiagChild(child, { grouped = false } = {}) {
  if (!child || !child.pid) return () => {};
  activeBottomDiagChildren.set(child, { pid: child.pid, grouped: Boolean(grouped) });
  const unregister = () => {
    activeBottomDiagChildren.delete(child);
  };
  child.once('exit', unregister);
  child.once('close', unregister);
  child.once('error', unregister);
  return unregister;
}

process.on('exit', () => {
  for (const [child, entry] of activeBottomDiagChildren.entries()) {
    if (!entry?.pid || child.exitCode !== null) continue;
    killBottomDiagChildTree(entry.pid, { grouped: entry.grouped, onExit: true });
  }
  activeBottomDiagChildren.clear();
});

function resolveBottomDiagPythonBin(overridePythonPath = null) {
  if (overridePythonPath && String(overridePythonPath).trim()) {
    return String(overridePythonPath).trim();
  }
  try {
    const quantBridge = require('./quant-bridge.cjs');
    if (typeof quantBridge.resolvePythonExecutable === 'function') {
      const probed = quantBridge.resolvePythonExecutable();
      if (probed?.found && probed.executable) return probed.executable;
    }
  } catch {
    // fallback below
  }
  if (process.env.SRW_PYTHON_BIN && fs.existsSync(process.env.SRW_PYTHON_BIN)) {
    return process.env.SRW_PYTHON_BIN;
  }
  const fromTempEngine = resolvePythonBin();
  if (fromTempEngine) return fromTempEngine;
  if (fs.existsSync(VENV_PYTHON)) return VENV_PYTHON;
  return null;
}

async function invokePythonBottomDiagnostics({
  dataDir,
  days = 90,
  asOfDate = null,
  timeoutMs = 45000,
  lockRoot = '',
  pythonBin = null,
  closeGraceMs = 3000,
  spawnImpl = null,
  scriptArgs = null,
} = {}) {
  const pyBin = resolveBottomDiagPythonBin(pythonBin);
  if (!pyBin) {
    return { ok: false, basis: 'insufficient', reason: 'python_env_unavailable', series: [], history20d: [] };
  }
  const targetDataDir = path.resolve(String(dataDir || getQuantDataDir()));
  const marketDbPath = path.join(targetDataDir, 'duckdb', 'market.duckdb');
  if (typeof spawnImpl !== 'function' && !fs.existsSync(marketDbPath)) {
    return { ok: false, basis: 'insufficient', reason: 'duckdb_not_found', series: [], history20d: [] };
  }

  const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  const effCloseGraceMs = Math.max(200, Math.min(10000, Number(closeGraceMs) || 3000));

  return withDbHandoffLock(
    [marketDbPath],
    { mode: 'read', owner: 'bottom_diagnostics', timeoutMs, ...(lockRoot ? { lockRoot } : {}) },
    async ({ handoffEnv }) =>
      new Promise((resolve) => {
        const env = {
          ...process.env,
          PYTHONPATH: process.env.PYTHONPATH ? `${ENGINE_ROOT}${path.delimiter}${process.env.PYTHONPATH}` : ENGINE_ROOT,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONDONTWRITEBYTECODE: '1',
          ...handoffEnv,
        };
        const args = Array.isArray(scriptArgs)
          ? scriptArgs
          : [
              '-B',
              '-m',
              'quant_engine.core.bottom_diagnostics',
              '--data-dir',
              targetDataDir,
              '--pool',
              'cn_all',
              '--days',
              String(days),
              ...(asOfDate ? ['--as-of', asOfDate] : []),
            ];

        let settled = false;
        let closed = false;
        let timedOut = false;
        let timer = null;
        let closeGraceTimer = null;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (closeGraceTimer) {
            clearTimeout(closeGraceTimer);
            closeGraceTimer = null;
          }
          resolve(val);
        };

        let child;
        try {
          child = spawnFn(pyBin, args, {
            cwd: ENGINE_ROOT,
            env,
            windowsHide: true,
            detached: !IS_WIN,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (err) {
          return finish({
            ok: false,
            basis: 'insufficient',
            reason: `python_spawn_failed: ${err.message}`,
            series: [],
            history20d: [],
          });
        }
        registerBottomDiagChild(child, { grouped: !IS_WIN });

        const chunks = [];
        let bytes = 0;
        let stderrTail = '';
        const timeoutPayload = {
          ok: false,
          basis: 'insufficient',
          reason: 'python_timeout',
          series: [],
          history20d: [],
        };

        timer = setTimeout(() => {
          timedOut = true;
          killBottomDiagChildTree(child.pid, { grouped: !IS_WIN });
          if (closed || child.exitCode !== null) {
            finish(timeoutPayload);
            return;
          }
          closeGraceTimer = setTimeout(() => finish(timeoutPayload), effCloseGraceMs);
          if (typeof closeGraceTimer.unref === 'function') closeGraceTimer.unref();
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        child.stdout?.on('data', (c) => {
          bytes += c.length;
          if (bytes <= 8 * 1024 * 1024) chunks.push(c);
        });
        // Continuously drain stderr to eliminate pipe backpressure deadlock
        child.stderr?.on('data', (c) => {
          stderrTail = (stderrTail + c.toString('utf8')).slice(-4096);
        });
        child.on('error', (err) => {
          closed = true;
          finish(
            timedOut
              ? timeoutPayload
              : { ok: false, basis: 'insufficient', reason: `python_error: ${err.message}`, series: [], history20d: [] }
          );
        });
        child.once('close', (code) => {
          closed = true;
          if (timedOut) {
            return finish(timeoutPayload);
          }
          if (code !== 0) {
            const errNote = stderrTail.trim().slice(-240);
            return finish({
              ok: false,
              basis: 'insufficient',
              reason: errNote ? `python_exit_${code}: ${errNote}` : `python_exit_${code}`,
              series: [],
              history20d: [],
            });
          }
          try {
            const text = Buffer.concat(chunks).toString('utf8').trim();
            const lastLine = text.split(/\r?\n/).filter(Boolean).at(-1) || '';
            const parsed = JSON.parse(lastLine);
            if (parsed && typeof parsed === 'object') return finish(parsed);
          } catch {
            // ignore parse failure
          }
          finish({ ok: false, basis: 'insufficient', reason: 'python_invalid_json', series: [], history20d: [] });
        });
      })
  );
}

// ============================================================================
// Main Orchestrator: getBottomDiagnostics
// ============================================================================

async function computeBottomDiagnosticsUncached({ asOfDate, forceRefresh, market }, deps = {}) {
  const mkt = String(market || 'CN').trim().toUpperCase();
  const normAsOf = normalizeIsoDate(asOfDate);
  const computedAt = nowOffsetISO();

  if (mkt !== 'CN') {
    return {
      ok: true,
      market: mkt,
      supported: false,
      asOfDate: normAsOf,
      computedAt,
      reason: '低温底部诊断与左侧抄底五条件核对卡当前仅面向 A 股全市场 (CN)',
      soilScore: null,
      tier: 'unavailable',
      tierLabel: '仅支持 A 股 (CN)',
      breadthDemoted: false,
      sensitivityBand: null,
      dimensions: [],
      triggerChecklist: [],
      triggerPassedCount: 0,
      triggerTotalCount: 5,
      triggerReady: false,
      history20d: [],
      pitDisclaimer: PIT_DISCLAIMER,
      limitations: ['当前市场非 CN，暂不运行 A 股两融与全 A 250 日新低底部诊断。'],
    };
  }

  const cybDef = INDEX_CATALOG.CN.find((x) => x.id === 'cyb');
  const shDef = INDEX_CATALOG.CN.find((x) => x.id === 'sh');

  const fetchMarginFn =
    typeof deps.marginHistoryProvider === 'function'
      ? () => deps.marginHistoryProvider({ limit: 360, asOfDate: normAsOf, forceRefresh })
      : () => require('./market-supplement-fetcher.cjs').fetchMarketMarginHistory(360, { asOfDate: normAsOf, forceRefresh });

  const fetchBreadthFn =
    typeof deps.breadthDiagnosticsProvider === 'function'
      ? () => deps.breadthDiagnosticsProvider({ days: 90, asOfDate: normAsOf })
      : () => invokePythonBottomDiagnostics({ days: 90, asOfDate: normAsOf });

  const todayIso = nowOffsetISO().slice(0, 10);
  const isHistoricalAsOf = Boolean(normAsOf && normAsOf < todayIso);
  const histGapDays = isHistoricalAsOf ? Math.max(0, calendarDaysBetween(normAsOf, todayIso) || 0) : 0;
  const klineLimit = isHistoricalAsOf ? Math.min(2500, Math.max(420, 420 + Math.ceil(histGapDays * 0.8))) : 420;
  const klineOpts = {
    force: Boolean(forceRefresh),
    ...(normAsOf ? { asOfDate: normAsOf, endDate: normAsOf } : {}),
  };

  const fetchKlinesFn =
    typeof deps.indexKlinesProvider === 'function'
      ? (def) => deps.indexKlinesProvider(def, 'day', klineLimit, klineOpts)
      : async (def) => {
          if (isHistoricalAsOf) {
            try {
              const { fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');
              const primarySecid = def.emSecids?.[0] || def.secid;
              const pitBars = await fetchMultiTimeframeKlines(primarySecid, 'CN', 'day', 420, {
                asOfDate: normAsOf,
                endDate: normAsOf,
                replayOnly: true,
              });
              if (Array.isArray(pitBars) && pitBars.length >= 61) {
                return { bars: pitBars };
              }
            } catch {
              // Fall back to fetchIndexKlines with expanded limit
            }
          }
          return fetchIndexKlines(def, 'day', klineLimit, klineOpts);
        };

  const loadEtfStoreFn =
    typeof deps.etfShareStoreProvider === 'function'
      ? () => deps.etfShareStoreProvider({ asOfDate: normAsOf })
      : () => loadShareHistoryStore(workspaceStateFileReadOnly('etf-shares-history.local.json'));

  const [marginRes, breadthRes, cybSnap, shSnap, etfStore] = await Promise.all([
    Promise.resolve().then(fetchMarginFn).catch((e) => ({ ok: false, items: [], reason: e?.message || 'margin_error' })),
    Promise.resolve().then(fetchBreadthFn).catch((e) => ({ ok: false, basis: 'insufficient', reason: e?.message || 'breadth_error', series: [] })),
    Promise.resolve().then(() => fetchKlinesFn(cybDef)).catch(() => ({ bars: [] })),
    Promise.resolve().then(() => fetchKlinesFn(shDef)).catch(() => ({ bars: [] })),
    Promise.resolve().then(loadEtfStoreFn).catch(() => ({ updatedAt: null, metaByCode: {}, byCode: {} })),
  ]);

  const cybBars = Array.isArray(cybSnap?.bars) ? cybSnap.bars : Array.isArray(cybSnap) ? cybSnap : [];
  const shBars = Array.isArray(shSnap?.bars) ? shSnap.bars : Array.isArray(shSnap) ? shSnap : [];
  const alignedCybSh = buildAlignedCybShSeries(cybBars, shBars, normAsOf);

  const breadthSeries = Array.isArray(breadthRes?.series) ? breadthRes.series : [];
  const breadthByDate = new Map();
  for (const row of breadthSeries) {
    const d = normalizeIsoDate(row?.date);
    if (d && (!normAsOf || d <= normAsOf)) {
      breadthByDate.set(d, { ...row, date: d });
    }
  }

  const marginItems = Array.isArray(marginRes?.items) ? marginRes.items : [];

  // Build authoritative trading calendar timeline strictly <= normAsOf
  const tradingDateSet = new Set();
  for (const r of alignedCybSh) tradingDateSet.add(r.date);
  for (const d of breadthByDate.keys()) tradingDateSet.add(d);
  if (breadthRes?.panelLastDate) {
    const pld = normalizeIsoDate(breadthRes.panelLastDate);
    if (pld && (!normAsOf || pld <= normAsOf)) tradingDateSet.add(pld);
  }
  const tradingDates = [...tradingDateSet].sort();

  const rawRequestedAsOf =
    normAsOf ||
    (tradingDates.length ? tradingDates[tradingDates.length - 1] : null) ||
    normalizeIsoDate(marginRes?.latestAvailableDate) ||
    todayIso;

  // Snap weekend/holiday dates to the last real open trading date <= rawRequestedAsOf (never push phantom non-trading dates!)
  const calDatesUpToTarget = tradingDates.filter((d) => d <= rawRequestedAsOf);
  let effectiveTargetTradeDate = rawRequestedAsOf;
  if (calDatesUpToTarget.length > 0) {
    effectiveTargetTradeDate = calDatesUpToTarget[calDatesUpToTarget.length - 1];
  } else {
    calDatesUpToTarget.push(effectiveTargetTradeDate);
  }
  const snappedFromNonTradingDate = Boolean(rawRequestedAsOf && effectiveTargetTradeDate !== rawRequestedAsOf);

  const evalSingleDay = (targetDate, prevDate, isFinalTarget = false) => {
    const bRow = breadthByDate.get(targetDate) || null;
    const d1 = computeDimensionD1AtDate(marginItems, targetDate, prevDate);
    const d2 = computeDimensionD2AtDate(bRow, targetDate, isFinalTarget ? breadthRes : {});
    const d3 = computeDimensionD3AtDate(alignedCybSh, targetDate);
    const d4 = computeDimensionD4AtDate(etfStore, bRow, targetDate);
    const dimensions = [d1, d2, d3, d4];

    const triggerInfo = evaluateTriggerChecklist({ d1, d2, d3, d4 });
    const sensitivityBand = computeSensitivityBand(dimensions, triggerInfo.triggerReady);
    const tierInfo = classifySoilTier(sensitivityBand.baseScore, d2.score, d2.available);

    return {
      date: targetDate,
      soilScore: sensitivityBand.baseScore,
      sensitivityBand,
      tierInfo,
      dimensions,
      triggerInfo,
      bRow,
    };
  };

  // Compute last (HISTORY_PIT_DAYS + 4) trading days strictly PIT so MA5 is warm for all 20 returned points
  const pitWindowCount = HISTORY_PIT_DAYS + 4;
  const startCalIdx = Math.max(0, calDatesUpToTarget.length - pitWindowCount);
  const pitEvals = [];
  for (let i = startCalIdx; i < calDatesUpToTarget.length; i++) {
    const d = calDatesUpToTarget[i];
    const prevD = i > 0 ? calDatesUpToTarget[i - 1] : null;
    const isFinal = i === calDatesUpToTarget.length - 1;
    pitEvals.push(evalSingleDay(d, prevD, isFinal));
  }

  // Causal 5-day moving average of soilScore across PIT timeline
  const historyWithMa5 = pitEvals.map((ev, idx) => {
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, idx - 4); k <= idx; k++) {
      if (pitEvals[k].soilScore != null && Number.isFinite(pitEvals[k].soilScore)) {
        sum += pitEvals[k].soilScore;
        cnt += 1;
      }
    }
    const ma5 = cnt >= 3 ? round2(sum / cnt) : ev.soilScore;
    const [d1, d2, d3, d4] = ev.dimensions;
    return {
      date: ev.date,
      soilScore: ev.soilScore,
      ma5,
      minScore: ev.sensitivityBand.minScore,
      maxScore: ev.sensitivityBand.maxScore,
      d1: d1.score,
      d2: d2.score,
      d3: d3.score,
      d4: d4.score,
      tier: ev.tierInfo.tier,
      tierLabel: ev.tierInfo.tierLabel,
      breadthDemoted: ev.tierInfo.breadthDemoted,
      triggerPassedCount: ev.triggerInfo.triggerPassedCount,
      triggerReady: ev.triggerInfo.triggerReady,
      hl: ev.bRow?.hl ?? null,
      hl5: ev.bRow?.hl5 ?? null,
    };
  });

  const history20d = historyWithMa5.slice(-HISTORY_PIT_DAYS);
  const current = pitEvals[pitEvals.length - 1];
  const [curD1, curD2, curD3, curD4] = current.dimensions;

  const limitations = [];
  for (const dim of current.dimensions) {
    if (dim.limitation) limitations.push(dim.limitation);
  }
  if (current.tierInfo.breadthDemoted && current.tierInfo.breadthDemoteReason) {
    limitations.push(current.tierInfo.breadthDemoteReason);
  }
  if (current.sensitivityBand.crossesTier) {
    limitations.push('缺失维度的极端值将改变土壤分档位，决策务必按保守下界从严处理。');
  }
  limitations.push(
    '宽基ETF一级份额仅采用沪深交易所盘后官方口径（严格剔除盘中估算），反映客观净申赎规模，不做买方机构身份臆断。'
  );
  limitations.push(
    '本卡独立于市场温度 T (0.45P+0.35B+0.20F) 与 computePositionV2 正式仓位上限，仅作低温左侧环境观察与纪律核对参考。'
  );

  // Strip internal limitation/missingSub helper fields from clean public dimension items
  const publicDimensions = current.dimensions.map((d) => ({
    id: d.id,
    key: d.key,
    name: d.name,
    weight: d.weight,
    score: d.score,
    available: d.available,
    status: d.status,
    lagRule: d.lagRule,
    effectiveDate: d.effectiveDate,
    pendingDisclosure: d.pendingDisclosure,
    metrics: d.metrics,
    detail: d.detail,
  }));

  const soilScoreMa5 = history20d.length > 0 ? history20d[history20d.length - 1].ma5 : current.soilScore;

  return {
    ok: true,
    market: 'CN',
    supported: true,
    asOfDate: effectiveTargetTradeDate,
    effectiveTradeDate: effectiveTargetTradeDate,
    requestedAsOfDate: normAsOf || rawRequestedAsOf,
    snappedFromNonTradingDate,
    computedAt,
    soilScore: current.soilScore,
    soilScoreMa5,
    rawTier: current.tierInfo.rawTier,
    rawTierLabel: current.tierInfo.rawTierLabel,
    tier: current.tierInfo.tier,
    tierLabel: current.tierInfo.tierLabel,
    breadthDemoted: current.tierInfo.breadthDemoted,
    breadthDemoteReason: current.tierInfo.breadthDemoteReason,
    sensitivityBand: current.sensitivityBand,
    dimensions: publicDimensions,
    triggerChecklist: current.triggerInfo.triggerChecklist,
    triggerPassedCount: current.triggerInfo.triggerPassedCount,
    triggerTotalCount: current.triggerInfo.triggerTotalCount,
    triggerReady: current.triggerInfo.triggerReady,
    actionVerdict: current.triggerInfo.actionVerdict,
    history20d,
    pitDisclaimer: PIT_DISCLAIMER,
    limitations: [...new Set(limitations)],
    dataSources: {
      margin: {
        ok: Boolean(marginRes?.ok),
        effectiveDate: curD1.effectiveDate,
        lagRule: 'T-1',
        pendingDisclosure: curD1.pendingDisclosure,
        source: marginRes?.source || 'EastMoney 全市场两融历史 (RPTA_RZRQ_LSHJ)',
      },
      breadth: {
        ok: curD2.available,
        basis: breadthRes?.basis || 'insufficient',
        effectiveDate: curD2.effectiveDate,
        coverageRatio: curD2.metrics?.coverageRatio ?? null,
        isPit: Boolean(breadthRes?.isPit),
      },
      ratio: {
        ok: curD3.available,
        effectiveDate: curD3.effectiveDate,
        cybClose: curD3.metrics?.cybClose ?? null,
        shClose: curD3.metrics?.shClose ?? null,
        ratio: curD3.metrics?.ratio ?? null,
      },
      etfOfficial: {
        ok: Boolean(curD4.metrics?.etfOfficialAvailable),
        effectiveDate: curD4.metrics?.etfOfficialDate ?? null,
        coveredEtfCount: curD4.metrics?.etfCoveredCount ?? 0,
        totalBroadEtfs: CORE_20_BROAD_ETFS.length,
        basis: 'official_post_close_only',
      },
      flowF: {
        ok: Boolean(curD4.metrics?.flowAvailable),
        effectiveDate: curD2.effectiveDate,
        fRaw: curD4.metrics?.fRaw ?? null,
        f5d: curD4.metrics?.f5d ?? null,
      },
    },
  };
}

async function getBottomDiagnostics({ asOfDate = null, forceRefresh = false, market = 'CN' } = {}, deps = {}) {
  const hasCustomDeps = Boolean(deps && Object.keys(deps).length > 0);
  const normAsOf = normalizeIsoDate(asOfDate);
  const mkt = String(market || 'CN').trim().toUpperCase();

  if (hasCustomDeps) {
    return computeBottomDiagnosticsUncached({ asOfDate: normAsOf, forceRefresh, market: mkt }, deps);
  }

  const key = `bottom_diag::${mkt}::${normAsOf || 'latest'}`;
  return diagnosticsCache.singleflight(
    key,
    3 * 60 * 1000,
    () => computeBottomDiagnosticsUncached({ asOfDate: normAsOf, forceRefresh, market: mkt }, {}),
    { force: Boolean(forceRefresh), negTtlMs: 20 * 1000 }
  );
}

module.exports = {
  DIMENSION_WEIGHTS,
  PIT_DISCLAIMER,
  getBottomDiagnostics,
  clearBottomDiagnosticsCache,
  computePriorPercentile,
  classifySoilTier,
  computeSensitivityBand,
  evaluateTriggerChecklist,
  computeDimensionD1AtDate,
  computeDimensionD2AtDate,
  computeDimensionD3AtDate,
  computeDimensionD4AtDate,
  aggregateBroadEtfOfficialSharesAtDate,
  resolveBottomDiagPythonBin,
  invokePythonBottomDiagnostics,
};
