'use strict';

/**
 * 研报产业链图 & PDF 内嵌图表页多模态视觉解析引擎
 *
 * 能力：
 * 1. 单图/粘贴截图识图（PNG/JPEG/WEBP）：还原产业链上下游层级、代表公司/代码、箭头传导关系与图表数据；
 * 2. PDF 视觉候选页探测与高清渲染（复用 PyMuPDF）：识别产业链图谱页、大图图表页、矢量框图页与扫描页；
 * 3. 多模态引擎智能路由：优先使用当前选中引擎；若所选引擎为纯文本模型（如 DeepSeek），透明回退至已配置的视觉模型；
 * 4. 无损幂等回填：将视觉 Markdown 精准插回 `--- [第 N 页] ---` 或 HLG `<!-- page N -->` 锚点位置。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { loadRawConfig, resolveExecutableSpec, sanitizeCliCommand } = require('./ai-config.cjs');
const { invokeModel } = require('./ai-provider.cjs');
const { detectVisionCapability } = require('./chart-vision-analyzer.cjs');

const execFileAsync = promisify(execFile);

const { HLG_ROOT } = require('./hlg-root.cjs');
const QUANT_ROOT = path.resolve(__dirname, '..', 'quant_engine');
const PDF_VISION_SCRIPT = HLG_ROOT ? path.join(HLG_ROOT, 'scripts', 'pdf_vision_pages.py') : '';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_VISION_PAGES_HARD_CAP = 12;
const DEFAULT_VISION_PAGES_LIMIT = 5;

// 短生命周期 PDF 缓存（避免前端在多页逐页识图时重复上传 20MB Base64）
const PDF_CACHE_PREFIX = 'srw-pdf-vision-cache';
const PDF_CACHE_DIR = path.join(os.tmpdir(), PDF_CACHE_PREFIX);
const PDF_CACHE_TTL_MS = 30 * 60 * 1000;
const PDF_CACHE_MAX_ENTRIES = 8;
const _pdfCache = new Map();

/**
 * 异步扫描清理超过过期阈值的 `srw-pdf-vision-cache*` 孤儿临时文件与过期子目录
 * （应对进程被强制终止/异常退出后未触发 process.exit 清理钩子造成的临时目录堆积）
 */
async function cleanupOrphanPdfVisionCacheFiles(options = {}) {
  const tmpRoot = path.resolve(String(options.tmpRoot || os.tmpdir()));
  const maxAgeMs =
    Number.isFinite(Number(options.maxAgeMs)) && Number(options.maxAgeMs) >= 0
      ? Number(options.maxAgeMs)
      : PDF_CACHE_TTL_MS;
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const activePaths = new Set();
  for (const entry of _pdfCache.values()) {
    if (entry?.filePath) activePaths.add(path.resolve(entry.filePath).toLowerCase());
  }

  let scanned = 0;
  let removed = 0;
  let errors = 0;

  let topEntries = [];
  try {
    topEntries = await fs.promises.readdir(tmpRoot, { withFileTypes: true });
  } catch {
    return { ok: true, scanned, removed, errors };
  }

  const canonicalDirLower = path.resolve(PDF_CACHE_DIR).toLowerCase();

  for (const dirent of topEntries) {
    if (!dirent.name || !dirent.name.startsWith(PDF_CACHE_PREFIX)) continue;
    const fullPath = path.join(tmpRoot, dirent.name);
    const fullLower = path.resolve(fullPath).toLowerCase();
    if (dirent.isDirectory()) {
      let children = [];
      try {
        children = await fs.promises.readdir(fullPath, { withFileTypes: true });
      } catch {
        errors += 1;
        continue;
      }
      for (const child of children) {
        const childPath = path.join(fullPath, child.name);
        const childLower = path.resolve(childPath).toLowerCase();
        scanned += 1;
        if (activePaths.has(childLower)) continue;
        try {
          const st = await fs.promises.lstat(childPath);
          if (nowMs - st.mtimeMs > maxAgeMs) {
            if (st.isDirectory()) {
              await fs.promises.rm(childPath, { recursive: true, force: true });
            } else {
              await fs.promises.unlink(childPath);
            }
            removed += 1;
          }
        } catch {
          errors += 1;
        }
      }
      if (fullLower !== canonicalDirLower) {
        try {
          const remaining = await fs.promises.readdir(fullPath);
          if (remaining.length === 0) {
            const st = await fs.promises.lstat(fullPath);
            if (nowMs - st.mtimeMs > maxAgeMs) {
              await fs.promises.rmdir(fullPath);
              removed += 1;
            }
          }
        } catch {
          // non-fatal
        }
      }
    } else {
      scanned += 1;
      if (activePaths.has(fullLower)) continue;
      try {
        const st = await fs.promises.lstat(fullPath);
        if (nowMs - st.mtimeMs > maxAgeMs) {
          await fs.promises.unlink(fullPath);
          removed += 1;
        }
      } catch {
        errors += 1;
      }
    }
  }

  return { ok: true, scanned, removed, errors };
}

