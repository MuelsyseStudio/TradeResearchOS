'use strict';

/**
 * In-Process HLG Pipeline Bridge for 三库工作台
 *
 * Directly requires `HLG工作台/src/{pipeline,llm-gateway,db,kb-v2-bridge}.cjs` in-process
 * using Node's native `node:sqlite` (zero external port 4721 dependency).
 *
 * Security & Correctness Guarantees (Round 2 Hardening):
 * - P0-1: ZERO `process.env` mutation! Per-call private credentials & AbortSignal are attached via
 *   `llm-gateway.cjs` WeakMap (`attachRuntimeContext`) so concurrent multi-provider jobs never leak keys.
 * - P0-2: `importHlgHandoff` defaults to `allowFilePath = false` (rejects local file path reads from HTTP API,
 *   enforces <= 10 MiB JSON payload cap, and NEVER echoes raw input/file content on JSON parse errors).
 * - P1-3: Pre-decode Base64 syntax & byte-length validation BEFORE `Buffer.from(..., 'base64')`.
 * - P1-4: Configurable PDF `maxPages` (default 120) with honest `parsedPages` / `totalPages` / `truncatedPages` metadata.
 * - P1-5: Full multi-batch Handoff descriptor tracking (`batches: [{ batchId, taskFile, stage, itemCount, imported }]`)
 *   preventing premature stage advancement until all sub-batches of a stage are imported.
 * - P1-6: `markHlgStagingCommitted` verifies staging items exist, requires non-empty `committedKbIds` or `backupId`/`receipt`,
 *   performs idempotent transitions (`skippedAlreadyCommitted`), and `translateHlgBundleToModalResult` omits already-committed items by default.
 * - P1-7: Full cancellation propagation (`isCancelled` + `AbortSignal`) across stage boundaries and into `llm-gateway.cjs`.
 * - P2-1: Card-scoped `hlgRationale.evidenceRefs` derived strictly from each card's linked edges/propositions (no whole-doc dump).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PATHS } = require('./app-paths.cjs');
const { loadRawConfig, sanitizeCliCommand } = require('./ai-config.cjs');
const { parseFrontmatter } = require('./kb/kb-yaml.cjs');
const { extractBodySection } = require('./kb/kb-sqlite.cjs');
const {
  getVisionStatus,
  extractPdfVisualPagesWithVision,
} = require('./report-vision-extractor.cjs');

const { HLG_ROOT, resolveHlgRoot } = require('./hlg-root.cjs');

const WORKBENCH_APP_DIR = path.resolve(__dirname, '..');
const realpathNative = fs.realpathSync.native || fs.realpathSync;

function sameRawOrRealPath(a, b) {
  return process.platform === 'win32' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;
}

function canonicalPathKey(p) {
  const abs = path.resolve(String(p || ''));
  let resolved = abs;
  try {
    resolved = realpathNative(abs);
  } catch {
    const parent = path.dirname(abs);
    const base = path.basename(abs);
    if (parent && base && parent !== abs) {
      try {
        resolved = path.join(realpathNative(parent), base);
      } catch {
        // target parent may not exist yet
      }
    }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePathKey(a, b) {
  return canonicalPathKey(a) === canonicalPathKey(b);
}

function isDirectUnredirectedChildDir(parentRealDir, childPath, expectedChildName) {
  const stat = fs.lstatSync(childPath, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  let realChild;
  try {
    realChild = realpathNative(childPath);
  } catch {
    return false;
  }
  return sameRawOrRealPath(realChild, path.join(parentRealDir, expectedChildName));
}

/**
 * Verifies that `resolvedAppDir` is actually a production `三库工作台` tree paired with its own
 * direct, unredirected sibling `../HLG工作台` (rejecting temp checkouts reusing the folder name,
 * sibling NTFS junctions/symlinks pointing to production HLG, external `SRW_HLG_DIR`, or `SRW_TEST_HLG_DIR`).
 */
function isPairedProductionMainTree(resolvedAppDir, env = process.env) {
  if (path.basename(resolvedAppDir) !== '三库工作台') return false;
  if (String(env?.SRW_TEST_HLG_DIR || '').trim()) return false;
  const parentDir = path.dirname(resolvedAppDir);
  const siblingHlgDir = path.resolve(parentDir, 'HLG工作台');
  const parentStat = fs.lstatSync(parentDir, { throwIfNoEntry: false });
  if (!parentStat || !parentStat.isDirectory() || parentStat.isSymbolicLink()) return false;
  let realParent;
  try {
    realParent = realpathNative(parentDir);
  } catch {
    return false;
  }
  if (!isDirectUnredirectedChildDir(realParent, resolvedAppDir, '三库工作台')) return false;
  if (!isDirectUnredirectedChildDir(realParent, siblingHlgDir, 'HLG工作台')) return false;
  const effectiveHlgRoot = resolveHlgRoot(env, path.join(resolvedAppDir, 'server'));
  if (!effectiveHlgRoot) return false;
  if (samePathKey(effectiveHlgRoot, path.join(resolvedAppDir, 'hlg-core'))) {
    return isDirectUnredirectedChildDir(realpathNative(resolvedAppDir), effectiveHlgRoot, 'hlg-core');
  }
  if (!isDirectUnredirectedChildDir(realParent, effectiveHlgRoot, 'HLG工作台')) return false;
  try {
    const effParentReal = realpathNative(path.dirname(effectiveHlgRoot));
    if (!sameRawOrRealPath(effParentReal, realParent) || path.basename(effectiveHlgRoot) !== 'HLG工作台') {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Resolves the HLG workspace data directory for explicit callers and isolated dev/preview/probe instances.
 * - Explicit `dataDir` argument or `SRW_HLG_DATA_DIR` always isolates to that directory.
 * - When `SRW_STATE_DIR` and/or `SRW_DATA_DIR` is set: inspects BOTH variables; only a paired production
 *   main tree (`isPairedProductionMainTree`) outside probe mode where EVERY configured dir equals
 *   `<main>/data` falls back to `null` (`HLG_ROOT/data`). Any custom/mixed dir isolates to `<chosen>/hlg-data`.
 * - When NEITHER `SRW_STATE_DIR` nor `SRW_DATA_DIR` is set:
 *   - Probe mode (`SRW_PROBE_MODE=1`) fails closed (throws) instead of falling back to shared `HLG_ROOT/data`.
 *   - Non-production trees (dev worktrees, temp checkouts, or checkouts pointing to external `SRW_HLG_DIR`)
 *     isolate to `<appDir>/data/hlg-data` so they never write into shared `HLG工作台/data`.
 *   - Only a paired production main tree returns `null` to use its own sibling `HLG_ROOT/data`.
 */
function resolveHlgDataDir(dataDir, env = process.env, appDir = WORKBENCH_APP_DIR) {
  const explicitArg = String(dataDir || '').trim();
  if (explicitArg) return path.resolve(explicitArg);
  const explicitHlgDataDir = String(env?.SRW_HLG_DATA_DIR || '').trim();
  if (explicitHlgDataDir) return path.resolve(explicitHlgDataDir);

  const resolvedAppDir = path.resolve(appDir || WORKBENCH_APP_DIR);
  const isProdMainTree = isPairedProductionMainTree(resolvedAppDir, env);
  // When the controlled kernel ships in the paired source tree, its *data* remains in the legacy sibling.
  const pairedDataDir = isProdMainTree && samePathKey(resolveHlgRoot(env, path.join(resolvedAppDir, 'server')), path.join(resolvedAppDir, 'hlg-core'))
    ? path.resolve(resolvedAppDir, '..', 'HLG工作台', 'data') : null;
  const isProbeMode = String(env?.SRW_PROBE_MODE || '').trim() === '1';
  const rawStateDir = String(env?.SRW_STATE_DIR || '').trim();
  const rawDataDir = String(env?.SRW_DATA_DIR || '').trim();

  if (rawStateDir || rawDataDir) {
    const prodDefaultData = path.join(resolvedAppDir, 'data');
    const stateIsCustom = Boolean(rawStateDir) && !samePathKey(rawStateDir, prodDefaultData);
    const dataIsCustom = Boolean(rawDataDir) && !samePathKey(rawDataDir, prodDefaultData);
    if (isProdMainTree && !isProbeMode && !stateIsCustom && !dataIsCustom) {
      return pairedDataDir;
    }
    const chosenBase = stateIsCustom ? rawStateDir : dataIsCustom ? rawDataDir : rawStateDir || rawDataDir;
    return path.join(path.resolve(chosenBase), 'hlg-data');
  }

  if (isProbeMode) {
    throw new Error('探针模式（SRW_PROBE_MODE=1）必须设置 SRW_STATE_DIR、SRW_DATA_DIR 或 SRW_HLG_DATA_DIR，拒绝回退共享 HLG 数据目录。');
  }
  if (!isProdMainTree) {
    return path.join(resolvedAppDir, 'data', 'hlg-data');
  }
  return pairedDataDir;
}

function resolveHlgUploadsDir(dataDir, env = process.env, appDir = WORKBENCH_APP_DIR) {
  const effectiveDataDir = resolveHlgDataDir(dataDir, env, appDir);
  if (effectiveDataDir) return path.join(effectiveDataDir, 'uploads');
  const resolvedAppDir = path.resolve(appDir || WORKBENCH_APP_DIR);
  const effectiveHlgRoot = resolveHlgRoot(env, path.join(resolvedAppDir, 'server'));
  return effectiveHlgRoot ? path.join(effectiveHlgRoot, 'data', 'uploads') : '';
}
const WORKBENCH_KB_SRC_DIR = path.resolve(__dirname, 'kb');
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_HANDOFF_JSON_BYTES = 10 * 1024 * 1024;
const DEFAULT_HLG_MAX_PAGES = 120;
const MAX_HLG_MAX_PAGES = 600;
const ALLOWED_UPLOAD_EXTS = new Set(['.pdf', '.docx', '.pptx', '.md', '.txt', '.jsonl', '.html', '.htm']);
const HLG_NATIVE_INGEST_EXTS = new Set(['.pdf', '.docx', '.pptx', '.md', '.txt', '.jsonl']);

const SUBSYSTEM_TO_SYSTEM_LABEL = {
  S1_fundamental_valuation: '产业研究与基本面估值',
  S2_macro_allocation: '宏观策略与大类配置',
  S3_price_action_micro: '价格行为与趋势微结构',
  S4_hotmoney_sentiment: '短线情绪与游资博弈',
  S5_options_volatility: '期权与波动率衍生品',
  cross_cutting_meta: '跨子系统元框架',
};

let _hlgModules = null;
let _hlgLoadError = null;

function loadHlgModules() {
  if (_hlgModules) return _hlgModules;
  if (_hlgLoadError) return null;
  if (!HLG_ROOT) {
    _hlgLoadError = '未配置受信任的 HLG 根目录（请使用标准布局或显式设置 SRW_HLG_DIR）';
    return null;
  }
  try {
    const pipeline = require(path.join(HLG_ROOT, 'src', 'pipeline.cjs'));
    const gateway = require(path.join(HLG_ROOT, 'src', 'llm-gateway.cjs'));
    const dbMod = require(path.join(HLG_ROOT, 'src', 'db.cjs'));
    const kbBridge = require(path.join(HLG_ROOT, 'src', 'kb-v2-bridge.cjs'));
    _hlgModules = { pipeline, gateway, dbMod, kbBridge };
    return _hlgModules;
  } catch (err) {
    _hlgLoadError = err.message || String(err);
    return null;
  }
}

function requireHlgModules() {
  const mods = loadHlgModules();
  if (!mods) {
    const safeErr = _hlgLoadError ? String(_hlgLoadError).replace(/HLG工作台/g, '本地深度解析内核') : '模块加载失败';
    throw new Error(`本地深度解析内核不可用：${safeErr}`);
  }
  return mods;
}

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj || {}));
}

