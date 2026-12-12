import { callBridge, sendTelemetryCmd } from './backend';
import type {
  FaceCustomRule,
  FaceEyeSource,
  FaceMouthSource,
  FaceShapeRange,
  FaceSourceMode,
  FaceTrackingConfig,
  FaceTuningParams,
} from './types';

export type FaceRegionKey =
  | 'regionEyeGaze'
  | 'regionEyeLid'
  | 'regionBrow'
  | 'regionCheek'
  | 'regionMouth'
  | 'regionTongue';

export type FaceNumericTuningKey =
  | 'eyeSmoothing'
  | 'faceSmoothing'
  | 'blinkSensitivity'
  | 'gazeScaleX'
  | 'gazeScaleY'
  | 'gazeOffsetY'
  | 'jawGain'
  | 'mouthGain'
  | 'browGain'
  | 'cheekGain'
  | 'tongueGain'
  | 'deadband';

export const DEFAULT_FACE_TUNING: FaceTuningParams = {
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
  shapeRanges: {},
};

export const DEFAULT_FACE_CONFIG: FaceTrackingConfig = {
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
  picoSteamVrEyeGaze: true,
  autoCloseOnOffHead: true,
  binaryEncoding: true,
  usePerAvatarConfig: true,
  paused: false,
  maxSendHz: 90,
  globalTuning: { ...DEFAULT_FACE_TUNING },
  avatarOverrides: {},
  customRules: [],
};

export const FACE_SOURCE_OPTIONS: Array<{ id: FaceSourceMode; label: string; vrShort: string }> = [
  { id: 'auto', label: '自动识别', vrShort: '自动' },
  { id: 'vd', label: 'VD', vrShort: 'VD' },
  { id: 'steamlink', label: 'Steam Link', vrShort: 'SteamLink' },
  { id: 'pico', label: 'PICO', vrShort: 'PICO' },
  { id: 'pico_space_pro', label: 'Pico Space Pro', vrShort: 'SpacePro' },
  { id: 'mobile', label: '手机面捕', vrShort: '手机' },
  { id: 'diy', label: 'DIY 混搭', vrShort: 'DIY' },
  { id: 'osc', label: 'OSC 插件', vrShort: 'OSC' },
];

export const EYE_SOURCE_OPTIONS: Array<{ value: FaceEyeSource; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'vd', label: 'Virtual Desktop' },
  { value: 'steamlink', label: 'Steam Link' },
  { value: 'pico', label: 'PICO Connect' },
  { value: 'pico_space_pro', label: 'Pico Space Pro' },
  { value: 'mobile', label: '手机' },
  { value: 'etvr', label: 'EyeTrackVR' },
  { value: 'osc', label: 'OSC 插件' },
  { value: 'none', label: '关闭追踪' },
];

export const FACE_SOURCE_SELECT_OPTIONS: Array<{ value: FaceMouthSource; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'vd', label: 'Virtual Desktop' },
  { value: 'steamlink', label: 'Steam Link' },
  { value: 'pico', label: 'PICO Connect' },
  { value: 'mobile', label: '手机' },
  { value: 'babble', label: 'Project Babble' },
  { value: 'osc', label: 'OSC 插件' },
  { value: 'none', label: '关闭追踪' },
];

export const FACE_REGION_ITEMS: ReadonlyArray<{ key: FaceRegionKey; label: string }> = [
  { key: 'regionEyeGaze', label: '眼动视线' },
  { key: 'regionEyeLid', label: '眼睑眨眼' },
  { key: 'regionBrow', label: '眉毛表情' },
  { key: 'regionCheek', label: '脸颊鼻翼' },
  { key: 'regionMouth', label: '嘴唇下巴' },
  { key: 'regionTongue', label: '舌头追踪' },
];

export interface FaceTuningSliderSpec {
  key: FaceNumericTuningKey;
  label: string;
  help: string;
  vrLabel?: string;
  min: number;
  max: number;
  step: number;
  vrStep?: number;
  scale: number;
  unit: string;
  vrQuick?: boolean;
}

/**
 * Single source of truth for all FaceTuningParams numeric sliders across Desktop FaceView & SteamVR VrOverlayView.
 * Preserves exact display ordering, scaling (100 vs 1000 for deadband), bounds, and step sizes.
 */