let _startupOrphanCleanupScheduled = false;
function scheduleOrphanPdfVisionCleanupOnce() {
  if (_startupOrphanCleanupScheduled) return;
  _startupOrphanCleanupScheduled = true;
  const timer = setTimeout(() => {
    cleanupOrphanPdfVisionCacheFiles().catch(() => {});
  }, 0);
  if (typeof timer.unref === 'function') timer.unref();
}
scheduleOrphanPdfVisionCleanupOnce();

let _cleanupHookRegistered = false;
function registerCleanupHookOnce() {
  if (_cleanupHookRegistered) return;
  _cleanupHookRegistered = true;
  process.once('exit', () => {
    for (const entry of _pdfCache.values()) {
      try {
        if (entry.filePath && fs.existsSync(entry.filePath)) fs.unlinkSync(entry.filePath);
      } catch {
        // ignore
      }
    }
    _pdfCache.clear();
  });
}

function prunePdfCache() {
  const now = Date.now();
  for (const [token, entry] of _pdfCache.entries()) {
    if (now - entry.createdAt > PDF_CACHE_TTL_MS || !fs.existsSync(entry.filePath)) {
      try {
        if (entry.filePath && fs.existsSync(entry.filePath)) fs.unlinkSync(entry.filePath);
      } catch {
        // ignore
      }
      _pdfCache.delete(token);
    }
  }
  while (_pdfCache.size > PDF_CACHE_MAX_ENTRIES) {
    const oldestKey = _pdfCache.keys().next().value;
    const oldest = _pdfCache.get(oldestKey);
    try {
      if (oldest?.filePath && fs.existsSync(oldest.filePath)) fs.unlinkSync(oldest.filePath);
    } catch {
      // ignore
    }
    _pdfCache.delete(oldestKey);
  }
}

function cachePdfBufferForVision(buf, fileName = 'report.pdf') {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_PDF_BYTES) {
    throw new Error('无效的 PDF 缓存缓冲区或超出 25MB 限制。');
  }
  if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('上传文件不是有效的 PDF 文件头。');
  }
  registerCleanupHookOnce();
  prunePdfCache();
  fs.mkdirSync(PDF_CACHE_DIR, { recursive: true });
  const token = crypto.randomBytes(16).toString('hex');
  const filePath = path.join(PDF_CACHE_DIR, `${token}.pdf`);
  fs.writeFileSync(filePath, buf);
  _pdfCache.set(token, {
    token,
    filePath,
    fileName: String(fileName || 'report.pdf'),
    sizeBytes: buf.length,
    createdAt: Date.now(),
  });
  return { token, filePath };
}

function resolveCachedPdfPath(pdfToken) {
  const token = String(pdfToken || '').trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  prunePdfCache();
  const entry = _pdfCache.get(token);
  if (!entry || !fs.existsSync(entry.filePath)) return null;
  entry.createdAt = Date.now();
  return entry;
}

function isImageFileName(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return IMAGE_EXTS.has(ext);
}

function detectImageMimeFromBuffer(buf, extHint = '') {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const low = String(extHint || '').toLowerCase();
  if (low === '.png' || low === '.jpg' || low === '.jpeg' || low === '.webp') {
    return null;
  }
  return null;
}

