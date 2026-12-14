'use strict';

const { chartEvidenceIds } = require('./judgment-chart-evidence.cjs');

/**
 * 确定性研判结构预检器（四维核验 · 无签票改字锁）
 *
 * 阻断（blocking）仅限真正破坏数据完整与真实边界的 4 类：
 * 1. 缺少目标标的或核心结论；
 * 2. 草稿标的与证据包股票代码/市场串标（EVIDENCE_TARGET_MISMATCH）或跨工作区/冲突证据引用；
 * 3. 数据截止日越界、历史回放混入晚于 dataCutoff 的未来行情/财报（EVIDENCE_AFTER_CUTOFF）或引用已撤销卡号（150/175）；
 * 4. 同口径指标存在明确数值偏离/正负反号（effectiveDriftCount > 0）且未显式传入 confirmKeepDrift: true
 *    （另：cn_commercial / partner 对外商业版保留荐股措辞 blocking，个人/研究版降为 warning）。
 *
 * 包外补充数字（unverifiedClaims）、N/A/TBD 占位词、多空条数不对称、假设待补充等均作为 warning/unverified 提示放行保存。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  computeEvidencePacketVersion,
  resolveJudgmentEvidencePacket,
  runJudgmentCaliberReconcile,
} = require('./reconcile-service.cjs');
const { parseIntelCutoff } = require('./phase3-intel-bridge.cjs');
const { getEditionInfo } = require('./edition.cjs');

const FOUR_DIM_RULE_VERSION = 'four-dim-v2.1.0';

const FOUR_DIM_DIMENSIONS = Object.freeze({
  logic_evidence: {
    id: 'logic_evidence',
    label: '逻辑/事实证据链',
    desc: '数据截止日合法性、占位符提示、有效卡片引用及硬数据支撑',
  },
  caliber_reconcile: {
    id: 'caliber_reconcile',
    label: '口径与数据核对',
    desc: '串联 reconcile-service.cjs 校验数值对账、监管红线、ETF 口径与标的/截点一致性',
  },
  risk_invalidation: {
    id: 'risk_invalidation',
    label: '风险与失效边界',
    desc: '多空对称平衡、可证伪假设与验证时点、双轨防守及失效边界',
  },
  conclusion_compliance: {
    id: 'conclusion_compliance',
    label: '结论与合规约束',
    desc: '标的与核心结论完整、商业版合规去荐股化提示',
  },
});

const FOUR_DIM_DIMENSION_IDS = Object.freeze(Object.keys(FOUR_DIM_DIMENSIONS));

function normalizeWorkspaceRootPath(workspaceRoot) {
  const raw = String(workspaceRoot || '').trim();
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync.native(resolved);
  } catch {
    // keep path.resolve result
  }
  const normalized = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function computeEvidenceVersion(researchPacket = null, explicitVersion = null) {
  return computeEvidencePacketVersion(researchPacket, explicitVersion);
}

const RESEARCH_DEPTH_TIERS = {
  quick: {
    id: 'quick',
    label: '快答速判',
    shortLabel: '快答',
    desc: '精简核心结论、关键矛盾与主要风险，节省 token，适合快速初筛',
  },
  tear_sheet: {
    id: 'tear_sheet',
    label: '投资速览 (Tear Sheet)',
    shortLabel: '投资速览',
    desc: '完整六节研判 + 结构化 analysisBrief 契约，支持导出 3–5 页打印版速览',
  },
  deep_pack: {
    id: 'deep_pack',
    label: '深度研究包',
    shortLabel: '深度研究',
    desc: '完整研判 + 营收分部与 DCF 驱动假设 + 三情景推演，联动导出真公式 .xlsx 估值底稿',
  },
};

function normalizeDepthTier(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (key === 'quick' || key === 'fast' || key === 'brief' || /快答|速判/.test(key)) return 'quick';
  if (key === 'deep_pack' || key === 'deep' || key === 'equity_report' || /深度|研报|模型/.test(key)) return 'deep_pack';
  return 'tear_sheet';
}

function todayShanghaiISO() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function splitBullets(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const lines = s.split(/\r?\n+/).map((l) => l.trim()).filter((l) => l.length >= 6);
  if (lines.length >= 2) return lines;
  const circled = s.split(/(?=[①②③④⑤⑥⑦⑧⑨⑩]|\d+[\.、\)）])/).map((x) => x.trim()).filter((x) => x.length >= 6);
  return circled.length > lines.length ? circled : lines;
}

function computeJudgmentContentHash(form = {}, analysisBrief = null, depthTier = 'tear_sheet') {
  const effectiveBrief = analysisBrief !== undefined && analysisBrief !== null
    ? analysisBrief
    : (form && typeof form.analysisBrief === 'object' ? form.analysisBrief : null);
  const canonical = {
    depthTier: normalizeDepthTier(depthTier || form?.depthTier),
    target: String(form.target || '').trim(),
    dataCutoff: String(form.dataCutoff || '').trim(),
    score: String(form.score ?? '').trim(),
    analysisDimension: String(form.analysisDimension || '').trim(),
    direction: String(form.direction || '').trim(),
    degradedDraft: Boolean(form.degradedDraft),
    isSimulation: Boolean(form.isSimulation),
    marketState: String(form.marketState || '').trim(),
    conclusion: String(form.conclusion || '').trim(),
    industryPosition: String(form.industryPosition || '').trim(),
    bullArgs: String(form.bullArgs || '').trim(),
    bearArgs: String(form.bearArgs || '').trim(),
    tradingStructure: String(form.tradingStructure || '').trim(),
    behavioralCheck: String(form.behavioralCheck || '').trim(),
    date: form.date || '', recordKey: form.recordKey || '',
    coreLogic: form.coreLogic || '', priceAnchor: form.priceAnchor || '', keyCatalysts: form.keyCatalysts || '',
    riskNote: form.riskNote || '', falsifiable: form.falsifiable || '',
    methodIds: String(form.methodIds || '').trim(),
    cognitionIds: String(form.cognitionIds || '').trim(),
    hypotheses: Array.isArray(form.hypotheses)
      ? form.hypotheses.map((h) => ({
          claim: String(h?.claim || '').trim(),
          verifyMethod: String(h?.verifyMethod || '').trim(),
          verifyDate: String(h?.verifyDate || '').trim(),
          falsifyCond: String(h?.falsifyCond || '').trim(),
          ...(h?.validation ? {validation:h.validation} : {}),
        }))
      : [],
    analysisBrief: effectiveBrief || null,
  };
  if (form.kbEvidenceManifest) canonical.kbEvidenceManifest = form.kbEvidenceManifest;
  const [chartId] = chartEvidenceIds(form);
  if (chartId) canonical.evidenceSnapshotId = chartId;
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

// Prompt leases are process-local, just like the manual prompt context.
// A restart requires a fresh prompt instead of silently trusting a client copy.
const promptSecret = crypto.randomBytes(32);
const signature = payload => crypto.createHmac('sha256', promptSecret).update(JSON.stringify(payload)).digest('hex');
function signKbEvidenceManifest({ workspaceRoot, ...evidence }) {
  const manifest = { ...evidence, schema:1, answerId:crypto.randomUUID(),
    workspace: workspaceRoot ? signature(normalizeWorkspaceRootPath(workspaceRoot)) : null };
  return { ...manifest, signature:signature(manifest) };
}

function checkKbEvidenceManifest(form, options) {
  const sealed = form.kbEvidenceManifest;
  if (!sealed) return []; // Existing manually composed forms have no model prompt.
  const { signature: mac, ...data } = sealed;
  const root = options.evidenceWorkspaceRoot || options.workspaceRoot;
  if (mac !== signature(data) || !Array.isArray(data.entries) ||
      (root && data.workspace && data.workspace !== signature(normalizeWorkspaceRootPath(root))) ||
      data.target !== form.target || data.dataCutoff !== form.dataCutoff) {
    return ['送模证据清单失效、被改动或与当前标的不符，请重新生成'];
  }
  const { isUsableCard, readCardVersions } = require('./kb/kb-replay.cjs');
  const entries = new Map(data.entries.filter(e => e.support && e.role === 'claim').map(e => [e.id,e]));
  const issues = [];
  const day = data.replayCutoff ? parseIntelCutoff(data.replayCutoff)?.day : todayShanghaiISO();
  let versions;
  for (const [prefix,kind,raw] of [['M','methodology',form.methodIds],['C','cognition',form.cognitionIds]]) {
    for (const id of String(raw || '').split(/[,，、/\s;；|]+/).filter(Boolean)) {
      const key = prefix + ':' + id;
      const row = entries.get(key);
      if (!row || !row.spanId || !row.revision || !row.textHash || (row.validUntil && row.validUntil < day)) {
        issues.push(key + ' 未送达或已失效');
        continue;
      }
      if (!options.getKbCardDetail) continue;
      // At commit the immutable revision, not just the card number, must match.
      if (data.replayCutoff && root) {
        versions ??= readCardVersions(path.join(root,'kb'), data.replayCutoff);
        if (versions.has(key)) {
          if (versions.get(key)?.sha256 !== row.revision) issues.push(key + ' 历史版本不符');
          continue;
        }
      }
      const card = options.getKbCardDetail(kind, id)?.item;
      if (!isUsableCard(card, day) || card.v2Meta?.fileSha256 !== row.revision) issues.push(key + ' 卡片已更新或失效');
    }
  }
  return issues;
}

function validateJudgmentStructure(form = {}, options = {}) {
  const depthTier = normalizeDepthTier(options.depthTier || form.depthTier);
  const analysisBrief = options.analysisBrief !== undefined ? options.analysisBrief : (form.analysisBrief || null);
  const researchPacket = options.researchPacket !== undefined ? options.researchPacket : (form.researchPacket || null);
  const evidencePacketId = options.evidencePacketId !== undefined ? options.evidencePacketId : (form.evidencePacketId ?? null);
  const evidenceRef = options.evidenceRef !== undefined ? options.evidenceRef : (form.evidenceRef ?? null);
  const researchPacketRef = options.researchPacketRef !== undefined ? options.researchPacketRef : (form.researchPacketRef ?? null);
  const sourceJobId = options.sourceJobId !== undefined ? options.sourceJobId : (form.sourceJobId ?? null);
  const explicitEvidenceVersion = options.evidenceVersion !== undefined ? options.evidenceVersion : (form.evidenceVersion ?? null);
  const evidenceWorkspaceRoot = options.evidenceWorkspaceRoot || options.workspaceRoot || null;
  const confirmKeepDrift = Boolean(options.confirmKeepDrift === true || form?.confirmKeepDrift === true);
  const todayStr = options.today || todayShanghaiISO();
  const checks = [];

  const add = (id, name, passed, severity, message, details = [], dimension = 'logic_evidence') => {
    checks.push({
      id,
      name,
      dimension: FOUR_DIM_DIMENSIONS[dimension] ? dimension : 'logic_evidence',
      passed: Boolean(passed),
      severity,
      message,
      details,
    });
  };

  const fullText = [
    form.target,
    form.marketState,
    form.conclusion,
    form.industryPosition,
    form.bullArgs,
    form.bearArgs,
    form.tradingStructure,
    form.behavioralCheck,
  ]
    .filter(Boolean)
    .join('\n');

  // 0. 结论与标的完整性（blocking）
  const hasTargetAndConclusion = Boolean(String(form.target || '').trim() && String(form.conclusion || '').trim());
  add(
    'target_and_conclusion_present',
    '标的与核心结论完备',
    hasTargetAndConclusion,
    'blocking',
    hasTargetAndConclusion ? '目标标的与核心结论均已填写' : '缺少目标标的或核心结论',
    [],
    'conclusion_compliance'
  );

  // 1. 数据截止日与防未来日期（blocking）
  const cutoff = String(form.dataCutoff || '').trim();
  const cutoffMatch = cutoff.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const reconcileOut = runJudgmentCaliberReconcile(form, researchPacket, {
    replayActive: options.replayActive,
    asOfDate: options.asOfDate,
    replayAsOfDate: options.replayAsOfDate,
    evidenceVersion: explicitEvidenceVersion,
    evidencePacketId,
    evidenceRef,
    researchPacketRef,
    sourceJobId,
    workspaceRoot: evidenceWorkspaceRoot,
    marketContext: options.marketContext,
    etfContext: options.etfContext,
    reviewDate: options.reviewDate,
    isEtfTarget: options.isEtfTarget,
    today: todayStr,
    dataCutoff: cutoffMatch ? cutoff : null,
    stockCode: options.stockCode || form.stockCode,
  });
  const maxAllowedDay = reconcileOut.replayCutoffDay && reconcileOut.replayCutoffDay < todayStr ? reconcileOut.replayCutoffDay : todayStr;
  const cutoffValid = Boolean(cutoffMatch && parseIntelCutoff(cutoff) && cutoff <= maxAllowedDay);
  const dataCutoffCheckIndex = checks.length;
  add(
    'data_cutoff',
    '数据截止日合法性',
    cutoffValid,
    'blocking',
    cutoffValid ? `数据截止日已锁定为 ${cutoff}` : `数据截止日缺失、格式不合法或晚于允许上界 ${maxAllowedDay} (${cutoff || '空'})`,
    [],
    'logic_evidence'
  );

  // 2. 合规去荐股化红线（仅 cn_commercial / partner 保持 blocking，personal / research 等降为 warning）
  const currentEdition = String(options.edition || getEditionInfo()?.edition || 'personal').trim().toLowerCase();
  const isStrictCommercialCompliance = ['cn_commercial', 'partner'].includes(currentEdition);
  const forbiddenAdvisorPatterns = [
    /(?:强烈推荐|首次覆盖给予买入|维持买入评级|给予增持评级|目标价(?:为|看至|上调至)?\s*[\d¥$])/,
    /(?:建议(?:立即|满仓|重仓)?(?:抄底|跟买|买入|加仓|卖出|清仓))/,
    /(?:必涨|稳赚|保本|翻倍保证)/,
  ];
  const advisorHits = [];
  for (const re of forbiddenAdvisorPatterns) {
    const m = fullText.match(re);
    if (m) advisorHits.push(m[0]);
  }
  add(
    'compliance_no_advice',
    '合规去荐股化红线',
    advisorHits.length === 0,
    isStrictCommercialCompliance ? 'blocking' : 'warning',
    advisorHits.length === 0
      ? '未检出荐股评级、目标价预测或收益承诺表述'
      : `包含个人目标价/操作计划表述（商业版/合作版外发需改写为客观研究观察）`,
    advisorHits,
    'conclusion_compliance'
  );

  // 3. 占位符提示（warning 放行保存）
  const placeholderHits = [];
  const placeholderRe = /\b(?:TBD|TODO|N\/A|FIXME)\b|待补充标的名称|\[insert|待填写/i;
  for (const [label, val] of [
    ['目标标的', form.target],
    ['核心结论', form.conclusion],
    ['正面论据', form.bullArgs],
    ['反面风险', form.bearArgs],
    ['交易结构', form.tradingStructure],
  ]) {
    if (placeholderRe.test(String(val || ''))) placeholderHits.push(label);
  }
  add(
    'no_placeholders',
    '无未填占位符',
    placeholderHits.length === 0,
    'warning',
    placeholderHits.length === 0 ? '正文未发现 TBD / N/A / 待补充占位符' : `以下字段含占位文本（可先保存后补齐）：${placeholderHits.join('、')}`,
    placeholderHits,
    'logic_evidence'
  );

  // 4. 多空论据平衡（warning 放行保存）
  const bullItems = splitBullets(form.bullArgs);
  const bearItems = splitBullets(form.bearArgs);
  const minBullets = depthTier === 'quick' ? 1 : 2;
  const bullBearBalanced = bullItems.length >= minBullets && bearItems.length >= minBullets;
  add(
    'bull_bear_balance',
    '多空论据对称平衡',
    bullBearBalanced,
    'warning',
    bullBearBalanced
      ? `正面 ${bullItems.length} 条 / 反面风险 ${bearItems.length} 条，满足平衡要求`
      : `当前正面 ${bullItems.length} 条、反面风险 ${bearItems.length} 条（${RESEARCH_DEPTH_TIERS[depthTier].shortLabel}档建议各 ≥ ${minBullets} 条）`,
    [],
    'risk_invalidation'
  );

  // 5. 证据来源 / 量化数字锚定（warning）
  const hasSourceOrGrade =
    /A级|B级|C级|年报|季报|公告|10-K|10-Q|财报|营收|毛利率|市盈率|PE|PB|同比|环比|卡\s*\d{3}|卡片\s*\d{3}|待核/i.test(fullText);
  add(
    'data_source_presence',
    '证据来源与硬数据支撑',
    hasSourceOrGrade,
    'warning',
    hasSourceOrGrade ? '正文包含财报/公告/证据等级或明确待核标注' : '正文缺少明确的数据来源、证据等级或财务量化锚',
    [],
    'logic_evidence'
  );

  // 6. 保留/已撤销卡片编号拦截（150 / 175）（blocking）
  const methodIdsStr = String(form.methodIds || '');
  const revokedHits = [];
  for (const bad of ['150', '175']) {
    if (new RegExp(`(?:^|[^\\d])${bad}(?:$|[^\\d])`).test(methodIdsStr)) revokedHits.push(bad);
  }
  add(
    'valid_card_refs',
    '方法论卡号防幻觉',
    revokedHits.length === 0,
    'blocking',
    revokedHits.length === 0 ? '未引用 150 保留号或 175 已撤销卡号' : `引用了无效/已撤销卡号：${revokedHits.join(', ')}`,
    revokedHits,
    'logic_evidence'
  );

  if (form.kbEvidenceManifest) {
    const problems = checkKbEvidenceManifest(form, options);
    add('kb_prompt_visibility', '本次送模证据及版本', !problems.length, 'blocking',
      problems.length ? problems.join('，') : '引用均在本次送模清单内', problems, 'logic_evidence');
  }

  // 6b. 口径与数值对账（仅串标/跨工作区/未来证据截点/未确认的明确同口径偏离触发 blocking；包外 unverified 降为 warning 放行）
  const externalDrift = Number(options.reconcile?.driftCount || 0);
  const effectiveDriftCount = Math.max(reconcileOut.driftCount || 0, externalDrift);
  const numericCheckedCount = Number(reconcileOut.numericCheckedCount || 0);
  const allUnverifiedClaims = Array.isArray(reconcileOut.unverifiedClaims) ? reconcileOut.unverifiedClaims : [];
  const hasEvidenceWorkspaceMismatch = Boolean(reconcileOut.evidenceWorkspaceMismatch);
  const hasEvidenceRefConflict = Boolean(reconcileOut.evidenceRefConflict);
  const hasEvidenceTargetMismatch = Boolean(reconcileOut.evidenceTargetMismatch);
  const hasEvidenceAfterCutoff = Boolean(reconcileOut.evidenceAfterCutoff);
  const cutoffViolationReasons = Array.isArray(reconcileOut.cutoffViolations)
    ? reconcileOut.cutoffViolations.map((v) => v.reason).filter(Boolean)
    : [];
  if (hasEvidenceAfterCutoff && checks[dataCutoffCheckIndex]) {
    checks[dataCutoffCheckIndex].passed = false;
    checks[dataCutoffCheckIndex].message = cutoffViolationReasons[0] || `证据无法按草稿 dataCutoff (${cutoff}) 核验`;
    checks[dataCutoffCheckIndex].details = cutoffViolationReasons;
  }

  const hasUnconfirmedDrift = effectiveDriftCount > 0 && !confirmKeepDrift;
  const hasConfirmedDrift = effectiveDriftCount > 0 && confirmKeepDrift;
  const hasBlockingReconcile =
    hasEvidenceWorkspaceMismatch ||
    hasEvidenceRefConflict ||
    hasEvidenceTargetMismatch ||
    hasEvidenceAfterCutoff ||
    hasUnconfirmedDrift;
  const hasUnverifiedNotes = !hasBlockingReconcile && Boolean(reconcileOut.hasValidEvidencePacket) && allUnverifiedClaims.length > 0;
  const reconcilePassed = !hasBlockingReconcile && !hasConfirmedDrift && !hasUnverifiedNotes;
  const reconcileSeverity = hasBlockingReconcile ? 'blocking' : 'warning';

  const driftDetails = (reconcileOut.items || [])
    .filter((i) => i.status === 'drift')
    .map((i) => {
      const loc = i.fieldLabel || i.field || '';
      const pos = Number.isInteger(i.matchIndex) ? `@${i.matchIndex}` : '';
      const snip = i.snippet ? `「${i.snippet}」` : '';
      return `${loc ? `[${loc}${pos}] ` : ''}${i.metricLabel}${snip}: ${i.diffText}`;
    });
  if (hasEvidenceWorkspaceMismatch || hasEvidenceRefConflict) {
    driftDetails.push(
      reconcileOut.evidenceError ||
        `证据引用与服务端登记记录不一致或归属工作区冲突（${reconcileOut.evidenceErrorCode || 'EVIDENCE_REF_MISMATCH'}）`
    );
  } else if (hasEvidenceTargetMismatch) {
    driftDetails.push(
      reconcileOut.evidenceTargetError ||
        '草稿标的与证据包标的不一致，严禁使用另一只股票或跨市场证据包（EVIDENCE_TARGET_MISMATCH）'
    );
  } else if (hasEvidenceAfterCutoff) {
    driftDetails.push(...cutoffViolationReasons);
  } else if (hasUnverifiedNotes) {
    for (const uv of allUnverifiedClaims) {
      const loc = uv.fieldLabel || uv.field || '';
      const pos = Number.isInteger(uv.matchIndex) ? `@${uv.matchIndex}` : '';
      driftDetails.push(`${loc ? `[${loc}${pos}] ` : ''}待核数值「${uv.snippet}」: ${uv.diffText || '包外补充数字，不计入已核验分母'}`);
    }
  }

  let reconcileMessage;
  if (hasEvidenceWorkspaceMismatch) {
    reconcileMessage = reconcileOut.evidenceError || '证据引用归属工作区与当前工作区不一致（WORKSPACE_MISMATCH）';
  } else if (hasEvidenceRefConflict) {
    reconcileMessage = reconcileOut.evidenceError || '内联证据包与服务端登记证据引用不一致（EVIDENCE_REF_MISMATCH）';
  } else if (hasEvidenceTargetMismatch) {
    reconcileMessage = reconcileOut.evidenceTargetError || '草稿标的与证据包标的不一致（EVIDENCE_TARGET_MISMATCH）';
  } else if (hasEvidenceAfterCutoff) {
    reconcileMessage = cutoffViolationReasons[0] || `证据包中存在晚于草稿 dataCutoff (${cutoff}) 或缺披露日的行情/财报（EVIDENCE_AFTER_CUTOFF）`;
  } else if (hasUnconfirmedDrift) {
    reconcileMessage = `对账检出 ${effectiveDriftCount} 处同口径偏离/违规（${driftDetails.slice(0, 2).join('；')}），请修正或传 confirmKeepDrift=true 确认保留`;
  } else if (hasConfirmedDrift) {
    reconcileMessage = `已确认保留 ${effectiveDriftCount} 处数值偏差（confirmKeepDrift=true）`;
  } else if (hasUnverifiedNotes) {
    reconcileMessage = `含 ${allUnverifiedClaims.length} 处包外/待核补充数字（${allUnverifiedClaims.slice(0, 3).map((u) => `「${u.snippet}」`).join('、')}），已记入 unverifiedClaims 放行保存`;
  } else if (reconcileOut.checkedCount > 0) {
    reconcileMessage = `口径与实盘对账通过（已核 ${reconcileOut.checkedCount} 项，其中数值核验 ${numericCheckedCount} 项，0 漂移）`;
  } else {
    reconcileMessage = '未检出数值漂移、监管红线遗漏或 ETF 越权推论';
  }

  add(
    'reconcile_numeric_consistency',
    '口径与数值对账零漂移',
    reconcilePassed,
    reconcileSeverity,
    reconcileMessage,
    driftDetails,
    'caliber_reconcile'
  );

  // 7. 可证伪假设完备度（warning）
  const hyps = Array.isArray(form.hypotheses) ? form.hypotheses : [];
  const completeHyps = hyps.filter(
    (h) =>
      h &&
      String(h.claim || '').trim().length >= 4 &&
      String(h.verifyMethod || '').trim().length >= 3 &&
      !/待补充|TBD/i.test(String(h.verifyMethod || '')) &&
      String(h.verifyDate || '').trim().length >= 2 &&
      String(h.falsifyCond || '').trim().length >= 4 &&
      !/待补充|TBD/i.test(String(h.falsifyCond || ''))
  );
  const minHyps = depthTier === 'quick' ? 1 : 2;
  add(
    'falsifiable_hypotheses',
    '可证伪假设与验证日期',
    completeHyps.length >= minHyps,
    'warning',
    completeHyps.length >= minHyps
      ? `已完成 ${completeHyps.length} 条含验证方式、时点与硬证伪条件的假设`
      : `完整可证伪假设当前 ${completeHyps.length} 条（建议 ≥ ${minHyps} 条，可保存后继续完善）`,
    [],
    'risk_invalidation'
  );

  if (depthTier !== 'quick') {
    const hasQualitySignal = /现金流|OCF|FCF|毛利率|净利率|ROE|扣非|资产负债率|应收|存货|待核/i.test(
      `${form.industryPosition || ''}\n${form.bullArgs || ''}\n${form.bearArgs || ''}`
    );
    add(
      'earnings_quality_signal',
      '盈利质量与现金流检验',
      hasQualitySignal,
      'warning',
      hasQualitySignal ? '已覆盖现金流/毛利率/ROE/盈利质量或标注待核' : '缺少经营现金流、毛利率或盈利质量核验信号',
      [],
      'logic_evidence'
    );

    const tsText = String(form.tradingStructure || '');
    const hasDualTrack =
      /(?:持仓|持有|已有|防守|止损|MA5|MA20|2N)/.test(tsText) &&
      /(?:新开仓|追高|回踩|分歧|证伪|破位|边界)/.test(tsText);
    add(
      'dual_track_structure',
      '双轨交易结构与证伪边界',
      hasDualTrack,
      'warning',
      hasDualTrack ? '交易结构区分了持仓防守观察与新开仓/破位证伪边界' : '建议在交易结构中明确区分“已有持仓防守观察”与“新开仓/破位边界”',
      [],
      'risk_invalidation'
    );

    const briefCatalysts = Array.isArray(analysisBrief?.catalysts) ? analysisBrief.catalysts.filter((c) => c && c.event) : [];
    const datedHypCount = completeHyps.filter((h) => /\d{4}[-年/.]\d{1,2}|Q[1-4]|季报|年报|\d+\s*个?交易日|未来\d+/.test(String(h.verifyDate || ''))).length;
    const hasCatalysts = briefCatalysts.length >= 2 || datedHypCount >= 1;
    add(
      'catalyst_timeline',
      '带时间节点的催化/验证锚',
      hasCatalysts,
      'warning',
      hasCatalysts
        ? `已具备 ${Math.max(briefCatalysts.length, datedHypCount)} 项带明确时间窗口的催化或验证锚`
        : '建议补充至少 2 个带具体日期或财报窗口的催化/验证节点',
      [],
      'risk_invalidation'
    );
  }

  if (depthTier === 'deep_pack') {
    const scenarios = analysisBrief?.scenarios || {};
    const has3Scenarios = Boolean(scenarios.bull && scenarios.base && scenarios.bear);
    add(
      'three_scenarios',
      '三情景推演（乐观/中性/悲观）',
      has3Scenarios,
      'warning',
      has3Scenarios ? '已输出 Bull / Base / Bear 三情景推演' : '深度研究包缺少完整的乐观/中性/悲观三情景对照',
      [],
      'risk_invalidation'
    );

    const altList = Array.isArray(analysisBrief?.excludedAlternatives) ? analysisBrief.excludedAlternatives.filter(Boolean) : [];
    add(
      'excluded_alternatives',
      '替代解释排除记录',
      altList.length >= 1,
      'warning',
      altList.length >= 1 ? `已记录 ${altList.length} 条明确排除的替代解释` : '深度研究包建议补充至少 1 条“已排除的替代解释”以防确认偏误',
      [],
      'logic_evidence'
    );

    const vd = analysisBrief?.valuationDrivers || {};
    const hasDrivers =
      Number.isFinite(Number(vd.revenueGrowthY1Pct)) ||
      Number.isFinite(Number(vd.waccPct)) ||
      Number.isFinite(Number(vd.terminalGrowthPct));
    add(
      'valuation_drivers_contract',
      '估值模型驱动参数契约',
      hasDrivers,
      'warning',
      hasDrivers ? '已提取营收增速/WACC/永续增速等驱动参数，可直接导入真公式 .xlsx 估值底稿' : '未提供结构化估值驱动参数（导出 .xlsx 时将自动回退至历史财报基准默认值）',
      [],
      'caliber_reconcile'
    );
  }

  const dimensions = {};
  for (const dimId of FOUR_DIM_DIMENSION_IDS) {
    const dimChecks = checks.filter((c) => c.dimension === dimId);
    const dimBlocking = dimChecks.filter((c) => !c.passed && c.severity === 'blocking');
    const dimWarning = dimChecks.filter((c) => !c.passed && c.severity === 'warning');
    dimensions[dimId] = {
      id: dimId,
      label: FOUR_DIM_DIMENSIONS[dimId].label,
      ok: dimBlocking.length === 0,
      totalCount: dimChecks.length,
      passCount: dimChecks.filter((c) => c.passed).length,
      blockingCount: dimBlocking.length,
      warningCount: dimWarning.length,
      checkIds: dimChecks.map((c) => c.id),
    };
  }

  const blockingFailures = checks.filter((c) => !c.passed && c.severity === 'blocking');
  const warningFailures = checks.filter((c) => !c.passed && c.severity === 'warning');
  const passCount = checks.filter((c) => c.passed).length;
  const contentHash = computeJudgmentContentHash(form, analysisBrief, depthTier);
  const evidenceVersion = reconcileOut.evidenceVersion;
  const checkedAt = new Date().toISOString();

  const audit = {
    ok: blockingFailures.length === 0,
    ruleVersion: FOUR_DIM_RULE_VERSION,
    depthTier,
    depthLabel: RESEARCH_DEPTH_TIERS[depthTier].label,
    checkedAt,
    contentHash,
    draftHash: contentHash,
    evidenceVersion,
    evidencePacketId: reconcileOut.evidencePacketId || null,
    confirmKeepDrift,
    unverifiedClaims: allUnverifiedClaims,
    unverifiedClaimCount: allUnverifiedClaims.length,
    dimensions,
    reconcile: reconcileOut,
    totalCount: checks.length,
    passCount,
    blockingCount: blockingFailures.length,
    warningCount: warningFailures.length,
    checks,
  };

  if (options.workspaceRoot) {
    audit.precheckTicket = createFourDimPrecheckTicket(audit, {
      workspaceRoot: options.workspaceRoot,
      researchPacket,
      evidencePacketId: reconcileOut.evidencePacketId || evidencePacketId || null,
      evidenceRef,
      researchPacketRef,
      sourceJobId,
      evidenceVersion,
      confirmKeepDrift,
    });
  }

  return audit;
}

function computeTicketDigest(ticketCore) {
  return crypto.createHash('sha256').update(JSON.stringify(ticketCore)).digest('hex').slice(0, 24);
}

function createFourDimPrecheckTicket(auditOrForm, options = {}) {
  const audit =
    auditOrForm && typeof auditOrForm === 'object' && auditOrForm.dimensions && auditOrForm.contentHash
      ? auditOrForm
      : validateJudgmentStructure(auditOrForm || {}, {
          ...options,
          workspaceRoot: undefined,
          evidenceWorkspaceRoot: options.workspaceRoot,
        });
  const workspaceRoot = normalizeWorkspaceRootPath(options.workspaceRoot);
  if (!workspaceRoot) {
    throw Object.assign(new Error('签发四维预检票据必须绑定有效的 workspaceRoot'), {
      code: 'WORKSPACE_MISMATCH',
      statusCode: 400,
    });
  }
  const resolvedEv = resolveJudgmentEvidencePacket(options.researchPacket ?? null, {
    evidencePacketId: options.evidencePacketId ?? audit.evidencePacketId ?? null,
    evidenceRef: options.evidenceRef ?? null,
    researchPacketRef: options.researchPacketRef ?? null,
    sourceJobId: options.sourceJobId ?? null,
    workspaceRoot,
    evidenceVersion: options.evidenceVersion ?? null,
  });
  const evidenceVersion = resolvedEv.ok
    ? resolvedEv.evidenceVersion
    : resolvedEv.workspaceMismatch || resolvedEv.refConflict
    ? 'invalid_ref'
    : options.evidenceVersion !== undefined && options.evidenceVersion !== null
    ? computeEvidenceVersion(null, options.evidenceVersion)
    : audit.evidenceVersion || 'none';

  const dimsStatus = {};
  for (const id of FOUR_DIM_DIMENSION_IDS) dimsStatus[id] = Boolean(audit.dimensions?.[id]?.ok);
  const hasEvidenceTargetMismatch = Boolean(audit.reconcile?.evidenceTargetMismatch);
  const hasEvidenceAfterCutoff = Boolean(audit.reconcile?.evidenceAfterCutoff);
  if (resolvedEv.workspaceMismatch || resolvedEv.refConflict || hasEvidenceTargetMismatch || hasEvidenceAfterCutoff) {
    dimsStatus.caliber_reconcile = false;
  }
  const allDimsOk = FOUR_DIM_DIMENSION_IDS.every((id) => dimsStatus[id]);
  const keepDrift = Boolean(audit.confirmKeepDrift || options.confirmKeepDrift);
  const ticketCore = {
    ticketVersion: 1,
    ruleVersion: audit.ruleVersion || FOUR_DIM_RULE_VERSION,
    draftHash: audit.draftHash || audit.contentHash,
    evidenceVersion,
    ...(resolvedEv.ok && resolvedEv.evidencePacketId ? { evidencePacketId: resolvedEv.evidencePacketId } : {}),
    workspaceRoot,
    depthTier: audit.depthTier || 'tear_sheet',
    dimensions: dimsStatus,
    ok: Boolean(
      audit.ok &&
        allDimsOk &&
        ((audit.reconcile?.driftCount || 0) === 0 || keepDrift) &&
        !resolvedEv.workspaceMismatch &&
        !resolvedEv.refConflict &&
        !hasEvidenceTargetMismatch &&
        !hasEvidenceAfterCutoff
    ),
    blockingCount: Number(audit.blockingCount || 0),
    reconcileDriftCount: Number(audit.reconcile?.driftCount || 0),
    issuedAt: audit.checkedAt || new Date().toISOString(),
  };
  return { ...ticketCore, ticketDigest: computeTicketDigest(ticketCore) };
}

function runFourDimPrecheck(form = {}, options = {}) {
  const audit = validateJudgmentStructure(form, {
    ...options,
    workspaceRoot: undefined,
    evidenceWorkspaceRoot: options.workspaceRoot,
  });
  const ticket = options.workspaceRoot
    ? createFourDimPrecheckTicket(audit, {
        workspaceRoot: options.workspaceRoot,
        researchPacket: options.researchPacket ?? form.researchPacket ?? null,
        evidencePacketId: options.evidencePacketId ?? form.evidencePacketId ?? audit.evidencePacketId ?? null,
        evidenceRef: options.evidenceRef ?? form.evidenceRef ?? null,
        researchPacketRef: options.researchPacketRef ?? form.researchPacketRef ?? null,
        sourceJobId: options.sourceJobId ?? form.sourceJobId ?? null,
        evidenceVersion: options.evidenceVersion ?? form.evidenceVersion ?? null,
        confirmKeepDrift: options.confirmKeepDrift ?? form.confirmKeepDrift,
      })
    : null;
  return {
    ...audit,
    ticket,
    precheckTicket: ticket?.ok ? ticket : null,
  };
}

/**
 * 落盘核验兼容入口：不再强制要求预检票据，也不再比对 DRAFT_HASH_MISMATCH / EVIDENCE_VERSION_MISMATCH；
 * 仅保留跨工作区保护（WORKSPACE_MISMATCH）与实时结构/对账阻断项检查。
 */
