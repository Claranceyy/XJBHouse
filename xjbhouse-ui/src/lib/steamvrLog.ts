// Pure, deterministic XJBHouse / SteamVR wall-clock log analysis. All IO stays in the Tauri adapter.
// A logged event is evidence of a symptom, not proof of its physical cause.
export interface SteamSession {
  start: string; end: string; pid: number | null; version: string | null;
  shutdown: boolean; partial: boolean; driver?: boolean;
}
export interface SteamLogFile {
  name: string; path: string; bytes: number; sessions: SteamSession[]; error: string | null;
}
export type LogOrigin = 'xjbhouse' | 'legacy' | 'steamvr';
export interface SteamLogListing {
  origin: LogOrigin;
  directory: string | null; files: SteamLogFile[]; roles: Record<string, string>;
}
export interface SelectedSteamLog {
  session: SteamSession; text: string; roles: Record<string, string>;
}
export type EventKind = 'optical' | 'position' | 'imu' | 'tracking' | 'disconnect' | 'signal' | 'coast' | 'base';
export const eventNames: Record<EventKind, string> = {
  optical: '无光学样本', position: '位置越界', imu: 'IMU / 对齐异常',
  tracking: '其他追踪异常', disconnect: '通信断开', signal: '已连接但数据中断', coast: '惯性续追区间', base: '基站解算警告',
};
export interface LightWindow {
  time: number; seconds: number; frames: number; used: number; late: number;
  lateMax: number; other: number; resets: number; medianMs: number; p95Ms: number;
  maxMs: number; imu: number; processingMs: number; processingMaxMs: number;
}
export interface LinkWindow {
  time: number; seconds: number; dongle: string; slot: number; loss: number;
  kbps: number; drops: number; rssiDongle: number; rssiDevice: number;
}
export interface LogEvent {
  time: number; serial: string; kind: EventKind; detail: string; raw: string;
  recovery: number | null; recoveredAt: number | null; stateLost: boolean; reset: boolean;
  opticalGapMs: number | null; radioGapSeconds?: number; coastingMs?: number; coastingCount?: number; coastingTotalMs?: number; base?: string; link?: LinkWindow; light?: LightWindow;
}
export interface DeviceSummary {
  serial: string; model: string | null; role: string | null; slots: string[];
  counts: Record<EventKind, number>; resets: number; lost: number; recoveries: number;
  unresolved: number; longestRecovery: number | null; totalRecovery: number;
  lights: LightWindow[]; links: LinkWindow[];
  lightFrames: number; lightUsed: number; lightLate: number; lightOther: number;
  lightResets: number; lightSeconds: number; imuSamples: number;
  utilization: number | null; imuHz: number | null; lightP95Max: number | null;
  lightLateMax: number | null; meanLoss: number | null; peakLoss: number | null; highLossWindows: number;
  meanKbps: number | null; peakDrops: number | null; rssiDongle: [number, number] | null;
  rssiDevice: [number, number] | null;
}
export interface BaseSummary {
  id: string; seenBy: string[]; warnedDevices: string[]; warnings: number;
}
export interface ChannelSummary {
  dongle: string; frequency: number; windows: number; off: number;
  samples: number; meanLoss: number | null; worstLoss: number | null;
}
export interface Cluster { start: number; end: number; serials: string[]; }
export interface SteamReport {
  start: number; end: number; devices: DeviceSummary[]; counts: Record<EventKind, number>;
  resets: number; lost: number; events: LogEvent[]; bases: BaseSummary[]; channels: ChannelSummary[];
  clusters: Cluster[]; shutdownDisconnects: number; unassignedLinkWindows: number;
  lightWindows: number; linkWindows: number; highLossWindows: number; roomUnsettled: number;
  roomSettled: number; recognizedLines: number; rolesAreCurrent: boolean; suggestions: string[];
}

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
export function parseLogTime(line: string): number | null {
  const iso = /^(?:\uFEFF)?(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\b/.exec(line);
  if (iso) {
    const [y, month, d, h, min, sec, ms] = iso.slice(1).map(Number);
    if (y < 2000 || month < 1 || month > 12 || d < 1 || d > 31 || h > 23 || min > 59 || sec > 59) return null;
    const time = Date.UTC(y, month - 1, d, h, min, sec, ms);
    return new Date(time).getUTCDate() === d ? time : null;
  }
  const m = /^(?:\uFEFF)?(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})\b/.exec(line);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]), d = +m[2], y = +m[3], h = +m[4], min = +m[5], s = +m[6];
  if (month < 0 || y < 2000 || d < 1 || d > 31 || h > 23 || min > 59 || s > 59) return null;
  const time = Date.UTC(y, month, d, h, min, s, +m[7]);
  return new Date(time).getUTCDate() === d ? time : null;
}
export const formatWall = (time: number) => new Date(time).toISOString().slice(0, 23);
export const wallNumber = (time: string) => Date.parse(time + (time.endsWith('Z') ? '' : 'Z'));
export const formatLogTime = (time: string | number, seconds = true) =>
  (typeof time === 'number' ? formatWall(time) : time).replace('T', ' ').slice(0, seconds ? 19 : 16);

