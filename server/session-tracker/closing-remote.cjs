'use strict';

const { alertSecurity, marketClosed } = require('./closing-prices.cjs');
const { getLocalClockParts } = require('../equity-session-calendar.cjs');
const { normalizeWatchlistSymbol } = require('../watchlist-coverage-service.cjs');
const { calendarDate } = require('../peer-compare-engine.cjs');
const { fetchEastmoneyJson } = require('../eastmoney-rate-limiter.cjs');
const { LruTtlCache } = require('../lru-cache.cjs');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const PUBLICATION_LAG_MS = 15 * MINUTE;
const CONCURRENCY = 2;
const WINDOW_MS = 5 * MINUTE;
const WINDOW_LIMIT = 4;
const BACKLOG_LIMIT = 2;
const REQUEST_MS = 8000;
const RETRY_DELAYS = [30 * MINUTE, 2 * 60 * MINUTE, 12 * 60 * MINUTE, DAY];
const history = new LruTtlCache({ maxEntries: 4096 });
const budgets = new LruTtlCache({ maxEntries: 128 });
const inFlight = new Map();

function clock(opts) {
  const raw = typeof opts.now === 'function' ? opts.now() : opts.now ?? Date.now();
  return new Date(raw).getTime();
}

function remoteTarget(alert) {
  const security = alertSecurity(alert);
  if (!security) return null;
  const { secid, symbol, market } = security;
  const code = symbol.slice(0, symbol.lastIndexOf('.'));
  // A .US ticker alone does not identify its venue. Preserve the exchange from the alert.
  const venue = market === 'US' ? /^(105|106|107)\./.exec(secid)?.[1] :
    market === 'HK' ? '116' : symbol.endsWith('.SH') ? '1' : '0';
  if (!venue) return null;
  if (market === 'US' && alert.code && /^[A-Z][A-Z0-9.-]*$/i.test(alert.code) &&
      !alert.code.toUpperCase().endsWith('.US') && alert.code.toUpperCase() !== code) return null;
  const querySecid = venue + '.' + code;
  if (normalizeWatchlistSymbol(querySecid).symbol !== symbol) return null;
  const explicitCode = String(alert.code || '').trim().toUpperCase();
  if (/^(?:105|106|107)\./.test(explicitCode) && explicitCode !== querySecid) return null;
  return { ...security, code, venue, querySecid };
}

