import { useLocale, type UiLocale, tr, msg } from '../i18n';
import { LanguagePicker } from '../components/LanguagePicker';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  BoltIcon,
  BookOpenIcon,
  CheckCircleIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
  FolderOpenIcon,
  GlobeAltIcon,
  HeartIcon,
  InformationCircleIcon,
  ShieldCheckIcon,
} from '@heroicons/react/20/solid';
import {
  callBridge,
  checkAppUpdate,
  downloadAndApplyUpdate,
  fetchAppChangelog,
  onEvent,
  openExternalUrl,
} from '../backend';
import {
  HBadge,
  HButton,
  HCard,
  HCollapse,
  HConfirmDialog,
  HInput,
  HSelect,
  PixelBrandMark,
} from '../components/ui';
import {
  mergeChangelogEntries,
  parseChangelogBlocks,
  parseInlineRuns,
} from '../lib/changelog';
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
  type ChangelogEntry,
  type InstallerStatus,
  type OtaChannelMode,
  type OtaCheckResult,
  type OtaProgressEvent,
} from '../types';

import { driverSetup } from '../lib/onboarding';
import { useUpdateConfirmation } from '../components/useUpdateConfirmation';
import { DeviceTypePanel } from '../components/DeviceTypePanel';
import type { FirmwareRoute } from '../firmwareRoute';
import type { GuideStepId } from '../components/SetupGuideModal';

const OTA_CHANNEL_STORAGE_KEY = 'xjb-ota-channel';
const OTA_MIRROR_STORAGE_KEY = 'xjb-ota-mirror';
const GITHUB_REPO_URL = 'https://github.com/Claranceyy/XJBHouse';
const GITHUB_RELEASES_URL = 'https://github.com/Claranceyy/XJBHouse/releases';

interface AboutCopy {
  cardTitle: string;
  repoBtn: string;
  releasesBtn: string;
  intro: string;
  creditsTitle: string;
  credits: ReadonlyArray<{
    title: string;
    author: string;
    url?: string;
    desc: string;
  }>;
  ecosystemNote: string;
}

const ABOUT_COPY_BY_LOCALE: Record<UiLocale, AboutCopy> = {
  zh: {
    cardTitle: '关于',
    repoBtn: 'GitHub 开源仓库',
    releasesBtn: '版本与下载',
    intro:
      'XJBHouse 是 XJBstudio 开发的开源 VR 追踪工具，支持安装驱动、管理接收器和空间校准。项目采用 MIT 许可，与 Valve 及 HTC 官方无关联。',
    creditsTitle: '鸣谢开源作者与上游项目',
    credits: [
      {
        title: 'OpenHouse & Doorman Firmware',
        author: 'YusufOzmen01',
        url: 'https://github.com/YusufOzmen01/openhouse',
        desc: '提供 Lighthouse 定位驱动和 Doorman 无线通信协议。',
      },
      {
        title: 'OpenVR-SpaceCalibrator',
        author: 'pushrax · hyblocker 及社区贡献者',
        url: 'https://github.com/hyblocker/OpenVR-SpaceCalibrator',
        desc: 'XJBHouse 的连续空间校准参考了这一项目。',
      },
      {
        title: 'Lighthouse BLE',
        author: 'ShayBox · btleplug',
        url: 'https://github.com/ShayBox/Lighthouse',
        desc: '支持通过蓝牙查找 Lighthouse 2.0 基站并更改信道。',
      },
    ],
    ecosystemNote:
      '感谢 Valve OpenVR SDK、Ceres Solver、Eigen、hidapi 和 Tauri 的维护者。',
    },
  en: {
    cardTitle: 'About',
    repoBtn: 'GitHub Repository',
    releasesBtn: 'Release Notes',
    intro:
      'XJBHouse is a free, open-source VR tracking tool by XJBstudio for driver installation, receiver management and space calibration. Licensed under MIT. Unaffiliated with Valve or HTC.',
    creditsTitle: 'Open-Source Acknowledgements',
    credits: [
      {
        title: 'OpenHouse & Doorman Firmware',
        author: 'YusufOzmen01',
        url: 'https://github.com/YusufOzmen01/openhouse',
        desc: 'Original author of the open-source Lighthouse optical solver driver and nRF52 Doorman low-latency multi-tracker radio stack.',
      },
      {
        title: 'OpenVR-SpaceCalibrator',
        author: 'pushrax · hyblocker & contributors',
        url: 'https://github.com/hyblocker/OpenVR-SpaceCalibrator',
        desc: 'Pioneering mixed-VR playspace alignment and continuous head-tracker calibration that inspired our built-in calibration engine.',
      },
      {
        title: 'Lighthouse BLE',
        author: 'ShayBox · btleplug',
        url: 'https://github.com/ShayBox/Lighthouse',
        desc: 'Cross-platform Bluetooth Low Energy discovery and channel control for Lighthouse 2.0 base stations.',
      },
    ],
    ecosystemNote:
      'Special thanks to the maintainers of Valve OpenVR SDK, Ceres Solver, Eigen, hidapi, and Tauri.',
    },
  ja: {
    cardTitle: '概要',
    repoBtn: 'GitHub リポジトリ',
    releasesBtn: 'リリースノート',
    intro:
      'XJBHouse は XJBstudio が開発した無料の VR トラッキングツールです。ドライバーの導入、受信機の管理、空間補正ができます。MIT ライセンスで公開され、Valve および HTC とは無関係です。',
    creditsTitle: 'オープンソース謝辞',
    credits: [
      {
        title: 'OpenHouse & Doorman Firmware',
        author: 'YusufOzmen01',
        url: 'https://github.com/YusufOzmen01/openhouse',
        desc: 'オープンソース Lighthouse 光学測位ドライバおよび nRF52 Doorman 低遅延無線ファームウェアの原作者であり、本プロジェクトの中核基盤です。',
      },
      {
        title: 'OpenVR-SpaceCalibrator',
        author: 'pushrax · hyblocker ほかコントリビューター',
        url: 'https://github.com/hyblocker/OpenVR-SpaceCalibrator',
        desc: '異なるトラッキング空間の自動整列・連続キャリブレーションを切り拓いた先駆的プロジェクトです。',
      },
      {
        title: 'Lighthouse BLE',
        author: 'ShayBox · btleplug',
        url: 'https://github.com/ShayBox/Lighthouse',
        desc: 'Lighthouse 2.0 ベースステーションの BLE スキャンおよびチャンネル制御ライブラリを提供します。',
      },
    ],
    ecosystemNote:
      'Valve OpenVR SDK、Ceres Solver、Eigen、hidapi、Tauri コミュニティの皆様にも深く感謝いたします。',
    },
  ko: {
    cardTitle: '정보',
    repoBtn: 'GitHub 저장소',
    releasesBtn: '릴리스 노트',
    intro:
      'XJBHouse는 XJBstudio에서 개발한 무료 오픈 소스 VR 추적 도구입니다. 드라이버 설치, 수신기 관리 및 공간 보정을 지원합니다. MIT 라이선스가 적용되며 Valve 및 HTC와 관련이 없습니다.',
    creditsTitle: '오픈소스 원작자 및 프로젝트 감사',
    credits: [
      {
        title: 'OpenHouse & Doorman Firmware',
        author: 'YusufOzmen01',
        url: 'https://github.com/YusufOzmen01/openhouse',
        desc: '오픈소스 Lighthouse 광학 해석 드라이버와 nRF52 Doorman 저지연 무선 프로토콜의 원작자로, 본 프로젝트의 핵심 기반을 마련했습니다.',
      },
      {
        title: 'OpenVR-SpaceCalibrator',
        author: 'pushrax · hyblocker 및 기여자',
        url: 'https://github.com/hyblocker/OpenVR-SpaceCalibrator',
        desc: '이기종 VR 공간 정렬 및 연속 헤드 트래커 보정을 개척한 선구적인 오픈소스 프로젝트입니다.',
      },
      {
        title: 'Lighthouse BLE',
        author: 'ShayBox · btleplug',
        url: 'https://github.com/ShayBox/Lighthouse',
        desc: 'Lighthouse 2.0 베이스스테이션의 BLE 스캔 및 채널 제어 기능을 제공합니다.',
      },
    ],
    ecosystemNote:
      'Valve OpenVR SDK, Ceres Solver, Eigen, hidapi, Tauri 오픈소스 생태계 기여자분들께도 감사드립니다.',
    },
};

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

