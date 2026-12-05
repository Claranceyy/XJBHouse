import { calibrationCommand, saveCalibration } from '../calibration';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdjustmentsHorizontalIcon,
  ArrowPathIcon,
  ChevronDownIcon,
  ExclamationTriangleIcon,
  PlayIcon,
  StopIcon,
  WifiIcon,
} from '@heroicons/react/20/solid';
import { callBridge, detectRunningStreamers } from '../backend';
import { HmdProductStage, resolveHmdProductArt } from '../components/HmdProductArt';
import {
  HBadge,
  HBetaBadge,
  HButton,
  HCard,
  HSelect,
  HSlider,
  HSwitch,
  HSwitchRow,
  type BadgeTone,
  type SelectOption,
} from '../components/ui';
import type {
  BridgeDongle,
  ExternalSpaceCalibStatus,
  SavedSpaceCalibConfig,
  SpaceCalibManual,
  SpaceCalibState,
  TelemetryDevice,
  TelemetryExternalDevice,
  TelemetryHmd,
  TelemetryState,
} from '../types';

type CalibSpeed = 'fast' | 'normal' | 'slow';

const SOUND_PREF_KEY = 'xjb-calib-sound';

const DEFAULT_MANUAL: SpaceCalibManual = {
  xCm: 0,
  yCm: 0,
  zCm: 0,
  yawDeg: 0,
  pitchDeg: 0,
  rollDeg: 0,
  scalePct: 100,
};

const DEFAULT_SAVED_CONFIG: SavedSpaceCalibConfig = {
  enabled: true,
  autoApply: true,
  speed: 'normal',
  refSerial: 'hmd',
  targetSerial: '',
  continuous: false,
  contTrackerSerial: '',
  hideHeadTracker: true,
};

const SPEED_OPTIONS: SelectOption<CalibSpeed>[] = [
  { value: 'fast', label: '快速（约 4~6 秒）' },
  { value: 'normal', label: '标准（约 8~12 秒）' },
  { value: 'slow', label: '精细（约 15~20 秒）' },
];

const COUNTDOWN_OPTIONS: SelectOption<number>[] = [
  { value: 3, label: '3 秒' },
  { value: 5, label: '5 秒' },
  { value: 0, label: '立即' },
];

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

interface ResolvedHmdConnectionMeta {
  sourceName: string;
  linkKind: 'wireless' | 'wired' | 'unknown';
  linkLabel: string;
  isStreaming: boolean;
}

function resolveHmdConnectionMeta(
  hmd: TelemetryHmd | null,
  runningStreamers: string[],
  hmdBatPct: number | null,
): ResolvedHmdConnectionMeta {
  if (!hmd) {
    return { sourceName: '未连接', linkKind: 'unknown', linkLabel: '--', isStreaming: false };
  }

  const ts = (hmd.trackingSystem || '').toLowerCase();
  const reg = (hmd.registeredDeviceType || '').toLowerCase();
  const drv = (hmd.driverVersion || '').toLowerCase();
  const sig = `${ts} ${reg} ${drv}`;
  const has = (id: string) => runningStreamers.includes(id);

  let sourceName = '';
  let isStreaming = !hmd.nativeLighthouse;

  if (hmd.nativeLighthouse || ts === 'lighthouse') {
    sourceName = '原生光学';
    isStreaming = false;
  } else if (sig.includes('virtualdesktop') || sig.includes('virtual desktop')) {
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
    // Virtual Desktop / ALVR / Steam Link 在 SteamVR 中常伪装为 oculus，需要结合运行中串流进程精准区分
    if (has('virtual_desktop')) sourceName = 'Virtual Desktop';
    else if (has('alvr')) sourceName = 'ALVR';
    else if (has('steam_link')) sourceName = 'Steam Link';
    else if (has('pico_connect')) sourceName = 'PICO Connect';
    else sourceName = 'Quest Link';
  } else if (runningStreamers.length > 0) {
    sourceName = STREAMER_DISPLAY_NAMES[runningStreamers[0]] || runningStreamers[0];
  } else {
    sourceName = hmd.trackingSystem ? `${hmd.trackingSystem} 串流` : '串流混搭';
  }

  let linkKind: 'wireless' | 'wired' | 'unknown' = 'unknown';
  if (typeof hmd.wireless === 'boolean') {
    linkKind = hmd.wireless ? 'wireless' : 'wired';
  } else if (!isStreaming || hmdBatPct === null) {
    linkKind = 'wired';
  } else if (
    sourceName === 'Virtual Desktop' ||
    sourceName === 'Steam Link' ||
    sourceName === 'ALVR' ||
    sourceName === 'WiVRn'
  ) {
    linkKind = 'wireless';
  }

  const linkLabel =
    linkKind === 'wireless' ? '无线' : linkKind === 'wired' ? '有线' : '无线/USB';

  return { sourceName, linkKind, linkLabel, isStreaming };
}

function normalizeBatteryPct(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(0, Math.min(100, pct));
}

function roundStep(v: number, step: number): number {
  const inv = Math.round(1 / step);
  return inv > 0 ? Math.round(v * inv) / inv : v;
}

function extDeviceLabel(ed: TelemetryExternalDevice): string {
  if (ed.role === 'controller') {
    if (ed.hand === 'left') return '左手柄';
    if (ed.hand === 'right') return '右手柄';
    return '串流手柄';
  }
  return '外部追踪器';
}

function lhRoleLabel(role: TelemetryDevice['role'], hand?: string): string {
  if (role === 'controller') {
    if (hand === 'left') return '基站左手柄';
    if (hand === 'right') return '基站右手柄';
    return '基站手柄';
  }
  if (role === 'hmd') return '原生头显';
  return '追踪器';
}

function calibStateMeta(
  sc: SpaceCalibState | undefined,
  effectiveEnabled: boolean,
  telemetryConnected: boolean,
): {
  label: string;
  tone: BadgeTone;
  dot: boolean;
} {
  if (!effectiveEnabled) return { label: '纯净直通', tone: 'zinc', dot: false };
  if (!telemetryConnected || !sc) return { label: '离线预设', tone: 'sky', dot: false };
  switch (sc.state) {
    case 'sampling':
      return { label: '采样中', tone: 'amber', dot: true };
    case 'computing':
      return { label: '解算中', tone: 'sky', dot: true };
    case 'learning_mount':
      return { label: '校准中', tone: 'amber', dot: true };
    case 'aligned':
      return { label: '空间已对齐', tone: 'emerald', dot: true };
    case 'frozen_coasting':
      return { label: '遮挡锁定', tone: 'amber', dot: true };
    case 'error':
      return { label: '校准异常', tone: 'rose', dot: true };
    case 'idle':
    default:
      return sc.active
        ? { label: '已应用', tone: 'emerald', dot: true }
        : { label: '待校准', tone: 'zinc', dot: false };
  }
}

function calibQualityBadgeMeta(
  sc: SpaceCalibState | undefined,
  effectiveEnabled: boolean,
  telemetryConnected: boolean,
): {
  label: string;
  tone: BadgeTone;
  title: string;
} | null {
  if (!effectiveEnabled || !telemetryConnected || !sc) return null;
  if (sc.state === 'sampling' || sc.state === 'computing' || sc.state === 'learning_mount') {
    if (!sc.needsMultiAxisHint) return null;
    const hint = sc.qualityHint || '旋转方向偏单一，请补充上下俯仰与翻滚动作';
    const shortLabel = hint.includes('过快')
      ? '请放慢速度'
      : hint.includes('遮挡') || hint.includes('未就绪')
        ? '保持视野可见'
        : hint.includes('未同步')
          ? '请紧贴固定'
          : '请多轴转动';
    return {
      label: shortLabel,
      tone: 'amber',
      title: hint,
    };
  }
  let grade = sc.qualityGrade;
  if (!grade && sc.active && sc.rmsErrorMm > 0) {
    if (sc.rmsErrorMm <= 8) grade = 'excellent';
    else if (sc.rmsErrorMm <= 18) grade = 'good';
    else if (sc.rmsErrorMm <= 35) grade = 'fair';
    else grade = 'poor';
  }
  if (!grade || grade === 'none') return null;

  const details: string[] = [];
  if (typeof sc.qualityScore === 'number' && sc.qualityScore > 0) {
    details.push(`评分 ${sc.qualityScore}`);
  }
  if (typeof sc.axisCoveragePct === 'number' && sc.axisCoveragePct >= 0) {
    details.push(`多轴覆盖 ${sc.axisCoveragePct}%`);
  }
  if (Number.isFinite(sc.rmsErrorMm) && sc.rmsErrorMm > 0) {
    details.push(`残差 ${sc.rmsErrorMm.toFixed(2)} mm`);
  }
  const suffix = details.length > 0 ? `（${details.join(' · ')}）` : '';

  switch (grade) {
    case 'excellent':
      return {
        label: '数据极佳',
        tone: 'emerald',
        title: `${sc.qualityHint || '校准数据质量极佳，多轴覆盖充分'}${suffix}`,
      };
    case 'good':
      return {
        label: '数据良好',
        tone: 'sky',
        title: `${sc.qualityHint || '校准数据质量良好，满足日常使用'}${suffix}`,
      };
    case 'fair':
      return {
        label: '数据一般',
        tone: 'amber',
        title: `${sc.qualityHint || '数据质量一般，若大角度转头有晃动建议重校'}${suffix}`,
      };
    case 'poor':
      return {
        label: '数据偏弱',
        tone: 'rose',
        title: `${sc.qualityHint || '数据质量偏弱，建议多方向缓慢转头后重校'}${suffix}`,
      };
    default:
      return null;
  }
}

