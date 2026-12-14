'use strict';

/**
 * 方向 5 · 结构关键位与 ATR(14) 噪音引擎（server/trade-anchor-engine.cjs）
 *
 * 基于 260 日前复权日 K，纯客观计算 7 个结构关键位与风控护栏：
 *   1. platformUpper : 剔除近 3 日异动后，近 15-40 日密集成交箱体上沿（90% 分位）
 *   2. ma10 / ma20 / ma60
 *   3. surgeDayLow / surgeDayDate : 近 20 日最近一根爆量启动阳线（量比 >= 2.0 且涨幅 >= +5%）的最低价与日期
 *   4. vwapCostEst : 近 20 日成交额 / 成交量加权均价（主力成本近似线）
 *   5. high60 : 近 60 日前高（第一阶段参考压力位）
 *
 * 派生推荐锚点与 ATR(14) 双校验参数：
 *   - atr14, atrPct, boardType ('10cm' | '20cm' | '30cm')
 *   - recommendedDefense : 现价下方最近的有效结构支撑
 *   - recommendedPullbackEntry : 避免追高，距防守位过远时建议回踩至防守位上方 2.5% 或 0.5×ATR(14) 低吸
 *   - stopGuardrails : { minAtrMultiple: 0.8, minNoiseDistance, minNoiseDistancePct, maxStopPct, boardType }
 *   - defaultAbortRule : "次日高开 > 3% 放弃追高；有效跌破防守位无条件离场"
 */

const DEFAULT_ABORT_RULE = '次日高开 > 3% 放弃追高；有效跌破防守位无条件离场';
const MIN_ATR_MULTIPLE = 0.8;

// 纯函数 code -> secid，避免顶层 require('./market-fetcher.cjs') 在只读离线测试下触发状态目录创建
function codeToSecid(raw) {
  const c = String(raw || '').trim().replace(/^[01]\./, '').replace(/\.(SH|SZ|BJ|SS)$/i, '');
  if (!/^\d{6}$/.test(c)) return '';
  return c.startsWith('6') || c.startsWith('9') || c.startsWith('5') ? `1.${c}` : `0.${c}`;
}

function toNum(v) {
  if (v === null || v === undefined || v === '' || v === '-' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  const n = toNum(v);
  return n != null ? Number(n.toFixed(2)) : null;
}

function round3(v) {
  const n = toNum(v);
  return n != null ? Number(n.toFixed(3)) : null;
}

function cleanCnCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const mDot = s.match(/^[01]\.(\d{6})$/);
  if (mDot) return mDot[1];
  const mSuf = s.match(/^(\d{6})\.(SH|SZ|BJ|SS)$/i);
  if (mSuf) return mSuf[1];
  const mPref = s.match(/^(?:sh|sz|bj)(\d{6})$/i);
  if (mPref) return mPref[1];
  if (/^\d{6}$/.test(s)) return s;
  return '';
}

function inferBoardTypeFromCode(codeOrSecid) {
  const code = cleanCnCode(codeOrSecid);
  if (!code) return '10cm';
  if (code.startsWith('4') || code.startsWith('8') || code.startsWith('92')) return '30cm';
  if (code.startsWith('300') || code.startsWith('301') || code.startsWith('688') || code.startsWith('689')) {
    return '20cm';
  }
  return '10cm';
}

function boardLabelFromType(boardType) {
  if (boardType === '20cm') return '双创 (±20%)';
  if (boardType === '30cm') return '北交所 (±30%)';
  return '沪深主板 (±10%)';
}

function maxStopPctForBoard(boardType) {
  return boardType === '10cm' ? 8 : 12;
}

