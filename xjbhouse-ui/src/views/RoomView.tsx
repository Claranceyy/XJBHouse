import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  StopIcon,
  VideoCameraIcon,
} from '@heroicons/react/20/solid';
import { sendTelemetryCmd } from '../backend';
import { HBetaBadge, HButton, HCard, HSlider, HSwitchRow } from '../components/ui';
import { useBaseNames } from '../lib/baseNames';
import { HolographicRoomRenderer } from '../render3d';
import {
  MIXED_LIGHT_KEY,
  MIXED_LIGHT_LABEL,
  MIXED_LIGHT_SUB_ITEMS,
  STEAMVR_ROOMS_KEY,
  STEAMVR_ROOMS_LABEL,
  TRACKING_DIMENSIONS,
  TRACKING_PRESETS,
  applyDriverTrackingPreset,
  clampTrackingPercent,
  driverSupportsThreeSliders as checkSupportsThreeSliders,
  matchesTrackingPreset,
  setDriverTrackingSetting,
  type TrackingDimensionSpec,
} from '../trackingParams';
import type { TelemetryState } from '../types';

function DimensionSliderRow({
  spec,
  reported,
  disabled,
  save,
}: {
  spec: TrackingDimensionSpec;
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

  const lastTuningSettings = useRef<TelemetryState['settings']>(undefined);
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const optimisticTimersRef = useRef<Record<string, number>>({});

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
  const tuning = telemetryConnected ? liveState?.settings : lastTuningSettings.current;
  const driverSupportsThreeSliders = checkSupportsThreeSliders(telemetryConnected, settings);
  const isPureStockPreset = matchesTrackingPreset(tuning, TRACKING_PRESETS.pureStock);
  const isBalancedPreset = matchesTrackingPreset(tuning, TRACKING_PRESETS.balanced);
  const fmtGutter = (n: number) => String(n).padStart(2, '0');

  const applyTriplePreset = async (preset: (typeof TRACKING_PRESETS)[keyof typeof TRACKING_PRESETS]) => {
    if (!telemetryConnected) {
      toast('SteamVR 定位驱动未连接', true);
      return;
    }
    if (!driverSupportsThreeSliders || presetBusy) return;
    setPresetBusy(true);
    try {
      await applyDriverTrackingPreset(preset);
    } catch (e) {
      toast(`应用预设失败: ${String(e)}`, true);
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
                disabled={!telemetryConnected || !driverSupportsThreeSliders || presetBusy}
                title={TRACKING_PRESETS.pureStock.title}
                onClick={() => void applyTriplePreset(TRACKING_PRESETS.pureStock)}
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
                disabled={!telemetryConnected || !driverSupportsThreeSliders || presetBusy}
                title={TRACKING_PRESETS.balanced.title}
                onClick={() => void applyTriplePreset(TRACKING_PRESETS.balanced)}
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
                    reported={tuning?.[spec.key]}
                    disabled={!telemetryConnected || !liveState?.settings || !driverSupportsThreeSliders || presetBusy}
                    save={(k, v) => applySetting(k, v)}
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
