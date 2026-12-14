'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { parseFrontmatter, stringifyFrontmatter } = require('../kb/kb-yaml.cjs');
const { createIndustryStudioStore, studioError, requireId, hasResearchContent, applyProposalItems } = require('./store.cjs');
const visionAssets = require('./vision-assets.cjs');
const { fetchFundamentalsSnapshots, attachFundamentalsSnapshots } = require('./fundamentals.cjs');
const ai = require('./ai.cjs');
const { factTargetId } = require('./audit.cjs');
const { MODES, object, string, topicSlug } = require('./schema.cjs');

const BASE = '/api/industry-studio';
const MAX_BODY_BYTES = 35 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const DOCX_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const AUTO_START = '<!-- AUTO-GENERATED:START -->';
const AUTO_END = '<!-- AUTO-GENERATED:END -->';
const publishingTopics = new Set();
const PROJECT_ROUTES = {
  '': ['GET', 'PUT', 'DELETE'],
  'scan-pdf': ['POST'],
  'ingest-extract': ['POST'],
  'merge-apply': ['POST'],
  'merge-dismiss': ['POST'],
  'enrich-fundamentals': ['POST'],
  'images/upload': ['POST'],
  'promote/preview': ['POST'],
  'promote/commit': ['POST'],
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || MAX_BODY_BYTES);
  let size = 0;
  let exceeded = false;
  const raw = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) {
      exceeded = true;
      raw.length = 0;
      continue;
    }
    if (!exceeded) raw.push(bytes);
  }
  if (exceeded) throw studioError(413, `请求体超过 ${(limit / (1024 * 1024)).toFixed(0)}MB 限制。`);
  return raw.length ? JSON.parse(Buffer.concat(raw).toString('utf8')) : {};
}

async function bodyFor(req, ctx) {
  try {
    const body = await (ctx.readJsonBody || readBody)(req, MAX_BODY_BYTES);
    if (object(body) !== body) throw new Error('请求体必须是 JSON 对象。');
    return body;
  } catch (error) {
    if (/超过.*MB.*限制|payload too large|too large/i.test(error.message)) throw studioError(413, error.message);
    if (error.statusCode) throw error;
    throw studioError(400, error.message);
  }
}

function readProject(store, id) {
  const project = store.getProject(id);
  if (!project) throw studioError(404, '未找到产业链工作室。');
  return project;
}

function reorderAppendedImages(draft, images) {
  let order = draft.chainImages.reduce((max, image) => Math.max(max, image.sortOrder ?? 0), 0) + 1;
  for (const image of images) draft.chainImages.push({ ...image, sortOrder: order++ });
}

function imageDependencies(ctx, warnings) {
  return { ...(ctx.vision ? { vision: ctx.vision } : {}), warnings };
}

