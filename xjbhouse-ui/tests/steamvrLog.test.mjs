import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSteamLog, splitImportedLog, eventEvidence, exportSteamReport } from '../src/lib/steamvrLog.ts';
import { SteamLogSession } from '../src/lib/steamvrLogSession.ts';
import { SteamLogClient } from '../src/lib/steamvrLogClient.ts';

const lines = [
  'Thu Dec 10 2026 23:58:00.000 [Info] - banner',
  'Thu Dec 10 2026 23:58:00.000 [Info] - vrserver 2.19.6 startup with PID=100, config=x',
  'Thu Dec 10 2026 23:58:01.000 [Info] - lighthouse: [INFO] LHR-12345678 activated as controller (Knuckles Left)',
  'Thu Dec 10 2026 23:58:02.000 [Info] - lighthouse: [INFO] LHR-12345678: connected on Doorman Dongle OHDG-0123456789ABCDEF slot 4',
  'Thu Dec 10 2026 23:58:03.000 [Info] - lighthouse: [INFO] LHB-11111111 seen by LHR-12345678 (mode 4)',
  'Thu Dec 10 2026 23:58:10.000 [Info] - lighthouse: [INFO] LHR-12345678: disconnected -> uninitialized',
  'Thu Dec 10 2026 23:58:11.000 [Info] - lighthouse: [INFO] LHR-12345678: uninitialized -> tracking',
  'Fri Dec 11 2026 00:00:00.000 [Info] - lighthouse: [WARN] LHR-12345678: Resetting tracking: no optical samples for 2000ms',
  'Fri Dec 11 2026 00:00:00.000 [Info] - lighthouse: [WARN] LHR-12345678: Resetting tracking: no optical samples for 2000ms',
  'Fri Dec 11 2026 00:00:00.001 [Info] - lighthouse: [WARN] LHR-12345678: coasting -> lost',
  'Fri Dec 11 2026 00:00:05.000 [Info] - lighthouse: [INFO] LHR-12345678: light diagnostics (10 s): 3 frames, 0 used, 3 too late for the filter (up to 176 ms behind it), 0 not used otherwise, 1 tracking resets; light behind the IMU median 301 ms, p95 304 ms, max 304 ms; 2501 IMU samples; processing 0.01 ms per pass, max 0.4 ms',
  'Fri Dec 11 2026 00:00:06.001 [Info] - lighthouse: [INFO] LHR-12345678: lost -> tracking',
  'Fri Dec 11 2026 00:00:10.000 [Info] - lighthouse: [INFO] Doorman Dongle OHDG-0123456789ABCDEF link (30 s): slot 4: loss 12.5%, 8.5 kB/s, drops 0.1/s, rssi -48/-46 dBm',
  'Fri Dec 11 2026 00:00:10.000 [Info] - lighthouse: [INFO] Doorman Dongle OHDG-0123456789ABCDEF channels (30 s): home 01F0, mask 00F0 (4/5 on), avg loss%: 2424=2 2429=off',
  'Fri Dec 11 2026 00:00:20.000 [Info] - lighthouse: [WARN] LHR-12345678: base 11111111: 20 well-lit frames rejected in a row (alternate base rotation over limit, 7 sensor rows; 11111111: correction 2.35 deg, limit 1.00 deg)',
  'Fri Dec 11 2026 00:00:30.000 [Info] - lighthouse: [INFO] LHR-12345678: disconnected from Doorman Dongle OHDG-0123456789ABCDEF slot 4',
  'Fri Dec 11 2026 00:00:34.000 [Info] - lighthouse: [INFO] LHR-12345678: connected on Doorman Dongle OHDG-0123456789ABCDEF slot 4',
  'Fri Dec 11 2026 00:01:00.000 [Info] - lighthouse: [INFO] Doorman Dongle OHDG-0123456789ABCDEF link (30 s): slot 4: loss 2.5%, 10.0 kB/s, drops 0.0/s, rssi -32/-31 dBm',
  'Fri Dec 11 2026 00:01:10.000 [Info] - VR server shutting down',
  'Fri Dec 11 2026 00:01:10.100 [Info] - lighthouse: [INFO] LHR-12345678: disconnected from Doorman Dongle OHDG-0123456789ABCDEF slot 4',
  'Fri Dec 11 2026 00:02:10.000 [Info] - vrserver 2.19.6 startup with PID=200, config=x',
  'Fri Dec 11 2026 00:02:11.000 [Info] - no data',
];
const session = splitImportedLog(lines.join('\r\n'))[0];

