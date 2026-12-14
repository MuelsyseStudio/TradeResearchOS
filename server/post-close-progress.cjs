'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { observationTrack } = require('./market-shadow-observation.cjs');

const LOGS = path.join('二级投研工作台总包', '05_研究与验收', '沪深行情自动更新_2026-11-30', '运行');
const PROOFS = path.join('行情温度独立验证_2026-11-29', '每日诊断');
const LEDGER = path.join('政策反转与高低温影子盘_2026-11-29', '前瞻', '登记.sqlite3');
const isDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day);

function events(folder, day) {
  const file = path.join(folder, day + '.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row.day === day && typeof row.checked_at === 'string' ? [row] : [];
    } catch { return []; } // A reader may see the last line during append.
  });
}

function getVerifiedIngestDay(root, day) {
  if (!isDay(day)) return null;
  const verified = events(path.join(root, LOGS), day).some(row =>
    ['updated', 'already_current'].includes(row.status) ||
    (Array.isArray(row.updated_days) && row.updated_days.includes(day)));
  return verified ? day : null;
}

function lastRegisteredDay(root, today) {
  const dbPath = path.join(root, LEDGER);
  if (!fs.existsSync(dbPath)) return null;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const { day, recorded_at, result } of db.prepare('SELECT day, recorded_at, result FROM captures WHERE day <= ? ORDER BY day DESC').iterate(today)) {
      if (!isDay(day)) continue;
      if (observationTrack(JSON.parse(result), day, recorded_at) !== 'prospective') continue;
      const file = path.join(root, PROOFS, day, '批次结果.json');
      if (!fs.existsSync(file)) continue;
      const proof = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (proof.date === day && proof.mode === 'daily' && proof.status === 'completed' &&
          proof.capture?.track !== 'reconstructed' &&
          ['captured', 'already_captured'].includes(proof.capture?.capture_status)) return day;
    }
    return null;
  } finally { db.close(); }
}

function issueText(row) {
  const msg = String(row.detail || '');
  // Do not echo upstream URLs, query strings or local paths into the cockpit.
  if (issueCode(row) === 'historical_bar_revised') return '历史指数行情与冻结记录不一致，原登记保留';
  if (issueCode(row) === 'database_busy') return '数据仓正在使用';
  if (/黑名单|login|认证|登录/i.test(msg)) return '行情源登录受限';
  if (/proxy|代理/i.test(msg)) return '数据源代理连接失败';
  if (/timeout|超时|connection|连接/i.test(msg)) return '数据源连接失败或超时';
  if (/conflict|冲突|不一致/i.test(row.status + msg)) return '数据或登记凭证不一致';
  const short = msg.replace(/https?:\/\/\S+|[A-Za-z]:[\\/]\S+/g, '').trim();
  return (/^[\u3400-\u9fff，。、；：与\s]{2,65}$/.test(short) ? short : row.status);
}

function issueCode(row) {
  const msg = String(row.detail || '');
  if (row.errorCode === 'historical_bar_revised' || /historical bar revised|历史指数行情已修订/i.test(msg)) return 'historical_bar_revised';
  if (row.errorCode === 'database_busy' ||
    /database (?:is )?(?:locked|busy)|conflicting lock|lock timeout|锁超时|占用|写锁/i.test(msg)) return 'database_busy';
  return null;
}

function getPostCloseProgress(root, now = new Date()) {
  const folder = path.join(root, LOGS);
  const local = new Date(now.getTime() + 8 * 3600000);
  const today = local.toISOString().slice(0, 10);
  const result = { connected: fs.existsSync(folder), today, marketDay: null, registrationDay: null,
    lastCheck: null, stage: null, issue: null, issueCode: null, registrationError: false, nextSlot: null };
  if (!result.connected) return result;
  const days = fs.readdirSync(folder).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .map(name => name.slice(0, 10)).filter(day => day <= today).sort().reverse();
  for (const day of days) {
    for (const row of events(folder, day)) {
      const verified = Array.isArray(row.updated_days) ? [...row.updated_days] : [];
      if (['updated', 'already_current'].includes(row.status)) verified.push(row.day);
      for (const d of verified) {
        if (isDay(d) && d <= day && (!result.marketDay || d > result.marketDay)) result.marketDay = d;
      }
    }
    if (result.marketDay && result.marketDay >= day) break;
  }
  try { result.registrationDay = lastRegisteredDay(root, today); }
  catch { result.registrationError = true; }
  const market = events(folder, today).at(-1);
  const registrations = events(path.join(folder, '登记'), today);
  const register = registrations.at(-1);
  const last = !market || (register && Date.parse(register.checked_at) > Date.parse(market.checked_at)) ? register : market;
  result.lastCheck = last?.checked_at || null;
  if (!last && days.length) {
    const recentDay = days[0];
    const previous = [...events(folder, recentDay), ...events(path.join(folder, '登记'), recentDay)]
      .sort((a, b) => Date.parse(a.checked_at) - Date.parse(b.checked_at)).at(-1);
    result.lastCheck = previous?.checked_at || null;
  }
  if (market?.status === 'closed') { result.stage = '休市'; return result; }
  if (result.marketDay === today && result.registrationDay === today) { result.stage = '已完成'; return result; }
  const needsMarket = result.marketDay !== today;
  const hasUpstream = registrations.some(row => row.mode === 'upstream' && row.status === 'upstream_ready');
  result.stage = needsMarket ? '全市场行情入库' : hasUpstream ? '政策影子盘登记' : '行情温度登记';
  const relevant = needsMarket ? market : registrations.filter(row => row.mode === (hasUpstream ? 'policy' : 'upstream')).at(-1);
  if (relevant && !['outside_window', 'upstream_ready', 'locked', 'already_locked'].includes(relevant.status)) {
    result.issue = issueText(relevant);
    result.issueCode = issueCode(relevant);
  }
  if (local.getUTCDay() !== 0 && local.getUTCDay() !== 6 && relevant?.retryable !== false) {
    result.nextSlot = [19, 20, 21, 22, 23].map(hour => today + 'T' + hour + ':30:00+08:00')
      .find(slot => Date.parse(slot) > now.getTime()) || null;
  }
  return result;
}

module.exports = { getPostCloseProgress, getVerifiedIngestDay };
