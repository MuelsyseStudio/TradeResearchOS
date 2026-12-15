'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ANCHOR_REF_SHARES,
  verifyAndNormalizeCapYi,
  normalizeSingleCapYi,
} = require('./cn-market-cap-contract.cjs');
const { fetchCnBatchQuotes } = require('./market-fetcher.cjs');
const { fetchStockAnnouncementsQuick } = require('./stock-researcher.cjs');

test('verifyAndNormalizeCapYi detects yi, wan, and yuan units via anchor share-count back-calculation', () => {
  // Base true caps in 亿元:
  // 600519 @ 1500 => ~18840 亿 (12.56亿股)
  // 601398 @ 6.20 => ~22097 亿 (3564亿股)
  // 000001 @ 11.50 => ~2231.7 亿 (194.06亿股)
  // 300750 @ 250.0 => ~11007.5 亿 (44.03亿股)
  // Non-anchor stocks around 80-200 亿
  const baseRows = [
    { code: '600519', price: 1500, totalCapYi: 18840, floatCapYi: 18840 },
    { code: '601398', price: 6.2, totalCapYi: 22097, floatCapYi: 16716 },
    { code: '000001', price: 11.5, totalCapYi: 2231.7, floatCapYi: 2231.7 },
    { code: '300750', price: 250, totalCapYi: 11007.5, floatCapYi: 9725 },
    { code: '600059', price: 9.23, totalCapYi: 84.14, floatCapYi: 84.14 },
    { code: '002384', price: 32.0, totalCapYi: 545.6, floatCapYi: 450.2 },
  ];

  // 1) Already in yi
  const resYi = verifyAndNormalizeCapYi(baseRows, 'tencent-quotes');
  assert.equal(resYi.capUnitAudit.unitStatus, 'verified_yi');
  assert.equal(resYi.capUnitAudit.scaleApplied, 1);
  assert.equal(resYi.capUnitAudit.anchorMatchCount, 4);
  assert.ok(resYi.capUnitAudit.medianRatio >= 0.95 && resYi.capUnitAudit.medianRatio <= 1.05);
  assert.equal(resYi.rows[0].totalCapYi, 18840);
  assert.equal(resYi.rows[4].totalCapYi, 84.14);

  // 2) Raw in 万元 (1e4x larger)
  const wanRows = baseRows.map((r) => ({
    code: r.code,
    price: r.price,
    rawTotalCap: r.totalCapYi * 1e4,
    rawFloatCap: r.floatCapYi * 1e4,
  }));
  const resWan = verifyAndNormalizeCapYi(wanRows, 'sina-wan-source');
  assert.equal(resWan.capUnitAudit.unitStatus, 'scaled_from_wan');
  assert.equal(resWan.capUnitAudit.scaleApplied, 1e-4);
  assert.equal(resWan.rows[0].totalCapYi, 18840);
  assert.equal(resWan.rows[1].floatCapYi, 16716);

  // 3) Raw in 元 (1e8x larger, EastMoney style f20/f21)
  const yuanRows = baseRows.map((r) => ({
    f12: r.code,
    f13: r.code.startsWith('6') ? 1 : 0,
    f2: r.price,
    f20: Math.round(r.totalCapYi * 1e8),
    f21: Math.round(r.floatCapYi * 1e8),
  }));
  const resYuan = verifyAndNormalizeCapYi(yuanRows, 'eastmoney-clist', { writeEmYuanFields: true });
  assert.equal(resYuan.capUnitAudit.unitStatus, 'scaled_from_yuan');
  assert.equal(resYuan.capUnitAudit.scaleApplied, 1e-8);
  assert.equal(resYuan.rows[0].totalCapYi, 18840);
  assert.equal(resYuan.rows[0].f20, 1884000000000);
  assert.ok(resYuan.capUnitAudit.sampleChecks.length >= 4);
});

