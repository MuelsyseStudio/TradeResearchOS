'use strict';

/**
 * 零 CDN 离线单页 HTML 简报渲染引擎（Direction 6 · server/brief-html-renderer.cjs）
 *
 * 严格工程红线：
 * 1. 100% 单文件离线自包含：零外部 CDN、零 <link href="http...">、零 <script src="http...">、零外部字体；
 * 2. 内置 @media print 打印 / 导出 PDF 排版与深浅主题切换；
 * 3. 支持两类独立单页简报：
 *    - renderThreeChannelBriefHtml(payload, options): 三通道盘后决策简报
 *    - renderBottomDiagnosticsBriefHtml(payload, options): 低温底部诊断简报（内联 SVG 半圆仪表盘 + 20 日 PIT 走势图）
 * 4. exportBriefHtmlToDisk(kind, payload, options): 渲染并原子落盘至导出目录（默认 PATHS.exportHtmlDir）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { PATHS } = require('./app-paths.cjs');
const { DISCLAIMER_TEXT, EXECUTION_BOUNDARY_TEXT } = require('./edition.cjs');
const { runContradictionAudit } = require('./contradiction-audit-engine.cjs');

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmtNum(v, digits = 2, suffix = '') {
  const n = numOrNull(v);
  return n === null ? '—' : `${n.toFixed(digits)}${suffix}`;
}

function fmtPct(v, digits = 2) {
  const n = numOrNull(v);
  if (n === null) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function fmtPrice(v) {
  const n = numOrNull(v);
  return n === null ? '—' : `¥${n.toFixed(2)}`;
}

function pctTone(v) {
  const n = numOrNull(v);
  if (n === null) return 'flat';
  if (n > 0) return 'up';
  if (n < 0) return 'down';
  return 'flat';
}

function normalizeArrayField(node, preferredKeys = ['core', 'confirmed', 'candidates', 'items', 'all']) {
  if (Array.isArray(node)) return node;
  if (node && typeof node === 'object') {
    for (const k of preferredKeys) {
      if (Array.isArray(node[k]) && node[k].length > 0) return node[k];
    }
    for (const k of preferredKeys) {
      if (Array.isArray(node[k])) return node[k];
    }
  }
  return [];
}

function buildSharedStyles() {
  return `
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
    --navy-soft: rgba(59, 130, 246, 0.15);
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
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: 14px;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .up { color: var(--up); }
  .down { color: var(--down); }
  .flat, .muted { color: var(--muted); }
  .num-r { text-align: right; }

  .util-bar {
    position: sticky; top: 0; z-index: 40;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    padding: 9px 20px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .util-nav { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .util-brand { font-weight: 800; font-size: 13px; color: var(--navy); margin-right: 6px; }
  .nav-pill {
    font-size: 12px; color: var(--text-2); text-decoration: none;
    padding: 3px 9px; border-radius: 99px; border: 1px solid transparent;
  }
  .nav-pill:hover { background: var(--surface-soft); border-color: var(--border); }
  .util-actions { display: flex; gap: 6px; }
  .u-btn {
    border: 1px solid var(--border-strong); background: var(--surface); color: var(--text);
    border-radius: 7px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .u-btn-primary { background: var(--navy); color: #fff; border-color: var(--navy); }
  [data-theme="dark"] .u-btn-primary { background: #2563eb; border-color: #2563eb; }

  .page { max-width: 1120px; margin: 0 auto; padding: 22px 20px 56px; }
  .hero {
    background: var(--surface); border: 1px solid var(--border); border-top: 4px solid var(--navy);
    border-radius: var(--radius); padding: 22px 24px; margin-bottom: 16px; box-shadow: var(--shadow);
  }
  .hero-kicker { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  .hero h1 { margin: 0 0 8px; font-size: 21px; font-weight: 800; line-height: 1.35; }
  .hero-sub { font-size: 12.5px; color: var(--muted); }

  .badge {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px; border-radius: 6px; font-size: 11.5px; font-weight: 700; white-space: nowrap;
  }
  .b-navy { background: var(--navy-soft); color: var(--navy); }
  .b-teal { background: var(--teal-soft); color: var(--teal); }
  .b-amber { background: var(--amber-soft); color: var(--amber); }
  .b-crimson { background: var(--crimson-soft); color: var(--crimson); }
  .b-emerald { background: var(--emerald-soft); color: var(--emerald); }
  .b-muted { background: var(--surface-soft); color: var(--muted); }

  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 13px 15px; box-shadow: var(--shadow);
  }
  .kpi-lbl { font-size: 11.5px; color: var(--muted); font-weight: 600; }
  .kpi-val { font-size: 21px; font-weight: 800; margin: 3px 0; line-height: 1.25; }
  .kpi-sub { font-size: 11.5px; color: var(--text-2); }

  .sec {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 18px 20px; margin-bottom: 16px; box-shadow: var(--shadow); break-inside: avoid-page;
  }
  .sec-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    margin-bottom: 12px; padding-bottom: 9px; border-bottom: 1px solid var(--border);
  }
  .sec-head h2 { margin: 0; font-size: 15.5px; font-weight: 800; display: flex; align-items: center; gap: 8px; }
  .sec-bar { width: 4px; height: 16px; border-radius: 3px; background: var(--navy); display: inline-block; }
  .bar-teal { background: var(--teal); }
  .bar-amber { background: var(--amber); }
  .bar-crimson { background: var(--crimson); }
  .bar-emerald { background: var(--emerald); }
  .sec-sub { font-size: 12px; color: var(--muted); }

  .tbl-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 9px; }
  .tbl { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .tbl th {
    text-align: left; font-size: 11.5px; font-weight: 700; color: var(--muted);
    padding: 8px 9px; background: var(--surface-soft); border-bottom: 1px solid var(--border-strong);
    white-space: nowrap;
  }
  .tbl td { padding: 8px 9px; border-bottom: 1px solid var(--border); vertical-align: top; line-height: 1.5; }
  .tbl tr:last-child td { border-bottom: none; }

  .card-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 11px; margin-top: 12px; }
  .stock-card {
    border: 1px solid var(--border); border-left: 3.5px solid var(--navy);
    border-radius: 9px; padding: 11px 13px; background: var(--surface-soft);
  }
  .stock-card.tone-amber { border-left-color: var(--amber); }
  .stock-card.tone-teal { border-left-color: var(--teal); }
  .sc-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
  .sc-anchors { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
  .anchor-chip {
    font-size: 11px; padding: 2px 6px; border-radius: 5px;
    background: var(--surface); border: 1px solid var(--border); color: var(--text-2);
  }

  .callout {
    padding: 11px 14px; border-radius: 9px; border: 1px solid var(--border);
    background: var(--surface-soft); margin-top: 10px; font-size: 12.5px; color: var(--text-2);
  }
  .callout-amber { border: 1px dashed var(--amber); background: var(--amber-soft); color: var(--text); }
  .callout-crimson { border: 1px solid var(--crimson); background: var(--crimson-soft); color: var(--text); }
  .callout-emerald { border: 1px solid var(--emerald); background: var(--emerald-soft); color: var(--text); }
  .callout-title { font-weight: 800; font-size: 12.5px; margin-bottom: 4px; }

  .diag-hero-grid { display: grid; grid-template-columns: 310px 1fr; gap: 18px; align-items: center; }
  .gauge-wrap { display: flex; flex-direction: column; align-items: center; }
  .dim-bars { display: flex; flex-direction: column; gap: 10px; }
  .dim-row { border: 1px solid var(--border); border-radius: 8px; padding: 9px 12px; background: var(--surface-soft); }
  .dim-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12.5px; margin-bottom: 5px; }
  .bar-track { height: 9px; border-radius: 99px; background: var(--border); overflow: hidden; position: relative; }
  .bar-fill { height: 100%; border-radius: 99px; }
  .bar-gate { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--crimson); left: 50%; }
  .dim-meta { font-size: 11.5px; color: var(--muted); margin-top: 4px; }

  .svg-chart { width: 100%; height: auto; display: block; }
  .footer {
    text-align: center; font-size: 11.5px; color: var(--muted);
    padding: 16px 8px 0; border-top: 1px solid var(--border); margin-top: 18px; line-height: 1.65;
  }

  @media (max-width: 820px) {
    .kpi-grid, .card-grid, .diag-hero-grid { grid-template-columns: 1fr; }
  }
  @media print {
    body { background: #fff !important; color: #111 !important; font-size: 11.5px; }
    .util-bar { display: none !important; }
    .page { max-width: 100%; padding: 0; }
    .hero, .kpi-card, .sec { box-shadow: none !important; break-inside: avoid; }
  }`;
}

function buildThemeScript() {
  return `<script>
  function toggleTheme() {
    var el = document.documentElement;
    var next = el.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    el.setAttribute('data-theme', next);
    var btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = next === 'dark' ? '切换浅色' : '切换深色';
  }
  (function() {
    var btn = document.getElementById('themeBtn');
    if (btn) btn.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '切换浅色' : '切换深色';
  })();
</script>`;
}

/**
 * 纯内联 SVG 半圆综合分仪表盘（同时标示基准分 + 缺失敏感性区间弧）
 */
