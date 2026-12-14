'use strict';

/**
 * 短线高标龙头核心引擎（server/profit-effect-engine.cjs）
 *
 * 1) 非连板趋势高标观察池（严格与当日连板天梯互斥，三桶分流：沿5日线主升 / 断板反包二波 / 趋势中军新高）
 *    - 完整硬踢除（ST/次新/低流动性/死亡换手/小流通市值/伪概念/高回撤低阳线/派发长上影）
 *    - 强制异动红线覆盖（10日100% / 30日200% 余量，临近≤15pct沉底红标）
 *    - 空间高度双锚：max(连板高度, 趋势高标20日涨幅与新高位置)
 * 2) 四模式 × 概念题材赚钱效应归因矩阵（打板接力 / 半路追涨 / 低吸反核&首阴 / 趋势抱团）
 *    - 严守中位数（非均值）+ 红盘率 + p20/p80 + 样本量 n 门禁（打板 n>=15，低吸 n>=8，题材格 n>=5）
 *    - 09:15–09:35 竞价保护期（10:00 前绝不宣布模式冠军）
 *    - 每只股票严格单归属主模式，题材用真实热点概念（过滤 NON_THEME_CONCEPT_RE），按 median * log(n) 排序
 */

const fs = require('node:fs');
const { workspaceStateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');
const { computeIndicatorsFromKlines } = require('./technical-engine.cjs');
const {
  codeToSecid,
  formatYYYYMMDD,
  prevWeekdayYYYYMMDD,
  fetchCnBatchQuotes,
  fetchTopicPoolAll,
  isSameTopicPoolSnapshot,
  resolveTradeCalendarDates,
} = require('./market-fetcher.cjs');
const {
  fetchJson,
  fetchClistRows,
  computeSingleStockAnomaly,
  NON_THEME_CONCEPT_RE,
} = require('./short-term-engine.cjs');
const { classifyCnCode, getCnBoardPriceLimitPct, isStStockName, toEmSecid } = require('./cn-board-rules.cjs');

function isBseCode(code) {
  return Boolean(classifyCnCode(code)?.isBse);
}

function is20cmCode(code) {
  return Boolean(classifyCnCode(code)?.is20cm);
}

function isStOrDelistingName(name) {
  return isStStockName(name) || /退/i.test(String(name || ''));
}

const DEFAULT_TREND_CONFIG = {
  minGain20dPct: 20,
  maxGain20dPct: 90,
  minAvgAmt5dYi10cm: 6,
  minAvgAmt5dYi20cm: 4,
  maxTurnoverPct: 35,
  minFloatCapYi: 30,
  minPosBarRatio20d: 0.50,
  maxDrawdown20dPct: 25,
  maxMa5BiasPct: 9,
  overheatMa5BiasPct: 12,
  capacityAmtYi: 15,
  maxPerBucket: 8,
};

const cache = new Map();
function getCached(key, ttlMs) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.data;
  return null;
}
function setCached(key, data) {
  cache.set(key, { ts: Date.now(), data });
  return data;
}
function clearProfitEffectCaches() {
  cache.clear();
}

function evaluateChainDivergenceSafe(themeGroups, sectorQuoteMap) {
  try {
    const { evaluateThemeChainDivergence } = require('./three-channel-scanner.cjs');
    return evaluateThemeChainDivergence(themeGroups, sectorQuoteMap);
  } catch {
    return {
      items: [],
      byTheme: {},
      mainlineThemes: [],
      divergentThemes: [],
      collapsedThemes: [],
      summary: { total: 0, mainlineCount: 0, divergentCount: 0, collapsedCount: 0 },
    };
  }
}

function lookupChainDivergenceInfo(chainMap, conceptName, industryName) {
  if (!chainMap) return null;
  const keys = [String(conceptName || '').trim(), String(industryName || '').trim()].filter(Boolean);
  for (const k of keys) {
    if (chainMap instanceof Map && chainMap.has(k)) return chainMap.get(k);
    if (!(chainMap instanceof Map) && Object.prototype.hasOwnProperty.call(chainMap, k)) return chainMap[k];
    if (k.length >= 4) {
      const p4 = k.slice(0, 4);
      if (chainMap instanceof Map && chainMap.has(p4)) return chainMap.get(p4);
      if (!(chainMap instanceof Map) && Object.prototype.hasOwnProperty.call(chainMap, p4)) return chainMap[p4];
    }
  }
  return null;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}
function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function percentileOf(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  if (sortedAsc.length === 1) return round2(sortedAsc[0]);
  const pos = (sortedAsc.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return round2(sortedAsc[lo]);
  return round2(sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (pos - lo));
}

function computeDistStats(values) {
  const clean = (values || []).filter((v) => Number.isFinite(Number(v))).map(Number);
  if (!clean.length) {
    return { n: 0, medianPct: null, meanPct: null, winRatePct: null, p20Pct: null, p80Pct: null };
  }
  const s = [...clean].sort((a, b) => a - b);
  const meanPct = round2(clean.reduce((a, b) => a + b, 0) / clean.length);
  const winRatePct = round2((clean.filter((x) => x > 0).length / clean.length) * 100);
  return {
    n: clean.length,
    medianPct: percentileOf(s, 0.5),
    meanPct,
    winRatePct,
    p20Pct: percentileOf(s, 0.2),
    p80Pct: percentileOf(s, 0.8),
  };
}

// ============================================================================
// 1. 可调参数持久化（按工作空间隔离）
// ============================================================================

function getTrendConfigFile() {
  return workspaceStateFile('trend-highboard-config.local.json');
}

function sanitizeTrendConfig(raw = {}) {
  const clamp = (val, def, lo, hi) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, n));
  };
  return {
    minGain20dPct: clamp(raw.minGain20dPct, DEFAULT_TREND_CONFIG.minGain20dPct, 10, 80),
    maxGain20dPct: clamp(raw.maxGain20dPct, DEFAULT_TREND_CONFIG.maxGain20dPct, 40, 200),
    minAvgAmt5dYi10cm: clamp(raw.minAvgAmt5dYi10cm, DEFAULT_TREND_CONFIG.minAvgAmt5dYi10cm, 1, 50),
    minAvgAmt5dYi20cm: clamp(raw.minAvgAmt5dYi20cm, DEFAULT_TREND_CONFIG.minAvgAmt5dYi20cm, 1, 50),
    maxTurnoverPct: clamp(raw.maxTurnoverPct, DEFAULT_TREND_CONFIG.maxTurnoverPct, 10, 60),
    minFloatCapYi: clamp(raw.minFloatCapYi, DEFAULT_TREND_CONFIG.minFloatCapYi, 5, 500),
    minPosBarRatio20d: clamp(raw.minPosBarRatio20d, DEFAULT_TREND_CONFIG.minPosBarRatio20d, 0.35, 0.85),
    maxDrawdown20dPct: clamp(raw.maxDrawdown20dPct, DEFAULT_TREND_CONFIG.maxDrawdown20dPct, 6, 35),
    maxMa5BiasPct: clamp(raw.maxMa5BiasPct, DEFAULT_TREND_CONFIG.maxMa5BiasPct, 2, 15),
    overheatMa5BiasPct: clamp(raw.overheatMa5BiasPct, DEFAULT_TREND_CONFIG.overheatMa5BiasPct, 5, 20),
    capacityAmtYi: clamp(raw.capacityAmtYi, DEFAULT_TREND_CONFIG.capacityAmtYi, 5, 80),
    maxPerBucket: Math.round(clamp(raw.maxPerBucket, DEFAULT_TREND_CONFIG.maxPerBucket, 4, 20)),
  };
}

function loadTrendHighBoardConfig() {
  try {
    const p = getTrendConfigFile();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return sanitizeTrendConfig(parsed);
    }
  } catch {
    // fallback
  }
  return { ...DEFAULT_TREND_CONFIG };
}

function saveTrendHighBoardConfig(patch) {
  const merged = sanitizeTrendConfig({ ...loadTrendHighBoardConfig(), ...(patch || {}) });
  atomicWriteFileSync(getTrendConfigFile(), JSON.stringify(merged, null, 2) + '\n', 'utf8');
  clearProfitEffectCaches();
  return merged;
}

// ============================================================================
// 2. 纯函数：非连板趋势高标单股评估与三桶分流（100% 离线可测）
// ============================================================================

function computeTrendKpiFromKlines(klines) {
  if (!Array.isArray(klines) || klines.length < 21) return null;
  const recent20 = klines.slice(-20);
  const recent60 = klines.slice(-60);
  const last = klines[klines.length - 1];
  const prev = klines[klines.length - 2];
  const base10 = klines[Math.max(0, klines.length - 11)];
  const base20 = klines[Math.max(0, klines.length - 21)];
  const close = Number(last.close);
  if (!Number.isFinite(close) || close <= 0) return null;

  const avgN = (arr) => arr.reduce((a, b) => a + Number(b.close || 0), 0) / Math.max(1, arr.length);
  const ma5 = round2(avgN(klines.slice(-5)));
  const ma10 = round2(avgN(klines.slice(-10)));
  const ma20 = round2(avgN(recent20));
  const ma20Prev5 = klines.length >= 25 ? avgN(klines.slice(-25, -5)) : ma20;

  // 20 日最大回撤（峰谷：先以昨日为止最高价/收盘峰测算今日低点回撤，避免大阳线从开盘拉高被误算为回撤）
  let peak = 0;
  let maxDd = 0;
  for (const k of recent20) {
    const h = Number(k.high || k.close);
    const l = Number(k.low || k.close);
    const c = Number(k.close);
    if (peak > 0 && l > 0 && l < peak) {
      const dd = ((peak - l) / peak) * 100;
      if (dd > maxDd) maxDd = dd;
    }
    if (h > peak) peak = h;
    // 若单日为大阴线（收盘显著低于当日最高），也计入当日冲高回落
    if (c < Number(k.open) && h > 0 && c > 0) {
      const intraDd = ((h - c) / h) * 100;
      if (intraDd > maxDd) maxDd = intraDd;
    }
  }

  // 20 日阳线占比（收盘 >= 开盘 或 收盘 >= 前收）
  let posBars = 0;
  for (let i = klines.length - 20; i < klines.length; i++) {
    const k = klines[i];
    const p = i > 0 ? klines[i - 1] : null;
    if (Number(k.close) >= Number(k.open) || (p && Number(k.close) > Number(p.close))) posBars += 1;
  }
  const posBarRatio20d = Number((posBars / 20).toFixed(2));

  // 近 5 日日均成交额（亿）：兼容 watchlist-service {amt}/{vol} 与 EastMoney {amount} 字段，避免 amt=0 时误返回 0 覆盖实时成交额
  const amtVals5d = klines
    .slice(-5)
    .map((k) => {
      const raw = Number(k.amount ?? k.amt);
      if (Number.isFinite(raw) && raw > 0) return raw;
      const vol = Number(k.vol ?? k.volume);
      const px = Number(k.close);
      const shareMult = String(k.volumeUnit || '').toLowerCase() === 'share' ? 1 : 100;
      return Number.isFinite(vol) && vol > 0 && Number.isFinite(px) && px > 0 ? vol * shareMult * px : null;
    })
    .filter((v) => v != null && v > 0);
  const avgAmt5dYi = amtVals5d.length > 0 ? round2(amtVals5d.reduce((a, v) => a + v, 0) / amtVals5d.length / 1e8) : null;

  // 近 20 日最高价 & 60 日最高价
  const high20 = Math.max(...recent20.map((k) => Number(k.high || k.close)));
  const high60 = Math.max(...recent60.map((k) => Number(k.high || k.close)));
  const distTo20dHighPct = high20 > 0 ? round2(((high20 - close) / high20) * 100) : null;
  const isNewHigh20d = high20 > 0 && Number(last.high || close) >= high20 * 0.998;
  const isNewHigh60d = recent60.length >= 40 && high60 > 0 && Number(last.high || close) >= high60 * 0.998;

  // 当日上影线比例与收盘位置（踢除冲高派发）
  const hi = Number(last.high || close);
  const lo = Number(last.low || close);
  const op = Number(last.open || close);
  const upperShadowPct = prev?.close > 0 ? round2(((hi - Math.max(op, close)) / Number(prev.close)) * 100) : 0;
  const closePosInRange = hi > lo ? (close - lo) / (hi - lo) : 1;

  // 近 10 日是否为“单根大阳 + 其余阴线”
  const recent10 = klines.slice(-10);
  const redCount10 = recent10.filter((k) => Number(k.close) >= Number(k.open)).length;

  const ma5BiasPct = ma5 > 0 ? round2(((close - ma5) / ma5) * 100) : null;
  const gain10dPct = base10?.close > 0 ? round2(((close - Number(base10.close)) / Number(base10.close)) * 100) : null;
  const gain20dPct = base20?.close > 0 ? round2(((close - Number(base20.close)) / Number(base20.close)) * 100) : null;

  // 走势平滑度评分（0-100）：阳线占比 + 低回撤 + 均线多头 + 贴近 5 日线
  let smooth = 50;
  smooth += (posBarRatio20d - 0.5) * 60;
  smooth -= maxDd * 1.4;
  if (close >= ma5 && ma5 >= ma10 && ma10 >= ma20) smooth += 18;
  if (ma5BiasPct != null && ma5BiasPct >= 0 && ma5BiasPct <= 6) smooth += 10;
  const smoothnessScore = Math.max(0, Math.min(100, Math.round(smooth)));

  return {
    close: round2(close),
    open: round2(op),
    high: round2(hi),
    low: round2(lo),
    ma5,
    ma10,
    ma20,
    ma20Rising: ma20 > ma20Prev5,
    ma5BiasPct,
    gain10dPct,
    gain20dPct,
    maxDrawdown20dPct: round2(maxDd),
    posBarRatio20d,
    avgAmt5dYi,
    distTo20dHighPct,
    isNewHigh20d,
    isNewHigh60d,
    upperShadowPct,
    closePosInRange: round2(closePosInRange),
    redCount10,
    smoothnessScore,
    listedBarsCount: klines.length,
    sparkClose20: recent20.map((k) => round2(k.close)),
  };
}

