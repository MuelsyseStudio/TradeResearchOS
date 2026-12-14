'use strict';

function collectReplayFlagTokens(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap(collectReplayFlagTokens);
  const raw = String(value).trim();
  if (!raw) return [];
  const tokens = raw.split(',').map(part => part.trim()).filter(Boolean);
  return tokens.length ? tokens : [raw];
}

function classifyReplayFlagToken(val) {
  if (val === true || val === 1) return 'true';
  if (val === false || val === 0) return 'false';
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return 'true';
    if (s === 'false' || s === '0' || s === 'no') return 'false';
  }
  return null;
}

function firstNonEmptyValue(raw) {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = firstNonEmptyValue(item);
      if (hit) return hit;
    }
    return '';
  }
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

function extractMergedReplaySignals(req, parsedUrl, body) {
  const sp = parsedUrl?.searchParams;
  const queryAsOf = firstNonEmptyValue(sp ? sp.getAll('asOfDate') : []);
  const queryReplayAsOf = firstNonEmptyValue(sp ? sp.getAll('replayAsOfDate') : []);
  const hdrs = req?.headers || {};
  const hdrAsOf = firstNonEmptyValue(hdrs['x-srw-as-of']) || firstNonEmptyValue(hdrs['x-srw-asof-date']) || firstNonEmptyValue(hdrs['x-srw-asof']);
  const bodyAsOf = typeof body?.asOfDate === 'string' ? body.asOfDate.trim() : '';
  const bodyReplayAsOf = typeof body?.replayAsOfDate === 'string' ? body.replayAsOfDate.trim() : '';

  const flagTokens = [
    ...collectReplayFlagTokens(sp ? sp.getAll('isReplaying') : []),
    ...collectReplayFlagTokens(sp ? sp.getAll('replayActive') : []),
    ...collectReplayFlagTokens(sp ? sp.getAll('replay') : []),
    ...collectReplayFlagTokens(hdrs['x-srw-replaying']),
    ...collectReplayFlagTokens(hdrs['x-srw-replay-active']),
    ...collectReplayFlagTokens(hdrs['x-srw-replay']),
    ...collectReplayFlagTokens(body?.replayActive),
    ...collectReplayFlagTokens(body?.isReplaying),
    ...collectReplayFlagTokens(body?.replay),
  ];

  let replaySignalInvalid = false;
  let hasTruthyFlag = false;
  let hasFalsyFlag = false;
  for (const token of flagTokens) {
    const kind = classifyReplayFlagToken(token);
    if (kind === 'true') hasTruthyFlag = true;
    else if (kind === 'false') hasFalsyFlag = true;
    else replaySignalInvalid = true;
  }

  const effectiveAsOfDate = bodyAsOf || queryAsOf || hdrAsOf || null;
  const effectiveReplayAsOfDate = bodyReplayAsOf || queryReplayAsOf || firstNonEmptyValue(hdrs['x-srw-replay-as-of']) || null;
  const replayActive = Boolean(
    hasTruthyFlag ||
      effectiveAsOfDate ||
      effectiveReplayAsOfDate
  );
  const replaySignalConflict = Boolean(hasTruthyFlag && hasFalsyFlag);
  return {
    replayActive,
    isReplaying: replayActive,
    asOfDate: effectiveAsOfDate,
    replayAsOfDate: effectiveReplayAsOfDate,
    ...(replaySignalInvalid ? {replaySignalInvalid:true} : {}),
    ...(replaySignalConflict ? { replaySignalConflict: true } : {}),
  };
}

function isLiveWorkspaceMutation(method, pathname) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  if (pathname === '/api/backups/preview-zip') return false;
  return /^\/api\/(?:quick-notes|scheduler|backups|maintenance|memory|evidence-snapshots)(?:\/|$)/.test(pathname) ||
    ['/api/mutate/commit', '/api/mutations/commit', '/api/kb/migrate-from-v1', '/api/kb/export-monolith',
      '/api/ai/config', '/api/ai/test-and-save', '/api/trades', '/api/kb/ssot/sync',
      '/api/kb/topics/save-summary', '/api/kb/citation-verifications', '/api/kb/citation-verifications/merge'].includes(pathname) ||
    /^\/api\/industry-studio\/.+\/promote\/commit$/.test(pathname);
}

module.exports = { extractMergedReplaySignals, isLiveWorkspaceMutation };