test('verifyAndNormalizeCapYi works via A-share median envelope when no anchor stocks are present', () => {
  const nonAnchorsWan = [
    { code: '600059', price: 9.23, rawTotalCap: 84.14 * 1e4, rawFloatCap: 84.14 * 1e4 },
    { code: '002415', price: 30.0, rawTotalCap: 280.0 * 1e4, rawFloatCap: 270.0 * 1e4 },
    { code: '300308', price: 120.0, rawTotalCap: 1340.0 * 1e4, rawFloatCap: 1300.0 * 1e4 },
    { code: '603259', price: 50.0, rawTotalCap: 1450.0 * 1e4, rawFloatCap: 1400.0 * 1e4 },
    { code: '002241', price: 22.0, rawTotalCap: 750.0 * 1e4, rawFloatCap: 680.0 * 1e4 },
    { code: '600111', price: 20.0, rawTotalCap: 720.0 * 1e4, rawFloatCap: 720.0 * 1e4 },
    { code: '000651', price: 42.0, rawTotalCap: 2350.0 * 1e4, rawFloatCap: 2300.0 * 1e4 },
    { code: '600585', price: 25.0, rawTotalCap: 1320.0 * 1e4, rawFloatCap: 1000.0 * 1e4 },
    { code: '002027', price: 6.5, rawTotalCap: 940.0 * 1e4, rawFloatCap: 940.0 * 1e4 },
    { code: '600703', price: 12.0, rawTotalCap: 600.0 * 1e4, rawFloatCap: 600.0 * 1e4 },
  ];
  const res = verifyAndNormalizeCapYi(nonAnchorsWan, 'non-anchor-wan');
  assert.equal(res.capUnitAudit.unitStatus, 'scaled_from_wan');
  assert.equal(res.capUnitAudit.scaleApplied, 1e-4);
  assert.equal(res.capUnitAudit.anchorMatchCount, 0);
  assert.equal(res.rows[0].totalCapYi, 84.14);
});

test('verifyAndNormalizeCapYi fails closed (degraded_unverified + null caps) on 100x corrupted or unverifiable units', () => {
  // 1) Corrupted by 100x (e.g. 百元/千元 unit bug) against anchor 600519
  const corruptedAnchor = [
    { code: '600519', price: 1500, totalCapYi: 188.4, floatCapYi: 188.4 }, // 100x too small!
  ];
  const res1 = verifyAndNormalizeCapYi(corruptedAnchor, 'broken-source');
  assert.equal(res1.capUnitAudit.unitStatus, 'degraded_unverified');
  assert.equal(res1.capUnitAudit.scaleApplied, null);
  assert.equal(res1.rows[0].totalCapYi, null);
  assert.equal(res1.rows[0].floatCapYi, null);

  // 2) Mixed incompatible units in same batch -> fails closed
  const mixedBatch = [
    { code: '600059', price: 9.23, rawTotalCap: 84.14 },
    { code: '002384', price: 32.0, rawTotalCap: 545.6 * 1e8 },
  ];
  const res2 = verifyAndNormalizeCapYi(mixedBatch, 'mixed-corrupted');
  assert.equal(res2.capUnitAudit.unitStatus, 'degraded_unverified');
  assert.equal(res2.rows[0].totalCapYi, null);
  assert.equal(res2.rows[1].totalCapYi, null);

  // 3) Absurd magnitude (1e15 yuan = 1e7 yi > 40000 yi) -> fails closed
  const hugeBatch = [
    { code: '600059', price: 9.23, rawTotalCap: 1e15 },
    { code: '002384', price: 32.0, rawTotalCap: 2e15 },
  ];
  const res3 = verifyAndNormalizeCapYi(hugeBatch, 'huge-corrupted');
  assert.equal(res3.capUnitAudit.unitStatus, 'degraded_unverified');
  assert.equal(res3.rows[0].totalCapYi, null);
});

