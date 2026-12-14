'use strict';

/**
 * 投研卡片长图洁净室渲染器（Phase 3 Lane A-2 · 100% 原创零重依赖）
 *
 * 能力与安全边界：
 * - 将复杂投研 Markdown 表格、评分卡、指标徽章与核心结论渲染为高清晰度自适应 SVG；
 * - 100% 转义全部 XML/XSS 字符并剥离危险控制符，绝不输出 `<script>`、`javascript:`、`<foreignObject>` 或外链资源；
 * - 准确区分 CJK 全角与 ASCII 字符宽度进行智能折行，动态计算列宽、行高与画布总高度；
 * - 支持零外部依赖纯 Node `zlib` PNG 缓冲区与原子文件导出（并预留 `options.svgToPng` 扩展钩子）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const DEFAULT_WIDTH = 860;
const MIN_WIDTH = 520;
const MAX_WIDTH = 1600;
const MAX_PNG_HEIGHT = 2400;

const PALETTES = Object.freeze({
  light: {
    bg: '#f8fafc',
    surface: '#ffffff',
    headerBg: '#0f172a',
    headerAccent: '#38bdf8',
    headerTitle: '#f8fafc',
    headerSub: '#cbd5e1',
    border: '#e2e8f0',
    borderStrong: '#cbd5e1',
    text: '#0f172a',
    textMuted: '#475569',
    tableHeaderBg: '#f1f5f9',
    tableHeaderText: '#1e293b',
    tableZebraBg: '#f8fafc',
    kpiBg: '#f8fafc',
    calloutBg: '#eff6ff',
    calloutBorder: '#3b82f6',
    footerText: '#64748b',
    tones: Object.freeze(Object.assign(Object.create(null), {
      bullish: { bg: '#dcfce7', border: '#86efac', text: '#166534' },
      positive: { bg: '#dcfce7', border: '#86efac', text: '#166534' },
      pass: { bg: '#dcfce7', border: '#86efac', text: '#166534' },
      bearish: { bg: '#fee2e2', border: '#fca5a5', text: '#991b1b' },
      negative: { bg: '#fee2e2', border: '#fca5a5', text: '#991b1b' },
      fail: { bg: '#fee2e2', border: '#fca5a5', text: '#991b1b' },
      warn: { bg: '#fef3c7', border: '#fcd34d', text: '#92400e' },
      info: { bg: '#e0f2fe', border: '#7dd3fc', text: '#075985' },
      neutral: { bg: '#f1f5f9', border: '#cbd5e1', text: '#334155' },
    })),
  },
  dark: {
    bg: '#0b1120',
    surface: '#111827',
    headerBg: '#020617',
    headerAccent: '#38bdf8',
    headerTitle: '#f8fafc',
    headerSub: '#94a3b8',
    border: '#1f2937',
    borderStrong: '#334155',
    text: '#f1f5f9',
    textMuted: '#94a3b8',
    tableHeaderBg: '#1e293b',
    tableHeaderText: '#e2e8f0',
    tableZebraBg: '#0f172a',
    kpiBg: '#1e293b',
    calloutBg: '#172554',
    calloutBorder: '#60a5fa',
    footerText: '#64748b',
    tones: Object.freeze(Object.assign(Object.create(null), {
      bullish: { bg: '#052e16', border: '#16a34a', text: '#86efac' },
      positive: { bg: '#052e16', border: '#16a34a', text: '#86efac' },
      pass: { bg: '#052e16', border: '#16a34a', text: '#86efac' },
      bearish: { bg: '#450a0a', border: '#dc2626', text: '#fca5a5' },
      negative: { bg: '#450a0a', border: '#dc2626', text: '#fca5a5' },
      fail: { bg: '#450a0a', border: '#dc2626', text: '#fca5a5' },
      warn: { bg: '#451a03', border: '#d97706', text: '#fde68a' },
      info: { bg: '#082f49', border: '#0284c7', text: '#7dd3fc' },
      neutral: { bg: '#1e293b', border: '#475569', text: '#cbd5e1' },
    })),
  },
});

function resolveToneStyle(palette, tone) {
  const tones = palette && palette.tones;
  if (!tones) return { bg: '#f1f5f9', border: '#cbd5e1', text: '#334155' };
  const key = typeof tone === 'string' ? tone : '';
  return key && Object.prototype.hasOwnProperty.call(tones, key) ? tones[key] : tones.neutral;
}

// ---------------------------------------------------------------------------
// XML / XSS Escaping & Text Metrics (CJK-aware)
// ---------------------------------------------------------------------------

/**
 * 严格转义 XML/SVG 特殊字符并剔除不可见控制符（彻底防范 SVG XSS/注入）
 */
function escapeXml(raw) {
  const cleaned = String(raw ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/(java|vb)script\s*:/gi, '$1script&#58;');
}

function charDisplayWidth(ch) {
  if (!ch) return 0;
  const cp = ch.codePointAt(0);
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303f) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  ) {
    return 2.0;
  }
  if ('ilI|!.,:;\'` '.includes(ch)) return 0.58;
  if ('WM@%#'.includes(ch)) return 1.25;
  if (cp >= 0x41 && cp <= 0x5a) return 1.08;
  return 0.96;
}

function measureDisplayWidth(text) {
  let total = 0;
  for (const ch of String(text ?? '')) {
    total += charDisplayWidth(ch);
  }
  return total;
}

/**
 * 按视觉宽度单位折行（完美支持中英文混排、长代码/URL 断行，不截断代理对）
 */
function wrapTextByWidth(text, maxUnits = 30) {
  const limit = Math.max(4, Number(maxUnits) || 30);
  const rawParagraphs = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const lines = [];

  for (const para of rawParagraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let current = '';
    let currentWidth = 0;
    let lastBreakIdx = -1;
    let lastBreakWidth = 0;

    const chars = Array.from(para);
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      const w = charDisplayWidth(ch);
      if (currentWidth + w > limit && current.length > 0) {
        if (lastBreakIdx > 0 && currentWidth - lastBreakWidth < limit * 0.45) {
          const head = current.slice(0, lastBreakIdx).trimEnd();
          const tail = current.slice(lastBreakIdx).trimStart();
          lines.push(head);
          current = tail + ch;
          currentWidth = measureDisplayWidth(current);
          lastBreakIdx = -1;
          lastBreakWidth = 0;
        } else {
          lines.push(current.trimEnd());
          current = ch === ' ' ? '' : ch;
          currentWidth = current ? w : 0;
          lastBreakIdx = -1;
          lastBreakWidth = 0;
        }
      } else {
        current += ch;
        currentWidth += w;
        if (ch === ' ' || ch === '/' || ch === '-' || ch === '、' || ch === '，' || ch === '；') {
          lastBreakIdx = current.length;
          lastBreakWidth = currentWidth;
        }
      }
    }
    if (current.length > 0) {
      lines.push(current.trimEnd());
    }
  }
  return lines.length > 0 ? lines : [''];
}

