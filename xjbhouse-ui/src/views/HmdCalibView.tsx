import { tr } from '../i18n';
import { HeadsetProfiles } from '../components/HeadsetProfiles';
import { canCalibrateHeadset, getHeadsetProfile } from '../types';
import { ControlHelp } from '../components/ControlHelp';
import { loadSharedBodyMap } from '../bodyMap';
import {
  CALIB_SPEED_SPECS,
  CalibSoundSynth,
  DEFAULT_SAVED_SPACE_CALIB,
  DEFAULT_SPACE_CALIB_MANUAL,
  SPACE_CALIB_MANUAL_AXES,
  calibrationCommand,
  formatExternalSpaceCalibToast,
  isExternalSpaceCalibRestorable,
  loadCalibPrefs,
  readCalibCountdownPref,
  readCalibSoundPref,
  roundCalibStep,
  saveCalibration,
  setExternalSpaceCalibEnabled,
  writeCalibCountdownPref,
  writeCalibSoundPref,
  type CalibSpeed,
} from '../calibration';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { CalibrationStage, type CalibDoneBanner } from '../components/CalibrationStage';
import { HmdProductStage, resolveHmdProductArt } from '../components/HmdProductArt';
import { TARKOV_BODY_SLOTS } from '../components/TarkovBodyHud';
import { normalizeOpenVrBatteryPct, resolveHmdStatusMeta } from '../lib/hmdStatus';
import {
  HBadge,
  HBetaBadge,
  HButton,
  HCard,
  HCollapse,
  HSegmented,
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
  SharedBodyMapPayload,
  SpaceCalibManual,
  SpaceCalibState,
  TelemetryDevice,
  TelemetryExternalDevice,
  TelemetryHmd,
  TelemetryState,
} from '../types';

const DEFAULT_MANUAL = DEFAULT_SPACE_CALIB_MANUAL;
const DEFAULT_SAVED_CONFIG = DEFAULT_SAVED_SPACE_CALIB;

const SPEED_OPTIONS: SelectOption<CalibSpeed>[] = CALIB_SPEED_SPECS.map((s) => ({
  value: s.value,
  label: s.fullLabel,
}));

const COUNTDOWN_OPTIONS: SelectOption<number>[] = [
  { value: 3, label: '3 秒' },
  { value: 5, label: '5 秒' },
  { value: 0, label: '立即' },
];

const roundStep = roundCalibStep;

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
    const hint = sc.qualityHint || '转动方向太少，请试试抬头、低头和左右歪头';
    const shortLabel = hint.includes('过快')
      ? '请放慢速度'
      : hint.includes('遮挡') || hint.includes('未就绪')
        ? '保持视野可见'
        : hint.includes('未同步')
          ? '请紧贴固定'
          : '请换几个方向转动';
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
    details.push(tr(`评分 ${sc.qualityScore}`));
  }
  if (typeof sc.axisCoveragePct === 'number' && sc.axisCoveragePct >= 0) {
    details.push(tr(`多轴覆盖 ${sc.axisCoveragePct}%`));
  }
  if (Number.isFinite(sc.rmsErrorMm) && sc.rmsErrorMm > 0) {
    details.push(tr(`残差 ${sc.rmsErrorMm.toFixed(2)} mm`));
  }
  const suffix = details.length > 0 ? `（${details.join(' · ')}）` : '';

  switch (grade) {
    case 'excellent':
      return {
        label: '数据极佳',
        tone: 'emerald',
        title: `${tr(sc.qualityHint || '校准数据质量极佳，多轴覆盖充分')}${suffix}`,
      };
    case 'good':
      return {
        label: '数据良好',
        tone: 'sky',
        title: `${tr(sc.qualityHint || '校准数据质量良好，满足日常使用')}${suffix}`,
      };
    case 'fair':
      return {
        label: '数据一般',
        tone: 'amber',
        title: `${tr(sc.qualityHint || '数据质量一般，若大角度转头有晃动建议重校')}${suffix}`,
      };
    case 'poor':
      return {
        label: '数据偏弱',
        tone: 'rose',
        title: `${tr(sc.qualityHint || '数据质量偏弱，建议多方向缓慢转头后重校')}${suffix}`,
      };
    default:
      return null;
  }
}

