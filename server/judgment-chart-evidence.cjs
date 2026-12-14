'use strict';

const { EVIDENCE_ID_RE, getEvidenceSnapshotById } = require('./evidence-snapshot-store.cjs');

function chartEvidenceIds(form) {
  // Older research packets can use evidenceSnapshotId for a non-chart packet identifier.
  return [form.evidenceSnapshotId, form.evidenceRef?.evidenceSnapshotId]
    .filter(value => typeof value === 'string')
    .map(value => value.trim())
    .filter(value => /^EVID-/i.test(value));
}

function checkJudgmentChartEvidence(form) {
  const ids = chartEvidenceIds(form);
  if (!ids.length) return { id: null };
  const [id] = ids;
  if (!EVIDENCE_ID_RE.test(id) || ids.some(value => value !== id)) {
    return { error: '看图证据编号无效或不一致，请重新选择一份证据。' };
  }

  try {
    const found = getEvidenceSnapshotById(id);
    if (found?.integrity.ok) return { id };
  } catch (error) {
    if (error.code !== 'SNAPSHOT_CORRUPTED') throw error;
  }
  return { error: '当前工作区的看图证据缺失或校验失败，请重新选择。' };
}

module.exports = { chartEvidenceIds, checkJudgmentChartEvidence };
