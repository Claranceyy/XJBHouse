import { invoke } from '@tauri-apps/api/core';
import { callBridge, sendTelemetryCmd } from './backend';
import { hasTauri } from './runtime';
import { calibrationPayload, continuousPayload } from './lib/headsetProfiles';
import type { ExternalSpaceCalibStatus, HeadsetProfile, SavedSpaceCalibConfig, SpaceCalibManual } from './types';

export type CalibSpeed = 'fast' | 'normal' | 'slow';

export const CALIB_SOUND_PREF_KEY = 'xjb-calib-sound';
export const CALIB_COUNTDOWN_PREF_KEY = 'xjb-calib-countdown';

export const DEFAULT_SPACE_CALIB_MANUAL: SpaceCalibManual = {
  xCm: 0,
  yCm: 0,
  zCm: 0,
  yawDeg: 0,
  pitchDeg: 0,
  rollDeg: 0,
  scalePct: 100,
};

export const DEFAULT_SAVED_SPACE_CALIB: SavedSpaceCalibConfig = {
  enabled: true,
  autoApply: true,
  speed: 'normal',
  refSerial: 'hmd',
  targetSerial: '',
  continuous: false,
  contTrackerSerial: '',
  hideHeadTracker: true,
};

export const CALIB_SPEED_SPECS: ReadonlyArray<{
  value: CalibSpeed;
  label: string;
  hint: string;
  fullLabel: string;
}> = [
  { value: 'fast', label: '快速', hint: '约 4~6 秒', fullLabel: '快速（约 4~6 秒）' },
  { value: 'normal', label: '标准', hint: '约 8~12 秒', fullLabel: '标准（约 8~12 秒）' },
  { value: 'slow', label: '精细', hint: '约 15~20 秒', fullLabel: '精细（约 15~20 秒）' },
];

export const CALIB_COUNTDOWN_VALUES = [0, 3, 5] as const;

export interface SpaceCalibManualAxisSpec {
  key: keyof SpaceCalibManual;
  group: 'position' | 'rotation' | 'scale';
  label: string;
  help: string;
  unit: string;
  min: number;
  max: number;
  fineStep: number;
  coarseStep: number;
  precision: number;
  base: number;
}

export const SPACE_CALIB_MANUAL_AXES: readonly SpaceCalibManualAxisSpec[] = [
  {
    key: 'xCm',
    group: 'position',
    label: '左右位移',
    help: '沿 X 轴左右移动整个追踪空间，用来修正左右偏差。',
    unit: ' cm',
    min: -100,
    max: 100,
    fineStep: 0.5,
    coarseStep: 2,
    precision: 0.5,
    base: 0,
  },
  {
    key: 'yCm',
    group: 'position',
    label: '高度',
    help: '沿 Y 轴上下移动整个追踪空间，用来修正地面高度差。',
    unit: ' cm',
    min: -100,
    max: 100,
    fineStep: 0.5,
    coarseStep: 2,
    precision: 0.5,
    base: 0,
  },
  {
    key: 'zCm',
    group: 'position',
    label: '前后位移',
    help: '沿 Z 轴前后移动整个追踪空间，用来修正前后偏差。',
    unit: ' cm',
    min: -100,
    max: 100,
    fineStep: 0.5,
    coarseStep: 2,
    precision: 0.5,
    base: 0,
  },
  {
    key: 'yawDeg',
    group: 'rotation',
    label: '左右转向',
    help: '绕竖直轴旋转追踪空间。面朝前方却偏向一侧时微调。',
    unit: '°',
    min: -180,
    max: 180,
    fineStep: 0.5,
    coarseStep: 2,
    precision: 0.5,
    base: 0,
  },
  {
    key: 'pitchDeg',
    group: 'rotation',
    label: '前后倾斜',
    help: '调整追踪空间的俯仰角。向前走时追踪位置逐渐升高或降低，可微调此项。',
    unit: '°',
    min: -180,
    max: 180,
    fineStep: 0.5,
    coarseStep: 2,
    precision: 0.5,
    base: 0,
  },
  {
    key: 'rollDeg',
    group: 'rotation',
    label: '左右倾斜',
    help: '调整追踪空间的侧倾角。左右两侧地面高度不一致时微调。',
    unit: '°',
    min: -180,
    max: 180,
    fineStep: 0.5,
    coarseStep: 2,
    precision: 0.5,
    base: 0,
  },
  {
    key: 'scalePct',
    group: 'scale',
    label: '空间缩放',
    help: '调整追踪空间的整体比例。100% 为原始大小，离原点越远，缩放的影响越明显。',
    unit: '%',
    min: 90,
    max: 110,
    fineStep: 0.1,
    coarseStep: 0.5,
    precision: 0.1,
    base: 100,
  },
];

export function roundCalibStep(v: number, step: number): number {
  const inv = Math.round(1 / step);
  return inv > 0 ? Math.round(v * inv) / inv : v;
}