function percentileAsc(values, p) {
  const clean = (values || []).map(toNum).filter((v) => v != null);
  if (!clean.length) return null;
  clean.sort((a, b) => a - b);
  if (clean.length === 1) return clean[0];
  const pos = (clean.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return clean[lo];
  return clean[lo] + (clean[hi] - clean[lo]) * (pos - lo);
}

function simpleMean(values) {
  const clean = (values || []).map(toNum).filter((v) => v != null);
  if (!clean.length) return null;
  return clean.reduce((a, b) => a + b, 0) / clean.length;
}

function normalizeKlineBars(klines) {
  if (!Array.isArray(klines)) return [];
  const cleaned = [];
  for (let i = 0; i < klines.length; i++) {
    const raw = klines[i];
    if (!raw || typeof raw !== 'object') continue;
    const close = toNum(raw.close);
    if (close == null || close <= 0) continue;
    const open = toNum(raw.open) ?? close;
    const high = Math.max(toNum(raw.high) ?? close, open, close);
    const low = Math.min(toNum(raw.low) ?? close, open, close);
    const vol = toNum(raw.vol ?? raw.volume);
    const amt = toNum(raw.amt ?? raw.amount);
    const pct = toNum(raw.pct);
    const turnoverPct = toNum(raw.turnoverPct ?? raw.hs);
    const date = String(raw.date || raw.tradeDate || '').slice(0, 10);
    cleaned.push({
      _idx: i,
      date,
      open,
      high,
      low,
      close,
      vol: vol != null && vol >= 0 ? vol : null,
      volumeUnit: raw.volumeUnit ? String(raw.volumeUnit).toLowerCase() : null,
      amt: amt != null && amt >= 0 ? amt : null,
      pct,
      turnoverPct,
    });
  }
  const hasAllDates = cleaned.length > 1 && cleaned.every((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date));
  if (hasAllDates) {
    cleaned.sort((a, b) => a.date.localeCompare(b.date) || a._idx - b._idx);
  }
  return cleaned;
}

/**
 * 计算单根 K 线对应的股数（兼容 lot=手/100股 与 share=股，无显式 volumeUnit 时用 amt/close 自动校准）
 */
function inferBarShares(bar) {
  if (!bar || bar.vol == null || bar.vol <= 0) return null;
  if (bar.volumeUnit === 'share' || bar.volumeUnit === 'shares') return bar.vol;
  if (bar.volumeUnit === 'lot' || bar.volumeUnit === 'lots') return bar.vol * 100;
  if (bar.amt != null && bar.amt > 0 && bar.close > 0) {
    const pxIfLot = bar.amt / (bar.vol * 100);
    const pxIfShare = bar.amt / bar.vol;
    const errLot = Math.abs(Math.log(Math.max(pxIfLot, 1e-9) / bar.close));
    const errShare = Math.abs(Math.log(Math.max(pxIfShare, 1e-9) / bar.close));
    return errLot <= errShare ? bar.vol * 100 : bar.vol;
  }
  // 默认按 A 股日 K 惯例（手 = 100 股）
  return bar.vol * 100;
}

/**
 * 1) platformUpper: 剔除近 3 日异动突破 K 线后，近 15-40 日密集成交箱体上沿（90% 分位）
 */
function computePlatformUpper(bars) {
  const n = bars.length;
  if (n < 5) return null;
  // 常规剔除近 3 日；若总长度较短则保留至少 5 根箱体样本
  const excludeTail = n >= 18 ? 3 : n >= 8 ? 3 : 1;
  const endIdx = n - excludeTail;
  const startIdx = Math.max(0, endIdx - 40);
  const windowBars = bars.slice(startIdx, endIdx);
  if (windowBars.length < 4) return null;
  const highs = windowBars.map((b) => b.high);
  const p90High = percentileAsc(highs, 0.9);
  return round2(p90High);
}

/**
 * 2) surgeDayLow & surgeDayDate: 近 20 日最近一根爆量启动阳线（量比 >= 2.0 且涨幅 >= +5%）
 */
function computeSurgeDayAnchor(bars) {
  const n = bars.length;
  if (n < 2) {
    return { surgeDayLow: null, surgeDayDate: null, surgeDayVolRatio: null, surgeDayPct: null, surgeBarIndex: -1 };
  }
  const startIdx = Math.max(1, n - 20);
  for (let i = n - 1; i >= startIdx; i--) {
    const bar = bars[i];
    const prev = bars[i - 1];
    const pct =
      prev && prev.close > 0
        ? ((bar.close - prev.close) / prev.close) * 100
        : bar.pct;
    if (pct == null || pct < 5.0) continue;
    // 阳线判定：实体收阳或涨停一字/T字强阳
    const isYang = bar.close >= bar.open || pct >= 9.5;
    if (!isYang) continue;

    // 计算相对前 20 日（至少前 3 日）均量的量比；无 vol 时用 amt
    const refStart = Math.max(0, i - 20);
    const refBars = bars.slice(refStart, i);
    if (refBars.length < 3) continue;

    let volRatio = null;
    if (bar.vol != null && bar.vol > 0) {
      const refVols = refBars.map((b) => b.vol).filter((v) => v != null && v > 0);
      if (refVols.length >= 3) {
        const avgVol = simpleMean(refVols);
        if (avgVol > 0) volRatio = bar.vol / avgVol;
      }
    }
    if (volRatio == null && bar.amt != null && bar.amt > 0) {
      const refAmts = refBars.map((b) => b.amt).filter((v) => v != null && v > 0);
      if (refAmts.length >= 3) {
        const avgAmt = simpleMean(refAmts);
        if (avgAmt > 0) volRatio = bar.amt / avgAmt;
      }
    }
    if (volRatio != null && volRatio >= 2.0) {
      return {
        surgeDayLow: round2(bar.low),
        surgeDayDate: bar.date || null,
        surgeDayVolRatio: round2(volRatio),
        surgeDayPct: round2(pct),
        surgeBarIndex: i,
      };
    }
  }
  return { surgeDayLow: null, surgeDayDate: null, surgeDayVolRatio: null, surgeDayPct: null, surgeBarIndex: -1 };
}

/**
 * 3) vwapCostEst: 近 20 日 sum(amt) / sum(shares)（主力成本近似线）
 */
function computeVwapCostEst(bars) {
  const slice = bars.slice(-20);
  if (!slice.length) return null;
  let sumAmt = 0;
  let sumShares = 0;
  let validAmtVol = 0;
  for (const b of slice) {
    if (b.amt != null && b.amt > 0 && b.vol != null && b.vol > 0) {
      const shares = inferBarShares(b);
      if (shares != null && shares > 0) {
        sumAmt += b.amt;
        sumShares += shares;
        validAmtVol += 1;
      }
    }
  }
  if (validAmtVol >= Math.min(5, slice.length) && sumShares > 0) {
    const vwap = sumAmt / sumShares;
    const latestClose = slice[slice.length - 1].close;
    // 防异常量纲偏离：合理 VWAP 应在 20 日高低区间扩展容差内
    const minLow = Math.min(...slice.map((b) => b.low));
    const maxHigh = Math.max(...slice.map((b) => b.high));
    if (vwap >= minLow * 0.5 && vwap <= maxHigh * 2.0 && Number.isFinite(vwap)) {
      return round2(vwap);
    }
    if (latestClose > 0 && vwap > 0) {
      return round2(vwap);
    }
  }
  // 兜底：仅有 vol 与 OHLC 时用典型价 (H+L+C)/3 成交量加权
  let num = 0;
  let den = 0;
  for (const b of slice) {
    const w = b.vol != null && b.vol > 0 ? b.vol : 1;
    const tp = (b.high + b.low + b.close) / 3;
    num += tp * w;
    den += w;
  }
  return den > 0 ? round2(num / den) : null;
}

/**
 * 4) ATR(14) 计算
 */
function computeAtr14(bars) {
  if (bars.length < 2) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    if (Number.isFinite(tr) && tr >= 0) trs.push(tr);
  }
  if (!trs.length) return null;
  const window = trs.slice(-14);
  const rawAtr = simpleMean(window);
  if (rawAtr == null) return null;
  return rawAtr < 0.1 ? round3(rawAtr) : round2(rawAtr);
}

