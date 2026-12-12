import { joinNames, msg, tr, useLocale } from '../i18n';
import { ControlHelp } from './ControlHelp';
import { LanguagePicker } from './LanguagePicker';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BASE_CONFIRM_REQUIRED,
  BASE_MODEL_CONFIRM,
  BASE_MODEL_HELP,
  DFU_MODEL_HELP,
  RECEIVER_UPDATE_CHECK,
  RECEIVER_UPDATE_SCOPE,
} from '../lib/firmwareMessages';
import { driverSetup, type GuideExit } from '../lib/onboarding';
import { useUpdateConfirmation } from './useUpdateConfirmation';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  ArrowPathIcon,
  BoltIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  WifiIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { callBridge, formatBridgeError, hardwareJobs } from '../backend';
import { JOB_BUSY } from '../lib/jobObserver';
import { flashAfterUpdateBlock, flashPreflightBlock } from '../lib/flashPreflight';
import {
  EASE_MORPH,
  MOTION_DURATIONS,
  animateSlidingPill,
  getMotionDuration,
  prefersReducedMotion,
  restoreFocusSafely,
  saveActiveFocus,
  snapSlidingPill,
} from '../lib/motion';
import {
  flashDriverBlock,
  formatVersionTag,
  isInstalledDriverOutdated,
  type BridgeDongle,
  type FirmwareScanAll,
  type FirmwareWiredDevice,
  type InstallerStatus,
  type JobStatus,
} from '../types';
import type { FirmwareRoute, FwSubTab } from '../firmwareRoute';
import { BaseStationCrpGuide, BoardBootloaderGuide, type BoardGuideInfo } from './BoardBootloaderGuide';
import {
  HBadge,
  HButton,
  HCollapse,
  HConfirmDialog,
  HInput,
  HSegmented,
  HSelect,
  HSwitch,
  HSwitchRow,
  PixelBrandMark,
} from './ui';

