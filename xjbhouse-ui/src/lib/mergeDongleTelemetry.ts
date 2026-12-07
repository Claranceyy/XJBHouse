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

/** Matches C++ `lh::slimevr_flash::SerialMatches` (strip OHDG-, case-insensitive, 16-hex word-swap). */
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
  };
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
    for (let i = 0; i < slotCount; i += 1) {
      const baseSlot = existingBySlot.get(i) ?? createEmptySlot(i);
      const rx = matchingRxBySlot.get(i);
      if (!rx) {
        mergedSlots.push(baseSlot);
        continue;
      }

      const rxConnectedSerial =
        typeof rx.connected === 'string' ? rx.connected.trim() : '';
      const matchedDev = rxConnectedSerial
        ? (devicesBySerial.get(rxConnectedSerial) ?? null)
        : null;
      const serial = rxConnectedSerial || baseSlot.serial;
      const active =
        Boolean(rx.linked) ||
        Boolean(rxConnectedSerial) ||
        Boolean(matchedDev?.connected);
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
      const radio =
        typeof rx.radio === 'number' && rx.radio > 0 ? rx.radio : baseSlot.radio;
      const radioIncompatible =
        Boolean(rx.radioIncompatible) || Boolean(baseSlot.radioIncompatible);
      const radioUpdate =
        Boolean(rx.radioOld) || radioIncompatible || Boolean(baseSlot.radioUpdate);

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
            : baseSlot.relayPerSec,
        radio,
        radioUpdate,
        radioIncompatible,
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
    let nextHaveRole = dongle.haveRole;
    let nextSatMask = dongle.satMask;
    let nextRelaying = dongle.relaying;
    let nextSatId = dongle.satId;
    let nextSatSynced = dongle.satSynced;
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
        if (typeof td.relaying === 'boolean') {
          nextRelaying = td.relaying;
        }
        if (Array.isArray(td.repeaters)) {
          const existingSatById = new Map(
            (dongle.relaySats ?? []).map((rs) => [rs.id, rs] as const),
          );
          const mergedSats = td.repeaters.map((rep) => {
            const prev = existingSatById.get(rep.id);
            const autoFirmware =
              typeof rep.firmware === 'number' && rep.firmware > 0
                ? rep.firmware
                : (prev?.autoFirmware ?? 0);
            const autoSerial = (rep.serial ?? '').trim() || prev?.autoSerial || '';
            const packagedFw = prev?.packagedFirmware;
            const updateAvailable =
              prev?.updateAvailable !== undefined
                ? prev.updateAvailable
                : Boolean(
                    autoSerial &&
                      dongle.firmware >= 0x0035 &&
                      autoFirmware >= 0x0035 &&
                      ((packagedFw && packagedFw > autoFirmware) ||
                        dongle.firmware > autoFirmware),
                  );
            return {
              id: rep.id,
              enabled:
                Boolean(rep.answering) ||
                Boolean((nextSatMask >> rep.id) & 1) ||
                Boolean(prev?.enabled),
              asksPerSec:
                typeof rep.asksPerSec === 'number'
                  ? rep.asksPerSec
                  : (prev?.asksPerSec ?? 0),
              srepsPerSec:
                typeof rep.answersPerSec === 'number'
                  ? rep.answersPerSec
                  : (prev?.srepsPerSec ?? 0),
              acceptedPerSec: prev?.acceptedPerSec ?? 0,
              msSinceSrep:
                typeof rep.lastAnswer === 'number'
                  ? Math.round(rep.lastAnswer * 1000)
                  : (prev?.msSinceSrep ?? 0),
              autoSerial,
              autoFirmware,
              autoBoard:
                typeof rep.board === 'number' && rep.board > 0
                  ? rep.board
                  : prev?.autoBoard,
              autoBoardName: prev?.autoBoardName,
              autoState:
                typeof rep.state === 'number' ? rep.state : prev?.autoState,
              hearsMainRssi:
                typeof rep.hearsMainRssi === 'number'
                  ? rep.hearsMainRssi
                  : (prev?.hearsMainRssi ?? 0),
              heardRssi:
                Array.isArray(rep.heardRssi) && rep.heardRssi.length > 0
                  ? (rep.heardRssi.find((v) => v < 0) ?? prev?.heardRssi ?? 0)
                  : (prev?.heardRssi ?? 0),
              packagedFirmware: packagedFw,
              updateAvailable,
            };
          });
          if (mergedSats.length > 0) {
            nextRelaySats = mergedSats;
          }
        }
      } else {
        if (typeof td.repeaterId === 'number') nextSatId = td.repeaterId;
        if (td.mainBase && !/^0+$/.test(td.mainBase)) nextMainBase = td.mainBase;
        if (typeof td.following === 'boolean') nextSatSynced = td.following;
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
      kBytesPerSec:
        matchingRxBySlot.size > 0 && totalKbps > 0 ? totalKbps : dongle.kBytesPerSec,
      haveRole: nextHaveRole,
      role: nextRole,
      netBase: nextNetBase,
      mainBase: nextMainBase,
      satMask: nextSatMask,
      relaying: nextRelaying,
      satId: nextSatId,
      satSynced: nextSatSynced,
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
