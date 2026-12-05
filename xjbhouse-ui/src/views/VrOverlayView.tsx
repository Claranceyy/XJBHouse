import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowPathIcon,
  BoltIcon,
  CpuChipIcon,
  EyeSlashIcon,
  PlayIcon,
  StopIcon,
  ViewfinderCircleIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  loadSharedBodyMap,
  onEvent,
  sendTelemetryCmd,
  showVrKeyboard,
} from '../backend';
import {
  TARKOV_BODY_SLOTS,
  TARKOV_SLOT_BY_ID,
  TarkovBodyHud,
  matchSlotByNickname,
  type TarkovBodySlotId,
  type TarkovHudSlotKey,
  type TarkovSlotStatus,
} from '../components/TarkovBodyHud';
import { PixelBrandMark } from '../components/ui';
import { useBaseNames } from '../lib/baseNames';
import type {
  SavedSpaceCalibConfig,
  SharedBodyMapEntry,
  SharedBodyMapPayload,
  TelemetryBase,
  TelemetryDevice,
  TelemetryExternalDevice,
  TelemetryHmd,
  TelemetryReceiver,
  TelemetryState,
  VrInputEvent,
} from '../types';

const OVERLAY_REF_W = 1280;
const OVERLAY_REF_H = 800;
const CLICK_SLOP_PX = 28;

const DEFAULT_SAVED_CALIB: SavedSpaceCalibConfig = {
  enabled: true,
  autoApply: true,
  speed: 'normal',
  refSerial: 'hmd',
  targetSerial: '',
  continuous: false,
  contTrackerSerial: '',
  hideHeadTracker: false,
};

function normalizeBatteryPct(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(0, Math.min(100, pct));
}

function getDeviceSeeingBases(d: TelemetryDevice): Set<string> {
  const set = new Set<string>();
  if (Array.isArray(d.coverage) && d.coverage.length > 0) {
    for (const c of d.coverage) {
      if (c && c.frames > 0 && c.base) set.add(c.base);
    }
    return set;
  }
  if (Array.isArray(d.seeing) && d.seeing.length > 0) {
    for (const b of d.seeing) if (b) set.add(b);
    return set;
  }
  if (d.valid && d.state === 'tracking' && Array.isArray(d.bases)) {
    for (const b of d.bases) if (b) set.add(b);
  }
  return set;
}

function shortSerial(serial: string): string {
  return serial.length > 4 ? serial.slice(-4) : serial;
}

function roleFallbackName(d: TelemetryDevice): string {
  if (d.role === 'controller') {
    if (d.hand === 'left' || d.hand === 'left_hand') return `基站左手柄 · ${shortSerial(d.serial)}`;
    if (d.hand === 'right' || d.hand === 'right_hand') return `基站右手柄 · ${shortSerial(d.serial)}`;
    return `基站手柄 · ${shortSerial(d.serial)}`;
  }
  if (d.role === 'hmd') return d.model || '原生头显';
  return `追踪器 · ${shortSerial(d.serial)}`;
}

function extControllerTitle(ed: TelemetryExternalDevice): string {
  if (ed.role === 'controller') {
    if (ed.hand === 'left') return ed.model ? `左手柄 · ${ed.model}` : '串流左手柄';
    if (ed.hand === 'right') return ed.model ? `右手柄 · ${ed.model}` : '串流右手柄';
    return ed.model || '串流手柄';
  }
  return ed.model || '外部追踪器';
}

function isLeftHand(hand: string | undefined): boolean {
  return hand === 'left' || hand === 'left_hand';
}

function isRightHand(hand: string | undefined): boolean {
  return hand === 'right' || hand === 'right_hand';
}

function isDeviceLitOk(d: TelemetryDevice, seeingCount: number): boolean {
  return (
    d.connected &&
    d.valid &&
    d.state === 'tracking' &&
    (d.result === 'ok' || d.result === 'running_ok' || seeingCount > 0)
  );
}

interface ResolvedBodyBinding {
  slotId: TarkovBodySlotId;
  kind: 'lh' | 'ext' | 'offline_saved';
  lhDevice?: TelemetryDevice;
  extDevice?: TelemetryExternalDevice;
  receiver?: TelemetryReceiver;
  savedEntry?: SharedBodyMapEntry;
  displayName: string;
  status: TarkovSlotStatus;
}

