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
  { key: 'overshootLevel', label: '过冲抑制', description: '调高可减少急停后继续前滑的情况，但也可能缩小快速动作的幅度。运动预测由 SteamVR 和应用控制。' },
  { key: 'antiJitterLevel', label: '位姿平滑', description: '调高可减少位置和角度抖动，但反应会慢些。达到 20% 时启用静止锁定。' },
  { key: 'antiFlyLevel', label: '追踪异常保护', description: '减少定位突然跳动或看不到基站时的滑动。过高可能忽略正常动作。设为 0% 可关闭额外保护。' },
];

export const TRACKING_EXEMPT_NOTICE = '此设备仅可调整「追踪异常保护」。';

export function trackingSliderHelp(spec: TrackingDimensionSpec, perDevice: boolean, disabled: boolean,
  translate: (text: string) => string = text => text,
): string {
  const scope = spec.key === 'antiFlyLevel'
    ? '这一项也适用于头显、手柄和用于校准的追踪器。'
    : '对头显、手柄和用于校准的追踪器无效。';
  const note = perDevice && !disabled ? '首次调整时，这台设备会单独保存全部三项设置。' : scope;
  const description = translate(spec.description);
  return description + (description === spec.description ? '' : ' ') + translate(note);
}
export interface TrackingPresetSpec extends DeviceTuningEntry {
  id: 'pureStock' | 'balanced';
  label: string;
  title: string;
}

export const TRACKING_PRESETS = {
  pureStock: {
    id: 'pureStock',
    label: '低干预',
    title: '将三项设置调为 0%，保留基础追踪。仍使用 XJB 定位驱动。',
    overshootLevel: 0, antiJitterLevel: 0, antiFlyLevel: 0,
  },
  balanced: {
    id: 'balanced',
    label: '均衡默认',
    title: '恢复默认值，过冲抑制 0%、位姿平滑 50%、追踪异常保护 50%。',
    overshootLevel: 0, antiJitterLevel: 50, antiFlyLevel: 50,
  },
} as const satisfies Record<'pureStock' | 'balanced', TrackingPresetSpec>;

export const STEAMVR_ROOMS_KEY = 'useSteamVRRooms';
export const STEAMVR_ROOMS_LABEL = '使用 SteamVR 房间设置';

export const MIXED_LIGHT_KEY = 'mixedLight';
export const MIXED_LIGHT_LABEL = '混用 1.0 和 2.0 基站';

export const MIXED_LIGHT_SUB_ITEMS = [
  { key: 'mixedLightControllers', label: '手柄混用基站', help: '允许手柄同时使用 1.0 和 2.0 基站。关闭后，手柄只使用 2.0 基站。', defaultChecked: true },
  { key: 'mixedLightTrackers', label: '追踪器混用基站', help: '允许追踪器同时使用 1.0 和 2.0 基站。关闭后，追踪器只使用 2.0 基站。', defaultChecked: true },
  { key: 'mixedLightScout', label: '头显辅助计时', help: '头显能看到所有在用的 2.0 基站时，可帮其他设备计时，减少它们切换追踪模式的次数。', defaultChecked: true },
  { key: 'mixedLightRotorReference', label: '基站计时修正', help: '利用头显等设备测到的 2.0 基站转速变化，修正其他设备的计时偏差。', defaultChecked: true },
  { key: 'mixedLightPreferLh2', label: '优先使用 2.0 基站', help: '2.0 基站覆盖良好时只用它们追踪。覆盖不足时再使用 1.0 基站。', defaultChecked: false },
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
