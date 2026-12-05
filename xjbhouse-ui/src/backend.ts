import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export type WindowResizeDirection = Parameters<
  ReturnType<typeof getCurrentWindow>['startResizeDragging']
>[0];
import type {
  AppInfo,
  BridgeDongle,
  BridgeHopChannel,
  DeviceMismatchError,
  ExternalSpaceCalibStatus,
  InstallerStatus,
  OtaChannelMode,
  OtaCheckResult,
  OtaProgressEvent,
  SavedSpaceCalibConfig,
  SharedBodyMapPayload,
  SpaceCalibManual,
  TelemetryLog,
  TelemetryState,
  VrInputEvent,
} from './types';

export const DEVICE_MISMATCH_PREFIX = 'XJB_DEVICE_MISMATCH::';

export function parseDeviceMismatchError(err: unknown): DeviceMismatchError | null {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const idx = raw.indexOf(DEVICE_MISMATCH_PREFIX);
  if (idx === -1) return null;
  try {
    const parsed = JSON.parse(
      raw.slice(idx + DEVICE_MISMATCH_PREFIX.length),
    ) as Partial<DeviceMismatchError>;
    if (!parsed || typeof parsed !== 'object') return null;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim()
        : '目标设备的实际型号与界面上次扫描记录不一致。';
    const message =
      typeof parsed.message === 'string' && parsed.message.trim()
        ? parsed.message.trim()
        : `设备型号校验未通过，已拒绝写入：${reason}`;
    return {
      message,
      target: typeof parsed.target === 'string' ? parsed.target : '',
      expectedModel: typeof parsed.expectedModel === 'string' ? parsed.expectedModel : '',
      actualModel: typeof parsed.actualModel === 'string' ? parsed.actualModel : '',
      reason,
    };
  } catch {
    return null;
  }
}

export function formatBridgeError(err: unknown): string {
  const mismatch = parseDeviceMismatchError(err);
  if (mismatch) return mismatch.message;
  return err instanceof Error ? err.message : String(err);
}

function hasTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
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

function buildMockSpectrumBins(): {
  scan: number[];
  scanAvg: number[];
  hopChannels: BridgeHopChannel[];
} {
  const scan: number[] = [];
  const scanAvg: number[] = [];
  for (let i = 0; i < 81; i++) {
    const freq = 2400 + i;
    const wifi1 = Math.exp(-Math.pow((freq - 2412) / 6.5, 2)) * 28;
    const wifi6 = Math.exp(-Math.pow((freq - 2437) / 7.0, 2)) * 34;
    const wifi11 = Math.exp(-Math.pow((freq - 2462) / 6.0, 2)) * 14;
    const ripple = ((i * 7) % 5) * 0.9;
    const peakNegDbm = Math.round(Math.max(46, 92 - wifi1 - wifi6 - wifi11 - ripple));
    const avgNegDbm = Math.min(95, peakNegDbm + 6);
    scan.push(peakNegDbm);
    scanAvg.push(avgNegDbm);
  }

  const wifiHints: Record<number, string> = {
    1: 'Wi-Fi 1',
    2: 'Wi-Fi 1',
    6: 'Wi-Fi 6',
    7: 'Wi-Fi 6',
    11: 'Wi-Fi 11',
    12: 'Wi-Fi 11',
  };

  const hopChannels: BridgeHopChannel[] = Array.from({ length: 16 }, (_, idx) => {
    const rfChannel = 4 + idx * 5;
    const freqMHz = 2400 + rfChannel;
    const bin = Math.min(80, Math.max(0, rfChannel));
    const peakDbm = -scan[bin];
    const avgDbm = -scanAvg[bin];
    const busyPct = Math.max(2, Math.min(68, Math.round((94 - scan[bin]) * 1.35)));
    const rfGrade = busyPct >= 45 ? 3 : busyPct >= 24 ? 2 : busyPct >= 12 ? 1 : 0;
    const rfGradeWord =
      rfGrade === 3 ? 'busy' : rfGrade === 2 ? 'moderate' : rfGrade === 1 ? 'good' : 'clean';
    const lossAvg = rfGrade >= 2 ? Number((busyPct * 0.08).toFixed(1)) : 0.2;
    return {
      index: idx,
      freqMHz,
      rfChannel,
      wifiHint: wifiHints[idx],
      loss: lossAvg,
      lossAvg,
      lossPeak: Number((lossAvg * 1.8).toFixed(1)),
      lossSamples: 240,
      autoDropCount: idx === 6 ? 2 : 0,
      autoDropSec: idx === 6 ? 12 : 0,
      rfValid: true,
      rfPeakDbm: peakDbm,
      rfAvgDbm: avgDbm,
      rfBusyPct: busyPct,
      rfGrade,
      rfGradeWord,
    };
  });

  return { scan, scanAvg, hopChannels };
}

interface WebPreviewState {
  dongle: BridgeDongle;
  extCalib: ExternalSpaceCalibStatus;
  savedSpaceCalib: SavedSpaceCalibConfig;
  telemetry: TelemetryState;
}

const webEventListeners = new Map<string, Set<(payload: unknown) => void>>();

function emitWebEvent(name: string, payload: unknown): void {
  const set = webEventListeners.get(name);
  if (!set) return;
  set.forEach((fn) => fn(payload));
}

let webPreviewState: WebPreviewState | null = null;