// ---------------------------------------------------------------------------
// Markdown Table & Scorecard Parser
// ---------------------------------------------------------------------------

function splitMarkdownTableRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isMarkdownTableSeparator(line) {
  const cells = splitMarkdownTableRow(line);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parseTableAlignments(line) {
  return splitMarkdownTableRow(line).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function inferBadgeTone(label) {
  const s = String(label || '').trim().toLowerCase();
  if (/看多|买入|通过|强势|增持|pass|bull|positive|high|\+\d/.test(s)) return 'bullish';
  if (/看空|卖出|失败|阻断|警惕|风险|减持|fail|bear|negative|block|-\d/.test(s)) return 'bearish';
  if (/待核|待审|观察|中性偏弱|warn|pending|caution/.test(s)) return 'warn';
  if (/信息|复盘|快照|info|pit|live/.test(s)) return 'info';
  return 'neutral';
}

function parseResearchMarkdown(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let title = '';
  let subtitle = '';
  const blocks = [];

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Heading
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      if (level === 1 && !title) {
        title = text;
      } else {
        blocks.push({ type: 'heading', level, text });
      }
      i += 1;
      continue;
    }

    // Callout / blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const joined = quoteLines.join('\n').trim();
      if (!subtitle && blocks.length === 0 && joined.length <= 120 && !joined.includes('\n')) {
        subtitle = joined;
      } else {
        blocks.push({ type: 'callout', text: joined });
      }
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1])) {
      const headers = splitMarkdownTableRow(trimmed);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const rows = [];
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|')) break;
        const cells = splitMarkdownTableRow(rowLine);
        while (cells.length < headers.length) cells.push('');
        rows.push(cells.slice(0, headers.length));
        i += 1;
      }
      blocks.push({ type: 'table', headers, alignments, rows });
      continue;
    }

    // Bullet / numbered list
    if (/^(?:[-*+]\s+|\d+\.\s+)/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^(?:[-*+]\s+|\d+\.\s+)/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/, '').trim());
        i += 1;
      }
      blocks.push({ type: 'list', items });
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,3}\s+|>|[-*+]\s+|\d+\.\s+)/.test(lines[i].trim()) &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
  }

  return { title, subtitle, blocks };
}

// ---------------------------------------------------------------------------
// Layout Computation & Adaptive SVG Generation
// ---------------------------------------------------------------------------

function normalizeInputToCardModel(input) {
  if (typeof input === 'string') {
    const parsed = parseResearchMarkdown(input);
    return {
      title: parsed.title || '二级投研卡片摘要',
      subtitle: parsed.subtitle || '',
      asOfDate: '',
      badges: [],
      kpis: [],
      blocks: parsed.blocks,
      footerNote: '来源：三库工作台 · 仅供研究复盘参考，不构成投资建议',
    };
  }
  const obj = input && typeof input === 'object' ? input : {};
  const parsed = typeof obj.markdown === 'string' && obj.markdown.trim()
    ? parseResearchMarkdown(obj.markdown)
    : { title: '', subtitle: '', blocks: [] };

  const blocks = [...parsed.blocks];
  if (Array.isArray(obj.tables)) {
    for (const t of obj.tables) {
      if (!t || typeof t !== 'object') continue;
      if (t.title) blocks.push({ type: 'heading', level: 2, text: String(t.title) });
      const headers = Array.isArray(t.headers) ? t.headers.map((x) => String(x ?? '')) : [];
      const rows = Array.isArray(t.rows)
        ? t.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : []))
        : [];
      const alignments = Array.isArray(t.alignments) ? t.alignments : headers.map(() => 'left');
      if (headers.length > 0) blocks.push({ type: 'table', headers, alignments, rows });
    }
  }
  if (Array.isArray(obj.sections)) {
    for (const sec of obj.sections) {
      if (!sec || typeof sec !== 'object') continue;
      if (sec.heading) blocks.push({ type: 'heading', level: 2, text: String(sec.heading) });
      if (sec.text) blocks.push({ type: 'paragraph', text: String(sec.text) });
      if (Array.isArray(sec.bullets) && sec.bullets.length > 0) {
        blocks.push({ type: 'list', items: sec.bullets.map((b) => String(b ?? '')) });
      }
    }
  }

  const badges = (Array.isArray(obj.badges) ? obj.badges : []).map((b) => {
    if (typeof b === 'string') {
      return { label: b, tone: inferBadgeTone(b) };
    }
    return {
      label: String(b?.label || b?.text || '').trim(),
      tone: String(b?.tone || inferBadgeTone(b?.label || b?.text || '')).toLowerCase(),
    };
  }).filter((b) => b.label);

  const kpis = (Array.isArray(obj.kpis) ? obj.kpis : []).map((k) => ({
    label: String(k?.label || '').trim(),
    value: String(k?.value ?? '').trim(),
    delta: String(k?.delta || '').trim(),
    tone: String(k?.tone || inferBadgeTone(k?.delta || k?.value || '')).toLowerCase(),
  })).filter((k) => k.label || k.value);

  return {
    title: String(obj.title || parsed.title || '二级投研卡片摘要').trim(),
    subtitle: String(obj.subtitle || parsed.subtitle || '').trim(),
    asOfDate: String(obj.asOfDate || '').trim(),
    badges,
    kpis,
    blocks,
    footerNote: String(obj.footerNote || '来源：三库工作台 · 仅供研究复盘参考，不构成投资建议').trim(),
  };
}

function isNumericCell(str) {
  return /^[+-]?\d[\d,]*(?:\.\d+)?(?:%|亿|万|倍|元|手|股|bp)?$/.test(String(str || '').trim());
}

function computeTableColumnWidths(headers, rows, contentWidth) {
  const colCount = headers.length;
  if (colCount <= 0) return [];
  const rawWeights = new Array(colCount).fill(4);
  for (let c = 0; c < colCount; c += 1) {
    let maxW = Math.min(28, Math.max(4, measureDisplayWidth(headers[c]) + 1.5));
    for (const row of rows) {
      const cellW = measureDisplayWidth(row[c] ?? '');
      maxW = Math.max(maxW, Math.min(34, cellW + 1));
    }
    rawWeights[c] = maxW;
  }
  const sumW = rawWeights.reduce((acc, v) => acc + v, 0) || colCount;
  const minColPx = Math.min(82, Math.floor(contentWidth / Math.max(1, colCount)));
  const widths = rawWeights.map((w) => Math.max(minColPx, Math.floor((w / sumW) * contentWidth)));
  const totalPx = widths.reduce((a, b) => a + b, 0);
  if (widths.length > 0 && totalPx !== contentWidth) {
    widths[widths.length - 1] += contentWidth - totalPx;
  }
  return widths;
}

