import test from 'node:test';
import assert from 'node:assert/strict';
import { createDoormanPairing } from '../src/lib/doormanPairing.ts';

function simulation(driver = false) {
  const d = {
    serial: 'OHDG-12345678', open: true, role: 'main', pairing: false, pairTarget: -1,
    slotCount: 10, paired: 1, slots: [{ used: true, active: false, slot: 0 }],
  };
  const snapshot = { dongles: [d], wiredPair: [], driver, blocked: false };
  const calls = [], errors = [];
  const h = { d, snapshot, calls, errors, at: 0, status: null, reply: async () => {} };
  const controller = createDoormanPairing({
    now: () => h.at,
    read: () => snapshot,
    changed: status => { h.status = status; },
    toast: (message, error) => { if (error) errors.push(message); },
    bridge(method, params) {
      calls.push({ method, ...params });
      return h.reply();
    },
    telemetry(command, wait) {
      calls.push({ ...command, wait });
      return h.reply();
    },
  });
  h.start = () => controller.press(d.serial, false);
  h.stop = () => controller.press(d.serial, true);
  h.cancel = () => controller.cancel(d.serial);
  h.report = (at, pairing, paired = d.paired) => {
    h.at = at;
    Object.assign(d, { pairing, paired });
    controller.observe();
  };
  return h;
}

for (const driver of [false, true]) {
  const route = driver ? 'SteamVR driver' : 'direct bridge';
  test(route + ' pairs successive devices with one deadline, no duplicate commands or slot replacement', async () => {
    const h = simulation(driver);
    h.start();
    h.start();
    await Promise.resolve();
    h.report(100, true);
    h.d.slots[0].active = true; // a reconnect does not consume the window
    h.report(500, true);
    h.report(1900, true, 2);
    h.report(2000, false, 2);
    for (let i = 0; i < 50; ++i) h.report(2050, false, 2);
    await Promise.resolve();
    h.report(2500, false, 2); // stale after acknowledgement
    h.report(3200, true, 2);
    h.report(4000, false, 2); // flag arrived before slot count
    h.report(4250, false, 3);
    await Promise.resolve();
    h.report(4400, true, 3);
    assert.equal(h.status.deadline, 30_000);
    h.report(30_000, true);
    await Promise.resolve();
    h.report(30_100, false, 4);
    assert.equal(h.status, null);
    assert.deepEqual(h.errors, []);
    assert.deepEqual(h.calls, [30, 28, 25, 0].map(seconds => driver
      ? { cmd: 'pair', receiver: h.d.serial, seconds, wait: true }
      : { method: seconds ? 'dongles.pair' : 'dongles.stop_pair', serial: h.d.serial, slot: -1, seconds }));
  });

  test(route + ' handles fast pairing before the open flag arrives and ends on the last slot', async () => {
    const h = simulation(driver);
    h.d.slotCount = 3;
    h.start();
    await Promise.resolve();
    h.d.slots.push({ used: true, slot: 1 });
    h.report(500, false, 1);
    await Promise.resolve();
    h.report(1000, false, 2);
    h.report(1250, false, 3);
    h.start();
    assert.equal(h.status, null);
    assert.deepEqual(h.calls.map(c => c.seconds), [30, 29]);
  });

  test(route + ' recognizes a new binding in a vacated slot without extending the deadline', async () => {
    const h = simulation(driver);
    const slot = h.d.slots[0];
    slot.pairId = 'A1';
    h.start();
    await Promise.resolve();
    h.report(500, true);
    Object.assign(slot, { used: false, pairId: '' });
    h.report(950, true, 0);
    Object.assign(slot, { used: true, pairId: 'B2' });
    h.report(2100, false, 1);
    await Promise.resolve();
    assert.equal(h.status.added, 1);
    assert.equal(h.status.deadline, 30000);
    h.report(2600, true, 1);
    slot.used = false;
    h.report(2800, true, 0);
    Object.assign(slot, { used: true, pairId: 'A1' });
    h.report(3000, false, 1); // An old snapshot is not another new device.
    slot.pairId = 'B2';
    h.report(3200, false, 1);
    h.report(6100, false, 1);
    assert.equal(h.status, null);
    assert.deepEqual(h.calls.map(c => c.seconds), [30, 27]);
  });

  test(route + ' does not rearm on an identity refresh or a reconnect', async () => {
    const h = simulation(driver);
    const slot = h.d.slots[0];
    slot.pairId = 'A1';
    h.start();
    await Promise.resolve();
    h.report(800, true);
    Object.assign(slot, { active: true, serial: 'LHR-NEW' });
    h.report(1300, false);
    h.report(4000, false);
    assert.equal(h.status, null);
    assert.deepEqual(h.calls.map(c => c.seconds), [30]);
  });

  test(route + ' serializes a stop behind an outstanding renewal and ignores rapid clicks', async () => {
    const h = simulation(driver);
    h.start();
    await Promise.resolve();
    const pending = Promise.withResolvers();
    h.reply = () => pending.promise;
    h.report(2200, false, 2);
    for (let i = 0; i < 100; ++i) {
      h.stop();
      h.start();
      h.cancel();
      h.report(2500, false, 3);
    }
    assert.equal(h.status.stopping, true);
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
    h.report(3000, false, 4);
    assert.deepEqual(h.calls.map(c => c.seconds), [30, 27, 0]);
    assert.equal(h.status, null);
  });
}