async function ingestExtract(store, id, request, ctx) {
  const { mode, sourceName, sourceKind, sourceText, pdfToken, pdfBase64, visionPages,
    disableVision, autoSelectVisionPages, hint, provider } = request;
  if (!MODES.includes(mode) || !string(sourceName)) throw studioError(400, '请提供来源名称和有效的提取模式。');
  const runPdfVision = Boolean(string(pdfToken) || string(pdfBase64)) && visionAssets.pdfVisionRequested(request);
  if (!string(sourceText) && !runPdfVision) throw studioError(400, '请提供资料正文或选择 PDF 视觉页。');
  const warnings = [];
  let addedImages = [];
  let effectiveText = string(sourceText);
  try {
    if (runPdfVision) {
      try {
        const visual = await visionAssets.extractAndPersistPdfChainImages({
          imagesDir: store.imagesDir, studioId: id, fileName: sourceName, pdfToken, pdfBase64, visionPages,
          disableVision, autoSelectVisionPages, hint, provider,
        }, imageDependencies(ctx));
        addedImages = visual.images;
        warnings.push(...visual.warnings);
        const vision = require('../report-vision-extractor.cjs');
        const style = /<!--\s*page\s+\d+\s*-->/i.test(effectiveText) ? 'hlg_markdown' : 'plain';
        effectiveText = (ctx.vision?.spliceVisionSupplementsIntoText || vision.spliceVisionSupplementsIntoText)(
          effectiveText, visual.supplementsByPage, style,
        );
      } catch (error) {
        warnings.push('PDF 视觉图表处理失败：' + error.message);
        if (!effectiveText) throw studioError(422, warnings.at(-1));
      }
    }

    const input = { sourceName, sourceKind, sourceText: effectiveText, hint, provider, images: addedImages };
    const extracted = {};
    let actualProvider, model;
    if (string(effectiveText)) {
      const extractors = [];
      if (mode !== 'catalyst') extractors.push(ai.extractSupplyDemandFromMaterials);
      if (mode !== 'supply_demand') extractors.push(ai.extractCatalystsFromMaterials);
      // Avoid simultaneous requests to a local CLI provider.
      for (const extract of extractors) {
        const result = await extract(input, ctx.ai);
        Object.assign(extracted, result.extracted);
        actualProvider ||= result.provider;
        model ||= result.model;
      }
    } else if (!addedImages.length) {
      throw studioError(422, '该 PDF 未得到可用正文或图表。');
    } else {
      warnings.push('未得到可用的识图文字，已保存图表供手工核验。');
    }

    let proposalId;
    const project = store.mutateProject(id, (draft) => {
      const direct = draft.status === 'cold_start' && !hasResearchContent(draft);
      const proposal = ai.buildMergeProposalFromExtraction(draft, extracted, { sourceName, mode });
      if (proposal.items.length) {
        if (direct) applyProposalItems(draft, proposal);
        else {
          draft.pendingMergeProposals.push(proposal);
          proposalId = proposal.id;
        }
      } else if (string(effectiveText)) {
        warnings.push('未发现可新增或更新的结构化研究条目。');
      }
      reorderAppendedImages(draft, addedImages);
    });
    const imageIds = new Set(addedImages.map((image) => image.id));
    return { project, addedImages: project.chainImages.filter((image) => imageIds.has(image.id)),
      proposal: project.pendingMergeProposals.find((proposal) => proposal.id === proposalId) || null,
      ...(actualProvider ? { provider: actualProvider } : {}), ...(model ? { model } : {}), warnings: [...new Set(warnings)] };
  } catch (error) {
    for (const image of addedImages) visionAssets.deleteSafeChainImage(store.imagesDir, id, image.id);
    throw error;
  }
}

function assertDirectory(directory, expectedParent) {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      expectedParent && path.dirname(fs.realpathSync(directory)) !== fs.realpathSync(expectedParent)) {
    throw studioError(409, '发布目录不在允许的知识库范围内。');
  }
  return true;
}

function readTopicFile(filePath, topicsDir) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(filePath)) !== fs.realpathSync(topicsDir)) {
    throw studioError(409, '目标专题不是知识库 topics 目录中的普通文件。');
  }
  return fs.readFileSync(filePath, 'utf8');
}

function topicDestination(project, kbDir) {
  const linked = topicSlug(project.linkedTopicId);
  const slug = linked || project.slug;
  const canonicalId = 'T:' + slug;
  assertDirectory(kbDir);
  const topicsDir = path.join(kbDir, 'topics');
  const topicsExist = assertDirectory(topicsDir, kbDir);
  let filePath = path.join(topicsDir, 'T-' + slug + '.md');
  let oldText = topicsExist ? readTopicFile(filePath, topicsDir) : null;
  if (linked && topicsExist && oldText === null) {
    const candidates = fs.readdirSync(topicsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^T-[a-zA-Z0-9_-]{1,64}\.md$/i.test(entry.name))
      .map((entry) => path.join(topicsDir, entry.name)).sort();
    for (const candidate of candidates) {
      const content = readTopicFile(candidate, topicsDir);
      if (topicSlug(parseFrontmatter(content).frontmatter.id) !== linked) continue;
      if (oldText !== null) throw studioError(409, '关联主题对应多个 Markdown 文件。');
      filePath = candidate;
      oldText = content;
    }
  }
  const label = 'kb/topics/' + path.basename(filePath);
  return { kbDir, topicsDir, filePath, label, oldText, canonicalId, linked };
}

function targetSha256(text) {
  return text === null ? null : createHash('sha256').update(text, 'utf8').digest('hex');
}