function decodeBase64Payload(rawBase64, maxBytes = MAX_IMAGE_BYTES) {
  const rawStr = String(rawBase64 || '');
  const mimeMatch = rawStr.match(/^data:([^;]+);base64,/i);
  const declaredMime = mimeMatch ? mimeMatch[1].trim().toLowerCase() : '';
  const compact = (rawStr.includes(',') ? rawStr.split(',').pop() : rawStr).replace(/\s+/g, '');
  if (!compact) throw new Error('上传文件内容为空。');
  const maxEncodedChars = Math.ceil((maxBytes * 4) / 3) + 64;
  if (compact.length > maxEncodedChars) {
    throw new Error(`上传文件超过 ${(maxBytes / (1024 * 1024)).toFixed(0)}MB 限制。`);
  }
  if (compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error('上传文件 Base64 编码格式无效。');
  }
  const buf = Buffer.from(compact, 'base64');
  if (buf.length === 0) throw new Error('上传文件内容为空。');
  if (buf.length > maxBytes) {
    throw new Error(`上传文件超过 ${(maxBytes / (1024 * 1024)).toFixed(0)}MB 限制。`);
  }
  return { buf, compact, declaredMime };
}

function isProviderConfiguredForVision(provider, cfg, { isCliAvailableFn } = {}) {
  if (!provider || !cfg) return false;
  const cap = detectVisionCapability(provider, cfg);
  if (!cap.supportsVision) return false;
  if (provider === 'codex_cli') {
    if (typeof isCliAvailableFn === 'function') {
      return Boolean(isCliAvailableFn(provider, cfg.codex_cli));
    }
    const safeCmd = sanitizeCliCommand(cfg.codex_cli?.command || 'codex', 'codex');
    return Boolean(resolveExecutableSpec(safeCmd));
  }
  if (provider === 'gemini') {
    return Boolean(String(cfg.gemini?.apiKey || '').trim());
  }
  const apiCfg = cfg[provider] || {};
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(String(apiCfg.baseUrl || ''));
  return Boolean(String(apiCfg.apiKey || '').trim() || isLocal);
}

/**
 * 解析当前可用的多模态视觉引擎：
 * 1. 若首选引擎支持视觉且已配置 → 直接采用；
 * 2. 若首选引擎为纯文本模型（如 DeepSeek）或未就绪 → 自动在已配置引擎中寻找可用视觉引擎并披露 fallbackFrom。
 */
function resolveVisionProvider(preferredProvider = '', cfgOverride = null, opts = {}) {
  const cfg = cfgOverride || loadRawConfig();
  const requested = String(preferredProvider || cfg.provider || '').trim();

  if (requested && isProviderConfiguredForVision(requested, cfg, opts)) {
    const cap = detectVisionCapability(requested, cfg);
    return {
      available: true,
      provider: requested,
      model: cap.model || requested,
      fallbackFrom: null,
      reason: cap.reason,
    };
  }

  const requestedCap = requested ? detectVisionCapability(requested, cfg) : null;
  const fallbackOrder = ['gemini', 'anthropic', 'openai', 'qwen', 'zhipu', 'moonshot', 'codex_cli', 'custom'];
  for (const candidate of fallbackOrder) {
    if (candidate === requested) continue;
    if (isProviderConfiguredForVision(candidate, cfg, opts)) {
      const cap = detectVisionCapability(candidate, cfg);
      return {
        available: true,
        provider: candidate,
        model: cap.model || candidate,
        fallbackFrom: requested || null,
        reason: requested
          ? `当前所选 ${requested}（${requestedCap?.model || '纯文本'}）不支持识图，已自动切换至已就绪视觉引擎 ${candidate}（${cap.model || candidate}）`
          : cap.reason,
      };
    }
  }

  return {
    available: false,
    provider: null,
    model: null,
    fallbackFrom: requested || null,
    reason:
      '当前未检测到可用的多模态视觉引擎。请在「AI 引擎设置」中启用本机 Codex CLI，或配置 Gemini / OpenAI (gpt-4o/gpt-4.1) / Qwen-VL / GLM-4V / Kimi Vision 的 API Key。',
  };
}

