'use strict';

const { fetchEastmoneyJson, isNoRetryEastmoneyError } = require('./eastmoney-rate-limiter.cjs');

const MARKETS = [
  { id: '1.000001', code: '000001', amount: 'shAmtYi' },
  { id: '0.399001', code: '399001', amount: 'szAmtYi' },
  { id: '0.899050', code: '899050', amount: 'bjAmtYi' },
];
const FIELDS = 'f12,f13,f14,f6,f104,f105,f106,f124';
const TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B = 'exchange_index_incl_b_share';
const round2 = (n) => Math.round(n * 100) / 100;

function sourceDate(timestamp) {
  const ms = Number(timestamp) * 1000;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > Date.now() + 60_000) return null;
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

function countsOf(row) {
  const values = [row?.f104, row?.f105, row?.f106];
  if (!values.every((n) => (typeof n === 'number' || (typeof n === 'string' && /^\d+$/.test(n))) &&
    Number.isSafeInteger(Number(n)) && Number(n) >= 0)) return null;
  const counts = values.map(Number);
  return counts.some((n) => n > 0) ? counts : null;
}

function hasCompleteBreadth(b) {
  return b?.ok === true && [b.up, b.down, b.flat].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    b.total === b.up + b.down + b.flat && b.total > 0 &&
    Number.isFinite(b.redRatePct) && b.redRatePct >= 0 && b.redRatePct <= 100 &&
    Math.abs(b.redRatePct - (100 * b.up / b.total)) <= 0.05;
}

function summarize(rows, tradeDate, source) {
  const rawByCode = {};
  const amounts = {};
  const amountSources = {};
  const counts = [];
  for (const { id, code, amount } of MARKETS) {
    const hits = rows.filter((r) => r && `${r.f13}.${r.f12}` === id);
    const row = tradeDate && hits.length === 1 && sourceDate(hits[0].f124) === tradeDate ? hits[0] : null;
    if (row) rawByCode[code] = row;
    const v = row?.f6;
    amounts[amount] = (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) &&
      Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) / 1e8 : null;
    if (amounts[amount] != null) amountSources[amount] = source;
    const c = countsOf(row);
    if (c) counts.push(c);
  }
  const ok = counts.length === MARKETS.length;
  const [up, down, flat] = ok ? [0, 1, 2].map((i) => counts.reduce((sum, c) => sum + c[i], 0)) : [null, null, null];
  const total = ok ? up + down + flat : null;
  return { ok, asOfDate: tradeDate, source, up, down, flat, total, redRatePct: ok ? round2(100 * up / total) : null,
    ...amounts, amountSources, turnoverBasis: TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B, rawByCode, error: ok ? null : '沪深京三地同日涨跌家数不完整' };
}

function reportedRows(json) {
  if (json?.rc != null && json.rc !== 0) return [];
  return Object.values(json?.data?.diff || {}).filter((r) => r && MARKETS.some(({ id }) => `${r.f13}.${r.f12}` === id));
}

