import type { DeviceTuningEntry, SavedTrackingConfig } from '../types';

export const TRACKING_KEYS = ['overshootLevel', 'antiJitterLevel', 'antiFlyLevel'] as const;
export type TrackingSliderKey = typeof TRACKING_KEYS[number];
export const DEFAULT_TRACKING_VALUES: DeviceTuningEntry = {
  overshootLevel: 0, antiJitterLevel: 50, antiFlyLevel: 50,
};
export function clampTrackingPercent(raw: number): number {
  return Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0;
}
export function normalizeTrackingDeviceSerial(raw: string | null | undefined): string {
  return (raw ?? '').trim().toUpperCase();
}
export function readTrackingValues(
  settings?: Record<string, unknown>,
  fallback: DeviceTuningEntry = DEFAULT_TRACKING_VALUES,
): DeviceTuningEntry {
  const base = { ...fallback };
  const pred = settings?.predictionLevel;
  if (typeof pred === 'number' && Number.isFinite(pred)) {
    base.overshootLevel = clampTrackingPercent(100 - 2 * pred);
  }
  for (const key of TRACKING_KEYS) {
    const raw = settings?.[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) base[key] = clampTrackingPercent(raw);
  }
  return base;
}
export function readTrackingConfig(settings?: Record<string, unknown>): SavedTrackingConfig {
  const stock = settings?.stockFilter === true;
  const global = readTrackingValues(settings, stock
    ? { overshootLevel: 0, antiJitterLevel: 0, antiFlyLevel: 0 }
    : { ...DEFAULT_TRACKING_VALUES, antiJitterLevel: typeof settings?.smoothingMode === 'number' && Math.round(Math.max(0, Math.min(3, settings.smoothingMode))) === 3 ? 0 : 50 });
  const deviceTuning: Record<string, DeviceTuningEntry> = {};
  const map = settings?.deviceTuning;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [raw, entry] of Object.entries(map)) {
      const ser = normalizeTrackingDeviceSerial(raw);
      if (ser && entry && typeof entry === 'object' && !Array.isArray(entry))
        deviceTuning[ser] = readTrackingValues(entry as Record<string, unknown>, global);
    }
  }
  return { ...global, deviceTuning };
}
export function exemptTrackingValue(key: TrackingSliderKey): number | undefined {
  if (key === 'overshootLevel' || key === 'antiJitterLevel') return 0;
  return undefined; // protection still applies
}