test('import returns metadata only, selects the original unsorted session and does not reuse local roles', async () => {
  const file = new File([lines.join('\r\n')], 'vrserver.txt');
  const client = new SteamLogSession();
  const listing = await client.run({ type: 'import', file });
  assert.deepEqual(listing.sessions.map(s => s.pid), [100, 200]);
  assert.equal(listing.sessions.some(s => 'text' in s), false);
  const opened = await client.run({ type: 'open', source: { file, index: 0 }, date: '2026-12-11' });
  assert.equal(opened.report.start, Date.parse('2026-12-11T00:00:00.000Z'));
  assert.equal(opened.report.rolesAreCurrent, false);
  assert.equal(opened.report.devices.find(d => d.serial === 'LHR-12345678').model, 'Knuckles Left');
  assert.equal(opened.report.lightWindows, 0);
  assert.equal(opened.report.shutdownDisconnects, 1);
  const next = await new SteamLogSession().run({ type: 'open', source: { file, index: 1 }, date: '' });
  assert.equal(next.session.pid, 200);
  assert.equal(next.report.resets, 0);
});

test('worker index preserves roles, pre-range slot ownership, event evidence and export on repeated filters', async () => {
  const { text, ...metadata } = session;
  const roles = { 'LHR-12345678': 'TrackerRole_Waist' };
  const client = new SteamLogSession();
  await client.run({ type: 'open', source: { name: 'vrserver.txt', data: { text, session: metadata, roles } }, date: '' });
  for (const [start, end] of [
    ['2026-12-10T23:59:38.000', '2026-12-11T00:00:10.000'],
    [session.start, '2026-12-11T00:00:05.000'],
    ['2026-12-11T00:00:02.000', session.end],
    [session.start, session.end],
  ]) {
    const { report } = await client.run({ type: 'range', start, end });
    const reference = analyzeSteamLog(text, metadata, roles, start, end);
    assert.deepEqual(report.events, reference.events);
    assert.deepEqual(report.channels, reference.channels);
    assert.equal(exportSteamReport(report, metadata, false), exportSteamReport(reference, metadata, false));
    assert.equal(report.devices.find(d => d.serial === 'LHR-12345678').role, 'TrackerRole_Waist');
    for (const [i, d] of report.devices.entries()) {
      assert.equal('lights' in d || 'links' in d, false);
      assert.equal(d.lightCount, reference.devices[i].lights.length);
      assert.equal(d.linkCount, reference.devices[i].links.length);
      assert.deepEqual(d.lossTrend, reference.devices[i].links.map(l => l.loss));
    }
  }
  await assert.rejects(client.run({ type: 'range', start: session.end, end: session.start }), /无效/);
  const recovered = await client.run({ type: 'range', start: session.start, end: session.end });
  assert.equal(recovered.report.events.find(e => e.kind === 'optical').recovery, 6);
});

test('compositor range includes pre-range PID mapping but excludes later counters and unrelated warnings', async () => {
  const text = [
    'Thu Dec 10 2026 23:59:50.000 [Info] - External connection from C:\\Test\\App.exe 123',
    'Thu Dec 10 2026 23:59:58.000 [Warning] - earlier warning',
    'Fri Dec 11 2026 00:00:00.000 [Info] - Cumulative stats for pid: 123',
    'Fri Dec 11 2026 00:00:00.100 [Info] - Total........ 300 presents. 0 dropped. 77 reprojected',
    'Fri Dec 11 2026 00:00:00.200 [Info] - Timed out. 9 total',
  ].join('\n');
  const { text: _, ...metadata } = splitImportedLog(text)[0];
  const client = new SteamLogSession();
  await client.run({ type: 'open', source: { name: 'vrcompositor.txt', data: { text, session: metadata, roles: {} } }, date: '' });
  const start = '2026-12-11T00:00:00.000', end = '2026-12-11T00:00:00.100';
  const { general } = await client.run({ type: 'range', start, end });
  assert.deepEqual(general, analyzeGeneralSteamLog(text, metadata, start, end));
  assert.equal(general.snapshots[0].application, 'App.exe');
  assert.equal(general.snapshots[0].timeoutCount, null);
  assert.equal(general.entries, 2);
});

