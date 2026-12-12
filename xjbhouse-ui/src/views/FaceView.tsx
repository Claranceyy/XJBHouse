import { tr, msg } from '../i18n';
import { ControlHelp } from '../components/ControlHelp';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  ArrowUturnLeftIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  EyeIcon,
  FolderOpenIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  PuzzlePieceIcon,
  SparklesIcon,
  TrashIcon,
} from '@heroicons/react/20/solid';
import {
  configurePicoConnectFaceTracking,
  facePluginId,
  getPicoConnectFaceTrackingStatus,
  importFacePlugin,
  listFacePlugins,
  openFacePluginsDir,
  removeFacePlugin,
  restorePicoConnectFaceTracking,
  setFacePluginEnabled,
  type PicoConnectFtStatus,
} from '../backend';
import {
  DEFAULT_FACE_CONFIG,
  EYE_SOURCE_OPTIONS,
  FACE_REGION_ITEMS,
  FACE_SOURCE_OPTIONS,
  FACE_SOURCE_SELECT_OPTIONS,
  FACE_TUNING_SLIDER_SPECS,
  SHAPE_RANGE_ITEMS,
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
  HBadge,
  HButton,
  HCard,
  HCollapse,
  HConfirmDialog,
  HInput,
  HSegmented,
  HSelect,
  HSlider,
  HSwitch,
  HSwitchRow,
} from '../components/ui';
import type {
  FaceCustomRule,
  FaceEyeSource,
  FaceMouthSource,
  FacePluginBundleState,
  FacePreviewValues,
  FaceTrackingConfig,
  FaceTrackingState,
  FaceTuningParams,
  TelemetryState,
} from '../types';

const EMPTY_PREVIEW: FacePreviewValues = {
  leftEyeX: 0,
  leftEyeY: 0,
  rightEyeX: 0,
  rightEyeY: 0,
  leftEyeOpen: 1,
  rightEyeOpen: 1,
  leftEyeWide: 0,
  rightEyeWide: 0,
  jawOpen: 0,
  mouthSmile: 0,
  mouthFrown: 0,
  mouthPucker: 0,
  cheekPuff: 0,
  browUp: 0,
  browDown: 0,
  tongueOut: 0,
};

const COMMUNITY_PRESET_PACKS = [
  {
    id: 'preset-sranipal-legacy',
    kind: 'mapping_pack' as const,
    name: 'SRanipal 老模兼容补丁',
    version: '1.0.0',
    author: 'XJBHouse 社区预置',
    description: '为旧款 VIVE Pro Eye / Booth SRanipal 模型补充常见无前缀参数输出',
    rules: [
      { sourceParam: 'JawOpen', targetAddress: '/avatar/parameters/JawOpen', scale: 1, offset: 0, clampMin: 0, clampMax: 1, invert: false, asBool: false, boolThreshold: 0.5 },
      { sourceParam: 'MouthSmile', targetAddress: '/avatar/parameters/MouthSmile', scale: 1, offset: 0, clampMin: 0, clampMax: 1, invert: false, asBool: false, boolThreshold: 0.5 },
      { sourceParam: 'TongueOut', targetAddress: '/avatar/parameters/TongueOut', scale: 1, offset: 0, clampMin: 0, clampMax: 1, invert: false, asBool: false, boolThreshold: 0.5 },
      { sourceParam: 'CheekPuff', targetAddress: '/avatar/parameters/CheekPuff', scale: 1, offset: 0, clampMin: 0, clampMax: 1, invert: false, asBool: false, boolThreshold: 0.5 },
    ],
  },
  {
    id: 'preset-wink-ear-trigger',
    kind: 'mapping_pack' as const,
    name: '挑眉吐舌互动包',
    version: '1.0.0',
    author: 'XJBHouse 社区预置',
    description: '将挑眉与吐舌映射到常见模型互动开关（EarPerk / TongueTrigger）',
    rules: [
      { sourceParam: 'BrowInnerUp', targetAddress: '/avatar/parameters/EarPerk', scale: 1.2, offset: 0, clampMin: 0, clampMax: 1, invert: false, asBool: false, boolThreshold: 0.5 },
      { sourceParam: 'TongueOut', targetAddress: '/avatar/parameters/TongueTrigger', scale: 1.0, offset: 0, clampMin: 0, clampMax: 1, invert: false, asBool: true, boolThreshold: 0.35 },
    ],
  },
];

const COMMON_UE_PARAMS = [
  { value: 'JawOpen', label: 'JawOpen（张嘴）' },
  { value: 'EyeClosedLeft', label: 'EyeClosedLeft（左闭眼）' },
  { value: 'EyeClosedRight', label: 'EyeClosedRight（右闭眼）' },
  { value: 'EyeWideLeft', label: 'EyeWideLeft（左瞪眼）' },
  { value: 'EyeWideRight', label: 'EyeWideRight（右瞪眼）' },
  { value: 'EyeX', label: 'EyeX（视线水平）' },
  { value: 'EyeY', label: 'EyeY（视线垂直）' },
  { value: 'BrowInnerUpLeft', label: 'BrowInnerUpLeft（左挑眉）' },
  { value: 'BrowInnerUpRight', label: 'BrowInnerUpRight（右挑眉）' },
  { value: 'BrowDownLeft', label: 'BrowDownLeft（左皱眉）' },
  { value: 'CheekPuffLeft', label: 'CheekPuffLeft（左鼓腮）' },
  { value: 'CheekPuffRight', label: 'CheekPuffRight（右鼓腮）' },
  { value: 'SmileFrownLeft', label: 'SmileFrownLeft（左微笑/撇嘴）' },
  { value: 'SmileFrownRight', label: 'SmileFrownRight（右微笑/撇嘴）' },
  { value: 'LipPucker', label: 'LipPucker（嘟嘴）' },
  { value: 'TongueOut', label: 'TongueOut（吐舌）' },
];