function buildSemiCircleGaugeSvg({ soilScore, sensitivityBand, tierLabel, breadthDemoted }) {
  const score = numOrNull(soilScore);
  const clamped = score !== null ? Math.max(0, Math.min(100, score)) : 0;
  const cx = 140;
  const cy = 128;
  const r = 96;

  // Map score s in [0, 100] to angle in radians from PI (left) to 0 (right)
  const pt = (s, radius = r) => {
    const rad = Math.PI * (1 - Math.max(0, Math.min(100, s)) / 100);
    return {
      x: cx + radius * Math.cos(rad),
      y: cy - radius * Math.sin(rad),
    };
  };
  const arcPath = (s0, s1, radius = r) => {
    const p0 = pt(s0, radius);
    const p1 = pt(s1, radius);
    return `M ${p0.x.toFixed(1)},${p0.y.toFixed(1)} A ${radius},${radius} 0 0 1 ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  };

  // Tier background arcs: 0-35 muted/red, 35-55 amber, 55-70 teal, 70-100 emerald
  const zones = [
    { a: 0, b: 35, color: '#cbd5e1' },
    { a: 35, b: 55, color: '#f59e0b' },
    { a: 55, b: 70, color: '#0f766e' },
    { a: 70, b: 100, color: '#15803d' },
  ];

  let bandArc = '';
  const minS = numOrNull(sensitivityBand?.minScore);
  const maxS = numOrNull(sensitivityBand?.maxScore);
  if (minS !== null && maxS !== null && maxS > minS) {
    bandArc = `<path d="${arcPath(minS, maxS, r + 13)}" fill="none" stroke="${
      sensitivityBand?.crossesTier ? '#dc2626' : '#2563eb'
    }" stroke-width="6" stroke-linecap="round" stroke-opacity="0.72"/>`;
  }

  const needleTip = pt(clamped, r - 18);
  const scoreColor =
    score === null ? '#64748b' : score >= 70 ? '#15803d' : score >= 55 ? '#0f766e' : score >= 35 ? '#b45309' : '#64748b';

  const tickLabels = [0, 35, 55, 70, 100]
    .map((v) => {
      const p = pt(v, r - 24);
      return `<text x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" text-anchor="middle" font-size="9.5" fill="var(--muted)" class="mono">${v}</text>`;
    })
    .join('');

  return `<svg viewBox="0 0 280 162" width="280" height="162" class="svg-chart" role="img" aria-label="底部土壤综合分仪表盘">
    ${zones
      .map(
        (z) =>
          `<path d="${arcPath(z.a, z.b)}" fill="none" stroke="${z.color}" stroke-width="14" stroke-opacity="0.32"/>`
      )
      .join('')}
    ${score !== null && clamped > 0 ? `<path d="${arcPath(0, clamped)}" fill="none" stroke="${scoreColor}" stroke-width="14" stroke-linecap="round"/>` : ''}
    ${bandArc}
    ${tickLabels}
    ${
      score !== null
        ? `<line x1="${cx}" y1="${cy}" x2="${needleTip.x.toFixed(1)}" y2="${needleTip.y.toFixed(1)}" stroke="var(--text)" stroke-width="2.5" stroke-linecap="round"/>
           <circle cx="${cx}" cy="${cy}" r="5.5" fill="var(--text)"/>`
        : ''
    }
    <text x="${cx}" y="${cy - 22}" text-anchor="middle" font-size="30" font-weight="800" fill="var(--text)" class="mono">${
      score !== null ? score.toFixed(1) : '—'
    }</text>
    <text x="${cx}" y="${cy - 4}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${scoreColor}">${esc(
      tierLabel || '待计算'
    )}</text>
    <text x="${cx}" y="152" text-anchor="middle" font-size="10.5" fill="var(--muted)" class="mono">${
      minS !== null && maxS !== null && maxS > minS
        ? `敏感区间 ${minS.toFixed(1)} ~ ${maxS.toFixed(1)}${breadthDemoted ? ' · 宽度未确认降半级' : ''}`
        : breadthDemoted
        ? '宽度未确认 · 强制降半级'
        : '口径完整 · 0-100 连续先验分位'
    }</text>
  </svg>`;
}

/**
 * 纯内联 SVG 近 20 日 point-in-time 走势图（综合土壤分 + MA5 虚线 + 敏感区间带）
 */
function buildPitHistorySvg(history20d) {
  const rows = Array.isArray(history20d) ? history20d.filter((r) => r && numOrNull(r.soilScore ?? r.score) !== null) : [];
  if (rows.length < 2) {
    return '<div class="callout">近 20 日 point-in-time 历史回溯点不足（&lt; 2 个有效交易日），暂无法绘制趋势曲线。</div>';
  }
  const w = 780;
  const h = 210;
  const padL = 42;
  const padR = 18;
  const padT = 18;
  const padB = 34;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;

  const toX = (i) => padL + (i / Math.max(1, rows.length - 1)) * innerW;
  const toY = (v) => padT + innerH - (Math.max(0, Math.min(100, v)) / 100) * innerH;

  const scorePts = rows
    .map((r, i) => `${toX(i).toFixed(1)},${toY(Number(r.soilScore ?? r.score)).toFixed(1)}`)
    .join(' ');

  const ma5Pts = rows
    .map((r, i) => {
      const m = numOrNull(r.ma5 ?? r.soilMa5);
      return m !== null ? `${toX(i).toFixed(1)},${toY(m).toFixed(1)}` : null;
    })
    .filter(Boolean)
    .join(' ');

  const hasBands = rows.every((r) => numOrNull(r.minScore) !== null && numOrNull(r.maxScore) !== null);
  let bandPolygon = '';
  if (hasBands) {
    const upper = rows.map((r, i) => `${toX(i).toFixed(1)},${toY(Number(r.maxScore)).toFixed(1)}`);
    const lower = [...rows]
      .reverse()
      .map((r, idx) => `${toX(rows.length - 1 - idx).toFixed(1)},${toY(Number(r.minScore)).toFixed(1)}`);
    bandPolygon = `<polygon points="${[...upper, ...lower].join(' ')}" fill="#2563eb" fill-opacity="0.10"/>`;
  }

  const refLines = [
    { v: 35, label: '35 观察', color: '#94a3b8' },
    { v: 55, label: '55 备战', color: '#0f766e' },
    { v: 70, label: '70 高共振', color: '#15803d' },
  ];

  const xTicksIdx = [0, Math.floor((rows.length - 1) / 3), Math.floor(((rows.length - 1) * 2) / 3), rows.length - 1];
  const uniqueTicks = [...new Set(xTicksIdx)];

  return `<svg viewBox="0 0 ${w} ${h}" class="svg-chart" role="img" aria-label="近20日Point-in-Time土壤分走势">
    ${refLines
      .map((rl) => {
        const y = toY(rl.v).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="${rl.color}" stroke-dasharray="4 3" stroke-opacity="0.55" stroke-width="1"/>
          <text x="${padL - 5}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--muted)" class="mono">${rl.v}</text>`;
      })
      .join('')}
    ${bandPolygon}
    ${ma5Pts ? `<polyline fill="none" stroke="#d97706" stroke-width="1.6" stroke-dasharray="5 3" points="${ma5Pts}"/>` : ''}
    <polyline fill="none" stroke="#14365d" stroke-width="2.4" stroke-linejoin="round" points="${scorePts}"/>
    ${rows
      .map((r, i) => {
        const s = Number(r.soilScore ?? r.score);
        const ready = Boolean(r.triggerReady);
        return `<circle cx="${toX(i).toFixed(1)}" cy="${toY(s).toFixed(1)}" r="${ready ? 4.2 : 2.8}" fill="${
          ready ? '#15803d' : '#14365d'
        }" stroke="#fff" stroke-width="1"/>`;
      })
      .join('')}
    ${uniqueTicks
      .map((idx) => {
        const dt = String(rows[idx]?.date || rows[idx]?.tradeDate || '').slice(5);
        return `<text x="${toX(idx).toFixed(1)}" y="${h - 10}" text-anchor="middle" font-size="10.5" fill="var(--muted)" class="mono">${esc(dt)}</text>`;
      })
      .join('')}
    <text x="${w - padR}" y="13" text-anchor="end" font-size="10.5" fill="var(--muted)">实线=土壤分 · 虚线=MA5 · 绿点=五条件触发</text>
  </svg>`;
}

function formatBjtDate(ms = Date.now()) {
  const ts = Number.isFinite(ms) ? ms : Date.now();
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function renderCapUnitAuditBlock(capUnitAudit) {
  if (!capUnitAudit || typeof capUnitAudit !== 'object') {
    return '<div class="callout">本次简报未附带市值单位反算审计元信息（capUnitAudit）。</div>';
  }
  const status = String(capUnitAudit.unitStatus || 'degraded_unverified');
  const statusMeta = {
    verified_yi: { cls: 'b-emerald', text: '已校验 · 原始单位=亿元 (×1)' },
    scaled_from_wan: { cls: 'b-teal', text: '已校准 · 万元 → 亿元 (×1e-4)' },
    scaled_from_yuan: { cls: 'b-teal', text: '已校准 · 元 → 亿元 (×1e-8)' },
    degraded_unverified: { cls: 'b-crimson', text: '降级置空 · 市值单位未通过反算校验' },
  }[status] || { cls: 'b-amber', text: status };

  const checks = Array.isArray(capUnitAudit.sampleChecks) ? capUnitAudit.sampleChecks.slice(0, 8) : [];
  return `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
      <span class="badge ${statusMeta.cls}">${esc(statusMeta.text)}</span>
      <span class="badge b-muted mono">来源：${esc(capUnitAudit.sourceTag || 'unknown')}</span>
      <span class="badge b-muted mono">样本数：${esc(String(capUnitAudit.sampleCount ?? 0))}</span>
      ${
        capUnitAudit.medianRatio != null
          ? `<span class="badge b-navy mono">锚定股本反算中位比：${fmtNum(capUnitAudit.medianRatio, 3)}</span>`
          : ''
      }
      ${
        capUnitAudit.degradedReason
          ? `<span class="badge b-crimson">原因：${esc(capUnitAudit.degradedReason)}</span>`
          : ''
      }
    </div>
    ${
      checks.length > 0
        ? `<div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>样本代码</th><th class="num-r">收盘价</th><th class="num-r">归一化市值(亿)</th><th class="num-r">反算隐含股本(亿股)</th><th class="num-r">锚定比</th></tr></thead>
            <tbody>${checks
              .map(
                (c) => `<tr>
                  <td class="mono">${esc(c.code)}</td>
                  <td class="mono num-r">${fmtNum(c.close, 2)}</td>
                  <td class="mono num-r">${fmtNum(c.capYi, 2)}</td>
                  <td class="mono num-r">${fmtNum(c.impliedSharesYi, 2)}</td>
                  <td class="mono num-r">${c.anchorRatio != null ? fmtNum(c.anchorRatio, 3) : '—'}</td>
                </tr>`
              )
              .join('')}</tbody>
          </table></div>`
        : ''
    }`;
}

function renderContradictionsBlock(contradictionAudit) {
  const items = Array.isArray(contradictionAudit?.items) ? contradictionAudit.items : [];
  if (!items.length) {
    return '<div class="callout callout-emerald">✓ 纯确定性 6 类反证扫描未检出高/中危矛盾。</div>';
  }
  const rows = items
    .map((it) => {
      const cls = it.severity === 'high' ? 'b-crimson' : it.severity === 'low' ? 'b-muted' : 'b-amber';
      return `<tr>
        <td><span class="badge ${cls}">${esc(String(it.severity || 'medium').toUpperCase())}</span><div class="mono muted" style="font-size:11px;margin-top:3px">${esc(it.type)}</div></td>
        <td><strong>${esc(it.title)}</strong><div style="margin-top:3px;color:var(--text-2)">${esc(it.evidence)}</div>${
          it.smallSampleGuard && it.resultingNote
            ? `<div class="callout callout-amber" style="margin-top:6px;padding:6px 9px">🛡 ${esc(it.resultingNote)}</div>`
            : ''
        }</td>
        <td>${esc(it.guidance)}</td>
      </tr>`;
    })
    .join('');

  return `<div class="tbl-wrap"><table class="tbl">
    <thead><tr><th style="width:140px">级别 / 类别</th><th>确定性矛盾事实</th><th style="width:30%">风控纪律约束</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

/**
 * 1. 三通道盘后决策简报（零 CDN 离线单页 HTML）
 */
