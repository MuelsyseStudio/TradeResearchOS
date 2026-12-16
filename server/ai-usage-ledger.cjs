'use strict';

/**
 * D4 · LLM Token / 成本 / 耗时双口径观测账本（server/ai-usage-ledger.cjs）
 *
 * 设计铁律：
 * 1. 严格分离双口径：
 *    - 请求前启发式估算（HeuristicTokenMeter -> estimatedInputTokens）：仅用于上下文预算参考，绝不当作账单或覆盖权威用量；
 *    - 请求后厂商权威用量（normalizeProviderUsage -> actualInputTokens/actualOutputTokens/actualTotalTokens, usageSource）。
 * 2. 诚实计费铁律：
 *    - 仅当模型命中明确单价表（pricingKnown: true）且具备厂商权威用量（usageSource: 'provider_authoritative'）时才计算 costUsd；
 *    - 遇未知模型、未知费率或无权威用量时，costUsd 严格为 null（绝不填 0 或猜测假费率）。
 * 3. 重试按调用 ID 逐次入账：
 *    - 每次底层调用分配唯一 callId，关联 traceId / attemptNo / nodeName / latencyMs / status / errorCode；
 *    - 重试绝不覆盖或丢失前序失败/截断调用的 Token 与耗时记录。
 * 4. 工作区隔离 + 原子追加 JSONL + 只读零建目录：
 *    - 模块导入与所有只读查询严禁创建任何目录或文件；缺文件直接返回空汇总/空时间线。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  APP_ROOT,
  getActiveProjectRootReadOnly,
  hasThreeLibraries,
  resolveStateDirNoCreate,
} = require('./app-paths.cjs');

const LEDGER_FILENAME = 'ai-usage-ledger.local.jsonl';
const HEURISTIC_METHOD_VERSION = 'heuristic_cjk_latin_v1';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

// Built-in reference pricing table (USD per 1M tokens).
// Strictly exact/known model matching ONLY — unknown models NEVER get guessed or fallback rates.
const MODEL_PRICING_USD_PER_1M = Object.freeze({
  // OpenAI
  'gpt-4.1': { inputPer1M: 2.0, outputPer1M: 8.0, cachedInputPer1M: 0.5 },
  'gpt-4.1-mini': { inputPer1M: 0.4, outputPer1M: 1.6, cachedInputPer1M: 0.1 },
  'gpt-4.1-nano': { inputPer1M: 0.1, outputPer1M: 0.4, cachedInputPer1M: 0.025 },
  'gpt-4o': { inputPer1M: 2.5, outputPer1M: 10.0, cachedInputPer1M: 1.25 },
  'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6, cachedInputPer1M: 0.075 },
  'o3-mini': { inputPer1M: 1.1, outputPer1M: 4.4, cachedInputPer1M: 0.55 },
  'o4-mini': { inputPer1M: 1.1, outputPer1M: 4.4, cachedInputPer1M: 0.275 },
  // DeepSeek
  'deepseek-chat': { inputPer1M: 0.27, outputPer1M: 1.1, cachedInputPer1M: 0.07 },
  'deepseek-v3': { inputPer1M: 0.27, outputPer1M: 1.1, cachedInputPer1M: 0.07 },
  'deepseek-reasoner': { inputPer1M: 0.55, outputPer1M: 2.19, cachedInputPer1M: 0.14 },
  'deepseek-r1': { inputPer1M: 0.55, outputPer1M: 2.19, cachedInputPer1M: 0.14 },
  // Google Gemini
  'gemini-2.5-pro': { inputPer1M: 1.25, outputPer1M: 10.0, cachedInputPer1M: 0.3125 },
  'gemini-2.5-flash': { inputPer1M: 0.15, outputPer1M: 0.6, cachedInputPer1M: 0.0375 },
  'gemini-2.0-flash': { inputPer1M: 0.1, outputPer1M: 0.4, cachedInputPer1M: 0.025 },
  // Qwen (DashScope)
  'qwen-plus': { inputPer1M: 0.4, outputPer1M: 1.2 },
  'qwen-max': { inputPer1M: 1.6, outputPer1M: 6.4 },
  'qwen-turbo': { inputPer1M: 0.05, outputPer1M: 0.2 },
  // Moonshot / Kimi
  'kimi-k2-0711-preview': { inputPer1M: 0.6, outputPer1M: 2.5 },
  'moonshot-v1-32k': { inputPer1M: 1.65, outputPer1M: 1.65 },
  // Zhipu GLM
  'glm-4-plus': { inputPer1M: 0.7, outputPer1M: 0.7 },
  // Anthropic Claude
  'claude-3-7-sonnet': { inputPer1M: 3.0, outputPer1M: 15.0, cachedInputPer1M: 0.3 },
  'claude-sonnet-4': { inputPer1M: 3.0, outputPer1M: 15.0, cachedInputPer1M: 0.3 },
  // Anthropic list prices as of Nov 2026 (claude-haiku-5-5: prompts up to 100K tokens)
  'claude-opus-5-5': { inputPer1M: 4.0, outputPer1M: 20.0, cachedInputPer1M: 0.2 },
  'claude-sonnet-5-5': { inputPer1M: 2.0, outputPer1M: 10.0, cachedInputPer1M: 0.1 },
  'claude-haiku-5-5': { inputPer1M: 0.1, outputPer1M: 0.5 },
});

const SUBSCRIPTION_CLI_PROVIDERS = new Set(['codex_cli', 'agy_cli', 'gemini_cli', 'claude_cli']);

function generateCallId() {
  return `call_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function generateTraceId() {
  return `trace_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function toNonNegativeInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

/**
 * 请求前启发式 Token 估算器（仅用于上下文预算参考，严禁作为计费账单口径）
 */
