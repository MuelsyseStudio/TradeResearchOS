'use strict';

const { buildPeerComparison, calendarDate } = require('../peer-compare-engine.cjs');
const { getMarketTempPathStats } = require('../temperature-path-stats.cjs');
const { handleSessionTrackerRoute, sendJson, readJsonBody, getBody, sendRouteError } = require('../session-tracker/router.cjs');
const { requestError } = require('../session-tracker/store.cjs');

function parsePeerOptions(input) {
  if (!Array.isArray(input.queries) || input.queries.length < 1 || input.queries.length > 10 ||
    input.queries.some(query => typeof query !== 'string' || !query.trim() || query.trim().length > 120)) {
    throw requestError(400, '请输入 1 至 10 个待对比标的。');
  }
  const mode = input.mode === undefined ? 'common_fy' : input.mode;
  if (!['common_fy', 'ttm'].includes(mode)) throw requestError(400, '请选择共同财年或近4季滚动口径。');
  const asOfDate = input.asOfDate ?? null;
  if (asOfDate !== null && !calendarDate(asOfDate)) throw requestError(400, '研究日须为有效日期。');
  const fiscalYear = input.fiscalYear ?? null;
  if (fiscalYear !== null && (!Number.isInteger(fiscalYear) || fiscalYear < 1900 || fiscalYear > 9999)) {
    throw requestError(400, '财年须为有效的整数年份。');
  }
  const queries = input.queries.map(query => query.trim());
  return { queries, mode, asOfDate, fiscalYear, fxRates: input.fxRates ?? null };
}

function getPeerQuery(search) {
  const year = search.get('fiscalYear');
  return {
    queries: search.get('symbols')?.split(','),
    mode: search.has('mode') ? search.get('mode') : undefined,
    fiscalYear: year ? (/^\d{4}$/.test(year) ? Number(year) : NaN) : null,
    asOfDate: search.get('asOfDate') || null,
  };
}

async function handleInvestSkillAddonRoute(req, res, parsedUrl, deps = {}) {
  const { pathname, searchParams } = parsedUrl;
  if (pathname.startsWith('/api/session-tracker/')) return handleSessionTrackerRoute(req, res, parsedUrl, deps);
  const peer = pathname === '/api/company/peer-compare' && ['GET', 'POST'].includes(req.method);
  const temperature = pathname === '/api/market-temp/path-stats' && req.method === 'GET';
  if (!peer && !temperature) return false;

  const sender = deps.sendJson ?? sendJson;
  try {
    let response;
    if (peer) {
      const input = req.method === 'GET' ? getPeerQuery(searchParams) : await getBody(req, deps.readJsonBody);
      const options = parsePeerOptions(input);
      const service = deps.companyResearch ?? require('../company-research.cjs');
      const research = typeof service === 'function' ? await service(options.queries)
        : await service.getPeerSnapshot(options.queries);
      if (!research?.ok || !Array.isArray(research.companies)) throw requestError(503, '公司财务数据暂不可用。');
      response = buildPeerComparison(research.companies, {
        ...options, errors: research.errors,
      });
    } else {
      const holdDays = searchParams.get('holdDays');
      if (holdDays !== null && !/^(20|40|60)$/.test(holdDays)) {
        throw requestError(400, '持有期须为 20、40 或 60 个交易日。');
      }
      const fetchStats = deps.getMarketTempPathStats ?? getMarketTempPathStats;
      response = await fetchStats({
        market: searchParams.get('market') ?? undefined,
        index: searchParams.get('index') ?? undefined,
        rule: searchParams.get('rule') ?? undefined,
        holdDays: holdDays == null ? undefined : Number(holdDays),
      });
    }
    sender(res, 200, response, req);
  } catch (error) {
    sendRouteError(res, sender, error, req);
  }
  return true;
}

module.exports = { handleInvestSkillAddonRoute };