function normalizeWorkbenchProviderId(rawProvider) {
  const p = String(rawProvider || '').trim().toLowerCase();
  if (!p) return '';
  if (p === 'kimi') return 'moonshot';
  if (p === 'glm') return 'zhipu';
  return p;
}

function resolveHlgRuntimeMapping(rawAiCfg, providerOverride) {
  const requested = normalizeWorkbenchProviderId(providerOverride || rawAiCfg?.provider || 'deepseek');

  if (requested === 'codex_cli') {
    const c = rawAiCfg?.codex_cli || {};
    return {
      sourceProvider: 'codex_cli',
      hlgProvider: 'codex_cli',
      model: String(c.model || '').trim(),
      providerPatch: {
        command: sanitizeCliCommand(c.command, 'codex'),
        model: String(c.model || '').trim(),
        reasoningEffort: String(c.reasoningEffort || 'medium').trim() || 'medium',
        timeoutMs: 240000,
      },
      apiKey: '',
      childEnv: {},
    };
  }

  if (requested === 'gemini_cli' || requested === 'gemini_api_cli') {
    const g = rawAiCfg?.gemini_cli || {};
    const fallbackGeminiKey = String(rawAiCfg?.gemini?.apiKey || '').trim();
    return {
      sourceProvider: 'gemini_cli',
      hlgProvider: 'gemini_api_cli',
      model: String(g.model || '').trim(),
      providerPatch: {
        command: g.command && /gemini-api/i.test(String(g.command)) ? String(g.command).trim() : 'gemini-api',
        ...(g.model ? { defaultModel: String(g.model).trim() } : {}),
        timeoutMs: 180000,
      },
      apiKey: fallbackGeminiKey,
      childEnv: fallbackGeminiKey ? { GEMINI_API_KEY: fallbackGeminiKey } : {},
    };
  }

  if (requested === 'gemini' || requested === 'gemini_api') {
    const g = rawAiCfg?.gemini || {};
    const apiKey = String(g.apiKey || '').trim();
    return {
      sourceProvider: 'gemini',
      hlgProvider: 'gemini_api',
      model: String(g.model || '').trim(),
      providerPatch: {
        baseUrl: String(g.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),
        apiVersion: 'v1',
        apiKeyEnv: 'GEMINI_API_KEY',
        ...(g.model ? { defaultModel: String(g.model).trim() } : {}),
        timeoutMs: 180000,
      },
      apiKey,
      childEnv: {},
    };
  }

  if (requested === 'anthropic') {
    // The deep-parse gateway (HLG) ships separately and has no Anthropic adapter yet. Stop with a clear
    // message instead of quietly running the job on DeepSeek with a different key and bill.
    throw Object.assign(
      new Error(
        '本地深度解析内核暂不支持 Anthropic Claude，请为此步骤选择其他 AI 引擎。 / The deep document pipeline does not support the Anthropic Claude API yet. Pick another AI provider for this step.'
      ),
      { statusCode: 400, code: 'HLG_PROVIDER_UNSUPPORTED' }
    );
  }

  // OpenAI-compatible providers: deepseek, qwen, moonshot (kimi), zhipu (glm), openai, custom
  const compatKey = ['deepseek', 'qwen', 'moonshot', 'zhipu', 'openai', 'custom'].includes(requested)
    ? requested
    : 'deepseek';
  const c = rawAiCfg?.[compatKey] || {};
  const apiKey = String(c.apiKey || '').trim();

  return {
    sourceProvider: compatKey,
    hlgProvider: 'openai_compat',
    model: String(c.model || '').trim(),
    providerPatch: {
      baseUrlEnv: '', // prevent HLG .env OPENAI_COMPAT_BASE_URL from shadowing active provider baseUrl
      baseUrl: String(c.baseUrl || '').replace(/\/+$/, ''),
      apiKeyEnv: 'OPENAI_COMPAT_API_KEY',
      defaultModel: String(c.model || 'qwen-plus').trim(),
      timeoutMs: 180000,
    },
    apiKey,
    childEnv: {},
  };
}

/**
 * Maps 三库工作台 active `ai-config.local.json` into an HLG `llm-gateway` config override.
 * - P0-1: NEVER mutates `process.env` and NEVER puts raw API keys into enumerable config properties;
 *   attaches per-call private credentials & optional AbortSignal inside `llm-gateway.cjs`'s private WeakMap.
 * - Binds `kbV2Dir` to `kbDir || PATHS.kbDir` and wires `三库工作台/server/kb/*` modules.
 * - Preserves HLG budget fuse & `llm_receipts` cache.
 */
function buildHlgRuntimeConfig({ providerOverride, mode, kbDir, dataDir, rawAiConfigOverride, signal } = {}) {
  const { gateway } = requireHlgModules();
  const baseCfg = cloneJson(gateway.loadConfig(HLG_ROOT));
  const rawAiCfg = rawAiConfigOverride || loadRawConfig();

  const resolvedKbDir = path.resolve(kbDir || PATHS.kbDir || baseCfg.kbV2Dir);
  const resolvedMode = mode === 'api' || mode === 'handoff' ? mode : baseCfg?.llm?.mode || baseCfg?.defaultMode || 'api';

  const mapping = resolveHlgRuntimeMapping(rawAiCfg, providerOverride);

  const nextLlm = cloneJson(baseCfg.llm || {});
  nextLlm.mode = resolvedMode;
  nextLlm.defaultProvider = mapping.hlgProvider;
  nextLlm.providers = nextLlm.providers || {};
  nextLlm.providers[mapping.hlgProvider] = {
    ...(nextLlm.providers[mapping.hlgProvider] || {}),
    ...mapping.providerPatch,
  };

  // Route every HLG stage to the mapped provider/model while preserving stage temperatures & budget fuse
  const existingRouting = nextLlm.stageRouting || {};
  const stageNames = [
    'prefilter',
    'propositionize',
    'extract_hlg',
    'verify_conflicts',
    'transfer_analogy',
    'synthesize',
  ];
  const nextRouting = { ...existingRouting };
  const effectiveModel =
    mapping.model ||
    (mapping.hlgProvider === 'codex_cli'
      ? ''
      : nextLlm.providers[mapping.hlgProvider]?.defaultModel || '');

  for (const st of stageNames) {
    const prev = existingRouting[st] || {};
    nextRouting[st] = {
      ...prev,
      provider: mapping.hlgProvider,
      ...(effectiveModel ? { model: effectiveModel } : { model: '' }),
    };
  }
  nextLlm.stageRouting = nextRouting;

  const uploadsDir = resolveHlgUploadsDir(dataDir);
  const existingRoots = Array.isArray(baseCfg.allowedIngestRoots) ? [...baseCfg.allowedIngestRoots] : [];
  const normalizeRootKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (uploadsDir && !existingRoots.some((r) => normalizeRootKey(r) === normalizeRootKey(uploadsDir))) {
    existingRoots.push(uploadsDir);
  }

  const runtimeConfig = {
    ...baseCfg,
    defaultMode: resolvedMode,
    kbV2Dir: resolvedKbDir,
    kbYamlPath: path.join(WORKBENCH_KB_SRC_DIR, 'kb-yaml.cjs'),
    kbTaxonomyPath: path.join(WORKBENCH_KB_SRC_DIR, 'kb-taxonomy.cjs'),
    kbSqlitePath: path.join(WORKBENCH_KB_SRC_DIR, 'kb-sqlite.cjs'),
    allowedIngestRoots: existingRoots,
    llm: nextLlm,
    bridgeMeta: {
      sourceProvider: mapping.sourceProvider,
      hlgProvider: mapping.hlgProvider,
      model: effectiveModel || (mapping.hlgProvider === 'codex_cli' ? 'codex-default' : ''),
      hasRuntimeApiKey: Boolean(mapping.apiKey),
    },
  };

  // Attach private per-call credentials + optional AbortSignal via gateway's private WeakMap (zero process.env mutation!)
  const hasCreds = Boolean(mapping.apiKey) || Object.keys(mapping.childEnv || {}).length > 0;
  if (typeof gateway.attachRuntimeContext === 'function') {
    gateway.attachRuntimeContext(runtimeConfig, {
      ...(hasCreds
        ? {
            credentials: {
              providers: {
                [mapping.hlgProvider]: {
                  ...(mapping.apiKey ? { apiKey: mapping.apiKey } : {}),
                  ...(Object.keys(mapping.childEnv || {}).length > 0 ? { env: mapping.childEnv } : {}),
                },
              },
            },
          }
        : {}),
      ...(signal ? { signal } : {}),
    });
  }

  return runtimeConfig;
}

function sanitizeUploadFileName(rawName, fallbackExt = '.md') {
  const base = path.basename(String(rawName || 'document').trim() || 'document');
  let ext = path.extname(base).toLowerCase();
  const stemRaw = ext ? base.slice(0, -ext.length) : base;
  if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
    ext = fallbackExt;
  }
  const stemClean = stemRaw
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 72) || 'upload';
  return { stem: stemClean, ext };
}

/**
 * Validates Base64 syntax & estimates decoded byte length BEFORE Buffer allocation (P1-3).
 */
function validateBase64BeforeDecode(rawBase64, maxBytes = MAX_UPLOAD_BYTES) {
  const stripped = String(rawBase64 || '').replace(/^data:[^;]+;base64,/i, '');
  const compact = stripped.replace(/[\r\n\t ]+/g, '');
  if (!compact) {
    throw new Error('上传文件内容为空，无法保存到深度解析上传区。');
  }
  // Quick character length upper bound before regex scan on huge payloads
  const maxEncodedChars = Math.ceil(maxBytes / 3) * 4 + 4;
  if (compact.length > maxEncodedChars) {
    const estMb = ((compact.length * 3) / 4 / (1024 * 1024)).toFixed(1);
    throw new Error(`上传文件超过 25MB 上限（预计 ${estMb} MB，解码前已拦截）。`);
  }
  if (compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error('上传文件 Base64 编码格式无效，拒绝解码。');
  }
  const padCount = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((compact.length * 3) / 4) - padCount;
  if (estimatedBytes <= 0) {
    throw new Error('上传文件内容为空，无法保存到深度解析上传区。');
  }
  if (estimatedBytes > maxBytes) {
    throw new Error(`上传文件超过 25MB 上限（当前 ${(estimatedBytes / (1024 * 1024)).toFixed(1)} MB）。`);
  }
  return { compact, estimatedBytes };
}

/**
 * Persists uploaded raw binary (`.pdf`/`.docx`/`.pptx`/`.md`/`.txt`) or synthesized `.md`
 * from pasted/voice text into `HLG工作台/data/uploads/` (inside `allowedIngestRoots`).
 */