function getWebPreviewState(): WebPreviewState {
  if (webPreviewState) return webPreviewState;
  const { scan, scanAvg, hopChannels } = buildMockSpectrumBins();
  const initialTuning = {
    badPct: 8,
    minOn: 0,
    everywherePct: 20,
    lowerQuartile: false,
    lockManual: false,
  };
  const defaultManual: SpaceCalibManual = {
    xCm: 0,
    yCm: 0,
    zCm: 0,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    scalePct: 100,
  };
  webPreviewState = {
    dongle: {
      serial: 'DML-35A8C012',
      open: true,
      error: '',
      firmware: 0x0035,
      boardId: 1,
      boardName: 'nRF52840 Dongle',
      bootloader: 'UF2',
      bank: 1,
      slotCount: 3,
      uptimeMs: 428_000,
      joined: 3,
      paired: 3,
      pairing: false,
      pairTarget: -1,
      pairUntil: 0,
      kBytesPerSec: 27.6,
      currentChannel: 49,
      joinsHeard: 3,
      hopLossSamples: 640,
      channelMask: 0xffbf,
      homeMask: 0xffff,
      haveHome: true,
      savedHomeMask: 0xffff,
      haveSavedHome: true,
      haveHopTuning: true,
      hopTuningSaved: true,
      hopAutoDropNow: 1,
      hopAutoDropTotal: 2,
      hopTuning: { ...initialTuning },
      savedHopTuning: { ...initialTuning },
      hopChannels,
      diag: {
        active: false,
        hasReport: true,
        mode: 0,
        elapsedSec: 0,
        lossTicks: 120,
        rfPasses: 4,
      },
      scanFirst: 2400,
      scanPasses: 4,
      scanPeakHold: true,
      scanAgeSec: 8,
      scanProgress: 0,
      scanTotal: 0,
      scanSeq: 4,
      scan,
      scanLive: [...scan],
      scanFrames: [{ seq: 4, bins: [...scan] }],
      scanAvg,
      scanBusyPct: hopChannels.map((c) => c.rfBusyPct),
      haveTiming: true,
      timingMode: 3,
      cycleUs: 3000,
      slotUs: 900,
      extras: true,
      haveRole: true,
      role: 'main',
      storedRole: 0,
      satId: 0,
      netBase: '35A8C012',
      mainBase: '35A8C012',
      relaying: false,
      satMask: 0,
      satSynced: false,
      satMainRssi: 0,
      relaySats: [],
      slots: [
        {
          slot: 0,
          used: true,
          active: true,
          pairId: 'A1B2C3D4',
          serial: 'LHR-9A120001',
          model: 'VIVE Tracker 3.0',
          source: 'doorman',
          nickname: '头',
          rssiDongle: -55,
          rssiDevice: -57,
          pollsPerSec: 333,
          lossPercent: 0.2,
          framesPerSec: 250,
          kBytesPerSec: 9.2,
          dropsPerSec: 0,
          resendsPerSec: 0,
          imuHz: 250,
          lightPerSec: 120,
          relayPerSec: 0,
          relayRssi: 0,
        },
        {
          slot: 1,
          used: true,
          active: true,
          pairId: 'E5F60718',
          serial: 'LHR-9A120002',
          model: 'VIVE Tracker 3.0',
          source: 'doorman',
          nickname: '左足',
          rssiDongle: -61,
          rssiDevice: -62,
          pollsPerSec: 333,
          lossPercent: 0.5,
          framesPerSec: 249,
          kBytesPerSec: 9.2,
          dropsPerSec: 0,
          resendsPerSec: 1,
          imuHz: 250,
          lightPerSec: 118,
          relayPerSec: 0,
          relayRssi: 0,
        },
        {
          slot: 2,
          used: true,
          active: true,
          pairId: '99887766',
          serial: 'LHR-9A120003',
          model: 'VIVE Tracker 3.0',
          source: 'doorman',
          nickname: '腰',
          rssiDongle: -68,
          rssiDevice: -70,
          pollsPerSec: 333,
          lossPercent: 1.4,
          framesPerSec: 245,
          kBytesPerSec: 9.2,
          dropsPerSec: 0,
          resendsPerSec: 2,
          imuHz: 250,
          lightPerSec: 0,
          relayPerSec: 0,
          relayRssi: 0,
        },
        {
          slot: 3,
          used: true,
          active: true,
          pairId: '33445566',
          serial: 'LHR-9A120004',
          model: 'VIVE Tracker 3.0',
          source: 'doorman',
          nickname: '胸',
          rssiDongle: -59,
          rssiDevice: -60,
          pollsPerSec: 333,
          lossPercent: 0.3,
          framesPerSec: 250,
          kBytesPerSec: 9.2,
          dropsPerSec: 0,
          resendsPerSec: 0,
          imuHz: 250,
          lightPerSec: 120,
          relayPerSec: 0,
          relayRssi: 0,
        },
        {
          slot: 4,
          used: true,
          active: false,
          pairId: '77665544',
          serial: 'LHR-9A120005',
          model: 'VIVE Tracker 3.0',
          source: 'doorman',
          nickname: '右足',
          rssiDongle: 0,
          rssiDevice: 0,
          pollsPerSec: 0,
          lossPercent: 0,
          framesPerSec: 0,
          kBytesPerSec: 0,
          dropsPerSec: 0,
          resendsPerSec: 0,
          imuHz: 0,
          lightPerSec: 0,
          relayPerSec: 0,
          relayRssi: 0,
        },
        {
          slot: 5,
          used: false,
          active: false,
          pairId: '',
          serial: '',
          model: '',
          source: '',
          nickname: '',
          rssiDongle: 0,
          rssiDevice: 0,
          pollsPerSec: 0,
          lossPercent: 0,
          framesPerSec: 0,
          kBytesPerSec: 0,
          dropsPerSec: 0,
          resendsPerSec: 0,
          imuHz: 0,
          lightPerSec: 0,
          relayPerSec: 0,
          relayRssi: 0,
        },
      ],
    },
    extCalib: {
      installed: true,
      enabled: false,
      processRunning: false,
      driverPath: 'C:\\Program Files\\OpenVR-SpaceCalibrator',
      disabledByXjb: true,
    },
    savedSpaceCalib: {
      enabled: true,
      autoApply: true,
      speed: 'normal',
      refSerial: '1WMHHB402918',
      targetSerial: 'LHR-9A120001',
      continuous: true,
      contTrackerSerial: 'LHR-9A120001',
      hideHeadTracker: true,
      manual: { ...defaultManual },
    },
    telemetry: {
      type: 'state',
      t: Date.now() / 1000,
      room: {
        id: 'RM-8F24A1',
        settled: true,
        epoch: 3,
        settleSigma: 0.0012,
        resets: 0,
        learned: 2,
        seen: 2,
      },
      bases: [
        {
          serial: 'LHB-99A10001',
          channel: 1,
          mode: '1',
          lh2: true,
          seen: true,
          placed: true,
          learned: true,
          observations: 1420,
          sigma: 0.0011,
          status: 'learned',
          p: [-1.65, 2.25, -1.55],
          q: [0.9239, -0.22, -0.31, -0.05],
          faults: 0,
        },
        {
          serial: 'LHB-99B20002',
          channel: 2,
          mode: '2',
          lh2: true,
          seen: true,
          placed: true,
          learned: true,
          observations: 1385,
          sigma: 0.0013,
          status: 'learned',
          p: [1.72, 2.28, 1.62],
          q: [0.3827, -0.08, 0.91, 0.12],
          faults: 0,
        },
      ],
      devices: [
        {
          serial: 'LHR-9A120001',
          role: 'tracker',
          model: 'VIVE Tracker 3.0',
          connected: true,
          enabled: true,
          imuDisabled: false,
          hidden: true,
          battery: 86,
          charging: false,
          state: 'tracking',
          valid: true,
          p: [0.02, 1.71, -0.04],
          q: [1, 0, 0, 0],
          bases: ['LHB-99A10001', 'LHB-99B20002'],
          seeing: ['LHB-99A10001', 'LHB-99B20002'],
          coverage: [
            { base: 'LHB-99A10001', frames: 118, sensors: 12 },
            { base: 'LHB-99B20002', frames: 112, sensors: 10 },
          ],
          basesSeen: 2,
          result: 'ok',
        },
        {
          serial: 'LHR-9A120002',
          role: 'tracker',
          model: 'VIVE Tracker 3.0',
          connected: true,
          enabled: true,
          imuDisabled: false,
          hidden: false,
          battery: 16,
          charging: false,
          state: 'tracking',
          valid: true,
          p: [-0.16, 0.12, -0.02],
          q: [1, 0, 0, 0],
          bases: ['LHB-99A10001', 'LHB-99B20002'],
          seeing: ['LHB-99A10001', 'LHB-99B20002'],
          coverage: [
            { base: 'LHB-99A10001', frames: 115, sensors: 11 },
            { base: 'LHB-99B20002', frames: 96, sensors: 9 },
          ],
          basesSeen: 2,
          result: 'ok',
        },
        {
          serial: 'LHR-9A120003',
          role: 'tracker',
          model: 'VIVE Tracker 3.0',
          connected: true,
          enabled: true,
          imuDisabled: false,
          hidden: false,
          battery: 64,
          charging: false,
          state: 'coasting',
          valid: true,
          p: [0.18, 0.12, 0.05],
          q: [1, 0, 0, 0],
          bases: ['LHB-99A10001'],
          seeing: [],
          coverage: [
            { base: 'LHB-99A10001', frames: 0, sensors: 0 },
            { base: 'LHB-99B20002', frames: 0, sensors: 0 },
          ],
          basesSeen: 0,
          result: 'calibrating, out of range',
        },
        {
          serial: 'LHR-9A120004',
          role: 'tracker',
          model: 'VIVE Tracker 3.0',
          connected: true,
          enabled: true,
          imuDisabled: false,
          hidden: false,
          battery: 32,
          charging: false,
          state: 'tracking',
          valid: true,
          p: [0.0, 1.25, 0.02],
          q: [1, 0, 0, 0],
          bases: ['LHB-99A10001', 'LHB-99B20002'],
          seeing: ['LHB-99A10001', 'LHB-99B20002'],
          coverage: [
            { base: 'LHB-99A10001', frames: 118, sensors: 12 },
            { base: 'LHB-99B20002', frames: 110, sensors: 10 },
          ],
          basesSeen: 2,
          result: 'ok',
        },
        {
          serial: 'LHR-9A120005',
          role: 'tracker',
          model: 'VIVE Tracker 3.0',
          connected: false,
          enabled: true,
          imuDisabled: false,
          hidden: false,
          battery: 0,
          charging: false,
          state: 'lost',
          valid: false,
          p: [0.16, 0.12, 0.02],
          q: [1, 0, 0, 0],
          bases: [],
          seeing: [],
          coverage: [],
          basesSeen: 0,
          result: 'offline',
        },
      ],
      receivers: [
        {
          serial: 'DML-35A8C012:0',
          connected: 'LHR-9A120001',
          kind: 'openhouse',
          linked: true,
          slot: 0,
          paired: true,
          loss: 0.2,
          rssi: [-55, -57],
          kBytesPerSec: 9.2,
          framesPerSec: 250,
        },
        {
          serial: 'DML-35A8C012:1',
          connected: 'LHR-9A120002',
          kind: 'openhouse',
          linked: true,
          slot: 1,
          paired: true,
          loss: 0.5,
          rssi: [-61, -62],
          kBytesPerSec: 9.2,
          framesPerSec: 249,
        },
        {
          serial: 'DML-35A8C012:2',
          connected: 'LHR-9A120003',
          kind: 'openhouse',
          linked: true,
          slot: 2,
          paired: true,
          loss: 1.4,
          rssi: [-68, -70],
          kBytesPerSec: 9.2,
          framesPerSec: 245,
        },
        {
          serial: 'DML-35A8C012:3',
          connected: 'LHR-9A120004',
          kind: 'openhouse',
          linked: true,
          slot: 3,
          paired: true,
          loss: 0.3,
          rssi: [-59, -60],
          kBytesPerSec: 9.2,
          framesPerSec: 250,
        },
        {
          serial: 'DML-35A8C012:4',
          connected: '',
          kind: 'openhouse',
          linked: false,
          slot: 4,
          paired: true,
          loss: 0,
          rssi: [0, 0],
          kBytesPerSec: 0,
          framesPerSec: 0,
        },
      ],
      hmd: {
        connected: true,
        serial: '1WMHHB402918',
        model: 'Quest 3',
        manufacturer: 'Meta',
        trackingSystem: 'oculus',
        nativeLighthouse: false,
        battery: 78,
        charging: true,
        activity: 'wearing',
        standby: false,
        ipdMm: 63.5,
        refreshHz: 120,
        renderWidth: 2496,
        renderHeight: 2592,
        wireless: true,
        displayLatencyMs: 34.8,
        registeredDeviceType: 'virtualdesktop/quest3',
        valid: true,
        result: 'ok',
        p: [0.0, 1.62, 0.0],
        q: [1, 0, 0, 0],
        v: [0.01, 0.0, 0.0],
      },
      externalDevices: [
        {
          id: 1,
          serial: '1WMHHC-LEFT',
          role: 'controller',
          hand: 'left',
          model: 'Touch Plus',
          manufacturer: 'Meta',
          trackingSystem: 'oculus',
          connected: true,
          battery: 76,
          charging: false,
          valid: true,
          p: [-0.28, 1.12, -0.34],
          q: [1, 0, 0, 0],
        },
        {
          id: 2,
          serial: '1WMHHC-RIGHT',
          role: 'controller',
          hand: 'right',
          model: 'Touch Plus',
          manufacturer: 'Meta',
          trackingSystem: 'oculus',
          connected: true,
          battery: 82,
          charging: false,
          valid: true,
          p: [0.28, 1.12, -0.34],
          q: [1, 0, 0, 0],
        },
      ],
      spaceCalib: {
        enabled: true,
        active: true,
        mode: 'continuous',
        state: 'aligned',
        speed: 'normal',
        refSerial: '1WMHHB402918',
        targetSerial: 'LHR-9A120001',
        continuous: true,
        contTrackerSerial: 'LHR-9A120001',
        hideHeadTracker: true,
        mountLearned: true,
        coastingFrozen: false,
        progress: 1,
        samplesCollected: 150,
        samplesTarget: 150,
        rmsErrorMm: 1.18,
        liveOffsetMm: 1.4,
        axisCoveragePct: 92,
        qualityScore: 96,
        qualityGrade: 'excellent',
        qualityHint: '校准数据质量极佳，多轴覆盖充分，可长期稳定使用',
        needsMultiAxisHint: false,
        roomId: 'RM-8F24A1',
        autoApply: true,
        manual: { ...defaultManual },
        lastError: '',
      },
      settings: {
        positionSmoothingMs: 10,
        rotationSmoothingMs: 10,
        predictWithAcceleration: false,
        useSteamVRRooms: true,
        steamvr: true,
        mixedLight: false,
        trackerNames: {
          'LHR-9A120001': '头',
          'LHR-9A120002': '左足',
          'LHR-9A120003': '腰',
          'LHR-9A120004': '胸',
          'LHR-9A120005': '右足',
        },
      },
    },
  };
  return webPreviewState;
}

