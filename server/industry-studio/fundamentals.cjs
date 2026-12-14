'use strict';

const { SNAPSHOT_FIELDS, numberOrNull, string, canonicalTicker, normalizeFundamentalsSnapshot } = require('./schema.cjs');

function buildFundamentalsSnapshot(company, fetchedAt = new Date().toISOString()) {
  const annuals = (Array.isArray(company.annual) ? company.annual : [])
    .filter((row) => Number.isSafeInteger(numberOrNull(row?.fiscal_year)) && numberOrNull(row.fiscal_year) > 0)
    .sort((a, b) => Number(b.fiscal_year) - Number(a.fiscal_year));
  const row = annuals[0] || {};
  const values = Object.fromEntries(Object.entries(SNAPSHOT_FIELDS).map(([key, sourceKey]) =>
    [key, numberOrNull(row[sourceKey])]));
  let unavailableReason = null;
  if (!annuals.length) unavailableReason = string(company.unavailableReason) || '暂无可核验的年度财务数据';
  else if (values.ocf === null || values.netProfitParent === null) unavailableReason = '经营现金流或归母净利润缺失';
  else if (values.netProfitParent === 0) unavailableReason = '归母净利润为零，无法计算比值';
  return normalizeFundamentalsSnapshot({ ...values, tickerCode: company.symbol, sourceRef: row.source_ref || null,
    unavailableReason, fetchedAt });
}

async function fetchFundamentalsSnapshots(project, tickers, {
  compareCompaniesResearch = require('../company-research.cjs').compareCompaniesResearch,
  now = () => new Date().toISOString(),
} = {}) {
  const queries = new Set();
  for (const ticker of tickers ?? project.chainNodes.flatMap((node) => node.tickers.map(({ code }) => code))) {
    const query = canonicalTicker(ticker);
    if (query) queries.add(query);
    if (queries.size === 10) break;
  }
  const snapshots = new Map();
  if (!queries.size) return { snapshots, errors: [] };
  const { companies, errors = [] } = await compareCompaniesResearch([...queries]);
  const fetchedAt = now();
  for (const company of companies || []) {
    const code = canonicalTicker(company.symbol);
    if (code) snapshots.set(code, buildFundamentalsSnapshot(company, fetchedAt));
  }
  return { snapshots, errors };
}

function attachFundamentalsSnapshots(project, snapshots) {
  const enriched = new Set();
  for (const node of project.chainNodes) {
    for (const ticker of node.tickers) {
      const code = canonicalTicker(ticker.code);
      if (!snapshots.has(code)) continue;
      if (node.manualLocked && ticker.fundamentalsSnapshot && !ticker.fundamentalsSnapshot.fetchedAt) continue;
      ticker.fundamentalsSnapshot = { ...snapshots.get(code), tickerCode: code };
      enriched.add(code);
    }
  }
  return enriched.size;
}

module.exports = { buildFundamentalsSnapshot, fetchFundamentalsSnapshots, attachFundamentalsSnapshots };

