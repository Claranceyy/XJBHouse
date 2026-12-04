import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  BookOpenIcon,
  CpuChipIcon,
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
import {
  HBadge,
  HButton,
  HCard,
  HConfirmDialog,
  HInput,
  HSelect,
} from '../components/ui';
import {
  EASE_MORPH,
  MOTION_DURATIONS,
  captureFlipRects,
  getMotionDuration,
  playFlipTranslations,
} from '../lib/motion';
import {
  formatVersionTag,
  isInstalledDriverOutdated,
  type BridgeDongle,
  type InstallerStatus,
  type OtaChannelMode,
  type OtaCheckResult,
  type OtaProgressEvent,
} from '../types';

export type FwSubTab = 'existing' | 'first' | 'radio' | 'basestation' | 'devicetype';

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

function formatPublishedDate(raw: string | undefined): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function FirmwareView({
  installerStatus,
  refreshInstallerStatus,
  pushLocalLog,
  toast,
  dongles = [],
  otaInfo,
  onOtaInfoChange,
  appVersion,
  onOpenGuide,
}: {
  installerStatus: InstallerStatus | null;
  refreshInstallerStatus: (customPath?: string) => Promise<void>;
  pushLocalLog: (level: string, text: string) => void;
  toast: (msg: string, err?: boolean) => void;
  dongles?: BridgeDongle[];
  initialSubTab?: FwSubTab;
  initialBoardId?: number;
  otaInfo?: OtaCheckResult | null;
  onOtaInfoChange?: (info: OtaCheckResult | null) => void;
  appVersion?: string;
  onOpenGuide?: (triggerEl?: HTMLElement | null) => void;
}) {
  const [steamvrDraft, setSteamvrDraft] = useState(installerStatus?.steamvrRoot ?? '');
  const [installerBusy, setInstallerBusy] = useState(false);
  const [closingRuntimes, setClosingRuntimes] = useState(false);
  const [installerLogs, setInstallerLogs] = useState<string[]>([]);
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);
  const [uninstallTriggerEl, setUninstallTriggerEl] = useState<HTMLElement | null>(null);
  const [driverActionPrompted, setDriverActionPrompted] = useState(false);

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

  useEffect(() => {
    if (installerStatus?.steamvrRoot) {
      setSteamvrDraft(installerStatus.steamvrRoot);
    }
  }, [installerStatus?.steamvrRoot]);

  const runInstallerMutation = async (method: 'installer.install' | 'installer.uninstall') => {
    if (!installerStatus) return;
    const upgrading =
      method === 'installer.install' && isInstalledDriverOutdated(installerStatus, appVersion);
    setInstallerBusy(true);
    setInstallerLogs([
      method === 'installer.install'
        ? upgrading
          ? '正在同步升级 XJBHouse 驱动...'
          : '正在注入 XJBHouse 驱动...'
        : '正在卸载驱动并恢复原厂备份...',
    ]);
    try {
      const res = await callBridge<{ logs: string[]; status: InstallerStatus }>(method, {
        steamvr: installerStatus.steamvrRoot,
      });
      const lines = res.logs?.length ? res.logs : ['执行完成'];
      setInstallerLogs(lines);
      pushLocalLog('info', lines.join(' | '));
      toast(
        method === 'installer.install'
          ? upgrading
            ? 'SteamVR 驱动已同步升级至新版'
            : 'SteamVR 驱动注入成功'
          : '已还原 SteamVR 原厂驱动',
      );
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
  const cleanVersion = (appVersion || st?.version || '1.2.0').split('-')[0].replace(/^v/i, '');
  const outdated = isInstalledDriverOutdated(st, appVersion);
  const needsDriverInstall = Boolean(
    st?.steamvrValid && (!st.installed || outdated || Boolean(st.replaced)),
  );
  const showRunningBanner = Boolean(
    st && hasRunning && (needsDriverInstall || driverActionPrompted),
  );
  const otaPct = normalizeOtaPercent(otaProgress);

  useEffect(() => {
    if (!hasRunning) {
      setDriverActionPrompted(false);
    }
  }, [hasRunning]);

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
    setOtaProgress({
      stage: 'checking',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      message: '正在检查最新发行版本...',
    });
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
      setOtaProgress(null);
    } catch (e) {
      toast(`检查更新失败: ${String(e)}`, true);
      setOtaProgress(null);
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

  /* ---- Running-Process Warning Banner FLIP Reflow ---- */
  const driverFlipRef = useRef<HTMLDivElement | null>(null);
  const runningBannerRef = useRef<HTMLDivElement | null>(null);
  const prevDriverRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const prevShowRunningRef = useRef<boolean>(showRunningBanner);
  const driverFlipInitRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    const container = driverFlipRef.current;
    if (!container) return;

    if (!driverFlipInitRef.current) {
      driverFlipInitRef.current = true;
      prevShowRunningRef.current = showRunningBanner;
      prevDriverRectsRef.current = captureFlipRects(container);
      return;
    }

    if (prevShowRunningRef.current === showRunningBanner) {
      prevDriverRectsRef.current = captureFlipRects(container);
      return;
    }

    const appeared = showRunningBanner && !prevShowRunningRef.current;
    prevShowRunningRef.current = showRunningBanner;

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
  }, [showRunningBanner, runningRuntimesKey, installerLogs.length]);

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

  const releaseDate = formatPublishedDate(effectiveOtaInfo?.publishedAt);
  const trimmedNotes = (effectiveOtaInfo?.notes ?? '').trim();

  return (
    <div className="grid h-full grid-cols-12 gap-4">
      {/* LEFT: Current Configuration Status */}
      <HCard className="col-span-6 flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-3 dark:border-white/10">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
              <ShieldCheckIcon className="size-4" />
            </div>
            <span className="text-sm font-semibold text-zinc-900 dark:text-white">
              当前配置状态
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {onOpenGuide && (
              <HButton
                variant="soft"
                size="xs"
                onClick={(e) => onOpenGuide(e.currentTarget)}
              >
                <BookOpenIcon className="size-3.5" />
                配置向导
              </HButton>
            )}
            <HButton variant="secondary" size="xs" onClick={() => void refreshInstallerStatus()}>
              <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
              刷新
            </HButton>
          </div>
        </div>

        {/* 2 Status Tiles: SteamVR Driver + Stock Backup */}
        <div className="grid shrink-0 grid-cols-2 gap-3">
          <div className="glass-well rounded-2xl p-4">
            <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
              SteamVR 驱动
            </div>
            <div className="mt-2">
              {!st ? (
                <HBadge tone="zinc">读取中</HBadge>
              ) : !st.steamvrValid ? (
                <HBadge tone="rose" dot>
                  无效目录
                </HBadge>
              ) : st.installed ? (
                outdated ? (
                  <HBadge tone="amber" dot>
                    {st.installedVersion.trim()
                      ? `待升级 ${formatVersionTag(st.installedVersion)} → v${cleanVersion}`
                      : `待升级 → v${cleanVersion}`}
                  </HBadge>
                ) : (
                  <HBadge tone="emerald" dot>
                    已注入 {formatVersionTag(st.installedVersion || st.version)}
                  </HBadge>
                )
              ) : st.replaced ? (
                <HBadge tone="amber" dot>
                  被更新覆盖
                </HBadge>
              ) : (
                <HBadge tone="zinc">原厂驱动</HBadge>
              )}
            </div>
          </div>

          <div className="glass-well rounded-2xl p-4">
            <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
              原厂备份 (.stock)
            </div>
            <div className="mt-2">
              <HBadge tone={st?.hasStockBackup ? 'sky' : 'zinc'}>
                {st?.hasStockBackup ? '已安全备份' : '未备份'}
              </HBadge>
            </div>
          </div>
        </div>

        {/* Connected Doorman Receiver Status */}
        <div className="glass-well shrink-0 space-y-2.5 rounded-2xl p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
              <CpuChipIcon className="size-4 text-zinc-500 dark:text-zinc-400" />
              <span>Doorman 接收器</span>
            </div>
            {dongles.length > 0 && (
              <HBadge tone="emerald" dot className="font-mono">
                {dongles.length} 台在线
              </HBadge>
            )}
          </div>

          {dongles.length > 0 ? (
            <div className="space-y-1.5">
              {dongles.map((d) => (
                <div
                  key={d.serial}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/70 px-3 py-2 ring-1 ring-inset ring-zinc-900/[0.07] dark:bg-white/[0.045] dark:ring-white/10"
                >
                  <span className="truncate font-mono text-xs text-zinc-800 dark:text-zinc-100">
                    {d.boardName} · {d.serial} · 固件 {fmtFwHex(d.firmware)}
                  </span>
                  <HBadge tone="zinc" className="shrink-0 font-mono">
                    {d.role === 'repeater' ? '中继' : `已配对 ${d.paired} / 在线 ${d.joined}`}
                  </HBadge>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              当前未检测到 Doorman 接收器（插上后可在向导中刷写）
            </p>
          )}
        </div>

        {/* SteamVR Directory Path */}
        <div className="shrink-0 space-y-1.5">
          <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
            SteamVR 安装目录
          </div>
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
        </div>

        {/* FLIP Reflow Region: Running Warning + Driver Actions + Conditional Logs */}
        <div ref={driverFlipRef} className="-m-1 flex flex-1 flex-col gap-3.5 overflow-clip p-1">
          {showRunningBanner && st && (
            <div
              ref={runningBannerRef}
              className="shrink-0 space-y-2 rounded-xl bg-amber-500/[0.08] p-3.5 ring-1 ring-inset ring-amber-500/22 dark:bg-amber-400/[0.07] dark:ring-amber-300/20"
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
              <div className="font-mono text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                {st.runningRuntimes.join(' · ')}
              </div>
            </div>
          )}

          <div data-flip-id="driver-actions" className="grid shrink-0 grid-cols-2 gap-2.5">
            <HButton
              variant="primary"
              disabled={
                installerBusy ||
                (showRunningBanner && hasRunning) ||
                !st?.steamvrValid ||
                !st?.packageHasDriver
              }
              onClick={() => {
                if (hasRunning) {
                  setDriverActionPrompted(true);
                  toast('请先关闭运行中的 Steam / SteamVR 再注入驱动');
                  return;
                }
                void runInstallerMutation('installer.install');
              }}
            >
              <BoltIcon className="size-3.5" />
              {st?.installed
                ? outdated
                  ? '同步升级驱动'
                  : '重新注入'
                : st?.replaced
                  ? '修复驱动'
                  : '注入驱动'}
            </HButton>

            <HButton
              variant="danger"
              disabled={
                installerBusy ||
                (showRunningBanner && hasRunning) ||
                !st?.steamvrValid ||
                (!st?.installed && !st?.hasStockBackup)
              }
              onClick={(e) => {
                if (hasRunning) {
                  setDriverActionPrompted(true);
                  toast('请先关闭运行中的 Steam / SteamVR 再卸载驱动');
                  return;
                }
                setUninstallTriggerEl(e.currentTarget);
                setConfirmUninstallOpen(true);
              }}
            >
              卸载还原原厂
            </HButton>
          </div>

          {installerLogs.length > 0 && (
            <div
              data-flip-id="driver-logs"
              className="glass-well min-h-[84px] flex-1 overflow-y-auto rounded-2xl p-3.5 font-mono text-xs leading-relaxed text-zinc-700 dark:text-zinc-200"
            >
              {installerLogs.map((l, idx) => (
                <div key={idx}>{l}</div>
              ))}
            </div>
          )}
        </div>
      </HCard>

      {/* RIGHT: Software Version & Online OTA Updates */}
      <HCard className="col-span-6 flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-3 dark:border-white/10">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
              <ArrowDownTrayIcon className="size-4" />
            </div>
            <span className="text-sm font-semibold text-zinc-900 dark:text-white">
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
            <HBadge tone="emerald" dot>
              已是最新
            </HBadge>
          ) : (
            <HBadge tone="zinc">未检查</HBadge>
          )}
        </div>

        {/* Version Overview Strip */}
        <div className="grid shrink-0 grid-cols-2 gap-3">
          <div className="glass-well rounded-2xl p-4">
            <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">当前安装版本</div>
            <div className="mt-1.5 font-mono text-base font-bold text-zinc-900 dark:text-white">
              XJBHouse v{cleanVersion}
            </div>
          </div>

          <div className="glass-well rounded-2xl p-4">
            <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">远端最新版本</div>
            <div className="mt-1.5 font-mono text-base font-bold text-zinc-900 dark:text-white">
              {effectiveOtaInfo && !effectiveOtaInfo.error && effectiveOtaInfo.latestVersion
                ? formatVersionTag(effectiveOtaInfo.latestVersion)
                : '--'}
            </div>
          </div>
        </div>

        {/* OTA Channel Selector + Optional Custom Mirror */}
        <div className="shrink-0 space-y-2.5">
          <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">更新下载通道</div>
          <HSelect<OtaChannelMode>
            value={otaChannel}
            disabled={otaChecking || otaApplying}
            options={[
              { value: 'auto', label: '自动优选（国内友好）' },
              { value: 'mirror', label: '国内镜像加速' },
              { value: 'direct', label: 'GitHub 直连' },
            ]}
            onChange={handleChannelChange}
            className="w-full"
          />

          {otaChannel === 'mirror' && (
            <HInput
              mono
              value={customMirror}
              onChange={handleMirrorChange}
              placeholder="默认自动优选国内镜像，或填 https://..."
              className="w-full"
            />
          )}
        </div>

        {/* Primary OTA Action Row */}
        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          <HButton
            variant={effectiveOtaInfo?.hasUpdate ? 'secondary' : 'primary'}
            disabled={otaChecking || otaApplying}
            onClick={() => void handleCheckUpdate()}
          >
            <ArrowPathIcon
              className={`size-3.5 ${
                effectiveOtaInfo?.hasUpdate ? 'text-zinc-500 dark:text-zinc-300' : ''
              } ${otaChecking ? 'animate-spin' : ''}`}
            />
            {otaChecking ? '检查中...' : '检查更新'}
          </HButton>

          {effectiveOtaInfo?.hasUpdate && effectiveOtaInfo.downloadUrl && (
            <HButton
              variant="primary"
              disabled={otaApplying || otaChecking}
              onClick={() => void handleApplyUpdate()}
            >
              <ArrowDownTrayIcon className="size-3.5" />
              {otaApplying ? '正在更新...' : '一键更新并重启'}
            </HButton>
          )}

          {effectiveOtaInfo?.releasePageUrl && (
            <HButton
              variant="secondary"
              onClick={async () => {
                try {
                  await openExternalUrl(effectiveOtaInfo.releasePageUrl);
                } catch (e) {
                  toast(`打开发布页失败: ${String(e)}`, true);
                }
              }}
            >
              <ArrowTopRightOnSquareIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
              浏览器打开 Release
            </HButton>
          )}
        </div>

        {/* Pure-GPU scaleX OTA Progress Bar */}
        {otaProgress && (
          <div className="glass-well shrink-0 space-y-2 rounded-2xl p-4">
            <div className="flex items-center justify-between gap-2 text-xs">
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
              <span className="shrink-0 font-mono text-xs tabular-nums text-zinc-500 dark:text-zinc-400">
                {otaProgress.downloadedBytes > 0
                  ? otaProgress.totalBytes > 0
                    ? `${formatBytesMB(otaProgress.downloadedBytes)} / ${formatBytesMB(otaProgress.totalBytes)}`
                    : formatBytesMB(otaProgress.downloadedBytes)
                  : `${otaPct}%`}
              </span>
            </div>
            <div className="relative h-2 w-full overflow-hidden rounded-[3px] bg-zinc-900/12 dark:bg-white/10">
              <div
                className="h-full w-full origin-left bg-zinc-800 transition-transform duration-180 ease-in-out motion-reduce:transition-none dark:bg-zinc-200"
                style={{ transform: `scaleX(${otaPct / 100})` }}
              />
              <div className="pixel-segment-overlay absolute inset-0" />
            </div>
          </div>
        )}

        {/* OTA Error Banner */}
        {effectiveOtaInfo?.error && (
          <div className="shrink-0 rounded-xl bg-rose-500/[0.08] px-3.5 py-2.5 text-xs text-rose-800 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.08] dark:text-rose-300 dark:ring-rose-400/22">
            检查更新异常：{effectiveOtaInfo.error}
          </div>
        )}

        {/* Concise Release Notes Preview When Update Available */}
        {effectiveOtaInfo?.hasUpdate && (
          <div className="glass-well flex min-h-0 flex-1 flex-col gap-2 rounded-2xl p-4">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.07] pb-2 dark:border-white/8">
              <span className="text-xs font-semibold text-zinc-900 dark:text-white">
                {effectiveOtaInfo.releaseName || effectiveOtaInfo.latestVersion}
              </span>
              <div className="flex items-center gap-2 font-mono text-xs tabular-nums text-zinc-500 dark:text-zinc-400">
                {effectiveOtaInfo.assetSize > 0 && (
                  <span>{formatBytesMB(effectiveOtaInfo.assetSize)}</span>
                )}
                {releaseDate && <span>{releaseDate}</span>}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
              {trimmedNotes || '本次发行包含功能改进与问题修复，点击「一键更新并重启」即可自动升级。'}
            </div>
          </div>
        )}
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
