'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  APP_ROOT,
  getActiveProjectRootReadOnly,
  getStateDir,
  hasThreeLibraries,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('../app-paths.cjs');
const { atomicWriteFileSync } = require('../lru-cache.cjs');
const { calendarDate, cleanText } = require('../peer-compare-engine.cjs');
const { getSessionRecipe, HYPOTHESIS_VERDICTS } = require('./recipes.cjs');

const STATE_FILE_NAME = 'session-tracker.local.json';
const ORIGINAL_FIELDS = ['fact', 'source', 'implication', 'aShareTransmission', 'compareBasket', 'benchmark', 'falsifyCondition', 'expiryNote'];
const REQUIRED_FIELDS = ['fact', 'implication', 'aShareTransmission', 'falsifyCondition'];
const MOCKABLE_CLOCK = () => new Date();

function requestError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode, sessionTrackerError: true, publicError: true });
}

function clock(opts) {
  return new Date((opts.now ?? MOCKABLE_CLOCK)());
}

function toShanghaiOffsetISO(dateObj) {
  const ms = dateObj.getTime();
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+08:00';
}

function inferSessionIdFromTime(dateOrIso) {
  const dt = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  const ms = dt.getTime();
  if (!Number.isFinite(ms)) return 'pre_market';
  const bj = new Date(ms + 8 * 60 * 60 * 1000);
  const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  if (minutes < 9 * 60 + 15) return 'pre_market';
  if (minutes < 9 * 60 + 30) return 'auction';
  if (minutes < 13 * 60) return 'midday';
  return 'close';
}