test('normalizeSingleCapYi handles anchor calibration, sh000001 index distinction, and fail-closed degradation', () => {
  // 600519 in yuan
  const rYuan = normalizeSingleCapYi(18840 * 1e8, 1500, 'sh600519', 'eastmoney');
  assert.equal(rYuan.unitStatus, 'scaled_from_yuan');
  assert.equal(rYuan.capYi, 18840);
  assert.ok(rYuan.anchorRatio >= 0.95 && rYuan.anchorRatio <= 1.05);

  // 000001.SZ (Ping An Bank) in wan
  const rWan = normalizeSingleCapYi(2231.7 * 1e4, 11.5, '000001.SZ', 'wan');
  assert.equal(rWan.unitStatus, 'scaled_from_wan');
  assert.equal(rWan.capYi, 2231.7);

  // sh000001 (SSE Index) must NOT be confused with Ping An Bank
  const rIdx = normalizeSingleCapYi(50000, 3300, 'sh000001', 'tencent');
  assert.equal(rIdx.capYi, null);
  assert.equal(rIdx.unitStatus, 'degraded_unverified');
  assert.equal(rIdx.degradedReason, 'index_has_no_market_cap');

  // Unverifiable 100x off on anchor fails closed
  const rBad = normalizeSingleCapYi(18840 * 100, 1500, '600519', 'unknown');
  assert.equal(rBad.capYi, null);
  assert.equal(rBad.unitStatus, 'degraded_unverified');

  assert.ok(ANCHOR_REF_SHARES['600519'].totalShares > 10e8);
});

test('fetchCnBatchQuotes wires cn-market-cap-contract (auto-calibrates wan -> yi and degrades corrupted caps to null)', async () => {
  const buildQtLine = (sym, code, name, price, floatCap, totalCap) => {
    const arr = new Array(52).fill('');
    arr[1] = name;
    arr[2] = code;
    arr[3] = String(price);
    arr[4] = String(price);
    arr[5] = String(price);
    arr[30] = '20261208150000';
    arr[32] = '0.00';
    arr[33] = String(price);
    arr[34] = String(price);
    arr[37] = '150000';
    arr[38] = '1.20';
    arr[44] = String(floatCap);
    arr[45] = String(totalCap);
    arr[49] = '1.10';
    return `v_${sym}="${arr.join('~')}";`;
  };

  // Upstream accidentally sends 万元 instead of 亿元
  const wanText = [
    buildQtLine('sh600519', '600519', '贵州茅台', 1500, 18840 * 1e4, 18840 * 1e4),
    buildQtLine('sz000001', '000001', '平安银行', 11.5, 2231.7 * 1e4, 2231.7 * 1e4),
  ].join('\n');
  const mapWan = await fetchCnBatchQuotes(['600519', '000001'], {
    fetchTextOverride: async () => wanText,
  });
  assert.equal(mapWan.capUnitAudit.unitStatus, 'scaled_from_wan');
  assert.equal(mapWan.get('600519').totalCapYi, 18840);
  assert.equal(mapWan.get('000001').totalCapYi, 2231.7);

  // Corrupted 100x off -> fail closed to null + degraded_unverified
  const badText = buildQtLine('sh600519', '600519', '贵州茅台', 1500, 188.4, 188.4);
  const mapBad = await fetchCnBatchQuotes(['600519'], {
    fetchTextOverride: async () => badText,
  });
  assert.equal(mapBad.capUnitAudit.unitStatus, 'degraded_unverified');
  assert.equal(mapBad.get('600519').totalCapYi, null);
  assert.equal(mapBad.get('600519').floatCapYi, null);
});

test('fetchStockAnnouncementsQuick extracts normalized Grade-A announcements from EastMoney response', async () => {
  const anns = await fetchStockAnnouncementsQuick('1.600519', 10, {
    fetcher: async (url) => {
      assert.match(url, /stock_list=600519/);
      assert.match(url, /page_size=10/);
      return {
        data: {
          list: [
            {
              notice_date: '2026-12-07 00:00:00',
              title: '贵州茅台关于2026年度业绩预增的公告',
              art_code: 'AN20261207001',
              columns: [{ column_name: '业绩预告' }],
            },
          ],
        },
      };
    },
  });
  assert.equal(anns.length, 1);
  assert.equal(anns[0].date, '2026-12-07');
  assert.equal(anns[0].category, '业绩预告');
  assert.equal(anns[0].grade, 'A');
  assert.match(anns[0].url, /600519\/AN20261207001\.html/);

  // Invalid code returns empty array gracefully
  assert.deepEqual(await fetchStockAnnouncementsQuick('invalid'), []);
});

