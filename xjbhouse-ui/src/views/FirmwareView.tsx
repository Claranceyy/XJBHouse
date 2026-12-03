import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  BookOpenIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  ShieldCheckIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  checkAppUpdate,
  downloadAndApplyUpdate,
  onEvent,
  openExternalUrl,
} from '../backend';
import { BaseStationCrpGuide, BoardBootloaderGuide } from '../components/BoardBootloaderGuide';
import {
  HBadge,
  HButton,
  HCard,
  HConfirmDialog,
  HInput,
  HSegmented,
  HSelect,
  HSwitch,
  HSwitchRow,
} from '../components/ui';
import {
  EASE_MORPH,
  MOTION_DURATIONS,
  animateSlidingPill,
  captureFlipRects,
  getMotionDuration,
  playFlipTranslations,
  prefersReducedMotion,
  snapSlidingPill,
} from '../lib/motion';
import type {
  DeviceTypeScan,
  FirmwareScanAll,
  InstallerStatus,
  JobStatus,
  OtaChannelMode,
  OtaCheckResult,
  OtaProgressEvent,
} from '../types';

export type FwSubTab = 'existing' | 'first' | 'radio' | 'basestation' | 'devicetype';

const FW_SUBTAB_ORDER: readonly FwSubTab[] = [
  'existing',
  'first',
  'radio',
  'basestation',
  'devicetype',
];

const QUICK_BOARD_IDS = [1, 2, 0, 3] as const;

function getBoardOrderIndex(boardId: number, boards: FirmwareScanAll['boards']): number {
  const quickIdx = QUICK_BOARD_IDS.indexOf(boardId as (typeof QUICK_BOARD_IDS)[number]);
  if (quickIdx !== -1) return quickIdx;
  const others = boards.filter(
    (b) => !b.indexRadio && !QUICK_BOARD_IDS.includes(b.id as (typeof QUICK_BOARD_IDS)[number]),
  );
  const otherIdx = others.findIndex((b) => b.id === boardId);
  return QUICK_BOARD_IDS.length + (otherIdx === -1 ? 0 : otherIdx);
}

function QuickBoardPillBar({
  boards,
  selectedBoardId,
  onSelect,
}: {
  boards: FirmwareScanAll['boards'];
  selectedBoardId: number;
  onSelect: (boardId: number) => void;
}) {
  const quickBoards = QUICK_BOARD_IDS.map((bid) => boards.find((x) => x.id === bid)).filter(
    (b): b is FirmwareScanAll['boards'][number] => Boolean(b),
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const pillAnimRef = useRef<Animation | null>(null);
  const pillVisibleRef = useRef(false);
  const initializedRef = useRef(false);
  const selectedIdRef = useRef(selectedBoardId);
  selectedIdRef.current = selectedBoardId;

  const availableKey = quickBoards.map((b) => b.id).join(',');

  useLayoutEffect(() => {
    const container = containerRef.current;
    const pill = pillRef.current;
    if (!container || !pill) return;

    const target = btnRefs.current.get(selectedBoardId) ?? null;

    if (!initializedRef.current) {
      initializedRef.current = true;
      pillVisibleRef.current = snapSlidingPill(container, pill, target, pillAnimRef.current);
      pillAnimRef.current = null;
      return;
    }

    const res = animateSlidingPill(container, pill, target, {
      desktopMs: 260,
      keyboardMs: 190,
      wasVisible: pillVisibleRef.current,
      runningAnim: pillAnimRef.current,
    });
    pillAnimRef.current = res.animation;
    pillVisibleRef.current = res.visible;
  }, [selectedBoardId, availableKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let lastW = container.offsetWidth;
    let lastH = container.offsetHeight;

    const snapNow = () => {
      const target = btnRefs.current.get(selectedIdRef.current) ?? null;
      pillVisibleRef.current = snapSlidingPill(
        containerRef.current,
        pillRef.current,
        target,
        pillAnimRef.current,
      );
      pillAnimRef.current = null;
    };

    const ro = new ResizeObserver(() => {
      const c = containerRef.current;
      if (!c) return;
      if (c.offsetWidth === lastW && c.offsetHeight === lastH) return;
      lastW = c.offsetWidth;
      lastH = c.offsetHeight;
      snapNow();
    });
    ro.observe(container);
    window.addEventListener('resize', snapNow);

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', snapNow);
      pillAnimRef.current?.cancel();
      pillAnimRef.current = null;
    };
  }, []);

  if (quickBoards.length === 0) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % quickBoards.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + quickBoards.length) % quickBoards.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = quickBoards.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextBoard = quickBoards[nextIdx];
    if (!nextBoard) return;
    onSelect(nextBoard.id);
    btnRefs.current.get(nextBoard.id)?.focus();
  };

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label="常用接收器型号快速切换"
      className="relative inline-flex flex-wrap gap-1 rounded-lg bg-zinc-900/[0.05] p-0.5 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-white/[0.045] dark:ring-white/8"
    >
      <div
        ref={pillRef}
        className="xjb-sliding-pill rounded-md bg-zinc-900 dark:bg-zinc-100"
        style={{ opacity: 0 }}
        aria-hidden="true"
      />
      {quickBoards.map((b, idx) => {
        const active = selectedBoardId === b.id;
        return (
          <button
            key={b.id}
            ref={(el) => {
              if (el) btnRefs.current.set(b.id, el);
              else btnRefs.current.delete(b.id);
            }}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(b.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`relative z-1 cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors duration-150 ${
              active
                ? 'text-white dark:text-zinc-950'
                : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white'
            }`}
          >
            {b.display}
            {b.id === 1 ? ' ★' : ''}
          </button>
        );
      })}
    </div>
  );
}

const OTA_CHANNEL_STORAGE_KEY = 'xjb-ota-channel';
const OTA_MIRROR_STORAGE_KEY = 'xjb-ota-mirror';

function loadStoredOtaChannel(): OtaChannelMode {
  try {
    const raw = window.localStorage.getItem(OTA_CHANNEL_STORAGE_KEY);
    if (raw === 'auto' || raw === 'direct' || raw === 'mirror') return raw;
  } catch {
    // ignore storage errors
  }
  return 'auto';
}