function persistUploadForHlg({ fileName, base64, sourceText, targetDir } = {}) {
  const explicitTarget = String(targetDir || '').trim();
  const effectiveTarget = explicitTarget || resolveHlgUploadsDir();
  if (!effectiveTarget) {
    throw new Error('未配置受信任的上传目录（请设置 SRW_HLG_DIR 或 targetDir）。');
  }
  const uploadsRoot = path.resolve(effectiveTarget);
  fs.mkdirSync(uploadsRoot, { recursive: true });

  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);

  if (base64 && typeof base64 === 'string' && base64.trim()) {
    // P1-3: Validate Base64 length & format BEFORE Buffer.from()
    const { compact } = validateBase64BeforeDecode(base64, MAX_UPLOAD_BYTES);
    const buf = Buffer.from(compact, 'base64');
    if (buf.length === 0) {
      throw new Error('上传文件内容为空，无法保存到深度解析上传区。');
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw new Error(`上传文件超过 25MB 上限（当前 ${(buf.length / (1024 * 1024)).toFixed(1)} MB）。`);
    }

    const { stem, ext } = sanitizeUploadFileName(fileName || 'upload.pdf', '.md');
    // If file is .html/.htm, HLG ingest natively handles .md/.txt/.pdf/.docx/.pptx/.jsonl;
    // keep raw file if native, else convert to .md if sourceText provided.
    if (!HLG_NATIVE_INGEST_EXTS.has(ext) && sourceText && String(sourceText).trim().length >= 20) {
      return persistUploadForHlg({
        fileName: `${stem}.md`,
        sourceText,
        targetDir: uploadsRoot,
      });
    }

    const hash8 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
    const savedName = `${stamp}_${hash8}_${stem}${ext}`;
    const fullPath = path.join(uploadsRoot, savedName);
    const rel = path.relative(uploadsRoot, fullPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('安全拦截：上传文件路径越界。');
    }
    fs.writeFileSync(fullPath, buf);
    return {
      ok: true,
      filePath: fullPath,
      fileName: savedName,
      originalName: String(fileName || savedName),
      ext,
      sizeBytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      mode: 'binary',
    };
  }

  const text = String(sourceText || '').trim();
  if (text.length < 20) {
    throw new Error('待转化内容过短（至少 20 字），请上传文档或粘贴正文。');
  }

  const titleLabel = String(fileName || '粘贴文献').replace(/\.[^.]+$/, '').trim() || '粘贴文献';
  const mdBody = /^#\s+/.test(text) ? `${text}\n` : `# ${titleLabel}\n\n${text}\n`;
  const buf = Buffer.from(mdBody, 'utf8');
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error(`输入文本超过 25MB 上限（当前 ${(buf.length / (1024 * 1024)).toFixed(1)} MB）。`);
  }

  const { stem } = sanitizeUploadFileName(fileName || 'paste.md', '.md');
  const hash8 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const savedName = `${stamp}_${hash8}_${stem}.md`;
  const fullPath = path.join(uploadsRoot, savedName);
  fs.writeFileSync(fullPath, buf);

  return {
    ok: true,
    filePath: fullPath,
    fileName: savedName,
    originalName: String(fileName || `${stem}.md`),
    ext: '.md',
    sizeBytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    mode: 'markdown',
  };
}

function readTaskPreview(taskFile) {
  if (!taskFile || !fs.existsSync(taskFile)) return null;
  try {
    const raw = fs.readFileSync(taskFile, 'utf8');
    const pkt = JSON.parse(raw);
    return {
      fileName: path.basename(taskFile),
      taskFile,
      sizeBytes: Buffer.byteLength(raw, 'utf8'),
      sourceId: pkt.sourceId || '',
      domainId: pkt.domainId || '',
      stage: pkt.stage || '',
      batchId: pkt.batchId || '',
      subBatchIndex: pkt.subBatchIndex || 1,
      subBatchTotal: pkt.subBatchTotal || 1,
      graphHash: pkt.graph_hash || pkt.contextMeta?.graph_hash || '',
      createdAt: pkt.createdAt || '',
      importCommand: pkt.importCommand || '',
      systemPromptPreview: String(pkt.systemPrompt || '').slice(0, 800),
      userPromptPreview: String(pkt.userPrompt || '').slice(0, 1400),
      responseSchema: pkt.responseSchema || null,
      fullPacketJson: raw.length <= 320 * 1024 ? raw : '',
    };
  } catch {
    return null;
  }
}

function scopedIds(rows, key, tokens, source, chapter) {
  const ids = new Set();
  for (const raw of tokens || []) {
    const matches = rows.filter(row => {
      const full = row[key];
      const local = stripPropScope(source, full);
      if (chapter && !local.startsWith(chapter + '::')) return false;
      return raw === full || raw === local || raw === local.split('::').at(-1);
    });
    if (matches.length === 1) ids.add(matches[0][key]);
  }
  return ids;
}

function stripPropScope(sourceId, propId) {
  const s = String(propId || '').trim();
  if (sourceId && s.startsWith(`${sourceId}::`)) return s.slice(sourceId.length + 2);
  return s;
}

/**
 * P2-1: Derives per-card `hlgRationale` & `evidenceRefs` STRICTLY from this staging card's
 * own linked HLG edges, endpoint nodes, and card-cited propositions (never dumping the whole document).
 */
