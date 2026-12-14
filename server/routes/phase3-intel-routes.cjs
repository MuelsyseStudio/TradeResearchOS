'use strict';
const intel = require('../phase3-intel-bridge.cjs');
const {extractMergedReplaySignals} = require('../replay-signals.cjs');

const endpoints = new Map([
  ['/api/company/intel', 'queryCompanyLocalIntel'],
  ['/api/company/investor-qa', 'queryInvestorQaVersions'],
  ['/api/company/ticks', 'queryTickSummary'],
]);

function send(res, status, payload) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify(payload));
}

function resolveIntelReplayOptions(req, url, body = null, {strictRequest = false} = {}) {
  const replay = extractMergedReplaySignals(req, url, body);
  const packetReplay = body?.researchPacket?.replayActive === true;
  const requestDates = [body?.asOfDate, body?.replayAsOfDate, ...url.searchParams.getAll('asOfDate'),
    ...url.searchParams.getAll('replayAsOfDate'), req.headers?.['x-srw-asof-date'], req.headers?.['x-srw-asof']]
    .filter(v => v != null && v !== '');
  const cutoffs = [...requestDates, packetReplay ? body.researchPacket.asOfDate : null,
    packetReplay ? body.researchPacket.replayAsOfDate : null];
  if (strictRequest) {
    if (replay.replaySignalConflict || replay.replaySignalInvalid || (replay.replayActive && !requestDates.length)) {
      return {asOfDate:null, replayActive:true};
    }
    const resolved = intel.resolveReplayDates(cutoffs, replay.replayActive || packetReplay, true);
    return {asOfDate:resolved.asOfDate, replayActive:resolved.replay};
  }
  // The request may add an earlier observation cutoff while a replay header is active.
  let asOfDate = null;
  let earliest;
  for (const value of cutoffs.filter(v => v != null && v !== '')) {
    const parsed = intel.parseIntelCutoff(value);
    if (!parsed) return {asOfDate: typeof value === 'string' ? value : null, replayActive: true};
    if (earliest === undefined || parsed.instant < earliest) {
      earliest = parsed.instant;
      asOfDate = value;
    }
  }
  return {asOfDate, replayActive: replay.replayActive || packetReplay};
}

async function handlePhase3IntelRoutes(req, res, ctx = {}) {
  const url = ctx.parsedUrl || new URL(req.url, 'http://localhost');
  const method = endpoints.get(ctx.pathname || url.pathname);
  if (req.method !== 'GET' || !method) return false;
  const reply = ctx.sendJson || send;
  try {
    const params = url.searchParams;
    const raw = (params.get('query') || '').trim();
    const options = {...ctx.options, ...resolveIntelReplayOptions(req, url)};
    for (const key of ['limit', 'largeOrderThresholdYuan']) {
      if (!params.has(key)) continue;
      const value = Number(params.get(key));
      if (!Number.isFinite(value) || value < 0 || (key === 'limit' && !Number.isSafeInteger(value))) {
        throw new Error('无效参数 ' + key);
      }
      options[key] = value;
    }
    if (params.has('tradeDate')) options.tradeDate = params.get('tradeDate');
    if (params.has('includeRebuilt')) options.includeRebuilt = /^(true|1)$/i.test(params.get('includeRebuilt'));
    let symbol = intel.normalizeCnIntelSymbol(raw);
    if (!symbol && /[\u3400-\u9fff]/u.test(raw)) {
      const resolve = ctx.resolveStockQuery || require('../stock-researcher.cjs').resolveStockQuery;
      const target = await resolve(raw, {...options, propagateDbBusy:true, offlineOnly: options.replayActive || options.offlineOnly === true});
      if (intel.isDbBusy(target)) throw Object.assign(new Error(target.error), {code:'DB_BUSY'});
      symbol = target?.secuCode;
    }
    const result = await (ctx.bridge || intel)[method](symbol || raw, options);
    if (intel.isDbBusy(result)) reply(res, 503, {...result, ok:false, code:'DB_BUSY', retryable:true}, req);
    else reply(res, 200, result, req);
  } catch (err) {
    if (intel.isDbBusy(err)) reply(res, 503, {ok:false, code:'DB_BUSY', retryable:true, error:err.message}, req);
    else reply(res, 400, {ok: false, error: err.message}, req);
  }
  return true;
}
module.exports = {handlePhase3IntelRoutes, resolveIntelReplayOptions};