function pctDistance(anchorPrice, closePrice) {
  if (anchorPrice == null || closePrice == null || closePrice <= 0) return null;
  return round2(((anchorPrice - closePrice) / closePrice) * 100);
}

/**
 * 核心纯函数：从前复权日 K 线计算 7 个结构关键位、ATR(14) 噪音阈值、防守与低吸锚点
 */
function computeTradeAnchorsFromKlines(klines, meta = {}) {
  const bars = normalizeKlineBars(klines);
  const code = cleanCnCode(meta.code || meta.secid || '');
  const secid = meta.secid || (code ? codeToSecid(code) : '');
  const name = String(meta.name || code || secid || '').trim();
  const boardType = meta.boardType || inferBoardTypeFromCode(code || secid);
  const boardLabel = boardLabelFromType(boardType);
  const maxStopPct = maxStopPctForBoard(boardType);

  if (bars.length < 2) {
    return {
      ok: false,
      error: 'K线样本不足（需至少 2 根有效日K），无法计算结构关键位',
      secid,
      code,
      name,
      boardType,
      boardLabel,
      tradeDate: bars[bars.length - 1]?.date || null,
      close: bars[bars.length - 1]?.close ? round2(bars[bars.length - 1].close) : null,
      barCount: bars.length,
      platformUpper: null,
      ma10: null,
      ma20: null,
      ma60: null,
      surgeDayLow: null,
      surgeDayDate: null,
      vwapCostEst: null,
      high60: null,
      anchors: null,
      anchorChips: [],
      atr14: null,
      atrPct: null,
      recommendedDefense: null,
      recommendedDefenseSource: null,
      recommendedDefenseLabel: null,
      defenseDistancePct: null,
      recommendedPullbackEntry: null,
      pullbackRequired: false,
      pullbackNote: 'K线数据不足',
      recommendedPullbackReason: 'K线数据不足',
      recommendedTargetRef: null,
      stopGuardrails: {
        minAtrMultiple: MIN_ATR_MULTIPLE,
        minNoiseDistance: null,
        minNoiseDistancePct: null,
        maxStopPct,
        boardType,
      },
      defaultAbortRule: DEFAULT_ABORT_RULE,
    };
  }

  const last = bars[bars.length - 1];
  const close = round2(last.close);
  const tradeDate = last.date || null;

  const ma5 = bars.length >= 5 ? round2(simpleMean(bars.slice(-5).map((b) => b.close))) : null;
  const ma10 = bars.length >= 10 ? round2(simpleMean(bars.slice(-10).map((b) => b.close))) : null;
  const ma20 = bars.length >= 20 ? round2(simpleMean(bars.slice(-20).map((b) => b.close))) : null;
  const ma60 = bars.length >= 60 ? round2(simpleMean(bars.slice(-60).map((b) => b.close))) : null;
  const platformUpper = computePlatformUpper(bars);
  const surge = computeSurgeDayAnchor(bars);
  const vwapCostEst = computeVwapCostEst(bars);
  const high60 = round2(Math.max(...bars.slice(-60).map((b) => b.high)));

  const atr14 = computeAtr14(bars);
  const atrPct = atr14 != null && close > 0 ? round2((atr14 / close) * 100) : null;
  const minNoiseDistance = atr14 != null ? round2(atr14 * MIN_ATR_MULTIPLE) : null;
  const minNoiseDistancePct = minNoiseDistance != null && close > 0 ? round2((minNoiseDistance / close) * 100) : null;

  // 派生推荐防守位：在 platformUpper / ma10 / surgeDayLow / vwapCostEst 中取 < close 且最接近现价者
  const primarySupports = [
    { key: 'platformUpper', label: '平台上沿', price: platformUpper },
    { key: 'ma10', label: 'MA10', price: ma10 },
    { key: 'surgeDayLow', label: '爆量日低点', price: surge.surgeDayLow },
    { key: 'vwapCostEst', label: '20日VWAP成本', price: vwapCostEst },
  ].filter((x) => x.price != null && x.price > 0 && x.price < close);

  const secondarySupports = [
    { key: 'ma20', label: 'MA20', price: ma20 },
    { key: 'ma60', label: 'MA60', price: ma60 },
  ].filter((x) => x.price != null && x.price > 0 && x.price < close);

  let chosenDefense = null;
  if (primarySupports.length > 0) {
    primarySupports.sort((a, b) => b.price - a.price);
    chosenDefense = primarySupports[0];
  } else if (secondarySupports.length > 0) {
    secondarySupports.sort((a, b) => b.price - a.price);
    chosenDefense = secondarySupports[0];
  } else {
    const fallbackDist = Math.max(atr14 != null ? atr14 * 1.2 : 0, close * 0.03);
    chosenDefense = {
      key: 'atr_fallback',
      label: 'ATR结构兜底',
      price: round2(Math.max(0.01, close - fallbackDist)),
    };
  }

  const recommendedDefense = chosenDefense.price;
  const recommendedDefenseSource = chosenDefense.key;
  const recommendedDefenseLabel = chosenDefense.label;
  const defenseDistancePct =
    recommendedDefense != null && close > 0
      ? round2(((close - recommendedDefense) / close) * 100)
      : null;

  // 派生推荐低吸挂单位：现价距防守位过远（主板 > 5%、20cm/30cm > 8%）时，建议回踩至防守位上方 max(2.5%, 0.85×ATR(14))，确保自身挂单位绝不违背 0.8×ATR(14) 最小止损距离护栏
  const pullbackInfo = computeRecommendedPullbackEntry({
    close,
    defense: recommendedDefense,
    defenseLabel: recommendedDefenseLabel,
    atr14,
    boardType,
  });
  const pullbackRequired = pullbackInfo.pullbackRequired;
  const recommendedPullbackEntry = pullbackInfo.recommendedPullbackEntry;
  const pullbackNote = pullbackInfo.pullbackNote;

  const anchorChips = [
    {
      key: 'platformUpper',
      label: '平台上沿',
      price: platformUpper,
      distancePct: pctDistance(platformUpper, close),
      role: 'support',
      hint: '剔除近3日后15-40日箱体90%上沿',
    },
    {
      key: 'ma10',
      label: 'MA10',
      price: ma10,
      distancePct: pctDistance(ma10, close),
      role: 'trend',
      hint: '10日均线短趋势防守',
    },
    {
      key: 'ma20',
      label: 'MA20',
      price: ma20,
      distancePct: pctDistance(ma20, close),
      role: 'trend',
      hint: '20日均线波段生命线',
    },
    {
      key: 'ma60',
      label: 'MA60',
      price: ma60,
      distancePct: pctDistance(ma60, close),
      role: 'trend',
      hint: '60日均线中长期多空分界',
    },
    {
      key: 'surgeDayLow',
      label: '爆量日低点',
      price: surge.surgeDayLow,
      distancePct: pctDistance(surge.surgeDayLow, close),
      role: 'support',
      date: surge.surgeDayDate,
      hint: surge.surgeDayDate
        ? `${surge.surgeDayDate} 启动阳线低点(量比${surge.surgeDayVolRatio ?? '—'}x / +${surge.surgeDayPct ?? '—'}%)`
        : '近20日无量比≥2.0且涨幅≥5%启动阳线',
    },
    {
      key: 'vwapCostEst',
      label: '20日VWAP成本',
      price: vwapCostEst,
      distancePct: pctDistance(vwapCostEst, close),
      role: 'cost',
      hint: '近20日成交额/成交量加权主力成本线',
    },
    {
      key: 'high60',
      label: '60日前高',
      price: high60,
      distancePct: pctDistance(high60, close),
      role: 'resistance',
      hint: '第一阶段参考压力位',
    },
  ];

  const anchors = {
    platformUpper,
    ma10,
    ma20,
    ma60,
    surgeDayLow: surge.surgeDayLow,
    surgeDayDate: surge.surgeDayDate,
    vwapCostEst,
    high60,
  };

  return {
    ok: true,
    secid,
    code,
    name,
    tradeDate,
    close,
    barCount: bars.length,
    boardType,
    boardLabel,
    ma5,
    platformUpper,
    ma10,
    ma20,
    ma60,
    surgeDayLow: surge.surgeDayLow,
    surgeDayDate: surge.surgeDayDate,
    surgeDayVolRatio: surge.surgeDayVolRatio,
    surgeDayPct: surge.surgeDayPct,
    vwapCostEst,
    high60,
    anchors,
    anchorChips,
    atr14,
    atrPct,
    recommendedDefense,
    recommendedDefenseSource,
    recommendedDefenseLabel,
    defenseDistancePct,
    recommendedPullbackEntry,
    pullbackRequired,
    pullbackNote,
    recommendedPullbackReason: pullbackNote,
    recommendedTargetRef: high60,
    stopGuardrails: {
      minAtrMultiple: MIN_ATR_MULTIPLE,
      minNoiseDistance,
      minNoiseDistancePct,
      maxStopPct,
      boardType,
    },
    defaultAbortRule: DEFAULT_ABORT_RULE,
  };
}

