import test from 'node:test';
import assert from 'node:assert/strict';
import { readTrackingConfig, readTrackingValues, exemptTrackingValue, TRACKING_KEYS } from '../src/lib/trackingTuningValues.ts';

test('legacy prediction migrates only its damping portion without changing the other controls', () => {
  for (let p = 0; p <= 100; p++) {
    assert.deepEqual(readTrackingValues({ predictionLevel: p, antiJitterLevel: 35, antiFlyLevel: 70 }), {
      overshootLevel: Math.max(0, 100 - 2 * p),
      antiJitterLevel: 35, antiFlyLevel: 70,
    });
  }
});
test('obsolete acceleration settings ignored; explicit new damping overrides legacy values and per-device inheritance works', () => {
  const cfg = readTrackingConfig({
    predictionLevel: 20, accelerationLevel: 90, antiJitterLevel: 35, antiFlyLevel: 80,
    deviceTuning: { ' lhr-test ': { predictionLevel: 75, accelerationLevel: 50, overshootLevel: 40, antiJitterLevel: 5 },
      'lhr-inherit': { antiFlyLevel: 30, accelerationLevel: 0 } },
  });
  assert.equal('accelerationLevel' in cfg, false);
  assert.deepEqual(cfg.deviceTuning['LHR-TEST'], {
    overshootLevel: 40, antiJitterLevel: 5, antiFlyLevel: 80,
  });
  assert.deepEqual(cfg.deviceTuning['LHR-INHERIT'], {
    overshootLevel: 60, antiJitterLevel: 35, antiFlyLevel: 30,
  });
});
test('legacy stock and output-off migration; two fixed exempt values, anomaly protection remains adjustable', () => {
  const { deviceTuning, ...stock } = readTrackingConfig({ stockFilter: true });
  assert.deepEqual(stock, { overshootLevel: 0, antiJitterLevel: 0, antiFlyLevel: 0 });
  assert.equal(readTrackingConfig({ smoothingMode: 3 }).antiJitterLevel, 0);
  assert.deepEqual(TRACKING_KEYS.map(exemptTrackingValue), [0, 0, undefined]);
});
