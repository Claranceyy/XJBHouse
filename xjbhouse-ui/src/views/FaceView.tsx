import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  ExclamationTriangleIcon,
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
  callBridge,
  configurePicoConnectFaceTracking,
  facePluginId,
  importFacePlugin,
  listFacePlugins,
  openFacePluginsDir,
  removeFacePlugin,
  sendTelemetryCmd,
  setFacePluginEnabled,
} from '../backend';
import {
  HBadge,
  HButton,
  HCard,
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
  FaceSourceMode,
  FaceTrackingConfig,
  FaceTrackingState,
  FaceTuningParams,
  TelemetryState,
} from '../types';

const DEFAULT_TUNING: FaceTuningParams = {
  eyeSmoothing: 0.25,
  faceSmoothing: 0.12,
  blinkSensitivity: 1.0,
  gazeScaleX: 1.0,
  gazeScaleY: 1.0,
  gazeOffsetY: 0.0,
  jawGain: 1.0,
  mouthGain: 1.0,
  browGain: 1.0,
  cheekGain: 1.0,
  tongueGain: 1.0,
  deadband: 0.005,
  regionEyeGaze: true,
  regionEyeLid: true,
  regionBrow: true,
  regionCheek: true,
  regionMouth: true,
  regionTongue: true,
};

const DEFAULT_CONFIG: FaceTrackingConfig = {
  enabled: false,
  eyeEnabled: true,
  faceEnabled: true,
  sourceMode: 'auto',
  eyeSource: 'auto',
  faceSource: 'auto',
  oscOutHost: '127.0.0.1',
  oscOutPort: 9000,
  steamLinkPort: 9015,
  picoPort: 29765,
  customOscInPort: 9025,
  liveLinkPort: 11111,
  meowFacePort: 21412,
  babblePort: 8888,
  customOscAllowLan: false,
  sendVrcNativeEye: true,
  autoCloseOnOffHead: true,
  binaryEncoding: true,
  usePerAvatarConfig: true,
  paused: false,
  maxSendHz: 90,
  globalTuning: { ...DEFAULT_TUNING },
  avatarOverrides: {},
  customRules: [],
};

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

const SOURCE_OPTIONS: Array<{ id: FaceSourceMode; label: string }> = [
  { id: 'auto', label: '自动识别' },
  { id: 'vd', label: 'VD' },
  { id: 'steamlink', label: 'Steam Link' },
  { id: 'pico', label: 'PICO' },
  { id: 'mobile', label: '手机面捕' },
  { id: 'diy', label: 'DIY 混搭' },
  { id: 'osc', label: 'OSC 插件' },
];

const EYE_SOURCE_OPTIONS: Array<{ value: FaceEyeSource; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'vd', label: 'Virtual Desktop' },
  { value: 'steamlink', label: 'Steam Link' },
  { value: 'pico', label: 'PICO Connect' },
  { value: 'mobile', label: '手机' },
  { value: 'etvr', label: 'EyeTrackVR' },
  { value: 'osc', label: 'OSC 插件' },
  { value: 'none', label: '关闭' },
];

const FACE_SOURCE_OPTIONS: Array<{ value: FaceMouthSource; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'vd', label: 'Virtual Desktop' },
  { value: 'steamlink', label: 'Steam Link' },
  { value: 'pico', label: 'PICO Connect' },
  { value: 'mobile', label: '手机' },
  { value: 'babble', label: 'Project Babble' },
  { value: 'osc', label: 'OSC 插件' },
  { value: 'none', label: '关闭' },
];

const SOURCE_LABELS: Record<string, string> = {
  none: '待机等待数据',
  vd: 'Virtual Desktop',
  steamlink: 'Steam Link OSC',
  pico: 'PICO Connect UDP',
  livelink: 'iPhone LiveLinkFace',
  meowface: 'Android MeowFace',
  babble: 'Project Babble',
  etvr: 'EyeTrackVR',
  osc: 'OSC / ETVR 总线',
};