function buildRationaleForItem(item, fm, body, bundle) {
  const sourceId = String(item?.source_id || bundle?.source?.source_id || '');
  const artifactKind = String(item?.artifact_kind || '').toLowerCase();
  const itemMeta = item?.metadata || {};

  const verifiedEdges = (bundle?.edges || []).filter((e) => e.verification_status === 'verified');
  const allNodes = bundle?.nodes || [];
  const passingProps = (bundle?.propositions || []).filter((p) => p.passed_filter === 1 || p.passed_filter === true);

  // 1. Identify matching card draft (carries exact per-card edge_ids & node_ids)
  const drafts = Array.isArray(bundle?.source?.meta?.card_drafts) ? bundle.source.meta.card_drafts : [];
  const kindDrafts = drafts.filter((d) => String(d?.artifact_kind || '').toLowerCase() === artifactKind);
  const cardTitle = String(fm?.title || item?.title || '').trim();
  const matchedDraft = itemMeta.draft ||
    kindDrafts.find(d => String(d.title || '').trim() === cardTitle) ||
    (kindDrafts.length === 1 ? kindDrafts[0] : null);
  const refs = itemMeta.scope?.edgeIds || matchedDraft?.edge_ids || [];
  const chapter = matchedDraft?._chapter_batch_key;
  const edgeIds = scopedIds(bundle.edges, 'edge_id', refs, sourceId, chapter);
  const scopedEdges = verifiedEdges.filter(e => edgeIds.has(e.edge_id));
  const primaryEdge = scopedEdges[0];
  const mechanism = String(primaryEdge?.mechanism || '').trim();
  const preconditions = String(primaryEdge?.preconditions || '').trim();
  const invalidationTrigger = String(primaryEdge?.invalidation_trigger || '').trim();
  const scopedNodeIds = new Set(scopedEdges.flatMap(e => [e.from_node_id, e.to_node_id]));

  // 4. Collect strictly card-scoped prop_ids from scoped nodes + card's own main body (excluding shared HLG trace appendix)
  const scopedPropTokens = new Set((itemMeta.claims || []).map(c => c.id));
  for (const n of allNodes) {
    if (!scopedNodeIds.has(n.node_id)) continue;
    for (const pid of Array.isArray(n.prop_ids) ? n.prop_ids : []) {
      const s = String(pid || '').trim();
      if (s) scopedPropTokens.add(s);
    }
  }

  // Only scan card body backticks as a fallback when linked HLG edges/nodes yielded zero prop_ids
  if (scopedPropTokens.size === 0) {
    const bodyBeforeSharedTrace = String(body || '').split(/^## HLG 结构与血缘溯源\b/m)[0] || '';
    for (const m of bodyBeforeSharedTrace.matchAll(/`([^`\n]{2,120})`/g)) {
      const tok = String(m[1] || '').trim();
      if (tok) scopedPropTokens.add(tok);
    }
  }

  const propByAnyToken = new Map();
  for (const p of passingProps) {
    const full = String(p.prop_id || '').trim();
    if (!full) continue;
    const local = stripPropScope(sourceId, full);
    const tail = local.includes('::') ? local.slice(local.lastIndexOf('::') + 2) : local;
    propByAnyToken.set(full, p);
    if (local) propByAnyToken.set(local, p);
    if (tail && tail !== local) propByAnyToken.set(tail, propByAnyToken.has(tail) ? null : p);
  }

  const evidenceRefs = [];
  for (const e of scopedEdges.slice(0, 6)) {
    const span = String(e.provenance_span || '').trim();
    if (span) evidenceRefs.push(span);
  }

  const addedPropIds = new Set();
  for (const tok of scopedPropTokens) {
    const p = propByAnyToken.get(tok);
    if (!p || addedPropIds.has(p.prop_id)) continue;
    addedPropIds.add(p.prop_id);
    const labelId = stripPropScope(sourceId, p.prop_id);
    evidenceRefs.push(`${labelId}: ${String(p.statement || '').slice(0, 80)}`);
    if (addedPropIds.size >= 6) break;
  }

  return {
    mechanism,
    preconditions,
    invalidationTrigger,
    evidenceRefs: [...new Set(evidenceRefs)].slice(0, 8),
  };
}

const { candidateRelations } = require('./kb/kb-relations.cjs');

function formatRelationIds(relations, prefix) {
  if (!Array.isArray(relations)) return '';
  return [
    ...new Set(
      relations
        .filter(r => r?.type === (prefix === 'M' ? 'uses_method' : 'related_to'))
        .map((r) => String(r?.target || ''))
        .filter((t) => t.startsWith(`${prefix}:`))
        .map((t) => t.slice(prefix.length + 1))
    ),
  ].join(', ');
}

const { normalizeCandidateFields, explicitGrade } = require('./kb/kb-candidate.cjs');

function fromHlg(item, fm, bundle, meta) {
  const source = bundle.source;
  const m = source.meta || {};
  const d = item.metadata?.draft || {};
  const hints = normalizeCandidateFields(d);
  const { sourceSha256, sourceVersion, acquiredAt, coverage } = m;
  const rawGrade = item.metadata?.evidenceGrade ?? fm.primary_grade;
  return {
    ...normalizeCandidateFields(fm),
    ...candidateRelations(fm),
    ...normalizeCandidateFields({
      topics: hints.topics, tickers: hints.tickers, chainNodes: hints.chainNodes,
      validUntil: hints.validUntil, nextCheckDate: hints.nextCheckDate,
      reviewMode: hints.reviewMode, reviewReason: hints.reviewReason,
      eventDate: meta.eventDate || hints.eventDate || m.eventDate || fm.event_date,
      publishedAt: meta.publishedAt || meta.publishDate || source.published_at || hints.publishedAt || hints.publishDate,
      sourceSha256, sourceVersion, acquiredAt: acquiredAt || source.created_at,
      sourceName: meta.sourceName || m.fileName || path.basename(source.file_path || '') || source.title,
      coverage, claims: item.metadata?.claims,
      suggestedGrade: explicitGrade(rawGrade) || 'unknown',
    }),
    support: item.metadata?.support || 'needs_review',
    ...(item.metadata?.versionChange ? { versionChange: item.metadata.versionChange } : {}),
  };
}

function stagingItemToMethodologyCard(item, fm, body, bundle, meta, preAuditWarnings) {
  const itemMeta = item.metadata || {};
  const rationale = buildRationaleForItem(item, fm, body, bundle);

  const subsystemKey = fm?.subsystem || itemMeta.subsystem || 'S1_fundamental_valuation';
  const systemLabel =
    String(fm?.legacy_meta?.system || SUBSYSTEM_TO_SYSTEM_LABEL[subsystemKey] || '产业研究').trim();

  const tickers = Array.isArray(fm?.tickers)
    ? fm.tickers.map((t) => (typeof t === 'string' ? t : t?.code)).filter(Boolean)
    : [];

  return {
    system: systemLabel,
    topic: String(fm?.title || item.title || '未命名方法论候选').trim(),
    batchNote: String(meta?.batchNote || fm?.legacy_meta?.batch_tag || '深度解析转化批次').trim(),
    newSectionTitle: '',
    coreThesis: extractBodySection(body, /^## 核心论断/) || String(fm?.title || item.title || '').trim(),
    logicChain: extractBodySection(body, /^## 逻辑链条/) || rationale.mechanism || '见深度解析推理链',
    applicableConditions: extractBodySection(body, /^## 适用条件/) || rationale.preconditions || '待补充适用条件',
    invalidationSignals:
      extractBodySection(body, /^## 失效信号/) || rationale.invalidationTrigger || '待补充可观测失效信号',
    historicalCases: extractBodySection(body, /^## 历史案例/) || '文献未给出具体实盘案例，待实盘验证',
    credibility: String(fm?.legacy_credibility?.score ?? ''),
    source: String(fm?.sources_raw || extractBodySection(body, /^## 来源/) || meta?.sourceName || '').trim(),
    domains: Array.isArray(fm?.domains) ? fm.domains : [],
    regimes: Array.isArray(fm?.regimes) ? fm.regimes : [],
    chainNodes: Array.isArray(fm?.chain_nodes) ? fm.chain_nodes : [],
    tickers,
    subsystem: subsystemKey,
    marketRegime: fm?.market_regime || itemMeta.market_regime || '',
    timeframe: fm?.timeframe || itemMeta.timeframe || '',
    aShareAdaptation: fm?.a_share_adaptation || itemMeta.a_share_adaptation || '',
    playbookRefs: Array.isArray(fm?.playbook_refs) ? fm.playbook_refs : [],
    ...fromHlg(item, fm, bundle, meta),
    hlgStagingId: item.staging_id,
    hlgSourceId: item.source_id,
    hlgConcernTags: Array.isArray(item.concern_tags) ? item.concern_tags : [],
    hlgAuditWarnings: preAuditWarnings,
    hlgRationale: rationale,
  };
}

function stagingItemToCognitionCard(item, fm, body, bundle, meta, preAuditWarnings) {
  const itemMeta = item.metadata || {};
  const rationale = buildRationaleForItem(item, fm, body, bundle);

  const tickers = Array.isArray(fm?.tickers)
    ? fm.tickers.map((t) => (typeof t === 'string' ? t : t?.code)).filter(Boolean)
    : [];

  return {
    title: String(fm?.title || item.title || '未命名认知候选').trim(),
    categoryTag: String(SUBSYSTEM_TO_SYSTEM_LABEL[fm?.subsystem] || fm?.subsystem || '深度解析提炼').trim(),
    batchName: String(meta?.batchNote || fm?.legacy_meta?.original_batch || '深度解析转化批次').trim(),
    newBatchTitle: '',
    facts: extractBodySection(body, /^## 事实与要点/) || '',
    nonFactClaims: extractBodySection(body, /^## 预测与观点/) || '',
    source: String(fm?.sources_raw || extractBodySection(body, /^## 来源/) || meta?.sourceName || '').trim(),
    evidenceLevel: String(fm?.legacy_grade || '').trim() || explicitGrade(fm?.primary_grade),
    industryImplications: extractBodySection(body, /^## 产业含义/) || rationale.mechanism || '',
    aShareMapping: extractBodySection(body, /^## A股映射/) || (tickers.length ? tickers.join('、') : '待人工补充标的映射'),
    confidence: String(fm?.confidence_raw || '').trim(),
    invalidationConditions:
      extractBodySection(body, /^## 失效与更新条件/) || rationale.invalidationTrigger || '',
    relatedMethodIds: formatRelationIds(fm?.relations, 'M'),
    relatedCognitionIds: formatRelationIds(fm?.relations, 'C'),
    topics: Array.isArray(fm?.topics) ? fm.topics : [],
    chainNodes: Array.isArray(fm?.chain_nodes) ? fm.chain_nodes : [],
    tickers,
    subsystem: fm?.subsystem || itemMeta.subsystem || '',
    marketRegime: fm?.market_regime || itemMeta.market_regime || '',
    timeframe: fm?.timeframe || itemMeta.timeframe || '',
    ...fromHlg(item, fm, bundle, meta),
    hlgStagingId: item.staging_id,
    hlgSourceId: item.source_id,
    hlgConcernTags: Array.isArray(item.concern_tags) ? item.concern_tags : [],
    hlgAuditWarnings: preAuditWarnings,
    hlgRationale: rationale,
  };
}

function stagingItemToConflictCard(item, fm, body) {
  const itemMeta = item.metadata || {};
  return {
    title: String(fm?.title || item.title || '深度解析检出逻辑冲突').trim(),
    sides: extractBodySection(body, /^## 冲突双方/) || '新材料观点 vs 既有知识库框架',
    conflictPoint: extractBodySection(body, /^## 冲突点/) || '核心因果前提存在张力',
    resolution: extractBodySection(body, /^## 折中思路/) || '按适用前提与高频观测指标分流',
    hlgStagingId: item.staging_id,
    hlgSourceId: item.source_id,
    relatedKbIds: Array.isArray(itemMeta.relatedKbIds) ? itemMeta.relatedKbIds : [],
    ...candidateRelations(fm),
  };
}

function buildPdfMetaFromSourceMeta(sourceMeta, effectiveMaxPages = DEFAULT_HLG_MAX_PAGES) {
  const m = sourceMeta && typeof sourceMeta === 'object' ? sourceMeta : {};
  const totalPages = Number(m.pageCount || 0);
  if (!Number.isFinite(totalPages) || totalPages <= 0) return null;
  const parsedPages = Math.min(totalPages, Math.max(0, Number(m.extractedPages ?? m.parsedPages) || 0));
  const truncatedPages = Math.max(0, totalPages - parsedPages);
  const visionPages = Array.isArray(m.visionPages) ? m.visionPages : [];
  const pages = Array.isArray(m.pages) ? m.pages : [];
  const lowText = Array.isArray(m.scannedWarningPages) ? m.scannedWarningPages : [];
  const pendingPages = [...new Set([...lowText, ...pages.filter(p => p.graphics || p.tables || p.graphics === null).map(p => p.page)])];
  return {
    pages, pendingPages, lowTextWithoutVision: lowText.filter(p => !visionPages.includes(p)),
    effectiveTextPages: pages.length ? pages.filter(p => !p.lowText).length : null,
    totalPages,
    parsedPages,
    truncatedPages,
    truncated: truncatedPages > 0,
    maxPages: effectiveMaxPages,
    tablesDetected: Number(m.tablesDetected || 0),
    scannedWarningPages: Array.isArray(m.scannedWarningPages) ? m.scannedWarningPages : [],
    extractor: String(m.extractor || ''),
    visionPages,
    visionPagesCount: Number(m.visionPagesCount ?? visionPages.length),
  };
}

/**
 * Translates compiled HLG staging cards, verified edges (Rationale τ), and conflicts
 * into `AiIngestionModal`-compatible candidate structure.
 * P1-6: By default (`includeCommitted = false`), already-committed staging items are omitted
 * from fresh candidate arrays and reported in `hlgMeta.committedStagingIds`.
 */
function translateHlgBundleToModalResult({
  sourceId,
  targetLibrary = 'cognition',
  dataDir,
  meta = {},
  preAuditWarnings = [],
  includeCommitted = false,
  pdfMeta = null,
} = {}) {
  const { dbMod } = requireHlgModules();
  const effectiveDataDir = resolveHlgDataDir(dataDir);
  const resolvedDataDir = dbMod.resolveDataDir(effectiveDataDir || undefined);
  const { db } = dbMod.openWorkspaceDb(resolvedDataDir);

  try {
    const bundle = dbMod.loadSourceBundle(db, sourceId);
    if (!bundle) {
      throw new Error(`深度解析源数据包不存在 (not found): ${sourceId}`);
    }

    const allStagingRows = db
      .prepare('SELECT * FROM staging_items WHERE source_id = ? ORDER BY created_at DESC')
      .all(sourceId)
      .map((row) => ({
        ...row,
        concern_tags: dbMod.safeJsonParse(row.concern_tags_json, []),
        kb_conflicts: dbMod.safeJsonParse(row.kb_conflicts_json, []),
        metadata: dbMod.safeJsonParse(row.metadata_json, {}),
      }));

    const committedStagingRows = allStagingRows.filter((r) => r.review_status === 'committed');
    const run = bundle.source.meta?.compileRunId;
    const stagingRows = allStagingRows.filter(r => (
      (r.review_status === 'pending' && (!run || r.metadata.compileRunId === run)) ||
      (includeCommitted && r.review_status === 'committed')
    ));

    const effectivePdfMeta = pdfMeta || buildPdfMetaFromSourceMeta(bundle.source?.meta);
    const pdfWarnings =
      effectivePdfMeta && effectivePdfMeta.truncated
        ? [
            `PDF 共 ${effectivePdfMeta.totalPages} 页，本次仅解析前 ${effectivePdfMeta.parsedPages} 页，剩余 ${effectivePdfMeta.truncatedPages} 页未提取（可提高页数上限后重新解析）。`,
          ]
        : [];

    if (effectivePdfMeta?.pendingPages?.length) {
      pdfWarnings.push('PDF 低文字量、图表或疑似空白页待人工核对（含已补视觉页）' + effectivePdfMeta.pendingPages.join('、'));
    }
    if (bundle.source.meta?.lowTextWarning) pdfWarnings.push(bundle.source.meta.lowTextWarning);
    const coverage = bundle.source.meta?.coverage;
    if (coverage?.omitted?.length) pdfWarnings.push('切片达到上限，尚未处理的原文区间 ' + JSON.stringify(coverage.omitted));
    const auditWarnings = [
      ...new Set([
        ...(Array.isArray(preAuditWarnings) ? preAuditWarnings : []),
        ...(Array.isArray(bundle.source?.audit?.warnings) ? bundle.source.audit.warnings : []),
        ...pdfWarnings,
      ]),
    ];

    const nodeMap = new Map((bundle.nodes || []).map((n) => [n.node_id, n]));
    const verifiedEdges = (bundle.edges || []).filter((e) => e.verification_status === 'verified');
    const flaggedEdges = (bundle.edges || []).filter((e) => e.verification_status === 'flagged');

    const rationaleSummary = [...verifiedEdges, ...flaggedEdges].slice(0, 20).map((e) => ({
      edgeId: e.edge_id,
      relationType: e.relation_type,
      fromLabel: nodeMap.get(e.from_node_id)?.label || e.from_node_id,
      toLabel: nodeMap.get(e.to_node_id)?.label || e.to_node_id,
      mechanism: e.mechanism || '',
      preconditions: e.preconditions || '',
      invalidationTrigger: e.invalidation_trigger || '',
      verificationStatus: e.verification_status,
      concernTags: Array.isArray(e.concern_tags) ? e.concern_tags : [],
    }));

    const methodCards = [];
    const cogCards = [];
    const conflicts = [];
    const warnings = [...auditWarnings];
    const { versionDiff, claimIndex = [] } = bundle.source.meta || {};
    for (const change of versionDiff?.changed || []) {
      warnings.push('版本对照 · ' + change.title + '：' + change.reason +
        '。旧状态 ' + (change.previousStatus || '未定位') + '，新增 ' + change.added.length + ' 条，移除 ' + change.removed.length + ' 条。');
    }
    const counters = claimIndex.filter(p => p.type === 'counterevidence');
    for (const p of claimIndex.filter(c=>c.ambiguous)) warnings.push('同一引文有多个位置，须人工确认 · ' + p.id);
    for (const c of counters) warnings.push('反证待核 · ' + c.id + ' ' + c.statement);
    for (const p of claimIndex.filter(c => c.type === 'forecast' && (c.forecast?.missingTerms ?? true))) {
      warnings.push('预测主体或期限待核 · ' + p.id + ' ' + p.statement);
    }

    for (const item of stagingRows) {
      let mdText = '';
      if (item.markdown_path && fs.existsSync(item.markdown_path)) {
        mdText = fs.readFileSync(item.markdown_path, 'utf8');
      }
      const parsed = mdText ? parseFrontmatter(mdText) : { frontmatter: {}, body: '' };
      const kind = String(item.artifact_kind || '').toLowerCase();

      if (kind === 'methodology') {
        methodCards.push(stagingItemToMethodologyCard(item, parsed.frontmatter, parsed.body, bundle, meta, auditWarnings));
      } else if (kind === 'cognition') {
        cogCards.push(stagingItemToCognitionCard(item, parsed.frontmatter, parsed.body, bundle, meta, auditWarnings));
      } else if (kind === 'conflict') {
        conflicts.push(stagingItemToConflictCard(item, parsed.frontmatter, parsed.body));
      }
    }

    let newCards = [];
    let otherLibraryCards = [];
    if (targetLibrary === 'methodology') {
      newCards = methodCards;
      otherLibraryCards = cogCards;
      if (newCards.length === 0 && cogCards.length > 0) {
        warnings.push(
          `深度解析预筛将该材料主类型判定为行业前沿认知（产出 ${cogCards.length} 张认知卡），未单独产出方法论新卡；可在认知库入口直接导入或切换目标库。`
        );
      }
    } else if (targetLibrary === 'cognition') {
      newCards = cogCards;
      otherLibraryCards = methodCards;
      if (newCards.length === 0 && methodCards.length > 0) {
        warnings.push(
          `深度解析预筛将该材料主类型判定为方法论框架（产出 ${methodCards.length} 张方法论卡），未单独产出认知新卡；可在方法论库入口导入。`
        );
      }
    } else {
      newCards = [...cogCards, ...methodCards];
    }

    const discarded = (bundle.propositions || [])
      .filter((p) => p.passed_filter === 0 || p.passed_filter === false)
      .slice(0, 30)
      .map((p) => ({
        item: String(p.statement || '').slice(0, 140),
        reason: String(p.filter_reason || '深度解析原子命题过滤器过滤（无实质可证伪增量）'),
      }));

    if (bundle.source?.stage_status === 'rejected_prefilter') {
      const pfReason = bundle.source?.prefilter?.reason || '预筛未通过价值/信号密度阈值';
      discarded.unshift({
        item: bundle.source.title || sourceId,
        reason: `深度解析预筛拦截：${pfReason}`,
      });
    }

    const prefilter = bundle.source?.prefilter || {};
    const summaryParts = [
      `深度解析流水线完成（sourceId=${sourceId}）：`,
      `共抽取 ${bundle.propositions.length} 条原子命题、${bundle.nodes.length} 个层级节点（L1/L2/L3）、${bundle.edges.length} 条推理边（已核验 ${verifiedEdges.length} 条${flaggedEdges.length ? `，提示复核 ${flaggedEdges.length} 条` : ''}）`,
      `→ 待审方法论卡 ${methodCards.length} 张、认知卡 ${cogCards.length} 张、冲突卡 ${conflicts.length} 张${committedStagingRows.length ? `（已入库跳过 ${committedStagingRows.length} 张）` : ''}。`,
    ];
    if (effectivePdfMeta) {
      summaryParts.push(
        effectivePdfMeta.truncated
          ? `PDF 页数：已解析 ${effectivePdfMeta.parsedPages}/${effectivePdfMeta.totalPages} 页（剩余 ${effectivePdfMeta.truncatedPages} 页未提取）。`
          : `PDF 页数：已尝试提取 ${effectivePdfMeta.parsedPages}/${effectivePdfMeta.totalPages} 页。`
      );
      summaryParts.push('可用文字量达阈值 ' + (effectivePdfMeta.effectiveTextPages ?? '未知') +
        ' 页，低文字量未补视觉 ' + (effectivePdfMeta.lowTextWithoutVision?.length ?? '未知') +
        ' 页。页数不代表内容完整，图表数字须核对原页。');
      if (effectivePdfMeta.visionPagesCount > 0) {
        summaryParts.push(
          `已融入 ${effectivePdfMeta.visionPagesCount} 页视觉产业链/图表解析（第 ${(effectivePdfMeta.visionPages || []).join('、')} 页）。`
        );
      }
    }
    if (prefilter.reason) {
      summaryParts.push(`预筛评注：${prefilter.reason}`);
    }

    const modalResult = {
      summary: summaryParts.join(' '),
      newCards,
      amendments: [],
      conflicts,
      discarded,
      warnings: [...new Set(warnings)],
      hlgMeta: {
        sourceId,
        graphHash: bundle.source?.meta?.graph_hash || '',
        compileRunId: run, draftOutcomes: bundle.source.meta?.draftOutcomes || [],
        claimIndex, versionDiff, counters, coverage,
        stageStatus: bundle.source?.stage_status || 'unknown',
        preAuditWarnings: auditWarnings,
        auditFlags: Array.isArray(bundle.source?.audit?.flags) ? bundle.source.audit.flags : [],
        hlgNodesCount: (bundle.nodes || []).length,
        hlgEdgesCount: (bundle.edges || []).length,
        verifiedEdgesCount: verifiedEdges.length,
        flaggedEdgesCount: flaggedEdges.length,
        propositionsTotal: (bundle.propositions || []).length,
        propositionsKept: (bundle.propositions || []).filter((p) => p.passed_filter === 1 || p.passed_filter === true).length,
        stagingIds: stagingRows.map((s) => s.staging_id),
        committedStagingIds: committedStagingRows.map((s) => s.staging_id),
        committedCount: committedStagingRows.length,
        rationaleSummary,
        otherLibraryCardsCount: otherLibraryCards.length,
        ...(effectivePdfMeta ? { pdfMeta: effectivePdfMeta } : {}),
        byLibrary: {
          methodology: methodCards,
          cognition: cogCards,
        },
      },
    };
    modalResult.reviewSummary = require('./kb/kb-governance.cjs').summarizeImport(modalResult);
    return modalResult;
  } finally {
    db.close();
  }
}

/**
 * P1-5 helpers: Persist & inspect ALL exported Handoff batches for a source stage so multi-batch
 * stages (`propositionize`, `extract_hlg`) track per-batch import completion before advancing stages.
 */
function buildExportedBatchDescriptors(stageRes, importedBatchSet = new Set()) {
  const stage = String(stageRes?.stage || '');
  const rawBatches = Array.isArray(stageRes?.batches) && stageRes.batches.length > 0 ? stageRes.batches : null;

  if (rawBatches) {
    return rawBatches.map((b, idx) => {
      const batchId = String(b.batchId || `${stage}_b${idx + 1}`);
      const taskFile = String(b.taskFile || '');
      const itemCount = Number(b.propCount ?? b.chunkCount ?? b.itemCount ?? 1);
      return {
        batchId,
        taskFile,
        stage,
        itemCount,
        subBatchIndex: Number(b.subBatchIndex || idx + 1),
        subBatchTotal: Number(b.subBatchTotal || rawBatches.length),
        imported: importedBatchSet.has(batchId),
        taskPreview: readTaskPreview(taskFile),
      };
    });
  }

  const taskFiles = Array.isArray(stageRes?.taskFiles)
    ? stageRes.taskFiles.filter(Boolean)
    : stageRes?.taskFile
    ? [stageRes.taskFile]
    : [];

  return taskFiles.map((tf, idx) => {
    const preview = readTaskPreview(tf);
    const batchId = String(
      (idx === 0 ? stageRes?.batchId : '') || preview?.batchId || `${stage}_b${idx + 1}`
    );
    return {
      batchId,
      taskFile: tf,
      stage,
      itemCount: Number(preview?.subBatchTotal > 1 ? 1 : stageRes?.batchChunksCount || 1),
      subBatchIndex: Number(preview?.subBatchIndex || idx + 1),
      subBatchTotal: Number(preview?.subBatchTotal || taskFiles.length || 1),
      imported: importedBatchSet.has(batchId),
      taskPreview: preview,
    };
  });
}

function saveExportedStageBatches(db, dbMod, sourceId, stage, batchDescriptors) {
  if (!db || !sourceId || !stage || !Array.isArray(batchDescriptors) || batchDescriptors.length === 0) return;
  const row = db.prepare('SELECT meta_json FROM sources WHERE source_id = ?').get(sourceId);
  if (!row) return;
  const meta = dbMod.safeJsonParse(row.meta_json, {});
  const stageExports = { ...(meta.handoff_stage_exports || {}) };
  stageExports[stage] = batchDescriptors.map((b) => ({
    batchId: b.batchId,
    taskFile: b.taskFile,
    stage: b.stage,
    itemCount: b.itemCount,
    subBatchIndex: b.subBatchIndex,
    subBatchTotal: b.subBatchTotal,
  }));
  // Reset imported markers for this stage when re-exporting fresh packets for the stage
  const importedMap = { ...(meta.imported_handoff_batches || {}) };
  importedMap[stage] = {};
  const nextMeta = { ...meta, handoff_stage_exports: stageExports, imported_handoff_batches: importedMap };
  db.prepare('UPDATE sources SET meta_json = ?, updated_at = ? WHERE source_id = ?').run(
    JSON.stringify(nextMeta),
    dbMod.nowIso(),
    sourceId
  );
}

function recordBatchImportedAndListStageState(db, dbMod, sourceId, stage, importedBatchId) {
  const row = db.prepare('SELECT meta_json FROM sources WHERE source_id = ?').get(sourceId);
  const meta = dbMod.safeJsonParse(row?.meta_json, {});
  const stageExports = meta.handoff_stage_exports || {};
  const rawList = Array.isArray(stageExports[stage]) ? stageExports[stage] : [];

  const importedMap = { ...(meta.imported_handoff_batches || {}) };
  const stageImported = { ...(importedMap[stage] || {}) };
  if (importedBatchId) {
    stageImported[importedBatchId] = dbMod.nowIso();
  } else if (rawList.length === 1 && rawList[0].batchId) {
    stageImported[rawList[0].batchId] = dbMod.nowIso();
  }
  importedMap[stage] = stageImported;

  if (row) {
    const nextMeta = { ...meta, imported_handoff_batches: importedMap };
    db.prepare('UPDATE sources SET meta_json = ?, updated_at = ? WHERE source_id = ?').run(
      JSON.stringify(nextMeta),
      dbMod.nowIso(),
      sourceId
    );
  }

  const batches = rawList.map((b) => ({
    ...b,
    imported: Boolean(stageImported[b.batchId]),
    taskPreview: readTaskPreview(b.taskFile),
  }));
  const remaining = batches.filter((b) => !b.imported);
  return { batches, remaining };
}

function createCancelBridge({ isCancelled, signal } = {}) {
  const controller = new AbortController();
  let intervalId = null;

  const checkCancel = () => {
    if (signal?.aborted || controller.signal.aborted || (typeof isCancelled === 'function' && isCancelled())) {
      if (!controller.signal.aborted) controller.abort();
      const err = new Error('深度解析任务已被用户取消');
      err.code = 'CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
  };

  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  if (typeof isCancelled === 'function') {
    intervalId = setInterval(() => {
      try {
        if (isCancelled() && !controller.signal.aborted) {
          controller.abort();
        }
      } catch {
        // ignore poll error
      }
    }, 200);
    if (typeof intervalId.unref === 'function') intervalId.unref();
  }

  const dispose = () => {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
    try {
      signal?.removeEventListener?.('abort', onExternalAbort);
    } catch {
      // ignore
    }
  };

  return { signal: controller.signal, checkCancel, dispose };
}

/**
 * Orchestrates full HLG ingestion pipeline in-process (`api` or `handoff` mode).
 */
async function runHlgIngestionJob({
  targetLibrary = 'cognition',
  filePath,
  fileName,
  base64,
  sourceText,
  meta = {},
  mode = 'api',
  maxPages,
  visionPageSupplements = null,
  enablePdfVision = false,
  visionPages = null,
  maxVisionPages = 5,
  providerOverride,
  kbDir,
  dataDir,
  onProgress = () => {},
  isCancelled = () => false,
  signal = null,
} = {}) {
  const t0 = Date.now();
  const { pipeline, dbMod } = requireHlgModules();
  const execMode = mode === 'handoff' ? 'handoff' : 'api';
  const rawMaxPages = Number(maxPages ?? meta?.maxPages ?? DEFAULT_HLG_MAX_PAGES);
  const effectiveMaxPages =
    Number.isFinite(rawMaxPages) && rawMaxPages >= 1
      ? Math.min(MAX_HLG_MAX_PAGES, Math.floor(rawMaxPages))
      : DEFAULT_HLG_MAX_PAGES;

  const cancelBridge = createCancelBridge({ isCancelled, signal });
  const { checkCancel } = cancelBridge;

  try {
    checkCancel();
    onProgress({ stage: 'prepare', pct: 5, sourceId: '', detail: '正在准备文档与深度解析运行配置...' });

    const effectiveDataDir = resolveHlgDataDir(dataDir);
    let resolvedFilePath = filePath ? path.resolve(filePath) : '';
    let persistedUpload = null;
    if (!resolvedFilePath) {
      persistedUpload = persistUploadForHlg({
        fileName: fileName || meta?.sourceName || 'upload.md',
        base64,
        sourceText,
        targetDir: resolveHlgUploadsDir(effectiveDataDir),
      });
      resolvedFilePath = persistedUpload.filePath;
    }

    const runtimeConfig = buildHlgRuntimeConfig({
      providerOverride,
      mode: execMode,
      kbDir,
      dataDir: effectiveDataDir,
      signal: cancelBridge.signal,
    });

    // 若为 PDF 且存在前端预抽取的视觉页补丁，直接复用零重复扣费；
    // 若未预抽取但开启了 enablePdfVision，则在 ingest 前自动扫描并识图产业链/图表页。
    let effectiveVisionSupplements =
      visionPageSupplements && typeof visionPageSupplements === 'object' && Object.keys(visionPageSupplements).length > 0
        ? visionPageSupplements
        : null;
    const visionWarnings = [];

    if (!effectiveVisionSupplements && enablePdfVision && path.extname(resolvedFilePath).toLowerCase() === '.pdf') {
      checkCancel();
      onProgress({
        stage: 'vision',
        pct: 10,
        sourceId: '',
        detail: `正在扫描并视觉解析 PDF 产业链/图表页：${path.basename(resolvedFilePath)}`,
      });
      try {
        const visRes = await extractPdfVisualPagesWithVision({
          pdfPath: resolvedFilePath,
          fileName: fileName || path.basename(resolvedFilePath),
          pages: Array.isArray(visionPages) && visionPages.length > 0 ? visionPages : null,
          maxVisionPages,
          maxScanPages: effectiveMaxPages,
          hint: meta?.hint || '',
          providerOverride,
          isCancelled: () => Boolean(cancelBridge.signal?.aborted || isCancelled()),
          onProgress: (vp) => {
            onProgress({
              stage: 'vision',
              pct: 12,
              sourceId: '',
              detail: vp?.detail || '正在视觉解析 PDF 图表页...',
            });
          },
        });
        if (visRes?.supplementsByPage && Object.keys(visRes.supplementsByPage).length > 0) {
          effectiveVisionSupplements = visRes.supplementsByPage;
        }
        if (Array.isArray(visRes?.warnings) && visRes.warnings.length > 0) {
          visionWarnings.push(...visRes.warnings);
        }
      } catch (visErr) {
        if (/取消|abort/i.test(String(visErr?.message || ''))) throw visErr;
        visionWarnings.push(`PDF 视觉图表补抽未执行（已自动降级为纯文本+表格解析）：${visErr.message}`);
      }
    }

    checkCancel();
    onProgress({
      stage: 'ingest',
      pct: 18,
      sourceId: '',
      detail: `正在解析并分层切片：${path.basename(resolvedFilePath)}（PDF 上限 ${effectiveMaxPages} 页${effectiveVisionSupplements ? `，含 ${Object.keys(effectiveVisionSupplements).length} 页视觉图表` : ''}）`,
    });

    const ingestRes = pipeline.ingestFile({
      filePath: resolvedFilePath,
      uploadName: persistedUpload?.originalName,
      domainId: 'equity-research',
      dataDir: effectiveDataDir || undefined,
      config: runtimeConfig,
      maxPages: effectiveMaxPages,
      visionPageSupplements: effectiveVisionSupplements,
    });

    const sourceId = ingestRes.sourceId;
    const resolvedDataDir = dbMod.resolveDataDir(effectiveDataDir || undefined);

    // P1-4: Inspect real PDF page extraction stats from HLG workspace DB
    let pdfMeta = null;
    {
      const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
      try {
        const row = db.prepare('SELECT meta_json FROM sources WHERE source_id = ?').get(sourceId);
        const storedMeta = dbMod.safeJsonParse(row?.meta_json, {});
        pdfMeta = buildPdfMetaFromSourceMeta(storedMeta, effectiveMaxPages);
      } finally {
        db.close();
      }
    }

    const preAuditWarnings = [
      ...visionWarnings,
      ...(Array.isArray(ingestRes.audit?.warnings) ? ingestRes.audit.warnings : []),
    ];
    if (pdfMeta && pdfMeta.truncated) {
      preAuditWarnings.push(
        `PDF 共 ${pdfMeta.totalPages} 页，本次仅解析前 ${pdfMeta.parsedPages} 页，剩余 ${pdfMeta.truncatedPages} 页未提取（可提高页数上限重试）。`
      );
    }
    const auditFlags = Array.isArray(ingestRes.audit?.flags) ? ingestRes.audit.flags : [];

    if (execMode === 'handoff') {
      checkCancel();
      onProgress({
        stage: 'handoff_export',
        pct: 60,
        sourceId,
        ...(pdfMeta ? { pdfMeta } : {}),
        detail: `已切片 ${ingestRes.chunksCount} 块${pdfMeta ? `（PDF ${pdfMeta.parsedPages}/${pdfMeta.totalPages} 页）` : ''}，正在导出深度解析离线分析任务包...`,
      });

      const stageRes = await pipeline.runStage({
        sourceId,
        stage: 'all',
        mode: 'handoff',
        dataDir: resolvedDataDir,
        config: runtimeConfig,
      });

      checkCancel();

      const batches = buildExportedBatchDescriptors(stageRes);
      {
        const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
        try {
          saveExportedStageBatches(db, dbMod, sourceId, stageRes.stage, batches);
        } finally {
          db.close();
        }
      }

      const taskFile = batches[0]?.taskFile || stageRes.taskFile || '';
      const taskPreview = batches[0]?.taskPreview || readTaskPreview(taskFile);

      onProgress({
        stage: 'handoff_ready',
        pct: 100,
        sourceId,
        ...(pdfMeta ? { pdfMeta } : {}),
        detail: `离线任务包已就绪（阶段：${stageRes.stage}${batches.length > 1 ? `，共 ${batches.length} 批` : ''}）`,
      });

      return {
        ok: true,
        mode: 'handoff',
        targetLibrary,
        sourceId,
        stage: stageRes.stage,
        skipped: Boolean(stageRes.skipped),
        reason: stageRes.reason || '',
        taskFile,
        taskFiles: batches.map((b) => b.taskFile).filter(Boolean),
        batches,
        subBatchCount: batches.length || stageRes.subBatchCount || 1,
        batchId: batches[0]?.batchId || stageRes.batchId || '',
        graphHash: stageRes.graphHash || taskPreview?.graphHash || '',
        taskPreview,
        preAuditWarnings,
        ...(pdfMeta ? { pdfMeta } : {}),
        hlgStats: {
          charCount: ingestRes.charCount || 0,
          chunksCount: ingestRes.chunksCount || 0,
          chaptersCount: ingestRes.chaptersCount || 0,
          deduplicated: Boolean(ingestRes.deduplicated),
          sourceType: ingestRes.sourceType || '',
          auditFlags,
          hlgNodesCount: 0,
          hlgEdgesCount: 0,
          ...(pdfMeta
            ? {
                parsedPages: pdfMeta.parsedPages,
                totalPages: pdfMeta.totalPages,
                truncatedPages: pdfMeta.truncatedPages,
                pdfTruncated: pdfMeta.truncated,
              }
            : {}),
        },
      };
    }

    // API mode: step cleanly through all 5 HLG stages with progress & full cancellation propagation
    const stages = [
      { name: 'prefilter', pct: 28, label: 'Stage 1/5 · 预筛去噪与信号密度评估 (prefilter)' },
      { name: 'propositionize', pct: 46, label: 'Stage 2/5 · 原子命题拆解与溯源锚定 (propositionize)' },
      { name: 'extract_hlg', pct: 66, label: 'Stage 3/5 · 深度解析三层图谱与 Rationale τ 抽取' },
      { name: 'verify_conflicts', pct: 84, label: 'Stage 4/5 · 全库新版多文件卡片库冲突与结构核验 (verify_conflicts)' },
      { name: 'compile', pct: 96, label: 'Stage 5/5 · 编译标准卡片候选 (compile)' },
    ];

    const stageResults = {};
    let lastProvider = runtimeConfig.bridgeMeta?.sourceProvider || '';
    let lastModel = runtimeConfig.bridgeMeta?.model || '';
    const totalUsage = { inputTokens: 0, outputTokens: 0, estimatedCostCny: 0 };

    for (const st of stages) {
      checkCancel();
      onProgress({
        stage: st.name,
        pct: st.pct,
        sourceId,
        ...(pdfMeta ? { pdfMeta } : {}),
        detail: st.label,
      });
      const res = await pipeline.runStage({
        sourceId,
        stage: st.name,
        mode: 'api',
        dataDir: resolvedDataDir,
        config: runtimeConfig,
      });
      checkCancel();
      stageResults[st.name] = res;
      if (res?.provider) lastProvider = res.provider;
      if (res?.model) lastModel = res.model;
      if (res?.usage) {
        totalUsage.inputTokens += Number(res.usage.inputTokens || 0);
        totalUsage.outputTokens += Number(res.usage.outputTokens || 0);
        totalUsage.estimatedCostCny += Number(res.usage.estimatedCostCny || 0);
      }
      if (st.name === 'prefilter' && res?.result?.keep === false) {
        break;
      }
    }

    checkCancel();
    const modalResult = translateHlgBundleToModalResult({
      sourceId,
      targetLibrary,
      dataDir: resolvedDataDir,
      meta: {
        ...meta,
        sourceName: meta?.sourceName || fileName || ingestRes.title || path.basename(resolvedFilePath),
      },
      preAuditWarnings,
      pdfMeta,
    });

    onProgress({
      stage: 'completed',
      pct: 100,
      sourceId,
      ...(pdfMeta ? { pdfMeta } : {}),
      detail: `深度解析转化完成：新增候选 ${modalResult.newCards.length} 张，冲突 ${modalResult.conflicts.length} 项`,
    });

    return {
      ok: true,
      mode: 'api',
      targetLibrary,
      sourceId,
      result: modalResult,
      ...(pdfMeta ? { pdfMeta } : {}),
      auditTrail: {
        engine: 'hlg_deep',
        sourceId,
        provider: lastProvider || runtimeConfig.bridgeMeta?.hlgProvider || 'hlg',
        model: lastModel || runtimeConfig.bridgeMeta?.model || 'default',
        latencyMs: Date.now() - t0,
        sourceChars: ingestRes.charCount || String(sourceText || '').length,
        usage: totalUsage,
        ...(pdfMeta ? { pdfMeta } : {}),
      },
      stageSummary: Object.fromEntries(
        Object.entries(stageResults).map(([k, v]) => [k, { ok: Boolean(v?.ok), cached: Boolean(v?.cached) }])
      ),
    };
  } finally {
    cancelBridge.dispose();
  }
}

/**
 * Parses and validates bounded Handoff JSON input WITHOUT echoing any raw snippet on error (P0-2).
 */
function resolveHandoffPayloadInput(rawJsonOrPath, { allowFilePath = false, gateway }) {
  if (rawJsonOrPath === undefined || rawJsonOrPath === null || rawJsonOrPath === '') {
    throw new Error('离线分析数据包不能为空，请提供有效的 JSON 对象或 JSON 字符串。');
  }

  if (typeof rawJsonOrPath === 'string') {
    const byteLen = Buffer.byteLength(rawJsonOrPath, 'utf8');
    if (byteLen > MAX_HANDOFF_JSON_BYTES) {
      throw new Error(`离线分析数据包超出 10 MiB 大小限制（${(byteLen / (1024 * 1024)).toFixed(2)} MiB）。`);
    }
    const trimmed = rawJsonOrPath.trim();
    const looksLikeJson = trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('```');

    if (allowFilePath === true && !looksLikeJson) {
      if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isFile()) {
        throw new Error('未找到指定的离线分析结果文件。');
      }
      const st = fs.statSync(trimmed);
      if (st.size > MAX_HANDOFF_JSON_BYTES) {
        throw new Error(`离线分析结果文件超出 10 MiB 大小限制（${(st.size / (1024 * 1024)).toFixed(2)} MiB）。`);
      }
      const fileContent = fs.readFileSync(trimmed, 'utf8');
      const parsedFile = gateway.parseJsonFromModelOutput(fileContent);
      if (!parsedFile || typeof parsedFile !== 'object' || Array.isArray(parsedFile)) {
        throw new Error('离线分析结果文件内容无效，必须包含一个 JSON 对象。');
      }
      return parsedFile;
    }

    if (!looksLikeJson) {
      throw new Error(
        '离线分析数据包格式无效，请检查导入文件（API 请求不支持读取本机文件路径）。'
      );
    }

    const parsed = gateway.parseJsonFromModelOutput(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('离线分析数据包格式无效，请检查导入内容是否为有效的 JSON 对象。');
    }
    return parsed;
  }

  if (typeof rawJsonOrPath === 'object' && !Array.isArray(rawJsonOrPath)) {
    const serializedBytes = Buffer.byteLength(JSON.stringify(rawJsonOrPath), 'utf8');
    if (serializedBytes > MAX_HANDOFF_JSON_BYTES) {
      throw new Error(`离线分析数据包超出 10 MiB 大小限制（${(serializedBytes / (1024 * 1024)).toFixed(2)} MiB）。`);
    }
    return rawJsonOrPath;
  }

  throw new Error('离线分析数据包格式无效，请检查导入文件。');
}

