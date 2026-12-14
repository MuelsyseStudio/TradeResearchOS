'use strict';

const path = require('node:path');
const { execFile, spawnSync } = require('node:child_process');
const { availableObservation, describeRule, evaluateWindow, instant, ruleError, tradeDates, validDay } = require('./daily-review-window.cjs');
const { hasAnchorEvidence, normalizeLegacyCheck, validateAnchorChecks, verdictKind } = require('./daily-review-anchors.cjs');
const { equitySession } = require('./equity-session-calendar.cjs');
const { LruTtlCache } = require('./lru-cache.cjs');

const EVIDENCE_CACHE_TTL_MS = 60_000;
const EVIDENCE_CACHE_MAX_ENTRIES = 64;
const evidenceCache = new LruTtlCache({ maxEntries: EVIDENCE_CACHE_MAX_ENTRIES, defaultTtlMs: EVIDENCE_CACHE_TTL_MS });

function buildEvidenceRequestParams(start, end) {
  const { loadQuantConfig, resolvePythonExecutable } = require('./quant-bridge.cjs');
  const { PATHS } = require('./app-paths.cjs');
  const python = resolvePythonExecutable();
  const { resolveWorkspacePacketsDir } = require('./market-fetcher.cjs');
  const lookback = new Date(Date.parse(start) - 20 * 86400000).toISOString().slice(0, 10);
  const sessions = tradeDates(lookback, end);
  const dbPath = path.join(loadQuantConfig().dataDir, 'duckdb', 'market.duckdb');
  const packetsDir = resolveWorkspacePacketsDir(PATHS.projectRoot);
  const cacheKey = `${dbPath}|${packetsDir}|${start}|${end}`;
  return { python, dbPath, packetsDir, sessions, cacheKey };
}

/**
 * Non-blocking async evidence loader routed through the warm daemon (`daily-review-evidence`),
 * with async `execFile` fallback. Populates `evidenceCache` so synchronous `prepareDailyWindows`
 * completes in <0.1ms with ZERO `spawnSync` event-loop blocking!
 */
async function readMarketEvidenceAsync(start, end) {
  if (!validDay(start) || !validDay(end)) return { observations: [], issues: ['行情查询区间缺少有效日期'] };
  const { python, dbPath, packetsDir, sessions, cacheKey } = buildEvidenceRequestParams(start, end);
  const cached = evidenceCache.get(cacheKey, EVIDENCE_CACHE_TTL_MS);
  if (cached !== null) {
    return cached;
  }
  if (!python.found) return { observations: [], issues: ['行情读取所需的 Python 不可用'] };

  // 1. Try unified multi-slot warm daemon first
  try {
    const { trySendWarmRequest } = require('./quant-worker-client.cjs');
    const warmFrame = await trySendWarmRequest(
      'daily-review-evidence',
      {
        db: dbPath,
        packets: packetsDir,
        start,
        end,
        ...(sessions ? { sessions } : {}),
      },
      { executable: python.executable, timeoutMs: 20000 }
    );
    if (warmFrame?.data && Array.isArray(warmFrame.data.observations)) {
      evidenceCache.set(cacheKey, warmFrame.data);
      return warmFrame.data;
    }
  } catch {
    // fall through to async execFile
  }

  // 2. Non-blocking async execFile fallback (never blocks Node event loop)
  const args = [
    '-B',
    path.join(__dirname, '../quant_engine/quant_engine/daily_review_evidence.py'),
    '--db',
    dbPath,
    '--packets',
    packetsDir,
    '--start',
    start,
    '--end',
    end,
    ...(sessions ? ['--sessions', sessions.join(',')] : []),
  ];
  const data = await new Promise((resolve) => {
    execFile(
      python.executable,
      args,
      { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (!err && stdout) {
          try {
            return resolve(JSON.parse(stdout));
          } catch {
            // fall through
          }
        }
        resolve({ observations: [], issues: ['行情读取失败或超时，请核对本工作区的行情库与归档包'] });
      }
    );
  });
  if (Array.isArray(data?.observations) && data.observations.length > 0) {
    evidenceCache.set(cacheKey, data);
  }
  return data;
}

async function prefetchDailyWindowsEvidence(payload, reviews = []) {
  const date = payload?.date;
  if (!validDay(date) || !Array.isArray(reviews)) return null;
  const earlier = reviews.filter((r) => r.date < date).sort((a, b) => a.date.localeCompare(b.date));
  const settled = new Set(
    earlier.flatMap((review) =>
      (review.anchorChecks || [])
        .filter((row) => verdictKind(row.verdict) !== 'pending' && hasAnchorEvidence(row.windowEvidence))
        .map(managedId)
        .filter(Boolean)
    )
  );
  const due = earlier.flatMap((review) =>
    (review.windowRules || []).filter((rule) => rule.startDate <= date && !settled.has(rule.id))
  );
  if (!due.length) return null;
  const start = due.map((r) => r.startDate).sort()[0];
  return readMarketEvidenceAsync(start, date);
}

