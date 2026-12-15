'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { listStrategies } = require('./quant-bridge.cjs');

test('listStrategies exposes defaultRisk.maxPositionPct for high-concentration trend templates only', () => {
  const res = listStrategies();
  assert.equal(res?.ok, true);
  const strategies = res?.strategies;
  assert.ok(Array.isArray(strategies) && strategies.length > 0);

  const vol = strategies.find((s) => s.id === 'builtin_vol_targeted_trend');
  assert.ok(vol, 'builtin_vol_targeted_trend must exist');
  assert.equal(vol.defaultRisk?.maxPositionPct, 0.95);

  const trend = strategies.find((s) => s.id === 'builtin_trend_filter_200');
  assert.ok(trend, 'builtin_trend_filter_200 must exist');
  assert.equal(trend.defaultRisk?.maxPositionPct, 0.95);

  const dualMa = strategies.find((s) => s.id === 'builtin_dual_ma');
  assert.ok(dualMa, 'builtin_dual_ma must exist');
  assert.equal(dualMa.defaultRisk, undefined);
});
