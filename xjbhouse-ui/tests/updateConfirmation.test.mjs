import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planUpdate, updatePrompt, verifyUpdatePlan } from '../src/lib/updateConfirmation.ts';

const base = {
  steamvrRoot: 'test', steamvrValid: true, driverFound: true,
  installed: true, replaced: false, hasStockBackup: true,
  runningRuntimes: ['steam.exe', 'vrserver.exe'],
};

test('every desktop release synchronizes existing drivers, even if already current', () => {
  for (const driverOutdated of [true, false]) {
    const plan = planUpdate('desktop', '1.4', { ...base, driverOutdated });
    assert.equal(plan.driverRoot, 'test');
    assert.equal(plan.confirmed, undefined);
    const prompt = updatePrompt(plan);
    assert.match(prompt.scope, /同步更新桌面程序和 XJB 定位驱动/);
    assert.match(prompt.warning, /强制关闭 Steam、SteamVR.*游戏将退出.*未保存/);
    assert.equal(prompt.cancelLabel, '稍后更新');
  }
});

test('approval shrinks on manual exit and rejects a different host, driver or path', () => {
  const plan = planUpdate('desktop', '1.4', base);
  const approval = verifyUpdatePlan(plan, { ...base, runningRuntimes: [] });
  assert.equal(approval.confirmed, true);
  assert.deepEqual(approval.approvedRuntimes, []);
  for (const change of [
    { runningRuntimes: ['vrmonitor.exe'] }, { installed: false, replaced: true },
    { steamvrRoot: 'elsewhere' }, { hasStockBackup: false }, { driverFound: false },
    { steamvrValid: false }, { runningRuntimes: null },
  ]) assert.throws(() => verifyUpdatePlan(plan, { ...base, ...change }));
});

test('a restarted SteamVR with the same name needs a fresh confirmation', () => {
  const initial = { ...base, runtimeIds: ['steam.exe#1', 'vrserver.exe#7'] };
  const plan = planUpdate('desktop', '1.4', initial);
  assert.throws(() => verifyUpdatePlan(plan, { ...base, runtimeIds: ['steam.exe#1', 'vrserver.exe#8'] }));
  assert.deepEqual(verifyUpdatePlan(plan, initial).approvedRuntimes, initial.runtimeIds);
});

test('covered installation is explicit, a standalone application keeps the original driver', () => {
  const st = { ...base, installed: false, replaced: true };
  const repair = planUpdate('desktop', '1.4', st);
  assert.match(updatePrompt(repair).recovery, /备份当前原厂驱动/);
  assert.throws(() => planUpdate('desktop', '1.4', { ...st, hasStockBackup: false }));
  const standalone = planUpdate('desktop', '1.4', { ...st, replaced: false, hasStockBackup: false });
  assert.equal(standalone.driverRoot, null);
  assert.deepEqual(standalone.approvedRuntimes, []);
  assert.equal(updatePrompt(standalone).warning, '');
});

test('banner sync and standalone close both explain forced game exit', () => {
  for (const action of ['driver', 'close']) {
    const text = updatePrompt(planUpdate(action, '', base));
    assert.match(text.warning, /当前 VR 游戏将退出/);
    assert.doesNotMatch(text.warning, /验签/);
    assert.match(text.confirmLabel, /关闭/);
  }
});
