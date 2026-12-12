import test from 'node:test';
import assert from 'node:assert/strict';
import { flashDriverBlock } from '../src/types.ts';
import { flashAfterUpdateBlock, flashPreflightBlock } from '../src/lib/flashPreflight.ts';

test('an overwritten or missing managed driver requires a separate repair before flashing', () => {
  const stock = { installed: false, driverFound: true, replaced: false, hasStockBackup: false };
  assert.equal(flashDriverBlock(stock), '');
  assert.match(flashDriverBlock({ ...stock, replaced: true }), /修复/);
  assert.match(flashDriverBlock({ ...stock, driverFound: false, hasStockBackup: true }), /修复/);
  assert.match(flashDriverBlock({ ...stock, driverRepairRequired: true }), /修复/);
  const blocked = flashDriverBlock({ ...stock, installed: true, driverRepairRequired: true });
  assert.match(blocked, /SteamVR.*XJBHouse.*同时刷写.*已阻止/);
  assert.match(blocked, /「驱动」页.*「更新驱动」/);
  assert.equal(flashDriverBlock({ ...stock, installed: true, hasStockBackup: true }), '');
});

const current = {
  installed: true, driverFound: true, hasStockBackup: true, steamvrValid: true,
  steamvrRoot: 'C:/Steam/SteamVR', installedVersion: '1.3.6.05', driverOutdated: false,
  runningRuntimes: [], runtimeIds: [],
};

test('flash confirmation covers only the approved process instances', () => {
  const live = { ...current, runningRuntimes: ['vrserver.exe'], runtimeIds: ['vrserver.exe#104'] };
  assert.equal(flashPreflightBlock(live, live, live.runtimeIds), '');
  assert.equal(flashPreflightBlock(live, current, live.runtimeIds), '');
  assert.ok(flashPreflightBlock(live, live, ['vrserver.exe#103']));
  assert.ok(flashPreflightBlock(current, live));
  assert.ok(flashPreflightBlock(current, { ...live, runtimeIds: [] }));
  assert.ok(flashPreflightBlock(current, { ...current, runtimeIds: ['vrserver.exe#104'] }));
});

test('both preflight routes require the same valid installation after closing SteamVR', () => {
  for (const change of [
    { steamvrRoot: 'D:/SteamVR' }, { steamvrValid: false }, { driverFound: false },
    { hasStockBackup: false }, { installed: false }, { replaced: true }, { driverRepairRequired: true },
    { runningRuntimes: undefined },
  ]) {
    assert.ok(flashPreflightBlock(current, { ...current, ...change }), JSON.stringify(change));
  }
  assert.ok(flashPreflightBlock(current, null));
  const stock = { ...current, installed: false, installedVersion: '', hasStockBackup: false };
  assert.equal(flashPreflightBlock(stock, stock), '');
  const standalone = { ...stock, steamvrRoot: '', steamvrValid: false, driverFound: false };
  assert.equal(flashPreflightBlock(standalone, standalone), '');
});

test('driver update requires a fresh status with no remaining runtime and the expected release', () => {
  const before = { ...current, driverOutdated: true, installedVersion: '1.3.5' };
  const verify = status => flashAfterUpdateBlock(before, status, '1.3.6.05-dev');
  assert.equal(verify(current), '');
  assert.ok(verify(null));
  assert.ok(verify(before));
  for (const change of [
    { runningRuntimes: ['steam.exe'], runtimeIds: ['steam.exe#904'] },
    { runningRuntimes: undefined }, { steamvrRoot: 'D:/SteamVR' }, { steamvrValid: false },
    { installedVersion: '' }, { installedVersion: '1.3.6.04' }, { installedVersion: '1.3.7' },
    { installed: false }, { driverRepairRequired: true }, { driverFound: false },
  ]) assert.ok(verify({ ...current, ...change }), JSON.stringify(change));
});
