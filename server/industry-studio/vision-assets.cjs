'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { MIME_EXTENSIONS, sanitizeId, string, normalizeImage } = require('./schema.cjs');

const MAX_CHAIN_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_PDF_PAGES = 12;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const loadVision = () => require('../report-vision-extractor.cjs');

function validateChainImage(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('图片内容为空。');
  if (buffer.length > MAX_CHAIN_IMAGE_BYTES) throw new Error('图片超过 12MB 限制。');
  const mime = loadVision().detectImageMimeFromBuffer(buffer);
  if (!Object.hasOwn(MIME_EXTENSIONS, mime) ||
      (mime === 'image/png' && !buffer.subarray(0, 8).equals(PNG_SIGNATURE))) {
    throw new Error('图片内容必须是 PNG / JPG / WEBP，文件头校验失败。');
  }
  return mime;
}

function sameCanonicalPath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function assetDirectory(imagesDir, studioId, create = false) {
  if (!sanitizeId(studioId)) return null;
  const realpath = fs.realpathSync.native || fs.realpathSync;
  const root = path.resolve(imagesDir);
  const directory = path.resolve(root, studioId);
  if (path.dirname(directory) !== root) return null;
  if (create) fs.mkdirSync(root, { recursive: true });
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return null;
  let stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (create && !stat) {
    try { fs.mkdirSync(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    stat = fs.lstatSync(directory);
  }
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return null;
  const realRoot = realpath(root);
  const realDir = realpath(directory);
  return sameCanonicalPath(realDir, path.join(realRoot, studioId)) ? directory : null;
}

function readSafeChainImage(imagesDir, studioId, imageId) {
  if (!sanitizeId(studioId) || !sanitizeId(imageId)) return null;
  const realpath = fs.realpathSync.native || fs.realpathSync;
  const directory = assetDirectory(imagesDir, studioId);
  if (!directory) return null;
  const realDirectory = realpath(directory);
  for (const [mimeType, ext] of Object.entries(MIME_EXTENSIONS)) {
    const filePath = path.resolve(directory, imageId + ext);
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (path.dirname(filePath) === directory && stat?.isFile() && !stat.isSymbolicLink() &&
        !(typeof stat.nlink === 'number' && stat.nlink > 1) &&
        sameCanonicalPath(realpath(filePath), path.join(realDirectory, imageId + ext))) {
      return { filePath, mimeType };
    }
  }
  return null;
}

function deleteSafeChainImage(imagesDir, studioId, imageId) {
  const image = readSafeChainImage(imagesDir, studioId, imageId);
  if (!image) return false;
  fs.unlinkSync(image.filePath);
  return true;
}

function persistAsset(imagesDir, studioId, buffer, metadata) {
  const directory = assetDirectory(imagesDir, studioId, true);
  if (!directory) throw new Error('工作室图片路径无效。');
  const image = normalizeImage({ ...metadata, id: randomUUID() }, studioId);
  atomicWriteFileSync(path.join(directory, image.id + MIME_EXTENSIONS[image.mimeType]), buffer);
  return image;
}

const visionMetadataHint = '仅抄录图片中可核实的原值，单独列出实际可见的标题、截止日、来源、单位、范围/分母和复算口径。';

function metadataFromVision(markdown) {
  const lineValue = (label) => string(markdown.match(new RegExp(
    '(?:^|\\n)\\s*(?:[-*>]\\s*)?(?:\\*{1,2})?(?:' + label + ')(?:\\*{1,2})?\\s*[:：]\\s*([^\\n]+)', 'i',
  ))?.[1]?.replace(/^\*+\s*|\s*\*+$/g, ''));
  const metadata = [
    ['来源', lineValue('原始来源|数据来源|来源|出处|Source')],
    ['单位', lineValue('计量单位|单位|Unit')],
    ['范围', lineValue('统计范围|范围/分母|范围|分母|Scope|Denominator')],
    ['复算口径', lineValue('调整与复算口径|复算口径|计算口径|口径|Method')],
  ].filter(([, value]) => value).map(([label, value]) => label + '：' + value);
  return { title: lineValue('图表标题|指标名称|标题|Title'), sourceCitation: metadata.join('；'),
    cutoffDate: lineValue('数据截止日|数据截止日期|截止日期|截止日|Cutoff(?: date)?').match(/^\d{4}-\d{2}-\d{2}\b/)?.[0] || '' };
}

async function persistUploadedChainImage({
  imagesDir, studioId, fileName, base64, title, sourceCitation, cutoffDate, runVision = false,
  hint, provider, sortOrder = 0,
}, { vision = loadVision(), warnings = [] } = {}) {
  if (!sanitizeId(studioId)) throw new Error('无效的工作室 ID。');
  const { buf, compact } = vision.decodeBase64Payload(base64, MAX_CHAIN_IMAGE_BYTES);
  const mimeType = validateChainImage(buf);
  const sourceFile = string(fileName).split(/[\\/]/).at(-1) || ('image' + MIME_EXTENSIONS[mimeType]);
  let analyzed;
  if (runVision) {
    try {
      analyzed = await vision.analyzeReportImageWithVision({ base64: compact, mimeType, fileName: sourceFile,
        hint: [string(hint), visionMetadataHint].filter(Boolean).join('\n'), providerOverride: provider });
      if (analyzed.fallbackNotice) warnings.push(analyzed.fallbackNotice);
      if (analyzed.skippedDecorative) warnings.push('视觉模型判断图片为装饰图，已保留手动上传的原图。');
    } catch (error) {
      warnings.push('图片视觉解析失败：' + error.message);
    }
  }
  const extractedMarkdown = analyzed?.skippedDecorative ? '' : string(analyzed?.markdown);
  const metadata = metadataFromVision(extractedMarkdown);
  return persistAsset(imagesDir, studioId, buf, {
    fileName: sourceFile, mimeType, sourceFile, imageType: analyzed?.imageType || '上传图片',
    title: string(title) || metadata.title, sourceCitation: string(sourceCitation) || metadata.sourceCitation,
    cutoffDate: string(cutoffDate) || metadata.cutoffDate, extractedMarkdown, sortOrder, editedBy: 'user', manualLocked: true,
  });
}

function pdfVisionRequested({ disableVision, visionPages, autoSelectVisionPages }) {
  if (disableVision === true) return false;
  if (Array.isArray(visionPages)) return visionPages.length > 0;
  return visionPages === undefined && autoSelectVisionPages === true;
}

async function extractAndPersistPdfChainImages({
  imagesDir, studioId, fileName, pdfToken, pdfBase64, visionPages, disableVision, autoSelectVisionPages,
  hint, provider, maxScanPages = 120, sortOrder = 0,
}, { vision } = {}) {
  if (!sanitizeId(studioId)) throw new Error('无效的工作室 ID。');
  let filePath, tempDir;
  let sourceFile = string(fileName).split(/[\\/]/).at(-1) || 'report.pdf';
  const warnings = [];
  const images = [];
  const supplementsByPage = {};
  if (!pdfVisionRequested({ disableVision, visionPages, autoSelectVisionPages })) {
    return { images, supplementsByPage, warnings };
  }
  vision ||= loadVision();

  try {
    const cached = pdfToken ? vision.resolveCachedPdfPath(pdfToken) : null;
    if (cached) {
      filePath = cached.filePath;
      sourceFile = cached.fileName || sourceFile;
    } else if (pdfBase64) {
      const { buf } = vision.decodeBase64Payload(pdfBase64, MAX_PDF_BYTES);
      if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('无效的 PDF 文件头。');
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'industry-studio-pdf-'));
      filePath = path.join(tempDir, 'report.pdf');
      fs.writeFileSync(filePath, buf, { flag: 'wx' });
    } else {
      throw new Error(pdfToken ? 'PDF 临时会话已过期，请重新上传。' : '缺少 PDF 文件来源。');
    }

    const pageSet = (pages) => [...new Set((Array.isArray(pages) ? pages : []).map(Number)
      .filter((page) => Number.isSafeInteger(page) && page > 0))].sort((a, b) => a - b);
    const provided = Array.isArray(visionPages);
    const pages = pageSet(provided ? visionPages : (await vision.scanPdfVisualPages(filePath, {
      maxPages: maxScanPages, recommendedLimit: 5,
    })).recommendedPages);
    if (!pages.length) {
      return { images, supplementsByPage, warnings: [provided ? '未提供有效的 PDF 页码。' : '未发现候选产业链图表页。'] };
    }
    if (pages.length > MAX_PDF_PAGES) warnings.push('最多处理前 ' + MAX_PDF_PAGES + ' 个 PDF 页码。');
    const selected = pages.slice(0, MAX_PDF_PAGES);
    const result = await vision.renderPdfPagesToImages(filePath, selected, { dpi: 150, maxDim: 1600 });
    const rendered = new Map((result.rendered || []).map((item) => [item.page, item]));
    for (const page of selected) {
      const row = rendered.get(page);
      if (!row) {
        warnings.push('PDF 第 ' + page + ' 页未能渲染。');
        continue;
      }
      let buf, compact, mimeType;
      try {
        ({ buf, compact } = vision.decodeBase64Payload(row.base64, MAX_CHAIN_IMAGE_BYTES));
        mimeType = validateChainImage(buf);
      } catch (error) {
        warnings.push('PDF 第 ' + page + ' 页图片被拒绝：' + error.message);
        continue;
      }
      let analyzed;
      try {
        analyzed = await vision.analyzeReportImageWithVision({
          base64: compact, mimeType, fileName: sourceFile, pageNumber: page, pageContextText: row.pageTextSnippet,
          hint: [string(hint), visionMetadataHint].filter(Boolean).join('\n'), providerOverride: provider,
        });
      } catch (error) {
        warnings.push('PDF 第 ' + page + ' 页视觉解析失败，已保留待核图像：' + error.message);
      }
      if (analyzed?.fallbackNotice) warnings.push(analyzed.fallbackNotice);
      if (analyzed?.skippedDecorative) continue;
      const markdown = string(analyzed?.markdown);
      const metadata = metadataFromVision(markdown);
      images.push(persistAsset(imagesDir, studioId, buf, {
        ...metadata, title: metadata.title || string(row.titleHint),
        fileName: 'page-' + page + MIME_EXTENSIONS[mimeType], sourceFile, mimeType, pageNumber: page,
        imageType: analyzed?.imageType || 'PDF 图表页', extractedMarkdown: markdown, sortOrder: sortOrder + images.length,
      }));
      if (markdown) supplementsByPage[page] = markdown;
    }
    return { images, supplementsByPage, warnings: [...new Set(warnings)] };
  } catch (error) {
    for (const image of images) deleteSafeChainImage(imagesDir, studioId, image.id);
    throw error;
  } finally {
    if (tempDir) {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
      fs.rmdirSync(tempDir);
    }
  }
}

module.exports = {
  MAX_CHAIN_IMAGE_BYTES, validateChainImage, pdfVisionRequested, extractAndPersistPdfChainImages, persistUploadedChainImage,
  readSafeChainImage, deleteSafeChainImage,
};

