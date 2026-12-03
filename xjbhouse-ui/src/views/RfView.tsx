import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowPathIcon,
  BoltIcon,
  PlayIcon,
  SparklesIcon,
  StopIcon,
  TrashIcon,
} from '@heroicons/react/20/solid';
import { callBridge } from '../backend';
import {
  HBadge,
  HButton,
  HCard,
  HInput,
  HSegmented,
  HSelect,
  HSlider,
  HSwitchRow,
} from '../components/ui';
import {
  EASE_SHIFT,
  MOTION_DURATIONS,
  getMotionDuration,
  measureRelativeBox,
  prefersReducedMotion,
} from '../lib/motion';
import { RfAndTopologyRenderer } from '../render_rf';
import type { BridgeDongle } from '../types';

function popcount16(mask: number): number {
  let m = mask & 0xffff;
  let c = 0;
  while (m) {
    c += m & 1;
    m >>>= 1;
  }
  return c;
}

function fmtFwHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

function fmtUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

function gradeLabelCn(grade: number): string {
  switch (grade) {
    case 0:
      return '纯净';
    case 1:
      return '良好';
    case 2:
      return '繁忙';
    default:
      return '拥堵';
  }
}

export function RfView({
  isDark,
  dongles,
  selectedSerial,
  onSelectSerial,
  refreshDongles,
  rfRenderer,
  toast,
}: {
  isDark: boolean;
  dongles: BridgeDongle[];
  selectedSerial: string;
  onSelectSerial: (ser: string) => void;
  refreshDongles: () => Promise<void>;
  rfRenderer: RfAndTopologyRenderer;
  toast: (msg: string, err?: boolean) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const hoverFrameRef = useRef<HTMLDivElement | null>(null);
  const hopBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hoverAnimRef = useRef<Animation | null>(null);
  const hoverVisibleRef = useRef(false);
  const hoveredHopRef = useRef<number | null>(null);

  const dongle = dongles.find((d) => d.serial === selectedSerial) ?? dongles[0] ?? null;
  const dongleSerial = dongle?.serial ?? '';

  const [hoveredHop, setHoveredHop] = useState<number | null>(null);
  hoveredHopRef.current = hoveredHop;
  const [badPct, setBadPct] = useState(8);
  const [everywherePct, setEverywherePct] = useState(20);
  const [minOn, setMinOn] = useState(0);
  const [lowerQuartile, setLowerQuartile] = useState(false);
  const [lockManual, setLockManual] = useState(false);
  const [syncedKey, setSyncedKey] = useState('');

  useEffect(() => {
    if (!dongle || !dongle.open) return;
    const key = `${dongle.serial}:${dongle.firmware}:${dongle.haveHopTuning ? 1 : 0}`;
    if (key !== syncedKey) {
      setSyncedKey(key);
      setBadPct(dongle.hopTuning.badPct);
      setEverywherePct(dongle.hopTuning.everywherePct);
      setMinOn(dongle.hopTuning.minOn);
      setLowerQuartile(dongle.hopTuning.lowerQuartile);
      setLockManual(dongle.hopTuning.lockManual);
    }
  }, [dongle, syncedKey]);

  const drawRef = useRef({ dongle, isDark, hoveredHop });
  drawRef.current = { dongle, isDark, hoveredHop };

  useEffect(() => {
    let raf = 0;
    const draw = () => {
      if (canvasRef.current) {
        rfRenderer.drawSpectrumWaterfall(
          canvasRef.current,
          drawRef.current.dongle,
          drawRef.current.isDark,
          drawRef.current.hoveredHop,
        );
      }
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [rfRenderer]);

  // Item #9: Sliding single-frame hover highlight over the 16-channel dock (pure transform/opacity)
  useLayoutEffect(() => {
    const dock = dockRef.current;
    const frame = hoverFrameRef.current;
    if (!dock || !frame || !dongleSerial) {
      if (hoverAnimRef.current) {
        hoverAnimRef.current.cancel();
        hoverAnimRef.current = null;
      }
      hoverVisibleRef.current = false;
      return;
    }

    if (hoveredHop === null) {
      const dockRect = dock.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      const curX = frameRect.left - dockRect.left + dock.scrollLeft;
      const curOpacity = Number.parseFloat(window.getComputedStyle(frame).opacity) || 0;

      if (hoverAnimRef.current) {
        hoverAnimRef.current.cancel();
        hoverAnimRef.current = null;
      }

      if (!hoverVisibleRef.current || curOpacity <= 0.02) {
        frame.style.opacity = '0';
        hoverVisibleRef.current = false;
        return;
      }

      frame.style.transform = `translate3d(${curX}px, 0, 0)`;
      frame.style.opacity = '0';
      hoverVisibleRef.current = false;

      const anim = frame.animate([{ opacity: curOpacity }, { opacity: 0 }], {
        duration: getMotionDuration(120, 90),
        easing: 'ease-out',
      });
      hoverAnimRef.current = anim;
      anim.onfinish = () => {
        if (hoverAnimRef.current === anim) {
          hoverAnimRef.current = null;
        }
      };
      return;
    }

    const btn = hopBtnRefs.current[hoveredHop];
    if (!btn) return;
    const dest = measureRelativeBox(dock, btn);
    if (dest.w <= 0) return;

    const reduced = prefersReducedMotion();

    // Instant position snap on first enter or prefers-reduced-motion (zero horizontal travel)
    if (!hoverVisibleRef.current || reduced) {
      const curOpacity = Number.parseFloat(window.getComputedStyle(frame).opacity) || 0;
      if (hoverAnimRef.current) {
        hoverAnimRef.current.cancel();
        hoverAnimRef.current = null;
      }
      const wasVisible = hoverVisibleRef.current;
      frame.style.width = `${dest.w}px`;
      frame.style.transform = `translate3d(${dest.x}px, 0, 0)`;
      frame.style.opacity = '1';
      hoverVisibleRef.current = true;

      const startOpacity = wasVisible && reduced ? 0.55 : curOpacity;
      if (startOpacity < 0.99) {
        const anim = frame.animate([{ opacity: startOpacity }, { opacity: 1 }], {
          duration: getMotionDuration(110, 80),
          easing: 'ease-out',
        });
        hoverAnimRef.current = anim;
        anim.onfinish = () => {
          if (hoverAnimRef.current === anim) {
            hoverAnimRef.current = null;
          }
        };
      }
      return;
    }

    // Already visible: take over seamlessly from current live visual X before canceling in-flight animation
    const dockRect = dock.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    const fromX = frameRect.left - dockRect.left + dock.scrollLeft;

    if (hoverAnimRef.current) {
      hoverAnimRef.current.cancel();
      hoverAnimRef.current = null;
    }

    frame.style.width = `${dest.w}px`;
    frame.style.transform = `translate3d(${dest.x}px, 0, 0)`;
    frame.style.opacity = '1';

    if (Math.abs(dest.x - fromX) < 0.5) return;

    const ms = getMotionDuration(
      MOTION_DURATIONS.highlight.desktop,
      MOTION_DURATIONS.highlight.keyboard,
    );
    const anim = frame.animate(
      [
        { transform: `translate3d(${fromX}px, 0, 0)` },
        { transform: `translate3d(${dest.x}px, 0, 0)` },
      ],
      {
        duration: ms,
        easing: EASE_SHIFT,
      },
    );
    hoverAnimRef.current = anim;
    anim.onfinish = () => {
      if (hoverAnimRef.current === anim) {
        hoverAnimRef.current = null;
      }
    };
  }, [hoveredHop, dongleSerial]);

  // Static resize exemption: snap hover highlight immediately on container or window resize
  useEffect(() => {
    const dock = dockRef.current;
    if (!dock || !dongleSerial) return;

    const snapHoverFrame = () => {
      const curDock = dockRef.current;
      const frame = hoverFrameRef.current;
      if (hoverAnimRef.current) {
        hoverAnimRef.current.cancel();
        hoverAnimRef.current = null;
      }
      if (!curDock || !frame) return;
      const idx = hoveredHopRef.current;
      if (idx === null) {
        frame.style.opacity = '0';
        hoverVisibleRef.current = false;
        return;
      }
      const btn = hopBtnRefs.current[idx];
      if (!btn) {
        frame.style.opacity = '0';
        hoverVisibleRef.current = false;
        return;
      }
      const box = measureRelativeBox(curDock, btn);
      if (box.w <= 0) {
        frame.style.opacity = '0';
        hoverVisibleRef.current = false;
        return;
      }
      frame.style.width = `${box.w}px`;
      frame.style.transform = `translate3d(${box.x}px, 0, 0)`;
      frame.style.opacity = '1';
      hoverVisibleRef.current = true;
    };

    const ro = new ResizeObserver(snapHoverFrame);
    ro.observe(dock);
    window.addEventListener('resize', snapHoverFrame);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', snapHoverFrame);
      if (hoverAnimRef.current) {
        hoverAnimRef.current.cancel();
        hoverAnimRef.current = null;
      }
    };
  }, [dongleSerial]);

  const selectOptions = dongles.map((d) => ({
    value: d.serial,
    label: `${d.boardName} · ${d.serial}`,
    sublabel: `FW ${fmtFwHex(d.firmware)} · ${d.role === 'repeater' ? '中继' : '主收'}`,
  }));

  const toggleHopBit = async (idx: number) => {
    if (!dongle) return;
    const nextMask = (dongle.homeMask ^ (1 << idx)) & 0xffff;
    if (popcount16(nextMask) < 5) {
      toast('至少需保留 5 个可用跳频信道', true);
      return;
    }
    try {
      await callBridge('dongles.set_home_mask', { serial: dongle.serial, mask: nextMask });
      await refreshDongles();
    } catch (e) {
      toast(String(e), true);
    }
  };

  const hopFromPointerEvent = (e: React.MouseEvent<HTMLCanvasElement>): number | null => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const x = e.clientX - rect.left;
    const idx = Math.floor((x / rect.width) * 16);
    return idx >= 0 && idx < 16 ? idx : null;
  };

  const hoveredInfo =
    dongle && hoveredHop !== null ? dongle.hopChannels[hoveredHop] ?? null : null;

  // Compute firmware RF sweep summary directly from dongle cmd 0x22 + cmd 0x27 telemetry
  const rfSummary = (() => {
    if (!dongle) return null;
    const grades = [0, 0, 0, 0];
    let hasRf = false;
    let avgSum = 0;
    let avgCnt = 0;
    let worstPeak = -120;
    for (const hc of dongle.hopChannels) {
      if (hc.rfValid) {
        hasRf = true;
        grades[Math.max(0, Math.min(3, hc.rfGrade))] += 1;
        avgSum += hc.rfAvgDbm;
        avgCnt += 1;
        if (hc.rfPeakDbm > worstPeak) worstPeak = hc.rfPeakDbm;
      }
    }
    const activeCount = popcount16(dongle.channelMask);
    const homeCount = popcount16(dongle.homeMask);
    const curFreqMHz =
      dongle.currentChannel && dongle.currentChannel > 0 ? 2400 + dongle.currentChannel : 0;
    const bankLabel = dongle.bank === 1 ? 'Bank A' : dongle.bank === 2 ? 'Bank B' : '单区';
    const validHops = dongle.hopChannels.filter((hc) => hc.rfValid);
    const sortedByNoise = [...validHops].sort(
      (a, b) => b.rfBusyPct - a.rfBusyPct || b.rfPeakDbm - a.rfPeakDbm,
    );
    const busiest = sortedByNoise.slice(0, 3);
    const cleanest = [...validHops]
      .sort((a, b) => a.rfBusyPct - b.rfBusyPct || a.rfAvgDbm - b.rfAvgDbm)
      .slice(0, 3);
    return {
      hasRf,
      grades,
      bandAvgDbm: avgCnt > 0 ? Math.round(avgSum / avgCnt) : null,
      bandPeakDbm: hasRf ? worstPeak : null,
      activeCount,
      homeCount,
      curFreqMHz,
      bankLabel,
      busiest,
      cleanest,
    };
  })();

  const [deepScanning, setDeepScanning] = useState(false);

  return (
    <div className="flex h-full flex-col gap-3.5">
      {/* Top Toolbar */}
      <HCard className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 p-3">
        <div className="flex items-center gap-2.5">
          <span className="text-xs font-bold text-zinc-700 dark:text-zinc-200">目标接收器</span>
          <HSelect
            value={dongle?.serial ?? ''}
            options={selectOptions}
            onChange={(v) => {
              setSyncedKey('');
              onSelectSerial(v);
            }}
            placeholder="未检测到 Doorman 接收器"
            className="w-80"
          />
          <HButton variant="secondary" size="sm" onClick={() => void refreshDongles()}>
            <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
            刷新
          </HButton>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <HButton
            variant="primary"
            size="sm"
            disabled={!dongle || deepScanning || Boolean(dongle.diag.active)}
            onClick={async () => {
              if (!dongle) return;
              try {
                toast('正在执行 2.4GHz 硬件快速扫频...');
                await callBridge('dongles.scan_rf', { serial: dongle.serial, passes: 2 });
                await refreshDongles();
                toast('频谱扫描完成');
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            <BoltIcon className="size-3.5" />
            2.4G 频谱扫描
          </HButton>

          <HButton
            variant="secondary"
            size="sm"
            disabled={!dongle || deepScanning || Boolean(dongle.diag.active)}
            onClick={async () => {
              if (!dongle) return;
              setDeepScanning(true);
              try {
                toast('正在执行 12 轮深度固件扫频（测量峰/均噪声与拥堵率）...');
                await callBridge('dongles.scan_rf', { serial: dongle.serial, passes: 12 });
                await refreshDongles();
                toast('12 轮深度固件扫频完成');
              } catch (e) {
                toast(String(e), true);
              } finally {
                setDeepScanning(false);
              }
            }}
          >
            {deepScanning ? '深度扫频中...' : '深度扫频 12x'}
          </HButton>

          <HButton
            variant="soft"
            size="sm"
            disabled={!dongle}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge('dongles.auto_clean_mask', { serial: dongle.serial });
                await refreshDongles();
                toast('已应用低噪跳频掩码');
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            <SparklesIcon className="size-3.5" />
            自动优选信道
          </HButton>

          <HButton
            variant="secondary"
            size="sm"
            disabled={!dongle}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge('dongles.set_home_mask', { serial: dongle.serial, mask: 0xffff });
                await refreshDongles();
                toast('已全开 16 信道');
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            全开 16 信道
          </HButton>

          <HButton
            variant={dongle?.diag.active ? 'amber' : 'secondary'}
            size="sm"
            disabled={!dongle}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge(dongle.diag.active ? 'dongles.diag_stop' : 'dongles.diag_start', {
                  serial: dongle.serial,
                  mode: 2,
                });
                await refreshDongles();
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            {dongle?.diag.active ? (
              <StopIcon className="size-3.5" />
            ) : (
              <PlayIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
            )}
            {dongle?.diag.active ? '停止诊断' : '连续诊断'}
          </HButton>

          <HButton
            variant="secondary"
            size="sm"
            disabled={!dongle}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge('dongles.diag_clear', { serial: dongle.serial });
                rfRenderer.clearWaterfall();
                await refreshDongles();
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            <TrashIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
            清空统计
          </HButton>

          <HButton
            variant="danger"
            size="sm"
            disabled={!dongle}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge('dongles.reset', { serial: dongle.serial });
                toast('已重启接收器');
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            重启接收器
          </HButton>
        </div>
      </HCard>

      {/* Main Split */}
      <div className="grid min-h-0 flex-1 grid-cols-12 gap-3.5">
        {/* LEFT: Unified Vertically-Aligned Spectrum + Waterfall + 16-Channel Control Dock */}
        <HCard className="col-span-8 flex min-h-0 flex-col p-4">
          <div className="mb-1.5 flex shrink-0 flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-bold text-zinc-900 dark:text-white">
              2402 – 2480 MHz 频谱 · 瀑布 · 16 信道联动
            </span>

            <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs tabular-nums">
              {dongle ? (
                <>
                  <HBadge tone="sky">
                    Home 0x{dongle.homeMask.toString(16).toUpperCase().padStart(4, '0')} ({popcount16(dongle.homeMask)}/16)
                  </HBadge>
                  <HBadge tone="zinc">{dongle.kBytesPerSec.toFixed(1)} KB/s</HBadge>
                  <HBadge tone={dongle.hopAutoDropNow > 0 || dongle.hopAutoDropTotal > 0 ? 'amber' : 'zinc'}>
                    避让 {dongle.hopAutoDropNow}/{dongle.hopAutoDropTotal}
                  </HBadge>
                  {dongle.diag.active && (
                    <HBadge tone="emerald" dot>
                      扫频 {dongle.diag.rfPasses} 轮 · {dongle.diag.elapsedSec.toFixed(0)}s
                    </HBadge>
                  )}
                </>
              ) : (
                <HBadge tone="zinc">无接收器</HBadge>
              )}
            </div>
          </div>

          {/* Dedicated Fixed-Height Zero-Reflow Hover Channel Readout Slot */}
          <div className="mb-2 flex h-7 shrink-0 items-center overflow-hidden">
            {hoveredInfo && dongle ? (
              <HBadge
                tone={
                  hoveredInfo.rfValid
                    ? hoveredInfo.rfGrade >= 3
                      ? 'rose'
                      : hoveredInfo.rfGrade >= 2
                        ? 'amber'
                        : 'sky'
                    : 'zinc'
                }
                className="max-w-full font-mono tabular-nums"
              >
                <span className="truncate">
                  Ch{hoveredInfo.index} · {hoveredInfo.freqMHz}MHz
                  {hoveredInfo.wifiHint ? ` (${hoveredInfo.wifiHint})` : ''}
                  {hoveredInfo.rfValid
                    ? ` · ${gradeLabelCn(hoveredInfo.rfGrade)} · 拥堵 ${hoveredInfo.rfBusyPct}% · 均 ${hoveredInfo.rfAvgDbm} / 峰 ${hoveredInfo.rfPeakDbm} dBm`
                    : ` · 丢包 ${hoveredInfo.lossAvg.toFixed(1)}%`}
                  {hoveredInfo.autoDropCount > 0 ? ` · 避让 ${hoveredInfo.autoDropCount}次` : ''}
                </span>
              </HBadge>
            ) : (
              <span className="truncate font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                {dongle
                  ? '悬停频谱或下方 C0–C15 查看单信道实时指标 · 点击切换 Home 跳频掩码'
                  : '连接 Doorman 接收器后可查看 16 信道实时频谱与单信道指标'}
              </span>
            )}
          </div>

          {/* Firmware RF Sweep Telemetry Strip (Cmd 0x01 / 0x22 / 0x27) */}
          {dongle && rfSummary && (
            <div className="glass-well mb-2.5 flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 rounded-xl px-3 py-2 font-mono text-[11px] tabular-nums">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-600 dark:text-zinc-300">
                <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                  固件 {fmtFwHex(dongle.firmware)}
                </span>
                <span className="text-zinc-500 dark:text-zinc-400">{rfSummary.bankLabel}</span>
                <span className="font-medium text-zinc-900 dark:text-zinc-100">
                  当前跳频 {rfSummary.curFreqMHz ? `${rfSummary.curFreqMHz} MHz` : '--'}
                </span>
                <span className="text-zinc-600 dark:text-zinc-400">
                  活跃 {rfSummary.activeCount}/{rfSummary.homeCount} 信道
                </span>
                <span className="text-zinc-500 dark:text-zinc-500">
                  运行 {fmtUptime(dongle.uptimeMs)}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                {dongle.scanTotal > 0 ? (
                  <span className="font-medium text-zinc-800 dark:text-zinc-200">
                    硬件扫频中 {dongle.scanProgress}/{dongle.scanTotal} 轮...
                  </span>
                ) : rfSummary.hasRf ? (
                  <>
                    <span className="text-zinc-500 dark:text-zinc-400">
                      扫频 {Math.max(1, dongle.scanPasses)} 轮
                      {typeof dongle.scanAgeSec === 'number' && dongle.scanAgeSec >= 0 && !dongle.diag.active
                        ? ` (${Math.round(dongle.scanAgeSec)}s前)`
                        : ''}
                    </span>
                    <span className="text-emerald-700/90 dark:text-emerald-300/80">
                      纯净 {rfSummary.grades[0]}
                    </span>
                    <span className="text-zinc-600 dark:text-zinc-300">
                      良好 {rfSummary.grades[1]}
                    </span>
                    <span className="text-amber-700/90 dark:text-amber-300/85">
                      繁忙 {rfSummary.grades[2]}
                    </span>
                    <span className="text-rose-700/90 dark:text-rose-300/85">
                      拥堵 {rfSummary.grades[3]}
                    </span>
                    {rfSummary.bandAvgDbm !== null && rfSummary.bandPeakDbm !== null && (
                      <span className="text-zinc-600 dark:text-zinc-400">
                        均 {rfSummary.bandAvgDbm} / 峰 {rfSummary.bandPeakDbm} dBm
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-zinc-500 dark:text-zinc-400">
                    Cmd 0x22 待扫频 · 点击上方「2.4G 频谱扫描」或「连续诊断」读取硬件频谱
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Unified Pixel-Aligned Column Container: Canvas (top) + 16 Hop Switches (bottom) */}
          <div
            onPointerLeave={() => setHoveredHop(null)}
            className="glass-well flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl"
          >
            <div className="min-h-0 flex-1">
              <canvas
                ref={canvasRef}
                onPointerMove={(e) => setHoveredHop(hopFromPointerEvent(e))}
                onClick={(e) => {
                  const idx = hopFromPointerEvent(e);
                  if (idx !== null) void toggleHopBit(idx);
                }}
                className="h-full w-full cursor-pointer"
              />
            </div>

            {/* 1:1 Aligned 16-Column Hop Control Dock Directly Below Waterfall */}
            {dongle && (
              <div
                ref={dockRef}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setHoveredHop(null);
                  }
                }}
                className="relative grid shrink-0 grid-cols-16 divide-x divide-zinc-900/[0.06] border-t border-zinc-900/[0.08] dark:divide-white/[0.055] dark:border-white/[0.07]"
              >
                <div
                  ref={hoverFrameRef}
                  className="pointer-events-none absolute inset-y-0 left-0 z-[1] border-0 bg-zinc-900/[0.08] ring-1 ring-inset ring-zinc-900/18 dark:bg-white/[0.085] dark:ring-white/22"
                  style={{
                    opacity: 0,
                    width: 0,
                    borderWidth: 0,
                    transform: 'translate3d(0px, 0, 0)',
                    willChange: 'transform, opacity',
                  }}
                  aria-hidden="true"
                />
                {dongle.hopChannels.map((hc) => {
                  const homeOn = ((dongle.homeMask >> hc.index) & 1) !== 0;
                  const activeOn = ((dongle.channelMask >> hc.index) & 1) !== 0;
                  const dropped = homeOn && !activeOn;
                  const hopRf = hc.rfChannel || 4 + 5 * hc.index;
                  const isCurrent =
                    Boolean(dongle.currentChannel) && dongle.currentChannel === hopRf && activeOn;

                  const bgCls = !homeOn
                    ? 'bg-zinc-900/[0.03] dark:bg-black/30'
                    : dropped
                      ? 'bg-amber-500/[0.08] dark:bg-amber-400/[0.08]'
                      : isCurrent
                        ? 'bg-zinc-900/[0.07] dark:bg-white/[0.07]'
                        : activeOn
                          ? 'bg-white/40 dark:bg-white/[0.025]'
                          : 'bg-white/30 dark:bg-white/[0.015]';

                  const barCls = !homeOn
                    ? 'bg-zinc-300 dark:bg-zinc-800'
                    : dropped
                      ? 'bg-amber-500/80 dark:bg-amber-400/75'
                      : isCurrent
                        ? 'bg-zinc-900 dark:bg-white'
                        : activeOn
                          ? 'bg-emerald-600/65 dark:bg-emerald-400/55'
                          : 'bg-zinc-400 dark:bg-zinc-600';

                  const busyTone = !hc.rfValid
                    ? 'text-zinc-500 dark:text-zinc-500'
                    : hc.rfBusyPct >= 45
                      ? 'text-rose-700/90 dark:text-rose-300/85'
                      : hc.rfBusyPct >= 20
                        ? 'text-amber-700/90 dark:text-amber-300/85'
                        : 'text-zinc-700 dark:text-zinc-300';

                  return (
                    <button
                      key={hc.index}
                      ref={(el) => {
                        hopBtnRefs.current[hc.index] = el;
                      }}
                      type="button"
                      onPointerEnter={() => setHoveredHop(hc.index)}
                      onFocus={() => setHoveredHop(hc.index)}
                      onKeyDown={(e) => {
                        let nextIdx: number | null = null;
                        if (e.key === 'ArrowRight') nextIdx = (hc.index + 1) % 16;
                        else if (e.key === 'ArrowLeft') nextIdx = (hc.index + 15) % 16;
                        else if (e.key === 'Home') nextIdx = 0;
                        else if (e.key === 'End') nextIdx = 15;
                        if (nextIdx !== null) {
                          e.preventDefault();
                          hopBtnRefs.current[nextIdx]?.focus();
                        }
                      }}
                      onClick={() => void toggleHopBit(hc.index)}
                      className={`flex cursor-pointer flex-col items-center justify-between px-0.5 py-2 font-mono transition-colors ${bgCls}`}
                    >
                      {/* Top Calibrated LED State Bar */}
                      <span className={`mb-1.5 h-1 w-3/4 rounded-full ${barCls}`} />

                      {/* Channel Label */}
                      <span
                        className={`text-[11px] font-semibold leading-none ${
                          isCurrent
                            ? 'text-zinc-950 dark:text-white'
                            : homeOn
                              ? 'text-zinc-800 dark:text-zinc-200'
                              : 'text-zinc-400 dark:text-zinc-600'
                        }`}
                      >
                        C{hc.index}
                      </span>

                      {/* Center Frequency MHz */}
                      <span className="mt-1 text-[9.5px] leading-none tabular-nums text-zinc-500 dark:text-zinc-500">
                        {hc.freqMHz}
                      </span>

                      {/* Congestion Busy % or Packet Loss % */}
                      <span className={`mt-1.5 text-[10.5px] font-semibold leading-none tabular-nums ${busyTone}`}>
                        {hc.rfValid ? `${hc.rfBusyPct}%` : `${hc.lossAvg.toFixed(0)}%`}
                      </span>

                      {/* Avg dBm */}
                      <span className="mt-1 text-[9.5px] leading-none tabular-nums text-zinc-500 dark:text-zinc-500">
                        {hc.rfValid ? `${hc.rfAvgDbm}` : '--'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </HCard>

        {/* RIGHT: Adaptive Hop Tuning + Frame Timing + Firmware RF Sweep Telemetry */}
        <div className="col-span-4 flex min-h-0 flex-col gap-2.5 overflow-y-auto">
          <HCard className="space-y-2 p-3.5">
            <div className="border-b border-zinc-900/[0.08] pb-1.5 text-sm font-bold text-zinc-900 dark:border-white/10 dark:text-white">
              自适应跳频策略 (Cmd 0x30)
            </div>

            <HSlider
              label="单信道丢包淘汰阈值"
              value={badPct}
              min={2}
              max={25}
              unit="%"
              onChange={setBadPct}
            />

            <HSlider
              label="全局拥塞判定阈值"
              value={everywherePct}
              min={10}
              max={50}
              unit="%"
              onChange={setEverywherePct}
            />

            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                最少保留信道数 (0=自动)
              </span>
              <HInput
                type="number"
                mono
                value={minOn}
                onChange={(v) => setMinOn(Math.max(0, Math.min(16, Number(v) || 0)))}
                className="w-20 text-right"
              />
            </div>

            <div className="space-y-1 border-t border-zinc-900/[0.08] pt-2 dark:border-white/10">
              <HSwitchRow label="下四分位拥塞估算" checked={lowerQuartile} onChange={setLowerQuartile} />
              <HSwitchRow label="锁定手动信道掩码" checked={lockManual} onChange={setLockManual} />
            </div>

            <HButton
              variant="primary"
              size="sm"
              className="w-full"
              disabled={!dongle || (dongle.firmware > 0 && dongle.firmware < 0x0034)}
              onClick={async () => {
                if (!dongle) return;
                try {
                  await callBridge('dongles.set_hop_tuning', {
                    serial: dongle.serial,
                    badPct,
                    everywherePct,
                    minOn,
                    lowerQuartile,
                    lockManual,
                  });
                  toast('跳频策略已写入硬件并保存');
                  await refreshDongles();
                } catch (e) {
                  toast(String(e), true);
                }
              }}
            >
              写入跳频策略
            </HButton>

            {dongle && (
              <div className="glass-well rounded-xl px-2.5 py-1.5 font-mono text-[11px] tabular-nums text-zinc-600 dark:text-zinc-300">
                {dongle.haveHopTuning ? (
                  <>
                    固件实测: +{dongle.hopTuning.badPct}% · 最少{' '}
                    {dongle.hopTuning.minOn === 0 ? '自动' : dongle.hopTuning.minOn} · 遮挡{' '}
                    {dongle.hopTuning.everywherePct}%
                    {dongle.hopTuning.lowerQuartile ? ' · 下四分位' : ''}
                    {dongle.hopTuning.lockManual ? ' · 已锁定' : ''}
                  </>
                ) : dongle.firmware > 0 && dongle.firmware < 0x0034 ? (
                  <span className="text-amber-600 dark:text-amber-300">
                    当前固件 {fmtFwHex(dongle.firmware)} 需升级至 0x0034+ 才支持在线调参
                  </span>
                ) : (
                  '等待读取接收器固件策略...'
                )}
              </div>
            )}
          </HCard>

          <HCard className="space-y-2 p-3.5">
            <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-1.5 dark:border-white/10">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">无线帧时序模式</span>
              <HBadge tone="zinc">
                {dongle?.haveTiming ? `${dongle.cycleUs}us / ${dongle.slotUs}us` : '--'}
              </HBadge>
            </div>

            <HSegmented
              value={dongle?.timingMode === 1 ? '1' : '3'}
              items={[
                { id: '3', label: '3 槽标准模式' },
                { id: '1', label: '单槽独占模式' },
              ]}
              onChange={async (val) => {
                if (!dongle) return;
                try {
                  await callBridge('dongles.set_timing_mode', {
                    serial: dongle.serial,
                    mode: Number(val),
                  });
                  await refreshDongles();
                } catch (e) {
                  toast(String(e), true);
                }
              }}
            />
          </HCard>

          {/* Dedicated Dongle Firmware & RF Sweep Telemetry Card */}
          <HCard className="flex flex-1 flex-col gap-2 p-3.5">
            <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-1.5 dark:border-white/10">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                接收器固件扫频信息
              </span>
              <HBadge tone={rfSummary?.hasRf ? 'emerald' : 'zinc'} dot={Boolean(rfSummary?.hasRf)}>
                {dongle?.diag.active
                  ? `连续扫频 ${dongle.diag.rfPasses} 轮`
                  : rfSummary?.hasRf
                    ? `已扫 ${Math.max(1, dongle?.scanPasses ?? 1)} 轮`
                    : '待扫频'}
              </HBadge>
            </div>

            {!dongle || !rfSummary ? (
              <div className="glass-well flex flex-1 items-center justify-center rounded-xl py-4 text-xs text-zinc-500">
                未检测到 Doorman 接收器
              </div>
            ) : (
              <div className="space-y-2.5 font-mono text-[11px] tabular-nums">
                <div className="glass-well grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-xl px-3 py-2">
                  <div>
                    <div className="text-[10px] text-zinc-500 dark:text-zinc-400">接收器固件 / 分区</div>
                    <div className="font-bold text-zinc-900 dark:text-white">
                      {fmtFwHex(dongle.firmware)} · {rfSummary.bankLabel}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500 dark:text-zinc-500">实时跳频 / 活跃</div>
                    <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                      {rfSummary.curFreqMHz ? `${rfSummary.curFreqMHz} MHz` : '--'} ({rfSummary.activeCount}/{rfSummary.homeCount})
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500 dark:text-zinc-500">全频段底噪 (均 / 峰)</div>
                    <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                      {rfSummary.bandAvgDbm !== null && rfSummary.bandPeakDbm !== null
                        ? `${rfSummary.bandAvgDbm} / ${rfSummary.bandPeakDbm} dBm`
                        : '未采集'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500 dark:text-zinc-500">运行时长 / 自动避让</div>
                    <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                      {fmtUptime(dongle.uptimeMs)} · {dongle.hopAutoDropNow} 路
                    </div>
                  </div>
                </div>

                {/* 4-Grade Congestion Breakdown */}
                <div className="grid grid-cols-4 gap-1.5 text-center">
                  {[
                    { label: '纯净', count: rfSummary.grades[0], cls: 'text-emerald-700/90 dark:text-emerald-300/85' },
                    { label: '良好', count: rfSummary.grades[1], cls: 'text-zinc-700 dark:text-zinc-200' },
                    { label: '繁忙', count: rfSummary.grades[2], cls: 'text-amber-700/90 dark:text-amber-300/85' },
                    { label: '拥堵', count: rfSummary.grades[3], cls: 'text-rose-700/90 dark:text-rose-300/85' },
                  ].map((g) => (
                    <div key={g.label} className="glass-well rounded-lg px-1.5 py-1.5">
                      <div className={`text-sm font-bold leading-none ${g.cls}`}>
                        {rfSummary.hasRf ? g.count : '--'}
                      </div>
                      <div className="mt-0.5 text-[10px] text-zinc-500 dark:text-zinc-500">{g.label}</div>
                    </div>
                  ))}
                </div>

                {rfSummary.hasRf ? (
                  <div className="space-y-1 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 text-zinc-500 dark:text-zinc-400">最安静</span>
                      <span className="truncate text-zinc-700 dark:text-zinc-300">
                        {rfSummary.cleanest
                          .map((c) => `C${c.index}(${c.freqMHz} · ${c.rfAvgDbm}dBm)`)
                          .join(' · ')}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="shrink-0 text-zinc-500 dark:text-zinc-400">最拥堵</span>
                      <span className="truncate text-zinc-700 dark:text-zinc-300">
                        {rfSummary.busiest
                          .map((c) => `C${c.index}(${c.freqMHz} · ${c.rfBusyPct}%)`)
                          .join(' · ')}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="text-center text-[11px] text-zinc-500 dark:text-zinc-400">
                    点击「2.4G 频谱扫描」「深度扫频 12x」或「连续诊断」读取接收器 Cmd 0x22 硬件扫频结果
                  </div>
                )}
              </div>
            )}
          </HCard>
        </div>
      </div>
    </div>
  );
}
