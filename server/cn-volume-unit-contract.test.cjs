'use strict';

/**
 * Phase 0.1 (P0-1a) — Absolute CN Volume Unit Contract Unit & Integration Tests
 *
 * Verifies the verified absolute anchor sample (12,300 shares = 123 lots) across
 * 688981.SH (STAR), 689009.SH (STAR CDR), 600519.SH (MAIN), and 000001.SH (INDEX)
 * through ALL 6 Node volume entry points (#3-#8 in Blueprint §三 契约 1):
 *   #3: market-fetcher.cjs (fetchDailyKlines + fetchKlinesByTimeframe + normalizeCnSymbolStrict)
 *   #4: market-fetcher.cjs (fetchIntradaySeries — Tencent & Eastmoney)
 *   #5: watchlist-service.cjs (fetchTencentIntradayCNHK — live-calibrated cumVol & VWAP)
 *   #6: watchlist-service.cjs (fetchMultiTimeframeKlines day/week/month — Tencent & Eastmoney)
 *   #7: watchlist-service.cjs (fetchMultiTimeframeKlines minute — Tencent mkline & Sina CN_MarketData)
 *   #8: data-source-router.cjs (routeCnKlines — Tushare daily & Custom REST daily)
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-vol-contract-test-'));
process.env.SRW_STATE_DIR = path.join(tmpRoot, 'state');
process.env.SRW_EGRESS_LOCK_DIR = path.join(tmpRoot, 'locks');
process.env.SRW_EASTMONEY_MIN_INTERVAL_MS = '0';
process.env.SRW_EASTMONEY_JITTER_MS = '0';

const contract = require('./cn-volume-unit-contract.cjs');
const marketFetcher = require('./market-fetcher.cjs');
const watchlistService = require('./watchlist-service.cjs');
const router = require('./data-source-router.cjs');
const { saveDataSourceConfig } = require('./data-source-config.cjs');

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// Verified absolute sample anchor: 12,300 shares === 123 lots
const RAW_SHARES = 12300;
const EXPECTED_LOTS = 123;
const SAMPLE_PRICE = 31.08;
const EXPECTED_AMOUNT_YUAN = Number((RAW_SHARES * SAMPLE_PRICE).toFixed(2)); // 382284
const EXPECTED_AMOUNT_WAN = Number((EXPECTED_AMOUNT_YUAN / 10000).toFixed(4)); // 38.2284
const EXPECTED_AMOUNT_QIAN = Number((EXPECTED_AMOUNT_YUAN / 1000).toFixed(3)); // 382.284

test('normalizeCnSymbolStrict, isCnStarSymbol, and inferCnBoardType cover 688*, 689*, 000001.SH vs .SZ, HK, US', () => {
  // STAR 688* and 689* in every input form
  for (const raw of ['688981', '688981.SH', 'sh688981', 'SH688981', '1.688981']) {
    const p = contract.normalizeCnSymbolStrict(raw);
    assert.equal(p.market, 'CN');
    assert.equal(p.exchange, 'SH');
    assert.equal(p.code, '688981');
    assert.equal(p.canonical, '688981.SH');
    assert.equal(p.tencent, 'sh688981');
    assert.equal(p.secid, '1.688981');
    assert.equal(p.board, 'STAR');
    assert.equal(p.isStar, true);
    assert.equal(contract.isCnStarSymbol(raw), true);
    assert.equal(contract.inferCnBoardType(raw), 'STAR');
  }

  for (const raw of ['689009', '689009.SH', 'sh689009', 'SH689009', '1.689009']) {
    const p = contract.normalizeCnSymbolStrict(raw);
    assert.equal(p.market, 'CN');
    assert.equal(p.exchange, 'SH');
    assert.equal(p.code, '689009');
    assert.equal(p.canonical, '689009.SH');
    assert.equal(p.board, 'STAR');
    assert.equal(p.isStar, true);
    assert.equal(contract.isCnStarSymbol(raw), true);
    assert.equal(contract.inferCnBoardType(raw), 'STAR');
  }

  // Must NEVER trust stale caller board='MAIN' for 689009.SH
  const forced = contract.normalizeVolume({
    symbol: '689009.SH',
    board: 'MAIN',
    provider: 'tencent',
    endpoint: 'fqkline',
    freq: 'day',
    rawVolume: RAW_SHARES,
    targetUnit: 'lot',
    amount: EXPECTED_AMOUNT_YUAN,
    close: SAMPLE_PRICE,
  });
  assert.equal(forced.board, 'STAR');
  assert.equal(forced.rawUnit, 'share');
  assert.equal(forced.volumeUnit, 'lot');
  assert.equal(forced.divisorApplied, 100);
  assert.equal(forced.volume, EXPECTED_LOTS);

  // Explicit 000001.SH (SSE Index) vs 000001.SZ (Ping An Bank)
  const shIdx = contract.normalizeCnSymbolStrict('000001.SH');
  assert.equal(shIdx.exchange, 'SH');
  assert.equal(shIdx.secid, '1.000001');
  assert.equal(shIdx.tencent, 'sh000001');
  assert.equal(shIdx.board, 'INDEX');
  assert.equal(shIdx.isStar, false);
  assert.equal(marketFetcher.codeToSecid('000001.SH'), '1.000001');
  assert.equal(marketFetcher.toTencentSymbol('000001.SH'), 'sh000001');

  const szBank = contract.normalizeCnSymbolStrict('000001.SZ');
  assert.equal(szBank.exchange, 'SZ');
  assert.equal(szBank.secid, '0.000001');
  assert.equal(szBank.tencent, 'sz000001');
  assert.equal(szBank.board, 'MAIN');
  assert.equal(szBank.isStar, false);

  // STAR 50 index (000688.SH) is INDEX, NOT STAR stock
  assert.equal(contract.inferCnBoardType('000688.SH'), 'INDEX');
  assert.equal(contract.isCnStarSymbol('000688.SH'), false);

  // MAIN / CHINEXT / BSE / HK / US
  assert.equal(contract.inferCnBoardType('600519.SH'), 'MAIN');
  assert.equal(contract.inferCnBoardType('300750.SZ'), 'CHINEXT');
  assert.equal(contract.inferCnBoardType('920002.BJ'), 'BSE');
  assert.equal(contract.inferCnBoardType('832566.BJ'), 'BSE');
  assert.equal(contract.normalizeCnSymbolStrict('00700.HK').market, 'HK');
  assert.equal(contract.normalizeCnSymbolStrict('NVDA.US').market, 'US');
  assert.equal(contract.isCnStarSymbol('00700.HK'), false);
  assert.equal(contract.isCnStarSymbol('NVDA'), false);
});

test('Entry #3: market-fetcher fetchDailyKlines & fetchKlinesByTimeframe normalize Tencent/Sina/Eastmoney to exact 123 lots', async () => {
  const cases = [
    { symbol: '688981.SH', tcSym: 'sh688981', tcRawVol: String(RAW_SHARES) },
    { symbol: '689009.SH', tcSym: 'sh689009', tcRawVol: String(RAW_SHARES) },
    { symbol: '600519.SH', tcSym: 'sh600519', tcRawVol: String(EXPECTED_LOTS) },
    { symbol: '000001.SH', tcSym: 'sh000001', tcRawVol: String(EXPECTED_LOTS) },
  ];

  for (const c of cases) {
    // 3a) Tencent daily (newfqkline)
    const dayRes = await marketFetcher.fetchDailyKlines(c.symbol, 2, {
      fetcher: async (url) => {
        if (url.includes('newfqkline')) {
          return {
            data: {
              [c.tcSym]: {
                qfqday: [
                  ['2026-12-02', '30.80', String(SAMPLE_PRICE), '31.30', '30.60', c.tcRawVol, {}, '1.20', String(EXPECTED_AMOUNT_WAN)],
                ],
              },
            },
          };
        }
        throw new Error('skip');
      },
    });
    assert.equal(dayRes.volumeUnit, 'lot');
    assert.equal(dayRes.klines.length, 1);
    assert.equal(dayRes.klines[0].volume, EXPECTED_LOTS, `${c.symbol} Tencent daily must output 123 lots`);
    assert.equal(dayRes.klines[0].volumeUnit, 'lot');
    assert.equal(dayRes.klines[0].amountWan, EXPECTED_AMOUNT_WAN);

    // 3b) Tencent week (fqkline multi-period)
    const weekRes = await marketFetcher.fetchKlinesByTimeframe(c.symbol, 'week', 2, {
      fetcher: async (url) => {
        if (url.includes('newfqkline')) {
          return {
            data: {
              [c.tcSym]: {
                qfqweek: [
                  ['2026-12-02', '30.80', String(SAMPLE_PRICE), '31.30', '30.60', c.tcRawVol, {}, '1.20', String(EXPECTED_AMOUNT_WAN)],
                ],
              },
            },
          };
        }
        throw new Error('skip');
      },
    });
    assert.equal(weekRes.volumeUnit, 'lot');
    assert.equal(weekRes.klines[0].volume, EXPECTED_LOTS, `${c.symbol} Tencent week must output 123 lots`);
    assert.equal(weekRes.klines[0].volumeUnit, 'lot');

    // 3c) Tencent minute (mkline)
    const tcMinRes = await marketFetcher.fetchKlinesByTimeframe(c.symbol, '15m', 2, {
      fetcher: async (url) => {
        if (url.includes('mkline')) {
          return {
            data: {
              [c.tcSym]: {
                m15: [
                  ['202612021500', '30.90', String(SAMPLE_PRICE), '31.20', '30.80', c.tcRawVol, {}, '1.0'],
                ],
              },
            },
          };
        }
        throw new Error('skip');
      },
    });
    assert.equal(tcMinRes.volumeUnit, 'lot');
    assert.equal(tcMinRes.klines[0].volume, EXPECTED_LOTS, `${c.symbol} Tencent mkline must output 123 lots`);
    assert.equal(tcMinRes.klines[0].volumeUnit, 'lot');

    // 3d) Sina minute (CN_MarketData — always raw shares for all CN symbols!)
    const sinaMinRes = await marketFetcher.fetchKlinesByTimeframe(c.symbol, '15m', 2, {
      fetcher: async (url) => {
        if (url.includes('money.finance.sina.com.cn')) {
          return [
            { day: '2026-12-02 15:00:00', open: '30.90', high: '31.20', low: '30.80', close: String(SAMPLE_PRICE), volume: String(RAW_SHARES) },
          ];
        }
        throw new Error('skip tencent');
      },
    });
    assert.equal(sinaMinRes.volumeUnit, 'lot');
    assert.equal(sinaMinRes.klines[0].volume, EXPECTED_LOTS, `${c.symbol} Sina minute must convert 12,300 shares -> 123 lots`);
    assert.equal(sinaMinRes.klines[0].volumeUnit, 'lot');

    // 3e) Eastmoney push2his daily fallback (always raw lots for all CN symbols)
    const emDayRes = await marketFetcher.fetchDailyKlines(c.symbol, 2, {
      fetcher: async (url) => {
        if (url.includes('push2his.eastmoney.com')) {
          return {
            data: {
              klines: [
                `2026-12-02,30.80,${SAMPLE_PRICE},31.30,30.60,${EXPECTED_LOTS},${EXPECTED_AMOUNT_YUAN},2.2,1.0,0.3,1.2`,
              ],
            },
          };
        }
        throw new Error('skip tencent');
      },
    });
    assert.equal(emDayRes.volumeUnit, 'lot');
    assert.equal(emDayRes.klines[0].volume, EXPECTED_LOTS, `${c.symbol} Eastmoney daily must output 123 lots`);
    assert.equal(emDayRes.klines[0].volumeUnit, 'lot');
    assert.equal(Number(emDayRes.klines[0].amountWan.toFixed(4)), EXPECTED_AMOUNT_WAN);
  }
});

test('Entry #4: market-fetcher fetchIntradaySeries normalizes Tencent minute/query & Eastmoney trends2 to 123 lots with aligned VWAP', async () => {
  const cases = [
    { secid: '1.688981', tcSym: 'sh688981', tcCumVol: RAW_SHARES },
    { secid: '1.689009', tcSym: 'sh689009', tcCumVol: RAW_SHARES },
    { secid: '1.600519', tcSym: 'sh600519', tcCumVol: EXPECTED_LOTS },
    { secid: '1.000001', tcSym: 'sh000001', tcCumVol: EXPECTED_LOTS },
  ];

  for (const c of cases) {
    // Tencent minute/query fallback
    const tcIntra = await marketFetcher.fetchIntradaySeries(c.secid, c.tcSym, {
      fetcher: async (url) => {
        if (url.includes('minute/query')) {
          return {
            data: {
              [c.tcSym]: {
                qt: { [c.tcSym]: ['', 'TEST', '', String(SAMPLE_PRICE), '30.50'] },
                data: {
                  date: '20261202',
                  data: [
                    `0930 ${SAMPLE_PRICE} ${c.tcCumVol} ${EXPECTED_AMOUNT_YUAN}`,
                  ],
                },
              },
            },
          };
        }
        throw new Error('skip eastmoney');
      },
    });
    assert.equal(tcIntra.volumeUnit, 'lot');
    assert.equal(tcIntra.bars.length, 1);
    assert.equal(tcIntra.bars[0].volume, EXPECTED_LOTS, `${c.tcSym} fetchIntradaySeries Tencent must output 123 lots`);
    assert.equal(tcIntra.bars[0].volumeUnit, 'lot');
    assert.equal(tcIntra.bars[0].amount, EXPECTED_AMOUNT_YUAN);
    assert.equal(tcIntra.bars[0].avg, SAMPLE_PRICE, `${c.tcSym} VWAP must equal exact price (not 100x off)`);

    // Eastmoney trends2
    const emIntra = await marketFetcher.fetchIntradaySeries(c.secid, c.tcSym, {
      fetcher: async (url) => {
        if (url.includes('trends2/get')) {
          return {
            data: {
              name: 'TEST',
              preClose: 30.50,
              trends: [
                `2026-12-02 09:30,${SAMPLE_PRICE},${SAMPLE_PRICE},${SAMPLE_PRICE},${SAMPLE_PRICE},${EXPECTED_LOTS},${EXPECTED_AMOUNT_YUAN},${SAMPLE_PRICE}`,
              ],
            },
          };
        }
        throw new Error('unexpected');
      },
    });
    assert.equal(emIntra.volumeUnit, 'lot');
    assert.equal(emIntra.bars[0].volume, EXPECTED_LOTS);
    assert.equal(emIntra.bars[0].volumeUnit, 'lot');
    assert.equal(emIntra.bars[0].amount, EXPECTED_AMOUNT_YUAN);
  }
});

test('Entry #5, #6, #7: watchlist-service intraday, day/week/month, and minute K-lines all output 123 lots with volumeUnit=lot', async () => {
  const origFetch = global.fetch;
  const cases = [
    { secid: '1.688981', tcSym: 'sh688981', tcRawVol: RAW_SHARES },
    { secid: '1.689009', tcSym: 'sh689009', tcRawVol: RAW_SHARES },
    { secid: '1.600519', tcSym: 'sh600519', tcRawVol: EXPECTED_LOTS },
    { secid: '1.000001', tcSym: 'sh000001', tcRawVol: EXPECTED_LOTS },
  ];

  try {
    for (const c of cases) {
      // Entry #5: fetchTencentIntradayCNHK
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('minute/query')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                [c.tcSym]: {
                  qt: { [c.tcSym]: ['', 'TEST', '', String(SAMPLE_PRICE), '30.50'] },
                  data: {
                    date: '20261202',
                    data: [
                      `0930 ${SAMPLE_PRICE} ${c.tcRawVol} ${EXPECTED_AMOUNT_YUAN}`,
                      `0931 ${SAMPLE_PRICE} ${c.tcRawVol * 2} ${EXPECTED_AMOUNT_YUAN * 2}`,
                    ],
                  },
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      };
      const intra = await watchlistService.fetchTencentIntradayCNHK(c.secid, 'CN', 76);
      assert.equal(intra.available, true);
      assert.equal(intra.volumeUnit, 'lot');
      assert.equal(intra.points[0].v, EXPECTED_LOTS, `${c.secid} watchlist intraday bar 0 must be 123 lots`);
      assert.equal(intra.points[1].v, EXPECTED_LOTS, `${c.secid} watchlist intraday bar 1 must be 123 lots`);
      assert.equal(intra.points[0].volumeUnit, 'lot');
      assert.equal(intra.points[0].a, SAMPLE_PRICE, `${c.secid} watchlist intraday VWAP must match 31.08`);

      // Entry #6: daily K-line (Tencent newfqkline)
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('newfqkline')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                [c.tcSym]: {
                  qfqday: [
                    ['2026-12-01', '30.00', '30.50', '30.80', '29.90', String(c.tcRawVol), {}, '1.0', String(EXPECTED_AMOUNT_WAN)],
                    ['2026-12-02', '30.60', String(SAMPLE_PRICE), '31.30', '30.50', String(c.tcRawVol), {}, '1.2', String(EXPECTED_AMOUNT_WAN)],
                  ],
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      };
      const dayBars = await watchlistService.fetchMultiTimeframeKlines(c.secid, 'CN', 'day', 10);
      assert.equal(dayBars.length, 2);
      assert.equal(dayBars[1].vol, EXPECTED_LOTS, `${c.secid} watchlist daily Tencent must be 123 lots`);
      assert.equal(dayBars[1].volumeUnit, 'lot');
      assert.equal(dayBars[1].amt, EXPECTED_AMOUNT_YUAN);

      // Entry #6b: daily K-line Eastmoney fallback
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('push2his.eastmoney.com')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                klines: [
                  `2026-12-01,30.00,30.50,30.80,29.90,${EXPECTED_LOTS},${EXPECTED_AMOUNT_YUAN},2.9,1.0,0.3,1.0`,
                  `2026-12-02,30.60,${SAMPLE_PRICE},31.30,30.50,${EXPECTED_LOTS},${EXPECTED_AMOUNT_YUAN},2.6,1.9,0.58,1.2`,
                ],
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      };
      const emDayBars = await watchlistService.fetchMultiTimeframeKlines(c.secid, 'CN', 'day', 10);
      assert.equal(emDayBars.length, 2);
      assert.equal(emDayBars[1].vol, EXPECTED_LOTS, `${c.secid} watchlist daily Eastmoney must be 123 lots`);
      assert.equal(emDayBars[1].volumeUnit, 'lot');
      assert.equal(emDayBars[1].amt, EXPECTED_AMOUNT_YUAN);

      // Entry #7a: minute K-line (Tencent mkline)
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('mkline')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                [c.tcSym]: {
                  m15: [
                    ['202612021445', '30.90', '31.00', '31.05', '30.85', String(c.tcRawVol), {}, '1.0'],
                    ['202612021500', '31.00', String(SAMPLE_PRICE), '31.20', '30.95', String(c.tcRawVol), {}, '1.0'],
                  ],
                },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      };
      const tcMinBars = await watchlistService.fetchMultiTimeframeKlines(c.secid, 'CN', '15m', 10);
      assert.equal(tcMinBars.length, 2);
      assert.equal(tcMinBars[1].vol, EXPECTED_LOTS, `${c.secid} watchlist minute Tencent must be 123 lots`);
      assert.equal(tcMinBars[1].volumeUnit, 'lot');

      // Entry #7b: minute K-line (Sina CN_MarketData fallback — raw shares!)
      global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('money.finance.sina.com.cn')) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              { day: '2026-12-02 14:45:00', open: '30.90', high: '31.05', low: '30.85', close: '31.00', volume: String(RAW_SHARES) },
              { day: '2026-12-02 15:00:00', open: '31.00', high: '31.20', low: '30.95', close: String(SAMPLE_PRICE), volume: String(RAW_SHARES) },
            ],
          };
        }
        return { ok: false, status: 404 };
      };
      const sinaMinBars = await watchlistService.fetchMultiTimeframeKlines(c.secid, 'CN', '15m', 10);
      assert.equal(sinaMinBars.length, 2);
      assert.equal(sinaMinBars[1].vol, EXPECTED_LOTS, `${c.secid} watchlist minute Sina must convert 12,300 shares -> 123 lots`);
      assert.equal(sinaMinBars[1].volumeUnit, 'lot');
    }
  } finally {
    global.fetch = origFetch;
  }
});

test('Entry #8: data-source-router Tushare daily & custom REST daily output exact 123 lots with aligned amount', async () => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/tushare') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            fields: ['trade_date', 'open', 'high', 'low', 'close', 'pre_close', 'change', 'pct_chg', 'vol', 'amount'],
            items: [
              ['20261202', 30.8, 31.3, 30.6, SAMPLE_PRICE, 30.5, 0.58, 1.9, EXPECTED_LOTS, EXPECTED_AMOUNT_QIAN],
            ],
          },
        })
      );
      return;
    }
    if (u.pathname === '/custom-shares') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          volumeUnit: 'share',
          klines: [
            { date: '2026-12-02', open: 30.8, high: 31.3, low: 30.6, close: SAMPLE_PRICE, volume: RAW_SHARES, amount: EXPECTED_AMOUNT_YUAN },
            { date: '2026-12-03', open: 31.0, high: 31.5, low: 30.9, close: 31.2, volume: null, amount: null },
          ],
        })
      );
      return;
    }
    if (u.pathname === '/custom-auto-amount') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          klines: [
            // No volumeUnit field, but amount / (volume * close) === 1.0 => raw shares -> normalized to 123 lots!
            { date: '2026-12-02', open: 30.8, high: 31.3, low: 30.6, close: SAMPLE_PRICE, volume: RAW_SHARES, amount: EXPECTED_AMOUNT_YUAN },
          ],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    // 8a) Tushare Pro daily across 688981.SH, 689009.SH, 600519.SH, 000001.SH
    saveDataSourceConfig({
      cn_quotes: {
        mode: 'custom',
        preset: 'tushare_pro',
        baseUrl: `${baseUrl}/tushare`,
        apiKey: 'TEST_TS_TOKEN',
        klinePath: '',
        wsUrl: '',
        fallbackOnError: false,
      },
    });
    for (const secid of ['1.688981', '1.689009', '1.600519', '1.000001']) {
      const tsBars = await router.routeCnKlines(secid, 'day', async () => {
        throw new Error('must not fallback');
      });
      assert.equal(tsBars.length, 1);
      assert.equal(tsBars[0].vol, EXPECTED_LOTS, `${secid} Tushare daily must keep 123 lots (no erroneous *100!)`);
      assert.equal(tsBars[0].volumeUnit, 'lot');
      assert.equal(tsBars[0].amt, EXPECTED_AMOUNT_YUAN);
    }

    // 8b) Custom REST daily with explicit volumeUnit: 'share'
    saveDataSourceConfig({
      cn_quotes: {
        mode: 'custom',
        preset: 'custom_gateway',
        baseUrl,
        klinePath: '/custom-shares?secid={secid}',
        apiKey: '',
        wsUrl: '',
        fallbackOnError: false,
      },
    });
    const customShareBars = await router.routeCnKlines('1.689009', 'day', async () => []);
    assert.equal(customShareBars[0].vol, EXPECTED_LOTS);
    assert.equal(customShareBars[0].volumeUnit, 'lot');
    assert.equal(customShareBars[0].amt, EXPECTED_AMOUNT_YUAN);
    assert.equal(customShareBars[1].vol, null, 'missing vol must remain null');

    // 8c) Custom REST daily with amount/close calibration (no explicit volumeUnit)
    saveDataSourceConfig({
      cn_quotes: {
        mode: 'custom',
        preset: 'custom_gateway',
        baseUrl,
        klinePath: '/custom-auto-amount?secid={secid}',
        apiKey: '',
        wsUrl: '',
        fallbackOnError: false,
      },
    });
    const customAutoBars = await router.routeCnKlines('1.689009', 'day', async () => []);
    assert.equal(customAutoBars[0].vol, EXPECTED_LOTS);
    assert.equal(customAutoBars[0].volumeUnit, 'lot');
    assert.equal(customAutoBars[0].amt, EXPECTED_AMOUNT_YUAN);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('US and HK monthly volumes are already reported in shares', () => {
  for (const secid of ['105.AAPL', '116.00700']) {
    const normalized = contract.normalizeVolume({
      symbol: secid, provider: 'tencent', endpoint: 'fqkline', freq: 'month', rawVolume: 150, targetUnit: 'share',
    });
    assert.equal(normalized.volume, 150, secid);
    assert.equal(normalized.volumeUnit, 'share');
  }
});