function evaluateTrendHighBoardCandidate(stock, klines, cfg, ctx = {}) {
  const code = String(stock.code || '');
  const name = String(stock.name || code);
  const cnInfo = classifyCnCode(code);
  const is20cm = Boolean(cnInfo?.is20cm);
  const isBj = Boolean(cnInfo?.isBse);
  const todayZtCodes = ctx.todayZtCodes || new Set();
  const recentZtInfo = ctx.recentZtMap?.get(code) || null;
  const anomaly = ctx.anomaly || null;

  // 硬互斥：当日已涨停的只留在经典连板天梯
  if (todayZtCodes.has(code)) {
    return { eligible: false, rejectReason: 'in_today_zt_ladder' };
  }
  if (isStOrDelistingName(name)) {
    return { eligible: false, rejectReason: 'st_or_delisting' };
  }
  if (isBj) {
    return { eligible: false, rejectReason: 'bse_isolated' };
  }

  const kpi = computeTrendKpiFromKlines(klines);
  if (!kpi) return { eligible: false, rejectReason: 'insufficient_klines' };
  if (kpi.listedBarsCount < 55) return { eligible: false, rejectReason: 'new_listing_lt_60d' };

  const minAmt = is20cm ? cfg.minAvgAmt5dYi20cm : cfg.minAvgAmt5dYi10cm;
  const effAmt5d = Math.max(kpi.avgAmt5dYi || 0, (stock.amountYi || 0) * 0.7);
  if (effAmt5d < minAmt) return { eligible: false, rejectReason: 'low_liquidity' };
  if (stock.turnoverPct != null && stock.turnoverPct > cfg.maxTurnoverPct) {
    return { eligible: false, rejectReason: 'death_turnover' };
  }
  if (stock.floatCapYi != null && stock.floatCapYi > 0 && stock.floatCapYi < cfg.minFloatCapYi) {
    return { eligible: false, rejectReason: 'small_float_cap' };
  }
  if (kpi.upperShadowPct >= 4 && kpi.closePosInRange < 0.5) {
    return { eligible: false, rejectReason: 'upper_shadow_distribution' };
  }

  const headroom10d = anomaly?.dev10dPct != null ? round2(100 - anomaly.dev10dPct) : null;
  const headroom30d = anomaly?.dev30dPct != null ? round2(200 - anomaly.dev30dPct) : null;
  const anomalyNearRedline = Boolean(
    anomaly && (anomaly.riskLevel === 'triggered' || anomaly.riskLevel === 'critical' || (headroom10d != null && headroom10d <= 15) || (headroom30d != null && headroom30d <= 25))
  );

  const conceptName = String(stock.conceptName || stock.industry || '无主线').trim();
  const normalizedConceptName = NON_THEME_CONCEPT_RE.test(conceptName) ? stock.industry || '无主线' : conceptName;
  const chainInfo =
    lookupChainDivergenceInfo(ctx.chainDivergenceMap, normalizedConceptName, stock.industry) ||
    (stock.chainStatus
      ? {
          chainStatus: stock.chainStatus,
          chainBadge: stock.chainBadge || null,
          chainNote: stock.chainNote || '',
          sectorPct: stock.sectorPct ?? null,
        }
      : null);
  // 崩塌链硬剔除：趋势高标一律强制过滤
  if (chainInfo?.chainStatus === 'collapsed_excluded') {
    return { eligible: false, rejectReason: 'collapsed_chain_excluded' };
  }

  const conceptZtCount = Number(stock.conceptZtCount || 0);
  const pct = stock.pct != null ? round2(stock.pct) : null;
  const amountYi = stock.amountYi != null ? round2(stock.amountYi) : kpi.avgAmt5dYi;

  const baseCard = {
    secid: stock.secid || toEmSecid(code) || codeToSecid(code),
    code,
    name,
    is20cm,
    price: stock.price ?? kpi.close,
    pct,
    amountYi,
    turnoverPct: stock.turnoverPct ?? null,
    floatCapYi: stock.floatCapYi ?? null,
    conceptName: normalizedConceptName,
    conceptZtCount,
    industry: stock.industry || '',
    chainStatus: chainInfo?.chainStatus || null,
    chainBadge: chainInfo?.chainBadge || null,
    chainNote: chainInfo?.chainNote || '',
    sectorPct: chainInfo?.sectorPct ?? null,
    ma5BiasPct: kpi.ma5BiasPct,
    gain10dPct: kpi.gain10dPct,
    gain20dPct: kpi.gain20dPct,
    maxDrawdown20dPct: kpi.maxDrawdown20dPct,
    posBarRatio20d: kpi.posBarRatio20d,
    distTo20dHighPct: kpi.distTo20dHighPct,
    isNewHigh20d: kpi.isNewHigh20d,
    isNewHigh60d: kpi.isNewHigh60d,
    smoothnessScore: kpi.smoothnessScore,
    sparkClose20: kpi.sparkClose20,
    anomalyRiskLevel: anomaly?.riskLevel || 'safe',
    headroom10d,
    headroom30d,
    anomalyNearRedline,
    inCard174: Boolean(anomaly?.isManualRedline),
  };

  // 统一走势顺滑度与最大回撤门槛（桶 A / 桶 B / 桶 C 共用，严防垃圾震荡断板假反包混入桶 B）
  if (kpi.posBarRatio20d < cfg.minPosBarRatio20d || kpi.maxDrawdown20dPct > cfg.maxDrawdown20dPct) {
    return { eligible: false, rejectReason: 'choppy_or_high_drawdown' };
  }

  // 1) 桶 B · 断板反包二波（近 1–3 日在涨停池、今日未涨停，须满足趋势顺滑度 + 断板流动性门槛 + 温和承接）
  if (recentZtInfo) {
    const prevBreakAmtOk = recentZtInfo.amountYi == null || recentZtInfo.amountYi <= 0 || recentZtInfo.amountYi >= minAmt * 0.6;
    const prevTurnoverOk = recentZtInfo.turnoverPct == null || (recentZtInfo.turnoverPct >= 3 && recentZtInfo.turnoverPct <= cfg.maxTurnoverPct);
    const boardLimitCeiling = Number((getCnBoardPriceLimitPct(code, name) - 0.5).toFixed(2));
    const notDeepNuke = pct != null && pct >= -4 && pct <= boardLimitCeiling;
    const holdingMa5OrGreen = kpi.close >= kpi.ma5 || (kpi.close >= kpi.open && (recentZtInfo.amountYi <= 0 || (amountYi || 0) <= recentZtInfo.amountYi * 1.35));
    const ddFromHigh = kpi.distTo20dHighPct != null && kpi.distTo20dHighPct >= 0 && kpi.distTo20dHighPct <= 15;
    if (prevBreakAmtOk && prevTurnoverOk && notDeepNuke && holdingMa5OrGreen && ddFromHigh && (conceptZtCount >= 1 || (stock.conceptLeaderRed !== false))) {
      return {
        eligible: true,
        bucket: 'bucketB_breakRebound',
        bucketLabel: '断板反包二波',
        card: {
          ...baseCard,
          bucket: 'bucketB_breakRebound',
          bucketLabel: '断板反包二波',
          prevZtStat: recentZtInfo.stat || `${recentZtInfo.lbc || 1}板断板`,
          prevFirstSealTime: recentZtInfo.firstSealTime || '',
        },
      };
    }
  }

  // 2) 桶 A · 沿 5 日线主升（九阳类核心高标）
  const maAligned = kpi.close >= kpi.ma5 && kpi.ma5 >= kpi.ma10 && kpi.ma10 >= kpi.ma20;
  const gainInRange = kpi.gain20dPct != null && kpi.gain20dPct >= cfg.minGain20dPct;
  const nearHigh = kpi.distTo20dHighPct != null && kpi.distTo20dHighPct <= 5.5;
  const notSingleSpike = kpi.redCount10 >= 4;
  const effMaxBias = cfg.maxMa5BiasPct + (is20cm ? 2 : 0);
  const effOverheatBias = cfg.overheatMa5BiasPct + (is20cm ? 2 : 0);
  const turnoverHealthy = stock.turnoverPct == null || (stock.turnoverPct >= 1.5 && stock.turnoverPct <= Math.min(cfg.maxTurnoverPct, 28));
  const megaCapNewHighReady =
    (amountYi || 0) >= cfg.capacityAmtYi * 2 &&
    turnoverHealthy &&
    (kpi.isNewHigh20d || kpi.isNewHigh60d) &&
    kpi.ma20Rising;

  if (maAligned && gainInRange && nearHigh && notSingleSpike && kpi.maxDrawdown20dPct <= cfg.maxDrawdown20dPct) {
    if (kpi.ma5BiasPct != null && kpi.ma5BiasPct >= 0 && kpi.ma5BiasPct <= effMaxBias && kpi.gain20dPct <= cfg.maxGain20dPct) {
      return {
        eligible: true,
        bucket: 'bucketA_ma5Trend',
        bucketLabel: '沿5日线主升',
        card: { ...baseCard, bucket: 'bucketA_ma5Trend', bucketLabel: '沿5日线主升' },
      };
    }
    // 加速末端过热不追（MA5 乖离 >= effOverheatBias 或 20日涨幅 > maxGain20dPct）折叠进警示区；超大成交中军新高优先让桶 C 接管
    if (((kpi.ma5BiasPct != null && kpi.ma5BiasPct >= effOverheatBias) || kpi.gain20dPct > cfg.maxGain20dPct) && !megaCapNewHighReady) {
      return {
        eligible: true,
        bucket: 'folded_overheat',
        bucketLabel: '加速过热不追',
        card: {
          ...baseCard,
          bucket: 'folded_overheat',
          bucketLabel: '加速过热不追',
          warningNote:
            kpi.ma5BiasPct >= effOverheatBias
              ? `MA5 乖离 +${kpi.ma5BiasPct}% ≥ ${effOverheatBias}%（触及乖离红线，仅观察勿追高）`
              : `20日涨幅 +${kpi.gain20dPct}% 超主池上限，归入过热对照`,
        },
      };
    }
  }

  // 3) 桶 C · 趋势中军新高（大成交容量 + 稳步新高）
  const limitCeiling = Number((getCnBoardPriceLimitPct(code, name) - 0.5).toFixed(2));
  const pctHealthy = pct != null && pct >= 1.2 && pct <= limitCeiling;
  if (
    (amountYi || 0) >= cfg.capacityAmtYi &&
    pctHealthy &&
    turnoverHealthy &&
    (kpi.isNewHigh20d || kpi.isNewHigh60d) &&
    kpi.ma20Rising &&
    kpi.maxDrawdown20dPct <= cfg.maxDrawdown20dPct
  ) {
    return {
      eligible: true,
      bucket: 'bucketC_capacityNewHigh',
      bucketLabel: '趋势中军新高',
      card: { ...baseCard, bucket: 'bucketC_capacityNewHigh', bucketLabel: '趋势中军新高' },
    };
  }

  return { eligible: false, rejectReason: 'not_in_three_buckets' };
}

// ============================================================================
// 3. 纯函数：四模式 × 概念题材赚钱效应归因（100% 离线可测）
// ============================================================================