function renderThreeChannelBriefHtml(payload = {}, options = {}) {
  const scan = payload.scanResult || payload.threeChannelScan || payload;
  const quota = payload.quota || payload.quotaPlan || scan.quota || null;
  const vetoAudit = payload.vetoAudit || payload.frozenMaturities || scan.vetoAudit || null;
  const asOfDate = String(payload.asOfDate || scan.asOfDate || scan.tradeDate || formatBjtDate());
  const theme = options.theme === 'dark' ? 'dark' : 'light';

  const contradictionAudit =
    payload.contradictions ||
    payload.contradictionAudit ||
    scan.contradictions ||
    runContradictionAudit({
      packet: payload.packet || null,
      temperature: payload.temperature || scan.temperature || null,
      bottomDiagnostics: payload.bottomDiagnostics || null,
      threeChannelScan: scan,
      frozenMaturities: vetoAudit,
      asOfDate,
    });

  // Extract strictly separated 3 channels (NEVER merged!)
  const launchCore = normalizeArrayField(scan?.channels?.launch, ['core', 'items', 'all']);
  const launchWatch = Array.isArray(scan?.channels?.launch?.watch) ? scan.channels.launch.watch : [];
  const ambushItems = normalizeArrayField(scan?.channels?.ambush, ['candidates', 'items', 'all']);
  const indepConfirmed = normalizeArrayField(scan?.channels?.independent, ['confirmed', 'items', 'all']);
  const indepWatch = Array.isArray(scan?.channels?.independent?.watch) ? scan.channels.independent.watch : [];

  const avoidList =
    (Array.isArray(quota?.avoidList) && quota.avoidList.length ? quota.avoidList : null) ||
    (Array.isArray(scan?.avoidList) && scan.avoidList.length ? scan.avoidList : null) ||
    (Array.isArray(scan?.rejected) ? scan.rejected : []);

  const chainItems = Array.isArray(scan?.chainDivergence?.items)
    ? scan.chainDivergence.items
    : Array.isArray(scan?.chainDivergence)
    ? scan.chainDivergence
    : Array.isArray(scan?.themeDivergence)
    ? scan.themeDivergence
    : [];

  const capLimit =
    numOrNull(quota?.totalPositionCapPct ?? scan?.totalPositionCapPct ?? scan?.positionV2?.executedPosPct) ?? null;
  const combinedExp = numOrNull(quota?.combinedExposurePct);
  const existingExp = numOrNull(quota?.existingExposurePct);
  const plannedNew = numOrNull(quota?.plannedNewPct);
  const quotaModeLabel =
    quota?.mode === 'standalone_sim' ? '纯当日独立模拟组合' : '联动真实持仓（增量校验）';

  const tempLabel =
    payload.temperature?.tierLabel ||
    scan?.sentimentRegime ||
    scan?.marketContext?.regimeLabel ||
    (scan?.temperature?.T != null ? `市场温度 T=${scan.temperature.T}` : '常规结构轮动');

  // Strict 3-channel funnel table (3 independent rows, never summed)
  const fLaunch = scan?.funnel?.launch || {};
  const fAmbush = scan?.funnel?.ambush || {};
  const fIndep = scan?.funnel?.independent || {};
  const funnelRows = [
    {
      label: '通道① · 启动池（右侧确认）',
      badge: 'b-navy',
      raw: fLaunch.rawCount ?? fLaunch.candidateCount ?? fLaunch.stages?.[0]?.count ?? '—',
      filtered: fLaunch.filteredCount ?? fLaunch.screenedCount ?? fLaunch.stages?.[1]?.count ?? '—',
      passed: fLaunch.coreCount ?? fLaunch.passedCount ?? launchCore.length,
      watch: fLaunch.watchCount ?? launchWatch.length,
      rejected: fLaunch.rejectCount ?? fLaunch.rejectedCount ?? (scan?.channels?.launch?.reject?.length ?? '—'),
      note: '3日涨停∪准涨停 · A35/B35/C30 · 含一票否决与认知库背书',
    },
    {
      label: '通道② · 蓄势池（左侧埋伏）',
      badge: 'b-amber',
      raw: fAmbush.rawCount ?? fAmbush.candidateCount ?? fAmbush.stages?.[0]?.count ?? '—',
      filtered: fAmbush.filteredCount ?? fAmbush.screenedCount ?? fAmbush.stages?.[1]?.count ?? '—',
      passed: fAmbush.passedCount ?? fAmbush.candidateCount ?? ambushItems.length,
      watch: 0,
      rejected: fAmbush.rejectCount ?? fAmbush.rejectedCount ?? (scan?.channels?.ambush?.reject?.length ?? '—'),
      note: '未触发配额恒为 0%，严禁提前计入当日买入仓位',
    },
    {
      label: '通道③ · 独立强度池（公告硬闸门）',
      badge: 'b-teal',
      raw: fIndep.rawCount ?? fIndep.candidateCount ?? fIndep.stages?.[0]?.count ?? '—',
      filtered: fIndep.filteredCount ?? fIndep.screenedCount ?? fIndep.stages?.[1]?.count ?? '—',
      passed: fIndep.confirmedCount ?? indepConfirmed.length,
      watch: fIndep.pendingCount ?? fIndep.watchCount ?? indepWatch.length,
      rejected: fIndep.rejectCount ?? fIndep.rejectedCount ?? (scan?.channels?.independent?.reject?.length ?? '—'),
      note: '五条件合取零折算 · 公告白名单 confirmed 方可入池，独立统计不占主线配额',
    },
  ];

  const renderStockAnchorCard = (s, tone = '') => {
    const a = s.tradeAnchors || s.anchors || {};
    const defense = a.recommendedDefense ?? s.defenseAnchor ?? null;
    const entry = a.recommendedPullbackEntry ?? s.entryAnchor ?? null;
    const atrPct = a.atrPct ?? null;
    const abortRule = a.defaultAbortRule || '次日高开 > 3% 放弃追高；有效跌破防守位无条件离场';
    return `<div class="stock-card ${tone}">
      <div class="sc-head">
        <div><strong>${esc(s.name || s.code)}</strong> <span class="mono muted">${esc(s.code || '')}</span></div>
        <div style="display:flex;gap:5px;flex-wrap:wrap">
          ${s.theme ? `<span class="badge b-navy">${esc(s.theme)}</span>` : ''}
          ${s.score != null || s.compositeScore != null ? `<span class="badge b-teal mono">总分 ${fmtNum(s.score ?? s.compositeScore, 2)}</span>` : ''}
          ${s.executable === false ? '<span class="badge b-amber">未触发·不买入</span>' : ''}
          ${s.catalystStatus === 'confirmed' ? '<span class="badge b-emerald">公告实证 confirmed</span>' : s.catalystStatus === 'rumor_pending' ? '<span class="badge b-amber">传闻待核 rumor_pending</span>' : ''}
        </div>
      </div>
      <div style="font-size:12px;color:var(--text-2)">
        现价 <strong class="mono">${fmtPrice(s.close ?? s.price ?? a.close)}</strong>
        · 涨跌 <strong class="mono ${pctTone(s.pct)}">${fmtPct(s.pct)}</strong>
        ${s.scoreA != null ? ` · A=${fmtNum(s.scoreA, 2)} / B=${fmtNum(s.scoreB, 2)} / C=${fmtNum(s.scoreC, 2)}` : ''}
        ${atrPct != null ? ` · ATR14=${fmtNum(atrPct, 2)}%` : ''}
      </div>
      <div class="sc-anchors mono">
        <span class="anchor-chip">平台上沿 ${fmtPrice(a.platformUpper)}</span>
        <span class="anchor-chip">MA10 ${fmtPrice(a.ma10)}</span>
        <span class="anchor-chip">MA20 ${fmtPrice(a.ma20)}</span>
        <span class="anchor-chip">MA60 ${fmtPrice(a.ma60)}</span>
        <span class="anchor-chip">爆量低 ${fmtPrice(a.surgeDayLow)}</span>
        <span class="anchor-chip">VWAP ${fmtPrice(a.vwapCostEst)}</span>
        <span class="anchor-chip">防守位 ${fmtPrice(defense)}</span>
        ${entry != null ? `<span class="anchor-chip">回踩参考 ${fmtPrice(entry)}</span>` : ''}
      </div>
      ${s.triggerCondition ? `<div style="margin-top:6px;font-size:11.5px;color:var(--amber)"><strong>触发条件：</strong>${esc(s.triggerCondition)}</div>` : ''}
      ${(() => {
        const catObj = s.catalyst || s.catalystEvidence || s.catalystInfo || null;
        const catTitle = String(catObj?.title || catObj?.matchedTitle || s.catalystTitle || '').trim();
        const catDate = String(catObj?.date || catObj?.publishedAt || '').slice(0, 10);
        return catTitle
          ? `<div style="margin-top:5px;font-size:11.5px;color:var(--teal)"><strong>公告实证：</strong>${catDate ? `[${esc(catDate)}] ` : ''}${esc(catTitle)}</div>`
          : '';
      })()}
      <div style="margin-top:5px;font-size:11.5px;color:var(--muted)"><strong>盘口红线：</strong>${esc(abortRule)}</div>
    </div>`;
  };

  const renderChainRow = (c) => {
    const st = String(c.chainStatus || 'mainline');
    const stBadge =
      st === 'collapsed_excluded'
        ? '<span class="badge b-crimson">崩塌链·硬剔除</span>'
        : st === 'divergent_demoted'
        ? '<span class="badge b-amber">链内分歧·整链降权</span>'
        : st === 'mainline'
        ? '<span class="badge b-emerald">主线成立</span>'
        : `<span class="badge b-muted">${esc(st)}</span>`;
    return `<tr>
      <td><strong>${esc(c.theme || c.label || c.industry || c.name || c.key || '—')}</strong></td>
      <td>${stBadge}</td>
      <td class="mono num-r">${esc(String(c.ztCount ?? c.count ?? '—'))}</td>
      <td class="mono num-r ${pctTone(c.sectorPct)}">${fmtPct(c.sectorPct)}</td>
      <td class="mono num-r">${c.redRatio != null ? `${(Number(c.redRatio) <= 1 ? Number(c.redRatio) * 100 : Number(c.redRatio)).toFixed(1)}%` : '—'}</td>
      <td>${esc(c.chainNote || c.note || '—')}</td>
    </tr>`;
  };

  const renderVetoSettlementBlock = () => {
    if (!vetoAudit || typeof vetoAudit !== 'object') {
      return '<div class="callout">暂无已到期冻结台账结算摘要（可于三通道扫描台点击「冻结当日快照」后随交易日自动成熟结算）。</div>';
    }
    const tb = vetoAudit.tierBreakdown || {};
    const tiers = ['core', 'independent', 'ambush', 'watch', 'reject'].filter((k) => tb[k]);
    const guard = vetoAudit.resultingGuard || {};
    const spread = numOrNull(vetoAudit.vetoRuleAudit?.rejectMinusCoreMedianPct);
    return `
      ${
        guard.smallSample
          ? `<div class="callout callout-amber" style="margin-top:0;margin-bottom:10px">
              <div class="callout-title">🛡 Resulting 小样本防护触发</div>
              ${esc(guard.warning || '样本不足（n<20 或独立交易日<5天），受 Resulting 防护约束，仅作复核线索，禁止据此修改过滤规则。')}
            </div>`
          : ''
      }
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">
        <span class="badge b-navy mono">主评估窗口：T+${esc(String(vetoAudit.primaryHorizon ?? 5))}</span>
        <span class="badge b-muted mono">已到期批次：${esc(String(vetoAudit.maturedBatchCount ?? vetoAudit.batchCount ?? 0))}</span>
        <span class="badge b-muted mono">独立信号日：${esc(String(vetoAudit.distinctSignalDays ?? guard.observedTradeDays ?? 0))} 天</span>
        ${
          spread !== null
            ? `<span class="badge ${spread > 0 ? 'b-crimson' : 'b-emerald'} mono">REJECT − Core 中位差：${fmtPct(spread)}</span>`
            : ''
        }
      </div>
      ${
        tiers.length
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>分层</th><th class="num-r">样本数 n</th><th class="num-r">胜率</th><th class="num-r">均值</th><th class="num-r">中位数</th><th class="num-r">P20 / P80</th></tr></thead>
              <tbody>${tiers
                .map((k) => {
                  const s = tb[k];
                  return `<tr>
                    <td><strong>${esc(k)}</strong></td>
                    <td class="mono num-r">${esc(String(s.n ?? 0))}</td>
                    <td class="mono num-r">${fmtNum(s.winRatePct, 1, '%')}</td>
                    <td class="mono num-r ${pctTone(s.meanReturnPct)}">${fmtPct(s.meanReturnPct)}</td>
                    <td class="mono num-r ${pctTone(s.medianReturnPct)}"><strong>${fmtPct(s.medianReturnPct)}</strong></td>
                    <td class="mono num-r">${fmtPct(s.p20Pct)} / ${fmtPct(s.p80Pct)}</td>
                  </tr>`;
                })
                .join('')}</tbody>
            </table></div>`
          : '<div class="callout">暂无分层收益明细（待冻结批次达到 T+1/3/5/10/20 交易日到期）。</div>'
      }`;
  };

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(asOfDate)} 三通道盘后决策简报 · 零CDN离线版</title>
<style>${buildSharedStyles()}</style>
</head>
<body>
  <div class="util-bar">
    <div class="util-nav">
      <span class="util-brand">二级投研 · 三通道盘后决策简报</span>
      <a class="nav-pill" href="#sec-chain">链内分歧</a>
      <a class="nav-pill" href="#sec-funnel">独立漏斗</a>
      <a class="nav-pill" href="#sec-channels">三通道候选</a>
      <a class="nav-pill" href="#sec-quota">配额与挤出</a>
      <a class="nav-pill" href="#sec-avoid">回避清单</a>
      <a class="nav-pill" href="#sec-contradictions">矛盾反证</a>
      <a class="nav-pill" href="#sec-audit">口径校验</a>
    </div>
    <div class="util-actions">
      <button type="button" class="u-btn" id="themeBtn" onclick="toggleTheme()">切换深色</button>
      <button type="button" class="u-btn u-btn-primary" onclick="window.print()">打印 / 存 PDF</button>
    </div>
  </div>

  <main class="page">
    <header class="hero">
      <div class="hero-kicker">
        <span class="badge b-amber mono">${esc(asOfDate)}</span>
        <span class="badge b-navy">三通道选股与组合配额离线简报</span>
        <span class="badge b-teal">${esc(tempLabel)}</span>
        <span class="badge b-muted">${esc(quotaModeLabel)}</span>
      </div>
      <h1>三通道盘后研究决策简报（启动 / 蓄势 / 独立严格分治）</h1>
      <div class="hero-sub">单文件零外部 CDN · 三通道计数严禁合并 · 蓄势未触发恒为 0% 配额 · 独立通道执行公告白名单零幻觉门控</div>
    </header>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-lbl">正式总仓位上限（参考）</div>
        <div class="kpi-val mono">${capLimit !== null ? `${capLimit.toFixed(0)}%` : '—'}</div>
        <div class="kpi-sub">${esc(quota?.totalCapSource || 'computePositionV2 锚定')}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">三通道独立通过计数（不合并）</div>
        <div class="kpi-val mono" style="font-size:17px">启 ${launchCore.length} | 蓄 ${ambushItems.length} | 独 ${indepConfirmed.length}</div>
        <div class="kpi-sub">回避(一票否决) ${avoidList.length} 只 · 独立待核 ${indepWatch.length} 只</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">组合仓位测算（${esc(quota?.mode === 'standalone_sim' ? '独立模拟' : '真实联动')}）</div>
        <div class="kpi-val mono">${combinedExp !== null ? `${combinedExp.toFixed(1)}%` : '—'}</div>
        <div class="kpi-sub mono">已持 ${existingExp !== null ? `${existingExp.toFixed(1)}%` : '—'} + 拟新配 ${plannedNew !== null ? `${plannedNew.toFixed(1)}%` : '—'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">确定性反证与口径状态</div>
        <div class="kpi-val mono">${esc(String(contradictionAudit.totalCount ?? 0))} 条反证</div>
        <div class="kpi-sub">高危 ${esc(String(contradictionAudit.highCount ?? 0))} · 市值口径 ${esc(scan?.capUnitAudit?.unitStatus || '—')}</div>
      </div>
    </section>

    <section id="sec-chain" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-amber"></span>一、盘面题材与链内分歧双向检验</h2>
        <span class="sec-sub">崩塌链硬剔除（≤-3.5%或跌停≥3）· 分歧链整链降权</span>
      </div>
      ${
        chainItems.length > 0
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>题材 / 行业链</th><th>链状态判定</th><th class="num-r">涨停家数</th><th class="num-r">板块指数涨跌</th><th class="num-r">桶内红盘率</th><th>说明</th></tr></thead>
              <tbody>${chainItems.map(renderChainRow).join('')}</tbody>
            </table></div>`
          : '<div class="callout">当日无 ≥3 只涨停题材链记录或未传入链内分歧数据。</div>'
      }
    </section>

    <section id="sec-funnel" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>二、三通道严格分离独立漏斗（绝不合并总计数）</h2>
        <span class="sec-sub">启动池 / 蓄势池 / 独立强度池独立过滤统计</span>
      </div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead><tr><th>通道</th><th class="num-r">原始候选</th><th class="num-r">初筛通过</th><th class="num-r">正式入池</th><th class="num-r">观察 / 待核</th><th class="num-r">一票否决</th><th>核心纪律边界</th></tr></thead>
          <tbody>${funnelRows
            .map(
              (r) => `<tr>
                <td><span class="badge ${r.badge}">${esc(r.label)}</span></td>
                <td class="mono num-r">${esc(r.raw)}</td>
                <td class="mono num-r">${esc(r.filtered)}</td>
                <td class="mono num-r"><strong>${esc(r.passed)}</strong></td>
                <td class="mono num-r">${esc(r.watch)}</td>
                <td class="mono num-r">${esc(r.rejected)}</td>
                <td>${esc(r.note)}</td>
              </tr>`
            )
            .join('')}</tbody>
        </table>
      </div>
    </section>

    <section id="sec-channels" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-teal"></span>三、三通道分节候选与结构防守锚点</h2>
        <span class="sec-sub">7 个客观结构关键位 + ATR(14) + 盘口放弃红线</span>
      </div>

      <h3 style="margin:8px 0 6px;font-size:13.5px;color:var(--navy)">通道① · 启动核心池（右侧确认 · ${launchCore.length} 只）</h3>
      ${
        launchCore.length > 0
          ? `<div class="card-grid">${launchCore.map((s) => renderStockAnchorCard(s, '')).join('')}</div>`
          : '<div class="callout">当日启动核心池无通过标的（宁缺毋滥）。</div>'
      }

      <h3 style="margin:16px 0 6px;font-size:13.5px;color:var(--amber)">通道② · 蓄势待触发池（左侧埋伏 · 未触发绝不买入 · 配额恒为 0% · ${ambushItems.length} 只）</h3>
      ${
        ambushItems.length > 0
          ? `<div class="card-grid">${ambushItems.map((s) => renderStockAnchorCard({ ...s, executable: false }, 'tone-amber')).join('')}</div>`
          : '<div class="callout">当日蓄势池无符合缩量粘合条件的观察标的。</div>'
      }

      <h3 style="margin:16px 0 6px;font-size:13.5px;color:var(--teal)">通道③ · 独立强度池（公告白名单硬闸门 · 已实证 ${indepConfirmed.length} 只 / 传闻待核 ${indepWatch.length} 只）</h3>
      ${
        indepConfirmed.length + indepWatch.length > 0
          ? `<div class="card-grid">${[...indepConfirmed, ...indepWatch].map((s) => renderStockAnchorCard(s, 'tone-teal')).join('')}</div>`
          : '<div class="callout">当日独立强度池无满足五条件合取的标的。</div>'
      }
    </section>

    <section id="sec-quota" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-emerald"></span>四、组合配额表与挤出顺位表（Squeeze-Out Queue）</h2>
        <span class="sec-sub">模式：${esc(quotaModeLabel)} · 核心≤5只 / 单票≤15% / 同题材≤30% / 独立≤10%单票≤5%</span>
      </div>
      ${
        quota && Array.isArray(quota.allocations) && quota.allocations.length > 0
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>标的</th><th>通道</th><th>所属题材</th><th class="num-r">已持仓位</th><th class="num-r">建议新增</th><th class="num-r">合并占比</th><th>上限校验</th></tr></thead>
              <tbody>${quota.allocations
                .map(
                  (a) => `<tr>
                    <td><strong>${esc(a.name || a.code)}</strong> <span class="mono muted">${esc(a.code || '')}</span></td>
                    <td><span class="badge b-navy">${esc(a.channelLabel || a.channel || '')}</span></td>
                    <td>${esc(a.theme || '—')}</td>
                    <td class="mono num-r">${fmtNum(a.existingPct ?? 0, 1, '%')}</td>
                    <td class="mono num-r"><strong>${fmtNum(Number(a.plannedNewPct ?? a.plannedPct ?? a.allocatedPct ?? 0), 1, '%')}</strong></td>
                    <td class="mono num-r">${fmtNum(Number(a.combinedStockPct ?? a.combinedPct ?? a.plannedPct ?? a.plannedNewPct ?? 0), 1, '%')}</td>
                    <td><span class="badge ${a.capStatus === 'near_cap' || a.capStatus === 'near_limit' || a.nearCap || a.nearLimit ? 'b-amber' : 'b-emerald'}">${esc(a.capStatusLabel || a.capStatus || '通过')}</span></td>
                  </tr>`
                )
                .join('')}</tbody>
            </table></div>`
          : '<div class="callout">当前无建议新增仓位分配（可能受总仓上限、无达标核心股或回撤风控约束）。</div>'
      }

      <h3 style="margin:14px 0 6px;font-size:13.5px;color:var(--amber)">挤出顺位表（分数达标、无硬否决，因配额/纪律主动让位）</h3>
      ${
        quota && Array.isArray(quota.squeezeOutList) && quota.squeezeOutList.length > 0
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>标的</th><th>通道</th><th class="num-r">原总分</th><th>挤出原因</th><th>详细说明</th></tr></thead>
              <tbody>${quota.squeezeOutList
                .map(
                  (sq) => `<tr>
                    <td><strong>${esc(sq.name || sq.code)}</strong> <span class="mono muted">${esc(sq.code || '')}</span></td>
                    <td><span class="badge b-muted">${esc(sq.channelLabel || sq.channel || '')}</span></td>
                    <td class="mono num-r">${fmtNum(sq.score ?? sq.compositeScore, 2)}</td>
                    <td><span class="badge b-amber">${esc(sq.reasonLabel || sq.squeezeReason || sq.reason || '')}</span></td>
                    <td>${esc(sq.detail || sq.triggerCondition || '—')}</td>
                  </tr>`
                )
                .join('')}</tbody>
            </table></div>`
          : '<div class="callout">本次无挤出标的。</div>'
      }
    </section>

    <section id="sec-avoid" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-crimson"></span>五、回避清单（一票否决 · 同权呈现并入冻结台账追踪误杀率）</h2>
        <span class="sec-sub">共 ${esc(String(avoidList.length))} 只触发硬否决</span>
      </div>
      ${
        avoidList.length > 0
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>标的</th><th>通道</th><th class="num-r">原综合分</th><th>触发一票否决项</th></tr></thead>
              <tbody>${avoidList
                .map((r) => {
                  const reasons = Array.isArray(r.vetoReasons) ? r.vetoReasons : r.rejectReason ? [r.rejectReason] : [];
                  return `<tr>
                    <td><strong>${esc(r.name || r.code)}</strong> <span class="mono muted">${esc(r.code || '')}</span></td>
                    <td><span class="badge b-muted">${esc(r.channelLabel || r.channel || '—')}</span></td>
                    <td class="mono num-r">${fmtNum(r.score ?? r.compositeScore, 2)}</td>
                    <td>${reasons.map((x) => `<span class="badge b-crimson" style="margin-right:4px">${esc(typeof x === 'object' ? (x.label || x.code || x.rule) : x)}</span>`).join('') || '—'}</td>
                  </tr>`;
                })
                .join('')}</tbody>
            </table></div>`
          : '<div class="callout">本次扫描回避清单为空。</div>'
      }
    </section>

    <section id="sec-contradictions" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-crimson"></span>六、纯确定性矛盾与反证扫描</h2>
        <span class="sec-sub">零 LLM 规则扫描 · 高危 ${esc(String(contradictionAudit.highCount ?? 0))} / 中危 ${esc(String(contradictionAudit.mediumCount ?? 0))}</span>
      </div>
      ${renderContradictionsBlock(contradictionAudit)}
    </section>

    <section id="sec-frozen" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>七、冻结台账结算摘要（入选 vs REJECT 规则误杀追踪）</h2>
        <span class="sec-sub">严格遵守交易日历到期与 n≥20 / 5日 Resulting 防护</span>
      </div>
      ${renderVetoSettlementBlock()}
    </section>

    <section id="sec-audit" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-teal"></span>八、取数口径与市值单位反算自检（capUnitAudit）</h2>
        <span class="sec-sub">防多源切源 1e4 倍静默偏移 · 不可校验即 fail-closed 置空</span>
      </div>
      ${renderCapUnitAuditBlock(scan?.capUnitAudit || payload?.capUnitAudit)}
      ${
        scan?.historicalStats?.insufficientSample
          ? `<div class="callout callout-amber">📊 历史实证分位说明：${esc(scan.historicalStats.note || '历史样本不足（n<20），不估期望值，绝不使用拍脑袋静态查表概率。')}</div>`
          : ''
      }
    </section>

    <footer class="footer">
      <div>二级投研 · 三库工作台 · 三通道盘后决策简报（${esc(asOfDate)}）· 100% 离线单页 HTML（零外部 CDN）</div>
      <div style="margin-top:6px"><strong>合规免责声明：</strong>${esc(DISCLAIMER_TEXT)} ${esc(EXECUTION_BOUNDARY_TEXT)}</div>
    </footer>
  </main>
  ${buildThemeScript()}
</body>
</html>`;
}