const rendererChecks = new Map();
function hasPdfRenderer(python, extraction=false) {
  if (!python || !path.isAbsolute(python) || /^\\\\|^\/\//.test(python) || !fs.existsSync(python)) return false;
  const exe=path.resolve(python);
  const key=String(extraction)+exe;
  const last=rendererChecks.get(key);
  if(last && Date.now()-last.checked<60000) return last.ok;
  const {status}=require('node:child_process').spawnSync(exe,['-I','-B','-c',extraction
    ? 'import pymupdf, pdfplumber, importlib.util; assert importlib.util.find_spec("pymupdf4llm")'
    : 'import pymupdf'],{
    encoding:'utf8',stdio:'ignore',windowsHide:true,timeout:4000});
  rendererChecks.set(key,{ok:status===0,checked:Date.now()});
  return status===0;
}

function findPdfVisionPython() {
  if (HLG_ROOT) {
    try {
      const pdfBridge = require(path.join(HLG_ROOT, 'adapters', 'pdf-bridge.cjs'));
      if (typeof pdfBridge.findVenvPython === 'function') {
        const found = pdfBridge.findVenvPython(HLG_ROOT);
        if (hasPdfRenderer(found)) return found;
      }
    } catch {
      // fallback below
    }
  }

  const candidates = [];
  if (process.env.SRW_PDF_PYTHON) candidates.push(process.env.SRW_PDF_PYTHON);
  if (process.platform === 'win32') {
    if (HLG_ROOT) candidates.push(path.join(HLG_ROOT, '.venv', 'Scripts', 'python.exe'));
    candidates.push(path.join(QUANT_ROOT, '.venv', 'Scripts', 'python.exe'));
  } else {
    if (HLG_ROOT) candidates.push(path.join(HLG_ROOT, '.venv', 'bin', 'python3'));
    candidates.push(path.join(QUANT_ROOT, '.venv', 'bin', 'python'));
  }
  for (const c of candidates) {
    if (hasPdfRenderer(c)) return path.resolve(c);
  }
  return null;
}

function getVisionStatus(preferredProvider = '', cfgOverride = null) {
  const vision = resolveVisionProvider(preferredProvider, cfgOverride);
  const pdfPython = findPdfVisionPython();
  const pdfRendererAvailable = Boolean(pdfPython && PDF_VISION_SCRIPT && fs.existsSync(PDF_VISION_SCRIPT));
  return {
    ...vision,
    pdfRendererAvailable,
    maxVisionPagesCap: MAX_VISION_PAGES_HARD_CAP,
    defaultVisionPagesLimit: DEFAULT_VISION_PAGES_LIMIT,
  };
}

async function runPdfVisionScript(args, timeoutMs = 60000) {
  const pyBin = findPdfVisionPython();
  if (!pyBin) {
    throw new Error('未检测到本地 PyMuPDF Python 环境，无法扫描或渲染 PDF 图表页。');
  }
  if (!PDF_VISION_SCRIPT || !fs.existsSync(PDF_VISION_SCRIPT)) {
    throw new Error(`缺少 PDF 视觉解析脚本：${PDF_VISION_SCRIPT || '(未配置受信任 HLG 根目录)'}`);
  }
  const { stdout } = await execFileAsync(pyBin, [PDF_VISION_SCRIPT, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 48 * 1024 * 1024,
    timeout: timeoutMs,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  });
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').trim());
  } catch {
    throw new Error('PDF 视觉辅助脚本返回了非 JSON 输出。');
  }
  if (!parsed || parsed.ok !== true) {
    throw new Error(parsed?.error || 'PDF 视觉辅助脚本执行失败。');
  }
  return parsed;
}

async function scanPdfVisualPages(pdfPath, { maxPages = 120, recommendedLimit = DEFAULT_VISION_PAGES_LIMIT } = {}) {
  const safeMax = Math.max(1, Math.min(600, Math.floor(Number(maxPages) || 120)));
  const safeLimit = Math.max(1, Math.min(MAX_VISION_PAGES_HARD_CAP, Math.floor(Number(recommendedLimit) || DEFAULT_VISION_PAGES_LIMIT)));
  return runPdfVisionScript(
    ['scan', path.resolve(pdfPath), '--max-pages', String(safeMax), '--limit', String(safeLimit)],
    45000
  );
}

async function renderPdfPagesToImages(pdfPath, pages, { dpi = 150, maxDim = 1600 } = {}) {
  const cleanPages = [...new Set((pages || []).map((p) => Math.floor(Number(p))).filter((p) => Number.isFinite(p) && p >= 1))]
    .sort((a, b) => a - b)
    .slice(0, MAX_VISION_PAGES_HARD_CAP);
  if (cleanPages.length === 0) {
    throw new Error('请至少提供 1 个有效的 PDF 页码。');
  }
  return runPdfVisionScript(
    [
      'render',
      path.resolve(pdfPath),
      '--pages',
      cleanPages.join(','),
      '--dpi',
      String(Math.max(96, Math.min(220, Math.floor(Number(dpi) || 150)))),
      '--max-dim',
      String(Math.max(800, Math.min(2400, Math.floor(Number(maxDim) || 1600)))),
    ],
    90000
  );
}

