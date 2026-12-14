'use strict';

const { isDeepStrictEqual } = require('node:util');
const bridge = require('../quant-bridge.cjs');
const ledger = require('../strategy-iteration-ledger.cjs');
const { checkFeatureEntitlement } = require('../entitlement-guard.cjs');
const { extractMergedReplaySignals } = require('../routes-v4-terminal.cjs');

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 1024 * 1024) throw Object.assign(new Error('请求体超过限制'), {statusCode:413});
    chunks.push(Buffer.from(chunk));
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function ledgerExperiment(familyId, body, opts, final) {
  const family = ledger.getFamily(familyId, opts);
  if (family.unsealHistory) throw Object.assign(new Error('该策略家族已终审解封'), {statusCode:409, code:'HOLDOUT_ALREADY_UNSEALED'});
  if (!final && family.unsealReservation)
    throw Object.assign(new Error('终审已占用'), {statusCode:409, code:'HOLDOUT_ALREADY_RESERVED'});
  if (final && (family.unsealReservation?.status !== 'completed' || family.unsealReservation.runId !== body.runId))
    throw Object.assign(new Error('报告未绑定该家族的终审名额'), {statusCode:409, code:'UNVERIFIED_HOLDOUT_RUN'});
  if (!final) {
    const evidence = bridge.getBacktestLedgerEvidence(body.runId, opts);
    return {ok:true, family:ledger.appendRound(familyId, {...body, ...evidence}, opts)};
  }
  let evidence;
  try {
    evidence = bridge.getBacktestLedgerEvidence(body.runId, opts);
  } catch (error) {
    if (['ARCHIVE_NOT_FOUND','NO_MANIFEST'].includes(error.code) || error instanceof SyntaxError || error instanceof TypeError)
      throw Object.assign(new Error('无法核对预留终审的归档证据'), {statusCode:409, code:'UNVERIFIED_HOLDOUT_RUN'});
    throw error;
  }
  bridge.verifyHoldoutEvidence(family, evidence);
  if ('market' in body || 'universeId' in body) ledger.assertRunMatchesFamilyScope(family, body);
  const bound = { ...evidence.holdoutBinding, reservationToken:evidence.unsealReservationToken,
    unsealReservationToken:evidence.unsealReservationToken, strategyFamilyId:familyId, dataDigest:evidence.dataDigest,
    codeDigest:evidence.codeDigest, metrics:evidence.metrics };
  for (const [key, value] of Object.entries(bound)) {
    if (Object.hasOwn(body,key) && !isDeepStrictEqual(body[key], value))
      throw Object.assign(new Error('请求与终审归档不符'), {statusCode:409, code:'UNVERIFIED_HOLDOUT_RUN'});
  }
  return {ok:true, family:ledger.unsealHoldout(familyId, { ...evidence, ...evidence.holdoutBinding,
    reservationToken:evidence.unsealReservationToken, passed:body.passed, notes:body.notes }, opts)};
}
const routes = [
  ['GET', /^backtest\/([\w-]+)\/data-status$/, ([id], _, o) => bridge.checkBacktestDataDrift(id,o)],
  ['POST', /^backtest\/([\w-]+)\/replay$/, ([id], _, o) => bridge.replayBacktestOriginal(id,o)],
  ['POST', /^backtest\/([\w-]+)\/compare-current$/, ([id], _, o) => bridge.compareBacktestCurrent(id,o)],
  ['GET', /^backtest\/([\w-]+)\/comparisons$/, ([id], _, o) => bridge.listBacktestComparisons(id,o)],
  ['POST', /^backtest\/([\w-]+)\/comparisons\/([\w-]+)\/promote$/, ([id,cmp], _, o) => bridge.promoteBacktestComparison(id,cmp,o)],
  ['POST', /^backtest\/([\w-]+)\/verify-lookahead$/, ([id], b, o) => bridge.verifyBacktestLookahead(id,{...o, seed:b.seed,cutoffs:b.cutoffs})],
  ['POST', /^backtest\/([\w-]+)\/cost-sensitivity$/, ([id], b, o) => bridge.runBacktestCostSensitivity(id,{...o, feeMultipliers:b.feeMultipliers, slippageBps:b.slippageBps})],
  ['GET', /^kronos\/status$/, (_, _b, o) => bridge.getKronosStatus(o)],
  ['POST', /^kronos\/predict$/, (_, b, o) => bridge.runKronosPredict(b, o)],
  ['GET', /^snapshots\/stats$/, (_, b, o) => bridge.getSnapshotPoolStats(o)],
  ['POST', /^snapshots\/gc$/, (_, b, o) => bridge.runSnapshotPoolGc({...o,dryRun:b.dryRun === true})],
  ['GET', /^iteration-ledger\/families$/, (_, b, o) => ({ok:true,families:ledger.listFamilies(o)})],
  ['POST', /^iteration-ledger\/families$/, (_, b, o) => ({ok:true,family:ledger.createFamily(b,o)})],
  ['GET', /^iteration-ledger\/families\/([\w-]+)$/, ([id], _, o) => ({ok:true,family:ledger.getFamily(id,o)})],
  ['POST', /^iteration-ledger\/families\/([\w-]+)\/rounds$/, ([id], b, o) => ledgerExperiment(id,b,o,false)],
  ['POST', /^iteration-ledger\/families\/([\w-]+)\/unseal$/, ([id], b, o) => ledgerExperiment(id,b,o,true)],
  ['POST', /^iteration-ledger\/validate-window$/, (_, b) => ledger.validateDevWindow(b.startDate,b.endDate,b.holdoutStartDate)],
];
async function handleQuantV2Routes(req, res, ctx = {}) {
  const url = ctx.parsedUrl || new URL(req.url, 'http://localhost');
  const pathname = ctx.pathname || url.pathname;
  if (!pathname.startsWith('/api/quant/')) return false;
  const endpoint = pathname.slice('/api/quant/'.length);
  const route = routes.find(([verb, re]) => req.method === verb && re.test(endpoint));
  if (!route) return false;
  const reply = ctx.sendJson || send;
  try {
    const denied = (ctx.checkFeatureEntitlement || checkFeatureEntitlement)('quant_backtest');
    if (denied) { reply(res,402,denied,req); return true; }
    const body = req.method === 'POST' ? await (ctx.readJsonBody || readBody)(req) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求需要 JSON 对象');
    const replay = (ctx.extractMergedReplaySignals || extractMergedReplaySignals)(req,url,body);
    // Current versions and research history are live-only, including their read endpoints.
    if (endpoint !== 'iteration-ledger/validate-window')
      bridge.assertNotReplayQuantWrite(replay, '历史回溯态下无法访问实时版本与迭代台账');
    const value = await route[2](route[1].exec(endpoint).slice(1),body,{
      ...ctx.options, summaryOnly:true, comparisonId:url.searchParams.get("comparisonId") || undefined});
    reply(res,200,value,req);
  } catch (err) {
    const status = err.statusCode || 400;
    reply(res,status,{ok:false,code:err.code || 'INVALID_REQUEST',error:err.message},req);
  }
  return true;
}
module.exports = { handleQuantV2Routes };