export function VrOverlayView({
  telemetryConnected,
  initialVisible,
  isUrlPreview,
  liveStateRef,
  subscribeTelemetry,
}: {
  telemetryConnected: boolean;
  initialVisible: boolean;
  isUrlPreview: boolean;
  liveStateRef: React.RefObject<TelemetryState | null>;
  subscribeTelemetry: (cb: () => void) => () => void;
}) {
  const [overlayVisible, setOverlayVisible] = useState<boolean>(isUrlPreview || initialVisible);
  const effectiveVisible = isUrlPreview || overlayVisible;
  const effectiveVisibleRef = useRef(effectiveVisible);
  effectiveVisibleRef.current = effectiveVisible;

  const [renderState, setRenderState] = useState<TelemetryState | null>(() => liveStateRef.current);
  const lastRenderAtRef = useRef<number>(0);
  const renderTimerRef = useRef<number | null>(null);

  const [savedConfig, setSavedConfig] = useState<SavedSpaceCalibConfig>(DEFAULT_SAVED_CALIB);
  const [sharedBodyMap, setSharedBodyMap] = useState<SharedBodyMapPayload | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<TarkovHudSlotKey | null>(null);
  const [hudNotice, setHudNotice] = useState<{ text: string; err: boolean } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const cursorRingRef = useRef<HTMLDivElement | null>(null);

  const showNotice = useCallback((text: string, err = false) => {
    setHudNotice({ text, err });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setHudNotice(null);
    }, 2600);
  }, []);

  const refreshSavedConfig = useCallback(async () => {
    try {
      const cfg = await callBridge<SavedSpaceCalibConfig>('spacecalib.get_saved_config');
      if (cfg && typeof cfg.enabled === 'boolean') {
        setSavedConfig(cfg);
      }
    } catch {
      // Ignore if bridge not ready
    }
  }, []);

  const refreshSharedBodyMap = useCallback(async () => {
    try {
      const map = await loadSharedBodyMap();
      setSharedBodyMap(map);
    } catch {
      // Ignore if unavailable
    }
  }, []);

  useEffect(() => {
    void refreshSavedConfig();
    void refreshSharedBodyMap();
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (renderTimerRef.current !== null) window.clearTimeout(renderTimerRef.current);
    };
  }, [refreshSavedConfig, refreshSharedBodyMap]);

  // Sync telemetry & shared body map ONLY while visible in VR (0 React re-renders while hidden)
  useEffect(() => {
    if (effectiveVisible) {
      setRenderState(liveStateRef.current);
      void refreshSavedConfig();
      void refreshSharedBodyMap();
    }
  }, [effectiveVisible, telemetryConnected, liveStateRef, refreshSavedConfig, refreshSharedBodyMap]);

  useEffect(() => {
    const flushNow = () => {
      if (renderTimerRef.current !== null) {
        window.clearTimeout(renderTimerRef.current);
        renderTimerRef.current = null;
      }
      lastRenderAtRef.current = performance.now();
      setRenderState(liveStateRef.current);
    };

    const unsub = subscribeTelemetry(() => {
      if (!effectiveVisibleRef.current) return;
      const next = liveStateRef.current;
      const now = performance.now();
      const elapsed = now - lastRenderAtRef.current;

      setRenderState((prev) => {
        const discreteChanged =
          !prev ||
          !next ||
          prev.devices.length !== next.devices.length ||
          prev.spaceCalib?.state !== next.spaceCalib?.state ||
          prev.spaceCalib?.enabled !== next.spaceCalib?.enabled ||
          prev.spaceCalib?.continuous !== next.spaceCalib?.continuous ||
          prev.spaceCalib?.hideHeadTracker !== next.spaceCalib?.hideHeadTracker ||
          prev.spaceCalib?.qualityGrade !== next.spaceCalib?.qualityGrade ||
          prev.spaceCalib?.needsMultiAxisHint !== next.spaceCalib?.needsMultiAxisHint;

        if (discreteChanged || elapsed >= 125) {
          lastRenderAtRef.current = now;
          return next;
        }
        if (renderTimerRef.current === null) {
          renderTimerRef.current = window.setTimeout(flushNow, 125 - elapsed);
        }
        return prev;
      });
    });

    return () => {
      unsub();
      if (renderTimerRef.current !== null) {
        window.clearTimeout(renderTimerRef.current);
        renderTimerRef.current = null;
      }
    };
  }, [liveStateRef, subscribeTelemetry]);

  // VR Laser Input Protocol (VrInputEvent[] & single VrInputEvent) + 28px Click-Slop Engine
  useEffect(() => {
    let unsubVis: (() => void) | null = null;
    let unsubInput: (() => void) | null = null;
    let unsubReply: (() => void) | null = null;
    let disposed = false;

    const pos = { x: OVERLAY_REF_W * 0.5, y: OVERLAY_REF_H * 0.5 };
    let isPressed = false;
    let hoveredActionEl: Element | null = null;
    let downLock: { el: Element | null; x: number; y: number } = {
      el: null,
      x: 0,
      y: 0,
    };
    let activeInputEl: HTMLInputElement | null = null;

    const isDisabledEl = (el: Element | null): boolean =>
      el instanceof HTMLButtonElement && el.disabled;

    const setHoverTarget = (next: Element | null) => {
      if (hoveredActionEl === next) return;
      if (hoveredActionEl) hoveredActionEl.removeAttribute('data-vr-hover');
      hoveredActionEl = next;
      if (hoveredActionEl && !isDisabledEl(hoveredActionEl)) {
        hoveredActionEl.setAttribute('data-vr-hover', 'true');
      }
    };

    const clearDownLock = () => {
      if (downLock.el) {
        downLock.el.removeAttribute('data-vr-active');
      }
      downLock = { el: null, x: 0, y: 0 };
    };

    const triggerVrClick = (el: Element) => {
      if (el instanceof HTMLElement) {
        el.click();
      } else {
        el.dispatchEvent(
          new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: pos.x,
            clientY: pos.y,
          }),
        );
      }
    };

    const updateCrosshair = (visible: boolean) => {
      const cur = cursorRef.current;
      const ring = cursorRingRef.current;
      if (!cur || !ring) return;
      if (!visible) {
        cur.classList.add('hidden');
        return;
      }
      cur.classList.remove('hidden');
      const scale = isPressed ? 0.8 : 1;
      cur.style.transform = `translate3d(${pos.x - 12}px, ${pos.y - 12}px, 0) scale(${scale})`;
      if (isPressed) {
        ring.className =
          'flex size-6 items-center justify-center rounded-full bg-emerald-400/25 ring-2 ring-emerald-300 shadow-[0_0_16px_rgba(52,211,153,0.85)]';
      } else {
        ring.className =
          'flex size-6 items-center justify-center rounded-full bg-cyan-400/15 ring-2 ring-cyan-400 shadow-[0_0_14px_rgba(34,211,238,0.7)]';
      }
    };

    const findActionElement = (x: number, y: number): Element | null => {
      const hit = document.elementFromPoint(x, y);
      if (!hit) return null;
      return hit.closest('button, [data-vr-action]');
    };

    const handleSingleEvent = (ev: VrInputEvent) => {
      if (!ev || typeof ev.kind !== 'string') return;
      const sx = window.innerWidth / OVERLAY_REF_W;
      const sy = window.innerHeight / OVERLAY_REF_H;

      if (typeof ev.x === 'number' && typeof ev.y === 'number') {
        pos.x = ev.x * sx;
        pos.y = ev.y * sy;
      }

      if (ev.kind === 'leave') {
        isPressed = false;
        setHoverTarget(null);
        clearDownLock();
        updateCrosshair(false);
        return;
      }

      if (ev.kind === 'key_done' && activeInputEl && typeof ev.text === 'string') {
        const nativeSetter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value',
        )?.set;
        nativeSetter?.call(activeInputEl, ev.text);
        activeInputEl.dispatchEvent(new Event('input', { bubbles: true }));
        activeInputEl.dispatchEvent(new Event('change', { bubbles: true }));
        activeInputEl = null;
        return;
      }

      if (ev.kind === 'scroll') {
        scrollRef.current?.scrollBy({
          top: (ev.dy ?? 0) * -140,
          behavior: 'smooth',
        });
        return;
      }

      if (ev.kind === 'move') {
        updateCrosshair(true);
        const actionEl = findActionElement(pos.x, pos.y);
        setHoverTarget(actionEl);
        return;
      }

      if (ev.kind === 'down') {
        isPressed = true;
        updateCrosshair(true);
        const actionEl = findActionElement(pos.x, pos.y);
        setHoverTarget(actionEl);
        clearDownLock();
        if (actionEl && !isDisabledEl(actionEl)) {
          actionEl.setAttribute('data-vr-active', 'true');
          downLock = { el: actionEl, x: pos.x, y: pos.y };
        }
        return;
      }

      if (ev.kind === 'up') {
        isPressed = false;
        updateCrosshair(true);
        const locked = downLock.el;
        const dist = Math.hypot(pos.x - downLock.x, pos.y - downLock.y);
        clearDownLock();

        if (locked && dist <= CLICK_SLOP_PX && !isDisabledEl(locked)) {
          triggerVrClick(locked);
          return;
        }

        const hit = document.elementFromPoint(pos.x, pos.y);
        if (hit instanceof HTMLInputElement && (hit.type === 'text' || hit.type === 'number')) {
          activeInputEl = hit;
          void showVrKeyboard(hit.placeholder || '输入内容', hit.value, 1);
          return;
        }

        const fallbackBtn = findActionElement(pos.x, pos.y);
        if (fallbackBtn && !isDisabledEl(fallbackBtn)) {
          triggerVrClick(fallbackBtn);
        }
      }
    };

    void (async () => {
      const u1 = await onEvent<{ visible: boolean }>('xjb://vr-visibility', (v) => {
        if (!disposed) setOverlayVisible(Boolean(v?.visible));
      });
      const u2 = await onEvent<VrInputEvent | VrInputEvent[]>('xjb://vr-input', (payload) => {
        if (disposed || !payload) return;
        const events = Array.isArray(payload) ? payload : [payload];
        for (const ev of events) {
          handleSingleEvent(ev);
        }
      });
      const u3 = await onEvent<{ ok?: boolean; error?: string }>('xjb://telemetry-reply', (rep) => {
        if (!disposed && rep && rep.ok === false && rep.error) {
          showNotice(
            rep.error.includes('no haptics') ? '该设备硬件不支持震动/闪灯识别' : rep.error,
            true,
          );
        }
      });
      if (disposed) {
        u1();
        u2();
        u3();
      } else {
        unsubVis = u1;
        unsubInput = u2;
        unsubReply = u3;
      }
    })();

    return () => {
      disposed = true;
      unsubVis?.();
      unsubInput?.();
      unsubReply?.();
      setHoverTarget(null);
      clearDownLock();
    };
  }, [showNotice]);

  const state = telemetryConnected ? renderState : null;
  const sc = state?.spaceCalib;

  // Optimistic local overrides for crisp instant VR trigger response
  const [optPatch, setOptPatch] = useState<Partial<SavedSpaceCalibConfig>>({});
  const optTimerRef = useRef<number | null>(null);

  const commitOptimistic = (patch: Partial<SavedSpaceCalibConfig>) => {
    setOptPatch((prev) => ({ ...prev, ...patch }));
    setSavedConfig((prev) => ({ ...prev, ...patch }));
    if (optTimerRef.current !== null) window.clearTimeout(optTimerRef.current);
    optTimerRef.current = window.setTimeout(() => {
      optTimerRef.current = null;
      setOptPatch({});
    }, 1200);
  };

  useEffect(() => {
    return () => {
      if (optTimerRef.current !== null) window.clearTimeout(optTimerRef.current);
    };
  }, []);

  const spaceEnabled = optPatch.enabled ?? sc?.enabled ?? savedConfig.enabled;
  const autoApply = optPatch.autoApply ?? sc?.autoApply ?? savedConfig.autoApply;
  const isContinuousOn = optPatch.continuous ?? sc?.continuous ?? savedConfig.continuous;
  const hideHeadTracker =
    optPatch.hideHeadTracker ?? sc?.hideHeadTracker ?? savedConfig.hideHeadTracker;
  const activeContSerial =
    optPatch.contTrackerSerial ?? sc?.contTrackerSerial ?? savedConfig.contTrackerSerial;

  // Resolve HMD (streaming or native Lighthouse fallback)
  const resolvedHmd = useMemo<TelemetryHmd | null>(() => {
    if (!state) return null;
    if (state.hmd && state.hmd.connected) return state.hmd;
    const native = state.devices.find((d) => d.role === 'hmd' && d.connected);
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
  }, [state]);

  const trackerNames = useMemo<Record<string, string>>(() => {
    const raw = state?.settings?.trackerNames;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  }, [state?.settings]);

  const lhDevices = useMemo<TelemetryDevice[]>(() => {
    if (!state) return [];
    return state.devices.filter(
      (d) =>
        d.role !== 'base' &&
        !(resolvedHmd && resolvedHmd.nativeLighthouse && d.serial === resolvedHmd.serial),
    );
  }, [state, resolvedHmd]);

  const extDevices = useMemo<TelemetryExternalDevice[]>(() => {
    if (!state?.externalDevices) return [];
    const rank = (ed: TelemetryExternalDevice) =>
      ed.hand === 'left' ? 0 : ed.hand === 'right' ? 1 : 2;
    return [...state.externalDevices].filter((ed) => ed.connected).sort((a, b) => rank(a) - rank(b));
  }, [state?.externalDevices]);

  const [baseNames] = useBaseNames();
  const knownBases = useMemo<TelemetryBase[]>(() => {
    if (!state?.bases) return [];
    return [...state.bases].sort((a, b) => Number(a.channel || 99) - Number(b.channel || 99));
  }, [state?.bases]);

  // Map receivers by connected device serial AND by "slot:<dongleSerial>:<slot>"
  const { receiverBySerial, receiverByItemKey } = useMemo(() => {
    const bySerial = new Map<string, TelemetryReceiver>();
    const byKey = new Map<string, TelemetryReceiver>();
    if (!state?.receivers) return { receiverBySerial: bySerial, receiverByItemKey: byKey };
    for (const r of state.receivers) {
      if (typeof r.connected === 'string' && r.connected.trim()) {
        bySerial.set(r.connected.trim(), r);
      }
      if (r.serial) {
        bySerial.set(r.serial, r);
        const baseDongle = r.serial.includes(':') ? r.serial.split(':')[0] : r.serial;
        if (typeof r.slot === 'number') {
          byKey.set(`slot:${baseDongle}:${r.slot}`, r);
        }
      }
    }
    return { receiverBySerial: bySerial, receiverByItemKey: byKey };
  }, [state?.receivers]);

  // Build HMD status for Tarkov HUD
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
      battery: normalizeBatteryPct(resolvedHmd.battery),
      charging: Boolean(resolvedHmd.charging),
      badgeText: 'HMD',
      subText: resolvedHmd.model || resolvedHmd.serial,
      wiredLabel: '有线',
      opticalState: isOk ? 'ok' : 'standby',
      detailLeft: isOk ? '定位正常' : '待机 / 丢步',
      detailRight: [hzText, ipdText].filter(Boolean).join(' · ') || '有线供电',
    };
  }, [resolvedHmd]);

  // Merge shared desktop body map + driver trackerNames (Doorman Flash / settings.json)
  // + active continuous head tracker + LH/streaming controllers into Tarkov 11 body slots
  const { slotBindings, slotStatuses, unassignedLh, unassignedExt } = useMemo(() => {
    const bindings: Partial<Record<TarkovBodySlotId, ResolvedBodyBinding>> = {};
    const assignedLhSerials = new Set<string>();
    const assignedExtKeys = new Set<string>();

    const makeLhBinding = (
      slotId: TarkovBodySlotId,
      dv: TelemetryDevice,
      savedEntry?: SharedBodyMapEntry,
      rxOverride?: TelemetryReceiver,
    ): ResolvedBodyBinding => {
      const rx = rxOverride ?? receiverBySerial.get(dv.serial);
      const seeingSet = getDeviceSeeingBases(dv);
      const seeingCount = seeingSet.size > 0 ? seeingSet.size : dv.basesSeen;
      const litOk = isDeviceLitOk(dv, seeingCount);
      const coasting = dv.connected && dv.state === 'coasting';
      const isHeadRef = Boolean(spaceEnabled && activeContSerial === dv.serial);

      const badgeText =
        typeof rx?.slot === 'number'
          ? `S${rx.slot}`
          : savedEntry?.badge
            ? savedEntry.badge
            : isHeadRef
              ? '头追'
              : dv.role === 'controller'
                ? '手柄'
                : '原装';

      const lossVal = dv.connected && typeof rx?.loss === 'number' ? rx.loss : null;
      const rssiVal =
        dv.connected && Array.isArray(rx?.rssi) && rx.rssi[0] < 0 ? rx.rssi[0] : null;
      const fpsVal =
        dv.connected && typeof rx?.framesPerSec === 'number' ? rx.framesPerSec : null;

      return {
        slotId,
        kind: 'lh',
        lhDevice: dv,
        receiver: rx,
        savedEntry,
        displayName: trackerNames[dv.serial] || roleFallbackName(dv),
        status: {
          bound: true,
          online: dv.connected,
          battery: normalizeBatteryPct(dv.battery),
          charging: dv.charging,
          badgeText,
          subText: dv.serial,
          lossPercent: lossVal,
          rssiDbm: rssiVal,
          fps: fpsVal,
          opticalState: dv.connected ? (litOk ? 'ok' : coasting ? 'coasting' : 'lost') : undefined,
          seeingBases: dv.connected ? seeingCount : null,
        },
      };
    };

    const makeExtBinding = (
      slotId: TarkovBodySlotId,
      ed: TelemetryExternalDevice,
    ): ResolvedBodyBinding => ({
      slotId,
      kind: 'ext',
      extDevice: ed,
      displayName: extControllerTitle(ed),
      status: {
        bound: true,
        online: ed.connected,
        battery: normalizeBatteryPct(ed.battery),
        charging: ed.charging,
        badgeText: '串流',
        subText: ed.serial,
        opticalState: ed.valid ? 'ok' : 'standby',
        detailLeft: ed.valid ? '定位正常' : '待机',
        detailRight: ed.model ? ed.model.slice(0, 12) : '串流手柄',
      },
    });

    // Pass 1: Shared cross-process body map (saved by Desktop DevicesView)
    if (sharedBodyMap?.slots) {
      for (const meta of TARKOV_BODY_SLOTS) {
        const entry = sharedBodyMap.slots[meta.id];
        if (!entry || !entry.itemKey) continue;
        const rxFromKey = receiverByItemKey.get(entry.itemKey);
        const rxConnectedSerial =
          rxFromKey && typeof rxFromKey.connected === 'string' ? rxFromKey.connected.trim() : '';
        const targetSerial = entry.serial?.trim() || rxConnectedSerial;
        const dv = targetSerial
          ? lhDevices.find((d) => d.serial === targetSerial && !assignedLhSerials.has(d.serial))
          : undefined;
        if (dv) {
          bindings[meta.id] = makeLhBinding(meta.id, dv, entry, rxFromKey);
          assignedLhSerials.add(dv.serial);
        } else {
          bindings[meta.id] = {
            slotId: meta.id,
            kind: 'offline_saved',
            savedEntry: entry,
            receiver: rxFromKey,
            displayName: entry.serial || entry.itemKey,
            status: {
              bound: true,
              online: false,
              battery: null,
              charging: false,
              badgeText:
                entry.badge || (typeof entry.slot === 'number' ? `S${entry.slot}` : '原装'),
              subText: entry.serial || entry.itemKey,
            },
          };
        }
      }
    }

    // Pass 2: Driver telemetry trackerNames (Doorman Flash nicknames & settings.json)
    for (const dv of lhDevices) {
      if (assignedLhSerials.has(dv.serial)) continue;
      const matched = matchSlotByNickname(trackerNames[dv.serial]);
      if (matched && !bindings[matched]) {
        bindings[matched] = makeLhBinding(matched, dv);
        assignedLhSerials.add(dv.serial);
      }
    }

    // Pass 3: Continuous calibration head tracker fallback -> head_tk
    if (!bindings.head_tk && activeContSerial) {
      const headDv = lhDevices.find(
        (d) => d.serial === activeContSerial && !assignedLhSerials.has(d.serial),
      );
      if (headDv) {
        bindings.head_tk = makeLhBinding('head_tk', headDv);
        assignedLhSerials.add(headDv.serial);
      }
    }

    // Pass 4: Lighthouse controllers -> left_hand / right_hand
    for (const dv of lhDevices) {
      if (assignedLhSerials.has(dv.serial) || dv.role !== 'controller') continue;
      if (isLeftHand(dv.hand) && !bindings.left_hand) {
        bindings.left_hand = makeLhBinding('left_hand', dv);
        assignedLhSerials.add(dv.serial);
      } else if (isRightHand(dv.hand) && !bindings.right_hand) {
        bindings.right_hand = makeLhBinding('right_hand', dv);
        assignedLhSerials.add(dv.serial);
      }
    }

    // Pass 5: External streaming controllers (Quest / Pico / etc.) -> left_hand / right_hand
    for (const ed of extDevices) {
      if (ed.role !== 'controller') continue;
      const key = `${ed.id}-${ed.serial}`;
      if (ed.hand === 'left' && !bindings.left_hand) {
        bindings.left_hand = makeExtBinding('left_hand', ed);
        assignedExtKeys.add(key);
      } else if (ed.hand === 'right' && !bindings.right_hand) {
        bindings.right_hand = makeExtBinding('right_hand', ed);
        assignedExtKeys.add(key);
      }
    }

    const statuses: Partial<Record<TarkovBodySlotId, TarkovSlotStatus>> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const b = bindings[meta.id];
      if (b) statuses[meta.id] = b.status;
    }

    const unLh = lhDevices.filter((d) => !assignedLhSerials.has(d.serial));
    const unExt = extDevices.filter((ed) => !assignedExtKeys.has(`${ed.id}-${ed.serial}`));

    return {
      slotBindings: bindings,
      slotStatuses: statuses,
      unassignedLh: unLh,
      unassignedExt: unExt,
    };
  }, [
    sharedBodyMap,
    lhDevices,
    extDevices,
    trackerNames,
    receiverBySerial,
    receiverByItemKey,
    spaceEnabled,
    activeContSerial,
  ]);

  // Default inspected slot: prefer head_tk -> first bound LH slot -> hmd
  const effectiveSelectedSlot = useMemo<TarkovHudSlotKey>(() => {
    if (selectedSlot === 'hmd') return 'hmd';
    if (selectedSlot && slotBindings[selectedSlot]) return selectedSlot;
    if (slotBindings.head_tk) return 'head_tk';
    const firstOnlineLh = TARKOV_BODY_SLOTS.find(
      (m) => slotBindings[m.id]?.kind === 'lh' && slotBindings[m.id]?.lhDevice?.connected,
    );
    if (firstOnlineLh) return firstOnlineLh.id;
    const firstBound = TARKOV_BODY_SLOTS.find((m) => Boolean(slotBindings[m.id]));
    if (firstBound) return firstBound.id;
    return 'hmd';
  }, [selectedSlot, slotBindings]);

  const pickDefaultTrackerSerial = useCallback((): string => {
    if (activeContSerial && lhDevices.some((d) => d.serial === activeContSerial && d.connected)) {
      return activeContSerial;
    }
    const firstTracker = lhDevices.find((d) => d.connected && d.role === 'tracker');
    if (firstTracker) return firstTracker.serial;
    const firstAny = lhDevices.find((d) => d.connected);
    return firstAny?.serial ?? activeContSerial ?? '';
  }, [activeContSerial, lhDevices]);

  // Top Control Deck Actions
  const handleToggleMasterEnabled = async () => {
    const next = !spaceEnabled;
    commitOptimistic({ enabled: next });
    try {
      await callBridge('spacecalib.update_saved_config', { enabled: next, autoApply });
      if (telemetryConnected) {
        await sendTelemetryCmd({
          cmd: 'spaceCalib',
          action: 'setEnabled',
          enabled: next,
          autoApply,
        });
      }
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const isSampling = sc?.state === 'sampling' || sc?.state === 'computing';

  const handleRecalibrate = async () => {
    if (!telemetryConnected || !spaceEnabled) return;
    try {
      if (isSampling) {
        await sendTelemetryCmd({ cmd: 'spaceCalib', action: 'cancel' });
        return;
      }
      if (isContinuousOn) {
        await sendTelemetryCmd({ cmd: 'spaceCalib', action: 'resetMount' });
        return;
      }
      const targetSer = sc?.targetSerial || pickDefaultTrackerSerial();
      if (!targetSer) {
        showNotice('未检测到在线基站追踪器或手柄', true);
        return;
      }
      const refSer = resolvedHmd?.serial || 'hmd';
      await callBridge('spacecalib.update_saved_config', {
        refSerial: refSer,
        targetSerial: targetSer,
      });
      await sendTelemetryCmd({
        cmd: 'spaceCalib',
        action: 'startStatic',
        refSerial: refSer,
        targetSerial: targetSer,
        speed: sc?.speed || savedConfig.speed || 'normal',
      });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleSetContinuousMode = async (nextCont: boolean) => {
    if (nextCont === isContinuousOn && spaceEnabled) return;
    const chosenSer = pickDefaultTrackerSerial();
    if (nextCont && !chosenSer) {
      showNotice('未找到可绑定的在线追踪器', true);
      return;
    }
    commitOptimistic({
      enabled: true,
      continuous: nextCont,
      contTrackerSerial: chosenSer || activeContSerial,
    });
    try {
      await callBridge('spacecalib.update_saved_config', {
        enabled: true,
        continuous: nextCont,
        contTrackerSerial: chosenSer || activeContSerial,
        hideHeadTracker,
      });
      if (telemetryConnected) {
        if (!spaceEnabled) {
          await sendTelemetryCmd({
            cmd: 'spaceCalib',
            action: 'setEnabled',
            enabled: true,
            autoApply,
          });
        }
        await sendTelemetryCmd({
          cmd: 'spaceCalib',
          action: 'setContinuous',
          enabled: nextCont,
          trackerSerial: chosenSer || activeContSerial,
          hideTracker: hideHeadTracker,
          hideHeadTracker,
        });
      }
      showNotice(nextCont ? '已切换至连续校准' : '已切换至单次校准');
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleToggleHideHeadTracker = async () => {
    if (!spaceEnabled) return;
    const nextHide = !hideHeadTracker;
    const chosenSer = pickDefaultTrackerSerial();
    commitOptimistic({ hideHeadTracker: nextHide });
    try {
      await callBridge('spacecalib.update_saved_config', { hideHeadTracker: nextHide });
      if (telemetryConnected && isContinuousOn && chosenSer) {
        await sendTelemetryCmd({
          cmd: 'spaceCalib',
          action: 'setContinuous',
          enabled: true,
          trackerSerial: chosenSer,
          hideTracker: nextHide,
          hideHeadTracker: nextHide,
        });
      }
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleBindHeadTracker = async (serial: string) => {
    commitOptimistic({ enabled: true, continuous: true, contTrackerSerial: serial });
    try {
      await callBridge('spacecalib.update_saved_config', {
        enabled: true,
        continuous: true,
        contTrackerSerial: serial,
        hideHeadTracker,
      });
      if (telemetryConnected) {
        if (!spaceEnabled) {
          await sendTelemetryCmd({
            cmd: 'spaceCalib',
            action: 'setEnabled',
            enabled: true,
            autoApply,
          });
        }
        await sendTelemetryCmd({
          cmd: 'spaceCalib',
          action: 'setContinuous',
          enabled: true,
          trackerSerial: serial,
          hideTracker: hideHeadTracker,
          hideHeadTracker,
        });
      }
      showNotice(`已将 ${shortSerial(serial)} 设为连续校准头追`);
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleIdentify = async (serial: string) => {
    if (!telemetryConnected) return;
    try {
      await sendTelemetryCmd({ cmd: 'identify', serial });
      showNotice(`已向 ${shortSerial(serial)} 发送闪灯/震动识别`);
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  // Progress calculation
  const samplePct = useMemo(() => {
    if (!sc) return 0;
    if (typeof sc.progress === 'number' && sc.progress > 0) {
      return Math.max(0, Math.min(100, sc.progress <= 1 ? sc.progress * 100 : sc.progress));
    }
    if (sc.samplesTarget > 0) {
      return Math.max(0, Math.min(100, (sc.samplesCollected / sc.samplesTarget) * 100));
    }
    return sc.state === 'learning_mount' ? 50 : 0;
  }, [sc]);

  const vrQualityBadge = useMemo<{ label: string; cls: string; dotCls: string } | null>(() => {
    if (!spaceEnabled || !telemetryConnected || !sc) return null;
    if ((sc.state === 'sampling' || sc.state === 'learning_mount') && sc.needsMultiAxisHint) {
      return {
        label: '请多轴转动',
        cls: 'bg-amber-500/12 text-amber-200 ring-amber-400/35',
        dotCls: 'bg-amber-400',
      };
    }
    let grade = sc.qualityGrade;
    if (!grade && sc.active && sc.rmsErrorMm > 0) {
      if (sc.rmsErrorMm <= 8) grade = 'excellent';
      else if (sc.rmsErrorMm <= 18) grade = 'good';
      else if (sc.rmsErrorMm <= 35) grade = 'fair';
      else grade = 'poor';
    }
    switch (grade) {
      case 'excellent':
        return {
          label: '数据极佳',
          cls: 'bg-white/[0.06] text-zinc-100 ring-white/12',
          dotCls: 'bg-emerald-400',
        };
      case 'good':
        return {
          label: '数据良好',
          cls: 'bg-white/[0.06] text-zinc-100 ring-white/12',
          dotCls: 'bg-sky-400',
        };
      case 'fair':
        return {
          label: '数据一般',
          cls: 'bg-amber-500/12 text-amber-200 ring-amber-400/35',
          dotCls: 'bg-amber-400',
        };
      case 'poor':
        return {
          label: '数据偏弱',
          cls: 'bg-rose-500/12 text-rose-200 ring-rose-400/35',
          dotCls: 'bg-rose-400',
        };
      default:
        return null;
    }
  }, [spaceEnabled, telemetryConnected, sc]);

  const seenBasesCount = knownBases.filter((b) => b.seen).length;
  const equippedCount = Object.values(slotStatuses).filter((s) => s?.bound).length;
  const batterySamples = [
    ...(hmdHudStatus.online && hmdHudStatus.battery !== null ? [hmdHudStatus.battery] : []),
    ...Object.values(slotStatuses).flatMap((s) =>
      s?.bound && s.online && s.battery !== null ? [s.battery] : [],
    ),
  ];
  const avgBattery =
    batterySamples.length > 0
      ? Math.round(batterySamples.reduce((a, b) => a + b, 0) / batterySamples.length)
      : null;

  const hmdFullTitle = resolvedHmd
    ? resolvedHmd.manufacturer &&
      resolvedHmd.model &&
      !resolvedHmd.model.toLowerCase().includes(resolvedHmd.manufacturer.toLowerCase())
      ? `${resolvedHmd.manufacturer} ${resolvedHmd.model}`
      : resolvedHmd.model || 'SteamVR 头显'
    : '未连接头显';

  const selectedBinding =
    effectiveSelectedSlot === 'hmd' ? null : (slotBindings[effectiveSelectedSlot] ?? null);
  const hasUnassigned = unassignedLh.length > 0 || unassignedExt.length > 0;
  const isLearningOrSampling =
    sc?.state === 'sampling' || sc?.state === 'computing' || sc?.state === 'learning_mount';

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-[#0a0b0e] p-4 text-zinc-100 select-none">
      {/* Crisp Monochrome VR Laser Hover/Press Rules */}
      <style>{`
        button[data-vr-hover="true"], div[data-vr-hover="true"] {
          box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.72) !important;
        }
        button[data-vr-active="true"], div[data-vr-active="true"] {
          transform: scale(0.98);
          box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.96) !important;
        }
        g[data-vr-hover="true"] > rect {
          stroke: rgba(255, 255, 255, 0.9) !important;
          stroke-width: 2 !important;
        }
        g[data-vr-hover="true"] > path {
          stroke: #ffffff !important;
        }
      `}</style>

      {/* ZONE 1: Single Slim Status Bar (Brand + Base Stations | Calibration Status + Quality Badge) */}
      <header className="flex shrink-0 items-center justify-between gap-4 rounded-2xl bg-[#13151a] px-4 py-3 ring-1 ring-inset ring-white/[0.08]">
        {/* Left: Brand + Driver Status + Integrated Base Stations */}
        <div className="flex min-w-0 items-center gap-3.5">
          <div className="flex items-center gap-2.5">
            <PixelBrandMark className="size-8 shrink-0" />
            <span className="text-lg font-bold tracking-tight text-white">XJBHouse VR</span>
            <span
              className={`size-2.5 rounded-full ${
                telemetryConnected ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
              title={telemetryConnected ? '定位驱动在线' : '等待定位驱动'}
            />
          </div>

          <span className="h-5 w-px bg-white/10" aria-hidden="true" />

          <div className="flex items-center gap-2 rounded-xl bg-white/[0.04] px-3 py-1.5 ring-1 ring-inset ring-white/[0.07]">
            <ViewfinderCircleIcon className="size-4 shrink-0 text-zinc-400" />
            <span className="text-sm font-semibold text-zinc-300">基站 {seenBasesCount}</span>
            {knownBases.length > 0 && (
              <div className="flex items-center gap-2 pl-1">
                {knownBases.map((b) => (
                  <span
                    key={b.serial}
                    className={`inline-flex items-center gap-1.5 font-mono text-sm font-semibold ${
                      b.seen ? 'text-zinc-100' : 'text-zinc-500'
                    }`}
                  >
                    <span
                      className={`size-2 rounded-full ${
                        b.seen ? 'bg-emerald-400' : 'bg-zinc-600'
                      }`}
                    />
                    {baseNames[b.serial]
                      ? `${baseNames[b.serial]} · Ch${b.channel || '?'}`
                      : `Ch${b.channel || '?'}`}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: Transient Notice + Calibration Alignment Status + Single Quality Badge */}
        <div className="flex shrink-0 items-center gap-2.5">
          {hudNotice && (
            <div
              className={`rounded-xl px-3.5 py-1.5 text-sm font-bold ${
                hudNotice.err ? 'bg-rose-600 text-white' : 'bg-white text-zinc-950'
              }`}
            >
              {hudNotice.text}
            </div>
          )}

          {!telemetryConnected ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-amber-500/12 px-3.5 py-1.5 text-sm font-bold text-amber-200 ring-1 ring-inset ring-amber-400/35">
              <span className="size-2 rounded-full bg-amber-400" />
              <span>等待驱动</span>
            </div>
          ) : !spaceEnabled ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-white/[0.05] px-3.5 py-1.5 text-sm font-bold text-zinc-300 ring-1 ring-inset ring-white/10">
              <span className="size-2 rounded-full bg-zinc-400" />
              <span>纯净直通</span>
            </div>
          ) : isLearningOrSampling ? (
            <div className="inline-flex items-center gap-3 rounded-xl bg-white/[0.08] px-3.5 py-1.5 text-sm font-bold text-white ring-1 ring-inset ring-white/15">
              <span className="size-2 rounded-full bg-amber-400" />
              <span>
                {sc?.state === 'learning_mount'
                  ? '学习偏移'
                  : sc?.state === 'computing'
                    ? '解算中'
                    : '采样中'}
              </span>
              <div className="h-2 w-24 overflow-hidden rounded-full bg-black/60 ring-1 ring-inset ring-white/10">
                <div
                  className="h-full w-full origin-left bg-white"
                  style={{ transform: `scaleX(${samplePct / 100})` }}
                />
              </div>
              <span className="font-mono tabular-nums">{Math.round(samplePct)}%</span>
            </div>
          ) : sc?.state === 'frozen_coasting' || sc?.coastingFrozen ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-amber-500/12 px-3.5 py-1.5 text-sm font-bold text-amber-200 ring-1 ring-inset ring-amber-400/35">
              <span className="size-2 rounded-full bg-amber-400" />
              <span>遮挡锁定</span>
            </div>
          ) : sc?.state === 'aligned' || sc?.active || (isContinuousOn && sc?.mountLearned) ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-white/[0.06] px-3.5 py-1.5 text-sm font-bold text-zinc-100 ring-1 ring-inset ring-white/12">
              <span className="size-2 rounded-full bg-emerald-400" />
              <span>空间已对齐</span>
            </div>
          ) : (
            <div className="inline-flex items-center gap-2 rounded-xl bg-white/[0.05] px-3.5 py-1.5 text-sm font-bold text-zinc-300 ring-1 ring-inset ring-white/10">
              <span className="size-2 rounded-full bg-zinc-400" />
              <span>待校准</span>
            </div>
          )}

          {vrQualityBadge && (
            <div
              className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-1.5 text-sm font-bold ring-1 ring-inset ${vrQualityBadge.cls}`}
            >
              <span className={`size-2 rounded-full ${vrQualityBadge.dotCls}`} />
              <span>{vrQualityBadge.label}</span>
            </div>
          )}
        </div>
      </header>

      {/* ZONE 2: Clean Two-Column Workspace (Body HUD Hero + Control & Inspector Sidebar) */}
      <main className="mt-3 min-h-0 flex-1 overflow-hidden">
        {!telemetryConnected ||
        (!resolvedHmd && lhDevices.length === 0 && extDevices.length === 0 && equippedCount === 0) ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 rounded-2xl bg-[#13151a] p-8 ring-1 ring-inset ring-white/[0.08]">
            <CpuChipIcon className="size-12 text-zinc-500" />
            <div className="text-xl font-bold text-zinc-100">
              {!telemetryConnected ? '正在等待 SteamVR 定位驱动连接' : '暂未检测到在线追踪设备'}
            </div>
          </div>
        ) : (
          <div className="grid h-full grid-cols-[minmax(0,1fr)_384px] gap-3">
            {/* Left Primary Canvas: Clean Big-Font Tarkov Body HUD */}
            <section className="flex min-h-0 flex-col rounded-2xl bg-[#13151a] p-4 ring-1 ring-inset ring-white/[0.08]">
              <div className="mb-3 flex shrink-0 items-center justify-between gap-3 px-1">
                <div className="flex items-center gap-3">
                  <span className="text-base font-bold text-white">全身装备</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-zinc-400">
                    {equippedCount} / 11
                  </span>
                </div>

                {avgBattery !== null && (
                  <div className="inline-flex items-center gap-2 rounded-xl bg-white/[0.05] px-3 py-1 font-mono text-sm font-bold tabular-nums text-zinc-100 ring-1 ring-inset ring-white/[0.08]">
                    <span
                      className={`size-2 rounded-full ${
                        avgBattery >= 50
                          ? 'bg-emerald-400'
                          : avgBattery >= 20
                            ? 'bg-amber-400'
                            : 'bg-rose-400'
                      }`}
                    />
                    <span>平均电量 {avgBattery}%</span>
                  </div>
                )}
              </div>

              <TarkovBodyHud
                isDark={true}
                vrClean={true}
                hmdStatus={hmdHudStatus}
                slotStatuses={slotStatuses}
                selectedSlot={effectiveSelectedSlot}
                onSelectSlot={(slot) => setSelectedSlot(slot)}
                className="min-h-0 bg-[#0d0f13]"
                svgClassName="h-full w-full"
              />
            </section>

            {/* Right Sidebar: Calibration Controls (Top) + Selected Slot Inspector (Bottom) */}
            <aside className="flex min-h-0 flex-col gap-3 overflow-hidden">
              {/* Card 1: Clean Spatial Calibration Control Panel */}
              <section className="flex shrink-0 flex-col gap-3 rounded-2xl bg-[#13151a] p-4 ring-1 ring-inset ring-white/[0.08]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-base font-bold text-white">空间校准</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-zinc-400">
                    {sc && (sc.active || sc.rmsErrorMm > 0)
                      ? `残差 ${sc.rmsErrorMm.toFixed(2)} mm`
                      : '未校准'}
                  </span>
                </div>

                {/* Clean Monochrome Segmented Mode Switcher */}
                <div
                  role="tablist"
                  aria-label="校准模式"
                  className="grid grid-cols-2 gap-1.5 rounded-xl bg-[#0b0d11] p-1 ring-1 ring-inset ring-white/[0.07]"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={spaceEnabled && isContinuousOn}
                    disabled={isSampling}
                    onClick={() => void handleSetContinuousMode(true)}
                    className={`min-h-[46px] cursor-pointer rounded-lg text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                      spaceEnabled && isContinuousOn
                        ? 'bg-zinc-700/90 text-white shadow-sm ring-1 ring-inset ring-white/20'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    连续校准
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={spaceEnabled && !isContinuousOn}
                    disabled={isSampling}
                    onClick={() => void handleSetContinuousMode(false)}
                    className={`min-h-[46px] cursor-pointer rounded-lg text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                      spaceEnabled && !isContinuousOn
                        ? 'bg-zinc-700/90 text-white shadow-sm ring-1 ring-inset ring-white/20'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    单次校准
                  </button>
                </div>

                {/* Sole High-Contrast Primary CTA */}
                {!spaceEnabled ? (
                  <button
                    type="button"
                    onClick={() => void handleToggleMasterEnabled()}
                    className="inline-flex min-h-[52px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-white px-4 text-[15px] font-bold text-zinc-950 transition-colors hover:bg-zinc-200"
                  >
                    <PlayIcon className="size-5 shrink-0" />
                    <span>开启内置校准</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!telemetryConnected}
                    onClick={() => void handleRecalibrate()}
                    className={`inline-flex min-h-[52px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
                      isSampling
                        ? 'bg-rose-600 text-white hover:bg-rose-500'
                        : 'bg-white text-zinc-950 hover:bg-zinc-200'
                    }`}
                  >
                    {isSampling ? (
                      <StopIcon className="size-5 shrink-0" />
                    ) : isContinuousOn ? (
                      <ArrowPathIcon className="size-5 shrink-0" />
                    ) : (
                      <PlayIcon className="size-5 shrink-0" />
                    )}
                    <span>
                      {isSampling
                        ? '取消校准'
                        : isContinuousOn
                          ? '重新学习偏移'
                          : sc?.active
                            ? '重新 8 字校准'
                            : '开始 8 字校准'}
                    </span>
                  </button>
                )}

                {/* Hide Head Tracker Clean Switch Row (Continuous Mode) */}
                {spaceEnabled && isContinuousOn && (
                  <button
                    type="button"
                    onClick={() => void handleToggleHideHeadTracker()}
                    className="flex min-h-[48px] w-full cursor-pointer items-center justify-between rounded-xl bg-white/[0.04] px-3.5 text-left ring-1 ring-inset ring-white/[0.07] transition-colors hover:bg-white/[0.07]"
                  >
                    <span className="inline-flex items-center gap-2.5 text-sm font-semibold text-zinc-200">
                      <EyeSlashIcon className="size-4 text-zinc-400" />
                      <span>游戏中隐藏头追</span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={`inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                        hideHeadTracker ? 'bg-emerald-500' : 'bg-zinc-700'
                      }`}
                    >
                      <span
                        className={`size-5 rounded-full bg-white transition-transform ${
                          hideHeadTracker ? 'translate-x-5' : 'translate-x-0'
                        }`}
                      />
                    </span>
                  </button>
                )}
              </section>

              {/* Card 2: Selected Body Slot Big-Text Inspector (No Duplicate Device List) */}
              <section className="flex min-h-0 flex-1 flex-col justify-between rounded-2xl bg-[#13151a] p-4 ring-1 ring-inset ring-white/[0.08]">
                {effectiveSelectedSlot === 'hmd' ? (
                  <HmdInspectorCard
                    resolvedHmd={resolvedHmd}
                    hmdFullTitle={hmdFullTitle}
                  />
                ) : selectedBinding ? (
                  <BodySlotInspectorCard
                    binding={selectedBinding}
                    knownBases={knownBases}
                    baseNames={baseNames}
                    spaceEnabled={spaceEnabled}
                    isContinuousOn={isContinuousOn}
                    activeContSerial={activeContSerial}
                    telemetryConnected={telemetryConnected}
                    onBindHeadTracker={(ser) => void handleBindHeadTracker(ser)}
                    onIdentify={(ser) => void handleIdentify(ser)}
                  />
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-center">
                    <div className="text-lg font-bold text-zinc-100">
                      {TARKOV_SLOT_BY_ID[effectiveSelectedSlot].hudTitle} · 未装备
                    </div>
                    <div className="text-sm text-zinc-400">
                      点击左侧已装备部位查看详情
                    </div>
                  </div>
                )}
              </section>

              {/* Optional Compact Strip ONLY when Unassigned Online Devices Exist */}
              {hasUnassigned && (
                <section className="flex max-h-[210px] shrink-0 flex-col rounded-2xl bg-[#13151a] p-3.5 ring-1 ring-inset ring-amber-400/25">
                  <div className="mb-2 flex shrink-0 items-center justify-between">
                    <span className="text-sm font-bold text-zinc-100">
                      未装备在线 ({unassignedLh.length + unassignedExt.length})
                    </span>
                  </div>
                  <div ref={scrollRef} className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
                    {unassignedLh.map((dv) => {
                      const batPct = normalizeBatteryPct(dv.battery);
                      const isHeadRef = Boolean(spaceEnabled && activeContSerial === dv.serial);
                      return (
                        <div
                          key={dv.serial}
                          className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.04] px-3 py-2 ring-1 ring-inset ring-white/[0.07]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm font-bold text-white">
                              {trackerNames[dv.serial] || roleFallbackName(dv)}
                            </div>
                            <div className="font-mono text-xs text-zinc-400">
                              {batPct !== null ? `${batPct}%${dv.charging ? '⚡' : ''}` : '在线'}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {dv.role === 'tracker' && (
                              <button
                                type="button"
                                onClick={() => void handleBindHeadTracker(dv.serial)}
                                className="inline-flex min-h-[40px] cursor-pointer items-center justify-center rounded-lg bg-white/[0.08] px-3 text-xs font-bold text-white ring-1 ring-inset ring-white/12 hover:bg-white/[0.14]"
                              >
                                {isHeadRef && isContinuousOn ? '当前头追' : '设为头追'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={!telemetryConnected}
                              onClick={() => void handleIdentify(dv.serial)}
                              className="inline-flex min-h-[40px] cursor-pointer items-center justify-center rounded-lg bg-white/[0.06] px-3 text-xs font-bold text-zinc-200 ring-1 ring-inset ring-white/10 hover:bg-white/[0.12] disabled:opacity-35"
                            >
                              {dv.role === 'tracker' ? '闪灯' : '震动'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                    {unassignedExt.map((ed) => {
                      const batPct = normalizeBatteryPct(ed.battery);
                      return (
                        <div
                          key={`${ed.id}-${ed.serial}`}
                          className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.04] px-3 py-2 ring-1 ring-inset ring-white/[0.07]"
                        >
                          <span className="truncate text-sm font-bold text-white">
                            {extControllerTitle(ed)}
                          </span>
                          <span className="font-mono text-sm font-bold tabular-nums text-zinc-200">
                            {batPct !== null ? `${batPct}%` : '在线'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </aside>
          </div>
        )}
      </main>

      {/* High-Visibility Crisp White-Ring Laser Crosshair (Pure Transform) */}
      <div
        ref={cursorRef}
        className="pointer-events-none fixed top-0 left-0 z-[9999] hidden will-change-transform"
        style={{ transform: 'translate3d(628px, 388px, 0) scale(1)' }}
      >
        <div
          ref={cursorRingRef}
          className="flex size-6 items-center justify-center rounded-full bg-white/15 ring-2 ring-white/90 shadow-[0_0_12px_rgba(255,255,255,0.45)]"
        >
          <span className="size-1.5 rounded-full bg-white" />
        </div>
      </div>
    </div>
  );
}

function HmdInspectorCard({
  resolvedHmd,
  hmdFullTitle,
}: {
  resolvedHmd: TelemetryHmd | null;
  hmdFullTitle: string;
}) {
  if (!resolvedHmd) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 py-6 text-center">
        <div className="text-lg font-bold text-zinc-100">头显 · 未连接</div>
        <div className="text-sm text-zinc-400">请确认 SteamVR 头显已唤醒</div>
      </div>
    );
  }
  const hmdBatPct = normalizeBatteryPct(resolvedHmd.battery);
  const resText =
    resolvedHmd.renderWidth && resolvedHmd.renderHeight
      ? `${resolvedHmd.renderWidth} × ${resolvedHmd.renderHeight}`
      : '--';
  return (
    <div className="flex flex-1 flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="rounded-lg bg-white/[0.08] px-2.5 py-0.5 text-sm font-bold text-white">
              头显
            </span>
            <span className="text-sm font-medium text-zinc-400">
              {resolvedHmd.nativeLighthouse ? '原生光学' : '串流混搭'}
            </span>
          </div>
          <div className="mt-1.5 truncate text-lg font-bold text-white">{hmdFullTitle}</div>
        </div>

        <div className="shrink-0 font-mono text-2xl font-bold tabular-nums text-emerald-400">
          {hmdBatPct !== null ? `${hmdBatPct}%${resolvedHmd.charging ? '⚡' : ''}` : '有线'}
        </div>
      </div>

      <div className="inline-flex w-fit items-center gap-2 rounded-xl bg-white/[0.05] px-3 py-1.5 text-sm font-semibold text-zinc-100 ring-1 ring-inset ring-white/[0.08]">
        <span
          className={`size-2 rounded-full ${
            resolvedHmd.valid && !resolvedHmd.standby ? 'bg-emerald-400' : 'bg-amber-400'
          }`}
        />
        <span>{resolvedHmd.valid && !resolvedHmd.standby ? '定位正常' : '待机 / 丢步'}</span>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <div className="rounded-xl bg-[#0b0d11] px-3.5 py-3.5 ring-1 ring-inset ring-white/[0.06]">
          <div className="text-xs font-medium text-zinc-400">刷新率</div>
          <div className="mt-1.5 font-mono text-xl font-bold tabular-nums text-white">
            {resolvedHmd.refreshHz !== null && Number.isFinite(resolvedHmd.refreshHz)
              ? `${Number.isInteger(resolvedHmd.refreshHz) ? resolvedHmd.refreshHz : resolvedHmd.refreshHz.toFixed(1)} Hz`
              : '--'}
          </div>
        </div>
        <div className="rounded-xl bg-[#0b0d11] px-3.5 py-3.5 ring-1 ring-inset ring-white/[0.06]">
          <div className="text-xs font-medium text-zinc-400">瞳距 IPD</div>
          <div className="mt-1.5 font-mono text-xl font-bold tabular-nums text-white">
            {resolvedHmd.ipdMm !== null && Number.isFinite(resolvedHmd.ipdMm)
              ? `${resolvedHmd.ipdMm.toFixed(1)} mm`
              : '--'}
          </div>
        </div>
        <div className="col-span-2 rounded-xl bg-[#0b0d11] px-3.5 py-3.5 ring-1 ring-inset ring-white/[0.06]">
          <div className="text-xs font-medium text-zinc-400">单眼渲染分辨率</div>
          <div className="mt-1.5 font-mono text-xl font-bold tabular-nums text-white">
            {resText}
          </div>
        </div>
      </div>
    </div>
  );
}

function BodySlotInspectorCard({
  binding,
  knownBases,
  baseNames,
  spaceEnabled,
  isContinuousOn,
  activeContSerial,
  telemetryConnected,
  onBindHeadTracker,
  onIdentify,
}: {
  binding: ResolvedBodyBinding;
  knownBases: TelemetryBase[];
  baseNames: Record<string, string>;
  spaceEnabled: boolean;
  isContinuousOn: boolean;
  activeContSerial: string;
  telemetryConnected: boolean;
  onBindHeadTracker: (serial: string) => void;
  onIdentify: (serial: string) => void;
}) {
  const meta = TARKOV_SLOT_BY_ID[binding.slotId];
  const st = binding.status;

  if (binding.kind === 'lh' && binding.lhDevice) {
    const dv = binding.lhDevice;
    const seeingSet = getDeviceSeeingBases(dv);
    const seeingCount = seeingSet.size > 0 ? seeingSet.size : dv.basesSeen;
    const litOk = isDeviceLitOk(dv, seeingCount);
    const coasting = dv.connected && dv.state === 'coasting';
    const isHeadRef = Boolean(spaceEnabled && activeContSerial === dv.serial);

    const batColor = !dv.connected
      ? 'text-rose-400'
      : st.battery !== null && st.battery <= 20
        ? 'text-rose-400'
        : st.battery !== null && st.battery < 45
          ? 'text-amber-300'
          : 'text-emerald-400';

    return (
      <div className="flex flex-1 flex-col gap-4">
        {/* Top Identity + Big Battery */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="rounded-lg bg-white/[0.08] px-2.5 py-0.5 text-sm font-bold text-white">
                {meta.hudTitle}
              </span>
              <span className="font-mono text-xs font-semibold text-zinc-400">
                {st.badgeText} · {shortSerial(dv.serial)}
              </span>
            </div>
            <div className="mt-1.5 truncate text-lg font-bold text-white">
              {dv.model || binding.displayName}
            </div>
          </div>

          <div className={`shrink-0 font-mono text-2xl font-bold tabular-nums ${batColor}`}>
            {!dv.connected
              ? '离线'
              : st.battery !== null
                ? `${st.battery}%${st.charging ? '⚡' : ''}`
                : '在线'}
          </div>
        </div>

        {/* Optical Status + Base Station Beads */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-2 rounded-xl bg-white/[0.05] px-3 py-1.5 text-sm font-semibold text-zinc-100 ring-1 ring-inset ring-white/[0.08]">
            <span
              className={`size-2 rounded-full ${
                !dv.connected
                  ? 'bg-rose-400'
                  : litOk
                    ? 'bg-emerald-400'
                    : coasting
                      ? 'bg-amber-400'
                      : 'bg-rose-400'
              }`}
            />
            {!dv.connected
              ? '设备离线'
              : litOk
                ? `点亮 ${seeingCount} 站`
                : coasting
                  ? '遮挡惯性'
                  : '丢光 / 休眠'}
          </span>

          {knownBases.map((b) => {
            const lit = litOk && seeingSet.has(b.serial);
            return (
              <span
                key={b.serial}
                className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 font-mono text-sm font-semibold ring-1 ring-inset ${
                  lit
                    ? 'bg-white/[0.08] text-white ring-white/12'
                    : 'bg-white/[0.03] text-zinc-500 ring-white/[0.06]'
                }`}
              >
                <span className={`size-2 rounded-full ${lit ? 'bg-emerald-400' : 'bg-zinc-600'}`} />
                {baseNames[b.serial]
                  ? `${baseNames[b.serial]} · Ch${b.channel || '?'}`
                  : `Ch${b.channel || '?'}`}
              </span>
            );
          })}
        </div>

        {/* Big Readable 3-Tile Telemetry */}
        <div className="grid grid-cols-3 gap-2.5">
          <div className="rounded-xl bg-[#0b0d11] px-3 py-3.5 ring-1 ring-inset ring-white/[0.06]">
            <div className="text-xs font-medium text-zinc-400">丢包</div>
            <div
              className={`mt-1.5 font-mono text-xl font-bold tabular-nums ${
                typeof st.lossPercent === 'number'
                  ? st.lossPercent >= 5
                    ? 'text-rose-400'
                    : st.lossPercent >= 1
                      ? 'text-amber-300'
                      : 'text-white'
                  : 'text-zinc-500'
              }`}
            >
              {typeof st.lossPercent === 'number' ? `${st.lossPercent.toFixed(1)}%` : '--'}
            </div>
          </div>

          <div className="rounded-xl bg-[#0b0d11] px-3 py-3.5 ring-1 ring-inset ring-white/[0.06]">
            <div className="text-xs font-medium text-zinc-400">信号 dBm</div>
            <div
              className={`mt-1.5 font-mono text-xl font-bold tabular-nums ${
                typeof st.rssiDbm === 'number'
                  ? st.rssiDbm <= -78
                    ? 'text-rose-400'
                    : st.rssiDbm <= -70
                      ? 'text-amber-300'
                      : 'text-white'
                  : 'text-zinc-500'
              }`}
            >
              {typeof st.rssiDbm === 'number' ? Math.round(st.rssiDbm) : '--'}
            </div>
          </div>

          <div className="rounded-xl bg-[#0b0d11] px-3 py-3.5 ring-1 ring-inset ring-white/[0.06]">
            <div className="text-xs font-medium text-zinc-400">帧率 Hz</div>
            <div className="mt-1.5 font-mono text-xl font-bold tabular-nums text-white">
              {typeof st.fps === 'number' ? Math.round(st.fps) : '--'}
            </div>
          </div>
        </div>

        {/* Clean High-Contrast VR Action Buttons Pinned to Bottom */}
        <div className="mt-auto grid grid-cols-2 gap-2.5 pt-2">
          {dv.role === 'tracker' ? (
            <>
              <button
                type="button"
                disabled={!dv.connected}
                onClick={() => onBindHeadTracker(dv.serial)}
                className={`inline-flex min-h-[50px] cursor-pointer items-center justify-center gap-2 rounded-xl px-3 text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
                  isHeadRef && isContinuousOn
                    ? 'bg-white/[0.11] text-white ring-1 ring-inset ring-emerald-400/50'
                    : 'bg-white/[0.06] text-zinc-100 ring-1 ring-inset ring-white/12 hover:bg-white/[0.12]'
                }`}
              >
                {isHeadRef && isContinuousOn && (
                  <span className="size-2 rounded-full bg-emerald-400" />
                )}
                <span>{isHeadRef && isContinuousOn ? '当前头追' : '设为头追'}</span>
              </button>
              <button
                type="button"
                disabled={!telemetryConnected || !dv.connected}
                onClick={() => onIdentify(dv.serial)}
                className="inline-flex min-h-[50px] cursor-pointer items-center justify-center gap-2 rounded-xl bg-white/[0.06] px-3 text-[15px] font-bold text-zinc-100 ring-1 ring-inset ring-white/12 transition-colors hover:bg-white/[0.12] disabled:pointer-events-none disabled:opacity-35"
              >
                <BoltIcon className="size-4 text-zinc-300" />
                <span>闪灯识别</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!telemetryConnected || !dv.connected}
              onClick={() => onIdentify(dv.serial)}
              className="col-span-2 inline-flex min-h-[50px] cursor-pointer items-center justify-center gap-2 rounded-xl bg-white/[0.06] px-4 text-[15px] font-bold text-zinc-100 ring-1 ring-inset ring-white/12 transition-colors hover:bg-white/[0.12] disabled:pointer-events-none disabled:opacity-35"
            >
              <BoltIcon className="size-4 text-zinc-300" />
              <span>震动识别</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (binding.kind === 'ext' && binding.extDevice) {
    const ed = binding.extDevice;
    return (
      <div className="flex flex-1 flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="rounded-lg bg-white/[0.08] px-2.5 py-0.5 text-sm font-bold text-white">
                {meta.hudTitle}
              </span>
              <span className="text-sm font-medium text-zinc-400">串流设备</span>
            </div>
            <div className="mt-1.5 truncate text-lg font-bold text-white">
              {binding.displayName}
            </div>
          </div>
          <div className="shrink-0 font-mono text-2xl font-bold tabular-nums text-emerald-400">
            {st.battery !== null ? `${st.battery}%${st.charging ? '⚡' : ''}` : '在线'}
          </div>
        </div>

        <div className="inline-flex w-fit items-center gap-2 rounded-xl bg-white/[0.05] px-3 py-1.5 text-sm font-semibold text-zinc-100 ring-1 ring-inset ring-white/[0.08]">
          <span className={`size-2 rounded-full ${ed.valid ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
          <span>{ed.valid ? '定位正常' : '待机'}</span>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-xl bg-[#0b0d11] px-3.5 py-3.5 ring-1 ring-inset ring-white/[0.06]">
            <div className="text-xs font-medium text-zinc-400">型号</div>
            <div className="mt-1.5 truncate font-mono text-lg font-bold text-white">
              {ed.model || '手柄'}
            </div>
          </div>
          <div className="rounded-xl bg-[#0b0d11] px-3.5 py-3.5 ring-1 ring-inset ring-white/[0.06]">
            <div className="text-xs font-medium text-zinc-400">系统</div>
            <div className="mt-1.5 truncate font-mono text-lg font-bold text-zinc-200">
              {ed.trackingSystem || 'stream'}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="rounded-lg bg-white/[0.08] px-2.5 py-0.5 text-sm font-bold text-white">
              {meta.hudTitle}
            </span>
            <span className="font-mono text-xs font-semibold text-zinc-400">
              {st.badgeText} · {st.subText ? shortSerial(st.subText) : '--'}
            </span>
          </div>
          <div className="mt-1.5 text-lg font-bold text-zinc-300">已装备 · 当前离线</div>
        </div>
        <div className="shrink-0 font-mono text-2xl font-bold text-rose-400">离线</div>
      </div>
      <div className="rounded-xl bg-rose-500/10 px-4 py-3 text-sm font-semibold text-rose-200 ring-1 ring-inset ring-rose-400/25">
        设备当前离线，唤醒连接后将自动恢复电量与链路信息
      </div>
    </div>
  );
}
