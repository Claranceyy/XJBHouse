import { UnassignedDevices } from '../components/UnassignedDevices';
import { calibrationCommand, saveCalibration } from '../calibration';
import { loadSharedBodyMap } from '../bodyMap';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowPathIcon,
  BoltIcon,
  CpuChipIcon,
  EyeSlashIcon,
  PlayIcon,
  StopIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  onEvent,
  sendTelemetryCmd,
  showVrKeyboard,
} from '../backend';
import {
  TARKOV_BODY_SLOTS,
  TARKOV_SLOT_BY_ID,
  TarkovBodyHud,
  applyTarkovHudSkinLocal,
  matchSlotByNickname,
  type TarkovBodySlotId,
  type TarkovHudSlotKey,
  type TarkovSlotStatus,
} from '../components/TarkovBodyHud';
import { PixelAuroraBackdrop } from '../components/PointerEffects';
import { HBadge, PixelBrandMark } from '../components/ui';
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
  accentRgb = null,
  appVersion = '1.3.2',
  liveStateRef,
  subscribeTelemetry,
}: {
  telemetryConnected: boolean;
  initialVisible: boolean;
  isUrlPreview: boolean;
  accentRgb?: [number, number, number] | null;
  appVersion?: string;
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
  const [selectedUnassignedKey, setSelectedUnassignedKey] = useState<string | null>(null);
  const [hudNotice, setHudNotice] = useState<{ text: string; err: boolean } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const [vrPrepCountdown, setVrPrepCountdown] = useState<number>(0);
  const pendingVrStaticRef = useRef<{
    refSerial: string;
    targetSerial: string;
    speed: 'fast' | 'normal' | 'slow';
  } | null>(null);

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
      if (map?.skin === 'tarkov' || map?.skin === 'girl' || map?.skin === 'cat') {
        applyTarkovHudSkinLocal(map.skin);
      }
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

  // Sync telemetry & shared body map/skin ONLY while visible in VR (0 React re-renders while hidden)
  useEffect(() => {
    if (!effectiveVisible) return;
    setRenderState(liveStateRef.current);
    void refreshSavedConfig();
    void refreshSharedBodyMap();
    if (isUrlPreview) return;
    const syncId = window.setInterval(() => {
      void refreshSharedBodyMap();
    }, 2500);
    return () => {
      window.clearInterval(syncId);
    };
  }, [
    effectiveVisible,
    isUrlPreview,
    telemetryConnected,
    liveStateRef,
    refreshSavedConfig,
    refreshSharedBodyMap,
  ]);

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
          prev.spaceCalib?.needsMultiAxisHint !== next.spaceCalib?.needsMultiAxisHint ||
          prev.spaceCalib?.qualityHint !== next.spaceCalib?.qualityHint ||
          prev.spaceCalib?.lastError !== next.spaceCalib?.lastError;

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
        // 单屏无滚动布局：忽略滚轮/摇杆上下滑动事件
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

  const spaceEnabled = sc?.enabled ?? savedConfig.enabled;
  const autoApply = sc?.autoApply ?? savedConfig.autoApply;
  const isContinuousOn = sc?.continuous ?? savedConfig.continuous;
  const hideHeadTracker = sc?.hideHeadTracker ?? savedConfig.hideHeadTracker;
  const activeContSerial = sc?.contTrackerSerial ?? savedConfig.contTrackerSerial;

  const persistCalibration = async (patch: Partial<SavedSpaceCalibConfig>) => {
    const saved = await saveCalibration(telemetryConnected, patch);
    setSavedConfig((prev) => ({ ...prev, ...saved }));
  };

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

  // 单次校准配对解析：尊重用户已选/已保存的参考设备（含串流左右手柄），不再强行覆盖为头显
  const effectiveStaticRefSerial = useMemo(() => {
    const preferred = sc?.refSerial || savedConfig.refSerial;
    if (preferred && preferred !== 'hmd') {
      if (resolvedHmd?.serial && preferred === resolvedHmd.serial) return preferred;
      const extMatch = extDevices.find((ed) => ed.connected && ed.serial === preferred);
      if (extMatch) return extMatch.serial;
    }
    return resolvedHmd?.serial || 'hmd';
  }, [sc?.refSerial, savedConfig.refSerial, resolvedHmd?.serial, extDevices]);

  const isStaticRefHmd =
    effectiveStaticRefSerial === 'hmd' ||
    (Boolean(resolvedHmd?.serial) && effectiveStaticRefSerial === resolvedHmd?.serial);

  const effectiveStaticTargetSerial = useMemo(() => {
    const preferred = sc?.targetSerial || savedConfig.targetSerial;
    if (preferred && lhDevices.some((d) => d.connected && d.serial === preferred)) {
      return preferred;
    }
    return pickDefaultTrackerSerial();
  }, [sc?.targetSerial, savedConfig.targetSerial, lhDevices, pickDefaultTrackerSerial]);

  const staticRefLabel = useMemo(() => {
    if (isStaticRefHmd) {
      return resolvedHmd?.model ? `头显 · ${resolvedHmd.model}` : '当前头显';
    }
    const ed = extDevices.find((e) => e.serial === effectiveStaticRefSerial);
    if (!ed) return effectiveStaticRefSerial;
    const handTxt = ed.hand === 'left' ? '左手手柄' : ed.hand === 'right' ? '右手手柄' : ed.role === 'controller' ? '手柄' : '追踪器';
    return ed.model ? `${handTxt} · ${ed.model}` : handTxt;
  }, [isStaticRefHmd, resolvedHmd?.model, extDevices, effectiveStaticRefSerial]);

  const staticTargetLabel = useMemo(() => {
    if (!effectiveStaticTargetSerial) return '未就绪';
    const remark = trackerNames[effectiveStaticTargetSerial];
    if (remark) return remark;
    const d = lhDevices.find((x) => x.serial === effectiveStaticTargetSerial);
    if (!d) return effectiveStaticTargetSerial;
    return d.model || (d.role === 'controller' ? '基站手柄' : '追踪器');
  }, [effectiveStaticTargetSerial, trackerNames, lhDevices]);

  // Top Control Deck Actions
  const handleToggleMasterEnabled = async () => {
    const next = !spaceEnabled;
    if (!next && vrPrepCountdown > 0) {
      setVrPrepCountdown(0);
      pendingVrStaticRef.current = null;
    }
    try {
      await persistCalibration({ enabled: next, autoApply });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const isSampling = sc?.state === 'sampling' || sc?.state === 'computing';

  useEffect(() => {
    if (vrPrepCountdown <= 0) return;
    const timer = window.setTimeout(() => {
      if (vrPrepCountdown === 1) {
        setVrPrepCountdown(0);
        const params = pendingVrStaticRef.current;
        pendingVrStaticRef.current = null;
        if (!params) return;
        void calibrationCommand('startStatic', params).then(() => {
          setSavedConfig((prev) => ({ ...prev, ...params, enabled: true, continuous: false }));
        }).catch((e) => showNotice(String(e), true));
      } else {
        setVrPrepCountdown((prev) => Math.max(0, prev - 1));
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [vrPrepCountdown, showNotice]);

  const handleRecalibrate = async () => {
    if (!telemetryConnected || !spaceEnabled) return;
    try {
      if (vrPrepCountdown > 0) {
        setVrPrepCountdown(0);
        pendingVrStaticRef.current = null;
        return;
      }
      if (isSampling) {
        await calibrationCommand('cancel');
        return;
      }
      if (isContinuousOn) {
        await calibrationCommand('resetMount');
        return;
      }
      if (!effectiveStaticTargetSerial) {
        showNotice('未检测到在线基站追踪器或手柄', true);
        return;
      }
      pendingVrStaticRef.current = {
        refSerial: effectiveStaticRefSerial,
        targetSerial: effectiveStaticTargetSerial,
        speed: sc?.speed || savedConfig.speed || 'normal',
      };
      setVrPrepCountdown(3);
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleSetContinuousMode = async (nextCont: boolean) => {
    if (nextCont === isContinuousOn && spaceEnabled) return;
    if (vrPrepCountdown > 0) {
      setVrPrepCountdown(0);
      pendingVrStaticRef.current = null;
    }
    const chosenSer = pickDefaultTrackerSerial();
    if (nextCont && !chosenSer) {
      showNotice('未找到可绑定的在线追踪器', true);
      return;
    }
    try {
      await persistCalibration({
        enabled: true,
        continuous: nextCont,
        contTrackerSerial: chosenSer || activeContSerial,
        hideHeadTracker,
      });
      showNotice(nextCont ? '已切换至连续校准' : '已切换至单次校准');
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleToggleHideHeadTracker = async () => {
    if (!spaceEnabled) return;
    const nextHide = !hideHeadTracker;
    try {
      await persistCalibration({ hideHeadTracker: nextHide });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleBindHeadTracker = async (serial: string) => {
    try {
      await persistCalibration({ enabled: true, continuous: true, contTrackerSerial: serial, hideHeadTracker });
      showNotice(`已将 ${shortSerial(serial)} 设为连续校准头追`);
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleIdentify = async (serial: string) => {
    if (!telemetryConnected) return;
    try {
      await sendTelemetryCmd({ cmd: 'identify', serial }, true);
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
    if (sc.state === 'sampling' || sc.state === 'computing' || sc.state === 'learning_mount') {
      if (!sc.needsMultiAxisHint) return null;
      const hint = sc.qualityHint || '';
      const shortLabel = hint.includes('过快')
        ? '请放慢速度'
        : hint.includes('遮挡') || hint.includes('未就绪')
          ? '保持视野可见'
          : hint.includes('未同步')
            ? '请紧贴固定'
            : '请多轴转动';
      return {
        label: shortLabel,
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
          cls: 'bg-emerald-500/12 text-emerald-200 ring-emerald-400/30',
          dotCls: 'bg-emerald-400',
        };
      case 'good':
        return {
          label: '数据良好',
          cls: 'xjb-accent-chip ring-0',
          dotCls: 'bg-[var(--xjb-accent)]',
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
  const connectedDevicesCount = state ? state.devices.filter((d) => d.connected).length : 0;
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

  const selectedUnassigned = useMemo<{
    key: string;
    title: string;
    binding: ResolvedBodyBinding;
  } | null>(() => {
    if (!selectedUnassignedKey) return null;
    const lhHit = unassignedLh.find((dv) => `lh:${dv.serial}` === selectedUnassignedKey);
    if (lhHit) {
      const bat = normalizeBatteryPct(lhHit.battery);
      const seeingSet = getDeviceSeeingBases(lhHit);
      const seeingCount = seeingSet.size > 0 ? seeingSet.size : lhHit.basesSeen;
      const litOk = isDeviceLitOk(lhHit, seeingCount);
      const coasting = lhHit.connected && lhHit.state === 'coasting';
      const rx = receiverBySerial.get(lhHit.serial);
      const isHeadRef = Boolean(spaceEnabled && activeContSerial === lhHit.serial);
      const displayName = trackerNames[lhHit.serial] || roleFallbackName(lhHit);
      const status: TarkovSlotStatus = {
        bound: true,
        online: lhHit.connected,
        battery: bat,
        charging: Boolean(lhHit.charging),
        lossPercent: lhHit.connected && typeof rx?.loss === 'number' ? rx.loss : null,
        rssiDbm: lhHit.connected && Array.isArray(rx?.rssi) && rx.rssi[0] < 0 ? rx.rssi[0] : null,
        fps: lhHit.connected && typeof rx?.framesPerSec === 'number' ? rx.framesPerSec : null,
        badgeText:
          typeof rx?.slot === 'number'
            ? `S${rx.slot}`
            : isHeadRef
              ? '头追'
              : lhHit.role === 'controller'
                ? '手柄'
                : '在线',
        subText: lhHit.serial,
        opticalState: lhHit.connected ? (litOk ? 'ok' : coasting ? 'coasting' : 'lost') : undefined,
        seeingBases: lhHit.connected ? seeingCount : null,
      };
      return {
        key: selectedUnassignedKey,
        title: lhHit.role === 'controller' ? '未装备手柄' : '未装备追踪器',
        binding: {
          slotId: 'head_tk',
          kind: 'lh',
          displayName,
          status,
          lhDevice: lhHit,
          receiver: rx,
        },
      };
    }
    const extHit = unassignedExt.find((ed) => `ext:${ed.id}-${ed.serial}` === selectedUnassignedKey);
    if (extHit) {
      const bat = normalizeBatteryPct(extHit.battery);
      const displayName = extControllerTitle(extHit);
      const status: TarkovSlotStatus = {
        bound: true,
        online: extHit.connected,
        battery: bat,
        charging: Boolean(extHit.charging),
        badgeText: '串流',
        subText: extHit.serial,
        opticalState: extHit.valid ? 'ok' : 'standby',
        detailLeft: extHit.valid ? '定位正常' : '待机',
        detailRight: extHit.model ? extHit.model.slice(0, 12) : '串流手柄',
      };
      return {
        key: selectedUnassignedKey,
        title: '未装备串流设备',
        binding: {
          slotId: 'right_hand',
          kind: 'ext',
          displayName,
          status,
          extDevice: extHit,
        },
      };
    }
    return null;
  }, [
    selectedUnassignedKey,
    unassignedLh,
    unassignedExt,
    receiverBySerial,
    spaceEnabled,
    activeContSerial,
    trackerNames,
  ]);

  const selectedBinding =
    effectiveSelectedSlot === 'hmd' ? null : (slotBindings[effectiveSelectedSlot] ?? null);

  const isLearningOrSampling =
    sc?.state === 'sampling' || sc?.state === 'computing' || sc?.state === 'learning_mount';

  return (
    <div className="dark glass-scene relative flex h-screen w-screen flex-col overflow-hidden px-4 pt-2.5 pb-3 text-zinc-100 select-none">
      {/* Main-Page Synced Neon Aurora Backdrop (Micro-Pixel Grid + Breathing Glow + Top Pixel Stream) */}
      <PixelAuroraBackdrop isDark={true} accentRgb={accentRgb} paused={!effectiveVisible} />

      {/* Neon Aurora HMD-Synced VR Laser Hover/Press Rules + Strict Single-Screen No-Scroll Lock */}
      <style>{`
        html, body, #app {
          overflow: hidden !important;
          height: 100% !important;
          width: 100% !important;
        }
        button[data-vr-hover="true"], div[data-vr-hover="true"] {
          box-shadow: inset 0 0 0 1.5px rgba(var(--xjb-accent-rgb), 0.9), 0 0 16px -4px rgba(var(--xjb-accent-rgb), 0.65) !important;
        }
        button[data-vr-active="true"], div[data-vr-active="true"] {
          transform: scale(0.98);
          box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.92), 0 0 18px -2px rgba(var(--xjb-accent-rgb), 0.85) !important;
        }
        g[data-vr-hover="true"] > rect {
          stroke: var(--xjb-accent) !important;
          stroke-width: 2 !important;
        }
        g[data-vr-hover="true"] > path {
          stroke: var(--xjb-accent) !important;
        }
      `}</style>

      {/* ZONE 1: Open Main-Page Hero Brand Band (Transparent over Top Aurora Glow + Tree-Branch KPIs + 4-Bar Spectral Rule) */}
      <header className="relative z-10 flex shrink-0 flex-col gap-2">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4">
          {/* Left: Pixelated Tri-Beacon Logo + Stacked XJBHouse VR & Version + Online Pill */}
          <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
            <PixelBrandMark className="size-11 shrink-0" />
            <div className="flex flex-col items-start gap-1">
              <span className="text-[19px] leading-none font-bold tracking-tight text-white">
                XJBHouse VR
              </span>
              <div className="flex items-center gap-1.5">
                <span className="xjb-val-pill rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold">
                  v{appVersion}
                </span>
                <HBadge
                  tone={telemetryConnected ? 'emerald' : 'amber'}
                  dot={telemetryConnected}
                  className="px-2 py-0.5 text-[11px]"
                >
                  {telemetryConnected ? '定位在线' : '等待驱动'}
                </HBadge>
              </div>
            </div>
          </div>

          {/* Center: Main-Page Signature Tree-Branch (└) Telemetry Strip */}
          <div className="flex items-center justify-center gap-7">
            {/* Base Stations */}
            <div className="flex shrink-0 flex-col gap-0.5">
              <span className="text-[11px] font-medium text-zinc-400">在线基站</span>
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span aria-hidden="true" className="font-mono text-sm leading-none text-zinc-500">
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-white">
                  {seenBasesCount} / {knownBases.length}
                </span>
                {knownBases.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    {knownBases.slice(0, 4).map((b) => (
                      <span
                        key={b.serial}
                        className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold ring-1 ring-inset ${
                          b.seen
                            ? 'bg-emerald-500/12 text-emerald-200 ring-emerald-400/25'
                            : 'bg-white/[0.04] text-zinc-500 ring-white/[0.08]'
                        }`}
                      >
                        <span
                          className={`size-1.5 rounded-full ${
                            b.seen ? 'bg-emerald-400' : 'bg-zinc-600'
                          }`}
                        />
                        {baseNames[b.serial]
                          ? `${baseNames[b.serial]}·Ch${b.channel || '?'}`
                          : `Ch${b.channel || '?'}`}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Calibration State + Quality Badge */}
            <div className="flex shrink-0 flex-col gap-0.5">
              <span className="text-[11px] font-medium text-zinc-400">空间校准</span>
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span aria-hidden="true" className="font-mono text-sm leading-none text-zinc-500">
                  └
                </span>
                {!telemetryConnected ? (
                  <HBadge tone="amber" className="px-2 py-0.5 text-xs font-bold">
                    等待驱动
                  </HBadge>
                ) : !spaceEnabled ? (
                  <span className="font-mono text-[15px] font-bold text-zinc-300">纯净直通</span>
                ) : isLearningOrSampling ? (
                  <div className="inline-flex items-center gap-2">
                    <span className="text-[14px] font-bold text-white">
                      {sc?.state === 'learning_mount'
                        ? '学习偏移'
                        : sc?.state === 'computing'
                          ? '解算中'
                          : '采样中'}
                    </span>
                    <div className="relative h-2 w-20 overflow-hidden rounded-full bg-white/12">
                      <div
                        className="xjb-progress-fill h-full w-full origin-left"
                        style={{ transform: `scaleX(${samplePct / 100})` }}
                      />
                      <div className="pixel-segment-overlay absolute inset-0" />
                    </div>
                    <span className="font-mono text-xs font-bold tabular-nums text-zinc-200">
                      {Math.round(samplePct)}%
                    </span>
                  </div>
                ) : sc?.state === 'frozen_coasting' || sc?.coastingFrozen ? (
                  <HBadge tone="amber" dot className="px-2 py-0.5 text-xs font-bold">
                    遮挡锁定
                  </HBadge>
                ) : sc?.state === 'aligned' || sc?.active || (isContinuousOn && sc?.mountLearned) ? (
                  <HBadge tone="emerald" dot className="px-2 py-0.5 text-xs font-bold">
                    空间已对齐
                  </HBadge>
                ) : (
                  <span className="font-mono text-[15px] font-bold text-zinc-300">待校准</span>
                )}

                {vrQualityBadge && (
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-bold ring-1 ring-inset ${vrQualityBadge.cls}`}
                  >
                    <span className={`size-1.5 rounded-full ${vrQualityBadge.dotCls}`} />
                    <span>{vrQualityBadge.label}</span>
                  </span>
                )}
              </div>
            </div>

            {/* Connected Tracking Devices (Matches Main-Page Hero Band Naming) */}
            <div className="flex shrink-0 flex-col gap-0.5">
              <span className="text-[11px] font-medium text-zinc-400">追踪设备</span>
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span aria-hidden="true" className="font-mono text-sm leading-none text-zinc-500">
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-white">
                  {connectedDevicesCount}
                </span>
              </div>
            </div>
          </div>

          {/* Right: Transient Action Notice (or Subtle HMD Brand Pill) */}
          <div className="flex min-w-0 items-center justify-end gap-2">
            {hudNotice ? (
              <div
                className={`truncate rounded-xl px-3 py-1 text-xs font-bold ${
                  hudNotice.err ? 'bg-rose-600 text-white' : 'xjb-accent-pill xjb-accent-fg'
                }`}
              >
                {hudNotice.text}
              </div>
            ) : resolvedHmd ? (
              <span className="glass-well truncate rounded-xl px-2.5 py-1 font-mono text-xs font-semibold text-zinc-300">
                {hmdFullTitle}
              </span>
            ) : null}
          </div>
        </div>

        {/* Signature Main-Page Hairline Section Rule + 4-Segment Spectral Accent Bar */}
        <div className="mb-2 flex items-center gap-3" aria-hidden="true">
          <div className="xjb-rule-line flex-1" />
          <div className="flex items-center gap-1.5">
            <span className="xjb-spectral-bar xjb-spectral-b1" />
            <span className="xjb-spectral-bar xjb-spectral-b2" />
            <span className="xjb-spectral-bar xjb-spectral-b3" />
            <span className="xjb-spectral-bar xjb-spectral-b4" />
          </div>
        </div>
      </header>

      {/* ZONE 2: Clean Two-Column Single-Screen Workspace (Zero Vertical Scrolling) */}
      <main className="relative z-10 min-h-0 flex-1 overflow-hidden">
        {!telemetryConnected ||
        (!resolvedHmd && lhDevices.length === 0 && extDevices.length === 0 && equippedCount === 0) ? (
          <div className="glass-card flex h-full flex-col items-center justify-center gap-3 rounded-2xl p-8">
            <CpuChipIcon className="size-12 text-[var(--xjb-accent)] opacity-75" />
            <div className="text-xl font-bold text-zinc-100">
              {!telemetryConnected ? '正在等待 SteamVR 定位驱动连接' : '暂未检测到在线追踪设备'}
            </div>
          </div>
        ) : (
          <div className="grid h-full grid-cols-[minmax(0,1fr)_380px] gap-2.5 overflow-hidden">
            {/* Left Primary Canvas: Neon Aurora Glass Card + Tarkov Body HUD + Inline Unassigned Chips */}
            <section className="glass-card flex min-h-0 flex-col overflow-hidden rounded-2xl p-3.5">
              <div className="mb-2 flex shrink-0 items-center justify-between gap-3 px-1">
                <div className="flex items-center gap-2">
                  <span className="text-base font-bold text-white">设备状态</span>
                  <HBadge tone="zinc" className="font-mono tabular-nums">
                    已装备 {equippedCount} / 11
                  </HBadge>
                  {avgBattery !== null && (
                    <HBadge
                      tone={avgBattery >= 50 ? 'emerald' : avgBattery >= 20 ? 'amber' : 'rose'}
                      dot
                      className="font-mono tabular-nums"
                    >
                      均值 {avgBattery}%
                    </HBadge>
                  )}
                </div>
              </div>

              <TarkovBodyHud
                isDark={true}
                showSkinToggle
                hmdStatus={hmdHudStatus}
                slotStatuses={slotStatuses}
                selectedSlot={selectedUnassigned ? null : effectiveSelectedSlot}
                onSelectSlot={(slot) => {
                  setSelectedUnassignedKey(null);
                  setSelectedSlot(slot);
                }}
                className="glass-well min-h-0 flex-1"
                svgClassName="h-full w-full"
              />

              <UnassignedDevices
                selected={selectedUnassigned?.key}
                onSelect={setSelectedUnassignedKey}
                items={[
                  ...unassignedLh.map((dv) => ({
                    key: `lh:${dv.serial}`, label: trackerNames[dv.serial] || roleFallbackName(dv),
                    battery: normalizeBatteryPct(dv.battery),
                  })),
                  ...unassignedExt.map((ed) => ({
                    key: `ext:${ed.id}-${ed.serial}`, label: extControllerTitle(ed),
                    battery: normalizeBatteryPct(ed.battery),
                  })),
                ]}
              />
            </section>

            {/* Right Sidebar: Always Strictly 2 Neon Aurora Glass Cards, Zero Vertical Scroll */}
            <aside className="flex min-h-0 flex-col gap-2.5 overflow-hidden">
              {/* Card 1: Neon Aurora Spatial Calibration Control Panel */}
              <section className="glass-card flex shrink-0 flex-col gap-2.5 rounded-2xl p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-base font-bold text-white">空间校准</span>
                    <span className="rounded bg-amber-400/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-300 ring-1 ring-inset ring-amber-300/30">
                      BETA
                    </span>
                  </div>
                  <span className="font-mono text-xs font-semibold tabular-nums text-zinc-300">
                    {sc && (sc.active || sc.rmsErrorMm > 0)
                      ? `残差 ${sc.rmsErrorMm.toFixed(2)} mm`
                      : '未校准'}
                  </span>
                </div>

                {/* HMD-Brand Accented Segmented Mode Switcher */}
                <div
                  role="tablist"
                  aria-label="校准模式"
                  className="glass-well grid grid-cols-2 gap-1.5 rounded-xl p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={spaceEnabled && isContinuousOn}
                    disabled={isSampling || vrPrepCountdown > 0}
                    onClick={() => void handleSetContinuousMode(true)}
                    className={`min-h-[38px] cursor-pointer rounded-lg text-sm font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                      spaceEnabled && isContinuousOn
                        ? 'xjb-accent-pill xjb-accent-fg'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    连续校准
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={spaceEnabled && !isContinuousOn}
                    disabled={isSampling || vrPrepCountdown > 0}
                    onClick={() => void handleSetContinuousMode(false)}
                    className={`min-h-[38px] cursor-pointer rounded-lg text-sm font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                      spaceEnabled && !isContinuousOn
                        ? 'xjb-accent-pill xjb-accent-fg'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    单次校准
                  </button>
                </div>

                {/* HMD-Brand Accented Primary CTA (Matches Desktop HButton Primary) */}
                {!spaceEnabled ? (
                  <button
                    type="button"
                    onClick={() => void handleToggleMasterEnabled()}
                    className="xjb-btn-primary inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 text-[15px] font-bold"
                  >
                    <PlayIcon className="size-5 shrink-0" />
                    <span>开启内置校准</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!telemetryConnected}
                    onClick={() => void handleRecalibrate()}
                    className={`inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-4 text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
                      isSampling || vrPrepCountdown > 0
                        ? 'bg-rose-600 text-white shadow-[0_4px_16px_-4px_rgba(225,29,72,0.55)] hover:bg-rose-500'
                        : 'xjb-btn-primary'
                    }`}
                  >
                    {isSampling || vrPrepCountdown > 0 ? (
                      <StopIcon className="size-5 shrink-0" />
                    ) : isContinuousOn ? (
                      <ArrowPathIcon className="size-5 shrink-0" />
                    ) : (
                      <PlayIcon className="size-5 shrink-0" />
                    )}
                    <span>
                      {vrPrepCountdown > 0
                        ? `取消倒计时 (${vrPrepCountdown}s)`
                        : isSampling
                          ? '取消校准'
                          : isContinuousOn
                            ? '重新学习偏移'
                            : sc?.active
                              ? '重新单次校准'
                              : '开始单次校准'}
                    </span>
                  </button>
                )}

                {/* Hide Head Tracker Neon Switch Row (Continuous Mode) */}
                {spaceEnabled && isContinuousOn && (
                  <button
                    type="button"
                    onClick={() => void handleToggleHideHeadTracker()}
                    className="glass-well flex min-h-[40px] w-full cursor-pointer items-center justify-between rounded-xl px-3.5 text-left transition-colors hover:border-white/20"
                  >
                    <span className="inline-flex items-center gap-2.5 text-sm font-semibold text-zinc-200">
                      <EyeSlashIcon className="size-4 text-[var(--xjb-accent)]" />
                      <span>游戏中隐藏头追</span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={`inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-all ${
                        hideHeadTracker
                          ? 'bg-[var(--xjb-accent)] shadow-[0_0_12px_-2px_rgba(var(--xjb-accent-rgb),0.7)]'
                          : 'bg-zinc-700'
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

                {/* Continuous Mount Learning Live Motion Cue */}
                {spaceEnabled && isContinuousOn && sc?.state === 'learning_mount' && (
                  <div
                    className={`line-clamp-2 rounded-xl px-3 py-1.5 text-xs font-medium leading-snug ring-1 ring-inset ${
                      sc.needsMultiAxisHint
                        ? 'bg-amber-500/12 text-amber-200 ring-amber-400/35'
                        : 'bg-sky-500/12 text-sky-100 ring-sky-400/30'
                    }`}
                  >
                    {sc.qualityHint || '缓慢左右转头、抬头低头与左右歪头以完成支架学习'}
                  </div>
                )}

                {/* Static Mode Paired Devices + Active Countdown/Sampling/Error Cue Only */}
                {spaceEnabled && !isContinuousOn && (
                  <div className="flex flex-col gap-1.5">
                    <div className="glass-well flex items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-xs">
                      <span className="truncate text-zinc-300" title={`参考：${staticRefLabel}`}>
                        <span className="text-zinc-500">参考 </span>
                        <span className="font-semibold text-zinc-100">{staticRefLabel}</span>
                      </span>
                      <span className="shrink-0 text-[var(--xjb-accent)]">↔</span>
                      <span className="truncate text-zinc-300" title={`目标：${staticTargetLabel}`}>
                        <span className="text-zinc-500">目标 </span>
                        <span className="font-semibold text-zinc-100">{staticTargetLabel}</span>
                      </span>
                    </div>
                    {((sc?.state === 'error' && sc.lastError) ||
                      vrPrepCountdown > 0 ||
                      isSampling) && (
                      <div
                        className={`line-clamp-2 rounded-xl px-3 py-1.5 text-xs font-medium leading-snug ring-1 ring-inset ${
                          sc?.state === 'error' && sc.lastError
                            ? 'bg-rose-500/12 text-rose-200 ring-rose-400/35'
                            : vrPrepCountdown > 0 || (isSampling && sc?.needsMultiAxisHint)
                              ? 'bg-amber-500/12 text-amber-200 ring-amber-400/35'
                              : 'bg-sky-500/12 text-sky-100 ring-sky-400/30'
                        }`}
                      >
                        {sc?.state === 'error' && sc.lastError
                          ? sc.lastError
                          : vrPrepCountdown > 0
                            ? `倒计时 ${vrPrepCountdown}s：将参考与目标设备紧贴捏牢，准备缓慢三轴转动`
                            : sc?.qualityHint ||
                              (isStaticRefHmd
                                ? '紧贴头显，缓慢做左右转头、抬头低头与左右歪头'
                                : '捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕')}
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Card 2: Selected Body Slot / Unassigned Device Neon Aurora Glass Card */}
              <section className="glass-card flex min-h-0 flex-1 flex-col justify-between overflow-hidden rounded-2xl p-3.5">
                {selectedUnassigned ? (
                  <BodySlotInspectorCard
                    binding={selectedUnassigned.binding}
                    customBadgeTitle={selectedUnassigned.title}
                    spaceEnabled={spaceEnabled}
                    isContinuousOn={isContinuousOn}
                    activeContSerial={activeContSerial}
                    telemetryConnected={telemetryConnected}
                    onBindHeadTracker={(ser) => void handleBindHeadTracker(ser)}
                    onIdentify={(ser) => void handleIdentify(ser)}
                  />
                ) : effectiveSelectedSlot === 'hmd' ? (
                  <HmdInspectorCard
                    resolvedHmd={resolvedHmd}
                    hmdFullTitle={hmdFullTitle}
                  />
                ) : selectedBinding ? (
                  <BodySlotInspectorCard
                    binding={selectedBinding}
                    spaceEnabled={spaceEnabled}
                    isContinuousOn={isContinuousOn}
                    activeContSerial={activeContSerial}
                    telemetryConnected={telemetryConnected}
                    onBindHeadTracker={(ser) => void handleBindHeadTracker(ser)}
                    onIdentify={(ser) => void handleIdentify(ser)}
                  />
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 py-4 text-center">
                    <div className="text-lg font-bold text-zinc-100">
                      {TARKOV_SLOT_BY_ID[effectiveSelectedSlot].hudTitle} · 未装备
                    </div>
                    <div className="text-sm text-zinc-400">
                      点击左侧已装备部位查看详情
                    </div>
                  </div>
                )}
              </section>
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
    <div className="flex flex-1 flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="xjb-accent-chip rounded-lg px-2.5 py-0.5 text-sm font-bold">
              头显
            </span>
            <span className="text-sm font-medium text-zinc-400">
              {resolvedHmd.nativeLighthouse ? '原生光学' : '串流混搭'}
            </span>
          </div>
          <div className="mt-1 truncate text-lg font-bold text-white">{hmdFullTitle}</div>
        </div>

        <div className="shrink-0 font-mono text-2xl font-bold tabular-nums text-emerald-400">
          {hmdBatPct !== null ? `${hmdBatPct}%${resolvedHmd.charging ? '⚡' : ''}` : '有线'}
        </div>
      </div>

      <div className="glass-well inline-flex w-fit items-center gap-2 rounded-xl px-3 py-1 text-sm font-semibold text-zinc-100">
        <span
          className={`size-2 rounded-full ${
            resolvedHmd.valid && !resolvedHmd.standby ? 'bg-emerald-400' : 'bg-amber-400'
          }`}
        />
        <span>{resolvedHmd.valid && !resolvedHmd.standby ? '定位正常' : '待机 / 丢步'}</span>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="glass-well rounded-xl px-3 py-2.5">
          <div className="text-xs font-medium text-zinc-400">刷新率</div>
          <div className="mt-1 font-mono text-lg font-bold tabular-nums text-white">
            {resolvedHmd.refreshHz !== null && Number.isFinite(resolvedHmd.refreshHz)
              ? `${Number.isInteger(resolvedHmd.refreshHz) ? resolvedHmd.refreshHz : resolvedHmd.refreshHz.toFixed(1)} Hz`
              : '--'}
          </div>
        </div>
        <div className="glass-well rounded-xl px-3 py-2.5">
          <div className="text-xs font-medium text-zinc-400">瞳距 IPD</div>
          <div className="mt-1 font-mono text-lg font-bold tabular-nums text-white">
            {resolvedHmd.ipdMm !== null && Number.isFinite(resolvedHmd.ipdMm)
              ? `${resolvedHmd.ipdMm.toFixed(1)} mm`
              : '--'}
          </div>
        </div>
        <div className="glass-well col-span-2 rounded-xl px-3 py-2.5">
          <div className="text-xs font-medium text-zinc-400">单眼渲染分辨率</div>
          <div className="mt-1 font-mono text-lg font-bold tabular-nums text-white">
            {resText}
          </div>
        </div>
      </div>
    </div>
  );
}

function BodySlotInspectorCard({
  binding,
  customBadgeTitle,
  spaceEnabled,
  isContinuousOn,
  activeContSerial,
  telemetryConnected,
  onBindHeadTracker,
  onIdentify,
}: {
  binding: ResolvedBodyBinding;
  customBadgeTitle?: string;
  spaceEnabled: boolean;
  isContinuousOn: boolean;
  activeContSerial: string;
  telemetryConnected: boolean;
  onBindHeadTracker: (serial: string) => void;
  onIdentify: (serial: string) => void;
}) {
  const meta = TARKOV_SLOT_BY_ID[binding.slotId];
  const badgeTitle = customBadgeTitle || meta.hudTitle;
  const st = binding.status;

  if (binding.kind === 'lh' && binding.lhDevice) {
    const dv = binding.lhDevice;
    const isHeadRef = Boolean(spaceEnabled && activeContSerial === dv.serial);

    const batColor = !dv.connected
      ? 'text-rose-400'
      : st.battery !== null && st.battery <= 20
        ? 'text-rose-400'
        : st.battery !== null && st.battery < 45
          ? 'text-amber-300'
          : 'text-emerald-400';

    return (
      <div className="flex flex-1 flex-col gap-3">
        {/* Top Identity + Big Battery */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="xjb-accent-chip rounded-lg px-2.5 py-0.5 text-sm font-bold">
                {badgeTitle}
              </span>
              <span className="font-mono text-xs font-semibold text-zinc-400">
                {st.badgeText} · {shortSerial(dv.serial)}
              </span>
            </div>
            <div className="mt-1 truncate text-lg font-bold text-white">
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

        {/* Neon Aurora 3-Tile Telemetry */}
        <div className="grid grid-cols-3 gap-2">
          <div className="glass-well rounded-xl px-3 py-2.5">
            <div className="text-xs font-medium text-zinc-400">丢包</div>
            <div
              className={`mt-1 font-mono text-lg font-bold tabular-nums ${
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

          <div className="glass-well rounded-xl px-3 py-2.5">
            <div className="text-xs font-medium text-zinc-400">信号 dBm</div>
            <div
              className={`mt-1 font-mono text-lg font-bold tabular-nums ${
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

          <div className="glass-well rounded-xl px-3 py-2.5">
            <div className="text-xs font-medium text-zinc-400">帧率 Hz</div>
            <div className="mt-1 font-mono text-lg font-bold tabular-nums text-white">
              {typeof st.fps === 'number' ? Math.round(st.fps) : '--'}
            </div>
          </div>
        </div>

        {/* Clean Neon Aurora VR Action Buttons Pinned to Bottom */}
        <div className="mt-auto grid grid-cols-2 gap-2 pt-1">
          {dv.role === 'tracker' ? (
            <>
              <button
                type="button"
                disabled={!dv.connected}
                onClick={() => onBindHeadTracker(dv.serial)}
                className={`inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl px-3 text-sm font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
                  isHeadRef && isContinuousOn
                    ? 'xjb-chip-active'
                    : 'glass-well text-zinc-100 hover:border-white/25'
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
                className="glass-well inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl px-3 text-sm font-bold text-zinc-100 transition-colors hover:border-white/25 disabled:pointer-events-none disabled:opacity-35"
              >
                <BoltIcon className="size-4 text-[var(--xjb-accent)]" />
                <span>闪灯识别</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={!telemetryConnected || !dv.connected}
              onClick={() => onIdentify(dv.serial)}
              className="glass-well col-span-2 inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 rounded-xl px-4 text-sm font-bold text-zinc-100 transition-colors hover:border-white/25 disabled:pointer-events-none disabled:opacity-35"
            >
              <BoltIcon className="size-4 text-[var(--xjb-accent)]" />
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
      <div className="flex flex-1 flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="xjb-accent-chip rounded-lg px-2.5 py-0.5 text-sm font-bold">
                {badgeTitle}
              </span>
              <span className="text-sm font-medium text-zinc-400">串流设备</span>
            </div>
            <div className="mt-1 truncate text-lg font-bold text-white">
              {binding.displayName}
            </div>
          </div>
          <div className="shrink-0 font-mono text-2xl font-bold tabular-nums text-emerald-400">
            {st.battery !== null ? `${st.battery}%${st.charging ? '⚡' : ''}` : '在线'}
          </div>
        </div>

        <div className="glass-well inline-flex w-fit items-center gap-2 rounded-xl px-3 py-1 text-sm font-semibold text-zinc-100">
          <span className={`size-2 rounded-full ${ed.valid ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
          <span>{ed.valid ? '定位正常' : '待机'}</span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="glass-well rounded-xl px-3 py-2.5">
            <div className="text-xs font-medium text-zinc-400">型号</div>
            <div className="mt-1 truncate font-mono text-base font-bold text-white">
              {ed.model || '手柄'}
            </div>
          </div>
          <div className="glass-well rounded-xl px-3 py-2.5">
            <div className="text-xs font-medium text-zinc-400">系统</div>
            <div className="mt-1 truncate font-mono text-base font-bold text-zinc-200">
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
