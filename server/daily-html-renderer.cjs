'use strict';

const { prepareDailyWindows } = require('./daily-review-window-service.cjs');
const { describeRule } = require('./daily-review-window.cjs');
const { verdictKind, hasAnchorEvidence } = require('./daily-review-anchors.cjs');

/**
 * 二级投研 · 每日 A 股复盘可视化研报 HTML 生成引擎
 *
 * 特性：
 * 1. 100% 单文件离线自包含（零外链 CDN），发微信 / 飞书 / 邮件 / 浏览器打开即看，并内置 @media print 打印/导出 PDF 排版；
 * 2. 若本地存在对应交易日的真实 1 分钟数据包（market_packets/YYYY-MM-DD_intraday_packet.json），
 *    自动内嵌 7 大指数 + 观察股 1 分钟高精度 SVG 分时曲线、连板梯队阶梯图、≥3只板块集群横向柱状图与美股快照条；
 * 3. 若为历史早期无数据包日期，自动从 Markdown 正文智能提取成交额、涨跌广度、涨跌停、评分与市场状态，同样生成高可读性研报；
 * 4. 智能消解大段文字墙：将日内四段节奏（①竞价→②早盘→③午盘→④尾盘）、双线分治、行为金融四象限、14张高频卡矩阵、
 *    上期跟踪锚状态看板、次日跟踪锚清单与缺口登记分别结构化排版；
 * 5. 在工作台内嵌预览模式（embedded=true）下，点击任意「卡片XXX / 认知卡XXX」徽章可通过 postMessage 唤起工作台右侧预览抽屉。
 */

const fs = require('node:fs');
const path = require('node:path');
const { hasCompleteBreadth } = require('./daily-market-breadth.cjs');
const { loadArchivedMarketPacket, resolveWorkspacePacketsDir } = require('./market-fetcher.cjs');
const { PATHS, getActiveProjectRootReadOnly } = require('./app-paths.cjs');
const { DISCLAIMER_TEXT, EXECUTION_BOUNDARY_TEXT } = require('./edition.cjs');
const {
  runContradictionAudit,
  evaluateContradictionResponseCoverage,
} = require('./contradiction-audit-engine.cjs');

function getExportHtmlDir() {
  return PATHS.exportHtmlDir;
}

/**
 * 安全只读加载同日结构化 Sidecar JSON（market_packets/YYYY-MM-DD_review_structured.json）
 * 历史 120+ 期无此文件时静默返回 null，绝不抛异常。
 */
function loadArchivedReviewSidecar(tradeDate, options = {}) {
  if (!tradeDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(tradeDate))) return null;
  try {
    const dir = options?.packetsDir
      ? path.resolve(String(options.packetsDir).trim())
      : resolveWorkspacePacketsDir(options?.workspaceId || getActiveProjectRootReadOnly());
    const p = path.join(dir, `${tradeDate}_review_structured.json`);
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function pctClass(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'flat';
  const n = Number(v);
  if (n > 0) return 'up';
  if (n < 0) return 'down';
  return 'flat';
}

function fmtYi(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  if (Math.abs(n) >= 10000) return `${(n / 10000).toFixed(3)} 万亿`;
  return `${n.toFixed(2)} 亿`;
}

const CITATION_KIND_META = Object.freeze({
  announcement: { label: '公告', cls: 'kind-ann' },
  zsxq: { label: '星球纪要', cls: 'kind-zsxq' },
  kline: { label: '1m分时', cls: 'kind-kline' },
  cognition: { label: '认知库', cls: 'kind-cog' },
  catalyst: { label: '催化证据', cls: 'kind-catalyst' },
  news: { label: '快讯', cls: 'kind-news' },
  report: { label: '研报', cls: 'kind-zsxq' },
});

/**
 * 构建句级证据索引（同时支持 [1]..[N] 与 [S01]/[S1]..[S99]）
 */
function buildCitationIndex(citations) {
  const map = new Map();
  const entries = [];
  const bind = (key,item) => {
    const normalized = String(key ?? '').trim().toUpperCase();
    if (!normalized) return;
    // 来源缺正文也要占住编号，防止后续同号来源被误配给它。
    if (!item.summary) { map.set(normalized, null); return; }
    const existing = map.get(normalized);
    if (!map.has(normalized)) map.set(normalized,item);
    else if (existing !== item) map.set(normalized,null); // Never resolve an ambiguous ref.
  };
  if (!Array.isArray(citations)) return { map, entries };
  for (let idx = 0; idx < citations.length; idx++) {
    const raw = citations[idx];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = {
      ref: raw.ref != null ? String(raw.ref).trim() : String(idx + 1),
      sourceId: raw.sourceId ? String(raw.sourceId).trim().toUpperCase() : '',
      kind: String(raw.kind || 'catalyst').trim().toLowerCase(),
      label: String(raw.label || raw.title || raw.source || '').trim(),
      summary: [raw.summary, raw.snippet, raw.excerpt]
        .find(value => typeof value === 'string' && value.trim())?.trim() || '',
      spanId: String(raw.spanId || '').trim(),
      availableAt: String(raw.availableAt || raw.publishedAt || raw.time || '').trim(),
      sourcePath: String(raw.sourcePath || raw.path || raw.url || '').trim(),
      anchor: 'citation-source-' + (idx + 1),
    };
    // 保留原始序号，包括旧档中空槽造成的间隔。正文与页脚引用同一份记录。
    entries.push(item);
    bind(item.ref,item);
    if (Array.isArray(raw.aliases)) for (const alias of raw.aliases) bind(alias,item);
    if (item.sourceId) {
      bind(item.sourceId,item);
      const m = item.sourceId.match(/^S0*(\d+)$/i);
      if (m) {
        bind('S' + m[1],item);
        bind('S' + String(m[1]).padStart(2, '0'),item);
      }
    }
  }
  return { map, entries };
}

function buildCitationMap(citations) {
  return buildCitationIndex(citations).map;
}

function renderCitationTooltipHtml(token, item) {
  const kindKey = String(item?.kind || 'catalyst').toLowerCase();
  const kindInfo = CITATION_KIND_META[kindKey] || { label: kindKey || '证据', cls: 'kind-catalyst' };
  const metaBits = [];
  if (item?.sourceId && item.sourceId.toUpperCase() !== String(token).toUpperCase()) {
    metaBits.push(item.sourceId);
  }
  if (item?.availableAt) {
    metaBits.push(item.availableAt.replace('T', ' ').slice(0, 19));
  }
  const labelText = item?.label || `证据条目 ${token}`;
  const summaryHtml = item?.summary
    ? `<span class="cite-pop-summary">${esc(item.summary)}</span>`
    : '';
  const pathHtml = item?.sourcePath
    ? `<span class="cite-pop-path mono">${esc(item.sourcePath)}</span>`
    : '';
  const isSrcToken = /^S\d+$/i.test(String(token));
  return `<span class="cite-wrap" tabindex="0" data-cite-ref="${esc(token)}"><a href="#${esc(item.anchor)}"><sup class="cite-badge${isSrcToken ? ' cite-badge-src' : ''}">[${esc(token)}]</sup></a><span class="cite-pop" role="tooltip"><span class="cite-pop-head"><span class="cite-kind ${kindInfo.cls}">${esc(kindInfo.label)}</span>${metaBits.length ? `<span class="cite-pop-meta mono">${esc(metaBits.join(' · '))}</span>` : ''}</span><span class="cite-pop-label">${esc(labelText)}</span>${summaryHtml}${pathHtml}</span></span>`;
}

/**
 * 富文本微排版：保留粗体、高亮「未获得（已记缺口）」、
 * 将 [C:xxx] / [M:xxx] / 卡片XXX / 认知卡XXX / 冲突XX 转为可点击语义徽章（postMessage 唤起 EntityPreviewDrawer），
 * 并支持句级 [1]..[N] / [Sxx] 悬浮证据气泡（零外链）。
 */
function formatRichInline(rawText, citationMap = null) {
  let html = esc(rawText || '');

  // 加粗 **...**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  // 标红/琥珀高亮 缺失与缺口提示
  html = html.replace(
    /(未获得（已记缺口）|未获得\(已记缺口\)|已记缺口|无根\/待研|待核)/g,
    '<span class="inline-gap">$1</span>'
  );

  // [C:xxx] 认知卡显式双链标识（点击 postMessage 唤起 EntityPreviewDrawer）
  html = html.replace(/\[C:(\d{2,4})\]/g, (m, id) => {
    if (citationMap?.checked) {
      const hit = citationMap.get('C:' + id);
      return hit ? renderCitationTooltipHtml('C:' + id,hit) : '<span class="inline-gap">[C:' + id + ' 未解析]</span>';
    }
    return `<button type="button" class="chip chip-cog" data-kind="cognition" data-id="${id}">[C:${id}]</button>`;
  });

  // [M:xxx] 方法论卡显式双链标识（点击 postMessage 唤起 EntityPreviewDrawer）
  html = html.replace(/\[M:(\d{2,4})\]/g, (m, id) => {
    return `<button type="button" class="chip chip-method" data-kind="methodology" data-id="${id}">[M:${id}]</button>`;
  });

  // 认知卡 XXX / 认知 XXX
  html = html.replace(/(认知卡?\s?)(\d{3})\b/g, (m, prefix, id) => {
    return `<button type="button" class="chip chip-cog" data-kind="cognition" data-id="${id}">${prefix}${id}</button>`;
  });

  // 方法论 卡片 XXX / 卡 XXX（避免误命中 3 位普通数字或“认知卡XXX”里的“卡XXX”）
  html = html.replace(/(?<!认知)(卡片\s?|卡)(\d{3})\b/g, (m, prefix, id) => {
    return `<button type="button" class="chip chip-method" data-kind="methodology" data-id="${id}">${prefix}${id}</button>`;
  });

  // 冲突 X
  html = html.replace(/(冲突\s?)(\d{1,2})\b/g, (m, prefix, id) => {
    return `<button type="button" class="chip chip-conflict" data-kind="conflict" data-id="${id}">${prefix}${id}</button>`;
  });

  // 句级证据角标 [1]..[N] / [S01]..[S99]（纯 CSS/内联 JS 悬浮气泡）
  html = html.replace(/\[((?:S\d{1,3})|(?:\d{1,3}))\]/gi, (m, rawTok) => {
    const tok = String(rawTok).trim();
    const upper = tok.toUpperCase();
    const hit =
      (citationMap instanceof Map && (citationMap.get(tok) || citationMap.get(upper))) ||
      null;
    if (hit) {
      return renderCitationTooltipHtml(upper.startsWith('S') ? upper : tok, hit);
    }
    return '<span class="inline-gap" title="引用与来源未能唯一对应">[' + esc(upper) + ' 未解析]</span>';
  });

  return html;
}

/**
 * 通用 Markdown 片段转整洁 HTML（支持无序/有序列表、表格、小标题、以及长段落智能分句）
 */
function renderCleanMarkdown(mdText, citationMap = null) {
  if (!mdText || !mdText.trim()) return '<p class="muted">（无记录）</p>';
  const cleaned = mdText
    .replace(/^[一二三四五六七八九十]+、[^｜\n]{1,20}[｜|]\s*/gm, '')
    .trim();

  const lines = cleaned.split(/\r?\n/);
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i++;
      continue;
    }

    // Markdown 表格
    if (line.startsWith('|') && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const headers = line.slice(1, -1).split('|').map((s) => s.trim());
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(lines[i].trim().slice(1, -1).split('|').map((s) => s.trim()));
        i++;
      }
      blocks.push(
        `<div class="tbl-wrap"><table class="rpt-table"><thead><tr>${headers
          .map((h) => `<th>${formatRichInline(h, citationMap)}</th>`)
          .join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${formatRichInline(c, citationMap)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`
      );
      continue;
    }

    // 子标题 ####
    if (/^####\s+/.test(line)) {
      blocks.push(`<h4 class="sub-h4">${formatRichInline(line.replace(/^####\s+/, ''), citationMap)}</h4>`);
      i++;
      continue;
    }

    // 列表项
    if (/^[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ''));
        i++;
      }
      blocks.push(
        `<ul class="rpt-list">${items.map((it) => `<li>${formatRichInline(it, citationMap)}</li>`).join('')}</ul>`
      );
      continue;
    }

    // 普通段落：若单段超过 260 字且含多句，按关键锚点或句号适当分段，防止文字墙
    if (line.length > 260) {
      const parts = splitDenseParagraph(line);
      if (parts.length > 1) {
        blocks.push(
          `<ul class="rpt-list rpt-list-soft">${parts.map((p) => `<li>${formatRichInline(p, citationMap)}</li>`).join('')}</ul>`
        );
      } else {
        blocks.push(`<p class="rpt-p">${formatRichInline(line, citationMap)}</p>`);
      }
    } else {
      blocks.push(`<p class="rpt-p">${formatRichInline(line, citationMap)}</p>`);
    }
    i++;
  }

  return blocks.join('\n');
}

function splitDenseParagraph(text) {
  // 优先按 ①②③④ 分段
  if (/[①②③④⑤]/.test(text) && (text.match(/[①②③④⑤⑥⑦⑧⑨⑩]/g) || []).length >= 2) {
    const segs = text.split(/(?=[①②③④⑤⑥⑦⑧⑨⑩])/).map((s) => s.trim()).filter(Boolean);
    if (segs.length >= 2) return segs;
  }
  // 否则按句号合并成每段 ~140 字的易读微段
  const sentences = text.split(/(?<=。)/).map((s) => s.trim()).filter(Boolean);
  if (sentences.length <= 2) return [text];
  const out = [];
  let buf = '';
  for (const s of sentences) {
    if (buf.length + s.length > 170 && buf) {
      out.push(buf);
      buf = s;
    } else {
      buf += s;
    }
  }
  if (buf) out.push(buf);
  return out;
}

const UI_THEME_META = Object.freeze({
  paper_light: { baseTheme: 'light', bg: '#f6f5f0' },
  tv_light: { baseTheme: 'light', bg: '#ffffff' },
  tv_dark: { baseTheme: 'dark', bg: '#131722' },
  midnight_dark: { baseTheme: 'dark', bg: '#0d121a' },
});

function normalizeUiTheme(rawUiTheme) {
  const k = String(rawUiTheme || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(UI_THEME_META, k) ? k : '';
}

function safeCssColor(raw, fallback = '#475569') {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+|1\.0+))?\s*\)$/i.test(s)) return s;
  if (/^hsla?\(\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+|1\.0+))?\s*\)$/i.test(s)) return s;
  if (/^var\(--[a-zA-Z0-9_-]+\)$/.test(s)) return s;
  return fallback;
}

/**
 * 服务端生成高精 1 分钟分时 SVG（纯矢量零依赖，含昨收虚线、黄色均价线、涨跌渐变面积、最高/最低点标记）
 */
function buildIntradaySvg(points, { width = 280, height = 74, highTime, lowTime, mini = false } = {}) {
  if (!Array.isArray(points) || points.length < 2) {
    return `<div class="svg-empty">无分钟序列</div>`;
  }
  const finitePricePts = points.filter((pt) => pt && pt.p !== null && pt.p !== undefined && Number.isFinite(Number(pt.p)));
  if (finitePricePts.length < 2) {
    return `<div class="svg-empty">无分钟序列</div>`;
  }
  const vals = points
    .flatMap((pt) => [
      pt && pt.p != null ? Number(pt.p) : NaN,
      pt && pt.a != null ? Number(pt.a) : NaN,
    ])
    .filter(Number.isFinite);
  vals.push(0);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const span = Math.max(0.25, rawMax - rawMin);
  const minV = rawMin - span * 0.14;
  const maxV = rawMax + span * 0.14;

  const padX = mini ? 3 : 5;
  const padY = mini ? 4 : 7;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const toX = (idx) => padX + (idx / Math.max(1, points.length - 1)) * innerW;
  const toY = (v) => padY + innerH - ((v - minV) / (maxV - minV)) * innerH;

  const lastFinite = finitePricePts[finitePricePts.length - 1];
  const lastPct = Number(lastFinite?.p || 0);
  const isUp = lastPct >= 0;
  const strokeColor = isUp ? '#d92d20' : '#15803d';
  const fillColor = isUp ? 'rgba(217, 45, 32, 0.12)' : 'rgba(21, 128, 61, 0.12)';
  const zeroY = toY(0);

  const priceCoordPairs = [];
  const avgCoordPairs = [];
  points.forEach((pt, i) => {
    if (pt && pt.p !== null && pt.p !== undefined && Number.isFinite(Number(pt.p))) {
      priceCoordPairs.push({ idx: i, coord: `${toX(i).toFixed(1)},${toY(Number(pt.p)).toFixed(1)}` });
    }
    if (pt && pt.a !== null && pt.a !== undefined && Number.isFinite(Number(pt.a))) {
      avgCoordPairs.push(`${toX(i).toFixed(1)},${toY(Number(pt.a)).toFixed(1)}`);
    }
  });
  const pricePts = priceCoordPairs.map((x) => x.coord).join(' ');
  const firstX = toX(priceCoordPairs[0].idx).toFixed(1);
  const lastX = toX(priceCoordPairs[priceCoordPairs.length - 1].idx).toFixed(1);
  const areaPath = `M ${firstX},${zeroY.toFixed(1)} L ${priceCoordPairs
    .map((x) => x.coord)
    .join(' L ')} L ${lastX},${zeroY.toFixed(1)} Z`;
  const avgPolylineHtml =
    avgCoordPairs.length >= 2
      ? `<polyline fill="none" stroke="#d97706" stroke-width="${mini ? 1 : 1.15}" stroke-opacity="0.82" points="${avgCoordPairs.join(' ')}"/>`
      : '';

  let hiDot = '';
  let loDot = '';
  if (!mini) {
    const hiIdx = highTime
      ? points.findIndex((p) => p && p.t >= highTime && p.p != null && Number.isFinite(Number(p.p)))
      : points.reduce(
          (best, p, i) =>
            p && p.p != null && Number.isFinite(Number(p.p)) && (best < 0 || Number(p.p) > Number(points[best].p))
              ? i
              : best,
          -1
        );
    const loIdx = lowTime
      ? points.findIndex((p) => p && p.t >= lowTime && p.p != null && Number.isFinite(Number(p.p)))
      : points.reduce(
          (best, p, i) =>
            p && p.p != null && Number.isFinite(Number(p.p)) && (best < 0 || Number(p.p) < Number(points[best].p))
              ? i
              : best,
          -1
        );
    if (hiIdx >= 0 && Number.isFinite(Number(points[hiIdx]?.p))) {
      hiDot = `<circle cx="${toX(hiIdx).toFixed(1)}" cy="${toY(Number(points[hiIdx].p)).toFixed(1)}" r="2.8" fill="#d92d20" stroke="#fff" stroke-width="1"/>`;
    }
    if (loIdx >= 0 && Number.isFinite(Number(points[loIdx]?.p))) {
      loDot = `<circle cx="${toX(loIdx).toFixed(1)}" cy="${toY(Number(points[loIdx].p)).toFixed(1)}" r="2.8" fill="#15803d" stroke="#fff" stroke-width="1"/>`;
    }
  }

  return `<svg viewBox="0 0 ${width} ${height}" class="spark-svg${mini ? ' spark-mini' : ''}" preserveAspectRatio="none">
    <line x1="${padX}" y1="${zeroY.toFixed(1)}" x2="${width - padX}" y2="${zeroY.toFixed(1)}" stroke="currentColor" stroke-opacity="0.24" stroke-dasharray="3 3" stroke-width="1"/>
    ${!mini ? `<line x1="${(width / 2).toFixed(1)}" y1="${padY}" x2="${(width / 2).toFixed(1)}" y2="${height - padY}" stroke="currentColor" stroke-opacity="0.09" stroke-width="1"/>` : ''}
    <path d="${areaPath}" fill="${fillColor}"/>
    ${avgPolylineHtml}
    <polyline fill="none" stroke="${strokeColor}" stroke-width="${mini ? 1.5 : 1.8}" stroke-linejoin="round" points="${pricePts}"/>
    ${hiDot}${loDot}
  </svg>`;
}

/**
 * 圆形评分仪表盘 SVG
 */
function buildScoreGaugeSvg(score) {
  const num = Number.isFinite(Number(score)) ? Math.max(0, Math.min(10, Number(score))) : null;
  const r = 38;
  const circ = 2 * Math.PI * r;
  const pct = num !== null ? num / 10 : 0;
  const dash = (pct * circ).toFixed(1);
  const color =
    num === null ? '#64748b' : num >= 6.5 ? '#15803d' : num >= 5.0 ? '#d97706' : '#dc2626';
  const gradeLabel =
    num === null ? '未评分' : num >= 7.0 ? '偏强修复' : num >= 6.0 ? '结构偏多' : num >= 5.0 ? '震荡分化' : num >= 4.0 ? '弱势防守' : '冰点风险';

  return `<div class="score-gauge">
    <svg viewBox="0 0 96 96" width="94" height="94">
      <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--border)" stroke-width="7.5"/>
      <circle cx="48" cy="48" r="${r}" fill="none" stroke="${color}" stroke-width="7.5"
        stroke-linecap="round" stroke-dasharray="${dash} ${circ.toFixed(1)}"
        transform="rotate(-90 48 48)"/>
      <text x="48" y="47" text-anchor="middle" class="gauge-num" fill="var(--text)">${num !== null ? num.toFixed(1) : '—'}</text>
      <text x="48" y="63" text-anchor="middle" class="gauge-sub" fill="var(--muted)">/ 10 分</text>
    </svg>
    <div class="gauge-tag" style="color:${color};border-color:${color}44;background:${color}14">${gradeLabel}</div>
  </div>`;
}

/**
 * 从台账原文中恢复多行“市场状态”（兼容 parser 仅提取首行的情况）
 */
