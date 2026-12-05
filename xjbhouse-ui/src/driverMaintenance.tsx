import { useCallback, useEffect, useRef, useState } from 'react';
import { ExclamationTriangleIcon, XMarkIcon } from '@heroicons/react/20/solid';
import { callBridge, notifyUser } from './backend';
import { HButton } from './components/ui';
import { formatVersionTag, isInstalledDriverOutdated, type AppInfo, type InstallerStatus } from './types';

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
  telemetryConnected: boolean,
  toast: (msg: string, err?: boolean) => void,
  pushLocalLog: (level: string, text: string) => void,
) {
  const [steamvrRunning, setSteamvrRunning] = useState(false);
  const [installerStatus, setInstallerStatus] = useState<InstallerStatus | null>(null);
  const prevReplacedRef = useRef(false);
  const prevOutdatedRef = useRef(false);
  const postOtaHandledRef = useRef(false);
  const [replacedBannerDismissed, setReplacedBannerDismissed] = useState(false);
  const [outdatedBannerDismissed, setOutdatedBannerDismissed] = useState(false);
  const [repairingDriver, setRepairingDriver] = useState(false);
  const installerPollInFlightRef = useRef<Promise<InstallerStatus | null> | null>(null);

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

  const checkDriverAfterStartup = useCallback(async (info: AppInfo) => {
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
    return st;
  }, [refreshInstallerStatus, toast, pushLocalLog]);

  const isDriverReplaced = Boolean(installerStatus?.replaced);
  const isDriverOutdated =
    !isDriverReplaced && isInstalledDriverOutdated(installerStatus, appVersion);
  const runningRuntimesCount = installerStatus?.runningRuntimes?.length ?? 0;
  const cleanAppVersion = (appVersion || '1.3.5.02').split('-')[0].replace(/^v/i, '');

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
  return {
    installerStatus, refreshInstallerStatus, refreshInstallerStatusVoid,
    steamvrRunning, setSteamvrRunning, postOtaHandledRef, checkDriverAfterStartup,
    isDriverReplaced, isDriverOutdated, replacedBannerDismissed, outdatedBannerDismissed,
    setReplacedBannerDismissed, setOutdatedBannerDismissed, cleanAppVersion,
    runningRuntimesCount, repairingDriver, handleQuickSyncDriver,
  };
}

export function DriverMaintenanceBanner({ driver, openDetails }: {
  driver: ReturnType<typeof useDriverMaintenance>;
  openDetails: () => void;
}) {
  const {
    installerStatus, isDriverReplaced, isDriverOutdated, replacedBannerDismissed, outdatedBannerDismissed,
    cleanAppVersion, runningRuntimesCount, repairingDriver, handleQuickSyncDriver,
    setReplacedBannerDismissed, setOutdatedBannerDismissed,
  } = driver;
  if (!installerStatus || !(isDriverReplaced && !replacedBannerDismissed || isDriverOutdated && !outdatedBannerDismissed)) {
    return null;
  }
  return (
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
          onClick={openDetails}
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
  );
}
