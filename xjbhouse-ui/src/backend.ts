import type { UpdateConfirmation } from './lib/updateConfirmation';
import { hasTauri } from './runtime';
import { createJobObserver } from './lib/jobObserver';
import type { JobStatus } from './types';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export type WindowResizeDirection = Parameters<
  ReturnType<typeof getCurrentWindow>['startResizeDragging']
>[0];
import type { AppInfo, ChangelogFetchResult, FaceCustomRule, FacePluginBundleState, OtaChannelMode, OtaCheckResult, OtaProgressEvent, TelemetryLog, TelemetryState, VrInputEvent } from './types';

export function formatBridgeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}


export interface DiagnosticBundleResult {
  fileName: string;
  path: string;
  directory: string;
  included: number;
  skipped: number;
  bytes: number;
}

export async function exportDiagnosticBundle(logs: TelemetryLog[]): Promise<DiagnosticBundleResult> {
  if (!hasTauri()) throw new Error('浏览器预览无法导出本机真实诊断 ZIP，请使用桌面版。');
  return invoke<DiagnosticBundleResult>('xjb_diagnostics_export', { logs: logs.slice(-600) });
}

export async function openDiagnosticBundle(fileName?: string): Promise<string> {
  if (!hasTauri()) throw new Error('浏览器预览无法打开本机文件。');
  return invoke<string>('xjb_diagnostics_open_report', { fileName: fileName ?? null });
}

