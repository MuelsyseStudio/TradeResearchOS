'use strict';

/**
 * 多格式投研文档纯文本提取器
 * 支持：.pdf（带页码标注）、.docx、.html/.htm、.md、.txt、.csv、.json
 */

const path = require('node:path');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const {
  isImageFileName,
  getVisionStatus,
  cachePdfBufferForVision,
  scanPdfVisualPages,
  analyzeReportImageWithVision,
  extractPdfVisualPagesWithVision,
  spliceVisionSupplementsIntoText,
} = require('./report-vision-extractor.cjs');

const { sourceIdentity, coverageReport } = require('./source-coverage.cjs');
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 64;
const MAX_DOCX_ENTRIES = 2000;
const MAX_DOCX_ENTRY_UNCOMPRESSED = 20 * 1024 * 1024;
const MAX_DOCX_TOTAL_UNCOMPRESSED = 50 * 1024 * 1024;

function assertSafeDocxZipLimits(buf) {
  // Scan ZIP Central Directory headers before handing buffer to mammoth to block ZIP bombs
  let eocdOffset = -1;
  const minEocd = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 DOCX/ZIP 文件结构。');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_DOCX_ENTRIES) {
    throw new Error(`DOCX 条目数超限（${totalEntries} > ${MAX_DOCX_ENTRIES}），已拒绝解析以防内存溢出。`);
  }
  let pos = cdOffset;
  let sumUncompressed = 0;
  for (let n = 0; n < totalEntries && pos + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    if (uncompressedSize > MAX_DOCX_ENTRY_UNCOMPRESSED) {
      throw new Error('DOCX 单条目解压体积超过 20MB 安全上限，已拒绝解析。');
    }
    sumUncompressed += uncompressedSize;
    if (sumUncompressed > MAX_DOCX_TOTAL_UNCOMPRESSED) {
      throw new Error('DOCX 解压总体积超过 50MB 安全上限，已拒绝解析。');
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从上传文件（base64）中提取可读纯文本（支持图片多模态产业链识图与 PDF 视觉页探测/补抽）
 */
async function extractDocumentText({
  fileName,
  base64,
  provider = '',
  hint = '',
  scanPdfVisuals = true,
  maxScanPages = 120,
  autoVisionPdf = false,
  maxVisionPages = 5,
} = {}) {
  if (!fileName || !base64) {
    throw new Error('缺少文件名或文件内容。');
  }
  const rawStr = String(base64);
  const cleanBase64 = (rawStr.includes(',') ? rawStr.split(',').pop() : rawStr).replace(/\s+/g, '');
  if (!cleanBase64 || cleanBase64.length > MAX_BASE64_CHARS) {
    throw new Error('单个文档超过 25MB 限制，请拆分后上传。');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
    throw new Error('上传文件 Base64 编码格式无效。');
  }
  const buf = Buffer.from(cleanBase64, 'base64');
  if (buf.length === 0) throw new Error('上传文件为空。');
  if (buf.length > MAX_UPLOAD_BYTES) throw new Error('单个文档超过 25MB 限制，请拆分后上传。');

  const ext = path.extname(fileName).toLowerCase();
  const pages = [];
  let text = '';
  let pageCount = null;
  let warnings = [];
  let sourceKind = 'document';
  let pdfToken = '';
  let visualScan = null;
  let visionInfo = null;
  let visionCapability = null;

  if (isImageFileName(fileName)) {
    sourceKind = 'image';
    const analyzed = await analyzeReportImageWithVision({
      base64: rawStr,
      fileName,
      hint,
      providerOverride: provider,
    });
    text = `--- [图片视觉解析 · ${fileName} · ${analyzed.imageType}] ---\n${analyzed.markdown}`;
    pageCount = 1;
    if (analyzed.fallbackNotice) {
      warnings.push(analyzed.fallbackNotice);
    }
    if (analyzed.skippedDecorative) {
      warnings.push('模型判断该图片疑似纯装饰/封面图，未提取到实质产业链或数据增量。');
    }
    visionInfo = {
      usedVision: true,
      imageType: analyzed.imageType,
      skippedDecorative: analyzed.skippedDecorative,
      provider: analyzed.provider,
      model: analyzed.model,
      fallbackFrom: analyzed.fallbackFrom,
      latencyMs: analyzed.latencyMs,
      pagesAnalyzed: [1],
    };
  } else if (ext === '.pdf') {
    let pageIdx = 0;
    const parsed = await pdfParse(buf, {
      pagerender: (pageData) =>
        pageData.getTextContent().then((tc) => {
          pageIdx = pageData.pageNumber || pageIdx + 1;
          const pageStr = tc.items.map((it) => it.str).join(' ');
          const chars = pageStr.replace(/\s/g, '').length;
          pages.push({ page: pageIdx, chars, lowText: chars < 80 });
          return `\n--- [第 ${pageIdx} 页] ---\n${pageStr}\n`;
        }),
    });
    text = (parsed.text || '').replace(/\n{3,}/g, '\n\n').trim();
    pageCount = parsed.numpages || pageIdx;
    const isLowText = text.replace(/--- \[第 \d+ 页\] ---/g, '').trim().length < 80;

    visionCapability = getVisionStatus(provider);
    if (scanPdfVisuals && visionCapability.pdfRendererAvailable) {
      try {
        const cached = cachePdfBufferForVision(buf, fileName);
        pdfToken = cached.token;
        visualScan = await scanPdfVisualPages(cached.filePath, {
          maxPages: maxScanPages,
          recommendedLimit: maxVisionPages,
        });
        if (autoVisionPdf && visionCapability.available && (visualScan?.recommendedPages || []).length > 0) {
          const pdfVisionRes = await extractPdfVisualPagesWithVision({
            pdfPath: cached.filePath,
            fileName,
            pages: visualScan.recommendedPages.slice(0, maxVisionPages),
            maxVisionPages,
            hint,
            providerOverride: provider,
          });
          if (pdfVisionRes.supplementsByPage && Object.keys(pdfVisionRes.supplementsByPage).length > 0) {
            text = spliceVisionSupplementsIntoText(text, pdfVisionRes.supplementsByPage, 'plain');
            visionInfo = {
              usedVision: true,
              provider: pdfVisionRes.provider,
              model: pdfVisionRes.model,
              fallbackFrom: pdfVisionRes.fallbackFrom,
              pagesAnalyzed: Object.keys(pdfVisionRes.supplementsByPage).map(Number).sort((a, b) => a - b),
              supplementsByPage: pdfVisionRes.supplementsByPage,
              results: pdfVisionRes.results,
            };
          }
          if (Array.isArray(pdfVisionRes.warnings) && pdfVisionRes.warnings.length > 0) {
            warnings.push(...pdfVisionRes.warnings);
          }
        }
      } catch (scanErr) {
        warnings.push(`PDF 图表页自动扫描未完成（纯文本不受影响）：${scanErr.message}`);
      }
    }

    if (isLowText && (!visionInfo || !visionInfo.usedVision)) {
      if (visionCapability?.pdfRendererAvailable && visionCapability?.available) {
        warnings.push('该 PDF 文字层极少，疑似扫描图片版，可直接点击下方「视觉识图补抽」读取图表与产业链信息。');
      } else {
        warnings.push('该 PDF 可提取文字极少，疑似纯扫描图片版，建议配置多模态视觉模型或先 OCR 后再转化，避免遗漏图表数据。');
      }
    }
  } else if (ext === '.docx') {
    assertSafeDocxZipLimits(buf);
    const res = await mammoth.extractRawText({ buffer: buf });
    if (buf.length > 1024 * 1024 && (res.value || '').trim().length < 1000) {
      warnings.push('DOCX 文件较大但可提取文字极少，请核对图像、嵌入对象或扫描页。');
    }
    text = (res.value || '').replace(/\n{3,}/g, '\n\n').trim();
  } else if (ext === '.html' || ext === '.htm') {
    text = stripHtml(buf.toString('utf8'));
  } else if (['.md', '.markdown', '.txt', '.csv', '.json', '.tsv', '.log'].includes(ext)) {
    text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  } else {
    throw new Error(`暂不支持的文件类型「${ext || '无扩展名'}」，支持 PDF / DOCX / MD / TXT / HTML / CSV / JSON / PNG / JPG / WEBP。`);
  }

  const originalChars = text.length;
  const lowTextPages = pages.filter(p => p.lowText).map(p => p.page);
  if (lowTextPages.length) warnings.push('低文字量页待查（含可能空白或图表）' + lowTextPages.join('、'));
  if (originalChars > 22000) warnings.push('材料较长，快速提取将分批处理，按批次调用模型。');
  const truncated = false;
  return {
    ...sourceIdentity(buf, fileName),
    coverage: coverageReport(text, [{ start: 0, end: text.length }], {
      pages, lowTextPages, totalPages: pageCount, attemptedPages: pages.length,
      visionPages: visionInfo?.pagesAnalyzed || [], warnings: [...warnings],
    }),
    fileName,
    ext,
    sourceKind,
    sizeBytes: buf.length,
    pageCount,
    originalChars,
    extractedChars: text.length,
    truncated,
    warnings,
    text,
    ...(pdfToken ? { pdfToken } : {}),
    ...(visualScan ? { visualScan } : {}),
    ...(visionInfo ? { visionInfo } : {}),
    ...(visionCapability ? { visionCapability } : {}),
  };
}

module.exports = {
  extractDocumentText,
};
