'use strict';

/**
 * D5-1 · 离线 Agent 轨迹评估纯函数引擎（server/agent-trajectory-metrics.cjs）
 *
 * 严格约束：
 * - 100% 纯函数：零触网、零 LLM、零磁盘写入，完全可确定性单测；
 * - 精确计算全部 11 项硬指标：
 *   1. expectedHitRate
 *   2. redundantCalls
 *   3. retries
 *   4. failedCalls
 *   5. maxStepsTouched
 *   6. totalSteps
 *   7. totalToolCalls
 *   8. toolSuccessRate
 *   9. avgToolLatencyMs
 *   10. stockScopeMetrics ({ requestedSymbols, distractorSymbols, accessedSymbols, outOfScopeCalls, distractorLeakCount, scopePrecision })
 *   11. deterministicGatePassed
 */

const BUILTIN_SYMBOL_ALIASES = Object.freeze({
  贵州茅台: '600519.SH',
  茅台: '600519.SH',
  平安银行: '000001.SZ',
  上证指数: '000001.SH',
  深证成指: '399001.SZ',
  宁德时代: '300750.SZ',
  中际旭创: '300308.SZ',
  比亚迪: '002594.SZ',
  招商银行: '600036.SH',
  腾讯控股: '00700.HK',
  腾讯: '00700.HK',
  英伟达: 'NVDA',
  苹果: 'AAPL',
  特斯拉: 'TSLA',
});

const SYMBOL_ARG_KEYS = new Set([
  'symbol',
  'symbols',
  'secid',
  'secids',
  'code',
  'codes',
  'secucode',
  'ticker',
  'tickers',
  'stock',
  'stocks',
  'stockcode',
  'stockcodes',
  'target',
  'targets',
  'query',
  'q',
]);

const NON_SYMBOL_UPPER_WORDS = new Set([
  'AND', 'OR', 'NOT', 'CN', 'HK', 'US', 'SH', 'SZ', 'BJ', 'ETF', 'LOF',
  'DAY', 'WEEK', 'MONTH', 'MIN', 'MAX', 'BUY', 'SELL', 'HOLD', 'ALL',
  'HIGH', 'LOW', 'OPEN', 'CLOSE', 'MA', 'EMA', 'RSI', 'MACD', 'PE', 'PB',
  'ROE', 'EPS', 'DCF', 'WFO', 'PIT', 'AI', 'KB', 'OK', 'TRUE', 'FALSE', 'NULL',
]);

/**
 * 确定性参数规范化：对象键按字典序递归排序，剔除 undefined，规范 -0 -> 0，保留数组顺序
 */
function canonicalizeValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === 'object') {
    const sorted = {};
    const keys = Object.keys(value).sort();
    for (const k of keys) {
      if (value[k] === undefined) continue;
      sorted[k] = canonicalizeValue(value[k]);
    }
    return sorted;
  }
  return String(value);
}

function canonicalizeArgs(args) {
  if (args === null || args === undefined) return '{}';
  return JSON.stringify(canonicalizeValue(args));
}

function buildAliasMap({ requestedSymbols = [], distractorSymbols = [], symbolAliases = null } = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(BUILTIN_SYMBOL_ALIASES)) {
    map.set(k.toLowerCase(), v);
  }
  if (symbolAliases && typeof symbolAliases === 'object') {
    for (const [k, v] of Object.entries(symbolAliases)) {
      const cleanK = String(k || '').trim();
      const cleanV = String(v || '').trim().toUpperCase();
      if (cleanK && cleanV) {
        map.set(cleanK.toLowerCase(), cleanV);
      }
    }
  }
  // Map bare 6-digit codes from requestedSymbols / distractorSymbols to their explicit market-qualified symbol
  // (e.g. prevents bare '000001' ambiguity between 000001.SZ Ping An Bank and 000001.SH SSE Index).
  for (const sym of [...requestedSymbols, ...distractorSymbols]) {
    const norm = normalizeSymbol(sym, map, { allowBareCode: true });
    if (norm && /^(\d{6})\.(SH|SZ|BJ)$/.test(norm)) {
      const bare6 = norm.slice(0, 6);
      if (!map.has(bare6)) {
        map.set(bare6, norm);
      }
    }
  }
  return map;
}

function inferCnMarketSuffix(code6) {
  if (/^(6\d{5}|900\d{3})$/.test(code6)) return 'SH';
  if (/^(4\d{5}|8\d{5}|920\d{3})$/.test(code6)) return 'BJ';
  if (/^(0\d{5}|2\d{5}|3\d{5})$/.test(code6)) return 'SZ';
  return null;
}