/**
 * 派生推荐回踩挂单位（纯函数）：
 * - 当现价距防守位超过板块阈值（主板 > 5%，20cm/30cm > 8%）时，取 Math.max(defense * 1.025, defense + 0.85 * atr14)
 * - 严格钳制不高于现价（不推荐追高），并确保在现价空间允许时 >= defense + 0.8 * ATR(14)，绝不自相矛盾触发 tooTightForAtr 警告。
 */
function computeRecommendedPullbackEntry({
  close,
  defense,
  recommendedDefense,
  defenseLabel = '防守位',
  atr14 = null,
  atr: atrAlias = null,
  boardType = '10cm',
} = {}) {
  const px = toNum(close);
  const def = toNum(defense ?? recommendedDefense);
  const atr = toNum(atr14 ?? atrAlias);
  const farThresholdPct = boardType === '10cm' ? 5 : 8;
  const defenseDistancePct =
    def != null && px != null && px > 0 ? round2(((px - def) / px) * 100) : null;
  const pullbackRequired = Boolean(defenseDistancePct != null && defenseDistancePct > farThresholdPct);

  if (!pullbackRequired || def == null || px == null || px <= 0) {
    return {
      pullbackRequired: false,
      recommendedPullbackEntry: px != null ? round2(px) : null,
      pullbackNote: `现价距防守位 ${defenseDistancePct ?? 0}%（≤${farThresholdPct}%），处于可控低吸带，可贴近现价或分批承接`,
    };
  }

  const candidateByPct = def * 1.025;
  const candidateByAtr = atr != null && atr > 0 ? def + 0.85 * atr : 0;
  const rawTarget = Math.max(candidateByPct, candidateByAtr);
  const minNoiseDistance = atr != null && atr > 0 ? round2(atr * MIN_ATR_MULTIPLE) : null;
  const minSafeEntry = minNoiseDistance != null ? round2(def + minNoiseDistance) : round2(def * 1.015);

  // 默认严格低于现价（close * 0.995）；若 close * 0.995 会压穿 0.8*ATR 下限而现价本身满足 >= 0.8*ATR，则放宽上界至现价附近以守住 ATR 护栏
  const upperClamp =
    minSafeEntry != null && px * 0.995 < minSafeEntry && px >= minSafeEntry
      ? Math.max(minSafeEntry, px - 0.01)
      : px * 0.995;

  let recommendedPullbackEntry = round2(Math.min(upperClamp, rawTarget));
  if (
    minNoiseDistance != null &&
    round2(recommendedPullbackEntry - def) < minNoiseDistance &&
    minSafeEntry != null &&
    minSafeEntry <= px
  ) {
    recommendedPullbackEntry = minSafeEntry;
  }
  if (recommendedPullbackEntry <= def) {
    recommendedPullbackEntry = round2(Math.min(px, Math.max(def + 0.01, def * 1.015)));
  }

  const pullbackNote = `现价距防守位(${defenseLabel} ¥${def})偏远(+${defenseDistancePct}% > ${farThresholdPct}%)，严禁追高，建议回踩 ¥${recommendedPullbackEntry} 附近挂单低吸`;
  return {
    pullbackRequired: true,
    recommendedPullbackEntry,
    pullbackNote,
  };
}

