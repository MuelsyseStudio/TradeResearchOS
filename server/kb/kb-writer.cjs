'use strict';

const { checkJudgmentChartEvidence } = require('../judgment-chart-evidence.cjs');

const { formatAnchorTable } = require('../daily-review-anchors.cjs');
const { prepareDailyWindows, formatRules } = require('../daily-review-window-service.cjs');

/**
 * KB v2 单卡原子写库变更计划器
 *
 * 在 PATHS.kbMode === 'v2' 时接管所有卡片与冲突变更：
 * - 新增/增订/修订/撤销/删除方法论卡、认知卡、冲突卡均精准落在单个 cards/<kind>/<ID>.md 文件上；
 * - 复盘可信度调整与日度复盘联动直接向 events/review-log.jsonl 追加结构化事件，告别重写 599KB 大文件；
 * - 台账研判与日度复盘正文继续安全写入 现行三库/研判与复盘台账.md；
 * - 完整支持 batch.commitOperations 多步内存虚拟串联 + 精准单卡 Diff 预览 + 乐观锁 baseHashes + 原子快照回滚。
 */

const fs = require('node:fs');
const edits = require('./kb-edits.cjs');
const { readWater } = require('./kb-identities.cjs');
const { validateCandidate, candidateFields, amendmentSource, parseTargetId, explicitGrade, candidateScore } = require('./kb-candidate.cjs');

function recordAmendmentSource(fm, payload, date) {
  const source = amendmentSource(payload);
  if (!source) return;
  if (fm.amendment_sources != null && !Array.isArray(fm.amendment_sources)) {
    throw new Error('增订来源历史格式异常，须先核对原卡。');
  }
  fm.amendment_sources = [...(fm.amendment_sources || []), { ...source, recorded_date: date }];
}
const path = require('node:path');
const { parseFrontmatter, stringifyFrontmatter, parseYamlLines, serializeYamlBlock } = require('./kb-yaml.cjs');
const { extractEntities, inferMethodTaxonomy, inferCognitionTopicsAndNodes } = require('./kb-taxonomy.cjs');
const {
  extractRefs,
  extractEvidenceGrades,
  computeCognitionTtl,
} = require('./kb-migrator.cjs');
const { extractBodySection } = require('./kb-sqlite.cjs');
const { isValidCalendarDate } = require('../judgment-tracker.cjs');

function pad3(n) {
  return String(Number(n)).padStart(3, '0');
}

function pad2(n) {
  return String(Number(n)).padStart(2, '0');
}

