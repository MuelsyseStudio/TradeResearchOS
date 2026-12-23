'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  INDEX_CATALOG,
  computeIndexTemperatureAdaptive,
  getMarketTempOverview,
  getMarketTempSummary,
  buildDisplayReading,
} = require('./market-temperature-engine.cjs');
const { spawnSync } = require('node:child_process');

function makeBars(count, startDateIso = '2025-11-03') {
  const out = [];
  const start = Date.parse(`${startDateIso}T00:00:00Z`);
  let d = new Date(start);
  let close = 3800;
  while (out.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      close = Number((close * (1 + ((out.length % 7) - 3) * 0.002)).toFixed(2));
      out.push({
        date: d.toISOString().slice(0, 10),
        open: close * 0.998,
        high: close * 1.005,
        low: close * 0.995,
        close,
        vol: 1000000,
        amt: close * 1000000,
      });
    }
    d = new Date(d.getTime() + 86400_000);
  }
  return out;
}

test('P2-A: partial_breadth restores B when F lacks flow coverage while preserving cutoff guard & strict 3F gate', async () => {
  const def = INDEX_CATALOG.CN.find((x) => x.id === 'zz1000');
  const bars = makeBars(300, '2025-10-01');
  const lastDate = bars[bars.length - 1].date;
  const prevDate = bars[bars.length - 2].date;
  const preCutoffDate = '2026-11-18';

  const res = await computeIndexTemperatureAdaptive(def, bars, {
    force: true,
    historicalCutoffDate: '2026-11-20',
    breadthProvider: async () => ({
      ok: true,
      poolId: 'zz1000',
      basis: 'current_roster_breadth',
      coveredCount: 980,
      expectedCount: 1000,
      coverageRatio: 0.98,
      series: [
        { date: prevDate, b: 42.0, f: 54.0, coverageRatio: 0.96, flowCoverageRatio: 0.98, nBreadth: 960, nFlow: 980 },
      ],
      partialSeries: [
        { date: preCutoffDate, b: 77.0, f: null, coverageRatio: 0.95, flowCoverageRatio: 0.5, nBreadth: 950, nFlow: 500, partialFactor: 'breadth_only' },
        { date: lastDate, b: 60.0, f: null, coverageRatio: 0.95, flowCoverageRatio: 0.72, nBreadth: 950, nFlow: 720, partialFactor: 'breadth_only' },
      ],
    }),
  });

  const lastRow = res.annotated.at(-1);
  assert.equal(lastRow.basis, 'partial_breadth');
  assert.equal(lastRow.bScore, 60);
  assert.equal(lastRow.fScore, null);
  const expectedT = Number(((0.45 * lastRow.pScore + 0.35 * 60) / 0.8).toFixed(2));
  assert.ok(Math.abs(lastRow.temperature - expectedT) <= 0.02);
  assert.equal(res.breadthStatus, 'partial');
  assert.equal(res.factorAsOfDate, prevDate, 'factorAsOfDate must stay on last FULL 3-factor date');
  assert.equal(res.lastFullFactor?.date, prevDate);
  assert.equal(res.lastFullFactor?.bScore, 42);
  assert.equal(res.lastFullFactor?.fScore, 54);

  // Pre-cutoff partial row must still be blocked to price_proxy (no survivor-bias backfill)
  const preRow = res.annotated.find((r) => r.date === preCutoffDate);
  if (preRow) {
    assert.equal(preRow.basis, 'price_proxy');
    assert.equal(preRow.bScore, null);
  }
});

