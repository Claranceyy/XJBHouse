import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPowerOffTargets, powerOffDevices } from '../src/lib/devicePower.ts';

const device = (serial, role = 'tracker', extra = {}) => ({
  serial, role, connected: true, enabled: true, ...extra,
});
const slot = (serial, slot = 0, extra = {}) => ({
  slot, serial, used: true, active: true, pairId: serial, ...extra,
});
const receiver = (serial, ...slots) => ({ serial, open: true, role: 'main', slots });

test('one click covers stock and Doorman devices across receivers without duplicate commands', () => {
  const live = {
    devices: [
      device('LHR-1'), device('LHR-2', 'controller'), device('LHR-3'),
      device('lhr-1'), device('HMD', 'hmd'), device('BASE', 'base'),
      device('OFF', 'tracker', { connected: false }), device('DIS', 'tracker', { enabled: false }),
    ],
    externalDevices: [device('OTHER')],
  };
  const dongles = [
    receiver('A', slot('lhr-1'), slot('OFF', 1)),
    receiver('B', slot('LHR-3'), slot('DIS', 1), slot('', 2, { pairId: 'LHR-1' })),
  ];
  const expected = [{ device: 'LHR-1' }, { device: 'LHR-2' }, { device: 'LHR-3' }];
  assert.deepEqual(collectPowerOffTargets(dongles, live), expected);
  assert.deepEqual(collectPowerOffTargets([], live), expected);
});

test('without a driver only active paired slots on open primary receivers are eligible', () => {
  const dongles = [
    receiver('A', slot('T'), slot('OFF', 1, { active: false }), slot('', 2, { used: false })),
    receiver('B', slot('T'), slot('', 3, { pairId: 'P1' })),
    { ...receiver('C', slot('X')), open: false },
    { ...receiver('D', slot('Y')), role: 'repeater' },
  ];
  assert.deepEqual(collectPowerOffTargets(dongles, null),
    [{ receiver: 'A', slot: 0 }, { receiver: 'B', slot: 3 }]);
  assert.deepEqual(collectPowerOffTargets([], null), []);
});

test('radio updates cannot be interrupted through either route', () => {
  const live = {
    devices: [device('T'), device('READY')],
    receivers: [
      { serial: 'A/0', connected: 'T', slot: 0, update: 'sending' },
      { serial: 'A/1', connected: '', slot: 1, update: 'checking' },
      { serial: 'A/2', connected: 'READY', slot: 2, update: 'done' },
    ],
  };
  assert.deepEqual(collectPowerOffTargets([receiver('A', slot('T'), slot('', 1))], live),
    [{ device: 'READY' }]);
});

test('driver acknowledgements and bridge failures are reported separately without aborting the batch', async () => {
  const calls = [];
  const result = await powerOffDevices(
    [{ device: 'A' }, { device: 'B' }, { receiver: 'C', slot: 0 }, { receiver: 'C', slot: 1 }],
    async (cmd, wait) => {
      calls.push([cmd, wait]);
      if (cmd.serial === 'A') throw new Error('unavailable');
    },
    async (method, params) => {
      calls.push([method, params]);
      if (params.slot === 0) throw new Error('busy');
    },
  );
  assert.deepEqual(calls, [
    [{ cmd: 'powerOff', serial: 'A' }, true], [{ cmd: 'powerOff', serial: 'B' }, true],
    ['dongles.power_off', { serial: 'C', slot: 0 }], ['dongles.power_off', { serial: 'C', slot: 1 }],
  ]);
  assert.equal(result.sent, 2);
  assert.deepEqual(result.failed.sort(), ['A', 'C / S0']);
});

test('USB calls are serialized and a delayed driver reply keeps the batch open', async () => {
  const first = Promise.withResolvers();
  const driver = Promise.withResolvers();
  const slots = [];
  let completed = false;
  const done = powerOffDevices(
    [{ device: 'LHR-1' }, { receiver: 'A', slot: 0 }, { receiver: 'A', slot: 1 }],
    () => driver.promise,
    async (_, { slot }) => {
      slots.push(slot);
      if (slot === 0) await first.promise;
    },
  ).then(result => { completed = true; return result; });
  assert.deepEqual(slots, [0]);
  first.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(slots, [0, 1]);
  assert.equal(completed, false);
  driver.resolve();
  assert.deepEqual(await done, { sent: 3, failed: [] });
});

test('a missing receiver serial cannot expose an updating slot through the live device list', () => {
  for (const update of ['waiting', 'sending', 'checking', 'restarting', 'turnOn']) {
    const live = {
      devices: [device('LHR-T'), device('READY')],
      receivers: [{ serial: 'ABCD/0', slot: 0, connected: '', linked: true, update }],
    };
    const dongles = [receiver('OHDG-ABCD', slot('lhr-t'), slot('READY', 1))];
    assert.deepEqual(collectPowerOffTargets(dongles, live), [{ device: 'READY' }]);
  }
});