class HeuristicTokenMeter {
  static estimateText(text) {
    const s = String(text || '');
    if (!s) return 0;
    let cjkCount = 0;
    let otherCount = 0;
    for (let i = 0; i < s.length; i += 1) {
      const cp = s.charCodeAt(i);
      // CJK Unified Ideographs, CJK Compatibility, CJK Punctuation, Fullwidth Forms
      if (
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x3000 && cp <= 0x303f) ||
        (cp >= 0xff00 && cp <= 0xffef)
      ) {
        cjkCount += 1;
      } else {
        otherCount += 1;
      }
    }
    return Math.max(1, Math.ceil(cjkCount * 1.5 + otherCount / 4));
  }

  static estimateImage(imageInput) {
    if (!imageInput || !imageInput.base64) return 0;
    const rawLen = String(imageInput.base64).length;
    if (rawLen <= 0) return 0;
    // Conservative fixed vision tile estimate for budget planning only
    return rawLen > 200000 ? 1024 : 512;
  }

  static estimatePrompt({ systemPrompt = '', userPrompt = '', messages = null, imageInput = null } = {}) {
    let systemTokens = 0;
    let userTokens = 0;
    let overheadTokens = 0;

    if (Array.isArray(messages) && messages.length > 0) {
      for (const m of messages) {
        if (!m) continue;
        const contentStr = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
        const tok = HeuristicTokenMeter.estimateText(contentStr);
        if (m.role === 'system') systemTokens += tok;
        else userTokens += tok;
        overheadTokens += 4;
      }
    } else {
      systemTokens = HeuristicTokenMeter.estimateText(systemPrompt);
      userTokens = HeuristicTokenMeter.estimateText(userPrompt);
      if (systemTokens > 0) overheadTokens += 4;
      if (userTokens > 0) overheadTokens += 4;
    }

    const imageTokens = HeuristicTokenMeter.estimateImage(imageInput);
    const estimatedInputTokens = systemTokens + userTokens + imageTokens + overheadTokens;

    return {
      estimatedInputTokens,
      systemTokens,
      userTokens,
      imageTokens,
      overheadTokens,
      method: HEURISTIC_METHOD_VERSION,
      isEstimate: true,
      billingEligible: false,
    };
  }
}

/**
 * 请求后厂商权威用量归一化（严格不混入启发式估算值）
 */
