import test from 'node:test';
import assert from 'node:assert/strict';
import { createJobObserver, JOB_BUSY } from '../src/lib/jobObserver.ts';

const immediate = { delay: async () => {} };
const ignore = () => {};
const running = {
  jobId: 7, logOffset: 0, logs: ['begin'], running: true, finished: false, ok: false,
  statusText: 'writing', error: '', progress: 0.25,
};
const done = {
  ...running, running: false, finished: true, ok: true, progress: 1, logs: ['begin', 'done'],
};
const idle = {
  ...running, running: false, finished: false, statusText: '', progress: 0, jobId: 0, logs: [],
};

test('one command and one poll loop serve all views, with complete progress and exactly-once logs', async () => {
  const params = [];
  const observer = createJobObserver(async query => {
    params.push(query);
    if (params.length === 1) return { ...running, logOffset: 1, logs: ['writing'] };
    return { ...done, logOffset: 2, logs: ['done'] };
  }, immediate);
  let starts = 0;
  const start = async () => { starts++; return running; };
  const updates = [];
  const first = observer.run(start, value => updates.push(value));
  const subscribers = Array.from({ length: 32 }, () => observer.observe(ignore));
  await assert.rejects(observer.run(start, ignore), { message: JOB_BUSY });
  const results = await Promise.all([first, ...subscribers]);
  assert.equal(starts, 1);
  assert.deepEqual(params, [{ jobId: 7, logOffset: 1 }, { jobId: 7, logOffset: 2 }]);
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1].logs, ['begin', 'writing']);
  for (const result of results) assert.deepEqual(result.logs, ['begin', 'writing', 'done']);
  assert.equal(observer.busy, false);
});

test('legacy bridges use full snapshots, and immediate failure remains a failure', async () => {
  const legacy = ({ jobId, logOffset, ...status }) => status;
  const requests = [];
  const observer = createJobObserver(async query => {
    requests.push(query);
    return legacy(done);
  }, immediate);
  assert.deepEqual(await observer.run(async () => legacy(running), ignore), legacy(done));
  const failure = { ...done, jobId: 8, ok: false, error: 'failed' };
  assert.deepEqual(await observer.run(async () => failure, ignore), failure);
  assert.deepEqual(requests, [{}]);
});

test('an unsupported read-only probe ends after three failures, without inventing a running job', async () => {
  let reads = 0;
  let updates = 0;
  const observer = createJobObserver(async () => {
    reads++;
    throw new Error('no job.status');
  }, immediate);
  await assert.rejects(observer.observe(() => updates++), /无法查询/);
  assert.equal(reads, 3);
  assert.equal(updates, 0);
  assert.equal(observer.busy, false);
});

test('page load ignores old terminal results but follows an already-running operation through outages', async () => {
  let reads = 0;
  const observer = createJobObserver(async () => {
    reads++;
    if (reads === 1) return done;
    if (reads === 2) return running;
    if (reads <= 18) throw new Error('temporarily offline');
    return done;
  }, immediate);
  assert.equal(await observer.observe(ignore), null);
  const updates = [];
  assert.deepEqual(await observer.observe(update => updates.push(update)), done);
  assert.equal(reads, 19);
  assert.equal(updates.length, 2);
  assert.match(updates[1].statusText, /正在重试查询.*请勿拔出设备/);
  assert.ok(updates.every(u => u.running && !u.ok && !u.finished));
});

test('invalid replies, log gaps and a transient idle response retain the guard and recover with full logs', async () => {
  const requests = [];
  const replies = [null, { ...done, running: true }, { ...done, ok: 'false' },
    { ...done, jobId: -1 }, { ...running, logOffset: 9 }, idle, { ...running, logs: ['begin', 'more'] },
    { ...done, logOffset: 2, logs: ['done'] }];
  const observer = createJobObserver(async params => {
    requests.push(params);
    return replies.shift() ?? null;
  }, immediate);
  const progress = [];
  const result = await observer.run(async () => running, update => progress.push(update));
  assert.deepEqual(result.logs, ['begin', 'more', 'done']);
  assert.deepEqual(requests[0], { jobId: 7, logOffset: 1 });
  assert.deepEqual(requests.slice(1, -1), Array(6).fill({}));
  assert.deepEqual(requests.at(-1), { jobId: 7, logOffset: 2 });
  assert.equal(progress.length, 3);
  assert.ok(progress.every(u => u.running && !u.finished && !u.ok));
});

