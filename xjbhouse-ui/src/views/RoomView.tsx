import { TrackingProfiles } from '../components/TrackingProfiles';
import type { CoverageSurvey, BaseVisibility } from '../lib/trackingMonitor';
import { HeadsetProfiles } from '../components/HeadsetProfiles';
import { DriverReport, RoomReset } from '../components/TrackingTools';
import { tr } from '../i18n';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowUturnLeftIcon,
  StopIcon,
  VideoCameraIcon,
} from '@heroicons/react/20/solid';
import { callBridge, sendTelemetryCmd } from '../backend';
import { loadSharedBodyMap } from '../bodyMap';
import { TARKOV_BODY_SLOTS } from '../components/TarkovBodyHud';
import {
  HBadge,
  HButton,
  HCard,
  HSelect,
  HSlider,
  HSwitchRow,
  type SelectOption,
} from '../components/ui';
import { useBaseNames } from '../lib/baseNames';
import { HolographicRoomRenderer } from '../render3d';
import {
  STEAMVR_ROOMS_KEY,
  STEAMVR_ROOMS_LABEL,
  TRACKING_DIMENSIONS,
  TRACKING_EXEMPT_NOTICE,
  trackingSliderHelp,
  exemptTrackingValue,
  TRACKING_PRESETS,
  clampTrackingPercent,
  clearDeviceTrackingTuning,
  driverSupportsIndependentSliders as checkSupportsIndependentSliders,
  loadSavedTrackingConfig,
  matchesTrackingPreset,
  normalizeTrackingDeviceSerial,
  readDeviceTuningMap,
  resolveEffectiveTrackingValues,
  saveTrackingPreset,
  saveTrackingSlider,
  setDriverTrackingSetting,
  type TrackingDimensionSpec,
} from '../trackingParams';
import type { DeviceTuningEntry, BridgeDongle, SavedTrackingConfig, SharedBodyMapPayload, TelemetryState } from '../types';