function normalizeProviderUsage(rawUsage, { provider = '' } = {}) {
  const unavailable = {
    usageSource: 'unavailable',
    actualInputTokens: null,
    actualOutputTokens: null,
    actualTotalTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    reasoningTokens: null,
  };

  if (!rawUsage || typeof rawUsage !== 'object') {
    return unavailable;
  }

  const hasAnthropicCacheFields =
    rawUsage.cache_read_input_tokens !== undefined ||
    rawUsage.cache_creation_input_tokens !== undefined;
  const isAnthropicInputShape =
    rawUsage.prompt_tokens === undefined &&
    rawUsage.promptTokenCount === undefined &&
    rawUsage.actualInputTokens === undefined &&
    (rawUsage.input_tokens !== undefined || hasAnthropicCacheFields);

  const cacheReadInputTokens = toNonNegativeInt(rawUsage.cache_read_input_tokens);
  const cacheCreationInputTokens = toNonNegativeInt(rawUsage.cache_creation_input_tokens);

  let actualInputTokens;
  if (isAnthropicInputShape && hasAnthropicCacheFields) {
    // Anthropic input_tokens 仅含未命中缓存的新输入；必须累加 cache_read + cache_creation 作为总输入，避免计费阶段二次扣减
    const baseInput = toNonNegativeInt(rawUsage.input_tokens);
    if (baseInput !== null || cacheReadInputTokens !== null || cacheCreationInputTokens !== null) {
      actualInputTokens = (baseInput ?? 0) + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0);
    } else {
      actualInputTokens = null;
    }
  } else {
    const inputCand =
      rawUsage.prompt_tokens ??
      rawUsage.promptTokenCount ??
      rawUsage.input_tokens ??
      rawUsage.actualInputTokens ??
      null;
    actualInputTokens = toNonNegativeInt(inputCand);
  }

  const thoughtsTokens = toNonNegativeInt(rawUsage.thoughtsTokenCount);
  const hasNonGeminiOutput =
    (rawUsage.completion_tokens !== undefined && rawUsage.completion_tokens !== null) ||
    (rawUsage.output_tokens !== undefined && rawUsage.output_tokens !== null) ||
    (rawUsage.actualOutputTokens !== undefined && rawUsage.actualOutputTokens !== null);

  let actualOutputTokens;
  if (!hasNonGeminiOutput && thoughtsTokens !== null) {
    // Gemini candidatesTokenCount 不含思考 token（thoughtsTokenCount），按输出费率累加至输出计费
    const baseCandidates = toNonNegativeInt(rawUsage.candidatesTokenCount);
    actualOutputTokens = (baseCandidates ?? 0) + thoughtsTokens;
  } else {
    const outputCand =
      rawUsage.completion_tokens ??
      rawUsage.candidatesTokenCount ??
      rawUsage.output_tokens ??
      rawUsage.actualOutputTokens ??
      null;
    actualOutputTokens = toNonNegativeInt(outputCand);
  }

  const totalCand =
    rawUsage.total_tokens ??
    rawUsage.totalTokenCount ??
    rawUsage.actualTotalTokens ??
    null;

  const cachedCand =
    rawUsage.prompt_tokens_details?.cached_tokens ??
    rawUsage.input_tokens_details?.cached_tokens ??
    rawUsage.prompt_cache_hit_tokens ??
    rawUsage.cachedContentTokenCount ??
    rawUsage.cache_read_input_tokens ??
    rawUsage.cache_read_tokens ??
    rawUsage.cachedInputTokens ??
    null;

  const reasoningCand =
    rawUsage.completion_tokens_details?.reasoning_tokens ??
    rawUsage.thoughtsTokenCount ??
    rawUsage.thinking_tokens ??
    rawUsage.reasoningTokens ??
    null;

  const parsedTotal = toNonNegativeInt(totalCand);
  const cachedInputTokens = toNonNegativeInt(cachedCand);
  const reasoningTokens = toNonNegativeInt(reasoningCand);

  if (actualInputTokens === null && actualOutputTokens === null && parsedTotal === null) {
    return unavailable;
  }

  const actualTotalTokens =
    parsedTotal !== null
      ? parsedTotal
      : actualInputTokens !== null && actualOutputTokens !== null
      ? actualInputTokens + actualOutputTokens
      : null;

  return {
    usageSource: 'provider_authoritative',
    provider: String(provider || '').trim() || null,
    actualInputTokens,
    actualOutputTokens,
    actualTotalTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
  };
}

/**
 * 诚实计费模型单价查找：仅接受精确匹配或已登记的标准前缀，未知模型严格返回 null
 */
function lookupModelPricing(model, { provider = '', customPricingTable = null } = {}) {
  const providerKey = String(provider || '').trim().toLowerCase();
  if (SUBSCRIPTION_CLI_PROVIDERS.has(providerKey)) {
    return { pricingKnown: false, pricingKey: null, rate: null, reason: 'subscription_cli_no_token_billing' };
  }

  const rawModel = String(model || '').trim().toLowerCase();
  if (!rawModel) {
    return { pricingKnown: false, pricingKey: null, rate: null, reason: 'unknown_model' };
  }

  const table =
    customPricingTable && typeof customPricingTable === 'object'
      ? { ...MODEL_PRICING_USD_PER_1M, ...customPricingTable }
      : MODEL_PRICING_USD_PER_1M;

  // 1) Exact match
  if (Object.prototype.hasOwnProperty.call(table, rawModel) && isValidRate(table[rawModel])) {
    return { pricingKnown: true, pricingKey: rawModel, rate: table[rawModel], reason: null };
  }

  // 2) Provider-namespaced exact match (e.g. "deepseek-ai/deepseek-v3", "openai/gpt-4.1")
  const slashIdx = rawModel.indexOf('/');
  if (slashIdx > 0 && slashIdx < rawModel.length - 1) {
    const bare = rawModel.slice(slashIdx + 1);
    if (Object.prototype.hasOwnProperty.call(table, bare) && isValidRate(table[bare])) {
      return { pricingKnown: true, pricingKey: bare, rate: table[bare], reason: null };
    }
  }

  // 3) Strictly reject unknown models — NEVER wildcard-guess or return 0
  return { pricingKnown: false, pricingKey: null, rate: null, reason: 'unknown_model_pricing' };
}

function isValidRate(rate) {
  return Boolean(
    rate &&
      typeof rate === 'object' &&
      Number.isFinite(Number(rate.inputPer1M)) &&
      Number(rate.inputPer1M) >= 0 &&
      Number.isFinite(Number(rate.outputPer1M)) &&
      Number(rate.outputPer1M) >= 0
  );
}

