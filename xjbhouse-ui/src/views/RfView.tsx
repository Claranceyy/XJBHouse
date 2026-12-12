import { tr, msg, useLocale } from '../i18n';
import { ControlHelp } from '../components/ControlHelp';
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
import { useUpdateConfirmation } from '../components/useUpdateConfirmation';
import { callBridge, formatBridgeError } from '../backend';
import {
  HBadge,
  HButton,
  HCard,
  HCollapse,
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
import { RfAndTopologyRenderer, computeDongleLinkMetrics } from '../render_rf';
import type { BridgeDongle, InstallerStatus } from '../types';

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
  if (!Number.isFinite(ms) || ms < 0) return '0m 00s';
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
  driverOnline = false,
  dongles,
  selectedSerial,
  onSelectSerial,
  refreshDongles,
  rfRenderer,
  toast,
  onOpenDongleFirmware,
}: {
  isDark: boolean;
  driverOnline?: boolean;
  dongles: BridgeDongle[];
  selectedSerial: string;
  onSelectSerial: (ser: string) => void;
  refreshDongles: () => Promise<void>;
  rfRenderer: RfAndTopologyRenderer;
  toast: (msg: string, err?: boolean) => void;
  onOpenDongleFirmware?: () => void;
}) {
  useLocale();
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trendWrapRef = useRef<HTMLDivElement | null>(null);
  const trendCanvasRef = useRef<HTMLCanvasElement | null>(null);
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
  const [dropBaselineBySerial, setDropBaselineBySerial] = useState<Record<string, number[]>>({});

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
    if (!dongle || !dongle.open || !dongle.hopTuning) return;
    const key = `${dongle.serial}:${dongle.firmware}:${dongle.haveHopTuning ? 1 : 0}`;
    if (key !== syncedKey) {
      setSyncedKey(key);
      setBadPct(dongle.hopTuning.badPct ?? 8);
      setEverywherePct(dongle.hopTuning.everywherePct ?? 20);
      setMinOn(dongle.hopTuning.minOn ?? 0);
      setLowerQuartile(Boolean(dongle.hopTuning.lowerQuartile));
      setLockManual(Boolean(dongle.hopTuning.lockManual));
    }
  }, [dongle, syncedKey]);

  const drawRef = useRef({ dongle, isDark, hoveredHop });
  drawRef.current = { dongle, isDark, hoveredHop };
  const requestDrawRef = useRef<(() => void) | null>(null);
  const requestTrendDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cvs = canvasRef.current;
    const wrap = canvasWrapRef.current;
    if (!cvs) return;
    let raf = 0;
    let disposed = false;

    const syncBackingSize = (wCss: number, hCss: number): boolean => {
      const dpr = window.devicePixelRatio || 1;
      if (wCss <= 0 || hCss <= 0) return false;
      const tw = Math.max(1, Math.round(wCss * dpr));
      const th = Math.max(1, Math.round(hCss * dpr));
      if (cvs.width !== tw || cvs.height !== th) {
        cvs.width = tw;
        cvs.height = th;
        return true;
      }
      return false;
    };

    const drawOnce = () => {
      raf = 0;
      if (disposed || document.hidden || !canvasRef.current) return;
      const box = (canvasWrapRef.current ?? canvasRef.current).getBoundingClientRect();
      syncBackingSize(box.width, box.height);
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

    const initRect = (wrap ?? cvs).getBoundingClientRect();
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
    ro?.observe(wrap ?? cvs);

    const onWindowResize = () => {
      const r = (canvasWrapRef.current ?? cvs).getBoundingClientRect();
      if (syncBackingSize(r.width, r.height)) {
        requestDraw();
      }
    };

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

    window.addEventListener('resize', onWindowResize);
    document.addEventListener('visibilitychange', onVisibilityChange);
    requestDraw();

    return () => {
      disposed = true;
      requestDrawRef.current = null;
      ro?.disconnect();
      window.removeEventListener('resize', onWindowResize);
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

  // Continuous link trend canvas (avg RSSI dBm + avg loss %) with ResizeObserver & 1 Hz sampler
  useEffect(() => {
    const cvs = trendCanvasRef.current;
    const wrap = trendWrapRef.current;
    if (!cvs) return;
    let raf = 0;
    let disposed = false;

    const syncSize = (wCss: number, hCss: number): boolean => {
      const dpr = window.devicePixelRatio || 1;
      if (wCss <= 0 || hCss <= 0) return false;
      const tw = Math.max(1, Math.round(wCss * dpr));
      const th = Math.max(1, Math.round(hCss * dpr));
      if (cvs.width !== tw || cvs.height !== th) {
        cvs.width = tw;
        cvs.height = th;
        return true;
      }
      return false;
    };

    const drawOnce = () => {
      raf = 0;
      if (disposed || document.hidden || !trendCanvasRef.current) return;
      const box = (trendWrapRef.current ?? trendCanvasRef.current).getBoundingClientRect();
      syncSize(box.width, box.height);
      rfRenderer.drawLinkTrend(
        trendCanvasRef.current,
        drawRef.current.dongle,
        drawRef.current.isDark,
      );
    };

    const requestDraw = () => {
      if (disposed || document.hidden || raf !== 0) return;
      raf = window.requestAnimationFrame(drawOnce);
    };

    requestTrendDrawRef.current = requestDraw;

    const initRect = (wrap ?? cvs).getBoundingClientRect();
    syncSize(initRect.width, initRect.height);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              if (syncSize(entry.contentRect.width, entry.contentRect.height)) {
                requestDraw();
              }
            }
          })
        : null;
    ro?.observe(wrap ?? cvs);

    const onResize = () => {
      const r = (trendWrapRef.current ?? cvs).getBoundingClientRect();
      if (syncSize(r.width, r.height)) requestDraw();
    };
    const onVis = () => {
      if (document.hidden) {
        if (raf !== 0) {
          window.cancelAnimationFrame(raf);
          raf = 0;
        }
      } else {
        requestDraw();
      }
    };

    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVis);
    requestDraw();

    return () => {
      disposed = true;
      requestTrendDrawRef.current = null;
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVis);
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  }, [rfRenderer]);

  useEffect(() => {
    if (dongleSerial) {
      rfRenderer.pushLinkSample(drawRef.current.dongle);
      requestTrendDrawRef.current?.();
    }
    const id = window.setInterval(() => {
      if (document.hidden) return;
      rfRenderer.pushLinkSample(drawRef.current.dongle);
      requestTrendDrawRef.current?.();
    }, 1000);
    return () => window.clearInterval(id);
  }, [dongleSerial, rfRenderer]);

  useEffect(() => {
    requestTrendDrawRef.current?.();
  }, [dongle, isDark]);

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
    dongle && (dongle.xjbFlashSupported || dongle.haveSavedHome),
  );
  const isLegacyFw = Boolean(dongle && !supportsHardwareFlash && dongle.firmware > 0);
  const savedMask = dongle ? (dongle.savedHomeMask ?? 0xffff) : 0xffff;
  const homeUnsaved = Boolean(dongle && supportsHardwareFlash && dongle.homeMask !== savedMask);
  const tuningUiDirty = Boolean(
    dongle &&
      dongle.haveHopTuning &&
      dongle.hopTuning &&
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

  const RF_ONLINE_LOCK_MSG = '为避免中断追踪，请先退出 SteamVR 再更改信道设置。';
  const closeConfirmation = useUpdateConfirmation();
  const [closingSteamvr, setClosingSteamvr] = useState(false);

  const handleCloseSteamvrForRf = async () => {
    if (closingSteamvr) return;
    setClosingSteamvr(true);
    try {
      const approval = await closeConfirmation.ask('close');
      if (!approval?.approvedRuntimes.length) return;
      await callBridge('runtimes.close', { approvedRuntimes: approval.approvedRuntimes });
      await new Promise((resolve) => setTimeout(resolve, 350));
      const st = await callBridge<InstallerStatus>('installer.status', {});
      const still = st?.runningRuntimes ?? [];
      if (still.length > 0) {
        toast(`部分进程未能自动关闭 (${still.join(', ')})，请手动退出 Steam 与 SteamVR`, true);
      } else {
        toast('Steam 和 SteamVR 已退出，可以调整信道设置。');
        await refreshDongles();
      }
    } catch (e) {
      toast(formatBridgeError(e), true);
    } finally {
      setClosingSteamvr(false);
    }
  };

  const toggleHopBit = async (idx: number) => {
    if (!dongle) return;
    if (driverOnline) {
      toast(RF_ONLINE_LOCK_MSG, true);
      return;
    }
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
    if (driverOnline) {
      toast(RF_ONLINE_LOCK_MSG, true);
      return;
    }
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
      toast(supportsHardwareFlash ? '信道设置已保存到接收器' : '已保存至本机');
    } catch (e) {
      toast(String(e), true);
    } finally {
      setCommitting(false);
    }
  };

  const handleRevertFlash = async () => {
    if (!dongle || committing || reverting) return;
    if (driverOnline) {
      toast(RF_ONLINE_LOCK_MSG, true);
      return;
    }
    setReverting(true);
    try {
      const fallbackTuning = dongle.savedHopTuning ?? dongle.hopTuning;
      await callBridge('dongles.revert_rf_flash', { serial: dongle.serial });
      markLegacyDirty(dongle.serial, false);
      if (fallbackTuning) {
        setBadPct(fallbackTuning.badPct ?? 8);
        setEverywherePct(fallbackTuning.everywherePct ?? 20);
        setMinOn(fallbackTuning.minOn ?? 0);
        setLowerQuartile(Boolean(fallbackTuning.lowerQuartile));
        setLockManual(Boolean(fallbackTuning.lockManual));
      }
      setSyncedKey('');
      await refreshDongles();
      toast('已恢复上次保存的信道设置');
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

  const hopChannels = dongle?.hopChannels ?? [];
  const hoveredInfo =
    dongle && hoveredHop !== null ? hopChannels[hoveredHop] ?? null : null;
  const hoveredDisabled = Boolean(
    dongle && hoveredInfo && (((dongle.homeMask ?? 0xffff) >> hoveredInfo.index) & 1) === 0,
  );
  const linkMetrics = computeDongleLinkMetrics(dongle);
  const channelSlots =
    hopChannels.length === 16
      ? hopChannels
      : Array.from({ length: 16 }, (_, idx) => ({
          index: idx,
          freqMHz: 2404 + idx * 5,
          autoDropCount: 0,
          autoDropSec: 0,
        }));
  const dropBaseline = dongle ? dropBaselineBySerial[dongle.serial] : undefined;
  const displayDropCounts = channelSlots.map((hc, i) => {
    const raw = hc.autoDropCount ?? 0;
    const base = dropBaseline?.[i] ?? 0;
    return raw >= base ? raw - base : raw;
  });
  const maxDisplayDrop = displayDropCounts.reduce((m, c) => (c > m ? c : m), 0);
  const totalDisplayDrop = displayDropCounts.reduce((s, c) => s + c, 0);
  const activeDropNow = dongle ? dongle.hopAutoDropNow ?? 0 : 0;

  // Compute firmware RF sweep summary directly from dongle cmd 0x22 + cmd 0x27 telemetry
  const rfSummary = (() => {
    if (!dongle) return null;
    const activeCount = popcount16(dongle.channelMask ?? 0);
    const homeCount = popcount16(dongle.homeMask ?? 0xffff);
    const curFreqMHz =
      dongle.currentChannel && dongle.currentChannel > 0 ? 2400 + dongle.currentChannel : 0;
    const bankLabel = dongle.bank === 1 ? 'Bank A' : dongle.bank === 2 ? 'Bank B' : '单区';
    return {
      activeCount,
      homeCount,
      curFreqMHz,
      bankLabel,
    };
  })();

  return (
    <div className="flex h-full flex-col gap-3.5">
      <div className="shrink-0">
      {closeConfirmation.dialog}
      {/* Top Toolbar */}
      <HCard className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 p-3">
        <div className="flex items-center gap-2.5">
          <span className="text-xs font-bold text-zinc-700 dark:text-zinc-200">{tr('目标接收器')}</span>
          <HSelect
            value={dongle?.serial ?? ''}
            options={selectOptions}
            disabled={!dongle}
            onChange={(v) => {
              setSyncedKey('');
              onSelectSerial(v);
            }}
            placeholder={tr('未检测到 Doorman，原装接收器不支持调整信道')}
            className="w-80"
          />
          <HButton variant="secondary" size="sm" onClick={() => void refreshDongles()}>
            <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
            {tr('刷新')}
          </HButton>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <HButton
            variant="primary"
            size="sm"
            disabled={!dongle || driverOnline || Boolean(dongle.diag?.active)}
            onClick={async () => {
              if (!dongle) return;
              if (driverOnline) {
                toast(RF_ONLINE_LOCK_MSG, true);
                return;
              }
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
            {tr('单次扫描')}
          </HButton>

          <HButton
            variant={dongle?.diag?.active ? 'amber' : 'secondary'}
            size="sm"
            disabled={!dongle || (driverOnline && !dongle.diag?.active)}
            onClick={async () => {
              if (!dongle) return;
              if (driverOnline && !dongle.diag?.active) {
                toast(RF_ONLINE_LOCK_MSG, true);
                return;
              }
              try {
                await callBridge(dongle.diag?.active ? 'dongles.diag_stop' : 'dongles.diag_start', {
                  serial: dongle.serial,
                  mode: 2,
                });
                await refreshDongles();
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            {dongle?.diag?.active ? (
              <StopIcon className="size-3.5" />
            ) : (
              <PlayIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
            )}
            {tr(dongle?.diag?.active ? '停止扫描' : '连续扫描')}
          </HButton>

          <HButton
            variant="soft"
            size="sm"
            disabled={!dongle || driverOnline}
            onClick={async () => {
              if (!dongle) return;
              if (driverOnline) {
                toast(RF_ONLINE_LOCK_MSG, true);
                return;
              }
              try {
                await callBridge('dongles.auto_clean_mask', { serial: dongle.serial });
                if (isLegacyFw) markLegacyDirty(dongle.serial, true);
                await refreshDongles();
                toast(
                  supportsHardwareFlash
                    ? '已暂时切换到干扰较少的信道。点「保存到接收器」可在重启后保留。'
                    : '已暂时切换到干扰较少的信道。点「保存至本机」可在本机保留。',
                );
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            <SparklesIcon className="size-3.5" />
            {tr('自动优选信道')}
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
                rfRenderer.clearLinkHistory(dongle.serial);
                if (driverOnline) {
                  setDropBaselineBySerial((prev) => ({
                    ...prev,
                    [dongle.serial]: channelSlots.map((hc) => hc.autoDropCount ?? 0),
                  }));
                } else {
                  setDropBaselineBySerial((prev) => {
                    if (!(dongle.serial in prev)) return prev;
                    const next = { ...prev };
                    delete next[dongle.serial];
                    return next;
                  });
                }
                requestTrendDrawRef.current?.();
                await refreshDongles();
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            <TrashIcon className="size-3.5 text-zinc-500 dark:text-zinc-400" />
            {tr('清空统计')}
          </HButton>

          <HButton
            variant="danger"
            size="sm"
            disabled={!dongle || driverOnline}
            onClick={async () => {
              if (!dongle) return;
              if (driverOnline) {
                toast(RF_ONLINE_LOCK_MSG, true);
                return;
              }
              try {
                await callBridge('dongles.reset', { serial: dongle.serial });
                toast('已重启接收器');
              } catch (e) {
                toast(String(e), true);
              }
            }}
          >
            {tr('重启接收器')}
          </HButton>
        </div>
      </HCard>

      <HCollapse open={driverOnline} innerClassName="pt-3.5">
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-xl bg-sky-500/[0.11] px-3.5 py-2 text-xs text-sky-900 ring-1 ring-inset ring-sky-500/30 dark:bg-sky-400/[0.11] dark:text-sky-100 dark:ring-sky-400/30"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-sky-600 dark:text-sky-300" />
            <span>
              {tr('扫描、改信道或重启接收器前，请先退出 SteamVR。右侧按钮会关闭 Steam 和 SteamVR，当前 VR 游戏会退出，请先保存。')}
            </span>
          </div>
          <HButton
            variant="amber"
            size="xs"
            disabled={closingSteamvr}
            onClick={() => void handleCloseSteamvrForRf()}
          >
            {tr(closingSteamvr ? '正在关闭…' : '关闭 Steam 和 SteamVR')}
          </HButton>
        </div>
      </HCollapse>

      {/* Unsaved RAM Preview -> Hardware Flash Commit Banner */}
      <HCollapse open={Boolean(dongle && hasUnsaved)} innerClassName="pt-3.5">
        {dongle && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/[0.15] px-3.5 py-2.5 text-xs ring-1 ring-inset ring-amber-500/40 dark:bg-amber-400/[0.14] dark:ring-amber-400/35"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
            {supportsHardwareFlash ? (
              <>
                <span className="font-bold text-amber-950 dark:text-amber-100">
                  {tr('信道设置尚未保存到接收器')}
                </span>
                <HBadge tone="amber" className="font-mono tabular-nums">
                  {tr(homeUnsaved
                    ? `已禁用 ${16 - popcount16(dongle.homeMask)} 路 · 0x${dongle.homeMask
                        .toString(16)
                        .toUpperCase()
                        .padStart(4, '0')}`
                    : '跳频设置尚未保存')}
                </HBadge>
              </>
            ) : (
              <span className="font-bold text-amber-950 dark:text-amber-100">
                {tr('设置尚未保存。当前接收器只支持保存到本机。')}
              </span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <HButton
              variant="secondary"
              size="sm"
              disabled={driverOnline || committing || reverting}
              onClick={() => void handleRevertFlash()}
            >
              {tr(reverting ? '还原中...' : '撤销更改')}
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
                    {tr('升级接收器固件')}
                  </HButton>
                )}
                <HButton
                  variant="amber"
                  size="sm"
                  disabled={driverOnline || committing || reverting}
                  onClick={() => void handleCommitFlash()}
                >
                  {tr(committing ? '保存中...' : '保存至本机')}
                </HButton>
              </>
            ) : (
              <HButton
                variant="amber"
                size="sm"
                disabled={driverOnline || committing || reverting}
                onClick={() => void handleCommitFlash()}
              >
                {tr(committing ? '保存中…' : '保存到接收器')}
              </HButton>
            )}
          </div>
        </div>
        )}
      </HCollapse>
      </div>

      {/* Main Split */}
      <div className="grid min-h-0 flex-1 grid-cols-12 gap-3.5">
        {/* LEFT: Unified Vertically-Aligned Spectrum + Waterfall + 16-Channel Control Dock */}
        <HCard className="col-span-8 flex min-h-0 flex-col p-4">
          {/* Unified Single-Line Firmware & RF Status Strip */}
          <div className="glass-well mb-2.5 flex min-h-[38px] shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 rounded-xl px-3 py-1.5 font-mono text-[11px] tabular-nums">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 text-zinc-600 dark:text-zinc-300">
              {dongle && hoveredInfo ? (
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
                    {tr(hoveredDisabled ? '✕ 已手动禁用 · ' : '')}
                    Ch{hoveredInfo.index} · {hoveredInfo.freqMHz}MHz
                    {hoveredInfo.wifiHint ? ` (${hoveredInfo.wifiHint})` : ''}
                    {tr(hoveredInfo.rfValid
                      ? ` · ${gradeLabelCn(hoveredInfo.rfGrade)} · 拥堵 ${hoveredInfo.rfBusyPct}% · 均 ${hoveredInfo.rfAvgDbm} / 峰 ${hoveredInfo.rfPeakDbm} dBm`
                      : ` · 丢包 ${Number.isFinite(hoveredInfo.lossAvg) ? hoveredInfo.lossAvg.toFixed(1) : '--'}%`)}
                    {tr(hoveredInfo.autoDropCount > 0 ? ` · 避让 ${hoveredInfo.autoDropCount}次` : '')}
                  </span>
                </HBadge>
              ) : dongle && rfSummary ? (
                <>
                  <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                    {tr('固件')} {fmtFwHex(dongle.firmware)}
                  </span>
                  <span className="text-zinc-500 dark:text-zinc-400">{rfSummary.bankLabel}</span>
                  <span className="font-medium text-zinc-900 dark:text-zinc-100">
                    {tr('当前跳频')} {rfSummary.curFreqMHz ? `${rfSummary.curFreqMHz} MHz` : '--'}
                  </span>
                  <span className="text-zinc-600 dark:text-zinc-400">
                    {tr('活跃')} {rfSummary.activeCount}/{rfSummary.homeCount} {tr('信道')}
                  </span>
                  <span className="text-zinc-500 dark:text-zinc-500">
                    {tr('运行')} {fmtUptime(dongle.uptimeMs)}
                  </span>
                </>
              ) : (
                <HBadge tone="zinc">{tr('无接收器')}</HBadge>
              )}
            </div>

            {dongle && (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs">
                {hasUnsaved ? (
                  <HBadge tone="amber" dot>
                    {tr('未保存')}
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
                      {tr('已保存到接收器')}
                    </HBadge>
                  )
                )}
                <HBadge tone="zinc">
                  {Number.isFinite(dongle.kBytesPerSec) ? dongle.kBytesPerSec.toFixed(1) : '0.0'} KB/s
                </HBadge>
                <HBadge tone={dongle.hopAutoDropNow > 0 || dongle.hopAutoDropTotal > 0 ? 'amber' : 'zinc'}>
                  {tr('避让')} {dongle.hopAutoDropNow}/{dongle.hopAutoDropTotal}
                </HBadge>
                {dongle.scanTotal > 0 && (
                  <HBadge tone="sky" dot>
                    {tr('扫频')} {dongle.scanProgress}/{dongle.scanTotal}
                  </HBadge>
                )}
                {dongle.diag?.active && (
                  <HBadge tone="emerald" dot>
                    {tr('扫频')} {dongle.diag.rfPasses ?? 0} {tr('轮 ·')}{' '}
                    {Number.isFinite(dongle.diag.elapsedSec)
                      ? dongle.diag.elapsedSec.toFixed(0)
                      : '0'}
                    s
                  </HBadge>
                )}
              </div>
            )}
          </div>

          {/* Unified Pixel-Aligned Column Container: Canvas (top) + 16 Hop Switches (bottom) */}
          <div
            onPointerLeave={() => setHoveredHop(null)}
            className="glass-well relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl"
          >
            <div ref={canvasWrapRef} className="relative min-h-0 flex-1">
              <canvas
                ref={canvasRef}
                onPointerMove={(e) => {
                  if (!dongle) return;
                  setHoveredHop(hopFromPointerEvent(e));
                }}
                onClick={(e) => {
                  if (!dongle) return;
                  const idx = hopFromPointerEvent(e);
                  if (idx !== null) void toggleHopBit(idx);
                }}
                className={`absolute inset-0 block h-full w-full ${dongle ? 'cursor-pointer' : 'invisible'}`}
              />
              {!dongle && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center">
                  <HBadge tone="zinc">{tr('仅限 Doorman 接收器')}</HBadge>
                </div>
              )}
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
                {hopChannels.map((hc) => {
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
                      aria-label={msg('信道 C{0} ({1} MHz)', hc.index, hc.freqMHz)}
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

                      {/* Center Frequency MHz */}
                      <span
                        className={`text-[10px] font-semibold leading-none tabular-nums ${
                          !homeOn
                            ? 'text-rose-700 dark:text-rose-300'
                            : isCurrent
                              ? 'text-zinc-950 dark:text-white'
                              : 'text-zinc-600 dark:text-zinc-400'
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
                            {tr(hc.rfValid
                              ? `${hc.rfBusyPct}%`
                              : `${Number.isFinite(hc.lossAvg) ? hc.lossAvg.toFixed(0) : '0'}%`)}
                          </span>
                          <span className="mt-1 text-[9.5px] leading-none tabular-nums text-zinc-500 dark:text-zinc-500">
                            {tr(hc.rfValid ? `${hc.rfAvgDbm}` : '--')}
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

        {/* RIGHT: Adaptive Hop Tuning + Frame Timing + Read-Only Link Trend & Blacklist Monitor */}
        <div className="col-span-4 flex min-h-0 flex-col gap-2.5 overflow-y-auto">
          <HCard className="shrink-0 space-y-2 p-3.5">
            <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-1.5 dark:border-white/10">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                {tr('自动切换信道')}
              </span>
              {!dongle && <HBadge tone="zinc">{tr('仅 Doorman')}</HBadge>}
            </div>

            <HSlider
              label="单个信道丢包率差值"
              help="当某个信道的丢包率比基准高出指定的百分点时，接收器会避开它。例如基准为 5%，设为 8% 时，丢包率超过 13% 才会避开。"
              value={badPct}
              min={2}
              max={25}
              unit="%"
              disabled={!dongle}
              onChange={setBadPct}
            />

            <HSlider
              label="暂停避让的丢包率"
              help="基准丢包率达到这个值时，接收器会暂停排除信道，避免因遮挡等原因把所有信道都排除。"
              value={everywherePct}
              min={10}
              max={50}
              unit="%"
              disabled={!dongle}
              onChange={setEverywherePct}
            />

            <div className="flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                {tr('最少保留信道数')}
                <ControlHelp label="最少保留信道数" text="填 0 让接收器自动决定，或填 3 到 16 指定要保留的最少信道数。" />
              </span>
              <HInput
                type="number"
                mono
                disabled={!dongle}
                value={minOn}
                onChange={(v) => setMinOn(Math.max(0, Math.min(16, Number(v) || 0)))}
                className="w-20 text-right"
              />
            </div>

            <div className="space-y-1 border-t border-zinc-900/[0.08] pt-2 dark:border-white/10">
              <HSwitchRow
                label="以较好的信道为基准"
                help="通常用所有信道丢包率的中间值作基准。开启后改用较低的值（第 25 百分位），适合多数信道受干扰时使用。"
                checked={lowerQuartile}
                disabled={!dongle || driverOnline || (dongle.firmware > 0 && dongle.firmware < 0x0034)}
                onChange={setLowerQuartile}
              />
              <HSwitchRow
                label="锁定已选信道"
                help="保留手动选中的信道，暂停自动排除。关闭后，接收器可再次避开丢包较多的信道。"
                checked={lockManual}
                disabled={!dongle || driverOnline || (dongle.firmware > 0 && dongle.firmware < 0x0034)}
                onChange={setLockManual}
              />
            </div>

            <HButton
              variant="primary"
              size="sm"
              className="w-full"
              disabled={!dongle || driverOnline || (dongle.firmware > 0 && dongle.firmware < 0x0034)}
              onClick={async () => {
                if (!dongle) return;
                if (driverOnline) {
                  toast(RF_ONLINE_LOCK_MSG, true);
                  return;
                }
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
                      ? '设置已临时生效。点「保存到接收器」可在重启后保留。'
                      : '设置已临时生效。点「保存至本机」可在本机保留。',
                  );
                  await refreshDongles();
                } catch (e) {
                  toast(String(e), true);
                }
              }}
            >
              {tr('临时应用设置')}
            </HButton>

            {dongle && dongle.firmware > 0 && dongle.firmware < 0x0034 && (
              <div className="glass-well rounded-xl px-2.5 py-1.5 font-mono text-[11px] tabular-nums text-amber-600 dark:text-amber-300">
                {tr('当前固件')} {fmtFwHex(dongle.firmware)} {tr('需升级至 0x0034+ 才能调整跳频设置')}
              </div>
            )}
          </HCard>

          <HCard className="shrink-0 space-y-2 p-3.5">
            <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-1.5 dark:border-white/10">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">{tr('无线传输模式')}</span>
              <HBadge tone="zinc">
                {tr(dongle?.haveTiming ? `${dongle.cycleUs}us / ${dongle.slotUs}us` : '仅 Doorman')}
              </HBadge>
            </div>

            <HSegmented
              value={dongle?.timingMode === 1 ? '1' : '3'}
              disabled={!dongle || driverOnline}
              items={[
                { id: '3', label: '3 槽标准模式' },
                { id: '1', label: '单槽独占模式' },
              ]}
              onChange={async (val) => {
                if (!dongle) return;
                if (driverOnline) {
                  toast(RF_ONLINE_LOCK_MSG, true);
                  return;
                }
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

          {/* Read-Only Link Quality Trend Curve + 1-16 Channel Blacklist Count Monitor */}
          <HCard
            className={`flex min-h-[234px] flex-1 flex-col gap-1.5 p-3 transition-opacity ${
              !dongle ? 'opacity-60' : ''
            }`}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-1.5 dark:border-white/10">
              <span className="truncate text-sm font-bold text-zinc-900 dark:text-white">
                {tr('信号趋势与信道避让')}
              </span>
              <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] font-semibold tabular-nums">
                <span className="inline-flex items-center gap-1 rounded-md bg-teal-500/12 px-1.5 py-0.5 text-teal-700 dark:bg-teal-400/12 dark:text-teal-300">
                  <span className="size-1.5 rounded-full bg-teal-500 dark:bg-teal-300" />
                  {tr(linkMetrics.avgRssi !== null ? `${Math.round(linkMetrics.avgRssi)} dBm` : '-- dBm')}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 ${
                    linkMetrics.avgLoss !== null && linkMetrics.avgLoss >= 8
                      ? 'bg-rose-500/15 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300'
                      : linkMetrics.avgLoss !== null && linkMetrics.avgLoss > 0
                        ? 'bg-amber-500/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300'
                        : 'bg-zinc-900/[0.06] text-zinc-600 dark:bg-white/[0.07] dark:text-zinc-300'
                  }`}
                >
                  <span
                    className={`size-1.5 rounded-full ${
                      linkMetrics.avgLoss !== null && linkMetrics.avgLoss >= 8
                        ? 'bg-rose-500 dark:bg-rose-400'
                        : linkMetrics.avgLoss !== null && linkMetrics.avgLoss > 0
                          ? 'bg-amber-500 dark:bg-amber-400'
                          : 'bg-zinc-400 dark:bg-zinc-500'
                    }`}
                  />
                  {linkMetrics.avgLoss !== null ? `${linkMetrics.avgLoss.toFixed(1)}%` : '--%'}
                </span>
              </div>
            </div>

            <div
              ref={trendWrapRef}
              className="glass-well relative min-h-[84px] flex-1 overflow-hidden rounded-xl"
            >
              <canvas
                ref={trendCanvasRef}
                aria-label={tr('平均信号与平均丢包实时曲线')}
                className="absolute inset-0 block h-full w-full"
              />
            </div>

            <div className="shrink-0 space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-zinc-700 dark:text-zinc-300">
                  {tr('信道自动避让次数')}
                </span>
                <span
                  className={`font-mono text-[10.5px] font-semibold tabular-nums ${
                    activeDropNow > 0 || totalDisplayDrop > 0
                      ? 'text-amber-700 dark:text-amber-300'
                      : 'text-zinc-500 dark:text-zinc-400'
                  }`}
                >
                  {tr('当前')} {activeDropNow} {tr('· 累计')} {totalDisplayDrop} {tr('次')}
                </span>
              </div>

              <div
                onPointerLeave={() => setHoveredHop(null)}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setHoveredHop(null);
                  }
                }}
                aria-label={tr('信道自动避让次数统计')}
                className="glass-well grid grid-cols-16 gap-[2px] rounded-xl px-1.5 py-1.5"
              >
                {channelSlots.map((hc, i) => {
                  const count = displayDropCounts[i] ?? 0;
                  const homeOn = !dongle || (((dongle.homeMask ?? 0xffff) >> i) & 1) !== 0;
                  const activeOn = !dongle || (((dongle.channelMask ?? 0xffff) >> i) & 1) !== 0;
                  const droppedNow = Boolean(dongle && homeOn && !activeOn);
                  const isHovered = hoveredHop === i;
                  const ratio =
                    maxDisplayDrop > 0 && count > 0
                      ? Math.max(0.22, count / maxDisplayDrop)
                      : 0;
                  const isHeavy =
                    count > 0 &&
                    (count >= 3 || (maxDisplayDrop > 0 && count / maxDisplayDrop >= 0.65));
                  const barCls = !homeOn
                    ? 'bg-rose-500/45 dark:bg-rose-400/40'
                    : droppedNow
                      ? 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.65)]'
                      : isHeavy
                        ? 'bg-rose-500/85 dark:bg-rose-400/85'
                        : count > 0
                          ? 'bg-amber-500/80 dark:bg-amber-400/80'
                          : 'bg-transparent';

                  return (
                    <button
                      key={i}
                      type="button"
                      disabled={!dongle}
                      aria-pressed={!homeOn}
                      aria-label={msg('信道 {0} (C{1}) 自动避让 {2} 次，点击{3}', i + 1, i, count, tr(homeOn ? '手动禁用' : '恢复启用'))}
                      onPointerEnter={() => dongle && setHoveredHop(i)}
                      onFocus={() => dongle && setHoveredHop(i)}
                      onClick={() => void toggleHopBit(i)}
                      title={msg('信道 {0} (C{1} · {2} MHz){3} · 累计避让 {4} 次{5} · 点击{6}', i + 1, i, hc.freqMHz, tr(!homeOn ? ' · 已手动禁用' : droppedNow ? ' · 当前自动避让中' : ''), count, hc.autoDropSec ? `（${hc.autoDropSec}s）` : '', tr(homeOn ? '手动禁用' : '恢复启用'))}
                      className={`flex cursor-pointer flex-col items-center rounded-[4px] py-0.5 font-mono transition-colors disabled:pointer-events-none ${
                        !homeOn
                          ? isHovered
                            ? 'bg-rose-500/[0.22] ring-1 ring-inset ring-rose-500/55 dark:bg-rose-500/[0.24] dark:ring-rose-400/55'
                            : 'bg-rose-500/[0.14] ring-1 ring-inset ring-rose-500/35 dark:bg-rose-500/[0.15] dark:ring-rose-400/35'
                          : isHovered
                            ? 'bg-zinc-900/[0.08] ring-1 ring-inset ring-zinc-900/25 dark:bg-white/[0.09] dark:ring-white/30'
                            : droppedNow
                              ? 'bg-amber-500/[0.10] dark:bg-amber-400/[0.10]'
                              : ''
                      }`}
                    >
                      <span
                        className={`text-[9px] font-bold leading-none tabular-nums ${
                          !homeOn
                            ? 'text-rose-600 dark:text-rose-300'
                            : droppedNow
                              ? 'text-amber-600 dark:text-amber-300'
                              : isHeavy
                                ? 'text-rose-600 dark:text-rose-300'
                                : count > 0
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-zinc-400 dark:text-zinc-600'
                        }`}
                      >
                        {tr(!homeOn ? '✕' : count > 0 ? count : '0')}
                      </span>
                      <div
                        className={`my-1 flex h-[28px] w-[74%] items-end overflow-hidden rounded-[2px] ${
                          !homeOn
                            ? 'bg-rose-500/[0.14] dark:bg-rose-400/[0.14]'
                            : 'bg-zinc-900/[0.07] dark:bg-white/[0.05]'
                        }`}
                      >
                        <div
                          className={`w-full rounded-t-[2px] transition-all duration-200 ${barCls}`}
                          style={{ height: count > 0 ? `${Math.round(ratio * 100)}%` : '0%' }}
                        />
                      </div>
                      <span
                        className={`text-[8.5px] leading-none tabular-nums ${
                          !homeOn
                            ? 'font-bold text-rose-600 dark:text-rose-300'
                            : isHovered
                              ? 'font-bold text-zinc-950 dark:text-white'
                              : droppedNow
                                ? 'font-bold text-amber-600 dark:text-amber-300'
                                : 'text-zinc-500 dark:text-zinc-400'
                        }`}
                      >
                        {i + 1}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </HCard>
        </div>
      </div>
    </div>
  );
}