export const FACE_TUNING_SLIDER_SPECS: readonly FaceTuningSliderSpec[] = [
  {
    key: 'eyeSmoothing',
    label: '眼球平滑',
    help: '减少视线抖动。调高会更稳，快速转动眼球时也会稍慢。',
    vrLabel: '眼球平滑',
    min: 0,
    max: 100,
    step: 1,
    vrStep: 5,
    scale: 100,
    unit: '%',
    vrQuick: true,
  },
  {
    key: 'faceSmoothing',
    label: '表情平滑',
    help: '减少表情跳动。调得太高时，眨眼和说话等快速动作可能跟不上。',
    vrLabel: '面捕平滑',
    min: 0,
    max: 100,
    step: 1,
    vrStep: 5,
    scale: 100,
    unit: '%',
    vrQuick: true,
  },
  {
    key: 'blinkSensitivity',
    label: '眨眼灵敏度',
    help: '调高后，轻轻眯眼就能让模型闭眼。经常误闭眼时请调低。',
    min: 50,
    max: 200,
    step: 5,
    vrStep: 5,
    scale: 100,
    unit: '%',
    vrQuick: true,
  },
  {
    key: 'gazeScaleX',
    label: '视线左右幅度',
    help: '调整眼球左右转动的幅度。100% 保持原幅度。',
    min: 50,
    max: 200,
    step: 5,
    scale: 100,
    unit: '%',
  },
  {
    key: 'gazeScaleY',
    label: '视线上下幅度',
    help: '调整眼球上下转动的幅度。100% 保持原幅度。',
    min: 50,
    max: 200,
    step: 5,
    scale: 100,
    unit: '%',
  },
  {
    key: 'browGain',
    label: '眉毛幅度',
    help: '控制挑眉、皱眉等动作的幅度。表情太夸张时调低。',
    min: 50,
    max: 200,
    step: 5,
    scale: 100,
    unit: '%',
  },
  {
    key: 'cheekGain',
    label: '脸颊幅度',
    help: '调整脸颊和鼻翼的动作幅度。鼓腮不明显时可以调高。',
    min: 50,
    max: 200,
    step: 5,
    scale: 100,
    unit: '%',
  },
  {
    key: 'tongueGain',
    label: '舌头幅度',
    help: '调整舌头的动作幅度。需要数据源和模型都支持舌头追踪。',
    min: 50,
    max: 200,
    step: 5,
    scale: 100,
    unit: '%',
  },
  {
    key: 'gazeOffsetY',
    label: '视线上下偏移',
    help: '平视时模型总看向上方或下方，可整体移动视线的中心位置。',
    min: -40,
    max: 40,
    step: 2,
    vrStep: 4,
    scale: 100,
    unit: '%',
    vrQuick: true,
  },
  {
    key: 'jawGain',
    label: '下巴幅度',
    help: '调整张嘴和下巴移动的幅度。说话时嘴张不开可以调高。',
    vrLabel: '张嘴增益',
    min: 50,
    max: 200,
    step: 5,
    vrStep: 5,
    scale: 100,
    unit: '%',
    vrQuick: true,
  },
  {
    key: 'mouthGain',
    label: '嘴唇幅度',
    help: '调整微笑、抿嘴等嘴部表情的幅度。下巴动作可单独调整。',
    vrLabel: '微笑增益',
    min: 50,
    max: 200,
    step: 5,
    vrStep: 5,
    scale: 100,
    unit: '%',
    vrQuick: true,
  },
  {
    key: 'deadband',
    label: '微表情防抖',
    help: '忽略过小的变化，减少细微抖动。调得太高会丢失细微表情。',
    min: 0,
    max: 50,
    step: 1,
    scale: 1000,
    unit: '‰',
  },
];

export const VR_QUICK_FACE_SLIDERS: readonly FaceTuningSliderSpec[] =
  FACE_TUNING_SLIDER_SPECS.filter((s) => s.vrQuick);

export interface ShapeRangeItemDef {
  key: string;
  label: string;
  group: 'eye' | 'face';
  lo: number;
  hi: number;
}

export const SHAPE_RANGE_ITEMS: ShapeRangeItemDef[] = [
  { key: 'eyeGazeX', label: '眼球水平 (左右)', group: 'eye', lo: -1, hi: 1 },
  { key: 'eyeGazeY', label: '眼球垂直 (上下)', group: 'eye', lo: -1, hi: 1 },
  { key: 'eyeOpenness', label: '眼睑睁闭', group: 'eye', lo: 0, hi: 1 },
  { key: 'eyeWide', label: '瞪眼幅度', group: 'eye', lo: 0, hi: 1 },
  { key: 'eyeSquint', label: '眯眼幅度', group: 'eye', lo: 0, hi: 1 },
  { key: 'browUp', label: '眉毛上挑', group: 'face', lo: 0, hi: 1 },
  { key: 'browDown', label: '皱眉压低', group: 'face', lo: 0, hi: 1 },
  { key: 'jawOpen', label: '下巴张嘴', group: 'face', lo: 0, hi: 1 },
  { key: 'mouthSmile', label: '嘴角微笑', group: 'face', lo: 0, hi: 1 },
  { key: 'mouthFrown', label: '嘴角瘪嘴', group: 'face', lo: 0, hi: 1 },
  { key: 'lipPucker', label: '嘴唇嘟嘴', group: 'face', lo: 0, hi: 1 },
  { key: 'cheekPuff', label: '脸颊鼓腮', group: 'face', lo: 0, hi: 1 },
  { key: 'tongueOut', label: '吐舌伸出', group: 'face', lo: 0, hi: 1 },
];

export const SHAPE_RANGE_BY_KEY: Record<string, ShapeRangeItemDef> = Object.fromEntries(
  SHAPE_RANGE_ITEMS.map((item) => [item.key, item]),
);

