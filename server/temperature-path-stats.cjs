'use strict';

const { LruTtlCache } = require('./lru-cache.cjs');
const { calendarDate, cleanText } = require('./peer-compare-engine.cjs');
const { fetchEastmoney, isNoRetryEastmoneyError } = require('./eastmoney-rate-limiter.cjs');

const FROZEN_RULES = Object.freeze([
  { id: 'temp_freezing', label: '温度冰点', description: '当日温度不高于 25。', direction: 'bullish_watch' },
  { id: 'temp_warming_confirm', label: '升温确认', description: '当日出现升温确认。', direction: 'bullish_watch' },
  { id: 'temp_cooling_confirm', label: '降温确认', description: '当日出现降温确认。', direction: 'defensive_watch' },
  { id: 'deep_below_ma250', label: '深跌乖离', description: '收盘价不高于 250 日均线的 90%。', direction: 'bullish_watch' },
].map(Object.freeze));
const BASIS_LABELS = Object.freeze({
  historical_constituents: '历史成分股广度',
  current_roster_breadth: '现行成分股名册广度',
  price_proxy: '价格代理',
  mixed_segmented: '分段口径',
});
const VALID_SINGLE_BASES = new Set(['historical_constituents', 'current_roster_breadth', 'price_proxy']);
const MAE_NOTE = '最大不利变动按收盘路径（不含日内极值）计算，从触发后首个交易日开始。';
const LONG_LIMIT = 2000;
const LONG_TTL_MS = 15 * 60 * 1000;
const DEFAULT_TOTAL_BUDGET_MS = 12_000;
const defaultLongCache = new LruTtlCache({ maxEntries: 32 });
const providerCaches = new WeakMap();

function requestError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode, publicError: true });
}

function parseSelection(options) {
  const supplied = options.holdDays ?? 60;
  const holdDays = typeof supplied === 'string' && /^(20|40|60)$/.test(supplied) ? Number(supplied) : supplied;
  if (![20, 40, 60].includes(holdDays)) throw requestError(400, '持有期须为 20、40 或 60 个交易日。');
  const rule = FROZEN_RULES.find(item => item.id === (options.rule ?? options.ruleId ?? 'temp_freezing'));
  if (!rule) throw requestError(400, '请选择有效的温度观察规则。');
  return { holdDays, rule };
}

