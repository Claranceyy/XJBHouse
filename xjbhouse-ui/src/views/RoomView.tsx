import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  StopIcon,
  VideoCameraIcon,
} from '@heroicons/react/20/solid';
import { sendTelemetryCmd } from '../backend';
import { HBadge, HBetaBadge, HButton, HCard, HSlider, HSwitchRow } from '../components/ui';
import { useBaseNames } from '../lib/baseNames';
import { HolographicRoomRenderer } from '../render3d';
import type { TelemetryState } from '../types';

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
  const [showRays, setShowRays] = useState(true);
  const [showTrails, setShowTrails] = useState(true);
  const [coordText, setCoordText] = useState('未连接');

  const [floorCountdown, setFloorCountdown] = useState(0);

  const [posSmooth, setPosSmooth] = useState(0);
  const [rotSmooth, setRotSmooth] = useState(0);
  const [draggingSlider, setDraggingSlider] = useState(false);
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({});
  const optimisticTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    if (!draggingSlider) return;
    const stop = () => setDraggingSlider(false);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
    };
  }, [draggingSlider]);

  useEffect(() => {
    const s = liveState?.settings;
    if (!s || draggingSlider) return;
    if (typeof s.positionSmoothingMs === 'number') setPosSmooth(Math.round(s.positionSmoothingMs));
    if (typeof s.rotationSmoothingMs === 'number') setRotSmooth(Math.round(s.rotationSmoothingMs));
  }, [liveState?.settings, draggingSlider]);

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
    showRays,
    showTrails,
    baseNames,
  });
  stateRef.current = {
    isDark,
    accentRgb,
    telemetryConnected,
    liveState,
    liveStateRef,
    showCones,
    showRays,
    showTrails,
    baseNames,
  };
  const requestDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;

    let raf = 0;
    let disposed = false;
    let lastLabel = '';
    let lastCoordUpdateAt = 0;
    let coordTrailingTimer: number | null = null;

    const commitCoordLabel = (lbl: string, nowMs: number) => {
      if (lbl === lastLabel) return;
      const immediate = lbl === '未连接' || lastLabel === '未连接' || lastLabel === '';
      if (immediate || nowMs - lastCoordUpdateAt >= 250) {
        if (coordTrailingTimer !== null) {
          window.clearTimeout(coordTrailingTimer);
          coordTrailingTimer = null;
        }
        lastLabel = lbl;
        lastCoordUpdateAt = nowMs;
        setCoordText(lbl);
      } else {
        const pending = lbl;
        if (coordTrailingTimer !== null) window.clearTimeout(coordTrailingTimer);
        coordTrailingTimer = window.setTimeout(() => {
          coordTrailingTimer = null;
          if (!disposed && pending !== lastLabel) {
            lastLabel = pending;
            lastCoordUpdateAt = performance.now();
            setCoordText(pending);
          }
        }, 250 - (nowMs - lastCoordUpdateAt));
      }
    };

    let renderer: HolographicRoomRenderer | null = null;

    const drawOnce = (nowMs: number) => {
      raf = 0;
      if (disposed || document.hidden || !renderer) return;
      const cur = stateRef.current;
      const latest = cur.liveStateRef ? cur.liveStateRef.current : cur.liveState;
      const lbl = renderer.draw(nowMs * 0.001, cur.telemetryConnected ? latest : null, {
        showCones: cur.showCones,
        showRays: cur.showRays,
        showTrails: cur.showTrails,
        isDark: cur.isDark,
        accentRgb: cur.accentRgb,
        baseNames: cur.baseNames,
      });
      commitCoordLabel(lbl, nowMs);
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
      if (coordTrailingTimer !== null) {
        window.clearTimeout(coordTrailingTimer);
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
    showRays,
    showTrails,
    baseNames,
  ]);

  useEffect(() => {
    if (floorCountdown <= 0) return;
    const id = window.setTimeout(async () => {
      if (floorCountdown === 1) {
        setFloorCountdown(0);
        try {
          await sendTelemetryCmd({ cmd: 'calibrate', action: 'floorControllers' });
          toast('已发送地板高度校准指令');
        } catch (e) {
          toast(String(e), true);
        }
      } else {
        setFloorCountdown((c) => c - 1);
      }
    }, 1000);
    return () => window.clearTimeout(id);
  }, [floorCountdown, toast]);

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
      await sendTelemetryCmd({ cmd: 'set', key, value });
      if (key === 'useSteamVRRooms') {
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
  const mixedLightOn = boolVal('mixedLight', false);
  const calObj = settings.calibration as { available?: boolean } | undefined;
  const calAvailable = Boolean(calObj?.available);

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
              {coordText && coordText !== '未连接' && (
                <HBadge tone="zinc" className="font-mono text-[11px] tabular-nums">
                  {coordText}
                </HBadge>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="glass-well flex items-center gap-1 rounded-lg p-0.5">
                {[
                  { label: '光域', on: showCones, toggle: () => setShowCones((v) => !v) },
                  { label: '光路', on: showRays, toggle: () => setShowRays((v) => !v) },
                  { label: '轨迹', on: showTrails, toggle: () => setShowTrails((v) => !v) },
                ].map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={chip.toggle}
                    className={`cursor-pointer rounded-md border px-2.5 py-1 text-xs font-semibold transition-all duration-150 ${
                      chip.on
                        ? 'xjb-chip-active'
                        : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              <HButton
                variant={floorCountdown > 0 ? 'amber' : 'primary'}
                size="sm"
                disabled={!telemetryConnected}
                title={
                  calAvailable
                    ? '将手柄放在地板上，5 秒后校准房间地面高度'
                    : 'SteamVR 环境下由 SteamVR 房间设置接管地面高度'
                }
                onClick={() => {
                  if (!calAvailable) {
                    toast('SteamVR 环境请使用 SteamVR 自带的「房间设置」校准地板');
                    return;
                  }
                  setFloorCountdown((c) => (c > 0 ? 0 : 5));
                }}
              >
                {floorCountdown > 0 ? `放置手柄 ${floorCountdown}s` : '校准地板 (5s)'}
              </HButton>

              <HButton
                variant="secondary"
                size="sm"
                disabled={!telemetryConnected}
                onClick={async () => {
                  try {
                    await sendTelemetryCmd({ cmd: 'resetRoom' });
                    toast('已重置房间几何');
                  } catch (e) {
                    toast(String(e), true);
                  }
                }}
              >
                <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
                重置房间
              </HButton>

              <HButton
                variant={isRecording ? 'danger' : 'secondary'}
                size="sm"
                disabled={!telemetryConnected}
                onClick={async () => {
                  try {
                    const next = !isRecording;
                    await sendTelemetryCmd({ cmd: 'record', on: next });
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
                    await sendTelemetryCmd({ cmd: 'saveRecent' });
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

        {/* Right: Driver Tracking Parameters (Terminal Line-Gutter Craft, Exact Existing Copy) */}
        <HCard className="col-span-4 flex flex-col overflow-hidden">
          <div className="glass-panel-header flex shrink-0 items-center justify-between px-4 py-2.5">
            <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
              驱动定位参数
            </span>
          </div>

          <div className="flex flex-1 flex-col gap-3 overflow-y-auto py-4 pr-4 pl-1.5">
            <div
              className="space-y-3"
              onPointerDown={() => setDraggingSlider(true)}
              onPointerUp={() => setDraggingSlider(false)}
            >
              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  01
                </span>
                <HSlider
                  label="位置平滑"
                  value={posSmooth}
                  min={0}
                  max={150}
                  step={5}
                  unit=" ms"
                  disabled={!telemetryConnected}
                  onChange={setPosSmooth}
                  onCommit={(v) => void applySetting('positionSmoothingMs', v)}
                />
              </div>

              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  02
                </span>
                <HSlider
                  label="旋转平滑"
                  value={rotSmooth}
                  min={0}
                  max={150}
                  step={5}
                  unit=" ms"
                  disabled={!telemetryConnected}
                  onChange={setRotSmooth}
                  onCommit={(v) => void applySetting('rotationSmoothingMs', v)}
                />
              </div>
            </div>

            <div className="ml-9 h-px bg-zinc-900/[0.08] dark:bg-white/[0.08]" />

            <div className="space-y-2">
              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  03
                </span>
                <HSwitchRow
                  label="加速度预测"
                  checked={boolVal('predictWithAcceleration', false)}
                  disabled={!telemetryConnected}
                  onChange={(v) => void applySetting('predictWithAcceleration', v)}
                />
              </div>

              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  04
                </span>
                <HSwitchRow
                  label="使用 SteamVR 房间标定"
                  checked={boolVal('useSteamVRRooms', true)}
                  disabled={!telemetryConnected || !isSteamvrHost}
                  onChange={(v) => void applySetting('useSteamVRRooms', v)}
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
                  05
                </span>
                <HSwitchRow
                  label="1.0 + 2.0 混光追踪"
                  badge={<HBetaBadge />}
                  accent
                  checked={mixedLightOn}
                  disabled={!telemetryConnected}
                  onChange={(v) => void applySetting('mixedLight', v)}
                />
              </div>

              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-start gap-2">
                <span
                  aria-hidden="true"
                  className="pt-3 text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  06
                </span>
                <div
                  className={`glass-well space-y-1.5 rounded-xl p-3 transition-opacity ${
                    !telemetryConnected || !mixedLightOn ? 'opacity-45' : ''
                  }`}
                >
                  <HSwitchRow
                    label={
                      <span className="inline-flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">├</span>
                        <span>手柄混光解算</span>
                      </span>
                    }
                    checked={boolVal('mixedLightControllers', true)}
                    disabled={!telemetryConnected || !mixedLightOn}
                    onChange={(v) => void applySetting('mixedLightControllers', v)}
                  />
                  <HSwitchRow
                    label={
                      <span className="inline-flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">├</span>
                        <span>追踪器混光解算</span>
                      </span>
                    }
                    checked={boolVal('mixedLightTrackers', true)}
                    disabled={!telemetryConnected || !mixedLightOn}
                    onChange={(v) => void applySetting('mixedLightTrackers', v)}
                  />
                  <HSwitchRow
                    label={
                      <span className="inline-flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">├</span>
                        <span>混光侦察 (Scout)</span>
                      </span>
                    }
                    checked={boolVal('mixedLightScout', true)}
                    disabled={!telemetryConnected || !mixedLightOn}
                    onChange={(v) => void applySetting('mixedLightScout', v)}
                  />
                  <HSwitchRow
                    label={
                      <span className="inline-flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">├</span>
                        <span>转子相位参考</span>
                      </span>
                    }
                    checked={boolVal('mixedLightRotorReference', true)}
                    disabled={!telemetryConnected || !mixedLightOn}
                    onChange={(v) => void applySetting('mixedLightRotorReference', v)}
                  />
                  <HSwitchRow
                    label={
                      <span className="inline-flex items-center gap-2">
                        <span className="font-mono text-xs text-zinc-400 dark:text-zinc-500">└</span>
                        <span>优先采信 2.0 基站</span>
                      </span>
                    }
                    checked={boolVal('mixedLightPreferLh2', false)}
                    disabled={!telemetryConnected || !mixedLightOn}
                    onChange={(v) => void applySetting('mixedLightPreferLh2', v)}
                  />
                </div>
              </div>
            </div>
          </div>
        </HCard>
      </div>
    </div>
  );
}
