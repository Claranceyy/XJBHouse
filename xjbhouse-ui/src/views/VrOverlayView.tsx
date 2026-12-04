import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdjustmentsHorizontalIcon,
  ArrowPathIcon,
  BoltIcon,
  CpuChipIcon,
  EyeSlashIcon,
  PlayIcon,
  SignalIcon,
  StopIcon,
  ViewfinderCircleIcon,
} from '@heroicons/react/20/solid';
import { callBridge, onEvent, sendTelemetryCmd, showVrKeyboard } from '../backend';
import { PixelBrandMark } from '../components/ui';
import type {
  SavedSpaceCalibConfig,
  TelemetryBase,
  TelemetryDevice,
  TelemetryExternalDevice,
  TelemetryHmd,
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
    if (d.hand === 'left') return `基站左手柄 · ${shortSerial(d.serial)}`;
    if (d.hand === 'right') return `基站右手柄 · ${shortSerial(d.serial)}`;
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

  useEffect(() => {
    void refreshSavedConfig();
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (renderTimerRef.current !== null) window.clearTimeout(renderTimerRef.current);
    };
  }, [refreshSavedConfig]);

  // Sync telemetry updates ONLY while visible in VR (0 React re-renders while hidden)
  useEffect(() => {
    if (effectiveVisible) {
      setRenderState(liveStateRef.current);
      void refreshSavedConfig();
    }
  }, [effectiveVisible, telemetryConnected, liveStateRef, refreshSavedConfig]);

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
          prev.spaceCalib?.hideHeadTracker !== next.spaceCalib?.hideHeadTracker;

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
    let hoveredActionEl: HTMLElement | null = null;
    let downLock: { el: HTMLElement | null; x: number; y: number } = {
      el: null,
      x: 0,
      y: 0,
    };
    let activeInputEl: HTMLInputElement | null = null;

    const setHoverTarget = (next: HTMLElement | null) => {
      if (hoveredActionEl === next) return;
      if (hoveredActionEl) hoveredActionEl.removeAttribute('data-vr-hover');
      hoveredActionEl = next;
      if (hoveredActionEl && !(hoveredActionEl as HTMLButtonElement).disabled) {
        hoveredActionEl.setAttribute('data-vr-hover', 'true');
      }
    };

    const clearDownLock = () => {
      if (downLock.el) {
        downLock.el.removeAttribute('data-vr-active');
      }
      downLock = { el: null, x: 0, y: 0 };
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

    const findActionElement = (x: number, y: number): HTMLElement | null => {
      const hit = document.elementFromPoint(x, y) as HTMLElement | null;
      if (!hit) return null;
      return hit.closest<HTMLElement>('button, [data-vr-action]');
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
        if (actionEl && !(actionEl as HTMLButtonElement).disabled) {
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

        if (locked && dist <= CLICK_SLOP_PX && !(locked as HTMLButtonElement).disabled) {
          locked.click();
          return;
        }

        const hit = document.elementFromPoint(pos.x, pos.y) as HTMLElement | null;
        if (hit instanceof HTMLInputElement && (hit.type === 'text' || hit.type === 'number')) {
          activeInputEl = hit;
          void showVrKeyboard(hit.placeholder || '输入内容', hit.value, 1);
          return;
        }

        const fallbackBtn = findActionElement(pos.x, pos.y);
        if (fallbackBtn && !(fallbackBtn as HTMLButtonElement).disabled) {
          fallbackBtn.click();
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
  const hideHeadTracker = optPatch.hideHeadTracker ?? sc?.hideHeadTracker ?? savedConfig.hideHeadTracker;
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

  const knownBases = useMemo<TelemetryBase[]>(() => {
    if (!state?.bases) return [];
    return [...state.bases].sort((a, b) => Number(a.channel || 99) - Number(b.channel || 99));
  }, [state?.bases]);

  const receiverLossBySerial = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!state?.receivers) return map;
    for (const r of state.receivers) {
      const conn = (r as { connected?: unknown }).connected;
      if (typeof r.loss === 'number' && r.loss >= 0) {
        if (typeof conn === 'string' && conn) map.set(conn, r.loss);
        if (r.serial) map.set(r.serial, r.loss);
      }
    }
    return map;
  }, [state?.receivers]);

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

  const handleToggleContinuous = async () => {
    if (!spaceEnabled) return;
    const nextCont = !isContinuousOn;
    const chosenSer = pickDefaultTrackerSerial();
    if (nextCont && !chosenSer) {
      showNotice('未找到可绑定的在线追踪器', true);
      return;
    }
    commitOptimistic({ continuous: nextCont, contTrackerSerial: chosenSer });
    try {
      await callBridge('spacecalib.update_saved_config', {
        continuous: nextCont,
        contTrackerSerial: chosenSer,
        hideHeadTracker,
      });
      if (telemetryConnected) {
        await sendTelemetryCmd({
          cmd: 'spaceCalib',
          action: 'setContinuous',
          enabled: nextCont,
          trackerSerial: chosenSer,
          hideTracker: hideHeadTracker,
          hideHeadTracker,
        });
      }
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
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleIdentify = async (serial: string) => {
    if (!telemetryConnected) return;
    try {
      await sendTelemetryCmd({ cmd: 'identify', serial });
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

  const seenBasesCount = knownBases.filter((b) => b.seen).length;
  const hmdBatPct = normalizeBatteryPct(resolvedHmd?.battery);

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-[#090b10] p-4 text-zinc-100 select-none">
      {/* Scoped VR Laser Hover/Press Highlight Rules (Zero Blur Overhead) */}
      <style>{`
        [data-vr-hover="true"] {
          box-shadow: inset 0 0 0 2px rgba(34, 211, 238, 0.78) !important;
        }
        [data-vr-active="true"] {
          transform: scale(0.975);
          box-shadow: inset 0 0 0 2px rgba(52, 211, 153, 0.95) !important;
        }
      `}</style>

      {/* ZONE 1: Top Brand & Spatial Calibration Control Deck */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-2xl bg-zinc-900/92 px-4 py-3 ring-1 ring-inset ring-white/[0.09]">
        {/* Left: Brand + Prominent Real-Time Calibration Status Badge */}
        <div className="flex min-w-0 items-center gap-3">
          <PixelBrandMark className="size-8 shrink-0" />
          <span className="text-lg font-bold tracking-tight text-white">XJBHouse VR</span>

          {!spaceEnabled ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-zinc-800 px-3.5 py-2 text-sm font-bold text-zinc-300 ring-1 ring-inset ring-white/10">
              <span className="size-2.5 rounded-full border-2 border-zinc-400" />
              <span>内置校准已关闭</span>
            </div>
          ) : sc?.state === 'sampling' || sc?.state === 'computing' || sc?.state === 'learning_mount' ? (
            <div className="inline-flex items-center gap-3 rounded-xl bg-sky-500/18 px-3.5 py-2 text-sm font-bold text-sky-200 ring-1 ring-inset ring-sky-400/40">
              <span className="size-2.5 rounded-full bg-sky-400" />
              <span>
                {sc.state === 'learning_mount'
                  ? '校准中'
                  : sc.state === 'computing'
                    ? '解算矩阵中'
                    : '采样中'}
              </span>
              <div className="h-2.5 w-28 overflow-hidden rounded-full bg-black/50 ring-1 ring-inset ring-white/10">
                <div
                  className="h-full w-full origin-left bg-sky-400"
                  style={{ transform: `scaleX(${samplePct / 100})` }}
                />
              </div>
              <span className="font-mono tabular-nums">{Math.round(samplePct)}%</span>
            </div>
          ) : sc?.state === 'frozen_coasting' || sc?.coastingFrozen ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-amber-500/20 px-3.5 py-2 text-sm font-bold text-amber-200 ring-1 ring-inset ring-amber-400/45">
              <span className="size-2.5 rounded-full bg-amber-400" />
              <span>遮挡防飘锁定中</span>
            </div>
          ) : isContinuousOn && (sc?.state === 'aligned' || sc?.mountLearned) ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-emerald-500/18 px-3.5 py-2 text-sm font-bold text-emerald-200 ring-1 ring-inset ring-emerald-400/45">
              <span className="size-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
              <span>连续校准生效</span>
            </div>
          ) : sc?.state === 'aligned' || sc?.active ? (
            <div className="inline-flex items-center gap-2 rounded-xl bg-emerald-500/18 px-3.5 py-2 text-sm font-bold text-emerald-200 ring-1 ring-inset ring-emerald-400/45">
              <span className="size-2.5 rounded-full bg-emerald-400" />
              <span>空间校准已对齐</span>
            </div>
          ) : (
            <div className="inline-flex items-center gap-2 rounded-xl bg-zinc-800/90 px-3.5 py-2 text-sm font-bold text-zinc-300 ring-1 ring-inset ring-white/10">
              <span className="size-2.5 rounded-full bg-zinc-400" />
              <span>{telemetryConnected ? '待执行空间校准' : '等待驱动连接'}</span>
            </div>
          )}
        </div>

        {/* Right: 4 Large Anti-Jitter Capsule Control Buttons (min-h-[52px]) */}
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleToggleMasterEnabled()}
            className={`inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-xl px-4 text-[15px] font-bold transition-colors ${
              spaceEnabled
                ? 'bg-emerald-500/18 text-emerald-200 ring-1 ring-inset ring-emerald-400/45 hover:bg-emerald-500/26'
                : 'bg-zinc-800 text-zinc-300 ring-1 ring-inset ring-white/12 hover:bg-zinc-700'
            }`}
          >
            <AdjustmentsHorizontalIcon className="size-5 shrink-0" />
            <span>内置校准: {spaceEnabled ? '开启' : '已关'}</span>
          </button>

          <button
            type="button"
            disabled={!spaceEnabled || !telemetryConnected}
            onClick={() => void handleRecalibrate()}
            className={`inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-xl px-4 text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
              isSampling
                ? 'bg-rose-600 text-white ring-1 ring-inset ring-rose-400/60 hover:bg-rose-500'
                : isContinuousOn
                  ? 'bg-cyan-500/22 text-cyan-100 ring-1 ring-inset ring-cyan-400/50 hover:bg-cyan-500/30'
                  : 'bg-zinc-100 text-zinc-950 shadow-sm hover:bg-white'
            }`}
          >
            {isSampling ? (
              <StopIcon className="size-5 shrink-0" />
            ) : isContinuousOn ? (
              <ArrowPathIcon className="size-5 shrink-0" />
            ) : (
              <PlayIcon className="size-5 shrink-0" />
            )}
            <span>{isSampling ? '取消校准' : '重新校准'}</span>
          </button>

          <button
            type="button"
            disabled={!spaceEnabled}
            onClick={() => void handleToggleContinuous()}
            className={`inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-xl px-4 text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
              isContinuousOn
                ? 'bg-sky-500/20 text-sky-200 ring-1 ring-inset ring-sky-400/45 hover:bg-sky-500/28'
                : 'bg-zinc-800/90 text-zinc-200 ring-1 ring-inset ring-white/12 hover:bg-zinc-700'
            }`}
          >
            <span>{isContinuousOn ? '连续校准开启' : '连续校准关闭'}</span>
          </button>

          <button
            type="button"
            disabled={!spaceEnabled}
            onClick={() => void handleToggleHideHeadTracker()}
            className={`inline-flex min-h-[52px] cursor-pointer items-center gap-2 rounded-xl px-4 text-[15px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
              hideHeadTracker
                ? 'bg-indigo-500/22 text-indigo-200 ring-1 ring-inset ring-indigo-400/45 hover:bg-indigo-500/30'
                : 'bg-zinc-800/90 text-zinc-200 ring-1 ring-inset ring-white/12 hover:bg-zinc-700'
            }`}
          >
            <EyeSlashIcon className="size-5 shrink-0" />
            <span>隐藏头追: {hideHeadTracker ? '开' : '关'}</span>
          </button>
        </div>
      </header>

      {/* ZONE 2: Scrollable Dual-Column Optical Signal & Battery Matrix */}
      <main ref={scrollRef} className="mt-3 min-h-0 flex-1 overflow-y-auto pr-1">
        {!telemetryConnected || (!resolvedHmd && lhDevices.length === 0 && extDevices.length === 0) ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 rounded-2xl bg-zinc-900/90 p-8 ring-1 ring-inset ring-white/[0.08]">
            <CpuChipIcon className="size-10 text-zinc-500" />
            <div className="text-lg font-bold text-zinc-200">
              {!telemetryConnected ? '正在等待 SteamVR 定位驱动连接' : '暂未检测到在线追踪设备'}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 pb-1">
            {/* 1. HMD Card */}
            {resolvedHmd && (
              <div className="flex flex-col justify-between gap-3 rounded-2xl bg-zinc-900/92 p-4 ring-1 ring-inset ring-cyan-400/25">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-cyan-500/18 text-cyan-300 ring-1 ring-inset ring-cyan-400/35">
                    <CpuChipIcon className="size-5" />
                  </div>
                  <span className="truncate text-base font-bold text-white">
                    {resolvedHmd.manufacturer &&
                    resolvedHmd.model &&
                    !resolvedHmd.model.toLowerCase().includes(resolvedHmd.manufacturer.toLowerCase())
                      ? `${resolvedHmd.manufacturer} ${resolvedHmd.model}`
                      : resolvedHmd.model || 'SteamVR 头显'}
                  </span>
                </div>

                {/* Core Status & Optical/Display Capsules */}
                <div className="flex flex-wrap items-center gap-2">
                  {resolvedHmd.valid && !resolvedHmd.standby ? (
                    <span className="inline-flex items-center gap-2 rounded-xl bg-emerald-500/18 px-3 py-1.5 text-sm font-bold text-emerald-200 ring-1 ring-inset ring-emerald-400/40">
                      <span className="size-2.5 rounded-full bg-emerald-400" />
                      定位正常
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-2 rounded-xl bg-amber-500/18 px-3 py-1.5 text-sm font-bold text-amber-200 ring-1 ring-inset ring-amber-400/40">
                      <span className="size-2.5 rounded-full bg-amber-400" />
                      待机 / 丢步
                    </span>
                  )}

                  {resolvedHmd.refreshHz !== null && Number.isFinite(resolvedHmd.refreshHz) && (
                    <span className="rounded-xl bg-white/[0.06] px-3 py-1.5 font-mono text-sm font-bold tabular-nums text-zinc-200 ring-1 ring-inset ring-white/10">
                      {Number.isInteger(resolvedHmd.refreshHz)
                        ? resolvedHmd.refreshHz
                        : resolvedHmd.refreshHz.toFixed(1)}{' '}
                      Hz
                    </span>
                  )}

                  {resolvedHmd.ipdMm !== null && Number.isFinite(resolvedHmd.ipdMm) && (
                    <span className="rounded-xl bg-white/[0.06] px-3 py-1.5 font-mono text-sm font-bold tabular-nums text-zinc-200 ring-1 ring-inset ring-white/10">
                      IPD {resolvedHmd.ipdMm.toFixed(1)} mm
                    </span>
                  )}
                </div>

                {/* Battery Bar */}
                <div className="flex items-center justify-between gap-3 border-t border-white/[0.07] pt-2.5">
                  {hmdBatPct !== null ? (
                    <div className="flex flex-1 items-center gap-3">
                      <div className="h-3 flex-1 overflow-hidden rounded-lg bg-black/55 ring-1 ring-inset ring-white/10">
                        <div
                          className={`h-full w-full origin-left ${
                            hmdBatPct <= 20 ? 'bg-rose-500' : 'bg-emerald-400'
                          }`}
                          style={{ transform: `scaleX(${hmdBatPct / 100})` }}
                        />
                      </div>
                      <span
                        className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-mono text-sm font-bold tabular-nums ${
                          hmdBatPct <= 20
                            ? 'bg-rose-500/22 text-rose-200 ring-1 ring-inset ring-rose-400/45'
                            : 'bg-white/[0.06] text-white'
                        }`}
                      >
                        {resolvedHmd.charging && <BoltIcon className="size-4 text-amber-300" />}
                        {hmdBatPct}%
                      </span>
                    </div>
                  ) : (
                    <span className="font-mono text-sm font-bold text-zinc-300">有线直连供电</span>
                  )}
                </div>
              </div>
            )}

            {/* 2. Lighthouse Trackers & Controllers Cards */}
            {lhDevices.map((d) => {
              const nickname = trackerNames[d.serial] || roleFallbackName(d);
              const isHeadRef = Boolean(spaceEnabled && activeContSerial === d.serial);
              const seeingSet = getDeviceSeeingBases(d);
              const seeingCount = seeingSet.size > 0 ? seeingSet.size : d.basesSeen;
              const isLitOk =
                d.connected &&
                d.valid &&
                d.state === 'tracking' &&
                (d.result === 'ok' || d.result === 'running_ok' || seeingCount > 0);
              const isCoasting = d.connected && d.state === 'coasting';
              const batPct = normalizeBatteryPct(d.battery);
              const lowBat = batPct !== null && batPct <= 20;
              const rxLoss = receiverLossBySerial.get(d.serial);

              return (
                <div
                  key={d.serial}
                  className={`flex flex-col justify-between gap-3 rounded-2xl bg-zinc-900/92 p-4 ring-1 ring-inset ${
                    lowBat
                      ? 'ring-rose-500/50'
                      : isHeadRef && isContinuousOn
                        ? 'ring-emerald-400/40'
                        : 'ring-white/[0.09]'
                  }`}
                >
                  {/* Title Row */}
                  <div className="flex min-w-0 items-center">
                    <span className="truncate text-base font-bold text-white">{nickname}</span>
                  </div>

                  {/* Core Optical Signal Row + Per-Base Station Illumination Beads */}
                  <div className="flex flex-wrap items-center gap-2">
                    {isLitOk ? (
                      <span className="inline-flex items-center gap-2 rounded-xl bg-emerald-500/18 px-3 py-1.5 text-sm font-bold text-emerald-200 ring-1 ring-inset ring-emerald-400/45">
                        <span className="size-2.5 rounded-full bg-emerald-400 shadow-[0_0_6px_#34d399]" />
                        点亮 · {seeingCount} 站
                      </span>
                    ) : isCoasting ? (
                      <span className="inline-flex items-center gap-2 rounded-xl bg-amber-500/20 px-3 py-1.5 text-sm font-bold text-amber-200 ring-1 ring-inset ring-amber-400/45">
                        <span className="size-2.5 rounded-full bg-amber-400" />
                        遮挡惯性
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-2 rounded-xl bg-rose-500/20 px-3 py-1.5 text-sm font-bold text-rose-200 ring-1 ring-inset ring-rose-400/45">
                        <span className="size-2.5 rounded-full bg-rose-400" />
                        丢光 / 休眠
                      </span>
                    )}

                    {/* Per-Base Station Lit Beads */}
                    {knownBases.map((b) => {
                      const lit = isLitOk && seeingSet.has(b.serial);
                      return (
                        <span
                          key={b.serial}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-mono text-xs font-bold ${
                            lit
                              ? 'bg-emerald-500/22 text-emerald-200 ring-1 ring-inset ring-emerald-400/50'
                              : 'bg-white/[0.04] text-zinc-500 ring-1 ring-inset ring-white/[0.07]'
                          }`}
                        >
                          <span
                            className={`size-2 rounded-full ${
                              lit ? 'bg-emerald-400' : 'bg-zinc-600'
                            }`}
                          />
                          Ch{b.channel || '?'}
                        </span>
                      );
                    })}

                    {rxLoss !== undefined && rxLoss >= 3 && (
                      <span className="rounded-lg bg-amber-500/18 px-2.5 py-1.5 font-mono text-xs font-bold tabular-nums text-amber-200 ring-1 ring-inset ring-amber-400/40">
                        丢包 {rxLoss.toFixed(0)}%
                      </span>
                    )}
                  </div>

                  {/* Battery Bar + Convenient Action Buttons */}
                  <div className="flex items-center justify-between gap-3 border-t border-white/[0.07] pt-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <div className="h-3 flex-1 overflow-hidden rounded-lg bg-black/55 ring-1 ring-inset ring-white/10">
                        <div
                          className={`h-full w-full origin-left ${
                            lowBat ? 'bg-rose-500' : 'bg-emerald-400'
                          }`}
                          style={{ transform: `scaleX(${(batPct ?? 0) / 100})` }}
                        />
                      </div>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1 font-mono text-sm font-bold tabular-nums ${
                          lowBat
                            ? 'bg-rose-500/25 text-rose-100 ring-1 ring-inset ring-rose-400/55'
                            : 'bg-white/[0.06] text-white'
                        }`}
                      >
                        {d.charging && <BoltIcon className="size-4 text-amber-300" />}
                        {batPct !== null ? `${batPct}%` : '--'}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {d.role === 'tracker' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleBindHeadTracker(d.serial)}
                            className={`inline-flex min-h-[42px] cursor-pointer items-center gap-1.5 rounded-xl px-3.5 text-sm font-bold transition-colors ${
                              isHeadRef && isContinuousOn
                                ? 'bg-emerald-500/24 text-emerald-200 ring-1 ring-inset ring-emerald-400/55'
                                : 'bg-zinc-800 text-zinc-200 ring-1 ring-inset ring-white/12 hover:bg-zinc-700'
                            }`}
                          >
                            {isHeadRef && isContinuousOn ? '当前头追' : '设为头追'}
                          </button>
                          <button
                            type="button"
                            disabled={!telemetryConnected}
                            onClick={() => void handleIdentify(d.serial)}
                            className="inline-flex min-h-[42px] cursor-pointer items-center gap-1 rounded-xl bg-zinc-800 px-3 text-sm font-bold text-zinc-200 ring-1 ring-inset ring-white/12 transition-colors hover:bg-zinc-700 disabled:opacity-35"
                          >
                            <BoltIcon className="size-4 text-amber-300" />
                            闪灯
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={!telemetryConnected}
                          onClick={() => void handleIdentify(d.serial)}
                          className="inline-flex min-h-[42px] cursor-pointer items-center gap-1.5 rounded-xl bg-zinc-800 px-3.5 text-sm font-bold text-zinc-100 ring-1 ring-inset ring-white/12 transition-colors hover:bg-zinc-700 disabled:opacity-35"
                        >
                          <BoltIcon className="size-4 text-amber-300" />
                          震动
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* 3. External Streaming Controllers Cards */}
            {extDevices.map((ed) => {
              const batPct = normalizeBatteryPct(ed.battery);
              const lowBat = batPct !== null && batPct <= 20;
              return (
                <div
                  key={`${ed.id}-${ed.serial}`}
                  className={`flex flex-col justify-between gap-3 rounded-2xl bg-zinc-900/92 p-4 ring-1 ring-inset ${
                    lowBat ? 'ring-rose-500/50' : 'ring-white/[0.09]'
                  }`}
                >
                  <div className="flex min-w-0 items-center">
                    <span className="truncate text-base font-bold text-white">
                      {extControllerTitle(ed)}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {ed.valid ? (
                      <span className="inline-flex items-center gap-2 rounded-xl bg-emerald-500/18 px-3 py-1.5 text-sm font-bold text-emerald-200 ring-1 ring-inset ring-emerald-400/40">
                        <span className="size-2.5 rounded-full bg-emerald-400" />
                        定位正常
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-2 rounded-xl bg-zinc-800 px-3 py-1.5 text-sm font-bold text-zinc-400 ring-1 ring-inset ring-white/10">
                        <span className="size-2.5 rounded-full bg-zinc-500" />
                        待机
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-3 border-t border-white/[0.07] pt-2.5">
                    <div className="h-3 flex-1 overflow-hidden rounded-lg bg-black/55 ring-1 ring-inset ring-white/10">
                      <div
                        className={`h-full w-full origin-left ${
                          lowBat ? 'bg-rose-500' : 'bg-indigo-400'
                        }`}
                        style={{ transform: `scaleX(${(batPct ?? 100) / 100})` }}
                      />
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-mono text-sm font-bold tabular-nums ${
                        lowBat
                          ? 'bg-rose-500/25 text-rose-100 ring-1 ring-inset ring-rose-400/55'
                          : 'bg-white/[0.06] text-white'
                      }`}
                    >
                      {ed.charging && <BoltIcon className="size-4 text-amber-300" />}
                      {batPct !== null ? `${batPct}%` : '在线'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {/* ZONE 3: Bottom Online Base Stations & Driver Connection Bar */}
      <footer className="mt-3 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-2xl bg-zinc-900/92 px-4 py-2.5 ring-1 ring-inset ring-white/[0.09]">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-2 text-sm font-bold text-zinc-200">
            <ViewfinderCircleIcon className="size-5 text-cyan-400" />
            基站在线 {seenBasesCount} 台
          </span>

          {knownBases.map((b) => (
            <span
              key={b.serial}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-mono text-xs font-bold ${
                b.seen
                  ? 'bg-emerald-500/18 text-emerald-200 ring-1 ring-inset ring-emerald-400/40'
                  : 'bg-white/[0.04] text-zinc-500 ring-1 ring-inset ring-white/10'
              }`}
            >
              <span
                className={`size-2 rounded-full ${b.seen ? 'bg-emerald-400' : 'bg-zinc-600'}`}
              />
              Ch{b.channel || '?'}
            </span>
          ))}
        </div>

        <div className="flex items-center gap-3">
          {hudNotice && (
            <span
              className={`rounded-xl px-3.5 py-1 text-sm font-bold ${
                hudNotice.err
                  ? 'bg-rose-600 text-white'
                  : 'bg-cyan-500/22 text-cyan-100 ring-1 ring-inset ring-cyan-400/45'
              }`}
            >
              {hudNotice.text}
            </span>
          )}

          <span
            className={`inline-flex items-center gap-2 rounded-xl px-3 py-1 text-sm font-bold ${
              telemetryConnected
                ? 'bg-emerald-500/16 text-emerald-200 ring-1 ring-inset ring-emerald-400/35'
                : 'bg-amber-500/16 text-amber-200 ring-1 ring-inset ring-amber-400/35'
            }`}
          >
            <SignalIcon className="size-4" />
            {telemetryConnected ? '定位驱动实时在线' : '定位驱动离线'}
          </span>
        </div>
      </footer>

      {/* High-Visibility Dual-Ring Cyan-White Laser Crosshair (Pure Transform) */}
      <div
        ref={cursorRef}
        className="pointer-events-none fixed top-0 left-0 z-[9999] hidden will-change-transform"
        style={{ transform: 'translate3d(628px, 388px, 0) scale(1)' }}
      >
        <div
          ref={cursorRingRef}
          className="flex size-6 items-center justify-center rounded-full bg-cyan-400/15 ring-2 ring-cyan-400 shadow-[0_0_14px_rgba(34,211,238,0.7)]"
        >
          <span className="size-1.5 rounded-full bg-white shadow-[0_0_6px_#ffffff]" />
        </div>
      </div>
    </div>
  );
}
