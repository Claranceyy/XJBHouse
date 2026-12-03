import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogPanel,
  DialogTitle,
} from '@headlessui/react';
import {
  ArrowPathIcon,
  BoltIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CpuChipIcon,
  CubeTransparentIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  LockClosedIcon,
  ShieldCheckIcon,
  SignalIcon,
  SparklesIcon,
  WifiIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { callBridge } from '../backend';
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
import type { BridgeDongle, FirmwareScanAll, InstallerStatus, JobStatus } from '../types';
import type { FwSubTab } from '../views/FirmwareView';
import { BoardBootloaderGuide, type BoardGuideInfo } from './BoardBootloaderGuide';
import {
  HBadge,
  HButton,
  HInput,
  HSegmented,
  HSelect,
  HSwitch,
  HSwitchRow,
  PixelBrandMark,
} from './ui';

export type GuideStepId = 'welcome' | 'driver' | 'mode' | 'dongle' | 'radio' | 'pair' | 'done';

export interface SetupGuideModalProps {
  open: boolean;
  triggerEl?: HTMLElement | null;
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: (customPath?: string) => Promise<InstallerStatus | null>;
  dongles: BridgeDongle[];
  refreshDongles: () => Promise<void>;
  pushLocalLog: (level: string, text: string) => void;
  toast: (msg: string, err?: boolean) => void;
  onClose: (reason: 'completed' | 'dismissed') => void;
  onNavigateTab: (
    tab: 'room' | 'rf' | 'devices' | 'bases' | 'firmware' | 'logs',
    fwSubTab?: FwSubTab,
  ) => void;
  initialStep?: GuideStepId;
}

type WirelessMode = 'stock' | 'doorman';

const STOCK_STEPS: readonly GuideStepId[] = ['welcome', 'driver', 'mode', 'done'];
const DOORMAN_STEPS: readonly GuideStepId[] = [
  'welcome',
  'driver',
  'mode',
  'dongle',
  'radio',
  'pair',
  'done',
];

const STEP_LABELS: Record<GuideStepId, string> = {
  welcome: '环境体检',
  driver: '安装驱动',
  mode: '无线方案',
  dongle: '接收器首刷',
  radio: '设备无线电',
  pair: '配对与抗干扰',
  done: '配置完成',
};

const QUICK_BOARD_META: ReadonlyArray<
  BoardGuideInfo & { shortTitle: string; tipLine: string; recommended?: boolean }
> = [
  {
    id: 1,
    display: 'Holyiot 21017',
    shortTitle: 'Holyiot 21017',
    soc: 'nRF52840',
    bootloader: 'dfu',
    dfuByPads: false,
    recommended: true,
    tipLine: '首选 · 免拆壳磁铁进 DFU',
  },
  {
    id: 2,
    display: 'Nordic PCA10059',
    shortTitle: 'Nordic PCA10059',
    soc: 'nRF52840',
    bootloader: 'dfu',
    dfuByPads: false,
    tipLine: '官方棒 · 按方形 RESET 键',
  },
  {
    id: 0,
    display: 'ProMicro nRF52840',
    shortTitle: 'ProMicro nRF52840',
    soc: 'nRF52840',
    bootloader: 'uf2',
    dfuByPads: false,
    tipLine: '短接 GND+RST · 31.2mm 铜线天线',
  },
  {
    id: 3,
    display: 'Kuroshin',
    shortTitle: 'Kuroshin',
    soc: 'nRF52840',
    bootloader: 'dfu',
    dfuByPads: true,
    tipLine: '拆壳短接 1/5 号焊盘进 DFU',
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

function popcount16(mask: number): number {
  let m = mask & 0xffff;
  let c = 0;
  while (m) {
    c += m & 1;
    m >>>= 1;
  }
  return c;
}

function getBoardOrderIndex(boardId: number, boards: FirmwareScanAll['boards']): number {
  const quickIdx = QUICK_BOARD_IDS.indexOf(boardId as (typeof QUICK_BOARD_IDS)[number]);
  if (quickIdx !== -1) return quickIdx;
  const others = boards.filter(
    (b) => !b.indexRadio && !QUICK_BOARD_IDS.includes(b.id as (typeof QUICK_BOARD_IDS)[number]),
  );
  const otherIdx = others.findIndex((b) => b.id === boardId);
  return QUICK_BOARD_IDS.length + (otherIdx === -1 ? 0 : otherIdx);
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

/* ---- 4-Model Shared Sliding Pill Selector (GPU Transform + Static Resize Snap) ---- */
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
      aria-label="常用 Doorman 接收器型号选择"
      className="relative grid grid-cols-4 gap-1.5 rounded-xl bg-zinc-900/[0.045] p-1 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.04] dark:ring-white/10"
    >
      <div
        ref={pillRef}
        aria-hidden="true"
        className="xjb-sliding-pill rounded-lg bg-zinc-900 shadow-xs dark:bg-zinc-100"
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
            className={`relative z-1 flex cursor-pointer flex-col items-start rounded-lg px-2.5 py-2 text-left transition-colors duration-150 ${
              active
                ? 'text-white dark:text-zinc-950'
                : 'text-zinc-700 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white'
            }`}
          >
            <div className="flex w-full items-center justify-between gap-1 text-[11.5px] font-semibold leading-tight">
              <span className="truncate">
                {m.shortTitle}
                {m.recommended ? ' ★' : ''}
              </span>
            </div>
            <span
              className={`mt-1 line-clamp-1 text-[10.5px] leading-snug ${
                active
                  ? 'text-zinc-300 dark:text-zinc-700'
                  : 'text-zinc-500 dark:text-zinc-400'
              }`}
            >
              {m.tipLine}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/* ---- Shared Pure-GPU scaleX Job Progress Bar ---- */
function GuideJobProgress({ jobStatus }: { jobStatus: JobStatus | null }) {
  const pct = Math.max(0, Math.min(100, Math.round((jobStatus?.progress ?? 0) * 100)));

  return (
    <div className="space-y-2 rounded-xl bg-zinc-900/[0.035] p-3 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:ring-white/10">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span
          className={`truncate font-medium ${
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
            ? jobStatus.statusText || '正在刷写固件...'
            : jobStatus?.finished && !jobStatus.ok
              ? `刷写失败: ${jobStatus.error || jobStatus.statusText}`
              : jobStatus?.finished && jobStatus.ok
                ? jobStatus.statusText || '刷写任务已完成'
                : '固件刷写引擎就绪'}
        </span>
        <span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums text-zinc-600 dark:text-zinc-300">
          {pct}%
        </span>
      </div>

      <div className="relative h-2 w-full overflow-hidden rounded-[3px] bg-zinc-900/12 dark:bg-white/10">
        <div
          className="h-full w-full origin-left bg-zinc-800 transition-transform duration-180 ease-in-out motion-reduce:transition-none dark:bg-zinc-200"
          style={{ transform: `scaleX(${pct / 100})` }}
        />
        <div className="pixel-segment-overlay absolute inset-0" />
      </div>

      {jobStatus && jobStatus.logs.length > 0 && (
        <div className="max-h-20 overflow-y-auto pt-0.5 font-mono text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300">
          {jobStatus.logs.map((line, idx) => (
            <div key={idx}>{line}</div>
          ))}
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
  toast,
  onClose,
  onNavigateTab,
  initialStep,
}: SetupGuideModalProps) {
  const [rendered, setRendered] = useState(open);
  const [openSettleTick, setOpenSettleTick] = useState(0);

  const [wirelessMode, setWirelessMode] = useState<WirelessMode>(() =>
    resolveInitialMode(initialStep, dongles.length),
  );
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [step, setStep] = useState<GuideStepId>(() => initialStep ?? 'welcome');
  const [prevOpenProp, setPrevOpenProp] = useState(open);
  const [prevInitialStepProp, setPrevInitialStepProp] = useState<GuideStepId | undefined>(
    initialStep,
  );

  // Driver step state
  const [steamvrDraft, setSteamvrDraft] = useState(installerStatus?.steamvrRoot ?? '');
  const [installerBusy, setInstallerBusy] = useState(false);
  const [closingRuntimes, setClosingRuntimes] = useState(false);
  const [installerLogs, setInstallerLogs] = useState<string[]>([]);

  // Hardware scan & flashing state (dongle + radio)
  const [fwScan, setFwScan] = useState<FirmwareScanAll | null>(null);
  const [scanningHw, setScanningHw] = useState(false);
  const [jobStatus, setJobStatus] = useState<JobStatus | null>(null);
  const [selectedBoardId, setSelectedBoardId] = useState<number>(1);
  const [boardDir, setBoardDir] = useState<number>(1);
  const [radioSubTab, setRadioSubTab] = useState<'tk' | 'index'>('tk');
  const [wiredSel, setWiredSel] = useState<Record<string, boolean>>({});
  const [wirelessSel, setWirelessSel] = useState<Record<string, boolean>>({});
  const [idxConfirm, setIdxConfirm] = useState(false);

  // Pair & RF state
  const [pairDongleSerial, setPairDongleSerial] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [rfBusy, setRfBusy] = useState(false);
  const [rfStageText, setRfStageText] = useState('');

  // FLIP dialog refs (matched to HConfirmDialog)
  const originElRef = useRef<HTMLElement | null>(null);
  const originRectRef = useRef<DOMRect | null>(null);
  const restoreOnCloseRef = useRef<boolean>(false);
  const phaseRef = useRef<'closed' | 'open' | 'closing'>('closed');

  const panelRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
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

  // StrictMode-safe prop sync on open / initialStep transitions
  if (open !== prevOpenProp) {
    setPrevOpenProp(open);
    if (open) {
      const targetStep = initialStep ?? 'welcome';
      setStep(targetStep);
      setWirelessMode(resolveInitialMode(initialStep, dongles.length));
      setPrevInitialStepProp(initialStep);
      setUserPickedMode(false);
      setRadioSubTab('tk');
      setIdxConfirm(false);
      setInstallerLogs([]);
    }
  } else if (open && initialStep !== prevInitialStepProp) {
    setPrevInitialStepProp(initialStep);
    if (initialStep) {
      setStep(initialStep);
      if (isDoormanOnlyStep(initialStep)) {
        setWirelessMode('doorman');
      }
    }
  }

  // Capture trigger element & rect BEFORE Dialog mounts FocusTrap
  if (open && !rendered) {
    const fallback = saveActiveFocus();
    const resolved =
      triggerEl ??
      (fallback && fallback !== document.body && fallback !== document.documentElement
        ? fallback
        : null);
    originElRef.current = resolved;
    originRectRef.current = getDialogTriggerRect(resolved);
    setRendered(true);
  } else if (open && triggerEl && originElRef.current !== triggerEl) {
    originElRef.current = triggerEl;
    originRectRef.current = getDialogTriggerRect(triggerEl);
  }

  // Automatically default to 'doorman' when dongles are detected before explicit choice
  useEffect(() => {
    if (open && !userPickedMode && dongles.length > 0 && wirelessMode === 'stock') {
      setWirelessMode('doorman');
    }
  }, [open, userPickedMode, dongles.length, wirelessMode]);

  useEffect(() => {
    if (installerStatus?.steamvrRoot) {
      setSteamvrDraft(installerStatus.steamvrRoot);
    }
  }, [installerStatus?.steamvrRoot]);

  const activeSteps = wirelessMode === 'doorman' ? DOORMAN_STEPS : STOCK_STEPS;
  const currentStepIdx = Math.max(0, activeSteps.indexOf(step));
  const progressRatio = (currentStepIdx + 1) / activeSteps.length;

  const cancelAllDialogAnims = useCallback(() => {
    panelAnimRef.current?.cancel();
    panelAnimRef.current = null;
    panelOpacityAnimRef.current?.cancel();
    panelOpacityAnimRef.current = null;
    contentAnimRef.current?.cancel();
    contentAnimRef.current = null;
    backdropAnimRef.current?.cancel();
    backdropAnimRef.current = null;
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

  // Dialog FLIP open / shrink-back close WAAPI lifecycle (matching HConfirmDialog)
  useLayoutEffect(() => {
    if (!rendered) {
      phaseRef.current = 'closed';
      return;
    }

    const panelEl = panelRef.current;
    const contentEl = contentRef.current;
    const backdropEl = backdropRef.current;
    if (!panelEl || !contentEl) return;

    if (open) {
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
            setOpenSettleTick((t) => t + 1);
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
          setOpenSettleTick((t) => t + 1);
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

    // Closing transition
    if (phaseRef.current !== 'open') return;
    phaseRef.current = 'closing';

    // Capture live visual rects & opacities BEFORE canceling any in-flight open animation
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
      pAnim.onfinish = () => {
        if (panelAnimRef.current !== pAnim) return;
        panelEl.style.opacity = '0';
        contentEl.style.opacity = '0';
        if (backdropEl) backdropEl.style.opacity = '0';
        cancelAllDialogAnims();
        phaseRef.current = 'closed';
        restoreOnCloseRef.current = true;
        setRendered(false);
      };
      return;
    }

    const fromTransform = buildFlipTransform(liveRect, restRect);
    const liveOriginRect =
      getDialogTriggerRect(triggerEl ?? originElRef.current) ?? originRectRef.current;
    const toTransform = buildFlipTransform(liveOriginRect, restRect);

    // Content fades out in first 30% before panel shrinks back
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

    pTransformAnim.onfinish = () => {
      if (panelAnimRef.current !== pTransformAnim) return;
      panelEl.style.opacity = '0';
      contentEl.style.opacity = '0';
      if (backdropEl) backdropEl.style.opacity = '0';
      cancelAllDialogAnims();
      phaseRef.current = 'closed';
      restoreOnCloseRef.current = true;
      setRendered(false);
    };
  }, [open, rendered, triggerEl, cancelAllDialogAnims]);

  // Directional horizontal step content glide (260/190ms EASE_MORPH; reduced-motion 150ms fade)
  useLayoutEffect(() => {
    if (!rendered || !open) {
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
  }, [step, open, rendered]);

  const steamvr = installerStatus?.steamvrRoot || '';

  const scanHardware = useCallback(async () => {
    setScanningHw(true);
    try {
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
    } catch (e) {
      toast(`扫描硬件失败: ${String(e)}`, true);
    } finally {
      setScanningHw(false);
    }
  }, [steamvr, selectedBoardId, toast]);

  // Step-triggered live hardware / status refresh
  useEffect(() => {
    if (!open) return;
    if (step === 'welcome' || step === 'driver') {
      void refreshInstallerStatus();
    } else if (step === 'dongle' || step === 'radio') {
      void scanHardware();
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

  // Live dongle polling while on the pair step so pairing & RF mask updates immediately
  useEffect(() => {
    if (!open || step !== 'pair') return;
    const id = window.setInterval(() => {
      void refreshDongles();
    }, 1200);
    return () => window.clearInterval(id);
  }, [open, step, refreshDongles]);

  // Shared 240ms job.status polling for dongle / radio / Index flashing
  useEffect(() => {
    if (!open || !jobStatus?.running) return;
    const id = window.setInterval(async () => {
      try {
        const next = await callBridge<JobStatus>('job.status');
        setJobStatus(next);
        if (!next.running && next.finished) {
          window.clearInterval(id);
          if (next.ok) {
            toast(next.statusText || '刷写任务已完成');
            pushLocalLog('info', next.statusText || '向导刷写任务已完成');
          } else if (next.error) {
            toast(next.error, true);
            pushLocalLog('error', next.error);
          }
          void scanHardware();
          void refreshDongles();
        }
      } catch {
        // ignore transient poll errors
      }
    }, 240);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, jobStatus?.running]);

  const startJob = async (method: string, params: Record<string, unknown>) => {
    try {
      const snap = await callBridge<JobStatus>(method, params);
      setJobStatus(snap);
    } catch (e) {
      toast(String(e), true);
    }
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

  const handleInstallDriver = async () => {
    if (!installerStatus) return;
    setInstallerBusy(true);
    setInstallerLogs(['正在备份原厂 driver_lighthouse.dll (.stock) 并注入 XJBHouse 驱动...']);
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
    const targetIdx = activeSteps.indexOf(target);
    if (targetIdx === -1 || target === step) return;
    stepDirRef.current = targetIdx >= currentStepIdx ? 1 : -1;
    setStep(target);
  };

  const goNext = () => {
    const next = activeSteps[currentStepIdx + 1];
    if (next) {
      stepDirRef.current = 1;
      setStep(next);
    }
  };

  const goPrev = () => {
    const prev = activeSteps[currentStepIdx - 1];
    if (prev) {
      stepDirRef.current = -1;
      setStep(prev);
    }
  };

  const selectBoard = (nextId: number) => {
    if (nextId === selectedBoardId) return;
    const boards = fwScan?.boards ?? [];
    const prevOrder = getBoardOrderIndex(selectedBoardId, boards);
    const nextOrder = getBoardOrderIndex(nextId, boards);
    setBoardDir(nextOrder >= prevOrder ? 1 : -1);
    setSelectedBoardId(nextId);
  };

  const selectedBoardInfo: BoardGuideInfo = useMemo(() => {
    const live = fwScan?.boards.find((b) => b.id === selectedBoardId && !b.indexRadio);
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
      QUICK_BOARD_META.find((m) => m.id === selectedBoardId) ?? QUICK_BOARD_META[0];
    return {
      id: fallback.id,
      display: fallback.display,
      soc: fallback.soc,
      bootloader: fallback.bootloader,
      dfuByPads: fallback.dfuByPads,
    };
  }, [fwScan?.boards, selectedBoardId]);

  const nonIndexBoardOptions = useMemo(() => {
    const live = (fwScan?.boards ?? []).filter((b) => !b.indexRadio);
    if (live.length > 0) {
      return live.map((b) => ({
        value: b.id,
        label: b.display,
        sublabel: b.bootloader.toUpperCase(),
      }));
    }
    return QUICK_BOARD_META.map((b) => ({
      value: b.id,
      label: b.display,
      sublabel: b.bootloader.toUpperCase(),
    }));
  }, [fwScan?.boards]);

  const targetDongle = useMemo(() => {
    if (dongles.length === 0) return null;
    if (pairDongleSerial) {
      const found = dongles.find((d) => d.serial === pairDongleSerial);
      if (found) return found;
    }
    return dongles.find((d) => d.role === 'main') ?? dongles[0];
  }, [dongles, pairDongleSerial]);

  const st = installerStatus;
  const hasRunning = Boolean(st && st.runningRuntimes.length > 0);
  const jobBusy = Boolean(jobStatus?.running);
  const activeChanCount = targetDongle ? popcount16(targetDongle.channelMask) : 0;
  const homeChanCount = targetDongle ? popcount16(targetDongle.homeMask) : 0;
  const totalPaired = dongles.reduce((acc, d) => acc + d.paired, 0);
  const totalJoined = dongles.reduce((acc, d) => acc + d.joined, 0);

  const handleRequestDismiss = useCallback(() => {
    if (!open) return;
    onClose('dismissed');
  }, [open, onClose]);

  const handleCompleteJump = (
    tab: 'room' | 'rf' | 'devices' | 'bases' | 'firmware' | 'logs',
    fwSubTab?: FwSubTab,
  ) => {
    onClose('completed');
    onNavigateTab(tab, fwSubTab);
  };

  return (
    <Dialog open={rendered} onClose={handleRequestDismiss} className="relative z-50">
      <DialogBackdrop
        ref={backdropRef}
        className="fixed inset-0 bg-zinc-950/50 backdrop-blur-sm dark:bg-black/70"
      />

      <div
        className={`fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 ${
          open ? '' : 'pointer-events-none'
        }`}
      >
        <DialogPanel
          ref={panelRef}
          className="flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white ring-1 ring-zinc-900/12 shadow-2xl will-change-transform dark:bg-zinc-950 dark:ring-white/14 dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]"
        >
          <div ref={contentRef} className="flex min-h-0 flex-1 flex-col">
            {/* Pure GPU scaleX Top Progress Bar */}
            <div className="h-[3px] w-full shrink-0 bg-zinc-900/[0.06] dark:bg-white/[0.07]">
              <div
                className="h-full w-full origin-left bg-zinc-900 transition-transform duration-200 ease-in-out motion-reduce:transition-none dark:bg-zinc-100"
                style={{ transform: `scaleX(${progressRatio})` }}
              />
            </div>

            {/* Header & Branching Step Indicator Pills */}
            <div className="shrink-0 border-b border-zinc-900/[0.08] px-6 py-4 dark:border-white/10">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-zinc-900 text-white shadow-xs dark:bg-zinc-100 dark:text-zinc-950">
                    <PixelBrandMark className="size-4" />
                  </div>
                  <div>
                    <DialogTitle className="text-sm font-bold tracking-tight text-zinc-900 dark:text-white">
                      XJBHouse Studio · 首次配置向导
                    </DialogTitle>
                    <p className="mt-0.5 text-[11.5px] text-zinc-500 dark:text-zinc-400">
                      纯本地离线部署 · 自动 <span className="font-mono">.stock</span> 原厂备份 · 随时可一键无损还原
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <HBadge tone="zinc" className="font-mono tabular-nums">
                    步骤 {currentStepIdx + 1} / {activeSteps.length}
                  </HBadge>
                  <HBadge tone={wirelessMode === 'doorman' ? 'sky' : 'zinc'}>
                    {wirelessMode === 'doorman' ? 'Doorman 方案' : '原装接收器'}
                  </HBadge>
                  <button
                    type="button"
                    aria-label="关闭引导向导"
                    onClick={handleRequestDismiss}
                    className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                  >
                    <XMarkIcon className="size-4" />
                  </button>
                </div>
              </div>

              {/* Clickable Step Pills */}
              <nav
                aria-label="引导步骤"
                className="mt-3.5 flex flex-wrap items-center gap-1.5"
              >
                {activeSteps.map((sid, idx) => {
                  const isCurrent = sid === step;
                  const isPassed = idx < currentStepIdx;
                  return (
                    <button
                      key={sid}
                      type="button"
                      aria-current={isCurrent ? 'step' : undefined}
                      onClick={() => goToStep(sid)}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ${
                        isCurrent
                          ? 'bg-zinc-900 font-semibold text-white shadow-xs dark:bg-zinc-100 dark:text-zinc-950'
                          : isPassed
                            ? 'bg-zinc-900/[0.05] text-zinc-800 ring-1 ring-inset ring-zinc-900/10 hover:bg-zinc-900/[0.09] dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10 dark:hover:bg-white/[0.11]'
                            : 'bg-transparent text-zinc-500 ring-1 ring-inset ring-zinc-900/[0.07] hover:bg-zinc-900/[0.04] hover:text-zinc-800 dark:text-zinc-400 dark:ring-white/[0.08] dark:hover:bg-white/[0.05] dark:hover:text-zinc-200'
                      }`}
                    >
                      <span
                        className={`flex size-4 items-center justify-center rounded text-[10px] font-mono font-semibold ${
                          isCurrent
                            ? 'bg-white/20 text-white dark:bg-zinc-950/15 dark:text-zinc-950'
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
              </nav>
            </div>

            {/* Scrollable Step Body with Directional Motion */}
            <div
              ref={scrollBodyRef}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-5"
            >
              <div ref={stepContentRef} className="space-y-4">
                {/* ==================== STEP 1: WELCOME ==================== */}
                {step === 'welcome' && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                          欢迎使用 XJBHouse Studio · 本机环境体检
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                          以下为本机实时检测结果。确认无误后点击「下一步」即可开始注入驱动并选择你的无线接收方案。
                        </p>
                      </div>
                      <HButton
                        variant="secondary"
                        size="xs"
                        onClick={() => void refreshInstallerStatus()}
                      >
                        <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                        重新体检
                      </HButton>
                    </div>

                    {/* Live 3-Card Environment Check */}
                    <div className="grid grid-cols-3 gap-3">
                      {/* Card 1: SteamVR Path */}
                      <div className="flex flex-col justify-between rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                              SteamVR 目录
                            </span>
                            <FolderOpenIcon className="size-4 text-zinc-400 dark:text-zinc-500" />
                          </div>
                          <div className="mt-2.5">
                            {!st ? (
                              <HBadge tone="zinc">检测中...</HBadge>
                            ) : st.steamvrValid ? (
                              <HBadge tone="emerald" dot>
                                已自动定位
                              </HBadge>
                            ) : (
                              <HBadge tone="rose" dot>
                                待手动指定
                              </HBadge>
                            )}
                          </div>
                        </div>
                        <p
                          title={st?.steamvrRoot || ''}
                          className="mt-3 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400"
                        >
                          {st?.steamvrRoot || '下一步可浏览选择 SteamVR 路径'}
                        </p>
                      </div>

                      {/* Card 2: Current Driver Status */}
                      <div className="flex flex-col justify-between rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                              当前驱动状态
                            </span>
                            <ShieldCheckIcon className="size-4 text-zinc-400 dark:text-zinc-500" />
                          </div>
                          <div className="mt-2.5">
                            {!st ? (
                              <HBadge tone="zinc">读取中...</HBadge>
                            ) : !st.steamvrValid ? (
                              <HBadge tone="rose">无效目录</HBadge>
                            ) : st.installed ? (
                              <HBadge tone="emerald" dot>
                                已注入 ({st.installedVersion || st.version})
                              </HBadge>
                            ) : st.replaced ? (
                              <HBadge tone="amber" dot>
                                被 Steam 更新覆盖
                              </HBadge>
                            ) : (
                              <HBadge tone="zinc">原厂驱动（未注入）</HBadge>
                            )}
                          </div>
                        </div>
                        <p className="mt-3 text-[11px] text-zinc-500 dark:text-zinc-400">
                          {st?.hasStockBackup
                            ? '已检测到 .stock 原厂备份文件'
                            : '首次注入将自动创建 .stock 安全备份'}
                        </p>
                      </div>

                      {/* Card 3: Steam / SteamVR Processes */}
                      <div className="flex flex-col justify-between rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                              Steam / SteamVR 进程
                            </span>
                            <CpuChipIcon className="size-4 text-zinc-400 dark:text-zinc-500" />
                          </div>
                          <div className="mt-2.5">
                            {!st ? (
                              <HBadge tone="zinc">检测中...</HBadge>
                            ) : st.runningRuntimes.length === 0 ? (
                              <HBadge tone="emerald" dot>
                                未运行 · 可直接安装
                              </HBadge>
                            ) : (
                              <HBadge tone="amber" dot>
                                检测到 {st.runningRuntimes.length} 个运行进程
                              </HBadge>
                            )}
                          </div>
                        </div>
                        <p className="mt-3 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                          {st && st.runningRuntimes.length > 0
                            ? st.runningRuntimes.join(' · ')
                            : '无文件占用，可安心注入驱动'}
                        </p>
                      </div>
                    </div>

                    {/* Offline & .stock Safety Reassurance */}
                    <div className="space-y-2.5 rounded-xl bg-zinc-900/[0.03] p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.03] dark:ring-white/10">
                      <div className="flex items-center gap-2 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                        <LockClosedIcon className="size-4 text-zinc-600 dark:text-zinc-300" />
                        <span>安全与零风险承诺</span>
                      </div>
                      <div className="grid grid-cols-3 gap-3 text-[11.5px] leading-relaxed text-zinc-600 dark:text-zinc-300">
                        <div className="rounded-lg bg-white p-3 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-900/90 dark:ring-white/8">
                          <div className="font-semibold text-zinc-900 dark:text-white">
                            100% 离线本地操作
                          </div>
                          <p className="mt-1 text-zinc-500 dark:text-zinc-400">
                            驱动替换、内置固件包刷写与频谱扫描全部在本机完成，无需联网，不上传任何配置或设备序列号。
                          </p>
                        </div>
                        <div className="rounded-lg bg-white p-3 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-900/90 dark:ring-white/8">
                          <div className="font-semibold text-zinc-900 dark:text-white">
                            自动 .stock 原厂备份
                          </div>
                          <p className="mt-1 text-zinc-500 dark:text-zinc-400">
                            注入驱动前自动保存原厂 <span className="font-mono">driver_lighthouse.dll.stock</span>，随时可在「驱动固件」页一键无损恢复。
                          </p>
                        </div>
                        <div className="rounded-lg bg-white p-3 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-900/90 dark:ring-white/8">
                          <div className="font-semibold text-zinc-900 dark:text-white">
                            支持原装与 Doorman 双路线
                          </div>
                          <p className="mt-1 text-zinc-500 dark:text-zinc-400">
                            原装接收器用户免刷机 4 步即可使用；第三方 Doorman 接收器用户提供全流程硬件图示引导。
                          </p>
                        </div>
                      </div>
                    </div>

                    {st?.installed && (
                      <div className="flex items-center justify-between gap-3 rounded-xl bg-emerald-500/[0.08] px-4 py-3 ring-1 ring-inset ring-emerald-600/22 dark:bg-emerald-400/[0.08] dark:ring-emerald-400/22">
                        <div className="flex items-center gap-2 text-xs font-medium text-emerald-900 dark:text-emerald-200">
                          <CheckCircleIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          <span>
                            检测到本机已注入 XJBHouse 驱动 ({st.installedVersion || st.version})，你可以直接跳至「无线方案」或按顺序检查。
                          </span>
                        </div>
                        <HButton variant="secondary" size="xs" onClick={() => goToStep('mode')}>
                          直达无线方案
                        </HButton>
                      </div>
                    )}
                  </>
                )}

                {/* ==================== STEP 2: DRIVER ==================== */}
                {step === 'driver' && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                          安装 XJBHouse SteamVR 驱动
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                          将 XJBHouse 定位与抗干扰驱动注入 SteamVR 目录，原厂文件会自动备份为{' '}
                          <span className="font-mono">.stock</span>。
                        </p>
                      </div>
                      {st?.installed ? (
                        <HBadge tone="emerald" dot>
                          驱动已注入就绪 · {st.installedVersion || st.version}
                        </HBadge>
                      ) : st?.replaced ? (
                        <HBadge tone="amber" dot>
                          被 SteamVR 更新覆盖 · 需重新注入
                        </HBadge>
                      ) : (
                        <HBadge tone="zinc">尚未注入</HBadge>
                      )}
                    </div>

                    {/* Editable SteamVR Path */}
                    <div className="space-y-2 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                          SteamVR 安装目录
                        </span>
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          {st?.steamvrValid ? '目录校验通过' : '请指向包含 drivers/lighthouse 的 SteamVR 目录'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <HInput
                          mono
                          value={steamvrDraft}
                          onChange={setSteamvrDraft}
                          placeholder="例如 C:\Program Files (x86)\Steam\steamapps\common\SteamVR"
                          className="min-w-0 flex-1"
                        />
                        <HButton
                          variant="secondary"
                          size="sm"
                          disabled={installerBusy || !steamvrDraft.trim()}
                          onClick={async () => {
                            const nextPath = steamvrDraft.trim();
                            if (!nextPath) return;
                            try {
                              await callBridge('installer.set_steamvr', { steamvr: nextPath });
                              await refreshInstallerStatus(nextPath);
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
                      {st && !st.steamvrValid && (
                        <p className="text-[11px] text-rose-700 dark:text-rose-300">
                          当前路径无效：未找到 SteamVR 原厂 Lighthouse 驱动目录，请点击「浏览」手动指定。
                        </p>
                      )}
                    </div>

                    {/* Running Processes Amber Warning */}
                    {hasRunning && st && (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/[0.08] p-3.5 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-400/[0.07] dark:ring-amber-300/20">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
                            <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                            <span>检测到运行中的 Steam / SteamVR 进程，注入前请先关闭</span>
                          </div>
                          <div className="truncate font-mono text-[11px] text-amber-800/85 dark:text-amber-200/75">
                            {st.runningRuntimes.join(' · ')}
                          </div>
                        </div>
                        <HButton
                          variant="amber"
                          size="sm"
                          disabled={closingRuntimes}
                          onClick={() => void handleCloseRuntimes()}
                        >
                          {closingRuntimes ? '正在关闭...' : '一键关闭 Steam / SteamVR'}
                        </HButton>
                      </div>
                    )}

                    {/* Installed Ready Banner */}
                    {st?.installed && (
                      <div className="flex items-center gap-2.5 rounded-xl bg-emerald-500/[0.08] px-4 py-3 ring-1 ring-inset ring-emerald-600/22 dark:bg-emerald-400/[0.08] dark:ring-emerald-400/22">
                        <CheckCircleIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        <div className="text-xs text-emerald-900 dark:text-emerald-200">
                          <span className="font-semibold">驱动已注入就绪</span>
                          <span className="ml-2 text-emerald-800/85 dark:text-emerald-200/80">
                            当前版本 {st.installedVersion || st.version}
                            {st.hasStockBackup ? ' · 原厂 .stock 备份完整' : ''}，可直接点击「下一步」。
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Primary Action Row */}
                    <div className="flex flex-wrap items-center gap-2.5">
                      <HButton
                        variant="primary"
                        disabled={
                          installerBusy ||
                          hasRunning ||
                          !st?.steamvrValid ||
                          !st?.packageHasDriver
                        }
                        onClick={() => void handleInstallDriver()}
                        className="min-w-[200px]"
                      >
                        <BoltIcon className="size-4" />
                        {installerBusy
                          ? '正在注入驱动...'
                          : st?.installed
                            ? '重新注入 XJBHouse 驱动'
                            : st?.replaced
                              ? '一键修复 XJBHouse 驱动'
                              : '一键注入 XJBHouse 驱动'}
                      </HButton>

                      <HButton
                        variant="secondary"
                        disabled={installerBusy}
                        onClick={() => void refreshInstallerStatus()}
                      >
                        <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                        刷新状态
                      </HButton>

                      {st && !st.packageHasDriver && (
                        <span className="text-[11px] text-rose-700 dark:text-rose-300">
                          未在程序目录找到随附的 driver_lighthouse.dll，请检查安装包完整性。
                        </span>
                      )}
                    </div>

                    {/* Live Driver Install Log Box */}
                    <div className="rounded-xl bg-zinc-900/[0.035] p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-black/40 dark:ring-white/10">
                      <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                        <span>驱动写入实时日志</span>
                        <span className="font-mono">
                          {installerLogs.length > 0 ? `${installerLogs.length} 条记录` : '待执行'}
                        </span>
                      </div>
                      <div className="max-h-28 min-h-[68px] overflow-y-auto font-mono text-[11px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                        {installerLogs.length === 0 ? (
                          <span className="text-zinc-400 dark:text-zinc-500">
                            点击上方「一键注入 XJBHouse 驱动」后，将在此输出备份与文件写入进度...
                          </span>
                        ) : (
                          installerLogs.map((line, idx) => <div key={idx}>{line}</div>)
                        )}
                      </div>
                    </div>
                  </>
                )}

                {/* ==================== STEP 3: WIRELESS MODE ==================== */}
                {step === 'mode' && (
                  <>
                    <div>
                      <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                        选择你的无线接收器方案
                      </h3>
                      <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                        根据你使用的接收器类型选择对应流程；向导将自动调整后续步骤数量，且日后随时可切换。
                      </p>
                    </div>

                    <div role="radiogroup" aria-label="无线接收器方案" className="grid grid-cols-2 gap-4">
                      {/* Stock Option Card */}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={wirelessMode === 'stock'}
                        onClick={() => {
                          setUserPickedMode(true);
                          setWirelessMode('stock');
                        }}
                        className={`group flex cursor-pointer flex-col justify-between rounded-2xl p-5 text-left transition-colors duration-150 ${
                          wirelessMode === 'stock'
                            ? 'bg-zinc-900/[0.045] ring-2 ring-zinc-900 dark:bg-white/[0.06] dark:ring-zinc-100'
                            : 'bg-zinc-50 ring-1 ring-inset ring-zinc-900/10 hover:bg-zinc-100/80 hover:ring-zinc-900/22 dark:bg-zinc-900/70 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/22'
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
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
                                使用原装接收器
                              </span>
                            </div>
                            <HBadge tone="emerald" className="shrink-0 whitespace-nowrap">
                              免刷机 · 最快上手
                            </HBadge>
                          </div>

                          <p className="mt-3 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
                            适用于 <strong>Valve Index 原厂内置接收器</strong> 与{' '}
                            <strong>HTC Watchman 官方接收器</strong>。零刷机风险，保留你现有的全部配对记录，立即使用改进后的基站定位求解器。
                          </p>

                          <ul className="mt-3.5 space-y-1.5 text-[11.5px] text-zinc-600 dark:text-zinc-400">
                            <li className="flex items-center gap-2">
                              <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                              <span>零固件改动，保留原厂 Watchman 无线协议</span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                              <span>支持最多 16 台基站实时空间求解与异常过滤</span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                              <span>精简为 4 步，下一步即可完成并开始游玩</span>
                            </li>
                          </ul>
                        </div>

                        <div className="mt-4 flex items-center justify-between border-t border-zinc-900/[0.08] pt-3 text-[11px] font-medium text-zinc-500 dark:border-white/10 dark:text-zinc-400">
                          <span>引导路线</span>
                          <span className="font-mono text-zinc-800 dark:text-zinc-200">
                            环境体检 → 驱动 → 方案 → 完成 (4步)
                          </span>
                        </div>
                      </button>

                      {/* Doorman Option Card */}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={wirelessMode === 'doorman'}
                        onClick={() => {
                          setUserPickedMode(true);
                          setWirelessMode('doorman');
                        }}
                        className={`group flex cursor-pointer flex-col justify-between rounded-2xl p-5 text-left transition-colors duration-150 ${
                          wirelessMode === 'doorman'
                            ? 'bg-zinc-900/[0.045] ring-2 ring-zinc-900 dark:bg-white/[0.06] dark:ring-zinc-100'
                            : 'bg-zinc-50 ring-1 ring-inset ring-zinc-900/10 hover:bg-zinc-100/80 hover:ring-zinc-900/22 dark:bg-zinc-900/70 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/22'
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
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
                                Doorman 2.4G 抗干扰方案
                              </span>
                            </div>
                            <HBadge tone="amber" className="shrink-0 whitespace-nowrap">
                              多追踪器 / 第三方
                            </HBadge>
                          </div>

                          <p className="mt-3 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
                            支持 <strong>16 信道自适应跳频</strong>、<strong>2.4GHz 实时频谱避让</strong> 与{' '}
                            <strong>无线中继 (Repeater)</strong>，显著改善多追踪器同时在线时的丢包、瞬移与 Wi-Fi 干扰问题。
                          </p>

                          <div className="mt-3 rounded-xl bg-amber-500/[0.08] px-3 py-2 text-[11px] leading-relaxed text-amber-900 ring-1 ring-inset ring-amber-500/22 dark:bg-amber-400/[0.08] dark:text-amber-200 dark:ring-amber-300/20">
                            重要说明：接收器与 TK 追踪器 / 手柄需<strong>统一刷入 Doorman 固件</strong>才能互相连接；且随时可在「驱动固件」页<strong>一键还原原厂 Watchman</strong>。
                          </div>
                        </div>

                        <div className="mt-4 flex items-center justify-between border-t border-zinc-900/[0.08] pt-3 text-[11px] font-medium text-zinc-500 dark:border-white/10 dark:text-zinc-400">
                          <span>引导路线</span>
                          <span className="font-mono text-zinc-800 dark:text-zinc-200">
                            含首刷 · 无线电 · 配对扫频 (7步)
                          </span>
                        </div>
                      </button>
                    </div>

                    {dongles.length > 0 && (
                      <div className="flex items-center justify-between gap-2 rounded-xl bg-zinc-900/[0.035] px-4 py-2.5 text-xs text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.035] dark:text-zinc-300 dark:ring-white/10">
                        <span>
                          已检测到本机在线的 Doorman 接收器：
                          <strong className="ml-1 font-mono text-zinc-900 dark:text-white">
                            {dongles[0].boardName} · {dongles[0].serial}
                          </strong>
                          {dongles.length > 1 ? ` 等共 ${dongles.length} 个` : ''}
                        </span>
                        <HBadge tone="emerald" dot>
                          硬件就绪
                        </HBadge>
                      </div>
                    )}
                  </>
                )}

                {/* ==================== STEP 4: DONGLE FIRST-FLASH ==================== */}
                {step === 'dongle' && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                          Doorman 接收器选型与首次刷机
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                          选择你手头的 nRF52840 / nRF52833 接收器型号，按下方 PCB 图示进入刷机模式后扫描并写入固件。
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {nonIndexBoardOptions.length > 4 && (
                          <HSelect
                            value={selectedBoardId}
                            options={nonIndexBoardOptions}
                            onChange={selectBoard}
                            className="w-52"
                          />
                        )}
                        <HButton
                          variant="secondary"
                          size="xs"
                          disabled={scanningHw || jobBusy}
                          onClick={() => void scanHardware()}
                        >
                          <ArrowPathIcon
                            className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                              scanningHw ? 'animate-spin' : ''
                            }`}
                          />
                          {scanningHw ? '扫描中...' : '扫描硬件'}
                        </HButton>
                      </div>
                    </div>

                    {/* Already-Flashed Doorman Dongles Card */}
                    {fwScan && fwScan.doormanDongles.length > 0 && (
                      <div className="space-y-2 rounded-xl bg-emerald-500/[0.08] p-3.5 ring-1 ring-inset ring-emerald-600/22 dark:bg-emerald-400/[0.08] dark:ring-emerald-400/22">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                            <CheckCircleIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            <span>
                              已检测到 {fwScan.doormanDongles.length} 个 Doorman 接收器就绪
                            </span>
                          </div>
                          <span className="text-[11px] text-emerald-800/85 dark:text-emerald-200/80">
                            若无需新增或升级，可直接点击右下角「下一步」
                          </span>
                        </div>

                        <div className="space-y-1.5">
                          {fwScan.doormanDongles.map((d) => (
                            <div
                              key={d.serial}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/90 px-3 py-2 ring-1 ring-inset ring-emerald-700/12 dark:bg-zinc-950/85 dark:ring-white/10"
                            >
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-semibold text-zinc-900 dark:text-white">
                                  {d.label}
                                </span>
                                <span className="font-mono text-zinc-500 dark:text-zinc-400">
                                  {d.serial}
                                </span>
                                <span className="font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                                  当前 {fmtFwHex(d.firmware)} / 内置{' '}
                                  {fmtFwHex(fwScan.packagedDongleVersion)}
                                </span>
                                <HBadge tone={d.needsUpdate ? 'amber' : 'emerald'}>
                                  {d.needsUpdate ? '可升级' : '最新'}
                                </HBadge>
                              </div>
                              <HButton
                                variant={d.needsUpdate ? 'primary' : 'secondary'}
                                size="xs"
                                disabled={jobBusy}
                                onClick={() =>
                                  void startJob('firmware.flash_dongle_existing', {
                                    serial: d.serial,
                                    updateRadios: true,
                                    steamvr,
                                  })
                                }
                              >
                                {d.needsUpdate ? '升级固件' : '重新刷写'}
                              </HButton>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* 4-Model Shared Sliding Pill Selector */}
                    <GuideBoardPillSelector
                      selectedBoardId={selectedBoardId}
                      onSelect={selectBoard}
                      settleTick={openSettleTick}
                    />

                    {/* Embedded Per-Model Illustrated PCB Bootloader Guide */}
                    <BoardBootloaderGuide board={selectedBoardInfo} transitionDir={boardDir} />

                    {/* Real Detected UF2 Drives & DFU Serial Ports */}
                    <div className="space-y-2 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                          检测到的待刷机设备（UF2 刷机盘 / Nordic DFU 串口）
                        </span>
                        <span className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                          目标型号：{selectedBoardInfo.display}
                        </span>
                      </div>

                      {!fwScan ? (
                        <div className="py-2 text-xs text-zinc-500 dark:text-zinc-400">
                          正在扫描本机 UF2 磁盘与 DFU 串口...
                        </div>
                      ) : fwScan.uf2Drives.length === 0 && fwScan.dfuPorts.length === 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-xs text-zinc-500 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-950/70 dark:text-zinc-400 dark:ring-white/8">
                          <span>
                            尚未检测到 UF2 刷机盘或 Nordic DFU 串口，请按上方图示触发刷机模式后点击扫描
                          </span>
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
                        <div className="space-y-1.5">
                          {fwScan.uf2Drives.map((u) => (
                            <div
                              key={u.mount}
                              className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                            >
                              <div className="min-w-0 font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                <span className="font-semibold">{u.name}</span> ({u.mount}) ·{' '}
                                {u.model || u.board}
                              </div>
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
                              className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                            >
                              <div className="font-mono text-xs text-zinc-800 dark:text-zinc-100">
                                {port}{' '}
                                <span className="text-zinc-500 dark:text-zinc-400">
                                  · Nordic Open DFU 串口
                                </span>
                              </div>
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

                    <GuideJobProgress jobStatus={jobStatus} />
                  </>
                )}

                {/* ==================== STEP 5: RADIO FLASH ==================== */}
                {step === 'radio' && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                          刷写 TK 追踪器 / 手柄 / Valve Index 无线电
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                          追踪器与手柄刷入 Doorman 无线电固件后即可与 Doorman 接收器高速跳频互联。
                        </p>
                      </div>

                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={scanningHw || jobBusy}
                        onClick={() => void scanHardware()}
                      >
                        <ArrowPathIcon
                          className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                            scanningHw ? 'animate-spin' : ''
                          }`}
                        />
                        {scanningHw ? '扫描中...' : '扫描硬件'}
                      </HButton>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <HSegmented<'tk' | 'index'>
                        value={radioSubTab}
                        items={[
                          { id: 'tk', label: 'TK 追踪器与手柄' },
                          { id: 'index', label: 'Valve Index 头显 (可选)' },
                        ]}
                        onChange={setRadioSubTab}
                      />
                    </div>

                    {hasRunning && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-500/[0.08] px-3.5 py-2.5 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-400/[0.07] dark:ring-amber-300/20">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-900 dark:text-amber-200">
                          <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                          检测到 Steam / SteamVR 仍在运行，可能占用 USB 设备接口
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

                    {radioSubTab === 'tk' ? (
                      <div className="space-y-3">
                        {/* 3-step USB connection strip */}
                        <div className="grid grid-cols-3 gap-2.5 rounded-xl bg-zinc-900/[0.03] p-3 text-[11.5px] text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.03] dark:text-zinc-300 dark:ring-white/10">
                          {[
                            '先完全关闭 SteamVR，避免独占 USB 接口',
                            '用带数据传输功能的 USB 线接上追踪器或手柄',
                            '点击右上角「扫描硬件」，勾选后一键刷入',
                          ].map((text, idx) => (
                            <div key={idx} className="flex items-start gap-2">
                              <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded bg-zinc-900/[0.08] font-mono text-[10px] font-semibold text-zinc-800 dark:bg-white/[0.1] dark:text-zinc-200">
                                {idx + 1}
                              </span>
                              <span className="leading-snug">{text}</span>
                            </div>
                          ))}
                        </div>

                        <div className="grid grid-cols-2 gap-3">
                          {/* Wired USB Devices */}
                          <div className="flex flex-col space-y-2.5 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                  USB 有线设备
                                </span>
                                <HBadge tone="zinc" className="font-mono">
                                  {fwScan?.wiredDevices.length ?? 0}
                                </HBadge>
                              </div>
                              <HButton
                                variant="primary"
                                size="xs"
                                disabled={jobBusy || !fwScan || fwScan.wiredDevices.length === 0}
                                onClick={() => {
                                  if (!fwScan) return;
                                  const serials = fwScan.wiredDevices
                                    .filter((w) => wiredSel[w.serial] ?? true)
                                    .map((w) => w.serial);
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
                                有线刷入选中
                              </HButton>
                            </div>

                            {!fwScan ? (
                              <div className="py-4 text-center text-xs text-zinc-500 dark:text-zinc-400">
                                正在扫描 USB 设备...
                              </div>
                            ) : fwScan.wiredDevices.length === 0 ? (
                              <div className="rounded-lg bg-white px-3 py-4 text-center text-xs text-zinc-500 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-zinc-950/60 dark:text-zinc-400 dark:ring-white/8">
                                未检测到 USB 连接的追踪器或手柄
                              </div>
                            ) : (
                              <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
                                {fwScan.wiredDevices.map((w) => {
                                  const on = wiredSel[w.serial] ?? true;
                                  return (
                                    <div
                                      key={w.serial}
                                      className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                                    >
                                      <div className="min-w-0">
                                        <div className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                                          {w.modelName}
                                        </div>
                                        <div className="truncate font-mono text-[10.5px] text-zinc-500 dark:text-zinc-400">
                                          {w.serial}
                                          {w.family ? ` · ${w.family}` : ''}
                                        </div>
                                      </div>
                                      <HSwitch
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

                          {/* Online Wireless Devices */}
                          <div className="flex flex-col space-y-2.5 rounded-xl bg-zinc-50 p-3.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                  在线无线设备
                                </span>
                                <HBadge tone="zinc" className="font-mono">
                                  {fwScan?.wirelessDevices.length ?? 0}
                                </HBadge>
                              </div>
                              <HButton
                                variant="primary"
                                size="xs"
                                disabled={jobBusy || !fwScan || fwScan.wirelessDevices.length === 0}
                                onClick={() => {
                                  if (!fwScan) return;
                                  const keys = fwScan.wirelessDevices
                                    .filter((w) => wirelessSel[w.key] ?? true)
                                    .map((w) => w.key);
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
                                无线刷入选中
                              </HButton>
                            </div>

                            {!fwScan ? (
                              <div className="py-4 text-center text-xs text-zinc-500 dark:text-zinc-400">
                                正在扫描在线无线设备...
                              </div>
                            ) : fwScan.wirelessDevices.length === 0 ? (
                              <div className="rounded-lg bg-white px-3 py-4 text-center text-xs text-zinc-500 ring-1 ring-inset ring-zinc-900/[0.06] dark:bg-zinc-950/60 dark:text-zinc-400 dark:ring-white/8">
                                未检测到在线无线追踪器或手柄
                              </div>
                            ) : (
                              <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
                                {fwScan.wirelessDevices.map((w) => {
                                  const on = wirelessSel[w.key] ?? true;
                                  return (
                                    <div
                                      key={w.key}
                                      className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10"
                                    >
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-1.5">
                                          <span className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                                            {w.modelName}
                                          </span>
                                          <HBadge tone={w.isDoormanRadio ? 'emerald' : 'zinc'}>
                                            {w.isDoormanRadio ? 'Doorman' : 'Watchman'}
                                          </HBadge>
                                        </div>
                                        <div className="truncate font-mono text-[10.5px] text-zinc-500 dark:text-zinc-400">
                                          {w.serial}
                                        </div>
                                      </div>
                                      <HSwitch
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
                    ) : (
                      /* Valve Index Headset Built-in Radio Tab */
                      <div className="space-y-3 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="flex items-start gap-2.5 rounded-xl bg-amber-500/[0.09] p-3 text-xs leading-relaxed text-amber-900 ring-1 ring-inset ring-amber-500/25 dark:bg-amber-400/[0.08] dark:text-amber-200 dark:ring-amber-300/22">
                          <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                          <div>
                            <div className="font-bold">
                              仅限 Valve Index 头显，严禁用于 Bigscreen Beyond 等其他头显
                            </div>
                            <p className="mt-0.5 text-[11.5px] opacity-90">
                              本操作仅刷写 Valve Index 两颗内置无线电中的<strong>其中 1 颗</strong>
                              （另一颗完整保留原厂 Watchman 固件，可继续连接原厂手柄）；操作前请保持头显通电并连接 USB，且已关闭 SteamVR。
                            </p>
                          </div>
                        </div>

                        {(() => {
                          const hasBoot = Boolean(fwScan && fwScan.indexBootloaders.length > 0);
                          const target = hasBoot
                            ? fwScan!.indexBootloaders[0].serial
                            : (fwScan?.pickedIndexRadio ?? '');
                          return (
                            <>
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white px-3.5 py-2.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-950/80 dark:ring-white/10">
                                <div className="text-xs text-zinc-600 dark:text-zinc-300">
                                  检测到的内置无线电目标：
                                  <span className="ml-1.5 font-mono font-semibold text-zinc-900 dark:text-white">
                                    {target || '未检测到 Valve Index 内置无线电'}
                                  </span>
                                </div>
                                {hasBoot ? (
                                  <HBadge tone="amber" dot>
                                    Bootloader 恢复模式 ({fwScan?.indexBootloaders[0].port})
                                  </HBadge>
                                ) : target ? (
                                  <HBadge tone="emerald" dot>
                                    已就绪
                                  </HBadge>
                                ) : (
                                  <HBadge tone="zinc">未连接</HBadge>
                                )}
                              </div>

                              <div className="rounded-lg bg-white px-3.5 py-2 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-950/70 dark:ring-white/8">
                                <HSwitchRow
                                  label="确认当前连接的是 Valve Index 头显（非 Bigscreen Beyond 等其他头显）"
                                  accent
                                  checked={idxConfirm}
                                  onChange={setIdxConfirm}
                                />
                              </div>

                              <HButton
                                variant="primary"
                                className="w-full"
                                disabled={jobBusy || !target || !idxConfirm}
                                onClick={() =>
                                  void startJob('firmware.flash_index_radio', {
                                    serial: target,
                                    restore: false,
                                    fromBootloader: hasBoot,
                                    steamvr,
                                  })
                                }
                              >
                                <BoltIcon className="size-4" />
                                刷入 Index Doorman 固件
                              </HButton>
                            </>
                          );
                        })()}
                      </div>
                    )}

                    <GuideJobProgress jobStatus={jobStatus} />

                    {/* Compact Collapsible HTC Vive 1.0 3-4 Base Station Note */}
                    <details className="group rounded-xl bg-zinc-900/[0.03] px-3.5 py-2.5 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.03] dark:ring-white/10">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-zinc-700 select-none dark:text-zinc-300">
                        <span>
                          拥有 3 ~ 4 台 HTC Vive 1.0 基站？可前往刷入 lhbs 多基站解锁固件（可选）
                        </span>
                        <ChevronDownIcon className="size-4 shrink-0 text-zinc-400 transition-transform duration-150 motion-reduce:transition-none group-open:rotate-180" />
                      </summary>
                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-900/[0.07] pt-2.5 text-[11.5px] text-zinc-600 dark:border-white/8 dark:text-zinc-400">
                        <p className="max-w-xl leading-relaxed">
                          原厂 HTC Vive 1.0 基站最多支持 2 台同房间协同；通过 Micro-USB 进入{' '}
                          <span className="font-mono">CRP DISABLD</span> 刷入开源{' '}
                          <span className="font-mono">lhbs</span> 固件后即可解锁 3~4 台联合定位（仅限平前面板 1.0 基站，严禁 2.0 曲面基站）。
                        </p>
                        <HButton
                          variant="secondary"
                          size="xs"
                          onClick={() => {
                            onNavigateTab('firmware', 'basestation');
                            onClose('dismissed');
                          }}
                        >
                          前往 1.0 基站刷机页
                        </HButton>
                      </div>
                    </details>
                  </>
                )}

                {/* ==================== STEP 6: PAIR & RF ==================== */}
                {step === 'pair' && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                          一键配对与 2.4GHz 自动抗干扰
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                          将已刷入 Doorman 无线电的追踪器 / 手柄配对到接收器，并执行 2.4GHz 扫频自动剔除拥堵信道。
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {dongles.length > 1 && targetDongle && (
                          <HSelect
                            value={targetDongle.serial}
                            options={dongles.map((d) => ({
                              value: d.serial,
                              label: `${d.boardName} · ${d.serial}`,
                              sublabel: `FW ${fmtFwHex(d.firmware)}`,
                            }))}
                            onChange={setPairDongleSerial}
                            className="w-60"
                          />
                        )}
                        <HButton
                          variant="secondary"
                          size="xs"
                          onClick={() => void refreshDongles()}
                        >
                          <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                          刷新接收器
                        </HButton>
                      </div>
                    </div>

                    {/* Target Doorman Dongle Summary */}
                    {targetDongle ? (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-zinc-900 dark:text-white">
                              {targetDongle.boardName}
                            </span>
                            <span className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
                              {targetDongle.serial}
                            </span>
                            <HBadge tone="zinc" className="font-mono">
                              FW {fmtFwHex(targetDongle.firmware)}
                            </HBadge>
                          </div>
                          <div className="mt-1 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            可用跳频信道：活跃 {activeChanCount} / Home {homeChanCount}（共 16 信道）
                            {targetDongle.scanPasses > 0
                              ? ` · 已扫频 ${targetDongle.scanPasses} 轮`
                              : ''}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <HBadge tone={targetDongle.joined > 0 ? 'emerald' : 'zinc'} dot>
                            已配对 {targetDongle.paired} / 在线 {targetDongle.joined}
                          </HBadge>
                          {targetDongle.pairing && (
                            <HBadge tone="amber" dot>
                              配对窗口开启中
                            </HBadge>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/[0.08] p-4 ring-1 ring-inset ring-amber-500/22 dark:bg-amber-400/[0.07] dark:ring-amber-300/20">
                        <div className="space-y-0.5 text-xs text-amber-900 dark:text-amber-200">
                          <div className="font-semibold">暂未检测到在线的 Doorman 接收器</div>
                          <p className="text-[11.5px] opacity-90">
                            请确认接收器已完成首刷并稳定插入 USB 接口后点击「刷新接收器」，或返回「接收器首刷」步骤完成刷机。
                          </p>
                        </div>
                        <HButton variant="secondary" size="xs" onClick={() => goToStep('dongle')}>
                          返回接收器首刷
                        </HButton>
                      </div>
                    )}

                    {/* Action 1 & Action 2 Grid */}
                    <div className="grid grid-cols-2 gap-3.5">
                      {/* Action 1: 30s Pairing + Cheat Sheet */}
                      <div className="flex flex-col justify-between space-y-3.5 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-zinc-900 dark:text-white">
                              1. 一键无线配对
                            </span>
                            <HBadge tone={targetDongle?.pairing ? 'amber' : 'zinc'}>
                              {targetDongle?.pairing ? '等待设备加入' : '30s 窗口'}
                            </HBadge>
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
                                  toast('已开启 30s 配对窗口，请触发设备进入配对模式');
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
                        </div>

                        {/* Pairing Button Cheat Sheet */}
                        <div className="space-y-2 rounded-lg bg-white p-3 text-[11.5px] ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-950/80 dark:ring-white/8">
                          <div className="font-semibold text-zinc-800 dark:text-zinc-200">
                            设备进入配对模式按键速查
                          </div>
                          <div className="space-y-1.5 text-zinc-600 dark:text-zinc-400">
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 shrink-0 rounded bg-zinc-900/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200">
                                Vive Tracker
                              </span>
                              <span>长按电源键至指示灯蓝灯快闪</span>
                            </div>
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 shrink-0 rounded bg-zinc-900/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200">
                                Index 手柄
                              </span>
                              <span>同时按住系统键 + B 键至蓝灯闪烁</span>
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Action 2: 2.4GHz RF Scan & Auto-Clean Mask */}
                      <div className="flex flex-col justify-between space-y-3.5 rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-zinc-900 dark:text-white">
                              2. 2.4GHz 自动抗干扰优选
                            </span>
                            <HBadge tone="sky" className="font-mono tabular-nums">
                              {targetDongle ? `${activeChanCount}/${homeChanCount} 信道` : '--'}
                            </HBadge>
                          </div>

                          <HButton
                            variant="soft"
                            className="w-full"
                            disabled={!targetDongle || rfBusy || Boolean(targetDongle?.diag.active)}
                            onClick={async () => {
                              if (!targetDongle) return;
                              setRfBusy(true);
                              setRfStageText('正在扫频 2.4GHz 频段 (4 轮)...');
                              try {
                                await callBridge('dongles.scan_rf', {
                                  serial: targetDongle.serial,
                                  passes: 4,
                                });
                                setRfStageText('正在应用低噪跳频信道掩码...');
                                await callBridge('dongles.auto_clean_mask', {
                                  serial: targetDongle.serial,
                                });
                                await refreshDongles();
                                toast('已完成 2.4GHz 扫频并优选干净信道');
                                pushLocalLog(
                                  'info',
                                  `接收器 ${targetDongle.serial} 已完成向导 4 轮扫频并自动优选信道`,
                                );
                              } catch (e) {
                                toast(String(e), true);
                              } finally {
                                setRfBusy(false);
                                setRfStageText('');
                              }
                            }}
                          >
                            <SparklesIcon className={`size-4 ${rfBusy ? 'animate-pulse' : ''}`} />
                            {rfBusy ? rfStageText || '正在优选信道...' : '一键扫频并自动优选信道'}
                          </HButton>
                        </div>

                        <div className="space-y-1.5 rounded-lg bg-white p-3 text-[11.5px] leading-relaxed text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-zinc-950/80 dark:text-zinc-400 dark:ring-white/8">
                          <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
                            <span className="text-zinc-500 dark:text-zinc-400">当前跳频掩码</span>
                            <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                              {targetDongle
                                ? `活跃 ${activeChanCount} / 允许 ${homeChanCount}（0x${targetDongle.homeMask
                                    .toString(16)
                                    .toUpperCase()
                                    .padStart(4, '0')}）`
                                : '待连接接收器'}
                            </span>
                          </div>
                          <p>
                            自动扫描周围路由器与蓝牙占用的高噪频点，关闭拥堵信道并保留低噪跳频集合，大幅减少追踪漂移。
                          </p>
                        </div>
                      </div>
                    </div>
                  </>
                )}

                {/* ==================== STEP 7: DONE ==================== */}
                {step === 'done' && (
                  <>
                    <div className="flex items-center gap-3.5 rounded-2xl bg-emerald-500/[0.08] p-4 ring-1 ring-inset ring-emerald-600/22 dark:bg-emerald-400/[0.08] dark:ring-emerald-400/22">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600/15 text-emerald-700 dark:bg-emerald-400/18 dark:text-emerald-300">
                        <CheckCircleIcon className="size-6" />
                      </div>
                      <div>
                        <h3 className="text-base font-bold text-zinc-900 dark:text-white">
                          配置完成，准备进入 XJBHouse Studio
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-300">
                          你可以随时通过右上角「向导」或「驱动固件」页的「新手向导」按钮重新打开本指南。
                        </p>
                      </div>
                    </div>

                    {/* 3-Card Summary */}
                    <div className="grid grid-cols-3 gap-3">
                      <div className="rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                          SteamVR 驱动状态
                        </div>
                        <div className="mt-2">
                          {st?.installed ? (
                            <HBadge tone="emerald" dot>
                              已注入 ({st.installedVersion || st.version})
                            </HBadge>
                          ) : (
                            <HBadge tone="amber" dot>
                              尚未注入
                            </HBadge>
                          )}
                        </div>
                        <p className="mt-2.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                          {st?.hasStockBackup
                            ? '原厂 .stock 备份已就绪'
                            : '稍后可在「驱动固件」页随时安装'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                          已选无线方案
                        </div>
                        <div className="mt-2">
                          <HBadge tone={wirelessMode === 'doorman' ? 'sky' : 'zinc'}>
                            {wirelessMode === 'doorman'
                              ? 'Doorman 2.4G 抗干扰方案'
                              : '原装接收器（免刷机）'}
                          </HBadge>
                        </div>
                        <p className="mt-2.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                          {wirelessMode === 'doorman'
                            ? '16 信道自适应跳频与频谱避让'
                            : '保留原厂 Watchman 接收器链路'}
                        </p>
                      </div>

                      <div className="rounded-xl bg-zinc-50 p-4 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-zinc-900/75 dark:ring-white/10">
                        <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                          已检测 Doorman 接收器
                        </div>
                        <div className="mt-2">
                          {dongles.length > 0 ? (
                            <HBadge tone="emerald" dot className="font-mono">
                              {dongles.length} 台 · 配对 {totalPaired} / 在线 {totalJoined}
                            </HBadge>
                          ) : (
                            <HBadge tone="zinc">
                              {wirelessMode === 'doorman' ? '暂未检测到' : '原装模式无需'}
                            </HBadge>
                          )}
                        </div>
                        <p className="mt-2.5 truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                          {dongles.length > 0
                            ? `${dongles[0].boardName} · ${dongles[0].serial}`
                            : '启动 SteamVR 后即可在工作台查看设备'}
                        </p>
                      </div>
                    </div>

                    {/* Quick Jump Buttons */}
                    <div className="space-y-2">
                      <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                        快速进入功能工作台
                      </div>
                      <div className="grid grid-cols-3 gap-3">
                        <button
                          type="button"
                          onClick={() => handleCompleteJump('room')}
                          className="flex cursor-pointer items-center gap-3 rounded-xl bg-zinc-50 p-3.5 text-left ring-1 ring-inset ring-zinc-900/[0.08] transition-colors hover:bg-zinc-100 hover:ring-zinc-900/18 dark:bg-zinc-900/75 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/20"
                        >
                          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-900/[0.06] text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-100">
                            <CubeTransparentIcon className="size-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-zinc-900 dark:text-white">
                              进入房间定位
                            </div>
                            <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                              3D 空间与基站求解状态
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleCompleteJump('rf')}
                          className="flex cursor-pointer items-center gap-3 rounded-xl bg-zinc-50 p-3.5 text-left ring-1 ring-inset ring-zinc-900/[0.08] transition-colors hover:bg-zinc-100 hover:ring-zinc-900/18 dark:bg-zinc-900/75 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/20"
                        >
                          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-900/[0.06] text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-100">
                            <SignalIcon className="size-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-zinc-900 dark:text-white">
                              进入射频频谱
                            </div>
                            <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                              2.4GHz 瀑布图与跳频掩码
                            </div>
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleCompleteJump('devices')}
                          className="flex cursor-pointer items-center gap-3 rounded-xl bg-zinc-50 p-3.5 text-left ring-1 ring-inset ring-zinc-900/[0.08] transition-colors hover:bg-zinc-100 hover:ring-zinc-900/18 dark:bg-zinc-900/75 dark:ring-white/10 dark:hover:bg-zinc-900 dark:hover:ring-white/20"
                        >
                          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-zinc-900/[0.06] text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-100">
                            <CpuChipIcon className="size-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-zinc-900 dark:text-white">
                              进入设备中继
                            </div>
                            <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                              槽位配对与无线中继拓扑
                            </div>
                          </div>
                        </button>
                      </div>
                    </div>

                    <div className="pt-1">
                      <HButton
                        variant="primary"
                        className="w-full py-2.5"
                        onClick={() => onClose('completed')}
                      >
                        <CheckIcon className="size-4" />
                        完成并开始使用
                      </HButton>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Sticky Footer */}
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-zinc-900/[0.08] bg-zinc-50 px-6 py-3.5 dark:border-white/10 dark:bg-zinc-900/80">
              <HButton variant="ghost" size="sm" onClick={handleRequestDismiss}>
                跳过，不再自动弹出
              </HButton>

              <div className="flex items-center gap-2">
                <HButton
                  variant="secondary"
                  size="sm"
                  disabled={currentStepIdx === 0}
                  onClick={goPrev}
                >
                  <ChevronLeftIcon className="size-3.5" />
                  上一步
                </HButton>

                {step === 'done' ? (
                  <HButton variant="primary" size="sm" onClick={() => onClose('completed')}>
                    <CheckIcon className="size-3.5" />
                    完成引导
                  </HButton>
                ) : (
                  <HButton variant="primary" size="sm" onClick={goNext}>
                    下一步
                    <ChevronRightIcon className="size-3.5" />
                  </HButton>
                )}
              </div>
            </div>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