/**
 * 评估一组计划买价与硬止损价是否触碰 ATR 噪音与板块最大止损护栏（纯函数）
 */
function evaluateStopGuardrails({ entryPrice, stopLossPrice, atr14, boardType = '10cm' }) {
  const entry = toNum(entryPrice);
  const stop = toNum(stopLossPrice);
  const atr = toNum(atr14);
  const maxStopPct = maxStopPctForBoard(boardType);
  if (entry == null || entry <= 0 || stop == null || stop <= 0 || stop >= entry) {
    return {
      valid: false,
      stopDistance: null,
      stopLossPct: null,
      tooTightForAtr: false,
      tooWideForBoard: false,
      warnings: ['硬止损价必须严格低于计划买入价'],
    };
  }
  const stopDistance = round2(entry - stop);
  const stopLossPct = round2(((entry - stop) / entry) * 100);
  const minNoiseDistance = atr != null ? round2(atr * MIN_ATR_MULTIPLE) : null;
  const tooTightForAtr = minNoiseDistance != null && stopDistance < minNoiseDistance;
  const tooWideForBoard = stopLossPct > maxStopPct;
  const warnings = [];
  if (tooTightForAtr) {
    warnings.push(
      `止损过紧风险：止损空间 ¥${stopDistance} 小于 0.8×ATR(14)(¥${minNoiseDistance})，在当前波动率下极易被正常洗盘扫损`
    );
  }
  if (tooWideForBoard) {
    warnings.push(
      `止损空间偏宽：当前止损幅度 ${stopLossPct}% 超过${boardLabelFromType(boardType)}参考上限 ${maxStopPct}%，建议改等更近回踩位或下调仓位`
    );
  }
  return {
    valid: true,
    stopDistance,
    stopLossPct,
    minNoiseDistance,
    maxStopPct,
    tooTightForAtr,
    tooWideForBoard,
    warnings,
  };
}