function resolveDate(value, opts = {}) {
  const date = value ?? new Date(clock(opts).getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (!calendarDate(date)) throw requestError(400, '日期须为有效的 YYYY-MM-DD。');
  return date;
}

function defaultProjectRoot() {
  if (process.env.SRW_DATA_DIR) return path.resolve(process.env.SRW_DATA_DIR);
  const parent = path.resolve(APP_ROOT, '..');
  if (hasThreeLibraries(parent)) return parent;
  return path.join(APP_ROOT, 'data');
}

function stateBaseDirReadOnly() {
  if (process.env.SRW_STATE_DIR) return path.resolve(process.env.SRW_STATE_DIR);
  if (process.env.SRW_DATA_DIR) return path.resolve(process.env.SRW_DATA_DIR);
  return APP_ROOT;
}

function computeWorkspacePaths(workspaceId, { readOnly = true } = {}) {
  const targetResolved = path.resolve(workspaceId);
  const defRoot = path.resolve(defaultProjectRoot());
  const baseDir = readOnly ? stateBaseDirReadOnly() : getStateDir();
  if (targetResolved.toLowerCase() === defRoot.toLowerCase()) {
    return {
      isDefaultWorkspace: true,
      storeFile: path.join(baseDir, STATE_FILE_NAME),
      packetsDir: path.join(baseDir, 'market_packets'),
    };
  }
  const subWsRoot = path.resolve(baseDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portableStore = path.join(baseDir, `ws-sub-${portableHash}-${STATE_FILE_NAME}`);
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyStore = path.join(baseDir, `ws-${legacyHash}-${STATE_FILE_NAME}`);
    const storeFile = fs.existsSync(portableStore) || !fs.existsSync(legacyStore) ? portableStore : legacyStore;
    return {
      isDefaultWorkspace: false,
      storeFile,
      packetsDir: path.join(baseDir, `ws-sub-${portableHash}-market_packets`),
    };
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return {
    isDefaultWorkspace: false,
    storeFile: path.join(baseDir, `ws-${hash}-${STATE_FILE_NAME}`),
    packetsDir: path.join(baseDir, `ws-${hash}-market_packets`),
  };
}

function resolveWorkspaceContext(opts = {}) {
  if (opts._frozenWorkspaceContext) return opts._frozenWorkspaceContext;
  const hasExplicitWorkspace = typeof opts.workspaceId === 'string' && opts.workspaceId.trim().length > 0;
  const workspaceId = hasExplicitWorkspace
    ? path.resolve(opts.workspaceId.trim())
    : path.resolve(getActiveProjectRootReadOnly());
  const readComputed = computeWorkspacePaths(workspaceId, { readOnly: true });
  const storePathRead = opts.storePath
    ?? (hasExplicitWorkspace ? readComputed.storeFile : workspaceStateFileReadOnly(STATE_FILE_NAME));
  const storePathWrite = opts.storePath
    ?? (hasExplicitWorkspace ? readComputed.storeFile : null);
  const packetsDir = opts.marketPacketsDir ?? readComputed.packetsDir;
  return Object.freeze({
    workspaceId,
    isDefaultWorkspace: readComputed.isDefaultWorkspace,
    storePathRead,
    storePathWrite,
    packetsDir,
    hasExplicitWorkspace,
  });
}

function readStorePath(opts = {}) {
  const ctx = resolveWorkspaceContext(opts);
  return ctx.storePathRead;
}

function writeStorePath(opts = {}) {
  const ctx = resolveWorkspaceContext(opts);
  if (ctx.storePathWrite) {
    fs.mkdirSync(path.dirname(ctx.storePathWrite), { recursive: true });
    return ctx.storePathWrite;
  }
  const currentActive = path.resolve(getActiveProjectRootReadOnly()).toLowerCase();
  if (currentActive === ctx.workspaceId.toLowerCase()) {
    return workspaceStateFile(STATE_FILE_NAME);
  }
  const bound = computeWorkspacePaths(ctx.workspaceId, { readOnly: false }).storeFile;
  fs.mkdirSync(path.dirname(bound), { recursive: true });
  return bound;
}

function readStore(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return { days: {} };
    throw error;
  }
  if (!data || !data.days || typeof data.days !== 'object' || Array.isArray(data.days)) {
    throw requestError(503, '分时记录暂不可读。');
  }
  return data;
}

function readDay(data, date) {
  const day = data.days[date] || { hypotheses: [], snapshots: [] };
  if (!Array.isArray(day.hypotheses) || !Array.isArray(day.snapshots)) {
    throw requestError(503, '当日分时记录暂不可读。');
  }
  return day;
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return NaN;
  return Date.parse(value);
}

function revisionSnapshotOf(hypothesis, recordedAt) {
  return {
    recordedAt,
    visibleAt: recordedAt,
    fact: hypothesis.fact,
    source: hypothesis.source,
    implication: hypothesis.implication,
    aShareTransmission: hypothesis.aShareTransmission,
    compareBasket: [...(hypothesis.compareBasket || [])],
    benchmark: hypothesis.benchmark,
    falsifyCondition: hypothesis.falsifyCondition,
    expiryNote: hypothesis.expiryNote,
    confirmedByUser: Boolean(hypothesis.confirmedByUser),
    lockedAt: hypothesis.lockedAt ?? null,
    finalVerdict: hypothesis.finalVerdict ?? null,
    verdictNote: hypothesis.verdictNote ?? null,
    verdictAt: hypothesis.verdictAt ?? null,
  };
}

function legacyProvableBaselineAt(h) {
  // For legacy hypotheses lacking revisions[], NEVER backdate potentially edited current text to createdAt.
  // Only locked original text is provably fixed from lockedAt onward; unlocked drafts have no provable historical baseline.
  const lockedMs = parseIsoMs(h?.lockedAt);
  if (h?.confirmedByUser === true && Number.isFinite(lockedMs)) return h.lockedAt;
  const updatedMs = parseIsoMs(h?.updatedAt);
  if (Number.isFinite(updatedMs)) return h.updatedAt;
  return null;
}

function redactedLegacyView(h, updates) {
  return structuredClone({
    ...h,
    legacyBaselineUnavailable: true,
    fact: '—（旧档缺少该时点前的修订基线，无法还原正文）',
    source: '',
    implication: '—（旧档缺少该时点前的修订基线）',
    aShareTransmission: '—（旧档缺少该时点前的修订基线）',
    compareBasket: [],
    benchmark: '',
    falsifyCondition: '—（旧档缺少该时点前的修订基线）',
    expiryNote: '',
    confirmedByUser: false,
    lockedAt: null,
    updates,
    revisions: [],
    finalVerdict: null,
    verdictNote: null,
    verdictAt: null,
  });
}

function filterUpdateAtCutoff(update, cutoffMs) {
  if (!update || typeof update !== 'object') return null;
  // A closing check becomes visible when it was recorded, independently of edits to the intraday note.
  if (update.closeReview) {
    const { closeReview, closeReviewHistory = [], ...originalObservation } = update;
    const history = Array.isArray(closeReviewHistory) ? closeReviewHistory : [];
    const visible = [...history, closeReview].findLast(review =>
      parseIsoMs(review.checkedAt) <= cutoffMs && (review.availableAt == null || parseIsoMs(review.availableAt) <= cutoffMs));
    update = visible ? { ...originalObservation, closeReview: visible } : originalObservation;
  }
  const rawRevs = Array.isArray(update.revisions) ? update.revisions : [];
  if (rawRevs.length > 0) {
    const eligibleRevs = rawRevs.filter((rev) => {
      const rMs = parseIsoMs(rev?.visibleAt || rev?.recordedAt);
      return Number.isFinite(rMs) && rMs <= cutoffMs;
    });
    if (!eligibleRevs.length) return null;
    const active = eligibleRevs.at(-1);
    return structuredClone({
      ...update,
      observation: active.observation,
      evidenceNote: active.evidenceNote,
      ...(Object.hasOwn(active, 'userJudgmentNote') ? { userJudgmentNote: active.userJudgmentNote } : {}),
      visibleAt: active.visibleAt || active.recordedAt,
      revisions: eligibleRevs,
    });
  }
  const recMs = parseIsoMs(update?.recordedAt);
  if (!Number.isFinite(recMs) || recMs > cutoffMs) return null;
  return structuredClone({
    ...update,
    visibleAt: update.visibleAt || update.recordedAt,
  });
}

function filterHypothesesAtCutoff(hypotheses, cutoff) {
  const list = Array.isArray(hypotheses) ? hypotheses : [];
  const cutoffMs = parseIsoMs(cutoff);
  if (!Number.isFinite(cutoffMs)) return structuredClone(list);
  const visible = [];
  for (const h of list) {
    const createdMs = parseIsoMs(h?.createdAt);
    if (!Number.isFinite(createdMs) || createdMs > cutoffMs) continue;

    const updates = Array.isArray(h.updates)
      ? h.updates.map((u) => filterUpdateAtCutoff(u, cutoffMs)).filter(Boolean)
      : [];

    const rawRevisions = Array.isArray(h.revisions) ? h.revisions : [];
    if (rawRevisions.length > 0) {
      const eligibleRevs = rawRevisions.filter(rev => {
        const rMs = parseIsoMs(rev?.visibleAt || rev?.recordedAt);
        return Number.isFinite(rMs) && rMs <= cutoffMs;
      });
      if (!eligibleRevs.length) {
        // Migrated legacy record whose earliest provable revision is after cutoff: never leak post-baseline text!
        visible.push(redactedLegacyView(h, updates));
        continue;
      }
      const activeState = eligibleRevs.at(-1);
      const lockedMs = parseIsoMs(activeState.lockedAt);
      const confirmedAtCutoff = Boolean(activeState.confirmedByUser && Number.isFinite(lockedMs) && lockedMs <= cutoffMs);
      const verdictMs = parseIsoMs(activeState.verdictAt);
      const verdictVisible = Boolean(activeState.finalVerdict !== null && Number.isFinite(verdictMs) && verdictMs <= cutoffMs);
      visible.push(structuredClone({
        ...h,
        visibleAt: activeState.visibleAt || activeState.recordedAt,
        ...(eligibleRevs.length < rawRevisions.length ? { replayedFromRevision: true } : {}),
        fact: activeState.fact,
        source: activeState.source,
        implication: activeState.implication,
        aShareTransmission: activeState.aShareTransmission,
        compareBasket: activeState.compareBasket,
        benchmark: activeState.benchmark,
        falsifyCondition: activeState.falsifyCondition,
        expiryNote: activeState.expiryNote,
        confirmedByUser: confirmedAtCutoff,
        lockedAt: confirmedAtCutoff ? activeState.lockedAt : null,
        updates,
        revisions: eligibleRevs,
        finalVerdict: verdictVisible ? activeState.finalVerdict : null,
        verdictNote: verdictVisible ? activeState.verdictNote : null,
        verdictAt: verdictVisible ? activeState.verdictAt : null,
      }));
      continue;
    }

    // Legacy hypothesis without revisions[]: only expose body when cutoff >= provable baseline timestamp.
    const provableIso = legacyProvableBaselineAt(h);
    const provableMs = parseIsoMs(provableIso);
    if (!Number.isFinite(provableMs) || cutoffMs < provableMs) {
      visible.push(redactedLegacyView(h, updates));
      continue;
    }
    const lockedMs = parseIsoMs(h.lockedAt);
    const confirmedAtCutoff = Boolean(h.confirmedByUser && Number.isFinite(lockedMs) && lockedMs <= cutoffMs);
    const verdictMs = parseIsoMs(h.verdictAt);
    const verdictVisible = Boolean(h.finalVerdict !== null && Number.isFinite(verdictMs) && verdictMs <= cutoffMs);
    visible.push(structuredClone({
      ...h,
      visibleAt: h.visibleAt || provableIso,
      confirmedByUser: confirmedAtCutoff,
      lockedAt: confirmedAtCutoff ? h.lockedAt : null,
      updates,
      revisions: [],
      finalVerdict: verdictVisible ? h.finalVerdict : null,
      verdictNote: verdictVisible ? h.verdictNote : null,
      verdictAt: verdictVisible ? h.verdictAt : null,
    }));
  }
  return visible;
}

function getDay(date, opts = {}) {
  date = resolveDate(date, opts);
  return structuredClone(readDay(readStore(readStorePath(opts)), date));
}

function isAlertClosePending(update) {
  return Boolean(update?.alertEvidence && (!update.closeReview || update.closeReview.status === 'pending'));
}

function listSessionAlertCloseDates(opts = {}) {
  const data = readStore(readStorePath(opts));
  return Object.keys(data.days).filter(date => calendarDate(date) && readDay(data, date).hypotheses.some(
    hypothesis => hypothesis.updates?.some(isAlertClosePending)
  )).sort();
}

function saveAlertCloseReviews(date, reviews, opts) {
  function applyReviews(day) {
    const counts = { checked: 0, priceOnly: 0, pending: 0 };
    for (const hypothesis of day.hypotheses) {
      for (const update of hypothesis.updates || []) {
        if (!isAlertClosePending(update)) continue;
        const previous = update.closeReview;
        const next = reviews.get(update.updateId);
        const samePartial = previous && next?.status === 'pending' &&
          next.price === previous.price && next.source === previous.source;
        const olderQuote = previous && next && parseIsoMs(next.availableAt) < parseIsoMs(previous.availableAt);
        if (!next || next.alertId !== update.alertEvidence.alertId || samePartial || olderQuote ||
            (previous && parseIsoMs(next.checkedAt) < parseIsoMs(previous.checkedAt))) {
          counts.pending++;
          continue;
        }
        if (previous) update.closeReviewHistory = [...(update.closeReviewHistory || []), previous];
        update.closeReview = next;
        if (next.status === 'pending') {
          counts.priceOnly++;
          counts.pending++;
        } else {
          counts.checked++;
        }
      }
    }
    return counts;
  }
  if (!reviews.size) return applyReviews(getDay(date, opts));
  return mutate(date, opts, applyReviews, counts => counts.checked > 0 || counts.priceOnly > 0);
}

function getHypothesesAtCutoff(date, cutoff, opts = {}) {
  const day = getDay(date, opts);
  return filterHypothesesAtCutoff(day.hypotheses, cutoff);
}

function assertRecoveryCleanForSessionStore(opts = {}) {
  if (opts && opts._internalRecovery === true) return;
  const { assertRestoreRecoveryClean } = require('../backup-zip-service.cjs');
  assertRestoreRecoveryClean('session-tracker.mutate');
}

function mutate(date, opts, change, shouldWrite) {
  assertRecoveryCleanForSessionStore(opts);
  const file = writeStorePath(opts);
  const data = readStore(file);
  const day = readDay(data, date);
  const result = change(day);
  if (!shouldWrite || shouldWrite(result)) {
    data.days[date] = day;
    atomicWriteFileSync(file, JSON.stringify(data, null, 2) + '\n');
  }
  return structuredClone(result);
}

function opinion(value) {
  return /^研究观点[：:]/.test(value) ? value : '研究观点：' + value;
}

function prepareField(key, value) {
  if (key === 'compareBasket') {
    if (value == null) return [];
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      throw requestError(400, '对比篮子须为标的列表。');
    }
    return value.map(cleanText).filter(Boolean);
  }
  if (value != null && typeof value !== 'string') throw requestError(400, '假设内容须为文本。');
  const text = cleanText(value) || '';
  if (REQUIRED_FIELDS.includes(key) && !text) throw requestError(422, '请填写事实、研究观点、A 股传导和反证条件。');
  return key === 'implication' || key === 'aShareTransmission' ? opinion(text) : text;
}