/**
 * 2. 低温底部诊断简报（零 CDN 离线单页 HTML · 内联 SVG 半圆仪表盘 + 20 日 PIT 走势图）
 */
function renderBottomDiagnosticsBriefHtml(payload = {}, options = {}) {
  const diag = payload.bottomDiagnostics || payload.diagnostics || payload;
  const asOfDate = String(diag.asOfDate || payload.asOfDate || formatBjtDate());
  const theme = options.theme === 'dark' ? 'dark' : 'light';
  const soilScore = numOrNull(diag.soilScore);
  const band = diag.sensitivityBand || null;
  const dims = Array.isArray(diag.dimensions) ? diag.dimensions : [];
  const checklist = Array.isArray(diag.triggerChecklist)
    ? diag.triggerChecklist
    : Array.isArray(diag.checklist)
    ? diag.checklist
    : [];
  const passedCnt = diag.triggerPassedCount ?? checklist.filter((c) => c && c.passed).length;
  const totalCnt = diag.triggerTotalCount ?? (checklist.length || 5);
  const triggerReady = Boolean(diag.triggerReady);
  const history20d = Array.isArray(diag.history20d) ? diag.history20d : [];
  const limitations = Array.isArray(diag.limitations) ? diag.limitations : [];

  const contradictionAudit =
    payload.contradictions ||
    payload.contradictionAudit ||
    runContradictionAudit({
      temperature: payload.temperature || null,
      bottomDiagnostics: diag,
      asOfDate,
    });

  const dimRowsHtml = dims
    .map((d) => {
      const s = numOrNull(d.score);
      const isD2 = String(d.id || d.key || '').toUpperCase().startsWith('D2');
      const wPct = numOrNull(d.weight) !== null ? (Number(d.weight) <= 1 ? Math.round(Number(d.weight) * 100) : Math.round(Number(d.weight))) : null;
      const barColor =
        s === null ? '#94a3b8' : s >= 70 ? '#15803d' : s >= 55 ? '#0f766e' : s >= 35 ? '#d97706' : '#dc2626';
      const statusBadge =
        d.status === 'pending' || d.missing || s === null
          ? '<span class="badge b-amber">待披露 / 缺失（已计入敏感区间）</span>'
          : d.status === 'degraded'
          ? '<span class="badge b-amber">降级口径</span>'
          : '<span class="badge b-emerald">正常</span>';
      return `<div class="dim-row">
        <div class="dim-top">
          <div><strong>${esc(d.label || d.name || d.id)}</strong> ${wPct !== null ? `<span class="mono muted">(${wPct}%)</span>` : ''}</div>
          <div style="display:flex;align-items:center;gap:6px">
            ${statusBadge}
            <strong class="mono" style="font-size:14px">${s !== null ? s.toFixed(1) : '—'}</strong>
          </div>
        </div>
        <div class="bar-track">
          <div class="bar-fill" style="width:${s !== null ? Math.max(0, Math.min(100, s)).toFixed(1) : 0}%;background:${barColor}"></div>
          ${isD2 ? '<div class="bar-gate" title="D2=50 宽度核心门（<50 强制降半级）"></div>' : ''}
        </div>
        <div class="dim-meta">${esc(d.detail || d.summary || d.sourceNote || (isD2 ? '核心门：D2 < 50 强制综合档位降半级' : '252日 Q_prior 无前视先验分位'))}</div>
      </div>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${theme}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(asOfDate)} 低温底部诊断简报 · 零CDN离线版</title>
<style>${buildSharedStyles()}</style>
</head>
<body>
  <div class="util-bar">
    <div class="util-nav">
      <span class="util-brand">二级投研 · 低温底部诊断简报</span>
      <a class="nav-pill" href="#sec-soil">土壤层四维</a>
      <a class="nav-pill" href="#sec-trigger">五条件核对卡</a>
      <a class="nav-pill" href="#sec-pit">20日PIT走势</a>
      <a class="nav-pill" href="#sec-limits">局限与口径</a>
    </div>
    <div class="util-actions">
      <button type="button" class="u-btn" id="themeBtn" onclick="toggleTheme()">切换深色</button>
      <button type="button" class="u-btn u-btn-primary" onclick="window.print()">打印 / 存 PDF</button>
    </div>
  </div>

  <main class="page">
    <header class="hero">
      <div class="hero-kicker">
        <span class="badge b-amber mono">${esc(asOfDate)}</span>
        <span class="badge b-navy">市场 ${esc(diag.market || 'CN')} · 独立低温底部诊断</span>
        <span class="badge ${triggerReady ? 'b-emerald' : 'b-muted'}">${
          triggerReady
            ? `✓ 行动层五条件全满足 (${esc(String(passedCnt))}/${esc(String(totalCnt))})`
            : `行动层未触发 (${esc(String(passedCnt))}/${esc(String(totalCnt))})`
        }</span>
        ${diag.breadthDemoted ? '<span class="badge b-amber">⚠ 宽度未确认 · 已强制降半级</span>' : ''}
      </div>
      <h1>低温底部诊断 / 左侧抄底五条件核对简报</h1>
      <div class="hero-sub">严格解耦既有温度计公式 T = 0.45P + 0.35B + 0.20F 与 computePositionV2 · 全因子 252 日 Q_prior 先验分位 · 严禁臆断买方机构身份</div>
    </header>

    <section id="sec-soil" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-teal"></span>一、预警层（土壤综合分 + 缺口敏感性区间 + 四维分解）</h2>
        <span class="sec-sub">D1 两融出清(25%) · D2 宽度扭转(30%·核心门) · D3 成长/价值(25%) · D4 宽基ETF官方份额与F斜率(20%)</span>
      </div>
      <div class="diag-hero-grid">
        <div class="gauge-wrap">
          ${buildSemiCircleGaugeSvg({
            soilScore,
            sensitivityBand: band,
            tierLabel: diag.tierLabel || diag.tier,
            breadthDemoted: diag.breadthDemoted,
          })}
        </div>
        <div class="dim-bars">
          ${dimRowsHtml || '<div class="callout">暂无四维分解明细。</div>'}
        </div>
      </div>
      ${
        band
          ? `<div class="callout ${band.crossesTier ? 'callout-crimson' : 'callout-emerald'}">
              <div class="callout-title">📐 缺口敏感性区间结论</div>
              <div>${esc(band.summary || `综合分 ${band.baseScore}（敏感区间 ${band.minScore} ~ ${band.maxScore}）`)}</div>
            </div>`
          : ''
      }
      ${
        diag.breadthDemoted && diag.breadthDemoteReason
          ? `<div class="callout callout-amber"><strong>宽度核心门降级提示：</strong>${esc(diag.breadthDemoteReason)}</div>`
          : ''
      }
    </section>

    <section id="sec-trigger" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar ${triggerReady ? 'bar-emerald' : 'bar-amber'}"></span>二、行动层：左侧买点确认五条件合取核对表</h2>
        <span class="sec-sub">必须同日 5/5 全部满足才亮绿灯，缺一条不触发</span>
      </div>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead><tr><th style="width:46px">#</th><th>条件项</th><th>客观规则阈值</th><th>当日实测值</th><th style="width:96px;text-align:center">核对状态</th></tr></thead>
          <tbody>${
            checklist.length > 0
              ? checklist
                  .map(
                    (c, idx) => `<tr>
                      <td class="mono">${idx + 1}</td>
                      <td><strong>${esc(c.label || c.name || c.id)}</strong></td>
                      <td>${esc(c.rule || c.threshold || '—')}</td>
                      <td class="mono">${esc(c.actualText ?? c.observed ?? c.valueText ?? c.detail ?? '—')}</td>
                      <td style="text-align:center"><span class="badge ${c.passed ? 'b-emerald' : 'b-crimson'}">${c.passed ? '✓ 满足' : '✗ 未满足'}</span></td>
                    </tr>`
                  )
                  .join('')
              : '<tr><td colspan="5" class="muted">暂无五条件核对明细</td></tr>'
          }</tbody>
        </table>
      </div>
      ${diag.actionVerdict ? `<div class="callout"><strong>行动层综合判定：</strong>${esc(diag.actionVerdict)}</div>` : ''}
    </section>

    <section id="sec-pit" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>三、近 20 日 Point-in-Time 回溯走势图</h2>
        <span class="sec-sub">严格按两融 T-1 / ETF 官方份额盘后 / 250 日新低当日盘后真实时滞逐日重算</span>
      </div>
      ${buildPitHistorySvg(history20d)}
      <div class="callout callout-amber">
        ⏱ ${esc(diag.pitDisclaimer || '历史回溯仅用于观察信号演化路径，严格遵循各维度真实披露时滞，非实盘当时提示。')}
      </div>
    </section>

    ${
      contradictionAudit.totalCount > 0
        ? `<section id="sec-contradictions" class="sec">
            <div class="sec-head">
              <h2><span class="sec-bar bar-crimson"></span>四、相关确定性矛盾与反证提醒</h2>
              <span class="sec-sub">共 ${esc(String(contradictionAudit.totalCount ?? 0))} 条</span>
            </div>
            ${renderContradictionsBlock(contradictionAudit)}
          </section>`
        : ''
    }

    <section id="sec-limits" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-amber"></span>口径边界、局限性与合规说明</h2>
        <span class="sec-sub">透明披露数据覆盖与假设边界</span>
      </div>
      ${
        limitations.length > 0
          ? `<ul style="margin:0;padding-left:18px;color:var(--text-2);font-size:12.5px">${limitations
              .map((l) => `<li style="margin-bottom:4px">${esc(l)}</li>`)
              .join('')}</ul>`
          : '<div class="callout">1. 本模块仅作左侧宏观底部土壤与共振条件观测，不改写既有温度计 T 与仓位模型；2. 宽基 ETF 仅引用盘后官方份额，绝不混用二级市场成交估算，严禁臆断买方身份。</div>'
      }
      ${payload.capUnitAudit ? `<div style="margin-top:12px">${renderCapUnitAuditBlock(payload.capUnitAudit)}</div>` : ''}
    </section>

    <footer class="footer">
      <div>二级投研 · 三库工作台 · 低温底部诊断简报（${esc(asOfDate)}）· 100% 离线单页 HTML（零外部 CDN）</div>
      <div style="margin-top:6px"><strong>合规免责声明：</strong>${esc(DISCLAIMER_TEXT)} ${esc(EXECUTION_BOUNDARY_TEXT)}</div>
    </footer>
  </main>
  ${buildThemeScript()}
</body>
</html>`;
}

function buildEveningDarkStyles() {
  return `
  :root {
    --bg: #0f1722;
    --surface: #16202e;
    --surface-soft: #1c293b;
    --surface-deep: #0b111a;
    --text: #edf2f8;
    --text-2: #c2cfdf;
    --muted: #8496ad;
    --border: #263549;
    --border-strong: #364a66;
    --gold: #e5b84b;
    --gold-soft: rgba(229, 184, 75, 0.14);
    --gold-border: rgba(229, 184, 75, 0.42);
    --cyan: #38bdf8;
    --cyan-soft: rgba(56, 189, 248, 0.14);
    --up: #f87171;
    --up-soft: rgba(248, 113, 113, 0.15);
    --down: #4ade80;
    --down-soft: rgba(74, 222, 128, 0.14);
    --risk: #ef4444;
    --risk-soft: rgba(239, 68, 68, 0.13);
    --radius: 12px;
    --shadow: 0 6px 20px rgba(0, 0, 0, 0.36);
    --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: 13.5px;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .up { color: var(--up); }
  .down { color: var(--down); }
  .gold { color: var(--gold); }
  .muted { color: var(--muted); }
  .num-r { text-align: right; }

  .util-bar {
    position: sticky; top: 0; z-index: 40;
    background: rgba(15, 23, 34, 0.96);
    border-bottom: 1px solid var(--border);
    padding: 9px 20px;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .util-nav { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .util-brand { font-weight: 800; font-size: 13px; color: var(--gold); margin-right: 6px; letter-spacing: 0.02em; }
  .nav-pill {
    font-size: 12px; color: var(--text-2); text-decoration: none;
    padding: 3px 9px; border-radius: 99px; border: 1px solid transparent;
  }
  .nav-pill:hover { background: var(--surface-soft); border-color: var(--border); color: var(--gold); }
  .u-btn {
    border: 1px solid var(--gold-border); background: var(--gold-soft); color: var(--gold);
    border-radius: 7px; padding: 4px 11px; font-size: 12px; font-weight: 700; cursor: pointer;
  }

  .page { max-width: 1160px; margin: 0 auto; padding: 22px 20px 56px; }
  .hero {
    background: linear-gradient(145deg, #16202e 0%, #101926 100%);
    border: 1px solid var(--border); border-top: 4px solid var(--gold);
    border-radius: var(--radius); padding: 22px 24px; margin-bottom: 16px; box-shadow: var(--shadow);
  }
  .hero-kicker { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 9px; }
  .hero h1 { margin: 0 0 8px; font-size: 21px; font-weight: 800; color: #f8fafc; line-height: 1.35; }
  .hero-sub { font-size: 12.5px; color: var(--text-2); }

  .badge {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px; border-radius: 6px; font-size: 11.5px; font-weight: 700; white-space: nowrap;
  }
  .b-gold { background: var(--gold-soft); color: var(--gold); border: 1px solid var(--gold-border); }
  .b-cyan { background: var(--cyan-soft); color: var(--cyan); border: 1px solid rgba(56, 189, 248, 0.3); }
  .b-up { background: var(--up-soft); color: var(--up); border: 1px solid rgba(248, 113, 113, 0.32); }
  .b-down { background: var(--down-soft); color: var(--down); border: 1px solid rgba(74, 222, 128, 0.3); }
  .b-risk { background: var(--risk-soft); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.55); }
  .b-muted { background: var(--surface-soft); color: var(--text-2); border: 1px solid var(--border); }

  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 13px 15px; box-shadow: var(--shadow);
  }
  .kpi-lbl { font-size: 11.5px; color: var(--muted); font-weight: 600; }
  .kpi-val { font-size: 21px; font-weight: 800; margin: 3px 0; color: #f8fafc; }
  .kpi-sub { font-size: 11.5px; color: var(--text-2); }

  .sec {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 18px 20px; margin-bottom: 16px; box-shadow: var(--shadow); break-inside: avoid-page;
  }
  .sec-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    margin-bottom: 13px; padding-bottom: 9px; border-bottom: 1px solid var(--border);
  }
  .sec-head h2 { margin: 0; font-size: 15.5px; font-weight: 800; display: flex; align-items: center; gap: 8px; color: #f8fafc; }
  .sec-bar { width: 4px; height: 16px; border-radius: 3px; background: var(--gold); display: inline-block; }
  .bar-risk { background: var(--risk); }
  .bar-cyan { background: var(--cyan); }
  .sec-sub { font-size: 12px; color: var(--muted); }

  .tbl-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 9px; background: var(--surface-deep); }
  .tbl { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .tbl th {
    text-align: left; font-size: 11.5px; font-weight: 700; color: var(--gold);
    padding: 8px 9px; background: var(--surface-soft); border-bottom: 1px solid var(--border-strong);
    white-space: nowrap;
  }
  .tbl td { padding: 8px 9px; border-bottom: 1px solid var(--border); vertical-align: top; color: var(--text-2); }
  .tbl tr:last-child td { border-bottom: none; }
  .row-divergent { background: rgba(229, 184, 75, 0.08); }

  .heat-track { width: 110px; height: 7px; border-radius: 99px; background: var(--surface-soft); overflow: hidden; display: inline-block; vertical-align: middle; margin-right: 6px; }
  .heat-fill { height: 100%; border-radius: 99px; background: linear-gradient(90deg, #b48324, #e5b84b); }

  .evt-list { display: flex; flex-direction: column; gap: 14px; }
  .evt-card {
    background: var(--surface-soft); border: 1px solid var(--border-strong); border-left: 4px solid var(--gold);
    border-radius: 10px; padding: 15px 16px; break-inside: avoid;
  }
  .evt-card.dir-up { border-left-color: var(--up); }
  .evt-card.dir-down { border-left-color: var(--down); }
  .evt-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
  .evt-title { font-size: 15px; font-weight: 800; color: #f8fafc; margin: 0; }
  .evt-tags { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
  .evt-fact {
    background: var(--surface-deep); border: 1px solid var(--border); border-radius: 8px;
    padding: 9px 12px; font-size: 12.5px; color: var(--text); margin-bottom: 10px;
  }
  .commentary-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; margin-bottom: 10px; }
  .cm-box {
    background: rgba(15, 23, 34, 0.65); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
    font-size: 12px; color: var(--text-2);
  }
  .cm-lbl { font-size: 11px; font-weight: 800; color: var(--gold); margin-bottom: 4px; }

  .capsules { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
  .capsule {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 7px;
    background: var(--surface-deep); border: 1px solid var(--border); font-size: 11.5px; color: var(--text);
  }
  .risk-box {
    border: 1px solid var(--risk); background: var(--risk-soft); border-radius: 8px;
    padding: 9px 12px; margin-top: 9px; font-size: 12px; color: #fecaca;
  }
  .risk-title { font-weight: 800; color: #fca5a5; margin-bottom: 4px; }

  .val-panel {
    margin-top: 10px; border: 1px solid var(--gold-border); background: rgba(11, 17, 26, 0.85);
    border-radius: 9px; padding: 11px 13px;
  }
  .val-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  .val-scenarios { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; margin-bottom: 9px; }
  .val-sc {
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px;
  }
  .val-sc-lbl { font-size: 11px; color: var(--muted); font-weight: 700; }
  .val-sc-num { font-size: 16px; font-weight: 800; margin: 2px 0; }
  .val-sc-eq { font-size: 11px; color: var(--text-2); word-break: break-all; }
  .fact-assump-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; font-size: 11.5px; }
  .fa-box { background: var(--surface); border: 1px solid var(--border); border-radius: 7px; padding: 7px 10px; }
  .fa-title { font-weight: 800; margin-bottom: 4px; }

  .callout {
    padding: 10px 13px; border-radius: 9px; border: 1px solid var(--border);
    background: var(--surface-soft); font-size: 12.5px; color: var(--text-2);
  }
  .footer {
    text-align: center; font-size: 11.5px; color: var(--muted);
    padding: 16px 8px 0; border-top: 1px solid var(--border); margin-top: 18px; line-height: 1.65;
  }

  @media (max-width: 860px) {
    .kpi-grid, .commentary-grid, .val-scenarios, .fact-assump-grid { grid-template-columns: 1fr; }
  }
  @media print {
    body { background: #0f1722 !important; color: #edf2f8 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .util-bar { display: none !important; }
    .page { max-width: 100%; padding: 8px; }
    .hero, .kpi-card, .sec, .evt-card { box-shadow: none !important; break-inside: avoid; }
  }`;
}

/**
 * 3. 黑底《晚间调研纪要 & 三情景增量市值看板》零 CDN 离线单页 HTML
 * 配色规范：深蓝黑底 #0f1722 + 卡片 #16202e + 琥珀金 #e5b84b 点缀 + A 股红涨绿跌
 */
function renderEveningSentimentBriefHtml(payload = {}, _options = {}) {
  const board = payload.eveningBoard || payload.board || payload;
  const tradeDate = String(board.tradeDate || board.asOfDate || payload.asOfDate || formatBjtDate());
  const radar = Array.isArray(board.heatDivergenceRadar) ? board.heatDivergenceRadar : [];
  const cards = Array.isArray(board.eventCards) ? board.eventCards : [];
  const riskFeed = Array.isArray(board.riskHedgeFeed) ? board.riskHedgeFeed : [];
  const pit = board.pitAudit || {};
  const win = board.window || {};
  const periods = board.periodCounts || {};
  const divergentCount = board.divergenceAlertCount ?? radar.filter((r) => r.divergenceAlert).length;
  const riskCount = board.riskHedgeSummary?.totalRiskCount ?? riskFeed.length;
  const hardVetoCount = board.riskHedgeSummary?.hardVetoCount ?? riskFeed.filter((r) => r.hardVeto).length;

  const renderTierBadge = (tier, label) => {
    if (tier === 'A') return `<span class="badge b-cyan">${esc(label || 'A类·认知有根')}</span>`;
    if (tier === 'B') return `<span class="badge b-gold">${esc(label || 'B类·当日实证')}</span>`;
    return `<span class="badge b-muted">${esc(label || 'C类·纯筹码')}</span>`;
  };

  const renderValScenarioBox = (title, sc) => {
    if (!sc) return '';
    const dCap = numOrNull(sc.deltaCapYi);
    const dPct = numOrNull(sc.deltaCapPct);
    const cls = dCap === null ? 'muted' : dCap > 0 ? 'up' : dCap < 0 ? 'down' : 'gold';
    return `<div class="val-sc">
      <div class="val-sc-lbl">${esc(title)}</div>
      <div class="val-sc-num mono ${cls}">${
        dCap !== null ? `${dCap >= 0 ? '+' : ''}${dCap.toFixed(2)} 亿` : '—'
      } ${
        dPct !== null ? `<span style="font-size:12.5px">(${dPct >= 0 ? '+' : ''}${dPct.toFixed(2)}%)</span>` : ''
      }</div>
      <div class="val-sc-eq mono">${esc(sc.formulaDetail || '')}</div>
    </div>`;
  };

  const renderEventCardHtml = (card) => {
    const dir = String(card.direction || '关注');
    const dirCls = dir === '利好' ? 'dir-up' : dir === '利空' ? 'dir-down' : '';
    const dirBadge = dir === '利好' ? 'b-up' : dir === '利空' ? 'b-down' : 'b-gold';
    const sc = card.smartCommentary || {};
    const stocks = Array.isArray(card.relatedStocks) ? card.relatedStocks : [];
    const hedges = Array.isArray(card.riskHedges) ? card.riskHedges : [];
    const val = card.valuationResult || null;
    const sourceIds = Array.isArray(card.sourceIds) ? card.sourceIds : [];

    return `<article class="evt-card ${dirCls}">
      <div class="evt-head">
        <h3 class="evt-title">${esc(card.title || card.theme)}</h3>
        <div class="evt-tags">
          <span class="badge ${dirBadge}">${esc(dir)}</span>
          ${renderTierBadge(card.evidenceTier, card.tierLabel)}
          ${card.theme ? `<span class="badge b-muted">${esc(card.theme)}</span>` : ''}
          ${sourceIds.slice(0, 4).map((sid) => `<span class="badge b-muted mono">[${esc(sid)}]</span>`).join('')}
        </div>
      </div>

      ${card.materialSummary ? `<div class="evt-fact"><strong class="gold">材料摘要（客观事实）：</strong>${esc(card.materialSummary)}</div>` : ''}

      <div class="commentary-grid">
        <div class="cm-box"><div class="cm-lbl">① 边际增量</div><div>${esc(sc.marginalDelta || '—')}</div></div>
        <div class="cm-box"><div class="cm-lbl">② 产业链传导与映射</div><div>${esc(sc.industryTransmission || '—')}</div></div>
        <div class="cm-box"><div class="cm-lbl">③ 预期差与兑现冷水</div><div>${esc(sc.expectationGapAndRisk || '—')}</div></div>
      </div>

      ${
        stocks.length > 0
          ? `<div class="capsules">${stocks
              .map((st) => {
                const tel = st.telemetry || {};
                const pct = numOrNull(st.pct ?? tel.pct);
                return `<span class="capsule mono">
                  <strong>${esc(st.name || st.code)}</strong>
                  ${st.code ? `<span class="muted">${esc(st.code)}</span>` : ''}
                  ${pct !== null ? `<span class="${pctTone(pct)}">${fmtPct(pct)}</span>` : ''}
                  ${tel.capsuleText ? `<span class="gold">${esc(tel.capsuleText)}</span>` : ''}
                </span>`;
              })
              .join('')}</div>`
          : ''
      }

      ${
        hedges.length > 0
          ? `<div class="risk-box">
              <div class="risk-title">⚠ 同日风险 / 减持 / 问询 / 澄清公告并排冷水对冲（${hedges.length} 条）</div>
              ${hedges
                .map(
                  (h) =>
                    `<div style="margin-top:3px">• <strong>${esc(h.name || h.code || '相关标的')}</strong>：${esc(h.title)} <span class="badge b-risk mono">${esc(
                      (h.matchedKeywords || []).join(' / ') || '风险提示'
                    )}</span></div>`
                )
                .join('')}
            </div>`
          : ''
      }

      ${
        val
          ? `<div class="val-panel">
              <div class="val-head">
                <div><strong class="gold">四类分型三情景确定性算账 · ${esc(val.modelLabel || val.modelType)}</strong> ${
                  val.stockName ? `<span class="mono muted">${esc(val.stockName)} ${esc(val.stockCode || '')}</span>` : ''
                }</div>
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <span class="badge ${val.capVerified ? 'b-cyan' : 'b-risk'} mono">基准总市值：${(() => {
                    const baseCapNum =
                      val.baseMarketCapYi != null && val.baseMarketCapYi !== '' && Number.isFinite(Number(val.baseMarketCapYi))
                        ? Number(val.baseMarketCapYi)
                        : null;
                    return baseCapNum != null ? `${baseCapNum.toFixed(2)}亿 (${esc(val.capStatus || '')})` : '未校验(fail-closed)';
                  })()}</span>
                </div>
              </div>
              <div class="val-scenarios">
                ${renderValScenarioBox('悲观情景 (Pessimistic)', val.scenarios?.pessimistic)}
                ${renderValScenarioBox('中性情景 (Neutral)', val.scenarios?.neutral)}
                ${renderValScenarioBox('乐观情景 (Optimistic)', val.scenarios?.optimistic)}
              </div>
              <div class="fact-assump-grid">
                <div class="fa-box">
                  <div class="fa-title" style="color:var(--cyan)">公告披露事实（Disclosed Facts）</div>
                  ${(val.disclosedFacts || [])
                    .map((f) => `<div>• ${esc(f.label)}：<strong>${esc(f.value)}</strong>${f.sourceId ? ` <span class="mono muted">[${esc(f.sourceId)}]</span>` : ''}</div>`)
                    .join('') || '<div class="muted">见正文材料摘要</div>'}
                </div>
                <div class="fa-box">
                  <div class="fa-title gold">研究假设边界（Assumptions）</div>
                  ${(val.assumptions || [])
                    .map(
                      (a) =>
                        `<div>• ${esc(a.label)}：<span class="mono">${esc(a.pessimistic ?? '—')} / ${esc(a.neutral ?? '—')} / ${esc(a.optimistic ?? '—')}${esc(a.unit || '')}</span></div>`
                    )
                    .join('') || '<div class="muted">—</div>'}
                </div>
              </div>
              ${
                Array.isArray(val.warnings) && val.warnings.length > 0
                  ? `<div style="margin-top:6px;font-size:11.5px;color:#fca5a5">风控提示：${esc(val.warnings.join('；'))}</div>`
                  : ''
              }
            </div>`
          : ''
      }
    </article>`;
  };

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(tradeDate)} 晚间调研纪要 & 三情景增量市值看板 · 零CDN离线黑底版</title>
<style>${buildEveningDarkStyles()}</style>
</head>
<body>
  <div class="util-bar">
    <div class="util-nav">
      <span class="util-brand">二级投研 · 晚间调研纪要定价看板</span>
      <a class="nav-pill" href="#sec-radar">热度×涨跌背离雷达</a>
      <a class="nav-pill" href="#sec-events">核心催化事件卡</a>
      <a class="nav-pill" href="#sec-risks">同日风险冷水池</a>
      <a class="nav-pill" href="#sec-pit">PIT与口径审计</a>
    </div>
    <div>
      <button type="button" class="u-btn" onclick="window.print()">打印 / 存 PDF</button>
    </div>
  </div>

  <main class="page">
    <header class="hero">
      <div class="hero-kicker">
        <span class="badge b-gold mono">${esc(tradeDate)}</span>
        <span class="badge b-cyan">${esc(board.stageLabel || (board.stage === 'evening_complete' ? '晚间完整版' : '盘后初版'))}</span>
        <span class="badge b-muted mono">日切窗 ${esc(win.start ? win.start.slice(5, 16) : 'T-1 19:30')} → ${esc(win.end ? win.end.slice(5, 16) : 'T 19:30')}</span>
        ${board.llmDistilled ? '<span class="badge b-gold">单次 LLM 提纯 + 确定性算账</span>' : '<span class="badge b-muted">零 LLM 实时确定性层</span>'}
      </div>
      <h1>晚间调研纪要分析 & 机构舆情三情景定价看板</h1>
      <div class="hero-sub">${esc(board.boardHeadline || '24小时全天候催化去噪 · 舆情热度×盘面涨跌背离雷达 · 确定性四类分型增量市值测算（零外部 CDN 离线单页）')}</div>
    </header>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-lbl">日切三时段有效催化</div>
        <div class="kpi-val mono">${esc(String(board.poolMeta?.totalVisibleItems ?? pit.visibleCount ?? cards.length))} 条</div>
        <div class="kpi-sub mono">盘前 ${esc(String(periods.pre_market ?? 0))} · 盘中 ${esc(String(periods.intraday ?? 0))} · 盘后 ${esc(String(periods.post_market ?? 0))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">聚簇核心事件卡</div>
        <div class="kpi-val mono">${esc(String(cards.length))} 张</div>
        <div class="kpi-sub mono">A类有根 ${esc(String(board.poolMeta?.tierCounts?.A ?? 0))} · B类实证 ${esc(String(board.poolMeta?.tierCounts?.B ?? 0))} · C类筹码 ${esc(String(board.poolMeta?.tierCounts?.C ?? 0))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">预期差背离雷达命中</div>
        <div class="kpi-val mono gold">${esc(String(divergentCount))} 个方向</div>
        <div class="kpi-sub">热度前5 × 核心代表股收跌/显著跑输</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">同日风险 / 减持冷水对冲</div>
        <div class="kpi-val mono" style="color:${Number(riskCount) > 0 ? '#fca5a5' : 'var(--down)'}">${esc(String(riskCount))} 条</div>
        <div class="kpi-sub">HARD_VETO 硬红线命中 ${esc(String(hardVetoCount))} 条</div>
      </div>
    </section>

    <section id="sec-radar" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>一、舆情热度 TOP10 × 当日核心股涨跌幅背离雷达（零 LLM 确定性）</h2>
        <span class="sec-sub">高舆情密度 × 股价滞涨/回调 = 潜在预期差背离方向</span>
      </div>
      ${
        radar.length > 0
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>#</th><th>细分主线 / 题材</th><th>证据定性</th><th>舆情密度（提及/去重）</th><th>核心代表股与收盘涨跌</th><th class="num-r">代表股均幅</th><th>背离雷达判定</th></tr></thead>
              <tbody>${radar
                .map((r) => {
                  const avg = numOrNull(r.avgCorePct);
                  const stHtml = (r.coreStocks || [])
                    .slice(0, 4)
                    .map((s) => {
                      const p = numOrNull(s.pct);
                      return `<span class="mono" style="margin-right:6px">${esc(s.name)}${
                        p !== null ? `<span class="${pctTone(p)}">(${fmtPct(p)})</span>` : ''
                      }</span>`;
                    })
                    .join('');
                  return `<tr class="${r.divergenceAlert ? 'row-divergent' : ''}">
                    <td class="mono gold"><strong>${esc(String(r.rank ?? ''))}</strong></td>
                    <td><strong>${esc(r.theme)}</strong></td>
                    <td>${renderTierBadge(r.tier, r.tierLabel)}</td>
                    <td class="mono"><span class="heat-track"><span class="heat-fill" style="width:${Math.max(8, Math.min(100, Number(r.heatPct || 20)))}%"></span></span>${esc(String(r.mentionCount ?? 0))}次 / ${esc(String(r.dedupedCount ?? 0))}条</td>
                    <td>${stHtml || '<span class="muted">—</span>'}</td>
                    <td class="mono num-r ${pctTone(avg)}"><strong>${fmtPct(avg)}</strong></td>
                    <td>${
                      r.divergenceAlert
                        ? `<span class="badge b-gold">⚡ ${esc(r.divergenceBadge || '预期差背离雷达')}</span>`
                        : r.divergenceBadge
                        ? `<span class="badge b-up">${esc(r.divergenceBadge)}</span>`
                        : '<span class="muted">常规同步</span>'
                    }<div style="font-size:11.5px;margin-top:3px;color:var(--muted)">${esc(r.divergenceNote || '')}</div></td>
                  </tr>`;
                })
                .join('')}</tbody>
            </table></div>`
          : '<div class="callout">当日催化池暂无热度聚簇记录。</div>'
      }
    </section>

    <section id="sec-events" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-cyan"></span>二、Top ${cards.length} 核心催化事件卡、盘口遥测与三情景估值测算</h2>
        <span class="sec-sub">所有增量市值由确定性模型执行 · 严禁 LLM 心算 · 公告事实与研究假设物理分离</span>
      </div>
      ${cards.length > 0 ? `<div class="evt-list">${cards.map(renderEventCardHtml).join('')}</div>` : '<div class="callout">暂无核心催化事件卡。</div>'}
    </section>

    <section id="sec-risks" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar bar-risk"></span>三、同日减持 / 问询 / 异动澄清全量风险冷水池</h2>
        <span class="sec-sub">复用 contradiction-audit-engine HARD_VETO_CATALYST_RISK_RE 规则实时对冲</span>
      </div>
      ${
        riskFeed.length > 0
          ? `<div class="tbl-wrap"><table class="tbl">
              <thead><tr><th>级别</th><th>标的</th><th>风险公告 / 澄清标题</th><th>命中关键词</th><th>可见时点</th></tr></thead>
              <tbody>${riskFeed
                .slice(0, 25)
                .map(
                  (r) => `<tr>
                    <td><span class="badge ${r.hardVeto ? 'b-risk' : 'b-gold'}">${r.hardVeto ? 'HARD_VETO' : '风险提示'}</span></td>
                    <td><strong>${esc(r.name || '—')}</strong> <span class="mono muted">${esc(r.code || '')}</span></td>
                    <td>${esc(r.title)}</td>
                    <td class="mono">${esc((r.matchedKeywords || []).join(' / '))}</td>
                    <td class="mono muted">${esc(r.availableAt || '—')}</td>
                  </tr>`
                )
                .join('')}</tbody>
            </table></div>`
          : '<div class="callout">当日催化窗口内未检出 HARD_VETO 级减持/问询/澄清公告。</div>'
      }
    </section>

    <section id="sec-pit" class="sec">
      <div class="sec-head">
        <h2><span class="sec-bar"></span>四、PIT 防前视审计与口径边界说明</h2>
        <span class="sec-sub">严守 availableAt ≤ cutoff · 杜绝跨日未来数据前视污染</span>
      </div>
      <div class="callout mono">
        PIT 截止锚点：${esc(pit.pitCutoff || win.end || tradeDate)} ｜ 窗口内可见：${esc(String(pit.visibleCount ?? 0))} 条 ｜ 拦截未来/跨日条目：${esc(String(pit.filteredFutureCount ?? 0))} 条（其中 &gt;19:30 顺延次日 ${esc(String(pit.overflowNextDayCount ?? 0))} 条）｜ 聚簇引擎：${esc(board.poolMeta?.clusteringBackend || 'local')}
      </div>
    </section>

    <footer class="footer">
      <div>二级投研 · 三库工作台 · 晚间调研纪要定价看板（${esc(tradeDate)}）· 100% 离线单页 HTML（零外部 CDN · 深蓝黑底 #0f1722 + 琥珀金 #e5b84b）</div>
      <div style="margin-top:6px"><strong>合规免责声明：</strong>${esc(DISCLAIMER_TEXT)} ${esc(EXECUTION_BOUNDARY_TEXT)}</div>
    </footer>
  </main>
</body>
</html>`;
}

function normalizeBriefKind(kind) {
  const raw = String(kind || '').trim().toLowerCase();
  if (raw === 'three_channel' || raw === 'three-channel' || raw === 'threechannel') return 'three_channel';
  if (raw === 'bottom_diagnostics' || raw === 'bottom-diagnostics' || raw === 'bottomdiagnostics') return 'bottom_diagnostics';
  if (raw === 'evening_sentiment' || raw === 'evening-sentiment' || raw === 'evening_board' || raw === 'evening-board') return 'evening_sentiment';
  return '';
}

/**
 * 4. 导出离线单页简报并落盘（默认 PATHS.exportHtmlDir，可通过 options.exportDir / options.outputDir 覆写）
 */
function exportBriefHtmlToDisk(kind, payload = {}, options = {}) {
  const normKind = normalizeBriefKind(kind);
  if (!normKind) {
    throw new Error(`不支持的离线简报类型：${kind}（仅支持 three_channel | bottom_diagnostics | evening_sentiment）`);
  }

  const html =
    normKind === 'three_channel'
      ? renderThreeChannelBriefHtml(payload, options)
      : normKind === 'bottom_diagnostics'
      ? renderBottomDiagnosticsBriefHtml(payload, options)
      : renderEveningSentimentBriefHtml(payload, options);

  const dir = path.resolve(String(options.exportDir || options.outputDir || PATHS.exportHtmlDir));
  fs.mkdirSync(dir, { recursive: true });

  const dateTag =
    String(
      payload?.asOfDate ||
        payload?.tradeDate ||
        payload?.eveningBoard?.tradeDate ||
        payload?.scanResult?.asOfDate ||
        payload?.bottomDiagnostics?.asOfDate ||
        formatBjtDate()
    )
      .replace(/[^0-9A-Za-z_-]/g, '') || 'brief';

  let fileName;
  if (options.fileName) {
    const base = path.basename(String(options.fileName).trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    fileName = base.toLowerCase().endsWith('.html') ? base : `${base}.html`;
  } else {
    const suffix = options.suffix ? `_${String(options.suffix).replace(/[^0-9A-Za-z_\u4e00-\u9fa5-]/g, '')}` : '';
    const titlePart =
      normKind === 'three_channel'
        ? '三通道盘后决策简报'
        : normKind === 'bottom_diagnostics'
        ? '低温底部诊断简报'
        : '晚间调研纪要定价看板';
    fileName = `${dateTag}_${titlePart}${suffix}.html`;
  }

  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, html, 'utf8');

  return {
    ok: true,
    kind: normKind,
    fileName,
    fullPath,
    dir,
    sizeBytes: Buffer.byteLength(html, 'utf8'),
    html,
  };
}

module.exports = {
  renderThreeChannelBriefHtml,
  renderBottomDiagnosticsBriefHtml,
  renderEveningSentimentBriefHtml,
  exportBriefHtmlToDisk,
  buildSemiCircleGaugeSvg,
  buildPitHistorySvg,
};