function syncMockActiveMask(d: BridgeDongle): void {
  const autoDropBit = d.hopTuning.lockManual ? 0 : 1 << 6;
  const masked = d.homeMask & ~autoDropBit;
  d.channelMask = popcount16(masked) >= 5 ? masked : d.homeMask;
  d.hopAutoDropNow = popcount16(d.homeMask & ~d.channelMask);
}

function isMockHopTuningEqual(
  a: BridgeDongle['hopTuning'],
  b: BridgeDongle['hopTuning'] | undefined,
): boolean {
  if (!b) return true;
  return (
    a.badPct === b.badPct &&
    a.minOn === b.minOn &&
    a.everywherePct === b.everywherePct &&
    a.lowerQuartile === b.lowerQuartile &&
    a.lockManual === b.lockManual
  );
}

function cloneMockDongle(d: BridgeDongle): BridgeDongle {
  return {
    ...d,
    hopTuning: { ...d.hopTuning },
    savedHopTuning: d.savedHopTuning ? { ...d.savedHopTuning } : undefined,
    hopChannels: d.hopChannels.map((c) => ({ ...c })),
    diag: { ...d.diag },
    slots: d.slots.map((s) => ({ ...s })),
  };
}

function resolveMockHmdOverride(
  baseHmd: TelemetryState['hmd'],
): TelemetryState['hmd'] {
  if (!baseHmd || typeof window === 'undefined') return baseHmd ? { ...baseHmd } : null;
  const preset = (new URLSearchParams(window.location.search).get('hmd') || '').toLowerCase();
  if (!preset) return { ...baseHmd };
  if (preset === 'offline' || preset === 'none') return null;

  const presets: Record<string, Partial<NonNullable<TelemetryState['hmd']>>> = {
    quest3: {
      model: 'Quest 3',
      manufacturer: 'Meta',
      trackingSystem: 'oculus',
      nativeLighthouse: false,
      wireless: true,
      displayLatencyMs: 34.8,
      registeredDeviceType: 'virtualdesktop/quest3',
    },
    questpro: {
      model: 'Quest Pro',
      manufacturer: 'Meta',
      trackingSystem: 'oculus',
      nativeLighthouse: false,
      wireless: true,
      displayLatencyMs: 36.2,
    },
    quest2: {
      model: 'Quest 2',
      manufacturer: 'Meta',
      trackingSystem: 'oculus',
      nativeLighthouse: false,
      wireless: true,
      displayLatencyMs: 38.5,
    },
    picospace: {
      model: 'PICO Space Pro',
      manufacturer: 'PICO',
      trackingSystem: 'pico',
      serial: 'PSP-2026SWAN01',
      nativeLighthouse: false,
      battery: 88,
      charging: false,
      refreshHz: 120,
      renderWidth: 3840,
      renderHeight: 3552,
      wireless: true,
      displayLatencyMs: 32.4,
      registeredDeviceType: 'pico/picospacepro',
    },
    pico4: {
      model: 'PICO 4 Pro',
      manufacturer: 'PICO',
      trackingSystem: 'pico',
      serial: 'PA7J10MGH204',
      nativeLighthouse: false,
      wireless: true,
      displayLatencyMs: 35.1,
    },
    avp: {
      model: 'Vision Pro',
      manufacturer: 'Apple',
      trackingSystem: 'alvr',
      serial: 'H4HLP029VPRO',
      nativeLighthouse: false,
      battery: 91,
      charging: true,
      refreshHz: 96,
      renderWidth: 3660,
      renderHeight: 3200,
      wireless: true,
      displayLatencyMs: 38.6,
      registeredDeviceType: 'alvr/visionpro',
    },
    visionpro: {
      model: 'Vision Pro',
      manufacturer: 'Apple',
      trackingSystem: 'alvr',
      serial: 'H4HLP029VPRO',
      nativeLighthouse: false,
      battery: 91,
      charging: true,
      refreshHz: 96,
      renderWidth: 3660,
      renderHeight: 3200,
      wireless: true,
      displayLatencyMs: 38.6,
      registeredDeviceType: 'alvr/visionpro',
    },
    index: {
      model: 'Index',
      manufacturer: 'Valve',
      trackingSystem: 'lighthouse',
      serial: 'LHR-F93820A1',
      nativeLighthouse: true,
      battery: null,
      charging: false,
      refreshHz: 144,
      wireless: false,
      displayLatencyMs: 11.2,
    },
    vivepro: {
      model: 'VIVE Pro Eye',
      manufacturer: 'HTC',
      trackingSystem: 'lighthouse',
      serial: 'LHR-5510B8C2',
      nativeLighthouse: true,
      battery: null,
      charging: false,
      wireless: false,
      displayLatencyMs: 11.6,
    },
    beyond: {
      model: 'Beyond',
      manufacturer: 'Bigscreen',
      trackingSystem: 'lighthouse',
      serial: 'LHR-BB004192',
      nativeLighthouse: true,
      battery: null,
      charging: false,
      refreshHz: 90,
      renderWidth: 2560,
      renderHeight: 2560,
      wireless: false,
      displayLatencyMs: 11.8,
    },
    pimax: {
      model: 'Crystal',
      manufacturer: 'Pimax',
      trackingSystem: 'aapvr',
      serial: 'P30001829301',
      nativeLighthouse: false,
      wireless: false,
      displayLatencyMs: 14.5,
    },
    psvr2: {
      model: 'PlayStation VR2',
      manufacturer: 'Sony',
      trackingSystem: 'psvr2',
      serial: 'PSVR2-00491',
      nativeLighthouse: false,
      battery: null,
      charging: false,
      wireless: false,
      displayLatencyMs: 12.1,
    },
    varjo: {
      model: 'XR-4',
      manufacturer: 'Varjo',
      trackingSystem: 'varjo',
      serial: 'VRJ-XR40082',
      nativeLighthouse: false,
      battery: null,
      charging: false,
      wireless: false,
      displayLatencyMs: 12.4,
    },
    galaxyxr: {
      model: 'Galaxy XR',
      manufacturer: 'Samsung',
      trackingSystem: 'androidxr',
      serial: 'SM-I130U',
      nativeLighthouse: false,
    },
    unknown: {
      model: 'Custom HMD',
      manufacturer: 'Generic',
      trackingSystem: 'openxr',
      serial: 'HMD-0001',
      nativeLighthouse: false,
    },
  };

  const patch = presets[preset];
  return patch ? { ...baseHmd, ...patch } : { ...baseHmd };
}