test('disposing a pending worker rejects its request and a late reply cannot update the new client', async () => {
  const original = globalThis.Worker;
  let lastWorker;
  globalThis.Worker = class {
    constructor() { lastWorker = this; }
    postMessage() {}
    terminate() { this.stopped = true; }
  };
  try {
    const old = new SteamLogClient();
    const stale = old.run({ type: 'range', start: session.start, end: session.end });
    const reply = lastWorker.onmessage;
    old.dispose();
    assert.equal(lastWorker.stopped, true);
    await assert.rejects(stale, /取消/);
    const fresh = new SteamLogClient();
    const active = fresh.run({ type: 'range', start: session.start, end: session.end });
    reply({ data: { result: 'old' } });
    lastWorker.onmessage({ data: { result: 'new' } });
    assert.equal(await active, 'new');
    fresh.dispose();
  } finally {
    if (original === undefined) delete globalThis.Worker;
    else globalThis.Worker = original;
  }
});

test('reader still works if webview blocks worker startup', async () => {
  const original = globalThis.Worker;
  globalThis.Worker = class { constructor() { throw new Error('workers unavailable'); } };
  try {
    const client = new SteamLogClient();
    const file = new File([lines.join('\n')], 'vrserver.txt');
    const listing = await client.run({ type: 'import', file });
    assert.equal(listing.sessions.length, 2);
    const first = await client.run({ type: 'open', source: { file, index: 0 }, date: '' });
    assert.equal(first.report.resets, 1);
    const range = await client.run({ type: 'range', start: '2026-12-11T00:00:02.000', end: session.end });
    assert.equal(range.report.resets, 0);
    client.dispose();
  } finally {
    if (original === undefined) delete globalThis.Worker;
    else globalThis.Worker = original;
  }
});

test('CRLF, cross-midnight and multiple startup markers create real sessions', () => {
  const ss = splitImportedLog(lines.join('\r\n'));
  assert.equal(ss.length, 2);
  assert.equal(ss[0].start, '2026-12-10T23:58:00.000');
  assert.equal(ss[0].end, '2026-12-11T00:01:10.100');
  assert.equal(ss[0].pid, 100);
  assert.equal(ss[0].shutdown, true);
  assert.equal(ss[1].pid, 200);
});
test('tracking reset + duplicate row + lost transition count once; recovery uses state time', () => {
  const r = analyzeSteamLog(session.text, session);
  assert.equal(r.resets, 1); assert.equal(r.lost, 1); assert.equal(r.counts.optical, 1);
  assert.equal(r.counts.disconnect, 1); assert.equal(r.shutdownDisconnects, 1);
  const ev = r.events.find(e => e.kind === 'optical');
  assert.equal(ev.recovery, 6);
  assert.equal(ev.light.imu, 2501);
  assert.equal(ev.light.used, 0);
  assert.equal(ev.link.loss, 12.5);
  assert.match(eventEvidence(ev), /2501/);
  assert.equal(r.events.find(e => e.kind === 'disconnect').recovery, 4);
  assert.equal(r.bases[0].warnings, 1);
  assert.equal(r.channels[1].meanLoss, null);
  assert.equal(r.channels[1].off, 1);
});
test('unknown links are not attributed across slot reconnect and missing data remains null', () => {
  const r = analyzeSteamLog(session.text, session);
  assert.equal(r.unassignedLinkWindows, 1);
  const device = r.devices.find(d => d.serial === 'LHR-12345678');
  assert.equal(device.links.length, 1);
  assert.equal(device.meanLoss, 12.5);
  assert.equal(device.lightResets, 1);
  const unknown = r.devices.find(d => !d.serial.startsWith('LHR-'));
  assert.equal(unknown.meanLoss, 2.5);
  assert.equal(unknown.utilization, null);
});
test('partial range excludes earlier reset, shutdown and incomplete statistics windows', () => {
  const r = analyzeSteamLog(session.text, session, {}, '2026-12-11T00:00:02.000', '2026-12-11T00:00:10.000');
  assert.equal(r.resets, 0); assert.equal(r.lost, 0);
  assert.equal(r.lightWindows, 0); assert.equal(r.linkWindows, 0);
});
test('open loss is not confused with recovered pose; absence is not normal', () => {
  const r = analyzeSteamLog(session.text, session, {}, session.start, '2026-12-11T00:00:05.000');
  assert.equal(r.events.find(e => e.kind === 'optical').recovery, null);
  assert.equal(r.devices.find(d => d.serial === 'LHR-12345678').unresolved, 1);
  assert.equal(r.linkWindows, 0);
});
test('default export hides hardware identifiers', () => {
  const r = analyzeSteamLog(session.text, session);
  const exported = exportSteamReport(r, session);
  assert.doesNotMatch(exported, /12345678|11111111|0123456789ABCDEF/);
  assert.match(exportSteamReport(r, session, false), /LHR-12345678/);
});
test('a partial log with simultaneous tracking loss but no reset reason preserves unknown state', () => {
  const s = splitImportedLog([
    'Fri Dec 11 2026 00:00:00.000 [Info] - lighthouse: [WARN] LHR-11111111: tracking -> lost',
    'Fri Dec 11 2026 00:00:01.000 [Info] - lighthouse: [WARN] LHR-22222222: tracking -> lost',
    'Fri Dec 11 2026 00:00:02.000 [Info] - lighthouse: [WARN] LHR-33333333: tracking -> lost',
  ].join('\n'))[0];
  assert.equal(s.partial, true);
  const r = analyzeSteamLog(s.text, s);
  assert.equal(r.resets, 0);
  assert.equal(r.lost, 3);
  assert.equal(r.counts.tracking, 3);
  assert.equal(r.clusters.length, 1);
});