/**
 * 仅在 (usageSource === 'provider_authoritative' && pricingKnown === true) 且输入输出 token 齐备时计算 costUsd；
 * 其余任何情形严格返回 costUsd: null（绝不填 0 或估算值）。
 */
function calculateAuthoritativeCost(normalizedUsage, { provider = '', model = '', customPricingTable = null } = {}) {
  const pricing = lookupModelPricing(model, { provider, customPricingTable });
  if (!pricing.pricingKnown || !pricing.rate) {
    return {
      pricingKnown: false,
      pricingKey: null,
      costUsd: null,
      costUnavailableReason: pricing.reason || 'unknown_model_pricing',
    };
  }

  if (
    !normalizedUsage ||
    normalizedUsage.usageSource !== 'provider_authoritative' ||
    normalizedUsage.actualInputTokens === null ||
    normalizedUsage.actualOutputTokens === null
  ) {
    return {
      pricingKnown: true,
      pricingKey: pricing.pricingKey,
      costUsd: null,
      costUnavailableReason: 'authoritative_usage_unavailable',
    };
  }

  const rate = pricing.rate;
  const cachedIn =
    normalizedUsage.cachedInputTokens !== null
      ? Math.min(normalizedUsage.cachedInputTokens, normalizedUsage.actualInputTokens)
      : 0;
  const remainingIn = Math.max(0, normalizedUsage.actualInputTokens - cachedIn);
  const hasExplicitCacheCreateRate =
    Number.isFinite(Number(rate.cacheCreationInputPer1M)) && Number(rate.cacheCreationInputPer1M) >= 0;
  const cacheCreateIn =
    hasExplicitCacheCreateRate &&
    normalizedUsage.cacheCreationInputTokens !== null &&
    normalizedUsage.cacheCreationInputTokens !== undefined
      ? Math.min(normalizedUsage.cacheCreationInputTokens, remainingIn)
      : 0;
  const uncachedIn = Math.max(0, remainingIn - cacheCreateIn);
  const cachedRate =
    Number.isFinite(Number(rate.cachedInputPer1M)) && Number(rate.cachedInputPer1M) >= 0
      ? Number(rate.cachedInputPer1M)
      : Number(rate.inputPer1M);
  const cacheCreateRate = hasExplicitCacheCreateRate ? Number(rate.cacheCreationInputPer1M) : Number(rate.inputPer1M);

  const rawCost =
    (uncachedIn * Number(rate.inputPer1M) +
      cachedIn * cachedRate +
      cacheCreateIn * cacheCreateRate +
      normalizedUsage.actualOutputTokens * Number(rate.outputPer1M)) /
    1_000_000;

  return {
    pricingKnown: true,
    pricingKey: pricing.pricingKey,
    costUsd: Number(rawCost.toFixed(8)),
    costUnavailableReason: null,
  };
}

function getDefaultRootNoCreate() {
  if (process.env.SRW_DATA_DIR) {
    return path.resolve(process.env.SRW_DATA_DIR);
  }
  const parentRoot = path.resolve(APP_ROOT, '..');
  if (hasThreeLibraries(parentRoot)) {
    return parentRoot;
  }
  return path.join(APP_ROOT, 'data');
}

/**
 * 纯只读解析工作区隔离的 JSONL 账本路径（绝不创建任何目录或文件！）
 */
function resolveAiUsageLedgerPathReadOnly(options = {}) {
  if (typeof options.ledgerPath === 'string' && options.ledgerPath.trim()) {
    return path.resolve(options.ledgerPath.trim());
  }

  const baseDir =
    typeof options.stateDir === 'string' && options.stateDir.trim()
      ? path.resolve(options.stateDir.trim())
      : process.env.SRW_STATE_DIR
      ? path.resolve(process.env.SRW_STATE_DIR)
      : resolveStateDirNoCreate();

  const rawWs = typeof options.workspaceId === 'string' && options.workspaceId.trim()
    ? options.workspaceId.trim()
    : getActiveProjectRootReadOnly();
  const targetResolved = path.resolve(rawWs);
  const defRoot = path.resolve(getDefaultRootNoCreate());

  if (targetResolved.toLowerCase() === defRoot.toLowerCase()) {
    return path.join(baseDir, LEDGER_FILENAME);
  }

  const subWsRoot = path.resolve(baseDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portablePath = path.join(baseDir, `ws-sub-${portableHash}-${LEDGER_FILENAME}`);
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyPath = path.join(baseDir, `ws-${legacyHash}-${LEDGER_FILENAME}`);
    if (fs.existsSync(portablePath) || !fs.existsSync(legacyPath)) {
      return portablePath;
    }
    return legacyPath;
  }

  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(baseDir, `ws-${hash}-${LEDGER_FILENAME}`);
}

/**
 * 构造单次底层 LLM 调用账本记录（按 callId 唯一标识，重试不覆盖前序尝试）
 */
