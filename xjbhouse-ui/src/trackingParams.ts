import { callBridge, sendTelemetryCmd } from './backend';
import type { DeviceTuningEntry, SavedTrackingConfig } from './types';

import {
  TRACKING_KEYS,
  clampTrackingPercent,
  normalizeTrackingDeviceSerial,
  readTrackingConfig,
  readTrackingValues,
  type TrackingSliderKey,
} from './lib/trackingTuningValues';
export { clampTrackingPercent, normalizeTrackingDeviceSerial, exemptTrackingValue, type TrackingSliderKey } from './lib/trackingTuningValues';

export interface TrackingDimensionSpec {
  key: TrackingSliderKey;
  label: string;
  description: string;
}

export const TRACKING_DIMENSIONS: readonly TrackingDimensionSpec[] = [
  { key: 'overshootLevel', label: '过冲抑制', description: '限制快速运动、急停时惯性外推过冲；越高抑制越强，也可能压低真实高速运动。' },
  { key: 'antiJitterLevel', label: '位姿平滑', description: '平滑位置与旋转的光学修正，越高越稳但归位越慢；达到 20% 时启用静止锁定。' },
  { key: 'antiFlyLevel', label: '追踪异常保护', description: '收紧异常光学观测、单帧跃变及失光滑行的保护；过强可能误拒有效观测。0% 关闭额外保护。' },
];

export const TRACKING_SCOPE_NOTICE = '头显、手柄及校准基准追踪器豁免过冲抑制和位姿平滑；追踪异常保护仍生效。上层运动预测由 SteamVR 和应用负责。';
export interface TrackingPresetSpec extends DeviceTuningEntry {
  id: 'pureStock' | 'balanced';
  label: string;
  title: string;
}

export const TRACKING_PRESETS = {
  pureStock: {
    id: 'pureStock',
    label: '低干预',
    title: '关闭过冲抑制、位姿平滑和额外异常保护；基础追踪仍运行，不等同于 SteamVR 原厂驱动。',
    overshootLevel: 0, antiJitterLevel: 0, antiFlyLevel: 0,
  },
  balanced: {
    id: 'balanced',
    label: '均衡默认',
    title: '恢复默认：过冲抑制 0%、位姿平滑 50%、追踪异常保护 50%。',
    overshootLevel: 0, antiJitterLevel: 50, antiFlyLevel: 50,
  },
} as const satisfies Record<'pureStock' | 'balanced', TrackingPresetSpec>;

export const STEAMVR_ROOMS_KEY = 'useSteamVRRooms';
export const STEAMVR_ROOMS_LABEL = 'SteamVR 房间标定（仅PCVR头显）';
export const STEAMVR_ROOMS_RESTART_NOTICE = '修改房间标定后重启 SteamVR 生效';

export const MIXED_LIGHT_KEY = 'mixedLight';
export const MIXED_LIGHT_LABEL = '1.0 + 2.0 混光追踪';

export const MIXED_LIGHT_SUB_ITEMS = [
  { key: 'mixedLightControllers', branch: '├', label: '手柄混光解算', defaultChecked: true },
  { key: 'mixedLightTrackers', branch: '├', label: '追踪器混光解算', defaultChecked: true },
  { key: 'mixedLightScout', branch: '├', label: '混光侦察 (Scout)', defaultChecked: true },
  { key: 'mixedLightRotorReference', branch: '├', label: '转子相位参考', defaultChecked: true },
  { key: 'mixedLightPreferLh2', branch: '└', label: '优先采信 2.0 基站', defaultChecked: false },
] as const;

export function snapTrackingPercent(raw: number, step = 5): number {
  return clampTrackingPercent(Math.round(raw / step) * step);
}

export function driverSupportsIndependentSliders(
  telemetryConnected: boolean,
  settings?: Record<string, unknown>,
): boolean {
  return !telemetryConnected || (TRACKING_KEYS.every((key) => typeof settings?.[key] === 'number') &&
    typeof settings?.accelerationLevel !== 'number');
}

export function matchesTrackingPreset(
  settings: Record<string, unknown> | undefined,
  preset: DeviceTuningEntry,
  overrides?: Partial<DeviceTuningEntry>,
): boolean {
  const values = readTrackingValues(settings);
  return TRACKING_KEYS.every((key) => (overrides?.[key] ?? values[key]) === preset[key]);
}