import { analyzeGeneralSteamLog, exportGeneralReport, logKind, reprojection } from '../src/lib/steamvrGeneralLog.ts';

test('all SteamVR process logs split by actual PID and files classify correctly', () => {
  const text = [
    'Thu Dec 10 2026 23:58:00.000 [Info] - vrcompositor 2.19.6 startup with PID=100, config=x',
    'Fri Dec 11 2026 00:01:00.000 [Info] - VR compositor shutting down',
    'Fri Dec 11 2026 00:02:10.000 [Info] - vrcompositor 2.19.6 startup with PID=999, config=x',
  ].join('\r\n');
  const sessions = splitImportedLog(text);
  assert.deepEqual(sessions.map(s => s.pid), [100,999]);
  assert.equal(sessions[0].shutdown,true);
  assert.equal(logKind('vrserver.previous.txt'),'tracking');
  assert.equal(logKind('vrcompositor.txt'),'compositor');
  assert.equal(logKind('vrclient_vrcompositor.txt'),'other');
  assert.equal(logKind('driver_vrlink.txt','Fri Dec 11 2026 00:00:00.000 [Info] - vrserver 2.19.6 startup with PID=1, config=x'),'other');
  assert.equal(logKind('user-export.log',text),'compositor');
  const client = splitImportedLog('Fri Dec 11 2026 00:02:10.000 [Info] - OVR Toolkit 2.19.6 startup with PID=200, config=x')[0];
  assert.equal(client.pid,200);
});
test('compositor cumulative snapshots retain app PID and are never summed', () => {
  const text = [
    'Thu Dec 10 2026 23:50:00.000 [Info] - vrcompositor 2.19.6 startup with PID=100, config=x',
    'Thu Dec 10 2026 23:50:05.000 [Info] - External connection from C:\\Private\\App.exe 999',
    'Fri Dec 11 2026 00:00:00.000 [Warning] - WaitForAcquire timed out (FAILED)',
    'Fri Dec 11 2026 00:00:00.000 [Warning] - WaitForAcquire timed out (FAILED)',
    'Fri Dec 11 2026 00:01:00.000 [Info] - Cumulative stats for pid: 999',
    'Fri Dec 11 2026 00:01:00.000 [Info] - Total..................100 presents.    0 dropped. 25 reprojected',
    'Fri Dec 11 2026 00:02:00.000 [Info] - Cumulative stats for pid: 999',
    'Fri Dec 11 2026 00:02:00.000 [Info] - Total..................200 presents.    0 dropped. 50 reprojected',
    'Fri Dec 11 2026 00:02:00.000 [Info] - Timed out.100 total.... 11880 presents.    0 dropped.   30 reprojected',
    'Fri Dec 11 2026 00:02:00.000 [Info] - Compositor Time........CPU: 0.481ms / GPU: 0.039ms',
    'Fri Dec 11 2026 00:02:00.000 [Info] - Game Info..............FPS Average Target 90  ApplicationTime CPU: 14.001ms / GPU: 13.585ms',
    'Fri Dec 11 2026 00:03:00.000 [Error] - Invalid path C:\\Private\\secret.txt',
  ].join('\r\n');
  const s = splitImportedLog(text)[0], r = analyzeGeneralSteamLog(text,s);
  assert.equal(r.snapshots.length,2);
  assert.equal(r.snapshots[1].application,'App.exe');
  assert.equal(r.snapshots[1].presents,200);
  assert.equal(reprojection(r.snapshots[1]),25);
  assert.equal(r.snapshots[1].appCpuMs,14.001);
  assert.equal(r.snapshots[1].timeoutCount,100);
  assert.equal(r.errors,1);
  assert.doesNotMatch(exportGeneralReport(r,s,'compositor'),/Private|App\.exe|secret/);
  assert.match(exportGeneralReport(r,s,'compositor',false),/Private/);
  const date = analyzeGeneralSteamLog(text,s,'2026-12-11T00:01:30.000','2026-12-11T00:02:59.999');
  assert.equal(date.snapshots.length,1);
  assert.equal(date.snapshots[0].application,'App.exe');
  assert.equal(date.warnings,0);
});

