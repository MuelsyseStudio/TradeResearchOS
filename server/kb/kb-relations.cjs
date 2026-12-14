'use strict';

// These are proposals only. Lifecycle, review, provenance and supersession
// fields belong to separate write paths and must never be model-supplied.
function validTarget(target) {
  return typeof target === 'string' &&
    /^(?:[MC]:(?!000)\d{3}|CF:(?!00)(?:\d{2}|[1-9]\d{2}))$/.test(target);
}

function explicitRelations(list) {
  if (!Array.isArray(list)) return null;
  const byTarget = new Map();
  for (const edge of list) {
    if (!edge || typeof edge !== 'object' || Array.isArray(edge) ||
        Object.keys(edge).some(k => !['type', 'target', 'note'].includes(k))) return null;
    const { type, target, note } = edge;
    if (!['uses_method', 'related_to', 'conflicts_with'].includes(type) || !validTarget(target)) return null;
    if (note !== undefined && (typeof note !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(note))) return null;
    const prior = byTarget.get(target);
    if (prior && (type !== prior.type || note !== prior.note)) return null;
    byTarget.set(target, note === undefined ? { type, target } : { type, target, note });
  }
  return [...byTarget.values()];
}

function idList(raw, prefix) {
  if (raw === '' || raw === undefined) return '';
  const items = Array.isArray(raw) ? raw : [raw];
  const ids = new Set();
  for (const value of items) {
    const text = Number.isInteger(value) ? String(value).padStart(3, '0') : value;
    if (typeof text !== 'string') return null;
    const parts = text.normalize('NFKC').trim().split(/[\s,、;／/]+/);
    for (const part of parts) {
      if (!part) continue;
      const id = part.startsWith(prefix + ':') ? part.slice(2) : part;
      if (!/^\d{3}$/.test(id) || id === '000') return null;
      ids.add(id);
    }
  }
  return [...ids].join('、');
}

// Keep an invalid proposal visibly blocked (relations:null) through JSON round
// trips. Dropping it could cause the writer to infer stronger edges from prose.
function candidateRelations(raw = {}) {
  const fields = {};
  if (raw.relations !== undefined) fields.relations = explicitRelations(raw.relations);
  for (const [key, prefix] of [['relatedMethodIds', 'M'], ['relatedCognitionIds', 'C']]) {
    if (raw[key] === undefined) continue;
    fields[key] = idList(raw[key], prefix);
    if (fields[key] === null) return { relations: null };
  }
  return fields;
}

module.exports = { validTarget, candidateRelations };