function buildReportVisionPrompts({ fileName, pageNumber, pageContextText, hint }) {
  const systemPrompt = [
    '你是专业二级市场投研视觉解析引擎，负责把研报中的【产业链图谱 / 行业全景图 / 供应链关系图 / 技术架构演进图 / 统计图表 / 扫描页】精准转写为结构化中文 Markdown，供后续投研知识库建卡与逻辑链拆解使用。',
    '',
    '【最高防幻觉铁律】',
    '1. 严格忠实于图像：图中出现的公司名、股票代码、产品型号、环节名称、百分比、金额、年份与数据来源必须原样准确抄录，严禁凭记忆补充图中未出现的公司、代码或数字。',
    '2. 模糊字处理：字迹过小或模糊无法 100% 辨认的词或数字，必须标注 `[图字模糊待核]`，绝不猜测。',
    '3. 区分精确数字与目测趋势：图表上有明确数值标签的照抄精确值；若仅有柱子/曲线高度无数值标注，明确写“图示约/趋势显示”，不得伪造精确小数。',
    '4. 识别无效装饰页：若整张图仅为研报封面装饰、纯券商 Logo、二维码、免责声明或无实质信息配图，请仅输出单行：`[非核心装饰/封面页，无实质产业链或数据增量]`。',
    '',
    '【输出结构规范（纯中文 Markdown，不要输出 JSON 外壳或多余客套话）】',
    '- 第一行固定写图像类型标签：`> 图像类型：<产业链图谱 / 数据图表 / 技术架构图 / 竞争格局矩阵 / 扫描数据页 / 混合页>`',
    '- 若为**产业链图谱 / 供应链全景图 / 生态图**，必须按以下小节完整展开：',
    '  1. `#### 1. 图表标题与口径`（图表名、数据来源 Source、统计年份/维度）',
    '  2. `#### 2. 产业链环节拓扑（上游 → 中游 → 下游）`（严格按图中层级/区块列出各环节，标明价值量占比、国产化率或技术路径等图内标注）',
    '  3. `#### 3. 各环节代表公司与标的清单`（用 Markdown 表格：`环节 | 细分领域/产品 | 图中列出公司/标的 | 图中备注（份额/客户/状态）`）',
    '  4. `#### 4. 箭头传导与上下游关系`（还原图中虚线/实线箭头表达的供应、配套、替代或演进路径，如 `A环节 → B环节：...`）',
    '- 若为**统计图表（折线/柱状/饼图/散点/表格）**，请列出图表标题、坐标轴/单位/时间跨度、Markdown 数据还原表与核心趋势要点。',
    '- 若为**混合页（既有正文文字又有产业链图/多张小图）**，优先聚焦把**图中信息、箭头拓扑、公司归属与图表数据**提取完整，避免大段重复已知纯文字。',
  ].join('\n');

  const userParts = [
    `请深度视觉解析这张投研图像：`,
    `- 来源文件：${fileName || '上传产业链图片'}`,
  ];
  if (pageNumber) {
    userParts.push(`- 所属页码：第 ${pageNumber} 页`);
  }
  if (hint && String(hint).trim()) {
    userParts.push(`- 重点关注指令：${String(hint).trim()}`);
  }
  if (pageContextText && String(pageContextText).trim()) {
    userParts.push(
      '',
      '【本页文字层参考（可用于校对小字公司名/标题，但请重点补出文字层丢失的图内拓扑、框图归属、箭头关系与图表数据）】',
      String(pageContextText).trim().slice(0, 1200)
    );
  }
  userParts.push('', '请直接输出结构化 Markdown：');

  return { systemPrompt, userPrompt: userParts.join('\n') };
}

function detectImageTypeFromMarkdown(md) {
  const m = String(md || '').match(/图像类型[：:]\s*([^\n\r>]+)/);
  if (m) return m[1].trim().slice(0, 32);
  if (/(产业链|上游|中游|下游|供应链)/.test(md || '')) return '产业链图谱';
  if (/\|[^\n]+\|\n\|[\s:-]+\|/.test(md || '')) return '图表/表格';
  return '研报图像';
}