export function formatShapeRangeValue(v: number, signed: boolean): string {
  const pct = Math.round(v * 100);
  if (signed && pct > 0) return `+${pct}%`;
  return `${pct}%`;
}

function safeNum(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clampNum(v: number, lo: number, hi: number): number {
  const n = safeNum(v, lo <= 0 && hi >= 0 ? 0 : lo);
  return n < lo ? lo : n > hi ? hi : n;
}

export function sanitizeShapeRanges(raw: unknown): Record<string, FaceShapeRange> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, FaceShapeRange> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const def = SHAPE_RANGE_BY_KEY[key];
    if (!def || !val || typeof val !== 'object') continue;
    const obj = val as { min?: unknown; max?: unknown };
    let mn = clampNum(safeNum(obj.min, def.lo), def.lo, def.hi);
    let mx = clampNum(safeNum(obj.max, def.hi), def.lo, def.hi);
    if (mn > mx) {
      const tmp = mn;
      mn = mx;
      mx = tmp;
    }
    if (Math.abs(mn - def.lo) < 0.005 && Math.abs(mx - def.hi) < 0.005) continue;
    out[key] = { min: Math.round(mn * 100) / 100, max: Math.round(mx * 100) / 100 };
  }
  return out;
}

export function buildNextShapeRanges(
  current: Record<string, FaceShapeRange> | undefined,
  key: string,
  minVal: number,
  maxVal: number,
  lo: number,
  hi: number,
): Record<string, FaceShapeRange> {
  const next: Record<string, FaceShapeRange> = { ...(current ?? {}) };
  const mn = Math.round(clampNum(minVal, lo, hi) * 100) / 100;
  const mx = Math.round(clampNum(maxVal, lo, hi) * 100) / 100;
  const a = Math.min(mn, mx);
  const b = Math.max(mn, mx);
  if (Math.abs(a - lo) < 0.005 && Math.abs(b - hi) < 0.005) {
    delete next[key];
  } else {
    next[key] = { min: a, max: b };
  }
  return next;
}

export function mergeFaceConfig(
  cfg: Partial<FaceTrackingConfig> | null | undefined,
): FaceTrackingConfig {
  if (!cfg || typeof cfg !== 'object') return DEFAULT_FACE_CONFIG;
  const rawOverrides =
    cfg.avatarOverrides && typeof cfg.avatarOverrides === 'object' ? cfg.avatarOverrides : {};
  const mergedOverrides: Record<string, FaceTuningParams> = {};
  for (const [k, v] of Object.entries(rawOverrides)) {
    if (v && typeof v === 'object') {
      mergedOverrides[k] = {
        ...DEFAULT_FACE_TUNING,
        ...v,
        shapeRanges: sanitizeShapeRanges((v as FaceTuningParams).shapeRanges),
      };
    }
  }
  const rawGlobal =
    cfg.globalTuning && typeof cfg.globalTuning === 'object' ? cfg.globalTuning : {};
  return {
    ...DEFAULT_FACE_CONFIG,
    ...cfg,
    globalTuning: {
      ...DEFAULT_FACE_TUNING,
      ...rawGlobal,
      shapeRanges: sanitizeShapeRanges((rawGlobal as FaceTuningParams).shapeRanges),
    },
    avatarOverrides: {
      ...DEFAULT_FACE_CONFIG.avatarOverrides,
      ...mergedOverrides,
    },
    customRules: Array.isArray(cfg.customRules) ? (cfg.customRules as FaceCustomRule[]) : [],
  };
}

export function resolveFaceTuning(
  activeConfig: FaceTrackingConfig,
  tuningScope: 'global' | 'avatar',
  currentAvatarId: string,
  draftTuning: FaceTuningParams | null = null,
): FaceTuningParams {
  if (draftTuning) return draftTuning;
  if (
    activeConfig.usePerAvatarConfig &&
    tuningScope === 'avatar' &&
    currentAvatarId &&
    activeConfig.avatarOverrides[currentAvatarId]
  ) {
    return activeConfig.avatarOverrides[currentAvatarId];
  }
  return activeConfig.globalTuning;
}

export async function loadSavedFaceConfig(): Promise<FaceTrackingConfig> {
  const cfg = await callBridge<FaceTrackingConfig>('facetracking.get_saved_config');
  return mergeFaceConfig(cfg);
}

/**
 * Unified face-tracking command dispatcher shared by Desktop FaceView & SteamVR VrOverlayView:
 * - Live SteamVR driver connected -> sends real-time `{ cmd: 'faceTracking', ...payload }` over telemetry
 * - Driver offline -> persists directly through native `facetracking.update_saved_config` bridge
 */
export async function sendFaceTrackingUpdate(
  telemetryConnected: boolean,
  payload: Record<string, unknown>,
): Promise<FaceTrackingConfig | null> {
  if (telemetryConnected) {
    await sendTelemetryCmd({ cmd: 'faceTracking', ...payload }, true);
    return null;
  }
  const updated = await callBridge<FaceTrackingConfig>(
    'facetracking.update_saved_config',
    payload,
  );
  return updated && typeof updated === 'object' ? mergeFaceConfig(updated) : null;
}
