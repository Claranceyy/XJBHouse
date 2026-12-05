import { loadSharedBodyMap } from '../bodyMap';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowsPointingOutIcon,
  MinusIcon,
  Square2StackIcon,
} from '@heroicons/react/20/solid';
import {
  startMainWindowDrag,
  type WindowHudMode,
  type WindowResizeDirection,
} from '../backend';
import {
  TARKOV_BODY_SLOTS,
  TarkovBodyHud,
  applyTarkovHudSkinLocal,
  matchSlotByNickname,
  type TarkovBodySlotId,
  type TarkovSlotStatus,
} from './TarkovBodyHud';
import type {
  BridgeDongle,
  SharedBodyMapPayload,
  TelemetryDevice,
  TelemetryHmd,
  TelemetryReceiver,
  TelemetryState,
} from '../types';

const BODY_MAP_STORAGE_KEY = 'xjb-tarkov-body-map-v1';

function normalizeBattery(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(0, Math.min(100, pct));
}

function loadLocalBodyMap(): Partial<Record<TarkovBodySlotId, string>> {
  try {
    const raw = window.localStorage.getItem(BODY_MAP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<Record<TarkovBodySlotId, string>> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const val = parsed[meta.id];
      if (typeof val === 'string' && val.trim()) out[meta.id] = val.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function resolveDeviceOptical(dv: TelemetryDevice | null): {
  opticalState?: 'ok' | 'coasting' | 'lost';
  seeingBases: number | null;
} {
  if (!dv || !dv.connected) return { seeingBases: null };
  const seeingCount =
    Array.isArray(dv.coverage) && dv.coverage.length > 0
      ? dv.coverage.filter((c) => c && c.frames > 0 && c.base).length
      : Array.isArray(dv.seeing) && dv.seeing.length > 0
        ? dv.seeing.filter(Boolean).length
        : dv.basesSeen;
  if (
    dv.valid &&
    dv.state === 'tracking' &&
    (dv.result === 'ok' || dv.result === 'running_ok' || seeingCount > 0)
  ) {
    return { opticalState: 'ok', seeingBases: seeingCount };
  }
  if (dv.state === 'coasting') {
    return { opticalState: 'coasting', seeingBases: seeingCount };
  }
  return { opticalState: 'lost', seeingBases: seeingCount };
}

function isLeftHand(hand: string | undefined): boolean {
  return hand === 'left' || hand === 'left_hand';
}

function isRightHand(hand: string | undefined): boolean {
  return hand === 'right' || hand === 'right_hand';
}

export function MiniTarkovWindow({
  mode,
  isDark,
  dongles,
  liveState,
  alwaysOnTop,
  onSetMode,
  onToggleAlwaysOnTop,
  onEdgeResize,
}: {
  mode: 'mini' | 'silhouette';
  isDark: boolean;
  dongles: BridgeDongle[];
  liveState: TelemetryState | null;
  alwaysOnTop: boolean;
  onSetMode: (next: WindowHudMode) => void;
  onToggleAlwaysOnTop: () => void;
  onEdgeResize: (dir: WindowResizeDirection) => (e: React.MouseEvent<HTMLDivElement>) => void;
}) {
  const [sharedBodyMap, setSharedBodyMap] = useState<SharedBodyMapPayload | null>(null);
  const [localBodyMap] = useState<Partial<Record<TarkovBodySlotId, string>>>(() =>
    loadLocalBodyMap(),
  );

  useEffect(() => {
    let cancelled = false;
    void loadSharedBodyMap().then((shared) => {
      if (cancelled) return;
      setSharedBodyMap(shared);
      if (shared?.skin === 'tarkov' || shared?.skin === 'girl' || shared?.skin === 'cat') {
        applyTarkovHudSkinLocal(shared.skin);
      }
    }).catch((e) => console.warn('读取共享身体映射失败', e));
    return () => {
      cancelled = true;
    };
  }, [mode, dongles.length]);

  const resolvedHmd = useMemo<TelemetryHmd | null>(() => {
    if (!liveState) return null;
    if (liveState.hmd && liveState.hmd.connected) return liveState.hmd;
    const native = liveState.devices.find((d) => d.role === 'hmd' && d.connected);
    if (!native) return null;
    return {
      connected: true,
      serial: native.serial,
      model: native.model || 'SteamVR 头显',
      manufacturer: '',
      trackingSystem: 'lighthouse',
      nativeLighthouse: true,
      battery: native.battery,
      charging: native.charging,
      activity: native.valid ? 'wearing' : 'idle',
      standby: false,
      ipdMm: null,
      refreshHz: null,
      renderWidth: null,
      renderHeight: null,
      valid: native.valid,
      result: native.result,
      p: native.p,
      q: native.q,
      v: native.v,
    };
  }, [liveState]);

  const hmdHudStatus = useMemo<TarkovSlotStatus>(() => {
    if (!resolvedHmd) {
      return {
        bound: false,
        online: false,
        battery: null,
        charging: false,
        badgeText: 'HMD',
      };
    }
    const hzText =
      resolvedHmd.refreshHz !== null && Number.isFinite(resolvedHmd.refreshHz)
        ? `${Number.isInteger(resolvedHmd.refreshHz) ? resolvedHmd.refreshHz : resolvedHmd.refreshHz.toFixed(1)} Hz`
        : '';
    const ipdText =
      resolvedHmd.ipdMm !== null && Number.isFinite(resolvedHmd.ipdMm)
        ? `IPD ${resolvedHmd.ipdMm.toFixed(1)}`
        : '';
    const isOk = resolvedHmd.valid && !resolvedHmd.standby;
    return {
      bound: true,
      online: resolvedHmd.connected,
      battery: normalizeBattery(resolvedHmd.battery),
      charging: Boolean(resolvedHmd.charging),
      badgeText: 'HMD',
      subText: resolvedHmd.model || resolvedHmd.serial,
      wiredLabel: '有线',
      opticalState: isOk ? 'ok' : 'standby',
      detailLeft: isOk ? '定位正常' : '待机 / 丢步',
      detailRight: [hzText, ipdText].filter(Boolean).join(' · ') || '有线供电',
    };
  }, [resolvedHmd]);

  const slotStatuses = useMemo<Partial<Record<TarkovBodySlotId, TarkovSlotStatus>>>(() => {
    const out: Partial<Record<TarkovBodySlotId, TarkovSlotStatus>> = {};
    const usedSerials = new Set<string>();
    const usedSlotKeys = new Set<string>();

    const lhDevices = (liveState?.devices ?? []).filter(
      (d) =>
        d.role !== 'base' &&
        !(resolvedHmd && resolvedHmd.nativeLighthouse && d.serial === resolvedHmd.serial),
    );
    const extDevices = (liveState?.externalDevices ?? []).filter((ed) => ed.connected);

    const rxBySerial = new Map<string, TelemetryReceiver>();
    const rxBySlotKey = new Map<string, TelemetryReceiver>();
    for (const r of liveState?.receivers ?? []) {
      if (typeof r.connected === 'string' && r.connected.trim()) {
        rxBySerial.set(r.connected.trim(), r);
      }
      if (r.serial) {
        rxBySerial.set(r.serial, r);
        const baseDongle = r.serial.includes(':') ? r.serial.split(':')[0] : r.serial;
        if (typeof r.slot === 'number') {
          rxBySlotKey.set(`slot:${baseDongle}:${r.slot}`, r);
        }
      }
    }

    const trackerNames: Record<string, string> = {};
    const rawNames = liveState?.settings?.trackerNames;
    if (rawNames && typeof rawNames === 'object' && !Array.isArray(rawNames)) {
      for (const [k, v] of Object.entries(rawNames as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim()) trackerNames[k] = v.trim();
      }
    }

    const buildFromDongleSlot = (dSerial: string, slotNum: number): TarkovSlotStatus | null => {
      const dFound = dongles.find((d) => d.serial === dSerial);
      const slFound = dFound?.slots.find((s) => s.slot === slotNum);
      if (!slFound || !slFound.used) return null;

      const rx = rxBySlotKey.get(`slot:${dSerial}:${slotNum}`);
      let serial = slFound.serial.trim();
      if (!serial && rx && typeof rx.connected === 'string' && rx.connected.trim()) {
        serial = rx.connected.trim();
      }
      const dv = serial ? (lhDevices.find((d) => d.serial === serial) ?? null) : null;
      const finalRx = rx ?? (serial ? rxBySerial.get(serial) : undefined);
      const isOnline = slFound.active || Boolean(dv?.connected);
      const opt = resolveDeviceOptical(dv);
      if (serial) usedSerials.add(serial);
      usedSlotKeys.add(`slot:${dSerial}:${slotNum}`);

      const lossPct = Number.isFinite(slFound.lossPercent)
        ? slFound.lossPercent
        : typeof finalRx?.loss === 'number'
          ? finalRx.loss
          : null;
      const rssiVal =
        slFound.rssiDongle < 0
          ? slFound.rssiDongle
          : Array.isArray(finalRx?.rssi) && finalRx.rssi[0] < 0
            ? finalRx.rssi[0]
            : null;
      const fpsVal =
        slFound.active && Number.isFinite(slFound.framesPerSec)
          ? slFound.framesPerSec
          : typeof finalRx?.framesPerSec === 'number'
            ? finalRx.framesPerSec
            : null;

      return {
        bound: true,
        online: isOnline,
        battery: normalizeBattery(dv?.battery),
        charging: Boolean(dv?.charging),
        badgeText: `S${slFound.slot}`,
        subText: serial || slFound.pairId,
        lossPercent: isOnline ? lossPct : null,
        rssiDbm: isOnline ? rssiVal : null,
        fps: isOnline ? fpsVal : null,
        opticalState: opt.opticalState,
        seeingBases: opt.seeingBases,
      };
    };

    const buildFromLhDevice = (
      dv: TelemetryDevice,
      fallbackBadge?: string,
    ): TarkovSlotStatus => {
      usedSerials.add(dv.serial);
      const rx = rxBySerial.get(dv.serial);
      const opt = resolveDeviceOptical(dv);
      const badgeText =
        typeof rx?.slot === 'number'
          ? `S${rx.slot}`
          : fallbackBadge || (dv.role === 'controller' ? '手柄' : '原装');
      return {
        bound: true,
        online: dv.connected,
        battery: normalizeBattery(dv.battery),
        charging: dv.charging,
        badgeText,
        subText: dv.serial,
        lossPercent: dv.connected && typeof rx?.loss === 'number' ? rx.loss : null,
        rssiDbm: dv.connected && Array.isArray(rx?.rssi) && rx.rssi[0] < 0 ? rx.rssi[0] : null,
        fps: dv.connected && typeof rx?.framesPerSec === 'number' ? rx.framesPerSec : null,
        opticalState: opt.opticalState,
        seeingBases: opt.seeingBases,
      };
    };

    // Pass 1: Shared / local explicit body map
    for (const meta of TARKOV_BODY_SLOTS) {
      const entry = sharedBodyMap?.slots?.[meta.id];
      const itemKey = entry?.itemKey || localBodyMap[meta.id];
      if (!itemKey) continue;

      if (itemKey.startsWith('slot:')) {
        const parts = itemKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        const fromDongle = buildFromDongleSlot(dSerial, slotNum);
        if (fromDongle) {
          out[meta.id] = fromDongle;
          continue;
        }
        const rx = rxBySlotKey.get(itemKey);
        const targetSer =
          entry?.serial?.trim() || (typeof rx?.connected === 'string' ? rx.connected.trim() : '');
        const dv = targetSer ? lhDevices.find((d) => d.serial === targetSer) : undefined;
        if (dv) {
          out[meta.id] = buildFromLhDevice(dv, entry?.badge || `S${slotNum}`);
        } else {
          out[meta.id] = {
            bound: true,
            online: false,
            battery: null,
            charging: false,
            badgeText: entry?.badge || (Number.isFinite(slotNum) ? `S${slotNum}` : '原装'),
            subText: targetSer || itemKey,
          };
        }
      } else if (itemKey.startsWith('lh:')) {
        const ser = itemKey.slice(3);
        const dv = lhDevices.find((d) => d.serial === ser);
        if (dv) {
          out[meta.id] = buildFromLhDevice(dv, entry?.badge || '原装');
        } else {
          out[meta.id] = {
            bound: true,
            online: false,
            battery: null,
            charging: false,
            badgeText: entry?.badge || '原装',
            subText: ser,
          };
        }
      }
    }

    // Pass 2: Doorman Flash nicknames (works even before user visited DevicesView)
    for (const d of dongles) {
      for (const sl of d.slots) {
        if (!sl.used) continue;
        const key = `slot:${d.serial}:${sl.slot}`;
        if (usedSlotKeys.has(key)) continue;
        const matched = matchSlotByNickname(sl.nickname);
        if (matched && !out[matched]) {
          const built = buildFromDongleSlot(d.serial, sl.slot);
          if (built) out[matched] = built;
        }
      }
    }

    // Pass 3: Driver telemetry trackerNames
    for (const dv of lhDevices) {
      if (usedSerials.has(dv.serial)) continue;
      const matched = matchSlotByNickname(trackerNames[dv.serial]);
      if (matched && !out[matched]) {
        out[matched] = buildFromLhDevice(dv);
      }
    }

    // Pass 4: Continuous calibration head tracker -> head_tk
    const contSer = liveState?.spaceCalib?.contTrackerSerial;
    if (!out.head_tk && contSer) {
      const headDv = lhDevices.find((d) => d.serial === contSer && !usedSerials.has(d.serial));
      if (headDv) out.head_tk = buildFromLhDevice(headDv, '头追');
    }

    // Pass 5: Lighthouse & streaming controllers -> left_hand / right_hand
    for (const dv of lhDevices) {
      if (usedSerials.has(dv.serial) || dv.role !== 'controller') continue;
      if (isLeftHand(dv.hand) && !out.left_hand) {
        out.left_hand = buildFromLhDevice(dv, '手柄');
      } else if (isRightHand(dv.hand) && !out.right_hand) {
        out.right_hand = buildFromLhDevice(dv, '手柄');
      }
    }
    for (const ed of extDevices) {
      if (ed.role !== 'controller') continue;
      const st: TarkovSlotStatus = {
        bound: true,
        online: ed.connected,
        battery: normalizeBattery(ed.battery),
        charging: ed.charging,
        badgeText: '串流',
        subText: ed.serial,
        opticalState: ed.valid ? 'ok' : 'standby',
        detailLeft: ed.valid ? '定位正常' : '待机',
        detailRight: ed.model ? ed.model.slice(0, 12) : '串流手柄',
      };
      if (ed.hand === 'left' && !out.left_hand) out.left_hand = st;
      else if (ed.hand === 'right' && !out.right_hand) out.right_hand = st;
    }

    return out;
  }, [dongles, liveState, resolvedHmd, sharedBodyMap, localBodyMap]);

  const handleSurfaceMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, [data-no-drag]')) return;
    void startMainWindowDrag();
  };

  const isSilhouette = mode === 'silhouette';

  return (
    <div
      onMouseDown={handleSurfaceMouseDown}
      className={`group relative flex h-screen w-screen flex-col overflow-hidden select-none ${
        isSilhouette
          ? 'bg-transparent'
          : isDark
            ? 'bg-[#171a1d] ring-1 ring-inset ring-white/10'
            : 'bg-zinc-100 ring-1 ring-inset ring-zinc-900/12'
      }`}
    >
      {/* 8-Direction Invisible Frameless Resize Handles */}
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('North')}
        className="fixed top-0 right-2 left-2 z-50 h-1.5 cursor-ns-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('South')}
        className="fixed right-2 bottom-0 left-2 z-50 h-1.5 cursor-ns-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('West')}
        className="fixed top-2 bottom-2 left-0 z-50 w-1.5 cursor-ew-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('East')}
        className="fixed top-2 right-0 bottom-2 z-50 w-1.5 cursor-ew-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('NorthWest')}
        className="fixed top-0 left-0 z-50 size-2.5 cursor-nwse-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('NorthEast')}
        className="fixed top-0 right-0 z-50 size-2.5 cursor-nesw-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('SouthWest')}
        className="fixed bottom-0 left-0 z-50 size-2.5 cursor-nesw-resize"
      />
      <div
        aria-hidden="true"
        onMouseDown={onEdgeResize('SouthEast')}
        className="fixed right-0 bottom-0 z-50 size-2.5 cursor-nwse-resize"
      />

      {/* Main Tarkov HUD (Full Compact HUD in 'mini', Pure Transparent Neon Silhouette in 'silhouette') */}
      <TarkovBodyHud
        isDark={isDark}
        hmdStatus={hmdHudStatus}
        slotStatuses={slotStatuses}
        silhouetteOnly={isSilhouette}
        className={isSilhouette ? 'h-full w-full' : 'min-h-0 rounded-none ring-0'}
        svgClassName="h-full w-full"
      />

      {/* Hover-Only Floating OBS Control Capsule (Auto-hides to 0% opacity when mouse leaves for clean OBS capture) */}
      <div
        data-no-drag
        className={`pointer-events-none fixed top-1.5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-0.5 rounded-xl px-1.5 py-0.5 whitespace-nowrap opacity-0 shadow-xl backdrop-blur-md transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 ${
          isSilhouette || isDark
            ? 'bg-zinc-950/90 text-zinc-100 ring-1 ring-inset ring-white/15'
            : 'bg-white/92 text-zinc-800 ring-1 ring-inset ring-zinc-900/12'
        }`}
      >
        {isSilhouette ? (
          <>
            <button
              type="button"
              title="展开为带状态框的 Mini 小窗"
              onClick={() => onSetMode('mini')}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors hover:bg-white/12"
            >
              <Square2StackIcon className="size-3 shrink-0 text-emerald-400" />
              <span>展开</span>
            </button>
            <button
              type="button"
              title="还原完整主界面"
              onClick={() => onSetMode('normal')}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors hover:bg-white/12"
            >
              <ArrowsPointingOutIcon className="size-3 shrink-0 text-zinc-300" />
              <span>还原</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              title="还原完整主界面"
              onClick={() => onSetMode('normal')}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                isDark ? 'hover:bg-white/12' : 'hover:bg-zinc-900/[0.07]'
              }`}
            >
              <ArrowsPointingOutIcon className="size-3 shrink-0" />
              <span>还原</span>
            </button>
            <button
              type="button"
              title="最小化为纯透明底小人（适合 OBS 直接叠加）"
              onClick={() => onSetMode('silhouette')}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
                isDark
                  ? 'text-emerald-300 hover:bg-emerald-500/20'
                  : 'text-emerald-700 hover:bg-emerald-500/12'
              }`}
            >
              <MinusIcon className="size-3 shrink-0" />
              <span>最小化</span>
            </button>
          </>
        )}

        <div
          aria-hidden="true"
          className={`mx-0.5 h-3 w-px shrink-0 ${
            isSilhouette || isDark ? 'bg-white/15' : 'bg-zinc-900/12'
          }`}
        />

        <button
          type="button"
          title={alwaysOnTop ? '取消窗口置顶' : '窗口置顶'}
          onClick={onToggleAlwaysOnTop}
          className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] font-semibold whitespace-nowrap transition-colors ${
            alwaysOnTop
              ? 'bg-cyan-500/22 text-cyan-300 ring-1 ring-inset ring-cyan-400/45'
              : isSilhouette || isDark
                ? 'text-zinc-400 hover:bg-white/10 hover:text-zinc-100'
                : 'text-zinc-500 hover:bg-zinc-900/[0.07] hover:text-zinc-900'
          }`}
        >
          <span>{alwaysOnTop ? '已置顶' : '置顶'}</span>
        </button>
      </div>
    </div>
  );
}