class CalibSoundSynth {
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
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public play(kind: 'tick' | 'start' | 'aligned'): void {
    try {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const now = ctx.currentTime;

      if (kind === 'tick') {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(880, now);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.11, now + 0.006);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.08);
        return;
      }

      if (kind === 'start') {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(783.99, now);
        osc.frequency.exponentialRampToValueAtTime(1174.66, now + 0.14);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(0.16, now + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.23);
        return;
      }

      const notes: Array<{ freq: number; delay: number; dur: number; peak: number }> = [
        { freq: 523.25, delay: 0, dur: 0.22, peak: 0.11 },
        { freq: 659.25, delay: 0, dur: 0.22, peak: 0.09 },
        { freq: 783.99, delay: 0.11, dur: 0.3, peak: 0.12 },
        { freq: 1046.5, delay: 0.11, dur: 0.32, peak: 0.1 },
      ];
      for (const n of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t0 = now + n.delay;
        osc.type = 'sine';
        osc.frequency.setValueAtTime(n.freq, t0);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.linearRampToValueAtTime(n.peak, t0 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + n.dur + 0.01);
      }
    } catch {
      // Ignore audio errors on headless or restricted environments
    }
  }

  public dispose(): void {
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export function HmdCalibView({
  telemetryConnected,
  steamvrRunning = false,
  liveState,
  dongles = [],
  toast,
}: {
  telemetryConnected: boolean;
  steamvrRunning?: boolean;
  liveState: TelemetryState | null;
  dongles?: BridgeDongle[];
  toast: (msg: string, err?: boolean) => void;
}) {
  const soundRef = useRef<CalibSoundSynth | null>(null);
  if (!soundRef.current) {
    soundRef.current = new CalibSoundSynth();
  }

  useEffect(() => {
    return () => {
      soundRef.current?.dispose();
      soundRef.current = null;
    };
  }, []);

  // 1. External SpaceCalibrator status, offline persisted spaceCalibration config & running streamers
  const [extStatus, setExtStatus] = useState<ExternalSpaceCalibStatus | null>(null);
  const [savedConfig, setSavedConfig] = useState<SavedSpaceCalibConfig>(DEFAULT_SAVED_CONFIG);
  const [savedConfigLoaded, setSavedConfigLoaded] = useState(false);
  const [runningStreamers, setRunningStreamers] = useState<string[]>([]);
  const [togglingExt, setTogglingExt] = useState(false);
  const extPollInFlightRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshBridgeConfigs = useCallback(async () => {
    if (extPollInFlightRef.current) return extPollInFlightRef.current;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const [extRes, cfgRes, strRes] = await Promise.allSettled([
          callBridge<ExternalSpaceCalibStatus>('spacecalib.external_status'),
          callBridge<SavedSpaceCalibConfig>('spacecalib.get_saved_config'),
          detectRunningStreamers(),
        ]);
        if (!mountedRef.current) return;
        if (
          extRes.status === 'fulfilled' &&
          extRes.value &&
          typeof extRes.value.installed === 'boolean'
        ) {
          setExtStatus(extRes.value);
        }
        if (
          cfgRes.status === 'fulfilled' &&
          cfgRes.value &&
          typeof cfgRes.value.enabled === 'boolean'
        ) {
          setSavedConfig(cfgRes.value);
          setSavedConfigLoaded(true);
        }
        if (strRes.status === 'fulfilled' && Array.isArray(strRes.value)) {
          setRunningStreamers(strRes.value);
        }
      } catch {
        // Ignore before bridge is ready
      } finally {
        if (extPollInFlightRef.current === task) {
          extPollInFlightRef.current = null;
        }
      }
    })();
    extPollInFlightRef.current = task;
    return task;
  }, []);

  useEffect(() => {
    void refreshBridgeConfigs();
    const id = window.setInterval(() => {
      if (!document.hidden) void refreshBridgeConfigs();
    }, 15000);
    const onFocus = () => {
      if (!document.hidden) void refreshBridgeConfigs();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
    };
  }, [refreshBridgeConfigs]);

  const persistSavedConfigPatch = useCallback(async (patch: Partial<SavedSpaceCalibConfig>) => {
    const saved = await saveCalibration(telemetryConnected, patch);
    setSavedConfig((prev) => ({ ...prev, ...saved }));
  }, [telemetryConnected]);

  const handleSetExternalEnabled = async (enable: boolean) => {
    if (togglingExt) return;
    setTogglingExt(true);
    try {
      const res = await callBridge<{
        enabled?: boolean;
        disabledByXjb?: boolean;
        needsRestart?: boolean;
      }>('spacecalib.set_external_enabled', { enabled: enable });
      await refreshBridgeConfigs();
      if (!enable) {
        toast(
          res?.needsRestart
            ? '已停用外部 SpaceCalibrator，重启 SteamVR 后生效'
            : '已停用外部 SpaceCalibrator',
        );
      } else {
        toast(
          res?.needsRestart
            ? '已恢复启用外部 SpaceCalibrator，重启 SteamVR 后生效'
            : '已恢复启用外部 SpaceCalibrator',
        );
      }
    } catch (e) {
      toast(`操作外部 SpaceCalibrator 失败: ${String(e)}`, true);
    } finally {
      setTogglingExt(false);
    }
  };

  // 2. Resolve online HMD (prefer liveState.hmd, fallback to native devices[role==='hmd'])
  const resolvedHmd = useMemo<TelemetryHmd | null>(() => {
    if (!telemetryConnected || !liveState) return null;
    if (liveState.hmd && liveState.hmd.connected) {
      return liveState.hmd;
    }
    const fallback = (liveState.devices ?? []).find((d) => d?.role === 'hmd' && d.connected);
    if (!fallback) return null;
    return {
      connected: true,
      serial: fallback.serial,
      model: fallback.model || 'SteamVR 头显',
      manufacturer: '',
      trackingSystem: 'lighthouse',
      nativeLighthouse: true,
      battery: fallback.battery,
      charging: fallback.charging,
      activity: fallback.valid ? 'wearing' : 'idle',
      standby: false,
      ipdMm: null,
      refreshHz: null,
      renderWidth: null,
      renderHeight: null,
      valid: fallback.valid,
      result: fallback.result,
      p: fallback.p,
      q: fallback.q,
      v: fallback.v,
    };
  }, [telemetryConnected, liveState]);

  const externalDevices = useMemo<TelemetryExternalDevice[]>(() => {
    if (!telemetryConnected || !liveState?.externalDevices) return [];
    const order = (ed: TelemetryExternalDevice) =>
      ed.hand === 'left' ? 0 : ed.hand === 'right' ? 1 : 2;
    return [...liveState.externalDevices].sort((a, b) => order(a) - order(b));
  }, [telemetryConnected, liveState?.externalDevices]);

  // 3. Tracker / device remark lookup
  const trackerNames = useMemo<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const d of dongles) {
      for (const sl of d.slots ?? []) {
        if (sl?.serial && sl.nickname?.trim()) {
          out[sl.serial] = sl.nickname.trim();
        }
      }
    }
    const raw = liveState?.settings?.trackerNames;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [ser, name] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof name === 'string' && name.trim()) {
          out[ser] = name.trim();
        }
      }
    }
    return out;
  }, [dongles, liveState?.settings]);

  const spaceCalib = telemetryConnected ? liveState?.spaceCalib : undefined;

  // 4. Unified calibration state & controls
  const [refSerial, setRefSerial] = useState('');
  const [selectedDeviceSerial, setSelectedDeviceSerial] = useState('');
  const [speed, setSpeed] = useState<CalibSpeed>('normal');
  const [countdownSec, setCountdownSec] = useState<number>(3);
  const [prepCountdown, setPrepCountdown] = useState<number>(0);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SOUND_PREF_KEY);
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore
    }
    return true;
  });

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  const toggleSoundEnabled = (val: boolean) => {
    setSoundEnabled(val);
    try {
      localStorage.setItem(SOUND_PREF_KEY, val ? '1' : '0');
    } catch {
      // ignore
    }
  };

  const [hideHeadTrackerDraft, setHideHeadTrackerDraft] = useState<boolean>(true);
  const hideSyncInitializedRef = useRef(false);

  useEffect(() => {
    if (!savedConfigLoaded || spaceCalib) return;
    setSpeed(savedConfig.speed || 'normal');
    if (!hideSyncInitializedRef.current) {
      setHideHeadTrackerDraft(savedConfig.hideHeadTracker);
      hideSyncInitializedRef.current = true;
    }
  }, [savedConfigLoaded, savedConfig, spaceCalib]);

  // Optimistic switches (enabled, autoApply, continuous)
  const [optSwitches, setOptSwitches] = useState<{
    enabled?: boolean;
    autoApply?: boolean;
    continuous?: boolean;
  }>({});
  const optSwitchTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!spaceCalib) return;
    if (spaceCalib.speed && (spaceCalib.state === 'sampling' || spaceCalib.state === 'computing')) {
      setSpeed(spaceCalib.speed);
    }
    if (!hideSyncInitializedRef.current || spaceCalib.continuous) {
      setHideHeadTrackerDraft(spaceCalib.hideHeadTracker);
      hideSyncInitializedRef.current = true;
    }
    setOptSwitches((prev) => {
      const next = { ...prev };
      let changed = false;
      if (prev.enabled !== undefined && prev.enabled === spaceCalib.enabled) {
        delete next.enabled;
        changed = true;
      }
      if (prev.autoApply !== undefined && prev.autoApply === spaceCalib.autoApply) {
        delete next.autoApply;
        changed = true;
      }
      if (prev.continuous !== undefined && prev.continuous === spaceCalib.continuous) {
        delete next.continuous;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [spaceCalib]);

  // Manual sliders state & drag/settle guard
  const [manualExpanded, setManualExpanded] = useState(false);
  const manualCardRef = useRef<HTMLDivElement | null>(null);
  const [manualDraft, setManualDraft] = useState<SpaceCalibManual>(DEFAULT_MANUAL);

  const toggleManualExpanded = () => {
    setManualExpanded((prev) => {
      const next = !prev;
      if (next) {
        window.requestAnimationFrame(() => {
          manualCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      }
      return next;
    });
  };
  const [draggingManual, setDraggingManual] = useState(false);
  const manualSettleUntilRef = useRef<number>(0);

  useEffect(() => {
    if (!draggingManual) return;
    const stop = () => setDraggingManual(false);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
    };
  }, [draggingManual]);

  useEffect(() => {
    const m = spaceCalib?.manual;
    if (!m || draggingManual || performance.now() < manualSettleUntilRef.current) return;
    setManualDraft({
      xCm: roundStep(m.xCm ?? 0, 0.5),
      yCm: roundStep(m.yCm ?? 0, 0.5),
      zCm: roundStep(m.zCm ?? 0, 0.5),
      yawDeg: roundStep(m.yawDeg ?? 0, 0.5),
      pitchDeg: roundStep(m.pitchDeg ?? 0, 0.5),
      rollDeg: roundStep(m.rollDeg ?? 0, 0.5),
      scalePct: roundStep(m.scalePct ?? 100, 0.1),
    });
  }, [spaceCalib?.manual, draggingManual]);

  useEffect(() => {
    return () => {
      if (optSwitchTimerRef.current !== null) {
        window.clearTimeout(optSwitchTimerRef.current);
      }
    };
  }, []);

  const backendSpaceEnabled = optSwitches.enabled ?? spaceCalib?.enabled ?? savedConfig.enabled;
  const spaceEnabled = backendSpaceEnabled;
  const autoApply = optSwitches.autoApply ?? spaceCalib?.autoApply ?? savedConfig.autoApply;
  const isContinuousOn =
    optSwitches.continuous ??
    (spaceCalib ? Boolean(spaceCalib.continuous) : savedConfig.continuous);
  const hideHeadTracker = isContinuousOn
    ? Boolean(spaceCalib?.hideHeadTracker ?? hideHeadTrackerDraft)
    : hideHeadTrackerDraft;

  // Build Reference Device options
  const refOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [];
    if (resolvedHmd) {
      const ser = resolvedHmd.serial || 'hmd';
      opts.push({
        value: ser,
        label: `头显 · ${resolvedHmd.model || ser}`,
      });
    } else {
      opts.push({ value: 'hmd', label: '当前头显' });
    }
    if (!isContinuousOn) {
      for (const ed of externalDevices) {
        if (!ed.connected) continue;
        const roleTxt = extDeviceLabel(ed);
        opts.push({
          value: ed.serial,
          label: ed.model ? `${roleTxt} · ${ed.model}` : roleTxt,
        });
      }
    }
    return opts;
  }, [resolvedHmd, externalDevices, isContinuousOn]);

  // Unified Target Device options (online telemetry devices + paired dongle slots + saved contTrackerSerial)
  const deviceOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [];
    const seen = new Set<string>();

    if (telemetryConnected && liveState) {
      const sorted = [...(liveState.devices ?? [])]
        .filter((d) => d && d.connected && d.role !== 'base')
        .sort((a, b) => {
          const rank = (r: TelemetryDevice['role']) =>
            r === 'tracker' ? 0 : r === 'controller' ? 1 : 2;
          return rank(a.role) - rank(b.role);
        });
      for (const d of sorted) {
        seen.add(d.serial);
        const remark = trackerNames[d.serial];
        const roleTxt = lhRoleLabel(d.role, d.hand);
        opts.push({
          value: d.serial,
          label: remark
            ? `${remark} · ${d.model || roleTxt}`
            : `${d.model || roleTxt} · ${d.serial}`,
        });
      }
    }

    // Include paired Doorman dongle slots when SteamVR is offline so user can pre-bind head tracker
    for (const dg of dongles) {
      for (const sl of dg.slots ?? []) {
        if (!sl || !sl.used || !sl.serial || seen.has(sl.serial)) continue;
        seen.add(sl.serial);
        const remark = trackerNames[sl.serial];
        opts.push({
          value: sl.serial,
          label: remark
            ? `${remark} · ${sl.model || sl.serial}`
            : `${sl.model || '追踪器'} · ${sl.serial}`,
        });
      }
    }

    const savedCont = spaceCalib?.contTrackerSerial || savedConfig.contTrackerSerial;
    if (savedCont && !seen.has(savedCont)) {
      const remark = trackerNames[savedCont];
      opts.unshift({
        value: savedCont,
        label: remark ? `${remark} · ${savedCont}` : savedCont,
      });
    }
    return opts;
  }, [
    telemetryConnected,
    liveState,
    dongles,
    trackerNames,
    spaceCalib?.contTrackerSerial,
    savedConfig.contTrackerSerial,
  ]);

  const effectiveRefSerial = useMemo(() => {
    if (isContinuousOn) {
      return resolvedHmd ? resolvedHmd.serial || 'hmd' : 'hmd';
    }
    if (refOptions.some((o) => o.value === refSerial)) return refSerial;
    const savedRef = spaceCalib?.refSerial || savedConfig.refSerial;
    if (savedRef && refOptions.some((o) => o.value === savedRef)) {
      return savedRef;
    }
    return refOptions[0]?.value ?? 'hmd';
  }, [isContinuousOn, resolvedHmd, refOptions, refSerial, spaceCalib?.refSerial, savedConfig.refSerial]);

  const effectiveDeviceSerial = useMemo(() => {
    const nonSelf = deviceOptions.filter((o) => o.value !== effectiveRefSerial);
    const pool = nonSelf.length > 0 ? nonSelf : deviceOptions;
    if (pool.some((o) => o.value === selectedDeviceSerial)) return selectedDeviceSerial;
    const savedCont = spaceCalib?.contTrackerSerial || savedConfig.contTrackerSerial;
    const savedTarget = spaceCalib?.targetSerial || savedConfig.targetSerial;
    if (isContinuousOn && savedCont && pool.some((o) => o.value === savedCont)) {
      return savedCont;
    }
    if (savedTarget && pool.some((o) => o.value === savedTarget)) {
      return savedTarget;
    }
    if (savedCont && pool.some((o) => o.value === savedCont)) {
      return savedCont;
    }
    return pool[0]?.value ?? '';
  }, [
    deviceOptions,
    effectiveRefSerial,
    selectedDeviceSerial,
    isContinuousOn,
    spaceCalib?.contTrackerSerial,
    spaceCalib?.targetSerial,
    savedConfig.contTrackerSerial,
    savedConfig.targetSerial,
  ]);

  const sendStartStatic = useCallback(
    async (rSer: string, tSer: string, spd: CalibSpeed) => {
      try {
        await calibrationCommand('startStatic', { refSerial: rSer, targetSerial: tSer, speed: spd });
        setSavedConfig((prev) => ({
          ...prev, enabled: true, continuous: false, refSerial: rSer, targetSerial: tSer, speed: spd,
        }));
      } catch (e) {
        toast(`启动校准失败: ${String(e)}`, true);
      }
    },
    [toast],
  );

  const pendingStartParamsRef = useRef<{
    refSerial: string;
    targetSerial: string;
    speed: CalibSpeed;
  } | null>(null);

  useEffect(() => {
    if (prepCountdown <= 0) return;
    const timer = window.setTimeout(() => {
      if (prepCountdown === 1) {
        setPrepCountdown(0);
        if (soundEnabledRef.current) {
          soundRef.current?.play('start');
        }
        const params = pendingStartParamsRef.current;
        if (params) {
          void sendStartStatic(params.refSerial, params.targetSerial, params.speed);
        }
      } else {
        const next = prepCountdown - 1;
        setPrepCountdown(next);
        if (soundEnabledRef.current) {
          soundRef.current?.play('tick');
        }
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [prepCountdown, sendStartStatic]);

  // Listen for calibration completion
  const prevCalibStateRef = useRef<SpaceCalibState['state'] | undefined>(undefined);
  useEffect(() => {
    const curState = spaceCalib?.state;
    const prevState = prevCalibStateRef.current;
    prevCalibStateRef.current = curState;

    if (!curState || !prevState || prevState === curState) return;
    if ((prevState === 'sampling' || prevState === 'computing') && curState === 'aligned') {
      if (soundEnabledRef.current) {
        soundRef.current?.play('aligned');
      }
      toast('空间校准完成');
    } else if ((prevState === 'sampling' || prevState === 'computing') && curState === 'error') {
      if (spaceCalib?.lastError) {
        toast(`校准未通过: ${spaceCalib.lastError}`, true);
      }
    }
  }, [spaceCalib?.state, spaceCalib?.lastError, toast]);

  const scheduleOptReset = () => {
    if (optSwitchTimerRef.current !== null) {
      window.clearTimeout(optSwitchTimerRef.current);
    }
    optSwitchTimerRef.current = window.setTimeout(() => {
      setOptSwitches({});
    }, 1500);
  };

  const handleSetEnabled = async (nextEnabled: boolean, nextAutoApply: boolean) => {
    if (!nextEnabled && prepCountdown > 0) {
      setPrepCountdown(0);
      pendingStartParamsRef.current = null;
    }
    setOptSwitches((prev) => ({ ...prev, enabled: nextEnabled, autoApply: nextAutoApply }));
    scheduleOptReset();

    try {
      await persistSavedConfigPatch({ enabled: nextEnabled, autoApply: nextAutoApply });
      if (nextEnabled !== backendSpaceEnabled) {
        toast(nextEnabled ? '已开启内置空间校准' : '已关闭内置空间校准');
      }
    } catch (e) {
      setOptSwitches({});
      toast(`更新设置失败: ${String(e)}`, true);
    }
  };

  const handleSetContinuous = async (nextOn: boolean) => {
    if (nextOn && !effectiveDeviceSerial) {
      toast('请先选择目标设备', true);
      return;
    }
    if (nextOn && prepCountdown > 0) {
      setPrepCountdown(0);
      pendingStartParamsRef.current = null;
    }
    setOptSwitches((prev) => ({ ...prev, continuous: nextOn }));
    scheduleOptReset();

    try {
      await persistSavedConfigPatch({
        continuous: nextOn,
        contTrackerSerial: effectiveDeviceSerial || savedConfig.contTrackerSerial,
        hideHeadTracker,
      });
      toast(nextOn ? '连续校准开启' : '连续校准关闭');
    } catch (e) {
      setOptSwitches({});
      toast(`切换连续校准失败: ${String(e)}`, true);
    }
  };

  const handleChangeDeviceSerial = async (nextSerial: string) => {
    if (!nextSerial) return;
    try {
      await persistSavedConfigPatch(isContinuousOn
        ? { continuous: true, contTrackerSerial: nextSerial, hideHeadTracker }
        : { targetSerial: nextSerial });
      setSelectedDeviceSerial(nextSerial);
    } catch (e) {
      toast(`保存目标设备失败: ${String(e)}`, true);
    }
  };

  const handleToggleHideTracker = async (nextHide: boolean) => {
    try {
      await persistSavedConfigPatch({ hideHeadTracker: nextHide });
      setHideHeadTrackerDraft(nextHide);
    } catch (e) {
      toast(`保存头追显示设置失败: ${String(e)}`, true);
    }
  };

  const handleResetMount = async () => {
    if (!telemetryConnected) return;
    try {
      await calibrationCommand('resetMount');
      toast('已触发重新校准');
    } catch (e) {
      toast(String(e), true);
    }
  };

  const handleStartStaticClick = () => {
    if (!telemetryConnected) {
      toast('SteamVR 定位驱动未连接', true);
      return;
    }
    if (!effectiveRefSerial || !effectiveDeviceSerial) {
      toast('请先选择参考设备与目标设备', true);
      return;
    }
    if (effectiveRefSerial === effectiveDeviceSerial) {
      toast('参考设备与目标设备不能相同', true);
      return;
    }

    pendingStartParamsRef.current = {
      refSerial: effectiveRefSerial,
      targetSerial: effectiveDeviceSerial,
      speed,
    };

    if (countdownSec <= 0) {
      if (soundEnabled) soundRef.current?.play('start');
      void sendStartStatic(effectiveRefSerial, effectiveDeviceSerial, speed);
    } else {
      setPrepCountdown(countdownSec);
      if (soundEnabled) soundRef.current?.play('tick');
    }
  };

  const handleCancelStatic = async () => {
    if (prepCountdown > 0) {
      setPrepCountdown(0);
      pendingStartParamsRef.current = null;
      return;
    }
    try {
      await calibrationCommand('cancel');
      toast('已取消校准');
    } catch (e) {
      toast(String(e), true);
    }
  };

  const commitManual = async (nextManual: SpaceCalibManual) => {
    if (!telemetryConnected) return;
    manualSettleUntilRef.current = performance.now() + 650;
    try {
      await calibrationCommand('setManual', { ...nextManual });
    } catch (e) {
      manualSettleUntilRef.current = 0;
      if (spaceCalib?.manual) setManualDraft(spaceCalib.manual);
      toast(`保存微调失败: ${String(e)}`, true);
    }
  };

  const handleResetManual = async () => {
    if (!telemetryConnected) return;
    setManualDraft(DEFAULT_MANUAL);
    manualSettleUntilRef.current = performance.now() + 650;
    try {
      await calibrationCommand('resetManual');
      toast('已重置手动微调');
    } catch (e) {
      manualSettleUntilRef.current = 0;
      if (spaceCalib?.manual) setManualDraft(spaceCalib.manual);
      toast(String(e), true);
    }
  };

  // Derived HMD display properties
  const hmdBatPct = normalizeBatteryPct(resolvedHmd?.battery);
  const hmdConnMeta = useMemo(
    () => resolveHmdConnectionMeta(resolvedHmd, runningStreamers, hmdBatPct),
    [resolvedHmd, runningStreamers, hmdBatPct],
  );
  const resolvedHmdArt = useMemo(() => resolveHmdProductArt(resolvedHmd), [resolvedHmd]);
  const hmdDisplayName = useMemo(() => {
    if (!resolvedHmd) return '';
    const model = (resolvedHmd.model || '').trim();
    const mfg = (resolvedHmd.manufacturer || '').trim();
    const lowModel = model.toLowerCase();
    if (
      resolvedHmdArt.friendlyModel &&
      (lowModel === 'eureka' ||
        lowModel === 'panther' ||
        lowModel === 'seacliff' ||
        lowModel === 'cambria')
    ) {
      return resolvedHmdArt.friendlyModel;
    }
    if (model && mfg && !model.toLowerCase().includes(mfg.toLowerCase())) {
      return `${mfg} ${model}`;
    }
    return model || mfg || resolvedHmd.serial || 'SteamVR 头显';
  }, [resolvedHmd, resolvedHmdArt.friendlyModel]);

  const activityMeta = useMemo<{ label: string; tone: BadgeTone }>(() => {
    if (!resolvedHmd) return { label: '离线', tone: 'zinc' };
    if (resolvedHmd.standby || resolvedHmd.activity === 'standby') {
      return { label: '休眠待机', tone: 'zinc' };
    }
    if (resolvedHmd.activity === 'wearing') {
      return { label: '佩戴中', tone: 'emerald' };
    }
    if (resolvedHmd.activity === 'idle') {
      return { label: '闲置放置', tone: 'amber' };
    }
    return { label: '状态未知', tone: 'zinc' };
  }, [resolvedHmd]);

  const isSampling = spaceCalib?.state === 'sampling';
  const isComputing = spaceCalib?.state === 'computing';
  const isSamplingOrComputing = isSampling || isComputing;
  const samplesCollected = spaceCalib?.samplesCollected ?? 0;
  const samplesTarget =
    spaceCalib?.samplesTarget && spaceCalib.samplesTarget > 0
      ? spaceCalib.samplesTarget
      : speed === 'fast'
        ? 75
        : speed === 'slow'
          ? 300
          : 150;
  const samplePct = Math.max(
    0,
    Math.min(
      100,
      spaceCalib?.progress !== undefined && spaceCalib.progress > 0
        ? spaceCalib.progress <= 1
          ? spaceCalib.progress * 100
          : spaceCalib.progress
        : (samplesCollected / Math.max(1, samplesTarget)) * 100,
    ),
  );

  const diagMeta = calibStateMeta(spaceCalib, spaceEnabled, telemetryConnected);
  const qualityMeta = calibQualityBadgeMeta(spaceCalib, spaceEnabled, telemetryConnected);
  const extConflictActive = Boolean(
    spaceEnabled &&
      extStatus &&
      (extStatus.enabled || (extStatus.processRunning && !extStatus.disabledByXjb)),
  );
  const extDisabledInstalled = Boolean(extStatus?.installed && !extStatus.enabled);
  const extRestorableWhenEnabled = Boolean(
    spaceEnabled && extDisabledInstalled && extStatus?.disabledByXjb,
  );

  const hasManualOffset =
    Math.abs(manualDraft.xCm) > 0.01 ||
    Math.abs(manualDraft.yCm) > 0.01 ||
    Math.abs(manualDraft.zCm) > 0.01 ||
    Math.abs(manualDraft.yawDeg) > 0.01 ||
    Math.abs(manualDraft.pitchDeg) > 0.01 ||
    Math.abs(manualDraft.rollDeg) > 0.01 ||
    Math.abs(manualDraft.scalePct - 100) > 0.05;

  const manualSummary = useMemo(() => {
    const parts: string[] = [];
    if (
      Math.abs(manualDraft.xCm) > 0.01 ||
      Math.abs(manualDraft.yCm) > 0.01 ||
      Math.abs(manualDraft.zCm) > 0.01
    ) {
      parts.push(`位移 ${manualDraft.xCm}/${manualDraft.yCm}/${manualDraft.zCm} cm`);
    }
    if (
      Math.abs(manualDraft.yawDeg) > 0.01 ||
      Math.abs(manualDraft.pitchDeg) > 0.01 ||
      Math.abs(manualDraft.rollDeg) > 0.01
    ) {
      parts.push(`旋转 ${manualDraft.yawDeg}°/${manualDraft.pitchDeg}°/${manualDraft.rollDeg}°`);
    }
    if (Number.isFinite(manualDraft.scalePct) && Math.abs(manualDraft.scalePct - 100) > 0.05) {
      parts.push(`缩放 ${manualDraft.scalePct.toFixed(1)}%`);
    }
    return parts.length > 0 ? parts.join(' · ') : '0 cm · 0° · 100%';
  }, [manualDraft]);

  const modeSwitchLocked = isSamplingOrComputing || prepCountdown > 0;

  const isStaticRefHmd =
    !effectiveRefSerial ||
    effectiveRefSerial === 'hmd' ||
    (Boolean(resolvedHmd?.serial) && effectiveRefSerial === resolvedHmd?.serial);
  const selectedRefLabel =
    refOptions.find((o) => o.value === effectiveRefSerial)?.label || (isStaticRefHmd ? '当前头显' : effectiveRefSerial);
  const selectedTargetLabel =
    deviceOptions.find((o) => o.value === effectiveDeviceSerial)?.label || effectiveDeviceSerial || '目标设备';
  const showMotionGuide =
    prepCountdown > 0 || isSamplingOrComputing || spaceCalib?.state === 'learning_mount' || !isContinuousOn;
  const motionGuideTone: 'amber' | 'sky' | 'neutral' =
    prepCountdown > 0 || ((isSamplingOrComputing || spaceCalib?.state === 'learning_mount') && spaceCalib?.needsMultiAxisHint)
      ? 'amber'
      : isSamplingOrComputing || spaceCalib?.state === 'learning_mount'
        ? 'sky'
        : 'neutral';
  const motionGuideTitle =
    prepCountdown > 0
      ? `准备开始（${prepCountdown}s）`
      : isSamplingOrComputing
        ? spaceCalib?.needsMultiAxisHint
          ? '动作调整'
          : '动作引导'
        : spaceCalib?.state === 'learning_mount'
          ? spaceCalib?.needsMultiAxisHint
            ? '请补充转头方向'
            : '学习支架偏移'
          : '校准动作要点';
  const motionGuideText =
    prepCountdown > 0
      ? isStaticRefHmd
        ? `请将「${selectedTargetLabel}」紧贴头显固定，倒计时结束后缓慢做左右转头、抬头低头与左右歪头。`
        : `请单手将「${selectedRefLabel}」与「${selectedTargetLabel}」紧贴捏牢，倒计时结束后在胸前小范围缓慢三轴翻腕。`
      : isSamplingOrComputing || spaceCalib?.state === 'learning_mount'
        ? spaceCalib?.qualityHint ||
          (spaceCalib?.state === 'learning_mount' || isStaticRefHmd
            ? '保持追踪器紧贴头显，缓慢多方向转头（左右转头 + 抬头低头 + 左右歪头）'
            : '捏牢手柄与追踪器，在胸前小范围缓慢三轴翻腕（左右转 + 上下俯仰 + 拧腕翻滚）')
        : isStaticRefHmd
          ? '将追踪器紧贴头显固定，缓慢完成左右转头、抬头低头与左右歪头（切忌快速甩动）；若用手柄配对请先将参考设备切为对应手柄。'
          : '单手将手柄与追踪器紧贴捏牢，在胸前 30~50 cm 小范围缓慢翻腕（左右转 + 上下俯仰 + 拧腕翻滚），切忌大臂急甩或手部滑动。';
  const motionAxisTags =
    isContinuousOn || isStaticRefHmd
      ? ['左右转头', '抬头 / 低头', '左右歪头']
      : ['左右转腕', '上下俯仰', '拧腕翻滚'];

  return (
    <div className="flex flex-col gap-3.5 pb-4">
      {/* 仅存在真实冲突时置顶醒目告警；"已停用可恢复"下沉至校准区页脚 */}
      {extConflictActive && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/[0.14] px-3.5 py-2 text-xs ring-1 ring-inset ring-amber-600/30 dark:bg-amber-400/[0.13] dark:ring-amber-300/30"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
            <span className="font-semibold text-amber-950 dark:text-amber-100">
              检测到外部 SpaceCalibrator 正在运行，可能与内置校准冲突
            </span>
          </div>

          <HButton
            variant="amber"
            size="xs"
            disabled={togglingExt}
            onClick={() => void handleSetExternalEnabled(false)}
          >
            {togglingExt ? '停用中...' : '一键停用外部 SpaceCalibrator'}
          </HButton>
        </div>
      )}

      {/* 第一层：沉浸式头显视觉主场（居中大号头显图 + 顶部型号/手柄电量 + 底部无气泡一排参数） */}
      {!telemetryConnected || !resolvedHmd ? (
        <HCard className="relative flex flex-col items-center justify-center gap-3 overflow-hidden px-5 py-6 text-center">
          <HmdProductStage hmd={null} alt="未检测到在线头显" online={false} hero />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="text-base font-bold text-zinc-900 dark:text-white">
              未检测到在线头显
            </span>
            <HBadge tone={steamvrRunning ? 'amber' : 'zinc'} dot={steamvrRunning}>
              {!telemetryConnected ? '驱动未连接' : steamvrRunning ? '等待头显' : '未启动'}
            </HBadge>
          </div>
          <div className="text-xs text-zinc-500 dark:text-zinc-400">
            启动 SteamVR 并连接头显后自动识别型号、切换主题配色并展示硬件参数
          </div>
        </HCard>
      ) : (
        <HCard className="relative flex flex-col gap-3 overflow-hidden px-5 py-4">
          {/* 顶部柔和品牌聚光背景 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-56 opacity-90"
            style={{
              background:
                'radial-gradient(ellipse 52% 88% at 50% 34%, rgba(var(--xjb-accent-rgb), 0.13), transparent 74%)',
            }}
          />

          {/* 顶行：头显名称、佩戴状态、串流软件与有线/无线连接状态 */}
          <div className="relative z-[1] flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-xl font-bold tracking-tight text-zinc-900 dark:text-white">
                  {hmdDisplayName}
                </span>
                <HBadge tone={activityMeta.tone} dot>
                  {activityMeta.label}
                </HBadge>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                {resolvedHmd.serial && <span className="font-mono">{resolvedHmd.serial}</span>}
                {resolvedHmd.serial && <span className="opacity-45">·</span>}
                <span className="font-medium text-zinc-700 dark:text-zinc-200">
                  {hmdConnMeta.sourceName}
                </span>
                <span className="opacity-45">·</span>
                <span className="inline-flex items-center gap-1 font-medium text-zinc-700 dark:text-zinc-200">
                  {hmdConnMeta.linkKind === 'wireless' && (
                    <WifiIcon className="size-3.5 text-[var(--xjb-accent)]" />
                  )}
                  {hmdConnMeta.linkLabel}
                </span>
              </div>
            </div>
          </div>

          {/* 中央视觉主力：居中大尺寸头显实拍产品舞台 */}
          <div className="relative z-[1] flex items-center justify-center">
            <HmdProductStage
              hmd={resolvedHmd}
              alt={hmdDisplayName}
              online={!resolvedHmd.standby}
              hero
            />
          </div>

          {/* 头显图正下方：统一格式的头显与手柄电量一排居中 */}
          <div className="relative z-[1] flex flex-wrap items-center justify-center gap-x-6 gap-y-1.5 pt-0.5">
            {(() => {
              const hmdDotCls =
                hmdBatPct === null
                  ? 'bg-emerald-500 dark:bg-emerald-400'
                  : hmdBatPct <= 20
                    ? 'bg-rose-500'
                    : hmdBatPct <= 45
                      ? 'bg-amber-400'
                      : 'bg-emerald-500 dark:bg-emerald-400';
              const hmdBatLabel =
                hmdBatPct !== null
                  ? `${hmdBatPct}%${resolvedHmd.charging ? ' ⚡' : ''}`
                  : '有线供电';
              return (
                <div className="flex items-center gap-2 text-xs">
                  <span className={`size-2 shrink-0 rounded-full ${hmdDotCls}`} />
                  <span className="font-medium text-zinc-500 dark:text-zinc-400">头显</span>
                  <span className="font-mono text-sm font-bold tabular-nums text-zinc-900 dark:text-white">
                    {hmdBatLabel}
                  </span>
                </div>
              );
            })()}

            {externalDevices.map((ed) => {
              const roleTxt = extDeviceLabel(ed);
              const batPct = normalizeBatteryPct(ed.battery);
              const batText = !ed.connected
                ? '离线'
                : batPct !== null
                  ? `${batPct}%${ed.charging ? ' ⚡' : ''}`
                  : '在线';
              const dotCls = !ed.connected
                ? 'bg-zinc-400 dark:bg-zinc-600'
                : batPct !== null && batPct <= 20
                  ? 'bg-rose-500'
                  : batPct !== null && batPct <= 45
                    ? 'bg-amber-400'
                    : 'bg-emerald-500 dark:bg-emerald-400';
              return (
                <div
                  key={`${ed.id}-${ed.serial}`}
                  className="flex items-center gap-2 text-xs"
                >
                  <span className={`size-2 shrink-0 rounded-full ${dotCls}`} />
                  <span className="font-medium text-zinc-500 dark:text-zinc-400">{roleTxt}</span>
                  <span className="font-mono text-sm font-bold tabular-nums text-zinc-900 dark:text-white">
                    {batText}
                  </span>
                </div>
              );
            })}
          </div>

          {/* 底部一排无气泡 5 格通栏头显硬件参数条（仅用极细竖向分隔线区分） */}
          <div className="relative z-[1] grid grid-cols-2 gap-y-3 border-t border-zinc-900/[0.08] pt-3.5 sm:grid-cols-5 sm:gap-y-0 sm:divide-x sm:divide-zinc-900/[0.08] dark:border-white/[0.09] dark:sm:divide-white/[0.09]">
            <div className="min-w-0 sm:px-3 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">刷新率</div>
              <div className="mt-0.5 font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {resolvedHmd.refreshHz !== null && Number.isFinite(resolvedHmd.refreshHz)
                  ? `${
                      Number.isInteger(resolvedHmd.refreshHz)
                        ? resolvedHmd.refreshHz
                        : resolvedHmd.refreshHz.toFixed(1)
                    } Hz`
                  : '--'}
              </div>
            </div>

            <div className="min-w-0 sm:px-3 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                单眼分辨率
              </div>
              <div className="mt-0.5 truncate font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {resolvedHmd.renderWidth && resolvedHmd.renderHeight
                  ? `${resolvedHmd.renderWidth} × ${resolvedHmd.renderHeight}`
                  : resolvedHmd.valid
                    ? '追踪正常'
                    : resolvedHmd.result || '等待定位'}
              </div>
            </div>

            <div className="min-w-0 sm:px-3 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                瞳距 IPD
              </div>
              <div className="mt-0.5 font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {resolvedHmd.ipdMm !== null && Number.isFinite(resolvedHmd.ipdMm)
                  ? `${resolvedHmd.ipdMm.toFixed(1)} mm`
                  : '--'}
              </div>
            </div>

            <div className="min-w-0 sm:px-3 sm:text-center">
              <div
                className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400"
                title="OpenVR Vsync 至屏幕发光预测延迟（串流头显包含链路预测延迟）"
              >
                {hmdConnMeta.isStreaming ? '串流延迟' : '显示延迟'}
              </div>
              <div className="mt-0.5 font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {typeof resolvedHmd.displayLatencyMs === 'number' &&
                Number.isFinite(resolvedHmd.displayLatencyMs)
                  ? `${resolvedHmd.displayLatencyMs.toFixed(1)} ms`
                  : '--'}
              </div>
            </div>

            <div className="col-span-2 min-w-0 sm:col-span-1 sm:px-2.5 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                空间坐标
              </div>
              <div className="mt-0.5 truncate font-mono text-[13.5px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {resolvedHmd.valid &&
                Array.isArray(resolvedHmd.p) &&
                resolvedHmd.p.length >= 3 &&
                resolvedHmd.p.every(Number.isFinite)
                  ? `[${resolvedHmd.p[0].toFixed(2)}, ${resolvedHmd.p[1].toFixed(2)}, ${resolvedHmd.p[2].toFixed(2)}] m`
                  : '--'}
              </div>
            </div>
          </div>
        </HCard>
      )}

      {/* 第二层：空间校准主工作台（模式分段切换 + 状态融合 + 总开关） */}
      <HCard className="space-y-4 p-4">
        {/* 工作台顶栏：标题 + 模式分段切换器 + 实时状态与总开关 */}
        <div
          className={`flex flex-wrap items-center justify-between gap-3 ${
            spaceEnabled ? 'border-b border-zinc-900/[0.08] pb-3 dark:border-white/10' : ''
          }`}
        >
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">空间校准</span>
              <HBetaBadge />
            </div>

            {spaceEnabled && (
              <div
                role="tablist"
                aria-label="校准模式切换"
                className="glass-well inline-flex items-center gap-1 rounded-xl p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isContinuousOn}
                  disabled={modeSwitchLocked}
                  onClick={() => {
                    if (!isContinuousOn) void handleSetContinuous(true);
                  }}
                  className={`cursor-pointer rounded-lg px-3 py-1 text-xs transition-all duration-150 disabled:pointer-events-none disabled:opacity-45 ${
                    isContinuousOn
                      ? 'xjb-btn-primary font-semibold shadow-xs'
                      : 'font-medium text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  连续校准
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={!isContinuousOn}
                  disabled={modeSwitchLocked}
                  onClick={() => {
                    if (isContinuousOn) void handleSetContinuous(false);
                  }}
                  className={`cursor-pointer rounded-lg px-3 py-1 text-xs transition-all duration-150 disabled:pointer-events-none disabled:opacity-45 ${
                    !isContinuousOn
                      ? 'xjb-btn-primary font-semibold shadow-xs'
                      : 'font-medium text-zinc-600 hover:text-zinc-950 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  单次校准
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <HBadge tone={diagMeta.tone} dot={diagMeta.dot}>
              {diagMeta.label}
            </HBadge>
            {spaceEnabled && qualityMeta && (
              <HBadge tone={qualityMeta.tone} dot title={qualityMeta.title}>
                {qualityMeta.label}
              </HBadge>
            )}
            <div
              className="flex items-center gap-2 border-l border-zinc-900/[0.08] pl-2.5 dark:border-white/10"
              title={
                spaceEnabled
                  ? '关闭内置空间校准（保留历史校准数据并切回纯净直通）'
                  : '开启内置空间校准'
              }
            >
              <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                {spaceEnabled ? '已开启' : '已关闭'}
              </span>
              <HSwitch
                ariaLabel="内置空间校准"
                checked={spaceEnabled}
                disabled={modeSwitchLocked}
                onChange={(v) => void handleSetEnabled(v, autoApply)}
              />
            </div>
          </div>
        </div>

        {spaceEnabled && (
          <>

        {/* 主体左右双区：左半为当前模式专属配置，右半为对齐指标 + 唯一主操作 */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-stretch">
          {/* 左半 (7列)：只呈现当前模式真正生效的控件，无大片禁用态 */}
          <div className="flex flex-col justify-between gap-3 lg:col-span-7">
            {isContinuousOn ? (
              <>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    头顶追踪器
                  </label>
                  <HSelect
                    value={effectiveDeviceSerial}
                    options={deviceOptions}
                    onChange={(v) => void handleChangeDeviceSerial(v)}
                    placeholder="暂无可用追踪器"
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="glass-well flex items-center justify-between gap-3 rounded-xl px-3.5 py-2">
                  <div className="min-w-0 flex-1">
                    <HSwitchRow
                      label="游戏中隐藏该追踪器"
                      checked={hideHeadTracker}
                      disabled={!spaceEnabled}
                      onChange={(v) => void handleToggleHideTracker(v)}
                    />
                  </div>
                </div>
              </>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    参考设备
                  </label>
                  <HSelect
                    value={effectiveRefSerial}
                    options={refOptions}
                    onChange={(v) => {
                      void persistSavedConfigPatch({ refSerial: v })
                        .then(() => setRefSerial(v)).catch((e) => toast(String(e), true));
                    }}
                    placeholder="暂无参考设备"
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    目标设备
                  </label>
                  <HSelect
                    value={effectiveDeviceSerial}
                    options={deviceOptions}
                    onChange={(v) => void handleChangeDeviceSerial(v)}
                    placeholder="暂无目标设备"
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    采样档位
                  </label>
                  <HSelect
                    value={speed}
                    options={SPEED_OPTIONS}
                    onChange={(v) => {
                      void persistSavedConfigPatch({ speed: v })
                        .then(() => setSpeed(v)).catch((e) => toast(String(e), true));
                    }}
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    准备倒计时
                  </label>
                  <HSelect
                    value={countdownSec}
                    options={COUNTDOWN_OPTIONS}
                    onChange={setCountdownSec}
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>
              </div>
            )}
          </div>

          {/* 右半 (5列)：融合后的对齐指标 + 唯一主操作按钮 */}
          <div className="flex flex-col justify-between gap-3 lg:col-span-5 lg:border-l lg:border-zinc-900/[0.08] lg:pl-4 dark:lg:border-white/10">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="glass-well min-w-0 rounded-xl px-3.5 py-2.5">
                <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">拟合残差</div>
                <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-zinc-900 dark:text-white">
                  {spaceCalib &&
                  (spaceCalib.active || spaceCalib.rmsErrorMm > 0) &&
                  Number.isFinite(spaceCalib.rmsErrorMm)
                    ? `${spaceCalib.rmsErrorMm.toFixed(2)} mm`
                    : '--'}
                </div>
              </div>

              <div className="glass-well min-w-0 rounded-xl px-3.5 py-2.5">
                <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">房间 ID</div>
                <div
                  className="mt-0.5 truncate font-mono text-base font-bold text-zinc-900 dark:text-white"
                  title={spaceCalib?.roomId || liveState?.room?.id || '--'}
                >
                  {spaceCalib?.roomId || liveState?.room?.id || '--'}
                </div>
              </div>
            </div>

            <div className="space-y-2">
              {isContinuousOn ? (
                <HButton
                  variant="primary"
                  size="md"
                  className="w-full"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onClick={() => void handleResetMount()}
                >
                  <ArrowPathIcon className="size-4" />
                  重新学习偏移
                </HButton>
              ) : prepCountdown > 0 ? (
                <div className="flex items-center gap-2">
                  <div className="glass-well flex flex-1 items-center justify-between rounded-xl px-3.5 py-2 text-xs">
                    <span className="font-semibold text-amber-800 dark:text-amber-200">
                      准备开始采样
                    </span>
                    <span className="font-mono font-bold tabular-nums text-zinc-900 dark:text-white">
                      {prepCountdown}s
                    </span>
                  </div>
                  <HButton variant="danger" size="md" onClick={() => void handleCancelStatic()}>
                    <StopIcon className="size-4" />
                    取消
                  </HButton>
                </div>
              ) : isSamplingOrComputing ? (
                <div className="flex items-center gap-2">
                  <div className="glass-well flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-2 text-xs">
                    <span className="shrink-0 font-semibold text-zinc-900 dark:text-white">
                      {isComputing ? '解算中' : '采样中'}
                    </span>
                    <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-900/12 dark:bg-white/10">
                      <div
                        className="h-full w-full origin-left bg-[var(--xjb-accent)] transition-transform duration-150 ease-out"
                        style={{ transform: `scaleX(${samplePct / 100})` }}
                      />
                      <div className="pixel-segment-overlay absolute inset-0" />
                    </div>
                    <span className="shrink-0 font-mono font-semibold tabular-nums text-zinc-700 dark:text-zinc-200">
                      {samplesCollected}/{samplesTarget}
                    </span>
                  </div>
                  <HButton variant="danger" size="md" onClick={() => void handleCancelStatic()}>
                    <StopIcon className="size-4" />
                    取消
                  </HButton>
                </div>
              ) : (
                <HButton
                  variant="primary"
                  size="md"
                  className="w-full"
                  disabled={
                    !telemetryConnected ||
                    !spaceEnabled ||
                    !effectiveRefSerial ||
                    !effectiveDeviceSerial
                  }
                  onClick={handleStartStaticClick}
                >
                  <PlayIcon className="size-4" />
                  {spaceCalib?.active ? '重新校准' : '开始校准'}
                </HButton>
              )}

              {spaceCalib?.lastError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl bg-rose-500/[0.08] px-3 py-1.5 text-xs font-medium text-rose-800 ring-1 ring-inset ring-rose-600/20 dark:bg-rose-400/[0.09] dark:text-rose-200 dark:ring-rose-400/25"
                >
                  <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-300" />
                  <span className="leading-relaxed">{spaceCalib.lastError}</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 校准动作引导提示条（单次模式常驻要点，采样/学习阶段实时反馈速度、遮挡、贴合与多轴覆盖） */}
        {showMotionGuide && (
          <div
            className={`flex flex-col gap-1.5 rounded-xl px-3.5 py-2.5 text-xs ring-1 ring-inset sm:flex-row sm:items-center sm:justify-between ${
              motionGuideTone === 'amber'
                ? 'bg-amber-500/[0.10] text-amber-900 ring-amber-600/25 dark:bg-amber-400/[0.10] dark:text-amber-100 dark:ring-amber-400/30'
                : motionGuideTone === 'sky'
                  ? 'bg-sky-500/[0.09] text-sky-900 ring-sky-600/20 dark:bg-sky-400/[0.10] dark:text-sky-100 dark:ring-sky-400/25'
                  : 'glass-well text-zinc-700 ring-zinc-900/[0.06] dark:text-zinc-300 dark:ring-white/[0.08]'
            }`}
          >
            <div className="flex min-w-0 items-start gap-2 sm:items-center">
              <span
                className={`mt-1 size-2 shrink-0 rounded-full sm:mt-0 ${
                  motionGuideTone === 'amber'
                    ? 'bg-amber-500'
                    : motionGuideTone === 'sky'
                      ? 'bg-sky-500'
                      : 'bg-[var(--xjb-accent)]'
                }`}
              />
              <div className="min-w-0 leading-relaxed">
                <span className="mr-1.5 font-semibold">{motionGuideTitle}：</span>
                <span>{motionGuideText}</span>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-4 sm:pl-0">
              {motionAxisTags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-md bg-black/[0.05] px-2 py-0.5 text-[11px] font-medium text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* 底部轻量偏好条：次要选项与外部 SpaceCalibrator 恢复入口 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <div className="flex items-center gap-2.5">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                自动应用上次校准
              </span>
              <HSwitch
                ariaLabel="自动应用已保存的校准"
                checked={autoApply}
                disabled={!spaceEnabled}
                onChange={(v) => void handleSetEnabled(spaceEnabled, v)}
              />
            </div>

            <div className="flex items-center gap-2.5">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                校准提示音
              </span>
              <HSwitch
                ariaLabel="校准提示音"
                checked={soundEnabled}
                disabled={!spaceEnabled}
                onChange={toggleSoundEnabled}
              />
            </div>
          </div>

          {extRestorableWhenEnabled && (
            <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <span>已停用外部 SpaceCalibrator</span>
              <HButton
                variant="ghost"
                size="xs"
                disabled={togglingExt}
                onClick={() => void handleSetExternalEnabled(true)}
              >
                {togglingExt ? '恢复中...' : '恢复启用'}
              </HButton>
            </div>
          )}
        </div>
          </>
        )}
      </HCard>

      {/* 第三层：底部扩展页面 · 手动空间微调（非常用项默认收起在最底部，展开平滑延伸） */}
      {spaceEnabled && (
      <div ref={manualCardRef}>
      <HCard className="overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <button
            type="button"
            aria-expanded={manualExpanded}
            onClick={toggleManualExpanded}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
          >
            <AdjustmentsHorizontalIcon className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
            <span className="text-sm font-bold text-zinc-900 dark:text-white">手动空间微调</span>
            {hasManualOffset ? (
              <HBadge tone="amber" dot className="font-mono tabular-nums">
                {manualSummary}
              </HBadge>
            ) : (
              <span className="truncate font-mono text-xs text-zinc-400 dark:text-zinc-500">
                {manualSummary}
              </span>
            )}
          </button>

          <div className="flex shrink-0 items-center gap-2">
            {(manualExpanded || hasManualOffset) && (
              <HButton
                variant="secondary"
                size="xs"
                disabled={!telemetryConnected || !spaceEnabled}
                onClick={() => void handleResetManual()}
              >
                <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
                重置微调
              </HButton>
            )}
            <button
              type="button"
              aria-expanded={manualExpanded}
              onClick={toggleManualExpanded}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-900/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.07] dark:hover:text-white"
            >
              <span>{manualExpanded ? '收起' : '展开'}</span>
              <ChevronDownIcon
                className={`size-4 transition-transform duration-200 ${
                  manualExpanded ? 'rotate-180' : ''
                }`}
              />
            </button>
          </div>
        </div>

        {manualExpanded && (
          <div
            className="space-y-4 border-t border-zinc-900/[0.08] px-4 py-3.5 dark:border-white/10"
            onPointerDown={() => setDraggingManual(true)}
            onPointerUp={() => setDraggingManual(false)}
          >
            <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
              <div className="space-y-2.5">
                <div className="text-[11px] font-semibold tracking-wide text-zinc-400 dark:text-zinc-500">
                  位置偏移
                </div>
                <HSlider
                  label="X 位移"
                  value={manualDraft.xCm}
                  min={-100}
                  max={100}
                  step={0.5}
                  unit=" cm"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, 0.5);
                    setManualDraft((m) => ({ ...m, xCm: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, xCm: roundStep(v, 0.5) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
                <HSlider
                  label="Y 位移"
                  value={manualDraft.yCm}
                  min={-100}
                  max={100}
                  step={0.5}
                  unit=" cm"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, 0.5);
                    setManualDraft((m) => ({ ...m, yCm: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, yCm: roundStep(v, 0.5) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
                <HSlider
                  label="Z 位移"
                  value={manualDraft.zCm}
                  min={-100}
                  max={100}
                  step={0.5}
                  unit=" cm"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, 0.5);
                    setManualDraft((m) => ({ ...m, zCm: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, zCm: roundStep(v, 0.5) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
              </div>

              <div className="space-y-2.5">
                <div className="text-[11px] font-semibold tracking-wide text-zinc-400 dark:text-zinc-500">
                  角度偏转
                </div>
                <HSlider
                  label="Yaw 偏航"
                  value={manualDraft.yawDeg}
                  min={-180}
                  max={180}
                  step={0.5}
                  unit="°"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, 0.5);
                    setManualDraft((m) => ({ ...m, yawDeg: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, yawDeg: roundStep(v, 0.5) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
                <HSlider
                  label="Pitch 俯仰"
                  value={manualDraft.pitchDeg}
                  min={-180}
                  max={180}
                  step={0.5}
                  unit="°"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, 0.5);
                    setManualDraft((m) => ({ ...m, pitchDeg: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, pitchDeg: roundStep(v, 0.5) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
                <HSlider
                  label="Roll 翻滚"
                  value={manualDraft.rollDeg}
                  min={-180}
                  max={180}
                  step={0.5}
                  unit="°"
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, 0.5);
                    setManualDraft((m) => ({ ...m, rollDeg: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, rollDeg: roundStep(v, 0.5) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
              </div>
            </div>

            <div className="border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
              <HSlider
                label="空间缩放"
                value={manualDraft.scalePct}
                min={90}
                max={110}
                step={0.1}
                unit="%"
                disabled={!telemetryConnected || !spaceEnabled}
                onChange={(v) => {
                  const next = roundStep(v, 0.1);
                  setManualDraft((m) => ({ ...m, scalePct: next }));
                }}
                onCommit={(v) => {
                  const next = { ...manualDraft, scalePct: roundStep(v, 0.1) };
                  setManualDraft(next);
                  void commitManual(next);
                }}
              />
            </div>
          </div>
        )}
      </HCard>
      </div>
      )}
    </div>
  );
}