function publishedContent(project, destination, override) {
  const { oldText, canonicalId } = destination;
  const generated = parseFrontmatter(ai.compileStudioToTopicMarkdown(project));
  const current = oldText === null ? null : parseFrontmatter(oldText.replace(/^\uFEFF/, ''));
  const currentId = current?.frontmatter.id;
  if (currentId && topicSlug(currentId) !== topicSlug(canonicalId)) {
    throw studioError(409, '目标文件中的主题 ID 与工作室关联主题不一致。');
  }

  const original = current?.body || '';
  const autoAt = original.indexOf(AUTO_START);
  const appendix = autoAt < 0 ? '' : original.slice(autoAt).trimEnd();
  const manual = (autoAt < 0 ? original : original.slice(0, autoAt)).trimEnd();
  const start = '<!-- INDUSTRY-STUDIO:' + project.id + ':START -->';
  const end = '<!-- INDUSTRY-STUDIO:' + project.id + ':END -->';
  let body;
  let metadata = { ...generated.frontmatter, ...current?.frontmatter };
  if (override === undefined) {
    const block = [start, '## 工作室增订 · ' + project.title.replace(/[\r\n]+/g, ' '), '', generated.body.trim(), end].join('\n');
    const at = manual.indexOf(start);
    const until = manual.indexOf(end);
    if (at < 0 && until < 0) body = [manual, block].filter(Boolean).join('\n\n');
    else if (at >= 0 && until > at && at === manual.lastIndexOf(start) && until === manual.lastIndexOf(end)) {
      body = manual.slice(0, at) + block + manual.slice(until + end.length);
    } else throw studioError(409, '工作室区块标记不完整，请先复核专题文件。');
  } else {
    if (typeof override !== 'string' || !override.trim()) throw studioError(400, '专题 Markdown 不能为空。');
    const parsed = parseFrontmatter(override.replace(/^\uFEFF/, ''));
    if (override.startsWith('---') && !Object.keys(parsed.frontmatter).length) throw studioError(400, '专题元数据格式无效。');
    if (parsed.frontmatter.id && topicSlug(parsed.frontmatter.id) !== topicSlug(canonicalId)) {
      throw studioError(400, '专题 Markdown 的主题 ID 与发布目标不一致。');
    }
    metadata = { ...metadata, ...parsed.frontmatter };
    const marker = parsed.body.indexOf(AUTO_START);
    if (marker >= 0 && (!appendix || parsed.body.slice(marker).trimEnd() !== appendix)) {
      throw studioError(400, '专题 Markdown 不得修改成员注册表等自动附录。');
    }
    body = (marker >= 0 ? parsed.body.slice(0, marker) : parsed.body).trimEnd();
    if (!body.trim() || body.includes(AUTO_END)) throw studioError(400, '专题共识正文为空或含有保留标记。');
  }
  if (appendix) body += '\n\n' + appendix;
  return stringifyFrontmatter({ ...metadata, id: currentId || canonicalId, status: 'synced',
    last_synthesized_at: generated.frontmatter.last_synthesized_at }, body);
}

function cognitionPreview(project, selectedFactIds) {
  if (selectedFactIds !== undefined && (!Array.isArray(selectedFactIds) ||
      selectedFactIds.some((id) => typeof id !== 'string'))) {
    throw studioError(400, 'selectedFactIds 必须为事实 ID 数组。');
  }
  const ids = selectedFactIds === undefined ? null : new Set(selectedFactIds);
  const ineligible = new Set(project.auditReport.issues.filter(({ code }) =>
    ['FACT_MISSING_SOURCE', 'FORECAST_CONTAMINATION'].includes(code)).map(({ targetId }) => targetId));
  const sides = [['demand', '需求'], ['supply', '供给']];
  return sides.flatMap(([key, side]) => {
    const facts = project.supplyDemandSheet[key].facts.filter((fact) => {
      const targetId = factTargetId(key, fact.id);
      return fact.text && ['A', 'B', 'C'].includes(fact.grade) && !ineligible.has(targetId) &&
        (ids === null || ids.has(fact.id) || ids.has(targetId));
    });
    return facts.map((fact) => {
      const targetId = factTargetId(key, fact.id);
      const title = project.title + '｜' + fact.text.replace(/\s+/g, ' ').slice(0, 48);
      const sourceTag = 'Industry Studio · ' + project.title;
      const evidenceLevel = fact.grade + '级';
      return { cid: 'industry-studio-' + project.id + '-' + side + '-' + fact.id, factKey: targetId, factSide: key, factId: fact.id,
        targetLibrary: 'cognition', kind: 'new_card', action: 'cognition.createCard', title, subtitle: evidenceLevel + ' · ' + side,
        status: 'pending', sourceTag, payload: { title, facts: fact.text, source: fact.source + '（' + fact.date + '）',
          evidenceLevel, categoryTag: project.chainPrefix || project.title, batchName: sourceTag,
          invalidationConditions: [project.supplyDemandSheet.bayesianRisk.vetoNodeX, project.supplyDemandSheet.bayesianRisk.vetoNodeY]
            .filter(Boolean).join(' / ') } };
    });
  });
}