// The driver's own log includes an optional serial field in front of the message.
// When the message already begins with that same serial, remove just the duplicate.
export function driverPayload(line: string): string | null {
  const steam = / - lighthouse:\s*(?:\[[A-Z]+\]\s*)?(.*)$/.exec(line)?.[1];
  if (steam !== undefined) return steam.trim();
  const driver = /^(?:\uFEFF)?\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\s+\[[A-Z]+\]\s+(.*)$/.exec(line)?.[1];
  if (driver === undefined) return null;
  return driver.trim().replace(/^((?:LHR|LHB)-[\da-f]+):\s+(?=\1(?::|\s))/i, '');
}
function ownDriverLine(line: string): boolean {
  return /^(?:\uFEFF)?\d{4}-\d{2}-\d{2} /.test(line);
}
function ownDriverVersion(line: string): string | null {
  return ownDriverLine(line) ? /^\[[A-Z]+\]\s+(?:openhouse|xjbhouse) (\d\S*): liblh session started/.exec(line.slice(line.indexOf('[')))?.[1] ?? null : null;
}
export interface ImportedSession extends SteamSession { text: string; }
// Import path for a user-selected local file; mirror the native session split.
export function splitImportedLog(text: string): ImportedSession[] {
  const result: ImportedSession[] = [];
  let current: Omit<ImportedSession, 'text'> | null = null, first = 0;
  const lines = text.split(/\r?\n/);
  function finish(end: number) {
    if (current) result.push({ ...current, text: lines.slice(first, end).join('\n') });
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], time = parseLogTime(line);
    // The separators immediately before a new process startup belong to that startup.
    if (/ - (?:\/\/)?=+\s*$/.test(line)) continue;
    if (time === null) continue;
    const stamp = formatWall(time);
    const driver = ownDriverLine(line), version = ownDriverVersion(line);
    const m = / - .+? (\d\S*\.\S*) startup with PID=(\d+)/.exec(line);
    if (m) {
      if (current && (current.pid !== null || current.start !== stamp || current.end !== stamp)) finish(i);
      current = { start: stamp, end: stamp, pid: +m[2], version: m[1], shutdown: false, partial: false, driver: false };
      first = i;
    }
    if (version && current?.driver && !current.partial) { finish(i); current = null; }
    if (!current) {
      current = { start: stamp, end: stamp, pid: null, version: null, shutdown: false, partial: true, driver };
      first = i;
    }
    if (version) { current.version = version; current.partial = false; }
    current.end = stamp;
    if ((line.includes(' - VR server shutting down') || line.includes(' - VR compositor shutting down'))) current.shutdown = true;
    if (driver) {
      const message = driverPayload(line);
      if (message === 'SteamVR entering standby' || message?.startsWith('shutdown took ')) current.shutdown = true;
      if (message === 'SteamVR leaving standby') current.shutdown = false;
    }
  }
  finish(lines.length);
  return result;
}

const counts = (): Record<EventKind, number> => ({ optical: 0, position: 0, imu: 0, tracking: 0, disconnect: 0, signal: 0, coast: 0, base: 0 });
const makeDevice = (serial: string): DeviceSummary => ({
  serial, model: null, role: null, slots: [], counts: counts(), resets: 0, lost: 0, recoveries: 0,
  unresolved: 0, longestRecovery: null, totalRecovery: 0, lights: [], links: [],
  lightFrames: 0, lightUsed: 0, lightLate: 0, lightOther: 0, lightResets: 0, lightSeconds: 0, imuSamples: 0,
  utilization: null, imuHz: null, lightP95Max: null, lightLateMax: null, meanLoss: null,
  peakLoss: null, highLossWindows: 0, meanKbps: null, peakDrops: null, rssiDongle: null, rssiDevice: null,
});