/**
 * Imports a completed offline Handoff JSON result (bounded JSON object/string; local file paths
 * require explicit `allowFilePath: true`), tracks multi-batch completion before advancing stages,
 * and runs deterministic `compileSource` automatically once verification completes.
 */
async function importHlgHandoff({
  sourceId,
  stage,
  rawJsonOrPath,
  allowFilePath = false,
  targetLibrary = 'cognition',
  meta = {},
  merge,
  batchId = '',
  graphHash = '',
  dataDir,
  kbDir,
} = {}) {
  const { pipeline, gateway, dbMod } = requireHlgModules();
  if (!sourceId) throw new Error('离线分析包导入缺少来源编号（sourceId）。');
  if (!stage) throw new Error('离线分析包导入缺少处理阶段（stage）。');

  // P0-2: Strict bounded JSON validation, file paths blocked by default, non-echoing parse errors
  const parsedPayload = resolveHandoffPayloadInput(rawJsonOrPath, { allowFilePath: allowFilePath === true, gateway });

  const effectiveDataDir = resolveHlgDataDir(dataDir);
  const runtimeConfig = buildHlgRuntimeConfig({ mode: 'handoff', kbDir, dataDir: effectiveDataDir });
  const resolvedDataDir = dbMod.resolveDataDir(effectiveDataDir || undefined);

  // Check if this stage was exported as multi-batch so sub-batches auto-merge cleanly (P1-5)
  let stageExportedCount = 0;
  let effectiveBatchId = String(batchId || parsedPayload?.batch_id || '').trim();
  {
    const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
    try {
      const row = db.prepare('SELECT meta_json FROM sources WHERE source_id = ?').get(sourceId);
      const storedMeta = dbMod.safeJsonParse(row?.meta_json, {});
      const list = Array.isArray(storedMeta?.handoff_stage_exports?.[stage])
        ? storedMeta.handoff_stage_exports[stage]
        : [];
      stageExportedCount = list.length;
      if (!effectiveBatchId && stageExportedCount > 1) {
        const importedForStage = storedMeta?.imported_handoff_batches?.[stage] || {};
        const firstPending = list.find((b) => !importedForStage[b.batchId]);
        if (firstPending) effectiveBatchId = firstPending.batchId;
      }
    } finally {
      db.close();
    }
  }

  const effectiveMerge = merge !== undefined ? merge : stageExportedCount > 1 ? true : undefined;

  const importOpts = {
    sourceId,
    stage,
    payload: parsedPayload,
    merge: effectiveMerge,
    batchId: effectiveBatchId,
    graphHash,
    dataDir: resolvedDataDir,
    config: runtimeConfig,
  };

  const importRes = pipeline.importHandoffResult(importOpts);

  // P1-5: Update per-batch import tracker; if more sub-batches remain in this stage, stay on this stage!
  let stageBatchesState = { batches: [], remaining: [] };
  if (stage === 'propositionize' || stage === 'extract_hlg') {
    const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
    try {
      stageBatchesState = recordBatchImportedAndListStageState(
        db,
        dbMod,
        sourceId,
        stage,
        effectiveBatchId || importRes?.batchId || ''
      );
    } finally {
      db.close();
    }
  }

  if (stageBatchesState.remaining.length > 0) {
    const nextBatch = stageBatchesState.remaining[0];
    return {
      ok: true,
      completed: false,
      compiled: false,
      stageCompleted: false,
      sourceId,
      importedStage: stage,
      importedBatchId: effectiveBatchId || importRes?.batchId || '',
      importResult: importRes,
      nextStage: stage,
      nextTaskFile: nextBatch.taskFile,
      nextTaskFiles: stageBatchesState.remaining.map((b) => b.taskFile).filter(Boolean),
      nextSubBatchCount: stageBatchesState.batches.length,
      remainingBatchCount: stageBatchesState.remaining.length,
      nextBatchId: nextBatch.batchId,
      nextGraphHash: '',
      nextTaskPreview: nextBatch.taskPreview || readTaskPreview(nextBatch.taskFile),
      batches: stageBatchesState.batches,
    };
  }

  // Inspect bundle to decide whether to compile immediately or export the next stage packet
  let stageStatus = '';
  let hasVerifyRun = false;
  let pendingExtractedCount = 0;
  let preAuditWarnings = [];
  {
    const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
    try {
      const bundle = dbMod.loadSourceBundle(db, sourceId);
      stageStatus = bundle?.source?.stage_status || '';
      hasVerifyRun = (bundle?.verifications || []).some((v) => v.run_type === 'verify_conflicts');
      pendingExtractedCount = (bundle?.edges || []).filter(
        (e) => e.edge_origin === 'extracted' && e.verification_status === 'pending'
      ).length;
      preAuditWarnings = Array.isArray(bundle?.source?.audit?.warnings) ? bundle.source.audit.warnings : [];
    } finally {
      db.close();
    }
  }

  if (stageStatus === 'rejected_prefilter') {
    const modalResult = translateHlgBundleToModalResult({
      sourceId,
      targetLibrary,
      dataDir: resolvedDataDir,
      meta,
      preAuditWarnings,
    });
    return {
      ok: true,
      completed: true,
      compiled: false,
      stoppedAt: 'prefilter',
      sourceId,
      stage,
      importResult: importRes,
      result: modalResult,
    };
  }

  if ((stageStatus === 'verified' || stageStatus === 'compiled') && hasVerifyRun && pendingExtractedCount === 0) {
    const compileRes = pipeline.compileSource({
      sourceId,
      dataDir: resolvedDataDir,
      config: runtimeConfig,
    });
    const modalResult = translateHlgBundleToModalResult({
      sourceId,
      targetLibrary,
      dataDir: resolvedDataDir,
      meta,
      preAuditWarnings,
    });
    return {
      ok: true,
      completed: true,
      compiled: true,
      sourceId,
      stage,
      importResult: importRes,
      compileResult: compileRes,
      result: modalResult,
    };
  }

  // Export next stage's handoff task packet(s) automatically and persist full batch descriptors
  const nextRes = await pipeline.runStage({
    sourceId,
    stage: 'all',
    mode: 'handoff',
    dataDir: resolvedDataDir,
    config: runtimeConfig,
  });

  const nextBatches = buildExportedBatchDescriptors(nextRes);
  {
    const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
    try {
      saveExportedStageBatches(db, dbMod, sourceId, nextRes.stage, nextBatches);
    } finally {
      db.close();
    }
  }

  const nextTaskFile = nextBatches[0]?.taskFile || nextRes.taskFile || '';
  const nextTaskPreview = nextBatches[0]?.taskPreview || readTaskPreview(nextTaskFile);

  return {
    ok: true,
    completed: false,
    compiled: false,
    stageCompleted: true,
    sourceId,
    importedStage: stage,
    importResult: importRes,
    nextStage: nextRes.stage,
    nextTaskFile,
    nextTaskFiles: nextBatches.map((b) => b.taskFile).filter(Boolean),
    batches: nextBatches,
    nextSubBatchCount: nextBatches.length || nextRes.subBatchCount || 1,
    remainingBatchCount: nextBatches.length || 1,
    nextBatchId: nextBatches[0]?.batchId || nextRes.batchId || '',
    nextGraphHash: nextRes.graphHash || nextTaskPreview?.graphHash || '',
    nextTaskPreview,
  };
}

