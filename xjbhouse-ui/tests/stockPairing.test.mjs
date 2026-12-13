import test from 'node:test';
import assert from 'node:assert/strict';
import { idleStockReceivers } from '../src/lib/stockPairing.ts';

test('stock pairing offers only identified idle Watchman receivers', () => {
  const first = { serial: 'A', kind: 'watchman', connected: '' };
  assert.deepEqual(idleStockReceivers([
    first,
    { ...first, serial: 'B', connected: 'LHR-ABC' },
    { ...first, serial: 'C', linked: true },
    { ...first, serial: 'D', connected: undefined },
    { ...first, serial: 'E', connected: false },
    { ...first, serial: 'F', connected: true },
    { ...first, serial: 'G', kind: 'openhouse' },
    { ...first, serial: 'H/0', slot: 0 },
    { ...first, serial: 'I', kind: undefined },
    { ...first, serial: ' ' },
  ]), ['A', 'E']);
});
