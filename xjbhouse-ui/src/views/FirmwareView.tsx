import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ArrowUturnLeftIcon,
  BoltIcon,
  BookOpenIcon,
  CheckCircleIcon,
  CpuChipIcon,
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
  formatBridgeError,
  onEvent,
  openExternalUrl,
} from '../backend';
import {
  HBadge,
  HButton,
  HCard,
  HConfirmDialog,
  HInput,
  HSegmented,
  HSelect,
  HSwitch,
  PixelBrandMark,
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
  type FirmwareScanAll,
  type InstallerStatus,
  type JobStatus,
  type OtaChannelMode,
  type OtaCheckResult,
  type OtaProgressEvent,
} from '../types';

import { DeviceTypePanel } from '../components/DeviceTypePanel';
import type { FirmwareRoute } from '../firmwareRoute';
import type { GuideStepId } from '../components/SetupGuideModal';
export type UiLocale = 'zh' | 'en' | 'ja' | 'ko';

const OTA_CHANNEL_STORAGE_KEY = 'xjb-ota-channel';
const OTA_MIRROR_STORAGE_KEY = 'xjb-ota-mirror';
const UI_LOCALE_STORAGE_KEY = 'xjb-locale';
const GITHUB_REPO_URL = 'https://github.com/Claranceyy/XJBHouse';
const GITHUB_RELEASES_URL = 'https://github.com/Claranceyy/XJBHouse/releases';

const LOCALE_ITEMS: Array<{ id: UiLocale; label: string }> = [
  { id: 'zh', label: '中 · 简体' },
  { id: 'en', label: 'EN · English' },
  { id: 'ja', label: '日 · 日本語' },
  { id: 'ko', label: '韩 · 한국어' },
];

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
  langLabel: string;
  langHint?: string;
}

const ABOUT_COPY_BY_LOCALE: Record<UiLocale, AboutCopy> = {
  zh: {
    cardTitle: '关于',
    repoBtn: 'GitHub 开源仓库',
    releasesBtn: '版本发行日志',
    intro:
      'XJBHouse 由 XJBstudio 面向 VR 全身追踪与混搭玩家打造，集成了原生低延迟 Lighthouse 光学定位驱动、Doorman 多槽跳频无线管理与内置头显空间自动对齐。软件遵循 MIT 协议完全免费开源，站在众多杰出开源前辈的肩膀之上诞生。',
    creditsTitle: '鸣谢开源作者与上游项目',
    credits: [
      {
        title: 'OpenHouse & Doorman Firmware',
        author: 'YusufOzmen01',
        url: 'https://github.com/YusufOzmen01/openhouse',
        desc: '原生开源 Lighthouse 光学解算驱动与高密度低延迟 nRF52 Doorman 无线协议栈核心作者，奠定了本项目的光学定位与射频通信基石。',
      },
      {
        title: 'OpenVR-SpaceCalibrator',
        author: 'pushrax · hyblocker 及社区贡献者',
        url: 'https://github.com/hyblocker/OpenVR-SpaceCalibrator',
        desc: '跨追踪系混搭空间对齐与连续头追校准的先驱开源方案，深刻启发了内置低开销空间校准引擎的设计。',
      },
      {
        title: 'Lighthouse BLE',
        author: 'ShayBox · btleplug',
        url: 'https://github.com/ShayBox/Lighthouse',
        desc: '提供跨平台 Lighthouse 2.0 光学基站低功耗蓝牙发现与信道写入底层支持。',
      },
    ],
    ecosystemNote:
      '同时致敬 Valve OpenVR SDK、Ceres Solver、Eigen、hidapi 与 Tauri 开源生态的所有维护者。',
    langLabel: '界面语言',
  },
  en: {
    cardTitle: 'About',
    repoBtn: 'GitHub Repository',
    releasesBtn: 'Release Notes',
    intro:
      'Built by XJBstudio for VR full-body tracking and mixed-VR enthusiasts, XJBHouse unifies a low-latency native Lighthouse driver, Doorman multi-slot RF management, and built-in continuous space calibration. Free and open-source under the MIT License.',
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
    langLabel: 'Language',
    langHint: 'Full-app English localization is being rolled out incrementally.',
  },
  ja: {
    cardTitle: '概要',
    repoBtn: 'GitHub リポジトリ',
    releasesBtn: 'リリースノート',
    intro:
      'XJBHouse は XJBstudio が VR フルトラッキングおよび異種 HMD 混在環境向けに開発したデスクトップ統合ツールです。低遅延 Lighthouse ドライバ、Doorman 多スロット無線管理、内蔵スペースキャリブレーションを一つに統合し、MIT ライセンスのもと無償公開しています。',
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
    langLabel: '表示言語',
    langHint: '他タブの日本語翻訳も順次対応予定です。',
  },
  ko: {
    cardTitle: '정보',
    repoBtn: 'GitHub 저장소',
    releasesBtn: '릴리스 노트',
    intro:
      'XJBHouse는 XJBstudio가 VR 풀바디 트래킹 및 하이브리드 HMD 사용자를 위해 제작한 통합 데스크톱 도구입니다. 저지연 네이티브 Lighthouse 드라이버, Doorman 다중 슬롯 무선 관리, 내장 연속 공간 캘리브레이션을 하나로 결합했으며 MIT 라이선스로 무료 공개됩니다.',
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
    langLabel: '인터페이스 언어',
    langHint: '나머지 패널의 한국어 번역도 순차적으로 업데이트될 예정입니다.',
  },
};

