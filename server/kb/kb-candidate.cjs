'use strict';

// Shared candidate boundary for AI, vault, HLG, and human-reviewed v2 writes.
// Missing publication dates stay unknown. Never infer them from the ingestion clock.
const text = v => typeof v === 'string' ? v.trim() : '';
const list = v => Array.isArray(v) ? v : text(v).split(/[,，、;；|]/u);
const labels = v => [...new Set(list(v).map(text).filter(Boolean))];
const fields = {
  eventDate: 'event_date', publishDate: 'publish_date', publishedAt: 'published_at',
  acquiredAt: 'acquired_at', datePrecision: 'date_precision', reviewMode: 'review_mode',
  reviewReason: 'review_reason', sourceSha256: 'source_sha256', sourceName: 'source_name',
  sourceVersion: 'source_version', evidenceBasis: 'evidence_basis', suggestedGrade: 'suggested_grade',
  hlgSourceId: 'hlg_source_id', hlgStagingId: 'hlg_staging_id', claimType: 'claim_type',
  validUntil: 'valid_until', nextCheckDate: 'next_check_date', support: 'relation_support',
};

function normalizeTickers(raw) {
  const byRole = new Map();
  for (const t of list(raw)) {
    const code = text(typeof t === 'string' ? t : t?.code).toUpperCase();
    if (!code) continue;
    const market = text(t?.market).toUpperCase() || code.match(/\.([A-Z]{2,6})$/)?.[1] || '';
    const role = text(t?.role) || 'mentioned';
    const row = { ...(typeof t === 'object' ? t : {}), code, market, role, name: text(t?.name) || code };
    byRole.set(JSON.stringify([code, market, role]), row);
  }
  return [...byRole.values()];
}

function normalizeCandidateFields(raw = {}) {
  const out = {};
  for (const [k, key] of Object.entries(fields)) {
    const v = raw[k] ?? raw[key];
    if (text(v)) out[k] = text(v);
  }
  for (const k of ['topics', 'chainNodes', 'domains', 'regimes', 'playbookRefs']) {
    const rows = labels(raw[k] ?? (k === 'chainNodes' ? raw.chain_nodes : undefined));
    if (rows.length) out[k] = rows;
  }
  const tickers = normalizeTickers(raw.tickers);
  if (tickers.length) out.tickers = tickers;
  if (Array.isArray(raw.claims)) out.claims = raw.claims;
  if (raw.coverage && typeof raw.coverage === 'object') out.coverage = raw.coverage;
  if (out.publishedAt && !out.publishDate) out.publishDate = out.publishedAt.slice(0, 10);
  if (!out.datePrecision && (out.publishDate || out.publishedAt)) {
    out.datePrecision = out.publishedAt?.includes('T') ? 'timestamp' : 'day';
  }
  return out;
}

function isoDay(value) {
  const d = new Date(value + 'T00:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(+d) && d.toISOString().slice(0, 10) === value;
}
function validTime(value) {
  return isoDay(value) || (isoDay(value.slice(0, 10)) &&
    /T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)));
}

