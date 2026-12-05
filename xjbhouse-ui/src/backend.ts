import { hasTauri } from './runtime';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export type WindowResizeDirection = Parameters<
  ReturnType<typeof getCurrentWindow>['startResizeDragging']
>[0];
import type { AppInfo, DeviceMismatchError, FaceCustomRule, FacePluginBundleState, OtaChannelMode, OtaCheckResult, OtaProgressEvent, TelemetryLog, TelemetryState, VrInputEvent } from './types';

export const DEVICE_MISMATCH_PREFIX = 'XJB_DEVICE_MISMATCH::';

export function parseDeviceMismatchError(err: unknown): DeviceMismatchError | null {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const idx = raw.indexOf(DEVICE_MISMATCH_PREFIX);
  if (idx === -1) return null;
  try {
    const parsed = JSON.parse(
      raw.slice(idx + DEVICE_MISMATCH_PREFIX.length),
    ) as Partial<DeviceMismatchError>;
    if (!parsed || typeof parsed !== 'object') return null;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim()
        : '目标设备的实际型号与界面上次扫描记录不一致。';
    const message =
      typeof parsed.message === 'string' && parsed.message.trim()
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


export async function getAppInfo(): Promise<AppInfo> {
  if (!hasTauri()) {
    const isUrlOverlay =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('overlay') === '1';
    return {
      product: 'XJBHouse',
      version: '1.3.5-web',
      bridge_loaded: true,
      bridge_path: 'web-preview-mock',
      telemetry_port: 36840,
      telemetry_connected: true,
      vr_overlay_running: isUrlOverlay,
      vr_overlay_visible: isUrlOverlay,
      launch: {
        overlay_mode: isUrlOverlay,
        driver_dir: null,
        initial_page: null,
        open_tab: null,
      },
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
    const { getWebPreviewState, cloneMockTelemetry } = await import('./preview/state');
    const st = getWebPreviewState();
    return {
      connected: true,
      port: 36840,
      state: cloneMockTelemetry(st.telemetry),
      logs: [],
    };
  }
  return invoke('xjb_telemetry_snapshot');
}

export async function sendTelemetryCmd(command: Record<string, unknown>, waitForReply = false): Promise<number> {
  if (!hasTauri()) {
    const { mockHandleTelemetryCmd } = await import('./preview/commands');
    return mockHandleTelemetryCmd(command);
  }
  return invoke<number>('xjb_telemetry_cmd', { command, waitForReply });
}

export async function callBridge<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  if (!hasTauri()) {
    const { mockBridgeInvoke } = await import('./preview/commands');
    return mockBridgeInvoke<T>(method, params);
  }
  return invoke<T>('xjb_bridge_invoke', { method, params });
}

export async function toggleVrOverlay(enable: boolean): Promise<boolean> {
  if (!hasTauri()) return enable;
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
  if (!hasTauri()) {
    const { webEventListeners } = await import('./preview/state');
    let set = webEventListeners.get(name);
    if (!set) {
      set = new Set();
      webEventListeners.set(name, set);
    }
    const fn = (p: unknown) => handler(p as T);
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }
  return listen<T>(name, (ev) => handler(ev.payload));
}

export async function checkAppUpdate(
  channel: OtaChannelMode = 'auto',
  customMirror = '',
): Promise<OtaCheckResult> {
  if (!hasTauri()) {
    const isOutdatedMock =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('outdated') === '1';
    return {
      currentVersion: '1.3.5-web',
      latestVersion: isOutdatedMock ? '1.4.0' : '1.3.5',
      hasUpdate: isOutdatedMock,
      releaseName: isOutdatedMock ? 'XJBHouse v1.4.0 稳定版' : '',
      notes: isOutdatedMock
        ? '1. 逃离塔科夫风格躯体电量面板\n2. 连续校准光学抗闪烁与头追防休眠优化'
        : '',
      publishedAt: isOutdatedMock ? '2026-12-05' : '',
      assetName: isOutdatedMock ? 'xjbhouse-windows-x64.zip' : '',
      assetSize: isOutdatedMock ? 18_432_000 : 0,
      downloadUrl: isOutdatedMock ? 'https://example.com/xjbhouse-windows-x64.zip' : '',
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

let mockWindowMaximized = false;
const mockWindowMaxListeners = new Set<(maximized: boolean) => void>();

export async function minimizeMainWindow(): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().minimize();
  } catch {
    // ignore
  }
}

export async function toggleMaximizeMainWindow(): Promise<boolean> {
  if (!hasTauri()) {
    mockWindowMaximized = !mockWindowMaximized;
    mockWindowMaxListeners.forEach((cb) => cb(mockWindowMaximized));
    return mockWindowMaximized;
  }
  try {
    const win = getCurrentWindow();
    await win.toggleMaximize();
    return await win.isMaximized();
  } catch {
    return false;
  }
}

export async function closeMainWindow(): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().close();
  } catch {
    // ignore
  }
}

export async function isMainWindowMaximized(): Promise<boolean> {
  if (!hasTauri()) return mockWindowMaximized;
  try {
    return await getCurrentWindow().isMaximized();
  } catch {
    return false;
  }
}

export async function onMainWindowMaximizedChange(
  handler: (maximized: boolean) => void,
): Promise<UnlistenFn> {
  if (!hasTauri()) {
    mockWindowMaxListeners.add(handler);
    return () => {
      mockWindowMaxListeners.delete(handler);
    };
  }
  const win = getCurrentWindow();
  return win.onResized(async () => {
    try {
      handler(await win.isMaximized());
    } catch {
      // ignore
    }
  });
}

export async function startMainWindowDrag(): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().startDragging();
  } catch {
    // ignore
  }
}

