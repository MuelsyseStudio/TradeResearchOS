'use strict';

const { buildDailyReviewHandoff, getRecordedAlertCloseChecks, getSessionTrackerDay, runSessionRecipe } = require('./engine.cjs');
const { createHypothesis, updateHypothesis, attachAlertToHypothesis, requestError, resolveWorkspaceContext } = require('./store.cjs');

const { reconcileSessionAlertCloses } = require('./closing-review.cjs');

const PREFIX = '/api/session-tracker';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const ERROR_TEXT = {
  400: '请求参数有误。',
  404: '未找到所请求的数据。',
  409: '当前记录发生冲突，请重新读取。',
  413: '请求内容过大。',
  422: '请求内容无法核验。',
  503: '数据暂不可用，请稍后重试。',
  500: '处理请求时出现问题。',
};

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const limit = Math.max(1024, Math.min(MAX_BODY_BYTES, Number(maxBytes) || MAX_BODY_BYTES));
  const declared = Number(req.headers?.['content-length']);
  let exceeded = Number.isFinite(declared) && declared > limit;
  let length = 0;
  const parts = [];
  // Drain the stream gracefully without req.destroy() so HTTP clients reliably receive the 413 JSON response.
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += part.length;
    if (length > limit) {
      exceeded = true;
      parts.length = 0;
      continue;
    }
    if (!exceeded) parts.push(part);
  }
  if (exceeded) {
    throw requestError(413, '请求内容超过 2 MB。');
  }
  if (!length) return {};
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw requestError(400, '请求须为有效的 JSON 对象。');
  }
}

async function getBody(req, externalReader) {
  let body;
  // Prefer our non-destructive streaming reader on live readable streams so host readers calling req.destroy() never reset sockets before 413.
  const canStreamDirectly = req && typeof req[Symbol.asyncIterator] === 'function';
  const reader = canStreamDirectly && !externalReader?._forceUseForTest ? readJsonBody : (externalReader ?? readJsonBody);
  try {
    body = await reader(req, MAX_BODY_BYTES);
  } catch (error) {
    if (error?.sessionTrackerError || error?.publicError) throw error;
    const msg = String(error?.message || '');
    if (error?.statusCode === 413 || /超过.*限制|too large|payload/i.test(msg)) {
      throw requestError(413, '请求内容超过 2 MB。');
    }
    throw requestError(400, '请求须为有效的 JSON 对象。');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw requestError(400, '请求须为 JSON 对象。');
  }
  return body;
}

function sendRouteError(res, sender, error, req = null) {
  const code = error?.statusCode ?? error?.status;
  const status = Number.isInteger(code) && Object.hasOwn(ERROR_TEXT, code) ? code : 500;
  const message = (error?.sessionTrackerError || error?.publicError) ? error.message : ERROR_TEXT[status];
  sender(res, status, { ok: false, error: message }, req);
}

async function handleSessionTrackerRoute(req, res, parsedUrl, deps = {}) {
  const { pathname, searchParams } = parsedUrl;
  if (!pathname.startsWith(PREFIX + '/')) return false;
  const route = pathname.slice(PREFIX.length);
  const sender = deps.sendJson ?? sendJson;
  const reader = deps.readJsonBody;
  const baseOpts = { ...deps.sessionTrackerOptions };
  if (deps.sessionTrackerStorePath != null) baseOpts.storePath = deps.sessionTrackerStorePath;
  if (deps.workspaceId != null) baseOpts.workspaceId = deps.workspaceId;
  if (deps.marketPacketsDir != null) baseOpts.marketPacketsDir = deps.marketPacketsDir;
  if (typeof deps.collectLiveEvidence === 'function') baseOpts.collectLiveEvidence = deps.collectLiveEvidence;
  if (typeof deps.summarizeWithAi === 'function') baseOpts.summarizeWithAi = deps.summarizeWithAi;
  const opts = { ...baseOpts, _frozenWorkspaceContext: resolveWorkspaceContext(baseOpts) };
  const hypothesisMatch = /^\/hypotheses\/([^/]+)$/.exec(route);
  const attachAlertByHypMatch = /^\/hypotheses\/([^/]+)\/attach-alert$/.exec(route);
  const method = req.method;
  let result;
  try {
    if (method === 'GET' && route === '/day') {
      const cutoffParam = searchParams.get('cutoff');
      const dayOpts = cutoffParam != null && cutoffParam.trim() !== '' ? { ...opts, cutoff: cutoffParam.trim() } : opts;
      result = getSessionTrackerDay(searchParams.get('date'), dayOpts);
    } else if (method === 'GET' && route === '/alert-close-checks') {
      result = getRecordedAlertCloseChecks(searchParams.get('date'), { ...opts, cutoff: searchParams.get('cutoff') });
    } else if (method === 'POST' && route === '/run') {
      const { date, sessionId, cutoffOverride, useAi, note } = await getBody(req, reader);
      result = await runSessionRecipe({ date, sessionId, cutoffOverride, useAi, note }, opts);
    } else if (method === 'POST' && route === '/hypotheses') {
      result = { ok: true, hypothesis: createHypothesis(await getBody(req, reader), opts) };
    } else if (method === 'PATCH' && hypothesisMatch) {
      let hypothesisId;
      try {
        hypothesisId = decodeURIComponent(hypothesisMatch[1]);
      } catch {
        throw requestError(400, '假设编号格式无效。');
      }
      result = { ok: true, hypothesis: updateHypothesis(hypothesisId, await getBody(req, reader), opts) };
    } else if (method === 'POST' && attachAlertByHypMatch) {
      let hypothesisId;
      try {
        hypothesisId = decodeURIComponent(attachAlertByHypMatch[1]);
      } catch {
        throw requestError(400, '假设编号格式无效。');
      }
      const body = await getBody(req, reader);
      result = attachAlertToHypothesis({ ...body, hypothesisId, createNew: false }, opts);
    } else if (method === 'POST' && route === '/attach-alert') {
      const body = await getBody(req, reader);
      result = attachAlertToHypothesis(body, opts);
    } else if (method === 'POST' && route === '/handoff-daily-review') {
      const { date, cutoff, closePriceMap } = await getBody(req, reader);
      const handoffOpts = {
        ...opts,
        ...(cutoff != null && String(cutoff).trim() !== '' ? { cutoff: String(cutoff).trim() } : {}),
        ...(closePriceMap && typeof closePriceMap === 'object' ? { closePriceMap } : {}),
      };
      // Historical views only use closing evidence already visible at their requested cutoff.
      if (!handoffOpts.cutoff) await reconcileSessionAlertCloses(date, opts);
      result = buildDailyReviewHandoff(date, handoffOpts);
    } else {
      return false;
    }
    sender(res, 200, result, req);
  } catch (error) {
    sendRouteError(res, sender, error, req);
  }
  return true;
}

module.exports = { handleSessionTrackerRoute, sendJson, readJsonBody, getBody, sendRouteError, MAX_BODY_BYTES };
