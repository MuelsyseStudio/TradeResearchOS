'use strict';

const { getDay, resolveDate, resolveWorkspaceContext, isAlertClosePending, listSessionAlertCloseDates, saveAlertCloseReviews } = require('./store.cjs');
const { alertTradeDate, loadClosingPrices } = require('./closing-prices.cjs');
const { evaluateAlertClose } = require('./closing-verdict.cjs');
const { loadSavedQuantConfigReadOnly, resolveIntelDataDirReadOnly, resolveIntelPythonBinReadOnly } = require('../phase3-intel-bridge.cjs');

async function reconcileSessionAlertCloses(date, opts = {}) {
  const context = resolveWorkspaceContext(opts);
  const bound = { ...opts, workspaceId: context.workspaceId, _frozenWorkspaceContext: context };
  date = resolveDate(date, bound);
  const groups = new Map();
  let pending = 0;
  for (const hypothesis of getDay(date, bound).hypotheses) {
    for (const update of hypothesis.updates || []) {
      if (!isAlertClosePending(update)) continue;
      pending++;
      const tradingDay = alertTradeDate(update.alertEvidence, date);
      if (!tradingDay) continue;
      if (!groups.has(tradingDay)) groups.set(tradingDay, []);
      groups.get(tradingDay).push(update);
    }
  }

  const reviews = new Map();
  const unavailableDates = [];
  if (groups.size) {
    const config = loadSavedQuantConfigReadOnly(bound);
    bound.dataDir = resolveIntelDataDirReadOnly(bound, config);
    bound.pythonBin = resolveIntelPythonBinReadOnly(bound, config);
  }
  for (const [tradingDay, updates] of groups) {
    const alerts = updates.map(update => update.alertEvidence);
    let prices;
    try {
      prices = await (opts.loadClosingPrices || loadClosingPrices)(tradingDay, alerts, bound);
    } catch {
      // A locked or late warehouse must not discard the other observations in a daily review.
      unavailableDates.push(tradingDay);
      prices = new Map();
    }
    if (opts.supplementClosingPrices && !opts.cutoff && alerts.some(alert => !prices.has(alert.secid))) {
      try {
        prices = await opts.supplementClosingPrices(tradingDay, alerts, prices, bound);
      } catch {
        // A failed secondary lookup must preserve the verified rows already read locally.
        if (!unavailableDates.includes(tradingDay)) unavailableDates.push(tradingDay);
      }
    }
    const checkedAt = new Date(opts.now ? opts.now() : Date.now()).toISOString();
    const cutoffMs = Math.min(Date.parse(checkedAt), opts.cutoff == null ? Infinity : Date.parse(opts.cutoff));
    for (const update of updates) {
      const alert = update.alertEvidence;
      const quote = prices.get(alert.secid);
      if (quote?.date !== tradingDay || !Number.isFinite(quote.price) || quote.price <= 0 || !quote.source) continue;
      if (!Number.isFinite(cutoffMs) || (quote.availableAt != null && !(Date.parse(quote.availableAt) <= cutoffMs))) continue;
      const { status, note } = evaluateAlertClose({ ...alert, tradeDate: tradingDay }, quote);
      reviews.set(update.updateId, {
        alertId: alert.alertId, status, note, date: tradingDay, price: quote.price,
        source: quote.source, availableAt: quote.availableAt || null, checkedAt,
        ...(Number.isFinite(quote.changePct) ? { changePct: quote.changePct } : {}),
      });
    }
  }
  const counts = pending ? saveAlertCloseReviews(date, reviews, bound) : { checked: 0, priceOnly: 0, pending: 0 };
  return { date, ...counts, unavailableDates };
}

module.exports = { reconcileSessionAlertCloses, listSessionAlertCloseDates };