function makeHypothesis(day, date, params, time, extra = {}) {
  if (day.hypotheses.length >= 3) throw requestError(409, '当日假设已达到三条。');
  if (params.confirmedByUser != null && typeof params.confirmedByUser !== 'boolean') {
    throw requestError(400, '确认状态须为布尔值。');
  }
  const original = Object.fromEntries(ORIGINAL_FIELDS.map(key => [key, prepareField(key, params[key])]));
  const confirmedByUser = params.confirmedByUser === true;
  const createdInSession =
    params.createdInSession && getSessionRecipe(params.createdInSession)
      ? params.createdInSession
      : extra.defaultSessionId && getSessionRecipe(extra.defaultSessionId)
      ? extra.defaultSessionId
      : 'pre_market';
  const hypothesis = {
    hypothesisId: 'H-' + date.replaceAll('-', '') + '-' + String(day.hypotheses.length + 1).padStart(2, '0'),
    date, createdAt: time, visibleAt: time, createdInSession,
    ...(extra.seededFromCutoff ? { seededFromCutoff: extra.seededFromCutoff } : {}),
    confirmedByUser, lockedAt: confirmedByUser ? time : null, ...original, updates: [],
    finalVerdict: null, verdictNote: null, verdictAt: null,
    revisions: [],
  };
  hypothesis.revisions.push(revisionSnapshotOf(hypothesis, time));
  day.hypotheses.push(hypothesis);
  return hypothesis;
}