/**
 * P1-6: Marks HLG staging rows as committed after the user confirms DiffConfirmModal in 三库工作台.
 * - Verifies every staging item exists in HLG DB (fails closed if missing).
 * - Requires non-empty `committedKbIds` OR non-empty `backupId`/`receipt` proof of commit.
 * - Idempotent: already-committed rows are skipped cleanly and counted in `skippedAlreadyCommitted`.
 */
function markHlgStagingCommitted(stagingIds, committedKbIds = {}, options = {}) {
  const { dbMod } = requireHlgModules();
  const idList = [
    ...new Set(
      (Array.isArray(stagingIds) ? stagingIds : [stagingIds])
        .map((x) => String(x || '').trim())
        .filter(Boolean)
    ),
  ];

  if (idList.length === 0) {
    throw new Error('缺少需要确认入库的暂存条目编号 (stagingId)。');
  }

  // Extract optional receipt / backupId from options or committedKbIds object
  const receiptRef = String(
    options?.backupId ||
      options?.receipt ||
      (committedKbIds && typeof committedKbIds === 'object' && !Array.isArray(committedKbIds)
        ? committedKbIds.backupId || committedKbIds.receipt || ''
        : '')
  ).trim();

  const resolveKbIdForStaging = (sid, idx) => {
    if (typeof committedKbIds === 'string') return committedKbIds.trim();
    if (Array.isArray(committedKbIds)) return String(committedKbIds[idx] || '').trim();
    if (committedKbIds && typeof committedKbIds === 'object') {
      if (sid in committedKbIds && sid !== 'backupId' && sid !== 'receipt') {
        return String(committedKbIds[sid] || '').trim();
      }
      if (Array.isArray(committedKbIds.kbIds)) {
        return String(committedKbIds.kbIds[idx] || '').trim();
      }
    }
    return '';
  };

  const validKbIdPattern = /^(?:M:\d{3}|C:\d{3}|CF:\d{2,3})$/;
  const validReceiptPattern = /^\d{8}-\d{6}_[a-zA-Z0-9_.-]+$/;
  const hasAnyKbId = idList.some((sid, idx) => Boolean(resolveKbIdForStaging(sid, idx)));
  if (!hasAnyKbId && !receiptRef) {
    throw new Error(
      '确认入库记录时必须提供有效的已入库卡片编号 (committedKbIds) 或提交备份回执 (backupId/receipt)。'
    );
  }
  if (receiptRef && !validReceiptPattern.test(receiptRef) && !validKbIdPattern.test(receiptRef) && !options?.allowCustomReceipt) {
    // Verify real backup folder exists when receipt looks like a backupId, otherwise reject arbitrary garbage strings
    const backupsDir = PATHS.backupsDir || path.join(__dirname, '..', 'backups');
    const existsOnDisk = fs.existsSync(path.join(backupsDir, path.basename(receiptRef)));
    if (!existsOnDisk) {
      throw new Error(`Invalid or unverified commit receipt: ${receiptRef}`);
    }
  }

  const resolvedDataDir = dbMod.resolveDataDir(resolveHlgDataDir(options?.dataDir) || undefined);
  const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
  const updatedIds = [];
  const skippedIds = [];
  const ts = dbMod.nowIso();

  try {
    const getStmt = db.prepare('SELECT staging_id, review_status, target_kb_id FROM staging_items WHERE staging_id = ?');
    const updStmt = db.prepare(`
      UPDATE staging_items
      SET review_status = 'committed',
          target_kb_id = CASE WHEN ? <> '' THEN ? ELSE target_kb_id END,
          committed_path = CASE WHEN ? <> '' THEN ? ELSE committed_path END,
          reviewer_note = CASE
            WHEN reviewer_note = '' THEN ?
            ELSE reviewer_note
          END,
          updated_at = ?
      WHERE staging_id = ?
    `);

    db.exec('BEGIN');
    try {
      for (let i = 0; i < idList.length; i++) {
        const sid = idList[i];
        const existing = getStmt.get(sid);
        if (!existing) {
          throw new Error(`深度解析暂存条目不存在 (not found): ${sid}`);
        }
        if (existing.review_status === 'committed') {
          skippedIds.push(sid);
          continue;
        }
        if (!['pending', 'approved'].includes(existing.review_status)) {
          throw new Error('该暂存项非待审核状态，不能标记为已提交。');
        }
        const kbId = resolveKbIdForStaging(sid, i);
        const proofToken = kbId || receiptRef;
        if (!proofToken) {
          throw new Error(`Missing committed KB ID or receipt for staging item: ${sid}`);
        }
        const note = receiptRef
          ? `Committed via 三库工作台 DiffConfirmModal (receipt=${receiptRef}${kbId ? `, kbId=${kbId}` : ''})`
          : `Committed via 三库工作台 DiffConfirmModal (kbId=${kbId})`;
        const info = updStmt.run(kbId, kbId, proofToken, proofToken, note, ts, sid);
        if (info && Number(info.changes) > 0) {
          updatedIds.push(sid);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }

  return {
    ok: true,
    updatedCount: updatedIds.length,
    updatedIds,
    skippedAlreadyCommitted: skippedIds.length,
    skippedIds,
    ...(receiptRef ? { receipt: receiptRef } : {}),
  };
}

/**
 * In-process health/status probe for HLG bridge (never requires port 4721, never exposes secrets).
 */
function getHlgBridgeStatus({ kbDir, dataDir } = {}) {
  const mods = loadHlgModules();
  if (!mods) {
    return {
      ok: false,
      available: false,
      inProcess: true,
      nodeVersion: process.version,
      pdfVenvOk: false,
      kbV2Dir: path.resolve(kbDir || PATHS.kbDir || ''),
      budget: null,
      domains: [],
      error: _hlgLoadError ? String(_hlgLoadError).replace(/HLG工作台/g, '本地深度解析内核') : '本地深度解析模块不可用',
    };
  }

  const { pipeline, gateway, dbMod, kbBridge } = mods;
  const baseCfg = gateway.loadConfig(HLG_ROOT);
  const resolvedKbDir = path.resolve(kbDir || PATHS.kbDir || baseCfg.kbV2Dir || '');
  const pdfPythonPath = require(path.join(HLG_ROOT, 'adapters', 'pdf-bridge.cjs')).findVenvPython(HLG_ROOT, baseCfg);
  const pdfVenvOk = require('./report-vision-extractor.cjs').hasPdfRenderer(pdfPythonPath,true);

  let domains = [];
  try {
    domains = pipeline.listDomains().map((d) => ({
      id: d.id,
      name: d.name || d.id,
      description: d.description || '',
    }));
  } catch {
    domains = [];
  }

  const budgetLimits = baseCfg?.llm?.budget || {
    maxDailyCostCny: 20,
    maxDailyTokens: 2000000,
    maxCallsPerMinute: 20,
  };
  let budgetToday = {
    dayKey: dbMod.todayKey(),
    callsCount: 0,
    totalTokens: 0,
    totalCostCny: 0,
    limits: budgetLimits,
  };

  const effectiveDataDir = resolveHlgDataDir(dataDir);
  const resolvedUploadsDir = resolveHlgUploadsDir(dataDir);

  try {
    const resolvedDataDir = dbMod.resolveDataDir(effectiveDataDir || undefined);
    const { db } = dbMod.openWorkspaceDb(resolvedDataDir);
    try {
      const row = db
        .prepare('SELECT calls_count, total_tokens, total_cost_cny FROM budget_ledger WHERE day_key = ?')
        .get(budgetToday.dayKey);
      if (row) {
        budgetToday.callsCount = Number(row.calls_count || 0);
        budgetToday.totalTokens = Number(row.total_tokens || 0);
        budgetToday.totalCostCny = Number(row.total_cost_cny || 0);
      }
    } finally {
      db.close();
    }
  } catch {
    // non-fatal
  }

  let kbProbe = null;
  try {
    kbProbe = kbBridge.probeKbV2({
      ...baseCfg,
      kbV2Dir: resolvedKbDir,
      kbYamlPath: path.join(WORKBENCH_KB_SRC_DIR, 'kb-yaml.cjs'),
      kbTaxonomyPath: path.join(WORKBENCH_KB_SRC_DIR, 'kb-taxonomy.cjs'),
      kbSqlitePath: path.join(WORKBENCH_KB_SRC_DIR, 'kb-sqlite.cjs'),
    });
  } catch {
    kbProbe = null;
  }

  return {
    ok: true,
    available: true,
    inProcess: true,
    nodeVersion: process.version,
    pdfVenvOk,
    kernelVersion: fs.existsSync(path.join(HLG_ROOT, 'upstream.json')) ? JSON.parse(fs.readFileSync(path.join(HLG_ROOT, 'upstream.json'), 'utf8')).integration : 'external',
    defaultMaxPages: DEFAULT_HLG_MAX_PAGES,
    kbV2Dir: resolvedKbDir,
    kbTotalCards: kbProbe?.totalCards ?? null,
    budget: budgetToday,
    domains,
    uploadsDir: resolvedUploadsDir,
    vision: getVisionStatus(),
  };
}

module.exports = {
  HLG_ROOT,
  resolveHlgRuntimeMapping,
  MAX_UPLOAD_BYTES,
  MAX_HANDOFF_JSON_BYTES,
  DEFAULT_HLG_MAX_PAGES,
  HLG_NATIVE_INGEST_EXTS,
  resolveHlgDataDir,
  resolveHlgUploadsDir,
  buildHlgRuntimeConfig,
  validateBase64BeforeDecode,
  persistUploadForHlg,
  runHlgIngestionJob,
  importHlgHandoff,
  markHlgStagingCommitted,
  getHlgBridgeStatus,
  translateHlgBundleToModalResult,
  buildRationaleForItem,
  buildPdfMetaFromSourceMeta,
  stagingItemToCognitionCard,
  stagingItemToMethodologyCard,
  stagingItemToConflictCard,
};