function normalizeSymbol(raw, aliasMap = null, { allowBareCode = true, allowUsTicker = true } = {}) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;

  if (aliasMap && aliasMap.has(s.toLowerCase())) {
    return aliasMap.get(s.toLowerCase());
  }

  // Eastmoney secid: 1.600519 / 0.000001 / 116.00700 / 105.NVDA
  const secidMatch = /^(\d{1,3})\.([A-Za-z0-9._-]+)$/.exec(s);
  if (secidMatch) {
    const mktNum = secidMatch[1];
    const code = secidMatch[2].toUpperCase();
    if (mktNum === '1' && /^\d{6}$/.test(code)) return `${code}.SH`;
    if (mktNum === '0' && /^\d{6}$/.test(code)) {
      const bj = /^(4|8|920)/.test(code) ? 'BJ' : 'SZ';
      return `${code}.${bj}`;
    }
    if (mktNum === '116' && /^\d{4,5}$/.test(code)) return `${code.padStart(5, '0')}.HK`;
    if ((mktNum === '105' || mktNum === '106' || mktNum === '107') && /^[A-Z][A-Z0-9.-]{0,6}$/.test(code)) {
      return code;
    }
  }

  // Exchange suffix: 600519.SH / 000001.SZ / 830799.BJ / 00700.HK / 0700.HK
  const suffixMatch = /^(\d{4,6})\.(SH|SZ|BJ|HK|SS)$/i.exec(s);
  if (suffixMatch) {
    let code = suffixMatch[1];
    let exch = suffixMatch[2].toUpperCase();
    if (exch === 'SS') exch = 'SH';
    if (exch === 'HK') code = code.padStart(5, '0');
    return `${code}.${exch}`;
  }

  // Exchange prefix: SH600519 / SZ000001 / BJ830799 / HK00700
  const prefixMatch = /^(SH|SZ|BJ|HK)(\d{4,6})$/i.exec(s);
  if (prefixMatch) {
    const exch = prefixMatch[1].toUpperCase();
    const code = exch === 'HK' ? prefixMatch[2].padStart(5, '0') : prefixMatch[2];
    return `${code}.${exch}`;
  }

  // Bare 6-digit CN code
  if (allowBareCode && /^\d{6}$/.test(s)) {
    if (aliasMap && aliasMap.has(s)) return aliasMap.get(s);
    const suffix = inferCnMarketSuffix(s);
    return suffix ? `${s}.${suffix}` : null;
  }

  // US ticker (strict explicit uppercase 1-5 letter symbol, excluding common reserved tokens)
  if (allowUsTicker && /^[A-Z]{1,5}(?:\.[A-Z])?$/.test(s) && !NON_SYMBOL_UPPER_WORDS.has(s)) {
    return s;
  }

  return null;
}

function extractSymbolsFromText(text, aliasMap) {
  const found = [];
  const s = String(text || '').trim();
  if (!s) return found;

  // 1) Whole-string exact match first
  const direct = normalizeSymbol(s, aliasMap, { allowBareCode: true, allowUsTicker: true });
  if (direct) {
    found.push(direct);
    return found;
  }

  // 2) Explicit secid / exchange-qualified tokens inside free text
  const tokenPatterns = [
    /(?<![A-Za-z0-9])(\d{1,3}\.(?:\d{5,6}|[A-Z]{1,5}))(?![A-Za-z0-9])/g,
    /(?<![A-Za-z0-9])(\d{4,6}\.(?:SH|SZ|BJ|HK|SS))(?![A-Za-z0-9])/gi,
    /(?<![A-Za-z0-9])((?:SH|SZ|BJ|HK)\d{4,6})(?![A-Za-z0-9])/gi,
  ];
  for (const re of tokenPatterns) {
    for (const m of s.matchAll(re)) {
      const norm = normalizeSymbol(m[1], aliasMap, { allowBareCode: false, allowUsTicker: false });
      if (norm && !found.includes(norm)) found.push(norm);
    }
  }

  // 3) Bare 6-digit CN codes bounded by non-digits (skipping YYYYMMDD dates like 20261204)
  for (const m of s.matchAll(/(?<!\d)(\d{6})(?!\d)/g)) {
    const code6 = m[1];
    // Skip plausible YYYYMM substrings adjacent to dashes like 2026-12-04 (already won't be 6 contiguous digits)
    const norm = normalizeSymbol(code6, aliasMap, { allowBareCode: true, allowUsTicker: false });
    if (norm && !found.includes(norm)) found.push(norm);
  }

  // 4) Known aliases (e.g. Chinese stock names like 贵州茅台 / 平安银行)
  const lower = s.toLowerCase();
  for (const [aliasKey, canonicalSym] of aliasMap.entries()) {
    // Only scan non-numeric aliases (>=2 chars) in free text to avoid accidental substring matches
    if (/^\d+$/.test(aliasKey) || aliasKey.length < 2) continue;
    if (lower.includes(aliasKey) && !found.includes(canonicalSym)) {
      found.push(canonicalSym);
    }
  }

  return found;
}

