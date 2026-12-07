import type { TelemetryHmd } from '../types';

const STREAMER_DISPLAY_NAMES: Record<string, string> = {
  virtual_desktop: 'Virtual Desktop',
  pico_connect: 'PICO Connect',
  alvr: 'ALVR',
  steam_link: 'Steam Link',
  quest_link: 'Quest Link',
  pimax_play: 'Pimax Play',
  varjo_base: 'Varjo Base',
  vive_streaming: 'VIVE Streaming',
  ivry: 'iVRy',
};

export interface ResolvedHmdStatusMeta {
  sourceName: string;
  linkKind: 'wireless' | 'wired' | 'unknown';
  /** 顶栏连接方式短标签（'无线' | '有线'，无法确定时为空串） */
  linkLabel: string;
  isStreaming: boolean;
  /** 有效头显电量 1..100；未提供或 <= 0 占位值时为 null */
  batteryPct: number | null;
  /** 仅当存在有效电量且明确充电中时为 true */
  charging: boolean;
  /** 塔科夫 HUD 头显槽右上角在无电量时的状态标签（'无线' | '有线' | '在线'） */
  hudStatusLabel: string;
  /** 头显状态栏或 HUD 详情在无电量时的回退文案（不显示假电量） */
  powerStateLabel: string;
}

/**
 * 校验并归一化 OpenVR 头显/串流外设电量：
 * 已开机在线的设备上报 <= 0（如 Virtual Desktop 未同步时的 0.0f 占位值）视为未拿到有效电量，返回 null。
 */
export function normalizeOpenVrBatteryPct(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  if (pct <= 0 || pct > 105) return null;
  return Math.min(100, pct);
}

export function resolveHmdStatusMeta(
  hmd: TelemetryHmd | null | undefined,
  runningStreamers: string[] = [],
): ResolvedHmdStatusMeta {
  if (!hmd || !hmd.connected) {
    return {
      sourceName: '未连接',
      linkKind: 'unknown',
      linkLabel: '',
      isStreaming: false,
      batteryPct: null,
      charging: false,
      hudStatusLabel: '离线',
      powerStateLabel: '离线',
    };
  }

  const batteryPct = normalizeOpenVrBatteryPct(hmd.battery);
  const charging = batteryPct !== null && Boolean(hmd.charging);

  const ts = (hmd.trackingSystem || '').toLowerCase();
  const rr = (hmd.resourceRoot || '').toLowerCase();
  const reg = (hmd.registeredDeviceType || '').toLowerCase();
  const drv = (hmd.driverVersion || '').toLowerCase();
  const mfg = (hmd.manufacturer || '').toLowerCase();
  const sig = `${ts} ${rr} ${reg} ${drv} ${mfg}`;

  const has = (id: string) => runningStreamers.includes(id);
  const realStreamers = runningStreamers.filter((id) => !id.startsWith('usb_'));

  let sourceName = '';
  let isStreaming = !hmd.nativeLighthouse;

  if (hmd.nativeLighthouse || ts === 'lighthouse') {
    sourceName = '原生光学';
    isStreaming = false;
  } else if (ts === 'pico') {
    sourceName = 'PICO Connect';
  } else if (rr.includes('virtualdesktop') || sig.includes('virtualdesktop') || sig.includes('virtual desktop')) {
    sourceName = 'Virtual Desktop';
  } else if (sig.includes('alvr')) {
    sourceName = 'ALVR';
  } else if (sig.includes('steamlink') || sig.includes('vrlink')) {
    sourceName = 'Steam Link';
  } else if (sig.includes('wivrn')) {
    sourceName = 'WiVRn';
  } else if (sig.includes('pico')) {
    sourceName = 'PICO Connect';
  } else if (sig.includes('pimax') || sig.includes('aapvr')) {
    sourceName = 'Pimax Play';
    isStreaming = false;
  } else if (sig.includes('varjo')) {
    sourceName = 'Varjo Base';
    isStreaming = false;
  } else if (sig.includes('psvr2')) {
    sourceName = 'PS VR2 驱动';
    isStreaming = false;
  } else if (sig.includes('ivry')) {
    sourceName = 'iVRy';
  } else if (sig.includes('holographic') || sig.includes('wmr')) {
    sourceName = 'Windows MR';
    isStreaming = false;
  } else if (ts === 'oculus' || sig.includes('oculus')) {
    if (has('virtual_desktop')) sourceName = 'Virtual Desktop';
    else if (has('alvr')) sourceName = 'ALVR';
    else if (has('steam_link')) sourceName = 'Steam Link';
    else if (has('pico_connect')) sourceName = 'PICO Connect';
    else sourceName = 'Quest Link';
  } else if (realStreamers.length > 0) {
    sourceName = STREAMER_DISPLAY_NAMES[realStreamers[0]] || realStreamers[0];
  } else {
    sourceName = hmd.trackingSystem ? `${hmd.trackingSystem} 串流` : '串流混搭';
  }

  let linkKind: 'wireless' | 'wired' | 'unknown' = 'unknown';
  if (typeof hmd.wireless === 'boolean') {
    linkKind = hmd.wireless ? 'wireless' : 'wired';
  } else if (!isStreaming) {
    linkKind = batteryPct !== null ? 'wireless' : 'wired';
  } else if (
    sourceName === 'Virtual Desktop' ||
    sourceName === 'Steam Link' ||
    sourceName === 'WiVRn'
  ) {
    linkKind = 'wireless';
  } else if (sourceName === 'PICO Connect') {
    if (runningStreamers.length > 0) {
      linkKind = has('usb_pico') ? 'wired' : 'wireless';
    }
  } else if (ts === 'oculus' || sig.includes('oculus')) {
    if (sourceName !== 'ALVR' && runningStreamers.length > 0) {
      linkKind = has('usb_quest') ? 'wired' : 'wireless';
    }
  }

  if (sourceName === 'Quest Link' && linkKind === 'wireless') {
    sourceName = 'Quest AirLink';
  }

  const linkLabel =
    linkKind === 'wireless' ? '无线' : linkKind === 'wired' ? '有线' : '';

  const hudStatusLabel =
    linkKind === 'wireless' ? '无线' : linkKind === 'wired' ? '有线' : '在线';

  const powerStateLabel =
    batteryPct !== null
      ? `${batteryPct}%${charging ? ' ⚡' : ''}`
      : !isStreaming && linkKind === 'wired'
        ? '有线供电'
        : '在线';

  return {
    sourceName,
    linkKind,
    linkLabel,
    isStreaming,
    batteryPct,
    charging,
    hudStatusLabel,
    powerStateLabel,
  };
}