function cloneMockTelemetry(t: TelemetryState): TelemetryState {
  return {
    ...t,
    t: Date.now() / 1000,
    bases: t.bases.map((b) => ({ ...b })),
    devices: t.devices.map((d) => ({
      ...d,
      hidden: Boolean(
        t.spaceCalib?.enabled &&
          t.spaceCalib?.continuous &&
          t.spaceCalib?.hideHeadTracker &&
          d.serial === t.spaceCalib?.contTrackerSerial,
      ),
    })),
    receivers: t.receivers.map((r) => ({ ...r })),
    hmd: resolveMockHmdOverride(t.hmd),
    externalDevices: t.externalDevices ? t.externalDevices.map((e) => ({ ...e })) : [],
    spaceCalib: t.spaceCalib
      ? { ...t.spaceCalib, manual: { ...t.spaceCalib.manual } }
      : undefined,
    settings: t.settings ? { ...t.settings } : undefined,
  };
}

function syncMockSpaceCalibFromSaved(st: WebPreviewState): void {
  const sc = st.telemetry.spaceCalib;
  if (!sc) return;
  const sv = st.savedSpaceCalib;
  sc.enabled = sv.enabled;
  sc.autoApply = sv.autoApply;
  sc.speed = sv.speed;
  sc.refSerial = sv.refSerial;
  sc.targetSerial = sv.targetSerial;
  sc.continuous = sv.continuous;
  sc.mode = sv.continuous ? 'continuous' : 'static';
  sc.contTrackerSerial = sv.contTrackerSerial;
  sc.hideHeadTracker = sv.hideHeadTracker;
  sc.active = sv.enabled && (sc.mountLearned || sc.rmsErrorMm > 0);
  if (!sv.enabled) {
    sc.liveOffsetMm = null;
    sc.coastingFrozen = false;
  } else if (sv.continuous && sc.mountLearned) {
    sc.state = 'aligned';
    sc.liveOffsetMm = 1.4;
  }
}

