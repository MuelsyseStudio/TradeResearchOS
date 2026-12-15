'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { withUpstreamTimeout } = require('./upstream-timeout.cjs');
const {
  getMarketTempOverview,
  getMarketTempIndexAnalysis,
  getMarketTempSummary,
  clearMarketTempCaches,
} = require('./market-temperature-engine.cjs');
const { fetchEtfFlowDashboard, clearEtfCaches } = require('./etf-flow-engine.cjs');

test('withUpstreamTimeout rejects with 504 UPSTREAM_TIMEOUT and aborts signal', async () => {
  let receivedSignal = null;
  const started = Date.now();
  await assert.rejects(
    () =>
      withUpstreamTimeout(
        '市场温度总览',
        (signal) => {
          receivedSignal = signal;
          return new Promise(() => {});
        },
        50
      ),
    (err) => {
      assert.equal(err.statusCode, 504);
      assert.equal(err.code, 'UPSTREAM_TIMEOUT');
      assert.equal(err.errorCode, 'UPSTREAM_TIMEOUT');
      return true;
    }
  );
  assert.ok(Date.now() - started < 1000);
  assert.ok(receivedSignal, 'work callback must receive an AbortSignal');
  assert.equal(receivedSignal.aborted, true);
  assert.equal(receivedSignal.reason?.code, 'UPSTREAM_TIMEOUT');
});

test('withUpstreamTimeout resolves with work result when completed before limit', async () => {
  let receivedSignal = null;
  const result = await withUpstreamTimeout(
    '测试上游',
    (signal) => {
      receivedSignal = signal;
      return new Promise((resolve) => setTimeout(() => resolve({ ok: true, value: 42 }), 10));
    },
    300
  );
  assert.deepEqual(result, { ok: true, value: 42 });
  assert.equal(receivedSignal.aborted, false);
});

test('getMarketTempOverview settles quickly with 0 fetches when signal is already aborted', async () => {
  clearMarketTempCaches();
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = () => {
    fetchCount += 1;
    return new Promise(() => {});
  };
  try {
    const started = Date.now();
    const settled = await Promise.allSettled([
      getMarketTempOverview({ market: 'CN' }, { signal: AbortSignal.abort() }),
    ]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `expected <1000ms, got ${elapsed}ms`);
    assert.equal(settled[0].status, 'rejected');
    assert.equal(fetchCount, 0, `expected 0 fetch calls, got ${fetchCount}`);
  } finally {
    globalThis.fetch = origFetch;
    clearMarketTempCaches();
  }
});

test('index-analysis, summary, and etf dashboard stop immediately when signal is pre-aborted', async () => {
  clearMarketTempCaches();
  clearEtfCaches();
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = () => {
    fetchCount += 1;
    return new Promise(() => {});
  };
  try {
    const started = Date.now();
    const settled = await Promise.allSettled([
      getMarketTempIndexAnalysis({ market: 'CN' }, { signal: AbortSignal.abort() }),
      getMarketTempSummary({}, { signal: AbortSignal.abort() }),
      fetchEtfFlowDashboard({ forceRefresh: true, signal: AbortSignal.abort() }),
    ]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `expected <1000ms, got ${elapsed}ms`);
    for (const item of settled) {
      assert.equal(item.status, 'rejected');
    }
    assert.equal(fetchCount, 0, `expected 0 fetch calls, got ${fetchCount}`);
  } finally {
    globalThis.fetch = origFetch;
    clearMarketTempCaches();
    clearEtfCaches();
  }
});

test('withUpstreamTimeout cancels in-flight getMarketTempOverview and prevents follow-up fetches', async () => {
  clearMarketTempCaches();
  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  let countAtAbort = null;
  globalThis.fetch = (_url, init = {}) => {
    fetchCount += 1;
    return new Promise((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        reject(sig.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      sig?.addEventListener(
        'abort',
        () => reject(sig.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true }
      );
    });
  };
  try {
    await assert.rejects(
      () =>
        withUpstreamTimeout(
          '市场温度总览',
          (signal) => {
            signal.addEventListener('abort', () => {
              countAtAbort = fetchCount;
            }, { once: true });
            return getMarketTempOverview({ market: 'CN', force: true }, { signal, force: true });
          },
          80
        ),
      (err) => err.statusCode === 504 && err.code === 'UPSTREAM_TIMEOUT'
    );
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(countAtAbort !== null, 'abort event should have fired');
    assert.equal(
      fetchCount,
      countAtAbort,
      `no new fetches should start after abort (at abort: ${countAtAbort}, later: ${fetchCount})`
    );
  } finally {
    globalThis.fetch = origFetch;
    clearMarketTempCaches();
  }
});