test('startup separator lines do not lengthen previous app sessions', () => {
  const sessions = splitImportedLog([
    'Thu Dec 10 2026 23:58:00.000 [Info] - vrcompositor 2.19.6 startup with PID=1, config=x',
    'Thu Dec 10 2026 23:59:00.000 [Info] - last actual record',
    'Fri Dec 11 2026 09:00:00.000 [Info] - //=================================',
    'Fri Dec 11 2026 09:00:00.000 [Info] - ===================================',
    'Fri Dec 11 2026 09:00:00.000 [Info] - vrcompositor 2.19.6 startup with PID=2, config=x',
  ].join('\r\n'));
  assert.equal(sessions.length,2);
  assert.equal(sessions[0].end,'2026-12-10T23:59:00.000');
  assert.equal(sessions[1].start,'2026-12-11T09:00:00.000');
});

test('own driver wall clock and duplicate serial prefixes preserve real tracking events', () => {
  const text = [
    '2026-12-10 23:58:00.000 [INFO] host frame: ready',
    '2026-12-10 23:58:00.003 [INFO] openhouse 1.3.6.02: liblh session started (live USB)',
    '2026-12-10 23:58:01.000 [INFO] LHR-12345678: LHR-12345678 activated as controller (Knuckles Left)',
    '2026-12-10 23:58:02.000 [INFO] LHR-12345678: connected on Doorman Dongle OHDG-0123456789ABCDEF slot 4',
    '2026-12-11 00:00:00.000 [WARN] LHR-12345678: LHR-12345678: Resetting tracking: no optical samples for 2000ms',
    '2026-12-11 00:00:00.001 [WARN] LHR-12345678: LHR-12345678: coasting -> lost',
    '2026-12-11 00:00:06.001 [INFO] LHR-12345678: LHR-12345678: lost -> tracking',
    '2026-12-11 00:00:10.000 [INFO] SteamVR entering standby',
    '2026-12-11 00:00:10.001 [INFO] LHR-12345678: disconnected from Doorman Dongle OHDG-0123456789ABCDEF slot 4',
    '2026-12-11 00:01:00.000 [INFO] SteamVR leaving standby',
    '2026-12-11 00:01:01.000 [INFO] LHR-12345678: connected on Doorman Dongle OHDG-0123456789ABCDEF slot 4',
    '2026-12-11 00:01:05.000 [INFO] LHR-12345678: disconnected from Doorman Dongle OHDG-0123456789ABCDEF slot 4',
  ].join('\r\n');
  const [s,...rest] = splitImportedLog(text);
  assert.equal(rest.length,0);
  assert.equal(s.driver,true);
  assert.equal(s.version,'1.3.6.02');
  assert.equal(s.start,'2026-12-10T23:58:00.000');
  assert.equal(s.partial,false); assert.equal(s.shutdown,false);
  const r = analyzeSteamLog(s.text,s);
  assert.equal(r.counts.optical,1);
  assert.equal(r.resets,1);
  assert.equal(r.lost,1);
  assert.equal(r.events.find(e=>e.kind==='optical').recovery,6);
  assert.equal(r.counts.disconnect,1);
  assert.equal(r.shutdownDisconnects,1);
  assert.equal(r.devices.find(d=>d.serial==='LHR-12345678').model,'Knuckles Left');
  assert.match(exportSteamReport(r,s),/XJBHouse 驱动版本：1\.3\.6\.02/);
  assert.equal(logKind('openhouse.previous.txt'),'tracking');
  assert.equal(logKind('renamed.log',text),'tracking');
});
test('connected data starvation uses one episode and reported duration, not RF cause', () => {
  const text = [
    '2026-12-02 01:15:00.000 [INFO] openhouse 1.0.4-c500611: liblh session started (live USB)',
    '2026-12-02 01:15:00.010 [INFO] LHR-12345678: connected on Doorman Dongle OHDG-0123456789ABCDEF slot 4',
    '2026-12-02 01:15:03.000 [WARN] Doorman Dongle OHDG-0123456789ABCDEF slot 4 (LHR-12345678): connected but no data for 3 s; polls 5000',
    '2026-12-02 01:15:06.000 [WARN] Doorman Dongle OHDG-0123456789ABCDEF slot 4 (LHR-12345678): still no data at 6 s, last 3 s: polls 255; making it rejoin',
    '2026-12-02 01:15:20.000 [WARN] Doorman Dongle OHDG-0123456789ABCDEF slot 4 (LHR-12345678): still connected with no data after the rejoin; polls 200',
    '2026-12-02 01:15:25.000 [WARN] Doorman Dongle OHDG-0123456789ABCDEF slot 4: data back after 25 s',
    '2026-12-02 01:16:00.000 [WARN] Doorman Dongle OHDG-0123456789ABCDEF slot 4 (LHR-12345678): connected but no data for 3 s; polls 5000',
  ].join('\n');
  const s=splitImportedLog(text)[0], r=analyzeSteamLog(s.text,s);
  assert.equal(r.counts.signal,2); assert.equal(r.counts.disconnect,0);
  const events=r.events.filter(e=>e.kind==='signal');
  assert.equal(events[0].radioGapSeconds,25);
  assert.equal(events[0].recoveredAt-events[0].time,22000);
  assert.equal(events[0].recovery,null);
  assert.equal(events[1].radioGapSeconds,3);
  assert.equal(events[1].recoveredAt,null);
  assert.match(eventEvidence(events[0]),/25 s/);
  assert.match(eventEvidence(events[1]),/至少 3 s/);
});

