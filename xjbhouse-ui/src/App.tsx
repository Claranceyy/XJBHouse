import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AdjustmentsHorizontalIcon,
  ArrowDownTrayIcon,
  BookOpenIcon,
  CommandLineIcon,
  ComputerDesktopIcon,
  CpuChipIcon,
  CubeTransparentIcon,
  ExclamationTriangleIcon,
  MoonIcon,
  SignalIcon,
  SunIcon,
  ViewfinderCircleIcon,
  WrenchScrewdriverIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  checkAppUpdate,
  closeMainWindow,
  getAppInfo,
  getTelemetrySnapshot,
  isMainWindowMaximized,
  minimizeMainWindow,
  notifyUser,
  onEvent,
  onMainWindowMaximizedChange,
  setHudWindowMode,
  setWindowAlwaysOnTop,
  setWindowTheme,
  showVrKeyboard,
  startMainWindowDrag,
  startMainWindowResize,
  toggleMaximizeMainWindow,
  type VrInputEvent,
  type WindowHudMode,
  type WindowResizeDirection,
} from './backend';
import { MiniTarkovWindow } from './components/MiniTarkovWindow';
import {
  HMD_THEME_SPECS,
  applyHmdThemeVariables,
  loadRememberedHmdArtId,
  resolveHmdProductArt,
  saveRememberedHmdArtId,
  type HmdArtId,
} from './components/HmdProductArt';
import {
  PixelAuroraBackdrop,
  PixelClickSparks,
  PointerRevealTracker,
} from './components/PointerEffects';
import { SetupGuideModal, type GuideStepId } from './components/SetupGuideModal';
import { HBadge, HButton, PixelBrandMark } from './components/ui';
import {
  EASE_MORPH,
  EASE_SHIFT,
  MOTION_DURATIONS,
  REDUCED_FADE_MS,
  animateSlidingPill,
  captureFlipRects,
  getMotionDuration,
  playFlipTranslations,
  prefersReducedMotion,
  snapSlidingPill,
} from './lib/motion';
import { RfAndTopologyRenderer } from './render_rf';
import {
  formatVersionTag,
  isInstalledDriverOutdated,
  type AppInfo,
  type BridgeDongle,
  type InstallerStatus,
  type OtaCheckResult,
  type TelemetryLog,
  type TelemetryState,
} from './types';
import { BasesView } from './views/BasesView';
import { DevicesView } from './views/DevicesView';
import { FirmwareView, type FwSubTab } from './views/FirmwareView';
import { HmdCalibView } from './views/HmdCalibView';
import { LogsView } from './views/LogsView';
import { RfView } from './views/RfView';
import { RoomView } from './views/RoomView';
import { VrOverlayView } from './views/VrOverlayView';

type TabId = 'room' | 'calib' | 'rf' | 'devices' | 'bases' | 'firmware' | 'logs';
type ThemeMode = 'system' | 'light' | 'dark';

interface ToastItem {
  id: number;
  msg: string;
  err: boolean;
  leaving?: boolean;
}

const MAX_ACTIVE_TOASTS = 4;
const MAX_RENDERED_TOASTS = 5;
const ONBOARDING_KEY = 'xjb-onboarding-v1';
const GUIDE_STEP_SET = new Set<GuideStepId>([
  'hello',
  'welcome',
  'driver',
  'mode',
  'dongle',
  'radio',
  'pair',
  'done',
]);

const NAV_ITEMS: Array<{
  id: TabId;
  label: string;
  icon: React.ComponentType<React.ComponentProps<'svg'>>;
  beta?: boolean;
}> = [
  { id: 'room', label: '房间定位', icon: CubeTransparentIcon },
  { id: 'calib', label: '头显', icon: AdjustmentsHorizontalIcon, beta: true },
  { id: 'devices', label: '设备', icon: CpuChipIcon },
  { id: 'rf', label: '信道', icon: SignalIcon },
  { id: 'bases', label: '基站', icon: ViewfinderCircleIcon },
  { id: 'firmware', label: '驱动', icon: WrenchScrewdriverIcon },
  { id: 'logs', label: '日志', icon: CommandLineIcon },
];

const THEME_OPTIONS: ReadonlyArray<{
  id: ThemeMode;
  title: string;
  icon: React.ComponentType<React.ComponentProps<'svg'>>;
}> = [
  { id: 'system', title: '跟随系统', icon: ComputerDesktopIcon },
  { id: 'light', title: '浅色陶瓷', icon: SunIcon },
  { id: 'dark', title: '暗夜模式', icon: MoonIcon },
];

function getToastExitDurationMs(): number {
  if (prefersReducedMotion()) return REDUCED_FADE_MS;
  const shiftMs = getMotionDuration(
    MOTION_DURATIONS.toastShift.desktop,
    MOTION_DURATIONS.toastShift.keyboard,
  );
  // First ~30% of toast choreography budget (25%-35% window)
  return Math.round(shiftMs * 0.34);
}

const STEAMVR_PROCS = new Set([
  'vrserver.exe',
  'vrmonitor.exe',
  'vrcompositor.exe',
  'vrdashboard.exe',
  'vrstartup.exe',
  'vrserver',
  'vrmonitor',
  'vrcompositor',
  'monado-service.exe',
  'monado-service',
  'wivrn-server',
]);

function hasDiscreteTelemetryChange(prev: TelemetryState | null, next: TelemetryState): boolean {
  if (!prev) return true;
  if (prev.room.settled !== next.room.settled || prev.room.id !== next.room.id) return true;
  if (prev.devices.length !== next.devices.length || prev.bases.length !== next.bases.length) {
    return true;
  }
  if ((prev.externalDevices?.length ?? 0) !== (next.externalDevices?.length ?? 0)) return true;
  if (
    Boolean(prev.hmd?.connected) !== Boolean(next.hmd?.connected) ||
    prev.hmd?.activity !== next.hmd?.activity ||
    prev.hmd?.model !== next.hmd?.model ||
    prev.hmd?.manufacturer !== next.hmd?.manufacturer ||
    prev.hmd?.trackingSystem !== next.hmd?.trackingSystem
  ) {
    return true;
  }
  const ps = prev.spaceCalib;
  const ns = next.spaceCalib;
  if (
    ps?.state !== ns?.state ||
    ps?.continuous !== ns?.continuous ||
    ps?.enabled !== ns?.enabled ||
    ps?.hideHeadTracker !== ns?.hideHeadTracker ||
    ps?.lastError !== ns?.lastError
  ) {
    return true;
  }
  return false;
}