function loadStoredLocale(): UiLocale {
  try {
    const raw = window.localStorage.getItem(UI_LOCALE_STORAGE_KEY);
    if (raw === 'zh' || raw === 'en' || raw === 'ja' || raw === 'ko') return raw;
  } catch {
    // ignore storage errors
  }
  return 'zh';
}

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

const MAX_RESTORE_POLL_ERRORS = 15;
const MAX_RESTORE_POLL_IDLE = 12;

export function FirmwareView({
  installerStatus,
  refreshInstallerStatus,
  pushLocalLog,
  pushLocalLogsBatch,
  toast,
  otaInfo,
  onOtaInfoChange,
  appVersion,
  onOpenGuide,
  onFlashBusyChange,
  onDeviceTypeBusyChange,
  route,
  onRouteHandled,
}: {
  installerStatus: InstallerStatus | null;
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

  // Tracker stock firmware restore state (USB wired only)
  const [fwScan, setFwScan] = useState<FirmwareScanAll | null>(null);
  const [scanningRestore, setScanningRestore] = useState(false);
  const [wiredSel, setWiredSel] = useState<Record<string, boolean>>({});
  const [restoreJob, setRestoreJob] = useState<JobStatus | null>(null);
  const [closingForRestore, setClosingForRestore] = useState(false);
  const [restoreActionPrompted, setRestoreActionPrompted] = useState(false);
  const [confirmRestoreOpen, setConfirmRestoreOpen] = useState(false);
  const [restoreTriggerEl, setRestoreTriggerEl] = useState<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const restoreInFlightRef = useRef(false);
  const pushLocalLogRef = useRef(pushLocalLog);
  pushLocalLogRef.current = pushLocalLog;
  const pushLocalLogsBatchRef = useRef(pushLocalLogsBatch);
  pushLocalLogsBatchRef.current = pushLocalLogsBatch;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const onFlashBusyChangeRef = useRef(onFlashBusyChange);
  onFlashBusyChangeRef.current = onFlashBusyChange;

  const appendLocalLogs = useCallback((level: 'info' | 'warn' | 'error', lines: string[]) => {
    const entries: Array<{ level: string; text: string }> = [];
    for (const raw of lines ?? []) {
      const line = (raw ?? '').trim();
      if (line) entries.push({ level, text: line });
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

  const [locale, setLocale] = useState<UiLocale>(() => loadStoredLocale());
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
  const autoCheckedOtaRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      restoreInFlightRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      otaUnlistenRef.current?.();
      otaUnlistenRef.current = null;
    };
  }, []);

  useEffect(() => {
    const active = Boolean(restoreJob?.running) || closingForRestore;
    if (!active && restoreInFlightRef.current) return;
    onFlashBusyChangeRef.current?.(active);
  }, [restoreJob?.running, closingForRestore]);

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

  useEffect(() => {
    if (installerStatus?.steamvrRoot) {
      setSteamvrDraft(installerStatus.steamvrRoot);
    }
  }, [installerStatus?.steamvrRoot]);

  const scanTrackersForRestore = useCallback(
    async (silent = false) => {
      if (scanningRestore || restoreJob?.running) return;
      setScanningRestore(true);
      try {
        await callBridge('dongles.set_active', { active: false }).catch(() => {});
        const curSteamvr = installerStatus?.steamvrRoot ?? steamvrDraft.trim();
        const res = await callBridge<FirmwareScanAll>('firmware.scan_all', {
          ...(curSteamvr ? { steamvr: curSteamvr } : {}),
          includeRadios: true,
        });
        if (!mountedRef.current) return;
        setFwScan(res);
      } catch (e) {
        if (!silent) {
          toast(`扫描追踪器失败: ${formatBridgeError(e)}`, true);
        }
      } finally {
        if (mountedRef.current) {
          setScanningRestore(false);
        }
      }
    },
    [scanningRestore, restoreJob?.running, installerStatus?.steamvrRoot, steamvrDraft, toast],
  );

  const initialRestoreScanRef = useRef(Boolean(route));
  useEffect(() => {
    if (initialRestoreScanRef.current) return;
    initialRestoreScanRef.current = true;
    void scanTrackersForRestore(true);
  }, [scanTrackersForRestore]);

  const scanTrackersForRestoreRef = useRef(scanTrackersForRestore);
  scanTrackersForRestoreRef.current = scanTrackersForRestore;

  // Poll job.status while tracker firmware restore is running
  useEffect(() => {
    if (!restoreJob?.running || closingForRestore) return;
    let cancelled = false;
    let timerId: number | null = null;
    let consecutiveErrors = 0;
    let consecutiveIdle = 0;

    const failRestorePolling = (errMsg: string) => {
      restoreInFlightRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      setRestoreJob({
        running: false,
        finished: true,
        ok: false,
        progress: 0,
        statusText: errMsg,
        error: errMsg,
        logs: [],
      });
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
            if (consecutiveErrors >= MAX_RESTORE_POLL_ERRORS) {
              failRestorePolling('无法获取恢复固件进度（返回数据无效），请检查连接后重试');
              return;
            }
            pollOnce();
            return;
          }
          consecutiveErrors = 0;
          setRestoreJob(next);
          if (!next.running && next.finished) {
            restoreInFlightRef.current = false;
            onFlashBusyChangeRef.current?.(false);
            appendLocalLogs(next.ok ? 'info' : 'error', next.logs ?? []);
            if (next.ok) {
              toastRef.current(next.statusText || '追踪器原厂固件已恢复');
              pushLocalLogRef.current('info', next.statusText || '追踪器原厂固件恢复完成');
            } else if (next.error) {
              toastRef.current(next.error, true);
              pushLocalLogRef.current('error', next.error);
            }
            void scanTrackersForRestoreRef.current(true);
            return;
          }
          if (!next.running && !next.finished) {
            consecutiveIdle += 1;
            if (consecutiveIdle >= MAX_RESTORE_POLL_IDLE) {
              failRestorePolling('恢复状态异常：后台任务未在运行且未返回完成结果，请检查连接后重试');
              return;
            }
          } else {
            consecutiveIdle = 0;
          }
        } catch (err) {
          if (cancelled || !mountedRef.current) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_RESTORE_POLL_ERRORS) {
            failRestorePolling(`轮询恢复固件状态连续失败：${formatBridgeError(err)}`);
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
  }, [restoreJob?.running, closingForRestore, appendLocalLogs]);

  const executeTrackerRestore = async () => {
    if (
      restoreInFlightRef.current ||
      !fwScan ||
      restoreJob?.running ||
      closingForRestore ||
      otaApplying
    ) {
      return;
    }
    const curSteamvr = (installerStatus?.steamvrRoot || steamvrDraft).trim();
    if (!curSteamvr) {
      toast('恢复原厂固件需要先指定有效的 SteamVR 安装目录', true);
      return;
    }

    const selected = (fwScan.wiredDevices ?? []).filter((w) => wiredSel[w.serial] ?? true);
    if (selected.length === 0) {
      toast('请至少选择一台有线追踪器', true);
      return;
    }

    restoreInFlightRef.current = true;
    onFlashBusyChangeRef.current?.(true);

    try {
      const liveSt = await callBridge<InstallerStatus>('installer.status').catch(() => null);
      if (!mountedRef.current) return;
      const liveRunning = liveSt?.runningRuntimes ?? installerStatus?.runningRuntimes ?? [];
      if (liveRunning.length > 0) {
        setClosingForRestore(true);
        setRestoreJob({
          running: true,
          finished: false,
          ok: false,
          progress: 0.05,
          statusText: '正在强制结束 Steam / SteamVR...',
          error: '',
          logs: [`[前置检查] 检测到运行中进程 (${liveRunning.join('、')})，正在强制结束...`],
        });
        await callBridge('runtimes.close');
        await new Promise((resolve) => window.setTimeout(resolve, 350));
        const afterSt = await callBridge<InstallerStatus>('installer.status').catch(() => null);
        await refreshInstallerStatus();
        if (!mountedRef.current) return;
        const remaining = afterSt?.runningRuntimes ?? [];
        if (remaining.length > 0) {
          const errMsg = `无法强制结束以下进程：${remaining.join('、')}，请手动关闭 Steam / SteamVR 后重试`;
          restoreInFlightRef.current = false;
          onFlashBusyChangeRef.current?.(false);
          setRestoreActionPrompted(true);
          setClosingForRestore(false);
          setRestoreJob({
            running: false,
            finished: true,
            ok: false,
            progress: 0,
            statusText: errMsg,
            error: errMsg,
            logs: [`[前置检查] ${errMsg}`],
          });
          toast(errMsg, true);
          pushLocalLog('error', errMsg);
          return;
        }
        pushLocalLog('info', '恢复原厂固件前已强制结束 Steam / SteamVR');
      }
      const snap = await callBridge<JobStatus>('firmware.flash_wired', {
        restore: true,
        serials: selected.map((w) => w.serial),
        steamvr: curSteamvr,
      });
      if (!mountedRef.current) return;
      if (!snap || typeof snap !== 'object') {
        throw new Error('恢复原厂固件启动失败：后台未返回有效状态');
      }
      setClosingForRestore(false);
      setRestoreJob(snap);
      if (!snap.running) {
        restoreInFlightRef.current = false;
        onFlashBusyChangeRef.current?.(false);
        if (snap.finished) {
          appendLocalLogs(snap.ok ? 'info' : 'error', snap.logs ?? []);
          if (snap.ok) {
            toast(snap.statusText || '追踪器原厂固件已恢复');
            pushLocalLog('info', snap.statusText || '追踪器原厂固件恢复完成');
          } else {
            const errMsg = snap.error || snap.statusText || '恢复原厂固件失败';
            toast(errMsg, true);
            pushLocalLog('error', errMsg);
          }
          void scanTrackersForRestoreRef.current(true);
        }
      }
    } catch (e) {
      restoreInFlightRef.current = false;
      onFlashBusyChangeRef.current?.(false);
      const msg = formatBridgeError(e);
      if (mountedRef.current) {
        setClosingForRestore(false);
        setRestoreJob({
          running: false,
          finished: true,
          ok: false,
          progress: 0,
          statusText: msg,
          error: msg,
          logs: [],
        });
      }
      toast(msg, true);
      pushLocalLog('error', msg);
    }
  };

  const handleLocaleChange = (next: UiLocale) => {
    setLocale(next);
    try {
      window.localStorage.setItem(UI_LOCALE_STORAGE_KEY, next);
      document.documentElement.lang =
        next === 'zh' ? 'zh-CN' : next === 'ja' ? 'ja' : next === 'ko' ? 'ko' : 'en';
    } catch {
      // ignore storage errors
    }
    const labelMap: Record<UiLocale, string> = {
      zh: '已切换为简体中文',
      en: 'Language set to English',
      ja: '表示言語を日本語に切り替えました',
      ko: '언어가 한국어로 변경되었습니다',
    };
    toast(labelMap[next]);
  };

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
  const stRunningRuntimes = st?.runningRuntimes ?? [];
  const hasRunning = stRunningRuntimes.length > 0;
  const runningRuntimesKey = stRunningRuntimes.join('|');
  const cleanVersion = (appVersion || st?.version || '1.3.5.02').split('-')[0].replace(/^v/i, '');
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
      setRestoreActionPrompted(false);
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
    if (!effectiveOtaInfo?.downloadUrl || otaApplying || otaChecking || restoreJob?.running) return;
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
      await downloadAndApplyUpdate(effectiveOtaInfo.downloadUrl, otaChannel, mirrorArg);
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
        toast(`自动更新失败: ${msg}`, true);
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

  const releaseDate = formatPublishedDate(effectiveOtaInfo?.publishedAt);
  const trimmedNotes = (effectiveOtaInfo?.notes ?? '').trim();
  const aboutCopy = ABOUT_COPY_BY_LOCALE[locale];

  const driverUpToDate = Boolean(
    st && st.steamvrValid && st.installed && !outdated && !st.replaced,
  );
  const driverNeedsAction = Boolean(
    st && st.steamvrValid && (!st.installed || outdated || st.replaced),
  );
  const driverInvalid = Boolean(st && !st.steamvrValid);

  const appUpToDate = Boolean(
    effectiveOtaInfo && !effectiveOtaInfo.error && !effectiveOtaInfo.hasUpdate,
  );
  const appHasUpdate = Boolean(effectiveOtaInfo?.hasUpdate);

  const wiredList = fwScan?.wiredDevices ?? [];
  const selectedWiredCount = wiredList.filter((w) => wiredSel[w.serial] ?? true).length;
  const restoreBusy = Boolean(restoreJob?.running) || closingForRestore || otaApplying;

  return (
    <div className="grid h-full grid-cols-12 gap-4 overflow-y-auto pr-0.5">
      {/* LEFT COLUMN: SteamVR Driver Status + Software Update + Tracker Stock Firmware Restore */}
      <div className="col-span-12 flex min-h-0 flex-col gap-3.5 lg:col-span-6">
        {showDeviceTypes && (
          <DeviceTypePanel
            steamvr={installerStatus?.steamvrRoot}
            onFlashBusyChange={onDeviceTypeBusyChange}
          />
        )}
        {/* Card 1: SteamVR Driver Status */}
        <HCard className="flex flex-col gap-3 p-4">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
            <div className="flex items-center gap-2.5">
              <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
                <ShieldCheckIcon className="size-4" />
              </div>
              <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                SteamVR 驱动状态
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <HButton size="xs" variant="secondary" onClick={() => setShowDeviceTypes((v) => !v)}>设备类型</HButton>
              {onOpenGuide && (
                <HButton variant="soft" size="xs" onClick={(e) => onOpenGuide(e.currentTarget)}>
                  <BookOpenIcon className="size-3.5" />
                  配置向导
                </HButton>
              )}
              <HButton
                variant="secondary"
                size="xs"
                onClick={() => void refreshInstallerStatus()}
              >
                <ArrowPathIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                刷新
              </HButton>
            </div>
          </div>

          {/* 2 Status Tiles: SteamVR Driver + Stock Backup */}
          <div className="grid shrink-0 grid-cols-2 gap-3">
            <div
              className={`rounded-2xl p-3 transition-colors ${
                driverUpToDate
                  ? 'bg-emerald-500/[0.08] ring-1 ring-inset ring-emerald-500/32 dark:bg-emerald-400/[0.09] dark:ring-emerald-400/32'
                  : driverNeedsAction
                    ? 'bg-amber-500/[0.10] ring-1 ring-inset ring-amber-500/35 dark:bg-amber-400/[0.09] dark:ring-amber-300/30'
                    : driverInvalid
                      ? 'bg-rose-500/[0.08] ring-1 ring-inset ring-rose-500/28 dark:bg-rose-400/[0.08] dark:ring-rose-400/28'
                      : 'glass-well'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  SteamVR 驱动
                </span>
                {driverUpToDate && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300">
                    <CheckCircleIcon className="size-3.5" />
                    最新版本
                  </span>
                )}
                {driverNeedsAction && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/18 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-400/18 dark:text-amber-200">
                    <ExclamationTriangleIcon className="size-3.5" />
                    {outdated ? '需要更新' : st?.replaced ? '需要修复' : '待注入'}
                  </span>
                )}
              </div>

              <div className="mt-1.5">
                {!st ? (
                  <HBadge tone="zinc">读取中</HBadge>
                ) : !st.steamvrValid ? (
                  <div className="flex items-center gap-1.5 text-sm font-bold text-rose-700 dark:text-rose-300">
                    <ExclamationTriangleIcon className="size-4 shrink-0" />
                    <span>目录无效，请重新指定</span>
                  </div>
                ) : driverUpToDate ? (
                  <div className="flex items-center gap-1.5 font-mono text-base font-bold text-emerald-800 dark:text-emerald-200">
                    <CheckCircleIcon className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <span>已注入 {formatVersionTag(st.installedVersion || st.version)}</span>
                  </div>
                ) : outdated ? (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 font-mono text-sm font-bold text-amber-900 dark:text-amber-100">
                      <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                      <span>
                        {(st.installedVersion ?? '').trim()
                          ? `${formatVersionTag(st.installedVersion)} → v${cleanVersion}`
                          : `待升级 → v${cleanVersion}`}
                      </span>
                    </div>
                    <div className="text-[11px] font-medium text-amber-800/85 dark:text-amber-200/80">
                      请点击下方「同步升级驱动」完成更新
                    </div>
                  </div>
                ) : st.replaced ? (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-sm font-bold text-amber-900 dark:text-amber-100">
                      <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                      <span>驱动已被 SteamVR 更新覆盖</span>
                    </div>
                    <div className="text-[11px] font-medium text-amber-800/85 dark:text-amber-200/80">
                      请点击下方「修复驱动」重新注入
                    </div>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-sm font-bold text-amber-900 dark:text-amber-100">
                      <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                      <span>当前为 SteamVR 原厂驱动</span>
                    </div>
                    <div className="text-[11px] font-medium text-amber-800/85 dark:text-amber-200/80">
                      请点击下方「注入驱动」启用 XJBHouse
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="glass-well flex flex-col justify-between rounded-2xl p-3">
              <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                原厂备份
              </div>
              <div className="mt-1.5">
                {st?.hasStockBackup ? (
                  <div className="flex items-center gap-1.5 text-sm font-bold text-zinc-900 dark:text-white">
                    <CheckCircleIcon className="size-4 shrink-0 text-sky-500 dark:text-sky-400" />
                    <span>已安全备份</span>
                  </div>
                ) : (
                  <HBadge tone="zinc">尚未生成备份</HBadge>
                )}
              </div>
            </div>
          </div>

          {/* SteamVR Directory Path */}
          <div className="shrink-0 space-y-1">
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
          <div ref={driverFlipRef} className="-m-1 flex flex-col gap-2.5 overflow-clip p-1">
            {showRunningBanner && st && (
              <div
                ref={runningBannerRef}
                className="shrink-0 space-y-1.5 rounded-xl bg-amber-500/[0.08] p-3 ring-1 ring-inset ring-amber-500/22 dark:bg-amber-400/[0.07] dark:ring-amber-300/20"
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
                  {stRunningRuntimes.join(' · ')}
                </div>
              </div>
            )}

            <div data-flip-id="driver-actions" className="grid shrink-0 grid-cols-2 gap-2.5">
              <HButton
                variant="primary"
                size="sm"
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
                size="sm"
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
                className="glass-well max-h-24 overflow-y-auto rounded-2xl p-2.5 font-mono text-xs leading-relaxed text-zinc-700 dark:text-zinc-200"
              >
                {installerLogs.map((l, idx) => (
                  <div key={idx}>{l}</div>
                ))}
              </div>
            )}
          </div>
        </HCard>

        {/* Card 2: Software Version & Online OTA Updates */}
        <HCard className="flex flex-col gap-3 p-4">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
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
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/18 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-inset ring-amber-500/30 dark:bg-amber-400/16 dark:text-amber-200 dark:ring-amber-300/30">
                <ExclamationTriangleIcon className="size-3.5 text-amber-600 dark:text-amber-300" />
                发现新版 {formatVersionTag(effectiveOtaInfo.latestVersion)}
              </span>
            ) : effectiveOtaInfo && !effectiveOtaInfo.error ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-500/28 dark:bg-emerald-400/15 dark:text-emerald-300 dark:ring-emerald-400/30">
                <CheckCircleIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                已是最新版本
              </span>
            ) : (
              <HBadge tone="zinc">{otaChecking ? '检查中' : '未检查'}</HBadge>
            )}
          </div>

          {/* Version Overview Strip */}
          <div className="grid shrink-0 grid-cols-2 gap-3">
            <div
              className={`rounded-2xl p-3 transition-colors ${
                appUpToDate
                  ? 'bg-emerald-500/[0.08] ring-1 ring-inset ring-emerald-500/32 dark:bg-emerald-400/[0.09] dark:ring-emerald-400/32'
                  : 'glass-well'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  当前安装版本
                </span>
                {appUpToDate && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300">
                    <CheckCircleIcon className="size-3.5" />
                    最新
                  </span>
                )}
              </div>
              <div
                className={`mt-1 flex items-center gap-1.5 font-mono text-base font-bold ${
                  appUpToDate
                    ? 'text-emerald-800 dark:text-emerald-200'
                    : 'text-zinc-900 dark:text-white'
                }`}
              >
                {appUpToDate && (
                  <CheckCircleIcon className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                )}
                <span>XJBHouse v{cleanVersion}</span>
              </div>
            </div>

            <div
              className={`rounded-2xl p-3 transition-colors ${
                appHasUpdate
                  ? 'bg-amber-500/[0.10] ring-1 ring-inset ring-amber-500/35 dark:bg-amber-400/[0.09] dark:ring-amber-300/30'
                  : 'glass-well'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                  远端最新版本
                </span>
                {appHasUpdate && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/18 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-400/18 dark:text-amber-200">
                    <ExclamationTriangleIcon className="size-3.5" />
                    有可用更新
                  </span>
                )}
              </div>
              <div
                className={`mt-1 flex items-center gap-1.5 font-mono text-base font-bold ${
                  appHasUpdate
                    ? 'text-amber-900 dark:text-amber-100'
                    : 'text-zinc-900 dark:text-white'
                }`}
              >
                {appHasUpdate ? (
                  <ExclamationTriangleIcon className="size-5 shrink-0 text-amber-600 dark:text-amber-300" />
                ) : appUpToDate ? (
                  <CheckCircleIcon className="size-4 shrink-0 text-emerald-500/85 dark:text-emerald-400/85" />
                ) : null}
                <span>
                  {effectiveOtaInfo && !effectiveOtaInfo.error && effectiveOtaInfo.latestVersion
                    ? formatVersionTag(effectiveOtaInfo.latestVersion)
                    : '--'}
                </span>
              </div>
            </div>
          </div>

          {appHasUpdate && effectiveOtaInfo && (
            <div className="flex shrink-0 items-center justify-between gap-2 rounded-xl bg-amber-500/[0.10] px-3.5 py-2 text-xs ring-1 ring-inset ring-amber-500/28 dark:bg-amber-400/[0.09] dark:ring-amber-300/25">
              <span className="inline-flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-100">
                <ExclamationTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-300" />
                检测到新版软件 {formatVersionTag(effectiveOtaInfo.latestVersion)}，点击下方即可自动下载更新
              </span>
            </div>
          )}

          {/* OTA Channel + Action Row */}
          <div className="grid shrink-0 grid-cols-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1">
              <div className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                更新下载通道
              </div>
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
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <HButton
                size="sm"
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
                  size="sm"
                  variant="primary"
                  disabled={otaApplying || otaChecking || restoreBusy}
                  onClick={() => void handleApplyUpdate()}
                >
                  <ArrowDownTrayIcon className="size-3.5" />
                  {otaApplying ? '正在更新...' : '一键更新并重启'}
                </HButton>
              )}

              {effectiveOtaInfo?.releasePageUrl && (
                <HButton
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleOpenUrl(effectiveOtaInfo.releasePageUrl)}
                >
                  <ArrowTopRightOnSquareIcon className="size-3.5 text-zinc-500 dark:text-zinc-300" />
                  Release
                </HButton>
              )}
            </div>
          </div>

          {otaChannel === 'mirror' && (
            <HInput
              mono
              value={customMirror}
              onChange={handleMirrorChange}
              placeholder="默认自动优选国内镜像，或填 https://..."
              className="w-full"
            />
          )}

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
                  className="xjb-slider-fill h-full w-full origin-left transition-transform duration-180 ease-in-out motion-reduce:transition-none"
                  style={{ transform: `scaleX(${otaPct / 100})` }}
                />
                <div className="pixel-segment-overlay absolute inset-0" />
              </div>
            </div>
          )}

          {effectiveOtaInfo?.error && (
            <div className="shrink-0 rounded-xl bg-rose-500/[0.08] px-3.5 py-2 text-xs text-rose-800 ring-1 ring-inset ring-rose-500/20 dark:bg-rose-400/[0.08] dark:text-rose-300 dark:ring-rose-400/22">
              检查更新异常：{effectiveOtaInfo.error}
            </div>
          )}

          {effectiveOtaInfo?.hasUpdate && (
            <div className="glass-well flex max-h-28 flex-col gap-1.5 rounded-2xl p-3">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.07] pb-1 dark:border-white/8">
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
                {trimmedNotes ||
                  '本次发行包含功能改进与问题修复，点击「一键更新并重启」即可自动升级。'}
              </div>
            </div>
          )}
        </HCard>

        {/* Card 3: Tracker Stock Firmware Restore (USB Wired Only) */}
        <HCard className="flex flex-1 flex-col justify-between gap-3 p-4">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-900/[0.08] pb-2.5 dark:border-white/10">
              <div className="flex items-center gap-2.5">
                <div className="flex size-8 items-center justify-center rounded-xl bg-zinc-900/[0.05] text-zinc-700 ring-1 ring-inset ring-zinc-900/8 dark:bg-white/[0.06] dark:text-zinc-200 dark:ring-white/10">
                  <CpuChipIcon className="size-4" />
                </div>
                <span className="text-sm font-semibold text-zinc-900 dark:text-white">
                  恢复固件
                </span>
                <HBadge tone="zinc">USB 有线</HBadge>
              </div>

              <HButton
                variant="secondary"
                size="xs"
                disabled={scanningRestore || restoreBusy}
                onClick={() => void scanTrackersForRestore(false)}
              >
                <ArrowPathIcon
                  className={`size-3.5 text-zinc-500 dark:text-zinc-300 ${
                    scanningRestore ? 'animate-spin' : ''
                  }`}
                />
                扫描
              </HButton>
            </div>

            {restoreActionPrompted && hasRunning && st && (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-amber-500/[0.09] px-3 py-2 text-xs ring-1 ring-inset ring-amber-500/24 dark:bg-amber-400/[0.08] dark:ring-amber-300/22">
                <span className="inline-flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-200">
                  <ExclamationTriangleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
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
                  {closingRuntimes ? '关闭中...' : '一键关闭 Steam / SteamVR'}
                </HButton>
              </div>
            )}

            {wiredList.length === 0 ? (
              <div className="glass-well rounded-xl px-3.5 py-4 text-center text-xs text-zinc-500 dark:text-zinc-400">
                未检测到 USB 有线连接的追踪器
              </div>
            ) : (
              <div className="max-h-32 space-y-1.5 overflow-y-auto pr-0.5">
                {wiredList.map((w) => {
                  const checked = wiredSel[w.serial] ?? true;
                  return (
                    <div
                      key={w.serial}
                      className="glass-well flex items-center justify-between gap-2 rounded-xl px-3 py-2"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-xs font-semibold text-zinc-900 dark:text-white">
                          {w.modelName} · {w.serial}
                        </span>
                        <HBadge tone={w.hasStockImage ? 'emerald' : 'amber'}>
                          {w.hasStockImage ? '原厂镜像就绪' : '需 SteamVR 目录'}
                        </HBadge>
                      </div>
                      <HSwitch
                        ariaLabel={`恢复 ${w.modelName} · ${w.serial} 原厂固件`}
                        checked={checked}
                        disabled={restoreBusy}
                        onChange={(v) => setWiredSel((prev) => ({ ...prev, [w.serial]: v }))}
                      />
                    </div>
                  );
                })}
              </div>
            )}

            {restoreJob && (restoreJob.running || restoreJob.finished) && (
              <div className="glass-well space-y-1.5 rounded-xl p-2.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span
                    className={`truncate font-medium ${
                      restoreJob.error
                        ? 'text-rose-700 dark:text-rose-300'
                        : restoreJob.finished && restoreJob.ok
                          ? 'text-emerald-700 dark:text-emerald-300'
                          : 'text-zinc-700 dark:text-zinc-200'
                    }`}
                  >
                    {restoreJob.error || restoreJob.statusText || '正在恢复原厂固件...'}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                    {Math.round(Math.max(0, Math.min(1, Number.isFinite(restoreJob.progress) ? restoreJob.progress : 0)) * 100)}%
                  </span>
                </div>
                <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-900/12 dark:bg-white/10">
                  <div
                    className="xjb-slider-fill h-full w-full origin-left transition-transform duration-150"
                    style={{
                      transform: `scaleX(${Math.max(0, Math.min(1, Number.isFinite(restoreJob.progress) ? restoreJob.progress : 0))})`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end pt-0.5">
            <HButton
              variant="amber"
              size="sm"
              disabled={restoreBusy || !st?.steamvrValid || selectedWiredCount === 0}
              onClick={(e) => {
                void refreshInstallerStatus();
                setRestoreTriggerEl(e.currentTarget);
                setConfirmRestoreOpen(true);
              }}
            >
              <ArrowUturnLeftIcon className="size-3.5" />
              {restoreBusy ? '正在恢复固件...' : '恢复原厂固件'}
            </HButton>
          </div>
        </HCard>
      </div>

      {/* RIGHT COLUMN: About XJBHouse, XJBstudio, GitHub, Open-Source Credits & Multi-Language Switcher */}
      <HCard className="col-span-12 flex min-h-0 flex-col justify-between gap-4 overflow-y-auto p-5 lg:col-span-6">
        <div className="space-y-4">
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
        <div className="space-y-2 border-t border-zinc-900/[0.08] pt-3.5 dark:border-white/10">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-700 dark:text-zinc-200">
              <GlobeAltIcon className="size-4 text-zinc-500 dark:text-zinc-400" />
              <span>{aboutCopy.langLabel}</span>
            </div>
            {aboutCopy.langHint && (
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {aboutCopy.langHint}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <HSegmented<UiLocale>
              value={locale}
              items={LOCALE_ITEMS}
              onChange={handleLocaleChange}
            />
            <span className="font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
              © 2026 XJBstudio
            </span>
          </div>
        </div>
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

      <HConfirmDialog
        open={confirmRestoreOpen}
        triggerEl={restoreTriggerEl}
        title="恢复追踪器原厂固件"
        description={
          hasRunning && st
            ? `确定要将已勾选的 USB 有线追踪器刷回 SteamVR 原厂固件吗？写入期间请勿拔掉 USB 数据线。注意：检测到 Steam / SteamVR 正在运行（${stRunningRuntimes.join('、')}），点击确认后将先强制结束 Steam / SteamVR 再开始恢复。`
            : '确定要将已勾选的 USB 有线追踪器刷回 SteamVR 原厂固件吗？写入期间请勿拔掉 USB 数据线。'
        }
        confirmLabel={hasRunning ? '强制结束 SteamVR 并恢复原厂固件' : '确认恢复原厂固件'}
        onClose={() => setConfirmRestoreOpen(false)}
        onConfirm={() => void executeTrackerRestore()}
      />
    </div>
  );
}
