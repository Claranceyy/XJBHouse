import test from 'node:test';
import assert from 'node:assert/strict';
import { BaseMonitor, CoverageSurvey, HealthMonitor, opticalBases } from '../src/lib/trackingMonitor.ts';
import { encodeProfiles, decodeProfiles, mergeProfiles } from '../src/lib/trackingProfiles.ts';
import { collectOtaItems, retryOtaItems } from '../src/lib/otaBatch.ts';
import {
  collectPowerOffTargets,
  identifyTargets,
  powerResults,
  powerOffDevices,
} from '../src/lib/devicePower.ts';

function live() {
  return {
    t: 1,
    room: { id: 'A', epoch: 1, resets: 0 },
    bases: [
      { serial: 'X', seen: true },
      { serial: 'Y', seen: true },
    ],
    devices: [
      {
        role: 'tracker',
        serial: 'T',
        connected: true,
        enabled: true,
        valid: true,
        state: 'tracking',
        battery: 65,
        p: [1.32, 0.1, -0.1],
        bases: ['X', 'Y'],
        seeing: ['X', 'Y'],
        coverage: [{ base: 'X', frames: 30 }],
      },
    ],
    receivers: [{ serial: 'RX:0', slot: 0, connected: 'T', loss: 0 }],
  };
}

test('recent observations supersede session sightings and the pose filter, with a grace interval', () => {
  const s = live(),
    m = new BaseMonitor();
  assert.deepEqual([...m.update(s, 0)], ['X']);
  s.devices[0].coverage = [];
  assert.deepEqual(opticalBases(s.devices[0]), []);
  assert.equal(m.update(s, 1200).size, 1);
  assert.equal(m.update(s, 1800).size, 0);
  s.devices[0].coverage = [{ base: 'Y', frames: 8 }];
  m.update(s, 2100);
  s.room.resets++;
  s.devices[0].coverage = [];
  assert.equal(m.update(s, 2250).size, 0);
  s.devices[0].connected = false;
  assert.equal(m.update(s, 2300), null);
  assert.equal(m.update(null, 2700), null);
});

test('survey samples only measured cells, bounds losses, pauses and discards old coordinates', () => {
  const s = live(),
    m = new CoverageSurvey(),
    d = s.devices[0];
  m.sample(s, 'other', true);
  assert.equal(m.cells.size, 0);
  s.t += 0.25;
  m.sample(s, 'T', true);
  const cell = [...m.cells.values()][0];
  assert.deepEqual(cell, { x: 1.25, z: -0.25, samples: 1, sum: 1 });
  m.sample(s, 'T', true);
  d.valid = false;
  d.p = [0, 0, 0];
  s.t += 0.25;
  m.sample(s, 'T', true);
  assert.equal(cell.samples, 2);
  assert.equal(cell.sum, 1);
  s.t += 1;
  m.sample(s, 'T', true);
  assert.equal(cell.samples, 2);
  assert.equal(m.cells.size, 1);
  d.valid = true;
  s.t += 1;
  m.sample(s, 'T', false);
  assert.equal(m.cells.size, 1);
  s.room.id = 'B';
  m.sample(s, 'T', false);
  assert.equal(m.cells.size, 0);
  m.sample(s, 'T', true);
  assert.equal(m.cells.size, 1);
  m.sample(null, 'T', true);
  assert.equal(m.cells.size, 0);
});

test('tracker health counts transitions, ignores missing radio and battery, expires after one minute', () => {
  const s = live(),
    m = new HealthMonitor(),
    d = s.devices[0];
  s.receivers = [];
  d.battery = null;
  for (let i = 0; i < 2; i++) assert.equal(m.update(s, i * 200)[0].score, null);
  const initial = m.update(s, 400)[0];
  assert.equal(initial.score, 100);
  assert.equal(initial.battery, null);
  assert.equal(initial.loss, null);
  d.valid = false;
  for (let i = 3; i < 8; i++) assert.equal(m.update(s, i * 200)[0].gaps, 1);
  d.valid = true;
  d.battery = 0;
  s.receivers = [{ connected: 'T', loss: 15 }];
  assert.ok(m.update(s, 1600)[0].score < 70);
  d.connected = false;
  assert.equal(m.update(s, 1800)[0].gaps, 2);
  d.connected = true;
  let last;
  for (let i = 10; i < 330; i++) last = m.update(s, i * 200)[0];
  assert.equal(last.optical, 100);
  assert.equal(last.gaps, 0);
  assert.equal(last.score, 70);
  assert.deepEqual(m.update(null, 67500), []);
});