function formatPublishedDate(raw: string | undefined): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function GithubMarkIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
      />
    </svg>
  );
}

export function FirmwareView({
  installerStatus,
  statusFailed = false,
  refreshInstallerStatus,
  pushLocalLog,
  toast,
  otaInfo,
  onOtaInfoChange,
  appVersion,
  onOpenGuide,
  onDeviceTypeBusyChange,
  route,
  onRouteHandled,
}: {
  installerStatus: InstallerStatus | null;
  statusFailed?: boolean;
  refreshInstallerStatus: (customPath?: string) => Promise<void>;
  pushLocalLog: (level: string, text: string) => void;
  pushLocalLogsBatch?: (entries: Array<{ level: string; text: string }>) => void;
  toast: (msg: string, err?: boolean) => void;
  dongles?: BridgeDongle[];
  route?: FirmwareRoute;
  onRouteHandled: () => void;
  otaInfo?: OtaCheckResult | null;
  onOtaInfoChange?: (info: OtaCheckResult | null) => void;
  appVersion?: string;
  onOpenGuide: (triggerEl?: HTMLElement | null, step?: GuideStepId, route?: FirmwareRoute) => void;
  onFlashBusyChange?: (busy: boolean) => void;
  onDeviceTypeBusyChange?: (busy: boolean) => void;
}) {
  const [showDeviceTypes, setShowDeviceTypes] = useState(false);
  const [deviceTypeBusy, setDeviceTypeBusy] = useState(false);
  const handleDeviceTypeBusyChange = (busy: boolean) => {
    setDeviceTypeBusy(busy);
    onDeviceTypeBusyChange?.(busy);
  };
  useEffect(() => {
    if (!route) return;
    if (route.subTab === 'devicetype') setShowDeviceTypes(true);
    onRouteHandled();
  }, [route, onRouteHandled]);

  const [steamvrDraft, setSteamvrDraft] = useState(installerStatus?.steamvrRoot ?? '');
  const [installerBusy, setInstallerBusy] = useState(false);
  const [closingRuntimes, setClosingRuntimes] = useState(false);
  const [installerLogs, setInstallerLogs] = useState<string[]>([]);
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);
  const [uninstallTriggerEl, setUninstallTriggerEl] = useState<HTMLElement | null>(null);
  const [driverActionPrompted, setDriverActionPrompted] = useState(false);
  const mountedRef = useRef(true);

  const locale = useLocale();
  const [localOtaInfo, setLocalOtaInfo] = useState<OtaCheckResult | null>(null);
  const [otaChannel, setOtaChannel] = useState<OtaChannelMode>(() => loadStoredOtaChannel());
  const [customMirror, setCustomMirror] = useState<string>(() => loadStoredOtaMirror());
  const [otaChecking, setOtaChecking] = useState(false);
  const [otaApplying, setOtaApplying] = useState(false);
  const [awaitingConfirmation, setAwaitingConfirmation] = useState(false);
  const updateConfirmation = useUpdateConfirmation();
  const [otaProgress, setOtaProgress] = useState<OtaProgressEvent | null>(null);
  const otaUnlistenRef = useRef<(() => void) | null>(null);
  const [remoteChangelog, setRemoteChangelog] = useState<ChangelogEntry[]>([]);
  const [changelogSource, setChangelogSource] = useState<string>('');
  const [changelogLoading, setChangelogLoading] = useState(false);
  const [selectedChangelogTag, setSelectedChangelogTag] = useState<string>('');
  const autoFetchedChangelogRef = useRef(false);

  const effectiveOtaInfo = otaInfo !== undefined ? otaInfo : localOtaInfo;
  const updateOtaInfo = (info: OtaCheckResult | null) => {
    setLocalOtaInfo(info);
    onOtaInfoChange?.(info);
  };
  const autoCheckedOtaRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      otaUnlistenRef.current?.();
      otaUnlistenRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (autoCheckedOtaRef.current || effectiveOtaInfo) return;
    autoCheckedOtaRef.current = true;
    const mirrorArg = otaChannel === 'mirror' ? customMirror.trim() : '';
    void checkAppUpdate(otaChannel, mirrorArg)
      .then((res) => {
        if (res && !res.error) {
          setLocalOtaInfo(res);
          onOtaInfoChange?.(res);
        }
      })
      .catch(() => {});
  }, [effectiveOtaInfo, otaChannel, customMirror, onOtaInfoChange]);

  const loadChangelog = useCallback(
    async (forceRefresh = false) => {
      setChangelogLoading(true);
      try {
        const mirrorArg = otaChannel === 'mirror' ? customMirror.trim() : '';
        const res = await fetchAppChangelog(otaChannel, mirrorArg, forceRefresh);
        if (!mountedRef.current) return;
        if (res && !res.error && res.entries.length > 0) {
          setRemoteChangelog(res.entries);
          setChangelogSource(res.source || 'GitHub Releases');
          if (forceRefresh) {
            toast('已从 GitHub 获取更新日志');
          }
        } else if (forceRefresh) {
          toast(
            res?.error ? `获取失败，已显示本地记录（${res.error}）` : '已显示软件自带的更新日志',
            Boolean(res?.error),
          );
        }
      } catch (e) {
        if (mountedRef.current && forceRefresh) {
          toast(`获取更新日志失败: ${String(e)}`, true);
        }
      } finally {
        if (mountedRef.current) {
          setChangelogLoading(false);
        }
      }
    },
    [otaChannel, customMirror, toast],
  );

  useEffect(() => {
    if (autoFetchedChangelogRef.current) return;
    autoFetchedChangelogRef.current = true;
    void loadChangelog(false);
  }, [loadChangelog]);

  useEffect(() => {
    if (installerStatus?.steamvrRoot) {
      setSteamvrDraft(installerStatus.steamvrRoot);
    }
  }, [installerStatus?.steamvrRoot]);

  const handleOpenUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (e) {
      toast(`打开链接失败: ${String(e)}`, true);
    }
  };

  const runInstallerMutation = async (method: 'installer.install' | 'installer.uninstall') => {
    if (!installerStatus) return;
    const upgrading =
      method === 'installer.install' && isInstalledDriverOutdated(installerStatus, appVersion);
    setInstallerBusy(true);
    setInstallerLogs([
      method === 'installer.install'
        ? upgrading
          ? '正在更新 XJB 定位驱动…'
          : '正在安装 XJB 定位驱动…'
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
            ? 'XJB 定位驱动已更新，重启 SteamVR 后生效'
            : 'XJB 定位驱动已安装，重启 SteamVR 后生效'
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
  const stRunningRuntimes = st?.runningRuntimes ?? [];
  const hasRunning = stRunningRuntimes.length > 0;
  const runningRuntimesKey = stRunningRuntimes.join('|');
  const cleanVersion = (appVersion || st?.version || '1.3.6.05').split('-')[0].replace(/^v/i, '');
  const driver = driverSetup(st, appVersion);
  const pathEdited = Boolean(st && steamvrDraft.trim() !== st.steamvrRoot);
  const outdated = isInstalledDriverOutdated(st, appVersion);
  const needsDriverInstall = Boolean(st?.steamvrValid && !driver.ready);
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
        setSelectedChangelogTag(formatVersionTag(res.latestVersion));
      } else {
        toast('当前已是最新版本');
      }
      setOtaProgress(null);
      void loadChangelog(false);
    } catch (e) {
      toast(`检查更新失败: ${String(e)}`, true);
      setOtaProgress(null);
    } finally {
      setOtaChecking(false);
    }
  };

  const handleApplyUpdate = async () => {
    if (!effectiveOtaInfo?.downloadUrl || otaApplying || otaChecking || awaitingConfirmation) return;
    setAwaitingConfirmation(true);
    const approval = await updateConfirmation.ask('desktop', effectiveOtaInfo.latestVersion)
      .catch((e) => { toast(String(e), true); return null; });
    if (!mountedRef.current) return;
    setAwaitingConfirmation(false);
    if (!approval) return;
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
        if (!mountedRef.current || !ev) return;
        if (ev.stage === 'applying') applyingStarted = true;
        setOtaProgress(ev);
        if (ev.stage === 'error') {
          setOtaApplying(false);
        }
      });
      if (!mountedRef.current) {
        unlisten();
        return;
      }
      otaUnlistenRef.current = unlisten;

      const mirrorArg = otaChannel === 'mirror' ? customMirror.trim() : '';
      await downloadAndApplyUpdate(effectiveOtaInfo.downloadUrl, approval, otaChannel, mirrorArg);
      if (mountedRef.current && !applyingStarted) {
        setOtaApplying(false);
        otaUnlistenRef.current?.();
        otaUnlistenRef.current = null;
      }
    } catch (e) {
      const msg = String(e);
      if (mountedRef.current) {
        setOtaProgress((prev) => ({
          stage: 'error',
          percent: prev?.percent ?? 0,
          downloadedBytes: prev?.downloadedBytes ?? 0,
          totalBytes: prev?.totalBytes ?? 0,
          message: msg,
        }));
        toast(`更新失败，${msg}`, true);
        setOtaApplying(false);
      }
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

  const aboutCopy = ABOUT_COPY_BY_LOCALE[locale];
  const aboutLanguage = locale === 'zh' ? 'zh-CN' : locale;

  const changelogEntries = useMemo(
    () =>
      mergeChangelogEntries({
        currentVersion: cleanVersion,
        otaInfo: effectiveOtaInfo,
        remoteEntries: remoteChangelog,
      }),
    [cleanVersion, effectiveOtaInfo, remoteChangelog],
  );

  const activeChangelog = useMemo(() => {
    if (changelogEntries.length === 0) return null;
    if (selectedChangelogTag) {
      const found = changelogEntries.find(
        (e) => e.normalizedTag.toLowerCase() === selectedChangelogTag.toLowerCase(),
      );
      if (found) return found;
    }
    return changelogEntries[0];
  }, [changelogEntries, selectedChangelogTag]);

  const activeChangelogBlocks = useMemo(
    () => (activeChangelog ? parseChangelogBlocks(activeChangelog.notes.split('\n').map(line => tr(line)).join('\n')) : []),
    [activeChangelog, locale],
  );
  const activeChangelogDate = formatPublishedDate(activeChangelog?.publishedAt);

  const driverUpToDate = driver.ready;
  const driverNeedsAction = needsDriverInstall;
  const driverInvalid = Boolean(st && !st.steamvrValid);

  const appUpToDate = Boolean(
    effectiveOtaInfo && !effectiveOtaInfo.error && !effectiveOtaInfo.hasUpdate,
  );
  const appHasUpdate = Boolean(effectiveOtaInfo?.hasUpdate);

  return (
    <div className="grid h-full grid-cols-1 content-start gap-4 overflow-y-auto pr-0.5 lg:grid-cols-2 lg:grid-rows-1">
      {/* LEFT COLUMN: SteamVR Driver Status + Software Update + Changelog */}
      <div className="flex flex-col gap-3.5 lg:min-h-0 lg:overflow-y-auto">
        <div className="shrink-0">
          <HCollapse open={showDeviceTypes} innerClassName="pb-3.5" unmountOnExit>
            <DeviceTypePanel
              steamvr={installerStatus?.steamvrRoot}
              onFlashBusyChange={handleDeviceTypeBusyChange}
            />
          </HCollapse>
          {/* Card 1: SteamVR Driver Status */}
          <HCard className="flex flex-col gap-3 p-4">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
            <div className="flex items-center gap-2.5">
              <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
                <ShieldCheckIcon className="size-4" />
              </div>
              <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                {tr('XJB 定位驱动')}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <HButton
                size="xs"
                variant="secondary"
                disabled={deviceTypeBusy}
                onClick={() => setShowDeviceTypes((v) => !v)}
              >
                {tr('设备类型')}
              </HButton>
              {onOpenGuide && (
                <HButton variant="soft" size="xs" onClick={(e) => onOpenGuide(e.currentTarget)}>
                  <BookOpenIcon className="size-3.5" />
                  {tr('配置向导')}
                </HButton>
              )}
              <HButton
                variant="secondary"
                size="xs"
                onClick={() => void refreshInstallerStatus()}
              >
                <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                {tr('刷新')}
              </HButton>
            </div>
          </div>

          {/* Inline Driver Status + Actions Bar */}
          <div
            className={`flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 transition-colors ${
              driverUpToDate
                ? 'bg-emerald-500/[0.08] ring-1 ring-inset ring-emerald-500/32 dark:bg-emerald-400/[0.09] dark:ring-emerald-400/32'
                : driverNeedsAction
                  ? 'bg-amber-500/[0.10] ring-1 ring-inset ring-amber-500/35 dark:bg-amber-400/[0.09] dark:ring-amber-300/30'
                  : driverInvalid
                    ? 'bg-rose-500/[0.08] ring-1 ring-inset ring-rose-500/28 dark:bg-rose-400/[0.08] dark:ring-rose-400/28'
                    : 'glass-well'
            }`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {!st ? (
                <HBadge tone={statusFailed ? 'amber' : 'zinc'}>
                  {tr(statusFailed ? '驱动检测失败，请点击「刷新」重试' : '读取中')}
                </HBadge>
              ) : !st.steamvrValid ? (
                <div className="flex items-center gap-1.5 text-sm font-bold text-rose-700 dark:text-rose-300">
                  <ExclamationTriangleIcon className="size-4 shrink-0" />
                  <span>{tr('请点「浏览」选择 SteamVR 安装目录')}</span>
                </div>
              ) : driverUpToDate ? (
                <>
                  <div className="flex items-center gap-1.5 font-mono text-sm font-bold text-emerald-800 dark:text-emerald-200">
                    <CheckCircleIcon className="size-4.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>{tr('已安装')} {formatVersionTag(st.installedVersion || st.version)}</span>
                  </div>
                  <span className="inline-flex items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300">
                    {tr('已就绪')}
                  </span>
                </>
              ) : st.installed && (!st.hasStockBackup || st.driverRepairRequired) ? (
                <span className="text-xs font-semibold text-amber-900 dark:text-amber-100">{tr(driver.hint)}</span>
              ) : outdated ? (
                <>
                  <div className="flex items-center gap-1.5 font-mono text-sm font-bold text-amber-900 dark:text-amber-100">
                    <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                    <span>
                      {tr((st.installedVersion ?? '').trim()
                        ? `${formatVersionTag(st.installedVersion)} → v${cleanVersion}`
                        : `待升级 → v${cleanVersion}`)}
                    </span>
                  </div>
                  <span className="inline-flex items-center rounded-full bg-amber-500/18 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-400/18 dark:text-amber-200">
                    {tr('需要更新')}
                  </span>
                </>
              ) : st.replaced || st.driverRepairRequired || st.hasStockBackup ? (
                <>
                  <div className="flex items-center gap-1.5 text-sm font-bold text-amber-900 dark:text-amber-100">
                    <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                    <span>{tr(st.replaced ? '驱动已被覆盖' : '定位驱动缺失')}</span>
                  </div>
                  <span className="inline-flex items-center rounded-full bg-amber-500/18 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-400/18 dark:text-amber-200">
                    {tr('需要修复')}
                  </span>
                </>
              ) : (
                <>
                  <div className="flex items-center gap-1.5 text-sm font-bold text-amber-900 dark:text-amber-100">
                    <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                    <span>{tr('SteamVR 原厂驱动')}</span>
                  </div>
                  <span className="inline-flex items-center rounded-full bg-amber-500/18 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-400/18 dark:text-amber-200">
                    {tr('待安装')}
                  </span>
                </>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <HButton
                variant="primary"
                size="xs"
                disabled={
                  installerBusy || pathEdited ||
                  (showRunningBanner && hasRunning) ||
                  !st?.steamvrValid ||
                  !st?.packageHasDriver ||
                  (st.installed && !st.hasStockBackup)
                }
                onClick={() => {
                  if (hasRunning) {
                    setDriverActionPrompted(true);
                    toast('请先保存游戏进度，退出 Steam 和 SteamVR 后再安装驱动');
                    return;
                  }
                  void runInstallerMutation('installer.install');
                }}
              >
                <BoltIcon className="size-3.5" />
                {tr(driver.action)}
              </HButton>

              <HButton
                variant="danger"
                size="xs"
                disabled={
                  installerBusy || pathEdited ||
                  (showRunningBanner && hasRunning) ||
                  !st?.steamvrValid ||
                  (!st?.installed && !st?.hasStockBackup)
                }
                onClick={(e) => {
                  if (hasRunning) {
                    setDriverActionPrompted(true);
                    toast('请先保存游戏进度，退出 Steam 和 SteamVR 后再恢复原厂驱动');
                    return;
                  }
                  setUninstallTriggerEl(e.currentTarget);
                  setConfirmUninstallOpen(true);
                }}
              >
                {tr('恢复原厂驱动')}
              </HButton>
            </div>
          </div>

          {/* FLIP Reflow Region: SteamVR Path + Running Warning + Conditional Logs */}
          <div ref={driverFlipRef} className="-m-1 flex flex-col gap-2.5 overflow-clip p-1">
            {showRunningBanner && st && (
              <div
                ref={runningBannerRef}
                className="shrink-0 space-y-1.5 rounded-xl bg-amber-500/[0.08] p-3 ring-1 ring-inset ring-amber-500/22 dark:bg-amber-400/[0.07] dark:ring-amber-300/20"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-200/90">
                    <ExclamationTriangleIcon className="size-3.5 text-amber-600 dark:text-amber-300/85" />
                    {tr('更改驱动前请退出 Steam 和 SteamVR。强制关闭会让当前 VR 游戏退出，请先保存进度。')}
                  </span>
                  <HButton
                    variant="amber"
                    size="xs"
                    disabled={closingRuntimes}
                    onClick={async () => {
                      setClosingRuntimes(true);
                      try {
                        const approval = await updateConfirmation.ask('close');
                        if (!approval?.approvedRuntimes.length) return;
                        await callBridge('runtimes.close', { approvedRuntimes: approval.approvedRuntimes });
                        toast('已发送关闭请求，正在检查 Steam 和 SteamVR 是否已退出');
                      } catch (e) {
                        toast(String(e), true);
                      } finally {
                        setClosingRuntimes(false);
                        await refreshInstallerStatus();
                      }
                    }}
                  >
                    {tr(closingRuntimes ? '正在关闭...' : '关闭 Steam 和 SteamVR')}
                  </HButton>
                </div>
                <div className="font-mono text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                  {stRunningRuntimes.join(' · ')}
                </div>
              </div>
            )}

            {/* SteamVR Directory Path */}
            <div data-flip-id="driver-path" className="flex shrink-0 items-center gap-2">
              <span className="shrink-0 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                {tr('SteamVR 目录')}
              </span>
              <HInput
                mono
                value={steamvrDraft}
                onChange={setSteamvrDraft}
                placeholder={tr('自动检测 SteamVR 路径')}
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
                    const saved = await callBridge<InstallerStatus>('installer.set_steamvr', { steamvr: nextPath });
                    setSteamvrDraft(saved.steamvrRoot);
                    await refreshInstallerStatus();
                    toast('SteamVR 目录已更新');
                  } catch (e) {
                    toast(String(e), true);
                  }
                }}
              >
                {tr('应用')}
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
                      setSteamvrDraft(res.steamvrRoot);
                      await refreshInstallerStatus();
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

            {pathEdited && (
              <p className="text-xs text-amber-800 dark:text-amber-300">
                {tr('路径尚未应用。请点「应用」，或点「浏览」重新选择 SteamVR 文件夹。')}
              </p>
            )}
            {installerLogs.length > 0 && (
              <div
                data-flip-id="driver-logs"
                className="glass-well max-h-24 overflow-y-auto rounded-2xl p-2.5 font-mono text-xs leading-relaxed text-zinc-700 dark:text-zinc-200"
              >
                {installerLogs.map((l, idx) => (
                  <div key={idx}>{l}</div>
                ))}
              </div>
            )}
          </div>
        </HCard>
        </div>

        {/* Card 2: Software Version & Online OTA Updates */}
        <HCard className="shrink-0 space-y-3 p-4">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
            <div className="flex items-center gap-2.5">
              <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
                <ArrowDownTrayIcon className="size-4" />
              </div>
              <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                {tr('XJBHouse 软件更新')}
              </span>
            </div>

            {effectiveOtaInfo?.hasUpdate ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/18 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-inset ring-amber-500/30 dark:bg-amber-400/16 dark:text-amber-200 dark:ring-amber-300/30">
                <ExclamationTriangleIcon className="size-3.5 text-amber-600 dark:text-amber-300" />
                {tr('发现新版本')}
              </span>
            ) : effectiveOtaInfo && !effectiveOtaInfo.error ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-500/28 dark:bg-emerald-400/15 dark:text-emerald-300 dark:ring-emerald-400/30">
                <CheckCircleIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                {tr('已是最新版本')}
              </span>
            ) : (
              <HBadge tone="zinc">{tr(otaChecking ? '检查中' : effectiveOtaInfo?.error ? '检查失败' : '未检查')}</HBadge>
            )}
          </div>

          {/* Inline Version + Update Actions Bar */}
          <div
            className={`flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 transition-colors ${
              appHasUpdate
                ? 'bg-amber-500/[0.10] ring-1 ring-inset ring-amber-500/35 dark:bg-amber-400/[0.09] dark:ring-amber-300/30'
                : appUpToDate
                  ? 'bg-emerald-500/[0.08] ring-1 ring-inset ring-emerald-500/32 dark:bg-emerald-400/[0.09] dark:ring-emerald-400/32'
                  : 'glass-well'
            }`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {appHasUpdate && effectiveOtaInfo ? (
                <>
                  <div className="flex items-center gap-1.5 font-mono text-sm font-bold text-amber-900 dark:text-amber-100">
                    <ExclamationTriangleIcon className="size-4.5 shrink-0 text-amber-600 dark:text-amber-300" />
                    <span>
                      v{cleanVersion} → {formatVersionTag(effectiveOtaInfo.latestVersion)}
                    </span>
                  </div>
                  {hasRunning && (st?.installed || st?.replaced) && (
                    <span className="text-xs font-semibold text-amber-900 dark:text-amber-100">
                      {tr('更新驱动会强制关闭 Steam 和 SteamVR，当前 VR 游戏将退出。请先保存进度。')}
                    </span>
                  )}
                  {effectiveOtaInfo.assetSize > 0 && (
                    <span className="font-mono text-[11px] tabular-nums text-amber-800/80 dark:text-amber-200/75">
                      {formatBytesMB(effectiveOtaInfo.assetSize)}
                    </span>
                  )}
                </>
              ) : (
                <div
                  className={`flex items-center gap-1.5 font-mono text-sm font-bold ${
                    appUpToDate
                      ? 'text-emerald-800 dark:text-emerald-200'
                      : 'text-zinc-900 dark:text-white'
                  }`}
                >
                  {appUpToDate && (
                    <CheckCircleIcon className="size-4.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>XJBHouse v{cleanVersion}</span>
                </div>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <HButton
                size="xs"
                variant={effectiveOtaInfo?.hasUpdate ? 'secondary' : 'primary'}
                disabled={otaChecking || otaApplying}
                onClick={() => void handleCheckUpdate()}
              >
                <ArrowPathIcon
                  className={`size-3.5 ${
                    effectiveOtaInfo?.hasUpdate ? 'text-zinc-500 dark:text-zinc-300' : ''
                  } ${otaChecking ? 'animate-spin' : ''}`}
                />
                {tr(otaChecking ? '检查中...' : '检查更新')}
              </HButton>

              {effectiveOtaInfo?.hasUpdate && effectiveOtaInfo.downloadUrl && (
                <HButton
                  size="xs"
                  variant="primary"
                  disabled={otaApplying || otaChecking || awaitingConfirmation || installerBusy || deviceTypeBusy || closingRuntimes}
                  onClick={() => void handleApplyUpdate()}
                >
                  <ArrowDownTrayIcon className="size-3.5" />
                  {tr(otaApplying ? '正在更新...' : '更新并重启')}
                </HButton>
              )}

              {effectiveOtaInfo?.releasePageUrl && (
                <HButton
                  size="xs"
                  variant="secondary"
                  onClick={() => void handleOpenUrl(effectiveOtaInfo.releasePageUrl)}
                >
                  <ArrowTopRightOnSquareIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                  {tr('版本说明')}
                </HButton>
              )}
            </div>
          </div>

          {/* Inline OTA Channel Selector */}
          <div className="flex shrink-0 items-center gap-2">
            <span className="shrink-0 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
              {tr('下载方式')}
            </span>
            <HSelect<OtaChannelMode>
              value={otaChannel}
              disabled={otaChecking || otaApplying}
              options={[
                { value: 'auto', label: '自动选择' },
                { value: 'mirror', label: '国内镜像加速' },
                { value: 'direct', label: 'GitHub 直连' },
              ]}
              onChange={handleChannelChange}
              className="min-w-0 flex-1"
            />
          </div>

          <HCollapse open={otaChannel === 'mirror'}>
            <div className="p-0.5 -m-0.5">
              <HInput
                mono
                value={customMirror}
                onChange={handleMirrorChange}
                placeholder={tr('自定义镜像地址（可选），以 https:// 开头')}
                className="w-full"
              />
            </div>
          </HCollapse>

          <HCollapse open={Boolean(otaProgress)} unmountOnExit>
            {otaProgress && (
              <div className="glass-well shrink-0 space-y-2 rounded-2xl p-3">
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
                    {tr(otaProgress.message || '正在处理更新...')}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-zinc-500 dark:text-zinc-400">
                    {tr(otaProgress.downloadedBytes > 0
                      ? otaProgress.totalBytes > 0
                        ? `${formatBytesMB(otaProgress.downloadedBytes)} / ${formatBytesMB(otaProgress.totalBytes)}`
                        : formatBytesMB(otaProgress.downloadedBytes)
                      : `${otaPct}%`)}
                  </span>
                </div>
                <div className="relative h-2 w-full overflow-hidden rounded-[3px] bg-zinc-900/12 dark:bg-white/10">
                  <div
                    className="xjb-slider-fill h-full w-full origin-left transition-transform duration-180 ease-in-out motion-reduce:transition-none"
                    style={{ transform: `scaleX(${otaPct / 100})` }}
                  />
                  <div className="pixel-segment-overlay absolute inset-0" />
                </div>
              </div>
            )}
          </HCollapse>

          <HCollapse open={Boolean(effectiveOtaInfo?.error)} unmountOnExit>
            <div className="shrink-0 rounded-xl bg-rose-500/[0.08] px-3.5 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.08] dark:text-rose-300 dark:ring-rose-400/22">
              {tr('检查更新失败，')}{tr(effectiveOtaInfo?.error)}
            </div>
          </HCollapse>
        </HCard>

        {/* Card 3: Release Changelog */}
        <HCard className="flex h-64 shrink-0 flex-col gap-2 overflow-hidden p-4 lg:min-h-[240px] lg:flex-1">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2 dark:border-white/10">
            <div className="flex items-center gap-2.5">
              <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
                <DocumentTextIcon className="size-4" />
              </div>
              <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                {tr('更新日志')}
              </span>
              {changelogSource ? (
                <span
                  title={msg('来源：{0}', changelogSource)}
                  className="inline-flex items-center rounded-full bg-sky-500/14 px-2 py-0.5 text-[11px] font-semibold text-sky-700 ring-1 ring-inset ring-sky-500/25 dark:bg-sky-400/14 dark:text-sky-300 dark:ring-sky-400/25"
                >
                  {tr('来自网络')}
                </span>
              ) : (
                <HBadge tone="zinc">{tr(changelogLoading ? '同步中...' : '软件自带')}</HBadge>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <HButton
                size="xs"
                variant="secondary"
                disabled={changelogLoading}
                onClick={() => void loadChangelog(true)}
              >
                <ArrowPathIcon
                  className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                    changelogLoading ? 'animate-spin' : ''
                  }`}
                />
                {tr(changelogLoading ? '同步中' : '刷新')}
              </HButton>
            </div>
          </div>

          {/* Version Pill Switcher */}
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto pb-0.5">
            {changelogEntries.map((entry) => {
              const isSelected = activeChangelog?.normalizedTag === entry.normalizedTag;
              const pillClass = isSelected
                ? entry.isNewUpdate
                  ? 'bg-amber-500/18 text-amber-900 ring-1 ring-inset ring-amber-500/38 dark:bg-amber-400/18 dark:text-amber-100 dark:ring-amber-300/38'
                  : entry.isCurrent
                    ? 'bg-emerald-500/15 text-emerald-800 ring-1 ring-inset ring-emerald-500/35 dark:bg-emerald-400/16 dark:text-emerald-200 dark:ring-emerald-400/35'
                    : 'bg-zinc-900/10 text-zinc-950 ring-1 ring-inset ring-zinc-900/20 dark:bg-white/14 dark:text-white dark:ring-white/24'
                : 'bg-zinc-900/[0.035] text-zinc-600 ring-1 ring-inset ring-zinc-900/[0.06] hover:bg-zinc-900/[0.07] hover:text-zinc-900 dark:bg-white/[0.04] dark:text-zinc-400 dark:ring-white/[0.07] dark:hover:bg-white/[0.08] dark:hover:text-zinc-100';

              return (
                <button
                  key={entry.normalizedTag}
                  type="button"
                  onClick={() => setSelectedChangelogTag(entry.normalizedTag)}
                  className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1 font-mono text-xs font-semibold transition-colors ${pillClass}`}
                >
                  <span>{tr(entry.normalizedTag)}</span>
                  {entry.isNewUpdate && (
                    <span className="rounded bg-amber-500/22 px-1 py-px font-sans text-[10px] font-bold text-amber-800 dark:bg-amber-400/22 dark:text-amber-200">
                      {tr('新版')}
                    </span>
                  )}
                  {!entry.isNewUpdate && entry.isCurrent && (
                    <span className="rounded bg-emerald-500/20 px-1 py-px font-sans text-[10px] font-bold text-emerald-700 dark:bg-emerald-400/20 dark:text-emerald-200">
                      {tr('当前')}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Selected Version Content Body */}
          {activeChangelog && (
            <div className="glass-well flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.07] px-3 py-1.5 dark:border-white/8">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs font-bold text-zinc-900 dark:text-white">
                    {tr(activeChangelog.releaseName)}
                  </span>
                  {activeChangelog.isNewUpdate ? (
                    <span className="shrink-0 rounded-full bg-amber-500/18 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-400/18 dark:text-amber-200">
                      {tr('发现新版')}
                    </span>
                  ) : activeChangelog.isCurrent ? (
                    <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-400/16 dark:text-emerald-300">
                      {tr('当前版本')}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-2.5">
                  {activeChangelogDate && (
                    <span className="font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                      {tr(activeChangelogDate)}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleOpenUrl(activeChangelog.releasePageUrl)}
                    className="inline-flex cursor-pointer items-center gap-1 font-mono text-[11px] font-medium text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                  >
                    <span>GitHub</span>
                    <ArrowTopRightOnSquareIcon className="size-3" />
                  </button>
                </div>
              </div>

              <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-3 py-2">
                {activeChangelogBlocks.length > 0 ? (
                  activeChangelogBlocks.map((block, idx) => {
                    if (block.kind === 'heading') {
                      return (
                        <div
                          key={idx}
                          className={`text-[11px] font-semibold tracking-wide text-zinc-500 dark:text-zinc-400 ${
                            idx > 0 ? 'pt-1' : ''
                          }`}
                        >
                          {block.text}
                        </div>
                      );
                    }

                    const runs = parseInlineRuns(block.text);
                    const renderedRuns = runs.map((run, rIdx) => {
                      if (run.kind === 'bold') {
                        return (
                          <strong
                            key={rIdx}
                            className="font-semibold text-zinc-900 dark:text-zinc-100"
                          >
                            {run.text}
                          </strong>
                        );
                      }
                      if (run.kind === 'code') {
                        return (
                          <code
                            key={rIdx}
                            className="mx-0.5 rounded bg-zinc-900/[0.06] px-1 py-px font-mono text-[11px] text-zinc-800 dark:bg-white/[0.09] dark:text-zinc-200"
                          >
                            {run.text}
                          </code>
                        );
                      }
                      return <React.Fragment key={rIdx}>{run.text}</React.Fragment>;
                    });

                    if (block.kind === 'bullet') {
                      const dotClass = activeChangelog.isNewUpdate
                        ? 'bg-amber-500 dark:bg-amber-400'
                        : activeChangelog.isCurrent
                          ? 'bg-emerald-500 dark:bg-emerald-400'
                          : 'bg-sky-500/80 dark:bg-sky-400/80';
                      return (
                        <div
                          key={idx}
                          className="flex items-start gap-2 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300"
                        >
                          <span className={`mt-[7px] size-1.5 shrink-0 rounded-full ${dotClass}`} />
                          <span className="min-w-0 flex-1">{renderedRuns}</span>
                        </div>
                      );
                    }

                    return (
                      <p
                        key={idx}
                        className="text-xs leading-relaxed text-zinc-600 dark:text-zinc-300"
                      >
                        {renderedRuns}
                      </p>
                    );
                  })
                ) : (
                  <p className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
                    {tr('此版本暂无详细说明。可在「关于」中点「版本与下载」查看 GitHub 发布记录。')}
                  </p>
                )}
              </div>
            </div>
          )}
        </HCard>

      </div>

      {/* RIGHT COLUMN: About XJBHouse, XJBstudio, GitHub, Open-Source Credits & Multi-Language Switcher */}
      <HCard className="flex flex-col justify-between gap-4 p-5 lg:min-h-0 lg:overflow-y-auto">
        <div lang={aboutLanguage} className="space-y-4">
          {/* Card Header */}
          <div className="flex items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
            <div className="flex items-center gap-2.5">
              <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
                <InformationCircleIcon className="size-4" />
              </div>
              <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                {aboutCopy.cardTitle}
              </span>
            </div>
          </div>

          {/* Hero Brand Block: Large Logo + Version + XJBstudio Organization + GitHub Actions */}
          <div className="glass-well relative overflow-hidden rounded-2xl p-5">
            <div className="flex flex-wrap items-center gap-4 sm:flex-nowrap">
              <PixelBrandMark className="size-20 shrink-0 drop-shadow-md" />

              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-2xl font-bold tracking-tight text-zinc-950 dark:text-white">
                    XJBHouse
                  </h2>
                  <span className="inline-flex items-center rounded-lg bg-emerald-500/14 px-2.5 py-0.5 font-mono text-xs font-bold text-emerald-800 ring-1 ring-inset ring-emerald-500/30 dark:bg-emerald-400/15 dark:text-emerald-300 dark:ring-emerald-400/30">
                    v{cleanVersion}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <HButton
                    variant="primary"
                    size="xs"
                    onClick={() => void handleOpenUrl(GITHUB_REPO_URL)}
                  >
                    <GithubMarkIcon className="size-3.5" />
                    {aboutCopy.repoBtn}
                    <ArrowTopRightOnSquareIcon className="size-3 opacity-75" />
                  </HButton>

                  <HButton
                    variant="secondary"
                    size="xs"
                    onClick={() => void handleOpenUrl(GITHUB_RELEASES_URL)}
                  >
                    {aboutCopy.releasesBtn}
                    <ArrowTopRightOnSquareIcon className="size-3 text-zinc-500 dark:text-zinc-400" />
                  </HButton>

                  <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                    github.com/Claranceyy/XJBHouse
                  </span>
                </div>
              </div>
            </div>

            <p className="mt-4 border-t border-zinc-900/[0.07] pt-3.5 text-xs leading-relaxed text-zinc-600 dark:border-white/8 dark:text-zinc-300">
              {aboutCopy.intro}
            </p>
          </div>

          {/* Open-Source Authors & Upstream Credits */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-100">
              <HeartIcon className="size-3.5 text-rose-500 dark:text-rose-400" />
              <span>{aboutCopy.creditsTitle}</span>
            </div>

            <div className="space-y-2">
              {aboutCopy.credits.map((item) => (
                <div
                  key={item.title}
                  className="glass-well rounded-xl px-3.5 py-2.5 transition-colors hover:bg-zinc-900/[0.045] dark:hover:bg-white/[0.055]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-zinc-900 dark:text-white">
                        {item.title}
                      </span>
                      <span className="rounded-md bg-zinc-900/[0.05] px-1.5 py-0.5 font-mono text-[11px] font-medium text-zinc-600 dark:bg-white/[0.07] dark:text-zinc-300">
                        {item.author}
                      </span>
                    </div>

                    {item.url && (
                      <button
                        type="button"
                        onClick={() => void handleOpenUrl(item.url!)}
                        className="inline-flex cursor-pointer items-center gap-1 font-mono text-[11px] font-medium text-zinc-500 transition-colors hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                      >
                        <span>GitHub</span>
                        <ArrowTopRightOnSquareIcon className="size-3" />
                      </button>
                    )}
                  </div>

                  <p className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    {item.desc}
                  </p>
                </div>
              ))}
            </div>

            <p className="px-0.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {aboutCopy.ecosystemNote}
            </p>
          </div>
        </div>

        {/* Bottom Multi-Language Switcher (中 / 英 / 日 / 韩) */}
        <div lang={aboutLanguage} className="space-y-2 border-t border-zinc-900/[0.08] pt-3.5 dark:border-white/10">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700 dark:text-zinc-200">
              <GlobeAltIcon className="size-4 text-zinc-500 dark:text-zinc-400" />
              <span>{tr('界面语言')}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <LanguagePicker />
            <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
              © 2026 XJBstudio
            </span>
          </div>
        </div>
      </HCard>

      {updateConfirmation.dialog}
      <HConfirmDialog
        open={confirmUninstallOpen}
        triggerEl={uninstallTriggerEl}
        title={tr('恢复 SteamVR 原厂驱动')}
        description="将卸载 XJB 定位驱动，并从备份恢复 SteamVR 原厂驱动。重启 SteamVR 后生效。此操作不会更改设备固件。"
        confirmLabel="卸载并恢复"
        danger
        onClose={() => setConfirmUninstallOpen(false)}
        onConfirm={() => void runInstallerMutation('installer.uninstall')}
      />
    </div>
  );
}