export function setDriverTrackingSetting(key: string, value: unknown): Promise<number> {
  return sendTelemetryCmd({ cmd: 'set', key, value }, true);
}

export async function applyDriverTrackingPreset(preset: DeviceTuningEntry): Promise<void> {
  await sendTelemetryCmd({ cmd: 'setTrackingTuning', tuning: preset }, true);
}

export function readDeviceTuningMap(
  settings: Record<string, unknown> | SavedTrackingConfig | undefined,
): Record<string, DeviceTuningEntry> {
  return readTrackingConfig(settings as Record<string, unknown> | undefined).deviceTuning;
}

export function resolveEffectiveTrackingValues(
  settings: Record<string, unknown> | SavedTrackingConfig | undefined,
  targetSerial?: string | null,
): { values: DeviceTuningEntry; isCustom: boolean } {
  const { deviceTuning, ...globalValues } = readTrackingConfig(settings as Record<string, unknown> | undefined);
  const norm = normalizeTrackingDeviceSerial(targetSerial);
  const custom = norm && norm !== 'GLOBAL' ? deviceTuning[norm] : undefined;
  return custom ? { values: custom, isCustom: true } : { values: globalValues, isCustom: false };
}

export async function loadSavedTrackingConfig(): Promise<SavedTrackingConfig> {
  const raw = await callBridge<Record<string, unknown>>('tracking.get_saved_config');
  return readTrackingConfig(raw);
}

export async function saveTrackingSlider(params: {
  telemetryConnected: boolean;
  targetSerial?: string | null;
  key: TrackingSliderKey;
  value: number;
}): Promise<SavedTrackingConfig | null> {
  const clamped = clampTrackingPercent(params.value);
  const norm = normalizeTrackingDeviceSerial(params.targetSerial);
  const isDevice = Boolean(norm && norm !== 'GLOBAL');
  if (params.telemetryConnected) {
    if (isDevice) {
      await sendTelemetryCmd(
        { cmd: 'setDeviceTuning', serial: norm, key: params.key, value: clamped },
        true,
      );
    } else {
      await setDriverTrackingSetting(params.key, clamped);
    }
    return null;
  }
  return callBridge<SavedTrackingConfig>(
    'tracking.update_saved_config',
    isDevice
      ? { action: 'set_device', serial: norm, key: params.key, value: clamped }
      : { action: 'set_global', key: params.key, value: clamped },
  );
}

export async function saveTrackingPreset(params: {
  telemetryConnected: boolean;
  targetSerial?: string | null;
  preset: DeviceTuningEntry;
}): Promise<SavedTrackingConfig | null> {
  const norm = normalizeTrackingDeviceSerial(params.targetSerial);
  const isDevice = Boolean(norm && norm !== 'GLOBAL');
  const tuning: DeviceTuningEntry = {
    overshootLevel: clampTrackingPercent(params.preset.overshootLevel),
    antiJitterLevel: clampTrackingPercent(params.preset.antiJitterLevel),
    antiFlyLevel: clampTrackingPercent(params.preset.antiFlyLevel),
  };
  if (params.telemetryConnected) {
    if (isDevice) {
      await sendTelemetryCmd({ cmd: 'setDeviceTuning', serial: norm, tuning }, true);
    } else {
      await applyDriverTrackingPreset(tuning);
    }
    return null;
  }
  return callBridge<SavedTrackingConfig>(
    'tracking.update_saved_config',
    isDevice
      ? { action: 'set_device', serial: norm, tuning }
      : { action: 'set_global', tuning },
  );
}

export async function clearDeviceTrackingTuning(params: {
  telemetryConnected: boolean;
  serial: string;
}): Promise<SavedTrackingConfig | null> {
  const norm = normalizeTrackingDeviceSerial(params.serial);
  if (!norm) return null;
  if (params.telemetryConnected) {
    await sendTelemetryCmd({ cmd: 'clearDeviceTuning', serial: norm }, true);
    return null;
  }
  return callBridge<SavedTrackingConfig>('tracking.update_saved_config', {
    action: 'clear_device',
    serial: norm,
  });
}
