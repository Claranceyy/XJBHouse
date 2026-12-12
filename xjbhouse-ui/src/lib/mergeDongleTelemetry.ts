import type {
  BridgeDongle,
  BridgeDongleSlot,
  TelemetryDevice,
  TelemetryDoormanDongle,
  TelemetryReceiver,
  TelemetryState,
} from '../types';

export function normalizeDongleSerial(raw: string | null | undefined): string {
  const u = (raw ?? '').trim().toUpperCase();
  return u.startsWith('OHDG-') ? u.slice(5) : u;
}

/** Matches C++ `lh::slimevr_flash::SerialMatches` (strip OHDG-, case-insensitive, 16-hex word-swap, plus 8-vs-16 hex short serial). */
export function dongleSerialMatches(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const sa = normalizeDongleSerial(a);
  const sb = normalizeDongleSerial(b);
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  if (sa.length === 16 && sb.length === 16 && sa === sb.slice(8, 16) + sb.slice(0, 8)) {
    return true;
  }
  if (sa.length === 8 && sb.length === 16 && (sb.startsWith(sa) || sb.endsWith(sa))) {
    return true;
  }
  if (sb.length === 8 && sa.length === 16 && (sa.startsWith(sb) || sa.endsWith(sb))) {
    return true;
  }
  return false;
}

export function receiverBaseDongleSerial(rawSerial: string | null | undefined): string {
  return (rawSerial ?? '').split(/[/:]/)[0]?.trim() ?? '';
}

export function receiverMatchesDongleSlot(
  rx: TelemetryReceiver | null | undefined,
  dongleSerial: string,
  slotIndex: number,
): boolean {
  if (!rx || rx.slot !== slotIndex) return false;
  const base = receiverBaseDongleSerial(rx.serial);
  if (!base) return false;
  return dongleSerialMatches(base, dongleSerial);
}

function createEmptySlot(slot: number): BridgeDongleSlot {
  return {
    slot,
    used: false,
    active: false,
    pairId: '',
    serial: '',
    model: '',
    source: '',
    nickname: '',
    rssiDongle: 0,
    rssiDevice: 0,
    pollsPerSec: 0,
    lossPercent: 0,
    framesPerSec: 0,
    kBytesPerSec: 0,
    dropsPerSec: 0,
    resendsPerSec: 0,
    imuHz: 0,
    lightPerSec: 0,
    relayPerSec: 0,
    relayRssi: 0,
    battery: null,
    charging: false,
  };
}

// The driver compares against its own build. The app may carry a different image.
// FamilyOf in src/common/radio_image.hpp identifies the radio by the high byte.
function newerRadioPackage(current: number, target: number): boolean {
  return current > 0 && current < target && (current >>> 24) === (target >>> 24);
}

export function slotNeedsRadioUpdate(slot: BridgeDongleSlot): boolean {
  const current = slot.radio || slot.storedRadio || 0;
  return slot.used && current > 0 && Boolean(slot.radioUpdate || slot.radioIncompatible) &&
    (!slot.radioPackaged || newerRadioPackage(current, slot.radioPackaged));
}

function mergeRadio(slot: BridgeDongleSlot, rx: TelemetryReceiver) {
  // An absent observation must not discard the bridge's last known version.
  // The driver itself can report a remembered value while a device is offline.
  if (!rx.radio || rx.radio < 0 || !Number.isInteger(rx.radio)) return;
  const sameVersion = rx.radio === (slot.radio || slot.storedRadio);
  const radioIncompatible = rx.radioIncompatible ?? (sameVersion && Boolean(slot.radioIncompatible));
  const radioUpdate = slot.radioPackaged
    ? newerRadioPackage(rx.radio, slot.radioPackaged)
    : (rx.radioOld ?? (sameVersion && Boolean(slot.radioUpdate)));
  return { radio: rx.radio, radioUpdate, radioIncompatible };
}

/**
 * Hydrates passive bridge `BridgeDongle` snapshots with live 20 Hz SteamVR driver telemetry
 * (`liveState.receivers` + `liveState.dongles` + `liveState.devices`).
 *
 * While SteamVR is running, `doorman-dongle-manager` intentionally stays silent on `iface 0`
 * (reading only firmware/board/XJB-ext metadata once) to guarantee zero USB contention with
 * `driver_lighthouse.dll`. Merging telemetry here keeps the Doorman slot list, Tarkov HUD,
 * repeater topology, and netBase fully live with zero extra USB traffic.
 */