test('no blind renewal after an unrelated close, repeated reports or a late pairing', async () => {
  for (const when of [29001, 29999, 30000, 40000]) {
    const h = simulation();
    h.start();
    await Promise.resolve();
    h.report(28000, true);
    h.report(when, false, 2);
    assert.equal(h.calls.length, 1);
    assert.equal(h.status, null);
  }
  const h = simulation();
  h.start();
  await Promise.resolve();
  h.report(1000, true);
  h.report(1200, false);
  h.report(4000, false);
  h.report(4500, false, 2);
  assert.equal(h.status, null);
  assert.equal(h.calls.length, 1);
});

test('new sessions and renewals respect the wired peer, capacity, receiver role and flash guard', async () => {
  for (const block of [
    h => { h.snapshot.blocked = true; },
    h => { h.d.open = false; },
    h => { h.d.slotCount = 0; },
    h => { h.d.slotCount = 1; },
    h => { h.d.role = 'repeater'; },
    h => {
      h.snapshot.wiredPair = ['12345678', '87654321'];
      h.snapshot.dongles.push({ ...h.d, serial: 'OHDG-87654321', pairing: true });
    },
  ]) {
    const before = simulation();
    block(before);
    before.start();
    assert.equal(before.calls.length, 0);
    const h = simulation();
    h.start();
    await Promise.resolve();
    block(h);
    h.report(1700, false, 2);
    assert.equal(h.calls.length, 1);
    assert.equal(h.status, null);
  }
});

test('a disconnect, owner change or targeted pairing cannot move the window to another receiver or client', async () => {
  for (const change of [
    h => { h.snapshot.dongles = [{ ...h.d, serial: 'OHDG-87654321' }]; },
    h => { h.snapshot.driver = !h.snapshot.driver; },
    h => { h.d.pairTarget = 1; },
  ]) {
    const h = simulation();
    h.start();
    await Promise.resolve();
    change(h);
    h.report(2000, true, 2);
    h.report(3000, false, 3);
    h.cancel();
    assert.equal(h.calls.length, 1);
    assert.equal(h.status, null);
  }
});

test('cancelling on leaving the pair screen does not send commands into a hardware job', async () => {
  const h = simulation();
  const pending = Promise.withResolvers();
  h.reply = () => pending.promise;
  h.start();
  h.cancel();
  h.snapshot.blocked = true;
  pending.resolve();
  await pending.promise;
  h.snapshot.blocked = false;
  h.report(4000, false, 2);
  assert.equal(h.calls.length, 1);
  assert.equal(h.status, null);
});

test('a rejected command ends the session with one error and no automatic retry', async () => {
  const h = simulation(true);
  h.start();
  await Promise.resolve();
  h.reply = async () => { throw new Error('busy'); };
  h.report(2500, false, 2);
  await Promise.resolve();
  h.report(3500, false, 3);
  assert.deepEqual(h.errors, ['Error: busy']);
  assert.equal(h.calls.length, 2);
  assert.equal(h.status, null);
});

test('an already-open window can be stopped but is never automatically extended', async () => {
  const h = simulation();
  h.report(0, true);
  h.start();
  h.report(2000, true, 2);
  assert.equal(h.calls.length, 0);
  h.stop();
  await Promise.resolve();
  assert.equal(h.status, null);
  assert.deepEqual(h.calls.map(c => c.seconds), [0]);
});

test('a late start acknowledgement cannot extend a window or reach a new owner', async () => {
  for (const handoff of [false, true]) {
    const h = simulation();
    const pending = Promise.withResolvers();
    h.reply = () => pending.promise;
    h.start();
    h.report(30001, true);
    if (handoff) h.d.pairTarget = 2;
    pending.resolve();
    await pending.promise;
    await Promise.resolve();
    assert.deepEqual(h.calls.map(c => c.seconds), handoff ? [30] : [30, 0]);
    assert.equal(h.status, null);
  }
});

test('a burst of stale slot reports never exceeds capacity or renews after cancel', async () => {
  for (let round = 0; round < 1000; ++round) {
    const h = simulation(round % 2 === 0);
    h.start();
    await Promise.resolve();
    const count = 2 + (round % 9);
    for (let paired = 2; paired <= count; ++paired) {
      const at = paired * 2000 + (round % 800);
      h.report(at - 100, true, paired - 1);
      h.report(at, false, paired);
      await Promise.resolve();
      h.report(at + 10, false, paired - 1);
      h.report(at + 20, false, paired);
    }
    h.cancel();
    await Promise.resolve();
    h.report(27000, false, count + 1);
    const starts = h.calls.filter(c => c.seconds);
    assert.equal(starts.length, Math.min(count, 9));
    assert.equal(h.calls.filter(c => !c.seconds).length, count === 10 ? 0 : 1);
    assert.equal(h.status, null);
  }
});
