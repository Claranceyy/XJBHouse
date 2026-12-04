import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AppInfo,
  DeviceMismatchError,
  OtaChannelMode,
  OtaCheckResult,
  OtaProgressEvent,
  TelemetryLog,
  TelemetryState,
  VrInputEvent,
} from './types';

export const DEVICE_MISMATCH_PREFIX = 'XJB_DEVICE_MISMATCH::';

export function parseDeviceMismatchError(err: unknown): DeviceMismatchError | null {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const idx = raw.indexOf(DEVICE_MISMATCH_PREFIX);
  if (idx === -1) return null;
  try {
    const parsed = JSON.parse(raw.slice(idx + DEVICE_MISMATCH_PREFIX.length)) as Partial<DeviceMismatchError>;
    if (!parsed || typeof parsed !== 'object') return null;
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim()
      : '目标设备的实际型号与界面上次扫描记录不一致。';
    const message = typeof parsed.message === 'string' && parsed.message.trim()
      ? parsed.message.trim()
      : `设备型号校验未通过，已拒绝写入：${reason}`;
    return {
      message,
      target: typeof parsed.target === 'string' ? parsed.target : '',
      expectedModel: typeof parsed.expectedModel === 'string' ? parsed.expectedModel : '',
      actualModel: typeof parsed.actualModel === 'string' ? parsed.actualModel : '',
      reason,
    };
  } catch {
    return null;
  }
}

export function formatBridgeError(err: unknown): string {
  const mismatch = parseDeviceMismatchError(err);
  if (mismatch) return mismatch.message;
  return err instanceof Error ? err.message : String(err);
}

function hasTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getAppInfo(): Promise<AppInfo> {
  if (!hasTauri()) {
    return {
      product: 'XJBHouse',
      version: '1.2.0-web',
      bridge_loaded: false,
      bridge_path: null,
      telemetry_port: 36840,
      telemetry_connected: false,
      vr_overlay_running: false,
      vr_overlay_visible: false,
      launch: { overlay_mode: false, driver_dir: null, initial_page: null, open_tab: null },
    };
  }
  return invoke<AppInfo>('xjb_app_info');
}

export async function getTelemetrySnapshot(): Promise<{
  connected: boolean;
  port: number;
  state: TelemetryState | null;
  logs: TelemetryLog[];
}> {
  if (!hasTauri()) {
    return { connected: false, port: 36840, state: null, logs: [] };
  }
  return invoke('xjb_telemetry_snapshot');
}

export async function sendTelemetryCmd(command: Record<string, unknown>): Promise<number> {
  if (!hasTauri()) {
    throw new Error('当前处于浏览器预览模式');
  }
  return invoke<number>('xjb_telemetry_cmd', { command });
}

export async function callBridge<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  if (!hasTauri()) {
    throw new Error('硬件桥接仅在桌面/VR 原生端可用');
  }
  return invoke<T>('xjb_bridge_invoke', { method, params });
}

export async function toggleVrOverlay(enable: boolean): Promise<boolean> {
  if (!hasTauri()) return false;
  return invoke<boolean>('xjb_toggle_vr_overlay', { enable });
}

export async function setWindowTheme(mode: 'system' | 'light' | 'dark'): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_theme', { mode });
  } catch {
    // Ignore on platforms where runtime theme switching isn't supported
  }
}

export async function showVrKeyboard(
  description: string,
  existing: string,
  userValue: number,
): Promise<boolean> {
  if (!hasTauri()) return false;
  return invoke<boolean>('xjb_vr_keyboard', { description, existing, userValue });
}

export async function onEvent<T>(name: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  if (!hasTauri()) return () => {};
  return listen<T>(name, (ev) => handler(ev.payload));
}

export async function checkAppUpdate(
  channel: OtaChannelMode = 'auto',
  customMirror = '',
): Promise<OtaCheckResult> {
  if (!hasTauri()) {
    return {
      currentVersion: '1.2.0-web',
      latestVersion: '1.2.0',
      hasUpdate: false,
      releaseName: '',
      notes: '',
      publishedAt: '',
      assetName: '',
      assetSize: 0,
      downloadUrl: '',
      releasePageUrl: 'https://github.com/Claranceyy/XJBHouse/releases/latest',
      source: 'preview',
      error: '',
    };
  }
  return invoke<OtaCheckResult>('xjb_check_update', { channel, customMirror });
}

export async function downloadAndApplyUpdate(
  downloadUrl: string,
  channel: OtaChannelMode = 'auto',
  customMirror = '',
): Promise<void> {
  if (!hasTauri()) {
    throw new Error('在线更新仅在桌面端可用');
  }
  await invoke('xjb_apply_update', { downloadUrl, channel, customMirror });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!hasTauri()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  await invoke('xjb_open_external', { url });
}

export async function notifyUser(params: {
  title: string;
  body: string;
  vrText?: string;
  persistent?: boolean;
  dedupeKey?: string;
  targetTab?: string;
}): Promise<boolean> {
  if (!hasTauri()) return false;
  try {
    return await invoke<boolean>('xjb_notify_user', {
      title: params.title,
      body: params.body,
      vrText: params.vrText ?? null,
      persistent: params.persistent ?? false,
      dedupeKey: params.dedupeKey ?? null,
      targetTab: params.targetTab ?? null,
    });
  } catch {
    return false;
  }
}

export type { OtaChannelMode, OtaCheckResult, OtaProgressEvent, VrInputEvent };