export function appendDiagnosticMessages(entries: Array<{ level: string; text: string }>): void {
  if (!hasTauri() || !entries.length) return;
  const time = Date.now();
  // Persist only UI-origin messages; the driver's own on-disk stream is not duplicated.
  for (let i=0; i<entries.length; i+=100) {
    const batch=entries.slice(i,i+100).map(e=>({level:e.level,text:e.text.slice(0,4096),time_ms_utc:time}));
    void invoke('xjb_diagnostics_ui_messages',{entries:batch}).catch(()=>{});
  }
}
export async function getAppInfo(): Promise<AppInfo> {
  if (!hasTauri()) {
    const searchParams =
      typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const isUrlOverlay = searchParams?.get('overlay') === '1';
    const isOfflineMock = searchParams?.get('offline') === '1';
    return {
      product: 'XJBHouse',
      version: '1.3.6.05-web',
      bridge_loaded: true,
      bridge_path: 'web-preview-mock',
      telemetry_port: 36840,
      telemetry_connected: !isOfflineMock,
      vr_overlay_running: isUrlOverlay,
      vr_overlay_visible: isUrlOverlay,
      launch: {
        overlay_mode: isUrlOverlay,
        driver_dir: null,
        initial_page: null,
        open_tab: null,
        ota_rollback_error: searchParams?.get('otaRollbackError') || null,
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
    const isOfflineMock =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('offline') === '1';
    const { getWebPreviewState, cloneMockTelemetry } = await import('./preview/state');
    const st = getWebPreviewState();
    return {
      connected: !isOfflineMock,
      port: 36840,
      state: isOfflineMock ? null : cloneMockTelemetry(st.telemetry),
      logs: isOfflineMock ? [] : st.logs.map((item) => ({ ...item })),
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

export const hardwareJobs = createJobObserver(params => callBridge<JobStatus>('job.status', params));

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

export function setUiVisible(visible: boolean): void {
  if (!hasTauri()) return;
  invoke('xjb_set_ui_visible', { visible }).catch(() => {});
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
      currentVersion: '1.3.6.05-web',
      latestVersion: isOutdatedMock ? '1.4.0' : '1.3.6.05',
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

export async function fetchAppChangelog(
  channel: OtaChannelMode = 'auto',
  customMirror = '',
  forceRefresh = false,
): Promise<ChangelogFetchResult> {
  if (!hasTauri()) {
    const isOutdatedMock =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('outdated') === '1';
    return {
      entries: isOutdatedMock
        ? [
            {
              tag: 'v1.4.0',
              releaseName: 'XJBHouse v1.4.0 稳定版',
              notes:
                '### 本次更新亮点\n- **驱动页实时更新日志**：支持在线拉取 GitHub Releases 历史版本并内置离线兜底\n- **射频趋势与信道拉黑**：新增 1Hz 信号/丢包双轴曲线与 16 信道可点击拉黑统计\n- **头显校准与 VR 面板**：修复外部 SpaceCalibrator 残留自启与 VR 滑条粘连',
              publishedAt: '2026-12-08T01:00:00Z',
              releasePageUrl: 'https://github.com/Claranceyy/XJBHouse/releases/tag/v1.4.0',
            },
          ]
        : [],
      source: isOutdatedMock ? 'preview-mock' : '',
      error: '',
    };
  }
  return invoke<ChangelogFetchResult>('xjb_fetch_changelog', {
    channel,
    customMirror,
    forceRefresh,
  });
}

export async function downloadAndApplyUpdate(
  downloadUrl: string,
  confirmation: UpdateConfirmation,
  channel: OtaChannelMode = 'auto',
  customMirror = '',
): Promise<void> {
  if (!hasTauri()) {
    const { emitWebEvent } = await import('./preview/state');
    const total = 18_432_000;
    const steps: OtaProgressEvent[] = [
      {
        stage: 'downloading',
        percent: 24,
        downloadedBytes: Math.round(total * 0.24),
        totalBytes: total,
        message: '正在下载模拟更新包 (24%)...',
      },
      {
        stage: 'downloading',
        percent: 68,
        downloadedBytes: Math.round(total * 0.68),
        totalBytes: total,
        message: '正在下载模拟更新包 (68%)...',
      },
      {
        stage: 'verifying',
        percent: 88,
        downloadedBytes: total,
        totalBytes: total,
        message: '正在校验 SHA-256 摘要...',
      },
      {
        stage: 'extracting',
        percent: 96,
        downloadedBytes: total,
        totalBytes: total,
        message: '正在解压缩更新文件...',
      },
      {
        stage: 'done',
        percent: 100,
        downloadedBytes: total,
        totalBytes: total,
        message: '模拟更新流程完成（浏览器预览不覆盖本地文件）',
      },
    ];
    for (const ev of steps) {
      emitWebEvent('xjb://ota-progress', ev);
      await new Promise((resolve) => window.setTimeout(resolve, 260));
    }
    return;
  }
  await invoke('xjb_apply_update', { downloadUrl, channel, customMirror, confirmation });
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

export async function setVrOverlayHighFps(active: boolean): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_vr_overlay_set_high_fps', { active });
  } catch {
    // ignore in desktop / older host
  }
}

export async function setFlashGuard(active: boolean): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_flash_guard', { active });
  } catch {
    // ignore in preview / older host
  }
}

export interface PicoConnectFtStatus {
  installed: boolean;
  configured: boolean;
  hasBackup: boolean;
  picoRunning: boolean;
  path: string;
  parseError: string | null;
}

export interface PicoConnectConfigResult extends PicoConnectFtStatus {
  ok: boolean;
  verified: boolean;
  message: string;
}

let mockPicoConfigured = false;
const MOCK_PICO_CONFIG_PATH = 'C:\\Users\\demo\\AppData\\Roaming\\PICO Connect\\setting.json';

export async function getPicoConnectFaceTrackingStatus(): Promise<PicoConnectFtStatus> {
  if (!hasTauri()) {
    return {
      installed: true,
      configured: mockPicoConfigured,
      hasBackup: mockPicoConfigured,
      picoRunning: false,
      path: MOCK_PICO_CONFIG_PATH,
      parseError: null,
    };
  }
  return invoke<PicoConnectFtStatus>('xjb_get_pico_connect_ft_status');
}

export async function configurePicoConnectFaceTracking(): Promise<PicoConnectConfigResult> {
  if (!hasTauri()) {
    mockPicoConfigured = true;
    return {
      ok: true,
      verified: true,
      installed: true,
      configured: true,
      hasBackup: true,
      picoRunning: false,
      path: MOCK_PICO_CONFIG_PATH,
      parseError: null,
      message: '已写入 PICO Connect 面捕兼容模式并通过校验 (UDP 29765)',
    };
  }
  return invoke<PicoConnectConfigResult>('xjb_configure_pico_connect_ft');
}

export async function restorePicoConnectFaceTracking(): Promise<PicoConnectConfigResult> {
  if (!hasTauri()) {
    mockPicoConfigured = false;
    return {
      ok: true,
      verified: true,
      installed: true,
      configured: false,
      hasBackup: false,
      picoRunning: false,
      path: MOCK_PICO_CONFIG_PATH,
      parseError: null,
      message: '已恢复 PICO Connect 默认面捕配置并通过校验',
    };
  }
  return invoke<PicoConnectConfigResult>('xjb_restore_pico_connect_ft');
}

export type { OtaChannelMode, OtaCheckResult, OtaProgressEvent, VrInputEvent };