function createHypothesis(params, opts = {}) {
  const date = resolveDate(params.date, opts);
  return mutate(date, opts, day => makeHypothesis(day, date, params, toShanghaiOffsetISO(clock(opts))));
}

function addObservation(day, hypothesis, candidate, time) {
  const sessionId = candidate?.sessionId;
  if (!getSessionRecipe(sessionId)) throw requestError(400, '请选择有效的观察时段。');
  const observation = cleanText(candidate.observation);
  if (!observation) throw requestError(422, '请填写观察内容。');
  if (candidate.evidenceNote != null && typeof candidate.evidenceNote !== 'string') {
    throw requestError(400, '证据说明须为文本。');
  }
  const snapshotVersion = day.snapshots.findLast(snapshot => snapshot.sessionId === sessionId)?.version ?? null;
  const evidenceNote = cleanText(candidate.evidenceNote);
  hypothesis.updates.push({
    updateId: hypothesis.hypothesisId + '-U' + (hypothesis.updates.length + 1),
    sessionId, snapshotVersion, recordedAt: time, visibleAt: time, observation, evidenceNote,
    revisions: [{ recordedAt: time, visibleAt: time, observation, evidenceNote }],
  });
}

function reviseExistingUpdate(hypothesis, candidate, time) {
  if (!candidate || typeof candidate !== 'object') {
    throw requestError(400, '修订观察参数无效。');
  }
  const updateId = cleanText(candidate.updateId);
  const target = hypothesis.updates.find((u) => u.updateId === updateId);
  if (!target) throw requestError(404, '未找到指定的观察记录。');

  const nextObservation = Object.hasOwn(candidate, 'observation') ? cleanText(candidate.observation) : target.observation;
  if (!nextObservation) throw requestError(422, '观察内容不能为空。');
  const nextEvidenceNote = Object.hasOwn(candidate, 'evidenceNote') ? cleanText(candidate.evidenceNote) : target.evidenceNote;
  const hasJudgment = Object.hasOwn(candidate, 'userJudgmentNote');
  const nextJudgment = hasJudgment
    ? (candidate.userJudgmentNote == null ? null : cleanText(candidate.userJudgmentNote) || null)
    : target.userJudgmentNote;

  if (!Array.isArray(target.revisions) || target.revisions.length === 0) {
    target.revisions = [
      {
        recordedAt: target.recordedAt,
        visibleAt: target.visibleAt || target.recordedAt,
        observation: target.observation,
        evidenceNote: target.evidenceNote,
        ...(Object.hasOwn(target, 'userJudgmentNote') ? { userJudgmentNote: target.userJudgmentNote ?? null } : {}),
      },
    ];
  }
  const changed =
    nextObservation !== target.observation ||
    nextEvidenceNote !== target.evidenceNote ||
    (hasJudgment && nextJudgment !== (target.userJudgmentNote ?? null));
  if (!changed) return target;

  target.observation = nextObservation;
  target.evidenceNote = hasJudgment && !Object.hasOwn(candidate, 'evidenceNote') ? (nextJudgment || target.evidenceNote) : nextEvidenceNote;
  if (hasJudgment || Object.hasOwn(target, 'userJudgmentNote')) {
    target.userJudgmentNote = nextJudgment ?? null;
  }
  target.visibleAt = time;
  target.revisions.push({
    recordedAt: time,
    visibleAt: time,
    observation: target.observation,
    evidenceNote: target.evidenceNote,
    ...(Object.hasOwn(target, 'userJudgmentNote') ? { userJudgmentNote: target.userJudgmentNote ?? null } : {}),
  });
  return target;
}

