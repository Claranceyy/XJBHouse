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

  const [smoothingMode, setSmoothingMode] = useState<number>(0);
  const [optimisticMode, setOptimisticMode] = useState<number | null>(null);
  const optimisticModeTimerRef = useRef<number | null>(null);

  const [posSmooth, setPosSmooth] = useState(60);
  const [rotSmooth, setRotSmooth] = useState(60);
  const [fastPosSmooth, setFastPosSmooth] = useState(35);
  const [fastRotSmooth, setFastRotSmooth] = useState(35);
  const [fastRecovery, setFastRecovery] = useState(45);
  const [antiPosSmooth, setAntiPosSmooth] = useState(35);
  const [antiRotSmooth, setAntiRotSmooth] = useState(35);
  const [antiRecovery, setAntiRecovery] = useState(45);
  const [antiStrength, setAntiStrength] = useState(60);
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
    if (typeof s.smoothingMode === 'number') {
      const m = Math.max(0, Math.min(3, Math.round(s.smoothingMode)));
      setSmoothingMode(m);
      setOptimisticMode((prev) => (prev === m ? null : prev));
    }
    if (typeof s.positionSmoothingMs === 'number') setPosSmooth(Math.round(s.positionSmoothingMs));
    if (typeof s.rotationSmoothingMs === 'number') setRotSmooth(Math.round(s.rotationSmoothingMs));
    if (typeof s.fastPosSmoothingMs === 'number') setFastPosSmooth(Math.round(s.fastPosSmoothingMs));
    if (typeof s.fastRotSmoothingMs === 'number') setFastRotSmooth(Math.round(s.fastRotSmoothingMs));
    if (typeof s.fastRecoveryMs === 'number') setFastRecovery(Math.round(s.fastRecoveryMs));
    if (typeof s.antiOvershootPosSmoothingMs === 'number') {
      setAntiPosSmooth(Math.round(s.antiOvershootPosSmoothingMs));
    }
    if (typeof s.antiOvershootRotSmoothingMs === 'number') {
      setAntiRotSmooth(Math.round(s.antiOvershootRotSmoothingMs));
    }
    if (typeof s.antiOvershootRecoveryMs === 'number') {
      setAntiRecovery(Math.round(s.antiOvershootRecoveryMs));
    }
    if (typeof s.antiOvershootStrength === 'number') {
      setAntiStrength(Math.round(s.antiOvershootStrength));
    }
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
      if (optimisticModeTimerRef.current !== null) {
        window.clearTimeout(optimisticModeTimerRef.current);
      }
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
          await sendTelemetryCmd({ cmd: 'calibrate', action: 'floorControllers' }, true);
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
      await sendTelemetryCmd({ cmd: 'set', key, value }, true);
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
  const stockFilterOn = boolVal('stockFilter', false);
  const calObj = settings.calibration as { available?: boolean } | undefined;
  const calAvailable = Boolean(calObj?.available);
  const driverSupportsModes = !telemetryConnected || typeof settings.smoothingMode === 'number';
  const driverSupportsStockFilter = !telemetryConnected || typeof settings.stockFilter === 'boolean';
  const activeMode = optimisticMode ?? smoothingMode;
  const switchBaseNum =
    activeMode === 0 ? 3 : activeMode === 1 ? 4 : activeMode === 2 ? 5 : 2;
  const fmtGutter = (n: number) => String(n).padStart(2, '0');

  const selectSmoothingMode = async (mode: number) => {
    setSmoothingMode(mode);
    if (!telemetryConnected) {
      toast('SteamVR 定位驱动未连接', true);
      return;
    }
    if (!driverSupportsModes) {
      toast('当前运行的驱动版本尚未包含新平滑模式，请更新驱动后生效', true);
      return;
    }
    setOptimisticMode(mode);
    if (optimisticModeTimerRef.current !== null) {
      window.clearTimeout(optimisticModeTimerRef.current);
    }
    optimisticModeTimerRef.current = window.setTimeout(() => {
      setOptimisticMode(null);
      optimisticModeTimerRef.current = null;
    }, 1500);
    try {
      await sendTelemetryCmd({ cmd: 'set', key: 'smoothingMode', value: mode });
    } catch (e) {
      setOptimisticMode(null);
      toast(`切换平滑模式失败: ${String(e)}`, true);
    }
  };

  const commitModeSlider = (key: string, value: number) => {
    if (activeMode !== 0 && !driverSupportsModes) {
      toast('当前运行的驱动版本尚未包含新平滑模式，请更新驱动后生效', true);
      return;
    }
    void applySetting(key, value);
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
                    await sendTelemetryCmd({ cmd: 'resetRoom' }, true);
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

        {/* Right: Driver Tracking Parameters (Terminal Line-Gutter Craft, Exact Existing Copy) */}
        <HCard className="col-span-4 flex flex-col overflow-hidden">
          <div className="glass-panel-header flex shrink-0 items-center justify-between px-4 py-2.5">
            <span className="text-[13.5px] font-bold text-zinc-900 dark:text-white">
              驱动定位参数
            </span>
          </div>

          <div className="flex flex-1 flex-col gap-3 overflow-y-auto py-3.5 pr-4 pl-1.5">
            {/* 四模式热切换标签栏（经典 / 快回 BETA / 抑过冲 BETA / 关闭） */}
            <div className="pl-2">
              <div
                role="tablist"
                aria-label="输出平滑与抑过冲模式"
                className={`glass-well grid grid-cols-4 gap-1 rounded-xl p-1 transition-opacity ${
                  stockFilterOn ? 'pointer-events-none opacity-45' : ''
                }`}
              >
                {[
                  { id: 0, label: '经典', beta: false, title: '原版指数平滑算法（默认对照基准）' },
                  { id: 1, label: '快回', beta: true, title: 'Beta：解耦静止微抖与有限时间快速归位，消除慢飘长尾' },
                  { id: 2, label: '抑过冲', beta: true, title: 'Beta：非 HMD 去程削波限幅 + Coasting IMU 刹车 + 快速归位' },
                  { id: 3, label: '关闭', beta: false, title: '关闭输出平滑、遮挡滑行与静止锁定，完全原始输出' },
                ].map((tab) => {
                  const selected = activeMode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      title={tab.title}
                      onClick={() => void selectSmoothingMode(tab.id)}
                      className={`flex min-w-0 cursor-pointer items-center justify-center gap-0.5 rounded-lg border px-1 py-1.5 text-[11.5px] leading-none font-semibold whitespace-nowrap transition-all duration-150 ${
                        selected
                          ? 'xjb-chip-active'
                          : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                      }`}
                    >
                      <span className="truncate">{tab.label}</span>
                      {tab.beta && (
                        <span className="shrink-0 rounded bg-amber-500/15 px-1 py-[1.5px] font-mono text-[8px] leading-none font-bold tracking-tight uppercase text-amber-800 ring-1 ring-inset ring-amber-600/25 dark:bg-amber-400/16 dark:text-amber-300 dark:ring-amber-300/25">
                          BETA
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              {stockFilterOn && (
                <div className="mt-2 rounded-lg bg-sky-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-sky-800 ring-1 ring-inset ring-sky-600/20 dark:bg-sky-400/10 dark:text-sky-200 dark:ring-sky-300/20">
                  原版滤波已开启：已旁路 EKF 非原版补丁、输出平滑与冲击加速度外推，保留 2.0 收光等待。
                </div>
              )}
              {telemetryConnected && !driverSupportsModes && activeMode !== 0 && !stockFilterOn && (
                <div className="mt-2 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-800 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-400/10 dark:text-amber-200 dark:ring-amber-300/20">
                  当前运行的驱动尚未更新，安装新驱动后即可热切换生效。
                </div>
              )}
            </div>

            <div
              className={`space-y-3 transition-opacity ${
                stockFilterOn ? 'pointer-events-none opacity-45' : ''
              }`}
              onPointerDown={() => setDraggingSlider(true)}
              onPointerUp={() => setDraggingSlider(false)}
            >
              {activeMode === 0 && (
                <>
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
                      onCommit={(v) => commitModeSlider('positionSmoothingMs', v)}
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
                      onCommit={(v) => commitModeSlider('rotationSmoothingMs', v)}
                    />
                  </div>
                </>
              )}

              {activeMode === 1 && (
                <>
                  <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                    >
                      01
                    </span>
                    <HSlider
                      label="位置微抖"
                      value={fastPosSmooth}
                      min={0}
                      max={100}
                      step={5}
                      unit=" ms"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setFastPosSmooth}
                      onCommit={(v) => commitModeSlider('fastPosSmoothingMs', v)}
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
                      label="旋转微抖"
                      value={fastRotSmooth}
                      min={0}
                      max={100}
                      step={5}
                      unit=" ms"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setFastRotSmooth}
                      onCommit={(v) => commitModeSlider('fastRotSmoothingMs', v)}
                    />
                  </div>

                  <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                    >
                      03
                    </span>
                    <HSlider
                      label="归位收口"
                      value={fastRecovery}
                      min={0}
                      max={100}
                      step={5}
                      unit=" ms"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setFastRecovery}
                      onCommit={(v) => commitModeSlider('fastRecoveryMs', v)}
                    />
                  </div>

                  <p className="pl-9 text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">
                    静止微抖与纠偏解耦，大偏差在设定时长内确定性归零（0 ms 单帧直达）。
                  </p>
                </>
              )}

              {activeMode === 2 && (
                <>
                  <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                    >
                      01
                    </span>
                    <HSlider
                      label="位置微抖"
                      value={antiPosSmooth}
                      min={0}
                      max={100}
                      step={5}
                      unit=" ms"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setAntiPosSmooth}
                      onCommit={(v) => commitModeSlider('antiOvershootPosSmoothingMs', v)}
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
                      label="旋转微抖"
                      value={antiRotSmooth}
                      min={0}
                      max={100}
                      step={5}
                      unit=" ms"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setAntiRotSmooth}
                      onCommit={(v) => commitModeSlider('antiOvershootRotSmoothingMs', v)}
                    />
                  </div>

                  <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                    >
                      03
                    </span>
                    <HSlider
                      label="归位收口"
                      value={antiRecovery}
                      min={0}
                      max={100}
                      step={5}
                      unit=" ms"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setAntiRecovery}
                      onCommit={(v) => commitModeSlider('antiOvershootRecoveryMs', v)}
                    />
                  </div>

                  <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                    >
                      04
                    </span>
                    <HSlider
                      label="抑制强度"
                      value={antiStrength}
                      min={0}
                      max={100}
                      step={5}
                      unit="%"
                      disabled={!telemetryConnected || !driverSupportsModes}
                      onChange={setAntiStrength}
                      onCommit={(v) => commitModeSlider('antiOvershootStrength', v)}
                    />
                  </div>

                  <p className="pl-9 text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">
                    仅对追踪器/手柄启用去程削波限幅与遮挡 IMU 刹车，头显不限幅防眩晕。
                  </p>
                </>
              )}

              {activeMode === 3 && (
                <div className="grid grid-cols-[28px_minmax(0,1fr)] items-start gap-2">
                  <span
                    aria-hidden="true"
                    className="pt-2.5 text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                  >
                    01
                  </span>
                  <div className="glass-well rounded-xl px-3 py-2.5 text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                    <div className="font-semibold text-zinc-800 dark:text-zinc-100">
                      原始输出模式（无平滑处理）
                    </div>
                    <div className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                      已关闭输出平滑、遮挡惯性滑行与静止锁定，直接输出原始追踪位姿（零额外延迟）。
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="ml-9 h-px bg-zinc-900/[0.08] dark:bg-white/[0.08]" />

            <div className="space-y-2">
              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  {fmtGutter(switchBaseNum)}
                </span>
                <HSwitchRow
                  label="加速度预测"
                  badge={
                    <span
                      title="仅适用于高速弧线挥动场景；VRChat 不需要打开，开启后追踪器急停时更容易产生额外过冲"
                      className="inline-flex shrink-0 items-center rounded-md bg-zinc-900/[0.05] px-1.5 py-0.5 text-[10.5px] leading-none font-medium whitespace-nowrap text-zinc-500 ring-1 ring-inset ring-zinc-900/10 dark:bg-white/[0.06] dark:text-zinc-400 dark:ring-white/10"
                    >
                      VRC 不需要打开
                    </span>
                  }
                  checked={boolVal('predictWithAcceleration', false)}
                  disabled={!telemetryConnected || stockFilterOn}
                  onChange={(v) => void applySetting('predictWithAcceleration', v)}
                />
              </div>

              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  {fmtGutter(switchBaseNum + 1)}
                </span>
                <HSwitchRow
                  label="原版滤波模式"
                  badge={
                    <span
                      title="关闭非原版 EKF 剧烈运动/震动/削波补丁与输出平滑，保留 2.0 基站收光窗口；无需刷机、免重启热切换对比"
                      className="inline-flex shrink-0 items-center rounded-md bg-sky-500/12 px-1.5 py-0.5 text-[10.5px] leading-none font-medium whitespace-nowrap text-sky-800 ring-1 ring-inset ring-sky-600/20 dark:bg-sky-400/14 dark:text-sky-200 dark:ring-sky-300/25"
                    >
                      免重启 · 2.0 兼容
                    </span>
                  }
                  checked={stockFilterOn}
                  disabled={!telemetryConnected}
                  onChange={(v) => {
                    if (!driverSupportsStockFilter) {
                      toast('当前运行的驱动版本尚未包含「原版滤波模式」，请更新驱动后生效', true);
                      return;
                    }
                    void applySetting('stockFilter', v);
                  }}
                />
              </div>

              <div className="grid grid-cols-[28px_minmax(0,1fr)] items-center gap-2">
                <span
                  aria-hidden="true"
                  className="text-right font-mono text-[11px] tabular-nums text-zinc-400/80 select-none dark:text-zinc-600"
                >
                  {fmtGutter(switchBaseNum + 2)}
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
                  {fmtGutter(switchBaseNum + 3)}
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
                  {fmtGutter(switchBaseNum + 4)}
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