function mockBridgeInvoke<T>(method: string, params: Record<string, unknown>): T {
  const st = getWebPreviewState();
  const d = st.dongle;

  switch (method) {
    case 'dongles.snapshot': {
      const stockPreview =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('stock') === '1';
      return { dongles: stockPreview ? [] : [cloneMockDongle(d)] } as unknown as T;
    }

    case 'dongles.set_name': {
      const slotIdx = Number(params.slot ?? -1);
      const nextName = typeof params.name === 'string' ? params.name : '';
      const found = d.slots.find((s) => s.slot === slotIdx);
      if (found) {
        found.nickname = nextName;
      }
      return { ok: true } as unknown as T;
    }

    case 'dongles.forget': {
      const slotIdx = Number(params.slot ?? -1);
      if (slotIdx < 0) {
        d.slots.forEach((s) => {
          s.used = false;
          s.active = false;
          s.nickname = '';
          s.serial = '';
          s.pairId = '';
        });
        d.paired = 0;
        d.joined = 0;
      } else {
        const found = d.slots.find((s) => s.slot === slotIdx);
        if (found) {
          found.used = false;
          found.active = false;
          found.nickname = '';
          found.serial = '';
          found.pairId = '';
        }
        d.paired = d.slots.filter((s) => s.used).length;
        d.joined = d.slots.filter((s) => s.active).length;
      }
      return { ok: true } as unknown as T;
    }

    case 'dongles.identify':
    case 'dongles.power_off':
    case 'dongles.pair':
    case 'dongles.stop_pair':
      return { ok: true } as unknown as T;

    case 'dongles.set_active':
      return { ok: true, active: Boolean(params.active) } as unknown as T;

    case 'dongles.set_home_mask': {
      const mask = Number(params.mask ?? d.homeMask) & 0xffff;
      if (popcount16(mask) < 5) {
        throw new Error('至少需保留 5 个可用跳频信道');
      }
      d.homeMask = mask;
      syncMockActiveMask(d);
      if (params.save === true) {
        d.savedHomeMask = mask;
        d.savedHopTuning = { ...d.hopTuning };
        d.hopTuningSaved = true;
      }
      return { ok: true, homeMask: d.homeMask, savedHomeMask: d.savedHomeMask } as unknown as T;
    }

    case 'dongles.auto_clean_mask': {
      let clean = 0xffff;
      const sortedNoisy = [...d.hopChannels]
        .filter((hc) => hc.rfValid && hc.rfGrade >= 2)
        .sort((a, b) => b.rfBusyPct - a.rfBusyPct);
      for (const hc of sortedNoisy) {
        const cand = clean & ~(1 << hc.index);
        if (popcount16(cand) >= 6) {
          clean = cand;
        }
      }
      d.homeMask = clean;
      syncMockActiveMask(d);
      if (params.save === true) {
        d.savedHomeMask = clean;
        d.savedHopTuning = { ...d.hopTuning };
        d.hopTuningSaved = true;
      }
      return { ok: true, homeMask: d.homeMask, savedHomeMask: d.savedHomeMask } as unknown as T;
    }

    case 'dongles.set_hop_tuning': {
      d.hopTuning = {
        badPct: typeof params.badPct === 'number' ? params.badPct : d.hopTuning.badPct,
        everywherePct:
          typeof params.everywherePct === 'number'
            ? params.everywherePct
            : d.hopTuning.everywherePct,
        minOn: typeof params.minOn === 'number' ? params.minOn : d.hopTuning.minOn,
        lowerQuartile:
          typeof params.lowerQuartile === 'boolean'
            ? params.lowerQuartile
            : d.hopTuning.lowerQuartile,
        lockManual:
          typeof params.lockManual === 'boolean' ? params.lockManual : d.hopTuning.lockManual,
      };
      syncMockActiveMask(d);
      if (params.save === true) {
        d.savedHomeMask = d.homeMask;
        d.savedHopTuning = { ...d.hopTuning };
        d.hopTuningSaved = true;
      } else {
        d.hopTuningSaved = isMockHopTuningEqual(d.hopTuning, d.savedHopTuning);
      }
      return { ok: true, hopTuningSaved: d.hopTuningSaved } as unknown as T;
    }

    case 'dongles.commit_rf_flash': {
      const nextMask =
        typeof params.mask === 'number' ? Number(params.mask) & 0xffff : d.homeMask;
      if (popcount16(nextMask) < 5) {
        throw new Error('至少需保留 5 个可用跳频信道');
      }
      d.homeMask = nextMask;
      d.hopTuning = {
        badPct: typeof params.badPct === 'number' ? params.badPct : d.hopTuning.badPct,
        everywherePct:
          typeof params.everywherePct === 'number'
            ? params.everywherePct
            : d.hopTuning.everywherePct,
        minOn: typeof params.minOn === 'number' ? params.minOn : d.hopTuning.minOn,
        lowerQuartile:
          typeof params.lowerQuartile === 'boolean'
            ? params.lowerQuartile
            : d.hopTuning.lowerQuartile,
        lockManual:
          typeof params.lockManual === 'boolean' ? params.lockManual : d.hopTuning.lockManual,
      };
      syncMockActiveMask(d);
      d.savedHomeMask = d.homeMask;
      d.haveSavedHome = d.firmware >= 0x0035;
      d.savedHopTuning = { ...d.hopTuning };
      d.hopTuningSaved = true;
      return {
        ok: true,
        savedHomeMask: d.savedHomeMask,
        hopTuningSaved: true,
      } as unknown as T;
    }

    case 'dongles.revert_rf_flash': {
      d.homeMask = d.savedHomeMask ?? 0xffff;
      if (d.savedHopTuning) {
        d.hopTuning = { ...d.savedHopTuning };
      }
      d.hopTuningSaved = true;
      syncMockActiveMask(d);
      return {
        ok: true,
        homeMask: d.homeMask,
        hopTuningSaved: true,
      } as unknown as T;
    }

    case 'dongles.scan_rf':
      d.scanPasses += Number(params.passes ?? 2);
      d.scanSeq += 1;
      d.scanAgeSec = 0;
      d.scanFrames = [{ seq: d.scanSeq, bins: [...d.scan] }];
      return { ok: true } as unknown as T;

    case 'dongles.diag_start':
      d.diag.active = true;
      d.diag.mode = Number(params.mode ?? 2);
      return { ok: true } as unknown as T;

    case 'dongles.diag_stop':
      d.diag.active = false;
      return { ok: true } as unknown as T;

    case 'dongles.diag_clear':
      d.hopAutoDropTotal = 0;
      d.scanPasses = 0;
      return { ok: true } as unknown as T;

    case 'dongles.set_timing_mode':
      d.timingMode = Number(params.mode ?? 3);
      d.slotUs = d.timingMode === 1 ? 2600 : 900;
      return { ok: true } as unknown as T;

    case 'dongles.reset':
      d.homeMask = d.savedHomeMask ?? 0xffff;
      if (d.savedHopTuning) {
        d.hopTuning = { ...d.savedHopTuning };
      }
      d.hopTuningSaved = true;
      d.uptimeMs = 1000;
      syncMockActiveMask(d);
      return { ok: true } as unknown as T;

    case 'installer.status': {
      const isOutdatedMock =
        typeof window !== 'undefined' &&
        new URLSearchParams(window.location.search).get('outdated') === '1';
      const mockInstaller: InstallerStatus = {
        product: 'XJBHouse',
        version: '1.3.2-web',
        steamvrRoot: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\SteamVR',
        steamvrSaved: true,
        steamvrValid: true,
        driverFound: true,
        installed: true,
        installedVersion: isOutdatedMock ? '1.3.0' : '1.3.2',
        driverOutdated: isOutdatedMock,
        buildTime: 0,
        hasStockBackup: true,
        replaced: false,
        packageHasDriver: true,
        deviceAccessInstalled: true,
        runningRuntimes: ['vrserver.exe'],
        dataDir: '',
      };
      return mockInstaller as unknown as T;
    }

    case 'runtimes.list':
      return { running: ['vrserver.exe'] } as unknown as T;

    case 'firmware.scan_all':
      return {
        firmwareFolder: 'C:\\Users\\user\\AppData\\Local\\xjbhouse\\firmwares',
        packagedDongleVersion: 0x0035,
        hasLhbsImage: true,
        hasStockBaseImage: true,
        boards: [],
        baseStations: [],
        uf2Drives: [],
        dfuPorts: [],
        doormanDongles: [],
        indexRadios: [],
        pickedIndexRadio: '',
        indexBootloaders: [],
        wiredDevices: [
          {
            serial: 'LHR-9A120001',
            pid: 0x2015,
            hwid: 0x0900000d,
            modelName: 'VIVE Tracker 3.0',
            known: true,
            family: 'newer',
            hasOurImage: true,
            hasStockImage: true,
          },
        ],
        wirelessDevices: [
          {
            key: 'DML-35A8C012:0',
            route: 'doorman',
            dongle: 'DML-35A8C012',
            slot: 0,
            serial: 'LHR-9A120001',
            hwid: 0x0900000d,
            modelName: 'VIVE Tracker 3.0',
            known: true,
            family: 'newer',
            radioVersion: 1715000000,
            isDoormanRadio: true,
            needsUpdate: false,
            hasOurImage: true,
            hasStockImage: true,
          },
          {
            key: 'DML-35A8C012:1',
            route: 'doorman',
            dongle: 'DML-35A8C012',
            slot: 1,
            serial: 'LHR-9A120002',
            hwid: 0x0900000d,
            modelName: 'VIVE Tracker 3.0',
            known: true,
            family: 'newer',
            radioVersion: 1715000000,
            isDoormanRadio: true,
            needsUpdate: false,
            hasOurImage: true,
            hasStockImage: true,
          },
        ],
        stockModels: [
          { index: 0, hwid: 0x0900000d, name: 'VIVE Tracker 3.0' },
          { index: 1, hwid: 0x09000008, name: 'VIVE Tracker (2018)' },
          { index: 2, hwid: 0x09000001, name: 'VIVE Tracker (1.0)' },
          { index: 3, hwid: 0x0900000a, name: 'Valve Index Controller' },
        ],
      } as unknown as T;

    case 'job.status':
      return {
        running: false,
        finished: true,
        ok: true,
        progress: 1,
        statusText: '已恢复追踪器原厂 Watchman 固件',
        error: '',
        logs: ['VIVE Tracker 3.0 (LHR-9A120001): 原厂固件恢复成功'],
      } as unknown as T;

    case 'firmware.flash_wired':
    case 'firmware.flash_wireless':
      return {
        running: true,
        finished: false,
        ok: false,
        progress: 0.45,
        statusText: '正在写入 SteamVR 原厂无线电固件...',
        error: '',
        logs: [],
      } as unknown as T;

    case 'spacecalib.external_status':
      return { ...st.extCalib } as unknown as T;

    case 'spacecalib.set_external_enabled': {
      const en = Boolean(params.enabled);
      st.extCalib.enabled = en;
      st.extCalib.disabledByXjb = !en;
      return { enabled: en, disabledByXjb: !en, needsRestart: false } as unknown as T;
    }

    case 'spacecalib.get_saved_config':
      return { ...st.savedSpaceCalib } as unknown as T;

    case 'spacecalib.update_saved_config': {
      const sv = st.savedSpaceCalib;
      if (typeof params.enabled === 'boolean') sv.enabled = params.enabled;
      if (typeof params.autoApply === 'boolean') sv.autoApply = params.autoApply;
      if (params.speed === 'fast' || params.speed === 'normal' || params.speed === 'slow') {
        sv.speed = params.speed;
      }
      if (typeof params.refSerial === 'string') sv.refSerial = params.refSerial;
      if (typeof params.targetSerial === 'string') sv.targetSerial = params.targetSerial;
      if (typeof params.continuous === 'boolean') sv.continuous = params.continuous;
      if (typeof params.contTrackerSerial === 'string') {
        sv.contTrackerSerial = params.contTrackerSerial;
      }
      if (typeof params.hideHeadTracker === 'boolean') {
        sv.hideHeadTracker = params.hideHeadTracker;
      }
      syncMockSpaceCalibFromSaved(st);
      emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      return { ...sv } as unknown as T;
    }

    default:
      return { ok: true } as unknown as T;
  }
}