function normalizeAlertEvidence(raw, attachedAtIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw requestError(400, '请提供结构化的预警证据对象 alertEvidence。');
  }
  const secid = cleanText(raw.secid || raw.symbol || raw.code) || '';
  if (!secid) throw requestError(422, '预警证据缺少标的标识（secid / code）。');

  const code = cleanText(raw.code) || (secid.includes('.') ? secid.split('.').slice(1).join('.') : secid);
  const name = cleanText(raw.name || raw.stockName) || code || secid;
  const source = cleanText(raw.source) || 'live';
  const signalId = cleanText(raw.signalId) || `alert:${source}`;
  const signalLabel = cleanText(raw.signalLabel || raw.title) || signalId;
  const timeframe = cleanText(raw.timeframe) || 'day';
  const triggeredAt = cleanText(raw.triggeredAt) || attachedAtIso;
  if (!Number.isFinite(parseIsoMs(triggeredAt))) {
    throw requestError(400, '预警触发时间 triggeredAt 须为有效的带时区时间。');
  }
  // 严禁拿 triggeredAt 伪造行情/K线时点：来源缺失时严格保持 null
  const barTime = cleanText(raw.barTime) || null;
  const ruleCondition = cleanText(raw.ruleCondition) || null;
  let threshold = null;
  if (raw.threshold !== null && raw.threshold !== undefined && raw.threshold !== '') {
    if (typeof raw.threshold === 'number' && Number.isFinite(raw.threshold)) {
      threshold = raw.threshold;
    } else if (typeof raw.threshold === 'string' && raw.threshold.trim()) {
      threshold = raw.threshold.trim();
    }
  }
  const toNullableNum = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const triggerPrice = toNullableNum(raw.triggerPrice);
  const triggerPct = toNullableNum(raw.triggerPct);
  const closePrice = toNullableNum(raw.closePrice);
  const closePct = toNullableNum(raw.closePct);
  const note = cleanText(raw.note || raw.reason) || '';
  const market = cleanText(raw.market) || null;
  const barMode = cleanText(raw.barMode) || null;
  const taskId = cleanText(raw.taskId) || null;
  const taskName = cleanText(raw.taskName) || null;
  const methodCardIds = Array.isArray(raw.methodCardIds)
    ? raw.methodCardIds.map(cleanText).filter(Boolean)
    : [];
  const alertId =
    cleanText(raw.alertId || raw.id) ||
    `alt_${crypto
      .createHash('sha1')
      .update([secid, signalId, timeframe, barTime || triggeredAt, source].join('::'))
      .digest('hex')
      .slice(0, 16)}`;

  return {
    alertId,
    source,
    secid,
    code,
    name,
    ...(market ? { market } : {}),
    signalId,
    signalLabel,
    ruleCondition,
    threshold,
    timeframe,
    ...(barMode ? { barMode } : {}),
    triggerPrice,
    triggerPct,
    closePrice,
    closePct,
    barTime,
    triggeredAt,
    attachedAt: attachedAtIso,
    recordedAt: attachedAtIso,
    note,
    methodCardIds,
    ...(taskId ? { taskId } : {}),
    ...(taskName ? { taskName } : {}),
  };
}