test('P2-B: weekly chart (tf=week) causally reuses end-of-week daily B/F without lookahead', async () => {
  const def = INDEX_CATALOG.US.find((x) => x.id === 'spx');
  const daily = makeBars(320, '2025-10-01');
  // Take every 5th trading day as weekly bars
  const weekly = daily.filter((_, idx) => idx % 5 === 4);
  const lastWeek = weekly[weekly.length - 1];
  const prevWeek = weekly[weekly.length - 2];
  // Put daily breadth 1 calendar day BEFORE lastWeek.date (causal within same week)
  const oneDayEarlier = new Date(Date.parse(`${lastWeek.date}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10);
  // Put a future date AFTER lastWeek.date (must NEVER be picked up!)
  const oneDayLater = new Date(Date.parse(`${lastWeek.date}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);

  const res = await computeIndexTemperatureAdaptive(def, weekly, {
    tf: 'week',
    force: true,
    historicalCutoffDate: '2026-01-01',
    breadthProvider: async () => ({
      ok: true,
      poolId: 'sp500',
      basis: 'current_roster_breadth',
      coveredCount: 500,
      expectedCount: 503,
      coverageRatio: 0.994,
      series: [
        { date: prevWeek.date, b: 55.0, f: 48.0, coverageRatio: 0.99, flowCoverageRatio: 0.99 },
        { date: oneDayEarlier, b: 62.5, f: 51.5, coverageRatio: 0.99, flowCoverageRatio: 0.99 },
        { date: oneDayLater, b: 99.0, f: 99.0, coverageRatio: 0.99, flowCoverageRatio: 0.99 },
      ],
    }),
  });

  const lastPt = res.annotated.at(-1);
  assert.equal(lastPt.basis, 'current_roster_breadth');
  assert.equal(lastPt.bScore, 62.5, 'weekly bar must causally pick in-week prior day B and never look ahead');
  assert.equal(lastPt.fScore, 51.5);
});

test('P1-A: explicit timeout status propagates instead of silently looking like insufficient data', async () => {
  const def = INDEX_CATALOG.US.find((x) => x.id === 'ndx');
  const bars = makeBars(280, '2025-11-03');

  const res = await computeIndexTemperatureAdaptive(def, bars, {
    force: true,
    breadthProvider: async () => ({
      ok: false,
      basis: 'insufficient',
      timedOut: true,
      error: 'breadth_timeout',
    }),
  });

  assert.equal(res.breadthStatus, 'timeout');
  assert.match(String(res.breadthError || ''), /超时/);
  const dr = buildDisplayReading({
    latest: res.annotated.at(-1),
    lastFullFactor: res.lastFullFactor,
    intradayFactor: null,
    breadthStatus: res.breadthStatus,
    breadthError: res.breadthError,
  });
  assert.equal(dr.mode, 'price_proxy');
  assert.equal(dr.breadthStatus, 'timeout');
  assert.match(dr.basisLabel, /超时/);
});

test('P0-A: overview & summary expose unified intraday_live and last_confirmed_close displayReading without mixing dates', async () => {
  const bars = makeBars(290, '2025-11-03');
  const lastDate = bars[bars.length - 1].date;
  const prevDate = bars[bars.length - 2].date;

  const mockBreadth = async (poolId) => ({
    ok: true,
    poolId,
    basis: 'current_roster_breadth',
    coveredCount: 300,
    expectedCount: 300,
    coverageRatio: 1,
    series: [
      { date: prevDate, b: 44.5, f: 52.5, coverageRatio: 0.98, flowCoverageRatio: 0.99, nBreadth: 294, nFlow: 297 },
    ],
  });

  // 1) CN overview with live intraday snapshot -> displayReading.mode === 'intraday_live'
  const cnOv = await getMarketTempOverview(
    { market: 'CN', index: 'hs300', deferSector: true, force: true },
    {
      force: true,
      fetchKlinesImpl: async () => bars,
      breadthDistProvider: async () => null,
      volumeTrendProvider: async () => null,
      shortTermContextProvider: async () => null,
      breadthProvider: mockBreadth,
      intradaySnapshot: {
        ok: true,
        day: lastDate,
        phase: 'trading',
        completedAt: `${lastDate}T06:30:00.000Z`,
        pools: {
          hs300: {
            status: 'live',
            p: 51.2,
            b: 46.8,
            f: 49.0,
            t: 49.22,
            asOf: `${lastDate}T06:30:00.000Z`,
            nBreadth: 295,
            members: 300,
            amountCoverage: 0.998,
          },
        },
      },
    }
  );
  const hs = cnOv.indices.find((x) => x.id === 'hs300');
  assert.equal(hs.basis, 'price_proxy', 'strict daily basis remains price_proxy before close ingest');
  assert.equal(hs.closeConfirmed, false);
  assert.equal(hs.displayReading.mode, 'intraday_live');
  assert.equal(hs.displayReading.bScore, 46.8);
  assert.equal(hs.displayReading.fScore, 49.0);
  assert.equal(hs.lastFullFactor.date, prevDate);
  assert.equal(hs.lastFullFactor.bScore, 44.5);

  // 2) US summary without intraday -> displayReading anchors cleanly to last_confirmed_close + keeps livePriceP separate
  const usSum = await getMarketTempSummary(
    { indexCode: 'SPX', force: true, skipPersist: true },
    {
      force: true,
      skipPersist: true,
      fetchKlinesImpl: async () => bars,
      breadthDistProvider: async () => null,
      volumeTrendProvider: async () => null,
      shortTermContextProvider: async () => null,
      stressEvidencesProvider: async () => new Map(),
      breadthProvider: mockBreadth,
    }
  );
  const spx = usSum.indices.find((x) => x.id === 'spx');
  assert.equal(spx.basis, 'price_proxy');
  assert.equal(spx.displayReading.mode, 'last_confirmed_close');
  assert.equal(spx.displayReading.date, prevDate);
  assert.equal(spx.displayReading.bScore, 44.5);
  assert.equal(spx.displayReading.fScore, 52.5);
  assert.equal(spx.displayReading.liveDate, lastDate);
  assert.equal(spx.displayReading.livePriceP, spx.pScore);
});

test('P0-B: global HK/US incremental sync gate resolves latest completed session and deduplicates per day', (t) => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-global-sync-test-'));
  t.after(() => fs.rmSync(tmpState, { recursive: true, force: true }));

  const script = `
    'use strict';
    const assert = require('node:assert/strict');
    const {
      resolveLatestCompletedTradingDay,
      runGlobalMarketConstituentSync,
      GLOBAL_MARKET_SYNC_POOLS,
    } = require(${JSON.stringify(path.resolve(__dirname, 'scheduler-service.cjs'))});

    (async () => {
      const hkAfterClose = resolveLatestCompletedTradingDay('HK', new Date('2026-12-22T17:00:00+08:00'));
      assert.equal(hkAfterClose.allowed, true);
      assert.equal(hkAfterClose.targetDate, '2026-12-22');

      const hkMidday = resolveLatestCompletedTradingDay('HK', new Date('2026-12-22T10:00:00+08:00'));
      assert.equal(hkMidday.allowed, true);
      assert.equal(hkMidday.targetDate, '2026-12-21');

      const syncedCalls = [];
      const res1 = await runGlobalMarketConstituentSync('HK', 'manual', {
        targetDate: '2026-12-22',
        lookbackDays: 10,
        pools: ['hk_hsi', 'hk_hstech'],
        deps: {
          readiness: () => null,
          syncPool: async (poolId, info) => {
            syncedCalls.push({ poolId, start: info.start, end: info.end });
            return { ok: true, summary: { status: 'done' } };
          },
        },
      });
      assert.equal(res1.ok, true);
      assert.equal(syncedCalls.length, 2);
      assert.equal(syncedCalls[0].start, '2026-12-12');
      assert.equal(syncedCalls[0].end, '2026-12-22');

      const res2 = await runGlobalMarketConstituentSync('HK', 'scheduler', {
        targetDate: '2026-12-22',
        deps: {
          readiness: () => null,
          syncPool: async () => {
            throw new Error('should not re-run already synced day');
          },
        },
      });
      assert.equal(res2.results[0].skipped, 'already_synced');
      assert.deepEqual(GLOBAL_MARKET_SYNC_POOLS.HK, ['hk_hsi', 'hk_hstech', 'hk_hscei']);
      assert.deepEqual(GLOBAL_MARKET_SYNC_POOLS.US, ['us_sp500', 'us_ndx100', 'us_dji', 'us_sox', 'us_iwm']);
      console.log('GLOBAL_SYNC_TEST_OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, SRW_STATE_DIR: tmpState, SRW_DATA_DIR: tmpState },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /GLOBAL_SYNC_TEST_OK/);
});