function mockHandleTelemetryCmd(command: Record<string, unknown>): number {
  const st = getWebPreviewState();
  const sc = st.telemetry.spaceCalib;
  const sv = st.savedSpaceCalib;
  if (command.cmd === 'spaceCalib' && sc) {
    const action = String(command.action ?? '');
    if (action === 'setEnabled') {
      if (typeof command.enabled === 'boolean') sv.enabled = command.enabled;
      if (typeof command.autoApply === 'boolean') sv.autoApply = command.autoApply;
      syncMockSpaceCalibFromSaved(st);
    } else if (action === 'setContinuous') {
      const en = Boolean(command.enabled);
      sv.continuous = en;
      if (typeof command.trackerSerial === 'string' && command.trackerSerial) {
        sv.contTrackerSerial = command.trackerSerial;
      }
      const hide =
        typeof command.hideHeadTracker === 'boolean'
          ? command.hideHeadTracker
          : typeof command.hideTracker === 'boolean'
            ? command.hideTracker
            : sv.hideHeadTracker;
      sv.hideHeadTracker = hide;
      syncMockSpaceCalibFromSaved(st);
    } else if (action === 'resetMount') {
      sc.state = 'learning_mount';
      sc.mountLearned = false;
      window.setTimeout(() => {
        sc.mountLearned = true;
        sc.state = 'aligned';
        sc.liveOffsetMm = 1.2;
        emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
      }, 900);
    } else if (action === 'startStatic') {
      if (typeof command.refSerial === 'string') sc.refSerial = command.refSerial;
      if (typeof command.targetSerial === 'string') sc.targetSerial = command.targetSerial;
      sc.mode = 'static';
      sc.continuous = false;
      sv.continuous = false;
      sc.state = 'sampling';
      sc.samplesCollected = 48;
      sc.samplesTarget = 150;
      sc.progress = 0.32;
    } else if (action === 'cancel') {
      sc.state = sc.rmsErrorMm > 0 ? 'aligned' : 'idle';
    } else if (action === 'setManual') {
      sc.manual = {
        xCm: Number(command.xCm ?? sc.manual.xCm),
        yCm: Number(command.yCm ?? sc.manual.yCm),
        zCm: Number(command.zCm ?? sc.manual.zCm),
        yawDeg: Number(command.yawDeg ?? sc.manual.yawDeg),
        pitchDeg: Number(command.pitchDeg ?? sc.manual.pitchDeg),
        rollDeg: Number(command.rollDeg ?? sc.manual.rollDeg),
        scalePct: Number(command.scalePct ?? sc.manual.scalePct),
      };
    } else if (action === 'resetManual') {
      sc.manual = {
        xCm: 0,
        yCm: 0,
        zCm: 0,
        yawDeg: 0,
        pitchDeg: 0,
        rollDeg: 0,
        scalePct: 100,
      };
    } else if (action === 'clear') {
      sc.active = false;
      sc.mountLearned = false;
      sc.rmsErrorMm = 0;
      sc.liveOffsetMm = null;
      sc.state = 'idle';
    }
    emitWebEvent('xjb://telemetry-state', cloneMockTelemetry(st.telemetry));
  }
  return 1;
}

