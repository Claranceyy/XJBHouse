import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUturnLeftIcon,
  StopIcon,
  VideoCameraIcon,
} from '@heroicons/react/20/solid';
import { callBridge, sendTelemetryCmd } from '../backend';
import { loadSharedBodyMap } from '../bodyMap';
import { TARKOV_BODY_SLOTS } from '../components/TarkovBodyHud';
import {
  HBadge,
  HBetaBadge,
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
  MIXED_LIGHT_KEY,
  MIXED_LIGHT_LABEL,
  MIXED_LIGHT_SUB_ITEMS,
  STEAMVR_ROOMS_KEY,
  STEAMVR_ROOMS_LABEL,
  TRACKING_DIMENSIONS,
  TRACKING_SCOPE_NOTICE,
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
import type { BridgeDongle, SavedTrackingConfig, SharedBodyMapPayload, TelemetryState } from '../types';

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
        value={displayValue}
        min={0}
        max={100}
        step={5}
        unit="%"
        disabled={disabled || saving}
        onChange={setDraft}
        onCommit={(v) => void commit(v)}
      />
      <p className="mt-1 text-[10.5px] leading-snug text-zinc-500 dark:text-zinc-400">{spec.description}</p>
    </div>
  );
}

export function RoomView({
  isDark,
  accentRgb = null,
  telemetryConnected,
  liveState,
  liveStateRef,
  subscribeTelemetry,
  toast,
}: {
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
    showCones,
    baseNames,
  });
  stateRef.current = {
    isDark,
    accentRgb,
    telemetryConnected,
    liveState,
    liveStateRef,
    showCones,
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
      renderer.draw(nowMs * 0.001, cur.telemetryConnected ? latest : null, {
        showCones: cur.showCones,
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
    showCones,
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
  const mixedLightOn = boolVal(MIXED_LIGHT_KEY, false);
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

  const applyTrackingPreset = async (preset: (typeof TRACKING_PRESETS)[keyof typeof TRACKING_PRESETS]) => {
    if (!canEditSliders || isTargetOutputExempt) return;
    setPresetBusy(true);
    try {
      const updated = await saveTrackingPreset({
        telemetryConnected,
        targetSerial: effectiveTarget,
        preset,
      });
      if (updated) setSavedTracking(updated);
    } catch (e) {
      toast(`应用预设失败: ${String(e)}`, true);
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
                三维房间视口
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="glass-well flex items-center rounded-lg p-0.5">
                <button
                  type="button"
                  onClick={() => setShowCones((v) => !v)}
                  className={`cursor-pointer rounded-md border px-2.5 py-1 text-xs font-semibold transition-all duration-150 ${
                    showCones
                      ? 'xjb-chip-active'
                      : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  光域
                </button>
              </div>

              <HButton
                variant="secondary"
                size="sm"
                disabled={!telemetryConnected}
                title="挪动基站位置或跨基站追踪跳变时，点击重新解算多基站相对位置"
                onClick={async () => {
                  try {
                    await sendTelemetryCmd({ cmd: 'resetRoom' }, true);
                    toast('已重置基站布局');
                  } catch (e) {
                    toast(String(e), true);
                  }
                }}
              >
                <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
                重置基站布局
              </HButton>

              <HButton
                variant={isRecording ? 'danger' : 'secondary'}
                size="sm"
                disabled={!telemetryConnected}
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
                {isRecording ? '停止录制' : '录制'}
              </HButton>

              <HButton
                variant="secondary"
                size="sm"
                disabled={!telemetryConnected}
                onClick={async () => {
                  try {
                    await sendTelemetryCmd({ cmd: 'saveRecent' }, true);
                    toast('已保存近期追踪回放');
                  } catch (e) {
                    toast(String(e), true);
                  }
                }}
              >
                <ArrowDownTrayIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
                回放
              </HButton>
            </div>
          </div>

          <div className="relative min-h-0 flex-1 overflow-hidden">
            <canvas ref={canvasRef} className="h-full w-full" />
          </div>
        </HCard>

        {/* Right: Driver Tracking Parameters */}
        <HCard className="col-span-4 flex flex-col overflow-hidden">
          <div className="glass-panel-header flex shrink-0 items-center justify-between gap-2 px-4 py-2.5">
            <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
              驱动定位参数
            </span>
            <div className="glass-well flex items-center gap-1 rounded-lg p-0.5">
              <button
                type="button"
                disabled={!canEditSliders || isTargetOutputExempt}
                title={TRACKING_PRESETS.pureStock.title}
                onClick={() => void applyTrackingPreset(TRACKING_PRESETS.pureStock)}
                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-all duration-150 disabled:pointer-events-none disabled:opacity-40 ${
                  isPureStockPreset
                    ? 'xjb-chip-active'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                }`}
              >
                {TRACKING_PRESETS.pureStock.label}
              </button>
              <button
                type="button"
                disabled={!canEditSliders || isTargetOutputExempt}
                title={TRACKING_PRESETS.balanced.title}
                onClick={() => void applyTrackingPreset(TRACKING_PRESETS.balanced)}
                className={`cursor-pointer rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-all duration-150 disabled:pointer-events-none disabled:opacity-40 ${
                  isBalancedPreset
                    ? 'xjb-chip-active'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                }`}
              >
                {TRACKING_PRESETS.balanced.label}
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
              {effectiveTarget === 'global' ? (
                customDeviceCount > 0 ? (
                  <HBadge
                    tone="sky"
                    className="shrink-0 px-2 py-1 text-[11px] font-semibold"
                    title="当前已有追踪设备启用了独立定位参数"
                  >
                    {customDeviceCount} 台独立
                  </HBadge>
                ) : null
              ) : resolvedTuning.isCustom ? (
                <HButton
                  variant="secondary"
                  size="xs"
                  disabled={!canEditSliders}
                  title="清除该设备独立参数，恢复跟随全局默认"
                  onClick={() => void handleResetDeviceTuning()}
                  className="shrink-0"
                >
                  <ArrowUturnLeftIcon className="size-3" />
                  恢复全局
                </HButton>
              ) : (
                <HBadge
                  tone="zinc"
                  className="shrink-0 px-2 py-1 text-[11px]"
                  title="当前未单独覆盖，拖动下方任一滑块即可为该设备创建独立参数"
                >
                  跟随全局
                </HBadge>
              )}
            </div>

            <div className="ml-9 rounded-lg bg-zinc-900/[0.035] px-2.5 py-1.5 text-[11px] leading-relaxed text-zinc-600 dark:bg-white/[0.05] dark:text-zinc-300">
              {isTargetOutputExempt ? '当前设备已豁免前两项，仅可调整追踪异常保护。' : TRACKING_SCOPE_NOTICE}
            </div>
            {telemetryConnected && !driverSupportsIndependentSliders && (
              <p className="ml-9 text-[11px] text-amber-600 dark:text-amber-300">当前运行的是旧版驱动，更新驱动并重启 SteamVR 后可使用独立滑条。</p>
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
                  checked={boolVal(STEAMVR_ROOMS_KEY, true)}
                  disabled={!telemetryConnected || !isSteamvrHost}
                  onChange={(v) => void applySetting(STEAMVR_ROOMS_KEY, v)}
                />
              </div>
            </div>

            <div className="ml-9 h-px bg-zinc-900/[0.08] dark:bg-white/[0.08]" />

            <div className="space-y-2.5">
              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  {fmtGutter(5)}
                </span>
                <HSwitchRow
                  label={MIXED_LIGHT_LABEL}
                  badge={<HBetaBadge />}
                  accent
                  checked={mixedLightOn}
                  disabled={!telemetryConnected}
                  onChange={(v) => void applySetting(MIXED_LIGHT_KEY, v)}
                />
              </div>

              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-start gap-2">
                <span
                  aria-hidden="true"
                  className="pt-3 text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  {fmtGutter(6)}
                </span>
                <div
                  className={`glass-well space-y-1.5 rounded-xl p-3 transition-opacity ${
                    !telemetryConnected || !mixedLightOn ? 'opacity-45' : ''
                  }`}
                >
                  {MIXED_LIGHT_SUB_ITEMS.map((sub) => (
                    <HSwitchRow
                      key={sub.key}
                      label={
                        <span className="inline-flex items-center gap-2">
                          <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">
                            {sub.branch}
                          </span>
                          <span>{sub.label}</span>
                        </span>
                      }
                      checked={boolVal(sub.key, sub.defaultChecked)}
                      disabled={!telemetryConnected || !mixedLightOn}
                      onChange={(v) => void applySetting(sub.key, v)}
                    />
                  ))}
                </div>
              </div>
            </div>
          </div>
        </HCard>
      </div>
    </div>
  );
}
