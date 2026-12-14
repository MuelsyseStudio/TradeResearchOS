'use strict';

const { fetchCnBatchQuotes } = require('./market-fetcher.cjs');
const { LruTtlCache } = require('./lru-cache.cjs');
const { verifyAndNormalizeCapYi } = require('./cn-market-cap-contract.cjs');

const directoryBase = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.';
const directoryCache = new LruTtlCache({maxEntries: 150});

async function directoryRequest(method, params, signal) {
  signal?.throwIfAborted();
  const url = directoryBase + method + '?' + new URLSearchParams(params);
  const cached = directoryCache.get(url, 5 * 60000);
  if (cached !== null) return cached;
  const deadline = AbortSignal.timeout(6000);
  const response = await fetch(url, {signal: signal ? AbortSignal.any([signal, deadline]) : deadline});
  if (!response.ok) throw new Error('沪深名录 HTTP ' + response.status);
  const result = await response.json();
  directoryCache.set(url, result);
  return result;
}

function shanghaiTime(now) {
  return new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 19).replace(/[-T:]/g, '');
}

function usableQuoteTime(stamp, now) {
  if (!/^\d{14}$/.test(stamp) || stamp.slice(0, 8) !== now.slice(0, 8) || stamp > now) return false;
  const minutes = time => Number(time.slice(8, 10)) * 60 + Number(time.slice(10, 12));
  const current = minutes(now);
  const reference = current < 13 * 60 ? Math.min(current, 11 * 60 + 30) : Math.min(current, 15 * 60);
  return minutes(stamp) >= reference - 20;
}

function formatQuoteTime(stamp) {
  return stamp.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3 $4:$5:$6');
}

async function fetchResearchCnSnapshot({maxPages, fid, signal, universeMembers}, deps = {}) {
  const directory = deps.directory || directoryRequest;
  const fetchQuotes = deps.quotes || fetchCnBatchQuotes;
  const exchanges = ['sh', 'sz'];
  const counts = await Promise.all(exchanges.map(async exchange => {
    const raw = await directory('getHQNodeStockCount', {node: exchange + '_a'}, signal);
    const count = Number(raw);
    if (!Number.isSafeInteger(count) || count <= 0 || count > 20000) throw new Error('沪深 A 股名录未返回有效的总数');
    return count;
  }));
  const providerTotal = counts.reduce((total, n) => total + n, 0);
  // The screener's public page budget is 500 listings per page. Sina serves at most 100.
  const tasks = [];
  for (let page = 1; page <= Math.ceil(Math.max(...counts) / 100); page++) {
    exchanges.forEach((exchange, i) => {
      if ((page - 1) * 100 < counts[i] && tasks.length < maxPages * 5) tasks.push({exchange, page});
    });
  }
  const symbols = new Set();
  let pageIndex = 0;
  let pagesFetched = 0;
  const failedPages = [];
  const workers = Array.from({length: Math.min(3, tasks.length)}, async () => {
    while (pageIndex < tasks.length) {
      signal?.throwIfAborted();
      const index = pageIndex++;
      const {exchange, page} = tasks[index];
      try {
        const list = await directory('getHQNodeData', {node: exchange + '_a', page, num: 100, sort: 'symbol', asc: 1}, signal);
        if (!Array.isArray(list) || !list.length) throw new Error('名录页为空');
        for (const entry of list) {
          const symbol = String(entry.symbol || '');
          if (symbol.startsWith(exchange) && /^(sh6|sz[03])\d{5}$/.test(symbol)) symbols.add(symbol);
        }
        pagesFetched++;
      } catch (err) {
        signal?.throwIfAborted();
        failedPages.push({page: index + 1, status: null, error: exchange.toUpperCase() + ' 名录第 ' + page + ' 页：' + err.message});
      }
    }
  });
  await Promise.all(workers);
  const requested = [...symbols].filter(s => !universeMembers || universeMembers.has(s.slice(2) + '.' + s.slice(0, 2).toUpperCase()));
  const quotes = await fetchQuotes(requested, {batchSize: 70, concurrency: 3, timeoutMs: 6500, signal});
  const now = shanghaiTime(deps.now || new Date());
  const rows = [];
  let oldest = '', latest = '', lastReported = '';
  for (const q of quotes.values()) {
    if (q.quoteTime > lastReported) lastReported = q.quoteTime;
    if (q.suspended || !q.price || !usableQuoteTime(q.quoteTime, now)) continue;
    if (!oldest || oldest > q.quoteTime) oldest = q.quoteTime;
    if (q.quoteTime > latest) latest = q.quoteTime;
    rows.push({
      f2: q.price, f3: q.pct, f6: q.amountYuan, f8: q.turnoverPct, f10: q.volumeRatio,
      f12: q.code, f13: q.tencentSymbol.startsWith('sh') ? 1 : 0, f14: q.name,
      f20: q.totalCapYi == null ? null : q.totalCapYi * 1e8,
    });
  }
  if (!rows.length) throw new Error(lastReported ? '备用源缺少符合时效要求的可交易报价，最近返回 ' + formatQuoteTime(lastReported) : '备用源未取得当前股票范围的有效报价');
  const { rows: verifiedRows, capUnitAudit } = verifyAndNormalizeCapYi(rows, 'sina-directory/tencent-quotes', {
    writeEmYuanFields: true,
    missingEmToken: null,
    sourceHint: 'eastmoney_yuan',
  });
  verifiedRows.sort((a, b) => (b[fid] ?? -Infinity) - (a[fid] ?? -Infinity) || a.f12.localeCompare(b.f12));
  const total = universeMembers?.size ?? providerTotal;
  const sourceNote = '沪深普通 A 股；新浪交易所名录、腾讯批量行情。有效报价 ' + verifiedRows.length + ' / ' + total +
    ' 只，报价时间 ' + formatQuoteTime(oldest) + ' 至 ' + formatQuoteTime(latest) + '（北京时间）。' +
    (symbols.size < providerTotal ? '名录按代码分页，本次未覆盖全部股票。' : '停牌、过期及缺失报价不参与筛选。');
  return {rows: verifiedRows, pagesFetched, failedPages, providerTotal: total, truncated: verifiedRows.length < total,
    quoteProvider: 'sina-directory/tencent-quotes', sourceNote, quoteAsOfDate: formatQuoteTime(latest).slice(0, 10),
    capUnitAudit};
}

module.exports = { fetchResearchCnSnapshot };
