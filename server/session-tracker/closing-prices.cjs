'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { calendarDate } = require('../peer-compare-engine.cjs');
const { normalizeWatchlistSymbol } = require('../watchlist-coverage-service.cjs');
const { isMarketTradingDay, getLocalClockParts, MARKET_SESSIONS } = require('../equity-session-calendar.cjs');
const { loadSavedQuantConfigReadOnly, resolveIntelDataDirReadOnly, resolveIntelPythonBinReadOnly } = require('../phase3-intel-bridge.cjs');

const engine = path.resolve(__dirname, '../../quant_engine');
const qualified = /^(?:[01]\.\d{6}|(?:SH|SZ|BJ)\.?\d{6}|\d{6}\.(?:SH|SZ|BJ)|116\.\d{1,5}|\d{1,5}\.HK|(?:105|106|107)\.[A-Z][A-Z0-9.-]*|[A-Z][A-Z0-9.-]*\.US)$/i;
const localBar = /^(\d{4}-\d{2}-\d{2})(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)?$/;
const zonedTime = /^\d{4}-\d{2}-\d{2}[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function alertSecurity(alert) {
  const secid = String(alert?.secid || alert?.code || '').trim();
  const marketHint = String(alert?.market || alert?.marketKind || '').trim().toUpperCase();
  // A bare six-digit code may be both an index and a stock on different exchanges.
  // Accept it only when an exchange-qualified identifier resolves the ambiguity.
  let identifier = secid;
  if (!qualified.test(identifier)) {
    const code = String(alert?.code || '').trim();
    if (qualified.test(code) && /^\d{5,6}$/.test(secid)) {
      const q = normalizeWatchlistSymbol(code);
      if (q.symbol.split('.')[0] !== secid) return null;
      identifier = code;
    } else if (marketHint === 'US' && /^[A-Z][A-Z0-9-]{0,9}$/i.test(secid)) {
      identifier = secid + '.US';
    } else if (marketHint === 'HK' && /^\d{1,5}$/.test(secid)) {
      identifier = secid + '.HK';
    } else return null;
  }
  const {symbol, market} = normalizeWatchlistSymbol(identifier, marketHint);
  if (!['CN', 'HK', 'US'].includes(market) || (marketHint && marketHint !== market)) return null;
  const explicitCode = String(alert?.code || '').trim();
  if (qualified.test(explicitCode) && normalizeWatchlistSymbol(explicitCode).symbol !== symbol) return null;
  if (/^\d{5,6}$/.test(explicitCode) && symbol.split('.')[0] !== explicitCode) return null;
  return {secid, market, symbol};
}

function instant(raw) {
  if (raw instanceof Date || typeof raw === 'number') return new Date(raw).getTime();
  if (typeof raw !== 'string' || !zonedTime.test(raw) || !calendarDate(raw.slice(0, 10))) return NaN;
  return Date.parse(raw);
}

function alertTradeDate(alert, planDate) {
  const security = alertSecurity(alert);
  if (!security) return null;
  // planDate belongs to the research plan; a US alert may refer to a different NY session.
  const bar = String(alert.barTime || '').trim();
  const local = localBar.exec(bar);
  let day = local && calendarDate(local[1]);
  if (!day) {
    const barTime = instant(bar);
    const time = Number.isFinite(barTime) ? barTime : instant(alert.triggeredAt);
    if (!Number.isFinite(time)) return null;
    day = getLocalClockParts(time, security.market).dateStr;
  }
  return isMarketTradingDay({market:security.market, date:day}).isTradingDay === true ? day : null;
}

function marketClosed(market, day, time) {
  const session = isMarketTradingDay({market, date:day});
  if (session.isTradingDay !== true) return false;
  const clock = getLocalClockParts(time, market);
  const spec = MARKET_SESSIONS[market];
  return day < clock.dateStr || (day === clock.dateStr &&
    clock.minutesOfDay >= (session.isHalfDay ? spec.halfFinalCloseMin : spec.finalCloseMin));
}

async function loadClosingPrices(date, alerts, opts = {}) {
  const result = new Map();
  if (!calendarDate(date) || !Array.isArray(alerts) || !alerts.length) return result;
  const now = instant(typeof opts.now === 'function' ? opts.now() : opts.now ?? Date.now());
  const cutoff = opts.cutoff == null ? now : Math.min(now, instant(opts.cutoff));
  if (!Number.isFinite(cutoff)) return result;
  const targets = alerts.map(alertSecurity).filter(target => target && marketClosed(target.market, date, cutoff));
  if (!targets.length) return result;

  const config = loadSavedQuantConfigReadOnly(opts);
  const dataDir = resolveIntelDataDirReadOnly(opts, config);
  if (!fs.existsSync(path.join(dataDir, 'duckdb', 'market.duckdb'))) return result;
  const python = resolveIntelPythonBinReadOnly(opts, config);
  const symbols = [...new Set(targets.map(target => target.symbol))];
  const payload = {date, cutoff:new Date(cutoff).toISOString(), symbols};
  let rows = null;
  if (!opts.pythonBin) {
    try {
      const { trySendWarmRequest } = require('../quant-worker-client.cjs');
      const warmFrame = await trySendWarmRequest(
        'closing-prices',
        { dataDir, date, cutoff: payload.cutoff, symbols },
        {
          executable: python,
          cwd: engine,
          env: { ...process.env, PYTHONUTF8: '1' },
          timeoutMs: opts.timeoutMs || 20000,
        }
      );
      if (warmFrame && Array.isArray(warmFrame.data)) {
        rows = warmFrame.data;
      }
    } catch {
      // fall through to one-shot Python
    }
  }
  if (!rows) {
    rows = await new Promise((resolve, reject) => {
      const child = execFile(python, ['-B', '-m', 'quant_engine.session_closing_prices', dataDir], {
        cwd:engine, timeout:opts.timeoutMs || 20000, windowsHide:true, maxBuffer:8 * 1024 * 1024,
        env:{...process.env, PYTHONUTF8:'1'},
      }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout)); } catch (err) { reject(err); }
      });
      child.stdin.on('error', err => { if (err.code !== 'EPIPE') reject(err); });
      child.stdin.end(JSON.stringify(payload));
    });
  }
  const bySymbol = new Map(rows.map(row => [row.symbol, row]));
  for (const {symbol, market, secid} of targets) {
    const row = bySymbol.get(symbol);
    if (row?.market === market && row.date === date) result.set(secid, row);
  }
  return result;
}

module.exports = {alertSecurity, alertTradeDate, loadClosingPrices, marketClosed};
