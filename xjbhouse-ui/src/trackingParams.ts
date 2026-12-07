import { sendTelemetryCmd } from './backend';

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
