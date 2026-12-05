import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  ArrowPathIcon,
  BoltIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  WifiIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { callBridge, formatBridgeError } from '../backend';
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
import type {
  BridgeDongle,
  FirmwareScanAll,
  InstallerStatus,
  JobStatus,
} from '../types';
import type { FirmwareRoute, FwSubTab } from '../firmwareRoute';
import { BaseStationCrpGuide, BoardBootloaderGuide, type BoardGuideInfo } from './BoardBootloaderGuide';
import {
  HBadge,
  HButton,
  HConfirmDialog,
  HInput,
  HSegmented,
  HSelect,
  HSwitch,
  HSwitchRow,
  PixelBrandMark,
} from './ui';

export type GuideStepId =
  | 'hello'
  | 'welcome'
  | 'driver'
  | 'mode'
  | 'dongle'
  | 'radio'
  | 'pair'
  | 'done';

export interface SetupGuideModalProps {
  open: boolean;
  triggerEl?: HTMLElement | null;
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: (customPath?: string) => Promise<InstallerStatus | null>;
  dongles: BridgeDongle[];
  refreshDongles: () => Promise<void>;
  pushLocalLog: (level: string, text: string) => void;
  pushLocalLogsBatch?: (entries: Array<{ level: string; text: string }>) => void;
  toast: (msg: string, err?: boolean) => void;
  onClose: (reason: 'completed' | 'dismissed') => void;
  onNavigateTab: (
    tab: 'room' | 'rf' | 'devices' | 'bases' | 'firmware' | 'logs',
    fwSubTab?: FwSubTab,
  ) => void;
  onFlashBusyChange?: (busy: boolean) => void;
  initialStep?: GuideStepId;
  initialRoute?: FirmwareRoute;
}

const MAX_GUIDE_LOG_LINES = 300;
const MAX_GUIDE_POLL_ERRORS = 15;
const MAX_GUIDE_POLL_IDLE = 12;

type WirelessMode = 'stock' | 'doorman';

const STOCK_STEPS: readonly GuideStepId[] = ['hello', 'welcome', 'driver', 'mode', 'done'];
const DOORMAN_STEPS: readonly GuideStepId[] = [
  'hello',
  'welcome',
  'driver',
  'mode',
  'dongle',
  'radio',
  'pair',
  'done',
];

const STEP_LABELS: Record<GuideStepId, string> = {
  hello: '欢迎',
  welcome: '体检',
  driver: '装驱动',
  mode: '选方案',
  dongle: '刷接收器',
  radio: '刷设备',
  pair: '配对',
  done: '完成',
};

const QUICK_BOARD_META: ReadonlyArray<BoardGuideInfo & { pillLabel: string }> = [
  {
    id: 1,
    display: 'Holyiot 21017',
    pillLabel: 'Holyiot 21017 ★',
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

/* ---- FLIP Dialog Helpers (Matched to HConfirmDialog) ---- */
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
      aria-label="接收器型号"
      className="relative grid grid-cols-4 gap-1 rounded-xl bg-zinc-900/[0.045] p-1 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.04] dark:ring-white/10"
    >
      <div
        ref={pillRef}
        aria-hidden="true"
        className="xjb-sliding-pill xjb-accent-pill rounded-lg"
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
            className={`relative z-1 cursor-pointer truncate rounded-lg px-3 py-1.5 text-center text-xs font-semibold transition-colors duration-150 ${
              active
                ? 'xjb-accent-fg'
                : 'text-zinc-600 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white'
            }`}
          >
            {m.pillLabel}
          </button>
        );
      })}
    </div>
  );
}