function buildAlertObservationText(ae) {
  const parts = [`预警挂载：${ae.name}(${ae.code}) · ${ae.signalLabel}`];
  if (ae.ruleCondition) {
    parts.push(`条件 ${ae.ruleCondition}${ae.threshold != null ? ` (阈值 ${ae.threshold})` : ''}`);
  } else if (ae.threshold != null) {
    parts.push(`阈值 ${ae.threshold}`);
  }
  if (ae.triggerPrice != null) {
    parts.push(`触发价 ${ae.triggerPrice}${ae.triggerPct != null ? ` (${ae.triggerPct >= 0 ? '+' : ''}${ae.triggerPct}%)` : ''}`);
  } else if (ae.triggerPct != null) {
    parts.push(`涨跌幅 ${ae.triggerPct >= 0 ? '+' : ''}${ae.triggerPct}%`);
  }
  parts.push(ae.barTime ? `行情时点 ${ae.barTime}` : '行情时点未知');
  return parts.join('｜');
}

function attachAlertToHypothesis(params = {}, opts = {}) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw requestError(400, '预警挂载请求体须为 JSON 对象。');
  }
  const nowDate = clock(opts);
  const now = toShanghaiOffsetISO(nowDate);
  const alertEvidence = normalizeAlertEvidence(params.alertEvidence, now);

  const rawHypId = cleanText(params.hypothesisId);
  const createNew = params.createNew === true || !rawHypId;
  let dateInput = params.date;
  if (!dateInput && rawHypId) {
    const idMatch = /^H-(\d{4})(\d{2})(\d{2})-\d{2}$/.exec(rawHypId);
    if (idMatch) dateInput = idMatch.slice(1, 4).join('-');
  }
  if (!dateInput && alertEvidence.barTime && calendarDate(alertEvidence.barTime.slice(0, 10))) {
    dateInput = alertEvidence.barTime.slice(0, 10);
  } else if (!dateInput && calendarDate(alertEvidence.triggeredAt.slice(0, 10))) {
    dateInput = alertEvidence.triggeredAt.slice(0, 10);
  }
  const date = resolveDate(dateInput, opts);

  const inferredSession = inferSessionIdFromTime(nowDate);
  const sessionId = params.sessionId && getSessionRecipe(params.sessionId) ? params.sessionId : inferredSession;
  const hasJudgmentInput = Object.hasOwn(params, 'userJudgmentNote') && params.userJudgmentNote !== undefined;
  const userJudgmentNote = hasJudgmentInput
    ? (params.userJudgmentNote == null ? null : cleanText(params.userJudgmentNote) || null)
    : null;

  return mutate(date, opts, (day) => {
    let hypothesis;
    let createdHypothesis = false;

    if (!createNew) {
      if (!/^H-\d{8}-\d{2}$/.test(rawHypId)) {
        throw requestError(404, '未找到该假设。');
      }
      hypothesis = day.hypotheses.find((item) => item.hypothesisId === rawHypId);
      if (!hypothesis) throw requestError(404, '未找到该假设。');
    } else {
      const titleText = cleanText(params.title);
      const factFallback =
        titleText ||
        `${alertEvidence.name}(${alertEvidence.code}) ${alertEvidence.barTime || '行情时点未知'} 触发「${alertEvidence.signalLabel}」${
          alertEvidence.triggerPrice != null ? `（触发价 ${alertEvidence.triggerPrice}）` : ''
        }`;
      const hypParams = {
        fact: cleanText(params.fact) || factFallback,
        source: cleanText(params.source) || `预警流(${alertEvidence.source})`,
        implication: cleanText(params.implication) || '预警触发线索待结合量价与后续分时行情进一步核对。',
        aShareTransmission: cleanText(params.aShareTransmission) || `跟踪 ${alertEvidence.name} 及同业板块相对基准的延续性。`,
        falsifyCondition: cleanText(params.falsifyCondition) || '若收盘未维持触发条件或相对基准明显转弱，则该假设证伪。',
        compareBasket: Array.isArray(params.compareBasket) ? params.compareBasket : [alertEvidence.name],
        benchmark: cleanText(params.benchmark) || '沪深300',
        expiryNote: cleanText(params.expiryNote) || '当日收盘复核。',
        confirmedByUser: params.confirmedByUser !== undefined ? Boolean(params.confirmedByUser) : true,
      };
      hypothesis = makeHypothesis(day, date, hypParams, now, { defaultSessionId: inferredSession });
      createdHypothesis = true;
    }

    if (!Array.isArray(hypothesis.updates)) hypothesis.updates = [];

    const existingUpdate = hypothesis.updates.find(
      (u) => u && u.alertEvidence && u.alertEvidence.alertId === alertEvidence.alertId
    );
    if (existingUpdate) {
      const prevNote = existingUpdate.userJudgmentNote ?? null;
      if (hasJudgmentInput && userJudgmentNote !== prevNote) {
        if (!Array.isArray(existingUpdate.revisions) || existingUpdate.revisions.length === 0) {
          existingUpdate.revisions = [
            {
              recordedAt: existingUpdate.recordedAt,
              visibleAt: existingUpdate.visibleAt || existingUpdate.recordedAt,
              observation: existingUpdate.observation,
              evidenceNote: existingUpdate.evidenceNote,
              userJudgmentNote: prevNote,
            },
          ];
        }
        existingUpdate.userJudgmentNote = userJudgmentNote;
        existingUpdate.evidenceNote = userJudgmentNote || existingUpdate.alertEvidence.note || null;
        existingUpdate.visibleAt = now;
        existingUpdate.revisions.push({
          recordedAt: now,
          visibleAt: now,
          observation: existingUpdate.observation,
          evidenceNote: existingUpdate.evidenceNote,
          userJudgmentNote,
        });
        return {
          ok: true,
          deduplicated: true,
          revised: true,
          created: false,
          createdHypothesis: false,
          hypothesisId: hypothesis.hypothesisId,
          hypothesis,
          update: existingUpdate,
        };
      }
      return {
        ok: true,
        deduplicated: true,
        revised: false,
        created: false,
        createdHypothesis: false,
        hypothesisId: hypothesis.hypothesisId,
        hypothesis,
        update: existingUpdate,
      };
    }

    const observation = buildAlertObservationText(alertEvidence);
    const evidenceNote = userJudgmentNote || alertEvidence.note || null;
    const snapshotVersion = day.snapshots.findLast((snapshot) => snapshot.sessionId === sessionId)?.version ?? null;
    const update = {
      updateId: hypothesis.hypothesisId + '-U' + (hypothesis.updates.length + 1),
      kind: 'alert_attachment',
      sessionId,
      snapshotVersion,
      recordedAt: now,
      visibleAt: now,
      observation,
      evidenceNote,
      userJudgmentNote,
      alertEvidence,
      revisions: [
        {
          recordedAt: now,
          visibleAt: now,
          observation,
          evidenceNote,
          userJudgmentNote,
        },
      ],
    };
    hypothesis.updates.push(update);
    return {
      ok: true,
      deduplicated: false,
      revised: false,
      created: createdHypothesis,
      createdHypothesis,
      hypothesisId: hypothesis.hypothesisId,
      hypothesis,
      update,
    };
  });
}