test('a hung read times out without retrying the hardware command or applying a late result', async () => {
  let release;
  let starts = 0;
  let reads = 0;
  const observer = createJobObserver(async () => {
    if (++reads === 1) return new Promise(resolve => { release = resolve; });
    return { ...done, ok: false, error: 'device error' };
  }, { ...immediate, readTimeout: 5 });
  const updates = [];
  const result = await observer.run(async () => { starts++; return running; }, update => updates.push(update));
  release(done);
  await Promise.resolve();
  assert.equal(starts, 1);
  assert.equal(reads, 2);
  assert.equal(result.ok, false);
  assert.equal(updates.length, 2);
  assert.equal(observer.busy, false);
});

test('a view taking over observation receives the last progress, empty log deltas cause no redraw', async () => {
  let reads = 0;
  const updates = [];
  const takeover = [];
  let background;
  const observer = createJobObserver(async () => {
    if (++reads === 1) {
      background = observer.observe(u => takeover.push(u));
      return { ...running, logOffset: 1, logs: [] };
    }
    return done;
  }, immediate);
  assert.deepEqual(await observer.run(async () => running, u => updates.push(u)), done);
  assert.deepEqual(await background, done);
  assert.deepEqual(updates, [running]);
  assert.deepEqual(takeover, [running]);
  assert.equal(reads, 2);
});

test('three confirmed idle responses yield an unconfirmed outcome, followed by normal operation', async () => {
  let reads = 0;
  const observer = createJobObserver(async () => { reads++; return idle; }, immediate);
  await assert.rejects(observer.run(async () => running, ignore), /未收到本次任务/);
  assert.equal(reads, 3);
  assert.equal(observer.busy, false);
  assert.deepEqual(await observer.run(async () => done, ignore), done);
});

test('a replacement job cannot supply success, failure, or logs for a prior command', async () => {
  const other = { ...done, jobId: 8, logs: ['foreign'] };
  const replies = [{ ...running, jobId: 8, logs: ['foreign'] }, other, other, null, other, other, other];
  const observer = createJobObserver(async () => replies.shift(), immediate);
  const progress = [];
  await assert.rejects(observer.run(async () => running, u => progress.push(u)), /未收到本次任务/);
  assert.equal(replies.length, 0);
  assert.ok(progress.every(u => u.running && !u.finished && !u.logs.includes('foreign')));
  assert.equal(observer.busy, false);
  assert.deepEqual(await observer.run(async () => other, ignore), other);
});

test('a lost acknowledgement never reissues the start or claims a later success', async () => {
  let starts = 0;
  const replies = [null, running, running, done, done, done];
  const observer = createJobObserver(async () => replies.shift(), immediate);
  await assert.rejects(
    observer.run(async () => { starts++; throw new Error('lost acknowledgement'); }, ignore),
    /lost acknowledgement/,
  );
  assert.equal(starts, 1);
  assert.equal(replies.length, 0);
  assert.equal(observer.busy, false);
});

test('1000 simulated starts with cross-view contention, transient transport faults and mixed terminal status', async () => {
  let starts = 0;
  let duplicateStarts = 0;
  for (let id = 1; id <= 1000; id++) {
    let reads = 0;
    const observer = createJobObserver(async () => {
      reads++;
      if (reads <= id % 5) throw new Error('busy');
      if (reads === id % 5 + 1) return { ...running, jobId: id };
      return { ...done, jobId: id, ok: id % 2 === 0 };
    }, immediate);
    const first = observer.run(async () => { starts++; return { ...running, jobId: id }; }, ignore);
    const contender = observer.run(async () => { duplicateStarts++; return running; }, ignore);
    const background = observer.observe(ignore);
    await assert.rejects(contender, { message: JOB_BUSY });
    const result = await first;
    assert.equal(await background, result);
    assert.equal(result.jobId, id);
    assert.equal(result.ok, id % 2 === 0);
    assert.equal(observer.busy, false);
  }
  assert.equal(starts, 1000);
  assert.equal(duplicateStarts, 0);
});