test('profile round trip keeps only the three settings, validates all rows and never overwrites a name', () => {
  const values = { overshootLevel: 0, antiJitterLevel: 50, antiFlyLevel: 30 };
  const entry = { name: '舞蹈', values };
  const base = decodeProfiles(encodeProfiles([{ ...entry, serial: 'not exported' }]));
  assert.deepEqual(base, [entry]);
  assert.deepEqual(mergeProfiles(base, [entry]), base);
  const conflict = mergeProfiles(base, [{ ...entry, values: { ...values, overshootLevel: 50 } }]);
  assert.equal(conflict[1].name, '舞蹈 (2)');
  assert.equal(conflict[0].values.overshootLevel, 0);
  for (const bad of [null, 101, -1, NaN, '12']) {
    assert.throws(() => mergeProfiles(base, [{ name: 'bad', values: { ...values, antiFlyLevel: bad } }]));
  }
  assert.throws(() => decodeProfiles('{"version":2,"profiles":[]}'));
  assert.throws(() => decodeProfiles(' '.repeat(65537)));
  assert.throws(() =>
    mergeProfiles(
      [],
      Array.from({ length: 49 }, (_, i) => ({ name: String(i), values })),
    ),
  );
});

function dongle(n = 4) {
  return {
    serial: 'RX',
    role: 'main',
    open: true,
    boardId: 0,
    relaySats: [],
    slots: Array.from({ length: n }, (_, i) => ({
      slot: i,
      active: true,
      used: true,
      serial: 'T' + i,
      pairId: String(i + 1).padStart(16, '0'),
      radio: 0x6a00002a,
      radioPackaged: 0x6a00002d,
      radioUpdate: true,
    })),
  };
}

test('retry excludes completed, staged, changed, offline and newly added OTA targets', () => {
  const d = dongle(6),
    original = collectOtaItems([d], []);
  assert.equal(original.length, 6);
  d.slots[3].active = false;
  d.slots[4].pairId = '0000000000009999';
  d.slots.push(dongle(7).slots[6]);
  const plan = retryOtaItems(
    original,
    ['verified', 'staged', 'current', 'failed', 'pending', 'pending'],
    [d],
    [],
  );
  assert.deepEqual(
    plan.items.map((i) => i.slot),
    [5],
  );
  assert.equal(plan.notes[1].reason, '待重新开机');
  d.slots[5].serial = 'replaced';
  assert.equal(retryOtaItems(plan.items, undefined, [d], []).items.length, 0);
  d.pairing = true;
  assert.equal(retryOtaItems(original, undefined, [d], []).items.length, 0);
});

test('power status needs matching offline evidence and only the original still-online identities can retry', async () => {
  const d = dongle(),
    targets = collectPowerOffTargets([d], null);
  const tickets = identifyTargets(targets, [d]);
  const posted = [];
  await powerOffDevices(
    tickets.map((t) => t.target),
    assert.fail,
    async (_, v) => posted.push(v),
  );
  assert.equal(posted[0].expectedPairId, d.slots[0].pairId);
  d.slots[0].active = false;
  d.slots[1].pairId = '0000000000001234';
  d.slots[2].used = false;
  const result = powerResults(tickets, [d], null);
  assert.deepEqual(result.offline, ['T0']);
  assert.deepEqual(result.unknown, ['T1', 'T2']);
  assert.deepEqual(
    result.online.map((t) => t.serial),
    ['T3'],
  );
  assert.equal(powerResults(tickets, null, null).unknown.length, 4);
  const s = live(),
    viaDriver = identifyTargets(collectPowerOffTargets([], s), []);
  assert.deepEqual(powerResults(viaDriver, [], null).unknown, ['T']);
  s.receivers[0].update = 'checking';
  assert.deepEqual(powerResults(viaDriver, [], s).skipped, ['T']);
  s.devices[0].connected = false;
  assert.deepEqual(powerResults(viaDriver, [], s).offline, ['T']);
});
