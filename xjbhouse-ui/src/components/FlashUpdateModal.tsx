import { tr } from '../i18n';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  ArrowPathIcon,
  BoltIcon,
  CheckCircleIcon,
  CpuChipIcon,
  ExclamationTriangleIcon,
  ShieldExclamationIcon,
  WrenchScrewdriverIcon,
  XMarkIcon,
} from '@heroicons/react/20/solid';
import { callBridge, formatBridgeError, hardwareJobs } from '../backend';
import {
  BASE_CONFIRM_REQUIRED,
  BASE_MODEL_CONFIRM,
  BASE_MODEL_HELP,
  DFU_MODEL_HELP,
  RECEIVER_UPDATE_CHECK,
  RECEIVER_UPDATE_SCOPE,
} from '../lib/firmwareMessages';
import { JOB_BUSY } from '../lib/jobObserver';
import { wiredResult, wiredSelection } from '../lib/wiredResult';
import { flashAfterUpdateBlock, flashPreflightBlock } from '../lib/flashPreflight';
import {
  flashDriverBlock,
  formatVersionTag,
  isInstalledDriverOutdated,
  type BridgeDongle,
  type BridgeDongleSlot,
  type FirmwareBaseStationDrive,
  type FirmwareBoardInfo,
  type FirmwareDfuDevice,
  type FirmwareScanUsb,
  type FirmwareSlimevrReceiver,
  type FirmwareUf2Drive,
  type FirmwareWiredDevice,
  type InstallerStatus,
  type JobStatus,
  type TelemetryReceiver,
  type TelemetryState,
} from '../types';
import {
  BaseStationCrpGuide,
  BoardBootloaderGuide,
  type BoardGuideInfo,
} from './BoardBootloaderGuide';
import { HBadge, HButton, HCollapse, HSegmented, HSelect, HSwitchRow } from './ui';

import { otaCommandTarget, retryOtaItems, type OtaItem, type RetryNote } from '../lib/otaBatch';
import { OtaBatchList } from './OtaBatchList';

export type FlashTarget =
  | { kind: 'otaBatch'; items: OtaItem[] }
  | {
      kind: 'dongle';
      dongle: BridgeDongle;
    }
  | {
      kind: 'repeater';
      dongle: BridgeDongle;
      satId: number;
      sat: BridgeDongle['relaySats'][number];
    }
  | {
      kind: 'slotRadio';
      dongle: BridgeDongle;
      slot: BridgeDongleSlot;
      receiver: TelemetryReceiver | null;
    }
  | {
      kind: 'wired';
      device: FirmwareWiredDevice;
      defaultRestore?: boolean;
      lockMode?: boolean;
      pairedSlotRef?: { dongleSerial: string; slot: number; pairId: string };
    }
  | {
      kind: 'wiredBootloader';
      device: FirmwareWiredDevice;
      bootloaderCount: number;
    }
  | {
      kind: 'uf2';
      drive: FirmwareUf2Drive;
      boards: FirmwareBoardInfo[];
      initialBoardId?: number;
    }
  | {
      kind: 'dfu';
      device: FirmwareDfuDevice;
      boards: FirmwareBoardInfo[];
      initialBoardId?: number;
    }
  | {
      kind: 'slimevr';
      receiver: FirmwareSlimevrReceiver;
    }
  | {
      kind: 'basestation';
      drive: FirmwareBaseStationDrive;
      hasLhbsImage: boolean;
      hasStockBaseImage: boolean;
    };

