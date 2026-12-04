import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowPathIcon,
  BoltIcon,
  ExclamationTriangleIcon,
  PlayIcon,
  SparklesIcon,
  StopIcon,
  TrashIcon,
  XMarkIcon,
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
  onOpenDongleFirmware,
}: {
  isDark: boolean;
  dongles: BridgeDongle[];
  selectedSerial: string;
  onSelectSerial: (ser: string) => void;
  refreshDongles: () => Promise<void>;
  rfRenderer: RfAndTopologyRenderer;
  toast: (msg: string, err?: boolean) => void;
  onOpenDongleFirmware?: () => void;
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
  const [committing, setCommitting] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [legacyDirtyMap, setLegacyDirtyMap] = useState<Record<string, boolean>>({});

  const markLegacyDirty = (ser: string, dirty: boolean) => {
    setLegacyDirtyMap((prev) => {
      if (Boolean(prev[ser]) === dirty) return prev;
      const next = { ...prev };
      if (dirty) next[ser] = true;
      else delete next[ser];
      return next;
    });
  };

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
  const requestDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    let raf = 0;
    let disposed = false;

    const drawOnce = () => {
      raf = 0;
      if (disposed || document.hidden || !canvasRef.current) return;
      rfRenderer.drawSpectrumWaterfall(
        canvasRef.current,
        drawRef.current.dongle,
        drawRef.current.isDark,
        drawRef.current.hoveredHop,
      );
    };

    const requestDraw = () => {
      if (disposed || document.hidden || raf !== 0) return;
      raf = window.requestAnimationFrame(drawOnce);
    };

    requestDrawRef.current = requestDraw;

    const syncBackingSize = (wCss: number, hCss: number): boolean => {
      const dpr = window.devicePixelRatio || 1;
      if (wCss <= 0 || hCss <= 0) return false;
      const tw = Math.round(wCss * dpr);
      const th = Math.round(hCss * dpr);
      if (cvs.width !== tw || cvs.height !== th) {
        cvs.width = tw;
        cvs.height = th;
        return true;
      }
      return false;
    };

    const initRect = cvs.getBoundingClientRect();
    syncBackingSize(initRect.width, initRect.height);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              if (syncBackingSize(entry.contentRect.width, entry.contentRect.height)) {
                requestDraw();
              }
            }
          })
        : null;
    ro?.observe(cvs);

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
      ro?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  }, [rfRenderer]);

  // Redraw single frame only when dongle telemetry, theme, or hovered lane changes (0 FPS idle)
  useEffect(() => {
    requestDrawRef.current?.();
  }, [dongle, isDark, hoveredHop]);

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

  const supportsHardwareFlash = Boolean(
    dongle && (dongle.haveSavedHome || dongle.firmware >= 0x0035),
  );
  const isLegacyFw = Boolean(
    dongle && !supportsHardwareFlash && dongle.firmware > 0 && dongle.firmware < 0x0035,
  );
  const savedMask = dongle ? (dongle.savedHomeMask ?? 0xffff) : 0xffff;
  const homeUnsaved = Boolean(dongle && supportsHardwareFlash && dongle.homeMask !== savedMask);
  const tuningUiDirty = Boolean(
    dongle &&
      dongle.haveHopTuning &&
      (badPct !== dongle.hopTuning.badPct ||
        everywherePct !== dongle.hopTuning.everywherePct ||
        minOn !== dongle.hopTuning.minOn ||
        lowerQuartile !== dongle.hopTuning.lowerQuartile ||
        lockManual !== dongle.hopTuning.lockManual),
  );
  const tuningRamUnsaved = Boolean(
    dongle && supportsHardwareFlash && dongle.hopTuningSaved === false,
  );
  const hasUnsaved = supportsHardwareFlash
    ? homeUnsaved || tuningUiDirty || tuningRamUnsaved
    : Boolean(dongle && isLegacyFw && (legacyDirtyMap[dongle.serial] || tuningUiDirty));

  const toggleHopBit = async (idx: number) => {
    if (!dongle) return;
    const nextMask = (dongle.homeMask ^ (1 << idx)) & 0xffff;
    if (popcount16(nextMask) < 5) {
      toast('至少需保留 5 个可用跳频信道', true);
      return;
    }
    try {
      await callBridge('dongles.set_home_mask', { serial: dongle.serial, mask: nextMask });
      if (isLegacyFw) markLegacyDirty(dongle.serial, true);
      await refreshDongles();
    } catch (e) {
      toast(String(e), true);
    }
  };

  const handleCommitFlash = async () => {
    if (!dongle || committing || reverting) return;
    setCommitting(true);
    try {
      await callBridge('dongles.commit_rf_flash', {
        serial: dongle.serial,
        mask: dongle.homeMask,
        badPct,
        everywherePct,
        minOn,
        lowerQuartile,
        lockManual,
      });
      markLegacyDirty(dongle.serial, false);
      setSyncedKey('');
      await refreshDongles();
      toast(supportsHardwareFlash ? '已永久固化至接收器固件' : '已保存至本机');
    } catch (e) {
      toast(String(e), true);
    } finally {
      setCommitting(false);
    }
  };

  const handleRevertFlash = async () => {
    if (!dongle || committing || reverting) return;
    setReverting(true);
    try {
      const fallbackTuning = dongle.savedHopTuning ?? dongle.hopTuning;
      await callBridge('dongles.revert_rf_flash', { serial: dongle.serial });
      markLegacyDirty(dongle.serial, false);
      setBadPct(fallbackTuning.badPct);
      setEverywherePct(fallbackTuning.everywherePct);
      setMinOn(fallbackTuning.minOn);
      setLowerQuartile(fallbackTuning.lowerQuartile);
      setLockManual(fallbackTuning.lockManual);
      setSyncedKey('');
      await refreshDongles();
      toast('已还原至已保存配置');
    } catch (e) {
      toast(String(e), true);
    } finally {
      setReverting(false);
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
  const hoveredDisabled = Boolean(
    dongle && hoveredInfo && ((dongle.homeMask >> hoveredInfo.index) & 1) === 0,
  );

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
            disabled={!dongle || Boolean(dongle.diag.active)}
            onClick={async () => {
              if (!dongle) return;
              try {
                toast('正在执行单次 2.4GHz 扫描...');
                await callBridge('dongles.scan_rf', { serial: dongle.serial, passes: 2 });
                await refreshDongles();
                toast('单次扫描完成');
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            <BoltIcon className="size-3.5" />
            单次扫描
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
            {dongle?.diag.active ? '停止扫描' : '连续扫描'}
          </HButton>

          <HButton
            variant="soft"
            size="sm"
            disabled={!dongle}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge('dongles.auto_clean_mask', { serial: dongle.serial });
                if (isLegacyFw) markLegacyDirty(dongle.serial, true);
                await refreshDongles();
                toast(
                  supportsHardwareFlash
                    ? '已预览低噪掩码，点击「写入固件固化」可永久保存'
                    : '已应用低噪跳频掩码',
                );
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
            disabled={!dongle || dongle.homeMask === 0xffff}
            onClick={async () => {
              if (!dongle) return;
              try {
                await callBridge('dongles.set_home_mask', {
                  serial: dongle.serial,
                  mask: 0xffff,
                });
                if (isLegacyFw) markLegacyDirty(dongle.serial, true);
                await refreshDongles();
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            全开信道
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

      {/* Unsaved RAM Preview -> Hardware Flash Commit Banner */}
      {dongle && hasUnsaved && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/[0.15] px-3.5 py-2.5 text-xs ring-1 ring-inset ring-amber-500/40 dark:bg-amber-400/[0.14] dark:ring-amber-400/35"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
            {supportsHardwareFlash ? (
              <>
                <span className="font-bold text-amber-950 dark:text-amber-100">
                  信道配置未固化至固件
                </span>
                <HBadge tone="amber" className="font-mono tabular-nums">
                  {homeUnsaved
                    ? `已禁用 ${16 - popcount16(dongle.homeMask)} 路 · 0x${dongle.homeMask
                        .toString(16)
                        .toUpperCase()
                        .padStart(4, '0')}`
                    : '跳频策略待固化'}
                </HBadge>
              </>
            ) : (
              <span className="font-bold text-amber-950 dark:text-amber-100">
                配置未保存 · 升级 0x0035 固件可固化进硬件
              </span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <HButton
              variant="secondary"
              size="sm"
              disabled={committing || reverting}
              onClick={() => void handleRevertFlash()}
            >
              {reverting ? '还原中...' : '还原'}
            </HButton>

            {isLegacyFw ? (
              <>
                {onOpenDongleFirmware && (
                  <HButton
                    variant="secondary"
                    size="sm"
                    disabled={committing || reverting}
                    onClick={onOpenDongleFirmware}
                  >
                    升级 0x0035 固件
                  </HButton>
                )}
                <HButton
                  variant="amber"
                  size="sm"
                  disabled={committing || reverting}
                  onClick={() => void handleCommitFlash()}
                >
                  {committing ? '保存中...' : '保存至本机'}
                </HButton>
              </>
            ) : (
              <HButton
                variant="amber"
                size="sm"
                disabled={committing || reverting}
                onClick={() => void handleCommitFlash()}
              >
                {committing ? '正在固化...' : '写入固件固化'}
              </HButton>
            )}
          </div>
        </div>
      )}

      {/* Main Split */}
      <div className="grid min-h-0 flex-1 grid-cols-12 gap-3.5">
        {/* LEFT: Unified Vertically-Aligned Spectrum + Waterfall + 16-Channel Control Dock */}
        <HCard className="col-span-8 flex min-h-0 flex-col p-4">
          <div className="mb-2 flex min-h-[26px] shrink-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center overflow-hidden">
              {hoveredInfo && dongle && (
                <HBadge
                  tone={
                    hoveredDisabled
                      ? 'rose'
                      : hoveredInfo.rfValid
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
                    {hoveredDisabled ? '✕ 已手动禁用 · ' : ''}
                    Ch{hoveredInfo.index} · {hoveredInfo.freqMHz}MHz
                    {hoveredInfo.wifiHint ? ` (${hoveredInfo.wifiHint})` : ''}
                    {hoveredInfo.rfValid
                      ? ` · ${gradeLabelCn(hoveredInfo.rfGrade)} · 拥堵 ${hoveredInfo.rfBusyPct}% · 均 ${hoveredInfo.rfAvgDbm} / 峰 ${hoveredInfo.rfPeakDbm} dBm`
                      : ` · 丢包 ${hoveredInfo.lossAvg.toFixed(1)}%`}
                    {hoveredInfo.autoDropCount > 0 ? ` · 避让 ${hoveredInfo.autoDropCount}次` : ''}
                  </span>
                </HBadge>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5 font-mono text-xs tabular-nums">
              {dongle ? (
                <>
                  <HBadge tone="sky">
                    Home 0x{dongle.homeMask.toString(16).toUpperCase().padStart(4, '0')} ({popcount16(dongle.homeMask)}/16)
                  </HBadge>
                  {hasUnsaved ? (
                    <HBadge tone="amber" dot>
                      待固化
                    </HBadge>
                  ) : (
                    supportsHardwareFlash &&
                    (dongle.homeMask !== 0xffff ||
                      badPct !== 8 ||
                      everywherePct !== 20 ||
                      minOn !== 0 ||
                      lowerQuartile ||
                      lockManual) && (
                      <HBadge tone="emerald" dot>
                        已固化 Flash
                      </HBadge>
                    )
                  )}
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

              {(dongle.scanTotal > 0 || rfSummary.hasRf) && (
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  {dongle.scanTotal > 0 ? (
                    <span className="font-medium text-zinc-800 dark:text-zinc-200">
                      硬件扫频中 {dongle.scanProgress}/{dongle.scanTotal} 轮...
                    </span>
                  ) : (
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
                  )}
                </div>
              )}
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
                    ? 'bg-rose-500/[0.14] ring-1 ring-inset ring-rose-500/35 hover:bg-rose-500/[0.20] dark:bg-rose-500/[0.16] dark:ring-rose-400/35 dark:hover:bg-rose-500/[0.22]'
                    : dropped
                      ? 'bg-amber-500/[0.08] dark:bg-amber-400/[0.08]'
                      : isCurrent
                        ? 'bg-zinc-900/[0.07] dark:bg-white/[0.07]'
                        : activeOn
                          ? 'bg-white/40 dark:bg-white/[0.025]'
                          : 'bg-white/30 dark:bg-white/[0.015]';

                  const barCls = !homeOn
                    ? 'bg-rose-600 dark:bg-rose-500'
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
                          !homeOn
                            ? 'font-bold text-rose-700 dark:text-rose-300'
                            : isCurrent
                              ? 'text-zinc-950 dark:text-white'
                              : 'text-zinc-800 dark:text-zinc-200'
                        }`}
                      >
                        C{hc.index}
                      </span>

                      {/* Center Frequency MHz */}
                      <span
                        className={`mt-1 text-[9.5px] leading-none tabular-nums ${
                          !homeOn
                            ? 'text-rose-700/75 dark:text-rose-300/75'
                            : 'text-zinc-500 dark:text-zinc-500'
                        }`}
                      >
                        {hc.freqMHz}
                      </span>

                      {/* Zero-jitter stacked status slot: metrics when enabled, bold red X badge when disabled */}
                      <span className="mt-1.5 grid place-items-center">
                        <span
                          aria-hidden={!homeOn}
                          className={`col-start-1 row-start-1 flex flex-col items-center ${
                            homeOn ? '' : 'invisible pointer-events-none'
                          }`}
                        >
                          <span
                            className={`text-[10.5px] font-semibold leading-none tabular-nums ${busyTone}`}
                          >
                            {hc.rfValid ? `${hc.rfBusyPct}%` : `${hc.lossAvg.toFixed(0)}%`}
                          </span>
                          <span className="mt-1 text-[9.5px] leading-none tabular-nums text-zinc-500 dark:text-zinc-500">
                            {hc.rfValid ? `${hc.rfAvgDbm}` : '--'}
                          </span>
                        </span>
                        {!homeOn && (
                          <span className="col-start-1 row-start-1 flex size-5 items-center justify-center rounded-md bg-rose-600 text-white shadow-xs dark:bg-rose-500">
                            <XMarkIcon className="size-3.5 stroke-2" />
                          </span>
                        )}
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
                  if (isLegacyFw) markLegacyDirty(dongle.serial, true);
                  toast(
                    supportsHardwareFlash
                      ? '已在内存生效，点击上方「写入固件固化」可永久保存'
                      : '已在内存生效，点击上方「保存至本机」可持久化',
                  );
                  await refreshDongles();
                } catch (e) {
                  toast(String(e), true);
                }
              }}
            >
              应用跳频策略 (内存)
            </HButton>

            {dongle && dongle.firmware > 0 && dongle.firmware < 0x0034 && (
              <div className="glass-well rounded-xl px-2.5 py-1.5 font-mono text-[11px] tabular-nums text-amber-600 dark:text-amber-300">
                当前固件 {fmtFwHex(dongle.firmware)} 需升级至 0x0034+ 才支持在线调参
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

                {rfSummary.hasRf && (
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
                )}
              </div>
            )}
          </HCard>
        </div>
      </div>
    </div>
  );
}