test('coasting interval is not counted as a full optical reset or lost state', () => {
  const text = [
    '2026-12-11 00:00:00.000 [INFO] openhouse 1.3.6.02: liblh session started (live USB)',
    '2026-12-11 00:00:01.000 [INFO] LHR-12345678: LHR-12345678: coasting interval: 160 ms, ended in tracking',
    '2026-12-11 00:00:02.000 [INFO] LHR-12345678: LHR-12345678: coasting interval: 1500 ms, ended in lost',
    '2026-12-11 00:00:02.000 [WARN] LHR-12345678: LHR-12345678: coasting -> lost',
  ].join('\n');
  const session=splitImportedLog(text)[0], r=analyzeSteamLog(session.text,session);
  assert.equal(r.counts.coast,2);
  assert.equal(r.counts.optical,0);
  assert.equal(r.resets,0); assert.equal(r.lost,1);
  assert.equal(r.events.find(e=>e.kind==='coast').coastingMs,160);
});
test('bounded coasting summary retains event count and duration without inflating full loss', () => {
  const text = [
    '2026-12-11 00:00:00.000 [INFO] openhouse 1.3.6.02: liblh session started (live USB)',
    '2026-12-11 00:00:12.000 [INFO] LHR-12345678: LHR-12345678: coasting diagnostics (10000 ms): 5 intervals, total 2700 ms, max 1500 ms, ended tracking 4, lost 1',
    '2026-12-11 00:00:13.000 [WARN] LHR-12345678: LHR-12345678: coasting -> lost',
  ].join('\n');
  const s=splitImportedLog(text)[0], r=analyzeSteamLog(s.text,s);
  assert.equal(r.counts.coast,5);
  assert.equal(r.devices[0].counts.coast,5);
  assert.equal(r.lost,1); assert.equal(r.resets,0);
  const ev=r.events.find(e=>e.kind==='coast');
  assert.equal(ev.coastingMs,1500); assert.equal(ev.coastingTotalMs,2700);
  const partial=analyzeSteamLog(s.text,s,{},'2026-12-11T00:00:05.000','2026-12-11T00:00:13.000');
  assert.equal(partial.counts.coast,0);
});
