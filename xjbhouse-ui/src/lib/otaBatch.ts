import type { BridgeDongle } from '../types';
import { dongleSerialMatches, slotNeedsRadioUpdate } from './mergeDongleTelemetry.ts';

export type OtaItem = {
  label: string;
  current: number;
  next: number;
  versionNote?: string;
} & (
  | { kind: 'tracker'; serial: string; slot: number; pairId: string; deviceSerial: string }
  | { kind: 'repeater'; serial: string; satId: number; deviceSerial: string; board: number }
  | { kind: 'receiver'; serial: string; board: number }
);

export function collectOtaItems(dongles: BridgeDongle[], wiredPair: readonly string[]): OtaItem[] {
  const trackers: OtaItem[] = [], repeaters: OtaItem[] = [], receivers: OtaItem[] = [];
  for (const d of dongles) {
    if (!d.serial || !d.open || d.pairing) continue;
    for (const s of d.slots) {
      if (!s.active || (!s.pairId && !s.serial) || !slotNeedsRadioUpdate(s)) continue;
      trackers.push({ kind: 'tracker', serial: d.serial, slot: s.slot, pairId: s.pairId, deviceSerial: s.serial,
        label: s.nickname || s.serial || s.pairId, current: s.radio || s.storedRadio || 0, next: s.radioPackaged || 0 });
    }
    for (const s of d.relaySats) {
      if (!s.enabled || !s.autoSerial || !s.updateAvailable || s.autoBoard == null || s.autoBoard < 0 ||
          (s.packagedFirmware && s.autoFirmware >= s.packagedFirmware) ||
          wiredPair.some(id => dongleSerialMatches(id, d.serial) || dongleSerialMatches(id, s.autoSerial)) ||
          dongles.some(other => dongleSerialMatches(other.serial, s.autoSerial))) continue;
      repeaters.push({ kind: 'repeater', serial: d.serial, satId: s.id, deviceSerial: s.autoHardwareId || s.autoSerial,
        board: s.autoBoard, label: s.autoSerial, current: s.autoFirmware, next: s.packagedFirmware || 0 });
    }
    if (d.boardId >= 0 && d.update?.available && !d.update.blocked) {
      receivers.push({ kind: 'receiver', serial: d.serial, board: d.boardId, label: d.serial,
        current: d.firmware, next: d.update.packaged, versionNote: d.firmware === d.update.packaged
          ? `扩展 v${d.update.ext} → v${d.update.packagedExt}` : undefined });
    }
  }
  return [...trackers, ...repeaters, ...receivers];
}

export function otaCommandTarget(item: OtaItem) {
  const { label, current, next, versionNote, ...target } = item;
  return target;
}

export type OtaStep = 'pending' | 'failed' | 'verified' | 'current' | 'staged';
export interface RetryNote {
  label: string;
  reason: string;
}

// Match the complete original route, never a nickname, a short serial, or just a slot.
export function retryOtaItems(
  original: OtaItem[],
  steps: readonly OtaStep[] | undefined,
  dongles: BridgeDongle[],
  wiredPair: readonly string[],
) {
  const current = collectOtaItems(dongles, wiredPair);
  const items: OtaItem[] = [],
    notes: RetryNote[] = [];
  for (const [index, prior] of original.entries()) {
    const status = steps?.[index];
    const label = prior.label;
    if (status === 'verified' || status === 'current' || status === 'staged') {
      notes.push({ label, reason: status === 'staged' ? '待重新开机' : '已验证或无需升级' });
      continue;
    }
    const matches = current.filter((next) => {
      if (next.serial !== prior.serial) return false;
      if (prior.kind === 'tracker')
        return (
          next.kind === 'tracker' &&
          next.slot === prior.slot &&
          (!!prior.pairId || !!prior.deviceSerial) &&
          (!prior.pairId || next.pairId === prior.pairId) &&
          (!prior.deviceSerial || next.deviceSerial === prior.deviceSerial)
        );
      if (prior.kind === 'repeater')
        return (
          next.kind === 'repeater' &&
          next.board === prior.board &&
          next.satId === prior.satId &&
          next.deviceSerial === prior.deviceSerial
        );
      return next.kind === 'receiver' && next.board === prior.board;
    });
    if (matches.length === 1) {
      items.push(matches[0]);
      if (status) notes.push({ label, reason: status === 'failed' ? '上次失败' : '上次未执行' });
    } else {
      const d = dongles.find((d) => d.serial === prior.serial);
      const slot = prior.kind === 'tracker' ? d?.slots.find((s) => s.slot === prior.slot) : null;
      const offline = !d?.open || (prior.kind === 'tracker' && !slot?.active);
      notes.push({ label, reason: offline ? '已离线，跳过' : '身份变化或无需升级，跳过' });
    }
  }
  return { items, notes };
}
