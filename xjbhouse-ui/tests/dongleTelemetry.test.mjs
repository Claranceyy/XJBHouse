import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeDonglesWithTelemetry, slotNeedsRadioUpdate } from '../src/lib/mergeDongleTelemetry.ts';
import { collectOtaItems, otaCommandTarget } from '../src/lib/otaBatch.ts';

const serial = 'OHDG-ABCDEF1234567890';
const packaged = 0x6a00002e;
const slot = {
  slot: 0, used: true, active: true, serial: 'LHR-A', pairId: 'PAIR-A', nickname: 'left',
  radio: packaged - 1, storedRadio: packaged - 1, radioPackaged: packaged,
  radioUpdate: true, radioIncompatible: true, kBytesPerSec: 9.2,
};
const receiver = {
  serial: serial + '/0', slot: 0, paired: true, linked: true, connected: slot.serial,
  radio: packaged, radioOld: false, radioIncompatible: false, kBytesPerSec: 0,
};
const dongle = {
  serial, open: true, firmware: 0x38, slotCount: 1, slots: [slot],
  paired: 1, joined: 1, relaySats: [], kBytesPerSec: 9.2,
};

function merge(rx = {}, base = dongle) {
  return mergeDonglesWithTelemetry([base], {
    receivers: [{ ...receiver, ...rx }],
    devices: [{ serial: slot.serial, connected: true }],
  })[0];
}

test('fresh radio version supersedes the bridge flags without rewriting its remembered version', () => {
  const result = merge();
  assert.equal(result.slots[0].radio, packaged);
  assert.equal(result.slots[0].storedRadio, packaged - 1);
  assert.equal(result.slots[0].radioUpdate, false);
  assert.equal(result.slots[0].radioIncompatible, false);
  assert.equal(slotNeedsRadioUpdate(result.slots[0]), false);
  assert.deepEqual(collectOtaItems([result], []), []);
  assert.equal(slot.radio, packaged - 1);
  assert.equal(slot.radioUpdate, true);
});

test('the batch compares with the app image, while a passive receiver can lack package metadata', () => {
  const newerApp = merge({ radio: packaged - 1, radioOld: false });
  const [item] = collectOtaItems([newerApp], []);
  assert.equal(item.current, packaged - 1);
  assert.equal(item.next, packaged);
  assert.deepEqual(otaCommandTarget(item), {
    kind: 'tracker', serial, slot: 0, pairId: slot.pairId, deviceSerial: slot.serial,
  });
  const passive = { ...dongle, slots: [] };
  const noImage = merge({ radioOld: true }, passive);
  assert.equal(collectOtaItems([noImage], [])[0].next, 0);
  const missing = merge({ radio: undefined, radioOld: undefined, radioIncompatible: undefined });
  assert.equal(missing.slots[0].radio, packaged - 1);
  assert.equal(missing.slots[0].radioIncompatible, true);
});

test('driver and bridge flags cannot offer a same-version, older or cross-family target', () => {
  for (const radio of [packaged, packaged + 1, 0x0a00001e]) {
    const fresh = merge({ radio, radioOld: true });
    const stale = { ...dongle, slots: [{ ...slot, radio }] };
    for (const row of [fresh, stale]) {
      assert.equal(slotNeedsRadioUpdate(row.slots[0]), false);
      assert.deepEqual(collectOtaItems([row], []), []);
    }
  }
});

test('an explicit zero rate replaces cached traffic, missing samples preserve it', () => {
  assert.equal(merge().kBytesPerSec, 0);
  assert.equal(merge({ kBytesPerSec: undefined }).kBytesPerSec, 9.2);
  assert.equal(merge({ kBytesPerSec: 1.5 }).kBytesPerSec, 1.5);
  const partial = merge({}, {
    ...dongle, slotCount: 2,
    slots: [slot, { ...slot, slot: 1, serial: 'LHR-B', pairId: 'PAIR-B', kBytesPerSec: 2.4 }],
  });
  assert.equal(partial.kBytesPerSec, 2.4);
  assert.equal(partial.joined, 2);
});

test('an offline slot stays offline even if its old device still appears connected elsewhere', () => {
  const idle = merge({ linked: false, connected: '', radio: packaged - 1, radioOld: true });
  assert.equal(idle.joined, 0);
  assert.equal(idle.kBytesPerSec, 0);
  assert.equal(idle.paired, 1);
  assert.deepEqual(collectOtaItems([idle], []), []);
  const reconnected = merge({ radio: packaged - 1, radioOld: true }, idle);
  assert.equal(reconnected.joined, 1);
  assert.equal(collectOtaItems([reconnected], []).length, 1);
});

test('unpairing or rebinding cannot transfer the prior identity or stored firmware', () => {
  const cleared = merge({ paired: false, linked: false, connected: '' });
  const moved = merge({ connected: 'LHR-B', radio: undefined });
  assert.equal(cleared.paired, 0);
  assert.equal(cleared.slots[0].serial, '');
  assert.equal(moved.slots[0].serial, 'LHR-B');
  for (const d of [cleared, moved]) {
    assert.equal(d.slots[0].pairId, '');
    assert.equal(d.slots[0].nickname, '');
    assert.equal(d.slots[0].storedRadio, undefined);
    assert.deepEqual(collectOtaItems([d], []), []);
  }
});

test('repeater firmware and identity changes invalidate stale candidates, wired peers stay excluded', () => {
  const hardwareId = '35A81002C01201A2';
  const repeater = {
    id: 0, enabled: true, autoSerial: 'REP-A', autoHardwareId: hardwareId,
    autoBoard: 1, autoFirmware: 0x36, packagedFirmware: 0x37, updateAvailable: true,
  };
  const base = { ...dongle, slots: [], relaySats: [repeater] };
  const update = rep => mergeDonglesWithTelemetry([base], {
    dongles: [{ serial, role: 'main', repeaterMask: 1, repeaters: [
      { id: 0, serial: 'REP-A', wireless: true, ...rep },
    ] }],
  });
  assert.deepEqual(collectOtaItems(update({ firmware: 0x37 }), []), []);
  assert.deepEqual(collectOtaItems(update({ firmware: 0x36 }), [serial]), []);
  assert.deepEqual(collectOtaItems(update({ serial: 'REP-B', firmware: 0x36 }), []), []);
  assert.equal(collectOtaItems(update({ firmware: 0x36 }), [])[0].deviceSerial, hardwareId);
});

test('a receiver extension alone remains eligible at equal main firmware', () => {
  const main = {
    ...dongle, boardId: 1, slots: [],
    update: { available: true, packaged: dongle.firmware, ext: 2, packagedExt: 3 },
  };
  assert.equal(collectOtaItems([main], [])[0].versionNote, '扩展 v2 → v3');
  assert.deepEqual(collectOtaItems([{ ...main, pairing: true }], []), []);
  assert.deepEqual(collectOtaItems([{ ...main, update: { ...main.update, blocked: 'blocked' } }], []), []);
});