export function mergeDonglesWithTelemetry(
  dongles: BridgeDongle[],
  liveState: TelemetryState | null,
): BridgeDongle[] {
  if (!liveState || dongles.length === 0) return dongles;

  const receivers = (liveState.receivers ?? []).filter(
    (r): r is TelemetryReceiver =>
      Boolean(r && typeof r.slot === 'number' && r.slot >= 0),
  );
  const telDongles = liveState.dongles ?? [];
  if (receivers.length === 0 && telDongles.length === 0) return dongles;

  const devicesBySerial = new Map<string, TelemetryDevice>();
  for (const dv of liveState.devices ?? []) {
    if (dv?.serial) devicesBySerial.set(dv.serial, dv);
  }

  return dongles.map((dongle) => {
    const matchingRxBySlot = new Map<number, TelemetryReceiver>();
    let maxRxSlot = -1;
    for (const r of receivers) {
      const base = receiverBaseDongleSerial(r.serial);
      if (base && dongleSerialMatches(base, dongle.serial)) {
        matchingRxBySlot.set(r.slot!, r);
        if (r.slot! > maxRxSlot) maxRxSlot = r.slot!;
      }
    }

    const td: TelemetryDoormanDongle | null =
      telDongles.find((item) => item?.serial && dongleSerialMatches(item.serial, dongle.serial)) ??
      null;

    if (matchingRxBySlot.size === 0 && !td) {
      return dongle;
    }

    const existingBySlot = new Map<number, BridgeDongleSlot>();
    for (const sl of dongle.slots ?? []) {
      if (sl && typeof sl.slot === 'number') existingBySlot.set(sl.slot, sl);
    }

    const slotCount = Math.max(
      dongle.slotCount || 0,
      dongle.slots?.length || 0,
      maxRxSlot + 1,
    );

    const mergedSlots: BridgeDongleSlot[] = [];
    let hasActiveRate = false;
    for (let i = 0; i < slotCount; i += 1) {
      const previous = existingBySlot.get(i);
      const rx = matchingRxBySlot.get(i);
      if (!rx) {
        mergedSlots.push(previous ?? createEmptySlot(i));
        continue;
      }
      if (rx.paired === false) {
        mergedSlots.push(createEmptySlot(i));
        continue;
      }

      const rxConnectedSerial =
        typeof rx.connected === 'string' ? rx.connected.trim() : '';
      // Never transfer the prior device's pair ID, firmware, or nickname to a new occupant.
      const changed = rxConnectedSerial && previous?.serial &&
        rxConnectedSerial.toUpperCase() !== previous.serial.trim().toUpperCase();
      const baseSlot = previous && !changed ? previous : createEmptySlot(i);
      const matchedDev = rxConnectedSerial
        ? (devicesBySerial.get(rxConnectedSerial) ?? null)
        : baseSlot.serial
          ? (devicesBySerial.get(baseSlot.serial) ?? null)
          : null;
      const serial = rxConnectedSerial || baseSlot.serial;
      const active = rx.linked ?? (Boolean(rxConnectedSerial) || rx.connected === true || Boolean(matchedDev?.connected));
      if (active && Number.isFinite(rx.kBytesPerSec)) hasActiveRate = true;
      const devBat =
        active &&
        typeof matchedDev?.battery === 'number' &&
        Number.isFinite(matchedDev.battery) &&
        matchedDev.battery >= 0 &&
        matchedDev.battery <= 100
          ? Math.round(matchedDev.battery)
          : null;
      const slotBat =
        active &&
        typeof baseSlot.battery === 'number' &&
        Number.isFinite(baseSlot.battery) &&
        baseSlot.battery >= 0 &&
        baseSlot.battery <= 100
          ? Math.round(baseSlot.battery)
          : null;
      const battery = devBat ?? slotBat;
      const charging =
        devBat !== null
          ? Boolean(matchedDev?.charging)
          : slotBat !== null && Boolean(baseSlot.charging);
      const used =
        Boolean(rx.paired) || active || baseSlot.used;
      const rssiDongle =
        Array.isArray(rx.rssi) && typeof rx.rssi[0] === 'number' && rx.rssi[0] < 0
          ? rx.rssi[0]
          : active
            ? baseSlot.rssiDongle
            : 0;
      const rssiDevice =
        Array.isArray(rx.rssi) && typeof rx.rssi[1] === 'number' && rx.rssi[1] < 0
          ? rx.rssi[1]
          : active
            ? baseSlot.rssiDevice
            : 0;
      mergedSlots.push({
        ...baseSlot,
        used,
        active,
        serial,
        model: matchedDev?.model || baseSlot.model,
        source: rxConnectedSerial ? 'telemetry' : baseSlot.source,
        rssiDongle,
        rssiDevice,
        lossPercent:
          typeof rx.loss === 'number' && Number.isFinite(rx.loss)
            ? rx.loss
            : baseSlot.lossPercent,
        dropsPerSec:
          typeof rx.drops === 'number' && Number.isFinite(rx.drops)
            ? rx.drops
            : baseSlot.dropsPerSec,
        framesPerSec:
          typeof rx.framesPerSec === 'number' && Number.isFinite(rx.framesPerSec)
            ? rx.framesPerSec
            : active
              ? baseSlot.framesPerSec
              : 0,
        kBytesPerSec:
          typeof rx.kBytesPerSec === 'number' && Number.isFinite(rx.kBytesPerSec)
            ? rx.kBytesPerSec
            : active
              ? baseSlot.kBytesPerSec
              : 0,
        relayPerSec:
          typeof rx.viaRepeater === 'number' && Number.isFinite(rx.viaRepeater)
            ? rx.viaRepeater
            : td
              ? 0
              : baseSlot.relayPerSec,
        relaySharePct:
          typeof rx.viaRepeaterShare === 'number' && Number.isFinite(rx.viaRepeaterShare)
            ? rx.viaRepeaterShare
            : td
              ? 0
              : (baseSlot.relaySharePct ?? 0),
        ...mergeRadio(baseSlot, rx),
        battery,
        charging,
      });
    }

    const pairedCount = mergedSlots.filter((s) => s.used).length;
    const joinedCount = mergedSlots.filter((s) => s.active).length;
    const totalKbps = mergedSlots.reduce(
      (sum, s) => sum + (s.active && Number.isFinite(s.kBytesPerSec) ? s.kBytesPerSec : 0),
      0,
    );

    let nextNetBase = dongle.netBase;
    let nextMainBase = dongle.mainBase;
    let nextRole = dongle.role;
    let nextStoredRole = dongle.storedRole;
    let nextHaveRole = dongle.haveRole;
    let nextSatMask = dongle.satMask;
    let nextAutoMask = dongle.autoMask ?? 0;
    let nextRelaying = dongle.relaying;
    let nextRepeaterEnabled = dongle.repeaterEnabled;
    let nextAutoRepeater = dongle.autoRepeater;
    let nextPairing = dongle.pairing;
    let nextSatId = dongle.satId;
    let nextSatSynced = dongle.satSynced;
    let nextSatState = dongle.satState;
    let nextSatMainRssi = dongle.satMainRssi;
    let nextRelaySats = dongle.relaySats;
    let nextChannelMask = dongle.channelMask;
    let nextHomeMask = dongle.homeMask;
    let nextHopAutoDropNow = dongle.hopAutoDropNow;
    let nextHopAutoDropTotal = dongle.hopAutoDropTotal;
    let nextHopChannels = dongle.hopChannels;

    if (td) {
      nextHaveRole = true;
      nextRole = td.role === 'repeater' ? 'repeater' : 'main';
      if (typeof td.storedRole === 'number') {
        nextStoredRole = td.storedRole;
      }
      if (typeof td.auto === 'boolean') {
        nextAutoRepeater = td.auto;
      }
      if (typeof td.repeaterEnabled === 'boolean') {
        nextRepeaterEnabled = td.repeaterEnabled;
      }
      if (typeof td.pairing === 'boolean') {
        nextPairing = td.pairing;
      }
      if (td.netBase && !/^0+$/.test(td.netBase)) {
        nextNetBase = td.netBase;
      }
      if (typeof td.channelMask === 'number') {
        nextChannelMask = td.channelMask & 0xffff;
      }
      if (typeof td.homeMask === 'number') {
        nextHomeMask = td.homeMask & 0xffff;
      }
      if (typeof td.hopAutoDropNow === 'number') {
        nextHopAutoDropNow = td.hopAutoDropNow;
      }
      if (typeof td.hopAutoDropTotal === 'number') {
        nextHopAutoDropTotal = td.hopAutoDropTotal;
      }
      if (
        Array.isArray(td.hopAutoDropCount) ||
        Array.isArray(td.hopLoss) ||
        Array.isArray(td.hopAutoDropSec)
      ) {
        nextHopChannels = (dongle.hopChannels ?? []).map((hc, i) => {
          const idx = typeof hc.index === 'number' ? hc.index : i;
          const liveLoss =
            Array.isArray(td.hopLoss) && typeof td.hopLoss[idx] === 'number'
              ? td.hopLoss[idx]
              : hc.loss;
          const liveDrops =
            Array.isArray(td.hopAutoDropCount) && typeof td.hopAutoDropCount[idx] === 'number'
              ? td.hopAutoDropCount[idx]
              : hc.autoDropCount;
          const liveDropSec =
            Array.isArray(td.hopAutoDropSec) && typeof td.hopAutoDropSec[idx] === 'number'
              ? td.hopAutoDropSec[idx]
              : hc.autoDropSec;
          return {
            ...hc,
            loss: liveLoss,
            lossAvg:
              Array.isArray(td.hopLoss) && typeof td.hopLoss[idx] === 'number'
                ? liveLoss
                : hc.lossAvg,
            autoDropCount: liveDrops,
            autoDropSec: liveDropSec,
          };
        });
      }
      if (td.role === 'main') {
        if (typeof td.repeaterMask === 'number') {
          nextSatMask = td.repeaterMask;
        }
        if (typeof td.autoMask === 'number') {
          nextAutoMask = td.autoMask & 0x03;
        } else if (Array.isArray(td.repeaters)) {
          let derivedAutoMask = 0;
          for (const rep of td.repeaters) {
            if (rep && rep.wireless && (rep.id === 0 || rep.id === 1)) {
              derivedAutoMask |= 1 << rep.id;
            }
          }
          nextAutoMask = derivedAutoMask;
        }
        if (typeof td.relaying === 'boolean') {
          nextRelaying = td.relaying;
        }
        if (Array.isArray(td.repeaters)) {
          const existingSatById = new Map(
            (dongle.relaySats ?? []).map((rs) => [rs.id, rs] as const),
          );
          const repById = new Map(td.repeaters.map((rep) => [rep.id, rep] as const));
          const mergedSats = [0, 1].map((id) => {
            const rep = repById.get(id);
            const existing = existingSatById.get(id);
            const changed = existing && (
              (rep?.serial && existing.autoSerial && rep.serial.trim() !== existing.autoSerial) ||
              (rep?.hardwareId && existing.autoHardwareId && rep.hardwareId !== existing.autoHardwareId) ||
              (rep?.board != null && rep.board >= 0 && existing.autoBoard != null &&
                existing.autoBoard >= 0 && rep.board !== existing.autoBoard)
            );
            const prev = changed ? undefined : existing;
            const enabled = ((nextSatMask >> id) & 1) !== 0;
            const wireless = Boolean(rep?.wireless) || (((nextAutoMask >> id) & 1) !== 0);
            if (!rep && !enabled) {
              return {
                id,
                enabled: false,
                wireless: false,
                asksPerSec: 0,
                srepsPerSec: 0,
                acceptedPerSec: 0,
                msSinceSrep: 0xffffffff,
                autoSerial: '',
                autoFirmware: 0,
                autoBoard: undefined,
                autoBoardName: undefined,
                autoState: undefined,
                hearsMainRssi: 0,
                heardRssi: 0,
                packagedFirmware: prev?.packagedFirmware,
                updateAvailable: false,
              };
            }
            const autoFirmware =
              typeof rep?.firmware === 'number' && rep.firmware > 0
                ? rep.firmware
                : wireless
                  ? (prev?.autoFirmware ?? 0)
                  : 0;
            const autoSerial = wireless
              ? ((rep?.serial ?? '').trim() || prev?.autoSerial || '')
              : '';
            const packagedFw = prev?.packagedFirmware;
            const updateAvailable = Boolean(
              wireless && autoSerial && dongle.firmware >= 0x0035 && autoFirmware >= 0x0035 &&
              (packagedFw || dongle.firmware) > autoFirmware,
            );
            const heardRssi =
              typeof rep?.heardRssi === 'number' && rep.heardRssi < 0
                ? rep.heardRssi
                : Array.isArray(rep?.heardRssi) && rep.heardRssi.length > 0
                  ? (rep.heardRssi.find((v) => v < 0) ?? prev?.heardRssi ?? 0)
                  : (prev?.heardRssi ?? 0);
            return {
              id,
              enabled,
              wireless,
              asksPerSec:
                typeof rep?.asksPerSec === 'number'
                  ? rep.asksPerSec
                  : (prev?.asksPerSec ?? 0),
              srepsPerSec:
                typeof rep?.answersPerSec === 'number'
                  ? rep.answersPerSec
                  : (prev?.srepsPerSec ?? 0),
              acceptedPerSec:
                typeof rep?.answersPerSec === 'number' && prev?.acceptedPerSec === 0
                  ? rep.answersPerSec
                  : (prev?.acceptedPerSec ?? 0),
              msSinceSrep:
                typeof rep?.lastAnswer === 'number' && rep.lastAnswer >= 0
                  ? Math.round(rep.lastAnswer * 1000)
                  : (prev?.msSinceSrep ?? 0xffffffff),
              autoSerial,
              autoHardwareId: rep?.hardwareId || (prev?.autoSerial === autoSerial ? prev?.autoHardwareId : undefined),
              autoFirmware,
              autoBoard:
                typeof rep?.board === 'number' && rep.board >= 0
                  ? rep.board
                  : prev?.autoBoard,
              autoBoardName: prev?.autoBoardName,
              autoState:
                typeof rep?.state === 'number' ? rep.state : prev?.autoState,
              hearsMainRssi:
                typeof rep?.hearsMainRssi === 'number'
                  ? rep.hearsMainRssi
                  : (prev?.hearsMainRssi ?? 0),
              heardRssi,
              packagedFirmware: packagedFw,
              updateAvailable,
            };
          });
          nextRelaySats = mergedSats;
        }
      } else {
        nextAutoMask = 0;
        if (typeof td.repeaterId === 'number') nextSatId = td.repeaterId;
        if (td.mainBase && !/^0+$/.test(td.mainBase)) nextMainBase = td.mainBase;
        if (typeof td.following === 'boolean') nextSatSynced = td.following;
        if (typeof td.state === 'number') nextSatState = td.state;
        if (typeof td.mainRssi === 'number' && td.mainRssi < 0) {
          nextSatMainRssi = td.mainRssi;
        }
      }
    }

    return {
      ...dongle,
      slotCount,
      paired: matchingRxBySlot.size > 0 ? pairedCount : dongle.paired,
      joined: matchingRxBySlot.size > 0 ? joinedCount : dongle.joined,
      pairing: nextPairing,
      kBytesPerSec: hasActiveRate || (matchingRxBySlot.size > 0 && joinedCount === 0)
        ? totalKbps : dongle.kBytesPerSec,
      haveRole: nextHaveRole,
      role: nextRole,
      storedRole: nextStoredRole,
      wiredPolling: td ? td.wiredPolling === true : dongle.wiredPolling,
      netBase: nextNetBase,
      mainBase: nextMainBase,
      satMask: nextSatMask,
      autoMask: nextAutoMask,
      relaying: nextRelaying,
      repeaterEnabled: nextRepeaterEnabled,
      autoRepeater: nextAutoRepeater,
      satId: nextSatId,
      satSynced: nextSatSynced,
      satState: nextSatState,
      satMainRssi: nextSatMainRssi,
      relaySats: nextRelaySats,
      channelMask: nextChannelMask,
      homeMask: nextHomeMask,
      hopAutoDropNow: nextHopAutoDropNow,
      hopAutoDropTotal: nextHopAutoDropTotal,
      hopChannels: nextHopChannels,
      slots: mergedSlots,
    };
  });
}
