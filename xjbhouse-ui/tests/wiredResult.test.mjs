import test from 'node:test';
import assert from 'node:assert/strict';
import { wiredResult, wiredSelection } from '../src/lib/wiredResult.ts';

const dm = 0x6a00002e;
const stock = 0x5d27b2a9;
const a = { serial: 'LHR-01234567', pid: 0x2300, hwid: 0x84020109, packagedRadioVersion: dm };
const b = { ...a, serial: 'LHR-76543210' };
const restore = { restore: true, ...wiredSelection([a]) };
const complete = { running: false, finished: true, ok: true, error: '', statusText: 'Done', logs: [] };
const verified = { ...a, restore: true, expected: stock, observed: stock, state: 'verified' };

test('a successful updater exit alone cannot trigger restore cleanup', () => {
  for (const checks of [undefined, [], [null], [verified, verified],
      ...[{ pid: 0x2301 }, { hwid: 0 }, { serial: b.serial }, { restore: false },
        { expected: dm, observed: dm }, { expected: 0, observed: 0 },
        { state: 'pending' }, { observed: dm }].map(c => [{ ...verified, ...c }])]) {
    const result = wiredResult({ ...complete, wiredChecks: checks }, restore);
    assert.equal(result.ok, false);
    assert.equal(result.wiredOutcome, 'pending');
  }
});

test('restore distinguishes old version, unknown, confirmed and updater error', () => {
  const old = { ...verified, observed: dm, state: 'mismatch' };
  const result = wiredResult({ ...complete, ok: false, wiredChecks: [old] }, restore);
  assert.equal(result.wiredOutcome, 'mismatch');
  assert.match(result.error, /未生效/);
  assert.equal(result.ok, false);
  const pending = { ...verified, observed: 0, state: 'pending' };
  assert.equal(wiredResult({ ...complete, ok: false, wiredChecks: [pending] }, restore).wiredOutcome, 'pending');
  const failure = { ...complete, ok: false, error: 'wrong mode' };
  assert.equal(wiredResult(failure, restore), failure);
  const ok = wiredResult({ ...complete, wiredChecks: [verified] }, restore);
  assert.equal(ok.ok, true);
  assert.equal(ok.wiredOutcome, 'verified');
});

test('guide validates all selected devices and the packaged Doorman version', () => {
  const request = { restore: false, ...wiredSelection([a, b]) };
  assert.deepEqual(request.serials, [a.serial, b.serial]);
  const checks = [a, b].map(t => ({ ...t, expected: dm, observed: dm, restore: false, state: 'verified' }));
  const outcome = wiredChecks => wiredResult({ ...complete, wiredChecks }, request);
  assert.equal(outcome(checks).wiredOutcome, 'verified');
  assert.equal(outcome(checks.slice(0, 1)).ok, false);
  assert.equal(outcome([checks[0], checks[0]]).ok, false);
  assert.equal(outcome([checks[0], { ...checks[1], expected: dm - 1, observed: dm - 1 }]).ok, false);
  assert.equal(outcome([{ ...checks[0], state: 'mismatch', observed: stock }]).wiredOutcome, 'mismatch');
  for (const state of ['mismatch', 'pending']) {
    const first = { ...checks[0], state, observed: state === 'mismatch' ? stock : 0 };
    const mixed = wiredResult({ ...complete, ok: false, wiredChecks: [first, checks[1]] }, request);
    assert.equal(mixed.wiredOutcome, state);
    assert.ok(mixed.error.includes(a.serial));
    assert.equal(mixed.ok, false);
  }
  assert.equal(wiredResult({ ...complete, ok: false, wiredChecks: checks, error: 'interrupted' }, request).ok, false);
});