const SHORT_SOURCE_LABELS: Record<string, string> = {
  vd: 'VD',
  steamlink: 'Steam Link',
  pico: 'PICO',
  livelink: 'LiveLink',
  meowface: 'MeowFace',
  babble: 'Babble',
  etvr: 'ETVR',
  osc: 'OSC/ETVR',
};

function formatActiveSourceLabel(key: string): string {
  if (!key || key === 'none') return SOURCE_LABELS.none;
  if (key.includes('+')) {
    const [e, f] = key.split('+');
    return `眼:${SHORT_SOURCE_LABELS[e] || e} + 嘴:${SHORT_SOURCE_LABELS[f] || f}`;
  }
  return SOURCE_LABELS[key] || key;
}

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

const REGION_ITEMS: Array<{ key: keyof FaceTuningParams; label: string }> = [
  { key: 'regionEyeGaze', label: '眼动视线' },
  { key: 'regionEyeLid', label: '眼睑眨眼' },
  { key: 'regionBrow', label: '眉毛表情' },
  { key: 'regionCheek', label: '脸颊鼻翼' },
  { key: 'regionMouth', label: '嘴唇下巴' },
  { key: 'regionTongue', label: '舌头追踪' },
];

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

function mergeFaceConfig(cfg: Partial<FaceTrackingConfig> | null | undefined): FaceTrackingConfig {
  if (!cfg || typeof cfg !== 'object') return DEFAULT_CONFIG;
  const rawOverrides =
    cfg.avatarOverrides && typeof cfg.avatarOverrides === 'object' ? cfg.avatarOverrides : {};
  const mergedOverrides: Record<string, FaceTuningParams> = {};
  for (const [k, v] of Object.entries(rawOverrides)) {
    if (v && typeof v === 'object') {
      mergedOverrides[k] = { ...DEFAULT_TUNING, ...v };
    }
  }
  return {
    ...DEFAULT_CONFIG,
    ...cfg,
    globalTuning: {
      ...DEFAULT_TUNING,
      ...(cfg.globalTuning && typeof cfg.globalTuning === 'object' ? cfg.globalTuning : {}),
    },
    avatarOverrides: {
      ...DEFAULT_CONFIG.avatarOverrides,
      ...mergedOverrides,
    },
    customRules: Array.isArray(cfg.customRules) ? cfg.customRules : [],
  };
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
  const [savedConfig, setSavedConfig] = useState<FaceTrackingConfig>(DEFAULT_CONFIG);
  const [pluginsState, setPluginsState] = useState<FacePluginBundleState>({
    pluginsDir: '',
    plugins: [],
    activeRules: [],
  });
  const [tuningScope, setTuningScope] = useState<'global' | 'avatar'>('global');
  const [draftTuning, setDraftTuning] = useState<FaceTuningParams | null>(null);
  const [busy, setBusy] = useState(false);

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

  // If user switches away from an avatar or avatar clears, fall back to global scope cleanly
  useEffect(() => {
    if (tuningScope === 'avatar' && !currentAvatarId) {
      setTuningScope('global');
    }
  }, [tuningScope, currentAvatarId]);

  const resolvedTuning: FaceTuningParams = useMemo(() => {
    if (draftTuning) return draftTuning;
    if (tuningScope === 'avatar' && currentAvatarId && activeConfig.avatarOverrides[currentAvatarId]) {
      return activeConfig.avatarOverrides[currentAvatarId];
    }
    return activeConfig.globalTuning;
  }, [draftTuning, tuningScope, currentAvatarId, activeConfig]);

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
    void callBridge<FaceTrackingConfig>('facetracking.get_saved_config').then((cfg) => {
      if (mounted && epoch === configEpoch.current && cfg) setSavedConfig(mergeFaceConfig(cfg));
    }).catch((err) => { if (mounted) toast(String(err), true); });
    return () => { mounted = false; };
  }, [telemetryConnected, toast]);

  useEffect(() => {
    let mounted = true;
    void listFacePlugins().then((ps) => { if (mounted) setPluginsState(ps); })
      .catch((err) => { if (mounted) toast(String(err), true); });
    return () => { mounted = false; };
  }, [toast]);

  // Unified dispatcher: live SteamVR driver command when connected, offline bridge persistence when closed
  const dispatchFaceUpdate = useCallback(
    async (payload: Record<string, unknown>, successMsg?: string) => {
      try {
        if (telemetryConnected) {
          await sendTelemetryCmd({ cmd: 'faceTracking', ...payload }, true);
        } else {
          const updated = await callBridge<FaceTrackingConfig>(
            'facetracking.update_saved_config',
            payload,
          );
          if (updated && typeof updated === 'object') {
            ++configEpoch.current;
            setSavedConfig(mergeFaceConfig(updated));
          }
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
      const scope = tuningScope === 'avatar' && currentAvatarId ? 'avatar' : 'global';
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
    [tuningScope, currentAvatarId, dispatchFaceUpdate],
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

  // 20 Hz direct canvas rendering via subscribeTelemetry (zero React tree re-renders)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rgbStr = accentRgb ? accentRgb.join(', ') : isDark ? '82, 148, 255' : '24, 24, 27';

    const renderFrame = (st: TelemetryState | null) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pw = Math.round(rect.width * dpr);
      const ph = Math.round(rect.height * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.save();
      ctx.scale(dpr, dpr);
      const ft = telemetryConnected ? st?.faceTracking : null;
      const preview = ft?.preview ?? EMPTY_PREVIEW;
      const active = Boolean(ft?.enabled && (ft.eyeValid || ft.faceValid));
      drawFaceHud(
        ctx,
        rect.width,
        rect.height,
        preview,
        isDark,
        rgbStr,
        active,
        Boolean(ft?.offHeadMuted),
      );
      ctx.restore();
    };

    renderFrame(liveStateRef.current);
    const unsub = subscribeTelemetry(() => renderFrame(liveStateRef.current));
    const onResize = () => renderFrame(liveStateRef.current);
    window.addEventListener('resize', onResize);

    return () => {
      unsub();
      window.removeEventListener('resize', onResize);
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
      '端口与帧率配置已保存并持久化',
    );
  };

  const handleConfigurePicoConnect = async () => {
    setBusy(true);
    try {
      const res = await configurePicoConnectFaceTracking();
      toast(res.message);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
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
      <HConfirmDialog open={decision !== null} title={decision?.title ?? ''} description={decision?.description ?? ''}
        confirmLabel={decision?.label ?? '确认'} danger
        onClose={() => setDecision(null)} onConfirm={() => { const pending = decision; setDecision(null); pending?.run(); }} />
      {/* VRCFT conflict banner */}
      {liveFt?.vrcftConflict && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-2.5 text-[13px] text-amber-800 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-500" />
            <span>
              检测到 <strong>VRCFaceTracking.exe</strong> 正在同时运行，可能争抢 VRChat OSC 9000
              端口导致表情抖动或抽搐。建议关闭 VRCFT，由 XJBHouse 驱动直通接管。
            </span>
          </div>
          <HBadge tone="amber" dot>
            端口冲突告警
          </HBadge>
        </div>
      )}
      {liveFt?.lastError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-400/40 bg-rose-500/10 px-4 py-2.5 text-[13px] text-rose-800 dark:border-rose-400/35 dark:bg-rose-500/15 dark:text-rose-200">
          <div className="flex items-center gap-2">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-rose-500" />
            <span>面捕输入端口异常：{liveFt.lastError}（可在下方修改对应端口避免冲突）</span>
          </div>
          <HBadge tone="rose" dot>
            端口占用
          </HBadge>
        </div>
      )}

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
                  眼追面捕监视器
                </span>
                <HBadge
                  tone={
                    !activeConfig.enabled || !telemetryConnected
                      ? 'zinc'
                      : liveFt?.paused
                        ? 'amber'
                        : isStreamingLive
                          ? 'emerald'
                          : 'sky'
                  }
                  dot
                >
                  {!activeConfig.enabled
                    ? '未启用'
                    : !telemetryConnected
                      ? steamvrRunning
                        ? '等待遥测'
                        : '离线配置'
                      : liveFt?.paused
                        ? '输出已暂停'
                        : formatActiveSourceLabel(activeSourceKey)}
                </HBadge>
                {liveFt?.offHeadMuted && (
                  <HBadge tone="amber">摘头显自动闭眼</HBadge>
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
                      恢复输出
                    </>
                  ) : (
                    <>
                      <PauseIcon className="size-3.5" />
                      暂停输出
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
                  重扫模型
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
                  {liveFt?.avatarName || '未检测到模型'}
                </span>
                {liveFt && liveFt.totalAvatarParams > 0 && (
                  <>
                    <HBadge tone={liveFt.matchedParams > 0 ? 'accent' : 'amber'}>
                      参数匹配 {liveFt.matchedParams}/{liveFt.totalAvatarParams}
                    </HBadge>
                    {liveFt.binaryParams > 0 && (
                      <HBadge tone="sky">{liveFt.binaryParams} 二进制</HBadge>
                    )}
                    {liveFt.enabled && liveFt.matchedParams === 0 && (
                      <HBadge tone="amber">仅原生眼追</HBadge>
                    )}
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-[11.5px] tabular-nums">
                {liveFt && liveFt.enabled && (
                  <span className="text-zinc-500 dark:text-zinc-400">
                    入 {liveFt.packetsIn} · 发 {liveFt.packetsSent}
                  </span>
                )}
                <span>
                  {activeConfig.oscOutHost}:{activeConfig.oscOutPort}
                </span>
                {liveFt && liveFt.oscQueryHttpPort > 0 && (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    OSCQuery :{liveFt.oscQueryHttpPort}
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
                mode === 'pico' || (mode === 'diy' && (eye === 'pico' || face === 'pico'));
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
                        数据源与端口
                      </span>
                    </div>
                    {(showOscIn || showPico) && (
                      <div className="flex items-center gap-3">
                        {showOscIn && (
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
                            局域网 9025
                          </label>
                        )}
                        {showPico && (
                          <HButton
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={handleConfigurePicoConnect}
                          >
                            配置 PICO Connect
                          </HButton>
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
                        `数据源已切换为 ${nextMode}`,
                      )
                    }
                    items={SOURCE_OPTIONS}
                  />

                  <div className="space-y-2.5 pt-0.5">
                    {mode === 'diy' && (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                            眼追源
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
                            面捕源
                          </label>
                          <HSelect
                            value={face}
                            onChange={(v) =>
                              updateConfigPatch({ faceSource: v as FaceMouthSource }, '面捕源已更新')
                            }
                            options={FACE_SOURCE_OPTIONS}
                          />
                        </div>
                      </div>
                    )}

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
                            {mode === 'diy' ? 'ETVR / OSC' : '插件端口'}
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
                          上限帧率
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
                            应用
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
                  自定义面捕插件与映射规则包
                </span>
                <HBadge tone="accent">{pluginsState.plugins.length} 已安装</HBadge>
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
                  导入插件 JSON
                </HButton>
                <HButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setShowQuickRule((v) => !v)}
                >
                  <PlusIcon className="size-3.5" />
                  快速映射规则
                </HButton>
                <HButton variant="ghost" size="sm" onClick={handleDownloadTemplate}>
                  <ArrowDownTrayIcon className="size-3.5" />
                  模板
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
                  目录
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
                    {preset.name}
                  </HButton>
                );
              })}
            </div>

            {/* Quick rule creator */}
            {showQuickRule && (
              <div className="rounded-xl border border-zinc-200/90 bg-zinc-50/80 p-3 space-y-2.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label htmlFor="face-quickRuleName" className="mb-1 block text-[11px] font-medium text-zinc-500">
                      规则包名称
                    </label>
                    <HInput id="face-quickRuleName"
                      value={quickRuleName}
                      onChange={setQuickRuleName}
                      placeholder="例如：猫耳挑眉联动"
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-zinc-500">
                      源 UE v2 表情参数
                    </label>
                    <HSelect
                      value={quickRuleSource}
                      onChange={setQuickRuleSource}
                      options={COMMON_UE_PARAMS}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <div className="sm:col-span-7">
                    <label htmlFor="face-quickRuleTarget" className="mb-1 block text-[11px] font-medium text-zinc-500">
                      目标 VRChat OSC 地址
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
                    <label htmlFor="face-quickRuleScale" className="mb-1 block text-[11px] font-medium text-zinc-500">倍率</label>
                    <HInput id="face-quickRuleScale"
                      value={quickRuleScale}
                      onChange={setQuickRuleScale}
                      mono
                      className="w-full"
                    />
                  </div>
                  <div className="flex items-end justify-between gap-2 sm:col-span-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 pb-1.5 text-[12px] text-zinc-600 dark:text-zinc-300">
                      <HSwitch ariaLabel="布尔输出" checked={quickRuleAsBool} onChange={setQuickRuleAsBool} />
                      布尔输出
                    </label>
                    <HButton variant="primary" size="sm" disabled={busy} onClick={handleQuickRuleSave}>
                      保存
                    </HButton>
                  </div>
                </div>
              </div>
            )}

            {/* Plugin list */}
            {pluginsState.plugins.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-300/80 px-4 py-4 text-center text-[12.5px] text-zinc-500 dark:border-white/[0.1] dark:text-zinc-400">
                暂无自定义插件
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
                          {p.name}
                        </span>
                        <span className="font-mono text-[11px] text-zinc-400">v{p.version}</span>
                        <HBadge tone={p.kind === 'mapping_pack' ? 'accent' : 'sky'}>
                          {p.kind === 'mapping_pack'
                            ? `映射包 · ${p.ruleCount} 规则`
                            : p.running
                              ? `PID ${p.pid ?? ''}`
                              : '外部插件'}
                        </HBadge>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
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
                        title="移除插件"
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

        {/* Right 5 columns: Terminal-Craft Tuning & Persistence Inspector */}
        <div className="col-span-12 flex flex-col gap-4 lg:col-span-5">
          <HCard className="p-4 space-y-4">
            {/* Master switches */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 pb-1">
                <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                  01 · 驱动级开关与输出策略
                </span>
                <HBadge tone={activeConfig.enabled ? 'emerald' : 'zinc'} dot>
                  {activeConfig.enabled ? '已自动持久化' : '待启用'}
                </HBadge>
              </div>

              <HSwitchRow
                label="启用内置眼追面捕引擎"
                accent
                checked={activeConfig.enabled}
                onChange={(v) =>
                  updateConfigPatch(
                    { enabled: v },
                    v ? '已启用驱动内置眼追面捕引擎' : '已关闭内置眼追面捕引擎',
                  )
                }
              />

              <div className="grid grid-cols-2 gap-x-4 border-y border-zinc-200/70 py-1.5 dark:border-white/[0.06]">
                <HSwitchRow
                  label="眼球追踪"
                  checked={activeConfig.eyeEnabled}
                  disabled={!activeConfig.enabled}
                  onChange={(v) => updateConfigPatch({ eyeEnabled: v })}
                />
                <HSwitchRow
                  label="面部表情"
                  checked={activeConfig.faceEnabled}
                  disabled={!activeConfig.enabled}
                  onChange={(v) => updateConfigPatch({ faceEnabled: v })}
                />
              </div>

              <HSwitchRow
                label="摘下头显自动闭眼归零"
                checked={activeConfig.autoCloseOnOffHead}
                disabled={!activeConfig.enabled}
                onChange={(v) => updateConfigPatch({ autoCloseOnOffHead: v })}
              />
              <HSwitchRow
                label="同步 VRChat 原生眼追"
                checked={activeConfig.sendVrcNativeEye}
                disabled={!activeConfig.enabled}
                onChange={(v) => updateConfigPatch({ sendVrcNativeEye: v })}
              />
              <HSwitchRow
                label="UE v2 二进制压缩编码"
                checked={activeConfig.binaryEncoding}
                disabled={!activeConfig.enabled}
                onChange={(v) => updateConfigPatch({ binaryEncoding: v })}
              />
              <HSwitchRow
                label="按当前模型记住独立配置"
                checked={activeConfig.usePerAvatarConfig}
                disabled={!activeConfig.enabled}
                onChange={(v) => updateConfigPatch({ usePerAvatarConfig: v })}
              />
            </div>

            {/* Scope switcher + Reset */}
            <div className="space-y-2.5 border-t border-zinc-200/70 pt-3.5 dark:border-white/[0.07]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                  02 · 灵敏度与 1€ 平滑调校
                </span>
                <div className="flex items-center gap-1.5">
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
                      清除覆盖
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
                    恢复默认
                  </HButton>
                </div>
              </div>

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

              {/* Sliders (2-column compact precision matrix) */}
              <div className="grid grid-cols-1 gap-x-4 gap-y-2.5 pt-1 sm:grid-cols-2">
                <HSlider
                  label="眼球 1€ 平滑"
                  value={Math.round(resolvedTuning.eyeSmoothing * 100)}
                  min={0}
                  max={100}
                  step={1}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, eyeSmoothing: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ eyeSmoothing: v / 100 })}
                />
                <HSlider
                  label="面捕 1€ 平滑"
                  value={Math.round(resolvedTuning.faceSmoothing * 100)}
                  min={0}
                  max={100}
                  step={1}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, faceSmoothing: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ faceSmoothing: v / 100 })}
                />
                <HSlider
                  label="眨眼灵敏度"
                  value={Math.round(resolvedTuning.blinkSensitivity * 100)}
                  min={50}
                  max={200}
                  step={5}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, blinkSensitivity: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ blinkSensitivity: v / 100 })}
                />
                <HSlider
                  label="视线水平幅度"
                  value={Math.round(resolvedTuning.gazeScaleX * 100)}
                  min={50}
                  max={200}
                  step={5}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, gazeScaleX: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ gazeScaleX: v / 100 })}
                />
                {([['gazeScaleY', '视线垂直幅度'], ['browGain', '眉部增益'],
                  ['cheekGain', '脸颊增益'], ['tongueGain', '舌部增益']] as const).map(([key, label]) => (
                  <HSlider key={key} label={label} value={Math.round(resolvedTuning[key] * 100)}
                    min={50} max={200} step={5} unit="%" disabled={!activeConfig.enabled}
                    onChange={(v) => setDraftTuning({ ...resolvedTuning, [key]: v / 100 })}
                    onCommit={(v) => commitTuningPatch({ [key]: v / 100 })} />
                ))}
                <HSlider
                  label="视线垂直偏移"
                  value={Math.round(resolvedTuning.gazeOffsetY * 100)}
                  min={-40}
                  max={40}
                  step={2}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, gazeOffsetY: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ gazeOffsetY: v / 100 })}
                />
                <HSlider
                  label="下巴张嘴增益"
                  value={Math.round(resolvedTuning.jawGain * 100)}
                  min={50}
                  max={200}
                  step={5}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, jawGain: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ jawGain: v / 100 })}
                />
                <HSlider
                  label="嘴部微笑增益"
                  value={Math.round(resolvedTuning.mouthGain * 100)}
                  min={50}
                  max={200}
                  step={5}
                  unit="%"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, mouthGain: v / 100 })
                  }
                  onCommit={(v) => commitTuningPatch({ mouthGain: v / 100 })}
                />
                <HSlider
                  label="微表情防抖死区"
                  value={Math.round(resolvedTuning.deadband * 1000)}
                  min={0}
                  max={50}
                  step={1}
                  unit="‰"
                  disabled={!activeConfig.enabled}
                  onChange={(v) =>
                    setDraftTuning({ ...resolvedTuning, deadband: v / 1000 })
                  }
                  onCommit={(v) => commitTuningPatch({ deadband: v / 1000 })}
                />
              </div>
            </div>

            {/* 6 Anatomical Region Toggles */}
            <div className="space-y-2 border-t border-zinc-200/70 pt-3.5 dark:border-white/[0.07]">
              <span className="block font-mono text-[11px] font-bold uppercase tracking-wider text-zinc-400">
                03 · 分区表情通道开关
              </span>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {REGION_ITEMS.map((item) => {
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
                      <span className="text-[12px]">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </HCard>
        </div>
      </div>
    </div>
  );
}