function FaceAccordion({
  title,
  summary,
  summaryAccent = false,
  open,
  onToggle,
  children,
}: {
  title: string;
  summary: React.ReactNode;
  summaryAccent?: boolean;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-zinc-200/80 bg-zinc-50/50 transition-colors dark:border-white/[0.07] dark:bg-white/[0.02]">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={`flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-zinc-100/80 dark:hover:bg-white/[0.04] ${
          open ? 'rounded-t-xl' : 'rounded-xl'
        }`}
      >
        <span className="truncate font-mono text-[11px] font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">
          {tr(title)}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={`rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ${
              summaryAccent
                ? 'xjb-val-pill'
                : 'bg-zinc-200/75 text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400'
            }`}
          >
            {tr(summary)}
          </span>
          <ChevronDownIcon
            className={`size-4 text-zinc-400 transition-transform duration-200 ${
              open ? 'rotate-180' : ''
            }`}
          />
        </div>
      </button>
      <HCollapse open={open}>
        <div className="border-t border-zinc-200/70 px-3.5 py-3 dark:border-white/[0.06]">
          {tr(children)}
        </div>
      </HCollapse>
    </div>
  );
}

function ShapeRangeRow({
  item,
  minVal,
  maxVal,
  disabled,
  onChange,
  onCommit,
  onReset,
}: {
  item: ShapeRangeItemDef;
  minVal: number;
  maxVal: number;
  disabled: boolean;
  onChange: (mn: number, mx: number) => void;
  onCommit: (mn: number, mx: number) => void;
  onReset: () => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragHandleRef = useRef<'min' | 'max' | null>(null);
  const dragPairRef = useRef<[number, number]>([minVal, maxVal]);
  const signed = item.lo < 0;
  const span = item.hi - item.lo;
  const minPct = clamp(((minVal - item.lo) / span) * 100, 0, 100);
  const maxPct = clamp(((maxVal - item.lo) / span) * 100, 0, 100);
  const modified = Math.abs(minVal - item.lo) >= 0.005 || Math.abs(maxVal - item.hi) >= 0.005;

  const valueFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return item.lo;
    const rect = el.getBoundingClientRect();
    const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const raw = item.lo + ratio * span;
    return clamp(Math.round(raw * 100) / 100, item.lo, item.hi);
  };

  const applyDrag = (handle: 'min' | 'max', rawVal: number) => {
    const [curMin, curMax] = dragPairRef.current;
    const nextMin = handle === 'min' ? clamp(rawVal, item.lo, curMax) : curMin;
    const nextMax = handle === 'max' ? clamp(rawVal, curMin, item.hi) : curMax;
    dragPairRef.current = [nextMin, nextMax];
    onChange(nextMin, nextMax);
  };

  const startDrag = (e: React.PointerEvent<HTMLElement>, forcedHandle?: 'min' | 'max') => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    const rawVal = valueFromClientX(e.clientX);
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
    dragHandleRef.current = handle;
    dragPairRef.current = [minVal, maxVal];
    trackRef.current?.setPointerCapture(e.pointerId);
    applyDrag(handle, rawVal);
  };

  const handleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const handle = dragHandleRef.current;
    if (!handle || disabled) return;
    applyDrag(handle, valueFromClientX(e.clientX));
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const handle = dragHandleRef.current;
    if (!handle) return;
    dragHandleRef.current = null;
    if (trackRef.current?.hasPointerCapture(e.pointerId)) {
      trackRef.current.releasePointerCapture(e.pointerId);
    }
    const [mn, mx] = dragPairRef.current;
    onCommit(mn, mx);
  };

  const handleThumbKey = (handle: 'min' | 'max', e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const delta =
      e.key === 'ArrowLeft' || e.key === 'ArrowDown'
        ? -0.05
        : e.key === 'ArrowRight' || e.key === 'ArrowUp'
          ? 0.05
          : 0;
    if (!delta) return;
    e.preventDefault();
    const nextMin = handle === 'min' ? clamp(Math.round((minVal + delta) * 100) / 100, item.lo, maxVal) : minVal;
    const nextMax = handle === 'max' ? clamp(Math.round((maxVal + delta) * 100) / 100, minVal, item.hi) : maxVal;
    onChange(nextMin, nextMax);
    onCommit(nextMin, nextMax);
  };

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <span className="inline-flex min-w-0 items-center gap-1">
          <span className={`truncate font-medium text-zinc-700 dark:text-zinc-200 ${disabled ? 'opacity-55' : ''}`}>{tr(item.label)}</span>
          <ControlHelp label={item.label} text="拖动左滑块设下限，右滑块设上限。缩小范围可以限制这个表情的幅度。" />
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <span
            className={`rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
              modified
                ? 'xjb-val-pill'
                : 'bg-zinc-200/70 text-zinc-500 dark:bg-white/[0.07] dark:text-zinc-400'
            }`}
          >
            {formatShapeRangeValue(minVal, signed)} ~ {formatShapeRangeValue(maxVal, signed)}
          </span>
          {modified && (
            <button
              type="button"
              disabled={disabled}
              title={msg('重置 {0} 范围', tr(item.label))}
              aria-label={msg('重置 {0} 范围', tr(item.label))}
              onClick={onReset}
              className="rounded p-0.5 text-zinc-400 transition-colors hover:bg-zinc-200/80 hover:text-zinc-700 dark:hover:bg-white/[0.08] dark:hover:text-zinc-200"
            >
              <ArrowUturnLeftIcon className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <div
        ref={trackRef}
        onPointerDown={(e) => startDrag(e)}
        onPointerMove={handleMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        className={`relative flex h-5 select-none items-center touch-none ${
          disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer'
        }`}
      >
        {/* Rail */}
        <div className="pointer-events-none relative h-[7px] w-full overflow-hidden rounded-[4px] bg-zinc-900/12 dark:bg-white/[0.10]">
          {/* Active clamped range window */}
          <div
            className="xjb-slider-fill absolute inset-y-0"
            style={{ left: `${minPct}%`, width: `${Math.max(0, maxPct - minPct)}%` }}
          />
          <div className="pixel-segment-overlay absolute inset-0" />
          {/* Center 0% guide mark for signed gaze axes */}
          {signed && (
            <div className="absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 bg-zinc-500/45 dark:bg-white/35" />
          )}
        </div>

        {/* Min thumb */}
        <button
          type="button"
          role="slider"
          disabled={disabled}
          aria-label={msg('{0} 下限', tr(item.label))}
          aria-valuemin={Math.round(item.lo * 100)}
          aria-valuemax={Math.round(maxVal * 100)}
          aria-valuenow={Math.round(minVal * 100)}
          onPointerDown={(e) => {
            e.stopPropagation();
            startDrag(e, 'min');
          }}
          onKeyDown={(e) => handleThumbKey('min', e)}
          style={{ left: `calc(${minPct}% - 5px)` }}
          className={`absolute top-1/2 h-[14px] w-[10px] -translate-y-1/2 rounded-[3px] border border-zinc-400/90 bg-white shadow-sm transition-transform hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 dark:border-white/75 dark:bg-zinc-100 ${
            minPct > 70 ? 'z-30' : 'z-20'
          }`}
        />

        {/* Max thumb */}
        <button
          type="button"
          role="slider"
          disabled={disabled}
          aria-label={msg('{0} 上限', tr(item.label))}
          aria-valuemin={Math.round(minVal * 100)}
          aria-valuemax={Math.round(item.hi * 100)}
          aria-valuenow={Math.round(maxVal * 100)}
          onPointerDown={(e) => {
            e.stopPropagation();
            startDrag(e, 'max');
          }}
          onKeyDown={(e) => handleThumbKey('max', e)}
          style={{ left: `calc(${maxPct}% - 5px)` }}
          className={`absolute top-1/2 h-[14px] w-[10px] -translate-y-1/2 rounded-[3px] border border-zinc-400/90 bg-white shadow-sm transition-transform hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 dark:border-white/75 dark:bg-zinc-100 ${
            minPct > 70 ? 'z-20' : 'z-30'
          }`}
        />
      </div>
    </div>
  );
}

const PLUGIN_TEMPLATE_JSON = JSON.stringify(
  {
    id: 'my-custom-face-pack',
    kind: 'mapping_pack',
    name: '自定义表情联动规则包',
    version: '1.0.0',
    author: 'YourName',
    description: '将任意 UE v2 表情参数映射输出到模型自定义 OSC 地址（驱动内零延迟执行）',
    rules: [
      {
        sourceParam: 'BrowInnerUpLeft',
        targetAddress: '/avatar/parameters/EarPerk',
        scale: 1.2,
        offset: 0.0,
        clampMin: 0.0,
        clampMax: 1.0,
        invert: false,
        asBool: false,
        boolThreshold: 0.5,
      },
      {
        sourceParam: 'TongueOut',
        targetAddress: '/avatar/parameters/TongueTrigger',
        scale: 1.0,
        offset: 0.0,
        clampMin: 0.0,
        clampMax: 1.0,
        invert: false,
        asBool: true,
        boolThreshold: 0.35,
      },
    ],
  },
  null,
  2,
);

function safeNum(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
  const n = safeNum(v, lo <= 0 && hi >= 0 ? 0 : lo);
  return n < lo ? lo : n > hi ? hi : n;
}

function drawFaceHud(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  preview: FacePreviewValues,
  isDark: boolean,
  accentRgb: string,
  active: boolean,
  offHead: boolean,
): void {
  ctx.clearRect(0, 0, w, h);

  const bg = isDark ? '#0B0F17' : '#F8FAFC';
  const gridCol = isDark ? 'rgba(255,255,255,0.045)' : 'rgba(15,23,42,0.055)';
  const lineCol = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.14)';
  const textCol = isDark ? 'rgba(226,232,240,0.88)' : 'rgba(15,23,42,0.82)';
  const mutedCol = isDark ? 'rgba(148,163,184,0.68)' : 'rgba(71,85,105,0.72)';
  const accent = `rgb(${accentRgb})`;
  const accentSoft = `rgba(${accentRgb}, ${isDark ? 0.22 : 0.16})`;
  const accentGlow = `rgba(${accentRgb}, ${isDark ? 0.5 : 0.35})`;

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle precision radar grid
  ctx.strokeStyle = gridCol;
  ctx.lineWidth = 1;
  const step = 20;
  ctx.beginPath();
  for (let x = step; x < w; x += step) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
  }
  for (let y = step; y < h; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
  }
  ctx.stroke();

  // Split viewport: left 56% optical face schematic, right 44% live expression bars
  const splitX = Math.round(w * 0.55);
  ctx.strokeStyle = lineCol;
  ctx.beginPath();
  ctx.moveTo(splitX + 0.5, 12);
  ctx.lineTo(splitX + 0.5, h - 12);
  ctx.stroke();

  const faceCx = splitX * 0.5;
  const eyeY = h * 0.39;
  const eyeSep = Math.min(68, splitX * 0.23);
  const eyeR = Math.min(35, splitX * 0.12, h * 0.175);

  const pBrowUp = clamp(preview.browUp, 0, 1);
  const pBrowDown = clamp(preview.browDown, 0, 1);
  const pCheekPuff = clamp(preview.cheekPuff, 0, 1);
  const pMouthSmile = clamp(preview.mouthSmile, 0, 1);
  const pMouthFrown = clamp(preview.mouthFrown, 0, 1);
  const pMouthPucker = clamp(preview.mouthPucker, 0, 1);
  const pJawOpen = clamp(preview.jawOpen, 0, 1);
  const pTongueOut = clamp(preview.tongueOut, 0, 1);

  // Draw brow arcs above left & right eyes
  const drawBrow = (cx: number, sign: number) => {
    const lift = pBrowUp * 10 - pBrowDown * 8;
    const tilt = pBrowDown * 6 * sign;
    ctx.strokeStyle = active ? accent : mutedCol;
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - eyeR * 0.85, eyeY - eyeR - 12 - lift + tilt);
    ctx.quadraticCurveTo(cx, eyeY - eyeR - 18 - lift * 1.25, cx + eyeR * 0.85, eyeY - eyeR - 12 - lift - tilt);
    ctx.stroke();
  };
  drawBrow(faceCx - eyeSep, -1);
  drawBrow(faceCx + eyeSep, 1);

  // Draw eye sockets + iris + eyelid shutter
  const drawEye = (
    cx: number,
    gx: number,
    gy: number,
    open: number,
    wide: number,
  ) => {
    const safeWide = clamp(wide, 0, 1);
    const safeGx = clamp(gx, -1, 1);
    const safeGy = clamp(gy, -1, 1);
    // Outer optical reticle ring
    ctx.strokeStyle = lineCol;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, eyeY, Math.max(1, eyeR + 4 + safeWide * 3), 0, Math.PI * 2);
    ctx.stroke();

    // Crosshairs
    ctx.strokeStyle = gridCol;
    ctx.beginPath();
    ctx.moveTo(cx - eyeR - 6, eyeY);
    ctx.lineTo(cx + eyeR + 6, eyeY);
    ctx.moveTo(cx, eyeY - eyeR - 6);
    ctx.lineTo(cx, eyeY + eyeR + 6);
    ctx.stroke();

    // Clipped eye aperture based on openness
    const effOpen = offHead ? 0.04 : clamp(open, 0.04, 1.0);
    const apertureH = Math.max(1, eyeR * (0.12 + effOpen * 0.88 + safeWide * 0.12));

    ctx.save();
    ctx.beginPath();
    ctx.ellipse(cx, eyeY, Math.max(1, eyeR), apertureH, 0, 0, Math.PI * 2);
    ctx.fillStyle = isDark ? 'rgba(15,23,42,0.92)' : 'rgba(255,255,255,0.95)';
    ctx.fill();
    ctx.clip();

    // Iris & pupil shifted by gaze
    const ix = cx + safeGx * (eyeR * 0.56);
    const iy = eyeY - safeGy * (eyeR * 0.48);
    const irisR = Math.max(2.5, eyeR * 0.46);

    if (Number.isFinite(ix) && Number.isFinite(iy) && Number.isFinite(irisR)) {
      const grad = ctx.createRadialGradient(ix, iy, 2, ix, iy, irisR);
      grad.addColorStop(0, active ? accent : mutedCol);
      grad.addColorStop(0.65, active ? accentSoft : 'rgba(148,163,184,0.18)');
      grad.addColorStop(1, 'transparent');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(ix, iy, irisR, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = active ? accent : mutedCol;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(ix, iy, irisR * 0.72, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = isDark ? '#F8FAFC' : '#0F172A';
      ctx.beginPath();
      ctx.arc(ix, iy, irisR * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Eyelid outline
    ctx.strokeStyle = active ? (effOpen < 0.18 ? '#F59E0B' : accent) : mutedCol;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.ellipse(cx, eyeY, Math.max(1, eyeR), apertureH, 0, 0, Math.PI * 2);
    ctx.stroke();
  };

  drawEye(faceCx - eyeSep, preview.leftEyeX, preview.leftEyeY, preview.leftEyeOpen, preview.leftEyeWide);
  drawEye(faceCx + eyeSep, preview.rightEyeX, preview.rightEyeY, preview.rightEyeOpen, preview.rightEyeWide);

  // Stylized Cheek Puff indicators
  if (pCheekPuff > 0.05) {
    ctx.fillStyle = `rgba(${accentRgb}, ${clamp(pCheekPuff * 0.35, 0.05, 0.38)})`;
    const r = 10 + pCheekPuff * 12;
    ctx.beginPath();
    ctx.arc(faceCx - eyeSep - 10, h * 0.72, r, 0, Math.PI * 2);
    ctx.arc(faceCx + eyeSep + 10, h * 0.72, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Stylized Mouth + Tongue contour at lower center
  const mouthY = h * 0.77;
  const mouthW = (44 + pMouthSmile * 14 - pMouthPucker * 18) * (splitX / 340);
  const mouthOpenH = 3 + pJawOpen * 26;
  const cornerLift = (pMouthSmile - pMouthFrown) * 10;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(faceCx - mouthW, mouthY - cornerLift);
  ctx.quadraticCurveTo(faceCx, mouthY - mouthOpenH * 0.48, faceCx + mouthW, mouthY - cornerLift);
  ctx.quadraticCurveTo(faceCx, mouthY + mouthOpenH * 1.15, faceCx - mouthW, mouthY - cornerLift);
  ctx.closePath();
  ctx.fillStyle = active ? accentSoft : 'rgba(148,163,184,0.12)';
  ctx.fill();
  ctx.strokeStyle = active ? accent : mutedCol;
  ctx.lineWidth = 2;
  ctx.stroke();

  if (pTongueOut > 0.08) {
    const tLen = pTongueOut * 20;
    ctx.fillStyle = isDark ? 'rgba(251,113,133,0.75)' : 'rgba(244,63,94,0.68)';
    ctx.beginPath();
    ctx.ellipse(faceCx, mouthY + mouthOpenH * 0.35 + tLen * 0.35, 9, 5 + tLen * 0.45, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Right side: 8 real-time expression level meters
  const bars: Array<{ label: string; val: number }> = [
    { label: '左眼开合', val: offHead ? 0 : clamp(preview.leftEyeOpen, 0, 1) },
    { label: '右眼开合', val: offHead ? 0 : clamp(preview.rightEyeOpen, 0, 1) },
    { label: '张嘴下巴', val: offHead ? 0 : pJawOpen },
    { label: '嘴角微笑', val: offHead ? 0 : pMouthSmile },
    { label: '嘴唇嘟嘴', val: offHead ? 0 : pMouthPucker },
    { label: '眉毛上挑', val: offHead ? 0 : pBrowUp },
    { label: '鼓腮充气', val: offHead ? 0 : pCheekPuff },
    { label: '吐舌伸出', val: offHead ? 0 : pTongueOut },
  ];

  const barLeft = splitX + 14;
  const barRight = w - 14;
  const labelW = 54;
  const pctW = 34;
  const trackX = barLeft + labelW;
  const trackW = Math.max(40, barRight - trackX - pctW);
  const topPad = 18;
  const rowH = (h - topPad * 2) / bars.length;

  bars.forEach((b, i) => {
    const cy = topPad + i * rowH + rowH * 0.5;
    const v = clamp(b.val, 0, 1);

    ctx.fillStyle = textCol;
    ctx.font = '500 11px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(b.label, barLeft, cy);

    // Track
    const th = 6;
    ctx.fillStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
    ctx.beginPath();
    ctx.roundRect(trackX, cy - th / 2, trackW, th, 3);
    ctx.fill();

    // Fill
    const fw = Math.max(v > 0.01 ? 3 : 0, trackW * v);
    if (fw > 0) {
      ctx.fillStyle = active ? accent : mutedCol;
      ctx.shadowColor = active ? accentGlow : 'transparent';
      ctx.shadowBlur = active && isDark ? 6 : 0;
      ctx.beginPath();
      ctx.roundRect(trackX, cy - th / 2, fw, th, 3);
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    ctx.fillStyle = mutedCol;
    ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(v * 100)}%`, barRight, cy);
  });
  ctx.textBaseline = 'alphabetic';
}