function fmtPidHexGuide(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

function isGuideViveWand10(w: FirmwareWiredDevice): boolean {
  return w.hwid === 0x81010500 || w.pid === 0x2011 || w.pid === 0x2012;
}

function isGuideWandBootloader(w: FirmwareWiredDevice): boolean {
  return w.pid === 0x2011 || w.serial === '(controller in bootloader)';
}

function isGuideTracker10(w: FirmwareWiredDevice): boolean {
  return w.family === 'tracker10' && !isGuideViveWand10(w);
}

export type GuideStepId =
  | 'hello'
  | 'welcome'
  | 'driver'
  | 'mode'
  | 'dongle'
  | 'radio'
  | 'pair'
  | 'done';

type ActiveStepId = Exclude<GuideStepId, 'welcome'>;

export interface SetupGuideModalProps {
  open: boolean;
  firstRun?: boolean;
  driverCheckFailed?: boolean;
  triggerEl?: HTMLElement | null;
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: (customPath?: string) => Promise<InstallerStatus | null>;
  steamvrRunning?: boolean;
  telemetryConnected?: boolean;
  appVersion?: string;
  dongles: BridgeDongle[];
  refreshDongles: () => Promise<void>;
  pushLocalLog: (level: string, text: string) => void;
  pushLocalLogsBatch?: (entries: Array<{ level: string; text: string }>) => void;
  toast: (msg: string, err?: boolean) => void;
  onClose: (reason: GuideExit) => void;
  onNavigateTab: (
    tab: 'room' | 'rf' | 'devices' | 'bases' | 'firmware' | 'logs',
    fwSubTab?: FwSubTab,
  ) => void;
  onFlashBusyChange?: (busy: boolean) => void;
  initialStep?: GuideStepId;
  initialRoute?: FirmwareRoute;
}

const MAX_GUIDE_LOG_LINES = 300;

type WirelessMode = 'stock' | 'doorman';

const STOCK_STEPS: readonly ActiveStepId[] = ['hello', 'driver', 'mode', 'done'];
const DOORMAN_STEPS: readonly ActiveStepId[] = [
  'hello',
  'driver',
  'mode',
  'dongle',
  'radio',
  'pair',
  'done',
];

const STEP_META: Record<ActiveStepId, { navLabel: string; title: string }> = {
  hello: {
    navLabel: '欢迎',
    title: '欢迎使用 XJBHouse',
  },
  driver: {
    navLabel: '驱动安装',
    title: '检查和安装 XJB 定位驱动',
  },
  mode: {
    navLabel: '无线方案',
    title: '选择无线连接方案',
  },
  dongle: {
    navLabel: '接收器固件',
    title: '刷写 Doorman 接收器',
  },
  radio: {
    navLabel: '设备固件',
    title: '刷写追踪器、手柄或基站固件',
  },
  pair: {
    navLabel: '无线配对',
    title: '配对无线设备',
  },
  done: {
    navLabel: '配置检查',
    title: '检查配置与后续步骤',
  },
};

const QUICK_BOARD_META: ReadonlyArray<BoardGuideInfo & { pillLabel: string }> = [
  {
    id: 1,
    display: 'Holyiot 21017',
    pillLabel: 'Holyiot 21017',
    soc: 'nRF52840',
    bootloader: 'dfu',
    dfuByPads: false,
  },
  {
    id: 2,
    display: 'Nordic PCA10059',
    pillLabel: 'PCA10059',
    soc: 'nRF52840',
    bootloader: 'dfu',
    dfuByPads: false,
  },
  {
    id: 0,
    display: 'ProMicro nRF52840',
    pillLabel: 'ProMicro',
    soc: 'nRF52840',
    bootloader: 'uf2',
    dfuByPads: false,
  },
  {
    id: 3,
    display: 'Kuroshin',
    pillLabel: 'Kuroshin',
    soc: 'nRF52840',
    bootloader: 'dfu',
    dfuByPads: true,
  },
];

const QUICK_BOARD_IDS = [1, 2, 0, 3] as const;

function normalizeStep(step: GuideStepId | undefined): ActiveStepId {
  if (!step) return 'hello';
  return step === 'welcome' ? 'hello' : step;
}

function isDoormanOnlyStep(step: GuideStepId | undefined): boolean {
  return step === 'dongle' || step === 'radio' || step === 'pair';
}

function resolveInitialMode(initialStep: GuideStepId | undefined, dongleCount: number): WirelessMode {
  if (isDoormanOnlyStep(initialStep) || dongleCount > 0) {
    return 'doorman';
  }
  return 'stock';
}

function fmtFwHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

function getBoardOrderIndex(boardId: number): number {
  const idx = QUICK_BOARD_IDS.indexOf(boardId as (typeof QUICK_BOARD_IDS)[number]);
  return idx === -1 ? 0 : idx;
}

/* ---- FLIP Dialog Helpers ---- */
function getDialogTriggerRect(el: HTMLElement | null | undefined): DOMRect | null {
  if (!el || !el.isConnected) return null;
  if (el === document.body || el === document.documentElement) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  if (r.width > window.innerWidth * 0.85 && r.height > window.innerHeight * 0.85) {
    return null;
  }
  return r;
}

function buildFlipTransform(fromRect: DOMRect | null, restRect: DOMRect): string {
  if (!fromRect || restRect.width <= 0 || restRect.height <= 0) {
    return 'translate3d(0, 14px, 0) scale(0.94, 0.94)';
  }
  const dx = fromRect.left + fromRect.width / 2 - (restRect.left + restRect.width / 2);
  const dy = fromRect.top + fromRect.height / 2 - (restRect.top + restRect.height / 2);
  const sx = Math.max(0.06, Math.min(1, fromRect.width / restRect.width));
  const sy = Math.max(0.06, Math.min(1, fromRect.height / restRect.height));
  return `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
}

/* ---- Single-Line 4-Model Shared Sliding Pill Selector ---- */
function GuideBoardPillSelector({
  selectedBoardId,
  onSelect,
  settleTick,
}: {
  selectedBoardId: number;
  onSelect: (boardId: number) => void;
  settleTick: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const pillAnimRef = useRef<Animation | null>(null);
  const pillVisibleRef = useRef(false);
  const initializedRef = useRef(false);
  const selectedIdRef = useRef(selectedBoardId);
  selectedIdRef.current = selectedBoardId;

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
      desktopMs: MOTION_DURATIONS.pillSegmented.desktop,
      keyboardMs: MOTION_DURATIONS.pillSegmented.keyboard,
      wasVisible: pillVisibleRef.current,
      runningAnim: pillAnimRef.current,
    });
    pillAnimRef.current = res.animation;
    pillVisibleRef.current = res.visible;
    if (res.animation) {
      const anim = res.animation;
      const clear = () => {
        if (pillAnimRef.current === anim) pillAnimRef.current = null;
      };
      anim.onfinish = clear;
      anim.oncancel = clear;
    }
  }, [selectedBoardId]);

  useLayoutEffect(() => {
    if (settleTick === 0) return;
    const target = btnRefs.current.get(selectedIdRef.current) ?? null;
    pillVisibleRef.current = snapSlidingPill(
      containerRef.current,
      pillRef.current,
      target,
      pillAnimRef.current,
    );
    pillAnimRef.current = null;
  }, [settleTick]);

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
    window.addEventListener('resize', snapNow, { passive: true });

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', snapNow);
      pillAnimRef.current?.cancel();
      pillAnimRef.current = null;
    };
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % QUICK_BOARD_META.length;
    else if (e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + QUICK_BOARD_META.length) % QUICK_BOARD_META.length;
    } else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = QUICK_BOARD_META.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextBoard = QUICK_BOARD_META[nextIdx];
    if (!nextBoard) return;
    onSelect(nextBoard.id);
    btnRefs.current.get(nextBoard.id)?.focus();
  };

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={tr('接收器型号')}
      className="relative grid grid-cols-4 gap-1 rounded-lg bg-zinc-900/[0.045] p-1 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-white/[0.04] dark:ring-white/[0.08]"
    >
      <div
        ref={pillRef}
        aria-hidden="true"
        className="xjb-sliding-pill xjb-accent-pill rounded-md"
        style={{ opacity: 0 }}
      />
      {QUICK_BOARD_META.map((m, idx) => {
        const active = selectedBoardId === m.id;
        return (
          <button
            key={m.id}
            ref={(el) => {
              if (el) btnRefs.current.set(m.id, el);
              else btnRefs.current.delete(m.id);
            }}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(m.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`relative z-1 cursor-pointer truncate rounded-md px-2.5 py-1.5 text-center text-xs font-semibold transition-colors duration-150 ${
              active
                ? 'xjb-accent-fg'
                : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white'
            }`}
          >
            {tr(m.pillLabel)}
          </button>
        );
      })}
    </div>
  );
}

/* ---- Pure-GPU scaleX Job Progress Bar (Shown Only While Running or Finished) ---- */
function GuideJobProgress({ jobStatus }: { jobStatus: JobStatus | null }) {
  const active = Boolean(jobStatus && (jobStatus.running || jobStatus.finished || jobStatus.error));
  const lastJobRef = useRef<JobStatus | null>(jobStatus);
  if (active && jobStatus) {
    lastJobRef.current = jobStatus;
  }
  const displayJob = (active ? jobStatus : lastJobRef.current) ?? null;

  const rawProgress = displayJob && Number.isFinite(displayJob.progress) ? displayJob.progress : 0;
  const pct = Math.max(0, Math.min(100, Math.round(rawProgress * 100)));
  const allLogs = displayJob && Array.isArray(displayJob.logs) ? displayJob.logs : [];
  const truncated = allLogs.length > MAX_GUIDE_LOG_LINES;
  const displayedLogs = truncated ? allLogs.slice(-MAX_GUIDE_LOG_LINES) : allLogs;

  return (
    <HCollapse open={active} unmountOnExit>
      {displayJob && (
        <div className="space-y-2 rounded-xl border border-zinc-900/[0.08] bg-zinc-50/90 p-3.5 dark:border-white/10 dark:bg-white/[0.025]">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span
              className={`min-w-0 break-words font-medium ${
                displayJob.running
                  ? 'text-zinc-900 dark:text-zinc-100'
                  : !displayJob.ok
                    ? 'text-rose-700 dark:text-rose-300'
                    : 'text-emerald-700 dark:text-emerald-300'
              }`}
            >
              {tr(displayJob.running
                ? displayJob.statusText || '正在刷写固件...'
                : !displayJob.ok
                    ? (displayJob.finished ? '刷写失败：' : '') + (displayJob.error || displayJob.statusText)
                  : displayJob.statusText || '刷写已完成')}
            </span>
            <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-zinc-500 dark:text-zinc-400">
              {pct}%
            </span>
          </div>

          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-900/10 dark:bg-white/10">
            <div
              className="xjb-progress-fill h-full w-full origin-left motion-reduce:transition-none"
              style={{ transform: `scaleX(${pct / 100})` }}
            />
          </div>

          <HCollapse open={allLogs.length > 0}>
            <div className="space-y-1 pt-0.5">
              {truncated && (
                <div className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                  {tr('仅显示最新')} {MAX_GUIDE_LOG_LINES} {tr('条日志（共')} {allLogs.length} {tr('条）')}
                </div>
              )}
              <div className="max-h-20 overflow-y-auto font-mono text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                {displayedLogs.map((line, idx) => (
                  <div key={idx}>{line}</div>
                ))}
              </div>
            </div>
          </HCollapse>
        </div>
      )}
    </HCollapse>
  );
}

export const SetupGuideModal = React.memo(function SetupGuideModal(props: SetupGuideModalProps) {
  useLocale();
  const [mounted, setMounted] = useState(props.open);

  useEffect(() => {
    if (props.open) {
      setMounted(true);
    }
  }, [props.open]);

  const handleFullyClosed = useCallback(() => {
    setMounted(false);
  }, []);

  if (!props.open && !mounted) {
    return null;
  }

  return <SetupGuideModalInner {...props} onFullyClosed={handleFullyClosed} />;
});

function SetupGuideModalInner({
  open,
  firstRun = false,
  driverCheckFailed = false,
  triggerEl,
  installerStatus,
  refreshInstallerStatus,
  steamvrRunning = false,
  telemetryConnected = false,
  appVersion = '1.3.6.05',
  dongles,
  refreshDongles,
  pushLocalLog,
  pushLocalLogsBatch,
  toast,
  onClose,
  onFlashBusyChange,
  initialStep,
  initialRoute,
  onFullyClosed,
}: SetupGuideModalProps & { onFullyClosed: () => void }) {
  const [rendered, setRendered] = useState(open);

  useEffect(() => {
    if (!rendered && !open) {
      onFullyClosed();
    }
  }, [rendered, open, onFullyClosed]);
  const [openSettleTick, setOpenSettleTick] = useState(0);

  const [wirelessMode, setWirelessMode] = useState<WirelessMode>(() =>
    resolveInitialMode(initialStep, dongles.length),
  );
  const [step, setStep] = useState<ActiveStepId>(() => normalizeStep(initialStep));

  // Driver step state
  const [steamvrDraft, setSteamvrDraft] = useState(installerStatus?.steamvrRoot ?? '');
  const [installerBusy, setInstallerBusy] = useState(false);
  const closeConfirmation = useUpdateConfirmation();
  const [closingRuntimes, setClosingRuntimes] = useState(false);
  const [installerLogs, setInstallerLogs] = useState<string[]>([]);
  const [checkingDriver, setCheckingDriver] = useState(false);
  const [showReinstall, setShowReinstall] = useState(false);
  const driverCheckSeq = useRef(0);

  // Hardware scan & flashing state (dongle + radio)
  const [fwScan, setFwScan] = useState<FirmwareScanAll | null>(null);
  const [scanningHw, setScanningHw] = useState(false);
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const [checkingFlash, setCheckingFlash] = useState(false);
  const [closingForFlash, setClosingForFlash] = useState(false);
  const [pendingSteamvrJob, setPendingSteamvrJob] = useState<{
    method: string;
    params: Record<string, unknown>;
    status: InstallerStatus;
    runtimes: string[];
    approvedRuntimes: string[];
    syncDriverRoot: string | null;
  } | null>(null);
  const [selectedBoardId, setSelectedBoardId] = useState<number>(1);
  const boardPicker = useRef<HTMLDivElement>(null);
  const [boardDir, setBoardDir] = useState<number>(1);
  const [radioSubTab, setRadioSubTab] = useState<'tk' | 'basestation'>('tk');
  const [wiredSel, setWiredSel] = useState<Record<string, boolean>>({});
  const [bsConfirm, setBsConfirm] = useState(false);
  const [dfuBoardConfirm, setDfuBoardConfirm] = useState(false);

  // Pair state
  const [pairDongleSerial, setPairDongleSerial] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  // State-backed Portal callback refs
  const [panelEl, setPanelEl] = useState<HTMLElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);

  // FLIP dialog & concurrency refs
  const originElRef = useRef<HTMLElement | null>(null);
  const originRectRef = useRef<DOMRect | null>(null);
  const restoreOnCloseRef = useRef<boolean>(false);
  const phaseRef = useRef<'closed' | 'open' | 'closing'>('closed');
  const closeTimerRef = useRef<number | null>(null);

  const backdropRef = useRef<HTMLElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const stepContentRef = useRef<HTMLDivElement | null>(null);

  const panelAnimRef = useRef<Animation | null>(null);
  const panelOpacityAnimRef = useRef<Animation | null>(null);
  const contentAnimRef = useRef<Animation | null>(null);
  const backdropAnimRef = useRef<Animation | null>(null);
  const stepAnimRef = useRef<Animation | null>(null);

  const stepDirRef = useRef<number>(1);
  const prevAnimatedStepRef = useRef<ActiveStepId>(step);
  const wasOpenForStepRef = useRef<boolean>(false);
  const prevInitialStepRef = useRef<GuideStepId | undefined>(initialStep);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const stepRef = useRef(step);
  stepRef.current = step;
  const donglesCountRef = useRef(dongles.length);
  donglesCountRef.current = dongles.length;
  const pairingBusyRef = useRef(pairingBusy);
  pairingBusyRef.current = pairingBusy;
  const scanInFlightRef = useRef(false);
  const pendingScanRadiosRef = useRef<boolean | null>(null);
  const jobStartLockRef = useRef(false);
  const flashBusyRef = useRef(false);
  const pushLocalLogRef = useRef(pushLocalLog);
  pushLocalLogRef.current = pushLocalLog;
  const pushLocalLogsBatchRef = useRef(pushLocalLogsBatch);
  pushLocalLogsBatchRef.current = pushLocalLogsBatch;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const onFlashBusyChangeRef = useRef(onFlashBusyChange);
  onFlashBusyChangeRef.current = onFlashBusyChange;
  const steamvrRunningRef = useRef(steamvrRunning);
  steamvrRunningRef.current = steamvrRunning;
  const telemetryConnectedRef = useRef(telemetryConnected);
  telemetryConnectedRef.current = telemetryConnected;
  const appVersionRef = useRef(appVersion);
  appVersionRef.current = appVersion;

  const jobBusy = Boolean(jobStatus?.running);
  const flashBusy = jobBusy || closingForFlash;
  flashBusyRef.current = flashBusy || jobStartLockRef.current;

  const appendLocalLogs = useCallback((level: 'info' | 'warn' | 'error', lines: string[]) => {
    const entries: Array<{ level: string; text: string }> = [];
    for (const raw of lines ?? []) {
      const line = (raw ?? '').trim();
      if (line) {
        entries.push({ level, text: line });
      }
    }
    if (entries.length === 0) return;
    if (pushLocalLogsBatchRef.current) {
      pushLocalLogsBatchRef.current(entries);
    } else {
      for (const entry of entries) {
        pushLocalLogRef.current(entry.level, entry.text);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (!flashBusy && jobStartLockRef.current) return;
    onFlashBusyChangeRef.current?.(open && flashBusy);
  }, [open, flashBusy]);

  // Capture trigger element & reset state BEFORE Dialog mounts FocusTrap
  useLayoutEffect(() => {
    if (open && !rendered) {
      const fallback = saveActiveFocus();
      const resolved =
        triggerEl ??
        (fallback && fallback !== document.body && fallback !== document.documentElement
          ? fallback
          : null);
      originElRef.current = resolved;
      originRectRef.current = getDialogTriggerRect(resolved);

      const targetStep = normalizeStep(initialStep);
      prevInitialStepRef.current = initialStep;
      setStep(targetStep);
      setWirelessMode(resolveInitialMode(initialStep, donglesCountRef.current));
      setRadioSubTab('tk');
      setBsConfirm(false);
      setDfuBoardConfirm(false);
      setInstallerLogs([]);
      setJobStatus(null);
      setClosingForFlash(false);
      setPendingSteamvrJob(null);
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      setRendered(true);
    } else if (open && triggerEl && originElRef.current !== triggerEl) {
      originElRef.current = triggerEl;
      originRectRef.current = getDialogTriggerRect(triggerEl);
    }
  }, [open, rendered, triggerEl, initialStep]);

  const appliedRoute = useRef<FirmwareRoute | undefined>(undefined);
  useEffect(() => {
    if (!open || !initialRoute) {
      appliedRoute.current = undefined;
      return;
    }
    if (appliedRoute.current === initialRoute || jobStatus?.running) return;
    appliedRoute.current = initialRoute;
    setRadioSubTab(initialRoute.subTab === 'basestation' ? 'basestation' : 'tk');
    if (initialRoute.boardId !== undefined) {
      setSelectedBoardId(initialRoute.boardId);
      setDfuBoardConfirm(false);
    }
  }, [open, initialRoute, jobStatus?.running]);

  useEffect(() => {
    if (open && step === 'dongle' && initialRoute?.subTab === 'first' && openSettleTick > 0) {
      boardPicker.current?.scrollIntoView({ block: 'nearest' });
      boardPicker.current?.focus({ preventScroll: true });
    }
  }, [open, step, initialRoute, openSettleTick]);

  // Sync initialStep changes while already open
  useEffect(() => {
    if (!open) {
      prevInitialStepRef.current = initialStep;
      return;
    }
    if (initialStep && initialStep !== prevInitialStepRef.current) {
      prevInitialStepRef.current = initialStep;
      setStep(normalizeStep(initialStep));
      if (isDoormanOnlyStep(initialStep)) {
        setWirelessMode('doorman');
      }
    }
  }, [open, initialStep]);

  useEffect(() => {
    if (installerStatus?.steamvrRoot) {
      setSteamvrDraft(installerStatus.steamvrRoot);
    }
  }, [installerStatus?.steamvrRoot]);

  const activeSteps = wirelessMode === 'doorman' ? DOORMAN_STEPS : STOCK_STEPS;
  const currentStepIdx = Math.max(0, activeSteps.indexOf(step));
  const stepMeta = STEP_META[step];

  // Smooth WAAPI sliding pill for the vertical sidebar navigation
  const stepNavListRef = useRef<HTMLDivElement | null>(null);
  const stepNavPillRef = useRef<HTMLDivElement | null>(null);
  const stepNavBtnRefs = useRef<Partial<Record<ActiveStepId, HTMLButtonElement | null>>>({});
  const stepNavPillAnimRef = useRef<Animation | null>(null);
  const stepNavPillVisibleRef = useRef(false);
  const stepNavPillInitializedRef = useRef(false);

  useLayoutEffect(() => {
    if (!rendered || !open || !panelEl) {
      stepNavPillInitializedRef.current = false;
      stepNavPillVisibleRef.current = false;
      stepNavPillAnimRef.current?.cancel();
      stepNavPillAnimRef.current = null;
      return;
    }

    const container = stepNavListRef.current;
    const pill = stepNavPillRef.current;
    const activeBtn = stepNavBtnRefs.current[step] ?? null;
    if (!container || !pill || !activeBtn) return;

    if (!stepNavPillInitializedRef.current) {
      stepNavPillInitializedRef.current = true;
      stepNavPillVisibleRef.current = snapSlidingPill(
        container,
        pill,
        activeBtn,
        stepNavPillAnimRef.current,
      );
      stepNavPillAnimRef.current = null;
      return;
    }

    const res = animateSlidingPill(container, pill, activeBtn, {
      desktopMs: MOTION_DURATIONS.pillNav.desktop,
      keyboardMs: MOTION_DURATIONS.pillNav.keyboard,
      wasVisible: stepNavPillVisibleRef.current,
      runningAnim: stepNavPillAnimRef.current,
    });
    stepNavPillAnimRef.current = res.animation;
    stepNavPillVisibleRef.current = res.visible;
    if (res.animation) {
      const anim = res.animation;
      const clear = () => {
        if (stepNavPillAnimRef.current === anim) stepNavPillAnimRef.current = null;
      };
      anim.onfinish = clear;
      anim.oncancel = clear;
    }
  }, [step, wirelessMode, open, rendered, panelEl]);

  useLayoutEffect(() => {
    if (openSettleTick === 0 || !rendered || !open) return;
    const activeBtn = stepNavBtnRefs.current[stepRef.current] ?? null;
    stepNavPillVisibleRef.current = snapSlidingPill(
      stepNavListRef.current,
      stepNavPillRef.current,
      activeBtn,
      stepNavPillAnimRef.current,
    );
    stepNavPillAnimRef.current = null;
  }, [openSettleTick, rendered, open]);

  useEffect(() => {
    if (!rendered || !open) return;
    const onResize = () => {
      const container = stepNavListRef.current;
      const pill = stepNavPillRef.current;
      const activeBtn = stepNavBtnRefs.current[step] ?? null;
      if (!container || !pill || !activeBtn) return;
      stepNavPillVisibleRef.current = snapSlidingPill(
        container,
        pill,
        activeBtn,
        stepNavPillAnimRef.current,
      );
      stepNavPillAnimRef.current = null;
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      window.removeEventListener('resize', onResize);
      stepNavPillAnimRef.current?.cancel();
      stepNavPillAnimRef.current = null;
    };
  }, [step, open, rendered]);

  const cancelAllDialogAnims = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (panelAnimRef.current) {
      panelAnimRef.current.onfinish = null;
      panelAnimRef.current.oncancel = null;
      panelAnimRef.current.cancel();
      panelAnimRef.current = null;
    }
    if (panelOpacityAnimRef.current) {
      panelOpacityAnimRef.current.onfinish = null;
      panelOpacityAnimRef.current.oncancel = null;
      panelOpacityAnimRef.current.cancel();
      panelOpacityAnimRef.current = null;
    }
    if (contentAnimRef.current) {
      contentAnimRef.current.onfinish = null;
      contentAnimRef.current.oncancel = null;
      contentAnimRef.current.cancel();
      contentAnimRef.current = null;
    }
    if (backdropAnimRef.current) {
      backdropAnimRef.current.onfinish = null;
      backdropAnimRef.current.oncancel = null;
      backdropAnimRef.current.cancel();
      backdropAnimRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelAllDialogAnims();
      stepAnimRef.current?.cancel();
      stepAnimRef.current = null;
      phaseRef.current = 'closed';
    };
  }, [cancelAllDialogAnims]);

  useEffect(() => {
    if (!rendered && restoreOnCloseRef.current) {
      restoreOnCloseRef.current = false;
      restoreFocusSafely(originElRef.current);
    }
  }, [rendered]);

  // Dialog FLIP open / shrink-back close WAAPI lifecycle
  useLayoutEffect(() => {
    if (!rendered) {
      phaseRef.current = 'closed';
      return;
    }

    const backdropEl = backdropRef.current;

    if (open) {
      if (!panelEl || !contentEl) return;

      const wasClosing = phaseRef.current === 'closing' && panelAnimRef.current !== null;
      if (phaseRef.current === 'open' && !wasClosing) return;

      const liveRect = wasClosing ? panelEl.getBoundingClientRect() : null;
      const livePanelOpacity = wasClosing
        ? Number.isFinite(parseFloat(getComputedStyle(panelEl).opacity))
          ? parseFloat(getComputedStyle(panelEl).opacity)
          : 0
        : null;
      const liveContentOpacity = wasClosing
        ? Number.isFinite(parseFloat(getComputedStyle(contentEl).opacity))
          ? parseFloat(getComputedStyle(contentEl).opacity)
          : 0
        : 0;
      const liveBackdropOpacity =
        wasClosing && backdropEl
          ? Number.isFinite(parseFloat(getComputedStyle(backdropEl).opacity))
            ? parseFloat(getComputedStyle(backdropEl).opacity)
            : 0
          : 0;

      cancelAllDialogAnims();
      restoreOnCloseRef.current = false;
      phaseRef.current = 'open';

      panelEl.style.transform = '';
      panelEl.style.opacity = '';
      contentEl.style.opacity = '';
      if (backdropEl) backdropEl.style.opacity = '';

      const restRect = panelEl.getBoundingClientRect();
      const openMs = getMotionDuration(
        MOTION_DURATIONS.dialogOpen.desktop,
        MOTION_DURATIONS.dialogOpen.keyboard,
      );
      const reduced = prefersReducedMotion();

      if (backdropEl) {
        const bAnim = backdropEl.animate([{ opacity: liveBackdropOpacity }, { opacity: 1 }], {
          duration: openMs,
          easing: 'ease-out',
        });
        bAnim.onfinish = () => {
          if (backdropAnimRef.current === bAnim) backdropAnimRef.current = null;
        };
        backdropAnimRef.current = bAnim;
      }

      if (reduced) {
        const pAnim = panelEl.animate([{ opacity: livePanelOpacity ?? 0 }, { opacity: 1 }], {
          duration: openMs,
          easing: 'ease-out',
        });
        pAnim.onfinish = () => {
          if (panelAnimRef.current === pAnim) {
            panelAnimRef.current = null;
            if (mountedRef.current) setOpenSettleTick((t) => t + 1);
          }
        };
        panelAnimRef.current = pAnim;
        return;
      }

      const resolvedOriginRect = wasClosing
        ? liveRect
        : (getDialogTriggerRect(triggerEl ?? originElRef.current) ?? originRectRef.current);
      if (!wasClosing && resolvedOriginRect) {
        originRectRef.current = resolvedOriginRect;
      }

      const fromTransform = buildFlipTransform(resolvedOriginRect, restRect);
      const startOpacity = livePanelOpacity ?? (resolvedOriginRect ? 0.9 : 0);

      const pAnim = panelEl.animate(
        [
          { transform: fromTransform, opacity: startOpacity },
          { transform: 'translate3d(0, 0, 0) scale(1, 1)', opacity: 1 },
        ],
        {
          duration: openMs,
          easing: EASE_MORPH,
        },
      );
      pAnim.onfinish = () => {
        if (panelAnimRef.current === pAnim) {
          panelAnimRef.current = null;
          if (mountedRef.current) setOpenSettleTick((t) => t + 1);
        }
      };
      panelAnimRef.current = pAnim;

      const cAnim = contentEl.animate(
        wasClosing
          ? [{ opacity: liveContentOpacity }, { opacity: 1 }]
          : [
              { opacity: 0, offset: 0 },
              { opacity: 0, offset: 0.48 },
              { opacity: 1, offset: 1 },
            ],
        {
          duration: openMs,
          easing: 'ease-out',
        },
      );
      cAnim.onfinish = () => {
        if (contentAnimRef.current === cAnim) contentAnimRef.current = null;
      };
      contentAnimRef.current = cAnim;
      return;
    }

    if (!panelEl || !contentEl) {
      cancelAllDialogAnims();
      phaseRef.current = 'closed';
      restoreOnCloseRef.current = true;
      setRendered(false);
      return;
    }

    if (phaseRef.current === 'closing') return;

    if (phaseRef.current !== 'open') {
      cancelAllDialogAnims();
      phaseRef.current = 'closed';
      restoreOnCloseRef.current = true;
      setRendered(false);
      return;
    }

    phaseRef.current = 'closing';

    const liveRect = panelEl.getBoundingClientRect();
    const parsedPanelOpacity = parseFloat(getComputedStyle(panelEl).opacity);
    const livePanelOpacity = Number.isFinite(parsedPanelOpacity) ? parsedPanelOpacity : 1;
    const parsedContentOpacity = parseFloat(getComputedStyle(contentEl).opacity);
    const liveContentOpacity = Number.isFinite(parsedContentOpacity) ? parsedContentOpacity : 1;
    const parsedBackdropOpacity = backdropEl ? parseFloat(getComputedStyle(backdropEl).opacity) : 1;
    const liveBackdropOpacity = Number.isFinite(parsedBackdropOpacity) ? parsedBackdropOpacity : 1;

    cancelAllDialogAnims();

    panelEl.style.transform = '';
    panelEl.style.opacity = '';
    contentEl.style.opacity = '';
    if (backdropEl) backdropEl.style.opacity = '';

    const restRect = panelEl.getBoundingClientRect();
    const closeMs = getMotionDuration(
      MOTION_DURATIONS.dialogClose.desktop,
      MOTION_DURATIONS.dialogClose.keyboard,
    );
    const reduced = prefersReducedMotion();

    let closeDone = false;
    const finishClose = () => {
      if (closeDone || phaseRef.current !== 'closing') return;
      closeDone = true;
      if (panelEl.isConnected) panelEl.style.opacity = '0';
      if (contentEl.isConnected) contentEl.style.opacity = '0';
      if (backdropEl && backdropEl.isConnected) backdropEl.style.opacity = '0';
      cancelAllDialogAnims();
      phaseRef.current = 'closed';
      restoreOnCloseRef.current = true;
      if (mountedRef.current) {
        setRendered(false);
      }
    };

    if (backdropEl) {
      const bAnim = backdropEl.animate([{ opacity: liveBackdropOpacity }, { opacity: 0 }], {
        duration: closeMs,
        easing: 'ease-out',
        fill: 'forwards',
      });
      backdropAnimRef.current = bAnim;
    }

    if (reduced) {
      const pAnim = panelEl.animate([{ opacity: livePanelOpacity }, { opacity: 0 }], {
        duration: closeMs,
        easing: 'ease-out',
        fill: 'forwards',
      });
      panelAnimRef.current = pAnim;
      pAnim.onfinish = finishClose;
      pAnim.oncancel = finishClose;
      closeTimerRef.current = window.setTimeout(finishClose, closeMs + 120);
      return;
    }

    const fromTransform = buildFlipTransform(liveRect, restRect);
    const liveOriginRect =
      getDialogTriggerRect(triggerEl ?? originElRef.current) ?? originRectRef.current;
    const toTransform = buildFlipTransform(liveOriginRect, restRect);

    const cAnim = contentEl.animate(
      [
        { opacity: liveContentOpacity, offset: 0 },
        { opacity: 0, offset: 0.3 },
        { opacity: 0, offset: 1 },
      ],
      {
        duration: closeMs,
        easing: 'ease-out',
        fill: 'forwards',
      },
    );
    contentAnimRef.current = cAnim;

    const pTransformAnim = panelEl.animate(
      [{ transform: fromTransform }, { transform: toTransform }],
      {
        duration: closeMs,
        easing: EASE_MORPH,
        fill: 'forwards',
      },
    );
    const pOpacityAnim = panelEl.animate(
      [
        { opacity: livePanelOpacity, offset: 0 },
        { opacity: livePanelOpacity, offset: 0.72 },
        { opacity: 0, offset: 1 },
      ],
      {
        duration: closeMs,
        easing: 'ease-out',
        fill: 'forwards',
      },
    );
    panelAnimRef.current = pTransformAnim;
    panelOpacityAnimRef.current = pOpacityAnim;

    pTransformAnim.onfinish = finishClose;
    pTransformAnim.oncancel = finishClose;
    closeTimerRef.current = window.setTimeout(finishClose, closeMs + 120);
  }, [open, rendered, panelEl, contentEl, triggerEl, cancelAllDialogAnims]);

  // Subtle vertical step content glide matching left-rail navigation
  useLayoutEffect(() => {
    if (!rendered || !open || !panelEl) {
      wasOpenForStepRef.current = false;
      prevAnimatedStepRef.current = step;
      return;
    }

    if (!wasOpenForStepRef.current) {
      wasOpenForStepRef.current = true;
      prevAnimatedStepRef.current = step;
      return;
    }

    if (prevAnimatedStepRef.current === step) return;
    prevAnimatedStepRef.current = step;

    if (scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }

    const el = stepContentRef.current;
    if (!el) return;

    stepAnimRef.current?.cancel();
    const dir = stepDirRef.current < 0 ? -1 : 1;
    const reduced = prefersReducedMotion();
    const duration = getMotionDuration(240, 175);

    const anim = el.animate(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translate3d(0, ${dir * 12}px, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
      {
        duration,
        easing: reduced ? 'ease-out' : EASE_MORPH,
      },
    );
    stepAnimRef.current = anim;
    const clear = () => {
      if (stepAnimRef.current === anim) stepAnimRef.current = null;
    };
    anim.onfinish = clear;
    anim.oncancel = clear;
  }, [step, open, rendered, panelEl]);

  const steamvr = installerStatus?.steamvrRoot || '';
  const steamvrRef = useRef(steamvr);
  steamvrRef.current = steamvr;

  const scanHardware = useCallback(
    async (includeRadios = true) => {
      if (scanInFlightRef.current) {
        pendingScanRadiosRef.current = (pendingScanRadiosRef.current ?? false) || includeRadios;
        return;
      }
      scanInFlightRef.current = true;
      if (mountedRef.current) setScanningHw(true);
      try {
        await callBridge('dongles.set_active', { active: false }).catch(() => {});
        if (!mountedRef.current || !openRef.current) return;
        const curSteamvr = steamvrRef.current;
        const res = await callBridge<FirmwareScanAll>('firmware.scan_all', {
          ...(curSteamvr ? { steamvr: curSteamvr } : {}),
          includeRadios,
        });
        if (mountedRef.current) {
          setFwScan(res);
        }
      } catch (e) {
        if (mountedRef.current && openRef.current) {
          toast(`扫描硬件失败: ${String(e)}`, true);
        }
      } finally {
        scanInFlightRef.current = false;
        if (mountedRef.current) setScanningHw(false);
        const queued = pendingScanRadiosRef.current;
        pendingScanRadiosRef.current = null;
        if (queued !== null && mountedRef.current && openRef.current) {
          void scanHardware(queued);
        }
      }
    },
    [toast],
  );

  const checkDriver = useCallback(async () => {
    const id = ++driverCheckSeq.current;
    setCheckingDriver(true);
    const current = () => mountedRef.current && id === driverCheckSeq.current;
    try {
      return await refreshInstallerStatus();
    } finally {
      if (current()) setCheckingDriver(false);
    }
  }, [refreshInstallerStatus]);

  // Hide actions based on a previous snapshot before the new step is painted.
  useLayoutEffect(() => {
    if (!open || flashBusyRef.current || (step !== 'driver' && step !== 'done')) return;
    setShowReinstall(false);
    void checkDriver();
  }, [open, step, checkDriver]);

  // Step-triggered refresh
  useEffect(() => {
    if (!open || flashBusyRef.current) return;
    if (step === 'dongle') {
      void refreshInstallerStatus();
      void scanHardware(false);
    } else if (step === 'radio') {
      void refreshInstallerStatus();
      void scanHardware(true);
    } else if (step === 'pair' || (step === 'done' && wirelessMode === 'doorman')) {
      void refreshDongles();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step]);

  // Sequential chained polling while on the pair step
  useEffect(() => {
    if (!open || step !== 'pair' || flashBusy) return;
    let cancelled = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = window.setTimeout(async () => {
        timerId = null;
        if (cancelled) return;
        if (!pairingBusyRef.current && !flashBusyRef.current) {
          try {
            await refreshDongles();
          } catch {
            // ignore transient poll errors
          }
        }
        scheduleNext();
      }, 1500);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [open, step, flashBusy, refreshDongles]);

  const invokeJobNow = async (
    method: string,
    params: Record<string, unknown>,
    approval: typeof pendingSteamvrJob = null,
    checked: InstallerStatus | null = null,
  ) => {
    const alreadyLocked = checked !== null;
    if (hardwareJobs.busy) {
      if (alreadyLocked) {
        jobStartLockRef.current = false;
        flashBusyRef.current = false;
      }
      toastRef.current(JOB_BUSY, true);
      return;
    }
    if (!alreadyLocked) {
      if (jobStartLockRef.current || flashBusyRef.current) return;
      jobStartLockRef.current = true;
    }
    flashBusyRef.current = true;
    onFlashBusyChangeRef.current?.(true);

    const preflightLogs: string[] = [];
    const pushPreLog = (line: string, level: 'info' | 'error' = 'info') => {
      preflightLogs.push(line);
      pushLocalLogRef.current(level, line);
    };
    const failPreflight = (msg: string) => {
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      setClosingForFlash(false);
      setJobStatus({
        running: false,
        finished: true,
        ok: false,
        progress: 0,
        statusText: msg,
        error: msg,
        logs: [...preflightLogs, `[前置检查] ${msg}`],
      });
      toastRef.current(msg, true);
      pushLocalLogRef.current('error', msg);
    };

    try {
      let liveSt: InstallerStatus | null = null;
      if (method.startsWith('firmware.')) {
        setClosingForFlash(true);
        setJobStatus({
          running: true,
          finished: false,
          ok: false,
          progress: 0.04,
          statusText: '正在检查 Steam / SteamVR 运行状态...',
          error: '',
          logs: [...preflightLogs],
        });

        try {
          liveSt = await callBridge<InstallerStatus>('installer.status');
        } catch (err) {
          failPreflight(`无法校验 Steam / SteamVR 运行状态：${formatBridgeError(err)}`);
          return;
        }
        if (!mountedRef.current) return;

        if (!Array.isArray(liveSt?.runningRuntimes)) {
          failPreflight('无法确认 Steam 和 SteamVR 的运行状态，已中止刷写。');
          return;
        }
        const approvedRuntimes = approval?.approvedRuntimes ?? [];
        const block = flashPreflightBlock(approval?.status ?? checked, liveSt, approvedRuntimes);
        if (block) {
          failPreflight(block);
          return;
        }
        const activeRuntimes = liveSt.runningRuntimes;
        if (isInstalledDriverOutdated(liveSt, appVersionRef.current || liveSt.version) &&
            approval?.syncDriverRoot !== liveSt.steamvrRoot) {
          failPreflight('定位驱动状态已变化，请重新确认驱动更新和刷写');
          return;
        }
        const needsClose =
          approvedRuntimes.length > 0 ||
          activeRuntimes.length > 0 ||
          steamvrRunningRef.current ||
          telemetryConnectedRef.current;

        if (needsClose) {
          const procLabel = activeRuntimes.length > 0 ? activeRuntimes.join('、') : 'SteamVR';
          pushPreLog(`[前置检查] 检测到 ${procLabel} 正在运行，正在强制结束...`);
          setJobStatus({
            running: true,
            finished: false,
            ok: false,
            progress: 0.06,
            statusText: '正在强制结束 Steam / SteamVR...',
            error: '',
            logs: [...preflightLogs],
          });

          try {
            await callBridge('runtimes.close', { approvedRuntimes: liveSt.runtimeIds ?? activeRuntimes });
          } catch (err) {
            failPreflight(`强制结束 Steam / SteamVR 失败：${formatBridgeError(err)}`);
            return;
          }

          await new Promise((resolve) => window.setTimeout(resolve, 350));
          if (!mountedRef.current) return;

          const afterSt = await refreshInstallerStatus();
          if (!mountedRef.current) return;

          if (!Array.isArray(afterSt?.runningRuntimes)) {
            failPreflight('无法确认 Steam 和 SteamVR 已退出，已中止刷写。');
            return;
          }
          const remaining = afterSt.runningRuntimes;
          if (remaining.length > 0) {
            failPreflight(
              `以下进程未能强制结束：${remaining.join('、')}。请手动完全退出 Steam / SteamVR（或以管理员身份运行 XJBHouse）后重试`,
            );
            return;
          }
          const changed = flashPreflightBlock(liveSt, afterSt);
          if (changed) {
            failPreflight(changed);
            return;
          }
          liveSt = afterSt;
          pushPreLog('[前置检查] Steam / SteamVR 已强制结束');
        }

        // Pre-flash driver sync
        const st = liveSt;
        if (st?.installed) {
          const curAppVer = appVersionRef.current || st.version || '1.3.6.05';
          if (isInstalledDriverOutdated(st, curAppVer)) {
            if (approval?.syncDriverRoot !== st.steamvrRoot) {
              failPreflight('定位驱动状态已变化，请重新确认驱动更新和刷写');
              return;
            }
            if (!st.steamvrValid || !st.steamvrRoot?.trim()) {
              failPreflight(
                '找不到 SteamVR 安装目录。请回到「驱动安装」，点「浏览」选择 SteamVR 文件夹后重试。',
              );
              return;
            }
            if (!st.packageHasDriver) {
              failPreflight(
                '安装包中缺少新版 XJB 定位驱动，已停止刷写。请完整解压 XJBHouse 安装包后再试。',
              );
              return;
            }
            const targetVerTag = formatVersionTag(curAppVer);
            const fromTag = st.installedVersion?.trim()
              ? formatVersionTag(st.installedVersion)
              : '旧版';
            const reasonText = `${fromTag} → ${targetVerTag}`;
            pushPreLog(`[前置检查] 检测到 SteamVR 定位驱动需同步（${reasonText}），正在更新驱动...`);
            setJobStatus({
              running: true,
              finished: false,
              ok: false,
              progress: 0.08,
              statusText: '正在更新 XJB 定位驱动…',
              error: '',
              logs: [...preflightLogs],
            });

            const installRes = await callBridge<{ logs?: string[]; status?: InstallerStatus }>(
              'installer.install',
              { steamvr: st.steamvrRoot },
            );
            if (!mountedRef.current) return;
            if (Array.isArray(installRes?.logs)) {
              const cleanLines = installRes.logs.map((l) => (l ?? '').trim()).filter(Boolean);
              preflightLogs.push(...cleanLines);
              appendLocalLogs('info', cleanLines);
            }

            const verifiedSt = await refreshInstallerStatus();
            if (!mountedRef.current) return;
            const verifyErr = flashAfterUpdateBlock(st, verifiedSt, curAppVer);
            if (verifyErr) {
              failPreflight(verifyErr);
              return;
            }
            pushPreLog(`[前置检查] SteamVR 定位驱动已同步至 ${targetVerTag}`);
          }
        }
      }

      const effectiveParams = liveSt ? { ...params, steamvr: liveSt.steamvrRoot } : params;

      const showJob = (next: JobStatus) => {
        if (!mountedRef.current || !openRef.current) return;
        setClosingForFlash(false);
        setJobStatus(preflightLogs.length ? { ...next, logs: [...preflightLogs, ...next.logs] } : next);
      };
      const snap = await hardwareJobs.run(() => callBridge<JobStatus>(method, effectiveParams), showJob);
      if (!mountedRef.current || !openRef.current) return;
      const summary = snap.ok && method === 'firmware.flash_dongle_existing'
        ? '接收器 · ' + (snap.statusText || '任务结束') + '。' + RECEIVER_UPDATE_CHECK
        : snap.ok && method === 'firmware.flash_wired'
          ? 'USB 刷写任务已结束。请拔下数据线并打开设备电源，在「无线配对」中确认设备是否在线。'
          : snap.statusText;
      showJob({ ...snap, statusText: summary });
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      appendLocalLogs(snap.ok ? 'info' : 'error', snap.logs);
      if (snap.ok) {
        toastRef.current(snap.statusText || '任务已结束，请在向导中查看结果。');
        pushLocalLogRef.current('info', snap.statusText || '向导刷写任务已完成');
      } else {
        const msg = snap.error || snap.statusText || '刷写任务失败';
        toastRef.current(msg, true);
        pushLocalLogRef.current('error', msg);
      }
      void scanHardware(stepRef.current === 'radio').finally(() => {
        if (mountedRef.current && !flashBusyRef.current) {
          void refreshDongles();
        }
      });
    } catch (e) {
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      if (!mountedRef.current) return;
      setClosingForFlash(false);
      const msg = formatBridgeError(e);
      setJobStatus((prev) => ({
        running: false,
        finished: false,
        ok: false,
        progress: prev?.progress ?? 0,
        statusText: msg,
        error: msg,
        logs: [...(prev?.logs ?? preflightLogs), `错误: ${msg}`],
      }));
      toastRef.current(msg, true);
      pushLocalLogRef.current('error', msg);
    }
  };

  const startJob = async (method: string, params: Record<string, unknown>) => {
    if (jobStartLockRef.current || flashBusyRef.current || pendingSteamvrJob || installerBusy || closingRuntimes) return;
    jobStartLockRef.current = true;
    flashBusyRef.current = true;
    setCheckingFlash(true);
    let launch: InstallerStatus | null = null;
    try {
      const live = await refreshInstallerStatus();
      if (!mountedRef.current || !openRef.current) return;
      const block = flashPreflightBlock(installerStatus, live, live?.runtimeIds ?? live?.runningRuntimes);
      if (!live || block) {
        toastRef.current(block, true);
        pushLocalLogRef.current('warn', block);
        return;
      }
      const running = live.runningRuntimes;
      const needsClose = running.length > 0 || steamvrRunningRef.current || telemetryConnectedRef.current;
      const willSyncDriver = isInstalledDriverOutdated(live, appVersionRef.current || live.version);
      if (needsClose || willSyncDriver) {
        setPendingSteamvrJob({
          method,
          params,
          status: live,
          approvedRuntimes: live.runtimeIds ?? running,
          runtimes: running.length || !needsClose ? running : ['SteamVR'],
          syncDriverRoot: willSyncDriver ? live.steamvrRoot : null,
        });
        return;
      }
      launch = live;
    } finally {
      setCheckingFlash(false);
      if (!launch) {
        jobStartLockRef.current = false;
        flashBusyRef.current = false;
      }
    }
    await invokeJobNow(method, params, null, launch);
  };

  const handleCloseRuntimes = async () => {
    setClosingRuntimes(true);
    try {
      const approval = await closeConfirmation.ask('close');
      if (!approval?.approvedRuntimes.length) return;
      await callBridge('runtimes.close', { approvedRuntimes: approval.approvedRuntimes });
      toast('已发送关闭请求，正在检查 Steam 和 SteamVR 是否已退出');
      pushLocalLog('info', '通过配置向导关闭 Steam 和 SteamVR');
    } catch (e) {
      toast(String(e), true);
    } finally {
      setClosingRuntimes(false);
      await refreshInstallerStatus();
    }
  };

  const handleApplySteamvrPath = async () => {
    const nextPath = steamvrDraft.trim();
    if (!nextPath) return;
    try {
      const saved = await callBridge<InstallerStatus>('installer.set_steamvr', { steamvr: nextPath });
      setSteamvrDraft(saved.steamvrRoot);
      await checkDriver();
      toast('SteamVR 目录已更新');
    } catch (e) {
      toast(String(e), true);
    }
  };

  const handleInstallDriver = async () => {
    if (!installerStatus || pathEdited || driverCheckFailed || checkingDriver) return;
    setInstallerBusy(true);
    setInstallerLogs(['正在安装 XJB 定位驱动…']);
    try {
      const res = await callBridge<{ logs: string[]; status: InstallerStatus }>(
        'installer.install',
        { steamvr: installerStatus.steamvrRoot },
      );
      const lines = res.logs?.length ? res.logs : ['XJB 定位驱动安装完成'];
      setInstallerLogs(lines);
      pushLocalLog('info', lines.join(' | '));
      const status = await checkDriver();
      const driver = driverSetup(status, appVersion);
      if (driver.ready) setShowReinstall(false);
      toast(driver.ready ? 'XJB 定位驱动已就绪，重启 SteamVR 后生效' : driver.hint, !driver.ready);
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

  const resetStepTransientState = () => {
    setJobStatus(null);
    setDfuBoardConfirm(false);
    setBsConfirm(false);
  };

  const goToStep = (target: ActiveStepId) => {
    if (flashBusyRef.current || busy) return;
    const targetIdx = activeSteps.indexOf(target);
    if (targetIdx === -1 || target === step) return;
    stepDirRef.current = targetIdx >= currentStepIdx ? 1 : -1;
    resetStepTransientState();
    setStep(target);
  };

  const goNext = () => {
    if (flashBusyRef.current) return;
    const next = activeSteps[currentStepIdx + 1];
    if (next) {
      stepDirRef.current = 1;
      resetStepTransientState();
      setStep(next);
    }
  };

  const goPrev = () => {
    if (flashBusyRef.current) return;
    const prev = activeSteps[currentStepIdx - 1];
    if (prev) {
      stepDirRef.current = -1;
      resetStepTransientState();
      setStep(prev);
    }
  };

  const selectBoard = (nextId: number) => {
    if (nextId === selectedBoardId) return;
    setBoardDir(getBoardOrderIndex(nextId) >= getBoardOrderIndex(selectedBoardId) ? 1 : -1);
    setSelectedBoardId(nextId);
    setDfuBoardConfirm(false);
  };

  const selectedBoardInfo: BoardGuideInfo | undefined = useMemo(() => {
    const live = (fwScan?.boards ?? []).find((b) => b && b.id === selectedBoardId && !b.indexRadio);
    if (live) {
      return {
        id: live.id,
        display: live.display,
        soc: live.soc,
        bootloader: live.bootloader,
        dfuByPads: live.dfuByPads,
      };
    }
    const fallback = QUICK_BOARD_META.find((m) => m.id === selectedBoardId);
    if (!fallback) return undefined;
    return {
      id: fallback.id,
      display: fallback.display,
      soc: fallback.soc,
      bootloader: fallback.bootloader,
      dfuByPads: fallback.dfuByPads,
    };
  }, [fwScan?.boards, selectedBoardId]);

  const targetDongle = useMemo(() => {
    if (dongles.length === 0) return null;
    if (pairDongleSerial) {
      const found = dongles.find((d) => d.serial === pairDongleSerial);
      if (found) return found;
    }
    return dongles.find((d) => d.role === 'main') ?? dongles[0];
  }, [dongles, pairDongleSerial]);

  const st = driverCheckFailed ? null : installerStatus;
  const stRunningRuntimes = st?.runningRuntimes ?? [];
  const hasRunning = stRunningRuntimes.length > 0;
  const driver = driverSetup(st, appVersion);
  const driverReady = !checkingDriver && driver.ready;
  const showDriverActions = !checkingDriver && (!driver.ready || showReinstall);
  const driverLabel = checkingDriver ? '检测中' : driverCheckFailed ? '检测失败' : driver.label;

  const totalPaired = dongles.reduce((acc, d) => acc + (d.paired ?? 0), 0);
  const totalJoined = dongles.reduce((acc, d) => acc + (d.joined ?? 0), 0);
  const pathEdited = steamvrDraft.trim() !== (installerStatus?.steamvrRoot ?? '');
  const driverHint = checkingDriver ? '正在检查驱动和 SteamVR 文件夹…'
    : driverCheckFailed ? '无法读取驱动状态。请点「重新检测」，若仍失败，请检查软件包是否已完整解压。'
    : pathEdited ? '路径尚未应用。请填写 SteamVR 目录后点击「应用」，或用「浏览」选择目录。'
    : st?.steamvrValid && !st.packageHasDriver && !driverReady ? '安装包缺少定位驱动。请完整解压 XJBHouse 安装包后再试。'
    : driverReady && showReinstall ? '仅在排查问题时重装。如需卸载 XJB 驱动，请到「驱动」页点「恢复原厂驱动」。'
    : driver.hint;
  const busy = flashBusy || checkingFlash || installerBusy || closingRuntimes;
  const flashBlock = driverCheckFailed
    ? '无法确认驱动状态，请先回到「驱动安装」重新检测。'
    : flashDriverBlock(st);
  const flashDisabled = busy || Boolean(flashBlock);
  const pairingPending = wirelessMode === 'doorman' && (dongles.length === 0 || !totalPaired);

  const closeGuide = (reason: GuideExit) => {
    if (!open) return;
    if (flashBusyRef.current || busy) {
      toastRef.current('正在执行硬件或驱动操作，请等待完成后再关闭向导', true);
      return;
    }
    onClose(reason);
  };
  const handleRequestDismiss = () => closeGuide('later');

  if (!rendered) {
    return null;
  }

  return (
    <Dialog open={rendered} onClose={handleRequestDismiss} className="fixed inset-0 z-50 text-zinc-900 scheme-light dark:text-zinc-100 dark:scheme-dark">
      <DialogBackdrop
        ref={backdropRef}
        className={`fixed inset-0 bg-zinc-950/50 backdrop-blur-sm data-closed:pointer-events-none dark:bg-black/70 ${
          open ? '' : 'pointer-events-none'
        }`}
      />

      <div
        className={`fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 ${
          open ? '' : 'pointer-events-none'
        }`}
      >
        <DialogPanel
          ref={setPanelEl}
          className="glass-modal flex h-[min(640px,88vh)] w-full max-w-[820px] flex-col overflow-hidden rounded-2xl shadow-2xl will-change-transform dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]"
        >
          <div ref={setContentEl} className="flex min-h-0 flex-1 flex-row">
            {/* ==================== LEFT SIDEBAR ==================== */}
            <aside className="flex w-52 shrink-0 flex-col justify-between border-r border-zinc-900/[0.07] bg-zinc-900/[0.02] dark:border-white/[0.07] dark:bg-white/[0.015]">
              <div>
                <div className="flex items-center gap-2.5 px-5 pt-5 pb-4">
                  <PixelBrandMark className="size-6 shrink-0" />
                  <DialogTitle className="text-[14px] font-bold tracking-tight text-zinc-900 dark:text-white">
                    {tr(firstRun ? '首次配置向导' : '配置向导')}
                  </DialogTitle>
                </div>

                <nav aria-label={tr('引导步骤')} className="px-3">
                  <div ref={stepNavListRef} className="relative flex flex-col gap-1">
                    <div
                      ref={stepNavPillRef}
                      aria-hidden="true"
                      className="xjb-sliding-pill xjb-nav-pill rounded-xl after:hidden"
                      style={{ opacity: 0 }}
                    />
                    {activeSteps.map((sid, idx) => {
                      const isCurrent = sid === step;
                      return (
                        <button
                          key={sid}
                          ref={(el) => {
                            stepNavBtnRefs.current[sid] = el;
                          }}
                          type="button"
                          aria-current={isCurrent ? 'step' : undefined}
                          disabled={busy && !isCurrent}
                          onClick={() => goToStep(sid)}
                          className={`relative z-1 flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] transition-colors duration-150 disabled:pointer-events-none disabled:opacity-45 ${
                            isCurrent
                              ? 'xjb-nav-tab-selected font-semibold'
                              : 'font-medium text-zinc-600 hover:bg-zinc-900/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.04] dark:hover:text-zinc-200'
                          }`}
                        >
                          <span
                            className={`flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-[11px] font-semibold transition-colors ${
                              isCurrent
                                ? 'bg-white/20 text-current dark:bg-white/15 dark:xjb-accent-text'
                                : 'bg-zinc-900/[0.05] text-zinc-600 dark:bg-white/[0.06] dark:text-zinc-300'
                            }`}
                          >
                            {idx + 1}
                          </span>
                          <span className="truncate">{tr(STEP_META[sid].navLabel)}</span>
                        </button>
                      );
                    })}
                  </div>
                </nav>
              </div>

              <div className="border-t border-zinc-900/[0.06] px-4 py-3.5 text-xs dark:border-white/[0.06]">
                <button
                  type="button"
                  disabled={busy}
                  title={tr(firstRun ? '以后仍可从主窗口右上角打开向导' : '关闭向导，下次正常启动时自动打开')}
                  onClick={() => closeGuide(firstRun ? 'dismissed' : 'remind')}
                  className="w-full cursor-pointer rounded-lg px-2 py-1.5 text-left font-medium text-zinc-600 hover:bg-zinc-900/[0.05] disabled:opacity-40 dark:text-zinc-300 dark:hover:bg-white/[0.06]"
                >
                  {tr(firstRun ? '跳过向导，不再弹出' : '下次启动显示向导')}
                </button>
              </div>
            </aside>

            {/* ==================== RIGHT WORKSPACE ==================== */}
            <div className="flex min-w-0 flex-1 flex-col">
              {/* Consistent Step Header */}
              <header
                className={`flex shrink-0 items-center justify-between gap-4 px-6 ${
                  step === 'hello'
                    ? 'pt-4 pb-1'
                    : 'border-b border-zinc-900/[0.07] pt-5 pb-3.5 dark:border-white/[0.07]'
                }`}
              >
                <div className="min-w-0">
                  {step !== 'hello' && (
                    <h2 className="text-[15px] font-bold tracking-tight text-zinc-900 dark:text-white">
                      {tr(stepMeta.title)}
                    </h2>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {step === 'driver' && (
                    <HButton
                      variant="secondary"
                      size="xs"
                      disabled={busy || checkingDriver}
                      onClick={() => void checkDriver()}
                    >
                      <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                      {tr('重新检测')}
                    </HButton>
                  )}

                  {(step === 'dongle' || step === 'radio') && (
                    <>
                      {hasRunning && (
                        <HButton
                          variant="amber"
                          size="xs"
                          disabled={closingRuntimes || flashBusy}
                          onClick={() => void handleCloseRuntimes()}
                        >
                          {tr(closingRuntimes ? '关闭中...' : '关闭 Steam 和 SteamVR')}
                        </HButton>
                      )}
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={scanningHw || flashBusy}
                        onClick={() => void scanHardware(step === 'radio')}
                      >
                        <ArrowPathIcon
                          className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                            scanningHw ? 'animate-spin' : ''
                          }`}
                        />
                        {tr('扫描')}
                      </HButton>
                    </>
                  )}

                  {step === 'pair' && (
                    <HButton
                      variant="secondary"
                      size="xs"
                      disabled={pairingBusy}
                      onClick={() => void refreshDongles()}
                    >
                      <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                      {tr('刷新')}
                    </HButton>
                  )}

                  <button
                    type="button"
                    aria-label={tr('关闭向导')}
                    title={tr(busy ? '操作进行中，暂时无法关闭' : firstRun ? '暂时关闭，下次启动再看' : '关闭向导')}
                    disabled={busy}
                    onClick={handleRequestDismiss}
                    className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-30 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                  >
                    <XMarkIcon className="size-4" />
                  </button>
                </div>
              </header>

              {/* Step Content Canvas */}
              <div
                ref={scrollBodyRef}
                className={`min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-4 ${
                  step === 'hello' ? 'flex flex-col' : ''
                }`}
              >
                <div
                  ref={stepContentRef}
                  className={
                    step === 'hello'
                      ? 'flex flex-1 flex-col items-center justify-center'
                      : 'space-y-4'
                  }
                >
                  {/* ==================== 1. HELLO ==================== */}
                  {step === 'hello' && (
                    <div className="flex w-full max-w-[33rem] flex-col items-center gap-2.5 text-center">
                      <div className="flex items-center gap-3">
                        <PixelBrandMark className="size-10 shrink-0" />
                        <h2 className="text-xl font-bold tracking-tight">{tr('欢迎使用 XJBHouse')}</h2>
                      </div>
                      <LanguagePicker welcome />
                      <p className="text-sm text-zinc-600 dark:text-zinc-300">{tr('先检查 XJB 定位驱动，再选择接收器。')}</p>
                      <div className="w-full divide-y divide-zinc-900/10 rounded-xl bg-zinc-900/[0.035] px-4 text-left text-[13px] leading-relaxed dark:divide-white/10 dark:bg-white/[0.045]">
                        <p className="py-2">
                          <strong className="mr-2">{tr('原装接收器')}</strong>
                          {tr('Index 内置或 Vive 原装接收器无需刷写固件。')}
                        </p>
                        <p className="py-2">
                          <strong className="mr-2">{tr('Doorman 接收器')}</strong>
                          {tr('可在此更新固件。已刷好固件可直接配对。')}
                        </p>
                      </div>
                      <section className="w-full space-y-1 text-left text-[13px] leading-5 text-zinc-700 dark:text-zinc-200">
                        <h3 className="font-bold text-zinc-900 dark:text-white">{tr('免责声明')}</h3>
                        <p>{tr('XJBHouse 是遵循 MIT 许可的免费开源社区工具，与 Valve 和 HTC 官方无关联。')}</p>
                        <p>{tr('仅查看向导不会退出游戏或刷写设备。刷写前请核对硬件型号，刷写期间请勿拔线、断电或启动 SteamVR，否则设备可能无法启动。')}</p>
                      </section>
                    </div>
                  )}

                  {/* ==================== 2. DRIVER (Merged Check + Install) ==================== */}
                  {step === 'driver' && (
                    <div className="space-y-3.5">
                      <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                        {/* Row 1: 3-item inline environment check */}
                        <div className="grid grid-cols-3 divide-x divide-zinc-900/[0.06] dark:divide-white/[0.07]">
                          <div className="px-4 py-3">
                            <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                              {tr('SteamVR 目录')}
                            </div>
                            <div className="mt-1.5">
                              {!st ? (
                                <HBadge tone="zinc">{tr(checkingDriver ? '检测中' : '未知')}</HBadge>
                              ) : st.steamvrValid ? (
                                <HBadge tone="emerald" dot>
                                  {tr('已找到')}
                                </HBadge>
                              ) : (
                                <HBadge tone="rose" dot>
                                  {tr('未找到')}
                                </HBadge>
                              )}
                            </div>
                          </div>

                          <div className="px-4 py-3">
                            <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                              {tr('定位驱动')}
                            </div>
                            <div className="mt-1.5 flex items-center gap-1.5">
                              <HBadge tone={driverReady ? 'emerald' : checkingDriver ? 'zinc' : 'amber'} dot>
                                {tr(driverLabel)}
                              </HBadge>
                              {st?.installed && st.installedVersion && (
                                <span className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                                  {formatVersionTag(st.installedVersion)}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="px-4 py-3">
                            <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                              Steam / SteamVR
                            </div>
                            <div className="mt-1.5 flex items-center justify-between gap-1.5">
                              {!st ? (
                                <HBadge tone="zinc">{tr(checkingDriver ? '检测中' : '未知')}</HBadge>
                              ) : stRunningRuntimes.length === 0 ? (
                                <HBadge tone="emerald" dot>
                                  {tr('已关闭')}
                                </HBadge>
                              ) : (
                                <HBadge tone="amber" dot>
                                  {tr('运行中')}
                                </HBadge>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Row 2: SteamVR directory picker */}
                        <div className="space-y-1.5 px-4 py-3.5">
                          <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                            {tr('SteamVR 安装路径')}
                          </label>
                          <div className="flex items-center gap-2">
                            <HInput
                              mono
                              value={steamvrDraft}
                              onChange={setSteamvrDraft}
                              placeholder={tr('请选择或输入 SteamVR 目录')}
                              className="min-w-0 flex-1"
                            />
                            {pathEdited && (
                              <HButton
                                variant="secondary"
                                size="sm"
                                disabled={busy || !steamvrDraft.trim()}
                                onClick={() => void handleApplySteamvrPath()}
                              >
                                {tr('应用')}
                              </HButton>
                            )}
                            <HButton
                              variant="secondary"
                              size="sm"
                              disabled={installerBusy}
                              onClick={async () => {
                                try {
                                  const res = await callBridge<
                                    InstallerStatus & { cancelled?: boolean }
                                  >('installer.pick_steamvr');
                                  if (!res.cancelled) {
                                    setSteamvrDraft(res.steamvrRoot);
                                    await checkDriver();
                                  }
                                } catch (e) {
                                  toast(String(e), true);
                                }
                              }}
                            >
                              <FolderOpenIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                              {tr('浏览')}
                            </HButton>
                          </div>
                        </div>

                        <div className="space-y-2.5 bg-zinc-900/[0.02] px-4 py-3 text-xs leading-relaxed dark:bg-white/[0.015]">
                          <p role="status" className={driverReady && !pathEdited
                            ? 'text-emerald-800 dark:text-emerald-300'
                            : 'text-zinc-700 dark:text-zinc-300'}>
                            {tr(driverHint)}
                          </p>
                          {hasRunning && showDriverActions && (
                            <p className="font-medium text-amber-800 dark:text-amber-300">
                              {tr('请先保存游戏并退出 Steam 和 SteamVR，再点「重新检测」。强制关闭会让当前 VR 游戏退出。')}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            {driverReady && !pathEdited && (
                              <HButton variant="secondary" size="xs" disabled={busy}
                                onClick={() => setShowReinstall(value => !value)}>
                                {tr(showReinstall ? '收起选项' : '重装选项')}
                              </HButton>
                            )}
                            {hasRunning && showDriverActions && (
                              <HButton
                                variant="amber"
                                size="xs"
                                disabled={busy || checkingDriver}
                                onClick={() => void handleCloseRuntimes()}
                              >
                                {tr(closingRuntimes ? '关闭中...' : '关闭 Steam 和 SteamVR')}
                              </HButton>
                            )}
                            {showDriverActions && <HButton
                              variant={driverReady ? 'secondary' : 'primary'}
                              size="sm"
                              disabled={busy || checkingDriver || pathEdited || hasRunning ||
                                !st?.steamvrValid || !st.packageHasDriver || (st.installed && !st.hasStockBackup)}
                              onClick={() => void handleInstallDriver()}
                            >
                              <BoltIcon className="size-3.5" />
                              {tr(installerBusy ? '正在安装…' : driver.action)}
                            </HButton>}
                          </div>
                        </div>
                      </div>

                      <HCollapse open={installerLogs.length > 0} unmountOnExit>
                        <div className="max-h-24 overflow-y-auto rounded-xl border border-zinc-900/[0.08] bg-zinc-50/90 p-3 font-mono text-[11.5px] leading-relaxed text-zinc-600 dark:border-white/10 dark:bg-white/[0.02] dark:text-zinc-300">
                          {installerLogs.map((line, idx) => (
                            <div key={idx}>{line}</div>
                          ))}
                        </div>
                      </HCollapse>
                    </div>
                  )}

                  {/* ==================== 3. MODE ==================== */}
                  {step === 'mode' && (
                    <div role="radiogroup" aria-label={tr('无线方案')} className="grid grid-cols-2 gap-3.5">
                      <p className="col-span-2 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
                        {tr('请选择你正在用的接收器。')}{tr(wirelessMode === 'stock'
                          ? '已选原装接收器，下一步直接检查配置。'
                          : '已选 Doorman。已刷好固件可直接点左侧「无线配对」。')}
                      </p>
                      {[
                        {
                          id: 'stock' as const,
                          title: '原装接收器',
                          badge: '免刷固件',
                          desc: '适用于 Valve Index 头显内置接收器或 HTC Vive 原装接收器。',
                          points: ['无需刷写追踪器或手柄', '配对入口在「设备」→「管理设备」'],
                        },
                        {
                          id: 'doorman' as const,
                          title: 'Doorman 方案',
                          badge: '第三方接收器',
                          desc: '如支持 Doorman 的 Holyiot 21017、ProMicro 或 SlimeVR 接收器。',
                          points: ['刷写前先核对接收器型号', '已刷好 Doorman 固件可直接配对'],
                        },
                      ].map((opt) => {
                        const selected = wirelessMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => setWirelessMode(opt.id)}
                            className={`flex cursor-pointer flex-col justify-between rounded-xl p-4 text-left transition-all duration-150 ${
                              selected
                                ? 'bg-[rgba(var(--xjb-accent-rgb),0.05)] ring-2 ring-[var(--xjb-accent)] dark:bg-[rgba(var(--xjb-accent-rgb),0.10)]'
                                : 'bg-white/75 ring-1 ring-inset ring-zinc-900/[0.09] hover:bg-zinc-50 hover:ring-zinc-900/20 dark:bg-white/[0.02] dark:ring-white/10 dark:hover:bg-white/[0.04] dark:hover:ring-white/20'
                            }`}
                          >
                            <div>
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`flex size-4 shrink-0 items-center justify-center rounded-full ring-1 ring-inset transition-colors ${
                                      selected
                                        ? 'bg-[var(--xjb-accent)] text-[var(--xjb-accent-fg)] ring-[var(--xjb-accent)]'
                                        : 'bg-transparent text-transparent ring-zinc-900/25 dark:ring-white/25'
                                    }`}
                                  >
                                    <CheckIcon className="size-3" />
                                  </span>
                                  <span className="text-sm font-bold text-zinc-900 dark:text-white">
                                    {tr(opt.title)}
                                  </span>
                                </div>
                                <HBadge tone="zinc">{tr(opt.badge)}</HBadge>
                              </div>

                              <p className="mt-2.5 text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                                {tr(opt.desc)}
                              </p>
                            </div>

                            <ul className="mt-4 space-y-1.5 border-t border-zinc-900/[0.06] pt-3 text-xs text-zinc-700 dark:border-white/[0.07] dark:text-zinc-300">
                              {opt.points.map((pt) => (
                                <li key={pt} className="flex items-center gap-2">
                                  <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                  <span>{tr(pt)}</span>
                                </li>
                              ))}
                            </ul>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {(step === 'dongle' || step === 'radio') && (
                    <div className="rounded-xl bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900 dark:text-amber-200">
                      {flashBlock ? (
                        <div role="alert" className="flex items-center justify-between gap-3">
                          <span>{tr(flashBlock)}</span>
                          <HButton variant="secondary" size="xs" disabled={busy} onClick={() => goToStep('driver')}>
                            {tr('检查驱动')}
                          </HButton>
                        </div>
                      ) : (
                        <>
                          {tr('刷写前请核对型号。刷写时请勿拔线、断电或启动 SteamVR。已刷好固件可点「下一步」。')}
                          {step === 'dongle' && fwScan?.doormanDongles?.some(d => d.needsUpdate) && (
                            <p className="mt-1">{tr('点「升级固件」后，软件会')}{tr(RECEIVER_UPDATE_SCOPE)}</p>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* ==================== 4. DONGLE ==================== */}
                  {step === 'dongle' && (
                    <div className="space-y-3.5">
                      {/* Compact Unified Detected Receivers List (Doorman + Convertible SlimeVR) */}
                      {((fwScan?.doormanDongles?.length ?? 0) > 0 ||
                        (fwScan?.slimevrReceivers?.length ?? 0) > 0) && (
                        <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                          {(fwScan?.doormanDongles ?? []).map((d) => (
                            <div
                              key={d.serial}
                              className="flex items-center justify-between gap-3 px-4 py-2"
                            >
                              <div className="flex min-w-0 items-center gap-2 text-xs">
                                <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                                <span className="truncate font-mono font-medium text-zinc-900 dark:text-white">
                                  {tr(d.label)}
                                </span>
                                <span className="shrink-0 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                                  {fmtFwHex(d.firmware)}
                                </span>
                              </div>
                              {d.needsUpdate ? (
                                <HButton
                                  variant="primary"
                                  size="xs"
                                  disabled={flashDisabled}
                                  onClick={() =>
                                    void startJob('firmware.flash_dongle_existing', {
                                      serial: d.serial,
                                      updateRadios: true,
                                      force: true,
                                      steamvr,
                                    })
                                  }
                                >
                                  {tr('升级固件')}
                                </HButton>
                              ) : (
                                <HBadge tone="emerald">{tr('已就绪')}</HBadge>
                              )}
                            </div>
                          ))}

                          {(fwScan?.slimevrReceivers ?? []).map((sv) => (
                            <div
                              key={`${sv.port}-${sv.serial}`}
                              className="flex items-center justify-between gap-3 px-4 py-2"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 text-xs">
                                  <HBadge tone="sky">{tr('支持转换')}</HBadge>
                                  <span className="truncate font-mono font-medium text-zinc-900 dark:text-white">
                                    {tr(sv.boardDisplay || sv.board)} · {sv.port}
                                  </span>
                                </div>
                                {!sv.supported && sv.unsupportedReason && (
                                  <div className="mt-0.5 text-[11px] text-amber-700 dark:text-amber-300">
                                    {tr(sv.unsupportedReason)}
                                  </div>
                                )}
                              </div>
                              {sv.supported ? (
                                <HButton
                                  variant="primary"
                                  size="xs"
                                  disabled={flashDisabled}
                                  onClick={() =>
                                    void startJob('firmware.flash_slimevr', {
                                      port: sv.port,
                                    })
                                  }
                                >
                                  {tr('转为 Doorman')}
                                </HButton>
                              ) : (
                                <HBadge tone="amber">{tr('暂不支持')}</HBadge>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Unified Board Selector + Schematic + Matching Bootloader Port Card */}
                      <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                        <div ref={boardPicker} tabIndex={-1} className="space-y-2.5 p-3">
                          <GuideBoardPillSelector
                            selectedBoardId={selectedBoardId}
                            onSelect={selectBoard}
                            settleTick={openSettleTick}
                          />

                          {(fwScan?.boards ?? []).filter((b) => b && !b.indexRadio).length >
                            QUICK_BOARD_META.length && (
                            <div className="flex items-center gap-2 pt-0.5">
                              <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
                                {tr('更多型号')}
                              </span>
                              <HSelect
                                value={selectedBoardId}
                                options={(fwScan?.boards ?? [])
                                  .filter((b) => b && !b.indexRadio)
                                  .map((b) => ({
                                    value: b.id,
                                    label: b.display,
                                    sublabel: `${b.soc ?? ''} · ${b.bootloader === 'nordic_dfu' ? 'DFU 串口' : 'UF2 磁盘'}`,
                                  }))}
                                onChange={selectBoard}
                                className="min-w-0 flex-1"
                              />
                            </div>
                          )}
                        </div>

                        <div className="px-4 py-3.5">
                          {selectedBoardInfo ? (
                            <BoardBootloaderGuide
                              board={selectedBoardInfo}
                              transitionDir={boardDir}
                              compact
                              frameless
                            />
                          ) : (
                            <p role="status" className="text-xs text-zinc-500">
                              {tr('未识别接收器型号 #')}{selectedBoardId}{tr('，请重新选择支持的型号。')}
                            </p>
                          )}
                        </div>

                        {/* Strictly Filtered Flash Target Bar */}
                        <div className="bg-zinc-900/[0.02] px-4 py-2.5 dark:bg-white/[0.015]">
                          {(() => {
                            const isUf2Board = selectedBoardInfo?.bootloader === 'uf2';
                            const uf2List = fwScan?.uf2Drives ?? [];
                            const dfuList =
                              (fwScan?.dfuDevices?.length ?? 0) > 0
                                ? (fwScan?.dfuDevices ?? [])
                                : (fwScan?.dfuPorts ?? []).map((port) => ({
                                    port,
                                    serial: '',
                                    location: '',
                                  }));

                            if (isUf2Board) {
                              const selectedSoc = (selectedBoardInfo?.soc ?? '').toLowerCase();
                              return uf2List.length > 0 ? (
                                <div className="space-y-1.5">
                                  {uf2List.map((u) => {
                                    const socMismatch =
                                      (u.is52833 && selectedSoc.includes('52840')) ||
                                      (u.is52840 && selectedSoc.includes('52833'));
                                    const chipLabel = u.is52833
                                      ? 'nRF52833'
                                      : u.is52840
                                        ? 'nRF52840'
                                        : '';
                                    const boardHint = [u.board, u.model]
                                      .filter((s) => Boolean(s && s.trim()))
                                      .join(' · ');
                                    return (
                                      <div
                                        key={u.mount}
                                        className="flex items-center justify-between gap-2 py-0.5"
                                      >
                                        <div className="min-w-0 flex-1 space-y-0.5">
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="truncate font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                              {u.name} ({u.mount})
                                            </span>
                                            {chipLabel && (
                                              <HBadge
                                                tone={socMismatch ? 'amber' : 'sky'}
                                                className="shrink-0 font-mono text-[10px]"
                                              >
                                                {tr(chipLabel)}
                                              </HBadge>
                                            )}
                                            <HBadge tone="zinc" className="shrink-0 text-[10px]">
                                              {tr(u.softDeviceText ||
                                                (u.softDevice ? 'SoftDevice' : '无 SoftDevice'))}
                                            </HBadge>
                                          </div>
                                          {boardHint && (
                                            <div className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                                              {tr(boardHint)}
                                            </div>
                                          )}
                                          {socMismatch && (
                                            <div className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                                              {tr('芯片不匹配：该盘为')} {tr(chipLabel)}{tr('，请先在上方切换为对应的')} {tr(chipLabel)} {tr('板型')}
                                            </div>
                                          )}
                                        </div>
                                        <HButton
                                          variant="primary"
                                          size="xs"
                                          disabled={flashDisabled || !selectedBoardInfo || socMismatch}
                                          onClick={() =>
                                            void startJob('firmware.flash_dongle_uf2', {
                                              board: selectedBoardId,
                                              driveMount: u.mount,
                                            })
                                          }
                                        >
                                          {tr(socMismatch ? '芯片不匹配' : '写入 UF2')}
                                        </HButton>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : (
                                <div className="text-xs text-zinc-500 dark:text-zinc-400">
                                  {tr('暂未检测到 UF2 刷机盘，进入刷机模式后点右上角「扫描」')}
                                </div>
                              );
                            }

                            return dfuList.length > 0 ? (
                              <div className="space-y-2.5">
                                <HSwitchRow
                                  label={`DFU 无法自动识别型号，我已核对是「${selectedBoardInfo?.display ?? '所选板型'}」`}
                                  help={DFU_MODEL_HELP}
                                  accent
                                  checked={dfuBoardConfirm}
                                  onChange={setDfuBoardConfirm}
                                />
                                <div className="space-y-1.5">
                                  {dfuList.map((d) => (
                                    <div
                                      key={d.port}
                                      className="flex items-center justify-between gap-2 py-0.5"
                                    >
                                      <div className="flex min-w-0 items-center gap-2">
                                        <span className="font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                          {d.port}
                                        </span>
                                        {(d.serial || d.location) && (
                                          <span className="truncate font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                                            {d.serial || d.location}
                                          </span>
                                        )}
                                      </div>
                                      <HButton
                                        variant="primary"
                                        size="xs"
                                        disabled={flashDisabled || !selectedBoardInfo || !dfuBoardConfirm}
                                        onClick={() =>
                                          void startJob('firmware.flash_dongle_dfu', {
                                            board: selectedBoardId,
                                            port: d.port,
                                          })
                                        }
                                      >
                                        {tr('通过 DFU 刷写')}
                                      </HButton>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                                {tr('未找到 DFU 串口。请先让接收器进入刷机模式，再点右上角「扫描」。')}
                              </div>
                            );
                          })()}
                        </div>
                      </div>

                      <GuideJobProgress jobStatus={jobStatus} />
                    </div>
                  )}

                  {/* ==================== 5. RADIO ==================== */}
                  {step === 'radio' && (
                    <div className="space-y-3.5">
                      <div className="flex items-center justify-between gap-3">
                        <HSegmented<'tk' | 'basestation'>
                          value={radioSubTab}
                          items={[
                            { id: 'tk', label: '追踪器 / 手柄' },
                            { id: 'basestation', label: '1.0 基站（可选）' },
                          ]}
                          onChange={(nextTab) => {
                            setRadioSubTab(nextTab);
                            if (!flashBusyRef.current) {
                              setJobStatus(null);
                              setBsConfirm(false);
                            }
                          }}
                        />
                      </div>

                      {radioSubTab === 'tk' ? (
                        <div className="space-y-3">
                          {(() => {
                            const allWired = fwScan?.wiredDevices ?? [];
                            const bootDevices = allWired.filter((w) => Boolean(w.bootloader));
                            const normalWired = allWired.filter((w) => !w.bootloader);
                            const wand10Count = normalWired.filter(isGuideViveWand10).length;
                            const tk10Count = normalWired.filter(isGuideTracker10).length;
                            const hasDupWand10 = wand10Count > 1;
                            const hasDupTk10 = tk10Count > 1;
                            const hasSingleGen1 =
                              !hasDupWand10 && !hasDupTk10 && (wand10Count === 1 || tk10Count === 1);
                            const selectedNormal = normalWired.filter(
                              (w) => wiredSel[w.serial] ?? true,
                            );
                            const selectedBlockedByDup = selectedNormal.some(
                              (w) =>
                                (isGuideViveWand10(w) && hasDupWand10) ||
                                (isGuideTracker10(w) && hasDupTk10),
                            );

                            return (
                              <>
                                {bootDevices.length > 0 && (
                                  <div className="divide-y divide-rose-500/15 overflow-hidden rounded-xl border border-rose-500/25 bg-rose-500/[0.04] dark:divide-rose-400/15 dark:border-rose-400/25 dark:bg-rose-400/[0.06]">
                                    <div className="flex items-center justify-between gap-2 px-4 py-2.5">
                                      <div className="flex items-center gap-2">
                                        <span className="text-xs font-semibold text-rose-900 dark:text-rose-100">
                                          {tr('处于刷机模式的设备')}
                                        </span>
                                        <HBadge tone="rose" className="font-mono text-[10.5px]">
                                          {bootDevices.length} {tr('台')}
                                        </HBadge>
                                      </div>
                                      <HButton
                                        variant="danger"
                                        size="xs"
                                        disabled={flashDisabled}
                                        onClick={() =>
                                          void startJob('firmware.exit_wired_bootloader', {
                                            steamvr,
                                          })
                                        }
                                      >
                                        {tr('退出刷机模式')}
                                      </HButton>
                                    </div>
                                    <div className="divide-y divide-rose-500/10 dark:divide-rose-400/10">
                                      {bootDevices.map((w) => (
                                        <div
                                          key={`boot:${w.serial}:${w.pid}`}
                                          className="flex items-center justify-between gap-2 px-4 py-2"
                                        >
                                          <span className="truncate font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                            {w.modelName || tr('Watchman v3 设备')} · {w.serial}
                                          </span>
                                          <span className="shrink-0 font-mono text-[11px] text-rose-700 dark:text-rose-300">
                                            0x2301
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                )}

                                <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                                  <div className="flex items-center justify-between gap-2 px-4 py-2.5">
                                    <div className="flex items-center gap-2">
                                      <span className="text-xs font-semibold text-zinc-900 dark:text-white">
                                        {tr('USB 有线连接设备')}
                                      </span>
                                      <HBadge tone="zinc" className="font-mono text-[10.5px]">
                                        {tr(normalWired.length > 0 ? `${normalWired.length} 台` : '未连接')}
                                      </HBadge>
                                    </div>
                                    <HButton
                                      variant="primary"
                                      size="xs"
                                      disabled={
                                        flashDisabled ||
                                        normalWired.length === 0 ||
                                        selectedBlockedByDup
                                      }
                                      title={
                                        tr(selectedBlockedByDup
                                          ? '请只保留一台同型号的 1.0 设备，再刷写固件'
                                          : undefined)
                                      }
                                      onClick={() => {
                                        const serials = selectedNormal.map((w) => w.serial);
                                        if (serials.length === 0) {
                                          toast('请至少勾选一台有线设备', true);
                                          return;
                                        }
                                        void startJob('firmware.flash_wired', {
                                          restore: false,
                                          serials,
                                          steamvr,
                                        });
                                      }}
                                    >
                                      {tr('刷写所选设备')}
                                    </HButton>
                                  </div>

                                  {(hasDupWand10 || hasDupTk10) && (
                                    <div className="flex items-start gap-2 bg-amber-500/[0.10] px-4 py-2.5 text-[11.5px] leading-relaxed text-amber-950 dark:bg-amber-400/[0.10] dark:text-amber-100">
                                      <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                                      <div>
                                        <span className="font-bold">{tr('检测到多台 1.0 设备同时连接：')}</span>
                                        {tr('SteamVR 工具无法按序列号区分')}
                                        {tr(hasDupWand10 && hasDupTk10
                                          ? ` 1.0 手柄（${wand10Count} 支）与 1.0 追踪器（${tk10Count} 台）`
                                          : hasDupWand10
                                            ? ` VIVE 1.0 手柄（当前 ${wand10Count} 支）`
                                            : ` VIVE Tracker 1.0（当前 ${tk10Count} 台）`)}
                                        {tr('，请先拔掉多余的同型号 1.0 设备、')}<strong className="font-semibold">{tr('仅保留 1 台连接')}</strong>{tr('并点击右上角「扫描」后再刷入。')}
                                      </div>
                                    </div>
                                  )}

                                  {hasSingleGen1 && (
                                    <div className="flex items-start gap-2 bg-sky-500/[0.07] px-4 py-2 text-[11px] leading-relaxed text-zinc-700 dark:bg-sky-400/[0.08] dark:text-zinc-200">
                                      <ExclamationTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-sky-600 dark:text-sky-300" />
                                      <div>
                                        {wand10Count === 1 ? (
                                          <>
                                            <span className="font-semibold text-zinc-900 dark:text-white">
                                              {tr('1.0 手柄刷写须知：')}
                                            </span>
                                            {tr('一次只连接 1 支。刷写时手柄会重启，听到断开提示音也请勿拔线。')}
                                          </>
                                        ) : (
                                          <>
                                            <span className="font-semibold text-zinc-900 dark:text-white">
                                              {tr('1.0 追踪器刷写须知：')}
                                            </span>
                                            {tr('一次请仅连接 1 台 VIVE Tracker 1.0，刷写期间请勿拔掉 USB 数据线。')}
                                          </>
                                        )}
                                      </div>
                                    </div>
                                  )}

                                  {normalWired.length === 0 ? (
                                    <div className="space-y-1.5 px-4 py-5 text-center">
                                      <div className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                                        {tr('请用 USB 数据线将追踪器或手柄（含 1.0 / 2.0 手柄）连接电脑，再点右上角「扫描」')}
                                      </div>
                                      <div className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                                        {tr('如果扫描不到，请使用')}<strong className="font-semibold text-zinc-700 dark:text-zinc-200">{tr('带数据传输功能')}</strong>{tr('的 USB 线。纯充电线无法识别设备。1.0 设备一次只连接 1 台。')}
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="max-h-48 divide-y divide-zinc-900/[0.06] overflow-y-auto dark:divide-white/[0.07]">
                                      {normalWired.map((w) => {
                                        const on = wiredSel[w.serial] ?? true;
                                        const isWandBoot = isGuideWandBootloader(w);
                                        return (
                                          <div
                                            key={w.serial}
                                            className={`flex items-center justify-between gap-3 px-4 py-2.5 ${
                                              isWandBoot ? 'bg-amber-500/[0.05] dark:bg-amber-400/[0.06]' : ''
                                            }`}
                                          >
                                            <div className="min-w-0 flex-1">
                                              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                                {isWandBoot && (
                                                  <HBadge tone="amber" className="font-mono text-[10px]">
                                                    {tr('手柄刷机模式')}
                                                  </HBadge>
                                                )}
                                                <span className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                                  {w.modelName}
                                                </span>
                                                <HBadge tone="zinc" className="font-mono text-[10px]">
                                                  {tr(w.family === 'tracker10' ? 'nRF51 · 1.0' : 'nRF52 · 2.0')}
                                                </HBadge>
                                                <span className="shrink-0 font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                                                  {isWandBoot ? `PID ${fmtPidHexGuide(w.pid)}` : w.serial}
                                                </span>
                                              </div>
                                              {isWandBoot && (
                                                <div className="mt-0.5 text-[11px] text-amber-800 dark:text-amber-200/90">
                                                  {tr('请核对手柄后再点「刷写所选设备」。刷写期间请勿拔线。')}
                                                </div>
                                              )}
                                            </div>
                                            <ControlHelp
                                              label={`刷写有线设备 ${w.serial}`}
                                              text="打开表示选中这台设备。点击「刷写所选设备」才会开始刷写。"
                                            />
                                            <HSwitch
                                              ariaLabel={`刷写有线设备 ${w.serial}`}
                                              checked={on}
                                              onChange={(v) =>
                                                setWiredSel((prev) => ({ ...prev, [w.serial]: v }))
                                              }
                                            />
                                          </div>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              </>
                            );
                          })()}
                        </div>
                      ) : (
                        <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                          <div className="p-4">
                            <BaseStationCrpGuide frameless />
                          </div>

                          <div className="px-4 py-3">
                            <HSwitchRow
                              label={BASE_MODEL_CONFIRM}
                              help={BASE_MODEL_HELP}
                              accent
                              checked={bsConfirm}
                              onChange={setBsConfirm}
                            />
                          </div>

                          <div className="bg-zinc-900/[0.02] px-4 py-2.5 dark:bg-white/[0.015]">
                            {(fwScan?.baseStations?.length ?? 0) > 0 ? (
                              <div className="space-y-1.5">
                                {(fwScan?.baseStations ?? []).map((d) => (
                                  <div
                                    key={d.mount}
                                    className="flex flex-wrap items-center justify-between gap-2 py-0.5"
                                  >
                                    <span className="truncate font-mono text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                      {d.name} ({d.mount})
                                      {d.usbSerial || d.usbPort
                                        ? ` · ${d.usbSerial || d.usbPort}`
                                        : ''}
                                    </span>
                                    <div className="flex items-center gap-1.5">
                                      <HButton
                                        variant="primary"
                                        size="xs"
                                        disabled={flashDisabled || !bsConfirm || !fwScan?.hasLhbsImage}
                                        title={
                                          tr(!bsConfirm
                                            ? BASE_CONFIRM_REQUIRED
                                            : !fwScan?.hasLhbsImage
                                              ? '未找到软件随附的四基站固件，请检查安装包是否完整'
                                              : undefined)
                                        }
                                        onClick={() =>
                                          void startJob('firmware.flash_basestation', {
                                            restore: false,
                                            driveMount: d.mount,
                                            steamvr,
                                          })
                                        }
                                      >
                                        {tr('刷入四基站固件')}
                                      </HButton>
                                      <HButton
                                        variant="secondary"
                                        size="xs"
                                        disabled={
                                          flashDisabled || !bsConfirm || !fwScan?.hasStockBaseImage
                                        }
                                        title={
                                          tr(!bsConfirm
                                            ? BASE_CONFIRM_REQUIRED
                                            : !fwScan?.hasStockBaseImage
                                              ? '未在本地 SteamVR 目录找到原厂 1.0 基站固件'
                                              : undefined)
                                        }
                                        onClick={() =>
                                          void startJob('firmware.flash_basestation', {
                                            restore: true,
                                            driveMount: d.mount,
                                            steamvr,
                                          })
                                        }
                                      >
                                        {tr('还原原厂')}
                                      </HButton>
                                    </div>
                                  </div>
                                ))}
                                {!bsConfirm ? (
                                  <div className="text-[11px] text-amber-700 dark:text-amber-300">
                                    {tr(BASE_CONFIRM_REQUIRED)}
                                  </div>
                                ) : !fwScan?.hasStockBaseImage ? (
                                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                                    {tr('未找到原厂 1.0 固件，暂时无法还原。')}
                                  </div>
                                ) : null}
                              </div>
                            ) : (
                              <div className="text-xs text-zinc-500 dark:text-zinc-400">
                                {tr('暂未检测到 CRP DISABLD 刷机盘，按上方步骤操作后点右上角「扫描」')}
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      <GuideJobProgress jobStatus={jobStatus} />
                    </div>
                  )}

                  {/* ==================== 6. PAIR ==================== */}
                  {step === 'pair' && (
                    <div className="space-y-3.5">
                      <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                        {/* Receiver Status Row */}
                        <div className="flex items-center justify-between gap-3 px-4 py-3">
                          {targetDongle ? (
                            <>
                              <div className="flex min-w-0 items-center gap-2.5">
                                {dongles.length > 1 ? (
                                  <HSelect
                                    value={targetDongle.serial}
                                    options={dongles.map((d) => ({
                                      value: d.serial,
                                      label: `${d.boardName} · ${d.serial}`,
                                    }))}
                                    onChange={setPairDongleSerial}
                                    className="w-68"
                                  />
                                ) : (
                                  <span className="truncate text-xs font-semibold text-zinc-900 dark:text-white">
                                    {targetDongle.boardName} ({targetDongle.serial})
                                  </span>
                                )}
                                <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">
                                  {tr('已配对')} {targetDongle.paired} {tr('· 在线')} {targetDongle.joined}
                                </span>
                              </div>
                              <HBadge tone={targetDongle.pairing ? 'amber' : 'emerald'} dot>
                                {tr(targetDongle.pairing ? '配对中' : '在线')}
                              </HBadge>
                            </>
                          ) : (
                            <>
                              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                                {tr('请接入 Doorman 接收器，再点右上角「刷新」。')}
                              </span>
                              <button
                                type="button"
                                onClick={() => goToStep('dongle')}
                                className="cursor-pointer text-xs font-semibold text-zinc-900 hover:underline dark:text-zinc-200"
                              >
                                {tr('检查接收器 →')}
                              </button>
                            </>
                          )}
                        </div>

                        {/* Pair Action */}
                        <div className="p-4">
                          <HButton
                            variant={targetDongle?.pairing ? 'amber' : 'primary'}
                            className="w-full"
                            disabled={!targetDongle || pairingBusy}
                            onClick={async () => {
                              if (!targetDongle) return;
                              setPairingBusy(true);
                              try {
                                if (targetDongle.pairing) {
                                  await callBridge('dongles.stop_pair', {
                                    serial: targetDongle.serial,
                                    seconds: 30,
                                    slot: -1,
                                  });
                                  toast('已停止配对');
                                } else {
                                  await callBridge('dongles.pair', {
                                    serial: targetDongle.serial,
                                    seconds: 30,
                                    slot: -1,
                                  });
                                  toast('已开始配对，请在 30 秒内让设备进入配对模式');
                                }
                                await refreshDongles();
                              } catch (e) {
                                toast(String(e), true);
                              } finally {
                                setPairingBusy(false);
                              }
                            }}
                          >
                            <WifiIcon className="size-4" />
                            {tr(targetDongle?.pairing ? '停止配对' : '开始配对（30 秒）')}
                          </HButton>

                          <div className="mt-3.5 grid grid-cols-2 gap-3">
                            <div className="rounded-lg bg-zinc-900/[0.03] px-3 py-2.5 dark:bg-white/[0.03]">
                              <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                                {tr('追踪器 (Tracker)')}
                              </div>
                              <div className="mt-0.5 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                                {tr('长按电源键直至指示灯蓝闪')}
                              </div>
                            </div>
                            <div className="rounded-lg bg-zinc-900/[0.03] px-3 py-2.5 dark:bg-white/[0.03]">
                              <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                                {tr('手柄 (Index / Vive)')}
                              </div>
                              <div className="mt-0.5 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                                {tr('同按系统键 + B（或菜单键）至蓝闪')}
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* ==================== 7. DONE ==================== */}
                  {step === 'done' && (
                    <div className="space-y-3.5">
                      <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                        <div className="flex items-center justify-between px-4 py-3 text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">{tr('XJB 定位驱动')}</span>
                          <HBadge tone={driverReady ? 'emerald' : 'amber'} dot>
                            {tr(driverLabel)}
                          </HBadge>
                        </div>
                        <div className="flex items-center justify-between px-4 py-3 text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">{tr('无线连接方案')}</span>
                          <span className="font-semibold text-zinc-900 dark:text-white">
                            {tr(wirelessMode === 'doorman' ? 'Doorman 方案' : '原装接收器')}
                          </span>
                        </div>
                        <div className="flex items-center justify-between px-4 py-3 text-xs">
                          <span className="text-zinc-500 dark:text-zinc-400">{tr('接收器与配对')}</span>
                          <span className="font-medium text-zinc-800 dark:text-zinc-200">
                            {tr(wirelessMode === 'stock'
                              ? '使用原装接收器'
                              : dongles.length > 0
                                ? '接收器 ' + dongles.length + ' 台 · 已配对 ' + totalPaired + ' 台 · 在线 ' + totalJoined + ' 台'
                                : '暂未检测到在线接收器')}
                          </span>
                        </div>
                      </div>

                      {!driverReady && !checkingDriver && (
                        <div className="flex items-center justify-between gap-3 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                          <span>{tr('定位驱动尚未确认就绪，请返回「驱动安装」检查。')}</span>
                          <HButton size="xs" variant="secondary" onClick={() => goToStep('driver')}>{tr('检查驱动')}</HButton>
                        </div>
                      )}
                      {pairingPending && (
                        <div className="flex items-center justify-between gap-3 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                          <span>{tr('未检测到配对记录。请接入 Doorman 接收器，再点「检查配对」。')}</span>
                          <HButton size="xs" variant="secondary" onClick={() => goToStep('pair')}>{tr('检查配对')}</HButton>
                        </div>
                      )}
                      <div className="rounded-xl bg-zinc-900/[0.03] px-4 py-3 text-xs leading-relaxed text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-white/[0.025] dark:text-zinc-400 dark:ring-white/[0.07]">
                        {tr('安装或更新驱动后，请重启 SteamVR。到「设备」页检查设备是否在线。如需配对，请打开「管理设备」→「无线配对」。')}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Clean Sticky Footer */}
              <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-zinc-900/[0.07] bg-zinc-900/[0.015] px-6 py-3.5 dark:border-white/[0.07] dark:bg-white/[0.01]">
                <span className="font-mono text-xs tabular-nums text-zinc-400 dark:text-zinc-500">
                  {tr('步骤')} {currentStepIdx + 1} / {activeSteps.length}
                </span>

                <div className="flex items-center gap-2">
                  {firstRun && (step === 'hello' || step === 'done') && (
                    <HButton size="sm" variant="secondary" disabled={busy} onClick={handleRequestDismiss}>
                      {tr('下次启动再看')}
                    </HButton>
                  )}
                  {currentStepIdx > 0 && <HButton
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={goPrev}
                  >
                    <ChevronLeftIcon className="size-3.5" />
                    {tr('上一步')}
                  </HButton>}

                  {step === 'done' ? (
                    <HButton
                      variant="primary"
                      size="sm"
                      disabled={busy || checkingDriver}
                      onClick={() => closeGuide(driverReady && !pairingPending ? 'completed' : 'dismissed')}
                    >
                      {driverReady && !pairingPending && <CheckIcon className="size-3.5" />}
                      {tr(checkingDriver ? '正在检查…' : driverReady && !pairingPending ? '完成向导' : firstRun ? '结束并不再提示' : '结束向导')}
                    </HButton>
                  ) : (
                    <HButton variant="primary" size="sm" disabled={busy} onClick={goNext}>
                      {tr(step === 'hello' ? '开始配置' : step === 'driver' && !driverReady ? '暂时跳过' : '下一步')}
                      <ChevronRightIcon className="size-3.5" />
                    </HButton>
                  )}
                </div>
              </footer>
            </div>
          </div>
        </DialogPanel>
      </div>

      {closeConfirmation.dialog}
      <HConfirmDialog
        open={open && pendingSteamvrJob !== null}
        title={tr(pendingSteamvrJob?.syncDriverRoot ? '刷写前将更新 XJB 定位驱动' : '刷写前将强制关闭 Steam 和 SteamVR')}
        description={
          pendingSteamvrJob?.runtimes.length
            ? msg('将强制关闭 Steam、SteamVR 和相关进程（{0}）。当前 VR 游戏将退出，未保存的进度可能丢失。请先保存游戏。',
                joinNames(pendingSteamvrJob.runtimes))
            : '将先更新 XJB 定位驱动，确认没有其他程序占用设备后才会开始刷写。'
        }
        danger={Boolean(pendingSteamvrJob?.runtimes.length)}
        confirmLabel={
          pendingSteamvrJob?.syncDriverRoot
            ? pendingSteamvrJob.runtimes.length ? '关闭 Steam 和 SteamVR、更新驱动并刷写' : '更新驱动并刷写'
            : '强制关闭 Steam 和 SteamVR 并刷写'
        }
        onClose={() => setPendingSteamvrJob(null)}
        onConfirm={() => {
          const job = pendingSteamvrJob;
          setPendingSteamvrJob(null);
          if (job) {
            void invokeJobNow(job.method, job.params, job);
          }
        }}
      />
    </Dialog>
  );
}