export function App() {
  const isUrlOverlayMode = useMemo(
    () =>
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('overlay') === '1',
    [],
  );
  const [activeTab, setActiveTab] = useState<TabId>(() => {
    if (typeof window !== 'undefined') {
      const urlTab = new URLSearchParams(window.location.search).get('tab');
      if (
        urlTab === 'room' ||
        urlTab === 'calib' ||
        urlTab === 'rf' ||
        urlTab === 'devices' ||
        urlTab === 'bases' ||
        urlTab === 'firmware' ||
        urlTab === 'logs'
      ) {
        return urlTab;
      }
    }
    return 'room';
  });
  const activeTabRef = useRef<TabId>(activeTab);
  activeTabRef.current = activeTab;
  const [tabAnnouncement, setTabAnnouncement] = useState('');

  const cliThemeOverrideRef = useRef(false);
  const cliThemeSnapPendingRef = useRef(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    try {
      if (typeof window !== 'undefined') {
        const urlTheme = new URLSearchParams(window.location.search).get('theme')?.toLowerCase();
        if (urlTheme === 'night' || urlTheme === 'neon') {
          cliThemeOverrideRef.current = true;
          return 'dark';
        }
        if (urlTheme === 'light' || urlTheme === 'dark' || urlTheme === 'system') {
          cliThemeOverrideRef.current = true;
          return urlTheme;
        }
      }
      const saved = localStorage.getItem('xjb-theme');
      if (saved === 'neon' || saved === 'night') return 'dark';
      if (saved === 'light' || saved === 'dark' || saved === 'system') {
        return saved;
      }
    } catch {
      // ignore
    }
    return 'system';
  });
  const themeModeRef = useRef<ThemeMode>(themeMode);
  themeModeRef.current = themeMode;
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true,
  );
  const isDark = themeMode === 'dark' || (themeMode === 'system' && systemDark);
  const [rememberedHmdArtId, setRememberedHmdArtId] = useState<HmdArtId>(() =>
    loadRememberedHmdArtId(),
  );

  // Item #1: Main 6-tab sliding pill & same-side view entrance refs
  const navListRef = useRef<HTMLDivElement | null>(null);
  const navPillRef = useRef<HTMLDivElement | null>(null);
  const navTabRefs = useRef<Partial<Record<TabId, HTMLButtonElement | null>>>({});
  const navPillAnimRef = useRef<Animation | null>(null);
  const navPillVisibleRef = useRef(false);
  const navPillInitializedRef = useRef(false);
  const viewStageRef = useRef<HTMLDivElement | null>(null);
  const viewStageAnimRef = useRef<Animation | null>(null);
  const prevRenderedTabRef = useRef<TabId>('room');
  const viewMountedRef = useRef(false);

  // Item #7: Top-right 3-state theme switcher sliding pill refs
  const themeGroupRef = useRef<HTMLDivElement | null>(null);
  const themePillRef = useRef<HTMLDivElement | null>(null);
  const themeBtnRefs = useRef<Partial<Record<ThemeMode, HTMLButtonElement | null>>>({});
  const themePillAnimRef = useRef<Animation | null>(null);
  const themePillVisibleRef = useRef(false);
  const themePillInitializedRef = useRef(false);

  // Item #8: Toast stack enter/exit & FLIP reflow refs
  const toastContainerRef = useRef<HTMLDivElement | null>(null);
  const toastsRef = useRef<ToastItem[]>([]);
  const toastFlipRectsRef = useRef<Map<string, DOMRect> | null>(null);
  const toastKnownIdsRef = useRef<Set<number>>(new Set());
  const toastLeavingAnimatedRef = useRef<Set<number>>(new Set());
  const toastAutoTimersRef = useRef<Map<number, number>>(new Map());
  const toastRemoveTimersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    if (!cliThemeOverrideRef.current) {
      try {
        localStorage.setItem('xjb-theme', themeMode);
      } catch {
        // ignore
      }
    }
    void setWindowTheme(themeMode);
  }, [isDark, themeMode]);

  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const isOverlayMode = isUrlOverlayMode || Boolean(appInfo?.launch?.overlay_mode);
  const isOverlayModeRef = useRef(isOverlayMode);
  isOverlayModeRef.current = isOverlayMode;
  const [otaInfo, setOtaInfo] = useState<OtaCheckResult | null>(null);
  const otaInfoRef = useRef<OtaCheckResult | null>(null);
  otaInfoRef.current = otaInfo;
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const notifiedOtaVerRef = useRef('');
  const lastOtaCheckAtRef = useRef(0);
  const [telemetryConnected, setTelemetryConnected] = useState(false);
  const prevTelemetryConnectedRef = useRef(false);
  const [steamvrRunning, setSteamvrRunning] = useState(false);
  const [liveState, setLiveState] = useState<TelemetryState | null>(null);
  const latestLiveStateRef = useRef<TelemetryState | null>(null);
  const lastCommittedStateRef = useRef<TelemetryState | null>(null);
  const lastStateCommitAtRef = useRef<number>(0);
  const stateThrottleTimerRef = useRef<number | null>(null);
  const telemetryListenersRef = useRef<Set<() => void>>(new Set());
  const subscribeTelemetry = useCallback((cb: () => void) => {
    telemetryListenersRef.current.add(cb);
    return () => {
      telemetryListenersRef.current.delete(cb);
    };
  }, []);

  const liveHmdArt = useMemo(() => {
    if (!telemetryConnected || !liveState?.hmd?.connected) return null;
    return resolveHmdProductArt(liveState.hmd);
  }, [
    telemetryConnected,
    liveState?.hmd?.connected,
    liveState?.hmd?.model,
    liveState?.hmd?.manufacturer,
    liveState?.hmd?.trackingSystem,
    liveState?.hmd?.serial,
  ]);

  useEffect(() => {
    if (liveHmdArt && liveHmdArt.id !== 'unknown' && liveHmdArt.id !== rememberedHmdArtId) {
      saveRememberedHmdArtId(liveHmdArt.id);
      setRememberedHmdArtId(liveHmdArt.id);
    }
  }, [liveHmdArt, rememberedHmdArtId]);

  const effectiveHmdArtId: HmdArtId = liveHmdArt ? liveHmdArt.id : rememberedHmdArtId;
  const activeHmdTheme = HMD_THEME_SPECS[effectiveHmdArtId] ?? HMD_THEME_SPECS.unknown;

  useLayoutEffect(() => {
    applyHmdThemeVariables(effectiveHmdArtId, isDark);
  }, [effectiveHmdArtId, isDark]);

  const [liveLogs, setLiveLogs] = useState<TelemetryLog[]>([]);
  const pendingLogsRef = useRef<TelemetryLog[]>([]);
  const logFlushTimerRef = useRef<number | null>(null);

  const [dongles, setDongles] = useState<BridgeDongle[]>([]);
  const [selectedDongleSerial, setSelectedDongleSerial] = useState('');
  const fastRfPollRef = useRef(false);
  fastRfPollRef.current = activeTab === 'rf' && dongles.some((d) => d.diag.active);

  const [installerStatus, setInstallerStatus] = useState<InstallerStatus | null>(null);
  const prevReplacedRef = useRef(false);
  const prevOutdatedRef = useRef(false);
  const postOtaHandledRef = useRef(false);
  const [replacedBannerDismissed, setReplacedBannerDismissed] = useState(false);
  const [outdatedBannerDismissed, setOutdatedBannerDismissed] = useState(false);
  const [repairingDriver, setRepairingDriver] = useState(false);
  const [fwInitialSubTab, setFwInitialSubTab] = useState<FwSubTab | undefined>(undefined);
  const [fwInitialBoardId, setFwInitialBoardId] = useState<number | undefined>(undefined);

  const [vrOverlayVisible, setVrOverlayVisible] = useState(false);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [hudWindowMode, setHudWindowModeState] = useState<WindowHudMode>(() => {
    if (typeof window === 'undefined') return 'normal';
    const q = (new URLSearchParams(window.location.search).get('mini') || '').toLowerCase();
    if (q === '2' || q === 'silhouette') return 'silhouette';
    if (q === '1' || q === 'true' || q === 'mini') return 'mini';
    return 'normal';
  });
  const hudWindowModeRef = useRef<WindowHudMode>(hudWindowMode);
  hudWindowModeRef.current = hudWindowMode;
  const [miniAlwaysOnTop, setMiniAlwaysOnTop] = useState(false);
  const lastHeaderClickRef = useRef({ time: 0, x: 0, y: 0 });

  const [guideOpen, setGuideOpen] = useState(false);
  const guideOpenRef = useRef(false);
  guideOpenRef.current = guideOpen;
  const [guideTriggerEl, setGuideTriggerEl] = useState<HTMLElement | null>(null);
  const [guideInitialStep, setGuideInitialStep] = useState<GuideStepId | undefined>(undefined);

  // Per-call in-flight guards to prevent overlapping blocking bridge polls on the Tokio pool
  const donglePollInFlightRef = useRef<Promise<void> | null>(null);
  const installerPollInFlightRef = useRef<Promise<InstallerStatus | null> | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(1);

  const rfRenderer = useMemo(() => new RfAndTopologyRenderer(), []);

  const vrCursorRef = useRef<HTMLDivElement | null>(null);
  const vrPosRef = useRef({ x: 0, y: 0 });
  const activeVrInputRef = useRef<HTMLInputElement | null>(null);

  const clearToastTimer = (map: Map<number, number>, id: number) => {
    const timer = map.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      map.delete(id);
    }
  };

  const finalizeRemoveToast = useCallback((id: number) => {
    clearToastTimer(toastAutoTimersRef.current, id);
    clearToastTimer(toastRemoveTimersRef.current, id);

    const cur = toastsRef.current;
    if (!cur.some((t) => t.id === id)) return;

    // Capture surviving active toast rects immediately before removal for vertical FLIP reflow
    if (!toastFlipRectsRef.current) {
      toastFlipRectsRef.current = captureFlipRects(toastContainerRef.current);
    }
    toastKnownIdsRef.current.delete(id);
    toastLeavingAnimatedRef.current.delete(id);

    const next = cur.filter((t) => t.id !== id);
    toastsRef.current = next;
    setToasts(next);
  }, []);

  const dismissToast = useCallback(
    (id: number) => {
      clearToastTimer(toastAutoTimersRef.current, id);
      const cur = toastsRef.current;
      const target = cur.find((t) => t.id === id);
      if (!target || target.leaving) return;

      const exitMs = getToastExitDurationMs();
      const next = cur.map((t) => (t.id === id ? { ...t, leaving: true } : t));
      toastsRef.current = next;
      setToasts(next);

      clearToastTimer(toastRemoveTimersRef.current, id);
      const rmTimer = window.setTimeout(() => {
        finalizeRemoveToast(id);
      }, exitMs);
      toastRemoveTimersRef.current.set(id, rmTimer);
    },
    [finalizeRemoveToast],
  );

  const toast = useCallback(
    (msg: string, err = false) => {
      const id = toastSeq.current++;

      // Capture surviving active toast rects before insert / overflow eviction
      if (!toastFlipRectsRef.current) {
        toastFlipRectsRef.current = captureFlipRects(toastContainerRef.current);
      }

      const exitMs = getToastExitDurationMs();
      let next: ToastItem[] = [...toastsRef.current, { id, msg, err }];

      // Cap active (non-leaving) toasts at MAX_ACTIVE_TOASTS by gracefully fading oldest excess
      let activeCount = next.reduce((acc, item) => acc + (item.leaving ? 0 : 1), 0);
      if (activeCount > MAX_ACTIVE_TOASTS) {
        next = next.map((item) => {
          if (activeCount > MAX_ACTIVE_TOASTS && !item.leaving && item.id !== id) {
            activeCount -= 1;
            clearToastTimer(toastAutoTimersRef.current, item.id);
            if (!toastRemoveTimersRef.current.has(item.id)) {
              const rmTimer = window.setTimeout(() => {
                finalizeRemoveToast(item.id);
              }, exitMs);
              toastRemoveTimersRef.current.set(item.id, rmTimer);
            }
            return { ...item, leaving: true };
          }
          return item;
        });
      }

      // Under rapid bursts (>4 cap), drop oldest already-leaving toasts at top so stack never jumps
      while (next.length > MAX_RENDERED_TOASTS) {
        const dropIdx = next.findIndex((item) => item.leaving);
        const idx = dropIdx >= 0 ? dropIdx : 0;
        const [dropped] = next.splice(idx, 1);
        if (dropped) {
          clearToastTimer(toastAutoTimersRef.current, dropped.id);
          clearToastTimer(toastRemoveTimersRef.current, dropped.id);
          toastKnownIdsRef.current.delete(dropped.id);
          toastLeavingAnimatedRef.current.delete(dropped.id);
        }
      }

      toastsRef.current = next;
      setToasts(next);

      const autoTimer = window.setTimeout(() => {
        dismissToast(id);
      }, 4000);
      toastAutoTimersRef.current.set(id, autoTimer);
    },
    [dismissToast, finalizeRemoveToast],
  );

  const pushLocalLog = useCallback((level: string, text: string) => {
    setLiveLogs((prev) => [
      ...prev.slice(-599),
      { type: 'log', t: Date.now() / 1000, level, serial: 'XJBHouse', text },
    ]);
  }, []);

  const refreshDongles = useCallback(async (): Promise<void> => {
    if (donglePollInFlightRef.current) {
      return donglePollInFlightRef.current;
    }
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const res = await callBridge<{ dongles: BridgeDongle[] }>('dongles.snapshot', {
          ensureActive: true,
        });
        const list = res.dongles ?? [];
        setDongles(list);
        setSelectedDongleSerial((prev) =>
          list.length > 0 && !list.some((d) => d.serial === prev) ? list[0].serial : prev,
        );
      } catch {
        // ignore
      } finally {
        if (donglePollInFlightRef.current === task) {
          donglePollInFlightRef.current = null;
        }
      }
    })();
    donglePollInFlightRef.current = task;
    return task;
  }, []);

  const refreshInstallerStatus = useCallback(
    async (customPath?: string): Promise<InstallerStatus | null> => {
      if (!customPath && installerPollInFlightRef.current) {
        return installerPollInFlightRef.current;
      }
      let task: Promise<InstallerStatus | null> | null = null;
      task = (async (): Promise<InstallerStatus | null> => {
        try {
          const st = await callBridge<InstallerStatus>(
            'installer.status',
            customPath ? { steamvr: customPath } : {},
          );
          setInstallerStatus(st);
          const vrActive = (st.runningRuntimes ?? []).some((p) =>
            STEAMVR_PROCS.has(p.toLowerCase()),
          );
          setSteamvrRunning(vrActive);
          return st;
        } catch {
          return null;
        } finally {
          if (installerPollInFlightRef.current === task) {
            installerPollInFlightRef.current = null;
          }
        }
      })();
      if (!customPath) {
        installerPollInFlightRef.current = task;
      }
      return task;
    },
    [],
  );

  const refreshInstallerStatusVoid = useCallback(
    async (customPath?: string) => {
      await refreshInstallerStatus(customPath);
    },
    [refreshInstallerStatus],
  );

  const openGuide = useCallback((triggerEl?: HTMLElement | null, step?: GuideStepId) => {
    setGuideTriggerEl(triggerEl ?? null);
    setGuideInitialStep(step);
    guideOpenRef.current = true;
    setGuideOpen(true);
  }, []);

  const handleCloseGuide = useCallback(
    (reason: 'completed' | 'dismissed') => {
      try {
        localStorage.setItem(ONBOARDING_KEY, reason);
      } catch {
        // ignore
      }
      guideOpenRef.current = false;
      setGuideOpen(false);
      void refreshInstallerStatus();
      if (activeTabRef.current === 'rf' || activeTabRef.current === 'devices') {
        void refreshDongles();
      } else {
        callBridge('dongles.set_active', { active: false }).catch(() => {});
      }
    },
    [refreshInstallerStatus, refreshDongles],
  );

  const switchTab = useCallback(
    async (next: TabId) => {
      const prev = activeTabRef.current;
      setActiveTab(next);
      activeTabRef.current = next;
      if (next !== prev) {
        const nextItem = NAV_ITEMS.find((item) => item.id === next);
        if (nextItem) {
          setTabAnnouncement(`已切换至${nextItem.label}`);
        }
      }

      const needsUsb = next === 'rf' || next === 'devices';
      const hadUsb = prev === 'rf' || prev === 'devices';
      if (hadUsb && !needsUsb) {
        callBridge('dongles.set_active', { active: false }).catch(() => {});
      }

      if (needsUsb) {
        await refreshDongles();
        window.setTimeout(() => {
          if (
            !guideOpenRef.current &&
            (activeTabRef.current === 'rf' || activeTabRef.current === 'devices')
          ) {
            void refreshDongles();
          }
        }, 280);
        window.setTimeout(() => {
          if (
            !guideOpenRef.current &&
            (activeTabRef.current === 'rf' || activeTabRef.current === 'devices')
          ) {
            void refreshDongles();
          }
        }, 650);
      } else if (next === 'firmware') {
        await refreshInstallerStatus();
      }
    },
    [refreshDongles, refreshInstallerStatus],
  );

  const handleGuideNavigateTab = useCallback(
    (tab: TabId, fwSubTab?: FwSubTab) => {
      if (fwSubTab) setFwInitialSubTab(fwSubTab);
      void switchTab(tab);
    },
    [switchTab],
  );

  useEffect(() => {
    const unsubs: Array<() => void> = [];

    void (async () => {
      const info = await getAppInfo();
      postOtaHandledRef.current = Boolean(info.launch.post_ota);
      setAppInfo(info);
      setVrOverlayVisible(info.vr_overlay_visible);

      const cliThemeRaw = info.launch.initial_theme?.toLowerCase();
      const cliTheme = cliThemeRaw === 'night' || cliThemeRaw === 'neon' ? 'dark' : cliThemeRaw;
      if (cliTheme === 'light' || cliTheme === 'dark' || cliTheme === 'system') {
        cliThemeOverrideRef.current = true;
        if (cliTheme !== themeModeRef.current) {
          cliThemeSnapPendingRef.current = true;
        }
        setThemeMode(cliTheme);
      }

      const snap = await getTelemetrySnapshot();
      prevTelemetryConnectedRef.current = snap.connected;
      setTelemetryConnected(snap.connected);
      latestLiveStateRef.current = snap.state;
      lastCommittedStateRef.current = snap.state;
      lastStateCommitAtRef.current = performance.now();
      setLiveState(snap.state);
      setLiveLogs(snap.logs ?? []);
      telemetryListenersRef.current.forEach((cb) => cb());

      unsubs.push(
        await onEvent<{ connected: boolean }>('xjb://telemetry-status', (p) => {
          const wasConnected = prevTelemetryConnectedRef.current;
          prevTelemetryConnectedRef.current = p.connected;
          setTelemetryConnected(p.connected);
          if (!p.connected) {
            if (stateThrottleTimerRef.current !== null) {
              window.clearTimeout(stateThrottleTimerRef.current);
              stateThrottleTimerRef.current = null;
            }
            latestLiveStateRef.current = null;
            lastCommittedStateRef.current = null;
            setLiveState(null);
            telemetryListenersRef.current.forEach((cb) => cb());
            void refreshInstallerStatus();
          } else if (!wasConnected) {
            setSteamvrRunning(true);
            void refreshInstallerStatus();
            const now = Date.now();
            if (
              !isOverlayModeRef.current &&
              !otaInfoRef.current?.hasUpdate &&
              (lastOtaCheckAtRef.current === 0 || now - lastOtaCheckAtRef.current > 600_000)
            ) {
              lastOtaCheckAtRef.current = now;
              void checkAppUpdate('auto')
                .then((res) => {
                  if (res && !res.error) {
                    otaInfoRef.current = res;
                    setOtaInfo(res);
                  }
                })
                .catch(() => {});
            }
          }
        }),
      );

      unsubs.push(
        await onEvent<OtaCheckResult>('xjb://ota-update', (res) => {
          if (res && !res.error) {
            lastOtaCheckAtRef.current = Date.now();
            otaInfoRef.current = res;
            setOtaInfo(res);
          }
        }),
      );

      unsubs.push(
        await onEvent<{ tab?: string }>('xjb://open-tab', (p) => {
          const nextTab = p?.tab as TabId | undefined;
          if (nextTab && NAV_ITEMS.some((item) => item.id === nextTab)) {
            void switchTab(nextTab);
          }
        }),
      );

      unsubs.push(
        await onEvent<unknown>('xjb://driver-replaced', () => {
          void refreshInstallerStatus();
        }),
      );

      unsubs.push(
        await onEvent<TelemetryState>('xjb://telemetry-state', (st) => {
          latestLiveStateRef.current = st;
          if (!prevTelemetryConnectedRef.current) {
            prevTelemetryConnectedRef.current = true;
            setTelemetryConnected(true);
            setSteamvrRunning(true);
          }

          // Feed 20Hz direct canvas subscribers (RoomView 3D) with zero React tree re-render
          telemetryListenersRef.current.forEach((cb) => cb());

          if (document.hidden) return;

          const now = performance.now();
          const immediate = hasDiscreteTelemetryChange(lastCommittedStateRef.current, st);
          const elapsed = now - lastStateCommitAtRef.current;

          if (immediate || elapsed >= 200) {
            if (stateThrottleTimerRef.current !== null) {
              window.clearTimeout(stateThrottleTimerRef.current);
              stateThrottleTimerRef.current = null;
            }
            lastStateCommitAtRef.current = now;
            lastCommittedStateRef.current = st;
            setLiveState(st);
          } else if (stateThrottleTimerRef.current === null) {
            stateThrottleTimerRef.current = window.setTimeout(() => {
              stateThrottleTimerRef.current = null;
              if (document.hidden) return;
              const latest = latestLiveStateRef.current;
              if (latest && latest !== lastCommittedStateRef.current) {
                lastStateCommitAtRef.current = performance.now();
                lastCommittedStateRef.current = latest;
                setLiveState(latest);
              }
            }, 200 - elapsed);
          }
        }),
      );

      unsubs.push(
        await onEvent<TelemetryLog>('xjb://telemetry-log', (lg) => {
          const buf = pendingLogsRef.current;
          buf.push(lg);
          if (buf.length > 600) {
            buf.splice(0, buf.length - 600);
          }
          if (document.hidden) return;
          if (logFlushTimerRef.current === null) {
            logFlushTimerRef.current = window.setTimeout(() => {
              logFlushTimerRef.current = null;
              if (pendingLogsRef.current.length === 0) return;
              const batch = pendingLogsRef.current.splice(0);
              setLiveLogs((prev) => {
                const combined = [...prev, ...batch];
                return combined.length > 600 ? combined.slice(-600) : combined;
              });
            }, 250);
          }
        }),
      );

      unsubs.push(
        await onEvent<{ ok?: boolean; error?: string }>('xjb://telemetry-reply', (rep) => {
          if (isOverlayModeRef.current) return;
          if (rep && rep.ok === false && rep.error) {
            toast(`驱动拒绝指令: ${rep.error}`, true);
          }
        }),
      );

      unsubs.push(
        await onEvent<{ visible: boolean }>('xjb://vr-visibility', (v) => {
          setVrOverlayVisible(v.visible);
        }),
      );

      unsubs.push(
        await onEvent<VrInputEvent | VrInputEvent[]>('xjb://vr-input', (payload) => {
          if (isOverlayModeRef.current) return;
          const cursor = vrCursorRef.current;
          if (!cursor || !payload) return;
          const batch = Array.isArray(payload) ? payload : [payload];
          const sx = window.innerWidth / 1280;
          const sy = window.innerHeight / 800;

          for (const ev of batch) {
            if (!ev || typeof ev.kind !== 'string') continue;
            if (typeof ev.x === 'number' && typeof ev.y === 'number') {
              vrPosRef.current = { x: ev.x * sx, y: ev.y * sy };
            }
            const { x, y } = vrPosRef.current;

            if (ev.kind === 'leave') {
              cursor.classList.add('hidden');
              continue;
            }

            if (ev.kind === 'key_done' && activeVrInputRef.current && typeof ev.text === 'string') {
              const inp = activeVrInputRef.current;
              const nativeSetter = Object.getOwnPropertyDescriptor(
                window.HTMLInputElement.prototype,
                'value',
              )?.set;
              nativeSetter?.call(inp, ev.text);
              inp.dispatchEvent(new Event('input', { bubbles: true }));
              inp.dispatchEvent(new Event('change', { bubbles: true }));
              activeVrInputRef.current = null;
              continue;
            }

            cursor.classList.remove('hidden');
            cursor.style.left = `${x}px`;
            cursor.style.top = `${y}px`;

            const target = document.elementFromPoint(x, y) as HTMLElement | null;
            if (!target) continue;

            if (ev.kind === 'move') {
              target.dispatchEvent(
                new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y }),
              );
            } else if (ev.kind === 'down') {
              cursor.style.transform = 'scale(0.82)';
              target.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y }),
              );
            } else if (ev.kind === 'up') {
              cursor.style.transform = 'scale(1)';
              target.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, clientX: x, clientY: y }),
              );
              if (
                target instanceof HTMLInputElement &&
                (target.type === 'text' || target.type === 'number')
              ) {
                activeVrInputRef.current = target;
                void showVrKeyboard(target.placeholder || '输入内容', target.value, 1);
              } else {
                target.click();
              }
            } else if (ev.kind === 'scroll') {
              target.dispatchEvent(
                new WheelEvent('wheel', {
                  bubbles: true,
                  deltaX: (ev.dx ?? 0) * -120,
                  deltaY: (ev.dy ?? 0) * -120,
                }),
              );
            }
          }
        }),
      );

      if (info.launch.overlay_mode || isUrlOverlayMode) {
        return;
      }

      if (hudWindowModeRef.current !== 'normal') {
        void refreshDongles();
      }

      let st = await refreshInstallerStatus();

      if (info.launch.post_ota) {
        if (st && !st.replaced && isInstalledDriverOutdated(st, info.version)) {
          if ((st.runningRuntimes?.length ?? 0) === 0) {
            setRepairingDriver(true);
            try {
              await callBridge('installer.install', { steamvr: st.steamvrRoot });
              st = await refreshInstallerStatus();
              toast('已完成软件与 SteamVR 驱动自动同步更新');
              pushLocalLog('info', 'OTA 重启后已自动将 SteamVR 定位驱动同步升级至最新版本');
            } catch (e) {
              st = await refreshInstallerStatus();
              toast(
                `软件已更新，SteamVR 驱动自动同步未完成（${String(e)}），请点击上方横幅一键升级`,
                true,
              );
              pushLocalLog('warn', `OTA 后自动同步 SteamVR 驱动失败: ${String(e)}`);
            } finally {
              setRepairingDriver(false);
            }
          } else {
            setOutdatedBannerDismissed(false);
            toast('软件已更新！SteamVR 正在运行，请点击上方横幅一键重启并同步升级驱动');
            pushLocalLog(
              'warn',
              '软件已完成 OTA 更新，SteamVR 正在运行，请点击上方横幅一键重启并同步升级驱动',
            );
          }
        } else if (st?.installed && !st.replaced) {
          toast('已完成软件与 SteamVR 驱动自动同步更新');
          pushLocalLog('info', '已完成软件与 SteamVR 驱动自动同步更新');
        }
        window.setTimeout(() => {
          postOtaHandledRef.current = false;
        }, 0);
      }

      const page = (info.launch.initial_page || info.launch.open_tab || '').toLowerCase();
      if (page === 'guide' || page.startsWith('guide:')) {
        const rawStep = page.split(':')[1] as GuideStepId | undefined;
        if (rawStep && GUIDE_STEP_SET.has(rawStep)) {
          setGuideInitialStep(rawStep);
        } else {
          setGuideInitialStep('hello');
        }
        setGuideTriggerEl(null);
        guideOpenRef.current = true;
        setGuideOpen(true);
      } else if (page === 'installer' || page === 'firmware' || page.startsWith('firmware:')) {
        const parts = page.split(':');
        const sub = parts[1] as FwSubTab | undefined;
        if (sub && ['existing', 'first', 'radio', 'basestation', 'devicetype'].includes(sub)) {
          setFwInitialSubTab(sub);
        }
        if (parts[2] !== undefined && !Number.isNaN(Number(parts[2]))) {
          setFwInitialBoardId(Number(parts[2]));
        }
        await switchTab('firmware');
      } else if (page === 'rf' || page === 'dongle' || page === 'rf:scan') {
        await switchTab('rf');
        if (page === 'rf:scan') {
          window.setTimeout(async () => {
            try {
              const snap = await callBridge<{ dongles: BridgeDongle[] }>('dongles.snapshot', {
                ensureActive: true,
              });
              const first = snap.dongles?.[0];
              if (first) {
                await callBridge('dongles.scan_rf', { serial: first.serial, passes: 2 });
                await refreshDongles();
              }
            } catch {
              // ignore
            }
          }, 1500);
        }
      } else if (page === 'calib' || page === 'spacecalib' || page === 'hmd') {
        await switchTab('calib');
      } else if (page === 'devices') {
        await switchTab('devices');
      } else if (page === 'bases' || page === 'logs') {
        await switchTab(page);
      } else if (!info.launch.overlay_mode && !page) {
        let onboardingSaved: string | null = null;
        try {
          onboardingSaved = localStorage.getItem(ONBOARDING_KEY);
        } catch {
          // ignore
        }
        if (!onboardingSaved) {
          if (st?.installed) {
            try {
              localStorage.setItem(ONBOARDING_KEY, 'completed');
            } catch {
              // ignore
            }
          } else if (st !== null && !st.replaced) {
            setGuideTriggerEl(null);
            setGuideInitialStep('hello');
            guideOpenRef.current = true;
            setGuideOpen(true);
          }
        }
      }
    })();

    let tickCount = 0;
    const pollId = window.setInterval(() => {
      tickCount += 1;
      // Pause background polling in VR overlay mode, while onboarding wizard is open, or when hidden
      if (isOverlayModeRef.current || guideOpenRef.current || document.hidden) return;
      const cur = activeTabRef.current;
      if (cur === 'rf' && fastRfPollRef.current) {
        // High-frequency ~5 Hz live RF spectrum + continuous waterfall polling
        void refreshDongles();
      } else if (tickCount % 6 === 0) {
        if (cur === 'rf' || cur === 'devices' || hudWindowModeRef.current !== 'normal') {
          void refreshDongles();
        }
      }
      // When 36840 telemetry TCP is connected, vrserver & our driver are demonstrably live:
      // skip Win32 process snapshot polling except when actively inspecting the Firmware tab.
      if (tickCount % 22 === 0) {
        if (!prevTelemetryConnectedRef.current || cur === 'firmware') {
          void refreshInstallerStatus();
        }
      }
    }, 200);

    const flushDeferredOnVisible = () => {
      if (document.hidden) return;
      const latest = latestLiveStateRef.current;
      if (latest !== lastCommittedStateRef.current) {
        lastStateCommitAtRef.current = performance.now();
        lastCommittedStateRef.current = latest;
        setLiveState(latest);
      }
      if (pendingLogsRef.current.length > 0) {
        if (logFlushTimerRef.current !== null) {
          window.clearTimeout(logFlushTimerRef.current);
          logFlushTimerRef.current = null;
        }
        const batch = pendingLogsRef.current.splice(0);
        setLiveLogs((prev) => {
          const combined = [...prev, ...batch];
          return combined.length > 600 ? combined.slice(-600) : combined;
        });
      }
      if (
        !isOverlayModeRef.current &&
        !guideOpenRef.current &&
        (!prevTelemetryConnectedRef.current || activeTabRef.current === 'firmware')
      ) {
        void refreshInstallerStatus();
      }
    };

    window.addEventListener('focus', flushDeferredOnVisible);
    document.addEventListener('visibilitychange', flushDeferredOnVisible);

    return () => {
      window.clearInterval(pollId);
      if (stateThrottleTimerRef.current !== null) {
        window.clearTimeout(stateThrottleTimerRef.current);
        stateThrottleTimerRef.current = null;
      }
      if (logFlushTimerRef.current !== null) {
        window.clearTimeout(logFlushTimerRef.current);
        logFlushTimerRef.current = null;
      }
      window.removeEventListener('focus', flushDeferredOnVisible);
      document.removeEventListener('visibilitychange', flushDeferredOnVisible);
      unsubs.forEach((fn) => fn());
    };
  }, [isUrlOverlayMode, refreshDongles, refreshInstallerStatus, switchTab, toast]);

  const isDriverReplaced = Boolean(installerStatus?.replaced);
  const isDriverOutdated =
    !isDriverReplaced && isInstalledDriverOutdated(installerStatus, appInfo?.version);
  const runningRuntimesCount = installerStatus?.runningRuntimes?.length ?? 0;
  const cleanAppVersion = (appInfo?.version || '1.3.2').split('-')[0].replace(/^v/i, '');

  // Immediate alert toast, log & native desktop/VR notification on false -> true driver-overwrite transition
  useEffect(() => {
    const prev = prevReplacedRef.current;
    prevReplacedRef.current = isDriverReplaced;
    if (!prev && isDriverReplaced) {
      setReplacedBannerDismissed(false);
      toast('检测到 SteamVR 更新覆盖了 XJBHouse 驱动，请点击上方一键修复', true);
      pushLocalLog(
        'warn',
        '检测到 SteamVR 更新覆盖了 XJBHouse 驱动（driver_lighthouse.dll 已回退为原厂版本）',
      );
      void notifyUser({
        title: 'XJBHouse · 驱动已被覆盖',
        body: '检测到 SteamVR 更新覆盖了 XJBHouse 驱动，点击前往一键修复。',
        vrText: 'SteamVR 更新已覆盖 XJBHouse 驱动，请打开 XJBHouse 一键重新注入',
        persistent: true,
        dedupeKey: 'driver-replaced',
        targetTab: 'room',
      }).catch(() => {});
    } else if (prev && !isDriverReplaced) {
      setReplacedBannerDismissed(false);
    }
  }, [isDriverReplaced, pushLocalLog, toast]);

  // Alert toast, log & notification when SteamVR still holds an older XJBHouse driver after OTA update
  useEffect(() => {
    const prev = prevOutdatedRef.current;
    prevOutdatedRef.current = isDriverOutdated;
    if (!prev && isDriverOutdated) {
      setOutdatedBannerDismissed(false);
      if (postOtaHandledRef.current) {
        postOtaHandledRef.current = false;
        return;
      }
      const fromTag = installerStatus?.installedVersion?.trim()
        ? formatVersionTag(installerStatus.installedVersion)
        : '旧版';
      toast(
        `检测到 SteamVR 内的定位驱动版本较旧（${fromTag} → v${cleanAppVersion}），请点击上方一键升级`,
      );
      pushLocalLog(
        'warn',
        `检测到 SteamVR 内的定位驱动版本较旧（${fromTag} → v${cleanAppVersion}），重新注入后新版定位与校准修复方可生效`,
      );
      void notifyUser({
        title: 'XJBHouse · 驱动待同步升级',
        body: `检测到 SteamVR 内的定位驱动版本较旧（${fromTag} → v${cleanAppVersion}），点击前往一键同步升级。`,
        vrText: 'XJBHouse 桌面端已更新，请在桌面端一键同步升级 SteamVR 驱动',
        persistent: false,
        dedupeKey: `driver-outdated:${cleanAppVersion}`,
        targetTab: 'firmware',
      }).catch(() => {});
    } else if (prev && !isDriverOutdated) {
      setOutdatedBannerDismissed(false);
    }
  }, [
    cleanAppVersion,
    installerStatus?.installedVersion,
    isDriverOutdated,
    pushLocalLog,
    toast,
  ]);

  // Unified alert toast, log & native desktop/VR notification whenever a new OTA version is discovered
  useEffect(() => {
    if (otaInfo && !otaInfo.error) {
      lastOtaCheckAtRef.current = Date.now();
    }
    const latest = otaInfo?.hasUpdate ? otaInfo.latestVersion?.trim() : '';
    if (!latest) return;
    if (notifiedOtaVerRef.current === latest) return;
    notifiedOtaVerRef.current = latest;
    setUpdateBannerDismissed(false);
    toast(`发现 XJBHouse 新版本 ${latest}，可前往「驱动固件」一键更新`);
    pushLocalLog('info', `发现 XJBHouse 新版本 ${latest}（可前往「驱动固件」一键更新）`);
    void notifyUser({
      title: `发现新版本 ${latest}`,
      body: '点击打开 XJBHouse「驱动固件」页一键在线更新。',
      vrText: `XJBHouse 发现新版本 ${latest}，可在桌面端或 VR 面板「驱动固件」页一键更新`,
      persistent: false,
      dedupeKey: `ota:${latest}`,
      targetTab: 'firmware',
    }).catch(() => {});
  }, [otaInfo, pushLocalLog, toast]);

  const handleQuickSyncDriver = useCallback(
    async (mode: 'repair' | 'upgrade') => {
      if (repairingDriver || !installerStatus) return;
      const hadRunning =
        (installerStatus.runningRuntimes?.length ?? 0) > 0 || telemetryConnected || steamvrRunning;
      setRepairingDriver(true);
      try {
        if (hadRunning) {
          await callBridge('runtimes.close');
        }
        await callBridge('installer.install', { steamvr: installerStatus.steamvrRoot });
        await refreshInstallerStatus();
        if (mode === 'upgrade') {
          toast(
            hadRunning
              ? '已同步升级 XJBHouse 驱动，重新启动 SteamVR 即可生效'
              : '已同步升级 XJBHouse 驱动',
          );
          pushLocalLog('info', '已通过一键同步升级注入新版 XJBHouse SteamVR 驱动');
        } else {
          toast(
            hadRunning
              ? '已重新注入 XJBHouse 驱动，重新启动 SteamVR 即可生效'
              : '已重新注入 XJBHouse 驱动',
          );
          pushLocalLog('info', '已通过一键修复重新注入 XJBHouse SteamVR 驱动');
        }
      } catch (e) {
        const msg = String(e);
        toast(`${mode === 'upgrade' ? '驱动升级失败' : '驱动修复失败'}: ${msg}`, true);
        pushLocalLog(
          'error',
          `${mode === 'upgrade' ? '驱动一键同步升级失败' : '驱动一键修复失败'}: ${msg}`,
        );
        await refreshInstallerStatus();
      } finally {
        setRepairingDriver(false);
      }
    },
    [
      installerStatus,
      pushLocalLog,
      refreshInstallerStatus,
      repairingDriver,
      steamvrRunning,
      telemetryConnected,
      toast,
    ],
  );

  // Fallback silent background OTA check 5s after mount ONLY if Rust startup monitor hasn't reported yet
  useEffect(() => {
    let cancelled = false;
    const timerId = window.setTimeout(() => {
      if (cancelled || isOverlayModeRef.current || otaInfoRef.current !== null) return;
      lastOtaCheckAtRef.current = Date.now();
      void checkAppUpdate('auto')
        .then((res) => {
          if (!cancelled && res && !res.error) {
            setOtaInfo((prev) => {
              const next = prev ?? res;
              otaInfoRef.current = next;
              return next;
            });
          }
        })
        .catch(() => {
          // Silently ignore background check errors for offline/domestic networks
        });
    }, 5000);
    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, []);

  // Item #1: Main 6-tab shared sliding pill & same-side view entrance
  useLayoutEffect(() => {
    if (hudWindowMode !== 'normal') {
      navPillInitializedRef.current = false;
      navPillVisibleRef.current = false;
      viewMountedRef.current = false;
      return;
    }
    const container = navListRef.current;
    const pill = navPillRef.current;
    const target = navTabRefs.current[activeTab] ?? null;

    if (container && pill && target) {
      if (!navPillInitializedRef.current) {
        const snapped = snapSlidingPill(container, pill, target, navPillAnimRef.current);
        navPillAnimRef.current = null;
        if (snapped) {
          navPillVisibleRef.current = true;
          navPillInitializedRef.current = true;
        }
      } else {
        const res = animateSlidingPill(container, pill, target, {
          desktopMs: MOTION_DURATIONS.pillNav.desktop,
          keyboardMs: MOTION_DURATIONS.pillNav.keyboard,
          wasVisible: navPillVisibleRef.current,
          runningAnim: navPillAnimRef.current,
        });
        navPillAnimRef.current = res.animation;
        navPillVisibleRef.current = res.visible;
        const anim = res.animation;
        if (anim) {
          const clear = () => {
            if (navPillAnimRef.current === anim) navPillAnimRef.current = null;
          };
          anim.onfinish = clear;
          anim.oncancel = clear;
        }
      }
    }

    const stage = viewStageRef.current;
    const prevTab = prevRenderedTabRef.current;
    prevRenderedTabRef.current = activeTab;

    if (!viewMountedRef.current) {
      viewMountedRef.current = true;
      return;
    }
    if (!stage || prevTab === activeTab) return;

    const prevIdx = NAV_ITEMS.findIndex((item) => item.id === prevTab);
    const nextIdx = NAV_ITEMS.findIndex((item) => item.id === activeTab);
    const dir = nextIdx > prevIdx ? 1 : -1;

    if (viewStageAnimRef.current) {
      viewStageAnimRef.current.cancel();
      viewStageAnimRef.current = null;
    }

    const reduced = prefersReducedMotion();
    const duration = getMotionDuration(
      MOTION_DURATIONS.pillNav.desktop,
      MOTION_DURATIONS.pillNav.keyboard,
    );
    const viewAnim = stage.animate(
      reduced
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translate3d(${dir * 24}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
      {
        duration,
        easing: reduced ? 'ease-out' : EASE_MORPH,
      },
    );
    viewStageAnimRef.current = viewAnim;
    const clearViewAnim = () => {
      if (viewStageAnimRef.current === viewAnim) viewStageAnimRef.current = null;
    };
    viewAnim.onfinish = clearViewAnim;
    viewAnim.oncancel = clearViewAnim;
  }, [activeTab, hudWindowMode]);

  // Item #7: Top-right 3-state theme switcher shared sliding pill
  useLayoutEffect(() => {
    if (hudWindowMode !== 'normal') {
      themePillInitializedRef.current = false;
      themePillVisibleRef.current = false;
      return;
    }
    const container = themeGroupRef.current;
    const pill = themePillRef.current;
    const target = themeBtnRefs.current[themeMode] ?? null;
    if (!container || !pill || !target) return;

    if (!themePillInitializedRef.current || cliThemeSnapPendingRef.current) {
      cliThemeSnapPendingRef.current = false;
      const snapped = snapSlidingPill(container, pill, target, themePillAnimRef.current);
      themePillAnimRef.current = null;
      if (snapped) {
        themePillVisibleRef.current = true;
        themePillInitializedRef.current = true;
      }
      return;
    }

    const res = animateSlidingPill(container, pill, target, {
      desktopMs: MOTION_DURATIONS.pillTheme.desktop,
      keyboardMs: MOTION_DURATIONS.pillTheme.keyboard,
      wasVisible: themePillVisibleRef.current,
      runningAnim: themePillAnimRef.current,
    });
    themePillAnimRef.current = res.animation;
    themePillVisibleRef.current = res.visible;
    const anim = res.animation;
    if (anim) {
      const clear = () => {
        if (themePillAnimRef.current === anim) themePillAnimRef.current = null;
      };
      anim.onfinish = clear;
      anim.oncancel = clear;
    }
  }, [themeMode, hudWindowMode]);

  // Resize static exemption for both nav & theme sliding pills + unmount cleanup
  useEffect(() => {
    if (hudWindowMode !== 'normal') return;
    const snapNav = () => {
      const container = navListRef.current;
      const pill = navPillRef.current;
      const target = navTabRefs.current[activeTabRef.current] ?? null;
      const snapped = snapSlidingPill(container, pill, target, navPillAnimRef.current);
      navPillAnimRef.current = null;
      if (snapped) {
        navPillVisibleRef.current = true;
        navPillInitializedRef.current = true;
      }
    };

    const snapTheme = () => {
      const container = themeGroupRef.current;
      const pill = themePillRef.current;
      const target = themeBtnRefs.current[themeModeRef.current] ?? null;
      const snapped = snapSlidingPill(container, pill, target, themePillAnimRef.current);
      themePillAnimRef.current = null;
      if (snapped) {
        themePillVisibleRef.current = true;
        themePillInitializedRef.current = true;
      }
    };

    const navContainer = navListRef.current;
    const themeContainer = themeGroupRef.current;
    const initialNavRect = navContainer?.getBoundingClientRect();
    const initialThemeRect = themeContainer?.getBoundingClientRect();
    let lastNavW = initialNavRect?.width ?? 0;
    let lastNavH = initialNavRect?.height ?? 0;
    let lastThemeW = initialThemeRect?.width ?? 0;
    let lastThemeH = initialThemeRect?.height ?? 0;

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
              const rect = entry.target.getBoundingClientRect();
              if (entry.target === navContainer) {
                if (
                  Math.abs(rect.width - lastNavW) >= 0.5 ||
                  Math.abs(rect.height - lastNavH) >= 0.5
                ) {
                  lastNavW = rect.width;
                  lastNavH = rect.height;
                  snapNav();
                }
              } else if (entry.target === themeContainer) {
                if (
                  Math.abs(rect.width - lastThemeW) >= 0.5 ||
                  Math.abs(rect.height - lastThemeH) >= 0.5
                ) {
                  lastThemeW = rect.width;
                  lastThemeH = rect.height;
                  snapTheme();
                }
              }
            }
          })
        : null;

    if (ro && navContainer) ro.observe(navContainer);
    if (ro && themeContainer) ro.observe(themeContainer);

    const onWindowResize = () => {
      if (navContainer) {
        const r = navContainer.getBoundingClientRect();
        lastNavW = r.width;
        lastNavH = r.height;
      }
      if (themeContainer) {
        const r = themeContainer.getBoundingClientRect();
        lastThemeW = r.width;
        lastThemeH = r.height;
      }
      snapNav();
      snapTheme();
    };

    window.addEventListener('resize', onWindowResize);
    const autoTimers = toastAutoTimersRef.current;
    const removeTimers = toastRemoveTimersRef.current;
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', onWindowResize);
      navPillAnimRef.current?.cancel();
      navPillAnimRef.current = null;
      themePillAnimRef.current?.cancel();
      themePillAnimRef.current = null;
      viewStageAnimRef.current?.cancel();
      viewStageAnimRef.current = null;
      autoTimers.forEach((id) => window.clearTimeout(id));
      autoTimers.clear();
      removeTimers.forEach((id) => window.clearTimeout(id));
      removeTimers.clear();
    };
  }, [hudWindowMode]);

  // Item #8: Toast stack enter/exit WAAPI choreography + vertical FLIP reflow
  useLayoutEffect(() => {
    const container = toastContainerRef.current;
    const prevRects = toastFlipRectsRef.current;
    toastFlipRectsRef.current = null;
    if (!container) return;

    const reduced = prefersReducedMotion();
    const enterMs = getMotionDuration(
      MOTION_DURATIONS.toastEnter.desktop,
      MOTION_DURATIONS.toastEnter.keyboard,
    );
    const exitMs = getToastExitDurationMs();

    // Cancel in-flight shift/enter transforms on surviving active toasts before FLIP measurement
    if (prevRects && prevRects.size > 0) {
      const activeNodes = container.querySelectorAll<HTMLElement>('[data-flip-id]');
      activeNodes.forEach((el) => {
        const idAttr = el.getAttribute('data-flip-id');
        if (!idAttr || !prevRects.has(idAttr)) return;
        const anims = el.getAnimations();
        if (anims.length === 0) return;
        const curOpacity = Number.parseFloat(window.getComputedStyle(el).opacity);
        anims.forEach((a) => a.cancel());
        if (Number.isFinite(curOpacity) && curOpacity < 0.99) {
          el.animate([{ opacity: curOpacity }, { opacity: 1 }], {
            duration: Math.max(80, Math.round(enterMs * (1 - curOpacity))),
            easing: 'ease-out',
          });
        }
      });

      playFlipTranslations(container, prevRects, {
        desktopMs: MOTION_DURATIONS.toastShift.desktop,
        keyboardMs: MOTION_DURATIONS.toastShift.keyboard,
        easing: EASE_SHIFT,
      });
    }

    const liveIds = new Set(toasts.map((t) => t.id));
    toastKnownIdsRef.current.forEach((id) => {
      if (!liveIds.has(id)) toastKnownIdsRef.current.delete(id);
    });
    toastLeavingAnimatedRef.current.forEach((id) => {
      if (!liveIds.has(id)) toastLeavingAnimatedRef.current.delete(id);
    });

    for (const t of toasts) {
      const el = container.querySelector<HTMLElement>(`[data-toast-id="${t.id}"]`);
      if (!el) continue;

      if (!toastKnownIdsRef.current.has(t.id)) {
        toastKnownIdsRef.current.add(t.id);
        if (!t.leaving) {
          el.animate(
            reduced
              ? [{ opacity: 0 }, { opacity: 1 }]
              : [
                  { opacity: 0, transform: 'translate3d(0, 14px, 0) scale(0.96)' },
                  { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                ],
            {
              duration: enterMs,
              easing: reduced ? 'ease-out' : EASE_MORPH,
            },
          );
        }
      }

      if (t.leaving && !toastLeavingAnimatedRef.current.has(t.id)) {
        toastLeavingAnimatedRef.current.add(t.id);
        const curOpacity = Number.parseFloat(window.getComputedStyle(el).opacity);
        const startOpacity = Number.isFinite(curOpacity) ? curOpacity : 1;
        const liveRect = el.getBoundingClientRect();
        el.getAnimations().forEach((a) => a.cancel());

        let dy = 0;
        if (!reduced) {
          const refRect = prevRects?.get(String(t.id)) ?? liveRect;
          const restRect = el.getBoundingClientRect();
          const deltaY = refRect.top - restRect.top;
          if (Math.abs(deltaY) >= 0.75) {
            dy = deltaY;
          }
        }

        el.animate(
          reduced
            ? [{ opacity: startOpacity }, { opacity: 0 }]
            : [
                { opacity: startOpacity, transform: `translate3d(0, ${dy}px, 0) scale(1)` },
                { opacity: 0, transform: `translate3d(12px, ${dy}px, 0) scale(0.97)` },
              ],
          {
            duration: exitMs,
            easing: 'ease-out',
            fill: 'forwards',
          },
        );
      }
    }
  }, [toasts]);

  const handleNavKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
      let nextIdx: number | null = null;
      if (e.key === 'ArrowRight') {
        nextIdx = (idx + 1) % NAV_ITEMS.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (idx - 1 + NAV_ITEMS.length) % NAV_ITEMS.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = NAV_ITEMS.length - 1;
      }
      if (nextIdx === null) return;
      e.preventDefault();
      const targetItem = NAV_ITEMS[nextIdx];
      if (!targetItem) return;
      navTabRefs.current[targetItem.id]?.focus();
      void switchTab(targetItem.id);
    },
    [switchTab],
  );

  const handleThemeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
      let nextIdx: number | null = null;
      if (e.key === 'ArrowRight') {
        nextIdx = (idx + 1) % THEME_OPTIONS.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (idx - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = THEME_OPTIONS.length - 1;
      }
      if (nextIdx === null) return;
      e.preventDefault();
      const nextOpt = THEME_OPTIONS[nextIdx];
      if (!nextOpt) return;
      cliThemeOverrideRef.current = false;
      cliThemeSnapPendingRef.current = false;
      themeBtnRefs.current[nextOpt.id]?.focus();
      setThemeMode(nextOpt.id);
    },
    [],
  );

  useEffect(() => {
    if (isOverlayMode) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void isMainWindowMaximized().then((m) => {
      if (!disposed) setWindowMaximized(m);
    });
    void onMainWindowMaximizedChange((m) => {
      if (!disposed) setWindowMaximized(m);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isOverlayMode]);

  const handleHeaderMouseDown = useCallback((e: React.MouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        'button, a, input, select, textarea, [role="tab"], [role="radio"], [data-no-drag]',
      )
    ) {
      return;
    }
    const now = performance.now();
    const prev = lastHeaderClickRef.current;
    const isDoubleClick =
      e.detail === 2 ||
      (now - prev.time < 320 && Math.hypot(e.screenX - prev.x, e.screenY - prev.y) < 6);
    if (isDoubleClick) {
      lastHeaderClickRef.current = { time: 0, x: 0, y: 0 };
      void toggleMaximizeMainWindow().then(setWindowMaximized);
      return;
    }
    lastHeaderClickRef.current = { time: now, x: e.screenX, y: e.screenY };
    void startMainWindowDrag();
  }, []);

  const handleEdgeResize = useCallback(
    (dir: WindowResizeDirection) => (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      void startMainWindowResize(dir);
    },
    [],
  );

  useEffect(() => {
    const transparent = !isOverlayMode && hudWindowMode === 'silhouette';
    document.documentElement.classList.toggle('xjb-transparent-root', transparent);
    return () => {
      document.documentElement.classList.remove('xjb-transparent-root');
    };
  }, [isOverlayMode, hudWindowMode]);

  const changeHudWindowMode = useCallback(
    (next: WindowHudMode) => {
      setHudWindowModeState(next);
      hudWindowModeRef.current = next;
      if (next === 'normal') {
        setMiniAlwaysOnTop(false);
        void setHudWindowMode('normal', false);
        const needsUsb = activeTabRef.current === 'rf' || activeTabRef.current === 'devices';
        if (!needsUsb) {
          callBridge('dongles.set_active', { active: false }).catch(() => {});
        }
      } else {
        void setHudWindowMode(next, miniAlwaysOnTop);
        void refreshDongles();
      }
    },
    [miniAlwaysOnTop, refreshDongles],
  );

  const handleToggleMiniAlwaysOnTop = useCallback(() => {
    setMiniAlwaysOnTop((prev) => {
      const next = !prev;
      void setWindowAlwaysOnTop(next);
      return next;
    });
  }, []);

  const isSteamvrActive = telemetryConnected || steamvrRunning;

  if (isOverlayMode) {
    return (
      <VrOverlayView
        telemetryConnected={telemetryConnected}
        initialVisible={vrOverlayVisible}
        isUrlPreview={isUrlOverlayMode}
        liveStateRef={latestLiveStateRef}
        subscribeTelemetry={subscribeTelemetry}
      />
    );
  }

  if (hudWindowMode === 'mini' || hudWindowMode === 'silhouette') {
    return (
      <MiniTarkovWindow
        mode={hudWindowMode}
        isDark={isDark}
        dongles={dongles}
        liveState={liveState}
        alwaysOnTop={miniAlwaysOnTop}
        onSetMode={changeHudWindowMode}
        onToggleAlwaysOnTop={handleToggleMiniAlwaysOnTop}
        onEdgeResize={handleEdgeResize}
      />
    );
  }

  return (
    <div
      className={`glass-scene relative flex h-screen w-screen flex-col overflow-hidden text-zinc-900 dark:text-zinc-100 ${
        windowMaximized ? '' : 'ring-1 ring-inset ring-zinc-900/12 dark:ring-white/[0.08]'
      }`}
    >
      {/* Invisible 8-Direction Frameless Resize Handles (Active When Unmaximized) */}
      {!windowMaximized && (
        <>
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('North')}
            className="fixed top-0 right-2.5 left-2.5 z-50 h-1.5 cursor-ns-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('South')}
            className="fixed right-2.5 bottom-0 left-2.5 z-50 h-1.5 cursor-ns-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('West')}
            className="fixed top-2.5 bottom-2.5 left-0 z-50 w-1.5 cursor-ew-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('East')}
            className="fixed top-2.5 right-0 bottom-2.5 z-50 w-1.5 cursor-ew-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('NorthWest')}
            className="fixed top-0 left-0 z-50 size-2.5 cursor-nwse-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('NorthEast')}
            className="fixed top-0 right-0 z-50 size-2.5 cursor-nesw-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('SouthWest')}
            className="fixed bottom-0 left-0 z-50 size-2.5 cursor-nesw-resize"
          />
          <div
            aria-hidden="true"
            onMouseDown={handleEdgeResize('SouthEast')}
            className="fixed right-0 bottom-0 z-50 size-2.5 cursor-nwse-resize"
          />
        </>
      )}

      {/* Top Flowing Pixel-Block Aurora + Ambient Breathing + Delegated Mouse Edge Glow */}
      <PixelAuroraBackdrop
        isDark={isDark}
        accentRgb={activeHmdTheme.rgb}
        paused={guideOpen}
      />
      <PointerRevealTracker />

      {/* Screen-reader polite announcement for tab changes */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {tabAnnouncement}
      </div>

      {/* Frameless Top Command Bar (Custom Drag Titlebar) */}
      <header
        onMouseDown={handleHeaderMouseDown}
        className="relative z-20 grid shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 px-6 pt-3 select-none"
      >
        {/* Left: Optional Dismissed Status Badges */}
        <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          {isDriverReplaced && replacedBannerDismissed && (
            <HBadge
              tone="amber"
              dot
              onClick={() => setReplacedBannerDismissed(false)}
            >
              驱动被覆盖
            </HBadge>
          )}

          {isDriverOutdated && outdatedBannerDismissed && (
            <HBadge
              tone="amber"
              dot
              onClick={() => setOutdatedBannerDismissed(false)}
            >
              驱动待升级
            </HBadge>
          )}

          {otaInfo?.hasUpdate && (
            <HBadge
              tone="amber"
              dot
              onClick={() => void switchTab('firmware')}
            >
              发现新版 {otaInfo.latestVersion}
            </HBadge>
          )}
        </div>

        {/* Center: Airy Spectral Command Navigation */}
        <nav aria-label="主功能导航" className="shrink-0 rounded-xl p-0.5">
          <div
            ref={navListRef}
            role="tablist"
            aria-label="主功能视图"
            className="relative flex items-center gap-1"
          >
            <div
              ref={navPillRef}
              className="xjb-sliding-pill xjb-nav-pill rounded-lg"
              aria-hidden="true"
            />
            {NAV_ITEMS.map((item, idx) => {
              const Icon = item.icon;
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  id={`nav-tab-${item.id}`}
                  ref={(el) => {
                    navTabRefs.current[item.id] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={`tab-panel-${item.id}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => void switchTab(item.id)}
                  onKeyDown={(e) => handleNavKeyDown(e, idx)}
                  className={`group relative z-1 flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs whitespace-nowrap transition-colors duration-150 ${
                    selected
                      ? 'xjb-nav-tab-selected'
                      : 'text-zinc-600 hover:bg-zinc-900/[0.05] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-white'
                  }`}
                >
                  <Icon
                    className={`size-3.5 ${
                      selected
                        ? 'xjb-nav-icon-selected'
                        : 'text-zinc-400 group-hover:text-zinc-700 dark:text-zinc-500 dark:group-hover:text-zinc-300'
                    }`}
                  />
                  <span className="inline-grid">
                    <span
                      className="col-start-1 row-start-1 invisible font-semibold"
                      aria-hidden="true"
                    >
                      {item.label}
                    </span>
                    <span
                      className={`col-start-1 row-start-1 ${selected ? 'font-semibold' : 'font-medium'}`}
                    >
                      {item.label}
                    </span>
                  </span>
                  {item.beta && (
                    <span
                      className={`rounded px-1 py-0.5 font-mono text-[9.5px] leading-none font-bold tracking-wide uppercase transition-colors ${
                        selected
                          ? 'bg-black/15 xjb-accent-fg ring-1 ring-inset ring-current/25 dark:bg-amber-400/15 dark:text-amber-300 dark:ring-amber-300/30'
                          : 'bg-amber-500/12 text-amber-800 ring-1 ring-inset ring-amber-600/22 dark:bg-amber-400/14 dark:text-amber-300 dark:ring-amber-300/24'
                      }`}
                    >
                      Beta
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>

        {/* Right: 4-Mode Appearance Switcher + Setup Guide + Built-In Window Controls */}
        <div className="flex shrink-0 items-center justify-end gap-1.5 whitespace-nowrap">
          <div
            ref={themeGroupRef}
            role="radiogroup"
            aria-label="外观主题"
            className="glass-well relative flex items-center rounded-lg p-0.5"
          >
            <div
              ref={themePillRef}
              className="xjb-sliding-pill xjb-theme-pill rounded-md"
              aria-hidden="true"
            />
            {THEME_OPTIONS.map((opt, idx) => {
              const Icon = opt.icon;
              const on = themeMode === opt.id;
              return (
                <button
                  key={opt.id}
                  ref={(el) => {
                    themeBtnRefs.current[opt.id] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={opt.title}
                  tabIndex={on ? 0 : -1}
                  title={opt.title}
                  onClick={() => {
                    cliThemeOverrideRef.current = false;
                    cliThemeSnapPendingRef.current = false;
                    setThemeMode(opt.id);
                  }}
                  onKeyDown={(e) => handleThemeKeyDown(e, idx)}
                  className={`relative z-1 flex size-6.5 cursor-pointer items-center justify-center rounded-md transition-colors duration-150 ${
                    on
                      ? 'text-zinc-950 dark:text-white'
                      : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white'
                  }`}
                >
                  <Icon className="size-3.5" />
                </button>
              );
            })}
          </div>

          <HButton
            variant="secondary"
            size="xs"
            title="打开首次使用与硬件配置向导"
            onClick={(e) => openGuide(e.currentTarget)}
          >
            <BookOpenIcon className="size-3.5" />
            向导
          </HButton>

          <div
            aria-hidden="true"
            className="mx-0.5 h-4 w-px bg-zinc-900/12 dark:bg-white/12"
          />

          <div className="flex items-center gap-0.5" data-no-drag>
            <button
              type="button"
              aria-label="最小化"
              title="最小化"
              onClick={() => void minimizeMainWindow()}
              className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150 hover:bg-zinc-900/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.09] dark:hover:text-white"
            >
              <svg viewBox="0 0 12 12" className="size-3" fill="none" aria-hidden="true">
                <path
                  d="M2.25 6h7.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>

            <button
              type="button"
              aria-label={windowMaximized ? '向下还原' : '最大化'}
              title={windowMaximized ? '向下还原' : '最大化'}
              onClick={() => void toggleMaximizeMainWindow().then(setWindowMaximized)}
              className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150 hover:bg-zinc-900/[0.07] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.09] dark:hover:text-white"
            >
              {windowMaximized ? (
                <svg viewBox="0 0 12 12" className="size-3" fill="none" aria-hidden="true">
                  <rect
                    x="2"
                    y="3.5"
                    width="6.5"
                    height="6.5"
                    rx="1.2"
                    stroke="currentColor"
                    strokeWidth="1.35"
                  />
                  <path
                    d="M4 3.5V2.8A.8.8 0 0 1 4.8 2h4.4a.8.8 0 0 1 .8.8v4.4a.8.8 0 0 1-.8.8H8.5"
                    stroke="currentColor"
                    strokeWidth="1.35"
                    strokeLinecap="round"
                  />
                </svg>
              ) : (
                <svg viewBox="0 0 12 12" className="size-3" fill="none" aria-hidden="true">
                  <rect
                    x="2.25"
                    y="2.25"
                    width="7.5"
                    height="7.5"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="1.45"
                  />
                </svg>
              )}
            </button>

            <button
              type="button"
              aria-label="关闭窗口"
              title="关闭"
              onClick={() => void closeMainWindow()}
              className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors duration-150 hover:bg-rose-500 hover:text-white dark:text-zinc-400 dark:hover:bg-rose-500 dark:hover:text-white"
            >
              <svg viewBox="0 0 12 12" className="size-3" fill="none" aria-hidden="true">
                <path
                  d="M2.75 2.75l6.5 6.5M9.25 2.75l-6.5 6.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {/* Minimal Hero Brand Band (Top-Left Pixelated Logo + True-Centered Tree-Branch KPIs + 4-Bar Spectral Rule) */}
      <section
        onMouseDown={handleHeaderMouseDown}
        className="relative z-20 flex shrink-0 flex-col gap-2.5 px-6 pt-2.5 select-none"
      >
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-6">
          {/* Left: Only Logo — Pixelated Tri-Beacon + XJBHouse + Version + Mini */}
          <div className="flex shrink-0 items-center gap-3.5 whitespace-nowrap">
            <PixelBrandMark
              className="size-[54px] shrink-0 transition-transform duration-200 hover:scale-105"
            />
            <div className="flex flex-col items-start gap-1.5">
              <span className="text-[21px] leading-none font-bold tracking-tight text-zinc-900 dark:text-white">
                XJBHouse
              </span>
              <div className="flex items-center gap-1.5">
                <span className="xjb-val-pill rounded-md px-2 py-0.5 font-mono text-[10.5px] font-semibold">
                  v{(appInfo?.version || '1.3.2').split('-')[0]}
                </span>
                <button
                  type="button"
                  title="切换 Mini 小人窗口（适合 OBS 窗口捕获）"
                  onClick={() => changeHudWindowMode('mini')}
                  className="xjb-btn-glow inline-flex cursor-pointer items-center gap-1 rounded-md border border-zinc-900/10 bg-white/70 px-2 py-0.5 text-[10.5px] font-semibold text-zinc-700 transition-colors duration-150 hover:text-zinc-950 dark:border-white/12 dark:bg-white/[0.06] dark:text-zinc-300 dark:hover:border-white/25 dark:hover:text-white"
                >
                  <span>Mini</span>
                </button>
              </div>
            </div>
          </div>

          {/* Center: Geometrically Centered 4-Item Tree-Branch Telemetry Strip */}
          <div className="flex items-center justify-center gap-8 xl:gap-12">
            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                SteamVR 状态
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold text-zinc-900 dark:text-white">
                  {isSteamvrActive || telemetryConnected ? '运行中' : '未启动'}
                </span>
                {(telemetryConnected || isSteamvrActive) && (
                  <HBadge
                    tone={telemetryConnected ? 'emerald' : 'amber'}
                    dot={telemetryConnected}
                    className="px-2 py-0.5 text-[11px]"
                  >
                    {telemetryConnected ? '定位在线' : '等待驱动'}
                  </HBadge>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                房间几何收敛
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                  {telemetryConnected && liveState
                    ? `${(liveState.room.settleSigma * 1000).toFixed(1)} mm`
                    : '--'}
                </span>
                {telemetryConnected && liveState && (
                  <HBadge
                    tone={liveState.room.settled ? 'accent' : 'amber'}
                    className="px-2 py-0.5 text-[11px]"
                  >
                    {liveState.room.settled ? '已收敛' : '收敛中'}
                  </HBadge>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                在线基站
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                  {liveState ? liveState.bases.filter((b) => b.seen).length : 0} /{' '}
                  {liveState ? liveState.bases.length : 0}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                追踪设备
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                  {liveState ? liveState.devices.filter((d) => d.connected).length : 0}
                </span>
              </div>
            </div>
          </div>

          {/* Right: Symmetry Balance Spacer */}
          <div aria-hidden="true" />
        </div>

        {/* Hairline Section Rule + 4-Segment Spectral Accent Bar */}
        <div className="flex items-center gap-3">
          <div className="xjb-rule-line flex-1" aria-hidden="true" />
          <div className="flex items-center gap-1.5" aria-hidden="true">
            <span className="xjb-spectral-bar xjb-spectral-b1" />
            <span className="xjb-spectral-bar xjb-spectral-b2" />
            <span className="xjb-spectral-bar xjb-spectral-b3" />
            <span className="xjb-spectral-bar xjb-spectral-b4" />
          </div>
        </div>
      </section>

      {/* Global SteamVR Driver-Overwrite / Outdated-After-OTA Alert Banner */}
      {installerStatus &&
        ((isDriverReplaced && !replacedBannerDismissed) ||
          (isDriverOutdated && !outdatedBannerDismissed)) && (
          <div
            role="alert"
            className="relative z-20 mx-4 mt-2.5 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/[0.13] px-3.5 py-2 text-xs ring-1 ring-inset ring-amber-600/25 dark:bg-amber-400/[0.12] dark:ring-amber-300/25"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="font-semibold text-amber-950 dark:text-amber-100">
                  {isDriverReplaced
                    ? '检测到 SteamVR 更新覆盖了 XJBHouse 驱动'
                    : `检测到 SteamVR 内的定位驱动版本较旧（${
                        installerStatus.installedVersion?.trim()
                          ? formatVersionTag(installerStatus.installedVersion)
                          : '旧版'
                      } → v${cleanAppVersion}）`}
                </span>
                <span className="text-[11px] text-amber-900/80 dark:text-amber-200/80">
                  {isDriverReplaced
                    ? '当前已回退为原厂驱动'
                    : '桌面端已更新，重新注入后新版定位与校准修复方可生效'}
                  {runningRuntimesCount > 0 ? ' · Steam/SteamVR 运行中' : ''}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <HButton
                variant="amber"
                size="xs"
                disabled={repairingDriver || !installerStatus.packageHasDriver}
                onClick={() =>
                  void handleQuickSyncDriver(isDriverReplaced ? 'repair' : 'upgrade')
                }
              >
                {isDriverReplaced
                  ? repairingDriver
                    ? '正在修复...'
                    : runningRuntimesCount > 0
                      ? '关闭 SteamVR 并一键修复'
                      : '一键重新注入驱动'
                  : repairingDriver
                    ? '正在升级...'
                    : runningRuntimesCount > 0
                      ? '关闭 SteamVR 并一键升级'
                      : '一键同步升级驱动'}
              </HButton>
              <HButton
                variant="secondary"
                size="xs"
                onClick={() => void switchTab('firmware')}
              >
                查看状态
              </HButton>
              <button
                type="button"
                aria-label="暂时收起提示"
                title="暂时收起提示"
                onClick={() => {
                  if (isDriverReplaced) {
                    setReplacedBannerDismissed(true);
                  } else {
                    setOutdatedBannerDismissed(true);
                  }
                }}
                className="flex size-6 cursor-pointer items-center justify-center rounded-md text-amber-800/75 transition-colors duration-150 hover:bg-amber-500/15 hover:text-amber-950 dark:text-amber-200/75 dark:hover:bg-amber-300/15 dark:hover:text-amber-50"
              >
                <XMarkIcon className="size-3.5" />
              </button>
            </div>
          </div>
        )}

      {/* Global Software OTA Update Banner */}
      {otaInfo?.hasUpdate && !updateBannerDismissed && (
        <div
          role="status"
          className="relative z-20 mx-4 mt-2.5 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl bg-sky-500/[0.12] px-3.5 py-2 text-xs ring-1 ring-inset ring-sky-600/25 dark:bg-sky-400/[0.12] dark:ring-sky-300/25"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ArrowDownTrayIcon className="size-4 shrink-0 text-sky-700 dark:text-sky-300" />
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-semibold text-sky-950 dark:text-sky-100">
                发现 XJBHouse 新版本 {otaInfo.latestVersion}
              </span>
              <span className="text-[11px] text-sky-900/80 dark:text-sky-200/80">
                当前 v{(appInfo?.version || '1.3.2').split('-')[0]} → {otaInfo.latestVersion}
                {otaInfo.releaseName && otaInfo.releaseName !== otaInfo.latestVersion
                  ? ` · ${otaInfo.releaseName}`
                  : ''}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <HButton
              variant="primary"
              size="xs"
              onClick={() => void switchTab('firmware')}
            >
              立即前往更新
            </HButton>
            <button
              type="button"
              aria-label="暂时收起更新提示"
              title="暂时收起更新提示"
              onClick={() => setUpdateBannerDismissed(true)}
              className="flex size-6 cursor-pointer items-center justify-center rounded-md text-sky-800/75 transition-colors duration-150 hover:bg-sky-500/15 hover:text-sky-950 dark:text-sky-200/75 dark:hover:bg-sky-300/15 dark:hover:text-sky-50"
            >
              <XMarkIcon className="size-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Content Stage */}
      <main className="relative z-10 min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-6 pt-3 pb-4.5">
        <div
          ref={viewStageRef}
          id={`tab-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`nav-tab-${activeTab}`}
          className="h-full"
        >
          {activeTab === 'room' && (
            <RoomView
              isDark={isDark}
              accentRgb={activeHmdTheme.rgb}
              telemetryConnected={telemetryConnected}
              steamvrRunning={isSteamvrActive}
              liveState={liveState}
              liveStateRef={latestLiveStateRef}
              subscribeTelemetry={subscribeTelemetry}
              toast={toast}
            />
          )}
          {activeTab === 'calib' && (
            <HmdCalibView
              telemetryConnected={telemetryConnected}
              steamvrRunning={isSteamvrActive}
              liveState={liveState}
              dongles={dongles}
              toast={toast}
            />
          )}
          {activeTab === 'rf' && (
            <RfView
              isDark={isDark}
              dongles={dongles}
              selectedSerial={selectedDongleSerial}
              onSelectSerial={setSelectedDongleSerial}
              refreshDongles={refreshDongles}
              rfRenderer={rfRenderer}
              toast={toast}
              onOpenDongleFirmware={() => {
                setFwInitialSubTab('existing');
                void switchTab('firmware');
                openGuide(null, 'dongle');
              }}
            />
          )}
          {activeTab === 'devices' && (
            <DevicesView
              isDark={isDark}
              dongles={dongles}
              selectedSerial={selectedDongleSerial}
              onSelectSerial={setSelectedDongleSerial}
              refreshDongles={refreshDongles}
              telemetryConnected={telemetryConnected}
              liveState={liveState}
              rfRenderer={rfRenderer}
              toast={toast}
            />
          )}
          {activeTab === 'bases' && <BasesView liveState={liveState} toast={toast} />}
          {activeTab === 'firmware' && (
            <FirmwareView
              installerStatus={installerStatus}
              refreshInstallerStatus={refreshInstallerStatusVoid}
              dongles={dongles}
              pushLocalLog={pushLocalLog}
              toast={toast}
              initialSubTab={fwInitialSubTab}
              initialBoardId={fwInitialBoardId}
              otaInfo={otaInfo}
              onOtaInfoChange={setOtaInfo}
              appVersion={appInfo?.version || '1.3.2'}
              onOpenGuide={openGuide}
            />
          )}
          {activeTab === 'logs' && (
            <LogsView
              logs={liveLogs}
              onClearLogs={() => {
                pendingLogsRef.current = [];
                setLiveLogs([]);
              }}
              toast={toast}
            />
          )}
        </div>
      </main>

      {/* Crisp Micro-Pixel Click Sparks */}
      <PixelClickSparks isDark={isDark} />

      {/* First-Use & Hardware Setup Guide Modal */}
      <SetupGuideModal
        open={guideOpen}
        triggerEl={guideTriggerEl}
        installerStatus={installerStatus}
        refreshInstallerStatus={refreshInstallerStatus}
        dongles={dongles}
        refreshDongles={refreshDongles}
        pushLocalLog={pushLocalLog}
        toast={toast}
        onClose={handleCloseGuide}
        onNavigateTab={handleGuideNavigateTab}
        initialStep={guideInitialStep}
      />

      {/* Toast Stack */}
      <div
        ref={toastContainerRef}
        className="pointer-events-none fixed right-5 bottom-5 z-50 flex flex-col items-end gap-2"
      >
        {toasts.map((t) => (
          <div
            key={t.id}
            data-toast-id={String(t.id)}
            data-flip-id={t.leaving ? undefined : String(t.id)}
            role={t.err ? 'alert' : 'status'}
            title="点击关闭"
            onClick={() => dismissToast(t.id)}
            className={`max-w-sm rounded-xl px-4 py-2.5 text-xs font-semibold ring-1 shadow-xl select-none ${
              t.leaving ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'
            } ${
              t.err
                ? 'bg-rose-600/95 text-white ring-rose-400/50'
                : 'glass-popover text-zinc-900 dark:text-white'
            }`}
          >
            {t.msg}
          </div>
        ))}
      </div>

      {/* VR Overlay Laser Cursor */}
      <div ref={vrCursorRef} id="vrLaserCursor" className="hidden" />
    </div>
  );
}