export interface FlashUpdateModalProps {
  target: FlashTarget | null;
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: () => Promise<InstallerStatus | null>;
  steamvrRunning: boolean;
  appVersion?: string;
  telemetryConnected: boolean;
  liveState: TelemetryState | null;
  refreshDongles: () => Promise<void>;
  onUsbScanUpdate?: (scan: FirmwareScanUsb) => void;
  pushLocalLog: (level: string, text: string) => void;
  pushLocalLogsBatch?: (entries: Array<{ level: string; text: string }>) => void;
  toast: (msg: string, err?: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  onJobComplete?: (target: FlashTarget, detail?: { restore?: boolean }) => void | Promise<void>;
  onClose: () => void;
}

type ModalPhase = 'preflight' | 'running' | 'success' | 'error' | 'pending' | 'mismatch';

const MAX_RENDERED_LOG_LINES = 300;

const FALLBACK_UF2_BOARDS: readonly FirmwareBoardInfo[] = [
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
];

const FALLBACK_DFU_BOARDS: readonly FirmwareBoardInfo[] = [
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

function fmtFwHex(v: number | undefined): string {
  if (!v) return '--';
  return `0x${v.toString(16).toUpperCase().padStart(4, '0')}`;
}

function fmtRadioHex(v: number | undefined): string {
  if (!v) return '--';
  return `0x${v.toString(16).toUpperCase().padStart(8, '0')}`;
}

function fmtPidHex(v: number | undefined): string {
  if (!v) return '--';
  return `0x${v.toString(16).toUpperCase().padStart(4, '0')}`;
}

function fmtWiredRadioSpec(dev: FirmwareWiredDevice): string {
  if (dev.family === 'tracker10') return 'nRF51（1.0 一代无线电）';
  if (dev.family === 'newer') return 'nRF52（2.0 / Watchman v3）';
  return dev.family || '未知';
}

function isModalViveWand10(dev: FirmwareWiredDevice): boolean {
  return dev.hwid === 0x81010500 || dev.pid === 0x2011 || dev.pid === 0x2012;
}

function isModalWandBootloader(dev: FirmwareWiredDevice): boolean {
  return dev.pid === 0x2011 || dev.serial === '(controller in bootloader)';
}

function filterUf2BoardsBySoc(
  boards: readonly FirmwareBoardInfo[],
  drive: FirmwareUf2Drive,
): FirmwareBoardInfo[] {
  if (drive.is52833 && !drive.is52840) {
    const filtered = boards.filter((b) => (b.soc ?? '').toLowerCase().includes('52833'));
    if (filtered.length > 0) return filtered;
  } else if (drive.is52840 && !drive.is52833) {
    const filtered = boards.filter((b) => (b.soc ?? '').toLowerCase().includes('52840'));
    if (filtered.length > 0) return filtered;
  }
  return [...boards];
}

function resolveDefaultBoardId(target: FlashTarget | null): number {
  if (!target) return 1;
  if (target.kind === 'uf2') {
    const candidates = (target.boards ?? []).filter((b) => b && !b.indexRadio && b.bootloader === 'uf2');
    const allUf2 = candidates.length > 0 ? candidates : FALLBACK_UF2_BOARDS;
    const list = filterUf2BoardsBySoc(allUf2, target.drive);
    if (
      target.initialBoardId !== undefined &&
      list.some((b) => b.id === target.initialBoardId)
    ) {
      return target.initialBoardId;
    }
    const hint = `${target.drive.board ?? ''} ${target.drive.model ?? ''}`.toLowerCase();
    // Match longer board names/displays first so e.g. "foxdongleneo" wins over "foxdongle"
    // and dedicated nRF52833 boards match before falling back to Generic nRF52833.
    const ranked = [...list].sort((a, b) => {
      const aLen = Math.max((a.name ?? '').length, (a.display ?? '').length);
      const bLen = Math.max((b.name ?? '').length, (b.display ?? '').length);
      return bLen - aLen;
    });
    const matched = ranked.find((b) => {
      const name = (b.name ?? '').trim().toLowerCase();
      const display = (b.display ?? '').trim().toLowerCase();
      return (name.length > 0 && hint.includes(name)) || (display.length > 0 && hint.includes(display));
    });
    return matched?.id ?? list[0].id;
  }
  if (target.kind === 'dfu') {
    const candidates = (target.boards ?? []).filter((b) => b && !b.indexRadio && b.bootloader === 'nordic_dfu');
    const list = candidates.length > 0 ? candidates : FALLBACK_DFU_BOARDS;
    if (
      target.initialBoardId !== undefined &&
      list.some((b) => b.id === target.initialBoardId)
    ) {
      return target.initialBoardId;
    }
    return list[0].id;
  }
  return 1;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function buildSuccessSummary(
  target: FlashTarget,
  jobStatusText: string,
): string {
  if (target.kind === 'basestation') {
    return `${jobStatusText || '1.0 基站操作已结束'}。请断开 USB 并重新插拔 12V 电源。`;
  }
  if (target.kind === 'wired') {
    return jobStatusText;
  }
  if (target.kind === 'dongle') {
    return `接收器 ${target.dongle.serial} · ${jobStatusText || '任务结束，请检查版本'}`;
  }
  if (jobStatusText) return jobStatusText;
  switch (target.kind) {
    case 'otaBatch':
      return '批量升级已结束，请查看逐台设备的结果。';
    case 'repeater':
      return `中继槽 #${target.satId} (${target.sat.autoSerial || '无线中继器'}) 升级任务已结束，请确认设备重启后是否重新连接。`;
    case 'slotRadio':
      return `槽位 S${target.slot.slot} (${target.slot.serial || target.slot.pairId}) 无线升级任务已结束，请在设备重新开机后核对版本。`;
    case 'wiredBootloader':
      return '设备已退出刷机模式。';
    case 'slimevr':
      return 'SlimeVR 接收器已转为 Doorman 接收器。';
    case 'uf2':
    case 'dfu':
      return 'Doorman 接收器固件写入完成，等待设备重启上线。';
  }
}

export function FlashUpdateModal({
  target: original,
  installerStatus,
  refreshInstallerStatus,
  steamvrRunning,
  appVersion,
  telemetryConnected,
  refreshDongles,
  onUsbScanUpdate,
  pushLocalLog,
  pushLocalLogsBatch,
  toast,
  onBusyChange,
  onJobComplete,
  onClose,
}: FlashUpdateModalProps) {
  const [retry, setRetry] = useState<{ source:FlashTarget; next:FlashTarget; notes:RetryNote[] } | null>(null);
  const target = retry && retry.source === original ? retry.next : original;
  const [refreshing, setRefreshing] = useState(false);
  const otaSteps = useRef<JobStatus['otaSteps']>(undefined);
  const open = target !== null;

  const [phase, setPhase] = useState<ModalPhase>('preflight');
  const [progress, setProgress] = useState(0);
  const [stageText, setStageText] = useState('');
  const [logs, setLogs] = useState<string[]>([]);
  const [errorText, setErrorText] = useState('');
  const [successSummary, setSuccessSummary] = useState('');
  const [liveInstallerStatus, setLiveInstallerStatus] = useState<InstallerStatus | null>(
    installerStatus,
  );

  // Preflight options
  const [updateRadios, setUpdateRadios] = useState(true);
  const [wiredMode, setWiredMode] = useState<'flash' | 'restore'>('flash');
  const [selectedBoardId, setSelectedBoardId] = useState<number>(1);
  const [bsConfirm, setBsConfirm] = useState(false);
  const [dfuBoardConfirm, setDfuBoardConfirm] = useState(false);

  const mountedRef = useRef(true);
  const logContainerRef = useRef<HTMLDivElement | null>(null);
  const prevTargetKeyRef = useRef<string>('');
  const activeRunIdRef = useRef(0);
  const preflightLogsRef = useRef<string[]>([]);
  const startInFlightRef = useRef(false);

  // Store dynamic props/callbacks in refs so job.status polling NEVER restarts on parent re-renders
  const targetRef = useRef(target);
  targetRef.current = target;
  const refreshInstallerStatusRef = useRef(refreshInstallerStatus);
  refreshInstallerStatusRef.current = refreshInstallerStatus;
  const refreshDonglesRef = useRef(refreshDongles);
  refreshDonglesRef.current = refreshDongles;
  const onUsbScanUpdateRef = useRef(onUsbScanUpdate);
  onUsbScanUpdateRef.current = onUsbScanUpdate;
  const pushLocalLogRef = useRef(pushLocalLog);
  pushLocalLogRef.current = pushLocalLog;
  const pushLocalLogsBatchRef = useRef(pushLocalLogsBatch);
  pushLocalLogsBatchRef.current = pushLocalLogsBatch;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onJobCompleteRef = useRef(onJobComplete);
  onJobCompleteRef.current = onJobComplete;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const steamvrOnlineRef = useRef(telemetryConnected || steamvrRunning);
  steamvrOnlineRef.current = telemetryConnected || steamvrRunning;

  const effectiveStatus = liveInstallerStatus ?? installerStatus;
  const effectiveStatusRef = useRef(effectiveStatus);
  effectiveStatusRef.current = effectiveStatus;
  const effectiveSteamvrRoot = effectiveStatus?.steamvrRoot ?? '';
  const effectiveSteamvrRootRef = useRef(effectiveSteamvrRoot);
  effectiveSteamvrRootRef.current = effectiveSteamvrRoot;
  const effectiveAppVersion = appVersion || effectiveStatus?.version || '1.3.8';
  const effectiveAppVersionRef = useRef(effectiveAppVersion);
  effectiveAppVersionRef.current = effectiveAppVersion;

  const targetKey = useMemo(() => {
    if (!target) return '';
    switch (target.kind) {
      case 'otaBatch':
        return 'otaBatch:' + JSON.stringify(target.items.map(otaCommandTarget));
      case 'dongle':
        return `dongle:${target.dongle.serial}`;
      case 'repeater':
        return `repeater:${target.dongle.serial}:${target.satId}`;
      case 'slotRadio':
        return `slotRadio:${target.dongle.serial}:${target.slot.slot}`;
      case 'wired':
        return `wired:${target.device.serial}:${target.defaultRestore ? 'restore' : 'flash'}:${target.lockMode ? 'locked' : 'free'}`;
      case 'wiredBootloader':
        return `wiredBootloader:${target.device.serial}`;
      case 'uf2':
        return `uf2:${target.drive.mount}`;
      case 'dfu':
        return `dfu:${target.device.port}`;
      case 'slimevr':
        return `slimevr:${target.receiver.port}:${target.receiver.serial}`;
      case 'basestation':
        return `basestation:${target.drive.mount}`;
    }
  }, [target]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startInFlightRef.current = false;
      onBusyChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (installerStatus) {
      setLiveInstallerStatus(installerStatus);
    }
  }, [installerStatus]);

  const fetchLiveInstallerStatus = useCallback(async (): Promise<InstallerStatus | null> => {
    try {
      const live = await refreshInstallerStatusRef.current();
      if (mountedRef.current && live) {
        setLiveInstallerStatus(live);
      }
      return live ?? null;
    } catch {
      return null;
    }
  }, []);

  const canClose = phase !== 'running';
  const busy = !canClose;

  useEffect(() => {
    if (!busy && startInFlightRef.current) return;
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  // Reset modal state and fetch live `installer.status` whenever modal opens/switches
  useEffect(() => {
    if (!target) {
      prevTargetKeyRef.current = '';
      activeRunIdRef.current++;
      setRetry(null);
      setRefreshing(false);
      otaSteps.current = undefined;
      startInFlightRef.current = false;
      onBusyChangeRef.current?.(false);
      return;
    }
    if (prevTargetKeyRef.current === targetKey) return;
    prevTargetKeyRef.current = targetKey;
    activeRunIdRef.current += 1;
    startInFlightRef.current = false;
    preflightLogsRef.current = [];
    setPhase('preflight');
    setProgress(0);
    setStageText('');
    setLogs([]);
    setErrorText('');
    setSuccessSummary('');
    setUpdateRadios(true);
    setWiredMode(target.kind === 'wired' && target.defaultRestore ? 'restore' : 'flash');
    setSelectedBoardId(resolveDefaultBoardId(target));
    setBsConfirm(false);
    setDfuBoardConfirm(false);
    onBusyChangeRef.current?.(false);
    void fetchLiveInstallerStatus();
  }, [target, targetKey, fetchLiveInstallerStatus]);

  // Auto-scroll log pane to bottom
  useEffect(() => {
    const el = logContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs, phase]);

  const appendLocalLogs = useCallback(
    (level: 'info' | 'warn' | 'error', lines: string[]) => {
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
    },
    [],
  );

  // Non-blocking background refresh so badges update without ever failing or hanging a completed flash
  const refreshBadgesInBackground = useCallback((currentTarget: FlashTarget) => {
    const steamvr = effectiveSteamvrRootRef.current;
    const needsDongles =
      currentTarget.kind === 'dongle' ||
      currentTarget.kind === 'otaBatch' ||
      currentTarget.kind === 'repeater' ||
      currentTarget.kind === 'slotRadio' ||
      currentTarget.kind === 'uf2' ||
      currentTarget.kind === 'dfu' ||
      currentTarget.kind === 'slimevr' ||
      currentTarget.kind === 'wired';
    const needsUsb =
      currentTarget.kind === 'wired' ||
      currentTarget.kind === 'wiredBootloader' ||
      currentTarget.kind === 'uf2' ||
      currentTarget.kind === 'dfu' ||
      currentTarget.kind === 'slimevr' ||
      currentTarget.kind === 'basestation';

    // Serialize post-flash refreshes (dongles -> usb) so `firmware.scan_usb` try_write never
    // collides with `dongles.snapshot`, and skip delayed follow-up if a new flash has started.
    void (async () => {
      if (needsDongles && !startInFlightRef.current) {
        await refreshDonglesRef.current().catch(() => {});
      }
      if (needsUsb && mountedRef.current && !startInFlightRef.current) {
        try {
          const usb = await callBridge<FirmwareScanUsb>('firmware.scan_usb', {
            ...(steamvr ? { steamvr } : {}),
            ...(steamvrOnlineRef.current ? { skipActiveWiredHid: true } : {}),
          });
          if (mountedRef.current && usb && !usb.busy) {
            onUsbScanUpdateRef.current?.(usb);
          }
        } catch {
          // ignore
        }
      }
      if (needsDongles) {
        window.setTimeout(() => {
          if (mountedRef.current && !startInFlightRef.current) {
            void refreshDonglesRef.current().catch(() => {});
          }
        }, 1200);
      }
      if (
        (currentTarget.kind === 'wired' || currentTarget.kind === 'wiredBootloader') &&
        mountedRef.current
      ) {
        // Watchman v3 resets and re-enumerates USB after flashing; follow-up scan captures
        // the updated radioVersion once Interface 2 finishes booting.
        window.setTimeout(() => {
          if (!mountedRef.current || startInFlightRef.current) return;
          void callBridge<FirmwareScanUsb>('firmware.scan_usb', {
            ...(steamvr ? { steamvr } : {}),
            ...(steamvrOnlineRef.current ? { skipActiveWiredHid: true } : {}),
          })
            .then((usb) => {
              if (mountedRef.current && usb && !usb.busy) {
                onUsbScanUpdateRef.current?.(usb);
              }
            })
            .catch(() => {});
        }, 1800);
      }
    })();
  }, []);

  const finishJobSuccess = useCallback(
    (currentTarget: FlashTarget, jobStatusText: string, restoreUsed?: boolean) => {
      startInFlightRef.current = false;
      onBusyChangeRef.current?.(false);
      const summary = buildSuccessSummary(currentTarget, jobStatusText);
      if (jobStatusText) {
        pushLocalLogRef.current('info', jobStatusText);
      }
      setSuccessSummary(summary);
      setProgress(1);
      setPhase('success');
      toastRef.current(summary);
      // Await post-job cleanup (e.g. `dongles.forget` auto-unbind after wired restore) BEFORE
      // running background refreshes so `firmware.scan_usb` try_write never races with it.
      void (async () => {
        try {
          await onJobCompleteRef.current?.(currentTarget, { restore: restoreUsed });
        } catch {
          // handled inside caller
        }
        if (mountedRef.current && !startInFlightRef.current) {
          refreshBadgesInBackground(currentTarget);
        }
      })();
    },
    [refreshBadgesInBackground],
  );

  const finishJobError = useCallback(
    (currentTarget: FlashTarget | null, errMsg: string, refreshBadges = true,
     outcome?: JobStatus['wiredOutcome']) => {
      startInFlightRef.current = false;
      onBusyChangeRef.current?.(false);
      pushLocalLogRef.current('error', errMsg);
      setErrorText(errMsg);
      setPhase(outcome === 'pending' || outcome === 'mismatch' ? outcome : 'error');
      toastRef.current(errMsg, true);
      if (refreshBadges && currentTarget) {
        refreshBadgesInBackground(currentTarget);
      }
    },
    [refreshBadgesInBackground],
  );

  const forceCloseSteamvrBeforeFlash = async (
    runId: number,
  ): Promise<{ ok: boolean; steamvrRoot: string; installerStatus: InstallerStatus | null }> => {
    const pushPreLog = (line: string, level: 'info' | 'error' = 'info') => {
      preflightLogsRef.current = [...preflightLogsRef.current, line];
      setLogs([...preflightLogsRef.current]);
      pushLocalLogRef.current(level, line);
    };

    setStageText('正在检查 Steam / SteamVR 运行状态...');
    setProgress(0.04);

    const liveSt = await fetchLiveInstallerStatus();
    if (!mountedRef.current || activeRunIdRef.current !== runId) {
      return {
        ok: false,
        steamvrRoot: effectiveSteamvrRootRef.current,
        installerStatus: liveSt,
      };
    }

    if (!Array.isArray(liveSt?.runningRuntimes)) {
      finishJobError(null, '无法确认 Steam 和 SteamVR 的运行状态，已中止刷写。', false);
      return { ok: false, steamvrRoot: effectiveSteamvrRootRef.current, installerStatus: liveSt };
    }
    const approved = effectiveStatus?.runtimeIds ?? effectiveStatus?.runningRuntimes ?? [];
    const block = flashPreflightBlock(effectiveStatus, liveSt, approved);
    if (block) {
      finishJobError(null, block, false);
      return { ok: false, steamvrRoot: liveSt.steamvrRoot, installerStatus: liveSt };
    }
    if (isInstalledDriverOutdated(liveSt, effectiveAppVersion) &&
        (!canAutoSyncDriver || liveSt.steamvrRoot !== effectiveSteamvrRoot)) {
      finishJobError(null, '定位驱动状态已变化，请重新确认驱动更新和刷写。', false);
      return { ok: false, steamvrRoot: liveSt.steamvrRoot, installerStatus: liveSt };
    }
    const activeRuntimes = liveSt.runningRuntimes;
    const needsClose = activeRuntimes.length > 0 || telemetryConnected || steamvrRunning;

    if (needsClose) {
      const procSummary = activeRuntimes.length > 0 ? activeRuntimes.join('、') : 'SteamVR';
      setStageText('正在强制结束 Steam / SteamVR...');
      setProgress(0.07);
      pushPreLog(`[前置检查] 检测到 Steam / SteamVR 正在运行 (${procSummary})，正在强制结束...`);

      try {
        await callBridge('runtimes.close', {
          approvedRuntimes: liveSt.runtimeIds ?? liveSt.runningRuntimes,
        });
      } catch (e) {
        if (!mountedRef.current || activeRunIdRef.current !== runId) {
          return {
            ok: false,
            steamvrRoot: liveSt?.steamvrRoot ?? effectiveSteamvrRootRef.current,
            installerStatus: liveSt,
          };
        }
        const errMsg = `强制结束 Steam / SteamVR 失败：${formatBridgeError(e)}`;
        preflightLogsRef.current = [...preflightLogsRef.current, `[前置检查] ${errMsg}`];
        setLogs([...preflightLogsRef.current]);
        finishJobError(null, errMsg, false);
        return {
          ok: false,
          steamvrRoot: liveSt?.steamvrRoot ?? effectiveSteamvrRootRef.current,
          installerStatus: liveSt,
        };
      }

      // Brief settle window for Windows process teardown & USB HID handle release
      await delayMs(350);
      if (!mountedRef.current || activeRunIdRef.current !== runId) {
        return {
          ok: false,
          steamvrRoot: liveSt?.steamvrRoot ?? effectiveSteamvrRootRef.current,
          installerStatus: liveSt,
        };
      }

      const stAfter = await fetchLiveInstallerStatus();
      if (!mountedRef.current || activeRunIdRef.current !== runId) {
        return {
          ok: false,
          steamvrRoot: stAfter?.steamvrRoot ?? effectiveSteamvrRootRef.current,
          installerStatus: stAfter ?? liveSt,
        };
      }

      if (!Array.isArray(stAfter?.runningRuntimes)) {
        finishJobError(null, '无法确认 Steam 和 SteamVR 已退出，已中止刷写。', false);
        return { ok: false, steamvrRoot: liveSt.steamvrRoot, installerStatus: stAfter };
      }
      const remaining = stAfter.runningRuntimes;
      if (remaining.length > 0) {
        const errMsg = `以下进程未能强制结束：${remaining.join('、')}。请手动完全退出 Steam / SteamVR（或以管理员身份运行 XJBHouse）后重试。`;
        preflightLogsRef.current = [...preflightLogsRef.current, `[前置检查] ${errMsg}`];
        setLogs([...preflightLogsRef.current]);
        finishJobError(null, errMsg, false);
        return {
          ok: false,
          steamvrRoot: stAfter?.steamvrRoot ?? effectiveSteamvrRootRef.current,
          installerStatus: stAfter ?? liveSt,
        };
      }

      const changed = flashPreflightBlock(liveSt, stAfter);
      if (changed) {
        finishJobError(null, changed, false);
        return { ok: false, steamvrRoot: liveSt.steamvrRoot, installerStatus: stAfter };
      }
      pushPreLog('[前置检查] Steam / SteamVR 已强制结束');
      return {
        ok: true,
        steamvrRoot: stAfter?.steamvrRoot ?? liveSt?.steamvrRoot ?? effectiveSteamvrRootRef.current,
        installerStatus: stAfter ?? liveSt,
      };
    }

    return {
      ok: true,
      steamvrRoot: liveSt?.steamvrRoot ?? effectiveSteamvrRootRef.current,
      installerStatus: liveSt,
    };
  };

  const syncSteamvrDriverBeforeFlash = async (
    runId: number,
    liveSt: InstallerStatus | null,
    fallbackSteamvrRoot: string,
  ): Promise<{ ok: boolean; steamvrRoot: string }> => {
    const pushPreLog = (line: string, level: 'info' | 'error' = 'info') => {
      preflightLogsRef.current = [...preflightLogsRef.current, line];
      setLogs([...preflightLogsRef.current]);
      pushLocalLogRef.current(level, line);
    };

    const st = liveSt ?? effectiveStatusRef.current;
    const baseRoot = st?.steamvrRoot || fallbackSteamvrRoot || effectiveSteamvrRootRef.current;
    const block = flashDriverBlock(st);
    if (block) {
      finishJobError(null, block, false);
      return { ok: false, steamvrRoot: baseRoot };
    }
    if (!st?.installed) {
      return { ok: true, steamvrRoot: baseRoot };
    }

    const curAppVer = effectiveAppVersionRef.current || st.version || '1.3.8';
    if (!isInstalledDriverOutdated(st, curAppVer)) {
      return { ok: true, steamvrRoot: baseRoot };
    }
    if (!canAutoSyncDriver || baseRoot !== effectiveSteamvrRoot) {
      finishJobError(null, '定位驱动状态已变化，请重新确认驱动更新和刷写。', false);
      return { ok: false, steamvrRoot: baseRoot };
    }

    if (!st.steamvrValid || !st.steamvrRoot?.trim()) {
      const errMsg =
        '找不到 SteamVR，已停止刷写。请到「驱动」页点「浏览」选择 SteamVR 文件夹后重试。';
      preflightLogsRef.current = [...preflightLogsRef.current, `[前置检查] ${errMsg}`];
      setLogs([...preflightLogsRef.current]);
      finishJobError(null, errMsg, false);
      return { ok: false, steamvrRoot: baseRoot };
    }

    if (!st.packageHasDriver) {
      const errMsg =
        '安装包中缺少新版 XJB 定位驱动，已停止刷写。请完整解压 XJBHouse 安装包后再试。';
      preflightLogsRef.current = [...preflightLogsRef.current, `[前置检查] ${errMsg}`];
      setLogs([...preflightLogsRef.current]);
      finishJobError(null, errMsg, false);
      return { ok: false, steamvrRoot: st.steamvrRoot };
    }

    const targetVerTag = formatVersionTag(curAppVer);
    const fromTag = st.installedVersion?.trim() ? formatVersionTag(st.installedVersion) : '旧版';
    const reasonText = `${fromTag} → ${targetVerTag}`;

    setStageText('正在更新 XJB 定位驱动…');
    setProgress(0.09);
    pushPreLog(`[前置检查] 检测到 SteamVR 定位驱动需更新（${reasonText}），正在更新 XJB 定位驱动…`);

    try {
      const res = await callBridge<{ logs?: string[]; status?: InstallerStatus }>(
        'installer.install',
        { steamvr: st.steamvrRoot },
      );
      if (!mountedRef.current || activeRunIdRef.current !== runId) {
        return { ok: false, steamvrRoot: st.steamvrRoot };
      }

      const installLogs = Array.isArray(res?.logs)
        ? res.logs.map((line) => (line ?? '').trim()).filter(Boolean)
        : [];
      if (installLogs.length > 0) {
        preflightLogsRef.current = [...preflightLogsRef.current, ...installLogs];
        setLogs([...preflightLogsRef.current]);
        appendLocalLogs('info', installLogs);
      }

      const after = await fetchLiveInstallerStatus();
      if (!mountedRef.current || activeRunIdRef.current !== runId) {
        return { ok: false, steamvrRoot: st.steamvrRoot };
      }

      const verifyErr = flashAfterUpdateBlock(st, after, curAppVer);
      if (verifyErr) {
        preflightLogsRef.current = [...preflightLogsRef.current, `[前置检查] ${verifyErr}`];
        setLogs([...preflightLogsRef.current]);
        finishJobError(null, verifyErr, false);
        return { ok: false, steamvrRoot: st.steamvrRoot };
      }

      pushPreLog(`[前置检查] SteamVR 定位驱动已更新至 ${targetVerTag}`);
      return { ok: true, steamvrRoot: st.steamvrRoot };
    } catch (e) {
      if (!mountedRef.current || activeRunIdRef.current !== runId) {
        return { ok: false, steamvrRoot: st.steamvrRoot };
      }
      const errMsg = `更新 XJB 定位驱动失败，已停止刷写。请到「驱动」页更新驱动后重试。${formatBridgeError(e)}`;
      preflightLogsRef.current = [...preflightLogsRef.current, `[前置检查] ${errMsg}`];
      setLogs([...preflightLogsRef.current]);
      finishJobError(null, errMsg, false);
      void fetchLiveInstallerStatus();
      return { ok: false, steamvrRoot: st.steamvrRoot };
    }
  };

  const startBridgeJobAfterPreflight = async (
    runId: number,
    method: string,
    params: Record<string, unknown>,
    initialStatus: string,
  ) => {
    if (!mountedRef.current || activeRunIdRef.current !== runId) return;
    setProgress(0.1);
    setStageText(initialStatus);
    preflightLogsRef.current = [...preflightLogsRef.current, initialStatus];
    setLogs([...preflightLogsRef.current]);

    try {
      const showJob = (next: JobStatus) => {
        if (!mountedRef.current || activeRunIdRef.current !== runId) return;
        setProgress(Math.max(0.1, Math.min(1, next.progress)));
        setStageText(next.statusText || initialStatus);
        setLogs([...preflightLogsRef.current, ...next.logs]);
      };
      const result = await hardwareJobs.run(() => callBridge<JobStatus>(method, params), showJob);
      if (!mountedRef.current || activeRunIdRef.current !== runId) return;
      const snap = method === 'firmware.flash_wired' ? wiredResult(result, params) : result;
      if (method === 'firmware.flash_ota_batch') otaSteps.current = snap.otaSteps;
      showJob(snap);
      appendLocalLogs(snap.ok ? 'info' : 'error', snap.logs);
      const curTarget = target;
      if (snap.ok && curTarget && (curTarget.kind !== 'wired' || snap.wiredOutcome === 'verified')) {
        finishJobSuccess(curTarget, snap.statusText, params.restore === true);
      } else {
        finishJobError(curTarget, snap.error || snap.statusText || '刷写任务失败，请查看下方详细日志',
          true, snap.wiredOutcome);
      }
    } catch (e) {
      if (!mountedRef.current || activeRunIdRef.current !== runId) return;
      const msg = formatBridgeError(e);
      setLogs((prev) => [...prev, `错误: ${msg}`]);
      finishJobError(targetRef.current, msg, false);
    }
  };

  const handleStartFlash = async (basestationRestore?: boolean) => {
    if (startInFlightRef.current || !target || !canClose) return;
    if (hardwareJobs.busy) {
      toastRef.current(JOB_BUSY, true);
      return;
    }
    startInFlightRef.current = true;
    onBusyChangeRef.current?.(true);
    const runId = activeRunIdRef.current + 1;
    activeRunIdRef.current = runId;
    preflightLogsRef.current = [];
    setErrorText('');
    setSuccessSummary('');
    setLogs([]);
    setPhase('running');

    const pre = await forceCloseSteamvrBeforeFlash(runId);
    if (!pre.ok) {
      if (activeRunIdRef.current === runId) {
        startInFlightRef.current = false;
        onBusyChangeRef.current?.(false);
      }
      return;
    }

    const synced = await syncSteamvrDriverBeforeFlash(runId, pre.installerStatus, pre.steamvrRoot);
    if (!synced.ok) {
      if (activeRunIdRef.current === runId) {
        startInFlightRef.current = false;
        onBusyChangeRef.current?.(false);
      }
      return;
    }
    const steamvr = synced.steamvrRoot;

    switch (target.kind) {
      case 'otaBatch':
        await startBridgeJobAfterPreflight(runId, 'firmware.flash_ota_batch',
          { steamvr, targets: target.items.map(otaCommandTarget) }, '正在核对升级顺序和设备绑定...');
        return;
      case 'dongle': {
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.flash_dongle_existing',
          {
            serial: target.dongle.serial,
            updateRadios,
            force: true,
            steamvr,
          },
          `正在准备升级接收器 ${target.dongle.serial}...`,
        );
        return;
      }
      case 'repeater': {
        await startBridgeJobAfterPreflight(
          runId,
          'dongles.update_repeater_ota',
          {
            steamvr,
            serial: target.dongle.serial,
            satId: target.satId,
          },
          `正在通过主接收器 ${target.dongle.serial} 启动中继槽 #${target.satId} 无线升级...`,
        );
        return;
      }
      case 'slotRadio': {
        // After force-closing SteamVR, always execute slot radio OTA via desktop bridge `dongles.update_radio`
        await startBridgeJobAfterPreflight(
          runId,
          'dongles.update_radio',
          {
            steamvr,
            serial: target.dongle.serial,
            slot: target.slot.slot,
            pairId: target.slot.pairId,
            deviceSerial: target.slot.serial,
          },
          `正在通过接收器 ${target.dongle.serial} 升级槽位 S${target.slot.slot} 无线固件…`,
        );
        return;
      }
      case 'wired': {
        const restore = wiredMode === 'restore';
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.flash_wired',
          {
            restore,
            ...wiredSelection([target.device]),
            steamvr,
          },
          restore
            ? `正在恢复 ${target.device.serial} 的 SteamVR 原厂无线固件...`
            : `正在向 ${target.device.serial} 刷入 Doorman 无线固件...`,
        );
        return;
      }
      case 'wiredBootloader': {
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.exit_wired_bootloader',
          {
            ...(steamvr ? { steamvr } : {}),
          },
          '正在让 Watchman v3 退出刷机模式…',
        );
        return;
      }
      case 'uf2': {
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.flash_dongle_uf2',
          {
            steamvr,
            board: selectedBoardId,
            driveMount: target.drive.mount,
          },
          `正在向 UF2 刷机盘 ${target.drive.mount} 写入 Doorman 固件...`,
        );
        return;
      }
      case 'dfu': {
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.flash_dongle_dfu',
          {
            steamvr,
            board: selectedBoardId,
            port: target.device.port,
          },
          `正在通过串口 DFU (${target.device.port}) 刷入 Doorman 固件...`,
        );
        return;
      }
      case 'slimevr': {
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.flash_slimevr',
          {
            steamvr,
            port: target.receiver.port,
          },
          `正在将 SlimeVR 接收器 (${target.receiver.port}) 转为 Doorman 固件...`,
        );
        return;
      }
      case 'basestation': {
        const restore = Boolean(basestationRestore);
        await startBridgeJobAfterPreflight(
          runId,
          'firmware.flash_basestation',
          {
            restore,
            driveMount: target.drive.mount,
            steamvr,
          },
          restore
            ? `正在向 1.0 基站 (${target.drive.mount}) 还原 SteamVR 原厂固件...`
            : `正在向 1.0 基站 (${target.drive.mount}) 刷入四基站固件...`,
        );
        return;
      }
    }
  };

  const handleRetry = async () => {
    if (refreshing || !target || !original) return;
    if (target.kind === 'otaBatch') {
      const token = activeRunIdRef.current;
      setRefreshing(true);
      try {
        if (hardwareJobs.busy) throw new Error(JOB_BUSY);
        const live = await callBridge<{ dongles: BridgeDongle[]; wiredPair: string[]; paused?: boolean }>(
          'dongles.snapshot',
          { ensureActive: true, driverOnline: telemetryConnected },
        );
        if (!mountedRef.current || token !== activeRunIdRef.current) return;
        if (live.paused || !Array.isArray(live.dongles) || !Array.isArray(live.wiredPair))
          throw new Error(tr('无法刷新接收器，请稍后重试'));
        const { items, notes } = retryOtaItems(target.items, otaSteps.current, live.dongles, live.wiredPair);
        otaSteps.current = undefined;
        setRetry({ source: original, next: { kind: 'otaBatch', items }, notes });
      } catch (e) {
        if (mountedRef.current && token === activeRunIdRef.current) setErrorText(formatBridgeError(e));
        return;
      } finally {
        if (mountedRef.current && token === activeRunIdRef.current) setRefreshing(false);
      }
    }
    setPhase('preflight');
    setProgress(0);
    setStageText('');
    setErrorText('');
    setSuccessSummary('');
    void fetchLiveInstallerStatus();
  };

  // Board selector options for UF2 / DFU targets
  const boardOptions = useMemo(() => {
    if (!target) return [] as FirmwareBoardInfo[];
    if (target.kind === 'uf2') {
      const list = (target.boards ?? []).filter((b) => b && !b.indexRadio && b.bootloader === 'uf2');
      const allUf2 = list.length > 0 ? list : [...FALLBACK_UF2_BOARDS];
      return filterUf2BoardsBySoc(allUf2, target.drive);
    }
    if (target.kind === 'dfu') {
      const list = (target.boards ?? []).filter((b) => b && !b.indexRadio && b.bootloader === 'nordic_dfu');
      return list.length > 0 ? list : [...FALLBACK_DFU_BOARDS];
    }
    return [];
  }, [target]);

  const displayedLogs = useMemo(
    () => (logs.length > MAX_RENDERED_LOG_LINES ? logs.slice(-MAX_RENDERED_LOG_LINES) : logs),
    [logs],
  );
  const logsTruncated = logs.length > MAX_RENDERED_LOG_LINES;

  const selectedBoardInfo = useMemo<BoardGuideInfo | null>(() => {
    const found = boardOptions.find((b) => b.id === selectedBoardId) ?? boardOptions[0];
    if (!found) return null;
    return {
      id: found.id,
      display: found.display,
      soc: found.soc,
      bootloader: found.bootloader,
      dfuByPads: found.dfuByPads,
    };
  }, [boardOptions, selectedBoardId]);

  const runningRuntimes = effectiveStatus?.runningRuntimes ?? [];
  const steamvrActive = runningRuntimes.length > 0 || telemetryConnected || steamvrRunning;
  const driverBlock = flashDriverBlock(effectiveStatus);
  const driverOutdated = Boolean(
    effectiveStatus &&
      !effectiveStatus.replaced &&
      isInstalledDriverOutdated(effectiveStatus, effectiveAppVersion),
  );
  const needsDriverSync = !driverBlock && driverOutdated;
  const canAutoSyncDriver = Boolean(
    needsDriverSync &&
      effectiveStatus?.steamvrValid &&
      Boolean(effectiveStatus?.steamvrRoot?.trim()) &&
      effectiveStatus?.packageHasDriver,
  );
  const targetDriverVerTag = formatVersionTag(effectiveAppVersion);
  const installedDriverVerTag = effectiveStatus?.installedVersion?.trim()
    ? formatVersionTag(effectiveStatus.installedVersion)
    : '';

  const headerMeta = useMemo(() => {
    if (!target) {
      return {
        title: '固件刷写',
        subtitle: '',
        badgeText: '',
        badgeTone: 'zinc' as const,
        stripClass: 'bg-sky-500 dark:bg-sky-400',
      };
    }

    let stripClass = 'bg-amber-500 dark:bg-amber-400';
    if (phase === 'running') {
      stripClass = 'bg-sky-500 dark:bg-sky-400';
    } else if (phase === 'success') {
      stripClass = 'bg-emerald-500 dark:bg-emerald-400';
    } else if (phase === 'error' || phase === 'mismatch' || target.kind === 'wiredBootloader') {
      stripClass = 'bg-rose-500 dark:bg-rose-400';
    }

    switch (target.kind) {
      case 'otaBatch':
        return { title: '批量升级固件', subtitle: target.items.length ? `本次升级 · ${target.items.length} 台设备` : '暂无可升级设备',
          badgeText: '顺序升级', badgeTone: 'amber' as const, stripClass };
      case 'dongle':
        return {
          title: 'Doorman 接收器固件升级',
          subtitle: `${target.dongle.boardName} · ${target.dongle.serial}`,
          badgeText: '接收器升级',
          badgeTone: 'amber' as const,
          stripClass,
        };
      case 'repeater':
        return {
          title: `中继器无线升级 · 中继槽 #${target.satId}`,
          subtitle: `${target.sat.autoSerial || '无线中继器'}${target.sat.autoBoardName ? ` · ${target.sat.autoBoardName}` : ''}`,
          badgeText: '无线升级',
          badgeTone: 'amber' as const,
          stripClass,
        };
      case 'slotRadio': {
        const incompatible = Boolean(
          target.receiver?.radioIncompatible || target.slot.radioIncompatible,
        );
        return {
          title: `槽位 S${target.slot.slot} 无线固件升级`,
          subtitle: `${target.slot.model || 'Lighthouse 设备'} · ${target.slot.serial || target.slot.pairId}`,
          badgeText: incompatible ? '需更新' : '可更新',
          badgeTone: (incompatible ? 'rose' : 'amber') as 'rose' | 'amber',
          stripClass:
            phase === 'preflight' && incompatible ? 'bg-rose-500 dark:bg-rose-400' : stripClass,
        };
      }
      case 'wired': {
        const isRestore = wiredMode === 'restore';
        return {
          title: isRestore
            ? '恢复 SteamVR 原厂无线固件'
            : target.device.radioNeedsUpdate
              ? '升级 Doorman 无线固件'
              : '刷入 Doorman 无线固件',
          subtitle: `${target.device.modelName || '追踪器 / 手柄'} · ${target.device.serial}`,
          badgeText: isRestore ? '恢复原厂' : 'USB 有线',
          badgeTone: (isRestore ? 'amber' : 'sky') as 'amber' | 'sky',
          stripClass:
            phase === 'preflight'
              ? isRestore
                ? 'bg-amber-500 dark:bg-amber-400'
                : 'bg-sky-500 dark:bg-sky-400'
              : stripClass,
        };
      }
      case 'wiredBootloader':
        return {
          title: '让 Watchman v3 退出刷机模式',
          subtitle: `${target.device.modelName || 'Watchman v3 设备'} · ${target.device.serial}`,
          badgeText: '需修复',
          badgeTone: 'rose' as const,
          stripClass,
        };
      case 'uf2':
        return {
          title: '通过 UF2 磁盘刷写 Doorman 固件',
          subtitle: `${target.drive.name} (${target.drive.mount}) · ${target.drive.model || target.drive.board || 'UF2 设备'}`,
          badgeText: 'UF2 刷机盘',
          badgeTone: 'sky' as const,
          stripClass: phase === 'preflight' ? 'bg-sky-500 dark:bg-sky-400' : stripClass,
        };
      case 'dfu':
        return {
          title: '通过 DFU 串口刷写 Doorman 固件',
          subtitle: `${target.device.port}${target.device.serial ? ` · ${target.device.serial}` : ''}`,
          badgeText: 'Nordic DFU',
          badgeTone: 'indigo' as const,
          stripClass: phase === 'preflight' ? 'bg-indigo-500 dark:bg-indigo-400' : stripClass,
        };
      case 'slimevr':
        return {
          title: '将 SlimeVR 接收器转为 Doorman',
          subtitle: `${target.receiver.boardDisplay || target.receiver.board} · ${target.receiver.port}`,
          badgeText: target.receiver.soc || 'SlimeVR',
          badgeTone: 'sky' as const,
          stripClass: phase === 'preflight' ? 'bg-sky-500 dark:bg-sky-400' : stripClass,
        };
      case 'basestation':
        return {
          title: 'HTC Vive 1.0 基站固件刷写',
          subtitle: `${target.drive.name} (${target.drive.mount}) · ${target.drive.usbSerial || target.drive.usbPort || 'CRP 模式'}`,
          badgeText: '1.0 基站 CRP',
          badgeTone: 'amber' as const,
          stripClass,
        };
    }
  }, [target, phase, wiredMode]);

  // Compute version comparison rows for preflight
  const versionSummary = useMemo(() => {
    if (!target) return null;
    if (target.kind === 'dongle') {
      const curFw = fmtFwHex(target.dongle.firmware);
      const tgtFw = fmtFwHex(target.dongle.update?.packaged);
      const extChanged =
        target.dongle.update &&
        target.dongle.firmware === target.dongle.update.packaged &&
        target.dongle.update.ext < target.dongle.update.packagedExt;
      return {
        current: extChanged ? `${curFw} (ext ${target.dongle.update?.ext ?? 0})` : curFw,
        next: extChanged ? `${tgtFw} (ext ${target.dongle.update?.packagedExt ?? 0})` : tgtFw,
      };
    }
    if (target.kind === 'repeater') {
      const tgt =
        target.sat.packagedFirmware ||
        target.dongle.update?.packaged ||
        target.dongle.firmware;
      return {
        current: fmtFwHex(target.sat.autoFirmware),
        next: fmtFwHex(tgt),
      };
    }
    if (target.kind === 'slotRadio') {
      const cur =
        target.receiver?.radio || target.slot.radio || target.slot.storedRadio || 0;
      const tgt = target.slot.radioPackaged || 0;
      return {
        current: fmtRadioHex(cur),
        next: tgt ? fmtRadioHex(tgt) : '随附的 Doorman 无线固件',
      };
    }
    if (target.kind === 'wired' && target.device.radioVersion) {
      const rv = target.device.radioVersion >>> 0;
      const isDm =
        target.device.isDoormanRadio ??
        (((rv >>> 24) & 0xff) === 0x6a || ((rv >>> 24) & 0xff) === 0x0a);
      const isStockTimestamp = !isDm && rv >= 1400000000 && rv < 0x6a000000;
      const pkg = (target.device.packagedRadioVersion ?? 0) >>> 0;
      return {
        current: isDm
          ? `Doorman ${fmtRadioHex(rv)}`
          : isStockTimestamp
            ? `SteamVR 原厂 (${rv})`
            : `未知版本 (${rv})`,
        next:
          wiredMode === 'restore'
            ? 'SteamVR 原厂无线固件'
            : pkg
              ? `Doorman ${fmtRadioHex(pkg)}`
              : 'Doorman 无线固件',
      };
    }
    return null;
  }, [target, wiredMode]);

  const pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
  const steamvrRootMissing = !effectiveSteamvrRoot.trim();
  const isWiredKind = target?.kind === 'wired' || target?.kind === 'wiredBootloader';

  // Determine whether primary start action is disabled (SteamVR running does NOT disable — clicking force-closes it automatically!)
  const emptyBatch = target?.kind === 'otaBatch' && !target.items.length;
  const startDisabledReason = useMemo(() => {
    if (!target) return '无目标设备';
    if (driverBlock) return driverBlock;
    if (target.kind === 'otaBatch' && !target.items.length) return '没有待升级的在线设备';
    if (target.kind === 'otaBatch' && target.items.some(item =>
        item.kind === 'repeater' && !/^[0-9A-F]{16}$/.test(item.deviceSerial))) {
      return '尚未读到无线中继棒的完整序列号。请关闭此窗口，退出 SteamVR，待设备列表刷新后重试。';
    }
    if (target.kind === 'dongle' && target.dongle.update?.blocked) {
      return target.dongle.update.blocked;
    }
    if (target.kind === 'slotRadio' && !target.slot.active) {
      return '设备已离线，请先打开追踪器或手柄电源';
    }
    if (target.kind === 'wired') {
      if (steamvrRootMissing) return '找不到 SteamVR，请到「驱动」页点「浏览」选择 SteamVR 文件夹';
      if (wiredMode === 'flash' && !target.device.hasOurImage) {
        return '当前版本不含该型号的 Doorman 无线固件';
      }
      if (wiredMode === 'restore' && !target.device.hasStockImage) {
        return '未在 SteamVR 目录找到该型号的原厂无线固件';
      }
    }
    if (target.kind === 'wiredBootloader') {
      if (steamvrRootMissing) return '找不到 SteamVR，请到「驱动」页点「浏览」选择 SteamVR 文件夹';
      if (target.bootloaderCount > 1) {
        return '多台设备处于刷机模式。请仅连接要操作的设备，再重试。';
      }
    }
    if ((target.kind === 'uf2' || target.kind === 'dfu') && !selectedBoardInfo) {
      return '请先选择与接收器相符的型号';
    }
    if (target.kind === 'dfu' && !dfuBoardConfirm) {
      return '核对接收器型号后，请打开确认开关。';
    }
    if (target.kind === 'slimevr' && !target.receiver.supported) {
      return target.receiver.unsupportedReason || '该 SlimeVR 接收器暂不支持一键转换';
    }
    if (target.kind === 'basestation') {
      if (!bsConfirm) {
        return BASE_CONFIRM_REQUIRED;
      }
      if (!target.hasLhbsImage && !target.hasStockBaseImage) {
        return '未找到可用的 1.0 基站固件文件';
      }
    }
    return '';
  }, [target, driverBlock, steamvrRootMissing, wiredMode, selectedBoardInfo, dfuBoardConfirm, bsConfirm]);

  const primaryActionLabel = useMemo(() => {
    if (!target) return '开始刷写';
    const baseVerb =
      target.kind === 'otaBatch' ? `开始升级 ${target.items.length} 台设备` : target.kind === 'dongle'
        ? '开始升级接收器'
        : target.kind === 'repeater'
          ? '开始无线升级'
          : target.kind === 'slotRadio'
            ? '开始无线升级'
            : target.kind === 'wired'
              ? wiredMode === 'restore'
                ? '恢复原厂固件'
                : '刷入 Doorman 固件'
              : target.kind === 'wiredBootloader'
                ? '退出刷机模式'
                : target.kind === 'uf2'
                  ? '写入 UF2 固件'
                  : target.kind === 'dfu'
                    ? '通过 DFU 刷写'
                    : '转为 Doorman';
    const shortVerb =
      target.kind === 'otaBatch' ? `升级 ${target.items.length} 台设备` : target.kind === 'dongle'
        ? '升级接收器'
        : target.kind === 'repeater'
          ? '无线升级'
          : target.kind === 'slotRadio'
            ? '无线升级'
            : target.kind === 'wired'
              ? wiredMode === 'restore'
                ? '恢复原厂'
                : '刷入 Doorman 固件'
              : target.kind === 'wiredBootloader'
                ? '退出刷机模式'
                : target.kind === 'uf2'
                  ? '写 UF2'
                  : target.kind === 'dfu'
                    ? 'DFU 刷写'
                    : '转为 Doorman';
    if (steamvrActive && canAutoSyncDriver) {
      return `关闭 Steam 和 SteamVR、更新驱动并${shortVerb}`;
    }
    if (steamvrActive) {
      return `强制关闭 Steam 和 SteamVR 并${shortVerb}`;
    }
    if (canAutoSyncDriver) {
      return `更新驱动并${shortVerb}`;
    }
    return baseVerb;
  }, [target, wiredMode, steamvrActive, canAutoSyncDriver]);

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (canClose) onCloseRef.current();
      }}
      className={`fixed inset-0 z-50 ${open ? '' : 'pointer-events-none'}`}
    >
      <DialogBackdrop
        className={`fixed inset-0 bg-zinc-950/50 backdrop-blur-sm data-closed:pointer-events-none dark:bg-black/70 ${
          open ? '' : 'pointer-events-none'
        }`}
      />

      <div
        className={`fixed inset-0 z-50 flex items-center justify-center p-4 ${
          open ? '' : 'pointer-events-none'
        }`}
      >
        <DialogPanel className="glass-modal flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl shadow-2xl dark:shadow-[0_24px_64px_rgba(0,0,0,0.85)]">
          {/* Top Semantic Accent Strip */}
          <div className={`h-[3px] w-full shrink-0 transition-colors ${headerMeta.stripClass}`} />

          {/* Header */}
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-900/[0.08] px-5 py-4 dark:border-white/10">
            <div className="flex min-w-0 items-start gap-3">
              <div
                className={`mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset ${
                  phase === 'success'
                    ? 'bg-emerald-500/12 text-emerald-700 ring-emerald-500/25 dark:bg-emerald-400/14 dark:text-emerald-300 dark:ring-emerald-400/25'
                    : phase === 'error' || phase === 'mismatch' || target?.kind === 'wiredBootloader'
                      ? 'bg-rose-500/12 text-rose-700 ring-rose-500/25 dark:bg-rose-400/14 dark:text-rose-300 dark:ring-rose-400/25'
                      : 'bg-amber-500/12 text-amber-700 ring-amber-500/25 dark:bg-amber-400/14 dark:text-amber-300 dark:ring-amber-400/25'
                }`}
              >
                {phase === 'success' ? (
                  <CheckCircleIcon className="size-5" />
                ) : phase === 'error' || phase === 'pending' || phase === 'mismatch' ? (
                  <ShieldExclamationIcon className="size-5" />
                ) : target?.kind === 'wiredBootloader' ? (
                  <WrenchScrewdriverIcon className="size-5" />
                ) : (
                  <CpuChipIcon className="size-5" />
                )}
              </div>

              <div className="min-w-0">
                <DialogTitle className="text-[15px] font-bold tracking-tight text-zinc-900 dark:text-white">
                  {tr(headerMeta.title)}
                </DialogTitle>
                {headerMeta.subtitle && (
                  <p className="mt-0.5 truncate font-mono text-xs text-zinc-500 dark:text-zinc-400">
                    {tr(headerMeta.subtitle)}
                  </p>
                )}
              </div>
            </div>

            <button
              type="button"
              aria-label={tr('关闭弹窗')}
              title={tr(canClose ? '关闭' : '刷写进行中，禁止关闭')}
              disabled={!canClose}
              onClick={() => {
                if (canClose) onClose();
              }}
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-zinc-900/[0.06] hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-30 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
            >
              <XMarkIcon className="size-4" />
            </button>
          </div>

          {/* Scrollable Body */}
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
            {target && phase === 'preflight' && (
              <>
                {/* Version Comparison Card */}
                {versionSummary && (
                  <div className="glass-well flex items-center justify-between gap-3 rounded-xl px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                        {tr('当前固件版本')}
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-bold text-zinc-800 dark:text-zinc-200">
                        {versionSummary.current}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-sm font-bold text-zinc-400 dark:text-zinc-500">
                      →
                    </span>
                    <div className="min-w-0 text-right">
                      <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                        {tr('目标固件版本')}
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-bold text-emerald-700 dark:text-emerald-300">
                        {versionSummary.next}
                      </div>
                    </div>
                  </div>
                )}

                {/* SteamVR / Steam Running Warning & Auto Force-Terminate Prompt (ALL flash targets) */}
                {!emptyBatch && steamvrActive && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl bg-amber-500/[0.12] px-3.5 py-2.5 text-xs leading-relaxed ring-1 ring-inset ring-amber-600/28 dark:bg-amber-400/[0.11] dark:ring-amber-300/28"
                  >
                    <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
                    <div className="min-w-0 space-y-1.5">
                      <div className="font-bold text-amber-950 dark:text-amber-100">
                        {tr('开始刷写前将强制关闭 Steam 和 SteamVR，当前 VR 游戏将退出，请先保存进度。')}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(runningRuntimes.length > 0 ? runningRuntimes : ['SteamVR']).map((proc) => (
                          <span
                            key={proc}
                            className="rounded-md bg-amber-600/15 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-amber-950 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-300/15 dark:text-amber-100 dark:ring-amber-300/25"
                          >
                            {proc}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {/* Pre-flash SteamVR Driver Auto-Sync Warning Banner */}
                {!emptyBatch && canAutoSyncDriver && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl bg-amber-500/[0.12] px-3.5 py-3 text-xs leading-relaxed ring-1 ring-inset ring-amber-600/28 dark:bg-amber-400/[0.11] dark:ring-amber-300/28"
                  >
                    <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5 font-bold text-amber-950 dark:text-amber-100">
                        <span>{tr('刷写前将更新 XJB 定位驱动')}</span>
                        <span className="rounded-md bg-amber-600/15 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-amber-950 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-300/15 dark:text-amber-100 dark:ring-amber-300/25">
                          {tr(installedDriverVerTag || '旧版')} → {tr(targetDriverVerTag)}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-amber-900/90 dark:text-amber-200/90">
                        {tr('更新驱动后，确认没有其他程序占用设备才会开始刷写。')}
                      </p>
                    </div>
                  </div>
                )}

                {!emptyBatch && needsDriverSync && !canAutoSyncDriver && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl bg-rose-500/[0.10] px-3.5 py-3 text-xs leading-relaxed ring-1 ring-inset ring-rose-500/25 dark:bg-rose-400/[0.10] dark:ring-rose-400/25"
                  >
                    <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-300" />
                    <div className="min-w-0 space-y-1">
                      <div className="font-bold text-rose-950 dark:text-rose-100">
                        {tr('需要先更新 XJB 定位驱动')}
                      </div>
                      <p className="text-[11.5px] text-rose-900/90 dark:text-rose-200/90">
                        {tr(!effectiveStatus?.packageHasDriver
                          ? '安装包缺少 XJB 定位驱动。请完整解压 XJBHouse 安装包后再试。'
                          : '找不到 SteamVR，请到「驱动」页点「浏览」选择 SteamVR 文件夹。')}
                      </p>
                    </div>
                  </div>
                )}

                {/* Kind-Specific Preflight Controls */}
                {target.kind === 'otaBatch' && <>
                  {retry && retry.source === original && retry.notes.length > 0 && (
                    <div className="glass-well space-y-1 rounded-lg p-3 text-xs text-zinc-800 dark:text-zinc-200">
                      <strong>{tr('重新核对结果')}</strong>
                      {retry.notes.map(({label,reason},i) => <div key={i}>{label} · {tr(reason)}</div>)}
                    </div>
                  )}
                  <OtaBatchList items={target.items} />
                </>}

                {target.kind === 'dongle' && (
                  <div className="glass-well space-y-2.5 rounded-xl p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-zinc-500 dark:text-zinc-400">{tr('刷机方式 / 固件分区')}</span>
                      <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-100">
                        {tr((target.dongle.bootloader ?? '').toUpperCase() || '--')} · Bank {target.dongle.bank}
                      </span>
                    </div>
                    <HSwitchRow
                      label="同时更新已配对的追踪器和手柄"
                      help="开启后会先检查在线的配对设备，跳过离线或无需更新的设备。关闭后只更新接收器。"
                      checked={updateRadios}
                      onChange={setUpdateRadios}
                      disabled={Boolean(target.dongle.update?.blocked)}
                    />
                    {updateRadios && (
                      <p className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">{tr(RECEIVER_UPDATE_SCOPE)}</p>
                    )}
                  </div>
                )}

                {target.kind === 'repeater' && (
                  <div className="glass-well space-y-1.5 rounded-xl p-3.5 text-xs text-zinc-600 dark:text-zinc-300">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-500 dark:text-zinc-400">{tr('主接收器')}</span>
                      <span className="font-mono font-semibold text-zinc-900 dark:text-white">
                        {target.dongle.serial} · Sat #{target.satId}
                      </span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                      {tr('主接收器将通过无线连接更新中继器。请勿拔出主接收器或断开中继器电源。')}
                    </p>
                  </div>
                )}

                {target.kind === 'slotRadio' && (
                  <div className="glass-well rounded-xl p-3.5 text-xs">
                    <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                      {tr('将通过 Doorman 接收器更新 S')}{target.slot.slot} {tr('上的设备。请保持追踪器或手柄开机并在线。')}
                    </p>
                  </div>
                )}

                {target.kind === 'wired' && (
                  <div className="glass-well space-y-3 rounded-xl p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-zinc-500 dark:text-zinc-400">{tr('无线芯片')}</span>
                      <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-100">
                        PID {fmtPidHex(target.device.pid)} · {fmtWiredRadioSpec(target.device)}
                      </span>
                    </div>

                    {!target.lockMode ? (
                      <div className="space-y-1.5">
                        <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                          {tr('选择刷写操作')}
                        </div>
                        <HSegmented<'flash' | 'restore'>
                          value={wiredMode}
                          items={[
                            { id: 'flash', label: '刷入 Doorman 固件' },
                            { id: 'restore', label: '恢复 SteamVR 原厂固件' },
                          ]}
                          onChange={setWiredMode}
                        />
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="text-zinc-500 dark:text-zinc-400">{tr('目标操作')}</span>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-zinc-900 dark:text-white">
                            {tr(wiredMode === 'restore'
                              ? '刷回本地 SteamVR 原厂无线固件'
                              : target.device.radioNeedsUpdate
                                ? '升级至软件随附的 Doorman 无线固件'
                                : '刷入 Doorman 无线固件')}
                          </span>
                          {Boolean(target.device.isDoormanRadio) &&
                            !target.device.radioNeedsUpdate &&
                            target.device.hasOurImage && (
                              <button
                                type="button"
                                onClick={() =>
                                  setWiredMode((m) => (m === 'restore' ? 'flash' : 'restore'))
                                }
                                className="cursor-pointer text-[11px] font-medium text-sky-600 underline-offset-2 hover:underline dark:text-sky-400"
                              >
                                {tr(wiredMode === 'restore' ? '改为重刷 Doorman' : '改回恢复原厂')}
                              </button>
                            )}
                        </div>
                      </div>
                    )}

                    <p className="text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                      {tr(wiredMode === 'restore'
                        ? '恢复原厂固件后，请改用原装接收器。软件会尝试取消这台设备的 Doorman 配对，并移除对应的身体部位绑定。'
                        : '该固件用于连接 Doorman 接收器。使用原装接收器时，无需刷写。')}
                    </p>
                    {isModalViveWand10(target.device) ? (
                      <div className="flex items-center gap-2 rounded-lg bg-amber-500/[0.10] px-3 py-2 text-[11px] text-amber-950 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-400/[0.09] dark:text-amber-100 dark:ring-amber-300/20">
                        <ExclamationTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
                        <span>
                          {tr(isModalWandBootloader(target.device)
                            ? '手柄处于刷机模式 (0x2011)，请仅保留此 1 支手柄连线后刷入。'
                            : '1.0 手柄请一次仅连 1 支，期间会自动重启重连一次，切勿拔线。')}
                        </span>
                      </div>
                    ) : target.device.family === 'tracker10' ? (
                      <div className="flex items-center gap-2 rounded-lg bg-amber-500/[0.10] px-3 py-2 text-[11px] text-amber-950 ring-1 ring-inset ring-amber-600/20 dark:bg-amber-400/[0.09] dark:text-amber-100 dark:ring-amber-300/20">
                        <ExclamationTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
                        <span>{tr('1.0 追踪器请一次仅连 1 台，刷写期间切勿拔线。')}</span>
                      </div>
                    ) : null}
                  </div>
                )}

                {target.kind === 'wiredBootloader' && (
                  <div className="space-y-3">
                    <div className="flex items-start gap-2.5 rounded-xl bg-rose-500/[0.09] px-3.5 py-3 text-xs leading-relaxed text-rose-900 ring-1 ring-inset ring-rose-500/25 dark:bg-rose-400/[0.10] dark:text-rose-200 dark:ring-rose-400/25">
                      <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-rose-600 dark:text-rose-300" />
                      <div className="space-y-1">
                        <div className="font-semibold">
                          {tr('Watchman v3 仍在刷机模式（Bootloader，28de:2301）')}
                        </div>
                        <p className="text-[11px] opacity-90">
                          {tr('点下方按钮尝试退出刷机模式。若操作结束后仍无法退出，请拔下 USB 线，长按电源键约 15 秒重启。若旧版无线固件 0x2C 拒绝有线刷写，可在重启后与 Doorman 接收器配对，再尝试无线升级。')}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {(target.kind === 'uf2' || target.kind === 'dfu') && (
                  <div className="space-y-3">
                    <div className="glass-well space-y-2.5 rounded-xl p-3.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-zinc-800 dark:text-zinc-100">
                          {tr('核对接收器型号')}
                        </span>
                        {target.kind === 'uf2' && (
                          <HBadge tone={target.drive.softDevice ? 'sky' : 'zinc'}>
                            {tr(target.drive.softDeviceText ||
                              (target.drive.softDevice ? '含 SoftDevice' : '无 SoftDevice'))}
                          </HBadge>
                        )}
                      </div>
                      <HSelect
                        value={selectedBoardId}
                        options={boardOptions.map((b) => ({
                          value: b.id,
                          label: b.display,
                          sublabel: `${(b.soc ?? '').toUpperCase()} · ${b.bootloader === 'nordic_dfu' ? 'Nordic DFU' : 'UF2'}`,
                        }))}
                        onChange={(nextId) => {
                          setSelectedBoardId(nextId);
                          setDfuBoardConfirm(false);
                        }}
                        className="w-full"
                      />
                      <HCollapse open={target.kind === 'dfu'} innerClassName="pt-1">
                        <HSwitchRow
                          label={`DFU 无法自动识别型号，我已核对是「${selectedBoardInfo?.display ?? '所选板型'}」`}
                          help={DFU_MODEL_HELP}
                          accent
                          checked={dfuBoardConfirm}
                          onChange={setDfuBoardConfirm}
                        />
                      </HCollapse>
                    </div>

                    {selectedBoardInfo && (
                      <BoardBootloaderGuide board={selectedBoardInfo} compact />
                    )}
                  </div>
                )}

                {target.kind === 'slimevr' && (
                  <div className="glass-well space-y-2 rounded-xl p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-zinc-500 dark:text-zinc-400">{tr('接收器型号')}</span>
                      <span className="font-mono font-semibold text-zinc-900 dark:text-white">
                        {target.receiver.boardDisplay || target.receiver.board} ({target.receiver.soc || 'nRF52'})
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-zinc-500 dark:text-zinc-400">{tr('串口 / 序列号')}</span>
                      <span className="font-mono text-zinc-700 dark:text-zinc-300">
                        {target.receiver.port} · {target.receiver.serial || target.receiver.location || '--'}
                      </span>
                    </div>
                    {!target.receiver.supported && target.receiver.unsupportedReason ? (
                      <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-[11px] font-medium text-amber-900 dark:text-amber-200">
                        {tr(target.receiver.unsupportedReason)}
                      </div>
                    ) : (
                      <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                        {tr('将自动触发该 SlimeVR 接收器进入刷机模式，并写入对应的 Doorman 接收器固件。')}
                      </p>
                    )}
                  </div>
                )}

                {target.kind === 'basestation' && (
                  <div className="space-y-3">
                    <BaseStationCrpGuide />
                    <div className="glass-well space-y-2.5 rounded-xl p-3.5">
                      <HSwitchRow
                        label={BASE_MODEL_CONFIRM}
                        help={BASE_MODEL_HELP}
                        accent
                        checked={bsConfirm}
                        onChange={setBsConfirm}
                      />
                      {bsConfirm && !target.hasStockBaseImage && target.hasLhbsImage && (
                        <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                          {tr('未找到原厂 1.0 固件，暂时无法还原。仍可刷入内置四基站固件。')}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* Disabled Reason Hint */}
                <HCollapse open={!emptyBatch && Boolean(startDisabledReason)}>
                  <div className="rounded-xl bg-zinc-900/[0.045] px-3.5 py-2.5 text-xs font-medium text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.08] dark:bg-white/[0.045] dark:text-zinc-300 dark:ring-white/10">
                    {tr(startDisabledReason)}
                  </div>
                </HCollapse>
              </>
            )}

            {/* RUNNING STATE */}
            {phase === 'running' && (
              <div className="space-y-3">
                <div className="glass-well space-y-2.5 rounded-xl p-4">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex min-w-0 items-center gap-2 font-semibold text-zinc-900 dark:text-white">
                      <ArrowPathIcon className="size-4 shrink-0 animate-spin text-sky-600 dark:text-sky-400" />
                      <span className="truncate">{tr(stageText || '正在刷写固件...')}</span>
                    </span>
                    <span className="shrink-0 font-mono text-xs font-bold tabular-nums text-zinc-700 dark:text-zinc-200">
                      {pct}%
                    </span>
                  </div>

                  <div className="relative h-2.5 w-full overflow-hidden rounded-[4px] bg-zinc-900/12 dark:bg-white/10">
                    <div
                      className="xjb-progress-fill h-full w-full origin-left transition-transform duration-200 motion-reduce:transition-none"
                      style={{ transform: `scaleX(${Math.max(0.03, pct / 100)})` }}
                    />
                    <div className="pixel-segment-overlay absolute inset-0" />
                  </div>

                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    {tr('刷写期间请勿拔线、断电、关闭窗口或启动 SteamVR。')}
                  </div>
                </div>

                {/* Live Log Console */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                    <span>{tr('实时刷写日志')}</span>
                    <span className="font-mono tabular-nums">
                      {tr(logsTruncated
                        ? `仅显示最新 ${MAX_RENDERED_LOG_LINES} 条日志（共 ${logs.length} 条）`
                        : `${logs.length} 行`)}
                    </span>
                  </div>
                  <div
                    ref={logContainerRef}
                    className="h-44 overflow-y-auto rounded-xl bg-zinc-950/[0.045] p-3 font-mono text-[11.5px] leading-relaxed text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.09] dark:bg-black/45 dark:text-zinc-300 dark:ring-white/10"
                  >
                    {displayedLogs.length === 0 ? (
                      <div className="text-zinc-400 dark:text-zinc-500">{tr('等待输出...')}</div>
                    ) : (
                      displayedLogs.map((line, idx) => (
                        <div key={idx} className="break-all">
                          {line}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* SUCCESS STATE */}
            {phase === 'success' && (
              <div className="space-y-3">
                <div className="flex items-start gap-3 rounded-xl bg-emerald-500/[0.10] p-4 ring-1 ring-inset ring-emerald-600/25 dark:bg-emerald-400/[0.10] dark:ring-emerald-400/25">
                  <CheckCircleIcon className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <div className="min-w-0 space-y-1">
                    <div className="text-sm font-bold text-emerald-950 dark:text-emerald-100">
                      {tr(target?.kind === 'otaBatch' ? '批量任务已结束' : target?.kind === 'wiredBootloader' ? '已退出刷机模式' : '操作结果')}
                    </div>
                    <p className="text-xs leading-relaxed text-emerald-900/90 dark:text-emerald-200/90">
                      {tr(successSummary || '任务已结束，请核对设备状态和固件版本。')}
                      {target?.kind === 'dongle' && updateRadios && <span className="mt-1 block">{tr(RECEIVER_UPDATE_CHECK)}</span>}
                    </p>
                  </div>
                </div>

                {logs.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                      <span>{tr('本次操作日志')}</span>
                      <span className="font-mono tabular-nums">
                        {tr(logsTruncated
                          ? `仅显示最新 ${MAX_RENDERED_LOG_LINES} 条日志（共 ${logs.length} 条）`
                          : `${logs.length} 行`)}
                      </span>
                    </div>
                    <div
                      ref={logContainerRef}
                      className="max-h-44 overflow-y-auto rounded-xl bg-zinc-950/[0.045] p-3 font-mono text-[11.5px] leading-relaxed text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.09] dark:bg-black/45 dark:text-zinc-300 dark:ring-white/10"
                    >
                      {displayedLogs.map((line, idx) => (
                        <div key={idx} className="break-all">
                          {line}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ERROR STATE */}
            {(phase === 'error' || phase === 'pending' || phase === 'mismatch') && (
              <div className="space-y-3">
                <div
                  role="alert"
                  className={`flex items-start gap-3 rounded-xl p-4 ring-1 ring-inset ${phase === 'pending'
                    ? 'bg-amber-500/10 text-amber-950 ring-amber-500/25 dark:text-amber-100'
                    : 'bg-rose-500/10 text-rose-950 ring-rose-500/25 dark:text-rose-100'}`}
                >
                  <ShieldExclamationIcon className="mt-0.5 size-5 shrink-0" />
                  <div className="min-w-0 space-y-1">
                    <div className="text-sm font-bold">
                      {tr(phase === 'pending' ? '版本待确认' : phase === 'mismatch' ? '固件未生效' : '刷写未完成')}
                    </div>
                    <p className="break-words text-xs leading-relaxed">
                      {tr(errorText || '刷写过程中发生错误，请查看下方详细日志。')}
                    </p>
                  </div>
                </div>

                {phase === 'error' && isWiredKind &&
                  (target?.kind === 'wired' && target.device.family === 'tracker10' ? (
                    <div className="flex items-start gap-2.5 rounded-xl bg-amber-500/[0.10] px-3.5 py-2.5 text-xs leading-relaxed text-amber-950 ring-1 ring-inset ring-amber-600/25 dark:bg-amber-400/[0.09] dark:text-amber-200 dark:ring-amber-300/25">
                      <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                      <div>
                        <span className="font-semibold">{tr('1.0 有线刷写排查建议：')}</span>
                        {tr('同型号的 1.0 设备只连接 1 台，请使用支持数据传输的 Micro-USB 线。若首次进入刷机模式时等待 USB 驱动安装超时，请保持连接，等安装完成后点「重试」。')}
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-start gap-2.5 rounded-xl bg-amber-500/[0.10] px-3.5 py-2.5 text-xs leading-relaxed text-amber-950 ring-1 ring-inset ring-amber-600/25 dark:bg-amber-400/[0.09] dark:text-amber-200 dark:ring-amber-300/25">
                      <ExclamationTriangleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                      <div>
                        <span className="font-semibold">{tr('可尝试无线升级。')}</span>
                        {tr('若设备当前运行旧版')} <span className="font-mono font-semibold">0x2C</span> {tr('无线固件，有线刷写可能会失败。请先退出刷机模式或重启设备，再连接 Doorman 接收器，在「设备」页找到该设备，点「可更新」或「需更新」。')}
                      </div>
                    </div>
                  ))}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                    <span>{tr(phase === 'pending' ? '本次操作日志' : '本次错误日志')}</span>
                    <span className="font-mono tabular-nums">
                      {tr(logsTruncated
                        ? `仅显示最新 ${MAX_RENDERED_LOG_LINES} 条日志（共 ${logs.length} 条）`
                        : `${logs.length} 行`)}
                    </span>
                  </div>
                  <div
                    ref={logContainerRef}
                    className="max-h-48 overflow-y-auto rounded-xl bg-zinc-950/[0.045] p-3 font-mono text-[11.5px] leading-relaxed text-zinc-700 ring-1 ring-inset ring-zinc-900/[0.09] dark:bg-black/45 dark:text-zinc-300 dark:ring-white/10"
                  >
                    {displayedLogs.length === 0 ? (
                      <div className="text-zinc-400 dark:text-zinc-500">{tr('无额外输出日志')}</div>
                    ) : (
                      displayedLogs.map((line, idx) => (
                        <div key={idx} className="break-all">
                          {line}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="glass-panel-header flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-b-0 border-zinc-900/[0.08] px-5 py-3.5 dark:border-white/10">
            <div className="flex flex-wrap items-center justify-end gap-2">
              {phase === 'preflight' && target && (
                <>
                  <HButton variant="secondary" size="sm" onClick={onClose}>
                    {tr(emptyBatch ? '关闭' : '取消')}
                  </HButton>

                  {emptyBatch ? null : target.kind === 'basestation' ? (
                    <>
                      <HButton
                        variant="amber"
                        size="sm"
                        disabled={Boolean(driverBlock) || !bsConfirm || !target.hasStockBaseImage}
                        onClick={() => void handleStartFlash(true)}
                      >
                        {tr(steamvrActive && canAutoSyncDriver
                          ? '关闭 Steam 和 SteamVR、更新驱动并还原原厂'
                          : steamvrActive
                            ? '关闭 Steam 和 SteamVR 并还原原厂'
                            : canAutoSyncDriver
                              ? '更新驱动并还原原厂'
                              : '还原原厂 1.0 固件')}
                      </HButton>
                      <HButton
                        variant="primary"
                        size="sm"
                        disabled={Boolean(driverBlock) || !bsConfirm || !target.hasLhbsImage}
                        onClick={() => void handleStartFlash(false)}
                      >
                        <BoltIcon className="size-3.5" />
                        {tr(steamvrActive && canAutoSyncDriver
                          ? '关闭 Steam 和 SteamVR、更新驱动并刷入四基站固件'
                          : steamvrActive
                            ? '关闭 Steam 和 SteamVR 并刷入四基站固件'
                            : canAutoSyncDriver
                              ? '更新驱动并刷入四基站固件'
                              : '刷入四基站固件')}
                      </HButton>
                    </>
                  ) : (
                    <HButton
                      variant={
                        steamvrActive || canAutoSyncDriver || target.kind === 'wiredBootloader'
                          ? 'amber'
                          : 'primary'
                      }
                      size="sm"
                      disabled={Boolean(startDisabledReason)}
                      onClick={() => void handleStartFlash()}
                    >
                      <BoltIcon className="size-3.5" />
                      {tr(primaryActionLabel)}
                    </HButton>
                  )}
                </>
              )}

              {phase === 'running' && (
                <HButton variant="secondary" size="sm" disabled>
                  {tr('刷写进行中...')}
                </HButton>
              )}

              {phase === 'success' && (
                <HButton variant="primary" size="sm" onClick={onClose}>
                  {tr('完成')}
                </HButton>
              )}

              {(phase === 'pending' || phase === 'mismatch') && (
                <HButton variant="secondary" size="sm" onClick={onClose}>{tr('关闭')}</HButton>
              )}
              {phase === 'error' && (
                <>
                  <HButton variant="secondary" size="sm" onClick={onClose}>
                    {tr('关闭')}
                  </HButton>
                  <HButton variant="primary" size="sm" disabled={refreshing} onClick={handleRetry}>
                    <ArrowPathIcon className="size-3.5" />
                    {tr('重试')}
                  </HButton>
                </>
              )}
            </div>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}