export function readCalibSoundPref(): boolean {
  try {
    const saved = localStorage.getItem(CALIB_SOUND_PREF_KEY);
    if (saved === '0') return false;
    if (saved === '1') return true;
  } catch {
    // ignore
  }
  return true;
}

export function writeCalibSoundPref(enabled: boolean): void {
  try {
    localStorage.setItem(CALIB_SOUND_PREF_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
  if (hasTauri()) {
    void invoke('xjb_set_calib_prefs', { soundEnabled: enabled }).catch(() => {});
  }
}

export function readCalibCountdownPref(fallback = 3): number {
  try {
    const raw = localStorage.getItem(CALIB_COUNTDOWN_PREF_KEY);
    if (raw !== null && raw !== '') {
      const saved = Number(raw);
      if (saved === 0 || saved === 3 || saved === 5) return saved;
    }
  } catch {
    // ignore
  }
  return fallback;
}

export function writeCalibCountdownPref(sec: number): void {
  try {
    localStorage.setItem(CALIB_COUNTDOWN_PREF_KEY, String(sec));
  } catch {
    // ignore
  }
  if (hasTauri()) {
    void invoke('xjb_set_calib_prefs', { countdownSec: sec }).catch(() => {});
  }
}

export async function loadCalibPrefs(): Promise<{ soundEnabled: boolean; countdownSec: number }> {
  if (hasTauri()) {
    try {
      const res = await invoke<{ soundEnabled?: boolean; countdownSec?: number }>(
        'xjb_get_calib_prefs',
      );
      const soundEnabled =
        typeof res?.soundEnabled === 'boolean' ? res.soundEnabled : readCalibSoundPref();
      const countdownSec =
        res?.countdownSec === 0 || res?.countdownSec === 3 || res?.countdownSec === 5
          ? res.countdownSec
          : readCalibCountdownPref(3);
      try {
        localStorage.setItem(CALIB_SOUND_PREF_KEY, soundEnabled ? '1' : '0');
        localStorage.setItem(CALIB_COUNTDOWN_PREF_KEY, String(countdownSec));
      } catch {
        // ignore
      }
      return { soundEnabled, countdownSec };
    } catch {
      // Fall back to localStorage below
    }
  }
  return {
    soundEnabled: readCalibSoundPref(),
    countdownSec: readCalibCountdownPref(3),
  };
}

export class CalibSoundSynth {
  private ctx: AudioContext | null = null;

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.ctx = new Ctor();
    }
    return this.ctx;
  }

  private playWebAudioFallback(kind: 'tick' | 'start' | 'aligned' | 'error'): void {
    void (async () => {
      try {
        const ctx = this.ensureContext();
        if (!ctx) return;
        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        const now = ctx.currentTime + 0.005;
        if (kind === 'tick') {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(880, now);
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.linearRampToValueAtTime(0.32, now + 0.006);
          gain.gain.linearRampToValueAtTime(0.22, now + 0.045);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.1);
          return;
        }
        if (kind === 'start') {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(783.99, now);
          osc.frequency.setValueAtTime(1174.66, now + 0.095);
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.linearRampToValueAtTime(0.36, now + 0.01);
          gain.gain.linearRampToValueAtTime(0.26, now + 0.17);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.26);
          return;
        }
        if (kind === 'error') {
          const notes = [
            { freq: 440, delay: 0, dur: 0.14, peak: 0.3 },
            { freq: 311.13, delay: 0.135, dur: 0.17, peak: 0.3 },
          ];
          for (const n of notes) {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            const t0 = now + n.delay;
            osc.type = 'sine';
            osc.frequency.setValueAtTime(n.freq, t0);
            gain.gain.setValueAtTime(0.0001, t0);
            gain.gain.linearRampToValueAtTime(n.peak, t0 + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(t0);
            osc.stop(t0 + n.dur + 0.01);
          }
          return;
        }
        const notes = [
          { freq: 523.25, delay: 0, dur: 0.19, peak: 0.24 },
          { freq: 659.25, delay: 0.085, dur: 0.2, peak: 0.24 },
          { freq: 783.99, delay: 0.17, dur: 0.29, peak: 0.24 },
          { freq: 1046.5, delay: 0.17, dur: 0.3, peak: 0.2 },
        ];
        for (const n of notes) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          const t0 = now + n.delay;
          osc.type = 'sine';
          osc.frequency.setValueAtTime(n.freq, t0);
          gain.gain.setValueAtTime(0.0001, t0);
          gain.gain.linearRampToValueAtTime(n.peak, t0 + 0.012);
          gain.gain.linearRampToValueAtTime(n.peak * 0.65, t0 + n.dur * 0.45);
          gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.dur);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(t0);
          osc.stop(t0 + n.dur + 0.01);
        }
      } catch {
        // Ignore audio errors on headless or restricted environments
      }
    })();
  }

  public play(kind: 'tick' | 'start' | 'aligned' | 'error'): void {
    if (hasTauri()) {
      void invoke('xjb_play_calib_sound', { kind }).catch(() => {
        this.playWebAudioFallback(kind);
      });
      return;
    }
    this.playWebAudioFallback(kind);
  }

  /**
   * In Tauri desktop/VR runtime, background `telemetry.rs` plays `aligned` / `error` natively
   * directly from the 60 Hz driver stream (even when SteamVR Dashboard is closed or window minimized).
   * In standalone web preview (`!hasTauri()`), trigger WebAudio fallback from UI state transition.
   */
  public playCompletionFromUi(): void {
    if (!hasTauri()) {
      this.playWebAudioFallback('aligned');
    }
  }

  public dispose(): void {
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

type Settings = Partial<SavedSpaceCalibConfig>;
export async function calibrationCommand(
  action: string, params: Record<string, unknown> = {}, profile?: HeadsetProfile,
) {
  return sendTelemetryCmd(calibrationPayload(action, params, profile), true);
}

/** The connected driver owns its configuration. Offline edits go through the native settings store. */
export async function saveCalibration(
  connected: boolean, patch: Settings, profile?: HeadsetProfile, offlineProfileId?: string,
): Promise<Settings> {
  if (connected) {
    if (patch.continuous !== undefined) {
      await calibrationCommand('setContinuous', continuousPayload(patch), profile);
      return patch;
    }
    if (patch.enabled !== undefined || patch.autoApply !== undefined) {
      await calibrationCommand('setEnabled', patch, profile);
      return patch;
    }
    try {
      await calibrationCommand('setPreferences', patch, profile);
      return patch;
    } catch (e) {
      // Older drivers explicitly reject this action and reload settings saved through the bridge.
      if (profile || !/未知校准指令:\s*setPreferences|unknown (?:calibration )?action:?\s*setPreferences/i.test(String(e))) throw e;
    }
  }
  const saved = await callBridge<SavedSpaceCalibConfig>('spacecalib.update_saved_config', {
    ...patch,
    ...(offlineProfileId !== undefined && { profileId: offlineProfileId }),
  });
  if (!saved || typeof saved.enabled !== 'boolean') throw new Error('当前驱动桥未确认校准设置已保存');
  return saved;
}

export interface SetExternalSpaceCalibResult {
  enabled?: boolean;
  autolaunchEnabled?: boolean;
  processRunning?: boolean;
  killedProcesses?: number;
  disabledByXjb?: boolean;
  needsRestart?: boolean;
}

export function isExternalSpaceCalibConflicting(
  ext: ExternalSpaceCalibStatus | null | undefined,
): boolean {
  return Boolean(ext && (ext.enabled || ext.processRunning || ext.autolaunchEnabled));
}

export function isExternalSpaceCalibRestorable(
  ext: ExternalSpaceCalibStatus | null | undefined,
): boolean {
  return Boolean(
    ext?.installed &&
      !ext.enabled &&
      !ext.autolaunchEnabled &&
      !ext.processRunning &&
      ext.disabledByXjb,
  );
}

export function externalSpaceCalibNoticeTitle(
  ext: ExternalSpaceCalibStatus | null | undefined,
): string {
  if (ext?.processRunning) return '检测到外部 SpaceCalibrator 正在运行';
  if (ext?.enabled) return '检测到外部 SpaceCalibrator 驱动已启用';
  return '检测到外部 SpaceCalibrator 仍开启了 SteamVR 自启';
}

export async function setExternalSpaceCalibEnabled(
  telemetryConnected: boolean,
  enabled: boolean,
): Promise<SetExternalSpaceCalibResult> {
  // Sync vrserver.exe in-memory VRSettings first while SteamVR is live so closing/restarting
  // SteamVR won't flush a stale cached value back over our steamvr.vrsettings edit.
  if (telemetryConnected) {
    await calibrationCommand('setExternalDriver', { enabled }).catch(() => {});
  }
  return callBridge<SetExternalSpaceCalibResult>('spacecalib.set_external_enabled', { enabled });
}

export function formatExternalSpaceCalibToast(
  enable: boolean,
  res: SetExternalSpaceCalibResult | null | undefined,
): { message: string; isError: boolean } {
  if (!enable) {
    if (res?.processRunning) {
      return {
        message:
          '已停用外部驱动与自启，但外部 SpaceCalibrator 进程仍在运行（可能以管理员权限启动），请手动退出',
        isError: true,
      };
    }
    const detail =
      typeof res?.killedProcesses === 'number' && res.killedProcesses > 0
        ? '并已关闭运行中的进程'
        : '（含驱动与自启）';
    return {
      message: res?.needsRestart
        ? `已停用外部 SpaceCalibrator${detail}，重启 SteamVR 后驱动彻底卸载`
        : `已停用外部 SpaceCalibrator${detail}`,
      isError: false,
    };
  }
  return {
    message: res?.needsRestart
      ? '已恢复启用外部 SpaceCalibrator，重启 SteamVR 后生效'
      : '已恢复启用外部 SpaceCalibrator',
    isError: false,
  };
}