/**
 * 构建可同时供 SVG 渲染与纯 Node PNG 光栅化使用的完整版面树
 */
function layoutResearchCard(input, options = {}) {
  const model = normalizeInputToCardModel(input);
  const themeName = options.theme === 'dark' ? 'dark' : 'light';
  const palette = PALETTES[themeName];
  const padX = 28;

  // 若表格列数较多，在安全范围内适度自动加宽画布
  const maxCols = model.blocks.reduce((m, b) => (b.type === 'table' ? Math.max(m, b.headers.length) : m), 0);
  const requestedW = Number(options.width) || DEFAULT_WIDTH;
  const autoMinW = maxCols >= 7 ? Math.min(MAX_WIDTH, maxCols * 125 + padX * 2) : requestedW;
  const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.max(requestedW, autoMinW)));
  const contentWidth = width - padX * 2;
  const fontUnitPx = 7.4;

  const elements = [];
  let y = 0;
  let tableCount = 0;
  let rowCount = 0;
  let wrappedLineCount = 0;

  // 1. Header Banner
  const titleMaxUnits = Math.floor((contentWidth - 20) / 10.5);
  const titleLines = wrapTextByWidth(model.title, titleMaxUnits);
  const subLines = model.subtitle ? wrapTextByWidth(model.subtitle, Math.floor((contentWidth - 20) / 7.5)) : [];
  wrappedLineCount += titleLines.length + subLines.length;

  // Compute badge pill wrapping
  const badgeRows = [];
  let curBadgeRow = [];
  let curBadgeX = 0;
  for (const badge of model.badges) {
    const pillW = Math.ceil(measureDisplayWidth(badge.label) * 7.2) + 22;
    if (curBadgeX + pillW > contentWidth && curBadgeRow.length > 0) {
      badgeRows.push(curBadgeRow);
      curBadgeRow = [];
      curBadgeX = 0;
    }
    curBadgeRow.push({ ...badge, xOffset: curBadgeX, width: pillW });
    curBadgeX += pillW + 8;
  }
  if (curBadgeRow.length > 0) badgeRows.push(curBadgeRow);

  const headerHeight =
    24 +
    titleLines.length * 28 +
    (subLines.length > 0 ? 6 + subLines.length * 19 : 0) +
    (model.asOfDate ? 20 : 0) +
    (badgeRows.length > 0 ? 10 + badgeRows.length * 28 : 0) +
    18;

  elements.push({
    kind: 'header',
    y: 0,
    height: headerHeight,
    titleLines,
    subLines,
    asOfDate: model.asOfDate,
    badgeRows,
  });
  y = headerHeight + 18;

  // 2. KPI Metric Tiles
  if (model.kpis.length > 0) {
    const cols = Math.min(4, Math.max(1, model.kpis.length));
    const gap = 12;
    const tileW = Math.floor((contentWidth - gap * (cols - 1)) / cols);
    const tileH = 74;
    const tileItems = [];
    for (let idx = 0; idx < model.kpis.length; idx += 1) {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      tileItems.push({
        ...model.kpis[idx],
        x: padX + col * (tileW + gap),
        y: y + row * (tileH + gap),
        width: tileW,
        height: tileH,
      });
    }
    const kpiRows = Math.ceil(model.kpis.length / cols);
    const kpiTotalH = kpiRows * tileH + (kpiRows - 1) * gap;
    elements.push({ kind: 'kpis', y, height: kpiTotalH, items: tileItems });
    y += kpiTotalH + 18;
  }

  // 3. Body Blocks
  for (const block of model.blocks) {
    if (block.type === 'heading') {
      const hLines = wrapTextByWidth(block.text, Math.floor(contentWidth / 8.8));
      wrappedLineCount += hLines.length;
      const h = hLines.length * 22 + 8;
      elements.push({ kind: 'heading', y, height: h, lines: hLines, level: block.level });
      y += h + 6;
      continue;
    }

    if (block.type === 'callout') {
      const cLines = wrapTextByWidth(block.text, Math.floor((contentWidth - 28) / fontUnitPx));
      wrappedLineCount += cLines.length;
      const h = cLines.length * 20 + 20;
      elements.push({ kind: 'callout', y, height: h, lines: cLines });
      y += h + 12;
      continue;
    }

    if (block.type === 'paragraph') {
      const pLines = wrapTextByWidth(block.text, Math.floor(contentWidth / fontUnitPx));
      wrappedLineCount += pLines.length;
      const h = pLines.length * 20 + 6;
      elements.push({ kind: 'paragraph', y, height: h, lines: pLines });
      y += h + 8;
      continue;
    }

    if (block.type === 'list') {
      const itemLayouts = [];
      let listH = 0;
      for (const item of block.items) {
        const lLines = wrapTextByWidth(item, Math.floor((contentWidth - 20) / fontUnitPx));
        wrappedLineCount += lLines.length;
        itemLayouts.push({ yOffset: listH, lines: lLines });
        listH += lLines.length * 20 + 4;
      }
      elements.push({ kind: 'list', y, height: listH, items: itemLayouts });
      y += listH + 10;
      continue;
    }

    if (block.type === 'table') {
      tableCount += 1;
      const colWidths = computeTableColumnWidths(block.headers, block.rows, contentWidth);
      const cellPadX = 10;
      const headerCellLines = block.headers.map((hText, idx) => {
        const maxU = Math.max(4, Math.floor((colWidths[idx] - cellPadX * 2) / 7.2));
        const wrapped = wrapTextByWidth(hText, maxU);
        wrappedLineCount += wrapped.length;
        return wrapped;
      });
      const headerMaxLines = Math.max(1, ...headerCellLines.map((l) => l.length));
      const theadHeight = headerMaxLines * 18 + 16;

      const rowLayouts = [];
      let tbodyHeight = 0;
      for (let rIdx = 0; rIdx < block.rows.length; rIdx += 1) {
        rowCount += 1;
        const row = block.rows[rIdx];
        const cells = block.headers.map((_, cIdx) => {
          const text = String(row[cIdx] ?? '');
          const maxU = Math.max(4, Math.floor((colWidths[cIdx] - cellPadX * 2) / 7.1));
          const wrapped = wrapTextByWidth(text, maxU);
          wrappedLineCount += wrapped.length;
          const explicitAlign = block.alignments[cIdx];
          const align = explicitAlign && explicitAlign !== 'left'
            ? explicitAlign
            : (isNumericCell(text) ? 'right' : 'left');
          const badgeMatch = /^\[(.{1,12})\]$/.exec(text.trim());
          return {
            text,
            lines: wrapped,
            align,
            isNumeric: isNumericCell(text),
            badge: badgeMatch ? { label: badgeMatch[1], tone: inferBadgeTone(badgeMatch[1]) } : null,
          };
        });
        const maxLines = Math.max(1, ...cells.map((c) => c.lines.length));
        const rowHeight = maxLines * 19 + 14;
        rowLayouts.push({ yOffset: theadHeight + tbodyHeight, height: rowHeight, cells, zebra: rIdx % 2 === 1 });
        tbodyHeight += rowHeight;
      }

      const tableHeight = theadHeight + tbodyHeight;
      elements.push({
        kind: 'table',
        y,
        height: tableHeight,
        colWidths,
        theadHeight,
        headerCellLines,
        alignments: block.alignments,
        rows: rowLayouts,
      });
      y += tableHeight + 16;
    }
  }

  // 4. Footer
  const footerHeight = 42;
  elements.push({
    kind: 'footer',
    y,
    height: footerHeight,
    text: model.footerNote,
  });
  const totalHeight = y + footerHeight + 12;

  return {
    themeName,
    palette,
    width,
    height: totalHeight,
    padX,
    contentWidth,
    model,
    elements,
    metrics: {
      tableCount,
      rowCount,
      badgeCount: model.badges.length,
      kpiCount: model.kpis.length,
      wrappedLineCount,
    },
  };
}

