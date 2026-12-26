import type { BridgeDongle, TelemetryState } from '../types';
import { receiverMatchesDongleSlot } from './mergeDongleTelemetry.ts';

type PowerTarget = { device: string } | { receiver: string; slot: number };

export function collectPowerOffTargets(
  dongles: readonly BridgeDongle[],
  live: TelemetryState | null,
): PowerTarget[] {
  const targets: PowerTarget[] = [];
  const known = new Set<string>();
  const updating = (live?.receivers ?? []).filter(
    r => r.update && !['none', 'done', 'failed'].includes(r.update),
  );
  const updatingDevices = new Set(updating.map(r =>
    typeof r.connected === 'string' ? r.connected.trim().toUpperCase() : '',
  ));

  // A receiver can still be updating while its live serial is briefly absent.
  // The merged slots retain the last known identity for that receiver and slot.
  if (updating.length) {
    for (const d of dongles) {
      for (const s of d.slots) {
        const key = s.serial?.trim().toUpperCase();
        if (key && updating.some(r => receiverMatchesDongleSlot(r, d.serial, s.slot))) {
          updatingDevices.add(key);
        }
      }
    }
  }

  // The driver lists both stock devices and Doorman devices, across all receivers.
  // Never retry a disabled or disconnected device via a cached slot.
  for (const d of live?.devices ?? []) {
    const serial = d.serial.trim();
    const key = serial.toUpperCase();
    if (!key || known.has(key)) continue;
    known.add(key);
    if (!d.connected || !d.enabled || updatingDevices.has(key)) continue;
    if (d.role === 'tracker' || d.role === 'controller') targets.push({ device: serial });
  }

  // For devices absent from telemetry (including when SteamVR is closed),
  // the bridge can address an active slot without a Lighthouse serial.
  const pairs = new Set<string>();
  for (const d of dongles) {
    if (!d.open || !d.serial || d.role === 'repeater') continue;
    for (const s of d.slots) {
      if (!s.used || !s.active) continue;
      const key = (s.serial ?? '').trim().toUpperCase();
      const pair = (s.pairId ?? '').trim().toUpperCase();
      if (pair && pairs.has(pair)) continue;
      if (pair) pairs.add(pair);
      if (key && known.has(key)) continue;
      if (key) known.add(key);
      if (updating.some(r => receiverMatchesDongleSlot(r, d.serial, s.slot))) continue;
      targets.push({ receiver: d.serial, slot: s.slot });
    }
  }
  return targets;
}

export async function powerOffDevices(
  targets: readonly PowerTarget[],
  telemetry: (command: Record<string, unknown>, waitForReply: boolean) => Promise<unknown>,
  bridge: (method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  const failed: string[] = [];
  const send = async (target: PowerTarget) => {
    try {
      if ('device' in target) {
        await telemetry({ cmd: 'powerOff', serial: target.device }, true);
      } else {
        await bridge('dongles.power_off', { serial: target.receiver, slot: target.slot });
      }
    } catch {
      failed.push('device' in target ? target.device : `${target.receiver} / S${target.slot}`);
    }
  };
  // Queue driver requests together. Direct USB commands share the receiver control lock.
  const pending: Promise<void>[] = [];
  for (const target of targets) {
    if ('device' in target) pending.push(send(target));
    else await send(target);
  }
  await Promise.all(pending);
  return { sent: targets.length - failed.length, failed };
}
