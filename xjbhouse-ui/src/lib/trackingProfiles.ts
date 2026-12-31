import type { DeviceTuningEntry } from '../types';

export type TrackingProfile = { name: string; values: DeviceTuningEntry };
export const PROFILE_KEY = 'xjb-tracking-profiles-v1';
export const MAX_PROFILE_BYTES = 65536;
function checkedProfile(item: TrackingProfile): TrackingProfile {
  const name = typeof item?.name === 'string' ? item.name.trim() : '';
  const { overshootLevel, antiJitterLevel, antiFlyLevel } = item?.values ?? {};
  if (
    !name ||
    name.length > 36 ||
    /[\u0000-\u001f\u007f]/.test(name) ||
    ![overshootLevel, antiJitterLevel, antiFlyLevel].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)
  )
    throw new Error('invalid profile');
  return { name, values: { overshootLevel, antiJitterLevel, antiFlyLevel } };
}
export function mergeProfiles(previous: TrackingProfile[], incoming: TrackingProfile[]) {
  const checked = previous.map(checkedProfile);
  for (const item of incoming) {
    const { name, values } = checkedProfile(item);
    const occupied = (label: string) => checked.find((p) => p.name.toLowerCase() === label.toLowerCase());
    const existing = occupied(name);
    if (existing && JSON.stringify(existing.values) === JSON.stringify(values)) continue;
    let label = name;
    for (let i = 2; occupied(label); i++) label = name.slice(0, 30) + ' (' + i + ')';
    if (checked.length >= 48) throw new Error('limit');
    checked.push({ name: label, values });
  }
  return checked;
}
export function encodeProfiles(profiles: TrackingProfile[]) {
  return JSON.stringify(
    { format: 'xjbhouse-tracking', version: 1, profiles: mergeProfiles([], profiles) },
    null,
    2,
  );
}
export function decodeProfiles(raw: string): TrackingProfile[] {
  if (raw.length > MAX_PROFILE_BYTES) throw new Error('size');
  const file = JSON.parse(raw);
  if (
    file?.format !== 'xjbhouse-tracking' ||
    file.version !== 1 ||
    !Array.isArray(file.profiles) ||
    file.profiles.length > 48
  )
    throw new Error('invalid file');
  return mergeProfiles([], file.profiles);
}