function buildAiUsageRecord(input = {}) {
  const provider = String(input.provider || '').trim() || 'unknown';
  const model = String(input.model || '').trim() || '';
  const callId = String(input.callId || '').trim() || generateCallId();
  const traceId = String(input.traceId || '').trim() || generateTraceId();
  const attemptNo = Math.max(1, Math.trunc(Number(input.attemptNo) || 1));
  const nodeName = String(input.nodeName || 'invoke_model').trim() || 'invoke_model';

  const estimatedInputTokens = toNonNegativeInt(input.estimatedInputTokens);
  const normalizedUsage =
    input.normalizedUsage && typeof input.normalizedUsage === 'object' && input.normalizedUsage.usageSource
      ? input.normalizedUsage
      : normalizeProviderUsage(input.rawUsage ?? input.usage ?? null, { provider });

  const costInfo = calculateAuthoritativeCost(normalizedUsage, {
    provider,
    model,
    customPricingTable: input.customPricingTable || null,
  });

  const finishedAt = input.finishedAt || new Date().toISOString();
  const latencyMs = toNonNegativeInt(input.latencyMs) ?? 0;
  const startedAt =
    input.startedAt ||
    new Date(Math.max(0, Date.parse(finishedAt) - latencyMs)).toISOString();

  const workspaceId =
    typeof input.workspaceId === 'string' && input.workspaceId.trim()
      ? path.resolve(input.workspaceId.trim())
      : path.resolve(getActiveProjectRootReadOnly());

  return {
    schemaVersion: 1,
    callId,
    traceId,
    attemptNo,
    nodeName,
    provider,
    model,
    status: String(input.status || 'ok').trim(),
    errorCode: input.errorCode ? String(input.errorCode).trim() : null,
    errorMessage: input.errorMessage ? String(input.errorMessage).trim().slice(0, 240) : null,
    startedAt,
    finishedAt,
    latencyMs,
    // Pre-request heuristic meter (context budget only — NEVER billed)
    estimatedInputTokens,
    heuristicMethod: estimatedInputTokens !== null ? (input.heuristicMethod || HEURISTIC_METHOD_VERSION) : null,
    // Post-request authoritative provider usage
    usageSource: normalizedUsage.usageSource,
    actualInputTokens: normalizedUsage.actualInputTokens,
    actualOutputTokens: normalizedUsage.actualOutputTokens,
    actualTotalTokens: normalizedUsage.actualTotalTokens,
    cachedInputTokens: normalizedUsage.cachedInputTokens,
    reasoningTokens: normalizedUsage.reasoningTokens,
    // Honest billing (strictly null on unknown model / rate / unavailable usage)
    pricingKnown: costInfo.pricingKnown,
    pricingKey: costInfo.pricingKey,
    costUsd: costInfo.costUsd,
    costUnavailableReason: costInfo.costUnavailableReason,
    finishReason: input.finishReason ?? null,
    stopReason: input.stopReason ?? null,
    outputTruncated: Boolean(input.outputTruncated),
    workspaceId,
  };
}

function captureActiveWorkspaceId() {
  return path.resolve(getActiveProjectRootReadOnly());
}

function sleepSync(ms) {
  const wait = Math.max(1, Math.trunc(Number(ms) || 1));
  Atomics.wait(SLEEP_ARR, 0, 0, wait);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function withLedgerAppendLock(ledgerPath, fn, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const lockPath = `${ledgerPath}.lock`;
  const lockToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || LOCK_TIMEOUT_MS);
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const lfd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(lfd, JSON.stringify({ pid: process.pid, token: lockToken, ts: Date.now() }) + '\n', null, 'utf8');
      } finally {
        fs.closeSync(lfd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST' && err?.code !== 'EACCES' && err?.code !== 'EPERM') {
        throw err;
      }
      // Recover stale lock left behind by a crashed writer using atomic rename so a live replacement is never unlinked
      try {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs >= staleMs) {
          let ownerPid = null;
          try {
            const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            ownerPid = Number.isInteger(meta?.pid) ? meta.pid : null;
          } catch {
            // unreadable stale lock
          }
          if (!ownerPid || !isPidAlive(ownerPid)) {
            const staleTmp = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
            try {
              fs.renameSync(lockPath, staleTmp);
              fs.unlinkSync(staleTmp);
              continue;
            } catch {
              try { fs.unlinkSync(staleTmp); } catch {}
            }
          }
        }
      } catch {
        // lock released concurrently
      }
      if (Date.now() >= deadline) {
        throw new Error(`ai-usage-ledger lock timeout (${lockPath})`);
      }
      attempt += 1;
      sleepSync(Math.min(25, 3 + attempt * 2));
    }
  }

  try {
    return fn();
  } finally {
    try {
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (meta?.token === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore if already removed
    }
  }
}

/**
 * 跨进程互斥锁 + 仅追加（O_APPEND + fsync）写入单条 JSONL 记录：
 * - 绝不做整文件读改写覆盖，彻底避免双进程并发写丢记录；
 * - 已有账本含损坏行或读取异常时绝不按空账本覆写销毁历史。
 */