async function promoteCommit(store, id, project, body, destination, ctx) {
  const { kbDir, topicsDir, filePath, oldText } = destination;
  const compiled = publishedContent(project, destination, body.compiledMarkdown);
  fs.mkdirSync(kbDir, { recursive: true });
  assertDirectory(kbDir);
  fs.mkdirSync(topicsDir, { recursive: true });
  assertDirectory(topicsDir, kbDir);
  let backupPath = null;
  if (oldText !== null) {
    const backups = path.join(kbDir, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    assertDirectory(backups, kbDir);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(backups, path.basename(filePath, '.md') + '.' + timestamp + '.' + randomUUID() + '.md');
    fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
  }
  const sync = Object.hasOwn(ctx, 'syncPrimaryKnowledgeIndex') ? ctx.syncPrimaryKnowledgeIndex :
    require('../knowledge-store.cjs').syncPrimaryKnowledgeIndex;
  atomicWriteFileSync(filePath, compiled);
  try {
    if (typeof sync === 'function') {
      let result = sync(kbDir, { refreshTopics: false });
      if (typeof result?.then === 'function') result = await result;
      if (result?.ok === false) throw new Error('知识库索引同步失败。');
    }
    const next = store.mutateProject(id, (draft) => {
      if (draft.updatedAt !== project.updatedAt) throw studioError(409, '工作室已有更新，请重新预览再发布。');
      draft.status = 'synced';
    }, { preserveStatus: true });
    return { project: next, writtenPath: filePath, backupPath };
  } catch (error) {
    if (readTopicFile(filePath, topicsDir) === compiled) {
      if (oldText === null) fs.unlinkSync(filePath);
      else atomicWriteFileSync(filePath, fs.readFileSync(backupPath));
    }
    if (typeof sync === 'function') {
      try {
        const result = await sync(kbDir, { refreshTopics: false });
        if (result?.ok === false) throw new Error('知识库索引同步失败。');
      } catch (compensationError) {
        throw studioError(500, '发布失败：' + error.message + '。本地知识索引补偿失败，需要手动重建：' + compensationError.message);
      }
    }
    throw error;
  }
}

function deleteImage(store, project, imageId) {
  if (!project.chainImages.some((image) => image.id === imageId)) throw studioError(404, '未找到该工作室图片。');
  const asset = visionAssets.readSafeChainImage(store.imagesDir, project.id, imageId);
  const staged = asset ? asset.filePath + '.delete-' + randomUUID() : null;
  if (staged) fs.renameSync(asset.filePath, staged);
  let next;
  try {
    next = store.mutateProject(project.id, (draft) => {
      draft.chainImages = draft.chainImages.filter((image) => image.id !== imageId);
      for (const node of draft.chainNodes) node.linkedImageIds = node.linkedImageIds.filter((id) => id !== imageId);
    });
  } catch (error) {
    if (staged) fs.renameSync(staged, asset.filePath);
    throw error;
  }
  if (staged) fs.unlinkSync(staged);
  return next;
}

async function handleIndustryStudioRoute(req, res, ctx = {}) {
  const pathname = (req.url || ctx.pathname || '').split(/[?#]/, 1)[0];
  if (pathname !== BASE && !pathname.startsWith(BASE + '/')) return false;
  const send = (status, data) => (ctx.sendJson || sendJson)(res, status, data, req);
  const ok = (data) => send(200, { ok: true, ...data });
  const method = req.method || 'GET';

  try {
    const parts = pathname.slice(BASE.length + 1).split('/');
    const [id] = parts;
    const action = parts.slice(1).join('/');
    const rootAction = parts.length === 1 && (id === 'list' || id === 'create') ? id : '';
    const imageRoute = parts.length === 3 && parts[1] === 'images' && (parts[2] !== 'upload' || method !== 'POST');
    const allowed = rootAction ? [rootAction === 'list' ? 'GET' : 'POST'] :
      imageRoute ? ['GET', 'DELETE'] : PROJECT_ROUTES[action];
    if (!id || parts.some((part) => !part) || !Array.isArray(allowed)) throw studioError(404, '未找到产业链工作室接口。');
    if (!rootAction) requireId(id);
    if (imageRoute) requireId(parts[2]);
    if (!allowed.includes(method)) throw studioError(405, '产业链工作室接口不支持该请求方法。');
    const readOnly = method === 'GET' || action === 'promote/preview';
    const store = ctx.store || createIndustryStudioStore({ ...ctx, readOnly });
    if (rootAction === 'list') ok({ projects: store.listProjects() });
    else if (rootAction === 'create') ok({ project: store.createProject(await bodyFor(req, ctx)) });
    else {
      const project = readProject(store, id);
      if (imageRoute) {
        const imageId = parts[2];
        if (method === 'DELETE') ok({ project: deleteImage(store, project, imageId) });
        else {
          const asset = project.chainImages.some((image) => image.id === imageId) &&
            visionAssets.readSafeChainImage(store.imagesDir, id, imageId);
          if (!asset) throw studioError(404, '未找到该工作室图片。');
          const data = fs.readFileSync(asset.filePath);
          res.writeHead(200, { 'Content-Type': asset.mimeType, 'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff', 'Content-Length': data.length });
          res.end(data);
        }
      } else if (!action) {
        if (method === 'GET') ok({ project });
        else if (method === 'DELETE') ok({ deletedId: store.deleteProject(id) });
        else {
          const body = await bodyFor(req, ctx);
          ok({ project: store.updateProject(id, body.project, { markEditedByUser: body.markEditedByUser !== false }) });
        }
      } else {
        const promotion = action.startsWith('promote/');
        const kbDir = promotion ? path.resolve(ctx.kbDir || (readOnly
          ? path.join(require('../app-paths.cjs').getActiveProjectRootReadOnly(), 'kb')
          : require('../app-paths.cjs').PATHS.kbDir)) : null;
        const body = await bodyFor(req, ctx);
        switch (action) {
          case 'scan-pdf': {
            const uploadName = string(body.fileName).split(/[\\/]/).at(-1);
            const extension = path.extname(uploadName).toLowerCase();
            const isPdf = extension === '.pdf';
            if ((!isPdf && extension !== '.docx') || !string(body.base64)) throw studioError(400, '请上传 PDF 或 DOCX 文件。');
            const decode = ctx.vision?.decodeBase64Payload || require('../report-vision-extractor.cjs').decodeBase64Payload;
            let buffer;
            try { ({ buf: buffer } = decode(body.base64, MAX_DOCUMENT_BYTES)); }
            catch (error) { throw studioError(400, error.message); }
            if (isPdf && buffer.subarray(0, 5).toString('ascii') !== '%PDF-') throw studioError(400, '无效的 PDF 文件头。');
            if (!isPdf && !buffer.subarray(0, DOCX_SIGNATURE.length).equals(DOCX_SIGNATURE)) {
              throw studioError(400, '无效的 DOCX 文件头。');
            }
            const extract = ctx.extractDocumentText || require('../doc-extractor.cjs').extractDocumentText;
            const { fileName, text, extractedChars, pageCount, pdfToken, visualScan, visionCapability } = await extract({
              fileName: uploadName, base64: body.base64, scanPdfVisuals: isPdf, autoVisionPdf: false,
              ...(isPdf ? { maxScanPages: body.maxScanPages } : {}),
            });
            ok({ extracted: { fileName, text, extractedChars, pageCount: isPdf ? pageCount ?? null : null,
              pdfToken: isPdf ? pdfToken || null : null, visualScan: isPdf ? visualScan || null : null,
              visionCapability: isPdf ? visionCapability || null : null } });
            break;
          }
          case 'ingest-extract':
            ok(await ingestExtract(store, id, body, ctx));
            break;
          case 'merge-apply':
            ok(store.applyMergeProposal(id, requireId(body.proposalId), body.decisions, {
              expectedProjectUpdatedAt: body.expectedProjectUpdatedAt, confirmedConflictIds: body.confirmedConflictIds,
            }));
            break;
          case 'merge-dismiss':
            ok({ project: store.dismissMergeProposal(id, requireId(body.proposalId)) });
            break;
          case 'enrich-fundamentals': {
            if (body.tickers !== undefined && (!Array.isArray(body.tickers) || body.tickers.some((ticker) => typeof ticker !== 'string'))) {
              throw studioError(400, 'tickers 必须为股票代码数组。');
            }
            const { snapshots, errors } = await fetchFundamentalsSnapshots(project, body.tickers, {
              compareCompaniesResearch: ctx.compareCompaniesResearch, now: ctx.now,
            });
            let enrichedCount = 0;
            const next = store.mutateProject(id, (draft) => { enrichedCount = attachFundamentalsSnapshots(draft, snapshots); });
            ok({ project: next, enrichedCount, errors });
            break;
          }
          case 'images/upload': {
            const warnings = [];
            let image;
            try {
              image = await visionAssets.persistUploadedChainImage({
                ...body, imagesDir: store.imagesDir, studioId: id,
              }, imageDependencies(ctx, warnings));
            } catch (error) {
              if (error.code) throw error;
              throw studioError(400, error.message);
            }
            let next;
            try { next = store.mutateProject(id, (draft) => reorderAppendedImages(draft, [image])); }
            catch (error) {
              visionAssets.deleteSafeChainImage(store.imagesDir, id, image.id);
              throw error;
            }
            ok({ project: next, image: next.chainImages.find((entry) => entry.id === image.id), warnings });
            break;
          }
          case 'promote/preview': {
            const current = readProject(store, id);
            const { target } = body;
            if (target === 'cognition_drafts') {
              const candidates = cognitionPreview(current, body.selectedFactIds);
              ok({ target, targetPath: '认知卡草稿', exists: false, compiledMarkdown: '', diffPreview: '',
                cognitionCandidates: candidates, auditReport: current.auditReport });
            } else if (target === 'topic') {
              const destination = topicDestination(current, kbDir);
              const compiledMarkdown = publishedContent(current, destination);
              ok({ target, targetPath: destination.label, exists: destination.oldText !== null, compiledMarkdown,
                diffPreview: ai.buildUnifiedDiff(destination.oldText, compiledMarkdown, destination.label), auditReport: current.auditReport,
                expectedProjectUpdatedAt: current.updatedAt, expectedTargetSha256: targetSha256(destination.oldText) });
            } else throw studioError(400, '无效的发布目标。');
            break;
          }
          case 'promote/commit': {
            if (body.target !== 'topic') throw studioError(400, '仅支持将专题 Markdown 写入主题库。');
            const current = readProject(store, id);
            const destination = topicDestination(current, kbDir);
            if (body.compiledMarkdown !== undefined || destination.oldText !== null) {
              const hasUpdatedAt = typeof body.expectedProjectUpdatedAt === 'string' && body.expectedProjectUpdatedAt.trim().length > 0;
              const hasTargetHash = Object.hasOwn(body, 'expectedTargetSha256') &&
                (body.expectedTargetSha256 === null || (typeof body.expectedTargetSha256 === 'string' && body.expectedTargetSha256.length > 0));
              if (!hasUpdatedAt || !hasTargetHash) {
                throw studioError(400, '提交自定义专题 Markdown 时必须同时提供预览时的 expectedProjectUpdatedAt 与 expectedTargetSha256（新建目标显式传 null）。');
              }
            }
            if (body.expectedProjectUpdatedAt !== undefined && body.expectedProjectUpdatedAt !== current.updatedAt) {
              throw studioError(409, '工作室草稿在预览后已发生变化，请重新预览 Diff 后再提交。');
            }
            if (body.expectedTargetSha256 !== undefined && body.expectedTargetSha256 !== targetSha256(destination.oldText)) {
              throw studioError(409, '目标专题文件在预览后已被外部修改，请重新预览 Diff。');
            }
            const publishKey = path.join(fs.existsSync(kbDir) ? fs.realpathSync(kbDir) : kbDir,
              path.relative(kbDir, destination.filePath));
            const publishingKey = process.platform === 'win32' ? publishKey.toLowerCase() : publishKey;
            if (publishingTopics.has(publishingKey)) throw studioError(409, '该主题正在发布，请稍后重试。');
            publishingTopics.add(publishingKey);
            try { ok(await promoteCommit(store, id, current, body, destination, ctx)); }
            finally { publishingTopics.delete(publishingKey); }
            break;
          }
        }
      }
    }
  } catch (error) {
    send(error.statusCode || 500, { ok: false, error: error.message || String(error) });
  }
  return true;
}

module.exports = { handleIndustryStudioRoute };