export async function getAppInfo(): Promise<AppInfo> {
  if (!hasTauri()) {
    const isUrlOverlay =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('overlay') === '1';
    return {
      product: 'XJBHouse',
      version: '1.3.2-web',
      bridge_loaded: true,
      bridge_path: 'web-preview-mock',
      telemetry_port: 36840,
      telemetry_connected: true,
      vr_overlay_running: isUrlOverlay,
      vr_overlay_visible: isUrlOverlay,
      launch: {
        overlay_mode: isUrlOverlay,
        driver_dir: null,
        initial_page: null,
        open_tab: null,
      },
    };
  }
  return invoke<AppInfo>('xjb_app_info');
}

export async function getTelemetrySnapshot(): Promise<{
  connected: boolean;
  port: number;
  state: TelemetryState | null;
  logs: TelemetryLog[];
}> {
  if (!hasTauri()) {
    const st = getWebPreviewState();
    return {
      connected: true,
      port: 36840,
      state: cloneMockTelemetry(st.telemetry),
      logs: [],
    };
  }
  return invoke('xjb_telemetry_snapshot');
}

export async function sendTelemetryCmd(command: Record<string, unknown>): Promise<number> {
  if (!hasTauri()) {
    return mockHandleTelemetryCmd(command);
  }
  return invoke<number>('xjb_telemetry_cmd', { command });
}

export async function callBridge<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  if (!hasTauri()) {
    return mockBridgeInvoke<T>(method, params);
  }
  return invoke<T>('xjb_bridge_invoke', { method, params });
}

export async function toggleVrOverlay(enable: boolean): Promise<boolean> {
  if (!hasTauri()) return enable;
  return invoke<boolean>('xjb_toggle_vr_overlay', { enable });
}

export async function setWindowTheme(mode: 'system' | 'light' | 'dark'): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_theme', { mode });
  } catch {
    // Ignore on platforms where runtime theme switching isn't supported
  }
}

export async function showVrKeyboard(
  description: string,
  existing: string,
  userValue: number,
): Promise<boolean> {
  if (!hasTauri()) return false;
  return invoke<boolean>('xjb_vr_keyboard', { description, existing, userValue });
}

export async function onEvent<T>(name: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  if (!hasTauri()) {
    let set = webEventListeners.get(name);
    if (!set) {
      set = new Set();
      webEventListeners.set(name, set);
    }
    const fn = (p: unknown) => handler(p as T);
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }
  return listen<T>(name, (ev) => handler(ev.payload));
}