function recordAiUsageEntry(input = {}, options = {}) {
  const resolvedWs =
    typeof options.workspaceId === 'string' && options.workspaceId.trim()
      ? path.resolve(options.workspaceId.trim())
      : typeof input.workspaceId === 'string' && input.workspaceId.trim()
      ? path.resolve(input.workspaceId.trim())
      : captureActiveWorkspaceId();

  const record = buildAiUsageRecord({
    ...input,
    workspaceId: resolvedWs,
  });
  const ledgerPath = resolveAiUsageLedgerPathReadOnly({
    ledgerPath: options.ledgerPath || input.ledgerPath,
    stateDir: options.stateDir || input.stateDir,
    workspaceId: resolvedWs,
  });

  const dir = path.dirname(ledgerPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  withLedgerAppendLock(ledgerPath, () => {
    let needsLeadingNewline = false;
    try {
      const st = fs.statSync(ledgerPath);
      if (st.size > 0) {
        const rfd = fs.openSync(ledgerPath, 'r');
        try {
          const tailBuf = Buffer.alloc(1);
          const bytesRead = fs.readSync(rfd, tailBuf, 0, 1, st.size - 1);
          if (bytesRead === 1 && tailBuf[0] !== 0x0a) {
            needsLeadingNewline = true;
          }
        } finally {
          fs.closeSync(rfd);
        }
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // File exists but tail byte could not be read -> defensively start on a fresh line without overwriting!
        needsLeadingNewline = true;
      }
    }

    const lineBuf = Buffer.from(`${needsLeadingNewline ? '\n' : ''}${JSON.stringify(record)}\n`, 'utf8');
    const afd = fs.openSync(ledgerPath, 'a');
    try {
      fs.writeSync(afd, lineBuf, 0, lineBuf.length);
      fs.fsyncSync(afd);
    } finally {
      fs.closeSync(afd);
    }
  });

  return { ok: true, record, ledgerPath };
}

/**
 * 纯只读读取账本记录（绝不建目录、绝不建文件；遇损坏行安全跳过且绝不破坏原文件）
 */
function readAiUsageRecords(options = {}) {
  const ledgerPath = resolveAiUsageLedgerPathReadOnly(options);
  if (!fs.existsSync(ledgerPath)) {
    return { exists: false, ledgerPath, records: [], corruptLineCount: 0 };
  }

  let raw = '';
  try {
    raw = fs.readFileSync(ledgerPath, 'utf8');
  } catch {
    return { exists: true, ledgerPath, records: [], corruptLineCount: 0, readError: true };
  }

  const records = [];
  let corruptLineCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && parsed.callId) {
        records.push(parsed);
      } else {
        corruptLineCount += 1;
      }
    } catch {
      corruptLineCount += 1;
    }
  }

  return { exists: true, ledgerPath, records, corruptLineCount };
}

function filterRecords(records, options = {}) {
  let filtered = records;
  if (options.sinceIso) {
    const sinceMs = Date.parse(options.sinceIso);
    if (Number.isFinite(sinceMs)) {
      filtered = filtered.filter((r) => Date.parse(r.finishedAt || r.startedAt || '') >= sinceMs);
    }
  }
  if (options.untilIso) {
    const untilMs = Date.parse(options.untilIso);
    if (Number.isFinite(untilMs)) {
      filtered = filtered.filter((r) => Date.parse(r.finishedAt || r.startedAt || '') <= untilMs);
    }
  }
  if (options.provider) {
    const p = String(options.provider).trim().toLowerCase();
    filtered = filtered.filter((r) => String(r.provider || '').toLowerCase() === p);
  }
  if (options.nodeName) {
    const n = String(options.nodeName).trim().toLowerCase();
    filtered = filtered.filter((r) => String(r.nodeName || '').toLowerCase() === n);
  }
  if (options.traceId) {
    const t = String(options.traceId).trim();
    filtered = filtered.filter((r) => String(r.traceId || '') === t);
  }
  return filtered;
}

/**
 * 纯只读聚合 LLM Token / 成本 / 耗时账本摘要（严格分离启发式估算与权威账单）
 */
