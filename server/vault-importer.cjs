'use strict';

/**
 * 本地存量知识库一键扫描与批量分诊导入引擎（Vault Batch Importer）
 *
 * 面向“朋友已有 Obsidian / Notion 导出目录 / 本地研报 PDF 文件夹”的一键迁移场景：
 * 1) 递归扫描全目录（自动跳过 .git / .obsidian / node_modules / assets / backups），统计文件清单、字数与扫描 PDF 预警；
 * 2) 智能分诊 + 自动分块批处理（每批 ~18,000 字；超长单文档自动分段 Map 提炼，不截断丢中间）；
 * 3) 动态滚雪球去重（前一批提炼出的新卡主题自动传入后一批，防止 100 篇老笔记重复建卡）；
 * 4) 所有结果汇总进「情报候选收件箱（Intel Inbox）」，支持多选后走一次合并 Diff 确认门一键全量落库！
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { extractDocumentText } = require('./doc-extractor.cjs');
const { loadWorkspace } = require('./knowledge-store.cjs');
const { runAiIngestion } = require('./ai-ingestor.cjs');
const { beginProgress, digest } = require('./hlg-progress.cjs');
const { stateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');

const SKIP_DIRS = new Set([
  '.git',
  '.obsidian',
  '.trash',
  '.vscode',
  '.idea',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'backups',
  'assets',
  'images',
  'attachments',
]);

const SUPPORTED_EXTS = new Set(['.md', '.markdown', '.txt', '.pdf', '.docx', '.html', '.htm']);

function inboxPath() {
  return stateFile('intel-hub-inbox.local.json');
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function todayISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function looksLikeYamlFrontmatterBody(rawBlock) {
  const lines = String(rawBlock || '').split(/\r?\n/);
  let hasKeyValue = false;
  let inBlockScalarOrList = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^[ \t]+/.test(line)) {
      if (hasKeyValue || inBlockScalarOrList) continue;
      return false;
    }
    if (/^[A-Za-z0-9_\-\u4e00-\u9fa5][A-Za-z0-9_.\-\s\u4e00-\u9fa5]{0,63}[ \t]*:(?:[ \t]+.*|[ \t]*)$/.test(line)) {
      hasKeyValue = true;
      inBlockScalarOrList = /:[ \t]*(?:[|>][-+]?[0-9]*|[ \t]*)$/.test(line);
      continue;
    }
    if (inBlockScalarOrList && /^-[ \t]+/.test(line)) {
      continue;
    }
    return false;
  }
  return hasKeyValue;
}

function stripYamlFrontmatter(md) {
  const raw = String(md || '');
  const s = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const openMatch = /^---[ \t]*\r?\n/.exec(s);
  if (!openMatch) {
    return s.trim();
  }
  const rest = s.slice(openMatch[0].length);
  const closeMatch = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closeMatch) {
    return s.trim();
  }
  const frontmatterBody = rest.slice(0, closeMatch.index);
  if (!looksLikeYamlFrontmatterBody(frontmatterBody)) {
    return s.trim();
  }
  return rest.slice(closeMatch.index + closeMatch[0].length).trim();
}

function guessFileTrack(relPath, contentSample = '') {
  const text = `${relPath} ${contentSample.slice(0, 1200)}`;
  const methodScore = (
    text.match(/方法论|体系|框架|策略|交易纪律|风控|止损|仓位|周期|估值方法|原则|规律|心法|复盘总结|行为金融|技术分析|均线|趋势线|量价/g) || []
  ).length;
  const cogScore = (
    text.match(/财报|季报|营收|毛利率|产能|订单|出货|产业链|调研|纪要|公告|半导体|光模块|算力|机器人|医药|储能|电网|涨价|渗透率|指引|CapEx/gi) || []
  ).length;
  if (methodScore >= 3 && cogScore >= 3) return 'both';
  if (methodScore > cogScore + 1) return 'methodology';
  if (cogScore > 0) return 'cognition';
  return 'both';
}

function scanLocalVault(dirPath, maxFiles = 300) {
  const rawDir = String(dirPath || '').trim();
  if (!rawDir) throw new Error('请填写要扫描的本地知识库文件夹绝对路径');
  const root = path.resolve(rawDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`目录不存在或不是有效文件夹：${root}`);
  }

  const files = [];
  let skippedDirs = 0;

  function walk(curDir, depth) {
    if (depth > 8 || files.length >= maxFiles) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) {
          skippedDirs += 1;
          continue;
        }
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        let stat;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size < 80 || stat.size > 25 * 1024 * 1024) continue;

        const relPath = path.relative(root, full).replace(/\\/g, '/');
        let sample = '';
        if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
          try {
            sample = fs.readFileSync(full, 'utf8').slice(0, 1200);
          } catch {}
        }
        const suggestedTrack = guessFileTrack(relPath, sample);
        files.push({
          relPath,
          name: entry.name,
          ext,
          sizeBytes: stat.size,
          modifiedAt: new Date(stat.mtimeMs).toISOString().slice(0, 10),
          suggestedTrack,
        });
      }
    }
  }

  walk(root, 0);
  files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.relPath.localeCompare(b.relPath));

  const byExt = {};
  for (const f of files) byExt[f.ext] = (byExt[f.ext] || 0) + 1;

  return {
    ok: true,
    rootDir: root,
    totalFiles: files.length,
    truncated: files.length >= maxFiles,
    skippedDirs,
    byExt,
    totalSizeKb: Math.round(files.reduce((s, f) => s + f.sizeBytes, 0) / 1024),
    files,
  };
}

const { sourceIdentity, planRanges, coverageReport } = require('./source-coverage.cjs');
const { normalizeCandidateFields, candidateScore } = require('./kb/kb-candidate.cjs');
const { candidateRelations } = require('./kb/kb-relations.cjs');

// One source per request, so every card has one unambiguous file hash and version.
function packDocsIntoBatches(docs, maxCharsPerBatch = 20000) {
  return docs.flatMap(doc => {
    const ranges = planRanges(doc.text, maxCharsPerBatch, Math.min(600, Math.floor(maxCharsPerBatch / 10)));
    doc.coverage = coverageReport(doc.text, ranges, { input: doc.inputCoverage });
    return ranges.map((range, i) => ({
      labels: [doc.relPath + (ranges.length > 1 ? ' (第' + (i + 1) + '/' + ranges.length + '段)' : '')],
      text: doc.text.slice(range.start, range.end),
      origin: { ...(doc.origin || sourceIdentity(doc.text, doc.relPath)), coverage: { ...doc.coverage, current: range } },
      range,
    }));
  });
}

function pickVaultHlgPayload(rawObj) {
  const extra = {};
  if (rawObj?.hlgRationale) extra.hlgRationale = rawObj.hlgRationale;
  if (rawObj?.hlgStagingId) extra.hlgStagingId = rawObj.hlgStagingId;
  if (rawObj?.hlgSourceId) extra.hlgSourceId = rawObj.hlgSourceId;
  if (rawObj?.subsystem) extra.subsystem = rawObj.subsystem;
  if (rawObj?.marketRegime) extra.marketRegime = rawObj.marketRegime;
  if (rawObj?.timeframe) extra.timeframe = rawObj.timeframe;
  return { ...extra, ...normalizeCandidateFields(rawObj), ...candidateRelations(rawObj) };
}

function pickVaultHlgMeta(rawObj) {
  const meta = {};
  if (rawObj?.versionChange) meta.versionChange = rawObj.versionChange;
  if (rawObj?.hlgRationale) meta.hlgRationale = rawObj.hlgRationale;
  if (rawObj?.hlgStagingId) meta.hlgStagingId = rawObj.hlgStagingId;
  if (rawObj?.hlgSourceId) meta.hlgSourceId = rawObj.hlgSourceId;
  if (Array.isArray(rawObj?.hlgConcernTags) && rawObj.hlgConcernTags.length) meta.hlgConcernTags = rawObj.hlgConcernTags;
  if (Array.isArray(rawObj?.hlgAuditWarnings) && rawObj.hlgAuditWarnings.length) meta.hlgAuditWarnings = rawObj.hlgAuditWarnings;
  return meta;
}

function makeCandidate(targetLibrary, kind, rawObj, sourceTag) {
  const cid = `vcand-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  const hlgExtra = pickVaultHlgPayload(rawObj);
  const hlgMeta = pickVaultHlgMeta(rawObj);
  if (targetLibrary === 'cognition' && kind === 'new_card') {
    return {
      cid,
      targetLibrary: 'cognition',
      kind: 'new_card',
      action: 'cognition.createCard',
      title: rawObj.title || '未命名认知候选卡',
      subtitle: `${rawObj.evidenceLevel || '未定级'} · ${rawObj.categoryTag || '本地知识库导入'}`,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        title: rawObj.title || '',
        categoryTag: rawObj.categoryTag || '存量知识库迁移',
        batchName: rawObj.batchName || sourceTag,
        facts: rawObj.facts || '',
        source: rawObj.source || sourceTag,
        evidenceLevel: rawObj.evidenceLevel || '',
        industryImplications: rawObj.industryImplications || '',
        aShareMapping: rawObj.aShareMapping || '',
        confidence: rawObj.confidence || '',
        invalidationConditions: rawObj.invalidationConditions || '',
        relatedMethodIds: '',
        relatedCognitionIds: '',
        ...hlgExtra,
      },
    };
  }
  if (targetLibrary === 'cognition' && kind === 'amendment') {
    return {
      cid,
      targetLibrary: 'cognition',
      kind: 'amendment',
      action: 'cognition.appendAmendment',
      title: `增订认知卡 ${rawObj.cardId} · ${rawObj.cardTitle || ''}`,
      subtitle: rawObj.batchNote || sourceTag,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        cardId: rawObj.cardId,
        batchNote: rawObj.batchNote || sourceTag,
        content: rawObj.content || '',
        ...hlgExtra,
      },
    };
  }
  if (targetLibrary === 'methodology' && kind === 'new_card') {
    return {
      cid,
      targetLibrary: 'methodology',
      kind: 'new_card',
      action: 'methodology.createCard',
      title: `${rawObj.system || '综合'}（${rawObj.topic || '未命名方法论'}）`,
      subtitle: `初始可信度 ${candidateScore(rawObj.credibility) ?? '未评级'}`,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        system: rawObj.system || '投研框架',
        topic: rawObj.topic || '',
        batchNote: rawObj.batchNote || sourceTag,
        coreThesis: rawObj.coreThesis || '',
        logicChain: rawObj.logicChain || '',
        applicableConditions: rawObj.applicableConditions || '',
        invalidationSignals: rawObj.invalidationSignals || '',
        historicalCases: rawObj.historicalCases || '待实盘验证补充',
        credibility: candidateScore(rawObj.credibility),
        source: rawObj.source || sourceTag,
        ...hlgExtra,
      },
    };
  }
  if (targetLibrary === 'methodology' && kind === 'amendment') {
    return {
      cid,
      targetLibrary: 'methodology',
      kind: 'amendment',
      action: 'methodology.appendAmendment',
      title: `增订方法论卡片 ${rawObj.cardId} · ${rawObj.cardTitle || ''}`,
      subtitle: rawObj.batchNote || sourceTag,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        cardId: rawObj.cardId,
        batchNote: rawObj.batchNote || sourceTag,
        content: rawObj.content || '',
        ...hlgExtra,
      },
    };
  }
  return {
    cid,
    targetLibrary: 'methodology',
    kind: 'conflict',
    action: 'methodology.createConflict',
    title: `冲突候选：${rawObj.title || '新冲突'}`,
    subtitle: rawObj.sides || '',
    status: 'pending',
    sourceTag,
    ...hlgMeta,
    payload: {
      title: rawObj.title || '',
      sides: rawObj.sides || '',
      conflictPoint: rawObj.conflictPoint || '',
      resolution: rawObj.resolution || '',
      ...hlgExtra,
    },
  };
}

const VALID_EXTRACT_MODES = new Set(['fast_ai', 'hlg_deep', 'hlg_handoff']);

async function runVaultBatchImport(options, deps = {}) {
  const state = { model: deps.model, workspace: deps.workspace };
  try {
    return await importVault(options, state);
  } finally {
    state.journal?.close();
  }
}

async function importVault({
  dirPath,
  selectedRelPaths = [],
  mode = 'auto', // 'auto' | 'cognition' | 'methodology' | 'both'
  extractMode = 'fast_ai', // 'fast_ai' | 'hlg_deep' | 'hlg_handoff'
  providerOverride,
  onProgress = () => {},
  isCancelled = () => false,
  signal = null,
}, state) {
  const checkCancel = () => {
    if (signal?.aborted || (typeof isCancelled === 'function' && isCancelled())) {
      const err = new Error('存量本地知识库批量导入任务已被用户取消');
      err.code = 'CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
  };

  checkCancel();
  const safeExtractMode = VALID_EXTRACT_MODES.has(extractMode) ? extractMode : 'fast_ai';
  const scan = scanLocalVault(dirPath, 300);
  const selectedSet = Array.isArray(selectedRelPaths) && selectedRelPaths.length > 0 ? new Set(selectedRelPaths) : null;
  const targetFiles = selectedSet ? scan.files.filter((f) => selectedSet.has(f.relPath)) : scan.files.slice(0, 40);

  if (targetFiles.length === 0) {
    throw new Error('未选中任何可导入文件');
  }

  const batchTag = `${todayISO()} 存量库导入（${path.basename(scan.rootDir)}）`;
  const candidates = [];
  const discarded = [];
  const summariesCog = [];
  const summariesMethod = [];
  const errors = [];
  const rawItems = [];
  const hlgSources = [];
  const handoffTasks = [];

  if (safeExtractMode === 'hlg_deep' || safeExtractMode === 'hlg_handoff') {
    const { runHlgIngestionJob, HLG_NATIVE_INGEST_EXTS } = require('./hlg-bridge.cjs');
    const hlgMode = safeExtractMode === 'hlg_handoff' ? 'handoff' : 'api';

    for (let i = 0; i < targetFiles.length; i++) {
      checkCancel();
      const f = targetFiles[i];
      const full = path.join(scan.rootDir, f.relPath);
      const route = mode === 'auto' ? f.suggestedTrack : mode;
      const targetLib = route === 'methodology' ? 'methodology' : route === 'cognition' ? 'cognition' : 'both';

      onProgress({
        stage: `深度解析 (${hlgMode === 'handoff' ? '离线分析包' : '深度流水线'}) 处理 (${i + 1}/${targetFiles.length})：${f.relPath}`,
      });

      try {
        let hlgInput = {};
        let previewText = '';
        if (HLG_NATIVE_INGEST_EXTS.has(f.ext)) {
          // Pass real local file path directly so PDF/DOCX/MD gets native HLG layout extraction
          hlgInput = { filePath: full, fileName: f.name };
          if (f.ext === '.md' || f.ext === '.txt') {
            try {
              previewText = stripYamlFrontmatter(fs.readFileSync(full, 'utf8'));
            } catch {}
          }
        } else {
          let text = '';
          if (f.ext === '.html' || f.ext === '.htm') {
            const buf = fs.readFileSync(full);
            const ex = await extractDocumentText({ fileName: f.name, base64: buf.toString('base64') });
            text = ex.text || '';
          } else {
            text = stripYamlFrontmatter(fs.readFileSync(full, 'utf8'));
          }
          if (text.trim().length < 80) continue;
          previewText = text;
          hlgInput = { fileName: `${path.basename(f.name, f.ext)}.md`, sourceText: text };
        }

        const res = await runHlgIngestionJob({
          targetLibrary: targetLib,
          ...hlgInput,
          meta: {
            sourceName: f.relPath,
            batchNote: batchTag,
          },
          mode: hlgMode,
          providerOverride,
          onProgress: (p) =>
            onProgress({
              stage: `深度解析 (${i + 1}/${targetFiles.length}) ${f.name} · ${p.detail || p.stage}`,
            }),
          isCancelled,
          signal,
        });

        const charLen = res.hlgStats?.charCount || res.auditTrail?.sourceChars || previewText.length;
        rawItems.push({
          itemKey: `vault:${crypto.createHash('sha1').update(full).digest('hex').slice(0, 12)}`,
          channel: 'local_folder',
          sourceName: `本地知识库 · ${path.basename(scan.rootDir)}`,
          sourceId: res.sourceId || scan.rootDir,
          route,
          title: f.relPath,
          author: '本地存量知识库（深度解析）',
          publishedAt: '', fileModifiedAt: f.modifiedAt,
          date: '',
          url: '',
          tags: ['存量库导入', safeExtractMode, f.ext],
          wordCount: charLen,
          excerpt: (previewText || f.relPath).replace(/\s+/g, ' ').slice(0, 180),
          content: previewText.slice(0, 4000),
        });

        if (hlgMode === 'handoff') {
          handoffTasks.push({
            relPath: f.relPath,
            targetLibrary: targetLib,
            sourceId: res.sourceId,
            stage: res.stage,
            taskFile: res.taskFile,
            taskFiles: res.taskFiles,
            batches: res.batches || [],
            batchId: res.batchId || '',
            graphHash: res.graphHash || '',
            subBatchCount: res.subBatchCount,
            taskPreview: res.taskPreview || null,
            preAuditWarnings: res.preAuditWarnings || [],
            hlgStats: res.hlgStats || {},
          });
          summariesCog.push(`${f.name} -> ${res.stage === 'extract_hlg' ? '深度机理抽取' : res.stage} (${path.basename(res.taskFile || '')})`);
        } else {
          if (res.result?.hlgMeta) {
            hlgSources.push({ relPath: f.relPath, ...res.result.hlgMeta });
          }
          const byLib = res.result?.hlgMeta?.byLibrary;
          const cogCards =
            route === 'cognition' || route === 'both'
              ? Array.isArray(byLib?.cognition)
                ? byLib.cognition
                : targetLib === 'cognition'
                ? res.result.newCards || []
                : []
              : [];
          const methCards =
            route === 'methodology' || route === 'both'
              ? Array.isArray(byLib?.methodology)
                ? byLib.methodology
                : targetLib === 'methodology'
                ? res.result.newCards || []
                : []
              : [];

          for (const c of cogCards) candidates.push(makeCandidate('cognition', 'new_card', c, batchTag));
          for (const m of methCards) candidates.push(makeCandidate('methodology', 'new_card', m, batchTag));
          for (const cf of res.result?.conflicts || []) {
            candidates.push(makeCandidate('methodology', 'conflict', cf, batchTag));
          }
          for (const d of res.result?.discarded || []) {
            discarded.push({ targetLibrary: targetLib === 'methodology' ? 'methodology' : 'cognition', ...d });
          }
          if (res.result?.summary) {
            if (route === 'methodology') summariesMethod.push(res.result.summary);
            else summariesCog.push(res.result.summary);
          }
        }
      } catch (err) {
        if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
        errors.push(`深度解析处理 ${f.relPath} 失败: ${err.message}`);
      }
    }

    checkCancel();

    const batchRecord = {
      id: `vault-${Date.now().toString(36)}`,
      createdAt: nowOffsetISO(),
      date: todayISO(),
      sinceDate: todayISO(),
      trigger: 'vault_import',
      runAi: true,
      stats: {
        totalFetched: rawItems.length,
        freshCount: rawItems.length,
        byChannel: { zsxq: 0, wechat: 0, local_folder: rawItems.length, public_feed: 0, rss: 0, manual_url: 0 },
        candidateCount: candidates.length,
        cognitionCandidateCount: candidates.filter((c) => c.targetLibrary === 'cognition').length,
        methodologyCandidateCount: candidates.filter((c) => c.targetLibrary === 'methodology').length,
        discardedCount: discarded.length,
      },
      aiSummaries: {
        cognition: summariesCog.join('；'),
        methodology: summariesMethod.join('；'),
      },
      aiMeta: {
        provider: providerOverride || '',
        extractMode: safeExtractMode,
        hlgSources,
        handoffTasks,
      },
      sentimentDigest: null,
      candidates,
      discarded: discarded.slice(0, 60),
      rawItems: rawItems.slice(0, 80),
      errors,
    };

    let inbox = { batches: [], updatedAt: null };
    try {
      if (fs.existsSync(inboxPath())) inbox = JSON.parse(fs.readFileSync(inboxPath(), 'utf8'));
    } catch {}
    inbox.batches = [batchRecord, ...(inbox.batches || [])].slice(0, 20);
    inbox.updatedAt = nowOffsetISO();
    fs.writeFileSync(inboxPath(), JSON.stringify(inbox, null, 2) + '\n', 'utf8');

    return { ok: true, batch: batchRecord };
  }

  onProgress({ stage: `正在解析 ${targetFiles.length} 份本地文档原文...` });

  const cogDocs = [];
  const methodDocs = [];

  for (let i = 0; i < targetFiles.length; i++) {
    checkCancel();
    const f = targetFiles[i];
    const full = path.join(scan.rootDir, f.relPath);
    try {
      let text = '';
      let inputCoverage;
      const buf = fs.readFileSync(full);
      const origin = sourceIdentity(buf, f.relPath);
      if (f.ext === '.pdf' || f.ext === '.docx' || f.ext === '.html' || f.ext === '.htm') {
        const ex = await extractDocumentText({ fileName: f.name, base64: buf.toString('base64') });
        text = ex.text || '';
        inputCoverage = ex.coverage;
        if (ex.warnings?.length) errors.push(`${f.relPath}: ${ex.warnings.join('；')}`);
      } else {
        text = stripYamlFrontmatter(buf.toString('utf8'));
      }
      if (text.trim().length < 20) { errors.push(f.relPath + ' 提取正文不足 20 字，待人工复核。'); continue; }

      const route = mode === 'auto' ? f.suggestedTrack : mode;
      const docObj = { origin, inputCoverage, relPath: f.relPath, name: f.name, modifiedAt: f.modifiedAt, text, route };
      if (route === 'cognition' || route === 'both') cogDocs.push(docObj);
      if (route === 'methodology' || route === 'both') methodDocs.push(docObj);

      rawItems.push({
        itemKey: `vault:${crypto.createHash('sha1').update(full).digest('hex').slice(0, 12)}`,
        channel: 'local_folder',
        sourceName: `本地知识库 · ${path.basename(scan.rootDir)}`,
        sourceId: scan.rootDir,
        route,
        title: f.relPath,
        author: '本地存量知识库',
        publishedAt: '', fileModifiedAt: f.modifiedAt,
        date: '',
        url: '',
        tags: ['存量库导入', f.ext],
        sourceSha256: origin.sourceSha256, acquiredAt: origin.acquiredAt,
        wordCount: text.length,
        excerpt: text.replace(/\s+/g, ' ').slice(0, 180),
        content: text.slice(0, 4000),
      });
    } catch (err) {
      errors.push(`读取 ${f.relPath} 失败: ${err.message}`);
    }
  }

  const ws = state.workspace || loadWorkspace();

  const cogBatches = packDocsIntoBatches(cogDocs, 20000);
  const methodBatches = packDocsIntoBatches(methodDocs, 20000);
  const sourceRuns = [...cogBatches, ...methodBatches].map(({ labels, origin, range }, i) => ({
    track: i < cogBatches.length ? 'cognition' : 'methodology', labels, sourceSha256: origin.sourceSha256,
    range, totalChars: origin.coverage.totalChars,
  }));
  const totalSteps = cogBatches.length + methodBatches.length;
  const journal = state.journal = totalSteps > 1 ? beginProgress([
    'vault', scan.rootDir, providerOverride, sourceRuns,
    [...cogBatches, ...methodBatches].map(b => digest(b.text)),
  ], rawItems[0].acquiredAt) : null;
  const delivered = new Set();
  if (journal) {
    for (const item of rawItems) {
      item.acquiredAt = journal.save('receipt:' + item.sourceSha256, item.acquiredAt);
    }
    const previous = fs.existsSync(inboxPath()) ? JSON.parse(fs.readFileSync(inboxPath(), 'utf8')) : {};
    for (const b of previous.batches || []) {
      for (const part of b.sourceRuns || []) {
        if (part.deliveryId && !part.range?.failed) delivered.add(part.deliveryId);
      }
    }
    sourceRuns.forEach((part, i) => {
      part.deliveryId = journal.run + ':' + i;
      part.alreadyDelivered = delivered.has(part.deliveryId) || !!journal.read('delivered:' + i);
    });
  }
  let stepDone = 0;

  // 滚雪球去重记忆：记录前序批次已生成的候选标题
  const extractedCogTitles = [];
  for (let i = 0; i < cogBatches.length; i++) {
    checkCancel();
    stepDone += 1;
    const cb = cogBatches[i];
    onProgress({ stage: `AI 正在提纯行业认知批次 (${stepDone}/${totalSteps})：${cb.labels.slice(0, 2).join('、')}...` });
    try {
      const priorHint =
        extractedCogTitles.length > 0
          ? `本轮前面批次已提取以下候选认知卡，请勿重复生成：${extractedCogTitles.join('；')}。`
          : '';
      const res = await runAiIngestion({
        targetLibrary: 'cognition',
        workspace: ws,
        sourceText: cb.text,
        meta: {
          ...cb.origin,
          batchNote: batchTag,
          hint: `这是用户存量本地知识库批量迁移导入。严格区分客观事实与主观映射，标注 A/B/C 证据等级与失效条件。${priorHint}`,
        },
        providerOverride,
      }, state.model, journal);
      sourceRuns[stepDone - 1].resumed = res.auditTrail.parts.some(p => p.resumed);
      if (sourceRuns[stepDone - 1].alreadyDelivered) {
        extractedCogTitles.push(...res.result.newCards.map(c => c.title).filter(Boolean));
        continue;
      }
      if (res.result.summary) summariesCog.push(res.result.summary);
      for (const c of res.result.newCards || []) {
        candidates.push(makeCandidate('cognition', 'new_card', c, batchTag));
        if (c.title) extractedCogTitles.push(c.title);
      }
      for (const a of res.result.amendments || []) {
        if (a.valid !== false) candidates.push(makeCandidate('cognition', 'amendment', a, batchTag));
      }
      for (const d of res.result.discarded || []) discarded.push({ targetLibrary: 'cognition', ...d });
    } catch (err) {
      if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
      cb.range.failed = true;
      cb.range.reason = String(err.message).slice(0, 200);
      errors.push(`认知批次 ${i + 1} AI 提纯失败: ${err.message}`);
    }
  }

  const extractedMethodTopics = [];
  for (let i = 0; i < methodBatches.length; i++) {
    checkCancel();
    stepDone += 1;
    const mb = methodBatches[i];
    onProgress({ stage: `AI 正在提纯方法论批次 (${stepDone}/${totalSteps})：${mb.labels.slice(0, 2).join('、')}...` });
    try {
      const priorHint =
        extractedMethodTopics.length > 0
          ? `本轮前面批次已提取以下方法论候选，请勿重复生成：${extractedMethodTopics.join('；')}。`
          : '';
      const res = await runAiIngestion({
        targetLibrary: 'methodology',
        workspace: ws,
        sourceText: mb.text,
        meta: {
          ...mb.origin,
          batchNote: batchTag,
          hint: `这是用户存量本地知识库批量迁移导入。严控方法论纯度，每张卡必须具备可证伪的失效信号，与库内既有卡高度相似则走增订。${priorHint}`,
        },
        providerOverride,
      }, state.model, journal);
      sourceRuns[stepDone - 1].resumed = res.auditTrail.parts.some(p => p.resumed);
      if (sourceRuns[stepDone - 1].alreadyDelivered) {
        extractedMethodTopics.push(...res.result.newCards.map(c => c.topic).filter(Boolean));
        continue;
      }
      if (res.result.summary) summariesMethod.push(res.result.summary);
      for (const c of res.result.newCards || []) {
        candidates.push(makeCandidate('methodology', 'new_card', c, batchTag));
        if (c.topic) extractedMethodTopics.push(c.topic);
      }
      for (const a of res.result.amendments || []) {
        if (a.valid !== false) candidates.push(makeCandidate('methodology', 'amendment', a, batchTag));
      }
      for (const cf of res.result.conflicts || []) {
        candidates.push(makeCandidate('methodology', 'conflict', cf, batchTag));
      }
      for (const d of res.result.discarded || []) discarded.push({ targetLibrary: 'methodology', ...d });
    } catch (err) {
      if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
      mb.range.failed = true;
      mb.range.reason = String(err.message).slice(0, 200);
      errors.push(`方法论批次 ${i + 1} AI 提纯失败: ${err.message}`);
    }
  }

  checkCancel();

  const batchRecord = {
    id: `vault-${Date.now().toString(36)}`,
    createdAt: nowOffsetISO(),
    date: todayISO(),
    sinceDate: todayISO(),
    trigger: 'vault_import',
    runAi: true,
    stats: {
      totalFetched: rawItems.length,
      freshCount: rawItems.length,
      byChannel: { zsxq: 0, wechat: 0, local_folder: rawItems.length, public_feed: 0, rss: 0, manual_url: 0 },
      candidateCount: candidates.length,
      cognitionCandidateCount: candidates.filter((c) => c.targetLibrary === 'cognition').length,
      methodologyCandidateCount: candidates.filter((c) => c.targetLibrary === 'methodology').length,
      discardedCount: discarded.length,
    },
    aiSummaries: {
      cognition: summariesCog.join('；'),
      methodology: summariesMethod.join('；'),
    },
    aiMeta: { provider: providerOverride || '', extractMode: safeExtractMode },
    sentimentDigest: null,
    candidates,
    discarded: discarded.slice(0, 60),
    rawItems, sourceRuns,
    errors,
  };

  // 直接并入 Intel Hub 候选收件箱，统一走批量勾选 + 合并 Diff 确认门！
  let inbox = { batches: [], updatedAt: null };
  try {
    if (fs.existsSync(inboxPath())) inbox = JSON.parse(fs.readFileSync(inboxPath(), 'utf8'));
  } catch {}
  inbox.batches = [batchRecord, ...(inbox.batches || [])].slice(0, 20);
  inbox.updatedAt = nowOffsetISO();
  atomicWriteFileSync(inboxPath(), JSON.stringify(inbox, null, 2) + '\n', 'utf8');
  if (journal) {
    if (sourceRuns.some(r => r.range.failed)) {
      sourceRuns.forEach((r, i) => {
        if (!r.range.failed) journal.save('delivered:' + i, true);
      });
    } else journal.finish();
  }

  return { ok: true, batch: batchRecord };
}

module.exports = {
  stripYamlFrontmatter,
  scanLocalVault,
  makeCandidate,
  packDocsIntoBatches,
  runVaultBatchImport,
};