function verifyFourDimPrecheckTicket(ticket, context = {}) {
  const expectedRoot = normalizeWorkspaceRootPath(context.workspaceRoot);
  if (ticket && typeof ticket === 'object' && !Array.isArray(ticket) && ticket.workspaceRoot) {
    const ticketRoot = normalizeWorkspaceRootPath(ticket.workspaceRoot);
    if (!expectedRoot || !ticketRoot || ticketRoot !== expectedRoot) {
      return {
        ok: false,
        code: 'WORKSPACE_MISMATCH',
        statusCode: 409,
        error: '预检上下文归属工作区与当前写入工作区不一致，禁止跨工作区串写（WORKSPACE_MISMATCH）',
        details: { ticketWorkspaceRoot: ticketRoot || null, expectedWorkspaceRoot: expectedRoot || null },
      };
    }
  }

  const form = context.form || {};
  const depthTier = normalizeDepthTier(context.depthTier || form.depthTier || ticket?.depthTier);
  const analysisBrief = context.analysisBrief !== undefined ? context.analysisBrief : (form.analysisBrief || null);
  const researchPacket = context.researchPacket !== undefined ? context.researchPacket : (form.researchPacket || null);
  const evidencePacketId = context.evidencePacketId !== undefined ? context.evidencePacketId : (form.evidencePacketId ?? null);
  const evidenceRef = context.evidenceRef !== undefined ? context.evidenceRef : (form.evidenceRef ?? null);
  const researchPacketRef = context.researchPacketRef !== undefined ? context.researchPacketRef : (form.researchPacketRef ?? null);
  const sourceJobId = context.sourceJobId !== undefined ? context.sourceJobId : (form.sourceJobId ?? null);
  const explicitEvidenceVersion = context.evidenceVersion !== undefined ? context.evidenceVersion : (form.evidenceVersion ?? null);
  const resolvedEv = resolveJudgmentEvidencePacket(researchPacket, {
    evidencePacketId,
    evidenceRef,
    researchPacketRef,
    sourceJobId,
    workspaceRoot: expectedRoot,
    evidenceVersion: explicitEvidenceVersion,
  });
  if (resolvedEv.workspaceMismatch) {
    return {
      ok: false,
      code: 'WORKSPACE_MISMATCH',
      statusCode: 409,
      error: resolvedEv.error || '证据数据包引用归属工作区与当前写入工作区不一致（WORKSPACE_MISMATCH）',
      details: resolvedEv.details || { evidencePacketId: resolvedEv.evidencePacketId || null, expectedWorkspaceRoot: expectedRoot },
    };
  }
  if (resolvedEv.refConflict) {
    return {
      ok: false,
      code: resolvedEv.errorCode || 'EVIDENCE_REF_MISMATCH',
      statusCode: 409,
      error: resolvedEv.error || '内联证据包与服务端登记证据引用不一致（EVIDENCE_REF_MISMATCH）',
      details: resolvedEv.details || null,
    };
  }

  const liveAudit = validateJudgmentStructure(form, {
    depthTier,
    analysisBrief,
    researchPacket: resolvedEv.packet,
    evidencePacketId: resolvedEv.evidencePacketId,
    evidenceRef,
    researchPacketRef,
    sourceJobId: resolvedEv.sourceJobId || sourceJobId,
    evidenceVersion: explicitEvidenceVersion,
    evidenceWorkspaceRoot: expectedRoot,
    confirmKeepDrift: Boolean(context.confirmKeepDrift === true || form?.confirmKeepDrift === true),
    edition: context.edition,
    today: context.today,
    marketContext: context.marketContext,
    etfContext: context.etfContext,
    reviewDate: context.reviewDate,
    isEtfTarget: context.isEtfTarget,
  });
  if (!liveAudit.ok) {
    const failedChecks = liveAudit.checks.filter((c) => !c.passed && c.severity === 'blocking');
    return {
      ok: false,
      code: liveAudit.reconcile?.evidenceErrorCode || 'FOUR_DIM_PRECHECK_REQUIRED',
      statusCode: 422,
      error: `落盘前核心结构与口径核验未通过（${failedChecks.map((c) => `${c.name}: ${c.message}`).join('；')}）`,
      details: {
        blockingCount: liveAudit.blockingCount,
        reconcileDriftCount: liveAudit.reconcile?.driftCount || 0,
        failedChecks: failedChecks.map((c) => ({ id: c.id, dimension: c.dimension, name: c.name, message: c.message })),
      },
      audit: liveAudit,
    };
  }

  return {
    ok: true,
    ruleVersion: FOUR_DIM_RULE_VERSION,
    draftHash: liveAudit.draftHash,
    evidenceVersion: resolvedEv.evidenceVersion,
    workspaceRoot: expectedRoot,
    depthTier,
    dimensions: liveAudit.dimensions,
    reconcile: liveAudit.reconcile,
    audit: liveAudit,
    verifiedAt: liveAudit.checkedAt,
  };
}

module.exports = {
  signKbEvidenceManifest,
  checkKbEvidenceManifest,
  FOUR_DIM_RULE_VERSION,
  FOUR_DIM_DIMENSIONS,
  FOUR_DIM_DIMENSION_IDS,
  RESEARCH_DEPTH_TIERS,
  normalizeDepthTier,
  normalizeWorkspaceRootPath,
  computeEvidenceVersion,
  computeJudgmentContentHash,
  computeDraftHash: computeJudgmentContentHash,
  validateJudgmentStructure,
  createFourDimPrecheckTicket,
  runFourDimPrecheck,
  verifyFourDimPrecheckTicket,
};
