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
