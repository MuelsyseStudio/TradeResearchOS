'use strict';
const service = require('../frozen-ranking-service.cjs');
const {checkFeatureEntitlement} = require('../entitlement-guard.cjs');
const {getLicenseStatus} = require('../license-service.cjs');
const {resolveStateFileNoCreate} = require('../app-paths.cjs');
const {extractMergedReplaySignals} = require('../replay-signals.cjs');
const {assertNotReplayQuantWrite} = require('../quant-bridge.cjs');
const routes = [
  ['GET',/^frozen-rankings$/,'listFrozenRankingBatches'],
  ['POST',/^frozen-rankings\/freeze$/,'freezeRankingLedger'],
  ['POST',/^frozen-rankings\/freeze-three-channel$/,'freezeThreeChannelSnapshot'],
  ['GET',/^frozen-rankings\/three-channel-veto-audit$/,'getThreeChannelVetoAuditSummary'],
  ['GET',/^frozen-rankings\/([^/]+)$/,'getFrozenRankingBatch'],
  ['POST',/^frozen-rankings\/([^/]+)\/backfill$/,'backfillFrozenRankingMaturity'],
  ['GET',/^frozen-rankings\/([^/]+)\/anomalies$/,'getFrozenRankingAnomalies'],
  ['POST',/^factor-orthogonality$/,'runFactorOrthogonality'],
  ['POST',/^factor-pilot\/mom20-breakout20$/,'runMom20Breakout20Pilot'],
];
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 1024*1024) throw Object.assign(new Error('请求体过大'),{statusCode:413});
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
function send(res,status,payload) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(payload));
}
async function handleFrozenRankingRoutes(req,res,ctx={}) {
  const url = ctx.parsedUrl || new URL(req.url,'http://localhost');
  const pathname = ctx.pathname || url.pathname;
  if (!pathname.startsWith('/api/quant/')) return false;
  const endpoint = pathname.slice('/api/quant/'.length);
  const route = routes.find(([verb,re]) => req.method === verb && re.test(endpoint));
  if (!route) return false;
  const reply = ctx.sendJson || send;
  try {
    const license = getLicenseStatus({storagePath:resolveStateFileNoCreate('license.local.json')});
    const denied = (ctx.checkFeatureEntitlement || checkFeatureEntitlement)('quant_backtest',license);
    if (denied) { reply(res,402,denied,req); return true; }
    const body = req.method === 'POST' ? await (ctx.readJsonBody || readBody)(req) : Object.fromEntries(url.searchParams);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求需要 JSON 对象');
    const replay = (ctx.extractMergedReplaySignals || extractMergedReplaySignals)(req,url,body);
    assertNotReplayQuantWrite(replay,'历史回放中禁止访问实时因子研究与冻结账本');
    const id = route[1].exec(endpoint)[1];
    const method = route[2];
    const payload = id ? {...body,freezeBatchId:decodeURIComponent(id)} : body;
    const research = method === 'runFactorOrthogonality' || method === 'runMom20Breakout20Pilot';
    // Validate the registered window before dispatch, including when an alternate computation service is supplied.
    const result = research
      ? await service[method](payload, ctx.options, ctx.service?.[method])
      : await (ctx.service || service)[method](payload, ctx.options);
    reply(res,200,result,req);
  } catch (err) {
    reply(res,err.statusCode || 400,{ok:false,code:err.code || 'INVALID_REQUEST',error:err.message},req);
  }
  return true;
}
module.exports = {handleFrozenRankingRoutes};