function appendSnapshot(snapshot, opts = {}, { seed, observations = [] } = {}) {
  const date = resolveDate(snapshot.date, opts);
  if (!getSessionRecipe(snapshot.sessionId)) throw requestError(400, '请选择有效的追踪时段。');
  return mutate(date, opts, day => {
    const version = (day.snapshots.findLast(item => item.sessionId === snapshot.sessionId)?.version ?? 0) + 1;
    const createdAt = toShanghaiOffsetISO(clock(opts));
    const saved = {
      ...structuredClone(snapshot), date, version, createdAt,
      snapshotId: date + '#' + snapshot.sessionId + '#v' + version,
    };
    const cutoffMs = parseIsoMs(saved.cutoff);
    if (seed && !day.hypotheses.length) {
      // Truthful wall-clock createdAt (NEVER backdated to 09:25 when re-run late); record seededFromCutoff separately.
      const hypothesis = makeHypothesis(day, date, seed, createdAt, { seededFromCutoff: saved.cutoff });
      if (Number.isFinite(cutoffMs) && Date.parse(createdAt) <= cutoffMs && !saved.linkedHypothesisIds.includes(hypothesis.hypothesisId)) {
        saved.linkedHypothesisIds.push(hypothesis.hypothesisId);
      }
    }
    day.snapshots.push(saved);
    const allowedAtCutoff = new Set(
      filterHypothesesAtCutoff(day.hypotheses, saved.cutoff)
        .filter(item => item.confirmedByUser)
        .map(item => item.hypothesisId)
    );
    for (const candidate of observations) {
      if (!allowedAtCutoff.has(candidate.hypothesisId)) continue;
      const hypothesis = day.hypotheses.find(item => item.hypothesisId === candidate.hypothesisId && item.confirmedByUser);
      if (hypothesis) addObservation(day, hypothesis, { ...candidate, sessionId: saved.sessionId }, createdAt);
    }
    return saved;
  });
}