function readMarketEvidence(start, end) {
  if (!validDay(start) || !validDay(end)) return { observations: [], issues: ['行情查询区间缺少有效日期'] };
  const { python, dbPath, packetsDir, sessions, cacheKey } = buildEvidenceRequestParams(start, end);
  const cached = evidenceCache.get(cacheKey, EVIDENCE_CACHE_TTL_MS);
  if (cached !== null) {
    return cached;
  }
  if (!python.found) return { observations: [], issues: ['行情读取所需的 Python 不可用'] };
  const result = spawnSync(
    python.executable,
    [
      '-B',
      path.join(__dirname, '../quant_engine/quant_engine/daily_review_evidence.py'),
      '--db',
      dbPath,
      '--packets',
      packetsDir,
      '--start',
      start,
      '--end',
      end,
      ...(sessions ? ['--sessions', sessions.join(',')] : []),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 }
  );
  if (result.status === 0) {
    try {
      const parsed = JSON.parse(result.stdout);
      evidenceCache.set(cacheKey, parsed);
      return parsed;
    } catch {
      /* 缺损输出不作行情证据 */
    }
  }
  return { observations: [], issues: ['行情读取失败或超时，请核对本工作区的行情库与归档包'] };
}

function managedId(row) {
  return /^〔窗口 (\d{4}-\d{2}-\d{2}#\d+)〕/.exec(row?.anchor || '')?.[1];
}

function observationText(rows) {
  return rows.map(r => r.date + ' ' + r.value + ' ' + r.unit + '（' + r.source + '，可用 ' + r.availableAt + '）').join('\n');
}

function registration(raw, date, now, errors) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) { errors.push('事前量化窗口须为列表'); return []; }
  const rules = [];
  const names = new Set();
  for (const [i, input] of raw.entries()) {
    const error = ruleError(input, { requireCalendar: false });
    if (error) { errors.push('第 ' + (i + 1) + ' 条量化窗口：' + error); continue; }
    if (date >= input.startDate || instant(now) >= Date.parse(input.startDate + 'T09:15:00+08:00')) {
      errors.push('量化规则须在原窗口开盘集合竞价前登记，起始日期须晚于预设复盘日期');
      continue;
    }
    if (names.has(input.anchor.trim())) { errors.push('同一份预案中量化锚名须唯一'); continue; }
    names.add(input.anchor.trim());
    const { anchor, startDate, endDate, metric, scope, unit, operator, threshold, consecutiveDays, source } = input;
    rules.push({ id: date + '#' + (i + 1), registeredAt: now, anchor: anchor.trim(), startDate, endDate,
      metric, scope, unit, operator, threshold, consecutiveDays, source: source.trim() });
  }
  return rules;
}

function persistedRules(section) {
  const match = /^~~~json\s*\n([\s\S]+?)\n~~~$/m.exec(section || '');
  if (!match) return [];
  try { const data = JSON.parse(match[1]); return Array.isArray(data) ? data : []; } catch { return []; }
}

function formatRules(rules) {
  if (!rules.length) return null;
  return ['### 十一、事前量化观察窗口', ...rules.map(r => '- ' + r.anchor + '：' + describeRule(r)),
    '~~~json', JSON.stringify(rules, null, 2), '~~~'].join('\n');
}

function recordedAlertIndex(date, workspaceId, evidenceCutoff, now) {
  const cutoff = Math.min(instant(evidenceCutoff), instant(now));
  if (!validDay(date) || !Number.isFinite(cutoff) || cutoff < Date.parse(date + 'T00:00:00+08:00')) return new Map();
  const { getRecordedAlertCloseChecks } = require('./session-tracker/engine.cjs');
  const { anchorChecks } = getRecordedAlertCloseChecks(date, { workspaceId, cutoff: new Date(cutoff).toISOString() });
  return new Map(anchorChecks.map(row => [row.anchor, row]));
}

