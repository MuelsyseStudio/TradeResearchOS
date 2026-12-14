'use strict';

/**
 * 投资速览 (Tear Sheet) 打印友好 HTML 渲染器
 *
 * 契约解耦原则：
 * - 严格只消费已通过结构校验的 form + analysisBrief + researchPacket，绝不二次杜撰结论；
 * - 自包含 A4 打印 CSS（@page、防孤标题、防表格跨页撕裂、利空统一使用克制深灰 #555555）；
 * - 内置结构预检状态徽章与合规去荐股化免责声明。
 */

const { validateJudgmentStructure, RESEARCH_DEPTH_TIERS, normalizeDepthTier } = require('./research-validator.cjs');

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toLines(text) {
  return String(text || '')
    .split(/\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function fmtNum(val, suffix = '') {
  const n = Number(val);
  if (!Number.isFinite(n)) return '待核';
  return `${n.toFixed(2)}${suffix}`;
}

/**
 * 财务金额统一量纲格式化：
 * 先乘以有效 unitScale（默认 1）还原为基准货币绝对额，再按币种安全折算并带清晰单位：
 * - USD: 除以 1e6，输出 $xxx.xxM / -$xxx.xxM
 * - CNY/RMB/CNH: 除以 1e8，输出 xx.xx亿元
 * - HKD: 除以 1e8，输出 xx.xx亿港元
 * - 其余明确币种: 除以 1e6，输出 xx.xxM <CUR>
 * - 未标明币种: 按量级安全输出（亿 / 万 / 原值），绝不虚增百万倍
 */
function formatFinancialMoney(rawVal, unitScale = 1, currency = '') {
  if (rawVal === null || rawVal === undefined || rawVal === '') return '待核';
  const num = Number(rawVal);
  if (!Number.isFinite(num)) return '待核';

  const parsedScale =
    unitScale === null || unitScale === undefined || unitScale === '' ? 1 : Number(unitScale);
  const effectiveScale = Number.isFinite(parsedScale) && parsedScale > 0 ? parsedScale : 1;
  const absAmount = num * effectiveScale;

  const rawCur = String(currency || '').trim().toUpperCase();
  const normCur = rawCur === 'RMB' || rawCur === 'CNH' ? 'CNY' : rawCur;

  const cleanZero = (v) => (Math.abs(v) < 0.005 ? 0 : v);

  if (normCur === 'USD') {
    const millions = cleanZero(absAmount / 1e6);
    return millions < 0 ? `-$${Math.abs(millions).toFixed(2)}M` : `$${millions.toFixed(2)}M`;
  }
  if (normCur === 'CNY') {
    const yi = cleanZero(absAmount / 1e8);
    return `${yi.toFixed(2)}亿元`;
  }
  if (normCur === 'HKD') {
    const yi = cleanZero(absAmount / 1e8);
    return `${yi.toFixed(2)}亿港元`;
  }
  if (normCur) {
    const millions = cleanZero(absAmount / 1e6);
    return `${millions.toFixed(2)}M ${normCur}`;
  }
  if (Math.abs(absAmount) >= 1e8) {
    const yi = cleanZero(absAmount / 1e8);
    return `${yi.toFixed(2)}亿`;
  }
  if (Math.abs(absAmount) >= 1e4) {
    const wan = cleanZero(absAmount / 1e4);
    return `${wan.toFixed(2)}万`;
  }
  const safe = cleanZero(absAmount);
  return safe.toFixed(2);
}

function renderTearSheetHtml({ form = {}, analysisBrief = null, researchPacket = null, depthTier = 'tear_sheet' } = {}) {
  const tier = normalizeDepthTier(depthTier || form.depthTier);
  const audit = validateJudgmentStructure(form, { depthTier: tier, analysisBrief });

  const target = form.target || researchPacket?.target?.name || '未命名标的';
  const dataCutoff = form.dataCutoff || researchPacket?.snapshot?.tradeDate || '';
  const score = form.score || '-';
  const marketState = form.marketState || '';
  const snap = researchPacket?.snapshot || null;
  const annualRows = Array.isArray(researchPacket?.companyAnnualUnified?.annual5Y)
    ? researchPacket.companyAnnualUnified.annual5Y
    : [];

  const bullLines = toLines(form.bullArgs);
  const bearLines = toLines(form.bearArgs);
  const hyps = Array.isArray(form.hypotheses) ? form.hypotheses.filter((h) => h && String(h.claim || '').trim()) : [];
  const catalysts = Array.isArray(analysisBrief?.catalysts) ? analysisBrief.catalysts.filter((c) => c && c.event) : [];
  const scenarios = analysisBrief?.scenarios || null;
  const excluded = Array.isArray(analysisBrief?.excludedAlternatives) ? analysisBrief.excludedAlternatives.filter(Boolean) : [];

  const fallbackCurrency =
    researchPacket?.companyAnnualUnified?.currency || researchPacket?.target?.currency || '';
  const annualTableRows = annualRows
    .map((r) => {
      const rowScale = r.unitScale ?? r.unit_scale ?? 1;
      const rowCurrency = r.currency || fallbackCurrency;
      const revenueVal = r.revenue;
      const netProfitVal = r.netProfitParent ?? r.net_profit_parent;
      const ocfVal = r.ocf;
      const gmVal = r.grossMarginPct ?? r.gross_margin_pct;
      const roeVal = r.roePct ?? r.roe_pct;
      return `<tr>
        <td>FY${esc(r.fiscalYear ?? r.fiscal_year ?? '')}<div class="sub">${esc(r.fiscalYearEnd || r.fiscal_year_end || '')}</div></td>
        <td class="num">${esc(formatFinancialMoney(revenueVal, rowScale, rowCurrency))}</td>
        <td class="num">${esc(formatFinancialMoney(netProfitVal, rowScale, rowCurrency))}</td>
        <td class="num">${esc(gmVal != null && gmVal !== '' && Number.isFinite(Number(gmVal)) ? `${Number(gmVal).toFixed(1)}%` : '待核')}</td>
        <td class="num">${esc(roeVal != null && roeVal !== '' && Number.isFinite(Number(roeVal)) ? `${Number(roeVal).toFixed(1)}%` : '待核')}</td>
        <td class="num">${esc(formatFinancialMoney(ocfVal, rowScale, rowCurrency))}</td>
        <td>${esc(r.sourceName || r.source_name || r.source || '财报档案')}</td>
      </tr>`;
    })
    .join('');

  const hypRows = hyps
    .map(
      (h, idx) => `<tr>
        <td><strong>H${idx + 1}</strong></td>
        <td>${esc(h.claim)}</td>
        <td>${esc(h.verifyMethod || '待核')}</td>
        <td>${esc(h.verifyDate || '待定')}</td>
        <td class="risk-text">${esc(h.falsifyCond || '待核')}</td>
      </tr>`
    )
    .join('');

  const catalystRows = catalysts
    .map(
      (c) => `<tr>
        <td><strong>${esc(c.date || c.window || '待定')}</strong></td>
        <td>${esc(c.event)}</td>
        <td>${esc(c.impact || c.watchPoint || '-')}</td>
      </tr>`
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${esc(target)} · 投资速览 (${esc(dataCutoff)})</title>
<style>
  @page { size: A4; margin: 14mm 13mm 14mm 13mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 0;
    font-family: "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: #16181d; background: #ffffff; font-size: 10.5pt; line-height: 1.52;
  }
  .sheet { max-width: 820px; margin: 0 auto; padding: 18px 20px 32px; }
  .toolbar {
    display: flex; justify-content: space-between; align-items: center; gap: 10px;
    padding: 8px 12px; margin-bottom: 14px; background: #f4f6f9; border: 1px solid #d9e0ea; border-radius: 6px;
    font-size: 12px;
  }
  .toolbar button {
    background: #1a365d; color: #fff; border: none; border-radius: 5px;
    padding: 6px 14px; font-size: 12px; cursor: pointer;
  }
  .header-bar {
    border-bottom: 2.5px solid #1a365d; padding-bottom: 10px; margin-bottom: 14px;
    display: flex; justify-content: space-between; align-items: flex-end; gap: 16px;
  }
  .header-title { font-size: 20pt; font-weight: 700; color: #102a43; margin: 0; letter-spacing: -0.01em; }
  .header-sub { font-size: 9.5pt; color: #52606d; margin-top: 4px; }
  .header-meta { text-align: right; font-size: 9pt; color: #52606d; white-space: nowrap; }
  .badge {
    display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 8.5pt; font-weight: 600;
    border: 1px solid #cbd2d9; background: #f8fafc; color: #334e68; margin-left: 6px;
  }
  .badge.ok { background: #ecfdf5; border-color: #6ee7b7; color: #065f46; }
  .badge.warn { background: #fffbeb; border-color: #fcd34d; color: #92400e; }
  .kpi-strip {
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 14px;
  }
  .kpi-box {
    border: 1px solid #e4e7eb; border-radius: 6px; padding: 7px 10px; background: #fafbfc;
  }
  .kpi-label { font-size: 8.2pt; color: #616e7c; }
  .kpi-val { font-size: 11.5pt; font-weight: 700; color: #102a43; margin-top: 2px; }
  section { margin-bottom: 14px; break-inside: avoid-page; }
  h2 {
    font-size: 11.5pt; font-weight: 700; color: #1a365d;
    border-left: 3.5px solid #1a365d; padding-left: 8px; margin: 0 0 8px 0;
    page-break-after: avoid; break-after: avoid;
  }
  .callout {
    background: #f8fafc; border: 1px solid #d9e2ec; border-radius: 6px; padding: 10px 12px;
  }
  .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .card {
    border: 1px solid #e4e7eb; border-radius: 6px; padding: 10px 12px; background: #fff;
  }
  .card h3 { font-size: 10pt; margin: 0 0 6px 0; color: #102a43; }
  .card.bear h3 { color: #4a5568; }
  ul.clean { margin: 0; padding-left: 16px; }
  ul.clean li { margin: 4px 0; }
  .risk-text { color: #555555; font-weight: 500; }
  table {
    width: 100%; border-collapse: collapse; font-size: 9pt; margin-top: 4px;
    break-inside: avoid;
  }
  th, td { border: 1px solid #d9e2ec; padding: 5px 7px; text-align: left; vertical-align: top; }
  th { background: #f0f4f8; color: #102a43; font-weight: 600; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .sub { font-size: 7.8pt; color: #7b8794; }
  .scenario-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .footer-disclaimer {
    margin-top: 18px; padding-top: 8px; border-top: 1px solid #cbd2d9;
    font-size: 8.2pt; color: #616e7c;
  }
  @media print {
    .toolbar { display: none !important; }
    .sheet { max-width: none; padding: 0; }
  }
</style>
</head>
<body>
  <div class="sheet">
    <div class="toolbar">
      <div>
        <strong>三库工作台 · ${esc(RESEARCH_DEPTH_TIERS[tier].label)}</strong>
        <span class="badge ${audit.ok ? 'ok' : 'warn'}">结构预检 ${audit.passCount}/${audit.totalCount}${audit.blockingCount > 0 ? ` · ${audit.blockingCount}项阻断` : ''}</span>
        <span class="badge">契约哈希 ${esc(audit.contentHash)}</span>
      </div>
      <button onclick="window.print()">打印 / 另存为 PDF</button>
    </div>

    <div class="header-bar">
      <div>
        <h1 class="header-title">${esc(target)}</h1>
        <div class="header-sub">${esc(marketState || '二级投研标的笔记')}</div>
      </div>
      <div class="header-meta">
        <div>数据截止日：<strong>${esc(dataCutoff || '待核')}</strong></div>
        <div>研判编号：${esc(form.recordKey || '草稿')} · 笔记标尺：${esc(score)}/10</div>
        <div>引用卡片：方法论 [${esc(form.methodIds || '无')}] · 认知 [${esc(form.cognitionIds || '无')}]</div>
      </div>
    </div>

    ${
      snap
        ? `<div class="kpi-strip">
      <div class="kpi-box"><div class="kpi-label">最新公开价</div><div class="kpi-val">${esc(snap.price != null ? snap.price : '待核')}</div></div>
      <div class="kpi-box"><div class="kpi-label">当日涨跌幅</div><div class="kpi-val">${esc(snap.pct != null ? `${Number(snap.pct).toFixed(2)}%` : '待核')}</div></div>
      <div class="kpi-box"><div class="kpi-label">PE / PB</div><div class="kpi-val">${esc(fmtNum(snap.peDynamic ?? snap.pe))} / ${esc(fmtNum(snap.pb))}</div></div>
      <div class="kpi-box"><div class="kpi-label">MA5 乖离率</div><div class="kpi-val">${esc(snap.bias5Pct != null ? `${Number(snap.bias5Pct).toFixed(2)}%` : '待核')}</div></div>
    </div>`
        : ''
    }

    <section>
      <h2>一、核心研究结论与公司所处阶段</h2>
      <div class="callout">
        ${analysisBrief?.companyStage ? `<p style="margin:0 0 6px 0;"><strong>阶段定位：</strong>${esc(analysisBrief.companyStage)}</p>` : ''}
        ${analysisBrief?.marketPricing ? `<p style="margin:0 0 6px 0;"><strong>市场隐含预期：</strong>${esc(analysisBrief.marketPricing)}</p>` : ''}
        <p style="margin:0;">${esc(form.conclusion || '（暂无核心结论）')}</p>
      </div>
    </section>

    <section>
      <h2>二、产业定位与竞争格局</h2>
      <div class="card">
        ${toLines(form.industryPosition).map((line) => `<p style="margin:4px 0;">${esc(line)}</p>`).join('') || '<p>待补充</p>'}
      </div>
    </section>

    ${
      annualTableRows
        ? `<section>
      <h2>三、近五年核心财务摘要（原始披露口径）</h2>
      <table>
        <thead>
          <tr><th>财年</th><th class="num">营收</th><th class="num">归母净利</th><th class="num">毛利率</th><th class="num">ROE</th><th class="num">经营现金流</th><th>来源</th></tr>
        </thead>
        <tbody>${annualTableRows}</tbody>
      </table>
    </section>`
        : ''
    }

    <section>
      <h2>${annualTableRows ? '四' : '三'}、多空逻辑对称对照（风险项以深灰标示）</h2>
      <div class="two-col">
        <div class="card">
          <h3>正面逻辑与硬数据支撑</h3>
          <ul class="clean">${bullLines.map((l) => `<li>${esc(l)}</li>`).join('') || '<li>待补充</li>'}</ul>
        </div>
        <div class="card bear">
          <h3>反面质疑与证伪风险</h3>
          <ul class="clean">${bearLines.map((l) => `<li class="risk-text">${esc(l)}</li>`).join('') || '<li class="risk-text">待补充</li>'}</ul>
        </div>
      </div>
    </section>

    ${
      scenarios && (scenarios.bull || scenarios.base || scenarios.bear)
        ? `<section>
      <h2>情景推演（乐观 / 中性 / 悲观）</h2>
      <div class="scenario-grid">
        <div class="card"><h3>乐观情景 (Bull)</h3><p style="margin:0;">${esc(scenarios.bull || '待核')}</p></div>
        <div class="card"><h3>中性情景 (Base)</h3><p style="margin:0;">${esc(scenarios.base || '待核')}</p></div>
        <div class="card bear"><h3>悲观情景 (Bear)</h3><p class="risk-text" style="margin:0;">${esc(scenarios.bear || '待核')}</p></div>
      </div>
    </section>`
        : ''
    }

    <section>
      <h2>交易结构观察与行为防错检视</h2>
      <div class="two-col">
        <div class="card">
          <h3>价量观察节点与双轨防守边界</h3>
          <p style="margin:0;">${esc(form.tradingStructure || '待补充')}</p>
        </div>
        <div class="card bear">
          <h3>认知偏差与行为检视</h3>
          <p style="margin:0;">${esc(form.behavioralCheck || '待补充')}</p>
          ${excluded.length ? `<div style="margin-top:6px;font-size:8.8pt;color:#52606d;"><strong>已排除替代解释：</strong>${esc(excluded.join('；'))}</div>` : ''}
        </div>
      </div>
    </section>

    <section>
      <h2>可证伪假设清单与跟踪锚</h2>
      <table>
        <thead>
          <tr><th style="width:42px;">编号</th><th>核心假设</th><th>验证方式</th><th style="width:110px;">验证时点</th><th>硬证伪条件</th></tr>
        </thead>
        <tbody>${hypRows || '<tr><td colspan="5">暂无假设</td></tr>'}</tbody>
      </table>
    </section>

    ${
      catalystRows
        ? `<section>
      <h2>关键催化与观察时间表</h2>
      <table>
        <thead><tr><th style="width:115px;">时间窗口</th><th>催化事件</th><th>验证看点</th></tr></thead>
        <tbody>${catalystRows}</tbody>
      </table>
    </section>`
        : ''
    }

    <div class="footer-disclaimer">
      <strong>合规与研究边界声明：</strong>本速览由三库工作台基于公开披露资料与个人投研笔记契约自动排版（契约哈希 ${esc(audit.contentHash)}），仅供研究记录、逻辑验证与风险对照使用，不构成任何证券买卖建议、投资评级或收益承诺。所有数据以原始公告与财报为准。
    </div>
  </div>
</body>
</html>`;

  return {
    ok: true,
    depthTier: tier,
    contentHash: audit.contentHash,
    structureAudit: audit,
    filename: `${String(target).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48)}_tearsheet_${dataCutoff || 'draft'}.html`,
    html,
  };
}

module.exports = {
  formatFinancialMoney,
  renderTearSheetHtml,
};