function getAiUsageLedgerSummary(options = {}) {
  const { exists, ledgerPath, records } = readAiUsageRecords(options);
  const filtered = filterRecords(records, options);

  let authoritativeCalls = 0;
  let unavailableUsageCalls = 0;
  let succeededCalls = 0;
  let failedCalls = 0;
  let truncatedCalls = 0;
  let retryCalls = 0;
  let totalEstimatedInputTokens = 0;
  let totalActualInputTokens = 0;
  let totalActualOutputTokens = 0;
  let totalActualTotalTokens = 0;
  let totalLatencyMs = 0;
  let knownCostUsd = 0;
  let pricedCalls = 0;
  let unknownPricingCalls = 0;
  let unbilledAuthoritativeCalls = 0;

  const traceIds = new Set();
  const byProviderMap = new Map();
  const byModelMap = new Map();
  const byNodeMap = new Map();

  const ensureBucket = (map, key) => {
    if (!map.has(key)) {
      map.set(key, {
        key,
        calls: 0,
        succeededCalls: 0,
        failedCalls: 0,
        retryCalls: 0,
        estimatedInputTokens: 0,
        actualInputTokens: 0,
        actualOutputTokens: 0,
        actualTotalTokens: 0,
        authoritativeCalls: 0,
        pricedCalls: 0,
        unknownPricingCalls: 0,
        knownCostUsd: 0,
        hasUnknownCost: false,
        totalLatencyMs: 0,
      });
    }
    return map.get(key);
  };

  for (const r of filtered) {
    if (r.traceId) traceIds.add(r.traceId);
    const isOk = r.status === 'ok';
    const isTruncated = r.status === 'truncated' || Boolean(r.outputTruncated);
    const isRetry = Number(r.attemptNo || 1) > 1;
    if (isOk) succeededCalls += 1;
    else failedCalls += 1;
    if (isTruncated) truncatedCalls += 1;
    if (isRetry) retryCalls += 1;

    const estIn = toNonNegativeInt(r.estimatedInputTokens) || 0;
    totalEstimatedInputTokens += estIn;

    const lat = toNonNegativeInt(r.latencyMs) || 0;
    totalLatencyMs += lat;

    const isAuth = r.usageSource === 'provider_authoritative';
    const actIn = isAuth ? (toNonNegativeInt(r.actualInputTokens) || 0) : 0;
    const actOut = isAuth ? (toNonNegativeInt(r.actualOutputTokens) || 0) : 0;
    const actTot = isAuth
      ? (toNonNegativeInt(r.actualTotalTokens) ?? (actIn + actOut))
      : 0;

    if (isAuth) {
      authoritativeCalls += 1;
      totalActualInputTokens += actIn;
      totalActualOutputTokens += actOut;
      totalActualTotalTokens += actTot;
    } else {
      unavailableUsageCalls += 1;
    }

    const hasKnownCost = r.costUsd !== null && r.costUsd !== undefined && Number.isFinite(Number(r.costUsd));
    if (hasKnownCost) {
      knownCostUsd += Number(r.costUsd);
      pricedCalls += 1;
    } else {
      if (!r.pricingKnown) unknownPricingCalls += 1;
      if (isAuth) unbilledAuthoritativeCalls += 1;
    }

    const buckets = [
      ensureBucket(byProviderMap, r.provider || 'unknown'),
      ensureBucket(byModelMap, r.model || 'unknown'),
      ensureBucket(byNodeMap, r.nodeName || 'invoke_model'),
    ];
    for (const b of buckets) {
      b.calls += 1;
      if (isOk) b.succeededCalls += 1;
      else b.failedCalls += 1;
      if (isRetry) b.retryCalls += 1;
      b.estimatedInputTokens += estIn;
      b.totalLatencyMs += lat;
      if (isAuth) {
        b.authoritativeCalls += 1;
        b.actualInputTokens += actIn;
        b.actualOutputTokens += actOut;
        b.actualTotalTokens += actTot;
      }
      if (hasKnownCost) {
        b.pricedCalls += 1;
        b.knownCostUsd = Number((b.knownCostUsd + Number(r.costUsd)).toFixed(8));
      } else {
        b.hasUnknownCost = true;
        if (!r.pricingKnown) b.unknownPricingCalls += 1;
      }
    }
  }

  const finalizeBuckets = (map) =>
    [...map.values()]
      .map((b) => ({
        ...b,
        avgLatencyMs: b.calls > 0 ? Number((b.totalLatencyMs / b.calls).toFixed(2)) : null,
        // Honest total: null if NO calls in bucket had known pricing; otherwise exact sum of known costs + explicit flag
        knownCostUsd: b.pricedCalls > 0 ? Number(b.knownCostUsd.toFixed(8)) : null,
        costComplete: b.calls > 0 && !b.hasUnknownCost,
      }))
      .sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));

  const totalCalls = filtered.length;
  const recentLimit = Math.max(1, Math.min(200, Number(options.recentLimit) || 30));
  const recentCalls = filtered.slice(-recentLimit).reverse();

  return {
    ok: true,
    available: exists,
    ledgerPath,
    totalCalls,
    uniqueTraces: traceIds.size,
    succeededCalls,
    failedCalls,
    truncatedCalls,
    retryCalls,
    avgLatencyMs: totalCalls > 0 ? Number((totalLatencyMs / totalCalls).toFixed(2)) : null,
    totalLatencyMs,
    // Dual-meter strictly separated:
    heuristicEstimate: {
      totalEstimatedInputTokens,
      billingEligible: false,
      note: '启发式估算仅用于上下文预算参考，绝不计入权威用量或费用账单',
    },
    authoritativeUsage: {
      authoritativeCalls,
      unavailableUsageCalls,
      totalActualInputTokens,
      totalActualOutputTokens,
      totalActualTotalTokens,
    },
    billing: {
      // Strictly null when no priced calls exist (never fabricate 0 for unknown rates)
      knownCostUsd: pricedCalls > 0 ? Number(knownCostUsd.toFixed(8)) : null,
      pricedCalls,
      unknownPricingCalls,
      unbilledAuthoritativeCalls,
      costComplete: totalCalls > 0 && pricedCalls === totalCalls,
    },
    byProvider: finalizeBuckets(byProviderMap),
    byModel: finalizeBuckets(byModelMap),
    byNode: finalizeBuckets(byNodeMap),
    recentCalls,
  };
}