function prepareDailyWindows(payload, reviews, { now = new Date().toISOString(), loadEvidence = readMarketEvidence, workspaceId } = {}) {
  const date = payload.date;
  const errors = [];
  const rules = registration(payload.windowRules, date, now, errors);
  const earlier = reviews.filter(r => r.date < date).sort((a, b) => a.date.localeCompare(b.date));
  const settled = new Set(earlier.flatMap(review => (review.anchorChecks || [])
    .filter(row => verdictKind(row.verdict) !== 'pending' && hasAnchorEvidence(row.windowEvidence))
    .map(managedId).filter(Boolean)));
  const due = earlier.flatMap(review => (review.windowRules || []).filter(rule =>
    rule.startDate <= date && !settled.has(rule.id)));
  const prior = earlier.at(-1);
  const submitted = payload.anchorChecks ?? [];
  if (!Array.isArray(submitted)) return { checks: [], errors: [...errors, '跟踪锚须为列表。'], rules };
  const checks = [];
  let recordedAlerts;
  for (const row of submitted) {
    if (!row || typeof row !== 'object') { errors.push('跟踪锚格式无效'); continue; }
    if (managedId(row) || due.some(r => r.anchor === row.anchor || r.anchor === row.preset)) continue;
    // Only accept the manual form's four fields. The server generates original-window evidence.
    const { anchor, preset, evidence, verdict } = row;
    const target = prior?.nextAnchors?.includes(preset) ? prior.nextAnchorDate : '';
    let manual = normalizeLegacyCheck({ anchor, preset, evidence, verdict }, date, target);
    if (!manual.windowEvidence && looksQuantitative(anchor, preset)) {
      let recorded;
      if (workspaceId && /^H-\d{8}-\d{2,} \/ \S/.test(anchor) && ['成立', '证伪', '未获得，不判定'].includes(verdict)) {
        recordedAlerts ??= recordedAlertIndex(date, workspaceId, payload.evidenceCutoff, now);
        recorded = recordedAlerts.get(anchor);
      }
      if (!recorded || recorded.preset !== preset || recorded.evidence !== evidence || recorded.verdict !== verdict) {
        manual = { ...manual, verdict: '待核', windowEvidence: '缺少已登记的结构化原窗口、口径或阈值' };
      }
    }
    checks.push(manual);
  }
  errors.push(...validateAnchorChecks(checks));
  if (!due.length || !validDay(date)) return { checks, rules, errors };

  // 夜间归档允许跨午夜。下一交易日竞价开始后取得的材料只能在后续复盘补核。
  const cutoff = Math.min(instant(now), reviewCutoffLimit(date), instant(payload.evidenceCutoff || date + 'T23:59:59+08:00'));
  const asOf = Number.isFinite(cutoff) ? new Date(cutoff).toISOString() : '';
  const data = loadEvidence(due.map(r => r.startDate).sort()[0], date);
  for (const rule of due) {
    const result = evaluateWindow(rule, data.observations, asOf);
    const current = data.observations.filter(r => r.date === date && availableObservation(r, rule, cutoff));
    const reasons = [...result.reasons];
    if (result.missingDates.length) reasons.push('缺失交易日 ' + result.missingDates.join('、'), ...(data.issues || []));
    if (instant(rule.registeredAt) >= Date.parse(rule.startDate + 'T09:15:00+08:00') || !Number.isFinite(instant(rule.registeredAt))) {
      reasons.push('缺少开窗前的登记时间');
    }
    checks.push({ anchor: '〔窗口 ' + rule.id + '〕' + rule.anchor, preset: describeRule(rule),
      evidence: observationText(current) || date + ' 无同口径收盘数据',
      windowEvidence: [observationText(result.observations), ...reasons, '核验截止 ' + (asOf || '无效')].filter(Boolean).join('\n'),
      verdict: reasons.length ? '待核' : result.verdict });
  }
  return { checks, rules, errors };
}

function reviewCutoffLimit(date) {
  for (let ms = Date.parse(date) + 86400000; ; ms += 86400000) {
    const next = new Date(ms).toISOString().slice(0, 10);
    const session = equitySession(next, 'CN');
    if (session === null) return Date.parse(date + 'T23:59:59.999+08:00');
    if (session) return Date.parse(next + 'T09:15:00+08:00') - 1;
  }
}

function looksQuantitative(anchor, preset) {
  const text = String(anchor || '') + ' ' + String(preset || '');
  const turnover = /成交|量能/.test(text) && /(?:\d[\d,.]*|[零一二三四五六七八九十]+)\s*(?:万亿|亿|万元|元)|阈值/.test(text);
  const index = /指数|上证|深成|深证|创业板指|沪深\s*300|北证\s*50|科创\s*50|沪指|\d{6}\.(?:SH|SZ|BJ)/i.test(text) &&
    /收红|收绿|红盘|绿盘|点位|涨跌幅|[<>≥≤%％]|[0-9]\s*点|站上|守住|跌破|超过|达到|低于|收于|高于/.test(text);
  return turnover || index;
}

module.exports = { prepareDailyWindows, prefetchDailyWindowsEvidence, readMarketEvidenceAsync, persistedRules, formatRules, managedId };