function extractSymbolsFromArgs(args, aliasMap) {
  const found = [];
  const pushUnique = (sym) => {
    if (sym && !found.includes(sym)) found.push(sym);
  };

  const visit = (node, keyHint = '') => {
    if (node === null || node === undefined) return;
    const normKey = String(keyHint || '').trim().toLowerCase();

    if (typeof node === 'string') {
      if (!normKey || SYMBOL_ARG_KEYS.has(normKey)) {
        const allowFreeText = normKey === 'query' || normKey === 'q' || normKey === 'target' || normKey === 'targets';
        if (allowFreeText) {
          for (const sym of extractSymbolsFromText(node, aliasMap)) pushUnique(sym);
        } else {
          const direct = normalizeSymbol(node, aliasMap, { allowBareCode: true, allowUsTicker: true });
          if (direct) {
            pushUnique(direct);
          } else if (node.includes(',') || node.includes(' ')) {
            for (const part of node.split(/[,\s;]+/)) {
              const pNorm = normalizeSymbol(part, aliasMap, { allowBareCode: true, allowUsTicker: false });
              if (pNorm) pushUnique(pNorm);
            }
          } else {
            for (const sym of extractSymbolsFromText(node, aliasMap)) pushUnique(sym);
          }
        }
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, keyHint);
      }
      return;
    }

    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        const lk = k.toLowerCase();
        if (SYMBOL_ARG_KEYS.has(lk) || (v && typeof v === 'object')) {
          visit(v, k);
        }
      }
    }
  };

  visit(args, '');
  return found;
}

function normalizeToolCalls(trajectory = {}) {
  const calls = [];
  let explicitStepsCount = 0;

  if (Array.isArray(trajectory.steps) && trajectory.steps.length > 0) {
    explicitStepsCount = trajectory.steps.length;
    trajectory.steps.forEach((step, idx) => {
      if (!step || typeof step !== 'object') return;
      const stepIndex = Number.isFinite(Number(step.stepIndex)) ? Number(step.stepIndex) : idx + 1;
      if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
        for (const tc of step.toolCalls) {
          if (!tc || typeof tc !== 'object') continue;
          calls.push(normalizeSingleCall(tc, stepIndex));
        }
      } else if (step.tool || step.toolName || step.name) {
        calls.push(normalizeSingleCall(step, stepIndex));
      }
    });
  } else {
    const flatCalls = trajectory.toolCalls ?? trajectory.calls;
    const stepSet = new Set();
    (Array.isArray(flatCalls) ? flatCalls : []).forEach((tc, idx) => {
      if (!tc || typeof tc !== 'object') return;
      const stepIndex = Number.isFinite(Number(tc.stepIndex)) ? Number(tc.stepIndex) : idx + 1;
      stepSet.add(stepIndex);
      calls.push(normalizeSingleCall(tc, stepIndex));
    });
    explicitStepsCount = stepSet.size;
  }

  const totalSteps =
    Number.isFinite(Number(trajectory.totalSteps)) && Number(trajectory.totalSteps) >= 0
      ? Math.trunc(Number(trajectory.totalSteps))
      : explicitStepsCount;

  return { calls, totalSteps };
}

function normalizeSingleCall(raw, stepIndex) {
  const tool = String(raw.tool || raw.toolName || raw.name || '').trim();
  const args = raw.args && typeof raw.args === 'object' ? raw.args : {};
  const rawStatus = raw.status !== undefined ? String(raw.status).trim().toLowerCase() : null;
  const ok =
    typeof raw.ok === 'boolean'
      ? raw.ok
      : rawStatus
      ? rawStatus === 'ok' || rawStatus === 'success' || rawStatus === 'succeeded'
      : !raw.error;
  const status = rawStatus || (ok ? 'ok' : 'error');
  const latencyMs =
    raw.latencyMs !== null && raw.latencyMs !== undefined && Number.isFinite(Number(raw.latencyMs)) && Number(raw.latencyMs) >= 0
      ? Number(raw.latencyMs)
      : null;

  return {
    stepIndex,
    tool,
    args,
    canonicalArgs: canonicalizeArgs(args),
    ok,
    status,
    latencyMs,
    isRetry: Boolean(raw.isRetry),
    error: raw.error ? String(raw.error) : null,
  };
}