function renderSvgFromLayout(layout) {
  const { palette, width, height, padX, contentWidth, elements } = layout;
  const fontSans = "'PingFang SC', 'Microsoft YaHei', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  const fontMono = "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace";

  const svgParts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(layout.model.title)}">`,
    '<defs>',
    `  <linearGradient id="srwHeaderAccent" x1="0%" y1="0%" x2="100%" y2="0%">`,
    `    <stop offset="0%" stop-color="${palette.headerAccent}" />`,
    `    <stop offset="100%" stop-color="#6366f1" />`,
    '  </linearGradient>',
    '</defs>',
    `<rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="${palette.bg}" />`,
    `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="12" fill="${palette.surface}" stroke="${palette.border}" stroke-width="1" />`,
  ];

  for (const el of elements) {
    if (el.kind === 'header') {
      svgParts.push(`<rect x="1" y="1" width="${width - 2}" height="${el.height}" rx="11" fill="${palette.headerBg}" />`);
      svgParts.push(`<rect x="1" y="1" width="${width - 2}" height="5" rx="2" fill="url(#srwHeaderAccent)" />`);
      let ty = 34;
      for (const line of el.titleLines) {
        svgParts.push(
          `<text x="${padX}" y="${ty}" fill="${palette.headerTitle}" font-family="${fontSans}" font-size="20" font-weight="700">${escapeXml(line)}</text>`
        );
        ty += 28;
      }
      if (el.subLines.length > 0) {
        ty += 2;
        for (const line of el.subLines) {
          svgParts.push(
            `<text x="${padX}" y="${ty}" fill="${palette.headerSub}" font-family="${fontSans}" font-size="13">${escapeXml(line)}</text>`
          );
          ty += 19;
        }
      }
      if (el.asOfDate) {
        svgParts.push(
          `<text x="${padX}" y="${ty + 2}" fill="${palette.headerSub}" font-family="${fontMono}" font-size="11.5">AS-OF: ${escapeXml(el.asOfDate)}</text>`
        );
        ty += 20;
      }
      if (el.badgeRows.length > 0) {
        ty += 6;
        for (const row of el.badgeRows) {
          for (const badge of row) {
            const toneStyle = resolveToneStyle(palette, badge.tone);
            const bx = padX + badge.xOffset;
            svgParts.push(
              `<rect x="${bx}" y="${ty - 14}" width="${badge.width}" height="22" rx="11" fill="${toneStyle.bg}" stroke="${toneStyle.border}" stroke-width="1" />`
            );
            svgParts.push(
              `<text x="${bx + badge.width / 2}" y="${ty + 1}" text-anchor="middle" fill="${toneStyle.text}" font-family="${fontSans}" font-size="11.5" font-weight="600">${escapeXml(badge.label)}</text>`
            );
          }
          ty += 28;
        }
      }
      continue;
    }

    if (el.kind === 'kpis') {
      for (const item of el.items) {
        const toneStyle = resolveToneStyle(palette, item.tone);
        svgParts.push(
          `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" rx="8" fill="${palette.kpiBg}" stroke="${palette.border}" stroke-width="1" />`
        );
        svgParts.push(
          `<text x="${item.x + 12}" y="${item.y + 22}" fill="${palette.textMuted}" font-family="${fontSans}" font-size="11.5">${escapeXml(item.label)}</text>`
        );
        svgParts.push(
          `<text x="${item.x + 12}" y="${item.y + 47}" fill="${palette.text}" font-family="${fontMono}" font-size="18" font-weight="700">${escapeXml(item.value)}</text>`
        );
        if (item.delta) {
          svgParts.push(
            `<text x="${item.x + 12}" y="${item.y + 64}" fill="${toneStyle.text}" font-family="${fontMono}" font-size="11.5" font-weight="600">${escapeXml(item.delta)}</text>`
          );
        }
      }
      continue;
    }

    if (el.kind === 'heading') {
      let hy = el.y + 18;
      for (const line of el.lines) {
        svgParts.push(
          `<text x="${padX}" y="${hy}" fill="${palette.text}" font-family="${fontSans}" font-size="${el.level <= 2 ? 15.5 : 14}" font-weight="700">${escapeXml(line)}</text>`
        );
        hy += 22;
      }
      svgParts.push(`<line x1="${padX}" y1="${el.y + el.height - 2}" x2="${padX + contentWidth}" y2="${el.y + el.height - 2}" stroke="${palette.border}" stroke-width="1" />`);
      continue;
    }

    if (el.kind === 'callout') {
      svgParts.push(`<rect x="${padX}" y="${el.y}" width="${contentWidth}" height="${el.height}" rx="6" fill="${palette.calloutBg}" />`);
      svgParts.push(`<rect x="${padX}" y="${el.y}" width="4" height="${el.height}" rx="2" fill="${palette.calloutBorder}" />`);
      let cy = el.y + 22;
      for (const line of el.lines) {
        svgParts.push(`<text x="${padX + 14}" y="${cy}" fill="${palette.text}" font-family="${fontSans}" font-size="12.5">${escapeXml(line)}</text>`);
        cy += 20;
      }
      continue;
    }

    if (el.kind === 'paragraph') {
      let py = el.y + 16;
      for (const line of el.lines) {
        svgParts.push(`<text x="${padX}" y="${py}" fill="${palette.text}" font-family="${fontSans}" font-size="13">${escapeXml(line)}</text>`);
        py += 20;
      }
      continue;
    }

    if (el.kind === 'list') {
      for (const item of el.items) {
        const iy = el.y + item.yOffset + 15;
        svgParts.push(`<circle cx="${padX + 6}" cy="${iy - 4}" r="2.6" fill="${palette.headerAccent}" />`);
        item.lines.forEach((line, idx) => {
          svgParts.push(
            `<text x="${padX + 18}" y="${iy + idx * 20}" fill="${palette.text}" font-family="${fontSans}" font-size="12.5">${escapeXml(line)}</text>`
          );
        });
      }
      continue;
    }

    if (el.kind === 'table') {
      svgParts.push(
        `<rect x="${padX}" y="${el.y}" width="${contentWidth}" height="${el.height}" rx="8" fill="${palette.surface}" stroke="${palette.borderStrong}" stroke-width="1" />`
      );
      svgParts.push(
        `<rect x="${padX + 1}" y="${el.y + 1}" width="${contentWidth - 2}" height="${el.theadHeight}" rx="7" fill="${palette.tableHeaderBg}" />`
      );

      let colX = padX;
      for (let c = 0; c < el.colWidths.length; c += 1) {
        const colW = el.colWidths[c];
        const align = el.alignments[c] || 'left';
        const anchor = align === 'right' ? 'end' : align === 'center' ? 'middle' : 'start';
        const textX = align === 'right' ? colX + colW - 10 : align === 'center' ? colX + colW / 2 : colX + 10;
        const hLines = el.headerCellLines[c] || [''];
        hLines.forEach((line, lIdx) => {
          svgParts.push(
            `<text x="${textX}" y="${el.y + 20 + lIdx * 18}" text-anchor="${anchor}" fill="${palette.tableHeaderText}" font-family="${fontSans}" font-size="12" font-weight="700">${escapeXml(line)}</text>`
          );
        });
        colX += colW;
      }

      for (const row of el.rows) {
        const ry = el.y + row.yOffset;
        if (row.zebra) {
          svgParts.push(`<rect x="${padX + 1}" y="${ry}" width="${contentWidth - 2}" height="${row.height}" fill="${palette.tableZebraBg}" />`);
        }
        svgParts.push(`<line x1="${padX}" y1="${ry}" x2="${padX + contentWidth}" y2="${ry}" stroke="${palette.border}" stroke-width="1" />`);
        let cx = padX;
        for (let c = 0; c < row.cells.length; c += 1) {
          const colW = el.colWidths[c];
          const cell = row.cells[c];
          if (cell.badge) {
            const toneStyle = resolveToneStyle(palette, cell.badge.tone);
            const bw = Math.min(colW - 12, Math.ceil(measureDisplayWidth(cell.badge.label) * 7.2) + 18);
            const bx = cx + 8;
            svgParts.push(
              `<rect x="${bx}" y="${ry + 6}" width="${bw}" height="20" rx="10" fill="${toneStyle.bg}" stroke="${toneStyle.border}" stroke-width="1" />`
            );
            svgParts.push(
              `<text x="${bx + bw / 2}" y="${ry + 20}" text-anchor="middle" fill="${toneStyle.text}" font-family="${fontSans}" font-size="11" font-weight="600">${escapeXml(cell.badge.label)}</text>`
            );
          } else {
            const anchor = cell.align === 'right' ? 'end' : cell.align === 'center' ? 'middle' : 'start';
            const textX = cell.align === 'right' ? cx + colW - 10 : cell.align === 'center' ? cx + colW / 2 : cx + 10;
            const font = cell.isNumeric ? fontMono : fontSans;
            cell.lines.forEach((line, lIdx) => {
              svgParts.push(
                `<text x="${textX}" y="${ry + 20 + lIdx * 19}" text-anchor="${anchor}" fill="${palette.text}" font-family="${font}" font-size="12">${escapeXml(line)}</text>`
              );
            });
          }
          cx += colW;
        }
      }
      continue;
    }

    if (el.kind === 'footer') {
      svgParts.push(`<line x1="${padX}" y1="${el.y + 4}" x2="${padX + contentWidth}" y2="${el.y + 4}" stroke="${palette.border}" stroke-width="1" />`);
      svgParts.push(
        `<text x="${padX}" y="${el.y + 26}" fill="${palette.footerText}" font-family="${fontSans}" font-size="11">${escapeXml(el.text)}</text>`
      );
    }
  }

  svgParts.push('</svg>');
  return svgParts.join('\n');
}