test('small <5-row BSE micro-cap basket, float-only disambiguation, total>=float cross-check, and row outlier guard', () => {
  // 1) Small 3-row basket containing legitimate <5亿 BSE micro-caps (e.g. 2.2亿 and 3.6亿) must NOT fail the basket to null!
  const bseSmallBasket = [
    { code: '832566', price: 8.8, totalCapYi: 2.2, floatCapYi: 1.4 },
    { code: '920002', price: 12.0, totalCapYi: 3.6, floatCapYi: 2.1 },
    { code: '002384', price: 32.0, totalCapYi: 545.6, floatCapYi: 450.2 },
  ];
  const bseRes = verifyAndNormalizeCapYi(bseSmallBasket, 'tencent-quotes');
  assert.equal(bseRes.capUnitAudit.unitStatus, 'verified_yi');
  assert.equal(bseRes.rows[0].totalCapYi, 2.2);
  assert.equal(bseRes.rows[0].floatCapYi, 1.4);
  assert.equal(bseRes.rows[1].totalCapYi, 3.6);
  assert.equal(bseRes.rows[2].totalCapYi, 545.6);

  // 2) Float-only single-stock unit ambiguity & totalMarketCap >= floatMarketCap cross-check
  // Without price or sourceHint, rawFloatCap = 8500 sits in the true [8000, 9500] non-anchor overlap (could be 8500亿 in yi or 0.85亿 in 万元) -> fail closed!
  const ambigFloatOnly = normalizeSingleCapYi(8500, null, '600123', '', { isFloat: true });
  assert.equal(ambigFloatOnly.unitStatus, 'degraded_unverified');
  assert.equal(ambigFloatOnly.capYi, null);

  // With price = 10.0 and wan sourceHint, 35000 (3.5亿 in 万元 => 0.35亿股) resolves cleanly!
  const hintedWanFloat = normalizeSingleCapYi(35000, 10.0, '600123', 'sina-wan', { isFloat: true });
  assert.equal(hintedWanFloat.unitStatus, 'scaled_from_wan');
  assert.equal(hintedWanFloat.capYi, 3.5);

  // Corrupted totalMarketCap < floatMarketCap (e.g. refTotalCapYi=20, rawFloatCap=100) MUST fail closed!
  const invertedSingle = normalizeSingleCapYi(100, 10.0, '600123', 'tencent-yi', {
    isFloat: true,
    refTotalCapYi: 20,
  });
  assert.equal(invertedSingle.unitStatus, 'degraded_unverified');
  assert.equal(invertedSingle.capYi, null);

  // And in batch mode, a row with totalCapYi < floatCapYi (total=20, float=100) is nulled out on both fields!
  const invertedBatch = verifyAndNormalizeCapYi(
    [
      { code: '600519', price: 1500, totalCapYi: 18840, floatCapYi: 18840 },
      { code: '600123', price: 10.0, totalCapYi: 20, floatCapYi: 100 },
    ],
    'tencent-quotes'
  );
  assert.equal(invertedBatch.rows[1].totalCapYi, null);
  assert.equal(invertedBatch.rows[1].floatCapYi, null);

  // 3) Row outlier guard in verifyAndNormalizeCapYi: an 80000亿 (8 trillion RMB, < old 100000亿 ceiling!) corrupted row with implausible impliedSharesYi is nulled out!
  const basketWithOutlier = [
    { code: '600519', price: 1500, totalCapYi: 18840, floatCapYi: 18840 },
    { code: '000001', price: 11.5, totalCapYi: 2231.7, floatCapYi: 2231.7 },
    { code: '600999', price: 12.0, totalCapYi: 80000, floatCapYi: 80000 }, // 80000亿 @ 12元 => 6666亿股 outlier!
  ];
  const outlierRes = verifyAndNormalizeCapYi(basketWithOutlier, 'tencent-quotes');
  assert.equal(outlierRes.capUnitAudit.unitStatus, 'verified_yi');
  assert.equal(outlierRes.rows[0].totalCapYi, 18840);
  assert.equal(outlierRes.rows[2].totalCapYi, null, '80000亿 corrupted row outlier must be nulled out');
  assert.equal(outlierRes.rows[2].floatCapYi, null);
});