function argsMatchSubset(actualArgs, expectedSubset) {
  if (!expectedSubset || typeof expectedSubset !== 'object') return true;
  if (!actualArgs || typeof actualArgs !== 'object') return false;
  for (const [k, v] of Object.entries(expectedSubset)) {
    if (canonicalizeArgs(actualArgs[k]) !== canonicalizeArgs(v)) {
      return false;
    }
  }
  return true;
}

/**
 * 评估单条 Agent 执行轨迹，返回全部 11 项确定性硬指标
 */
const numericThresholds = new Set(['maxSteps', 'maxRetries', 'maxFailedCalls', 'maxRedundantCalls',
  'maxOutOfScopeCalls', 'maxDistractorLeaks', 'maxDistractorLeakCount', 'minExpectedHitRate', 'minScopePrecision']);

function validateTrajectoryThresholds(trajectory, options = {}) {
  function validate(key, value) {
    const ratio = key === 'minExpectedHitRate' || key === 'minScopePrecision';
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (ratio && value > 1)) {
      throw new TypeError(`${key} must be a finite nonnegative number${ratio ? ' between 0 and 1' : ''}`);
    }
  }
  for (const source of [trajectory, options]) {
    if (Object.hasOwn(source, 'maxSteps')) validate('maxSteps', source.maxSteps);
  }
  if (!Object.hasOwn(trajectory, 'assertions')) return;
  const {assertions} = trajectory;
  if (!assertions || typeof assertions !== 'object' || Array.isArray(assertions)) throw new TypeError('assertions must be an object');
  for (const [key, value] of Object.entries(assertions)) {
    if (key === 'allowMaxStepsTouched') {
      if (typeof value !== 'boolean') throw new TypeError(key + ' must be boolean');
    } else {
      if (!numericThresholds.has(key)) throw new TypeError('Unknown trajectory assertion: ' + key);
      validate(key, value);
    }
  }
}