// ---------------------------------------------------------------------------
// Zero-Dependency Pure-Node PNG Encoder (RGBA + zlib + IEEE 802.3 CRC-32)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, dataBuf) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function encodePngRgba(width, height, rgbaBuf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const destStart = y * (stride + 1);
    rawScanlines[destStart] = 0; // filter None
    rgbaBuf.copy(rawScanlines, destStart + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(rawScanlines, { level: 6 });

  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function parseHexColor(hex) {
  const clean = String(hex || '#ffffff').replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 0;
  const g = parseInt(clean.slice(2, 4), 16) || 0;
  const b = parseInt(clean.slice(4, 6), 16) || 0;
  return [r, g, b, 255];
}

function fillRectRgba(buf, imgW, imgH, x, y, w, h, rgba) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(imgW, Math.ceil(x + w));
  const y1 = Math.min(imgH, Math.ceil(y + h));
  const [r, g, b, a] = rgba;
  for (let py = y0; py < y1; py += 1) {
    let idx = (py * imgW + x0) * 4;
    for (let px = x0; px < x1; px += 1) {
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
      idx += 4;
    }
  }
}

// ---------------------------------------------------------------------------
// Real System-Font PNG Rasterizer (Windows .NET System.Drawing · Microsoft YaHei)
// ---------------------------------------------------------------------------

