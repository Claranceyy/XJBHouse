import { TrackerHealth } from '../components/TrackingTools';
import { tr, msg, joinNames } from '../i18n';
import { ControlHelp } from '../components/ControlHelp';
import { DoormanPairButton, pairingLabel, type PairingControls } from '../components/DoormanPairing';
import { StockPairControl } from '../components/StockPairControl';
import { collectOtaItems } from '../lib/otaBatch';
import { collectPowerOffTargets, powerOffDevices, identifyTargets, powerResults, type PowerTicket } from '../lib/devicePower';
import { BodyBindingsWriter, loadSharedBodyMap } from '../bodyMap';
import { WiredRelayControls } from '../components/WiredRelayControls';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  ArrowPathIcon,
  ArrowUturnLeftIcon,
  BoltIcon,
  ChevronDownIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
  PlusIcon,
  PowerIcon,
  QuestionMarkCircleIcon,
  WifiIcon,
  WrenchScrewdriverIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  getTelemetrySnapshot,
  detectRunningStreamers,
  hardwareJobs,
  sendTelemetryCmd,
} from '../backend';
import { resolveHmdStatusMeta } from '../lib/hmdStatus';
import {
  dongleSerialMatches,
  mergeDonglesWithTelemetry,
  receiverBaseDongleSerial,
  receiverMatchesDongleSlot,
  slotNeedsRadioUpdate,
} from '../lib/mergeDongleTelemetry';
import {
  BaseStationCrpGuide,
  BoardBootloaderGuide,
} from '../components/BoardBootloaderGuide';
import { FlashUpdateModal, type FlashTarget } from '../components/FlashUpdateModal';
import {
  TrackerTuningModal,
  type TrackerTuningModalTarget,
} from '../components/TrackerTuningModal';
import {
  TARKOV_BODY_SLOTS,
  TARKOV_SLOT_BY_ID,
  TarkovBodyHud,
  type TarkovBodySlotId,
  type TarkovSlotStatus,
} from '../components/TarkovBodyHud';
import {
  HBadge,
  HButton,
  HCard,
  HCollapse,
  HConfirmDialog,
  HInput,
  HSegmented,
  HSelect,
  HSwitch,
} from '../components/ui';
import type { DevicesActionRequest } from '../firmwareRoute';
import { RfAndTopologyRenderer } from '../render_rf';
import {
  loadSavedTrackingConfig,
  normalizeTrackingDeviceSerial,
  readDeviceTuningMap,
} from '../trackingParams';
import type {
  BridgeDongle,
  BridgeDongleSlot,
  FirmwareBoardInfo,
  FirmwareDfuDevice,
  FirmwareScanUsb,
  FirmwareWiredDevice,
  InstallerStatus,
  SavedTrackingConfig,
  SharedBodyMapEntry,
  SharedBodyMapPayload,
  TelemetryDevice,
  TelemetryReceiver,
  TelemetryState,
} from '../types';

const BODY_MAP_STORAGE_KEY = 'xjb-tarkov-body-map-v1';
const STOCK_LABEL_STORAGE_KEY = 'xjb-stock-body-names-v1';

function fmtFwHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

function fmtPidHex(v: number): string {
  return v ? `0x${v.toString(16).toUpperCase().padStart(4, '0')}` : '--';
}

function isWiredViveWand10(w: FirmwareWiredDevice): boolean {
  return w.hwid === 0x81010500 || w.pid === 0x2011 || w.pid === 0x2012;
}

function isWiredWandBootloader(w: FirmwareWiredDevice): boolean {
  return w.pid === 0x2011 || w.serial === '(controller in bootloader)';
}

function isWiredTracker10(w: FirmwareWiredDevice): boolean {
  return w.family === 'tracker10' && !isWiredViveWand10(w);
}

type WiredRadioKind = 'stock' | 'doorman_latest' | 'doorman_outdated' | 'unknown';

function classifyWiredRadio(w: FirmwareWiredDevice): WiredRadioKind {
  const ver = (w.radioVersion ?? 0) >>> 0;
  if (!ver) return 'unknown';
  const isDm =
    w.isDoormanRadio ?? (((ver >>> 24) & 0xff) === 0x6a || ((ver >>> 24) & 0xff) === 0x0a);
  if (isDm) {
    const needsUpdate =
      w.radioNeedsUpdate ?? Boolean(w.packagedRadioVersion && ver < (w.packagedRadioVersion >>> 0));
    return needsUpdate ? 'doorman_outdated' : 'doorman_latest';
  }
  // SteamVR stock radio versions are Unix build timestamps (2014+); treat abnormal small values
  // (e.g. legacy 1-byte/truncated replies) as unknown so both actions stay available.
  if (ver >= 1400000000 && ver < 0x6a000000) return 'stock';
  return 'unknown';
}

