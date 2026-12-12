import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  driverSetup, driverUpdateTitle, guidePreference, rememberGuideExit, shouldOfferGuide, ONBOARDING_KEY,
} from '../src/lib/onboarding.ts';

test('fresh desktop startup offers setup independently of driver discovery', () => {
  const desktop = { overlay_mode: false, open_tab: null, initial_page: null };
  for (const saved of [null, '', 'unknown']) assert.equal(shouldOfferGuide(desktop, null, saved), true);
  assert.equal(shouldOfferGuide({ ...desktop, initial_page: 'room' }, null, null), true);
  assert.equal(shouldOfferGuide(desktop, 'room', null), true);
  for (const saved of ['completed', 'dismissed']) assert.equal(shouldOfferGuide(desktop, null, saved), false);
});

test('automatic guide does not cover explicit destinations, overlay or update results', () => {
  for (const launch of [
    { overlay_mode: true }, { open_tab: 'devices' }, { initial_page: 'firmware' },
    { post_ota: true }, { ota_rollback_error: 'failed' }, { deep_link_url: 'openhouse://update' },
    { open_tab: 'guide:radio' },
  ]) assert.equal(shouldOfferGuide(launch, null, null), false);
  assert.equal(shouldOfferGuide({}, 'logs', null), false);
});

test('temporary close preserves both first run and earlier choices, storage failure is recoverable', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const saved = new Map();
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key),
    } });
    rememberGuideExit('later');
    assert.equal(guidePreference(), null);
    for (const action of ['dismissed', 'completed']) {
      rememberGuideExit(action);
      rememberGuideExit('later');
      assert.equal(saved.get(ONBOARDING_KEY), action);
      assert.equal(shouldOfferGuide({}, null, guidePreference()), false);
      saved.set('theme', 'dark');
      assert.equal(rememberGuideExit('remind'), true);
      assert.equal(shouldOfferGuide({}, null, guidePreference()), true);
      assert.equal(saved.get('theme'), 'dark');
    }
    Object.defineProperty(globalThis, 'localStorage', {configurable: true, get() { throw Error('blocked'); }});
    assert.equal(shouldOfferGuide({}, null, guidePreference()), true);
    assert.equal(rememberGuideExit('completed'), false);
    assert.equal(rememberGuideExit('remind'), false);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});

test('same-version drivers without flash protection explain the risk instead of showing a fake version change', () => {
  const current = { installedVersion: '1.4.0', driverRepairRequired: true };
  const warning = driverUpdateTitle(current, '1.4.0');
  assert.match(warning, /缺少刷写保护/);
  assert.doesNotMatch(warning, /→/);
  assert.match(driverUpdateTitle({}, '1.4.0'), /无法确认/);
  assert.match(driverUpdateTitle({ installedVersion: '1.3.0' }, '1.4.0'), /v1\.3\.0 → v1\.4\.0/);
});

test('driver check distinguishes outdated, missing, replaced and incompatible drivers', () => {
  const st = {
    installed: true, steamvrValid: true, installedVersion: '1.4.0', version: '1.4.0',
    hasStockBackup: true, replaced: false, driverRepairRequired: false,
  };
  assert.equal(driverSetup(st).ready, true);
  assert.equal(driverSetup(st).action, '重装驱动');
  const missing = driverSetup({ ...st, installed: false, hasStockBackup: false });
  assert.equal(missing.action, '安装驱动');
  assert.match(missing.hint, /备份.*原厂驱动.*换成 XJB 驱动/);
  const incompatible = driverSetup({ ...st, driverRepairRequired: true });
  assert.equal(incompatible.action, '更新驱动');
  assert.match(incompatible.hint, /SteamVR.*XJBHouse.*同时刷写/);
  assert.ok(incompatible.hint.includes('「' + incompatible.action + '」'));
  assert.equal(driverSetup(null).ready, false);
  for (const [change, label] of [
    [{ steamvrValid: false }, '目录无效'],
    [{ installed: false, hasStockBackup: false }, '待安装'],
    [{ installed: false, replaced: true }, '已被覆盖'],
    [{ installed: false }, '需修复'],
    [{ hasStockBackup: false }, '缺少原厂备份'],
    [{ driverRepairRequired: true }, '需更新'],
    [{ installedVersion: '1.3.0' }, '需更新'],
  ]) {
    const result = driverSetup({ ...st, ...change });
    assert.equal(result.ready, false);
    assert.equal(result.label, label);
    assert.ok(result.hint);
  }
});
