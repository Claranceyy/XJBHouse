import { callBridge, sendTelemetryCmd } from './backend';
import type { SavedSpaceCalibConfig } from './types';

type Settings = Partial<SavedSpaceCalibConfig>;
export const calibrationCommand = (action: string, params: Record<string, unknown> = {}) =>
  sendTelemetryCmd({ cmd: 'spaceCalib', action, ...params }, true);

/** The connected driver owns its configuration. Offline edits go through the native settings store. */
export async function saveCalibration(connected: boolean, patch: Settings): Promise<Settings> {
  if (connected) {
    if (patch.continuous !== undefined) {
      await calibrationCommand('setContinuous', {
        enabled: patch.continuous,
        trackerSerial: patch.contTrackerSerial,
        hideTracker: patch.hideHeadTracker,
        enableCalibration: patch.enabled,
      });
      return patch;
    }
    if (patch.enabled !== undefined || patch.autoApply !== undefined) {
      await calibrationCommand('setEnabled', patch);
      return patch;
    }
    try {
      await calibrationCommand('setPreferences', patch);
      return patch;
    } catch (e) {
      // Older drivers explicitly reject this action and reload settings saved through the bridge.
      if (!/未知校准指令:\s*setPreferences|unknown (?:calibration )?action:?\s*setPreferences/i.test(String(e))) throw e;
    }
  }
  const saved = await callBridge<SavedSpaceCalibConfig>('spacecalib.update_saved_config', patch);
  if (!saved || typeof saved.enabled !== 'boolean') throw new Error('当前驱动桥未确认校准设置已保存');
  return saved;
}
