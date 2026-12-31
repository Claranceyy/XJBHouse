import { CoverageSurvey } from './lib/trackingMonitor';
import { useDesktopTelemetry } from './lib/useTrackingMonitor';
import { useReportNotice } from './components/TrackingTools';
import { syncDesktopLocale, useLocale, tr } from './i18n';
import { guidePreference, rememberGuideExit, shouldOfferGuide, type GuideExit } from './lib/onboarding';
import { buildDriverNoticeItem, useDriverMaintenance } from './driverMaintenance';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FloatingDelayGroup } from '@floating-ui/react';
import {
  AdjustmentsHorizontalIcon,
  BookOpenIcon,
  CommandLineIcon,
  ComputerDesktopIcon,
  CpuChipIcon,
  CubeTransparentIcon,
  EyeIcon,
  MoonIcon,
  SignalIcon,
  SunIcon,
  ViewfinderCircleIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/20/solid';
import {
  appendDiagnosticMessages,
  callBridge,
  checkAppUpdate,
  closeMainWindow,
  getAppInfo,
  getTelemetrySnapshot,
  hardwareJobs,
  isMainWindowMaximized,
  minimizeMainWindow,
  notifyUser,
  onEvent,
  onMainWindowMaximizedChange,
  setFlashGuard,
  setHudWindowMode,
  setUiVisible,
  setWindowAlwaysOnTop,
  setWindowTheme,
  showVrKeyboard,
  startMainWindowDrag,
  startMainWindowResize,
  toggleMaximizeMainWindow,
  type VrInputEvent,
  type WindowHudMode,
  type WindowResizeDirection,
  sendTelemetryCmd,
} from './backend';
import { getHeadsetProfile, sameHeadsetProfile } from './types';
import { MiniTarkovWindow } from './components/MiniTarkovWindow';
import { mergeDonglesWithTelemetry } from './lib/mergeDongleTelemetry';
import { useDoormanPairing } from './components/DoormanPairing';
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
import { ErrorBoundary } from './components/ErrorBoundary';
import { GlobalNoticeBar, type GlobalNoticeItem } from './components/GlobalNoticeBar';
import {
  externalSpaceCalibNoticeTitle,
  formatExternalSpaceCalibToast,
  isExternalSpaceCalibConflicting,
  setExternalSpaceCalibEnabled,
} from './calibration';
import { HBadge, HButton, PixelBrandMark } from './components/ui';
import { sendFaceTrackingUpdate } from './faceTracking';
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
  type AppInfo,
  type BridgeDongle,
  type ExternalSpaceCalibStatus,
  type JobStatus,
  type OtaCheckResult,
  type SavedSpaceCalibConfig,
  type TelemetryLog,
  type TelemetryState,
} from './types';
import {
  buildDevicesActionFromRoute,
  isDevicesFirmwareRoute,
  parseFirmwareRoute,
  type DevicesActionRequest,
  type FwSubTab,
  type FirmwareRoute,
} from './firmwareRoute';
import { RoomView } from './views/RoomView';

const BasesView = React.lazy(() => import('./views/BasesView').then(m => ({ default: m.BasesView })));
const DevicesView = React.lazy(() => import('./views/DevicesView').then(m => ({ default: m.DevicesView })));
const FaceView = React.lazy(() => import('./views/FaceView').then(m => ({ default: m.FaceView })));
const FirmwareView = React.lazy(() => import('./views/FirmwareView').then(m => ({ default: m.FirmwareView })));
const HmdCalibView = React.lazy(() => import('./views/HmdCalibView').then(m => ({ default: m.HmdCalibView })));
const LogsView = React.lazy(() => import('./views/LogsView').then(m => ({ default: m.LogsView })));
const RfView = React.lazy(() => import('./views/RfView').then(m => ({ default: m.RfView })));
const VrOverlayView = React.lazy(() => import('./views/VrOverlayView').then(m => ({ default: m.VrOverlayView })));

const MemoRfView = React.memo(RfView);
const MemoFirmwareView = React.memo(FirmwareView);
const MemoLogsView = React.memo(LogsView);
const MemoVrOverlayView = React.memo(VrOverlayView);

type TabId = 'room' | 'calib' | 'face' | 'rf' | 'devices' | 'bases' | 'firmware' | 'logs';
type ThemeMode = 'system' | 'light' | 'dark';

interface ToastItem {
  id: number;
  msg: string;
  err: boolean;
  leaving?: boolean;
}

const MAX_ACTIVE_TOASTS = 4;
const MAX_RENDERED_TOASTS = 5;
const FLASH_CLOSE_BLOCKED_MSG = '正在刷写固件，请等待刷写完成后再关闭窗口';
const FLASH_NAV_BLOCKED_MSG = '正在刷写固件，请等待刷写完成后再切换页面';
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
  { id: 'face', label: '面捕', icon: EyeIcon, beta: true },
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