/* ---- Pure-GPU scaleX Job Progress Bar (Shown Only While Running or Finished) ---- */
function GuideJobProgress({ jobStatus }: { jobStatus: JobStatus | null }) {
  if (!jobStatus || (!jobStatus.running && !jobStatus.finished)) {
    return null;
  }

  const rawProgress = Number.isFinite(jobStatus.progress) ? jobStatus.progress : 0;
  const pct = Math.max(0, Math.min(100, Math.round(rawProgress * 100)));
  const allLogs = Array.isArray(jobStatus.logs) ? jobStatus.logs : [];
  const truncated = allLogs.length > MAX_GUIDE_LOG_LINES;
  const displayedLogs = truncated ? allLogs.slice(-MAX_GUIDE_LOG_LINES) : allLogs;

  return (
    <div className="space-y-2 rounded-xl bg-zinc-50 p-3 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span
          className={`truncate font-medium ${
            jobStatus.running
              ? 'text-zinc-900 dark:text-zinc-100'
              : !jobStatus.ok
                ? 'text-rose-700 dark:text-rose-300/90'
                : 'text-emerald-700 dark:text-emerald-300/90'
          }`}
        >
          {jobStatus.running
            ? jobStatus.statusText || '正在刷写固件...'
            : !jobStatus.ok
              ? `刷写失败: ${jobStatus.error || jobStatus.statusText}`
              : jobStatus.statusText || '刷写已完成'}
        </span>
        <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-zinc-600 dark:text-zinc-300">
          {pct}%
        </span>
      </div>

      <div className="relative h-2 w-full overflow-hidden rounded-[3px] bg-zinc-900/12 dark:bg-white/10">
        <div
          className="xjb-progress-fill h-full w-full origin-left motion-reduce:transition-none"
          style={{ transform: `scaleX(${pct / 100})` }}
        />
        <div className="pixel-segment-overlay absolute inset-0" />
      </div>

      {allLogs.length > 0 && (
        <div className="space-y-1 pt-0.5">
          {truncated && (
            <div className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
              仅显示最新 {MAX_GUIDE_LOG_LINES} 条日志（共 {allLogs.length} 条）
            </div>
          )}
          <div className="max-h-20 overflow-y-auto font-mono text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
            {displayedLogs.map((line, idx) => (
              <div key={idx}>{line}</div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function SetupGuideModal({
  open,
  triggerEl,
  installerStatus,
  refreshInstallerStatus,
  dongles,
  refreshDongles,
  pushLocalLog,
  pushLocalLogsBatch,
  toast,
  onClose,
  onFlashBusyChange,
  initialStep,
  initialRoute,
}: SetupGuideModalProps) {
  const [rendered, setRendered] = useState(open);
  const [openSettleTick, setOpenSettleTick] = useState(0);

  const [wirelessMode, setWirelessMode] = useState<WirelessMode>(() =>
    resolveInitialMode(initialStep, dongles.length),
  );
  const [step, setStep] = useState<GuideStepId>(() => initialStep ?? 'hello');

  // Driver step state
  const [steamvrDraft, setSteamvrDraft] = useState(installerStatus?.steamvrRoot ?? '');
  const [installerBusy, setInstallerBusy] = useState(false);
  const [closingRuntimes, setClosingRuntimes] = useState(false);
  const [installerLogs, setInstallerLogs] = useState<string[]>([]);
  const [driverPrompted, setDriverPrompted] = useState(false);

  // Hardware scan & flashing state (dongle + radio)
  const [fwScan, setFwScan] = useState<FirmwareScanAll | null>(null);
  const [scanningHw, setScanningHw] = useState(false);
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const [closingForFlash, setClosingForFlash] = useState(false);
  const [pendingSteamvrJob, setPendingSteamvrJob] = useState<{
    method: string;
    params: Record<string, unknown>;
    runtimes: string[];
  } | null>(null);
  const [selectedBoardId, setSelectedBoardId] = useState<number>(1);
  const boardPicker = useRef<HTMLDivElement>(null);
  const [boardDir, setBoardDir] = useState<number>(1);
  const [radioSubTab, setRadioSubTab] = useState<'tk' | 'index' | 'basestation'>('tk');
  const [wiredSel, setWiredSel] = useState<Record<string, boolean>>({});
  const [wirelessSel, setWirelessSel] = useState<Record<string, boolean>>({});
  const [idxConfirm, setIdxConfirm] = useState(false);
  const [bsConfirm, setBsConfirm] = useState(false);

  // Pair state
  const [pairDongleSerial, setPairDongleSerial] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  // State-backed Portal callback refs (triggers FLIP lifecycle the exact frame Portal mounts)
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
  const prevAnimatedStepRef = useRef<GuideStepId>(step);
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

      const targetStep = initialStep ?? 'hello';
      prevInitialStepRef.current = initialStep;
      setStep(targetStep);
      setWirelessMode(resolveInitialMode(initialStep, donglesCountRef.current));
      setRadioSubTab('tk');
      setIdxConfirm(false);
      setBsConfirm(false);
      setInstallerLogs([]);
      setDriverPrompted(false);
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
    if (initialRoute.boardId !== undefined) setSelectedBoardId(initialRoute.boardId);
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
      setStep(initialStep);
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
  const progressRatio = (currentStepIdx + 1) / activeSteps.length;

  // Smooth WAAPI sliding pill for the guide step navigation bar
  const stepNavListRef = useRef<HTMLDivElement | null>(null);
  const stepNavPillRef = useRef<HTMLDivElement | null>(null);
  const stepNavBtnRefs = useRef<Partial<Record<GuideStepId, HTMLButtonElement | null>>>({});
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
    activeBtn.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  }, [step, wirelessMode, open, rendered, panelEl]);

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

  // Restore focus AFTER Dialog unmounts and releases inert / FocusTrap
  useEffect(() => {
    if (!rendered && restoreOnCloseRef.current) {
      restoreOnCloseRef.current = false;
      restoreFocusSafely(originElRef.current);
    }
  }, [rendered]);

  // Dialog FLIP open / shrink-back close WAAPI lifecycle (Portal-safe & deadlock-proof)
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

      // Inner content fades in at 48%–100% progress so text never distorts during growth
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

    // Closing transition (!open && rendered): NEVER deadlock behind inert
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

  // Directional horizontal step content glide (260/190ms EASE_MORPH; reduced-motion 150ms fade)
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
    const duration = getMotionDuration(260, 190);

    const anim = el.animate(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translate3d(${dir * 22}px, 0, 0)` },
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

  // Step-triggered refresh
  useEffect(() => {
    if (!open || flashBusyRef.current) return;
    if (step === 'welcome' || step === 'driver') {
      void refreshInstallerStatus();
    } else if (step === 'dongle') {
      void refreshInstallerStatus();
      void scanHardware(false);
    } else if (step === 'radio') {
      void refreshInstallerStatus();
      void scanHardware(true);
    } else if (step === 'pair') {
      void refreshDongles();
    } else if (step === 'done') {
      void refreshInstallerStatus();
      if (wirelessMode === 'doorman') {
        void refreshDongles();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step]);

  // Sequential chained polling while on the pair step (no overlapping HID calls)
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

  // Sequential chained job.status polling (280ms after previous response resolves)
  useEffect(() => {
    if (!open || !jobStatus?.running || closingForFlash) return;
    let cancelled = false;
    let timerId: number | null = null;
    let consecutiveErrors = 0;
    let consecutiveIdle = 0;

    const failPolling = (errMsg: string) => {
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      setJobStatus((prev) => ({
        running: false,
        finished: true,
        ok: false,
        progress: prev?.progress ?? 0,
        statusText: errMsg,
        error: errMsg,
        logs: [...(prev?.logs ?? []), `错误: ${errMsg}`],
      }));
      toastRef.current(errMsg, true);
      pushLocalLogRef.current('error', errMsg);
    };

    const pollOnce = () => {
      if (cancelled) return;
      timerId = window.setTimeout(async () => {
        timerId = null;
        if (cancelled) return;
        try {
          const next = await callBridge<JobStatus>('job.status');
          if (cancelled || !mountedRef.current) return;
          if (!next || typeof next !== 'object') {
            consecutiveErrors += 1;
            if (consecutiveErrors >= MAX_GUIDE_POLL_ERRORS) {
              failPolling('无法获取刷写任务状态（返回数据无效），请检查连接后重试');
              return;
            }
            pollOnce();
            return;
          }
          consecutiveErrors = 0;
          setJobStatus(next);
          if (!next.running && next.finished) {
            jobStartLockRef.current = false;
            flashBusyRef.current = false;
            onFlashBusyChangeRef.current?.(false);
            appendLocalLogs(next.ok ? 'info' : 'error', next.logs ?? []);
            if (next.ok) {
              toastRef.current(next.statusText || '刷写任务已完成');
              pushLocalLogRef.current('info', next.statusText || '向导刷写任务已完成');
            } else if (next.error) {
              toastRef.current(next.error, true);
              pushLocalLogRef.current('error', next.error);
            }
            void scanHardware(stepRef.current === 'radio');
            return;
          }
          if (!next.running && !next.finished) {
            consecutiveIdle += 1;
            if (consecutiveIdle >= MAX_GUIDE_POLL_IDLE) {
              failPolling('刷写状态异常：后台任务未在运行且未返回完成结果，请检查连接后重试');
              return;
            }
          } else {
            consecutiveIdle = 0;
          }
        } catch (err) {
          if (cancelled || !mountedRef.current) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_GUIDE_POLL_ERRORS) {
            failPolling(`轮询刷写状态连续失败：${formatBridgeError(err)}`);
            return;
          }
        }
        pollOnce();
      }, 280);
    };

    pollOnce();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, jobStatus?.running, closingForFlash]);

  const invokeJobNow = async (
    method: string,
    params: Record<string, unknown>,
    forceCloseSteamvr = false,
    alreadyLocked = false,
  ) => {
    if (!alreadyLocked) {
      if (jobStartLockRef.current || flashBusyRef.current) return;
      jobStartLockRef.current = true;
    }
    flashBusyRef.current = true;
    onFlashBusyChangeRef.current?.(true);
    try {
      if (forceCloseSteamvr) {
        setClosingForFlash(true);
        setJobStatus({
          running: true,
          finished: false,
          ok: false,
          progress: 0.05,
          statusText: '正在强制结束 Steam / SteamVR...',
          error: '',
          logs: ['[前置检查] 正在强制结束 Steam / SteamVR 进程...'],
        });
        await callBridge('runtimes.close');
        await new Promise((resolve) => window.setTimeout(resolve, 350));
        const afterSt = await callBridge<InstallerStatus>('installer.status').catch(() => null);
        await refreshInstallerStatus();
        if (!mountedRef.current) return;
        const remaining = afterSt?.runningRuntimes ?? [];
        if (remaining.length > 0) {
          const msg = `无法强制结束以下进程：${remaining.join('、')}，请手动关闭 Steam / SteamVR 后重试`;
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
            logs: [`[前置检查] ${msg}`],
          });
          toastRef.current(msg, true);
          pushLocalLogRef.current('error', msg);
          return;
        }
        pushLocalLogRef.current('info', '向导刷写前已强制结束 Steam / SteamVR');
      }
      const snap = await callBridge<JobStatus>(method, params);
      if (!mountedRef.current) return;
      setClosingForFlash(false);
      if (!snap || typeof snap !== 'object') {
        throw new Error('刷写任务启动失败：后台未返回有效状态');
      }
      setJobStatus(snap);
      if (!snap.running) {
        jobStartLockRef.current = false;
        flashBusyRef.current = false;
        onFlashBusyChangeRef.current?.(false);
        if (snap.finished) {
          appendLocalLogs(snap.ok ? 'info' : 'error', snap.logs ?? []);
          if (snap.ok) {
            toastRef.current(snap.statusText || '刷写任务已完成');
            pushLocalLogRef.current('info', snap.statusText || '向导刷写任务已完成');
          } else {
            const msg = snap.error || snap.statusText || '刷写任务失败';
            toastRef.current(msg, true);
            pushLocalLogRef.current('error', msg);
          }
          void scanHardware(stepRef.current === 'radio');
        }
      }
    } catch (e) {
      jobStartLockRef.current = false;
      flashBusyRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      if (!mountedRef.current) return;
      setClosingForFlash(false);
      const msg = formatBridgeError(e);
      setJobStatus({
        running: false,
        finished: true,
        ok: false,
        progress: 0,
        statusText: msg,
        error: msg,
        logs: [`错误: ${msg}`],
      });
      toastRef.current(msg, true);
      pushLocalLogRef.current('error', msg);
    }
  };

  const startJob = async (method: string, params: Record<string, unknown>) => {
    if (jobStartLockRef.current || flashBusyRef.current) return;
    jobStartLockRef.current = true;
    if (method.startsWith('firmware.flash_')) {
      const liveSt = await callBridge<InstallerStatus>('installer.status').catch(() => null);
      if (!mountedRef.current || !openRef.current) {
        jobStartLockRef.current = false;
        return;
      }
      const liveRunning = liveSt?.runningRuntimes ?? installerStatus?.runningRuntimes ?? [];
      if (liveRunning.length > 0) {
        jobStartLockRef.current = false;
        setPendingSteamvrJob({ method, params, runtimes: liveRunning });
        return;
      }
    }
    await invokeJobNow(method, params, false, true);
  };

  const handleCloseRuntimes = async () => {
    setClosingRuntimes(true);
    try {
      await callBridge('runtimes.close');
      toast('已关闭 Steam / SteamVR');
      pushLocalLog('info', '通过引导向导关闭 Steam / SteamVR');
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
      await callBridge('installer.set_steamvr', { steamvr: nextPath });
      await refreshInstallerStatus(nextPath);
      toast('SteamVR 目录已更新');
    } catch (e) {
      toast(String(e), true);
    }
  };

  const handleInstallDriver = async () => {
    if (!installerStatus) return;
    setInstallerBusy(true);
    setInstallerLogs(['正在备份原厂驱动并注入 XJBHouse 驱动...']);
    try {
      const res = await callBridge<{ logs: string[]; status: InstallerStatus }>(
        'installer.install',
        { steamvr: installerStatus.steamvrRoot },
      );
      const lines = res.logs?.length ? res.logs : ['XJBHouse 驱动注入完成'];
      setInstallerLogs(lines);
      pushLocalLog('info', lines.join(' | '));
      toast('SteamVR 驱动注入成功');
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

  const goToStep = (target: GuideStepId) => {
    if (flashBusyRef.current) return;
    const targetIdx = activeSteps.indexOf(target);
    if (targetIdx === -1 || target === step) return;
    stepDirRef.current = targetIdx >= currentStepIdx ? 1 : -1;
    setStep(target);
  };

  const goNext = () => {
    if (flashBusyRef.current) return;
    const next = activeSteps[currentStepIdx + 1];
    if (next) {
      stepDirRef.current = 1;
      setStep(next);
    }
  };

  const goPrev = () => {
    if (flashBusyRef.current) return;
    const prev = activeSteps[currentStepIdx - 1];
    if (prev) {
      stepDirRef.current = -1;
      setStep(prev);
    }
  };

  const selectBoard = (nextId: number) => {
    if (nextId === selectedBoardId) return;
    setBoardDir(getBoardOrderIndex(nextId) >= getBoardOrderIndex(selectedBoardId) ? 1 : -1);
    setSelectedBoardId(nextId);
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
    const fallback =
      QUICK_BOARD_META.find((m) => m.id === selectedBoardId);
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

  const st = installerStatus;
  const stRunningRuntimes = st?.runningRuntimes ?? [];
  const hasRunning = stRunningRuntimes.length > 0;
  const guideNeedsDriverInstall = Boolean(st?.steamvrValid && (!st.installed || Boolean(st.replaced)));
  const showGuideRunningBanner = Boolean(hasRunning && (guideNeedsDriverInstall || driverPrompted));

  useEffect(() => {
    if (!hasRunning) {
      setDriverPrompted(false);
    }
  }, [hasRunning]);
  const totalPaired = dongles.reduce((acc, d) => acc + (d.paired ?? 0), 0);
  const totalJoined = dongles.reduce((acc, d) => acc + (d.joined ?? 0), 0);
  const pathEdited = Boolean(steamvrDraft.trim() && steamvrDraft.trim() !== (st?.steamvrRoot ?? ''));

  const handleRequestDismiss = useCallback(() => {
    if (!open) return;
    if (flashBusyRef.current) {
      toastRef.current('正在刷写固件，请等待刷写完成后再关闭向导', true);
      return;
    }
    onClose('dismissed');
  }, [open, onClose]);

  return (
    <Dialog open={rendered} onClose={handleRequestDismiss} className="fixed inset-0 z-50">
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
          className="glass-modal flex h-[min(640px,84vh)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl shadow-2xl will-change-transform dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]"
        >
          <div ref={setContentEl} className="flex min-h-0 flex-1 flex-col">
            {/* Pure GPU scaleX Top Progress Bar with Smooth Spring-Like Glide */}
            <div className="h-[3px] w-full shrink-0 overflow-hidden bg-zinc-900/[0.06] dark:bg-white/[0.07]">
              <div
                className="xjb-progress-fill h-full w-full origin-left will-change-transform motion-reduce:transition-none"
                style={{ transform: `scaleX(${progressRatio})` }}
              />
            </div>

            {/* Minimal Header + Sliding Step Pills */}
            <div className="shrink-0 border-b border-zinc-900/[0.08] px-6 py-4 dark:border-white/10">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <PixelBrandMark className="size-8 shrink-0 drop-shadow-xs" />
                  <DialogTitle className="text-[15px] font-bold tracking-tight text-zinc-900 dark:text-white">
                    首次配置向导
                  </DialogTitle>
                </div>

                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium tabular-nums text-zinc-500 dark:text-zinc-400">
                    {currentStepIdx + 1} / {activeSteps.length}
                  </span>
                  <button
                    type="button"
                    aria-label="关闭向导"
                    title={flashBusy ? '刷写进行中，禁止关闭' : '关闭向导'}
                    disabled={flashBusy}
                    onClick={handleRequestDismiss}
                    className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-30 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                  >
                    <XMarkIcon className="size-4" />
                  </button>
                </div>
              </div>

              <nav aria-label="引导步骤" className="mt-3 overflow-x-auto pb-0.5">
                <div ref={stepNavListRef} className="relative inline-flex items-center gap-1">
                  <div
                    ref={stepNavPillRef}
                    aria-hidden="true"
                    className="xjb-sliding-pill xjb-nav-pill rounded-lg"
                    style={{ opacity: 0 }}
                  />
                  {activeSteps.map((sid, idx) => {
                    const isCurrent = sid === step;
                    const isPassed = idx < currentStepIdx;
                    return (
                      <button
                        key={sid}
                        ref={(el) => {
                          stepNavBtnRefs.current[sid] = el;
                        }}
                        type="button"
                        aria-current={isCurrent ? 'step' : undefined}
                        disabled={flashBusy && !isCurrent}
                        onClick={() => goToStep(sid)}
                        className={`relative z-1 inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors duration-200 disabled:pointer-events-none disabled:opacity-45 ${
                          isCurrent
                            ? 'xjb-nav-tab-selected font-semibold'
                            : isPassed
                              ? 'bg-zinc-900/[0.05] text-zinc-800 hover:bg-zinc-900/[0.09] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.10]'
                              : 'text-zinc-500 hover:bg-zinc-900/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-white/[0.05] dark:hover:text-zinc-200'
                        }`}
                      >
                        <span
                          className={`flex size-4 items-center justify-center rounded font-mono text-[10px] font-semibold transition-colors duration-200 ${
                            isCurrent
                              ? 'bg-white/20 text-current dark:bg-white/12 dark:xjb-accent-text'
                              : isPassed
                                ? 'bg-emerald-600/15 text-emerald-700 dark:bg-emerald-400/18 dark:text-emerald-300'
                                : 'bg-zinc-900/[0.06] text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400'
                          }`}
                        >
                          {isPassed ? <CheckIcon className="size-3" /> : idx + 1}
                        </span>
                        <span>{STEP_LABELS[sid]}</span>
                      </button>
                    );
                  })}
                </div>
              </nav>
            </div>

            {/* Airy Step Body */}
            <div
              ref={scrollBodyRef}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-6"
            >
              <div ref={stepContentRef} className="space-y-5">
                {/* ==================== STEP 1: HELLO (欢迎) ==================== */}
                {step === 'hello' && (
                  <div className="space-y-5 py-1">
                    <div className="space-y-2.5">
                      <h2 className="text-4xl font-bold tracking-tight text-zinc-900 dark:text-white">
                        你好
                      </h2>
                      <p className="text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
                        欢迎使用 XJBHouse。本向导将带你依次完成 SteamVR 驱动部署、无线方案选择与硬件配置，全程离线运行。
                      </p>
                    </div>

                    <div className="space-y-2.5 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                      <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                        免责声明
                      </div>
                      <ul className="space-y-1.5 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                        <li className="flex items-start gap-2">
                          <span className="mt-1.5 size-1 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
                          <span>
                            XJBHouse 为社区开源免费工具（MIT 协议），与 Valve Corporation 及 HTC Corporation 无任何关联。
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="mt-1.5 size-1 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
                          <span>
                            驱动注入会自动备份原厂文件（.stock），随时可一键还原；固件刷写涉及硬件底层写入，请仔细核对型号，刷写期间切勿断电或拔线。
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <span className="mt-1.5 size-1 shrink-0 rounded-full bg-zinc-400 dark:bg-zinc-500" />
                          <span>
                            请在充分了解相关操作的前提下使用本软件，因误操作、硬件差异或意外中断引发的设备异常需由使用者自行承担风险。
                          </span>
                        </li>
                      </ul>
                    </div>
                  </div>
                )}

                {/* ==================== STEP 2: WELCOME (体检) ==================== */}
                {step === 'welcome' && (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        本机环境检查
                      </h3>
                      <HButton
                        variant="secondary"
                        size="xs"
                        onClick={() => void refreshInstallerStatus()}
                      >
                        <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                        重新检测
                      </HButton>
                    </div>

                    <div className="grid grid-cols-3 gap-3.5">
                      <div className="rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                          SteamVR
                        </div>
                        <div className="mt-2.5">
                          {!st ? (
                            <HBadge tone="zinc">检测中</HBadge>
                          ) : st.steamvrValid ? (
                            <HBadge tone="emerald" dot>
                              已定位
                            </HBadge>
                          ) : (
                            <HBadge tone="rose" dot>
                              未找到
                            </HBadge>
                          )}
                        </div>
                        <p
                          title={st?.steamvrRoot || ''}
                          className="mt-2.5 truncate font-mono text-xs text-zinc-500 dark:text-zinc-400"
                        >
                          {st?.steamvrRoot || '下一步手动选择'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                          驱动
                        </div>
                        <div className="mt-2.5">
                          {!st ? (
                            <HBadge tone="zinc">检测中</HBadge>
                          ) : st.installed ? (
                            <HBadge tone="emerald" dot>
                              已注入
                            </HBadge>
                          ) : st.replaced ? (
                            <HBadge tone="amber" dot>
                              需重新注入
                            </HBadge>
                          ) : (
                            <HBadge tone="zinc">待安装</HBadge>
                          )}
                        </div>
                        <p className="mt-2.5 truncate text-xs text-zinc-500 dark:text-zinc-400">
                          {st?.installed
                            ? st.installedVersion || st.version
                            : st?.hasStockBackup
                              ? '已有原厂备份'
                              : '注入自动备份原厂'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                          Steam 进程
                        </div>
                        <div className="mt-2.5">
                          {!st ? (
                            <HBadge tone="zinc">检测中</HBadge>
                          ) : st.installed && !st.replaced ? (
                            <HBadge tone="emerald" dot>
                              无需操作
                            </HBadge>
                          ) : stRunningRuntimes.length === 0 ? (
                            <HBadge tone="emerald" dot>
                              已关闭
                            </HBadge>
                          ) : (
                            <HBadge tone="amber" dot>
                              运行中
                            </HBadge>
                          )}
                        </div>
                        <p className="mt-2.5 truncate font-mono text-xs text-zinc-500 dark:text-zinc-400">
                          {st?.installed && !st?.replaced
                            ? '驱动已注入就绪'
                            : stRunningRuntimes.length > 0
                              ? stRunningRuntimes.join(' · ')
                              : '可直接操作'}
                        </p>
                      </div>
                    </div>

                    {st?.installed && (
                      <div className="flex items-center justify-between gap-3 rounded-xl bg-emerald-500/[0.08] px-4 py-3 ring-1 ring-inset ring-emerald-600/22 dark:bg-emerald-400/[0.08] dark:ring-emerald-400/22">
                        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                          <CheckCircleIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          <span>驱动已就绪</span>
                        </div>
                        <HButton variant="secondary" size="xs" onClick={() => goToStep('mode')}>
                          直达选方案
                        </HButton>
                      </div>
                    )}
                  </>
                )}

                {/* ==================== STEP 2: DRIVER (装驱动) ==================== */}
                {step === 'driver' && (
                  <>
                    <div>
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        安装 SteamVR 驱动
                      </h3>
                      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                        自动备份原厂驱动，随时可还原
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      <HInput
                        mono
                        value={steamvrDraft}
                        onChange={setSteamvrDraft}
                        placeholder="SteamVR 安装路径"
                        className="min-w-0 flex-1"
                      />
                      {pathEdited && (
                        <HButton
                          variant="secondary"
                          size="sm"
                          disabled={installerBusy}
                          onClick={() => void handleApplySteamvrPath()}
                        >
                          应用
                        </HButton>
                      )}
                      <HButton
                        variant="secondary"
                        size="sm"
                        disabled={installerBusy}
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
                        <FolderOpenIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                        浏览
                      </HButton>
                    </div>

                    {showGuideRunningBanner && (
                      <div className="flex items-center justify-between gap-3 rounded-xl bg-amber-500/[0.08] px-4 py-3 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-400/[0.07] dark:ring-amber-300/20">
                        <span className="inline-flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
                          <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                          Steam / SteamVR 运行中
                        </span>
                        <HButton
                          variant="amber"
                          size="xs"
                          disabled={closingRuntimes}
                          onClick={() => void handleCloseRuntimes()}
                        >
                          {closingRuntimes ? '关闭中...' : '一键关闭'}
                        </HButton>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-3">
                      <HButton
                        variant="primary"
                        disabled={
                          installerBusy ||
                          (showGuideRunningBanner && hasRunning) ||
                          !st?.steamvrValid ||
                          !st?.packageHasDriver
                        }
                        onClick={() => {
                          if (hasRunning) {
                            setDriverPrompted(true);
                            toast('请先关闭运行中的 Steam / SteamVR 再注入驱动');
                            return;
                          }
                          void handleInstallDriver();
                        }}
                        className="min-w-[140px]"
                      >
                        <BoltIcon className="size-4" />
                        {installerBusy ? '正在注入...' : st?.installed ? '重新注入驱动' : '注入驱动'}
                      </HButton>

                      {st?.installed && (
                        <HBadge tone="emerald" dot>
                          已就绪
                        </HBadge>
                      )}
                    </div>

                    {installerLogs.length > 0 && (
                      <div className="max-h-28 overflow-y-auto rounded-xl bg-zinc-50 p-3 font-mono text-xs leading-relaxed text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:text-zinc-300 dark:ring-white/10">
                        {installerLogs.map((line, idx) => (
                          <div key={idx}>{line}</div>
                        ))}
                      </div>
                    )}
                  </>
                )}

                {/* ==================== STEP 3: MODE (选方案) ==================== */}
                {step === 'mode' && (
                  <>
                    <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                      选择无线方案
                    </h3>

                    <div role="radiogroup" aria-label="无线方案" className="grid grid-cols-2 gap-4">
                      {/* Stock Card */}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={wirelessMode === 'stock'}
                        onClick={() => {
                          setWirelessMode('stock');
                        }}
                        className={`flex cursor-pointer flex-col rounded-2xl p-5 text-left transition-colors duration-150 ${
                          wirelessMode === 'stock'
                            ? 'bg-zinc-900/[0.045] ring-2 ring-zinc-900 dark:bg-white/[0.06] dark:ring-zinc-100'
                            : 'bg-zinc-50 ring-1 ring-inset ring-zinc-900/10 hover:bg-zinc-100/80 hover:ring-zinc-900/22 dark:bg-zinc-900/70 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/22'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset transition-colors ${
                              wirelessMode === 'stock'
                                ? 'bg-zinc-900 text-white ring-zinc-900 dark:bg-zinc-100 dark:text-zinc-950 dark:ring-zinc-100'
                                : 'bg-white text-transparent ring-zinc-900/20 dark:bg-zinc-950 dark:ring-white/20'
                            }`}
                          >
                            <CheckIcon className="size-3" />
                          </span>
                          <span className="whitespace-nowrap text-sm font-bold text-zinc-900 dark:text-white">
                            原装接收器
                          </span>
                        </div>

                        <ul className="mt-4 space-y-2 text-xs text-zinc-600 dark:text-zinc-300">
                          <li className="flex items-center gap-2">
                            <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            <span>Valve Index 内置 / HTC 原装棒</span>
                          </li>
                          <li className="flex items-center gap-2">
                            <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            <span>不改固件，装完驱动直接用</span>
                          </li>
                        </ul>
                      </button>

                      {/* Doorman Card */}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={wirelessMode === 'doorman'}
                        onClick={() => {
                          setWirelessMode('doorman');
                        }}
                        className={`flex cursor-pointer flex-col rounded-2xl p-5 text-left transition-colors duration-150 ${
                          wirelessMode === 'doorman'
                            ? 'bg-zinc-900/[0.045] ring-2 ring-zinc-900 dark:bg-white/[0.06] dark:ring-zinc-100'
                            : 'bg-zinc-50 ring-1 ring-inset ring-zinc-900/10 hover:bg-zinc-100/80 hover:ring-zinc-900/22 dark:bg-zinc-900/70 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/22'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className={`flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset transition-colors ${
                              wirelessMode === 'doorman'
                                ? 'bg-zinc-900 text-white ring-zinc-900 dark:bg-zinc-100 dark:text-zinc-950 dark:ring-zinc-100'
                                : 'bg-white text-transparent ring-zinc-900/20 dark:bg-zinc-950 dark:ring-white/20'
                            }`}
                          >
                            <CheckIcon className="size-3" />
                          </span>
                          <span className="whitespace-nowrap text-sm font-bold text-zinc-900 dark:text-white">
                            Doorman 方案
                          </span>
                        </div>

                        <ul className="mt-4 space-y-2 text-xs text-zinc-600 dark:text-zinc-300">
                          <li className="flex items-center gap-2">
                            <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            <span>支持 Holyiot / ProMicro 等第三方棒</span>
                          </li>
                          <li className="flex items-center gap-2">
                            <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            <span>接收器与 TK / 手柄需同步刷入，可还原</span>
                          </li>
                        </ul>
                      </button>
                    </div>
                  </>
                )}

                {/* ==================== STEP 4: DONGLE (刷接收器) ==================== */}
                {step === 'dongle' && (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        刷写 Doorman 接收器
                      </h3>
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={scanningHw || flashBusy}
                        onClick={() => void scanHardware(false)}
                      >
                        <ArrowPathIcon
                          className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                            scanningHw ? 'animate-spin' : ''
                          }`}
                        />
                        扫描
                      </HButton>
                    </div>

                    {(fwScan?.doormanDongles?.length ?? 0) > 0 && (
                      <div className="space-y-1.5">
                        {(fwScan?.doormanDongles ?? []).map((d) => (
                          <div
                            key={d.serial}
                            className="flex items-center justify-between gap-2 rounded-xl bg-emerald-500/[0.08] px-3.5 py-2.5 ring-1 ring-inset ring-emerald-600/22 dark:bg-emerald-400/[0.08] dark:ring-emerald-400/22"
                          >
                            <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                              <CheckCircleIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                              <span className="truncate font-mono">
                                已就绪：{d.label} · {fmtFwHex(d.firmware)}
                              </span>
                            </div>
                            {d.needsUpdate && (
                              <HButton
                                variant="primary"
                                size="xs"
                                disabled={flashBusy}
                                onClick={() =>
                                  void startJob('firmware.flash_dongle_existing', {
                                    serial: d.serial,
                                    updateRadios: true,
                                    force: true,
                                    steamvr,
                                  })
                                }
                              >
                                升级
                              </HButton>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {fwScan && fwScan.slimevrReceivers && fwScan.slimevrReceivers.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                          检测到 SlimeVR nRF 接收器（支持一键转刷 Doorman）
                        </div>
                        {fwScan.slimevrReceivers.map((sv) => (
                          <div
                            key={`${sv.port}-${sv.serial}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sky-500/[0.08] px-3.5 py-2.5 ring-1 ring-inset ring-sky-600/22 dark:bg-sky-400/[0.08] dark:ring-sky-400/22"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-sky-950 dark:text-sky-100">
                                <span className="truncate font-mono">
                                  {sv.boardDisplay || sv.board} · {sv.port}
                                </span>
                                {sv.soc && (
                                  <HBadge tone="sky" className="font-mono text-[10px]">
                                    {sv.soc}
                                  </HBadge>
                                )}
                              </div>
                              {!sv.supported && sv.unsupportedReason && (
                                <div className="text-[11px] text-amber-700 dark:text-amber-300">
                                  {sv.unsupportedReason}
                                </div>
                              )}
                            </div>
                            {sv.supported ? (
                              <HButton
                                variant="primary"
                                size="xs"
                                disabled={flashBusy}
                                onClick={() =>
                                  void startJob('firmware.flash_slimevr', {
                                    port: sv.port,
                                  })
                                }
                              >
                                一键转为 Doorman
                              </HButton>
                            ) : (
                              <HBadge tone="amber">暂不支持</HBadge>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div ref={boardPicker} tabIndex={-1}>
                    <GuideBoardPillSelector
                      selectedBoardId={selectedBoardId}
                      onSelect={selectBoard}
                      settleTick={openSettleTick}
                    />
                    </div>

                    {(fwScan?.boards ?? []).filter((b) => b && !b.indexRadio).length >
                        QUICK_BOARD_META.length && (
                        <div className="flex items-center gap-2">
                          <span className="shrink-0 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                            全部支持板型
                          </span>
                          <HSelect
                            value={selectedBoardId}
                            options={(fwScan?.boards ?? [])
                              .filter((b) => b && !b.indexRadio)
                              .map((b) => ({
                                value: b.id,
                                label: b.display,
                                sublabel: `${b.soc ?? ''} · ${b.bootloader === 'nordic_dfu' ? 'Nordic DFU' : 'UF2'}`,
                              }))}
                            onChange={selectBoard}
                            className="min-w-0 flex-1"
                          />
                        </div>
                      )}

                    {selectedBoardInfo ? <BoardBootloaderGuide
                      board={selectedBoardInfo}
                      transitionDir={boardDir}
                      compact
                    /> : <p role="status" className="text-xs">板型 #{selectedBoardId} 尚未识别，请扫描或选择支持的板型。</p>}

                    {((fwScan?.uf2Drives?.length ?? 0) > 0 || (fwScan?.dfuDevices?.length ?? 0) > 0 || (fwScan?.dfuPorts?.length ?? 0) > 0) ? (
                      <div className="space-y-2">
                        {(fwScan?.uf2Drives ?? []).map((u) => (
                          <div
                            key={u.mount}
                            className="flex items-center justify-between gap-2 rounded-xl bg-zinc-50 px-3.5 py-2.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                {u.name} ({u.mount})
                              </span>
                              <HBadge tone={u.softDevice ? 'sky' : 'zinc'} className="shrink-0 text-[10px]">
                                {u.softDeviceText || (u.softDevice ? 'SoftDevice' : '无 SoftDevice')}
                              </HBadge>
                            </div>
                            <HButton
                              variant="primary"
                              size="xs"
                              disabled={flashBusy || !selectedBoardInfo}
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

                        {((fwScan?.dfuDevices?.length ?? 0) > 0
                          ? (fwScan?.dfuDevices ?? []).map((d) => d.port)
                          : (fwScan?.dfuPorts ?? [])
                        ).map((port) => (
                          <div
                            key={port}
                            className="flex items-center justify-between gap-2 rounded-xl bg-zinc-50 px-3.5 py-2.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10"
                          >
                            <span className="font-mono text-xs text-zinc-800 dark:text-zinc-100">
                              {port}
                            </span>
                            <HButton
                              variant="primary"
                              size="xs"
                              disabled={flashBusy || !selectedBoardInfo}
                              onClick={() =>
                                void startJob('firmware.flash_dongle_dfu', {
                                  board: selectedBoardId,
                                  port,
                                })
                              }
                            >
                              DFU 刷入
                            </HButton>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="rounded-xl bg-zinc-50 px-3.5 py-2.5 text-xs text-zinc-500 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:text-zinc-400 dark:ring-white/10">
                        按图示进刷机模式后点「扫描」
                      </div>
                    )}

                    <GuideJobProgress jobStatus={jobStatus} />
                  </>
                )}

                {/* ==================== STEP 5: RADIO (刷设备) ==================== */}
                {step === 'radio' && (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        刷写设备无线电
                      </h3>
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={scanningHw || flashBusy}
                        onClick={() => void scanHardware(true)}
                      >
                        <ArrowPathIcon
                          className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                            scanningHw ? 'animate-spin' : ''
                          }`}
                        />
                        扫描
                      </HButton>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <HSegmented<'tk' | 'index' | 'basestation'>
                        value={radioSubTab}
                        items={[
                          { id: 'tk', label: 'TK / 手柄' },
                          { id: 'index', label: 'Index 头显' },
                          { id: 'basestation', label: '1.0 基站' },
                        ]}
                        onChange={setRadioSubTab}
                      />

                      {hasRunning && (
                        <HButton
                          variant="amber"
                          size="xs"
                          disabled={closingRuntimes}
                          onClick={() => void handleCloseRuntimes()}
                        >
                          {closingRuntimes ? '关闭中...' : '一键关闭 SteamVR'}
                        </HButton>
                      )}
                    </div>

                    {radioSubTab === 'tk' ? (
                      <div className="space-y-3">
                        <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                          关闭 SteamVR → 数据线接设备 → 勾选刷入
                        </p>

                        <div className="grid grid-cols-2 gap-3.5">
                          {/* Wired Devices */}
                          <div className="space-y-2.5 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                有线设备
                              </span>
                              <HButton
                                variant="primary"
                                size="xs"
                                disabled={flashBusy || (fwScan?.wiredDevices?.length ?? 0) === 0}
                                onClick={() => {
                                  const wiredDevices = fwScan?.wiredDevices ?? [];
                                  const selected = wiredDevices.filter(
                                    (w) => wiredSel[w.serial] ?? true,
                                  );
                                  const serials = selected.map((w) => w.serial);
                                  if (serials.length === 0) {
                                    toast('请至少选择一台有线设备', true);
                                    return;
                                  }
                                  void startJob('firmware.flash_wired', {
                                    restore: false,
                                    serials,
                                    steamvr,
                                  });
                                }}
                              >
                                刷入选中
                              </HButton>
                            </div>

                            {(fwScan?.wiredDevices?.length ?? 0) === 0 ? (
                              <div className="py-3 text-center text-xs text-zinc-500 dark:text-zinc-400">
                                未检测到有线设备
                              </div>
                            ) : (
                              <div className="max-h-36 space-y-1.5 overflow-y-auto">
                                {(fwScan?.wiredDevices ?? []).map((w) => {
                                  const on = wiredSel[w.serial] ?? true;
                                  return (
                                    <div
                                      key={w.serial}
                                      className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                                    >
                                      <span className="truncate font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                        {w.modelName} · {w.serial}
                                      </span>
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

                          {/* Wireless Devices */}
                          <div className="space-y-2.5 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                无线设备
                              </span>
                              <HButton
                                variant="primary"
                                size="xs"
                                disabled={flashBusy || (fwScan?.wirelessDevices?.length ?? 0) === 0}
                                onClick={() => {
                                  const wirelessDevices = fwScan?.wirelessDevices ?? [];
                                  const selected = wirelessDevices.filter(
                                    (w) => wirelessSel[w.key] ?? true,
                                  );
                                  const keys = selected.map((w) => w.key);
                                  if (keys.length === 0) {
                                    toast('请至少选择一台无线设备', true);
                                    return;
                                  }
                                  void startJob('firmware.flash_wireless', {
                                    restore: false,
                                    keys,
                                    stockModelIndex: -1,
                                    steamvr,
                                  });
                                }}
                              >
                                刷入选中
                              </HButton>
                            </div>

                            {(fwScan?.wirelessDevices?.length ?? 0) === 0 ? (
                              <div className="py-3 text-center text-xs text-zinc-500 dark:text-zinc-400">
                                未检测到无线设备
                              </div>
                            ) : (
                              <div className="max-h-36 space-y-1.5 overflow-y-auto">
                                {(fwScan?.wirelessDevices ?? []).map((w) => {
                                  const on = wirelessSel[w.key] ?? true;
                                  return (
                                    <div
                                      key={w.key}
                                      className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                                    >
                                      <span className="truncate font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                        {w.modelName} · {w.serial}
                                      </span>
                                      <HSwitch
                                        ariaLabel={`刷写无线设备 ${w.serial || w.key}`}
                                        checked={on}
                                        onChange={(v) =>
                                          setWirelessSel((prev) => ({ ...prev, [w.key]: v }))
                                        }
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : radioSubTab === 'index' ? (
                      <div className="space-y-3 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="flex items-center gap-2 rounded-lg bg-amber-500/[0.09] px-3 py-2 text-xs font-semibold text-amber-900 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-400/[0.08] dark:text-amber-200 dark:ring-amber-300/20">
                          <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                          <span>仅支持 Valve Index 原厂签名恢复。自定义镜像缺少匹配的厂商签名。</span>
                        </div>

                        {(() => {
                          const idxBootloaders = fwScan?.indexBootloaders ?? [];
                          const hasBoot = idxBootloaders.length === 1;
                          const target = hasBoot
                            ? (idxBootloaders[0]?.serial ?? '')
                            : (fwScan?.pickedIndexRadio ?? '');
                          return (
                            <>
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="text-zinc-500 dark:text-zinc-400">检测目标</span>
                                <span className="font-mono font-semibold text-zinc-900 dark:text-white">
                                  {target || '未检测到 Index 无线电'}
                                </span>
                              </div>

                              <HSwitchRow
                                label="确认当前连接的是 Valve Index 头显"
                                accent
                                checked={idxConfirm}
                                onChange={setIdxConfirm}
                              />

                              <HButton
                                variant="primary"
                                className="w-full"
                                disabled={flashBusy || !target || !idxConfirm || idxBootloaders.length > 1}
                                onClick={() =>
                                  void startJob('firmware.flash_index_radio', {
                                    serial: target,
                                    restore: true,
                                    fromBootloader: hasBoot,
                                    steamvr,
                                  })
                                }
                              >
                                <BoltIcon className="size-4" />
                                恢复 Index 原厂固件
                              </HButton>
                            </>
                          );
                        })()}
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <BaseStationCrpGuide />

                        <div className="space-y-3 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                          <HSwitchRow
                            label="确认当前接入的是平前面板 1.0 基站"
                            accent
                            checked={bsConfirm}
                            onChange={setBsConfirm}
                          />

                          {(fwScan?.baseStations?.length ?? 0) > 0 ? (
                            <div className="space-y-2">
                              {(fwScan?.baseStations ?? []).map((d) => (
                                <div
                                  key={d.mount}
                                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                                >
                                  <span className="truncate font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                    {d.name} ({d.mount}){d.usbSerial || d.usbPort ? ` · ${d.usbSerial || d.usbPort}` : ''}
                                  </span>
                                  <div className="flex items-center gap-1.5">
                                    <HButton
                                      variant="primary"
                                      size="xs"
                                      disabled={flashBusy || !bsConfirm || !fwScan?.hasLhbsImage}
                                      onClick={() =>
                                        void startJob('firmware.flash_basestation', {
                                          restore: false,
                                          driveMount: d.mount,
                                          steamvr,
                                        })
                                      }
                                    >
                                      刷入四基站固件
                                    </HButton>
                                    <HButton
                                      variant="amber"
                                      size="xs"
                                      disabled={flashBusy || !bsConfirm || !fwScan?.hasStockBaseImage}
                                      onClick={() =>
                                        void startJob('firmware.flash_basestation', {
                                          restore: true,
                                          driveMount: d.mount,
                                          steamvr,
                                        })
                                      }
                                    >
                                      还原原厂
                                    </HButton>
                                  </div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="rounded-lg bg-white px-3 py-2 text-xs text-zinc-500 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-950/70 dark:text-zinc-400 dark:ring-white/8">
                              按图示进 CRP DISABLD 盘后点「扫描」
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    <GuideJobProgress jobStatus={jobStatus} />
                  </>
                )}

                {/* ==================== STEP 7: PAIR (配对) ==================== */}
                {step === 'pair' && (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        无线配对
                      </h3>
                      <div className="flex items-center gap-2">
                        {dongles.length > 1 && targetDongle && (
                          <HSelect
                            value={targetDongle.serial}
                            options={dongles.map((d) => ({
                              value: d.serial,
                              label: `${d.boardName} · ${d.serial}`,
                            }))}
                            onChange={setPairDongleSerial}
                            className="w-52"
                          />
                        )}
                        <HButton
                          variant="secondary"
                          size="xs"
                          onClick={() => void refreshDongles()}
                        >
                          <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                          刷新
                        </HButton>
                      </div>
                    </div>

                    {/* Slim Single-Line Dongle Status Strip */}
                    <div className="flex items-center justify-between gap-3 rounded-xl bg-zinc-50 px-4 py-2.5 text-xs ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                      {targetDongle ? (
                        <>
                          <span className="font-semibold text-zinc-900 dark:text-white">
                            {targetDongle.boardName} · 已配对 {targetDongle.paired} / 在线{' '}
                            {targetDongle.joined}
                          </span>
                          <HBadge tone={targetDongle.pairing ? 'amber' : 'emerald'} dot>
                            {targetDongle.pairing ? '配对中' : '在线'}
                          </HBadge>
                        </>
                      ) : (
                        <>
                          <span className="text-zinc-500 dark:text-zinc-400">
                            未检测到在线 Doorman 接收器
                          </span>
                          <button
                            type="button"
                            onClick={() => goToStep('dongle')}
                            className="cursor-pointer font-medium text-zinc-800 hover:underline dark:text-zinc-200"
                          >
                            去刷接收器 →
                          </button>
                        </>
                      )}
                    </div>

                    {/* Clean Full-Width Single Pairing Card */}
                    <div className="space-y-4 rounded-2xl bg-zinc-50 p-5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                      <div className="text-sm font-bold text-zinc-900 dark:text-white">
                        无线配对
                      </div>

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
                              toast('已开启 30s 配对窗口');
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
                        {targetDongle?.pairing ? '停止配对' : '开启 30s 配对'}
                      </HButton>

                      <div className="space-y-1.5 text-xs text-zinc-600 dark:text-zinc-300">
                        <div>Tracker：长按电源至蓝灯闪</div>
                        <div>Index 手柄：系统键 + B 至蓝灯闪</div>
                      </div>
                    </div>
                  </>
                )}

                {/* ==================== STEP 8: DONE (完成) ==================== */}
                {step === 'done' && (
                  <>
                    <div className="flex items-center gap-3">
                      <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-emerald-600/15 text-emerald-700 dark:bg-emerald-400/18 dark:text-emerald-300">
                        <CheckCircleIcon className="size-5" />
                      </div>
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        配置完成
                      </h3>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <HBadge tone={st?.installed ? 'emerald' : 'amber'} dot>
                        {st?.installed ? '驱动已就绪' : '驱动待安装'}
                      </HBadge>
                      <HBadge tone={wirelessMode === 'doorman' ? 'sky' : 'zinc'}>
                        {wirelessMode === 'doorman' ? 'Doorman 方案' : '原装接收器'}
                      </HBadge>
                      <HBadge tone={dongles.length > 0 ? 'emerald' : 'zinc'} dot>
                        {dongles.length > 0
                          ? `已检测 ${dongles.length} 台 · 配对 ${totalPaired} / 在线 ${totalJoined}`
                          : wirelessMode === 'doorman'
                            ? '暂未检测到 Doorman 棒'
                            : '原装链路直连'}
                      </HBadge>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Clean Sticky Footer */}
            <div className="glass-panel-header flex shrink-0 items-center justify-between gap-3 border-t border-b-0 border-zinc-900/[0.08] px-6 py-3.5 dark:border-white/10">
              <HButton variant="ghost" size="sm" disabled={flashBusy} onClick={handleRequestDismiss}>
                跳过不再弹出
              </HButton>

              <div className="flex items-center gap-2">
                <HButton
                  variant="secondary"
                  size="sm"
                  disabled={currentStepIdx === 0 || flashBusy}
                  onClick={goPrev}
                >
                  <ChevronLeftIcon className="size-3.5" />
                  上一步
                </HButton>

                {step === 'done' ? (
                  <HButton
                    variant="primary"
                    size="sm"
                    disabled={flashBusy}
                    onClick={() => {
                      if (!flashBusyRef.current) onClose('completed');
                    }}
                  >
                    <CheckIcon className="size-3.5" />
                    完成
                  </HButton>
                ) : (
                  <HButton variant="primary" size="sm" disabled={flashBusy} onClick={goNext}>
                    下一步
                    <ChevronRightIcon className="size-3.5" />
                  </HButton>
                )}
              </div>
            </div>
          </div>
        </DialogPanel>
      </div>

      <HConfirmDialog
        open={open && pendingSteamvrJob !== null}
        title="刷写前将强制结束 Steam / SteamVR"
        description={
          pendingSteamvrJob
            ? `检测到正在运行的进程（${pendingSteamvrJob.runtimes.join('、')}）。刷写固件前必须强制结束 Steam / SteamVR 以防 USB 冲突，确认后将自动结束并立即开始刷写。`
            : ''
        }
        confirmLabel="强制结束 SteamVR 并开始刷写"
        onClose={() => setPendingSteamvrJob(null)}
        onConfirm={() => {
          const job = pendingSteamvrJob;
          setPendingSteamvrJob(null);
          if (job) {
            void invokeJobNow(job.method, job.params, true);
          }
        }}
      />
    </Dialog>
  );
}