const WINDOWS_GDI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Drawing',
  '$doc = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$w = [int]$doc.width; $h = [int]$doc.height',
  '$installed = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)',
  '$fc = New-Object System.Drawing.Text.InstalledFontCollection',
  'foreach ($fam in $fc.Families) { [void]$installed.Add($fam.Name) }',
  '$sans = "Arial"',
  'foreach ($cand in @("Microsoft YaHei", "Microsoft YaHei UI", "SimHei", "SimSun", "DengXian", "Segoe UI")) {',
  '  if ($installed.Contains($cand)) { $sans = $cand; break }',
  '}',
  '$mono = $sans',
  'foreach ($cand in @("Consolas", "Cascadia Mono", "Courier New")) {',
  '  if ($installed.Contains($cand)) { $mono = $cand; break }',
  '}',
  '$bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)',
  '$g = [System.Drawing.Graphics]::FromImage($bmp)',
  '$brushes = @{}; $pens = @{}; $fonts = @{}',
  'function Get-Brush([string]$hex) {',
  '  if (-not $brushes.ContainsKey($hex)) { $brushes[$hex] = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($hex)) }',
  '  return $brushes[$hex]',
  '}',
  'function Get-Pen([string]$hex, [float]$sw) {',
  '  $k = "$hex|$sw"',
  '  if (-not $pens.ContainsKey($k)) { $pens[$k] = New-Object System.Drawing.Pen([System.Drawing.ColorTranslator]::FromHtml($hex), $sw) }',
  '  return $pens[$k]',
  '}',
  'function Get-FontObj([string]$fam, [float]$sz, [bool]$bold) {',
  '  $k = "$fam|$sz|$bold"',
  '  if (-not $fonts.ContainsKey($k)) {',
  '    $st = if ($bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }',
  '    $fonts[$k] = New-Object System.Drawing.Font($fam, $sz, $st, [System.Drawing.GraphicsUnit]::Pixel)',
  '  }',
  '  return $fonts[$k]',
  '}',
  'try {',
  '  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias',
  '  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit',
  '  $g.Clear([System.Drawing.ColorTranslator]::FromHtml([string]$doc.bg))',
  '  $sfLeft = New-Object System.Drawing.StringFormat([System.Drawing.StringFormat]::GenericTypographic)',
  '  $sfLeft.FormatFlags = $sfLeft.FormatFlags -bor [System.Drawing.StringFormatFlags]::NoWrap',
  '  $sfLeft.Trimming = [System.Drawing.StringTrimming]::EllipsisCharacter',
  '  $sfCenter = New-Object System.Drawing.StringFormat($sfLeft); $sfCenter.Alignment = [System.Drawing.StringAlignment]::Center',
  '  $sfRight = New-Object System.Drawing.StringFormat($sfLeft); $sfRight.Alignment = [System.Drawing.StringAlignment]::Far',
  '  foreach ($op in $doc.ops) {',
  '    $kind = [string]$op.op',
  '    if ($kind -eq "rect") {',
  '      if ($op.fill) { $g.FillRectangle((Get-Brush ([string]$op.fill)), [float]$op.x, [float]$op.y, [float]$op.w, [float]$op.h) }',
  '      if ($op.stroke) { $g.DrawRectangle((Get-Pen ([string]$op.stroke) ([float]($op.sw))), [float]$op.x, [float]$op.y, [float]$op.w, [float]$op.h) }',
  '    } elseif ($kind -eq "line") {',
  '      $g.DrawLine((Get-Pen ([string]$op.color) ([float]($op.sw))), [float]$op.x1, [float]$op.y1, [float]$op.x2, [float]$op.y2)',
  '    } elseif ($kind -eq "circle") {',
  '      $r = [float]$op.r',
  '      $g.FillEllipse((Get-Brush ([string]$op.fill)), ([float]$op.cx - $r), ([float]$op.cy - $r), ($r * 2), ($r * 2))',
  '    } elseif ($kind -eq "text") {',
  '      $txt = [string]$op.text',
  '      if (-not $txt) { continue }',
  '      $fam = if ([bool]$op.mono -and ($txt -notmatch "[^\\x00-\\x7F°]")) { $mono } else { $sans }',
  '      $f = Get-FontObj $fam ([float]$op.size) ([bool]$op.bold)',
  '      $br = Get-Brush ([string]$op.color)',
  '      $al = [string]$op.align',
  '      $mw = [float]$op.maxWidth',
  '      $bh = [float]([Math]::Max(20, [float]$op.size * 1.6))',
  '      if ($al -eq "center") {',
  '        $boxW = if ($mw -gt 0) { $mw } else { [float]$w }',
  '        $rect = New-Object System.Drawing.RectangleF(([float]$op.x - $boxW / 2), [float]$op.y, $boxW, $bh)',
  '        $g.DrawString($txt, $f, $br, $rect, $sfCenter)',
  '      } elseif ($al -eq "right") {',
  '        $boxW = if ($mw -gt 0) { $mw } else { [float]$op.x }',
  '        $rect = New-Object System.Drawing.RectangleF(([float]$op.x - $boxW), [float]$op.y, $boxW, $bh)',
  '        $g.DrawString($txt, $f, $br, $rect, $sfRight)',
  '      } else {',
  '        $boxW = if ($mw -gt 0) { $mw } else { [float]([Math]::Max(10, $w - [float]$op.x)) }',
  '        $rect = New-Object System.Drawing.RectangleF([float]$op.x, [float]$op.y, $boxW, $bh)',
  '        $g.DrawString($txt, $f, $br, $rect, $sfLeft)',
  '      }',
  '    }',
  '  }',
  '  $ms = New-Object System.IO.MemoryStream',
  '  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
  '  $out = @{ fontFamily = $sans; pngBase64 = [Convert]::ToBase64String($ms.ToArray()) } | ConvertTo-Json -Compress',
  '  [Console]::Write($out)',
  '  $ms.Dispose(); $sfLeft.Dispose(); $sfCenter.Dispose(); $sfRight.Dispose()',
  '} finally {',
  '  foreach ($v in $brushes.Values) { $v.Dispose() }',
  '  foreach ($v in $pens.Values) { $v.Dispose() }',
  '  foreach ($v in $fonts.Values) { $v.Dispose() }',
  '  $g.Dispose(); $bmp.Dispose(); $fc.Dispose()',
  '}',
].join('\n');

const WINDOWS_GDI_SCRIPT_ENCODED = Buffer.from(WINDOWS_GDI_SCRIPT, 'utf16le').toString('base64');