function finiteNumOrNull(v) {
  if (v === undefined || v === null || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function lookupIndustryRank(industryRankMap, name) {
  const key = String(name || '').trim();
  if (!key || !industryRankMap) return null;
  if (industryRankMap.has(key)) return industryRankMap.get(key);
  if (key.length > 4) {
    const p4 = key.slice(0, 4);
    if (industryRankMap.has(p4)) return industryRankMap.get(p4);
  }
  return null;
}

function computeFourModeProfitEffect({
  yestZtPool = [],
  yestZbPool = [],
  yestDtPool = [],
  todayZtCodes = new Set(),
  todayZbCodes = new Set(),
  liveQuoteMap = new Map(), // code -> { code, name, pct, openPct, highPct, lowPct, fromOpenPct, reboundFromLowPct, closePosInRange, price, amountYi, conceptName }
  midwayCandidates = [],
  midwayUniverseN = null,
  lowSuckDownCandidates = [],
  firstRedDipCandidates = null,
  trendCapacityPool = null,
  bucketACStocks = [],
  conceptRankMap = new Map(), // conceptName -> { ztCount, zbCount }
  industryRankMap = new Map(), // industry -> { ztCount, zbCount }
  sectorQuoteMap = null,
  todayDtPool = [],
  calendarSource = 'sh000001_kline+qdate',
  poolCollisionDetected = false,
  poolHealth = null,
  degradedReasons = [],
  staleQuotesExcluded = 0,
  nowHHMM = 630, // minutes since midnight; 555=09:15, 575=09:35, 600=10:00
}) {
  const inAuctionWindow = nowHHMM >= 555 && nowHHMM < 575;
  const beforeChampionUnlock = nowHHMM >= 555 && nowHHMM < 600; // 10:00 前不宣布模式冠军
  const health = poolHealth || {};
  const hasDegradedSources =
    Boolean(poolCollisionDetected) ||
    (Array.isArray(degradedReasons) && degradedReasons.length > 0) ||
    Boolean(
      health.ztTodayFailed ||
        health.zbTodayFailed ||
        health.yestZtFailed ||
        health.yestZbFailed ||
        health.yestDtFailed ||
        health.yestQsFailed ||
        health.boardQuoteCoverageLow ||
        health.yestQuoteCoverageLow ||
        health.top500Partial
    );

  // 保证每只股票在「概念×模式」归因中只归属 1 个主模式，绝不重复涂红四格
  // 严格归因顺序（与前端说明 1:1 对齐）：
  // board_hit(昨封住次日) -> low_suck_rebound(昨炸板反核) -> trend_leader(容量趋势) -> low_suck_rebound(其余反核/首阴) -> midway_chase(半路追涨)
  const assignedModeByCode = new Map();
  const stockRecords = []; // { secid, code, name, mode, pct, openPct, lowPct, fromOpenPct, reboundFromLowPct, chaseEdgePct, subType, amountYi, conceptName }

  // --- 模式 1：打板接力（先判定昨日可交易性与去重，再统计今日行情覆盖率；严格区分 10cm/20cm/30cm 与昨封住/昨炸板） ---
  const boardAllPcts = [];
  const sealed10Pcts = [];
  const sealed20Pcts = [];
  const sealed30Pcts = [];
  const boardOpenGaps = [];
  const sealedOpenGaps = [];
  const sealedStocks = [];
  const yestZtCodeSet = new Set();
  const seenYestZt = new Set();
  let yestZtUniqueCount = 0;
  let yestZtTradableLocked = 0;
  let oneWordCount = 0;
  let promotedCount = 0;
  let burstTodayCount = 0;
  let lowOpenNukeCount = 0;

  for (const s of yestZtPool) {
    const code = String(s.c || s.code || '').trim();
    if (!code || seenYestZt.has(code)) continue;
    seenYestZt.add(code);
    yestZtUniqueCount += 1;
    yestZtCodeSet.add(code);

    // 先判断昨日可交易性（一字板剔除不依赖今日是否有报价）
    const fbt = String(s.fbt || '').padStart(6, '0');
    const hs = Number(s.hs || 0);
    const zbc = Number(s.zbc || 0);
    const isOneWord = fbt.startsWith('0925') && zbc === 0 && hs < 5;

    const q = liveQuoteMap.get(code);
    const openPctVal = q ? finiteNumOrNull(q.openPct) : null;
    const pctVal = q ? finiteNumOrNull(q.pct) : null;
    if (openPctVal != null) {
      boardOpenGaps.push(openPctVal);
      if (openPctVal <= -3) lowOpenNukeCount += 1;
    }
    if (isOneWord) {
      oneWordCount += 1;
      continue;
    }
    yestZtTradableLocked += 1;
    if (!q || pctVal == null) continue;

    const cnInfo = classifyCnCode(code);
    const is30 = Boolean(cnInfo?.is30cm);
    const is20 = Boolean(cnInfo?.is20cm);
    boardAllPcts.push(pctVal);
    if (is30) sealed30Pcts.push(pctVal);
    else if (is20) sealed20Pcts.push(pctVal);
    else sealed10Pcts.push(pctVal);
    if (openPctVal != null) sealedOpenGaps.push(openPctVal);
    if (todayZtCodes.has(code)) promotedCount += 1;
    if (todayZbCodes.has(code)) burstTodayCount += 1;

    const item = {
      secid: q.secid || toEmSecid(code) || codeToSecid(code),
      code,
      name: q.name || s.n || code,
      mode: 'board_hit',
      pct: round2(pctVal),
      openPct: openPctVal != null ? round2(openPctVal) : null,
      lowPct: finiteNumOrNull(q.lowPct) != null ? round2(Number(q.lowPct)) : null,
      fromOpenPct: finiteNumOrNull(q.fromOpenPct) != null ? round2(Number(q.fromOpenPct)) : null,
      reboundFromLowPct: finiteNumOrNull(q.reboundFromLowPct) != null ? round2(Number(q.reboundFromLowPct)) : null,
      chaseEdgePct: null,
      subType: todayZtCodes.has(code) ? '连板晋级' : todayZbCodes.has(code) ? '晋级炸板' : '断板换手',
      amountYi: finiteNumOrNull(q.amountYi),
      conceptName: q.conceptName || s.hybk || '无主线',
    };
    sealedStocks.push(item);
    assignedModeByCode.set(code, 'board_hit');
    stockRecords.push(item);
  }

  // 昨日炸板次日承接（按代码去重，同时计算次日涨跌、开盘缺口、次日收红率、较开盘收阳率及含T-1炸板回撤的两日净收益）
  const burstPcts = [];
  const burst10Pcts = [];
  const burst20Pcts = [];
  const burst30Pcts = [];
  const burstOpenGaps = [];
  const burstFromLimitUpPcts = [];
  const burstStocks = [];
  const seenYestZb = new Set();
  let yestZbUniqueCount = 0;
  let burstFromOpenPosCount = 0;
  let burstFromOpenTotal = 0;
  let burstRedCloseCount = 0;

  for (const s of yestZbPool) {
    const code = String(s.c || s.code || '').trim();
    if (!code || yestZtCodeSet.has(code) || seenYestZb.has(code)) continue;
    seenYestZb.add(code);
    yestZbUniqueCount += 1;

    const q = liveQuoteMap.get(code);
    const pctVal = q ? finiteNumOrNull(q.pct) : null;
    if (!q || pctVal == null) continue;
    const openPctVal = finiteNumOrNull(q.openPct);
    const lowPctVal = finiteNumOrNull(q.lowPct);
    const fromOpenVal =
      finiteNumOrNull(q.fromOpenPct) != null
        ? round2(Number(q.fromOpenPct))
        : openPctVal != null && 1 + openPctVal / 100 > 0.01
        ? round2(((1 + pctVal / 100) / (1 + openPctVal / 100) - 1) * 100)
        : null;
    const reboundVal =
      finiteNumOrNull(q.reboundFromLowPct) != null
        ? round2(Number(q.reboundFromLowPct))
        : lowPctVal != null && 1 + lowPctVal / 100 > 0.01
        ? round2(((1 + pctVal / 100) / (1 + lowPctVal / 100) - 1) * 100)
        : null;

    const cnInfo = classifyCnCode(code);
    const is30 = Boolean(cnInfo?.is30cm);
    const is20 = Boolean(cnInfo?.is20cm);
    burstPcts.push(pctVal);
    if (is30) burst30Pcts.push(pctVal);
    else if (is20) burst20Pcts.push(pctVal);
    else burst10Pcts.push(pctVal);
    if (openPctVal != null) burstOpenGaps.push(openPctVal);
    if (pctVal > 0) burstRedCloseCount += 1;
    if (fromOpenVal != null) {
      burstFromOpenTotal += 1;
      if (fromOpenVal > 0) burstFromOpenPosCount += 1;
    }

    // 若昨日炸板池含 T-1 收盘涨跌幅 zdp，则同步测算 T-1 涨停价打板买入至今日收盘的完整两日净收益
    const yestClosePct = finiteNumOrNull(s.zdp);
    if (yestClosePct != null) {
      const yestLimitPct = getCnBoardPriceLimitPct(code, q.name || s.n || '');
      const net2d = round2((((1 + yestClosePct / 100) / (1 + yestLimitPct / 100)) * (1 + pctVal / 100) - 1) * 100);
      burstFromLimitUpPcts.push(net2d);
    }

    burstStocks.push({
      secid: q.secid || toEmSecid(code) || codeToSecid(code),
      code,
      name: q.name || s.n || code,
      mode: 'board_hit',
      pct: round2(pctVal),
      openPct: openPctVal != null ? round2(openPctVal) : null,
      lowPct: lowPctVal != null ? round2(lowPctVal) : null,
      fromOpenPct: fromOpenVal,
      reboundFromLowPct: reboundVal,
      chaseEdgePct: null,
      subType: '昨炸板承接',
      amountYi: finiteNumOrNull(q.amountYi),
      conceptName: q.conceptName || s.hybk || '无主线',
    });
  }

  const sealedStats = computeDistStats(boardAllPcts);
  const sealed10Stats = computeDistStats(sealed10Pcts);
  const sealed20Stats = computeDistStats(sealed20Pcts);
  const sealed30Stats = computeDistStats(sealed30Pcts);
  const burstStats = computeDistStats(burstPcts);
  const burstFromLimitUpStats = computeDistStats(burstFromLimitUpPcts);
  const boardStats = computeDistStats([...boardAllPcts, ...burstPcts]);
  const board10Stats = computeDistStats([...sealed10Pcts, ...burst10Pcts]);
  const board20Stats = computeDistStats([...sealed20Pcts, ...burst20Pcts]);
  const board30Stats = computeDistStats([...sealed30Pcts, ...burst30Pcts]);
  const sealedOpenGapStats = computeDistStats(sealedOpenGaps);
  const burstOpenGapStats = computeDistStats(burstOpenGaps);

  const boardLockedN = yestZtTradableLocked + yestZbUniqueCount;
  const boardQuoteCoveragePct = boardLockedN > 0 ? round2((boardStats.n / boardLockedN) * 100) : null;
  const boardPromotionRatePct =
    !health.ztTodayFailed && sealedStats.n > 0 ? round2((promotedCount / sealedStats.n) * 100) : null;
  const yestSealDenom = yestZtUniqueCount + yestZbUniqueCount;
  const yestSealRatePct =
    !poolCollisionDetected && !health.yestZtFailed && !health.yestZbFailed && yestSealDenom > 0
      ? round2((yestZtUniqueCount / yestSealDenom) * 100)
      : null;
  const todaySealDenom = todayZtCodes.size + todayZbCodes.size;
  const todaySealRatePct =
    !health.ztTodayFailed && !health.zbTodayFailed && todaySealDenom > 0
      ? round2((todayZtCodes.size / todaySealDenom) * 100)
      : null;
  const boardSealDenom = promotedCount + burstTodayCount;
  const boardSealRatePct =
    !health.ztTodayFailed && !health.zbTodayFailed && boardSealDenom > 0
      ? round2((promotedCount / boardSealDenom) * 100)
      : null;
  const burstRedCloseRatePct = burstStats.n > 0 ? round2((burstRedCloseCount / burstStats.n) * 100) : null;
  const burstFromOpenPositivePct =
    burstFromOpenTotal > 0 ? round2((burstFromOpenPosCount / burstFromOpenTotal) * 100) : null;
  // 保持向后兼容字段 reboundPositivePct（严格语义对齐较开盘收阳率，无开盘价时保持 null 绝不回退收红率）
  const burstReboundPositivePct = burstFromOpenPositivePct;

  // --- 模式 3（前置阶段 A）：先占位昨日炸板反核，保证热力矩阵中昨炸板严格归属低吸反核而非被趋势抱团抢占 ---
  const antiNukePcts = [];
  const antiNukeFromOpenPcts = [];
  const antiNukeReboundPcts = [];
  const antiNukeSeen = new Set();
  const lowSuckStocks = [];
  let antiNukeLockedCount = 0;
  const antiNukeBreakdown = { yestZbN: 0, yestDtN: 0, yestZtLowOpenN: 0, deepOpenN: 0 };

  const pushAntiNuke = (raw, bucketKey) => {
    const code = String(raw.code || '').trim();
    if (!code || antiNukeSeen.has(code) || isStOrDelistingName(raw.name)) return false;
    if (isBseCode(code)) return false;
    antiNukeLockedCount += 1;
    const pct = finiteNumOrNull(raw.pct);
    if (pct == null) return false;
    antiNukeSeen.add(code);
    if (bucketKey && Object.prototype.hasOwnProperty.call(antiNukeBreakdown, bucketKey)) {
      antiNukeBreakdown[bucketKey] += 1;
    }
    antiNukePcts.push(pct);
    const openPctVal = finiteNumOrNull(raw.openPct);
    const lowPctVal = finiteNumOrNull(raw.lowPct);
    const fromOpen =
      finiteNumOrNull(raw.fromOpenPct) != null
        ? round2(Number(raw.fromOpenPct))
        : openPctVal != null && 1 + openPctVal / 100 > 0.01
        ? round2(((1 + pct / 100) / (1 + openPctVal / 100) - 1) * 100)
        : null;
    const rebound =
      finiteNumOrNull(raw.reboundFromLowPct) != null
        ? round2(Number(raw.reboundFromLowPct))
        : lowPctVal != null && 1 + lowPctVal / 100 > 0.01
        ? round2(((1 + pct / 100) / (1 + lowPctVal / 100) - 1) * 100)
        : null;
    if (fromOpen != null) antiNukeFromOpenPcts.push(fromOpen);
    if (rebound != null) antiNukeReboundPcts.push(rebound);

    const item = {
      secid: raw.secid || toEmSecid(code) || codeToSecid(code),
      code,
      name: raw.name || code,
      mode: 'low_suck_rebound',
      pct: round2(pct),
      openPct: openPctVal != null ? round2(openPctVal) : null,
      lowPct: lowPctVal != null ? round2(lowPctVal) : null,
      fromOpenPct: fromOpen,
      reboundFromLowPct: rebound,
      chaseEdgePct: null,
      subType: raw.subType || '反核',
      amountYi: finiteNumOrNull(raw.amountYi),
      conceptName: raw.conceptName || raw.industry || '无主线',
    };
    lowSuckStocks.push(item);
    if (!assignedModeByCode.has(code)) {
      assignedModeByCode.set(code, 'low_suck_rebound');
      stockRecords.push(item);
    }
    return true;
  };

  for (const s of yestZbPool) {
    const code = String(s.c || s.code || '').trim();
    if (!code || yestZtCodeSet.has(code)) continue;
    const q = liveQuoteMap.get(code);
    if (!q) {
      if (!isStOrDelistingName(s.n) && !isBseCode(code)) {
        antiNukeLockedCount += 1;
      }
      continue;
    }
    pushAntiNuke({ ...q, code, name: q.name || s.n || code, conceptName: q.conceptName || s.hybk || '无主线', subType: '昨炸板反核' }, 'yestZbN');
  }

  // --- 模式 4：趋势抱团（严格与严选8席分桶解耦：提供 trendCapacityPool 时仅统计统一资格池，不再混入低门槛 A/C 桶） ---
  const mergedTrendMap = new Map();
  const trendSourceList = Array.isArray(trendCapacityPool) ? trendCapacityPool : bucketACStocks || [];
  for (const s of trendSourceList) {
    const code = String(s.code || '').trim();
    if (!code || mergedTrendMap.has(code)) continue;
    mergedTrendMap.set(code, s);
  }

  const trendPcts = [];
  const trendAmounts = [];
  const trendStocks = [];
  let trendNewHigh20dCount = 0;
  let ma20CheckedCount = 0;
  let ma20RisingCount = 0;
  const legacyFirstRedFromBucketA = [];

  for (const s of mergedTrendMap.values()) {
    const code = String(s.code || '').trim();
    const pct = finiteNumOrNull(s.pct);
    if (pct == null) continue;
    // 兼容离线单测：仅当未提供显式 firstRedDipCandidates 时才沿用桶 A 小阴回踩兜底
    if (firstRedDipCandidates == null && s.bucket === 'bucketA_ma5Trend' && pct < 0 && pct >= -4 && (s.ma5BiasPct ?? -1) >= 0) {
      legacyFirstRedFromBucketA.push(pct);
    }
    const openPctVal = finiteNumOrNull(s.openPct);
    const lowPctVal = finiteNumOrNull(s.lowPct);
    const item = {
      secid: s.secid || codeToSecid(code),
      code,
      name: s.name || code,
      mode: 'trend_leader',
      pct: round2(pct),
      openPct: openPctVal != null ? round2(openPctVal) : null,
      lowPct: lowPctVal != null ? round2(lowPctVal) : null,
      fromOpenPct: finiteNumOrNull(s.fromOpenPct) != null ? round2(Number(s.fromOpenPct)) : null,
      reboundFromLowPct: finiteNumOrNull(s.reboundFromLowPct) != null ? round2(Number(s.reboundFromLowPct)) : null,
      chaseEdgePct: null,
      subType: s.isNewHigh20d ? '20日新高' : s.bucketLabel || '容量趋势',
      amountYi: finiteNumOrNull(s.amountYi),
      conceptName: s.conceptName || s.industry || '无主线',
    };
    trendStocks.push(item);
    if (!assignedModeByCode.has(code)) {
      assignedModeByCode.set(code, 'trend_leader');
      stockRecords.push(item);
    }
    trendPcts.push(pct);
    const amtVal = finiteNumOrNull(s.amountYi);
    if (amtVal != null && amtVal > 0) trendAmounts.push(amtVal);
    if (s.isNewHigh20d) trendNewHigh20dCount += 1;
    if (typeof s.ma20Rising === 'boolean') {
      ma20CheckedCount += 1;
      if (s.ma20Rising) ma20RisingCount += 1;
    }
  }
  const trendStats = computeDistStats(trendPcts);
  const trendMa20RisingRatePct = ma20CheckedCount > 0 ? round2((ma20RisingCount / ma20CheckedCount) * 100) : null;
  const trendAvgAmountYi = trendAmounts.length > 0 ? round2(trendAmounts.reduce((a, b) => a + b, 0) / trendAmounts.length) : null;
  const trendUniverseRule = 'top500成交额≥8亿 · 流通市值≥30亿 · 前19日≥15%或前59日≥30%(独立于严选8席分桶，含当日趋势涨停龙头)';

  // --- 模式 3（其余反核与首阴）：昨跌停、昨涨停低开、深水低开活跃股与前期强势股分歧低吸 ---
  for (const s of yestDtPool) {
    const code = String(s.c || s.code || '').trim();
    if (!code) continue;
    const q = liveQuoteMap.get(code);
    if (!q) {
      if (!isStOrDelistingName(s.n) && !isBseCode(code)) {
        antiNukeLockedCount += 1;
      }
      continue;
    }
    pushAntiNuke({ ...q, code, name: q.name || s.n || code, conceptName: q.conceptName || s.hybk || '无主线', subType: '昨跌停反核' }, 'yestDtN');
  }
  for (const s of yestZtPool) {
    const code = String(s.c || s.code || '').trim();
    const q = liveQuoteMap.get(code);
    const openPctVal = q ? finiteNumOrNull(q.openPct) : null;
    if (!q || openPctVal == null || openPctVal > -2.5) continue;
    pushAntiNuke({ ...q, code, name: q.name || s.n || code, conceptName: q.conceptName || s.hybk || '无主线', subType: '昨涨停低开反核' }, 'yestZtLowOpenN');
  }
  for (const c of lowSuckDownCandidates) {
    const code = String(c.code || '').trim();
    if (!code || yestZtCodeSet.has(code)) continue;
    const amtVal = finiteNumOrNull(c.amountYi);
    if (amtVal != null && amtVal < 3) continue;
    pushAntiNuke({ ...c, code, subType: c.subType || '深水低开反核' }, 'deepOpenN');
  }

  const firstRedDipPcts = [...legacyFirstRedFromBucketA];
  const firstRedFromOpenPcts = [];
  const firstRedReboundPcts = [];
  let firstRedUpperHalfCount = 0;
  let firstRedLockedCount = 0;
  if (Array.isArray(firstRedDipCandidates)) {
    const dipSeen = new Set();
    for (const c of firstRedDipCandidates) {
      const code = String(c.code || '').trim();
      if (!code || dipSeen.has(code) || antiNukeSeen.has(code) || isStOrDelistingName(c.name)) continue;
      if (isBseCode(code)) continue;
      if (yestZtCodeSet.has(code) || todayZtCodes.has(code)) continue;
      firstRedLockedCount += 1;
      const pct = finiteNumOrNull(c.pct);
      if (pct == null) continue;
      dipSeen.add(code);
      firstRedDipPcts.push(pct);
      const openPctVal = finiteNumOrNull(c.openPct);
      const lowPctVal = finiteNumOrNull(c.lowPct);
      const fromOpen =
        finiteNumOrNull(c.fromOpenPct) != null
          ? round2(Number(c.fromOpenPct))
          : openPctVal != null && 1 + openPctVal / 100 > 0.01
          ? round2(((1 + pct / 100) / (1 + openPctVal / 100) - 1) * 100)
          : null;
      const rebound =
        finiteNumOrNull(c.reboundFromLowPct) != null
          ? round2(Number(c.reboundFromLowPct))
          : lowPctVal != null && 1 + lowPctVal / 100 > 0.01
          ? round2(((1 + pct / 100) / (1 + lowPctVal / 100) - 1) * 100)
          : null;
      if (fromOpen != null) firstRedFromOpenPcts.push(fromOpen);
      if (rebound != null) firstRedReboundPcts.push(rebound);
      const closePos = finiteNumOrNull(c.closePosInRange);
      const upperHalf = closePos != null ? closePos >= 0.5 : fromOpen != null ? fromOpen > 0 : pct > 0;
      if (upperHalf) firstRedUpperHalfCount += 1;

      const item = {
        secid: c.secid || codeToSecid(code),
        code,
        name: c.name || code,
        mode: 'low_suck_rebound',
        pct: round2(pct),
        openPct: openPctVal != null ? round2(openPctVal) : null,
        lowPct: lowPctVal != null ? round2(lowPctVal) : null,
        fromOpenPct: fromOpen,
        reboundFromLowPct: rebound,
        chaseEdgePct: null,
        subType: c.subType || '趋势分歧低吸',
        amountYi: finiteNumOrNull(c.amountYi),
        conceptName: c.conceptName || c.industry || '无主线',
      };
      lowSuckStocks.push(item);
      if (!assignedModeByCode.has(code)) {
        assignedModeByCode.set(code, 'low_suck_rebound');
        stockRecords.push(item);
      }
    }
  }

  const antiNukeStats = computeDistStats(antiNukePcts);
  const antiNukeFromOpenStats = computeDistStats(antiNukeFromOpenPcts);
  const antiNukeReboundStats = computeDistStats(antiNukeReboundPcts);
  const firstRedDipStats = computeDistStats(firstRedDipPcts);
  const firstRedFromOpenStats = computeDistStats(firstRedFromOpenPcts);
  const firstRedReboundStats = computeDistStats(firstRedReboundPcts);
  const firstRedUpperHalfRatePct = firstRedDipStats.n > 0 ? round2((firstRedUpperHalfCount / firstRedDipStats.n) * 100) : null;
  const lowSuckCombinedStats = computeDistStats([...antiNukePcts, ...firstRedDipPcts]);
  const combinedFromOpenStats = computeDistStats([...antiNukeFromOpenPcts, ...firstRedFromOpenPcts]);
  const lowSuckLockedTotal = antiNukeLockedCount + firstRedLockedCount;
  const lowSuckQuoteCoveragePct = lowSuckLockedTotal > 0 ? round2((lowSuckCombinedStats.n / lowSuckLockedTotal) * 100) : null;

  // --- 模式 2：半路追涨（成交额前500日内触发口径：严格拦截 null 报价，同步输出边际百分点与入场复利收益，修正大面定义） ---
  const chaseEdgePcts = [];
  const chaseReturnPcts = [];
  const midwayClosePcts = [];
  const midwayPullbacks = [];
  const midwayStocks = [];
  const midwaySeen = new Set();
  let midwaySealedCount = 0;
  let midwayNukeCount = 0;
  let midwayChaseLossOver5Count = 0;
  let midwayHighPbOver5Count = 0;
  let midwayMissingQuoteCount = 0;

  for (const m of midwayCandidates) {
    const code = String(m.code || '').trim();
    const name = String(m.name || code);
    if (!code || midwaySeen.has(code) || isStOrDelistingName(name)) continue;
    if (isBseCode(code)) continue;
    if (yestZtCodeSet.has(code)) continue;
    const amtVal = finiteNumOrNull(m.amountYi);
    if (amtVal != null && amtVal < 3) continue;
    const is20 = is20cmCode(code);
    const triggerPct = is20 ? 6 : 4;
    const highPct = finiteNumOrNull(m.highPct);
    const openPct = finiteNumOrNull(m.openPct);
    const pct = finiteNumOrNull(m.pct);
    if (openPct == null || highPct == null || pct == null) {
      midwayMissingQuoteCount += 1;
      continue;
    }
    if (openPct >= triggerPct || openPct < -3) continue;
    if (highPct < triggerPct) continue;
    midwaySeen.add(code);
    const sealedLimitUp = todayZtCodes.has(code);
    if (sealedLimitUp) midwaySealedCount += 1;

    const chaseEdgePct = round2(pct - triggerPct);
    const chaseReturnPct = round2(((1 + pct / 100) / (1 + triggerPct / 100) - 1) * 100);
    const pullback = round2(Math.max(0, highPct - pct));
    chaseEdgePcts.push(chaseEdgePct);
    chaseReturnPcts.push(chaseReturnPct);
    midwayClosePcts.push(pct);
    midwayPullbacks.push(pullback);
    if (pullback > 5) {
      midwayHighPbOver5Count += 1;
      // 只有冲高回落>5%且跌破触发线（追涨被套亏损）才算真正半路大面，避免把20cm赚+6%误判为大面
      if (chaseEdgePct < 0) midwayNukeCount += 1;
    }
    if (chaseReturnPct <= -5) midwayChaseLossOver5Count += 1;

    const item = {
      secid: m.secid || codeToSecid(code),
      code,
      name,
      mode: 'midway_chase',
      pct: round2(pct),
      openPct: round2(openPct),
      lowPct: finiteNumOrNull(m.lowPct) != null ? round2(Number(m.lowPct)) : null,
      fromOpenPct: finiteNumOrNull(m.fromOpenPct) != null ? round2(Number(m.fromOpenPct)) : null,
      reboundFromLowPct: finiteNumOrNull(m.reboundFromLowPct) != null ? round2(Number(m.reboundFromLowPct)) : null,
      chaseEdgePct,
      chaseReturnPct,
      subType: sealedLimitUp ? (is20 ? '20cm触发封板' : '主板触发封板') : is20 ? '20cm触发(+6%)' : '主板触发(+4%)',
      amountYi: amtVal,
      conceptName: m.conceptName || m.industry || '无主线',
    };
    midwayStocks.push(item);
    if (!assignedModeByCode.has(code)) {
      assignedModeByCode.set(code, 'midway_chase');
      stockRecords.push(item);
    }
  }
  const chaseEdgeStats = computeDistStats(chaseEdgePcts);
  const chaseReturnStats = computeDistStats(chaseReturnPcts);
  const midwayCloseStats = computeDistStats(midwayClosePcts);
  const midwayPbStats = computeDistStats(midwayPullbacks);
  const midwayTrapRatePct =
    chaseEdgePcts.length > 0 ? round2((chaseEdgePcts.filter((x) => x < 0).length / chaseEdgePcts.length) * 100) : null;
  const midwayNukeRatePct =
    chaseEdgePcts.length > 0 ? round2((midwayNukeCount / chaseEdgePcts.length) * 100) : null;
  const midwayChaseLossOver5RatePct =
    chaseReturnPcts.length > 0 ? round2((midwayChaseLossOver5Count / chaseReturnPcts.length) * 100) : null;
  const midwayHighPbOver5RatePct =
    midwayPullbacks.length > 0 ? round2((midwayHighPbOver5Count / midwayPullbacks.length) * 100) : null;
  const midwayTriggerRule = '成交额Top500(≥3亿) · 非ST/非北交所/非昨日涨停 · 非一字高开(主板开<4%/20cm开<6%且≥-3%) · 盘中触及+4%/+6%(含触发后封板)';

  const pickTopSamples = (arr, key = 'pct') =>
    [...arr]
      .sort((a, b) => (b[key] ?? b.pct ?? -999) - (a[key] ?? a.pct ?? -999))
      .slice(0, 20)
      .map((x) => ({
        secid: x.secid,
        code: x.code,
        name: x.name,
        pct: x.pct,
        openPct: x.openPct ?? null,
        lowPct: x.lowPct ?? null,
        fromOpenPct: x.fromOpenPct ?? null,
        reboundFromLowPct: x.reboundFromLowPct ?? null,
        chaseEdgePct: x.chaseEdgePct ?? null,
        subType: x.subType || null,
        amountYi: x.amountYi ?? null,
      }));

  // 组装四模式对象（严格样本量门槛 + Interface Contract #1 完整 subMetrics + 覆盖率与分子分母审计字段）
  const modes = [
    {
      id: 'board_hit',
      label: '打板接力',
      ...boardStats,
      minSample: 15,
      sampleSufficient: !health.yestZtFailed && !poolCollisionDetected && boardStats.n >= 15,
      promotionRatePct: boardPromotionRatePct,
      sealRatePct: boardSealRatePct,
      oneWordExcluded: oneWordCount,
      sub10cm: board10Stats,
      sub20cm: board20Stats,
      sub30cm: board30Stats,
      subMetrics: {
        yestSealRatePct,
        yestSealNum: !poolCollisionDetected && !health.yestZtFailed && !health.yestZbFailed ? yestZtUniqueCount : null,
        yestSealDenom: !poolCollisionDetected && !health.yestZtFailed && !health.yestZbFailed ? yestSealDenom : null,
        todaySealRatePct,
        todaySealNum: !health.ztTodayFailed && !health.zbTodayFailed ? todayZtCodes.size : null,
        todaySealDenom: !health.ztTodayFailed && !health.zbTodayFailed ? todaySealDenom : null,
        boardSealRatePct,
        boardSealNum: !health.ztTodayFailed && !health.zbTodayFailed ? promotedCount : null,
        boardSealDenom: !health.ztTodayFailed && !health.zbTodayFailed ? boardSealDenom : null,
        sealedNextDay: {
          ...sealedStats,
          lockedCount: yestZtTradableLocked,
          openGapMedianPct: sealedOpenGapStats.medianPct,
          promotionRatePct: boardPromotionRatePct,
          promotionNum: promotedCount,
          promotionDenom: sealedStats.n,
          sub10cm: sealed10Stats,
          sub20cm: sealed20Stats,
          sub30cm: sealed30Stats,
        },
        burstNextDay: {
          ...burstStats,
          lockedCount: yestZbUniqueCount,
          openGapMedianPct: burstOpenGapStats.medianPct,
          redCloseRatePct: burstRedCloseRatePct,
          fromOpenPositivePct: burstFromOpenPositivePct,
          reboundPositivePct: burstReboundPositivePct,
          totalFromLimitUpMedianPct: burstFromLimitUpStats.medianPct,
          totalFromLimitUpWinRatePct: burstFromLimitUpStats.winRatePct,
        },
        oneWordExcluded: oneWordCount,
        yestTradableN: boardLockedN,
        validQuoteN: boardStats.n,
        quoteCoveragePct: boardQuoteCoveragePct,
      },
      topSampleStocks: pickTopSamples([...sealedStocks, ...burstStocks], 'pct'),
      extraHint: `市场封板率 ${todaySealRatePct ?? '—'}%(昨${yestSealRatePct ?? '—'}%) · 昨涨停接力封板 ${boardSealRatePct ?? '—'}% · 封住次日 ${sealedStats.medianPct != null ? `${sealedStats.medianPct > 0 ? '+' : ''}${sealedStats.medianPct}%` : '—'}(晋级${boardPromotionRatePct ?? '—'}%) · 炸板次日 ${burstStats.medianPct != null ? `${burstStats.medianPct > 0 ? '+' : ''}${burstStats.medianPct}%` : '—'}`,
    },
    {
      id: 'midway_chase',
      label: '半路追涨',
      ...chaseEdgeStats,
      minSample: 10,
      sampleSufficient: !health.top500Partial && chaseEdgeStats.n >= 10,
      medianPullbackPct: midwayPbStats.medianPct,
      nukeRatePct: midwayNukeRatePct,
      subMetrics: {
        universeN: midwayUniverseN ?? midwayCandidates.length,
        triggerRule: midwayTriggerRule,
        chaseEdgeMedianPct: chaseEdgeStats.medianPct,
        chaseEdgeWinRatePct: chaseEdgeStats.winRatePct,
        chaseReturnMedianPct: chaseReturnStats.medianPct,
        chaseReturnWinRatePct: chaseReturnStats.winRatePct,
        closeMedianPct: midwayCloseStats.medianPct,
        medianPullbackPct: midwayPbStats.medianPct,
        trapRatePct: midwayTrapRatePct,
        nukeRatePct: midwayNukeRatePct,
        chaseLossOver5RatePct: midwayChaseLossOver5RatePct,
        highPullbackOver5RatePct: midwayHighPbOver5RatePct,
        sealedCount: midwaySealedCount,
        missingQuoteCount: midwayMissingQuoteCount,
      },
      topSampleStocks: pickTopSamples(midwayStocks, 'chaseEdgePct'),
      extraHint: `追涨边际 ${chaseEdgeStats.medianPct != null ? `${chaseEdgeStats.medianPct > 0 ? '+' : ''}${chaseEdgeStats.medianPct}pp` : '—'}(复利${chaseReturnStats.medianPct != null ? `${chaseReturnStats.medianPct > 0 ? '+' : ''}${chaseReturnStats.medianPct}%` : '—'}) · 收盘中位 ${midwayCloseStats.medianPct ?? '—'}% · 亏且回落>5% ${midwayNukeRatePct ?? '—'}%`,
    },
    {
      id: 'low_suck_rebound',
      label: '低吸反核/首阴',
      ...lowSuckCombinedStats,
      minSample: 8,
      sampleSufficient: !health.top500Partial && lowSuckCombinedStats.n >= 8,
      antiNuke: antiNukeStats,
      firstRedDip: firstRedDipStats,
      subMetrics: {
        antiNuke: {
          ...antiNukeStats,
          lockedCount: antiNukeLockedCount,
          fromOpenMedianPct: antiNukeFromOpenStats.medianPct,
          fromOpenWinRatePct: antiNukeFromOpenStats.winRatePct,
          reboundFromLowMedianPct: antiNukeReboundStats.medianPct,
          breakdown: antiNukeBreakdown,
        },
        firstRedDip: {
          ...firstRedDipStats,
          lockedCount: firstRedLockedCount,
          fromOpenMedianPct: firstRedFromOpenStats.medianPct,
          fromOpenWinRatePct: firstRedFromOpenStats.winRatePct,
          reboundFromLowMedianPct: firstRedReboundStats.medianPct,
          upperHalfRatePct: firstRedUpperHalfRatePct,
        },
        combinedFromOpenMedianPct: combinedFromOpenStats.medianPct,
        combinedFromOpenWinRatePct: combinedFromOpenStats.winRatePct,
        combinedFromOpenN: combinedFromOpenStats.n,
        combinedFromOpenP20Pct: combinedFromOpenStats.p20Pct,
        combinedFromOpenP80Pct: combinedFromOpenStats.p80Pct,
        quoteCoveragePct: lowSuckQuoteCoveragePct,
      },
      topSampleStocks: pickTopSamples(lowSuckStocks, 'fromOpenPct'),
      extraHint: `反核 n=${antiNukeStats.n}(开盘起${antiNukeFromOpenStats.medianPct != null ? `${antiNukeFromOpenStats.medianPct > 0 ? '+' : ''}${antiNukeFromOpenStats.medianPct}%` : '—'}/反弹${antiNukeReboundStats.medianPct ?? '—'}%) · 分歧低吸 n=${firstRedDipStats.n}(上沿收${firstRedUpperHalfRatePct ?? '—'}%)`,
    },
    {
      id: 'trend_leader',
      label: '趋势抱团',
      ...trendStats,
      minSample: 6,
      sampleSufficient: !health.top500Partial && trendStats.n >= 6,
      newHigh20dCount: trendNewHigh20dCount,
      subMetrics: {
        universeRule: trendUniverseRule,
        newHigh20dCount: trendNewHigh20dCount,
        ma20RisingRatePct: trendMa20RisingRatePct,
        avgAmountYi: trendAvgAmountYi,
        minAmountYi: 8,
        minFloatCapYi: 30,
      },
      topSampleStocks: pickTopSamples(trendStocks, 'pct'),
      extraHint: `20日新高 ${trendNewHigh20dCount} 只 · MA20上升 ${trendMa20RisingRatePct ?? '—'}% · 均额 ${trendAvgAmountYi ?? '—'}亿`,
    },
  ];

  // 冠军模式裁决（数据不完整/撞车暂停裁决；10:00 前锁定不宣布；按统一收盘基准比较避免跨量纲混排）
  let championModeId = null;
  let championLabel = '观望等待';
  let verdictText = '';

  const openGapStats = computeDistStats(boardOpenGaps);
  if (hasDegradedSources) {
    championModeId = null;
    championLabel = '数据不完整（暂停裁决）';
    verdictText = `数据源不完整或存在日期重叠（${(degradedReasons || []).join(' / ') || (poolCollisionDetected ? '昨今池日期撞车' : '上游部分失败')}），已暂停评选主导模式并跳过缓存。`;
  } else if (beforeChampionUnlock) {
    championLabel = inAuctionWindow ? '竞价观察期（10:00 后切模式）' : '开盘定调期（10:00 前不宣布冠军）';
    verdictText = `竞价/开盘保护期：昨日涨停竞价高开中位 ${openGapStats.medianPct != null ? `${openGapStats.medianPct > 0 ? '+' : ''}${openGapStats.medianPct}%` : '—'}（n=${openGapStats.n}），低开≤-3% 核按钮 ${lowOpenNukeCount} 只；10:00 后自动切入模式冠军判定。`;
  } else {
    const eligible = modes.filter((m) => m.sampleSufficient && m.medianPct != null);
    if (!eligible.length) {
      championLabel = '样本不足（不判断）';
      verdictText = '当前各模式有效样本不足，暂不宣布赚钱效应冠军模式。';
    } else {
      // 统一按各模式代表性有效收益与对应口径胜率比较（半路采用入场复利收益、低吸采用开盘起承接、打板与趋势采用收盘中位）
      const getExecScore = (m) => {
        if (m.id === 'midway_chase') return m.subMetrics?.chaseReturnMedianPct ?? m.medianPct ?? -999;
        if (m.id === 'low_suck_rebound') return m.subMetrics?.combinedFromOpenMedianPct ?? m.medianPct ?? -999;
        return m.medianPct ?? -999;
      };
      const getExecWinRate = (m) => {
        if (m.id === 'midway_chase') return m.subMetrics?.chaseReturnWinRatePct ?? m.subMetrics?.chaseEdgeWinRatePct ?? m.winRatePct;
        if (m.id === 'low_suck_rebound') return m.subMetrics?.combinedFromOpenWinRatePct ?? m.winRatePct;
        return m.winRatePct;
      };
      const getExecWinLabel = (m) => {
        if (m.id === 'midway_chase') return '胜率';
        if (m.id === 'low_suck_rebound') return '承接正率';
        return '红盘率';
      };
      const getExecSampleN = (m) => {
        if (m.id === 'low_suck_rebound' && m.subMetrics?.combinedFromOpenN != null && m.subMetrics?.combinedFromOpenMedianPct != null) {
          return m.subMetrics.combinedFromOpenN;
        }
        return m.n;
      };
      const ranked = [...eligible].sort((a, b) => getExecScore(b) - getExecScore(a) || (getExecWinRate(b) || 0) - (getExecWinRate(a) || 0));
      const top = ranked[0];
      const topScore = getExecScore(top);
      const topWinRate = getExecWinRate(top);
      const topWinLabel = getExecWinLabel(top);
      const topSampleN = getExecSampleN(top);
      if (topScore <= -0.5) {
        championModeId = 'defensive_retreat';
        championLabel = '全模式退潮防守';
        verdictText = `全模式亏钱效应主导：最高模式「${top.label}」执行中位仅 ${topScore}%（${topWinLabel} ${topWinRate ?? '—'}%，n=${topSampleN}），建议降仓防守。`;
      } else {
        championModeId = top.id;
        championLabel = top.label;
        const boardM = modes.find((m) => m.id === 'board_hit');
        const boardNote =
          top.id !== 'board_hit' && boardM?.sampleSufficient
            ? `；打板中位 ${boardM.medianPct > 0 ? '+' : ''}${boardM.medianPct}%（晋级率 ${boardM.promotionRatePct ?? '—'}%）。`
            : '。';
        verdictText = `钱在「${top.label}」（${top.id === 'low_suck_rebound' ? '开盘承接' : top.id === 'midway_chase' ? '入场复利' : '中位'} ${topScore > 0 ? '+' : ''}${topScore}%，${topWinLabel} ${topWinRate ?? '—'}%，n=${topSampleN}）${boardNote}`;
      }
    }
  }

  // --- 题材 × 四模式交叉透视矩阵（概念 + 行业4字前缀兜底统一口径，各格严格按自身口径排序，无跨基准回填） ---
  const byConcept = new Map();
  for (const r of stockRecords) {
    const cname = String(r.conceptName || '无主线').trim() || '无主线';
    if (!byConcept.has(cname)) {
      const counts = conceptRankMap.get(cname) || lookupIndustryRank(industryRankMap, cname) || { ztCount: 0, zbCount: 0 };
      byConcept.set(cname, {
        concept: cname,
        ztCount: counts.ztCount || 0,
        zbCount: counts.zbCount || 0,
        byMode: { board_hit: [], midway_chase: [], low_suck_rebound: [], trend_leader: [] },
        allClosePcts: [],
      });
    }
    const row = byConcept.get(cname);
    row.byMode[r.mode].push(r);
    if (Number.isFinite(r.pct)) row.allClosePcts.push(r.pct);
  }

  const sortKeyForMode = (mId) =>
    mId === 'midway_chase' ? 'chaseEdgePct' : mId === 'low_suck_rebound' ? 'fromOpenPct' : 'pct';

  const allThemeRows = [...byConcept.values()]
    .map((entry) => {
      const cells = {};
      let bestCellScore = -999;
      let bestModeId = null;
      for (const mId of ['board_hit', 'midway_chase', 'low_suck_rebound', 'trend_leader']) {
        const list = entry.byMode[mId];
        const sKey = sortKeyForMode(mId);
        // 严禁跨基准回填，并保证 stats.n 与下钻 stocks 严格来自同一组有效样本
        const validList = list.filter((x) => x[sKey] != null && Number.isFinite(x[sKey]));
        const metricValues = validList.map((x) => x[sKey]);
        const stats = computeDistStats(metricValues);
        const primaryMetricPct = stats.medianPct;
        const qualified = stats.n >= 5 && primaryMetricPct != null;
        const rankScore = qualified ? round2(primaryMetricPct * Math.log(stats.n)) : null;
        if (rankScore != null && rankScore > bestCellScore) {
          bestCellScore = rankScore;
          bestModeId = mId;
        }
        cells[mId] = {
          ...stats,
          primaryMetricPct,
          metricBasis: mId === 'midway_chase' ? 'chaseEdgePp' : mId === 'low_suck_rebound' ? 'fromOpenPct' : 'closePct',
          qualified,
          rankScore,
          stocks: [...validList]
            .sort((a, b) => (b[sKey] ?? -999) - (a[sKey] ?? -999))
            .slice(0, 20)
            .map((x) => ({
              secid: x.secid || codeToSecid(x.code),
              code: x.code,
              name: x.name,
              pct: x.pct,
              openPct: x.openPct ?? null,
              lowPct: x.lowPct ?? null,
              fromOpenPct: x.fromOpenPct ?? null,
              reboundFromLowPct: x.reboundFromLowPct ?? null,
              chaseEdgePct: x.chaseEdgePct ?? null,
              subType: x.subType || null,
              amountYi: x.amountYi ?? null,
            })),
        };
      }
      // 综合中位统一按收盘涨跌幅计算（避免把 pct / chaseEdgePct / fromOpenPct 三种不同量纲混算中位）
      const overall = computeDistStats(entry.allClosePcts);
      const champCell = championModeId && cells[championModeId] ? cells[championModeId] : null;
      const sortScore =
        champCell?.rankScore != null
          ? champCell.rankScore
          : bestCellScore > -999
          ? bestCellScore
          : overall.medianPct != null && overall.n >= 3
          ? round2(overall.medianPct * Math.log(overall.n))
          : -999;
      return {
        concept: entry.concept,
        ztCount: entry.ztCount,
        zbCount: entry.zbCount,
        totalN: overall.n,
        overallMedianPct: overall.medianPct,
        overallWinRatePct: overall.winRatePct,
        bestModeId,
        sortScore,
        cells,
      };
    })
    .filter((r) => r.totalN >= 3);

  // 链内分歧双向检验：崩塌链硬剔除，分歧链打标降权（不得入选主导模式 Top3 主线）
  const dtByTheme = new Map();
  for (const s of Array.isArray(todayDtPool) ? todayDtPool : []) {
    const k = String(s?.conceptName || s?.hybk || s?.theme || s?.industry || '').trim();
    if (k) dtByTheme.set(k, (dtByTheme.get(k) || 0) + 1);
  }
  const matrixDivergence = evaluateChainDivergenceSafe(
    allThemeRows.map((r) => ({
      key: r.concept,
      label: r.concept,
      ztCount: r.ztCount,
      dtCount: dtByTheme.get(r.concept) || (r.concept.length >= 4 ? dtByTheme.get(r.concept.slice(0, 4)) || 0 : 0),
      redRatio: r.overallWinRatePct != null ? r.overallWinRatePct / 100 : null,
    })),
    sectorQuoteMap
  );

  const taggedThemeRows = allThemeRows.map((r) => {
    const ch = matrixDivergence.byTheme[r.concept] || null;
    return {
      ...r,
      chainStatus: ch?.chainStatus || 'non_mainline',
      chainBadge: ch?.chainBadge || '非主线',
      chainNote: ch?.chainNote || '',
      sectorPct: ch?.sectorPct ?? null,
    };
  });

  const collapsedExcludedThemes = taggedThemeRows.filter((r) => r.chainStatus === 'collapsed_excluded');
  const activeThemeRows = taggedThemeRows.filter((r) => r.chainStatus !== 'collapsed_excluded');

  const themeMatrix = [...activeThemeRows]
    .sort((a, b) => b.sortScore - a.sortScore || b.totalN - a.totalN)
    .slice(0, 16);

  // 从非崩塌且未降权的题材池中按主导模式独立评选 Top 3（避免崩塌/链内分歧题材冒充主线）
  const championTopThemes =
    hasDegradedSources || beforeChampionUnlock || !championModeId || championModeId === 'defensive_retreat'
      ? []
      : [...activeThemeRows]
          .filter(
            (r) =>
              r.chainStatus !== 'divergent_demoted' &&
              (r.cells[championModeId]?.n || 0) >= 3 &&
              r.cells[championModeId]?.medianPct != null
          )
          .sort(
            (a, b) =>
              (b.cells[championModeId]?.rankScore ?? -999) - (a.cells[championModeId]?.rankScore ?? -999) ||
              (b.cells[championModeId]?.medianPct ?? -999) - (a.cells[championModeId]?.medianPct ?? -999)
          )
          .slice(0, 3)
          .map((r) => ({
            concept: r.concept,
            medianPct: r.cells[championModeId].medianPct,
            winRatePct: r.cells[championModeId].winRatePct,
            n: r.cells[championModeId].n,
            ztCount: r.ztCount,
            zbCount: r.zbCount,
            chainStatus: r.chainStatus,
            chainBadge: r.chainBadge,
            chainNote: r.chainNote,
            sectorPct: r.sectorPct,
          }));

  const dataBoundaries = {
    calendarSource,
    poolCollisionDetected: Boolean(poolCollisionDetected),
    staleQuotesExcluded: Number(staleQuotesExcluded || 0),
    degradedReasons: Array.isArray(degradedReasons) ? degradedReasons : [],
    poolHealth: health,
    attributionOrder: 'board_hit(昨封住) -> low_suck_rebound(昨炸板反核) -> trend_leader(容量趋势) -> low_suck_rebound(其余反核/分歧低吸) -> midway_chase(半路追涨)',
    quoteSource: 'Tencent qt.gtimg.cn (gb18030 batch) + EastMoney clist/push2ex',
    universeRule: '全A成交额Top500(clist pn=1..5×100, fid=f6) + 全量分页涨停/炸板/跌停/强势池(pagesize=500)',
    modeBoundaries: {
      board_hit: '昨日涨停池(先按09:25零炸板且换手<5%剔除一字板)与昨日炸板池合并计算打板接力整体中位/胜率，分拆封住次日(10cm/20cm/30cm)与炸板次日(含开盘缺口、收红率、较开盘收阳率及T-1涨停买入两日净收益)，并区分全市场封板率与昨涨停晋级封板率；顶部卡片样本与低吸卡片可重叠，热力矩阵严格单归属且昨炸板统一归至低吸反核。',
      midway_chase: '基于当日成交额Top500(≥3亿，单日成交额流动性代理，非T-1冻结池)筛选非ST/非北交所/非昨涨停且开盘∈[-3%, 触发线)的标的，盘中触+4%/+6%(含封板)统计触发边际百分点(pct-triggerPct)与入场复利收益；大面仅统计冲高回落>5%且跌破触发线亏损标的；单日快照不含分钟触发时序。',
      low_suck_rebound: '反核按昨炸板/昨跌停/昨涨停低开/深水低开(10cm至-9.8%、20cm至-19.8%)分层锁定；分歧低吸(首阴代理)剔除昨涨停与当日封板涨停股，测算开盘起承接(fromOpenPct)与低点反弹(reboundFromLowPct)；热力矩阵与下钻严格按开盘承接口径(不回退收盘涨跌)，不含盘口精确买点与多日连续收阴校验。',
      trend_leader: '独立统计成交额≥8亿、流通市值≥30亿且前19日≥15%或前59日≥30%的容量趋势池(含当日趋势领涨涨停股，不混入低门槛严选8席分桶)，结合30日K线统计20日新高与MA20上升比例。',
    },
  };

  return {
    beforeChampionUnlock,
    inAuctionWindow,
    auctionSummary: {
      yestZtOpenMedianPct: openGapStats.medianPct,
      yestZtOpenSampleN: openGapStats.n,
      lowOpenNukeCount,
    },
    championModeId,
    championLabel,
    verdictText,
    modes,
    championTopThemes,
    themeMatrix,
    collapsedExcludedThemes,
    chainDivergence: {
      summary: matrixDivergence.summary,
      mainlineThemes: matrixDivergence.mainlineThemes,
      divergentThemes: matrixDivergence.divergentThemes,
      collapsedThemes: matrixDivergence.collapsedThemes,
    },
    dataBoundaries,
  };
}

// ============================================================================
// 4. 在线编排：抓公开候选池 → 并发算 K 线/异动 → 输出趋势高标三桶 & 四模式矩阵
// ============================================================================

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      try {
        out[i] = await fn(items[i], i);
      } catch {
        out[i] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

async function fetchClistWithSingleRetry(fsExpr, fid, po, pz, fields, pn = 1, retryDelayMs = 200, opts = {}) {
  try {
    const first = await fetchClistRows(fsExpr, fid, po, pz, fields, pn, opts);
    if (Array.isArray(first?.rows) && first.rows.length > 0) return first;
  } catch {
    // retry once below
  }
  if (retryDelayMs > 0) {
    await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  return fetchClistRows(fsExpr, fid, po, pz, fields, pn, opts).catch(() => ({ rows: [] }));
}

async function fetchHotConceptMembership(topConceptCount = 20) {
  const cacheKey = `hot_concept_membership_${topConceptCount}`;
  const hit = getCached(cacheKey, 120000);
  if (hit) return hit;

  const conceptRes = await fetchClistWithSingleRetry('m:90+t:3+f:!50', 'f3', 1, 60, 'f12,f14,f3,f6');
  const hotConcepts = (conceptRes.rows || [])
    .filter((r) => r.f14 && !NON_THEME_CONCEPT_RE.test(String(r.f14)))
    .slice(0, topConceptCount);

  const codeToConcepts = new Map(); // code -> [conceptName...]
  const conceptMeta = new Map();
  await mapWithConcurrency(hotConcepts, 5, async (c) => {
    const cname = String(c.f14 || '').trim();
    const bcode = String(c.f12 || '').trim();
    if (!cname || !bcode) return;
    conceptMeta.set(cname, { code: bcode, pct: round2(c.f3), ztCount: 0, zbCount: 0 });
    const members = await fetchClistWithSingleRetry(`b:${bcode}+f:!50`, 'f6', 1, 60, 'f12,f14,f3', 1, 200, { boardNameHint: cname });
    for (const m of members.rows || []) {
      const sc = String(m.f12 || '').trim();
      if (!sc) continue;
      if (!codeToConcepts.has(sc)) codeToConcepts.set(sc, []);
      codeToConcepts.get(sc).push(cname);
    }
  });

  const payload = { codeToConcepts, conceptMeta };
  return conceptMeta.size > 0 && codeToConcepts.size > 0 ? setCached(cacheKey, payload) : payload;
}

/**
 * 成交额 Top 500 流动性底座（5 页并行 pn=1..5×100, fid=f6，消除 f7 振幅榜幸存者偏差与 100 只截断）
 */
async function fetchLiquidUniverseTop500(options = {}) {
  const cacheKey = 'liquid_universe_top500';
  const expectedTradeYMD = /^\d{8}$/.test(String(options.expectedTradeYMD || '').trim())
    ? String(options.expectedTradeYMD).trim()
    : '';
  if (!options.forceRefresh) {
    const hit = getCached(cacheKey, 45000);
    const cacheDateStale = Boolean(
      hit && expectedTradeYMD && hit._qdate && hit._qdate !== expectedTradeYMD
    );
    if (hit && !cacheDateStale && !hit._hasStaleDate) return hit;
  }
  const fields = 'f12,f13,f14,f2,f3,f6,f7,f8,f15,f16,f17,f18,f21,f24,f100,f109,f110,f160,f124,f297';
  const fsExpr = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23';
  const pageSize = 100;
  const fetchPage =
    typeof options.fetchClistOverride === 'function'
      ? (pn) => options.fetchClistOverride(fsExpr, 'f6', 1, pageSize, fields, pn)
      : (pn) => fetchClistRows(fsExpr, 'f6', 1, pageSize, fields, pn);
  const retryDelayMs =
    Number.isFinite(Number(options.retryDelayMs)) && Number(options.retryDelayMs) >= 0
      ? Number(options.retryDelayMs)
      : 250;

  const pageNums = [1, 2, 3, 4, 5];
  const initialResults = await Promise.all(
    pageNums.map(async (pn) => {
      try {
        const res = await fetchPage(pn);
        const rows = Array.isArray(res?.rows) ? res.rows : [];
        return { pn, ok: rows.length > 0, res: { ...res, rows } };
      } catch {
        return { pn, ok: false, res: { rows: [] } };
      }
    })
  );

  const getReportedTotal = (items) => {
    const totals = items
      .map((it) => {
        const p = it?.res;
        return p && p.total !== undefined && p.total !== null && Number.isFinite(Number(p.total)) && Number(p.total) > 0
          ? Number(p.total)
          : null;
      })
      .filter((v) => v != null);
    return totals.length > 0 ? Math.max(...totals) : null;
  };
  const initTotal = getReportedTotal(initialResults);
  const initPage1Len = initialResults[0]?.res?.rows?.length || 0;
  const initSeen = new Set();
  const retryIndicesSet = new Set();
  for (let idx = 0; idx < initialResults.length; idx++) {
    const item = initialResults[idx];
    const rows = item.res?.rows || [];
    if (!item.ok) {
      retryIndicesSet.add(idx);
      continue;
    }
    const expPageLen =
      initTotal != null
        ? Math.min(pageSize, Math.max(0, initTotal - idx * pageSize))
        : initPage1Len >= pageSize
        ? pageSize
        : null;
    if (expPageLen != null && rows.length < expPageLen) {
      retryIndicesSet.add(idx);
    }
    let pageAdded = 0;
    let pageDup = 0;
    for (const r of rows) {
      const c = String(r?.f12 || '').trim();
      if (!c) continue;
      if (initSeen.has(c)) pageDup += 1;
      else {
        initSeen.add(c);
        pageAdded += 1;
      }
    }
    const notExhausted = initTotal == null || initSeen.size < initTotal;
    if (idx > 0 && notExhausted && (pageAdded === 0 || pageDup > 10)) {
      retryIndicesSet.add(idx);
    }
  }
  const retryIndices = [...retryIndicesSet];

  if (retryIndices.length > 0) {
    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    await Promise.all(
      retryIndices.map(async (idx) => {
        const pn = pageNums[idx];
        try {
          const res = await fetchPage(pn);
          const rows = Array.isArray(res?.rows) ? res.rows : [];
          if (rows.length > 0) {
            initialResults[idx] = { pn, ok: true, res: { ...res, rows } };
          }
        } catch {
          // keep previous result
        }
      })
    );
  }

  const failedCount = initialResults.filter((item) => !item.ok).length;
  const pages = initialResults.map((item) => item.res);
  const reportedTotal = getReportedTotal(initialResults);
  const seen = new Set();
  const out = [];
  const numOrNull = (v) => (v !== undefined && v !== null && v !== '-' && Number.isFinite(Number(v)) ? Number(v) : null);
  const parseRowQdate = (row) => {
    const rawQ = row?.f297 != null && row.f297 !== '-' ? row.f297 : row?.qdate;
    const cleaned = rawQ != null && rawQ !== '-' ? String(rawQ).replace(/-/g, '').trim() : '';
    if (/^\d{8}$/.test(cleaned)) return cleaned;
    const ts = numOrNull(row?.f124);
    if (ts != null && ts > 1e9) {
      const d = new Date((ts + 8 * 3600) * 1000);
      return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    }
    return '';
  };
  let duplicatePageCount = 0;
  let shortPageCount = 0;

  const pushUniqueRow = (r) => {
    const code = String(r.f12 || '').trim();
    if (!code) return 'skip';
    if (seen.has(code)) return 'dup';
    seen.add(code);
    const price = numOrNull(r.f2);
    const pct = numOrNull(r.f3);
    const high = numOrNull(r.f15);
    const low = numOrNull(r.f16);
    const open = numOrNull(r.f17);
    const preClose = numOrNull(r.f18);
    const amtRaw = numOrNull(r.f6);
    const floatRaw = numOrNull(r.f21);
    const gain5dPct = numOrNull(r.f109);
    const gain10dPct = numOrNull(r.f160);
    const gain20dPct = numOrNull(r.f110);
    const gain60dPct = numOrNull(r.f24);

    const openPct = open != null && preClose && preClose > 0 ? round2(((open - preClose) / preClose) * 100) : null;
    const highPct = high != null && preClose && preClose > 0 ? round2(((high - preClose) / preClose) * 100) : null;
    const lowPct = low != null && preClose && preClose > 0 ? round2(((low - preClose) / preClose) * 100) : null;
    const fromOpenPct = open != null && open > 0 && price != null && price > 0 ? round2(((price - open) / open) * 100) : null;
    const reboundFromLowPct = low != null && low > 0 && price != null && price > 0 ? round2(((price - low) / low) * 100) : null;
    const closePosInRange =
      high != null && low != null && price != null && high > low
        ? round2((price - low) / (high - low))
        : high != null && low != null && high === low && price > 0
        ? 1
        : null;
    const factorToday = pct != null ? 1 + pct / 100 : null;
    const prevGain19dPct =
      gain20dPct != null && factorToday != null && factorToday > 0.01
        ? round2(((1 + gain20dPct / 100) / factorToday - 1) * 100)
        : null;
    const prevGain59dPct =
      gain60dPct != null && factorToday != null && factorToday > 0.01
        ? round2(((1 + gain60dPct / 100) / factorToday - 1) * 100)
        : null;

    out.push({
      secid: toEmSecid(code) || (r.f13 != null ? `${r.f13}.${code}` : codeToSecid(code)),
      code,
      name: String(r.f14 || code).trim(),
      price: price != null ? round2(price) : null,
      preClose: preClose != null ? round2(preClose) : null,
      open: open != null ? round2(open) : null,
      high: high != null ? round2(high) : null,
      low: low != null ? round2(low) : null,
      pct: pct != null ? round2(pct) : null,
      openPct,
      highPct,
      lowPct,
      fromOpenPct,
      reboundFromLowPct,
      closePosInRange,
      amountYi: amtRaw != null ? round2(amtRaw / 1e8) : null,
      amplitudePct: numOrNull(r.f7) != null ? round2(Number(r.f7)) : null,
      turnoverPct: numOrNull(r.f8) != null ? round2(Number(r.f8)) : null,
      floatCapYi: floatRaw != null ? round2(floatRaw / 1e8) : null,
      industry: String(r.f100 || '').trim(),
      gain5dPct: gain5dPct != null ? round2(gain5dPct) : null,
      gain10dPct: gain10dPct != null ? round2(gain10dPct) : null,
      gain20dPct: gain20dPct != null ? round2(gain20dPct) : null,
      gain60dPct: gain60dPct != null ? round2(gain60dPct) : null,
      prevGain19dPct,
      prevGain59dPct,
      qdate: parseRowQdate(r),
    });
    return 'added';
  };

  const page1Len = pages[0]?.rows?.length || 0;
  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const page = pages[pageIdx];
    const rows = Array.isArray(page?.rows) ? page.rows : [];
    let pageAdded = 0;
    let pageDup = 0;
    for (const r of rows) {
      const status = pushUniqueRow(r);
      if (status === 'added') pageAdded += 1;
      else if (status === 'dup') pageDup += 1;
    }
    const expectedPageLen =
      reportedTotal != null
        ? Math.min(pageSize, Math.max(0, reportedTotal - pageIdx * pageSize))
        : page1Len >= pageSize
        ? pageSize
        : null;
    if (expectedPageLen != null && rows.length < expectedPageLen) {
      shortPageCount += 1;
    }
    const universeNotExhausted = reportedTotal == null || out.length < reportedTotal;
    if (pageIdx > 0 && rows.length > 0 && universeNotExhausted) {
      if (pageAdded === 0 || (rows.length >= 20 && pageDup > 10)) {
        duplicatePageCount += 1;
      }
    }
  }

  const expectedUnique =
    reportedTotal != null
      ? Math.min(pageNums.length * pageSize, reportedTotal)
      : page1Len >= pageSize
      ? pageNums.length * pageSize
      : pages.reduce((sum, p) => sum + (Array.isArray(p?.rows) ? p.rows.length : 0), 0);

  // 仅当盘中成交额排名跨页轻微漂移（缺口 <= 10 只且无短页/大面积重复页）时，用第 6 页补齐至精确 500 只
  if (
    failedCount === 0 &&
    shortPageCount === 0 &&
    duplicatePageCount === 0 &&
    expectedUnique === pageNums.length * pageSize &&
    out.length >= expectedUnique - 10 &&
    out.length < expectedUnique
  ) {
    try {
      const extra = await fetchPage(pageNums.length + 1);
      for (const r of Array.isArray(extra?.rows) ? extra.rows : []) {
        if (out.length >= expectedUnique) break;
        pushUniqueRow(r);
      }
    } catch {
      // non-fatal; will fall through to truncatedUniverse check
    }
  }

  // 当 Top500 来自腾讯备用排行（缺少开盘/高低/昨收/qdate）时，通过腾讯 qt.gtimg.cn 批量快照一次补齐 OHLC 与交易日
  if (typeof options.fetchClistOverride !== 'function' && out.length > 0) {
    const needOhlc = out.filter((item) => item.open == null || item.preClose == null || item.high == null || item.low == null);
    if (needOhlc.length > 0) {
      const qMap = await fetchCnBatchQuotes(needOhlc.map((x) => x.secid || x.code)).catch(() => new Map());
      for (const item of needOhlc) {
        const q = qMap.get(item.code);
        if (!q) continue;
        const price = q.price ?? item.price;
        const preClose = q.preClose ?? item.preClose;
        const open = q.open ?? item.open;
        const high = q.high ?? item.high;
        const low = q.low ?? item.low;
        const pct = q.pct ?? item.pct;
        item.price = price != null ? round2(price) : item.price;
        item.preClose = preClose != null ? round2(preClose) : item.preClose;
        item.open = open != null ? round2(open) : item.open;
        item.high = high != null ? round2(high) : item.high;
        item.low = low != null ? round2(low) : item.low;
        item.pct = pct != null ? round2(pct) : item.pct;
        item.openPct = open != null && preClose && preClose > 0 ? round2(((open - preClose) / preClose) * 100) : item.openPct;
        item.highPct = high != null && preClose && preClose > 0 ? round2(((high - preClose) / preClose) * 100) : item.highPct;
        item.lowPct = low != null && preClose && preClose > 0 ? round2(((low - preClose) / preClose) * 100) : item.lowPct;
        item.fromOpenPct = open != null && open > 0 && price != null && price > 0 ? round2(((price - open) / open) * 100) : item.fromOpenPct;
        item.reboundFromLowPct = low != null && low > 0 && price != null && price > 0 ? round2(((price - low) / low) * 100) : item.reboundFromLowPct;
        item.closePosInRange =
          high != null && low != null && price != null && high > low
            ? round2((price - low) / (high - low))
            : high != null && low != null && high === low && price > 0
            ? 1
            : item.closePosInRange;
        const rawQtDate = q.qdate || q.tradeDate;
        if (!item.qdate && rawQtDate) {
          const ymd = String(rawQtDate).replace(/-/g, '').slice(0, 8);
          if (/^\d{8}$/.test(ymd)) item.qdate = ymd;
        }
      }
    }
  }

  const truncatedUniverse = expectedUnique > 0 && out.length < expectedUnique;
  const rowQdates = out.map((r) => r.qdate).filter((d) => /^\d{8}$/.test(String(d || '')));
  const staleDateRows = expectedTradeYMD ? rowQdates.filter((d) => d !== expectedTradeYMD).length : 0;
  out._partial = failedCount > 0 || shortPageCount > 0 || duplicatePageCount > 0 || truncatedUniverse;
  out._failed = failedCount === pageNums.length;
  out._fetchedPages = pageNums.length - failedCount;
  out._expectedPages = pageNums.length;
  out._expectedUnique = expectedUnique;
  out._duplicatePages = duplicatePageCount;
  out._shortPages = shortPageCount;
  out._truncated = truncatedUniverse;
  out._staleDateRows = staleDateRows;
  out._hasStaleDate = staleDateRows > 0;
  out._qdate = rowQdates.length > 0 && rowQdates.every((d) => d === rowQdates[0]) ? rowQdates[0] : '';
  // 严禁缓存缺页、短页、重复页、陈旧交易日或未凑齐预期唯一标的数的 Top500 底座
  return out.length > 0 && !out._partial && !out._hasStaleDate ? setCached(cacheKey, out) : out;
}

async function fetchTrendHighBoards(overrideCfg = null, options = {}) {
  const cfg = overrideCfg ? sanitizeTrendConfig({ ...loadTrendHighBoardConfig(), ...overrideCfg }) : loadTrendHighBoardConfig();
  const cacheKey = `trend_hb_${JSON.stringify(cfg)}`;
  if (!options.forceRefresh) {
    const hit = getCached(cacheKey, 45000);
    if (hit) return hit;
  }

  const pre = options.prefetched || {};
  const cal = pre.cal || (await resolveTradeCalendarDates({ forceRefresh: Boolean(options.forceRefresh) }).catch(() => null));
  const todayYMD = cal?.todayYMD || formatYYYYMMDD(new Date());
  const d1 = cal?.prevYMD || prevWeekdayYYYYMMDD(todayYMD);
  const d2 = cal?.d2YMD || prevWeekdayYYYYMMDD(d1);
  const d3 = cal?.d3YMD || prevWeekdayYYYYMMDD(d2);

  const [ztTodayRes, zbTodayRes, dtTodayRes, qsRes, top500, zt1Res, zt2Res, zt3Res, conceptData] = await Promise.all([
    pre.ztTodayRes ? Promise.resolve(pre.ztTodayRes) : fetchTopicPoolAll('getTopicZTPool', todayYMD, 'lbc:desc', 500, { timeoutMs: 8000 }).catch(() => null),
    pre.zbTodayRes ? Promise.resolve(pre.zbTodayRes) : fetchTopicPoolAll('getTopicZBPool', todayYMD, 'fbt:asc', 500, { timeoutMs: 7500 }).catch(() => null),
    pre.dtTodayRes ? Promise.resolve(pre.dtTodayRes) : fetchTopicPoolAll('getTopicDTPool', todayYMD, 'fund:asc', 500, { timeoutMs: 6000 }).catch(() => null),
    fetchTopicPoolAll('getTopicQSPool', todayYMD, 'zdp:desc', 500, { timeoutMs: 7500 }).catch(() => null),
    pre.top500
      ? Promise.resolve(pre.top500)
      : fetchLiquidUniverseTop500({ forceRefresh: Boolean(options.forceRefresh), expectedTradeYMD: todayYMD }).catch(() => []),
    pre.yestZtRes ? Promise.resolve(pre.yestZtRes) : fetchTopicPoolAll('getTopicZTPool', d1, 'lbc:desc', 500, { timeoutMs: 7000 }).catch(() => null),
    fetchTopicPoolAll('getTopicZTPool', d2, 'lbc:desc', 500, { timeoutMs: 7000 }).catch(() => null),
    fetchTopicPoolAll('getTopicZTPool', d3, 'lbc:desc', 500, { timeoutMs: 7000 }).catch(() => null),
    pre.conceptData ? Promise.resolve(pre.conceptData) : fetchHotConceptMembership(20).catch(() => ({ codeToConcepts: new Map(), conceptMeta: new Map() })),
  ]);

  const isValidYmd = (v) => /^\d{8}$/.test(String(v || '').trim());
  const isTodayPoolInvalid = (res) =>
    !res ||
    Boolean(
      res.failed ||
        res.partial ||
        res.missingQdate ||
        res.missingTc ||
        res.pageQdateMismatch ||
        !isValidYmd(res.qdate) ||
        (todayYMD && res.qdate !== todayYMD)
    );
  const isHistPoolInvalid = (res, histYMD) => {
    if (!res || res.failed || res.partial || res.missingQdate || res.missingTc || res.pageQdateMismatch) return true;
    if (!isValidYmd(res.qdate)) return true;
    // 东财 push2ex 历史切片返回 data.qdate = 最新市场交易日(todayYMD) 或切片日(histYMD)；
    // 缺失 qdate、qdate < histYMD 或既非 histYMD 也非 todayYMD 即判定为错日污染！
    if (histYMD && res.qdate < histYMD) return true;
    if (histYMD && todayYMD && res.qdate !== histYMD && res.qdate !== todayYMD) return true;
    return false;
  };

  const ztTodayFailed = isTodayPoolInvalid(ztTodayRes);
  const qsTodayFailed = isTodayPoolInvalid(qsRes);
  const ztTodayPool = ztTodayFailed ? [] : ztTodayRes?.pool || [];
  const todayZtCodes = new Set(ztTodayPool.map((s) => String(s.c || '')));
  const maxBoard = ztTodayPool.reduce((mx, s) => Math.max(mx, Number(s.lbc || 1)), 0);
  const expectedTrendTradeYMD = (!ztTodayFailed && ztTodayRes?.qdate) || todayYMD;
  const freshTop500 = (top500 || []).filter(
    (r) => !(r.qdate && isValidYmd(r.qdate) && expectedTrendTradeYMD && r.qdate !== expectedTrendTradeYMD)
  );
  const staleTop500Count = Math.max((top500 || []).length - freshTop500.length, top500?._staleDateRows || 0);

  // 统计各概念与行业今日涨停数（兼容 push2ex hybk 4 字截断）
  const conceptZtCounts = new Map();
  const industryZtCounts = new Map();
  for (const s of ztTodayPool) {
    const cs = conceptData.codeToConcepts.get(String(s.c || '')) || [];
    for (const cn of cs) conceptZtCounts.set(cn, (conceptZtCounts.get(cn) || 0) + 1);
    const ind = String(s.hybk || '').trim();
    if (ind) industryZtCounts.set(ind, (industryZtCounts.get(ind) || 0) + 1);
  }
  const pickPrimaryConcept = (code, fallbackIndustry) => {
    const cs = conceptData.codeToConcepts.get(code) || [];
    if (!cs.length) {
      const ind = String(fallbackIndustry || '').trim();
      const cnt = lookupIndustryRank(industryZtCounts, ind) || 0;
      return { conceptName: ind || '无主线', conceptZtCount: cnt };
    }
    const sorted = [...cs].sort((a, b) => (conceptZtCounts.get(b) || 0) - (conceptZtCounts.get(a) || 0));
    return { conceptName: sorted[0], conceptZtCount: conceptZtCounts.get(sorted[0]) || 0 };
  };

  // 近 3 日断板映射（防历史池失败/错日/日期重复/快照撞车导致 B 桶误落 A/C 桶）
  const recentZtMap = new Map();
  const degradedReasons = [];
  if (ztTodayFailed) degradedReasons.push('ztToday_incomplete');
  if (qsTodayFailed) degradedReasons.push('qsToday_incomplete');
  if (top500?._partial) degradedReasons.push(`top500_partial(${top500._fetchedPages}/${top500._expectedPages})`);
  if (staleTop500Count > 0) degradedReasons.push(`top500_stale_date(${staleTop500Count})`);
  let histPoolDegraded = false;
  const ztHistCandidates = [
    { tag: 'd1', ymd: d1, res: zt1Res },
    { tag: 'd2', ymd: d2, res: zt2Res },
    { tag: 'd3', ymd: d3, res: zt3Res },
  ];
  const seenHistYmds = new Set(todayYMD ? [todayYMD] : []);
  const seenHistPools = !ztTodayFailed && ztTodayRes?.pool?.length ? [ztTodayRes] : [];
  for (const { tag, ymd, res } of ztHistCandidates) {
    if (isHistPoolInvalid(res, ymd)) {
      histPoolDegraded = true;
      degradedReasons.push(`hist_${tag}_${!res || res.failed ? 'failed' : res.partial ? 'partial' : 'qdate_mismatch'}`);
      continue;
    }
    if (!ymd || seenHistYmds.has(ymd)) {
      histPoolDegraded = true;
      degradedReasons.push(`hist_${tag}_date_duplicate`);
      continue;
    }
    seenHistYmds.add(ymd);
    if (!res?.pool?.length) continue;
    if (seenHistPools.some((prevPool) => isSameTopicPoolSnapshot(prevPool, res))) {
      histPoolDegraded = true;
      degradedReasons.push(`hist_${tag}_snapshot_collision`);
      continue;
    }
    seenHistPools.push(res);
    for (const s of res.pool) {
      const c = String(s.c || '');
      if (!c || todayZtCodes.has(c) || recentZtMap.has(c)) continue;
      recentZtMap.set(c, {
        code: c,
        name: String(s.n || c),
        lbc: Number(s.lbc || 1),
        stat: s.zttj ? `${s.zttj.days}天${s.zttj.ct}板` : `${s.lbc || 1}板`,
        amountYi: round2(Number(s.amount || 0) / 1e8) || 0,
        firstSealTime: String(s.fbt || '').padStart(6, '0').slice(0, 4),
        industry: String(s.hybk || ''),
      });
    }
  }

  // 当日涨停池或近 3 日历史涨停池不完整时，严禁将当日涨停或断板反包标的误分入桶 A/桶 B/桶 C
  if (ztTodayFailed || histPoolDegraded) {
    const parseQdateIso = (raw) => {
      const s = String(raw || '').replace(/-/g, '').trim();
      return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null;
    };
    return {
      ok: true,
      tradeDate: (!ztTodayFailed && parseQdateIso(ztTodayRes?.qdate)) || parseQdateIso(zbTodayRes?.qdate) || cal?.todayIso || null,
      fetchedAt: nowOffsetISO(),
      dataStatus: ztTodayFailed ? 'degraded' : 'partial',
      histPoolDegraded,
      degradedReasons,
      scannedCandidates: 0,
      scannedKlines: 0,
      config: cfg,
      spaceHeight: {
        maxBoard: ztTodayFailed ? 0 : maxBoard,
        trendTop20dPct: null,
        trendLeaderName: null,
        trendLeaderCode: null,
        trendNewHigh60dCount: 0,
        dominantSpaceAnchor: '数据降级（暂停空间裁决）',
      },
      buckets: { bucketA_ma5Trend: [], bucketB_breakRebound: [], bucketC_capacityNewHigh: [], folded_overheat: [] },
      counts: { bucketA: 0, bucketB: 0, bucketC: 0, foldedOverheat: 0 },
      _meta: { todayZtCount: ztTodayPool.length, todayZbCount: (zbTodayRes?.pool || []).length },
    };
  }

  // 合并三大候选源（强势股池 + 成交额 Top500 + 近 3 日断板，严格过滤失效池与陈旧交易日行情）
  const candidateMap = new Map();
  for (const s of qsTodayFailed ? [] : qsRes?.pool || []) {
    const code = String(s.c || '');
    if (!code || todayZtCodes.has(code)) continue;
    candidateMap.set(code, {
      secid: codeToSecid(code),
      code,
      name: String(s.n || code),
      price: round2(Number(s.p || 0) / 1000),
      pct: round2(Number(s.zdp)),
      amountYi: round2(Number(s.amount || 0) / 1e8),
      turnoverPct: round2(Number(s.hs)),
      floatCapYi: round2(Number(s.ltsz || 0) / 1e8),
      industry: String(s.hybk || ''),
      prevGain19dPct: null,
      prevGain59dPct: null,
    });
  }
  for (const r of freshTop500) {
    const code = String(r.code || '');
    if (!code || todayZtCodes.has(code)) continue;
    const prev = candidateMap.get(code);
    if (!prev) {
      candidateMap.set(code, {
        secid: r.secid,
        code,
        name: r.name,
        price: r.price,
        pct: r.pct,
        amountYi: r.amountYi,
        turnoverPct: r.turnoverPct,
        floatCapYi: r.floatCapYi,
        industry: r.industry,
        prevGain19dPct: r.prevGain19dPct,
        prevGain59dPct: r.prevGain59dPct,
      });
    } else {
      prev.prevGain19dPct = r.prevGain19dPct;
      prev.prevGain59dPct = r.prevGain59dPct;
    }
  }
  for (const [code, meta] of recentZtMap.entries()) {
    if (!candidateMap.has(code) && candidateMap.size < 650) {
      candidateMap.set(code, {
        secid: codeToSecid(code),
        code,
        name: meta.name,
        price: null,
        pct: null,
        amountYi: null,
        turnoverPct: null,
        floatCapYi: null,
        industry: meta.industry,
        prevGain19dPct: null,
        prevGain59dPct: null,
      });
    }
  }

  // 为缺失实时报价的断板候选补拉腾讯 qt.gtimg.cn 批量实时价（校验行情交易日防止陈旧/无日期行情混入）
  const needQuoteCodes = [...candidateMap.values()].filter((x) => x.pct == null).map((x) => x.secid || x.code).filter(Boolean);
  let staleTrendQtCount = 0;
  if (needQuoteCodes.length > 0) {
    const qMap = await fetchCnBatchQuotes(needQuoteCodes).catch(() => new Map());
    for (const [c, q] of qMap.entries()) {
      const item = candidateMap.get(c);
      if (!item || !q || q.suspended) continue;
      const qtYmd = String(q.qdate || q.tradeDate || '').replace(/-/g, '').slice(0, 8);
      const hasValidQtDate = /^\d{8}$/.test(qtYmd);
      if (expectedTrendTradeYMD && (!hasValidQtDate || qtYmd !== expectedTrendTradeYMD)) {
        staleTrendQtCount += 1;
        continue;
      }
      if (q.price != null) item.price = q.price;
      if (q.pct != null) item.pct = q.pct;
      if (q.amountYi != null) item.amountYi = q.amountYi;
      if (q.turnoverPct != null) item.turnoverPct = q.turnoverPct;
      if (q.floatCapYi != null) item.floatCapYi = q.floatCapYi;
    }
  }
  if (staleTrendQtCount > 0) {
    degradedReasons.push(`qt_stale_quotes(${staleTrendQtCount})`);
  }

  // 预筛后拉取 65 日 K 线：均衡保留「高成交容量前 45 + 前瞻趋势达标股 + 强势涨幅/断板小中盘前 40」
  const validCandidates = [...candidateMap.values()].filter(
    (s) => !isStOrDelistingName(s.name) && !isBseCode(s.code)
  );
  const byAmt = [...validCandidates].sort((a, b) => (b.amountYi || 0) - (a.amountYi || 0)).slice(0, 45);
  const byExAnteTrend = [...validCandidates]
    .filter(
      (s) =>
        (s.amountYi ?? 0) >= Math.min(cfg.minAvgAmt5dYi10cm, cfg.minAvgAmt5dYi20cm) &&
        ((s.prevGain19dPct ?? -99) >= 12 || (s.prevGain59dPct ?? -99) >= 25)
    )
    .sort((a, b) => (b.pct ?? -99) - (a.pct ?? -99) || (b.amountYi || 0) - (a.amountYi || 0))
    .slice(0, 40);
  const byStrengthAndBreak = [...validCandidates]
    .filter((s) => recentZtMap.has(s.code) || ((s.pct ?? -99) >= 2 && (s.amountYi ?? 0) >= Math.min(cfg.minAvgAmt5dYi10cm, cfg.minAvgAmt5dYi20cm) * 0.7))
    .sort((a, b) => (recentZtMap.has(b.code) ? 1 : 0) - (recentZtMap.has(a.code) ? 1 : 0) || (b.pct ?? -99) - (a.pct ?? -99))
    .slice(0, 35);
  const mergedPreMap = new Map();
  for (const s of [...byExAnteTrend, ...byStrengthAndBreak, ...byAmt]) {
    if (!mergedPreMap.has(s.code)) mergedPreMap.set(s.code, s);
  }
  const prefiltered = [...mergedPreMap.values()].slice(0, 110);

  // 链内分歧双向检验（用于趋势高标硬剔除崩塌链 & 标注分歧降权链）
  const dtTodayPool = !isTodayPoolInvalid(dtTodayRes) && Array.isArray(dtTodayRes?.pool) ? dtTodayRes.pool : [];
  const dtCountsByTheme = new Map();
  for (const s of dtTodayPool) {
    const sc = String(s.c || '');
    for (const cn of conceptData.codeToConcepts.get(sc) || []) {
      dtCountsByTheme.set(cn, (dtCountsByTheme.get(cn) || 0) + 1);
    }
    const ind = String(s.hybk || '').trim();
    if (ind) dtCountsByTheme.set(ind, (dtCountsByTheme.get(ind) || 0) + 1);
  }
  const trendSectorQuoteMap = new Map();
  if (conceptData?.conceptMeta instanceof Map) {
    for (const [cname, meta] of conceptData.conceptMeta.entries()) {
      if (meta && meta.pct != null) trendSectorQuoteMap.set(cname, { pct: meta.pct });
    }
  }
  if (options.sectorQuoteMap) {
    const extraEntries = options.sectorQuoteMap instanceof Map ? options.sectorQuoteMap.entries() : Object.entries(options.sectorQuoteMap);
    for (const [k, v] of extraEntries) trendSectorQuoteMap.set(k, v);
  }
  const trendDivKeys = new Set([
    ...conceptZtCounts.keys(),
    ...industryZtCounts.keys(),
    ...dtCountsByTheme.keys(),
    ...trendSectorQuoteMap.keys(),
  ]);
  const trendChainDivergence = evaluateChainDivergenceSafe(
    [...trendDivKeys].map((k) => ({
      key: k,
      label: k,
      ztCount: conceptZtCounts.get(k) || industryZtCounts.get(k) || 0,
      dtCount: dtCountsByTheme.get(k) || 0,
    })),
    trendSectorQuoteMap
  );

  const buckets = {
    bucketA_ma5Trend: [],
    bucketB_breakRebound: [],
    bucketC_capacityNewHigh: [],
    folded_overheat: [],
  };
  let scannedKlines = 0;

  const evalResults = await mapWithConcurrency(prefiltered, 8, async (stock) => {
    const klines = await fetchMultiTimeframeKlines(stock.secid, 'CN', 'day', 65).catch(() => []);
    if (!Array.isArray(klines) || klines.length < 21) return null;
    scannedKlines += 1;
    const primaryC = pickPrimaryConcept(stock.code, stock.industry);
    const enrichedStock = { ...stock, ...primaryC };
    const firstPass = evaluateTrendHighBoardCandidate(enrichedStock, klines, cfg, {
      todayZtCodes,
      recentZtMap,
      chainDivergenceMap: trendChainDivergence.byTheme,
    });
    if (!firstPass.eligible) return null;
    // 强制为全部合格桶（桶 A / 桶 B / 桶 C / 过热池）补跑单股异动红线测算，保证红线沉底一致
    const anomaly = await computeSingleStockAnomaly(stock.secid, stock.name, 0).catch(() => null);
    return evaluateTrendHighBoardCandidate(enrichedStock, klines, cfg, {
      todayZtCodes,
      recentZtMap,
      anomaly,
      chainDivergenceMap: trendChainDivergence.byTheme,
    });
  });

  for (const r of evalResults) {
    if (!r || !r.eligible || !r.card) continue;
    if (buckets[r.bucket]) buckets[r.bucket].push(r.card);
  }

  // 桶内排序：异动临近红线的沉底，其余按 所属概念涨停家数降序 -> MA5乖离从低到高 -> 20日回撤从小到大
  const sortBucket = (arr) =>
    arr
      .sort((a, b) => {
        if (a.anomalyNearRedline !== b.anomalyNearRedline) return a.anomalyNearRedline ? 1 : -1;
        if ((b.conceptZtCount || 0) !== (a.conceptZtCount || 0)) return (b.conceptZtCount || 0) - (a.conceptZtCount || 0);
        if ((a.ma5BiasPct ?? 99) !== (b.ma5BiasPct ?? 99)) return (a.ma5BiasPct ?? 99) - (b.ma5BiasPct ?? 99);
        return (a.maxDrawdown20dPct ?? 99) - (b.maxDrawdown20dPct ?? 99);
      })
      .slice(0, cfg.maxPerBucket);

  buckets.bucketA_ma5Trend = sortBucket(buckets.bucketA_ma5Trend);
  buckets.bucketB_breakRebound = sortBucket(buckets.bucketB_breakRebound);
  buckets.bucketC_capacityNewHigh = sortBucket(buckets.bucketC_capacityNewHigh);
  buckets.folded_overheat = buckets.folded_overheat.slice(0, 12);

  const allQualifiedAC = [...buckets.bucketA_ma5Trend, ...buckets.bucketC_capacityNewHigh];
  const topTrendStock = [...allQualifiedAC].sort((a, b) => (b.gain20dPct ?? -99) - (a.gain20dPct ?? -99))[0] || null;

  const spaceHeight = {
    maxBoard,
    trendTop20dPct: topTrendStock?.gain20dPct ?? null,
    trendLeaderName: topTrendStock?.name ?? null,
    trendLeaderCode: topTrendStock?.code ?? null,
    trendNewHigh60dCount: allQualifiedAC.filter((x) => x.isNewHigh60d).length,
    dominantSpaceAnchor:
      degradedReasons.length > 0
        ? '数据降级（暂停空间裁决）'
        : maxBoard <= 3 && allQualifiedAC.some((x) => x.isNewHigh60d || (x.gain20dPct ?? 0) >= 40)
        ? '趋势高标主导市场空间'
        : maxBoard >= 5
        ? '连板龙头主导市场空间'
        : '连板与趋势双轨均衡',
  };

  const parseQdateIso = (raw) => {
    const s = String(raw || '').replace(/-/g, '').trim();
    if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return null;
  };
  const trendTradeDate =
    parseQdateIso(ztTodayRes?.qdate) ||
    parseQdateIso(zbTodayRes?.qdate) ||
    cal?.todayIso ||
    (scannedKlines > 0 ? `${todayYMD.slice(0, 4)}-${todayYMD.slice(4, 6)}-${todayYMD.slice(6, 8)}` : null);

  const trendDataStatus =
    scannedKlines <= 0 ? 'degraded' : degradedReasons.length > 0 ? 'partial' : 'live';

  const payload = {
    ok: true,
    tradeDate: trendTradeDate,
    fetchedAt: nowOffsetISO(),
    dataStatus: trendDataStatus,
    histPoolDegraded,
    degradedReasons,
    scannedCandidates: prefiltered.length,
    scannedKlines,
    config: cfg,
    spaceHeight,
    buckets,
    chainDivergence: {
      summary: trendChainDivergence.summary,
      mainlineThemes: trendChainDivergence.mainlineThemes,
      divergentThemes: trendChainDivergence.divergentThemes,
      collapsedThemes: trendChainDivergence.collapsedThemes,
    },
    counts: {
      bucketA: buckets.bucketA_ma5Trend.length,
      bucketB: buckets.bucketB_breakRebound.length,
      bucketC: buckets.bucketC_capacityNewHigh.length,
      foldedOverheat: buckets.folded_overheat.length,
    },
    _meta: {
      todayZtCount: ztTodayPool.length,
      todayZbCount: (zbTodayRes?.pool || []).length,
    },
  };
  return trendDataStatus === 'live' ? setCached(cacheKey, payload) : payload;
}

async function fetchProfitEffectMatrix(options = {}) {
  const cacheKey = 'profit_effect_matrix';
  if (!options.forceRefresh) {
    const hit = getCached(cacheKey, 30000);
    if (hit) return hit;
  }

  const now = new Date();
  const nowHHMM = now.getHours() * 60 + now.getMinutes();
  const cal = await resolveTradeCalendarDates({ now, forceRefresh: Boolean(options.forceRefresh) }).catch(() => null);
  const todayYMD = cal?.todayYMD || formatYYYYMMDD(now);
  const prevYMD = cal?.prevYMD || prevWeekdayYYYYMMDD(todayYMD);

  const [ztTodayRes, zbTodayRes, dtTodayRes, yestZtRes, yestZbRes, yestDtRes, yestQsRes, top500, conceptData] = await Promise.all([
    fetchTopicPoolAll('getTopicZTPool', todayYMD, 'lbc:desc', 500, { timeoutMs: 8000 }).catch(() => null),
    fetchTopicPoolAll('getTopicZBPool', todayYMD, 'fbt:asc', 500, { timeoutMs: 7500 }).catch(() => null),
    fetchTopicPoolAll('getTopicDTPool', todayYMD, 'fund:asc', 500, { timeoutMs: 6000 }).catch(() => null),
    fetchTopicPoolAll('getTopicZTPool', prevYMD, 'lbc:desc', 500, { timeoutMs: 8000 }).catch(() => null),
    fetchTopicPoolAll('getTopicZBPool', prevYMD, 'fbt:asc', 500, { timeoutMs: 7500 }).catch(() => null),
    fetchTopicPoolAll('getTopicDTPool', prevYMD, 'fund:asc', 500, { timeoutMs: 7500 }).catch(() => null),
    fetchTopicPoolAll('getTopicQSPool', prevYMD, 'zdp:desc', 500, { timeoutMs: 7500 }).catch(() => null),
    fetchLiquidUniverseTop500({ forceRefresh: Boolean(options.forceRefresh), expectedTradeYMD: todayYMD }).catch(() => []),
    fetchHotConceptMembership(20).catch(() => ({ codeToConcepts: new Map(), conceptMeta: new Map() })),
  ]);

  const isValidYmd = (v) => /^\d{8}$/.test(String(v || '').trim());
  const isTodayPoolInvalid = (res) =>
    !res ||
    Boolean(
      res.failed ||
        res.partial ||
        res.missingQdate ||
        res.missingTc ||
        res.pageQdateMismatch ||
        !isValidYmd(res.qdate) ||
        (todayYMD && res.qdate !== todayYMD)
    );
  const isHistPoolInvalid = (res, histYMD) => {
    if (!res || res.failed || res.partial || res.missingQdate || res.missingTc || res.pageQdateMismatch) return true;
    if (!isValidYmd(res.qdate)) return true;
    // 东财 push2ex 历史切片返回 data.qdate = 最新市场交易日(todayYMD) 或切片日(histYMD)；
    // 缺失 qdate、qdate < histYMD 或既非 histYMD 也非 todayYMD 时判定错日；同日快照撞车由 isSameTopicPoolSnapshot 独立拦截
    if (histYMD && res.qdate < histYMD) return true;
    if (histYMD && todayYMD && res.qdate !== histYMD && res.qdate !== todayYMD) return true;
    return false;
  };
  const poolReasonTag = (res) =>
    !res || res.failed
      ? '失败'
      : res.missingQdate
      ? '缺日期'
      : res.missingTc
      ? '缺计数'
      : res.pageQdateMismatch
      ? '分页跨日'
      : res.partial
      ? '缺页'
      : '错日';
  const ztTodayFailed = isTodayPoolInvalid(ztTodayRes);
  const zbTodayFailed = isTodayPoolInvalid(zbTodayRes);
  const yestZtFailed = isHistPoolInvalid(yestZtRes, prevYMD);
  const yestZbFailed = isHistPoolInvalid(yestZbRes, prevYMD);
  const yestDtFailed = isHistPoolInvalid(yestDtRes, prevYMD);
  const yestQsFailed = isHistPoolInvalid(yestQsRes, prevYMD);
  const top500Partial = !Array.isArray(top500) || top500.length === 0 || Boolean(top500._partial);

  const poolCollisionDetected =
    prevYMD === todayYMD ||
    isSameTopicPoolSnapshot(ztTodayRes, yestZtRes) ||
    isSameTopicPoolSnapshot(zbTodayRes, yestZbRes);

  const degradedReasons = [];
  if (poolCollisionDetected) degradedReasons.push('昨今专题池日期重叠');
  if (ztTodayFailed) degradedReasons.push(`今日涨停池异常(${poolReasonTag(ztTodayRes)})`);
  if (zbTodayFailed) degradedReasons.push(`今日炸板池异常(${poolReasonTag(zbTodayRes)})`);
  if (yestZtFailed) degradedReasons.push(`昨日涨停池异常(${poolReasonTag(yestZtRes)})`);
  if (yestZbFailed) degradedReasons.push(`昨日炸板池异常(${poolReasonTag(yestZbRes)})`);
  if (yestDtFailed) degradedReasons.push(`昨日跌停池异常(${poolReasonTag(yestDtRes)})`);
  if (yestQsFailed) degradedReasons.push(`昨日强势池异常(${poolReasonTag(yestQsRes)})`);
  if (top500Partial) {
    const dupSuffix = top500?._duplicatePages ? `, 重复页${top500._duplicatePages}` : '';
    const shortSuffix = top500?._shortPages ? `, 短页${top500._shortPages}` : '';
    const truncSuffix = top500?._truncated ? `, 仅${top500.length}/${top500._expectedUnique ?? 500}只` : '';
    degradedReasons.push(`活跃股Top500不完整(${top500?._fetchedPages ?? 0}/${top500?._expectedPages ?? 5}页${dupSuffix}${shortSuffix}${truncSuffix})`);
  }

  const ztTodayPool = ztTodayFailed ? [] : ztTodayRes?.pool || [];
  const zbTodayPool = zbTodayFailed ? [] : zbTodayRes?.pool || [];
  const yestZtPool = poolCollisionDetected || yestZtFailed ? [] : yestZtRes?.pool || [];
  const yestZbPool = poolCollisionDetected || yestZbFailed ? [] : yestZbRes?.pool || [];
  const yestDtPool = poolCollisionDetected || yestDtFailed ? [] : yestDtRes?.pool || [];
  const yestQsPool = poolCollisionDetected || yestQsFailed ? [] : yestQsRes?.pool || [];
  const todayZtCodes = new Set(ztTodayPool.map((s) => String(s.c || '')));
  const todayZbCodes = new Set(zbTodayPool.map((s) => String(s.c || '')));
  const yestZtCodeSet = new Set(yestZtPool.map((s) => String(s.c || '')));

  // 统计热点概念 & 行业维度今日涨停与炸板数（兼容 hybk 4 字截断）
  const conceptRankMap = new Map();
  const industryRankMap = new Map();
  for (const s of ztTodayPool) {
    const code = String(s.c || '');
    for (const cn of conceptData.codeToConcepts.get(code) || []) {
      const m = conceptRankMap.get(cn) || { ztCount: 0, zbCount: 0 };
      m.ztCount += 1;
      conceptRankMap.set(cn, m);
    }
    const ind = String(s.hybk || '').trim();
    if (ind) {
      const im = industryRankMap.get(ind) || { ztCount: 0, zbCount: 0 };
      im.ztCount += 1;
      industryRankMap.set(ind, im);
    }
  }
  for (const s of zbTodayPool) {
    const code = String(s.c || '');
    for (const cn of conceptData.codeToConcepts.get(code) || []) {
      const m = conceptRankMap.get(cn) || { ztCount: 0, zbCount: 0 };
      m.zbCount += 1;
      conceptRankMap.set(cn, m);
    }
    const ind = String(s.hybk || '').trim();
    if (ind) {
      const im = industryRankMap.get(ind) || { ztCount: 0, zbCount: 0 };
      im.zbCount += 1;
      industryRankMap.set(ind, im);
    }
  }

  const pickConcept = (code, fallback) => {
    const cs = (conceptData.codeToConcepts.get(code) || []).filter((c) => !NON_THEME_CONCEPT_RE.test(c));
    if (!cs.length) return String(fallback || '').trim() || '无主线';
    return [...cs].sort(
      (a, b) =>
        (conceptRankMap.get(b)?.ztCount || 0) - (conceptRankMap.get(a)?.ztCount || 0) ||
        (conceptData.conceptMeta?.get(b)?.pct || 0) - (conceptData.conceptMeta?.get(a)?.pct || 0)
    )[0];
  };

  // 全量拉取昨日涨停 + 昨日炸板 + 昨日跌停 + 昨日强势股的今日实时报价（腾讯 qt.gtimg.cn 批量），并校验行情交易日防止陈旧报价混入
  const expectedTradeYMD = (!ztTodayFailed && ztTodayRes?.qdate) || (!zbTodayFailed && zbTodayRes?.qdate) || todayYMD;
  const yestMetaMap = new Map();
  for (const s of [...yestZtPool, ...yestZbPool, ...yestDtPool, ...yestQsPool]) {
    const code = String(s.c || '').trim();
    if (code && !yestMetaMap.has(code)) yestMetaMap.set(code, s);
  }
  const needCodes = [...yestMetaMap.keys()];
  const qtQuotes = await fetchCnBatchQuotes(needCodes).catch(() => new Map());
  const top500ByCode = new Map((top500 || []).map((r) => [r.code, r]));

  const liveQuoteMap = new Map();
  let staleQuotesExcluded = 0;
  for (const code of needCodes) {
    const q = qtQuotes.get(code);
    const meta = yestMetaMap.get(code);
    const topRow = top500ByCode.get(code);
    const qtYmd = String(q?.qdate || q?.tradeDate || '').replace(/-/g, '').slice(0, 8);
    const hasValidQtDate = /^\d{8}$/.test(qtYmd);
    const isStaleQt = Boolean(
      q && !q.suspended && expectedTradeYMD && (!hasValidQtDate || qtYmd !== expectedTradeYMD)
    );
    if (isStaleQt) {
      staleQuotesExcluded += 1;
      continue;
    }
    if (q && !q.suspended && q.pct != null) {
      liveQuoteMap.set(code, {
        secid: q.secid,
        code,
        name: q.name || meta?.n || code,
        price: q.price,
        pct: q.pct,
        openPct: q.openPct,
        highPct: q.highPct,
        lowPct: q.lowPct,
        fromOpenPct: q.fromOpenPct,
        reboundFromLowPct: q.reboundFromLowPct,
        closePosInRange: q.closePosInRange,
        amountYi: q.amountYi,
        conceptName: pickConcept(code, meta?.hybk || topRow?.industry || ''),
      });
    } else if (topRow && topRow.pct != null) {
      // 东财备用报价同样必须通过交易日核验（f297 / f124 -> qdate === expectedTradeYMD），严禁在腾讯失败时绕过日期校验
      const hasValidEmDate = /^\d{8}$/.test(String(topRow.qdate || '').trim());
      const isStaleEm = Boolean(expectedTradeYMD && (!hasValidEmDate || topRow.qdate !== expectedTradeYMD));
      if (isStaleEm) {
        staleQuotesExcluded += 1;
        continue;
      }
      liveQuoteMap.set(code, {
        ...topRow,
        conceptName: pickConcept(code, meta?.hybk || topRow.industry || ''),
      });
    }
  }
  if (staleQuotesExcluded > 0) {
    degradedReasons.push(`剔除陈旧/无日期行情${staleQuotesExcluded}只`);
  }

  // 校验昨日打板/观察池的今日实时行情覆盖率，防止腾讯批量行情全失导致打板失真却由其他模式照常称王
  let yestBoardLockedCheck = 0;
  let yestBoardQuotedCheck = 0;
  const seenBoardCheck = new Set();
  for (const s of yestZtPool) {
    const c = String(s.c || '').trim();
    if (!c || seenBoardCheck.has(c)) continue;
    seenBoardCheck.add(c);
    const fbt = String(s.fbt || '').padStart(6, '0');
    const isOneWord = fbt.startsWith('0925') && Number(s.zbc || 0) === 0 && Number(s.hs || 0) < 5;
    if (isOneWord) continue;
    yestBoardLockedCheck += 1;
    const q = liveQuoteMap.get(c);
    if (q && finiteNumOrNull(q.pct) != null) yestBoardQuotedCheck += 1;
  }
  for (const s of yestZbPool) {
    const c = String(s.c || '').trim();
    if (!c || seenBoardCheck.has(c)) continue;
    seenBoardCheck.add(c);
    yestBoardLockedCheck += 1;
    const q = liveQuoteMap.get(c);
    if (q && finiteNumOrNull(q.pct) != null) yestBoardQuotedCheck += 1;
  }
  const boardQuoteCoverageCheck =
    yestBoardLockedCheck > 0 ? round2((yestBoardQuotedCheck / yestBoardLockedCheck) * 100) : null;
  const boardQuoteCoverageLow = yestBoardLockedCheck > 0 && boardQuoteCoverageCheck < 80;
  const yestQuoteCoverageLow =
    !boardQuoteCoverageLow && needCodes.length > 0 && liveQuoteMap.size < Math.ceil(needCodes.length * 0.8);
  if (boardQuoteCoverageLow) {
    degradedReasons.push(`打板次日行情覆盖不足(${yestBoardQuotedCheck}/${yestBoardLockedCheck}, ${boardQuoteCoverageCheck}%)`);
  } else if (yestQuoteCoverageLow) {
    degradedReasons.push(`昨日观察池次日行情覆盖不足(${liveQuoteMap.size}/${needCodes.length})`);
  }

  if (top500?._staleDateRows > 0) {
    degradedReasons.push(`活跃股Top500含陈旧交易日行情${top500._staleDateRows}只`);
  }
  const freshTop500 = (top500 || []).filter(
    (r) => !(r.qdate && /^\d{8}$/.test(r.qdate) && expectedTradeYMD && r.qdate !== expectedTradeYMD)
  );
  // 半路追涨候选池：严格取成交额 Top500 底座并预筛成交额 >= 3 亿（彻底取消 fid=f7 振幅幸存者偏差）
  const midwayCandidates = freshTop500
    .filter((r) => (r.amountYi ?? 0) >= 3)
    .map((r) => ({
      ...r,
      conceptName: pickConcept(r.code, r.industry),
    }));

  // 低吸反核扩展候选（支持 20cm -19.8% 与主板 -9.8% 分层低开下限，不误杀 20cm 深水反核）
  const lowSuckDownCandidates = [];
  const lowSuckSeen = new Set();
  for (const r of freshTop500) {
    if (!r.code || lowSuckSeen.has(r.code)) continue;
    if (isStOrDelistingName(r.name) || isBseCode(r.code)) continue;
    const minOpenFloor = Number((-(getCnBoardPriceLimitPct(r.code, r.name) - 0.2)).toFixed(2));
    if (r.openPct != null && r.openPct <= -2.5 && r.openPct >= minOpenFloor && (r.amountYi ?? 0) >= 3) {
      lowSuckSeen.add(r.code);
      lowSuckDownCandidates.push({
        ...r,
        conceptName: pickConcept(r.code, r.industry),
        subType: '深水低开反核',
      });
    }
  }
  for (const s of yestQsPool) {
    const code = String(s.c || '').trim();
    if (!code || lowSuckSeen.has(code)) continue;
    const q = liveQuoteMap.get(code);
    if (!q || isStOrDelistingName(q.name) || isBseCode(code)) continue;
    const minOpenFloor = Number((-(getCnBoardPriceLimitPct(code, q.name) - 0.2)).toFixed(2));
    if ((q.amountYi ?? 0) >= 3 && q.openPct != null && q.openPct <= -2.0 && q.openPct >= minOpenFloor) {
      lowSuckSeen.add(code);
      lowSuckDownCandidates.push({
        ...q,
        conceptName: q.conceptName || pickConcept(code, s.hybk || ''),
        subType: '强势低开反核',
      });
    }
  }

  // 分歧低吸（首阴代理）候选池：严格剔除昨日涨停与当日封板涨停股，避免 20cm 大阳涨停股混入首阴池
  const yestQsCodes = new Set(yestQsPool.map((s) => String(s.c || '').trim()));
  const firstRedDipCandidates = [];
  const dipPoolSeen = new Set();
  for (const r of freshTop500) {
    if (!r.code || dipPoolSeen.has(r.code)) continue;
    if (isStOrDelistingName(r.name) || isBseCode(r.code)) continue;
    if (yestZtCodeSet.has(r.code) || todayZtCodes.has(r.code)) continue;
    const hasPriorTrend = (r.prevGain19dPct ?? -99) >= 15 || (r.prevGain59dPct ?? -99) >= 30 || yestQsCodes.has(r.code);
    if (!hasPriorTrend) continue;
    if (r.openPct != null && r.openPct <= 1.5 && r.lowPct != null && r.lowPct <= -1.0 && (r.amountYi ?? 0) >= 5) {
      dipPoolSeen.add(r.code);
      firstRedDipCandidates.push({
        ...r,
        conceptName: pickConcept(r.code, r.industry),
        subType: '趋势分歧低吸',
      });
    }
  }
  for (const s of yestQsPool) {
    const code = String(s.c || '').trim();
    if (!code || dipPoolSeen.has(code) || yestZtCodeSet.has(code) || todayZtCodes.has(code)) continue;
    const q = liveQuoteMap.get(code);
    if (!q || isStOrDelistingName(q.name) || isBseCode(code)) continue;
    if ((q.amountYi ?? 0) >= 3 && q.openPct != null && q.openPct <= 1.5 && q.lowPct != null && q.lowPct <= -1.0) {
      dipPoolSeen.add(code);
      firstRedDipCandidates.push({
        ...q,
        conceptName: q.conceptName || pickConcept(code, s.hybk || ''),
        subType: '强势分歧低吸',
      });
    }
  }

  // 趋势抱团容量趋势池（严格单门槛统一池：成交额>=8亿、流通市值>=30亿、昨日止19日>=15%或59日>=30%，不混入低门槛严选分桶）
  const rawTrendPool = freshTop500.filter(
    (r) =>
      r.code &&
      !isStOrDelistingName(r.name) &&
      !isBseCode(r.code) &&
      (r.amountYi ?? 0) >= 8 &&
      (r.floatCapYi ?? 0) >= 30 &&
      ((r.prevGain19dPct ?? -99) >= 15 || (r.prevGain59dPct ?? -99) >= 30)
  );
  const trendCapacityPool = await mapWithConcurrency(rawTrendPool.slice(0, 100), 10, async (r) => {
    const klines = await fetchMultiTimeframeKlines(r.secid, 'CN', 'day', 30).catch(() => []);
    let isNewHigh20d = false;
    let ma20Rising = null;
    if (Array.isArray(klines) && klines.length >= 20) {
      const recent20 = klines.slice(-20);
      const high20 = Math.max(...recent20.map((k) => Number(k.high || k.close)));
      const last = klines[klines.length - 1];
      isNewHigh20d = high20 > 0 && Number(last.high || last.close) >= high20 * 0.998;
      const avg = (arr) => arr.reduce((a, b) => a + Number(b.close || 0), 0) / Math.max(1, arr.length);
      const ma20 = avg(recent20);
      const ma20Prev5 = klines.length >= 25 ? avg(klines.slice(-25, -5)) : ma20;
      ma20Rising = ma20 > ma20Prev5;
    }
    return {
      ...r,
      isNewHigh20d,
      ma20Rising,
      bucketLabel: todayZtCodes.has(r.code) ? '趋势涨停龙头' : isNewHigh20d ? '20日新高' : '容量趋势',
      conceptName: pickConcept(r.code, r.industry),
    };
  });

  // 透传已拉取的共享池，避免 forceRefresh 双倍重复打东财接口；趋势统计与严选8席分桶严格解耦
  const trendRes = await fetchTrendHighBoards(null, {
    forceRefresh: Boolean(options.forceRefresh),
    sectorQuoteMap: options.sectorQuoteMap,
    prefetched: { cal, ztTodayRes, zbTodayRes, dtTodayRes, top500, conceptData, yestZtRes },
  }).catch(() => null);

  const peSectorQuoteMap = new Map();
  if (conceptData?.conceptMeta instanceof Map) {
    for (const [cname, meta] of conceptData.conceptMeta.entries()) {
      if (meta && meta.pct != null) peSectorQuoteMap.set(cname, { pct: meta.pct });
    }
  }
  if (options.sectorQuoteMap) {
    const extraEntries = options.sectorQuoteMap instanceof Map ? options.sectorQuoteMap.entries() : Object.entries(options.sectorQuoteMap);
    for (const [k, v] of extraEntries) peSectorQuoteMap.set(k, v);
  }
  const dtTodayPoolForPe = !isTodayPoolInvalid(dtTodayRes) && Array.isArray(dtTodayRes?.pool)
    ? dtTodayRes.pool.map((s) => ({ ...s, conceptName: pickConcept(String(s.c || ''), s.hybk || '') }))
    : [];

  const poolHealth = {
    ztTodayFailed,
    zbTodayFailed,
    yestZtFailed,
    yestZbFailed,
    yestDtFailed,
    yestQsFailed,
    boardQuoteCoverageLow,
    boardQuoteCoveragePct: boardQuoteCoverageCheck,
    yestQuoteCoverageLow,
    top500Partial,
    top500FetchedPages: top500?._fetchedPages ?? (Array.isArray(top500) && top500.length > 0 ? 5 : 0),
    top500ExpectedPages: top500?._expectedPages ?? 5,
    top500DuplicatePages: top500?._duplicatePages ?? 0,
    staleQuotesExcluded,
  };

  const hasUpstream = yestZtPool.length > 0 || midwayCandidates.length > 0 || trendCapacityPool.length > 0;
  const computed = computeFourModeProfitEffect({
    yestZtPool,
    yestZbPool,
    yestDtPool,
    todayZtCodes,
    todayZbCodes,
    liveQuoteMap,
    midwayCandidates,
    midwayUniverseN: (top500 || []).length,
    lowSuckDownCandidates,
    firstRedDipCandidates,
    trendCapacityPool: trendCapacityPool.filter(Boolean),
    bucketACStocks: [],
    conceptRankMap,
    industryRankMap,
    sectorQuoteMap: peSectorQuoteMap.size > 0 ? peSectorQuoteMap : null,
    todayDtPool: dtTodayPoolForPe,
    calendarSource: cal?.calendarSource || 'weekday_fallback',
    poolCollisionDetected,
    poolHealth,
    degradedReasons,
    staleQuotesExcluded,
    nowHHMM,
  });

  const parsePeDateIso = (raw) => {
    const s = String(raw || '').replace(/-/g, '').trim();
    if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return null;
  };
  const peTradeDate =
    (!ztTodayFailed && parsePeDateIso(ztTodayRes?.qdate)) ||
    (!zbTodayFailed && parsePeDateIso(zbTodayRes?.qdate)) ||
    cal?.todayIso ||
    trendRes?.tradeDate ||
    (hasUpstream ? `${todayYMD.slice(0, 4)}-${todayYMD.slice(4, 6)}-${todayYMD.slice(6, 8)}` : null);

  const dataStatus = !hasUpstream ? 'degraded' : degradedReasons.length > 0 ? 'partial' : 'live';
  const fetchedAt = nowOffsetISO();
  const payload = {
    ok: true,
    tradeDate: peTradeDate,
    asOf: fetchedAt,
    fetchedAt,
    dataStatus,
    spaceHeight: trendRes && trendRes.dataStatus === 'live' ? trendRes.spaceHeight || null : null,
    ...computed,
  };
  return dataStatus === 'live' ? setCached(cacheKey, payload) : payload;
}

module.exports = {
  DEFAULT_TREND_CONFIG,
  sanitizeTrendConfig,
  loadTrendHighBoardConfig,
  saveTrendHighBoardConfig,
  computeDistStats,
  computeTrendKpiFromKlines,
  evaluateTrendHighBoardCandidate,
  computeFourModeProfitEffect,
  fetchHotConceptMembership,
  fetchLiquidUniverseTop500,
  fetchTrendHighBoards,
  fetchProfitEffectMatrix,
  clearProfitEffectCaches,
};