const rolesZh: Record<string, string> = {
  Waist: '腰部', Chest: '胸部', LeftFoot: '左脚', RightFoot: '右脚',
  LeftKnee: '左膝', RightKnee: '右膝', LeftShoulder: '左肩', RightShoulder: '右肩',
  LeftElbow: '左肘', RightElbow: '右肘', LeftWrist: '左腕', RightWrist: '右腕',
  LeftAnkle: '左踝', RightAnkle: '右踝', LeftHand: '左手', RightHand: '右手',
  Camera: '相机', Keyboard: '键盘', Handed: '手部', Head: '头部', Disabled: '禁用',
};
export function deviceLabel(d: Pick<DeviceSummary, 'serial' | 'model' | 'role'>): string {
  if (!d.serial.startsWith('LHR-')) return '未关联 ' + (d.serial.split(' / ').pop() ?? 'Slot');
  if (d.model === 'Knuckles Left') return '左手柄';
  if (d.model === 'Knuckles Right') return '右手柄';
  if (d.role) return (rolesZh[d.role.replace(/^TrackerRole_/, '')] ?? d.role.replace(/^TrackerRole_/, '')) + '（当前角色）';
  return d.model ?? d.serial;
}
function within<T extends { time: number; seconds: number }>(windows: T[], time: number): T | undefined {
  // These are interval summaries, not instantaneous RF/optical readings.
  return windows.find(w => w.time >= time && w.time - w.seconds * 1000 <= time);
}
function resetKind(reason: string): EventKind {
  if (/no optical samples/i.test(reason)) return 'optical';
  if (/position out of bounds/i.test(reason)) return 'position';
  if (/\bIMU\b/i.test(reason)) return 'imu';
  return 'tracking';
}
function clusterEvents(events: LogEvent[]): Cluster[] {
  const candidates = events.filter(e => e.kind !== 'base' && (e.reset || e.stateLost || e.kind === 'disconnect' || e.kind === 'signal'));
  const groups: Cluster[] = [];
  for (let i = 0; i < candidates.length;) {
    let j = i;
    while (j + 1 < candidates.length && candidates[j + 1].time - candidates[i].time <= 3000) j++;
    const serials = [...new Set(candidates.slice(i, j + 1).map(e => e.serial))];
    if (serials.length >= 3) {
      groups.push({ start: candidates[i].time, end: candidates[j].time, serials });
      i = j + 1;
    } else i++;
  }
  return groups;
}

type TrackingRow =
  | { type: 'shutdown'; time: number }
  | { type: 'message'; time: number; payload: string; raw: string }
  | { type: 'light'; time: number; serial: string; window: LightWindow }
  | { type: 'link'; time: number; seconds: number; windows: LinkWindow[] }
  | { type: 'channels'; time: number; seconds: number; dongle: string; samples: [string, string][] };

// Decode the high-volume periodic records once. Leave all transitions in their
// original order, including pre-range pairs, standby, loss and recovery markers.
export function indexSteamLog(text: string): TrackingRow[] {
  const rows: TrackingRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const time = parseLogTime(line);
    if (time === null) continue;
    if (line.includes(' - VR server shutting down') || line.includes(' - VR compositor shutting down')) {
      rows.push({ type: 'shutdown', time });
      continue;
    }
    const payload = driverPayload(line);
    if (!payload) continue;
    const device = /^(LHR-[\da-f]+):\s*(.*)$/i.exec(payload);
    const light = device && /^light diagnostics \(([\d.]+) s\): (\d+) frames, (\d+) used, (\d+) too late for the filter \(up to ([\d.]+) ms behind it\), (\d+) not used otherwise, (\d+) tracking resets; light behind the IMU median ([\d.]+) ms, p95 ([\d.]+) ms, max ([\d.]+) ms; (\d+) IMU samples; processing ([\d.]+) ms per pass, max ([\d.]+) ms/.exec(device[2]);
    if (light) {
      const [seconds, frames, used, late, lateMax, other, resets, medianMs, p95Ms, maxMs, imu, processingMs, processingMaxMs] = light.slice(1).map(Number);
      rows.push({ type: 'light', time, serial: device[1].toUpperCase(),
        window: { time, seconds, frames, used, late, lateMax, other, resets, medianMs, p95Ms, maxMs, imu, processingMs, processingMaxMs } });
      continue;
    }
    const link = /^Doorman Dongle (\S+) link \((\d+(?:\.\d+)?) s\):\s*(.*)/.exec(payload);
    if (link) {
      const dongle = link[1], seconds = +link[2], windows: LinkWindow[] = [];
      for (const m of link[3].matchAll(/slot (\d+): loss ([\d.]+)%, ([\d.]+) kB\/s, drops ([\d.]+)\/s, rssi (-?\d+)\/(-?\d+) dBm/g)) {
        windows.push({ time, seconds, dongle, slot: +m[1], loss: +m[2], kbps: +m[3], drops: +m[4], rssiDongle: +m[5], rssiDevice: +m[6] });
      }
      rows.push({ type: 'link', time, seconds, windows });
      continue;
    }
    const channels = /^Doorman Dongle (\S+) channels \(([\d.]+) s\):.*?avg loss%:\s*(.*)/.exec(payload);
    if (channels) {
      const samples: [string, string][] = [];
      for (const m of channels[3].matchAll(/(\d+)=(off|[\d.]+)/g)) samples.push([m[1], m[2]]);
      rows.push({ type: 'channels', time, seconds: +channels[2], dongle: channels[1], samples });
      continue;
    }
    rows.push({ type: 'message', time, payload, raw: line });
  }
  return rows;
}