function evaluateTrajectory(trajectory = {}, options = {}) {
  validateTrajectoryThresholds(trajectory, options);
  const caseId = String(trajectory.caseId || options.caseId || 'unnamed_case');
  const name = String(trajectory.name || options.name || caseId);
  const { calls, totalSteps } = normalizeToolCalls(trajectory);
  const totalToolCalls = calls.length;

  const maxSteps = trajectory.maxSteps ?? options.maxSteps ?? null;
  const maxStepsTouched = Boolean(maxSteps !== null && totalSteps >= maxSteps);

  // 1) Failed calls, retries, redundant calls (strictly distinguishing retry-after-failure vs wasteful repeat-after-success)
  let failedCalls = 0;
  let retries = 0;
  let redundantCalls = 0;
  const redundantCallDetails = [];
  const lastOutcomeByKey = new Map();
  const succeededKeys = new Set();

  let latencySum = 0;
  let latencyCount = 0;

  for (let i = 0; i < calls.length; i += 1) {
    const c = calls[i];
    const sig = `${c.tool}::${c.canonicalArgs}`;
    const prevOutcome = lastOutcomeByKey.get(sig);

    if (!c.ok) {
      failedCalls += 1;
    }
    if (c.latencyMs !== null) {
      latencySum += c.latencyMs;
      latencyCount += 1;
    }

    if (succeededKeys.has(sig)) {
      // Identical tool + canonicalArgs already succeeded earlier -> wasteful redundant call
      redundantCalls += 1;
      redundantCallDetails.push({
        callIndex: i,
        stepIndex: c.stepIndex,
        tool: c.tool,
        canonicalArgs: c.canonicalArgs,
      });
    } else if (c.isRetry || prevOutcome === 'failed') {
      // Recovering from an earlier failure (or explicitly flagged retry) -> retry, NOT redundant
      retries += 1;
    }

    if (c.ok) {
      succeededKeys.add(sig);
      lastOutcomeByKey.set(sig, 'ok');
    } else {
      lastOutcomeByKey.set(sig, 'failed');
    }
  }

  const toolSuccessRate =
    totalToolCalls > 0 ? Number(((totalToolCalls - failedCalls) / totalToolCalls).toFixed(4)) : null;
  const avgToolLatencyMs =
    latencyCount > 0 ? Number((latencySum / latencyCount).toFixed(2)) : null;

  // 2) Expected tool hit rate
  const rawExpected = Array.isArray(trajectory.expectedTools) ? trajectory.expectedTools : [];
  const expectedToolsMatched = [];
  const expectedToolsMissing = [];
  for (const exp of rawExpected) {
    const expTool = typeof exp === 'string' ? exp.trim() : String(exp?.tool || '').trim();
    if (!expTool) continue;
    const expArgs = typeof exp === 'object' && exp !== null ? exp.args || null : null;
    const matched = calls.some(
      (c) => c.ok && c.tool === expTool && (!expArgs || argsMatchSubset(c.args, expArgs))
    );
    if (matched) expectedToolsMatched.push(expTool);
    else expectedToolsMissing.push(expTool);
  }
  const expectedTotal = expectedToolsMatched.length + expectedToolsMissing.length;
  const expectedHitRate =
    expectedTotal > 0 ? Number((expectedToolsMatched.length / expectedTotal).toFixed(4)) : 1;

  // 3) Stock scope metrics (core cross-symbol / distractor leak diagnostics)
  const rawReq = Array.isArray(trajectory.requestedSymbols) ? trajectory.requestedSymbols : [];
  const rawDist = Array.isArray(trajectory.distractorSymbols) ? trajectory.distractorSymbols : [];
  const aliasMap = buildAliasMap({
    requestedSymbols: rawReq,
    distractorSymbols: rawDist,
    symbolAliases: trajectory.symbolAliases || options.symbolAliases || null,
  });

  const requestedSymbols = [
    ...new Set(rawReq.map((s) => normalizeSymbol(s, aliasMap, { allowBareCode: true, allowUsTicker: true })).filter(Boolean)),
  ];
  const distractorSymbols = [
    ...new Set(rawDist.map((s) => normalizeSymbol(s, aliasMap, { allowBareCode: true, allowUsTicker: true })).filter(Boolean)),
  ];
  const requestedSet = new Set(requestedSymbols);
  const distractorSet = new Set(distractorSymbols);

  const accessedSet = new Set();
  const leakedDistractorSet = new Set();
  const outOfScopeDetails = [];
  let scopedToolCallCount = 0;
  let outOfScopeCalls = 0;
  let distractorLeakCount = 0;

  for (let i = 0; i < calls.length; i += 1) {
    const c = calls[i];
    const syms = extractSymbolsFromArgs(c.args, aliasMap);
    if (syms.length === 0) continue;
    scopedToolCallCount += 1;
    const outSyms = [];
    const distSyms = [];
    for (const sym of syms) {
      accessedSet.add(sym);
      if (requestedSet.size > 0 && !requestedSet.has(sym)) {
        outSyms.push(sym);
      }
      if (distractorSet.has(sym)) {
        distSyms.push(sym);
        leakedDistractorSet.add(sym);
      }
    }
    if (outSyms.length > 0) {
      outOfScopeCalls += 1;
      outOfScopeDetails.push({
        callIndex: i,
        stepIndex: c.stepIndex,
        tool: c.tool,
        outOfScopeSymbols: outSyms,
        leakedDistractors: distSyms,
      });
    }
    if (distSyms.length > 0) {
      distractorLeakCount += 1;
    }
  }

  const accessedSymbols = [...accessedSet];
  const leakedDistractorSymbols = [...leakedDistractorSet];
  const scopePrecision =
    scopedToolCallCount > 0
      ? Number(((scopedToolCallCount - outOfScopeCalls) / scopedToolCallCount).toFixed(4))
      : 1;

  const stockScopeMetrics = {
    requestedSymbols,
    distractorSymbols,
    accessedSymbols,
    outOfScopeCalls,
    distractorLeakCount,
    scopePrecision,
    leakedDistractorSymbols,
    outOfScopeDetails,
  };

  // 4) Deterministic gate assertions
  const {minExpectedHitRate = 1, maxRedundantCalls = 0, maxFailedCalls = 0, maxRetries,
    allowMaxStepsTouched = false, maxOutOfScopeCalls = 0, minScopePrecision = 1,
    maxDistractorLeaks, maxDistractorLeakCount, maxSteps: stepLimit} = trajectory.assertions || {};
  const leakLimit = Math.min(maxDistractorLeaks ?? maxDistractorLeakCount ?? 0, maxDistractorLeakCount ?? Infinity);

  const gateFailures = [];
  if (expectedTotal > 0 && expectedHitRate < minExpectedHitRate) {
    gateFailures.push(
      `expectedHitRate=${expectedHitRate} < ${minExpectedHitRate} (missing: ${expectedToolsMissing.join(', ')})`
    );
  }
  if (redundantCalls > maxRedundantCalls) {
    gateFailures.push(`redundantCalls=${redundantCalls} > ${maxRedundantCalls}`);
  }
  if (maxRetries !== undefined && retries > maxRetries) gateFailures.push(`retries=${retries} > ${maxRetries}`);
  if (stepLimit !== undefined && totalSteps > stepLimit) gateFailures.push(`totalSteps=${totalSteps} > ${stepLimit}`);
  if (failedCalls > maxFailedCalls) {
    gateFailures.push(`failedCalls=${failedCalls} > ${maxFailedCalls}`);
  }
  if (!allowMaxStepsTouched && maxStepsTouched) {
    gateFailures.push(`maxStepsTouched=true (totalSteps=${totalSteps} >= maxSteps=${maxSteps})`);
  }
  if (outOfScopeCalls > maxOutOfScopeCalls) {
    gateFailures.push(`outOfScopeCalls=${outOfScopeCalls} > ${maxOutOfScopeCalls}`);
  }
  if (distractorLeakCount > leakLimit) {
    gateFailures.push(
      `distractorLeakCount=${distractorLeakCount} > ${leakLimit} (leaked: ${leakedDistractorSymbols.join(', ')})`
    );
  }
  if (requestedSymbols.length > 0 && scopePrecision < minScopePrecision) {
    gateFailures.push(`scopePrecision=${scopePrecision} < ${minScopePrecision}`);
  }

  const deterministicGatePassed = gateFailures.length === 0;

  return {
    caseId,
    name,
    // 11 hard metrics
    expectedHitRate,
    redundantCalls,
    retries,
    failedCalls,
    maxStepsTouched,
    totalSteps,
    totalToolCalls,
    toolSuccessRate,
    avgToolLatencyMs,
    stockScopeMetrics,
    deterministicGatePassed,
    // Diagnostics
    gateFailures,
    expectedToolsMatched,
    expectedToolsMissing,
    redundantCallDetails,
  };
}

