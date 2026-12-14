'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { workspaceStateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');

const STORE_VERSION = 1;
const STATUSES = new Set(['CandidateIndexed', 'HumanVerified', 'Disputed']);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EDGE_PREFIXES = new Map([['methodology', 'M'], ['cognition', 'C'], ['conflict', 'CF']]);

// Keep the directed-key rules in sync with src/utils/citationVerifyStore.ts.
function canonicalizeEdgeKey(rawKey) {
  const key = rawKey.trim();
  if (key.startsWith('entity:')) return key;
  const match = /^([^<>]+?)(->|<-)([^<>]+)$/.exec(key);
  if (!match) return key;
  const normalizeEndpoint = (token) => {
    const endpoint = /^([^:]+):(.+)$/.exec(token.trim());
    if (!endpoint || !endpoint[2].trim()) return null;
    const prefix = endpoint[1].trim();
    return `${EDGE_PREFIXES.get(prefix) ?? prefix}:${endpoint[2].trim()}`;
  };
  const left = normalizeEndpoint(match[1]);
  const right = normalizeEndpoint(match[3]);
  if (!left || !right) return key;
  return match[2] === '->' ? `${left}->${right}` : `${right}->${left}`;
}

function validationError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function validateKey(key) {
  if (typeof key !== 'string' || !key.trim() || key.length > 200 || RESERVED_KEYS.has(key.trim())) {
    throw validationError('无效的引用复核键');
  }
  return canonicalizeEdgeKey(key);
}

function validateStatus(status) {
  if (!STATUSES.has(status)) throw validationError('无效的引用复核状态');
}

function storePath() {
  return workspaceStateFile('citation-verifications.local.json');
}

function parseTimestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : -Infinity;
}

function mergeRecord(records, key, rec) {
  const time = parseTimestamp(rec.verifiedAt);
  const prev = records[key];
  if (rec.status === 'CandidateIndexed') {
    if (!prev || !Number.isFinite(time) || time < parseTimestamp(prev.verifiedAt)) return false;
    delete records[key];
    return true;
  }
  if (prev && time < parseTimestamp(prev.verifiedAt)) return false;
  records[key] = {
    status: rec.status,
    note: rec.note ? String(rec.note).trim() : '',
    verifiedAt: Number.isFinite(time) ? new Date(time).toISOString() : '',
    updatedBy: rec.updatedBy ? String(rec.updatedBy) : 'local',
  };
  return true;
}

function getStoreSnapshot(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: STORE_VERSION, updatedAt: null, records: Object.create(null) };
    throw Object.assign(new Error('无法读取引用复核文件', { cause: error }), { statusCode: 500 });
  }

  try {
    const payload = JSON.parse(raw);
    if (!payload?.records || typeof payload.records !== 'object' || Array.isArray(payload.records)) {
      throw new Error('无效的复核文件结构');
    }
    const records = Object.create(null);
    for (const [rawKey, rec] of Object.entries(payload.records)) {
      const key = validateKey(rawKey);
      validateStatus(rec?.status);
      mergeRecord(records, key, rec);
    }
    return { version: payload.version || STORE_VERSION, updatedAt: payload.updatedAt || null, records };
  } catch (error) {
    throw Object.assign(new Error('引用复核文件损坏，已停止读写', { cause: error }), { statusCode: 500 });
  }
}

function persistStore(file, records) {
  const payload = { version: STORE_VERSION, updatedAt: new Date().toISOString(), records };
  atomicWriteFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

function getCitationVerifications() {
  const file = storePath();
  return { ok: true, workspaceKey: path.basename(file), ...getStoreSnapshot(file) };
}

function setCitationVerification({ key, status, note, updatedBy } = {}) {
  const canonicalKey = validateKey(key);
  validateStatus(status);
  const file = storePath();
  const { records } = getStoreSnapshot(file);
  if (status === 'CandidateIndexed') {
    delete records[canonicalKey];
  } else {
    const prev = records[canonicalKey];
    records[canonicalKey] = {
      status,
      note: (note == null ? '' : String(note).trim()) ||
        (prev?.status === status ? prev.note : '') ||
        (status === 'HumanVerified' ? '已核对原文与逻辑依据' : '存在口径/边界存疑待复核'),
      verifiedAt: new Date().toISOString(),
      updatedBy: updatedBy || prev?.updatedBy || 'local',
    };
  }
  return {
    ok: true,
    workspaceKey: path.basename(file),
    key: canonicalKey,
    record: records[canonicalKey] || { status: 'CandidateIndexed' },
    ...persistStore(file, records),
  };
}

function batchMergeCitationVerifications(recordsMap = {}) {
  if (!recordsMap || typeof recordsMap !== 'object' || Array.isArray(recordsMap)) {
    throw validationError('无效的引用复核记录');
  }
  const file = storePath();
  const { records } = getStoreSnapshot(file);
  let merged = 0;
  for (const [rawKey, rec] of Object.entries(recordsMap)) {
    const key = validateKey(rawKey);
    validateStatus(rec?.status);
    if (mergeRecord(records, key, rec)) merged += 1;
  }
  return { ok: true, workspaceKey: path.basename(file), merged, ...persistStore(file, records) };
}

module.exports = {
  getCitationVerifications,
  setCitationVerification,
  batchMergeCitationVerifications,
  canonicalizeEdgeKey,
  _citationVerifyStorePath: storePath,
};