export async function checkAppUpdate(
  channel: OtaChannelMode = 'auto',
  customMirror = '',
): Promise<OtaCheckResult> {
  if (!hasTauri()) {
    const isOutdatedMock =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('outdated') === '1';
    return {
      currentVersion: '1.3.2-web',
      latestVersion: isOutdatedMock ? '1.4.0' : '1.3.2',
      hasUpdate: isOutdatedMock,
      releaseName: isOutdatedMock ? 'XJBHouse v1.4.0 稳定版' : '',
      notes: isOutdatedMock
        ? '1. 逃离塔科夫风格躯体电量面板\n2. 连续校准光学抗闪烁与头追防休眠优化'
        : '',
      publishedAt: isOutdatedMock ? '2026-12-05' : '',
      assetName: isOutdatedMock ? 'xjbhouse-windows-x64.zip' : '',
      assetSize: isOutdatedMock ? 18_432_000 : 0,
      downloadUrl: isOutdatedMock ? 'https://example.com/xjbhouse-windows-x64.zip' : '',
      releasePageUrl: 'https://github.com/Claranceyy/XJBHouse/releases/latest',
      source: 'preview',
      error: '',
    };
  }
  return invoke<OtaCheckResult>('xjb_check_update', { channel, customMirror });
}

export async function downloadAndApplyUpdate(
  downloadUrl: string,
  channel: OtaChannelMode = 'auto',
  customMirror = '',
): Promise<void> {
  if (!hasTauri()) {
    throw new Error('在线更新仅在桌面端可用');
  }
  await invoke('xjb_apply_update', { downloadUrl, channel, customMirror });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!hasTauri()) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  await invoke('xjb_open_external', { url });
}

export async function notifyUser(params: {
  title: string;
  body: string;
  vrText?: string;
  persistent?: boolean;
  dedupeKey?: string;
  targetTab?: string;
}): Promise<boolean> {
  if (!hasTauri()) return false;
  try {
    return await invoke<boolean>('xjb_notify_user', {
      title: params.title,
      body: params.body,
      vrText: params.vrText ?? null,
      persistent: params.persistent ?? false,
      dedupeKey: params.dedupeKey ?? null,
      targetTab: params.targetTab ?? null,
    });
  } catch {
    return false;
  }
}

let mockWindowMaximized = false;
const mockWindowMaxListeners = new Set<(maximized: boolean) => void>();

export async function minimizeMainWindow(): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().minimize();
  } catch {
    // ignore
  }
}

export async function toggleMaximizeMainWindow(): Promise<boolean> {
  if (!hasTauri()) {
    mockWindowMaximized = !mockWindowMaximized;
    mockWindowMaxListeners.forEach((cb) => cb(mockWindowMaximized));
    return mockWindowMaximized;
  }
  try {
    const win = getCurrentWindow();
    await win.toggleMaximize();
    return await win.isMaximized();
  } catch {
    return false;
  }
}

export async function closeMainWindow(): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().close();
  } catch {
    // ignore
  }
}

export async function isMainWindowMaximized(): Promise<boolean> {
  if (!hasTauri()) return mockWindowMaximized;
  try {
    return await getCurrentWindow().isMaximized();
  } catch {
    return false;
  }
}

export async function onMainWindowMaximizedChange(
  handler: (maximized: boolean) => void,
): Promise<UnlistenFn> {
  if (!hasTauri()) {
    mockWindowMaxListeners.add(handler);
    return () => {
      mockWindowMaxListeners.delete(handler);
    };
  }
  const win = getCurrentWindow();
  return win.onResized(async () => {
    try {
      handler(await win.isMaximized());
    } catch {
      // ignore
    }
  });
}

export async function startMainWindowDrag(): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().startDragging();
  } catch {
    // ignore
  }
}

export async function startMainWindowResize(direction: WindowResizeDirection): Promise<void> {
  if (!hasTauri()) return;
  try {
    await getCurrentWindow().startResizeDragging(direction);
  } catch {
    // ignore
  }
}

export type WindowHudMode = 'normal' | 'mini' | 'silhouette';

export async function setHudWindowMode(
  mode: WindowHudMode,
  alwaysOnTop?: boolean,
): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_hud_window_mode', {
      mode,
      alwaysOnTop: alwaysOnTop ?? null,
    });
  } catch {
    // ignore
  }
}

export async function setWindowAlwaysOnTop(enabled: boolean): Promise<void> {
  if (!hasTauri()) return;
  try {
    await invoke('xjb_set_always_on_top', { enabled });
  } catch {
    // ignore
  }
}

export async function detectRunningStreamers(): Promise<string[]> {
  if (!hasTauri()) {
    const preset =
      typeof window !== 'undefined'
        ? (new URLSearchParams(window.location.search).get('hmd') || '').toLowerCase()
        : '';
    if (preset === 'picospace' || preset === 'pico4') return ['pico_connect'];
    if (preset === 'avp' || preset === 'visionpro') return ['alvr'];
    if (preset === 'pimax') return ['pimax_play'];
    if (preset === 'varjo') return ['varjo_base'];
    if (preset === 'index' || preset === 'vivepro' || preset === 'beyond' || preset === 'psvr2') {
      return [];
    }
    return ['virtual_desktop'];
  }
  try {
    const list = await invoke<string[]>('xjb_detect_streamers');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const WEB_SHARED_BODY_MAP_KEY = 'xjb-tarkov-body-map-shared-v1';

export async function loadSharedBodyMap(): Promise<SharedBodyMapPayload | null> {
  if (!hasTauri()) {
    try {
      const raw = window.localStorage.getItem(WEB_SHARED_BODY_MAP_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as SharedBodyMapPayload;
      if (parsed && typeof parsed === 'object' && parsed.slots && typeof parsed.slots === 'object') {
        return parsed;
      }
    } catch {
      // ignore
    }
    return null;
  }
  try {
    const res = await invoke<SharedBodyMapPayload | null>('xjb_load_body_map');
    if (res && typeof res === 'object' && res.slots && typeof res.slots === 'object') {
      return res;
    }
    return null;
  } catch {
    return null;
  }
}

export async function saveSharedBodyMap(payload: SharedBodyMapPayload): Promise<void> {
  if (!hasTauri()) {
    try {
      window.localStorage.setItem(WEB_SHARED_BODY_MAP_KEY, JSON.stringify(payload));
    } catch {
      // ignore
    }
    return;
  }
  try {
    await invoke('xjb_save_body_map', { payload });
  } catch {
    // ignore
  }
}

export type { OtaChannelMode, OtaCheckResult, OtaProgressEvent, VrInputEvent };