// Use the final, named revision. Unqualified arrows must go back to review.
// A leading stock-market abbreviation or platform name is not an evidence grade.
function currentGradeText(value) {
  const parts = text(value).normalize('NFKC').replace(/^⚠️?\s*/u, '').split(/(?:→|->|⇒)/u);
  let current = parts.at(-1).trim().replace(/^\*{1,2}/u, '');
  if (parts.length > 1) {
    const revision = current.match(/^(?:下调|降级|降档|上调|升级|修正|改|调整)(?:为|至)\s*[:：]?\s*\**(.+)$/su);
    if (!revision) return '';
    current = revision[1].trim();
  }
  if (/非评级|待核验定级|未(?:予)?评级|未定级|未分级|暂无评级|不评级|无评级|待评级|尚未定级|未评定|不构成评级|无(?:证据)?等级|等级未知|未核实|暂不定级|待定级/u.test(current)) return '';
  // A template with all choices still present is not a completed grade.
  if (/^(?:(?:证据等级|证据级别|证据评级|评级)\s*[:：]?\s*)?A\s*\/\s*B\s*\/\s*C(?:\s*\/\s*D)?(?:$|\s|[(,;。])/u.test(current)) return '';
  return current;
}

function explicitGrade(value) {
  const s = currentGradeText(value);
  if (/(?<![A-Za-z0-9])D\s*(?:级|档)|(?:等级|评级|评为|调为|调至|降为|降至|实际为|改为|现为)\s*(?:为|是|:)?\s*D(?![A-Za-z0-9])/u.test(s)) return 'D';
  const named = [...s.matchAll(/(?:证据等级|证据级别|主评级|主等级|证据评级|评级|实际为|现为|降为|降至)\s*(?:为|是|:)?\s*([ABCD])(?![A-Za-z0-9]|股|站)/gu)];
  if (named.some(m => m[1] === 'D')) return 'D';
  const m = s.match(/^(?:(?:证据等级|主等级|证据级别|证据评级|主评级)\s*(?:为|是|:)?\s*)?([ABCD])(?:[+-])?(?=\s*(?:$|级|[(:,;。/、]|\*\*$))/u);
  if (!m || named.some(n => n[1] !== m[1])) return '';
  if (/(?:下调|降级|降档|上调|升级|修正|改|调整)(?:为|至)\s*[:：]?\s*[ABCD]/u.test(s)) return '';
  if (m[1] !== 'D' && /(?:^|[,+;/、(\s])D(?:级|[+-]?(?=$|[,;/、()\s]))/u.test(s)) return '';
  return m[1];
}

/**
 * 提取认知卡证据等级（A / B / C）
 * - 优先识别显式等级修订箭头后的当前有效等级（如 "A/B →**下调为B/C（...）**"）
 * - 剥离括号内含否定/剔除/覆盖/对比语境的非主等级说明子句（修复 C:138 括号附注误抽 A/B Bug）
 * - 保留真正并列多源的顶层与括号内子等级标注（如 C:135 "A（...）；B（...）"）
 * - 排除字母数字粘连与中文专词误匹配（如 144A 债券、A100、B200、C-096、A股）
 */
function extractEvidenceGrades(raw) {
  let s = currentGradeText(raw);
  if (!s) return [];
  const primary = explicitGrade(raw);
  if (primary === 'D') return ['D'];
  if (!primary && /(?:评级|等级|实际为|现为|降为|降至|下调|上调)/u.test(s)) return [];
  s = s.replace(/[ABCD]\s*(?:股|站|轮|类份额)/gu, ' ');

  const exclusionClauseRe =
    /(?:剔除|过滤|覆盖|排除|替代|高于|低于|不如|不及|弱于|强于|优于|劣于|原为|而非|并非|非[^，,；;。]{0,6}[A-C](?![A-Za-z0-9])|未达|不等同|不构成|不算|区别于|不同于|降级|升级|下调)/;
  s = s.replace(/[（(]([^）)]*)[）)]/g, (_full, inner) => {
    const parts = String(inner || '').split(/([，,；;。])/);
    let kept = '';
    for (let i = 0; i < parts.length; i += 2) {
      const clause = parts[i] || '';
      const sep = parts[i + 1] || '';
      if (!exclusionClauseRe.test(clause)) {
        kept += clause + sep;
      }
    }
    return kept ? `（${kept}）` : '';
  });

  const grades = [];
  for (const g of ['A', 'B', 'C']) {
    const re = new RegExp(`(?<![A-Za-z0-9])${g}(?!(?:[A-Za-z0-9]|-[A-Za-z0-9]|股))(?:[+\\-])?`);
    if (re.test(s)) grades.push(g);
  }
  return grades;
}

function candidateScore(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const score = Number(value);
  return Number.isFinite(score) && score >= 0 && score <= 1 ? score : null;
}

function parseTargetId(raw, expected) {
  const value = String(raw ?? '').trim();
  const match = /^(?:(M|C|CF):)?(\d{1,3})$/i.exec(value);
  if (!match || (match[1] && match[1].toUpperCase() !== expected) || Number(match[2]) < 1) return null;
  return match[2].padStart(expected === 'CF' ? 2 : 3, '0');
}

function validateCandidate(action, payload, existingFm = {}) {
  const errors = [];
  const amendment = ['cognition.appendAmendment','methodology.appendAmendment'].includes(action);
  if (!amendment && !['methodology.createCard', 'cognition.createCard', 'cognition.markStatus'].includes(action)) return errors;
  const f = normalizeCandidateFields(payload);
  if (action === 'methodology.createCard' && payload.credibility != null &&
      String(payload.credibility).trim() && candidateScore(payload.credibility) == null) {
    errors.push('可信度请留空或填写 0 到 1 之间的数值。');
  }
  if (action !== 'cognition.markStatus') {
    for (const [key, name] of [['eventDate', '事件日'], ['publishDate', '发布日期']]) {
      if (f[key] && !isoDay(f[key])) errors.push(name + '须为有效的 YYYY-MM-DD 日期。');
    }
    for (const [key, name] of [['publishedAt', '发布时间'], ['acquiredAt', '获取时间']]) {
      if (f[key] && !validTime(f[key])) errors.push(name + '须为日期或带时区的 ISO 时间。');
    }
    if (f.publishedAt && f.publishDate !== f.publishedAt.slice(0, 10)) errors.push('发布日期与发布时间不一致。');
    if (f.datePrecision && f.datePrecision !== (f.publishedAt?.includes('T') ? 'timestamp' : 'day')) errors.push('发布日期精度与原始时刻不一致。');
    if (amendment) return errors;
    if (/^(用户导入文献|用户粘贴文本|深度解析转化|待补充|来源不详|未知)$/u.test(text(payload.source))) {
      errors.push('请提供可核对的具体来源。');
    }
    if (action === 'cognition.createCard') {
      const grade = explicitGrade(payload.evidenceLevel);
      if (!grade || grade === 'D' || /待核验定级|尚未评级|未评级/u.test(text(payload.evidenceLevel))) errors.push('材料尚未完成证据定级，须补证审阅。');
      const prior = text(payload.evidenceLevel).split(/(?:→|->|⇒)/u).slice(0,-1);
      if (prior.some(raw => !explicitGrade(raw) || explicitGrade(raw) > grade) && !f.evidenceBasis) {
        errors.push('历史评级上调或未评级转正须注明人工审核依据。');
      }
      if (f.suggestedGrade && (f.suggestedGrade !== grade || !['A','B','C'].includes(grade)) && !f.evidenceBasis) {
        errors.push('修订建议等级须注明人工审核依据。');
      }
    }
  }
  if (action !== 'methodology.createCard') {
    const until = f.validUntil || existingFm?.valid_until;
    const check = f.nextCheckDate || existingFm?.next_check_date;
    if (f.reviewMode && !['continuous', 'event_calendar', 'post_expiry'].includes(f.reviewMode)) errors.push('复核方式无效。');
    if (f.reviewMode === 'event_calendar' && !(f.eventDate || existingFm?.event_date)) errors.push('事件日历复核需要明确事件日。');
    if (f.reviewMode === 'post_expiry' && (!until || !check || check <= until || !f.reviewReason)) {
      errors.push('到期后专项复核需要到期日、更晚的复核日和原因。');
    }
    if (until && check && check > until && !(f.reviewMode === 'post_expiry' && f.reviewReason)) {
      errors.push('首次复核日不能晚于到期日。到期后专项复核须明确选择并填写原因。');
    }
  }
  return errors;
}

function candidateFields(action, payload) {
  const status = action === 'cognition.markStatus';
  if (!status && !['methodology.createCard', 'cognition.createCard'].includes(action)) return {};
  const f = normalizeCandidateFields(payload);
  const out = action === 'cognition.createCard' ? { event_date: null, publish_date: null } : {};
  for (const [k, key] of Object.entries(fields)) {
    if (status && !['reviewMode', 'reviewReason'].includes(k)) continue;
    if (f[k]) out[key] = f[k];
  }
  if (!status) {
    if (f.tickers) out.tickers = f.tickers;
    if (f.claims) out.claims = f.claims;
    if (f.coverage) out.source_coverage = f.coverage;
  }
  return out;
}

function amendmentSource(payload) {
  const f = normalizeCandidateFields(payload);
  const record = {};
  for (const key of ['sourceName','sourceSha256','sourceVersion','eventDate','publishDate','publishedAt','datePrecision','acquiredAt']) {
    if (f[key]) record[fields[key]] = f[key];
  }
  if (!Object.keys(record).length) return null;
  record.content_sha256 = require('node:crypto').createHash('sha256').update(text(payload.content)).digest('hex');
  return record;
}

module.exports = { isoDay, normalizeCandidateFields, normalizeTickers, validateCandidate, candidateFields, amendmentSource, parseTargetId, explicitGrade, extractEvidenceGrades, candidateScore };