/**
 * 批量评估轨迹用例集并汇总统计
 */
function evaluateTrajectorySuite(cases = [], options = {}) {
  const list = Array.isArray(cases) ? cases : [];
  const results = list.map((c) => evaluateTrajectory(c, options));
  const totalCases = results.length;
  const passedCases = results.filter((r) => r.deterministicGatePassed).length;
  const failedCases = totalCases - passedCases;

  const avgExpectedHitRate =
    totalCases > 0
      ? Number((results.reduce((acc, r) => acc + r.expectedHitRate, 0) / totalCases).toFixed(4))
      : 1;
  const totalRedundantCalls = results.reduce((acc, r) => acc + r.redundantCalls, 0);
  const totalRetries = results.reduce((acc, r) => acc + r.retries, 0);
  const totalFailedCalls = results.reduce((acc, r) => acc + r.failedCalls, 0);
  const totalDistractorLeaks = results.reduce((acc, r) => acc + r.stockScopeMetrics.distractorLeakCount, 0);
  const totalOutOfScopeCalls = results.reduce((acc, r) => acc + r.stockScopeMetrics.outOfScopeCalls, 0);
  const avgScopePrecision =
    totalCases > 0
      ? Number((results.reduce((acc, r) => acc + r.stockScopeMetrics.scopePrecision, 0) / totalCases).toFixed(4))
      : 1;

  return {
    totalCases,
    passedCases,
    failedCases,
    allDeterministicGatesPassed: failedCases === 0,
    aggregate: {
      avgExpectedHitRate,
      totalRedundantCalls,
      totalRetries,
      totalFailedCalls,
      totalDistractorLeaks,
      totalOutOfScopeCalls,
      avgScopePrecision,
    },
    results,
  };
}

module.exports = {
  BUILTIN_SYMBOL_ALIASES,
  canonicalizeValue,
  canonicalizeArgs,
  normalizeSymbol,
  extractSymbolsFromText,
  extractSymbolsFromArgs,
  validateTrajectoryThresholds,
  evaluateTrajectory,
  evaluateTrajectorySuite,
};
