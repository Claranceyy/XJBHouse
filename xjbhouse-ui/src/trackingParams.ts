import { callBridge, sendTelemetryCmd } from './backend';
import type { DeviceTuningEntry, SavedTrackingConfig } from './types';

export type TrackingSliderKey = 'predictionLevel' | 'antiJitterLevel' | 'antiFlyLevel';

export interface TrackingDimensionSpec {
  key: TrackingSliderKey;
  label: string;
}

export const TRACKING_DIMENSIONS: readonly TrackingDimensionSpec[] = [
  { key: 'predictionLevel', label: '预测' },
  { key: 'antiJitterLevel', label: '防抖' },
  { key: 'antiFlyLevel', label: '防飞' },
];

export interface TrackingPresetSpec {
  id: 'pureStock' | 'balanced';
  label: string;
  title: string;
  predictionLevel: number;
  antiJitterLevel: number;
  antiFlyLevel: number;
}

export const TRACKING_PRESETS = {
  pureStock: {
    id: 'pureStock',
    label: '原厂直出',
    title: '一键还原 SteamVR 原版手感（预测 100% / 防抖 0% / 防飞 0%）',
    predictionLevel: 100,
    antiJitterLevel: 0,
    antiFlyLevel: 0,
  },
  balanced: {
    id: 'balanced',
    label: '均衡默认',
    title: '一键恢复日常全身追踪推荐值（预测 50% / 防抖 50% / 防飞 50%）',
    predictionLevel: 50,
    antiJitterLevel: 50,
    antiFlyLevel: 50,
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

export function clampTrackingPercent(raw: number): number {
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export function snapTrackingPercent(raw: number, step = 5): number {
  return clampTrackingPercent(Math.round(raw / step) * step);
}

export function driverSupportsThreeSliders(
  telemetryConnected: boolean,
  settings?: Record<string, unknown>,
): boolean {
  return !telemetryConnected || typeof settings?.predictionLevel === 'number';
}

export function readTrackingSliderValue(
  settings: Record<string, unknown> | undefined,
  key: TrackingSliderKey,
  fallback = 50,
): number {
  const raw = settings?.[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? clampTrackingPercent(raw) : fallback;
}

export function matchesTrackingPreset(
  settings: Record<string, unknown> | undefined,
  preset: Pick<TrackingPresetSpec, 'predictionLevel' | 'antiJitterLevel' | 'antiFlyLevel'>,
  overrides?: Partial<Record<TrackingSliderKey, number>>,
): boolean {
  const pred = overrides?.predictionLevel ?? readTrackingSliderValue(settings, 'predictionLevel');
  const jitter = overrides?.antiJitterLevel ?? readTrackingSliderValue(settings, 'antiJitterLevel');
  const fly = overrides?.antiFlyLevel ?? readTrackingSliderValue(settings, 'antiFlyLevel');
  return (
    pred === preset.predictionLevel &&
    jitter === preset.antiJitterLevel &&
    fly === preset.antiFlyLevel
  );
}

export function setDriverTrackingSetting(key: string, value: unknown): Promise<number> {
  return sendTelemetryCmd({ cmd: 'set', key, value }, true);
}

export async function applyDriverTrackingPreset(
  preset: Pick<TrackingPresetSpec, 'predictionLevel' | 'antiJitterLevel' | 'antiFlyLevel'>,
): Promise<void> {
  await setDriverTrackingSetting('predictionLevel', preset.predictionLevel);
  await setDriverTrackingSetting('antiJitterLevel', preset.antiJitterLevel);
  await setDriverTrackingSetting('antiFlyLevel', preset.antiFlyLevel);
}

export function normalizeTrackingDeviceSerial(raw: string | null | undefined): string {
  return (raw ?? '').trim().toUpperCase();
}

export function readDeviceTuningMap(
  settings: Record<string, unknown> | SavedTrackingConfig | undefined,
): Record<string, DeviceTuningEntry> {
  const out: Record<string, DeviceTuningEntry> = {};
  if (!settings || typeof settings !== 'object') return out;
  const rawMap = (settings as Record<string, unknown>).deviceTuning;
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  const gp = readTrackingSliderValue(settings as Record<string, unknown>, 'predictionLevel');
  const gj = readTrackingSliderValue(settings as Record<string, unknown>, 'antiJitterLevel');
  const gf = readTrackingSliderValue(settings as Record<string, unknown>, 'antiFlyLevel');
  for (const [rawSer, entry] of Object.entries(rawMap as Record<string, unknown>)) {
    const ser = normalizeTrackingDeviceSerial(rawSer);
    if (!ser || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    out[ser] = {
      predictionLevel: readTrackingSliderValue(rec, 'predictionLevel', gp),
      antiJitterLevel: readTrackingSliderValue(rec, 'antiJitterLevel', gj),
      antiFlyLevel: readTrackingSliderValue(rec, 'antiFlyLevel', gf),
    };
  }
  return out;
}

export function resolveEffectiveTrackingValues(
  settings: Record<string, unknown> | SavedTrackingConfig | undefined,
  targetSerial?: string | null,
): { values: DeviceTuningEntry; isCustom: boolean } {
  const src = settings as Record<string, unknown> | undefined;
  const globalValues: DeviceTuningEntry = {
    predictionLevel: readTrackingSliderValue(src, 'predictionLevel'),
    antiJitterLevel: readTrackingSliderValue(src, 'antiJitterLevel'),
    antiFlyLevel: readTrackingSliderValue(src, 'antiFlyLevel'),
  };
  const norm = normalizeTrackingDeviceSerial(targetSerial);
  if (!norm || norm === 'GLOBAL') {
    return { values: globalValues, isCustom: false };
  }
  const map = readDeviceTuningMap(settings);
  const custom = map[norm];
  if (custom) {
    return { values: custom, isCustom: true };
  }
  return { values: globalValues, isCustom: false };
}

export async function loadSavedTrackingConfig(): Promise<SavedTrackingConfig> {
  const raw = await callBridge<SavedTrackingConfig>('tracking.get_saved_config');
  return {
    predictionLevel: clampTrackingPercent(
      typeof raw?.predictionLevel === 'number' ? raw.predictionLevel : 50,
    ),
    antiJitterLevel: clampTrackingPercent(
      typeof raw?.antiJitterLevel === 'number' ? raw.antiJitterLevel : 50,
    ),
    antiFlyLevel: clampTrackingPercent(
      typeof raw?.antiFlyLevel === 'number' ? raw.antiFlyLevel : 50,
    ),
    deviceTuning: readDeviceTuningMap(raw as unknown as Record<string, unknown>),
  };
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
  preset: Pick<TrackingPresetSpec, 'predictionLevel' | 'antiJitterLevel' | 'antiFlyLevel'>;
}): Promise<SavedTrackingConfig | null> {
  const norm = normalizeTrackingDeviceSerial(params.targetSerial);
  const isDevice = Boolean(norm && norm !== 'GLOBAL');
  const tuning: DeviceTuningEntry = {
    predictionLevel: clampTrackingPercent(params.preset.predictionLevel),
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