function numberOrNull(value) {
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function fetchRawDay(target, day, opts) {
  const ymd = day.replace(/-/g, '');
  // Same replay endpoint as the watchlist. Read the raw fields before chart rounding and pct recomputation.
  const url = new URL('https://push2his.eastmoney.com/api/qt/stock/kline/get');
  url.search = new URLSearchParams({ secid: target.querySecid, klt: '101', fqt: '0', beg: ymd, end: ymd,
    lmt: '1', fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61' }).toString();
  const controller = new AbortController();
  const timeoutMs = Math.min(REQUEST_MS, Math.max(1, opts.remoteTimeoutMs || REQUEST_MS));
  const deadline = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  const timer = setTimeout(() => controller.abort(new Error('closing price lookup timed out')), timeoutMs);
  let response;
  try {
    const fetcher = opts.fetchEastmoneyJson || fetchEastmoneyJson;
    response = await Promise.race([fetcher(url.href, { timeoutMs, signal: controller.signal, retries: 0 }), deadline]);
  } finally {
    clearTimeout(timer);
  }
  const received = clock(opts);
  const data = response?.data;
  if (response?.rc !== 0 || !data || String(data.market) !== target.venue ||
      String(data.code).toUpperCase() !== target.code || !Number.isFinite(received) ||
      !marketClosed(target.market, day, received - PUBLICATION_LAG_MS)) return null;
  // The vendor contract certifies unadjusted prices for fqt=0. Reject any explicit contrary metadata.
  if ((data.fqt != null && String(data.fqt) !== '0') || data.isPartial || data.isSuspended ||
      data.is_suspended || data.isFinal === false ||
      (data.adjustMode != null && !['unadjusted_asof', 'unadjusted', 'none'].includes(data.adjustMode)) ||
      !Array.isArray(data.klines) || data.klines.length !== 1) return null;
  const fields = typeof data.klines[0] === 'string' ? data.klines[0].split(',') : [];
  if (fields.length < 6 || fields[0] !== day) return null;
  const [open, close, high, low, volume] = fields.slice(1, 6).map(numberOrNull);
  if (![open, close, high, low, volume].every(v => v != null && v > 0) ||
      high < Math.max(open, close) || low > Math.min(open, close)) return null;
  const changePct = numberOrNull(fields[8]); // f59, same vendor row; never computed from adjacent unadjusted closes.
  return { symbol: target.symbol, market: target.market, date: day, price: close,
    source: 'eastmoney_fqt0_asof', verifiedUnadjusted: true, availableAt: new Date(received).toISOString(),
    ...(changePct != null && changePct > -100 ? { changePct, changePctBasis: 'eastmoney_daily_f59' } : {}) };
}

function reserveRequest(workspace, now, old) {
  const events = (budgets.getStale(workspace)?.data || []).filter(e => e.time > now - WINDOW_MS);
  if (events.length >= WINDOW_LIMIT || (old && events.filter(e => e.old).length >= BACKLOG_LIMIT)) return false;
  budgets.set(workspace, [...events, { time: now, old }]);
  return true;
}

function startLookup(key, target, day, opts, previous) {
  const lookup = fetchRawDay(target, day, opts).catch(() => null).then(quote => {
    const at = clock(opts);
    const failures = quote ? 0 : (previous?.failures || 0) + 1;
    const ttl = quote ? DAY : RETRY_DELAYS[Math.min(failures - 1, RETRY_DELAYS.length - 1)];
    history.set(key, { quote, at, failures, retryAt: at + ttl });
    return quote;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, lookup);
  return lookup;
}

async function supplementClosingPrices(tradingDay, alerts, pricesMap, opts = {}) {
  const result = new Map(pricesMap);
  const now = clock(opts);
  if (!calendarDate(tradingDay) || !Array.isArray(alerts) || !Number.isFinite(now) ||
      opts.cutoff != null || !opts.workspaceId) return result;
  const workspace = String(opts.workspaceId);
  const localByVenue = new Map();
  for (const [secid, price] of result) {
    const target = remoteTarget({ secid });
    if (target && price?.date === tradingDay && Number.isFinite(price.price) && price.price > 0) {
      localByVenue.set(target.querySecid, price);
    }
  }
  const candidates = new Map();
  for (const alert of alerts) {
    const target = remoteTarget(alert);
    if (!target || result.has(target.secid) || !marketClosed(target.market, tradingDay, now - PUBLICATION_LAG_MS)) continue;
    if (localByVenue.has(target.querySecid)) {
      result.set(target.secid, localByVenue.get(target.querySecid));
      continue;
    }
    const key = JSON.stringify([workspace, tradingDay, target.querySecid]);
    if (!candidates.has(key)) {
      candidates.set(key, { key, target, aliases: new Set(), previous: history.getStale(key)?.data });
    }
    candidates.get(key).aliases.add(target.secid);
  }
  const pending = [];
  // New targets go first even when a large, previously attempted batch comes due together.
  const ordered = [...candidates.values()].sort((a, b) => (a.previous?.at || 0) - (b.previous?.at || 0));
  for (const { key, target, aliases, previous } of ordered) {
    let lookup = inFlight.get(key);
    if (!lookup && previous?.retryAt > now) {
      if (previous.quote && Date.parse(previous.quote.availableAt) <= now) {
        for (const alias of aliases) result.set(alias, previous.quote);
      }
      continue;
    }
    if (!lookup) {
      if (inFlight.size >= CONCURRENCY) continue;
      const localDate = getLocalClockParts(now, target.market).dateStr;
      const old = Date.parse(localDate) - Date.parse(tradingDay) > 3 * DAY;
      if (!reserveRequest(workspace, now, old)) continue;
      lookup = startLookup(key, target, tradingDay, opts, previous);
    }
    pending.push(lookup.then(quote => {
      if (quote) for (const alias of aliases) result.set(alias, quote);
    }));
  }
  await Promise.all(pending);
  return result;
}

module.exports = { supplementClosingPrices };