export function FaceView({
  isDark,
  accentRgb,
  telemetryConnected,
  steamvrRunning,
  liveState,
  liveStateRef,
  subscribeTelemetry,
  toast,
}: {
  isDark: boolean;
  accentRgb: [number, number, number] | null;
  telemetryConnected: boolean;
  steamvrRunning: boolean;
  liveState: TelemetryState | null;
  liveStateRef: React.MutableRefObject<TelemetryState | null>;
  subscribeTelemetry: (cb: () => void) => () => void;
  toast: (msg: string, err?: boolean) => void;
}) {
  const [savedConfig, setSavedConfig] = useState<FaceTrackingConfig>(DEFAULT_FACE_CONFIG);
  const [pluginsState, setPluginsState] = useState<FacePluginBundleState>({
    pluginsDir: '',
    plugins: [],
    activeRules: [],
  });
  const [tuningScope, setTuningScope] = useState<'global' | 'avatar'>('global');
  const [draftTuning, setDraftTuning] = useState<FaceTuningParams | null>(null);
  const [openSections, setOpenSections] = useState<{
    s01: boolean;
    s02: boolean;
    s03: boolean;
    s04: boolean;
  }>({ s01: false, s02: false, s03: false, s04: false });
  const toggleSection = useCallback((key: 's01' | 's02' | 's03' | 's04') => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const [busy, setBusy] = useState(false);
  const [picoStatus, setPicoStatus] = useState<PicoConnectFtStatus | null>(null);
  const [picoBusy, setPicoBusy] = useState(false);
  const [picoPendingRestart, setPicoPendingRestart] = useState(false);
  const prevPicoConfiguredRef = useRef<boolean | null>(null);

  // Port editor state
  const [oscHostDraft, setOscHostDraft] = useState('127.0.0.1');
  const [oscPortDraft, setOscPortDraft] = useState('9000');
  const [slPortDraft, setSlPortDraft] = useState('9015');
  const [picoPortDraft, setPicoPortDraft] = useState('29765');
  const [customPortDraft, setCustomPortDraft] = useState('9025');
  const [liveLinkPortDraft, setLiveLinkPortDraft] = useState('11111');
  const [meowFacePortDraft, setMeowFacePortDraft] = useState('21412');
  const [babblePortDraft, setBabblePortDraft] = useState('8888');
  const [maxHzDraft, setMaxHzDraft] = useState('90');
  const autoSyncedRulesRef = useRef(false);

  // Inline quick mapping rule builder state
  const [showQuickRule, setShowQuickRule] = useState(false);
  const [quickRuleName, setQuickRuleName] = useState('自定义表情映射');
  const [quickRuleSource, setQuickRuleSource] = useState('JawOpen');
  const [quickRuleTarget, setQuickRuleTarget] = useState('/avatar/parameters/MyMouth');
  const [quickRuleScale, setQuickRuleScale] = useState('1.0');
  const [quickRuleAsBool, setQuickRuleAsBool] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const configEpoch = useRef(0);
  const [decision, setDecision] = useState<{
    title: string; description: string; label: string; run: () => void;
  } | null>(null);
  const liveFt: FaceTrackingState | null = telemetryConnected ? liveState?.faceTracking ?? null : null;
  const activeConfig: FaceTrackingConfig = useMemo(
    () => mergeFaceConfig(liveFt?.config ?? savedConfig),
    [liveFt?.config, savedConfig],
  );
  const currentAvatarId = liveFt?.avatarId ?? '';
  const hasAvatarOverride = Boolean(
    currentAvatarId && activeConfig.avatarOverrides?.[currentAvatarId],
  );
  const isPicoSpaceProSelected =
    activeConfig.sourceMode === 'pico_space_pro' ||
    (activeConfig.sourceMode === 'diy' && (activeConfig.eyeSource || 'auto') === 'pico_space_pro');
  const isPicoSourceVisible =
    activeConfig.sourceMode === 'pico' ||
    isPicoSpaceProSelected ||
    (activeConfig.sourceMode === 'diy' &&
      ((activeConfig.eyeSource || 'auto') === 'pico' ||
        (activeConfig.faceSource || 'auto') === 'pico'));
  const isPicoReceiving =
    Boolean(liveFt?.enabled) &&
    (liveFt?.activeEyeSource === 'pico' ||
      liveFt?.activeEyeSource === 'pico_space_pro' ||
      liveFt?.activeFaceSource === 'pico');

  const refreshPicoStatus = useCallback(
    async (warnOnExternalReset = false) => {
      try {
        const st = await getPicoConnectFaceTrackingStatus();
        setPicoStatus(st);
        if (!st.picoRunning) {
          setPicoPendingRestart(false);
        }
        if (
          warnOnExternalReset &&
          prevPicoConfiguredRef.current === true &&
          !st.configured &&
          !st.parseError
        ) {
          setPicoPendingRestart(false);
          toast(
            'PICO Connect 已恢复默认协议。如需使用面捕，请先退出 PICO Connect，再重新配置。',
            true,
          );
        }
        prevPicoConfiguredRef.current = st.configured;
      } catch {
        // Ignore background status check errors quietly
      }
    },
    [toast],
  );

  useEffect(() => {
    if (isPicoReceiving && picoPendingRestart) {
      setPicoPendingRestart(false);
    }
  }, [isPicoReceiving, picoPendingRestart]);

  useEffect(() => {
    if (!isPicoSourceVisible) return;
    void refreshPicoStatus(false);
    const onFocus = () => {
      void refreshPicoStatus(true);
    };
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refreshPicoStatus(true);
    }, 3500);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [isPicoSourceVisible, refreshPicoStatus]);

  // If user switches away from an avatar, avatar clears, or per-avatar config is disabled,
  // fall back to global scope cleanly so channel toggles never write to an inactive override.
  useEffect(() => {
    if (tuningScope === 'avatar' && (!currentAvatarId || !activeConfig.usePerAvatarConfig)) {
      setDraftTuning(null);
      setTuningScope('global');
    }
  }, [tuningScope, currentAvatarId, activeConfig.usePerAvatarConfig]);

  const resolvedTuning: FaceTuningParams = useMemo(
    () => resolveFaceTuning(activeConfig, tuningScope, currentAvatarId, draftTuning),
    [draftTuning, tuningScope, currentAvatarId, activeConfig],
  );

  // Sync port inputs when persisted/live config loads
  useEffect(() => {
    setOscHostDraft(activeConfig.oscOutHost || '127.0.0.1');
    setOscPortDraft(String(activeConfig.oscOutPort || 9000));
    setSlPortDraft(String(activeConfig.steamLinkPort || 9015));
    setPicoPortDraft(String(activeConfig.picoPort || 29765));
    setCustomPortDraft(String(activeConfig.customOscInPort || 9025));
    setLiveLinkPortDraft(String(activeConfig.liveLinkPort || 11111));
    setMeowFacePortDraft(String(activeConfig.meowFacePort || 21412));
    setBabblePortDraft(String(activeConfig.babblePort || 8888));
    setMaxHzDraft(String(activeConfig.maxSendHz || 90));
  }, [
    activeConfig.oscOutHost,
    activeConfig.oscOutPort,
    activeConfig.steamLinkPort,
    activeConfig.picoPort,
    activeConfig.customOscInPort,
    activeConfig.liveLinkPort,
    activeConfig.meowFacePort,
    activeConfig.babblePort,
    activeConfig.maxSendHz,
  ]);

  useEffect(() => {
    if (telemetryConnected) return;
    let mounted = true;
    const epoch = configEpoch.current;
    void loadSavedFaceConfig().then((cfg) => {
      if (mounted && epoch === configEpoch.current) setSavedConfig(cfg);
    }).catch((err) => { if (mounted) toast(String(err), true); });
    return () => { mounted = false; };
  }, [telemetryConnected, toast]);

  useEffect(() => {
    let mounted = true;
    void listFacePlugins()
      .then((ps) => {
        if (mounted) setPluginsState(ps);
      })
      .catch((err) => {
        if (mounted) toast(String(err), true);
      });
    return () => {
      mounted = false;
    };
  }, [toast]);

  // Keep external process_plugin toggle state fresh while any process plugin is enabled/running
  // so crashed or externally exited processes do not leave the switch stuck ON.
  const hasActiveProcessPlugin = useMemo(
    () =>
      (pluginsState?.plugins ?? []).some(
        (p) => p.kind === 'process_plugin' && (p.enabled || p.running),
      ),
    [pluginsState],
  );

  useEffect(() => {
    if (!hasActiveProcessPlugin) return;
    let mounted = true;
    const timer = window.setInterval(() => {
      void listFacePlugins()
        .then((ps) => {
          if (mounted) setPluginsState(ps);
        })
        .catch(() => {});
    }, 2500);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [hasActiveProcessPlugin]);

  // Unified dispatcher: live SteamVR driver command when connected, offline bridge persistence when closed
  const dispatchFaceUpdate = useCallback(
    async (payload: Record<string, unknown>, successMsg?: string) => {
      try {
        const updated = await sendFaceTrackingUpdate(telemetryConnected, payload);
        if (updated) {
          ++configEpoch.current;
          setSavedConfig(updated);
        }
        if (successMsg) toast(successMsg);
        return true;
      } catch (err) {
        const reason = payload.action === 'set_custom_rules' ? '插件清单已保存，应用映射失败' : '保存面捕设置失败';
        toast(`${reason}：${err instanceof Error ? err.message : String(err)}`, true);
        return false;
      }
    },
    [telemetryConnected, toast],
  );

  const updateConfigPatch = useCallback(
    (patch: Partial<FaceTrackingConfig>, msg?: string) => {
      void dispatchFaceUpdate({ action: 'set_config', config: patch }, msg);
    },
    [dispatchFaceUpdate],
  );

  const commitTuningPatch = useCallback(
    (patch: Partial<FaceTuningParams>, msg?: string) => {
      const scope =
        activeConfig.usePerAvatarConfig && tuningScope === 'avatar' && currentAvatarId
          ? 'avatar'
          : 'global';
      setDraftTuning(null);
      void dispatchFaceUpdate(
        {
          action: 'set_tuning',
          scope,
          avatarId: currentAvatarId,
          tuning: patch,
        },
        msg,
      );
    },
    [activeConfig.usePerAvatarConfig, tuningScope, currentAvatarId, dispatchFaceUpdate],
  );

  const pushActiveRulesToDriver = useCallback(
    async (rules: FaceCustomRule[]) => {
      return dispatchFaceUpdate({ action: 'set_custom_rules', customRules: rules });
    },
    [dispatchFaceUpdate],
  );

  // Auto-sync enabled mapping_pack rules from disk to live driver once on connect
  useEffect(() => {
    if (!telemetryConnected || !liveFt) return;
    if (autoSyncedRulesRef.current) return;
    if ((pluginsState.activeRules?.length ?? 0) > 0 && (liveFt.config?.customRules?.length ?? 0) === 0) {
      autoSyncedRulesRef.current = true;
      void pushActiveRulesToDriver(pluginsState.activeRules);
    }
  }, [telemetryConnected, liveFt, pluginsState.activeRules, pushActiveRulesToDriver]);

  // Direct canvas rendering via subscribeTelemetry + rAF coalescing (zero forced sync layout)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rgbStr = accentRgb ? accentRgb.join(', ') : isDark ? '82, 148, 255' : '24, 24, 27';
    let cachedW = 0;
    let cachedH = 0;
    let rafId = 0;

    const measureCanvas = () => {
      const rect = canvas.getBoundingClientRect();
      cachedW = rect.width;
      cachedH = rect.height;
    };

    const renderNow = () => {
      rafId = 0;
      if (document.hidden) return;
      if (cachedW < 10 || cachedH < 10) {
        measureCanvas();
        if (cachedW < 10 || cachedH < 10) return;
      }
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pw = Math.round(cachedW * dpr);
      const ph = Math.round(cachedH * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.save();
      ctx.scale(dpr, dpr);
      const st = liveStateRef.current;
      const ft = telemetryConnected ? st?.faceTracking : null;
      const preview = ft?.preview ?? EMPTY_PREVIEW;
      const active = Boolean(ft?.enabled && (ft.eyeValid || ft.faceValid));
      drawFaceHud(
        ctx,
        cachedW,
        cachedH,
        preview,
        isDark,
        rgbStr,
        active,
        Boolean(ft?.offHeadMuted),
      );
      ctx.restore();
    };

    const scheduleRender = () => {
      if (document.hidden || rafId !== 0) return;
      rafId = window.requestAnimationFrame(renderNow);
    };

    measureCanvas();
    scheduleRender();
    const unsub = subscribeTelemetry(scheduleRender);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry) {
          cachedW = entry.contentRect.width;
          cachedH = entry.contentRect.height;
        } else {
          measureCanvas();
        }
        scheduleRender();
      });
      ro.observe(canvas);
    }
    const onResize = () => {
      measureCanvas();
      scheduleRender();
    };
    const onVisibility = () => {
      if (!document.hidden) scheduleRender();
    };
    window.addEventListener('resize', onResize, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      unsub();
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isDark, accentRgb, liveStateRef, subscribeTelemetry, telemetryConnected]);

  const handleApplyPorts = () => {
    const fields = [
      oscPortDraft,
      slPortDraft,
      picoPortDraft,
      customPortDraft,
      liveLinkPortDraft,
      meowFacePortDraft,
      babblePortDraft,
    ];
    const ports = fields.map((p) => Number(p.trim()));
    if (fields.some((p, i) => !/^\d+$/.test(p.trim()) || ports[i] < 1024 || ports[i] > 65535)) {
      toast('所有端口必须是 1024 至 65535 的整数', true);
      return;
    }
    if (new Set(ports.slice(1)).size !== 6) {
      toast('6 个输入端口必须各不相同', true);
      return;
    }
    const hz = Number(maxHzDraft.trim());
    if (!/^\d+$/.test(maxHzDraft.trim()) || hz < 30 || hz > 120) {
      toast('帧率必须是 30 至 120 的整数', true);
      return;
    }
    updateConfigPatch(
      {
        oscOutHost: oscHostDraft.trim() || '127.0.0.1',
        oscOutPort: ports[0],
        steamLinkPort: ports[1],
        picoPort: ports[2],
        customOscInPort: ports[3],
        liveLinkPort: ports[4],
        meowFacePort: ports[5],
        babblePort: ports[6],
        maxSendHz: hz,
      },
      '已保存端口和帧率设置',
    );
  };

  const handleTogglePicoConnect = async () => {
    setPicoBusy(true);
    setBusy(true);
    const shouldRestore = Boolean(picoStatus?.configured);
    try {
      const res = shouldRestore
        ? await restorePicoConnectFaceTracking()
        : await configurePicoConnectFaceTracking();
      prevPicoConfiguredRef.current = res.configured;
      setPicoStatus({
        installed: res.installed,
        configured: res.configured,
        hasBackup: res.hasBackup,
        picoRunning: res.picoRunning,
        path: res.path,
        parseError: res.parseError,
      });
      setPicoPendingRestart(res.picoRunning);
      toast(res.message);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
      void refreshPicoStatus(false);
    } finally {
      setPicoBusy(false);
      setBusy(false);
    }
  };

  const handleInstallPresetPack = async (preset: (typeof COMMUNITY_PRESET_PACKS)[number]) => {
    setBusy(true);
    try {
      const existing = pluginsState.plugins.find((p) => p.id === preset.id);
      const next = await importFacePlugin(
        JSON.stringify(preset, null, 2),
        `${preset.id}.json`,
        existing?.revision,
      );
      setPluginsState(next);
      if (await pushActiveRulesToDriver(next.activeRules)) {
        toast(`已一键载入社区映射包：${preset.name}`);
      }
    } catch (err) {
      toast(`载入社区包失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      if (file.size > 524288) throw Error('插件清单超过 512 KiB');
      const raw = await file.text();
      const manifest = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const id = facePluginId(String(manifest.id || manifest.name || file.name.replace(/\.json$/i, '')));
      const existing = pluginsState.plugins.find((p) => p.id === id);
      const install = async () => {
        setBusy(true);
        try {
          const next = await importFacePlugin(raw, file.name, existing?.revision);
          setPluginsState(next);
          if (await pushActiveRulesToDriver(next.activeRules)) toast(`已导入面捕插件：${file.name}`);
        } catch (err) { toast(String(err), true); } finally { setBusy(false); }
      };
      if (existing) {
        setDecision({ title: '替换同名插件', description: `${file.name} 将替换 ${existing.name}（${id}）。正在运行的旧插件会停止。`,
          label: '替换插件', run: () => void install() });
      } else { await install(); }
    } catch (err) {
      toast(`导入插件失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePlugin = async (id: string, enabled: boolean, revision?: string) => {
    setBusy(true);
    try {
      const next = await setFacePluginEnabled(id, enabled, activeConfig.customOscInPort || 9025, revision);
      setPluginsState(next);
      if (!await pushActiveRulesToDriver(next.activeRules)) return;
      toast(enabled ? '插件已启用' : '插件已停用');
    } catch (err) {
      toast(`切换插件状态失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleRemovePlugin = async (id: string, name: string) => {
    setBusy(true);
    try {
      const next = await removeFacePlugin(id);
      setPluginsState(next);
      if (!await pushActiveRulesToDriver(next.activeRules)) return;
      toast(`已移除插件：${name}`);
    } catch (err) {
      toast(`移除插件失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleQuickRuleSave = async () => {
    const addr = quickRuleTarget.trim();
    if (!addr.startsWith('/')) {
      toast('目标 OSC 地址必须以 / 开头（例如 /avatar/parameters/MyMouth）', true);
      return;
    }
    const scale = Number.parseFloat(quickRuleScale);
    const packPayload = {
      id: `quick-${Date.now()}`,
      kind: 'mapping_pack',
      name: quickRuleName.trim() || '自定义映射规则',
      version: '1.0.0',
      author: '本地快速创建',
      description: `${quickRuleSource} → ${addr}`,
      rules: [
        {
          sourceParam: quickRuleSource,
          targetAddress: addr,
          scale: Number.isFinite(scale) ? clamp(scale, -10, 10) : 1.0,
          offset: 0,
          clampMin: -1,
          clampMax: 1,
          invert: false,
          asBool: quickRuleAsBool,
          boolThreshold: 0.5,
        },
      ],
    };
    setBusy(true);
    try {
      const next = await importFacePlugin(JSON.stringify(packPayload, null, 2));
      setPluginsState(next);
      if (!await pushActiveRulesToDriver(next.activeRules)) return;
      setShowQuickRule(false);
      toast(telemetryConnected ? '已载入自定义映射规则' : '已保存自定义映射规则');
    } catch (err) {
      toast(`保存规则失败：${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadTemplate = () => {
    const blob = new Blob([PLUGIN_TEMPLATE_JSON], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'xjb-face-plugin-template.json';
    a.click();
    URL.revokeObjectURL(url);
    toast('已导出插件模板 xjb-face-plugin-template.json');
  };

  const activeSourceKey = liveFt?.activeSource ?? 'none';
  const isStreamingLive = Boolean(liveFt?.enabled && activeSourceKey !== 'none');

  return (
    <div className="space-y-4">
      <HConfirmDialog open={decision !== null} title={tr(decision?.title ?? '')} description={decision?.description ?? ''}
        confirmLabel={decision?.label ?? '确认'} danger
        onClose={() => setDecision(null)} onConfirm={() => { const pending = decision; setDecision(null); pending?.run(); }} />

      {/* Main 12-column workspace */}
      <div className="grid grid-cols-12 items-start gap-4">
        {/* Left 7 columns: Live Canvas + Hardware Sources + Custom Plugin Manager */}
        <div className="col-span-12 flex flex-col gap-4 lg:col-span-7">
          {/* Card 1: 20Hz Live Eye & Face Monitor */}
          <HCard className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200/80 px-4 py-3 dark:border-white/[0.07]">
              <div className="flex items-center gap-2.5">
                <EyeIcon className="xjb-accent-label size-4" />
                <span className="text-[14px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
                  {tr('眼追面捕监视器')}
                </span>
                {liveFt?.offHeadMuted && (
                  <HBadge tone="amber">{tr('摘头显自动闭眼')}</HBadge>
                )}
              </div>

              <div className="flex items-center gap-2">
                {isStreamingLive && liveFt && (
                  <span className="xjb-val-pill rounded-md px-2 py-0.5 font-mono text-[11.5px] font-semibold tabular-nums">
                    {Number.isFinite(liveFt.oscOutHz) ? liveFt.oscOutHz.toFixed(0) : '0'} Hz ·{' '}
                    {Number.isFinite(liveFt.processLatencyMs)
                      ? liveFt.processLatencyMs.toFixed(2)
                      : '0.00'}{' '}
                    ms
                  </span>
                )}
                <HButton
                  variant="ghost"
                  size="sm"
                  disabled={!activeConfig.enabled}
                  onClick={() =>
                    void dispatchFaceUpdate(
                      { action: 'set_paused', paused: !activeConfig.paused },
                      !activeConfig.paused ? '已暂停 OSC 表情输出' : '已恢复 OSC 表情输出',
                    )
                  }
                >
                  {activeConfig.paused ? (
                    <>
                      <PlayIcon className="size-3.5" />
                      {tr('恢复输出')}
                    </>
                  ) : (
                    <>
                      <PauseIcon className="size-3.5" />
                      {tr('暂停输出')}
                    </>
                  )}
                </HButton>
                <HButton
                  variant="ghost"
                  size="sm"
                  disabled={!telemetryConnected || !activeConfig.enabled}
                  onClick={() =>
                    void dispatchFaceUpdate({ action: 'reload_avatar' }, '已重新加载当前模型 OSC 参数表')
                  }
                >
                  <ArrowPathIcon className="size-3.5" />
                  {tr('重扫模型')}
                </HButton>
              </div>
            </div>

            {/* 20 Hz Canvas */}
            <div className="relative h-[228px] w-full select-none">
              <canvas ref={canvasRef} className="block h-full w-full" />
            </div>

            {/* Avatar & OSCQuery diagnostics bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200/80 bg-zinc-50/70 px-4 py-2.5 text-[12px] text-zinc-600 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-400">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                  {tr(liveFt?.avatarName || '未检测到模型')}
                </span>
                {liveFt && liveFt.totalAvatarParams > 0 && (
                  <>
                    <HBadge tone={liveFt.matchedParams > 0 ? 'accent' : 'amber'}>
                      {tr('参数匹配')} {liveFt.matchedParams}/{liveFt.totalAvatarParams}
                    </HBadge>
                    {liveFt.enabled && liveFt.matchedParams === 0 && (
                      <HBadge tone="amber">{tr('仅原生眼追')}</HBadge>
                    )}
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-[11.5px] tabular-nums">
                {liveFt && liveFt.enabled && (
                  <span className="text-zinc-500 dark:text-zinc-400">
                    {tr('入')} {liveFt.packetsIn} {tr('· 发')} {liveFt.packetsSent}
                  </span>
                )}
                <span>
                  {activeConfig.oscOutHost}:{activeConfig.oscOutPort}
                </span>
                {liveFt && liveFt.oscQueryHttpPort > 0 && (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    OSCQuery :{liveFt.oscQueryHttpPort}
                    {tr((liveFt.oscQueryClients ?? 0) > 0 ? ` · ${liveFt.oscQueryClients} 节点` : '')}
                  </span>
                )}
              </div>
            </div>
          </HCard>

          {/* Card 2: Data Source & Tab-Scoped Options / Ports */}
          <HCard className="p-4 space-y-3">
            {(() => {
              const mode = activeConfig.sourceMode;
              const eye = activeConfig.eyeSource || 'auto';
              const face = activeConfig.faceSource || 'auto';

              const showSteamLink =
                mode === 'steamlink' || (mode === 'diy' && (eye === 'steamlink' || face === 'steamlink'));
              const showPico =
                mode === 'pico' ||
                mode === 'pico_space_pro' ||
                (mode === 'diy' &&
                  (eye === 'pico' || eye === 'pico_space_pro' || face === 'pico'));
              const showMobile =
                mode === 'mobile' || (mode === 'diy' && (eye === 'mobile' || face === 'mobile'));
              const showOscIn = mode === 'osc' || mode === 'diy';
              const showBabble = mode === 'diy';

              const fieldCount =
                2 +
                (showSteamLink ? 1 : 0) +
                (showPico ? 1 : 0) +
                (showMobile ? 2 : 0) +
                (showOscIn ? 1 : 0) +
                (showBabble ? 1 : 0);

              const gridColsCls =
                fieldCount <= 2
                  ? 'grid-cols-2'
                  : fieldCount === 3
                    ? 'grid-cols-2 sm:grid-cols-3'
                    : 'grid-cols-2 sm:grid-cols-4';

              return (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <SparklesIcon className="xjb-accent-label size-4" />
                      <span className="text-[13.5px] font-bold text-zinc-900 dark:text-zinc-100">
                        {tr('数据源与端口')}
                      </span>
                    </div>
                    {(showOscIn || showPico) && (
                      <div className="flex flex-wrap items-center gap-2">
                        {showOscIn && (
                          <span className="inline-flex items-center gap-1">
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] font-medium text-zinc-600 dark:text-zinc-300">
                              <HSwitch
                                ariaLabel="允许局域网接入插件端口"
                                checked={Boolean(activeConfig.customOscAllowLan)}
                                disabled={!activeConfig.enabled}
                                onChange={(v) =>
                                  updateConfigPatch(
                                    { customOscAllowLan: v },
                                    v ? '已允许局域网设备接入' : '已限制仅本机接入',
                                  )
                                }
                              />
                              {tr('局域网')} {activeConfig.customOscInPort || 9025}
                            </label>
                            <ControlHelp label="允许局域网接入插件端口" text="允许同一局域网内的设备向面捕插件端口发送数据。仅在可信网络下开启，关闭后只接收本机数据。" />
                          </span>
                        )}
                        {showPico && (
                          <div className="flex flex-wrap items-center gap-2">
                            {picoStatus?.parseError ? (
                              <HBadge tone="rose" dot title={tr(picoStatus.parseError)}>
                                {tr('配置异常')}
                              </HBadge>
                            ) : picoStatus && !picoStatus.installed ? (
                              <HBadge
                                tone="zinc"
                                dot
                                title={tr('未检测到 %APPDATA%\\\\PICO Connect 目录，请先安装并运行一次 PICO Connect')}
                              >
                                {tr('未检测到 PICO')}
                              </HBadge>
                            ) : picoStatus?.configured ? (
                              picoPendingRestart && picoStatus.picoRunning && !isPicoReceiving ? (
                                <HBadge
                                  tone="amber"
                                  dot
                                  title={tr('已写入并通过磁盘校验，请重启 PICO Connect 加载新配置（若退出时被覆盖请先关闭 PICO Connect 再点配置）')}
                                >
                                  {tr('已写入 · 待重启生效')}
                                </HBadge>
                              ) : (
                                <HBadge
                                  tone="emerald"
                                  dot
                                  title={`${picoStatus.path || 'PICO Connect'}${tr(
                                    isPicoReceiving
                                      ? '（正在接收 UDP 29765 数据）'
                                      : '（回读校验通过：faceTrackingTransferProtocol=2, faceTrackingMode=1）'
                                  )}`}
                                >
                                  {tr(isPicoReceiving ? '兼容协议收包中' : '已配置兼容模式')}
                                </HBadge>
                              )
                            ) : picoStatus ? (
                              <HBadge
                                tone="zinc"
                                dot
                                title={tr('当前为 PICO Connect 原生默认协议，点击右侧按钮一键开启 UDP 29765 兼容模式')}
                              >
                                {tr('默认协议')}
                              </HBadge>
                            ) : null}

                            <HButton
                              variant={picoStatus?.configured ? 'amber' : 'secondary'}
                              size="sm"
                              disabled={busy || picoBusy}
                              title={
                                tr(picoStatus?.configured
                                  ? '将 PICO Connect 面捕协议还原为默认设置（保留分辨率、码率等其他设置）'
                                  : '向 PICO Connect 写入面捕兼容协议 (UDP 29765) 并自动回读校验')
                              }
                              onClick={handleTogglePicoConnect}
                            >
                              {picoBusy ? (
                                <>
                                  <ArrowPathIcon className="size-3.5 animate-spin" />
                                  {tr(picoStatus?.configured ? '恢复校验中…' : '写入校验中…')}
                                </>
                              ) : picoStatus?.configured ? (
                                <>
                                  <ArrowUturnLeftIcon className="size-3.5" />
                                  {tr('恢复 PICO 默认')}
                                </>
                              ) : (
                                <>
                                  <CheckCircleIcon className="size-3.5" />
                                  {tr('配置 PICO Connect')}
                                </>
                              )}
                            </HButton>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <HSegmented
                    value={activeConfig.sourceMode}
                    onChange={(nextMode) =>
                      updateConfigPatch(
                        nextMode === 'diy'
                          ? { sourceMode: nextMode }
                          : { sourceMode: nextMode, eyeSource: 'auto', faceSource: 'auto' },
                        `数据源已切换为 ${
                          FACE_SOURCE_OPTIONS.find((o) => o.id === nextMode)?.label ?? nextMode
                        }`,
                      )
                    }
                    items={FACE_SOURCE_OPTIONS}
                  />

                  {isPicoSpaceProSelected && (
                    !telemetryConnected ? (
                      <div className="rounded-lg border border-amber-300/80 bg-amber-50/80 px-3 py-2 text-[12px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                        {tr('未连接 XJBHouse 驱动，仅可使用 PICO 普通面捕。使用原生眼追前请检查接收器和驱动。')}
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/70 px-3 py-2 text-[11.5px] dark:border-white/[0.07] dark:bg-white/[0.02]">
                        {!activeConfig.enabled ? (
                          <HBadge tone="zinc" dot>
                            {tr('面捕未开启')}
                          </HBadge>
                        ) : liveFt?.picoNativeEyeStreaming ? (
                          <HBadge tone="emerald" dot title={tr(liveFt.picoHookDiag || undefined)}>
                            {tr('原生眼追已连接')}
                          </HBadge>
                        ) : liveFt?.picoNativeEyeHooked ? (
                          <HBadge tone="accent" dot title={tr(liveFt.picoHookDiag || liveFt.picoHookModule || undefined)}>
                            {tr('等待眼追数据')}
                          </HBadge>
                        ) : (
                          <HBadge
                            tone="amber"
                            dot
                            title={
                              tr(liveFt?.picoHookDiag ||
                              (liveFt?.picoHookDiag === undefined
                                ? '未收到驱动诊断信息。请先重启 SteamVR，若仍无数据，请到「驱动」页检查 XJB 定位驱动。'
                                : '正在连接 PICO…'))
                            }
                          >
                            {tr('原生眼追未连接 · 使用普通面捕')}
                          </HBadge>
                        )}
                        {liveFt?.picoSteamVrEyeInjected && (
                          <HBadge tone="emerald" dot>
                            {tr('SteamVR 眼追直通已连接')}
                          </HBadge>
                        )}
                        {activeConfig.enabled &&
                          !liveFt?.picoNativeEyeStreaming &&
                          !liveFt?.picoNativeEyeHooked && (
                            <span className="w-full break-all text-xs text-amber-700 dark:text-amber-300">
                              {tr(liveFt?.picoHookDiag ||
                                (liveFt?.picoHookDiag === undefined
                                  ? '请重启 SteamVR。若仍无数据，请到「驱动」页检查 XJB 定位驱动。'
                                  : '正在连接 PICO…'))}
                            </span>
                          )}
                      </div>
                    )
                  )}

                  <div className="pt-0.5">
                    <HCollapse open={mode === 'diy'} innerClassName="pb-2.5">
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                            {tr('眼追源')}
                          </label>
                          <HSelect
                            value={eye}
                            onChange={(v) =>
                              updateConfigPatch({ eyeSource: v as FaceEyeSource }, '眼追源已更新')
                            }
                            options={EYE_SOURCE_OPTIONS}
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                            {tr('面捕源')}
                          </label>
                          <HSelect
                            value={face}
                            onChange={(v) =>
                              updateConfigPatch({ faceSource: v as FaceMouthSource }, '面捕源已更新')
                            }
                            options={FACE_SOURCE_SELECT_OPTIONS}
                          />
                        </div>
                      </div>
                    </HCollapse>

                    {/* Tab-scoped ports + common VRChat OSC / Hz output */}
                    <div className={`grid gap-2.5 ${gridColsCls}`}>
                      {showSteamLink && (
                        <div>
                          <label htmlFor="face-slPortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                            Steam Link
                          </label>
                          <HInput
                            id="face-slPortDraft"
                            value={slPortDraft}
                            onChange={setSlPortDraft}
                            mono
                            className="w-full"
                          />
                        </div>
                      )}
                      {showPico && (
                        <div>
                          <label htmlFor="face-picoPortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                            PICO UDP
                          </label>
                          <HInput
                            id="face-picoPortDraft"
                            value={picoPortDraft}
                            onChange={setPicoPortDraft}
                            mono
                            className="w-full"
                          />
                        </div>
                      )}
                      {showMobile && (
                        <>
                          <div>
                            <label htmlFor="face-liveLinkPortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                              LiveLink
                            </label>
                            <HInput
                              id="face-liveLinkPortDraft"
                              value={liveLinkPortDraft}
                              onChange={setLiveLinkPortDraft}
                              mono
                              className="w-full"
                            />
                          </div>
                          <div>
                            <label htmlFor="face-meowFacePortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                              MeowFace
                            </label>
                            <HInput
                              id="face-meowFacePortDraft"
                              value={meowFacePortDraft}
                              onChange={setMeowFacePortDraft}
                              mono
                              className="w-full"
                            />
                          </div>
                        </>
                      )}
                      {showOscIn && (
                        <div>
                          <label htmlFor="face-customPortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                            {tr(mode === 'diy' ? 'ETVR / OSC' : '插件端口')}
                          </label>
                          <HInput
                            id="face-customPortDraft"
                            value={customPortDraft}
                            onChange={setCustomPortDraft}
                            mono
                            className="w-full"
                          />
                        </div>
                      )}
                      {showBabble && (
                        <div>
                          <label htmlFor="face-babblePortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                            Babble
                          </label>
                          <HInput
                            id="face-babblePortDraft"
                            value={babblePortDraft}
                            onChange={setBabblePortDraft}
                            mono
                            className="w-full"
                          />
                        </div>
                      )}
                      <div>
                        <label htmlFor="face-oscPortDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                          VRChat OSC
                        </label>
                        <HInput
                          id="face-oscPortDraft"
                          value={oscPortDraft}
                          onChange={setOscPortDraft}
                          mono
                          className="w-full"
                        />
                      </div>
                      <div>
                        <label htmlFor="face-maxHzDraft" className="mb-1 block font-mono text-[10.5px] text-zinc-500">
                          {tr('上限帧率')}
                        </label>
                        <div className="flex gap-1.5">
                          <HInput
                            id="face-maxHzDraft"
                            value={maxHzDraft}
                            onChange={setMaxHzDraft}
                            mono
                            className="w-full min-w-0"
                          />
                          <HButton variant="secondary" size="sm" className="shrink-0" onClick={handleApplyPorts}>
                            {tr('应用')}
                          </HButton>
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              );
            })()}
          </HCard>

          {/* Card 3: Custom Plugins & Declarative Mapping Packs */}
          <HCard className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <PuzzlePieceIcon className="xjb-accent-label size-4" />
                <span className="text-[13.5px] font-bold text-zinc-900 dark:text-zinc-100">
                  {tr('面捕插件和映射规则')}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={handleFileImport}
                />
                <HButton
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ArrowUpTrayIcon className="size-3.5" />
                  {tr('导入插件 JSON')}
                </HButton>
                <HButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setShowQuickRule((v) => !v)}
                >
                  <PlusIcon className="size-3.5" />
                  {tr('快速映射规则')}
                </HButton>
                <HButton variant="ghost" size="sm" onClick={handleDownloadTemplate}>
                  <ArrowDownTrayIcon className="size-3.5" />
                  {tr('模板')}
                </HButton>
                <HButton
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void openFacePluginsDir()
                      .then(() => toast('已打开面捕插件目录'))
                      .catch((err) => toast(`打开目录失败：${String(err)}`, true))
                  }
                >
                  <FolderOpenIcon className="size-3.5" />
                  {tr('目录')}
                </HButton>
              </div>
            </div>

            {/* Built-in community preset quick installers */}
            <div className="flex flex-wrap items-center gap-2">
              {COMMUNITY_PRESET_PACKS.map((preset) => {
                const installed = pluginsState.plugins.some((p) => p.id === preset.id);
                return (
                  <HButton
                    key={preset.id}
                    variant={installed ? 'ghost' : 'secondary'}
                    size="sm"
                    disabled={busy}
                    onClick={() => void handleInstallPresetPack(preset)}
                  >
                    <PlusIcon className="size-3.5" />
                    {tr(preset.name)}
                  </HButton>
                );
              })}
            </div>

            {/* Quick rule creator */}
            <HCollapse open={showQuickRule} unmountOnExit>
              <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/80 p-3 space-y-2.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label htmlFor="face-quickRuleName" className="mb-1 block text-[11px] font-medium text-zinc-500">
                      {tr('规则包名称')}
                    </label>
                    <HInput id="face-quickRuleName"
                      value={quickRuleName}
                      onChange={setQuickRuleName}
                      placeholder={tr('例如：猫耳挑眉联动')}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-zinc-500">
                      {tr('源 UE v2 表情参数')}
                    </label>
                    <HSelect
                      value={quickRuleSource}
                      onChange={setQuickRuleSource}
                      options={COMMON_UE_PARAMS}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <div className="sm:col-span-6">
                    <label htmlFor="face-quickRuleTarget" className="mb-1 block text-[11px] font-medium text-zinc-500">
                      {tr('目标 VRChat OSC 地址')}
                    </label>
                    <HInput id="face-quickRuleTarget"
                      value={quickRuleTarget}
                      onChange={setQuickRuleTarget}
                      mono
                      className="w-full"
                      placeholder="/avatar/parameters/MyCustomParam"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="face-quickRuleScale" className="mb-1 block text-[11px] font-medium text-zinc-500">{tr('倍率')}</label>
                    <HInput id="face-quickRuleScale"
                      value={quickRuleScale}
                      onChange={setQuickRuleScale}
                      mono
                      className="w-full"
                    />
                  </div>
                  <div className="flex items-end justify-between gap-2 sm:col-span-4">
                    <span className="inline-flex items-center gap-1">
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] whitespace-nowrap text-zinc-600 dark:text-zinc-300">
                        <HSwitch ariaLabel="输出开关值" checked={quickRuleAsBool} onChange={setQuickRuleAsBool} />
                        {tr('输出开关值')}
                      </label>
                      <ControlHelp label="输出开关值" text="达到 0.5 时输出开，低于 0.5 时输出关。关闭此选项可输出连续数值。" />
                    </span>
                    <HButton
                      variant="primary"
                      size="sm"
                      className="shrink-0 whitespace-nowrap"
                      disabled={busy}
                      onClick={handleQuickRuleSave}
                    >
                      {tr('保存')}
                    </HButton>
                  </div>
                </div>
              </div>
            </HCollapse>

            {/* Plugin list */}
            {pluginsState.plugins.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-300/80 px-4 py-4 text-center text-[12.5px] text-zinc-500 dark:border-white/[0.1] dark:text-zinc-400">
                {tr('暂无自定义插件')}
              </div>
            ) : (
              <div className="space-y-2">
                {pluginsState.plugins.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/70 px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.025]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">
                          {p.kind === 'mapping_pack' && (p.id === 'demo-ear-perk' || COMMUNITY_PRESET_PACKS.some(preset => preset.id === p.id)) ? tr(p.name) : p.name}
                        </span>
                        <span className="font-mono text-[11px] text-zinc-400">v{p.version}</span>
                        <HBadge tone={p.kind === 'mapping_pack' ? 'accent' : 'sky'}>
                          {tr(p.kind === 'mapping_pack'
                            ? `映射包 · ${p.ruleCount} 规则`
                            : p.running
                              ? `PID ${p.pid ?? ''}`
                              : '外部插件')}
                        </HBadge>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <ControlHelp
                        label={`启用 ${p.name}`}
                        text={p.kind === 'mapping_pack'
                          ? '按这个映射包的规则，将面捕数据转换成模型参数。'
                          : '启用时会先请你确认运行外部程序。请核对程序路径，并仅使用可信插件。'}
                      />
                      <HSwitch
                        checked={p.enabled}
                        disabled={busy}
                        ariaLabel={`启用 ${p.name}`}
                        onChange={(v) => {
                          if (!v || p.kind !== 'process_plugin') { void handleTogglePlugin(p.id, v); return; }
                          const port = String(activeConfig.customOscInPort || 9025);
                          const args = (p.args ?? []).map((a) => String(a).split('{host}').join('127.0.0.1').split('{port}').join(port));
                          setDecision({ title: '运行外部面捕插件', description: `${p.executable}　参数 ${JSON.stringify(args)}。程序将以当前用户权限运行。`,
                            label: '运行本次', run: () => void handleTogglePlugin(p.id, true, p.revision) });
                        }}
                      />
                      <button
                        type="button"
                        disabled={busy}
                        title={tr('移除插件')}
                        onClick={() => setDecision({ title: '移除面捕插件', description: p.name, label: '移除', run: () => void handleRemovePlugin(p.id, p.name) })}
                        className="rounded-lg p-1.5 text-zinc-400 transition-colors hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <TrashIcon className="size-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </HCard>
        </div>

        {/* Right 5 columns: Collapsible Terminal-Craft Tuning & Range Inspector */}
        <div className="col-span-12 flex flex-col gap-4 lg:col-span-5">
          {(() => {
            const enabledRegionCount = FACE_REGION_ITEMS.reduce(
              (acc, item) => acc + (resolvedTuning[item.key] ? 1 : 0),
              0,
            );
            const currentRanges = sanitizeShapeRanges(resolvedTuning.shapeRanges);
            const customRangeCount = Object.keys(currentRanges).length;
            const eyeRangeItems = SHAPE_RANGE_ITEMS.filter((i) => i.group === 'eye');
            const faceRangeItems = SHAPE_RANGE_ITEMS.filter((i) => i.group === 'face');

            const scopeBadgeText =
              tuningScope === 'avatar' && currentAvatarId
                ? hasAvatarOverride
                  ? '当前模型 · 已定制'
                  : '当前模型'
                : '全局默认';

            const s01Summary = activeConfig.enabled
              ? activeConfig.eyeEnabled && activeConfig.faceEnabled
                ? '已启用 · 眼+面'
                : activeConfig.eyeEnabled
                  ? '已启用 · 仅眼追'
                  : activeConfig.faceEnabled
                    ? '已启用 · 仅面捕'
                    : '已启用'
              : '已关闭';

            const renderRangeList = (items: ShapeRangeItemDef[]) => (
              <div className="space-y-2.5">
                {items.map((item) => {
                  const r = currentRanges[item.key];
                  const mn = r ? r.min : item.lo;
                  const mx = r ? r.max : item.hi;
                  return (
                    <ShapeRangeRow
                      key={item.key}
                      item={item}
                      minVal={mn}
                      maxVal={mx}
                      disabled={!activeConfig.enabled}
                      onChange={(nextMin, nextMax) => {
                        const nextRanges = buildNextShapeRanges(
                          currentRanges,
                          item.key,
                          nextMin,
                          nextMax,
                          item.lo,
                          item.hi,
                        );
                        setDraftTuning({ ...resolvedTuning, shapeRanges: nextRanges });
                      }}
                      onCommit={(nextMin, nextMax) => {
                        const nextRanges = buildNextShapeRanges(
                          currentRanges,
                          item.key,
                          nextMin,
                          nextMax,
                          item.lo,
                          item.hi,
                        );
                        commitTuningPatch({ shapeRanges: nextRanges });
                      }}
                      onReset={() => {
                        const nextRanges = buildNextShapeRanges(
                          currentRanges,
                          item.key,
                          item.lo,
                          item.hi,
                          item.lo,
                          item.hi,
                        );
                        commitTuningPatch({ shapeRanges: nextRanges });
                      }}
                    />
                  );
                })}
              </div>
            );

            return (
              <HCard className="p-3.5 space-y-2.5">
                {/* 01 · Master switches & output strategy */}
                <FaceAccordion
                  title={tr('01 · 眼追和面捕')}
                  summary={s01Summary}
                  summaryAccent={activeConfig.enabled}
                  open={openSections.s01}
                  onToggle={() => toggleSection('s01')}
                >
                  <div className="space-y-1.5">
                    <HSwitchRow
                      label="启用眼追和面捕"
                      help="控制 XJBHouse 的内置眼追和面捕。开启后可分别选择要跟踪的部位。"
                      accent
                      checked={activeConfig.enabled}
                      onChange={(v) =>
                        updateConfigPatch(
                          { enabled: v },
                          v ? '已启用眼追和面捕' : '已关闭眼追和面捕',
                        )
                      }
                    />

                    <div className="grid grid-cols-2 gap-x-4 border-y border-zinc-200/70 py-1.5 dark:border-white/[0.06]">
                      <HSwitchRow
                        label="眼球追踪"
                        help="跟踪视线和眨眼。只想使用嘴部等表情时可以关闭。"
                        checked={activeConfig.eyeEnabled}
                        disabled={!activeConfig.enabled}
                        onChange={(v) => updateConfigPatch({ eyeEnabled: v })}
                      />
                      <HSwitchRow
                        label="面部表情"
                        help="跟踪眉毛、脸颊、嘴巴和舌头。只想使用眼追时可以关闭。"
                        checked={activeConfig.faceEnabled}
                        disabled={!activeConfig.enabled}
                        onChange={(v) => updateConfigPatch({ faceEnabled: v })}
                      />
                    </div>

                    <HSwitchRow
                      label="摘下头显后闭眼"
                      help="头显进入空闲或待机状态后，让模型闭眼，并将其他表情归零。"
                      checked={activeConfig.autoCloseOnOffHead}
                      disabled={!activeConfig.enabled}
                      onChange={(v) => updateConfigPatch({ autoCloseOnOffHead: v })}
                    />
                    <HSwitchRow
                      label="同步 VRChat 原生眼追"
                      help="向 VRChat 发送原生视线和闭眼数据。没有配置面捕的模型也可以用。"
                      checked={activeConfig.sendVrcNativeEye}
                      disabled={!activeConfig.enabled}
                      onChange={(v) => updateConfigPatch({ sendVrcNativeEye: v })}
                    />
                    {isPicoSpaceProSelected && (
                      <HSwitchRow
                        label="SteamVR 眼追直通"
                        help="将 Pico Space Pro 的原生视线数据直接传给 SteamVR，供支持眼追的应用使用。"
                        checked={activeConfig.picoSteamVrEyeGaze !== false}
                        disabled={!activeConfig.enabled}
                        onChange={(v) =>
                          updateConfigPatch(
                            { picoSteamVrEyeGaze: v },
                            v ? '已开启 SteamVR 原生眼追直通' : '已关闭 SteamVR 原生眼追直通',
                          )
                        }
                      />
                    )}
                    <HSwitchRow
                      label="UE v2 二进制同步"
                      help="适用于支持 UE v2 二进制参数的模型。额外发送用于同步给其他玩家的表情数据，本地表情照常输出。"
                      checked={activeConfig.binaryEncoding}
                      disabled={!activeConfig.enabled}
                      onChange={(v) => updateConfigPatch({ binaryEncoding: v })}
                    />
                    <HSwitchRow
                      label="按模型保存设置"
                      help="为不同模型分别保存表情参数。再次使用同一模型时会加载它的设置。"
                      checked={activeConfig.usePerAvatarConfig}
                      disabled={!activeConfig.enabled}
                      onChange={(v) => updateConfigPatch({ usePerAvatarConfig: v })}
                    />
                  </div>
                </FaceAccordion>

                {/* 02 · Sensitivity & 1€ Smoothing */}
                <FaceAccordion
                  title={tr('02 · 灵敏度与平滑')}
                  summary={scopeBadgeText}
                  summaryAccent={tuningScope === 'avatar' && hasAvatarOverride}
                  open={openSections.s02}
                  onToggle={() => toggleSection('s02')}
                >
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <HSegmented
                        value={tuningScope}
                        disabled={!currentAvatarId || !activeConfig.usePerAvatarConfig}
                        onChange={(v) => {
                          setDraftTuning(null);
                          setTuningScope(v);
                        }}
                        items={[
                          { id: 'global', label: '全局默认配置' },
                          {
                            id: 'avatar',
                            label: currentAvatarId
                              ? `当前模型${hasAvatarOverride ? '（已定制）' : ''}`
                              : '当前模型（未检测）',
                          },
                        ]}
                      />
                      <div className="flex items-center gap-1">
                        {tuningScope === 'avatar' && hasAvatarOverride && (
                          <HButton
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void dispatchFaceUpdate(
                                { action: 'clear_avatar_override', avatarId: currentAvatarId },
                                '已清除当前模型独立配置，回退全局默认',
                              )
                            }
                          >
                            {tr('清除覆盖')}
                          </HButton>
                        )}
                        <HButton
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            void dispatchFaceUpdate(
                              {
                                action: 'reset_tuning',
                                scope: tuningScope,
                                avatarId: currentAvatarId,
                              },
                              '已恢复默认灵敏度参数',
                            )
                          }
                        >
                          {tr('恢复默认')}
                        </HButton>
                      </div>
                    </div>

                    {/* Sliders (2-column compact precision matrix, driven by shared FACE_TUNING_SLIDER_SPECS) */}
                    <div className="grid grid-cols-1 gap-x-4 gap-y-2.5 pt-1 sm:grid-cols-2">
                      {FACE_TUNING_SLIDER_SPECS.map((spec) => (
                        <HSlider
                          key={spec.key}
                          label={spec.label}
                          help={spec.help}
                          value={Math.round(resolvedTuning[spec.key] * spec.scale)}
                          min={spec.min}
                          max={spec.max}
                          step={spec.step}
                          unit={spec.unit}
                          disabled={!activeConfig.enabled}
                          onChange={(v) =>
                            setDraftTuning({ ...resolvedTuning, [spec.key]: v / spec.scale })
                          }
                          onCommit={(v) => commitTuningPatch({ [spec.key]: v / spec.scale })}
                        />
                      ))}
                    </div>
                  </div>
                </FaceAccordion>

                {/* 03 · 6 Anatomical Region Toggles */}
                <FaceAccordion
                  title={tr('03 · 表情分区')}
                  summary={`${enabledRegionCount}/6 开启`}
                  summaryAccent={enabledRegionCount < 6}
                  open={openSections.s03}
                  onToggle={() => toggleSection('s03')}
                >
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {FACE_REGION_ITEMS.map((item) => {
                      const on = Boolean(resolvedTuning[item.key]);
                      return (
                        <button
                          key={item.key}
                          type="button"
                          disabled={!activeConfig.enabled}
                          onClick={() =>
                            commitTuningPatch({ [item.key]: !on } as Partial<FaceTuningParams>)
                          }
                          className={`flex items-center justify-center rounded-lg border px-2.5 py-2 text-center transition-all ${
                            on
                              ? 'xjb-accent-chip font-semibold'
                              : 'border-zinc-200/80 bg-zinc-100/60 text-zinc-400 line-through dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-500'
                          } ${!activeConfig.enabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'}`}
                        >
                          <span className="text-[12px]">{tr(item.label)}</span>
                        </button>
                      );
                    })}
                  </div>
                </FaceAccordion>

                {/* 04 · Per-Shape Output Travel Clamp (Min / Max) */}
                <FaceAccordion
                  title={tr('04 · 表情范围')}
                  summary={customRangeCount > 0 ? `已限制 ${customRangeCount} 项` : '默认范围'}
                  summaryAccent={customRangeCount > 0}
                  open={openSections.s04}
                  onToggle={() => toggleSection('s04')}
                >
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <HBadge tone="zinc">{tr(scopeBadgeText)}</HBadge>
                      {customRangeCount > 0 && (
                        <HButton
                          variant="ghost"
                          size="sm"
                          disabled={!activeConfig.enabled}
                          onClick={() =>
                            commitTuningPatch({ shapeRanges: {} }, '已重置表情范围')
                          }
                        >
                          {tr('重置全部范围')}
                        </HButton>
                      )}
                    </div>

                    <div className="space-y-2">
                      <span className="block font-mono text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                        {tr('眼部范围')}
                      </span>
                      {renderRangeList(eyeRangeItems)}
                    </div>

                    <div className="space-y-2 border-t border-zinc-200/70 pt-2.5 dark:border-white/[0.06]">
                      <span className="block font-mono text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                        {tr('面部范围')}
                      </span>
                      {renderRangeList(faceRangeItems)}
                    </div>
                  </div>
                </FaceAccordion>
              </HCard>
            );
          })()}
        </div>
      </div>
    </div>
  );
}