async function readMarketBreadth(targetDate, fetchJson, fetchQuotes) {
  const ids = MARKETS.map((m) => m.id);
  const base = 'https://push2.eastmoney.com/api/qt/';
  let emCircuitTripped = false;
  const emFetchJson = async (url, timeoutMs) => {
    try {
      if (typeof fetchJson === 'function') {
        if (fetchJson._routesEastmoneyThroughLimiter) {
          return await fetchJson(url, timeoutMs);
        }
        return await fetchEastmoneyJson(url, {
          timeoutMs,
          retries: 0,
          fetchFn: async (targetUrl) => {
            const payload = await fetchJson(targetUrl, timeoutMs);
            return { ok: true, status: 200, json: async () => payload };
          },
        });
      }
      return await fetchEastmoneyJson(url, { timeoutMs });
    } catch (err) {
      if (isNoRetryEastmoneyError(err)) emCircuitTripped = true;
      return null;
    }
  };
  const first = reportedRows(await emFetchJson(`${base}ulist.np/get?fltt=2&fields=${FIELDS}&secids=${ids.join(',')}`, 2200));
  const latestDate = (rows) => rows.map((r) => sourceDate(r.f124)).filter(Boolean).sort().at(-1) || null;
  let date = targetDate || latestDate(first);
  const primary = '东方财富 ulist 指数快照（沪深京）';
  let result = summarize(first, date, primary);
  if (!result.ok && !emCircuitTripped) {
    const fs = ids.map((id) => 'i:' + id).join(',');
    const secondary = reportedRows(await emFetchJson(`${base}clist/get?pn=1&pz=3&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f12&fs=${encodeURIComponent(fs)}&fields=${FIELDS}`, 1800));
    date = targetDate || latestDate([...first, ...secondary]);
    result = summarize(first, date, primary);
    const alternative = summarize(secondary, date, '东方财富 clist 指数快照（沪深京）');
    const backup = alternative.ok ? result : alternative;
    if (alternative.ok) result = alternative;
    for (const { amount } of MARKETS) {
      if (result[amount] == null && backup[amount] != null) {
        result[amount] = backup[amount];
        result.amountSources[amount] = backup.source;
      }
    }
  }
  const missing = MARKETS.filter(({ amount }) => result[amount] == null);
  if (missing.length) {
    const quotes = await fetchQuotes(missing.map((m) => m.id), { timeoutMs: 2400 }).catch(() => new Map());
    const dates = [...quotes.values()].map((q) => q.qdate).filter((d) => /^\d{8}$/.test(d));
    if (!date && dates.length) {
      const raw = dates.sort().at(-1);
      result.asOfDate = date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    }
    for (const { code, id, amount } of missing) {
      const q = quotes.get(code);
      if (date && q?.secid === id && q.qdate === date.replaceAll('-', '') && Number.isFinite(q.amountYi) && q.amountYi >= 0) {
        result[amount] = q.amountYi;
        result.amountSources[amount] = '腾讯指数行情';
      }
    }
  }
  result.totalTwoMarketYi = result.shAmtYi != null && result.szAmtYi != null ? round2(result.shAmtYi + result.szAmtYi) : null;
  result.turnoverBasis = TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B;
  for (const { amount } of MARKETS) {
    if (result[amount] != null) result[amount] = round2(result[amount]);
  }
  return result;
}

function selectPacketBreadth(live, packet, date) {
  const saved = packet?.marketSummary?.breadth;
  if (live.ok || packet?.actualTradeDate !== date || (saved?.asOfDate && saved.asOfDate !== date) || !hasCompleteBreadth(saved)) return live;
  // 旧版即使漏掉一个市场也可能标为成功，只有各市场原始计数能验证三地覆盖。
  const counts = MARKETS.map(({ id, code }) => {
    const row = saved.rawByCode?.[code];
    if (!row || row.f12 !== code || (row.f13 != null && String(row.f13) + '.' + code !== id)) return null;
    if (row.f124 != null && sourceDate(row.f124) !== date) return null;
    return countsOf(row);
  });
  if (counts.some((c) => !c) || ![saved.up, saved.down, saved.flat].every((n, i) => n === counts.reduce((sum, c) => sum + c[i], 0))) return live;
  const result = { ...saved, asOfDate: date, fromArchive: true, archiveFetchedAt: saved.archiveFetchedAt || packet.fetchedAt,
    turnoverBasis: saved.turnoverBasis || live.turnoverBasis || TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B,
    amountSources: { ...saved.amountSources, ...live.amountSources }, error: null };
  for (const { amount } of MARKETS) result[amount] = live[amount] ?? saved[amount] ?? null;
  if (live.totalTwoMarketYi != null) result.totalTwoMarketYi = live.totalTwoMarketYi;
  else if (live.shAmtYi != null || live.szAmtYi != null) {
    result.totalTwoMarketYi = result.shAmtYi != null && result.szAmtYi != null ? round2(result.shAmtYi + result.szAmtYi) : null;
  }
  return result;
}

module.exports = {
  TURNOVER_BASIS_EXCHANGE_INDEX_INCL_B,
  readMarketBreadth,
  selectPacketBreadth,
  hasCompleteBreadth,
};
