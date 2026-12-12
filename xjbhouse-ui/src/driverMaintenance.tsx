import { tr } from './i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useUpdateConfirmation } from './components/useUpdateConfirmation';
import { callBridge, notifyUser } from './backend';
import type { GlobalNoticeItem } from './components/GlobalNoticeBar';
import { driverUpdateTitle } from './lib/onboarding';
import { driverMatches } from './lib/flashPreflight';
import { isInstalledDriverOutdated, type AppInfo, type InstallerStatus } from './types';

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

export function useDriverMaintenance(
  appVersion: string | undefined,
  toast: (msg: string, err?: boolean) => void,
  pushLocalLog: (level: string, text: string) => void,
) {
  const [steamvrRunning, setSteamvrRunning] = useState(false);
  const [installerStatus, setInstallerStatus] = useState<InstallerStatus | null>(null);
  const [installerStatusFailed, setInstallerStatusFailed] = useState(false);
  const prevReplacedRef = useRef(false);
  const prevOutdatedRef = useRef(false);
  const updateConfirmation = useUpdateConfirmation();
  const [replacedBannerDismissed, setReplacedBannerDismissed] = useState(false);
  const [outdatedBannerDismissed, setOutdatedBannerDismissed] = useState(false);
  const [repairingDriver, setRepairingDriver] = useState(false);
  const installerPollInFlightRef = useRef<Promise<InstallerStatus | null> | null>(null);

  const refreshInstallerStatus = useCallback(
    async (customPath?: string, fresh = false): Promise<InstallerStatus | null> => {
      if (!customPath && !fresh && installerPollInFlightRef.current) {
        return installerPollInFlightRef.current;
      }
      let task: Promise<InstallerStatus | null> | null = null;
      task = (async (): Promise<InstallerStatus | null> => {
        let timer: number | undefined;
        try {
          // Only time out the status read. An install or a hardware command must finish on its own.
          const st = await Promise.race([
            callBridge<InstallerStatus>('installer.status', customPath ? { steamvr: customPath } : {}),
            new Promise<never>((_, reject) => {
              timer = window.setTimeout(() => reject(new Error('驱动检测超时')), 6000);
            }),
          ]);
          if (!Array.isArray(st?.runningRuntimes)) throw new Error('无法确认运行中的进程');
          setInstallerStatusFailed(false);
          setInstallerStatus(st);
          const vrActive = (st.runningRuntimes ?? []).some((p) =>
            STEAMVR_PROCS.has(p.toLowerCase()),
          );
          setSteamvrRunning(vrActive);
          return st;
        } catch {
          setInstallerStatusFailed(true);
          return null;
        } finally {
          window.clearTimeout(timer);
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

  // A poll started before shutdown or installation cannot verify its result.
  const refreshFlashStatus = useCallback(
    (customPath?: string) => refreshInstallerStatus(customPath, true),
    [refreshInstallerStatus],
  );

  const refreshInstallerStatusVoid = useCallback(
    async (customPath?: string) => {
      await refreshInstallerStatus(customPath);
    },
    [refreshInstallerStatus],
  );

  const checkDriverAfterStartup = useCallback(async (info: AppInfo) => {
    const st = await refreshInstallerStatus();
    if (info.launch.post_ota) {
      // Startup is verification only. Never reinstall a driver or close a game here.
      const verified = st && driverMatches(st, info.version);
      const missing = !st || st.replaced || st.driverRepairRequired || st.hasStockBackup;
      const message = verified ? 'XJBHouse 和 XJB 定位驱动已同步更新'
        : missing || st.installed ? 'XJBHouse 已重启。请到「驱动」页点「刷新」，确认定位驱动是否已更新。'
        : 'XJBHouse 已更新';
      const warn = !verified && Boolean(missing || st?.installed);
      toast(message, warn);
      pushLocalLog(warn ? 'warn' : 'info', message);
    }
    return st;
  }, [refreshInstallerStatus, toast, pushLocalLog]);

  const isDriverReplaced = Boolean(installerStatus?.replaced);
  const isDriverOutdated =
    !isDriverReplaced && isInstalledDriverOutdated(installerStatus, appVersion);
  const runningRuntimesCount = installerStatus?.runningRuntimes?.length ?? 0;
  const cleanAppVersion = (appVersion || '1.3.6.05').split('-')[0].replace(/^v/i, '');

  // Immediate alert toast, log & native desktop/VR notification on false -> true driver-overwrite transition
  useEffect(() => {
    const prev = prevReplacedRef.current;
    prevReplacedRef.current = isDriverReplaced;
    if (!prev && isDriverReplaced) {
      setReplacedBannerDismissed(false);
      toast('XJB 定位驱动已被替换，请到「驱动」页点「修复驱动」', true);
      pushLocalLog(
        'warn',
        '检测到 SteamVR 中的 driver_lighthouse.dll 已不再是 XJB 定位驱动',
      );
      void notifyUser({
        title: tr('XJBHouse · 定位驱动需要修复'),
        body: tr('XJB 定位驱动已被替换。点击打开「驱动」页，修复后再刷写固件。'),
        vrText: tr('XJB 定位驱动已被替换，请在电脑端「驱动」页点「修复驱动」'),
        persistent: true,
        dedupeKey: 'driver-replaced',
        targetTab: 'firmware',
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
      const title = driverUpdateTitle(installerStatus, cleanAppVersion);
      toast(`${title}。请到「驱动」页点「更新驱动」。`);
      pushLocalLog('warn', `${title}。更新后请重启 SteamVR。`);
      void notifyUser({
        title: tr('XJBHouse · 定位驱动需要更新'),
        body: tr(`${title}。点击打开「驱动」页。`),
        vrText: tr('请在电脑端「驱动」页点「更新驱动」，再重启 SteamVR'),
        persistent: false,
        dedupeKey: `driver-outdated:${cleanAppVersion}`,
        targetTab: 'firmware',
      }).catch(() => {});
    } else if (prev && !isDriverOutdated) {
      setOutdatedBannerDismissed(false);
    }
  }, [
    cleanAppVersion,
    installerStatus,
    isDriverOutdated,
    pushLocalLog,
    toast,
  ]);

  async function handleQuickSyncDriver() {
    if (repairingDriver || !installerStatus) return;
    try {
      const approval = await updateConfirmation.ask('driver', appVersion);
      if (!approval) return;
      if (approval.driverRoot !== installerStatus.steamvrRoot || approval.replaced !== installerStatus.replaced) {
        throw new Error('驱动状态已变化，请重新确认');
      }
      setRepairingDriver(true);
      if (approval.approvedRuntimes.length) {
        await callBridge('runtimes.close', { approvedRuntimes: approval.approvedRuntimes });
      }
      const result = await callBridge<{ status: InstallerStatus }>('installer.install', {
        steamvr: approval.driverRoot,
      });
      if (!driverMatches(result.status, appVersion) || result.status.steamvrRoot !== approval.driverRoot) {
        throw new Error('无法确认驱动版本或刷写保护是否生效。请到「驱动」页核对 SteamVR 安装目录，再点「刷新」。');
      }
      toast('XJB 定位驱动已更新，重启 SteamVR 后生效');
      pushLocalLog('info', '已手动同步 XJB 定位驱动');
    } catch (error) {
      toast(String(error), true);
      pushLocalLog('error', '驱动同步失败，' + String(error));
    } finally {
      setRepairingDriver(false);
      await refreshInstallerStatus();
    }
  }

  return {
    installerStatus, installerStatusFailed, refreshInstallerStatus, refreshInstallerStatusVoid, refreshFlashStatus,
    steamvrRunning, setSteamvrRunning, checkDriverAfterStartup, updateDialog: updateConfirmation.dialog,
    isDriverReplaced, isDriverOutdated, replacedBannerDismissed, outdatedBannerDismissed,
    setReplacedBannerDismissed, setOutdatedBannerDismissed, cleanAppVersion,
    runningRuntimesCount, repairingDriver, handleQuickSyncDriver,
  };
}

export function buildDriverNoticeItem(
  driver: ReturnType<typeof useDriverMaintenance>,
  openDetails: () => void,
): GlobalNoticeItem | null {
  const {
    installerStatus,
    isDriverReplaced,
    isDriverOutdated,
    replacedBannerDismissed,
    outdatedBannerDismissed,
    cleanAppVersion,
    runningRuntimesCount,
    repairingDriver,
    handleQuickSyncDriver,
    setReplacedBannerDismissed,
    setOutdatedBannerDismissed,
  } = driver;

  if (!installerStatus) return null;

  if (isDriverReplaced && !replacedBannerDismissed) {
    return {
      id: 'driver-replaced',
      tone: 'amber',
      title: 'XJB 定位驱动已被替换',
      detail: `修复后才能刷写固件${runningRuntimesCount > 0 ? ' · 将强制关闭 Steam 和 SteamVR，当前 VR 游戏会退出' : ''}`,
      primaryAction: {
        label: repairingDriver ? '正在修复…' : '修复驱动…',
        variant: 'amber',
        disabled: repairingDriver || !installerStatus.packageHasDriver,
        onClick: () => void handleQuickSyncDriver(),
      },
      secondaryAction: {
        label: '查看状态',
        variant: 'secondary',
        onClick: openDetails,
      },
      onDismiss: () => setReplacedBannerDismissed(true),
    };
  }

  if (isDriverOutdated && !outdatedBannerDismissed) {
    return {
      id: 'driver-outdated',
      tone: 'amber',
      title: driverUpdateTitle(installerStatus, cleanAppVersion),
      detail: `更新驱动后请重启 SteamVR${
        runningRuntimesCount > 0 ? ' · 将强制关闭 Steam 和 SteamVR，当前 VR 游戏会退出' : ''
      }`,
      primaryAction: {
        label: repairingDriver ? '正在更新…' : '更新驱动…',
        variant: 'amber',
        disabled: repairingDriver || !installerStatus.packageHasDriver,
        onClick: () => void handleQuickSyncDriver(),
      },
      secondaryAction: {
        label: '查看状态',
        variant: 'secondary',
        onClick: openDetails,
      },
      onDismiss: () => setOutdatedBannerDismissed(true),
    };
  }

  return null;
}