function loadStoredOtaMirror(): string {
  try {
    return window.localStorage.getItem(OTA_MIRROR_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function formatBytesMB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeOtaPercent(ev: OtaProgressEvent | null): number {
  if (!ev) return 0;
  const raw = Number.isFinite(ev.percent) ? ev.percent : 0;
  const pct =
    raw > 0 && raw <= 1 && ev.totalBytes > 0 && ev.downloadedBytes / ev.totalBytes >= 0.05
      ? raw * 100
      : raw;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function fmtFwHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

export function FirmwareView({
  installerStatus,
  refreshInstallerStatus,
  pushLocalLog,
  toast,
  initialSubTab,
  initialBoardId,
  otaInfo,
  onOtaInfoChange,
  appVersion,
  onOpenGuide,
}: {
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: (customPath?: string) => Promise<void>;
  pushLocalLog: (level: string, text: string) => void;
  toast: (msg: string, err?: boolean) => void;
  initialSubTab?: FwSubTab;
  initialBoardId?: number;
  otaInfo?: OtaCheckResult | null;
  onOtaInfoChange?: (info: OtaCheckResult | null) => void;
  appVersion?: string;
  onOpenGuide?: (triggerEl?: HTMLElement | null) => void;
}) {
  const [steamvrDraft, setSteamvrDraft] = useState('');
  const [installerBusy, setInstallerBusy] = useState(false);
  const [closingRuntimes, setClosingRuntimes] = useState(false);
  const [installerLogs, setInstallerLogs] = useState<string[]>([]);
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);
  const [uninstallTriggerEl, setUninstallTriggerEl] = useState<HTMLElement | null>(null);

  const [localOtaInfo, setLocalOtaInfo] = useState<OtaCheckResult | null>(null);
  const [otaChannel, setOtaChannel] = useState<OtaChannelMode>(() => loadStoredOtaChannel());
  const [customMirror, setCustomMirror] = useState<string>(() => loadStoredOtaMirror());
  const [otaChecking, setOtaChecking] = useState(false);
  const [otaApplying, setOtaApplying] = useState(false);
  const [otaProgress, setOtaProgress] = useState<OtaProgressEvent | null>(null);
  const otaUnlistenRef = useRef<(() => void) | null>(null);

  const effectiveOtaInfo = otaInfo !== undefined ? otaInfo : localOtaInfo;
  const updateOtaInfo = (info: OtaCheckResult | null) => {
    setLocalOtaInfo(info);
    onOtaInfoChange?.(info);
  };

  useEffect(() => {
    return () => {
      otaUnlistenRef.current?.();
      otaUnlistenRef.current = null;
    };
  }, []);

  const [subTab, setSubTab] = useState<FwSubTab>(initialSubTab ?? 'existing');
  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
    }
  }, [initialSubTab]);
  const [fwScan, setFwScan] = useState<FirmwareScanAll | null>(null);
  const [devTypeScan, setDevTypeScan] = useState<DeviceTypeScan | null>(null);
  const [scanningHw, setScanningHw] = useState(false);

  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);

  const [updatePairedRadios, setUpdatePairedRadios] = useState(true);
  const [selectedBoardId, setSelectedBoardId] = useState<number>(initialBoardId ?? 1);
  const [boardTransitionDir, setBoardTransitionDir] = useState<number>(1);
  const [idxMode, setIdxMode] = useState<'doorman' | 'restore'>('doorman');
  const [idxConfirm, setIdxConfirm] = useState(false);

  const [radioMode, setRadioMode] = useState<'doorman' | 'restore'>('doorman');
  const [stockModelIdx, setStockModelIdx] = useState<number>(-1);
  const [wiredSel, setWiredSel] = useState<Record<string, boolean>>({});
  const [wirelessSel, setWirelessSel] = useState<Record<string, boolean>>({});

  const [bsMode, setBsMode] = useState<'lhbs' | 'restore'>('lhbs');
  const [bsConfirm, setBsConfirm] = useState(false);

  useEffect(() => {
    if (installerStatus?.steamvrRoot) {
      setSteamvrDraft(installerStatus.steamvrRoot);
    }
  }, [installerStatus?.steamvrRoot]);

  const scanHardware = async (targetTab: FwSubTab = subTab) => {
    setScanningHw(true);
    try {
      const steamvr = installerStatus?.steamvrRoot || '';
      const res = await callBridge<FirmwareScanAll>(
        'firmware.scan_all',
        steamvr ? { steamvr } : {},
      );
      setFwScan(res);
      const nonIdx = res.boards.filter((b) => !b.indexRadio);
      if (nonIdx.length > 0 && !nonIdx.some((b) => b.id === selectedBoardId)) {
        const preferred = nonIdx.find((b) => b.id === 1) ?? nonIdx[0];
        setSelectedBoardId(preferred.id);
      }
      if (targetTab === 'devicetype' && installerStatus?.steamvrValid) {
        const dt = await callBridge<DeviceTypeScan>('devicetype.scan', { steamvr });
        setDevTypeScan(dt);
      }
    } catch (e) {
      toast(`扫描硬件失败: ${String(e)}`, true);
    } finally {
      setScanningHw(false);
    }
  };

  useEffect(() => {
    void scanHardware();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!jobStatus?.running) return;
    const id = window.setInterval(async () => {
      try {
        const next = await callBridge<JobStatus>('job.status');
        setJobStatus(next);
        if (!next.running && next.finished) {
          window.clearInterval(id);
          if (next.ok) toast(next.statusText || '刷写任务已完成');
          else if (next.error) toast(next.error, true);
          void scanHardware();
        }
      } catch {
        // ignore transient poll error
      }
    }, 240);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobStatus?.running]);

  const startJob = async (method: string, params: Record<string, unknown>) => {
    try {
      const snap = await callBridge<JobStatus>(method, params);
      setJobStatus(snap);
    } catch (e) {
      toast(String(e), true);
    }
  };

  const runInstallerMutation = async (method: 'installer.install' | 'installer.uninstall') => {
    if (!installerStatus) return;
    setInstallerBusy(true);
    setInstallerLogs([
      method === 'installer.install' ? '正在注入 XJBHouse 驱动...' : '正在卸载驱动并恢复原厂备份...',
    ]);
    try {
      const res = await callBridge<{ logs: string[]; status: InstallerStatus }>(method, {
        steamvr: installerStatus.steamvrRoot,
      });
      const lines = res.logs?.length ? res.logs : ['执行完成'];
      setInstallerLogs(lines);
      pushLocalLog('info', lines.join(' | '));
      toast(method === 'installer.install' ? 'SteamVR 驱动注入成功' : '已还原 SteamVR 原厂驱动');
      await refreshInstallerStatus();
    } catch (e) {
      const msg = String(e);
      setInstallerLogs((prev) => [...prev, `错误: ${msg}`]);
      pushLocalLog('error', msg);
      toast(msg, true);
      await refreshInstallerStatus();
    } finally {
      setInstallerBusy(false);
    }
  };

  const st = installerStatus;
  const hasRunning = Boolean(st && st.runningRuntimes.length > 0);
  const runningRuntimesKey = st?.runningRuntimes.join('|') ?? '';
  const jobBusy = Boolean(jobStatus?.running);
  const steamvr = st?.steamvrRoot || '';
  const pct = Math.round((jobStatus?.progress ?? 0) * 100);
  const cleanVersion = (appVersion || st?.version || '1.0.0').split('-')[0].replace(/^v/i, '');
  const otaPct = normalizeOtaPercent(otaProgress);

  const handleChannelChange = (next: OtaChannelMode) => {
    setOtaChannel(next);
    try {
      window.localStorage.setItem(OTA_CHANNEL_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const handleMirrorChange = (next: string) => {
    setCustomMirror(next);
    try {
      window.localStorage.setItem(OTA_MIRROR_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const handleCheckUpdate = async () => {
    if (otaChecking || otaApplying) return;
    setOtaChecking(true);
    setOtaProgress(null);
    try {
      const mirrorArg = otaChannel === 'mirror' ? customMirror.trim() : '';
      const res = await checkAppUpdate(otaChannel, mirrorArg);
      updateOtaInfo(res);
      if (res.error) {
        toast(`检查更新失败: ${res.error}`, true);
      } else if (res.hasUpdate) {
        toast(`发现新版本 ${res.latestVersion}`);
      } else {
        toast('当前已是最新版本');
      }
    } catch (e) {
      toast(`检查更新失败: ${String(e)}`, true);
    } finally {
      setOtaChecking(false);
    }
  };

  const handleApplyUpdate = async () => {
    if (!effectiveOtaInfo?.downloadUrl || otaApplying || otaChecking) return;
    setOtaApplying(true);
    setOtaProgress({
      stage: 'checking',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: effectiveOtaInfo.assetSize || 0,
      message: '正在准备下载更新...',
    });

    let applyingStarted = false;
    try {
      otaUnlistenRef.current?.();
      const unlisten = await onEvent<OtaProgressEvent>('xjb://ota-progress', (ev) => {
        if (ev.stage === 'applying') applyingStarted = true;
        setOtaProgress(ev);
        if (ev.stage === 'error') {
          setOtaApplying(false);
        }
      });
      otaUnlistenRef.current = unlisten;

      const mirrorArg = otaChannel === 'mirror' ? customMirror.trim() : '';
      await downloadAndApplyUpdate(effectiveOtaInfo.downloadUrl, otaChannel, mirrorArg);
      if (!applyingStarted) {
        setOtaApplying(false);
        otaUnlistenRef.current?.();
        otaUnlistenRef.current = null;
      }
    } catch (e) {
      const msg = String(e);
      setOtaProgress((prev) => ({
        stage: 'error',
        percent: prev?.percent ?? 0,
        downloadedBytes: prev?.downloadedBytes ?? 0,
        totalBytes: prev?.totalBytes ?? 0,
        message: msg,
      }));
      toast(`自动更新失败: ${msg}`, true);
      setOtaApplying(false);
      otaUnlistenRef.current?.();
      otaUnlistenRef.current = null;
    }
  };

  const selectBoard = (nextId: number) => {
    if (nextId === selectedBoardId) return;
    const boards = fwScan?.boards ?? [];
    const prevOrder = getBoardOrderIndex(selectedBoardId, boards);
    const nextOrder = getBoardOrderIndex(nextId, boards);
    setBoardTransitionDir(nextOrder >= prevOrder ? 1 : -1);
    setSelectedBoardId(nextId);
  };

  /* ---- Item #2: Sub-Tab Directional Content Entrance ---- */
  const subTabContentRef = useRef<HTMLDivElement | null>(null);
  const prevSubTabRef = useRef<FwSubTab>(subTab);
  const subTabAnimRef = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    if (prevSubTabRef.current === subTab) return;
    const prevIdx = FW_SUBTAB_ORDER.indexOf(prevSubTabRef.current);
    const nextIdx = FW_SUBTAB_ORDER.indexOf(subTab);
    prevSubTabRef.current = subTab;

    const el = subTabContentRef.current;
    if (!el) return;

    subTabAnimRef.current?.cancel();
    const dir = nextIdx >= prevIdx ? 1 : -1;
    const reduced = prefersReducedMotion();
    const duration = getMotionDuration(
      MOTION_DURATIONS.pillSegmented.desktop,
      MOTION_DURATIONS.pillSegmented.keyboard,
    );
    subTabAnimRef.current = el.animate(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translate3d(${dir * 20}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
      {
        duration,
        easing: reduced ? 'ease-out' : EASE_MORPH,
      },
    );

    return () => {
      subTabAnimRef.current?.cancel();
      subTabAnimRef.current = null;
    };
  }, [subTab]);

  /* ---- Item #10: Running-Process Warning Banner FLIP Reflow ---- */
  const driverFlipRef = useRef<HTMLDivElement | null>(null);
  const runningBannerRef = useRef<HTMLDivElement | null>(null);
  const prevDriverRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const prevHasRunningRef = useRef<boolean>(hasRunning);
  const driverFlipInitRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    const container = driverFlipRef.current;
    if (!container) return;

    if (!driverFlipInitRef.current) {
      driverFlipInitRef.current = true;
      prevHasRunningRef.current = hasRunning;
      prevDriverRectsRef.current = captureFlipRects(container);
      return;
    }

    if (prevHasRunningRef.current === hasRunning) {
      prevDriverRectsRef.current = captureFlipRects(container);
      return;
    }

    const appeared = hasRunning && !prevHasRunningRef.current;
    prevHasRunningRef.current = hasRunning;

    container.querySelectorAll<HTMLElement>('[data-flip-id]').forEach((el) => {
      el.getAnimations().forEach((a) => a.cancel());
    });

    const nextRects = captureFlipRects(container);
    playFlipTranslations(container, prevDriverRectsRef.current, {
      desktopMs: MOTION_DURATIONS.reflow.desktop,
      keyboardMs: MOTION_DURATIONS.reflow.keyboard,
      easing: EASE_MORPH,
    });

    if (appeared && runningBannerRef.current) {
      runningBannerRef.current.getAnimations().forEach((a) => a.cancel());
      const ms = getMotionDuration(
        MOTION_DURATIONS.reflow.desktop,
        MOTION_DURATIONS.reflow.keyboard,
      );
      runningBannerRef.current.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: ms,
        easing: 'ease-out',
      });
    }

    prevDriverRectsRef.current = nextRects;
  }, [hasRunning, runningRuntimesKey, otaChannel, Boolean(effectiveOtaInfo?.hasUpdate), Boolean(otaProgress)]);

  useEffect(() => {
    const container = driverFlipRef.current;
    if (!container) return;

    let lastW = container.offsetWidth;
    let lastH = container.offsetHeight;

    const cancelAndRecapture = () => {
      const c = driverFlipRef.current;
      if (!c) return;
      c.querySelectorAll<HTMLElement>('[data-flip-id]').forEach((el) => {
        el.getAnimations().forEach((a) => a.cancel());
      });
      prevDriverRectsRef.current = captureFlipRects(c);
    };

    const ro = new ResizeObserver(() => {
      const c = driverFlipRef.current;
      if (!c) return;
      if (c.offsetWidth === lastW && c.offsetHeight === lastH) return;
      lastW = c.offsetWidth;
      lastH = c.offsetHeight;
      cancelAndRecapture();
    });
    ro.observe(container);
    window.addEventListener('resize', cancelAndRecapture);

    const scrollParent = container.parentElement;
    const onScroll = () => {
      if (driverFlipRef.current) {
        prevDriverRectsRef.current = captureFlipRects(driverFlipRef.current);
      }
    };
    scrollParent?.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', cancelAndRecapture);
      scrollParent?.removeEventListener('scroll', onScroll);
    };
  }, []);

  return (
    <div className="grid h-full grid-cols-12 gap-4">
      {/* LEFT: SteamVR Driver Management */}
      <HCard className="col-span-5 flex flex-col gap-4 overflow-y-auto p-5">
        <div className="flex items-center justify-between border-b border-zinc-900/[0.08] pb-3 dark:border-white/10">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
              <ShieldCheckIcon className="size-4" />
            </div>
            <span className="text-sm font-semibold text-zinc-900 dark:text-white">SteamVR 驱动管理</span>
          </div>
          <div className="flex items-center gap-1.5">
            {onOpenGuide && (
              <HButton
                variant="secondary"
                size="xs"
                onClick={(e) => onOpenGuide(e.currentTarget)}
              >
                <BookOpenIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                新手向导
              </HButton>
            )}
            <HButton variant="secondary" size="xs" onClick={() => void refreshInstallerStatus()}>
              <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
              刷新
            </HButton>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="glass-well rounded-2xl p-3.5">
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">当前驱动状态</div>
            <div className="mt-1.5">
              {!st ? (
                <HBadge tone="zinc">读取中</HBadge>
              ) : !st.steamvrValid ? (
                <HBadge tone="rose">无效目录</HBadge>
              ) : st.installed ? (
                <HBadge tone="emerald" dot>
                  已注入 ({st.installedVersion || st.version})
                </HBadge>
              ) : st.replaced ? (
                <HBadge tone="amber" dot>
                  被更新覆盖
                </HBadge>
              ) : (
                <HBadge tone="zinc">原厂驱动</HBadge>
              )}
            </div>
          </div>

          <div className="glass-well rounded-2xl p-3.5">
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">原厂备份 (.stock)</div>
            <div className="mt-1.5">
              <HBadge tone={st?.hasStockBackup ? 'sky' : 'zinc'}>
                {st?.hasStockBackup ? '已安全备份' : '未备份'}
              </HBadge>
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">SteamVR 安装目录</div>
          <div className="flex items-center gap-1.5">
            <HInput
              mono
              value={steamvrDraft}
              onChange={setSteamvrDraft}
              placeholder="自动检测 SteamVR 路径"
              className="min-w-0 flex-1"
            />
            <HButton
              variant="secondary"
              size="sm"
              onClick={async () => {
                if (!steamvrDraft.trim()) return;
                try {
                  await callBridge('installer.set_steamvr', { steamvr: steamvrDraft.trim() });
                  await refreshInstallerStatus(steamvrDraft.trim());
                  toast('SteamVR 目录已更新');
                } catch (e) {
                  toast(String(e), true);
                }
              }}
            >
              设定
            </HButton>
            <HButton
              variant="secondary"
              size="sm"
              onClick={async () => {
                try {
                  const res = await callBridge<InstallerStatus & { cancelled?: boolean }>(
                    'installer.pick_steamvr',
                  );
                  if (!res.cancelled) {
                    await refreshInstallerStatus();
                  }
                } catch (e) {
                  toast(String(e), true);
                }
              }}
            >
              <FolderOpenIcon className="size-3.5 text-slate-500 dark:text-slate-300" />
              浏览
            </HButton>
          </div>
        </div>

        <div ref={driverFlipRef} className="-m-1 flex flex-1 flex-col gap-4 overflow-clip p-1">
          {hasRunning && st && (
            <div
              ref={runningBannerRef}
              className="shrink-0 space-y-2 rounded-xl bg-amber-500/[0.07] p-3.5 ring-1 ring-inset ring-amber-500/20 dark:bg-amber-400/[0.06] dark:ring-amber-300/18"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-200/90">
                  <ExclamationTriangleIcon className="size-3.5 text-amber-600 dark:text-amber-300/85" />
                  检测到运行中的进程
                </span>
                <HButton
                  variant="amber"
                  size="xs"
                  disabled={closingRuntimes}
                  onClick={async () => {
                    setClosingRuntimes(true);
                    try {
                      await callBridge('runtimes.close');
                      toast('已关闭 Steam / SteamVR');
                    } catch (e) {
                      toast(String(e), true);
                    } finally {
                      setClosingRuntimes(false);
                      await refreshInstallerStatus();
                    }
                  }}
                >
                  {closingRuntimes ? '正在关闭...' : '一键关闭 Steam / SteamVR'}
                </HButton>
              </div>
              <div className="font-mono text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">
                {st.runningRuntimes.join(' · ')}
              </div>
            </div>
          )}

          <div data-flip-id="driver-actions" className="grid shrink-0 grid-cols-2 gap-2.5">
            <HButton
              variant="primary"
              disabled={installerBusy || hasRunning || !st?.steamvrValid || !st?.packageHasDriver}
              onClick={() => void runInstallerMutation('installer.install')}
            >
              <BoltIcon className="size-3.5" />
              {st?.installed ? '重新注入 / 更新' : st?.replaced ? '修复驱动' : '注入驱动'}
            </HButton>

            <HButton
              variant="danger"
              disabled={
                installerBusy ||
                hasRunning ||
                !st?.steamvrValid ||
                (!st?.installed && !st?.hasStockBackup)
              }
              onClick={(e) => {
                setUninstallTriggerEl(e.currentTarget);
                setConfirmUninstallOpen(true);
              }}
            >
              卸载还原原厂
            </HButton>
          </div>

          <div
            data-flip-id="driver-logs"
            className="glass-well min-h-[96px] flex-1 overflow-y-auto rounded-2xl p-3.5 font-mono text-xs leading-relaxed text-slate-700 dark:text-slate-200"
          >
            {installerLogs.length === 0 ? (
              <span className="text-slate-400 dark:text-slate-500">就绪</span>
            ) : (
              installerLogs.map((l, idx) => <div key={idx}>{l}</div>)
            )}
          </div>

          <div
            data-flip-id="ota-card"
            className="glass-well shrink-0 space-y-2.5 rounded-xl p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                  软件版本与在线更新
                </span>
                <HBadge tone="zinc" className="font-mono">
                  v{cleanVersion}
                </HBadge>
              </div>

              {effectiveOtaInfo?.hasUpdate ? (
                <HBadge tone="amber" dot>
                  发现新版 {effectiveOtaInfo.latestVersion}
                </HBadge>
              ) : effectiveOtaInfo && !effectiveOtaInfo.error ? (
                <HBadge tone="emerald">已是最新</HBadge>
              ) : (
                <HBadge tone="zinc">未检查</HBadge>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <HSelect<OtaChannelMode>
                value={otaChannel}
                disabled={otaChecking || otaApplying}
                options={[
                  { value: 'auto', label: '自动优选（国内友好）' },
                  { value: 'mirror', label: '国内镜像加速' },
                  { value: 'direct', label: 'GitHub 直连' },
                ]}
                onChange={handleChannelChange}
                className="min-w-0 flex-1"
              />
              <HButton
                variant="secondary"
                size="xs"
                disabled={otaChecking || otaApplying}
                onClick={() => void handleCheckUpdate()}
                className="shrink-0"
              >
                <ArrowPathIcon
                  className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${otaChecking ? 'animate-spin' : ''}`}
                />
                {otaChecking ? '检查中...' : '检查更新'}
              </HButton>
            </div>

            {otaChannel === 'mirror' && (
              <HInput
                mono
                value={customMirror}
                onChange={handleMirrorChange}
                placeholder="默认自动优选国内镜像，或填 https://..."
                className="w-full"
              />
            )}

            {effectiveOtaInfo?.hasUpdate && (
              <div className="space-y-2 rounded-lg bg-zinc-900/[0.04] p-2.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:ring-white/8">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-medium text-zinc-800 dark:text-zinc-200">
                    {effectiveOtaInfo.releaseName || effectiveOtaInfo.latestVersion}
                  </span>
                  {effectiveOtaInfo.assetSize > 0 && (
                    <span className="shrink-0 font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
                      {formatBytesMB(effectiveOtaInfo.assetSize)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <HButton
                    variant="primary"
                    size="xs"
                    disabled={otaApplying || !effectiveOtaInfo.downloadUrl}
                    onClick={() => void handleApplyUpdate()}
                    className="flex-1"
                  >
                    <ArrowDownTrayIcon className="size-3.5" />
                    {otaApplying ? '正在更新...' : '下载并自动更新'}
                  </HButton>
                  {effectiveOtaInfo.releasePageUrl && (
                    <HButton
                      variant="secondary"
                      size="xs"
                      onClick={async () => {
                        try {
                          await openExternalUrl(effectiveOtaInfo.releasePageUrl);
                        } catch (e) {
                          toast(`打开发布页失败: ${String(e)}`, true);
                        }
                      }}
                    >
                      <ArrowTopRightOnSquareIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                      打开发布页
                    </HButton>
                  )}
                </div>
              </div>
            )}

            {otaProgress && (
              <div className="space-y-1.5 pt-0.5">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span
                    className={`truncate font-medium ${
                      otaProgress.stage === 'error'
                        ? 'text-rose-700 dark:text-rose-300/90'
                        : otaProgress.stage === 'done' || otaProgress.stage === 'applying'
                          ? 'text-emerald-700 dark:text-emerald-300/90'
                          : 'text-zinc-700 dark:text-zinc-300'
                    }`}
                  >
                    {otaProgress.message || '正在处理更新...'}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
                    {otaProgress.downloadedBytes > 0
                      ? otaProgress.totalBytes > 0
                        ? `${formatBytesMB(otaProgress.downloadedBytes)} / ${formatBytesMB(otaProgress.totalBytes)}`
                        : formatBytesMB(otaProgress.downloadedBytes)
                      : `${otaPct}%`}
                  </span>
                </div>
                <div className="relative h-1.5 w-full overflow-hidden rounded-[3px] bg-zinc-900/12 dark:bg-white/10">
                  <div
                    className="h-full w-full origin-left bg-zinc-800 transition-transform duration-180 ease-in-out motion-reduce:transition-none dark:bg-zinc-200"
                    style={{ transform: `scaleX(${otaPct / 100})` }}
                  />
                  <div className="pixel-segment-overlay absolute inset-0" />
                </div>
              </div>
            )}
          </div>
        </div>
      </HCard>

      {/* RIGHT: Firmware Flashing & Device Conversion */}
      <HCard className="col-span-7 flex flex-col gap-4 overflow-hidden p-5">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-900/[0.08] pb-3 dark:border-white/10">
          <HSegmented<FwSubTab>
            value={subTab}
            items={[
              { id: 'existing', label: '接收器升级' },
              { id: 'first', label: '首刷 / Index' },
              { id: 'radio', label: '无线电刷写' },
              { id: 'basestation', label: '1.0 基站' },
              { id: 'devicetype', label: '手柄 ↔ 追踪器' },
            ]}
            onChange={(next) => {
              setSubTab(next);
              if (next === 'devicetype') void scanHardware('devicetype');
            }}
          />

          <HButton
            variant="secondary"
            size="xs"
            disabled={scanningHw || jobBusy}
            onClick={() => void scanHardware()}
          >
            <ArrowPathIcon
              className={`size-3.5 text-slate-500 dark:text-slate-300 ${scanningHw ? 'animate-spin' : ''}`}
            />
            扫描硬件
          </HButton>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pr-0.5">
          <div ref={subTabContentRef} className="space-y-3">
            {!fwScan ? (
            <div className="glass-well rounded-2xl py-8 text-center text-xs text-slate-500">
              正在扫描本机硬件...
            </div>
          ) : subTab === 'existing' ? (
            <>
              <div className="glass-well rounded-2xl px-4 py-3">
                <HSwitchRow
                  label="同时无线升级该接收器下已配对设备的无线电固件"
                  checked={updatePairedRadios}
                  onChange={setUpdatePairedRadios}
                />
              </div>

              {fwScan.doormanDongles.length === 0 ? (
                <div className="glass-well rounded-2xl py-8 text-center text-xs text-slate-500">
                  未检测到已刷入 Doorman 固件的接收器
                </div>
              ) : (
                <div className="space-y-2.5">
                  {fwScan.doormanDongles.map((d) => (
                    <div
                      key={d.serial}
                      className="flex items-center justify-between gap-3 rounded-2xl bg-white/50 p-4 ring-1 ring-inset ring-white/85 dark:bg-white/[0.06] dark:ring-white/12"
                    >
                      <div>
                        <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
                          <span>{d.label}</span>
                          <span className="font-mono text-slate-500 dark:text-slate-400">{d.serial}</span>
                          <HBadge tone={d.needsUpdate ? 'amber' : 'emerald'}>
                            {d.needsUpdate ? '可升级' : '最新'}
                          </HBadge>
                        </div>
                        <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                          当前 {fmtFwHex(d.firmware)} · 内置包 {fmtFwHex(fwScan.packagedDongleVersion)} · 槽位{' '}
                          {d.slots}
                        </div>
                      </div>

                      <HButton
                        variant={d.needsUpdate ? 'primary' : 'secondary'}
                        size="sm"
                        disabled={jobBusy}
                        onClick={() =>
                          void startJob('firmware.flash_dongle_existing', {
                            serial: d.serial,
                            updateRadios: updatePairedRadios,
                            steamvr,
                          })
                        }
                      >
                        {d.needsUpdate ? '升级固件' : '重新刷写'}
                      </HButton>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : subTab === 'first' ? (
            <div className="space-y-3">
              <div className="glass-well space-y-3 rounded-2xl p-4">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <span className="text-xs font-bold text-slate-900 dark:text-white">
                    nRF52840 / nRF52833 接收器首刷
                  </span>
                  <HSelect
                    value={selectedBoardId}
                    options={fwScan.boards
                      .filter((b) => !b.indexRadio)
                      .map((b) => ({
                        value: b.id,
                        label: b.display,
                        sublabel: b.bootloader.toUpperCase(),
                      }))}
                    onChange={selectBoard}
                    className="w-64"
                  />
                </div>

                {/* Quick-switch shared sliding pill bar for the 4 main hardware models */}
                <QuickBoardPillBar
                  boards={fwScan.boards}
                  selectedBoardId={selectedBoardId}
                  onSelect={selectBoard}
                />

                {/* Per-Model Bootloader Entry Illustrated PCB Guide */}
                <BoardBootloaderGuide
                  board={
                    fwScan.boards.find((b) => b.id === selectedBoardId && !b.indexRadio) ??
                    fwScan.boards.find((b) => !b.indexRadio) ??
                    null
                  }
                  transitionDir={boardTransitionDir}
                />

                {fwScan.uf2Drives.length === 0 && fwScan.dfuPorts.length === 0 ? (
                  <div className="flex items-center justify-between rounded-xl bg-zinc-900/[0.04] px-3.5 py-2.5 text-xs text-slate-500 dark:bg-white/[0.04] dark:text-zinc-400">
                    <span>尚未检测到 UF2 刷机盘或 Nordic DFU 串口，请按上图进入刷机模式后扫描</span>
                    <HButton
                      variant="secondary"
                      size="xs"
                      disabled={scanningHw || jobBusy}
                      onClick={() => void scanHardware()}
                    >
                      重新检测
                    </HButton>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {fwScan.uf2Drives.map((u) => (
                      <div
                        key={u.mount}
                        className="flex items-center justify-between rounded-xl bg-white/60 p-3 ring-1 ring-white/85 dark:bg-white/[0.06] dark:ring-white/10"
                      >
                        <span className="font-mono text-xs text-slate-800 dark:text-slate-100">
                          {u.name} ({u.mount}) · {u.model || u.board}
                        </span>
                        <HButton
                          variant="primary"
                          size="xs"
                          disabled={jobBusy}
                          onClick={() =>
                            void startJob('firmware.flash_dongle_uf2', {
                              board: selectedBoardId,
                              driveMount: u.mount,
                            })
                          }
                        >
                          写入 UF2
                        </HButton>
                      </div>
                    ))}

                    {fwScan.dfuPorts.map((port) => (
                      <div
                        key={port}
                        className="flex items-center justify-between rounded-xl bg-white/60 p-3 ring-1 ring-white/85 dark:bg-white/[0.06] dark:ring-white/10"
                      >
                        <span className="font-mono text-xs text-slate-800 dark:text-slate-100">
                          {port}
                        </span>
                        <HButton
                          variant="primary"
                          size="xs"
                          disabled={jobBusy}
                          onClick={() =>
                            void startJob('firmware.flash_dongle_dfu', {
                              board: selectedBoardId,
                              port,
                            })
                          }
                        >
                          串口 DFU 刷入
                        </HButton>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="glass-well space-y-3 rounded-2xl p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-slate-900 dark:text-white">
                      Valve Index 头显内置无线电
                    </span>
                    <HBadge tone="amber">仅限 Valve Index</HBadge>
                  </div>
                  <HSegmented<'doorman' | 'restore'>
                    value={idxMode}
                    items={[
                      { id: 'doorman', label: '刷入 Doorman' },
                      { id: 'restore', label: '还原原厂' },
                    ]}
                    onChange={setIdxMode}
                  />
                </div>

                <div className="rounded-xl bg-zinc-900/[0.04] px-3 py-2 text-[11px] leading-relaxed text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.03] dark:text-zinc-300 dark:ring-white/8">
                  1. 保持 Valve Index 头显供电并连接 USB，先完全关闭 SteamVR。
                  <br />
                  2. 仅刷写头显两颗内置无线电中的一颗（另一颗保留 SteamVR 原厂固件）；严禁用于 Bigscreen Beyond 等其他头显。
                </div>

                {(() => {
                  const hasBoot = fwScan.indexBootloaders.length > 0;
                  const target = hasBoot
                    ? fwScan.indexBootloaders[0].serial
                    : fwScan.pickedIndexRadio;
                  return (
                    <>
                      <div className="font-mono text-xs text-slate-500 dark:text-slate-400">
                        检测目标:{' '}
                        <span className="font-semibold text-slate-800 dark:text-slate-100">
                          {target || '未检测到 Index 无线电'}
                        </span>
                      </div>
                      <HSwitchRow
                        label="确认当前连接的是 Valve Index 头显"
                        checked={idxConfirm}
                        onChange={setIdxConfirm}
                      />
                      <HButton
                        variant={idxMode === 'restore' ? 'amber' : 'primary'}
                        className="w-full"
                        disabled={jobBusy || !target || !idxConfirm}
                        onClick={() =>
                          void startJob('firmware.flash_index_radio', {
                            serial: target,
                            restore: idxMode === 'restore',
                            fromBootloader: hasBoot,
                            steamvr,
                          })
                        }
                      >
                        {idxMode === 'restore' ? '恢复 Valve Index 原厂无线电' : '刷入 Index Doorman 固件'}
                      </HButton>
                    </>
                  );
                })()}
              </div>
            </div>
          ) : subTab === 'radio' ? (
            <div className="space-y-3">
              <HSegmented<'doorman' | 'restore'>
                value={radioMode}
                items={[
                  { id: 'doorman', label: '刷入 Doorman 无线电' },
                  { id: 'restore', label: '还原 SteamVR 原厂 Watchman' },
                ]}
                onChange={setRadioMode}
              />

              <div className="glass-well space-y-2.5 rounded-2xl p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900 dark:text-white">USB 有线设备</span>
                  <HButton
                    variant="primary"
                    size="xs"
                    disabled={jobBusy || fwScan.wiredDevices.length === 0}
                    onClick={() => {
                      const serials = fwScan.wiredDevices
                        .filter((w) => wiredSel[w.serial] ?? true)
                        .map((w) => w.serial);
                      if (serials.length === 0) return toast('请至少选择一台有线设备', true);
                      void startJob('firmware.flash_wired', {
                        restore: radioMode === 'restore',
                        serials,
                        steamvr,
                      });
                    }}
                  >
                    {radioMode === 'restore' ? '有线还原选中' : '有线刷入选中'}
                  </HButton>
                </div>

                {fwScan.wiredDevices.length === 0 ? (
                  <div className="py-2 text-xs text-slate-500">未检测到 USB 连接的手柄或追踪器</div>
                ) : (
                  <div className="space-y-1.5">
                    {fwScan.wiredDevices.map((w) => {
                      const on = wiredSel[w.serial] ?? true;
                      return (
                        <div
                          key={w.serial}
                          className="flex items-center justify-between rounded-xl bg-white/60 px-3.5 py-2.5 ring-1 ring-white/85 dark:bg-white/[0.06] dark:ring-white/10"
                        >
                          <span className="font-mono text-xs text-slate-800 dark:text-slate-100">
                            {w.modelName} ({w.serial})
                          </span>
                          <HSwitch
                            checked={on}
                            onChange={(v) => setWiredSel((prev) => ({ ...prev, [w.serial]: v }))}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="glass-well space-y-2.5 rounded-2xl p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-900 dark:text-white">在线无线设备</span>
                  <HButton
                    variant="primary"
                    size="xs"
                    disabled={jobBusy || fwScan.wirelessDevices.length === 0}
                    onClick={() => {
                      const keys = fwScan.wirelessDevices
                        .filter((w) => wirelessSel[w.key] ?? true)
                        .map((w) => w.key);
                      if (keys.length === 0) return toast('请至少选择一台无线设备', true);
                      void startJob('firmware.flash_wireless', {
                        restore: radioMode === 'restore',
                        keys,
                        stockModelIndex: stockModelIdx,
                        steamvr,
                      });
                    }}
                  >
                    {radioMode === 'restore' ? '无线还原选中' : '无线刷入选中'}
                  </HButton>
                </div>

                {radioMode === 'restore' && (
                  <HSelect
                    value={stockModelIdx}
                    options={[
                      { value: -1, label: '按硬件 HWID 自动匹配原厂固件' },
                      ...fwScan.stockModels.map((m) => ({
                        value: m.index,
                        label: m.name,
                        sublabel: `HWID ${m.hwid}`,
                      })),
                    ]}
                    onChange={setStockModelIdx}
                  />
                )}

                {fwScan.wirelessDevices.length === 0 ? (
                  <div className="py-2 text-xs text-slate-500">未检测到在线无线手柄或追踪器</div>
                ) : (
                  <div className="space-y-1.5">
                    {fwScan.wirelessDevices.map((w) => {
                      const on = wirelessSel[w.key] ?? true;
                      return (
                        <div
                          key={w.key}
                          className="flex items-center justify-between rounded-xl bg-white/60 px-3.5 py-2.5 ring-1 ring-white/85 dark:bg-white/[0.06] dark:ring-white/10"
                        >
                          <span className="font-mono text-xs text-slate-800 dark:text-slate-100">
                            {w.modelName} ({w.serial}) · {w.isDoormanRadio ? 'Doorman' : 'Watchman'}
                          </span>
                          <HSwitch
                            checked={on}
                            onChange={(v) => setWirelessSel((prev) => ({ ...prev, [w.key]: v }))}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ) : subTab === 'basestation' ? (
            <div className="space-y-3">
              <HSegmented<'lhbs' | 'restore'>
                value={bsMode}
                items={[
                  { id: 'lhbs', label: '刷入 lhbs 四基站固件' },
                  { id: 'restore', label: '还原 HTC 1.0 原厂固件' },
                ]}
                onChange={setBsMode}
              />

              <BaseStationCrpGuide />

              <div className="glass-well space-y-3 rounded-2xl p-4">
                <HSwitchRow
                  label="确认当前连接的是 HTC Vive 1.0 平前面板基站"
                  checked={bsConfirm}
                  onChange={setBsConfirm}
                />

                {fwScan.baseStations.length === 0 ? (
                  <div className="py-4 text-center text-xs text-slate-500">
                    未检测到处于 CRP DISABLD 模式的基站刷机盘
                  </div>
                ) : (
                  <div className="space-y-2">
                    {fwScan.baseStations.map((bs) => (
                      <div
                        key={bs.mount}
                        className="flex items-center justify-between rounded-xl bg-white/60 p-3 ring-1 ring-white/85 dark:bg-white/[0.06] dark:ring-white/10"
                      >
                        <span className="font-mono text-xs text-slate-800 dark:text-slate-100">
                          {bs.name} ({bs.mount})
                        </span>
                        <HButton
                          variant={bsMode === 'restore' ? 'amber' : 'primary'}
                          size="xs"
                          disabled={jobBusy || !bsConfirm}
                          onClick={() =>
                            void startJob('firmware.flash_basestation', {
                              restore: bsMode === 'restore',
                              driveMount: bs.mount,
                              steamvr,
                            })
                          }
                        >
                          {bsMode === 'restore' ? '还原原厂固件' : '刷入 lhbs 固件'}
                        </HButton>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {!devTypeScan || devTypeScan.devices.length === 0 ? (
                <div className="glass-well rounded-2xl py-8 text-center text-xs text-slate-500">
                  未检测到 USB 有线连接的 LHR-* 设备
                </div>
              ) : (
                devTypeScan.devices.map((dv) => (
                  <div
                    key={dv.serial}
                    className="flex items-center justify-between gap-2 rounded-2xl bg-white/50 p-4 ring-1 ring-inset ring-white/85 dark:bg-white/[0.06] dark:ring-white/12"
                  >
                    <div>
                      <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
                        <span>{dv.modelName}</span>
                        <span className="font-mono text-zinc-600 dark:text-zinc-300">{dv.serial}</span>
                        <HBadge tone="indigo">{dv.kind}</HBadge>
                      </div>
                      {dv.error && (
                        <div className="mt-1 font-mono text-[11px] text-rose-500">{dv.error}</div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <HButton
                        variant="soft"
                        size="xs"
                        disabled={jobBusy}
                        onClick={() =>
                          void startJob('devicetype.convert', {
                            steamvr,
                            serial: dv.serial,
                            pid: dv.pid,
                            to: 'tracker',
                          })
                        }
                      >
                        转为 Tracker
                      </HButton>
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={jobBusy}
                        onClick={() =>
                          void startJob('devicetype.convert', {
                            steamvr,
                            serial: dv.serial,
                            pid: dv.pid,
                            to: 'controller',
                          })
                        }
                      >
                        转为 Controller
                      </HButton>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
          </div>
        </div>

        {/* Bottom Job Progress Bar */}
        <div className="glass-well shrink-0 space-y-2 rounded-xl p-3.5">
          <div className="flex items-center justify-between text-xs">
            <span
              className={`font-medium ${
                jobStatus?.running
                  ? 'text-zinc-900 dark:text-zinc-100'
                  : jobStatus?.finished && !jobStatus.ok
                    ? 'text-rose-700 dark:text-rose-300/90'
                    : jobStatus?.finished && jobStatus.ok
                      ? 'text-emerald-700 dark:text-emerald-300/90'
                      : 'text-zinc-500 dark:text-zinc-400'
              }`}
            >
              {jobStatus?.running
                ? jobStatus.statusText || '执行中...'
                : jobStatus?.finished && !jobStatus.ok
                  ? `失败: ${jobStatus.error || jobStatus.statusText}`
                  : jobStatus?.finished && jobStatus.ok
                    ? jobStatus.statusText || '任务已完成'
                    : '就绪'}
            </span>
            <span className="font-mono text-[11px] font-semibold tabular-nums text-zinc-600 dark:text-zinc-300">
              {pct}%
            </span>
          </div>

          <div className="relative h-2 w-full overflow-hidden rounded-[3px] bg-zinc-900/12 dark:bg-white/10">
            <div
              className="h-full w-full origin-left bg-zinc-800 transition-transform duration-180 ease-in-out motion-reduce:transition-none dark:bg-zinc-200"
              style={{ transform: `scaleX(${Math.max(0, Math.min(1, pct / 100))})` }}
            />
            <div className="pixel-segment-overlay absolute inset-0" />
          </div>

          {jobStatus && jobStatus.logs.length > 0 && (
            <div className="max-h-24 overflow-y-auto pt-1 font-mono text-[11px] leading-relaxed text-slate-700 dark:text-slate-300">
              {jobStatus.logs.map((l, idx) => (
                <div key={idx}>{l}</div>
              ))}
            </div>
          )}
        </div>
      </HCard>

      <HConfirmDialog
        open={confirmUninstallOpen}
        triggerEl={uninstallTriggerEl}
        title="卸载并还原原厂驱动"
        description="确定要移除 XJBHouse 驱动并恢复备份的 SteamVR 原厂 driver_lighthouse.dll 吗？"
        confirmLabel="确认卸载"
        danger
        onClose={() => setConfirmUninstallOpen(false)}
        onConfirm={() => void runInstallerMutation('installer.uninstall')}
      />
    </div>
  );
}