export function analyzeSteamLog(
  text: string | readonly TrackingRow[], session: SteamSession, roles: Record<string, string> = {},
  filterStart = session.start, filterEnd = session.end,
): SteamReport {
  const start = Math.max(wallNumber(session.start), wallNumber(filterStart));
  const end = Math.min(wallNumber(session.end), wallNumber(filterEnd));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('无效的分析时间范围');
  const devices = new Map<string, DeviceSummary>(), models = new Map<string, string>();
  const slots = new Map<string, { serial: string; since: number }>();
  const lastSlot = new Map<string, string>(), activeLoss = new Map<string, LogEvent>();
  const activeDisconnect = new Map<string, LogEvent>(), lastReset = new Map<string, LogEvent>();
  const events: LogEvent[] = [];
  const activeGap = new Map<string, LogEvent>();
  const lostStart = new Map<LogEvent, number>();
  const baseMap = new Map<string, BaseSummary>();
  const channelMap = new Map<string, ChannelSummary & { lossSum: number }>();
  let shutdown = false, shutdownDisconnects = 0, unassignedLinkWindows = 0, lightWindows = 0, linkWindows = 0;
  let roomUnsettled = 0, roomSettled = 0, recognizedLines = 0;
  const inRange = (t: number) => t >= start && t <= end;
  const wholeWindow = (t: number, s: number) => s > 0 && t - s * 1000 >= start && t <= end;
  const get = (serial: string) => {
    let d = devices.get(serial);
    if (!d) { d = makeDevice(serial); devices.set(serial, d); }
    return d;
  };
  const getBase = (id: string) => {
    let b = baseMap.get(id);
    if (!b) { b = { id, seenBy: [], warnedDevices: [], warnings: 0 }; baseMap.set(id, b); }
    return b;
  };
  const addUnique = (a: string[], value: string) => { if (!a.includes(value)) a.push(value); };
  const add = (serial: string, kind: EventKind, time: number, detail: string, raw: string): LogEvent => {
    const item: LogEvent = { serial, kind, time, detail, raw, recovery: null, recoveredAt: null,
      stateLost: false, reset: false, opticalGapMs: null };
    // Keep out-of-range transition state for correlation, but never count it in the report.
    if (inRange(time)) { events.push(item); get(serial).counts[kind]++; }
    return item;
  };
  const recover = (event: LogEvent, time: number) => {
    if (inRange(time) && time >= event.time) {
      event.recoveredAt = time; event.recovery = (time - event.time) / 1000;
    }
  };
  // Avoid counting repeated identical driver messages (e.g. a mirrored/truncated line).
  const seen = new Set<string>();
  const rows = typeof text === 'string' ? indexSteamLog(text) : text;
  for (const row of rows) {
    const t = row.time;
    if (t > end) continue;
    if (row.type === 'shutdown') { shutdown = true; continue; }
    if (row.type === 'light') {
      if (shutdown || !wholeWindow(t, row.window.seconds)) continue;
      get(row.serial).lights.push(row.window);
      lightWindows++; recognizedLines++;
      continue;
    }
    if (row.type === 'link') {
      if (shutdown || !wholeWindow(t, row.seconds)) continue;
      linkWindows++; recognizedLines++;
      for (const window of row.windows) {
        const key = window.dongle + ' / Slot ' + window.slot, assigned = slots.get(key);
        // A window belongs to a serial only if the same pairing covered all of it.
        const stable = assigned && assigned.since <= t - row.seconds * 1000;
        if (!stable) unassignedLinkWindows++;
        const d = get(stable ? assigned.serial : key);
        addUnique(d.slots, key);
        d.links.push(window);
      }
      continue;
    }
    if (row.type === 'channels') {
      if (shutdown || !wholeWindow(t, row.seconds)) continue;
      recognizedLines++;
      for (const [frequency, value] of row.samples) {
        const key = row.dongle + ':' + frequency;
        let channel = channelMap.get(key);
        if (!channel) { channel = { dongle: row.dongle, frequency: +frequency, windows: 0, off: 0, samples: 0, meanLoss: null, worstLoss: null, lossSum: 0 }; channelMap.set(key, channel); }
        channel.windows++;
        if (value === 'off') channel.off++;
        else {
          const loss = +value;
          channel.samples++; channel.lossSum += loss;
          channel.meanLoss = channel.lossSum / channel.samples;
          channel.worstLoss = Math.max(channel.worstLoss ?? 0, loss);
        }
      }
      continue;
    }
    const { payload, raw: line } = row;
    if (payload === 'SteamVR entering standby' || payload.startsWith('shutdown took ')) {
      shutdown = true;
      // Do not count intentional poweroff, or bridge recovery intervals across standby.
      activeLoss.clear(); activeDisconnect.clear(); activeGap.clear(); lastReset.clear();
      continue;
    }
    if (payload === 'SteamVR leaving standby') { shutdown = false; continue; }
    let match: RegExpExecArray | null;
    if ((match = /^(LHR-[\da-f]+) activated as \w+ \((.+)\)$/i.exec(payload))) {
      const serial = match[1].toUpperCase();
      models.set(serial, match[2]);
      if (inRange(t)) get(serial);
      continue;
    }
    if ((match = /^(LHR-[\da-f]+): connected on Doorman Dongle (\S+) slot (\d+)/i.exec(payload))) {
      const serial = match[1].toUpperCase(), key = match[2] + ' / Slot ' + match[3];
      const existing = slots.get(key);
      if (!existing || existing.serial !== serial) {
        slots.set(key, { serial, since: t });
        if (activeGap.get(key)?.serial !== serial) activeGap.delete(key);
      }
      lastSlot.set(serial, key);
      if (inRange(t)) addUnique(get(serial).slots, key);
      if (activeDisconnect.has(serial)) { recover(activeDisconnect.get(serial)!, t); activeDisconnect.delete(serial); }
      if (inRange(t)) recognizedLines++;
      continue;
    }
    if ((match = /^(LHR-[\da-f]+): disconnected from Doorman Dongle (\S+) slot (\d+)/i.exec(payload))) {
      const serial = match[1].toUpperCase(), key = match[2] + ' / Slot ' + match[3];
      slots.delete(key);
      activeGap.delete(key);
      if (shutdown) { if (inRange(t)) shutdownDisconnects++; continue; }
      if (!activeDisconnect.has(serial)) activeDisconnect.set(serial, add(serial, 'disconnect', t, key, line.trimEnd()));
      if (inRange(t)) recognizedLines++;
      continue;
    }
    if (shutdown) continue;
    // The driver reports data starvation independently of a physical disconnect.
    // Repeated 3/6/20-second warnings and the eventual recovery are one episode.
    const gap = /^Doorman Dongle (\S+) slot (\d+)(?: \((LHR-[\da-f]+)\))?: (connected but no data for (\d+) s|still no data at (\d+) s|still connected with no data after the rejoin|data back after (\d+) s)/i.exec(payload);
    if (gap) {
      const unique = t + '|' + payload;
      if (seen.has(unique)) continue;
      seen.add(unique);
      const key = gap[1] + ' / Slot ' + gap[2];
      const serial = gap[3]?.toUpperCase() ?? slots.get(key)?.serial ?? key;
      const recovered = gap[7] !== undefined;
      let event = activeGap.get(key);
      if (!event) {
        event = add(serial, 'signal', t, payload, line.trimEnd());
        if (inRange(t)) addUnique(get(serial).slots, key);
        if (!recovered) activeGap.set(key, event);
      }
      if (recovered) {
        if (inRange(t)) {
          event.radioGapSeconds = +gap[7];
          event.recoveredAt = t;
        }
        activeGap.delete(key);
      } else {
        const seconds = gap[5] ?? gap[6];
        if (seconds) event.radioGapSeconds = Math.max(event.radioGapSeconds ?? 0, +seconds);
      }
      if (inRange(t)) recognizedLines++;
      continue;
    }
    if ((match = /^(LHB-[\da-f]+) seen by (LHR-[\da-f]+)/i.exec(payload))) {
      if (inRange(t)) {
        addUnique(getBase(match[1].toUpperCase()).seenBy, match[2].toUpperCase());
        get(match[2].toUpperCase()); recognizedLines++;
      }
      continue;
    }
    if (inRange(t) && /^room (?:not )?settled:/.test(payload)) {
      if (payload.startsWith('room not')) roomUnsettled++; else roomSettled++;
      recognizedLines++; continue;
    }
    const device = /^(LHR-[\da-f]+):\s*(.*)$/i.exec(payload);
    if (!device) continue;
    const serial = device[1].toUpperCase(), detail = device[2];
    const unique = t + '|' + payload;
    if (seen.has(unique)) continue;
    if ((match = /^coasting diagnostics \((\d+) ms\): (\d+) intervals, total (\d+) ms, max (\d+) ms, ended tracking (\d+), lost (\d+)$/i.exec(detail))) {
      const span = +match[1], count = +match[2];
      // Aggregate window is counted only if the selected date range covers it.
      if (!wholeWindow(t, span / 1000) || count <= 0) continue;
      seen.add(unique);
      const event = add(serial, 'coast', t, detail, line.trimEnd());
      event.coastingCount = count; event.coastingTotalMs = +match[3]; event.coastingMs = +match[4];
      if (inRange(t)) { get(serial).counts.coast += count - 1; recognizedLines++; }
      continue;
    }
    if ((match = /^coasting interval:\s*(\d+) ms, ended in (\w+)$/i.exec(detail))) {
      seen.add(unique);
      const event = add(serial, 'coast', t, detail, line.trimEnd());
      event.coastingMs = +match[1];
      if (inRange(t)) recognizedLines++;
      continue;
    }
    if ((match = /^Resetting tracking:\s*(.+)/i.exec(detail))) {
      seen.add(unique);
      const event = add(serial, resetKind(match[1]), t, match[1], line.trimEnd());
      event.reset = true;
      event.opticalGapMs = /no optical samples for (\d+)ms/i.test(match[1]) ? +/no optical samples for (\d+)ms/i.exec(match[1])![1] : null;
      lastReset.set(serial, event);
      if (inRange(t)) recognizedLines++;
      continue;
    }
    if ((match = /^(\w+) -> (\w+)$/.exec(detail))) {
      if (inRange(t)) { get(serial); recognizedLines++; }
      if (match[2] === 'lost' && match[1] !== 'lost') {
        seen.add(unique);
        if (activeLoss.has(serial)) continue;
        const reset = lastReset.get(serial);
        const event = reset && t >= reset.time && t - reset.time <= 100 && !reset.stateLost
          ? reset : add(serial, 'tracking', t, detail, line.trimEnd());
        event.stateLost = true;
        // Recovery duration measures the actual Lost transition, not the preceding optical gap.
        activeLoss.set(serial, event);
        if (t !== event.time) lostStart.set(event, t);
      } else if (match[1] === 'lost' && match[2] === 'tracking') {
        const event = activeLoss.get(serial);
        if (event) {
          recover(event, t);
          const lost = lostStart.get(event);
          if (lost !== undefined && event.recovery !== null) event.recovery = (t - lost) / 1000;
          activeLoss.delete(serial);
        }
      }
      continue;
    }
    if ((match = /^base ([\da-f]+): \d+ well-lit frames rejected in a row\b/i.exec(detail)) && inRange(t)) {
      seen.add(unique);
      const id = 'LHB-' + match[1].toUpperCase();
      const b = getBase(id); b.warnings++; addUnique(b.warnedDevices, serial);
      add(serial, 'base', t, detail, line.trimEnd()).base = id;
      recognizedLines++;
    }
  }

  events.sort((a, b) => a.time - b.time);
  const total = counts();
  let resets = 0, lost = 0;
  for (const event of events) {
    total[event.kind] += event.kind === 'coast' ? event.coastingCount ?? 1 : 1;
    const d = get(event.serial);
    if (event.reset) { d.resets++; resets++; }
    if (event.stateLost) {
      d.lost++; lost++;
      if (event.recovery === null) d.unresolved++;
      else {
        d.recoveries++; d.totalRecovery += event.recovery;
        d.longestRecovery = Math.max(d.longestRecovery ?? 0, event.recovery);
      }
    }
    if (event.kind !== 'base') {
      event.light = within(d.lights, event.time);
      event.link = within(d.links, event.time);
    }
  }
  for (const d of devices.values()) {
    d.model = models.get(d.serial) ?? null;
    d.role = roles[d.serial] ?? null;
    const slot = lastSlot.get(d.serial); if (slot) addUnique(d.slots, slot);
    for (const l of d.lights) {
      d.lightFrames += l.frames; d.lightUsed += l.used; d.lightLate += l.late; d.lightOther += l.other;
      d.lightResets += l.resets; d.lightSeconds += l.seconds; d.imuSamples += l.imu;
      d.lightP95Max = Math.max(d.lightP95Max ?? 0, l.p95Ms); d.lightLateMax = Math.max(d.lightLateMax ?? 0, l.lateMax);
    }
    if (d.lightFrames > 0) d.utilization = d.lightUsed / d.lightFrames * 100;
    if (d.lightSeconds > 0) d.imuHz = d.imuSamples / d.lightSeconds;
    if (d.links.length) {
      let loss = 0, kbps = 0, dur = 0;
      for (const l of d.links) {
        loss += l.loss * l.seconds; kbps += l.kbps * l.seconds; dur += l.seconds;
        d.peakLoss = Math.max(d.peakLoss ?? 0, l.loss);
        if (l.loss >= 10) d.highLossWindows++;
        d.peakDrops = Math.max(d.peakDrops ?? 0, l.drops);
        d.rssiDongle = d.rssiDongle ? [Math.min(d.rssiDongle[0], l.rssiDongle), Math.max(d.rssiDongle[1], l.rssiDongle)] : [l.rssiDongle, l.rssiDongle];
        d.rssiDevice = d.rssiDevice ? [Math.min(d.rssiDevice[0], l.rssiDevice), Math.max(d.rssiDevice[1], l.rssiDevice)] : [l.rssiDevice, l.rssiDevice];
      }
      d.meanLoss = loss / dur; d.meanKbps = kbps / dur;
    }
  }
  const clusters = clusterEvents(events), suggestions: string[] = [];
  const highLossWindows = [...devices.values()].reduce((sum, d) => sum + d.highLossWindows, 0);
  if (total.optical) {
    const withImu = events.filter(e => e.kind === 'optical' && e.light && e.light.imu > 0 && e.light.used <= Math.max(1, e.light.frames * 0.1)).length;
    suggestions.push('发现 ' + total.optical + ' 次无光学样本重置。' + (withImu ? '其中 ' + withImu + ' 次相关窗口几乎无有效光学帧但仍有 IMU 输入，优先检查遮挡、基站覆盖与反射表面。' : '请结合 IMU 与无线窗口排查遮挡、反射及数据传输，不可仅凭此判定根因。'));
  }
  if (total.coast) suggestions.push('记录到 '+total.coast+' 次惯性续追区间（驱动状态至少 100 ms）；它不是完整丢追次数，应结合光学数据、无线链路判断。');
  if (total.signal) suggestions.push('检测到 '+total.signal+' 次设备仍连接但追踪数据中断。优先检查接收器、设备数据流和 USB / 主机负载；这不是光学遮挡或 RF 干扰的直接证明。');
  if (total.disconnect) suggestions.push('观察到 ' + total.disconnect + ' 次非待机 / 退出阶段的 Doorman 断开；检查接收器摆放、USB 连接、干扰，并确认是否为主动关机或重新配对。');
  if (highLossWindows) suggestions.push('无线链路有 ' + highLossWindows + ' 个 Slot 周期窗口轮询应答丢包 ≥10%（诊断关注阈值，不是追踪丢失）。请对比同设备历史窗口和异常时间线，检查接收器及干扰。');
  if (total.base || total.position) suggestions.push('定位越界或基站相关光学解算警告：检查基站固定、反光表面、空间校准。警告所关联的基站不等于损坏的基站。');
  if (total.imu) suggestions.push('检测到 IMU 相关重置；检查设备初始化、固件及传感器校准。');
  if (clusters.length) suggestions.push('有 ' + clusters.length + ' 组至少三台设备在 3 秒内异常，需结合使用场景及共同的基站/接收器排查。');
  if (!suggestions.length) suggestions.push(recognizedLines ? '在所选范围内未记录上述明确异常；不能据此排除短时丢追或日志未覆盖的问题。' : '没有可识别的 Lighthouse 诊断字段；该驱动版本可能不输出这些数据。');
  if (!linkWindows) suggestions.push('当前日志未提供所选范围内完整的 Doorman 无线统计窗口，不能判断无线链路正常与否。');
  return {
    start, end, devices: [...devices.values()].sort((a, b) => b.resets - a.resets || b.counts.disconnect - a.counts.disconnect || a.serial.localeCompare(b.serial)),
    counts: total, resets, lost, events, bases: [...baseMap.values()].sort((a,b) => b.warnings - a.warnings),
    channels: [...channelMap.values()].map(({lossSum: _, ...c}) => c).sort((a,b) => a.dongle.localeCompare(b.dongle) || a.frequency - b.frequency),
    clusters, shutdownDisconnects, unassignedLinkWindows, lightWindows, linkWindows, roomUnsettled, roomSettled,
    recognizedLines, highLossWindows, rolesAreCurrent: Object.keys(roles).length > 0, suggestions,
  };
}