export function HmdCalibView({
  telemetryConnected,
  steamvrRunning = false,
  liveState,
  dongles = [],
  toast,
  externalStatus,
  togglingExternal,
  onSetExternalEnabled,
  onSavedSpaceEnabledChange,
}: {
  telemetryConnected: boolean;
  steamvrRunning?: boolean;
  liveState: TelemetryState | null;
  dongles?: BridgeDongle[];
  toast: (msg: string, err?: boolean) => void;
  externalStatus?: ExternalSpaceCalibStatus | null;
  togglingExternal?: boolean;
  onSetExternalEnabled?: (enable: boolean) => Promise<void>;
  onSavedSpaceEnabledChange?: (enabled: boolean) => void;
}) {
  const profile = getHeadsetProfile(telemetryConnected ? liveState : undefined);
  const profileBlocked = !canCalibrateHeadset(profile);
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
  const [sharedBodyMap, setSharedBodyMap] = useState<SharedBodyMapPayload | null>(null);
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

  const useParentExternal = externalStatus !== undefined;
  const refreshBridgeConfigs = useCallback(async () => {
    if (extPollInFlightRef.current) return extPollInFlightRef.current;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const [extRes, cfgRes, strRes, bodyRes] = await Promise.allSettled([
          useParentExternal
            ? Promise.resolve(null)
            : callBridge<ExternalSpaceCalibStatus>('spacecalib.external_status'),
          callBridge<SavedSpaceCalibConfig>('spacecalib.get_saved_config'),
          detectRunningStreamers(),
          loadSharedBodyMap(),
        ]);
        if (!mountedRef.current) return;
        if (
          !useParentExternal &&
          extRes.status === 'fulfilled' &&
          extRes.value &&
          typeof extRes.value.installed === 'boolean'
        ) {
          setExtStatus(extRes.value);
        }
        if (
          cfgRes.status === 'fulfilled' &&
          cfgRes.value &&
          typeof cfgRes.value.enabled === 'boolean' &&
          (!profile || (!!profile.id && cfgRes.value.profileId === profile.id))
        ) {
          setSavedConfig(cfgRes.value);
          setSavedConfigLoaded(true);
          onSavedSpaceEnabledChange?.(cfgRes.value.enabled);
        }
        if (strRes.status === 'fulfilled' && Array.isArray(strRes.value)) {
          setRunningStreamers(strRes.value);
        }
        if (bodyRes.status === 'fulfilled') {
          setSharedBodyMap(bodyRes.value);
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
  }, [onSavedSpaceEnabledChange, useParentExternal, profile?.id]);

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
    if (!telemetryConnected && !savedConfigLoaded) throw new Error(tr('正在读取头显档案，请稍后再试。'));
    const saved = await saveCalibration(telemetryConnected, patch, profile, savedConfig.profileId);
    if (!mountedRef.current) return;
    setSavedConfig((prev) => ({ ...prev, ...saved }));
    if (typeof saved.enabled === 'boolean') {
      onSavedSpaceEnabledChange?.(saved.enabled);
    }
  }, [onSavedSpaceEnabledChange, telemetryConnected, profile, savedConfigLoaded, savedConfig.profileId]);

  const effectiveExtStatus = useParentExternal ? externalStatus ?? null : extStatus;
  const effectiveTogglingExt = togglingExternal ?? togglingExt;

  const handleSetExternalEnabled = async (enable: boolean) => {
    if (onSetExternalEnabled) {
      await onSetExternalEnabled(enable);
      return;
    }
    if (togglingExt) return;
    setTogglingExt(true);
    try {
      const res = await setExternalSpaceCalibEnabled(telemetryConnected, enable);
      await refreshBridgeConfigs();
      const notice = formatExternalSpaceCalibToast(enable, res);
      toast(notice.message, notice.isError);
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

  // 3. Tracker body-part label lookup (purely from local sharedBodyMap, never reading hardware sl.nickname)
  const { trackerPartBySerial, trackerPartBySlotKey } = useMemo(() => {
    const bySerial: Record<string, string> = {};
    const bySlotKey: Record<string, string> = {};
    const slots = sharedBodyMap?.slots;
    if (!slots) return { trackerPartBySerial: bySerial, trackerPartBySlotKey: bySlotKey };

    const rxBySlotKey = new Map<string, string>();
    for (const r of liveState?.receivers ?? []) {
      if (
        r?.serial &&
        typeof r.slot === 'number' &&
        typeof r.connected === 'string' &&
        r.connected.trim()
      ) {
        const baseDongle = r.serial.split(/[:/]/)[0];
        rxBySlotKey.set(`slot:${baseDongle}:${r.slot}`, r.connected.trim());
      }
    }

    for (const meta of TARKOV_BODY_SLOTS) {
      const entry = slots[meta.id];
      if (!entry) continue;
      const label = meta.id === 'head_tk' ? '头追' : meta.shortName;
      const explicitSerial = entry.serial?.trim();
      if (explicitSerial) {
        bySerial[explicitSerial] = label;
      }
      const itemKey = entry.itemKey?.trim() ?? '';
      if (itemKey.startsWith('lh:')) {
        const lhSer = itemKey.slice(3).trim();
        if (lhSer) bySerial[lhSer] = label;
      } else if (itemKey.startsWith('slot:')) {
        bySlotKey[itemKey] = label;
        const parts = itemKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        const dFound = dongles.find((d) => d.serial === dSerial);
        const slFound = (dFound?.slots ?? []).find((s) => s.slot === slotNum);
        if (slFound?.used && slFound.serial?.trim()) {
          bySerial[slFound.serial.trim()] = label;
        }
        const rxSer = rxBySlotKey.get(itemKey);
        if (rxSer) bySerial[rxSer] = label;
      } else if (entry.dongleSerial && typeof entry.slot === 'number') {
        const slotKey = `slot:${entry.dongleSerial}:${entry.slot}`;
        bySlotKey[slotKey] = label;
        const dFound = dongles.find((d) => d.serial === entry.dongleSerial);
        const slFound = (dFound?.slots ?? []).find((s) => s.slot === entry.slot);
        if (slFound?.used && slFound.serial?.trim()) {
          bySerial[slFound.serial.trim()] = label;
        }
        const rxSer = rxBySlotKey.get(slotKey);
        if (rxSer) bySerial[rxSer] = label;
      }
    }

    return { trackerPartBySerial: bySerial, trackerPartBySlotKey: bySlotKey };
  }, [sharedBodyMap, dongles, liveState?.receivers]);

  const spaceCalib = telemetryConnected && !profileBlocked ? liveState?.spaceCalib : undefined;

  // 4. Unified calibration state & controls
  const [refSerial, setRefSerial] = useState('');
  const [selectedDeviceSerial, setSelectedDeviceSerial] = useState('');
  const [speed, setSpeed] = useState<CalibSpeed>(spaceCalib?.speed ?? 'normal');
  const [countdownSec, setCountdownSec] = useState<number>(() => readCalibCountdownPref(3));
  const [prepCountdown, setPrepCountdown] = useState<number>(0);
  const [countdownStartMs, setCountdownStartMs] = useState<number>(0);
  const [countdownTotalMs, setCountdownTotalMs] = useState<number>(3000);
  const [calibMinimized, setCalibMinimized] = useState<boolean>(false);
  const [calibElapsedSec, setCalibElapsedSec] = useState<number>(0);
  const calibStartRef = useRef<number | null>(null);
  const prevCalibActiveRef = useRef<boolean>(false);
  const [calibDoneBanner, setCalibDoneBanner] = useState<CalibDoneBanner | null>(null);
  const doneBannerTimerRef = useRef<number | null>(null);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readCalibSoundPref());

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  useEffect(() => {
    let alive = true;
    void loadCalibPrefs().then((prefs) => {
      if (!alive) return;
      setSoundEnabled(prefs.soundEnabled);
      setCountdownSec(prefs.countdownSec);
    });
    return () => {
      alive = false;
    };
  }, []);

  const toggleSoundEnabled = (val: boolean) => {
    setSoundEnabled(val);
    writeCalibSoundPref(val);
    if (val) soundRef.current?.play('tick');
  };

  const handleChangeCountdownSec = (nextSec: number) => {
    setCountdownSec(nextSec);
    writeCalibCountdownPref(nextSec);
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

  useEffect(() => {
    if (spaceCalib?.speed) setSpeed(spaceCalib.speed);
  }, [spaceCalib?.speed]);

  // Manual sliders state & drag/settle guard
  const [manualExpanded, setManualExpanded] = useState(false);
  const manualCardRef = useRef<HTMLDivElement | null>(null);
  const [manualDraft, setManualDraft] = useState<SpaceCalibManual>(DEFAULT_MANUAL);

  const toggleManualExpanded = () => {
    setManualExpanded((prev) => !prev);
  };
  const [draggingManual, setDraggingManual] = useState(false);
  const manualSettleUntilRef = useRef<number>(0);

  useLayoutEffect(() => {
    manualSettleUntilRef.current = 0;
    setDraggingManual(false);
    setManualDraft(spaceCalib?.manual ?? DEFAULT_MANUAL);
  }, [spaceCalib?.roomId, spaceCalib?.continuous]);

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
    const next = {
      xCm: roundStep(m.xCm ?? 0, 0.5),
      yCm: roundStep(m.yCm ?? 0, 0.5),
      zCm: roundStep(m.zCm ?? 0, 0.5),
      yawDeg: roundStep(m.yawDeg ?? 0, 0.5),
      pitchDeg: roundStep(m.pitchDeg ?? 0, 0.5),
      rollDeg: roundStep(m.rollDeg ?? 0, 0.5),
      scalePct: roundStep(m.scalePct ?? 100, 0.1),
    };
    setManualDraft((prev) =>
      prev.xCm === next.xCm &&
      prev.yCm === next.yCm &&
      prev.zCm === next.zCm &&
      prev.yawDeg === next.yawDeg &&
      prev.pitchDeg === next.pitchDeg &&
      prev.rollDeg === next.rollDeg &&
      prev.scalePct === next.scalePct
        ? prev
        : next,
    );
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
        const remark = trackerPartBySerial[d.serial];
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
        const remark =
          trackerPartBySerial[sl.serial] ?? trackerPartBySlotKey[`slot:${dg.serial}:${sl.slot}`];
        opts.push({
          value: sl.serial,
          label: remark
            ? `${remark} · ${sl.model || sl.serial}`
            : `${sl.model || '追踪器'} · ${sl.serial}`,
        });
      }
    }

    const savedCont = spaceCalib?.contTrackerSerial ?? savedConfig.contTrackerSerial;
    if (savedCont && !seen.has(savedCont)) {
      const remark = trackerPartBySerial[savedCont];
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
    trackerPartBySerial,
    trackerPartBySlotKey,
    spaceCalib?.contTrackerSerial,
    savedConfig.contTrackerSerial,
  ]);

  const effectiveRefSerial = useMemo(() => {
    if (isContinuousOn) {
      return resolvedHmd ? resolvedHmd.serial || 'hmd' : 'hmd';
    }
    if (refOptions.some((o) => o.value === refSerial)) return refSerial;
    const savedRef = spaceCalib?.refSerial ?? savedConfig.refSerial;
    if (savedRef && refOptions.some((o) => o.value === savedRef)) {
      return savedRef;
    }
    return refOptions[0]?.value ?? 'hmd';
  }, [isContinuousOn, resolvedHmd, refOptions, refSerial, spaceCalib?.refSerial, savedConfig.refSerial]);

  const effectiveDeviceSerial = useMemo(() => {
    const nonSelf = deviceOptions.filter((o) => o.value !== effectiveRefSerial);
    const pool = nonSelf.length > 0 ? nonSelf : deviceOptions;
    if (pool.some((o) => o.value === selectedDeviceSerial)) return selectedDeviceSerial;
    const savedCont = spaceCalib?.contTrackerSerial ?? savedConfig.contTrackerSerial;
    const savedTarget = spaceCalib?.targetSerial ?? savedConfig.targetSerial;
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
        await calibrationCommand('startStatic', { refSerial: rSer, targetSerial: tSer, speed: spd }, profile);
        setSavedConfig((prev) => ({
          ...prev, enabled: true, continuous: false, refSerial: rSer, targetSerial: tSer, speed: spd,
        }));
      } catch (e) {
        toast(`启动校准失败: ${String(e)}`, true);
      }
    },
    [toast, profile?.token],
  );

  const pendingStartParamsRef = useRef<
    | { kind: 'static'; refSerial: string; targetSerial: string; speed: CalibSpeed }
    | { kind: 'continuous_reset' }
    | null
  >(null);

  useEffect(() => {
    return () => {
      if (doneBannerTimerRef.current !== null) {
        window.clearTimeout(doneBannerTimerRef.current);
        doneBannerTimerRef.current = null;
      }
    };
  }, []);

  // A selection made in the VR overlay supersedes local drafts and a pending countdown.
  useLayoutEffect(() => {
    setSelectedDeviceSerial('');
    setRefSerial('');
    pendingStartParamsRef.current = null;
    setPrepCountdown(0);
  }, [
    spaceCalib?.roomId, spaceCalib?.enabled, spaceCalib?.continuous,
    spaceCalib?.refSerial, spaceCalib?.targetSerial, spaceCalib?.contTrackerSerial,
  ]);

  const isCountdownActive = prepCountdown > 0;

  useEffect(() => {
    if (!isCountdownActive) return;

    const totalMs = Math.max(1000, countdownTotalMs);
    let timerId: number | null = null;
    let cancelled = false;

    const triggerPending = () => {
      if (cancelled) return;
      setPrepCountdown(0);
      if (soundEnabledRef.current) {
        soundRef.current?.play('start');
      }
      const pending = pendingStartParamsRef.current;
      pendingStartParamsRef.current = null;
      if (!pending) return;
      setCalibMinimized(false);
      setCalibDoneBanner(null);
      if (pending.kind === 'continuous_reset') {
        void calibrationCommand('resetMount', {}, profile).catch((e) => toast(String(e), true));
      } else {
        void sendStartStatic(pending.refSerial, pending.targetSerial, pending.speed);
      }
    };

    const scheduleNext = () => {
      if (cancelled) return;
      const elapsedMs = Math.max(0, performance.now() - countdownStartMs);
      const remainMs = totalMs - elapsedMs;
      if (remainMs <= 16) {
        triggerPending();
        return;
      }
      const curDigit = Math.ceil(remainMs / 1000);
      const nextBoundaryMs = remainMs - (curDigit - 1) * 1000;
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        const nextRemain = totalMs - (performance.now() - countdownStartMs);
        if (nextRemain <= 25) {
          triggerPending();
          return;
        }
        const nextDigit = Math.ceil(nextRemain / 1000);
        setPrepCountdown(nextDigit);
        if (soundEnabledRef.current) {
          soundRef.current?.play('tick');
        }
        scheduleNext();
      }, Math.max(16, nextBoundaryMs));
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [isCountdownActive, countdownStartMs, countdownTotalMs, sendStartStatic, toast]);

  // Listen for calibration errors
  const prevCalibStateRef = useRef<SpaceCalibState['state'] | undefined>(undefined);
  useEffect(() => {
    const curState = spaceCalib?.state;
    const prevState = prevCalibStateRef.current;
    prevCalibStateRef.current = curState;

    if (!curState || !prevState || prevState === curState) return;
    if ((prevState === 'sampling' || prevState === 'computing') && curState === 'error') {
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
    const savedHeadTracker = spaceCalib?.contTrackerSerial ?? savedConfig.contTrackerSerial;
    const headTracker = savedHeadTracker || effectiveDeviceSerial;
    if (nextOn && !headTracker) {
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
        ...(nextOn && { contTrackerSerial: headTracker }),
        hideHeadTracker,
      });
      setSelectedDeviceSerial('');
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
    if (!telemetryConnected || !spaceEnabled) return;
    setCalibDoneBanner(null);
    setCalibMinimized(false);
    if (countdownSec <= 0) {
      if (soundEnabled) soundRef.current?.play('start');
      try {
        await calibrationCommand('resetMount', {}, profile);
      } catch (e) {
        toast(String(e), true);
      }
      return;
    }
    pendingStartParamsRef.current = { kind: 'continuous_reset' };
    setCountdownTotalMs(countdownSec * 1000);
    setCountdownStartMs(performance.now());
    setPrepCountdown(countdownSec);
    if (soundEnabled) soundRef.current?.play('tick');
  };

  const handleStopContinuousLearning = async () => {
    try {
      await persistSavedConfigPatch({ enabled: true, continuous: false });
      setCalibMinimized(false);
      toast('已停止连续校准并切换至单次模式');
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

    setCalibDoneBanner(null);
    setCalibMinimized(false);
    pendingStartParamsRef.current = {
      kind: 'static',
      refSerial: effectiveRefSerial,
      targetSerial: effectiveDeviceSerial,
      speed,
    };

    if (countdownSec <= 0) {
      if (soundEnabled) soundRef.current?.play('start');
      void sendStartStatic(effectiveRefSerial, effectiveDeviceSerial, speed);
    } else {
      setCountdownTotalMs(countdownSec * 1000);
      setCountdownStartMs(performance.now());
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
      await calibrationCommand('cancel', {}, profile);
      toast('已取消校准');
    } catch (e) {
      toast(String(e), true);
    }
  };

  const commitManual = async (nextManual: SpaceCalibManual) => {
    if (!telemetryConnected) return;
    manualSettleUntilRef.current = performance.now() + 650;
    try {
      await calibrationCommand('setManual', { ...nextManual }, profile);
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
      await calibrationCommand('resetManual', {}, profile);
      toast('已重置手动微调');
    } catch (e) {
      manualSettleUntilRef.current = 0;
      if (spaceCalib?.manual) setManualDraft(spaceCalib.manual);
      toast(String(e), true);
    }
  };

  // Derived HMD display properties
  const hmdConnMeta = useMemo(
    () => resolveHmdStatusMeta(resolvedHmd, runningStreamers),
    [resolvedHmd, runningStreamers],
  );
  const hmdBatPct = hmdConnMeta.batteryPct;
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

  const isSampling = spaceCalib?.state === 'sampling';
  const isComputing = spaceCalib?.state === 'computing';
  const isSamplingOrComputing = isSampling || isComputing;
  const isCalibActiveState = Boolean(
    spaceEnabled &&
      telemetryConnected &&
      spaceCalib &&
      (spaceCalib.state === 'sampling' ||
        spaceCalib.state === 'computing' ||
        spaceCalib.state === 'learning_mount' ||
        (isContinuousOn && !spaceCalib.mountLearned && spaceCalib.state === 'frozen_coasting')),
  );
  const showCalibStage =
    prepCountdown > 0 || (isCalibActiveState && !calibMinimized) || calibDoneBanner !== null;

  // Track calibration elapsed stopwatch + transition to completion card
  useEffect(() => {
    const wasActive = prevCalibActiveRef.current;
    prevCalibActiveRef.current = isCalibActiveState;

    if (isCalibActiveState && !wasActive) {
      calibStartRef.current = performance.now();
      setCalibElapsedSec(0);
      setCalibDoneBanner(null);
      setCalibMinimized(false);
    } else if (!isCalibActiveState && wasActive) {
      const finalElapsed =
        calibStartRef.current !== null ? (performance.now() - calibStartRef.current) / 1000 : 0;
      calibStartRef.current = null;
      setCalibMinimized(false);
      if (spaceCalib && (spaceCalib.state === 'aligned' || (isContinuousOn && spaceCalib.mountLearned))) {
        if (soundEnabledRef.current) {
          soundRef.current?.playCompletionFromUi();
        }
        toast('空间校准完成');
        setCalibDoneBanner({
          mode: isContinuousOn ? 'continuous' : 'static',
          rmsErrorMm: spaceCalib.rmsErrorMm || 0,
          axisCoveragePct: spaceCalib.axisCoveragePct ?? -1,
          qualityGrade: spaceCalib.qualityGrade || 'good',
          elapsedSec: finalElapsed,
        });
        if (doneBannerTimerRef.current !== null) window.clearTimeout(doneBannerTimerRef.current);
        doneBannerTimerRef.current = window.setTimeout(() => {
          doneBannerTimerRef.current = null;
          setCalibDoneBanner(null);
        }, 3500);
      }
    }
  }, [isCalibActiveState, spaceCalib, isContinuousOn, toast]);

  useEffect(() => {
    if (!isCalibActiveState || calibMinimized) return;
    if (calibStartRef.current === null) calibStartRef.current = performance.now();
    let rafId = 0;
    let lastTenths = -1;
    const tick = () => {
      if (calibStartRef.current !== null) {
        const tenths = Math.floor(Math.max(0, (performance.now() - calibStartRef.current) / 100));
        if (tenths !== lastTenths) {
          lastTenths = tenths;
          setCalibElapsedSec(tenths / 10);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isCalibActiveState, calibMinimized]);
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

  const qualityMeta = calibQualityBadgeMeta(spaceCalib, spaceEnabled, telemetryConnected);
  const extRestorableWhenEnabled = Boolean(
    spaceEnabled && isExternalSpaceCalibRestorable(effectiveExtStatus),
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
            : '测量支架偏移'
          : '校准动作要点';
  const motionGuideText =
    prepCountdown > 0
      ? isStaticRefHmd
        ? `请将「${selectedTargetLabel}」紧贴头显固定，倒计时结束后缓慢做左右转头、抬头低头与左右歪头。`
        : `请单手将「${selectedRefLabel}」与「${selectedTargetLabel}」紧贴捏牢，倒计时结束后在胸前慢慢左右转动、上下倾斜并翻转手腕。`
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

  if (showCalibStage && !profileBlocked) {
    return (
      <CalibrationStage
        variant="desktop"
        prepCountdown={prepCountdown}
        countdownStartMs={countdownStartMs}
        countdownTotalMs={countdownTotalMs}
        pendingKind={
          pendingStartParamsRef.current?.kind ?? (isContinuousOn ? 'continuous_reset' : 'static')
        }
        sc={spaceCalib}
        isContinuousOn={isContinuousOn}
        samplePct={samplePct}
        calibElapsedSec={calibElapsedSec}
        staticRefLabel={selectedRefLabel}
        staticTargetLabel={selectedTargetLabel}
        isStaticRefHmd={isStaticRefHmd}
        doneBanner={calibDoneBanner}
        onCancelCountdown={() => {
          setPrepCountdown(0);
          pendingStartParamsRef.current = null;
        }}
        onCancelStatic={() => void handleCancelStatic()}
        onResetMount={() =>
          void calibrationCommand('resetMount', {}, profile).catch((e) => toast(String(e), true))
        }
        onStopContinuous={() => void handleStopContinuousLearning()}
        onMinimize={() => setCalibMinimized(true)}
        onCloseDone={() => {
          if (doneBannerTimerRef.current !== null) {
            window.clearTimeout(doneBannerTimerRef.current);
            doneBannerTimerRef.current = null;
          }
          setCalibDoneBanner(null);
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3.5 pb-4">
      {/* 第一层：沉浸式头显视觉主场（居中大号头显图 + 顶部型号/手柄电量 + 底部无气泡一排参数） */}
      {!telemetryConnected || !resolvedHmd ? (
        <HCard className="relative flex flex-col items-center justify-center gap-3 overflow-hidden px-5 py-6 text-center">
          <HmdProductStage hmd={null} alt={tr('未检测到在线头显')} online={false} hero />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="text-base font-bold text-zinc-900 dark:text-white">
              {tr('未检测到在线头显')}
            </span>
            <HBadge tone={steamvrRunning ? 'amber' : 'zinc'} dot={steamvrRunning}>
              {tr(!telemetryConnected ? '驱动未连接' : steamvrRunning ? '等待头显' : '未启动')}
            </HBadge>
          </div>
          {!telemetryConnected && savedConfig.profileId && (
            <div className="flex max-w-full items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
              <span className="shrink-0">{tr('离线编辑上次档案')}</span>
              <span className="truncate">{savedConfig.profileName}</span>
              <span className="font-mono">{savedConfig.profileId}</span>
            </div>
          )}
          {profile && !profileBlocked && <HeadsetProfiles live={liveState} toast={toast} />}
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
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                {resolvedHmd.serial && <span className="font-mono">{resolvedHmd.serial}</span>}
                {resolvedHmd.serial && <span className="opacity-45">·</span>}
                <span className="font-medium text-zinc-700 dark:text-zinc-200">
                  {tr(hmdConnMeta.sourceName)}
                </span>
                {hmdConnMeta.linkLabel && (
                  <>
                    <span className="opacity-45">·</span>
                    <span className="inline-flex items-center gap-1 font-medium text-zinc-700 dark:text-zinc-200">
                      {hmdConnMeta.linkKind === 'wireless' && (
                        <WifiIcon className="size-3.5 text-[var(--xjb-accent)]" />
                      )}
                      {tr(hmdConnMeta.linkLabel)}
                    </span>
                  </>
                )}
              </div>
            </div>
            {profile && !profileBlocked && <HeadsetProfiles live={liveState} toast={toast} />}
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
              const hmdBatLabel = hmdConnMeta.powerStateLabel;
              return (
                <div className="flex items-center gap-2 text-xs">
                  <span className={`size-2 shrink-0 rounded-full ${hmdDotCls}`} />
                  <span className="font-medium text-zinc-500 dark:text-zinc-400">{tr('头显')}</span>
                  <span className="font-mono text-sm font-bold tabular-nums text-zinc-900 dark:text-white">
                    {tr(hmdBatLabel)}
                  </span>
                </div>
              );
            })()}

            {externalDevices.map((ed) => {
              const roleTxt = extDeviceLabel(ed);
              const batPct = normalizeOpenVrBatteryPct(ed.battery);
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
                  <span className="font-medium text-zinc-500 dark:text-zinc-400">{tr(roleTxt)}</span>
                  <span className="font-mono text-sm font-bold tabular-nums text-zinc-900 dark:text-white">
                    {tr(batText)}
                  </span>
                </div>
              );
            })}
          </div>

          {/* 底部一排无气泡 5 格通栏头显硬件参数条（仅用极细竖向分隔线区分） */}
          <div className="relative z-[1] grid grid-cols-2 gap-y-3 border-t border-zinc-900/[0.08] pt-3.5 sm:grid-cols-5 sm:gap-y-0 sm:divide-x sm:divide-zinc-900/[0.08] dark:border-white/[0.09] dark:sm:divide-white/[0.09]">
            <div className="min-w-0 sm:px-3 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">{tr('刷新率')}</div>
              <div className="mt-0.5 font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {tr(resolvedHmd.refreshHz !== null && Number.isFinite(resolvedHmd.refreshHz)
                  ? `${
                      Number.isInteger(resolvedHmd.refreshHz)
                        ? resolvedHmd.refreshHz
                        : resolvedHmd.refreshHz.toFixed(1)
                    } Hz`
                  : '--')}
              </div>
            </div>

            <div className="min-w-0 sm:px-3 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('单眼分辨率')}
              </div>
              <div className="mt-0.5 truncate font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {tr(resolvedHmd.renderWidth && resolvedHmd.renderHeight
                  ? `${resolvedHmd.renderWidth} × ${resolvedHmd.renderHeight}`
                  : resolvedHmd.valid
                    ? '追踪正常'
                    : resolvedHmd.result || '等待定位')}
              </div>
            </div>

            <div className="min-w-0 sm:px-3 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('瞳距 IPD')}
              </div>
              <div className="mt-0.5 font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {tr(resolvedHmd.ipdMm !== null && Number.isFinite(resolvedHmd.ipdMm)
                  ? `${resolvedHmd.ipdMm.toFixed(1)} mm`
                  : '--')}
              </div>
            </div>

            <div className="min-w-0 sm:px-3 sm:text-center">
              <div
                className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400"
                title={tr('OpenVR Vsync 至屏幕发光预测延迟（串流头显包含链路预测延迟）')}
              >
                {tr(hmdConnMeta.isStreaming ? '串流延迟' : '显示延迟')}
              </div>
              <div className="mt-0.5 font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {tr(typeof resolvedHmd.displayLatencyMs === 'number' &&
                Number.isFinite(resolvedHmd.displayLatencyMs)
                  ? `${resolvedHmd.displayLatencyMs.toFixed(1)} ms`
                  : '--')}
              </div>
            </div>

            <div className="col-span-2 min-w-0 sm:col-span-1 sm:px-2.5 sm:text-center">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('空间坐标')}
              </div>
              <div className="mt-0.5 truncate font-mono text-[13.5px] font-bold tabular-nums text-zinc-900 dark:text-white">
                {tr(resolvedHmd.valid &&
                Array.isArray(resolvedHmd.p) &&
                resolvedHmd.p.length >= 3 &&
                resolvedHmd.p.every(Number.isFinite)
                  ? `[${resolvedHmd.p[0].toFixed(2)}, ${resolvedHmd.p[1].toFixed(2)}, ${resolvedHmd.p[2].toFixed(2)}] m`
                  : '--')}
              </div>
            </div>
          </div>
        </HCard>
      )}

      {/* 第二层 + 第三层包裹：空间校准总开关切换时平滑展开/收起工作台与手动微调卡片 */}
      {profileBlocked ? (
        <HeadsetProfiles live={liveState} inline toast={toast} />
      ) : (
      <div>
      <HCard className="p-4">
        {/* 工作台顶栏：标题 + 模式分段切换器 + 实时状态与总开关 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">{tr('空间校准')}</span>
              <HBetaBadge />
            </div>

            {spaceEnabled && (
              <HSegmented
                value={isContinuousOn ? 'continuous' : 'static'}
                disabled={modeSwitchLocked}
                items={[
                  { id: 'continuous', label: '连续校准' },
                  { id: 'static', label: '单次校准' },
                ]}
                onChange={(mode) => {
                  const nextCont = mode === 'continuous';
                  if (nextCont !== isContinuousOn) {
                    void handleSetContinuous(nextCont);
                  }
                }}
              />
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {spaceEnabled && qualityMeta && (
              <HBadge tone={qualityMeta.tone} dot title={tr(qualityMeta.title)}>
                {tr(qualityMeta.label)}
              </HBadge>
            )}
            <div
              className={`flex items-center gap-2 ${
                spaceEnabled && qualityMeta
                  ? 'border-l border-zinc-900/[0.08] pl-2.5 dark:border-white/10'
                  : ''
              }`}
            >
              <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                {tr(spaceEnabled ? '已开启' : '已关闭')}
              </span>
              <ControlHelp label="内置空间校准" text="将追踪器和头显的空间对齐。关闭后暂停使用校准结果，已保存的数据会保留。" />
              <HSwitch
                ariaLabel="内置空间校准"
                checked={spaceEnabled}
                disabled={modeSwitchLocked}
                onChange={(v) => void handleSetEnabled(v, autoApply)}
              />
            </div>
          </div>
        </div>

        <HCollapse open={spaceEnabled} innerClassName="pt-3">
          <div className="space-y-4 border-t border-zinc-900/[0.08] pt-4 dark:border-white/10">

        {/* 主体左右双区：左半为当前模式专属配置，右半为对齐指标 + 唯一主操作 */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-stretch">
          {/* 左半 (7列)：只呈现当前模式真正生效的控件，无大片禁用态 */}
          <div className="flex flex-col justify-between gap-3 lg:col-span-7">
            {isContinuousOn ? (
              <>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    {tr('头顶追踪器')}
                  </label>
                  <HSelect
                    value={effectiveDeviceSerial}
                    options={deviceOptions}
                    onChange={(v) => void handleChangeDeviceSerial(v)}
                    placeholder={tr('暂无可用追踪器')}
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="glass-well flex items-center justify-between gap-3 rounded-xl px-3.5 py-2">
                  <div className="min-w-0 flex-1">
                    <HSwitchRow
                      label="在游戏中隐藏此追踪器"
                      help="头显上的追踪器仍用于校准，但游戏不会把它当作身体上的追踪器。"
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
                    {tr('参考设备')}
                  </label>
                  <HSelect
                    value={effectiveRefSerial}
                    options={refOptions}
                    onChange={(v) => {
                      void persistSavedConfigPatch({ refSerial: v })
                        .then(() => setRefSerial(v)).catch((e) => toast(String(e), true));
                    }}
                    placeholder={tr('暂无参考设备')}
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    {tr('目标设备')}
                  </label>
                  <HSelect
                    value={effectiveDeviceSerial}
                    options={deviceOptions}
                    onChange={(v) => void handleChangeDeviceSerial(v)}
                    placeholder={tr('暂无目标设备')}
                    disabled={!spaceEnabled || modeSwitchLocked}
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-medium text-zinc-600 dark:text-zinc-300">
                    {tr('采样档位')}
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
                    {tr('准备倒计时')}
                  </label>
                  <HSelect
                    value={countdownSec}
                    options={COUNTDOWN_OPTIONS}
                    onChange={handleChangeCountdownSec}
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
                <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{tr('拟合残差')}</div>
                <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-zinc-900 dark:text-white">
                  {tr(spaceCalib &&
                  (spaceCalib.active || spaceCalib.rmsErrorMm > 0) &&
                  Number.isFinite(spaceCalib.rmsErrorMm)
                    ? `${spaceCalib.rmsErrorMm.toFixed(2)} mm`
                    : '--')}
                </div>
              </div>

              <div className="glass-well min-w-0 rounded-xl px-3.5 py-2.5">
                <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{tr('房间 ID')}</div>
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
                isCalibActiveState && calibMinimized ? (
                  <HButton
                    variant="primary"
                    size="md"
                    className="w-full"
                    onClick={() => setCalibMinimized(false)}
                  >
                    <ArrowPathIcon className="size-4 animate-spin" />
                    {tr('展开校准进度 (')}{samplesCollected}/{samplesTarget})
                  </HButton>
                ) : (
                  <HButton
                    variant="primary"
                    size="md"
                    className="w-full"
                    disabled={!telemetryConnected || !spaceEnabled}
                    onClick={() => void handleResetMount()}
                  >
                    <ArrowPathIcon className="size-4" />
                    {tr('重新测量偏移')}
                  </HButton>
                )
              ) : prepCountdown > 0 ? (
                <div className="flex items-center gap-2">
                  <div className="glass-well flex flex-1 items-center justify-between rounded-xl px-3.5 py-2 text-xs">
                    <span className="font-semibold text-amber-800 dark:text-amber-200">
                      {tr('准备开始采样')}
                    </span>
                    <span className="font-mono font-bold tabular-nums text-zinc-900 dark:text-white">
                      {prepCountdown}s
                    </span>
                  </div>
                  <HButton variant="danger" size="md" onClick={() => void handleCancelStatic()}>
                    <StopIcon className="size-4" />
                    {tr('取消')}
                  </HButton>
                </div>
              ) : isSamplingOrComputing ? (
                <div className="flex items-center gap-2">
                  <div className="glass-well flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-2 text-xs">
                    <span className="shrink-0 font-semibold text-zinc-900 dark:text-white">
                      {tr(isComputing ? '计算中' : '采样中')}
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
                    {tr('取消')}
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
                  {tr(spaceCalib?.active ? '重新校准' : '开始校准')}
                </HButton>
              )}

              <HCollapse open={Boolean(spaceCalib?.lastError)} unmountOnExit>
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl bg-rose-500/[0.08] px-3 py-1.5 text-xs font-medium text-rose-800 ring-1 ring-inset ring-rose-600/20 dark:bg-rose-400/[0.09] dark:text-rose-200 dark:ring-rose-400/25"
                >
                  <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-300" />
                  <span className="leading-relaxed">{tr(spaceCalib?.lastError)}</span>
                </div>
              </HCollapse>
            </div>
          </div>
        </div>

        {/* 校准动作引导提示条（单次模式常驻要点，采样/学习阶段实时反馈速度、遮挡、贴合与多轴覆盖） */}
        <HCollapse open={showMotionGuide}>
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
                <span className="mr-1.5 font-semibold">{tr(motionGuideTitle)}：</span>
                <span>{tr(motionGuideText)}</span>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-4 sm:pl-0">
              {motionAxisTags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-md bg-black/[0.05] px-2 py-0.5 text-[11px] font-medium text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200"
                >
                  {tr(tag)}
                </span>
              ))}
            </div>
          </div>
        </HCollapse>

        {/* 底部轻量偏好条：次要选项与外部 SpaceCalibrator 恢复入口 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <div className="flex items-center gap-2.5">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                {tr('自动应用上次校准')}
              </span>
              <ControlHelp label="自动应用上次校准" text="下次启动时自动使用已保存的校准结果。移动过基站或更换了追踪器后，请重新校准。" />
              <HSwitch
                ariaLabel="自动应用上次校准"
                checked={autoApply}
                disabled={!spaceEnabled}
                onChange={(v) => void handleSetEnabled(spaceEnabled, v)}
              />
            </div>

            <div className="flex items-center gap-2.5">
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                {tr('校准提示音')}
              </span>
              <ControlHelp label="校准提示音" text="校准时播放声音提示，戴着头显也能听到。关闭后仍可查看画面提示。" />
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
              <span>{tr('已停用外部 SpaceCalibrator')}</span>
              <HButton
                variant="ghost"
                size="xs"
                disabled={effectiveTogglingExt}
                onClick={() => void handleSetExternalEnabled(true)}
              >
                {tr(effectiveTogglingExt ? '恢复中...' : '恢复启用')}
              </HButton>
            </div>
          )}
        </div>
        </div>
        </HCollapse>
      </HCard>

      {/* 第三层：底部扩展页面 · 手动空间微调（非常用项默认收起在最底部，展开平滑延伸） */}
      <HCollapse open={spaceEnabled} innerClassName="pt-3.5">
      <div ref={manualCardRef}>
      <HCard>
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <button
            type="button"
            aria-expanded={manualExpanded}
            onClick={toggleManualExpanded}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
          >
            <AdjustmentsHorizontalIcon className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
            <span className="text-sm font-bold text-zinc-900 dark:text-white">{tr('手动空间微调')}</span>
            {hasManualOffset ? (
              <HBadge tone="amber" dot className="font-mono tabular-nums">
                {tr(manualSummary)}
              </HBadge>
            ) : (
              <span className="truncate font-mono text-xs text-zinc-400 dark:text-zinc-500">
                {tr(manualSummary)}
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
                {tr('重置微调')}
              </HButton>
            )}
            <button
              type="button"
              aria-expanded={manualExpanded}
              onClick={toggleManualExpanded}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-900/[0.05] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.07] dark:hover:text-white"
            >
              <span>{tr(manualExpanded ? '收起' : '展开')}</span>
              <ChevronDownIcon
                className={`size-4 transition-transform duration-200 ${
                  manualExpanded ? 'rotate-180' : ''
                }`}
              />
            </button>
          </div>
        </div>

        <HCollapse
          open={manualExpanded}
          onExpanded={() => {
            const el = manualCardRef.current;
            const scroller = el?.closest('main');
            if (el && scroller) {
              const elRect = el.getBoundingClientRect();
              const scRect = scroller.getBoundingClientRect();
              if (elRect.bottom > scRect.bottom - 12) {
                scroller.scrollBy({
                  top: elRect.bottom - scRect.bottom + 18,
                  behavior: 'smooth',
                });
              }
            } else {
              el?.scrollIntoView({ behavior: 'smooth', block: 'end' });
            }
          }}
        >
          <div
            className="space-y-4 border-t border-zinc-900/[0.08] px-4 py-3.5 dark:border-white/10"
            onPointerDown={() => setDraggingManual(true)}
            onPointerUp={() => setDraggingManual(false)}
          >
            <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
              <div className="space-y-2.5">
                <div className="text-[11px] font-semibold tracking-wide text-zinc-400 dark:text-zinc-500">
                  {tr('位置偏移')}
                </div>
                {SPACE_CALIB_MANUAL_AXES.filter((a) => a.group === 'position').map((axis) => (
                  <HSlider
                    key={axis.key}
                    label={axis.label}
                    help={axis.help}
                    value={manualDraft[axis.key]}
                    min={axis.min}
                    max={axis.max}
                    step={axis.fineStep}
                    unit={axis.unit}
                    disabled={!telemetryConnected || !spaceEnabled}
                    onChange={(v) => {
                      const next = roundStep(v, axis.precision);
                      setManualDraft((m) => ({ ...m, [axis.key]: next }));
                    }}
                    onCommit={(v) => {
                      const next = { ...manualDraft, [axis.key]: roundStep(v, axis.precision) };
                      setManualDraft(next);
                      void commitManual(next);
                    }}
                  />
                ))}
              </div>

              <div className="space-y-2.5">
                <div className="text-[11px] font-semibold tracking-wide text-zinc-400 dark:text-zinc-500">
                  {tr('角度偏转')}
                </div>
                {SPACE_CALIB_MANUAL_AXES.filter((a) => a.group === 'rotation').map((axis) => (
                  <HSlider
                    key={axis.key}
                    label={axis.label}
                    help={axis.help}
                    value={manualDraft[axis.key]}
                    min={axis.min}
                    max={axis.max}
                    step={axis.fineStep}
                    unit={axis.unit}
                    disabled={!telemetryConnected || !spaceEnabled}
                    onChange={(v) => {
                      const next = roundStep(v, axis.precision);
                      setManualDraft((m) => ({ ...m, [axis.key]: next }));
                    }}
                    onCommit={(v) => {
                      const next = { ...manualDraft, [axis.key]: roundStep(v, axis.precision) };
                      setManualDraft(next);
                      void commitManual(next);
                    }}
                  />
                ))}
              </div>
            </div>

            <div className="border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
              {SPACE_CALIB_MANUAL_AXES.filter((a) => a.group === 'scale').map((axis) => (
                <HSlider
                  key={axis.key}
                  label={axis.label}
                  help={axis.help}
                  value={manualDraft[axis.key]}
                  min={axis.min}
                  max={axis.max}
                  step={axis.fineStep}
                  unit={axis.unit}
                  disabled={!telemetryConnected || !spaceEnabled}
                  onChange={(v) => {
                    const next = roundStep(v, axis.precision);
                    setManualDraft((m) => ({ ...m, [axis.key]: next }));
                  }}
                  onCommit={(v) => {
                    const next = { ...manualDraft, [axis.key]: roundStep(v, axis.precision) };
                    setManualDraft(next);
                    void commitManual(next);
                  }}
                />
              ))}
            </div>
          </div>
        </HCollapse>
      </HCard>
      </div>
      </HCollapse>
      </div>
      )}
    </div>
  );
}