function fmtWiredRadioHex(v: number | undefined): string {
  if (!v) return '--';
  return `0x${(v >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

function wiredRadioBadgeInfo(
  w: FirmwareWiredDevice,
): { label: string; tone: 'zinc' | 'amber' | 'emerald'; title: string } | null {
  const kind = classifyWiredRadio(w);
  const ver = w.radioVersion ?? 0;
  if (kind === 'stock') {
    return {
      label: '原厂固件',
      tone: 'zinc',
      title: `当前无线固件版本 · SteamVR 原厂 (${ver})`,
    };
  }
  if (kind === 'doorman_outdated') {
    const pkg = w.packagedRadioVersion ?? 0;
    return {
      label: '旧版可升级',
      tone: 'amber',
      title: pkg
        ? `当前 Doorman ${fmtWiredRadioHex(ver)} → 随附版本 ${fmtWiredRadioHex(pkg)}`
        : `当前 Doorman ${fmtWiredRadioHex(ver)}（有可用更新）`,
    };
  }
  if (kind === 'doorman_latest') {
    return {
      label: 'Doorman',
      tone: 'emerald',
      title: `当前 Doorman 无线固件版本 · ${fmtWiredRadioHex(ver)}`,
    };
  }
  return null;
}

const GUIDE_FALLBACK_BOARDS: readonly FirmwareBoardInfo[] = [
  {
    id: 1,
    name: 'holyiot_21017',
    display: 'Holyiot 21017',
    soc: 'nrf52840',
    bootloader: 'nordic_dfu',
    note: '',
    indexRadio: false,
    dfuByPads: false,
  },
  {
    id: 2,
    name: 'pca10059',
    display: 'Nordic PCA10059',
    soc: 'nrf52840',
    bootloader: 'nordic_dfu',
    note: '',
    indexRadio: false,
    dfuByPads: false,
  },
  {
    id: 0,
    name: 'promicro_nrf52840',
    display: 'ProMicro nRF52840',
    soc: 'nrf52840',
    bootloader: 'uf2',
    note: '',
    indexRadio: false,
    dfuByPads: false,
  },
  {
    id: 3,
    name: 'kuroshin',
    display: 'Kuroshin',
    soc: 'nrf52840',
    bootloader: 'nordic_dfu',
    note: '',
    indexRadio: false,
    dfuByPads: true,
  },
];

function normalizeSerial(raw: string | null | undefined): string {
  const u = (raw ?? '').trim().toUpperCase();
  return u.startsWith('OHDG-') ? u.slice(5) : u;
}

/** Matches C++ `lh::slimevr_flash::SerialMatches` (strip OHDG-, case-insensitive, 16-char high/low 8-char word-swap). */
function serialMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = normalizeSerial(a);
  const sb = normalizeSerial(b);
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  if (sa.length === 16 && sb.length === 16 && sa === sb.slice(8, 16) + sb.slice(0, 8)) {
    return true;
  }
  return false;
}

function fmtDongleUpdateBadge(dongle: BridgeDongle): string {
  const upd = dongle.update;
  if (!upd) return '可更新';
  if (dongle.firmware === upd.packaged && upd.ext < upd.packagedExt) {
    return `可更新 ${fmtFwHex(dongle.firmware)} (ext ${upd.ext} → ${upd.packagedExt})`;
  }
  return `可更新 ${fmtFwHex(dongle.firmware)} → ${fmtFwHex(upd.packaged)}`;
}

function batteryTextClass(pct: number | null): string {
  if (pct === null) return '';
  if (pct >= 50) return 'text-emerald-600 dark:text-emerald-400';
  if (pct >= 20) return 'text-amber-600 dark:text-amber-300';
  return 'text-rose-600 dark:text-rose-400';
}

function normalizeBattery(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return null;
  const pct = raw <= 1 && !Number.isInteger(raw) ? Math.round(raw * 100) : Math.round(raw);
  return Math.max(0, Math.min(100, pct));
}

function pickFreeSatSlot(satMask: number): number {
  if ((satMask & (1 << 0)) === 0) return 0;
  if ((satMask & (1 << 1)) === 0) return 1;
  return 0;
}

function loadBodyMap(): Partial<Record<TarkovBodySlotId, string>> {
  try {
    const raw = window.localStorage.getItem(BODY_MAP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<Record<TarkovBodySlotId, string>> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const val = parsed[meta.id];
      if (typeof val === 'string' && val.trim()) {
        out[meta.id] = val.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function slotBindings(slots: SharedBodyMapPayload['slots']) {
  const next: Partial<Record<TarkovBodySlotId, string>> = {};
  for (const meta of TARKOV_BODY_SLOTS) {
    const itemKey = slots[meta.id]?.itemKey;
    if (typeof itemKey === 'string' && itemKey.trim()) next[meta.id] = itemKey.trim();
  }
  return next;
}

function saveBodyMap(map: Partial<Record<TarkovBodySlotId, string>>): void {
  try {
    window.localStorage.setItem(BODY_MAP_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function loadStockLabels(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(STOCK_LABEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function saveStockLabels(labels: Record<string, string>): void {
  try {
    window.localStorage.setItem(STOCK_LABEL_STORAGE_KEY, JSON.stringify(labels));
  } catch {
    // ignore storage errors
  }
}

interface ResolvedSlotTelemetry {
  device: TelemetryDevice | null;
  receiver: TelemetryReceiver | null;
  battery: number | null;
  charging: boolean;
}

function findReceiverForDevice(
  serial: string,
  liveState: TelemetryState | null,
): TelemetryReceiver | null {
  if (!liveState || !serial) return null;
  return (
    (liveState.receivers ?? []).find(
      (r) =>
        r &&
        ((typeof r.connected === 'string' && r.connected === serial) || r.serial === serial),
    ) ?? null
  );
}

function resolveDeviceOptical(dv: TelemetryDevice | null): {
  opticalState?: 'ok' | 'coasting' | 'lost';
  seeingBases: number | null;
} {
  if (!dv || !dv.connected) return { seeingBases: null };
  const seeingCount =
    Array.isArray(dv.coverage) && dv.coverage.length > 0
      ? dv.coverage.filter((c) => c && c.frames > 0 && c.base).length
      : Array.isArray(dv.seeing) && dv.seeing.length > 0
        ? dv.seeing.filter(Boolean).length
        : dv.basesSeen;
  if (
    dv.valid &&
    dv.state === 'tracking' &&
    (dv.result === 'ok' || dv.result === 'running_ok' || seeingCount > 0)
  ) {
    return { opticalState: 'ok', seeingBases: seeingCount };
  }
  if (dv.state === 'coasting') {
    return { opticalState: 'coasting', seeingBases: seeingCount };
  }
  return { opticalState: 'lost', seeingBases: seeingCount };
}

function resolveSlotTelemetry(
  dongleSerial: string,
  sl: BridgeDongleSlot,
  liveState: TelemetryState | null,
  fallbackSerial?: string,
): ResolvedSlotTelemetry {
  const slotBat = sl.active ? normalizeBattery(sl.battery) : null;
  const slotCharging = slotBat !== null && Boolean(sl.charging);
  if (!liveState) {
    return {
      device: null,
      receiver: null,
      battery: slotBat,
      charging: slotCharging,
    };
  }
  const rx =
    (liveState.receivers ?? []).find((r) => receiverMatchesDongleSlot(r, dongleSerial, sl.slot)) ??
    null;
  let matchedSerial = (sl.serial ?? '').trim();
  if (!matchedSerial && rx && typeof rx.connected === 'string' && rx.connected.trim()) {
    matchedSerial = rx.connected.trim();
  }
  if (!matchedSerial && fallbackSerial && fallbackSerial.trim()) {
    matchedSerial = fallbackSerial.trim();
  }
  const dv = matchedSerial
    ? ((liveState.devices ?? []).find((d) => d?.serial === matchedSerial) ?? null)
    : null;
  const finalRx = rx ?? (matchedSerial ? findReceiverForDevice(matchedSerial, liveState) : null);
  const devBat = normalizeBattery(dv?.battery);
  return {
    device: dv,
    receiver: finalRx,
    battery: devBat ?? slotBat,
    charging: devBat !== null ? Boolean(dv?.charging) : slotCharging,
  };
}

interface DragPayload {
  itemKey: string;
  kind: 'doorman' | 'stock';
  dongleSerial?: string;
  slotIndex?: number;
  deviceSerial?: string;
  badge: string;
  label: string;
  battery: number | null;
}

export function DevicesView({
  health,
  receiverListReady,
  pairing,
  wiredPair,
  isDark,
  dongles,
  selectedSerial,
  onSelectSerial,
  refreshDongles,
  telemetryConnected,
  liveState,
  rfRenderer,
  toast,
  installerStatus,
  refreshInstallerStatus,
  steamvrRunning,
  appVersion,
  pushLocalLog,
  pushLocalLogsBatch,
  guideOpen,
  devicesAction,
  onDevicesActionHandled,
  onFlashModalStateChange,
}: {
  isDark: boolean;
  health: import('../lib/trackingMonitor').Health[];
  dongles: BridgeDongle[];
  wiredPair: string[];
  receiverListReady: boolean;
  pairing: PairingControls;
  selectedSerial: string;
  onSelectSerial: (ser: string) => void;
  refreshDongles: () => Promise<void>;
  telemetryConnected: boolean;
  liveState: TelemetryState | null;
  rfRenderer: RfAndTopologyRenderer;
  toast: (msg: string, err?: boolean) => void;
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: () => Promise<InstallerStatus | null>;
  steamvrRunning: boolean;
  appVersion?: string;
  pushLocalLog: (level: string, text: string) => void;
  pushLocalLogsBatch?: (entries: Array<{ level: string; text: string }>) => void;
  guideOpen: boolean;
  devicesAction?: DevicesActionRequest | null;
  onDevicesActionHandled?: () => void;
  onFlashModalStateChange?: (state: { open: boolean; running: boolean }) => void;
}) {
  const topoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [optOverrides, setOptOverrides] = useState<
    Record<
      string,
      {
        repeaterEnabled?: boolean;
        satMask?: number;
        autoMask?: number;
        role?: 'main' | 'repeater';
        until: number;
      }
    >
  >({});

  useEffect(() => {
    const entries = Object.entries(optOverrides);
    if (entries.length === 0) return;
    const now = Date.now();
    const soonest = Math.min(...entries.map(([, v]) => v.until));
    const delay = Math.max(50, soonest - now + 20);
    const timer = window.setTimeout(() => {
      const t = Date.now();
      setOptOverrides((prev) => {
        let changed = false;
        const next: typeof prev = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v.until > t) {
            next[k] = v;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [optOverrides]);

  const setDongleOptimistic = useCallback(
    (
      serial: string,
      patch: {
        repeaterEnabled?: boolean;
        satMask?: number;
        autoMask?: number;
        role?: 'main' | 'repeater';
      },
      ttlMs = 2500,
    ) => {
      const until = Date.now() + ttlMs;
      setOptOverrides((prev) => ({
        ...prev,
        [serial]: { ...(prev[serial] ?? { until }), ...patch, until },
      }));
    },
    [],
  );

  const viewDongles = useMemo(() => {
    const now = Date.now();
    if (Object.keys(optOverrides).length === 0) return dongles;
    return dongles.map((d) => {
      const ov = optOverrides[d.serial];
      if (!ov || ov.until <= now) return d;
      const nextSatMask = ov.satMask !== undefined ? ov.satMask : d.satMask;
      const nextAutoMask = ov.autoMask !== undefined ? ov.autoMask : d.autoMask;
      return {
        ...d,
        repeaterEnabled:
          ov.repeaterEnabled !== undefined ? ov.repeaterEnabled : d.repeaterEnabled,
        satMask: nextSatMask,
        autoMask: nextAutoMask,
        role: ov.role !== undefined ? ov.role : d.role,
        relaying: nextSatMask === 0 ? false : d.relaying,
      };
    });
  }, [dongles, optOverrides]);

  const otaItems = useMemo(() => collectOtaItems(viewDongles, wiredPair), [viewDongles, wiredPair]);
  const dongle = viewDongles.find((d) => d.serial === selectedSerial) ?? viewDongles[0] ?? null;

  const mainCandidates = viewDongles.filter(
    (x) =>
      x.serial !== dongle?.serial && !wiredPair.includes(x.serial) &&
      x.role === 'main' &&
      Boolean(x.netBase) &&
      x.netBase !== '00000000',
  );

  const [selectedMainSerial, setSelectedMainSerial] = useState('');
  const [manualMainMode, setManualMainMode] = useState(false);
  const [repMainHex, setRepMainHex] = useState('');
  const [repSatId, setRepSatId] = useState<number>(0);
  const [linkingRepeater, setLinkingRepeater] = useState(false);

  // Universal flash modal + lightweight USB flashable device scan
  const [flashTarget, setFlashTarget] = useState<FlashTarget | null>(null);
  const [flashRunning, setFlashRunning] = useState(false);
  const flashTargetRef = useRef<FlashTarget | null>(null);
  flashTargetRef.current = flashTarget;
  const flashRunningRef = useRef(false);
  const onFlashModalStateChangeRef = useRef(onFlashModalStateChange);
  onFlashModalStateChangeRef.current = onFlashModalStateChange;
  const [usbScan, setUsbScan] = useState<FirmwareScanUsb | null>(null);
  const [scanningUsb, setScanningUsb] = useState(false);
  const [manageModalOpen, setManageModalOpen] = useState(false);
  const [pendingForget, setPendingForget] = useState<{
    receiver: string; slot: number; pairId: string; serial: string; label: string;
  } | null>(null);
  const [forgetting, setForgetting] = useState(false);
  useEffect(() => {
    if (!manageModalOpen || flashTarget || guideOpen) setPendingForget(null);
  }, [manageModalOpen, flashTarget, guideOpen]);
  const [manageTab, setManageTab] = useState<'paired' | 'add'>('paired');
  const [usbGuideOpen, setUsbGuideOpen] = useState(false);
  const [usbGuideKind, setUsbGuideKind] = useState<'basestation' | 'board'>('basestation');
  const [usbGuideBoardId, setUsbGuideBoardId] = useState<number>(1);
  const [tuningModalTarget, setTuningModalTarget] = useState<TrackerTuningModalTarget | null>(null);
  const [savedTracking, setSavedTracking] = useState<SavedTrackingConfig | null>(null);

  useEffect(() => {
    let active = true;
    void loadSavedTrackingConfig()
      .then((cfg) => {
        if (active) setSavedTracking(cfg);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [telemetryConnected]);

  const deviceTuningMap = useMemo(
    () =>
      readDeviceTuningMap(
        (telemetryConnected ? liveState?.settings : savedTracking) as
          | Record<string, unknown>
          | undefined,
      ),
    [telemetryConnected, liveState?.settings, savedTracking],
  );
  const preferredBoardIdRef = useRef<number | undefined>(undefined);
  const usbScanInFlightRef = useRef<Promise<FirmwareScanUsb | null> | null>(null);
  const usbScanInFlightSkippedRef = useRef<boolean>(false);
  const handledActionIdRef = useRef<number>(0);
  const mountedRef = useRef(true);

  const openFlashTarget = useCallback((nextTarget: FlashTarget) => {
    if (flashRunningRef.current) return;
    flashTargetRef.current = nextTarget;
    setFlashTarget(nextTarget);
    onFlashModalStateChangeRef.current?.({ open: true, running: flashRunningRef.current });
  }, []);

  const handleFlashBusyChange = useCallback((running: boolean) => {
    flashRunningRef.current = running;
    setFlashRunning(running);
    onFlashModalStateChangeRef.current?.({
      open: flashTargetRef.current !== null,
      running,
    });
  }, []);

  const handleCloseFlashModal = useCallback(() => {
    if (flashRunningRef.current) return;
    flashTargetRef.current = null;
    setFlashTarget(null);
    onFlashModalStateChangeRef.current?.({ open: false, running: false });
    void refreshDongles();
  }, [refreshDongles]);

  const handleUsbScanUpdate = useCallback((scan: FirmwareScanUsb) => {
    if (scan && !scan.busy) setUsbScan(scan);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flashRunningRef.current = false;
      flashTargetRef.current = null;
      onFlashModalStateChangeRef.current?.({ open: false, running: false });
    };
  }, []);

  useEffect(() => {
    onFlashModalStateChangeRef.current?.({
      open: flashTarget !== null,
      running: flashRunningRef.current || flashRunning,
    });
  }, [flashTarget, flashRunning]);

  const scanUsb = useCallback(
    async (force = false, passive = false): Promise<FirmwareScanUsb | null> => {
      const isSteamvrOnline = telemetryConnected || steamvrRunning;
      const skipActiveWiredHid = Boolean(passive && !force && isSteamvrOnline);

      if (usbScanInFlightRef.current) {
        if (!skipActiveWiredHid && usbScanInFlightSkippedRef.current) {
          // Wait for the passive skipped scan to finish, then run a full USB scan.
          try {
            await usbScanInFlightRef.current;
          } catch {
            // ignore
          }
          if (!mountedRef.current) return null;
          if (usbScanInFlightRef.current) {
            return usbScanInFlightRef.current;
          }
        } else {
          return usbScanInFlightRef.current;
        }
      }
      if (!force && (flashTarget !== null || flashRunning || guideOpen)) {
        return null;
      }
      let task: Promise<FirmwareScanUsb | null> | null = null;
      usbScanInFlightSkippedRef.current = skipActiveWiredHid;
      task = (async () => {
        if (mountedRef.current) setScanningUsb(true);
        try {
          const steamvr = installerStatus?.steamvrRoot?.trim() || '';
          const params: Record<string, unknown> = {};
          if (steamvr) params.steamvr = steamvr;
          if (skipActiveWiredHid) params.skipActiveWiredHid = true;

          const maxAttempts = force || usbScanRef.current === null ? 4 : 1;
          let res: FirmwareScanUsb | null = null;
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            res = await callBridge<FirmwareScanUsb>('firmware.scan_usb', params);
            if (!mountedRef.current) return null;
            if (!res?.busy) break;
            if (attempt + 1 < maxAttempts) {
              // Yield without holding any Rust/C++ lock so short dongles.snapshot reads finish cleanly.
              await new Promise((r) => window.setTimeout(r, 180));
              if (!mountedRef.current) return null;
            }
          }

          if (res && !res.busy) {
            if (res.activeWiredSkipped) {
              // Preserve previously detected normal wired devices while updating live bootloaders / UF2 / DFU / SlimeVR / bases.
              setUsbScan((prev) => {
                const prevNormal = (prev?.wiredDevices ?? []).filter((w) => !w.bootloader);
                const freshBootloaders = (res.wiredDevices ?? []).filter((w) => Boolean(w.bootloader));
                return {
                  ...res,
                  wiredDevices: [...prevNormal, ...freshBootloaders],
                };
              });
            } else {
              setUsbScan(res);
            }
          }
          return res ?? null;
        } catch {
          return null;
        } finally {
          if (mountedRef.current) setScanningUsb(false);
          if (usbScanInFlightRef.current === task) {
            usbScanInFlightRef.current = null;
            usbScanInFlightSkippedRef.current = false;
          }
        }
      })();
      usbScanInFlightRef.current = task;
      return task;
    },
    [
      flashTarget,
      flashRunning,
      guideOpen,
      installerStatus?.steamvrRoot,
      telemetryConnected,
      steamvrRunning,
    ],
  );

  // Poll `firmware.scan_usb` every 4s ONLY while DevicesView is active, flash modal is closed, no flash job is running, and SetupGuideModal is closed.
  // When SteamVR is CLOSED, full USB scan runs automatically so wired Trackers/Controllers are detected without any Doorman dongle.
  // When SteamVR IS RUNNING, background ticks pass `passive = true` (`skipActiveWiredHid = true`) so active tracking HID handles are untouched.
  useEffect(() => {
    if (flashTarget !== null || flashRunning || guideOpen) return;
    const isSteamvrOnline = telemetryConnected || steamvrRunning;
    if (!document.hidden) {
      void scanUsb(false, isSteamvrOnline);
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void scanUsb(false, true);
      }
    }, 4000);
    return () => {
      window.clearInterval(timer);
    };
  }, [flashTarget, flashRunning, guideOpen, scanUsb, telemetryConnected, steamvrRunning]);

  const normalizedDfuDevices = useMemo<FirmwareDfuDevice[]>(() => {
    if (usbScan?.dfuDevices && usbScan.dfuDevices.length > 0) {
      return usbScan.dfuDevices;
    }
    return (usbScan?.dfuPorts ?? []).map((port) => ({ port, serial: '', location: '' }));
  }, [usbScan]);

  const wiredNormalDevices = useMemo(
    () => (usbScan?.wiredDevices ?? []).filter((w) => !w.bootloader),
    [usbScan],
  );
  const wiredBootloaderDevices = useMemo(
    () => (usbScan?.wiredDevices ?? []).filter((w) => Boolean(w.bootloader)),
    [usbScan],
  );
  const usbUf2Drives = usbScan?.uf2Drives ?? [];
  const usbSlimevrReceivers = usbScan?.slimevrReceivers ?? [];
  const usbBaseStations = usbScan?.baseStations ?? [];
  const usbBoards = usbScan?.boards ?? [];

  const usbFlashableCount =
    wiredNormalDevices.length +
    wiredBootloaderDevices.length +
    usbUf2Drives.length +
    normalizedDfuDevices.length +
    usbSlimevrReceivers.length +
    usbBaseStations.length;

  // Handle routed deep-link / firmware actions (openhouse://update-dongles, firmware:*, RfView upgrade button)
  const donglesRef = useRef(dongles);
  donglesRef.current = dongles;
  const liveStateRef = useRef(liveState);
  liveStateRef.current = liveState;
  const usbScanRef = useRef(usbScan);
  usbScanRef.current = usbScan;
  const selectedSerialRef = useRef(selectedSerial);
  selectedSerialRef.current = selectedSerial;
  const scanUsbRef = useRef(scanUsb);
  scanUsbRef.current = scanUsb;
  const refreshDonglesRef = useRef(refreshDongles);
  refreshDonglesRef.current = refreshDongles;
  const onSelectSerialRef = useRef(onSelectSerial);
  onSelectSerialRef.current = onSelectSerial;
  const onDevicesActionHandledRef = useRef(onDevicesActionHandled);
  onDevicesActionHandledRef.current = onDevicesActionHandled;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  useEffect(() => {
    if (!devicesAction || handledActionIdRef.current === devicesAction.id) return;
    handledActionIdRef.current = devicesAction.id;
    if (flashRunningRef.current || flashTargetRef.current !== null) {
      if (flashRunningRef.current) {
        toastRef.current('正在刷写固件，请等待当前刷写完成后再执行操作', true);
      }
      onDevicesActionHandledRef.current?.();
      return;
    }
    let cancelled = false;
    let completed = false;

    const handleAction = async () => {
      preferredBoardIdRef.current = devicesAction.boardId;

      if (devicesAction.kind === 'focus-usb') {
        const latestUsb = await scanUsbRef.current(true);
        if (cancelled || !mountedRef.current || flashRunningRef.current || flashTargetRef.current !== null) {
          return;
        }
        const scanData = latestUsb && !latestUsb.busy ? latestUsb : usbScanRef.current;
        const count =
          (scanData?.wiredDevices?.length ?? 0) +
          (scanData?.uf2Drives?.length ?? 0) +
          (scanData?.dfuDevices?.length ?? scanData?.dfuPorts?.length ?? 0) +
          (scanData?.slimevrReceivers?.length ?? 0) +
          (scanData?.baseStations?.length ?? 0);

        setManageTab('add');
        if (devicesAction.prefer === 'basestation') {
          setUsbGuideKind('basestation');
          setUsbGuideOpen(true);
        } else if (devicesAction.boardId !== undefined) {
          setUsbGuideKind('board');
          setUsbGuideBoardId(devicesAction.boardId);
          setUsbGuideOpen(true);
        }
        setManageModalOpen(true);
        if (count === 0) {
          toastRef.current(
            devicesAction.prefer === 'basestation'
              ? '已打开「管理设备」窗口：接入 CRP DISABLD 模式的 1.0 基站后将自动列出'
              : '已打开「管理设备」窗口：通过 USB 连接设备或进入刷机模式后将自动列出',
          );
        }
        completed = true;
        onDevicesActionHandledRef.current?.();
        return;
      }

      // kind === 'auto-update': find matching updatable device and open FlashUpdateModal
      let list = donglesRef.current;
      const curLive = liveStateRef.current;
      const targetDev = devicesAction.targetDevice?.trim() || '';

      const slotMatchesTarget = (d: BridgeDongle, sl: BridgeDongleSlot, target: string): boolean => {
        if (serialMatches(sl.serial, target)) return true;
        const tel = resolveSlotTelemetry(d.serial, sl, curLive);
        if (tel.device?.serial && serialMatches(tel.device.serial, target)) return true;
        if (
          tel.receiver &&
          typeof tel.receiver.connected === 'string' &&
          serialMatches(tel.receiver.connected, target)
        ) {
          return true;
        }
        return false;
      };

      const dongleMatchesTarget = (d: BridgeDongle, target: string): boolean => {
        if (serialMatches(d.serial, target)) return true;
        for (const sl of d.slots ?? []) {
          if (!sl || !sl.used) continue;
          if (slotMatchesTarget(d, sl, target)) return true;
        }
        return false;
      };

      const listHasTarget = (items: BridgeDongle[], target: string): boolean =>
        items.some(
          (d) =>
            dongleMatchesTarget(d, target) ||
            (d.relaySats ?? []).some(
              (rs) => rs?.autoSerial && serialMatches(rs.autoSerial, target),
            ),
        );

      if (list.length === 0 || (targetDev && !listHasTarget(list, targetDev))) {
        try {
          const snap = await callBridge<{ dongles: BridgeDongle[] }>('dongles.snapshot', {
            ensureActive: true,
            driverOnline: telemetryConnected,
          });
          list = mergeDonglesWithTelemetry(snap.dongles ?? [], curLive);
        } catch {
          list = donglesRef.current;
        }
        await refreshDonglesRef.current();
      }
      if (cancelled || !mountedRef.current || flashRunningRef.current || flashTargetRef.current !== null) {
        return;
      }

      const findSlotTarget = (requireMatch?: string): FlashTarget | null => {
        let fallback: FlashTarget | null = null;
        for (const d of list) {
          for (const sl of d.slots ?? []) {
            if (!sl || !slotNeedsRadioUpdate(sl)) continue;
            const tel = resolveSlotTelemetry(d.serial, sl, curLive);
            const rx = tel.receiver;
            if (requireMatch) {
              const hit =
                slotMatchesTarget(d, sl, requireMatch) || serialMatches(d.serial, requireMatch);
              if (!hit) continue;
            }
            const cand: FlashTarget = { kind: 'slotRadio', dongle: d, slot: sl, receiver: rx };
            if (rx?.radioIncompatible || sl.radioIncompatible || sl.active) {
              return cand;
            }
            if (!fallback) fallback = cand;
          }
        }
        return fallback;
      };

      const findDongleTarget = (requireMatch?: string): FlashTarget | null => {
        const curSelected = selectedSerialRef.current;
        const ordered = curSelected
          ? [
              ...list.filter((d) => d.serial === curSelected),
              ...list.filter((d) => d.serial !== curSelected),
            ]
          : list;
        for (const d of ordered) {
          if (!d.update?.available) continue;
          if (requireMatch && !dongleMatchesTarget(d, requireMatch)) continue;
          return { kind: 'dongle', dongle: d };
        }
        return null;
      };

      const findRepeaterTarget = (requireMatch?: string): FlashTarget | null => {
        for (const d of list) {
          for (const rs of d.relaySats ?? []) {
            const canUpd = Boolean(
              rs &&
                rs.autoSerial &&
                (rs.updateAvailable === true ||
                  (rs.updateAvailable === undefined &&
                    rs.autoFirmware >= 0x0035 &&
                    d.firmware > rs.autoFirmware)),
            );
            if (!canUpd) continue;
            if (
              requireMatch &&
              !serialMatches(rs.autoSerial, requireMatch) &&
              !serialMatches(d.serial, requireMatch)
            ) {
              continue;
            }
            return { kind: 'repeater', dongle: d, satId: rs.id, sat: rs };
          }
        }
        return null;
      };

      let chosen: FlashTarget | null = null;
      let latestScanData: FirmwareScanUsb | null = usbScanRef.current;

      if (targetDev) {
        if (devicesAction.prefer === 'radio') {
          chosen =
            findSlotTarget(targetDev) ??
            findDongleTarget(targetDev) ??
            findRepeaterTarget(targetDev);
        } else {
          chosen =
            findDongleTarget(targetDev) ??
            findRepeaterTarget(targetDev) ??
            findSlotTarget(targetDev);
        }
        // Only check wired bootloader if it explicitly matches targetDev (strict no-fallback)
        if (!chosen) {
          const latestUsb = await scanUsbRef.current(true);
          if (cancelled || !mountedRef.current || flashRunningRef.current || flashTargetRef.current !== null) {
            return;
          }
          latestScanData = latestUsb && !latestUsb.busy ? latestUsb : usbScanRef.current;
          const bootList = (latestScanData?.wiredDevices ?? []).filter((w) => w.bootloader);
          const matchedBoot = bootList.find((w) => serialMatches(w.serial, targetDev));
          if (matchedBoot) {
            chosen = {
              kind: 'wiredBootloader',
              device: matchedBoot,
              bootloaderCount: bootList.length,
            };
          }
        }
      } else {
        if (devicesAction.prefer === 'radio') {
          chosen = findSlotTarget() ?? findDongleTarget() ?? findRepeaterTarget();
        } else {
          chosen = findDongleTarget() ?? findRepeaterTarget() ?? findSlotTarget();
        }
        if (!chosen) {
          const latestUsb = await scanUsbRef.current(true);
          if (cancelled || !mountedRef.current || flashRunningRef.current || flashTargetRef.current !== null) {
            return;
          }
          latestScanData = latestUsb && !latestUsb.busy ? latestUsb : usbScanRef.current;
          const bootList = (latestScanData?.wiredDevices ?? []).filter((w) => w.bootloader);
          if (bootList.length > 0) {
            chosen = {
              kind: 'wiredBootloader',
              device: bootList[0],
              bootloaderCount: bootList.length,
            };
          }
        }
      }

      if (cancelled || !mountedRef.current || flashRunningRef.current || flashTargetRef.current !== null) {
        return;
      }

      if (chosen) {
        if (
          chosen.kind === 'dongle' ||
          chosen.kind === 'repeater' ||
          chosen.kind === 'slotRadio'
        ) {
          onSelectSerialRef.current(chosen.dongle.serial);
        }
        openFlashTarget(chosen);
      } else if (targetDev) {
        // Strict no-fallback when targetDevice is explicitly specified
        const exactDongle = list.find((d) => serialMatches(d.serial, targetDev));
        const targetExists =
          listHasTarget(list, targetDev) ||
          (curLive?.devices ?? []).some((dv) => dv?.serial && serialMatches(dv.serial, targetDev)) ||
          (curLive?.receivers ?? []).some(
            (rx) =>
              (rx?.serial && serialMatches(rx.serial.split(/[:/]/)[0], targetDev)) ||
              (typeof rx?.connected === 'string' && serialMatches(rx.connected, targetDev)),
          ) ||
          (latestScanData?.wiredDevices ?? []).some((w) => serialMatches(w.serial, targetDev));

        if (exactDongle?.update?.blocked) {
          toastRef.current(exactDongle.update.blocked, true);
        } else if (targetExists) {
          toastRef.current(`未找到可用于 ${targetDev} 的更新。请确认设备在线并已读取到版本。`);
        } else {
          toastRef.current(`未检测到目标设备 ${targetDev}，请检查连接`, true);
        }
      } else {
        const blocked = list.find((d) => d.update?.blocked);
        if (blocked?.update?.blocked) {
          toastRef.current(blocked.update.blocked, true);
        } else {
          toastRef.current('暂未找到可用的固件更新。请确认要检查的设备已开机并在线。');
        }
      }
      completed = true;
      onDevicesActionHandledRef.current?.();
    };

    void handleAction();
    return () => {
      cancelled = true;
      if (!completed && handledActionIdRef.current === devicesAction.id) {
        handledActionIdRef.current = 0;
      }
    };
  }, [devicesAction, openFlashTarget]);

  const [bodyMap, setBodyMap] = useState<Partial<Record<TarkovBodySlotId, string>>>(() =>
    loadBodyMap(),
  );
  const writerRef = useRef<BodyBindingsWriter | null>(null);
  const desiredMapRef = useRef(bodyMap);
  const [stockLabels, setStockLabels] = useState<Record<string, string>>(() => loadStockLabels());

  const showBindings = useCallback((map: typeof bodyMap) => {
    desiredMapRef.current = map;
    setBodyMap(map);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadSharedBodyMap().then((shared) => {
      if (cancelled) return;
      writerRef.current = new BodyBindingsWriter(shared?.slots ?? {});
      if (shared) {
        const map = slotBindings(shared.slots);
        saveBodyMap(map);
        showBindings(map);
      }
    }).catch((e) => {
      if (!cancelled) toast(`无法读取共享身体映射: ${String(e)}`, true);
    });
    return () => { cancelled = true; };
  }, [showBindings, toast]);

  // Pointer 拖拽状态
  const [activeDrag, setActiveDrag] = useState<DragPayload | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoverBodySlot, setHoverBodySlot] = useState<TarkovBodySlotId | null>(null);
  const pendingDragRef = useRef<{
    payload: DragPayload;
    startX: number;
    startY: number;
    started: boolean;
  } | null>(null);

  const targetMain =
    mainCandidates.find((m) => m.serial === selectedMainSerial) ?? mainCandidates[0] ?? null;
  const mainCandidateKey = mainCandidates.map((m) => m.serial).join('|');

  useEffect(() => {
    if (mainCandidates.length === 0) {
      if (selectedMainSerial) setSelectedMainSerial('');
      return;
    }
    if (!mainCandidates.some((m) => m.serial === selectedMainSerial)) {
      setSelectedMainSerial(mainCandidates[0].serial);
    }
  }, [mainCandidateKey, selectedMainSerial]);

  const prevAutoPickRef = useRef<{ pairKey: string; mask: number } | null>(null);
  useEffect(() => {
    if (!targetMain) return;
    const pairKey = `${dongle?.serial ?? ''}:${targetMain.serial}`;
    const prev = prevAutoPickRef.current;
    prevAutoPickRef.current = { pairKey, mask: targetMain.satMask };
    if (!prev || prev.pairKey !== pairKey) {
      setRepSatId(pickFreeSatSlot(targetMain.satMask));
    } else if (prev.mask !== targetMain.satMask) {
      setRepSatId((cur) => {
        const curOccupied = ((targetMain.satMask >> cur) & 1) !== 0;
        return curOccupied ? pickFreeSatSlot(targetMain.satMask) : cur;
      });
    }
  }, [dongle?.serial, targetMain?.serial, targetMain?.satMask]);

  useEffect(() => {
    if (!repMainHex && targetMain) {
      setRepMainHex(targetMain.netBase);
    }
  }, [targetMain?.netBase, repMainHex]);

  const entriesForBindings = useCallback((map: typeof bodyMap) => {
    const slots: Record<string, SharedBodyMapEntry> = {};
    for (const [id, itemKey] of Object.entries(map)) {
      if (!itemKey) continue;
      if (itemKey.startsWith('slot:')) {
        const parts = itemKey.split(':');
        const slot = Number(parts.pop());
        const dongleSerial = parts.slice(1).join(':');
        const device = dongles.find((d) => d.serial === dongleSerial);
        const entry = (device?.slots ?? []).find((s) => s.slot === slot);
        const prev = writerRef.current?.confirmed[id];
        const serial = entry?.serial?.trim() ||
          (entry && resolveSlotTelemetry(dongleSerial, entry, liveState).device?.serial) ||
          (prev?.itemKey === itemKey ? prev.serial : undefined);
        slots[id] = { itemKey, serial, dongleSerial, slot, badge: `S${slot}` };
      } else if (itemKey.startsWith('lh:')) {
        slots[id] = { itemKey, serial: itemKey.slice(3), badge: '原装' };
      }
    }
    return slots;
  }, [dongles, liveState]);

  const persistBindings = useCallback(async (map: typeof bodyMap, retry = false) => {
    const writer = writerRef.current;
    if (!writer) throw new Error('请等待共享身体映射加载完成');
    showBindings(map);
    try {
      await writer.submit(entriesForBindings(map), retry);
      if (desiredMapRef.current === map) saveBodyMap(map);
    } catch (e) {
      if (desiredMapRef.current === map) {
        const confirmed = slotBindings(writer.confirmed);
        showBindings(confirmed);
        saveBodyMap(confirmed);
      }
      throw e;
    }
  }, [entriesForBindings, showBindings]);

  // 汇总原装接收器设备（未被任何 Doorman 槽位认领的 SteamVR Lighthouse 追踪器/手柄）
  const stockDevices = useMemo<TelemetryDevice[]>(() => {
    if (!liveState?.devices?.length) return [];
    const claimedSerials = new Set<string>();
    for (const d of dongles) {
      for (const sl of d.slots ?? []) {
        if (sl?.used && sl.serial) claimedSerials.add(sl.serial);
      }
    }
    if (dongles.length > 0) {
      for (const r of liveState.receivers ?? []) {
        if (
          r &&
          typeof r.slot === 'number' &&
          r.slot >= 0 &&
          typeof r.connected === 'string' &&
          r.connected.trim()
        ) {
          const base = receiverBaseDongleSerial(r.serial);
          if (base && dongles.some((d) => dongleSerialMatches(d.serial, base))) {
            claimedSerials.add(r.connected.trim());
          }
        }
      }
    }
    return liveState.devices.filter(
      (dv) => dv.role !== 'hmd' && dv.role !== 'base' && !claimedSerials.has(dv.serial),
    );
  }, [dongles, liveState?.devices, liveState?.receivers]);

  const trackerLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const [id, name] of Object.entries(liveState?.settings?.trackerNames ?? {})) {
      if (typeof name === 'string' && name.trim()) labels.set(id, name);
    }
    for (const d of viewDongles)
      for (const s of d.slots) {
        if (s.used && s.serial && s.nickname) labels.set(s.serial, s.nickname);
      }
    return labels;
  }, [viewDongles, liveState?.settings?.trackerNames]);
  const [poweringOff, setPoweringOff] = useState(false);
  const powerTargets = useMemo(
    () => collectPowerOffTargets(viewDongles, telemetryConnected ? liveState : null),
    [viewDongles, telemetryConnected, liveState],
  );
  const powerBlocked = poweringOff || flashRunning || pairing.snapshot.blocked || hardwareJobs.busy;
  const [powerSummary, setPowerSummary] = useState<ReturnType<typeof powerResults> | null>(null);
  const [checkingPower, setCheckingPower] = useState(false);
  const powerRun = useRef(0);
  const sendLock = useRef(false);
  const latestPower = useRef({ flashRunning, pairing, viewDongles, telemetryConnected });
  latestPower.current = { flashRunning, pairing, viewDongles, telemetryConnected };
  const powerTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      powerRun.current++;
      if (powerTimer.current !== null) window.clearTimeout(powerTimer.current);
    },
    [],
  );
  const verifyPower = async (tickets: PowerTicket[], after: number | undefined) => {
    const direct = tickets.some((t) => 'receiver' in t.target);
    const [snap, usb] = await Promise.all([
      getTelemetrySnapshot().catch(() => null),
      direct && !hardwareJobs.busy && !latestPower.current.flashRunning
        ? callBridge<{ dongles: BridgeDongle[]; paused?: boolean }>('dongles.snapshot', {
            driverOnline: latestPower.current.telemetryConnected,
            ensureActive: true,
          }).catch(() => null)
        : null,
    ]);
    const fresh =
      snap?.connected && snap.state && (after === undefined || snap.state.t > after) ? snap.state : null;
    const directData =
      usb && !usb.paused && (!latestPower.current.telemetryConnected || fresh) ? usb.dongles : null;
    return powerResults(tickets, direct ? directData : latestPower.current.viewDongles, fresh);
  };
  const powerOffAll = async (retry?: PowerTicket[]) => {
    if (sendLock.current || powerBlocked || hardwareJobs.busy || (!retry && !powerTargets.length)) return;
    const run = ++powerRun.current;
    sendLock.current = true;
    setPoweringOff(true);
    setCheckingPower(false);
    setPowerSummary(null);
    const initial = telemetryConnected ? liveState : null;
    const names = Object.fromEntries(trackerLabels);
    const updating = (initial?.receivers ?? [])
      .filter((r) => r.update && !['none', 'done', 'failed'].includes(r.update))
      .map((r) =>
        typeof r.connected === 'string' && r.connected ? names[r.connected] || r.connected : r.serial,
      );
    try {
      const check = retry && (await verifyPower(retry, undefined));
      if (
        !mountedRef.current ||
        run !== powerRun.current ||
        latestPower.current.flashRunning ||
        latestPower.current.pairing.snapshot.blocked ||
        hardwareJobs.busy
      )
        return;
      const tickets = check ? check.online : identifyTargets(powerTargets, viewDongles, names);
      if (!tickets.length) {
        if (check) setPowerSummary(check);
        return;
      }
      const { sent, failed } = await powerOffDevices(
        tickets.map((t) => t.target),
        sendTelemetryCmd,
        callBridge,
      );
      if (!mountedRef.current || run !== powerRun.current) return;
      if (failed.length) {
        toast(
          msg('已向 {0} 台设备发送关机指令，{1} 台未确认（{2}）', sent, failed.length, joinNames(failed)),
          true,
        );
      } else {
        toast(msg('已向 {0} 台设备发送关机指令', sent));
      }
      if (tickets.some((t) => 'receiver' in t.target)) void refreshDongles();
      setCheckingPower(true);
      if (powerTimer.current !== null) window.clearTimeout(powerTimer.current);
      powerTimer.current = window.setTimeout(async () => {
        const result = await verifyPower(tickets, initial?.t);
        if (!mountedRef.current || run !== powerRun.current) return;
        if (check) {
          result.offline.push(...check.offline);
          result.unknown.push(...check.unknown);
          result.skipped.push(...check.skipped);
        } else result.skipped.push(...updating);
        setPowerSummary(result);
        setCheckingPower(false);
      }, 3500);
    } finally {
      sendLock.current = false;
      if (mountedRef.current) setPoweringOff(false);
    }
  };

  // 反向查询：每个 itemKey 当前装备在哪个身体部位
  const itemToBodySlot = useMemo<Record<string, TarkovBodySlotId>>(() => {
    const rev: Record<string, TarkovBodySlotId> = {};
    for (const meta of TARKOV_BODY_SLOTS) {
      const k = bodyMap[meta.id];
      if (k) rev[k] = meta.id;
    }
    return rev;
  }, [bodyMap]);

  // 构建头显默认槽状态（自动读取 SteamVR 头显实时电量与刷新率/IPD）
  const [runningStreamers, setRunningStreamers] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      detectRunningStreamers()
        .then((list) => {
          if (alive) setRunningStreamers(list);
        })
        .catch(() => {});
    };
    poll();
    const timer = window.setInterval(poll, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const hmdHudStatus = useMemo<TarkovSlotStatus>(() => {
    const hmd = liveState?.hmd;
    if (hmd && hmd.connected) {
      const meta = resolveHmdStatusMeta(hmd, runningStreamers);
      const hzLabel =
        hmd.refreshHz !== null && Number.isFinite(hmd.refreshHz)
          ? `${Number.isInteger(hmd.refreshHz) ? hmd.refreshHz : hmd.refreshHz.toFixed(1)} Hz`
          : '';
      const ipdLabel =
        hmd.ipdMm !== null && Number.isFinite(hmd.ipdMm) ? `IPD ${hmd.ipdMm.toFixed(1)}` : '';
      return {
        bound: true,
        online: true,
        battery: meta.batteryPct,
        charging: meta.charging,
        badgeText: 'HMD',
        subText: hmd.model || hmd.serial,
        wiredLabel: meta.hudStatusLabel,
        opticalState: hmd.valid && !hmd.standby ? 'ok' : 'standby',
        detailLeft: hmd.valid && !hmd.standby ? '定位正常' : '待机或未定位',
        detailRight: [hzLabel, ipdLabel].filter(Boolean).join(' · ') || meta.powerStateLabel,
      };
    }
    return {
      bound: false,
      online: false,
      battery: null,
      charging: false,
      badgeText: 'HMD',
    };
  }, [liveState?.hmd, runningStreamers]);

  // 构建全身 11 个可拖拽部位的实时电量、丢包、信号与 FPS 状态
  const slotStatuses = useMemo<Partial<Record<TarkovBodySlotId, TarkovSlotStatus>>>(() => {
    const out: Partial<Record<TarkovBodySlotId, TarkovSlotStatus>> = {};

    for (const meta of TARKOV_BODY_SLOTS) {
      const itemKey = bodyMap[meta.id];
      if (!itemKey) continue;

      if (itemKey.startsWith('slot:')) {
        const parts = itemKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        const dFound = dongles.find((d) => d.serial === dSerial);
        const slFound = (dFound?.slots ?? []).find((s) => s.slot === slotNum);
        if (!slFound || !slFound.used) continue;

        const rememberedSer = writerRef.current?.confirmed[meta.id]?.serial?.trim() ?? '';
        const tel = resolveSlotTelemetry(dSerial, slFound, liveState, rememberedSer);
        const isOnline = slFound.active || Boolean(tel.device?.connected);
        const opt = resolveDeviceOptical(tel.device);
        const lossPct = Number.isFinite(slFound.lossPercent)
          ? slFound.lossPercent
          : typeof tel.receiver?.loss === 'number'
            ? tel.receiver.loss
            : null;
        const rssiVal =
          slFound.rssiDongle < 0
            ? slFound.rssiDongle
            : Array.isArray(tel.receiver?.rssi) && tel.receiver.rssi[0] < 0
              ? tel.receiver.rssi[0]
              : null;
        const fpsVal =
          slFound.active && Number.isFinite(slFound.framesPerSec)
            ? slFound.framesPerSec
            : typeof tel.receiver?.framesPerSec === 'number'
              ? tel.receiver.framesPerSec
              : null;

        out[meta.id] = {
          bound: true,
          online: isOnline,
          battery: tel.battery,
          charging: tel.charging,
          badgeText: `S${slFound.slot}`,
          subText: slFound.serial || tel.device?.serial || rememberedSer || slFound.pairId,
          lossPercent: isOnline ? lossPct : null,
          rssiDbm: isOnline ? rssiVal : null,
          fps: isOnline ? fpsVal : null,
          opticalState: opt.opticalState,
          seeingBases: opt.seeingBases,
        };
      } else if (itemKey.startsWith('lh:')) {
        const devSer = itemKey.slice(3);
        const dv = (liveState?.devices ?? []).find((x) => x.serial === devSer);
        if (!dv) {
          out[meta.id] = {
            bound: true,
            online: false,
            battery: null,
            charging: false,
            badgeText: '原装',
            subText: devSer,
          };
        } else {
          const rx = findReceiverForDevice(dv.serial, liveState);
          const opt = resolveDeviceOptical(dv);
          out[meta.id] = {
            bound: true,
            online: dv.connected,
            battery: normalizeBattery(dv.battery),
            charging: dv.charging,
            badgeText: '原装',
            subText: dv.serial,
            lossPercent: dv.connected && typeof rx?.loss === 'number' ? rx.loss : null,
            rssiDbm:
              dv.connected && Array.isArray(rx?.rssi) && rx.rssi[0] < 0 ? rx.rssi[0] : null,
            fps: dv.connected && typeof rx?.framesPerSec === 'number' ? rx.framesPerSec : null,
            opticalState: opt.opticalState,
            seeingBases: opt.seeingBases,
          };
        }
      }
    }
    return out;
  }, [bodyMap, dongles, liveState]);

  const assignItemToBodySlot = useCallback(
    async (payload: DragPayload, targetSlot: TarkovBodySlotId) => {
      const shortName = TARKOV_SLOT_BY_ID[targetSlot].shortName;

      const next = { ...desiredMapRef.current };
      for (const meta of TARKOV_BODY_SLOTS) {
        if (next[meta.id] === payload.itemKey) delete next[meta.id];
      }
      next[targetSlot] = payload.itemKey;
      try {
        await persistBindings(next, true);
      } catch (e) {
        toast(`保存部位绑定失败: ${String(e)}`, true);
        return;
      }

      if (payload.kind === 'doorman' && payload.slotIndex !== undefined) {
        toast(`已将 S${payload.slotIndex} 绑定到「${shortName}」`);
      } else if (payload.kind === 'stock' && payload.deviceSerial) {
        setStockLabels((prev) => {
          const nextLabels = { ...prev, [payload.deviceSerial!]: shortName };
          saveStockLabels(nextLabels);
          return nextLabels;
        });
        toast(`已将 ${payload.deviceSerial} 绑定到「${shortName}」`);
      }
    },
    [persistBindings, toast],
  );

  const handleUnbindSlot = useCallback(
    async (slotId: TarkovBodySlotId) => {
      const next = { ...desiredMapRef.current };
      const removedKey = next[slotId];
      if (!removedKey) return;
      delete next[slotId];
      try {
        await persistBindings(next, true);
      } catch (e) {
        toast(`解除部位绑定失败: ${String(e)}`, true);
        return;
      }
      if (removedKey.startsWith('slot:')) {
        const parts = removedKey.split(':');
        const slotNum = Number(parts[parts.length - 1]);
        const dSerial = parts.slice(1, -1).join(':');
        const dFound = donglesRef.current.find((d) => d.serial === dSerial);
        const slFound = (dFound?.slots ?? []).find((s) => s.slot === slotNum);
        // 仅当历史硬件 Flash 仍残留旧备注名时发一次空字符串归零；新设备/已清零设备跳过不写 Flash
        if (Boolean(slFound?.nickname?.trim())) {
          try {
            await callBridge('dongles.set_name', {
              serial: dSerial,
              slot: slotNum,
              name: '',
            });
            await refreshDongles();
          } catch {
            // ignore
          }
        }
      } else if (removedKey.startsWith('lh:')) {
        const devSer = removedKey.slice(3);
        setStockLabels((prev) => {
          if (!(devSer in prev)) return prev;
          const nextLabels = { ...prev };
          delete nextLabels[devSer];
          saveStockLabels(nextLabels);
          return nextLabels;
        });
      }
    },
    [persistBindings, refreshDongles, toast],
  );

  const handleUnbindPairedSlot = useCallback(
    async (dongleSerial: string, slotNum: number, silent = false, warnOnError = false, expectedPairId?: string) => {
      try {
        await callBridge('dongles.forget', {
          serial: dongleSerial,
          slot: slotNum,
          ...(expectedPairId !== undefined ? { expectedPairId } : {}),
        });
        const slotKey = `slot:${dongleSerial}:${slotNum}`;
        const curMap = desiredMapRef.current;
        let mapChanged = false;
        const nextMap = { ...curMap };
        for (const meta of TARKOV_BODY_SLOTS) {
          if (nextMap[meta.id] === slotKey) {
            delete nextMap[meta.id];
            mapChanged = true;
          }
        }
        if (mapChanged) {
          await persistBindings(nextMap, true).catch(() => {});
        }
        if (!silent) {
          toast(msg('已解除 S{0} 的配对', slotNum));
        }
        await refreshDongles();
      } catch (e) {
        if (!silent) {
          toast(String(e), true);
        } else if (warnOnError) {
          toast(msg('S{0} 解除配对失败。{1}', slotNum, String(e)), true);
        }
      }
    },
    [persistBindings, refreshDongles, toast],
  );

  const handleFlashJobComplete = useCallback(
    async (completedTarget: FlashTarget, detail?: { restore?: boolean }) => {
      if (completedTarget.kind !== 'wired' || !detail?.restore) return;
      const explicitSlot = completedTarget.pairedSlotRef;
      if (explicitSlot) {
        if (explicitSlot.pairId) {
          await handleUnbindPairedSlot(explicitSlot.dongleSerial, explicitSlot.slot, true, true, explicitSlot.pairId);
        }
        return;
      }
      const restoredSer = completedTarget.device.serial;
      if (!restoredSer) return;
      const tasks: Array<Promise<void>> = [];
      for (const d of donglesRef.current) {
        for (const sl of d.slots ?? []) {
          if (sl?.used && sl.pairId && sl.serial && serialMatches(sl.serial, restoredSer)) {
            tasks.push(handleUnbindPairedSlot(d.serial, sl.slot, true, true, sl.pairId));
          }
        }
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    },
    [handleUnbindPairedSlot],
  );

  // 全局 Pointer 拖拽跟踪（兼容桌面鼠标、触控与 VR 激光笔）
  useEffect(() => {
    const findDropSlot = (clientX: number, clientY: number): TarkovBodySlotId | null => {
      const el = document.elementFromPoint(clientX, clientY);
      const node = el?.closest?.('[data-body-slot]') as HTMLElement | SVGElement | null;
      const attr = node?.getAttribute('data-body-slot') as TarkovBodySlotId | null;
      return attr && attr in TARKOV_SLOT_BY_ID ? attr : null;
    };

    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      if (!pending.started) {
        if (Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY) < 5) {
          return;
        }
        pending.started = true;
        setActiveDrag(pending.payload);
      }
      setDragPos({ x: e.clientX, y: e.clientY });
      setHoverBodySlot(findDropSlot(e.clientX, e.clientY));
    };

    const finishDrag = (e: PointerEvent | null, commit: boolean) => {
      const pending = pendingDragRef.current;
      if (!pending) return;
      pendingDragRef.current = null;
      const wasStarted = pending.started;
      const payload = pending.payload;
      setActiveDrag(null);
      setHoverBodySlot(null);
      if (commit && wasStarted && e) {
        const target = findDropSlot(e.clientX, e.clientY);
        if (target) {
          void assignItemToBodySlot(payload, target);
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => finishDrag(e, true);
    const onPointerCancel = () => finishDrag(null, false);

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [assignItemToBodySlot]);

  const startItemPointerDrag = (e: React.PointerEvent<HTMLElement>, payload: DragPayload) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, a, [data-no-drag]')) return;
    pendingDragRef.current = {
      payload,
      startX: e.clientX,
      startY: e.clientY,
      started: false,
    };
    setDragPos({ x: e.clientX, y: e.clientY });
  };

  // 下方中继链路拓扑图 Canvas 渲染
  const hasActiveSlots = Boolean(dongle && (dongle.slots ?? []).some((s) => s?.active));
  const drawRef = useRef({ dongle, isDark, itemToBodySlot });
  drawRef.current = { dongle, isDark, itemToBodySlot };
  const requestTopoDrawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const cvs = topoCanvasRef.current;
    if (!cvs) return;
    let raf = 0;
    let stopped = false;

    const drawOnce = (nowMs: number) => {
      raf = 0;
      if (stopped || document.hidden || !topoCanvasRef.current) return;
      const { dongle: d, isDark: dark, itemToBodySlot: revMap } = drawRef.current;
      const hasRep = Boolean(d && (d.role === 'repeater' || d.satMask !== 0));
      const slots = d
        ? (d.slots ?? []).map((s) => {
            const mappedId = revMap[`slot:${d.serial}:${s.slot}`];
            const mappedName = mappedId ? TARKOV_SLOT_BY_ID[mappedId].shortName : '';
            return {
              slot: s.slot,
              name: mappedName || s.model || s.serial || s.pairId || 'Empty',
              rssi: s.rssiDongle,
              relayPerSec: s.relayPerSec,
              relaySharePct: s.relaySharePct,
              active: s.active,
              used: s.used,
            };
          })
        : [];
      rfRenderer.drawTopology(
        topoCanvasRef.current,
        nowMs * 0.001,
        d ? d.boardName : '无 Doorman 接收器',
        hasRep,
        slots,
        dark,
        Boolean(d?.relaying),
      );
    };

    const requestDraw = () => {
      if (stopped || document.hidden || raf !== 0) return;
      raf = window.requestAnimationFrame(drawOnce);
    };

    requestTopoDrawRef.current = requestDraw;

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
      stopped = true;
      requestTopoDrawRef.current = null;
      ro?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  }, [rfRenderer]);

  useEffect(() => {
    requestTopoDrawRef.current?.();
    if (!hasActiveSlots) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        requestTopoDrawRef.current?.();
      }
    }, 80);
    return () => window.clearInterval(timer);
  }, [dongle, isDark, hasActiveSlots, itemToBodySlot]);

  const selectOptions = dongles.map((d) => ({
    value: d.serial,
    label: `${d.boardName} · ${d.serial}`,
    sublabel: `FW ${fmtFwHex(d.firmware)} · ${d.role === 'repeater' ? '中继' : '主收'}`,
  }));

  const mainCandidateOptions = mainCandidates.map((m) => ({
    value: m.serial,
    label: `${m.boardName} · ${m.serial}`,
    sublabel: `NetBase ${m.netBase}`,
  }));

  const sendDongleRepeaterMode = useCallback(
    async (serial: string, enabled: boolean) => {
      if (telemetryConnected) {
        try {
          await sendTelemetryCmd({ cmd: 'repeaterMode', receiver: serial, enabled }, true);
          return;
        } catch (err) {
          if (!String(err).toLowerCase().includes('unknown command')) throw err;
        }
      }
      await callBridge('dongles.set_repeater_mode', { serial, enabled });
    },
    [telemetryConnected],
  );

  const sendDongleRepeaters = useCallback(
    async (serial: string, mask: number, save = true) => {
      if (telemetryConnected) {
        try {
          await sendTelemetryCmd({ cmd: 'repeaters', receiver: serial, mask, save }, true);
          return;
        } catch (err) {
          if (!String(err).toLowerCase().includes('unknown command')) throw err;
        }
      }
      await callBridge('dongles.set_repeaters', { serial, mask, save });
    },
    [telemetryConnected],
  );

  const sendDongleRole = useCallback(
    async (serial: string, role: number, satId: number, mainBase: string) => {
      if (telemetryConnected) {
        try {
          await sendTelemetryCmd(
            { cmd: 'repeaterRole', receiver: serial, role, satId, mainBase },
            true,
          );
          return;
        } catch (err) {
          if (!String(err).toLowerCase().includes('unknown command')) throw err;
        }
      }
      await callBridge('dongles.set_role', { serial, role, satId, mainBase });
    },
    [telemetryConnected],
  );

  const findLocalRepeaterForSlot = useCallback(
    (
      mainDongle: BridgeDongle,
      slotId: number,
      rs: BridgeDongle['relaySats'][number] | undefined,
    ): BridgeDongle | null => {
      const autoSer = (rs?.autoSerial ?? '').trim().toUpperCase();
      for (const cand of viewDongles) {
        if (cand.serial === mainDongle.serial) continue;
        if (autoSer) {
          const normCand = cand.serial.trim().toUpperCase().replace(/^OHDG-/, '');
          if (
            dongleSerialMatches(cand.serial, autoSer) ||
            normCand.startsWith(autoSer) ||
            normCand.endsWith(autoSer)
          ) {
            return cand;
          }
        }
        if (
          cand.role === 'repeater' &&
          cand.satId === slotId &&
          Boolean(mainDongle.netBase) &&
          Boolean(cand.mainBase) &&
          cand.mainBase.toLowerCase() === mainDongle.netBase.toLowerCase()
        ) {
          return cand;
        }
      }
      return null;
    },
    [viewDongles],
  );

  const waitSbyeSettled = () => new Promise((resolve) => window.setTimeout(resolve, 450));

  const toggleSatMask = async (bit: number) => {
    if (!dongle || linkingRepeater) return;
    const relaySats = dongle.relaySats ?? [];
    const rs = relaySats.find((r) => r?.id === bit) ?? relaySats[bit];
    const enabled = ((dongle.satMask >> bit) & 1) !== 0;
    const isWireless = Boolean(rs?.wireless) || (((dongle.autoMask ?? 0) >> bit) & 1) !== 0;
    const localRep = findLocalRepeaterForSlot(dongle, bit, rs);

    setLinkingRepeater(true);
    try {
      if (enabled && isWireless) {
        if (!localRep) {
          toast(
            '该中继器由外部供电，无法从主接收器断开。请将中继器接入电脑，关闭它的「允许无线中继」。',
            true,
          );
          return;
        }
        const nextSatMask = (dongle.satMask & ~(1 << bit)) & 0x03;
        const nextAutoMask = ((dongle.autoMask ?? 0) & ~(1 << bit)) & 0x03;
        setDongleOptimistic(localRep.serial, { repeaterEnabled: false, role: 'main' }, 2800);
        setDongleOptimistic(dongle.serial, { satMask: nextSatMask, autoMask: nextAutoMask }, 2800);
        if (localRep.firmware >= 0x0035) {
          await sendDongleRepeaterMode(localRep.serial, false);
        } else {
          await sendDongleRole(localRep.serial, 0, 0, '0');
        }
        toast(`已关闭无线中继槽 #${bit} 并将 ${localRep.serial} 切回主接收器`);
        await waitSbyeSettled();
        await refreshDongles();
        return;
      }

      const nextMask = (dongle.satMask ^ (1 << bit)) & 0x03;
      setDongleOptimistic(dongle.serial, { satMask: nextMask }, 2500);
      await sendDongleRepeaters(dongle.serial, nextMask, true);

      // If turning OFF a manual repeater slot whose repeater is plugged into local USB,
      // also exit repeater mode on that repeater so it does not stay searching/running in background.
      if (enabled && localRep && localRep.role === 'repeater') {
        setDongleOptimistic(
          localRep.serial,
          {
            role: 'main',
            ...(localRep.firmware >= 0x0035 ? { repeaterEnabled: false } : {}),
          },
          2800,
        );
        if (localRep.firmware >= 0x0035) {
          await sendDongleRepeaterMode(localRep.serial, false);
        } else {
          await sendDongleRole(localRep.serial, 0, 0, '0');
        }
        toast(`已关闭中继槽 #${bit} 并停止中继器 ${localRep.serial}`);
        await waitSbyeSettled();
      }
      await refreshDongles();
    } catch (e) {
      toast(String(e), true);
    } finally {
      setLinkingRepeater(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-3.5 overflow-y-auto pr-0.5">
      {/* 1. 顶部接收器与配对工具栏（无 Doorman 时自动置灰专属操作） */}
      <HCard className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 p-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-bold text-zinc-700 dark:text-zinc-200">{tr('目标接收器')}</span>
          <HSelect
            value={dongle?.serial ?? ''}
            options={selectOptions}
            disabled={!dongle}
            onChange={onSelectSerial}
            placeholder={tr(receiverListReady ? '未检测到 Doorman 接收器' : '正在查找接收器…')}
            className="w-80"
          />
          {dongle?.update?.available && (
            <HBadge
              tone="amber"
              dot
              title={tr('点击打开接收器固件升级弹窗')}
              onClick={() => {
                if (flashRunning) return;
                openFlashTarget({ kind: 'dongle', dongle });
              }}
              className="font-mono font-semibold"
            >
              {fmtDongleUpdateBadge(dongle)}
            </HBadge>
          )}
          {dongle && !dongle.update?.available && dongle.update?.blocked && (
            <HBadge tone="zinc" title={tr(dongle.update.blocked)}>
              {tr('不支持升级')}
            </HBadge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <HButton size="sm" variant="secondary" disabled={!receiverListReady || flashRunning || guideOpen}
            title={tr(receiverListReady ? undefined : '正在等待读取接收器列表')}
            onClick={() => openFlashTarget({ kind: 'otaBatch', items: otaItems })}>
            <BoltIcon className="size-3.5" />
            {tr('批量升级固件')}{tr(otaItems.length > 0 ? ` · ${otaItems.length}` : '')}
          </HButton>
          <HButton
            variant={
              dongle?.pairing
                ? 'amber'
                : wiredBootloaderDevices.length > 0
                  ? 'danger'
                  : 'primary'
            }
            size="sm"
            onClick={() => {
              const hasPaired = Boolean((dongle?.slots ?? []).some((s) => s?.used));
              const nextTab =
                wiredBootloaderDevices.length > 0
                  ? 'add'
                  : hasPaired
                    ? 'paired'
                    : usbFlashableCount > 0
                      ? 'add'
                      : 'paired';
              setManageTab(nextTab);
              setManageModalOpen(true);
              if (!dongle) void refreshDongles();
              void scanUsb(true);
            }}
          >
            {dongle?.pairing ? (
              <WifiIcon className="size-3.5 animate-pulse" />
            ) : wiredBootloaderDevices.length > 0 ? (
              <WrenchScrewdriverIcon className="size-3.5" />
            ) : (
              <PlusIcon className="size-3.5" />
            )}
            <span>
              {tr(dongle?.pairing
                ? '配对中 · 管理设备'
                : wiredBootloaderDevices.length > 0
                  ? '管理设备 · 刷机模式'
                  : '管理设备')}
            </span>
            {!dongle?.pairing && usbFlashableCount > 0 && (
              <span className="rounded-md bg-black/15 px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-bold tabular-nums dark:bg-white/20">
                USB {usbFlashableCount}
              </span>
            )}
          </HButton>
        </div>
      </HCard>

      {/* 2. 主双栏交互区：左列（设备状态 HUD + 整合后的中继与无线连接）+ 右列（全高度 10 槽位设备列表） */}
      <div className="grid shrink-0 grid-cols-12 items-stretch gap-3.5">
        {/* 左列：设备状态 + 中继与无线连接（拓扑图与中继开关整合） */}
        <div className="col-span-6 flex flex-col gap-3.5">
          {/* 左上：逃离塔科夫同款战术人体电量 HUD */}
          <HCard className="flex h-[396px] flex-col p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                {tr('设备状态')}
              </span>
            </div>

            <TarkovBodyHud
              isDark={isDark}
              hmdStatus={hmdHudStatus}
              slotStatuses={slotStatuses}
              draggingActive={Boolean(activeDrag)}
              hoverSlot={hoverBodySlot}
              showSkinToggle
              onUnbindSlot={(slotId) => void handleUnbindSlot(slotId)}
              className="min-h-0 flex-1"
              svgClassName="h-full w-full"
            />
          </HCard>

          {/* 左下：中继与无线连接（左侧链路拓扑图 + 右侧中继开关整合） */}
          <HCard
            className={`flex flex-1 flex-col gap-2.5 p-3.5 transition-opacity ${
              !dongle ? 'opacity-55' : ''
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                {tr('中继与无线连接')}
              </span>
              <div className="flex items-center gap-2">
                {dongle && !wiredPair.includes(dongle.serial) && dongle.firmware >= 0x0035 && (
                  <>
                    <ControlHelp label="允许无线中继" text="空闲的接收器可自动充当无线中继。关闭后，它会切回主接收器。" />
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                      <span>{tr('允许无线中继')}</span>
                      <HSwitch
                        ariaLabel="允许无线中继"
                        checked={dongle.repeaterEnabled !== false}
                        disabled={linkingRepeater || flashRunning}
                        onChange={async (next) => {
                          setLinkingRepeater(true);
                          try {
                            const wasRepeater = dongle.role === 'repeater';
                            setDongleOptimistic(
                              dongle.serial,
                              {
                                repeaterEnabled: next,
                                ...(!next && wasRepeater ? { role: 'main' as const } : {}),
                              },
                              2800,
                            );
                            await sendDongleRepeaterMode(dongle.serial, next);
                            if (!next && wasRepeater) {
                              const matchedMain = viewDongles.find(
                                (m) =>
                                  m.serial !== dongle.serial &&
                                  m.role === 'main' &&
                                  Boolean(m.netBase) &&
                                  Boolean(dongle.mainBase) &&
                                  m.netBase.toLowerCase() === dongle.mainBase.toLowerCase(),
                              );
                              if (matchedMain && dongle.satId >= 0 && dongle.satId <= 1) {
                                const nextMask = (matchedMain.satMask & ~(1 << dongle.satId)) & 0x03;
                                const nextAuto =
                                  ((matchedMain.autoMask ?? 0) & ~(1 << dongle.satId)) & 0x03;
                                setDongleOptimistic(
                                  matchedMain.serial,
                                  { satMask: nextMask, autoMask: nextAuto },
                                  2800,
                                );
                                if (!dongle.autoRepeater && nextMask !== matchedMain.satMask) {
                                  await sendDongleRepeaters(matchedMain.serial, nextMask, true);
                                }
                              }
                              toast('已关闭中继模式并切回主接收器');
                              await waitSbyeSettled();
                            } else {
                              toast(
                                next
                                  ? '已允许该接收器空闲时自动作为无线中继'
                                  : '已禁止该接收器自动变为无线中继',
                              );
                            }
                            await refreshDongles();
                          } catch (e) {
                            toast(String(e), true);
                          } finally {
                            setLinkingRepeater(false);
                          }
                        }}
                      />
                    </label>
                  </>
                )}
                {dongle ? (
                  <HBadge tone="zinc" className="font-mono">
                    {tr(wiredPair.includes(dongle.serial)
                      ? `有线 ${wiredPair[0] === dongle.serial ? 'A' : 'B'} · ${dongle.netBase}`
                      : dongle.role === 'repeater' ? `中继 Sat#${dongle.satId}` : `主收 · ${dongle.netBase}`)}
                  </HBadge>
                ) : (
                  <HBadge tone="zinc">{tr('仅限 Doorman')}</HBadge>
                )}
              </div>
            </div>

            <WiredRelayControls dongles={viewDongles} selected={dongle} pair={wiredPair}
              busy={linkingRepeater || flashRunning} setBusy={setLinkingRepeater} refresh={refreshDongles} toast={toast} />
            <div className={dongle && wiredPair.includes(dongle.serial) ? 'hidden' : 'contents'}>
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 lg:grid-cols-[minmax(0,1.25fr)_minmax(215px,1fr)]">
              <div className="glass-well relative min-h-[178px] overflow-hidden rounded-2xl">
                <canvas
                  ref={topoCanvasRef}
                  className={`h-full w-full ${!dongle ? 'invisible' : ''}`}
                />
              </div>

              <div className="flex min-w-0 flex-col justify-between gap-2">
                {!dongle ? (
                  <div className="pointer-events-none flex flex-1 flex-col justify-between gap-2 opacity-60 select-none">
                    {[0, 1].map((id) => (
                      <div
                        key={id}
                        className="glass-well flex flex-1 items-center justify-between gap-2 rounded-2xl px-3 py-2"
                      >
                        <div>
                          <div className="flex items-center gap-1 text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                            {tr('中继槽 #')}{id}
                            <ControlHelp label={`中继槽 #${id}`} text="连接主接收器后，才可以在这里启用中继。" />
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] text-zinc-400">{tr('未接入')}</div>
                        </div>
                        <HSwitch ariaLabel={`启用中继槽 #${id}`} checked={false} disabled onChange={() => {}} />
                      </div>
                    ))}
                  </div>
                ) : dongle.role === 'repeater' ? (
                  <div className="glass-well flex flex-1 flex-col justify-between gap-2.5 rounded-2xl p-3">
                    <div className="min-w-0 text-xs leading-relaxed text-zinc-700 dark:text-zinc-200">
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400">{tr('当前为中继器模式')}</div>
                      <div className="mt-1">
                        {tr('主接收器')}{' '}
                        <span className="font-mono font-bold text-zinc-900 dark:text-white">
                          {tr(dongle.mainBase)}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                        {tr(dongle.satSynced ? `已同步 (${dongle.satMainRssi} dBm)` : '未同步')}
                      </div>
                    </div>
                    <HButton
                      variant="soft"
                      size="sm"
                      disabled={linkingRepeater}
                      onClick={async () => {
                        setLinkingRepeater(true);
                        try {
                          setDongleOptimistic(
                            dongle.serial,
                            {
                              role: 'main',
                              ...(dongle.firmware >= 0x0035 ? { repeaterEnabled: false } : {}),
                            },
                            2800,
                          );
                          // On fw >= 0x0035, cmd 0x31(0) clears BOTH manual role and auto_rep,
                          // persists ROLE_F_NO_AUTO so it does not auto-rejoin 1s later, and sends SBYE.
                          if (dongle.firmware >= 0x0035) {
                            await sendDongleRepeaterMode(dongle.serial, false);
                          } else {
                            await sendDongleRole(dongle.serial, 0, 0, '0');
                          }
                          const matchedMain = viewDongles.find(
                            (m) =>
                              m.serial !== dongle.serial &&
                              m.role === 'main' &&
                              Boolean(m.netBase) &&
                              Boolean(dongle.mainBase) &&
                              m.netBase.toLowerCase() === dongle.mainBase.toLowerCase(),
                          );
                          if (matchedMain && dongle.satId >= 0 && dongle.satId <= 1) {
                            const nextMask = (matchedMain.satMask & ~(1 << dongle.satId)) & 0x03;
                            const nextAuto =
                              ((matchedMain.autoMask ?? 0) & ~(1 << dongle.satId)) & 0x03;
                            setDongleOptimistic(
                              matchedMain.serial,
                              { satMask: nextMask, autoMask: nextAuto },
                              2800,
                            );
                            if (!dongle.autoRepeater && nextMask !== matchedMain.satMask) {
                              await sendDongleRepeaters(matchedMain.serial, nextMask, true);
                            }
                          }
                          toast('已关闭中继并切回主接收器角色');
                          await waitSbyeSettled();
                          await refreshDongles();
                        } catch (e) {
                          toast(String(e), true);
                        } finally {
                          setLinkingRepeater(false);
                        }
                      }}
                    >
                      {tr('切回主接收器')}
                    </HButton>
                  </div>
                ) : (
                  <div className="flex flex-1 flex-col justify-between gap-2">
                    {[0, 1].map((id) => {
                      const enabled = ((dongle.satMask >> id) & 1) !== 0;
                      const relaySats = dongle.relaySats ?? [];
                      const rs = relaySats.find((r) => r?.id === id) ?? relaySats[id];
                      const isWireless =
                        Boolean(rs?.wireless) || (((dongle.autoMask ?? 0) >> id) & 1) !== 0;
                      const localRep = findLocalRepeaterForSlot(dongle, id, rs);
                      const externalWirelessOnly = enabled && isWireless && !localRep;
                      const rssiVal =
                        rs && rs.hearsMainRssi < 0
                          ? rs.hearsMainRssi
                          : rs && rs.heardRssi < 0
                            ? rs.heardRssi
                            : 0;
                      return (
                        <div
                          key={id}
                          className="glass-well flex flex-1 items-center justify-between gap-2 rounded-2xl px-3 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
                              <span>{tr('中继槽 #')}{id}</span>
                              {!externalWirelessOnly && (
                                <ControlHelp label={`中继槽 #${id}`} text="启用后，主接收器可通过这个中继器收发数据。关闭会断开该中继。" />
                              )}
                              {enabled && isWireless && (
                                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                  {tr(localRep ? '自动·USB' : '无线自动')}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                              {tr(!enabled
                                ? '未启用'
                                : `${rs && Number.isFinite(rs.acceptedPerSec) ? rs.acceptedPerSec.toFixed(0) : '0'} pkt/s${rssiVal < 0 ? ` · ${rssiVal} dBm` : ''}`)}
                            </div>
                            {enabled && rs?.autoSerial && (
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <span
                                  className="truncate font-mono text-[10px] text-zinc-500 dark:text-zinc-400"
                                  title={`${rs.autoSerial}${rs.autoBoardName ? ` · ${rs.autoBoardName}` : ''}`}
                                >
                                  {rs.autoSerial}
                                  {tr(rs.autoFirmware ? ` · ${fmtFwHex(rs.autoFirmware)}` : '')}
                                </span>
                                {(rs.updateAvailable === true ||
                                  (rs.updateAvailable === undefined &&
                                    rs.autoFirmware >= 0x0035 &&
                                    dongle.firmware > rs.autoFirmware)) && (
                                  <HBadge
                                    tone="amber"
                                    dot
                                    title={msg('点击通过主接收器无线升级中继器 {0}', rs.autoSerial)}
                                    onClick={() => {
                                      if (flashRunning) return;
                                      openFlashTarget({
                                        kind: 'repeater',
                                        dongle,
                                        satId: id,
                                        sat: rs,
                                      });
                                    }}
                                    className="px-2 py-0.5 text-[10.5px] font-semibold"
                                  >
                                    {tr('可更新')}
                                  </HBadge>
                                )}
                              </div>
                            )}
                          </div>
                          {externalWirelessOnly ? (
                            <HBadge
                              tone="zinc"
                              title={tr('无法从主接收器断开。请将中继器接入电脑，关闭它的「允许无线中继」。')}
                            >
                              {tr('外接自动')}
                            </HBadge>
                          ) : (
                            <HSwitch
                              ariaLabel={`启用中继槽 #${id}`}
                              checked={enabled}
                              disabled={linkingRepeater}
                              onChange={() => void toggleSatMask(id)}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {!dongle ? (
              <div className="glass-well pointer-events-none flex items-center justify-end gap-2 rounded-2xl px-3 py-1.5 text-[11px] text-zinc-500 opacity-60 select-none dark:text-zinc-400">
                <HButton variant="secondary" size="xs" disabled>
                  {tr('手动输入主接收器地址')}
                </HButton>
              </div>
            ) : dongle.role === 'main' ? (
              <div>
                <HCollapse open={!manualMainMode}>
                  {mainCandidates.length > 0 && targetMain ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2">
                        <HSelect
                          value={targetMain.serial}
                          options={mainCandidateOptions}
                          onChange={(ser) => {
                            setSelectedMainSerial(ser);
                            const nextMain = mainCandidates.find((m) => m.serial === ser);
                            if (nextMain) {
                              setRepSatId(pickFreeSatSlot(nextMain.satMask));
                            }
                          }}
                          className="min-w-0 flex-1"
                        />
                        <HSelect
                          value={repSatId}
                          options={[
                            { value: 0, label: '中继 #0' },
                            { value: 1, label: '中继 #1' },
                          ]}
                          onChange={setRepSatId}
                          className="w-24 shrink-0"
                        />
                        <HButton
                          variant="primary"
                          size="sm"
                          disabled={linkingRepeater}
                          onClick={async () => {
                            setLinkingRepeater(true);
                            try {
                              setDongleOptimistic(dongle.serial, { role: 'repeater' }, 2500);
                              const nextMainMask = (targetMain.satMask | (1 << repSatId)) & 0x03;
                              setDongleOptimistic(
                                targetMain.serial,
                                { satMask: nextMainMask },
                                2500,
                              );
                              await sendDongleRole(
                                dongle.serial,
                                1,
                                repSatId,
                                targetMain.netBase,
                              );
                              await sendDongleRepeaters(targetMain.serial, nextMainMask, true);
                              toast(`已自动绑定至主接收器 ${targetMain.serial} (Sat #${repSatId})`);
                              await refreshDongles();
                            } catch (e) {
                              toast(String(e), true);
                            } finally {
                              setLinkingRepeater(false);
                            }
                          }}
                        >
                          {tr('设为中继器')}
                        </HButton>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
                        <span>{tr('已自动发现')} {mainCandidates.length} {tr('台本机主接收器')}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setRepMainHex(targetMain.netBase);
                            setManualMainMode(true);
                          }}
                          className="cursor-pointer font-medium text-zinc-600 underline-offset-2 transition-colors hover:text-zinc-900 hover:underline dark:text-zinc-400 dark:hover:text-zinc-100"
                        >
                          {tr('手动填地址')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="glass-well flex items-center justify-between gap-2 rounded-2xl px-3 py-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span className="min-w-0 leading-4">{tr('未找到其他主接收器。请将两个接收器都插入电脑。')}</span>
                      <button
                        type="button"
                        onClick={() => setManualMainMode(true)}
                        className="shrink-0 cursor-pointer font-medium text-zinc-700 underline-offset-2 transition-colors hover:text-zinc-950 hover:underline dark:text-zinc-300 dark:hover:text-white"
                      >
                        {tr('手动输入主接收器地址')}
                      </button>
                    </div>
                  )}
                </HCollapse>

                <HCollapse open={manualMainMode}>
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2">
                      <HInput
                        mono
                        value={repMainHex}
                        onChange={setRepMainHex}
                        placeholder={tr('主接收器地址（6 至 8 位）')}
                        className="min-w-0 flex-1"
                      />
                      <HSelect
                        value={repSatId}
                        options={[
                          { value: 0, label: '中继 #0' },
                          { value: 1, label: '中继 #1' },
                        ]}
                        onChange={setRepSatId}
                        className="w-24 shrink-0"
                      />
                      <HButton
                        variant="secondary"
                        size="sm"
                        disabled={linkingRepeater}
                        onClick={async () => {
                          const hex = repMainHex.trim();
                          if (!/^[0-9a-fA-F]{6,8}$/.test(hex) || /^0+$/.test(hex)) {
                            toast('地址应为 6 至 8 位，只能用 0–9 和 A–F，不能全为 0', true);
                            return;
                          }
                          setLinkingRepeater(true);
                          try {
                            setDongleOptimistic(dongle.serial, { role: 'repeater' }, 2500);
                            await sendDongleRole(dongle.serial, 1, repSatId, hex);
                            toast('已切换为无线中继器');
                            await refreshDongles();
                          } catch (e) {
                            toast(String(e), true);
                          } finally {
                            setLinkingRepeater(false);
                          }
                        }}
                      >
                        {tr('设为中继')}
                      </HButton>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={() => setManualMainMode(false)}
                        className="cursor-pointer text-[11px] font-medium text-zinc-600 underline-offset-2 transition-colors hover:text-zinc-900 hover:underline dark:text-zinc-400 dark:hover:text-zinc-100"
                      >
                        {tr(mainCandidates.length > 0 ? '返回自动发现' : '收起手动输入')}
                      </button>
                    </div>
                  </div>
                </HCollapse>
              </div>
            ) : null}
            </div>
          </HCard>
        </div>

        {/* 右列：全高度接收器 10 槽位与原装设备列表（按住拖至左侧部位绑定，全部直接展示） */}
        <HCard className="col-span-6 flex flex-col p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2 dark:border-white/10">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="text-sm font-bold text-zinc-900 dark:text-white">
                {tr(dongle ? 'Doorman 接收器槽位' : '已连接追踪设备')}
              </span>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {tr('拖到左侧人形图，绑定身体部位')}
              </span>
            </div>
            <TrackerHealth rows={health} names={trackerLabels} />
            <HButton
              variant="danger"
              size="sm"
              className="shrink-0 whitespace-nowrap"
              title={tr('关闭所有接收器上的在线手柄和追踪器，不影响头显和基站')}
              disabled={powerBlocked || !powerTargets.length}
              onClick={() => void powerOffAll()}
            >
              {poweringOff ? <ArrowPathIcon className="size-3.5 animate-spin" /> : <PowerIcon className="size-3.5" />}
              {poweringOff ? tr('正在发送关机指令…') : tr('关闭所有设备')}
              {!poweringOff && <span className="tabular-nums">({powerTargets.length})</span>}
            </HButton>
          </div>

          {checkingPower && <div className="mb-2 text-xs text-zinc-600 dark:text-zinc-300" role="status">{tr('正在核对关机结果…')}</div>}
          {powerSummary && <div role="status" className="glass-well mb-2 space-y-1 rounded-xl p-2 text-xs break-words text-zinc-800 dark:text-zinc-200">
            <div className="flex flex-wrap items-center gap-2">
              <span>{tr('已离线')} {powerSummary.offline.length}</span>
              {powerSummary.online.length > 0 && <HButton size="xs" variant="secondary"
                disabled={powerBlocked} onClick={()=>void powerOffAll(powerSummary.online)}>{tr('仅重试仍在线设备')}</HButton>}
              <button className="ml-auto cursor-pointer" aria-label={tr('关闭')} onClick={()=>setPowerSummary(null)}><XMarkIcon className="size-4" /></button>
            </div>
            {powerSummary.online.length > 0 && <div className="text-amber-600 dark:text-amber-300">{tr('仍在线')} · {joinNames(powerSummary.online.map(t=>t.label))}</div>}
            {powerSummary.unknown.length > 0 && <div>{tr('无法确认')} · {joinNames(powerSummary.unknown)}</div>}
            {powerSummary.skipped.length > 0 && <div>{tr('已跳过')} · {joinNames(powerSummary.skipped)}</div>}
          </div>}
          <div className="flex flex-1 flex-col gap-1.5">
            {dongle ? (
              <>
                {(dongle.slots ?? []).map((sl) => {
                  const itemKey = `slot:${dongle.serial}:${sl.slot}`;
                  const prelimBoundSlotId =
                    itemToBodySlot[itemKey] ??
                    (sl.serial ? itemToBodySlot[`lh:${sl.serial}`] : undefined);
                  const prelimRemembered = prelimBoundSlotId
                    ? (writerRef.current?.confirmed[prelimBoundSlotId]?.serial?.trim() ?? '')
                    : '';
                  const tel = resolveSlotTelemetry(dongle.serial, sl, liveState, prelimRemembered);
                  const liveSlotSerial = sl.serial || tel.device?.serial || '';
                  const boundSlotId =
                    itemToBodySlot[itemKey] ??
                    (liveSlotSerial ? itemToBodySlot[`lh:${liveSlotSerial}`] : undefined);
                  const partShort = boundSlotId ? TARKOV_SLOT_BY_ID[boundSlotId].shortName : '';
                  const rememberedSerial = boundSlotId
                    ? (writerRef.current?.confirmed[boundSlotId]?.serial?.trim() ?? '')
                    : '';

                  const batPct = tel.battery;
                  const rx = tel.receiver;
                  const rxUpdating = Boolean(
                    rx?.update && rx.update !== 'none' && rx.update !== 'done',
                  );
                  const rxIncompatible = Boolean(rx?.radioIncompatible || sl.radioIncompatible);
                  const hasRadioUpdate = slotNeedsRadioUpdate(sl);
                  const rxOtaPct = Math.round(
                    Math.max(0, Math.min(1, rx?.updateProgress ?? 0)) * 100,
                  );
                  const idLabel = sl.used
                    ? liveSlotSerial || rememberedSerial || sl.pairId || sl.model || tr('已配对设备')
                    : tr('空槽位');
                  const rawTuningSer = (liveSlotSerial || rememberedSerial).trim();
                  const tuningSerial = rawTuningSer.toUpperCase().startsWith('LHR-')
                    ? normalizeTrackingDeviceSerial(rawTuningSer)
                    : '';
                  const hasCustomTuning = Boolean(tuningSerial && deviceTuningMap[tuningSerial]);
                  const lossVal = Math.max(
                    0,
                    Number.isFinite(sl.lossPercent) ? sl.lossPercent : 0,
                  );
                  const isBeingDragged = activeDrag?.itemKey === itemKey;

                  return (
                    <div
                      key={sl.slot}
                      onPointerDown={
                        sl.used
                          ? (e) =>
                              startItemPointerDrag(e, {
                                itemKey,
                                kind: 'doorman',
                                dongleSerial: dongle.serial,
                                slotIndex: sl.slot,
                                badge: `S${sl.slot}`,
                                label: idLabel,
                                battery: batPct,
                              })
                          : undefined
                      }
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 ring-1 ring-inset transition select-none ${
                        sl.used ? 'cursor-grab active:cursor-grabbing' : 'opacity-45'
                      } ${isBeingDragged ? 'opacity-40 ring-emerald-500/50' : ''} ${
                        sl.active
                          ? 'bg-zinc-900/[0.055] ring-zinc-900/15 hover:bg-zinc-900/[0.08] dark:bg-white/[0.065] dark:ring-white/15 dark:hover:bg-white/[0.095]'
                          : sl.used
                            ? 'bg-zinc-900/[0.025] ring-zinc-900/[0.07] opacity-55 saturate-0 hover:opacity-80 dark:bg-white/[0.02] dark:ring-white/[0.07]'
                            : 'bg-zinc-900/[0.02] ring-zinc-900/[0.06] dark:bg-white/[0.015] dark:ring-white/[0.06]'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                          {sl.used && (
                            <span
                              aria-hidden="true"
                              className="font-mono text-xs leading-none text-zinc-400 dark:text-zinc-500"
                              title={tr('按住拖动到左侧小人')}
                            >
                              ⋮⋮
                            </span>
                          )}
                          <span
                            className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] ${
                              sl.active
                                ? 'bg-zinc-900/[0.07] text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200'
                                : 'bg-zinc-900/[0.05] text-zinc-400 dark:bg-white/[0.05] dark:text-zinc-500'
                            }`}
                          >
                            S{sl.slot}
                          </span>
                          <span
                            className={`truncate font-mono ${
                              sl.active
                                ? 'text-zinc-900 dark:text-zinc-100'
                                : sl.used
                                  ? 'text-zinc-400 dark:text-zinc-500'
                                  : 'font-sans font-medium text-zinc-400 dark:text-zinc-500'
                            }`}
                          >
                            {idLabel}
                          </span>

                          {sl.used && partShort && (
                            <HBadge
                              tone={sl.active ? 'emerald' : 'zinc'}
                              className="px-2 py-0.5 font-bold"
                            >
                              ({tr(partShort)})
                            </HBadge>
                          )}

                          {sl.used && hasCustomTuning && (
                            <HBadge
                              tone="sky"
                              title={tr('此设备单独保存了追踪设置，不再跟随全局设置')}
                              className="px-1.5 py-0.5 text-[10.5px] font-semibold"
                            >
                              {tr('独立参数')}
                            </HBadge>
                          )}

                          {rxUpdating && (
                            <HBadge tone="sky" className="px-2 py-0.5 font-mono text-[10.5px]">
                              {tr('无线升级')} {rxOtaPct}%
                            </HBadge>
                          )}

                          {!rxUpdating && sl.used && sl.radioIncompatible && !hasRadioUpdate && (
                            <HBadge tone="rose" dot title={tr('当前无线电与驱动不兼容，固件包中没有适用的更新。请核对软件和驱动版本。')}>
                              {tr('驱动不兼容')}
                            </HBadge>
                          )}

                          {!rxUpdating && hasRadioUpdate && (
                            <HBadge
                              tone={rxIncompatible ? 'rose' : 'amber'}
                              dot
                              title={
                                tr(rxIncompatible
                                  ? '无线固件与当前驱动不兼容，点击打开无线升级弹窗'
                                  : '检测到新版 Doorman 无线固件，点击打开无线升级弹窗')
                              }
                              onClick={() => {
                                if (flashRunning) return;
                                openFlashTarget({
                                  kind: 'slotRadio',
                                  dongle,
                                  slot: sl,
                                  receiver: rx,
                                });
                              }}
                              className="px-2 py-0.5 text-[10.5px] font-semibold"
                            >
                              {tr(rxIncompatible ? '需更新' : '可更新')}
                            </HBadge>
                          )}
                        </div>

                        {sl.active && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-4 font-mono text-[10.5px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            {batPct !== null && (
                              <>
                                <span className={`font-semibold ${batteryTextClass(batPct)}`}>
                                  {tr('电量')} {batPct}%{tr(tel.charging ? '⚡' : '')}
                                </span>
                                <span>·</span>
                              </>
                            )}
                            <span
                              className={
                                lossVal >= 5
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : lossVal >= 1
                                    ? 'text-amber-600 dark:text-amber-300'
                                    : ''
                              }
                            >
                              {tr('丢包')} {lossVal.toFixed(1)}%
                            </span>
                            <span>·</span>
                            <span>{sl.rssiDongle} dBm</span>
                            <span>·</span>
                            <span>{Number.isFinite(sl.framesPerSec) ? sl.framesPerSec.toFixed(0) : '0'} fps</span>
                          </div>
                        )}

                        <HCollapse open={Boolean(rxUpdating)} innerClassName="pt-1.5 pl-4 pr-2">
                          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-900/12 dark:bg-white/10">
                            <div
                              className="xjb-progress-fill h-full w-full origin-left transition-transform duration-150"
                              style={{ transform: `scaleX(${rxOtaPct / 100})` }}
                            />
                          </div>
                        </HCollapse>

                        <HCollapse open={Boolean(rx?.updateError)} innerClassName="pt-1 pl-4">
                          <div className="truncate text-[10.5px] text-rose-600 dark:text-rose-400">
                            {tr('无线固件升级失败，')}{tr(rx?.updateError)}
                          </div>
                        </HCollapse>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5" data-no-drag>
                        {sl.used && tuningSerial && (
                          <HButton
                            variant="secondary"
                            size="xs"
                            title={tr('单独调整此设备的追踪设置，其他设备不受影响')}
                            onClick={() =>
                              setTuningModalTarget({
                                serial: tuningSerial,
                                partLabel: partShort || (sl.nickname ?? '').trim() || undefined,
                                badge: `S${sl.slot}`,
                                model: sl.model || tel.device?.model || undefined,
                              })
                            }
                          >
                            {tr('追踪设置')}
                          </HButton>
                        )}
                        {sl.active && (
                          <>
                            <HButton
                              variant="secondary"
                              size="xs"
                              onClick={() => {
                                if (telemetryConnected && liveSlotSerial) {
                                  void sendTelemetryCmd({
                                    cmd: 'identify',
                                    serial: liveSlotSerial,
                                  }).catch((e) => toast(String(e), true));
                                  return;
                                }
                                void callBridge('dongles.identify', {
                                  serial: dongle.serial,
                                  slot: sl.slot,
                                }).catch((e) => toast(String(e), true));
                              }}
                            >
                              {tr('闪灯')}
                            </HButton>
                            <HButton
                              variant="secondary"
                              size="xs"
                              disabled={powerBlocked || rxUpdating}
                              onClick={() => {
                                if (telemetryConnected && liveSlotSerial) {
                                  void sendTelemetryCmd({
                                    cmd: 'powerOff',
                                    serial: liveSlotSerial,
                                  }, true).catch((e) => toast(String(e), true));
                                  return;
                                }
                                void callBridge('dongles.power_off', {
                                  serial: dongle.serial,
                                  ...(/^[0-9a-f]{16}$/i.test(sl.pairId) ? {expectedPairId:sl.pairId} : {}),
                                  slot: sl.slot,
                                }).catch((e) => toast(String(e), true));
                              }}
                            >
                              {tr('关机')}
                            </HButton>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}

                {/* 混合场景：除 Doorman 外另有通过头显/原装棒接入的手柄或追踪器 */}
                {stockDevices.length > 0 && (
                  <div className="pt-2">
                    <div className="mb-1.5 px-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                      {tr('原装接收器设备')}
                    </div>
                    <div className="space-y-2">
                      {stockDevices.map((dv) => {
                        const itemKey = `lh:${dv.serial}`;
                        const boundSlotId = itemToBodySlot[itemKey];
                        const partShort = boundSlotId
                          ? TARKOV_SLOT_BY_ID[boundSlotId].shortName
                          : (stockLabels[dv.serial] ?? '');
                        const batPct = normalizeBattery(dv.battery);
                        const tuningSerial = normalizeTrackingDeviceSerial(dv.serial);
                        const hasCustomTuning = Boolean(
                          tuningSerial && deviceTuningMap[tuningSerial],
                        );
                        return (
                          <div
                            key={dv.serial}
                            onPointerDown={(e) =>
                              startItemPointerDrag(e, {
                                itemKey,
                                kind: 'stock',
                                deviceSerial: dv.serial,
                                badge: '原装',
                                label: dv.serial,
                                battery: batPct,
                              })
                            }
                            className={`flex cursor-grab flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 ring-1 ring-inset transition select-none active:cursor-grabbing ${
                              dv.connected
                                ? 'bg-white/55 ring-zinc-900/[0.08] dark:bg-white/[0.04] dark:ring-white/10'
                                : 'bg-zinc-900/[0.025] ring-zinc-900/[0.07] opacity-55 saturate-0 hover:opacity-80 dark:bg-white/[0.02] dark:ring-white/[0.07]'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                                <span className="font-mono text-zinc-400">⋮⋮</span>
                                <HBadge tone="zinc" className="px-1.5 py-0.5 text-[10.5px]">
                                  {tr('原装')}
                                </HBadge>
                                <span
                                  className={`truncate font-mono ${
                                    dv.connected
                                      ? 'text-zinc-900 dark:text-zinc-100'
                                      : 'text-zinc-400 dark:text-zinc-500'
                                  }`}
                                >
                                  {dv.serial}
                                </span>
                                {partShort && (
                                  <HBadge
                                    tone={dv.connected ? 'emerald' : 'zinc'}
                                    className="px-2 py-0.5 font-bold"
                                  >
                                    ({tr(partShort)})
                                  </HBadge>
                                )}
                                {hasCustomTuning && (
                                  <HBadge
                                    tone="sky"
                                    title={tr('此设备单独保存了追踪设置，不再跟随全局设置')}
                                    className="px-1.5 py-0.5 text-[10.5px] font-semibold"
                                  >
                                    {tr('独立参数')}
                                  </HBadge>
                                )}
                              </div>
                              {dv.connected && (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-4 font-mono text-[10.5px] tabular-nums text-zinc-500 dark:text-zinc-400">
                                  {batPct !== null && (
                                    <>
                                      <span className={`font-semibold ${batteryTextClass(batPct)}`}>
                                        {tr('电量')} {batPct}%{tr(dv.charging ? '⚡' : '')}
                                      </span>
                                      <span>·</span>
                                    </>
                                  )}
                                  <span className="font-sans">
                                    {dv.model || tr('Lighthouse 设备')} {tr('· 检测到')} {dv.basesSeen} {tr('台基站')}
                                  </span>
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5" data-no-drag>
                              {tuningSerial && (
                                <HButton
                                  variant="secondary"
                                  size="xs"
                                  title={tr('单独调整此设备的追踪设置，其他设备不受影响')}
                                  onClick={() =>
                                    setTuningModalTarget({
                                      serial: tuningSerial,
                                      partLabel: partShort || undefined,
                                      badge: '原装',
                                      model: dv.model || undefined,
                                    })
                                  }
                                >
                                  {tr('追踪设置')}
                                </HButton>
                              )}
                              <HButton
                                variant="secondary"
                                size="xs"
                                onClick={() =>
                                  void sendTelemetryCmd({ cmd: 'identify', serial: dv.serial }).catch(
                                    (e) => toast(String(e), true),
                                  )
                                }
                              >
                                <BoltIcon className="size-3" />
                                {tr('闪灯')}
                              </HButton>
                              <HButton
                                variant="danger"
                                size="xs"
                                disabled={powerBlocked || !powerTargets.some(t=>'device' in t && t.device===dv.serial)}
                                onClick={() =>
                                  void sendTelemetryCmd({ cmd: 'powerOff', serial: dv.serial }, true).catch(
                                    (e) => toast(String(e), true),
                                  )
                                }
                              >
                                <PowerIcon className="size-3" />
                                {tr('关机')}
                              </HButton>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            ) : stockDevices.length > 0 ? (
              /* 纯原装接收器模式（未刷 Doorman）：原装追踪器照样可拖到塔科夫小人上显示电量与部位，Doorman 专属单槽解绑置灰 */
              stockDevices.map((dv) => {
                const itemKey = `lh:${dv.serial}`;
                const boundSlotId = itemToBodySlot[itemKey];
                const partShort = boundSlotId
                  ? TARKOV_SLOT_BY_ID[boundSlotId].shortName
                  : (stockLabels[dv.serial] ?? '');
                const batPct = normalizeBattery(dv.battery);
                const isBeingDragged = activeDrag?.itemKey === itemKey;
                const tuningSerial = normalizeTrackingDeviceSerial(dv.serial);
                const hasCustomTuning = Boolean(tuningSerial && deviceTuningMap[tuningSerial]);

                return (
                  <div
                    key={dv.serial}
                    onPointerDown={(e) =>
                      startItemPointerDrag(e, {
                        itemKey,
                        kind: 'stock',
                        deviceSerial: dv.serial,
                        badge: '原装',
                        label: dv.serial,
                        battery: batPct,
                      })
                    }
                    className={`flex cursor-grab flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5 ring-1 ring-inset transition select-none active:cursor-grabbing ${
                      isBeingDragged ? 'opacity-40 ring-emerald-500/50' : ''
                    } ${
                      dv.connected
                        ? 'bg-white/60 ring-zinc-900/[0.09] dark:bg-white/[0.05] dark:ring-white/12'
                        : 'bg-zinc-900/[0.025] ring-zinc-900/[0.07] opacity-55 saturate-0 hover:opacity-80 dark:bg-white/[0.02] dark:ring-white/[0.07]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                        <span className="font-mono text-zinc-400 dark:text-zinc-500">⋮⋮</span>
                        <span className="rounded-md bg-zinc-900/[0.07] px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">
                          {tr('原装无线')}
                        </span>
                        <span
                          className={`truncate font-mono ${
                            dv.connected
                              ? 'text-zinc-900 dark:text-zinc-100'
                              : 'text-zinc-400 dark:text-zinc-500'
                          }`}
                        >
                          {dv.serial}
                        </span>
                        {partShort && (
                          <HBadge
                            tone={dv.connected ? 'emerald' : 'zinc'}
                            className="px-2 py-0.5 font-bold"
                          >
                            ({tr(partShort)})
                          </HBadge>
                        )}
                        {hasCustomTuning && (
                          <HBadge
                            tone="sky"
                            title={tr('此设备单独保存了追踪设置，不再跟随全局设置')}
                            className="px-1.5 py-0.5 text-[10.5px] font-semibold"
                          >
                            {tr('独立参数')}
                          </HBadge>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-4 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                        {dv.connected && batPct !== null && (
                          <>
                            <span className={`font-semibold ${batteryTextClass(batPct)}`}>
                              {tr('电量')} {batPct}%{tr(dv.charging ? '⚡' : '')}
                            </span>
                            <span>·</span>
                          </>
                        )}
                        <span className="font-sans">
                          {dv.model || tr('Lighthouse 设备')} {tr('· 检测到')} {dv.basesSeen} {tr('台基站')}
                        </span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5" data-no-drag>
                      {tuningSerial && (
                        <HButton
                          variant="secondary"
                          size="xs"
                          title={tr('单独调整此设备的追踪设置，其他设备不受影响')}
                          onClick={() =>
                            setTuningModalTarget({
                              serial: tuningSerial,
                              partLabel: partShort || undefined,
                              badge: '原装无线',
                              model: dv.model || undefined,
                            })
                          }
                        >
                          {tr('追踪设置')}
                        </HButton>
                      )}
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={!dv.connected}
                        onClick={() =>
                          void sendTelemetryCmd({ cmd: 'identify', serial: dv.serial }).catch((e) =>
                            toast(String(e), true),
                          )
                        }
                      >
                        {tr('闪灯')}
                      </HButton>
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={powerBlocked || !powerTargets.some(t=>'device' in t && t.device===dv.serial)}
                        onClick={() =>
                          void sendTelemetryCmd({ cmd: 'powerOff', serial: dv.serial }, true).catch((e) =>
                            toast(String(e), true),
                          )
                        }
                      >
                        {tr('关机')}
                      </HButton>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="glass-well flex h-full min-h-[260px] items-center justify-center rounded-2xl px-6 text-center">
                <HBadge tone="zinc">{tr('暂无可用追踪设备')}</HBadge>
              </div>
            )}
          </div>
        </HCard>
      </div>

      {/* 战术拖拽跟随浮层芯片 */}
      {activeDrag && (
        <div
          aria-hidden="true"
          style={{
            transform: `translate3d(${dragPos.x + 14}px, ${dragPos.y - 18}px, 0)`,
          }}
          className="pointer-events-none fixed top-0 left-0 z-50 flex items-center gap-2 rounded-xl bg-zinc-900/95 px-3 py-1.5 font-mono text-xs font-bold text-emerald-300 ring-1 ring-emerald-400/60 shadow-2xl dark:bg-zinc-950/95"
        >
          <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10.5px] text-emerald-300">
            {tr(activeDrag.badge)}
          </span>
          <span className="text-white">{activeDrag.label}</span>
          {hoverBodySlot && (
            <span className="text-emerald-400">
              → ({tr(TARKOV_SLOT_BY_ID[hoverBodySlot].shortName)})
            </span>
          )}
        </div>
      )}

      {/* 管理设备弹窗：无线配对设备（解绑/恢复固件） + USB 添加新设备 */}
      {(() => {
        const manageVisible = manageModalOpen && flashTarget === null;
        const pairedSlots = dongle ? (dongle.slots ?? []).filter((s) => Boolean(s?.used)) : [];
        const pairingBusy = !!pairing.status || !!dongle?.pairing || pairing.snapshot.blocked;
        const forgetBlocked = flashRunning || pairingBusy || forgetting || guideOpen;
        const wiredLhCount = wiredBootloaderDevices.length + wiredNormalDevices.length;
        const otherUsbCount =
          usbUf2Drives.length +
          normalizedDfuDevices.length +
          usbSlimevrReceivers.length +
          usbBaseStations.length;

        const resolveSlotSerial = (sl: BridgeDongleSlot): string => {
          const direct = (sl.serial ?? '').trim();
          if (direct) return direct;
          if (!dongle) return '';
          return resolveSlotTelemetry(dongle.serial, sl, liveState).device?.serial?.trim() ?? '';
        };

        const unmatchedWiredForRestore = wiredNormalDevices.filter(
          (w) =>
            !pairedSlots.some((sl) => {
              const sSer = resolveSlotSerial(sl);
              return sSer && serialMatches(sSer, w.serial);
            }),
        );

        const confirmForget = () => {
          const request = pendingForget;
          if (!request || !manageVisible || forgetBlocked || hardwareJobs.busy) return;
          const current = pairedSlots.find(sl => sl.slot === request.slot);
          if (!current || dongle?.serial !== request.receiver || current.pairId !== request.pairId ||
              resolveSlotSerial(current) !== request.serial) {
            toast(tr('配对设备已变化，请重新选择。'), true);
            return;
          }
          setForgetting(true);
          void handleUnbindPairedSlot(request.receiver, request.slot).finally(() => setForgetting(false));
        };

        return (
          <Dialog
            open={manageVisible}
            onClose={() => setManageModalOpen(false)}
            className={`fixed inset-0 z-50 ${manageVisible ? '' : 'pointer-events-none'}`}
          >
            <DialogBackdrop
              className={`fixed inset-0 bg-zinc-950/50 backdrop-blur-sm data-closed:pointer-events-none dark:bg-black/70 ${
                manageVisible ? '' : 'pointer-events-none'
              }`}
            />

            <div
              className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${
                manageVisible ? '' : 'pointer-events-none'
              }`}
            >
              <DialogPanel className="glass-modal flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl shadow-2xl dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]">
                <div className="h-[3px] w-full shrink-0 bg-[var(--xjb-accent)]" />

                {/* Header + Tab Switcher */}
                <div className="shrink-0 space-y-3 border-b border-zinc-900/[0.08] px-5 pt-4 pb-3.5 dark:border-white/10">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-800 ring-1 ring-inset ring-zinc-900/10 dark:bg-white/[0.07] dark:text-zinc-100 dark:ring-white/12">
                        <CpuChipIcon className="size-4.5" />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <DialogTitle className="text-[15px] font-bold tracking-tight text-zinc-900 dark:text-white">
                          {tr('管理设备')}
                        </DialogTitle>
                        {dongle?.pairing && (
                          <HBadge tone="amber" dot className="px-2 py-0.5 text-[11px]">
                            {pairingLabel(pairing.status, dongle.serial)}
                          </HBadge>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <HButton
                        variant="secondary"
                        size="xs"
                        disabled={scanningUsb || flashRunning}
                        onClick={() => {
                          void (async () => {
                            await scanUsb(true);
                            await refreshDongles();
                          })();
                        }}
                      >
                        <ArrowPathIcon
                          className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                            scanningUsb ? 'animate-spin' : ''
                          }`}
                        />
                        {tr('刷新')}
                      </HButton>
                      <button
                        type="button"
                        aria-label={tr('关闭管理设备窗口')}
                        onClick={() => setManageModalOpen(false)}
                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                      >
                        <XMarkIcon className="size-4" />
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <HSegmented<'paired' | 'add'>
                      value={manageTab}
                      items={[
                        {
                          id: 'paired',
                          label:
                            pairedSlots.length > 0
                              ? `无线配对 (${pairedSlots.length})`
                              : '无线配对',
                        },
                        {
                          id: 'add',
                          label:
                            usbFlashableCount > 0
                              ? `USB 刷写与还原 (${usbFlashableCount})`
                              : 'USB 刷写与还原',
                        },
                      ]}
                      onChange={setManageTab}
                    />

                    {dongle && (
                      <span className="truncate font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                        {dongle.boardName} · {dongle.serial}
                      </span>
                    )}
                  </div>
                </div>

                {/* Scrollable Body */}
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                  {manageTab === 'paired' ? (
                    <>
                      {/* 1. 无线配对控制 */}
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-900/[0.08] bg-white/80 px-4 py-3 dark:border-white/[0.08] dark:bg-white/[0.025]">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-zinc-900 dark:text-white">
                            {tr('接收器配对')}
                          </span>
                          {dongle ? (
                            <HBadge tone="zinc" className="font-mono text-[11px] tabular-nums">
                              {tr('在线')} {dongle.joined} {tr('/ 已配对')} {dongle.paired}
                            </HBadge>
                          ) : (
                            <HBadge tone="zinc" className="text-[11px]">
                              {tr(!receiverListReady ? '正在查找接收器…' : telemetryConnected ? 'SteamVR 原装模式' : '未接入接收器')}
                            </HBadge>
                          )}
                        </div>

                        {dongle ? (
                          <DoormanPairButton
                            controls={pairing}
                            dongle={dongle}
                            enabled={manageVisible && !flashRunning && !guideOpen && !forgetting}
                            compact
                          />
                        ) : (
                          <StockPairControl
                            receivers={liveState?.receivers ?? []}
                            ready={receiverListReady}
                            online={telemetryConnected}
                            blocked={flashRunning || pairingBusy || guideOpen || forgetting}
                            toast={toast}
                          />
                        )}
                      </div>

                      {/* 2. 已配对设备列表（单槽解绑 + USB 有线恢复原厂固件） */}
                      {dongle && <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:bg-white/[0.025]">
                        <div className="flex items-center justify-between gap-2 px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-zinc-900 dark:text-white">
                              {tr('已配对设备')}
                            </span>
                            <HBadge tone="zinc" className="font-mono text-[10.5px] tabular-nums">
                              {tr(pairedSlots.length > 0 ? `${pairedSlots.length} 台` : '暂无记录')}
                            </HBadge>
                          </div>
                        </div>

                        {pairedSlots.length === 0 ? (
                          <div className="px-4 py-5 text-center text-xs text-zinc-500 dark:text-zinc-400">
                            {tr('暂无配对记录')}
                          </div>
                        ) : (
                          <div className="divide-y divide-zinc-900/[0.06] dark:divide-white/[0.07]">
                            {pairedSlots.map((sl) => {
                              const itemKey = `slot:${dongle.serial}:${sl.slot}`;
                              const boundSlotId = itemToBodySlot[itemKey];
                              const partShort = boundSlotId
                                ? TARKOV_SLOT_BY_ID[boundSlotId].shortName
                                : '';
                              const resolvedSer = resolveSlotSerial(sl);
                              const displayId =
                                resolvedSer || sl.pairId || sl.model || tr('已配对设备');
                              const matchedWired = resolvedSer
                                ? wiredNormalDevices.find((w) =>
                                    serialMatches(w.serial, resolvedSer),
                                  )
                                : undefined;

                              return (
                                <div
                                  key={sl.slot}
                                  className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 transition ${
                                    sl.active ? '' : 'opacity-75 hover:opacity-100'
                                  }`}
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                      <span className="rounded bg-zinc-900/[0.07] px-1.5 py-0.5 font-mono text-[10.5px] font-bold text-zinc-700 dark:bg-white/[0.08] dark:text-zinc-200">
                                        S{sl.slot}
                                      </span>
                                      <span
                                        className={`truncate font-mono font-semibold ${
                                          sl.active
                                            ? 'text-zinc-900 dark:text-white'
                                            : 'text-zinc-400 dark:text-zinc-500'
                                        }`}
                                      >
                                        {displayId}
                                      </span>
                                      {sl.model && sl.model !== displayId && (
                                        <span className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                                          {sl.model}
                                        </span>
                                      )}
                                      {partShort && (
                                        <HBadge tone="zinc" className="px-1.5 py-0.5 text-[10.5px]">
                                          {tr(partShort)}
                                        </HBadge>
                                      )}
                                      {matchedWired &&
                                        (() => {
                                          const mKind = classifyWiredRadio(matchedWired);
                                          if (mKind === 'stock') {
                                            return (
                                              <HBadge
                                                tone="zinc"
                                                className="px-1.5 py-0.5 text-[10.5px]"
                                                title={msg('当前无线固件版本 · SteamVR 原厂 ({0})', matchedWired.radioVersion)}
                                              >
                                                {tr('USB · 原厂固件')}
                                              </HBadge>
                                            );
                                          }
                                          if (mKind === 'doorman_outdated') {
                                            return (
                                              <HBadge
                                                tone="amber"
                                                className="px-1.5 py-0.5 text-[10.5px]"
                                                title={msg('当前 Doorman {0}（有可用更新）', fmtWiredRadioHex(matchedWired.radioVersion))}
                                              >
                                                {tr('USB · 旧版可升级')}
                                              </HBadge>
                                            );
                                          }
                                          return (
                                            <HBadge tone="sky" className="px-1.5 py-0.5 text-[10.5px]">
                                              {tr('USB 已连线')}
                                            </HBadge>
                                          );
                                        })()}
                                    </div>
                                  </div>

                                  <div className="flex shrink-0 items-center gap-1.5">
                                    {matchedWired && classifyWiredRadio(matchedWired) === 'stock' ? (
                                      <HButton
                                        variant="primary"
                                        size="xs"
                                        disabled={flashRunning || scanningUsb}
                                        title={tr('设备使用原厂固件，点击查看改用 Doorman 固件的选项')}
                                        onClick={() => {
                                          openFlashTarget({
                                            kind: 'wired',
                                            device: matchedWired,
                                            defaultRestore: false,
                                            lockMode: true,
                                          });
                                        }}
                                      >
                                        <BoltIcon className="size-3.5" />
                                        {tr('刷入 Doorman')}
                                      </HButton>
                                    ) : (
                                      <HButton
                                        variant={matchedWired ? 'amber' : 'secondary'}
                                        size="xs"
                                        disabled={flashRunning || scanningUsb}
                                        title={
                                          tr(matchedWired
                                            ? '通过 USB 恢复原厂固件，成功后会尝试解除该设备的配对'
                                            : '请使用 USB 数据线将该设备连接电脑后点击恢复原厂固件')
                                        }
                                        onClick={async () => {
                                          if (matchedWired) {
                                            openFlashTarget({
                                              kind: 'wired',
                                              device: matchedWired,
                                              defaultRestore: true,
                                              lockMode: true,
                                              pairedSlotRef: {
                                                dongleSerial: dongle.serial,
                                                slot: sl.slot,
                                                pairId: sl.pairId,
                                              },
                                            });
                                            return;
                                          }

                                          if (!resolvedSer) {
                                            toast(
                                              `S${sl.slot} 缺少设备序列号。请打开「USB 刷写与还原」，核对设备型号和序列号后再恢复原厂固件。`,
                                              true,
                                            );
                                            return;
                                          }
                                          const freshScan = await scanUsb(true);
                                          const freshList = (freshScan?.wiredDevices ?? []).filter(
                                            (w) => !w.bootloader,
                                          );
                                          const freshHit = freshList.find((w) =>
                                            serialMatches(w.serial, resolvedSer),
                                          );
                                          if (freshHit) {
                                            if (classifyWiredRadio(freshHit) === 'stock') {
                                              toast(
                                                `${displayId} 当前已是 SteamVR 原厂固件，无需重复恢复`,
                                              );
                                              return;
                                            }
                                            openFlashTarget({
                                              kind: 'wired',
                                              device: freshHit,
                                              defaultRestore: true,
                                              lockMode: true,
                                              pairedSlotRef: {
                                                dongleSerial: dongle.serial,
                                                slot: sl.slot,
                                                pairId: sl.pairId,
                                              },
                                            });
                                          } else {
                                            toast(
                                              `请先使用 USB 数据线将 ${displayId} 连接电脑，再点击「恢复原厂」`,
                                              true,
                                            );
                                          }
                                        }}
                                      >
                                        <ArrowUturnLeftIcon className="size-3.5" />
                                        {tr('恢复原厂')}
                                      </HButton>
                                    )}

                                    <HButton
                                      variant="danger"
                                      size="xs"
                                      disabled={forgetBlocked}
                                      onClick={() => setPendingForget({
                                        receiver: dongle.serial, slot: sl.slot, pairId: sl.pairId, serial: resolvedSer,
                                        label: `S${sl.slot} · ${displayId}`,
                                      })}
                                    >
                                      {tr('解除配对')}
                                    </HButton>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>}

                      {/* 3. 已插入 USB 但未在当前槽位中的设备（按实时读取的无线电版本智能展示对应操作） */}
                      {unmatchedWiredForRestore.length > 0 &&
                        (() => {
                          const unmatchedWand10Count = wiredNormalDevices.filter(isWiredViveWand10).length;
                          const unmatchedTk10Count = wiredNormalDevices.filter(isWiredTracker10).length;
                          const dupWand10 = unmatchedWand10Count > 1;
                          const dupTk10 = unmatchedTk10Count > 1;
                          return (
                            <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                              <div className="flex items-center justify-between gap-2 px-4 py-2.5">
                                <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                  {tr('其他已连接 USB 设备')}
                                </span>
                                <HBadge tone="sky" className="font-mono text-[10.5px]">
                                  {unmatchedWiredForRestore.length} {tr('台')}
                                </HBadge>
                              </div>
                              <div className="divide-y divide-zinc-900/[0.06] dark:divide-white/[0.07]">
                                {unmatchedWiredForRestore.map((w) => {
                                  const isWandBoot = isWiredWandBootloader(w);
                                  const blockedByDup =
                                    (isWiredViveWand10(w) && dupWand10) ||
                                    (isWiredTracker10(w) && dupTk10);
                                  const radioKind = classifyWiredRadio(w);
                                  const badge = wiredRadioBadgeInfo(w);
                                  const showRestore = radioKind !== 'stock';
                                  const showFlash = radioKind !== 'doorman_latest';
                                  const flashLabel = isWandBoot
                                    ? '继续刷入'
                                    : radioKind === 'doorman_outdated'
                                      ? '升级 Doorman'
                                      : '刷入 Doorman';
                                  const lockFlashModal =
                                    radioKind === 'stock' || radioKind === 'doorman_outdated';
                                  const lockRestoreModal =
                                    radioKind === 'doorman_latest' || radioKind === 'doorman_outdated';
                                  return (
                                    <div
                                      key={`unmatched-usb:${w.serial}:${w.pid}`}
                                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                                    >
                                      <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                          {isWandBoot && (
                                            <HBadge tone="amber" className="font-mono text-[10px]">
                                              {tr('手柄刷机模式')}
                                            </HBadge>
                                          )}
                                          <span className="truncate font-semibold text-zinc-900 dark:text-white">
                                            {tr(w.modelName || '追踪器 / 手柄')}
                                          </span>
                                          {badge && (
                                            <HBadge
                                              tone={badge.tone}
                                              className="px-1.5 py-0.5 text-[10px]"
                                              title={tr(badge.title)}
                                            >
                                              {tr(badge.label)}
                                            </HBadge>
                                          )}
                                          <span className="shrink-0 font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
                                            {isWandBoot ? `PID ${fmtPidHex(w.pid)}` : w.serial}
                                          </span>
                                        </div>
                                      </div>
                                      <div className="flex shrink-0 items-center gap-1.5">
                                        {showRestore && (
                                          <HButton
                                            variant="amber"
                                            size="xs"
                                            disabled={flashRunning || blockedByDup}
                                            title={
                                              tr(blockedByDup
                                                ? '请先拔掉其余同型号 1.0 设备，仅保留 1 台后再恢复原厂'
                                                : undefined)
                                            }
                                            onClick={() =>
                                              openFlashTarget({
                                                kind: 'wired',
                                                device: w,
                                                defaultRestore: true,
                                                lockMode: lockRestoreModal,
                                              })
                                            }
                                          >
                                            <ArrowUturnLeftIcon className="size-3.5" />
                                            {tr('恢复原厂')}
                                          </HButton>
                                        )}
                                        {showFlash && (
                                          <HButton
                                            variant={isWandBoot ? 'amber' : 'primary'}
                                            size="xs"
                                            disabled={flashRunning || blockedByDup}
                                            title={
                                              tr(blockedByDup
                                                ? '请先拔掉其余同型号 1.0 设备，仅保留 1 台后再刷写'
                                                : undefined)
                                            }
                                            onClick={() =>
                                              openFlashTarget({
                                                kind: 'wired',
                                                device: w,
                                                defaultRestore: false,
                                                lockMode: lockFlashModal,
                                              })
                                            }
                                          >
                                            <BoltIcon className="size-3.5" />
                                            {tr(flashLabel)}
                                          </HButton>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}
                    </>
                  ) : (
                    <>
                      {/* Tab 2 Section 1: Lighthouse 设备首次有线刷写 */}
                      {(() => {
                        const wand10Count = wiredNormalDevices.filter(isWiredViveWand10).length;
                        const tk10Count = wiredNormalDevices.filter(isWiredTracker10).length;
                        const hasDupWand10 = wand10Count > 1;
                        const hasDupTk10 = tk10Count > 1;

                        return (
                          <div className="divide-y divide-zinc-900/[0.06] overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:divide-white/[0.07] dark:border-white/[0.08] dark:bg-white/[0.025]">
                            <div className="flex items-center justify-between gap-2 px-4 py-2.5">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                  {tr('追踪器 / 手柄 · USB 有线刷写与原厂还原')}
                                </span>
                                <HBadge
                                  tone={
                                    wiredBootloaderDevices.length > 0
                                      ? 'rose'
                                      : wiredLhCount > 0
                                        ? 'sky'
                                        : 'zinc'
                                  }
                                  className="font-mono text-[10.5px] tabular-nums"
                                >
                                  {tr(wiredLhCount > 0 ? `已接入 ${wiredLhCount} 台` : '等待 USB 接入')}
                                </HBadge>
                              </div>
                            </div>

                            {wiredLhCount === 0 ? (
                              <div className="px-4 py-4 text-center text-xs text-zinc-500 dark:text-zinc-400">
                                {tr('将追踪器或手柄通过数据线连接电脑即可刷写或还原固件')}
                              </div>
                            ) : (
                              <div className="divide-y divide-zinc-900/[0.06] dark:divide-white/[0.07]">
                                {(hasDupWand10 || hasDupTk10) && (
                                  <div className="flex items-center gap-2 bg-amber-500/[0.10] px-4 py-2 text-xs text-amber-950 dark:bg-amber-400/[0.10] dark:text-amber-100">
                                    <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                                    <span>
                                      {tr('检测到多台 1.0 设备同时连接，请仅保留 1 台后再刷写。')}
                                    </span>
                                  </div>
                                )}

                                {wiredBootloaderDevices.map((w) => (
                                  <div
                                    key={`boot:${w.serial}:${w.pid}`}
                                    className="flex flex-wrap items-center justify-between gap-2 bg-rose-500/[0.05] px-4 py-2.5 dark:bg-rose-400/[0.07]"
                                  >
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-zinc-900 dark:text-white">
                                        <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10.5px] text-rose-800 dark:text-rose-200">
                                          {tr('刷机模式（Bootloader）')}
                                        </span>
                                        <span className="truncate font-mono">
                                          {w.modelName || tr('Watchman v3 设备')} · {w.serial}
                                        </span>
                                      </div>
                                    </div>
                                    <HButton
                                      variant="danger"
                                      size="xs"
                                      disabled={flashRunning}
                                      onClick={() => {
                                        openFlashTarget({
                                          kind: 'wiredBootloader',
                                          device: w,
                                          bootloaderCount: wiredBootloaderDevices.length,
                                        });
                                      }}
                                    >
                                      {tr('退出刷机模式')}
                                    </HButton>
                                  </div>
                                ))}

                                {wiredNormalDevices.map((w) => {
                                  const isWandBoot = isWiredWandBootloader(w);
                                  const isWand10 = isWiredViveWand10(w);
                                  const isTk10 = isWiredTracker10(w);
                                  const blockedByDup =
                                    (isWand10 && hasDupWand10) || (isTk10 && hasDupTk10);
                                  const radioKind = classifyWiredRadio(w);
                                  const badge = wiredRadioBadgeInfo(w);
                                  const showRestore = radioKind !== 'stock';
                                  const showFlash = radioKind !== 'doorman_latest';
                                  const flashLabel = isWandBoot
                                    ? '继续刷入'
                                    : radioKind === 'doorman_outdated'
                                      ? '升级 Doorman'
                                      : '刷入 Doorman';
                                  const lockFlashModal =
                                    radioKind === 'stock' || radioKind === 'doorman_outdated';
                                  const lockRestoreModal =
                                    radioKind === 'doorman_latest' || radioKind === 'doorman_outdated';
                                  return (
                                    <div
                                      key={`wired:${w.serial}:${w.pid}`}
                                      className={`flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 ${
                                        isWandBoot ? 'bg-amber-500/[0.05] dark:bg-amber-400/[0.06]' : ''
                                      }`}
                                    >
                                      <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                                          {isWandBoot && (
                                            <HBadge tone="amber" className="font-mono text-[10px]">
                                              {tr('手柄刷机模式')}
                                            </HBadge>
                                          )}
                                          <span>{tr(w.modelName || '追踪器 / 手柄')}</span>
                                          <HBadge tone="zinc" className="font-mono text-[10px]">
                                            {tr(w.family === 'tracker10' ? 'nRF51 · 1.0' : 'nRF52 · 2.0')}
                                          </HBadge>
                                          {badge && (
                                            <HBadge
                                              tone={badge.tone}
                                              className="px-1.5 py-0.5 text-[10px]"
                                              title={tr(badge.title)}
                                            >
                                              {tr(badge.label)}
                                            </HBadge>
                                          )}
                                          <span className="font-mono text-[11px] font-normal text-zinc-500 dark:text-zinc-400">
                                            {isWandBoot ? `PID ${fmtPidHex(w.pid)}` : w.serial}
                                          </span>
                                        </div>
                                      </div>
                                      <div className="flex shrink-0 items-center gap-1.5">
                                        {showRestore && (
                                          <HButton
                                            variant="amber"
                                            size="xs"
                                            disabled={flashRunning || blockedByDup}
                                            title={
                                              tr(blockedByDup
                                                ? '请先拔掉其余同型号 1.0 设备，仅保留 1 台后再恢复原厂'
                                                : undefined)
                                            }
                                            onClick={() => {
                                              const matchedPaired = pairedSlots.find((sl) => {
                                                const sSer = resolveSlotSerial(sl);
                                                return Boolean(sSer && serialMatches(sSer, w.serial));
                                              });
                                              openFlashTarget({
                                                kind: 'wired',
                                                device: w,
                                                defaultRestore: true,
                                                lockMode: lockRestoreModal,
                                                pairedSlotRef:
                                                  dongle && matchedPaired
                                                    ? {
                                                        dongleSerial: dongle.serial,
                                                        slot: matchedPaired.slot,
                                                        pairId: matchedPaired.pairId,
                                                      }
                                                    : undefined,
                                              });
                                            }}
                                          >
                                            <ArrowUturnLeftIcon className="size-3.5" />
                                            {tr('恢复原厂')}
                                          </HButton>
                                        )}
                                        {showFlash && (
                                          <HButton
                                            variant={isWandBoot ? 'amber' : 'primary'}
                                            size="xs"
                                            disabled={flashRunning || blockedByDup}
                                            title={
                                              tr(blockedByDup
                                                ? '请先拔掉其余同型号 1.0 设备，仅保留 1 台后再刷写'
                                                : undefined)
                                            }
                                            onClick={() => {
                                              openFlashTarget({
                                                kind: 'wired',
                                                device: w,
                                                defaultRestore: false,
                                                lockMode: lockFlashModal,
                                              });
                                            }}
                                          >
                                            <BoltIcon className="size-3.5" />
                                            {tr(flashLabel)}
                                          </HButton>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {/* Tab 2 Section 2: 新接收器开发板与基站 USB 初始化 */}
                      {(() => {
                        const guideBoardPool = (
                          usbBoards.length > 0 ? usbBoards : GUIDE_FALLBACK_BOARDS
                        ).filter((b) => !b.indexRadio);
                        const activeGuideBoard =
                          guideBoardPool.find((b) => b.id === usbGuideBoardId) ??
                          guideBoardPool[0] ??
                          GUIDE_FALLBACK_BOARDS[0];

                        return (
                          <div className="overflow-hidden rounded-xl border border-zinc-900/[0.08] bg-white/80 dark:border-white/[0.08] dark:bg-white/[0.025]">
                            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-zinc-900 dark:text-white">
                                  {tr('接收器和 1.0 基站固件')}
                                </span>
                                <HBadge
                                  tone={otherUsbCount > 0 ? 'sky' : 'zinc'}
                                  className="font-mono text-[10.5px] tabular-nums"
                                >
                                  {tr(otherUsbCount > 0 ? `已识别 ${otherUsbCount} 台` : '未检测到设备')}
                                </HBadge>
                              </div>

                              <button
                                type="button"
                                onClick={() => setUsbGuideOpen((v) => !v)}
                                className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-semibold text-zinc-600 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.08] dark:hover:text-white"
                              >
                                <QuestionMarkCircleIcon className="size-3.5 text-amber-500 dark:text-amber-400" />
                                <span>{tr('如何进入刷机模式')}</span>
                                <ChevronDownIcon
                                  className={`size-3.5 transition-transform duration-200 ${
                                    usbGuideOpen ? 'rotate-180' : ''
                                  }`}
                                />
                              </button>
                            </div>

                            <HCollapse open={usbGuideOpen}>
                              <div className="space-y-3 border-t border-zinc-900/[0.06] bg-zinc-900/[0.025] px-4 py-3.5 dark:border-white/[0.07] dark:bg-black/25">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <HSegmented<'basestation' | 'board'>
                                    value={usbGuideKind}
                                    items={[
                                      { id: 'basestation', label: '1.0 基站 (CRP 刷机盘)' },
                                      { id: 'board', label: '接收器开发板 (DFU / UF2)' },
                                    ]}
                                    onChange={setUsbGuideKind}
                                  />
                                  {usbGuideKind === 'board' && guideBoardPool.length > 0 && (
                                    <HSelect
                                      value={activeGuideBoard.id}
                                      options={guideBoardPool.map((b) => ({
                                        value: b.id,
                                        label: b.display,
                                        sublabel: `${(b.soc ?? '').toUpperCase()} · ${
                                          b.bootloader === 'nordic_dfu' ? 'Nordic DFU' : 'UF2'
                                        }`,
                                      }))}
                                      onChange={setUsbGuideBoardId}
                                      className="w-48"
                                    />
                                  )}
                                </div>

                                {usbGuideKind === 'basestation' ? (
                                  <BaseStationCrpGuide frameless />
                                ) : (
                                  <BoardBootloaderGuide
                                    board={activeGuideBoard}
                                    compact
                                    frameless
                                  />
                                )}
                              </div>
                            </HCollapse>

                            {otherUsbCount > 0 && (
                          <div className="divide-y divide-zinc-900/[0.06] border-t border-zinc-900/[0.06] dark:divide-white/[0.07] dark:border-white/[0.07]">
                            {usbUf2Drives.map((u) => (
                              <div
                                key={`uf2:${u.mount}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                                    <HBadge tone="zinc" className="font-mono text-[10px]">
                                      UF2
                                    </HBadge>
                                    <span className="truncate font-mono">
                                      {u.name} ({u.mount})
                                    </span>
                                    <span className="font-mono text-[11px] font-normal text-zinc-500 dark:text-zinc-400">
                                      {tr(u.softDeviceText ||
                                        (u.softDevice ? 'SoftDevice' : '无 SoftDevice'))}
                                    </span>
                                  </div>
                                </div>
                                <HButton
                                  variant="secondary"
                                  size="xs"
                                  disabled={flashRunning}
                                  onClick={() => {
                                    const initialBoardId = preferredBoardIdRef.current;
                                    preferredBoardIdRef.current = undefined;
                                    openFlashTarget({
                                      kind: 'uf2',
                                      drive: u,
                                      boards: usbBoards,
                                      initialBoardId,
                                    });
                                  }}
                                >
                                  {tr('刷写接收器')}
                                </HButton>
                              </div>
                            ))}

                            {normalizedDfuDevices.map((d) => (
                              <div
                                key={`dfu:${d.port}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                                    <HBadge tone="zinc" className="font-mono text-[10px]">
                                      DFU
                                    </HBadge>
                                    <span className="truncate font-mono">{d.port}</span>
                                    {(d.serial || d.location) && (
                                      <span className="truncate font-mono text-[11px] font-normal text-zinc-500 dark:text-zinc-400">
                                        {d.serial || d.location}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <HButton
                                  variant="secondary"
                                  size="xs"
                                  disabled={flashRunning}
                                  onClick={() => {
                                    const initialBoardId = preferredBoardIdRef.current;
                                    preferredBoardIdRef.current = undefined;
                                    openFlashTarget({
                                      kind: 'dfu',
                                      device: d,
                                      boards: usbBoards,
                                      initialBoardId,
                                    });
                                  }}
                                >
                                  {tr('刷写接收器')}
                                </HButton>
                              </div>
                            ))}

                            {usbSlimevrReceivers.map((sv) => (
                              <div
                                key={`slimevr:${sv.port}:${sv.serial}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                                    <HBadge tone="sky" className="font-mono text-[10px]">
                                      SlimeVR
                                    </HBadge>
                                    <span className="truncate font-mono">
                                      {tr(sv.boardDisplay || sv.board)} · {sv.port}
                                    </span>
                                  </div>
                                </div>
                                {sv.supported ? (
                                  <HButton
                                    variant="secondary"
                                    size="xs"
                                    disabled={flashRunning}
                                    onClick={() => {
                                      openFlashTarget({
                                        kind: 'slimevr',
                                        receiver: sv,
                                      });
                                    }}
                                  >
                                    {tr('转为 Doorman')}
                                  </HButton>
                                ) : (
                                  <HBadge
                                    tone="zinc"
                                    title={tr(sv.unsupportedReason || '该 SlimeVR 接收器暂不支持转换')}
                                    className="shrink-0"
                                  >
                                    {tr('暂不支持')}
                                  </HBadge>
                                )}
                              </div>
                            ))}

                            {usbBaseStations.map((b) => (
                              <div
                                key={`bs:${b.mount}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                                    <HBadge tone="amber" className="font-mono text-[10px]">
                                      {tr('1.0 基站')}
                                    </HBadge>
                                    <span className="truncate font-mono">
                                      {b.name} ({b.mount})
                                    </span>
                                  </div>
                                </div>
                                <HButton
                                  variant="amber"
                                  size="xs"
                                  disabled={flashRunning}
                                  onClick={() => {
                                    openFlashTarget({
                                      kind: 'basestation',
                                      drive: b,
                                      hasLhbsImage: usbScan?.hasLhbsImage !== false,
                                      hasStockBaseImage: usbScan?.hasStockBaseImage !== false,
                                    });
                                  }}
                                >
                                  {tr('刷写基站')}
                                </HButton>
                              </div>
                            ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </>
                  )}
                </div>

                {/* Footer */}
                <div className="flex shrink-0 items-center justify-end border-t border-zinc-900/[0.08] px-5 py-3 dark:border-white/10">
                  <HButton variant="secondary" size="sm" onClick={() => setManageModalOpen(false)}>
                    {pairing.status && pairing.status.serial === dongle?.serial ? tr('结束配对并关闭') : tr('完成')}
                  </HButton>
                </div>
              </DialogPanel>
            </div>
            <HConfirmDialog
              open={manageVisible && !!pendingForget}
              title={msg('解除 {0} 的配对？', pendingForget?.label ?? '')}
              description={pendingForget && itemToBodySlot[`slot:${pendingForget.receiver}:${pendingForget.slot}`]
                ? tr('对应的身体部位绑定也会移除。再次使用需重新配对。')
                : tr('再次使用需重新配对。')}
              confirmLabel={tr('解除配对')}
              danger
              onConfirm={confirmForget}
              onClose={() => setPendingForget(null)}
            />
          </Dialog>
        );
      })()}

      <FlashUpdateModal
        target={flashTarget}
        installerStatus={installerStatus}
        refreshInstallerStatus={refreshInstallerStatus}
        steamvrRunning={steamvrRunning}
        appVersion={appVersion}
        telemetryConnected={telemetryConnected}
        liveState={liveState}
        refreshDongles={refreshDongles}
        onUsbScanUpdate={handleUsbScanUpdate}
        pushLocalLog={pushLocalLog}
        pushLocalLogsBatch={pushLocalLogsBatch}
        toast={toast}
        onBusyChange={handleFlashBusyChange}
        onJobComplete={handleFlashJobComplete}
        onClose={handleCloseFlashModal}
      />

      <TrackerTuningModal
        target={tuningModalTarget}
        telemetryConnected={telemetryConnected}
        liveState={liveState}
        savedTracking={savedTracking}
        onSavedTrackingChange={setSavedTracking}
        toast={toast}
        onClose={() => setTuningModalTarget(null)}
      />
    </div>
  );
}