function sanitizeRasterText(raw) {
  return String(raw ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function buildRasterDrawOps(layout) {
  const w = layout.width;
  const h = Math.min(MAX_PNG_HEIGHT, layout.height);
  const p = layout.palette;
  const padX = layout.padX;
  const contentWidth = layout.contentWidth;
  const ops = [
    { op: 'rect', x: 1, y: 1, w: w - 2, h: h - 2, fill: p.surface, stroke: p.border, sw: 1 },
  ];

  for (const el of layout.elements) {
    if (el.y >= h) break;
    if (el.kind === 'header') {
      ops.push({ op: 'rect', x: 1, y: 1, w: w - 2, h: el.height, fill: p.headerBg });
      ops.push({ op: 'rect', x: 1, y: 1, w: w - 2, h: 5, fill: p.headerAccent });
      let ty = 14;
      for (const line of el.titleLines || []) {
        ops.push({ op: 'text', x: padX, y: ty, text: sanitizeRasterText(line), color: p.headerTitle, size: 20, bold: true, align: 'left', maxWidth: contentWidth });
        ty += 28;
      }
      if ((el.subLines || []).length > 0) {
        ty += 4;
        for (const line of el.subLines) {
          ops.push({ op: 'text', x: padX, y: ty, text: sanitizeRasterText(line), color: p.headerSub, size: 13, align: 'left', maxWidth: contentWidth });
          ty += 19;
        }
      }
      if (el.asOfDate) {
        ops.push({ op: 'text', x: padX, y: ty + 2, text: `AS-OF: ${sanitizeRasterText(el.asOfDate)}`, color: p.headerSub, size: 11.5, mono: true, align: 'left', maxWidth: contentWidth });
        ty += 20;
      }
      if ((el.badgeRows || []).length > 0) {
        ty += 6;
        for (const row of el.badgeRows) {
          for (const badge of row) {
            const ts = resolveToneStyle(p, badge.tone);
            const bx = padX + badge.xOffset;
            ops.push({ op: 'rect', x: bx, y: ty, w: badge.width, h: 22, fill: ts.bg, stroke: ts.border, sw: 1 });
            ops.push({ op: 'text', x: bx + badge.width / 2, y: ty + 4, text: sanitizeRasterText(badge.label), color: ts.text, size: 11.5, bold: true, align: 'center', maxWidth: badge.width - 6 });
          }
          ty += 28;
        }
      }
    } else if (el.kind === 'kpis') {
      for (const item of el.items) {
        const ts = resolveToneStyle(p, item.tone);
        ops.push({ op: 'rect', x: item.x, y: item.y, w: item.width, h: item.height, fill: p.kpiBg, stroke: p.border, sw: 1 });
        ops.push({ op: 'text', x: item.x + 12, y: item.y + 9, text: sanitizeRasterText(item.label), color: p.textMuted, size: 11.5, align: 'left', maxWidth: item.width - 20 });
        ops.push({ op: 'text', x: item.x + 12, y: item.y + 27, text: sanitizeRasterText(item.value), color: p.text, size: 18, bold: true, mono: true, align: 'left', maxWidth: item.width - 20 });
        if (item.delta) {
          ops.push({ op: 'text', x: item.x + 12, y: item.y + 52, text: sanitizeRasterText(item.delta), color: ts.text, size: 11.5, bold: true, mono: true, align: 'left', maxWidth: item.width - 20 });
        }
      }
    } else if (el.kind === 'heading') {
      let hy = el.y + 3;
      for (const line of el.lines || []) {
        ops.push({ op: 'text', x: padX, y: hy, text: sanitizeRasterText(line), color: p.text, size: el.level <= 2 ? 15.5 : 14, bold: true, align: 'left', maxWidth: contentWidth });
        hy += 22;
      }
      ops.push({ op: 'line', x1: padX, y1: el.y + el.height - 2, x2: padX + contentWidth, y2: el.y + el.height - 2, color: p.border, sw: 1 });
    } else if (el.kind === 'callout') {
      ops.push({ op: 'rect', x: padX, y: el.y, w: contentWidth, h: el.height, fill: p.calloutBg });
      ops.push({ op: 'rect', x: padX, y: el.y, w: 4, h: el.height, fill: p.calloutBorder });
      let cy = el.y + 9;
      for (const line of el.lines || []) {
        ops.push({ op: 'text', x: padX + 14, y: cy, text: sanitizeRasterText(line), color: p.text, size: 12.5, align: 'left', maxWidth: contentWidth - 24 });
        cy += 20;
      }
    } else if (el.kind === 'paragraph') {
      let py = el.y + 3;
      for (const line of el.lines || []) {
        ops.push({ op: 'text', x: padX, y: py, text: sanitizeRasterText(line), color: p.text, size: 13, align: 'left', maxWidth: contentWidth });
        py += 20;
      }
    } else if (el.kind === 'list') {
      for (const item of el.items || []) {
        const iy = el.y + item.yOffset + 3;
        ops.push({ op: 'circle', cx: padX + 6, cy: iy + 8, r: 2.6, fill: p.headerAccent });
        (item.lines || []).forEach((line, idx) => {
          ops.push({ op: 'text', x: padX + 18, y: iy + idx * 20, text: sanitizeRasterText(line), color: p.text, size: 12.5, align: 'left', maxWidth: contentWidth - 22 });
        });
      }
    } else if (el.kind === 'table') {
      ops.push({ op: 'rect', x: padX, y: el.y, w: contentWidth, h: el.height, fill: p.surface, stroke: p.borderStrong, sw: 1 });
      ops.push({ op: 'rect', x: padX + 1, y: el.y + 1, w: contentWidth - 2, h: el.theadHeight, fill: p.tableHeaderBg });
      let colX = padX;
      for (let c = 0; c < el.colWidths.length; c += 1) {
        const colW = el.colWidths[c];
        const align = el.alignments[c] || 'left';
        const tx = align === 'right' ? colX + colW - 10 : align === 'center' ? colX + colW / 2 : colX + 10;
        (el.headerCellLines[c] || []).forEach((line, lIdx) => {
          ops.push({ op: 'text', x: tx, y: el.y + 8 + lIdx * 18, text: sanitizeRasterText(line), color: p.tableHeaderText, size: 12, bold: true, align, maxWidth: colW - 16 });
        });
        colX += colW;
      }
      for (const row of el.rows) {
        const ry = el.y + row.yOffset;
        if (ry >= h) break;
        if (row.zebra) ops.push({ op: 'rect', x: padX + 1, y: ry, w: contentWidth - 2, h: row.height, fill: p.tableZebraBg });
        ops.push({ op: 'line', x1: padX, y1: ry, x2: padX + contentWidth, y2: ry, color: p.border, sw: 1 });
        let cx = padX;
        for (let c = 0; c < row.cells.length; c += 1) {
          const colW = el.colWidths[c];
          const cell = row.cells[c];
          if (cell.badge) {
            const ts = resolveToneStyle(p, cell.badge.tone);
            const bw = Math.min(colW - 12, Math.max(28, Math.ceil(measureDisplayWidth(cell.badge.label) * 7.2) + 18));
            const bx = cx + Math.max(6, Math.floor((colW - bw) / 2));
            ops.push({ op: 'rect', x: bx, y: ry + 6, w: bw, h: 20, fill: ts.bg, stroke: ts.border, sw: 1 });
            ops.push({ op: 'text', x: bx + bw / 2, y: ry + 9, text: sanitizeRasterText(cell.badge.label), color: ts.text, size: 11, bold: true, align: 'center', maxWidth: bw - 4 });
          } else {
            const tx = cell.align === 'right' ? cx + colW - 10 : cell.align === 'center' ? cx + colW / 2 : cx + 10;
            (cell.lines || []).forEach((line, lIdx) => {
              ops.push({ op: 'text', x: tx, y: ry + 8 + lIdx * 19, text: sanitizeRasterText(line), color: p.text, size: 12, mono: cell.isNumeric, align: cell.align, maxWidth: colW - 16 });
            });
          }
          cx += colW;
        }
      }
    } else if (el.kind === 'footer') {
      ops.push({ op: 'line', x1: padX, y1: el.y + 4, x2: padX + contentWidth, y2: el.y + 4, color: p.border, sw: 1 });
      ops.push({ op: 'text', x: padX, y: el.y + 14, text: sanitizeRasterText(el.text), color: p.footerText, size: 11, align: 'left', maxWidth: contentWidth });
    }
  }
  return { width: w, height: h, bg: p.bg, ops };
}

async function renderOpsViaWindowsGdiPng(payload, options = {}) {
  const timeoutMs = Math.max(2000, Number(options.rasterTimeoutMs) || 15000);
  const psExe = String(options.powershellBin || 'powershell.exe');
  const jsonInput = JSON.stringify(payload);

  return new Promise((resolve, reject) => {
    const child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_GDI_SCRIPT_ENCODED], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(`Windows GDI PNG 渲染超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0) {
        const stderrText = Buffer.concat(errChunks).toString('utf8').trim();
        return finish(new Error(`Windows GDI PNG 渲染失败 (exit ${code}): ${stderrText.slice(0, 300)}`));
      }
      try {
        const raw = Buffer.concat(outChunks).toString('utf8').trim();
        const parsed = JSON.parse(raw);
        const pngBuffer = Buffer.from(String(parsed?.pngBase64 || ''), 'base64');
        if (pngBuffer.length < 32 || pngBuffer[0] !== 0x89 || pngBuffer[1] !== 0x50) {
          return finish(new Error('Windows GDI 未返回合法 PNG 字节流'));
        }
        return finish(null, {
          width: payload.width,
          height: payload.height,
          pngBuffer,
          fontFamily: String(parsed?.fontFamily || 'Microsoft YaHei'),
          renderer: 'windows_gdi_system_font',
        });
      } catch (err) {
        return finish(new Error(`解析 Windows GDI PNG 输出失败: ${err?.message || err}`));
      }
    });
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.end(jsonInput, 'utf8');
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function renderResearchCardSvg(input, options = {}) {
  const layout = layoutResearchCard(input, options);
  const svg = renderSvgFromLayout(layout);
  const sha256 = crypto.createHash('sha256').update(svg, 'utf8').digest('hex');
  return {
    ok: true,
    format: 'svg',
    renderer: 'svg_vector',
    fontFamily: null,
    textLegible: true,
    width: layout.width,
    height: layout.height,
    svg,
    sha256,
    metrics: layout.metrics,
  };
}

async function renderResearchCardPng(input, options = {}) {
  const layout = layoutResearchCard(input, options);
  const svg = renderSvgFromLayout(layout);
  let pngBuffer;
  let pngWidth = layout.width;
  let pngHeight = Math.min(MAX_PNG_HEIGHT, layout.height);
  let renderer = 'windows_gdi_system_font';
  let fontFamily = null;

  if (typeof options.svgToPng === 'function') {
    pngBuffer = await options.svgToPng(svg, { width: layout.width, height: layout.height });
    if (!Buffer.isBuffer(pngBuffer)) {
      throw new Error('options.svgToPng 必须返回 PNG Buffer');
    }
    renderer = 'custom_svg_to_png';
  } else if (process.platform === 'win32' && !options.disableSystemFontRasterizer) {
    try {
      const payload = buildRasterDrawOps(layout);
      const raster = await renderOpsViaWindowsGdiPng(payload, options);
      pngBuffer = raster.pngBuffer;
      pngWidth = raster.width;
      pngHeight = raster.height;
      fontFamily = raster.fontFamily;
      renderer = raster.renderer;
    } catch (err) {
      if (options.allowSvgFallback === true) {
        const svgSha = crypto.createHash('sha256').update(svg, 'utf8').digest('hex');
        return {
          ok: true,
          format: 'svg',
          degradedFromPng: true,
          degradeReason: err?.message || 'SYSTEM_FONT_RASTERIZER_UNAVAILABLE',
          renderer: 'svg_fallback',
          fontFamily: null,
          textLegible: true,
          width: layout.width,
          height: layout.height,
          svg,
          sha256: svgSha,
          metrics: layout.metrics,
        };
      }
      const wrapped = new Error(`系统字体 PNG 光栅化失败（禁止降级为不可读噪点）: ${err?.message || err}`);
      wrapped.code = 'PNG_FONT_RASTERIZER_UNAVAILABLE';
      throw wrapped;
    }
  } else {
    if (options.allowSvgFallback === true) {
      const svgSha = crypto.createHash('sha256').update(svg, 'utf8').digest('hex');
      return {
        ok: true,
        format: 'svg',
        degradedFromPng: true,
        degradeReason: 'SYSTEM_FONT_RASTERIZER_UNAVAILABLE',
        renderer: 'svg_fallback',
        fontFamily: null,
        textLegible: true,
        width: layout.width,
        height: layout.height,
        svg,
        sha256: svgSha,
        metrics: layout.metrics,
      };
    }
    const err = new Error('当前环境缺少系统字体 PNG 光栅化器，请改用 SVG 格式或传入 options.svgToPng / allowSvgFallback: true');
    err.code = 'PNG_FONT_RASTERIZER_UNAVAILABLE';
    throw err;
  }

  const sha256 = crypto.createHash('sha256').update(pngBuffer).digest('hex');
  return {
    ok: true,
    format: 'png',
    renderer,
    fontFamily,
    textLegible: true,
    width: pngWidth,
    height: pngHeight,
    svg,
    pngBuffer,
    byteLength: pngBuffer.length,
    sha256,
    metrics: layout.metrics,
  };
}

async function renderResearchCard(input, options = {}) {
  const fmt = String(options.format || 'svg').trim().toLowerCase();
  if (fmt === 'png') {
    return renderResearchCardPng(input, options);
  }
  return renderResearchCardSvg(input, options);
}

async function exportCardImageToFile(input, targetPath, options = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new Error('exportCardImageToFile requires valid targetPath');
  }
  const absPath = path.resolve(targetPath);
  const ext = path.extname(absPath).toLowerCase();
  const requestedFormat = options.format || (ext === '.png' ? 'png' : 'svg');
  const rendered = await renderResearchCard(input, { ...options, format: requestedFormat });
  const actualFormat = rendered.format;
  const payload = actualFormat === 'png' && rendered.pngBuffer ? rendered.pngBuffer : Buffer.from(rendered.svg, 'utf8');

  const dir = path.dirname(absPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${absPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, absPath);

  return {
    ok: true,
    format: actualFormat,
    renderer: rendered.renderer,
    fontFamily: rendered.fontFamily || null,
    textLegible: rendered.textLegible !== false,
    ...(rendered.degradedFromPng ? { degradedFromPng: true, degradeReason: rendered.degradeReason } : {}),
    filePath: absPath,
    width: rendered.width,
    height: rendered.height,
    byteLength: payload.length,
    sha256: rendered.sha256,
    metrics: rendered.metrics,
  };
}

module.exports = {
  PALETTES,
  escapeXml,
  charDisplayWidth,
  measureDisplayWidth,
  wrapTextByWidth,
  parseResearchMarkdown,
  layoutResearchCard,
  buildRasterDrawOps,
  encodePngRgba,
  renderResearchCardSvg,
  renderResearchCardPng,
  renderResearchCard,
  exportCardImageToFile,
};
