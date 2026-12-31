import { useOverlayBases } from '../lib/useTrackingMonitor';
import { HeadsetProfiles } from '../components/HeadsetProfiles';
import { canCalibrateHeadset, getHeadsetProfile, sameHeadsetProfile } from '../types';
import {
  CALIB_SPEED_SPECS,
  CalibSoundSynth,
  DEFAULT_SAVED_SPACE_CALIB,
  DEFAULT_SPACE_CALIB_MANUAL,
  SPACE_CALIB_MANUAL_AXES,
  calibrationCommand,
  loadCalibPrefs,
  readCalibCountdownPref,
  readCalibSoundPref,
  roundCalibStep,
  saveCalibration,
  writeCalibCountdownPref,
  writeCalibSoundPref,
  type CalibSpeed,
} from '../calibration';
import { syncOverlayLocale, tr, msg, useLocale } from '../i18n';
import { BodyBindingsWriter, loadSharedBodyMap } from '../bodyMap';
import {
  DEFAULT_FACE_CONFIG,
  FACE_REGION_ITEMS,
  SHAPE_RANGE_ITEMS,
  VR_QUICK_FACE_SLIDERS,
  buildNextShapeRanges,
  formatShapeRangeValue,
  loadSavedFaceConfig,
  mergeFaceConfig,
  resolveFaceTuning,
  sanitizeShapeRanges,
  sendFaceTrackingUpdate,
  type ShapeRangeItemDef,
} from '../faceTracking';
import {
  TRACKING_DIMENSIONS,
  TRACKING_EXEMPT_NOTICE,
  exemptTrackingValue,
  TRACKING_PRESETS,
  clearDeviceTrackingTuning,
  driverSupportsIndependentSliders as checkDriverSupportsIndependentSliders,
  loadSavedTrackingConfig,
  matchesTrackingPreset,
  normalizeTrackingDeviceSerial,
  readDeviceTuningMap,
  resolveEffectiveTrackingValues,
  saveTrackingPreset,
  saveTrackingSlider,
  snapTrackingPercent,
  type TrackingSliderKey,
} from '../trackingParams';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AdjustmentsHorizontalIcon,
  ArrowPathIcon,
  ArrowUturnLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CpuChipIcon,
  CubeTransparentIcon,
  EyeIcon,
  EyeSlashIcon,
  PauseIcon,
  PlayIcon,
  StopIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  onEvent,
  setVrOverlayHighFps,
  showVrKeyboard,
} from '../backend';
import { CalibrationStage, type CalibDoneBanner } from '../components/CalibrationStage';
import {
  TARKOV_BODY_SLOTS,
  TARKOV_SLOT_BY_ID,
  TarkovBodyHud,
  applyTarkovHudSkinLocal,
  type TarkovBodySlotId,
  type TarkovSlotStatus,
} from '../components/TarkovBodyHud';
import { PixelAuroraBackdrop } from '../components/PointerEffects';
import { HBadge, PixelBrandMark } from '../components/ui';
import { resolveHmdStatusMeta } from '../lib/hmdStatus';
import type {
  DeviceTuningEntry,
  FaceTrackingConfig,
  FaceTuningParams,
  SavedSpaceCalibConfig,
  SavedTrackingConfig,
  SharedBodyMapEntry,
  SharedBodyMapPayload,
  SpaceCalibManual,
  TelemetryBase,
  TelemetryDevice,
  TelemetryExternalDevice,
  TelemetryHmd,
  TelemetryReceiver,
  TelemetryState,
  VrInputEvent,
} from '../types';

const DEFAULT_MANUAL = DEFAULT_SPACE_CALIB_MANUAL;
const DEFAULT_SAVED_CALIB = DEFAULT_SAVED_SPACE_CALIB;
const SPEED_ITEMS = CALIB_SPEED_SPECS;

const COUNTDOWN_ITEMS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '立即' },
  { value: 3, label: '3 秒' },
  { value: 5, label: '5 秒' },
];

const roundStep = roundCalibStep;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

const OVERLAY_REF_W = 1280;
const OVERLAY_REF_H = 800;
const CLICK_SLOP_PX = 28;

function normalizeBatteryPct(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(0, Math.min(100, pct));
}

function getDeviceSeeingBases(d: TelemetryDevice): Set<string> {
  const set = new Set<string>();
  if (Array.isArray(d.coverage)) {
    for (const c of d.coverage) {
      if (c && c.frames > 0 && c.base) set.add(c.base);
    }
    return set;
  }
  if (Array.isArray(d.seeing) && d.seeing.length > 0) {
    for (const b of d.seeing) if (b) set.add(b);
    return set;
  }
  return set;
}

function shortSerial(serial: string): string {
  if (!serial) return '';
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

interface VrDragPayload {
  itemKey: string;
  serial: string;
  role: string;
  label: string;
  entry: SharedBodyMapEntry;
  sourceSlot?: TarkovBodySlotId;
}

const DRAG_THRESHOLD_PX = 8;

function VrParamSliderRow({
  label,
  value,
  min = 0,
  max = 100,
  step = 5,
  unit = '%',
  signedPlus = false,
  disabled,
  onChange,
  onCommit,
  onStep,
  onDragStateChange,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  signedPlus?: boolean;
  disabled: boolean;
  onChange: (val: number) => void;
  onCommit: (val: number) => void;
  onStep: (delta: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);
  const latestRef = useRef(value);
  if (!draggingRef.current) {
    latestRef.current = value;
  }

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onDragStateChangeRef = useRef(onDragStateChange);
  onDragStateChangeRef.current = onDragStateChange;

  const span = Math.max(1, max - min);
  const fillRatio = clamp((value - min) / span, 0, 1);
  const formattedValue = `${signedPlus && value > 0 ? '+' : ''}${value}${unit}`;

  const computeFromClientX = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el) return latestRef.current;
      const rect = el.getBoundingClientRect();
      const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const raw = min + ratio * span;
      const stepped = min + Math.round((raw - min) / step) * step;
      return clamp(Math.round(stepped), min, max);
    },
    [min, max, span, step],
  );
  const computeRef = useRef(computeFromClientX);
  computeRef.current = computeFromClientX;

  // Global window pointer listeners while dragging: synthetic VR PointerEvents cannot use
  // setPointerCapture, so releasing the VR trigger outside the 32px track must still terminate
  // the drag cleanly on window (and self-heal immediately if buttons === 0 on move).
  useEffect(() => {
    if (!isDragging) return;

    const finishDrag = (clientX?: number) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setIsDragging(false);
      onDragStateChangeRef.current?.(false);
      const next =
        typeof clientX === 'number' && Number.isFinite(clientX)
          ? computeRef.current(clientX)
          : latestRef.current;
      latestRef.current = next;
      onCommitRef.current(next);
    };

    const onWinPointerMove = (e: PointerEvent) => {
      if (!draggingRef.current) return;
      if ((e.buttons & 1) === 0) {
        finishDrag(e.clientX);
        return;
      }
      const next = computeRef.current(e.clientX);
      if (next !== latestRef.current) {
        latestRef.current = next;
        onChangeRef.current(next);
      }
    };

    const onWinPointerUp = (e: PointerEvent) => {
      if (typeof e.button === 'number' && e.button > 0) return;
      finishDrag(e.clientX);
    };

    const onWinPointerCancel = () => {
      finishDrag();
    };

    const onWinBlur = () => {
      finishDrag();
    };

    window.addEventListener('pointermove', onWinPointerMove);
    window.addEventListener('pointerup', onWinPointerUp);
    window.addEventListener('pointercancel', onWinPointerCancel);
    window.addEventListener('blur', onWinBlur);
    return () => {
      window.removeEventListener('pointermove', onWinPointerMove);
      window.removeEventListener('pointerup', onWinPointerUp);
      window.removeEventListener('pointercancel', onWinPointerCancel);
      window.removeEventListener('blur', onWinBlur);
      if (draggingRef.current) {
        draggingRef.current = false;
        onDragStateChangeRef.current?.(false);
      }
    };
  }, [isDragging]);

  const trackNode = (
    <div
      ref={trackRef}
      data-vr-action="true"
      data-vr-slider="true"
      role="slider"
      aria-label={tr(label)}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        e.preventDefault();
        if (!draggingRef.current) {
          draggingRef.current = true;
          setIsDragging(true);
          onDragStateChangeRef.current?.(true);
        }
        const next = computeFromClientX(e.clientX);
        latestRef.current = next;
        onChange(next);
      }}
      className={`relative flex h-6 min-w-0 flex-1 items-center rounded-lg px-1 ${
        disabled ? 'pointer-events-none opacity-40' : 'cursor-pointer'
      }`}
    >
      <div className="pointer-events-none relative h-[7px] w-full overflow-hidden rounded-[4px] bg-white/[0.12]">
        <div
          className="xjb-slider-fill h-full w-full origin-left will-change-transform"
          style={{ transform: `scaleX(${fillRatio})` }}
        />
        <div className="pixel-segment-overlay absolute inset-0" />
      </div>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 h-3.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-[3px] bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)]"
        style={{ left: `calc(4px + (100% - 8px) * ${fillRatio})` }}
      />
    </div>
  );

  return (
    <div className="glass-well flex shrink-0 flex-col gap-0.5 rounded-xl px-2.5 py-1">
      <div className="flex items-center justify-between gap-2 leading-none">
        <span className="truncate text-xs leading-none font-bold text-zinc-100">{tr(label)}</span>
        <span className="xjb-val-pill shrink-0 rounded px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-bold tabular-nums">
          {formattedValue}
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label={msg('减小 {0}', tr(label))}
          disabled={disabled || value <= min}
          onClick={() => onStep(-step)}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md bg-white/[0.06] font-mono text-sm leading-none font-bold text-zinc-100 transition-colors hover:bg-white/[0.13] disabled:pointer-events-none disabled:opacity-30"
        >
          −
        </button>
        {trackNode}
        <button
          type="button"
          aria-label={msg('增大 {0}', tr(label))}
          disabled={disabled || value >= max}
          onClick={() => onStep(step)}
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md bg-white/[0.06] font-mono text-sm leading-none font-bold text-zinc-100 transition-colors hover:bg-white/[0.13] disabled:pointer-events-none disabled:opacity-30"
        >
          +
        </button>
      </div>
    </div>
  );
}

const EYE_SHAPE_RANGE_ITEMS = SHAPE_RANGE_ITEMS.filter((i) => i.group === 'eye');
const FACE_SHAPE_RANGE_ITEMS = SHAPE_RANGE_ITEMS.filter((i) => i.group === 'face');

function VrShapeRangeRow({
  item,
  minVal,
  maxVal,
  disabled,
  onChange,
  onCommit,
  onReset,
  onDragStateChange,
}: {
  item: ShapeRangeItemDef;
  minVal: number;
  maxVal: number;
  disabled: boolean;
  onChange: (mn: number, mx: number) => void;
  onCommit: (mn: number, mx: number) => void;
  onReset: () => void;
  onDragStateChange?: (dragging: boolean) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const activeHandleRef = useRef<'min' | 'max' | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragPairRef = useRef<[number, number]>([minVal, maxVal]);
  if (!activeHandleRef.current) {
    dragPairRef.current = [minVal, maxVal];
  }

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onDragStateChangeRef = useRef(onDragStateChange);
  onDragStateChangeRef.current = onDragStateChange;

  const signed = item.lo < 0;
  const span = Math.max(0.01, item.hi - item.lo);
  const minRatio = clamp((minVal - item.lo) / span, 0, 1);
  const maxRatio = clamp((maxVal - item.lo) / span, 0, 1);
  const modified = Math.abs(minVal - item.lo) >= 0.005 || Math.abs(maxVal - item.hi) >= 0.005;

  const computeFromClientX = useCallback(
    (clientX: number): number => {
      const el = trackRef.current;
      if (!el) return item.lo;
      const rect = el.getBoundingClientRect();
      const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      const raw = item.lo + ratio * span;
      const stepped = item.lo + Math.round((raw - item.lo) / 0.05) * 0.05;
      return clamp(Math.round(stepped * 100) / 100, item.lo, item.hi);
    },
    [item.lo, item.hi, span],
  );
  const computeRef = useRef(computeFromClientX);
  computeRef.current = computeFromClientX;

  const applyHandleValue = useCallback(
    (handle: 'min' | 'max', rawVal: number): [number, number] => {
      const [curMin, curMax] = dragPairRef.current;
      const nextMin = handle === 'min' ? clamp(rawVal, item.lo, curMax) : curMin;
      const nextMax = handle === 'max' ? clamp(rawVal, curMin, item.hi) : curMax;
      return [nextMin, nextMax];
    },
    [item.lo, item.hi],
  );
  const applyRef = useRef(applyHandleValue);
  applyRef.current = applyHandleValue;

  // Global window pointer listeners while dragging: ensures VR trigger release off-track
  // always terminates the dual-thumb drag cleanly without sticky state.
  useEffect(() => {
    if (!isDragging) return;

    const finishDrag = (clientX?: number) => {
      const handle = activeHandleRef.current;
      if (!handle) return;
      if (typeof clientX === 'number' && Number.isFinite(clientX)) {
        dragPairRef.current = applyRef.current(handle, computeRef.current(clientX));
      }
      activeHandleRef.current = null;
      setIsDragging(false);
      onDragStateChangeRef.current?.(false);
      const [mn, mx] = dragPairRef.current;
      onCommitRef.current(mn, mx);
    };

    const onWinPointerMove = (e: PointerEvent) => {
      const handle = activeHandleRef.current;
      if (!handle) return;
      if ((e.buttons & 1) === 0) {
        finishDrag(e.clientX);
        return;
      }
      const [prevMin, prevMax] = dragPairRef.current;
      const [nextMin, nextMax] = applyRef.current(handle, computeRef.current(e.clientX));
      if (nextMin !== prevMin || nextMax !== prevMax) {
        dragPairRef.current = [nextMin, nextMax];
        onChangeRef.current(nextMin, nextMax);
      }
    };

    const onWinPointerUp = (e: PointerEvent) => {
      if (typeof e.button === 'number' && e.button > 0) return;
      finishDrag(e.clientX);
    };

    const onWinPointerCancel = () => {
      finishDrag();
    };

    const onWinBlur = () => {
      finishDrag();
    };

    window.addEventListener('pointermove', onWinPointerMove);
    window.addEventListener('pointerup', onWinPointerUp);
    window.addEventListener('pointercancel', onWinPointerCancel);
    window.addEventListener('blur', onWinBlur);
    return () => {
      window.removeEventListener('pointermove', onWinPointerMove);
      window.removeEventListener('pointerup', onWinPointerUp);
      window.removeEventListener('pointercancel', onWinPointerCancel);
      window.removeEventListener('blur', onWinBlur);
      if (activeHandleRef.current) {
        activeHandleRef.current = null;
        onDragStateChangeRef.current?.(false);
      }
    };
  }, [isDragging]);

  const beginDrag = (e: React.PointerEvent<HTMLElement>, forcedHandle?: 'min' | 'max') => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    const rawVal = computeFromClientX(e.clientX);
    let handle: 'min' | 'max';
    if (forcedHandle) {
      handle = forcedHandle;
    } else {
      const distMin = Math.abs(rawVal - minVal);
      const distMax = Math.abs(rawVal - maxVal);
      if (Math.abs(distMin - distMax) < 1e-4) {
        handle = rawVal < minVal ? 'min' : 'max';
      } else {
        handle = distMin < distMax ? 'min' : 'max';
      }
    }
    const wasIdle = !activeHandleRef.current;
    activeHandleRef.current = handle;
    dragPairRef.current = [minVal, maxVal];
    if (wasIdle) {
      setIsDragging(true);
      onDragStateChangeRef.current?.(true);
    }
    const [nextMin, nextMax] = applyHandleValue(handle, rawVal);
    dragPairRef.current = [nextMin, nextMax];
    onChange(nextMin, nextMax);
  };

  return (
    <div
      className={`glass-well flex shrink-0 flex-col gap-0.5 rounded-xl px-2.5 py-1 ${
        disabled ? 'opacity-40' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2 leading-none">
        <span className="truncate text-xs leading-none font-bold text-zinc-100">{tr(item.label)}</span>
        <div className="flex shrink-0 items-center gap-1">
          <span
            className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-bold tabular-nums ${
              modified ? 'xjb-val-pill' : 'bg-white/[0.06] text-zinc-400'
            }`}
          >
            {formatShapeRangeValue(minVal, signed)} ~ {formatShapeRangeValue(maxVal, signed)}
          </span>
          {modified && (
            <button
              type="button"
              disabled={disabled}
              aria-label={msg('重置 {0} 范围', tr(item.label))}
              onClick={onReset}
              className="flex size-4 cursor-pointer items-center justify-center rounded bg-white/[0.08] text-zinc-200 transition-colors hover:bg-white/[0.16] disabled:pointer-events-none"
            >
              <ArrowUturnLeftIcon className="size-2.5" />
            </button>
          )}
        </div>
      </div>

      <div
        ref={trackRef}
        data-vr-action="true"
        data-vr-slider="true"
        onPointerDown={(e) => beginDrag(e)}
        className={`relative flex h-[18px] w-full items-center rounded-md px-1 ${
          disabled ? 'pointer-events-none' : 'cursor-pointer'
        }`}
      >
        <div className="pointer-events-none relative h-[6px] w-full overflow-hidden rounded-[3px] bg-white/[0.12]">
          <div
            className="xjb-slider-fill absolute inset-y-0"
            style={{
              left: `${minRatio * 100}%`,
              width: `${Math.max(0, (maxRatio - minRatio) * 100)}%`,
            }}
          />
          <div className="pixel-segment-overlay absolute inset-0" />
          {signed && (
            <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-white/40" />
          )}
        </div>

        {/* Min thumb */}
        <div
          role="slider"
          data-vr-action="true"
          data-vr-slider="true"
          aria-label={msg('{0} 下限', tr(item.label))}
          aria-valuemin={Math.round(item.lo * 100)}
          aria-valuemax={Math.round(maxVal * 100)}
          aria-valuenow={Math.round(minVal * 100)}
          onPointerDown={(e) => {
            e.stopPropagation();
            beginDrag(e, 'min');
          }}
          style={{ left: `calc(4px + (100% - 8px) * ${minRatio})` }}
          className={`absolute top-1/2 h-3 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-[3px] bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)] ${
            minRatio > 0.7 ? 'z-30' : 'z-20'
          }`}
        />

        {/* Max thumb */}
        <div
          role="slider"
          data-vr-action="true"
          data-vr-slider="true"
          aria-label={msg('{0} 上限', tr(item.label))}
          aria-valuemin={Math.round(minVal * 100)}
          aria-valuemax={Math.round(item.hi * 100)}
          aria-valuenow={Math.round(maxVal * 100)}
          onPointerDown={(e) => {
            e.stopPropagation();
            beginDrag(e, 'max');
          }}
          style={{ left: `calc(4px + (100% - 8px) * ${maxRatio})` }}
          className={`absolute top-1/2 h-3 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-[3px] bg-white shadow-[0_0_8px_rgba(255,255,255,0.65)] ${
            minRatio > 0.7 ? 'z-20' : 'z-30'
          }`}
        />
      </div>
    </div>
  );
}