function extractFullMarketState(marketState, rawMarkdown) {
  const base = String(marketState || '').trim();
  const raw = String(rawMarkdown || '');
  if (!raw) return base;
  const lines = raw.split(/\r?\n/);
  const idx = lines.findIndex((l) => /^-\s*\*\*市场状态\*\*[：:]/.test(l.trim()));
  if (idx === -1) return base;
  const firstLine = lines[idx].trim().replace(/^-\s*\*\*市场状态\*\*[：:]\s*/, '').trim();
  const collected = [firstLine];
  for (let i = idx + 1; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (!ln) break;
    if (/^(?:[-*•]\s*\*\*|\*\*|#{1,4}\s|---|[①②③④⑤])/.test(ln)) break;
    if (/^([^=＝：:\n]{2,14})\s*[=＝：:]/.test(ln)) {
      collected.push(ln);
    } else {
      break;
    }
  }
  const joined = collected.filter(Boolean).join('\n');
  return joined.length > base.length ? joined : base;
}

/**
 * 解析“市场状态”字符串（支持半角 =、全角 ＝(\uFF1D)、全角/半角冒号、换行与句末分段）为结构化卡片
 * 杜绝投机/趋势成长/防御三联卡片因全角符号或换行退化为单张粘连卡片。
 */
function parseMarketStateCards(marketState) {
  if (!marketState || !String(marketState).trim()) return [];
  const normalized = String(marketState).replace(/\r\n/g, '\n').trim();
  const rawLines = normalized.split(/\n+/).map((l) => l.trim()).filter(Boolean);

  const parts = [];
  for (const line of rawLines) {
    // 先按分号拆分，再兼容同段句号后紧跟新键值（如“...防守风险。新开仓＝...”）
    const semiSegs = line.split(/[；;]+/).map((s) => s.trim()).filter(Boolean);
    for (const seg of semiSegs) {
      const subSegs = seg
        .split(/(?<=。)\s*(?=(?:[-*•]\s*)?(?:\*\*)?[^=＝：:\s。；;\n]{2,14}(?:\*\*)?\s*[=＝])/)
        .map((s) => s.trim())
        .filter(Boolean);
      parts.push(...subSegs);
    }
  }

  const cards = [];
  for (const rawPart of parts) {
    const p = rawPart.replace(/^[-*•]\s+/, '').trim();
    if (!p) continue;
    // 兼容 **标签**＝内容 或 标签＝内容 或 标签：内容
    const cleanedForMatch = p.replace(/^\*\*([^*\n]{2,14})\*\*\s*([=＝：:])/, '$1$2');
    const m = cleanedForMatch.match(/^([^=＝：:\n]{2,14})\s*[=＝：:]\s*(.+)$/);
    const rawLabel = m ? m[1].trim() : '';
    const isValidLabel = Boolean(
      m &&
        /[A-Za-z\u4e00-\u9fa5]/.test(rawLabel) &&
        !/^\d{1,2}$/.test(rawLabel)
    );
    if (isValidLabel) {
      const label = rawLabel;
      const tone = /投机|短线|情绪/.test(label)
        ? 'amber'
        : /成长|趋势|价值/.test(label)
        ? 'navy'
        : /持仓|新开仓|新观察|仓位|操作|纪律/.test(label)
        ? 'crimson'
        : 'teal';
      cards.push({ label, text: m[2].trim(), tone });
    } else if (cards.length > 0) {
      cards[cards.length - 1].text += `；${p}`;
    } else {
      cards.push({ label: '市场状态', text: p, tone: 'navy' });
    }
  }
  return cards;
}

/**
 * 从无 packet 的历史 Markdown 正文提取基础 KPI，让历史旧复盘也能呈现核心指标条
 */
function extractFallbackKpis(rawText) {
  const txt = String(rawText || '');
  const amtMatch =
    txt.match(/(?:沪深两市|沪深|两市)?成交(?:额)?[^0-9\n]{0,12}([0-9]+(?:\.[0-9]+)?)\s*(万亿|亿元|亿)/) ||
    txt.match(/([0-9]+(?:\.[0-9]+)?)\s*万亿/);
  let twoMarketAmtStr = '—';
  if (amtMatch) {
    const v = Number(amtMatch[1]);
    const unit = amtMatch[2] || '万亿';
    twoMarketAmtStr = unit.includes('万') ? `${v} 万亿` : v >= 10000 ? `${(v / 10000).toFixed(3)} 万亿` : `${v} 亿`;
  }

  const volDeltaMatch = txt.match(/(放量|缩量)[^0-9\n]{0,8}([0-9]+(?:\.[0-9]+)?)\s*(亿|%|pct)/);
  const volSub = volDeltaMatch ? `较前日 ${volDeltaMatch[1]} ${volDeltaMatch[2]}${volDeltaMatch[3]}` : '以台账原文为准';

  const redMatch = txt.match(/红盘率[^0-9\n]{0,8}([0-9]+(?:\.[0-9]+)?)%/);
  const upDownMatch = txt.match(/(\d{3,4})\s*涨[^\d]{1,6}(\d{3,4})\s*跌/) || txt.match(/涨\s*(\d{3,4})[^\d]{1,6}跌\s*(\d{3,4})/);
  const up = upDownMatch ? Number(upDownMatch[1]) : null;
  const down = upDownMatch ? Number(upDownMatch[2]) : null;
  const redRatePct = redMatch
    ? Number(redMatch[1])
    : up !== null && down !== null && up + down > 0
    ? Number(((up / (up + down)) * 100).toFixed(1))
    : null;

  const ztMatch = txt.match(/(?:非ST)?涨停\s*(\d{1,3})/) || txt.match(/(\d{1,3})\s*(?:只|家)?涨停/);
  const dtMatch = txt.match(/(?:非ST)?跌停\s*(\d{1,3})/) || txt.match(/(\d{1,3})\s*(?:只|家)?跌停/);
  const zbMatch = txt.match(/炸板\s*(\d{1,3})/) || txt.match(/(\d{1,3})\s*(?:只|家)?炸板/);
  const sealMatch = txt.match(/封板率\s*([0-9]+(?:\.[0-9]+)?)%/);
  const boardMatch = txt.match(/(?:最高连板(?:高度)?|高度(?:重建至|降至|回升至|维持)?)\s*(\d{1,2})\s*板/) || txt.match(/双(\d)板/);

  return {
    twoMarketAmtStr,
    volSub,
    redRatePct,
    up,
    down,
    ztCount: ztMatch ? Number(ztMatch[1]) : null,
    dtCount: dtMatch ? Number(dtMatch[1]) : null,
    zbCount: zbMatch ? Number(zbMatch[1]) : null,
    sealRatePct: sealMatch ? Number(sealMatch[1]) : null,
    maxBoard: boardMatch ? Number(boardMatch[1]) : null,
  };
}

/**
 * 智能解析“日内结构”文本 → 2×2 四阶段时间轴（竞价/早盘/午盘/尾盘）+ 指数脉冲/逐股分时卡片
 * 兼容：
 * - 行内旧格式：`① 竞价与开盘：... ② 早盘：...`
 * - Markdown 列表 + 粗体 + 全角空格 `\u3000`：` - **① 竞价与开盘**　...`
 * - 含前置口径声明 `- **口径声明**　...` 与后置 `- **指数分钟核对**` / `- **逐股分时（9只全列）**`
 */
function renderIntradayTimelineSection(content, citationMap = null) {
  if (!content || !content.trim()) return '';
  const cleaned = content
    .replace(/\r\n/g, '\n')
    .replace(/^四、日内结构[｜|]\s*/, '')
    .trim();

  // 检查是否具备可拆分的多阶段 ①②③④ 结构
  const stageNumsFound = new Set(cleaned.match(/[①②③④]/g) || []);
  const hasStages =
    stageNumsFound.size >= 2 ||
    (stageNumsFound.size >= 1 && /(竞价|开盘)/.test(cleaned) && /(早盘|午盘|尾盘)/.test(cleaned));
  if (!hasStages) {
    return renderCleanMarkdown(cleaned, citationMap);
  }

  let mainFlow = cleaned;
  let stockIntraday = '';
  let tenMinSummary = '';
  let leadNote = '';

  // 1. 先按出现位置从后往前剥离“逐股分时”与“七指数最大10分钟 / 指数分钟核对”尾段，避免粘连进阶段 ④
  const tailPatterns = [
    {
      key: 'stock',
      re: /(?:^|\n)[ \t]*(?:[-*•][ \t]+)?(?:\*\*)?逐股分时(?:[（(][^）)\n]*[）)])?(?:\*\*)?[ \t\u3000：:]*/,
    },
    {
      key: 'tenMin',
      re: /(?:^|\n)[ \t]*(?:[-*•][ \t]+)?(?:\*\*)?(?:七指数最大10分钟|指数分钟核对)[^：\n:\u3000*]*(?:\*\*)?[ \t\u3000：:]*/,
    },
  ];
  const tailHits = tailPatterns
    .map((tp) => {
      const m = mainFlow.match(tp.re);
      return m ? { key: tp.key, index: m.index, matchLen: m[0].length } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.index - a.index);

  for (const hit of tailHits) {
    const body = mainFlow.slice(hit.index + hit.matchLen).trim();
    mainFlow = mainFlow.slice(0, hit.index).trim();
    if (hit.key === 'stock') stockIntraday = body;
    else tenMinSummary = body;
  }

  // 2. 提取首段 ① 之前的前置说明（如“- **口径声明**　...”）
  const firstStageMatch = mainFlow.match(/(?:^|\n)[ \t]*(?:[-*•][ \t]+)?(?:\*\*[ \t]*)?①/);
  if (firstStageMatch && firstStageMatch.index > 0) {
    leadNote = mainFlow.slice(0, firstStageMatch.index).trim();
    mainFlow = mainFlow.slice(firstStageMatch.index).trim();
  }

  // 3. 剥离阶段行首的 Markdown 列表符 `- ` / `* ` / `• `，将 `**① 标题**` 规范为 `① **标题**` 后按 ①②③④ 精确切分
  const normalizedFlow = mainFlow
    .replace(/(?:^|\n)[ \t]*[-*•][ \t]+(?=(?:\*\*[ \t]*)?[①②③④])/g, '\n')
    .replace(/\*\*[ \t]*([①②③④])[ \t]*([^*\n]+?)[ \t]*\*\*/g, '$1 **$2**')
    .trim();
  const stageMatches = normalizedFlow
    .split(/(?=[①②③④])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const stageMeta = [
    { key: '09:15–09:30', label: '竞价与开盘', tone: 'navy' },
    { key: '09:30–11:30', label: '早盘博弈', tone: 'amber' },
    { key: '13:00–14:30', label: '午盘主浪', tone: 'crimson' },
    { key: '14:30–15:00', label: '尾盘定调', tone: 'teal' },
  ];
  const circledMap = { '①': 0, '②': 1, '③': 2, '④': 3 };

  const leadHtml = leadNote
    ? `<div class="mini-callout" style="margin-top:0;margin-bottom:12px">${renderCleanMarkdown(leadNote, citationMap)}</div>`
    : '';

  const timelineHtml = `<div class="timeline-grid">${stageMatches
    .map((rawSeg, idx) => {
      const seg = rawSeg.replace(/^[-*•][ \t]+/, '').trim();
      const circledMatch = seg.match(/[①②③④]/);
      const metaIdx = circledMatch && circledMap[circledMatch[0]] != null ? circledMap[circledMatch[0]] : idx;
      const meta = stageMeta[metaIdx] || stageMeta[idx] || { key: '', label: `阶段 ${idx + 1}`, tone: 'navy' };

      let rawTitle = '';
      let body = '';
      const boldWrapped = seg.match(/^\*\*[ \t]*[①②③④][ \t]*([^*\n]+?)[ \t]*\*\*[ \t\u3000：:]*([\s\S]*)$/);
      const boldAfterNum = !boldWrapped && seg.match(/^[①②③④][ \t]*\*\*[ \t]*([^*\n]+?)[ \t]*\*\*[ \t\u3000：:]*([\s\S]*)$/);
      const plainWithSep =
        !boldWrapped &&
        !boldAfterNum &&
        seg.match(/^[①②③④][ \t]*([^：:\u3000\n]{1,24}?)[：:\u3000][ \t\u3000]*([\s\S]+)$/);

      if (boldWrapped) {
        rawTitle = boldWrapped[1].trim();
        body = boldWrapped[2].trim();
      } else if (boldAfterNum) {
        rawTitle = boldAfterNum[1].trim();
        body = boldAfterNum[2].trim();
      } else if (plainWithSep) {
        rawTitle = plainWithSep[1].trim();
        body = plainWithSep[2].trim();
      } else {
        rawTitle = meta.label;
        body = seg.replace(/^(?:\*\*[ \t]*)?[①②③④][ \t]*(?:\*\*)?[ \t\u3000：:]*/, '').trim();
      }

      // 剥离标题末尾可能残留的冒号或粗体符号，并提取标题内置的时间窗（如 09:30–10:00 竞价）
      let cleanTitle = rawTitle.replace(/\*\*/g, '').replace(/[：:]\s*$/, '').trim();
      let timeTag = meta.key;
      const inlineTimeMatch = cleanTitle.match(/^(\d{2}:\d{2}\s*[–—\-~]\s*\d{2}:\d{2})\s*(.*)$/);
      if (inlineTimeMatch) {
        timeTag = inlineTimeMatch[1].replace(/\s+/g, '');
        cleanTitle = inlineTimeMatch[2].trim() || meta.label;
      }

      return `<div class="stage-card stage-${meta.tone}">
        <div class="stage-head">
          <span class="stage-num">${metaIdx + 1}</span>
          <span class="stage-title">${esc(cleanTitle || meta.label)}</span>
          ${timeTag ? `<span class="stage-time mono">${esc(timeTag)}</span>` : ''}
        </div>
        <div class="stage-body">${formatRichInline(body, citationMap)}</div>
      </div>`;
    })
    .join('')}</div>`;

  const extraBlocks = [];
  if (tenMinSummary) {
    const items = tenMinSummary
      .split(/[；;\n]+/)
      .map((s) => s.replace(/^[-*•]\s*/, '').trim())
      .filter((s) => s && !/^依次为/.test(s));
    if (items.length > 0) {
      extraBlocks.push(
        `<div class="mini-callout"><div class="mini-callout-title">七指数 10 分钟最大脉冲 & 收盘位置</div><div class="chip-grid">${items
          .map((it) => `<div class="kv-pill">${formatRichInline(it, citationMap)}</div>`)
          .join('')}</div></div>`
      );
    }
  }
  if (stockIntraday) {
    const items = stockIntraday
      .split(/[；;\n]+/)
      .map((s) => s.replace(/^[-*•]\s*/, '').trim())
      .filter((s) => s && !/^以下高低点价格/.test(s));
    if (items.length > 0) {
      extraBlocks.push(
        `<div class="mini-callout"><div class="mini-callout-title">核心观察股与龙头逐股分时拆解</div><div class="stock-note-grid">${items
          .map((it) => `<div class="stock-note-item">${formatRichInline(it, citationMap)}</div>`)
          .join('')}</div></div>`
      );
    }
  }

  return leadHtml + timelineHtml + extraBlocks.join('');
}

/**
 * 智能解析“双线拆分” → 投机高标线 vs 价值成长线（+ 防御/纪律）双栏对照
 */
function renderDualLineSection(content, citationMap = null) {
  if (!content || !content.trim()) return '';
  const cleaned = content.replace(/^五、[^｜\n]{1,14}[｜|]\s*/, '').trim();

  const valIdx = cleaned.search(/价值成长|趋势成长/);
  const defIdx = cleaned.search(/防御样本|防御\/上游|防御与上游|双线仓位框架/);
  if (valIdx > 15) {
    const specText = cleaned.slice(0, valIdx).trim();
    const valEnd = defIdx > valIdx ? defIdx : cleaned.length;
    const valText = cleaned.slice(valIdx, valEnd).trim();
    const tailText = defIdx > valIdx ? cleaned.slice(defIdx).trim() : '';

    return `<div class="dual-grid">
      <div class="dual-col dual-amber">
        <div class="dual-head">⚡ 投机高标线（短线情绪与梯队）</div>
        <div class="dual-body">${formatRichInline(specText, citationMap)}</div>
      </div>
      <div class="dual-col dual-navy">
        <div class="dual-head">📈 价值成长线（产业逻辑与核心权重大票）</div>
        <div class="dual-body">${formatRichInline(valText, citationMap)}</div>
      </div>
    </div>${
      tailText
        ? `<div class="mini-callout" style="margin-top:12px"><div class="mini-callout-title">🛡️ 防御对照 & 双线独立仓位纪律</div><div class="rpt-p" style="margin:0">${formatRichInline(tailText, citationMap)}</div></div>`
        : ''
    }`;
  }

  return renderCleanMarkdown(cleaned, citationMap);
}

/**
 * 智能解析“行为金融检视” → 四象限偏差卡片网格
 */
function renderBehavioralSection(content, citationMap = null) {
  if (!content || !content.trim()) return '';
  const cleaned = content.replace(/^九、行为金融检视[｜|]\s*/, '').trim();

  // 支持按 Markdown 列表项 `- **xxx**：...` / `- **xxx**　...` 或按关键词切分
  const items = [];
  const bulletMatches = [...cleaned.matchAll(/^[-*]\s*\*\*([^*：:]+)[：:]?\*\*[：:]?\s*(.+)$/gm)];
  if (bulletMatches.length >= 2) {
    for (const m of bulletMatches) {
      items.push({ title: m[1].trim(), body: m[2].trim() });
    }
  } else {
    const segs = cleaned
      .split(/(?=(?:锚定效应|近因效应|处置效应|叙事拥挤|传闻驱动|幸存者偏差|损失厌恶|从众效应)[^：:\n]{0,14}[：:])/g)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const seg of segs) {
      const m = seg.match(/^([^：:\n]{2,18})[：:]\s*([\s\S]+)$/);
      if (m) items.push({ title: m[1].trim(), body: m[2].trim() });
    }
  }

  if (items.length >= 2) {
    return `<div class="behav-grid">${items
      .map(
        (it) => `<div class="behav-card">
          <div class="behav-title">${esc(it.title)}</div>
          <div class="behav-body">${formatRichInline(it.body, citationMap)}</div>
        </div>`
      )
      .join('')}</div>`;
  }
  return renderCleanMarkdown(cleaned, citationMap);
}

/**
 * 渲染上期跟踪锚核对看板（带顶部统计条 + 彩色裁定徽章）
 */
function renderAnchorChecksSection(anchorChecks, fallbackContent, citationMap = null) {
  if (!anchorChecks || anchorChecks.length === 0) {
    return renderCleanMarkdown(fallbackContent || '- 本期无上期预设跟踪锚需核对。', citationMap);
  }
  const counts = { pass: 0, partial: 0, fail: 0, missing: 0 };
  const classify = r => {
    if (!hasAnchorEvidence(r.windowEvidence || r.evidence)) return 'missing';
    return { hit: 'pass', partial: 'partial', fail: 'fail', pending: 'missing' }[verdictKind(r.verdict)];
  };
  for (const r of anchorChecks) counts[classify(r)]++;

  const badgeHtml = r => {
    const cls = classify(r);
    const v = cls === 'missing' && verdictKind(r.verdict) !== 'pending' ? '待核' : r.verdict;
    const labelMap = { pass: 'v-pass', partial: 'v-partial', fail: 'v-fail', missing: 'v-missing' };
    return `<span class="verdict-pill ${labelMap[cls]}">${esc(v || '未判定')}</span>`;
  };

  return `
    <div class="verdict-summary">
      <span class="verdict-pill v-pass">✓ 成立 ${counts.pass}</span>
      <span class="verdict-pill v-partial">◐ 部分成立 ${counts.partial}</span>
      <span class="verdict-pill v-fail">✗ 证伪 ${counts.fail}</span>
      <span class="verdict-pill v-missing">○ 未获得/不判定 ${counts.missing}</span>
    </div>
    <div class="tbl-wrap">
      <table class="rpt-table anchor-table">
        <thead>
          <tr><th>跟踪锚</th><th>上期预设</th><th>当日观察</th><th>原窗口证据与缺口</th><th>原窗口判定</th></tr>
        </thead>
        <tbody>
          ${anchorChecks
            .map(
              (r) => `<tr>
                <td class="strong-cell">${formatRichInline(r.anchor, citationMap)}</td>
                <td class="muted-cell">${formatRichInline(r.preset, citationMap)}</td>
                <td>${formatRichInline(r.evidence, citationMap)}</td>
                <td>${formatRichInline(r.windowEvidence || r.evidence || '待核', citationMap)}</td>
                <td style="text-align:center">${badgeHtml(r)}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

/**
 * 渲染高频方法论卡可信度矩阵（网格卡片，清晰扫读 14 张卡）
 */
function renderCredibilityMatrix(entries, fallbackContent, citationMap = null) {
  if (!entries || entries.length === 0) {
    return renderCleanMarkdown(fallbackContent || '- 本日无高频方法论卡调整。', citationMap);
  }
  return `<div class="cred-grid">${entries
    .map((e) => {
      const st = String(e.statusText || '');
      const tone = /\+0\./.test(st) ? 'cred-up' : /-0\./.test(st) ? 'cred-down' : 'cred-hold';
      return `<div class="cred-card ${tone}">
        <div class="cred-head">
          <button type="button" class="chip chip-method" data-kind="methodology" data-id="${esc(e.cardId)}">卡片 ${esc(e.cardId)}</button>
          <span class="cred-delta ${tone}">${esc(st)}</span>
        </div>
        <div class="cred-detail">${formatRichInline(e.detail, citationMap)}</div>
      </div>`;
    })
    .join('')}</div>`;
}

/**
 * 渲染数据底座可视化板块（7 大指数 1m 分时 SVG 网格 + 连板梯队 + ≥3只板块集群柱状图 + 观察股分时表）
 */
function renderMarketPacketVisuals(packet) {
  if (!packet) return '';

  // 1. 7 大指数分时卡片网格
  const indexCardsHtml = (packet.indices || [])
    .map((idx) => {
      const pct = idx.dailyAuth?.pct;
      const cls = pctClass(pct);
      const intra = idx.intraday || {};
      const svg = buildIntradaySvg(intra.sparkline, {
        width: 280,
        height: 68,
        highTime: intra.dayHigh?.time,
        lowTime: intra.dayLow?.time,
      });
      const closePos = Number.isFinite(intra.closePosPct) ? intra.closePosPct : null;
      return `<div class="idx-card">
        <div class="idx-top">
          <div>
            <div class="idx-name">${esc(idx.name)}</div>
            <div class="idx-code mono">${esc(idx.code)}</div>
          </div>
          <div class="idx-quote ${cls}">
            <div class="idx-close mono">${esc(String(idx.dailyAuth?.close ?? '—'))}</div>
            <div class="idx-pct mono">${esc(String(fmtPct(pct)))}</div>
          </div>
        </div>
        ${svg}
        <div class="idx-meta mono">
          <span>高 ${esc(String(intra.dayHigh?.price ?? idx.dailyAuth?.high ?? '—'))} @${esc(String(intra.dayHigh?.time || '—'))}</span>
          <span>低 ${esc(String(intra.dayLow?.price ?? idx.dailyAuth?.low ?? '—'))} @${esc(String(intra.dayLow?.time || '—'))}</span>
        </div>
        <div class="idx-foot">
          ${
            intra.maxUp10m
              ? `<span class="pulse-tag pulse-up">▲ ${esc(String(intra.maxUp10m.fromTime || ''))}→${esc(String(intra.maxUp10m.toTime || ''))} ${esc(String(fmtPct(intra.maxUp10m.deltaPct)))}</span>`
              : ''
          }
          ${closePos !== null ? `<span class="pos-tag mono">收盘位 ${esc(String(closePos))}%</span>` : ''}
        </div>
      </div>`;
    })
    .join('');

  // 2. 连板梯队阶梯图
  const lp = packet.limitPools || {};
  const ladderHtml =
    lp.ok && Array.isArray(lp.boardLadder) && lp.boardLadder.length > 0
      ? (() => {
          const maxB = lp.maxBoard || Math.max(...lp.boardLadder.map((b) => b.board));
          const byB = new Map(lp.boardLadder.map((b) => [b.board, b]));
          const rows = [];
          for (let b = maxB; b >= 2; b--) {
            const grp = byB.get(b);
            if (!grp) {
              rows.push(`<div class="ladder-row ladder-gap">
                <div class="ladder-badge gap">${esc(String(b))}板</div>
                <div class="ladder-stocks"><span class="gap-text">⚠️ ${esc(String(b))}板断层空缺</span></div>
              </div>`);
            } else {
              rows.push(`<div class="ladder-row">
                <div class="ladder-badge">${esc(String(b))}板 <span>(${esc(String(grp.count ?? 0))})</span></div>
                <div class="ladder-stocks">${grp.stocks
                  .map(
                    (s) => `<span class="stock-pill">
                      <strong>${esc(s.name)}</strong>
                      <span class="sp-meta">${esc(s.industry)} · ${esc(s.boardStyle)} · ${esc(s.firstSealTime?.slice(0, 5) || '')}</span>
                    </span>`
                  )
                  .join('')}</div>
              </div>`);
            }
          }
          return rows.join('');
        })()
      : '<div class="muted">暂无连板梯队数据</div>';

  // 3. ≥3 只板块集群横向柱状图
  const clusters = lp.ok && Array.isArray(lp.clustersGe3) ? lp.clustersGe3 : [];
  const maxClusterCount = clusters.length > 0 ? Math.max(...clusters.map((c) => c.count)) : 1;
  const clusterBarsHtml =
    clusters.length > 0
      ? `<div class="cluster-bars">${clusters
          .map((c) => {
            const w = Math.max(10, Math.round((c.count / maxClusterCount) * 100));
            return `<div class="cbar-row">
              <div class="cbar-label">
                <span class="cbar-name">${esc(c.industry)}</span>
                <span class="cbar-max">${esc(String(c.maxBoard ?? ''))}板</span>
              </div>
              <div class="cbar-track">
                <div class="cbar-fill" style="width:${w}%"></div>
              </div>
              <div class="cbar-val mono">${esc(String(c.count ?? 0))}只</div>
              <div class="cbar-samples">${esc((c.sampleStocks || []).slice(0, 3).join('、'))}</div>
            </div>`;
          })
          .join('')}</div>`
      : '<div class="muted">暂无 ≥3 只板块集群</div>';

  // 4. 跌停 & 炸板摘要条
  const dtList = (lp.dtStocks || []).map((s) => `${s.name}(${s.industry})`).join('、');
  const zbList = (lp.zbSample || [])
    .slice(0, 6)
    .map((s) => `${s.name}(${fmtPct(s.pct)},炸${s.openCount}次)`)
    .join('、');

  // 5. 观察股与龙头分时表（含内嵌 mini 1m sparkline）
  const watchRowsHtml = (packet.watchStocks || [])
    .map((s) => {
      const cls = pctClass(s.dailyAuth?.pct);
      const miniSvg = buildIntradaySvg(s.intraday?.sparkline, { width: 112, height: 30, mini: true });
      return `<tr>
        <td><strong>${esc(s.name)}</strong> <span class="mono muted">${esc(s.code)}</span></td>
        <td><span class="role-tag">${esc(s.role)}</span></td>
        <td class="mono num-r">${esc(String(s.dailyAuth?.close ?? '—'))}</td>
        <td class="mono num-r ${cls}"><strong>${esc(String(fmtPct(s.dailyAuth?.pct)))}</strong></td>
        <td style="width:120px;padding:4px 8px">${miniSvg}</td>
        <td class="mono num-r">${s.dailyAuth?.amountYi != null ? `${esc(String(s.dailyAuth.amountYi))}亿` : '—'}</td>
        <td class="mono num-r">${s.dailyAuth?.turnoverPct != null ? `${esc(String(s.dailyAuth.turnoverPct))}%` : '—'}</td>
        <td class="mono">${esc(String(s.intraday?.dayHigh?.time || '—'))} / ${esc(String(s.intraday?.dayLow?.time || '—'))}</td>
        <td class="mono num-r">${s.intraday?.closePosPct != null ? `${esc(String(s.intraday.closePosPct))}%` : '—'}</td>
      </tr>`;
    })
    .join('');

  // 6. 美股快照条
  const usStrip =
    packet.usOvernight?.ok && packet.usOvernight.items?.length > 0
      ? `<div class="us-strip">
          <div class="us-label">🌐 腾讯美股快照（美东 ${esc(packet.usOvernight.items[0]?.tradeTimeET || '')}，请按时间戳核对先后关系）</div>
          <div class="us-items">${packet.usOvernight.items
            .map(
              (u) => `<span class="us-pill ${pctClass(u.pct)}">
                <strong>${esc(u.name)}</strong> <span class="mono">${esc(String(u.close ?? '—'))}</span> <span class="mono">${esc(String(fmtPct(u.pct)))}</span>
              </span>`
            )
            .join('')}</div>
        </div>`
      : '';

  return `
    <section id="sec-charts" class="rpt-section">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>核心指数 1 分钟分时图谱（真实 ${esc(String(packet.totalIntradayBars ?? 0))} 条 1m K 线）</h2>
        <span class="sec-sub mono">权威日K(腾讯) + 东财 241 条正式交易分时 · 虚线=昨收 · 金线=均价线</span>
      </div>
      <div class="idx-grid">${indexCardsHtml}</div>
      ${usStrip}
    </section>

    <section id="sec-sentiment" class="rpt-section">
      <div class="sec-head">
        <h2><span class="sec-bar bar-amber"></span>情绪连板梯队 × 板块集群穷举（框架增订③）</h2>
        <span class="sec-sub">涨停 ${esc(String(lp.ztCount ?? '—'))} · 跌停 ${esc(String(lp.dtCount ?? '—'))} · 炸板 ${esc(String(lp.zbCount ?? '—'))} · 封板率 ${esc(String(lp.sealRatePct ?? '—'))}%</span>
      </div>
      <div class="sent-grid">
        <div class="sub-panel">
          <div class="sub-panel-title">连板空间梯队（最高 ${esc(String(lp.maxBoard ?? '—'))} 板 · 连板 ${esc(String(lp.lianbanCount ?? '—'))} 只）</div>
          ${ladderHtml}
          ${
            dtList || zbList
              ? `<div class="alert-strip">
                  ${dtList ? `<div><strong class="down">跌停池：</strong>${esc(dtList)}</div>` : ''}
                  ${zbList ? `<div><strong class="amber-txt">炸板样本：</strong>${esc(zbList)}</div>` : ''}
                </div>`
              : ''
          }
        </div>
        <div class="sub-panel">
          <div class="sub-panel-title">≥3 只涨停行业集群（共 ${clusters.length} 个分支）</div>
          ${clusterBarsHtml}
        </div>
      </div>

      ${
        watchRowsHtml
          ? `<div class="sub-panel" style="margin-top:14px">
              <div class="sub-panel-title">核心观察股 & 连板龙头 · 权威日K与 1 分钟分时结构</div>
              <div class="tbl-wrap">
                <table class="rpt-table">
                  <thead>
                    <tr>
                      <th>标的</th><th>池位角色</th><th class="num-r">收盘</th><th class="num-r">涨跌幅</th>
                      <th>1m 分时曲线</th><th class="num-r">成交额</th><th class="num-r">换手率</th><th>日高/日低时点</th><th class="num-r">收盘位</th>
                    </tr>
                  </thead>
                  <tbody>${watchRowsHtml}</tbody>
                </table>
              </div>
            </div>`
          : ''
      }
    </section>`;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function truncText(str, maxLen) {
  const s = String(str || '').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s;
}

/**
 * 归一化三通道状态标签（共享 three-channel-scanner.cjs 判定口径）
 */
function normalizeChannelStatus(raw) {
  const s = String(raw || '').trim();
  const low = s.toLowerCase();
  if (!s) return { key: 'unknown', label: '待核', cls: 'ch-muted' };
  if (low === 'mainline' || /主线|成立/.test(s)) return { key: 'mainline', label: '主线', cls: 'ch-main' };
  if (low === 'divergent_demoted' || /分化|降权/.test(s)) return { key: 'divergent_demoted', label: '分化降权', cls: 'ch-div' };
  if (low === 'collapsed_excluded' || /崩塌|剔除/.test(s)) return { key: 'collapsed_excluded', label: '崩塌剔除', cls: 'ch-col' };
  if (low === 'weak_watch' || /弱主线|弱观察/.test(s)) return { key: 'weak_watch', label: '弱观察', cls: 'ch-weak' };
  if (low === 'non_mainline' || /非主线|支线/.test(s)) return { key: 'non_mainline', label: '支线', cls: 'ch-muted' };
  return { key: low, label: s, cls: 'ch-muted' };
}

function normalizeCatalystTier(raw, ref = '') {
  const s = String(raw || '').trim();
  const up = s.toUpperCase();
  const rawRef = String(ref || '').trim();
  const normRef = /^(?:C:\d{2,4}|M:\d{2,4}|S\d{1,3})$/i.test(rawRef)
    ? `[${rawRef.toUpperCase()}]`
    : rawRef;
  const refSuffix = normRef ? ` ${normRef}` : '';
  if (up === 'A' || /^A类/.test(s) || /认知有根/.test(s)) {
    return { tier: 'A', label: `A类·认知有根${refSuffix}`, shortLabel: `A·有根${refSuffix}`, fill: '#e4f5f2', stroke: '#0f766e', text: '#0f766e', cls: 'tier-a' };
  }
  if (up === 'B' || /^B类/.test(s) || /实证|当日新增/.test(s)) {
    return { tier: 'B', label: `B类·当日实证${refSuffix}`, shortLabel: `B·实证${refSuffix}`, fill: '#eaf1f9', stroke: '#14365d', text: '#14365d', cls: 'tier-b' };
  }
  if (up === 'C' || /^C类/.test(s) || /纯筹码|无根|博弈/.test(s)) {
    return { tier: 'C', label: `C类·纯筹码博弈${refSuffix}`, shortLabel: `C·纯博弈`, fill: '#fef3c7', stroke: '#b45309', text: '#b45309', cls: 'tier-c' };
  }
  return { tier: '?', label: s || '未定性', shortLabel: s || '待核', fill: '#f1efe7', stroke: '#667587', text: '#667587', cls: 'tier-u' };
}

function normalizePriceInLevel(raw) {
  const s = String(raw || '').trim();
  if (!s) return { label: '待核', fill: '#f1efe7', stroke: '#667587', text: '#667587', cls: 'pin-u' };
  if (/中高/.test(s)) return { label: '中高计入', fill: '#fef3c7', stroke: '#b45309', text: '#b45309', cls: 'pin-mh' };
  if (/高/.test(s)) return { label: '高计入', fill: '#fee2e2', stroke: '#c81e1e', text: '#c81e1e', cls: 'pin-h' };
  if (/低/.test(s)) return { label: '低计入', fill: '#dcfce7', stroke: '#15803d', text: '#15803d', cls: 'pin-l' };
  if (/中/.test(s)) return { label: '中计入', fill: '#e4f5f2', stroke: '#0f766e', text: '#0f766e', cls: 'pin-m' };
  return { label: s, fill: '#f1efe7', stroke: '#667587', text: '#667587', cls: 'pin-u' };
}

/**
 * 聚合顶部 2×2「四个决策坐标」数据（五信号可读性收敛，绝不改动既有 T 与 computePositionV2 公式）
 * 优先读取 structuredSidecar.decisionCoords -> options.bottomDiagnostics / options.threeChannelScan / options.marketTemperature -> packet -> 历史旧复盘优雅降级。
 */
function resolveDecisionCoords({
  score,
  headline,
  stateCards = [],
  rawMarkdown = '',
  packet = null,
  structuredSidecar = null,
  bottomDiagnostics = null,
  threeChannelScan = null,
  marketTemperature = null,
  contradictionAudit = null,
}) {
  const sc = structuredSidecar && typeof structuredSidecar === 'object' ? structuredSidecar : null;
  const dc = sc?.decisionCoords && typeof sc.decisionCoords === 'object' ? sc.decisionCoords : {};
  const td = dc.tempDual && typeof dc.tempDual === 'object' ? dc.tempDual : {};
  const ns = dc.nodeStage && typeof dc.nodeStage === 'object' ? dc.nodeStage : {};
  const cf = dc.structureConflict && typeof dc.structureConflict === 'object' ? dc.structureConflict : {};
  const ab = dc.actionBoundary && typeof dc.actionBoundary === 'object' ? dc.actionBoundary : {};

  const effBottom =
    bottomDiagnostics ||
    td.bottomDiagnostics ||
    td.bottomSoil ||
    packet?.bottomDiagnostics ||
    sc?.bottomDiagnostics ||
    null;
  const effThreeCh =
    threeChannelScan ||
    cf.threeChannelScan ||
    packet?.threeChannelScan ||
    packet?.reviewRoleSummary?.chainDivergence ||
    packet?.reviewRoleSummary?.themeDivergence ||
    sc?.threeChannelScan ||
    null;
  const effTemp = marketTemperature || packet?.marketTemperature || sc?.marketTemperature || null;

  // --- 坐标 1：温度双针 + 低温底部5条件土壤角标 ---
  const shortScore = numOrNull(
    td.shortScore ??
      td.sentimentScore ??
      td.shortTermScore ??
      td.shortTemp ??
      effTemp?.shortTermSentiment?.temperature ??
      effTemp?.shortTemp
  );
  const marketTempT = numOrNull(
    td.marketTemp ??
      td.marketTempT ??
      td.fullATemp ??
      td.tempT ??
      td.temperature ??
      effTemp?.cn?.temperature ??
      effTemp?.temperature ??
      effTemp?.cnMarketTemp
  );
  const marketTempLabel = String(
    td.marketTempLabel || td.tempTierLabel || effTemp?.cn?.state || effTemp?.state || ''
  ).trim();
  const shortLabel = String(td.shortLabel || td.sentimentLabel || '').trim();

  // --- 坐标 2：节点定位 ---
  const specCard = stateCards.find((c) => /投机|短线|情绪/.test(c.label));
  const growthCard = stateCards.find((c) => /成长|趋势|价值/.test(c.label));
  const holdCard = stateCards.find((c) => /已有持仓|持仓/.test(c.label));
  const newCard = stateCards.find((c) => /新开仓|新观察/.test(c.label));

  let nodeLabel = String(
    ns.stage || ns.node || ns.label || ns.stageLabel || effTemp?.stageLabel || effTemp?.marketStage?.label || ''
  ).trim();
  if (!nodeLabel) {
    if (specCard?.text) {
      nodeLabel = truncText(specCard.text.split(/[（(。；;]/)[0], 18);
    } else if (score != null && Number.isFinite(Number(score))) {
      const s = Number(score);
      nodeLabel = s >= 7.0 ? '偏强主升' : s >= 6.0 ? '结构轮动' : s >= 5.0 ? '混沌分化' : s >= 3.5 ? '弱势退潮' : '主跌·冰点防守';
    } else {
      nodeLabel = '结构观察';
    }
  }

  let boardHeightChange = String(
    ns.boardHeightChange || ns.maxBoardTransition || ns.heightChange || ns.boardHeight || ns.maxBoardChange || ''
  ).trim();
  if (!boardHeightChange) {
    const prevH = numOrNull(ns.prevMaxBoard ?? packet?.prevPoolContinuation?.prevMaxBoard);
    const curH = numOrNull(ns.maxBoard ?? packet?.limitPools?.maxBoard);
    if (prevH != null && curH != null) {
      boardHeightChange = `${prevH}板 → ${curH}板`;
    } else {
      const mH = String(rawMarkdown || '').match(/(\d{1,2})\s*板\s*(?:腰斩至|降至|回落至|升至|回升至|→|->)\s*(\d{1,2})\s*板/);
      if (mH) {
        boardHeightChange = `${mH[1]}板 → ${mH[2]}板`;
      } else if (curH != null) {
        boardHeightChange = `最高 ${curH} 板`;
      } else {
        boardHeightChange = '—';
      }
    }
  }

  let prevZtPremium = String(
    ns.prevZtPremium ?? ns.yesterdayZtPremium ?? ns.ztPremium ?? (ns.yestZtPremiumPct != null ? fmtPct(ns.yestZtPremiumPct) : '')
  ).trim();
  if (!prevZtPremium) {
    const ztAvg = numOrNull(
      packet?.prevPoolContinuation?.ztAvgPct ??
        packet?.profitEffectSummary?.prevZtAvgPct ??
        packet?.limitPools?.prevZtPremiumPct
    );
    const ztMed = numOrNull(packet?.prevPoolContinuation?.ztMedianPct);
    if (ztAvg != null) {
      prevZtPremium = ztMed != null ? `均 ${fmtPct(ztAvg)} / 中位 ${fmtPct(ztMed)}` : fmtPct(ztAvg);
    } else {
      const mPrem = String(rawMarkdown || '').match(
        /昨日涨停[^。\n]{0,20}(?:均幅|溢价|中位)[^0-9+\-\n]{0,6}([+\-]?\d+(?:\.\d+)?%)/
      );
      prevZtPremium = mPrem ? mPrem[1] : '—';
    }
  }
  const nodeNote = String(ns.summary || ns.note || '').trim();

  // 判断低温/退潮/冰点条件，决定是否自动亮出「底部5条件土壤分」辅助角标
  const lowTempTriggered = Boolean(
    td.showBottomBadge === true ||
      td.showBottomSoilBadge === true ||
      (marketTempT != null && marketTempT < 35) ||
      (shortScore != null && shortScore < 35) ||
      /主跌|退潮|冰点|弱势防御|寒冬/.test(nodeLabel) ||
      (score != null && Number.isFinite(Number(score)) && Number(score) <= 3.5)
  );
  const soilScore = numOrNull(
    effBottom?.soilScore ?? td.bottomSoilScore ?? td.soilScore
  );
  const triggerPassed = numOrNull(
    effBottom?.triggerPassedCount ?? td.bottomTriggerPassed ?? td.triggerPassedCount ?? td.bottomConditionsPassed
  );
  const triggerTotal = numOrNull(
    effBottom?.triggerTotalCount ?? td.bottomTriggerTotal ?? td.triggerTotalCount ?? td.bottomConditionsTotal
  ) ?? 5;
  const soilTierLabel = String(
    effBottom?.tierLabel || td.bottomTierLabel || effBottom?.actionVerdict || ''
  ).trim();
  const soilBreadthDemoted = Boolean(effBottom?.breadthDemoted);

  // --- 坐标 3：结构矛盾（三通道状态 + 最强 vs 最弱一句话） ---
  const extractThemeList = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .map((x) => (typeof x === 'string' ? x : x?.label || x?.theme || x?.name || x?.key || ''))
      .map((s) => String(s).trim())
      .filter(Boolean);

  const divObj = effThreeCh?.chainDivergence || effThreeCh?.themeDivergence || effThreeCh?.divergence || effThreeCh || null;
  const mainlineThemes = [
    ...new Set([
      ...extractThemeList(cf.mainlineThemes || cf.mainlines),
      ...extractThemeList(divObj?.mainlineThemes),
      ...extractThemeList((divObj?.items || []).filter((x) => x?.chainStatus === 'mainline')),
    ]),
  ].slice(0, 4);
  const divergentThemes = [
    ...new Set([
      ...extractThemeList(cf.divergentThemes || cf.divergent),
      ...extractThemeList(divObj?.divergentThemes),
      ...extractThemeList((divObj?.items || []).filter((x) => x?.chainStatus === 'divergent_demoted')),
    ]),
  ].slice(0, 4);
  const collapsedThemes = [
    ...new Set([
      ...extractThemeList(cf.collapsedThemes || cf.collapsed),
      ...extractThemeList(divObj?.collapsedThemes),
      ...extractThemeList((divObj?.items || []).filter((x) => x?.chainStatus === 'collapsed_excluded')),
    ]),
  ].slice(0, 4);

  const fallbackClusters =
    mainlineThemes.length === 0 && divergentThemes.length === 0 && collapsedThemes.length === 0
      ? (packet?.limitPools?.clustersGe3 || [])
          .slice(0, 3)
          .map((c) => `${c.industry}(${c.count}只/${c.maxBoard}板)`)
      : [];

  let conflictFocus = String(
    cf.summary || cf.focusConflict || cf.focus || cf.focusOneLiner || cf.conflictLine || cf.strongestVsWeakest || ''
  ).trim();
  if (!conflictFocus && (cf.strongest || cf.weakest)) {
    conflictFocus = `最强：${cf.strongest || '—'} vs 最弱：${cf.weakest || '—'}`;
  }
  if (!conflictFocus && Array.isArray(sc?.focusDuels) && sc.focusDuels[0]) {
    const d0 = sc.focusDuels[0];
    conflictFocus = [d0.title, d0.verdict].filter(Boolean).join(' — ');
  }
  if (!conflictFocus && specCard && growthCard) {
    conflictFocus = `投机：${truncText(specCard.text, 28)} ｜ 成长：${truncText(growthCard.text, 28)}`;
  }
  if (!conflictFocus) {
    conflictFocus = truncText(headline || '详见下方盘面事实与双线拆解', 64);
  }
  const contradictionCount = Array.isArray(contradictionAudit?.items) ? contradictionAudit.items.length : 0;

  // --- 坐标 4：观察边界（二维条件仓位观察栅格 + 新老仓双轨摘要） ---
  const rawGrid = ab.exposureGrid || sc?.nextDaySop?.exposureGrid || [];
  const exposureChips = (Array.isArray(rawGrid) ? rawGrid : [])
    .map((item) => {
      if (typeof item === 'string') return { label: item, range: '', tone: 'neutral' };
      if (!item || typeof item !== 'object') return null;
      const label = String(item.scenario || item.condition || item.label || item.name || '').trim();
      const range = String(item.range || item.band || item.exposure || item.cap || item.pct || '').trim();
      const tone = /0\s*[-–—~]\s*10|空仓|无确认|冰点|防守/.test(`${label} ${range}`)
        ? 'defensive'
        : /双确认|共振|主升|积极/.test(`${label} ${range}`)
        ? 'confirm'
        : 'neutral';
      return label || range ? { label, range, tone } : null;
    })
    .filter(Boolean)
    .slice(0, 4);

  if (exposureChips.length === 0 && (ab.exposureSummary || ab.exposureGridSummary)) {
    exposureChips.push({ label: String(ab.exposureSummary || ab.exposureGridSummary), range: '', tone: 'neutral' });
  }
  if (exposureChips.length === 0 && effTemp?.positionV2?.finalPositionPct != null) {
    exposureChips.push({
      label: '仓位模型V2参考上限（原口径）',
      range: `${Number(effTemp.positionV2.finalPositionPct).toFixed(0)}%`,
      tone: 'neutral',
    });
  }

  const existingDefense = String(
    ab.existingDefense || ab.existingPositionDefense || ab.holdingDefense || ab.existingTrack || holdCard?.text || ''
  ).trim();
  const newTrialLine = String(
    ab.newTrialLine || ab.newObservationGuard || ab.newObservationLine || ab.newTrack || newCard?.text || ''
  ).trim();
  const boundaryFallback =
    !existingDefense && !newTrialLine && exposureChips.length === 0
      ? String(ab.summary || '遵循双轨纪律：已有持仓沿移动防守线核验，新观察须等待盘中共振确认，不做主观追高。')
      : '';

  return {
    tempDual: {
      shortScore,
      shortLabel,
      fallbackReviewScore: numOrNull(score),
      marketTempT,
      marketTempLabel,
      lowTempTriggered,
      soilScore,
      triggerPassed,
      triggerTotal,
      soilTierLabel,
      soilBreadthDemoted,
    },
    nodeStage: {
      nodeLabel,
      boardHeightChange,
      prevZtPremium,
      nodeNote,
    },
    structureConflict: {
      mainlineThemes,
      divergentThemes,
      collapsedThemes,
      fallbackClusters,
      conflictFocus,
      contradictionCount,
    },
    actionBoundary: {
      exposureChips,
      existingDefense,
      newTrialLine,
      boundaryFallback,
    },
  };
}

/**
 * 渲染首屏 2×2「四个决策坐标」卡片矩阵
 */
function renderDecisionCoordsSection(coords, citationMap = null) {
  if (!coords) return '';
  const { tempDual, nodeStage, structureConflict, actionBoundary } = coords;

  const tempTone = (v) => {
    if (v == null) return 'flat';
    if (v >= 65) return 'up';
    if (v < 35) return 'down';
    return 'amber-txt';
  };

  // 坐标 1：温度双针 + 低温自动亮出底部5条件土壤角标
  const leftDialVal =
    tempDual.shortScore != null
      ? `${Math.round(tempDual.shortScore)}<span class="dial-denom">/100</span>`
      : tempDual.fallbackReviewScore != null
      ? `${tempDual.fallbackReviewScore.toFixed(1)}<span class="dial-denom">/10</span>`
      : '—';
  const leftDialLbl = tempDual.shortScore != null ? '短线情绪分' : '复盘结构分';
  const leftDialCls =
    tempDual.shortScore != null
      ? tempTone(tempDual.shortScore)
      : tempDual.fallbackReviewScore != null
      ? tempDual.fallbackReviewScore >= 6.5
        ? 'up'
        : tempDual.fallbackReviewScore < 4.5
        ? 'down'
        : 'amber-txt'
      : 'flat';

  const rightDialVal =
    tempDual.marketTempT != null
      ? `${Number(tempDual.marketTempT).toFixed(1)}<span class="dial-denom">/100</span>`
      : '—';
  const rightDialCls = tempTone(tempDual.marketTempT);

  let bottomBadgeHtml = '';
  if (tempDual.lowTempTriggered) {
    if (tempDual.soilScore != null) {
      const passStr =
        tempDual.triggerPassed != null ? `${tempDual.triggerPassed}/${tempDual.triggerTotal} 满足` : '5条件待核';
      const readyTone =
        tempDual.soilScore >= 55 && !tempDual.soilBreadthDemoted ? 'soil-ready' : 'soil-warn';
      const soilDisp = Number.isInteger(Number(tempDual.soilScore))
        ? String(Number(tempDual.soilScore))
        : Number(tempDual.soilScore).toFixed(1);
      bottomBadgeHtml = `<div class="soil-badge ${readyTone}">
        <span class="soil-badge-main">🛡 底部5条件土壤分（<strong class="mono">${soilDisp}/100</strong> · <strong class="mono">${esc(passStr)}</strong>）</span>
        ${tempDual.soilTierLabel ? `<span class="soil-tier-pill">${esc(tempDual.soilTierLabel)}</span>` : ''}
      </div>`;
    } else {
      bottomBadgeHtml = `<div class="soil-badge soil-muted">
        <span class="soil-badge-main">🛡 低温警戒 · 底部5条件土壤分待接入（严防将初跌放量误判为左侧抄底窗口）</span>
      </div>`;
    }
  }

  // 坐标 3：三通道状态胶囊
  const chPills = [];
  if (structureConflict.mainlineThemes.length > 0) {
    chPills.push(
      `<span class="ch-pill ch-main">主线：${esc(structureConflict.mainlineThemes.join(' / '))}</span>`
    );
  }
  if (structureConflict.divergentThemes.length > 0) {
    chPills.push(
      `<span class="ch-pill ch-div">分化降权：${esc(structureConflict.divergentThemes.join(' / '))}</span>`
    );
  }
  if (structureConflict.collapsedThemes.length > 0) {
    chPills.push(
      `<span class="ch-pill ch-col">崩塌剔除：${esc(structureConflict.collapsedThemes.join(' / '))}</span>`
    );
  }
  if (chPills.length === 0 && structureConflict.fallbackClusters.length > 0) {
    chPills.push(
      `<span class="ch-pill ch-muted">涨停集群：${esc(structureConflict.fallbackClusters.join(' · '))}</span>`
    );
  }
  if (structureConflict.contradictionCount > 0) {
    chPills.push(
      `<span class="ch-pill ch-div">确定性反证 ${structureConflict.contradictionCount} 条</span>`
    );
  }

  // 坐标 4：条件化观察栅格 + 双轨摘要
  const gridHtml =
    actionBoundary.exposureChips.length > 0
      ? `<div class="exp-chips">${actionBoundary.exposureChips
          .map(
            (c) => `<span class="exp-chip exp-${c.tone}">
              <span>${esc(c.label)}</span>${c.range ? `<strong class="mono">${esc(c.range)}</strong>` : ''}
            </span>`
          )
          .join('')}</div>`
      : '';

  const nodeTone = /主跌|退潮|冰点/.test(nodeStage.nodeLabel)
    ? 'node-cold'
    : /主升|修复|偏强|共振/.test(nodeStage.nodeLabel)
    ? 'node-hot'
    : 'node-mid';

  return `<section id="sec-coords" class="coords-section" aria-label="四个决策坐标">
    <div class="coords-grid">
      <div class="coord-card coord-temp">
        <div class="coord-head">
          <span class="coord-idx mono">01</span>
          <span class="coord-title">温度双针</span>
          <span class="coord-tag">五信号收敛 · 原口径零改动</span>
        </div>
        <div class="dial-row">
          <div class="dial-box">
            <div class="dial-lbl">${esc(leftDialLbl)}</div>
            <div class="dial-val mono ${leftDialCls}">${leftDialVal}</div>
            ${tempDual.shortLabel ? `<div class="dial-sub">${esc(tempDual.shortLabel)}</div>` : ''}
          </div>
          <div class="dial-divider"></div>
          <div class="dial-box">
            <div class="dial-lbl">全A市场温度 T</div>
            <div class="dial-val mono ${rightDialCls}">${rightDialVal}</div>
            <div class="dial-sub">${esc(tempDual.marketTempLabel || (tempDual.marketTempT == null ? '未接入/历史期' : '0.45P+0.35B+0.20F'))}</div>
          </div>
        </div>
        ${bottomBadgeHtml}
      </div>

      <div class="coord-card coord-node">
        <div class="coord-head">
          <span class="coord-idx mono">02</span>
          <span class="coord-title">节点定位</span>
          <span class="coord-tag">10态节点 × 高度 × 溢价</span>
        </div>
        <div class="node-stage-row">
          <span class="node-pill ${nodeTone}">${esc(nodeStage.nodeLabel)}</span>
        </div>
        <div class="coord-kv-row">
          <div class="coord-kv">
            <span class="coord-k">连板高度变化</span>
            <span class="coord-v mono">${esc(nodeStage.boardHeightChange)}</span>
          </div>
          <div class="coord-kv">
            <span class="coord-k">昨日涨停溢价</span>
            <span class="coord-v mono">${esc(nodeStage.prevZtPremium)}</span>
          </div>
        </div>
        ${nodeStage.nodeNote ? `<div class="coord-note">${formatRichInline(nodeStage.nodeNote, citationMap)}</div>` : ''}
      </div>

      <div class="coord-card coord-conflict">
        <div class="coord-head">
          <span class="coord-idx mono">03</span>
          <span class="coord-title">结构矛盾</span>
          <span class="coord-tag">三通道定性 × 当日焦点</span>
        </div>
        ${chPills.length > 0 ? `<div class="ch-pill-row">${chPills.join('')}</div>` : ''}
        <div class="coord-focus">${formatRichInline(structureConflict.conflictFocus, citationMap)}</div>
      </div>

      <div class="coord-card coord-boundary">
        <div class="coord-head">
          <span class="coord-idx mono">04</span>
          <span class="coord-title">观察边界</span>
          <span class="coord-tag">条件栅格 · 新老仓双轨</span>
        </div>
        ${gridHtml}
        <div class="track-lines">
          ${
            actionBoundary.existingDefense
              ? `<div class="track-item"><span class="track-badge track-hold">已有持仓防守</span><span>${formatRichInline(truncText(actionBoundary.existingDefense, 95), citationMap)}</span></div>`
              : ''
          }
          ${
            actionBoundary.newTrialLine
              ? `<div class="track-item"><span class="track-badge track-new">新观察试错线</span><span>${formatRichInline(truncText(actionBoundary.newTrialLine, 95), citationMap)}</span></div>`
              : ''
          }
          ${
            actionBoundary.boundaryFallback
              ? `<div class="coord-note">${formatRichInline(actionBoundary.boundaryFallback, citationMap)}</div>`
              : ''
          }
        </div>
      </div>
    </div>
  </section>`;
}

/**
 * 原生零外链 SVG 图 1：动态脉冲时间窗题材热力矩阵（0–5 色阶 + A/B/C 催化 × 预期计入水位 × 三通道状态）
 */
function buildThemeHeatmapSvg(heatmap) {
  if (!heatmap || typeof heatmap !== 'object') return '';
  const rows = Array.isArray(heatmap.rows) ? heatmap.rows.filter((r) => r && typeof r === 'object') : [];
  if (rows.length === 0) return '';

  const rawWindows = Array.isArray(heatmap.windows) ? heatmap.windows : [];
  let windows = rawWindows
    .map((w) => (typeof w === 'string' ? w.trim() : String(w?.label || w?.range || w?.key || '').trim()))
    .filter(Boolean);
  if (windows.length === 0) {
    const maxCols = Math.max(
      1,
      ...rows.map((r) => (Array.isArray(r.scores || r.cells || r.values || r.levels) ? (r.scores || r.cells || r.values || r.levels).length : 0))
    );
    windows = Array.from({ length: maxCols }, (_, i) => `窗口 ${i + 1}`);
  }

  const levelPalette = [
    { bg: '#e2e8f0', fg: '#475569', tag: '0冰' },
    { bg: '#cbd5e1', fg: '#334155', tag: '1弱' },
    { bg: '#fef3c7', fg: '#92400e', tag: '2试' },
    { bg: '#fed7aa', fg: '#9a3412', tag: '3酵' },
    { bg: '#fca5a5', fg: '#991b1b', tag: '4强' },
    { bg: '#dc2626', fg: '#ffffff', tag: '5主' },
  ];

  const W = 960;
  const leftW = 136;
  const rightW = 314;
  const padX = 10;
  const gridX = leftW + padX;
  const gridW = W - leftW - rightW - padX * 2;
  const colW = gridW / Math.max(1, windows.length);
  const headerH = 34;
  const rowH = 38;
  const legendH = 34;
  const H = headerH + rows.length * rowH + legendH + 8;

  const colHeaders = windows
    .map((w, ci) => {
      const cx = gridX + ci * colW + colW / 2;
      return `<text x="${cx.toFixed(1)}" y="22" text-anchor="middle" font-size="11" font-weight="700" fill="var(--muted)">${esc(truncText(w, 13))}</text>`;
    })
    .join('');

  const rightX = gridX + gridW + 12;
  const rightHeaders = `
    <text x="${rightX + 46}" y="22" text-anchor="middle" font-size="11" font-weight="700" fill="var(--muted)">催化定性</text>
    <text x="${rightX + 146}" y="22" text-anchor="middle" font-size="11" font-weight="700" fill="var(--muted)">预期计入</text>
    <text x="${rightX + 244}" y="22" text-anchor="middle" font-size="11" font-weight="700" fill="var(--muted)">三通道状态</text>
  `;

  const rowEls = rows
    .map((row, ri) => {
      const y = headerH + ri * rowH;
      const cy = y + rowH / 2;
      const themeName = String(row.theme || row.name || row.label || `题材${ri + 1}`).trim();
      const rawScores = row.scores || row.cells || row.values || row.levels || [];
      const cellsHtml = windows
        .map((winLbl, ci) => {
          const cell = rawScores[ci];
          const rawVal = cell && typeof cell === 'object' ? (cell.score ?? cell.level ?? cell.value) : cell;
          const num = Number.isFinite(Number(rawVal)) ? Math.max(0, Math.min(5, Math.round(Number(rawVal)))) : 0;
          const pal = levelPalette[num] || levelPalette[0];
          const cellNote = cell && typeof cell === 'object' ? String(cell.note || cell.label || '') : '';
          const rx = gridX + ci * colW + 3;
          const rw = Math.max(22, colW - 6);
          return `<g>
            <title>${esc(`${themeName} · ${winLbl}: 强度 ${num}/5${cellNote ? ` (${cellNote})` : ''}`)}</title>
            <rect x="${rx.toFixed(1)}" y="${(y + 4).toFixed(1)}" width="${rw.toFixed(1)}" height="${rowH - 8}" rx="5" fill="${pal.bg}" stroke="rgba(15,23,42,0.08)" stroke-width="0.8"/>
            <text x="${(rx + rw / 2).toFixed(1)}" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-size="11.5" font-weight="800" fill="${pal.fg}">${pal.tag}</text>
          </g>`;
        })
        .join('');

      const rowRef =
        row.catalystRef ||
        (Array.isArray(row.cognitionRefs) && row.cognitionRefs[0]) ||
        (Array.isArray(row.catalystRefs) && row.catalystRefs[0]) ||
        (Array.isArray(row.evidenceRefs) && row.evidenceRefs[0]) ||
        '';
      const tierInfo = normalizeCatalystTier(row.catalystTier || row.tier, rowRef);
      const pinInfo = normalizePriceInLevel(row.priceInLevel || row.priceIn || row.level);
      const chInfo = normalizeChannelStatus(row.channelStatus || row.threeChannelStatus || row.chainStatus || row.stage);
      const chPal =
        chInfo.key === 'mainline'
          ? { bg: '#fee2e2', fg: '#c81e1e' }
          : chInfo.key === 'divergent_demoted'
          ? { bg: '#fef3c7', fg: '#b45309' }
          : chInfo.key === 'collapsed_excluded'
          ? { bg: '#7f1d1d', fg: '#ffffff' }
          : { bg: '#f1efe7', fg: '#667587' };

      return `<g>
        <line x1="6" y1="${y}" x2="${W - 6}" y2="${y}" stroke="var(--border)" stroke-width="0.8"/>
        <text x="10" y="${(cy + 4).toFixed(1)}" font-size="12.5" font-weight="700" fill="var(--text)"><title>${esc(themeName)}</title>${esc(truncText(themeName, 9))}</text>
        ${cellsHtml}
        <rect x="${rightX}" y="${(y + 6).toFixed(1)}" width="94" height="${rowH - 12}" rx="5" fill="${tierInfo.fill}" stroke="${tierInfo.stroke}" stroke-opacity="0.35"/>
        <text x="${rightX + 47}" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${tierInfo.text}">${esc(truncText(tierInfo.shortLabel, 11))}</text>

        <rect x="${rightX + 102}" y="${(y + 6).toFixed(1)}" width="88" height="${rowH - 12}" rx="5" fill="${pinInfo.fill}" stroke="${pinInfo.stroke}" stroke-opacity="0.35"/>
        <text x="${rightX + 146}" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${pinInfo.text}">${esc(truncText(pinInfo.label, 8))}</text>

        <rect x="${rightX + 198}" y="${(y + 6).toFixed(1)}" width="94" height="${rowH - 12}" rx="5" fill="${chPal.bg}"/>
        <text x="${rightX + 245}" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${chPal.fg}">${esc(truncText(chInfo.label, 8))}</text>
      </g>`;
    })
    .join('');

  const legendY = headerH + rows.length * rowH + 14;
  const legendItems = ['0 冰点', '1 弱势', '2 试探', '3 发酵', '4 强攻', '5 主导']
    .map((lbl, i) => {
      const lx = 10 + i * 74;
      const pal = levelPalette[i];
      return `<rect x="${lx}" y="${legendY - 9}" width="14" height="12" rx="3" fill="${pal.bg}" stroke="rgba(15,23,42,0.12)"/>
        <text x="${lx + 18}" y="${legendY + 1}" font-size="10.5" fill="var(--muted)">${lbl}</text>`;
    })
    .join('');

  return `<svg viewBox="0 0 ${W} ${H}" class="evo-svg evo-heatmap-svg" role="img" aria-label="${esc(heatmap.opinionTitle || '题材日内阶段热力矩阵')}">
    <text x="10" y="22" font-size="11" font-weight="700" fill="var(--muted)">活跃题材</text>
    ${colHeaders}
    ${rightHeaders}
    ${rowEls}
    ${legendItems}
  </svg>`;
}

/**
 * 原生零外链 SVG 图 2：主动性 (1–5) × 板块扩散厚度（独核/局部/多层）气泡折线 SVG
 */
function buildInitiativeBubblesSvg(bubbles) {
  if (!bubbles || typeof bubbles !== 'object') return '';
  const seriesList = Array.isArray(bubbles.series) ? bubbles.series.filter((s) => s && typeof s === 'object') : [];
  if (seriesList.length === 0) return '';

  const palette = ['#dc2626', '#1d4ed8', '#d97706', '#0f766e', '#7c3aed', '#475569'];
  const winSet = [];
  const addWin = (w) => {
    const s = typeof w === 'string' ? w.trim() : String(w?.label || w?.range || w?.key || '').trim();
    if (s && !winSet.includes(s)) winSet.push(s);
  };
  if (Array.isArray(bubbles.windows)) bubbles.windows.forEach(addWin);
  for (const ser of seriesList) {
    const pts = Array.isArray(ser.points || ser.data) ? (ser.points || ser.data) : [];
    for (const pt of pts) addWin(pt?.window || pt?.time || pt?.stage || pt?.x);
  }
  if (winSet.length === 0) return '';

  const parseThickness = (raw, labelOverride = '') => {
    const s = String(raw ?? '').trim().toLowerCase();
    if (s === '3' || s === 'multi' || s === 'multi_tier' || s === 'broad' || /multi|多层|梯队/.test(s)) {
      return { r: 15, label: labelOverride || '多层' };
    }
    if (s === '2' || s === 'local' || s === 'medium' || /local|局部/.test(s)) {
      return { r: 10, label: labelOverride || '局部' };
    }
    return { r: 6, label: labelOverride || '独核' };
  };

  const W = 960;
  const H = 292;
  const padL = 94;
  const padR = 136;
  const padT = 24;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const toX = (wi) =>
    winSet.length === 1 ? padL + plotW / 2 : padL + (wi / (winSet.length - 1)) * plotW;
  const toY = (v) => {
    const n = Math.max(1, Math.min(5, Number(v) || 1));
    return padT + (1 - (n - 1) / 4) * plotH;
  };

  const yLabels = [
    { v: 5, text: '5 主攻' },
    { v: 4, text: '4 领涨' },
    { v: 3, text: '3 承接' },
    { v: 2, text: '2 反抽' },
    { v: 1, text: '1 跟风' },
  ];
  const gridHtml = yLabels
    .map((yl) => {
      const y = toY(yl.v);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3 3" stroke-width="1"/>
        <text x="${padL - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" font-weight="600" fill="var(--muted)">${yl.text}</text>`;
    })
    .join('');

  const xAxisHtml = winSet
    .map((w, wi) => {
      const x = toX(wi);
      return `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--border)" stroke-opacity="0.45" stroke-width="1"/>
        <text x="${x.toFixed(1)}" y="${(padT + plotH + 18).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="700" fill="var(--muted)">${esc(truncText(w, 13))}</text>`;
    })
    .join('');

  const lineEls = [];
  const allCircles = [];
  const endLabels = [];

  seriesList.forEach((ser, si) => {
    const theme = String(ser.theme || ser.name || ser.label || `题材${si + 1}`).trim();
    const color = safeCssColor(ser.color, palette[si % palette.length]);
    const pts = (Array.isArray(ser.points || ser.data) ? (ser.points || ser.data) : [])
      .map((pt, pi) => {
        const wKey = String(pt?.window || pt?.time || pt?.stage || pt?.x || winSet[pi] || '').trim();
        const wi = winSet.indexOf(wKey);
        const yVal = numOrNull(pt?.initiative ?? pt?.y ?? pt?.score ?? pt?.value);
        if (wi === -1 || yVal == null) return null;
        const th = parseThickness(
          pt?.thickness ?? pt?.thicknessKey ?? pt?.breadth ?? pt?.spread,
          String(pt?.thicknessLabel || '').trim()
        );
        return { wi, x: toX(wi), y: toY(yVal), yVal, r: th.r, thLabel: th.label, wKey, note: String(pt?.note || '') };
      })
      .filter(Boolean)
      .sort((a, b) => a.wi - b.wi);

    if (pts.length === 0) return;

    if (pts.length >= 2) {
      const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      lineEls.push(
        `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-opacity="0.88" stroke-linejoin="round" points="${poly}"/>`
      );
    }

    for (const p of pts) {
      allCircles.push({ ...p, theme, color });
    }

    const last = pts[pts.length - 1];
    endLabels.push({ theme, color, y: last.y });
  });

  if (allCircles.length === 0) return '';

  // 大圆先画、小圆后画，避免同坐标大圆盖住小圆（同心清晰可读）
  allCircles.sort((a, b) => b.r - a.r);
  const circleEls = allCircles
    .map(
      (c) => `<g>
        <title>${esc(`${c.theme} @ ${c.wKey}：主动性 ${c.yVal}/5 · 厚度 ${c.thLabel}${c.note ? ` · ${c.note}` : ''}`)}</title>
        <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${c.r}" fill="${c.color}" fill-opacity="0.22" stroke="${c.color}" stroke-width="2"/>
        <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="2.6" fill="${c.color}"/>
      </g>`
    )
    .join('');

  // 右侧终点标签防重叠微调，并严格限制在 [16, H - 10] 画布边界内
  const minLabelY = 16;
  const maxLabelY = H - 10;
  for (const el of endLabels) {
    el.y = Math.max(minLabelY, Math.min(maxLabelY, el.y));
  }
  endLabels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < endLabels.length; i++) {
    if (endLabels[i].y - endLabels[i - 1].y < 16) {
      endLabels[i].y = Math.min(maxLabelY, endLabels[i - 1].y + 16);
    }
  }
  for (let i = endLabels.length - 2; i >= 0; i--) {
    if (endLabels[i + 1].y - endLabels[i].y < 16) {
      endLabels[i].y = Math.max(minLabelY, endLabels[i + 1].y - 16);
    }
  }
  const endLabelEls = endLabels
    .map(
      (el) => `<g>
        <circle cx="${padL + plotW + 12}" cy="${el.y.toFixed(1)}" r="4" fill="${el.color}"/>
        <text x="${padL + plotW + 21}" y="${(el.y + 4).toFixed(1)}" font-size="11.5" font-weight="700" fill="var(--text)">${esc(truncText(el.theme, 8))}</text>
      </g>`
    )
    .join('');

  // 底部厚度图例
  const legY = H - 14;
  const radiusLegend = `
    <circle cx="${padL + 8}" cy="${legY - 3}" r="5" fill="none" stroke="var(--muted)" stroke-width="1.6"/>
    <text x="${padL + 18}" y="${legY + 1}" font-size="10.5" fill="var(--muted)">独核</text>
    <circle cx="${padL + 64}" cy="${legY - 3}" r="8.5" fill="none" stroke="var(--muted)" stroke-width="1.6"/>
    <text x="${padL + 78}" y="${legY + 1}" font-size="10.5" fill="var(--muted)">局部扩散</text>
    <circle cx="${padL + 148}" cy="${legY - 3}" r="12" fill="none" stroke="var(--muted)" stroke-width="1.6"/>
    <text x="${padL + 166}" y="${legY + 1}" font-size="10.5" fill="var(--muted)">多层梯队共振</text>
  `;

  return `<svg viewBox="0 0 ${W} ${H}" class="evo-svg evo-bubbles-svg" role="img" aria-label="${esc(bubbles.opinionTitle || '主动性与板块扩散厚度气泡折线图')}">
    ${gridHtml}
    ${xAxisHtml}
    ${lineEls.join('')}
    ${circleEls}
    ${endLabelEls}
    ${radiusLegend}
  </svg>`;
}

/**
 * 原生零外链 SVG 图 3：五级角色泳道迁移 SVG（S / A1 / A2 / B / C；实线升降档 + 虚线跨股传棒 + 非精确1m灰色「推」角标）
 */
function buildRoleSwimlaneSvg(swimlane) {
  if (!swimlane || typeof swimlane !== 'object') return '';

  const lanes =
    Array.isArray(swimlane.lanes) && swimlane.lanes.length > 0
      ? swimlane.lanes.map((l) => String(l).trim().toUpperCase())
      : ['S', 'A1', 'A2', 'B', 'C'];

  const stageLabelMap =
    swimlane.stageLabels && typeof swimlane.stageLabels === 'object' ? swimlane.stageLabels : {};
  const resolveStageDisplay = (rawStage) => {
    const key = String(rawStage || '').trim();
    if (!key) return '';
    return String(stageLabelMap[key] || key).trim();
  };

  // 统一归一化 nodes（兼容 Blueprint 5.2 扁平 nodes[]、p1-role-fetcher 的 nodes[].stagePath[]，以及 stocks[]/tracks[] 嵌套快照）
  const rawNodes = [];
  const pushStockSnapshots = (st, snaps) => {
    for (const sn of snaps) {
      if (!sn || typeof sn !== 'object') continue;
      const stageRaw = String(sn.stage || sn.window || sn.time || sn.phase || '').trim();
      rawNodes.push({
        ...sn,
        id: sn.id || `${st.code || st.name || st.stock || 'stock'}::${stageRaw}`,
        name: st.name || st.stock || sn.name || sn.stock,
        code: st.code || sn.code,
        stageKey: stageRaw,
        window: resolveStageDisplay(stageRaw),
        role: sn.role || sn.lane || st.currentRole || st.role,
        inferred: sn.inferred !== undefined ? sn.inferred : st.inferred,
        hasReal1m: sn.hasReal1m !== undefined ? sn.hasReal1m : st.hasReal1m,
        badge: sn.badge || st.badge,
        seatIsolation: sn.seatIsolation || st.seatIsolation,
      });
    }
  };
  if (Array.isArray(swimlane.nodes)) {
    for (const n of swimlane.nodes) {
      if (!n || typeof n !== 'object') continue;
      if (Array.isArray(n.stagePath) && n.stagePath.length > 0) {
        pushStockSnapshots(n, n.stagePath);
      } else {
        const stageRaw = String(n.window || n.stage || n.time || n.phase || '').trim();
        rawNodes.push({
          ...n,
          stageKey: stageRaw,
          window: resolveStageDisplay(stageRaw),
          role: n.role || n.lane || n.currentRole || n.tier || 'B',
        });
      }
    }
  }
  if (rawNodes.length === 0 && Array.isArray(swimlane.stocks || swimlane.tracks)) {
    for (const st of swimlane.stocks || swimlane.tracks) {
      if (!st || typeof st !== 'object') continue;
      const snaps = Array.isArray(st.stagePath || st.snapshots || st.stages || st.points)
        ? (st.stagePath || st.snapshots || st.stages || st.points)
        : [];
      pushStockSnapshots(st, snaps);
    }
  }
  if (rawNodes.length === 0) return '';

  const winSet = [];
  const addWin = (w) => {
    const rawKey = typeof w === 'string' ? w.trim() : String(w?.label || w?.range || w?.key || w?.id || '').trim();
    const s = resolveStageDisplay(rawKey);
    if (s && !winSet.includes(s)) winSet.push(s);
  };
  if (Array.isArray(swimlane.windows)) swimlane.windows.forEach(addWin);
  if (winSet.length === 0 && Array.isArray(swimlane.stages)) swimlane.stages.forEach(addWin);
  for (const n of rawNodes) addWin(n.window || n.stageKey || n.stage || n.time || n.phase);
  if (winSet.length === 0) winSet.push('盘中');

  const laneMeta = {
    S: { title: 'S 定价锚', band: 'rgba(220, 38, 38, 0.06)', accent: '#dc2626' },
    A1: { title: 'A1 主攻', band: 'rgba(217, 119, 6, 0.06)', accent: '#d97706' },
    A2: { title: 'A2 容量/分支', band: 'rgba(20, 54, 93, 0.055)', accent: '#14365d' },
    B: { title: 'B 套利观察', band: 'rgba(15, 118, 110, 0.055)', accent: '#0f766e' },
    C: { title: 'C 掉队风险', band: 'rgba(100, 116, 139, 0.075)', accent: '#64748b' },
  };

  const isInferredNode = (n) =>
    Boolean(
      n.inferred === true ||
        n.isInferred === true ||
        n.exact1m === false ||
        n.hasReal1m === false ||
        String(n.precision || n.sourceType || n.dataSource || '').toLowerCase() === 'inferred' ||
        String(n.precision || n.sourceType || n.badge || n.tag || '') === '推'
    );

  const normalizedNodes = rawNodes
    .map((n, idx) => {
      const name = String(n.name || n.stock || n.symbol || n.code || `标的${idx + 1}`).trim();
      const roleRaw = String(n.role || n.lane || n.currentRole || n.tier || 'B').trim().toUpperCase();
      const laneIdx = lanes.indexOf(roleRaw) >= 0 ? lanes.indexOf(roleRaw) : Math.max(0, lanes.indexOf('B'));
      const stageKey = String(n.stageKey || n.stage || n.window || n.time || n.phase || '').trim();
      const winLbl = String(n.window || resolveStageDisplay(stageKey) || winSet[0]).trim();
      const winIdx = Math.max(0, winSet.indexOf(winLbl));
      return {
        id: String(n.id || `${name}::${winLbl}::${idx}`),
        name,
        code: String(n.code || '').trim(),
        role: lanes[laneIdx],
        laneIdx,
        stageKey,
        winLbl,
        winIdx,
        inferred: isInferredNode(n),
        anchorOnly: String(n.seatIsolation || '') === 'anchor_only' || Boolean(n.anchorOnly),
        note: String(n.note || n.evidence || '').trim(),
      };
    });

  const W = 960;
  const padL = 112;
  const padR = 116;
  const headerH = 34;
  const laneH = 58;
  const legendH = 34;
  const H = headerH + lanes.length * laneH + legendH + 10;
  const plotW = W - padL - padR;

  const toX = (wi) =>
    winSet.length === 1 ? padL + plotW / 2 : padL + 26 + (wi / (winSet.length - 1)) * (plotW - 52);

  // 同格多标的垂直微错开，避免文字叠压
  const cellBuckets = new Map();
  for (const n of normalizedNodes) {
    const key = `${n.winIdx}::${n.laneIdx}`;
    if (!cellBuckets.has(key)) cellBuckets.set(key, []);
    cellBuckets.get(key).push(n);
  }
  for (const bucket of cellBuckets.values()) {
    const count = bucket.length;
    bucket.forEach((n, bi) => {
      const laneTop = headerH + n.laneIdx * laneH;
      const offset = count === 1 ? laneH / 2 : 16 + (bi / (count - 1)) * (laneH - 32);
      n.x = toX(n.winIdx);
      n.y = laneTop + offset;
    });
  }

  // 泳道背景带与左侧标签
  const laneEls = lanes
    .map((laneKey, li) => {
      const y = headerH + li * laneH;
      const meta = laneMeta[laneKey] || { title: laneKey, band: 'rgba(100,116,139,0.05)', accent: '#475569' };
      return `<g>
        <rect x="6" y="${y}" width="${W - 12}" height="${laneH}" fill="${meta.band}"/>
        <line x1="6" y1="${y}" x2="${W - 6}" y2="${y}" stroke="var(--border)" stroke-width="0.9"/>
        <rect x="10" y="${y + laneH / 2 - 11}" width="4" height="22" rx="2" fill="${meta.accent}"/>
        <text x="20" y="${y + laneH / 2 + 4}" font-size="11.5" font-weight="800" fill="${meta.accent}">${esc(meta.title)}</text>
      </g>`;
    })
    .join('');

  const xHeaderEls = winSet
    .map((w, wi) => {
      const x = toX(wi);
      return `<line x1="${x.toFixed(1)}" y1="${headerH}" x2="${x.toFixed(1)}" y2="${headerH + lanes.length * laneH}" stroke="var(--border)" stroke-dasharray="2 3" stroke-width="0.9"/>
        <text x="${x.toFixed(1)}" y="22" text-anchor="middle" font-size="11" font-weight="700" fill="var(--muted)">${esc(truncText(w, 14))}</text>`;
    })
    .join('');

  // 单股升降档实线（同股按窗口顺序连线）
  const stockPalette = ['#14365d', '#dc2626', '#0f766e', '#d97706', '#7c3aed', '#0284c7', '#be123c', '#334155'];
  const byStock = new Map();
  for (const n of normalizedNodes) {
    if (!byStock.has(n.name)) byStock.set(n.name, []);
    byStock.get(n.name).push(n);
  }
  const stockColorMap = new Map();
  let colorIdx = 0;
  const solidPaths = [];
  for (const [stockName, sNodes] of byStock.entries()) {
    const color = stockPalette[colorIdx++ % stockPalette.length];
    stockColorMap.set(stockName, color);
    sNodes.sort((a, b) => a.winIdx - b.winIdx);
    if (sNodes.length >= 2) {
      const ptsStr = sNodes.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      solidPaths.push(
        `<polyline class="swim-solid" fill="none" stroke="${color}" stroke-width="2.2" stroke-opacity="0.86" stroke-linejoin="round" points="${ptsStr}"><title>${esc(`${stockName} 日内角色迁移：${sNodes.map((x) => `${x.winLbl}:${x.role}`).join(' → ')}`)}</title></polyline>`
      );
    }
  }

  // 跨股传棒虚线（relays，同时支持 nodeId、stockName、code + stageKey/displayLabel）
  const nodeById = new Map(normalizedNodes.map((n) => [n.id, n]));
  const byCode = new Map();
  for (const n of normalizedNodes) {
    if (n.code) {
      if (!byCode.has(n.code)) byCode.set(n.code, []);
      byCode.get(n.code).push(n);
    }
  }
  const findRelayEndpoint = (idVal, stockVal, codeVal, winVal, preferEnd) => {
    if (idVal && nodeById.has(String(idVal))) return nodeById.get(String(idVal));
    const sName = String(stockVal || '').trim();
    const sCode = String(codeVal || '').trim();
    const list = (sName && byStock.get(sName)) || (sCode && byCode.get(sCode)) || [];
    if (list.length === 0) return null;
    if (winVal) {
      const rawW = String(winVal).trim();
      const dispW = resolveStageDisplay(rawW);
      const wHit = list.find((x) => x.winLbl === rawW || x.winLbl === dispW || x.stageKey === rawW);
      if (wHit) return wHit;
    }
    return preferEnd ? list[list.length - 1] : list[0];
  };

  const relays = Array.isArray(swimlane.relays) ? swimlane.relays : [];
  const dashedPaths = relays
    .map((rl) => {
      if (!rl || typeof rl !== 'object') return '';
      const fromNode = findRelayEndpoint(
        rl.fromNodeId,
        rl.fromStock || rl.fromName || rl.from,
        rl.fromCode,
        rl.fromWindow || rl.fromStage || rl.fromTime,
        true
      );
      const toNode = findRelayEndpoint(
        rl.toNodeId,
        rl.toStock || rl.toName || rl.to,
        rl.toCode,
        rl.toWindow || rl.toStage || rl.toTime,
        false
      );
      if (!fromNode || !toNode) return '';
      const mx = (fromNode.x + toNode.x) / 2;
      const my = (fromNode.y + toNode.y) / 2 - 18;
      const relayLbl = String(rl.label || rl.reason || '跨股传棒').trim();
      return `<g class="swim-relay">
        <title>${esc(`${fromNode.name} → ${toNode.name}（${relayLbl}）`)}</title>
        <path d="M ${fromNode.x.toFixed(1)},${fromNode.y.toFixed(1)} Q ${mx.toFixed(1)},${my.toFixed(1)} ${toNode.x.toFixed(1)},${toNode.y.toFixed(1)}" fill="none" stroke="#b45309" stroke-width="1.8" stroke-dasharray="5 4" marker-end="url(#swim-relay-arrow)"/>
        ${rl.label ? `<text x="${mx.toFixed(1)}" y="${(my + 2).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#b45309">${esc(truncText(rl.label, 10))}</text>` : ''}
      </g>`;
    })
    .filter(Boolean)
    .join('');

  // 节点圆点 + 标的文字 + 灰色「推」角标 / 琥珀「锚」角标
  const nodeEls = normalizedNodes
    .map((n) => {
      const color = stockColorMap.get(n.name) || '#14365d';
      const labelText = truncText(n.name, 6);
      const textX = n.x + 9;
      const estTextW = labelText.length * 11.2 + 4;
      const badgeStartX = textX + estTextW;
      const inferredBadge = n.inferred
        ? `<g class="swim-inferred-badge">
            <rect x="${badgeStartX.toFixed(1)}" y="${(n.y - 8).toFixed(1)}" width="16" height="15" rx="3" fill="#94a3b8"/>
            <text x="${(badgeStartX + 8).toFixed(1)}" y="${(n.y + 3).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#ffffff">推</text>
          </g>`
        : '';
      const anchorBadgeX = badgeStartX + (n.inferred ? 19 : 0);
      const anchorBadge = n.anchorOnly
        ? `<g class="swim-anchor-badge">
            <rect x="${anchorBadgeX.toFixed(1)}" y="${(n.y - 8).toFixed(1)}" width="16" height="15" rx="3" fill="#b45309"/>
            <text x="${(anchorBadgeX + 8).toFixed(1)}" y="${(n.y + 3).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#ffffff">锚</text>
          </g>`
        : '';
      return `<g class="swim-node">
        <title>${esc(`${n.name} (${n.winLbl} · ${n.role}${n.inferred ? ' · 非1m代理推断[推]' : ' · 真实1m[实]'}${n.anchorOnly ? ' · 仅作观察锚' : ''})${n.note ? `：${n.note}` : ''}`)}</title>
        <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="5" fill="${n.inferred ? '#94a3b8' : color}" stroke="#ffffff" stroke-width="1.6"/>
        <text x="${textX.toFixed(1)}" y="${(n.y + 4).toFixed(1)}" font-size="11" font-weight="700" fill="var(--text)">${esc(labelText)}</text>
        ${inferredBadge}
        ${anchorBadge}
      </g>`;
    })
    .join('');

  const legY = headerH + lanes.length * laneH + 22;
  const legendHtml = `
    <line x1="12" y1="${legY - 3}" x2="38" y2="${legY - 3}" stroke="#14365d" stroke-width="2.2"/>
    <text x="44" y="${legY + 1}" font-size="10.5" fill="var(--muted)">实线：单股日内升降档</text>
    <line x1="186" y1="${legY - 3}" x2="212" y2="${legY - 3}" stroke="#b45309" stroke-width="1.8" stroke-dasharray="5 4"/>
    <text x="218" y="${legY + 1}" font-size="10.5" fill="var(--muted)">虚线：跨股接力传棒</text>
    <rect x="358" y="${legY - 11}" width="16" height="15" rx="3" fill="#94a3b8"/>
    <text x="366" y="${legY}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#ffffff">推</text>
    <text x="380" y="${legY + 1}" font-size="10.5" fill="var(--muted)">非精确1m节点代理推断</text>
    <rect x="526" y="${legY - 11}" width="16" height="15" rx="3" fill="#b45309"/>
    <text x="534" y="${legY}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#ffffff">锚</text>
    <text x="548" y="${legY + 1}" font-size="10.5" fill="var(--muted)">仅作定价观察锚·不入候选席位</text>
  `;

  return `<svg viewBox="0 0 ${W} ${H}" class="evo-svg evo-swimlane-svg" role="img" aria-label="${esc(swimlane.opinionTitle || '核心标的五级角色泳道迁移图')}">
    <defs>
      <marker id="swim-relay-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#b45309"/>
      </marker>
    </defs>
    <text x="14" y="22" font-size="11" font-weight="700" fill="var(--muted)">五级生态位</text>
    ${laneEls}
    ${xHeaderEls}
    ${solidPaths.join('')}
    ${dashedPaths}
    ${nodeEls}
    ${legendHtml}
  </svg>`;
}

/**
 * 渲染三张原生零外链 SVG 结构演化图区块（无数据时优雅隐藏，不留空白框）
 */
function renderEvolutionChartsSection(sidecar, packet, citationMap = null) {
  const heatmapData = sidecar?.themeHeatmap || packet?.reviewRoleSummary?.themeHeatmap || packet?.themeHeatmap || null;
  const bubblesData = sidecar?.initiativeBubbles || packet?.reviewRoleSummary?.initiativeBubbles || packet?.initiativeBubbles || null;
  const swimlaneData = sidecar?.roleSwimlane || packet?.reviewRoleSummary?.roleSwimlane || packet?.roleSwimlane || null;

  const cards = [];

  const heatmapSvg = buildThemeHeatmapSvg(heatmapData);
  if (heatmapSvg) {
    const title = heatmapData?.opinionTitle || '动态脉冲窗口题材热度与催化水位矩阵';
    cards.push(`<div class="evo-card" data-chart="themeHeatmap">
      <div class="evo-card-head">
        <span class="evo-kicker">图 1 · 题材动态热力矩阵</span>
        <h3 class="evo-opinion-title">${formatRichInline(title, citationMap)}</h3>
      </div>
      <div class="evo-svg-wrap">${heatmapSvg}</div>
    </div>`);
  }

  const bubblesSvg = buildInitiativeBubblesSvg(bubblesData);
  if (bubblesSvg) {
    const title = bubblesData?.opinionTitle || '题材主动性 (1–5) × 板块扩散厚度演进';
    cards.push(`<div class="evo-card" data-chart="initiativeBubbles">
      <div class="evo-card-head">
        <span class="evo-kicker">图 2 · 主动性 × 扩散厚度气泡折线</span>
        <h3 class="evo-opinion-title">${formatRichInline(title, citationMap)}</h3>
      </div>
      <div class="evo-svg-wrap">${bubblesSvg}</div>
    </div>`);
  }

  const swimlaneSvg = buildRoleSwimlaneSvg(swimlaneData);
  if (swimlaneSvg) {
    const title = swimlaneData?.opinionTitle || '核心标的五级生态位（S / A1 / A2 / B / C）日内迁移与接力';
    cards.push(`<div class="evo-card" data-chart="roleSwimlane">
      <div class="evo-card-head">
        <span class="evo-kicker">图 3 · 五级角色泳道迁移</span>
        <h3 class="evo-opinion-title">${formatRichInline(title, citationMap)}</h3>
      </div>
      <div class="evo-svg-wrap">${swimlaneSvg}</div>
    </div>`);
  }

  if (cards.length === 0) return '';

  return `<section id="sec-evolution" class="rpt-section">
    <div class="sec-head">
      <h2><span class="sec-bar bar-navy"></span>盘面结构演化图谱（原生离线 SVG · 结论直出）</h2>
      <span class="sec-sub">共 ${cards.length} 张结构图 · 100% 离线矢量零外链</span>
    </div>
    <div class="evo-stack">${cards.join('')}</div>
  </section>`;
}

/**
 * 渲染焦点强弱 PK 裁决框（focusDuels）
 */
function renderFocusDuelsBlock(focusDuels, citationMap = null) {
  const list = Array.isArray(focusDuels) ? focusDuels.filter((d) => d && typeof d === 'object') : [];
  if (list.length === 0) return '';

  const renderSide = (side, tone) => {
    if (!side) return '<div class="duel-side">—</div>';
    if (typeof side === 'string') {
      return `<div class="duel-side duel-${tone}"><div class="duel-body">${formatRichInline(side, citationMap)}</div></div>`;
    }
    const name = String(side.name || side.label || side.title || '').trim();
    const tag = String(side.tag || side.role || side.status || '').trim();
    const points = Array.isArray(side.evidence || side.points || side.metrics)
      ? (side.evidence || side.points || side.metrics)
      : side.evidence || side.summary || side.text
      ? [side.evidence || side.summary || side.text]
      : [];
    return `<div class="duel-side duel-${tone}">
      <div class="duel-side-head">
        <strong>${esc(name || '对阵方')}</strong>
        ${tag ? `<span class="role-tag">${esc(tag)}</span>` : ''}
      </div>
      ${
        points.length > 0
          ? `<ul class="duel-list">${points.map((p) => `<li>${formatRichInline(String(p), citationMap)}</li>`).join('')}</ul>`
          : ''
      }
    </div>`;
  };

  return `<div class="duel-wrap" id="sec-duels">
    <div class="mini-callout-title" style="margin-bottom:10px">⚔️ 焦点强弱 PK 裁决框（${list.length} 组）</div>
    <div class="duel-stack">${list
      .map(
        (d, idx) => `<div class="duel-card">
          <div class="duel-title"><span class="duel-num mono">PK ${idx + 1}</span> ${formatRichInline(d.title || '焦点对决', citationMap)}</div>
          <div class="duel-grid">
            ${renderSide(d.left, 'left')}
            <div class="duel-vs mono">VS</div>
            ${renderSide(d.right, 'right')}
          </div>
          <div class="duel-verdict-bar">
            <div>${d.winner ? `<span class="verdict-pill v-pass" style="margin-right:6px">胜出：${esc(d.winner)}</span>` : ''}<strong>裁决：</strong>${formatRichInline(d.verdict || '保持观察', citationMap)}</div>
            ${
              d.reevalTrigger || d.nextDayTrigger
                ? `<div class="duel-reeval"><strong>次日重评触发：</strong>${formatRichInline(d.reevalTrigger || d.nextDayTrigger, citationMap)}</div>`
                : ''
            }
          </div>
        </div>`
      )
      .join('')}</div>
  </div>`;
}

/**
 * 渲染预期计入水位表（priceInMatrix）
 */
function renderPriceInMatrixBlock(priceInMatrix, extremeGapVerdict = '', citationMap = null) {
  const rows = Array.isArray(priceInMatrix) ? priceInMatrix.filter((r) => r && typeof r === 'object') : [];
  if (rows.length === 0) return '';

  const hasReturns = rows.some(
    (r) =>
      r.ret5d != null ||
      r.ret5dPct != null ||
      r.ret10d != null ||
      r.ret10dPct != null ||
      r.ret20d != null ||
      r.ret20dPct != null ||
      r.turnoverPctile != null ||
      r.turnoverPctile60d != null
  );
  const verdictBanner = extremeGapVerdict
    ? `<div class="mini-callout" style="margin-top:0;margin-bottom:10px;border-left:3px solid var(--amber)"><strong class="amber-txt">极致预期差裁决：</strong>${formatRichInline(extremeGapVerdict, citationMap)}</div>`
    : '';

  return `<div class="pricein-wrap" id="sec-pricein">
    <div class="mini-callout-title" style="margin-bottom:8px">📊 主支线催化定性 × 预期计入水位表（Price-in Matrix）</div>
    ${verdictBanner}
    <div class="tbl-wrap">
      <table class="rpt-table">
        <thead>
          <tr>
            <th>方向 / 题材</th>
            <th>催化定性 (A/B/C)</th>
            <th>预期计入水位</th>
            ${hasReturns ? '<th class="num-r">5/10/20日涨幅 · 换手分位</th>' : ''}
            <th>有待兑现差值 / 裁决</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map((r) => {
              const refStr =
                r.catalystRef ||
                (Array.isArray(r.cognitionRefs) && r.cognitionRefs[0]) ||
                (Array.isArray(r.cognitionIds) && r.cognitionIds[0]) ||
                (Array.isArray(r.evidenceRefs) && r.evidenceRefs[0]) ||
                (Array.isArray(r.evidenceIds) && r.evidenceIds[0]) ||
                '';
              const tier = normalizeCatalystTier(r.tier || r.catalystTier, refStr);
              const pin = normalizePriceInLevel(r.level || r.priceInLevel || r.priceIn);
              const ch = r.channelStatus ? normalizeChannelStatus(r.channelStatus) : null;
              const ret5 = r.ret5d ?? r.ret5dPct;
              const ret10 = r.ret10d ?? r.ret10dPct;
              const ret20 = r.ret20d ?? r.ret20dPct;
              const turnP = r.turnoverPctile ?? r.turnoverPctile60d;
              const retBits = [];
              if (ret5 != null) retBits.push(`5日 ${fmtPct(ret5)}`);
              if (ret10 != null) retBits.push(`10日 ${fmtPct(ret10)}`);
              if (ret20 != null) retBits.push(`20日 ${fmtPct(ret20)}`);
              if (turnP != null) retBits.push(`换手P${Math.round(Number(turnP))}`);
              return `<tr>
                <td class="strong-cell">
                  ${esc(r.theme || r.name || '—')}
                  ${ch && ch.key !== 'unknown' ? `<span class="ch-pill ${ch.cls}" style="margin-left:5px">${esc(ch.label)}</span>` : ''}
                </td>
                <td><span class="tier-pill ${tier.cls}">${formatRichInline(tier.label, citationMap)}</span></td>
                <td><span class="pin-pill ${pin.cls}">${esc(pin.label)}</span></td>
                ${hasReturns ? `<td class="mono num-r muted-cell">${esc(retBits.join(' · ') || '—')}</td>` : ''}
                <td>${formatRichInline(r.gap || r.pendingGap || r.verdict || '—', citationMap)}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  </div>`;
}

/**
 * 渲染无后视镜盘中条件样本 & T+1 最佳不交易样本（intradaySamples）
 */
function renderIntradaySamplesSection(intradaySamples, citationMap = null) {
  if (!intradaySamples || typeof intradaySamples !== 'object') return '';
  const executables = Array.isArray(intradaySamples.executable)
    ? intradaySamples.executable.filter((x) => x && typeof x === 'object')
    : [];
  const rawNoTrade = intradaySamples.bestNoTrade;
  const noTrades = Array.isArray(rawNoTrade)
    ? rawNoTrade.filter((x) => x && typeof x === 'object')
    : rawNoTrade && typeof rawNoTrade === 'object'
    ? [rawNoTrade]
    : [];

  if (executables.length === 0 && noTrades.length === 0) return '';

  const execHtml =
    executables.length > 0
      ? `<div class="sample-col">
          <div class="sample-col-head sample-exec-head">⏱ 今日盘中可执行条件样本（锁盘中分钟 · 无后视镜）</div>
          ${executables
            .map((ex) => {
              const t = String(ex.time || ex.hhmm || ex.timestamp || '盘中').trim();
              const stock = String(ex.stock || ex.name || '标的').trim();
              const code = String(ex.code || '').trim();
              const visible = String(ex.visibleFacts || ex.preCondition || ex.factsBeforeTime || ex.context || '').trim();
              const trigger = String(ex.trigger || ex.triggerCondition || ex.condition || ex.action || ex.observation || '').trim();
              const obsZone = String(ex.observationZone || '').trim();
              const invalLine = String(ex.invalidationLine || '').trim();
              const rationale = String(ex.rationale || ex.note || '').trim();
              return `<div class="sample-card sample-exec">
                <div class="sample-meta">
                  <span class="time-pill mono">${esc(t)}</span>
                  <strong>${esc(stock)}</strong>
                  ${code ? `<span class="mono muted">${esc(code)}</span>` : ''}
                  ${ex.role ? `<span class="role-tag">${esc(ex.role)}</span>` : ''}
                  <span class="nohindsight-pill">≤ ${esc(t)} 无后视镜</span>
                </div>
                ${visible ? `<div class="sample-row"><strong>当时已可见事实：</strong>${formatRichInline(visible, citationMap)}</div>` : ''}
                ${trigger ? `<div class="sample-row"><strong>条件观察逻辑：</strong>${formatRichInline(trigger, citationMap)}</div>` : ''}
                ${obsZone ? `<div class="sample-row"><strong>观察价区：</strong>${formatRichInline(obsZone, citationMap)}</div>` : ''}
                ${invalLine ? `<div class="sample-row"><strong>失效防守线：</strong>${formatRichInline(invalLine, citationMap)}</div>` : ''}
                ${rationale ? `<div class="sample-row muted-cell">${formatRichInline(rationale, citationMap)}</div>` : ''}
              </div>`;
            })
            .join('')}
        </div>`
      : '';

  const noTradeHtml =
    noTrades.length > 0
      ? `<div class="sample-col">
          <div class="sample-col-head sample-notrade-head">🛑 最佳不交易样本（管住手 · A股 T+1 锁仓约束）</div>
          ${noTrades
            .map((nt) => {
              const t = String(nt.time || nt.hhmm || nt.timestamp || '盘中').trim();
              const stock = String(nt.stock || nt.name || '反面样本').trim();
              const code = String(nt.code || '').trim();
              const trap = String(nt.trapType || nt.pattern || '').trim();
              const facts = String(nt.visibleFacts || nt.trapReason || nt.context || nt.situation || '').trim();
              const t1 = String(nt.tPlus1Constraint || nt.tPlusOneConstraint || nt.t1Risk || nt.tPlus1Note || '').trim();
              const why = String(nt.reason || nt.lesson || nt.whySkip || nt.verdict || '').trim();
              return `<div class="sample-card sample-notrade">
                <div class="sample-meta">
                  <span class="time-pill time-pill-warn mono">${esc(t)}</span>
                  <strong>${esc(stock)}</strong>
                  ${code ? `<span class="mono muted">${esc(code)}</span>` : ''}
                  ${trap ? `<span class="verdict-pill v-fail">${esc(trap)}</span>` : ''}
                </div>
                ${facts ? `<div class="sample-row"><strong>诱多/陷阱盘口：</strong>${formatRichInline(facts, citationMap)}</div>` : ''}
                ${t1 ? `<div class="sample-row sample-t1-box"><strong>T+1 锁仓风险：</strong>${formatRichInline(t1, citationMap)}</div>` : ''}
                ${why ? `<div class="sample-row"><strong>放弃观察理由：</strong>${formatRichInline(why, citationMap)}</div>` : ''}
              </div>`;
            })
            .join('')}
        </div>`
      : '';

  return `<section id="sec-samples" class="rpt-section">
    <div class="sec-head">
      <h2><span class="sec-bar bar-teal"></span>盘中反后视镜条件样本 × T+1 最佳不交易样本</h2>
      <span class="sec-sub">仅使用 ≤ HH:MM 已可见盘口事实 · 杜绝收盘倒推</span>
    </div>
    <div class="sample-grid">${execHtml}${noTradeHtml}</div>
  </section>`;
}

/**
 * 渲染第十节升级模块：开盘 SOP 时间轴 + 条件仓位栅格 + 观察锚物理隔离（anchorOnlyStocks）+ 重点观察候选卡（watchCandidates）
 */
function renderNextDaySopBlock(nextDaySop, citationMap = null) {
  if (!nextDaySop || typeof nextDaySop !== 'object') return '';
  const timeline = Array.isArray(nextDaySop.timeline) ? nextDaySop.timeline.filter(Boolean) : [];
  const exposureGrid = Array.isArray(nextDaySop.exposureGrid) ? nextDaySop.exposureGrid.filter(Boolean) : [];
  const anchorOnlyStocks = Array.isArray(nextDaySop.anchorOnlyStocks)
    ? nextDaySop.anchorOnlyStocks.filter((x) => x && typeof x === 'object')
    : [];
  const rawCandidates = Array.isArray(nextDaySop.watchCandidates)
    ? nextDaySop.watchCandidates.filter((x) => x && typeof x === 'object')
    : [];

  // 物理隔离兜底门禁：绝不允许 anchorOnlyStocks 中的标的混入 watchCandidates 席位
  const anchorKeys = new Set(
    anchorOnlyStocks
      .flatMap((a) => [String(a.code || '').trim(), String(a.name || a.stock || '').trim()])
      .filter(Boolean)
  );
  const watchCandidates = rawCandidates.filter((c) => {
    const code = String(c.code || '').trim();
    const name = String(c.name || c.stock || '').trim();
    return !(code && anchorKeys.has(code)) && !(name && anchorKeys.has(name));
  });

  if (timeline.length === 0 && exposureGrid.length === 0 && anchorOnlyStocks.length === 0 && watchCandidates.length === 0) {
    return '';
  }

  const timelineHtml =
    timeline.length > 0
      ? `<div class="sop-subblock">
          <div class="mini-callout-title">🕒 次日开盘观察时间轴 SOP（09:25–11:00）</div>
          <div class="sop-timeline">${timeline
            .map((step) => {
              const win = typeof step === 'string' ? '' : String(step.window || step.time || '').trim();
              const title = typeof step === 'string' ? step : String(step.title || step.focus || '').trim();
              const checks =
                typeof step === 'object' && Array.isArray(step.checks || step.items)
                  ? (step.checks || step.items)
                  : typeof step === 'object'
                  ? [step.check, step.action].filter(Boolean)
                  : [];
              const abortNote = typeof step === 'object' ? String(step.abortCondition || '').trim() : '';
              return `<div class="sop-step">
                ${win ? `<div class="sop-win mono">${esc(win)}</div>` : ''}
                ${title ? `<div class="sop-title">${formatRichInline(title, citationMap)}</div>` : ''}
                ${
                  checks.length > 0
                    ? `<ul class="sop-checks">${checks.map((c) => `<li>${formatRichInline(String(c), citationMap)}</li>`).join('')}</ul>`
                    : ''
                }
                ${abortNote ? `<div class="muted-cell" style="margin-top:4px;font-size:11.5px;color:var(--crimson)"><strong>中止/退守条件：</strong>${formatRichInline(abortNote, citationMap)}</div>` : ''}
              </div>`;
            })
            .join('')}</div>
        </div>`
      : '';

  const gridHtml =
    exposureGrid.length > 0
      ? `<div class="sop-subblock">
          <div class="mini-callout-title">📐 二维条件化仓位观察栅格（仅供参考 · 不构成买卖指令）</div>
          <div class="tbl-wrap">
            <table class="rpt-table">
              <thead><tr><th>触发场景</th><th style="width:140px">观察仓位区间</th><th>确认 / 降档条件</th></tr></thead>
              <tbody>
                ${exposureGrid
                  .map((g) => {
                    if (typeof g === 'string') {
                      return `<tr><td colspan="3">${formatRichInline(g, citationMap)}</td></tr>`;
                    }
                    const condParts = [
                      g.condition || g.note || g.trigger || '',
                      g.existingPositionPolicy ? `老仓：${g.existingPositionPolicy}` : '',
                      g.newProbePolicy ? `新观察：${g.newProbePolicy}` : '',
                    ].filter(Boolean);
                    return `<tr>
                      <td class="strong-cell">${esc(g.scenario || g.label || '条件场景')}</td>
                      <td class="mono strong-cell">${esc(g.range || g.band || g.exposure || g.cap || '—')}</td>
                      <td>${formatRichInline(condParts.join(' · ') || '—', citationMap)}</td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>`
      : '';

  const anchorOnlyHtml =
    anchorOnlyStocks.length > 0
      ? `<div class="anchor-only-box" data-isolation="anchor-only">
          <div class="anchor-only-head">
            <span>🚫 看 A 做 B 物理隔离警示 · 仅作定价观察锚·不入候选席位（${anchorOnlyStocks.length} 只）</span>
          </div>
          <div class="anchor-only-grid">${anchorOnlyStocks
            .map((a) => {
              const name = String(a.name || a.stock || '高标').trim();
              const code = String(a.code || '').trim();
              const warning = String(a.warning || '仅作定价观察锚·不入候选席位').trim();
              const reason = String(a.reason || a.isolationReason || a.risk || '无量一字 / 风险公告 / 短期透支').trim();
              return `<div class="anchor-only-item">
                <div class="anchor-only-top">
                  <strong>${esc(name)}</strong>
                  ${code ? `<span class="mono muted">${esc(code)}</span>` : ''}
                  ${a.role ? `<span class="role-tag">${esc(a.role)}</span>` : ''}
                  <span class="anchor-warn-pill">${esc(warning)}</span>
                </div>
                <div class="anchor-only-reason">${formatRichInline(reason, citationMap)}</div>
              </div>`;
            })
            .join('')}</div>
        </div>`
      : '';

  const candidatesHtml =
    watchCandidates.length > 0
      ? `<div class="sop-subblock">
          <div class="mini-callout-title">🎯 重点观察候选卡（经席位隔离 · TOP ${watchCandidates.length} · 仅作客观观察区间与失效边界）</div>
          <div class="cand-grid">${watchCandidates
            .map((c, idx) => {
              const name = String(c.name || c.stock || `候选${idx + 1}`).trim();
              const code = String(c.code || '').trim();
              const rank = c.rank != null ? c.rank : idx + 1;
              const observeZone = String(c.observeZone || c.observationZone || c.priceZone || c.observationRange || '').trim();
              const resonance = String(c.resonanceLock || c.sectorResonance || c.confirmSignal || '').trim();
              const negList = Array.isArray(c.negativeList || c.doNotParticipate || c.excludeList)
                ? (c.negativeList || c.doNotParticipate || c.excludeList)
                : c.negativeList || c.doNotParticipate
                ? [c.negativeList || c.doNotParticipate]
                : [];
              const holdDef = String(c.existingDefense || c.defenseAnchor || c.holdingDefense || c.oldPositionDefense || '').trim();
              const newStop = String(c.newTrialErrorStop || c.nextDayErrorAnchor || c.newObservationStop || c.tPlus1ErrorStop || '').trim();
              const atrNote =
                c.atrGuard && typeof c.atrGuard === 'string'
                  ? c.atrGuard
                  : c.tradeAnchors && typeof c.tradeAnchors === 'object'
                  ? [
                      c.tradeAnchors.defenseAnchor != null ? `结构防守锚 ${c.tradeAnchors.defenseAnchor}` : '',
                      c.tradeAnchors.atr14 != null ? `0.8×ATR=${(Number(c.tradeAnchors.atr14) * 0.8).toFixed(2)}` : '',
                      c.tradeAnchors.summary || '',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : '';

              return `<div class="cand-card">
                <div class="cand-head">
                  <span class="cand-rank mono">TOP ${esc(String(rank))}</span>
                  <strong>${esc(name)}</strong>
                  ${code ? `<span class="mono muted">${esc(code)}</span>` : ''}
                  ${c.theme ? `<span class="ch-pill ch-main">${esc(c.theme)}</span>` : ''}
                  ${c.role ? `<span class="role-tag">${esc(c.role)}</span>` : ''}
                </div>
                ${observeZone ? `<div class="cand-row"><strong>观察价区/换手区：</strong>${formatRichInline(observeZone, citationMap)}</div>` : ''}
                ${atrNote ? `<div class="cand-row mono muted-cell"><strong>7结构锚 / ATR护栏：</strong>${esc(atrNote)}</div>` : ''}
                ${resonance ? `<div class="cand-row cand-lock"><strong>🔗 同线共振前置锁：</strong>${formatRichInline(resonance, citationMap)}</div>` : ''}
                ${
                  negList.length > 0
                    ? `<div class="cand-row cand-neg"><strong>🚫 不参与负面清单：</strong>${negList
                        .map((x) => `<span class="neg-chip">${esc(String(x))}</span>`)
                        .join(' ')}</div>`
                    : ''
                }
                ${
                  holdDef || newStop
                    ? `<div class="cand-dual">
                        ${holdDef ? `<div><span class="track-badge track-hold">已有持仓防守</span> ${formatRichInline(holdDef, citationMap)}</div>` : ''}
                        ${newStop ? `<div><span class="track-badge track-new">T+1 新观察纠错</span> ${formatRichInline(newStop, citationMap)}</div>` : ''}
                      </div>`
                    : ''
                }
              </div>`;
            })
            .join('')}</div>
        </div>`
      : '';

  const globalNegList = Array.isArray(nextDaySop.negativeList) ? nextDaySop.negativeList.filter(Boolean) : [];
  const globalNegHtml =
    globalNegList.length > 0
      ? `<div class="mini-callout" style="margin-top:0;border-left:3px solid var(--crimson)">
          <div class="mini-callout-title" style="color:var(--crimson)">🚫 全局「不参与」负面清单</div>
          <div class="cand-neg">${globalNegList.map((x) => `<span class="neg-chip">${esc(String(x))}</span>`).join(' ')}</div>
        </div>`
      : '';

  return `<div class="sop-wrap" id="sec-sop">${timelineHtml}${gridHtml}${anchorOnlyHtml}${candidatesHtml}${globalNegHtml}</div>`;
}

/**
 * 渲染句级证据溯源清单 [1]..[N] / [Sxx]
 */
function renderCitationsFooterBlock(list, refs) {
  if (list.length === 0) return '';
  return `<div class="mini-callout" id="sec-citations" style="margin-top:14px">
    <div class="mini-callout-title">📎 句级证据溯源清单（共 ${list.length} 条 · 文中角标悬停可即时查看）</div>
    <ol class="cite-ledger">${list
      .map((c) => {
        const { ref, sourceId: sid } = c;
        const k = CITATION_KIND_META[String(c.kind || 'catalyst').toLowerCase()] || { label: c.kind || '证据', cls: 'kind-catalyst' };
        const ts = c.availableAt ? String(c.availableAt).replace('T', ' ').slice(0, 19) : '';
        return `<li id="${esc(c.anchor)}">
          <span class="mono strong-cell">[${esc(ref)}${refs.get(ref.toUpperCase()) === c ? '' : ' 未解析'}]</span>
          ${sid ? `<span class="mono muted">[${esc(sid)}${refs.get(sid) === c ? '' : ' 未解析'}]</span>` : ''}
          <span class="cite-kind ${k.cls}">${esc(k.label)}</span>
          <strong>${esc(c.label || '证据')}</strong>
          ${ts ? `<span class="mono muted">(${esc(ts)})</span>` : '<span class="muted-cell">可知时间待核</span>'}
          ${c.spanId ? `<span class="mono muted">${esc(c.spanId)}</span>` : ''}
          ${c.summary ? ` — <span class="muted-cell">${esc(c.summary)}</span>` : ''}
        </li>`;
      })
      .join('')}</ol>
  </div>`;
}

/**
 * 渲染当日确定性数据矛盾与反证专节（统一收口：6规则确定性反证 deterministic_rule + 核心结论正反自审 self_audit + Resulting 小样本防护注记）
 */
function renderContradictionsSection(contradictionAudit, contradictionResponses = [], citationMap = null, sidecar = null) {
  const audit = contradictionAudit && Array.isArray(contradictionAudit.items) ? contradictionAudit : null;
  const items = audit ? audit.items : [];

  // 合并来自顶层入参及 structuredSidecar 中的回应与正反自审条目
  const rawCombined = [];
  const pushRaw = (arr, defaultSource = null) => {
    if (!Array.isArray(arr)) return;
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      rawCombined.push(defaultSource && !r.source ? { ...r, source: defaultSource } : r);
    }
  };
  pushRaw(contradictionResponses);
  pushRaw(sidecar?.contradictionResponses);
  pushRaw(sidecar?.selfAudit, 'self_audit');

  // 拆分为 deterministic_rule（6规则确定性反证回应）与 self_audit（核心结论正反自审）
  const selfAuditItems = [];
  const ruleRawResponses = [];
  const seenSelfAudit = new Set();
  for (const r of rawCombined) {
    const src = String(r.source || '').trim().toLowerCase();
    const isSelfAudit =
      src === 'self_audit' ||
      Boolean(
        r.positiveEvidence ||
          r.bullEvidence ||
          r.supportingEvidence ||
          r.negativeEvidence ||
          r.bearEvidence ||
          r.weakeningEvidence ||
          r.downgradeThreshold
      );
    if (isSelfAudit) {
      const key = `${r.id || ''}::${r.topic || r.conclusion || r.title || ''}`;
      if (!seenSelfAudit.has(key)) {
        seenSelfAudit.add(key);
        selfAuditItems.push({
          id: String(r.id || '').trim(),
          source: 'self_audit',
          conclusion: String(r.conclusion || r.topic || r.title || '核心结论自审').trim(),
          positiveEvidence: String(r.positiveEvidence || r.bullEvidence || r.supportingEvidence || r.forEvidence || '').trim(),
          negativeEvidence: String(r.negativeEvidence || r.bearEvidence || r.weakeningEvidence || r.againstEvidence || r.response || '').trim(),
          downgradeThreshold: String(r.downgradeThreshold || r.actionImpact || r.impact || '').trim(),
        });
      }
    } else {
      ruleRawResponses.push(r);
    }
  }

  const coverage = evaluateContradictionResponseCoverage(audit || { items: [] }, ruleRawResponses);
  const responses = coverage.responses || [];
  const sevBadge = (sev) => {
    const s = String(sev || 'medium').toLowerCase();
    if (s === 'high') return '<span class="verdict-pill v-fail">高危反证</span>';
    if (s === 'low') return '<span class="verdict-pill v-missing">提示</span>';
    return '<span class="verdict-pill v-partial">中危反证</span>';
  };
  const typeLabels = {
    sector_strong_no_stock: '板块强而个股无买点',
    theme_zt_sector_down: '涨停潮与板块背离',
    ambush_without_resonance: '蓄势无板块共振',
    height_breadth_split: '空间高度与广度割裂',
    missing_input_tier_cross: '缺口敏感区间跨档',
    reject_outperforms_core: 'REJECT 池跑赢核心池',
  };

  const matchedRespIdx = new Set();
  const findResponseForItem = (it) => {
    for (let i = 0; i < responses.length; i++) {
      const r = responses[i];
      if (
        (r.id && r.id.toLowerCase() === String(it.id || '').toLowerCase()) ||
        (r.id && r.id.toLowerCase() === String(it.type || '').toLowerCase()) ||
        (r.topic && it.title && (r.topic.includes(it.type) || it.title.includes(r.topic)))
      ) {
        matchedRespIdx.add(i);
        return r;
      }
    }
    return null;
  };

  const rowsHtml = items
    .map((it) => {
      const resp = findResponseForItem(it);
      const isSubstantive = Boolean(resp && resp.response && resp.response.length >= 4 && !/^(无|略|暂无|待核)$/i.test(resp.response));
      const respHtml = isSubstantive
        ? `<div>${formatRichInline(resp.response, citationMap)}</div>${
            resp.actionImpact
              ? `<div style="margin-top:4px;font-size:12px;color:var(--navy)"><strong>纪律影响：</strong>${formatRichInline(resp.actionImpact, citationMap)}</div>`
              : ''
          }`
        : `<div class="contra-unaddressed">⚠ 未回应（high/medium 确定性反证须人工/AI 逐条回应，绝不静默跳过）</div>`;
      return `<tr data-contra-source="deterministic_rule">
        <td style="white-space:nowrap">
          ${sevBadge(it.severity)}
          <div style="margin-top:4px"><span class="source-pill src-rule mono">deterministic_rule</span></div>
          <div style="margin-top:4px;font-size:11.5px;color:var(--muted)" class="mono">${esc(typeLabels[it.type] || it.type)}</div>
        </td>
        <td>
          <div class="strong-cell">${esc(it.title)}</div>
          <div style="margin-top:4px;font-size:12.5px;color:var(--text-2)">${formatRichInline(it.evidence, citationMap)}</div>
          <div style="margin-top:4px;font-size:12px;color:var(--amber)"><strong>纪律提示：</strong>${formatRichInline(it.guidance, citationMap)}</div>
          ${it.smallSampleGuard && it.resultingNote ? `<div class="contra-resulting-inline">🛡 ${esc(it.resultingNote)}</div>` : ''}
        </td>
        <td>${respHtml}</td>
      </tr>`;
    })
    .join('');

  const extraResponses = responses.filter((_, idx) => !matchedRespIdx.has(idx));
  const extraHtml =
    extraResponses.length > 0
      ? `<div class="mini-callout" style="margin-top:12px">
          <div class="mini-callout-title">📝 补充反证与人工回应（${extraResponses.length} 条）</div>
          <ul class="rpt-list" style="margin:0">${extraResponses
            .map(
              (r) =>
                `<li><strong>${esc(r.topic || r.id || '补充反证')}：</strong>${formatRichInline(r.response, citationMap)}${
                  r.actionImpact ? ` <span class="muted">（影响：${formatRichInline(r.actionImpact, citationMap)}）</span>` : ''
                }</li>`
            )
            .join('')}</ul>
        </div>`
      : '';

  const selfAuditHtml =
    selfAuditItems.length > 0
      ? `<div class="self-audit-wrap" data-contra-source="self_audit">
          <div class="mini-callout-title" style="margin-bottom:8px">⚖️ 核心结论正反证据自审（${selfAuditItems.length} 条 · <span class="source-pill src-audit mono">self_audit</span>）</div>
          <div class="self-audit-grid">${selfAuditItems
            .map(
              (sa, idx) => `<div class="self-audit-card">
                <div class="self-audit-head">
                  <span class="mono muted">#${idx + 1}</span>
                  <strong>${formatRichInline(sa.conclusion, citationMap)}</strong>
                  <span class="source-pill src-audit mono">self_audit</span>
                </div>
                <div class="self-audit-cols">
                  <div class="sa-pos">
                    <div class="sa-lbl">✅ 正向支持证据</div>
                    <div>${formatRichInline(sa.positiveEvidence || '详见盘面事实', citationMap)}</div>
                  </div>
                  <div class="sa-neg">
                    <div class="sa-lbl">⚠️ 反向削弱证据</div>
                    <div>${formatRichInline(sa.negativeEvidence || '—', citationMap)}</div>
                  </div>
                </div>
                ${
                  sa.downgradeThreshold
                    ? `<div class="sa-threshold"><strong>📉 降级触发阈值：</strong>${formatRichInline(sa.downgradeThreshold, citationMap)}</div>`
                    : ''
                }
              </div>`
            )
            .join('')}</div>
        </div>`
      : '';

  const bands = [];
  if (audit?.sensitivityBands?.temperature?.summary) {
    bands.push(`<strong>市场温度计：</strong>${esc(audit.sensitivityBands.temperature.summary)}`);
  }
  if (audit?.sensitivityBands?.bottomDiagnostics?.summary) {
    bands.push(`<strong>低温底部诊断：</strong>${esc(audit.sensitivityBands.bottomDiagnostics.summary)}`);
  }
  const bandHtml = bands.length
    ? `<div class="mini-callout" style="margin-top:10px;border-left:3px solid var(--navy)">
        <div class="mini-callout-title">📐 缺口敏感性区间自检</div>
        <div style="font-size:12.5px;color:var(--text-2);display:flex;flex-direction:column;gap:4px">${bands.map((b) => `<div>${b}</div>`).join('')}</div>
      </div>`
    : '';

  const showResultingGuard = Boolean(
    audit?.resultingGuard?.triggered || items.some((it) => it && it.smallSampleGuard)
  );
  const resultingHtml = showResultingGuard
    ? `<div class="gap-box" style="margin-top:12px">
        <div class="gap-title">🛡 Resulting 小样本防护注记（防结果偏误铁律）</div>
        <div style="font-size:12.5px;color:var(--text-2)">${esc(
          audit?.resultingGuard?.note ||
            '当前规则误杀/冻结结算统计样本量 n < 20 或独立交易日 < 5 天，仅作复核线索，严禁据此盲目放宽或修改过滤规则。'
        )}</div>
      </div>`
    : '';

  const subParts = [];
  subParts.push(
    items.length > 0
      ? `确定性规则检出 ${items.length} 条（高危 ${audit.highCount} / 中危 ${audit.mediumCount}）· 已回应 ${coverage.addressedCount}/${coverage.totalRequired}`
      : '零 LLM 6规则确定性扫描 · 当日未检出显著矛盾'
  );
  if (selfAuditItems.length > 0) {
    subParts.push(`核心结论正反自审 ${selfAuditItems.length} 条`);
  }

  return `<section id="sec-contradictions" class="rpt-section">
    <div class="sec-head">
      <h2><span class="sec-bar bar-crimson"></span>当日数据矛盾与反证（确定性规则 × 核心结论自审）</h2>
      <span class="sec-sub">${esc(subParts.join(' · '))}</span>
    </div>
    ${
      items.length > 0
        ? `<div class="tbl-wrap">
            <table class="rpt-table">
              <thead>
                <tr><th style="width:145px">级别 / 来源</th><th>确定性矛盾事实与纪律边界</th><th style="width:36%">AI / 人工正面回应</th></tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>`
        : '<p class="rpt-p muted">✓ 当日纯确定性 6 类矛盾扫描未触发高/中危异常（板块涨幅与核心池对齐、未见链内严重背离与广度割裂）。</p>'
    }
    ${selfAuditHtml}
    ${extraHtml}
    ${bandHtml}
    ${resultingHtml}
  </section>`;
}

/**
 * 构建完整独立的 HTML 文档（支持归档复盘 dailyReview 和未写盘草稿 draft 两种来源）
 */
function buildDailyReportHtml({
  date,
  headline,
  score,
  scoreReason,
  marketState,
  dataSource,
  evidenceCutoff,
  sections, // [{ key, title, content }]
  anchorChecks,
  credibilityEntries,
  nextAnchors,
  gaps,
  pendingOptNote,
  rawMarkdown,
  packet,
  structuredSidecar,
  bottomDiagnostics = null,
  threeChannelScan = null,
  marketTemperature = null,
  contradictionAudit = null,
  contradictionResponses = [],
  ledgerVersion,
  packetsDir = null,
  workspaceId = null,
  isDraft = false,
  embedded = false,
  initialTheme = 'light',
  uiTheme = '',
}) {
  const effectivePacket =
    packet === false
      ? null
      : packet || loadArchivedMarketPacket(date, { packetsDir: packetsDir || undefined, workspaceId: workspaceId || undefined });
  const effectiveSidecar =
    structuredSidecar === null
      ? null
      : structuredSidecar ||
        effectivePacket?.structuredSidecar ||
        loadArchivedReviewSidecar(date, { packetsDir: packetsDir || undefined, workspaceId: workspaceId || undefined });
  const { map: citationMap, entries: citationEntries } = buildCitationIndex(effectiveSidecar?.citations);
  if (Array.isArray(effectiveSidecar?.unresolvedCitations)) {
    citationMap.checked = true;
    for (const c of effectiveSidecar.unresolvedCitations) {
      if (c?.ref != null) citationMap.set(String(c.ref).trim().toUpperCase(), null);
    }
  }
  const effectiveContradictionAudit =
    contradictionAudit ||
    effectivePacket?.contradictionAudit ||
    (effectivePacket ? runContradictionAudit({ packet: effectivePacket, asOfDate: date }) : null);
  const fallbackKpis = !effectivePacket ? extractFallbackKpis(rawMarkdown || '') : null;

  // 1. 组装 KPI 4 卡片
  const twoMarketAmt = effectivePacket?.marketSummary?.twoMarketAmtYi != null
    ? fmtYi(effectivePacket.marketSummary.twoMarketAmtYi)
    : fallbackKpis?.twoMarketAmtStr || '—';
  const volDeltaStr =
    effectivePacket?.marketSummary?.volDeltaYi != null
      ? `较前日 ${effectivePacket.marketSummary.volDeltaYi > 0 ? '放量 +' : '缩量 '}${effectivePacket.marketSummary.volDeltaYi} 亿 (${fmtPct(effectivePacket.marketSummary.volDeltaPct)})`
      : fallbackKpis?.volSub || '—';
  const volDeltaCls = pctClass(effectivePacket?.marketSummary?.volDeltaYi);

  const breadth = effectivePacket?.marketSummary?.breadth;
  const hasBreadth = hasCompleteBreadth(breadth);
  const redRate = hasBreadth ? breadth.redRatePct : fallbackKpis?.redRatePct ?? null;
  const upCnt = hasBreadth ? breadth.up : fallbackKpis?.up ?? null;
  const downCnt = hasBreadth ? breadth.down : fallbackKpis?.down ?? null;
  const flatCnt = hasBreadth ? breadth.flat : null;
  const totalBreadth = (upCnt || 0) + (downCnt || 0) + (flatCnt || 0);
  const upWidth = totalBreadth > 0 ? Math.round(((upCnt || 0) / totalBreadth) * 100) : redRate ?? 50;
  const downWidth = totalBreadth > 0 ? Math.round(((downCnt || 0) / totalBreadth) * 100) : 100 - upWidth;

  const lp = effectivePacket?.limitPools;
  const ztCnt = lp?.ok ? lp.ztCount : fallbackKpis?.ztCount;
  const dtCnt = lp?.ok ? lp.dtCount : fallbackKpis?.dtCount;
  const zbCnt = lp?.ok ? lp.zbCount : fallbackKpis?.zbCount;
  const sealRate = lp?.ok ? lp.sealRatePct : fallbackKpis?.sealRatePct;
  const maxBoard = lp?.ok ? lp.maxBoard : fallbackKpis?.maxBoard;
  const lianbanCnt = lp?.ok ? lp.lianbanCount : null;

  // 2. 市场状态三联卡（兼容全角 ＝、全角冒号与多行续接）
  const fullMarketState = extractFullMarketState(marketState, rawMarkdown);
  const stateCards = parseMarketStateCards(fullMarketState);

  // 2.5 顶部 2×2「四个决策坐标」（五信号可读性收敛，绝不改动既有 T 与 computePositionV2 公式）
  const decisionCoords = resolveDecisionCoords({
    score,
    headline,
    stateCards,
    rawMarkdown,
    packet: effectivePacket,
    structuredSidecar: effectiveSidecar,
    bottomDiagnostics,
    threeChannelScan,
    marketTemperature,
    contradictionAudit: effectiveContradictionAudit,
  });
  const decisionCoordsHtml = renderDecisionCoordsSection(decisionCoords, citationMap);

  // 2.6 三张原生零外链 SVG 结构演化图（无数据时自动隐藏不留空白框）
  const evolutionHtml = renderEvolutionChartsSection(effectiveSidecar, effectivePacket, citationMap);
  const priceInHtml = renderPriceInMatrixBlock(
    effectiveSidecar?.priceInMatrix || effectivePacket?.reviewRoleSummary?.priceInMatrix,
    effectiveSidecar?.extremeGapVerdict || effectiveSidecar?.priceInVerdict || '',
    citationMap
  );
  const focusDuelsHtml = renderFocusDuelsBlock(effectiveSidecar?.focusDuels, citationMap);
  const samplesHtml = renderIntradaySamplesSection(effectiveSidecar?.intradaySamples, citationMap);
  const nextDaySopHtml = renderNextDaySopBlock(effectiveSidecar?.nextDaySop, citationMap);
  const citationsFooterHtml = renderCitationsFooterBlock(citationEntries, citationMap);

  // 3. 分节定位与差异化可视化渲染
  const safeSections = Array.isArray(sections) ? sections : [];
  const findSec = (re) => safeSections.find((s) => s && re.test(s.title));
  const renderedTitles = new Set();

  const macroSec = findSec(/宏观|隔夜美股/);
  const factsSec = findSec(/指数与盘面|盘面事实/);
  const intraSec = findSec(/日内结构/);
  const dualSec = findSec(/主跌段拆分|双线拆分|双线标的池/);
  const anchorSec = findSec(/跟踪锚|衔接核对/);
  const credSec = findSec(/卡片可信度/);
  const failSec = findSec(/方法论失效|应用错误/);
  const behavSec = findSec(/行为金融/);
  const scoreSec = findSec(/评分与下一交易日|大盘整体评分|复盘总结/);

  [macroSec, factsSec, intraSec, dualSec, anchorSec, credSec, failSec, behavSec, scoreSec]
    .filter(Boolean)
    .forEach((s) => renderedTitles.add(s.title));

  // 未命中的附加历史小节（如早期的【模块 A】【模块 B】【勘误】【板块集群穷举】【选股】）原样保留渲染
  const extraSections = safeSections.filter((s) => s && !renderedTitles.has(s.title) && !/前置检查/.test(s.title));

  // 方法论失效 vs 应用错误双卡拆解
  let failHtml = '';
  if (failSec) {
    const mf = failSec.content.match(/方法论失效\*{0,2}[：:]\s*([^\n]+)/);
    const ae = failSec.content.match(/应用错误\*{0,2}[：:]\s*([^\n]+)/);
    if (mf || ae) {
      failHtml = `<div class="dual-grid">
        <div class="dual-col dual-crimson">
          <div class="dual-head">🔍 方法论失效评估</div>
          <div class="dual-body">${formatRichInline(mf ? mf[1] : '无', citationMap)}</div>
        </div>
        <div class="dual-col dual-navy">
          <div class="dual-head">🧭 应用错误与口径校正</div>
          <div class="dual-body">${formatRichInline(ae ? ae[1] : '无新增', citationMap)}</div>
        </div>
      </div>`;
    } else {
      failHtml = renderCleanMarkdown(failSec.content, citationMap);
    }
  }

  // 次日跟踪锚编号卡片清单
  const nextAnchorsList = Array.isArray(nextAnchors)
    ? nextAnchors
    : String(nextAnchors || '')
        .split(/(?=[①②③④⑤⑥⑦⑧⑨⑩])|\r?\n/)
        .map((s) => s.replace(/[；;]\s*$/, '').trim())
        .filter(Boolean);

  const gapsList = Array.isArray(gaps)
    ? gaps
    : String(gaps || '')
        .split(/(?=[①②③④⑤⑥⑦⑧⑨⑩⑪⑫])|(?<=。)\s*/)
        .map((s) => s.trim())
        .filter(Boolean);

  // 评分加扣分说明
  const scoreNoteText =
    scoreReason ||
    (scoreSec?.content.match(/盘面评分[^。]*。\s*([^\n]+)/)?.[1] ||
      scoreSec?.content.match(/评分[^\n]*\n([\s\S]+)/)?.[1]?.split('\n')[0] ||
      '');

  const docTitle = `${date} A股每日复盘研报 · ${headline}`;
  const validUiTheme = normalizeUiTheme(uiTheme);
  const resolvedBaseTheme = validUiTheme
    ? UI_THEME_META[validUiTheme].baseTheme
    : initialTheme === 'dark'
    ? 'dark'
    : 'light';

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${resolvedBaseTheme}"${validUiTheme ? ` data-ui-theme="${validUiTheme}"` : ''}>
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(docTitle)}</title>
<style>
  :root {
    --bg: #f6f4ee;
    --surface: #ffffff;
    --surface-soft: #f1efe7;
    --text: #15202b;
    --text-2: #3b4a5a;
    --muted: #667587;
    --border: #e4e0d5;
    --border-strong: #cfc9ba;
    --navy: #14365d;
    --navy-soft: #eaf1f9;
    --teal: #0f766e;
    --teal-soft: #e4f5f2;
    --amber: #b45309;
    --amber-soft: #fef3c7;
    --crimson: #c81e1e;
    --crimson-soft: #fee2e2;
    --emerald: #15803d;
    --emerald-soft: #dcfce7;
    --up: #d92d20;
    --down: #15803d;
    --shadow: 0 2px 10px rgba(20, 38, 60, 0.05);
    --radius: 12px;
    --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
    --font-serif: "Songti SC", "Noto Serif SC", Georgia, serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-theme="dark"] {
    --bg: #0c1118;
    --surface: #131b26;
    --surface-soft: #1a2433;
    --text: #e7eef6;
    --text-2: #b8c6d8;
    --muted: #7f91a8;
    --border: #243144;
    --border-strong: #354761;
    --navy: #78b3f5;
    --navy-soft: rgba(59, 130, 246, 0.14);
    --teal: #2dd4bf;
    --teal-soft: rgba(45, 212, 191, 0.14);
    --amber: #f59e0b;
    --amber-soft: rgba(245, 158, 11, 0.14);
    --crimson: #f87171;
    --crimson-soft: rgba(248, 113, 113, 0.15);
    --emerald: #4ade80;
    --emerald-soft: rgba(74, 222, 128, 0.14);
    --up: #f87171;
    --down: #4ade80;
    --shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
  }
  [data-ui-theme="paper_light"] {
    --bg: #f6f5f0;
    --surface: #ffffff;
    --surface-soft: #eeece4;
    --border: #e2dfd5;
    --border-strong: #cfc9ba;
  }
  [data-ui-theme="tv_light"] {
    --bg: #ffffff;
    --surface: #f8fafc;
    --surface-soft: #f1f5f9;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
  }
  [data-ui-theme="tv_dark"] {
    --bg: #131722;
    --surface: #1e222d;
    --surface-soft: #2a2e39;
    --border: #2a2e39;
    --border-strong: #363c4e;
  }
  [data-ui-theme="midnight_dark"] {
    --bg: #0d121a;
    --surface: #131b26;
    --surface-soft: #1a2433;
    --border: #243144;
    --border-strong: #354761;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: 14.5px;
    line-height: 1.72;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .up { color: var(--up); }
  .down { color: var(--down); }
  .flat, .muted { color: var(--muted); }
  .amber-txt { color: var(--amber); }

  /* Sticky Utility Bar */
  .util-bar {
    position: sticky; top: 0; z-index: 50;
    background: color-mix(in srgb, var(--surface) 92%, transparent);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    padding: 9px 20px;
    display: ${embedded ? 'flex' : 'flex'};
    align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .util-nav { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .util-brand { font-weight: 800; font-size: 13px; color: var(--navy); margin-right: 6px; letter-spacing: 0.02em; }
  .nav-pill {
    font-size: 12px; color: var(--text-2); text-decoration: none;
    padding: 3px 9px; border-radius: 99px; border: 1px solid transparent;
  }
  .nav-pill:hover { background: var(--surface-soft); border-color: var(--border); color: var(--text); }
  .util-actions { display: flex; gap: 6px; }
  .u-btn {
    border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
    border-radius: 7px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .u-btn:hover { background: var(--surface-soft); }
  .u-btn-primary { background: var(--navy); color: #fff; border-color: var(--navy); }
  [data-theme="dark"] .u-btn-primary { background: #2563eb; border-color: #2563eb; }

  /* Main Container */
  .page { max-width: 1080px; margin: 0 auto; padding: ${embedded ? '18px 20px 44px' : '26px 22px 64px'}; }

  /* Hero Masthead */
  .hero {
    background: var(--surface);
    border: 1px solid var(--border);
    border-top: 4px solid var(--navy);
    border-radius: var(--radius);
    padding: 24px 26px 22px;
    box-shadow: var(--shadow);
    margin-bottom: 18px;
  }
  .hero-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; flex-wrap: wrap; }
  .hero-main { flex: 1; min-width: 280px; }
  .hero-kicker { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .k-badge {
    font-size: 11.5px; font-weight: 700; padding: 2px 8px; border-radius: 5px;
    background: var(--navy-soft); color: var(--navy);
  }
  .k-date { background: var(--amber-soft); color: var(--amber); }
  .k-draft { background: var(--crimson-soft); color: var(--crimson); }
  .k-muted { background: var(--surface-soft); color: var(--muted); font-weight: 600; }
  .hero h1 {
    margin: 0 0 10px; font-size: 22px; line-height: 1.38; font-weight: 800; color: var(--text);
    letter-spacing: -0.01em;
  }
  .hero-source { font-size: 12px; color: var(--muted); line-height: 1.55; }

  .score-gauge { display: flex; flex-direction: column; align-items: center; flex-shrink: 0; }
  .gauge-num { font-size: 23px; font-weight: 800; font-family: var(--font-mono); }
  .gauge-sub { font-size: 10.5px; font-weight: 600; }
  .gauge-tag { margin-top: 4px; font-size: 11.5px; font-weight: 700; padding: 2px 10px; border-radius: 99px; border: 1px solid; }

  .state-trio {
    display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px;
    margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border);
  }
  .state-card {
    padding: 10px 13px; border-radius: 9px; background: var(--surface-soft);
    border-left: 3.5px solid var(--navy); font-size: 13px; line-height: 1.55;
  }
  .state-card.tone-amber { border-left-color: var(--amber); }
  .state-card.tone-teal { border-left-color: var(--teal); }
  .state-card.tone-crimson { border-left-color: var(--crimson); }
  .state-label { font-size: 11.5px; font-weight: 800; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 3px; }

  /* 2×2 Decision Coordinates Cockpit */
  .coords-section { margin-bottom: 18px; }
  .coords-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .coord-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 14px 16px; box-shadow: var(--shadow); display: flex; flex-direction: column; gap: 9px;
    border-top: 3px solid var(--navy);
  }
  .coord-temp { border-top-color: var(--crimson); }
  .coord-node { border-top-color: var(--amber); }
  .coord-conflict { border-top-color: var(--navy); }
  .coord-boundary { border-top-color: var(--teal); }
  .coord-head { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .coord-idx {
    font-size: 10.5px; font-weight: 800; padding: 1px 6px; border-radius: 5px;
    background: var(--navy-soft); color: var(--navy);
  }
  .coord-title { font-size: 13.5px; font-weight: 800; color: var(--text); }
  .coord-tag { margin-left: auto; font-size: 11px; color: var(--muted); }
  .dial-row { display: flex; align-items: stretch; gap: 12px; }
  .dial-box { flex: 1; min-width: 0; }
  .dial-divider { width: 1px; background: var(--border); flex-shrink: 0; }
  .dial-lbl { font-size: 11.5px; color: var(--muted); font-weight: 600; }
  .dial-val { font-size: 23px; font-weight: 800; line-height: 1.25; margin-top: 2px; }
  .dial-denom { font-size: 12px; font-weight: 600; color: var(--muted); margin-left: 2px; }
  .dial-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .soil-badge {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    padding: 6px 10px; border-radius: 8px; font-size: 12px; line-height: 1.45;
  }
  .soil-warn { background: var(--amber-soft); color: var(--amber); border: 1px solid color-mix(in srgb, var(--amber) 35%, transparent); }
  .soil-ready { background: var(--teal-soft); color: var(--teal); border: 1px solid color-mix(in srgb, var(--teal) 35%, transparent); }
  .soil-muted { background: var(--surface-soft); color: var(--muted); border: 1px dashed var(--border-strong); }
  .soil-tier-pill {
    font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 99px;
    background: var(--surface); border: 1px solid currentColor;
  }
  .node-stage-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .node-pill { font-size: 14px; font-weight: 800; padding: 3px 11px; border-radius: 7px; }
  .node-cold { background: var(--crimson-soft); color: var(--crimson); }
  .node-mid { background: var(--amber-soft); color: var(--amber); }
  .node-hot { background: var(--emerald-soft); color: var(--emerald); }
  .coord-kv-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .coord-kv { background: var(--surface-soft); border-radius: 7px; padding: 6px 9px; display: flex; flex-direction: column; gap: 2px; }
  .coord-k { font-size: 11px; color: var(--muted); font-weight: 600; }
  .coord-v { font-size: 13px; font-weight: 800; color: var(--text); }
  .coord-note { font-size: 12px; color: var(--text-2); line-height: 1.5; }
  .coord-focus { font-size: 13px; color: var(--text-2); line-height: 1.6; }
  .ch-pill-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .ch-pill {
    display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 99px;
    font-size: 11.5px; font-weight: 700;
  }
  .ch-main { background: var(--crimson-soft); color: var(--crimson); }
  .ch-div { background: var(--amber-soft); color: var(--amber); }
  .ch-col { background: #7f1d1d; color: #fff; }
  .ch-weak { background: var(--navy-soft); color: var(--navy); }
  .ch-muted { background: var(--surface-soft); color: var(--muted); }
  .exp-chips { display: flex; gap: 6px; flex-wrap: wrap; }
  .exp-chip {
    display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 7px;
    font-size: 12px; border: 1px solid var(--border); background: var(--surface-soft);
  }
  .exp-defensive { background: var(--amber-soft); border-color: color-mix(in srgb, var(--amber) 35%, transparent); color: var(--amber); }
  .exp-confirm { background: var(--teal-soft); border-color: color-mix(in srgb, var(--teal) 35%, transparent); color: var(--teal); }
  .track-lines { display: flex; flex-direction: column; gap: 5px; font-size: 12.5px; color: var(--text-2); line-height: 1.55; }
  .track-item { display: flex; align-items: baseline; gap: 6px; }
  .track-badge {
    display: inline-block; flex-shrink: 0; font-size: 10.5px; font-weight: 800; padding: 1px 6px;
    border-radius: 4px; white-space: nowrap;
  }
  .track-hold { background: var(--navy-soft); color: var(--navy); }
  .track-new { background: var(--teal-soft); color: var(--teal); }

  /* Native Zero-CDN Evolution SVG Cards */
  .evo-stack { display: flex; flex-direction: column; gap: 14px; }
  .evo-card {
    border: 1px solid var(--border); border-radius: 10px; padding: 13px 15px;
    background: color-mix(in srgb, var(--surface-soft) 30%, var(--surface));
  }
  .evo-card-head { margin-bottom: 10px; }
  .evo-kicker {
    display: inline-block; font-size: 11px; font-weight: 700; color: var(--navy);
    background: var(--navy-soft); padding: 1px 7px; border-radius: 5px; margin-bottom: 4px;
  }
  .evo-opinion-title { margin: 2px 0 0; font-size: 15px; font-weight: 800; color: var(--text); line-height: 1.4; }
  .evo-svg-wrap { width: 100%; overflow-x: auto; }
  .evo-svg { width: 100%; height: auto; min-width: 680px; display: block; }

  /* Focus Duels PK Cards */
  .duel-wrap { margin-top: 14px; }
  .duel-stack { display: flex; flex-direction: column; gap: 12px; }
  .duel-card { border: 1px solid var(--border); border-radius: 10px; overflow: hidden; background: var(--surface); }
  .duel-title {
    padding: 9px 13px; background: var(--surface-soft); border-bottom: 1px solid var(--border);
    font-size: 13.5px; font-weight: 800; display: flex; align-items: center; gap: 8px;
  }
  .duel-num { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--navy); color: #fff; }
  .duel-grid { display: grid; grid-template-columns: 1fr 38px 1fr; gap: 0; align-items: stretch; }
  .duel-side { padding: 11px 13px; font-size: 13px; color: var(--text-2); }
  .duel-left { border-right: 1px dashed var(--border); }
  .duel-vs {
    display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 900;
    color: var(--amber); background: color-mix(in srgb, var(--amber-soft) 45%, var(--surface));
    border-right: 1px dashed var(--border);
  }
  .duel-side-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; color: var(--text); }
  .duel-list { margin: 0; padding-left: 17px; display: flex; flex-direction: column; gap: 4px; }
  .duel-verdict-bar {
    padding: 9px 13px; background: color-mix(in srgb, var(--navy-soft) 55%, var(--surface));
    border-top: 1px solid var(--border); font-size: 12.5px; color: var(--text); display: flex; flex-direction: column; gap: 3px;
  }
  .duel-reeval { font-size: 12px; color: var(--text-2); }

  /* Price-in Matrix Pills */
  .pricein-wrap { margin-top: 14px; }
  .tier-pill, .pin-pill {
    display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 5px;
    font-size: 11.5px; font-weight: 700; white-space: nowrap;
  }
  .tier-a { background: var(--teal-soft); color: var(--teal); }
  .tier-b { background: var(--navy-soft); color: var(--navy); }
  .tier-c { background: var(--amber-soft); color: var(--amber); }
  .tier-u { background: var(--surface-soft); color: var(--muted); }
  .pin-l { background: var(--emerald-soft); color: var(--emerald); }
  .pin-m { background: var(--teal-soft); color: var(--teal); }
  .pin-mh { background: var(--amber-soft); color: var(--amber); }
  .pin-h { background: var(--crimson-soft); color: var(--crimson); }
  .pin-u { background: var(--surface-soft); color: var(--muted); }

  /* Intraday Samples & Best No-Trade */
  .sample-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .sample-col { display: flex; flex-direction: column; gap: 9px; }
  .sample-col-head { font-size: 12.5px; font-weight: 800; padding: 5px 10px; border-radius: 7px; }
  .sample-exec-head { background: var(--teal-soft); color: var(--teal); }
  .sample-notrade-head { background: var(--crimson-soft); color: var(--crimson); }
  .sample-card {
    border: 1px solid var(--border); border-radius: 9px; padding: 11px 13px; background: var(--surface);
    display: flex; flex-direction: column; gap: 5px; font-size: 12.5px; color: var(--text-2);
  }
  .sample-exec { border-left: 3.5px solid var(--teal); }
  .sample-notrade { border-left: 3.5px solid var(--crimson); background: color-mix(in srgb, var(--crimson-soft) 18%, var(--surface)); }
  .sample-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--text); }
  .time-pill {
    font-size: 11px; font-weight: 800; padding: 1px 6px; border-radius: 4px;
    background: var(--navy); color: #fff;
  }
  .time-pill-warn { background: var(--crimson); }
  .nohindsight-pill {
    margin-left: auto; font-size: 10.5px; font-weight: 700; padding: 1px 6px; border-radius: 99px;
    background: var(--emerald-soft); color: var(--emerald);
  }
  .sample-t1-box {
    padding: 5px 8px; border-radius: 6px; background: var(--amber-soft); color: var(--amber); font-size: 12px;
  }

  /* Section X SOP, Anchor Isolation & Candidates */
  .sop-wrap { margin-top: 16px; display: flex; flex-direction: column; gap: 14px; }
  .sop-timeline { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
  .sop-step {
    border: 1px solid var(--border); border-top: 3px solid var(--navy); border-radius: 9px;
    padding: 10px 12px; background: var(--surface-soft);
  }
  .sop-win { font-size: 11.5px; font-weight: 800; color: var(--navy); margin-bottom: 3px; }
  .sop-title { font-size: 13px; font-weight: 700; color: var(--text); margin-bottom: 5px; }
  .sop-checks { margin: 0; padding-left: 16px; font-size: 12px; color: var(--text-2); display: flex; flex-direction: column; gap: 3px; }
  .anchor-only-box {
    border: 1.5px solid var(--crimson); border-radius: 10px; padding: 12px 14px;
    background: color-mix(in srgb, var(--crimson-soft) 35%, var(--surface));
  }
  .anchor-only-head { font-size: 13px; font-weight: 800; color: var(--crimson); margin-bottom: 9px; }
  .anchor-only-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(270px, 1fr)); gap: 9px; }
  .anchor-only-item {
    border: 1px solid color-mix(in srgb, var(--crimson) 32%, var(--border)); border-radius: 8px;
    padding: 9px 11px; background: var(--surface);
  }
  .anchor-only-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
  .anchor-warn-pill {
    font-size: 10.5px; font-weight: 800; padding: 1px 7px; border-radius: 99px;
    background: var(--crimson); color: #fff; margin-left: auto;
  }
  .anchor-only-reason { font-size: 12px; color: var(--text-2); line-height: 1.5; }
  .cand-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .cand-card {
    border: 1px solid var(--border); border-left: 3.5px solid var(--teal); border-radius: 9px;
    padding: 11px 13px; background: var(--surface); display: flex; flex-direction: column; gap: 5px;
    font-size: 12.5px; color: var(--text-2);
  }
  .cand-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--text); }
  .cand-rank { font-size: 11px; font-weight: 800; padding: 1px 6px; border-radius: 4px; background: var(--teal); color: #fff; }
  .cand-lock { padding: 4px 8px; border-radius: 6px; background: var(--navy-soft); color: var(--navy); font-size: 12px; }
  .cand-neg { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 12px; }
  .neg-chip {
    display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 700;
    background: var(--crimson-soft); color: var(--crimson);
  }
  .cand-dual {
    margin-top: 2px; padding-top: 6px; border-top: 1px dashed var(--border);
    display: flex; flex-direction: column; gap: 4px; font-size: 12px;
  }

  /* Unified Contradictions: deterministic_rule + self_audit */
  .source-pill {
    display: inline-block; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px;
  }
  .src-rule { background: var(--navy-soft); color: var(--navy); }
  .src-audit { background: var(--teal-soft); color: var(--teal); }
  .self-audit-wrap { margin-top: 14px; }
  .self-audit-grid { display: flex; flex-direction: column; gap: 9px; }
  .self-audit-card {
    border: 1px solid var(--border); border-left: 3.5px solid var(--teal); border-radius: 9px;
    padding: 10px 13px; background: color-mix(in srgb, var(--surface-soft) 40%, var(--surface));
  }
  .self-audit-head { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-bottom: 7px; font-size: 13px; }
  .self-audit-head .source-pill { margin-left: auto; }
  .self-audit-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; font-size: 12.5px; color: var(--text-2); }
  .sa-pos, .sa-neg { padding: 7px 9px; border-radius: 7px; background: var(--surface); border: 1px solid var(--border); }
  .sa-pos { border-top: 2px solid var(--emerald); }
  .sa-neg { border-top: 2px solid var(--amber); }
  .sa-lbl { font-size: 11px; font-weight: 800; color: var(--muted); margin-bottom: 3px; }
  .sa-threshold { margin-top: 7px; font-size: 12px; color: var(--crimson); }

  /* Sentence-level [1]..[N] / [Sxx] Evidence Hover Tooltips (100% Pure CSS + Inline JS, Zero CDN) */
  .cite-wrap { position: relative; display: inline-block; cursor: help; outline: none; }
  .cite-badge {
    font-family: var(--font-mono); font-size: 10.5px; font-weight: 800; color: var(--navy);
    background: var(--navy-soft); padding: 0 4px; border-radius: 4px; margin: 0 1px;
    border: 1px solid color-mix(in srgb, var(--navy) 25%, transparent);
    transition: background 0.15s ease;
  }
  .cite-badge-src { color: var(--teal); background: var(--teal-soft); border-color: color-mix(in srgb, var(--teal) 28%, transparent); }
  .cite-wrap:hover .cite-badge, .cite-wrap:focus .cite-badge, .cite-wrap.cite-open .cite-badge {
    background: var(--navy); color: #fff;
  }
  .cite-pop {
    display: none; position: absolute; left: 50%; bottom: calc(100% + 7px); transform: translateX(-50%);
    z-index: 80; width: 290px; max-width: 82vw; padding: 9px 11px; border-radius: 9px;
    background: var(--surface); color: var(--text); border: 1px solid var(--border-strong);
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.18); font-size: 12px; line-height: 1.5; text-align: left;
    font-weight: 400; white-space: normal;
  }
  .cite-wrap:hover .cite-pop, .cite-wrap:focus .cite-pop, .cite-wrap:focus-within .cite-pop, .cite-wrap.cite-open .cite-pop {
    display: flex; flex-direction: column; gap: 4px;
  }
  .cite-pop-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
  .cite-kind { font-size: 10px; font-weight: 800; padding: 1px 6px; border-radius: 4px; }
  .kind-ann { background: var(--crimson-soft); color: var(--crimson); }
  .kind-zsxq { background: var(--amber-soft); color: var(--amber); }
  .kind-kline { background: var(--navy-soft); color: var(--navy); }
  .kind-cog { background: var(--teal-soft); color: var(--teal); }
  .kind-catalyst, .kind-news { background: var(--surface-soft); color: var(--text-2); }
  .cite-pop-meta { font-size: 10.5px; color: var(--muted); }
  .cite-pop-label { font-weight: 700; color: var(--text); }
  .cite-pop-summary { font-size: 11.5px; color: var(--text-2); }
  .cite-pop-path { font-size: 10.5px; color: var(--muted); word-break: break-all; }
  .cite-ledger { margin: 0; padding-left: 18px; font-size: 12px; color: var(--text-2); display: flex; flex-direction: column; gap: 5px; }

  /* KPI Strip */
  .kpi-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 18px; }
  .kpi-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 14px 16px; box-shadow: var(--shadow);
  }
  .kpi-lbl { font-size: 12px; color: var(--muted); font-weight: 600; }
  .kpi-val { font-size: 23px; font-weight: 800; margin: 3px 0 4px; line-height: 1.2; letter-spacing: -0.02em; }
  .kpi-sub { font-size: 12px; color: var(--text-2); }
  .breadth-bar {
    display: flex; height: 6px; border-radius: 99px; overflow: hidden;
    background: var(--surface-soft); margin: 6px 0 4px;
  }
  .bb-up { background: var(--up); }
  .bb-flat { background: #94a3b8; }
  .bb-down { background: var(--down); }

  /* Sections */
  .rpt-section {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 20px 22px; margin-bottom: 16px; box-shadow: var(--shadow);
    break-inside: avoid-page;
  }
  .sec-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid var(--border);
  }
  .sec-head h2 { margin: 0; font-size: 16px; font-weight: 800; display: flex; align-items: center; gap: 9px; color: var(--text); }
  .sec-bar { width: 4px; height: 17px; border-radius: 3px; background: var(--navy); display: inline-block; }
  .bar-amber { background: var(--amber); }
  .bar-teal { background: var(--teal); }
  .bar-crimson { background: var(--crimson); }
  .sec-sub { font-size: 12px; color: var(--muted); }

  /* Index 1m Sparkline Cards */
  .idx-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(225px, 1fr)); gap: 11px; }
  .idx-card {
    border: 1px solid var(--border); border-radius: 10px; padding: 11px 13px;
    background: color-mix(in srgb, var(--surface-soft) 40%, var(--surface));
  }
  .idx-top { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 6px; }
  .idx-name { font-weight: 700; font-size: 13.5px; }
  .idx-code { font-size: 11px; color: var(--muted); }
  .idx-quote { text-align: right; line-height: 1.25; }
  .idx-close { font-weight: 800; font-size: 14px; }
  .idx-pct { font-weight: 700; font-size: 12.5px; }
  .spark-svg { width: 100%; height: 64px; display: block; color: var(--muted); }
  .spark-mini { width: 110px; height: 28px; }
  .svg-empty { height: 50px; display: flex; align-items: center; justify-content: center; font-size: 11.5px; color: var(--muted); }
  .idx-meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); margin-top: 6px; }
  .idx-foot { display: flex; justify-content: space-between; align-items: center; gap: 4px; margin-top: 5px; flex-wrap: wrap; }
  .pulse-tag { font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 4px; }
  .pulse-up { background: var(--crimson-soft); color: var(--up); }
  .pos-tag { font-size: 10.5px; color: var(--muted); margin-left: auto; }

  /* US Strip */
  .us-strip {
    margin-top: 14px; padding: 10px 13px; border-radius: 9px;
    background: var(--surface-soft); border: 1px solid var(--border);
  }
  .us-label { font-size: 11.5px; font-weight: 700; color: var(--muted); margin-bottom: 7px; }
  .us-items { display: flex; gap: 7px; flex-wrap: wrap; }
  .us-pill {
    font-size: 12px; padding: 3px 9px; border-radius: 6px;
    background: var(--surface); border: 1px solid var(--border);
  }

  /* Sentiment & Clusters */
  .sent-grid { display: grid; grid-template-columns: 1fr 1.15fr; gap: 14px; }
  .sub-panel { border: 1px solid var(--border); border-radius: 10px; padding: 13px 15px; background: color-mix(in srgb, var(--surface-soft) 30%, var(--surface)); }
  .sub-panel-title { font-size: 13px; font-weight: 800; color: var(--navy); margin-bottom: 10px; }

  .ladder-row { display: flex; gap: 10px; align-items: flex-start; padding: 7px 0; border-bottom: 1px dashed var(--border); }
  .ladder-row:last-child { border-bottom: none; }
  .ladder-badge {
    min-width: 66px; text-align: center; font-size: 12px; font-weight: 800;
    padding: 3px 7px; border-radius: 6px; background: var(--crimson-soft); color: var(--up); flex-shrink: 0;
  }
  .ladder-badge span { font-weight: 600; opacity: 0.85; }
  .ladder-badge.gap { background: var(--amber-soft); color: var(--amber); }
  .ladder-stocks { display: flex; gap: 6px; flex-wrap: wrap; }
  .stock-pill {
    font-size: 12px; padding: 3px 8px; border-radius: 6px;
    background: var(--surface); border: 1px solid var(--border); display: inline-flex; gap: 5px; align-items: baseline;
  }
  .sp-meta { font-size: 11px; color: var(--muted); }
  .gap-text { font-size: 12px; color: var(--amber); font-weight: 600; }
  .alert-strip {
    margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--border);
    font-size: 12px; display: flex; flex-direction: column; gap: 4px; color: var(--text-2);
  }

  /* Cluster Horizontal Bars */
  .cluster-bars { display: flex; flex-direction: column; gap: 7px; }
  .cbar-row {
    display: grid; grid-template-columns: 118px 1fr 44px minmax(110px, 0.9fr);
    gap: 8px; align-items: center; font-size: 12px;
  }
  .cbar-label { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-width: 0; }
  .cbar-name { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .cbar-max { font-size: 10.5px; color: var(--amber); background: var(--amber-soft); padding: 0 5px; border-radius: 4px; font-weight: 700; flex-shrink: 0; }
  .cbar-track { height: 9px; background: var(--surface-soft); border-radius: 99px; overflow: hidden; }
  .cbar-fill { height: 100%; border-radius: 99px; background: linear-gradient(90deg, var(--navy) 0%, var(--teal) 100%); }
  .cbar-val { font-weight: 700; text-align: right; color: var(--text); }
  .cbar-samples { font-size: 11.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Timeline 4 Stages */
  .timeline-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .stage-card {
    border: 1px solid var(--border); border-left: 4px solid var(--navy);
    border-radius: 9px; padding: 12px 14px; background: var(--surface);
  }
  .stage-amber { border-left-color: var(--amber); }
  .stage-crimson { border-left-color: var(--crimson); }
  .stage-teal { border-left-color: var(--teal); }
  .stage-head { display: flex; align-items: center; gap: 7px; margin-bottom: 6px; }
  .stage-num {
    width: 20px; height: 20px; border-radius: 50%; background: var(--navy-soft); color: var(--navy);
    font-size: 11.5px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center;
  }
  .stage-title { font-weight: 800; font-size: 13.5px; }
  .stage-time { margin-left: auto; font-size: 11px; color: var(--muted); }
  .stage-body { font-size: 13.5px; color: var(--text-2); line-height: 1.7; }

  .mini-callout {
    margin-top: 12px; padding: 12px 14px; border-radius: 9px;
    background: var(--surface-soft); border: 1px solid var(--border);
  }
  .mini-callout-title { font-size: 12px; font-weight: 800; color: var(--navy); margin-bottom: 8px; }
  .chip-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 6px; }
  .kv-pill { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 5px 9px; font-size: 12.5px; }
  .stock-note-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 7px; }
  .stock-note-item { background: var(--surface); border: 1px solid var(--border); border-radius: 7px; padding: 7px 10px; font-size: 12.5px; line-height: 1.55; }

  /* Dual Line & Behavioral Grids */
  .dual-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .dual-col { border: 1px solid var(--border); border-top: 3.5px solid var(--navy); border-radius: 9px; padding: 13px 15px; background: var(--surface-soft); }
  .dual-amber { border-top-color: var(--amber); }
  .dual-crimson { border-top-color: var(--crimson); }
  .dual-head { font-weight: 800; font-size: 13.5px; margin-bottom: 7px; color: var(--text); }
  .dual-body { font-size: 13.5px; color: var(--text-2); line-height: 1.72; }

  .behav-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .behav-card { border: 1px solid var(--border); border-radius: 9px; padding: 11px 14px; background: color-mix(in srgb, var(--surface-soft) 50%, var(--surface)); }
  .behav-title { font-weight: 800; font-size: 13px; color: var(--navy); margin-bottom: 4px; }
  .behav-body { font-size: 13px; color: var(--text-2); line-height: 1.65; }

  /* Tables */
  .tbl-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 9px; }
  .rpt-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .rpt-table th {
    text-align: left; font-size: 11.5px; font-weight: 700; color: var(--muted);
    padding: 8px 10px; background: var(--surface-soft); border-bottom: 1px solid var(--border-strong);
    white-space: nowrap;
  }
  .rpt-table td { padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; line-height: 1.55; }
  .rpt-table tr:last-child td { border-bottom: none; }
  .num-r { text-align: right; }
  .strong-cell { font-weight: 700; color: var(--text); }
  .muted-cell { color: var(--muted); font-size: 12.5px; }
  .role-tag { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--navy-soft); color: var(--navy); font-weight: 600; white-space: nowrap; }

  /* Verdict Pills */
  .verdict-summary { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .verdict-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 99px; font-size: 11.5px; font-weight: 700; white-space: nowrap; }
  .v-pass { background: var(--emerald-soft); color: var(--emerald); }
  .v-partial { background: var(--amber-soft); color: var(--amber); }
  .v-fail { background: var(--crimson-soft); color: var(--crimson); }
  .v-missing { background: var(--surface-soft); color: var(--muted); }

  /* Credibility Matrix */
  .cred-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
  .cred-card { border: 1px solid var(--border); border-radius: 8px; padding: 9px 12px; background: var(--surface); }
  .cred-card.cred-up { border-left: 3.5px solid var(--emerald); }
  .cred-card.cred-down { border-left: 3.5px solid var(--crimson); }
  .cred-card.cred-hold { border-left: 3.5px solid var(--border-strong); }
  .cred-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; }
  .cred-delta { font-size: 11.5px; font-weight: 700; padding: 1px 7px; border-radius: 5px; font-family: var(--font-mono); }
  .cred-delta.cred-up { background: var(--emerald-soft); color: var(--emerald); }
  .cred-delta.cred-down { background: var(--crimson-soft); color: var(--crimson); }
  .cred-delta.cred-hold { background: var(--surface-soft); color: var(--muted); }
  .cred-detail { font-size: 12.5px; color: var(--text-2); line-height: 1.55; }

  /* Next Anchors Checklist & Gaps */
  .anchor-cards { display: flex; flex-direction: column; gap: 8px; }
  .next-card {
    display: flex; gap: 11px; align-items: flex-start;
    padding: 10px 13px; border-radius: 9px; border: 1px solid var(--border);
    background: color-mix(in srgb, var(--navy-soft) 28%, var(--surface));
  }
  .next-idx {
    width: 24px; height: 24px; border-radius: 6px; background: var(--navy); color: #fff;
    font-size: 12px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; margin-top: 1px;
  }
  .gap-box {
    border: 1px dashed var(--amber); background: color-mix(in srgb, var(--amber-soft) 45%, var(--surface));
    border-radius: 10px; padding: 14px 16px; margin-top: 14px;
  }
  .gap-title { font-size: 13px; font-weight: 800; color: var(--amber); margin-bottom: 6px; }
  .gap-list { margin: 0; padding-left: 18px; font-size: 12.5px; color: var(--text-2); display: flex; flex-direction: column; gap: 4px; }
  .contra-unaddressed {
    padding: 6px 9px; border-radius: 6px; font-size: 12px; font-weight: 700;
    background: var(--amber-soft); color: var(--amber); border: 1px dashed var(--amber);
  }
  .contra-resulting-inline {
    margin-top: 5px; padding: 4px 8px; border-radius: 5px; font-size: 11.5px;
    background: var(--surface-soft); color: var(--text-2); border-left: 3px solid var(--amber);
  }

  /* Prose & Semantic Chips */
  .rpt-p { margin: 0 0 10px; color: var(--text-2); }
  .rpt-p:last-child { margin-bottom: 0; }
  .rpt-list { margin: 0 0 8px; padding-left: 19px; color: var(--text-2); display: flex; flex-direction: column; gap: 6px; }
  .rpt-list-soft li { padding-bottom: 4px; border-bottom: 1px dashed color-mix(in srgb, var(--border) 65%, transparent); }
  .rpt-list-soft li:last-child { border-bottom: none; padding-bottom: 0; }
  .sub-h4 { margin: 12px 0 6px; font-size: 14px; color: var(--navy); }
  .inline-gap {
    display: inline-block; padding: 0 5px; border-radius: 4px; font-size: 0.9em; font-weight: 700;
    background: var(--amber-soft); color: var(--amber);
  }
  .chip {
    display: inline-flex; align-items: center; padding: 0 5px; margin: 0 1px;
    border-radius: 4px; font-size: 12px; font-weight: 700; font-family: var(--font-mono);
    border: 1px solid transparent; cursor: ${embedded ? 'pointer' : 'default'}; vertical-align: baseline;
  }
  .chip-method { background: var(--navy-soft); color: var(--navy); border-color: color-mix(in srgb, var(--navy) 22%, transparent); }
  .chip-cog { background: var(--teal-soft); color: var(--teal); border-color: color-mix(in srgb, var(--teal) 22%, transparent); }
  .chip-conflict { background: var(--crimson-soft); color: var(--crimson); border-color: color-mix(in srgb, var(--crimson) 22%, transparent); }

  .rpt-footer {
    text-align: center; font-size: 12px; color: var(--muted); padding: 14px 8px 0;
    border-top: 1px solid var(--border); margin-top: 18px;
  }

  @media (max-width: 820px) {
    .coords-grid, .kpi-strip, .state-trio, .sent-grid, .timeline-grid, .dual-grid, .behav-grid, .cred-grid, .sample-grid, .cand-grid, .self-audit-cols {
      grid-template-columns: 1fr;
    }
    .duel-grid { grid-template-columns: 1fr; }
    .duel-left, .duel-vs { border-right: none; border-bottom: 1px dashed var(--border); }
    .cbar-row { grid-template-columns: 100px 1fr 40px; }
    .cbar-samples { display: none; }
  }
  @media print {
    body { background: #fff !important; color: #111 !important; font-size: 12px; }
    .util-bar { display: none !important; }
    .page { max-width: 100%; padding: 0; }
    .hero, .coord-card, .kpi-box, .rpt-section { box-shadow: none !important; break-inside: avoid; }
    .cite-pop { display: none !important; }
  }
</style>
</head>
<body>
  <div class="util-bar">
    <div class="util-nav">
      <span class="util-brand">二级投研 · 每日复盘</span>
      <a class="nav-pill" href="#sec-top">总览</a>
      <a class="nav-pill" href="#sec-coords">四坐标</a>
      ${evolutionHtml ? '<a class="nav-pill" href="#sec-evolution">结构三图</a>' : ''}
      ${effectivePacket ? '<a class="nav-pill" href="#sec-charts">1m分时图谱</a><a class="nav-pill" href="#sec-sentiment">梯队聚类</a>' : ''}
      ${macroSec ? '<a class="nav-pill" href="#sec-macro">宏观外围</a>' : ''}
      ${intraSec ? '<a class="nav-pill" href="#sec-intraday">日内节奏</a>' : ''}
      ${dualSec || focusDuelsHtml ? '<a class="nav-pill" href="#sec-dualline">双线与PK</a>' : ''}
      ${samplesHtml ? '<a class="nav-pill" href="#sec-samples">正反样本</a>' : ''}
      <a class="nav-pill" href="#sec-anchors">锚点核对</a>
      <a class="nav-pill" href="#sec-contradictions">矛盾反证</a>
      <a class="nav-pill" href="#sec-cred">高频卡矩阵</a>
      ${behavSec ? '<a class="nav-pill" href="#sec-behav">行为金融</a>' : ''}
      <a class="nav-pill" href="#sec-next">${nextDaySopHtml ? '开盘SOP与候选' : '次日观察'}</a>
    </div>
    <div class="util-actions" style="${embedded ? 'display:none' : ''}">
      <button type="button" class="u-btn" id="themeBtn" onclick="toggleTheme()">切换深色</button>
      <button type="button" class="u-btn u-btn-primary" onclick="window.print()">打印 / 存 PDF</button>
    </div>
  </div>

  <main class="page" id="sec-top">
    <!-- Hero Executive Masthead -->
    <header class="hero">
      <div class="hero-top">
        <div class="hero-main">
          <div class="hero-kicker">
            <span class="k-badge k-date mono">${esc(date)}</span>
            <span class="k-badge">A股每日复盘研报</span>
            ${isDraft ? '<span class="k-badge k-draft">草稿预览（尚未落库）</span>' : `<span class="k-badge k-muted mono">台账 ${esc(ledgerVersion || 'v3')}</span>`}
            ${effectivePacket ? `<span class="k-badge k-muted mono">真实 1m K线 ${esc(String(effectivePacket.totalIntradayBars ?? 0))} 条</span>` : ''}
            ${effectiveSidecar ? `<span class="k-badge k-muted mono">Sidecar v${esc(effectiveSidecar.schemaVersion || '2.0')}</span>` : ''}
          </div>
          <h1>${formatRichInline(headline, citationMap)}</h1>
          <div class="hero-source">
            ${dataSource ? `<strong>数据口径：</strong>${esc(dataSource)}` : ''}
            ${evidenceCutoff ? `<span class="mono"> · 证据冻结 ${esc(evidenceCutoff)}</span>` : ''}
          </div>
        </div>
        ${buildScoreGaugeSvg(score)}
      </div>

      ${
        stateCards.length > 0
          ? `<div class="state-trio">${stateCards
              .map(
                (sc) => `<div class="state-card tone-${sc.tone}">
                  <div class="state-label">${esc(sc.label)}</div>
                  <div>${formatRichInline(sc.text, citationMap)}</div>
                </div>`
              )
              .join('')}</div>`
          : ''
      }
    </header>

    <!-- 顶部 2×2 四个决策坐标（五信号可读性收敛） -->
    ${decisionCoordsHtml}

    <!-- 4-Card KPI Telemetry Strip -->
    <section class="kpi-strip">
      <div class="kpi-box">
        <div class="kpi-lbl">沪深两市总成交</div>
        <div class="kpi-val mono">${esc(twoMarketAmt)}</div>
        <div class="kpi-sub mono ${volDeltaCls}">${esc(volDeltaStr)}</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-lbl">全市场广度与红盘率</div>
        <div class="kpi-val mono ${redRate != null ? (redRate >= 50 ? 'up' : 'down') : ''}">${redRate != null ? `${esc(String(redRate))}%` : '—'}</div>
        ${redRate != null || totalBreadth > 0 ? `<div class="breadth-bar">
          <div class="bb-up" style="width:${upWidth}%"></div>
          <div class="bb-flat" style="width:${Math.max(0, 100 - upWidth - downWidth)}%"></div>
          <div class="bb-down" style="width:${downWidth}%"></div>
        </div>` : ''}
        <div class="kpi-sub mono">${upCnt != null && downCnt != null ? `涨 ${esc(String(upCnt))} / 跌 ${esc(String(downCnt))}${flatCnt != null ? ` / 平 ${esc(String(flatCnt))}` : ''}` : '涨跌家数暂缺'}${hasBreadth && breadth.fromArchive ? '（同日归档）' : ''}</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-lbl">非ST 涨停 / 跌停 / 炸板</div>
        <div class="kpi-val mono">
          <span class="up">${esc(String(ztCnt ?? '—'))}</span>
          <span class="muted" style="font-size:15px"> / </span>
          <span class="down">${esc(String(dtCnt ?? '—'))}</span>
          <span class="muted" style="font-size:15px"> / </span>
          <span>${esc(String(zbCnt ?? '—'))}</span>
        </div>
        <div class="kpi-sub mono">封板率 ${sealRate != null ? `${esc(String(sealRate))}%` : '—'}</div>
      </div>
      <div class="kpi-box">
        <div class="kpi-lbl">最高连板高度与梯队</div>
        <div class="kpi-val mono">${maxBoard != null ? `${esc(String(maxBoard))} 板` : '—'}</div>
        <div class="kpi-sub mono">${lianbanCnt != null ? `连板股共 ${esc(String(lianbanCnt))} 只` : '详见连板梯队拆解'}</div>
      </div>
    </section>

    <!-- 三张原生零外链 SVG 结构演化图（无数据时自动隐藏不留空白框） -->
    ${evolutionHtml}

    <!-- 真实分钟数据图表区（存在 packet 时全自动生成） -->
    ${renderMarketPacketVisuals(effectivePacket)}

    <!-- 宏观与隔夜外围 -->
    ${
      macroSec
        ? `<section id="sec-macro" class="rpt-section">
            <div class="sec-head">
              <h2><span class="sec-bar"></span>${esc(macroSec.title)}</h2>
              <span class="sec-sub">框架增订① · 宏观必查与外围时序边界</span>
            </div>
            ${renderCleanMarkdown(macroSec.content, citationMap)}
          </section>`
        : ''
    }

    <!-- 指数与盘面事实详述 + 预期计入水位表 -->
    ${
      factsSec || priceInHtml
        ? `<section id="sec-facts" class="rpt-section">
            <div class="sec-head">
              <h2><span class="sec-bar bar-teal"></span>${esc(factsSec ? factsSec.title : '三、盘面事实与预期计入水位')}</h2>
              <span class="sec-sub">全口径核验事实记录${priceInHtml ? ' · A/B/C 催化 × 预期计入水位' : ''}</span>
            </div>
            ${factsSec ? renderCleanMarkdown(factsSec.content, citationMap) : ''}
            ${priceInHtml}
          </section>`
        : ''
    }

    <!-- 日内四段节奏时间轴 -->
    ${
      intraSec
        ? `<section id="sec-intraday" class="rpt-section">
            <div class="sec-head">
              <h2><span class="sec-bar bar-crimson"></span>${esc(intraSec.title)}</h2>
              <span class="sec-sub">竞价 → 早盘 → 午盘 → 尾盘 · 精确分钟转折</span>
            </div>
            ${renderIntradayTimelineSection(intraSec.content, citationMap)}
          </section>`
        : ''
    }

    <!-- 双线分治对照栏 + 焦点强弱 PK 裁决框 -->
    ${
      dualSec || focusDuelsHtml
        ? `<section id="sec-dualline" class="rpt-section">
            <div class="sec-head">
              <h2><span class="sec-bar bar-amber"></span>${esc(dualSec ? dualSec.title : '五、双线拆分与焦点强弱 PK')}</h2>
              <span class="sec-sub">投机高标池 vs 价值成长池 · 独立止损不混管${focusDuelsHtml ? ' · 焦点 PK 裁决' : ''}</span>
            </div>
            ${dualSec ? renderDualLineSection(dualSec.content, citationMap) : ''}
            ${focusDuelsHtml}
          </section>`
        : ''
    }

    <!-- 其他历史专属模块（如老格式模块A/B/勘误/选股池） -->
    ${extraSections
      .map(
        (s) => `<section class="rpt-section">
          <div class="sec-head">
            <h2><span class="sec-bar"></span>${esc(s.title)}</h2>
          </div>
          ${renderCleanMarkdown(s.content, citationMap)}
        </section>`
      )
      .join('')}

    <!-- 上期跟踪锚核对看板 -->
    <section id="sec-anchors" class="rpt-section">
      <div class="sec-head">
        <h2><span class="sec-bar bar-teal"></span>上期跟踪锚逐条核对</h2>
        <span class="sec-sub">事前预设 vs 当日硬证据 · 杜绝事后诸葛亮</span>
      </div>
      ${renderAnchorChecksSection(anchorChecks, anchorSec?.content, citationMap)}
    </section>

    <!-- 当日确定性数据矛盾与反证（统一展示 deterministic_rule + self_audit） -->
    ${renderContradictionsSection(effectiveContradictionAudit, contradictionResponses, citationMap, effectiveSidecar)}

    <!-- 高频方法论卡可信度矩阵 -->
    <section id="sec-cred" class="rpt-section">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>高频方法论卡可信度校准矩阵（${(credibilityEntries || []).length} 张）</h2>
        <span class="sec-sub">三处一致 · 防通胀与封存纪律</span>
      </div>
      ${renderCredibilityMatrix(credibilityEntries, credSec?.content, citationMap)}
    </section>

    <!-- 方法论失效 vs 应用错误 -->
    ${
      failSec
        ? `<section id="sec-audit" class="rpt-section">
            <div class="sec-head">
              <h2><span class="sec-bar bar-crimson"></span>${esc(failSec.title)}</h2>
              <span class="sec-sub">区分框架缺陷与执行口径偏差</span>
            </div>
            ${failHtml}
          </section>`
        : ''
    }

    <!-- 无后视镜盘中条件样本 & T+1 最佳不交易样本 -->
    ${samplesHtml}

    <!-- 行为金融检视 -->
    ${
      behavSec
        ? `<section id="sec-behav" class="rpt-section">
            <div class="sec-head">
              <h2><span class="sec-bar bar-amber"></span>${esc(behavSec.title)}</h2>
              <span class="sec-sub">常设模块 · 识别市场与自身认知偏差</span>
            </div>
            ${renderBehavioralSection(behavSec.content, citationMap)}
          </section>`
        : ''
    }

    <!-- 评分依据 + 次日跟踪锚清单 + 第十节开盘 SOP / 观察锚隔离 / 候选卡 + 缺口透明登记 -->
    <section id="sec-next" class="rpt-section">
      <div class="sec-head">
        <h2><span class="sec-bar bar-teal"></span>综合评分依据与次日跟踪锚${nextDaySopHtml ? ' · 开盘 SOP 与席位隔离' : ''}</h2>
        <span class="sec-sub">仅供研究，不构成投资建议</span>
      </div>
      ${
        scoreNoteText
          ? `<div class="mini-callout" style="margin-top:0;margin-bottom:14px">
              <div class="mini-callout-title">📊 评分构成（${esc(String(score ?? '—'))} / 10 · 框架增订⑥校准）</div>
              <div class="rpt-p" style="margin:0">${formatRichInline(scoreNoteText, citationMap)}</div>
            </div>`
          : ''
      }
      ${
        nextAnchorsList.length > 0
          ? `<div class="anchor-cards">${nextAnchorsList
              .map(
                (a, idx) => `<div class="next-card">
                  <span class="next-idx">${idx + 1}</span>
                  <div>${formatRichInline(a.replace(/^[①②③④⑤⑥⑦⑧⑨⑩]\s*/, ''), citationMap)}</div>
                </div>`
              )
              .join('')}</div>`
          : '<p class="muted">（无次日跟踪锚记录）</p>'
      }

      ${nextDaySopHtml}

      ${(() => {
        const lbItems = Object.values(effectivePacket?.lateBackfills?.items || {}).filter((x) => x && x.ok);
        const pendingSlots = Array.isArray(effectivePacket?.pendingBackfillSlots) ? effectivePacket.pendingBackfillSlots : [];
        if (!lbItems.length && !pendingSlots.length) return '';
        const slotLabels = {
          dr001: 'DR001',
          pbcOmo: '央行逆回购',
          lhb: '龙虎榜席位',
          marginMarket: '全市场两融',
          marginStocks: '个股融资盘',
          etfOfficialShares: 'ETF官方份额',
        };
        const updatedStr = effectivePacket?.lateBackfills?.updatedAt
          ? String(effectivePacket.lateBackfills.updatedAt).slice(0, 16).replace('T', ' ')
          : '';
        return `<div class="mini-callout" style="margin-top:14px;border-left:3px solid #10b981;background:rgba(16,185,129,0.08)">
              <div class="mini-callout-title" style="color:#10b981">✅ 盘后 / 次日滞后数据自动回填闭环${updatedStr ? `（最新回填：${esc(updatedStr)} · 原冻结时点未篡改）` : ''}</div>
              ${
                lbItems.length
                  ? `<ul class="gap-list" style="margin:6px 0 0 0">${lbItems
                      .map(
                        (it) =>
                          `<li><strong>${esc(it.label || it.slot)}</strong> <span style="opacity:.75;font-size:11.5px">[${esc(String(it.backfilledAt || '').slice(5, 16).replace('T', ' '))} · ${esc(it.source || '')}]</span>：${formatRichInline(it.summaryText || '', citationMap)}</li>`
                      )
                      .join('')}</ul>`
                  : ''
              }
              ${
                pendingSlots.length
                  ? `<div style="margin-top:6px;font-size:12px;opacity:.85">⏳ 尚待官方披露（次日白天自动回填）：${esc(pendingSlots.map((s) => slotLabels[s] || s).join('、'))}</div>`
                  : '<div style="margin-top:6px;font-size:12px;color:#10b981">✓ 本交易日全部滞后披露项已自动回填闭环（台账正文维持原样，已生成待确认补录提案）。</div>'
              }
            </div>`;
      })()}

      ${
        gapsList.length > 0
          ? `<div class="gap-box">
              <div class="gap-title">⚠️ 数据缺口透明登记（缺失项严格保留为未获得，严禁编造）</div>
              <ul class="gap-list">${gapsList.map((g) => `<li>${formatRichInline(g, citationMap)}</li>`).join('')}</ul>
            </div>`
          : ''
      }

      ${citationsFooterHtml}

      ${
        pendingOptNote
          ? `<div style="margin-top:10px;font-size:12px;color:var(--muted)"><strong>待拍板优化建议：</strong>${formatRichInline(pendingOptNote, citationMap)}</div>`
          : ''
      }
    </section>

    <footer class="rpt-footer">
      <div>二级投研 · 三库闭环研究工作台生成 · 交易日 ${esc(date)} · 离线单文件 HTML 可直接分享与打印 PDF</div>
      <div style="margin-top:6px;font-size:11.5px;opacity:0.88;line-height:1.6">
        <strong>合规免责水印：</strong>${esc(DISCLAIMER_TEXT)} ${esc(EXECUTION_BOUNDARY_TEXT)}
      </div>
    </footer>
  </main>

<script>
  function toggleTheme() {
    var el = document.documentElement;
    var next = el.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    el.removeAttribute('data-ui-theme');
    el.setAttribute('data-theme', next);
    var btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = next === 'dark' ? '切换浅色' : '切换深色';
  }
  window.addEventListener('message', function(e) {
    var d = e && e.data;
    if (!d || d.type !== 'srw-set-theme') return;
    var el = document.documentElement;
    var ui = String(d.uiTheme || '').toLowerCase();
    if (ui === 'paper_light' || ui === 'tv_light' || ui === 'tv_dark' || ui === 'midnight_dark') {
      el.setAttribute('data-ui-theme', ui);
      el.setAttribute('data-theme', (ui === 'tv_dark' || ui === 'midnight_dark') ? 'dark' : 'light');
    } else if (d.theme === 'dark' || d.theme === 'light') {
      el.removeAttribute('data-ui-theme');
      el.setAttribute('data-theme', d.theme);
    }
  });
  (function syncBtn() {
    var btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '切换浅色' : '切换深色';
  })();
  document.addEventListener('click', function(e) {
    var cite = e.target.closest && e.target.closest('.cite-wrap');
    var allOpen = document.querySelectorAll('.cite-wrap.cite-open');
    for (var i = 0; i < allOpen.length; i++) {
      if (allOpen[i] !== cite) allOpen[i].classList.remove('cite-open');
    }
    if (cite) {
      cite.classList.toggle('cite-open');
    }
  });
  ${
    embedded
      ? `document.addEventListener('click', function(e) {
          var chip = e.target.closest && e.target.closest('.chip[data-kind]');
          if (chip && window.parent && window.parent !== window) {
            window.parent.postMessage({
              type: 'srw-open-entity',
              kind: chip.getAttribute('data-kind'),
              id: chip.getAttribute('data-id')
            }, '*');
          }
        });`
      : ''
  }
</script>
</body>
</html>`;
}

/**
 * 入口 1：从已入库的 DailyReviewEntry 生成可视化 HTML
 * 支持 options: { packet, structuredSidecar, bottomDiagnostics, threeChannelScan, marketTemperature, contradictionAudit, contradictionResponses, embedded, theme, packetsDir }
 */
function renderArchivedDailyReviewHtml(dailyReview, workspace, options = {}) {
  const preSec = (dailyReview.subsections || []).find((s) => /前置检查/.test(s.title));
  const dataSourceMatch = preSec?.content?.match(/数据来源与口径[：:]\s*([^\n]+)/);
  const cutoffMatch = preSec?.content?.match(/证据冻结时点[：:]\s*([^\n]+)/);
  const resolvedSidecar =
    options.structuredSidecar !== undefined
      ? options.structuredSidecar
      : dailyReview.structuredSidecar !== undefined
      ? dailyReview.structuredSidecar
      : undefined;

  return buildDailyReportHtml({
    date: dailyReview.date,
    headline: dailyReview.title,
    score: dailyReview.score,
    scoreReason: '',
    marketState: dailyReview.marketState,
    dataSource: dataSourceMatch ? dataSourceMatch[1].trim() : '',
    evidenceCutoff: cutoffMatch ? cutoffMatch[1].trim() : '',
    sections: dailyReview.subsections || [],
    anchorChecks: dailyReview.anchorChecks || [],
    credibilityEntries: dailyReview.credibilityEntries || [],
    nextAnchors: [...(dailyReview.nextAnchors || []), ...(dailyReview.windowRules || []).map(r => r.anchor + '：' + describeRule(r))],
    gaps: dailyReview.gaps || [],
    pendingOptNote: dailyReview.pendingOptNote || '',
    rawMarkdown: dailyReview.rawMarkdown || '',
    packet: options.packet !== undefined ? options.packet : null,
    structuredSidecar: resolvedSidecar,
    bottomDiagnostics: options.bottomDiagnostics || dailyReview.bottomDiagnostics || null,
    threeChannelScan: options.threeChannelScan || dailyReview.threeChannelScan || null,
    marketTemperature: options.marketTemperature || dailyReview.marketTemperature || null,
    contradictionAudit: options.contradictionAudit || dailyReview.contradictionAudit || null,
    contradictionResponses: options.contradictionResponses || dailyReview.contradictionResponses || [],
    ledgerVersion: workspace?.ledger?.meta?.version || '',
    packetsDir: options.packetsDir || null,
    workspaceId: options.workspaceId || workspace?.paths?.projectRoot || null,
    isDraft: false,
    embedded: Boolean(options.embedded),
    initialTheme: options.theme || 'light',
    uiTheme: options.uiTheme || '',
  });
}

/**
 * 入口 2：从正在起草/刚由 AI 填好的每日复盘表单 + 实时 1m 数据包生成 HTML
 * 支持 options: { structuredSidecar, bottomDiagnostics, threeChannelScan, marketTemperature, contradictionAudit, contradictionResponses, embedded, theme, packetsDir }
 */
function renderDraftDailyReviewHtml(form, packet, workspace, options = {}) {
  const windows = prepareDailyWindows(form, workspace?.ledger?.dailyReviews || [], { workspaceId: workspace?.paths?.projectRoot });
  const sections = [
    { title: '二、隔夜美股与宏观事件（框架增订①）', content: form.macroNotes || '' },
    { title: '三、指数与盘面事实', content: form.marketFacts || '' },
    { title: '四、日内结构（框架增订②）', content: form.intradayStructure || '' },
    { title: '五、主跌段拆分：投机高标 vs 价值成长', content: form.dualLineSplit || '' },
    {
      title: '八、方法论失效 vs 应用错误',
      content: `- **方法论失效**：${form.methodFailure || '无'}\n- **应用错误**：${form.applicationError || '无新增'}`,
    },
    { title: '九、行为金融检视（常设模块）', content: form.behavioralReview || '' },
  ];

  const credEntries = (form.credibilityAdjustments || [])
    .filter((x) => x.cardId)
    .map((adj) => {
      const card = workspace?.methodology?.cards?.find((c) => c.id === adj.cardId);
      const oldScore = card?.credibilityScore ?? 0.5;
      const delta = Number(adj.delta || 0);
      const newScore = Math.max(0, Math.min(1, Number((oldScore + delta).toFixed(2))));
      const statusText =
        delta > 0 ? `${oldScore}→${newScore}，+${delta}` : delta < 0 ? `${oldScore}→${newScore}，${delta}` : `${oldScore}维持`;
      return { cardId: adj.cardId, statusText, detail: adj.reason || '按框架记录' };
    });

  const resolvedSidecar =
    options.structuredSidecar !== undefined
      ? options.structuredSidecar
      : form.structuredSidecar !== undefined
      ? form.structuredSidecar
      : undefined;

  return buildDailyReportHtml({
    date: form.date || packet?.actualTradeDate || '当日',
    headline: form.headline || `${form.date || ''} 每日 A 股复盘草稿`,
    score: form.score !== '' && form.score !== undefined && form.score !== null ? Number(form.score) : null,
    scoreReason: form.scoreReason || '',
    marketState: form.marketState || '',
    dataSource: form.dataSource || '',
    evidenceCutoff: form.evidenceCutoff || packet?.fetchedAt || '',
    sections,
    anchorChecks: windows.checks,
    credibilityEntries: credEntries,
    nextAnchors: [form.nextAnchors || '', ...windows.rules.map(r => r.anchor + '：' + describeRule(r)), ...windows.errors].join('\n'),
    gaps: form.gaps || '',
    pendingOptNote: '①-⑧维持待拍板，未拍板规则不自动执行。',
    rawMarkdown: `${form.macroNotes || ''}\n${form.marketFacts || ''}\n${form.intradayStructure || ''}`,
    packet: packet !== undefined ? packet : null,
    structuredSidecar: resolvedSidecar,
    bottomDiagnostics: options.bottomDiagnostics || form.bottomDiagnostics || null,
    threeChannelScan: options.threeChannelScan || form.threeChannelScan || null,
    marketTemperature: options.marketTemperature || form.marketTemperature || null,
    contradictionAudit: options.contradictionAudit || form.contradictionAudit || null,
    contradictionResponses: options.contradictionResponses || form.contradictionResponses || [],
    ledgerVersion: workspace?.ledger?.meta?.version || '',
    packetsDir: options.packetsDir || null,
    workspaceId: options.workspaceId || workspace?.paths?.projectRoot || null,
    isDraft: true,
    embedded: Boolean(options.embedded),
    initialTheme: options.theme || 'light',
    uiTheme: options.uiTheme || '',
  });
}

/**
 * 统一入口别名：按入参自动分发至已入库复盘或草稿渲染
 */
function renderDailyReviewHtml(entryOrForm, workspace, options = {}) {
  if (entryOrForm && Array.isArray(entryOrForm.subsections)) {
    return renderArchivedDailyReviewHtml(entryOrForm, workspace, options);
  }
  return renderDraftDailyReviewHtml(entryOrForm || {}, options.packet ?? null, workspace, options);
}

/**
 * 将生成的独立分享版 HTML 保存到本地目录 复盘简报HTML/
 */
function saveReportHtmlToDisk(date, html, suffix = '') {
  const dir = getExportHtmlDir();
  fs.mkdirSync(dir, { recursive: true });
  const safeDate = String(date || 'report').replace(/[^0-9A-Za-z_-]/g, '');
  const safeSuffix = suffix ? `_${String(suffix).replace(/[^0-9A-Za-z_\u4e00-\u9fa5-]/g, '')}` : '';
  const fileName = `${safeDate}_A股复盘研报${safeSuffix}.html`;
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, html, 'utf8');
  return { fileName, fullPath, dir, sizeBytes: Buffer.byteLength(html, 'utf8') };
}

module.exports = {
  buildIntradaySvg,
  buildThemeHeatmapSvg,
  buildInitiativeBubblesSvg,
  buildRoleSwimlaneSvg,
  safeCssColor,
  normalizeUiTheme,
  parseMarketStateCards,
  extractFullMarketState,
  renderIntradayTimelineSection,
  resolveDecisionCoords,
  renderDecisionCoordsSection,
  renderContradictionsSection,
  formatRichInline,
  buildCitationMap,
  loadArchivedReviewSidecar,
  buildDailyReportHtml,
  get EXPORT_HTML_DIR() {
    return getExportHtmlDir();
  },
  renderArchivedDailyReviewHtml,
  renderDraftDailyReviewHtml,
  renderDailyReviewHtml,
  saveReportHtmlToDisk,
};