function DimensionSliderRow({
  spec,
  targetKey,
  reported,
  disabled,
  save,
}: {
  spec: TrackingDimensionSpec;
  targetKey: string;
  reported: unknown;
  disabled: boolean;
  save: (key: TrackingDimensionSpec['key'], value: number) => Promise<void>;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const confirmed =
    typeof reported === 'number' && Number.isFinite(reported)
      ? clampTrackingPercent(reported)
      : 50;
  const displayValue = disabled ? confirmed : draft ?? confirmed;

  useEffect(() => {
    setDraft(null);
  }, [targetKey]);

  useEffect(() => {
    if (disabled) setDraft(null);
  }, [disabled]);

  const commit = async (value: number) => {
    const clamped = clampTrackingPercent(value);
    if (disabled || saving) return;
    setDraft(clamped);
    setSaving(true);
    try {
      await save(spec.key, clamped);
    } finally {
      setDraft(null);
      setSaving(false);
    }
  };

  return (
    <div onPointerCancel={() => setDraft(null)}>
      <HSlider
        label={spec.label}
        help={trackingSliderHelp(spec, targetKey !== 'global', disabled, tr)}
        value={displayValue}
        min={0}
        max={100}
        step={5}
        unit="%"
        disabled={disabled || saving}
        onChange={setDraft}
        onCommit={(v) => void commit(v)}
      />
    </div>
  );
}

export function RoomView({
  survey,
  visibleBases,
  isDark,
  accentRgb = null,
  telemetryConnected,
  liveState,
  liveStateRef,
  subscribeTelemetry,
  toast,
}: {
  survey: CoverageSurvey;
  visibleBases: BaseVisibility;
  isDark: boolean;
  accentRgb?: [number, number, number] | null;
  telemetryConnected: boolean;
  liveState: TelemetryState | null;
  liveStateRef?: React.RefObject<TelemetryState | null>;
  subscribeTelemetry?: (cb: () => void) => () => void;
  toast: (msg: string, err?: boolean) => void;
  steamvrRunning?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [heat, setHeat] = useState<'off' | 'record' | 'pause'>(survey.cells.size ? 'pause' : 'off');
  const [probe, setProbe] = useState(survey.probe);
  useEffect(() => {
    survey.probe = probe;
    survey.recording = heat === 'record' && telemetryConnected;
    return () => {
      survey.recording = false;
    };
  }, [survey, probe, heat, telemetryConnected]);
  const [showCones, setShowCones] = useState(true);

  const [presetBusy, setPresetBusy] = useState(false);
  const [tuningTarget, setTuningTarget] = useState<string>('global');
  const [savedTracking, setSavedTracking] = useState<SavedTrackingConfig | null>(null);
  const [sharedBodyMap, setSharedBodyMap] = useState<SharedBodyMapPayload | null>(null);
  const [offlineDongles, setOfflineDongles] = useState<BridgeDongle[]>([]);

  const lastTuningSettings = useRef<TelemetryState['settings']>(undefined);
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const optimisticTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    let active = true;
    void loadSharedBodyMap()
      .then((m) => {
        if (active && m) setSharedBodyMap(m);
      })
      .catch(() => {});
    void loadSavedTrackingConfig()
      .then((cfg) => {
        if (active) setSavedTracking(cfg);
      })
      .catch(() => {});
    if (!telemetryConnected) {
      void callBridge<{ dongles?: BridgeDongle[] }>('dongles.snapshot')
        .then((res) => {
          if (active && Array.isArray(res?.dongles)) setOfflineDongles(res.dongles);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [telemetryConnected]);

  useEffect(() => {
    if (telemetryConnected && liveState?.settings) lastTuningSettings.current = liveState.settings;
  }, [telemetryConnected, liveState?.settings]);

  // Clear optimistic switch override once authoritative driver state catches up
  useEffect(() => {
    const s = liveState?.settings;
    if (!s) return;
    setOptimistic((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        if (typeof s[k] === 'boolean' && s[k] === next[k]) {
          delete next[k];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [liveState?.settings]);

  useEffect(() => {
    const timers = optimisticTimersRef.current;
    return () => {
      Object.values(timers).forEach((id) => window.clearTimeout(id));
    };
  }, []);

  const [baseNames] = useBaseNames();
  const accentRgbKey = accentRgb ? accentRgb.join(',') : 'default';
  const stateRef = useRef({
    isDark,
    accentRgb,
    telemetryConnected,
    liveState,
    liveStateRef,
    showCones, heat, survey, probe, visibleBases,
    baseNames,
  });
  stateRef.current = {
    isDark,
    accentRgb,
    telemetryConnected,
    liveState,
    liveStateRef,
    showCones, heat, survey, probe, visibleBases,
    baseNames,
  };
  const requestDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;

    let raf = 0;
    let disposed = false;

    let renderer: HolographicRoomRenderer | null = null;

    const drawOnce = (nowMs: number) => {
      raf = 0;
      if (disposed || document.hidden || !renderer) return;
      const cur = stateRef.current;
      const latest = cur.liveStateRef ? cur.liveStateRef.current : cur.liveState;
      cur.survey.sample(cur.telemetryConnected ? latest : null, cur.probe, cur.heat === 'record');
      renderer.draw(nowMs * 0.001, cur.telemetryConnected ? latest : null, {
        showCones: cur.showCones && cur.heat === 'off',
        heat: cur.heat === 'off' ? undefined : cur.survey.cells,
        visibleBases: cur.visibleBases,
        isDark: cur.isDark,
        accentRgb: cur.accentRgb,
        baseNames: cur.baseNames,
      });
    };

    const requestDraw = () => {
      if (disposed || document.hidden || raf !== 0) return;
      raf = window.requestAnimationFrame(drawOnce);
    };

    renderer = new HolographicRoomRenderer(cvs, requestDraw);
    requestDrawRef.current = requestDraw;

    const unsubTelemetry = subscribeTelemetry ? subscribeTelemetry(requestDraw) : null;

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (raf !== 0) {
          window.cancelAnimationFrame(raf);
          raf = 0;
        }
      } else {
        requestDraw();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    requestDraw();

    return () => {
      disposed = true;
      requestDrawRef.current = null;
      unsubTelemetry?.();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      renderer?.dispose();
    };
  }, [subscribeTelemetry]);

  // Trigger single-frame redraw when theme, toggle chips, base names, or fallback React state changes
  useEffect(() => {
    requestDrawRef.current?.();
  }, [
    isDark,
    accentRgbKey,
    telemetryConnected,
    liveState,
    showCones, heat, survey, probe, visibleBases,
    baseNames,
  ]);

  const applySetting = async (key: string, value: unknown) => {
    if (!telemetryConnected) {
      toast('SteamVR 定位驱动未连接', true);
      return;
    }
    if (typeof value === 'boolean') {
      setOptimistic((prev) => ({ ...prev, [key]: value }));
      if (optimisticTimersRef.current[key]) {
        window.clearTimeout(optimisticTimersRef.current[key]);
      }
      optimisticTimersRef.current[key] = window.setTimeout(() => {
        setOptimistic((prev) => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }, 1500);
    }
    try {
      await setDriverTrackingSetting(key, value);
      if (key === STEAMVR_ROOMS_KEY) {
        toast('已保存房间标定模式，重启 SteamVR 后生效');
      }
    } catch (e) {
      if (typeof value === 'boolean') {
        setOptimistic((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
      toast(`写入驱动参数失败: ${String(e)}`, true);
    }
  };

  const settings = liveState?.settings ?? {};
  const boolVal = (k: string, fallback = false) => {
    if (typeof optimistic[k] === 'boolean') return optimistic[k];
    return typeof settings[k] === 'boolean' ? Boolean(settings[k]) : fallback;
  };
  const isRecording = Boolean(settings.recording);
  const isSteamvrHost = Boolean(settings.steamvr);
  const tuningSource = (
    telemetryConnected
      ? liveState?.settings
      : (savedTracking ?? lastTuningSettings.current)
  ) as Record<string, unknown> | undefined;
  const driverSupportsIndependentSliders = checkSupportsIndependentSliders(telemetryConnected, settings);
  const deviceTuningMap = useMemo(() => readDeviceTuningMap(tuningSource), [tuningSource]);
  const customDeviceCount = Object.keys(deviceTuningMap).length;

  const bodyPartBySerial = useMemo(() => {
    const map: Record<string, string> = {};
    if (sharedBodyMap?.slots) {
      for (const meta of TARKOV_BODY_SLOTS) {
        const entry = sharedBodyMap.slots[meta.id];
        if (!entry) continue;
        const label = meta.id === 'head_tk' ? '头追' : meta.shortName;
        const ser = normalizeTrackingDeviceSerial(entry.serial);
        if (ser) map[ser] = label;
        if (entry.itemKey?.startsWith('slot:')) {
          const [, dSer, slotStr] = entry.itemKey.split(':');
          const slotNum = Number(slotStr);
          const rx = (liveState?.receivers ?? []).find(
            (r) => r.slot === slotNum && (!dSer || r.serial.includes(dSer.replace(/^DML-/, ''))),
          );
          const rxConn = typeof rx?.connected === 'string' ? normalizeTrackingDeviceSerial(rx.connected) : '';
          if (rxConn) map[rxConn] = label;
          for (const dg of offlineDongles) {
            if (dSer && dg.serial !== dSer) continue;
            const sl = dg.slots?.find((s) => s.slot === slotNum);
            const slSer = normalizeTrackingDeviceSerial(sl?.serial);
            if (slSer) map[slSer] = label;
          }
        }
      }
    }
    const trackerNames = (liveState?.settings?.trackerNames ?? {}) as Record<string, string>;
    for (const [rawSer, name] of Object.entries(trackerNames)) {
      const ser = normalizeTrackingDeviceSerial(rawSer);
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (ser && trimmed && !map[ser]) map[ser] = trimmed;
    }
    for (const dg of offlineDongles) {
      for (const sl of dg.slots ?? []) {
        const ser = normalizeTrackingDeviceSerial(sl.serial);
        const nick = (sl.nickname ?? '').trim();
        if (ser && nick && !map[ser]) map[ser] = nick;
      }
    }
    return map;
  }, [sharedBodyMap, liveState?.receivers, liveState?.settings?.trackerNames, offlineDongles]);

  const tuningTargetOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [
      {
        value: 'global',
        label: '全局默认',
        sublabel: customDeviceCount > 0 ? `${customDeviceCount} 台独立` : '全部设备',
      },
    ];
    const seen = new Set<string>();
    const liveDevices = [...(liveState?.devices ?? [])]
      .filter((d) => d.role === 'tracker' || d.role === 'controller')
      .sort((a, b) => {
        if (a.connected !== b.connected) return a.connected ? -1 : 1;
        if (a.role !== b.role) return a.role === 'tracker' ? -1 : 1;
        return a.serial.localeCompare(b.serial);
      });

    for (const d of liveDevices) {
      const ser = normalizeTrackingDeviceSerial(d.serial);
      if (!ser || seen.has(ser)) continue;
      seen.add(ser);
      const tag =
        bodyPartBySerial[ser] ||
        (d.role === 'controller'
          ? d.hand === 'left'
            ? '左手柄'
            : d.hand === 'right'
              ? '右手柄'
              : '手柄'
          : '');
      const hasCustom = Boolean(deviceTuningMap[ser]);
      opts.push({
        value: ser,
        label: tag ? `${tag} · ${ser}` : ser,
        sublabel: hasCustom ? '独立参数' : d.connected ? '跟随全局' : '离线',
      });
    }

    for (const dg of offlineDongles) {
      for (const sl of dg.slots ?? []) {
        const ser = normalizeTrackingDeviceSerial(sl.serial);
        if (!ser || !ser.startsWith('LHR-') || seen.has(ser)) continue;
        seen.add(ser);
        const tag = bodyPartBySerial[ser] || (sl.nickname ?? '').trim();
        const hasCustom = Boolean(deviceTuningMap[ser]);
        opts.push({
          value: ser,
          label: tag ? `${tag} · ${ser}` : ser,
          sublabel: hasCustom ? '独立参数' : '已配对',
        });
      }
    }

    for (const ser of Object.keys(deviceTuningMap).sort()) {
      if (seen.has(ser)) continue;
      seen.add(ser);
      const tag = bodyPartBySerial[ser];
      opts.push({
        value: ser,
        label: tag ? `${tag} · ${ser}` : ser,
        sublabel: '离线 · 独立',
      });
    }

    return opts;
  }, [customDeviceCount, liveState?.devices, offlineDongles, deviceTuningMap, bodyPartBySerial]);

  const effectiveTarget = useMemo(
    () =>
      tuningTargetOptions.some((o) => o.value === tuningTarget) ? tuningTarget : 'global',
    [tuningTargetOptions, tuningTarget],
  );

  const resolvedTuning = useMemo(
    () => resolveEffectiveTrackingValues(tuningSource, effectiveTarget),
    [tuningSource, effectiveTarget],
  );

  const isTargetExemptByCalib = Boolean(
    effectiveTarget !== 'global' &&
      liveState?.spaceCalib?.enabled &&
      liveState.spaceCalib.continuous &&
      normalizeTrackingDeviceSerial(liveState.spaceCalib.contTrackerSerial) === effectiveTarget,
  );

  const isTargetOutputExempt = driverSupportsIndependentSliders && (isTargetExemptByCalib || Boolean(
    liveState?.devices?.some((d) => normalizeTrackingDeviceSerial(d.serial) === effectiveTarget &&
      (d.role === 'controller' || d.role === 'hmd')),
  ));

  const isPureStockPreset = matchesTrackingPreset(
    resolvedTuning.values as unknown as Record<string, unknown>,
    TRACKING_PRESETS.pureStock,
  );
  const isBalancedPreset = matchesTrackingPreset(
    resolvedTuning.values as unknown as Record<string, unknown>,
    TRACKING_PRESETS.balanced,
  );
  const canEditSliders = (!telemetryConnected || driverSupportsIndependentSliders) && !presetBusy;
  const fmtGutter = (n: number) => String(n).padStart(2, '0');

  const applySliderDimension = async (key: TrackingDimensionSpec['key'], value: number) => {
    try {
      const updated = await saveTrackingSlider({
        telemetryConnected,
        targetSerial: effectiveTarget,
        key,
        value,
      });
      if (updated) setSavedTracking(updated);
    } catch (e) {
      toast(`写入定位参数失败: ${String(e)}`, true);
    }
  };

  const applyTrackingPreset = async (preset: DeviceTuningEntry) => {
    if (!canEditSliders || isTargetOutputExempt) return false;
    setPresetBusy(true);
    try {
      const updated = await saveTrackingPreset({
        telemetryConnected,
        targetSerial: effectiveTarget,
        preset,
      });
      if (updated) setSavedTracking(updated);
      return true;
    } catch (e) {
      toast(`应用预设失败: ${String(e)}`, true);
      return false;
    } finally {
      setPresetBusy(false);
    }
  };

  const handleResetDeviceTuning = async () => {
    if (effectiveTarget === 'global' || presetBusy) return;
    setPresetBusy(true);
    try {
      const updated = await clearDeviceTrackingTuning({
        telemetryConnected,
        serial: effectiveTarget,
      });
      if (updated) setSavedTracking(updated);
      toast(`已恢复 ${effectiveTarget} 跟随全局参数`);
    } catch (e) {
      toast(`恢复全局参数失败: ${String(e)}`, true);
    } finally {
      setPresetBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-3.5">
      {/* Main Split (KPI strip is now cleanly unified into the top minimal Hero band) */}
      <div className="grid min-h-0 flex-1 grid-cols-12 gap-4">
        <HCard className="col-span-8 flex min-h-[380px] flex-col overflow-hidden">
          <div className="glass-panel-header flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
            <div className="flex items-center gap-2.5">
              <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
                {tr('房间视图')}
              </span>
              <HeadsetProfiles live={telemetryConnected ? liveState : null} compact toast={toast} />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="glass-well flex items-center rounded-lg p-0.5">
                <button
                  type="button"
                  onClick={() => { if (heat !== 'off') {setHeat('off'); setShowCones(true);} else setShowCones(v => !v); }}
                  aria-pressed={showCones && heat === 'off'}
                  title={tr('显示或隐藏基站的覆盖范围')}
                  className={`cursor-pointer rounded-md border px-2.5 py-1 text-xs font-semibold transition-all duration-150 ${
                    showCones && heat === 'off'
                      ? 'xjb-chip-active'
                      : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  {tr('覆盖范围')}
                </button>
              </div>

              <HButton size="sm" variant={heat !== 'off' ? 'primary' : 'secondary'}
                disabled={!telemetryConnected && heat === 'off'}
                onClick={() => setHeat(heat === 'off' ? 'record' : 'off')}>{tr('覆盖热力图')}</HButton>
              <RoomReset live={telemetryConnected ? liveState : null} toast={toast} />

              <HButton
                variant={isRecording ? 'danger' : 'secondary'}
                size="sm"
                disabled={!telemetryConnected || (!isRecording && settings.reportBusy === true)}
                onClick={async () => {
                  try {
                    const next = !isRecording;
                    await sendTelemetryCmd({ cmd: 'record', on: next }, true);
                    toast(next ? '已开启追踪数据录制' : '已停止追踪数据录制');
                  } catch (e) {
                    toast(String(e), true);
                  }
                }}
              >
                {isRecording ? (
                  <StopIcon className="size-3.5" />
                ) : (
                  <VideoCameraIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
                )}
                {tr(isRecording ? '停止录制' : '录制追踪')}
              </HButton>

              <HButton
                variant="secondary"
                size="sm"
                disabled={!telemetryConnected || settings.reportBusy === true || settings.recentCapture === false}
                title={tr(settings.recentCapture === false ? '近期录制未启用' : '保存最近几分钟的追踪数据，并生成诊断报告')}
                onClick={async () => {
                  try {
                    await sendTelemetryCmd({ cmd: 'saveRecent' }, true);
                    toast('已保存最近的追踪数据，正在生成诊断报告。');
                  } catch (e) {
                    toast(String(e), true);
                  }
                }}
              >
                <ArrowDownTrayIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
                {tr('保存近期记录')}
              </HButton>
            </div>
          </div>

          {(settings.reportBusy || settings.report) ? <div className="px-4 text-xs text-zinc-500 dark:text-zinc-300">
            <DriverReport settings={settings} toast={toast} />
          </div> : null}
          {heat !== 'off' && <div className="glass-well mx-3 mt-2 flex flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-xs text-zinc-800 dark:text-zinc-200">
            <select aria-label={tr('采样设备')} className="max-w-48 rounded-md bg-white px-2 py-1 dark:bg-zinc-800"
              value={probe} onChange={e => {survey.clear();survey.probe=e.target.value;setProbe(e.target.value);setHeat('record');}}>
              <option value="">{tr('全部追踪设备')}</option>
              {liveState?.devices.filter(d=>d.role!=='base' && (d.connected || d.serial===probe)).map(d=>
                <option value={d.serial} key={d.serial}>{d.serial}</option>)}
            </select>
            <HButton size="xs" variant="secondary" onClick={()=>setHeat(heat==='record'?'pause':'record')}>
              {tr(heat==='record'?'暂停采样':'继续采样')}
            </HButton>
            <HButton size="xs" variant="secondary" onClick={()=>{survey.clear();requestDrawRef.current?.();}}>{tr('清空热力图')}</HButton>
            <span className="flex items-center gap-1"><i className="size-2 rounded-full bg-emerald-500"/>{tr('多站')}</span>
            <span className="flex items-center gap-1"><i className="size-2 rounded-full bg-amber-500"/>{tr('单站')}</span>
            <span className="flex items-center gap-1"><i className="size-2 rounded-full bg-rose-500"/>{tr('弱覆盖')}</span>
            <span className="text-zinc-500 dark:text-zinc-400">{tr('带着设备走动采样。每格 25 cm，空白处未采样。')}</span>
          </div>}
          <div className="relative min-h-0 flex-1 overflow-hidden">
            <canvas ref={canvasRef} className="h-full w-full" />
          </div>
        </HCard>

        {/* Right: Driver Tracking Parameters */}
        <HCard className="col-span-4 flex max-h-full flex-col self-start overflow-hidden">
          <div className="glass-panel-header flex shrink-0 items-center justify-between gap-2 px-4 py-2.5">
            <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
              {tr('追踪设置')}
            </span>
            <div className="glass-well flex items-center gap-1 rounded-lg p-0.5">
              <button
                type="button"
                disabled={!canEditSliders || isTargetOutputExempt}
                title={tr(TRACKING_PRESETS.pureStock.title)}
                onClick={() => void applyTrackingPreset(TRACKING_PRESETS.pureStock)}
                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-all duration-150 disabled:pointer-events-none disabled:opacity-40 ${
                  isPureStockPreset
                    ? 'xjb-chip-active'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                }`}
              >
                {tr(TRACKING_PRESETS.pureStock.label)}
              </button>
              <button
                type="button"
                disabled={!canEditSliders || isTargetOutputExempt}
                title={tr(TRACKING_PRESETS.balanced.title)}
                onClick={() => void applyTrackingPreset(TRACKING_PRESETS.balanced)}
                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-all duration-150 disabled:pointer-events-none disabled:opacity-40 ${
                  isBalancedPreset
                    ? 'xjb-chip-active'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                }`}
              >
                {tr(TRACKING_PRESETS.balanced.label)}
              </button>
            </div>
          </div>

          <div className="flex flex-1 flex-col gap-3 overflow-y-auto py-3.5 pr-4 pl-1.5">
            <div className="ml-9 flex items-center gap-1.5">
              <HSelect
                value={effectiveTarget}
                options={tuningTargetOptions}
                onChange={setTuningTarget}
                disabled={!canEditSliders}
                className="min-w-0 flex-1"
              />
              <TrackingProfiles key={effectiveTarget} target={effectiveTarget} values={resolvedTuning.values}
                disabled={!canEditSliders || isTargetOutputExempt || (!telemetryConnected && !savedTracking)}
                apply={applyTrackingPreset} toast={toast} />
              {effectiveTarget === 'global' ? (
                customDeviceCount > 0 ? (
                  <HBadge
                    tone="sky"
                    className="shrink-0 px-2 py-1 text-[11px] font-semibold"
                    title={tr('当前已有追踪设备启用了独立定位参数')}
                  >
                    {customDeviceCount} {tr('台独立')}
                  </HBadge>
                ) : null
              ) : resolvedTuning.isCustom ? (
                <HButton
                  variant="secondary"
                  size="xs"
                  disabled={!canEditSliders}
                  title={tr('删除这台设备的单独设置，以后跟随全局设置')}
                  onClick={() => void handleResetDeviceTuning()}
                  className="shrink-0"
                >
                  <ArrowUturnLeftIcon className="size-3" />
                  {tr('恢复全局')}
                </HButton>
              ) : (
                <HBadge
                  tone="zinc"
                  className="shrink-0 px-2 py-1 text-[11px]"
                  title={tr('拖动任意滑块后，这台设备将单独保存全部三项设置。')}
                >
                  {tr('跟随全局')}
                </HBadge>
              )}
            </div>

            {isTargetOutputExempt && (
              <p className="ml-9 text-xs text-zinc-600 dark:text-zinc-300">{tr(TRACKING_EXEMPT_NOTICE)}</p>
            )}
            {telemetryConnected && !driverSupportsIndependentSliders && (
              <p className="ml-9 text-[11px] text-amber-600 dark:text-amber-300">{tr('当前运行的是旧版驱动，更新驱动并重启 SteamVR 后可使用独立滑条。')}</p>
            )}

            <div className="space-y-3">
              {TRACKING_DIMENSIONS.map((spec, index) => (
                <div key={spec.key} className="grid grid-cols-[28px_minmax(0,1fr)] items-start gap-2">
                  <span
                    aria-hidden="true"
                    className="pt-0.5 text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                  >
                    {fmtGutter(index + 1)}
                  </span>
                  <DimensionSliderRow
                    spec={spec}
                    targetKey={effectiveTarget}
                    reported={(isTargetOutputExempt ? exemptTrackingValue(spec.key) : undefined) ?? resolvedTuning.values[spec.key]}
                    disabled={!canEditSliders || (isTargetOutputExempt && exemptTrackingValue(spec.key) !== undefined)}
                    save={(k, v) => applySliderDimension(k, v)}
                  />
                </div>
              ))}
            </div>

            <div className="ml-9 h-px bg-zinc-900/[0.08] dark:bg-white/[0.08]" />

            <div className="space-y-2">
              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  {fmtGutter(4)}
                </span>
                <HSwitchRow
                  label={STEAMVR_ROOMS_LABEL}
                  help="仅适用于 PCVR 头显。开启后使用 SteamVR 的房间设置，修改后需重启 SteamVR。"
                  checked={boolVal(STEAMVR_ROOMS_KEY, true)}
                  disabled={!telemetryConnected || !isSteamvrHost}
                  onChange={(v) => void applySetting(STEAMVR_ROOMS_KEY, v)}
                />
              </div>
            </div>
          </div>
        </HCard>
      </div>
    </div>
  );
}
