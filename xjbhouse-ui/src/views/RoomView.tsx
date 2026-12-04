import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  CpuChipIcon,
  CubeTransparentIcon,
  SignalIcon,
  StopIcon,
  VideoCameraIcon,
  ViewfinderCircleIcon,
} from '@heroicons/react/20/solid';
import { sendTelemetryCmd } from '../backend';
import { HBadge, HBetaBadge, HButton, HCard, HSlider, HSwitchRow } from '../components/ui';
import { HolographicRoomRenderer } from '../render3d';
import type { TelemetryState } from '../types';

export function RoomView({
  isDark,
  telemetryConnected,
  liveState,
  liveStateRef,
  subscribeTelemetry,
  toast,
  steamvrRunning = false,
}: {
  isDark: boolean;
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

  const stateRef = useRef({
    isDark,
    telemetryConnected,
    liveState,
    liveStateRef,
    showCones,
    showRays,
    showTrails,
  });
  stateRef.current = {
    isDark,
    telemetryConnected,
    liveState,
    liveStateRef,
    showCones,
    showRays,
    showTrails,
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

  // Trigger single-frame redraw when theme, toggle chips, or fallback React state changes
  useEffect(() => {
    requestDrawRef.current?.();
  }, [isDark, telemetryConnected, liveState, showCones, showRays, showTrails]);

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

  const seenBases = liveState ? liveState.bases.filter((b) => b.seen).length : 0;
  const totalBases = liveState ? liveState.bases.length : 0;
  const onlineDevs = liveState ? liveState.devices.filter((d) => d.connected).length : 0;
  const sigmaMm = liveState ? (liveState.room.settleSigma * 1000).toFixed(1) : '--';

  const isSteamvrLive = steamvrRunning || telemetryConnected;
  const kpis = [
    {
      label: 'SteamVR 状态',
      value: isSteamvrLive ? '运行中' : '未启动',
      badge: telemetryConnected ? '定位在线' : steamvrRunning ? '等待驱动' : '未连接',
      badgeTone: telemetryConnected
        ? ('emerald' as const)
        : steamvrRunning
          ? ('amber' as const)
          : ('zinc' as const),
      badgeDot: telemetryConnected,
      icon: SignalIcon,
      accent: telemetryConnected
        ? 'text-emerald-600/90 dark:text-emerald-400/90'
        : steamvrRunning
          ? 'text-amber-600/90 dark:text-amber-300/90'
          : 'text-zinc-400 dark:text-zinc-500',
    },
    {
      label: '房间几何收敛',
      value: telemetryConnected && liveState ? `${sigmaMm} mm` : '--',
      badge: telemetryConnected && liveState ? (liveState.room.settled ? '已收敛' : '收敛中') : null,
      badgeTone: liveState?.room.settled ? ('emerald' as const) : ('amber' as const),
      badgeDot: false,
      icon: CubeTransparentIcon,
      accent: 'text-zinc-600 dark:text-zinc-300',
    },
    {
      label: '在线基站',
      value: `${seenBases} / ${totalBases}`,
      badge: null,
      badgeTone: 'zinc' as const,
      badgeDot: false,
      icon: ViewfinderCircleIcon,
      accent: 'text-zinc-600 dark:text-zinc-300',
    },
    {
      label: '追踪设备',
      value: `${onlineDevs}`,
      badge: null,
      badgeTone: 'zinc' as const,
      badgeDot: false,
      icon: CpuChipIcon,
      accent: 'text-zinc-600 dark:text-zinc-300',
    },
  ];

  return (
    <div className="flex h-full flex-col gap-3.5">
      {/* Sleek Monochrome Frosted KPI Strip (sits directly over Top Pixel Aurora!) */}
      <div className="grid shrink-0 grid-cols-4 gap-3.5">
        {kpis.map((k) => {
          const Icon = k.icon;
          return (
            <HCard key={k.label} className="flex items-center gap-3.5 p-3.5">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-zinc-900/[0.06] ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.07] dark:ring-white/10">
                <Icon className={`size-5 ${k.accent}`} />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{k.label}</div>
                <div className="mt-0.5 flex items-center gap-2">
                  <span className="truncate font-mono text-base font-bold tabular-nums text-zinc-900 dark:text-white">
                    {k.value}
                  </span>
                  {k.badge && (
                    <HBadge tone={k.badgeTone} dot={k.badgeDot}>
                      {k.badge}
                    </HBadge>
                  )}
                </div>
              </div>
            </HCard>
          );
        })}
      </div>

      {/* Main Split */}
      <div className="grid min-h-0 flex-1 grid-cols-12 gap-3.5">
        <HCard className="col-span-8 flex min-h-[360px] flex-col p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
            <div className="flex items-center gap-2.5">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">三维房间视口</span>
              <HBadge tone="zinc">{coordText}</HBadge>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center gap-1 rounded-xl bg-zinc-900/[0.06] p-1 dark:bg-white/[0.06]">
                {[
                  { label: '光域', on: showCones, toggle: () => setShowCones((v) => !v) },
                  { label: '光路', on: showRays, toggle: () => setShowRays((v) => !v) },
                  { label: '轨迹', on: showTrails, toggle: () => setShowTrails((v) => !v) },
                ].map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={chip.toggle}
                    className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors duration-150 ${
                      chip.on
                        ? 'bg-zinc-900 text-white shadow-xs dark:bg-zinc-100 dark:text-zinc-950'
                        : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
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
                {isRecording ? <StopIcon className="size-3.5" /> : <VideoCameraIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />}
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

          <div className="glass-well relative min-h-0 flex-1 overflow-hidden rounded-2xl">
            <canvas ref={canvasRef} className="h-full w-full" />
          </div>
        </HCard>

        {/* Right: Driver Tracking Parameters */}
        <HCard className="col-span-4 flex flex-col gap-4 overflow-y-auto p-5">
          <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-3 dark:border-white/10">
            <span className="text-sm font-bold text-zinc-900 dark:text-white">驱动定位参数</span>
          </div>

          <div
            className="space-y-4"
            onPointerDown={() => setDraggingSlider(true)}
            onPointerUp={() => setDraggingSlider(false)}
          >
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

          <div className="space-y-2 border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
            <HSwitchRow
              label="加速度预测"
              checked={boolVal('predictWithAcceleration', false)}
              disabled={!telemetryConnected}
              onChange={(v) => void applySetting('predictWithAcceleration', v)}
            />
            <HSwitchRow
              label="使用 SteamVR 房间标定"
              checked={boolVal('useSteamVRRooms', true)}
              disabled={!telemetryConnected || !isSteamvrHost}
              onChange={(v) => void applySetting('useSteamVRRooms', v)}
            />
          </div>

          <div className="space-y-2.5 border-t border-zinc-900/[0.08] pt-3 dark:border-white/10">
            <HSwitchRow
              label="1.0 + 2.0 混光追踪"
              badge={<HBetaBadge />}
              accent
              checked={mixedLightOn}
              disabled={!telemetryConnected}
              onChange={(v) => void applySetting('mixedLight', v)}
            />
            <div
              className={`glass-well space-y-1.5 rounded-xl p-3.5 transition-opacity ${
                !telemetryConnected || !mixedLightOn ? 'opacity-50' : ''
              }`}
            >
              <HSwitchRow
                label="手柄混光解算"
                checked={boolVal('mixedLightControllers', true)}
                disabled={!telemetryConnected || !mixedLightOn}
                onChange={(v) => void applySetting('mixedLightControllers', v)}
              />
              <HSwitchRow
                label="追踪器混光解算"
                checked={boolVal('mixedLightTrackers', true)}
                disabled={!telemetryConnected || !mixedLightOn}
                onChange={(v) => void applySetting('mixedLightTrackers', v)}
              />
              <HSwitchRow
                label="混光侦察 (Scout)"
                checked={boolVal('mixedLightScout', true)}
                disabled={!telemetryConnected || !mixedLightOn}
                onChange={(v) => void applySetting('mixedLightScout', v)}
              />
              <HSwitchRow
                label="转子相位参考"
                checked={boolVal('mixedLightRotorReference', true)}
                disabled={!telemetryConnected || !mixedLightOn}
                onChange={(v) => void applySetting('mixedLightRotorReference', v)}
              />
              <HSwitchRow
                label="优先采信 2.0 基站"
                checked={boolVal('mixedLightPreferLh2', false)}
                disabled={!telemetryConnected || !mixedLightOn}
                onChange={(v) => void applySetting('mixedLightPreferLh2', v)}
              />
            </div>
          </div>
        </HCard>
      </div>
    </div>
  );
}
