import { canCalibrateHeadset, type HeadsetProfile, type SavedSpaceCalibConfig } from '../types.ts';

export function canManageHeadset(profile: HeadsetProfile) {
  // During SteamVR startup metadata may arrive before the driver has resolved the profile.
  return !!(profile.connected && profile.token && (profile.id || profile.manual || profile.choices?.length));
}

const encoder = new TextEncoder();
export function profileNameTooLong(name: string) {
  return encoder.encode(name.trim()).length > 120;
}

export type ProfileChange =
  | { action: 'choose'; profileId: string }
  | { action: 'create'; name: string }
  | { action: 'edit'; name: string; automatic: boolean };

export function profileCommand(profile: HeadsetProfile, change: ProfileChange) {
  const { action } = change;
  if (!canManageHeadset(profile)) throw new Error('请先选择头显档案');
  // The transport reserves "id" for the numeric reply correlation ID.
  const base = { cmd: 'headsetProfile', action, token: profile.token };
  if (change.action === 'choose') {
    if (!profile.choices.some(choice => choice.id === change.profileId)) throw new Error('请先选择头显档案');
    return { ...base, profileId: change.profileId };
  }
  if (change.action === 'edit' && !profile.id) throw new Error('请先选择头显档案');
  return {
    ...base,
    profileId: profile.id,
    name: change.name.trim(),
    automatic: change.action === 'edit' && change.automatic,
  };
}

export function calibrationPayload(action: string, params: Record<string, unknown>, profile?: HeadsetProfile) {
  if (!canCalibrateHeadset(profile)) throw new Error('请先选择头显档案');
  return { cmd: 'spaceCalib', action, ...params, ...(profile && { profileToken: profile.token }) };
}

export function continuousPayload(patch: Partial<SavedSpaceCalibConfig>) {
  return {
    enabled: patch.continuous,
    ...(patch.continuous && patch.contTrackerSerial && { trackerSerial: patch.contTrackerSerial }),
    ...(patch.hideHeadTracker !== undefined && { hideTracker: patch.hideHeadTracker }),
    ...(patch.enabled !== undefined && { enableCalibration: patch.enabled }),
  };
}