function round1(value) {
  const sign = value < 0 ? -1 : 1;
  const rounded = sign * (Math.round((Math.abs(value) + 1e-12) * 10) / 10);
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sortedBars(rows) {
  const valid = (Array.isArray(rows) ? rows : []).filter(row => calendarDate(row?.date) && Number.isFinite(row.close) && row.close > 0);
  return [...new Map(valid.map(row => [row.date, row])).values()].sort((a, b) => a.date.localeCompare(b.date));
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  return round1(sorted[lo] + (index - lo) * (sorted[Math.ceil(index)] - sorted[lo]));
}

const sortedNumbers = values => values.sort((a, b) => a - b);
const median = values => quantile(sortedNumbers(values), 0.5);
const rate = (count, n) => n ? round1(count / n * 100) : null;

function wilson(wins, n) {
  if (!n) return [null, null];
  const z = 1.96;
  const p = wins / n;
  const denominator = 1 + z ** 2 / n;
  const center = (p + z ** 2 / (2 * n)) / denominator;
  const radius = z / denominator * Math.sqrt(p * (1 - p) / n + z ** 2 / (4 * n ** 2));
  return [round1(Math.max(0, center - radius) * 100), round1(Math.min(1, center + radius) * 100)];
}

function getPath(rows, index, elapsedDays) {
  const { date, close } = rows[index];
  let minClose = Infinity;
  let minDay = null;
  let breakevenDay = null;
  let retestUnder3Pct20d = false;
  for (let t = 1; t <= elapsedDays; t++) {
    const price = rows[index + t].close;
    if (price < minClose) {
      minClose = price;
      minDay = t;
    }
    if (price > close && breakevenDay === null) breakevenDay = t;
    if (t <= 20 && price * 100 < close * 97 - 1e-9) retestUnder3Pct20d = true;
  }
  return {
    date, close,
    retPct: elapsedDays ? round1((rows[index + elapsedDays].close / close - 1) * 100) : null,
    maePct: minClose < close ? round1((minClose / close - 1) * 100) : 0,
    maeDay: minClose < close ? minDay : null,
    breakevenDay, retestUnder3Pct20d,
  };
}

function triggerAt(rule, row, ma250) {
  switch (rule) {
    case 'temp_freezing': return Number.isFinite(row.temperature) && row.temperature <= 25;
    case 'temp_warming_confirm': return Boolean(row.warmConfirm ?? row.warmingConfirm);
    case 'temp_cooling_confirm': return Boolean(row.coolConfirm ?? row.coolingConfirm);
    case 'deep_below_ma250': return ma250 !== null && row.close <= ma250 * 0.90;
    default: return false;
  }
}

function selectWithGap(indices, gap) {
  const picked = [];
  let lastPicked = -Infinity;
  for (const index of indices) {
    if (index - lastPicked >= gap) {
      picked.push(index);
      lastPicked = index;
    }
  }
  return picked;
}

// Unified direction semantics:
// - bullish_watch: win = retPct > 0, failure = retPct <= 0
// - defensive_watch (cooling confirm): win = retPct <= 0 (defensive realization), failure = retPct > 0 (rally invalidation)
function isRuleWin(retPct, ruleDirection) {
  return ruleDirection === 'defensive_watch' ? retPct <= 0 : retPct > 0;
}

function distribution(events, ruleDirection = 'bullish_watch') {
  const winCount = events.filter(event => isRuleWin(event.retPct, ruleDirection)).length;
  const returns = sortedNumbers(events.map(event => event.retPct));
  return { winCount, winRatePct: rate(winCount, events.length), medianRetPct: quantile(returns, 0.5), returns };
}

function pathSummary(events, minGapDays, rawTriggerDays, ruleDirection = 'bullish_watch') {
  const n = events.length;
  const { winCount, winRatePct, medianRetPct, returns } = distribution(events, ruleDirection);
  const adverse = sortedNumbers(events.map(event => event.maePct));
  const yearCounts = {};
  for (const event of events) {
    const year = event.date.slice(0, 4);
    yearCounts[year] = (yearCounts[year] || 0) + 1;
  }
  return {
    minGapDays, rawTriggerDays, completedEvents: n, winCount, winRatePct, wilsonCI95: wilson(winCount, n),
    medianRetPct,
    meanRetPct: n ? round1(returns.reduce((sum, value) => sum + value, 0) / n) : null,
    bestRetPct: returns.at(-1) ?? null, worstRetPct: returns[0] ?? null,
    maeNote: MAE_NOTE,
    maeQuantiles: { p25: quantile(adverse, 0.25), p50: quantile(adverse, 0.5), p75: quantile(adverse, 0.75), worst: adverse[0] ?? null },
    medianMaeDay: median(events.map(event => event.maeDay).filter(Number.isFinite)),
    unrecoveredRatePct: rate(events.filter(event => event.breakevenDay === null).length, n),
    medianBreakevenDay: median(events.map(event => event.breakevenDay).filter(Number.isFinite)),
    retestUnder3Rate20dPct: rate(events.filter(event => event.retestUnder3Pct20d).length, n),
    yearCounts,
    failures: events.filter(event => !isRuleWin(event.retPct, ruleDirection))
      .map(({ retestUnder3Pct20d, ...event }) => event).reverse(),
  };
}

function baseline(events, independentStats, ruleDirection = 'bullish_watch') {
  const { winRatePct, medianRetPct } = distribution(events, ruleDirection);
  const excess = (signal, base) => signal === null || base === null ? null : round1(signal - base);
  return {
    n: events.length, winRatePct, medianRetPct, medianMaePct: median(events.map(event => event.maePct)),
    excessWinRatePp: excess(independentStats.winRatePct, winRatePct),
    excessMedianRetPp: excess(independentStats.medianRetPct, medianRetPct),
  };
}

function rowBasis(row, fallbackBasis) {
  return VALID_SINGLE_BASES.has(row.basis) ? row.basis : fallbackBasis;
}

function basisSelection(rows, ruleId, fallbackBasis, fixedSignalBasis) {
  const seen = new Set();
  for (const row of rows) seen.add(rowBasis(row, fallbackBasis));
  if (ruleId === 'deep_below_ma250') {
    const basis = seen.size > 1 ? 'mixed_segmented' : (seen.values().next().value ?? fallbackBasis);
    const basisLabel = seen.size > 1 ? '分段温度口径，均线规则全段仅按收盘价统计' : BASIS_LABELS[basis];
    return { basis, basisLabel, signalBasis: null };
  }
  const signalBasis = VALID_SINGLE_BASES.has(fixedSignalBasis)
    ? fixedSignalBasis
    : (rows.length ? rowBasis(rows[0], fallbackBasis) : fallbackBasis);
  if (seen.size <= 1) {
    const only = seen.values().next().value ?? fallbackBasis;
    if (only === signalBasis) return { basis: only, basisLabel: BASIS_LABELS[only], signalBasis };
    return {
      basis: 'mixed_segmented',
      basisLabel: '固定口径，仅按「' + BASIS_LABELS[signalBasis] + '」筛选触发及基准日期',
      signalBasis,
    };
  }
  return {
    signalBasis,
    basis: 'mixed_segmented',
    basisLabel: '分段口径，仅按「' + BASIS_LABELS[signalBasis] + '」筛选触发及基准日期（不跨口径混拼）',
  };
}

function computeTemperaturePathStats(annotatedRows, options = {}) {
  const { holdDays, rule } = parseSelection(options);
  const rows = sortedBars(Array.isArray(annotatedRows) ? annotatedRows : []);
  const fallbackBasis = VALID_SINGLE_BASES.has(options.basis) ? options.basis : 'price_proxy';
  const fixedSignalBasis = VALID_SINGLE_BASES.has(options.signalBasis) ? options.signalBasis : null;
  const { basis, basisLabel, signalBasis } = basisSelection(rows, rule.id, fallbackBasis, fixedSignalBasis);
  const n = rows.length;
  const triggerIndices = [];
  const similarIndices = [];
  const generalIndices = [];
  const startIndex = rule.id === 'deep_below_ma250' ? 249 : 0;
  let sum250 = 0;
  for (let i = 0; i < n; i++) {
    sum250 += rows[i].close;
    if (i >= 250) sum250 -= rows[i - 250].close;
    if (i < startIndex || (signalBasis && rowBasis(rows[i], fallbackBasis) !== signalBasis)) continue;
    generalIndices.push(i);
    const triggered = triggerAt(rule.id, rows[i], i >= 249 ? sum250 / 250 : null);
    if (triggered) triggerIndices.push(i);
    if (!triggered && i >= 249) {
      let high = rows[i - 249].close;
      for (let k = i - 248; k <= i; k++) if (rows[k].close > high) high = rows[k].close;
      if (rows[i].close <= high * 0.90) similarIndices.push(i);
    }
  }

  const cache = new Map();
  function pathFor(index) {
    if (!cache.has(index)) cache.set(index, getPath(rows, index, holdDays));
    return cache.get(index);
  }
  function completed(indices) {
    return indices.filter(index => index + holdDays < n).map(pathFor);
  }
  const short = completed(selectWithGap(triggerIndices, 5));
  const independentIndices = selectWithGap(triggerIndices, holdDays);
  const independent = completed(independentIndices);
  const independentStats = pathSummary(independent, holdDays, triggerIndices.length, rule.direction);
  const ongoingEpisodes = independentIndices.filter(index => index + holdDays >= n).map(index => {
    const elapsedDays = n - 1 - index;
    const path = getPath(rows, index, elapsedDays);
    return {
      date: path.date, close: path.close, elapsedDays, currentRetPct: path.retPct,
      worstCloseDdPct: elapsedDays ? path.maePct : null,
    };
  });

  const general = completed(selectWithGap(generalIndices, holdDays));
  const similar = completed(selectWithGap(similarIndices, holdDays));

  // Strict non-overlapping validation split: in-sample events must exit strictly before holdoutStartIdx; holdout dedups independently.
  const holdoutStartIdx = Math.max(0, n - 250);
  const holdoutStartDate = rows[holdoutStartIdx]?.date ?? null;
  const preSplitPicked = selectWithGap(triggerIndices.filter(index => index < holdoutStartIdx), holdDays);
  const inSampleIndices = [];
  let boundaryExcludedCount = 0;
  for (const index of preSplitPicked) {
    if (index + holdDays < holdoutStartIdx) {
      inSampleIndices.push(index);
    } else if (index + holdDays < n) {
      boundaryExcludedCount++;
    }
  }
  const holdoutPicked = selectWithGap(triggerIndices.filter(index => index >= holdoutStartIdx), holdDays);
  const holdoutIndices = holdoutPicked.filter(index => index + holdDays < n);
  const inSample = inSampleIndices.map(pathFor);
  const holdout = holdoutIndices.map(pathFor);
  const inStats = distribution(inSample, rule.direction);
  const outStats = distribution(holdout, rule.direction);

  const noteParts = ['样本内仅统计退出日早于留出起点的轮次，留出段自近 250 个交易日起独立去重'];
  if (boundaryExcludedCount > 0) noteParts.push('已剔除 ' + boundaryExcludedCount + ' 笔跨越切分点的轮次');
  if (holdout.length < 3) noteParts.push('留出段完整轮次不足，统计仅供核对');

  return {
    ok: true, researchOnly: true,
    market: ['CN', 'US', 'HK'].includes(options.market) ? options.market : 'CN',
    indexId: cleanText(options.indexId) || '', indexName: cleanText(options.indexName) || '', indexCode: cleanText(options.indexCode) || '',
    ruleId: rule.id, ruleLabel: rule.label, ruleDescription: rule.description, ruleDirection: rule.direction, holdDays,
    basis, basisLabel,
    sampleRange: { startDate: rows[0]?.date ?? null, endDate: rows.at(-1)?.date ?? null, totalBars: n },
    rulesCatalog: FROZEN_RULES,
    shortGapStats: pathSummary(short, 5, triggerIndices.length, rule.direction),
    independentStats, ongoingEpisodes,
    baselines: {
      allDays: baseline(general, independentStats, rule.direction),
      similarDrawdownNonTrigger: { ...baseline(similar, independentStats, rule.direction), thresholdPct: -10 },
    },
    validationSplit: {
      holdoutStartDate, inSampleEvents: inSample.length, inSampleWinRatePct: inStats.winRatePct,
      inSampleMedianRetPct: inStats.medianRetPct, holdoutEvents: holdout.length, holdoutWinRatePct: outStats.winRatePct,
      holdoutMedianRetPct: outStats.medianRetPct,
      note: noteParts.join('；') + '。',
    },
    smallSampleWarning: independent.length < 15
      ? '独立完整轮次少于 15 次。研究观点：仅作研究诊断参考，不作为仓位依据。' : null,
    disclaimer: '收益、胜率及收盘回撤来自历史收盘价。研究观点须结合样本数量、统计口径和基准差异复核。',
  };
}

function parseTencentQfqBars(json, qqSymbol, opts = {}) {
  // Strictly accept forward-adjusted qfqday ONLY — never silently fall back to unadjusted day!
  const node = json?.data?.[qqSymbol];
  const arr = node?.qfqday;
  if (!Array.isArray(arr) || !arr.length) return [];
  const { parseTencentKlineAmount } = require('./market-temperature-engine.cjs');
  const sym = String(qqSymbol || '');
  const market = opts.market || (sym.startsWith('us') ? 'US' : sym.startsWith('hk') ? 'HK' : 'CN');
  const isNewFq = Boolean(opts.isNewFq);
  return sortedBars(arr.map(row => {
    const volNum = Number(row[5]);
    return {
      date: String(row[0]),
      open: Number(row[1]),
      close: Number(row[2]),
      high: Number(row[3]),
      low: Number(row[4]),
      vol: Number.isFinite(volNum) && volNum > 0 ? volNum : 0,
      amt: parseTencentKlineAmount(row[8], { qqSymbol: sym, market, isNewFq }),
    };
  }));
}

async function fetchLongKlines(def, timeframe, limit, opts = {}) {
  const fetchFn = opts.fetchImpl || fetch;
  const secids = [...new Set([def.secid, ...(def.emSecids || [])].filter(Boolean))];
  const qqSymbols = [...new Set((def.qqSymbols || []).filter(Boolean))];
  const deadline = opts._deadlineMs ?? (Date.now() + Math.max(1500, Number(opts.fetchBudgetMs) || DEFAULT_TOTAL_BUDGET_MS));
  const remaining = () => deadline - Date.now();
  let best = [];

  if (def.yahooSymbol === '^SOX' && remaining() > 250) {
    const { fetchSoxIndexKlines } = require('./market-temperature-engine.cjs');
    try {
      best = await fetchSoxIndexKlines('day', limit, { fetchFn: opts.fetchImpl, timeoutMs: remaining() });
      if (best.length >= limit) return best;
    } catch { /* Keep the same-index fallback within the total budget. */ }
  }
  // 1) EastMoney forward-adjusted daily bars (fqt=1) with real AbortSignal.timeout
  for (const secid of secids) {
    const msLeft = remaining();
    if (msLeft <= 250) break;
    try {
      const query = new URLSearchParams({
        secid, fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57',
        klt: '101', fqt: '1', end: '20500101', lmt: String(limit),
      });
      const response = await fetchEastmoney('https://push2his.eastmoney.com/api/qt/stock/kline/get?' + query, {
        timeoutMs: Math.min(6000, msLeft),
        retries: 0,
        fetchFn,
      });
      if (!response.ok) continue;
      const data = await response.json();
      if (def.yahooSymbol && String(data?.data?.code || '').toUpperCase() !== def.code) continue;
      const bars = sortedBars((data?.data?.klines || []).map(line => {
        const [date, open, close, high, low, vol, amt] = String(line).split(',');
        const volNum = Number(vol);
        const amtNum = Number(amt);
        return {
          date,
          open: Number(open),
          close: Number(close),
          high: Number(high),
          low: Number(low),
          vol: Number.isFinite(volNum) && volNum > 0 ? volNum : 0,
          amt: Number.isFinite(amtNum) && amtNum > 0 ? amtNum : 0,
        };
      }));
      if (bars.length > best.length) best = bars;
      if (best.length >= limit) return best;
    } catch (err) {
      if (isNoRetryEastmoneyError(err)) break;
      // Keep best valid forward-adjusted bars within total budget.
    }
  }

  // 2) Tencent fallback strictly requiring qfqday (forward-adjusted) with real AbortSignal.timeout
  if (best.length < limit) {
    for (const qqSymbol of qqSymbols) {
      const urls = def.market === 'US'
        ? [`https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(qqSymbol)},day,,,${limit},qfq`]
        : [
            `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${encodeURIComponent(qqSymbol)},day,,,${limit},qfq`,
            `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(qqSymbol)},day,,,${limit},qfq`,
          ];
      for (const url of urls) {
        const msLeft = remaining();
        if (msLeft <= 250) return best;
        try {
          const response = await fetchFn(url, { signal: AbortSignal.timeout(Math.min(5500, msLeft)) });
          if (!response.ok) continue;
          const json = await response.json();
          const bars = parseTencentQfqBars(json, qqSymbol, {
            market: def.market,
            isNewFq: url.includes('newfqkline'),
          });
          if (bars.length > best.length) best = bars;
          if (best.length >= limit) return best;
        } catch {
          // continue within budget
        }
      }
    }
  }
  return best;
}

async function getMarketTempPathStats(params = {}, opts = {}) {
  const { holdDays, rule } = parseSelection(params);
  const market = params.market ?? 'CN';
  if (!['CN', 'US', 'HK'].includes(market)) throw requestError(400, '请选择有效的市场。');
  const { ALL_INDICES, computeIndexTemperatureAdaptive, fetchIndexKlines, loadHistoricalIndexBreadth } = require('./market-temperature-engine.cjs');
  const indexId = params.index ?? params.indexId ?? { CN: 'hs300', US: 'spx', HK: 'hsi' }[market];
  const def = ALL_INDICES.find(index => index.id === indexId && index.market === market);
  if (!def) throw requestError(400, '该市场下未找到所选指数。');
  const hasHistoricalCsvIndex = def.id === 'hs300' || def.id === 'zz500';
  const totalBudgetMs = Math.max(1500, Number(opts.totalBudgetMs ?? opts.fetchBudgetMs) || DEFAULT_TOTAL_BUDGET_MS);
  const deadlineMs = Date.now() + totalBudgetMs;
  const provider = opts.fetchLongKlinesImpl || fetchLongKlines;
  let cache = defaultLongCache;
  if (opts.fetchLongKlinesImpl || opts.fetchImpl) {
    const key = opts.fetchLongKlinesImpl || opts.fetchImpl;
    if (!providerCaches.has(key)) providerCaches.set(key, new LruTtlCache({ maxEntries: 32 }));
    cache = providerCaches.get(key);
  }
  let usingRecentIndexCache = false;
  const bars = opts.bars ?? await cache.singleflight(def.id, LONG_TTL_MS, async () => {
    try {
      const result = sortedBars(await provider(def, 'day', LONG_LIMIT, { ...opts, _deadlineMs: deadlineMs }));
      if (result.length) return result;
    } catch {
      // Report availability using the public message below.
    }
    throw requestError(503, '长历史日线暂不可用。');
  }, { force: opts.force === true, negTtlMs: 0 }).catch(async error => {
    if (provider !== fetchLongKlines || opts.fetchImpl || def.assetType === 'etf') throw error;
    const snapshot = await fetchIndexKlines(def, 'day', 600, { cacheOnly: true });
    if (snapshot?.sourceSecid !== def.secid || snapshot.bars.length < 250) throw error;
    usingRecentIndexCache = true;
    return sortedBars(snapshot.bars);
  });

  const remainingForCompute = deadlineMs - Date.now();
  if (remainingForCompute <= 0) throw requestError(503, '长历史路径统计超出总时长预算，请稍后重试。');
  let computeTimer;
  let computed;
  try {
    computed = await Promise.race([
      computeIndexTemperatureAdaptive(def, bars, {
        ...opts, tf: 'day', forceStructureBasis: !hasHistoricalCsvIndex,
      }),
      new Promise((_, reject) => {
        computeTimer = setTimeout(() => reject(requestError(503, '长历史路径统计超出总时长预算，请稍后重试。')), remainingForCompute);
      }),
    ]);
  } finally {
    clearTimeout(computeTimer);
  }
  if (!computed.annotated.length) throw requestError(503, '长历史日线暂不可用。');
  const histAvailable = hasHistoricalCsvIndex && Boolean(loadHistoricalIndexBreadth(def.id, opts)?.available);
  const signalBasis = rule.id === 'deep_below_ma250'
    ? null
    : (hasHistoricalCsvIndex && histAvailable ? 'historical_constituents' : 'price_proxy');
  const result = computeTemperaturePathStats(computed.annotated, {
    holdDays, ruleId: rule.id, market, indexId: def.id, indexName: def.name, indexCode: def.code,
    basis: hasHistoricalCsvIndex ? computed.basis : 'price_proxy',
    signalBasis,
  });
  return usingRecentIndexCache ? { ...result, sampleSource: 'recent_index_cache' } : result;
}

module.exports = { FROZEN_RULES, computeTemperaturePathStats, getMarketTempPathStats, parseTencentQfqBars, round1 };