function isSameDeviceTuningRecord(
  a: Record<string, DeviceTuningEntry> | undefined,
  b: Record<string, DeviceTuningEntry> | undefined,
): boolean {
  if (a === b) return true;
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    const av = a?.[k];
    const bv = b?.[k];
    if (
      !av ||
      !bv ||
      av.overshootLevel !== bv.overshootLevel ||
      av.antiJitterLevel !== bv.antiJitterLevel ||
      av.antiFlyLevel !== bv.antiFlyLevel
    ) {
      return false;
    }
  }
  return true;
}

export function VrOverlayView({
  telemetryConnected,
  initialVisible,
  isUrlPreview,
  accentRgb = null,
  appVersion = '1.3.8',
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
  useLocale();
  const [overlayVisible, setOverlayVisible] = useState<boolean>(isUrlPreview || initialVisible);
  const effectiveVisible = isUrlPreview || overlayVisible;
  const effectiveVisibleRef = useRef(effectiveVisible);
  effectiveVisibleRef.current = effectiveVisible;

  const [renderState, setRenderState] = useState<TelemetryState | null>(() => liveStateRef.current);
  const lastRenderAtRef = useRef<number>(0);
  const renderTimerRef = useRef<number | null>(null);

  const [savedSnapshot, setSavedConfig] = useState<SavedSpaceCalibConfig>(DEFAULT_SAVED_CALIB);
  const [sharedBodyMap, setSharedBodyMap] = useState<SharedBodyMapPayload | null>(null);
  const bodyWriterRef = useRef<BodyBindingsWriter | null>(null);
  const bodyWritingRef = useRef(false);
  const sharedBodyMapInFlightRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const [hudNotice, setHudNotice] = useState<{ text: string; err: boolean } | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  // VR laser + mouse pointer drag-to-slot state
  const [activeDrag, setActiveDrag] = useState<VrDragPayload | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoverBodySlot, setHoverBodySlot] = useState<TarkovBodySlotId | null>(null);
  const pendingDragRef = useRef<{
    payload: VrDragPayload;
    startX: number;
    startY: number;
    started: boolean;
  } | null>(null);
  const vrDragActiveRef = useRef(false);
  const vrSliderDragCountRef = useRef(0);
  const [sliderDragging, setSliderDragging] = useState(false);
  const handleSliderDragStateChange = useCallback((dragging: boolean) => {
    const next = Math.max(0, vrSliderDragCountRef.current + (dragging ? 1 : -1));
    vrSliderDragCountRef.current = next;
    setSliderDragging(next > 0);
  }, []);

  // Full-window calibration countdown, timer & completion state
  const [countdownSec, setCountdownSec] = useState<number>(() => readCalibCountdownPref(3));
  const [countdownTotalMs, setCountdownTotalMs] = useState<number>(3000);
  const [vrPrepCountdown, setVrPrepCountdown] = useState<number>(0);
  const [countdownStartMs, setCountdownStartMs] = useState<number>(0);
  const pendingVrCalibRef = useRef<
    | { kind: 'static'; refSerial: string; targetSerial: string; speed: CalibSpeed }
    | { kind: 'continuous_reset' }
    | null
  >(null);
  const [calibMinimized, setCalibMinimized] = useState<boolean>(false);
  const [calibElapsedSec, setCalibElapsedSec] = useState<number>(0);
  const calibStartRef = useRef<number | null>(null);
  const prevCalibActiveRef = useRef<boolean>(false);
  const [calibDoneBanner, setCalibDoneBanner] = useState<CalibDoneBanner | null>(null);
  const doneBannerTimerRef = useRef<number | null>(null);

  // Top-level right sidebar tabs: Spatial Calibration | Tracking Parameters | Eye & Face Tracking
  const [rightPanelTab, setRightPanelTab] = useState<'calib' | 'tracking' | 'face'>('calib');
  const [calibPanelTab, setCalibPanelTab] = useState<'options' | 'manual'>('options');
  const [faceSubTab, setFaceSubTab] = useState<'switches' | 'tuning' | 'ranges'>('switches');
  const [faceRangeGroup, setFaceRangeGroup] = useState<'eye' | 'face'>('eye');
  const [savedFaceConfig, setSavedFaceConfig] = useState<FaceTrackingConfig>(DEFAULT_FACE_CONFIG);
  const [faceTuningScope, setFaceTuningScope] = useState<'global' | 'avatar'>('global');
  const [draftFaceTuning, setDraftFaceTuning] = useState<FaceTuningParams | null>(null);
  const faceDraftTimerRef = useRef<number | null>(null);
  const [trackingDraft, setTrackingDraft] = useState<Partial<Record<TrackingSliderKey, number>>>({});
  const [trackingBusy, setTrackingBusy] = useState<boolean>(false);
  const [vrTuningTarget, setVrTuningTarget] = useState<string>('global');
  const [savedTrackingConfig, setSavedTrackingConfig] = useState<SavedTrackingConfig | null>(null);
  const [manualCoarseStep, setManualCoarseStep] = useState<boolean>(false);
  const [manualDraft, setManualDraft] = useState<SpaceCalibManual>(DEFAULT_MANUAL);
  const manualSettleUntilRef = useRef<number>(0);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readCalibSoundPref());
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const soundRef = useRef<CalibSoundSynth | null>(null);
  if (!soundRef.current) {
    soundRef.current = new CalibSoundSynth();
  }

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
      if (mountedRef.current && cfg && typeof cfg.enabled === 'boolean') {
        setSavedConfig(cfg);
      }
    } catch {
      // Ignore if bridge not ready
    }
  }, []);

  const refreshSharedBodyMap = useCallback(async () => {
    if (bodyWritingRef.current) return;
    if (sharedBodyMapInFlightRef.current) return sharedBodyMapInFlightRef.current;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const map = await loadSharedBodyMap();
        if (!mountedRef.current || bodyWritingRef.current) return;
        setSharedBodyMap(map);
        syncOverlayLocale(map?.locale);
        bodyWriterRef.current = new BodyBindingsWriter(map?.slots ?? {});
        if (map?.skin === 'tarkov' || map?.skin === 'girl' || map?.skin === 'cat') {
          applyTarkovHudSkinLocal(map.skin);
        }
      } catch {
        // Ignore if unavailable
      } finally {
        if (sharedBodyMapInFlightRef.current === task) {
          sharedBodyMapInFlightRef.current = null;
        }
      }
    })();
    sharedBodyMapInFlightRef.current = task;
    return task;
  }, []);

  const refreshSavedFaceConfig = useCallback(async () => {
    try {
      const cfg = await loadSavedFaceConfig();
      if (mountedRef.current) {
        setSavedFaceConfig(cfg);
      }
    } catch {
      // Ignore if bridge not ready
    }
  }, []);

  const refreshCalibPrefs = useCallback(async () => {
    const prefs = await loadCalibPrefs();
    if (mountedRef.current) {
      setSoundEnabled(prefs.soundEnabled);
      setCountdownSec(prefs.countdownSec);
    }
  }, []);

  const refreshSavedTrackingConfig = useCallback(async () => {
    try {
      const cfg = await loadSavedTrackingConfig();
      if (mountedRef.current) {
        setSavedTrackingConfig(cfg);
      }
    } catch {
      // Ignore if bridge not ready
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshSavedConfig();
    void refreshSavedFaceConfig();
    void refreshSharedBodyMap();
    void refreshCalibPrefs();
    void refreshSavedTrackingConfig();
    return () => {
      mountedRef.current = false;
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (renderTimerRef.current !== null) window.clearTimeout(renderTimerRef.current);
      if (doneBannerTimerRef.current !== null) window.clearTimeout(doneBannerTimerRef.current);
      if (faceDraftTimerRef.current !== null) window.clearTimeout(faceDraftTimerRef.current);
      soundRef.current?.dispose();
      soundRef.current = null;
    };
  }, [refreshSavedConfig, refreshSavedFaceConfig, refreshSharedBodyMap, refreshCalibPrefs]);

  // Sync telemetry & shared body map/skin ONLY while visible in VR (0 React re-renders while hidden)
  useEffect(() => {
    if (!effectiveVisible) return;
    setRenderState(liveStateRef.current);
    void refreshSavedConfig();
    if (!telemetryConnected) {
      void refreshSavedFaceConfig();
    }
    void refreshSharedBodyMap();
    void refreshCalibPrefs();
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
    refreshSavedFaceConfig,
    refreshSharedBodyMap,
    refreshCalibPrefs,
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
        const calibInFlight =
          next?.spaceCalib?.state === 'sampling' ||
          next?.spaceCalib?.state === 'computing' ||
          next?.spaceCalib?.state === 'learning_mount';
        const minGap = calibInFlight ? 33 : 125;
        const discreteChanged =
          !prev ||
          !next ||
          !sameHeadsetProfile(getHeadsetProfile(prev), getHeadsetProfile(next)) ||
          (prev.devices?.length ?? 0) !== (next.devices?.length ?? 0) ||
          prev.spaceCalib?.state !== next.spaceCalib?.state ||
          prev.spaceCalib?.samplesCollected !== next.spaceCalib?.samplesCollected ||
          prev.spaceCalib?.enabled !== next.spaceCalib?.enabled ||
          prev.spaceCalib?.autoApply !== next.spaceCalib?.autoApply ||
          prev.spaceCalib?.speed !== next.spaceCalib?.speed ||
          prev.spaceCalib?.refSerial !== next.spaceCalib?.refSerial ||
          prev.spaceCalib?.targetSerial !== next.spaceCalib?.targetSerial ||
          prev.spaceCalib?.contTrackerSerial !== next.spaceCalib?.contTrackerSerial ||
          prev.spaceCalib?.continuous !== next.spaceCalib?.continuous ||
          prev.spaceCalib?.mountLearned !== next.spaceCalib?.mountLearned ||
          prev.spaceCalib?.hideHeadTracker !== next.spaceCalib?.hideHeadTracker ||
          prev.spaceCalib?.qualityGrade !== next.spaceCalib?.qualityGrade ||
          prev.spaceCalib?.needsMultiAxisHint !== next.spaceCalib?.needsMultiAxisHint ||
          prev.spaceCalib?.qualityHint !== next.spaceCalib?.qualityHint ||
          prev.spaceCalib?.lastError !== next.spaceCalib?.lastError ||
          prev.spaceCalib?.manual?.xCm !== next.spaceCalib?.manual?.xCm ||
          prev.spaceCalib?.manual?.yCm !== next.spaceCalib?.manual?.yCm ||
          prev.spaceCalib?.manual?.zCm !== next.spaceCalib?.manual?.zCm ||
          prev.spaceCalib?.manual?.yawDeg !== next.spaceCalib?.manual?.yawDeg ||
          prev.spaceCalib?.manual?.pitchDeg !== next.spaceCalib?.manual?.pitchDeg ||
          prev.spaceCalib?.manual?.rollDeg !== next.spaceCalib?.manual?.rollDeg ||
          prev.spaceCalib?.manual?.scalePct !== next.spaceCalib?.manual?.scalePct ||
          prev.settings?.predictionLevel !== next.settings?.predictionLevel ||
          prev.settings?.accelerationLevel !== next.settings?.accelerationLevel ||
          prev.settings?.overshootLevel !== next.settings?.overshootLevel ||
          prev.settings?.antiJitterLevel !== next.settings?.antiJitterLevel ||
          prev.settings?.antiFlyLevel !== next.settings?.antiFlyLevel ||
          !isSameDeviceTuningRecord(prev.settings?.deviceTuning, next.settings?.deviceTuning) ||
          prev.settings?.useSteamVRRooms !== next.settings?.useSteamVRRooms ||
          prev.faceTracking?.enabled !== next.faceTracking?.enabled ||
          prev.faceTracking?.paused !== next.faceTracking?.paused ||
          prev.faceTracking?.activeSource !== next.faceTracking?.activeSource ||
          prev.faceTracking?.avatarId !== next.faceTracking?.avatarId ||
          prev.faceTracking?.matchedParams !== next.faceTracking?.matchedParams ||
          prev.faceTracking?.offHeadMuted !== next.faceTracking?.offHeadMuted ||
          prev.faceTracking?.usingAvatarOverride !== next.faceTracking?.usingAvatarOverride ||
          prev.faceTracking?.config?.enabled !== next.faceTracking?.config?.enabled ||
          prev.faceTracking?.config?.paused !== next.faceTracking?.config?.paused ||
          prev.faceTracking?.config?.eyeEnabled !== next.faceTracking?.config?.eyeEnabled ||
          prev.faceTracking?.config?.faceEnabled !== next.faceTracking?.config?.faceEnabled ||
          prev.faceTracking?.config?.sourceMode !== next.faceTracking?.config?.sourceMode ||
          prev.faceTracking?.config?.picoSteamVrEyeGaze !== next.faceTracking?.config?.picoSteamVrEyeGaze ||
          prev.faceTracking?.picoNativeEyeHooked !== next.faceTracking?.picoNativeEyeHooked ||
          prev.faceTracking?.picoNativeEyeStreaming !== next.faceTracking?.picoNativeEyeStreaming ||
          prev.faceTracking?.picoSteamVrEyeInjected !== next.faceTracking?.picoSteamVrEyeInjected ||
          prev.faceTracking?.picoHookModule !== next.faceTracking?.picoHookModule ||
          prev.faceTracking?.picoHookDiag !== next.faceTracking?.picoHookDiag ||
          prev.faceTracking?.config?.autoCloseOnOffHead !== next.faceTracking?.config?.autoCloseOnOffHead ||
          prev.faceTracking?.config?.sendVrcNativeEye !== next.faceTracking?.config?.sendVrcNativeEye ||
          prev.faceTracking?.config?.binaryEncoding !== next.faceTracking?.config?.binaryEncoding ||
          prev.faceTracking?.config?.usePerAvatarConfig !== next.faceTracking?.config?.usePerAvatarConfig;

        if (discreteChanged || elapsed >= minGap) {
          lastRenderAtRef.current = now;
          return next;
        }
        if (renderTimerRef.current === null) {
          renderTimerRef.current = window.setTimeout(flushNow, Math.max(16, minGap - elapsed));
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

    const dispatchSyntheticPointer = (
      type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
      buttons: number,
    ) => {
      const target = document.elementFromPoint(pos.x, pos.y) || document.body;
      if (!target) return;
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: pos.x,
          clientY: pos.y,
          button: type === 'pointermove' ? -1 : 0,
          buttons,
        }),
      );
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
        if (isPressed || vrDragActiveRef.current || vrSliderDragCountRef.current > 0) {
          dispatchSyntheticPointer('pointercancel', 0);
        }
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
        dispatchSyntheticPointer('pointermove', isPressed ? 1 : 0);
        if (vrDragActiveRef.current || vrSliderDragCountRef.current > 0) {
          setHoverTarget(null);
          return;
        }
        const actionEl = findActionElement(pos.x, pos.y);
        setHoverTarget(actionEl);
        return;
      }

      if (ev.kind === 'down') {
        if (typeof ev.button === 'number' && ev.button !== 0) {
          return;
        }
        if (isPressed || vrDragActiveRef.current || vrSliderDragCountRef.current > 0) {
          dispatchSyntheticPointer('pointercancel', 0);
        }
        isPressed = true;
        updateCrosshair(true);
        const actionEl = findActionElement(pos.x, pos.y);
        setHoverTarget(actionEl);
        clearDownLock();
        if (actionEl && !isDisabledEl(actionEl)) {
          actionEl.setAttribute('data-vr-active', 'true');
          downLock = { el: actionEl, x: pos.x, y: pos.y };
        }
        dispatchSyntheticPointer('pointerdown', 1);
        return;
      }

      if (ev.kind === 'up') {
        if (typeof ev.button === 'number' && ev.button !== 0) {
          return;
        }
        const wasDragging = vrDragActiveRef.current;
        const wasSliderDragging = vrSliderDragCountRef.current > 0;
        const locked = downLock.el;
        const dist = Math.hypot(pos.x - downLock.x, pos.y - downLock.y);
        isPressed = false;
        updateCrosshair(true);
        clearDownLock();
        dispatchSyntheticPointer('pointerup', 0);

        if (wasDragging || wasSliderDragging) {
          return;
        }

        if (locked && locked.getAttribute('data-vr-slider') === 'true') {
          return;
        }

        const currentAction = findActionElement(pos.x, pos.y);
        if (
          locked &&
          !isDisabledEl(locked) &&
          (dist <= CLICK_SLOP_PX || currentAction === locked)
        ) {
          triggerVrClick(locked);
          return;
        }

        if (!locked && dist <= CLICK_SLOP_PX) {
          const hit = document.elementFromPoint(pos.x, pos.y);
          if (hit instanceof HTMLInputElement && (hit.type === 'text' || hit.type === 'number')) {
            activeInputEl = hit;
            void showVrKeyboard(hit.placeholder || '输入内容', hit.value, 1);
          }
        }
      }
    };

    void (async () => {
      const u1 = await onEvent<{ visible: boolean }>('xjb://vr-visibility', (v) => {
        if (disposed) return;
        const vis = Boolean(v?.visible);
        if (!vis) {
          if (isPressed || vrDragActiveRef.current || vrSliderDragCountRef.current > 0) {
            dispatchSyntheticPointer('pointercancel', 0);
          }
          isPressed = false;
          setHoverTarget(null);
          clearDownLock();
          updateCrosshair(false);
        }
        setOverlayVisible(vis);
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
  const profile = getHeadsetProfile(state);
  const profileBlocked = !canCalibrateHeadset(profile);
  const sc = profileBlocked ? undefined : state?.spaceCalib;
  const savedConfig = profile && (profileBlocked || savedSnapshot.profileId !== profile.id)
    ? DEFAULT_SAVED_CALIB : savedSnapshot;
  const isCurrentProfile = () => mountedRef.current &&
    sameHeadsetProfile(profile, getHeadsetProfile(liveStateRef.current));

  const spaceEnabled = !profileBlocked && (sc?.enabled ?? savedConfig.enabled);
  const autoApply = sc?.autoApply ?? savedConfig.autoApply;
  const isContinuousOn = sc?.continuous ?? savedConfig.continuous;
  const hideHeadTracker = sc?.hideHeadTracker ?? savedConfig.hideHeadTracker;
  const activeContSerial = sc?.contTrackerSerial ?? savedConfig.contTrackerSerial;
  const effectiveSpeed: CalibSpeed = sc?.speed ?? savedConfig.speed ?? 'normal';

  // Keep the HUD and tracking controls mounted, but retire the previous calibration session.
  useLayoutEffect(() => {
    prevCalibActiveRef.current = false;
    calibStartRef.current = null;
    if (doneBannerTimerRef.current !== null) window.clearTimeout(doneBannerTimerRef.current);
    doneBannerTimerRef.current = null;
    setCalibElapsedSec(0);
    setCalibMinimized(false);
    setCalibDoneBanner(null);
  }, [telemetryConnected, profile?.token, profile?.connected, profile?.id]);

  useLayoutEffect(() => {
    pendingVrCalibRef.current = null;
    setVrPrepCountdown(0);
  }, [
    telemetryConnected, profile?.token, profile?.connected, profile?.id,
    sc?.roomId, sc?.enabled, sc?.continuous, sc?.refSerial, sc?.targetSerial, sc?.contTrackerSerial,
  ]);

  useLayoutEffect(() => {
    manualSettleUntilRef.current = 0;
    setManualDraft(sc?.manual ?? DEFAULT_MANUAL);
  }, [telemetryConnected, profile?.token, profile?.connected, profile?.id, sc?.roomId, sc?.continuous]);

  useEffect(() => {
    const m = sc?.manual;
    if (!m || performance.now() < manualSettleUntilRef.current) return;
    const next: SpaceCalibManual = {
      xCm: roundStep(m.xCm ?? 0, 0.5),
      yCm: roundStep(m.yCm ?? 0, 0.5),
      zCm: roundStep(m.zCm ?? 0, 0.5),
      yawDeg: roundStep(m.yawDeg ?? 0, 0.5),
      pitchDeg: roundStep(m.pitchDeg ?? 0, 0.5),
      rollDeg: roundStep(m.rollDeg ?? 0, 0.5),
      scalePct: roundStep(m.scalePct ?? 100, 0.1),
    };
    setManualDraft((prev) =>
      prev.xCm === next.xCm &&
      prev.yCm === next.yCm &&
      prev.zCm === next.zCm &&
      prev.yawDeg === next.yawDeg &&
      prev.pitchDeg === next.pitchDeg &&
      prev.rollDeg === next.rollDeg &&
      prev.scalePct === next.scalePct
        ? prev
        : next,
    );
  }, [sc?.manual]);

  const cacheCalibration = (patch: Partial<SavedSpaceCalibConfig>) => {
    if (!isCurrentProfile()) return;
    setSavedConfig(prev => ({
      ...(!profile || prev.profileId === profile.id ? prev : DEFAULT_SAVED_CALIB),
      ...patch,
      ...(profile && { profileId: profile.id }),
    }));
  };

  const persistCalibration = async (patch: Partial<SavedSpaceCalibConfig>) => {
    if (!telemetryConnected) return;
    const saved = await saveCalibration(telemetryConnected, patch, profile);
    cacheCalibration(saved);
  };

  // Resolve HMD (streaming or native Lighthouse fallback)
  const resolvedHmd = useMemo<TelemetryHmd | null>(() => {
    if (!state) return null;
    if (state.hmd && state.hmd.connected) return state.hmd;
    const native = (state.devices ?? []).find((d) => d?.role === 'hmd' && d.connected);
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

  const lhDevices = useMemo<TelemetryDevice[]>(() => {
    if (!state) return [];
    return (state.devices ?? []).filter(
      (d) =>
        d &&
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
        const baseDongle = r.serial.split(/[:/]/)[0];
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
    const meta = resolveHmdStatusMeta(resolvedHmd);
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
      battery: meta.batteryPct,
      charging: meta.charging,
      badgeText: 'HMD',
      subText: resolvedHmd.model || resolvedHmd.serial,
      wiredLabel: meta.hudStatusLabel,
      opticalState: isOk ? 'ok' : 'standby',
      detailLeft: isOk ? '定位正常' : '待机 / 丢步',
      detailRight: [hzText, ipdText].filter(Boolean).join(' · ') || meta.powerStateLabel,
    };
  }, [resolvedHmd]);

  // Merge shared desktop body map + active continuous head tracker + LH/streaming controllers into Tarkov 11 body slots
  const { slotBindings, slotStatuses } = useMemo(() => {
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
        displayName: savedEntry
          ? `${TARKOV_SLOT_BY_ID[slotId].shortName} · ${dv.serial}`
          : dv.serial || roleFallbackName(dv),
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
        allowUnbind: false,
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
            displayName: `${meta.shortName} · ${entry.serial || entry.itemKey}`,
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

    // Pass 2: Continuous calibration head tracker fallback -> head_tk
    if (!bindings.head_tk && activeContSerial) {
      const headDv = lhDevices.find(
        (d) => d.serial === activeContSerial && !assignedLhSerials.has(d.serial),
      );
      if (headDv) {
        bindings.head_tk = makeLhBinding('head_tk', headDv);
        assignedLhSerials.add(headDv.serial);
      }
    }

    // Pass 3: Lighthouse controllers -> left_hand / right_hand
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

    // Pass 4: External streaming controllers (Quest / Pico / etc.) -> left_hand / right_hand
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

    return {
      slotBindings: bindings,
      slotStatuses: statuses,
    };
  }, [
    sharedBodyMap,
    lhDevices,
    extDevices,
    receiverBySerial,
    receiverByItemKey,
    spaceEnabled,
    activeContSerial,
  ]);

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
    const preferred = sc?.refSerial ?? savedConfig.refSerial;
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
    const preferred = sc?.targetSerial ?? savedConfig.targetSerial;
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

  const bodyPartBySerial = useMemo<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (sharedBodyMap?.slots) {
      for (const meta of TARKOV_BODY_SLOTS) {
        const entry = sharedBodyMap.slots[meta.id];
        if (!entry) continue;
        const label = meta.id === 'head_tk' ? '头追' : meta.shortName;
        const ser = entry.serial?.trim();
        if (ser) out[ser] = label;
        const rx = entry.itemKey ? receiverByItemKey.get(entry.itemKey) : undefined;
        const rxSer = rx && typeof rx.connected === 'string' ? rx.connected.trim() : '';
        if (rxSer) out[rxSer] = label;
      }
    }
    return out;
  }, [sharedBodyMap, receiverByItemKey]);

  const staticTargetLabel = useMemo(() => {
    if (!effectiveStaticTargetSerial) return '未就绪';
    const part = bodyPartBySerial[effectiveStaticTargetSerial];
    const d = lhDevices.find((x) => x.serial === effectiveStaticTargetSerial);
    if (part) return d?.model ? `${part} · ${d.model}` : `${part} · ${effectiveStaticTargetSerial}`;
    if (!d) return effectiveStaticTargetSerial;
    return d.model || (d.role === 'controller' ? '基站手柄' : '追踪器');
  }, [effectiveStaticTargetSerial, bodyPartBySerial, lhDevices]);

  // VR-friendly reference device options (Static Mode)
  const staticRefOptions = useMemo<Array<{ value: string; shortLabel: string; detail: string }>>(() => {
    const opts: Array<{ value: string; shortLabel: string; detail: string }> = [
      {
        value: resolvedHmd?.serial || 'hmd',
        shortLabel: '头显',
        detail: resolvedHmd?.model || '当前头显',
      },
    ];
    for (const ed of extDevices) {
      if (!ed.connected) continue;
      const shortLabel =
        ed.role === 'controller'
          ? ed.hand === 'left'
            ? '左手柄'
            : ed.hand === 'right'
              ? '右手柄'
              : '手柄'
          : '外部追';
      opts.push({
        value: ed.serial,
        shortLabel,
        detail: ed.model || shortLabel,
      });
    }
    return opts;
  }, [resolvedHmd, extDevices]);

  // Unified Lighthouse device options for Continuous head tracker & Static target device
  const lhDeviceOptions = useMemo<
    Array<{ value: string; title: string; subtitle: string; online: boolean }>
  >(() => {
    const opts: Array<{ value: string; title: string; subtitle: string; online: boolean }> = [];
    const seen = new Set<string>();
    const sorted = [...lhDevices]
      .filter((d) => d.connected)
      .sort((a, b) => {
        const rank = (r: TelemetryDevice['role']) => (r === 'tracker' ? 0 : r === 'controller' ? 1 : 2);
        return rank(a.role) - rank(b.role);
      });
    for (const d of sorted) {
      seen.add(d.serial);
      const part = bodyPartBySerial[d.serial];
      const rx = receiverBySerial.get(d.serial);
      const slotTag = typeof rx?.slot === 'number' ? `S${rx.slot}` : '';
      const roleName = d.model || (d.role === 'controller' ? '基站手柄' : '追踪器');
      opts.push({
        value: d.serial,
        title: part ? `${part} · ${roleName}` : roleName,
        subtitle: [slotTag, d.serial].filter(Boolean).join(' · '),
        online: true,
      });
    }
    for (const savedSer of [activeContSerial, sc?.targetSerial ?? savedConfig.targetSerial]) {
      const ser = savedSer?.trim();
      if (!ser || seen.has(ser)) continue;
      seen.add(ser);
      const part = bodyPartBySerial[ser];
      opts.push({
        value: ser,
        title: part ? `${part} · ${ser}` : ser,
        subtitle: '离线已保存',
        online: false,
      });
    }
    return opts;
  }, [lhDevices, bodyPartBySerial, receiverBySerial, activeContSerial, sc?.targetSerial, savedConfig.targetSerial]);

  const effectiveContTrackerSerial = useMemo(() => {
    if (activeContSerial && lhDeviceOptions.some((o) => o.value === activeContSerial)) {
      return activeContSerial;
    }
    return lhDeviceOptions[0]?.value ?? '';
  }, [activeContSerial, lhDeviceOptions]);

  const hasManualOffset =
    Math.abs(manualDraft.xCm) > 0.01 ||
    Math.abs(manualDraft.yCm) > 0.01 ||
    Math.abs(manualDraft.zCm) > 0.01 ||
    Math.abs(manualDraft.yawDeg) > 0.01 ||
    Math.abs(manualDraft.pitchDeg) > 0.01 ||
    Math.abs(manualDraft.rollDeg) > 0.01 ||
    Math.abs(manualDraft.scalePct - 100) > 0.05;

  // Top Control Deck Actions
  const handleToggleMasterEnabled = async () => {
    const next = !spaceEnabled;
    if (!next && vrPrepCountdown > 0) {
      setVrPrepCountdown(0);
      pendingVrCalibRef.current = null;
    }
    try {
      await persistCalibration({ enabled: next, autoApply });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const isSampling = sc?.state === 'sampling' || sc?.state === 'computing';
  const isCalibActiveState = Boolean(
    spaceEnabled &&
      telemetryConnected &&
      sc &&
      (sc.state === 'sampling' ||
        sc.state === 'computing' ||
        sc.state === 'learning_mount' ||
        (isContinuousOn && !sc.mountLearned && sc.state === 'frozen_coasting')),
  );
  const isFullscreenCalib =
    telemetryConnected && !profileBlocked &&
    (vrPrepCountdown > 0 || (isCalibActiveState && !calibMinimized) || calibDoneBanner !== null);

  // Hold 33 FPS overlay capture while dragging (body slots or sliders) or running calibration animations
  useEffect(() => {
    const needFast = isFullscreenCalib || activeDrag !== null || sliderDragging;
    void setVrOverlayHighFps(needFast);
    return () => {
      void setVrOverlayHighFps(false);
    };
  }, [isFullscreenCalib, activeDrag, sliderDragging]);

  // Precision whole-second countdown scheduler (ring arc runs natively at display refresh rate inside CalibrationStage)
  const isVrCountdownActive = vrPrepCountdown > 0;
  useEffect(() => {
    if (!isVrCountdownActive) return;

    const totalMs = Math.max(1000, countdownTotalMs);
    let timerId: number | null = null;
    let cancelled = false;

    const triggerPendingCalibration = () => {
      if (cancelled) return;
      setVrPrepCountdown(0);
      const pending = pendingVrCalibRef.current;
      pendingVrCalibRef.current = null;
      // The overlay suspends telemetry renders while hidden. Recheck the latest driver state.
      const latest = liveStateRef.current?.spaceCalib;
      if (!pending || !isCurrentProfile() || sc?.enabled !== latest?.enabled ||
          sc?.roomId !== latest?.roomId || sc?.continuous !== latest?.continuous ||
          sc?.refSerial !== latest?.refSerial || sc?.targetSerial !== latest?.targetSerial ||
          sc?.contTrackerSerial !== latest?.contTrackerSerial) return;
      if (soundEnabledRef.current) soundRef.current?.play('start');
      setCalibMinimized(false);
      setCalibDoneBanner(null);
      if (pending.kind === 'continuous_reset') {
        void calibrationCommand('resetMount', {}, profile).catch((e) => showNotice(String(e), true));
      } else {
        const { kind: _k, ...params } = pending;
        void calibrationCommand('startStatic', params, profile)
          .then(() => {
            cacheCalibration({ ...params, enabled: true, continuous: false });
          })
          .catch((e) => showNotice(String(e), true));
      }
    };

    const scheduleNext = () => {
      if (cancelled) return;
      const elapsedMs = Math.max(0, performance.now() - countdownStartMs);
      const remainMs = totalMs - elapsedMs;
      if (remainMs <= 16) {
        triggerPendingCalibration();
        return;
      }
      const curDigit = Math.ceil(remainMs / 1000);
      const nextBoundaryMs = remainMs - (curDigit - 1) * 1000;
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        const nextRemain = totalMs - (performance.now() - countdownStartMs);
        if (nextRemain <= 25) {
          triggerPendingCalibration();
          return;
        }
        setVrPrepCountdown(Math.ceil(nextRemain / 1000));
        if (soundEnabledRef.current) {
          soundRef.current?.play('tick');
        }
        scheduleNext();
      }, Math.max(16, nextBoundaryMs));
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [isVrCountdownActive, countdownStartMs, countdownTotalMs, showNotice]);

  // Track calibration elapsed stopwatch + transition to completion card
  useEffect(() => {
    const wasActive = prevCalibActiveRef.current;
    prevCalibActiveRef.current = isCalibActiveState;

    if (isCalibActiveState && !wasActive) {
      calibStartRef.current = performance.now();
      setCalibElapsedSec(0);
      setCalibDoneBanner(null);
      setCalibMinimized(false);
    } else if (!isCalibActiveState && wasActive) {
      const finalElapsed =
        calibStartRef.current !== null ? (performance.now() - calibStartRef.current) / 1000 : 0;
      calibStartRef.current = null;
      setCalibMinimized(false);
      if (sc && (sc.state === 'aligned' || (isContinuousOn && sc.mountLearned))) {
        if (soundEnabledRef.current) {
          soundRef.current?.playCompletionFromUi();
        }
        setCalibDoneBanner({
          mode: isContinuousOn ? 'continuous' : 'static',
          rmsErrorMm: sc.rmsErrorMm || 0,
          axisCoveragePct: sc.axisCoveragePct ?? -1,
          qualityGrade: sc.qualityGrade || 'good',
          elapsedSec: finalElapsed,
        });
        if (doneBannerTimerRef.current !== null) window.clearTimeout(doneBannerTimerRef.current);
        doneBannerTimerRef.current = window.setTimeout(() => {
          doneBannerTimerRef.current = null;
          setCalibDoneBanner(null);
        }, 3200);
      }
    }
  }, [isCalibActiveState, sc, isContinuousOn]);

  useEffect(() => {
    if (!isCalibActiveState || calibMinimized || !effectiveVisible) return;
    if (calibStartRef.current === null) calibStartRef.current = performance.now();
    let rafId = 0;
    let lastTenths = -1;
    const tick = () => {
      if (calibStartRef.current !== null) {
        const tenths = Math.floor(Math.max(0, (performance.now() - calibStartRef.current) / 100));
        if (tenths !== lastTenths) {
          lastTenths = tenths;
          setCalibElapsedSec(tenths / 10);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isCalibActiveState, calibMinimized, effectiveVisible]);

  const isCalibLocked = isSampling || vrPrepCountdown > 0;

  const handleRecalibrate = async () => {
    if (!telemetryConnected || !spaceEnabled) return;
    try {
      if (vrPrepCountdown > 0) {
        setVrPrepCountdown(0);
        pendingVrCalibRef.current = null;
        return;
      }
      if (isSampling) {
        await calibrationCommand('cancel', {}, profile);
        return;
      }
      if (isContinuousOn) {
        setCalibDoneBanner(null);
        setCalibMinimized(false);
        if (countdownSec <= 0) {
          if (soundEnabledRef.current) soundRef.current?.play('start');
          await calibrationCommand('resetMount', {}, profile);
          return;
        }
        pendingVrCalibRef.current = { kind: 'continuous_reset' };
        setCountdownTotalMs(countdownSec * 1000);
        setCountdownStartMs(performance.now());
        setVrPrepCountdown(countdownSec);
        if (soundEnabledRef.current) soundRef.current?.play('tick');
        return;
      }
      if (!effectiveStaticTargetSerial) {
        showNotice('未检测到在线基站追踪器或手柄', true);
        return;
      }
      if (effectiveStaticRefSerial === effectiveStaticTargetSerial) {
        showNotice('参考设备与目标设备不能相同', true);
        return;
      }
      const params = {
        refSerial: effectiveStaticRefSerial,
        targetSerial: effectiveStaticTargetSerial,
        speed: effectiveSpeed,
      };
      setCalibDoneBanner(null);
      setCalibMinimized(false);
      if (countdownSec <= 0) {
        if (soundEnabledRef.current) soundRef.current?.play('start');
        await calibrationCommand('startStatic', params, profile);
        cacheCalibration({ ...params, enabled: true, continuous: false });
        return;
      }
      pendingVrCalibRef.current = { kind: 'static', ...params };
      setCountdownTotalMs(countdownSec * 1000);
      setCountdownStartMs(performance.now());
      setVrPrepCountdown(countdownSec);
      if (soundEnabledRef.current) soundRef.current?.play('tick');
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleStopContinuousLearning = async () => {
    try {
      await persistCalibration({ enabled: true, continuous: false });
      setCalibMinimized(false);
      showNotice('已停止连续校准并切换至单次模式');
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleSetContinuousMode = async (nextCont: boolean) => {
    if (nextCont === isContinuousOn && spaceEnabled) return;
    if (vrPrepCountdown > 0) {
      setVrPrepCountdown(0);
      pendingVrCalibRef.current = null;
    }
    const chosenSer = activeContSerial || pickDefaultTrackerSerial();
    if (nextCont && !chosenSer) {
      showNotice('未找到可绑定的在线追踪器', true);
      return;
    }
    try {
      await persistCalibration({
        enabled: true,
        continuous: nextCont,
        ...(nextCont && { contTrackerSerial: chosenSer }),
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

  const handleSelectContTracker = async (nextSerial: string) => {
    if (!spaceEnabled || isCalibLocked || !nextSerial || nextSerial === effectiveContTrackerSerial) {
      return;
    }
    try {
      await persistCalibration({
        enabled: true,
        continuous: true,
        contTrackerSerial: nextSerial,
        hideHeadTracker,
      });
      const opt = lhDeviceOptions.find((o) => o.value === nextSerial);
      showNotice(`头顶追踪器：${opt?.title ?? nextSerial}`);
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleSelectStaticRef = async (nextSerial: string) => {
    if (!spaceEnabled || isCalibLocked || !nextSerial || nextSerial === effectiveStaticRefSerial) {
      return;
    }
    try {
      await persistCalibration({ refSerial: nextSerial });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleSelectStaticTarget = async (nextSerial: string) => {
    if (!spaceEnabled || isCalibLocked || !nextSerial || nextSerial === effectiveStaticTargetSerial) {
      return;
    }
    try {
      await persistCalibration({ targetSerial: nextSerial });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleChangeSpeed = async (nextSpeed: CalibSpeed) => {
    if (!spaceEnabled || isCalibLocked || nextSpeed === effectiveSpeed) return;
    try {
      await persistCalibration({ speed: nextSpeed });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleChangeCountdown = (nextSec: number) => {
    if (!spaceEnabled || isCalibLocked) return;
    setCountdownSec(nextSec);
    writeCalibCountdownPref(nextSec);
  };

  const handleToggleAutoApply = async () => {
    if (!spaceEnabled || isCalibLocked) return;
    try {
      await persistCalibration({ enabled: spaceEnabled, autoApply: !autoApply });
    } catch (e) {
      showNotice(String(e), true);
    }
  };

  const handleToggleSound = () => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    writeCalibSoundPref(next);
    if (next) soundRef.current?.play('tick');
  };

  const handleNudgeManual = async (
    key: keyof SpaceCalibManual,
    delta: number,
    min: number,
    max: number,
    precisionStep: number,
  ) => {
    if (!telemetryConnected || !spaceEnabled) return;
    const nextVal = roundStep(clamp(manualDraft[key] + delta, min, max), precisionStep);
    if (nextVal === manualDraft[key]) return;
    const nextManual: SpaceCalibManual = { ...manualDraft, [key]: nextVal };
    setManualDraft(nextManual);
    manualSettleUntilRef.current = performance.now() + 650;
    try {
      await calibrationCommand('setManual', { ...nextManual }, profile);
    } catch (e) {
      if (!isCurrentProfile()) return;
      manualSettleUntilRef.current = 0;
      if (sc?.manual) setManualDraft(sc.manual);
      showNotice(`保存微调失败：${String(e)}`, true);
    }
  };

  const handleResetManual = async () => {
    if (!telemetryConnected || !spaceEnabled) return;
    setManualDraft(DEFAULT_MANUAL);
    manualSettleUntilRef.current = performance.now() + 650;
    try {
      await calibrationCommand('resetManual', {}, profile);
      showNotice('已重置手动微调');
    } catch (e) {
      if (!isCurrentProfile()) return;
      manualSettleUntilRef.current = 0;
      if (sc?.manual) setManualDraft(sc.manual);
      showNotice(`重置微调失败：${String(e)}`, true);
    }
  };

  const settingsObj = state?.settings ?? {};
  const vrTuningSource = (
    telemetryConnected ? settingsObj : (savedTrackingConfig ?? settingsObj)
  ) as Record<string, unknown>;
  const driverSupportsIndependentSliders = checkDriverSupportsIndependentSliders(
    telemetryConnected,
    settingsObj,
  );
  const vrDeviceTuningMap = useMemo(
    () => readDeviceTuningMap(vrTuningSource),
    [vrTuningSource],
  );
  const vrCustomTuningCount = Object.keys(vrDeviceTuningMap).length;

  const vrTuningTargets = useMemo<
    Array<{ value: string; title: string; subtitle: string; isCustom: boolean }>
  >(() => {
    const list: Array<{ value: string; title: string; subtitle: string; isCustom: boolean }> = [
      {
        value: 'global',
        title: '全局默认',
        subtitle: vrCustomTuningCount > 0 ? `${vrCustomTuningCount} 台设备使用独立设置` : '',
        isCustom: false,
      },
    ];
    const seen = new Set<string>();
    for (const opt of lhDeviceOptions) {
      const ser = normalizeTrackingDeviceSerial(opt.value);
      if (!ser || seen.has(ser)) continue;
      seen.add(ser);
      const isCustom = Boolean(vrDeviceTuningMap[ser]);
      list.push({
        value: ser,
        title: opt.title,
        subtitle: [opt.subtitle, isCustom ? '独立参数' : '跟随全局'].filter(Boolean).join(' · '),
        isCustom,
      });
    }
    for (const ser of Object.keys(vrDeviceTuningMap).sort()) {
      if (seen.has(ser)) continue;
      seen.add(ser);
      const part = bodyPartBySerial[ser];
      list.push({
        value: ser,
        title: part ? `${part} · ${ser}` : ser,
        subtitle: '离线 · 独立参数',
        isCustom: true,
      });
    }
    return list;
  }, [vrCustomTuningCount, lhDeviceOptions, vrDeviceTuningMap, bodyPartBySerial]);

  const effectiveVrTuningTarget = useMemo(
    () =>
      vrTuningTargets.some((t) => t.value === vrTuningTarget) ? vrTuningTarget : 'global',
    [vrTuningTargets, vrTuningTarget],
  );

  useEffect(() => {
    setTrackingDraft({});
  }, [effectiveVrTuningTarget]);

  const resolvedVrTuning = useMemo(
    () => resolveEffectiveTrackingValues(vrTuningSource, effectiveVrTuningTarget),
    [vrTuningSource, effectiveVrTuningTarget],
  );

  const isVrTargetExemptByCalib = Boolean(
    effectiveVrTuningTarget !== 'global' &&
      sc?.enabled &&
      sc.continuous &&
      normalizeTrackingDeviceSerial(sc.contTrackerSerial) === effectiveVrTuningTarget,
  );

  const isVrTargetOutputExempt = driverSupportsIndependentSliders && (isVrTargetExemptByCalib || lhDevices.some(
    (d) => normalizeTrackingDeviceSerial(d.serial) === effectiveVrTuningTarget &&
      (d.role === 'controller' || d.role === 'hmd'),
  ));

  const canEditVrTracking = (!telemetryConnected || driverSupportsIndependentSliders) && !trackingBusy;

  const getTrackingLevel = (key: TrackingSliderKey): number => {
    if (typeof trackingDraft[key] === 'number') return trackingDraft[key]!;
    return resolvedVrTuning.values[key];
  };
  const vrIsPureStock = matchesTrackingPreset(
    resolvedVrTuning.values as unknown as Record<string, unknown>,
    TRACKING_PRESETS.pureStock,
    trackingDraft,
  );
  const vrIsBalanced = matchesTrackingPreset(
    resolvedVrTuning.values as unknown as Record<string, unknown>,
    TRACKING_PRESETS.balanced,
    trackingDraft,
  );

  useEffect(() => {
    if (vrSliderDragCountRef.current === 0) {
      setTrackingDraft((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const k of Object.keys(next) as TrackingSliderKey[]) {
          if (Math.round(resolvedVrTuning.values[k]) === next[k]) {
            delete next[k];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [resolvedVrTuning]);

  const handleCommitTrackingSlider = async (key: TrackingSliderKey, value: number) => {
    if (!canEditVrTracking) return;
    const clamped = snapTrackingPercent(value, 5);
    setTrackingDraft((prev) => ({ ...prev, [key]: clamped }));
    try {
      const updated = await saveTrackingSlider({
        telemetryConnected,
        targetSerial: effectiveVrTuningTarget,
        key,
        value: clamped,
      });
      if (updated && mountedRef.current) setSavedTrackingConfig(updated);
      window.setTimeout(() => {
        if (!mountedRef.current || vrSliderDragCountRef.current > 0) return;
        setTrackingDraft((prev) => {
          if (prev[key] !== clamped) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }, 650);
    } catch (e) {
      setTrackingDraft((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      showNotice(`设置失败：${String(e)}`, true);
    }
  };

  const handleApplyTrackingPreset = async (presetId: keyof typeof TRACKING_PRESETS) => {
    if (!canEditVrTracking || isVrTargetOutputExempt) return;
    const preset = TRACKING_PRESETS[presetId];
    setTrackingBusy(true);
    setTrackingDraft({
      overshootLevel: preset.overshootLevel,
      antiJitterLevel: preset.antiJitterLevel,
      antiFlyLevel: preset.antiFlyLevel,
    });
    try {
      const updated = await saveTrackingPreset({
        telemetryConnected,
        targetSerial: effectiveVrTuningTarget,
        preset,
      });
      if (updated && mountedRef.current) setSavedTrackingConfig(updated);
      showNotice(
        effectiveVrTuningTarget === 'global'
          ? `已应用全局${preset.label}`
          : `已为 ${effectiveVrTuningTarget} 应用${preset.label}`,
      );
    } catch (e) {
      showNotice(`应用预设失败：${String(e)}`, true);
    } finally {
      setTrackingDraft({});
      setTrackingBusy(false);
    }
  };

  const handleResetVrDeviceTuning = async () => {
    if (effectiveVrTuningTarget === 'global' || !canEditVrTracking) return;
    setTrackingBusy(true);
    try {
      const updated = await clearDeviceTrackingTuning({
        telemetryConnected,
        serial: effectiveVrTuningTarget,
      });
      if (updated && mountedRef.current) setSavedTrackingConfig(updated);
      showNotice(`已恢复 ${effectiveVrTuningTarget} 跟随全局默认`);
    } catch (e) {
      showNotice(`恢复全局失败：${String(e)}`, true);
    } finally {
      setTrackingDraft({});
      setTrackingBusy(false);
    }
  };

  // Shared Eye & Face Tracking state & handlers (single source of truth with Desktop FaceView)
  const liveFt = state?.faceTracking ?? null;
  const activeFaceConfig = useMemo<FaceTrackingConfig>(
    () => mergeFaceConfig(liveFt?.config ?? savedFaceConfig),
    [liveFt?.config, savedFaceConfig],
  );
  const currentFaceAvatarId = liveFt?.avatarId ?? '';
  const hasFaceAvatarOverride = Boolean(
    currentFaceAvatarId && activeFaceConfig.avatarOverrides?.[currentFaceAvatarId],
  );

  useEffect(() => {
    if (faceTuningScope === 'avatar' && (!currentFaceAvatarId || !activeFaceConfig.usePerAvatarConfig)) {
      setFaceTuningScope('global');
    }
  }, [faceTuningScope, currentFaceAvatarId, activeFaceConfig.usePerAvatarConfig]);

  const resolvedFaceTuning = useMemo<FaceTuningParams>(
    () =>
      resolveFaceTuning(
        activeFaceConfig,
        faceTuningScope,
        currentFaceAvatarId,
        draftFaceTuning,
      ),
    [activeFaceConfig, faceTuningScope, currentFaceAvatarId, draftFaceTuning],
  );

  const enabledFaceRegions = useMemo(
    () =>
      FACE_REGION_ITEMS.reduce((acc, item) => acc + (resolvedFaceTuning[item.key] ? 1 : 0), 0),
    [resolvedFaceTuning],
  );

  const currentFaceRanges = useMemo(
    () => sanitizeShapeRanges(resolvedFaceTuning.shapeRanges),
    [resolvedFaceTuning.shapeRanges],
  );

  const eyeCustomRangeCount = useMemo(
    () => EYE_SHAPE_RANGE_ITEMS.reduce((acc, item) => acc + (currentFaceRanges[item.key] ? 1 : 0), 0),
    [currentFaceRanges],
  );

  const faceCustomRangeCount = useMemo(
    () => FACE_SHAPE_RANGE_ITEMS.reduce((acc, item) => acc + (currentFaceRanges[item.key] ? 1 : 0), 0),
    [currentFaceRanges],
  );

  const totalCustomRangeCount = eyeCustomRangeCount + faceCustomRangeCount;

  const clearFaceDraft = useCallback(() => {
    if (faceDraftTimerRef.current !== null) {
      window.clearTimeout(faceDraftTimerRef.current);
      faceDraftTimerRef.current = null;
    }
    setDraftFaceTuning(null);
  }, []);

  const dispatchVrFaceUpdate = useCallback(
    async (payload: Record<string, unknown>, noticeText?: string) => {
      try {
        const updated = await sendFaceTrackingUpdate(telemetryConnected, payload);
        if (updated && mountedRef.current) {
          setSavedFaceConfig(updated);
        }
        if (noticeText) showNotice(noticeText);
      } catch (e) {
        showNotice(`面捕设置失败：${e instanceof Error ? e.message : String(e)}`, true);
      }
    },
    [telemetryConnected, showNotice],
  );

  const updateVrFaceConfig = useCallback(
    (patch: Partial<FaceTrackingConfig>, noticeText?: string) => {
      void dispatchVrFaceUpdate({ action: 'set_config', config: patch }, noticeText);
    },
    [dispatchVrFaceUpdate],
  );

  const commitVrFaceTuning = useCallback(
    (patch: Partial<FaceTuningParams>, noticeText?: string) => {
      const scope =
        faceTuningScope === 'avatar' && currentFaceAvatarId && activeFaceConfig.usePerAvatarConfig
          ? 'avatar'
          : 'global';
      setDraftFaceTuning((prev) => ({ ...(prev ?? resolvedFaceTuning), ...patch }));
      if (faceDraftTimerRef.current !== null) {
        window.clearTimeout(faceDraftTimerRef.current);
      }
      faceDraftTimerRef.current = window.setTimeout(() => {
        faceDraftTimerRef.current = null;
        if (mountedRef.current && vrSliderDragCountRef.current === 0) {
          setDraftFaceTuning(null);
        }
      }, 450);
      void dispatchVrFaceUpdate(
        {
          action: 'set_tuning',
          scope,
          avatarId: currentFaceAvatarId,
          tuning: patch,
        },
        noticeText,
      );
    },
    [
      faceTuningScope,
      currentFaceAvatarId,
      activeFaceConfig.usePerAvatarConfig,
      resolvedFaceTuning,
      dispatchVrFaceUpdate,
    ],
  );

  // Build shared body-map entry matching Desktop DevicesView byte-for-byte
  const buildEntryForLh = useCallback(
    (dv: TelemetryDevice): SharedBodyMapEntry => {
      const rx = receiverBySerial.get(dv.serial);
      if (rx && rx.serial && typeof rx.slot === 'number') {
        const dongleSerial = rx.serial.split(/[:/]/)[0];
        return {
          itemKey: `slot:${dongleSerial}:${rx.slot}`,
          serial: dv.serial,
          dongleSerial,
          slot: rx.slot,
          badge: `S${rx.slot}`,
        };
      }
      return {
        itemKey: `lh:${dv.serial}`,
        serial: dv.serial,
        badge: dv.role === 'controller' ? '手柄' : '原装',
      };
    },
    [receiverBySerial],
  );

  const persistSlotsMap = useCallback(
    async (nextSlots: Record<string, SharedBodyMapEntry>) => {
      bodyWritingRef.current = true;
      setSharedBodyMap((prev) => ({ ...prev, version: 1, slots: nextSlots }));
      try {
        if (!bodyWriterRef.current) {
          const latest = await loadSharedBodyMap().catch(() => null);
          bodyWriterRef.current = new BodyBindingsWriter(latest?.slots ?? {});
        }
        await bodyWriterRef.current.submit(nextSlots, true);
      } catch (e) {
        const latest = await loadSharedBodyMap().catch(() => null);
        if (latest) {
          bodyWriterRef.current = new BodyBindingsWriter(latest.slots);
          setSharedBodyMap(latest);
        }
        showNotice(`保存身体槽位失败：${e instanceof Error ? e.message : String(e)}`, true);
        throw e;
      } finally {
        bodyWritingRef.current = false;
      }
    },
    [showNotice],
  );

  const equipPayloadToSlot = useCallback(
    async (payload: VrDragPayload, targetSlot: TarkovBodySlotId) => {
      const targetMeta = TARKOV_SLOT_BY_ID[targetSlot];
      const nextSlots: Record<string, SharedBodyMapEntry> = { ...(sharedBodyMap?.slots ?? {}) };
      const existingBinding = slotBindings[targetSlot];

      // Remove source slot & any previous slot referencing the dragged item
      if (payload.sourceSlot) {
        delete nextSlots[payload.sourceSlot];
      }
      for (const [sid, entry] of Object.entries(nextSlots)) {
        if (entry.itemKey === payload.entry.itemKey || (entry.serial && entry.serial === payload.serial)) {
          delete nextSlots[sid];
        }
      }

      // If dragging between two equipped LH slots, swap the displaced device back into sourceSlot
      let swappedBinding: ResolvedBodyBinding | null = null;
      if (
        payload.sourceSlot &&
        payload.sourceSlot !== targetSlot &&
        existingBinding?.kind === 'lh' &&
        existingBinding.lhDevice &&
        existingBinding.lhDevice.serial !== payload.serial
      ) {
        swappedBinding = existingBinding;
        nextSlots[payload.sourceSlot] =
          existingBinding.savedEntry ?? buildEntryForLh(existingBinding.lhDevice);
      }

      nextSlots[targetSlot] = payload.entry;

      try {
        await persistSlotsMap(nextSlots);
        if (swappedBinding?.lhDevice && payload.sourceSlot) {
          const srcMeta = TARKOV_SLOT_BY_ID[payload.sourceSlot];
          showNotice(`已互换 ${srcMeta.hudTitle} ↔ ${targetMeta.hudTitle}`);
        } else {
          showNotice(`已将 ${payload.label} 装备到 ${targetMeta.hudTitle}`);
        }
      } catch {
        // Error notice already shown
      }
    },
    [sharedBodyMap, slotBindings, buildEntryForLh, persistSlotsMap, showNotice],
  );

  const handleUnbindSlot = useCallback(
    async (slotId: TarkovBodySlotId) => {
      const binding = slotBindings[slotId];
      if (!binding) return;
      const meta = TARKOV_SLOT_BY_ID[slotId];
      const nextSlots: Record<string, SharedBodyMapEntry> = { ...(sharedBodyMap?.slots ?? {}) };
      delete nextSlots[slotId];
      if (binding.lhDevice) {
        for (const [sid, entry] of Object.entries(nextSlots)) {
          if (entry.serial === binding.lhDevice.serial) delete nextSlots[sid];
        }
      }
      try {
        await persistSlotsMap(nextSlots);
        showNotice(`已取下 ${meta.hudTitle}`);
      } catch {
        // Error notice already shown
      }
    },
    [slotBindings, sharedBodyMap, persistSlotsMap, showNotice],
  );

  const handleStartSlotDrag = useCallback(
    (slotId: TarkovBodySlotId, e: React.PointerEvent) => {
      if (e.button !== 0) return;
      const binding = slotBindings[slotId];
      if (!binding || binding.kind !== 'lh' || !binding.lhDevice) return;
      const dv = binding.lhDevice;
      const entry = binding.savedEntry ?? buildEntryForLh(dv);
      pendingDragRef.current = {
        payload: {
          itemKey: entry.itemKey,
          serial: dv.serial,
          role: dv.role,
          label: binding.displayName || TARKOV_SLOT_BY_ID[slotId].hudTitle,
          entry,
          sourceSlot: slotId,
        },
        startX: e.clientX,
        startY: e.clientY,
        started: false,
      };
    },
    [slotBindings, buildEntryForLh],
  );

  // Global Pointer drag tracker (works identically for VR synthetic PointerEvents and desktop mouse)
  useEffect(() => {
    const findBodySlotAt = (x: number, y: number): TarkovBodySlotId | null => {
      const hit = document.elementFromPoint(x, y);
      const slotEl = hit?.closest('[data-body-slot]');
      const id = slotEl?.getAttribute('data-body-slot') as TarkovBodySlotId | null;
      return id && id in TARKOV_SLOT_BY_ID ? id : null;
    };

    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
      if (!pending.started) {
        if (dist < DRAG_THRESHOLD_PX) return;
        pending.started = true;
        vrDragActiveRef.current = true;
        setActiveDrag(pending.payload);
      }
      setDragPos({ x: e.clientX, y: e.clientY });
      setHoverBodySlot(findBodySlotAt(e.clientX, e.clientY));
    };

    const finishDrag = (e: PointerEvent, cancelled: boolean) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      pendingDragRef.current = null;
      const wasStarted = pending.started;
      vrDragActiveRef.current = false;
      setActiveDrag(null);
      setHoverBodySlot(null);
      if (!wasStarted || cancelled) return;
      const dropSlot = findBodySlotAt(e.clientX, e.clientY);
      if (dropSlot && dropSlot !== pending.payload.sourceSlot) {
        void equipPayloadToSlot(pending.payload, dropSlot);
      }
    };

    const onPointerUp = (e: PointerEvent) => finishDrag(e, false);
    const onPointerCancel = (e: PointerEvent) => finishDrag(e, true);

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [equipPayloadToSlot]);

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
            : '请换几个方向转动';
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

  const seenBasesCount = useOverlayBases(state)?.size ?? '—';
  const connectedDevicesCount = state ? (state.devices ?? []).filter((d) => d?.connected).length : 0;
  const equippedCount = Object.values(slotStatuses).filter((s) => s?.bound).length;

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

      {/* FULL-WINDOW IMMERSIVE CALIBRATION STAGE (Clears regular dual-column workspace) */}
      {isFullscreenCalib ? (
        <CalibrationStage
          variant="vr"
          appVersion={appVersion}
          prepCountdown={vrPrepCountdown}
          countdownStartMs={countdownStartMs}
          countdownTotalMs={countdownTotalMs}
          pendingKind={pendingVrCalibRef.current?.kind ?? (isContinuousOn ? 'continuous_reset' : 'static')}
          sc={sc}
          isContinuousOn={isContinuousOn}
          samplePct={samplePct}
          calibElapsedSec={calibElapsedSec}
          staticRefLabel={staticRefLabel}
          staticTargetLabel={staticTargetLabel}
          isStaticRefHmd={isStaticRefHmd}
          doneBanner={calibDoneBanner}
          onCancelCountdown={() => {
            setVrPrepCountdown(0);
            pendingVrCalibRef.current = null;
          }}
          onCancelStatic={() =>
            void calibrationCommand('cancel', {}, profile).catch((e) => showNotice(String(e), true))
          }
          onResetMount={() =>
            void calibrationCommand('resetMount', {}, profile).catch((e) => showNotice(String(e), true))
          }
          onStopContinuous={() => void handleStopContinuousLearning()}
          onMinimize={() => setCalibMinimized(true)}
          onCloseDone={() => {
            if (doneBannerTimerRef.current !== null) {
              window.clearTimeout(doneBannerTimerRef.current);
              doneBannerTimerRef.current = null;
            }
            setCalibDoneBanner(null);
          }}
        />
      ) : (
        <>

      {/* ZONE 1: Open Main-Page Hero Brand Band (Transparent over Top Aurora Glow + Tree-Branch KPIs + 4-Bar Spectral Rule) */}
      <header className="relative z-10 flex shrink-0 flex-col gap-2">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4">
          {/* Left: Pixelated Tri-Beacon Logo + Stacked XJBHouse VR & Version */}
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
              </div>
            </div>
          </div>

          {/* Center: Main-Page Signature Tree-Branch (└) Telemetry Strip */}
          <div className="flex items-center justify-center gap-7">
            {/* Base Stations */}
            <div className="flex shrink-0 flex-col gap-0.5">
              <span className="text-[11px] font-medium text-zinc-400">{tr('近期可见基站')}</span>
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span aria-hidden="true" className="font-mono text-sm leading-none text-zinc-500">
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-white">
                  {seenBasesCount} / {knownBases.length}
                </span>
              </div>
            </div>

            {/* Calibration State + Quality Badge */}
            <div className="flex shrink-0 flex-col gap-0.5">
              <span className="text-[11px] font-medium text-zinc-400">{tr('空间校准')}</span>
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span aria-hidden="true" className="font-mono text-sm leading-none text-zinc-500">
                  └
                </span>
                {!telemetryConnected ? (
                  <HBadge tone="amber" className="px-2 py-0.5 text-xs font-bold">
                    {tr('等待驱动')}
                  </HBadge>
                ) : profileBlocked ? (
                  <HBadge tone="amber" className="px-2 py-0.5 text-xs font-bold">
                    {tr(profile?.connected ? '选择头显档案' : '等待头显')}
                  </HBadge>
                ) : !spaceEnabled ? (
                  <span className="font-mono text-[15px] font-bold text-zinc-300">{tr('校准已关闭')}</span>
                ) : isLearningOrSampling ? (
                  <div className="inline-flex items-center gap-2">
                    <span className="text-[14px] font-bold text-white">
                      {tr(sc?.state === 'learning_mount'
                        ? '学习偏移'
                        : sc?.state === 'computing'
                          ? '解算中'
                          : '采样中')}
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
                    {tr('遮挡锁定')}
                  </HBadge>
                ) : sc?.state === 'aligned' || sc?.active || (isContinuousOn && sc?.mountLearned) ? (
                  <HBadge tone="emerald" dot className="px-2 py-0.5 text-xs font-bold">
                    {tr('空间已对齐')}
                  </HBadge>
                ) : (
                  <span className="font-mono text-[15px] font-bold text-zinc-300">{tr('待校准')}</span>
                )}

                {vrQualityBadge && (
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-bold ring-1 ring-inset ${vrQualityBadge.cls}`}
                  >
                    <span className={`size-1.5 rounded-full ${vrQualityBadge.dotCls}`} />
                    <span>{tr(vrQualityBadge.label)}</span>
                  </span>
                )}
              </div>
            </div>

            {/* Connected Tracking Devices (Matches Main-Page Hero Band Naming) */}
            <div className="flex shrink-0 flex-col gap-0.5">
              <span className="text-[11px] font-medium text-zinc-400">{tr('追踪设备')}</span>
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

          {/* Right: Transient Action Notice */}
          <div className="flex min-w-0 items-center justify-end gap-2">
            {hudNotice && (
              <div
                className={`truncate rounded-xl px-3 py-1 text-xs font-bold ${
                  hudNotice.err ? 'bg-rose-600 text-white' : 'xjb-accent-pill xjb-accent-fg'
                }`}
              >
                {tr(hudNotice.text)}
              </div>
            )}
            <div className={hudNotice ? 'hidden' : 'min-w-0'}>
              <HeadsetProfiles live={state} vr toast={showNotice} />
            </div>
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
              {tr(!telemetryConnected ? '正在等待 SteamVR 定位驱动连接' : '暂未检测到在线追踪设备')}
            </div>
          </div>
        ) : (
          <div className="grid h-full grid-cols-[minmax(0,1fr)_380px] gap-2.5 overflow-hidden">
            {/* Left Primary Canvas: Neon Aurora Glass Card + Tarkov Body HUD */}
            <section className="glass-card flex min-h-0 flex-col overflow-hidden rounded-2xl p-3.5">
              <div className="mb-2 flex shrink-0 items-center justify-between gap-3 px-1">
                <span className="text-base font-bold text-white">{tr('设备状态')}</span>
              </div>

              <TarkovBodyHud
                isDark={true}
                showSkinToggle
                hmdStatus={hmdHudStatus}
                slotStatuses={slotStatuses}
                draggingActive={Boolean(activeDrag)}
                hoverSlot={hoverBodySlot}
                onUnbindSlot={(slotId) => void handleUnbindSlot(slotId)}
                onSlotPointerDown={handleStartSlotDrag}
                className="glass-well min-h-0 flex-1"
                svgClassName="h-full w-full"
              />
            </section>

            {/* Right Sidebar: 3 Independent Top-Level Tabs (Spatial Calibration | Tracking Params | Eye & Face) */}
            <aside className="flex min-h-0 flex-col gap-2 overflow-hidden">
              <div
                role="tablist"
                aria-label={tr('VR 功能面板切换')}
                className="glass-card grid shrink-0 grid-cols-3 gap-1 rounded-2xl p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightPanelTab === 'calib'}
                  onClick={() => setRightPanelTab('calib')}
                  className={`inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl text-[13.5px] font-bold transition-colors ${
                    rightPanelTab === 'calib'
                      ? 'xjb-accent-pill xjb-accent-fg'
                      : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                  }`}
                >
                  <AdjustmentsHorizontalIcon className="size-4 shrink-0" />
                  <span>{tr('空间校准')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightPanelTab === 'tracking'}
                  onClick={() => setRightPanelTab('tracking')}
                  className={`inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl text-[13.5px] font-bold transition-colors ${
                    rightPanelTab === 'tracking'
                      ? 'xjb-accent-pill xjb-accent-fg'
                      : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                  }`}
                >
                  <CubeTransparentIcon className="size-4 shrink-0" />
                  <span>{tr('定位参数')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightPanelTab === 'face'}
                  onClick={() => setRightPanelTab('face')}
                  className={`inline-flex min-h-[40px] cursor-pointer items-center justify-center gap-1.5 rounded-xl text-[13.5px] font-bold transition-colors ${
                    rightPanelTab === 'face'
                      ? 'xjb-accent-pill xjb-accent-fg'
                      : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                  }`}
                >
                  <EyeIcon className="size-4 shrink-0" />
                  <span>{tr('眼追面捕')}</span>
                </button>
              </div>

              {rightPanelTab === 'calib' && profileBlocked ? (
                <HeadsetProfiles live={state} vr inline toast={showNotice} />
              ) : rightPanelTab === 'calib' ? (
                <>
              {/* Card 1: Neon Aurora Spatial Calibration Control Panel */}
              <section className="glass-card flex shrink-0 flex-col gap-2 rounded-2xl p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-base font-bold text-white">{tr('空间校准')}</span>
                    <span className="rounded bg-amber-400/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-300 ring-1 ring-inset ring-amber-300/30">
                      BETA
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={spaceEnabled}
                    aria-label={tr('内置空间校准开关')}
                    disabled={isCalibLocked}
                    onClick={() => void handleToggleMasterEnabled()}
                    className={`inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-all disabled:pointer-events-none disabled:opacity-45 ${
                      spaceEnabled
                        ? 'bg-[var(--xjb-accent)] shadow-[0_0_12px_-2px_rgba(var(--xjb-accent-rgb),0.7)]'
                        : 'bg-zinc-700'
                    }`}
                  >
                    <span
                      className={`size-5 rounded-full bg-white transition-transform ${
                        spaceEnabled ? 'translate-x-5' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>

                {/* HMD-Brand Accented Segmented Mode Switcher (Enlarged for VR) */}
                <div
                  role="tablist"
                  aria-label={tr('校准模式')}
                  className="glass-well grid grid-cols-2 gap-1.5 rounded-xl p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={spaceEnabled && isContinuousOn}
                    disabled={isCalibLocked}
                    onClick={() => void handleSetContinuousMode(true)}
                    className={`min-h-[38px] cursor-pointer rounded-lg text-[14px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                      spaceEnabled && isContinuousOn
                        ? 'xjb-accent-pill xjb-accent-fg'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    {tr('连续校准')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={spaceEnabled && !isContinuousOn}
                    disabled={isCalibLocked}
                    onClick={() => void handleSetContinuousMode(false)}
                    className={`min-h-[38px] cursor-pointer rounded-lg text-[14px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                      spaceEnabled && !isContinuousOn
                        ? 'xjb-accent-pill xjb-accent-fg'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    {tr('单次校准')}
                  </button>
                </div>

                {/* Enlarged Primary VR Calibration CTA */}
                {!spaceEnabled ? (
                  <button
                    type="button"
                    onClick={() => void handleToggleMasterEnabled()}
                    className="xjb-btn-primary inline-flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl px-5 text-[15px] font-bold tracking-wide"
                  >
                    <PlayIcon className="size-5 shrink-0" />
                    <span>{tr('开启内置校准')}</span>
                  </button>
                ) : isCalibActiveState && calibMinimized ? (
                  <button
                    type="button"
                    onClick={() => setCalibMinimized(false)}
                    className="xjb-btn-primary inline-flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl px-5 text-[15px] font-bold tracking-wide"
                  >
                    <ArrowPathIcon className="size-5 shrink-0 animate-spin" />
                    <span>
                      {tr('展开校准进度 (')}{sc?.samplesCollected ?? 0}/{sc?.samplesTarget ?? 0})
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!telemetryConnected}
                    onClick={() => void handleRecalibrate()}
                    className={`inline-flex min-h-[46px] w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl px-5 text-[15px] font-bold tracking-wide transition-colors disabled:pointer-events-none disabled:opacity-35 ${
                      isSampling || vrPrepCountdown > 0
                        ? 'bg-rose-600 text-white shadow-[0_6px_22px_-4px_rgba(225,29,72,0.65)] hover:bg-rose-500'
                        : 'xjb-btn-primary shadow-[0_6px_24px_-4px_rgba(var(--xjb-accent-rgb),0.55)]'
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
                      {tr(vrPrepCountdown > 0
                        ? `取消倒计时 (${vrPrepCountdown}s)`
                        : isSampling
                          ? '取消校准'
                          : isContinuousOn
                            ? '重新测量偏移'
                            : sc?.active
                              ? '重新单次校准'
                              : '开始单次校准')}
                    </span>
                  </button>
                )}

                {/* Active Cue / Error Banner (Only during learning, sampling, countdown or error) */}
                {spaceEnabled &&
                  ((isContinuousOn && sc?.state === 'learning_mount') ||
                    (!isContinuousOn &&
                      ((sc?.state === 'error' && sc.lastError) ||
                        vrPrepCountdown > 0 ||
                        isSampling))) && (
                    <div
                      className={`line-clamp-2 rounded-xl px-3 py-1.5 text-xs font-medium leading-snug ring-1 ring-inset ${
                        sc?.state === 'error' && sc.lastError
                          ? 'bg-rose-500/12 text-rose-200 ring-rose-400/35'
                          : vrPrepCountdown > 0 || sc?.needsMultiAxisHint
                            ? 'bg-amber-500/12 text-amber-200 ring-amber-400/35'
                            : 'bg-sky-500/12 text-sky-100 ring-sky-400/30'
                      }`}
                    >
                      {tr(isContinuousOn
                        ? sc?.qualityHint || '缓慢左右转头、抬头低头与左右歪头以完成支架学习'
                        : sc?.state === 'error' && sc.lastError
                          ? sc.lastError
                          : vrPrepCountdown > 0
                            ? `倒计时 ${vrPrepCountdown}s：固定好设备，准备向不同方向缓慢转动`
                            : sc?.qualityHint ||
                              (isStaticRefHmd
                                ? '紧贴头显，缓慢做左右转头、抬头低头与左右歪头'
                                : '握紧手柄和追踪器，在胸前向不同方向缓慢翻转手腕'))}
                    </div>
                  )}
              </section>

              {/* Card 2: Mode-Specific Calibration Options & Manual Fine-Tuning */}
              <section className="glass-card flex min-h-0 flex-1 flex-col gap-2 overflow-hidden rounded-2xl p-3">
                {/* Sub-panel Switcher: Mode Options vs Manual Fine-Tuning */}
                <div
                  role="tablist"
                  aria-label={tr('校准参数视图')}
                  className="glass-well grid shrink-0 grid-cols-2 gap-1 rounded-xl p-1"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={calibPanelTab === 'options'}
                    onClick={() => setCalibPanelTab('options')}
                    className={`min-h-[32px] cursor-pointer rounded-lg text-[13px] font-bold transition-colors ${
                      calibPanelTab === 'options'
                        ? 'bg-white/[0.11] text-white shadow-xs ring-1 ring-inset ring-white/[0.12]'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    {tr(isContinuousOn ? '连续校准选项' : '单次校准选项')}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={calibPanelTab === 'manual'}
                    onClick={() => setCalibPanelTab('manual')}
                    className={`inline-flex min-h-[32px] cursor-pointer items-center justify-center gap-1.5 rounded-lg text-[13px] font-bold transition-colors ${
                      calibPanelTab === 'manual'
                        ? 'bg-white/[0.11] text-white shadow-xs ring-1 ring-inset ring-white/[0.12]'
                        : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                    }`}
                  >
                    <AdjustmentsHorizontalIcon className="size-3.5 shrink-0" />
                    <span>{tr('手动微调')}</span>
                    {hasManualOffset && (
                      <span className="size-1.5 shrink-0 rounded-full bg-amber-400" />
                    )}
                  </button>
                </div>

                {calibPanelTab === 'options' ? (
                  <div className="flex min-h-0 flex-1 flex-col gap-2.5">
                    {isContinuousOn ? (
                      <>
                        {/* Continuous Mode Option 1: Head Tracker Selector */}
                        {(() => {
                          const idx = Math.max(
                            0,
                            lhDeviceOptions.findIndex((o) => o.value === effectiveContTrackerSerial),
                          );
                          const current = lhDeviceOptions[idx];
                          const canCycle = spaceEnabled && !isCalibLocked && lhDeviceOptions.length > 1;
                          const stepDevice = (dir: -1 | 1) => {
                            if (!canCycle) return;
                            const nextIdx = (idx + dir + lhDeviceOptions.length) % lhDeviceOptions.length;
                            void handleSelectContTracker(lhDeviceOptions[nextIdx].value);
                          };
                          return (
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between gap-2 px-0.5">
                                <span className="text-xs font-semibold text-zinc-300">{tr('头顶追踪器')}</span>
                                <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                                  {tr(lhDeviceOptions.length > 0
                                    ? `${idx + 1} / ${lhDeviceOptions.length}`
                                    : '未检测到')}
                                </span>
                              </div>
                              <div className="glass-well flex items-center gap-1.5 rounded-xl p-1">
                                <button
                                  type="button"
                                  aria-label={tr('上一个头顶追踪器')}
                                  disabled={!canCycle}
                                  onClick={() => stepDevice(-1)}
                                  className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 transition-colors hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                                >
                                  <ChevronLeftIcon className="size-5" />
                                </button>
                                <div className="min-w-0 flex-1 px-1 text-center">
                                  <div className="truncate text-[13px] font-bold text-white">
                                    {tr(current?.title || '暂无可用追踪器')}
                                  </div>
                                  <div className="truncate font-mono text-[10.5px] text-zinc-400">
                                    {tr(current?.subtitle || '请连接基站追踪器')}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  aria-label={tr('下一个头顶追踪器')}
                                  disabled={!canCycle}
                                  onClick={() => stepDevice(1)}
                                  className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 transition-colors hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                                >
                                  <ChevronRightIcon className="size-5" />
                                </button>
                              </div>
                            </div>
                          );
                        })()}

                        {/* Continuous Mode Option 2: Hide Head Tracker */}
                        <button
                          type="button"
                          role="switch"
                          aria-checked={hideHeadTracker}
                          disabled={!spaceEnabled}
                          onClick={() => void handleToggleHideHeadTracker()}
                          className="glass-well flex min-h-[42px] w-full cursor-pointer items-center justify-between rounded-xl px-3.5 text-left transition-colors hover:border-white/20 disabled:pointer-events-none disabled:opacity-45"
                        >
                          <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-zinc-200">
                            <EyeSlashIcon className="size-4 shrink-0 text-[var(--xjb-accent)]" />
                            <span>{tr('游戏中隐藏头追')}</span>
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

                        {/* Continuous Mode Option 3: Prep Countdown */}
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center justify-between gap-2 px-0.5">
                            <span className="text-xs font-semibold text-zinc-300">{tr('准备倒计时')}</span>
                          </div>
                          <div className="glass-well grid grid-cols-3 gap-1 rounded-xl p-1">
                            {COUNTDOWN_ITEMS.map((item) => {
                              const active = countdownSec === item.value;
                              return (
                                <button
                                  key={item.value}
                                  type="button"
                                  disabled={!spaceEnabled || isCalibLocked}
                                  onClick={() => handleChangeCountdown(item.value)}
                                  className={`min-h-[36px] cursor-pointer rounded-lg text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                                    active
                                      ? 'xjb-accent-pill xjb-accent-fg'
                                      : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                                  }`}
                                >
                                  {tr(item.label)}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* Continuous Live Mount & Room Readout */}
                        <div className="grid grid-cols-2 gap-2">
                          <div className="glass-well min-w-0 rounded-xl px-3 py-2">
                            <div className="text-[11px] font-medium text-zinc-400">{tr('支架偏移')}</div>
                            <div className="mt-0.5 truncate font-mono text-[13px] font-bold tabular-nums text-zinc-100">
                              {tr(!spaceEnabled
                                ? '已停用'
                                : sc?.mountLearned
                                  ? sc.liveOffsetMm !== null &&
                                    sc.liveOffsetMm !== undefined &&
                                    Number.isFinite(sc.liveOffsetMm)
                                    ? `已锁定 · ${sc.liveOffsetMm.toFixed(1)}mm`
                                    : '已锁定'
                                  : sc?.state === 'learning_mount'
                                    ? '学习中...'
                                    : '待学习')}
                            </div>
                          </div>
                          <div className="glass-well min-w-0 rounded-xl px-3 py-2">
                            <div className="text-[11px] font-medium text-zinc-400">{tr('房间 ID')}</div>
                            <div
                              className="mt-0.5 truncate font-mono text-[13px] font-bold text-zinc-100"
                              title={sc?.roomId || state?.room?.id || '--'}
                            >
                              {sc?.roomId || state?.room?.id || '--'}
                            </div>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        {/* Static Mode Option 1: Reference Device */}
                        {(() => {
                          const currentRef = staticRefOptions.find(
                            (o) => o.value === effectiveStaticRefSerial,
                          );
                          const refIdx = Math.max(
                            0,
                            staticRefOptions.findIndex((o) => o.value === effectiveStaticRefSerial),
                          );
                          return (
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between gap-2 px-0.5">
                                <span className="shrink-0 text-xs font-semibold text-zinc-300">
                                  {tr('参考设备')}
                                </span>
                                <span className="truncate font-mono text-[11px] text-zinc-400">
                                  {tr(currentRef?.detail || staticRefLabel)}
                                </span>
                              </div>
                              {staticRefOptions.length <= 3 ? (
                                <div
                                  className={`glass-well grid gap-1 rounded-xl p-1 ${
                                    staticRefOptions.length === 1
                                      ? 'grid-cols-1'
                                      : staticRefOptions.length === 2
                                        ? 'grid-cols-2'
                                        : 'grid-cols-3'
                                  }`}
                                >
                                  {staticRefOptions.map((opt) => {
                                    const active = opt.value === effectiveStaticRefSerial;
                                    return (
                                      <button
                                        key={opt.value}
                                        type="button"
                                        disabled={!spaceEnabled || isCalibLocked}
                                        onClick={() => void handleSelectStaticRef(opt.value)}
                                        className={`min-h-[36px] cursor-pointer truncate rounded-lg px-2 text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                                          active
                                            ? 'xjb-accent-pill xjb-accent-fg'
                                            : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                                        }`}
                                      >
                                        {tr(opt.shortLabel)}
                                      </button>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div className="glass-well flex items-center gap-1.5 rounded-xl p-1">
                                  <button
                                    type="button"
                                    aria-label={tr('上一个参考设备')}
                                    disabled={!spaceEnabled || isCalibLocked}
                                    onClick={() => {
                                      const next =
                                        (refIdx - 1 + staticRefOptions.length) %
                                        staticRefOptions.length;
                                      void handleSelectStaticRef(staticRefOptions[next].value);
                                    }}
                                    className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                                  >
                                    <ChevronLeftIcon className="size-4" />
                                  </button>
                                  <div className="min-w-0 flex-1 truncate text-center text-xs font-bold text-white">
                                    {tr(currentRef?.shortLabel || staticRefLabel)}
                                  </div>
                                  <button
                                    type="button"
                                    aria-label={tr('下一个参考设备')}
                                    disabled={!spaceEnabled || isCalibLocked}
                                    onClick={() => {
                                      const next = (refIdx + 1) % staticRefOptions.length;
                                      void handleSelectStaticRef(staticRefOptions[next].value);
                                    }}
                                    className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                                  >
                                    <ChevronRightIcon className="size-4" />
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {/* Static Mode Option 2: Target Device */}
                        {(() => {
                          const idx = Math.max(
                            0,
                            lhDeviceOptions.findIndex((o) => o.value === effectiveStaticTargetSerial),
                          );
                          const current = lhDeviceOptions[idx];
                          const canCycle = spaceEnabled && !isCalibLocked && lhDeviceOptions.length > 1;
                          const stepTarget = (dir: -1 | 1) => {
                            if (!canCycle) return;
                            const nextIdx = (idx + dir + lhDeviceOptions.length) % lhDeviceOptions.length;
                            void handleSelectStaticTarget(lhDeviceOptions[nextIdx].value);
                          };
                          return (
                            <div className="flex flex-col gap-1">
                              <div className="flex items-center justify-between gap-2 px-0.5">
                                <span className="text-xs font-semibold text-zinc-300">{tr('目标设备')}</span>
                                <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                                  {tr(lhDeviceOptions.length > 0
                                    ? `${idx + 1} / ${lhDeviceOptions.length}`
                                    : '未检测到')}
                                </span>
                              </div>
                              <div className="glass-well flex items-center gap-1.5 rounded-xl p-1">
                                <button
                                  type="button"
                                  aria-label={tr('上一个目标设备')}
                                  disabled={!canCycle}
                                  onClick={() => stepTarget(-1)}
                                  className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 transition-colors hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                                >
                                  <ChevronLeftIcon className="size-4" />
                                </button>
                                <div className="min-w-0 flex-1 px-1 text-center">
                                  <div className="truncate text-[13px] font-bold text-white">
                                    {tr(current?.title || staticTargetLabel)}
                                  </div>
                                  <div className="truncate font-mono text-[10.5px] text-zinc-400">
                                    {tr(current?.subtitle || '请连接基站追踪器或手柄')}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  aria-label={tr('下一个目标设备')}
                                  disabled={!canCycle}
                                  onClick={() => stepTarget(1)}
                                  className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 transition-colors hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                                >
                                  <ChevronRightIcon className="size-4" />
                                </button>
                              </div>
                            </div>
                          );
                        })()}

                        {/* Static Mode Option 3: Sampling Speed */}
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center justify-between gap-2 px-0.5">
                            <span className="text-xs font-semibold text-zinc-300">{tr('采样档位')}</span>
                            <span className="font-mono text-[11px] text-zinc-400">
                              {tr(SPEED_ITEMS.find((s) => s.value === effectiveSpeed)?.hint || '约 8~12 秒')}
                            </span>
                          </div>
                          <div className="glass-well grid grid-cols-3 gap-1 rounded-xl p-1">
                            {SPEED_ITEMS.map((item) => {
                              const active = effectiveSpeed === item.value;
                              return (
                                <button
                                  key={item.value}
                                  type="button"
                                  disabled={!spaceEnabled || isCalibLocked}
                                  onClick={() => void handleChangeSpeed(item.value)}
                                  className={`min-h-[36px] cursor-pointer rounded-lg text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                                    active
                                      ? 'xjb-accent-pill xjb-accent-fg'
                                      : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                                  }`}
                                >
                                  {tr(item.label)}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {/* Static Mode Option 4: Prep Countdown */}
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center justify-between gap-2 px-0.5">
                            <span className="text-xs font-semibold text-zinc-300">{tr('准备倒计时')}</span>
                          </div>
                          <div className="glass-well grid grid-cols-3 gap-1 rounded-xl p-1">
                            {COUNTDOWN_ITEMS.map((item) => {
                              const active = countdownSec === item.value;
                              return (
                                <button
                                  key={item.value}
                                  type="button"
                                  disabled={!spaceEnabled || isCalibLocked}
                                  onClick={() => handleChangeCountdown(item.value)}
                                  className={`min-h-[36px] cursor-pointer rounded-lg text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                                    active
                                      ? 'xjb-accent-pill xjb-accent-fg'
                                      : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                                  }`}
                                >
                                  {tr(item.label)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </>
                    )}

                    {/* Shared Calibration Preferences Footer */}
                    <div className="mt-auto grid grid-cols-2 gap-2 border-t border-white/[0.08] pt-2.5">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoApply}
                        disabled={!spaceEnabled || isCalibLocked}
                        onClick={() => void handleToggleAutoApply()}
                        className="glass-well flex min-h-[40px] cursor-pointer items-center justify-between gap-1.5 rounded-xl px-2.5 text-left transition-colors hover:border-white/20 disabled:pointer-events-none disabled:opacity-45"
                      >
                        <span className="truncate text-xs font-semibold text-zinc-200">
                          {tr('自动应用')}
                        </span>
                        <span
                          aria-hidden="true"
                          className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-all ${
                            autoApply
                              ? 'bg-[var(--xjb-accent)] shadow-[0_0_10px_-2px_rgba(var(--xjb-accent-rgb),0.7)]'
                              : 'bg-zinc-700'
                          }`}
                        >
                          <span
                            className={`size-4 rounded-full bg-white transition-transform ${
                              autoApply ? 'translate-x-4' : 'translate-x-0'
                            }`}
                          />
                        </span>
                      </button>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={soundEnabled}
                        disabled={!spaceEnabled}
                        onClick={handleToggleSound}
                        className="glass-well flex min-h-[40px] cursor-pointer items-center justify-between gap-1.5 rounded-xl px-2.5 text-left transition-colors hover:border-white/20 disabled:pointer-events-none disabled:opacity-45"
                      >
                        <span className="truncate text-xs font-semibold text-zinc-200">
                          {tr('校准提示音')}
                        </span>
                        <span
                          aria-hidden="true"
                          className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-all ${
                            soundEnabled
                              ? 'bg-[var(--xjb-accent)] shadow-[0_0_10px_-2px_rgba(var(--xjb-accent-rgb),0.7)]'
                              : 'bg-zinc-700'
                          }`}
                        >
                          <span
                            className={`size-4 rounded-full bg-white transition-transform ${
                              soundEnabled ? 'translate-x-4' : 'translate-x-0'
                            }`}
                          />
                        </span>
                      </button>
                    </div>
                  </div>
                ) : (
                  /* Tab 2: VR-Friendly Manual Spatial Fine-Tuning Steppers */
                  <div className="flex min-h-0 flex-1 flex-col gap-1.5">
                    <div className="flex shrink-0 items-center justify-between gap-2">
                      <div className="glass-well inline-flex items-center gap-1 rounded-lg p-0.5">
                        <button
                          type="button"
                          onClick={() => setManualCoarseStep(false)}
                          className={`min-h-[28px] cursor-pointer rounded-md px-2.5 text-[11px] font-bold transition-colors ${
                            !manualCoarseStep
                              ? 'xjb-accent-pill xjb-accent-fg'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {tr('精细步进')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setManualCoarseStep(true)}
                          className={`min-h-[28px] cursor-pointer rounded-md px-2.5 text-[11px] font-bold transition-colors ${
                            manualCoarseStep
                              ? 'xjb-accent-pill xjb-accent-fg'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {tr('快速步进')}
                        </button>
                      </div>

                      <button
                        type="button"
                        disabled={!telemetryConnected || !spaceEnabled}
                        onClick={() => void handleResetManual()}
                        className="glass-well inline-flex min-h-[30px] cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-bold text-zinc-200 transition-colors hover:bg-white/[0.08] disabled:pointer-events-none disabled:opacity-40"
                      >
                        <ArrowPathIcon className="size-3.5 text-zinc-400" />
                        <span>{tr('重置微调')}</span>
                      </button>
                    </div>

                    <div className="flex min-h-0 flex-1 flex-col justify-between gap-1.5">
                      {SPACE_CALIB_MANUAL_AXES.map((axis) => {
                        const step = manualCoarseStep ? axis.coarseStep : axis.fineStep;
                        const val = manualDraft[axis.key];
                        const changed = Math.abs(val - axis.base) > 0.01;
                        const formatted =
                          axis.key === 'scalePct'
                            ? `${val.toFixed(1)}%`
                            : `${val > 0 ? '+' : ''}${val.toFixed(1)}${axis.unit}`;
                        return (
                          <div
                            key={axis.key}
                            className="glass-well flex h-[36px] items-center gap-2 rounded-xl px-2.5"
                          >
                            <span className="w-[70px] shrink-0 text-xs font-semibold text-zinc-300">
                              {tr(axis.label)}
                            </span>
                            <button
                              type="button"
                              aria-label={msg('减小 {0}', tr(axis.label))}
                              disabled={!telemetryConnected || !spaceEnabled || val <= axis.min}
                              onClick={() =>
                                void handleNudgeManual(
                                  axis.key,
                                  -step,
                                  axis.min,
                                  axis.max,
                                  axis.precision,
                                )
                              }
                              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.06] font-mono text-base font-bold text-zinc-100 transition-colors hover:bg-white/[0.13] disabled:pointer-events-none disabled:opacity-30"
                            >
                              −
                            </button>
                            <span
                              className={`min-w-0 flex-1 text-center font-mono text-[13px] font-bold tabular-nums ${
                                changed ? 'text-amber-300' : 'text-zinc-200'
                              }`}
                            >
                              {tr(formatted)}
                            </span>
                            <button
                              type="button"
                              aria-label={msg('增大 {0}', tr(axis.label))}
                              disabled={!telemetryConnected || !spaceEnabled || val >= axis.max}
                              onClick={() =>
                                void handleNudgeManual(
                                  axis.key,
                                  step,
                                  axis.min,
                                  axis.max,
                                  axis.precision,
                                )
                              }
                              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.06] font-mono text-base font-bold text-zinc-100 transition-colors hover:bg-white/[0.13] disabled:pointer-events-none disabled:opacity-30"
                            >
                              +
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>
                </>
              ) : rightPanelTab === 'tracking' ? (
                /* Independent Top-Level Tab 2: Dedicated Driver Tracking Parameters Card */
                <section className="glass-card flex shrink-0 flex-col gap-3 rounded-2xl p-3.5">
                  <div className="flex shrink-0 items-center justify-between gap-2">
                    <span className="text-base font-bold text-white">{tr('追踪设置')}</span>
                    <div className="glass-well inline-flex items-center gap-1 rounded-xl p-1">
                      <button
                        type="button"
                        disabled={!canEditVrTracking || isVrTargetOutputExempt}
                        onClick={() => void handleApplyTrackingPreset('pureStock')}
                        className={`min-h-[30px] cursor-pointer rounded-lg px-2.5 text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                          vrIsPureStock
                            ? 'xjb-accent-pill xjb-accent-fg'
                            : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                        }`}
                      >
                        {tr(TRACKING_PRESETS.pureStock.label)}
                      </button>
                      <button
                        type="button"
                        disabled={!canEditVrTracking || isVrTargetOutputExempt}
                        onClick={() => void handleApplyTrackingPreset('balanced')}
                        className={`min-h-[30px] cursor-pointer rounded-lg px-2.5 text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                          vrIsBalanced
                            ? 'xjb-accent-pill xjb-accent-fg'
                            : 'text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200'
                        }`}
                      >
                        {tr(TRACKING_PRESETS.balanced.label)}
                      </button>
                    </div>
                  </div>

                  {(() => {
                    const idx = Math.max(
                      0,
                      vrTuningTargets.findIndex((o) => o.value === effectiveVrTuningTarget),
                    );
                    const currentTarget = vrTuningTargets[idx] ?? vrTuningTargets[0];
                    const canCycle = canEditVrTracking && vrTuningTargets.length > 1;
                    const stepTuningTarget = (dir: -1 | 1) => {
                      if (!canCycle) return;
                      const nextIdx =
                        (idx + dir + vrTuningTargets.length) % vrTuningTargets.length;
                      setVrTuningTarget(vrTuningTargets[nextIdx].value);
                    };
                    return (
                      <div className="flex flex-col gap-1.5">
                        <div className="flex min-h-[26px] items-center justify-between gap-2 px-0.5">
                          <span className="text-xs font-semibold text-zinc-300">{tr('调参对象')}</span>
                          <div className="flex items-center gap-1.5">
                            {effectiveVrTuningTarget === 'global' ? (
                              vrCustomTuningCount > 0 && (
                                <HBadge
                                  tone="sky"
                                  className="px-2 py-0.5 text-[10.5px] font-bold"
                                >
                                  {vrCustomTuningCount} {tr('台独立')}
                                </HBadge>
                              )
                            ) : resolvedVrTuning.isCustom ? (
                              <button
                                type="button"
                                disabled={!canEditVrTracking}
                                onClick={() => void handleResetVrDeviceTuning()}
                                className="inline-flex min-h-[26px] cursor-pointer items-center gap-1 rounded-lg bg-sky-400/15 px-2.5 text-[11px] font-bold text-sky-200 ring-1 ring-inset ring-sky-400/30 transition-colors hover:bg-sky-400/25 disabled:pointer-events-none disabled:opacity-40"
                              >
                                <ArrowUturnLeftIcon className="size-3" />
                                {tr('恢复全局')}
                              </button>
                            ) : (
                              <span className="text-[11px] text-zinc-400">{tr('跟随全局')}</span>
                            )}
                            <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                              {tr(`${idx + 1} / ${vrTuningTargets.length}`)}
                            </span>
                          </div>
                        </div>
                        <div className="glass-well flex items-center gap-1.5 rounded-xl p-1">
                          <button
                            type="button"
                            aria-label={tr('上一个调参对象')}
                            disabled={!canCycle}
                            onClick={() => stepTuningTarget(-1)}
                            className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 transition-colors hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                          >
                            <ChevronLeftIcon className="size-4" />
                          </button>
                          <div className="min-w-0 flex-1 px-1 text-center">
                            <div className="truncate text-[13px] font-bold text-white">
                              {tr(currentTarget?.title || '全局默认')}
                            </div>
                            {currentTarget?.subtitle && (
                              <div className="truncate font-mono text-[10.5px] text-zinc-400">
                                {tr(currentTarget.subtitle)}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            aria-label={tr('下一个调参对象')}
                            disabled={!canCycle}
                            onClick={() => stepTuningTarget(1)}
                            className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-white/[0.05] text-zinc-200 transition-colors hover:bg-white/[0.11] disabled:pointer-events-none disabled:opacity-30"
                          >
                            <ChevronRightIcon className="size-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })()}

                  {isVrTargetOutputExempt && (
                    <p className="text-xs text-zinc-300">{tr(TRACKING_EXEMPT_NOTICE)}</p>
                  )}
                  {telemetryConnected && !driverSupportsIndependentSliders && (
                    <p className="text-[11px] text-amber-300">{tr('请更新驱动并重启 SteamVR 后使用独立滑条。')}</p>
                  )}

                  <div className="flex shrink-0 flex-col gap-2.5">
                    {TRACKING_DIMENSIONS.map((spec) => {
                      const fixed = isVrTargetOutputExempt ? exemptTrackingValue(spec.key) : undefined;
                      const val = fixed ?? getTrackingLevel(spec.key);
                      return (
                        <div key={spec.key}>
                        <VrParamSliderRow
                          label={spec.label}
                          value={val}
                          min={0}
                          max={100}
                          step={5}
                          unit="%"
                          disabled={!canEditVrTracking || fixed !== undefined}
                          onDragStateChange={handleSliderDragStateChange}
                          onChange={(nextVal) =>
                            setTrackingDraft((prev) => ({ ...prev, [spec.key]: nextVal }))
                          }
                          onCommit={(nextVal) => void handleCommitTrackingSlider(spec.key, nextVal)}
                          onStep={(delta) =>
                            void handleCommitTrackingSlider(spec.key, clamp(val + delta, 0, 100))
                          }
                        />
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : (
                /* Independent Top-Level Tab 3: Eye & Face Tracking (Shared 1:1 with Desktop FaceView) */
                <>
                  <section className="glass-card flex shrink-0 flex-col gap-1.5 rounded-2xl p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="text-base font-bold text-white">{tr('眼追面捕')}</span>
                        <span className="shrink-0 rounded bg-amber-400/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-300 ring-1 ring-inset ring-amber-300/30">
                          BETA
                        </span>
                        {activeFaceConfig.enabled && (
                          activeFaceConfig.paused ? (
                            <HBadge tone="amber" dot className="px-2 py-0.5 text-[11px] font-bold">
                              {tr('已暂停')}
                            </HBadge>
                          ) : liveFt?.offHeadMuted ? (
                            <HBadge tone="amber" dot className="px-2 py-0.5 text-[11px] font-bold">
                              {tr('摘头显闭眼')}
                            </HBadge>
                          ) : liveFt && liveFt.activeSource && liveFt.activeSource !== 'none' ? (
                            <span className="xjb-val-pill rounded-md px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums">
                              {Math.round(liveFt.oscOutHz || 0)} Hz
                            </span>
                          ) : (
                            <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-zinc-400">
                              {tr('待机监听')}
                            </span>
                          )
                        )}
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={activeFaceConfig.enabled}
                        aria-label={tr('启用内置眼追面捕引擎')}
                        onClick={() =>
                          updateVrFaceConfig(
                            { enabled: !activeFaceConfig.enabled },
                            !activeFaceConfig.enabled ? '已启用眼追面捕引擎' : '已关闭眼追面捕引擎',
                          )
                        }
                        className={`inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-all ${
                          activeFaceConfig.enabled
                            ? 'bg-[var(--xjb-accent)] shadow-[0_0_12px_-2px_rgba(var(--xjb-accent-rgb),0.7)]'
                            : 'bg-zinc-700'
                        }`}
                      >
                        <span
                          className={`size-5 rounded-full bg-white transition-transform ${
                            activeFaceConfig.enabled ? 'translate-x-5' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={!activeFaceConfig.enabled}
                        onClick={() =>
                          void dispatchVrFaceUpdate(
                            { action: 'set_paused', paused: !activeFaceConfig.paused },
                            !activeFaceConfig.paused ? '已暂停表情输出' : '已恢复表情输出',
                          )
                        }
                        className={`inline-flex min-h-[32px] cursor-pointer items-center justify-center gap-1.5 rounded-xl text-xs font-bold transition-colors disabled:pointer-events-none disabled:opacity-40 ${
                          activeFaceConfig.paused
                            ? 'bg-amber-500/20 text-amber-200 ring-1 ring-inset ring-amber-400/40 hover:bg-amber-500/30'
                            : 'glass-well text-zinc-100 hover:bg-white/[0.08]'
                        }`}
                      >
                        {activeFaceConfig.paused ? (
                          <>
                            <PlayIcon className="size-3.5 shrink-0" />
                            <span>{tr('恢复输出')}</span>
                          </>
                        ) : (
                          <>
                            <PauseIcon className="size-3.5 shrink-0" />
                            <span>{tr('暂停输出')}</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={!telemetryConnected || !activeFaceConfig.enabled}
                        onClick={() =>
                          void dispatchVrFaceUpdate(
                            { action: 'reload_avatar' },
                            '已重扫当前模型参数',
                          )
                        }
                        className="glass-well inline-flex min-h-[32px] cursor-pointer items-center justify-center gap-1.5 rounded-xl text-xs font-bold text-zinc-100 transition-colors hover:bg-white/[0.08] disabled:pointer-events-none disabled:opacity-40"
                      >
                        <ArrowPathIcon className="size-3.5 shrink-0 text-[var(--xjb-accent)]" />
                        <span>{tr('重扫模型')}</span>
                      </button>
                    </div>

                    <div className="glass-well flex items-center justify-between gap-2 rounded-xl px-2.5 py-1">
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="truncate text-xs font-bold text-zinc-100">
                          {tr(liveFt?.avatarName || '未检测到模型')}
                        </span>
                        {liveFt && liveFt.totalAvatarParams > 0 && (
                          <span className="shrink-0 rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-zinc-300">
                            {liveFt.matchedParams}/{liveFt.totalAvatarParams}
                          </span>
                        )}
                      </div>
                      <div className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-black/25 p-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            clearFaceDraft();
                            setFaceTuningScope('global');
                          }}
                          className={`min-h-[24px] cursor-pointer rounded-md px-2 text-[11px] font-bold transition-colors ${
                            faceTuningScope === 'global'
                              ? 'xjb-accent-pill xjb-accent-fg'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {tr('全局')}
                        </button>
                        <button
                          type="button"
                          disabled={!currentFaceAvatarId || !activeFaceConfig.usePerAvatarConfig}
                          onClick={() => {
                            clearFaceDraft();
                            setFaceTuningScope('avatar');
                          }}
                          className={`inline-flex min-h-[24px] cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-bold transition-colors disabled:pointer-events-none disabled:opacity-35 ${
                            faceTuningScope === 'avatar'
                              ? 'xjb-accent-pill xjb-accent-fg'
                              : 'text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          <span>{tr('当前模型')}</span>
                          {hasFaceAvatarOverride && (
                            <span className="size-1.5 shrink-0 rounded-full bg-amber-400" />
                          )}
                        </button>
                      </div>
                    </div>
                  </section>

                  <section className="glass-card flex shrink-0 flex-col gap-2 overflow-hidden rounded-2xl p-2.5">
                    <div
                      role="tablist"
                      aria-label={tr('眼追面捕参数视图')}
                      className="glass-well grid shrink-0 grid-cols-3 gap-1 rounded-xl p-1"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={faceSubTab === 'switches'}
                        onClick={() => setFaceSubTab('switches')}
                        className={`min-h-[30px] cursor-pointer rounded-lg text-[12.5px] font-bold transition-colors ${
                          faceSubTab === 'switches'
                            ? 'bg-white/[0.11] text-white shadow-xs ring-1 ring-inset ring-white/[0.12]'
                            : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                        }`}
                      >
                        {tr('通道开关')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={faceSubTab === 'tuning'}
                        onClick={() => setFaceSubTab('tuning')}
                        className={`min-h-[30px] cursor-pointer rounded-lg text-[12.5px] font-bold transition-colors ${
                          faceSubTab === 'tuning'
                            ? 'bg-white/[0.11] text-white shadow-xs ring-1 ring-inset ring-white/[0.12]'
                            : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                        }`}
                      >
                        {tr('灵敏微调')}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={faceSubTab === 'ranges'}
                        onClick={() => setFaceSubTab('ranges')}
                        className={`inline-flex min-h-[30px] cursor-pointer items-center justify-center gap-1 rounded-lg text-[12.5px] font-bold transition-colors ${
                          faceSubTab === 'ranges'
                            ? 'bg-white/[0.11] text-white shadow-xs ring-1 ring-inset ring-white/[0.12]'
                            : 'text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200'
                        }`}
                      >
                        <span>{tr('范围调整')}</span>
                        {totalCustomRangeCount > 0 && (
                          <span className="size-1.5 shrink-0 rounded-full bg-[var(--xjb-accent)]" />
                        )}
                      </button>
                    </div>

                    {faceSubTab === 'switches' ? (
                      <div className="flex flex-col gap-3 pt-0.5">
                        {/* 1. Core Strategy Switches (Shared 1:1 with Desktop 01 · 驱动级开关与输出策略) */}
                        <div className="grid shrink-0 grid-cols-2 gap-1.5">
                          {(
                            [
                              { key: 'eyeEnabled', label: '眼球追踪' },
                              { key: 'faceEnabled', label: '面部表情' },
                              { key: 'autoCloseOnOffHead', label: '摘头显闭眼' },
                              { key: 'sendVrcNativeEye', label: '原生眼追' },
                              { key: 'binaryEncoding', label: '二进制编码' },
                              { key: 'usePerAvatarConfig', label: '按模型记住' },
                            ] as const
                          ).map((sw) => {
                            const checked = Boolean(activeFaceConfig[sw.key]);
                            return (
                              <button
                                key={sw.key}
                                type="button"
                                role="switch"
                                aria-checked={checked}
                                disabled={!activeFaceConfig.enabled}
                                onClick={() => updateVrFaceConfig({ [sw.key]: !checked })}
                                className="glass-well flex min-h-[36px] cursor-pointer items-center justify-between gap-1.5 rounded-xl px-2.5 text-left transition-colors hover:border-white/20 disabled:pointer-events-none disabled:opacity-45"
                              >
                                <span className="truncate text-xs font-semibold text-zinc-200">
                                  {tr(sw.label)}
                                </span>
                                <span
                                  aria-hidden="true"
                                  className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-all ${
                                    checked
                                      ? 'bg-[var(--xjb-accent)] shadow-[0_0_10px_-2px_rgba(var(--xjb-accent-rgb),0.7)]'
                                      : 'bg-zinc-700'
                                  }`}
                                >
                                  <span
                                    className={`size-4 rounded-full bg-white transition-transform ${
                                      checked ? 'translate-x-4' : 'translate-x-0'
                                    }`}
                                  />
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        {/* 3. 6 Anatomical Region Toggles (Shared 1:1 with Desktop 03 · 分区表情通道开关) */}
                        <div className="flex shrink-0 flex-col gap-1">
                          <div className="flex items-center justify-between gap-2 px-0.5">
                            <span className="text-xs font-semibold text-zinc-300">{tr('分区表情通道')}</span>
                            <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                              {enabledFaceRegions}{tr('/6 开启')}
                            </span>
                          </div>
                          <div className="grid grid-cols-3 gap-1.5">
                            {FACE_REGION_ITEMS.map((item) => {
                              const on = Boolean(resolvedFaceTuning[item.key]);
                              return (
                                <button
                                  key={item.key}
                                  type="button"
                                  disabled={!activeFaceConfig.enabled}
                                  onClick={() =>
                                    commitVrFaceTuning({
                                      [item.key]: !on,
                                    } as Partial<FaceTuningParams>)
                                  }
                                  className={`flex min-h-[34px] cursor-pointer items-center justify-center rounded-xl px-2 text-xs transition-all disabled:pointer-events-none disabled:opacity-45 ${
                                    on
                                      ? 'xjb-accent-chip font-bold'
                                      : 'bg-white/[0.03] text-zinc-500 line-through ring-1 ring-inset ring-white/[0.07]'
                                  }`}
                                >
                                  <span className="truncate">{tr(item.label)}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    ) : faceSubTab === 'tuning' ? (
                      /* Sub-tab 2: Mirror-Side High-Frequency Sensitivity & 1€ Smoothing Sliders */
                      <div className="flex flex-col gap-1.5">
                        <div className="flex shrink-0 items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-zinc-300">
                            {tr(faceTuningScope === 'avatar' && currentFaceAvatarId
                              ? hasFaceAvatarOverride
                                ? '当前模型 · 已定制'
                                : '当前模型配置'
                              : '全局默认配置')}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {faceTuningScope === 'avatar' && hasFaceAvatarOverride && (
                              <button
                                type="button"
                                disabled={!activeFaceConfig.enabled}
                                onClick={() => {
                                  clearFaceDraft();
                                  void dispatchVrFaceUpdate(
                                    {
                                      action: 'clear_avatar_override',
                                      avatarId: currentFaceAvatarId,
                                    },
                                    '已清除当前模型覆盖，回退全局默认',
                                  );
                                }}
                                className="glass-well min-h-[26px] cursor-pointer rounded-lg px-2 text-[11px] font-bold text-amber-200 transition-colors hover:bg-white/[0.08] disabled:pointer-events-none disabled:opacity-40"
                              >
                                {tr('清除覆盖')}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={!activeFaceConfig.enabled}
                              onClick={() => {
                                clearFaceDraft();
                                void dispatchVrFaceUpdate(
                                  {
                                    action: 'reset_tuning',
                                    scope:
                                      faceTuningScope === 'avatar' && currentFaceAvatarId
                                        ? 'avatar'
                                        : 'global',
                                    avatarId: currentFaceAvatarId,
                                  },
                                  '已恢复默认灵敏度参数',
                                );
                              }}
                              className="glass-well inline-flex min-h-[26px] cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-bold text-zinc-200 transition-colors hover:bg-white/[0.08] disabled:pointer-events-none disabled:opacity-40"
                            >
                              <ArrowPathIcon className="size-3 text-zinc-400" />
                              <span>{tr('恢复默认')}</span>
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-col gap-1.5 overflow-hidden">
                          {VR_QUICK_FACE_SLIDERS.map((spec) => {
                            const step = spec.vrStep ?? spec.step;
                            const displayVal = Math.round(resolvedFaceTuning[spec.key] * spec.scale);
                            return (
                              <VrParamSliderRow
                                key={spec.key}
                                label={spec.vrLabel ?? spec.label}
                                value={displayVal}
                                min={spec.min}
                                max={spec.max}
                                step={step}
                                unit={spec.unit}
                                signedPlus={spec.min < 0}
                                disabled={!activeFaceConfig.enabled}
                                onDragStateChange={handleSliderDragStateChange}
                                onChange={(nextVal) =>
                                  setDraftFaceTuning({
                                    ...resolvedFaceTuning,
                                    [spec.key]: nextVal / spec.scale,
                                  })
                                }
                                onCommit={(nextVal) =>
                                  commitVrFaceTuning({ [spec.key]: nextVal / spec.scale })
                                }
                                onStep={(delta) => {
                                  const nextVal = clamp(displayVal + delta, spec.min, spec.max);
                                  commitVrFaceTuning({ [spec.key]: nextVal / spec.scale });
                                }}
                              />
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      /* Sub-tab 3: Per-Shape Output Travel Clamp (Shared 1:1 with Desktop 04 · 各形态行程范围限幅) */
                      <div className="flex flex-col gap-1.5">
                        <div className="flex shrink-0 items-center justify-between gap-1.5">
                          <div
                            role="tablist"
                            aria-label={tr('表情范围分组')}
                            className="inline-flex items-center gap-1 rounded-lg bg-black/25 p-0.5"
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={faceRangeGroup === 'eye'}
                              onClick={() => setFaceRangeGroup('eye')}
                              className={`inline-flex min-h-[24px] cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs font-bold transition-colors ${
                                faceRangeGroup === 'eye'
                                  ? 'xjb-accent-pill xjb-accent-fg'
                                  : 'text-zinc-400 hover:text-zinc-200'
                              }`}
                            >
                              <span>{tr('眼部范围')}</span>
                              {eyeCustomRangeCount > 0 && (
                                <span className="rounded bg-white/15 px-1 font-mono text-[10px] leading-tight">
                                  {eyeCustomRangeCount}
                                </span>
                              )}
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={faceRangeGroup === 'face'}
                              onClick={() => setFaceRangeGroup('face')}
                              className={`inline-flex min-h-[24px] cursor-pointer items-center gap-1 rounded-md px-2.5 text-xs font-bold transition-colors ${
                                faceRangeGroup === 'face'
                                  ? 'xjb-accent-pill xjb-accent-fg'
                                  : 'text-zinc-400 hover:text-zinc-200'
                              }`}
                            >
                              <span>{tr('面部范围')}</span>
                              {faceCustomRangeCount > 0 && (
                                <span className="rounded bg-white/15 px-1 font-mono text-[10px] leading-tight">
                                  {faceCustomRangeCount}
                                </span>
                              )}
                            </button>
                          </div>

                          <button
                            type="button"
                            disabled={!activeFaceConfig.enabled || totalCustomRangeCount === 0}
                            onClick={() =>
                              commitVrFaceTuning({ shapeRanges: {} }, '已重置表情范围')
                            }
                            className="glass-well inline-flex min-h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-bold text-zinc-200 transition-colors hover:bg-white/[0.08] disabled:pointer-events-none disabled:opacity-40"
                          >
                            <ArrowUturnLeftIcon className="size-3 text-zinc-400" />
                            <span>
                              {tr(totalCustomRangeCount > 0
                                ? `重置范围 (${totalCustomRangeCount})`
                                : '默认范围')}
                            </span>
                          </button>
                        </div>

                        <div className="flex flex-col gap-1 overflow-hidden">
                          {(faceRangeGroup === 'eye'
                            ? EYE_SHAPE_RANGE_ITEMS
                            : FACE_SHAPE_RANGE_ITEMS
                          ).map((item) => {
                            const r = currentFaceRanges[item.key];
                            const mn = r ? r.min : item.lo;
                            const mx = r ? r.max : item.hi;
                            return (
                              <VrShapeRangeRow
                                key={item.key}
                                item={item}
                                minVal={mn}
                                maxVal={mx}
                                disabled={!activeFaceConfig.enabled}
                                onDragStateChange={handleSliderDragStateChange}
                                onChange={(nextMin, nextMax) => {
                                  const nextRanges = buildNextShapeRanges(
                                    currentFaceRanges,
                                    item.key,
                                    nextMin,
                                    nextMax,
                                    item.lo,
                                    item.hi,
                                  );
                                  setDraftFaceTuning({
                                    ...resolvedFaceTuning,
                                    shapeRanges: nextRanges,
                                  });
                                }}
                                onCommit={(nextMin, nextMax) => {
                                  const nextRanges = buildNextShapeRanges(
                                    currentFaceRanges,
                                    item.key,
                                    nextMin,
                                    nextMax,
                                    item.lo,
                                    item.hi,
                                  );
                                  commitVrFaceTuning({ shapeRanges: nextRanges });
                                }}
                                onReset={() => {
                                  const nextRanges = buildNextShapeRanges(
                                    currentFaceRanges,
                                    item.key,
                                    item.lo,
                                    item.hi,
                                    item.lo,
                                    item.hi,
                                  );
                                  commitVrFaceTuning({ shapeRanges: nextRanges });
                                }}
                              />
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </section>
                </>
              )}
            </aside>
          </div>
        )}
      </main>
        </>
      )}

      {/* Floating VR + Mouse Drag Ghost Chip */}
      {activeDrag && (
        <div
          className="pointer-events-none fixed top-0 left-0 z-[9990] will-change-transform"
          style={{ transform: `translate3d(${dragPos.x + 14}px, ${dragPos.y - 22}px, 0)` }}
        >
          <div className="flex items-center gap-2 rounded-xl border border-[var(--xjb-accent)] bg-zinc-950/92 px-3.5 py-2 text-sm font-bold text-white shadow-[0_10px_28px_-4px_rgba(0,0,0,0.85),0_0_18px_-2px_rgba(var(--xjb-accent-rgb),0.7)]">
            <span className="size-2 rounded-full bg-[var(--xjb-accent)]" />
            <span>{activeDrag.label}</span>
            <span className="rounded-md bg-white/10 px-2 py-0.5 text-xs font-semibold text-emerald-300">
              {tr(hoverBodySlot ? `→ ${TARKOV_SLOT_BY_ID[hoverBodySlot].hudTitle}` : '拖至身体部位')}
            </span>
          </div>
        </div>
      )}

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
