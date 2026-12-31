import test from 'node:test';
import assert from 'node:assert/strict';
import { canCalibrateHeadset, getHeadsetProfile, sameHeadsetProfile } from '../src/types.ts';
import {
  calibrationPayload, canManageHeadset, continuousPayload, profileCommand, profileNameTooLong,
} from '../src/lib/headsetProfiles.ts';

const headset = {
  id: 'H00001', name: 'A', token: 'H00001/8', connected: true, manual: true, automatic: true,
  choices: [{ id: 'H00001', name: 'A' }, { id: 'H00002', name: 'B' }],
};

test('drivers without headset metadata keep the existing calibration protocol', () => {
  for (const live of [null, {}, { settings: {} }]) {
    const profile = getHeadsetProfile(live);
    assert.equal(profile, undefined);
    assert.equal(canCalibrateHeadset(profile), true);
    assert.deepEqual(calibrationPayload('cancel', {}, profile), { cmd: 'spaceCalib', action: 'cancel' });
  }
});

test('startup, disconnect and ambiguous identities cannot write calibration', () => {
  const pending = { ...headset, id: '', manual: false, choices: [] };
  const disconnected = { ...headset, connected: false };
  const missingSerial = { ...pending, manual: true };
  const sharedIdentity = { ...headset, id: '' };
  for (const p of [pending, disconnected, missingSerial, sharedIdentity, { ...headset, token: '' }]) {
    assert.equal(canCalibrateHeadset(p), false);
    assert.throws(() => calibrationPayload('startStatic', {}, p));
  }
  for (const p of [pending, disconnected]) assert.equal(canManageHeadset(p), false);
  for (const p of [missingSerial, sharedIdentity]) assert.equal(canManageHeadset(p), true);
});

test('profile selection stays within the matching SteamVR identity and preserves the transport ID', () => {
  const pending = { ...headset, id: '' };
  assert.deepEqual(profileCommand(pending, { action: 'choose', profileId: 'H00002' }), {
    cmd: 'headsetProfile', action: 'choose', token: headset.token, profileId: 'H00002',
  });
  assert.throws(() => profileCommand(pending, { action: 'choose', profileId: 'H00100' }));
  assert.throws(() => profileCommand(pending, { action: 'edit', name: 'X', automatic: true }));
});

test('a new headset starts with warning only even when the previous one used automatic relearning', () => {
  const create = profileCommand(headset, { action: 'create', name: '  B  ' });
  assert.equal(create.automatic, false);
  assert.equal(create.name, 'B');
  const edit = profileCommand(headset, { action: 'edit', name: 'Quest', automatic: true });
  assert.equal(edit.profileId, headset.id);
  assert.equal(edit.automatic, true);
  assert.equal(profileNameTooLong('蓝'.repeat(40)), false);
  assert.equal(profileNameTooLong('蓝'.repeat(41)), true);
});

test('a reconnect invalidates pending actions, but a rename keeps the same session', () => {
  assert.equal(getHeadsetProfile({ settings: { headsetProfile: headset } }), headset);
  assert.equal(sameHeadsetProfile(headset, { ...headset, name: 'C' }), true);
  assert.equal(sameHeadsetProfile(headset, { ...headset, token: 'H00001/9' }), false);
  assert.equal(sameHeadsetProfile(headset, { ...headset, connected: false }), false);
  assert.equal(sameHeadsetProfile(headset, undefined), false);
  const request = calibrationPayload('setManual', { xCm: 8, profileToken: 'old' }, headset);
  assert.equal(request.profileToken, headset.token);
});

test('returning to one-time mode does not overwrite the continuous tracker', () => {
  const patch = { continuous: true, contTrackerSerial: 'HEAD', hideHeadTracker: false, enabled: true };
  assert.deepEqual(continuousPayload(patch), {
    enabled: true, trackerSerial: 'HEAD', hideTracker: false, enableCalibration: true,
  });
  assert.deepEqual(continuousPayload({ ...patch, continuous: false }), {
    enabled: false, hideTracker: false, enableCalibration: true,
  });
});