function addDaysISO(isoDate, days) {
  if (!isValidCalendarDate(isoDate)) return null;
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function makeBackupFileName(relLabel) {
  return String(relLabel || 'file')
    .replace(/[\\/]+/g, '__')
    .replace(/[^a-zA-Z0-9_\-.\u4e00-\u9fa5]/g, '_');
}

function makeFileKey(prefix, relPath) {
  return `${prefix}_${String(relPath || '')
    .replace(/[\\/]+/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

/**
 * 在 Markdown 正文的指定 H2 节末尾追加一行 bullet（若节不存在则在末尾 HTML 注释前创建新节）
 */
function appendBulletToSection(body, sectionHeading, bulletLine) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  const secIdx = lines.findIndex((l) => l.trim() === sectionHeading.trim());
  if (secIdx !== -1) {
    let insertIdx = lines.length;
    for (let i = secIdx + 1; i < lines.length; i++) {
      if (/^## /.test(lines[i]) || /^<!--/.test(lines[i].trim())) {
        insertIdx = i;
        break;
      }
    }
    while (insertIdx > secIdx + 1 && lines[insertIdx - 1].trim() === '') {
      insertIdx--;
    }
    lines.splice(insertIdx, 0, bulletLine);
    return lines.join('\n').trim();
  }

  // 若尚无该节，则在末尾 <!-- ... --> 注释前插入
  let commentIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === '') continue;
    if (/^<!--[\s\S]*-->$/.test(lines[i].trim())) {
      commentIdx = i;
    }
    break;
  }
  const block = `${sectionHeading}\n${bulletLine}`;
  if (commentIdx !== -1) {
    const before = lines.slice(0, commentIdx).join('\n').trimEnd();
    const after = lines.slice(commentIdx).join('\n').trim();
    return `${before}\n\n${block}\n\n${after}`.trim();
  }
  const base = lines.join('\n').trimEnd();
  return base ? `${base}\n\n${block}` : block;
}

const { candidateRelations, validTarget } = require('./kb-relations.cjs');
const relationBindings = new WeakMap();

function relationTarget(kbDir, target, virtualFiles) {
  if (!validTarget(target)) return null;
  const [prefix, id] = target.split(':');
  const dir = { M: 'methodology', C: 'cognition', CF: 'conflicts' }[prefix];
  const file = path.resolve(kbDir, 'cards', dir, prefix + '-' + id + '.md');
  const state = readVirtualOrDisk(file, virtualFiles);
  if (!state.exists) return null;
  const fm = parseFrontmatter(state.content).frontmatter;
  if (fm.id !== target || (fm.num != null && fm.num !== Number(id)) || isRevokedCard(fm) ||
      isArchivedCard(fm) || fm.status !== (prefix === 'CF' ? 'open' : 'active')) return null;
  return { file, hash: edits.hash(state.content.replace(/\r\n/g, '\n')) };
}

// Validate the batch's final view too: a later operation can retire a card
// which was still active when an earlier operation linked to it.
function bindRelationTargets(plan, kbDir, targets, virtualFiles) {
  if (!plan.ok || !targets.size) return plan;
  const bindings = new Map();
  for (const target of targets) {
    const binding = relationTarget(kbDir, target, virtualFiles);
    if (!binding) {
      plan.validationErrors.push('关联目标已变化或停用：' + target);
      plan.ok = false;
    } else bindings.set(target, binding);
  }
  relationBindings.set(plan, { kbDir, bindings });
  return plan;
}

function relationPreviewHashes(plan) {
  const bound = relationBindings.get(plan);
  return bound ? [...bound.bindings.keys()].sort().map(target => [target, bound.bindings.get(target).hash]) : [];
}

// Called again inside the outer writer lock before any writes.
function assertRelationTargets(plan) {
  const bound = relationBindings.get(plan);
  if (!bound) return;
  const vfs = new Map(Object.values(plan.files).map(f => [path.resolve(f.path), f.deleteAfter ? null : f.after]));
  for (const [target, expected] of bound.bindings) {
    if (relationTarget(bound.kbDir, target, vfs)?.hash !== expected.hash) {
      throw edits.conflict('关联目标在预览后已变化，请重新核对：' + target);
    }
  }
}

const RELATION_WARNING = '【关联待核】';
function mergeRelations(existing, self, refs, fields, helpers, targets, errors, summary) {
  const unresolved = [];
  if (existing != null && !Array.isArray(existing)) {
    errors.push('原卡关系格式异常，请先核对。');
    return [];
  }
  const out = [...(existing || [])];
  const seen = new Map(out.map(r => [r?.target, r]));
  const add = (edge, explicit) => {
    const { type, target } = edge;
    if (target === self || (type === 'uses_method' && !(self.startsWith('C:') && target.startsWith('M:')))) {
      if (explicit) errors.push('关系自引或类型与目标库不符：' + target);
      return;
    }
    const prior = seen.get(target);
    if (prior && !explicit) return;
    if (!relationTarget(helpers.kbDir, target, helpers.virtualFiles)) {
      if (explicit) errors.push('关联目标不存在、库别不符或已停用：' + target);
      else unresolved.push(target);
      return;
    }
    if (prior) {
      if (prior.type !== type || (edge.note && prior.note !== edge.note)) {
        errors.push('同一目标已有不同关系或备注，请核对：' + target);
      }
      return;
    }
    seen.set(target, edge);
    targets.add(target);
    out.push(edge);
  };
  if (fields.relations === null) errors.push('关联格式无效，请核对类型、编号、备注或重复目标。');
  for (const edge of fields.relations || []) add(edge, true);
  const ids = value => value ? value.split('、') : [];
  for (const id of ids(fields.relatedMethodIds)) {
    add({ type: self.startsWith('C:') ? 'uses_method' : 'related_to', target: 'M:' + id }, true);
  }
  for (const id of ids(fields.relatedCognitionIds)) add({ type: 'related_to', target: 'C:' + id }, true);
  // An explicit graph (including []) is authoritative. Keep legacy inference
  // only when there is no explicit graph. Never elevate a mere text mention
  // over a supplied relationship, or persist dangling prose references.
  if (fields.relations !== undefined) return out;
  const conflict = self.startsWith('CF:');
  for (const cf of refs.conflictIds) {
    add({ type: conflict ? 'related_to' : 'conflicts_with', target: 'CF:' + pad2(cf), note: '关联冲突矩阵' });
  }
  for (const mid of refs.methodIds) {
    const type = conflict ? 'conflicts_with' : self.startsWith('C:') ? 'uses_method' : 'related_to';
    add({ type, target: 'M:' + mid, note: conflict ? '冲突涉及方法论卡' : '关联方法论卡片' });
  }
  for (const cid of refs.cognitionIds) {
    add({ type: conflict ? 'conflicts_with' : 'related_to', target: 'C:' + cid,
      note: conflict ? '冲突涉及认知卡' : '关联认知卡' });
  }
  if (unresolved.length) {
    summary.push(RELATION_WARNING + self + ' → ' + unresolved.join('、') +
      ' 的目标卡在此步骤不存在或不可用。已保留正文编号，未建关联，请先核对目标卡。');
  }
  return out;
}

function readVirtualOrDisk(absPath, virtualFiles) {
  const norm = path.resolve(absPath);
  if (virtualFiles && virtualFiles.has(norm)) {
    const val = virtualFiles.get(norm);
    return { exists: val !== null, content: val === null ? '' : val };
  }
  if (fs.existsSync(norm)) {
    return { exists: true, content: fs.readFileSync(norm, 'utf8') };
  }
  return { exists: false, content: '' };
}

function listCardNums(dir, prefixRegex, virtualFiles) {
  const nums = new Set();
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(prefixRegex);
      if (m) {
        const abs = path.resolve(path.join(dir, f));
        if (virtualFiles && virtualFiles.has(abs) && virtualFiles.get(abs) === null) continue;
        nums.add(Number(m[1]));
      }
    }
  }
  if (virtualFiles) {
    const normDir = path.resolve(dir).toLowerCase();
    for (const [abs, val] of virtualFiles.entries()) {
      if (val === null) continue;
      if (path.resolve(path.dirname(abs)).toLowerCase() === normDir) {
        const m = path.basename(abs).match(prefixRegex);
        if (m) nums.add(Number(m[1]));
      }
    }
  }
  return nums;
}

function readReservedMissing(kbDir) {
  const regPath = path.join(kbDir, 'meta', 'registry.yaml');
  if (!fs.existsSync(regPath)) return [];
  try {
    const reg = parseYamlLines(fs.readFileSync(regPath, 'utf8'));
    const list = reg?.methodology?.reserved_missing;
    return Array.isArray(list) ? list.map((x) => pad3(x)) : [];
  } catch {
    return [];
  }
}

function ensureLedgerText(ledgerPath, virtualFiles, date) {
  const state = readVirtualOrDisk(ledgerPath, virtualFiles);
  if (state.exists) return { existedBefore: true, content: state.content };
  const blank = [
    '# 研判与复盘台账',
    '',
    `> 版本：v1.0（${date} 初始台账）。`,
    `> 同步日期：${date}；基线：v1.0，最新日度正文为-。`,
    '> 关联文件：[方法论卡片库.md](方法论卡片库.md) v2.0；[行业前沿认知库.md](行业前沿认知库.md) v2.0。',
    '',
    '## 完整目录',
    '',
    '| 层级 | 正文标题 | 状态／用途 | 原件行 |',
    '|---|---|---|---:|',
    '',
    '---',
    '',
    '# 一、标的研判与验证台账',
    '',
    '---',
    '',
    '# 二、每日 A 股复盘台账',
    '',
  ].join('\n');
  return { existedBefore: false, content: blank };
}

const ALLOWED_DELTAS = [-0.1, -0.05, 0, 0.05, 0.1];

function hasHumanProtectionOverride(payload) {
  return payload?.humanOverrideConfirmed === true && typeof payload.overrideReason === 'string' && Boolean(payload.overrideReason.trim());
}

function isRevokedCard(card) {
  return Boolean(card?.isRevoked || card?.card_kind === 'tombstone' ||
    ['revoked', 'tombstone'].includes(card?.status || card?.v2Meta?.status));
}

function isArchivedCard(card) {
  return Boolean(card?.isArchived || card?.legacy_credibility?.archived_flag || card?.status === 'dormant_archived');
}

function credibilityValidation(payload, card, cardId, history = [], { daily = false } = {}) {
  const delta = payload.delta === undefined ? 0 : payload.delta;
  const chainId = String(payload.evidenceChainId || '').trim();
  const errors = [];
  if (daily ? !Number.isFinite(delta) || Math.abs(delta) > 0.1 : !ALLOWED_DELTAS.includes(delta)) {
    errors.push(daily ? '日度复盘可信度变动必须为 [-0.10, +0.10] 内的有限数字。' :
      '可信度变动必须为 -0.10、-0.05、0、+0.05 或 +0.10。');
  }
  if (delta !== 0 && card && candidateScore(card.legacy_credibility?.score) == null) {
    errors.push('未定级方法卡须先审定初始可信度，不能从默认分起调。');
  }
  if (isRevokedCard(card)) errors.push(`已撤销的方法论卡 M:${cardId} 不可调分。`);
  if (delta > 0 && (isArchivedCard(card) || card?.isHighPaused || card?.legacy_credibility?.high_paused) && !hasHumanProtectionOverride(payload)) {
    errors.push(`卡片 M:${cardId} 处于封存或高位暂停保护态，确认覆盖并填写理由后才可正向调整。`);
  }
  if (delta !== 0 && chainId && history.some((event) =>
    String(event.evidence_chain_id || '').trim() === chainId && Number(event.legacy_delta) !== 0
  )) errors.push(`卡片 M:${cardId} 已对证据链 ${chainId} 打分。`);
  return { delta, errors };
}

function readCardReviewEvents(jsonl, cardId) {
  const events = [];
  for (const line of String(jsonl || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = require('./kb-review.cjs').projectReviewEvent(JSON.parse(line));
      if (event?.card_id === cardId) events.push(event);
    } catch {
      // 保留历史文件中的非结构化行。
    }
  }
  return events;
}

const VERIFIED_VERDICTS = new Set(['confirmed','falsified','verified_pass','verified_fail','partial']);
function reviewIdentity(payload, cardId, date, delta, reason) {
  const source = String(payload.sourceFamilyId || '').trim();
  const event = String(payload.eventClusterId || '').trim();
  const anchor = String(payload.ledgerRef || '').trim();
  const chain = String(payload.evidenceChainId || '').trim();
  const verdict = payload.verdict;
  const verified = payload.eventType === 'independent_verification' &&
    Boolean(source && event && anchor && chain && typeof payload.idempotencyKey === 'string' &&
      payload.idempotencyKey.trim() && VERIFIED_VERDICTS.has(verdict));
  const type = verified ? 'independent_verification' : payload.eventType === 'historical_correction' ?
    'historical_correction' : delta === 0 ? 'observation' : 'manual_adjustment';
  const key = String(payload.idempotencyKey || '').trim() ||
    edits.hash(JSON.stringify([cardId,date,type,delta,reason.trim(),anchor,chain]));
  return { verified, key, source, event, type };
}

function updateIndependentChains(history, newEvent, epistemic) {
  if (!newEvent.evidence_verified) return Number(epistemic?.independent_chains || 0);
  return require('./kb-review-audit.cjs').auditReviews([...history,newEvent]).audit.verifiedIndependentCount;
}

function replaceObservationAnchors(text, anchors) {
  const boundary = text.match(/^\uFEFF?---(\r?\n)[\s\S]*?^---[ \t]*(?=\r?$)/m);
  if (!boundary || boundary.index !== 0) throw new Error('未找到单卡头部元数据区块。');
  const newline = boundary[1];
  const close = boundary[0].lastIndexOf(newline) + newline.length;
  const yaml = text.slice(text.indexOf(newline) + newline.length, close);
  const key = /^observation_anchors\s*:/m.exec(yaml);
  const serialized = serializeYamlBlock({ observation_anchors: anchors }, 0).replace(/\n/g, newline) + newline;
  if (!key) return text.slice(0, close) + serialized + text.slice(close);
  const start = text.indexOf(newline) + newline.length + key.index;
  const tail = text.slice(start, close);
  const lines = [...tail.matchAll(/[^\n]*\n|[^\n]+$/g)];
  let end = lines[0][0].length;
  for (const line of lines.slice(1)) {
    if (/^[^ \t\r\n#-]/.test(line[0])) break;
    if (/^[ \t]+\S|^-[ \t]/.test(line[0])) end = line.index + line[0].length;
  }
  return text.slice(0, start) + serialized + text.slice(start + end);
}

function deriveVerificationTier(independentChains) {
  const n = Number(independentChains || 0);
  if (n >= 3) return 'live_multi_chain';
  if (n >= 1) return 'single_sample';
  return 'unverified';
}

function buildReviewEventLine({
  existingJsonl,
  date,
  cardId,
  delta,
  oldScore,
  newScore,
  reason,
  regime,
  ledgerRef,
  evidenceChainId,
  reviewVerdict,
  overrideReason,
  payload, history,
}) {
  const existingLines = String(existingJsonl || '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const dateCompact = String(date || '00000000').replace(/-/g, '');
  const idClean = String(cardId || '').replace(':', '');
  const prefix = `RV-${dateCompact}-${idClean}-`;
  let seq = 1;
  for (const l of existingLines) {
    if (l.includes(prefix)) seq++;
  }
  const cleanLedgerRef = String(ledgerRef || '').trim();
  const cleanChainId = String(evidenceChainId || '').trim();
  const identity = reviewIdentity(payload, cardId, date, delta, reason);
  if (payload.eventType === 'independent_verification' && !identity.verified) {
    throw edits.conflict('独立验证须提供锚点、来源家族、事件簇、证据链、明确判定和幂等键。');
  }
  if (history.some(e => e.idempotency_key === identity.key ||
      (identity.verified && e.evidence_verified &&
        (e.event_cluster_id === identity.event || e.evidence_chain_id === cleanChainId)))) {
    throw edits.conflict('该请求或该事件簇已登记，请勿重复提交。');
  }
  const evidenceVerified = identity.verified;
  const verdict = identity.verified ? reviewVerdict : (identity.type === 'observation' ? 'note_only' : identity.type);
  const label = identity.verified ? '独立验证 ' + verdict :
    identity.type === 'historical_correction' ? '历史纠正' : delta ? '手工调权' : '观察注释';
  const modeLabel = oldScore == null ? label + '（未评级）' : label + '（' + oldScore + '→' + newScore + '）';
  const rawLine = '- 复盘记录 ' + date + '：' + modeLabel + '——' + reason;
  const audit = require('./kb-review-audit.cjs');
  const now = new Date().toISOString();
  const eventObj = {
    event_id: `${prefix}${String(seq).padStart(2, '0')}`,
    date,
    card_id: cardId,
    ledger_ref: cleanLedgerRef,
    evidence_chain_id: cleanChainId,
    evidence_verified: evidenceVerified,
    event_type: identity.type, purpose: identity.type,
    idempotency_key: identity.key, event_cluster_id: identity.event || null, source_family_id: identity.source || null,
    verification_window: payload.verificationWindow || null, market_regime: payload.marketRegime || regime || null,
    legacy_score_before: oldScore, recorded_at: now,
    origin: identity.type === 'historical_correction' ? 'correction' : 'workbench',
    as_known_at: payload.asKnownAt || now, legacy_ref: payload.legacyRef || null,
    announcement_id: payload.announcementId || null,
    original_source_family_id: payload.originalSourceFamilyId || null,
    decision_id: payload.decisionId || null, decision_revision: payload.decisionRevision || null,
    hypothesis_hash: payload.hypothesisHash || null,
    ...(overrideReason ? { human_override_reason: overrideReason } : {}),
    regime: regime || 'all',
    verdict,
    legacy_delta: delta,
    legacy_score_after: newScore,
    raw_label: `复盘记录 ${date}`,
    note: `${modeLabel}——${reason}`,
    raw_line: rawLine,
  };
  if (!(audit.instant(eventObj.as_known_at) <= audit.instant(now))) {
    throw edits.conflict('可知时间需要含时区且不晚于本次登记。');
  }
  if (identity.verified) {
    if (audit.backdated(payload)) throw edits.conflict('回放、补录和纠错不能登记为独立验证。');
    const key = audit.keyFor(eventObj);
    if (!key) throw edits.conflict('月度桶或不完整信息不能作为独立证据。');
    if (eventObj.verification_window && !(key.window?.series && key.window.end <= audit.instant(eventObj.as_known_at))) {
      throw edits.conflict('验证窗口需要样本序列、带时区的起止时刻，且已到期。');
    }
    if (history.some(e=>audit.same(key,audit.keyFor(e)))) throw edits.conflict('同一公告、来源锚点或重叠验证窗口已登记。');
  }
  const prefixText = existingJsonl && !existingJsonl.endsWith('\n') ? existingJsonl + '\n' : (existingJsonl || '');
  const nextJsonl = `${prefixText}${JSON.stringify(eventObj)}\n`;
  return { eventObj, modeLabel, nextJsonl };
}

function defaultFormatNextDaySopMarkdownLines(nextDaySop) {
  if (!nextDaySop || typeof nextDaySop !== 'object') return [];
  const lines = [];
  const oneLine = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

  const timeline = Array.isArray(nextDaySop.timeline)
    ? nextDaySop.timeline.filter((x) => x && (x.window || x.timeWindow || x.title || x.focus))
    : [];
  if (timeline.length > 0) {
    const desc = timeline
      .slice(0, 6)
      .map((t) => {
        const win = oneLine(t.window || t.timeWindow || t.title);
        const title = t.title && t.title !== win ? `(${oneLine(t.title)})` : t.focus ? `(${oneLine(t.focus)})` : '';
        const checksStr = Array.isArray(t.checks) ? t.checks.map(oneLine).filter(Boolean).join('、') : '';
        const body = oneLine(t.check || checksStr || t.signal || t.triggerCondition || t.detail || t.action || t.observationAction);
        const act = t.action && oneLine(t.action) !== body ? `→${oneLine(t.action)}` : '';
        const abort = t.abortCondition ? `｜放弃：${oneLine(t.abortCondition)}` : '';
        return `${win}${title}：${body}${act}${abort}`;
      })
      .join('；');
    lines.push(`- **开盘观察时间轴 SOP（09:25–11:00）**：${desc}`);
  }

  const grid = Array.isArray(nextDaySop.exposureGrid)
    ? nextDaySop.exposureGrid.filter((x) => x && (x.condition || x.scenario || x.marketCondition || x.band || x.range || x.positionRange || x.observationCap))
    : [];
  if (grid.length > 0) {
    const desc = grid
      .slice(0, 5)
      .map((g) => {
        const cond = oneLine(g.condition || g.scenario || g.marketCondition);
        const cap = oneLine(g.band || g.range || g.positionRange || g.observationCap || '从严');
        const note = oneLine(
          g.note ||
            (g.existingPositionPolicy || g.newProbePolicy
              ? `持仓：${oneLine(g.existingPositionPolicy || '沿防守锚跟踪')}；新观察：${oneLine(g.newProbePolicy || '等共振确认')}`
              : '')
        );
        return `${cond}→${cap}${note ? `（${note}）` : ''}`;
      })
      .join('；');
    lines.push(`- **二维条件仓位观察栅格**：${desc}`);
  }

  const anchorOnly = Array.isArray(nextDaySop.anchorOnlyStocks)
    ? nextDaySop.anchorOnlyStocks.filter((x) => x && (x.name || x.code))
    : [];
  if (anchorOnly.length > 0) {
    const desc = anchorOnly
      .slice(0, 8)
      .map((a) => `${oneLine(a.name || a.code)}${a.code ? `(${oneLine(a.code)})` : ''}[${oneLine(a.reason || '仅作定价观察锚')}]`)
      .join('、');
    lines.push(`- **定价观察锚隔离（仅作定价观察锚·不入可交易候选席位）**：${desc}`);
  }

  const candidates = Array.isArray(nextDaySop.watchCandidates)
    ? nextDaySop.watchCandidates.filter((x) => x && (x.name || x.code))
    : [];
  if (candidates.length > 0) {
    const desc = candidates
      .slice(0, 6)
      .map((c) => {
        const parts = [
          c.role ? `角色:${oneLine(c.role)}` : '',
          c.theme ? `线:${oneLine(c.theme)}` : '',
          c.resonanceLock ? `共振锁:${oneLine(c.resonanceLock)}` : '',
          c.observationZone || c.observeZone ? `观察区:${oneLine(c.observationZone || c.observeZone)}` : '',
          c.defenseAnchor || c.existingDefense || c.existingDefenseAnchor
            ? `持仓防守:${oneLine(c.defenseAnchor || c.existingDefense || c.existingDefenseAnchor)}`
            : '',
          c.nextDayErrorAnchor || c.newTrialErrorStop || c.tPlusOneFirstWindowAbort
            ? `T+1首窗纠错:${oneLine(c.nextDayErrorAnchor || c.newTrialErrorStop || c.tPlusOneFirstWindowAbort)}`
            : '',
          c.atrGuard ? `ATR护栏:${oneLine(c.atrGuard)}` : '',
        ].filter(Boolean);
        return `${oneLine(c.name || c.code)}${c.code ? `(${oneLine(c.code)})` : ''}${parts.length ? `〔${parts.join('｜')}〕` : ''}`;
      })
      .join('；');
    lines.push(`- **重点观察候选（客观观察区与失效边界·非投资建议）**：${desc}`);
  }

  const negatives = Array.isArray(nextDaySop.negativeList)
    ? nextDaySop.negativeList.filter((x) => (typeof x === 'string' && x.trim()) || (x && (x.target || x.reason)))
    : [];
  if (negatives.length > 0) {
    const desc = negatives
      .slice(0, 6)
      .map((n) => (typeof n === 'string' ? oneLine(n) : `${oneLine(n.target || '排除项')}（${oneLine(n.reason || '不参与')}）`))
      .join('；');
    lines.push(`- **「不参与」负面清单**：${desc}`);
  }

  return lines;
}

/**
 * 构建 KB v2 单卡变更计划
 */
function buildKbV2MutationPlan(action, payload = {}, helpers = {}) {
  const {
    kbDir,
    paths,
    virtualFiles = null,
    todayISO,
    buildUnifiedDiff,
    buildJudgmentBackfill,
    bumpMinorVersion,
    appendTocRows,
    updateLedgerHeader,
    escapeTocTitle,
    parseLedger,
    formatNextDaySopMarkdownLines = defaultFormatNextDaySopMarkdownLines,
  } = helpers;

  const date = payload.date || todayISO();
  const methodDir = path.join(kbDir, 'cards', 'methodology');
  const cogDir = path.join(kbDir, 'cards', 'cognition');
  const confDir = path.join(kbDir, 'cards', 'conflicts');
  const reviewLogPath = path.join(kbDir, 'events', 'review-log.jsonl');

  // =========================================================================
  // 0. 批量合并事务（虚拟文件系统串联，单次 Diff 预览 + 单次原子快照落盘）
  // =========================================================================
  if (action === 'batch.commitOperations') {
    const ops = Array.isArray(payload.operations) ? payload.operations : [];
    if (ops.length === 0) {
      return {
        ok: false,
        kbMode: 'v2',
        action,
        date,
        validationErrors: ['请至少勾选 1 条待入库操作。'],
        summaryBullets: [],
        diffs: [],
        files: {},
      };
    }

    const vfs = new Map(virtualFiles ? [...virtualFiles.entries()] : []);
    const mergedByPath = new Map();
    const allSummary = [];
    const allErrors = [];
    const targets = new Set();

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op || !op.action || op.action === 'batch.commitOperations') continue;
      const subPlan = buildKbV2MutationPlan(op.action, { ...(op.payload || {}), date }, {
        ...helpers,
        virtualFiles: vfs,
      });
      if (!subPlan.ok) {
        allErrors.push(`第 ${i + 1} 项 (${op.action}) 失败：${subPlan.validationErrors.join('；')}`);
        continue;
      }
      const bound = relationBindings.get(subPlan);
      if (bound) for (const target of bound.bindings.keys()) targets.add(target);
      for (const [k, f] of Object.entries(subPlan.files || {})) {
        const norm = path.resolve(f.path);
        vfs.set(norm, f.deleteAfter ? null : f.after);
        if (!mergedByPath.has(norm)) {
          mergedByPath.set(norm, { key: k, entry: { ...f } });
        } else {
          const prev = mergedByPath.get(norm).entry;
          prev.after = f.after;
          prev.deleteAfter = Boolean(f.deleteAfter);
          prev.versionAfter = f.versionAfter;
        }
      }
      allSummary.push(...(subPlan.summaryBullets || []));
    }

    const batchFiles = {};
    for (const { key, entry } of mergedByPath.values()) {
      if (!entry.deleteAfter && entry.existedBefore !== false && entry.before === entry.after) continue;
      batchFiles[key] = entry;
    }

    const diffs = Object.entries(batchFiles).map(([key, f]) => ({
      key,
      label: f.label,
      versionBefore: f.versionBefore,
      versionAfter: f.versionAfter,
      diff: buildUnifiedDiff(f.before, f.after, f.label),
    }));

    return bindRelationTargets({
      ok: allErrors.length === 0 && Object.keys(batchFiles).length > 0,
      kbMode: 'v2',
      action,
      date,
      validationErrors:
        allErrors.length > 0 ? allErrors : Object.keys(batchFiles).length === 0 ? ['无有效文件变更'] : [],
      summaryBullets: [`批量合并提交共 ${ops.length} 项操作（多文件卡片库原子快照）：`,
        ...allSummary.filter(s => s.startsWith(RELATION_WARNING)),
        ...allSummary.filter(s => !s.startsWith(RELATION_WARNING)).slice(0, 18)],
      diffs,
      files: batchFiles,
    }, kbDir, targets, vfs);
  }

  const files = {};
  const summaryBullets = [];
  const validationErrors = [];
  const targetIds = [];
  const relationFields = candidateRelations(payload);
  const targets = new Set();
  const relationsFor = (existing, self, refs) =>
    mergeRelations(existing, self, refs, relationFields, helpers, targets, validationErrors, summaryBullets);
  if (/^(methodology|cognition)\./.test(action) && !action.endsWith('.createCard') && !action.endsWith('.createConflict') &&
      !parseTargetId(payload.cardId, action.startsWith('methodology.') ? 'M' : 'C')) {
    return { ok: false, action, date, kbMode: 'v2', validationErrors: ['卡号缺失或与目标库类型不符。'], summaryBullets, diffs: [], files };
  }
  if (action.endsWith('.createCard') || action.endsWith('.appendAmendment')) validationErrors.push(...validateCandidate(action, payload));

  const registerFile = (key, absPath, relLabel, { existedBefore, before, after, versionBefore, versionAfter, deleteAfter = false }) => {
    files[key] = {
      path: absPath,
      label: relLabel,
      backupFileName: makeBackupFileName(relLabel),
      existedBefore,
      deleteAfter,
      before,
      after,
      versionBefore,
      versionAfter,
    };
  };

  // =========================================================================
  // 1. 新增方法论卡片（单文件 kb/cards/methodology/M-NNN.md）
  // =========================================================================
  if (action === 'methodology.createCard') {
    const existingNums = listCardNums(methodDir, /^M-(\d{3})\.md$/, virtualFiles);
    const reservedSet = new Set(readReservedMissing(kbDir).map((x) => Number(x)));
    const maxNum = existingNums.size > 0 ? Math.max(...existingNums) : 0;
    let nextNum = Math.max(maxNum, readWater(kbDir).highWater.M) + 1;
    while (existingNums.has(nextNum) || reservedSet.has(nextNum)) nextNum++;
    const id = pad3(nextNum);

    if (!payload.system?.trim() || !payload.topic?.trim()) validationErrors.push('请填写体系名与主题名。');
    if (!payload.coreThesis?.trim()) validationErrors.push('核心论断必填。');
    if (!payload.invalidationSignals?.trim()) validationErrors.push('失效信号必填（契约铁律：写不出可证伪性不得入库）。');
    if (!payload.source?.trim()) validationErrors.push('来源必填。');

    if (validationErrors.length === 0) {
      const batchNote = payload.batchNote?.trim() || '日常维护批次';
      const cred = candidateScore(payload.credibility);
      const system = payload.system.trim();
      const topic = payload.topic.trim();
      const headingTitle = `## 卡片 ${id} | ${system}（${topic}）【${date} 入库，${batchNote}】`;
      const sectionTitle = payload.newSectionTitle?.trim() || payload.sectionTitle?.trim() || '第一编 未分编';

      const cardDraft = {
        title: `${system}（${topic}）`,
        system,
        sectionTitle,
        coreThesis: payload.coreThesis.trim(),
        applicableConditions: (payload.applicableConditions || '待补充具体适用条件').trim(),
        isRevoked: false,
        reviewLogsCount: 0,
      };
      const inferredTax = inferMethodTaxonomy(cardDraft);
      const relationText = `${cardDraft.title} ${payload.coreThesis} ${payload.logicChain || ''} ${payload.historicalCases || ''}`;
      const textForExtract = `${relationText} ${payload.source || ''}`;
      const entities =
        Array.isArray(payload.tickers) && payload.tickers.length > 0
          ? payload.tickers
          : extractEntities(textForExtract);
      // Bibliographic identifiers belong to the source, not to the card's graph.
      const refs = extractRefs(relationText);
      const relations = relationsFor([], `M:${id}`, refs);

      const fm = {
        id: `M:${id}`,
        num: nextNum,
        title: cardDraft.title,
        card_kind: payload.cardKind || inferredTax.card_kind,
        status: 'active',
        created_at: date,
        updated_at: date,
        domains: Array.isArray(payload.domains) && payload.domains.length > 0 ? payload.domains : inferredTax.domains,
        regimes: Array.isArray(payload.regimes) && payload.regimes.length > 0 ? payload.regimes : inferredTax.regimes,
        horizons: Array.isArray(payload.horizons) && payload.horizons.length > 0 ? payload.horizons : inferredTax.horizons,
        asset_classes:
          Array.isArray(payload.assetClasses) && payload.assetClasses.length > 0
            ? payload.assetClasses
            : inferredTax.asset_classes,
        tickers: entities,
        legacy_credibility: {
          score: cred,
          raw: cred == null ? '' : String(cred),
          high_paused: false,
          archived_flag: false,
        },
        epistemic: {
          verification_tier: 'unverified',
          review_event_count: 0,
          independent_chains: 0,
          backtest_status: 'not_run',
          pending_verify: false,
        },
        relations,
        ...(payload.subsystem ? { subsystem: String(payload.subsystem).trim() } : {}),
        ...(payload.marketRegime ? { market_regime: payload.marketRegime } : {}),
        ...(payload.timeframe ? { timeframe: String(payload.timeframe).trim() } : {}),
        ...(payload.hlgRationale &&
        (payload.hlgRationale.mechanism || payload.hlgRationale.preconditions || payload.hlgRationale.invalidationTrigger)
          ? {
              hlg_rationale: {
                mechanism: String(payload.hlgRationale.mechanism || '').trim(),
                preconditions: Array.isArray(payload.hlgRationale.preconditions)
                  ? payload.hlgRationale.preconditions.map((x) => String(x || '').trim()).filter(Boolean)
                  : String(payload.hlgRationale.preconditions || '').trim(),
                invalidation_trigger: String(payload.hlgRationale.invalidationTrigger || '').trim(),
                ...(Array.isArray(payload.hlgRationale.evidenceRefs) && payload.hlgRationale.evidenceRefs.length > 0
                  ? {
                      evidence_refs: payload.hlgRationale.evidenceRefs
                        .map((x) => String(x || '').trim())
                        .filter(Boolean)
                        .slice(0, 12),
                    }
                  : {}),
              },
            }
          : {}),
        sources_raw: payload.source.trim(),
        legacy_meta: {
          raw_heading: headingTitle,
          system,
          batch_tag: `【${date} 入库，${batchNote}】`,
          original_section: sectionTitle,
          section_order: 1,
          order_in_source: nextNum,
          anchor_id: `method-${id}`,
          source_start_line: 1,
          source_end_line: 1,
          legacy_alias: null,
          enrichment_status: 'v2_native',
        },
      };

      const hlgRatNotes =
        payload.hlgRationale &&
        (payload.hlgRationale.mechanism || payload.hlgRationale.preconditions || payload.hlgRationale.invalidationTrigger)
          ? [
              '## 附注与补充字段',
              payload.hlgRationale.mechanism ? `- **附注-深度解析机理(τ)**：${String(payload.hlgRationale.mechanism).trim()}` : null,
              payload.hlgRationale.preconditions
                ? `- **附注-深度解析前提(τ)**：${
                    Array.isArray(payload.hlgRationale.preconditions)
                      ? payload.hlgRationale.preconditions.join('；')
                      : String(payload.hlgRationale.preconditions).trim()
                  }`
                : null,
              payload.hlgRationale.invalidationTrigger
                ? `- **附注-深度解析证伪锚点(τ)**：${String(payload.hlgRationale.invalidationTrigger).trim()}`
                : null,
            ]
              .filter(Boolean)
              .join('\n')
          : null;

      const bodyParts = [
        `## 核心论断\n${payload.coreThesis.trim()}`,
        payload.logicChain?.trim() ? `## 逻辑链条\n${payload.logicChain.trim()}` : null,
        `## 适用条件\n${(payload.applicableConditions || '待补充具体适用条件').trim()}`,
        `## 失效信号\n${payload.invalidationSignals.trim()}`,
        `## 历史案例\n${(payload.historicalCases || '待实盘验证补充').trim()}`,
        `## 来源\n${payload.source.trim()}`,
        hlgRatNotes,
      ].filter(Boolean);

      const relLabel = `kb/cards/methodology/M-${id}.md`;
      const absPath = path.join(methodDir, `M-${id}.md`);
      Object.assign(fm, candidateFields(action, payload));
      const after = stringifyFrontmatter(fm, bodyParts.join('\n\n'));
      registerFile(makeFileKey('kb_method', id), absPath, relLabel, {
        existedBefore: false,
        before: '',
        after,
        versionBefore: 'new',
        versionAfter: date,
      });
      targetIds.push(`M:${id}`, `卡片 ${id}`);
      summaryBullets.push(`单卡新建：新增方法论卡 M:${id}（${topic}）→ ${relLabel}，写后自动 15ms 同步本地索引。`);
    }
  }

  // =========================================================================
  // 2. 方法论卡片追加增订（仅修改单卡 M-NNN.md）
  // =========================================================================
  else if (action === 'methodology.appendAmendment') {
    const id = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const absPath = path.join(methodDir, `M-${id}.md`);
    const fileState = readVirtualOrDisk(absPath, virtualFiles);
    if (!fileState.exists) validationErrors.push(`未找到方法论卡片 M:${id}（${id}）。`);
    if (!payload.content?.trim()) validationErrors.push('增订内容不能为空。');

    if (validationErrors.length === 0) {
      const { frontmatter: fm, body } = parseFrontmatter(fileState.content);
      const oldUpdated = fm.updated_at || fm.created_at || 'v2';
      const batchNote = payload.batchNote?.trim() || '日常增订';
      const amendLine = `- **${date} 增订（${batchNote}）**：${payload.content.trim()}`;
      fm.updated_at = date;
      if (fm.status !== 'active' || fm.id !== 'M:' + id) validationErrors.push('仅允许增订匹配的活跃方法论卡。');
      recordAmendmentSource(fm, payload, date);
      const newRefs = extractRefs(payload.content);
      fm.relations = relationsFor(fm.relations, `M:${id}`, newRefs);
      const nextBody = appendBulletToSection(body, '## 增订记录', amendLine);
      const after = stringifyFrontmatter(fm, nextBody);
      const relLabel = `kb/cards/methodology/M-${id}.md`;
      registerFile(makeFileKey('kb_method', id), absPath, relLabel, {
        existedBefore: true,
        before: fileState.content,
        after,
        versionBefore: oldUpdated,
        versionAfter: date,
      });
      targetIds.push(`M:${id}`, `卡片 ${id}`);
      summaryBullets.push(`单卡增订：在 ${relLabel} 追加增订记录（保留原字段不覆盖）。`);
    }
  }

  // =========================================================================
  // 3. 方法论卡片可信度复盘调整（单卡 M-NNN.md + 追加 events/review-log.jsonl）
  // =========================================================================
  else if (action === 'methodology.adjustCredibility') {
    const id = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const absPath = path.join(methodDir, `M-${id}.md`);
    const fileState = readVirtualOrDisk(absPath, virtualFiles);
    if (!fileState.exists) validationErrors.push(`未找到方法论卡片 M:${id}（${id}）。`);
    if (!payload.reason?.trim()) validationErrors.push('必须填写复盘验证依据或维持说明。');

    const parsedCard = fileState.exists ? parseFrontmatter(fileState.content) : null;
    const logState = readVirtualOrDisk(reviewLogPath, virtualFiles);
    const history = readCardReviewEvents(logState.content, `M:${id}`);
    const { delta, errors } = credibilityValidation(payload, parsedCard?.frontmatter, id, history);
    validationErrors.push(...errors);

    if (validationErrors.length === 0 && parsedCard) {
      const { frontmatter: fm, body } = parsedCard;
      const oldUpdated = fm.updated_at || fm.created_at || 'v2';
      const oldScore = candidateScore(fm.legacy_credibility?.score);
      const newScore = oldScore == null ? null : Math.max(0, Math.min(1, Number((oldScore + delta).toFixed(2))));
      const retireTag = newScore != null && newScore < 0.3 && !isArchivedCard(fm) ? '【待淘汰】' : '';

      const { eventObj, modeLabel, nextJsonl } = buildReviewEventLine({
        existingJsonl: logState.content,
        date,
        cardId: `M:${id}`,
        delta,
        oldScore,
        newScore,
        reason: payload.reason.trim(),
        regime: Array.isArray(fm.regimes) && fm.regimes[0] ? fm.regimes[0] : 'all',
        ledgerRef: payload.ledgerRef,
        evidenceChainId: payload.evidenceChainId,
        reviewVerdict: payload.verdict, payload, history,
        overrideReason: hasHumanProtectionOverride(payload) ? payload.overrideReason.trim() : null,
      });

      const independentChains = updateIndependentChains(history, eventObj, fm.epistemic);

      fm.updated_at = date;
      if (delta !== 0) {
        const shortNote = payload.shortNote?.trim() || `${date}复盘${delta > 0 ? `+${delta}` : delta}`;
        fm.legacy_credibility = {
          ...(fm.legacy_credibility || {}),
          score: newScore,
          raw: `${newScore}${retireTag}（${shortNote}）`,
        };
      }
      if (delta !== 0 && newScore < 0.3 && !isArchivedCard(fm)) fm.status = 'pending_retire';
      const nextCount = Number(fm.epistemic?.review_event_count || 0) + 1;
      fm.epistemic = {
        ...(fm.epistemic || {}),
        review_event_count: nextCount,
        ...(eventObj.evidence_verified ? { legacy_chains: fm.epistemic?.legacy_chains ?? fm.epistemic?.independent_chains ?? 0,
          legacy_verification_tier: fm.epistemic?.legacy_verification_tier || fm.epistemic?.verification_tier || 'unverified' } : {}),
        independent_chains: independentChains,
        verification_tier: eventObj.evidence_verified
          ? deriveVerificationTier(independentChains) : fm.epistemic?.verification_tier || deriveVerificationTier(independentChains),
      };

      const afterCard = stringifyFrontmatter(fm, body);
      const relCard = `kb/cards/methodology/M-${id}.md`;
      registerFile(makeFileKey('kb_method', id), absPath, relCard, {
        existedBefore: true,
        before: fileState.content,
        after: afterCard,
        versionBefore: oldUpdated,
        versionAfter: date,
      });

      registerFile('kb_review_log', reviewLogPath, 'kb/events/review-log.jsonl', {
        existedBefore: logState.exists,
        before: logState.content,
        after: nextJsonl,
        versionBefore: 'jsonl',
        versionAfter: date,
      });

      targetIds.push(`M:${id}`, `卡片 ${id}`);
      summaryBullets.push(
        `单卡复盘回填：M:${id} ${modeLabel}（ledgerRef=${eventObj.ledger_ref}，独立链=${independentChains}），并追加至 kb/events/review-log.jsonl。`
      );
      if (fm.status === 'pending_retire' && delta !== 0) {
        summaryBullets.push(`⚠️ 卡片 M:${id} 可信度降至 ${newScore} (<0.3)，已标记 pending_retire（待淘汰）。`);
      }
    }
  }

  // =========================================================================
  // 3b. 方法论卡片设立 / 更新 / 移除定时观察锚（YAML frontmatter observation_anchors）
  // =========================================================================
  else if (action === 'methodology.upsertObservationAnchor') {
    const id = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const absPath = path.join(methodDir, `M-${id}.md`);
    const fileState = readVirtualOrDisk(absPath, virtualFiles);
    if (!fileState.exists) validationErrors.push(`未找到方法论卡片 M:${id}（${id}）。`);

    const { frontmatter: fm } = parseFrontmatter(fileState.content);
    if (isRevokedCard(fm)) validationErrors.push(`已撤销的方法论卡 M:${id} 不可写入观察锚。`);
    const removeAnchorId = String(payload.removeAnchorId || '').trim();
    const rawAnchor = payload.anchor && typeof payload.anchor === 'object' ? payload.anchor : payload;
    if ([removeAnchorId, rawAnchor.id].some((id) => id && !/^[\w:-]{1,100}$/.test(String(id)))) {
      validationErrors.push('观察锚 ID 只能含字母、数字、冒号、短横线与下划线。');
    }
    const VALID_CHECK_TYPES = new Set(['price', 'financial', 'market_breadth', 'macro', 'mixed']);

    if (!removeAnchorId) {
      const titleVal = String(rawAnchor.title || '').trim();
      const dueDateVal = String(rawAnchor.due_date || rawAnchor.dueDate || '').trim();
      if (!titleVal) validationErrors.push('观察锚标题 title 不能为空。');
      if (!isValidCalendarDate(dueDateVal)) {
        validationErrors.push('观察锚到期日期 due_date 必须为 YYYY-MM-DD 格式。');
      }
    }

    if (validationErrors.length === 0) {
      const oldUpdated = fm.updated_at || fm.created_at || 'v2';
      const existing = Array.isArray(fm.observation_anchors)
        ? fm.observation_anchors.filter((a) => a && typeof a === 'object')
        : [];

      let nextAnchors;
      let opDesc = '';
      if (removeAnchorId) {
        nextAnchors = existing.filter((a) => String(a.id || '') !== removeAnchorId);
        if (nextAnchors.length === existing.length) {
          validationErrors.push(`未在卡片 M:${id} 中找到观察锚 ${removeAnchorId}。`);
        } else {
          opDesc = `移除观察锚 ${removeAnchorId}`;
        }
      } else {
        const rawCheckType = String(rawAnchor.check_type || rawAnchor.checkType || 'mixed').trim().toLowerCase();
        const checkType = VALID_CHECK_TYPES.has(rawCheckType) ? rawCheckType : 'mixed';
        const rawTickers = rawAnchor.tickers;
        const tickers = Array.isArray(rawTickers)
          ? rawTickers.map((t) => String(t || '').trim().toUpperCase()).filter(Boolean)
          : String(rawTickers || '')
              .split(/[,，/\s;；]+/)
              .map((t) => t.trim().toUpperCase())
              .filter(Boolean);

        let anchorId = String(rawAnchor.id || '').trim();
        if (!anchorId) {
          let seq = existing.length + 1;
          const usedIds = new Set(existing.map((a) => String(a.id || '')));
          while (usedIds.has(`OA-M${id}-${String(seq).padStart(2, '0')}`)) seq++;
          anchorId = `OA-M${id}-${String(seq).padStart(2, '0')}`;
        }

        const normalizedAnchor = {
          id: anchorId,
          title: String(rawAnchor.title || '').trim(),
          due_date: String(rawAnchor.due_date || rawAnchor.dueDate || '').trim(),
          check_type: checkType,
          tickers: [...new Set(tickers)],
          pass_criteria: String(rawAnchor.pass_criteria || rawAnchor.passCriteria || '').trim(),
          fail_criteria: String(rawAnchor.fail_criteria || rawAnchor.failCriteria || '').trim(),
          note: String(rawAnchor.note || '').trim(),
        };

        const idx = existing.findIndex((a) => String(a.id || '') === anchorId);
        if (idx >= 0) {
          nextAnchors = existing.map((a, i) => (i === idx ? { ...a, ...normalizedAnchor } : a));
          opDesc = `更新观察锚 ${anchorId}（到期 ${normalizedAnchor.due_date}）`;
        } else {
          nextAnchors = [...existing, normalizedAnchor];
          opDesc = `新增观察锚 ${anchorId}（${normalizedAnchor.title}，到期 ${normalizedAnchor.due_date}）`;
        }
      }

      if (validationErrors.length === 0) {
        const after = replaceObservationAnchors(fileState.content, nextAnchors);
        const relCard = `kb/cards/methodology/M-${id}.md`;
        registerFile(makeFileKey('kb_method', id), absPath, relCard, {
          existedBefore: true,
          before: fileState.content,
          after,
          versionBefore: oldUpdated,
          versionAfter: oldUpdated,
        });
        targetIds.push(`M:${id}`, `卡片 ${id}`);
        summaryBullets.push(`单卡观察锚更新：M:${id} ${opDesc}（当前共 ${nextAnchors.length} 条观察锚）。`);
      }
    }
  }

  // =========================================================================
  // 4. 方法论卡片高级原文局部编辑（兼容 YAML Frontmatter 原文与旧版 ## 卡片 NNN）
  // =========================================================================
  else if (action === 'methodology.editCardRaw') {
    const id = parseTargetId(payload.cardId, 'M');
    const absPath = path.join(methodDir, 'M-' + id + '.md');
    const file = readVirtualOrDisk(absPath, virtualFiles);
    if (!file.exists) validationErrors.push('目标卡不存在。');
    else {
      const label = 'kb/cards/methodology/M-' + id + '.md';
      const key = makeFileKey('kb_method', id);
      const after = edits.editCard(file.content, payload, date, 'M:' + id);
      registerFile(key, absPath, label, { existedBefore: true, before: file.content, after,
        versionBefore: edits.hash(file.content), versionAfter: edits.hash(after) });
      files[key].preserveBytes = true;
      targetIds.push('M:' + id);
      summaryBullets.push('原件正文修订 M:' + id + ' ' + (payload.summary || ''));
    }
  }

  // =========================================================================
  // 5. 新增冲突矩阵条目（单文件 kb/cards/conflicts/CF-NN.md）
  // =========================================================================
  else if (action === 'methodology.createConflict') {
    if (!payload.title?.trim() || !payload.sides?.trim() || !payload.conflictPoint?.trim() || !payload.resolution?.trim()) {
      validationErrors.push('冲突标题、双方观点、冲突点、折中思路/判别变量均为必填。');
    }

    if (validationErrors.length === 0) {
      const existingNums = listCardNums(confDir, /^CF-(\d{2,3})\.md$/, virtualFiles);
      const nextNum = Math.max(...existingNums, readWater(kbDir).highWater.CF) + 1;
      const cfId = `CF:${pad2(nextNum)}`;
      const fileSlug = `CF-${pad2(nextNum)}.md`;
      const headingText = `## 冲突 ${nextNum}（v2 新增，${date}）：${payload.title.trim()}`;
      const refs = extractRefs(`${payload.sides} ${payload.conflictPoint} ${payload.resolution}`);
      const relations = relationsFor([], cfId, refs);

      const fm = {
        id: cfId,
        num: nextNum,
        title: payload.title.trim(),
        card_kind: 'conflict',
        status: 'open',
        created_at: date,
        version_tag: `v2 新增，${date}`,
        relations,
        legacy_meta: {
          raw_heading: headingText,
          anchor_id: `conflict-${nextNum}`,
          source_start_line: 1,
          source_end_line: 1,
          enrichment_status: 'v2_native',
        },
      };
      const body = [
        `## 冲突双方\n${payload.sides.trim()}`,
        `## 冲突点\n${payload.conflictPoint.trim()}`,
        `## 折中思路与判别变量\n${payload.resolution.trim()}`,
      ].join('\n\n');

      const relLabel = `kb/cards/conflicts/${fileSlug}`;
      const absPath = path.join(confDir, fileSlug);
      registerFile(makeFileKey('kb_conflict', pad2(nextNum)), absPath, relLabel, {
        existedBefore: false,
        before: '',
        after: stringifyFrontmatter(fm, body),
        versionBefore: 'new',
        versionAfter: date,
      });
      targetIds.push(cfId, `冲突 ${nextNum}`);
      summaryBullets.push(`单卡新建：新增冲突矩阵 ${cfId}（${payload.title.trim()}）→ ${relLabel}。`);
    }
  }

  // =========================================================================
  // 6. 新增行业前沿认知卡（单文件 kb/cards/cognition/C-NNN.md）
  // =========================================================================
  else if (action === 'cognition.createCard') {
    if (!payload.title?.trim()) validationErrors.push('请填写认知卡主题标题。');
    if (!payload.facts?.trim()) validationErrors.push('事实/要点必填。');
    const primaryGrade = explicitGrade(payload.evidenceLevel);
    const evidenceGrades = extractEvidenceGrades(payload.evidenceLevel);
    if (!['A', 'B', 'C'].includes(primaryGrade) || !evidenceGrades.includes(primaryGrade)) {
      validationErrors.push('证据等级必填且须包含 A / B / C 级别（认知库铁律①）。');
    }
    if (!payload.invalidationConditions?.trim()) {
      validationErrors.push('失效/更新条件必填（认知库铁律②，写不出不得入库）。');
    }
    if (!payload.source?.trim()) validationErrors.push('来源必填。');
    if ([payload.validUntil, payload.nextCheckDate].some((value) => value != null && !isValidCalendarDate(value))) {
      validationErrors.push('认知卡到期和复核日期必须为有效日期。');
    }

    if (validationErrors.length === 0) {
      const existingNums = listCardNums(cogDir, /^C-(\d{3})\.md$/, virtualFiles);
      const nextNum = Math.max(...existingNums, readWater(kbDir).highWater.C) + 1;
      const id = pad3(nextNum);
      const catTag = payload.categoryTag?.trim() ? `（${payload.categoryTag.trim()}）` : '';
      const rawHeading = `## 认知卡 ${id} | ${date} 入库 | ${payload.title.trim()}${catTag}`;
      const batchTitle = payload.newBatchTitle?.trim() || payload.batchName?.trim() || '第一编 日常维护批次';

      const evRaw = payload.evidenceLevel.trim();


      const inferred = inferCognitionTopicsAndNodes({
        title: payload.title.trim(),
        categoryTag: payload.categoryTag?.trim() || '',
        batchTitle,
        facts: payload.facts.trim(),
        industryImplications: payload.industryImplications || '',
        evidenceLevelRaw: evRaw,
        evidenceGrades,
      });

      const claimType = payload.claimType || inferred.claim_type;
      const { ttlDays, checkDays } = computeCognitionTtl({
        title: payload.title.trim(),
        facts: payload.facts.trim(),
        claimType,
        primaryGrade,
        batchTitle,
        source: payload.source.trim(),
      });
      const validUntil = payload.validUntil || addDaysISO(date, ttlDays);
      const nextCheckDate = payload.nextCheckDate || [addDaysISO(date, checkDays), validUntil].sort()[0];
      validationErrors.push(...validateCandidate(action, { ...payload, validUntil, nextCheckDate }));

      const relText = [
        relationFields.relatedMethodIds ? `关联方法论卡片：${relationFields.relatedMethodIds}` : '',
        relationFields.relatedCognitionIds ? `关联认知卡：${relationFields.relatedCognitionIds}` : '',
      ]
        .filter(Boolean)
        .join('；');

      const allText = `${payload.title} ${payload.facts} ${payload.industryImplications || ''} ${payload.aShareMapping || ''} ${relText}`;
      const refs = extractRefs(allText);
      const relations = relationsFor([], `C:${id}`, refs);
      const entities =
        Array.isArray(payload.tickers) && payload.tickers.length > 0 ? payload.tickers : extractEntities(allText);

      const fm = {
        id: `C:${id}`,
        num: nextNum,
        title: payload.title.trim(),
        claim_type: claimType,
        status: 'active',
        event_date: null,
        publish_date: null,
        ingested_at: date,
        updated_at: date,
        valid_until: validUntil,
        next_check_date: nextCheckDate,
        evidence_grades: evidenceGrades,
        primary_grade: primaryGrade,
        legacy_grade: evRaw,
        confidence_raw: (payload.confidence || '').trim(),
        topics: Array.isArray(payload.topics) && payload.topics.length > 0 ? payload.topics : inferred.topics,
        chain_nodes:
          Array.isArray(payload.chainNodes) && payload.chainNodes.length > 0 ? payload.chainNodes : inferred.chain_nodes,
        tickers: entities,
        relations,
        ...(payload.subsystem ? { subsystem: String(payload.subsystem).trim() } : {}),
        ...(payload.marketRegime ? { market_regime: payload.marketRegime } : {}),
        ...(payload.timeframe ? { timeframe: String(payload.timeframe).trim() } : {}),
        ...(payload.hlgRationale &&
        (payload.hlgRationale.mechanism || payload.hlgRationale.preconditions || payload.hlgRationale.invalidationTrigger)
          ? {
              hlg_rationale: {
                mechanism: String(payload.hlgRationale.mechanism || '').trim(),
                preconditions: Array.isArray(payload.hlgRationale.preconditions)
                  ? payload.hlgRationale.preconditions.map((x) => String(x || '').trim()).filter(Boolean)
                  : String(payload.hlgRationale.preconditions || '').trim(),
                invalidation_trigger: String(payload.hlgRationale.invalidationTrigger || '').trim(),
                ...(Array.isArray(payload.hlgRationale.evidenceRefs) && payload.hlgRationale.evidenceRefs.length > 0
                  ? {
                      evidence_refs: payload.hlgRationale.evidenceRefs
                        .map((x) => String(x || '').trim())
                        .filter(Boolean)
                        .slice(0, 12),
                    }
                  : {}),
              },
            }
          : {}),
        sources_raw: payload.source.trim(),
        legacy_meta: {
          raw_heading: rawHeading,
          original_batch: batchTitle,
          batch_order: 1,
          original_category_tag: payload.categoryTag?.trim() || '',
          order_in_source: nextNum,
          anchor_id: `cognition-${id}`,
          source_start_line: 1,
          source_end_line: 1,
          enrichment_status: 'v2_native',
        },
      };

      const cogHlgRatNotes =
        payload.hlgRationale &&
        (payload.hlgRationale.mechanism || payload.hlgRationale.preconditions || payload.hlgRationale.invalidationTrigger)
          ? [
              '## 附注与补充字段',
              payload.hlgRationale.mechanism ? `- **附注-深度解析机理(τ)**：${String(payload.hlgRationale.mechanism).trim()}` : null,
              payload.hlgRationale.preconditions
                ? `- **附注-深度解析前提(τ)**：${
                    Array.isArray(payload.hlgRationale.preconditions)
                      ? payload.hlgRationale.preconditions.join('；')
                      : String(payload.hlgRationale.preconditions).trim()
                  }`
                : null,
              payload.hlgRationale.invalidationTrigger
                ? `- **附注-深度解析证伪锚点(τ)**：${String(payload.hlgRationale.invalidationTrigger).trim()}`
                : null,
            ]
              .filter(Boolean)
              .join('\n')
          : null;

      const bodyParts = [
        `## 事实与要点（原件无损迁入）\n${payload.facts.trim()}`,
        `## 来源\n${payload.source.trim()}`,
        `## 产业含义（分析）\n${(payload.industryImplications || '待补充产业含义分析').trim()}`,
        `## A股映射（分析）\n${(payload.aShareMapping || '待补充 A 股映射分析').trim()}`,
        `## 失效与更新条件\n${payload.invalidationConditions.trim()}`,
        relText ? `## 原文关联说明\n- **关联**：${relText}` : null,
        cogHlgRatNotes,
        `## 原卡更新日志\n${date} 正式入库（${payload.batchName?.trim() || '日常维护批次'}）。`,
      ].filter(Boolean);

      const relLabel = `kb/cards/cognition/C-${id}.md`;
      const absPath = path.join(cogDir, `C-${id}.md`);
      registerFile(makeFileKey('kb_cognition', id), absPath, relLabel, {
        existedBefore: false,
        before: '',
        after: stringifyFrontmatter({ ...fm, ...candidateFields(action, payload) }, bodyParts.join('\n\n')),
        versionBefore: 'new',
        versionAfter: date,
      });
      targetIds.push(`C:${id}`, `认知卡 ${id}`);
      summaryBullets.push(`单卡新建：新增认知卡 C:${id}（${payload.title.trim()}）→ ${relLabel}，写后自动刷新活视图与本地索引。`);
    }
  }

  // =========================================================================
  // 7. 认知卡追加增订或状态标记（仅修改单卡 C-NNN.md）
  // =========================================================================
  else if (action === 'cognition.appendAmendment' || action === 'cognition.markStatus') {
    const id = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const absPath = path.join(cogDir, `C-${id}.md`);
    const fileState = readVirtualOrDisk(absPath, virtualFiles);
    if (!fileState.exists) validationErrors.push(`未找到认知卡 C:${id}（${id}）。`);
    if (action === 'cognition.appendAmendment' && !payload.content?.trim()) {
      validationErrors.push('增订内容不能为空。');
    }
    if (action === 'cognition.markStatus' && [payload.validUntil, payload.nextCheckDate].some((value) => value != null && !isValidCalendarDate(value))) {
      validationErrors.push('认知卡到期和复核日期必须为有效日期。');
    }
    if (action === 'cognition.markStatus' && !payload.statusType) {
      validationErrors.push('请选择状态标记类型。');
    }

    if (validationErrors.length === 0) {
      const { frontmatter: fm, body } = parseFrontmatter(fileState.content);
      const oldUpdated = fm.updated_at || fm.ingested_at || 'v2';
      fm.updated_at = date;
      let nextBody = body;
      let summaryLine = '';

      if (action === 'cognition.appendAmendment') {
        if (fm.status !== 'active' || fm.id !== 'C:' + id) validationErrors.push('仅允许增订匹配的活跃认知卡。');
        recordAmendmentSource(fm, payload, date);
        const note = payload.batchNote?.trim() || '跨源互证增订';
        nextBody = appendBulletToSection(body, '## 增订与校准记录', `- **${date} 增订（${note}）**：${payload.content.trim()}`);
        fm.relations = relationsFor(fm.relations, `C:${id}`, extractRefs(payload.content));
        summaryLine = `增订认知卡 C:${id}（${note}，不覆盖原数据）`;
      } else {
        if (fm.status === 'revoked') validationErrors.push('撤销卡只读，不能通过改状态复用。');
        const statusDetail = String(payload.statusDetail || payload.reason || '').trim();
        let badge = '';
        if ((payload.statusType === 'updated' || payload.statusType === 'superseded') && payload.targetCardId) {
          const targetId = parseTargetId(payload.targetCardId, 'C');
          const target = targetId && readVirtualOrDisk(path.join(cogDir,'C-' + targetId + '.md'),virtualFiles);
          const targetFm = target?.exists && parseFrontmatter(target.content).frontmatter;
          if (!targetId || targetId === id || targetFm?.id !== 'C:' + targetId || targetFm?.status !== 'active') {
            validationErrors.push('替代目标必须是另一张活跃认知卡。');
          }
          badge = `【已更新→卡号${targetId}】`;
          fm.status = 'superseded';
          fm.relations = Array.isArray(fm.relations) ? [...fm.relations] : [];
          if (!fm.relations.some((r) => r.type === 'superseded_by' && r.target === `C:${targetId}`)) {
            fm.relations.push({ type: 'superseded_by', target: `C:${targetId}`, note: statusDetail || '已更新替代' });
          }
        } else if (payload.statusType === 'superseded') {
          badge = `【${date} 已替代：${statusDetail || '待补充新卡引用'}】`;
          fm.status = 'superseded';
        } else if (payload.statusType === 'falsified' || payload.statusType === 'partially_falsified') {
          badge = `【⚠️部分证伪 ${date}：${statusDetail || '待补充依据'}】`;
          fm.status = 'partially_falsified';
        } else if (payload.statusType === 'archived') {
          badge = `【${date} 整卡归档】`;
          fm.status = 'archived';
        } else if (payload.statusType === 'extend' || payload.statusType === 'active') {
          fm.status = 'active';
          const hasExplicitDate = payload.validUntil || payload.nextCheckDate;
          fm.valid_until = payload.validUntil || (hasExplicitDate && fm.valid_until) || addDaysISO(date, 90);
          fm.next_check_date = payload.nextCheckDate || (hasExplicitDate && fm.next_check_date) || addDaysISO(date, 60);
          validationErrors.push(...validateCandidate(action, { ...payload, validUntil: fm.valid_until, nextCheckDate: fm.next_check_date }, fm));
          Object.assign(fm, candidateFields(action, payload));
          badge = '【' + date + ' 复核延期至 ' + fm.valid_until + '】';
        }
        if (badge) {
          fm.legacy_meta = {
            ...(fm.legacy_meta || {}),
            raw_heading: `${fm.legacy_meta?.raw_heading || `## 认知卡 ${id} | ${fm.title}`}${badge}`,
          };
          if (statusDetail) {
            nextBody = appendBulletToSection(
              body,
              '## 增订与校准记录',
              `- **${date} 状态更新**：${badge} ${statusDetail}`
            );
          }
        }
        summaryLine = `更新认知卡 C:${id} 状态标记为 ${badge || fm.status}`;
      }

      const relLabel = `kb/cards/cognition/C-${id}.md`;
      registerFile(makeFileKey('kb_cognition', id), absPath, relLabel, {
        existedBefore: true,
        before: fileState.content,
        after: stringifyFrontmatter(fm, nextBody),
        versionBefore: oldUpdated,
        versionAfter: date,
      });
      targetIds.push(`C:${id}`, `认知卡 ${id}`);
      summaryBullets.push(`单卡更新：${summaryLine}（${relLabel}）。`);
    }
  }

  // =========================================================================
  // 8. 认知卡高级原文编辑
  // =========================================================================
  else if (action === 'cognition.changeGrade') {
    const id = parseTargetId(payload.cardId, 'C');
    const file = path.join(cogDir, 'C-' + id + '.md');
    const before = readVirtualOrDisk(file, virtualFiles).content;
    edits.checkSource(before, payload.expectedTargetSha256);
    const fm = parseFrontmatter(before).frontmatter;
    const grade = String(payload.primaryGrade || '');
    const reason = String(payload.reason || '').trim();
    if (fm.id !== 'C:' + id || fm.status !== 'active' || !/^[ABC]$/.test(grade) || grade === fm.primary_grade ||
        !reason || payload.humanOverrideConfirmed !== true) validationErrors.push('须确认有效改级并写明依据，仅可变更活跃卡。');
    else {
      const trail = Array.isArray(fm.grade_revisions) ? fm.grade_revisions : [];
      const revision = { date, from: fm.primary_grade, to: grade, reason, approved_by: 'local_user' };
      const after = edits.patchScalars(before, { primary_grade: grade, updated_at: date, grade_revisions: [...trail, revision] });
      const key = makeFileKey('kb_cognition', id);
      registerFile(key, file, 'kb/cards/cognition/C-' + id + '.md', { existedBefore: true, before, after,
        versionBefore: fm.primary_grade, versionAfter: grade });
      files[key].preserveBytes = true;
      targetIds.push(fm.id);
      summaryBullets.push(fm.id + ' 证据主等级 ' + fm.primary_grade + ' → ' + grade + '，依据 ' + reason);
    }
  }
  else if (action === 'cognition.editCardRaw') {
    const id = parseTargetId(payload.cardId, 'C');
    const absPath = path.join(cogDir, 'C-' + id + '.md');
    const file = readVirtualOrDisk(absPath, virtualFiles);
    if (!file.exists) validationErrors.push('目标卡不存在。');
    else {
      const label = 'kb/cards/cognition/C-' + id + '.md';
      const key = makeFileKey('kb_cognition', id);
      const after = edits.editCard(file.content, payload, date, 'C:' + id);
      registerFile(key, absPath, label, { existedBefore: true, before: file.content, after,
        versionBefore: edits.hash(file.content), versionAfter: edits.hash(after) });
      files[key].preserveBytes = true;
      targetIds.push('C:' + id);
      summaryBullets.push('原件正文修订 C:' + id + ' ' + (payload.summary || ''));
    }
  }

  // =========================================================================
  // 9. 台账新增标的研判记录（继续写 现行三库/研判与复盘台账.md）
  // =========================================================================
  else if (action === 'ledger.createJudgment') {
    const evidence = checkJudgmentChartEvidence(payload);
    if (evidence.error) validationErrors.push(evidence.error);
    const ledgerState = ensureLedgerText(paths.ledger, virtualFiles, date);
    const parsedLedger = parseLedger(ledgerState.content);
    const recordKey = payload.recordKey?.trim() || parsedLedger.stats.nextJudgmentKey;
    if (!payload.target?.trim()) validationErrors.push('请填写标的名称与代码。');
    if (!payload.conclusion?.trim()) validationErrors.push('请填写一句话综合结论。');
    const validHyps = (payload.hypotheses || []).filter((h) => h.claim?.trim());
    if (validHyps.length === 0) validationErrors.push('至少填写 1 条可证伪的关键假设（含验证方式/时点/证伪条件）。');

    if (validationErrors.length === 0) {
      const oldVer = parsedLedger.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const anchor = `l-judge-${recordKey.replace('#', '')}-${date.replaceAll('-', '')}`;
      const heading = `研判记录 ${recordKey}（${payload.target.trim()}，${date}）`;
      const hypLines = validHyps.map(
        (h, idx) =>
          `  - H${idx + 1}：${h.claim.trim()}｜验证方式：${(h.verifyMethod || '待补').trim()}｜验证时点：${(h.verifyDate || '待定').trim()}｜证伪条件：${(h.falsifyCond || '待补').trim()}`
      );
      const block = [
        '',
        '---',
        '',
        `<a id="${anchor}"></a>`,
        '',
        `## ${heading}`,
        '',
        evidence.id ? `- 看图证据快照：${evidence.id}` : null,
        `- 标的：${payload.target.trim()}`,
        `- 研判日期：${date}（数据截止：${payload.dataCutoff?.trim() || date}）`,
        `- 评分：${payload.score ?? '待定'} / 10（仅供研究，不构成投资建议）`,
        `- 市场状态与双线定位：${(payload.marketState || '趋势池 / 短线池分别管理').trim()}`,
        `- 一句话结论：${payload.conclusion.trim()}`,
        payload.industryPosition?.trim() ? `- 产业定位：${payload.industryPosition.trim()}` : null,
        payload.bullArgs?.trim() ? `- 多头核心论断：${payload.bullArgs.trim()}` : null,
        payload.bearArgs?.trim() ? `- 空头核心论断：${payload.bearArgs.trim()}` : null,
        payload.tradingStructure?.trim() ? `- 交易结构（介入/失效/仓位边界）：${payload.tradingStructure.trim()}` : null,
        payload.behavioralCheck?.trim() ? `- 行为金融检视：${payload.behavioralCheck.trim()}` : null,
        `- 关键假设清单：`,
        ...hypLines,
        `- 引用卡片（方法论）：${(payload.methodIds || '待关联').trim()}；认知卡：${(payload.cognitionIds || '待关联').trim()}`,
      ]
        .filter((x) => x !== null)
        .join('\n');

      let lNext = appendTocRows(ledgerState.content, [`| H2 | [${escapeTocTitle(heading)}](#${anchor}) | ${date} 新增标的研判 | — |`]) + '\n' + block;
      const summaryLine = `新增标的研判 ${recordKey}（${payload.target.trim()}，评分 ${payload.score ?? '待定'}/10）`;
      lNext = updateLedgerHeader(lNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        latestDailyDate: parsedLedger.stats.latestDailyDate,
      });

      registerFile('ledger', paths.ledger, '研判与复盘台账.md', {
        existedBefore: ledgerState.existedBefore,
        before: ledgerState.existedBefore ? ledgerState.content : '',
        after: lNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      });
      targetIds.push(`研判 ${recordKey}`);
      summaryBullets.push(`研判与复盘台账 ${oldVer} → ${newVer}：新增 ${heading}，含 ${validHyps.length} 条可证伪假设。`);
    }
  }

  // =========================================================================
  // 9b. 台账追加标的研判 / 前瞻观察锚复盘回填（保留历史正文及 ①-⑧ 字节级不动）
  // =========================================================================
  else if (action === 'ledger.appendJudgmentBackfill') {
    const ledgerState = ensureLedgerText(paths.ledger, virtualFiles, date);
    const backfill = buildJudgmentBackfill(ledgerState.content, payload, date);
    validationErrors.push(...backfill.errors);
    if (!backfill.errors.length) {
      registerFile('ledger', paths.ledger, '研判与复盘台账.md', {
        existedBefore: ledgerState.existedBefore,
        before: ledgerState.existedBefore ? ledgerState.content : '',
        after: backfill.after,
        versionBefore: backfill.oldVersion,
        versionAfter: backfill.newVersion,
      });
      targetIds.push(payload.targetAnchorId || payload.anchorId || payload.recordKey);
      summaryBullets.push(`研判与复盘台账追加 ${backfill.heading}。`);
    }
  }

  // =========================================================================
  // 10. 台账新增每日 A 股复盘（台账写盘 + v2 单卡可信度与 review-log.jsonl 原子联动）
  // =========================================================================
  else if (action === 'ledger.createDailyReview') {
    const ledgerState = ensureLedgerText(paths.ledger, virtualFiles, date);
    const parsedLedger = parseLedger(ledgerState.content);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) validationErrors.push('请填写有效的复盘日期 YYYY-MM-DD。');
    if (parsedLedger.dailyReviews.some((d) => d.date === date)) {
      validationErrors.push(`台账中已存在 ${date} 的日度复盘记录，请勿重复创建。`);
    }
    if (!payload.headline?.trim()) validationErrors.push('请填写当日盘面一句话定性标题。');
    if (!payload.marketFacts?.trim()) validationErrors.push('请填写指数与盘面事实（含数据来源）。');
    const windows = prepareDailyWindows({ ...payload, date }, parsedLedger.dailyReviews, { workspaceId: paths.projectRoot });
    validationErrors.push(...windows.errors);

    if (validationErrors.length === 0) {
      const oldLVer = parsedLedger.meta.version;
      const newLVer = bumpMinorVersion(oldLVer);
      const anchor = `l-daily-${date.replaceAll('-', '')}`;
      const heading = `复盘记录 ${date}（${payload.headline.trim()}）`;

      const anchorTable = formatAnchorTable(windows.checks);

      const credAdjusts = Array.isArray(payload.credibilityAdjustments)
        ? payload.credibilityAdjustments.filter((x) => x.cardId)
        : [];

      const credSectionLines = [];
      let workingJsonl = readVirtualOrDisk(reviewLogPath, virtualFiles);
      let jsonlAfter = workingJsonl.content;
      const linkedCards = [];

      for (const adj of credAdjusts) {
        const cid = parseTargetId(adj.cardId, 'M');
        if (!cid) { validationErrors.push('日复盘可信度调整须使用方法论编号。'); continue; }
        const cardPath = path.join(methodDir, `M-${cid}.md`);
        const registeredCard = files[makeFileKey('kb_method', cid)];
        const cardState = registeredCard ? { exists: true, content: registeredCard.after } : readVirtualOrDisk(cardPath, virtualFiles);
        let oldScore = null;
        let cardParsed = null;
        if (cardState.exists) {
          cardParsed = parseFrontmatter(cardState.content);
          if (typeof cardParsed.frontmatter.legacy_credibility?.score === 'number') {
            oldScore = cardParsed.frontmatter.legacy_credibility.score;
          }
        }
        const history = readCardReviewEvents(jsonlAfter, `M:${cid}`);
        const { delta, errors } = credibilityValidation(adj, cardParsed?.frontmatter, cid, history, { daily: true });
        if (!cardParsed && payload.syncMethodology !== false) errors.push(`未找到方法论卡 M:${cid}。`);
        if (errors.length) { validationErrors.push(...errors); continue; }
        const newScore = oldScore == null ? null : Math.max(0, Math.min(1, Number((oldScore + delta).toFixed(2))));
        const tag = oldScore == null ? '未评级' : delta > 0 ? `${oldScore}→${newScore}，+${delta}` : delta < 0 ? `${oldScore}→${newScore}，${delta}` : `${oldScore}维持`;
        credSectionLines.push(`- ${cid}（${tag}）：${(adj.reason || '按框架记录').trim()}`);

        if (payload.syncMethodology !== false && cardParsed) {
          const fm = cardParsed.frontmatter;
          const oldUpdated = fm.updated_at || fm.created_at || 'v2';
          const retireTag = newScore != null && newScore < 0.3 && !isArchivedCard(fm) ? '【待淘汰】' : '';
          fm.updated_at = date;
          if (delta !== 0) {
            fm.legacy_credibility = {
              ...(fm.legacy_credibility || {}),
              score: newScore,
              raw: `${newScore}${retireTag}（${date.slice(5)}复盘${delta > 0 ? `+${delta}` : delta}）`,
            };
          }
          if (delta !== 0 && newScore < 0.3 && !isArchivedCard(fm)) fm.status = 'pending_retire';
          const nextCount = Number(fm.epistemic?.review_event_count || 0) + 1;
          const evRes = buildReviewEventLine({
            existingJsonl: jsonlAfter,
            date,
            cardId: `M:${cid}`,
            delta,
            oldScore,
            newScore,
            reason: (adj.reason || '见台账同日复盘').trim(),
            regime: Array.isArray(fm.regimes) && fm.regimes[0] ? fm.regimes[0] : 'all',
            ledgerRef: adj.ledgerRef,
            evidenceChainId: adj.evidenceChainId,
            reviewVerdict: adj.verdict, payload: adj, history,
            overrideReason: hasHumanProtectionOverride(adj) ? adj.overrideReason.trim() : null,
          });
          const independentChains = updateIndependentChains(history, evRes.eventObj, fm.epistemic);
          jsonlAfter = evRes.nextJsonl;

          fm.epistemic = {
            ...(fm.epistemic || {}),
            review_event_count: nextCount,
            ...(evRes.eventObj.evidence_verified ? { legacy_chains: fm.epistemic?.legacy_chains ?? fm.epistemic?.independent_chains ?? 0,
              legacy_verification_tier: fm.epistemic?.legacy_verification_tier || fm.epistemic?.verification_tier || 'unverified' } : {}),
            independent_chains: independentChains,
            verification_tier: evRes.eventObj.evidence_verified
          ? deriveVerificationTier(independentChains) : fm.epistemic?.verification_tier || deriveVerificationTier(independentChains),
          };

          const relCard = `kb/cards/methodology/M-${cid}.md`;
          registerFile(makeFileKey('kb_method', cid), cardPath, relCard, {
            existedBefore: true,
            before: registeredCard?.before ?? cardState.content,
            after: stringifyFrontmatter(fm, cardParsed.body),
            versionBefore: registeredCard?.versionBefore || oldUpdated,
            versionAfter: date,
          });

          linkedCards.push(`M:${cid}`);
        }
      }

      if (linkedCards.length > 0) {
        registerFile('kb_review_log', reviewLogPath, 'kb/events/review-log.jsonl', {
          existedBefore: workingJsonl.exists,
          before: workingJsonl.content,
          after: jsonlAfter,
          versionBefore: 'jsonl',
          versionAfter: date,
        });
        summaryBullets.push(`单卡复盘联动：回填 ${linkedCards.join('/')} 共 ${linkedCards.length} 张单卡并追加 review-log.jsonl。`);
      }

      const finalCredLines =
        credSectionLines.length > 0
          ? credSectionLines
          : ['- 本日无卡片可信度数值调整（全部高频卡维持现值）。'];

      const sopSource = payload.nextDaySop || payload.structuredSidecar?.nextDaySop || null;
      const hasSopInPayloadSections =
        (Array.isArray(payload.sections) &&
          payload.sections.some((s) =>
            /开盘观察时间轴 SOP|二维条件仓位观察栅格|定价观察锚隔离/.test(String(s?.content || s?.title || ''))
          )) ||
        /开盘观察时间轴 SOP/.test(String(payload.nextAnchors || ''));
      const sopMarkdownLines =
        !hasSopInPayloadSections && sopSource && typeof formatNextDaySopMarkdownLines === 'function'
          ? formatNextDaySopMarkdownLines(sopSource)
          : [];

      const block = [
        '',
        '---',
        '',
        `<a id="${anchor}"></a>`,
        '',
        `## ${heading}`,
        '',
        '### 一、前置检查与数据口径',
        `- 交易日：${date}；数据来源与口径：${(payload.dataSource || '用户实盘取数').trim()}。`,
        payload.evidenceCutoff ? `- 证据冻结时点：${payload.evidenceCutoff}` : null,
        '',
        '### 二、隔夜美股与宏观事件（框架增订①）',
        (payload.macroNotes || '- 无重大宏观变量。').trim(),
        '',
        '### 三、指数与盘面事实',
        payload.marketFacts.trim(),
        '',
        '### 四、日内结构（框架增订②）',
        (payload.intradayStructure || '- 待补充分钟级分时结构与关键转折点。').trim(),
        '',
        '### 五、主跌段拆分：投机高标 vs 价值成长',
        (payload.dualLineSplit || '- 投机高标与价值成长两线独立管理，不互相强清。').trim(),
        '',
        '### 六、上期跟踪锚逐条回填',
        anchorTable,
        '',
        '### 七、卡片可信度调整（三处一致）',
        ...finalCredLines,
        '',
        '### 八、方法论失效 vs 应用错误',
        `- **方法论失效**：${(payload.methodFailure || '无').trim()}`,
        `- **应用错误**：${(payload.applicationError || '无新增').trim()}`,
        '',
        '### 九、行为金融检视（常设模块）',
        (payload.behavioralReview || '- 保持事实与叙事分离，防范锚定与近因偏差。').trim(),
        '',
        '### 十、评分与下一交易日观察（仅供研究，不构成投资建议）',
        `- **${date.slice(5)}盘面评分：${payload.score ?? '5.0'}/10**。${(payload.scoreReason || '').trim()}`,
        `- **市场状态**：${(payload.marketState || '待标注').trim()}`,
        `- **次日跟踪锚**：${(payload.nextAnchors || '① 待补充次日关键观察锚').trim().split(/\r?\n/)[0]}`,
        ...sopMarkdownLines,
        '',
        `**缺口登记（更新）**：${(payload.gaps || '无新增数据缺口').trim()}`,
        '',
        `**优化建议（待拍板，不得擅自落库）**：①-⑧维持待拍板，未拍板规则不自动执行。`,
        formatRules(windows.rules),
      ]
        .filter((x) => x !== null)
        .join('\n');

      let lNext = appendTocRows(ledgerState.content, [`| H2 | [${escapeTocTitle(heading)}](#${anchor}) | ${date} 日度复盘 | — |`]) + '\n' + block;
      const lSummary = `${date} 日度复盘入库（${payload.headline.trim()}，评分 ${payload.score ?? '5.0'}/10）`;
      lNext = updateLedgerHeader(lNext, {
        oldVersion: oldLVer,
        newVersion: newLVer,
        date,
        summaryLine: lSummary,
        latestDailyDate: date,
      });

      registerFile('ledger', paths.ledger, '研判与复盘台账.md', {
        existedBefore: ledgerState.existedBefore,
        before: ledgerState.existedBefore ? ledgerState.content : '',
        after: lNext,
        versionBefore: oldLVer,
        versionAfter: newLVer,
      });
      targetIds.push(date, ...linkedCards);
      summaryBullets.push(`研判与复盘台账 ${oldLVer} → ${newLVer}：新增 ${date} 日度复盘并同步目录。`);
    }
  }

  // =========================================================================
  // 11. 同步三库头部版本互挂声明（KB v2 下自动无损跳过）
  // =========================================================================
  else if (action === 'maintenance.syncCompanionVersions') {
    summaryBullets.push('当前工作空间已处于多文件卡片库模式，无需同步传统三库单文件头部版本互挂。');
  }

  // =========================================================================
  // 12. 撤销 / 删除方法论卡片
  // =========================================================================
  else if (action === 'methodology.revokeCard') {
    const id = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const absPath = path.join(methodDir, `M-${id}.md`);
    const fileState = readVirtualOrDisk(absPath, virtualFiles);
    if (!fileState.exists) validationErrors.push(`未找到方法论卡片 M:${id}（${id}）。`);
    const reason = String(payload.reason || '用户指令撤销/清理').trim();
    if (payload.hardDelete) validationErrors.push('仅支持撤销并保留原编号。');

    if (validationErrors.length === 0) {
      const { frontmatter: fm, body } = parseFrontmatter(fileState.content);
      const relLabel = `kb/cards/methodology/M-${id}.md`;
      {
        const oldUpdated = fm.updated_at || 'v2';
        fm.status = 'revoked';
        fm.card_kind = 'tombstone';
        fm.updated_at = date;
        if (fm.legacy_meta?.raw_heading && !/已撤销/.test(fm.legacy_meta.raw_heading)) {
          fm.legacy_meta.raw_heading = `${fm.legacy_meta.raw_heading}【已撤销 ${date}】`;
        }
        const nextBody = appendBulletToSection(body, '## 增订记录', `- **撤销记录 ${date}**：${reason}`);
        registerFile(makeFileKey('kb_method', id), absPath, relLabel, {
          existedBefore: true,
          before: fileState.content,
          after: stringifyFrontmatter(fm, nextBody),
          versionBefore: oldUpdated,
          versionAfter: date,
        });
        summaryBullets.push(`单卡撤销：将 ${relLabel} 转为 tombstone（保留编号不复用，原因：${reason}）。`);
      }
      targetIds.push(`M:${id}`, `卡片 ${id}`);
    }
  }

  // =========================================================================
  // 13. 删除 / 移除行业前沿认知卡
  // =========================================================================
  else if (action === 'cognition.removeCard') {
    const id = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const absPath = path.join(cogDir, `C-${id}.md`);
    const fileState = readVirtualOrDisk(absPath, virtualFiles);
    if (!fileState.exists) validationErrors.push(`未找到认知卡 C:${id}（${id}）。`);
    const reason = String(payload.reason || '用户指令清理/移出').trim();

    if (validationErrors.length === 0) {
      const { frontmatter: fm } = parseFrontmatter(fileState.content);
      const relLabel = `kb/cards/cognition/C-${id}.md`;
      if (fm.status === 'revoked') validationErrors.push('该卡已撤销。');
      const after = edits.patchScalars(fileState.content, { status: 'revoked', card_kind: 'tombstone',
        revoked_at: date, revoked_reason: reason, updated_at: date });
      registerFile(makeFileKey('kb_cognition', id), absPath, relLabel, {
        existedBefore: true, before: fileState.content, after, versionBefore: fm.updated_at || 'v2', versionAfter: date,
      });
      targetIds.push('C:' + id);
      summaryBullets.push('撤销 C:' + id + '，保留原件和编号。');
    }
  } else {
    validationErrors.push(`不支持的写库操作：${action}`);
  }

  const diffs = Object.entries(files).map(([key, f]) => ({
    key,
    label: f.label,
    versionBefore: f.versionBefore,
    versionAfter: f.versionAfter,
    diff: buildUnifiedDiff(f.before, f.after, f.label),
  }));

  return bindRelationTargets({
    ok: validationErrors.length === 0,
    kbMode: 'v2',
    action,
    date,
    targetIds,
    validationErrors,
    summaryBullets,
    diffs,
    files,
  }, kbDir, targets, virtualFiles);
}

module.exports = {
  assertRelationTargets,
  relationPreviewHashes,
  buildKbV2MutationPlan,
  appendBulletToSection,
  ALLOWED_DELTAS,
  credibilityValidation,
  hasHumanProtectionOverride,
  isRevokedCard,
};
