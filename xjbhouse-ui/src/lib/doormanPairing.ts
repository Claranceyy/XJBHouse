import type { BridgeDongle } from '../types';
import { dongleSerialMatches } from './mergeDongleTelemetry.ts';

const WINDOW_MS = 30_000;
// The slot list and the pairing flag are sampled separately (up to 1 s apart).
const REPORT_GRACE_MS = 2_500;

export type PairingSnapshot = {
  dongles: BridgeDongle[];
  wiredPair: string[];
  driver: boolean;
  blocked: boolean;
};

export type PairingStatus = { serial: string; deadline: number; stopping: boolean };
type Session = PairingStatus & {
  driver: boolean;
  paired: number;
  lastOpen: number;
  sending: boolean;
};

function pairedCount(d: BridgeDongle) {
  return Math.max(d.paired, d.slots.filter(s => s.used).length);
}

export function pairingBlock(d: BridgeDongle, snapshot: PairingSnapshot): string {
  if (!d.open || !d.serial || !d.slotCount) return '接收器未就绪';
  if (d.role === 'repeater') return '中继接收器无法配对';
  if (pairedCount(d) >= d.slotCount) return '接收器已满';
  const wired = (serial: string) => snapshot.wiredPair.some(id => dongleSerialMatches(id, serial));
  if (wired(d.serial) && snapshot.dongles.some(p => p.serial !== d.serial && p.pairing && wired(p.serial))) {
    return '其他接收器正在配对';
  }
  return '';
}

export function createDoormanPairing(io: {
  now: () => number;
  read: () => PairingSnapshot;
  bridge: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  telemetry: (command: Record<string, unknown>, waitForReply: boolean) => Promise<unknown>;
  changed: (status: PairingStatus | null) => void;
  toast: (message: string, error?: boolean) => void;
}) {
  let current: Session | null = null;

  function finish(s: Session) {
    if (current !== s) return;
    current = null;
    io.changed(null);
  }

  function publish(s: Session) {
    io.changed({ serial: s.serial, deadline: s.deadline, stopping: s.stopping });
  }

  // Never switch transport halfway through a window or follow a replacement receiver.
  function target(s: Session, snapshot: PairingSnapshot) {
    if (snapshot.blocked || snapshot.driver !== s.driver) return;
    const d = snapshot.dongles.find(d => d.serial === s.serial && d.open);
    // A slot-specific command belongs to another pairing client.
    if (d?.pairing && d.pairTarget >= 0) return;
    return d;
  }

  async function send(s: Session, seconds: number) {
    s.sending = true;
    try {
      if (s.driver) {
        await io.telemetry({ cmd: 'pair', receiver: s.serial, seconds }, true);
      } else {
        await io.bridge(seconds ? 'dongles.pair' : 'dongles.stop_pair', { serial: s.serial, seconds, slot: -1 });
      }
    } catch (error) {
      if (current === s) {
        io.toast(String(error), true);
        if (!seconds || !s.stopping) finish(s);
      }
    } finally {
      s.sending = false;
    }
    if (current !== s) return;
    if (!seconds) return finish(s);
    // Stop may have been requested while the bridge/driver was acknowledging a start.
    if (s.stopping || io.now() >= s.deadline) return stop(s);
    s.lastOpen = io.now();
    if (seconds === WINDOW_MS / 1000) io.toast('30 秒内可连续配对多台设备');
  }

  function stop(s: Session) {
    if (!s.stopping) {
      s.stopping = true;
      publish(s);
    }
    if (s.sending) return;
    if (!target(s, io.read())) return finish(s);
    void send(s, 0);
  }

  function observe() {
    const s = current;
    if (!s || s.stopping) return;
    const snapshot = io.read();
    const d = target(s, snapshot);
    if (!d) return finish(s);
    const now = io.now();
    if (now >= s.deadline || pairingBlock(d, snapshot)) {
      if (s.sending || d.pairing) stop(s);
      else finish(s);
      return;
    }
    if (s.sending) return;
    if (d.pairing) {
      s.lastOpen = now;
      return;
    }
    // The receiver closes on the first stored device. Only a newly occupied slot
    // authorizes another start. An old snapshot or a reconnect cannot reopen it.
    const paired = pairedCount(d);
    if (paired <= s.paired) {
      if (now - s.lastOpen >= REPORT_GRACE_MS) finish(s);
      return;
    }
    // The device accepts whole seconds. Never round a renewal past the original deadline.
    const remaining = Math.floor((s.deadline - now) / 1000);
    if (!remaining) return finish(s);
    s.paired = paired;
    void send(s, remaining);
  }

  function press(serial: string, stopping: boolean) {
    if (current) {
      if (stopping && current.serial === serial && !current.stopping) stop(current);
      return;
    }
    const snapshot = io.read();
    const d = snapshot.dongles.find(item => item.serial === serial);
    if (!d?.open || snapshot.blocked || stopping !== d.pairing) return;
    if (!stopping && pairingBlock(d, snapshot)) return;
    const now = io.now();
    current = {
      serial, driver: snapshot.driver, deadline: now + WINDOW_MS, paired: pairedCount(d),
      sending: false, stopping, lastOpen: now,
    };
    publish(current);
    void send(current, stopping ? 0 : WINDOW_MS / 1000);
  }

  function cancel(serial: string) {
    if (current?.serial === serial && !current.stopping) stop(current);
  }

  return { press, observe, cancel };
}
