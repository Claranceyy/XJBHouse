import type { TelemetryDevice, TelemetryState } from '../types';

// Only observed light counts. The pose filter also holds previously used bases.
export function opticalBases(d: TelemetryDevice): string[] | null {
  if (Array.isArray(d.coverage)) return d.coverage.filter((c) => c?.frames > 0 && c.base).map((c) => c.base);
  return Array.isArray(d.seeing) ? d.seeing.filter(Boolean) : null;
}
const tracked = (d: TelemetryDevice) => d.enabled && d.connected && d.role !== 'base';
export const roomKey = (s: TelemetryState) => [s.settings?.headsetProfile?.token, s.room?.id, s.room?.resets, s.room?.epoch].join('/');
export type BaseVisibility = ReadonlySet<string> | null;
export class BaseMonitor {
  private room = '';
  private last = new Map<string, number>();
  update(s: TelemetryState | null, now: number): BaseVisibility {
    if (!s || this.room !== roomKey(s)) this.last.clear();
    if (!s) return null;
    this.room = roomKey(s);
    let evidence = false;
    for (const d of s.devices) {
      if (!tracked(d)) continue;
      const seen = opticalBases(d);
      if (!seen) continue;
      evidence = true;
      for (const id of seen) this.last.set(id, now);
    }
    if (!evidence) {
      this.last.clear();
      return null;
    }
    for (const [id, t] of this.last) if (now - t >= 1800) this.last.delete(id);
    return new Set(s.bases.filter((b) => this.last.has(b.serial)).map((b) => b.serial));
  }
}

export type HeatCell = { x: number; z: number; samples: number; sum: number };
export const CELL = 0.25;
export class CoverageSurvey {
  cells = new Map<number, HeatCell>();
  probe = '';
  recording = false;
  private room = '';
  private time = -Infinity;
  private previous = new Map<string, { x: number; z: number; t: number }>();
  clear() {
    this.cells.clear();
    this.previous.clear();
    this.time = -Infinity;
  }
  sample(s: TelemetryState | null, serial: string, running: boolean) {
    const room = s && roomKey(s);
    if (!room || room !== this.room || (s && s.t < this.time)) this.clear();
    this.room = room ?? '';
    if (!running || !s || !Number.isFinite(s.t) || s.t - this.time < 0.15) return;
    this.time = s.t;
    for (const d of s.devices) {
      if (!tracked(d) || (serial && d.serial !== serial)) continue;
      const seen = opticalBases(d);
      if (!seen) continue;
      let point = this.previous.get(d.serial);
      if (
        d.valid &&
        d.state === 'tracking' &&
        d.p?.length === 3 &&
        d.p.every((v) => Number.isFinite(v) && Math.abs(v) < 50)
      ) {
        point = { x: Math.floor(d.p[0] / CELL), z: Math.floor(d.p[2] / CELL), t: s.t };
        this.previous.set(d.serial, point);
      }
      // Mark a brief loss at the last reliable point. Never put invalid poses at (0,0).
      if (!point || s.t - point.t > 0.6) continue;
      const key = point.x * 512 + point.z;
      let cell = this.cells.get(key);
      if (!cell) {
        if (this.cells.size >= 1600) this.cells.delete(this.cells.keys().next().value!);
        cell = { x: point.x * CELL, z: point.z * CELL, sum: 0, samples: 0 };
        this.cells.set(key, cell);
      }
      cell.samples++;
      cell.sum += d.valid && d.state === 'tracking' ? Math.min(2, new Set(seen).size) : 0;
    }
  }
}

type Point = { time: number; light: boolean | null; loss: number | null; interruption: boolean };
type History = { samples: Point[]; lost: boolean; online: boolean; last: number };
export type Health = {
  serial: string;
  score: number | null;
  optical: number | null;
  loss: number | null;
  gaps: number;
  battery: number | null;
  online: boolean;
};
const percent = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100;
export class HealthMonitor {
  private histories = new Map<string, History>();
  private time = -Infinity;
  private room = '';
  update(s: TelemetryState | null, now: number): Health[] {
    if (!s || now - this.time > 3000 || this.room !== roomKey(s)) this.histories.clear();
    if (!s) return [];
    this.room = roomKey(s);
    this.time = now;
    const rows: Health[] = [];
    const radios = new Map(
      s.receivers
        .filter((r) => typeof r.connected === 'string' && r.connected)
        .map((r) => [String(r.connected).toUpperCase(), r]),
    );
    const present = new Set<string>();
    for (const d of s.devices) {
      if (d.role !== 'tracker' || !d.serial || !d.enabled || present.has(d.serial)) continue;
      present.add(d.serial);
      const h = this.histories.get(d.serial) ?? {
        samples: [] as Point[],
        lost: false,
        online: false,
        last: -Infinity,
      };
      if (!d.connected && !h.samples.length) continue;
      this.histories.set(d.serial, h);
      const rx = radios.get(d.serial.toUpperCase());
      const lost = !d.connected || !d.valid || d.state === 'lost' || d.state === 'disconnected';
      const changed = h.online !== d.connected || h.lost !== lost;
      if (changed || now - h.last >= 175) {
        const light = opticalBases(d);
        h.samples.push({
          time: now,
          light: d.connected && light !== null ? light.length > 0 && !lost : null,
          loss: d.connected && percent(rx?.loss) ? rx.loss : null,
          interruption: lost && !h.lost && h.online,
        });
        h.lost = lost;
        h.online = d.connected;
        h.last = now;
      }
      while (h.samples.length > 360 || h.samples[0]?.time < now - 60000) h.samples.shift();
      let good = 0,
        total = 0,
        lossSum = 0,
        radio = 0,
        gaps = 0;
      for (const sample of h.samples) {
        if (sample.light !== null) {
          total++;
          if (sample.light) good++;
        }
        if (sample.loss !== null) {
          lossSum += sample.loss;
          radio++;
        }
        if (sample.interruption) gaps++;
      }
      const optical = total ? (good / total) * 100 : null;
      const loss = radio ? lossSum / radio : null;
      const battery = percent(d.battery) ? d.battery : null;
      // Reweight absent signals. The score is a session aid, never a hardware diagnosis.
      let value = (optical ?? 0) * 0.5 + Math.max(0, 20 - gaps * 5),
        weight = 70;
      if (loss !== null) {
        weight += 20;
        value += Math.max(0, 20 - loss * 2);
      }
      if (battery !== null) {
        weight += 10;
        value += Math.min(10, battery / 3);
      }
      rows.push({
        serial: d.serial,
        online: d.connected,
        battery,
        optical,
        loss,
        gaps,
        score: d.connected && total >= 3 ? Math.round((value * 100) / weight) : null,
      });
    }
    for (const [serial, h] of this.histories) {
      if (present.has(serial)) continue;
      if (now - h.last > 60000) this.histories.delete(serial);
      else if (h.online) {
        h.samples.push({ time: now, light: null, loss: null, interruption: !h.lost });
        h.online = false;
        h.lost = true;
      }
    }
    return rows.sort((a, b) => (a.score ?? 101) - (b.score ?? 101));
  }
}