function isDecorativeSkipOutput(md) {
  return /\[非核心装饰\/封面页|无实质产业链或数据增量\]/.test(String(md || ''));
}

async function analyzeReportImageWithVision({
  base64,
  mimeType = '',
  fileName = 'image.png',
  pageNumber = null,
  pageContextText = '',
  hint = '',
  providerOverride = '',
  cfgOverride = null,
  invokeModelFn = invokeModel,
  timeoutMs = 150000,
} = {}) {
  const { buf, compact, declaredMime } = decodeBase64Payload(base64, MAX_IMAGE_BYTES);
  const ext = path.extname(String(fileName || '')).toLowerCase();
  const detectedMime = detectImageMimeFromBuffer(buf, ext);
  const effectiveMime = detectedMime || (['image/png', 'image/jpeg', 'image/webp'].includes(declaredMime) ? declaredMime : null);
  if (!effectiveMime) {
    throw new Error('图片格式无效或已损坏，请上传标准 PNG / JPG / WEBP 图片。');
  }

  const vision = resolveVisionProvider(providerOverride, cfgOverride);
  if (!vision.available) {
    throw new Error(vision.reason);
  }

  const { systemPrompt, userPrompt } = buildReportVisionPrompts({
    fileName,
    pageNumber,
    pageContextText,
    hint,
  });

  const started = Date.now();
  const modelRes = await invokeModelFn({
    providerOverride: vision.provider,
    systemPrompt,
    userPrompt,
    expectJson: false,
    timeoutMs,
    imageInput: {
      base64: compact,
      mimeType: effectiveMime,
    },
  });

  const rawMd = String(modelRes?.rawText || '').trim();
  const cleanedMd = rawMd.replace(/^```(?:markdown|md)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const skippedDecorative = isDecorativeSkipOutput(cleanedMd);
  const imageType = skippedDecorative ? '装饰/封面页' : detectImageTypeFromMarkdown(cleanedMd);

  return {
    ok: true,
    page: pageNumber,
    fileName,
    mimeType: effectiveMime,
    sizeBytes: buf.length,
    imageType,
    skippedDecorative,
    markdown: cleanedMd,
    provider: modelRes?.provider || vision.provider,
    model: modelRes?.model || vision.model,
    fallbackFrom: vision.fallbackFrom,
    fallbackNotice: vision.fallbackFrom ? vision.reason : '',
    latencyMs: modelRes?.latencyMs ?? Date.now() - started,
    usage: modelRes?.usage || null,
  };
}

/**
 * 将单页或多页视觉解析结果幂等回填至原文对应页码锚点下方
 * - style='plain': 匹配 `--- [第 N 页] ---`
 * - style='hlg_markdown': 匹配 `<!-- page N -->`
 */
function spliceVisionSupplementsIntoText(rawText, supplementsByPage, style = 'plain') {
  const entries = Object.entries(supplementsByPage || {})
    .map(([k, v]) => [Math.floor(Number(k)), String(v || '').trim()])
    .filter(([p, v]) => Number.isFinite(p) && p >= 1 && v.length > 0 && !isDecorativeSkipOutput(v))
    .sort((a, b) => a[0] - b[0]);

  if (entries.length === 0) return String(rawText || '');

  let text = String(rawText || '');
  const isHlg = style === 'hlg_markdown';

  for (const [pageNum, md] of entries) {
    const startTag = isHlg
      ? `<!-- vision-page-supplement-start: page ${pageNum} -->`
      : `--- [第 ${pageNum} 页 · 视觉产业链/图表解析开始] ---`;
    const endTag = isHlg
      ? `<!-- vision-page-supplement-end: page ${pageNum} -->`
      : `--- [第 ${pageNum} 页 · 视觉产业链/图表解析结束] ---`;
    const block = isHlg
      ? `${startTag}\n### [第 ${pageNum} 页 · 视觉产业链/图表解析]\n${md}\n${endTag}`
      : `${startTag}\n${md}\n${endTag}`;

    // 幂等替换既有同页视觉块
    const existingRe = new RegExp(
      `${startTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${endTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      'g'
    );
    if (existingRe.test(text)) {
      text = text.replace(existingRe, block);
      continue;
    }

    const pageMarkerRe = isHlg
      ? new RegExp(`<!--\\s*page\\s+${pageNum}\\s*-->`)
      : new RegExp(`---\\s*\\[第\\s*${pageNum}\\s*页\\]\\s*---`);
    const nextAnyMarkerRe = isHlg
      ? /<!--\s*page\s+\d+\s*-->/g
      : /---\s*\[第\s*\d+\s*页\]\s*---/g;

    const match = pageMarkerRe.exec(text);
    if (!match) {
      const prefix = text.trim() ? '\n\n' : '';
      const anchor = isHlg ? `<!-- page ${pageNum} -->\n\n` : `--- [第 ${pageNum} 页] ---\n`;
      text = `${text}${prefix}${anchor}${block}`;
      continue;
    }

    const afterHeaderIdx = match.index + match[0].length;
    nextAnyMarkerRe.lastIndex = afterHeaderIdx;
    const nextMatch = nextAnyMarkerRe.exec(text);
    const insertPos = nextMatch ? nextMatch.index : text.length;

    const before = text.slice(0, insertPos).replace(/\s+$/, '');
    const after = text.slice(insertPos).replace(/^\s+/, '');
    text = after ? `${before}\n\n${block}\n\n${after}` : `${before}\n\n${block}`;
  }

  return text;
}

async function extractPdfVisualPagesWithVision({
  pdfPath = '',
  pdfToken = '',
  base64 = '',
  fileName = 'report.pdf',
  pages = null,
  maxVisionPages = DEFAULT_VISION_PAGES_LIMIT,
  maxScanPages = 120,
  hint = '',
  providerOverride = '',
  cfgOverride = null,
  concurrency = 2,
  onProgress = () => {},
  isCancelled = () => false,
  invokeModelFn = invokeModel,
} = {}) {
  const vision = resolveVisionProvider(providerOverride, cfgOverride);
  if (!vision.available) {
    throw new Error(vision.reason);
  }

  let resolvedPath = '';
  let effectiveFileName = String(fileName || 'report.pdf');
  let tempFileToCleanup = '';

  if (pdfPath && fs.existsSync(pdfPath)) {
    resolvedPath = path.resolve(pdfPath);
  } else if (pdfToken) {
    const cached = resolveCachedPdfPath(pdfToken);
    if (!cached) {
      throw new Error('PDF 临时会话已过期，请重新上传该 PDF 后再执行视觉识图。');
    }
    resolvedPath = cached.filePath;
    effectiveFileName = cached.fileName || effectiveFileName;
  } else if (base64) {
    const { buf } = decodeBase64Payload(base64, MAX_PDF_BYTES);
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('无效的 PDF 文件头。');
    }
    fs.mkdirSync(PDF_CACHE_DIR, { recursive: true });
    tempFileToCleanup = path.join(PDF_CACHE_DIR, `oneshot_${crypto.randomBytes(8).toString('hex')}.pdf`);
    fs.writeFileSync(tempFileToCleanup, buf);
    resolvedPath = tempFileToCleanup;
  } else {
    throw new Error('缺少 PDF 文件来源（需提供 pdfToken、pdfPath 或 base64）。');
  }

  const pageCap = Math.max(1, Math.min(MAX_VISION_PAGES_HARD_CAP, Math.floor(Number(maxVisionPages) || DEFAULT_VISION_PAGES_LIMIT)));
  const warnings = [];
  if (vision.fallbackFrom) warnings.push(vision.reason);

  try {
    let targetPages = Array.isArray(pages)
      ? [...new Set(pages.map((p) => Math.floor(Number(p))).filter((p) => Number.isFinite(p) && p >= 1))].sort((a, b) => a - b)
      : [];

    let scanInfo = null;
    if (targetPages.length === 0) {
      onProgress({ stage: 'vision_scan', detail: '正在扫描 PDF 产业链/图表候选页...' });
      scanInfo = await scanPdfVisualPages(resolvedPath, { maxPages: maxScanPages, recommendedLimit: pageCap });
      targetPages = (scanInfo.recommendedPages || []).slice(0, pageCap);
      if (targetPages.length === 0) {
        return {
          ok: true,
          fileName: effectiveFileName,
          provider: vision.provider,
          model: vision.model,
          fallbackFrom: vision.fallbackFrom,
          scanInfo,
          pagesRequested: [],
          results: [],
          supplementsByPage: {},
          warnings: [...warnings, '未在该 PDF 中检测到明显的产业链图、大图图表或扫描页。'],
        };
      }
    } else if (targetPages.length > MAX_VISION_PAGES_HARD_CAP) {
      warnings.push(`单次最多视觉解析 ${MAX_VISION_PAGES_HARD_CAP} 页，已截取前 ${MAX_VISION_PAGES_HARD_CAP} 页。`);
      targetPages = targetPages.slice(0, MAX_VISION_PAGES_HARD_CAP);
    }

    if (isCancelled()) throw new Error('任务已取消');

    onProgress({
      stage: 'vision_render',
      detail: `正在高清渲染第 ${targetPages.join('、')} 页（共 ${targetPages.length} 页）...`,
    });
    const renderedRes = await renderPdfPagesToImages(resolvedPath, targetPages, { dpi: 150, maxDim: 1600 });
    const renderedPages = renderedRes.rendered || [];

    const results = new Array(renderedPages.length);
    const supplementsByPage = {};
    let completed = 0;
    const workerCount = Math.max(1, Math.min(3, Math.floor(Number(concurrency) || 2), renderedPages.length));
    let cursor = 0;

    async function worker() {
      while (cursor < renderedPages.length) {
        if (isCancelled()) throw new Error('任务已取消');
        const idx = cursor++;
        const item = renderedPages[idx];
        onProgress({
          stage: 'vision_analyze',
          page: item.page,
          completed,
          total: renderedPages.length,
          detail: `正在识图第 ${item.page} 页（${completed + 1}/${renderedPages.length}${item.titleHint ? ` · ${item.titleHint.slice(0, 26)}` : ''}）...`,
        });
        try {
          const analyzed = await analyzeReportImageWithVision({
            base64: item.base64,
            mimeType: item.mimeType,
            fileName: effectiveFileName,
            pageNumber: item.page,
            pageContextText: item.pageTextSnippet || '',
            hint,
            providerOverride: vision.provider,
            cfgOverride,
            invokeModelFn,
          });
          results[idx] = {
            page: item.page,
            status: analyzed.skippedDecorative ? 'skipped' : 'ok',
            imageType: analyzed.imageType,
            titleHint: item.titleHint || '',
            markdown: analyzed.markdown,
            provider: analyzed.provider,
            model: analyzed.model,
            latencyMs: analyzed.latencyMs,
            width: item.width,
            height: item.height,
          };
          if (!analyzed.skippedDecorative && analyzed.markdown) {
            supplementsByPage[String(item.page)] = analyzed.markdown;
          }
        } catch (err) {
          results[idx] = {
            page: item.page,
            status: 'error',
            imageType: '',
            titleHint: item.titleHint || '',
            markdown: '',
            error: err?.message || String(err),
          };
          warnings.push(`第 ${item.page} 页视觉解析失败：${err?.message || String(err)}`);
        } finally {
          completed += 1;
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    return {
      ok: true,
      fileName: effectiveFileName,
      provider: vision.provider,
      model: vision.model,
      fallbackFrom: vision.fallbackFrom,
      scanInfo,
      pagesRequested: targetPages,
      results,
      supplementsByPage,
      analyzedCount: Object.keys(supplementsByPage).length,
      warnings,
    };
  } finally {
    if (tempFileToCleanup) {
      try {
        if (fs.existsSync(tempFileToCleanup)) fs.unlinkSync(tempFileToCleanup);
      } catch {
        // ignore
      }
    }
  }
}

module.exports = {
  IMAGE_EXTS,
  MAX_IMAGE_BYTES,
  MAX_VISION_PAGES_HARD_CAP,
  DEFAULT_VISION_PAGES_LIMIT,
  isImageFileName,
  detectImageMimeFromBuffer,
  decodeBase64Payload,
  resolveVisionProvider,
  findPdfVisionPython,
  hasPdfRenderer,
  getVisionStatus,
  cachePdfBufferForVision,
  resolveCachedPdfPath,
  cleanupOrphanPdfVisionCacheFiles,
  PDF_CACHE_DIR,
  PDF_CACHE_TTL_MS,
  scanPdfVisualPages,
  renderPdfPagesToImages,
  buildReportVisionPrompts,
  analyzeReportImageWithVision,
  spliceVisionSupplementsIntoText,
  extractPdfVisualPagesWithVision,
};