/**
 * 纯只读查询单次 Trace 时间线（按调用序号与时间还原全部节点与重试记录）
 */
function getTraceTimeline(traceId, options = {}) {
  const cleanTraceId = String(traceId || '').trim();
  const { exists, ledgerPath, records } = readAiUsageRecords(options);
  if (!cleanTraceId) {
    return {
      ok: false,
      available: exists,
      traceId: '',
      error: '缺少 traceId',
      calls: [],
      summary: null,
    };
  }

  const matched = records
    .filter((r) => String(r.traceId || '') === cleanTraceId)
    .sort((a, b) => {
      const ta = Date.parse(a.startedAt || a.finishedAt || '') || 0;
      const tb = Date.parse(b.startedAt || b.finishedAt || '') || 0;
      if (ta !== tb) return ta - tb;
      return Number(a.attemptNo || 1) - Number(b.attemptNo || 1);
    });

  let totalActualInputTokens = 0;
  let totalActualOutputTokens = 0;
  let totalActualTotalTokens = 0;
  let totalEstimatedInputTokens = 0;
  let totalLatencyMs = 0;
  let knownCostUsd = 0;
  let pricedCalls = 0;
  let unknownPricingCalls = 0;
  let retries = 0;
  let failedCalls = 0;

  for (const r of matched) {
    totalEstimatedInputTokens += toNonNegativeInt(r.estimatedInputTokens) || 0;
    totalLatencyMs += toNonNegativeInt(r.latencyMs) || 0;
    if (Number(r.attemptNo || 1) > 1) retries += 1;
    if (r.status !== 'ok') failedCalls += 1;
    if (r.usageSource === 'provider_authoritative') {
      const aIn = toNonNegativeInt(r.actualInputTokens) || 0;
      const aOut = toNonNegativeInt(r.actualOutputTokens) || 0;
      totalActualInputTokens += aIn;
      totalActualOutputTokens += aOut;
      totalActualTotalTokens += toNonNegativeInt(r.actualTotalTokens) ?? (aIn + aOut);
    }
    if (r.costUsd !== null && r.costUsd !== undefined && Number.isFinite(Number(r.costUsd))) {
      knownCostUsd += Number(r.costUsd);
      pricedCalls += 1;
    } else if (!r.pricingKnown) {
      unknownPricingCalls += 1;
    }
  }

  const firstStartMs = matched.length > 0 ? Date.parse(matched[0].startedAt || matched[0].finishedAt || '') : NaN;
  const lastEndMs =
    matched.length > 0
      ? Math.max(...matched.map((r) => Date.parse(r.finishedAt || r.startedAt || '') || 0))
      : NaN;
  const wallClockMs =
    Number.isFinite(firstStartMs) && Number.isFinite(lastEndMs) && lastEndMs >= firstStartMs
      ? lastEndMs - firstStartMs
      : totalLatencyMs;

  return {
    ok: true,
    available: exists,
    found: matched.length > 0,
    ledgerPath,
    traceId: cleanTraceId,
    calls: matched,
    summary: {
      totalCalls: matched.length,
      retries,
      failedCalls,
      totalLatencyMs,
      wallClockMs,
      totalEstimatedInputTokens,
      totalActualInputTokens,
      totalActualOutputTokens,
      totalActualTotalTokens,
      knownCostUsd: pricedCalls > 0 ? Number(knownCostUsd.toFixed(8)) : null,
      pricedCalls,
      unknownPricingCalls,
      costComplete: matched.length > 0 && pricedCalls === matched.length,
    },
  };
}

module.exports = {
  LEDGER_FILENAME,
  HEURISTIC_METHOD_VERSION,
  MODEL_PRICING_USD_PER_1M,
  HeuristicTokenMeter,
  generateCallId,
  generateTraceId,
  normalizeProviderUsage,
  lookupModelPricing,
  calculateAuthoritativeCost,
  captureActiveWorkspaceId,
  resolveAiUsageLedgerPathReadOnly,
  buildAiUsageRecord,
  recordAiUsageEntry,
  readAiUsageRecords,
  getAiUsageLedgerSummary,
  getTraceTimeline,
};