export const num = (v: number | null | undefined, digits = 1, suffix = '') => v == null ? '—' : v.toFixed(digits) + suffix;
export function eventEvidence(e: LogEvent): string {
  const facts: string[] = [];
  if (e.coastingMs != null) facts.push(e.coastingCount ? '驱动汇总 '+e.coastingCount+' 次续追，累计 '+e.coastingTotalMs+' ms，最长 '+e.coastingMs+' ms' : '驱动续追区间 '+e.coastingMs+' ms');
  if (e.radioGapSeconds != null) facts.push('数据中断 ' + (e.recoveredAt === null ? '至少 ' : '驱动报告 ') + e.radioGapSeconds + ' s');
  if (e.opticalGapMs != null) facts.push('无光学样本 ' + e.opticalGapMs + ' ms');
  if (e.light) facts.push(e.light.seconds + ' s 光学窗口：' + e.light.used + '/' + e.light.frames + ' 有效，' + e.light.imu + ' IMU 样本');
  if (e.link) facts.push(e.link.seconds + ' s 无线窗口：丢包 ' + num(e.link.loss, 1, '%') + '，RSSI ' + e.link.rssiDongle + '/' + e.link.rssiDevice + ' dBm');
  return facts.join('；') || '没有对应的完整周期统计';
}
export function eventRecoveryLabel(e: LogEvent): string {
  if (e.kind === 'coast') return (e.coastingCount ? '最长 ' : '持续 ')+num(e.coastingMs,0,' ms');
  if (e.kind === 'signal') return e.radioGapSeconds != null
    ? (e.recoveredAt !== null ? '已恢复；报告断流 ' : '未观测恢复；至少 ') + e.radioGapSeconds + ' s'
    : e.recoveredAt !== null ? '已恢复' : '未观测恢复';
  return e.recovery !== null ? num(e.recovery, 3, ' s') : e.stateLost || e.kind === 'disconnect' ? '未观测恢复' : '—';
}
type ExportableReport = Omit<SteamReport, 'devices'> & { devices: Omit<DeviceSummary, 'lights' | 'links'>[] };
export function exportSteamReport(report: ExportableReport, session: SteamSession, anonymous = true,
  tr: (text: string) => string = text => text,
): string {
  const aliases = new Map(report.devices.map((d, i) => [d.serial, tr('设备 ') + (i+1)]));
  const protect = (text: string) => {
    if (!anonymous) return text;
    let safe = text.replace(/LHR-[\da-f]+/gi, s => aliases.get(s.toUpperCase()) ?? tr('LHR-已隐藏')).replace(/\bLHB-[\da-f]+\b/gi, tr('LHB-已隐藏')).replace(/\bOHDG-[\da-f]+\b/gi, tr('OHDG-已隐藏'));
    // Lighthouse warnings sometimes contain bare base IDs after "base" or before ": correction".
    safe = safe.replace(/\b[\da-f]{8}(?=:\s*(?:\d+ well-lit|correction))/gi, tr('基站ID已隐藏'));
    return safe;
  };
  const out = [session.driver ? tr('XJBHouse · 驱动日志分析报告') : tr('XJBHouse · SteamVR 日志分析报告'), tr('范围（日志本地时间）：') + formatLogTime(report.start) + ' — ' + formatLogTime(report.end),
    (session.driver ? tr('XJBHouse 驱动版本：') : tr('SteamVR 版本：')) + (session.version ?? tr('未知')), tr('说明：日志不证明物理故障原因；空值表示未提供；非待机 / 退出阶段断开不一定是无线干扰。'),
    tr('角色来自当前配置而非历史快照。周期统计按完整窗口计算。'),
    '', tr('追踪重置 ') + report.resets + tr('，追踪 Lost ') + report.lost + tr('，通信断开 ') + report.counts.disconnect + tr('，数据中断 ') + report.counts.signal + tr('，记录的续追区间 ') + report.counts.coast + tr('，基站警告 ') + report.counts.base,
    '', ...report.suggestions.map(text => tr(text)), '', tr('设备统计')];
  for (const d of report.devices) {
    out.push(protect(tr(deviceLabel(d)) + ' [' + d.serial + '] ' + d.slots.join(', ')));
    out.push(tr('  光学异常/越界/IMU/其他：') + [d.counts.optical,d.counts.position,d.counts.imu,d.counts.tracking].join('/') + tr('；断开 ') + d.counts.disconnect + tr('；数据中断 ') + d.counts.signal + tr('；记录的续追区间 ') + d.counts.coast + tr('；未观测恢复 ') + d.unresolved);
    out.push(tr('  光学有效 ') + d.lightUsed + '/' + d.lightFrames + ' (' + num(d.utilization,1,'%') + ')；IMU ' + num(d.imuHz,1,' Hz') + tr('；轮询丢包均值/峰值 ') + num(d.meanLoss,1,'%') + '/' + num(d.peakLoss,1,'%'));
  }
  out.push('', tr('基站相关警告'));
  for (const [i,b] of report.bases.entries()) out.push((anonymous ? tr('基站 ') + (i+1) : b.id) + '：' + b.warnings + tr(' 条；设备 ') + protect(b.warnedDevices.join(', ')));
  out.push('', tr('无线频道统计'));
  for (const c of report.channels) out.push(protect(c.dongle) + ' ' + c.frequency + tr(' MHz：均值 ') + num(c.meanLoss,1,'%') + tr('；峰值 ') + num(c.worstLoss,1,'%') + '；off ' + c.off + '/' + c.windows);
  out.push('', tr('事件（') + report.events.length + tr(' 条）'));
  for (const e of report.events) out.push(formatLogTime(e.time) + ' ' + protect(e.serial) + ' ' + tr(eventNames[e.kind]) + '；' + protect(tr(e.detail)) + '；' + tr(eventRecoveryLabel(e)) + '；' + tr(eventEvidence(e)));
  return out.join('\r\n');
}