/**
 * 在线/可注入服务接口：解析标的并拉取 260 日前复权日 K 计算结构关键位
 */
async function getTradeAnchorsForSecurity(secidOrQuery, deps = {}) {
  const raw = String(secidOrQuery || '').trim();
  if (!raw) {
    return { ok: false, error: '请提供标的代码或 secid' };
  }

  let secid = '';
  let code = cleanCnCode(raw);
  let name = String(deps.name || '').trim();
  const marketKind = String(deps.market || 'CN').trim().toUpperCase();

  if (/^[01]\.\d{6}$/.test(raw)) {
    secid = raw;
    code = raw.slice(2);
  } else if (code) {
    secid = codeToSecid(code);
  } else {
    const resolveFn =
      typeof deps.resolveStockQuery === 'function'
        ? deps.resolveStockQuery
        : (() => {
            try {
              return require('./stock-researcher.cjs').resolveStockQuery;
            } catch {
              return null;
            }
          })();
    if (typeof resolveFn === 'function') {
      const resolved = await resolveFn(raw).catch(() => null);
      if (resolved?.secid) {
        secid = resolved.secid;
        code = cleanCnCode(resolved.code || resolved.secid);
        name = name || resolved.name || '';
      }
    }
  }

  if (!secid) {
    return { ok: false, error: `无法解析标的：${raw}` };
  }

  const fetchKlines =
    typeof deps.fetchMultiTimeframeKlines === 'function'
      ? deps.fetchMultiTimeframeKlines
      : require('./watchlist-service.cjs').fetchMultiTimeframeKlines;

  const limit = Math.max(65, Math.min(400, Number(deps.limit) || 260));
  const klineOpts = deps.asOfDate ? { asOfDate: String(deps.asOfDate).slice(0, 10), replayOnly: Boolean(deps.replayOnly) } : {};
  const klines = await fetchKlines(secid, marketKind, 'day', limit, klineOpts).catch(() => []);

  return computeTradeAnchorsFromKlines(klines, {
    secid,
    code,
    name: name || code || secid,
    boardType: deps.boardType,
    asOfDate: deps.asOfDate || null,
  });
}

module.exports = {
  DEFAULT_ABORT_RULE,
  MIN_ATR_MULTIPLE,
  inferBoardTypeFromCode,
  boardLabelFromType,
  maxStopPctForBoard,
  computeTradeAnchorsFromKlines,
  computeRecommendedPullbackEntry,
  evaluateStopGuardrails,
  getTradeAnchorsForSecurity,
};