function updateHypothesis(id, patch, opts = {}) {
  const match = typeof id === 'string' && /^H-(\d{4})(\d{2})(\d{2})-\d{2}$/.exec(id);
  if (!match) throw requestError(404, '未找到该假设。');
  const date = resolveDate(patch.date ?? match.slice(1, 4).join('-'), opts);
  return mutate(date, opts, day => {
    const hypothesis = day.hypotheses.find(item => item.hypothesisId === id);
    if (!hypothesis) throw requestError(404, '未找到该假设。');
    const now = toShanghaiOffsetISO(clock(opts));
    if (!Array.isArray(hypothesis.revisions) || !hypothesis.revisions.length) {
      // verdictAt applies ONLY to verdicts, NEVER to body text. Use lockedAt/updatedAt if provable, else migration wall-clock `now`.
      const provableBaseline = legacyProvableBaselineAt(hypothesis) || now;
      hypothesis.revisions = [revisionSnapshotOf(hypothesis, provableBaseline)];
    }
    let stateChanged = false;
    for (const key of ORIGINAL_FIELDS) {
      if (!Object.hasOwn(patch, key)) continue;
      const value = prepareField(key, patch[key]);
      if (hypothesis.confirmedByUser && JSON.stringify(value) !== JSON.stringify(hypothesis[key])) {
        throw requestError(409, '该假设原稿已锁定，请追加观察。');
      }
      if (JSON.stringify(value) !== JSON.stringify(hypothesis[key])) {
        hypothesis[key] = value;
        stateChanged = true;
      }
    }
    if (Object.hasOwn(patch, 'confirmedByUser') && typeof patch.confirmedByUser !== 'boolean') {
      throw requestError(400, '确认状态须为布尔值。');
    }
    if (hypothesis.confirmedByUser && patch.confirmedByUser === false) throw requestError(409, '该假设原稿已锁定。');
    if (!hypothesis.confirmedByUser && patch.confirmedByUser === true) {
      hypothesis.confirmedByUser = true;
      hypothesis.lockedAt = now;
      stateChanged = true;
    }
    if (Object.hasOwn(patch, 'appendUpdate')) addObservation(day, hypothesis, patch.appendUpdate, now);
    if (Object.hasOwn(patch, 'reviseUpdate')) reviseExistingUpdate(hypothesis, patch.reviseUpdate, now);
    if (Object.hasOwn(patch, 'finalVerdict')) {
      if (patch.finalVerdict !== null && !HYPOTHESIS_VERDICTS.includes(patch.finalVerdict)) {
        throw requestError(422, '请选择有效的假设判定。');
      }
      hypothesis.finalVerdict = patch.finalVerdict;
      hypothesis.verdictAt = patch.finalVerdict === null ? null : now;
      if (patch.finalVerdict === null) hypothesis.verdictNote = null;
      stateChanged = true;
    }
    if (Object.hasOwn(patch, 'verdictNote') && hypothesis.finalVerdict !== null) {
      if (patch.verdictNote != null && typeof patch.verdictNote !== 'string') throw requestError(400, '判定说明须为文本。');
      const nextNote = cleanText(patch.verdictNote);
      if (nextNote !== hypothesis.verdictNote) {
        hypothesis.verdictNote = nextNote;
        // Refresh verdictAt even when only verdictNote is amended so earlier cutoff views never see later note edits.
        hypothesis.verdictAt = now;
        stateChanged = true;
      }
    }
    if (stateChanged) {
      hypothesis.visibleAt = now;
      hypothesis.revisions.push(revisionSnapshotOf(hypothesis, now));
    }
    return hypothesis;
  });
}

module.exports = {
  appendSnapshot,
  isAlertClosePending,
  listSessionAlertCloseDates,
  saveAlertCloseReviews,
  getDay,
  getHypothesesAtCutoff,
  filterHypothesesAtCutoff,
  resolveWorkspaceContext,
  createHypothesis,
  updateHypothesis,
  attachAlertToHypothesis,
  inferSessionIdFromTime,
  resolveDate,
  requestError,
  toShanghaiOffsetISO,
};
