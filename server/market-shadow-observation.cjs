'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BATCH = '政策反转与高低温影子盘_2026-11-29';
const dataError = message => Object.assign(new Error(message), { statusCode: 503 });

function parseCapture(raw) {
  try { return JSON.parse(raw); }
  catch { throw dataError('登记内容无法解析，请核对冻结记录。'); }
}

function observationTrack(observation, day, recordedAt) {
  if (observation?.track === 'reconstructed') return 'reconstructed';
  const stamp = Date.parse(recordedAt);
  if (observation?.track !== 'prospective' || !Number.isFinite(stamp)) return 'unverified';
  const localDate = new Date(stamp + 8 * 3600000).toISOString().slice(0, 10);
  return localDate === day ? 'prospective' : 'unverified';
}

function readObservation(observation, day) {
  if (observation?.day !== day || typeof observation.market !== 'object' || !observation.market ||
      typeof observation.combined !== 'object' || !observation.combined || Array.isArray(observation.combined) ||
      !Array.isArray(observation.policy_at_close) || !Array.isArray(observation.policy_transitions) ||
      !Array.isArray(observation.temperature_at_close) ||
      (observation.policy_accounts != null && !Array.isArray(observation.policy_accounts))) {
    throw dataError('登记日期或观察字段不完整，请核对冻结记录。');
  }
  // Individual policy experiments are not either of the two combined accounts.
  const { policy_accounts, ...result } = observation;
  result.interrupted_policy = (policy_accounts || [])
    .filter(item => item.status === 'interrupted_registration')
    .map(({ anchor, strict_missing_closes }) => ({ anchor, strict_missing_closes }));
  return result;
}

function getShadowObservation(projectRoot, asOfDate = null) {
  if (asOfDate !== null) {
    const time = Date.parse(asOfDate + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate) || !Number.isFinite(time) ||
        new Date(time).toISOString().slice(0, 10) !== asOfDate) {
      throw Object.assign(new Error('请选择有效的 YYYY-MM-DD 日期。'), { statusCode: 400 });
    }
  }
  const folder = path.join(projectRoot, BATCH, '前瞻');
  let db, row;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(path.join(folder, '登记.sqlite3'), { readOnly: true });
    row = asOfDate === null
      ? db.prepare('SELECT day, recorded_at, result FROM captures ORDER BY day DESC LIMIT 1').get()
      : db.prepare('SELECT day, recorded_at, result FROM captures WHERE day = ?').get(asOfDate);
  } catch {
    throw dataError('当前工作空间的影子盘登记库暂时无法读取。');
  } finally {
    db?.close();
  }
  if (row) {
    const observation = readObservation(parseCapture(row.result), row.day);
    return { ok: true, source: 'capture', day: row.day, recorded_at: row.recorded_at,
      track: observationTrack(observation, row.day, row.recorded_at), observation };
  }
  if (asOfDate !== null) return { ok: true, source: 'missing', day: asOfDate };
  let seed;
  try { seed = JSON.parse(fs.readFileSync(path.join(folder, '1127周末预案.json'), 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw dataError('登记库尚无记录，周末冻结预案暂时无法读取。'); }
  if (seed?.day !== '2026-11-27' || typeof seed.locked_at !== 'string' || !seed.locked_at.startsWith('2026-11-29')) {
    throw dataError('周末预案的日期与冻结标记不匹配。');
  }
  return { ok: true, source: 'weekend_plan', day: seed.day, locked_at: seed.locked_at,
    observation: readObservation(seed.observation, seed.day) };
}

function hasShadowObservationStore(projectRoot) {
  const folder = path.join(projectRoot, BATCH, '前瞻');
  return fs.existsSync(path.join(folder, '登记.sqlite3')) || fs.existsSync(path.join(folder, '1127周末预案.json'));
}

module.exports = { getShadowObservation, observationTrack, hasShadowObservationStore };