function hasDiscreteTelemetryChange(prev: TelemetryState | null, next: TelemetryState): boolean {
  if (!prev) return true;
  if (prev.room?.settled !== next.room?.settled || prev.room?.id !== next.room?.id) return true;
  if (
    (prev.devices?.length ?? 0) !== (next.devices?.length ?? 0) ||
    (prev.bases?.length ?? 0) !== (next.bases?.length ?? 0)
  ) {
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
  const oldProfile = getHeadsetProfile(prev);
  const newProfile = getHeadsetProfile(next);
  if (!sameHeadsetProfile(oldProfile, newProfile) ||
      oldProfile?.name !== newProfile?.name || oldProfile?.automatic !== newProfile?.automatic ||
      oldProfile?.moved !== newProfile?.moved || oldProfile?.relearned !== newProfile?.relearned ||
      oldProfile?.error !== newProfile?.error || oldProfile?.layoutError !== newProfile?.layoutError) return true;
  const ps = prev.spaceCalib;
  const ns = next.spaceCalib;
  if (
    ps?.state !== ns?.state ||
    ps?.continuous !== ns?.continuous ||
    ps?.enabled !== ns?.enabled ||
    ps?.hideHeadTracker !== ns?.hideHeadTracker ||
    ps?.needsMultiAxisHint !== ns?.needsMultiAxisHint ||
    ps?.qualityHint !== ns?.qualityHint ||
    ps?.lastError !== ns?.lastError
  ) {
    return true;
  }
  const pf = prev.faceTracking;
  const nf = next.faceTracking;
  if (
    pf?.enabled !== nf?.enabled ||
    pf?.paused !== nf?.paused ||
    pf?.activeSource !== nf?.activeSource ||
    pf?.avatarId !== nf?.avatarId ||
    pf?.vrcftConflict !== nf?.vrcftConflict ||
    pf?.offHeadMuted !== nf?.offHeadMuted ||
    pf?.matchedParams !== nf?.matchedParams ||
    pf?.oscQueryClients !== nf?.oscQueryClients ||
    pf?.picoNativeEyeHooked !== nf?.picoNativeEyeHooked ||
    pf?.picoNativeEyeStreaming !== nf?.picoNativeEyeStreaming ||
    pf?.picoSteamVrEyeInjected !== nf?.picoSteamVrEyeInjected ||
    pf?.picoHookModule !== nf?.picoHookModule ||
    pf?.picoHookDiag !== nf?.picoHookDiag
  ) {
    return true;
  }
  const pbs = prev.settings?.baseStations;
  const nbs = next.settings?.baseStations;
  if (
    Boolean(pbs?.running) !== Boolean(nbs?.running) ||
    Boolean(pbs?.adapter) !== Boolean(nbs?.adapter) ||
    Boolean(pbs?.manage) !== Boolean(nbs?.manage) ||
    Boolean(pbs?.autoPower) !== Boolean(nbs?.autoPower) ||
    pbs?.sleep !== nbs?.sleep ||
    Boolean(pbs?.scanning) !== Boolean(nbs?.scanning) ||
    Boolean(pbs?.waking) !== Boolean(nbs?.waking) ||
    (pbs?.stations?.length ?? 0) !== (nbs?.stations?.length ?? 0)
  ) {
    return true;
  }
  return false;
}

export function App() {
  const locale = useLocale();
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
        urlTab === 'face' ||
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
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const viewStageRef = useRef<HTMLDivElement | null>(null);
  const viewStageAnimRef = useRef<Animation | null>(null);
  const compositorResyncRafRef = useRef<number | null>(null);
  const compositorResyncRaf2Ref = useRef<number | null>(null);
  const compositorResyncLastAtRef = useRef<number>(0);
  const compositorResyncPendingModeRef = useRef<'soft' | 'hard' | null>(null);
  const prevRenderedTabRef = useRef<TabId>('room');
  const viewMountedRef = useRef(false);

  // Force WebView2/Chromium to rebuild <main>'s GPU scroll compositor layer & hit-test data
  // after window restore, display/GPU context switch, or focus handoff, preventing the
  // "header clickable while <main> content is dead / no pointer cursor" desync.
  const resyncMainCompositor = useCallback((mode: 'soft' | 'hard' = 'soft') => {
    if (isOverlayModeRef.current || document.hidden) return;
    const now = performance.now();
    if (
      mode === 'soft' &&
      compositorResyncPendingModeRef.current === 'hard'
    ) {
      return;
    }
    if (
      mode === 'soft' &&
      now - compositorResyncLastAtRef.current < 180
    ) {
      return;
    }
    compositorResyncLastAtRef.current = now;
    compositorResyncPendingModeRef.current = mode;

    if (compositorResyncRafRef.current !== null) {
      window.cancelAnimationFrame(compositorResyncRafRef.current);
      compositorResyncRafRef.current = null;
    }
    if (compositorResyncRaf2Ref.current !== null) {
      window.cancelAnimationFrame(compositorResyncRaf2Ref.current);
      compositorResyncRaf2Ref.current = null;
    }

    const mainEl = mainScrollRef.current;
    if (mainEl) {
      mainEl.style.overflowY = '';
      mainEl.style.transform = '';
    }

    compositorResyncRafRef.current = window.requestAnimationFrame(() => {
      compositorResyncRafRef.current = null;
      const el = mainScrollRef.current;
      const stage = viewStageRef.current;
      if (viewStageAnimRef.current) {
        viewStageAnimRef.current.cancel();
        viewStageAnimRef.current = null;
      }
      if (stage) {
        stage.style.transform = '';
        stage.style.opacity = '';
      }
      if (!el || document.hidden) {
        compositorResyncPendingModeRef.current = null;
        return;
      }

      const savedTop = el.scrollTop;
      const savedLeft = el.scrollLeft;
      const useOverflowTearDown = mode === 'hard' && savedTop === 0 && savedLeft === 0;

      if (useOverflowTearDown) {
        el.style.overflowY = 'clip';
      }
      el.style.transform = 'translateZ(0)';
      if (mode === 'hard' && savedTop > 0) {
        el.scrollTop = savedTop > 1 ? savedTop - 1 : savedTop + 1;
      }
      // Flush Blink style/layout so frame N commits a distinct compositor layer state.
      void el.offsetHeight;

      compositorResyncRaf2Ref.current = window.requestAnimationFrame(() => {
        compositorResyncRaf2Ref.current = null;
        compositorResyncPendingModeRef.current = null;
        const el2 = mainScrollRef.current;
        if (!el2) return;
        el2.style.overflowY = '';
        el2.style.transform = '';
        void el2.offsetHeight;
        if (el2.scrollTop !== savedTop) el2.scrollTop = savedTop;
        if (el2.scrollLeft !== savedLeft) el2.scrollLeft = savedLeft;
      });
    });
  }, []);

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
    if (isOverlayModeRef.current) return;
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
  const bridgeLoadedRef = useRef<boolean | null>(null);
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
  const [survey] = useState(() => new CoverageSurvey());
  const { liveState, setLiveState, visibleBases, health } = useDesktopTelemetry();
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
    const effectiveDark = isOverlayMode || isDark;
    document.documentElement.classList.toggle('dark', effectiveDark);
    document.documentElement.dataset.theme = effectiveDark ? 'dark' : 'light';
    applyHmdThemeVariables(effectiveHmdArtId, effectiveDark);
  }, [effectiveHmdArtId, isDark, isOverlayMode]);

  const [liveLogs, setLiveLogs] = useState<TelemetryLog[]>([]);
  const pendingLogsRef = useRef<TelemetryLog[]>([]);
  const logFlushTimerRef = useRef<number | null>(null);

  const [dongles, setDongles] = useState<BridgeDongle[] | null>(null);
  const [wiredPair, setWiredPair] = useState<string[]>([]);
  const [selectedDongleSerial, setSelectedDongleSerial] = useState('');
  const reportedDongles = useMemo(
    () => mergeDonglesWithTelemetry(dongles ?? [], liveState),
    [dongles, liveState],
  );
  const fastRfPollRef = useRef(false);
  fastRfPollRef.current = activeTab === 'rf' && !!dongles?.some((d) => Boolean(d?.diag?.active));

  const [firmwareRoute, setFirmwareRoute] = useState<FirmwareRoute>();
  const [guideRoute, setGuideRoute] = useState<FirmwareRoute>();
  const consumeFirmwareRoute = useCallback(() => setFirmwareRoute(undefined), []);
  const [devicesAction, setDevicesAction] = useState<DevicesActionRequest | null>(null);
  const devicesActionSeqRef = useRef(1);
  const consumeDevicesAction = useCallback(() => setDevicesAction(null), []);
  const flashSourcesRef = useRef({
    modal: false,
    guide: false,
    firmware: false,
    deviceType: false,
    backend: false,
  });
  const flashVerifyPendingRef = useRef(false);
  const flashVerifySeqRef = useRef(0);
  const appDisposedRef = useRef(false);
  const toastFnRef = useRef<(msg: string, err?: boolean) => void>(() => {});
  const pushLocalLogFnRef = useRef<(level: string, text: string) => void>(() => {});
  const refreshDonglesFnRef = useRef<() => Promise<void>>(async () => {});
  const isFlashingRef = useRef(false);
  const [isFlashing, setIsFlashing] = useState(false);
  const [bgFlashJob, setBgFlashJob] = useState<JobStatus | null>(null);
  const flashModalOpenRef = useRef(false);

  const syncGlobalFlashing = useCallback(() => {
    const s = flashSourcesRef.current;
    const next =
      s.modal ||
      s.guide ||
      s.firmware ||
      s.deviceType ||
      s.backend ||
      flashVerifyPendingRef.current;
    if (next !== isFlashingRef.current) {
      isFlashingRef.current = next;
      setIsFlashing(next);
      void setFlashGuard(next);
    }
  }, []);

  const verifyBackendFlashStatus = useCallback(
    async (holdGuardDuringCheck: boolean) => {
      if (appDisposedRef.current) return;
      if (bridgeLoadedRef.current === false && !hardwareJobs.busy) {
        // No native bridge was loaded in this process, so a rejected scan cannot have started a job.
        syncGlobalFlashing();
        return;
      }
      const seq = ++flashVerifySeqRef.current;
      let refreshAfterJob = false;
      const current = () => !appDisposedRef.current && seq === flashVerifySeqRef.current;
      if (holdGuardDuringCheck) {
        flashVerifyPendingRef.current = true;
        syncGlobalFlashing();
      }
      try {
        const finished = await hardwareJobs.observe((progress) => {
          if (!current()) return;
          const s = flashSourcesRef.current;
          if (s.modal || s.guide || s.firmware || s.deviceType) return;
          s.backend = true;
          flashVerifyPendingRef.current = false;
          setBgFlashJob(progress);
          syncGlobalFlashing();
        });
        if (!current() || !finished) return;
        const message = finished.ok
          ? finished.statusText || '后台固件刷写已完成'
          : finished.error || finished.statusText || '后台固件刷写失败';
        toastFnRef.current(message, !finished.ok);
        pushLocalLogFnRef.current(finished.ok ? 'info' : 'error', message);
        refreshAfterJob = activeTabRef.current === 'devices' || activeTabRef.current === 'rf';
      } catch (err) {
        if (!current()) return;
        const message = err instanceof Error ? err.message : String(err);
        pushLocalLogFnRef.current('error', message);
        toastFnRef.current(message, true);
      } finally {
        if (current()) {
          flashVerifyPendingRef.current = false;
          flashSourcesRef.current.backend = false;
          setBgFlashJob(null);
          syncGlobalFlashing();
          if (refreshAfterJob) void refreshDonglesFnRef.current();
        }
      }
    },
    [syncGlobalFlashing],
  );

  const setFlashSource = useCallback(
    (source: 'modal' | 'guide' | 'firmware' | 'deviceType', active: boolean) => {
      if (flashSourcesRef.current[source] === active) return;
      const prev = flashSourcesRef.current;
      const wasAnyUiActive = prev.modal || prev.guide || prev.firmware || prev.deviceType;
      flashSourcesRef.current[source] = active;
      const cur = flashSourcesRef.current;
      const isAnyUiActive = cur.modal || cur.guide || cur.firmware || cur.deviceType;

      if (active) {
        syncGlobalFlashing();
        return;
      }

      if (wasAnyUiActive && !isAnyUiActive && !flashSourcesRef.current.backend) {
        void verifyBackendFlashStatus(true);
        return;
      }

      syncGlobalFlashing();
    },
    [syncGlobalFlashing, verifyBackendFlashStatus],
  );

  const handleViewErrorBoundary = useCallback(() => {
    const s = flashSourcesRef.current;
    const hadViewFlash = s.modal || s.firmware || s.deviceType;
    s.modal = false;
    s.firmware = false;
    s.deviceType = false;
    flashModalOpenRef.current = false;
    if (hadViewFlash && !s.guide && !s.backend) {
      void verifyBackendFlashStatus(true);
    } else {
      syncGlobalFlashing();
    }
  }, [syncGlobalFlashing, verifyBackendFlashStatus]);

  const handleFlashModalStateChange = useCallback(
    (st: { open: boolean; running: boolean }) => {
      flashModalOpenRef.current = st.open;
      setFlashSource('modal', st.running);
    },
    [setFlashSource],
  );
  const handleGuideFlashBusyChange = useCallback(
    (busy: boolean) => setFlashSource('guide', busy),
    [setFlashSource],
  );
  const handleFirmwareFlashBusyChange = useCallback(
    (busy: boolean) => setFlashSource('firmware', busy),
    [setFlashSource],
  );
  const handleDeviceTypeFlashBusyChange = useCallback(
    (busy: boolean) => setFlashSource('deviceType', busy),
    [setFlashSource],
  );

  useEffect(() => {
    appDisposedRef.current = false;
    return () => {
      appDisposedRef.current = true;
      flashVerifySeqRef.current += 1;
      const release = () => {
        if (appDisposedRef.current && !hardwareJobs.busy) void setFlashGuard(false);
      };
      if (hardwareJobs.busy) void hardwareJobs.observe(() => {}).then(release, release);
      else release();
    };
  }, []);

  useEffect(() => {
    if (!isFlashing) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = FLASH_CLOSE_BLOCKED_MSG;
      return FLASH_CLOSE_BLOCKED_MSG;
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [isFlashing]);
  const queueDevicesAction = useCallback(
    (
      kind: DevicesActionRequest['kind'],
      opts?: {
        prefer?: DevicesActionRequest['prefer'];
        targetDevice?: string;
        boardId?: number;
      },
    ) => {
      const id = devicesActionSeqRef.current++;
      setDevicesAction({
        id,
        kind,
        prefer: opts?.prefer,
        targetDevice: opts?.targetDevice,
        boardId: opts?.boardId,
      });
    },
    [],
  );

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
  const [firstRunGuide, setFirstRunGuide] = useState(false);
  const guideOfferedRef = useRef(false);
  const guideOpenRef = useRef(false);
  guideOpenRef.current = guideOpen;
  const [guideTriggerEl, setGuideTriggerEl] = useState<HTMLElement | null>(null);
  const [guideInitialStep, setGuideInitialStep] = useState<GuideStepId | undefined>(undefined);

  // Per-call in-flight guards to prevent overlapping blocking bridge polls on the Tokio pool
  const donglePollInFlightRef = useRef<Promise<void> | null>(null);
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
    (msg: string, err = false, durationMs = 4000) => {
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
      }, durationMs);
      toastAutoTimersRef.current.set(id, autoTimer);
    },
    [dismissToast, finalizeRemoveToast],
  );
  toastFnRef.current = toast;

  const pushLocalLog = useCallback((level: string, text: string) => {
    appendDiagnosticMessages([{ level, text }]);
    setLiveLogs((prev) => [
      ...prev.slice(-599),
      { type: 'log', t: Date.now() / 1000, level, serial: 'XJBHouse', text },
    ]);
  }, []);
  pushLocalLogFnRef.current = pushLocalLog;

  const pushLocalLogsBatch = useCallback(
    (entries: Array<{ level: string; text: string }>) => {
      if (!entries || entries.length === 0) return;
      const nowSec = Date.now() / 1000;
      const items: TelemetryLog[] = [];
      for (const entry of entries) {
        const line = (entry?.text ?? '').trim();
        if (!line) continue;
        items.push({
          type: 'log',
          t: nowSec,
          level: entry.level || 'info',
          serial: 'XJBHouse',
          text: line,
        });
      }
      if (items.length === 0) return;
      appendDiagnosticMessages(items.map(item => ({ level: item.level, text: item.text })));
      setLiveLogs((prev) => {
        const combined = [...prev, ...items];
        return combined.length > 600 ? combined.slice(-600) : combined;
      });
    },
    [],
  );

  const driver = useDriverMaintenance(appInfo?.version, toast, pushLocalLog);
  const {
    installerStatus, refreshInstallerStatus, refreshInstallerStatusVoid, steamvrRunning, setSteamvrRunning,
    checkDriverAfterStartup, isDriverReplaced, isDriverOutdated,
    replacedBannerDismissed, outdatedBannerDismissed, setReplacedBannerDismissed, setOutdatedBannerDismissed,
    cleanAppVersion,
  } = driver;

  // Global External SpaceCalibrator & Face-Tracking Conflict State (unified into GlobalNoticeBar)
  const [extSpaceStatus, setExtSpaceStatus] = useState<ExternalSpaceCalibStatus | null>(null);
  const [savedSpaceEnabled, setSavedSpaceEnabled] = useState(true);
  const [togglingExtSpace, setTogglingExtSpace] = useState(false);
  const [extConflictDismissed, setExtConflictDismissed] = useState(false);
  const prevExtConflictRef = useRef(false);
  const extSpacePollInFlightRef = useRef<Promise<void> | null>(null);

  const [vrcftConflictDismissed, setVrcftConflictDismissed] = useState(false);
  const prevVrcftConflictRef = useRef(false);
  const [dismissedFaceError, setDismissedFaceError] = useState('');
  const [pausingFaceConflict, setPausingFaceConflict] = useState(false);

  const refreshExtSpaceStatus = useCallback(async () => {
    if (isOverlayModeRef.current || isFlashingRef.current) return;
    if (extSpacePollInFlightRef.current) return extSpacePollInFlightRef.current;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const [extRes, cfgRes] = await Promise.allSettled([
          callBridge<ExternalSpaceCalibStatus>('spacecalib.external_status'),
          callBridge<SavedSpaceCalibConfig>('spacecalib.get_saved_config'),
        ]);
        if (appDisposedRef.current) return;
        if (
          extRes.status === 'fulfilled' &&
          extRes.value &&
          typeof extRes.value.installed === 'boolean'
        ) {
          setExtSpaceStatus(extRes.value);
        }
        if (
          cfgRes.status === 'fulfilled' &&
          cfgRes.value &&
          typeof cfgRes.value.enabled === 'boolean'
        ) {
          setSavedSpaceEnabled(cfgRes.value.enabled);
        }
      } catch {
        // Ignore before bridge is ready
      } finally {
        if (extSpacePollInFlightRef.current === task) {
          extSpacePollInFlightRef.current = null;
        }
      }
    })();
    extSpacePollInFlightRef.current = task;
    return task;
  }, []);

  useEffect(() => {
    if (isOverlayMode || hudWindowMode !== 'normal') return;
    void refreshExtSpaceStatus();
    const id = window.setInterval(() => {
      if (!document.hidden && !isFlashingRef.current) {
        void refreshExtSpaceStatus();
      }
    }, 15000);
    const onFocus = () => {
      if (!document.hidden && !isFlashingRef.current) {
        void refreshExtSpaceStatus();
      }
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
    };
  }, [isOverlayMode, hudWindowMode, telemetryConnected, refreshExtSpaceStatus]);

  const handleSetExternalSpaceEnabled = useCallback(
    async (enable: boolean) => {
      if (togglingExtSpace) return;
      setTogglingExtSpace(true);
      try {
        const res = await setExternalSpaceCalibEnabled(telemetryConnected, enable);
        await refreshExtSpaceStatus();
        const notice = formatExternalSpaceCalibToast(enable, res);
        toast(notice.message, notice.isError);
      } catch (e) {
        toast(`操作外部 SpaceCalibrator 失败: ${String(e)}`, true);
      } finally {
        setTogglingExtSpace(false);
      }
    },
    [refreshExtSpaceStatus, telemetryConnected, toast, togglingExtSpace],
  );

  const effectiveSpaceEnabled =
    telemetryConnected && liveState?.spaceCalib
      ? Boolean(liveState.spaceCalib.enabled)
      : savedSpaceEnabled;
  const extConflictActive = Boolean(
    effectiveSpaceEnabled && isExternalSpaceCalibConflicting(extSpaceStatus),
  );

  useEffect(() => {
    const prev = prevExtConflictRef.current;
    prevExtConflictRef.current = extConflictActive;
    if (!prev && extConflictActive) {
      setExtConflictDismissed(false);
    }
  }, [extConflictActive]);

  const liveFt = telemetryConnected ? liveState?.faceTracking : undefined;
  const vrcftConflictActive = Boolean(
    liveFt?.enabled && !liveFt?.paused && !liveFt?.config?.paused && liveFt?.vrcftConflict,
  );
  const facePortError =
    liveFt?.enabled && liveFt?.lastError ? liveFt.lastError.trim() : '';

  useEffect(() => {
    const prev = prevVrcftConflictRef.current;
    prevVrcftConflictRef.current = vrcftConflictActive;
    if (!prev && vrcftConflictActive) {
      setVrcftConflictDismissed(false);
    }
  }, [vrcftConflictActive]);

  const handlePauseFaceForVrcft = useCallback(async () => {
    if (pausingFaceConflict) return;
    setPausingFaceConflict(true);
    try {
      await sendFaceTrackingUpdate(telemetryConnected, { action: 'set_paused', paused: true });
      toast('已暂停内置 OSC 表情输出');
    } catch (e) {
      toast(`暂停面捕失败: ${String(e)}`, true);
    } finally {
      setPausingFaceConflict(false);
    }
  }, [pausingFaceConflict, telemetryConnected, toast]);

  const dongleCountRef = useRef(0);
  dongleCountRef.current = dongles?.length ?? 0;
  const selectedDongleSerialRef = useRef(selectedDongleSerial);
  selectedDongleSerialRef.current = selectedDongleSerial;

  useReportNotice(liveState?.settings, toast);
  const headset = telemetryConnected ? getHeadsetProfile(liveState) : undefined;
  const headsetKey = headset ? headset.token + '/' + headset.connected : 'unbound';
  const notifiedRelearn = useRef('');
  useEffect(() => {
    if (headset?.connected && headset.relearned) {
      const key = headset.token + '/' + headset.relearned;
      if (key !== notifiedRelearn.current) {
        notifiedRelearn.current = key;
        toast(tr('已备份并开始重学当前房间。可从房间视图恢复上次备份。'));
      }
    }
  }, [headset?.connected, headset?.token, headset?.relearned, toast]);

  const refreshDongles = useCallback(async (): Promise<void> => {
    if (isFlashingRef.current) {
      return;
    }
    if (donglePollInFlightRef.current) {
      return donglePollInFlightRef.current;
    }
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const res = await callBridge<{ dongles: BridgeDongle[]; wiredPair?: string[]; paused?: boolean }>('dongles.snapshot', {
          ensureActive: true,
          driverOnline: prevTelemetryConnectedRef.current,
        });
        const list = res.dongles ?? [];
        setDongles(res.paused ? null : list);
        setWiredPair((res.wiredPair ?? []).filter(Boolean));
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
  refreshDonglesFnRef.current = refreshDongles;
  const pairing = useDoormanPairing(
    { dongles: reportedDongles, wiredPair, driver: telemetryConnected, blocked: isFlashing },
    isFlashingRef, refreshDongles, toast,
  );
  const effectiveDongles = pairing.dongles;

  const openGuide = useCallback((triggerEl?: HTMLElement | null, step?: GuideStepId, route?: FirmwareRoute) => {
    if (isFlashingRef.current) {
      toast(FLASH_NAV_BLOCKED_MSG, true);
      return;
    }
    guideOfferedRef.current = true;
    setFirstRunGuide(false);
    setGuideRoute(route);
    setGuideTriggerEl(triggerEl ?? null);
    setGuideInitialStep(step);
    guideOpenRef.current = true;
    setGuideOpen(true);
  }, [toast]);

  const handleCloseGuide = useCallback(
    (reason: GuideExit) => {
      if (flashSourcesRef.current.guide) {
        toast('正在刷写固件，请等待刷写完成后再关闭向导', true);
        return;
      }
      if (!rememberGuideExit(reason)) {
        toast('无法保存向导偏好，仍可通过右上角「向导」手动打开', true);
      } else if (reason === 'remind') {
        toast('下次正常启动 XJBHouse 时将自动打开配置向导');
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
    [refreshInstallerStatus, refreshDongles, toast],
  );

  const switchTab = useCallback(
    async (next: TabId) => {
      const prev = activeTabRef.current;
      if (isFlashingRef.current && next !== prev) {
        toast(FLASH_NAV_BLOCKED_MSG, true);
        return;
      }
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
        if (!isFlashingRef.current && !flashModalOpenRef.current) {
          await refreshDongles();
        }
        window.setTimeout(() => {
          if (
            !guideOpenRef.current &&
            !isFlashingRef.current &&
            !flashModalOpenRef.current &&
            (activeTabRef.current === 'rf' || activeTabRef.current === 'devices')
          ) {
            void refreshDongles();
          }
        }, 280);
        window.setTimeout(() => {
          if (
            !guideOpenRef.current &&
            !isFlashingRef.current &&
            !flashModalOpenRef.current &&
            (activeTabRef.current === 'rf' || activeTabRef.current === 'devices')
          ) {
            void refreshDongles();
          }
        }, 650);
      } else if (next === 'firmware') {
        if (!isFlashingRef.current) {
          await refreshInstallerStatus();
        }
      }
    },
    [refreshDongles, refreshInstallerStatus, toast],
  );

  const handleGuideNavigateTab = useCallback(
    (tab: TabId, fwSubTab?: FwSubTab) => {
      if (fwSubTab) {
        const route: FirmwareRoute = { subTab: fwSubTab };
        if (isDevicesFirmwareRoute(route)) {
          const act = buildDevicesActionFromRoute(route, devicesActionSeqRef.current++);
          if (act) setDevicesAction(act);
          void switchTab('devices');
          return;
        }
        setFirmwareRoute(route);
      }
      void switchTab(tab);
    },
    [switchTab],
  );

  const handleOpenDongleFirmware = useCallback(() => {
    queueDevicesAction('auto-update', {
      prefer: 'dongle',
      targetDevice: selectedDongleSerialRef.current || undefined,
    });
    void switchTab('devices');
  }, [queueDevicesAction, switchTab]);

  const handleClearLogs = useCallback(() => {
    pendingLogsRef.current = [];
    setLiveLogs([]);
  }, []);

  useEffect(() => {
    let disposed = false;
    const unsubs: Array<() => void> = [];
    const registerUnsub = (fn: () => void) => {
      if (disposed) {
        try {
          fn();
        } catch {
          // ignore
        }
      } else {
        unsubs.push(fn);
      }
    };

    void (async () => {
      try {
        const info = await getAppInfo();
        if (disposed) return;
        bridgeLoadedRef.current = info.bridge_loaded;
        setAppInfo(info);
        setVrOverlayVisible(info.vr_overlay_visible);

        const rollbackErr = info.launch.ota_rollback_error?.trim();
        if (rollbackErr && !info.launch.overlay_mode && !isUrlOverlayMode) {
          const brief = rollbackErr.length > 120 ? `${rollbackErr.slice(0, 120)}…` : rollbackErr;
          toast(`上次更新未完成，${brief}`, true, 8000);
          pushLocalLog('error', `上次更新未完成，${rollbackErr}`);
        }

        if (!info.launch.overlay_mode && !isUrlOverlayMode) {
          void syncDesktopLocale().catch(console.warn);
          // Only check for an existing hardware job. Driver discovery and telemetry
          // can fail or stall independently and are not evidence of a completed guide.
          const jobCheck = info.bridge_loaded ? verifyBackendFlashStatus(false) : Promise.resolve();
          const urlTab = new URLSearchParams(window.location.search).get('tab');
          if (shouldOfferGuide(info.launch, urlTab, guidePreference())) {
            void jobCheck.then(() => {
              if (disposed || guideOfferedRef.current || hudWindowModeRef.current !== 'normal' ||
                  activeTabRef.current !== 'room' || flashModalOpenRef.current ||
                  isFlashingRef.current || hardwareJobs.busy) return;
              openGuide(undefined, 'hello');
              setFirstRunGuide(true);
            });
          }
          void checkDriverAfterStartup(info);
        }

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
        if (disposed) return;
        prevTelemetryConnectedRef.current = snap.connected;
        setTelemetryConnected(snap.connected);
        latestLiveStateRef.current = snap.state;
        lastCommittedStateRef.current = snap.state;
        lastStateCommitAtRef.current = performance.now();
        setLiveState(snap.state);
        setLiveLogs(snap.logs ?? []);
        telemetryListenersRef.current.forEach((cb) => cb());

        registerUnsub(
          await onEvent<{ reason?: string }>('xjb://close-blocked-flashing', () => {
            if (disposed) return;
            toast(FLASH_CLOSE_BLOCKED_MSG, true);
          }),
        );

        registerUnsub(
          await onEvent<{ connected: boolean }>('xjb://telemetry-status', (p) => {
            if (disposed) return;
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
              survey.clear();
              setLiveState(null);
              telemetryListenersRef.current.forEach((cb) => cb());
              if (wasConnected) {
                resyncMainCompositor('soft');
              }
              if (!isFlashingRef.current) {
                void refreshInstallerStatus();
              }
            } else if (!wasConnected) {
              setSteamvrRunning(true);
              resyncMainCompositor('soft');
              if (!isFlashingRef.current) {
                void refreshInstallerStatus();
              }
              const now = Date.now();
              if (
                !isOverlayModeRef.current &&
                !otaInfoRef.current?.hasUpdate &&
                (lastOtaCheckAtRef.current === 0 || now - lastOtaCheckAtRef.current > 600_000)
              ) {
                lastOtaCheckAtRef.current = now;
                void checkAppUpdate('auto')
                  .then((res) => {
                    if (!disposed && res && !res.error) {
                      otaInfoRef.current = res;
                      setOtaInfo(res);
                    }
                  })
                  .catch(() => {});
              }
            }
          }),
        );

        registerUnsub(
          await onEvent<OtaCheckResult>('xjb://ota-update', (res) => {
            if (disposed) return;
            if (res && !res.error) {
              lastOtaCheckAtRef.current = Date.now();
              otaInfoRef.current = res;
              setOtaInfo(res);
            }
          }),
        );

        registerUnsub(
          await onEvent<{ tab?: string }>('xjb://open-tab', (p) => {
            if (disposed) return;
            if (isFlashingRef.current) {
              toast(FLASH_NAV_BLOCKED_MSG, true);
              return;
            }
            const raw = (p?.tab || '').toLowerCase();
            const fw = parseFirmwareRoute(raw);
            if (fw) {
              if (isDevicesFirmwareRoute(fw)) {
                const act = buildDevicesActionFromRoute(fw, devicesActionSeqRef.current++);
                if (act) setDevicesAction(act);
                void switchTab('devices');
                return;
              }
              setFirmwareRoute(fw);
              void switchTab('firmware');
              return;
            }
            if (
              raw === 'guide:dongle' ||
              raw === 'update-dongles' ||
              raw === 'update-dongle' ||
              raw === 'update'
            ) {
              queueDevicesAction('auto-update', { prefer: 'dongle' });
              void switchTab('devices');
              return;
            }
            const nextTab = raw as TabId | undefined;
            if (nextTab && NAV_ITEMS.some((item) => item.id === nextTab)) {
              void switchTab(nextTab);
            }
          }),
        );

        registerUnsub(
          await onEvent<{ dongle?: string; shortId?: string; avgLoss?: number }>(
            'xjb://rf-interference',
            (ev) => {
              if (disposed || isOverlayModeRef.current) return;
              const id = ev?.shortId || ev?.dongle || 'Doorman';
              const loss =
                typeof ev?.avgLoss === 'number' && Number.isFinite(ev.avgLoss)
                  ? ev.avgLoss.toFixed(0)
                  : '20+';
              toast(`接收器 ${id} 丢包 ${loss}%，可能有无线干扰。请将接收器移远，避开路由器和 USB 3.0 接口`, true);
              pushLocalLog(
                'warn',
                `Doorman 接收器 ${id} 可能受到 2.4 GHz 干扰（信号强时平均丢包 ${loss}%），建议移离路由器、USB 3.0 接口或无线音箱`,
              );
            },
          ),
        );

        registerUnsub(
          await onEvent<unknown>('xjb://driver-replaced', () => {
            if (disposed || isFlashingRef.current) return;
            void refreshInstallerStatus();
          }),
        );

        registerUnsub(
          await onEvent<{ visible: boolean }>('xjb://ui-visibility', (payload) => {
            if (disposed || isOverlayModeRef.current) return;
            const wasHidden = document.documentElement.dataset.xjbHidden === '1';
            const nextVisible = Boolean(payload?.visible);
            document.documentElement.dataset.xjbHidden = nextVisible ? '0' : '1';
            if (wasHidden && nextVisible) {
              resyncMainCompositor('hard');
            }
          }),
        );

        registerUnsub(
          await onEvent<{ reason?: string }>('xjb://compositor-resync', () => {
            if (disposed || isOverlayModeRef.current) return;
            resyncMainCompositor('hard');
          }),
        );

        registerUnsub(
          await onEvent<TelemetryState>('xjb://telemetry-state', (st) => {
            if (disposed) return;
            if (getHeadsetProfile(latestLiveStateRef.current)?.token !== getHeadsetProfile(st)?.token) {
              survey.clear();
              survey.recording = false;
              survey.probe = '';
            }
            latestLiveStateRef.current = st;
            // An explicitly started walk can continue with the window minimized.
            if (survey.recording) survey.sample(st, survey.probe, true);
            if (!prevTelemetryConnectedRef.current) {
              prevTelemetryConnectedRef.current = true;
              setTelemetryConnected(true);
              setSteamvrRunning(true);
            }

            // Feed 20Hz direct canvas subscribers (RoomView 3D / VrOverlayView / FaceView) with zero React tree re-render
            telemetryListenersRef.current.forEach((cb) => cb());

            // In --overlay mode VrOverlayView manages its own visibility-gated throttled state;
            // skipping root setLiveState prevents 5 Hz idle re-renders when Dashboard is closed.
            if (document.hidden || isOverlayModeRef.current) return;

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
                if (disposed || document.hidden) return;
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

        registerUnsub(
          await onEvent<TelemetryLog>('xjb://telemetry-log', (lg) => {
            if (disposed) return;
            const buf = pendingLogsRef.current;
            buf.push(lg);
            if (buf.length > 600) {
              buf.splice(0, buf.length - 600);
            }
            if (document.hidden) return;
            if (logFlushTimerRef.current === null) {
              logFlushTimerRef.current = window.setTimeout(() => {
                logFlushTimerRef.current = null;
                if (disposed || pendingLogsRef.current.length === 0) return;
                const batch = pendingLogsRef.current.splice(0);
                setLiveLogs((prev) => {
                  const combined = [...prev, ...batch];
                  return combined.length > 600 ? combined.slice(-600) : combined;
                });
              }, 250);
            }
          }),
        );

        registerUnsub(
          await onEvent<{ ok?: boolean; error?: string }>('xjb://telemetry-reply', (rep) => {
            if (disposed || isOverlayModeRef.current) return;
            if (rep && rep.ok === false && rep.error) {
              toast(`驱动拒绝指令: ${rep.error}`, true);
            }
          }),
        );

        registerUnsub(
          await onEvent<{ visible: boolean }>('xjb://vr-visibility', (v) => {
            if (disposed) return;
            setVrOverlayVisible(v.visible);
          }),
        );

        registerUnsub(
          await onEvent<VrInputEvent | VrInputEvent[]>('xjb://vr-input', (payload) => {
            if (disposed || isOverlayModeRef.current) return;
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

        if (disposed || info.launch.overlay_mode || isUrlOverlayMode) {
          return;
        }

        if (hudWindowModeRef.current !== 'normal') {
          void refreshDongles();
        }

        const deepLink = (info.launch.deep_link_url || '').toLowerCase();
        const targetDevice = info.launch.target_device || undefined;
        const page = (info.launch.initial_page || info.launch.open_tab || '').toLowerCase();
        const isUpdateDeepLink =
          deepLink.includes('update-dongle') ||
          deepLink.includes('openhouse://update') ||
          page === 'guide:dongle' ||
          page === 'update-dongles' ||
          page === 'update-dongle' ||
          page === 'update';
        if (isUpdateDeepLink) {
          queueDevicesAction('auto-update', { prefer: 'dongle', targetDevice });
          await switchTab('devices');
        } else if (page === 'guide' || page.startsWith('guide:')) {
          const rawStep = page.split(':')[1] as GuideStepId | undefined;
          openGuide(undefined, rawStep && GUIDE_STEP_SET.has(rawStep) ? rawStep : 'hello');
        } else if (page === 'installer' || page === 'firmware' || page.startsWith('firmware:')) {
          const fw = parseFirmwareRoute(page);
          if (fw && isDevicesFirmwareRoute(fw)) {
            const act = buildDevicesActionFromRoute(fw, devicesActionSeqRef.current++, targetDevice);
            if (act) setDevicesAction(act);
            await switchTab('devices');
          } else {
            setFirmwareRoute(fw);
            await switchTab('firmware');
          }
        } else if (page === 'rf' || page === 'dongle' || page === 'rf:scan') {
          await switchTab('rf');
          if (page === 'rf:scan') {
            window.setTimeout(async () => {
              if (disposed || isFlashingRef.current) return;
              if (prevTelemetryConnectedRef.current) {
                toast('SteamVR 追踪运行中，已跳过 2.4GHz 射频扫描以避免打断游戏追踪', true);
                return;
              }
              try {
                const snap = await callBridge<{ dongles: BridgeDongle[] }>('dongles.snapshot', {
                  ensureActive: true,
                  driverOnline: prevTelemetryConnectedRef.current,
                });
                const first = snap.dongles?.[0];
                if (first && !disposed && !prevTelemetryConnectedRef.current) {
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
        } else if (page === 'face' || page === 'facetracking') {
          await switchTab('face');
        } else if (page === 'devices') {
          await switchTab('devices');
        } else if (page === 'bases' || page === 'logs') {
          await switchTab(page);
        }
      } catch (err) {
        console.error('[XJBHouse App startup]', err);
        appendDiagnosticMessages([{level:'error',text:'App startup: '+String(err)}]);
      }
    })();

    let tickCount = 0;
    const pollId = window.setInterval(() => {
      tickCount += 1;
      // Pause background polling in VR overlay mode, while onboarding wizard or any flash job is active, or when hidden
      if (
        isOverlayModeRef.current ||
        guideOpenRef.current ||
        isFlashingRef.current ||
        document.hidden
      ) {
        return;
      }
      const cur = activeTabRef.current;
      const driverOnline = prevTelemetryConnectedRef.current;
      if (cur === 'rf' && fastRfPollRef.current) {
        // High-frequency ~5 Hz live RF spectrum + continuous waterfall polling
        void refreshDongles();
      } else if (!flashModalOpenRef.current) {
        if (cur === 'rf') {
          if (tickCount % 6 === 0) void refreshDongles();
        } else if (cur === 'devices') {
          // While SteamVR driver is online, live telemetry already updates tracker/receiver state:
          // relax bridge control-only polling from 1.2 s to 4.0 s to avoid USB contention.
          if (tickCount % (driverOnline ? 20 : 6) === 0) void refreshDongles();
        } else if (hudWindowModeRef.current !== 'normal') {
          // Mini HUD only needs an initial dongle slot list while driver is online; afterwards
          // live battery/tracking status flows directly from TCP telemetry without touching USB HID.
          if ((!driverOnline || dongleCountRef.current === 0) && tickCount % 6 === 0) {
            void refreshDongles();
          }
        }
      }
      // When 36840 telemetry TCP is connected, vrserver & our driver are demonstrably live:
      // skip Win32 process snapshot polling except when actively inspecting the Firmware tab.
      if (tickCount % 22 === 0) {
        if (!flashModalOpenRef.current && (!prevTelemetryConnectedRef.current || cur === 'firmware')) {
          void refreshInstallerStatus();
        }
      }
    }, 200);

    const flushDeferredOnVisible = (ev?: Event) => {
      const wasHidden = document.documentElement.dataset.xjbHidden === '1';
      if (!isOverlayModeRef.current) {
        document.documentElement.dataset.xjbHidden = document.hidden ? '1' : '0';
        setUiVisible(!document.hidden);
      }
      if (document.hidden) return;
      if (!isOverlayModeRef.current) {
        if (wasHidden || ev?.type === 'visibilitychange') {
          resyncMainCompositor('hard');
        } else if (ev?.type === 'focus') {
          resyncMainCompositor('soft');
        }
      }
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
        !isFlashingRef.current &&
        !flashModalOpenRef.current &&
        (!prevTelemetryConnectedRef.current || activeTabRef.current === 'firmware')
      ) {
        void refreshInstallerStatus();
      }
    };

    if (!isOverlayModeRef.current) {
      setUiVisible(!document.hidden);
    }
    window.addEventListener('focus', flushDeferredOnVisible);
    document.addEventListener('visibilitychange', flushDeferredOnVisible);

    return () => {
      disposed = true;
      window.clearInterval(pollId);
      if (stateThrottleTimerRef.current !== null) {
        window.clearTimeout(stateThrottleTimerRef.current);
        stateThrottleTimerRef.current = null;
      }
      if (logFlushTimerRef.current !== null) {
        window.clearTimeout(logFlushTimerRef.current);
        logFlushTimerRef.current = null;
      }
      if (compositorResyncRafRef.current !== null) {
        window.cancelAnimationFrame(compositorResyncRafRef.current);
        compositorResyncRafRef.current = null;
      }
      if (compositorResyncRaf2Ref.current !== null) {
        window.cancelAnimationFrame(compositorResyncRaf2Ref.current);
        compositorResyncRaf2Ref.current = null;
      }
      compositorResyncPendingModeRef.current = null;
      if (mainScrollRef.current) {
        mainScrollRef.current.style.overflowY = '';
        mainScrollRef.current.style.transform = '';
      }
      window.removeEventListener('focus', flushDeferredOnVisible);
      document.removeEventListener('visibilitychange', flushDeferredOnVisible);
      unsubs.forEach((fn) => {
        try {
          fn();
        } catch {
          // ignore
        }
      });
    };
  }, [isUrlOverlayMode, refreshDongles, refreshInstallerStatus, checkDriverAfterStartup, openGuide, switchTab, toast, pushLocalLog, queueDevicesAction, verifyBackendFlashStatus, resyncMainCompositor]);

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
    toast(`发现 XJBHouse 新版本 ${latest}，可前往「驱动」页查看更新`);
    pushLocalLog('info', `发现 XJBHouse 新版本 ${latest}（可前往「驱动」页查看更新）`);
    void notifyUser({
      title: tr(`发现新版本 ${latest}`),
      body: tr('点击打开「驱动」页查看更新。确认更新后，XJBHouse 会重启。'),
      vrText: tr(`XJBHouse 发现新版本 ${latest}，请在电脑端「驱动」页查看更新`),
      persistent: false,
      dedupeKey: `ota:${latest}`,
      targetTab: 'firmware',
    }).catch(() => {});
  }, [otaInfo, pushLocalLog, toast]);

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
    if (mainScrollRef.current && mainScrollRef.current.scrollTop !== 0) {
      mainScrollRef.current.scrollTop = 0;
    }

    // Never kick off a translate3d WAAPI animation while hidden/minimized (e.g. deep-link restore),
    // which can leave Chromium's scroll compositor transform layer stuck after restore.
    if (document.hidden || document.documentElement.dataset.xjbHidden === '1') {
      stage.style.transform = '';
      stage.style.opacity = '';
      return;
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
      stage.style.transform = '';
      stage.style.opacity = '';
    };
    viewAnim.onfinish = clearViewAnim;
    viewAnim.oncancel = clearViewAnim;
  }, [activeTab, hudWindowMode, locale]);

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
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', onWindowResize);
      navPillAnimRef.current?.cancel();
      navPillAnimRef.current = null;
      themePillAnimRef.current?.cancel();
      themePillAnimRef.current = null;
      viewStageAnimRef.current?.cancel();
      viewStageAnimRef.current = null;
    };
  }, [hudWindowMode]);

  // Clear toast timers only on App unmount (never on Mini-mode toggle so active toasts are not stranded)
  useEffect(() => {
    const autoTimers = toastAutoTimersRef.current;
    const removeTimers = toastRemoveTimersRef.current;
    return () => {
      autoTimers.forEach((id) => window.clearTimeout(id));
      autoTimers.clear();
      removeTimers.forEach((id) => window.clearTimeout(id));
      removeTimers.clear();
    };
  }, []);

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
    void isMainWindowMaximized()
      .then((m) => {
        if (!disposed) setWindowMaximized(m);
      })
      .catch(() => {});
    void onMainWindowMaximizedChange((m) => {
      if (!disposed) setWindowMaximized(m);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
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
      if (isFlashingRef.current && next !== 'normal') {
        toast(FLASH_NAV_BLOCKED_MSG, true);
        return;
      }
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
    [miniAlwaysOnTop, refreshDongles, toast],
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
      <React.Suspense fallback={<div role="status">{tr('正在加载 VR 面板…')}</div>}>
        <MemoVrOverlayView
          telemetryConnected={telemetryConnected}
          initialVisible={vrOverlayVisible}
          isUrlPreview={isUrlOverlayMode}
          accentRgb={activeHmdTheme.rgb}
          appVersion={cleanAppVersion}
          liveStateRef={latestLiveStateRef}
          subscribeTelemetry={subscribeTelemetry}
        />
      </React.Suspense>
    );
  }

  if (hudWindowMode === 'mini' || hudWindowMode === 'silhouette') {
    return (
      <MiniTarkovWindow
        mode={hudWindowMode}
        isDark={isDark}
        dongles={effectiveDongles}
        liveState={liveState}
        alwaysOnTop={miniAlwaysOnTop}
        onSetMode={changeHudWindowMode}
        onToggleAlwaysOnTop={handleToggleMiniAlwaysOnTop}
        onEdgeResize={handleEdgeResize}
      />
    );
  }

  const desktopUi = (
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
        {tr(tabAnnouncement)}
      </div>

      {/* Frameless Top Command Bar (Custom Drag Titlebar) */}
      <header
        onMouseDown={handleHeaderMouseDown}
        className="relative z-20 grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 px-3 pt-3 select-none min-[1120px]:px-6 min-[1440px]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] min-[1440px]:gap-3"
      >
        {/* Left: Optional Dismissed Status Badges (only shown after user collapses notices) */}
        <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          {(() => {
            const pills: Array<{
              key: string;
              label: string;
              tone: 'amber' | 'rose' | 'sky';
              restore: () => void;
            }> = [];

            if (isDriverReplaced && replacedBannerDismissed) {
              pills.push({
                key: 'driver-replaced',
                label: '驱动需修复',
                tone: 'amber',
                restore: () => setReplacedBannerDismissed(false),
              });
            }
            if (isDriverOutdated && outdatedBannerDismissed) {
              pills.push({
                key: 'driver-outdated',
                label: '驱动需更新',
                tone: 'amber',
                restore: () => setOutdatedBannerDismissed(false),
              });
            }
            if (extConflictActive && extConflictDismissed) {
              pills.push({
                key: 'ext-spacecalib',
                label: '校准冲突',
                tone: 'amber',
                restore: () => setExtConflictDismissed(false),
              });
            }
            if (vrcftConflictActive && vrcftConflictDismissed) {
              pills.push({
                key: 'vrcft-conflict',
                label: 'VRCFT 冲突',
                tone: 'amber',
                restore: () => setVrcftConflictDismissed(false),
              });
            }
            if (facePortError && dismissedFaceError === facePortError) {
              pills.push({
                key: 'face-port-error',
                label: '面捕端口异常',
                tone: 'rose',
                restore: () => setDismissedFaceError(''),
              });
            }
            if (otaInfo?.hasUpdate && updateBannerDismissed) {
              pills.push({
                key: 'ota-update',
                label: `新版本 ${otaInfo.latestVersion}`,
                tone: 'sky',
                restore: () => setUpdateBannerDismissed(false),
              });
            }

            if (pills.length === 0) return null;
            if (pills.length === 1) {
              const p = pills[0];
              return (
                <HBadge key={p.key} tone={p.tone} dot onClick={p.restore}>
                  {tr(p.label)}
                </HBadge>
              );
            }
            const aggTone = pills.some((p) => p.tone === 'rose')
              ? 'rose'
              : pills.some((p) => p.tone === 'amber')
                ? 'amber'
                : 'sky';
            return (
              <HBadge
                tone={aggTone}
                dot
                onClick={() => {
                  for (const p of pills) p.restore();
                }}
              >
                {pills.length} {tr('项提醒')}
              </HBadge>
            );
          })()}
        </div>

        {/* Center: Airy Spectral Command Navigation */}
        <nav aria-label={tr('主功能导航')} className="shrink-0 rounded-xl p-0.5">
          <div
            ref={navListRef}
            role="tablist"
            aria-label={tr('主功能视图')}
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
                  className={`group relative z-1 flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs whitespace-nowrap transition-colors duration-150 min-[1120px]:px-2.5 xl:gap-1.5 xl:px-3 ${
                    selected
                      ? 'xjb-nav-tab-selected'
                      : 'text-zinc-600 hover:bg-zinc-900/[0.05] hover:text-zinc-950 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-white'
                  }`}
                >
                  <Icon
                    className={`hidden size-3.5 min-[1050px]:block ${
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
                      {tr(item.label)}
                    </span>
                    <span
                      className={`col-start-1 row-start-1 ${selected ? 'font-semibold' : 'font-medium'}`}
                    >
                      {tr(item.label)}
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
            aria-label={tr('外观主题')}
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
                  aria-label={tr(opt.title)}
                  tabIndex={on ? 0 : -1}
                  title={tr(opt.title)}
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
            title={tr('打开首次使用与硬件配置向导')}
            onClick={(e) => openGuide(e.currentTarget)}
          >
            <BookOpenIcon className="size-3.5" />
            {tr('向导')}
          </HButton>

          <div
            aria-hidden="true"
            className="mx-0.5 h-4 w-px bg-zinc-900/12 dark:bg-white/12"
          />

          <div className="flex items-center gap-0.5" data-no-drag>
            <button
              type="button"
              aria-label={tr('最小化')}
              title={tr('最小化')}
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
              aria-label={tr(windowMaximized ? '向下还原' : '最大化')}
              title={tr(windowMaximized ? '向下还原' : '最大化')}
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
              aria-label={tr('关闭窗口')}
              title={tr(isFlashing ? FLASH_CLOSE_BLOCKED_MSG : '关闭')}
              onClick={() => {
                if (isFlashingRef.current) {
                  toast(FLASH_CLOSE_BLOCKED_MSG, true);
                  return;
                }
                void closeMainWindow();
              }}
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
                  v{(appInfo?.version || '1.3.8').split('-')[0]}
                </span>
                <button
                  type="button"
                  title={tr('切换 Mini 小人窗口（适合 OBS 窗口捕获）')}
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
                {tr('SteamVR 状态')}
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold text-zinc-900 dark:text-white">
                  {tr(isSteamvrActive ? '运行中' : driver.installerStatusFailed || !installerStatus ? '待确认' : '未启动')}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                <span title={tr('基站位置的不确定度低于这个值时，系统会将它标记为已定位。此数值是判断标准，并非实时追踪误差。')}>{tr('基站定位阈值')}</span>
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                  {tr(telemetryConnected && liveState?.room && Number.isFinite(liveState.room.settleSigma)
                    ? `${(liveState.room.settleSigma * 1000).toFixed(1)} mm`
                    : '--')}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('近期可见基站')}
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                  {visibleBases?.size ?? '—'} /{' '}
                  {(liveState?.bases ?? []).length}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 flex-col gap-1">
              <span className="text-[11.5px] font-medium text-zinc-500 dark:text-zinc-400">
                {tr('追踪设备')}
              </span>
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span
                  aria-hidden="true"
                  className="font-mono text-sm leading-none text-zinc-400 dark:text-zinc-500"
                >
                  └
                </span>
                <span className="font-mono text-[15px] font-bold tabular-nums text-zinc-900 dark:text-white">
                  {(liveState?.devices ?? []).filter((d) => d?.connected).length}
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

      <GlobalNoticeBar
        items={(() => {
          const list: GlobalNoticeItem[] = [];

          if (bgFlashJob) {
            const pct = Math.round(Math.max(0, Math.min(1, bgFlashJob.progress ?? 0)) * 100);
            list.push({
              id: 'bg-flash',
              tone: 'amber',
              pulse: true,
              progress: bgFlashJob.progress ?? 0,
              title: '后台正在刷写固件，请勿拔出 USB 设备或强行退出',
              detail: `${pct}%${bgFlashJob.statusText ? ` · ${bgFlashJob.statusText}` : ''}`,
            });
          }

          const driverItem = buildDriverNoticeItem(driver, () => void switchTab('firmware'));
          if (driverItem) {
            list.push(driverItem);
          }

          if (headset?.connected && (headset.error || (!headset.id && headset.manual)) && activeTab !== 'calib') {
            list.push({
              id: 'headset-choice', tone: headset.error ? 'rose' : 'amber',
              title: headset.error ? '无法加载头显档案' : '请先选择头显档案',
              detail: headset.error || '无法自动区分头显，请选择本次使用的档案。',
              primaryAction: { label: '选择头显档案', onClick: () => void switchTab('calib') },
            });
          } else if (headset?.connected && headset.id && headset.moved) {
            list.push({
              id: 'moved-bases', tone: headset.layoutError ? 'rose' : 'amber',
              title: headset.layoutError ? '自动重学未完成，已保留原布局' : '检测到多座基站的相对位置发生变化',
              detail: headset.layoutError || [headset.name, headset.id, liveState?.room?.id].filter(Boolean).join(' · '),
              primaryAction: activeTab === 'room' ? undefined :
                { label: '检查房间', onClick: () => void switchTab('room') },
              secondaryAction: { label: '暂不处理', variant: 'ghost', onClick: () => {
                void sendTelemetryCmd({ cmd: 'roomLayout', action: 'dismiss',
                  room: liveState?.room?.id, profileToken: headset.token }, true)
                  .catch(e => toast(String(e), true));
              }},
            });
          }

          if (extConflictActive && !extConflictDismissed) {
            list.push({
              id: 'ext-spacecalib',
              tone: 'amber',
              title: externalSpaceCalibNoticeTitle(extSpaceStatus),
              detail: '同时使用两套空间校准可能导致位置漂移',
              primaryAction: {
                label: togglingExtSpace ? '停用中...' : '停用外部校准',
                variant: 'amber',
                disabled: togglingExtSpace,
                onClick: () => void handleSetExternalSpaceEnabled(false),
              },
              onDismiss: () => setExtConflictDismissed(true),
            });
          }

          if (vrcftConflictActive && !vrcftConflictDismissed) {
            list.push({
              id: 'vrcft-conflict',
              tone: 'amber',
              title: '检测到 VRCFaceTracking 正在同时运行',
              detail: '两个程序同时向 VRChat 发送表情可能导致表情跳动。请关闭 VRCFaceTracking 或暂停内置面捕。',
              primaryAction: {
                label: pausingFaceConflict ? '暂停中...' : '暂停内置面捕',
                variant: 'amber',
                disabled: pausingFaceConflict,
                onClick: () => void handlePauseFaceForVrcft(),
              },
              secondaryAction:
                activeTab !== 'face'
                  ? {
                      label: '前往面捕',
                      variant: 'secondary',
                      onClick: () => void switchTab('face'),
                    }
                  : undefined,
              onDismiss: () => setVrcftConflictDismissed(true),
            });
          }

          if (facePortError && dismissedFaceError !== facePortError) {
            list.push({
              id: 'face-port-error',
              tone: 'rose',
              title: `面捕输入端口异常：${facePortError}`,
              detail: '请到「面捕」页检查接收端口是否被其他程序占用。',
              primaryAction:
                activeTab !== 'face'
                  ? {
                      label: '修改端口',
                      variant: 'danger',
                      onClick: () => void switchTab('face'),
                    }
                  : undefined,
              onDismiss: () => setDismissedFaceError(facePortError),
            });
          }

          if (otaInfo?.hasUpdate && !updateBannerDismissed) {
            list.push({
              id: 'ota-update',
              tone: 'sky',
              icon: 'update',
              title: `发现 XJBHouse 新版本 ${otaInfo.latestVersion}`,
              detail: `当前 v${(appInfo?.version || '1.3.8').split('-')[0]} → ${otaInfo.latestVersion}${
                otaInfo.releaseName && otaInfo.releaseName !== otaInfo.latestVersion
                  ? ` · ${otaInfo.releaseName}`
                  : ''
              }`,
              primaryAction: {
                label: '查看更新',
                variant: 'primary',
                onClick: () => void switchTab('firmware'),
              },
              onDismiss: () => setUpdateBannerDismissed(true),
            });
          }

          return list;
        })()}
      />

      {/* Main Content Stage */}
      <main
        ref={mainScrollRef}
        className="relative z-10 min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-6 pt-3 pb-4.5"
      >
        <div
          key={activeTab}
          ref={viewStageRef}
          id={`tab-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`nav-tab-${activeTab}`}
          className="h-full"
        >
          <ErrorBoundary scope="view" resetKey={activeTab} onError={handleViewErrorBoundary}>
            <React.Suspense fallback={<div role="status" className="p-4 text-sm">{tr('正在加载页面…')}</div>}>
              {activeTab === 'room' && (
                <RoomView
                  key={headset?.token}
                  survey={survey}
                  visibleBases={visibleBases}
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
                  key={headsetKey}
                  telemetryConnected={telemetryConnected}
                  steamvrRunning={isSteamvrActive}
                  liveState={liveState}
                  dongles={effectiveDongles}
                  toast={toast}
                  externalStatus={extSpaceStatus}
                  togglingExternal={togglingExtSpace}
                  onSetExternalEnabled={handleSetExternalSpaceEnabled}
                  onSavedSpaceEnabledChange={setSavedSpaceEnabled}
                />
              )}
              {activeTab === 'face' && (
                <FaceView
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
              {activeTab === 'rf' && (
                <MemoRfView
                  isDark={isDark}
                  driverOnline={telemetryConnected}
                  dongles={effectiveDongles}
                  selectedSerial={selectedDongleSerial}
                  onSelectSerial={setSelectedDongleSerial}
                  refreshDongles={refreshDongles}
                  rfRenderer={rfRenderer}
                  toast={toast}
                  onOpenDongleFirmware={handleOpenDongleFirmware}
                />
              )}
              {activeTab === 'devices' && (
                <DevicesView
                  health={health}
                  receiverListReady={dongles !== null}
                  pairing={pairing}
                  wiredPair={wiredPair}
                  isDark={isDark}
                  dongles={effectiveDongles}
                  selectedSerial={selectedDongleSerial}
                  onSelectSerial={setSelectedDongleSerial}
                  refreshDongles={refreshDongles}
                  telemetryConnected={telemetryConnected}
                  liveState={liveState}
                  rfRenderer={rfRenderer}
                  toast={toast}
                  installerStatus={installerStatus}
                  refreshInstallerStatus={driver.refreshFlashStatus}
                  steamvrRunning={isSteamvrActive}
                  appVersion={appInfo?.version || '1.3.8'}
                  pushLocalLog={pushLocalLog}
                  pushLocalLogsBatch={pushLocalLogsBatch}
                  guideOpen={guideOpen}
                  devicesAction={devicesAction}
                  onDevicesActionHandled={consumeDevicesAction}
                  onFlashModalStateChange={handleFlashModalStateChange}
                />
              )}
              {activeTab === 'bases' && <BasesView visibleBases={visibleBases} liveState={liveState} toast={toast} />}
              {activeTab === 'firmware' && (
                <MemoFirmwareView
                  installerStatus={driver.installerStatusFailed ? null : installerStatus}
                  statusFailed={driver.installerStatusFailed}
                  refreshInstallerStatus={refreshInstallerStatusVoid}
                  dongles={effectiveDongles}
                  pushLocalLog={pushLocalLog}
                  pushLocalLogsBatch={pushLocalLogsBatch}
                  toast={toast}
                  route={firmwareRoute}
                  onRouteHandled={consumeFirmwareRoute}
                  otaInfo={otaInfo}
                  onOtaInfoChange={setOtaInfo}
                  appVersion={appInfo?.version || '1.3.8'}
                  onOpenGuide={openGuide}
                  onFlashBusyChange={handleFirmwareFlashBusyChange}
                  onDeviceTypeBusyChange={handleDeviceTypeFlashBusyChange}
                />
              )}
              {activeTab === 'logs' && (
                <MemoLogsView
                  settings={liveState?.settings}
                  logs={liveLogs}
                  onClearLogs={handleClearLogs}
                  toast={toast}
                />
              )}
            </React.Suspense>
          </ErrorBoundary>
        </div>
      </main>

      {/* Crisp Micro-Pixel Click Sparks */}
      <PixelClickSparks isDark={isDark} />

      {driver.updateDialog}

      {/* First-Use & Hardware Setup Guide Modal */}
      <SetupGuideModal
        open={guideOpen}
        pairing={pairing}
        firstRun={firstRunGuide}
        driverCheckFailed={driver.installerStatusFailed}
        triggerEl={guideTriggerEl}
        installerStatus={installerStatus}
        refreshInstallerStatus={driver.refreshFlashStatus}
        steamvrRunning={isSteamvrActive}
        telemetryConnected={telemetryConnected}
        appVersion={appInfo?.version || '1.3.8'}
        dongles={effectiveDongles}
        refreshDongles={refreshDongles}
        pushLocalLog={pushLocalLog}
        pushLocalLogsBatch={pushLocalLogsBatch}
        toast={toast}
        onClose={handleCloseGuide}
        onNavigateTab={handleGuideNavigateTab}
        onFlashBusyChange={handleGuideFlashBusyChange}
        initialStep={guideInitialStep}
        initialRoute={guideRoute}
      />

      {/* Toast Stack (portaled to document.body at z-[80] so toasts stay crisp & clickable above modal Dialog backdrops) */}
      {toasts.length > 0 &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={toastContainerRef}
            className="pointer-events-none fixed right-5 bottom-5 z-[80] flex flex-col items-end gap-2"
          >
            {toasts.map((t) => (
              <div
                key={t.id}
                data-toast-id={String(t.id)}
                data-flip-id={t.leaving ? undefined : String(t.id)}
                role={t.err ? 'alert' : 'status'}
                title={tr('点击关闭')}
                onClick={() => dismissToast(t.id)}
                className={`max-w-sm rounded-xl px-4 py-2.5 text-xs font-semibold ring-1 shadow-xl select-none ${
                  t.leaving ? 'pointer-events-none' : 'pointer-events-auto cursor-pointer'
                } ${
                  t.err
                    ? 'bg-rose-600/95 text-white ring-rose-400/50'
                    : 'glass-popover text-zinc-900 dark:text-white'
                }`}
              >
                {tr(t.msg)}
              </div>
            ))}
          </div>,
          document.body,
        )}

      {/* VR Overlay Laser Cursor */}
      <div ref={vrCursorRef} id="vrLaserCursor" className="hidden" />
    </div>
  );

  return <FloatingDelayGroup delay={{ open: 150, close: 90 }}>{desktopUi}</FloatingDelayGroup>;
}