export async function startMainWindowResize(direction: WindowResizeDirection): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().startResizeDragging(direction);
  } catch {
    // ignore
  }
}

export type WindowHudMode = 'normal' | 'mini' | 'silhouette';

export async function setHudWindowMode(
  mode: WindowHudMode,
  alwaysOnTop?: boolean,
): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_hud_window_mode', {
      mode,
      alwaysOnTop: alwaysOnTop ?? null,
    });
  } catch {
    // ignore
  }
}

export async function setWindowAlwaysOnTop(enabled: boolean): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_always_on_top', { enabled });
  } catch {
    // ignore
  }
}

export async function detectRunningStreamers(): Promise<string[]> {
  if (!hasTauri()) {
    const preset =
      typeof window !== 'undefined'
        ? (new URLSearchParams(window.location.search).get('hmd') || '').toLowerCase()
        : '';
    if (preset === 'picospace' || preset === 'pico4') return ['pico_connect'];
    if (preset === 'avp' || preset === 'visionpro') return ['alvr'];
    if (preset === 'pimax') return ['pimax_play'];
    if (preset === 'varjo') return ['varjo_base'];
    if (preset === 'index' || preset === 'vivepro' || preset === 'beyond' || preset === 'psvr2') {
      return [];
    }
    return ['virtual_desktop'];
  }
  try {
    const list = await invoke<string[]>('xjb_detect_streamers');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function listFacePlugins(): Promise<FacePluginBundleState> {
  if (!hasTauri()) {
    return structuredClone((await import('./preview/state')).getWebPreviewState().facePlugins);
  }
  return invoke<FacePluginBundleState>('xjb_face_plugins_list');
}

export function facePluginId(raw: string): string {
  let id = '';
  for (const ch of raw.trim()) {
    if (/^[a-zA-Z0-9_-]$/.test(ch)) id += ch.toLowerCase();
    else if (/^[\s.]$/.test(ch) && id && !id.endsWith('-')) id += '-';
    if (id.length === 48) break;
  }
  return id.replace(/^-+|-+$/g, '');
}

export async function importFacePlugin(
  rawJson: string,
  fileName?: string,
  replaceRevision?: string,
): Promise<FacePluginBundleState> {
  if (!hasTauri()) {
    const st = (await import('./preview/state')).getWebPreviewState();
    const parsed = JSON.parse(rawJson.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const name = String(parsed.name || fileName?.replace(/\.json$/i, '') || '自定义面捕插件');
    const id = facePluginId(String(parsed.id || name));
    if (!id) throw Error('请提供含英文字母或数字的插件 ID');
    const executable = String(parsed.executable || '');
    const kind =
      parsed.kind === 'process_plugin' || executable ? 'process_plugin' : 'mapping_pack';
    const rules: FaceCustomRule[] = Array.isArray(parsed.rules)
      ? (parsed.rules as Partial<FaceCustomRule>[]).map((r, i) => ({
          id: r.id || `${id}_r${i + 1}`,
          packName: r.packName || name,
          sourceParam: String(r.sourceParam || ''),
          targetAddress: String(r.targetAddress || ''),
          scale: Number(r.scale ?? 1),
          offset: Number(r.offset ?? 0),
          clampMin: Number(r.clampMin ?? -1),
          clampMax: Number(r.clampMax ?? 1),
          invert: Boolean(r.invert),
          asBool: Boolean(r.asBool),
          boolThreshold: Number(r.boolThreshold ?? 0.5),
          enabled: r.enabled !== false,
        }))
      : [];
    if (kind === 'mapping_pack' && rules.length === 0) {
      throw new Error('映射规则包至少需要包含 1 条有效 rules 规则');
    }
    const old = st.facePlugins.plugins.find((p) => p.id === id);
    if (old && (!replaceRevision || old.revision !== replaceRevision)) throw Error('请重新确认替换插件');
    st.facePlugins.plugins = st.facePlugins.plugins.filter((p) => p.id !== id);
    st.facePlugins.plugins.push({
      revision: crypto.randomUUID(),
      id,
      kind,
      name,
      version: String(parsed.version || '1.0.0'),
      author: String(parsed.author || ''),
      description: String(parsed.description || ''),
      enabled: kind === 'mapping_pack',
      running: false,
      pid: null,
      ruleCount: rules.length,
      rules,
      executable,
      args: Array.isArray(parsed.args) ? parsed.args.map(String) : [],
      protocol: String(parsed.protocol || 'xjb-osc'),
      filePath: `${st.facePlugins.pluginsDir}\\${id}.json`,
    });
    st.facePlugins.activeRules = st.facePlugins.plugins
      .filter((p) => p.enabled && p.kind === 'mapping_pack')
      .flatMap((p) => p.rules.filter((r) => r.enabled));
    return structuredClone(st.facePlugins);
  }
  return invoke<FacePluginBundleState>('xjb_face_plugin_import', {
    fileName: fileName ?? null,
    rawJson, replaceRevision,
  });
}

export async function setFacePluginEnabled(
  id: string,
  enabled: boolean,
  oscInPort = 9025,
  approvedRevision?: string,
): Promise<FacePluginBundleState> {
  if (!hasTauri()) {
    const st = (await import('./preview/state')).getWebPreviewState();
    for (const p of st.facePlugins.plugins) {
      if (p.id === id) {
        if (p.kind === 'process_plugin' && enabled && (!approvedRevision || approvedRevision !== p.revision)) {
          throw Error('请重新确认外部程序');
        }
        p.enabled = enabled;
        p.running = p.kind === 'process_plugin' && enabled;
      }
    }
    st.facePlugins.activeRules = st.facePlugins.plugins
      .filter((p) => p.enabled && p.kind === 'mapping_pack')
      .flatMap((p) => p.rules.filter((r) => r.enabled));
    return structuredClone(st.facePlugins);
  }
  return invoke<FacePluginBundleState>('xjb_face_plugin_set_enabled', {
    id,
    enabled,
    oscInPort, approvedRevision,
  });
}

export async function removeFacePlugin(id: string): Promise<FacePluginBundleState> {
  if (!hasTauri()) {
    const st = (await import('./preview/state')).getWebPreviewState();
    st.facePlugins.plugins = st.facePlugins.plugins.filter((p) => p.id !== id);
    st.facePlugins.activeRules = st.facePlugins.plugins
      .filter((p) => p.enabled && p.kind === 'mapping_pack')
      .flatMap((p) => p.rules.filter((r) => r.enabled));
    return structuredClone(st.facePlugins);
  }
  return invoke<FacePluginBundleState>('xjb_face_plugin_remove', { id });
}

export async function openFacePluginsDir(): Promise<string> {
  if (!hasTauri()) {
    return (await import('./preview/state')).getWebPreviewState().facePlugins.pluginsDir;
  }
  return invoke<string>('xjb_face_plugins_open_dir');
}

export type { OtaChannelMode, OtaCheckResult, OtaProgressEvent, VrInputEvent };
